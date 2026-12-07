import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {
  BaseError,
  ContractFunctionRevertedError,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  keccak256,
  maxUint256,
  pad,
  parseAbi,
  parseAbiParameters,
  toHex,
  type Address,
  type Hex,
} from "viem";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

import {LiquidityOperation} from "./LiquidityOperation";
import {ReceiptStatusUnknownError} from "@/lib/receiptWait";
import {
  LIQUIDITY_OPERATOR,
  POOL_ID,
  TICK_LOWER,
  TICK_UPPER,
  USDC,
  USDFR,
  V4_POOL_MANAGER,
  V4_POSITION_MANAGER,
  buildPilotPlan,
  type ReceiptLog,
} from "@/lib/uniswapV4Liquidity";

const LIVE_SQRT_PRICE = 79_208_251_071_293_499_848_715_422_927_884_420n;
const WRONG_WALLET = "0x1111111111111111111111111111111111111111" as Address;
const PILOT_HASH = `0x${"12".repeat(32)}` as Hex;
const REMAINDER_HASH = `0x${"56".repeat(32)}` as Hex;
const PILOT_KEY = `frv:uniswap-v4-liquidity:v1:pilot:${"0x7FDe637d685A5486CCb1B0a8eF658Ad1a08e8337".toLowerCase()}`;
const REMAINDER_KEY = `frv:uniswap-v4-liquidity:v1:remainder:${"0x7FDe637d685A5486CCb1B0a8eF658Ad1a08e8337".toLowerCase()}`;
// The revert data a burned position's ownerOf returns: Error("NOT_MINTED").
const NOT_MINTED_DATA = encodeErrorResult({
  abi: parseAbi(["error Error(string)"]),
  errorName: "Error",
  args: ["NOT_MINTED"],
});
const RECEIPT_NOT_FOUND = () =>
  Object.assign(new Error("Transaction receipt with hash could not be found."), {
    name: "TransactionReceiptNotFoundError",
  });
const mockState = vi.hoisted(() => {
  const operator = "0x7FDe637d685A5486CCb1B0a8eF658Ad1a08e8337";
  const usdc = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
  const permit2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
  return {
    connectedAddress: operator,
    walletClient: undefined as unknown,
    failStorageWrites: false,
    // Set only by the full-send tests: the address a Permit2 signature is taken to recover to, and
    // the receipt wait's answer. Unset, the real functions run.
    recoversTo: null as string | null,
    waitReceipt: null as null | ((...args: unknown[]) => Promise<unknown>),
    publicClient: {
      getBlock: vi.fn(async () => ({
        number: 26_054_266n,
        timestamp: 1_790_337_800n,
      })),
      // The newest block the node reports. Reads that decide a mined transaction are pinned to it.
      getBlockNumber: vi.fn(async (): Promise<bigint> => 26_054_266n),
      getTransactionReceipt: vi.fn(),
      call: vi.fn(async (): Promise<unknown> => ({})),
      request: vi.fn(),
      readContract: vi.fn(
        async ({address, functionName}: {address: string; functionName: string}): Promise<unknown> => {
          if (functionName === "getSlot0") {
            return [
              79_208_251_071_293_499_848_715_422_927_884_420n,
              276_318,
              409_700,
              375,
            ] as const;
          }
          if (functionName === "balanceOf") {
            return address.toLowerCase() === usdc.toLowerCase()
              ? 980_000n * 10n ** 6n
              : 3_420_651n * 10n ** 18n;
          }
          if (functionName === "allowance") {
            return address.toLowerCase() === permit2.toLowerCase()
              ? ([0n, 0, 0] as const)
              : (1n << 256n) - 1n;
          }
          throw new Error(`Unexpected read ${functionName}`);
        },
      ),
    },
  };
});

vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    recoverTypedDataAddress: (args: Parameters<typeof actual.recoverTypedDataAddress>[0]) =>
      mockState.recoversTo ? Promise.resolve(mockState.recoversTo) : actual.recoverTypedDataAddress(args),
  };
});

vi.mock("@/lib/receiptWait", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/receiptWait")>();
  return {
    ...actual,
    waitForReceiptRobustly: (...args: Parameters<typeof actual.waitForReceiptRobustly>) =>
      mockState.waitReceipt ? mockState.waitReceipt(...args) : actual.waitForReceiptRobustly(...args),
  };
});

vi.mock("@/lib/rpcAlignment", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rpcAlignment")>();
  return {
    ...actual,
    probeRpcAlignment: (...args: Parameters<typeof actual.probeRpcAlignment>) =>
      mockState.recoversTo ? Promise.resolve({aligned: true}) : actual.probeRpcAlignment(...args),
  };
});

vi.mock("@/config/contracts", () => ({
  CHAIN_ID: 1,
  CONTRACTS: {
    USDC: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    USDfr: "0xcC07e7c4E5E35AFFD47b351E420A22C667D7f83d",
  },
  EXPLORER_BASE_URL: "https://etherscan.io",
}));

vi.mock("@/components/app/ConnectControl", () => ({
  ConnectControl: () => <div>Connected wallet control</div>,
}));

const publicClient = mockState.publicClient;
/** The stub node's newest block, which is also the block the stub receipts were mined in. */
const HEAD_BLOCK = 26_054_266n;
// The default reads, restored before every test so one test's override never leaks into the next.
const defaultReadContract = publicClient.readContract.getMockImplementation()!;

