import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import type {Address} from "viem";
import {BASE_BRIDGE} from "@/lib/baseBridge";
import type {BaseCctpBuyQuote} from "@/lib/baseQuotes";
import type {CurveSwapQuote} from "@/lib/curvePoolQuote";

const ACCOUNT = "0x1111111111111111111111111111111111111111" as Address;
const A2 = "0x3333333333333333333333333333333333333333" as Address;
const A3 = "0x4444444444444444444444444444444444444444" as Address;
const A4 = "0x5555555555555555555555555555555555555555" as Address;
const A5 = "0x6666666666666666666666666666666666666666" as Address;
const A6 = "0x7777777777777777777777777777777777777777" as Address;
const A8 = "0x9999999999999999999999999999999999999999" as Address;

const mocks = vi.hoisted(() => ({
  prepareCurveSwapQuote: vi.fn(),
  prepareBaseCctpBuyQuote: vi.fn(),
  prepareBaseRedeemQuote: vi.fn(),
}));

vi.mock("@/lib/curvePoolQuote", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/curvePoolQuote")>();
  return {
    ...actual,
    prepareCurveSwapQuote: mocks.prepareCurveSwapQuote,
  };
});

vi.mock("@/lib/baseQuotes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/baseQuotes")>();
  return {
    ...actual,
    prepareBaseCctpBuyQuote: mocks.prepareBaseCctpBuyQuote,
    prepareBaseRedeemQuote: mocks.prepareBaseRedeemQuote,
  };
});

import {POST as postBaseBuyQuote} from "./buy/quote/route";
import {POST as postBaseRedeemQuote} from "./redeem/quote/route";

const H1 = `0x${"11".repeat(32)}`;
const H2 = `0x${"22".repeat(32)}`;
const H3 = `0x${"33".repeat(32)}`;
const H4 = `0x${"44".repeat(32)}`;
const H5 = `0x${"55".repeat(32)}`;
const H6 = `0x${"66".repeat(32)}`;
const H7 = `0x${"77".repeat(32)}`;

const BUY_BINDINGS_JSON = JSON.stringify({
  adapter: BASE_BRIDGE.ethereumShareAdapter,
  oft: A2,
  curvePool: A3,
  curveAdapter: A4,
  depositComposer: A5,
  buyComposer: A6,
  usdcIndex: 1,
  susdfrIndex: 0,
  stakeRouteId: "1",
  baseStartBlock: "20000000",
  ethereumStartBlock: "20000000",
  codeHashes: {
    adapter: H1,
    oft: H2,
    buyComposer: H3,
    depositComposer: H4,
    curvePool: H5,
    curveAdapter: H6,
  },
});

const REDEEM_BINDINGS_JSON = JSON.stringify({
  composer: A8,
  composerCodeHash: H7,
  ethereumStartBlock: "20000000",
});

