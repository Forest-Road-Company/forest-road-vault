import {afterEach, describe, expect, it, vi} from "vitest";
import {keccak256} from "viem";
import {buildCurveSwapCalldata, curveMinOut} from "@/lib/baseBridge";
import {BSC_ASSETS} from "@/lib/bscBridge";
import {BSC_CURVE_MAINNET} from "@/lib/bscCurvePool";
import {RedeemRefusal} from "@/lib/bscRedeemQuote";
import {type CurveSwapQuote} from "@/lib/curvePoolQuote";
import {ALICE, fixtureBindings} from "@/test/fixtures/bscBridge";
import {COMPOSER} from "@/test/fixtures/bscRedeem";

const mocks = vi.hoisted(() => ({
  prepareCurveSwapQuote: vi.fn(),
  prepareBscBuy: vi.fn(),
  prepareRedeemQuote: vi.fn(),
}));

vi.mock("@/lib/curvePoolQuote", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/curvePoolQuote")>();
  return {...actual, prepareCurveSwapQuote: mocks.prepareCurveSwapQuote};
});
vi.mock("@/lib/bscBuyQuote", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/bscBuyQuote")>();
  return {...actual, prepareBscBuy: mocks.prepareBscBuy};
});
vi.mock("@/lib/bscRedeemQuote", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/bscRedeemQuote")>();
  return {...actual, prepareRedeemQuote: mocks.prepareRedeemQuote};
});

import {GET as getBuyConfig} from "./buy/route";
import {GET as getRedeemConfig} from "./redeem/route";
import {GET as getBuySmart, POST as postBuySmart} from "./buy/smart-quote/route";
import {GET as getRedeemSmart, POST as postRedeemSmart} from "./redeem/smart-quote/route";

const POOL_HASH = BSC_CURVE_MAINNET.poolCodeHash;
const ADAPTER_HASH = BSC_CURVE_MAINNET.adapterCodeHash;
const REDEEM_HASH = keccak256("0x6003");
const CURVE_JSON = JSON.stringify({
  pool: BSC_CURVE_MAINNET.pool,
  poolCodeHash: POOL_HASH,
  adapter: BSC_CURVE_MAINNET.adapter,
  adapterCodeHash: ADAPTER_HASH,
  stableAsset: "USDT",
  stableIndex: 0,
  susdfrIndex: 1,
});

function stubBscEnv(withCurve = true) {
  const b = fixtureBindings();
  vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
  vi.stubEnv("NEXT_PUBLIC_CROSS_CHAIN_BUY", "true");
  vi.stubEnv("BSC_BUY_ENABLED", "true");
  vi.stubEnv("NEXT_PUBLIC_BSC_REDEEM", "true");
  vi.stubEnv("BSC_REDEEM_ENABLED", "true");
  vi.stubEnv("BSC_BUY_DEPLOYMENT_JSON", JSON.stringify(b));
  vi.stubEnv("BSC_REDEEM_DEPLOYMENT_JSON", JSON.stringify({composer: COMPOSER, composerCodeHash: REDEEM_HASH, ethereumStartBlock: "24000000"}));
  vi.stubEnv("BSC_BUY_ETHEREUM_RPC_URL", "https://eth.example.invalid/SECRET_ETH");
  vi.stubEnv("BSC_BUY_BSC_RPC_URL", "https://bsc.example.invalid/SECRET_BSC");
  if (withCurve) vi.stubEnv("BSC_CURVE_POOL_JSON", CURVE_JSON);
}

function sampleBscCurveQuote(direction: "buy" | "sell"): CurveSwapQuote {
  const b = fixtureBindings();
  const amountIn = 50n * 10n ** 18n;
  const expectedOut = direction === "buy" ? 47_720_000_000_000_000_000n : 52_310_000_000_000_000_000n;
  const minOut = curveMinOut(expectedOut, 50n);
  const i = direction === "buy" ? 0 : 1;
  const j = direction === "buy" ? 1 : 0;
  return {
    version: 1, chainId: 56, direction, account: ALICE,
    pool: BSC_CURVE_MAINNET.pool, adapter: BSC_CURVE_MAINNET.adapter,
    tokenIn: direction === "buy" ? BSC_ASSETS.USDT.token : b.oft,
    tokenOut: direction === "buy" ? b.oft : BSC_ASSETS.USDT.token,
    tokenInDecimals: 18, tokenOutDecimals: 18,
    tokenInSymbol: direction === "buy" ? "USDT" : "sUSDfr",
    tokenOutSymbol: direction === "buy" ? "sUSDfr" : "USDT",
    i, j, amountIn, expectedOut, minOut, slippageBps: 50n,
    oracleRate18: 1_046_955_000_000_000_000n,
    poolInBalance: 1_000n * 10n ** 18n, poolOutBalance: 955n * 10n ** 18n,
    poolOutLiquidityUsd18: 1_000n * 10n ** 18n, poolFeeBps: 4,
    priceImpactBps: -4, depthUtilizationBps: 500,
    calldata: buildCurveSwapCalldata({pool: BSC_CURVE_MAINNET.pool, i, j, dx: amountIn, minDy: minOut, receiver: ALICE}).data,
    block: {number: 136_803_600n, hash: `0x${"44".repeat(32)}`, timestamp: 1_796_130_000n},
    createdAt: 1_796_130_000_000, expiresAt: 1_796_130_030_000,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  mocks.prepareCurveSwapQuote.mockReset();
  mocks.prepareBscBuy.mockReset();
  mocks.prepareRedeemQuote.mockReset();
});

