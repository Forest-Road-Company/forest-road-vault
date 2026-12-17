/**
 * Redemption-queue eligibility arithmetic.
 *
 * Extracted from RedeemCard so the FRV-FS-02 disclosure fix is pinned by VALUE tests
 * rather than by a substring grep over the component. The re-check's standing criticism
 * of the frontend remediations was that they were guarded only by `source.includes(...)`
 * assertions, which a future edit can step over while keeping the matched literals.
 *
 * The rule mirrors `RedemptionQueue.eligibleToSettleAt` and the settlement gate exactly:
 * a request may first settle at `requestedAt + redeemCooldown`, and settlement is blocked
 * while `block.timestamp < eligibleAt`. It is deliberately NOT the epoch heartbeat, which
 * is a separate and much shorter clock.
 */

/** First timestamp (unix seconds) at which a request may settle. */
export function eligibleAtSeconds(requestedAt: bigint, redeemCooldown: bigint): bigint {
  return requestedAt + redeemCooldown;
}

/**
 * Seconds still to wait before a request is first eligible, floored at zero.
 * `null` when the live cooldown has not loaded, callers must not substitute a default,
 * because understating the hold is the defect FRV-FS-02 was raised for.
 */
export function secondsUntilEligible(
  requestedAt: bigint,
  redeemCooldown: bigint | undefined,
  nowSeconds: number | null,
): number | null {
  if (redeemCooldown === undefined || nowSeconds === null) return null;
  const remaining = Number(eligibleAtSeconds(requestedAt, redeemCooldown)) - nowSeconds;
  return remaining > 0 ? remaining : 0;
}

/** True once the request has served its full hold. */
export function isEligible(
  requestedAt: bigint,
  redeemCooldown: bigint | undefined,
  nowSeconds: number | null,
): boolean {
  const remaining = secondsUntilEligible(requestedAt, redeemCooldown, nowSeconds);
  return remaining === 0;
}

export type QueueSettlementStatus =
  | {kind: "loading"}
  | {kind: "epoch-open"; secondsRemaining: number}
  | {kind: "queue-empty"}
  | {kind: "head-cooldown"; secondsRemaining: number}
  | {kind: "exit-frozen"}
  | {kind: "settlement-due"};

/**
 * Explains the keeper's next action after the epoch clock has elapsed. The epoch
 * deadline and each request's mandatory cooldown are independent; an expired epoch
 * is deliberately retained while its FIFO head is still cooling down.
 */
export function queueSettlementStatus(
  epochEndsAt: bigint | undefined,
  queuedShares: bigint | undefined,
  headEligibleAt: bigint | undefined,
  nowSeconds: number | null,
  unresolvedPastDueExposure: bigint | undefined,
): QueueSettlementStatus {
  if (epochEndsAt === undefined || queuedShares === undefined || nowSeconds === null) {
    return {kind: "loading"};
  }
  if (unresolvedPastDueExposure === undefined) return {kind: "loading"};
  if (unresolvedPastDueExposure > 0n) return {kind: "exit-frozen"};
  const untilEpochEnd = Number(epochEndsAt) - nowSeconds;
  if (untilEpochEnd > 0) return {kind: "epoch-open", secondsRemaining: untilEpochEnd};
  if (queuedShares === 0n) return {kind: "queue-empty"};
  if (headEligibleAt === undefined) return {kind: "loading"};
  const untilEligible = Number(headEligibleAt) - nowSeconds;
  if (untilEligible > 0) return {kind: "head-cooldown", secondsRemaining: untilEligible};
  return {kind: "settlement-due"};
}

const MAX_SAFE_UTC_EPOCH_SECONDS = 8_640_000_000_000n;
const ONE_SHARE_UNIT = 10n ** 24n;

