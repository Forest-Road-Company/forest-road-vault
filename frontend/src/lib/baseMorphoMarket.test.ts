import {describe, expect, it} from "vitest";
import {getAddress} from "viem";
import {
  BASE_MAX_DRIFT_BLOCKS,
  BASE_MORPHO,
  BASE_PAGE_BUFFER_LTV_BPS,
  baseCouponStepDisclosure,
  baseHealthFactor,
  baseLenderLossDisclosure,
  baseLiquidationPrice,
  baseMarketErrorMessage,
  baseMarketLaunch,
  baseMorphoMarketId,
  baseOracleBlocksAction,
  basePageBlockMessage,
  basePageBlocksAction,
  deriveBaseOracleState,
  parseBaseMorphoConfig,
} from "./baseMorphoMarket";
import {WAD} from "./morphoMarket";

const SUSDFR = getAddress("0x1000000000000000000000000000000000000001");
const ORACLE = getAddress("0x2000000000000000000000000000000000000002");
const FEED = getAddress("0x3000000000000000000000000000000000000003");
const H_ORACLE = `0x${"56".repeat(32)}` as const;
const H_FEED = `0x${"67".repeat(32)}` as const;
const ZERO_HASH = `0x${"00".repeat(32)}` as const;
const EMPTY_CODE_HASH = "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470" as const;

