import {beforeEach, describe, expect, it, vi} from "vitest";
import {
  computeLiveVaultYield,
  computeNetApyBps,
  estimateAnnualYieldUsd,
  formatYieldPercent,
  parseLiveVaultYieldWire,
  WAD,
} from "@/lib/liveYield";
import {resetLiveYieldCacheForTests, serveLiveVaultYield} from "@/lib/liveYield.server";

describe("liveYield pure calculations & wire parser", () => {
  it("computes gross senior APY after Waterfall fee and conservative net APY after management & performance fees", () => {
    const wire = computeLiveVaultYield({
      chainId: 1,
      asOfBlock: 26_510_000n,
      asOfIso: "2026-11-29T14:00:00.000Z",
      loans: [
        // ACTIVE 12.00% loan ($800k)
        {outstandingPrincipal: 800_000n * WAD, interestRateBps: 1_200n, state: 1},
        // AMORTIZING 10.00% loan ($200k)
        {outstandingPrincipal: 200_000n * WAD, interestRateBps: 1_000n, state: 2},
        // DEFAULTED loan ($500k) — MUST be excluded from performing income
        {outstandingPrincipal: 500_000n * WAD, interestRateBps: 1_800n, state: 3},
      ],
      protocolFeeBps: 1_000n, // 10% Waterfall fee -> $116k * 0.9 = $104.4k senior income
      totalVaultAssets: 1_000_000n * WAD, // grossSeniorApyBps = 1044 bps (10.44%)
      shareExchangeRate: 1_045_000_000_000_000_000n,
      managementFeeBps: 100n, // 1.00% -> 944 bps after mgmt
      performanceFeeBps: 1_000n, // 10% -> floor(944 * 0.9) = 849 bps (8.49%)
      feeAccountingSupported: true,
    });

    expect(wire.performingFacilityCount).toBe(2);
    expect(wire.totalFacilityCount).toBe(3);
    expect(wire.grossSeniorApyBps).toBe(1_044);
    expect(wire.netApyBps).toBe(849);
    expect(wire.sharePriceUsd).toBe("1.045000");
    expect(wire.projectedSeniorIncomeUsd).toBe("104400.00");
    expect(formatYieldPercent(wire.netApyBps)).toBe("8.49%");
    expect(estimateAnnualYieldUsd(10_000, wire.netApyBps)).toBeCloseTo(849, 6);
    expect(parseLiveVaultYieldWire(wire)).toEqual(wire);
  });

  it("returns null APY rather than dividing by zero or inventing yield when vault totalAssets is zero", () => {
    const wire = computeLiveVaultYield({
      chainId: 1,
      asOfBlock: 26_510_000n,
      asOfIso: "2026-11-29T14:00:00.000Z",
      loans: [{outstandingPrincipal: 100_000n * WAD, interestRateBps: 1_200n, state: 1}],
      protocolFeeBps: 500n,
      totalVaultAssets: 0n,
      shareExchangeRate: null,
      managementFeeBps: 100n,
      performanceFeeBps: 1_000n,
      feeAccountingSupported: true,
    });

    expect(wire.grossSeniorApyBps).toBeNull();
    expect(wire.netApyBps).toBeNull();
    expect(formatYieldPercent(wire.netApyBps)).toBe("–");
    expect(estimateAnnualYieldUsd(10_000, wire.netApyBps)).toBeNull();
  });

  it("clamps net APY at 0 when management fee exceeds gross yield and skips vault fees on legacy vaults", () => {
    expect(computeNetApyBps(50n, 100n, 1_000n, true)).toBe(0n);
    expect(computeNetApyBps(950n, 100n, 1_000n, false)).toBe(950n);
    expect(parseLiveVaultYieldWire({ok: false})).toBeNull();
    expect(parseLiveVaultYieldWire(null)).toBeNull();
  });
});

describe("serveLiveVaultYield server caching & stale-if-error", () => {
  beforeEach(() => {
    resetLiveYieldCacheForTests();
  });

  it("caches fresh snapshots for 60s, deduplicates concurrent reads, and serves stale within 600s on error", async () => {
    let nowMs = 1_795_900_000_000;
    const sample = computeLiveVaultYield({
      chainId: 1,
      asOfBlock: 26_510_000n,
      asOfIso: new Date(nowMs).toISOString(),
      loans: [{outstandingPrincipal: 500_000n * WAD, interestRateBps: 1_200n, state: 1}],
      protocolFeeBps: 500n,
      totalVaultAssets: 500_000n * WAD,
      shareExchangeRate: WAD,
      managementFeeBps: 100n,
      performanceFeeBps: 1_000n,
      feeAccountingSupported: true,
    });

    const readSnapshot = vi.fn(async () => sample);
    const [a, b] = await Promise.all([
      serveLiveVaultYield({now: () => nowMs, readSnapshot}),
      serveLiveVaultYield({now: () => nowMs, readSnapshot}),
    ]);
    expect(readSnapshot).toHaveBeenCalledTimes(1);
    expect(a.stale).toBe(false);
    expect(b.answer.netApyBps).toBe(sample.netApyBps);

    // Within 60s TTL -> cached without another read
    nowMs += 30_000;
    const cached = await serveLiveVaultYield({now: () => nowMs, readSnapshot});
    expect(readSnapshot).toHaveBeenCalledTimes(1);
    expect(cached.stale).toBe(false);

    // Past 60s TTL + upstream failure -> serves stale within 600s window
    nowMs += 40_000;
    const failingRead = vi.fn(async () => {
      throw new Error("rpc_down");
    });
    const stale = await serveLiveVaultYield({now: () => nowMs, readSnapshot: failingRead});
    expect(stale.stale).toBe(true);
    expect(stale.answer).toEqual(sample);

    // Past 600s stale window -> rethrows error
    nowMs += 600_001;
    await expect(serveLiveVaultYield({now: () => nowMs, readSnapshot: failingRead})).rejects.toThrow("rpc_down");
  });
});
