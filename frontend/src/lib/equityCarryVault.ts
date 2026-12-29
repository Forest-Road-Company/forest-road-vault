import {
  decodeErrorResult,
  encodeFunctionData,
  formatUnits,
  getAddress,
  isAddress,
  parseAbi,
  parseUnits,
  type Address,
  type Hex,
} from "viem";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** Canonical Ethereum Mainnet ECV proxies & Track 1 Uniswap v4 Discount Hook stack (deployed 28 Dec 2026). */
export const MAINNET_FRQQQ_VAULT_ADDRESS: Address = "0x2d77c32144B60Dc816aD8630211a7ed0646F116a";
export const MAINNET_FRSPY_VAULT_ADDRESS: Address = "0xFa45Fe8b5461e62EcBA976732C1Fa0de5308465c";
export const MAINNET_ECV_DISCOUNT_ROUTER_ADDRESS: Address = "0x37C4459636a9AaF4Fa82c44Aa01F661dD09A22ae";
export const MAINNET_FRQQQ_DISCOUNT_HOOK_ADDRESS: Address = "0xD5cefA8ac1EC3E52c001D6E8AE4b7370c7442888";
export const MAINNET_FRSPY_DISCOUNT_HOOK_ADDRESS: Address = "0x95151bCc474A2d6E07e5864f71843a001F1ae888";

/** ERC-7201 storage slots for `Layout.minDepositUsdc` (+11) and `Layout.minFirstDepositUsdc` (+12). */
export const ECV_MIN_DEPOSIT_SLOT: Hex =
  "0xb07af83391b26b9c1bc5fa14fb7252d51d9ccbfb29d82ec09c54f76f261b4f0b";
export const ECV_MIN_FIRST_DEPOSIT_SLOT: Hex =
  "0xb07af83391b26b9c1bc5fa14fb7252d51d9ccbfb29d82ec09c54f76f261b4f0c";
export const ECV_FEE_CONFIG_SLOT: Hex =
  "0xb07af83391b26b9c1bc5fa14fb7252d51d9ccbfb29d82ec09c54f76f261b4f0d";

/** Least-privilege browser write/simulation signatures allowed through `/api/rpc` at depth === 0 only. */
export const ECV_BROWSER_WRITE_SIGNATURES = [
  "approve(address,uint256)",
  "requestDeposit(uint256,address)",
  "cancelDepositRequest()",
  "claimDeposit(uint256,address)",
  "requestRedeem(uint256)",
  "claimRedeem(uint256,address)",
  "deployTargetTranche(uint256,uint256,(uint256,uint256,uint256,bytes)[],bytes[])",
] as const;

/** Least-privilege browser write/simulation signature on `EquityCarryDiscountRouter` at depth === 0 only. */
export const ECV_DISCOUNT_ROUTER_WRITE_SIGNATURES = [
  "swapExactIn(address,bool,uint256,uint256,address,uint256)",
] as const;

export const INT128_MAX = (1n << 127n) - 1n;

export interface EquityCarryVaultConfig {
  readonly enabled: boolean;
  readonly vaultAddress: Address | null;
}

export interface EquityCarryVaultOption {
  readonly id: string;
  readonly symbol: string;
  readonly title: string;
  readonly indexName: string;
  readonly underlyingTicker: string;
  readonly tagline: string;
  readonly address: Address;
  readonly discountHookAddress?: Address | null;
  readonly discountRouterAddress?: Address | null;
}

function parseStrictChecksumAddress(raw: string | undefined): Address | null {
  if (!raw || raw !== raw.trim()) return null;
  if (!isAddress(raw, {strict: true}) || getAddress(raw) !== raw) return null;
  if (raw.toLowerCase() === ZERO_ADDRESS) return null;
  return raw;
}

/**
 * Resolves all configured Equity-Carry Vaults (`frQQQ` and/or `frSPY`) in display order.
 * Default OFF: requires `NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED === "true"` and at least one
 * strict non-zero EIP-55 checksummed vault address.
 */
export function resolveEquityCarryVaults(
  env: Record<string, string | undefined> = {
    NEXT_PUBLIC_CHAIN_ID: process.env.NEXT_PUBLIC_CHAIN_ID,
    NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED: process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED,
    NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS: process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS,
    NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS: process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS,
    NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS: process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS,
    NEXT_PUBLIC_EQUITY_CARRY_DISCOUNT_HOOK_ENABLED: process.env.NEXT_PUBLIC_EQUITY_CARRY_DISCOUNT_HOOK_ENABLED,
    NEXT_PUBLIC_EQUITY_CARRY_DISCOUNT_ROUTER_ADDRESS: process.env.NEXT_PUBLIC_EQUITY_CARRY_DISCOUNT_ROUTER_ADDRESS,
    NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_DISCOUNT_HOOK_ADDRESS:
      process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_DISCOUNT_HOOK_ADDRESS,
    NEXT_PUBLIC_EQUITY_CARRY_FRSPY_DISCOUNT_HOOK_ADDRESS:
      process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_DISCOUNT_HOOK_ADDRESS,
  },
  chainId?: number,
): EquityCarryVaultOption[] {
  const flag = (env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED ?? "").trim();
  if (flag !== "true") {
    return [];
  }
  const rawEnvChainId = (env.NEXT_PUBLIC_CHAIN_ID ?? "").trim();
  const parsedEnvChainId = /^\d+$/.test(rawEnvChainId) ? Number(rawEnvChainId) : undefined;
  const effectiveChainId = chainId ?? parsedEnvChainId ?? 1;

  // Fail closed on any non-empty kill-switch value outside explicit truthy tokens (`"" | "true" | "1" | "on"`).
  const rawDiscountFlag = (env.NEXT_PUBLIC_EQUITY_CARRY_DISCOUNT_HOOK_ENABLED ?? "").trim().toLowerCase();
  const discountDisabled =
    rawDiscountFlag !== "" && rawDiscountFlag !== "true" && rawDiscountFlag !== "1" && rawDiscountFlag !== "on";
  const routerOverrideRaw = env.NEXT_PUBLIC_EQUITY_CARRY_DISCOUNT_ROUTER_ADDRESS;
  const hasRouterOverride = routerOverrideRaw !== undefined && routerOverrideRaw.trim() !== "";
  const routerOverride = parseStrictChecksumAddress(routerOverrideRaw);
  const frqqqHookOverrideRaw = env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_DISCOUNT_HOOK_ADDRESS;
  const hasFrqqqHookOverride = frqqqHookOverrideRaw !== undefined && frqqqHookOverrideRaw.trim() !== "";
  const frqqqHookOverride = parseStrictChecksumAddress(frqqqHookOverrideRaw);
  const frspyHookOverrideRaw = env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_DISCOUNT_HOOK_ADDRESS;
  const hasFrspyHookOverride = frspyHookOverrideRaw !== undefined && frspyHookOverrideRaw.trim() !== "";
  const frspyHookOverride = parseStrictChecksumAddress(frspyHookOverrideRaw);

  const rawFrqqq =
    env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS !== undefined && env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS !== ""
      ? env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS
      : env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS;
  const frqqqAddr = parseStrictChecksumAddress(rawFrqqq);
  const frspyAddr = parseStrictChecksumAddress(env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS);
  const configuredVaultLowerSet = new Set<string>(
    [frqqqAddr, frspyAddr].filter((a): a is Address => a !== null).map((a) => a.toLowerCase()),
  );

  const resolveHookBinding = (
    vaultAddr: Address,
    canonicalVault: Address,
    canonicalHook: Address,
    hasHookOverride: boolean,
    hookOverride: Address | null,
  ): {discountHookAddress: Address | null; discountRouterAddress: Address | null} => {
    if (discountDisabled) {
      return {discountHookAddress: null, discountRouterAddress: null};
    }
    // Fail closed if an explicit non-empty override is malformed rather than silently falling back to defaults.
    if ((hasHookOverride && !hookOverride) || (hasRouterOverride && !routerOverride)) {
      return {discountHookAddress: null, discountRouterAddress: null};
    }
    const isCanonicalMainnet =
      effectiveChainId === 1 && vaultAddr.toLowerCase() === canonicalVault.toLowerCase();
    const hookAddr = hookOverride ?? (isCanonicalMainnet ? canonicalHook : null);
    const routerAddr = routerOverride ?? (isCanonicalMainnet ? MAINNET_ECV_DISCOUNT_ROUTER_ADDRESS : null);
    if (!hookAddr || !routerAddr) {
      return {discountHookAddress: null, discountRouterAddress: null};
    }
    const hookLower = hookAddr.toLowerCase();
    const routerLower = routerAddr.toLowerCase();
    if (
      hookLower === routerLower ||
      configuredVaultLowerSet.has(hookLower) ||
      configuredVaultLowerSet.has(routerLower)
    ) {
      return {discountHookAddress: null, discountRouterAddress: null};
    }
    return {discountHookAddress: hookAddr, discountRouterAddress: routerAddr};
  };

  const vaults: EquityCarryVaultOption[] = [];
  const seen = new Set<string>();
  const addVault = (opt: EquityCarryVaultOption) => {
    const key = opt.address.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    vaults.push(opt);
  };

  if (frqqqAddr) {
    const binding = resolveHookBinding(
      frqqqAddr,
      MAINNET_FRQQQ_VAULT_ADDRESS,
      MAINNET_FRQQQ_DISCOUNT_HOOK_ADDRESS,
      hasFrqqqHookOverride,
      frqqqHookOverride,
    );
    addVault({
      id: "frQQQ",
      symbol: "frQQQ",
      title: "Nasdaq-100 Carry",
      indexName: "Nasdaq-100",
      underlyingTicker: "QQQ",
      tagline: "Own Nasdaq-100 upside while your cash earns institutional private-credit yield.",
      address: frqqqAddr,
      discountHookAddress: binding.discountHookAddress,
      discountRouterAddress: binding.discountRouterAddress,
    });
  }

  if (frspyAddr) {
    const binding = resolveHookBinding(
      frspyAddr,
      MAINNET_FRSPY_VAULT_ADDRESS,
      MAINNET_FRSPY_DISCOUNT_HOOK_ADDRESS,
      hasFrspyHookOverride,
      frspyHookOverride,
    );
    addVault({
      id: "frSPY",
      symbol: "frSPY",
      title: "S&P 500 Carry",
      indexName: "S&P 500",
      underlyingTicker: "SPY",
      tagline: "Own S&P 500 upside while your cash earns institutional private-credit yield.",
      address: frspyAddr,
      discountHookAddress: binding.discountHookAddress,
      discountRouterAddress: binding.discountRouterAddress,
    });
  }

  // Each EquityCarryDiscountHook is immutably bound to one vault; fail closed if two vaults collide on the same hook.
  if (vaults.length > 1) {
    const hookCounts = new Map<string, number>();
    for (const v of vaults) {
      if (v.discountHookAddress) {
        const key = v.discountHookAddress.toLowerCase();
        hookCounts.set(key, (hookCounts.get(key) ?? 0) + 1);
      }
    }
    for (let i = 0; i < vaults.length; i += 1) {
      const v = vaults[i]!;
      if (v.discountHookAddress && (hookCounts.get(v.discountHookAddress.toLowerCase()) ?? 0) > 1) {
        vaults[i] = {...v, discountHookAddress: null, discountRouterAddress: null};
      }
    }
  }

  return vaults;
}

