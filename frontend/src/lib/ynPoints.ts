/**
 * Participation points for sUSDfr held through the Yield Network partner deposit vault.
 *
 * YieldNetworkVault is marked protocol-exempt on ComplianceRegistry (and reconciled to zero in
 * PointsModule) so the wrapper contract itself never accrues pooled points on-chain. Instead,
 * Forest Road attributes points off-chain to each depositor by replaying the vault's four
 * active-share lifecycle events through the exact PointsModule share formula reused from
 * `morphoPoints.ts` (1x base sUSDfr rate, forward-only rate epochs, 365-day 1x -> 2x maturity ramp).
 *
 * Every mutation of `UserAccount.activeShares` in YieldNetworkVaultMath emits one of:
 *  - `Deposited(depositor, usdcIn, usdfrMinted, sharesOut)` -> +sharesOut
 *  - `SurplusSharesRetained(account, surplusUsdfr18, surplusShares, settlementRate)` -> -surplusShares
 *  - `WithdrawalRequested(owner, queueRequestId, shares)` -> -shares
 *  - `DustWithdrawnAsSUSDfr(owner, sharesOut, surplusSharesSkimmed)` -> -sharesOut
 *    (surplusSharesSkimmed is already emitted in SurplusSharesRetained in the same transaction)
 *
 * Protocol-exempt and jurisdiction-blocked owners are withheld by `ynPoints.server.ts` at the
 * finalized block, matching `morphoPoints.server.ts` and the public leaderboard.
 */

import {
  emptyPosition,
  pointsAt,
  track,
  untrack,
  type Position,
  type RateEpoch,
} from "@/lib/morphoPoints";

export {MATURITY_RAMP, SHARE_UNIT, WAD, emptyPosition, pending, pointsAt, rampIntegral, track, untrack} from "@/lib/morphoPoints";
export type {Position, RateEpoch} from "@/lib/morphoPoints";

/** A replay or history integrity failure. Its message names no endpoint and is safe to log. */
export class YnPointsIntegrityError extends Error {
  override name = "YnPointsIntegrityError";
}

/** One active-share change in YieldNetworkVault, in strict chain order. */
export type YnPositionEvent = {
  blockNumber: bigint;
  logIndex: number;
  timestamp: bigint;
  kind: "deposit" | "withdraw" | "surplus" | "dust";
  owner: `0x${string}`;
  shares: bigint;
};

export type YnOwnerPoints = {
  owner: `0x${string}`;
  activeShares: bigint;
  points: bigint;
};

function validateEpochs(epochs: readonly RateEpoch[]): void {
  if (epochs.length === 0) {
    throw new YnPointsIntegrityError("yn points: at least the genesis rate epoch is required");
  }
  for (let i = 1; i < epochs.length; i += 1) {
    if (epochs[i].start < epochs[i - 1].start) {
      throw new YnPointsIntegrityError("yn points: rate epochs out of order");
    }
  }
}

/**
 * Replays YieldNetworkVault's active-share events and returns each depositor's live activeShares
 * and accrued + pending points at `asOf`. Fails closed on any ordering violation, future event,
 * negative share delta, or balance underflow.
 */
export function replayYnVaultPoints(
  events: readonly YnPositionEvent[],
  epochs: readonly RateEpoch[],
  asOf: bigint,
): Map<string, YnOwnerPoints> {
  validateEpochs(epochs);
  const positions = new Map<string, {owner: `0x${string}`; p: Position}>();
  let previous: YnPositionEvent | undefined;
  for (const event of events) {
    if (
      previous &&
      (event.blockNumber < previous.blockNumber ||
        (event.blockNumber === previous.blockNumber && event.logIndex <= previous.logIndex) ||
        event.timestamp < previous.timestamp)
    ) {
      throw new YnPointsIntegrityError("yn points: vault events out of order");
    }
    if (event.timestamp > asOf) {
      throw new YnPointsIntegrityError("yn points: vault event is after the snapshot timestamp");
    }
    if (event.shares < 0n) {
      throw new YnPointsIntegrityError("yn points: negative share amount in vault history");
    }
    previous = event;

    const key = event.owner.toLowerCase();
    let entry = positions.get(key);
    if (!entry) {
      entry = {owner: event.owner, p: emptyPosition()};
      positions.set(key, entry);
    }
    if (event.shares === 0n) continue;

    if (event.kind === "deposit") {
      track(entry.p, event.shares, epochs, event.timestamp);
    } else {
      if (event.shares > entry.p.balance) {
        throw new YnPointsIntegrityError("yn points: shares removed exceed replayed vault balance");
      }
      untrack(entry.p, event.shares, epochs, event.timestamp);
    }
  }

  const out = new Map<string, YnOwnerPoints>();
  for (const [key, {owner, p}] of positions) {
    out.set(key, {owner, activeShares: p.balance, points: pointsAt(p, epochs, asOf)});
  }
  return out;
}
