import {describe, expect, it} from "vitest";
import {ContractFunctionRevertedError, encodeAbiParameters, encodeErrorResult, formatUnits, keccak256, parseAbi, type Hex} from "viem";
import {MORPHO_MARKET, morphoMarketId, marketAction, marketPositionValues, MORPHO_MARKET_ABI, type MarketAction} from "./morphoMarket";
import {BSC_COUPON_STEPS, BSC_MORPHO, BSC_ORACLE_ABI, BSC_PAGE_BUFFER_LTV_BPS, bpsPercent1, bscMarketErrorMessage, bscMarketLaunch, bscMarketTarget, bscMorphoMarketId, bscMorphoReadTargets,
  couponStepDisclosure, couponStepLines, deriveOracleState, healthFactor, liquidationIncentiveFactor, liquidationPrice, oracleBlocksAction, oracleStateMessage, pageBlockMessage,
  pageBlocksAction, parseBscMorphoConfig, percent1, type OracleState} from "./bscMorphoMarket";

const ORACLE = "0x1000000000000000000000000000000000000001";
const FEED = "0x2000000000000000000000000000000000000002";
const config = (over: Record<string, unknown> = {}) => ({oracle: ORACLE, oracleCodeHash: keccak256("0x01"), rateFeed: FEED, rateFeedCodeHash: keccak256("0x02"),
  marketId: bscMorphoMarketId({oracle: ORACLE}), fromBlock: "134000000", ...over});