describe("BSC Curve config exposure & smart-quote routes", () => {
  it("omits curve on GET /api/bsc/buy and /api/bsc/redeem when unset, and exposes validated curve when configured", async () => {
    stubBscEnv(false);
    const buyNoCurve = await (await getBuyConfig(new Request("https://app.example.invalid/api/bsc/buy"))).json();
    expect(buyNoCurve.ok).toBe(true);
    expect("curve" in buyNoCurve).toBe(false);
    const redeemNoCurve = await (await getRedeemConfig(new Request("https://app.example.invalid/api/bsc/redeem"))).json();
    expect(redeemNoCurve.ok).toBe(true);
    expect("curve" in redeemNoCurve).toBe(false);

    stubBscEnv(true);
    const buyWithCurve = await (await getBuyConfig(new Request("https://app.example.invalid/api/bsc/buy"))).json();
    expect(buyWithCurve.curve.pool).toBe(BSC_CURVE_MAINNET.pool);
    expect(buyWithCurve.curve.stableAsset).toBe("USDT");
    const redeemWithCurve = await (await getRedeemConfig(new Request("https://app.example.invalid/api/bsc/redeem"))).json();
    expect(redeemWithCurve.curve.pool).toBe(BSC_CURVE_MAINNET.pool);
  });

  it("enforces switch-OFF 503, 405, origin 403, and 400 validation on BSC smart-quote routes", async () => {
    expect((await postBuySmart(new Request("https://app.example.invalid/api/bsc/buy/smart-quote", {method: "POST"}))).status).toBe(503);
    expect((await postRedeemSmart(new Request("https://app.example.invalid/api/bsc/redeem/smart-quote", {method: "POST"}))).status).toBe(503);
    expect(getBuySmart().status).toBe(405);
    expect(getRedeemSmart().status).toBe(405);

    stubBscEnv(true);
    expect((await postBuySmart(new Request("https://app.example.invalid/api/bsc/buy/smart-quote", {
      method: "POST",
      headers: {"content-type": "application/json", origin: "https://evil.example.invalid"},
      body: JSON.stringify({account: ALICE, asset: "USDT", amount: (50n * 10n ** 18n).toString(), slippageBps: "50"}),
    }))).status).toBe(403);

    expect((await postBuySmart(new Request("https://app.example.invalid/api/bsc/buy/smart-quote", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({account: ALICE, asset: "DAI", amount: "100", slippageBps: "50"}),
    }))).status).toBe(400);
  });

  it("ranks BSC Curve USDT pool ahead of failed/expensive Stargate routes without leaking RPC keys, and hints when asset is USDC", async () => {
    stubBscEnv(true);
    mocks.prepareCurveSwapQuote.mockResolvedValueOnce(sampleBscCurveQuote("buy"));
    mocks.prepareBscBuy.mockRejectedValue(new Error("RPC failed at https://eth.example.invalid/SECRET_ETH"));

    const usdtRes = await postBuySmart(new Request("https://app.example.invalid/api/bsc/buy/smart-quote", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({account: ALICE, asset: "USDT", amount: (50n * 10n ** 18n).toString(), slippageBps: "50"}),
    }));
    expect(usdtRes.status).toBe(200);
    const text = await usdtRes.text();
    expect(text).not.toContain("SECRET_ETH");
    expect(text).not.toContain("SECRET_BSC");
    const json = JSON.parse(text);
    expect(json.ranking.recommended).toBe("curve");
    expect(json.quotes.curve).not.toBeNull();

    // When user chooses USDC on BSC, Curve explains that the pool trades USDT/sUSDfr.
    const usdcRes = await postBuySmart(new Request("https://app.example.invalid/api/bsc/buy/smart-quote", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({account: ALICE, asset: "USDC", amount: (50n * 10n ** 18n).toString(), slippageBps: "50"}),
    }));
    const usdcJson = await usdcRes.json();
    const curveEntry = usdcJson.ranking.routes.find((r: {venue: string}) => r.venue === "curve");
    expect(curveEntry.available).toBe(false);
    expect(curveEntry.unavailableReason).toContain("Switch input asset to USDT");
  });

  it("ranks BSC Curve instant sell above non-KYC 1:1 Ethereum queue on /api/bsc/redeem/smart-quote", async () => {
    stubBscEnv(true);
    mocks.prepareCurveSwapQuote.mockResolvedValueOnce(sampleBscCurveQuote("sell"));
    mocks.prepareRedeemQuote.mockRejectedValueOnce(
      new RedeemRefusal("This wallet is not KYC-verified on Ethereum."),
    );

    const res = await postRedeemSmart(new Request("https://app.example.invalid/api/bsc/redeem/smart-quote", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({
        account: ALICE,
        amount: (50n * 10n ** 18n).toString(),
        slippageBps: "50",
        swapBps: "50",
        bridgeBps: "50",
        floor: "990000000000000000",
      }),
    }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ranking.recommended).toBe("curve");
    expect(json.ranking.reason).toContain("not KYC-verified");
    expect(json.quotes.curve).not.toBeNull();
    expect(json.quotes.redeem).toBeNull();
  });
});