/**
 * Resolves the production Equity-Carry Vault feature flag & primary contract address.
 * Default OFF: requires BOTH `NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED === "true"` AND a strict
 * non-zero EIP-55 checksummed vault address.
 */
export function resolveEquityCarryVaultConfig(
  env: Record<string, string | undefined> = {
    NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED: process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED,
    NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS: process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS,
    NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS: process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS,
    NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS: process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS,
  },
): EquityCarryVaultConfig {
  const vaults = resolveEquityCarryVaults(env);
  if (vaults.length === 0) {
    return {enabled: false, vaultAddress: null};
  }
  return {enabled: true, vaultAddress: vaults[0]!.address};
}

export function equityCarryVaultBuildEnabled(): boolean {
  return resolveEquityCarryVaultConfig().enabled;
}

export function equityCarryVaultAddress(): Address | null {
  return resolveEquityCarryVaultConfig().vaultAddress;
}

/**
 * Strict decimal input parser rejecting scientific notation, negative values, and excess precision
 * (never silently rounds fractional digits past `decimals`).
 */
export function parseExactDecimalInput(raw: string, decimals: number): bigint {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Enter an amount.");
  }
  const re = decimals === 0 ? /^\d+$/ : new RegExp(`^\\d+(?:\\.\\d{1,${decimals}})?$`);
  if (!re.test(trimmed)) {
    throw new Error(`Enter a non-negative number with at most ${decimals} decimal places.`);
  }
  const value = parseUnits(trimmed, decimals);
  if (value <= 0n) {
    throw new Error("Amount must be greater than zero.");
  }
  return value;
}

export function formatLtvBps(ltvBps: bigint): string {
  if (ltvBps > 100_000n) return ">1,000% (insolvent)";
  return `${(Number(ltvBps) / 100).toFixed(2)}%`;
}

const BPS = 10_000n;
const ORACLE_SCALE = 10n ** 36n;

/**
 * Mirrors `EquityCarryVaultLogic._sizeBorrowForSupply` conservatively so operator DEX settlement
 * Safe batches quote `minTargetOut` against actual post-supply borrow headroom and Morpho liquidity
 * (preventing `Router_SlippageExceeded` reverts when existing vault LTV exceeds `targetLtvBps`).
 */
export function computeExpectedSettlementBorrow(params: {
  readonly deployUsdc: bigint;
  readonly expectedSusdfrOut: bigint;
  readonly susdfrExitPriceWad: bigint;
  readonly existingCollateralUsdc: bigint;
  readonly existingDebtUsdc: bigint;
  readonly availableMorphoUsdc: bigint;
  readonly targetLtvBps: number;
}): bigint {
  // Fail closed when exit oracle price is unavailable, non-positive available liquidity, or invalid targetLtvBps
  if (
    params.deployUsdc <= 0n ||
    !Number.isInteger(params.targetLtvBps) ||
    params.targetLtvBps <= 0 ||
    params.targetLtvBps > 10_000 ||
    params.susdfrExitPriceWad <= 0n ||
    params.availableMorphoUsdc <= 0n
  ) {
    return 0n;
  }
  let expectedAddedCollUsdc = params.deployUsdc;
  if (params.expectedSusdfrOut > 0n) {
    const oracleVal = (params.expectedSusdfrOut * params.susdfrExitPriceWad) / ORACLE_SCALE;
    // Never overestimate post-supply collateral above deployUsdc
    expectedAddedCollUsdc = oracleVal < params.deployUsdc ? oracleVal : params.deployUsdc;
  }
  const totalCollUsdc = params.existingCollateralUsdc + expectedAddedCollUsdc;
  const targetTotalDebt = (totalCollUsdc * BigInt(params.targetLtvBps)) / BPS;
  const headroom = targetTotalDebt > params.existingDebtUsdc ? targetTotalDebt - params.existingDebtUsdc : 0n;
  const marginalCap = (params.deployUsdc * BigInt(params.targetLtvBps)) / BPS;
  let toBorrow = headroom < marginalCap ? headroom : marginalCap;
  if (toBorrow > params.availableMorphoUsdc) {
    toBorrow = params.availableMorphoUsdc;
  }
  return toBorrow;
}

/**
 * Computes a positive slippage floor for sUSDfr acquisition directly from an exact-size on-chain
 * quote (`router.quoteBestSUSDfrBuy(deployUsdc, [])`), falling back to `oracle.usdcToSusdfrMin(deployUsdc, 0)`
 * when no DEX quote is returned (never linearly extrapolating a $10k quote).
 */
export function computeExactSusdfrFloor(params: {
  readonly exactBestQuoteOut: bigint;
  readonly exactOracleQuoteOut: bigint;
  readonly slipBps: bigint;
}): bigint {
  if (params.slipBps <= 0n || params.slipBps >= BPS) return 0n;
  const referenceOut = params.exactBestQuoteOut > 0n ? params.exactBestQuoteOut : params.exactOracleQuoteOut;
  if (referenceOut <= 0n) return 0n;
  return (referenceOut * (BPS - params.slipBps)) / BPS;
}

/**
 * Computes a positive slippage floor for target acquisition directly from an exact-size on-chain
 * quote (`router.quoteBestTargetBuy(borrowUsdc, [])`), falling back to `oracle.targetPriceWad()`
 * when no DEX quote is returned (never linearly extrapolating a $10k quote).
 */
export function computeExactTargetFloor(params: {
  readonly borrowUsdc: bigint;
  readonly exactBestQuoteOut: bigint;
  readonly targetPriceWad: bigint;
  readonly targetDecimals: number;
  readonly slipBps: bigint;
}): bigint {
  if (params.borrowUsdc <= 0n || params.slipBps <= 0n || params.slipBps >= BPS) return 0n;
  const slipFactor = BPS - params.slipBps;
  if (params.exactBestQuoteOut > 0n) {
    return (params.exactBestQuoteOut * slipFactor) / BPS;
  }
  if (
    params.targetPriceWad > 0n &&
    Number.isInteger(params.targetDecimals) &&
    params.targetDecimals >= 0 &&
    params.targetDecimals <= 30
  ) {
    const targetUnit = 10n ** BigInt(params.targetDecimals);
    const est = (params.borrowUsdc * 10n ** 12n * targetUnit) / params.targetPriceWad;
    return (est * slipFactor) / BPS;
  }
  return 0n;
}

export interface NetEquityCarryApy {
  readonly netCarryApyBps: number;
  readonly susdfrNetApyBps: number;
  readonly borrowRateBps: number;
  readonly effectiveLtvBps: number;
  readonly deployedCollateralBps: number;
  readonly equityExposureBps: number;
  readonly managementFeeBps: number;
  readonly performanceFeeBps: number;
  readonly grossCreditYieldBps: number;
  readonly borrowCostBps: number;
  readonly isProjectedAtTargetLtv: boolean;
}