vi.mock("wagmi", () => ({
  useAccount: () => ({
    address: mockState.connectedAddress,
    chainId: 1,
    isConnected: true,
  }),
  usePublicClient: () => publicClient,
  useWalletClient: () => ({data: mockState.walletClient}),
}));

const TRANSFER_ABI = parseAbi([
  "event Transfer(address indexed from,address indexed to,uint256 value)",
]);
const MODIFY_ABI = parseAbi([
  "event ModifyLiquidity(bytes32 indexed id,address indexed sender,int24 tickLower,int24 tickUpper,int256 liquidityDelta,bytes32 salt)",
]);

function receiptLogs(liquidity: bigint): ReceiptLog[] {
  const tokenId = 416_718n;
  const transferTopic = keccak256(toHex("Transfer(address,address,uint256)"));
  const tokenTransfer = (
    token: Address,
    amount: bigint,
  ): ReceiptLog => ({
    address: token,
    topics: encodeEventTopics({
      abi: TRANSFER_ABI,
      eventName: "Transfer",
      args: {from: LIQUIDITY_OPERATOR, to: V4_POOL_MANAGER},
    }) as unknown as readonly [Hex, ...Hex[]],
    data: encodeAbiParameters(parseAbiParameters("uint256"), [amount]),
  });
  return [
    {
      address: V4_POSITION_MANAGER,
      topics: [
        transferTopic,
        pad("0x0000000000000000000000000000000000000000", {size: 32}),
        pad(LIQUIDITY_OPERATOR, {size: 32}),
        pad(toHex(tokenId), {size: 32}),
      ],
      data: "0x",
    },
    {
      address: V4_POOL_MANAGER,
      topics: encodeEventTopics({
        abi: MODIFY_ABI,
        eventName: "ModifyLiquidity",
        args: {id: POOL_ID, sender: V4_POSITION_MANAGER},
      }) as unknown as readonly [Hex, ...Hex[]],
      data: encodeAbiParameters(
        parseAbiParameters(
          "int24 tickLower,int24 tickUpper,int256 liquidityDelta,bytes32 salt",
        ),
        [TICK_LOWER, TICK_UPPER, liquidity, pad(toHex(tokenId), {size: 32})],
      ),
    },
    tokenTransfer(USDC, 50_000_000n),
    tokenTransfer(USDFR, 294_996_399_953_492_718_152n),
  ];
}

