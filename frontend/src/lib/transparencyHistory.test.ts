import {describe, expect, it} from "vitest";
import {
  parseTransparencyHistoryResponse,
  serializeTransparencyHistory,
  summarizeTransparencyHistory,
} from "./transparencyHistory";

describe("transparency history", () => {
  it("joins funded facilities to their class and totals each fee source", () => {
    const history = summarizeTransparencyHistory({
      asOfBlock: 123n,
      classIds: [1, 2],
      originated: [{tokenId: 8n, classId: 2n}],
      funded: [{tokenId: 8n, principal: 1_000n}],
      losses: [{classId: 2n, loss: 125n}],
      originationFees: [{fee: 20n}],
      distributions: [{fee: 4n}, {fee: 6n}],
      performanceFees: [{feeAssets: 3n}],
      managementFees: [{feeAssets: 2n}],
    });

    expect(history.revenue).toEqual({
      originationFees: 20n,
      interestFees: 10n,
      performanceFees: 3n,
      managementFees: 2n,
    });
    expect(history.credit.fundedPrincipal).toBe(1_000n);
    expect(history.credit.netLoss).toBe(125n);
    expect(history.credit.rateBps).toBe(1_250n);
    expect(history.credit.byClass.get(2)?.rateBps).toBe(1_250n);
  });

  it("refuses a funding event whose origination history is missing", () => {
    expect(() => summarizeTransparencyHistory({
      asOfBlock: 123n,
      classIds: [1],
      originated: [],
      funded: [{tokenId: 9n, principal: 1n}],
      losses: [],
      originationFees: [],
      distributions: [],
      performanceFees: [],
      managementFees: [],
    })).toThrow("missing origination for funded facility 9");
  });

  it("round-trips the JSON response without losing bigint precision", () => {
    const history = summarizeTransparencyHistory({
      asOfBlock: 26_024_999n,
      classIds: [1, 2, 3, 4, 5],
      originated: [],
      funded: [],
      losses: [],
      originationFees: [{fee: 10n ** 30n}],
      distributions: [],
      performanceFees: [],
      managementFees: [],
    });
    expect(parseTransparencyHistoryResponse(serializeTransparencyHistory(history))).toEqual(history);
  });

  it("WEB-04: reconciles 20 AccrualMaterialized deliveries plus unissued accrual at cutoff block 26,584,271 with zero double-counting", () => {
    // 20 continuous-accrual deliveries totaling exactly 222,889.673617939696063592 USDfr senior
    // and 24,765.519290882188451510 USDfr interest fee (10% fee split) + cutoff unissued snapshot.
    const totalDeliveredSenior = 222_889_673_617_939_696_063_592n;
    const perDelivery = totalDeliveredSenior / 20n;
    const remainder = totalDeliveredSenior - perDelivery * 20n;
    const materializations = Array.from({length: 20}, (_, idx) => ({
      senior: perDelivery + (idx === 19 ? remainder : 0n),
      fee: 1_238_275_964_544_109_422_575n,
    }));
    const unissuedSenior = 3_270_835_000_000_000_000_000n;
    const unissuedFee = 25_128_950_000_000_000_000_000n;

    const beforeNextDelivery = summarizeTransparencyHistory({
      asOfBlock: 26_584_271n,
      classIds: [1, 2, 3, 4, 5],
      originated: [],
      funded: [],
      losses: [],
      originationFees: [],
      distributions: [],
      materializations,
      unissuedAccrual: {seniorUnissued: unissuedSenior, feeUnissued: unissuedFee},
      performanceFees: [],
      managementFees: [],
    });

    expect(beforeNextDelivery.seniorIncome).toBe(totalDeliveredSenior);
    expect(beforeNextDelivery.seniorIncomeBreakdown).toEqual({
      legacyDelivered: 0n,
      materializedDelivered: totalDeliveredSenior,
      totalDelivered: totalDeliveredSenior,
      unissuedSenior,
      unissuedInterestFees: unissuedFee,
      cumulativeAccruedSenior: totalDeliveredSenior + unissuedSenior,
    });
    // Wire round-trip preserves exact 18-decimal precision
    expect(parseTransparencyHistoryResponse(serializeTransparencyHistory(beforeNextDelivery))).toEqual(beforeNextDelivery);

    // Simulating an atomic AccrualMaterialized delivery that moves 1,000 USDfr from unissuedSenior into materializedDelivered:
    // cumulativeAccruedSenior MUST stay identical (zero double-counting).
    const movedSenior = 1_000_000_000_000_000_000_000n;
    const movedFee = 111_111_111_111_111_111_111n;
    const afterNextDelivery = summarizeTransparencyHistory({
      asOfBlock: 26_584_272n,
      classIds: [1, 2, 3, 4, 5],
      originated: [],
      funded: [],
      losses: [],
      originationFees: [],
      distributions: [],
      materializations: [...materializations, {senior: movedSenior, fee: movedFee}],
      unissuedAccrual: {
        seniorUnissued: unissuedSenior - movedSenior,
        feeUnissued: unissuedFee - movedFee,
      },
      performanceFees: [],
      managementFees: [],
    });

    expect(afterNextDelivery.seniorIncomeBreakdown.totalDelivered).toBe(totalDeliveredSenior + movedSenior);
    expect(afterNextDelivery.seniorIncomeBreakdown.unissuedSenior).toBe(unissuedSenior - movedSenior);
    expect(afterNextDelivery.seniorIncomeBreakdown.cumulativeAccruedSenior).toBe(
      beforeNextDelivery.seniorIncomeBreakdown.cumulativeAccruedSenior,
    );
  });
});
