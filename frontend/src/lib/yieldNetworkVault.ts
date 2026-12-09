import {BaseError, ContractFunctionRevertedError, getAddress, isAddress, parseAbi, type Abi, type Address} from "viem";
import {PROTOCOL_ERRORS} from "@/lib/abi";
import {decodeWriteError, type DecodedError} from "@/lib/errors";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const MAX_SAFE_UTC_TIMESTAMP_SEC = 8_640_000_000_000; // ECMAScript Date max (+/- 8.64e15 ms)

export const YN_LAUNCH_TIERS = [
  {tier: 1 as const, label: "Days 1–30", days: 30, floorBps: 1_400, floorLabel: "14.00% p.a."},
  {tier: 2 as const, label: "Days 31–60", days: 30, floorBps: 1_300, floorLabel: "13.00% p.a."},
  {tier: 3 as const, label: "Days 61–90", days: 30, floorBps: 1_200, floorLabel: "12.00% p.a."},
] as const;

export const YN_POST_LAUNCH_TARGET_LABEL = "~12% net variable target";
export const YN_PROGRAM_DAYS = 90;
export const YN_YEAR_DAYS = 365;
export const YN_DEFAULT_DEADLINE_SEC = 20 * 60; // 20 minutes
export const YN_SLIPPAGE_BPS = 50n; // 0.50% default slippage tolerance
export const MAX_ESTIMATE_PRINCIPAL_USD = 1_000_000_000_000; // $1T display/estimator cap
export const MAX_ESTIMATE_APR_PCT = 100; // 100% APR estimator cap

/** Build-time switch: OFF unless explicitly set to exact `"true"`. */
export function ynVaultBuildEnabled(envValue: string | undefined = process.env.NEXT_PUBLIC_YN_VAULT_ENABLED): boolean {
  return envValue === "true";
}

/**
 * Validated, strictly EIP-55 checksummed YieldNetworkVault address with ZERO whitespace padding (`CRV-YN-FE-02`).
 * Rejects lowercase-only, uppercase-only, broken mixed-case checksums, whitespace-padded strings, and 0x0.
 */
export function ynVaultAddress(envValue: string | undefined = process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS): Address | null {
  if (!envValue || envValue !== envValue.trim()) return null;
  if (!isAddress(envValue, {strict: true}) || getAddress(envValue) !== envValue) return null;
  if (envValue.toLowerCase() === ZERO_ADDRESS) return null;
  return envValue;
}

/** Validated, strictly EIP-55 checksummed optional Sylva sponsor address (`CRV-YN-FE-02`). */
export function ynSylvaAddress(envValue: string | undefined = process.env.NEXT_PUBLIC_YN_SYLVA_ADDRESS): Address | null {
  if (!envValue || envValue !== envValue.trim()) return null;
  if (!isAddress(envValue, {strict: true}) || getAddress(envValue) !== envValue) return null;
  if (envValue.toLowerCase() === ZERO_ADDRESS) return null;
  return envValue;
}

/**
 * Exact minimal read selectors on `YieldNetworkVault` used by `/yn` (`CRV-YN-FE-01` least privilege).
 * Permitted both top-level and inside `Multicall3.aggregate3` ONLY when `NEXT_PUBLIC_YN_VAULT_ENABLED === "true"`.
 */
export const YN_VAULT_READ_SIGNATURES = [
  "tvlCapUsdc()",
  "allowlistEnabled()",
  "depositsPaused()",
  "launchAt()",
  "programEndsAt()",
  "programState()",
  "currentFloorTier()",
  "minDepositUsdc()",
  "isAccrualFresh()",
  "totalActiveShares()",
  "totalActiveAssetsUsdfr()",
  "subsidyBalanceUsdc()",
  "totalSubsidyFundedUsdc()",
  "reservedSubsidyObligationUsdc()",
  "lossScaleWad()",
  "depositorAllowed(address)",
  "users(address)",
  "withdrawals(uint256)",
  "previewUserShortfall(address)",
  "previewUserFixedTerm(address)",
  "getUserRequestCount(address)",
  "getUserRequestIdsSlice(address,uint256,uint256)",
] as const;

