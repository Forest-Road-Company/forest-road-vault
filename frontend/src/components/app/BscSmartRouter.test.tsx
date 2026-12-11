import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
import {cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {encodeAbiParameters} from "viem";
import {buildCurveSwapCalldata, curveMinOut} from "@/lib/baseBridge";
import {BSC_ASSETS} from "@/lib/bscBridge";
import {bridgeJson, prepareBscBuy} from "@/lib/bscBuyQuote";
import {BSC_CURVE_MAINNET} from "@/lib/bscCurvePool";
import {computeDepthUtilizationBps, computePriceImpactBps, rankSmartRoutes, sharesToUsd18} from "@/lib/chainSmartRouter";
import {ALICE, FixtureReader, NOW, fixtureBindings} from "@/test/fixtures/bscBridge";
import {COMPOSER} from "@/test/fixtures/bscRedeem";

const h = vi.hoisted(() => ({
  run: vi.fn(),
  send: vi.fn(),
  simulate: vi.fn(),
  requests: [] as {path: string; body: unknown}[],
  allowance: 1_000n * 10n ** 18n,
}));

vi.mock("wagmi", () => ({
  useAccount: () => ({
    address: ALICE,
    chainId: 56,
    connector: {getProvider: async () => ({request: vi.fn()})},
  }),
}));

vi.mock("./useBscWriteFlow", () => ({
  useBscWriteFlow: () => ({status: {phase: "idle"}, busy: false, run: h.run, reset: vi.fn(), stopWaiting: vi.fn()}),
  BscStatusLine: () => null,
}));

vi.mock("./BscRedeemRequest", () => ({
  BscRedeemRequest: () => null,
  RedeemRecordBoundary: ({children}: {children: unknown}) => children,
}));

vi.mock("@/lib/bscBuyClient", () => ({
  bridgeRequest: vi.fn(),
  readBscTokenBalance: vi.fn().mockResolvedValue(1_000n * 10n ** 18n),
  bscReadClient: () => ({readContract: async () => h.allowance, getBalance: async () => 10n ** 18n}),
  bscWalletPort: () => ({
    nonce: vi.fn().mockResolvedValue(7n),
    assertAccountAndChain: vi.fn().mockResolvedValue(undefined),
    assertAligned: vi.fn().mockResolvedValue(undefined),
    tokenBalance: vi.fn().mockResolvedValue(1_000n * 10n ** 18n),
    nativeBalance: vi.fn().mockResolvedValue(10n ** 18n),
    allowance: vi.fn().mockResolvedValue(1_000n * 10n ** 18n),
    simulate: h.simulate,
    send: (_to: unknown, _data: unknown, _value: unknown, before: () => void) => {
      before();
      return h.send();
    },
    waitApproval: vi.fn().mockResolvedValue(true),
  }),
  bscNonceReader: () => ({nonce: vi.fn().mockResolvedValue(7n)}),
  switchToBsc: vi.fn(),
  verifyApprovalHash: vi.fn(),
  verifySourceHash: vi.fn(),
}));

import {bridgeRequest} from "@/lib/bscBuyClient";
import {BscBuyPanel} from "./BscBuyPanel";
import {BscRedeemPanel} from "./BscRedeemPanel";

const PUBLIC_CURVE = {
  pool: BSC_CURVE_MAINNET.pool,
  adapter: BSC_CURVE_MAINNET.adapter,
  stableAsset: "USDT" as const,
  stableToken: BSC_ASSETS.USDT.token,
  stableIndex: 0 as const,
  susdfrIndex: 1 as const,
};

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  h.run.mockReset().mockImplementation(async (p: {assertBeforeWallet?: () => void; onSuccess?: () => void}) => {
    p.assertBeforeWallet?.();
    p.onSuccess?.();
  });
  h.send.mockReset().mockResolvedValue(`0x${"cc".repeat(32)}`);
  h.simulate.mockReset().mockResolvedValue(undefined);
  h.requests = [];
  h.allowance = 1_000n * 10n ** 18n;
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {request: vi.fn(async (_name: unknown, _opts: unknown, fn: (lock: unknown) => unknown) => fn({name: "lock"}))},
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("BSC Smart Router UI integration (BscBuyPanel & BscRedeemPanel with Native BSC Curve Pool)", () => {
  it("routes small USDT buy on BscBuyPanel to Native BSC Curve Pool, allows manual switch to Stargate, and executes Curve swap", async () => {
    const bindings = fixtureBindings();
    const amount = 50n * 10n ** 18n;
    const curveOut = 47_720_000_000_000_000_000n;
    const curveMin = curveMinOut(curveOut, 50n);
    const curveCall = buildCurveSwapCalldata({
      pool: BSC_CURVE_MAINNET.pool,
      i: 0,
      j: 1,
      dx: amount,
      minDy: curveMin,
      receiver: ALICE,
    });
    const oracleRate18 = 1_046_955_000_000_000_000n;
    const poolOutBalance = 955n * 10n ** 18n;
    const curveQuote = {
      version: 1, chainId: 56, direction: "buy", account: ALICE,
      pool: BSC_CURVE_MAINNET.pool, adapter: BSC_CURVE_MAINNET.adapter,
      tokenIn: BSC_ASSETS.USDT.token, tokenOut: bindings.oft,
      tokenInDecimals: 18, tokenOutDecimals: 18, tokenInSymbol: "USDT", tokenOutSymbol: "sUSDfr",
      i: 0, j: 1, amountIn: amount, expectedOut: curveOut, minOut: curveMin, slippageBps: 50n,
      oracleRate18,
      poolInBalance: 1_000n * 10n ** 18n, poolOutBalance,
      poolOutLiquidityUsd18: sharesToUsd18(poolOutBalance, oracleRate18), poolFeeBps: 4,
      priceImpactBps: computePriceImpactBps(sharesToUsd18(curveOut, oracleRate18), amount),
      depthUtilizationBps: computeDepthUtilizationBps(curveOut, poolOutBalance),
      calldata: curveCall.data,
      block: {number: 136_803_600n, hash: `0x${"44".repeat(32)}`, timestamp: BigInt(Math.floor(NOW / 1000))},
      createdAt: NOW, expiresAt: NOW + 30_000,
    };
    const bscFixture = new FixtureReader(56, bindings);
    bscFixture.set(BSC_ASSETS.USDT.pool, "quoteSend", {nativeFee: 5n * 10n ** 15n, lzTokenFee: 0n});
    const directQuote = await prepareBscBuy(
      bindings,
      {account: ALICE, asset: "USDT", route: "direct", amount, slippageBps: 50n},
      new FixtureReader(1, bindings),
      bscFixture,
      () => NOW,
    );
    const ranking = rankSmartRoutes(
      [
        {
          venue: "curve", label: "BSC Curve Pool (sUSDfr/USDT)", speed: "instant", speedLabel: "Instant · 1 tx on BNB Chain",
          available: true, expectedOut: curveOut, minOut: curveMin, outputDecimals: 18, outputSymbol: "sUSDfr",
          grossOutUsd18: 49_960_000_000_000_000_000n, nativeFeeWei: 0n, nativeSymbol: "BNB", feeUsd18: 0n,
          netOutUsd18: 49_960_000_000_000_000_000n, priceImpactBps: -4, poolLiquidityUsd18: 1_000n * 10n ** 18n, depthUtilizationBps: 500,
        },
        {
          venue: "direct", label: "Stargate → ETH Market (Direct sUSDfr)", speed: "async", speedLabel: "Cross-chain · ~2-5 min",
          available: true, expectedOut: directQuote.expectedBscShares, minOut: directQuote.minimumBscShares,
          outputDecimals: 18, outputSymbol: "sUSDfr", grossOutUsd18: 50_000_000_000_000_000_000n,
          nativeFeeWei: directQuote.nativeFee, nativeSymbol: "BNB", feeUsd18: 3n * 10n ** 18n,
          netOutUsd18: 47_000_000_000_000_000_000n, priceImpactBps: 0, poolLiquidityUsd18: null, depthUtilizationBps: null,
        },
      ],
      "buy",
    );

    vi.mocked(bridgeRequest).mockImplementation(async (path, body) => {
      h.requests.push({path, body});
      if (path === "/api/bsc/buy" && !body) return {ok: true, bindings, curve: PUBLIC_CURVE};
      if (path === "/api/bsc/buy/smart-quote") {
        return JSON.parse(bridgeJson({ok: true, ranking, quotes: {curve: curveQuote, direct: directQuote, stake: null}}));
      }
      if (path === "/api/bsc/buy/read") {
        // Allowance check via proxy read client returns sufficient allowance
        return {result: encodeAbiParameters([{type: "uint256"}], [1_000n * 10n ** 18n])};
      }
      throw new Error(`Unexpected path ${path}`);
    });

    render(<BscBuyPanel active />);
    // H-2: Auto-selects USDT (matching live BSC Curve pool) and defaults slippage to 0.5% (50 bps).
    await waitFor(() => expect(screen.getByLabelText("Purchase route")).toHaveValue("auto"));
    await waitFor(() => expect(screen.getByLabelText("You pay")).toHaveValue("USDT"));
    expect(screen.getByLabelText("Slippage limit")).toHaveValue("50");
    fireEvent.change(screen.getByLabelText("Amount on BNB Chain"), {target: {value: "50"}});
    fireEvent.click(screen.getByRole("button", {name: "Get quote"}));

    await screen.findByTestId("smart-route-comparison");
    expect(screen.getByRole("button", {name: "Swap on BSC Curve"})).toBeEnabled();

    // M-3 / R1-MED-2: Clicking a venue card under Auto selects it without locking the dropdown,
    // and Refresh quote preserves the manual card selection while inputs stay unchanged.
    fireEvent.click(screen.getByTestId("smart-route-direct"));
    expect(screen.getByLabelText("Purchase route")).toHaveValue("auto");
    expect(screen.getByText("Message fee you pay")).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Buy on BNB Chain"})).toBeEnabled();
    fireEvent.click(screen.getByRole("button", {name: "Refresh quote"}));
    await screen.findByTestId("smart-route-comparison");
    expect(screen.getByLabelText("Purchase route")).toHaveValue("auto");
    expect(screen.getByRole("button", {name: "Buy on BNB Chain"})).toBeEnabled();

    // Switch back to Curve and execute instant swap
    fireEvent.click(screen.getByTestId("smart-route-curve"));
    fireEvent.click(screen.getByRole("button", {name: "Swap on BSC Curve"}));
    await waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    expect(h.run.mock.calls[0]![0].call).toEqual({to: BSC_CURVE_MAINNET.pool, data: curveCall.data, value: 0n});
  });

  it("shows explicit unavailableReason when user selects an unavailable non-Curve route (M-2)", async () => {
    const bindings = fixtureBindings();
    const ranking = rankSmartRoutes(
      [
        {
          venue: "curve", label: "BSC Curve Pool (sUSDfr/USDT)", speed: "instant", speedLabel: "Instant",
          available: true, expectedOut: 47n * 10n ** 18n, minOut: 46n * 10n ** 18n, outputDecimals: 18, outputSymbol: "sUSDfr",
          grossOutUsd18: 50n * 10n ** 18n, nativeFeeWei: 0n, nativeSymbol: "BNB", feeUsd18: 0n,
          netOutUsd18: 50n * 10n ** 18n, priceImpactBps: -4, poolLiquidityUsd18: 1_000n * 10n ** 18n, depthUtilizationBps: 500,
        },
        {
          venue: "direct", label: "Stargate Direct", speed: "async", speedLabel: "Cross-chain",
          available: false, unavailableReason: "Direct Ethereum sUSDfr/USDC pool liquidity is too thin for this amount.",
          expectedOut: 0n, minOut: 0n, outputDecimals: 18, outputSymbol: "sUSDfr", grossOutUsd18: 0n,
          nativeFeeWei: 0n, nativeSymbol: "BNB", feeUsd18: 0n, netOutUsd18: 0n,
          priceImpactBps: null, poolLiquidityUsd18: null, depthUtilizationBps: null,
        },
      ],
      "buy",
    );
    vi.mocked(bridgeRequest).mockImplementation(async (path, body) => {
      if (path === "/api/bsc/buy" && !body) return {ok: true, bindings, curve: PUBLIC_CURVE};
      if (path === "/api/bsc/buy/smart-quote") {
        return JSON.parse(bridgeJson({ok: true, ranking, quotes: {curve: null, direct: null, stake: null}}));
      }
      throw new Error(`Unexpected path ${path}`);
    });
    render(<BscBuyPanel active />);
    await waitFor(() => expect(screen.getByLabelText("Purchase route")).toHaveValue("auto"));
    fireEvent.change(screen.getByLabelText("Purchase route"), {target: {value: "direct"}});
    fireEvent.change(screen.getByLabelText("Amount on BNB Chain"), {target: {value: "50"}});
    fireEvent.click(screen.getByRole("button", {name: "Get quote"}));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Direct Ethereum sUSDfr\/USDC pool liquidity is too thin/);
  });

  it("routes instant non-KYC sell on BscRedeemPanel through Native BSC Curve Pool without requiring Ethereum queue terms", async () => {
    const bindings = fixtureBindings();
    const amount = 50n * 10n ** 18n;
    const curveOut = 52_310_000_000_000_000_000n;
    const curveMin = curveMinOut(curveOut, 50n);
    const curveCall = buildCurveSwapCalldata({
      pool: BSC_CURVE_MAINNET.pool,
      i: 1,
      j: 0,
      dx: amount,
      minDy: curveMin,
      receiver: ALICE,
    });
    const sellOracleRate18 = 1_046_955_000_000_000_000n;
    const sellPoolOutBalance = 1_000n * 10n ** 18n;
    const curveQuote = {
      version: 1, chainId: 56, direction: "sell", account: ALICE,
      pool: BSC_CURVE_MAINNET.pool, adapter: BSC_CURVE_MAINNET.adapter,
      tokenIn: bindings.oft, tokenOut: BSC_ASSETS.USDT.token,
      tokenInDecimals: 18, tokenOutDecimals: 18, tokenInSymbol: "sUSDfr", tokenOutSymbol: "USDT",
      i: 1, j: 0, amountIn: amount, expectedOut: curveOut, minOut: curveMin, slippageBps: 50n,
      oracleRate18: sellOracleRate18,
      poolInBalance: 955n * 10n ** 18n, poolOutBalance: sellPoolOutBalance,
      poolOutLiquidityUsd18: sellPoolOutBalance, poolFeeBps: 4,
      priceImpactBps: computePriceImpactBps(curveOut, sharesToUsd18(amount, sellOracleRate18)),
      depthUtilizationBps: computeDepthUtilizationBps(curveOut, sellPoolOutBalance),
      calldata: curveCall.data,
      block: {number: 136_803_600n, hash: `0x${"44".repeat(32)}`, timestamp: BigInt(Math.floor(NOW / 1000))},
      createdAt: NOW, expiresAt: NOW + 30_000,
    };
    const ranking = rankSmartRoutes(
      [
        {
          venue: "curve", label: "BSC Curve Pool (Instant USDT Sell)", speed: "instant", speedLabel: "Instant · 1 tx on BNB Chain · No KYC",
          available: true, expectedOut: curveOut, minOut: curveMin, outputDecimals: 18, outputSymbol: "USDT",
          grossOutUsd18: curveOut, nativeFeeWei: 0n, nativeSymbol: "BNB", feeUsd18: 0n,
          netOutUsd18: curveOut, priceImpactBps: -4, poolLiquidityUsd18: 1_000n * 10n ** 18n, depthUtilizationBps: 523,
        },
        {
          venue: "redeem", label: "Ethereum 1:1 FIFO Queue + Stargate", speed: "queue", speedLabel: "Async queue · 1:1 NAV",
          available: false, unavailableReason: "Not KYC-verified on Ethereum.", expectedOut: 0n, minOut: 0n,
          outputDecimals: 18, outputSymbol: "USDT", grossOutUsd18: 0n, nativeFeeWei: 0n, nativeSymbol: "BNB",
          feeUsd18: 0n, netOutUsd18: 0n, priceImpactBps: null, poolLiquidityUsd18: null, depthUtilizationBps: null,
        },
      ],
      "sell",
    );

    vi.mocked(bridgeRequest).mockImplementation(async (path, body) => {
      if (path === "/api/bsc/redeem" && !body) return {ok: true, composer: COMPOSER, oft: bindings.oft, curve: PUBLIC_CURVE};
      if (path === "/api/bsc/redeem/smart-quote") {
        return JSON.parse(bridgeJson({ok: true, ranking, quotes: {curve: curveQuote, redeem: null}}));
      }
      throw new Error(`Unexpected path ${path}`);
    });

    const qc = new QueryClient({defaultOptions: {queries: {retry: false}}});
    render(
      <QueryClientProvider client={qc}>
        <BscRedeemPanel active />
      </QueryClientProvider>,
    );
    await screen.findByLabelText("Curve instant swap slippage");
    fireEvent.change(screen.getByLabelText("sUSDfr to redeem on BNB Chain"), {target: {value: "50"}});
    fireEvent.click(screen.getByRole("button", {name: "Get quote"}));

    await screen.findByTestId("smart-route-comparison");
    const sellBtn = screen.getByRole("button", {name: "Sell on BSC Curve"});
    expect(sellBtn).toBeEnabled();
    fireEvent.click(sellBtn);

    await waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    expect(h.run.mock.calls[0]![0].call).toEqual({to: BSC_CURVE_MAINNET.pool, data: curveCall.data, value: 0n});
  });
});
