import {act, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {type Address, type Hex, zeroAddress} from "viem";
import {ReceiptStatusUnknownError} from "@/lib/receiptWait";

import {SusdfrV2LiquidityOperation} from "./SusdfrV2LiquidityOperation";
import {
  LIQUIDITY_OPERATOR,
  SUSDFR,
  USDC,
  V2_FACTORY,
  V2_ROUTER,
  V2_USDC_AMOUNT,
} from "@/lib/uniswapV2SusdfrLiquidity";

const WRONG_WALLET = "0x1111111111111111111111111111111111111111" as Address;
const EXISTING_PAIR = "0x2222222222222222222222222222222222222222" as Address;
const SHARES = 24_831_725_419_194_553_652_032_816_501n;

const mockState = vi.hoisted(() => ({
  connectedAddress: "0x7FDe637d685A5486CCb1B0a8eF658Ad1a08e8337",
  pair: "0x0000000000000000000000000000000000000000",
  usdcAllowance: 0n,
  susdfrAllowance: 0n,
  waitReceipt: vi.fn(),
  // When set, the stored receipt is taken to show this mint (receipt decoding has its own tests).
  mintEvidence: null as null | {pair: string; lpTokens: bigint; usdcSpent: bigint; susdfrSpent: bigint},
  walletClient: undefined as
    | {
        transport: {request: ReturnType<typeof vi.fn>};
        writeContract: ReturnType<typeof vi.fn>;
      }
    | undefined,
  publicClient: {
    getBlock: vi.fn(async () => ({number: 26_056_536n, timestamp: 1_790_360_000n})),
    // The newest block the node reports. Reads that decide a mined transaction are pinned to it.
    getBlockNumber: vi.fn(async (): Promise<bigint> => 26_056_536n),
    getTransactionReceipt: vi.fn(),
    readContract: vi.fn(),
    simulateContract: vi.fn(async () => ({})),
    call: vi.fn(async (): Promise<unknown> => ({})),
    request: vi.fn(),
  },
}));

vi.mock("@/lib/rpcAlignment", () => ({
  probeRpcAlignment: vi.fn(async () => ({aligned: true})),
}));

vi.mock("@/lib/receiptWait", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/receiptWait")>();
  return {
    ...actual,
    waitForReceiptRobustly: (...args: unknown[]) => mockState.waitReceipt(...args),
  };
});

vi.mock("@/lib/uniswapV2SusdfrLiquidity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/uniswapV2SusdfrLiquidity")>();
  return {
    ...actual,
    verifyV2MintReceipt: (args: Parameters<typeof actual.verifyV2MintReceipt>[0]) =>
      mockState.mintEvidence ?? actual.verifyV2MintReceipt(args),
  };
});

vi.mock("@/config/contracts", () => ({
  CHAIN_ID: 1,
  CONTRACTS: {
    USDC: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    sUSDfr: "0xAF559d1D59B33ca4b950AB2091372Af8a773E234",
  },
  EXPLORER_BASE_URL: "https://etherscan.io",
}));

vi.mock("@/components/app/ConnectControl", () => ({
  ConnectControl: () => <div>Connected wallet control</div>,
}));

vi.mock("wagmi", () => ({
  useAccount: () => ({address: mockState.connectedAddress, chainId: 1, isConnected: true}),
  usePublicClient: () => mockState.publicClient,
  useWalletClient: () => ({data: mockState.walletClient}),
}));

const storageState = {failWrites: false};
/** The stub node's newest block, which is also the block the stub receipts were mined in. */
const HEAD_BLOCK = 26_056_536n;