function postReq(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://forestroadvault.com",
      host: "forestroadvault.com",
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  mocks.prepareCurveSwapQuote.mockReset();
  mocks.prepareBaseCctpBuyQuote.mockReset();
  mocks.prepareBaseRedeemQuote.mockReset();
  vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
  vi.stubEnv("NEXT_PUBLIC_BASE_BUY", "true");
  vi.stubEnv("BASE_BUY_ENABLED", "true");
  vi.stubEnv("NEXT_PUBLIC_BASE_REDEEM", "true");
  vi.stubEnv("BASE_REDEEM_ENABLED", "true");
  vi.stubEnv("BASE_CURVE_ENABLED", "true");
  vi.stubEnv("BASE_BUY_DEPLOYMENT_JSON", BUY_BINDINGS_JSON);
  vi.stubEnv("BASE_REDEEM_DEPLOYMENT_JSON", REDEEM_BINDINGS_JSON);
  vi.stubEnv("BASE_RPC_URL", "https://base-quote-reg.invalid");
  vi.stubEnv("BASE_ETHEREUM_RPC_URL", "https://eth-quote-reg.invalid");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Round 1 Base quote route regressions", () => {
  it("does not double-deduct CCTP maxFeeUsdc from netOutUsd18 on POST /api/base/buy/quote (H-01)", async () => {
    const curveQuote: CurveSwapQuote = {
      version: 1,
      chainId: 8453,
      direction: "buy",
      account: ACCOUNT,
      pool: A3,
      adapter: A4,
      tokenIn: BASE_BRIDGE.baseUsdc,
      tokenOut: A2,
      tokenInDecimals: 6,
      tokenOutDecimals: 18,
      tokenInSymbol: "USDC",
      tokenOutSymbol: "sUSDfr",
      i: 1,
      j: 0,
      amountIn: 10_000_000_000n,
      expectedOut: 9_900n * 10n ** 18n,
      minOut: 9_850n * 10n ** 18n,
      slippageBps: 50n,
      oracleRate18: 10n ** 18n,
      poolInBalance: 100_000_000_000n,
      poolOutBalance: 100_000n * 10n ** 18n,
      poolOutLiquidityUsd18: 100_000n * 10n ** 18n,
      poolFeeBps: 4,
      priceImpactBps: 100,
      depthUtilizationBps: 990,
      calldata: "0x1234",
      block: {number: 25_000_000n, hash: `0x${"11".repeat(32)}`, timestamp: 1_795_000_000n},
      createdAt: 1_795_000_000_000,
      expiresAt: 1_795_000_060_000,
    };
    const cctpQuote: BaseCctpBuyQuote = {
      version: 1,
      binding: `0x${"aa".repeat(32)}`,
      account: ACCOUNT,
      route: "stake",
      routeId: 1n,
      composer: A6,
      amountUsdc: 10_000_000_000n,
      maxFeeUsdc: 5_000_000n, // $5 CCTP fee ALREADY deducted before computing expectedBaseShares18
      netUsdc: 9_995_000_000n,
      minFinalityThreshold: 1000,
      slippageBps: 50n,
      deadline: 2_000_000_000n,
      expectedShares24: 9_995n * 10n ** 24n,
      minimumShares24: 9_945n * 10n ** 24n,
      expectedBaseShares18: 9_995n * 10n ** 18n, // $9,995 net of $5 maxFeeUsdc
      minimumBaseShares18: 9_945n * 10n ** 18n,
      sharePriceUsd18: 10n ** 18n,
      returnNativeFeeWei: 0n, // zero ETH return fee makes double-deduction unmistakable
      hookData: "0x1234",
      burnTo: BASE_BRIDGE.tokenMessengerV2,
      burnCalldata: "0x5678",
      ethereumBlock: {number: 26_000_000n, hash: `0x${"22".repeat(32)}`, timestamp: 1_795_000_000n},
      baseBlock: {number: 25_000_000n, hash: `0x${"11".repeat(32)}`, timestamp: 1_795_000_000n},
      createdAt: 1_795_000_000_000,
      expiresAt: 1_795_000_060_000,
    };
    mocks.prepareCurveSwapQuote.mockResolvedValueOnce(curveQuote);
    mocks.prepareBaseCctpBuyQuote.mockResolvedValueOnce(cctpQuote);

    const res = await postBaseBuyQuote(
      postReq("https://forestroadvault.com/api/base/buy/quote", {
        account: ACCOUNT,
        amountUsdc: "10000000000",
        slippageBps: "50",
        finality: "fast",
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      ranking: {routes: Array<{venue: string; grossOutUsd18: string; feeUsd18: string; netOutUsd18: string}>};
    };
    expect(body.ok).toBe(true);
    const stake = body.ranking.routes.find((r) => r.venue === "stake");
    expect(stake).toBeDefined();
    expect(stake?.grossOutUsd18).toBe((9_995n * 10n ** 18n).toString());
    expect(stake?.feeUsd18).toBe((5n * 10n ** 18n).toString());
    // Must remain $9,995 (not $9,990 from subtracting maxFeeUsdc a second time)
    expect(stake?.netOutUsd18).toBe((9_995n * 10n ** 18n).toString());
  });

  it("still quotes Base Curve instant sell when 1:1 queue parameters fail validation on POST /api/base/redeem/quote (M-01)", async () => {
    const curveSellQuote: CurveSwapQuote = {
      version: 1,
      chainId: 8453,
      direction: "sell",
      account: ACCOUNT,
      pool: A3,
      adapter: A4,
      tokenIn: A2,
      tokenOut: BASE_BRIDGE.baseUsdc,
      tokenInDecimals: 18,
      tokenOutDecimals: 6,
      tokenInSymbol: "sUSDfr",
      tokenOutSymbol: "USDC",
      i: 0,
      j: 1,
      amountIn: 500n * 10n ** 18n,
      expectedOut: 499_500_000n,
      minOut: 497_000_000n,
      slippageBps: 50n,
      oracleRate18: 10n ** 18n,
      poolInBalance: 50_000n * 10n ** 18n,
      poolOutBalance: 50_000_000_000n,
      poolOutLiquidityUsd18: 50_000n * 10n ** 18n,
      poolFeeBps: 4,
      priceImpactBps: 10,
      depthUtilizationBps: 100,
      calldata: "0x1234",
      block: {number: 25_000_000n, hash: `0x${"33".repeat(32)}`, timestamp: 1_795_000_000n},
      createdAt: 1_795_000_000_000,
      expiresAt: 1_795_000_060_000,
    };
    mocks.prepareCurveSwapQuote.mockResolvedValueOnce(curveSellQuote);

    // minUsdcPerUsdfr > 1e18 fails parseBaseRedeemInput (1:1 queue only) while Curve sell must still succeed
    const res = await postBaseRedeemQuote(
      postReq("https://forestroadvault.com/api/base/redeem/quote", {
        account: ACCOUNT,
        amount: (500n * 10n ** 18n).toString(),
        slippageBps: "50",
        minUsdcPerUsdfr: (2n * 10n ** 18n).toString(),
        finality: "fast",
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      ranking: {recommended: string | null; routes: Array<{venue: string; available: boolean; expectedOut: string}>};
    };
    expect(body.ok).toBe(true);
    expect(body.ranking.recommended).toBe("curve");
    const curve = body.ranking.routes.find((r) => r.venue === "curve");
    const redeem = body.ranking.routes.find((r) => r.venue === "redeem");
    expect(curve).toMatchObject({available: true, expectedOut: "499500000"});
    expect(redeem).toMatchObject({available: false});
    expect(mocks.prepareBaseRedeemQuote).not.toHaveBeenCalled();
  });
});