describe("baseMorphoMarket 6-decimal USDC math and config validation", () => {
  it("computes exact 6-decimal Base oracle scale (v * 1e6) and 18-decimal liquidation price threshold", () => {
    const live = deriveBaseOracleState({guardianFrozen: false, value: 1_040_000_000_000_000_000n, ethTimestamp: 10_000n, receivedAt: 10_010n, ok: true}, 10_100n);
    expect(live.status).toBe("live");
    if (live.status === "live") {
      expect(live.price).toBe(1_040_000_000_000_000_000n * 10n ** 6n);
    }
    // 100 sUSDfr (18 dec) collateral, 86 USDC (6 dec) borrowed, 86% LLTV -> liquidation price is exactly $1.00 (1e18).
    expect(baseLiquidationPrice(100n * WAD, 86_000_000n)).toBe(WAD);
    expect(baseLiquidationPrice(100n * WAD, 0n)).toBeNull();
    expect(baseHealthFactor(100_000_000n, 80_000_000n)).toBe((100n * WAD) / 80n);
  });

  it("blocks borrow and collateral withdrawal with debt on-chain, blocks lending (supply) at page level (W-D3), and renders W-D8 / BS-RF-04 disclosures", () => {
    const frozen = deriveBaseOracleState({guardianFrozen: true, value: WAD, ethTimestamp: 10_000n, receivedAt: 10_010n, ok: true}, 10_100n);
    expect(frozen.status).toBe("guardian-frozen");
    expect(baseOracleBlocksAction("borrow", frozen, 0n)).toBe(true);
    expect(baseOracleBlocksAction("withdrawCollateral", frozen, 1n)).toBe(true);
    expect(baseOracleBlocksAction("withdrawCollateral", frozen, 0n)).toBe(false);
    expect(baseOracleBlocksAction("repay", frozen, 1n)).toBe(false);
    // W-D3: page blocks new lending (`supply`) while oracle is non-live, while leaving repay/withdraw open.
    expect(basePageBlocksAction("supply", frozen, 0n)).toBe(true);
    expect(basePageBlocksAction("withdraw", frozen, 0n)).toBe(false);
    expect(basePageBlocksAction("repay", frozen, 1n)).toBe(false);
    expect(basePageBlockMessage("supply", frozen)).toMatch(/New lending is closed/);
    expect(BASE_MAX_DRIFT_BLOCKS).toBe(60n);
    expect(BASE_PAGE_BUFFER_LTV_BPS).toBe(7_000n);
    const borrowerCopy = baseCouponStepDisclosure();
    expect(borrowerCopy).toContain("72.6%");
    expect(borrowerCopy).toContain("59.8%");
    expect(borrowerCopy).toContain("80.9%");
    expect(borrowerCopy).toContain("70%");
    const lenderCopy = baseLenderLossDisclosure();
    expect(lenderCopy).toContain("1,489 USDC");
    expect(lenderCopy).toContain("25,000 USDC");
    expect(lenderCopy).toContain("5,644 USDC");
    expect(baseMarketErrorMessage({code: 5000})).toBe("The wallet request was rejected.");
  });

  it("defaults lending and borrowing strictly OFF and refuses mismatched market IDs", () => {
    expect(baseMarketLaunch({})).toEqual({lending: false, borrowing: false});
    expect(baseMarketLaunch({BASE_MORPHO_LENDING_ENABLED: "1", BASE_MORPHO_BORROWING_ENABLED: "yes"})).toEqual({lending: false, borrowing: false});
    expect(baseMarketLaunch({BASE_MORPHO_LENDING_ENABLED: "true", BASE_MORPHO_BORROWING_ENABLED: "true"})).toEqual({lending: true, borrowing: true});

    const id = baseMorphoMarketId({susdfr: SUSDFR, oracle: ORACLE});
    const parsed = parseBaseMorphoConfig({
      susdfr: SUSDFR, oracle: ORACLE, oracleCodeHash: H_ORACLE, rateFeed: FEED, rateFeedCodeHash: H_FEED, marketId: id, fromBlock: "24000000",
    });
    expect(parsed.marketId).toBe(id.toLowerCase());
    expect(BASE_MORPHO.irm).toBe("0x46415998764C29aB2a25CbeA6254146D50D22687");
    expect(BASE_MORPHO.loanDecimals).toBe(6);
    expect(() => parseBaseMorphoConfig({
      susdfr: SUSDFR, oracle: ORACLE, oracleCodeHash: H_ORACLE, rateFeed: FEED, rateFeedCodeHash: H_FEED, marketId: `0x${"ff".repeat(32)}`, fromBlock: "24000000",
    })).toThrow(/does not match/);
    expect(() => parseBaseMorphoConfig({
      susdfr: "0x9022d706d15273865dbf3deaa34d0ddc465524ab", oracle: ORACLE, oracleCodeHash: H_ORACLE, rateFeed: FEED, rateFeedCodeHash: H_FEED, marketId: id, fromBlock: "24000000",
    })).toThrow(/checksummed/);
    expect(() => parseBaseMorphoConfig({
      susdfr: SUSDFR, oracle: ORACLE, oracleCodeHash: ZERO_HASH, rateFeed: FEED, rateFeedCodeHash: H_FEED, marketId: id, fromBlock: "24000000",
    })).toThrow(/code hash/);
    expect(() => parseBaseMorphoConfig({
      susdfr: SUSDFR, oracle: ORACLE, oracleCodeHash: EMPTY_CODE_HASH, rateFeed: FEED, rateFeedCodeHash: H_FEED, marketId: id, fromBlock: "24000000",
    })).toThrow(/empty code/i);
    expect(() => parseBaseMorphoConfig({
      susdfr: SUSDFR, oracle: ORACLE, oracleCodeHash: H_ORACLE, rateFeed: FEED, rateFeedCodeHash: H_ORACLE, marketId: id, fromBlock: "24000000",
    })).toThrow(/differ/);

    const maxU64 = parseBaseMorphoConfig({
      susdfr: SUSDFR, oracle: ORACLE, oracleCodeHash: H_ORACLE, rateFeed: FEED, rateFeedCodeHash: H_FEED, marketId: id, fromBlock: "18446744073709551615",
    });
    expect(maxU64.fromBlock).toBe(18446744073709551615n);
    expect(() => parseBaseMorphoConfig({
      susdfr: SUSDFR, oracle: ORACLE, oracleCodeHash: H_ORACLE, rateFeed: FEED, rateFeedCodeHash: H_FEED, marketId: id, fromBlock: "18446744073709551616",
    })).toThrow(/start block/);
  });
});
