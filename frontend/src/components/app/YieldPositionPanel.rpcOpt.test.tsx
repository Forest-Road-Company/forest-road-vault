import {cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {zeroAddress, type Address} from "viem";
import {CONTRACTS} from "@/config/contracts";
import {EXPECTED_CHAIN} from "@/lib/chain";
import {YieldPositionPanel, walletHistoryStorageKey} from "@/components/app/YieldPositionPanel";

const ALICE = "0x9999999999999999999999999999999999999999" as Address;

const harness = vi.hoisted(() => ({
  owner: "0x9999999999999999999999999999999999999999" as Address | undefined,
  tip: 5_000n,
  balance: 10n * 10n ** 24n,
  projectedSeniorIncome: 20n * 10n ** 18n as bigint | null,
  bookCapped: false,
  bookHasError: false,
  includeHistoryTimestamps: true,
  read: vi.fn(),
  client: {
    getBlockNumber: vi.fn(),
    getBlock: vi.fn(),
    getContractEvents: vi.fn(),
  },
}));

vi.mock("wagmi", () => ({
  useAccount: () => ({address: harness.owner, chainId: 1}),
  usePublicClient: () => harness.client,
  useBlockNumber: () => ({data: harness.tip}),
  useReadContracts: harness.read,
}));

vi.mock("@/config/contracts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/config/contracts")>();
  return {
    ...actual,
    PROTOCOL_DEPLOYMENT_BLOCK: 1_000n,
    SUPPORTS_VAULT_FEE_ACCOUNTING: true,
  };
});

vi.mock("@/components/app/useBookEconomics", () => ({
  useBookEconomics: () => ({
    projectedSeniorIncome: harness.projectedSeniorIncome,
    protocolFeeBps: 500n,
    capped: harness.bookCapped,
    hasError: harness.bookHasError,
  }),
}));
vi.mock("@/components/app/BscPositionPanel", () => ({BscPositionPanel: () => null}));
vi.mock("@/components/app/BasePositionPanel", () => ({BasePositionPanel: () => null}));

