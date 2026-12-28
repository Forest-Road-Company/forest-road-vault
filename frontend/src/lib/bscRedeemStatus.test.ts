import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {encodeAbiParameters, encodeErrorResult, encodeEventTopics, type Address, type Hex} from "viem";
import {BSC_HEAD, COMPOSER, ETH_HEAD, GUID, NOW, OWNER, healthyChains} from "@/test/fixtures/bscRedeem";
import {STARGATE_ABI} from "./bscBridge";
import {bridgeJson} from "./bscBuyQuote";
import {BSC_USDT_POOL, OFT_SEND_ABI, REDEEM, REDEEM_COMPOSER_BINDINGS as B, REDEEM_ERRORS_ABI, REDEEM_EVENTS_ABI} from "./bscRedeem";
import {displayPhase, parseRedeemStatus} from "./bscRedeemStatus";
import {BSC_CONFIRMATIONS, bscBlockAtOrBefore, parseStatusInput, readRedeemStatus, type RawLog, type RedeemStatusReader} from "./bscRedeemStatus.server";
import {clearComposerVerificationCache} from "./bscRedeemQuote";

const TX = `0x${"5e".repeat(32)}` as Hex;
const RETURN_GUID = `0x${"cd".repeat(32)}` as Hex;
const ZERO32 = `0x${"0".repeat(64)}` as Hex;
// A fresh process per test: a cached composer verification would otherwise mask a wiring change (item 3.21).
beforeEach(() => {vi.spyOn(Date, "now").mockReturnValue(NOW); clearComposerVerificationCache();});
afterEach(() => vi.restoreAllMocks());

function oftSentLog(oft: Address, from: Address = OWNER, dstEid = 30101): RawLog {
  return {address: oft, topics: encodeEventTopics({abi: OFT_SEND_ABI, eventName: "OFTSent", args: {guid: GUID, fromAddress: from}}) as Hex[],
    data: encodeAbiParameters([{type: "uint32"}, {type: "uint256"}, {type: "uint256"}], [dstEid, 10n ** 19n, 10n ** 19n]), transactionHash: TX, blockNumber: BSC_HEAD - 100n};
}
type Setup = ReturnType<typeof healthyChains> & {r: RedeemStatusReader; logs: RawLog[]; receipt: Awaited<ReturnType<RedeemStatusReader["bscReceipt"]>>};
function setup(state = 2, extra: {seen?: bigint; remaining?: bigint; claimable?: bigint; market?: boolean; credit?: bigint} = {}): Setup {
  const c = healthyChains() as Setup;
  c.logs = [];
  c.receipt = {status: "success", from: OWNER, to: c.config.bindings.oft, blockNumber: BSC_HEAD - 100n, blockHash: `0x${"aa".repeat(32)}`, logs: [oftSentLog(c.config.bindings.oft)]};
  c.eth.set(COMPOSER, "requests", [OWNER, state, 50, 50, true, 10n ** 25n, 7n, extra.credit ?? 6n * 10n ** 14n, state === 3 ? RETURN_GUID : ZERO32, state === 3 ? 10_407_280n : 0n, state === 3 ? 10_386_465n : 0n]);
  c.eth.set(COMPOSER, "minUsdtPerUsdfr", REDEEM.maxFloor).set(COMPOSER, "soldAtMarket", extra.market ?? false).set(COMPOSER, "settledSeenAt", extra.seen ?? 0n);
  c.eth.set(B.queue, "request", [COMPOSER, extra.remaining ?? 0n, extra.claimable ?? 104n * 10n ** 17n, 3n, 500n]).set(B.queue, "eligibleToSettleAt", 600n);
  c.eth.set(COMPOSER, "quoteParOnBsc", [10_400_000n, 10_407_280n, 10_386_465n, 10_348_000n]);
  c.eth.set(B.endpoint, "composeQueue", ZERO32);
  c.r = {eth: c.eth, bsc: c.bsc, bscReceipt: async () => c.receipt,
    logs: async (chain, at, topics, from, to) => c.logs.filter(l => (chain === "ethereum") === (at.toLowerCase() === COMPOSER.toLowerCase()) && l.blockNumber >= from && l.blockNumber <= to
      && (topics[1] === undefined || l.topics[1]?.toLowerCase() === (topics[1] as Hex).toLowerCase()))};
  return c;
}
const byTx = {account: OWNER, sourceHash: TX, cursor: {}};
const byGuid = {guid: GUID, cursor: {}};