/**
 * Computes the live net annual carry APY paid to depositors (credit yield minus borrow cost and
 * vault management/performance fees) and the percentage of USDC value with equity exposure.
 * Fails closed (`null`) when live credit yield or borrow rate is unavailable.
 */
export function computeNetEquityCarryApy(params: {
  readonly susdfrNetApyBps: number | null;
  readonly borrowRateBps: bigint | null;
  readonly ltvBps: bigint | null;
  readonly debtUsdc: bigint | null;
  readonly targetLtvBps: number;
  readonly minBufferBps: number;
  readonly maxOpenBorrowRateBps: number;
  readonly managementFeeBps: number;
  readonly performanceFeeBps: number;
}): NetEquityCarryApy | null {
  if (
    params.susdfrNetApyBps === null ||
    !Number.isFinite(params.susdfrNetApyBps) ||
    params.borrowRateBps === null ||
    params.borrowRateBps < 0n ||
    !Number.isFinite(params.minBufferBps) ||
    params.minBufferBps < 0 ||
    params.minBufferBps >= 10_000 ||
    !Number.isFinite(params.targetLtvBps) ||
    params.targetLtvBps < 0 ||
    params.targetLtvBps > 10_000 ||
    !Number.isFinite(params.maxOpenBorrowRateBps) ||
    params.maxOpenBorrowRateBps < 0 ||
    !Number.isFinite(params.managementFeeBps) ||
    params.managementFeeBps < 0 ||
    params.managementFeeBps > 10_000 ||
    !Number.isFinite(params.performanceFeeBps) ||
    params.performanceFeeBps < 0 ||
    params.performanceFeeBps > 10_000
  ) {
    return null;
  }
  const borrowRateNum = Number(params.borrowRateBps);
  if (!Number.isFinite(borrowRateNum) || borrowRateNum < 0) return null;

  // Fail closed on insolvent / underwater vaults (`ltvBps` out of [0, 10_000], or positive debt with missing LTV)
  // so we never fall back to projected target-LTV positive carry during a collateral crisis.
  if (
    (params.ltvBps !== null && (params.ltvBps < 0n || params.ltvBps > 10_000n)) ||
    (params.debtUsdc !== null && params.debtUsdc > 0n && params.ltvBps === null)
  ) {
    return null;
  }

  const deployedCollateralBps = 10_000 - params.minBufferBps;
  const hasLiveDebt =
    params.debtUsdc !== null && params.debtUsdc > 0n && params.ltvBps !== null && params.ltvBps >= 0n && params.ltvBps <= 10_000n;
  const rateExceedsCap =
    params.maxOpenBorrowRateBps > 0 && params.borrowRateBps > BigInt(Math.trunc(params.maxOpenBorrowRateBps));

  let effectiveLtvBps: number;
  let isProjectedAtTargetLtv: boolean;
  if (hasLiveDebt) {
    effectiveLtvBps = Number(params.ltvBps);
    isProjectedAtTargetLtv = false;
  } else if (rateExceedsCap) {
    effectiveLtvBps = 0;
    isProjectedAtTargetLtv = false;
  } else {
    effectiveLtvBps = Math.min(Math.max(params.targetLtvBps, 0), 10_000);
    isProjectedAtTargetLtv = true;
  }

  const equityExposureExact = (deployedCollateralBps * effectiveLtvBps) / 10_000;
  const equityExposureBps = Math.round(equityExposureExact);
  const grossCreditYieldExact = (deployedCollateralBps * params.susdfrNetApyBps) / 10_000;
  const borrowCostExact = (equityExposureExact * borrowRateNum) / 10_000;
  const mgmtFeeBps = Math.min(Math.max(params.managementFeeBps, 0), 10_000);
  const perfFeeBps = Math.min(Math.max(params.performanceFeeBps, 0), 10_000);

  const prePerfCarry = grossCreditYieldExact - borrowCostExact - mgmtFeeBps;
  const netCarryExact = prePerfCarry > 0 ? (prePerfCarry * (10_000 - perfFeeBps)) / 10_000 : prePerfCarry;

  return {
    netCarryApyBps: Math.round(netCarryExact),
    susdfrNetApyBps: Math.round(params.susdfrNetApyBps),
    borrowRateBps: Math.round(borrowRateNum),
    effectiveLtvBps,
    deployedCollateralBps,
    equityExposureBps,
    managementFeeBps: mgmtFeeBps,
    performanceFeeBps: perfFeeBps,
    grossCreditYieldBps: Math.round(grossCreditYieldExact),
    borrowCostBps: Math.round(borrowCostExact),
    isProjectedAtTargetLtv,
  };
}

export type EquityDeploymentStatus =
  | "rate_capped"
  | "awaiting_borrow"
  | "ready_for_equity"
  | "partially_deployed"
  | "active"
  | "idle"
  | "unavailable";

export interface EquityDeploymentAssessment {
  readonly status: EquityDeploymentStatus;
  readonly rateExceedsCap: boolean;
  readonly estimatedBorrowNeededForDepositUsdc: bigint;
  readonly depositAwaitsBorrow: boolean;
  readonly vaultStagedCollateralOnly: boolean;
}

/**
 * Evaluates whether Morpho Blue borrow liquidity and borrow APR currently support full target-LTV
 * equity deployment or whether settled deposits stake into `sUSDfr` first and execute the equities
 * leg once borrow becomes available within `maxOpenBorrowRateBps`.
 */
export function evaluateEquityDeploymentState(params: {
  readonly availableMorphoUsdc: bigint | null;
  readonly morphoCollateralUsdc: bigint | null;
  readonly debtUsdc: bigint | null;
  readonly ltvBps: bigint | null;
  readonly borrowRateBps: bigint | null;
  readonly targetLtvBps: number;
  readonly minBufferBps: number;
  readonly maxOpenBorrowRateBps: number;
  readonly enteredDepositUsdc?: bigint;
}): EquityDeploymentAssessment {
  const deployableDepositUsdc =
    params.enteredDepositUsdc && params.enteredDepositUsdc > 0n && params.minBufferBps < 10_000
      ? (params.enteredDepositUsdc * BigInt(10_000 - params.minBufferBps)) / BPS
      : 0n;
  const estimatedBorrowNeededForDepositUsdc =
    deployableDepositUsdc > 0n && params.targetLtvBps > 0
      ? (deployableDepositUsdc * BigInt(params.targetLtvBps)) / BPS
      : 0n;

  const rateExceedsCap =
    params.borrowRateBps !== null &&
    params.maxOpenBorrowRateBps > 0 &&
    params.borrowRateBps > BigInt(params.maxOpenBorrowRateBps);

  const vaultStagedCollateralOnly =
    params.debtUsdc !== null &&
    params.debtUsdc === 0n &&
    params.morphoCollateralUsdc !== null &&
    params.morphoCollateralUsdc > 0n;

  // CRV-ECV-COW-09: Fail closed to "unavailable" whenever any core Morpho health/rate/liquidity read is missing
  // (never fall through to "active" during a Morpho oracle outage).
  if (
    params.availableMorphoUsdc === null ||
    params.debtUsdc === null ||
    params.borrowRateBps === null ||
    params.morphoCollateralUsdc === null
  ) {
    return {
      status: rateExceedsCap ? "rate_capped" : "unavailable",
      rateExceedsCap,
      estimatedBorrowNeededForDepositUsdc,
      depositAwaitsBorrow: rateExceedsCap,
      vaultStagedCollateralOnly,
    };
  }

  const depositAwaitsBorrow =
    rateExceedsCap ||
    params.availableMorphoUsdc === 0n ||
    (estimatedBorrowNeededForDepositUsdc > 0n &&
      params.availableMorphoUsdc < estimatedBorrowNeededForDepositUsdc);

  let status: EquityDeploymentStatus;
  if (rateExceedsCap) {
    status = "rate_capped";
  } else if (vaultStagedCollateralOnly) {
    status = params.availableMorphoUsdc === 0n ? "awaiting_borrow" : "ready_for_equity";
  } else if (params.debtUsdc === 0n && params.morphoCollateralUsdc === 0n) {
    // CRV-ECV-COW-09: Empty/undeployed vault is "idle" (or "awaiting_borrow" if Morpho liquidity is 0), never "active".
    status = params.availableMorphoUsdc === 0n ? "awaiting_borrow" : "idle";
  } else if (
    params.ltvBps !== null &&
    params.ltvBps > 0n &&
    params.targetLtvBps > 500 &&
    params.ltvBps < BigInt(params.targetLtvBps - 500)
  ) {
    status = "partially_deployed";
  } else if (params.debtUsdc > 0n) {
    status = "active";
  } else if (params.availableMorphoUsdc === 0n) {
    status = "awaiting_borrow";
  } else {
    status = "idle";
  }

  return {
    status,
    rateExceedsCap,
    estimatedBorrowNeededForDepositUsdc,
    depositAwaitsBorrow,
    vaultStagedCollateralOnly,
  };
}

