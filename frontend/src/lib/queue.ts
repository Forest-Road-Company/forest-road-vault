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

export type ScannedQueueEntry = {
  id: bigint;
  sharesRemaining: bigint;
  requestedAt: bigint;
};

export type QueuePositionBlocker =
  | "reserve-loss-locked"
  | "past-due-frozen"
  | "own-cooldown"
  | "fifo-ahead"
  | "head-cooldown"
  | "epoch-waiting"
  | "no-liquidity"
  | "awaiting-keeper"
  | "loading";

export type QueuePositionDiagnosis = {
  requestsAheadCount: number | null;
  aheadIdsPreview: bigint[];
  sharesAhead: bigint | null;
  headStillInCooldown: boolean;
  headCooldownRemainingSeconds: number | null;
  primaryReason: QueuePositionBlocker;
  scanTruncatedBeforeHead: boolean;
};

/**
 * Computes live, position-specific FIFO settlement diagnostics for a queued request from
 * already-fetched RedemptionQueue state. Fails closed (returns null counts) whenever the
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
  } = args;

  const ownRemaining = secondsUntilEligible(request.requestedAt, redeemCooldown, nowSeconds);
  const byId = new Map<bigint, ScannedQueueEntry>();
  for (const entry of scannedEntries) byId.set(entry.id, entry);

  let requestsAheadCount: number | null = null;
  const aheadIdsPreview: bigint[] = [];
  let sharesAhead: bigint | null = null;
  let headStillInCooldown = false;
  let headCooldownRemainingSeconds: number | null = null;
  let scanTruncatedBeforeHead = false;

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
        scanTruncatedBeforeHead = true;
      }
    }

    const headEntry = byId.get(head);
    if (headEntry && headEntry.sharesRemaining > 0n) {
      const headRem = secondsUntilEligible(headEntry.requestedAt, redeemCooldown, nowSeconds);
      if (headRem !== null && headRem > 0) {
        headStillInCooldown = true;
        headCooldownRemainingSeconds = headRem;
      }
    }
  }

  let primaryReason: QueuePositionBlocker;
  if (reserveLossExitsLocked === true) {
    primaryReason = "reserve-loss-locked";
  } else if (unresolvedPastDueExposure !== undefined && unresolvedPastDueExposure > 0n) {
    primaryReason = "past-due-frozen";
  } else if (ownRemaining === null) {
    primaryReason = "loading";
  } else if (ownRemaining > 0) {
    primaryReason = "own-cooldown";
  } else if ((requestsAheadCount !== null && requestsAheadCount > 0) || scanTruncatedBeforeHead) {
    primaryReason = "fifo-ahead";
  } else if (headStillInCooldown) {
    primaryReason = "head-cooldown";
  } else if (epochEndsAt !== undefined && nowSeconds !== null && Number(epochEndsAt) > nowSeconds) {
    primaryReason = "epoch-waiting";
  } else if (availableLiquidity !== undefined && availableLiquidity === 0n) {
    primaryReason = "no-liquidity";
  } else if (
    head === undefined ||
    epochEndsAt === undefined ||
    nowSeconds === null ||
    unresolvedPastDueExposure === undefined ||
    reserveLossExitsLocked === undefined
  ) {
    primaryReason = "loading";
  } else {
    primaryReason = "awaiting-keeper";
  }

  return {
    requestsAheadCount,
    aheadIdsPreview,
    sharesAhead,
    headStillInCooldown,
    headCooldownRemainingSeconds,
    primaryReason,
    scanTruncatedBeforeHead,
  };
}