/**
 * Exact state-changing `YieldNetworkVault` write selectors simulated by browser wallets (`CRV-YN-FE-01`).
 * Strictly enforced as `DEPTH_ZERO_ONLY_SELECTORS` in `/api/rpc` (FORBIDDEN inside `Multicall3.aggregate3`).
 */
export const YN_VAULT_WRITE_SIGNATURES = [
  "deposit(uint256,uint256,uint256)",
  "requestWithdraw(uint256)",
  "requestWithdrawAll(uint256)",
  "withdrawDustAsSUSDfr()",
  "claimWithdrawal(uint256,uint256,uint256)",
  "claimWithdrawalAsUSDfr(uint256)",
  "claimShortfall()",
] as const;

/** Combined canonical function signatures permitted on `YieldNetworkVault` through `/api/rpc` when enabled. */
export const YN_VAULT_RPC_SIGNATURES = [
  ...YN_VAULT_READ_SIGNATURES,
  ...YN_VAULT_WRITE_SIGNATURES,
] as const;

const YN_CORE_ABI = parseAbi([
  // Exact minimal view surface used by /yn
  "function tvlCapUsdc() view returns (uint256)",
  "function allowlistEnabled() view returns (bool)",
  "function depositsPaused() view returns (bool)",
  "function launchAt() view returns (uint64)",
  "function programEndsAt() view returns (uint64)",
  "function programState() view returns (uint8)",
  "function currentFloorTier() view returns (uint8 tier, uint16 floorBps, uint64 secondsRemainingInProgram)",
  "function minDepositUsdc() view returns (uint256)",
  "function isAccrualFresh() view returns (bool)",
  "function totalActiveShares() view returns (uint256)",
  "function totalActiveAssetsUsdfr() view returns (uint256)",
  "function subsidyBalanceUsdc() view returns (uint256)",
  "function totalSubsidyFundedUsdc() view returns (uint256)",
  "function reservedSubsidyObligationUsdc() view returns (uint256)",
  "function lossScaleWad() view returns (uint256)",
  "function depositorAllowed(address account) view returns (bool)",
  "function users(address account) view returns (uint256 activeShares, uint256 activePrincipal18, uint256 depositedBasis18, uint256 floorFactorPaid, int256 yieldIndexPaid, uint256 cumReq18, int256 cumActSigned18, uint256 claimedShortfall18, uint256 settledSurplus18, uint256 owedUsdcSnapshot, bool countedUnsettled, bool programSettled)",
  "function withdrawals(uint256 requestId) view returns (address owner, uint256 shares, uint64 requestedAt, uint256 claimedUsdfr)",
  "function previewUserShortfall(address account) view returns (uint256 totalAccruedUsdc, uint256 claimedUsdc, uint256 claimableNowUsdc, uint256 pendingSylvaTopUpUsdc, bool claimUnlocked)",
  "function previewUserFixedTerm(address account) view returns (uint256 grossActiveShares, uint256 pendingSurplusShares, uint256 netWithdrawableShares, uint256 pendingSurplusUsdfr, uint256 settledSurplusUsdfr, uint256 unpaidShortfallUsdc, bool isProgramSettled)",
  "function getUserRequestCount(address account) view returns (uint256)",
  "function getUserRequestIdsSlice(address account, uint256 offset, uint256 limit) view returns (uint256[])",
  // User write actions (strictly depth-0 only on /api/rpc)
  "function deposit(uint256 usdcAmount, uint256 minSharesOut, uint256 deadline) returns (uint256 sharesOut)",
  "function requestWithdraw(uint256 shares) returns (uint256 queueRequestId)",
  "function requestWithdrawAll(uint256 minSharesOut) returns (uint256 queueRequestId, uint256 sharesQueued)",
  "function withdrawDustAsSUSDfr() returns (uint256 sharesOut)",
  "function claimWithdrawal(uint256 queueRequestId, uint256 minUsdcOut, uint256 deadline) returns (uint256 usdcOut)",
  "function claimWithdrawalAsUSDfr(uint256 queueRequestId) returns (uint256 usdfrOut)",
  "function claimShortfall() returns (uint256 usdcPaid)",
  // YieldNetworkVault & inherited OZ custom errors
  "error YN_ZeroAddress()",
  "error YN_ZeroAmount()",
  "error YN_NotAContract(address target)",
  "error YN_InvalidDecimals(address token, uint8 expected, uint8 actual)",
  "error YN_InvalidProtocolBinding()",
  "error YN_LegacyVestingActive()",
  "error YN_UsdfrPaused()",
  "error YN_SeniorImpairmentActive()",
  "error YN_VaultNotProtocolExempt()",
  "error YN_InvalidRecipient(address recipient)",
  "error YN_DeadlineExpired(uint256 deadline, uint256 currentTimestamp)",
  "error YN_SlippageExceeded(uint256 minExpected, uint256 actual)",
  "error YN_DepositsPaused()",
  "error YN_SanctionedAddress(address account)",
  "error YN_DepositorNotAllowlisted(address account)",
  "error YN_DepositBelowMinimum(uint256 amountUsdc, uint256 minUsdc)",
  "error YN_TvlCapExceeded(uint256 projectedTvlUsdc, uint256 tvlCapUsdc)",
  "error YN_InsufficientActiveShares(uint256 requested, uint256 available)",
  "error YN_InsufficientSurplusShares(uint256 requested, uint256 available)",
  "error YN_RemainingPositionBelowQueueMinimum(uint256 remainingValueUsdfr, uint256 minRedemptionValue)",
  "error YN_PositionAboveQueueMinimum(uint256 positionValueUsdfr, uint256 minRedemptionValue)",
  "error YN_NotWithdrawalOwner(uint256 requestId, address caller)",
  "error YN_NothingClaimable(uint256 requestId)",
  "error YN_ZeroSharesMinted()",
  "error YN_AccrualStale()",
  "error YN_ShortfallLockedUntilProgramEndOrExit(uint64 unlocksAt)",
  "error YN_ProgramStillActive(uint64 endsAt)",
  "error YN_PreLaunchSubsidyLocked(uint64 unlocksAt)",
  "error YN_ExceedsExcessSubsidy(uint256 requested, uint256 maxWithdrawable)",
  "error YN_ExceedsRescuableBalance(address token, uint256 requested, uint256 maxRescuable)",
  "error YN_UnexpectedAssetDelta(uint256 expectedMin, uint256 actual)",
  "error SafeCastOverflowedUintDowncast(uint8 bits, uint256 value)",
  "error AccessControlInvalidDefaultAdmin(address defaultAdmin)",
  "error AccessControlEnforcedDefaultAdminDelay(uint48 schedule)",
  "error AccessControlEnforcedDefaultAdminRules()",
  "error AccessControlBadConfirmation()",
]);