export interface PortfolioLegBreakdown {
  readonly susdfrShares: bigint;
  /** `null` when sUSDfr exit pricing and Morpho collateral valuation are unavailable while holding sUSDfr. */
  readonly susdfrValueUsdc: bigint | null;
  /** `null` when Morpho debt is unavailable (never coerced to `$0.00`). */
  readonly borrowedUsdc: bigint | null;
  readonly targetShares: bigint;
  /** `null` when equity price is unavailable while holding target shares. */
  readonly targetValueUsdc: bigint | null;
  readonly idleUsdc: bigint;
  /** 6-decimal USD equivalent of `trackedIdleUsdfr` (18-dec) held during unwinds/exits. */
  readonly idleUsdfrUsdc: bigint;
  /** `null` when authoritative NAV and underlying valuations are unavailable. */
  readonly netValueUsdc: bigint | null;
}

export interface PortfolioBreakdown {
  readonly vault: PortfolioLegBreakdown;
  readonly user:
    | (PortfolioLegBreakdown & {
        readonly walletShares: bigint;
        readonly unclaimedShares: bigint;
        readonly totalShares: bigint;
        readonly ownershipBps: number;
      })
    | null;
}

/**
 * Computes the exact live underlying portfolio holdings (24-dec sUSDfr, 6-dec Morpho borrowed USDC,
 * target-decimals tokenized equity shares, 6-dec idle USDC buffer, and 18-dec idle USDfr) both
 * vault-wide and pro-rata for the connected wallet (combining claimed + active unclaimed shares).
 * Preserves `null` valuations during oracle/Morpho outages rather than fabricating `$0.00`.
 */
export function computePortfolioBreakdown(params: {
  readonly totalSupply: bigint;
  readonly userWalletShares: bigint;
  readonly userUnclaimedShares: bigint;
  readonly trackedSusdfrShares: bigint;
  readonly trackedIdleUsdfr?: bigint;
  readonly morphoCollateralUsdc: bigint | null;
  readonly susdfrExitPriceWad: bigint;
  readonly debtUsdc: bigint | null;
  readonly trackedTargetBalance: bigint;
  readonly targetPriceWad: bigint;
  readonly targetDecimals: number;
  readonly activeIdleUsdc: bigint;
  readonly activeNavUsdc: bigint | null;
  readonly navPerShareWad: bigint | null;
}): PortfolioBreakdown {
  const susdfrValueUsdc: bigint | null =
    params.trackedSusdfrShares > 0n
      ? params.susdfrExitPriceWad > 0n
        ? (params.trackedSusdfrShares * params.susdfrExitPriceWad) / ORACLE_SCALE
        : params.morphoCollateralUsdc
      : (params.morphoCollateralUsdc ?? 0n);

  const borrowedUsdc: bigint | null = params.debtUsdc;

  const targetValueUsdc: bigint | null =
    params.trackedTargetBalance === 0n
      ? 0n
      : params.targetPriceWad > 0n &&
          Number.isInteger(params.targetDecimals) &&
          params.targetDecimals >= 0 &&
          params.targetDecimals <= 30
        ? (params.trackedTargetBalance * params.targetPriceWad) / 10n ** BigInt(params.targetDecimals + 12)
        : null;

  const idleUsdfrUsdc =
    params.trackedIdleUsdfr && params.trackedIdleUsdfr > 0n ? params.trackedIdleUsdfr / 10n ** 12n : 0n;

  let netValueUsdc: bigint | null = null;
  if (params.activeNavUsdc !== null) {
    netValueUsdc = params.activeNavUsdc;
  } else if (susdfrValueUsdc !== null && targetValueUsdc !== null && borrowedUsdc !== null) {
    const grossFallback = susdfrValueUsdc + targetValueUsdc + params.activeIdleUsdc + idleUsdfrUsdc;
    netValueUsdc = grossFallback > borrowedUsdc ? grossFallback - borrowedUsdc : 0n;
  }

  const vault: PortfolioLegBreakdown = {
    susdfrShares: params.trackedSusdfrShares,
    susdfrValueUsdc,
    borrowedUsdc,
    targetShares: params.trackedTargetBalance,
    targetValueUsdc,
    idleUsdc: params.activeIdleUsdc,
    idleUsdfrUsdc,
    netValueUsdc,
  };

  const totalShares = params.userWalletShares + params.userUnclaimedShares;
  if (totalShares <= 0n || params.totalSupply <= 0n) {
    return {vault, user: null};
  }

  const effectiveShares = totalShares > params.totalSupply ? params.totalSupply : totalShares;
  const scale = (v: bigint) => (v * effectiveShares) / params.totalSupply;
  const scaleNullable = (v: bigint | null): bigint | null => (v === null ? null : scale(v));
  const userNetValueUsdc: bigint | null =
    params.navPerShareWad !== null
      ? (effectiveShares * params.navPerShareWad) / 10n ** 30n
      : scaleNullable(netValueUsdc);

  return {
    vault,
    user: {
      susdfrShares: scale(vault.susdfrShares),
      susdfrValueUsdc: scaleNullable(vault.susdfrValueUsdc),
      borrowedUsdc: scaleNullable(vault.borrowedUsdc),
      targetShares: scale(vault.targetShares),
      targetValueUsdc: scaleNullable(vault.targetValueUsdc),
      idleUsdc: scale(vault.idleUsdc),
      idleUsdfrUsdc: scale(vault.idleUsdfrUsdc),
      netValueUsdc: userNetValueUsdc,
      walletShares: params.userWalletShares,
      unclaimedShares: params.userUnclaimedShares,
      totalShares: effectiveShares,
      ownershipBps: Number((effectiveShares * BPS) / params.totalSupply),
    },
  };
}

export interface LiveVenueQuoteEval {
  readonly out: bigint;
  readonly impliedPriceWad: bigint | null;
  /** Output shortfall vs oracle fair value in bps (positive = worse than oracle, rounded UP; 0 = exact oracle; negative = better than oracle). */
  readonly slippageBps: number | null;
}

export interface LiveEquityQuoteEvaluation {
  readonly expectedTargetAtOracle: bigint;
  readonly dex: LiveVenueQuoteEval;
  readonly cow: LiveVenueQuoteEval;
  readonly bestVenue: "dex" | "cow" | "none";
  readonly bestOut: bigint;
  readonly bestImpliedPriceWad: bigint | null;
  readonly bestSlippageBps: number | null;
  readonly withinShield: boolean;
}

const MAX_PLAUSIBLE_POSITIVE_IMPROVEMENT_BPS = -2_000n; // Reject bogus >20% "free money" corrupted quotes

function evalSingleVenueQuote(params: {
  readonly quoteUsdc: bigint;
  readonly out: bigint;
  readonly expectedTargetAtOracle: bigint;
  readonly targetDecimals: number;
}): LiveVenueQuoteEval {
  if (params.out <= 0n || params.quoteUsdc <= 0n || params.expectedTargetAtOracle <= 0n) {
    return {out: params.out > 0n ? params.out : 0n, impliedPriceWad: null, slippageBps: null};
  }
  const decScale = 10n ** BigInt(params.targetDecimals);
  // impliedPriceWad (18 dec USD per 1 target token) = quoteUsdc (6 dec) * 1e12 * 10^targetDecimals / out
  const impliedPriceWad = (params.quoteUsdc * 10n ** 12n * decScale) / params.out;
  if (impliedPriceWad <= 0n) {
    // Reject implausibly massive output quantities that truncate implied price to 0
    return {out: 0n, impliedPriceWad: null, slippageBps: null};
  }
  const diff = params.expectedTargetAtOracle - params.out;
  let rawSlippageBps: bigint;
  if (diff > 0n) {
    // Round positive shortfall UP so 0.01 bps worse never truncates to 0 or passes a tight collar
    rawSlippageBps = (diff * 10_000n + params.expectedTargetAtOracle - 1n) / params.expectedTargetAtOracle;
  } else if (diff < 0n) {
    rawSlippageBps = (diff * 10_000n) / params.expectedTargetAtOracle;
    if (rawSlippageBps < MAX_PLAUSIBLE_POSITIVE_IMPROVEMENT_BPS) {
      return {out: 0n, impliedPriceWad: null, slippageBps: null};
    }
  } else {
    rawSlippageBps = 0n;
  }
  const clamped =
    rawSlippageBps > 10_000n ? 10_000 : rawSlippageBps < -10_000n ? -10_000 : Number(rawSlippageBps);
  return {out: params.out, impliedPriceWad, slippageBps: clamped};
}

/**
 * Compares live DEX and CoW Protocol target-asset buy quotes against the on-chain Chainlink/Pyth
 * oracle price and evaluates whether the best live venue clears the vault's exact on-chain
 * `maxSlippageBps` floor (`out * 10_000 >= expectedTargetAtOracle * (10_000 - maxSlippageBps)`).
 */
