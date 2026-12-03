import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {encodeAbiParameters, getAddress} from "viem";
import {BASE_BRIDGE, BASE_MAINNET_PIN, buildCurveSwapCalldata, curveMinOut} from "@/lib/baseBridge";
import {bridgeJson} from "@/lib/bscBuyQuote";
import {computeDepthUtilizationBps, computePriceImpactBps, normalizeTo18, rankSmartRoutes, sharesToUsd18, type SmartRouteCandidate} from "@/lib/chainSmartRouter";
import {SmartRouteComparison} from "./SmartRouteComparison";
import {BaseBuyPanel} from "./BaseBuyPanel";
import {BaseRedeemPanel} from "./BaseRedeemPanel";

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
const TX = `0x${"ab".repeat(32)}` as const;

const wallet = vi.hoisted(() => ({
  request: vi.fn(),
  chainId: 8453,
  address: "0x9999999999999999999999999999999999999999" as `0x${string}`,
}));

vi.mock("wagmi", () => ({
  useAccount: () => ({
    address: wallet.address,
    chainId: wallet.chainId,
    isConnected: true,
    connector: {getProvider: async () => ({request: wallet.request})},
  }),
  useSwitchChain: () => ({switchChain: vi.fn(), isPending: false, error: null}),
}));

vi.mock("./useWriteFlow", () => ({
  useWriteFlow: () => ({status: {phase: "idle"}, busy: false, run: vi.fn(), reset: vi.fn(), stopWaiting: vi.fn(), unlockStopped: vi.fn()}),
}));