beforeEach(() => {
  mockState.connectedAddress = LIQUIDITY_OPERATOR;
  mockState.walletClient = undefined;
  mockState.failStorageWrites = false;
  mockState.recoversTo = null;
  mockState.waitReceipt = null;
  publicClient.call.mockReset();
  publicClient.call.mockImplementation(async () => ({}));
  publicClient.getTransactionReceipt.mockReset();
  publicClient.getBlockNumber.mockReset();
  publicClient.getBlockNumber.mockImplementation(async () => HEAD_BLOCK);
  publicClient.readContract.mockClear();
  publicClient.readContract.mockImplementation(defaultReadContract);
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
        if (mockState.failStorageWrites) throw new DOMException("Quota exceeded", "QuotaExceededError");
        values.set(key, value);
      },
    },
  });
  window.localStorage.clear();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("the staged liquidity operation", () => {
  it("shows the live 50 USDC pilot and keeps the remainder locked", async () => {
    render(<LiquidityOperation />);

    expect(await screen.findByText("50 USDC pilot")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByText("294.996399")).toBeInTheDocument(),
    );
    expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeEnabled();
    expect(screen.getByText("Complete and verify step 1 to prepare this transaction.")).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: /submit remainder/i})).not.toBeInTheDocument();
  });

  it("refuses every write for a wallet other than the approved treasury", async () => {
    mockState.connectedAddress = WRONG_WALLET;
    render(<LiquidityOperation />);

    expect(await screen.findByText(/Wrong wallet connected/i)).toBeInTheDocument();
    expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled();
  });

  it("unlocks the remainder only after re-verifying a stored pilot receipt", async () => {
    const plan = buildPilotPlan(LIVE_SQRT_PRICE);
    window.localStorage.setItem(
      `frv:uniswap-v4-liquidity:v1:pilot:${LIQUIDITY_OPERATOR.toLowerCase()}`,
      JSON.stringify({
        version: 1,
        kind: "pilot",
        owner: LIQUIDITY_OPERATOR,
        hash: PILOT_HASH,
        liquidity: plan.liquidity.toString(),
      }),
    );
    publicClient.getTransactionReceipt.mockResolvedValue({
      status: "success", blockNumber: 26_054_266n,
      transactionHash: PILOT_HASH,
      logs: receiptLogs(plan.liquidity),
    });
    publicClient.readContract.mockImplementation(
      async ({address, functionName}: {address: string; functionName: string}): Promise<unknown> => {
        if (functionName === "getPositionLiquidity") return plan.liquidity;
        if (functionName === "ownerOf") return LIQUIDITY_OPERATOR;
        if (functionName === "getSlot0") {
          return [LIVE_SQRT_PRICE, 276_318, 409_700, 375] as const;
        }
        if (functionName === "balanceOf") {
          return address.toLowerCase() === USDC.toLowerCase()
            ? 980_000n * 10n ** 6n
            : 3_420_651n * 10n ** 18n;
        }
        if (functionName === "allowance") {
          return address.toLowerCase() ===
            "0x000000000022d473030f116ddee9f6b43ac78ba3"
            ? ([0n, 0, 0] as const)
            : maxUint256;
        }
        throw new Error(`Unexpected read ${functionName}`);
      },
    );

    render(<LiquidityOperation />);

    expect(await screen.findByText(/Position 416718 spent/i)).toBeInTheDocument();
    expect(screen.getByText("Unlocked")).toBeInTheDocument();
    expect(screen.getByRole("button", {name: /review and submit remainder/i})).toBeEnabled();
  });

  /** `recordedAt` is the time the page wrote the hash; records from before the field existed have none. */
  function storePilot(recordedAt?: number): bigint {
    const plan = buildPilotPlan(LIVE_SQRT_PRICE);
    window.localStorage.setItem(
      `frv:uniswap-v4-liquidity:v1:pilot:${LIQUIDITY_OPERATOR.toLowerCase()}`,
      JSON.stringify({
        version: 1,
        kind: "pilot",
        owner: LIQUIDITY_OPERATOR,
        hash: PILOT_HASH,
        liquidity: plan.liquidity.toString(),
        ...(recordedAt === undefined ? {} : {recordedAt}),
      }),
    );
    return plan.liquidity;
  }

  // CRV-FC10-01: a stored hash was broadcast. Only a receipt that proves the mint or proves a revert
  // may unlock the page; a read that fails proves neither.
  it("keeps the pilot locked as status unknown when the stored receipt cannot be read", async () => {
    storePilot();
    publicClient.getTransactionReceipt.mockRejectedValue(new Error("Block not found on archive node"));

    render(<LiquidityOperation />);

    expect(await screen.findByText(/Block not found on archive node/i)).toBeInTheDocument();
    expect(screen.getByText(/its status could not be confirmed/i)).toBeInTheDocument();
    expect(screen.queryByText(/still pending on chain/i)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
    expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled();
    expect(window.localStorage.getItem(`frv:uniswap-v4-liquidity:v1:pilot:${LIQUIDITY_OPERATOR.toLowerCase()}`)).toContain(PILOT_HASH);
  });

  it.each([
    ["a receipt for another hash", {status: "success", blockNumber: 26_054_266n, transactionHash: `0x${"34".repeat(32)}`}],
    ["a receipt with no canonical status", {status: undefined, transactionHash: PILOT_HASH}],
    ["a receipt with a raw 0x1 status", {status: "0x1", transactionHash: PILOT_HASH}],
  ])("keeps the pilot locked on %s", async (_label, receipt) => {
    const liquidity = storePilot();
    publicClient.getTransactionReceipt.mockResolvedValue({...receipt, logs: receiptLogs(liquidity)});

    render(<LiquidityOperation />);

    expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
    expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled();
  });

  it("keeps the pilot locked when the mint receipt is confirmed but the position read fails", async () => {
    const liquidity = storePilot();
    publicClient.getTransactionReceipt.mockResolvedValue({
      status: "success", blockNumber: 26_054_266n,
      transactionHash: PILOT_HASH,
      logs: receiptLogs(liquidity),
    });
    publicClient.readContract.mockImplementation(async (args: {address: string; functionName: string}) => {
      if (args.functionName === "getPositionLiquidity" || args.functionName === "ownerOf") {
        throw new Error("upstream timeout");
      }
      return defaultReadContract(args);
    });

    render(<LiquidityOperation />);

    expect(await screen.findByText(/upstream timeout/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
    expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled();
  });

  it("keeps a pending stored pilot locked when a later Refresh cannot re-read the balances", async () => {
    storePilot();
    publicClient.getTransactionReceipt.mockRejectedValue(
      Object.assign(new Error("Transaction receipt with hash could not be found."), {
        name: "TransactionReceiptNotFoundError",
      }),
    );

    render(<LiquidityOperation />);
    // First load: the balances are read, so only the pending status keeps the pilot locked.
    expect(await screen.findByText(/still pending confirmation on-chain/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("294.996399")).toBeInTheDocument());
    const refresh = screen.getByRole("button", {name: /^refresh/i});
    await waitFor(() => expect(refresh).toBeEnabled());

    // The receipt answer arrives first, then the balance read fails.
    publicClient.readContract.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error("snapshot read failed");
    });
    fireEvent.click(refresh);
    await waitFor(() => expect(publicClient.readContract).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());

    expect(screen.getByText(/still pending confirmation on-chain/i)).toBeInTheDocument();
    expect(screen.queryByText(/snapshot read failed/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled();
  });

  it("keeps the pilot locked when a successful receipt does not show the planned mint", async () => {
    storePilot();
    publicClient.getTransactionReceipt.mockResolvedValue({
      status: "success", blockNumber: 26_054_266n,
      transactionHash: PILOT_HASH,
      logs: [],
    });

    render(<LiquidityOperation />);

    expect(await screen.findByText(/succeeded on-chain, but its effect could not be verified/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
    expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled();
  });

  it("treats the contract rejecting the position read as an answer, not as status unknown", async () => {
    const liquidity = storePilot();
    publicClient.getTransactionReceipt.mockResolvedValue({
      status: "success", blockNumber: 26_054_266n,
      transactionHash: PILOT_HASH,
      logs: receiptLogs(liquidity),
    });
    publicClient.readContract.mockImplementation(async (args: {address: string; functionName: string}) => {
      if (args.functionName === "ownerOf") {
        throw new BaseError("The position does not exist.", {
          cause: new ContractFunctionRevertedError({abi: [], data: NOT_MINTED_DATA, functionName: "ownerOf"}),
        });
      }
      if (args.functionName === "getPositionLiquidity") return liquidity;
      return defaultReadContract(args);
    });

    render(<LiquidityOperation />);

    expect(await screen.findByText(/The position does not exist/i)).toBeInTheDocument();
    expect(screen.queryByText(/its status could not be confirmed/i)).not.toBeInTheDocument();
  });

  it("keeps a proven pilot proven when its record cannot be saved again", async () => {
    const liquidity = storePilot();
    mockState.failStorageWrites = true;
    publicClient.getTransactionReceipt.mockResolvedValue({
      status: "success", blockNumber: 26_054_266n,
      transactionHash: PILOT_HASH,
      logs: receiptLogs(liquidity),
    });
    publicClient.readContract.mockImplementation(async (args: {address: string; functionName: string}) => {
      if (args.functionName === "getPositionLiquidity") return liquidity;
      if (args.functionName === "ownerOf") return LIQUIDITY_OPERATOR;
      return defaultReadContract(args);
    });

    render(<LiquidityOperation />);

    expect(await screen.findByText(/Position 416718 spent/i)).toBeInTheDocument();
    expect(screen.getByText("Unlocked")).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: /review and submit pilot/i})).not.toBeInTheDocument();
  });

  it("asks the wallet for nothing while the transaction record cannot be saved", async () => {
    const walletClient = {
      transport: {request: vi.fn()},
      signTypedData: vi.fn(),
      sendTransaction: vi.fn(),
      writeContract: vi.fn(),
    };
    mockState.walletClient = walletClient;
    render(<LiquidityOperation />);
    const submit = await screen.findByRole("button", {name: /review and submit pilot/i});
    await waitFor(() => expect(submit).toBeEnabled());

    mockState.failStorageWrites = true;
    fireEvent.click(submit);

    expect(await screen.findByText(/cannot save the record of this transaction/i)).toBeInTheDocument();
    expect(walletClient.signTypedData).not.toHaveBeenCalled();
    expect(walletClient.sendTransaction).not.toHaveBeenCalled();
    expect(walletClient.transport.request).not.toHaveBeenCalled();
  });

  it("unlocks the pilot again only when the stored transaction is proven reverted", async () => {
    storePilot();
    publicClient.getTransactionReceipt.mockResolvedValue({
      status: "reverted",
      transactionHash: PILOT_HASH,
      logs: [],
    });

    render(<LiquidityOperation />);

    expect(await screen.findByText(/pilot transaction reverted on-chain/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeEnabled());
  });

  // Review of the Fix-Check #10 response: viem reports a node's internal error (-32603) as a
  // ContractFunctionRevertedError too. Without revert evidence it is a failed read, not an answer.
  it.each([["Internal error"], ["Upstream RPC unavailable"]])(
    "keeps the pilot locked when the position read fails with the node error %s",
    async (nodeMessage) => {
      const liquidity = storePilot();
      publicClient.getTransactionReceipt.mockResolvedValue({
        status: "success", blockNumber: 26_054_266n,
        transactionHash: PILOT_HASH,
        logs: receiptLogs(liquidity),
      });
      publicClient.readContract.mockImplementation(async (args: {address: string; functionName: string}) => {
        if (args.functionName === "ownerOf") {
          throw new BaseError("The contract function reverted.", {
            cause: new ContractFunctionRevertedError({abi: [], functionName: "ownerOf", message: nodeMessage}),
          });
        }
        if (args.functionName === "getPositionLiquidity") return liquidity;
        return defaultReadContract(args);
      });

      render(<LiquidityOperation />);

      expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
      expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled();
    },
  );

  function storeRemainder(): void {
    window.localStorage.setItem(
      REMAINDER_KEY,
      JSON.stringify({version: 1, kind: "remainder", owner: LIQUIDITY_OPERATOR, hash: REMAINDER_HASH, liquidity: "1000"}),
    );
  }

  // Every stored hash is examined. A by-design answer for step 1 (here a proven revert, which
  // offers the pilot again) must not hide a step 2 hash the chain has not answered for.
  it.each([
    ["has no receipt yet", () => Promise.reject(RECEIPT_NOT_FOUND()), /Remainder mint transaction is still pending confirmation on-chain/i],
    ["cannot be read", () => Promise.reject(new Error("archive node unavailable")), /its status could not be confirmed/i],
  ])("keeps the page locked when the pilot is proven reverted but the stored remainder %s", async (_label, remainderReceipt, lockedText) => {
    storePilot();
    storeRemainder();
    publicClient.getTransactionReceipt.mockImplementation(async ({hash}: {hash: Hex}) => {
      if (hash === PILOT_HASH) return {status: "reverted", transactionHash: PILOT_HASH, logs: []};
      return remainderReceipt();
    });

    render(<LiquidityOperation />);

    expect(await screen.findByText(lockedText)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
    expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled();
    expect(publicClient.getTransactionReceipt).toHaveBeenCalledWith({hash: REMAINDER_HASH});
  });

  // This page learns of another tab's transaction only by reading storage. A record that appears
  // after this page last checked must stop the wallet request, and is then checked here.
  it("asks the wallet for nothing when another tab has recorded a transaction since this page checked", async () => {
    const walletClient = {
      transport: {request: vi.fn()},
      signTypedData: vi.fn(),
      sendTransaction: vi.fn(),
      writeContract: vi.fn(),
    };
    mockState.walletClient = walletClient;
    publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
    render(<LiquidityOperation />);
    const submit = await screen.findByRole("button", {name: /review and submit pilot/i});
    await waitFor(() => expect(submit).toBeEnabled());

    storePilot(); // the other tab's broadcast, with no storage event delivered here
    fireEvent.click(submit);

    expect(await screen.findByText(/Pilot mint transaction is still pending confirmation on-chain/i)).toBeInTheDocument();
    expect(walletClient.signTypedData).not.toHaveBeenCalled();
    expect(walletClient.sendTransaction).not.toHaveBeenCalled();
    expect(walletClient.transport.request).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
    expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled();
    expect(window.localStorage.getItem(PILOT_KEY)).toContain(PILOT_HASH);
  });

  // The operator's explicit way out of a hash this page can never prove (src/lib/liquidityDiscard.ts).
  // The send itself. The Permit2 signature check is stubbed to reach it.
  describe("its own broadcast of the pilot", () => {
    const SENT_HASH = `0x${"e1".repeat(32)}` as Hex;

    function walletThatSends() {
      const walletClient = {
        transport: {request: vi.fn()},
        signTypedData: vi.fn(async () => `0x${"11".repeat(65)}` as Hex),
        sendTransaction: vi.fn(async () => SENT_HASH),
        writeContract: vi.fn(),
      };
      mockState.walletClient = walletClient;
      mockState.recoversTo = LIQUIDITY_OPERATOR;
      publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
      // The wait for the receipt times out: the transaction is out, and nothing is known about it.
      mockState.waitReceipt = async (_client: unknown, args: unknown) => {
        throw new ReceiptStatusUnknownError((args as {hash: Hex}).hash, new Error("timeout"));
      };
      return walletClient;
    }

    async function submitPilot() {
      render(<LiquidityOperation />);
      const submit = await screen.findByRole("button", {name: /review and submit pilot/i});
      await waitFor(() => expect(submit).toBeEnabled());
      fireEvent.click(submit);
    }

    it("records the hash the wallet returns, with the time it was sent, and stays locked on it", async () => {
      const walletClient = walletThatSends();
      await submitPilot();

      expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
      expect(walletClient.sendTransaction).toHaveBeenCalledTimes(1);
      const record = JSON.parse(window.localStorage.getItem(PILOT_KEY)!) as {hash: string; recordedAt: unknown};
      expect(record.hash).toBe(SENT_HASH);
      // The discard's minimum age counts from this time.
      expect(typeof record.recordedAt).toBe("number");
      expect(Math.abs(Date.now() - (record.recordedAt as number))).toBeLessThan(60_000);
      await waitFor(() => expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled());
    });

    // The second storage check, immediately before the wallet is asked to send.
    it("does not send when another tab records a transaction while this page simulates", async () => {
      const walletClient = walletThatSends();
      let finishSimulation: () => void = () => {};
      publicClient.call.mockImplementation(() => new Promise((resolve) => (finishSimulation = () => resolve({}))));
      await submitPilot();
      await waitFor(() => expect(publicClient.call).toHaveBeenCalledTimes(1));
      expect(walletClient.signTypedData).toHaveBeenCalledTimes(1);

      storePilot(); // the other tab's broadcast, with no storage event delivered here
      await act(async () => {
        finishSimulation();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      expect(walletClient.sendTransaction).not.toHaveBeenCalled();
      expect(await screen.findByText(/Pilot mint transaction is still pending confirmation on-chain/i)).toBeInTheDocument();
      expect(window.localStorage.getItem(PILOT_KEY)).toContain(PILOT_HASH);
    });

    it("does not send when storage stops accepting writes while this page simulates", async () => {
      const walletClient = walletThatSends();
      let finishSimulation: () => void = () => {};
      publicClient.call.mockImplementation(() => new Promise((resolve) => (finishSimulation = () => resolve({}))));
      await submitPilot();
      await waitFor(() => expect(publicClient.call).toHaveBeenCalledTimes(1));

      mockState.failStorageWrites = true;
      await act(async () => {
        finishSimulation();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      expect(walletClient.sendTransaction).not.toHaveBeenCalled();
      expect(await screen.findByText(/cannot save the record of this transaction/i)).toBeInTheDocument();
    });
  });

  describe("a node that is behind the mint's block", () => {
    function mintedPilot() {
      const liquidity = buildPilotPlan(LIVE_SQRT_PRICE).liquidity;
      storePilot();
      publicClient.getTransactionReceipt.mockResolvedValue({
        status: "success", blockNumber: HEAD_BLOCK,
        transactionHash: PILOT_HASH,
        logs: receiptLogs(liquidity),
      });
      return liquidity;
    }
    const positionReads = () =>
      publicClient.readContract.mock.calls
        .map(([args]) => args as {functionName: string; blockNumber?: bigint})
        .filter((args) => args.functionName === "getPositionLiquidity" || args.functionName === "ownerOf");

    it("reads the position at the node's newest block, never at latest", async () => {
      const liquidity = mintedPilot();
      publicClient.getBlockNumber.mockResolvedValue(HEAD_BLOCK + 3n);
      publicClient.readContract.mockImplementation(async (args: {address: string; functionName: string}) => {
        if (args.functionName === "getPositionLiquidity") return liquidity;
        if (args.functionName === "ownerOf") return LIQUIDITY_OPERATOR;
        return defaultReadContract(args);
      });
      render(<LiquidityOperation />);

      expect(await screen.findByText(/Position 416718 spent/i)).toBeInTheDocument();
      expect(positionReads()).toHaveLength(2);
      for (const read of positionReads()) expect(read.blockNumber).toBe(HEAD_BLOCK + 3n);
      expect(publicClient.getBlockNumber).toHaveBeenCalledWith({cacheTime: 0});
    });

    it("keeps a minted pilot locked, and reads no position, while the node is one block behind the receipt", async () => {
      mintedPilot();
      publicClient.getBlockNumber.mockResolvedValue(HEAD_BLOCK - 1n);
      // What a node from before the mint would answer: the position does not exist yet.
      publicClient.readContract.mockImplementation(async (args: {address: string; functionName: string}) => {
        if (args.functionName === "getPositionLiquidity") return 0n;
        if (args.functionName === "ownerOf") {
          throw new BaseError("The position does not exist.", {
            cause: new ContractFunctionRevertedError({abi: [], data: NOT_MINTED_DATA, functionName: "ownerOf"}),
          });
        }
        return defaultReadContract(args);
      });
      render(<LiquidityOperation />);

      expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
      expect(screen.getByText(/is not at or after this transaction's block/i)).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
      expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled();
      expect(positionReads()).toHaveLength(0);
      expect(window.localStorage.getItem(PILOT_KEY)).toContain(PILOT_HASH);
    });

    it.each([
      ["the newest block cannot be read", () => publicClient.getBlockNumber.mockRejectedValue(new Error("upstream unavailable"))],
      ["the newest block is not a number", () => publicClient.getBlockNumber.mockResolvedValue(undefined as unknown as bigint)],
      [
        "the receipt has no block number",
        () =>
          publicClient.getTransactionReceipt.mockResolvedValue({
            status: "success",
            transactionHash: PILOT_HASH,
            logs: receiptLogs(buildPilotPlan(LIVE_SQRT_PRICE).liquidity),
          }),
      ],
    ])("keeps a minted pilot locked when %s", async (_label, arrange) => {
      mintedPilot();
      arrange();
      render(<LiquidityOperation />);

      expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
      expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled();
      expect(positionReads()).toHaveLength(0);
    });
  });

  describe("discarding a stored record", () => {
    const TAIL = PILOT_HASH.slice(-6);
    const DISCARDED_KEY = `frv:uniswap-v4-liquidity:v1:discarded:${LIQUIDITY_OPERATOR.toLowerCase()}`;
    const liquidity = () => buildPilotPlan(LIVE_SQRT_PRICE).liquidity;
    const provenReceipt = () => ({
      status: "success", blockNumber: HEAD_BLOCK,
      transactionHash: PILOT_HASH,
      logs: receiptLogs(liquidity()),
    });
    const provenPosition = () =>
      publicClient.readContract.mockImplementation(async (args: {address: string; functionName: string}) => {
        if (args.functionName === "getPositionLiquidity") return liquidity();
        if (args.functionName === "ownerOf") return LIQUIDITY_OPERATOR;
        return defaultReadContract(args);
      });

    /** Locked on a pilot hash that has no receipt: the case the discard exists for. */
    async function lockedOnPendingPilot() {
      storePilot();
      publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
      render(<LiquidityOperation />);
      expect(await screen.findByText(/Pilot mint transaction is still pending confirmation on-chain/i)).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
      return screen.findByRole("button", {name: /discard this record/i});
    }

    /** Locked on a pilot hash whose receipt cannot be read at all. */
    async function lockedOnUnreadablePilot() {
      storePilot();
      publicClient.getTransactionReceipt.mockRejectedValue(new Error("Block not found on archive node"));
      render(<LiquidityOperation />);
      expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
      return screen.findByRole("button", {name: /discard this record/i});
    }

    async function confirmDiscard() {
      fireEvent.change(screen.getByLabelText(/last 6 characters of the hash/i), {target: {value: TAIL}});
      fireEvent.click(screen.getByRole("button", {name: /discard record and unlock/i}));
    }

    it("offers no discard while nothing is stored, or while the stored step is proven", async () => {
      render(<LiquidityOperation />);
      const submit = await screen.findByRole("button", {name: /review and submit pilot/i});
      await waitFor(() => expect(submit).toBeEnabled());
      expect(screen.queryByRole("button", {name: /discard this record/i})).not.toBeInTheDocument();
    });

    it("discards only after the last six characters of the hash are typed, and keeps the hash listed", async () => {
      fireEvent.click(await lockedOnPendingPilot());
      const confirm = screen.getByRole("button", {name: /discard record and unlock/i});
      const input = screen.getByLabelText(/last 6 characters of the hash/i);
      expect(confirm).toBeDisabled();
      fireEvent.change(input, {target: {value: "000000"}});
      expect(confirm).toBeDisabled();
      expect(window.localStorage.getItem(PILOT_KEY)).toContain(PILOT_HASH);

      fireEvent.change(input, {target: {value: ` ${TAIL.toUpperCase()} `}});
      expect(confirm).toBeEnabled();
      fireEvent.click(confirm);

      await waitFor(() => expect(window.localStorage.getItem(PILOT_KEY)).toBeNull());
      await waitFor(() => expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeEnabled());
      expect(screen.queryByText(/still pending confirmation/i)).not.toBeInTheDocument();
      expect(JSON.parse(window.localStorage.getItem(DISCARDED_KEY)!)).toMatchObject([{hash: PILOT_HASH, step: "pilot"}]);
      expect(screen.getByText(/Records discarded by the operator in this browser/i)).toBeInTheDocument();
      expect(screen.getByRole("link", {name: PILOT_HASH})).toHaveAttribute("href", `https://etherscan.io/tx/${PILOT_HASH}`);
    });

    it("cancelling discards nothing", async () => {
      fireEvent.click(await lockedOnPendingPilot());
      fireEvent.change(screen.getByLabelText(/last 6 characters of the hash/i), {target: {value: TAIL}});
      fireEvent.click(screen.getByRole("button", {name: /^cancel$/i}));

      expect(screen.getByRole("button", {name: /discard this record/i})).toBeInTheDocument();
      expect(window.localStorage.getItem(PILOT_KEY)).toContain(PILOT_HASH);
      expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
      expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled();
    });

    it("discards nothing when the check made at confirmation cannot read the receipt, and says so", async () => {
      fireEvent.click(await lockedOnUnreadablePilot());
      await confirmDiscard();

      expect(await screen.findByText(/Nothing was discarded: the check made just now could not read this transaction/i)).toBeInTheDocument();
      expect(window.localStorage.getItem(PILOT_KEY)).toContain(PILOT_HASH);
      expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
      expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled();
      expect(screen.getByRole("button", {name: /discard this record/i})).toBeInTheDocument();
    });

    it("does not discard a record the chain has answered for by the time the operator confirms", async () => {
      fireEvent.click(await lockedOnPendingPilot());
      // The transaction is mined before the operator confirms: the receipt and the position prove it.
      publicClient.getTransactionReceipt.mockResolvedValue(provenReceipt());
      provenPosition();
      await confirmDiscard();

      expect(await screen.findByText(/Position 416718 spent/i)).toBeInTheDocument();
      expect(window.localStorage.getItem(PILOT_KEY)).toContain(PILOT_HASH);
      expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
    });

    it("decides on its own check, not on a refresh that another tab starts meanwhile", async () => {
      fireEvent.click(await lockedOnPendingPilot());
      provenPosition();
      // The check made at confirmation finds the mint, slowly. A refresh started by a storage event
      // while it reads is answered "no receipt" at once.
      let answerConfirmCheck: (receipt: unknown) => void = () => {};
      publicClient.getTransactionReceipt.mockReset();
      publicClient.getTransactionReceipt
        .mockImplementationOnce(() => new Promise((resolve) => (answerConfirmCheck = resolve)))
        .mockRejectedValue(RECEIPT_NOT_FOUND());
      await confirmDiscard();
      await waitFor(() => expect(publicClient.getTransactionReceipt).toHaveBeenCalledTimes(1));
      window.dispatchEvent(new StorageEvent("storage", {key: PILOT_KEY}));
      await waitFor(() => expect(publicClient.getTransactionReceipt.mock.calls.length).toBeGreaterThanOrEqual(2));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(window.localStorage.getItem(PILOT_KEY)).toContain(PILOT_HASH);

      await act(async () => {
        answerConfirmCheck(provenReceipt());
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(window.localStorage.getItem(PILOT_KEY)).toContain(PILOT_HASH);
      expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
    });

    it("decides on its own check when the operator leaves the page while it reads", async () => {
      fireEvent.click(await lockedOnPendingPilot());
      provenPosition();
      let answerConfirmCheck: (receipt: unknown) => void = () => {};
      publicClient.getTransactionReceipt.mockReset();
      publicClient.getTransactionReceipt.mockImplementationOnce(() => new Promise((resolve) => (answerConfirmCheck = resolve)));
      await confirmDiscard();
      await waitFor(() => expect(publicClient.getTransactionReceipt).toHaveBeenCalledTimes(1));
      cleanup();

      answerConfirmCheck(provenReceipt());
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(window.localStorage.getItem(PILOT_KEY)).toContain(PILOT_HASH);
      expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
    });

    it("does not remove a record that replaced the one being discarded while the check was reading", async () => {
      const otherHash = `0x${"5c".repeat(32)}` as Hex;
      fireEvent.click(await lockedOnPendingPilot());
      let answerConfirmCheck: (error: unknown) => void = () => {};
      publicClient.getTransactionReceipt.mockReset();
      publicClient.getTransactionReceipt
        .mockImplementationOnce(() => new Promise((_resolve, reject) => (answerConfirmCheck = reject)))
        .mockRejectedValue(RECEIPT_NOT_FOUND());
      await confirmDiscard();
      await waitFor(() => expect(publicClient.getTransactionReceipt).toHaveBeenCalledTimes(1));
      // Another tab's transaction for the same step takes the record's place.
      window.localStorage.setItem(
        PILOT_KEY,
        JSON.stringify({version: 1, kind: "pilot", owner: LIQUIDITY_OPERATOR, hash: otherHash, liquidity: liquidity().toString()}),
      );

      await act(async () => {
        answerConfirmCheck(RECEIPT_NOT_FOUND());
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(window.localStorage.getItem(PILOT_KEY)).toContain(otherHash);
      expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
    });

    it("does not discard a mint its receipt proves while the position read fails", async () => {
      fireEvent.click(await lockedOnPendingPilot());
      publicClient.getTransactionReceipt.mockResolvedValue(provenReceipt());
      publicClient.readContract.mockImplementation(async (args: {address: string; functionName: string}) => {
        if (args.functionName === "getPositionLiquidity" || args.functionName === "ownerOf") {
          throw new Error("upstream unavailable");
        }
        return defaultReadContract(args);
      });
      await confirmDiscard();

      expect(await screen.findByText(/Nothing was discarded: the check made just now could not read this transaction/i)).toBeInTheDocument();
      expect(window.localStorage.getItem(PILOT_KEY)).toContain(PILOT_HASH);
      expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
      expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled();
    });

    it("discards a record whose receipt succeeded without the planned mint, which no later read can settle", async () => {
      storePilot();
      publicClient.getTransactionReceipt.mockResolvedValue({
        status: "success", blockNumber: HEAD_BLOCK,
        transactionHash: PILOT_HASH,
        logs: [],
      });
      render(<LiquidityOperation />);
      expect(await screen.findByText(/succeeded on-chain, but its effect could not be verified/i)).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
      fireEvent.click(await screen.findByRole("button", {name: /discard this record/i}));
      await confirmDiscard();

      await waitFor(() => expect(window.localStorage.getItem(PILOT_KEY)).toBeNull());
      expect(JSON.parse(window.localStorage.getItem(DISCARDED_KEY)!)).toMatchObject([{hash: PILOT_HASH, step: "pilot"}]);
    });

    // The owner's decision of 6 December 2026: a hash with no receipt may simply be slow, so it
    // is not discardable in its first 30 minutes.
    describe("in the first 30 minutes after the transaction was sent", () => {
      const MINUTE = 60_000;

      it("does not offer the discard for a hash with no receipt, and says from when it will", async () => {
        storePilot(Date.now() - 5 * MINUTE);
        publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
        render(<LiquidityOperation />);

        expect(await screen.findByText(/Pilot mint transaction is still pending confirmation on-chain/i)).toBeInTheDocument();
        await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
        expect(await screen.findByText(/sent less than 30 minutes ago and may still be mined.*can be discarded from \d\d:\d\d UTC/i)).toBeInTheDocument();
        expect(screen.queryByRole("button", {name: /discard this record/i})).not.toBeInTheDocument();
      });

      it("offers it once the record is 30 minutes old, and then discards", async () => {
        storePilot(Date.now() - 31 * MINUTE);
        publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
        render(<LiquidityOperation />);
        await screen.findByText(/Pilot mint transaction is still pending confirmation on-chain/i);
        await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
        fireEvent.click(await screen.findByRole("button", {name: /discard this record/i}));
        await confirmDiscard();

        await waitFor(() => expect(window.localStorage.getItem(PILOT_KEY)).toBeNull());
        expect(JSON.parse(window.localStorage.getItem(DISCARDED_KEY)!)).toMatchObject([{hash: PILOT_HASH, step: "pilot"}]);
      });

      it("refuses at confirmation when its own check finds no receipt, whatever the page showed before", async () => {
        // The page is locked as status unknown (the receipt cannot be read), so the control is
        // offered. By the time the operator confirms, the node answers: there is no receipt.
        storePilot(Date.now() - 5 * MINUTE);
        publicClient.getTransactionReceipt.mockRejectedValue(new Error("Block not found on archive node"));
        render(<LiquidityOperation />);
        expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
        await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
        fireEvent.click(await screen.findByRole("button", {name: /discard this record/i}));
        publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
        await confirmDiscard();

        expect(await screen.findByText(/Nothing was discarded: this transaction was sent less than 30 minutes ago/i)).toBeInTheDocument();
        expect(window.localStorage.getItem(PILOT_KEY)).toContain(PILOT_HASH);
        expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
        expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled();
        expect(screen.queryByRole("button", {name: /discard this record/i})).not.toBeInTheDocument();
      });

      it("still discards a record whose receipt exists and can never be verified: waiting changes nothing for it", async () => {
        storePilot(Date.now() - 5 * MINUTE);
        publicClient.getTransactionReceipt.mockResolvedValue({
          status: "success", blockNumber: HEAD_BLOCK,
          transactionHash: PILOT_HASH,
          logs: [],
        });
        render(<LiquidityOperation />);
        expect(await screen.findByText(/succeeded on-chain, but its effect could not be verified/i)).toBeInTheDocument();
        await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
        fireEvent.click(await screen.findByRole("button", {name: /discard this record/i}));
        await confirmDiscard();

        await waitFor(() => expect(window.localStorage.getItem(PILOT_KEY)).toBeNull());
      });
    });

    it("discards nothing when the list of discarded records cannot be saved, and says so", async () => {
      fireEvent.click(await lockedOnPendingPilot());
      mockState.failStorageWrites = true;
      await confirmDiscard();

      expect(await screen.findByText(/Nothing was discarded: this browser could not save the list of discarded records/i)).toBeInTheDocument();
      expect(window.localStorage.getItem(PILOT_KEY)).toContain(PILOT_HASH);
      expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
      expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled();
    });
  });

  it("re-checks the stored record when another tab changes it, and ignores the storage probe", async () => {
    publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
    render(<LiquidityOperation />);
    const submit = await screen.findByRole("button", {name: /review and submit pilot/i});
    await waitFor(() => expect(submit).toBeEnabled());

    const readsBeforeEvents = publicClient.readContract.mock.calls.length;
    window.dispatchEvent(new StorageEvent("storage", {key: "frv:uniswap-v4-liquidity:v1:write-probe"}));
    window.dispatchEvent(new StorageEvent("storage", {key: "some-other-app"}));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(publicClient.readContract.mock.calls.length).toBe(readsBeforeEvents);

    storePilot();
    window.dispatchEvent(new StorageEvent("storage", {key: PILOT_KEY}));

    expect(await screen.findByText(/Pilot mint transaction is still pending confirmation on-chain/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
    expect(screen.getByRole("button", {name: /review and submit pilot/i})).toBeDisabled();
  });
});