export function evaluateLiveEquityQuote(params: {
  readonly quoteUsdc: bigint;
  readonly targetPriceWad: bigint;
  readonly targetDecimals: number;
  readonly maxSlippageBps: number;
  readonly dexOut: bigint;
  readonly cowOut: bigint;
}): LiveEquityQuoteEvaluation {
  const validDecimals =
    Number.isInteger(params.targetDecimals) && params.targetDecimals >= 0 && params.targetDecimals <= 30;
  const validSlipCap =
    Number.isInteger(params.maxSlippageBps) && params.maxSlippageBps >= 0 && params.maxSlippageBps <= 10_000;
  if (params.quoteUsdc <= 0n || params.targetPriceWad <= 0n || !validDecimals || !validSlipCap) {
    return {
      expectedTargetAtOracle: 0n,
      dex: {out: 0n, impliedPriceWad: null, slippageBps: null},
      cow: {out: 0n, impliedPriceWad: null, slippageBps: null},
      bestVenue: "none",
      bestOut: 0n,
      bestImpliedPriceWad: null,
      bestSlippageBps: null,
      withinShield: false,
    };
  }
  const decScale = 10n ** BigInt(params.targetDecimals);
  const expectedTargetAtOracle = (params.quoteUsdc * 10n ** 12n * decScale) / params.targetPriceWad;
  if (expectedTargetAtOracle <= 0n) {
    return {
      expectedTargetAtOracle: 0n,
      dex: {out: 0n, impliedPriceWad: null, slippageBps: null},
      cow: {out: 0n, impliedPriceWad: null, slippageBps: null},
      bestVenue: "none",
      bestOut: 0n,
      bestImpliedPriceWad: null,
      bestSlippageBps: null,
      withinShield: false,
    };
  }
  const dex = evalSingleVenueQuote({
    quoteUsdc: params.quoteUsdc,
    out: params.dexOut,
    expectedTargetAtOracle,
    targetDecimals: params.targetDecimals,
  });
  const cow = evalSingleVenueQuote({
    quoteUsdc: params.quoteUsdc,
    out: params.cowOut,
    expectedTargetAtOracle,
    targetDecimals: params.targetDecimals,
  });

  let bestVenue: "dex" | "cow" | "none" = "none";
  let best: LiveVenueQuoteEval = {out: 0n, impliedPriceWad: null, slippageBps: null};
  if (dex.out > 0n && dex.out >= cow.out) {
    bestVenue = "dex";
    best = dex;
  } else if (cow.out > 0n) {
    bestVenue = "cow";
    best = cow;
  }

  // Exact integer comparison matching on-chain oracle floor (zero BigInt truncation bypass)
  const withinShield =
    bestVenue !== "none" &&
    best.out > 0n &&
    best.impliedPriceWad !== null &&
    best.slippageBps !== null &&
    best.out * 10_000n >= expectedTargetAtOracle * BigInt(10_000 - params.maxSlippageBps);

  return {
    expectedTargetAtOracle,
    dex,
    cow,
    bestVenue,
    bestOut: best.out,
    bestImpliedPriceWad: best.impliedPriceWad,
    bestSlippageBps: best.slippageBps,
    withinShield,
  };
}

// 1:1 ABI parity verified against compiled `EquityCarryVault.sol` + `IEquityCarryVaultEventsErrors.sol`
export const EQUITY_CARRY_VAULT_ABI = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function usdc() view returns (address)",
  "function susdfr() view returns (address)",
  "function targetAsset() view returns (address)",
  "function compliance() view returns (address)",
  "function morpho() view returns (address)",
  "function morphoMarketId() view returns (bytes32)",
  "function oracle() view returns (address)",
  "function router() view returns (address)",
  "function cowOrderEscrow() view returns (address)",
  "function feeConfig() view returns (uint16 managementFeeBps, uint16 performanceFeeBps, uint16 distributorFeeShareBps, uint64 lastFeeAccrualAt)",
  "function allowlistEnabled() view returns (bool)",
  "function isDepositorAllowed(address account) view returns (bool)",
  "function depositsPaused() view returns (bool)",
  "function tvlCapUsdc() view returns (uint256)",
  "function activeIdleUsdc() view returns (uint256)",
  "function activeGrossAndDebtUsdc() view returns (uint256 grossUsdc, uint256 debtUsdc)",
  "function activeNetAssetValueUsdc() view returns (uint256)",
  "function navPerShareWad() view returns (uint256)",
  "function highWaterMarkWad() view returns (uint256)",
  "function trackedPositions() view returns (uint256 morphoCollateralShares, uint256 idleSusdfr, uint256 idleUsdfr, uint256 targetBalance)",
  "function totalQueuedSusdfrShares() view returns (uint256)",
  "function currentDepositEpoch() view returns (uint256)",
  "function currentRedeemEpoch() view returns (uint256)",
  "function depositEpoch(uint256 epochId) view returns ((uint256 totalAssetsUsdc, uint256 totalSharesMinted, uint256 remainingAssetsUsdc, uint256 remainingShares, uint64 settledAt, uint8 status))",
  "function pendingDepositRequest(uint256 epochId, address owner) view returns (uint256)",
  "function claimableDepositShares(uint256 epochId, address owner) view returns (uint256)",
  "function redeemEpoch(uint256 epochId) view returns ((uint64 epochEndsAt, uint64 noticeCutoffAt, uint256 totalShares, uint256 targetUsdcLocked, uint256 totalUsdcPayout, uint256 remainingShares, uint256 remainingUsdcPayout, uint64 finalizedAt, uint8 status))",
  "function pendingRedeemRequest(uint256 epochId, address owner) view returns (uint256)",
  "function claimableRedeemUsdc(uint256 epochId, address owner) view returns (uint256)",
  "function claimableRedeemShares(uint256 epochId, address owner) view returns (uint256)",
  "function riskConfig() view returns (uint16 targetLtvBps, uint16 maxOpenLtvBps, uint16 rebalanceTriggerLtvBps, uint16 emergencyDeleverageLtvBps, uint16 minBufferBps, uint16 maxSlippageBps, uint16 maxOpenBorrowRateBps)",
  "function OPERATOR_ROLE() view returns (bytes32)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function requestDeposit(uint256 assetsUsdc, address receiver) returns (uint256 epochId)",
  "function cancelDepositRequest() returns (uint256 refundedUsdc)",
  "function claimDeposit(uint256 epochId, address receiver) returns (uint256 shares)",
  "function requestRedeem(uint256 shares) returns (uint256 epochId)",
  "function claimRedeem(uint256 epochId, address receiver) returns (uint256 usdcOut)",
  "function settleDepositEpochAndDeploy(uint256 maxBorrowUsdc, uint256 minSusdfrOut, uint256 minTargetOut, bytes[] susdfrRouteData, bytes[] targetRouteData) returns (uint256 epochId, uint256 sharesMinted)",
  "function settleDepositEpochAndDeploySplit((uint256 expectedBatchUsdc, uint256 maxBorrowUsdc, uint256 minSusdfrOut, uint256 minTargetOut, (uint256 routeIndex, uint256 amountIn, uint256 minAmountOut, bytes routeData)[] susdfrSplitLegs, bytes[] susdfrBenchmarkData, (uint256 routeIndex, uint256 amountIn, uint256 minAmountOut, bytes routeData)[] targetSplitLegs, bytes[] targetBenchmarkData) p) returns (uint256 epochId, uint256 sharesMinted)",
  "function deployTargetTranche(uint256 borrowUsdc, uint256 minTargetOut, (uint256 routeIndex, uint256 amountIn, uint256 minAmountOut, bytes routeData)[] targetSplitLegs, bytes[] targetRouteData) returns (uint256 targetAcquired)",
  "function buyoutUnwindDust(address recipient) returns (uint256 usdcPaid)",
  "error ECV_ZeroAddress()",
  "error ECV_ZeroAmount()",
  "error ECV_UpgraderSelfRevokeForbidden()",
  "error ECV_CollateralRemains(uint256 collateralShares)",
  "error ECV_DustBuyoutExceedsCap(uint256 usdcDue, uint256 maxAllowed)",
  "error ECV_DepositsPaused()",
  "error ECV_NotAllowlisted(address account)",
  "error ECV_SanctionedAddress(address account)",
  "error ECV_DepositBelowMinimum(uint256 amount, uint256 minimum)",
  "error ECV_TvlCapExceeded(uint256 projected, uint256 cap)",
  "error ECV_NothingPending()",
  "error ECV_EpochNotSettled(uint256 epochId)",
  "error ECV_AlreadyClaimed(uint256 epochId, address account)",
  "error ECV_RedeemEpochUnwinding()",
  "error ECV_RedeemNoticeCutoffPassed(uint64 cutoffAt, uint256 nowTs)",
  "error ECV_RedeemEpochNotClaimable(uint256 epochId)",
  "error ECV_CreditExitUnhealthy()",
  "error ECV_MaxOpenLtvExceeded(uint256 ltvBps, uint16 maxAllowedBps)",
  "error ECV_BorrowRateTooHigh(uint256 borrowRateBps, uint16 maxAllowedBps)",
  "error ECV_UnauthorizedPauseCaller(address caller)",
  "error ECV_SlippageExceeded(uint256 minOut, uint256 actualOut)",
  "error ECV_BatchSizeMismatch(uint256 expectedBatchUsdc, uint256 actualBatchUsdc)",
  "error Router_NoAvailableRoute()",
  "error Router_InvalidRouteDataLength(uint256 expected, uint256 actual)",
  "error Router_SlippageExceeded(uint256 minOut, uint256 actualOut)",
  "error Oracle_StaleFeed(address feed, uint256 updatedAt, uint256 currentTimestamp)",
  "error Oracle_FeedDivergence(uint256 primaryPrice, uint256 secondaryPrice)",
]);

