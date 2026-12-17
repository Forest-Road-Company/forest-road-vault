import {describe, expect, it} from "vitest";
import {analyzeQueuePosition, queueSettlementStatus} from "./queue";

describe("queue settlement status", () => {
  it("reports the independent head cooldown after the epoch has ended", () => {
    expect(queueSettlementStatus(900n, 10n, 1_500n, 1_000, 0n)).toEqual({
      kind: "head-cooldown",
      secondsRemaining: 500,
    });
  });

  it("reports settlement due only when both clocks have elapsed", () => {
    expect(queueSettlementStatus(900n, 10n, 1_000n, 1_000, 0n)).toEqual({kind: "settlement-due"});
  });

  it("does not suggest a keeper transaction for an empty expired epoch", () => {
    expect(queueSettlementStatus(900n, 0n, undefined, 1_000, 0n)).toEqual({kind: "queue-empty"});
  });

  it("does not present an elapsed cooldown as settlement due during a reversible mark", () => {
    expect(queueSettlementStatus(900n, 10n, 1_000n, 1_000, 1n)).toEqual({kind: "exit-frozen"});
    expect(queueSettlementStatus(900n, 10n, 1_000n, 1_000, undefined)).toEqual({kind: "loading"});
  });
});

describe("analyzeQueuePosition", () => {
  const DAY = 86_400;
  const COOLDOWN = BigInt(21 * DAY);
  const NOW = 1_800_000_000;
  const S = 10n ** 24n;

  it("counts exact active FIFO requests and shares ahead once cooldown completes", () => {
    const diag = analyzeQueuePosition({
      request: {id: 20n, sharesRemaining: 51n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      head: 18n,
      scanFrom: 0n,
      scannedEntries: [
        {id: 18n, sharesRemaining: 4_703n * S, requestedAt: BigInt(NOW - 23 * DAY)},
        {id: 19n, sharesRemaining: 1n * S, requestedAt: BigInt(NOW - 22 * DAY)},
        {id: 20n, sharesRemaining: 51n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      ],
      redeemCooldown: COOLDOWN,
      nowSeconds: NOW,
      epochEndsAt: BigInt(NOW + 3_600),
      availableLiquidity: 2_562n * 10n ** 18n,
      unresolvedPastDueExposure: 0n,
      reserveLossExitsLocked: false,
    });
    expect(diag.primaryReason).toBe("fifo-ahead");
    expect(diag.requestsAheadCount).toBe(2);
    expect(diag.aheadIdsPreview).toEqual([18n, 19n]);
    expect(diag.sharesAhead).toBe(4_704n * S);
    expect(diag.scanTruncatedBeforeHead).toBe(false);
  });

  it("reports epoch-waiting when request is at head and cooldown elapsed before epoch end", () => {
    const diag = analyzeQueuePosition({
      request: {id: 18n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      head: 18n,
      scanFrom: 0n,
      scannedEntries: [{id: 18n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)}],
      redeemCooldown: COOLDOWN,
      nowSeconds: NOW,
      epochEndsAt: BigInt(NOW + 1_800),
      availableLiquidity: 2_500n * 10n ** 18n,
      unresolvedPastDueExposure: 0n,
      reserveLossExitsLocked: false,
    });
    expect(diag.primaryReason).toBe("epoch-waiting");
    expect(diag.requestsAheadCount).toBe(0);
    expect(diag.sharesAhead).toBe(0n);
  });

  it("prioritizes reserve-loss and past-due freezes over FIFO position", () => {
    const frozen = analyzeQueuePosition({
      request: {id: 20n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      head: 18n,
      scanFrom: 0n,
      scannedEntries: [
        {id: 18n, sharesRemaining: 100n * S, requestedAt: BigInt(NOW - 23 * DAY)},
        {id: 19n, sharesRemaining: 10n * S, requestedAt: BigInt(NOW - 23 * DAY)},
        {id: 20n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      ],
      redeemCooldown: COOLDOWN,
      nowSeconds: NOW,
      epochEndsAt: BigInt(NOW - 10),
      availableLiquidity: 2_500n * 10n ** 18n,
      unresolvedPastDueExposure: 1n,
      reserveLossExitsLocked: false,
    });
    expect(frozen.primaryReason).toBe("past-due-frozen");

    const locked = analyzeQueuePosition({
      request: {id: 20n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      head: 18n,
      scanFrom: 0n,
      scannedEntries: [],
      redeemCooldown: COOLDOWN,
      nowSeconds: NOW,
      epochEndsAt: BigInt(NOW - 10),
      availableLiquidity: 2_500n * 10n ** 18n,
      unresolvedPastDueExposure: 0n,
      reserveLossExitsLocked: true,
    });
    expect(locked.primaryReason).toBe("reserve-loss-locked");
  });

  it("fails closed without undercounting when queue head precedes the scan window", () => {
    const diag = analyzeQueuePosition({
      request: {id: 600n, sharesRemaining: 10n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      head: 50n,
      scanFrom: 101n,
      scannedEntries: [{id: 600n, sharesRemaining: 10n * S, requestedAt: BigInt(NOW - 22 * DAY)}],
      redeemCooldown: COOLDOWN,
      nowSeconds: NOW,
      epochEndsAt: BigInt(NOW + 3_600),
      availableLiquidity: 2_500n * 10n ** 18n,
      unresolvedPastDueExposure: 0n,
      reserveLossExitsLocked: false,
    });
    expect(diag.scanTruncatedBeforeHead).toBe(true);
    expect(diag.requestsAheadCount).toBeNull();
    expect(diag.sharesAhead).toBeNull();
    expect(diag.primaryReason).toBe("fifo-ahead");
  });
});
