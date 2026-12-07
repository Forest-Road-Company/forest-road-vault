import {act, fireEvent, render, screen, waitFor} from "@testing-library/react";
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

import {SusdfrLiquidityOperation} from "./SusdfrLiquidityOperation";
import {
  LIQUIDITY_OPERATOR,
  PERMIT2,
  USDC,
  V4_POOL_MANAGER,
  V4_POSITION_MANAGER,
} from "@/lib/uniswapV4Liquidity";
import {
  SUSDFR,
  SUSDFR_INITIAL_SQRT_PRICE_X96,
  SUSDFR_INITIAL_TICK,
  SUSDFR_POOL_ID,
  buildSusdfrSeedPlan,
  type SusdfrReceiptLog,
} from "@/lib/uniswapV4SusdfrLiquidity";

const WRONG_WALLET = "0x1111111111111111111111111111111111111111" as Address;
const SEED_HASH = `0x${"34".repeat(32)}` as Hex;
const WALL_HASH = `0x${"78".repeat(32)}` as Hex;
const SEED_KEY = `frv:uniswap-v4-susdfr-liquidity:v1:seed:${"0x7FDe637d685A5486CCb1B0a8eF658Ad1a08e8337".toLowerCase()}`;
const WALL_KEY = `frv:uniswap-v4-susdfr-liquidity:v1:wall:${"0x7FDe637d685A5486CCb1B0a8eF658Ad1a08e8337".toLowerCase()}`;
// The revert data a burned position's ownerOf returns: Error("NOT_MINTED").
const NOT_MINTED_DATA = encodeErrorResult({
  abi: parseAbi(["error Error(string)"]),
  errorName: "Error",
  args: ["NOT_MINTED"],
});
/** The stub node's newest block, which is also the block the stub receipts were mined in. */
const HEAD_BLOCK = 26_055_708n;
const RECEIPT_NOT_FOUND = () =>
  Object.assign(new Error("Transaction receipt with hash could not be found."), {
    name: "TransactionReceiptNotFoundError",
  });
const mockState = vi.hoisted(() => ({
  connectedAddress: "0x7FDe637d685A5486CCb1B0a8eF658Ad1a08e8337",
  poolSqrtPriceX96: 0n,
  poolTick: 0,
  walletClient: undefined as unknown,
  // Set only by the full-send tests: the address a Permit2 signature is taken to recover to, and
  // the receipt wait's answer. Unset, the real functions run.
  recoversTo: null as string | null,
  waitReceipt: null as null | ((...args: unknown[]) => Promise<unknown>),
  publicClient: {
    getBlock: vi.fn(async () => ({number: 26_055_708n, timestamp: 1_790_352_500n})),
    // The newest block the node reports. Reads that decide a mined transaction are pinned to it.
    getBlockNumber: vi.fn(async (): Promise<bigint> => 26_055_708n),
    getTransactionReceipt: vi.fn(),
    readContract: vi.fn(),
    call: vi.fn(async (): Promise<unknown> => ({})),
    request: vi.fn(),
  },
}));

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
    sUSDfr: "0xAF559d1D59B33ca4b950AB2091372Af8a773E234",
  },
  EXPLORER_BASE_URL: "https://etherscan.io",
}));

vi.mock("@/components/app/ConnectControl", () => ({
  ConnectControl: () => <div>Connected wallet control</div>,
}));

vi.mock("wagmi", () => ({
  useAccount: () => ({
    address: mockState.connectedAddress,
    chainId: 1,
    isConnected: true,
  }),
  usePublicClient: () => mockState.publicClient,
  useWalletClient: () => ({data: mockState.walletClient}),
}));

const TRANSFER_ABI = parseAbi([
  "event Transfer(address indexed from,address indexed to,uint256 value)",
]);
const POOL_EVENTS = parseAbi([
  "event Initialize(bytes32 indexed id,address indexed currency0,address indexed currency1,uint24 fee,int24 tickSpacing,address hooks,uint160 sqrtPriceX96,int24 tick)",
  "event ModifyLiquidity(bytes32 indexed id,address indexed sender,int24 tickLower,int24 tickUpper,int256 liquidityDelta,bytes32 salt)",
]);
const ZERO = "0x0000000000000000000000000000000000000000" as Address;

