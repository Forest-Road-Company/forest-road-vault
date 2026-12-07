import {describe, expect, it, vi} from "vitest";
import {TransactionReceiptNotFoundError, type Address, type Hex} from "viem";
import {BSC_MAX_DRIFT_BLOCKS, assertBscAligned, assertBscWallet, sendBscCall, waitBscReceipt, walletChainId} from "./bscWrite";
import {redeemJournal} from "./bscRedeemJournal";
import {revertDataOf} from "./bscRevert";

const ACCOUNT = "0x9999999999999999999999999999999999999999" as Address;
const TX = `0x${"5e".repeat(32)}` as Hex;
const provider = (chain = "0x38", accounts = [ACCOUNT]) => ({request: vi.fn(async ({method}: {method: string}) =>
  method === "eth_chainId" ? chain : method === "eth_accounts" ? accounts : method === "eth_sendTransaction" ? TX : null)});
const read = (code = "0x") => ({request: vi.fn(async () => code)}) as never;

describe("BNB Chain wallet checks", () => {
  it("requires BNB Chain, the same account and a standard wallet", async () => {
    await expect(assertBscWallet(provider("0x1"), ACCOUNT, read())).rejects.toThrow(/Switch this wallet to BNB Chain/);
    await expect(assertBscWallet(provider("0x38", ["0x1111111111111111111111111111111111111111"]), ACCOUNT, read())).rejects.toThrow(/account changed/);
    await expect(assertBscWallet(provider(), ACCOUNT, read("0x6000"))).rejects.toThrow(/standard wallets only/);
    await expect(assertBscWallet(provider(), ACCOUNT, read("0xef0100" + "11".repeat(20)))).rejects.toThrow(/standard wallets only/);
    await expect(assertBscWallet(provider(), ACCOUNT, read())).resolves.toBeUndefined();
  });
  it("opens exactly one wallet request, on chain 56, after the final guard", async () => {
    const p = provider(), order: string[] = [];
    p.request.mockImplementation(async ({method}: {method: string}) => {order.push(method); return method === "eth_chainId" ? "0x38" : method === "eth_accounts" ? [ACCOUNT] : TX;});
    const hash = await sendBscCall(p, ACCOUNT, {to: ACCOUNT, data: "0x1234", value: 255n}, read(), () => order.push("guard"));
    expect(hash).toBe(TX);
    expect(order.filter(m => m === "eth_sendTransaction")).toHaveLength(1);
    expect(order.indexOf("guard")).toBeLessThan(order.indexOf("eth_sendTransaction"));
    expect(p.request).toHaveBeenLastCalledWith({method: "eth_sendTransaction", params: [{chainId: "0x38", from: ACCOUNT, to: ACCOUNT, data: "0x1234", value: "0xff"}]});
  });
  it("opens no wallet request when the final guard refuses", async () => {
    const p = provider();
    await expect(sendBscCall(p, ACCOUNT, {to: ACCOUNT, data: "0x", value: 0n}, read(), () => {throw new Error("expired");})).rejects.toThrow("expired");
    expect(p.request.mock.calls.some(([a]) => a.method === "eth_sendTransaction")).toBe(false);
  });
});

describe("the wallet's chain id, read with the shared quantity rule (Corrovera BP-W3-01, AE-W-14)", () => {
  it.each([56, "0x38", "0X38", "56"])("accepts %j as BNB Chain", async chain => {
    expect(walletChainId(chain)).toBe(56n);
    await expect(assertBscWallet({request: vi.fn(async ({method}: {method: string}) => method === "eth_chainId" ? chain : [ACCOUNT])}, ACCOUNT, read())).resolves.toBeUndefined();
  });
  it.each(["0x61", null, 56.5, -1, "abc", undefined, "-56"])("refuses %s", async chain => {
    expect(walletChainId(chain) === 56n).toBe(false);
    await expect(assertBscWallet({request: vi.fn(async ({method}: {method: string}) => method === "eth_chainId" ? chain : [ACCOUNT])}, ACCOUNT, read())).rejects.toThrow(/Switch this wallet to BNB Chain/);
  });
});

describe("the BNB Chain alignment tolerance (Corrovera BP-W2-02)", () => {
  // The app side at block 1,000,000; the wallet side `gap` blocks behind, with the same hash at the common block.
  const side = (head: bigint) => ({request: vi.fn(async ({method}: {method: string}) =>
    method === "eth_chainId" ? "0x38" : method === "eth_blockNumber" ? `0x${head.toString(16)}` : {hash: `0x${"ab".repeat(32)}`})});
  it("is 267 blocks, 120 seconds at 0.4502 seconds a block", () => expect(BSC_MAX_DRIFT_BLOCKS).toBe(267n));
  it("accepts a wallet 200 blocks behind and refuses one 300 behind", async () => {
    await expect(assertBscAligned(side(999_800n), side(1_000_000n) as never)).resolves.toBeUndefined();
    await expect(assertBscAligned(side(999_700n), side(1_000_000n) as never)).rejects.toThrow(/300 blocks apart/);
  });
});

