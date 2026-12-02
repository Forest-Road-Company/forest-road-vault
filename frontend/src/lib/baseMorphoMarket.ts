/**
 * Base mainnet (chain 8453) Morpho Blue market: 6-decimal native Circle USDC loan, 18-decimal `SUSDfrOFT` collateral,
 * 86% LLTV, priced by Forest Road's `SUSDfrMorphoOracle` (`loanDecimals = 6`, `priceScale = 10^6`).
 * Operational switches strictly default OFF (`=== "true"` only).
 */
import {decodeErrorResult, getAddress, isAddress, parseAbi, type Address, type Hex} from "viem";
import {ceilDiv, morphoMarketId, WAD, type MarketAction, type MarketLaunch, type MorphoMarketParams} from "./morphoMarket";
import {bpsPercent1, couponStepLines, MORPHO_REVERT_ABI, MORPHO_REASONS, percent1} from "./bscMorphoMarket";
import {isWalletRefusal} from "./walletRefusal";

/** Base produces 2-second blocks; 60 blocks = 120 seconds of wallet-vs-server drift headroom (`WEB-C01`). */
export const BASE_MAX_DRIFT_BLOCKS = 60n;
/** Owner decision W-D8 (b): Base Morpho page borrow buffer stays at 70% LTV, below the ~72.6% first-fall line. */
export const BASE_PAGE_BUFFER_LTV_BPS = 7_000n;
/** Single-step and 21-day coupon-miss marks matching `RUNBOOK_BASE_RATE_FEED.md` and `BSC_COUPON_STEPS`. */
export const BASE_COUPON_STEPS = {atOnceBps: 1558n, day1Bps: 1630n, day2Bps: 1700n, day7Bps: 2050n, day21Bps: 3050n} as const;
export const BASE_EXAMPLE_LTV_BPS = 8_000n;
/** Per-event lender bad-debt figures (W-D8 (c)) per 25,000 USDC lent at the 86% LLTV line. */
export const BASE_LENDER_LOSS = {perUsdcLent: 25_000n, firstFallUsdc: 1_489n, singleFallUsdc: 5_644n} as const;

export const BASE_MORPHO = {
  chainId: 8453,
  address: getAddress("0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb"),
  irm: getAddress("0x46415998764C29aB2a25CbeA6254146D50D22687"),
  /** Native Base Circle USDC (6 decimals). */
  loanToken: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
  lltv: 860_000_000_000_000_000n,
  loanDecimals: 6,
  collateralDecimals: 18,
  loanSymbol: "USDC",
  collateralSymbol: "sUSDfr",
  maxStaleness: 129_600n,
  /** Base `SUSDfrMorphoOracle`: price = feed.value (18 dec) * 10^6 (6-dec loan token). */
  priceScale: 10n ** 6n,
  /** 10^(18 - 6) = 10^12 scaling factor between 6-dec loan units and 18-dec USD fixed point. */
  loanToWadScale: 10n ** 12n,
  explorer: "https://basescan.org",
} as const;

export type BaseMorphoConfig = {
  susdfr: Address;
  oracle: Address;
  oracleCodeHash: Hex;
  rateFeed: Address;
  rateFeedCodeHash: Hex;
  marketId: Hex;
  fromBlock: bigint;
};

export type BaseMarketLaunch = Pick<MarketLaunch, "lending" | "borrowing">;
export const CLOSED_BASE_MARKET_LAUNCH: BaseMarketLaunch = {lending: false, borrowing: false};

export const BASE_ORACLE_ABI = parseAbi([
  "function price() view returns (uint256)",
  "function feed() view returns (address)",
  "function collateralToken() view returns (address)",
  "function loanToken() view returns (address)",
  "function loanDecimals() view returns (uint8)",
  "function priceScale() view returns (uint256)",
  "function maxStaleness() view returns (uint256)",
  "error MorphoOracle_GuardianFrozen()",
  "error MorphoOracle_Uninitialised()",
  "error MorphoOracle_Frozen(uint64 ethTimestamp)",
  "error MorphoOracle_Stale(uint256 staleness, uint256 maxStaleness)",
]);

export const BASE_RATE_FEED_ABI = parseAbi([
  "function latestRate() view returns (uint256 price, uint64 ethTimestamp, uint64 receivedAt, bool ok)",
  "function guardianFrozen() view returns (bool)",
]);

export function baseMarketParams(config: Pick<BaseMorphoConfig, "susdfr" | "oracle">): MorphoMarketParams {
  return {
    loanToken: BASE_MORPHO.loanToken,
    collateralToken: config.susdfr,
    oracle: config.oracle,
    irm: BASE_MORPHO.irm,
    lltv: BASE_MORPHO.lltv,
  };
}

export function baseMorphoMarketId(config: Pick<BaseMorphoConfig, "susdfr" | "oracle">): Hex {
  return morphoMarketId(baseMarketParams(config));
}