/** Full typed ABI for reads (keeps exact viem tuple inference). */
export const YIELD_NETWORK_VAULT_ABI = YN_CORE_ABI;

/** Full write ABI combining YN errors AND canonical downstream protocol errors (`[H-02]`). */
export const YIELD_NETWORK_VAULT_WRITE_ABI: Abi = [...YN_CORE_ABI, ...PROTOCOL_ERRORS];

export type YnTierBreakdown = {
  tier: 1 | 2 | 3;
  label: string;
  days: number;
  floorBps: number;
  requiredFloorUsd: number;
  baseYieldUsd: number;
  sylvaShortfallUsd: number;
  retainedSurplusUsd: number;
};

export type Yn90DayEstimate = {
  principalUsd: number;
  assumedVariableAprPct: number;
  coveredDays: number;
  tiers: YnTierBreakdown[];
  totalRequiredFloorUsd: number;
  totalBaseYieldUsd: number;
  totalSylvaShortfallUsd: number;
  totalRetainedSurplusUsd: number;
  totalCombinedYieldUsd: number;
  blendedAprPct: number;
  principalClamped: boolean;
  aprClamped: boolean;
};

/**
 * Pure deterministic simple-linear 90-day fixed-rate estimator matching `YieldNetworkVault.floorFactorAt`.
 * Flags `principalClamped` / `aprClamped` explicitly so the UI surfaces out-of-range warnings (`CRV-YN-FE-09`).
 */