describe("market identity", () => {
  it("computes Morpho's id exactly: the live Ethereum market's reviewed id is reproduced from its parameters", () => {
    expect(morphoMarketId(MORPHO_MARKET.params)).toBe(MORPHO_MARKET.id);
  });
  it("derives the BNB Chain id from the pinned parameters and the configured oracle only", () => {
    expect(bscMorphoMarketId({oracle: ORACLE})).toBe(keccak256(encodeAbiParameters(
      [{type: "address"}, {type: "address"}, {type: "address"}, {type: "address"}, {type: "uint256"}],
      [BSC_MORPHO.loanToken, BSC_MORPHO.collateralToken, ORACLE, BSC_MORPHO.irm, 860_000_000_000_000_000n])));
    expect(bscMorphoMarketId({oracle: FEED})).not.toBe(bscMorphoMarketId({oracle: ORACLE}));
  });
  it("accepts a configuration only with this market's own id", () => {
    const parsed = parseBscMorphoConfig(config());
    expect(parsed.fromBlock).toBe(134_000_000n);
    expect(() => parseBscMorphoConfig(config({marketId: MORPHO_MARKET.id}))).toThrow(/not this market's id/);
  });
  it.each([
    [{oracle: "0x0000000000000000000000000000000000000000"}, /oracle/], [{rateFeed: ORACLE}, /overlap/], [{oracle: BSC_MORPHO.address}, /overlap/],
    [{oracleCodeHash: `0x${"0".repeat(64)}`}, /code hash/], [{fromBlock: "0"}, /start block/], [{fromBlock: 5}, /start block/],
  ])("refuses an invalid configuration %#", (over, message) => expect(() => parseBscMorphoConfig(config(over))).toThrow(message as RegExp));
  it("pins the reviewed BNB Chain constants", () => {
    // BSC-USD and the live sUSDfr OFT, written out independently of the module under test.
    const USDT = "0x55d398326f99059fF775485246999027B3197955", OFT = "0xde6dDBFEbbEe79B5261A728d227ab3068fb21794";
    expect(BSC_MORPHO).toMatchObject({chainId: 56, address: "0x01b0Bd309AA75547f7a37Ad7B1219A898E67a83a", irm: "0x7112D95cB5f6b13bF5F5B94a373bB3b2B381F979",
      loanDecimals: 18, collateralDecimals: 18, maxStaleness: 129_600n, lltv: 860_000_000_000_000_000n});
    expect([BSC_MORPHO.loanToken, BSC_MORPHO.collateralToken]).toEqual([USDT, OFT]);
    expect(bscMorphoReadTargets(parseBscMorphoConfig(config()))).toHaveLength(6);
  });
  it("builds writes against the BNB Chain market and the wallet itself, never the Ethereum market", () => {
    const wallet = "0x9999999999999999999999999999999999999999";
    const borrow = marketAction("borrow", 5n, wallet, 0n, bscMarketTarget({oracle: ORACLE}));
    expect(borrow.address).toBe(BSC_MORPHO.address);
    expect(borrow.args).toEqual([{loanToken: BSC_MORPHO.loanToken, collateralToken: BSC_MORPHO.collateralToken, oracle: ORACLE, irm: BSC_MORPHO.irm, lltv: BSC_MORPHO.lltv}, 5n, 0n, wallet, wallet]);
    expect(marketAction("borrow", 5n, wallet).address).toBe(MORPHO_MARKET.address);
    expect(borrow.abi).toBe(MORPHO_MARKET_ABI);
  });
  it("keeps every entry switch closed unless explicitly true", () => {
    expect(bscMarketLaunch({})).toEqual({lending: false, borrowing: false});
    expect(bscMarketLaunch({BSC_MORPHO_LENDING_ENABLED: "1", BSC_MORPHO_BORROWING_ENABLED: "TRUE"})).toEqual({lending: false, borrowing: false});
    expect(bscMarketLaunch({BSC_MORPHO_LENDING_ENABLED: "true", MORPHO_BORROWING_ENABLED: "true"})).toEqual({lending: true, borrowing: false});
  });
});

describe("oracle states, in the oracle's own order", () => {
  const feed = (over: Partial<Parameters<typeof deriveOracleState>[0]> = {}) => ({guardianFrozen: false, value: 1_040_765_000_000_000_000n, ethTimestamp: 1_000n, receivedAt: 1_010n, ok: true, ...over});
  it("prices live at value x 1e18, up to and including the 36-hour limit", () => {
    expect(deriveOracleState(feed(), 1_000n + 129_600n)).toEqual({status: "live", price: 1_040_765_000_000_000_000n * 10n ** 18n, value: 1_040_765_000_000_000_000n, ethTimestamp: 1_000n, receivedAt: 1_010n});
    expect(deriveOracleState(feed(), 999n).status).toBe("live");
  });
  it("is stale one second past the limit", () => {
    expect(deriveOracleState(feed(), 1_000n + 129_601n)).toEqual({status: "stale", ethTimestamp: 1_000n, staleness: 129_601n, maxStaleness: 129_600n});
  });
  it("puts a guardian freeze first, then uninitialised, then a source freeze", () => {
    expect(deriveOracleState(feed({guardianFrozen: true, ok: false, ethTimestamp: 0n}), 5n).status).toBe("guardian-frozen");
    expect(deriveOracleState(feed({ok: false, ethTimestamp: 0n}), 5n)).toEqual({status: "uninitialised"});
    expect(deriveOracleState(feed({ok: false}), 5n)).toEqual({status: "source-frozen", ethTimestamp: 1_000n});
  });
  it("blocks exactly the writes Morpho blocks", () => {
    const frozen = deriveOracleState(feed({ok: false}), 5n), live = deriveOracleState(feed(), 1_000n);
    for (const a of ["supply", "withdraw", "supplyCollateral", "repay"] as const) expect(oracleBlocksAction(a, frozen, 1n)).toBe(false);
    expect(oracleBlocksAction("borrow", frozen, 0n)).toBe(true);
    expect(oracleBlocksAction("withdrawCollateral", frozen, 1n)).toBe(true);
    expect(oracleBlocksAction("withdrawCollateral", frozen, 0n)).toBe(false);
    expect(oracleBlocksAction("borrow", live, 1n)).toBe(false);
  });
  it("explains every state in plain English without dashes", () => {
    for (const o of [deriveOracleState(feed({guardianFrozen: true}), 5n), deriveOracleState(feed({ok: false, ethTimestamp: 0n}), 5n),
      deriveOracleState(feed({ok: false}), 5n), deriveOracleState(feed(), 200_000n), deriveOracleState(feed(), 1_000n)]) {
      expect(oracleStateMessage(o)).toMatch(/sUSDfr price/);
      expect(oracleStateMessage(o)).not.toMatch(/[—–]/);
    }
    expect(oracleStateMessage(deriveOracleState(feed(), 1_000n + 200_000n))).toContain("55 hours old, past its 36 hours limit");
  });
  it("names the receiver's FA-X3 freezes: a sender change clears the price, and a backing deficit freezes it", () => {
    // After setPeer the receiver clears its latest message (Ethereum timestamp 0, not ok) until a price sent after it.
    expect(oracleStateMessage(deriveOracleState(feed({ok: false, ethTimestamp: 0n}), 5n))).toMatch(/Ethereum sender was changed/);
    expect(oracleStateMessage(deriveOracleState(feed({ok: false}), 5n))).toMatch(/backing deficit/);
  });
});

describe("position health", () => {
  it("computes the liquidation price as debt / (collateral x LLTV), rounded up", () => {
    // 100 sUSDfr, 86 USDT debt: liquidation at exactly 1 USDT per sUSDfr.
    expect(liquidationPrice(100n * 10n ** 18n, 86n * 10n ** 18n)).toBe(10n ** 18n);
    expect(liquidationPrice(3n, 1n)).toBe((10n ** 36n + 3n * 860_000_000_000_000_000n - 1n) / (3n * 860_000_000_000_000_000n));
    expect(liquidationPrice(0n, 1n)).toBeNull();
    expect(liquidationPrice(1n, 0n)).toBeNull();
  });
  it("agrees with Morpho's own health check at the liquidation price", () => {
    const m = {totalSupplyAssets: 10n ** 24n, totalSupplyShares: 10n ** 30n, totalBorrowAssets: 5n * 10n ** 23n, totalBorrowShares: 5n * 10n ** 29n, lastUpdate: 1n, fee: 0n};
    const position = {supplyShares: 0n, borrowShares: 7n * 10n ** 25n, collateral: 123n * 10n ** 18n};
    const debt = marketPositionValues(m, position, 0n, BSC_MORPHO.lltv).borrowed;
    const p = liquidationPrice(position.collateral, debt)!;
    expect(marketPositionValues(m, position, p * BSC_MORPHO.priceScale, BSC_MORPHO.lltv).liquidationDebt >= debt).toBe(true);
    expect(marketPositionValues(m, position, (p - 1n) * BSC_MORPHO.priceScale, BSC_MORPHO.lltv).liquidationDebt < debt).toBe(true);
  });
  it("reports the health factor in 18 decimals", () => {
    expect(healthFactor(120n, 100n)).toBe(1_200_000_000_000_000_000n);
    expect(healthFactor(1n, 0n)).toBeNull();
  });
});

describe("refusals in plain English", () => {
  const revert = (abi: readonly unknown[], data: Hex) => new ContractFunctionRevertedError({abi: abi as never, data, functionName: "borrow"});
  it("decodes Morpho's reason strings and the oracle's custom errors", () => {
    expect(bscMarketErrorMessage(revert(MORPHO_MARKET_ABI, encodeErrorResult({abi: parseAbi(["error Error(string)"]), errorName: "Error", args: ["insufficient collateral"]})))).toMatch(/unhealthy/);
    expect(bscMarketErrorMessage(revert(BSC_ORACLE_ABI, encodeErrorResult({abi: BSC_ORACLE_ABI, errorName: "MorphoOracle_GuardianFrozen"})))).toMatch(/Safe has frozen/);
    expect(bscMarketErrorMessage(revert(BSC_ORACLE_ABI, encodeErrorResult({abi: BSC_ORACLE_ABI, errorName: "MorphoOracle_Stale", args: [1n, 2n]})))).toMatch(/stale/);
    expect(bscMarketErrorMessage({code: 4001})).toBe("The wallet request was rejected.");
  });
  it("never shows a provider URL", () => {
    expect(bscMarketErrorMessage(new Error("failed at https://bnb.example/v2/secret-key now"))).toBe("failed at [provider] now");
  });
});

describe("this page's own refusals on top of Morpho's (owner decision W-D3, Corrovera BP-W2-04)", () => {
  const states: OracleState[] = [{status: "guardian-frozen", ethTimestamp: 1n}, {status: "uninitialised"}, {status: "source-frozen", ethTimestamp: 1n},
    {status: "stale", ethTimestamp: 1n, staleness: 200_000n, maxStaleness: 129_600n}];
  const liveState: OracleState = {status: "live", price: 10n ** 36n, value: 10n ** 18n, ethTimestamp: 1n, receivedAt: 1n};
  const actions: MarketAction[] = ["supply", "withdraw", "supplyCollateral", "borrow", "repay", "withdrawCollateral"];
  it("closes new lending in every state that is not live, and adds nothing else", () => {
    for (const o of states) for (const action of actions) for (const debt of [0n, 1n]) {
      expect(pageBlocksAction(action, o, debt)).toBe(oracleBlocksAction(action, o, debt) || action === "supply");
    }
    for (const action of actions) expect(pageBlocksAction(action, liveState, 1n)).toBe(false);
  });
  it("leaves Morpho's own mirror unchanged: borrow always, collateral withdrawal only with debt", () => {
    for (const o of states) {
      expect(actions.filter(a => oracleBlocksAction(a, o, 1n))).toEqual(["borrow", "withdrawCollateral"]);
      expect(actions.filter(a => oracleBlocksAction(a, o, 0n))).toEqual(["borrow"]);
    }
  });
  it("gives lending's reason from the oracle's actual state", () => {
    for (const o of states) expect(pageBlockMessage("supply", o)).toBe(`${oracleStateMessage(o)} New lending is closed on this page until a live price returns: nobody can be liquidated meanwhile and interest keeps accruing. Lent USDT can still be withdrawn, subject to liquidity.`);
    expect(pageBlockMessage("borrow", states[0])).toBe(oracleStateMessage(states[0]));
  });
});

describe("the coupon-step disclosure arithmetic (Corrovera BP-RF-08 (a))", () => {
  it("pins Corrovera's figures from the LLTV and the 15.58% and 30.5% steps", () => {
    const l = couponStepLines();
    expect(percent1(l.firstStep)).toBe("72.6");
    expect(percent1(l.day21)).toBe("59.8");
    expect(percent1(l.badDebt)).toBe("80.9");
    expect(formatUnits(l.lif, 18).slice(0, 6)).toBe("1.0438");
    expect(percent1(l.exampleCollateralLoss)).toBe("18.9");
    expect(percent1(l.exampleEquityLoss)).toBe("94.6");
    expect(BSC_COUPON_STEPS).toEqual({atOnceBps: 1558n, day1Bps: 1630n, day2Bps: 1700n, day7Bps: 2050n, day21Bps: 3050n});
  });
  it("moves every figure when a step or the LLTV moves", () => {
    const base = couponStepLines();
    const step = couponStepLines({atOnceBps: 1600n, day21Bps: 3100n});
    expect([step.firstStep, step.day21, step.badDebt, step.exampleCollateralLoss]).not.toContain(base.firstStep);
    expect(step.firstStep).not.toBe(base.firstStep);
    expect(step.day21).not.toBe(base.day21);
    expect(step.badDebt).not.toBe(base.badDebt);
    expect(step.exampleCollateralLoss).not.toBe(base.exampleCollateralLoss);
    const lltv = couponStepLines(BSC_COUPON_STEPS, 770_000_000_000_000_000n);
    expect(lltv.lif).not.toBe(base.lif);
    expect(lltv.firstStep).not.toBe(base.firstStep);
    expect(lltv.day21).not.toBe(base.day21);
    expect(lltv.badDebt).not.toBe(base.badDebt);
    expect(liquidationIncentiveFactor(0n)).toBe(1_150_000_000_000_000_000n);
  });
  it("places this page's 70% buffer between the two lines, and says so", () => {
    expect(BSC_PAGE_BUFFER_LTV_BPS).toBe(7_000n);
    expect(couponStepDisclosure()).toMatch(/This page lets you borrow up to 70%: below the first-fall line, but above the 21-day line\.$/);
    expect(couponStepDisclosure(8_000n)).toMatch(/up to 80%: above the first-fall line\.$/);
    expect(couponStepDisclosure(5_000n)).toMatch(/up to 50%: below both lines\.$/);
    expect(bpsPercent1(1558n)).toBe("15.6");
    expect(percent1(860_000_000_000_000_000n)).toBe("86");
  });
});
