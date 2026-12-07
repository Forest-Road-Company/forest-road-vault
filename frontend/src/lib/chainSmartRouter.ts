/**
 * Pure multi-venue smart-routing and liquidity efficiency engine shared by Base and BNB Chain
 * buy and sell/redeem surfaces. Deterministic bigint math, zero I/O, zero side effects.
 */
import {formatUnits} from "viem";
import {sourceAsset, type BscAsset} from "./bscBridge";
import {getBridgeNetwork} from "./bscNetworks";

export type SmartRouteVenue = "curve" | "direct" | "stake" | "mint" | "redeem";
export type SmartRouteSpeed = "instant" | "async" | "queue";
export type SmartRouteDirection = "buy" | "sell";

export type SmartRouteCandidate = {
  venue: SmartRouteVenue;
  label: string;
  speed: SmartRouteSpeed;
  speedLabel: string;
  available: boolean;
  unavailableReason?: string;
  /** Expected output in native token units (18-dec sUSDfr for buy; 6/18-dec stablecoin for sell). */
  expectedOut: bigint;
  /** Slippage/floor protected minimum output in native token units. */
  minOut: bigint;
  outputDecimals: number;
  outputSymbol: string;
  /** Gross output valued in 18-decimal USD so routes with fees can be compared fairly. */
  grossOutUsd18: bigint;
  /** Native gas/bridge message fee in wei (0n for single-tx local Curve swaps). */
  nativeFeeWei: bigint;
  nativeSymbol: "ETH" | "BNB";
  /** Estimated USD value (18 decimals) of bridge/message fees for display and net efficiency ranking. */
  feeUsd18: bigint;
  /** Optional portion of `feeUsd18` already deducted from `expectedOut`/`grossOutUsd18` (e.g., CCTP `maxFeeUsdc`), so `rankSmartRoutes` never double-deducts it. */
  feeAlreadyInGrossUsd18?: bigint;
  /** Net USD value (18 decimals) = max(0, grossOutUsd18 - (feeUsd18 - feeAlreadyInGrossUsd18)). */
  netOutUsd18: bigint;
  /** Signed price impact in bps relative to oracle NAV (negative = worse than NAV; null if N/A). */
  priceImpactBps: number | null;
  /** Pool output-side available liquidity in 18-decimal USD (Curve routes only). */
  poolLiquidityUsd18: bigint | null;
  /** Share of output-side pool depth consumed by this trade, in bps (0..10000). */
  depthUtilizationBps: number | null;
  /** Optional non-blocking warning (e.g., high pool depth utilization or low Stargate credit). */
  warning?: string | null;
  /** True when a queue route is frozen or below user floor so it must not be auto-recommended over a healthy route. */
  degraded?: boolean;
};

export type SmartRouteRanking = {
  recommended: SmartRouteVenue | null;
  reason: string;
  routes: SmartRouteCandidate[];
};

/** Default conservative native-token reference prices (18-decimal USD) used only for net-fee route comparison. */
export const DEFAULT_NATIVE_USD_18 = {
  ETH: 3_000n * 10n ** 18n,
  BNB: 600n * 10n ** 18n,
} as const;

/**
 * Realistic sUSDfr NAV corridor (18-decimal USD per 1 sUSDfr share) used to anchor untrusted wire
 * `oracleRate18` / `sharePriceUsd18` values so extreme tampered rates cannot invert smart-router
 * rankings (CRV-FC3-05). `sUSDfr` begins at $1.00 and accrues USDfr yield monotonically under normal
 * operations; [$0.80, $2.50] accommodates severe downside stress and >10 years of compounding.
 */
export const MIN_SHARE_PRICE_USD_18 = 800_000_000_000_000_000n;
export const MAX_SHARE_PRICE_USD_18 = 2_500_000_000_000_000_000n;

export function isValidSharePriceUsd18(price18: bigint): boolean {
  return price18 >= MIN_SHARE_PRICE_USD_18 && price18 <= MAX_SHARE_PRICE_USD_18;
}