export function estimate90DayLaunchFloor(
  principalUsd: number,
  assumedVariableAprPct: number,
  elapsedProgramDays = 0,
): Yn90DayEstimate {
  const principalClamped = Number.isFinite(principalUsd) && principalUsd > MAX_ESTIMATE_PRINCIPAL_USD;
  const aprClamped = Number.isFinite(assumedVariableAprPct) && assumedVariableAprPct > MAX_ESTIMATE_APR_PCT;
  const safePrincipal =
    Number.isFinite(principalUsd) && principalUsd > 0 ? Math.min(principalUsd, MAX_ESTIMATE_PRINCIPAL_USD) : 0;
  const safeApr =
    Number.isFinite(assumedVariableAprPct) && assumedVariableAprPct >= 0
      ? Math.min(assumedVariableAprPct, MAX_ESTIMATE_APR_PCT)
      : 0;
  const safeElapsed =
    Number.isFinite(elapsedProgramDays) && elapsedProgramDays > 0
      ? Math.min(elapsedProgramDays, YN_PROGRAM_DAYS)
      : 0;

  let cursor = 0;
  const tiers: YnTierBreakdown[] = [];

  for (const t of YN_LAUNCH_TIERS) {
    const tierStart = cursor;
    const tierEnd = cursor + t.days;
    cursor = tierEnd;
    const activeStart = Math.max(tierStart, safeElapsed);
    const activeDays = Math.max(0, tierEnd - activeStart);

    const requiredFloorUsd = safePrincipal * (t.floorBps / 10_000) * (activeDays / YN_YEAR_DAYS);
    const baseYieldUsd = safePrincipal * (safeApr / 100) * (activeDays / YN_YEAR_DAYS);
    const sylvaShortfallUsd = Math.max(0, requiredFloorUsd - baseYieldUsd);
    const retainedSurplusUsd = Math.max(0, baseYieldUsd - requiredFloorUsd);

    tiers.push({
      tier: t.tier,
      label: t.label,
      days: activeDays,
      floorBps: t.floorBps,
      requiredFloorUsd,
      baseYieldUsd,
      sylvaShortfallUsd,
      retainedSurplusUsd,
    });
  }

  const coveredDays = tiers.reduce((acc, x) => acc + x.days, 0);
  const totalRequiredFloorUsd = tiers.reduce((acc, x) => acc + x.requiredFloorUsd, 0);
  const totalBaseYieldUsd = tiers.reduce((acc, x) => acc + x.baseYieldUsd, 0);
  const totalSylvaShortfallUsd = Math.max(0, totalRequiredFloorUsd - totalBaseYieldUsd);
  const totalRetainedSurplusUsd = Math.max(0, totalBaseYieldUsd - totalRequiredFloorUsd);
  const totalCombinedYieldUsd = totalRequiredFloorUsd;
  const blendedAprPct =
    safePrincipal > 0 && coveredDays > 0
      ? (totalCombinedYieldUsd / safePrincipal) * (YN_YEAR_DAYS / coveredDays) * 100
      : 0;

  return {
    principalUsd: safePrincipal,
    assumedVariableAprPct: safeApr,
    coveredDays,
    tiers,
    totalRequiredFloorUsd,
    totalBaseYieldUsd,
    totalSylvaShortfallUsd,
    totalRetainedSurplusUsd,
    totalCombinedYieldUsd,
    blendedAprPct: Number.isFinite(blendedAprPct) ? blendedAprPct : 0,
    principalClamped,
    aprClamped,
  };
}

