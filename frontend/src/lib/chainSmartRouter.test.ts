import {describe, expect, it} from "vitest";
import {bridgeJson} from "./bscBuyQuote";
import {
  CURVE_DEPTH_HIGH_BPS,
  CURVE_DEPTH_WARN_BPS,
  DEFAULT_NATIVE_USD_18,
  INSTANT_TIE_BREAK_BPS,
  computeDepthUtilizationBps,
  computePriceImpactBps,
  curveDepthWarning,
  nativeFeeToUsd18,
  normalizeTo18,
  parseSmartRouteRanking,
  rankSmartRoutes,
  safeSmartQuoteReason,
  sharesToUsd18,
  type SmartRouteCandidate,
} from "./chainSmartRouter";
import {CurveQuoteUnavailable} from "./curvePoolQuote";

const E18 = 10n ** 18n;

function makeCandidate(overrides: Partial<SmartRouteCandidate> & Pick<SmartRouteCandidate, "venue" | "label">): SmartRouteCandidate {
  return {
    speed: "async",
    speedLabel: "Cross-chain · ~2-5 min",
    available: true,
    expectedOut: 100n * E18,
    minOut: 99n * E18,
    outputDecimals: 18,
    outputSymbol: "sUSDfr",
    grossOutUsd18: 105n * E18,
    nativeFeeWei: 0n,
    nativeSymbol: "ETH",
    feeUsd18: 0n,
    netOutUsd18: 105n * E18,
    priceImpactBps: -4,
    poolLiquidityUsd18: null,
    depthUtilizationBps: null,
    ...overrides,
  };
}