/** Returns true iff two positive 18-decimal prices agree within `maxDeviationBps` relative to each other. */
export function sharePricesConsistent(a: bigint, b: bigint, maxDeviationBps = 2_500n): boolean {
  if (a <= 0n || b <= 0n) return false;
  const hi = a >= b ? a : b;
  const lo = a >= b ? b : a;
  return (hi - lo) * 10_000n <= hi * maxDeviationBps;
}

/**
 * CRV-FC4-02 / CRV-FC5-03 / CRV-FC5-06 / CRV-FC6-09: Fail CLOSED on any present Stargate buy quote
 * whose implied share price (from BOTH `quotedUsdc` AND decimal-normalized `amountIn` when present)
 * truncates to `0n`, diverges between `quotedUsdc` and `amountIn`, or lies outside the sUSDfr NAV
 * corridor, and independently cross-check ALL pairs: `(curve, stake)`, `(curve, direct)`, AND `(stake, direct)`.
 */
export function validateBscBuySmartQuotes<
  TCurve extends {oracleRate18: bigint},
  TStargate extends {
    quotedUsdc: bigint;
    expectedBscShares: bigint;
    amountIn?: bigint;
    asset?: BscAsset;
    sourceDecimals?: number;
  },
>(
  quotes: {curve: TCurve | null; direct: TStargate | null; stake: TStargate | null},
  options?: {sourceDecimals?: number},
): {
  curve: TCurve | null;
  direct: TStargate | null;
  stake: TStargate | null;
  refSharePrice18: bigint;
} {
  const resolveSourceDecimals = (q: TStargate): number | null => {
    // CRV-FC7-10 / CRV-FC8-11: Trusted caller `options.sourceDecimals`, canonical
    // `sourceAsset(q.asset).decimals`, or trusted network default (`testnet ? 6 : 18`) ALWAYS
    // govern. Untrusted quote-supplied `q.sourceDecimals` can NEVER override decimals and fails
    // closed whenever it disagrees with the trusted decimal count (whether or not `amountIn` is set).
    let trusted: number;
    if (options?.sourceDecimals !== undefined) {
      trusted = options.sourceDecimals;
    } else if (q.asset !== undefined) {
      try {
        trusted = sourceAsset(q.asset).decimals;
      } catch {
        return null;
      }
    } else {
      trusted = getBridgeNetwork().testnet ? 6 : 18;
    }
    if (!Number.isInteger(trusted) || trusted < 0 || trusted > 36) return null;
    if (q.sourceDecimals !== undefined && q.sourceDecimals !== trusted) return null;
    return trusted;
  };
  const checkedStargate = (q: TStargate | null): {quote: TStargate | null; implied: bigint | null} => {
    if (!q) return {quote: null, implied: null};
    if (q.quotedUsdc <= 0n || q.expectedBscShares <= 0n) return {quote: null, implied: null};
    const inputDecimals = resolveSourceDecimals(q);
    if (inputDecimals === null) return {quote: null, implied: null};
    const implied = (q.quotedUsdc * 10n ** 30n) / q.expectedBscShares;
    if (implied <= 0n || !isValidSharePriceUsd18(implied)) return {quote: null, implied: null};
    if (q.amountIn !== undefined) {
      if (q.amountIn <= 0n) return {quote: null, implied: null};
      const inputUsd18 = normalizeTo18(q.amountIn, inputDecimals);
      const impliedFromAmountIn = (inputUsd18 * 10n ** 18n) / q.expectedBscShares;
      if (
        impliedFromAmountIn <= 0n ||
        !isValidSharePriceUsd18(impliedFromAmountIn) ||
        !sharePricesConsistent(implied, impliedFromAmountIn, 500n)
      ) {
        return {quote: null, implied: null};
      }
    }
    return {quote: q, implied};
  };
  const stakeChecked = checkedStargate(quotes.stake);
  const directChecked = checkedStargate(quotes.direct);
  if (quotes.curve) {
    if (stakeChecked.implied !== null && !sharePricesConsistent(quotes.curve.oracleRate18, stakeChecked.implied, 2_500n)) {
      throw new Error("BNB Chain route oracle prices disagreed. Refresh the quote.");
    }
    if (directChecked.implied !== null && !sharePricesConsistent(quotes.curve.oracleRate18, directChecked.implied, 2_500n)) {
      throw new Error("BNB Chain route oracle prices disagreed. Refresh the quote.");
    }
  }
  // CRV-FC5-06: Independent pairwise check (never `else if`), closing triangle-inequality spreads up to 4,375 bps.
  if (
    stakeChecked.implied !== null &&
    directChecked.implied !== null &&
    !sharePricesConsistent(stakeChecked.implied, directChecked.implied, 2_500n)
  ) {
    throw new Error("BNB Chain route oracle prices disagreed. Refresh the quote.");
  }
  const refSharePrice18 =
    quotes.curve?.oracleRate18 ?? stakeChecked.implied ?? directChecked.implied ?? 10n ** 18n;
  return {
    curve: quotes.curve,
    direct: directChecked.quote,
    stake: stakeChecked.quote,
    refSharePrice18,
  };
}