/** Formats a Unix timestamp in seconds as `YYYY-MM-DD HH:MM UTC`, failing closed to null if out of Date bounds. */
export function formatSafeUtcMinute(epochSeconds: bigint): string | null {
  if (epochSeconds < 0n || epochSeconds > MAX_SAFE_UTC_EPOCH_SECONDS) return null;
  const date = new Date(Number(epochSeconds) * 1_000);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export type ScannedQueueEntry = {
  id: bigint;
  sharesRemaining: bigint;
  requestedAt: bigint;
};

export type QueuePositionBlocker =
  | "queue-paused"
  | "reserve-loss-locked"
  | "past-due-frozen"
  | "zero-exit-nav"
  | "recently-settled"
  | "own-cooldown"
  | "fifo-ahead"
  | "epoch-waiting"
  | "no-liquidity"
  | "awaiting-keeper"
  | "loading";

export type QueueTimingEstimate =
  | {kind: "paused-or-frozen"}
  | {kind: "recently-settled"}
  | {kind: "cooldown"}
  | {kind: "fits-next-window"; totalNeededUsdfr: bigint; budgetUsdfr: bigint}
  | {kind: "exceeds-epoch-budget"; totalNeededUsdfr: bigint; budgetUsdfr: bigint}
  | {kind: "below-settlement-minimum"; budgetUsdfr: bigint; minRedemptionValue?: bigint}
  | {kind: "unavailable"};

export type QueuePositionDiagnosis = {
  requestsAheadCount: number | null;
  aheadIdsPreview: bigint[];
  sharesAhead: bigint | null;
  sharesAheadUsdfr: bigint | null;
  ownSharesUsdfr: bigint | null;
  totalNeededUsdfr: bigint | null;
  effectiveEpochBudget: bigint | undefined;
  primaryReason: QueuePositionBlocker;
  timingEstimate: QueueTimingEstimate;
  scanTruncatedBeforeHead: boolean;
  scanIncomplete: boolean;
};

/**
 * Computes live, position-specific FIFO settlement diagnostics and non-guaranteed timing estimates
 * for a queued request from RedemptionQueue state. Fails closed (returns null counts) whenever the
 * bounded request scan does not cover every ID between `head` and `request.id`.
 */
export function analyzeQueuePosition(args: {
  request: ScannedQueueEntry;
  head: bigint | undefined;
  scanFrom: bigint;
  scannedEntries: readonly ScannedQueueEntry[];
  redeemCooldown: bigint | undefined;
  nowSeconds: number | null;
  epochEndsAt: bigint | undefined;
  availableLiquidity: bigint | undefined;
  unresolvedPastDueExposure: bigint | undefined;
  reserveLossExitsLocked: boolean | undefined;
  paused?: boolean;
  isSettling?: boolean;
  settlementBudgetRemaining?: bigint;
  minRedemptionValue?: bigint;
  exitPricePerShareUsdfr?: bigint;
}): QueuePositionDiagnosis {
  const {
    request,
    head,
    scanFrom,
    scannedEntries,
    redeemCooldown,
    nowSeconds,
    epochEndsAt,
    availableLiquidity,
    unresolvedPastDueExposure,
    reserveLossExitsLocked,
    paused,
    isSettling,
    settlementBudgetRemaining,
    minRedemptionValue,
    exitPricePerShareUsdfr,
  } = args;

  const ownRemaining = secondsUntilEligible(request.requestedAt, redeemCooldown, nowSeconds);
  const byId = new Map<bigint, ScannedQueueEntry>();
  for (const entry of scannedEntries) byId.set(entry.id, entry);

  const effectiveEpochBudget =
    isSettling === true
      ? settlementBudgetRemaining !== undefined && availableLiquidity !== undefined
        ? settlementBudgetRemaining < availableLiquidity
          ? settlementBudgetRemaining
          : availableLiquidity
        : undefined
      : isSettling === false
        ? availableLiquidity
        : undefined;
  const recentlySettled = head !== undefined && head > request.id;

  let requestsAheadCount: number | null = null;
  const aheadIdsPreview: bigint[] = [];
  let sharesAhead: bigint | null = null;
  let scanTruncatedBeforeHead = false;
  let scanIncomplete = false;

  if (head !== undefined) {
    if (head >= request.id) {
      requestsAheadCount = 0;
      sharesAhead = 0n;
    } else if (head < scanFrom) {
      scanTruncatedBeforeHead = true;
    } else {
      let complete = true;
      let count = 0;
      let sumShares = 0n;
      for (let id = head; id < request.id; id += 1n) {
        const entry = byId.get(id);
        if (!entry) {
          complete = false;
          break;
        }
        if (entry.sharesRemaining > 0n) {
          count += 1;
          sumShares += entry.sharesRemaining;
          if (aheadIdsPreview.length < 5) aheadIdsPreview.push(id);
        }
      }
      if (complete) {
        requestsAheadCount = count;
        sharesAhead = sumShares;
      } else {
        scanIncomplete = true;
      }
    }
  }

  const positiveExitRate =
    exitPricePerShareUsdfr !== undefined && exitPricePerShareUsdfr > 0n
      ? exitPricePerShareUsdfr
      : undefined;
  const sharesAheadUsdfr =
    sharesAhead !== null && positiveExitRate !== undefined
      ? (sharesAhead * positiveExitRate) / ONE_SHARE_UNIT
      : null;
  const ownSharesUsdfr =
    positiveExitRate !== undefined
      ? (request.sharesRemaining * positiveExitRate) / ONE_SHARE_UNIT
      : null;
  const totalNeededUsdfr =
    sharesAheadUsdfr !== null && ownSharesUsdfr !== null
      ? sharesAheadUsdfr + ownSharesUsdfr
      : null;

  const budgetBelowMinimum =
    effectiveEpochBudget !== undefined &&
    (effectiveEpochBudget === 0n ||
      (minRedemptionValue !== undefined && effectiveEpochBudget < minRedemptionValue));

  let primaryReason: QueuePositionBlocker;
  if (recentlySettled) {
    primaryReason = "recently-settled";
  } else if (paused === true) {
    primaryReason = "queue-paused";
  } else if (reserveLossExitsLocked === true) {
    primaryReason = "reserve-loss-locked";
  } else if (unresolvedPastDueExposure !== undefined && unresolvedPastDueExposure > 0n) {
    primaryReason = "past-due-frozen";
  } else if (exitPricePerShareUsdfr === 0n) {
    primaryReason = "zero-exit-nav";
  } else if (ownRemaining === null) {
    primaryReason = "loading";
  } else if (ownRemaining > 0) {
    primaryReason = "own-cooldown";
  } else if (scanIncomplete) {
    primaryReason = "loading";
  } else if ((requestsAheadCount !== null && requestsAheadCount > 0) || scanTruncatedBeforeHead) {
    primaryReason = "fifo-ahead";
  } else if (
    head === undefined ||
    epochEndsAt === undefined ||
    nowSeconds === null ||
    paused === undefined ||
    isSettling === undefined ||
    unresolvedPastDueExposure === undefined ||
    reserveLossExitsLocked === undefined ||
    effectiveEpochBudget === undefined ||
    (effectiveEpochBudget > 0n && minRedemptionValue === undefined) ||
    exitPricePerShareUsdfr === undefined
  ) {
    primaryReason = "loading";
  } else if (isSettling === false && Number(epochEndsAt) > nowSeconds) {
    primaryReason = "epoch-waiting";
  } else if (budgetBelowMinimum) {
    primaryReason = "no-liquidity";
  } else {
    primaryReason = "awaiting-keeper";
  }

  const gatesClear =
    paused === false &&
    reserveLossExitsLocked === false &&
    unresolvedPastDueExposure === 0n &&
    positiveExitRate !== undefined;

  let timingEstimate: QueueTimingEstimate;
  if (primaryReason === "recently-settled") {
    timingEstimate = {kind: "recently-settled"};
  } else if (
    primaryReason === "queue-paused" ||
    primaryReason === "reserve-loss-locked" ||
    primaryReason === "past-due-frozen"
  ) {
    timingEstimate = {kind: "paused-or-frozen"};
  } else if (primaryReason === "zero-exit-nav" || primaryReason === "loading") {
    timingEstimate = {kind: "unavailable"};
  } else if (primaryReason === "own-cooldown") {
    timingEstimate = {kind: "cooldown"};
  } else if (gatesClear && budgetBelowMinimum && effectiveEpochBudget !== undefined) {
    timingEstimate = {
      kind: "below-settlement-minimum",
      budgetUsdfr: effectiveEpochBudget,
      minRedemptionValue,
    };
  } else if (
    gatesClear &&
    totalNeededUsdfr !== null &&
    effectiveEpochBudget !== undefined &&
    (effectiveEpochBudget === 0n || minRedemptionValue !== undefined)
  ) {
    timingEstimate =
      totalNeededUsdfr <= effectiveEpochBudget
        ? {kind: "fits-next-window", totalNeededUsdfr, budgetUsdfr: effectiveEpochBudget}
        : {kind: "exceeds-epoch-budget", totalNeededUsdfr, budgetUsdfr: effectiveEpochBudget};
  } else {
    timingEstimate = {kind: "unavailable"};
  }

  return {
    requestsAheadCount,
    aheadIdsPreview,
    sharesAhead,
    sharesAheadUsdfr,
    ownSharesUsdfr,
    totalNeededUsdfr,
    effectiveEpochBudget,
    primaryReason,
    timingEstimate,
    scanTruncatedBeforeHead,
    scanIncomplete,
  };
}
