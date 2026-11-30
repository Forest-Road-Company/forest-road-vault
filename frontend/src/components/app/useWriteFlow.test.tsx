import {act, cleanup, renderHook, waitFor} from "@testing-library/react";
import {parseAbi} from "viem";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {useWriteFlow} from "@/components/app/useWriteFlow";
import {assertMarketQuoteCurrent} from "@/lib/morphoMarketProjection";

const OWNER = "0x1111111111111111111111111111111111111111" as const;
const ASSET_ADDRESS = "0x2222222222222222222222222222222222222222" as const;
const HASH = `0x${"ab".repeat(32)}` as `0x${string}`;
const ABI = parseAbi(["function transfer(address,uint256) returns (bool)"]);
const INPUT = {address: ASSET_ADDRESS, abi: ABI, functionName: "transfer", args: [OWNER, 1n], keepPendingUntilReceipt: true};

const harness = vi.hoisted(() => ({
  address: "0x1111111111111111111111111111111111111111" as `0x${string}` | undefined,
  request: vi.fn(),
  simulate: vi.fn(),
  estimate: vi.fn(),
  write: vi.fn(),
  wait: vi.fn(),
  invalidate: vi.fn(),
  probe: vi.fn(),
}));

vi.mock("@/config/contracts", () => ({IS_LOCAL_FORK: false}));
vi.mock("@/lib/wagmi", () => ({EXPECTED_CHAIN: {id: 11155111}}));
vi.mock("@/lib/rpcAlignment", () => ({probeRpcAlignment: harness.probe}));
vi.mock("@tanstack/react-query", () => ({useQueryClient: () => ({invalidateQueries: harness.invalidate})}));
vi.mock("wagmi/actions", () => ({getConnection: () => ({address: harness.address})}));
vi.mock("wagmi", () => ({
  useAccount: () => ({address: harness.address}),
  useConfig: () => ({}),
  usePublicClient: () => ({
    request: harness.request,
    simulateContract: harness.simulate,
    estimateContractGas: harness.estimate,
    waitForTransactionReceipt: harness.wait,
  }),
  useWalletClient: () => ({data: {transport: {request: harness.request}}}),
  useWriteContract: () => ({writeContractAsync: harness.write}),
}));

beforeEach(() => {
  harness.address = OWNER;
  for (const call of [harness.request, harness.simulate, harness.estimate, harness.write, harness.wait, harness.invalidate, harness.probe]) {
    call.mockReset();
  }
  harness.probe.mockResolvedValue({aligned: true, blockNumber: 1n, blockHash: HASH});
  harness.simulate.mockResolvedValue({request: {address: ASSET_ADDRESS, abi: ABI, functionName: "transfer", args: [OWNER, 1n]}});
  harness.estimate.mockResolvedValue(500_000n);
  harness.write.mockResolvedValue(HASH);
  harness.invalidate.mockResolvedValue(undefined);
});

