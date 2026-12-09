import {describe, expect, it} from "vitest";
import {replayCollateralPoints, type CollateralEvent} from "@/lib/morphoPoints";
import {
  MATURITY_RAMP,
  SHARE_UNIT,
  WAD,
  YnPointsIntegrityError,
  replayYnVaultPoints,
  type RateEpoch,
  type YnPositionEvent,
} from "@/lib/ynPoints";

const ALICE = "0x1111111111111111111111111111111111111111" as const;
const BOB = "0x2222222222222222222222222222222222222222" as const;
const DAY = 86_400n;
const LAUNCH_TS = 1_790_000_000n;
const BASE_EPOCHS: readonly RateEpoch[] = [{start: LAUNCH_TS, ratePerUnitDay: WAD}];

describe("replayYnVaultPoints", () => {
  it("matches Morpho / PointsModule integer share math bit-for-bit across deposits, top-ups, withdrawals, and rate epochs", () => {
    const epochs: RateEpoch[] = [
      {start: LAUNCH_TS, ratePerUnitDay: WAD},
      {start: LAUNCH_TS + 30n * DAY, ratePerUnitDay: 2n * WAD},
      {start: LAUNCH_TS + 120n * DAY, ratePerUnitDay: (WAD * 3n) / 2n},
    ];
    const ynEvents: YnPositionEvent[] = [
      {blockNumber: 100n, logIndex: 0, timestamp: LAUNCH_TS + 10n * DAY, kind: "deposit", owner: ALICE, shares: 1_000n * SHARE_UNIT},
      {blockNumber: 110n, logIndex: 1, timestamp: LAUNCH_TS + 40n * DAY, kind: "deposit", owner: ALICE, shares: 500n * SHARE_UNIT},
      {blockNumber: 120n, logIndex: 0, timestamp: LAUNCH_TS + 90n * DAY, kind: "surplus", owner: ALICE, shares: 25n * SHARE_UNIT},
      {blockNumber: 120n, logIndex: 1, timestamp: LAUNCH_TS + 90n * DAY, kind: "withdraw", owner: ALICE, shares: 475n * SHARE_UNIT},
      {blockNumber: 130n, logIndex: 0, timestamp: LAUNCH_TS + 150n * DAY, kind: "deposit", owner: BOB, shares: 2_500n * SHARE_UNIT},
      {blockNumber: 140n, logIndex: 0, timestamp: LAUNCH_TS + 400n * DAY, kind: "dust", owner: ALICE, shares: 1_000n * SHARE_UNIT},
    ];
    const morphoEquivalent: CollateralEvent[] = ynEvents.map((e) => ({
      blockNumber: e.blockNumber,
      logIndex: e.logIndex,
      timestamp: e.timestamp,
      kind: e.kind === "deposit" ? "supply" : "withdraw",
      owner: e.owner,
      assets: e.shares,
    }));

    const asOf = LAUNCH_TS + 420n * DAY;
    const ynOut = replayYnVaultPoints(ynEvents, epochs, asOf);
    const morphoOut = replayCollateralPoints(morphoEquivalent, epochs, asOf);

    expect(ynOut.get(ALICE.toLowerCase())?.activeShares).toBe(0n);
    expect(ynOut.get(ALICE.toLowerCase())?.points).toBe(morphoOut.get(ALICE.toLowerCase())?.points);
    expect(ynOut.get(BOB.toLowerCase())?.activeShares).toBe(2_500n * SHARE_UNIT);
    expect(ynOut.get(BOB.toLowerCase())?.points).toBe(morphoOut.get(BOB.toLowerCase())?.points);
  });

  it("handles Day-90 SurplusSharesRetained + DustWithdrawnAsSUSDfr without double-subtracting skimmed shares", () => {
    const t0 = LAUNCH_TS + DAY;
    const t90 = t0 + 90n * DAY;
    const events: YnPositionEvent[] = [
      {blockNumber: 10n, logIndex: 0, timestamp: t0, kind: "deposit", owner: ALICE, shares: 100n * SHARE_UNIT},
      // withdrawDustAsSUSDfr emits SurplusSharesRetained(surplusShares=2) then DustWithdrawnAsSUSDfr(sharesOut=98)
      {blockNumber: 20n, logIndex: 0, timestamp: t90, kind: "surplus", owner: ALICE, shares: 2n * SHARE_UNIT},
      {blockNumber: 20n, logIndex: 1, timestamp: t90, kind: "dust", owner: ALICE, shares: 98n * SHARE_UNIT},
    ];
    const result = replayYnVaultPoints(events, BASE_EPOCHS, t90 + 30n * DAY);
    const alice = result.get(ALICE.toLowerCase())!;
    expect(alice.activeShares).toBe(0n);
    // Accrual stops at t90 once activeShares reaches 0 (no points earned during [t90, t90 + 30d])
    const atExit = replayYnVaultPoints(events, BASE_EPOCHS, t90).get(ALICE.toLowerCase())!;
    expect(alice.points).toBe(atExit.points);
    expect(alice.points).toBeGreaterThan(9_000n * WAD);
  });

  it("ignores zero-share events cleanly (e.g. 0-share DustWithdrawnAsSUSDfr when 100% was surplus)", () => {
    const t0 = LAUNCH_TS + DAY;
    const t1 = t0 + 10n * DAY;
    const events: YnPositionEvent[] = [
      {blockNumber: 10n, logIndex: 0, timestamp: t0, kind: "deposit", owner: ALICE, shares: 50n * SHARE_UNIT},
      {blockNumber: 20n, logIndex: 0, timestamp: t1, kind: "surplus", owner: ALICE, shares: 50n * SHARE_UNIT},
      {blockNumber: 20n, logIndex: 1, timestamp: t1, kind: "dust", owner: ALICE, shares: 0n},
    ];
    const result = replayYnVaultPoints(events, BASE_EPOCHS, t1);
    expect(result.get(ALICE.toLowerCase())?.activeShares).toBe(0n);
    expect(result.get(ALICE.toLowerCase())?.points).toBeGreaterThan(0n);
  });

  it("reaches 2x accrual rate after the 365-day maturity ramp and restarts on fresh re-entry", () => {
    const t0 = LAUNCH_TS + DAY;
    const afterRamp = t0 + MATURITY_RAMP;
    const events: YnPositionEvent[] = [
      {blockNumber: 1n, logIndex: 0, timestamp: t0, kind: "deposit", owner: ALICE, shares: 1n * SHARE_UNIT},
    ];
    const pAt365 = replayYnVaultPoints(events, BASE_EPOCHS, afterRamp).get(ALICE.toLowerCase())!.points;
    const pAt366 = replayYnVaultPoints(events, BASE_EPOCHS, afterRamp + DAY).get(ALICE.toLowerCase())!.points;
    expect(pAt366 - pAt365).toBe(2n * WAD);

    // Full exit then re-entry restarts maturity at 1x
    const reenterEvents: YnPositionEvent[] = [
      ...events,
      {blockNumber: 2n, logIndex: 0, timestamp: afterRamp, kind: "withdraw", owner: ALICE, shares: 1n * SHARE_UNIT},
      {blockNumber: 3n, logIndex: 0, timestamp: afterRamp, kind: "deposit", owner: ALICE, shares: 1n * SHARE_UNIT},
    ];
    const pReAt366 = replayYnVaultPoints(reenterEvents, BASE_EPOCHS, afterRamp + DAY).get(ALICE.toLowerCase())!.points;
    // Day 0 -> Day 1 average multiplier is 1 + 0.5/365, strictly just above 1 WAD and far below 2 WAD
    expect(pReAt366 - pAt365).toBeGreaterThan(WAD);
    expect(pReAt366 - pAt365).toBeLessThan(WAD + WAD / 100n);
  });

  it("caps carried-over maturity age to 365 days on top-ups after 2 years (prevents instant 2x on fresh capital)", () => {
    const t0 = LAUNCH_TS + DAY;
    const tTopUp = t0 + 2n * MATURITY_RAMP;
    const events: YnPositionEvent[] = [
      {blockNumber: 1n, logIndex: 0, timestamp: t0, kind: "deposit", owner: ALICE, shares: 100n * SHARE_UNIT},
      {blockNumber: 2n, logIndex: 0, timestamp: tTopUp, kind: "deposit", owner: ALICE, shares: 100n * SHARE_UNIT},
    ];
    const beforeDay = replayYnVaultPoints(events, BASE_EPOCHS, tTopUp).get(ALICE.toLowerCase())!.points;
    const afterDay = replayYnVaultPoints(events, BASE_EPOCHS, tTopUp + DAY).get(ALICE.toLowerCase())!.points;
    // Equal top-up on a position aged 2 years blends retained age 365d and 0d -> 182.5d (~1.5x, NOT 2.0x).
    const dailyEarned = afterDay - beforeDay;
    expect(dailyEarned).toBeGreaterThan(299n * WAD);
    expect(dailyEarned).toBeLessThan(302n * WAD);
  });

  it("fails closed on empty epochs, out-of-order epochs, out-of-order events, future events, and underflow", () => {
    expect(() => replayYnVaultPoints([], [], LAUNCH_TS)).toThrow(YnPointsIntegrityError);
    expect(() =>
      replayYnVaultPoints(
        [],
        [
          {start: LAUNCH_TS + 10n, ratePerUnitDay: WAD},
          {start: LAUNCH_TS, ratePerUnitDay: WAD},
        ],
        LAUNCH_TS + 20n,
      ),
    ).toThrow(YnPointsIntegrityError);

    expect(() =>
      replayYnVaultPoints(
        [
          {blockNumber: 20n, logIndex: 0, timestamp: LAUNCH_TS + 20n, kind: "deposit", owner: ALICE, shares: SHARE_UNIT},
          {blockNumber: 19n, logIndex: 0, timestamp: LAUNCH_TS + 19n, kind: "deposit", owner: ALICE, shares: SHARE_UNIT},
        ],
        BASE_EPOCHS,
        LAUNCH_TS + 30n,
      ),
    ).toThrow(YnPointsIntegrityError);

    expect(() =>
      replayYnVaultPoints(
        [{blockNumber: 10n, logIndex: 0, timestamp: LAUNCH_TS + 100n, kind: "deposit", owner: ALICE, shares: SHARE_UNIT}],
        BASE_EPOCHS,
        LAUNCH_TS + 50n,
      ),
    ).toThrow(YnPointsIntegrityError);

    expect(() =>
      replayYnVaultPoints(
        [
          {blockNumber: 10n, logIndex: 0, timestamp: LAUNCH_TS + 10n, kind: "deposit", owner: ALICE, shares: 10n * SHARE_UNIT},
          {blockNumber: 11n, logIndex: 0, timestamp: LAUNCH_TS + 20n, kind: "withdraw", owner: ALICE, shares: 11n * SHARE_UNIT},
        ],
        BASE_EPOCHS,
        LAUNCH_TS + 30n,
      ),
    ).toThrow(YnPointsIntegrityError);
  });
});