describe("receipts", () => {
  const client = (o: {missing?: number; head: bigint; blockHash?: Hex; status?: "success" | "reverted"; chain?: number}) => {
    let misses = o.missing ?? 0;
    return {getChainId: async () => o.chain ?? 56, getBlockNumber: async () => o.head, getBlock: async () => ({number: 100n, hash: o.blockHash ?? `0x${"bb".repeat(32)}`}),
      getTransactionReceipt: async () => {if (misses-- > 0) throw new TransactionReceiptNotFoundError({hash: TX}); return {transactionHash: TX, blockNumber: 100n, blockHash: `0x${"bb".repeat(32)}`, status: o.status ?? "success"};}};
  };
  const fast = {pollMs: 0, sleep: async () => {}};
  it("waits until the receipt is three blocks deep on the canonical chain", async () => {
    await expect(waitBscReceipt(client({head: 102n, missing: 2}) as never, TX, fast)).resolves.toBe("success");
    await expect(waitBscReceipt(client({head: 102n, status: "reverted"}) as never, TX, fast)).resolves.toBe("reverted");
  });
  it("does not accept a shallow or reorganised receipt, and never resends", async () => {
    await expect(waitBscReceipt(client({head: 101n}) as never, TX, {...fast, timeoutMs: 5})).rejects.toThrow(/may still confirm/);
    await expect(waitBscReceipt(client({head: 200n, blockHash: `0x${"cc".repeat(32)}`}) as never, TX, {...fast, timeoutMs: 5})).rejects.toThrow(/may still confirm/);
    await expect(waitBscReceipt(client({head: 200n, chain: 1}) as never, TX, fast)).rejects.toThrow(/network changed/);
  });
});

describe("revert bytes relay", () => {
  it("extracts only the contract's own bytes from an error chain, never a message or URL", () => {
    expect(revertDataOf({message: "https://rpc.example/key", cause: {data: "0xDEADBEEF00"}})).toBe("0xdeadbeef00");
    expect(revertDataOf({error: {data: {data: "0x12345678"}}})).toBe("0x12345678");
    expect(revertDataOf({data: "0x1234"})).toBeUndefined();
    expect(revertDataOf({data: "https://rpc.example/key"})).toBeUndefined();
    expect(revertDataOf(new Error("x"))).toBeUndefined();
  });
});

describe("saved redemptions", () => {
  const memory = () => {const m = new Map<string, string>(); return {getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m};};
  it("records a wallet handoff, then its hash, and never forgets a sent request", () => {
    const s = memory(), j = redeemJournal(s, ACCOUNT);
    j.add({version: 1, account: ACCOUNT, createdAt: 1, phase: "wallet", amount: 10n, floor: 990_000_000_000_000_000n});
    expect(j.update(1, {phase: "submitted", sourceHash: TX})[0]).toMatchObject({phase: "submitted", sourceHash: TX, amount: 10n});
    expect(j.discardUnsent(1)).toHaveLength(1);
    j.add({version: 1, account: ACCOUNT, createdAt: 2, phase: "wallet"});
    expect(j.discardUnsent(2)).toHaveLength(1);
  });
  it("does not duplicate a tracked transaction and refuses another wallet's or malformed records", () => {
    const s = memory(), j = redeemJournal(s, ACCOUNT);
    j.add({version: 1, account: ACCOUNT, createdAt: 1, phase: "tracking", sourceHash: TX});
    expect(j.add({version: 1, account: ACCOUNT, createdAt: 9, phase: "tracking", sourceHash: TX})).toHaveLength(1);
    expect(() => redeemJournal(s, "0x1111111111111111111111111111111111111111").add({version: 1, account: ACCOUNT, createdAt: 3, phase: "tracking", sourceHash: TX})).toThrow();
    // Corrovera BP-W1-08: an inconsistent record is kept unread rather than failing the whole list, and a value that is
    // not a JSON array is set aside once (bscRedeemJournal.test.ts covers both in full).
    s.setItem(`frv:bsc-redeem:v1:${ACCOUNT.toLowerCase()}`, JSON.stringify([{version: 1, account: ACCOUNT, createdAt: 1, phase: "submitted"}]));
    expect(j.load()).toMatchObject({records: [], unreadable: 1});
    s.setItem(`frv:bsc-redeem:v1:${ACCOUNT.toLowerCase()}`, "{");
    expect(j.load().quarantined).toMatch(/:unreadable:/);
  });
});