beforeEach(() => {
  window.localStorage.clear();
  harness.owner = ALICE;
  harness.tip = 5_000n;
  harness.balance = 10n * 10n ** 24n;
  harness.projectedSeniorIncome = 20n * 10n ** 18n;
  harness.bookCapped = false;
  harness.bookHasError = false;
  harness.includeHistoryTimestamps = true;
  harness.client.getBlockNumber.mockReset().mockImplementation(async () => harness.tip);
  harness.client.getBlock.mockReset().mockImplementation(async ({blockNumber}: {blockNumber?: bigint}) => ({
    number: blockNumber ?? harness.tip,
    timestamp: 1_795_000_000n + ((blockNumber ?? harness.tip) - 1_000n) * 12n,
  }));
  harness.client.getContractEvents.mockReset().mockImplementation(async ({eventName, args, fromBlock, toBlock}: {
    eventName: string;
    args?: {owner?: Address; to?: Address; from?: Address};
    fromBlock: bigint;
    toBlock: bigint;
  }) => {
    const owner = args?.owner ?? args?.to ?? ALICE;
    const txHash = `0x${"22".repeat(32)}` as const;
    if (1_500n < fromBlock || 1_500n > toBlock) return [];
    if (eventName === "Deposit") {
      return [{blockNumber: 1_500n, logIndex: 0, transactionHash: txHash, args: {sender: owner, assets: 8n * 10n ** 18n, shares: 10n * 10n ** 24n}}];
    }
    if (eventName === "Transfer" && args?.to) {
      return [{blockNumber: 1_500n, logIndex: 1, transactionHash: txHash, args: {from: zeroAddress, to: owner, value: 10n * 10n ** 24n}}];
    }
    return [];
  });
  harness.read.mockReset().mockImplementation(({contracts, query}: {contracts: readonly {functionName: string}[]; query?: {enabled?: boolean}}) => {
    if (query?.enabled === false) return {data: undefined};
    const values: Record<string, bigint | number> = {
      totalAssets: 100n * 10n ** 18n,
      totalSupply: 100n * 10n ** 24n,
      unvestedYield: 0n,
      yieldVestingPeriod: 0n,
      balanceOf: harness.balance,
      previewRedeem: harness.balance === 0n ? 0n : 10n * 10n ** 18n,
      performanceFeeBps: 1000,
      managementFeeBps: 100,
      maxManagementFeeBps: 200,
      maxPerformanceFeeBps: 3000,
    };
    return {data: contracts.map((c) => ({result: values[c.functionName]}))};
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input).startsWith("/api/transparency/history")) {
      return new Response(
        JSON.stringify({
          ok: true,
          asOfBlock: (harness.tip ?? 5_000n).toString(),
          ...(harness.includeHistoryTimestamps
            ? {asOfTimestamp: "1795864000", deploymentTimestamp: "1795000000"}
            : {}),
          revenue: {originationFees: "0", interestFees: "0", performanceFees: "0", managementFees: "0"},
          seniorIncome: (2n * 10n ** 18n).toString(),
          credit: {fundedPrincipal: "0", netLoss: "0", rateBps: null, byClass: []},
        }),
        {status: 200, headers: {"content-type": "application/json"}},
      );
    }
    return new Response("Not found", {status: 404});
  });
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("YieldPositionPanel RPC optimizations", () => {
  it("persists cursor + events in localStorage and resumes from max(deploy, cursor - 64n) on reload", async () => {
    const first = render(<YieldPositionPanel />);
    await screen.findByText(/^\+2(?:\.0+)? USDfr$/);
    const firstFromBlocks = harness.client.getContractEvents.mock.calls.map(([req]) => req.fromBlock as bigint);
    expect(firstFromBlocks).toEqual([1_000n, 1_000n, 1_000n]);
    const storageKey = walletHistoryStorageKey(EXPECTED_CHAIN.id, CONTRACTS.sUSDfr!, ALICE);
    expect(window.localStorage.getItem(storageKey)).toContain('"cursor":"5000"');
    first.unmount();

    // Reload at block 5_050: must resume from 5_000 - 64 = 4_936 instead of rescanning from 1_000,
    // while preserving the cached block-1500 deposit basis (+2 USDfr gain)!
    harness.client.getContractEvents.mockClear();
    harness.tip = 5_050n;
    render(<YieldPositionPanel />);
    await screen.findByText(/^\+2(?:\.0+)? USDfr$/);
    const reloadFromBlocks = harness.client.getContractEvents.mock.calls.map(([req]) => req.fromBlock as bigint);
    expect(reloadFromBlocks).toEqual([4_936n, 4_936n, 4_936n]);
  });

  it("handles corrupt localStorage JSON and storage write errors defensively", async () => {
    const storageKey = walletHistoryStorageKey(EXPECTED_CHAIN.id, CONTRACTS.sUSDfr!, ALICE);
    window.localStorage.setItem(storageKey, "{corrupt json");
    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    render(<YieldPositionPanel />);
    await screen.findByText(/^\+2(?:\.0+)? USDfr$/);
    expect(harness.client.getContractEvents.mock.calls[0]?.[0]?.fromBlock).toBe(1_000n);
  });

  it("skips initial historical scan when balance is 0n with no local cursor, and scans on demand when clicked", async () => {
    harness.balance = 0n;
    render(<YieldPositionPanel />);

    const loadButton = await screen.findByRole("button", {name: "Load past history"});
    expect(screen.getByText("+0.0000 USDfr")).toBeInTheDocument();
    expect(harness.client.getBlockNumber).not.toHaveBeenCalled();
    expect(harness.client.getContractEvents).not.toHaveBeenCalled();

    fireEvent.click(loadButton);
    await waitFor(() => expect(harness.client.getContractEvents).toHaveBeenCalledTimes(3));
    expect(harness.client.getBlockNumber).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", {name: "Load past history"})).not.toBeInTheDocument();
  });

  it("skips eth_getBlockByNumber in loadProtocolHistory when /api/transparency/history returns timestamps", async () => {
    harness.includeHistoryTimestamps = true;
    const view = render(<YieldPositionPanel />);
    await screen.findByText("10 days");
    expect(harness.client.getBlock).not.toHaveBeenCalled();
    view.unmount();

    // Falls back cleanly to client.getBlock when server timestamps are absent.
    harness.includeHistoryTimestamps = false;
    render(<YieldPositionPanel />);
    await waitFor(() => expect(harness.client.getBlock).toHaveBeenCalled());
  });

  it("loads /api/transparency/history immediately even before blockNumber resolves", async () => {
    harness.tip = undefined as unknown as bigint;
    render(<YieldPositionPanel />);
    await screen.findByText("10 days");
    expect(harness.client.getBlock).not.toHaveBeenCalled();
  });

  it("shows accurate connected/disconnected projection helper copy and disables unused disconnected feeData/balanceOf reads", async () => {
    // 1. Connected holder while useBookEconomics is still loading (projectedSeniorIncome === null):
    //    must NOT tell an already-connected wallet to "Connect a wallet holding sUSDfr".
    harness.projectedSeniorIncome = null;
    const view = render(<YieldPositionPanel />);
    expect(screen.getByText(/Reading the live credit book to calculate your projected share/i)).toBeInTheDocument();
    expect(screen.queryByText(/Connect a wallet holding sUSDfr/i)).not.toBeInTheDocument();

    // 2. Connected holder when book read fails -> explicit unavailable notice.
    harness.bookHasError = true;
    view.rerender(<YieldPositionPanel />);
    expect(screen.getByText(/Live credit-book projection is temporarily unavailable/i)).toBeInTheDocument();

    // 2b. Connected wallet when credit book exceeds browser limit while balance is loading -> neutral copy.
    harness.bookHasError = false;
    harness.bookCapped = true;
    harness.balance = undefined as unknown as bigint;
    view.rerender(<YieldPositionPanel />);
    expect(
      screen.getByText(/The live credit book exceeds the browser projection limit for per-wallet annual interest/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Your wallet holds sUSDfr/i)).not.toBeInTheDocument();

    // 3. Connected wallet holding 0 sUSDfr -> asks to hold sUSDfr, not connect.
    harness.bookCapped = false;
    harness.balance = 0n;
    view.rerender(<YieldPositionPanel />);
    expect(screen.getByText(/Hold sUSDfr in this wallet to see your projected share/i)).toBeInTheDocument();
    view.unmount();

    // 4. Disconnected visitor -> disables feeData read, omits balanceOf(0x0), and shows connect copy.
    harness.read.mockClear();
    harness.owner = undefined;
    render(<YieldPositionPanel />);
    expect(screen.getByText(/Connect a wallet holding sUSDfr/i)).toBeInTheDocument();
    const readCalls = harness.read.mock.calls.map(([arg]) => arg as {contracts: Array<{functionName: string}>; query?: {enabled?: boolean}});
    const feeCall = readCalls.find((c) => c.contracts.some((item) => item.functionName === "performanceFeeBps"));
    expect(feeCall?.query?.enabled).toBe(false);
    const summaryCall = readCalls.find((c) => c.contracts.some((item) => item.functionName === "totalAssets"));
    expect(summaryCall?.contracts.some((item) => item.functionName === "balanceOf")).toBe(false);
  });
});
