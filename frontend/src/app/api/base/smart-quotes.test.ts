import {afterEach, describe, expect, it, vi} from "vitest";
import {getAddress} from "viem";
import {BASE_BRIDGE, BASE_MAINNET_PIN, buildCurveSwapCalldata, curveMinOut} from "@/lib/baseBridge";
import {BASE_REDEEM} from "@/lib/baseRedeem";
import {BaseQuoteUnavailable} from "@/lib/baseQuotes";
import {CurveQuoteUnavailable, type CurveSwapQuote} from "@/lib/curvePoolQuote";

const ALICE = getAddress("0x9999999999999999999999999999999999999999");
const A2 = BASE_MAINNET_PIN.oft;
const A3 = BASE_MAINNET_PIN.buyComposer;
const A4 = BASE_MAINNET_PIN.depositComposer;
const A5 = BASE_MAINNET_PIN.curvePool;
const A6 = BASE_MAINNET_PIN.curveAdapter;
const A7 = BASE_MAINNET_PIN.redeemComposer;
const H1 = BASE_MAINNET_PIN.codeHashes.adapter;
const H2 = BASE_MAINNET_PIN.codeHashes.oft;
const H3 = BASE_MAINNET_PIN.codeHashes.buyComposer;
const H4 = BASE_MAINNET_PIN.codeHashes.depositComposer;
const H5 = BASE_MAINNET_PIN.codeHashes.curvePool;
const H6 = BASE_MAINNET_PIN.codeHashes.curveAdapter;
const H7 = BASE_MAINNET_PIN.codeHashes.redeemComposer;

const mocks = vi.hoisted(() => ({
  prepareCurveSwapQuote: vi.fn(),
  prepareBaseCctpBuyQuote: vi.fn(),
  prepareBaseRedeemQuote: vi.fn(),
}));

vi.mock("@/lib/curvePoolQuote", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/curvePoolQuote")>();
  return {...actual, prepareCurveSwapQuote: mocks.prepareCurveSwapQuote};
});
vi.mock("@/lib/baseQuotes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/baseQuotes")>();
  return {
    ...actual,
    prepareBaseCctpBuyQuote: mocks.prepareBaseCctpBuyQuote,
    prepareBaseRedeemQuote: mocks.prepareBaseRedeemQuote,
  };
});

import {GET as getBuyQuote, POST as postBuyQuote, PUT as putBuyQuote} from "./buy/quote/route";
import {GET as getRedeemQuote, POST as postRedeemQuote, DELETE as deleteRedeemQuote} from "./redeem/quote/route";

const DEPLOYMENT_JSON = JSON.stringify({
  adapter: BASE_BRIDGE.ethereumShareAdapter, oft: A2, buyComposer: A3, depositComposer: A4, curvePool: A5, curveAdapter: A6,
  usdcIndex: 0, susdfrIndex: 1, stakeRouteId: BASE_MAINNET_PIN.stakeRouteId,
  ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock, baseStartBlock: BASE_MAINNET_PIN.baseStartBlock,
  codeHashes: {adapter: H1, oft: H2, buyComposer: H3, depositComposer: H4, curvePool: H5, curveAdapter: H6},
});
const REDEEM_JSON = JSON.stringify({composer: A7, composerCodeHash: H7, ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock});

function stubBaseEnv() {
  vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
  vi.stubEnv("NEXT_PUBLIC_BASE_BUY", "true");
  vi.stubEnv("BASE_BUY_ENABLED", "true");
  vi.stubEnv("NEXT_PUBLIC_BASE_REDEEM", "true");
  vi.stubEnv("BASE_REDEEM_ENABLED", "true");
  vi.stubEnv("BASE_CURVE_ENABLED", "true");
  vi.stubEnv("BASE_BUY_DEPLOYMENT_JSON", DEPLOYMENT_JSON);
  vi.stubEnv("BASE_REDEEM_DEPLOYMENT_JSON", REDEEM_JSON);
  vi.stubEnv("BASE_ETHEREUM_RPC_URL", "https://eth.example.invalid/SECRET_ETH_KEY");
  vi.stubEnv("BASE_RPC_URL", "https://base.example.invalid/SECRET_BASE_KEY");
}

function sampleCurveBuy(): CurveSwapQuote {
  const expectedOut = 47_750_000_000_000_000_000n;
  const minOut = curveMinOut(expectedOut, 50n);
  return {
    version: 1, chainId: 8453, direction: "buy", account: ALICE, pool: A5, adapter: A6,
    tokenIn: BASE_BRIDGE.baseUsdc, tokenOut: A2, tokenInDecimals: 6, tokenOutDecimals: 18,
    tokenInSymbol: "USDC", tokenOutSymbol: "sUSDfr", i: 0, j: 1,
    amountIn: 50_000_000n, expectedOut, minOut, slippageBps: 50n,
    oracleRate18: 1_046_955_000_000_000_000n,
    poolInBalance: 1_000_000_000n, poolOutBalance: 955n * 10n ** 18n,
    poolOutLiquidityUsd18: 1_000n * 10n ** 18n, poolFeeBps: 4,
    priceImpactBps: -4, depthUtilizationBps: 500,
    calldata: buildCurveSwapCalldata({pool: A5, i: 0, j: 1, dx: 50_000_000n, minDy: minOut, receiver: ALICE}).data,
    block: {number: 35_000_000n, hash: `0x${"11".repeat(32)}`, timestamp: 1_796_130_000n},
    createdAt: 1_796_130_000_000, expiresAt: 1_796_130_030_000,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  mocks.prepareCurveSwapQuote.mockReset();
  mocks.prepareBaseCctpBuyQuote.mockReset();
  mocks.prepareBaseRedeemQuote.mockReset();
});

