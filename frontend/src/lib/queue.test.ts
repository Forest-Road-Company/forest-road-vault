import {describe, expect, it} from "vitest";
import {analyzeQueuePosition, formatSafeUtcMinute, queueSettlementStatus} from "./queue";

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
      paused: false,
      isSettling: false,
      minRedemptionValue: 1n * 10n ** 18n,
      exitPricePerShareUsdfr: 1_050_000_000_000_000_000n,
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
    expect(diag.scanIncomplete).toBe(false);
    expect(diag.requestsAheadCount).toBeNull();
    expect(diag.sharesAhead).toBeNull();
    expect(diag.primaryReason).toBe("fifo-ahead");
  });

  it("handles queue paused, settling budget vs minRedemptionValue, head skew, incomplete scan, and timing estimates", () => {
    const rate = 1_050_000_000_000_000_000n; // 1.05 USDfr/sUSDfr
    const minVal = 1n * 10n ** 18n;

    // Paused queue overrides everything except recently-settled.
    const paused = analyzeQueuePosition({
      request: {id: 18n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      head: 18n,
      scanFrom: 0n,
      scannedEntries: [{id: 18n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)}],
      redeemCooldown: COOLDOWN,
      nowSeconds: NOW,
      epochEndsAt: BigInt(NOW - 10),
      availableLiquidity: 10_000n * 10n ** 18n,
      unresolvedPastDueExposure: 0n,
      reserveLossExitsLocked: false,
      paused: true,
      exitPricePerShareUsdfr: rate,
    });
    expect(paused.primaryReason).toBe("queue-paused");
    expect(paused.timingEstimate).toEqual({kind: "paused-or-frozen"});

    // Active multi-chunk settling uses settlementBudgetRemaining, and sub-floor budget reports no-liquidity.
    const settlingShort = analyzeQueuePosition({
      request: {id: 18n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      head: 18n,
      scanFrom: 0n,
      scannedEntries: [{id: 18n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)}],
      redeemCooldown: COOLDOWN,
      nowSeconds: NOW,
      epochEndsAt: BigInt(NOW - 10),
      availableLiquidity: 10_000n * 10n ** 18n,
      unresolvedPastDueExposure: 0n,
      reserveLossExitsLocked: false,
      paused: false,
      isSettling: true,
      settlementBudgetRemaining: 5n * 10n ** 17n, // $0.50 < $1 minRedemptionValue
      minRedemptionValue: minVal,
      exitPricePerShareUsdfr: rate,
    });
    expect(settlingShort.primaryReason).toBe("no-liquidity");
    expect(settlingShort.effectiveEpochBudget).toBe(5n * 10n ** 17n);
    expect(settlingShort.timingEstimate.kind).toBe("below-settlement-minimum");

    // Cross-query skew: head already advanced past request.id -> recently-settled.
    const skew = analyzeQueuePosition({
      request: {id: 18n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      head: 19n,
      scanFrom: 0n,
      scannedEntries: [{id: 18n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)}],
      redeemCooldown: COOLDOWN,
      nowSeconds: NOW,
      epochEndsAt: BigInt(NOW + 3_600),
      availableLiquidity: 10_000n * 10n ** 18n,
      unresolvedPastDueExposure: 0n,
      reserveLossExitsLocked: false,
    });
    expect(skew.primaryReason).toBe("recently-settled");
    expect(skew.timingEstimate).toEqual({kind: "recently-settled"});

    // Missing entry within scan window sets scanIncomplete (not scanTruncatedBeforeHead).
    const incomplete = analyzeQueuePosition({
      request: {id: 20n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      head: 18n,
      scanFrom: 0n,
      scannedEntries: [{id: 20n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)}],
      redeemCooldown: COOLDOWN,
      nowSeconds: NOW,
      epochEndsAt: BigInt(NOW + 3_600),
      availableLiquidity: 10_000n * 10n ** 18n,
      unresolvedPastDueExposure: 0n,
      reserveLossExitsLocked: false,
    });
    expect(incomplete.scanTruncatedBeforeHead).toBe(false);
    expect(incomplete.scanIncomplete).toBe(true);
    expect(incomplete.primaryReason).toBe("loading");

    // Timing estimate: fits-next-window vs exceeds-epoch-budget.
    const fits = analyzeQueuePosition({
      request: {id: 19n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      head: 18n,
      scanFrom: 0n,
      scannedEntries: [
        {id: 18n, sharesRemaining: 100n * S, requestedAt: BigInt(NOW - 25 * DAY)},
        {id: 19n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      ],
      redeemCooldown: COOLDOWN,
      nowSeconds: NOW,
      epochEndsAt: BigInt(NOW + 3_600),
      availableLiquidity: 1_000n * 10n ** 18n,
      unresolvedPastDueExposure: 0n,
      reserveLossExitsLocked: false,
      paused: false,
      isSettling: false,
      minRedemptionValue: minVal,
      exitPricePerShareUsdfr: rate,
    });
    expect(fits.timingEstimate.kind).toBe("fits-next-window");

    const exceeds = analyzeQueuePosition({
      request: {id: 19n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      head: 18n,
      scanFrom: 0n,
      scannedEntries: [
        {id: 18n, sharesRemaining: 4_700n * S, requestedAt: BigInt(NOW - 25 * DAY)},
        {id: 19n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      ],
      redeemCooldown: COOLDOWN,
      nowSeconds: NOW,
      epochEndsAt: BigInt(NOW + 3_600),
      availableLiquidity: 100n * 10n ** 18n,
      unresolvedPastDueExposure: 0n,
      reserveLossExitsLocked: false,
      paused: false,
      isSettling: false,
      minRedemptionValue: minVal,
      exitPricePerShareUsdfr: rate,
    });
    expect(exceeds.timingEstimate.kind).toBe("exceeds-epoch-budget");

    // Fail-closed checks: missing paused/isSettling/availableLiquidity/minRedemptionValue/exitNAV must not fall open to awaiting-keeper.
    const baseReady = {
      request: {id: 18n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      head: 18n,
      scanFrom: 0n,
      scannedEntries: [{id: 18n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)}],
      redeemCooldown: COOLDOWN,
      nowSeconds: NOW,
      epochEndsAt: BigInt(NOW - 10),
      availableLiquidity: 1_000n * 10n ** 18n,
      unresolvedPastDueExposure: 0n,
      reserveLossExitsLocked: false,
      paused: false,
      isSettling: false,
      minRedemptionValue: minVal,
      exitPricePerShareUsdfr: rate,
    };
    expect(analyzeQueuePosition(baseReady).primaryReason).toBe("awaiting-keeper");
    expect(analyzeQueuePosition({...baseReady, paused: undefined}).primaryReason).toBe("loading");
    expect(analyzeQueuePosition({...baseReady, isSettling: undefined}).primaryReason).toBe("loading");
    expect(analyzeQueuePosition({...baseReady, availableLiquidity: undefined}).primaryReason).toBe("loading");
    expect(analyzeQueuePosition({...baseReady, minRedemptionValue: undefined}).primaryReason).toBe("loading");
    expect(analyzeQueuePosition({...baseReady, exitPricePerShareUsdfr: undefined}).primaryReason).toBe("loading");
    expect(analyzeQueuePosition({...baseReady, paused: undefined}).timingEstimate).toEqual({kind: "unavailable"});

    // R1 fail-closed regressions: head=undefined or paused=undefined must NEVER fall open into
    // epoch-waiting, no-liquidity, or below-settlement-minimum during active epochs or zero cash.
    const headLoadingEpochOpen = analyzeQueuePosition({
      ...baseReady,
      head: undefined,
      epochEndsAt: BigInt(NOW + 3_600),
    });
    expect(headLoadingEpochOpen.primaryReason).toBe("loading");
    expect(headLoadingEpochOpen.timingEstimate).toEqual({kind: "unavailable"});

    const pausedLoadingZeroCash = analyzeQueuePosition({
      ...baseReady,
      availableLiquidity: 0n,
      paused: undefined,
    });
    expect(pausedLoadingZeroCash.primaryReason).toBe("loading");
    expect(pausedLoadingZeroCash.timingEstimate).toEqual({kind: "unavailable"});

    const fifoBehindPausedUnknownZeroCash = analyzeQueuePosition({
      ...baseReady,
      request: {id: 19n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      scannedEntries: [
        {id: 18n, sharesRemaining: 100n * S, requestedAt: BigInt(NOW - 25 * DAY)},
        {id: 19n, sharesRemaining: 50n * S, requestedAt: BigInt(NOW - 22 * DAY)},
      ],
      availableLiquidity: 0n,
      paused: undefined,
    });
    expect(fifoBehindPausedUnknownZeroCash.primaryReason).toBe("fifo-ahead");
    expect(fifoBehindPausedUnknownZeroCash.timingEstimate).toEqual({kind: "unavailable"});

    // Zero exit NAV fails closed to zero-exit-nav (matches Queue_HeadNotRedeemable on-chain).
    const zeroNav = analyzeQueuePosition({...baseReady, exitPricePerShareUsdfr: 0n});
    expect(zeroNav.primaryReason).toBe("zero-exit-nav");
    expect(zeroNav.timingEstimate).toEqual({kind: "unavailable"});

    // Settling budget clamps to min(settlementBudgetRemaining, availableLiquidity) per RedemptionQueue.sol:360.
    const clampedSettling = analyzeQueuePosition({
      ...baseReady,
      isSettling: true,
      settlementBudgetRemaining: 500n * 10n ** 18n,
      availableLiquidity: 100n * 10n ** 18n,
    });
    expect(clampedSettling.effectiveEpochBudget).toBe(100n * 10n ** 18n);

    // Safe timestamp formatting never throws on out-of-range uint64 timestamps.
    expect(formatSafeUtcMinute(18_446_744_073_709_551_615n)).toBeNull();
    expect(formatSafeUtcMinute(1_797_494_400n)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
  });
});
