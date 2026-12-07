import {act, cleanup, render, renderHook, screen, fireEvent, waitFor} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";
import type {Address, Hex} from "viem";
import {BscStatusLine, useBscWriteFlow, type BscRunParams} from "./useBscWriteFlow";

/**
 * The real BNB Chain write flow (`useBscWriteFlow` with the real `bscWrite.ts`) against a scripted wallet and read
 * client (Corrovera BP-W1-09: H1 to H5 and W1, ported in our own words). Every call is logged in order, so the test
 * states the exact sequence, and that a failure at each step means no wallet send.
 */
const ACCOUNT = "0x9999999999999999999999999999999999999999" as Address;
const TARGET = "0xde6dDBFEbbEe79B5261A728d227ab3068fb21794" as Address;
const TX = `0x${"5e".repeat(32)}` as Hex;
const HASH = `0x${"ab".repeat(32)}` as Hex;
type Script = {chain?: unknown; accounts?: unknown; code?: string; head?: string; walletHead?: string; simulate?: () => Promise<{data: Hex}>; receipt?: () => Promise<unknown>; sendFails?: boolean};
function harness(script: Script = {}) {
  const log: string[] = [];
  let walletChecks = 0;
  const provider = {request: vi.fn(async ({method}: {method: string; params?: readonly unknown[]}) => {
    log.push(`wallet:${method}`);
    if (method === "eth_chainId") {walletChecks++; return script.chain ?? "0x38";}
    if (method === "eth_accounts") return script.accounts ?? [ACCOUNT];
    if (method === "eth_blockNumber") return script.walletHead ?? "0x64";
    if (method === "eth_getBlockByNumber") return {hash: HASH};
    if (method === "eth_sendTransaction") {if (script.sendFails) throw new Error("wallet closed"); return TX;}
    throw new Error(`unexpected wallet ${method}`);
  })};
  const read = {
    request: vi.fn(async ({method}: {method: string}) => {
      log.push(`read:${method}`);
      if (method === "eth_getCode") return script.code ?? "0x";
      if (method === "eth_chainId") return "0x38";
      if (method === "eth_blockNumber") return script.head ?? "0x64";
      if (method === "eth_getBlockByNumber") return {hash: HASH};
      if (method === "eth_call") return (await read.call()).data;
      throw new Error(`unexpected read ${method}`);
    }),
    call: vi.fn(async () => (script.simulate ? script.simulate() : {data: "0x01" as Hex})),
    getChainId: vi.fn(async () => {log.push("read:receipt-chain"); return 56;}),
    getTransactionReceipt: vi.fn(async () => {log.push("read:receipt"); return script.receipt ? script.receipt() : {transactionHash: TX, blockNumber: 100n, blockHash: HASH, status: "success"};}),
    getBlockNumber: vi.fn(async () => 110n),
    getBlock: vi.fn(async () => ({number: 100n, hash: HASH})),
  };
  const params = (over: Partial<BscRunParams> = {}): BscRunParams => ({
    call: {to: TARGET, data: "0x1234", value: 255n}, account: ACCOUNT, provider, read: read as never,
    preflight: vi.fn(async () => {log.push("preflight");}),
    checkResult: vi.fn(() => {log.push("checkResult");}),
    assertBeforeWallet: vi.fn(() => {log.push("assertBeforeWallet");}),
    onSubmitted: vi.fn(), onSuccess: vi.fn(), describeError: (e: unknown) => (e as Error).message, ...over,
  });
  return {log, provider, read, params, walletChecks: () => walletChecks};
}
const sends = (h: ReturnType<typeof harness>) => h.provider.request.mock.calls.filter(([r]) => r.method === "eth_sendTransaction");
afterEach(() => {cleanup(); vi.restoreAllMocks();});