/**
 * Exact decimal parser that NEVER rounds excess fractional digits up AND validates strict thousands
 * grouping so European decimal commas (`"1,5"`, `"100,50"`) can never silently multiply amounts 10x-100x (`CRV-YN-FE-04`).
 */
export function parseExactDecimalInput(
  raw: string,
  decimals: number,
): {value: bigint | null; error: string | null} {
  const trimmed = raw.trim();
  if (!trimmed) return {value: null, error: null};
  if (trimmed.includes(",")) {
    // CRV-YN-FE-04 / CRV-YN4-FE-04: Only permit strict non-leading-zero US thousands grouping
    // (`1,000` / `1,234,567.89`), rejecting European decimal commas (`"1,5"`, `"100,50"`, `"0,500"`, `"00,250"`).
    if (!/^[1-9]\d{0,2}(,\d{3})+(\.\d*)?$/.test(trimmed)) {
      return {
        value: null,
        error: "Invalid number format. Use '.' as the decimal separator and standard 3-digit comma groups (e.g. 1,000.50).",
      };
    }
  }
  const cleaned = trimmed.replace(/,/g, "");
  if (!/^\d+(\.\d*)?$/.test(cleaned)) {
    return {value: null, error: "Enter a valid non-negative decimal number."};
  }
  const [intPart, fracPart = ""] = cleaned.split(".");
  if (fracPart.length > decimals) {
    return {value: null, error: `Maximum ${decimals} decimal places supported.`};
  }
  const paddedFrac = fracPart.padEnd(decimals, "0");
  const combined = `${intPart}${paddedFrac}`;
  try {
    const val = BigInt(combined);
    if (val <= 0n) return {value: null, error: "Amount must be greater than zero."};
    return {value: val, error: null};
  } catch {
    return {value: null, error: "Amount is out of range."};
  }
}

export type DecodedQueueRequest = {
  owner: Address;
  sharesRemaining: bigint;
  assetsClaimable: bigint;
  epochRequested: bigint;
  requestedAt: number;
};

export function decodeQueueRequestTuple(raw: unknown): DecodedQueueRequest | null {
  if (!Array.isArray(raw) || raw.length < 5) return null;
  const [owner, sharesRemaining, assetsClaimable, epochRequested, requestedAt] = raw;
  if (
    typeof owner !== "string" ||
    typeof sharesRemaining !== "bigint" ||
    typeof assetsClaimable !== "bigint" ||
    typeof epochRequested !== "bigint" ||
    typeof requestedAt !== "bigint"
  ) {
    return null;
  }
  const reqAtNum = requestedAt <= BigInt(MAX_SAFE_UTC_TIMESTAMP_SEC) ? Number(requestedAt) : 0;
  return {
    owner: owner as Address,
    sharesRemaining,
    assetsClaimable,
    epochRequested,
    requestedAt: reqAtNum,
  };
}

export function formatSafeUtcTimestamp(tsSec: number | bigint | undefined): string {
  if (tsSec === undefined) return "–";
  const num = typeof tsSec === "bigint" ? (tsSec <= BigInt(MAX_SAFE_UTC_TIMESTAMP_SEC) ? Number(tsSec) : -1) : tsSec;
  if (!Number.isFinite(num) || num <= 0 || num > MAX_SAFE_UTC_TIMESTAMP_SEC) return "–";
  return `${new Date(num * 1000).toISOString().replace("T", " ").slice(0, 16)} UTC`;
}