export const EQUITY_CARRY_ORACLE_ABI = parseAbi([
  "function targetDecimals() view returns (uint8)",
  "function susdfrExitPriceWad() view returns (uint256)",
  "function susdfrToUsdc(uint256 susdfrShares) view returns (uint256)",
  "function usdcToSusdfrMin(uint256 usdcAmount, uint16 maxSlippageBps) view returns (uint256)",
  "function targetPriceWad() view returns (uint256)",
  "function isCreditExitHealthy() view returns (bool)",
  "function morpho() view returns (address)",
  "function morphoMarketId() view returns (bytes32)",
  "function morphoPositionHealth(address vault) view returns (uint256 collateralUsdc, uint256 debtUsdc, uint256 ltvBps, uint256 borrowRateBps)",
]);

export const MORPHO_BLUE_READ_ABI = parseAbi([
  "function position(bytes32 id, address user) view returns ((uint256 supplyShares, uint128 borrowShares, uint128 collateral))",
  "function market(bytes32 id) view returns ((uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee))",
]);

export const COW_ORDER_ESCROW_READ_ABI = parseAbi([
  "function isOrderActive() view returns (bool)",
  "function hasPendingCleanup() view returns (bool)",
  "function activeOrder() view returns (bool active, bool isBuy, bool isTwap, uint16 numParts, uint32 startTime, uint32 partDuration, uint32 validTo, bytes32 orderId, bytes32 appData, uint256 partSellAmount, uint256 minPartLimit, uint256 totalSellAmount)",
  "function activeFilledSellAmount() view returns (uint256 filledSellAmount, uint256 totalSellAmount)",
]);

export const BEST_EXECUTION_ROUTER_ABI = parseAbi([
  "function susdfrRouteCount() view returns (uint256)",
  "function targetRouteCount() view returns (uint256)",
  "function quoteBestTargetBuy(uint256 usdcIn, bytes[] routeDataList) view returns (uint256 bestIndex, address bestRoute, uint256 bestOut, uint256 evaluatedCount)",
  "function quoteBestSUSDfrBuy(uint256 usdcIn, bytes[] routeDataList) view returns (uint256 bestIndex, address bestRoute, uint256 bestOut, uint256 evaluatedCount)",
]);

export const ERC20_APPROVE_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

export const COMPLIANCE_REGISTRY_READ_ABI = parseAbi([
  "function isAllowed(address account) view returns (bool)",
  "function isJurisdictionBlocked(address account) view returns (bool)",
]);

export const EQUITY_CARRY_DISCOUNT_HOOK_ABI = parseAbi([
  "function config() view returns ((uint16 sellDiscountBps, int16 resaleSpreadBps, bool resaleEnabled, bool paused, uint64 maxPrimaryFeedAge, uint16 mgmtFeeHaircutBps, uint16 vaultPerfFeeBps, uint256 dailyUsdcOutflowCap, uint256 maxSingleSwapUsdc, uint256 currentWindowOutflowUsdc, uint256 remainingDailyOutflowUsdc, uint256 totalUsdcOutflowLifetime, uint256 totalUsdcResaleInflowLifetime))",
  "function availableLiquidity() view returns (uint256 usdcAvailable, uint256 sharesAvailable)",
  "function quoteSellShares(uint256 sharesIn) view returns (uint256 usdcOut, uint256 conservativeNavPerShareWad)",
  "function quoteBuyShares(uint256 usdcIn) view returns (uint256 sharesOut, uint256 navPerShareWad)",
  "function usdcIsCurrency0() view returns (bool)",
  "error DiscountHook_Paused()",
  "error DiscountHook_ResaleDisabled()",
  "error DiscountHook_VaultEmpty()",
  "error DiscountHook_ZeroNav()",
  "error DiscountHook_ZeroAmount()",
  "error DiscountHook_ZeroOutput()",
  "error DiscountHook_AmountOverflow()",
  "error DiscountHook_SanctionedAddress(address account)",
  "error DiscountHook_CowOrderInFlight()",
  "error DiscountHook_CreditExitUnhealthy()",
  "error DiscountHook_MorphoLtvUnsafe(uint256 worstLtvBps, uint16 maxAllowedLtvBps)",
  "error DiscountHook_RedeemEpochUnwinding()",
  "error DiscountHook_ReservedSurplusPending(uint256 reservedUsdc, uint256 thresholdUsdc)",
  "error DiscountHook_UnadoptedTargetSurplus(uint256 unadoptedUsdc, uint256 thresholdUsdc)",
  "error DiscountHook_PrimaryFeedStale(uint256 updatedAt, uint256 currentTimestamp, uint64 maxAge)",
  "error DiscountHook_PrimaryFeedInvalid()",
  "error DiscountHook_InsufficientUsdcLiquidity(uint256 required, uint256 available)",
  "error DiscountHook_InsufficientShareInventory(uint256 required, uint256 available)",
  "error DiscountHook_ExceedsSingleSwapCap(uint256 amountUsdc, uint256 capUsdc)",
  "error DiscountHook_ExceedsDailyOutflowCap(uint256 projectedOutflow, uint256 dailyCap)",
  "error DiscountHook_HookNotKycAllowed()",
  "error DiscountHook_VaultAllowlistNotReady(address account)",
]);

export const EQUITY_CARRY_DISCOUNT_ROUTER_ABI = parseAbi([
  "function isHookAuthorized(address hook) view returns (bool)",
  "function swapExactIn(address hook, bool isUserSell, uint256 amountIn, uint256 minAmountOut, address receiver, uint256 deadline) returns (uint256 amountOut)",
  "error DiscountRouter_ZeroAddress()",
  "error DiscountRouter_NotAContract(address target)",
  "error DiscountRouter_UnauthorizedHook(address hook)",
  "error DiscountRouter_InvalidReceiver(address receiver)",
  "error DiscountRouter_Expired(uint256 deadline, uint256 currentTimestamp)",
  "error DiscountRouter_ZeroAmount()",
  "error DiscountRouter_AmountOverflow()",
  "error DiscountRouter_OnlyPoolManager(address caller)",
  "error DiscountRouter_UnauthorizedUnlock()",
  "error DiscountRouter_ZeroOutput()",
  "error DiscountRouter_UnexpectedInputDelta(uint256 settledIn, uint256 expectedIn)",
  "error DiscountRouter_SlippageExceeded(uint256 actualOut, uint256 minOut)",
  "error DiscountRouter_PoolManagerMismatch()",
  "error DiscountRouter_SanctionedAddress(address account)",
]);

const ECV_AUX_ERROR_ABI = parseAbi([
  "error WrappedError(address target, bytes4 selector, bytes reason, bytes details)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
  "error SafeERC20FailedOperation(address token)",
  "error Oracle_ZeroPrice()",
  "error Oracle_IncompleteRound(address feed)",
  "error PoolNotInitialized()",
  "error CurrencyNotSettled()",
  "error ERC20TransferFailed()",
  "error HookCallFailed()",
  "error ECV_TransferToVaultForbidden()",
  "error ECV_VaultNotKycAllowed()",
]);

const ECV_COMBINED_ERROR_ABI = [
  ...EQUITY_CARRY_VAULT_ABI,
  ...EQUITY_CARRY_DISCOUNT_HOOK_ABI,
  ...EQUITY_CARRY_DISCOUNT_ROUTER_ABI,
  ...ECV_AUX_ERROR_ABI,
] as const;

/** Computes a strict positive slippage floor for Track 1 Discount Hook swaps (default 50 bps = 0.50%). */
export function computeDiscountSwapMinOut(quotedOut: bigint, slippageBps = 50): bigint {
  if (quotedOut <= 0n) return 0n;
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10_000) {
    throw new Error("Slippage tolerance must be an integer between 0 and 9,999 bps.");
  }
  const minOut = (quotedOut * BigInt(10_000 - slippageBps)) / 10_000n;
  return minOut > 0n ? minOut : 1n;
}

export interface SafeBatchTransaction {
  readonly to: Address;
  readonly value: "0";
  readonly data: Hex;
  readonly contractMethod: null;
  readonly contractInputsValues: null;
}