/** Within 5 bps (0.05%) net USD efficiency, prefer an instant local swap over an async cross-chain route. */
export const INSTANT_TIE_BREAK_BPS = 5n;
/** Above 25% of a Curve pool's output-side liquidity, surface a pool-depth warning. */
export const CURVE_DEPTH_WARN_BPS = 2_500;
/** Above 75% of a Curve pool's output-side liquidity, surface a high-impact depth warning. */
export const CURVE_DEPTH_HIGH_BPS = 7_500;

export function normalizeTo18(amount: bigint, decimals: number): bigint {
  if (amount < 0n) throw new Error("Amount must be non-negative.");
  if (decimals === 18) return amount;
  if (decimals < 18) return amount * 10n ** BigInt(18 - decimals);
  return amount / 10n ** BigInt(decimals - 18);
}

/** Converts a native gas/bridge fee in wei into 18-decimal USD using a reference price (18-dec USD per 1 native token). */
export function nativeFeeToUsd18(nativeFeeWei: bigint, nativeUsdPrice18: bigint): bigint {
  if (nativeFeeWei <= 0n || nativeUsdPrice18 <= 0n) return 0n;
  return (nativeFeeWei * nativeUsdPrice18) / 10n ** 18n;
}

/** Converts an 18-decimal sUSDfr amount into 18-decimal USD using the 18-decimal share price. */
export function sharesToUsd18(shares18: bigint, sharePriceUsd18: bigint): bigint {
  if (shares18 <= 0n || sharePriceUsd18 <= 0n) return 0n;
  return (shares18 * sharePriceUsd18) / 10n ** 18n;
}

/** Computes signed price impact in basis points: ((actualUsd18 - fairUsd18) / fairUsd18) * 10_000. */
export function computePriceImpactBps(actualUsd18: bigint, fairUsd18: bigint): number | null {
  if (fairUsd18 <= 0n || actualUsd18 <= 0n) return null;
  const diff = actualUsd18 - fairUsd18;
  const bps = (diff * 10_000n) / fairUsd18;
  const clamped = bps > 100_000n ? 100_000n : bps < -100_000n ? -100_000n : bps;
  return Number(clamped);
}

/** Computes share of output-side pool balance consumed by `expectedOut`, in basis points (capped at 10,000). */
export function computeDepthUtilizationBps(expectedOut: bigint, poolOutBalance: bigint): number | null {
  if (poolOutBalance <= 0n) return 10_000;
  if (expectedOut <= 0n) return 0;
  const bps = (expectedOut * 10_000n) / poolOutBalance;
  return Number(bps > 10_000n ? 10_000n : bps);
}

export function netOutputUsd18(grossOutUsd18: bigint, feeUsd18: bigint): bigint {
  return grossOutUsd18 > feeUsd18 ? grossOutUsd18 - feeUsd18 : 0n;
}