function seedReceiptLogs(): SusdfrReceiptLog[] {
  const plan = buildSusdfrSeedPlan(0n);
  const transfer = (token: Address, amount: bigint): SusdfrReceiptLog => ({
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
      address: V4_POOL_MANAGER,
      topics: encodeEventTopics({
        abi: POOL_EVENTS,
        eventName: "Initialize",
        args: {id: SUSDFR_POOL_ID, currency0: USDC, currency1: SUSDFR},
      }) as unknown as readonly [Hex, ...Hex[]],
      data: encodeAbiParameters(
        parseAbiParameters(
          "uint24 fee,int24 tickSpacing,address hooks,uint160 sqrtPriceX96,int24 tick",
        ),
        [375, 4, ZERO, SUSDFR_INITIAL_SQRT_PRICE_X96, SUSDFR_INITIAL_TICK],
      ),
    },
    {
      address: V4_POSITION_MANAGER,
      topics: [
        keccak256(toHex("Transfer(address,address,uint256)")),
        pad(ZERO, {size: 32}),
        pad(LIQUIDITY_OPERATOR, {size: 32}),
        pad(toHex(991n), {size: 32}),
      ],
      data: "0x",
    },
    {
      address: V4_POOL_MANAGER,
      topics: encodeEventTopics({
        abi: POOL_EVENTS,
        eventName: "ModifyLiquidity",
        args: {id: SUSDFR_POOL_ID, sender: V4_POSITION_MANAGER},
      }) as unknown as readonly [Hex, ...Hex[]],
      data: encodeAbiParameters(
        parseAbiParameters(
          "int24 tickLower,int24 tickUpper,int256 liquidityDelta,bytes32 salt",
        ),
        [plan.tickLower, plan.tickUpper, plan.liquidity, pad(toHex(1n), {size: 32})],
      ),
    },
    transfer(USDC, plan.expectedUsdc),
    transfer(SUSDFR, plan.expectedSusdfr),
  ];
}

beforeEach(() => {
  mockState.connectedAddress = LIQUIDITY_OPERATOR;
  mockState.poolSqrtPriceX96 = 0n;
  mockState.poolTick = 0;
  mockState.walletClient = undefined;
  mockState.recoversTo = null;
  mockState.waitReceipt = null;
  mockState.publicClient.getTransactionReceipt.mockReset();
  mockState.publicClient.getBlockNumber.mockReset();
  mockState.publicClient.getBlockNumber.mockImplementation(async () => HEAD_BLOCK);
  mockState.publicClient.readContract.mockReset();
  mockState.publicClient.readContract.mockImplementation(
    async ({address, functionName}: {address: string; functionName: string}): Promise<unknown> => {
      if (functionName === "getSlot0") {
        return [mockState.poolSqrtPriceX96, mockState.poolTick, 0, 375] as const;
      }
      if (functionName === "balanceOf") {
        return address.toLowerCase() === USDC.toLowerCase()
          ? 641_012n * 10n ** 6n
          : 437_116n * 10n ** 24n;
      }
      if (functionName === "allowance") {
        return address.toLowerCase() === PERMIT2.toLowerCase()
          ? ([0n, 0, 0] as const)
          : maxUint256;
      }
      if (functionName === "getPositionLiquidity") return buildSusdfrSeedPlan(0n).liquidity;
      if (functionName === "ownerOf") return LIQUIDITY_OPERATOR;
      throw new Error(`Unexpected read ${functionName}`);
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
      setItem: (key: string, value: string) => values.set(key, value),
    },
  });
  window.localStorage.clear();
});

afterEach(() => vi.clearAllMocks());