const EMPTY_CODE_HASH = "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470";

export function parseBaseMorphoConfig(raw: unknown): BaseMorphoConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("The Base market is not configured.");
  const v = raw as Record<string, unknown>;
  const addr = (x: unknown, name: string) => {
    if (typeof x !== "string" || !isAddress(x) || getAddress(x) !== x || /^0x0{40}$/i.test(x)) {
      throw new Error(`Invalid or unchecksummed Base market ${name}.`);
    }
    return getAddress(x);
  };
  const word = (x: unknown, name: string) => {
    if (typeof x !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(x) || /^0x0{64}$/.test(x)) throw new Error(`Invalid Base market ${name}.`);
    const lower = x.toLowerCase() as Hex;
    if (lower === EMPTY_CODE_HASH) throw new Error(`Invalid Base market ${name}: empty code hash.`);
    return lower;
  };
  const susdfr = addr(v.susdfr, "collateral token");
  const oracle = addr(v.oracle, "oracle");
  const rateFeed = addr(v.rateFeed, "rate feed");
  const oracleCodeHash = word(v.oracleCodeHash, "oracle code hash");
  const rateFeedCodeHash = word(v.rateFeedCodeHash, "rate feed code hash");
  if (oracleCodeHash === rateFeedCodeHash) throw new Error("Base market oracle and rate feed code hashes must differ.");
  const all = [BASE_MORPHO.address, BASE_MORPHO.irm, BASE_MORPHO.loanToken, susdfr, oracle, rateFeed].map((a) => a.toLowerCase());
  if (new Set(all).size !== all.length) throw new Error("Base market addresses overlap.");
  if (
    typeof v.fromBlock !== "string" ||
    !/^[1-9][0-9]{0,19}$/.test(v.fromBlock) ||
    BigInt(v.fromBlock) >= 1n << 64n
  ) {
    throw new Error("Invalid Base market start block.");
  }
  const config: BaseMorphoConfig = {
    susdfr,
    oracle,
    oracleCodeHash,
    rateFeed,
    rateFeedCodeHash,
    marketId: word(v.marketId, "id"),
    fromBlock: BigInt(v.fromBlock),
  };
  if (config.marketId !== baseMorphoMarketId(config).toLowerCase()) {
    throw new Error("The configured Base market id does not match derived parameters.");
  }
  return config;
}

/** Operational switches strictly default OFF (`=== "true"` only). */
export function baseMarketLaunch(env: Readonly<Record<string, string | undefined>>): BaseMarketLaunch {
  return {
    lending: env.BASE_MORPHO_LENDING_ENABLED === "true",
    borrowing: env.BASE_MORPHO_BORROWING_ENABLED === "true",
  };
}

export type BaseOracleState =
  | {status: "live"; price: bigint; value: bigint; ethTimestamp: bigint; receivedAt: bigint}
  | {status: "guardian-frozen"; ethTimestamp: bigint}
  | {status: "uninitialised"}
  | {status: "source-frozen"; ethTimestamp: bigint}
  | {status: "stale"; ethTimestamp: bigint; staleness: bigint; maxStaleness: bigint};

/** Reproduces `SUSDfrMorphoOracle.price()` on Base (`price = feed.value * 10^6`). */
export function deriveBaseOracleState(
  feed: {guardianFrozen: boolean; value: bigint; ethTimestamp: bigint; receivedAt: bigint; ok: boolean},
  blockTimestamp: bigint,
  maxStaleness: bigint = BASE_MORPHO.maxStaleness,
): BaseOracleState {
  if (feed.guardianFrozen) return {status: "guardian-frozen", ethTimestamp: feed.ethTimestamp};
  if (!feed.ok) return feed.ethTimestamp === 0n ? {status: "uninitialised"} : {status: "source-frozen", ethTimestamp: feed.ethTimestamp};
  const staleness = blockTimestamp > feed.ethTimestamp ? blockTimestamp - feed.ethTimestamp : 0n;
  if (staleness > maxStaleness) return {status: "stale", ethTimestamp: feed.ethTimestamp, staleness, maxStaleness};
  return {
    status: "live",
    price: feed.value * BASE_MORPHO.priceScale,
    value: feed.value,
    ethTimestamp: feed.ethTimestamp,
    receivedAt: feed.receivedAt,
  };
}