export interface SafeTransactionBuilderBatch {
  readonly version: "1.0";
  readonly chainId: string;
  readonly createdAt: number;
  readonly meta: {
    readonly name: string;
    readonly description: string;
    readonly txBuilderVersion: "1.18.0";
    readonly createdFromSafeAddress: string;
    readonly createdFromOwnerAddress: string;
    readonly checksum: string;
  };
  readonly transactions: readonly SafeBatchTransaction[];
}

/**
 * Generates a Safe Transaction Builder JSON batch to settle a pending deposit epoch purely via
 * registered on-chain DEX routes (zero OTC maker required). Encodes `settleDepositEpochAndDeploySplit`
 * with `expectedBatchUsdc` pinned so concurrent LP deposits between Safe export and execution cannot
 * dilute caller slippage collars, while empty split arrays route through best-single-route execution.
 */
export function buildDexSettleDepositSafeBatch(params: {
  readonly chainId: number;
  readonly vaultAddress: Address;
  readonly expectedBatchUsdc: bigint;
  readonly maxBorrowUsdc: bigint;
  readonly minSusdfrOut: bigint;
  readonly minTargetOut: bigint;
  readonly susdfrRouteCount: number;
  readonly targetRouteCount: number;
}): SafeTransactionBuilderBatch {
  if (params.expectedBatchUsdc <= 0n) {
    throw new Error("Expected pending deposit batch size must be positive.");
  }
  if (params.susdfrRouteCount < 1) {
    throw new Error("At least one active sUSDfr route is required before settling deposits.");
  }
  if (params.minSusdfrOut <= 0n) {
    throw new Error("Explicit positive minSusdfrOut slippage floor is required.");
  }
  if (params.maxBorrowUsdc > 0n) {
    if (params.targetRouteCount < 1) {
      throw new Error("At least one active target DEX route is required when borrowing > 0 USDC.");
    }
    if (params.minTargetOut <= 0n) {
      throw new Error("Explicit positive minTargetOut slippage floor is required when borrowing > 0 USDC.");
    }
  }
  const data = encodeFunctionData({
    abi: EQUITY_CARRY_VAULT_ABI,
    functionName: "settleDepositEpochAndDeploySplit",
    args: [
      {
        expectedBatchUsdc: params.expectedBatchUsdc,
        maxBorrowUsdc: params.maxBorrowUsdc,
        minSusdfrOut: params.minSusdfrOut,
        minTargetOut: params.minTargetOut,
        susdfrSplitLegs: [],
        susdfrBenchmarkData: [],
        targetSplitLegs: [],
        targetBenchmarkData: [],
      },
    ],
  });
  return {
    version: "1.0",
    chainId: String(params.chainId),
    createdAt: Date.now(),
    meta: {
      name:
        params.maxBorrowUsdc === 0n
          ? "EquityCarryVault: Stage Collateral Only (0% LTV)"
          : "EquityCarryVault: Settle Deposit Epoch & Deploy via Best DEX",
      description:
        "Settles pending USDC deposits via BestExecutionRouter (primary sUSDfr / Uniswap v4 / Curve + DEX target execution).",
      txBuilderVersion: "1.18.0",
      createdFromSafeAddress: "",
      createdFromOwnerAddress: "",
      checksum: "",
    },
    transactions: [
      {
        to: params.vaultAddress,
        value: "0",
        data,
        contractMethod: null,
        contractInputsValues: null,
      },
    ],
  };
}

/**
 * Generates a Safe Transaction Builder JSON batch for a Path 2 JIT TWAP tranche (`deployTargetTranche`)
 * buying target exposure purely through the best active on-chain DEX route with an explicit slippage floor.
 */
export function buildDexTrancheSafeBatch(params: {
  readonly chainId: number;
  readonly vaultAddress: Address;
  readonly borrowUsdc: bigint;
  readonly minTargetOut: bigint;
  readonly targetRouteCount: number;
}): SafeTransactionBuilderBatch {
  if (params.borrowUsdc <= 0n) {
    throw new Error("Tranche borrow amount must be positive.");
  }
  if (params.targetRouteCount < 1) {
    throw new Error("At least one active target DEX route is required to deploy a tranche.");
  }
  if (params.minTargetOut <= 0n) {
    throw new Error("Explicit positive minTargetOut slippage floor is required.");
  }
  const data = encodeFunctionData({
    abi: EQUITY_CARRY_VAULT_ABI,
    functionName: "deployTargetTranche",
    args: [params.borrowUsdc, params.minTargetOut, [], []],
  });
  return {
    version: "1.0",
    chainId: String(params.chainId),
    createdAt: Date.now(),
    meta: {
      name: "EquityCarryVault: Path 2 JIT TWAP DEX Tranche",
      description:
        "Borrows incremental USDC against sUSDfr Morpho collateral and buys target asset via best active on-chain DEX route.",
      txBuilderVersion: "1.18.0",
      createdFromSafeAddress: "",
      createdFromOwnerAddress: "",
      checksum: "",
    },
    transactions: [
      {
        to: params.vaultAddress,
        value: "0",
        data,
        contractMethod: null,
        contractInputsValues: null,
      },
    ],
  };
}

const USD_SHORT_FMT = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const SHARE_SHORT_FMT = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 4,
});

function fmtUsdcShort(raw: bigint): string {
  if (raw > 0n && raw < 5_000n) return "<$0.01";
  const num = Number(formatUnits(raw, 6));
  if (!Number.isFinite(num)) return "$0.00";
  return USD_SHORT_FMT.format(num);
}

function fmtSharesShort(raw: bigint): string {
  if (raw === 0n) return "0";
  if (raw < 100_000_000_000_000n) return "<0.0001";
  const num = Number(formatUnits(raw, 18));
  if (!Number.isFinite(num) || num > 1_000_000_000) return ">1,000,000,000";
  return SHARE_SHORT_FMT.format(num);
}

function extractHexErrorData(err: unknown, depth = 0): Hex | null {
  if (!err || typeof err !== "object" || depth > 6) return null;
  const rec = err as Record<string, unknown>;
  if (typeof rec.data === "string" && /^0x[0-9a-fA-F]{8,}$/.test(rec.data)) {
    return rec.data as Hex;
  }
  if (typeof rec.raw === "string" && /^0x[0-9a-fA-F]{8,}$/.test(rec.raw)) {
    return rec.raw as Hex;
  }
  if (rec.data && typeof rec.data === "object") {
    const nested = extractHexErrorData(rec.data, depth + 1);
    if (nested) return nested;
  }
  if (rec.cause) {
    return extractHexErrorData(rec.cause, depth + 1);
  }
  return null;
}

