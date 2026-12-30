// @vitest-environment node
import {describe, expect, it} from "vitest";
import {
  ECV_SHARE_UNIT,
  ECV_TO_SUSD_SHARE_SCALE,
  EcvPointsIntegrityError,
  MATURITY_RAMP,
  WAD,
  emptyPosition,
  pointsAt,
  replayEcvVaultPoints,
  track,
  type EcvTransferEvent,
  type RateEpoch,
} from "./ecvPoints";

const ZERO = "0x0000000000000000000000000000000000000000" as const;
const VAULT = "0x2d77c32144B60Dc816aD8630211a7ed0646F116a" as const;
const ALICE = "0x000000000000000000000000000000000000a11c" as const;
const BOB = "0x0000000000000000000000000000000000000b0b" as const;

const DAY = 86_400n;
const BASE_EPOCHS: RateEpoch[] = [{start: 0n, ratePerUnitDay: WAD}];

const ev = (
  blockNumber: bigint,
  logIndex: number,
  timestamp: bigint,
  from: `0x${string}`,
  to: `0x${string}`,
  shares: bigint,
): EcvTransferEvent => ({blockNumber, logIndex, timestamp, from, to, shares});

describe("replayEcvVaultPoints", () => {
  it("matches exact PointsModule share formula via 18->24 decimal scaling across the 365-day ramp", () => {
    const t0 = 1_790_000_000n;
    const t1 = t0 + MATURITY_RAMP;
    const shares = 250n * ECV_SHARE_UNIT; // 250 frQQQ

    const res = replayEcvVaultPoints(VAULT, [ev(100n, 0, t0, ZERO, ALICE, shares)], BASE_EPOCHS, t1);
    const alice = res.get(ALICE.toLowerCase());
    expect(alice).toBeDefined();
    expect(alice!.activeShares).toBe(shares);

    // Direct PointsModule comparison for 250 sUSDfr (24 decimals).
    const direct = emptyPosition();
    track(direct, shares * ECV_TO_SUSD_SHARE_SCALE, BASE_EPOCHS, t0);
    const expectedPoints = pointsAt(direct, BASE_EPOCHS, t1);
    expect(alice!.points).toBe(expectedPoints);
    // 250 units * 365 days * average 1.5x ramp = 136,875 points (exact integer).
    expect(alice!.points).toBe(250n * 365n * ((3n * WAD) / 2n));
  });

  it("handles peer transfers, self-transfers, requestRedeem pause, cancelRedeem resume, and vault burn", () => {
    const t0 = 1_790_000_000n;
    const t1 = t0 + 100n * DAY;
    const t2 = t1 + 50n * DAY;
    const t3 = t2 + 10n * DAY;
    const t4 = t3 + 20n * DAY;
    const events: EcvTransferEvent[] = [
      // Mint 100 frQQQ to Alice
      ev(10n, 0, t0, ZERO, ALICE, 100n * ECV_SHARE_UNIT),
      // Self-transfer by Alice at t1: must be a no-op (preserves maturity clock)
      ev(20n, 0, t1, ALICE, ALICE, 100n * ECV_SHARE_UNIT),
      // Peer transfer 40 frQQQ Alice -> Bob at t1
      ev(20n, 1, t1, ALICE, BOB, 40n * ECV_SHARE_UNIT),
      // Alice queues 60 frQQQ for redemption (requestRedeem: ALICE -> VAULT) at t2
      ev(30n, 0, t2, ALICE, VAULT, 60n * ECV_SHARE_UNIT),
      // Vault burns 20 of Alice's queued shares (VAULT -> ZERO) at t3 (ignored)
      ev(40n, 0, t3, VAULT, ZERO, 20n * ECV_SHARE_UNIT),
      // Alice cancels 40 queued shares (cancelRedeem: VAULT -> ALICE) at t3
      ev(40n, 1, t3, VAULT, ALICE, 40n * ECV_SHARE_UNIT),
    ];

    const res = replayEcvVaultPoints(VAULT, events, BASE_EPOCHS, t4);
    const alice = res.get(ALICE.toLowerCase())!;
    const bob = res.get(BOB.toLowerCase())!;
    expect(alice.activeShares).toBe(40n * ECV_SHARE_UNIT);
    expect(bob.activeShares).toBe(40n * ECV_SHARE_UNIT);
    // Vault contract itself is never tracked as a holder.
    expect(res.has(VAULT.toLowerCase())).toBe(false);

    // Confirm paused interval [t2, t3] accrued zero points for Alice.
    const aliceAtT2 = replayEcvVaultPoints(VAULT, events.slice(0, 4), BASE_EPOCHS, t2).get(ALICE.toLowerCase())!;
    const aliceAtT3BeforeCancel = replayEcvVaultPoints(VAULT, events.slice(0, 5), BASE_EPOCHS, t3).get(ALICE.toLowerCase())!;
    expect(aliceAtT3BeforeCancel.activeShares).toBe(0n);
    expect(aliceAtT3BeforeCancel.points).toBe(aliceAtT2.points);
    // After cancelRedeem at t3, Alice resumes accruing over [t3, t4].
    expect(alice.points).toBeGreaterThan(aliceAtT2.points);
    // Bob started at t1 and held through t4 (80 days) with fresh clock.
    const bobRef = emptyPosition();
    track(bobRef, 40n * ECV_SHARE_UNIT * ECV_TO_SUSD_SHARE_SCALE, BASE_EPOCHS, t1);
    expect(bob.points).toBe(pointsAt(bobRef, BASE_EPOCHS, t4));
  });

  it("integrates forward-only rate epochs accurately", () => {
    const t0 = 1_790_000_000n;
    const tMid = t0 + 10n * DAY;
    const tEnd = t0 + 20n * DAY;
    const epochs: RateEpoch[] = [
      {start: 0n, ratePerUnitDay: WAD},
      {start: tMid, ratePerUnitDay: 2n * WAD},
    ];
    const singleEpoch = replayEcvVaultPoints(VAULT, [ev(1n, 0, t0, ZERO, ALICE, 10n * ECV_SHARE_UNIT)], BASE_EPOCHS, tEnd);
    const twoEpochs = replayEcvVaultPoints(VAULT, [ev(1n, 0, t0, ZERO, ALICE, 10n * ECV_SHARE_UNIT)], epochs, tEnd);
    expect(twoEpochs.get(ALICE.toLowerCase())!.points).toBeGreaterThan(singleEpoch.get(ALICE.toLowerCase())!.points);
  });

  it("fails closed on invalid epochs, out-of-order logs, future logs, negative shares, and underflow", () => {
    const t0 = 1_790_000_000n;
    expect(() => replayEcvVaultPoints(VAULT, [], [], t0)).toThrow(EcvPointsIntegrityError);
    expect(() =>
      replayEcvVaultPoints(VAULT, [], [{start: 100n, ratePerUnitDay: WAD}, {start: 50n, ratePerUnitDay: WAD}], t0),
    ).toThrow(EcvPointsIntegrityError);
    expect(() =>
      replayEcvVaultPoints(
        VAULT,
        [ev(10n, 1, t0, ZERO, ALICE, ECV_SHARE_UNIT), ev(10n, 1, t0, ZERO, BOB, ECV_SHARE_UNIT)],
        BASE_EPOCHS,
        t0 + 10n,
      ),
    ).toThrow(EcvPointsIntegrityError);
    expect(() =>
      replayEcvVaultPoints(VAULT, [ev(10n, 0, t0 + 100n, ZERO, ALICE, ECV_SHARE_UNIT)], BASE_EPOCHS, t0),
    ).toThrow(EcvPointsIntegrityError);
    expect(() =>
      replayEcvVaultPoints(VAULT, [ev(10n, 0, t0, ZERO, ALICE, -1n)], BASE_EPOCHS, t0),
    ).toThrow(EcvPointsIntegrityError);
    expect(() =>
      replayEcvVaultPoints(
        VAULT,
        [ev(10n, 0, t0, ZERO, ALICE, ECV_SHARE_UNIT), ev(11n, 0, t0 + 12n, ALICE, BOB, 2n * ECV_SHARE_UNIT)],
        BASE_EPOCHS,
        t0 + 100n,
      ),
    ).toThrow(EcvPointsIntegrityError);
  });
});