export function baseOracleStateMessage(o: BaseOracleState): string {
  switch (o.status) {
    case "live": return "The Base sUSDfr price feed is live.";
    case "guardian-frozen": return "The Base Safe has frozen the sUSDfr price feed. New borrowing, collateral withdrawals with debt, and liquidations are stopped until lifted.";
    case "uninitialised": return "The Base sUSDfr price feed has no current price from Ethereum: it has not received its first price, or its Ethereum sender was changed and the first price sent after the change has not arrived. Borrowing is not possible until it does.";
    case "source-frozen": return "The Base sUSDfr price feed is frozen because Ethereum stopped reporting a valid price, for example while the protocol records a backing deficit. New borrowing, collateral withdrawals with debt, and liquidations are stopped until a valid price arrives.";
    case "stale": return `The Base sUSDfr price is past its ${Math.floor(Number(o.maxStaleness) / 3600)} hour staleness limit. New borrowing, collateral withdrawals with debt, and liquidations are stopped until a fresh price arrives.`;
  }
}

/** Morpho Blue's exact on-chain oracle gate: `borrow` and `withdrawCollateral` with debt read the price. */
export function baseOracleBlocksAction(action: MarketAction, oracle: BaseOracleState, borrowShares: bigint): boolean {
  if (oracle.status === "live") return false;
  return action === "borrow" || (action === "withdrawCollateral" && borrowShares > 0n);
}

/**
 * Page-level action gate matching W-D3 (`BP-W2-04` / `WEB-C01`): blocks new lending (`supply`) while the Base
 * sUSDfr oracle is not live, because nobody can be liquidated meanwhile and interest keeps accruing.
 */
export function basePageBlocksAction(action: MarketAction, oracle: BaseOracleState, borrowShares: bigint): boolean {
  return baseOracleBlocksAction(action, oracle, borrowShares) || (action === "supply" && oracle.status !== "live");
}

export function basePageBlockMessage(action: MarketAction, oracle: BaseOracleState): string {
  return action === "supply" && oracle.status !== "live"
    ? `${baseOracleStateMessage(oracle)} New lending is closed on this page until a live price returns: nobody can be liquidated meanwhile and interest keeps accruing. Lent USDC can still be withdrawn, subject to liquidity.`
    : baseOracleStateMessage(oracle);
}

export function baseCouponStepLines(
  steps: {atOnceBps: bigint; day21Bps: bigint} = BASE_COUPON_STEPS,
  lltv: bigint = BASE_MORPHO.lltv,
  exampleBps: bigint = BASE_EXAMPLE_LTV_BPS,
) {
  return couponStepLines(steps, lltv, exampleBps);
}

/** Borrower & bad-debt disclosure matching `RUNBOOK_BASE_RATE_FEED.md` (BS-RF-04 / W-D8): includes ~72.6%, ~59.8%, ~80.9% bad-debt line, and 70% page buffer. */
export function baseCouponStepDisclosure(pageBufferBps: bigint = BASE_PAGE_BUFFER_LTV_BPS): string {
  const l = baseCouponStepLines();
  const page = WAD * pageBufferBps / 10_000n;
  const pageLine = page > l.firstStep ? "above the first-fall line" : page > l.day21 ? "below the first-fall line, but above the 21-day line" : "below both lines";
  return `If a coupon on the Ethereum credit book is missed, the sUSDfr price on Base can fall about ${bpsPercent1(BASE_COUPON_STEPS.atOnceBps)}% at once and about ${bpsPercent1(BASE_COUPON_STEPS.day21Bps)}% within 21 days. `
    + `With this market's ${percent1(BASE_MORPHO.lltv)}% limit, every position above about ${percent1(l.firstStep)}% loan-to-value is liquidated at the first fall, and above about ${percent1(l.day21)}% by day 21; `
    + `above about ${percent1(l.badDebt)}% the liquidation also leaves lenders a loss. A borrower at ${bpsPercent1(BASE_EXAMPLE_LTV_BPS)}% would lose about ${percent1(l.exampleCollateralLoss)}% of the collateral's value at the first fall, most of the position's equity (about ${percent1(l.exampleEquityLoss)}%). `
    + `This page lets you borrow up to ${bpsPercent1(pageBufferBps)}%: ${pageLine}.`;
}

/** Lender-side bad-debt disclosure (W-D8 (c)) for Base USDC lenders. */
export function baseLenderLossDisclosure(): string {
  const n = (v: bigint) => v.toLocaleString("en-US");
  return `A borrower who borrows at this market's ${percent1(BASE_MORPHO.lltv)}% line before such a fall, then liquidates their own position, leaves lenders about ${n(BASE_LENDER_LOSS.firstFallUsdc)} USDC of bad debt for every ${n(BASE_LENDER_LOSS.perUsdcLent)} USDC lent at the first fall, and about ${n(BASE_LENDER_LOSS.singleFallUsdc)} USDC for a single ${bpsPercent1(BASE_COUPON_STEPS.day21Bps)}% fall.`;
}