describe("Morpho quote guard at the actual wallet handoff", () => {
  it("includes the cold relief rebuild allowance in the transaction sent to the wallet", async () => {
    harness.wait.mockResolvedValue({status: "success", transactionHash: HASH});
    const {result} = renderHook(() => useWriteFlow());
    await act(async () => {await result.current.run(INPUT);});
    expect(harness.write).toHaveBeenCalledWith(expect.objectContaining({gas: 2_950_000n}));
  });

  it("retains the normal points margin for an approval that does not rebuild relief pricing", async () => {
    harness.wait.mockResolvedValue({status: "success", transactionHash: HASH});
    const {result} = renderHook(() => useWriteFlow());
    await act(async () => {await result.current.run({...INPUT, functionName: "approve"});});
    expect(harness.write).toHaveBeenCalledWith(expect.objectContaining({gas: 800_000n}));
  });

  it("omits cold relief rebuild headroom when skipReliefGasHeadroom is true, keeping the +300k points margin", async () => {
    harness.wait.mockResolvedValue({status: "success", transactionHash: HASH});
    const {result} = renderHook(() => useWriteFlow());
    await act(async () => {await result.current.run({...INPUT, skipReliefGasHeadroom: true});});
    expect(harness.write).toHaveBeenCalledWith(expect.objectContaining({gas: 800_000n}));
  });

  it("honors minimumGas and value when provided", async () => {
    harness.wait.mockResolvedValue({status: "success", transactionHash: HASH});
    const {result} = renderHook(() => useWriteFlow());
    await act(async () => {await result.current.run({...INPUT, value: 123n, minimumGas: 4_000_000n});});
    expect(harness.simulate).toHaveBeenCalledWith(expect.objectContaining({value: 123n}));
    expect(harness.estimate).toHaveBeenCalledWith(expect.objectContaining({value: 123n}));
    expect(harness.write).toHaveBeenCalledWith(expect.objectContaining({gas: 4_000_000n}));
  });

  it.each(["simulation", "gas estimation"])("does not open the wallet when the quote expires during %s", async stage => {
    vi.useFakeTimers({toFake: ["Date"]});vi.setSystemTime(1_000);
    const quote = {issuedAt: 1_000, expiresAt: 301_000};
    const delayed = stage === "simulation" ? harness.simulate : harness.estimate;
    const original = delayed.getMockImplementation()!;
    delayed.mockImplementation(async (...args) => {const result = await original(...args);vi.setSystemTime(301_000);return result;});
    const guard = vi.fn(() => assertMarketQuoteCurrent(quote));
    const {result} = renderHook(() => useWriteFlow());
    await act(async () => {await result.current.run({...INPUT, assertBeforeWallet: guard});});
    expect(harness.simulate).toHaveBeenCalledTimes(1);expect(harness.estimate).toHaveBeenCalledTimes(1);
    expect(guard).toHaveBeenCalledTimes(1);
    expect(guard.mock.invocationCallOrder[0]).toBeGreaterThan(harness.estimate.mock.invocationCallOrder[0]);
    expect(harness.write).not.toHaveBeenCalled();expect(harness.wait).not.toHaveBeenCalled();
    expect(result.current.status).toMatchObject({phase: "error", message: expect.stringMatching(/Quote expired/)});
  });
  it("allows the last live millisecond, without pretending expiry can cancel a handed-off request", async () => {
    vi.useFakeTimers({toFake: ["Date"]});vi.setSystemTime(300_999);
    const guard = vi.fn(() => assertMarketQuoteCurrent({issuedAt: 1_000, expiresAt: 301_000}));
    harness.write.mockImplementation(async () => {vi.setSystemTime(301_001);return HASH;});
    harness.wait.mockResolvedValue({status: "success", transactionHash: HASH});
    const {result} = renderHook(() => useWriteFlow());
    await act(async () => {await result.current.run({...INPUT, assertBeforeWallet: guard});});
    expect(guard).toHaveBeenCalledTimes(1);expect(harness.write).toHaveBeenCalledTimes(1);
    expect(guard.mock.invocationCallOrder[0]).toBeLessThan(harness.write.mock.invocationCallOrder[0]);
    expect(result.current.status).toEqual({phase: "success", hash: HASH});
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the real write-flow hook after a Buy broadcast", () => {
  it("keeps the hash and Buy lock when receipt checks reach the 30-minute limit", async () => {
    vi.useFakeTimers({toFake: ["Date"]});
    vi.setSystemTime(0);
    const onSuccess = vi.fn();
    harness.wait.mockImplementation(async () => {
      vi.setSystemTime(30 * 60_000 + 1);
      throw new Error("receipt_rpc_unavailable");
    });
    const {result} = renderHook(() => useWriteFlow());
    await act(async () => { await result.current.run({...INPUT, onSuccess}); });

    expect(harness.write).toHaveBeenCalledTimes(1);
    expect(harness.wait).toHaveBeenCalledTimes(1);
    expect(result.current.status).toEqual({phase: "pending", hash: HASH, delayed: true, stopped: true});
    expect(result.current.busy).toBe(true);
    expect(onSuccess).not.toHaveBeenCalled();
    act(() => result.current.reset());
    expect(result.current.status.phase).toBe("pending");
  });

  it("does not report a late receipt or start another poll after its card unmounts", async () => {
    let deliver!: (receipt: {status: "success"; transactionHash: `0x${string}`}) => void;
    harness.wait.mockImplementation(() => new Promise((resolve) => { deliver = resolve; }));
    const onSuccess = vi.fn();
    const {result, unmount} = renderHook(() => useWriteFlow());
    let running!: Promise<void>;
    act(() => { running = result.current.run({...INPUT, onSuccess}); });
    await waitFor(() => expect(harness.wait).toHaveBeenCalledTimes(1));
    unmount();
    await act(async () => { deliver({status: "success", transactionHash: HASH}); await running; });

    expect(harness.wait).toHaveBeenCalledTimes(1);
    expect(harness.invalidate).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("lets the buyer stop delayed checking without clearing the pending hash or polling again", async () => {
    let rejectReceipt!: (error: Error) => void;
    harness.wait.mockImplementation(() => new Promise((_resolve, reject) => { rejectReceipt = reject; }));
    const {result} = renderHook(() => useWriteFlow());
    let running!: Promise<void>;
    act(() => { running = result.current.run(INPUT); });
    await waitFor(() => expect(harness.wait).toHaveBeenCalledTimes(1));
    vi.useFakeTimers();
    await act(async () => { rejectReceipt(new Error("receipt_rpc_unavailable")); });
    expect(result.current.status).toEqual({phase: "pending", hash: HASH, delayed: true});

    act(() => result.current.stopWaiting());
    expect(result.current.status).toEqual({phase: "pending", hash: HASH, delayed: true, stopped: true});
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); await running; });
    expect(harness.wait).toHaveBeenCalledTimes(1);
    expect(result.current.busy, "another Buy remains locked while the original hash is unresolved").toBe(true);
  });

  it("surfaces the delayed pending hint after 30s and lets unlockStopped transition a stopped tx to unknown", async () => {
    let deliver!: (receipt: {status: "success"; transactionHash: `0x${string}`}) => void;
    harness.wait.mockImplementation(() => new Promise((resolve) => { deliver = resolve; }));
    const onSuccess = vi.fn();
    vi.useFakeTimers();
    const {result} = renderHook(() => useWriteFlow());
    let running!: Promise<void>;
    act(() => { running = result.current.run({...INPUT, onSuccess}); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.status).toEqual({phase: "pending", hash: HASH});

    // Cannot unlock before stopWaiting.
    act(() => result.current.unlockStopped());
    expect(result.current.status).toEqual({phase: "pending", hash: HASH});

    // After 30s, delayed becomes true so the user sees the explorer link + Stop checking control.
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(result.current.status).toEqual({phase: "pending", hash: HASH, delayed: true});

    act(() => result.current.stopWaiting());
    expect(result.current.status).toEqual({phase: "pending", hash: HASH, delayed: true, stopped: true});
    expect(result.current.busy).toBe(true);

    // Explicit second confirmation unlocks to unknown (preserving hash) and refreshes queries once even on double-click.
    act(() => {
      result.current.unlockStopped();
      result.current.unlockStopped();
    });
    expect(result.current.status).toEqual({phase: "unknown", hash: HASH});
    expect(result.current.busy).toBe(false);
    expect(harness.invalidate).toHaveBeenCalledTimes(1);

    // A late receipt arriving after unlockStopped must not clobber status or fire onSuccess.
    await act(async () => { deliver({status: "success", transactionHash: HASH}); await running; });
    expect(result.current.status).toEqual({phase: "unknown", hash: HASH});
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("clears the 30s delayed hint timer immediately on unmount and ignores stopWaiting once a receipt is finalizing", async () => {
    vi.useFakeTimers();
    // 1. Unmount while pending clears the delayed-hint timer (no leaked timer).
    harness.wait.mockImplementation(() => new Promise(() => undefined));
    const first = renderHook(() => useWriteFlow());
    act(() => { void first.result.current.run(INPUT); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(vi.getTimerCount()).toBe(1);
    first.unmount();
    expect(vi.getTimerCount()).toBe(0);

    // 2. Receipt resolves after 30s, then stopWaiting is clicked during invalidateQueries -> receipt still completes.
    let deliver!: (receipt: {status: "success"; transactionHash: `0x${string}`}) => void;
    let finishInvalidate!: () => void;
    harness.wait.mockImplementation(() => new Promise((resolve) => { deliver = resolve; }));
    harness.invalidate.mockImplementation(() => new Promise<void>((resolve) => { finishInvalidate = resolve; }));
    const onSuccess = vi.fn();
    const second = renderHook(() => useWriteFlow());
    let running!: Promise<void>;
    act(() => { running = second.result.current.run({...INPUT, onSuccess}); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(second.result.current.status).toEqual({phase: "pending", hash: HASH, delayed: true});
    await act(async () => { deliver({status: "success", transactionHash: HASH}); await vi.advanceTimersByTimeAsync(0); });
    act(() => second.result.current.stopWaiting());
    await act(async () => { finishInvalidate(); await running; });
    expect(second.result.current.status).toEqual({phase: "success", hash: HASH});
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });
});

// Corrovera BSC phase 2 review (19 Nov 2026), BP-W1-09, combined with LMV HV-09 (2,150,000 relief rebuild headroom):
// every Ethereum write on the site goes through this hook, so what the wallet receives is asserted on the real hook.
describe("what the wallet receives from the shared Ethereum write flow (Corrovera BP-W1-09)", () => {
  // viem's simulateContract returns the request it simulated, value included only when one was given.
  const echoSimulation = () => harness.simulate.mockImplementation(async (p: Record<string, unknown>) => ({
    request: {address: p.address, abi: p.abi, functionName: p.functionName, args: p.args, account: p.account,
      ...("value" in p ? {value: p.value} : {})},
  }));
  const handed = () => harness.write.mock.calls[0]![0] as Record<string, unknown>;

  it("gas is the estimate plus 300,000, raised to a caller's minimum only when that is higher, on the build's chain", async () => {
    echoSimulation();
    harness.wait.mockResolvedValue({status: "success", transactionHash: HASH});
    harness.estimate.mockResolvedValue(512_345n);
    const {result} = renderHook(() => useWriteFlow());
    // 512,345 estimate + 300,000 points hook headroom + 2,150,000 LMV cold relief rebuild headroom = 2,962,345.
    await act(async () => { await result.current.run(INPUT); });
    expect(harness.write).toHaveBeenCalledTimes(1);
    expect(handed().gas).toBe(2_962_345n);
    expect(handed().chainId).toBe(11155111);
    expect(handed()).toMatchObject({address: ASSET_ADDRESS, functionName: "transfer", args: [OWNER, 1n]});
    harness.write.mockClear();
    await act(async () => { await result.current.run({...INPUT, minimumGas: 2_962_344n}); });
    expect(handed().gas, "a minimum below the sized gas changes nothing").toBe(2_962_345n);
    harness.write.mockClear();
    await act(async () => { await result.current.run({...INPUT, minimumGas: 4_000_000n}); });
    expect(handed().gas, "a higher minimum is what the wallet gets").toBe(4_000_000n);
  });

  it("a value reaches the simulation, the estimate and the wallet only when one is given, and is never invented", async () => {
    echoSimulation();
    harness.wait.mockResolvedValue({status: "success", transactionHash: HASH});
    const {result} = renderHook(() => useWriteFlow());
    await act(async () => { await result.current.run(INPUT); });
    expect("value" in (harness.simulate.mock.calls[0]![0] as object), "no value simulated").toBe(false);
    expect("value" in (harness.estimate.mock.calls[0]![0] as object), "no value estimated").toBe(false);
    expect("value" in handed(), "no value handed to the wallet").toBe(false);
    for (const call of [harness.simulate, harness.estimate, harness.write]) call.mockClear();
    await act(async () => { await result.current.run({...INPUT, value: 7n}); });
    expect((harness.simulate.mock.calls[0]![0] as {value?: bigint}).value).toBe(7n);
    expect((harness.estimate.mock.calls[0]![0] as {value?: bigint}).value).toBe(7n);
    expect(handed().value).toBe(7n);
  });
});

describe("a non-Buy write whose receipt cannot be read (review F4)", () => {
  const STAKE = {...INPUT, keepPendingUntilReceipt: false};
  const tooBig = () => Object.assign(new Error("Response is too big for the RPC proxy: narrow the request"), {code: -32008});

  it("restarts the wait after a failed block read and reports the mined receipt", async () => {
    vi.useFakeTimers();
    harness.wait.mockRejectedValueOnce(tooBig()).mockResolvedValueOnce({status: "success", transactionHash: HASH});
    const {result} = renderHook(() => useWriteFlow());
    let running!: Promise<void>;
    act(() => { running = result.current.run(STAKE); });
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); await running; });
    expect(harness.wait).toHaveBeenCalledTimes(2);
    expect(result.current.status).toEqual({phase: "success", hash: HASH});
  });

  it("shows status unknown, never failed, when every restart fails", async () => {
    vi.useFakeTimers();
    harness.wait.mockRejectedValue(tooBig());
    const {result} = renderHook(() => useWriteFlow());
    let running!: Promise<void>;
    act(() => { running = result.current.run(STAKE); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3 * 12_000); await running; });
    expect(harness.wait).toHaveBeenCalledTimes(4);
    expect(result.current.status).toEqual({phase: "unknown", hash: HASH});
    expect(result.current.busy).toBe(false);
    expect(harness.invalidate).toHaveBeenCalled();
  });

  it("still reports a real revert as a revert", async () => {
    harness.wait.mockResolvedValue({status: "reverted", transactionHash: HASH});
    const {result} = renderHook(() => useWriteFlow());
    await act(async () => { await result.current.run(STAKE); });
    expect(harness.wait).toHaveBeenCalledTimes(1);
    expect(result.current.status).toEqual({phase: "error", message: "Transaction reverted on-chain.", errorName: null});
  });

  it("reports a receipt timeout as status unknown with the hash, without restarting or claiming failure", async () => {
    harness.wait.mockRejectedValue(Object.assign(new Error("timed out"), {name: "WaitForTransactionReceiptTimeoutError"}));
    const {result} = renderHook(() => useWriteFlow());
    await act(async () => { await result.current.run(STAKE); });
    expect(harness.wait).toHaveBeenCalledTimes(1);
    expect(result.current.status).toEqual({phase: "unknown", hash: HASH});
  });
});
