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

  it("CRV-FC6-01 [MEDIUM, inverted POC-FC6-07a]: rejects foreign reverted & success receipts when no replacement occurred, and binds repriced receipts strictly to replacement.hash", async () => {
    const FOREIGN_HASH = `0x${"ef".repeat(32)}` as `0x${string}`;
    const REPRICED_HASH = `0x${"cd".repeat(32)}` as `0x${string}`;

    // 1. Foreign reverted receipt with NO wallet replacement MUST map to phase "unknown" with submitted HASH (never "error").
    harness.wait.mockResolvedValueOnce({status: "reverted", transactionHash: FOREIGN_HASH});
    const hook1 = renderHook(() => useWriteFlow());
    await act(async () => { await hook1.result.current.run(STAKE); });
    expect(hook1.result.current.status).toEqual({phase: "unknown", hash: HASH});

    // 2. Foreign success receipt with NO wallet replacement MUST map to phase "unknown" with submitted HASH and NEVER fire onSuccess.
    harness.wait.mockResolvedValueOnce({status: "success", transactionHash: FOREIGN_HASH});
    const onSuccessForeign = vi.fn();
    const hook2 = renderHook(() => useWriteFlow());
    await act(async () => { await hook2.result.current.run({...STAKE, onSuccess: onSuccessForeign}); });
    expect(hook2.result.current.status).toEqual({phase: "unknown", hash: HASH});
    expect(onSuccessForeign).not.toHaveBeenCalled();

    // 3. Repriced tx whose receipt matches replacement.hash succeeds; a foreign hash even during onReplaced is rejected.
    harness.wait.mockImplementationOnce(async ({onReplaced}: {onReplaced?: (info: {reason: "repriced"; transaction: {hash: `0x${string}`}}) => void}) => {
      onReplaced?.({reason: "repriced", transaction: {hash: REPRICED_HASH}});
      return {status: "success", transactionHash: FOREIGN_HASH};
    });
    const onSuccessWrongReprice = vi.fn();
    const hook3 = renderHook(() => useWriteFlow());
    await act(async () => { await hook3.result.current.run({...STAKE, onSuccess: onSuccessWrongReprice}); });
    expect(hook3.result.current.status).toEqual({phase: "unknown", hash: REPRICED_HASH});
    expect(onSuccessWrongReprice).not.toHaveBeenCalled();

    harness.wait.mockImplementationOnce(async ({onReplaced}: {onReplaced?: (info: {reason: "repriced"; transaction: {hash: `0x${string}`}}) => void}) => {
      onReplaced?.({reason: "repriced", transaction: {hash: REPRICED_HASH}});
      return {status: "success", transactionHash: REPRICED_HASH};
    });
    const onSuccessReprice = vi.fn();
    const hook4 = renderHook(() => useWriteFlow());
    await act(async () => { await hook4.result.current.run({...STAKE, onSuccess: onSuccessReprice}); });
    expect(hook4.result.current.status).toEqual({phase: "success", hash: REPRICED_HASH});
    expect(onSuccessReprice).toHaveBeenCalledTimes(1);
  });

  it("CRV-FC6-01 [MEDIUM, inverted POC-FC6-07b]: keepPendingUntilReceipt stays pending (busy=true) and retries on indeterminate receipt status instead of unlocking duplicate buys", async () => {
    vi.useFakeTimers();
    harness.wait
      .mockResolvedValueOnce({status: "0x01", transactionHash: HASH})
      .mockResolvedValueOnce({status: "success", transactionHash: HASH});
    const onSuccess = vi.fn();
    const {result} = renderHook(() => useWriteFlow());
    let running!: Promise<void>;
    act(() => { running = result.current.run({...INPUT, onSuccess}); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    // After indeterminate status "0x01", buy lock stays pending + delayed with busy=true!
    expect(result.current.status).toEqual({phase: "pending", hash: HASH, delayed: true});
    expect(result.current.busy).toBe(true);
    expect(onSuccess).not.toHaveBeenCalled();
    // Next backoff retry receives canonical success receipt and settles cleanly.
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); await running; });
    expect(harness.wait).toHaveBeenCalledTimes(2);
    expect(result.current.status).toEqual({phase: "success", hash: HASH});
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it("CRV-FC7-04 [MEDIUM, inverted POC-FC7-06]: keepPendingUntilReceipt preserves replacement hash and cancelled/repriced reason across indeterminate retries", async () => {
    vi.useFakeTimers();
    const CANCEL_HASH = `0x${"22".repeat(32)}` as `0x${string}`;
    const REPRICE_HASH = `0x${"33".repeat(32)}` as `0x${string}`;

    // 1. Cancelled replacement whose first receipt is non-canonical "0x01": retry MUST poll CANCEL_HASH
    // (never dead HASH) and report TransactionCancelled when CANCEL_HASH resolves without re-firing onReplaced.
    const seenHashes1: string[] = [];
    harness.wait
      .mockImplementationOnce(async (args: {hash: `0x${string}`; onReplaced?: (info: {reason: "cancelled"; transaction: {hash: `0x${string}`}}) => void}) => {
        seenHashes1.push(args.hash);
        args.onReplaced?.({reason: "cancelled", transaction: {hash: CANCEL_HASH}});
        return {status: "0x01", transactionHash: CANCEL_HASH};
      })
      .mockImplementationOnce(async (args: {hash: `0x${string}`}) => {
        seenHashes1.push(args.hash);
        return {status: "success", transactionHash: CANCEL_HASH};
      });
    const onSuccessCancel = vi.fn();
    const hook1 = renderHook(() => useWriteFlow());
    let run1!: Promise<void>;
    act(() => { run1 = hook1.result.current.run({...INPUT, onSuccess: onSuccessCancel}); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(hook1.result.current.status).toEqual({phase: "pending", hash: CANCEL_HASH, delayed: true});
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); await run1; });
    expect(seenHashes1).toEqual([HASH, CANCEL_HASH]);
    expect(hook1.result.current.status).toEqual({
      phase: "error",
      message: "Transaction cancelled in the wallet.",
      errorName: "TransactionCancelled",
    });
    expect(onSuccessCancel).not.toHaveBeenCalled();

    // 2. Repriced replacement whose first receipt is non-canonical "0x01": retry polls REPRICE_HASH and succeeds.
    const seenHashes2: string[] = [];
    harness.wait
      .mockImplementationOnce(async (args: {hash: `0x${string}`; onReplaced?: (info: {reason: "repriced"; transaction: {hash: `0x${string}`}}) => void}) => {
        seenHashes2.push(args.hash);
        args.onReplaced?.({reason: "repriced", transaction: {hash: REPRICE_HASH}});
        return {status: "0x01", transactionHash: REPRICE_HASH};
      })
      .mockImplementationOnce(async (args: {hash: `0x${string}`}) => {
        seenHashes2.push(args.hash);
        return {status: "success", transactionHash: REPRICE_HASH};
      });
    const onSuccessReprice = vi.fn();
    const hook2 = renderHook(() => useWriteFlow());
    let run2!: Promise<void>;
    act(() => { run2 = hook2.result.current.run({...INPUT, onSuccess: onSuccessReprice}); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); await run2; });
    expect(seenHashes2).toEqual([HASH, REPRICE_HASH]);
    expect(hook2.result.current.status).toEqual({phase: "success", hash: REPRICE_HASH});
    expect(onSuccessReprice).toHaveBeenCalledTimes(1);
  });

  it("CRV-FC7-08 [LOW, inverted POC-FC7-07]: malformed onReplaced (missing hash or unknown reason) fails closed to phase unknown", async () => {
    const H2 = `0x${"44".repeat(32)}` as `0x${string}`;

    // (a) Missing replacement hash with canonical H1 success receipt MUST fail closed to unknown (never TransactionCancelled or success).
    harness.wait.mockImplementationOnce(async (args: {onReplaced?: (info: {reason: "cancelled"; transaction?: {hash?: string}}) => void}) => {
      args.onReplaced?.({reason: "cancelled", transaction: {hash: undefined}});
      return {status: "success", transactionHash: HASH};
    });
    const onSuccessA = vi.fn();
    const hookA = renderHook(() => useWriteFlow());
    await act(async () => { await hookA.result.current.run({...STAKE, onSuccess: onSuccessA}); });
    expect(hookA.result.current.status).toEqual({phase: "unknown", hash: HASH});
    expect(onSuccessA).not.toHaveBeenCalled();

    // (b) Non-canonical replacement reason ("unknown_reason") with matching H2 receipt MUST fail closed to unknown (never success).
    harness.wait.mockImplementationOnce(async (args: {onReplaced?: (info: {reason: string; transaction: {hash: `0x${string}`}}) => void}) => {
      args.onReplaced?.({reason: "unknown_reason", transaction: {hash: H2}});
      return {status: "success", transactionHash: H2};
    });
    const onSuccessB = vi.fn();
    const hookB = renderHook(() => useWriteFlow());
    await act(async () => { await hookB.result.current.run({...STAKE, onSuccess: onSuccessB}); });
    expect(hookB.result.current.status).toEqual({phase: "unknown", hash: HASH});
    expect(onSuccessB).not.toHaveBeenCalled();
  });

  it("CRV-FC7-09 [LOW, inverted POC-FC7-08]: superseded flow resolving late never clears a newer flow's 30s delayed-hint timer", async () => {
    vi.useFakeTimers();
    const H1 = `0x${"51".repeat(32)}` as `0x${string}`;
    const H2 = `0x${"52".repeat(32)}` as `0x${string}`;
    let resolveWait1!: (v: unknown) => void;
    harness.write.mockResolvedValueOnce(H1).mockResolvedValueOnce(H2);
    harness.wait
      .mockImplementationOnce(() => new Promise((resolve) => { resolveWait1 = resolve; }))
      .mockImplementationOnce(() => new Promise(() => {}));

    const {result} = renderHook(() => useWriteFlow());
    // Start Flow 1 (keepPendingUntilReceipt=true) and advance 30s so stopWaiting/unlockStopped can run.
    let run1!: Promise<void>;
    act(() => { run1 = result.current.run(INPUT); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(result.current.status).toEqual({phase: "pending", hash: H1, delayed: true});
    act(() => { result.current.stopWaiting(); });
    act(() => { result.current.unlockStopped(); });
    expect(result.current.status).toEqual({phase: "unknown", hash: H1});

    // Start Flow 2 (arms its own fresh 30s delayed-hint timer).
    act(() => { void result.current.run(INPUT); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.status).toEqual({phase: "pending", hash: H2});

    // Now Flow 1's stale wait resolves late — MUST NOT cancel Flow 2's 30s delayed-hint timer!
    await act(async () => {
      resolveWait1({status: "success", transactionHash: H1});
      await run1;
    });
    expect(result.current.status).toEqual({phase: "pending", hash: H2});

    // Advancing 30s flips Flow 2 to delayed: true (proving Flow 2's timer survived Flow 1's exit).
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(result.current.status).toEqual({phase: "pending", hash: H2, delayed: true});
  });

  it("CRV-FC8-02 [MEDIUM, inverted POC-FC8-02a & POC-FC8-02b]: multi-hop cancelled/replaced -> repriced never confirms success, and mismatched replacement receipt still persists activeHash=H2", async () => {
    vi.useFakeTimers();
    const H1 = HASH;
    const H2 = `0x${"62".repeat(32)}` as `0x${string}`;
    const H3 = `0x${"63".repeat(32)}` as `0x${string}`;

    // (a) POC-FC8-02a inverted: H1 -> H2 (cancelled) + transient error -> H2 -> H3 (repriced) mines!
    // MUST stay TransactionCancelled and NEVER call onSuccess()!
    const onSuccessMulti = vi.fn();
    let callA = 0;
    harness.wait.mockImplementation(
      async (args: {hash: `0x${string}`; onReplaced?: (info: {reason: string; transaction?: {hash: string}}) => void}) => {
        callA += 1;
        if (callA === 1) {
          expect(args.hash).toBe(H1);
          args.onReplaced?.({reason: "cancelled", transaction: {hash: H2}});
          throw new Error("transient RPC failure");
        }
        expect(args.hash).toBe(H2);
        args.onReplaced?.({reason: "repriced", transaction: {hash: H3}});
        return {transactionHash: H3, status: "success"};
      },
    );
    const hookA = renderHook(() => useWriteFlow());
    let runA!: Promise<void>;
    act(() => { runA = hookA.result.current.run({...INPUT, onSuccess: onSuccessMulti}); });
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); await runA; });
    expect(hookA.result.current.status).toEqual({
      phase: "error",
      message: "Transaction cancelled in the wallet.",
      errorName: "TransactionCancelled",
    });
    expect(onSuccessMulti).not.toHaveBeenCalled();

    // (b) POC-FC8-02b inverted: valid onReplaced(H2) + lagging receipt with stale hash H1 MUST
    // persist activeHash = H2 and poll H2 on attempt 2 (settling to success on H2).
    const polledHashes: string[] = [];
    const onSuccessB = vi.fn();
    harness.wait.mockReset();
    harness.wait.mockImplementation(
      async (args: {hash: `0x${string}`; onReplaced?: (info: {reason: string; transaction?: {hash: string}}) => void}) => {
        polledHashes.push(args.hash);
        if (polledHashes.length === 1) {
          args.onReplaced?.({reason: "repriced", transaction: {hash: H2}});
          return {transactionHash: H1, status: "success"};
        }
        if (args.hash === H2) {
          return {transactionHash: H2, status: "success"};
        }
        throw new Error("TransactionNotFoundError: dead H1");
      },
    );
    const hookB = renderHook(() => useWriteFlow());
    let runB!: Promise<void>;
    act(() => { runB = hookB.result.current.run({...INPUT, onSuccess: onSuccessB}); });
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); await runB; });
    expect(polledHashes).toEqual([H1, H2]);
    expect(hookB.result.current.status).toEqual({phase: "success", hash: H2});
    expect(onSuccessB).toHaveBeenCalledTimes(1);
  });

  it("CRV-FC8-10 [LOW, inverted POC-FC8-10a & POC-FC8-10b]: reverted replaced/cancelled receipts refresh reads & classify accurately, and non-protected replacement timeouts surface active replacement hash H2", async () => {
    const H2 = `0x${"72".repeat(32)}` as `0x${string}`;

    // (a) Reverted replaced receipt MUST invalidateQueries() AND emit TransactionReplaced!
    harness.wait.mockImplementationOnce(
      async (args: {onReplaced?: (info: {reason: string; transaction?: {hash: string}}) => void}) => {
        args.onReplaced?.({reason: "replaced", transaction: {hash: H2}});
        return {transactionHash: H2, status: "reverted"};
      },
    );
    const hookA = renderHook(() => useWriteFlow());
    await act(async () => { await hookA.result.current.run(STAKE); });
    expect(harness.invalidate).toHaveBeenCalledTimes(1);
    expect(hookA.result.current.status).toEqual({
      phase: "error",
      message: "Transaction replaced by a different wallet transaction; the requested action was not confirmed.",
      errorName: "TransactionReplaced",
    });

    // (b) Non-keepPendingUntilReceipt onReplaced(H2) + WaitForTransactionReceiptTimeoutError MUST surface H2!
    harness.wait.mockImplementationOnce(
      async (args: {hash: `0x${string}`; onReplaced?: (info: {reason: string; transaction?: {hash: string}}) => void}) => {
        expect(args.hash).toBe(HASH);
        args.onReplaced?.({reason: "repriced", transaction: {hash: H2}});
        const timeoutErr = new Error("Timed out waiting for receipt");
        timeoutErr.name = "WaitForTransactionReceiptTimeoutError";
        throw timeoutErr;
      },
    );
    const hookB = renderHook(() => useWriteFlow());
    await act(async () => { await hookB.result.current.run(STAKE); });
    expect(hookB.result.current.status).toEqual({phase: "unknown", hash: H2});

    // (c) Non-keepPendingUntilReceipt onReplaced(H2) + retryable RPC error MUST poll H2 on waitForReceiptRobustly restart!
    vi.useFakeTimers();
    const retryPolled: string[] = [];
    harness.wait.mockReset();
    harness.wait.mockImplementation(
      async (args: {hash: `0x${string}`; onReplaced?: (info: {reason: string; transaction?: {hash: string}}) => void}) => {
        retryPolled.push(args.hash);
        if (retryPolled.length === 1) {
          args.onReplaced?.({reason: "repriced", transaction: {hash: H2}});
          throw new Error("oversized block -32008");
        }
        return {transactionHash: H2, status: "success"};
      },
    );
    const hookC = renderHook(() => useWriteFlow());
    let runC!: Promise<void>;
    act(() => { runC = hookC.result.current.run(STAKE); });
    await act(async () => { await vi.advanceTimersByTimeAsync(13_000); await runC; });
    expect(retryPolled).toEqual([HASH, H2]);
    expect(hookC.result.current.status).toEqual({phase: "success", hash: H2});
  });

  it("CRV-FC9-01 [MEDIUM, inverted POC-FC9-01a & POC-FC9-01b]: waitArgs.onReplaced merges sticky cancelled/replaced and sticky malformed replacement state across internal waitForReceiptRobustly restarts", async () => {
    vi.useFakeTimers();
    const H2 = `0x${"91".repeat(32)}` as `0x${string}`;
    const H3 = `0x${"92".repeat(32)}` as `0x${string}`;

    // (a) Attempt 0: cancelled -> H2 + transient RPC error; Attempt 1: repriced -> H3 + mined H3.
    // MUST NEVER downgrade sticky cancelled to repriced/success or invoke onSuccess!
    const onSuccessA = vi.fn();
    let callsA = 0;
    harness.wait.mockReset();
    harness.wait.mockImplementation(
      async (args: {hash: `0x${string}`; onReplaced?: (info: {reason: string; transaction?: {hash?: string}}) => void}) => {
        callsA += 1;
        if (callsA === 1) {
          expect(args.hash).toBe(HASH);
          args.onReplaced?.({reason: "cancelled", transaction: {hash: H2}});
          throw new Error("Transient RPC error -32008");
        }
        expect(args.hash).toBe(H2);
        args.onReplaced?.({reason: "repriced", transaction: {hash: H3}});
        return {transactionHash: H3, status: "success"};
      },
    );
    const hookA = renderHook(() => useWriteFlow());
    let runA!: Promise<void>;
    act(() => {
      runA = hookA.result.current.run({...STAKE, onSuccess: onSuccessA});
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
      await runA;
    });
    expect(hookA.result.current.status).toEqual({
      phase: "error",
      message: "Transaction cancelled in the wallet.",
      errorName: "TransactionCancelled",
    });
    expect(onSuccessA).not.toHaveBeenCalled();

    // (b) Attempt 0: malformed reason "bogus" -> H2 + transient RPC error; Attempt 1: valid repriced -> H3 + mined H3.
    // Sticky attemptInvalidReplacement MUST fail closed to phase:"unknown" and NEVER call onSuccess!
    const onSuccessB = vi.fn();
    let callsB = 0;
    harness.wait.mockReset();
    harness.wait.mockImplementation(
      async (args: {hash: `0x${string}`; onReplaced?: (info: {reason: string; transaction?: {hash?: string}}) => void}) => {
        callsB += 1;
        if (callsB === 1) {
          expect(args.hash).toBe(HASH);
          args.onReplaced?.({reason: "bogus", transaction: {hash: H2}});
          throw new Error("Transient RPC error -32008");
        }
        // CRV-FC9-07(b): Non-canonical reason "bogus" MUST NOT advance receiptWait currentHash!
        expect(args.hash).toBe(HASH);
        args.onReplaced?.({reason: "repriced", transaction: {hash: H3}});
        return {transactionHash: H3, status: "success"};
      },
    );
    const hookB = renderHook(() => useWriteFlow());
    let runB!: Promise<void>;
    act(() => {
      runB = hookB.result.current.run({...STAKE, onSuccess: onSuccessB});
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
      await runB;
    });
    expect(hookB.result.current.status.phase).toBe("unknown");
    expect(onSuccessB).not.toHaveBeenCalled();
  });

  it("CRV-FC9-07 [LOW, inverted POC-FC9-07]: non-Buy mismatched receipt and valid-then-malformed timeout surface active replacement hash H2, and receiptWait ignores non-canonical replacement reasons", async () => {
    vi.useFakeTimers();
    const H2 = `0x${"93".repeat(32)}` as `0x${string}`;
    const H_OTHER = `0x${"94".repeat(32)}` as `0x${string}`;

    // Vector (a): Non-Buy onReplaced(repriced, H2) + mismatched receipt transactionHash H_OTHER -> phase:"unknown" MUST surface H2 (not dead H1)!
    harness.wait.mockReset();
    harness.wait.mockImplementationOnce(
      async (args: {onReplaced?: (info: {reason: string; transaction?: {hash?: string}}) => void}) => {
        args.onReplaced?.({reason: "repriced", transaction: {hash: H2}});
        return {transactionHash: H_OTHER, status: "success"};
      },
    );
    const hookA = renderHook(() => useWriteFlow());
    await act(async () => {
      await hookA.result.current.run(STAKE);
    });
    expect(hookA.result.current.status).toEqual({phase: "unknown", hash: H2});

    // Vector (b): receiptWait ignores non-canonical replacement reason ("bogus") and keeps polling H1 (not unvalidated H_OTHER)!
    const polledB: string[] = [];
    harness.wait.mockReset();
    harness.wait.mockImplementation(
      async (args: {hash: `0x${string}`; onReplaced?: (info: {reason: string; transaction?: {hash?: string}}) => void}) => {
        polledB.push(args.hash);
        if (polledB.length === 1) {
          args.onReplaced?.({reason: "bogus", transaction: {hash: H_OTHER}});
          throw new Error("Transient RPC error -32008");
        }
        const timeoutErr = new Error("Timed out");
        timeoutErr.name = "WaitForTransactionReceiptTimeoutError";
        throw timeoutErr;
      },
    );
    const hookB = renderHook(() => useWriteFlow());
    let runB!: Promise<void>;
    act(() => {
      runB = hookB.result.current.run(STAKE);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
      await runB;
    });
    expect(polledB).toEqual([HASH, HASH]);
    expect(hookB.result.current.status).toEqual({phase: "unknown", hash: HASH});

    // Vector (c): Attempt 0 valid repriced H2 -> transient error -> Attempt 1 malformed onReplaced({hash: undefined}) + timeout -> MUST surface H2 (not dead H1)!
    let callsC = 0;
    harness.wait.mockReset();
    harness.wait.mockImplementation(
      async (args: {hash: `0x${string}`; onReplaced?: (info: {reason: string; transaction?: {hash?: string}}) => void}) => {
        callsC += 1;
        if (callsC === 1) {
          expect(args.hash).toBe(HASH);
          args.onReplaced?.({reason: "repriced", transaction: {hash: H2}});
          throw new Error("Transient RPC error -32008");
        }
        expect(args.hash).toBe(H2);
        args.onReplaced?.({reason: "repriced", transaction: {hash: undefined}});
        const timeoutErr = new Error("Timed out");
        timeoutErr.name = "WaitForTransactionReceiptTimeoutError";
        throw timeoutErr;
      },
    );
    const hookC = renderHook(() => useWriteFlow());
    let runC!: Promise<void>;
    act(() => {
      runC = hookC.result.current.run(STAKE);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
      await runC;
    });
    expect(hookC.result.current.status).toEqual({phase: "unknown", hash: H2});
  });

  it("CRV-FC9-ADV-01 [internal adversarial F1]: keepPendingUntilReceipt preserves sticky invalid/cancelled replacement across retry iterations and never falsely confirms success", async () => {
    vi.useFakeTimers();
    const H2 = `0x${"95".repeat(32)}` as `0x${string}`;
    const onSuccess = vi.fn();
    let calls = 0;
    harness.wait.mockReset();
    harness.wait.mockImplementation(
      async (args: {hash: `0x${string}`; onReplaced?: (info: {reason: string; transaction?: {hash?: string}}) => void}) => {
        calls += 1;
        if (calls === 1) {
          args.onReplaced?.({reason: "cancelled", transaction: {hash: undefined}});
          args.onReplaced?.({reason: "repriced", transaction: {hash: H2}});
          return {transactionHash: H2, status: "success"};
        }
        // Iteration 2: must NOT advance activeHash to H2 nor confirm success even if a mined receipt resolves!
        expect(args.hash).toBe(HASH);
        return {transactionHash: HASH, status: "success"};
      },
    );
    const hook = renderHook(() => useWriteFlow());
    let runPromise!: Promise<void>;
    act(() => {
      runPromise = hook.result.current.run({...STAKE, keepPendingUntilReceipt: true, onSuccess});
    });
    // Advance past 2 retry cycles; Buy MUST remain pending (never success) and never invoke onSuccess!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(hook.result.current.status.phase).toBe("pending");
    expect(onSuccess).not.toHaveBeenCalled();
    hook.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(65_000);
      await runPromise;
    });
    expect(onSuccess).not.toHaveBeenCalled();
  });
});