/** Plain-English Base Morpho Blue & oracle error mapping using shared `isWalletRefusal` (`BP-W2-01`) and raw eth_call hex decode. */
export function baseMarketErrorMessage(error: unknown): string {
  if (isWalletRefusal(error)) return "The wallet request was rejected.";
  const staleMsg = "The Base sUSDfr price is stale. New borrowing and collateral withdrawals with debt are stopped until a fresh price arrives.";
  const mapName = (name: string, args?: readonly unknown[]): string | null => {
    if (name === "MorphoOracle_GuardianFrozen") return baseOracleStateMessage({status: "guardian-frozen", ethTimestamp: 0n});
    if (name === "MorphoOracle_Uninitialised") return baseOracleStateMessage({status: "uninitialised"});
    if (name === "MorphoOracle_Frozen") return baseOracleStateMessage({status: "source-frozen", ethTimestamp: 0n});
    if (name === "MorphoOracle_Stale") return staleMsg;
    if (name === "ERC20InsufficientBalance") return "Your token balance is below this amount.";
    if (name === "ERC20InsufficientAllowance") return "Your token allowance is below this amount. Approve the market first.";
    if (name === "AddressBlocked") return "This address is subject to a compliance hold.";
    if (name === "EnforcedPause") return "Transfers are currently paused.";
    if (name === "Panic") return "The Base market contract reverted with an internal arithmetic error. Refresh and try again.";
    if (name === "Error" && Array.isArray(args) && typeof args[0] === "string" && args[0].trim()) {
      const mapped = MORPHO_REASONS[args[0]];
      if (mapped) return mapped.replace(/\bUSDT\b/g, "USDC");
      return args[0].replace(/https?:\/\/\S+/gi, "[provider]").trim().slice(0, 300);
    }
    return null;
  };
  let current: unknown = error;
  for (let depth = 0; depth < 12 && current && typeof current === "object"; depth++) {
    const e = current as {code?: unknown; data?: unknown; raw?: unknown; reason?: unknown; shortMessage?: unknown; cause?: unknown; error?: unknown; errorName?: unknown; args?: unknown};
    if (e.code === 4001) return "The wallet request was rejected.";
    const dataObj = e.data && typeof e.data === "object" ? e.data as {errorName?: unknown; args?: unknown; data?: unknown; originalError?: unknown} : undefined;
    const name = typeof e.errorName === "string" ? e.errorName : typeof dataObj?.errorName === "string" ? dataObj.errorName : null;
    if (name) {
      const decoded = mapName(name, Array.isArray(e.args) ? e.args : Array.isArray(dataObj?.args) ? dataObj.args : undefined);
      if (decoded) return decoded;
    }
    if (typeof e.reason === "string" && MORPHO_REASONS[e.reason]) {
      return MORPHO_REASONS[e.reason].replace(/\bUSDT\b/g, "USDC");
    }
    const rawHex = typeof e.raw === "string" ? e.raw : typeof e.data === "string" ? e.data : typeof dataObj?.data === "string" ? dataObj.data : undefined;
    if (typeof rawHex === "string" && /^0x[0-9a-fA-F]{8,}$/.test(rawHex)) {
      try {
        const d = decodeErrorResult({abi: MORPHO_REVERT_ABI, data: rawHex as Hex}) as {errorName: string; args?: readonly unknown[]};
        const decoded = mapName(d.errorName, d.args);
        if (decoded) return decoded;
      } catch {/* Unknown selector falls through below. */}
    }
    current = e.cause ?? e.error ?? dataObj?.originalError;
  }
  const text = error instanceof Error ? ((error as {shortMessage?: string}).shortMessage ?? error.message) : "The Base market action could not be completed.";
  return text.replace(/https?:\/\/\S+/gi, "[provider]").slice(0, 300);
}

/**
 * Threshold sUSDfr price (18-dec USDC per whole sUSDfr) at which a Base position becomes liquidatable.
 * Morpho Blue checks `borrowed (6 dec) > collateral (18 dec) * (v * 10^6) / 1e36 * lltv / 1e18`,
 * so `v* = ceil(borrowed * 10^12 * 1e36 / (collateral * lltv))`.
 */
export function baseLiquidationPrice(collateral18: bigint, borrowed6: bigint, lltv: bigint = BASE_MORPHO.lltv): bigint | null {
  if (borrowed6 <= 0n || collateral18 <= 0n || lltv <= 0n) return null;
  return ceilDiv(borrowed6 * BASE_MORPHO.loanToWadScale * WAD * WAD, collateral18 * lltv);
}

export function baseHealthFactor(liquidationDebt6: bigint, borrowed6: bigint): bigint | null {
  return borrowed6 <= 0n ? null : (liquidationDebt6 * WAD) / borrowed6;
}

export function baseMorphoReadTargets(config: Pick<BaseMorphoConfig, "susdfr" | "oracle" | "rateFeed">): Address[] {
  return [BASE_MORPHO.address, BASE_MORPHO.irm, BASE_MORPHO.loanToken, config.susdfr, config.oracle, config.rateFeed];
}