function decodeEquityCarryHexError(hexData: Hex, depth = 0): {errorName: string; message: string} | null {
  if (depth > 5) return null;
  try {
    const decoded = decodeErrorResult({abi: ECV_COMBINED_ERROR_ABI, data: hexData});
    const errorName = decoded.errorName;
    if (errorName === "WrappedError") {
      const args = decoded.args as readonly [Address, Hex, Hex, Hex];
      const reasonHex = args[2];
      if (typeof reasonHex === "string" && /^0x[0-9a-fA-F]{8,}$/.test(reasonHex)) {
        const inner = decodeEquityCarryHexError(reasonHex as Hex, depth + 1);
        if (inner) return inner;
      }
      const detailsHex = args[3];
      if (typeof detailsHex === "string" && /^0x[0-9a-fA-F]{8,}$/.test(detailsHex)) {
        const innerDetails = decodeEquityCarryHexError(detailsHex as Hex, depth + 1);
        if (innerDetails) return innerDetails;
      }
      return {
        errorName,
        message: "Instant swap reverted inside the Uniswap v4 pool; verify balance, pool liquidity, or eligibility and retry.",
      };
    }
    switch (errorName) {
      case "ECV_DepositBelowMinimum": {
        const [amount, minimum] = decoded.args as readonly [bigint, bigint];
        return {
          errorName,
          message: `Deposit amount (${fmtUsdcShort(amount)}) is below the current minimum (${fmtUsdcShort(minimum)} USDC).`,
        };
      }
      case "ECV_NotAllowlisted":
        return {errorName, message: "This wallet is not yet allowlisted for this vault."};
      case "ECV_SanctionedAddress":
      case "DiscountHook_SanctionedAddress":
      case "DiscountRouter_SanctionedAddress":
        return {errorName, message: "This wallet is restricted by compliance controls."};
      case "ECV_DepositsPaused":
        return {errorName, message: "New deposits are temporarily paused."};
      case "ECV_TvlCapExceeded": {
        const [, cap] = decoded.args as readonly [bigint, bigint];
        return {errorName, message: `This deposit would exceed the vault capacity cap (${fmtUsdcShort(cap)}).`};
      }
      case "ECV_CreditExitUnhealthy":
        return {errorName, message: "Deposits are temporarily paused while credit liquidity stabilizes."};
      case "DiscountHook_CreditExitUnhealthy":
        return {errorName, message: "Instant swaps are temporarily paused while credit liquidity stabilizes."};
      case "ECV_RedeemNoticeCutoffPassed":
        return {errorName, message: "The 30-day notice window for the current quarterly withdrawal has closed."};
      case "ECV_RedeemEpochUnwinding":
      case "DiscountHook_RedeemEpochUnwinding":
        return {
          errorName,
          message: "A quarterly withdrawal unwind is currently in progress; try again once it completes.",
        };
      case "ECV_NothingPending":
        return {errorName, message: "There is no pending deposit to cancel."};
      case "ECV_ZeroAmount":
      case "DiscountHook_ZeroAmount":
      case "DiscountRouter_ZeroAmount":
        return {errorName, message: "Amount must be greater than zero."};
      case "ECV_EpochNotSettled":
        return {errorName, message: "This deposit batch has not settled yet."};
      case "ECV_AlreadyClaimed":
        return {errorName, message: "Shares for this batch have already been claimed."};
      case "ECV_RedeemEpochNotClaimable":
        return {errorName, message: "This quarterly withdrawal has not finalized yet."};
      case "ECV_MaxOpenLtvExceeded":
        return {errorName, message: "Borrowing is paused because vault LTV is at or above the safety ceiling."};
      case "ECV_BorrowRateTooHigh":
        return {errorName, message: "New borrowing is paused because the live borrow rate exceeds the vault safety cap."};
      case "ECV_SlippageExceeded":
      case "Router_SlippageExceeded":
      case "DiscountRouter_SlippageExceeded":
        return {errorName, message: "Live execution price moved outside your slippage protection; please re-quote."};
      case "ECV_BatchSizeMismatch":
        return {
          errorName,
          message: "The pending deposit batch changed while preparing this transaction; refresh and retry.",
        };
      case "ECV_TransferToVaultForbidden":
        return {errorName, message: "Cannot transfer vault shares directly to the vault contract address."};
      case "ECV_VaultNotKycAllowed":
        return {errorName, message: "Vault compliance onboarding is still pending."};
      case "Router_NoAvailableRoute":
        return {errorName, message: "No active on-chain execution route returned a valid quote."};
      case "Oracle_StaleFeed":
      case "Oracle_ZeroPrice":
      case "Oracle_IncompleteRound":
        return {errorName, message: "Market price feeds are temporarily updating; please retry in a moment."};
      case "DiscountHook_PrimaryFeedStale":
      case "DiscountHook_PrimaryFeedInvalid":
        return {
          errorName,
          message: "Chainlink 24/5 equity feed is currently closed or updating; instant swaps resume once live pricing updates.",
        };
      case "Oracle_FeedDivergence":
        return {errorName, message: "Primary and secondary price feeds temporarily diverged; execution is paused for safety."};
      case "DiscountHook_Paused":
        return {errorName, message: "The instant liquidity pool is currently paused by risk controls."};
      case "DiscountHook_ResaleDisabled":
        return {errorName, message: "Discount buys are currently disabled on this pool."};
      case "DiscountHook_VaultEmpty":
        return {errorName, message: "This vault has no active supply yet; instant swaps open once the vault is seeded."};
      case "DiscountHook_ZeroNav":
        return {errorName, message: "Vault net asset value is currently zero or unavailable; instant swaps are halted."};
      case "DiscountHook_ZeroOutput":
      case "DiscountRouter_ZeroOutput":
        return {errorName, message: "Amount is too small to produce a non-zero output."};
      case "DiscountHook_AmountOverflow":
      case "DiscountRouter_AmountOverflow":
        return {errorName, message: "Amount exceeds the maximum supported swap size."};
      case "DiscountHook_CowOrderInFlight":
        return {errorName, message: "Instant swaps pause briefly while an automated vault equity order is filling."};
      case "DiscountHook_MorphoLtvUnsafe":
        return {errorName, message: "Instant swaps are temporarily paused while vault leverage rebalances."};
      case "DiscountHook_ReservedSurplusPending":
        return {
          errorName,
          message: "Instant swaps are temporarily paused while pending vault reserves settle.",
        };
      case "DiscountHook_UnadoptedTargetSurplus":
        return {
          errorName,
          message: "Discount buys are temporarily paused while a vault surplus sweep completes; instant exits remain open.",
        };
      case "DiscountHook_InsufficientUsdcLiquidity": {
        const [required, available] = decoded.args as readonly [bigint, bigint];
        return {
          errorName,
          message: `Requested exit (${fmtUsdcShort(required)}) exceeds the pool's available USDC buffer (${fmtUsdcShort(available)}).`,
        };
      }
      case "DiscountHook_InsufficientShareInventory": {
        const [required, available] = decoded.args as readonly [bigint, bigint];
        return {
          errorName,
          message: `Requested purchase (${fmtSharesShort(required)} shares) exceeds pool inventory (${fmtSharesShort(available)} shares available).`,
        };
      }
      case "DiscountHook_ExceedsSingleSwapCap": {
        const [amountUsdc, capUsdc] = decoded.args as readonly [bigint, bigint];
        return {
          errorName,
          message: `Swap size (${fmtUsdcShort(amountUsdc)}) exceeds the single-swap cap (${fmtUsdcShort(capUsdc)}).`,
        };
      }
      case "DiscountHook_ExceedsDailyOutflowCap": {
        const [, dailyCap] = decoded.args as readonly [bigint, bigint];
        return {
          errorName,
          message: `This exit would exceed the pool's rolling 24-hour USDC outflow cap (${fmtUsdcShort(dailyCap)}).`,
        };
      }
      case "DiscountHook_VaultAllowlistNotReady":
      case "DiscountHook_HookNotKycAllowed":
        return {
          errorName,
          message: "Vault allowlist permissions for the instant liquidity pool are updating; please try again shortly.",
        };
      case "DiscountRouter_Expired":
        return {errorName, message: "Swap quote deadline expired before confirmation; please retry."};
      case "DiscountRouter_UnauthorizedHook":
        return {errorName, message: "This instant liquidity pool is not currently authorized on the router."};
      case "DiscountRouter_InvalidReceiver":
        return {errorName, message: "Recipient address cannot be a contract blackhole or zero address."};
      case "DiscountRouter_UnexpectedInputDelta":
      case "CurrencyNotSettled":
      case "HookCallFailed":
        return {errorName, message: "Instant swap settlement could not complete on-chain; please re-quote and retry."};
      case "PoolNotInitialized":
        return {errorName, message: "This instant liquidity pool has not been initialized yet."};
      case "ERC20InsufficientBalance":
        return {errorName, message: "Insufficient token balance in your wallet for this transaction."};
      case "ERC20InsufficientAllowance":
        return {errorName, message: "Token approval is below the requested amount; approve and retry."};
      case "SafeERC20FailedOperation":
      case "ERC20TransferFailed":
        return {errorName, message: "Token transfer failed; verify your wallet balance, approval, and compliance status."};
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/**
 * Decodes strictly known typed Solidity custom errors from revert hex bytes (including recursive
 * Uniswap v4 `PoolManager` `WrappedError` unwrapping) without ever reflecting raw RPC/fetch error
 * strings (safe to call in server-side API routes).
 */
export function decodeEquityCarryCustomError(err: unknown): {errorName: string; message: string} | null {
  const hexData = extractHexErrorData(err);
  if (!hexData) return null;
  return decodeEquityCarryHexError(hexData, 0);
}

export function decodeEquityCarryError(err: unknown): string {
  if (!err) return "Transaction failed.";

  // Decode typed custom Solidity errors when viem/RPC supplies revert data.
  const custom = decodeEquityCarryCustomError(err);
  if (custom) return custom.message;

  const raw = err instanceof Error ? err.message : String(err);
  if (/User rejected|user denied|rejected the request/i.test(raw)) {
    return "Request cancelled in your wallet.";
  }
  if (/ECV_DepositBelowMinimum/i.test(raw)) {
    return "Deposit amount is below the vault minimum ($1,000 USDC for the first deposit; $100 USDC thereafter).";
  }
  if (/ECV_NotAllowlisted/i.test(raw)) {
    return "This wallet is not yet allowlisted for deposits into this vault.";
  }
  if (/transfer amount exceeds balance|ERC20InsufficientBalance/i.test(raw)) {
    return "Insufficient token balance in your wallet for this transaction.";
  }
  if (/transfer amount exceeds allowance|ERC20InsufficientAllowance/i.test(raw)) {
    return "Token approval is below the requested amount; approve and retry.";
  }
  if (/insufficient funds for gas|insufficient funds for intrinsic/i.test(raw)) {
    return "Insufficient ETH in your wallet to cover Ethereum network gas fees.";
  }
  const shortMsg =
    err && typeof err === "object" && typeof (err as {shortMessage?: unknown}).shortMessage === "string"
      ? (err as {shortMessage: string}).shortMessage.trim()
      : "";
  const source = shortMsg.length > 0 ? shortMsg : raw;
  const lines = source
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const firstLine = lines[0] ?? source;
  const display = firstLine.endsWith(":") && lines[1] ? `${firstLine} ${lines[1]}` : firstLine;
  return display.slice(0, 260);
}
