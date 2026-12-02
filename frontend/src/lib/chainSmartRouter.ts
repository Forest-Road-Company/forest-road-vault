/**
 * Pure multi-venue smart-routing and liquidity efficiency engine shared by Base and BNB Chain
 * buy and sell/redeem surfaces. Deterministic bigint math, zero I/O, zero side effects.
 */
import {formatUnits} from "viem";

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

/**
 * Ranks available routes by net USD-equivalent efficiency (`netOutUsd18`), preferring instant local Curve
 * within `INSTANT_TIE_BREAK_BPS` (5 bps) of the top async/queue route, and emits a concise human explanation.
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
    return {
      ...c,
      netOutUsd18: c.available ? netOutputUsd18(c.grossOutUsd18, extraFee) : 0n,
    };
  });

  const available = withNet.filter((c) => c.available && c.expectedOut > 0n);
  if (available.length === 0) {
    const firstReason = withNet.find((c) => c.unavailableReason)?.unavailableReason;
    return {
      recommended: null,
      reason: firstReason ?? "No route is currently available for this amount.",
      routes: withNet,
    };
  }

  const sortedAvailable = [...available].sort((a, b) => {
    if (a.netOutUsd18 !== b.netOutUsd18) {
      return b.netOutUsd18 > a.netOutUsd18 ? 1 : -1;
    }
    if (a.speed !== b.speed) {
      if (a.speed === "instant") return -1;
      if (b.speed === "instant") return 1;
      if (a.speed === "async") return -1;
      if (b.speed === "async") return 1;
    }
    return b.expectedOut > a.expectedOut ? 1 : b.expectedOut < a.expectedOut ? -1 : 0;
  });

  // Tie-break rule: if an instant route is within 5 bps of the highest-net non-instant route, promote instant.
  let winner = sortedAvailable[0]!;
  if (winner.speed !== "instant") {
    const bestInstant = sortedAvailable.find((c) => c.speed === "instant");
    if (bestInstant && winner.netOutUsd18 > 0n) {
      const gapBps = ((winner.netOutUsd18 - bestInstant.netOutUsd18) * 10_000n) / winner.netOutUsd18;
      if (gapBps <= INSTANT_TIE_BREAK_BPS) {
        winner = bestInstant;
      }
    }
  }

  const runnerUp = sortedAvailable.find((c) => c.venue !== winner.venue) ?? null;
  let reason: string;
  if (!runnerUp) {
    const otherUnavailable = withNet.find((c) => !c.available && c.unavailableReason);
    reason = otherUnavailable
      ? `${winner.label} is the active route (${otherUnavailable.label} unavailable: ${otherUnavailable.unavailableReason}).`
      : `${winner.label} delivers ${formatOutShort(winner.expectedOut, winner.outputDecimals, winner.outputSymbol)} (${winner.speedLabel}).`;
  } else if (winner.speed === "instant") {
    const advantageUsd = winner.netOutUsd18 > runnerUp.netOutUsd18 ? winner.netOutUsd18 - runnerUp.netOutUsd18 : 0n;
    if (advantageUsd > 10n ** 16n) {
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
    ...sortedAvailable.filter((c) => c.venue !== winner.venue),
    ...withNet.filter((c) => !c.available || c.expectedOut <= 0n),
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

  const routes: SmartRouteCandidate[] = v.routes.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Invalid route candidate.");
    const r = item as Record<string, unknown>;
    if (typeof r.venue !== "string" || !VALID_VENUES.has(r.venue as SmartRouteVenue)) {
      throw new Error("Invalid candidate venue.");
    }
    if (typeof r.speed !== "string" || !VALID_SPEEDS.has(r.speed as SmartRouteSpeed)) {
      throw new Error("Invalid candidate speed.");
    }
    if (typeof r.label !== "string" || typeof r.speedLabel !== "string" || typeof r.available !== "boolean") {
      throw new Error("Invalid candidate metadata.");
    }
    if (typeof r.outputDecimals !== "number" || !Number.isInteger(r.outputDecimals) || typeof r.outputSymbol !== "string") {
      throw new Error("Invalid candidate output units.");
    }
    if (r.nativeSymbol !== "ETH" && r.nativeSymbol !== "BNB") {
      throw new Error("Invalid candidate native symbol.");
    }
    return {
      venue: r.venue as SmartRouteVenue,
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
      netOutUsd18: parseBigIntField(r.netOutUsd18, "netOutUsd18"),
      priceImpactBps: typeof r.priceImpactBps === "number" && Number.isFinite(r.priceImpactBps) ? r.priceImpactBps : null,
      poolLiquidityUsd18:
        r.poolLiquidityUsd18 === null || r.poolLiquidityUsd18 === undefined
          ? null
          : parseBigIntField(r.poolLiquidityUsd18, "poolLiquidityUsd18"),
      depthUtilizationBps:
        typeof r.depthUtilizationBps === "number" && Number.isFinite(r.depthUtilizationBps) ? r.depthUtilizationBps : null,
      warning: typeof r.warning === "string" ? r.warning.slice(0, 300) : null,
    };
  });

  return {recommended, reason: v.reason.slice(0, 400), routes};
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