beforeEach(() => {
  storageState.failWrites = false;
  mockState.connectedAddress = LIQUIDITY_OPERATOR;
  mockState.pair = zeroAddress;
  mockState.usdcAllowance = 0n;
  mockState.susdfrAllowance = 0n;
  mockState.walletClient = undefined;
  mockState.waitReceipt.mockReset();
  mockState.mintEvidence = null;
  mockState.publicClient.getTransactionReceipt.mockReset();
  mockState.publicClient.getBlockNumber.mockReset();
  mockState.publicClient.getBlockNumber.mockImplementation(async () => HEAD_BLOCK);
  mockState.publicClient.call.mockReset();
  mockState.publicClient.call.mockImplementation(async () => ({}));
  mockState.publicClient.readContract.mockReset();
  mockState.publicClient.readContract.mockImplementation(
    async ({address, functionName}: {address: string; functionName: string}): Promise<unknown> => {
      if (functionName === "getPair") return mockState.pair;
      if (functionName === "factory") return V2_FACTORY;
      if (functionName === "convertToShares") return SHARES;
      if (functionName === "convertToAssets") return 24_999_999_999_999_999_999_999n;
      if (functionName === "balanceOf") {
        return address.toLowerCase() === USDC.toLowerCase()
          ? 391_012n * 10n ** 6n
          : 437_011n * 10n ** 24n;
      }
      if (functionName === "allowance") {
        return address.toLowerCase() === USDC.toLowerCase()
          ? mockState.usdcAllowance
          : mockState.susdfrAllowance;
      }
      throw new Error(`Unexpected ${address}.${functionName}`);
    },
  );
  const values = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      clear: () => values.clear(),
      getItem: (key: string) => values.get(key) ?? null,
      key: (index: number) => [...values.keys()][index] ?? null,
      get length() {
        return values.size;
      },
      removeItem: (key: string) => values.delete(key),
      setItem: (key: string, value: string) => {
        if (storageState.failWrites) throw new DOMException("Quota exceeded", "QuotaExceededError");
        values.set(key, value);
      },
    },
  });
  window.localStorage.clear();
});

afterEach(() => vi.clearAllMocks());