describe("the BNB Chain write flow, in order (Corrovera BP-W1-09)", () => {
  it("runs preflight inside busy, then the wallet checks, alignment, simulation, the result check, the final guard, one send and the receipt", async () => {
    const h = harness();
    const {result} = renderHook(() => useBscWriteFlow());
    const p = h.params();
    await act(() => result.current.run(p));
    expect(h.log).toEqual([
      "preflight",
      "wallet:eth_chainId", "wallet:eth_accounts", "read:eth_getCode",
      "read:eth_chainId", "wallet:eth_chainId", "read:eth_blockNumber", "wallet:eth_blockNumber", "read:eth_getBlockByNumber", "wallet:eth_getBlockByNumber",
      "read:eth_call", "checkResult",
      "wallet:eth_chainId", "wallet:eth_accounts", "read:eth_getCode", "assertBeforeWallet",
      "wallet:eth_sendTransaction",
      "read:receipt-chain", "read:receipt",
    ]);
    expect(sends(h)).toEqual([[{method: "eth_sendTransaction", params: [{chainId: "0x38", from: ACCOUNT, to: TARGET, data: "0x1234", value: "0xff"}]}]]);
    expect(p.onSubmitted).toHaveBeenCalledWith(TX);
    expect(p.onSuccess).toHaveBeenCalledWith(TX);
    expect(result.current.status).toEqual({phase: "success", hash: TX});
  });
  it("reports busy from the moment preflight starts", async () => {
    const h = harness();
    let release!: () => void;
    const {result} = renderHook(() => useBscWriteFlow());
    let running!: Promise<void>;
    act(() => {running = result.current.run(h.params({preflight: () => new Promise<void>(r => {release = r;})}));});
    await waitFor(() => expect(result.current.busy).toBe(true));
    expect(result.current.status.phase).toBe("simulating");
    expect(h.provider.request).not.toHaveBeenCalled();
    release();
    await act(() => running);
    expect(sends(h)).toHaveLength(1);
  });
  it.each([
    ["the preflight", {}, {preflight: async () => {throw new Error("The bridge's delivery options changed since your quote. Refresh it.");}}],
    ["a wallet on another chain", {chain: "0x1"}, {}],
    ["another account", {accounts: ["0x1111111111111111111111111111111111111111"]}, {}],
    ["a contract wallet", {code: "0x6000"}, {}],
    ["a wallet more than 267 blocks behind", {head: "0x1000", walletHead: "0x1"}, {}],
    ["the simulation", {simulate: async () => {throw new Error("execution reverted");}}, {}],
    ["the result check", {}, {checkResult: () => {throw new Error("bad receipt");}}],
    ["the final guard", {}, {assertBeforeWallet: () => {throw new Error("expired");}}],
  ] as const)("sends nothing when %s fails", async (_name, script, over) => {
    const h = harness(script as Script);
    const {result} = renderHook(() => useBscWriteFlow());
    await act(() => result.current.run(h.params(over as Partial<BscRunParams>)));
    expect(sends(h)).toEqual([]);
    expect(result.current.status.phase).toBe("error");
    expect(result.current.busy).toBe(false);
  });
  it("sends nothing when the account changes between simulation and the final wallet check", async () => {
    const h = harness();
    let calls = 0;
    h.provider.request.mockImplementation(async ({method}: {method: string}) => {
      if (method === "eth_chainId") return "0x38";
      if (method === "eth_accounts") return ++calls === 1 ? [ACCOUNT] : ["0x1111111111111111111111111111111111111111"];
      if (method === "eth_blockNumber") return "0x64";
      if (method === "eth_getBlockByNumber") return {hash: HASH};
      return TX;
    });
    const {result} = renderHook(() => useBscWriteFlow());
    await act(() => result.current.run(h.params()));
    expect(sends(h)).toEqual([]);
    expect(result.current.status).toMatchObject({phase: "error", message: "The connected wallet account changed."});
  });
  it("sends nothing when the page unmounts during simulation", async () => {
    let finish!: (v: {data: Hex}) => void;
    const h = harness({simulate: () => new Promise(r => {finish = r;})});
    const {result, unmount} = renderHook(() => useBscWriteFlow());
    let running!: Promise<void>;
    act(() => {running = result.current.run(h.params());});
    await waitFor(() => expect(h.read.call).toHaveBeenCalled());
    unmount();
    finish({data: "0x01"});
    await running;
    expect(sends(h)).toEqual([]);
  });
  it("supersedes the first of two runs started in the same moment, so exactly one send leaves (AE-W-09)", async () => {
    const h = harness();
    const {result} = renderHook(() => useBscWriteFlow());
    await act(async () => {await Promise.all([result.current.run(h.params()), result.current.run(h.params())]);});
    expect(sends(h)).toHaveLength(1);
  });
});

describe("an unresolved send (AE-W-15, Corrovera BP-W3-02)", () => {
  it("stays pending with its hash, busy, when the receipt cannot be read", async () => {
    const h = harness({receipt: async () => {throw new Error("read proxy down");}});
    const {result} = renderHook(() => useBscWriteFlow());
    await act(() => result.current.run(h.params()));
    expect(result.current.status).toEqual({phase: "pending", hash: TX, unresolved: true});
    expect(result.current.busy).toBe(true);
    expect(sends(h)).toHaveLength(1);
  });
  it("leaves busy on Stop waiting, keeping the hash, and only for an unresolved send", async () => {
    const h = harness({receipt: async () => {throw new Error("read proxy down");}});
    const {result} = renderHook(() => useBscWriteFlow());
    await act(() => result.current.run(h.params()));
    act(() => result.current.stopWaiting());
    expect(result.current.status).toEqual({phase: "unknown", hash: TX});
    expect(result.current.busy).toBe(false);
    const ok = harness();
    const done = renderHook(() => useBscWriteFlow());
    await act(() => done.result.current.run(ok.params()));
    act(() => done.result.current.stopWaiting());
    expect(done.result.current.status).toEqual({phase: "success", hash: TX});
  });
  it("offers Stop waiting on the status line, and keeps the BscScan link after it", () => {
    const stop = vi.fn();
    const {rerender} = render(<BscStatusLine status={{phase: "pending", hash: TX, unresolved: true}} onStopWaiting={stop} />);
    fireEvent.click(screen.getByRole("button", {name: "Stop waiting (it may still confirm; check your wallet before sending again)"}));
    expect(stop).toHaveBeenCalled();
    rerender(<BscStatusLine status={{phase: "pending", hash: TX}} onStopWaiting={stop} />);
    expect(screen.queryByRole("button", {name: /Stop waiting/})).toBeNull();
    rerender(<BscStatusLine status={{phase: "unknown", hash: TX}} />);
    expect(screen.getByRole("link", {name: "view on BscScan"})).toHaveAttribute("href", `https://bscscan.com/tx/${TX}`);
    expect(screen.getByText(/may still confirm/)).toBeInTheDocument();
  });
});