export function formatYnDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds)) return "–";
  if (seconds <= 0) return "Ended";
  if (seconds < 60) return "< 1m";
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const mins = Math.floor((seconds % 3_600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

/** Computes the exact wallet slippage floor (`minUsdcOut`) submitted to `claimWithdrawal` (0.50% slippage; D070). */
export function computeYnMinUsdcOut(previewUsdcOut: bigint): bigint {
  return previewUsdcOut > 1n
    ? (previewUsdcOut * (10_000n - YN_SLIPPAGE_BPS)) / 10_000n || 1n
    : 1n;
}

export interface YnPrincipalBasisDisplay {
  /** Primary displayed principal amount (18-dec USDfr). */
  readonly primaryAmount18: bigint;
  /** Label describing the primary principal basis honestly. */
  readonly label: string;
  /** Optional secondary basis displayed when historical loss-scaling and unscaled basis diverge. */
  readonly secondaryAmount18?: bigint;
  readonly secondaryLabel?: string;
}

const WAD_18 = 10n ** 18n;

/**
 * Resolves the principal-basis display for a YieldNetworkVault account (YN-01 / D094a / H-02).
 *
 * During the 90-day fixed-rate term — and on Day 90+ for any account whose `programSettled` is
 * still `false` (unfinalized program or unsettled in-term depositor) — every deposit in
 * `activePrincipal18` was normalized by `lossScaleWad`, so `activePrincipal18 * lossScaleWad / 1e18`
 * is the exact surviving principal. Never flip an unsettled account solely on `programState === 4`.
 *
 * Once `programFinalized` AND `u.programSettled === true` (which only happens post-finalization),
 * subsequent post-term `recordDeposit` calls add raw unscaled `usdfrDelta` into both
 * `activePrincipal18` and `depositedBasis18`:
 *  - Pure post-term depositors (`activePrincipal18 === depositedBasis18` and all in-term accrual/
 *    settlement counters zero) show unscaled `depositedBasis18` cleanly with no misleading scaled row.
 *  - Settled accounts with in-term activity (possibly commingled with post-term deposits) show
 *    unscaled `depositedBasis18` plus an honest conservative lower-bound secondary row.
 */
export function computeYnPrincipalBasisDisplay(params: {
  activePrincipal18: bigint | undefined;
  depositedBasis18: bigint | undefined;
  lossScaleWad: bigint | undefined;
  programState: number | undefined;
  programSettled: boolean | undefined;
  cumReq18: bigint | undefined;
  cumActSigned18: bigint | undefined;
  settledSurplus18: bigint | undefined;
  claimedShortfall18: bigint | undefined;
}): YnPrincipalBasisDisplay | null {
  const {
    activePrincipal18,
    depositedBasis18,
    lossScaleWad,
    programState,
    programSettled,
    cumReq18,
    cumActSigned18,
    settledSurplus18,
    claimedShortfall18,
  } = params;
  if (
    activePrincipal18 === undefined ||
    depositedBasis18 === undefined ||
    lossScaleWad === undefined
  ) {
    return null;
  }
  const scaledPrincipal18 = (activePrincipal18 * lossScaleWad) / WAD_18;
  if (lossScaleWad === WAD_18) {
    return {
      primaryAmount18: scaledPrincipal18,
      label: "Surviving principal basis (last checkpointed)",
    };
  }
  if (programState === 4 && programSettled === true) {
    const isPostTermOnly =
      activePrincipal18 === depositedBasis18 &&
      cumReq18 === 0n &&
      cumActSigned18 === 0n &&
      claimedShortfall18 === 0n &&
      settledSurplus18 === 0n;
    if (isPostTermOnly) {
      return {
        primaryAmount18: depositedBasis18,
        label: "Post-term deposit basis (unscaled)",
      };
    }
    return {
      primaryAmount18: depositedBasis18,
      label: "Cumulative deposited basis (unscaled; includes any post-term deposits)",
      secondaryAmount18: scaledPrincipal18,
      secondaryLabel: "Conservative lower bound if all active basis were in-term (loss-scaled)",
    };
  }
  return {
    primaryAmount18: scaledPrincipal18,
    label: "Surviving principal basis (loss-adjusted)",
    secondaryAmount18: depositedBasis18,
    secondaryLabel: "Unscaled deposited basis",
  };
}

export const YN_ERROR_MESSAGES: Record<string, string> = {
  YN_ZeroAddress: "Invalid zero address.",
  YN_ZeroAmount: "Enter an amount greater than zero.",
  YN_LegacyVestingActive: "Deposits are blocked while legacy sUSDfr yield vesting is active.",
  YN_UsdfrPaused: "USDfr transfers are currently paused.",
  YN_SeniorImpairmentActive:
    "Deposits are blocked while an active senior impairment mark is declared on canonical sUSDfr.",
  YN_VaultNotProtocolExempt:
    "Yield Network vault is awaiting protocol exemption wiring in ComplianceRegistry before accepting deposits.",
  YN_InvalidRecipient: "Recipient address cannot be the vault contract itself.",
  YN_DeadlineExpired: "The transaction deadline expired before inclusion. Retry with a fresh quote.",
  YN_SlippageExceeded: "Execution moved below your minimum output protection. Refresh and retry.",
  YN_DepositsPaused: "New Yield Network deposits are currently paused.",
  YN_SanctionedAddress: "This address is restricted under the compliance sanctions screen.",
  YN_DepositorNotAllowlisted: "Your wallet is not on the active Yield Network depositor allowlist.",
  YN_DepositBelowMinimum: "Deposit is below the vault minimum ($1,000 for the launch deposit, $100+ thereafter).",
  YN_TvlCapExceeded: "This deposit exceeds the current Yield Network vault TVL cap.",
  YN_InsufficientActiveShares: "Withdrawal exceeds your net withdrawable sUSDfr shares in this vault.",
  YN_InsufficientSurplusShares: "Requested surplus claim exceeds crystallized retained sUSDfr shares.",
  YN_RemainingPositionBelowQueueMinimum:
    "Partial withdrawal would leave a residual below the canonical RedemptionQueue minimum + $1 buffer. Click MAX to withdraw your full balance instead.",
  YN_PositionAboveQueueMinimum:
    "Your position is above the RedemptionQueue minimum and must exit via the canonical 21-day RedemptionQueue.",
  YN_NotWithdrawalOwner: "Only the depositor who created this withdrawal request can claim it.",
  YN_NothingClaimable: "This withdrawal request has no settled USDfr ready to claim yet.",
  YN_ZeroSharesMinted: "Deposit is too small to mint shares.",
  YN_AccrualStale:
    "ReserveManager continuous accrual has a large pending checkpoint backlog. Run ReserveManager.checkpointAccrual() first.",
  YN_ShortfallLockedUntilProgramEndOrExit:
    "Shortfall claims unlock once the 90-day launch program completes or when you fully exit your active YN position.",
  YN_ProgramStillActive:
    "Excess Sylva subsidy and retained surplus shares cannot be withdrawn while the 90-day fixed-rate term is still active.",
  YN_PreLaunchSubsidyLocked: "Pre-launch Sylva escrow is inside its 7-day funding lock window.",
  YN_ExceedsExcessSubsidy: "Requested sweep exceeds the unreserved Sylva subsidy excess.",
  YN_ExceedsRescuableBalance: "Requested rescue exceeds non-protected token balance.",
  YN_UnexpectedAssetDelta: "Vault received fewer tokens than expected; transaction aborted for safety.",
  SafeCastOverflowedUintDowncast: "Numeric overflow during on-chain bounds cast.",
  AccessControlEnforcedDefaultAdminDelay: "Admin transfer delay has not elapsed yet.",
  AccessControlEnforcedDefaultAdminRules: "Admin role mutation restricted by 2-step admin rules.",
};

export function decodeYnWriteError(err: unknown, options?: {isLocalFork?: boolean}): DecodedError {
  if (err instanceof BaseError) {
    const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      const name = revert.data?.errorName ?? revert.signature ?? null;
      if (name && YN_ERROR_MESSAGES[name]) {
        return {message: YN_ERROR_MESSAGES[name], errorName: name};
      }
    }
  }
  return decodeWriteError(err, options);
}