describe("chainSmartRouter", () => {
  it("normalizes units, converts native fees & shares, and computes price impact / depth utilization", () => {
    expect(normalizeTo18(1_000_000n, 6)).toBe(E18);
    expect(normalizeTo18(5n * E18, 18)).toBe(5n * E18);
    expect(normalizeTo18(2n * 10n ** 24n, 24)).toBe(2n * E18);
    expect(nativeFeeToUsd18(10n ** 15n, DEFAULT_NATIVE_USD_18.ETH)).toBe(3n * E18); // 0.001 ETH @ $3000 = $3
    expect(nativeFeeToUsd18(5n * 10n ** 15n, DEFAULT_NATIVE_USD_18.BNB)).toBe(3n * E18); // 0.005 BNB @ $600 = $3
    expect(sharesToUsd18(100n * E18, 1_046_955_000_000_000_000n)).toBe(104_695_500_000_000_000_000n);
    expect(computePriceImpactBps(99_500_000_000_000_000_000n, 100n * E18)).toBe(-50);
    expect(computeDepthUtilizationBps(500n * E18, 1_000n * E18)).toBe(5_000);
    expect(computeDepthUtilizationBps(2_000n * E18, 1_000n * E18)).toBe(10_000);
  });

  it("picks instant local Curve for small trades where cross-chain bridge fees reduce net efficiency", () => {
    const curve = makeCandidate({
      venue: "curve",
      label: "Base Curve Pool (sUSDfr/USDC)",
      speed: "instant",
      speedLabel: "Instant · 1 tx on Base",
      expectedOut: 47_700_000_000_000_000_000n,
      grossOutUsd18: 49_950_000_000_000_000_000n, // $49.95
      feeUsd18: 0n,
      poolLiquidityUsd18: 1_000n * E18,
      depthUtilizationBps: 500,
    });
    const stake = makeCandidate({
      venue: "stake",
      label: "CCTP V2 → Ethereum Market + Stake",
      speed: "async",
      expectedOut: 47_750_000_000_000_000_000n,
      grossOutUsd18: 50_000_000_000_000_000_000n, // $50.00 gross
      nativeFeeWei: 1_500_000_000_000_000n, // 0.0015 ETH = $4.50 fee
      feeUsd18: 4_500_000_000_000_000_000n, // $45.50 net
    });

    const ranked = rankSmartRoutes([stake, curve], "buy");
    expect(ranked.recommended).toBe("curve");
    expect(ranked.routes[0]!.venue).toBe("curve");
    expect(ranked.reason).toContain("Base Curve Pool");
    expect(ranked.reason).toContain("instant settlement");
  });

  it("picks cross-chain Ethereum route for large trades that suffer heavy slippage in a shallow Curve pool", () => {
    const curve = makeCandidate({
      venue: "curve",
      label: "BSC Curve Pool (sUSDfr/USDT)",
      speed: "instant",
      expectedOut: 4_500n * E18,
      grossOutUsd18: 4_710n * E18, // heavy slippage on $5k trade
      feeUsd18: 0n,
      poolLiquidityUsd18: 5_000n * E18,
      depthUtilizationBps: 9_000,
      priceImpactBps: -580,
    });
    const direct = makeCandidate({
      venue: "direct",
      label: "Stargate → ETH Market (Direct sUSDfr)",
      speed: "async",
      expectedOut: 4_760n * E18,
      grossOutUsd18: 4_985n * E18,
      feeUsd18: 3n * E18, // $4,982 net vs $4,710 on Curve
    });

    const ranked = rankSmartRoutes([curve, direct], "buy");
    expect(ranked.recommended).toBe("direct");
    expect(ranked.routes[0]!.venue).toBe("direct");
    expect(ranked.reason).toContain("more net value than the local Curve pool");
    expect(ranked.reason).toContain("$5,000 Curve depth");
  });

  it("applies the 5 bps instant-settlement tie-breaker in favor of Curve, but not beyond 5 bps", () => {
    // 4 bps gap -> instant Curve wins
    const curveClose = makeCandidate({
      venue: "curve",
      label: "Base Curve Pool",
      speed: "instant",
      grossOutUsd18: 9_996n * E18,
      feeUsd18: 0n,
    });
    const ethClose = makeCandidate({
      venue: "stake",
      label: "Ethereum Market",
      speed: "async",
      grossOutUsd18: 10_000n * E18,
      feeUsd18: 0n,
    });
    expect(INSTANT_TIE_BREAK_BPS).toBe(5n);
    const closeRank = rankSmartRoutes([ethClose, curveClose], "buy");
    expect(closeRank.recommended).toBe("curve");
    expect(closeRank.reason).toContain("0.05%");

    // 12 bps gap -> Ethereum wins
    const curveWorse = makeCandidate({
      venue: "curve",
      label: "Base Curve Pool",
      speed: "instant",
      grossOutUsd18: 9_988n * E18,
      feeUsd18: 0n,
    });
    const farRank = rankSmartRoutes([ethClose, curveWorse], "buy");
    expect(farRank.recommended).toBe("stake");
  });

  it("falls back cleanly when Curve is frozen/stale or when 1:1 queue requires KYC", () => {
    const frozenCurve = makeCandidate({
      venue: "curve",
      label: "Base Curve Pool",
      speed: "instant",
      available: false,
      unavailableReason: "Curve rate feed is paused by guardian.",
      expectedOut: 0n,
      grossOutUsd18: 0n,
    });
    const eth = makeCandidate({
      venue: "stake",
      label: "CCTP V2 → Ethereum Market + Stake",
      speed: "async",
      grossOutUsd18: 1_000n * E18,
      feeUsd18: 3n * E18,
    });
    const r1 = rankSmartRoutes([frozenCurve, eth], "buy");
    expect(r1.recommended).toBe("stake");
    expect(r1.reason).toContain("paused by guardian");
    expect(r1.routes[1]!.available).toBe(false);

    // Sell / redeem where user is not KYC-verified on Ethereum -> Curve wins
    const liveCurveSell = makeCandidate({
      venue: "curve",
      label: "BSC Curve Pool (Instant USDT Sell)",
      speed: "instant",
      outputSymbol: "USDT",
      grossOutUsd18: 104n * E18,
    });
    const nonKycQueue = makeCandidate({
      venue: "redeem",
      label: "Ethereum 1:1 FIFO Queue + Stargate",
      speed: "queue",
      available: false,
      unavailableReason: "This wallet is not KYC-verified on Ethereum.",
      expectedOut: 0n,
      grossOutUsd18: 0n,
    });
    const r2 = rankSmartRoutes([nonKycQueue, liveCurveSell], "sell");
    expect(r2.recommended).toBe("curve");
    expect(r2.reason).toContain("not KYC-verified");
  });

  it("returns null recommended when every venue is unavailable", () => {
    const r = rankSmartRoutes(
      [
        makeCandidate({venue: "curve", label: "Curve", available: false, unavailableReason: "Rate feed stale.", expectedOut: 0n, grossOutUsd18: 0n}),
        makeCandidate({venue: "stake", label: "Stake", available: false, unavailableReason: "Bridge paused.", expectedOut: 0n, grossOutUsd18: 0n}),
      ],
      "buy",
    );
    expect(r.recommended).toBeNull();
    expect(r.reason).toBe("Rate feed stale.");
  });

  it("surfaces moderate, high-depth, and price-impact Curve warnings at thresholds", () => {
    expect(curveDepthWarning(1_000, 2_000n * E18, -10)).toBeNull();
    expect(curveDepthWarning(CURVE_DEPTH_WARN_BPS, 2_000n * E18, -10)).toContain("25.0%");
    expect(curveDepthWarning(CURVE_DEPTH_HIGH_BPS, 2_000n * E18, -10)).toContain("75.0%");
    expect(curveDepthWarning(1_000, 2_000n * E18, -180)).toContain("-1.80%");
  });

  it("round-trips SmartRouteRanking over bridgeJson and rejects tampered payloads", () => {
    const ranking = rankSmartRoutes(
      [
        makeCandidate({venue: "curve", label: "Curve", speed: "instant", poolLiquidityUsd18: 1_000n * E18, depthUtilizationBps: 500}),
        makeCandidate({venue: "stake", label: "Stake", speed: "async", feeUsd18: 5n * E18}),
      ],
      "buy",
    );
    const wire = JSON.parse(bridgeJson(ranking));
    const parsed = parseSmartRouteRanking(wire);
    expect(parsed.recommended).toBe("curve");
    expect(parsed.routes[0]!.poolLiquidityUsd18).toBe(1_000n * E18);
    expect(() => parseSmartRouteRanking({...wire, recommended: "evil"})).toThrow();
    expect(() => parseSmartRouteRanking({...wire, routes: [{...wire.routes[0], expectedOut: "-5"}]})).toThrow();
  });

  it("sanitizes quote errors and strips URLs", () => {
    const allowed = new CurveQuoteUnavailable("Pool check failed against https://secret.rpc.example/key123 right now");
    expect(safeSmartQuoteReason(allowed, "Fallback", [CurveQuoteUnavailable])).toBe("Pool check failed against [rpc] right now");
    const secretErr = new Error("fetch failed https://alchemy.com/v2/SUPERSECRET");
    expect(safeSmartQuoteReason(secretErr, "Fallback", [CurveQuoteUnavailable])).toBe("Fallback");
  });
});