describe("Base smart-quote API routes (/api/base/buy/quote & /api/base/redeem/quote)", () => {
  it("enforces default-OFF 503, explicit 405, origin guard 403, and 400 validation", async () => {
    expect((await postBuyQuote(new Request("https://app.example.invalid/api/base/buy/quote", {method: "POST"}))).status).toBe(503);
    expect((await postRedeemQuote(new Request("https://app.example.invalid/api/base/redeem/quote", {method: "POST"}))).status).toBe(503);
    expect(getBuyQuote().status).toBe(405);
    expect(putBuyQuote().status).toBe(405);
    expect(getRedeemQuote().status).toBe(405);
    expect(deleteRedeemQuote().status).toBe(405);

    stubBaseEnv();
    const evilOrigin = await postBuyQuote(new Request("https://app.example.invalid/api/base/buy/quote", {
      method: "POST",
      headers: {"content-type": "application/json", origin: "https://evil.example.invalid"},
      body: JSON.stringify({account: ALICE, amountUsdc: "50000000", slippageBps: "50"}),
    }));
    expect(evilOrigin.status).toBe(403);

    const badBody = await postBuyQuote(new Request("https://app.example.invalid/api/base/buy/quote", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({account: "bad", amountUsdc: "0", slippageBps: "50"}),
    }));
    expect(badBody.status).toBe(400);
  });

  it("ranks Base Curve vs CCTP Buy in parallel, stays resilient on partial failure, and never leaks RPC secrets", async () => {
    stubBaseEnv();
    mocks.prepareCurveSwapQuote.mockResolvedValueOnce(sampleCurveBuy());
    mocks.prepareBaseCctpBuyQuote.mockRejectedValueOnce(
      new Error("upstream failure at https://eth.example.invalid/SECRET_ETH_KEY"),
    );

    const res = await postBuyQuote(new Request("https://app.example.invalid/api/base/buy/quote", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({account: ALICE, amountUsdc: "50000000", slippageBps: "50", finality: "standard"}),
    }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toMatch(/no-store/);
    const text = await res.text();
    expect(text).not.toContain("SECRET_ETH_KEY");
    expect(text).not.toContain("SECRET_BASE_KEY");
    const json = JSON.parse(text);
    expect(json.ok).toBe(true);
    expect(json.ranking.recommended).toBe("curve");
    expect(json.quotes.curve).not.toBeNull();
    expect(json.quotes.stake).toBeNull();
    expect(json.ranking.routes.find((r: {venue: string}) => r.venue === "stake").unavailableReason).toBe(
      "Cross-chain Ethereum market route is currently unavailable.",
    );
  });

  it("ranks Base Curve instant sell above unavailable non-KYC Ethereum 1:1 queue on /api/base/redeem/quote", async () => {
    stubBaseEnv();
    const minOut = curveMinOut(52_300_000n, 50n);
    mocks.prepareCurveSwapQuote.mockResolvedValueOnce({
      ...sampleCurveBuy(),
      direction: "sell",
      tokenIn: A2,
      tokenOut: BASE_BRIDGE.baseUsdc,
      tokenInDecimals: 18,
      tokenOutDecimals: 6,
      tokenInSymbol: "sUSDfr",
      tokenOutSymbol: "USDC",
      i: 1,
      j: 0,
      amountIn: 50n * 10n ** 18n,
      expectedOut: 52_300_000n,
      minOut,
      calldata: buildCurveSwapCalldata({pool: A5, i: 1, j: 0, dx: 50n * 10n ** 18n, minDy: minOut, receiver: ALICE}).data,
    });
    mocks.prepareBaseRedeemQuote.mockRejectedValueOnce(
      new BaseQuoteUnavailable("This wallet is not KYC-verified on Ethereum."),
    );

    const res = await postRedeemQuote(new Request("https://app.example.invalid/api/base/redeem/quote", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({
        account: ALICE,
        amount: (50n * 10n ** 18n).toString(),
        slippageBps: "50",
        maxCctpFeeBps: "0",
        minFinalityThreshold: BASE_REDEEM.cctpStandardThreshold.toString(),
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

  it("returns Curve unavailableReason cleanly when Curve rate adapter is frozen", async () => {
    stubBaseEnv();
    mocks.prepareCurveSwapQuote.mockRejectedValueOnce(
      new CurveQuoteUnavailable("Curve rate feed is paused by guardian."),
    );
    mocks.prepareBaseCctpBuyQuote.mockRejectedValueOnce(new BaseQuoteUnavailable("The Base bridge route is paused."));
    const res = await postBuyQuote(new Request("https://app.example.invalid/api/base/buy/quote", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({account: ALICE, amountUsdc: "50000000", slippageBps: "50"}),
    }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ranking.recommended).toBeNull();
    expect(json.ranking.reason).toContain("paused by guardian");
  });
});