describe("source on BNB Chain", () => {
  it("is pending until the receipt exists, then confirming for 20 blocks", async () => {
    const c = setup(); c.receipt = null;
    expect((await readRedeemStatus(c.config, byTx, c.r)).source).toEqual({hash: TX, status: "pending"});
    const c2 = setup(); c2.bsc.head = {...c2.bsc.head, number: BSC_HEAD - 100n + BSC_CONFIRMATIONS - 1n};
    const s = await readRedeemStatus(c2.config, byTx, c2.r);
    expect(s.source?.status).toBe("confirming");
    expect(s.guid).toBe(GUID);
    expect(displayPhase(s)).toBe("source-confirming");
  });
  it("reports a reverted send as nothing having left the wallet", async () => {
    const c = setup(); c.receipt = {...c.receipt!, status: "reverted"};
    expect(displayPhase(await readRedeemStatus(c.config, byTx, c.r))).toBe("source-reverted");
  });
  it("refuses another wallet's transaction, another contract, or a send to another chain", async () => {
    const a = setup(); a.receipt = {...a.receipt!, from: "0x1111111111111111111111111111111111111111"};
    await expect(readRedeemStatus(a.config, byTx, a.r)).rejects.toThrow(/not this wallet's/);
    const b = setup(); b.receipt = {...b.receipt!, to: B.usdtPool};
    await expect(readRedeemStatus(b.config, byTx, b.r)).rejects.toThrow(/not this wallet's/);
    const d = setup(); d.receipt = {...d.receipt!, logs: [oftSentLog(d.config.bindings.oft, OWNER, 30110)]};
    await expect(readRedeemStatus(d.config, byTx, d.r)).rejects.toThrow(/did not send sUSDfr to Ethereum/);
  });
});

describe("on Ethereum", () => {
  it("distinguishes in flight from delivered-but-not-composed before the composer knows the request", async () => {
    const c = setup(0);
    expect(displayPhase(await readRedeemStatus(c.config, byTx, c.r))).toBe("in-flight");
    c.eth.set(B.endpoint, "composeQueue", `0x${"77".repeat(32)}`);
    expect(displayPhase(await readRedeemStatus(c.config, byTx, c.r))).toBe("awaiting-compose");
  });
  it("reads a queued request with its earliest settlement and no par quote", async () => {
    const c = setup(2, {remaining: 5n, claimable: 0n});
    const s = await readRedeemStatus(c.config, byTx, c.r);
    expect(displayPhase(s)).toBe("queued");
    expect(s.ethereum?.queue).toEqual({remaining: 5n, claimable: 0n, requestedAt: 500n, eligibleAt: 600n});
    expect(s.ethereum?.par).toBeNull();
    expect(c.eth.calls.some(x => x.name === "quoteParOnBsc")).toBe(false);
  });
  it("quotes 1:1 with eth_call once fully settled, and reports the current return fee", async () => {
    const c = setup(2, {seen: 100n});
    const s = await readRedeemStatus(c.config, byGuid, c.r);
    expect(s.ethereum?.par).toEqual({usdcAtPar: 10_400_000n, usdtOut: 10_407_280n, bscReceipt: 10_386_465n, minimumUsdt: 10_348_000n});
    expect(s.ethereum?.returnFee).toBe(4n * 10n ** 14n);
    expect(displayPhase(s)).toBe("settled-open");
  });
  it("reads the contract's last unpause and counts the window from it", async () => {
    // Corrovera addendum review (20 November 2026), BA-E1-02: noted long ago, but governance unpaused an hour ago, so
    // the window is reserved again for 23 hours, as the contract counts it.
    const head = BigInt(NOW / 1000);
    const c = setup(2, {seen: 100n});
    c.eth.set(COMPOSER, "lastUnpausedAt", head - 3_600n);
    const s = await readRedeemStatus(c.config, byGuid, c.r);
    expect(s.ethereum?.lastUnpausedAt).toBe(head - 3_600n);
    expect(displayPhase(s)).toBe("settled-reserved");
    expect(c.eth.calls.some(x => x.name === "lastUnpausedAt")).toBe(true);
    const failed = setup(2, {seen: 100n});
    failed.eth.set(COMPOSER, "lastUnpausedAt", new Error("read failed"));
    await expect(readRedeemStatus(failed.config, byGuid, failed.r)).rejects.toThrow();
    expect(() => parseRedeemStatus(JSON.parse(bridgeJson({...s, ethereum: {...s.ethereum, lastUnpausedAt: undefined}})))).toThrow(/last unpause time/);
  });
  it("names a reverting par quote instead of failing the whole status", async () => {
    const c = setup(2);
    c.eth.set(COMPOSER, "quoteParOnBsc", Object.assign(new Error("execution reverted"), {data: encodeErrorResult({abi: REDEEM_ERRORS_ABI, errorName: "NotFullySettled"})}));
    const s = await readRedeemStatus(c.config, byGuid, c.r);
    expect(s.ethereum?.par).toBeNull();
    expect(s.ethereum?.parError).toBe("NotFullySettled");
    expect(displayPhase(s)).toBe("settled-unnoted");
  });
  it("refuses a request that belongs to another wallet, and a queue record the composer does not own", async () => {
    const a = setup(2);
    await expect(readRedeemStatus(a.config, {...byGuid, account: "0x1111111111111111111111111111111111111111"}, a.r)).rejects.toThrow(/another wallet/);
    const b = setup(2); b.eth.set(B.queue, "request", [OWNER, 0n, 1n, 0n, 0n]);
    await expect(readRedeemStatus(b.config, byGuid, b.r)).rejects.toThrow(/does not belong/);
  });
  it("refuses a composer with different wiring and a stale Ethereum head", async () => {
    const a = setup(2); a.eth.set(COMPOSER, "usdtPool", "0x0000000000000000000000000000000000000002");
    await expect(readRedeemStatus(a.config, byGuid, a.r)).rejects.toThrow(/wiring/);
    const b = setup(2); b.eth.head = {...b.eth.head, timestamp: b.eth.head.timestamp - 91n};
    await expect(readRedeemStatus(b.config, byGuid, b.r)).rejects.toThrow(/Stale/);
  });
});

describe("delivery on BNB Chain", () => {
  const completion = (block: bigint, market = false): RawLog => ({address: COMPOSER, transactionHash: `0x${"0c".repeat(32)}`, blockNumber: block,
    topics: encodeEventTopics({abi: REDEEM_EVENTS_ABI, eventName: market ? "ExitSoldAtMarket" : "ExitCompleted", args: {guid: GUID, owner: OWNER, returnGuid: RETURN_GUID}}) as Hex[], data: "0x"});
  const received = (block: bigint): RawLog => ({address: BSC_USDT_POOL, transactionHash: `0x${"de".repeat(32)}`, blockNumber: block,
    topics: encodeEventTopics({abi: STARGATE_ABI, eventName: "OFTReceived", args: {guid: RETURN_GUID, toAddress: OWNER}}) as Hex[],
    data: encodeAbiParameters([{type: "uint32"}, {type: "uint256"}], [30101, 10_386_465n])});
  it("finds the completion, the BNB Chain block of that time, and the Stargate receipt", async () => {
    const c = setup(3);
    c.logs.push(completion(ETH_HEAD - 100n), received(BSC_HEAD - 50n));
    const s = await readRedeemStatus(c.config, byGuid, c.r);
    expect(s.delivery).toEqual({hash: `0x${"de".repeat(32)}`, amount: 10_386_465n, block: BSC_HEAD - 50n});
    expect(displayPhase(s)).toBe("delivered-par");
    expect(s.cursor.completionBlock).toBe(ETH_HEAD - 100n);
  });
  it("advances bounded cursors without claiming delivery, and resumes from them", async () => {
    const c = setup(3, {market: true});
    const first = await readRedeemStatus(c.config, byGuid, c.r);
    expect(first.delivery).toBeNull();
    expect(first.cursor.completionBlock).toBeUndefined();
    // CRV-WEB-23: ETH_FINALITY_LAG = 2n keeps the resumed cursor safely behind unconfirmed head blocks.
    expect(first.cursor.ethFrom).toBe(ETH_HEAD - 1n);
    expect(displayPhase(first)).toBe("completed-market");
    c.logs.push(completion(ETH_HEAD - 50n, true));
    const second = await readRedeemStatus(c.config, {...byGuid, cursor: {}}, c.r);
    expect(second.cursor.completionBlock).toBe(ETH_HEAD - 50n);
    expect(second.cursor.bscFrom).toBeDefined();
    // CRV-WEB-23: BSC_FINALITY_LAG = 15n keeps the resumed cursor behind shallow BSC reorgs.
    expect(second.cursor.bscFrom).toBe(c.bsc.head.number - 15n + 1n);
    c.bsc.head = {...c.bsc.head, number: c.bsc.head.number + 50n};
    c.logs.push(received(second.cursor.bscFrom! + 3n));
    const third = await readRedeemStatus(c.config, {...byGuid, cursor: second.cursor}, c.r);
    expect(third.delivery?.block).toBe(second.cursor.bscFrom! + 3n);
  });
  it("binary-searches the last BNB Chain block at or before a time within bounded RPC probes, including concave curves (M-4, R1-LOW-1)", async () => {
    const {bsc} = healthyChains();
    const blockSpy = vi.spyOn(bsc, "block");
    expect(await bscBlockAtOrBefore(bsc, bsc.head.timestamp - 100n)).toBe(bsc.head.number - 100n);
    // Linear BSC timestamps converge immediately via interpolation instead of 28-40 sequential probes.
    expect(blockSpy.mock.calls.length).toBeLessThanOrEqual(8);
    expect(await bscBlockAtOrBefore(bsc, bsc.head.timestamp + 5n)).toBe(bsc.head.number);
    // Concave block-time speedup across >6M blocks still converges to the exact last block <= timestamp.
    const concaveHead = {number: 138_700_000n, hash: bsc.head.hash, timestamp: 1_800_000_000n};
    const tsAt = (n: bigint) => {
      const span = concaveHead.number - 132_616_430n;
      const offset = n - 132_616_430n;
      // Convex in offset => concave timestamp curve (block times got faster toward head).
      return concaveHead.timestamp - (span - offset) * 2n - ((span - offset) * (span - offset)) / span;
    };
    const concaveBsc = {
      chainId: bsc.chainId,
      code: bsc.code.bind(bsc),
      read: bsc.read.bind(bsc),
      async block(number?: bigint) {
        if (number === undefined) return concaveHead;
        return {number, hash: bsc.head.hash, timestamp: tsAt(number)};
      },
    };
    const targetBlock = 135_123_456n;
    expect(await bscBlockAtOrBefore(concaveBsc, tsAt(targetBlock), 132_616_430n)).toBe(targetBlock);
  });
  it("keeps Ethereum completion eth_getLogs windows at most 9,000 blocks wide and resumes cleanly across polls", async () => {
    const c = setup(3);
    const wideStart = ETH_HEAD - 250_000n;
    const config = {...c.config, redeem: {...c.config.redeem, ethereumStartBlock: wideStart}};
    const ethSpans: Array<readonly [bigint, bigint]> = [];
    const origLogs = c.r.logs.bind(c.r);
    const wrapped: RedeemStatusReader = {
      ...c.r,
      async logs(chain, at, topics, from, to) {
        if (chain === "ethereum") ethSpans.push([from, to]);
        return origLogs(chain, at, topics, from, to);
      },
    };
    const completionBlock = wideStart + 225_000n;
    c.logs.push(completion(completionBlock), received(BSC_HEAD - 50n));
    const first = await readRedeemStatus(config, byGuid, wrapped);
    expect(first.cursor.completionBlock).toBeUndefined();
    expect(ethSpans).toHaveLength(24);
    for (const [from, to] of ethSpans) {
      expect(to - from + 1n).toBeLessThanOrEqual(9_000n);
    }
    expect(first.cursor.ethFrom).toBe(wideStart + 216_000n);
    const second = await readRedeemStatus(config, {...byGuid, cursor: first.cursor}, wrapped);
    expect(second.cursor.completionBlock).toBe(completionBlock);
    for (const [from, to] of ethSpans) {
      expect(to - from + 1n).toBeLessThanOrEqual(9_000n);
    }
  });
});

describe("wire format", () => {
  it("round-trips through JSON and parses strictly", async () => {
    const c = setup(2, {seen: 100n});
    const s = await readRedeemStatus(c.config, byTx, c.r);
    expect(parseRedeemStatus(JSON.parse(bridgeJson(s)))).toEqual(s);
    expect(() => parseRedeemStatus({...JSON.parse(bridgeJson(s)), compose: "maybe"})).toThrow();
    expect(() => parseRedeemStatus({...JSON.parse(bridgeJson(s)), source: {hash: TX, status: "lost"}})).toThrow();
  });
  it("requires a transaction hash with its wallet, or a redemption id", () => {
    expect(() => parseStatusInput({})).toThrow(/required/);
    expect(() => parseStatusInput({sourceHash: TX})).toThrow(/wallet/);
    expect(parseStatusInput({guid: GUID, cursor: {bscFrom: "5"}})).toEqual({guid: GUID, cursor: {bscFrom: 5n}});
  });
});