describe("the USDC/sUSDfr treasury operation", () => {
  it("shows the deterministic seed and keeps the wall locked", async () => {
    render(<SusdfrLiquidityOperation />);
    expect(await screen.findByText("Initialize + 50 USDC seed")).toBeInTheDocument();
    expect(screen.getByText("104.307831")).toBeInTheDocument();
    // The heading is static; the button enables once the balances and allowances have loaded.
    const seed = screen.getByRole("button", {name: /review and initialize seed/i});
    await waitFor(() => expect(seed).toBeEnabled());
    expect(screen.getByText("Complete and verify step 1 first.")).toBeInTheDocument();
  });

  it("refuses every write from a wallet other than the approved treasury", async () => {
    mockState.connectedAddress = WRONG_WALLET;
    render(<SusdfrLiquidityOperation />);
    expect(await screen.findByText(/Wrong wallet connected/i)).toBeInTheDocument();
    expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeDisabled();
  });

  it("locks an initialized pool when no verified local seed exists", async () => {
    mockState.poolSqrtPriceX96 = SUSDFR_INITIAL_SQRT_PRICE_X96;
    mockState.poolTick = SUSDFR_INITIAL_TICK;
    render(<SusdfrLiquidityOperation />);
    expect(await screen.findByText(/already initialized but this browser has no verified seed receipt/i)).toBeInTheDocument();
    expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeDisabled();
  });

  it("unlocks the 249,950 USDC wall only after re-verifying the seed receipt", async () => {
    const plan = buildSusdfrSeedPlan(0n);
    mockState.poolSqrtPriceX96 = SUSDFR_INITIAL_SQRT_PRICE_X96;
    mockState.poolTick = SUSDFR_INITIAL_TICK;
    window.localStorage.setItem(
      `frv:uniswap-v4-susdfr-liquidity:v1:seed:${LIQUIDITY_OPERATOR.toLowerCase()}`,
      JSON.stringify({
        version: 1,
        kind: "seed",
        owner: LIQUIDITY_OPERATOR,
        hash: SEED_HASH,
        liquidity: plan.liquidity.toString(),
      }),
    );
    mockState.publicClient.getTransactionReceipt.mockResolvedValue({
      status: "success", blockNumber: 26_055_708n,
      transactionHash: SEED_HASH,
      logs: seedReceiptLogs(),
    });
    render(<SusdfrLiquidityOperation />);

    expect(await screen.findByText(/Position 991 confirmed/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByText("249,950")).toHaveLength(2));
    expect(screen.getByText("Unlocked")).toBeInTheDocument();
    expect(screen.getByRole("button", {name: /review and submit USDC wall/i})).toBeEnabled();
  });

  /** `recordedAt` is the time the page wrote the hash; records from before the field existed have none. */
  function storeSeed(recordedAt?: number): void {
    window.localStorage.setItem(
      `frv:uniswap-v4-susdfr-liquidity:v1:seed:${LIQUIDITY_OPERATOR.toLowerCase()}`,
      JSON.stringify({
        version: 1,
        kind: "seed",
        owner: LIQUIDITY_OPERATOR,
        hash: SEED_HASH,
        liquidity: buildSusdfrSeedPlan(0n).liquidity.toString(),
        ...(recordedAt === undefined ? {} : {recordedAt}),
      }),
    );
  }

  // CRV-FC10-01: a stored hash was broadcast. Only a receipt that proves the mint or proves a revert
  // may unlock the page; a read that fails proves neither.
  it("keeps the seed locked as status unknown when the stored receipt cannot be read", async () => {
    storeSeed();
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(new Error("Block not found on archive node"));
    render(<SusdfrLiquidityOperation />);

    expect(await screen.findByText(/Block not found on archive node/i)).toBeInTheDocument();
    expect(screen.getByText(/its status could not be confirmed/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
    expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeDisabled();
  });

  it("keeps the seed locked on a receipt with no canonical status", async () => {
    storeSeed();
    mockState.publicClient.getTransactionReceipt.mockResolvedValue({
      status: undefined,
      transactionHash: SEED_HASH,
      logs: seedReceiptLogs(),
    });
    render(<SusdfrLiquidityOperation />);

    expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: /^refresh/i})).toBeEnabled());
    expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeDisabled();
  });

  it("keeps a pending stored seed locked when a later Refresh cannot re-read the balances", async () => {
    storeSeed();
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(
      Object.assign(new Error("Transaction receipt with hash could not be found."), {
        name: "TransactionReceiptNotFoundError",
      }),
    );
    render(<SusdfrLiquidityOperation />);
    // First load: the balances are read, so only the pending status keeps the seed locked.
    expect(await screen.findByText(/still pending confirmation on-chain/i)).toBeInTheDocument();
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

    expect(screen.getByText(/still pending confirmation on-chain/i)).toBeInTheDocument();
    expect(screen.queryByText(/snapshot read failed/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeDisabled();
  });

  it("keeps the seed locked when a successful receipt does not show the planned mint", async () => {
    storeSeed();
    mockState.publicClient.getTransactionReceipt.mockResolvedValue({
      status: "success", blockNumber: 26_055_708n,
      transactionHash: SEED_HASH,
      logs: [],
    });
    render(<SusdfrLiquidityOperation />);

    expect(await screen.findByText(/succeeded on-chain, but its effect could not be verified/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
    expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeDisabled();
  });

  // Review of the Fix-Check #10 response: viem reports a node's internal error (-32603) as a
  // ContractFunctionRevertedError too. Without revert evidence it is a failed read, not an answer.
  function seedPositionReadFails(cause: ContractFunctionRevertedError): void {
    storeSeed();
    mockState.publicClient.getTransactionReceipt.mockResolvedValue({
      status: "success", blockNumber: 26_055_708n,
      transactionHash: SEED_HASH,
      logs: seedReceiptLogs(),
    });
    const defaultRead = mockState.publicClient.readContract.getMockImplementation()!;
    mockState.publicClient.readContract.mockImplementation(async (args: {address: string; functionName: string}) => {
      if (args.functionName === "ownerOf") throw new BaseError("The position read was rejected.", {cause});
      return defaultRead(args);
    });
  }

  it.each([["Internal error"], ["Upstream RPC unavailable"]])(
    "keeps the seed locked when the position read fails with the node error %s",
    async (nodeMessage) => {
      seedPositionReadFails(new ContractFunctionRevertedError({abi: [], functionName: "ownerOf", message: nodeMessage}));
      render(<SusdfrLiquidityOperation />);

      expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
      expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeDisabled();
    },
  );

  it("treats the contract rejecting the position read as an answer, not as status unknown", async () => {
    seedPositionReadFails(new ContractFunctionRevertedError({abi: [], data: NOT_MINTED_DATA, functionName: "ownerOf"}));
    render(<SusdfrLiquidityOperation />);

    expect(await screen.findByText(/The position read was rejected/i)).toBeInTheDocument();
    expect(screen.queryByText(/its status could not be confirmed/i)).not.toBeInTheDocument();
  });

  function storeWall(): void {
    window.localStorage.setItem(
      WALL_KEY,
      JSON.stringify({version: 1, kind: "wall", owner: LIQUIDITY_OPERATOR, hash: WALL_HASH, liquidity: "1000"}),
    );
  }

  // Every stored hash is examined. Without a verified seed the wall's receipt cannot be checked
  // against a plan, but its hash must still keep the page locked until the chain answers for it.
  it.each([
    ["has no receipt yet", () => Promise.reject(RECEIPT_NOT_FOUND()), /Buy-wall mint transaction is still pending confirmation on-chain/i],
    ["cannot be read", () => Promise.reject(new Error("archive node unavailable")), /its status could not be confirmed/i],
    [
      "succeeded but cannot be checked against a seed",
      () => Promise.resolve({status: "success", blockNumber: 26_055_708n, transactionHash: WALL_HASH, logs: []}),
      /succeeded on-chain, but its effect could not be verified/i,
    ],
  ])("keeps the page locked when the seed is proven reverted but the stored wall %s", async (_label, wallReceipt, lockedText) => {
    storeSeed();
    storeWall();
    mockState.publicClient.getTransactionReceipt.mockImplementation(async ({hash}: {hash: Hex}) => {
      if (hash === SEED_HASH) return {status: "reverted", transactionHash: SEED_HASH, logs: []};
      return wallReceipt();
    });
    render(<SusdfrLiquidityOperation />);

    expect(await screen.findByText(lockedText)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
    expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeDisabled();
    expect(mockState.publicClient.getTransactionReceipt).toHaveBeenCalledWith({hash: WALL_HASH});
  });

  it("keeps the page locked on a stored wall hash when no seed record exists at all", async () => {
    storeWall();
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
    render(<SusdfrLiquidityOperation />);

    expect(await screen.findByText(/Buy-wall mint transaction is still pending confirmation on-chain/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
    expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeDisabled();
  });

  it("offers the seed again when both the seed and the wall are proven reverted", async () => {
    storeSeed();
    storeWall();
    mockState.publicClient.getTransactionReceipt.mockImplementation(async ({hash}: {hash: Hex}) => ({
      status: "reverted",
      transactionHash: hash,
      logs: [],
    }));
    render(<SusdfrLiquidityOperation />);

    expect(await screen.findByText(/seed transaction reverted on-chain/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeEnabled());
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
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
    render(<SusdfrLiquidityOperation />);
    const submit = await screen.findByRole("button", {name: /review and initialize seed/i});
    await waitFor(() => expect(submit).toBeEnabled());

    storeSeed(); // the other tab's broadcast, with no storage event delivered here
    fireEvent.click(submit);

    expect(await screen.findByText(/Seed mint transaction is still pending confirmation on-chain/i)).toBeInTheDocument();
    expect(walletClient.signTypedData).not.toHaveBeenCalled();
    expect(walletClient.sendTransaction).not.toHaveBeenCalled();
    expect(walletClient.transport.request).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
    expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeDisabled();
    expect(window.localStorage.getItem(SEED_KEY)).toContain(SEED_HASH);
  });

  // The operator's explicit way out of a hash this page can never prove (src/lib/liquidityDiscard.ts).
  const DISCARDED_KEY = `frv:uniswap-v4-susdfr-liquidity:v1:discarded:${LIQUIDITY_OPERATOR.toLowerCase()}`;
  const provenSeedReceipt = () => ({
    status: "success", blockNumber: HEAD_BLOCK,
    transactionHash: SEED_HASH,
    logs: seedReceiptLogs(),
  });
  const positionReads = () =>
    mockState.publicClient.readContract.mock.calls
      .map(([args]) => args as {functionName: string; blockNumber?: bigint})
      .filter((args) => args.functionName === "getPositionLiquidity" || args.functionName === "ownerOf");

  /** Locked on a seed hash that has no receipt: the case the discard exists for. */
  async function openDiscardOnPendingSeed() {
    storeSeed();
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
    render(<SusdfrLiquidityOperation />);
    expect(await screen.findByText(/Seed mint transaction is still pending confirmation on-chain/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
    fireEvent.click(await screen.findByRole("button", {name: /discard this record/i}));
  }

  function confirmDiscard(hash: Hex = SEED_HASH) {
    fireEvent.change(screen.getByLabelText(/last 6 characters of the hash/i), {target: {value: hash.slice(-6)}});
    fireEvent.click(screen.getByRole("button", {name: /discard record and unlock/i}));
  }

  it("discards a stored record only after the last six characters of its hash are typed", async () => {
    await openDiscardOnPendingSeed();
    const confirm = screen.getByRole("button", {name: /discard record and unlock/i});
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/last 6 characters of the hash/i), {target: {value: "abcdef"}});
    expect(confirm).toBeDisabled();
    confirmDiscard();

    await waitFor(() => expect(window.localStorage.getItem(SEED_KEY)).toBeNull());
    await waitFor(() => expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeEnabled());
    expect(JSON.parse(window.localStorage.getItem(DISCARDED_KEY)!)).toMatchObject([{hash: SEED_HASH, step: "seed"}]);
    expect(screen.getByRole("link", {name: SEED_HASH})).toBeInTheDocument();
  });

  it("discards nothing when the check made at confirmation cannot read the receipt, and says so", async () => {
    storeSeed();
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(new Error("Block not found on archive node"));
    render(<SusdfrLiquidityOperation />);
    expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
    fireEvent.click(await screen.findByRole("button", {name: /discard this record/i}));
    confirmDiscard();

    expect(await screen.findByText(/Nothing was discarded: the check made just now could not read this transaction/i)).toBeInTheDocument();
    expect(window.localStorage.getItem(SEED_KEY)).toContain(SEED_HASH);
    expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
    expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeDisabled();
  });

  it("does not discard a record the chain has answered for by the time the operator confirms", async () => {
    await openDiscardOnPendingSeed();
    // The transaction is mined before the operator confirms: the receipt and the position prove it.
    mockState.publicClient.getTransactionReceipt.mockResolvedValue(provenSeedReceipt());
    confirmDiscard();

    expect(await screen.findByText(/Position 991 confirmed/i)).toBeInTheDocument();
    expect(window.localStorage.getItem(SEED_KEY)).toContain(SEED_HASH);
    expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
  });

  it("decides a discard on its own check, not on a refresh that another tab starts meanwhile", async () => {
    await openDiscardOnPendingSeed();
    let answerConfirmCheck: (receipt: unknown) => void = () => {};
    mockState.publicClient.getTransactionReceipt.mockReset();
    mockState.publicClient.getTransactionReceipt
      .mockImplementationOnce(() => new Promise((resolve) => (answerConfirmCheck = resolve)))
      .mockRejectedValue(RECEIPT_NOT_FOUND());
    confirmDiscard();
    await waitFor(() => expect(mockState.publicClient.getTransactionReceipt).toHaveBeenCalledTimes(1));
    window.dispatchEvent(new StorageEvent("storage", {key: SEED_KEY}));
    await waitFor(() => expect(mockState.publicClient.getTransactionReceipt.mock.calls.length).toBeGreaterThanOrEqual(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(window.localStorage.getItem(SEED_KEY)).toContain(SEED_HASH);

    await act(async () => {
      answerConfirmCheck(provenSeedReceipt());
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(window.localStorage.getItem(SEED_KEY)).toContain(SEED_HASH);
    expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
  });

  // The owner's decision of 6 December 2026: a hash with no receipt is not discardable in its first
  // 30 minutes.
  it("does not offer the discard for a seed sent five minutes ago that has no receipt", async () => {
    storeSeed(Date.now() - 5 * 60_000);
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
    render(<SusdfrLiquidityOperation />);

    expect(await screen.findByText(/Seed mint transaction is still pending confirmation on-chain/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
    expect(await screen.findByText(/sent less than 30 minutes ago and may still be mined.*can be discarded from \d\d:\d\d UTC/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: /discard this record/i})).not.toBeInTheDocument();
  });

  it("refuses a discard at confirmation when its own check finds no receipt for a seed sent five minutes ago", async () => {
    storeSeed(Date.now() - 5 * 60_000);
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(new Error("Block not found on archive node"));
    render(<SusdfrLiquidityOperation />);
    expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
    fireEvent.click(await screen.findByRole("button", {name: /discard this record/i}));
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
    confirmDiscard();

    expect(await screen.findByText(/Nothing was discarded: this transaction was sent less than 30 minutes ago/i)).toBeInTheDocument();
    expect(window.localStorage.getItem(SEED_KEY)).toContain(SEED_HASH);
    expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
  });

  it("does not discard a stored wall while the seed's own stored hash is unsettled", async () => {
    storeSeed();
    storeWall();
    // The seed has no receipt yet. The wall's receipt succeeded but cannot be checked without a
    // verified seed, so the page locks on the wall. The next check may verify both.
    mockState.publicClient.getTransactionReceipt.mockImplementation(async ({hash}: {hash: Hex}) => {
      if (hash === SEED_HASH) throw RECEIPT_NOT_FOUND();
      return {status: "success", blockNumber: HEAD_BLOCK, transactionHash: WALL_HASH, logs: []};
    });
    render(<SusdfrLiquidityOperation />);
    expect(await screen.findByText(/succeeded on-chain, but its effect could not be verified/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
    fireEvent.click(await screen.findByRole("button", {name: /discard this record/i}));
    confirmDiscard(WALL_HASH);

    expect(await screen.findByText(/Nothing was discarded: the check made just now could not read this transaction/i)).toBeInTheDocument();
    expect(window.localStorage.getItem(SEED_KEY)).toContain(SEED_HASH);
    expect(window.localStorage.getItem(WALL_KEY)).toContain(WALL_HASH);
    expect(window.localStorage.getItem(DISCARDED_KEY)).toBeNull();
  });

  it("discards a stored wall that cannot be verified once no seed hash is unsettled", async () => {
    storeSeed();
    storeWall();
    // The seed is proven reverted; the wall's receipt succeeded and can never be checked against it.
    mockState.publicClient.getTransactionReceipt.mockImplementation(async ({hash}: {hash: Hex}) => {
      if (hash === SEED_HASH) return {status: "reverted", transactionHash: SEED_HASH, logs: []};
      return {status: "success", blockNumber: HEAD_BLOCK, transactionHash: WALL_HASH, logs: []};
    });
    render(<SusdfrLiquidityOperation />);
    expect(await screen.findByText(/succeeded on-chain, but its effect could not be verified/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
    fireEvent.click(await screen.findByRole("button", {name: /discard this record/i}));
    confirmDiscard(WALL_HASH);

    await waitFor(() => expect(window.localStorage.getItem(WALL_KEY)).toBeNull());
    expect(JSON.parse(window.localStorage.getItem(DISCARDED_KEY)!)).toMatchObject([{hash: WALL_HASH, step: "wall"}]);
  });

  // A node that has not seen the mint's block reports the position as absent. Read at "latest" that
  // looked like "gone" and released a hash its receipt had just proven.
  it("reads the seed position at the node's newest block, never at latest", async () => {
    storeSeed();
    mockState.poolSqrtPriceX96 = SUSDFR_INITIAL_SQRT_PRICE_X96;
    mockState.poolTick = SUSDFR_INITIAL_TICK;
    mockState.publicClient.getTransactionReceipt.mockResolvedValue(provenSeedReceipt());
    mockState.publicClient.getBlockNumber.mockResolvedValue(HEAD_BLOCK + 2n);
    render(<SusdfrLiquidityOperation />);

    expect(await screen.findByText(/Position 991 confirmed/i)).toBeInTheDocument();
    expect(positionReads().length).toBeGreaterThanOrEqual(2);
    for (const read of positionReads()) expect(read.blockNumber).toBe(HEAD_BLOCK + 2n);
    expect(mockState.publicClient.getBlockNumber).toHaveBeenCalledWith({cacheTime: 0});
  });

  it("keeps a minted seed locked, and reads no position, while the node is one block behind the receipt", async () => {
    storeSeed();
    mockState.publicClient.getTransactionReceipt.mockResolvedValue(provenSeedReceipt());
    mockState.publicClient.getBlockNumber.mockResolvedValue(HEAD_BLOCK - 1n);
    render(<SusdfrLiquidityOperation />);

    expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
    expect(screen.getByText(/is not at or after this transaction's block/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
    expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeDisabled();
    expect(positionReads()).toHaveLength(0);
    expect(window.localStorage.getItem(SEED_KEY)).toContain(SEED_HASH);
  });

  // The reads that follow this page's own send. The Permit2 signature check is stubbed to reach them.
  describe("its own broadcast of the seed", () => {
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
      mockState.publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
      mockState.waitReceipt = async () => ({status: "success", blockNumber: HEAD_BLOCK, transactionHash: SENT_HASH, logs: seedReceiptLogs()});
      return walletClient;
    }

    async function submitSeed() {
      render(<SusdfrLiquidityOperation />);
      const submit = await screen.findByRole("button", {name: /review and initialize seed/i});
      await waitFor(() => expect(submit).toBeEnabled());
      fireEvent.click(submit);
    }

    it("confirms the seed from position reads made at the node's newest block", async () => {
      const walletClient = walletThatSends();
      mockState.publicClient.getBlockNumber.mockResolvedValue(HEAD_BLOCK + 1n);
      await submitSeed();

      await waitFor(() => expect(walletClient.sendTransaction).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(positionReads()).toHaveLength(2));
      for (const read of positionReads()) expect(read.blockNumber).toBe(HEAD_BLOCK + 1n);
      await waitFor(() => expect(JSON.parse(window.localStorage.getItem(SEED_KEY)!)).toMatchObject({hash: SENT_HASH, tokenId: "991"}));
      // The record carries the time it was written, which the discard's minimum age counts from.
      const recordedAt: unknown = JSON.parse(window.localStorage.getItem(SEED_KEY)!).recordedAt;
      expect(typeof recordedAt).toBe("number");
      expect(Math.abs(Date.now() - (recordedAt as number))).toBeLessThan(60_000);
      expect(screen.queryByText(/its status could not be confirmed/i)).not.toBeInTheDocument();
    });

    it("stays status unknown, with the record kept, when the node is behind the receipt it just returned", async () => {
      const walletClient = walletThatSends();
      mockState.publicClient.getBlockNumber.mockResolvedValue(HEAD_BLOCK - 1n);
      await submitSeed();

      expect(await screen.findByText(/its status could not be confirmed/i)).toBeInTheDocument();
      expect(walletClient.sendTransaction).toHaveBeenCalledTimes(1);
      expect(positionReads()).toHaveLength(0);
      expect(window.localStorage.getItem(SEED_KEY)).toContain(SENT_HASH);
      expect(JSON.parse(window.localStorage.getItem(SEED_KEY)!).tokenId).toBeUndefined();
      await waitFor(() => expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeDisabled());
    });
  });

  // A stored hash was broadcast whatever its record says. One whose liquidity is not this build's
  // plan cannot be checked against the plan, so only its proven revert releases the step.
  describe("a stored hash whose liquidity is outside this build's plan", () => {
    function storeSeedOutsidePlan(): void {
      window.localStorage.setItem(
        SEED_KEY,
        JSON.stringify({version: 1, kind: "seed", owner: LIQUIDITY_OPERATOR, hash: SEED_HASH, liquidity: "12345"}),
      );
    }

    it.each([
      ["has no receipt yet", () => Promise.reject(RECEIPT_NOT_FOUND()), /Seed mint transaction is still pending confirmation on-chain/i],
      ["cannot be read", () => Promise.reject(new Error("archive node unavailable")), /its status could not be confirmed/i],
      [
        "succeeded",
        () => Promise.resolve({status: "success", blockNumber: HEAD_BLOCK, transactionHash: SEED_HASH, logs: seedReceiptLogs()}),
        /succeeded on-chain, but its effect could not be verified/i,
      ],
    ])("is looked up, and keeps the page locked when it %s", async (_label, receipt, lockedText) => {
      storeSeedOutsidePlan();
      mockState.publicClient.getTransactionReceipt.mockImplementation(receipt);
      render(<SusdfrLiquidityOperation />);

      expect(await screen.findByText(lockedText)).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
      expect(mockState.publicClient.getTransactionReceipt).toHaveBeenCalledWith({hash: SEED_HASH});
      expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeDisabled();
      expect(window.localStorage.getItem(SEED_KEY)).toContain(SEED_HASH);
    });

    it("is released only by its proven revert", async () => {
      storeSeedOutsidePlan();
      mockState.publicClient.getTransactionReceipt.mockResolvedValue({status: "reverted", transactionHash: SEED_HASH, logs: []});
      render(<SusdfrLiquidityOperation />);

      expect(await screen.findByText(/seed transaction reverted on-chain/i)).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeEnabled());
    });

    it("keeps a wall outside the plan locked although the seed is verified", async () => {
      storeSeed();
      storeWall();
      mockState.poolSqrtPriceX96 = SUSDFR_INITIAL_SQRT_PRICE_X96;
      mockState.poolTick = SUSDFR_INITIAL_TICK;
      mockState.publicClient.getTransactionReceipt.mockImplementation(async ({hash}: {hash: Hex}) => {
        if (hash === SEED_HASH) return provenSeedReceipt();
        return {status: "success", blockNumber: HEAD_BLOCK, transactionHash: WALL_HASH, logs: []};
      });
      render(<SusdfrLiquidityOperation />);

      expect(await screen.findByText(/succeeded on-chain, but its effect could not be verified/i)).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
      expect(mockState.publicClient.getTransactionReceipt).toHaveBeenCalledWith({hash: WALL_HASH});
      expect(screen.getByRole("button", {name: /review and submit USDC wall/i})).toBeDisabled();
    });
  });

  it("offers no discard while nothing is stored", async () => {
    render(<SusdfrLiquidityOperation />);
    const submit = await screen.findByRole("button", {name: /review and initialize seed/i});
    await waitFor(() => expect(submit).toBeEnabled());
    expect(screen.queryByRole("button", {name: /discard this record/i})).not.toBeInTheDocument();
  });

  it("re-checks the stored record when another tab changes it, and ignores the storage probe", async () => {
    mockState.publicClient.getTransactionReceipt.mockRejectedValue(RECEIPT_NOT_FOUND());
    render(<SusdfrLiquidityOperation />);
    const submit = await screen.findByRole("button", {name: /review and initialize seed/i});
    await waitFor(() => expect(submit).toBeEnabled());

    const readsBeforeEvents = mockState.publicClient.readContract.mock.calls.length;
    window.dispatchEvent(new StorageEvent("storage", {key: "frv:uniswap-v4-susdfr-liquidity:v1:write-probe"}));
    window.dispatchEvent(new StorageEvent("storage", {key: "some-other-app"}));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockState.publicClient.readContract.mock.calls.length).toBe(readsBeforeEvents);

    storeSeed();
    window.dispatchEvent(new StorageEvent("storage", {key: SEED_KEY}));

    expect(await screen.findByText(/Seed mint transaction is still pending confirmation on-chain/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", {name: "Refresh checks"})).toBeEnabled());
    expect(screen.getByRole("button", {name: /review and initialize seed/i})).toBeDisabled();
  });
});