describe("the guarded V2 full-range operation", () => {
  it("shows the exact 25,000 plus 25,000 plan and requires both approvals", async () => {
    render(<SusdfrV2LiquidityOperation />);
    expect(await screen.findByText("$50,000 total opening liquidity")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("24,831.725419194553")).toBeInTheDocument());
    expect(screen.getByRole("button", {name: "Approve 25,000 USDC"})).toBeEnabled();
    expect(screen.getByRole("button", {name: "Approve exact sUSDfr"})).toBeEnabled();
    expect(screen.getByRole("button", {name: "Create pair and add liquidity"})).toBeDisabled();
  });

  it("unlocks creation only after both exact allowances cover the live plan", async () => {
    mockState.usdcAllowance = V2_USDC_AMOUNT;
    mockState.susdfrAllowance = SHARES;
    render(<SusdfrV2LiquidityOperation />);
    await waitFor(() =>
      expect(screen.getByRole("button", {name: "Create pair and add liquidity"})).toBeEnabled(),
    );
  });

  it("refuses a connected wallet other than the approved treasury", async () => {
    mockState.connectedAddress = WRONG_WALLET;
    render(<SusdfrV2LiquidityOperation />);
    expect(await screen.findByText(/Wrong wallet connected/i)).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Create pair and add liquidity"})).toBeDisabled();
  });

  it("locks fresh-pair creation when the canonical factory already has a pair", async () => {
    mockState.pair = EXISTING_PAIR;
    render(<SusdfrV2LiquidityOperation />);
    expect(await screen.findByText(/pair already exists without this browser/i)).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Approve 25,000 USDC"})).toBeDisabled();
    expect(screen.getByRole("button", {name: "Create pair and add liquidity"})).toBeDisabled();
  });

  it("binds the exact canonical router in the rendered operation", async () => {
    render(<SusdfrV2LiquidityOperation />);
    expect(await screen.findByText(new RegExp(V2_ROUTER.slice(0, 6), "i"))).toBeInTheDocument();
    expect(SUSDFR).toBe("0xAF559d1D59B33ca4b950AB2091372Af8a773E234");
  });

  it("clears an unknown approval status lock on Refresh checks so the operator is never permanently stuck", async () => {
    const txHash = `0x${"ab".repeat(32)}` as Hex;
    mockState.walletClient = {
      transport: {request: vi.fn()},
      writeContract: vi.fn(async () => txHash),
    };
    mockState.waitReceipt.mockRejectedValueOnce(new ReceiptStatusUnknownError(txHash, new Error("timeout")));

    render(<SusdfrV2LiquidityOperation />);
    const approveUsdc = await screen.findByRole("button", {name: "Approve 25,000 USDC"});
    await waitFor(() => expect(approveUsdc).toBeEnabled());

    fireEvent.click(approveUsdc);
    await waitFor(() => expect(screen.getByRole("button", {name: "Approve exact sUSDfr"})).toBeDisabled());
    expect(screen.getByText(/its status could not be confirmed/i)).toBeInTheDocument();
    // An approval is not a stored liquidity record, so there is nothing for the operator to discard.
    expect(screen.queryByRole("button", {name: /discard this record/i})).not.toBeInTheDocument();

    // Simulate approval confirming on-chain, then operator clicking Refresh checks.
    mockState.usdcAllowance = V2_USDC_AMOUNT;
    fireEvent.click(screen.getByRole("button", {name: "Refresh checks"}));
    await waitFor(() => expect(screen.getByRole("button", {name: "Approve exact sUSDfr"})).toBeEnabled());
    expect(screen.queryByText(/its status could not be confirmed/i)).not.toBeInTheDocument();
  });

  /** `recordedAt` is the time the page wrote the hash; records from before the field existed have none. */
  function storeMint(hash: Hex, recordedAt?: number): void {
    window.localStorage.setItem(
      `frv:uniswap-v2-susdfr-liquidity:v1:${LIQUIDITY_OPERATOR.toLowerCase()}`,
      JSON.stringify({
        version: 1,
        owner: LIQUIDITY_OPERATOR,
        hash,
        usdc: V2_USDC_AMOUNT.toString(),
        susdfr: SHARES.toString(),
        ...(recordedAt === undefined ? {} : {recordedAt}),
      }),
    );
  }

  // CRV-FC10-01: a stored hash was broadcast. Only a receipt that proves the mint or proves a revert
  // may unlock the page; a read that fails proves neither.
  it("keeps creation locked as status unknown when the stored receipt cannot be read", async () => {
    const stored = `0x${"cd".repeat(32)}` as Hex;
    storeMint(stored);
    mockState.usdcAllowance = V2_USDC_AMOUNT;
    mockState.susdfrAllowance = SHARES;
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(new Error("Block not found on archive node"));
    render(<SusdfrV2LiquidityOperation />);

    expect(await screen.findByText(/Block not found on archive node/i)).toBeInTheDocument();
    expect(screen.getByText(/its status could not be confirmed/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
    expect(screen.getByRole("button", {name: "Create pair and add liquidity"})).toBeDisabled();
  });

  it("keeps creation locked on a stored receipt with no canonical status", async () => {
    const stored = `0x${"cd".repeat(32)}` as Hex;
    storeMint(stored);
    mockState.usdcAllowance = V2_USDC_AMOUNT;
    mockState.susdfrAllowance = SHARES;
    mockState.publicClient.getTransactionReceipt.mockResolvedValue({
      status: undefined,
      transactionHash: stored,
      logs: [],
    });
    render(<SusdfrV2LiquidityOperation />);

    expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
    expect(screen.getByRole("button", {name: "Create pair and add liquidity"})).toBeDisabled();
  });

  it("keeps a pending stored mint locked when a later Refresh cannot re-read the balances", async () => {
    const stored = `0x${"cd".repeat(32)}` as Hex;
    storeMint(stored);
    mockState.usdcAllowance = V2_USDC_AMOUNT;
    mockState.susdfrAllowance = SHARES;
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(
      Object.assign(new Error("Transaction receipt with hash could not be found."), {
        name: "TransactionReceiptNotFoundError",
      }),
    );
    render(<SusdfrV2LiquidityOperation />);
    // First load: allowances and balances are read, so only the pending status keeps creation locked.
    expect(await screen.findByText(/still pending on-chain/i)).toBeInTheDocument();
    const refresh = screen.getByRole("button", {name: "Refresh checks"});
    await waitFor(() => expect(refresh).toBeEnabled());

    // The receipt answer arrives first, then the balance read fails.
    mockState.publicClient.readContract.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error("snapshot read failed");
    });
    mockState.publicClient.readContract.mockClear();
    fireEvent.click(refresh);
    await waitFor(() => expect(mockState.publicClient.readContract).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());

    expect(screen.getByText(/still pending on-chain/i)).toBeInTheDocument();
    expect(screen.queryByText(/snapshot read failed/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Create pair and add liquidity"})).toBeDisabled();
  });

  it("keeps creation locked when a successful stored receipt does not show the planned mint", async () => {
    const stored = `0x${"cd".repeat(32)}` as Hex;
    storeMint(stored);
    mockState.usdcAllowance = V2_USDC_AMOUNT;
    mockState.susdfrAllowance = SHARES;
    mockState.publicClient.getTransactionReceipt.mockResolvedValue({
      status: "success", blockNumber: 26_056_536n,
      transactionHash: stored,
      logs: [],
    });
    render(<SusdfrV2LiquidityOperation />);

    expect(await screen.findByText(/succeeded on-chain, but its effect could not be verified/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
    expect(screen.getByRole("button", {name: "Create pair and add liquidity"})).toBeDisabled();
  });

  it("asks the wallet for nothing while the transaction record cannot be saved", async () => {
    const sendTransaction = vi.fn();
    const request = vi.fn();
    mockState.walletClient = {
      transport: {request},
      writeContract: vi.fn(),
      sendTransaction,
    } as never;
    mockState.usdcAllowance = V2_USDC_AMOUNT;
    mockState.susdfrAllowance = SHARES;
    render(<SusdfrV2LiquidityOperation />);
    const create = await screen.findByRole("button", {name: "Create pair and add liquidity"});
    await waitFor(() => expect(create).toBeEnabled());

    storageState.failWrites = true;
    fireEvent.click(create);

    expect(await screen.findByText(/cannot save the record of this transaction/i)).toBeInTheDocument();
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(mockState.publicClient.simulateContract).not.toHaveBeenCalled();
  });

  const RECEIPT_NOT_FOUND = () =>
    Object.assign(new Error("Transaction receipt with hash could not be found."), {
      name: "TransactionReceiptNotFoundError",
    });
  const OTHER_TAB_HASH = `0x${"9a".repeat(32)}` as Hex;

  // Review of the Fix-Check #10 response: this page learns of another tab's transaction only by
  // reading storage. A record that appears after this page last checked must stop the wallet
  // request, and is then checked here.
  it("asks the wallet for nothing when another tab has recorded a transaction since this page checked", async () => {
    const sendTransaction = vi.fn();
    const request = vi.fn();
    mockState.walletClient = {
      transport: {request},
      writeContract: vi.fn(),
      sendTransaction,
    } as never;
    mockState.usdcAllowance = V2_USDC_AMOUNT;
    mockState.susdfrAllowance = SHARES;
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
    render(<SusdfrV2LiquidityOperation />);
    const create = await screen.findByRole("button", {name: "Create pair and add liquidity"});
    await waitFor(() => expect(create).toBeEnabled());

    storeMint(OTHER_TAB_HASH); // the other tab's broadcast, with no storage event delivered here
    fireEvent.click(create);

    expect(await screen.findByText(/previously submitted V2 liquidity transaction is still pending on-chain/i)).toBeInTheDocument();
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(mockState.publicClient.simulateContract).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("button", {name: "Create pair and add liquidity"})).toBeDisabled());
    expect(window.localStorage.getItem(`frv:uniswap-v2-susdfr-liquidity:v1:${LIQUIDITY_OPERATOR.toLowerCase()}`)).toContain(OTHER_TAB_HASH);
  });

  const STORED_KEY = `frv:uniswap-v2-susdfr-liquidity:v1:${LIQUIDITY_OPERATOR.toLowerCase()}`;
  const DISCARDED_KEY = `frv:uniswap-v2-susdfr-liquidity:v1:discarded:${LIQUIDITY_OPERATOR.toLowerCase()}`;
  const MINTED_PAIR = "0x3333333333333333333333333333333333333333" as Address;
  const LP_TOKENS = 5_000n * 10n ** 18n;

  /** The stored transaction is mined and its receipt shows the planned mint into MINTED_PAIR. */
  function provenMint() {
    mockState.mintEvidence = {pair: MINTED_PAIR, lpTokens: LP_TOKENS, usdcSpent: V2_USDC_AMOUNT, susdfrSpent: SHARES};
    mockState.publicClient.getTransactionReceipt.mockResolvedValue({
      status: "success", blockNumber: HEAD_BLOCK,
      transactionHash: OTHER_TAB_HASH,
      logs: [],
    });
    mockState.pair = MINTED_PAIR;
    const defaultRead = mockState.publicClient.readContract.getMockImplementation()!;
    mockState.publicClient.readContract.mockImplementation(async (args: {address: string; functionName: string}) => {
      if (args.functionName === "token0") return USDC;
      if (args.functionName === "token1") return SUSDFR;
      if (args.functionName === "balanceOf" && args.address.toLowerCase() === MINTED_PAIR.toLowerCase()) return LP_TOKENS;
      return defaultRead(args);
    });
  }
  const pairReads = () =>
    mockState.publicClient.readContract.mock.calls
      .map(([args]) => args as {functionName: string; blockNumber?: bigint})
      .filter((args) => args.functionName === "token0" || args.functionName === "token1");

  async function openDiscardOnPendingMint() {
    mockState.usdcAllowance = V2_USDC_AMOUNT;
    mockState.susdfrAllowance = SHARES;
    storeMint(OTHER_TAB_HASH);
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
    render(<SusdfrV2LiquidityOperation />);
    expect(await screen.findByText(/previously submitted V2 liquidity transaction is still pending on-chain/i)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", {name: /discard this record/i}));
  }

  function confirmDiscard() {
    fireEvent.change(screen.getByLabelText(/last 6 characters of the hash/i), {target: {value: OTHER_TAB_HASH.slice(-6)}});
    fireEvent.click(screen.getByRole("button", {name: /discard record and unlock/i}));
  }

  // A node that has not seen the mint's block reports the pair from before it. Read at "latest"
  // that looked like "no longer matches" and released a hash its receipt had just proven.
  it("reads the live pair at the node's newest block, never at latest", async () => {
    storeMint(OTHER_TAB_HASH);
    provenMint();
    mockState.publicClient.getBlockNumber.mockResolvedValue(HEAD_BLOCK + 2n);
    render(<SusdfrV2LiquidityOperation />);

    expect(await screen.findByText(/confirmed\. The treasury owns the verified LP tokens/i)).toBeInTheDocument();
    expect(pairReads()).toHaveLength(2);
    for (const read of pairReads()) expect(read.blockNumber).toBe(HEAD_BLOCK + 2n);
    expect(mockState.publicClient.getBlockNumber).toHaveBeenCalledWith({cacheTime: 0});
    expect(screen.queryByText(/its status could not be confirmed/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", {name: /discard this record/i})).not.toBeInTheDocument();
  });

  it("keeps a minted transaction locked, and reads no pair, while the node is one block behind the receipt", async () => {
    mockState.usdcAllowance = V2_USDC_AMOUNT;
    mockState.susdfrAllowance = SHARES;
    storeMint(OTHER_TAB_HASH);
    provenMint();
    mockState.pair = zeroAddress; // what a node from before the mint reports: no pair yet
    mockState.publicClient.getBlockNumber.mockResolvedValue(HEAD_BLOCK - 1n);
    render(<SusdfrV2LiquidityOperation />);

    expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
    expect(screen.getByText(/is not at or after this transaction's block/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
    expect(screen.getByRole("button", {name: "Create pair and add liquidity"})).toBeDisabled();
    expect(pairReads()).toHaveLength(0);
    expect(window.localStorage.getItem(STORED_KEY)).toContain(OTHER_TAB_HASH);
  });

  // The operator's explicit way out of a hash this page can never prove (src/lib/liquidityDiscard.ts).
  it("discards the stored record only after the last six characters of its hash are typed", async () => {
    await openDiscardOnPendingMint();
    const confirm = screen.getByRole("button", {name: /discard record and unlock/i});
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/last 6 characters of the hash/i), {target: {value: "abcdef"}});
    expect(confirm).toBeDisabled();
    confirmDiscard();

    await waitFor(() => expect(window.localStorage.getItem(STORED_KEY)).toBeNull());
    await waitFor(() => expect(screen.getByRole("button", {name: "Create pair and add liquidity"})).toBeEnabled());
    expect(JSON.parse(window.localStorage.getItem(DISCARDED_KEY)!)).toMatchObject([{hash: OTHER_TAB_HASH, step: "V2 liquidity"}]);
    expect(screen.getByRole("link", {name: OTHER_TAB_HASH})).toBeInTheDocument();
  });

  it("discards nothing when the check made at confirmation cannot read the receipt, and says so", async () => {
    storeMint(OTHER_TAB_HASH);
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(new Error("Block not found on archive node"));
    render(<SusdfrV2LiquidityOperation />);
    expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", {name: /discard this record/i}));
    confirmDiscard();

    expect(await screen.findByText(/Nothing was discarded: the check made just now could not read this transaction/i)).toBeInTheDocument();
    expect(window.localStorage.getItem(STORED_KEY)).toContain(OTHER_TAB_HASH);
    expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
  });

  it("does not discard a record the chain has answered for by the time the operator confirms", async () => {
    await openDiscardOnPendingMint();
    // The transaction is mined before the operator confirms, and reverted: the chain has answered.
    mockState.publicClient.getTransactionReceipt.mockResolvedValue({
      status: "reverted",
      transactionHash: OTHER_TAB_HASH,
      logs: [],
    });
    confirmDiscard();

    expect(await screen.findByText(/stored V2 liquidity transaction reverted/i)).toBeInTheDocument();
    expect(window.localStorage.getItem(STORED_KEY)).toContain(OTHER_TAB_HASH);
    expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
  });

  it("decides a discard on its own check, not on a refresh that another tab starts meanwhile", async () => {
    await openDiscardOnPendingMint();
    provenMint();
    const proven = await mockState.publicClient.getTransactionReceipt();
    let answerConfirmCheck: (receipt: unknown) => void = () => {};
    mockState.publicClient.getTransactionReceipt.mockReset();
    mockState.publicClient.getTransactionReceipt
      .mockImplementationOnce(() => new Promise((resolve) => (answerConfirmCheck = resolve)))
      .mockRejectedValue(RECEIPT_NOT_FOUND());
    confirmDiscard();
    await waitFor(() => expect(mockState.publicClient.getTransactionReceipt).toHaveBeenCalledTimes(1));
    window.dispatchEvent(new StorageEvent("storage", {key: STORED_KEY}));
    await waitFor(() => expect(mockState.publicClient.getTransactionReceipt.mock.calls.length).toBeGreaterThanOrEqual(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(window.localStorage.getItem(STORED_KEY)).toContain(OTHER_TAB_HASH);

    await act(async () => {
      answerConfirmCheck(proven);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(window.localStorage.getItem(STORED_KEY)).toContain(OTHER_TAB_HASH);
    expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
  });

  // The owner's decision of 6 December 2026: a hash with no receipt is not discardable in its first
  // 30 minutes.
  it("does not offer the discard for a transaction sent five minutes ago that has no receipt", async () => {
    storeMint(OTHER_TAB_HASH, Date.now() - 5 * 60_000);
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
    render(<SusdfrV2LiquidityOperation />);

    expect(await screen.findByText(/previously submitted V2 liquidity transaction is still pending on-chain/i)).toBeInTheDocument();
    expect(await screen.findByText(/sent less than 30 minutes ago and may still be mined.*can be discarded from \d\d:\d\d UTC/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: /discard this record/i})).not.toBeInTheDocument();
  });

  it("refuses a discard at confirmation when its own check finds no receipt for a transaction sent five minutes ago", async () => {
    storeMint(OTHER_TAB_HASH, Date.now() - 5 * 60_000);
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(new Error("Block not found on archive node"));
    render(<SusdfrV2LiquidityOperation />);
    expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", {name: /discard this record/i}));
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
    confirmDiscard();

    expect(await screen.findByText(/Nothing was discarded: this transaction was sent less than 30 minutes ago/i)).toBeInTheDocument();
    expect(window.localStorage.getItem(STORED_KEY)).toContain(OTHER_TAB_HASH);
    expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
  });

  it("discards nothing when the list of discarded records cannot be saved, and says so", async () => {
    await openDiscardOnPendingMint();
    storageState.failWrites = true;
    confirmDiscard();

    expect(await screen.findByText(/Nothing was discarded: this browser could not save the list of discarded records/i)).toBeInTheDocument();
    expect(window.localStorage.getItem(STORED_KEY)).toContain(OTHER_TAB_HASH);
    expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
  });

  // This page has no Permit2 signature, so a test can drive a whole send through to the reads that
  // follow the receipt.
  describe("its own broadcast", () => {
    const SENT_HASH = `0x${"e1".repeat(32)}` as Hex;

    function walletThatSends() {
      const sendTransaction = vi.fn(async () => SENT_HASH);
      mockState.walletClient = {transport: {request: vi.fn()}, writeContract: vi.fn(), sendTransaction} as never;
      mockState.usdcAllowance = V2_USDC_AMOUNT;
      mockState.susdfrAllowance = SHARES;
      mockState.publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
      return sendTransaction;
    }

    /** The sent transaction is mined as planned: the pair exists from then on. */
    function minedAsPlanned(sendTransaction: ReturnType<typeof vi.fn>) {
      mockState.mintEvidence = {pair: MINTED_PAIR, lpTokens: LP_TOKENS, usdcSpent: V2_USDC_AMOUNT, susdfrSpent: SHARES};
      mockState.waitReceipt.mockResolvedValue({status: "success", blockNumber: HEAD_BLOCK, transactionHash: SENT_HASH, logs: []});
      const defaultRead = mockState.publicClient.readContract.getMockImplementation()!;
      mockState.publicClient.readContract.mockImplementation(async (args: {address: string; functionName: string}) => {
        const sent = sendTransaction.mock.calls.length > 0;
        if (args.functionName === "getPair") return sent ? MINTED_PAIR : zeroAddress;
        if (args.functionName === "token0") return USDC;
        if (args.functionName === "token1") return SUSDFR;
        if (args.functionName === "balanceOf" && args.address.toLowerCase() === MINTED_PAIR.toLowerCase()) return LP_TOKENS;
        return defaultRead(args);
      });
    }

    it("confirms the mint from reads made at the node's newest block", async () => {
      const sendTransaction = walletThatSends();
      minedAsPlanned(sendTransaction);
      mockState.publicClient.getBlockNumber.mockResolvedValue(HEAD_BLOCK + 1n);
      render(<SusdfrV2LiquidityOperation />);
      const create = await screen.findByRole("button", {name: "Create pair and add liquidity"});
      await waitFor(() => expect(create).toBeEnabled());
      fireEvent.click(create);

      expect(await screen.findByText(/Full-range position confirmed/i)).toBeInTheDocument();
      expect(sendTransaction).toHaveBeenCalledTimes(1);
      expect(pairReads()).toHaveLength(2);
      for (const read of pairReads()) expect(read.blockNumber).toBe(HEAD_BLOCK + 1n);
      expect(window.localStorage.getItem(STORED_KEY)).toContain(SENT_HASH);
    });

    it("stays status unknown, with the record kept, when the node is behind the receipt it just returned", async () => {
      const sendTransaction = walletThatSends();
      minedAsPlanned(sendTransaction);
      mockState.publicClient.getBlockNumber.mockResolvedValue(HEAD_BLOCK - 1n);
      render(<SusdfrV2LiquidityOperation />);
      const create = await screen.findByRole("button", {name: "Create pair and add liquidity"});
      await waitFor(() => expect(create).toBeEnabled());
      fireEvent.click(create);

      expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
      expect(sendTransaction).toHaveBeenCalledTimes(1);
      expect(pairReads()).toHaveLength(0);
      expect(window.localStorage.getItem(STORED_KEY)).toContain(SENT_HASH);
      // The record carries the time it was written, which the discard's minimum age counts from.
      const recordedAt: unknown = JSON.parse(window.localStorage.getItem(STORED_KEY)!).recordedAt;
      expect(typeof recordedAt).toBe("number");
      expect(Math.abs(Date.now() - (recordedAt as number))).toBeLessThan(60_000);
      await waitFor(() => expect(screen.getByRole("button", {name: "Create pair and add liquidity"})).toBeDisabled());
    });

    // The second storage check, immediately before the wallet is asked to send.
    it("does not send when another tab records a transaction while this page simulates", async () => {
      const sendTransaction = walletThatSends();
      let finishSimulation: () => void = () => {};
      mockState.publicClient.call.mockImplementation(() => new Promise((resolve) => (finishSimulation = () => resolve({}))));
      render(<SusdfrV2LiquidityOperation />);
      const create = await screen.findByRole("button", {name: "Create pair and add liquidity"});
      await waitFor(() => expect(create).toBeEnabled());
      fireEvent.click(create);
      await waitFor(() => expect(mockState.publicClient.call).toHaveBeenCalledTimes(1));

      storeMint(OTHER_TAB_HASH); // the other tab's broadcast, with no storage event delivered here
      await act(async () => {
        finishSimulation();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      expect(sendTransaction).not.toHaveBeenCalled();
      expect(await screen.findByText(/previously submitted V2 liquidity transaction is still pending on-chain/i)).toBeInTheDocument();
      expect(window.localStorage.getItem(STORED_KEY)).toContain(OTHER_TAB_HASH);
    });

    it("does not send when storage stops accepting writes while this page simulates", async () => {
      const sendTransaction = walletThatSends();
      let finishSimulation: () => void = () => {};
      mockState.publicClient.call.mockImplementation(() => new Promise((resolve) => (finishSimulation = () => resolve({}))));
      render(<SusdfrV2LiquidityOperation />);
      const create = await screen.findByRole("button", {name: "Create pair and add liquidity"});
      await waitFor(() => expect(create).toBeEnabled());
      fireEvent.click(create);
      await waitFor(() => expect(mockState.publicClient.call).toHaveBeenCalledTimes(1));

      storageState.failWrites = true;
      await act(async () => {
        finishSimulation();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      expect(sendTransaction).not.toHaveBeenCalled();
      expect(await screen.findByText(/cannot save the record of this transaction/i)).toBeInTheDocument();
    });
  });

  it("offers no discard while nothing is stored", async () => {
    mockState.usdcAllowance = V2_USDC_AMOUNT;
    mockState.susdfrAllowance = SHARES;
    render(<SusdfrV2LiquidityOperation />);
    const create = await screen.findByRole("button", {name: "Create pair and add liquidity"});
    await waitFor(() => expect(create).toBeEnabled());
    expect(screen.queryByRole("button", {name: /discard this record/i})).not.toBeInTheDocument();
  });

  it("re-checks the stored record when another tab changes it, and ignores the storage probe", async () => {
    mockState.usdcAllowance = V2_USDC_AMOUNT;
    mockState.susdfrAllowance = SHARES;
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
    render(<SusdfrV2LiquidityOperation />);
    const create = await screen.findByRole("button", {name: "Create pair and add liquidity"});
    await waitFor(() => expect(create).toBeEnabled());

    const readsBeforeEvents = mockState.publicClient.readContract.mock.calls.length;
    window.dispatchEvent(new StorageEvent("storage", {key: "frv:uniswap-v2-susdfr-liquidity:v1:write-probe"}));
    window.dispatchEvent(new StorageEvent("storage", {key: "some-other-app"}));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockState.publicClient.readContract.mock.calls.length).toBe(readsBeforeEvents);

    storeMint(OTHER_TAB_HASH);
    window.dispatchEvent(
      new StorageEvent("storage", {key: `frv:uniswap-v2-susdfr-liquidity:v1:${LIQUIDITY_OPERATOR.toLowerCase()}`}),
    );

    expect(await screen.findByText(/previously submitted V2 liquidity transaction is still pending on-chain/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Create pair and add liquidity"})).toBeDisabled());
  });
});