function formatUsdShort(usd18: bigint): string {
  const num = Number(formatUnits(usd18, 18));
  if (!Number.isFinite(num)) return "$0.00";
  if (num >= 1_000_000) return `$${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `$${Math.round(num).toLocaleString("en-US")}`;
  return `$${num.toFixed(2)}`;
}

function formatOutShort(amount: bigint, decimals: number, symbol: string): string {
  const num = Number(formatUnits(amount, decimals));
  if (!Number.isFinite(num)) return `0 ${symbol}`;
  const digits = num >= 100 ? 2 : 4;
  return `${num.toLocaleString("en-US", {maximumFractionDigits: digits})} ${symbol}`;
}

export function curveDepthWarning(
  depthUtilizationBps: number | null,
  poolLiquidityUsd18: bigint | null,
  priceImpactBps: number | null,
): string | null {
  if (depthUtilizationBps !== null && depthUtilizationBps >= CURVE_DEPTH_HIGH_BPS) {
    const liq = poolLiquidityUsd18 !== null ? ` (~${formatUsdShort(poolLiquidityUsd18)} available)` : "";
    return `Uses ${(depthUtilizationBps / 100).toFixed(1)}% of local Curve pool depth${liq}; larger trades may execute better cross-chain.`;
  }
  if (priceImpactBps !== null && priceImpactBps <= -150) {
    return `Local Curve price impact is ${(priceImpactBps / 100).toFixed(2)}% vs NAV at current pool depth.`;
  }
  if (depthUtilizationBps !== null && depthUtilizationBps >= CURVE_DEPTH_WARN_BPS) {
    const liq = poolLiquidityUsd18 !== null ? ` (~${formatUsdShort(poolLiquidityUsd18)} available)` : "";
    return `Uses ${(depthUtilizationBps / 100).toFixed(1)}% of local Curve pool output liquidity${liq}.`;
  }
  return null;
}

function isDegradedQueueCandidate(c: SmartRouteCandidate): boolean {
  if (c.degraded === true) return true;
  if (c.speed !== "queue" || !c.warning) return false;
  return /(frozen|above par|below.*floor|cannot settle|paused)/i.test(c.warning);
}

/**
 * Ranks available routes by net USD-equivalent efficiency (`grossOutUsd18 - extraFee`), preferring healthy
 * routes over frozen/below-floor queues and preferring instant local Curve within exact `INSTANT_TIE_BREAK_BPS` (5 bps).
 */
export function rankSmartRoutes(
  candidates: readonly SmartRouteCandidate[],
  direction: SmartRouteDirection,
): SmartRouteRanking {
  const withNet = candidates.map((c) => {
    const extraFee =
      c.feeAlreadyInGrossUsd18 !== undefined && c.feeAlreadyInGrossUsd18 > 0n
        ? c.feeUsd18 > c.feeAlreadyInGrossUsd18
          ? c.feeUsd18 - c.feeAlreadyInGrossUsd18
          : 0n
        : c.feeUsd18;
    const signedNet = c.available ? c.grossOutUsd18 - extraFee : 0n;
    return {
      candidate: {
        ...c,
        netOutUsd18: c.available ? netOutputUsd18(c.grossOutUsd18, extraFee) : 0n,
      },
      signedNet,
      degraded: isDegradedQueueCandidate(c),
    };
  });

  const available = withNet.filter((x) => x.candidate.available && x.candidate.expectedOut > 0n);
  if (available.length === 0) {
    const firstReason = withNet.find((x) => x.candidate.unavailableReason)?.candidate.unavailableReason;
    return {
      recommended: null,
      reason: firstReason ?? "No route is currently available for this amount.",
      routes: withNet.map((x) => x.candidate),
    };
  }

  const sortedAvailable = [...available].sort((a, b) => {
    if (a.degraded !== b.degraded) return a.degraded ? 1 : -1;
    if (a.signedNet !== b.signedNet) {
      return b.signedNet > a.signedNet ? 1 : -1;
    }
    if (a.candidate.speed !== b.candidate.speed) {
      if (a.candidate.speed === "instant") return -1;
      if (b.candidate.speed === "instant") return 1;
      if (a.candidate.speed === "async") return -1;
      if (b.candidate.speed === "async") return 1;
    }
    return b.candidate.expectedOut > a.candidate.expectedOut ? 1 : b.candidate.expectedOut < a.candidate.expectedOut ? -1 : 0;
  });

  // Exact cross-multiplied tie-break: promote an instant route within exact 5.00 bps of the top non-instant route.
  let winnerEntry = sortedAvailable[0]!;
  if (winnerEntry.candidate.speed !== "instant" && !winnerEntry.degraded) {
    const bestInstant = sortedAvailable.find((x) => x.candidate.speed === "instant" && !x.degraded);
    if (bestInstant && winnerEntry.signedNet > 0n && bestInstant.signedNet > 0n) {
      const gap = winnerEntry.signedNet - bestInstant.signedNet;
      if (gap <= 0n || gap * 10_000n <= winnerEntry.signedNet * INSTANT_TIE_BREAK_BPS) {
        winnerEntry = bestInstant;
      }
    }
  }
  const winner = winnerEntry.candidate;

  const runnerUp = sortedAvailable.find((x) => x.candidate.venue !== winner.venue)?.candidate ?? null;
  let reason: string;
  if (!runnerUp) {
    const otherUnavailable = withNet.find((x) => !x.candidate.available && x.candidate.unavailableReason)?.candidate;
    reason = otherUnavailable
      ? `${winner.label} is the active route (${otherUnavailable.label} unavailable: ${otherUnavailable.unavailableReason}).`
      : `${winner.label} delivers ${formatOutShort(winner.expectedOut, winner.outputDecimals, winner.outputSymbol)} (${winner.speedLabel}).`;
  } else if (winner.speed === "instant") {
    const advantageUsd = winner.netOutUsd18 > runnerUp.netOutUsd18 ? winner.netOutUsd18 - runnerUp.netOutUsd18 : 0n;
    if (isDegradedQueueCandidate(runnerUp)) {
      reason = `${winner.label} settles instantly while ${runnerUp.label} currently has a settlement or floor warning.`;
    } else if (advantageUsd > 10n ** 16n) {
      reason = `${winner.label} is best by ~${formatUsdShort(advantageUsd)} net of bridge fees with instant settlement.`;
    } else {
      reason = `${winner.label} matches ${runnerUp.label} within 0.05% net of fees and settles instantly in one transaction.`;
    }
  } else {
    const advantageUsd = winner.netOutUsd18 > runnerUp.netOutUsd18 ? winner.netOutUsd18 - runnerUp.netOutUsd18 : 0n;
    const advantageBps =
      runnerUp.netOutUsd18 > 0n ? Number(((advantageUsd * 10_000n) / runnerUp.netOutUsd18)) : null;
    if (runnerUp.venue === "curve" && advantageBps !== null && advantageBps > 0) {
      const poolNote = runnerUp.poolLiquidityUsd18 !== null ? ` (${formatUsdShort(runnerUp.poolLiquidityUsd18)} Curve depth)` : "";
      reason = `${winner.label} delivers +${(advantageBps / 100).toFixed(2)}% (~${formatUsdShort(advantageUsd)}) more net value than the local Curve pool${poolNote}.`;
    } else if (advantageUsd > 10n ** 16n) {
      reason = `${winner.label} delivers ~${formatUsdShort(advantageUsd)} more net ${direction === "buy" ? "sUSDfr" : "stablecoin"} value than ${runnerUp.label}.`;
    } else {
      reason = `${winner.label} gives the highest net output (${formatOutShort(winner.expectedOut, winner.outputDecimals, winner.outputSymbol)}).`;
    }
  }

  // Place winner first, then remaining available in ranked order, then unavailable routes.
  const ordered: SmartRouteCandidate[] = [
    winner,
    ...sortedAvailable.filter((x) => x.candidate.venue !== winner.venue).map((x) => x.candidate),
    ...withNet.filter((x) => !x.candidate.available || x.candidate.expectedOut <= 0n).map((x) => x.candidate),
  ];

  return {
    recommended: winner.venue,
    reason,
    routes: ordered,
  };
}

const VALID_VENUES = new Set<SmartRouteVenue>(["curve", "direct", "stake", "mint", "redeem"]);
const VALID_SPEEDS = new Set<SmartRouteSpeed>(["instant", "async", "queue"]);

function parseBigIntField(raw: unknown, label: string): bigint {
  if (typeof raw === "bigint") {
    if (raw < 0n) throw new Error(`Invalid ${label}.`);
    return raw;
  }
  if (typeof raw !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(raw)) {
    throw new Error(`Invalid ${label}.`);
  }
  return BigInt(raw);
}

/** Browser-side strict parser for `SmartRouteRanking` JSON payloads (decimal-string bigints -> `bigint`). */
export function parseSmartRouteRanking(raw: unknown): SmartRouteRanking {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid smart-route ranking response.");
  }
  const v = raw as Record<string, unknown>;
  const recommended =
    v.recommended === null
      ? null
      : typeof v.recommended === "string" && VALID_VENUES.has(v.recommended as SmartRouteVenue)
        ? (v.recommended as SmartRouteVenue)
        : undefined;
  if (recommended === undefined) throw new Error("Invalid recommended route.");
  if (typeof v.reason !== "string" || !v.reason.trim()) throw new Error("Missing route comparison summary.");
  if (!Array.isArray(v.routes)) throw new Error("Invalid smart-route candidates.");

  const seenVenues = new Set<SmartRouteVenue>();
  const routes: SmartRouteCandidate[] = v.routes.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Invalid route candidate.");
    const r = item as Record<string, unknown>;
    if (typeof r.venue !== "string" || !VALID_VENUES.has(r.venue as SmartRouteVenue)) {
      throw new Error("Invalid candidate venue.");
    }
    const venue = r.venue as SmartRouteVenue;
    if (seenVenues.has(venue)) {
      throw new Error("Duplicate candidate venue.");
    }
    seenVenues.add(venue);
    if (typeof r.speed !== "string" || !VALID_SPEEDS.has(r.speed as SmartRouteSpeed)) {
      throw new Error("Invalid candidate speed.");
    }
    if (typeof r.label !== "string" || typeof r.speedLabel !== "string" || typeof r.available !== "boolean") {
      throw new Error("Invalid candidate metadata.");
    }
    if (
      typeof r.outputDecimals !== "number" ||
      !Number.isInteger(r.outputDecimals) ||
      r.outputDecimals < 0 ||
      r.outputDecimals > 36 ||
      typeof r.outputSymbol !== "string" ||
      !r.outputSymbol.trim()
    ) {
      throw new Error("Invalid candidate output units.");
    }
    if (r.nativeSymbol !== "ETH" && r.nativeSymbol !== "BNB") {
      throw new Error("Invalid candidate native symbol.");
    }
    return {
      venue,
      label: r.label,
      speed: r.speed as SmartRouteSpeed,
      speedLabel: r.speedLabel,
      available: r.available,
      unavailableReason: typeof r.unavailableReason === "string" ? r.unavailableReason.slice(0, 300) : undefined,
      expectedOut: parseBigIntField(r.expectedOut, "expectedOut"),
      minOut: parseBigIntField(r.minOut, "minOut"),
      outputDecimals: r.outputDecimals,
      outputSymbol: r.outputSymbol,
      grossOutUsd18: parseBigIntField(r.grossOutUsd18, "grossOutUsd18"),
      nativeFeeWei: parseBigIntField(r.nativeFeeWei, "nativeFeeWei"),
      nativeSymbol: r.nativeSymbol,
      feeUsd18: parseBigIntField(r.feeUsd18, "feeUsd18"),
      ...(r.feeAlreadyInGrossUsd18 !== undefined && r.feeAlreadyInGrossUsd18 !== null
        ? {feeAlreadyInGrossUsd18: parseBigIntField(r.feeAlreadyInGrossUsd18, "feeAlreadyInGrossUsd18")}
        : {}),
      netOutUsd18: parseBigIntField(r.netOutUsd18, "netOutUsd18"),
      priceImpactBps: typeof r.priceImpactBps === "number" && Number.isFinite(r.priceImpactBps) ? r.priceImpactBps : null,
      poolLiquidityUsd18:
        r.poolLiquidityUsd18 === null || r.poolLiquidityUsd18 === undefined
          ? null
          : parseBigIntField(r.poolLiquidityUsd18, "poolLiquidityUsd18"),
      depthUtilizationBps:
        typeof r.depthUtilizationBps === "number" && Number.isFinite(r.depthUtilizationBps) ? r.depthUtilizationBps : null,
      warning: typeof r.warning === "string" ? r.warning.slice(0, 300) : null,
      ...(typeof r.degraded === "boolean" ? {degraded: r.degraded} : {}),
    };
  });

  if (recommended !== null) {
    const rec = routes.find((r) => r.venue === recommended);
    if (!rec || !rec.available || rec.expectedOut <= 0n) {
      throw new Error("Recommended route is not an available candidate.");
    }
  }

  return {recommended, reason: v.reason.slice(0, 400), routes};
}

const CANONICAL_VENUE_META: Record<
  SmartRouteVenue,
  {label: string; speed: SmartRouteSpeed; speedLabel: string}
> = {
  curve: {label: "Local Curve Pool", speed: "instant", speedLabel: "Instant · 1 tx"},
  direct: {label: "Ethereum Market (Direct)", speed: "async", speedLabel: "Cross-chain · ~2-5 min"},
  stake: {label: "Ethereum Market (Stake)", speed: "async", speedLabel: "Cross-chain · ~2-5 min"},
  mint: {label: "Ethereum 1:1 Mint", speed: "async", speedLabel: "Cross-chain · ~15-20 min"},
  redeem: {label: "Ethereum 1:1 Queue", speed: "queue", speedLabel: "1:1 FIFO Queue"},
};

export type VerifiedRouteFact = {
  expectedOut: bigint;
  minOut: bigint;
  outputDecimals: number;
  outputSymbol: string;
  nativeFeeWei: bigint;
  nativeSymbol: "ETH" | "BNB";
  grossOutUsd18: bigint;
  feeUsd18: bigint;
  feeAlreadyInGrossUsd18?: bigint;
  label?: string;
  speed?: SmartRouteSpeed;
  speedLabel?: string;
  priceImpactBps?: number | null;
  poolLiquidityUsd18?: bigint | null;
  depthUtilizationBps?: number | null;
  degraded?: boolean;
  requiredWarning?: string | null;
};

/**
 * Browser-side reconciliation of untrusted wire `SmartRouteRanking` against locally verified quote objects (`CRV-WEB-04`, `CRV-FC-04`).
 * Constructs every available candidate STRICTLY from the locally verified `verified` facts map (never trusting wire
 * `routes` membership, `degraded`, `speed`, `warning`, `grossOutUsd18`, `feeUsd18`, or risk metrics), then re-runs
 * `rankSmartRoutes` locally so a tampered server ranking cannot hide, demote, or spoof any route.
 */
export function reconcileSmartRouteRanking(
  wire: SmartRouteRanking,
  verified: Partial<Record<SmartRouteVenue, VerifiedRouteFact | null>>,
  direction: SmartRouteDirection,
): SmartRouteRanking {
  const wireByVenue = new Map<SmartRouteVenue, SmartRouteCandidate>();
  for (const r of wire.routes) {
    if (!wireByVenue.has(r.venue)) wireByVenue.set(r.venue, r);
  }
  // CRV-FC2-06: Only consider venues explicitly present in `verified` (discard wire-only venues),
  // omit unavailable/disabled venues not present in `wire.routes` (never synthesize phantom cards),
  // and always derive `label` and `speedLabel` strictly from canonical local metadata.
  const orderedVenues: SmartRouteVenue[] = [];
  for (const k of Object.keys(verified) as SmartRouteVenue[]) {
    if (!VALID_VENUES.has(k) || orderedVenues.includes(k)) continue;
    const fact = verified[k];
    if (fact || wireByVenue.has(k)) {
      orderedVenues.push(k);
    }
  }

  const sanitizeReason = (raw: string | undefined): string => {
    if (!raw || typeof raw !== "string") return "Verified quote unavailable for this route.";
    const cleaned = raw.replace(/https?:\/\/\S+/gi, "[link]").trim();
    return cleaned ? cleaned.slice(0, 240) : "Verified quote unavailable for this route.";
  };

  const reconciled: SmartRouteCandidate[] = orderedVenues.map((venue) => {
    const meta = CANONICAL_VENUE_META[venue];
    const wireRow = wireByVenue.get(venue);
    const fact = verified[venue];
    if (!fact) {
      return {
        venue,
        label: meta.label,
        speed: meta.speed,
        speedLabel: meta.speedLabel,
        available: false,
        unavailableReason: sanitizeReason(wireRow?.unavailableReason),
        expectedOut: 0n,
        minOut: 0n,
        outputDecimals: wireRow?.outputDecimals ?? 18,
        outputSymbol: wireRow?.outputSymbol ?? (direction === "buy" ? "sUSDfr" : "USDC"),
        grossOutUsd18: 0n,
        nativeFeeWei: 0n,
        nativeSymbol: wireRow?.nativeSymbol ?? "ETH",
        feeUsd18: 0n,
        netOutUsd18: 0n,
        priceImpactBps: null,
        poolLiquidityUsd18: null,
        depthUtilizationBps: null,
        warning: null,
        degraded: false,
      };
    }
    const feeAlreadyInGrossUsd18 = fact.feeAlreadyInGrossUsd18;
    const extraFee =
      feeAlreadyInGrossUsd18 !== undefined && feeAlreadyInGrossUsd18 > 0n
        ? fact.feeUsd18 > feeAlreadyInGrossUsd18
          ? fact.feeUsd18 - feeAlreadyInGrossUsd18
          : 0n
        : fact.feeUsd18;
    const netOutUsd18 = fact.grossOutUsd18 > extraFee ? fact.grossOutUsd18 - extraFee : 0n;
    const priceImpactBps = fact.priceImpactBps ?? null;
    const poolLiquidityUsd18 = fact.poolLiquidityUsd18 ?? null;
    const depthUtilizationBps = fact.depthUtilizationBps ?? null;
    const localWarning =
      fact.requiredWarning !== undefined
        ? fact.requiredWarning
        : venue === "curve"
          ? curveDepthWarning(depthUtilizationBps, poolLiquidityUsd18, priceImpactBps)
          : null;
    return {
      venue,
      label: fact.label ?? meta.label,
      speed: fact.speed ?? meta.speed,
      speedLabel: fact.speedLabel ?? meta.speedLabel,
      available: true,
      expectedOut: fact.expectedOut,
      minOut: fact.minOut,
      outputDecimals: fact.outputDecimals,
      outputSymbol: fact.outputSymbol,
      grossOutUsd18: fact.grossOutUsd18,
      nativeFeeWei: fact.nativeFeeWei,
      nativeSymbol: fact.nativeSymbol,
      feeUsd18: fact.feeUsd18,
      ...(feeAlreadyInGrossUsd18 !== undefined ? {feeAlreadyInGrossUsd18} : {}),
      netOutUsd18,
      priceImpactBps,
      poolLiquidityUsd18,
      depthUtilizationBps,
      warning: localWarning,
      degraded: Boolean(fact.degraded),
    };
  });
  return rankSmartRoutes(reconciled, direction);
}

/** Sanitizes quote errors for server API responses: exposes only explicit user-facing error classes, never RPC URLs. */
export function safeSmartQuoteReason(
  error: unknown,
  fallback: string,
  allowedClasses: readonly (abstract new (...args: never[]) => Error)[],
): string {
  if (error instanceof Error && allowedClasses.some((Cls) => error instanceof Cls)) {
    const cleaned = error.message.replace(/https?:\/\/\S+/gi, "[rpc]").trim();
    if (cleaned) return cleaned.slice(0, 260);
  }
  return fallback;
}