const BINDINGS = {
  adapter: BASE_BRIDGE.ethereumShareAdapter, oft: A2, buyComposer: A3, depositComposer: A4, curvePool: A5, curveAdapter: A6,
  usdcIndex: 0, susdfrIndex: 1, stakeRouteId: BASE_MAINNET_PIN.stakeRouteId,
  ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock, baseStartBlock: BASE_MAINNET_PIN.baseStartBlock,
  codeHashes: {adapter: H1, oft: H2, buyComposer: H3, depositComposer: H4, curvePool: H5, curveAdapter: H6},
};

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
  vi.stubEnv("NEXT_PUBLIC_BASE_BUY", "true");
  vi.stubEnv("NEXT_PUBLIC_BASE_REDEEM", "true");
  wallet.chainId = 8453;
  wallet.request.mockReset().mockImplementation(async ({method, params}: {method: string; params?: unknown[]}) => {
    const blockHash = `0x${"44".repeat(32)}`;
    if (method === "eth_chainId") return "0x2105";
    if (method === "eth_accounts") return [ALICE];
    if (method === "eth_blockNumber") return "0x100";
    if (method === "eth_getBlockByNumber") {
      return {number: "0x100", hash: blockHash, timestamp: "0x67000000"};
    }
    if (method === "eth_call") {
      // Return large balance/allowance (5000 USDC / 5000 sUSDfr)
      return encodeAbiParameters([{type: "uint256"}], [5_000n * 10n ** 18n]);
    }
    if (method === "eth_sendTransaction") return TX;
    if (method === "eth_getTransactionReceipt") {
      return {transactionHash: TX, blockNumber: "0x100", blockHash, status: "0x1"};
    }
    throw new Error(`Unhandled wallet call ${method} ${JSON.stringify(params)}`);
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("SmartRouteComparison & interactive Base Buy / Base Redeem panels", () => {
  it("renders SmartRouteComparison badges, depth warnings, disabled unavailable venue, and manual selection override", () => {
    const E18 = 10n ** 18n;
    const routes: SmartRouteCandidate[] = [
      {
        venue: "curve", label: "Base Curve Pool (sUSDfr/USDC)", speed: "instant", speedLabel: "Instant · 1 tx on Base",
        available: true, expectedOut: 47_750_000_000_000_000_000n, minOut: 47_500_000_000_000_000_000n,
        outputDecimals: 18, outputSymbol: "sUSDfr", grossOutUsd18: 50n * E18, nativeFeeWei: 0n, nativeSymbol: "ETH",
        feeUsd18: 0n, netOutUsd18: 50n * E18, priceImpactBps: -4, poolLiquidityUsd18: 1_000n * E18, depthUtilizationBps: 3_000,
        warning: "Uses 30.0% of local Curve pool output liquidity.",
      },
      {
        venue: "stake", label: "CCTP V2 → Ethereum Market + Stake", speed: "async", speedLabel: "Cross-chain · ~15-20 min",
        available: true, expectedOut: 47_800_000_000_000_000_000n, minOut: 47_550_000_000_000_000_000n,
        outputDecimals: 18, outputSymbol: "sUSDfr", grossOutUsd18: 50_050_000_000_000_000_000n,
        nativeFeeWei: 1_000_000_000_000_000n, nativeSymbol: "ETH", feeUsd18: 3n * E18, netOutUsd18: 47_050_000_000_000_000_000n,
        priceImpactBps: 0, poolLiquidityUsd18: null, depthUtilizationBps: null,
      },
      {
        venue: "mint", label: "CCTP V2 → 1:1 Primary Mint", speed: "async", speedLabel: "Cross-chain · ~15-20 min",
        available: false, unavailableReason: "This wallet is not allowlisted.", expectedOut: 0n, minOut: 0n,
        outputDecimals: 18, outputSymbol: "sUSDfr", grossOutUsd18: 0n, nativeFeeWei: 0n, nativeSymbol: "ETH",
        feeUsd18: 0n, netOutUsd18: 0n, priceImpactBps: null, poolLiquidityUsd18: null, depthUtilizationBps: null,
      },
    ];
    const ranking = rankSmartRoutes(routes, "buy");
    const onSelect = vi.fn();
    render(<SmartRouteComparison ranking={ranking} selectedVenue="curve" onSelectVenue={onSelect} />);

    expect(screen.getByText("Best route")).toBeInTheDocument();
    expect(screen.getByText(/Uses 30\.0% of local Curve pool/)).toBeInTheDocument();
    expect(screen.getByTestId("smart-route-mint")).toBeDisabled();
    expect(screen.getByTestId("smart-route-curve")).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByTestId("smart-route-stake"));
    expect(onSelect).toHaveBeenCalledWith("stake");
  });

  it("compares routes on BaseBuyPanel and submits a verified instant Curve swap on Base", async () => {
    const now = Date.now();
    const expectedOut = 47_750_000_000_000_000_000n;
    const minOut = curveMinOut(expectedOut, 50n);
    const curveCall = buildCurveSwapCalldata({pool: A5, i: 0, j: 1, dx: 50_000_000n, minDy: minOut, receiver: ALICE});
    const buyOracleRate18 = 1_046_955_000_000_000_000n;
    const buyPoolOutBal = 955n * 10n ** 18n;
    const curveQuote = {
      version: 1, chainId: 8453, direction: "buy", account: ALICE, pool: A5, adapter: A6,
      tokenIn: BASE_BRIDGE.baseUsdc, tokenOut: A2, tokenInDecimals: 6, tokenOutDecimals: 18,
      tokenInSymbol: "USDC", tokenOutSymbol: "sUSDfr", i: 0, j: 1,
      amountIn: 50_000_000n, expectedOut, minOut, slippageBps: 50n,
      oracleRate18: buyOracleRate18,
      poolInBalance: 1_000_000_000n, poolOutBalance: buyPoolOutBal,
      poolOutLiquidityUsd18: sharesToUsd18(buyPoolOutBal, buyOracleRate18), poolFeeBps: 4,
      priceImpactBps: computePriceImpactBps(sharesToUsd18(expectedOut, buyOracleRate18), normalizeTo18(50_000_000n, 6)),
      depthUtilizationBps: computeDepthUtilizationBps(expectedOut, buyPoolOutBal),
      calldata: curveCall.data,
      block: {number: 64_000_000n, hash: `0x${"11".repeat(32)}`, timestamp: BigInt(Math.floor(now / 1000))},
      createdAt: now, expiresAt: now + 30_000,
    };
    const ranking = rankSmartRoutes(
      [
        {
          venue: "curve", label: "Base Curve Pool (sUSDfr/USDC)", speed: "instant", speedLabel: "Instant · 1 tx on Base",
          available: true, expectedOut, minOut, outputDecimals: 18, outputSymbol: "sUSDfr",
          grossOutUsd18: 49_990_000_000_000_000_000n, nativeFeeWei: 0n, nativeSymbol: "ETH", feeUsd18: 0n,
          netOutUsd18: 49_990_000_000_000_000_000n, priceImpactBps: -4, poolLiquidityUsd18: 1_000n * 10n ** 18n, depthUtilizationBps: 500,
        },
        {
          venue: "stake", label: "CCTP V2 → Ethereum Market + Stake", speed: "async", speedLabel: "Cross-chain · ~15-20 min",
          available: false, unavailableReason: "Bridge paused.", expectedOut: 0n, minOut: 0n,
          outputDecimals: 18, outputSymbol: "sUSDfr", grossOutUsd18: 0n, nativeFeeWei: 0n, nativeSymbol: "ETH",
          feeUsd18: 0n, netOutUsd18: 0n, priceImpactBps: null, poolLiquidityUsd18: null, depthUtilizationBps: null,
        },
      ],
      "buy",
    );

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/base/buy") {
        return new Response(JSON.stringify({ok: true, bindings: BINDINGS, primaryMintEnabled: false, curveEnabled: true}), {status: 200});
      }
      if (url === "/api/base/buy/quote") {
        return new Response(bridgeJson({ok: true, ranking, quotes: {curve: curveQuote, stake: null, mint: null}}), {status: 200});
      }
      if (url === "/api/base/rpc") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {id?: unknown; method?: string};
        if (body.method === "eth_chainId") {
          return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id ?? 1, result: "0x2105"}), {status: 200});
        }
        if (body.method === "eth_blockNumber") {
          return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id ?? 1, result: "0x100"}), {status: 200});
        }
        if (body.method === "eth_getBalance") {
          return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id ?? 1, result: "0xde0b6b3a7640000"}), {status: 200});
        }
        if (body.method === "eth_getTransactionReceipt") {
          return new Response(
            JSON.stringify({jsonrpc: "2.0", id: body.id ?? 1, result: {transactionHash: TX, blockNumber: "0x100", blockHash: `0x${"44".repeat(32)}`, status: "0x1"}}),
            {status: 200},
          );
        }
        if (body.method === "eth_getBlockByNumber") {
          return new Response(
            JSON.stringify({jsonrpc: "2.0", id: body.id ?? 1, result: {number: "0x100", hash: `0x${"44".repeat(32)}`, timestamp: "0x67000000"}}),
            {status: 200},
          );
        }
      }
      if (url === "/api/base/read") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {method?: string};
        const blockHash = `0x${"44".repeat(32)}`;
        if (body.method === "eth_chainId") {
          return new Response(JSON.stringify({ok: true, result: "0x2105"}), {status: 200});
        }
        if (body.method === "eth_blockNumber") {
          return new Response(JSON.stringify({ok: true, result: "0x100"}), {status: 200});
        }
        if (body.method === "eth_getBalance") {
          return new Response(JSON.stringify({ok: true, result: "0xde0b6b3a7640000"}), {status: 200});
        }
        if (body.method === "eth_getBlockByNumber") {
          return new Response(
            JSON.stringify({ok: true, result: {number: "0x100", hash: blockHash, timestamp: "0x67000000"}}),
            {status: 200},
          );
        }
        if (body.method === "eth_getTransactionReceipt") {
          return new Response(
            JSON.stringify({ok: true, result: {transactionHash: TX, blockNumber: "0x100", blockHash, status: "0x1"}}),
            {status: 200},
          );
        }
        return new Response(
          JSON.stringify({ok: true, result: encodeAbiParameters([{type: "uint256"}], [5_000n * 10n ** 18n])}),
          {status: 200},
        );
      }
      throw new Error(`Unexpected fetch ${url}`);
    });

    render(<BaseBuyPanel active />);
    const input = await screen.findByLabelText("USDC amount on Base");
    fireEvent.change(input, {target: {value: "50"}});
    fireEvent.click(screen.getByRole("button", {name: "Compare best route"}));

    await screen.findByTestId("smart-route-comparison");
    expect(screen.getByText("Best route")).toBeInTheDocument();

    const swapBtn = screen.getByRole("button", {name: "Swap on Base Curve"});
    expect(swapBtn).toBeEnabled();
    fireEvent.click(swapBtn);

    await waitFor(() => {
      expect(wallet.request).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "eth_sendTransaction",
          params: [expect.objectContaining({to: A5, data: curveCall.data})],
        }),
      );
    });
    await screen.findByText(/Confirmed on Base/);
  });

  it("compares instant Curve sell vs unavailable non-KYC queue on BaseRedeemPanel and executes instant sell", async () => {
    const now = Date.now();
    const expectedOut = 52_300_000n;
    const minOut = curveMinOut(expectedOut, 50n);
    const curveCall = buildCurveSwapCalldata({pool: A5, i: 1, j: 0, dx: 50n * 10n ** 18n, minDy: minOut, receiver: ALICE});
    const sellOracleRate18 = 1_046_955_000_000_000_000n;
    const sellPoolOutBal = 1_000_000_000n;
    const curveQuote = {
      version: 1, chainId: 8453, direction: "sell", account: ALICE, pool: A5, adapter: A6,
      tokenIn: A2, tokenOut: BASE_BRIDGE.baseUsdc, tokenInDecimals: 18, tokenOutDecimals: 6,
      tokenInSymbol: "sUSDfr", tokenOutSymbol: "USDC", i: 1, j: 0,
      amountIn: 50n * 10n ** 18n, expectedOut, minOut, slippageBps: 50n,
      oracleRate18: sellOracleRate18,
      poolInBalance: 955n * 10n ** 18n, poolOutBalance: sellPoolOutBal,
      poolOutLiquidityUsd18: normalizeTo18(sellPoolOutBal, 6), poolFeeBps: 4,
      priceImpactBps: computePriceImpactBps(normalizeTo18(expectedOut, 6), sharesToUsd18(50n * 10n ** 18n, sellOracleRate18)),
      depthUtilizationBps: computeDepthUtilizationBps(expectedOut, sellPoolOutBal),
      calldata: curveCall.data,
      block: {number: 64_000_000n, hash: `0x${"11".repeat(32)}`, timestamp: BigInt(Math.floor(now / 1000))},
      createdAt: now, expiresAt: now + 30_000,
    };
    const ranking = rankSmartRoutes(
      [
        {
          venue: "curve", label: "Base Curve Pool (Instant Sell)", speed: "instant", speedLabel: "Instant · 1 tx on Base · No KYC",
          available: true, expectedOut, minOut, outputDecimals: 6, outputSymbol: "USDC",
          grossOutUsd18: 52_300_000_000_000_000_000n, nativeFeeWei: 0n, nativeSymbol: "ETH", feeUsd18: 0n,
          netOutUsd18: 52_300_000_000_000_000_000n, priceImpactBps: -4, poolLiquidityUsd18: 1_000n * 10n ** 18n, depthUtilizationBps: 523,
        },
        {
          venue: "redeem", label: "Ethereum 1:1 FIFO Queue + CCTP V2", speed: "queue", speedLabel: "Async queue · 1:1 NAV",
          available: false, unavailableReason: "Not KYC-verified on Ethereum.", expectedOut: 0n, minOut: 0n,
          outputDecimals: 6, outputSymbol: "USDC", grossOutUsd18: 0n, nativeFeeWei: 0n, nativeSymbol: "ETH",
          feeUsd18: 0n, netOutUsd18: 0n, priceImpactBps: null, poolLiquidityUsd18: null, depthUtilizationBps: null,
        },
      ],
      "sell",
    );

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/base/redeem") {
        return new Response(
          JSON.stringify({ok: true, bindings: BINDINGS, redeem: {composer: A7}, curve: {pool: A5, adapter: A6, stableIndex: 0, susdfrIndex: 1}}),
          {status: 200},
        );
      }
      if (url === "/api/base/redeem/quote") {
        return new Response(bridgeJson({ok: true, ranking, quotes: {curve: curveQuote, redeem: null}}), {status: 200});
      }
      if (url === "/api/base/rpc") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {id?: unknown; method?: string};
        if (body.method === "eth_chainId") {
          return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id ?? 1, result: "0x2105"}), {status: 200});
        }
        if (body.method === "eth_blockNumber") {
          return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id ?? 1, result: "0x100"}), {status: 200});
        }
        if (body.method === "eth_getBalance") {
          return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id ?? 1, result: "0xde0b6b3a7640000"}), {status: 200});
        }
        if (body.method === "eth_getTransactionReceipt") {
          return new Response(
            JSON.stringify({jsonrpc: "2.0", id: body.id ?? 1, result: {transactionHash: TX, blockNumber: "0x100", blockHash: `0x${"44".repeat(32)}`, status: "0x1"}}),
            {status: 200},
          );
        }
        if (body.method === "eth_getBlockByNumber") {
          return new Response(
            JSON.stringify({jsonrpc: "2.0", id: body.id ?? 1, result: {number: "0x100", hash: `0x${"44".repeat(32)}`, timestamp: "0x67000000"}}),
            {status: 200},
          );
        }
      }
      if (url === "/api/base/read") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {method?: string};
        const blockHash = `0x${"44".repeat(32)}`;
        if (body.method === "eth_chainId") {
          return new Response(JSON.stringify({ok: true, result: "0x2105"}), {status: 200});
        }
        if (body.method === "eth_blockNumber") {
          return new Response(JSON.stringify({ok: true, result: "0x100"}), {status: 200});
        }
        if (body.method === "eth_getBalance") {
          return new Response(JSON.stringify({ok: true, result: "0xde0b6b3a7640000"}), {status: 200});
        }
        if (body.method === "eth_getBlockByNumber") {
          return new Response(
            JSON.stringify({ok: true, result: {number: "0x100", hash: blockHash, timestamp: "0x67000000"}}),
            {status: 200},
          );
        }
        if (body.method === "eth_getTransactionReceipt") {
          return new Response(
            JSON.stringify({ok: true, result: {transactionHash: TX, blockNumber: "0x100", blockHash, status: "0x1"}}),
            {status: 200},
          );
        }
        return new Response(
          JSON.stringify({ok: true, result: encodeAbiParameters([{type: "uint256"}], [5_000n * 10n ** 18n])}),
          {status: 200},
        );
      }
      throw new Error(`Unexpected fetch ${url}`);
    });

    render(<BaseRedeemPanel active />);
    const input = await screen.findByLabelText("sUSDfr to exit on Base");
    fireEvent.change(input, {target: {value: "50"}});
    fireEvent.click(screen.getByRole("button", {name: "Compare best route"}));

    await screen.findByTestId("smart-route-comparison");
    const sellBtn = screen.getByRole("button", {name: "Sell on Base Curve"});
    expect(sellBtn).toBeEnabled();
    fireEvent.click(sellBtn);

    await waitFor(() => {
      expect(wallet.request).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "eth_sendTransaction",
          params: [expect.objectContaining({to: A5, data: curveCall.data})],
        }),
      );
    });
    await screen.findByText(/Confirmed on Base/);
  });
});
