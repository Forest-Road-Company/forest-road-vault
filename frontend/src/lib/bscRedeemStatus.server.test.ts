import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {encodeAbiParameters, encodeEventTopics, type Address, type Hex} from "viem";
import {COMPOSER, GUID, NOW, OWNER, healthyChains} from "@/test/fixtures/bscRedeem";
import {bridgeJson} from "./bscBuyQuote";
import {OFT_SEND_ABI, REDEEM, REDEEM_COMPOSER_BINDINGS as B, REDEEM_FREEZE_READS} from "./bscRedeem";
import {parseRedeemStatus} from "./bscRedeemStatus";
import {parseStatusInput, readRedeemStatus, type RawLog, type RedeemStatusReader} from "./bscRedeemStatus.server";
import {clearComposerVerificationCache} from "./bscRedeemQuote";

const TX = `0x${"5e".repeat(32)}` as Hex;
const ZERO32 = `0x${"0".repeat(64)}` as Hex;
const STRANGER = "0x1111111111111111111111111111111111111111" as Address;
beforeEach(() => {vi.spyOn(Date, "now").mockReturnValue(NOW); clearComposerVerificationCache();});
afterEach(() => vi.restoreAllMocks());

function oftSentLog(oft: Address): RawLog {
  return {address: oft, topics: encodeEventTopics({abi: OFT_SEND_ABI, eventName: "OFTSent", args: {guid: GUID, fromAddress: OWNER}}) as Hex[],
    data: encodeAbiParameters([{type: "uint32"}, {type: "uint256"}, {type: "uint256"}], [30101, 10n ** 19n, 10n ** 19n]), transactionHash: TX, blockNumber: 1_900n};
}
type Setup = ReturnType<typeof healthyChains> & {r: RedeemStatusReader; receipt: Awaited<ReturnType<RedeemStatusReader["bscReceipt"]>>; receipts: Hex[]};
/** A request in `state` (0 None, 1 Held, 2 Queued) owned by `owner`, with no BNB Chain receipt unless one is set. */
function setup(state: number, owner: Address = OWNER): Setup {
  const c = healthyChains() as Setup;
  c.receipt = null; c.receipts = [];
  c.eth.set(COMPOSER, "requests", [owner, state, 50, 50, true, 10n ** 25n, 7n, 6n * 10n ** 14n, ZERO32, 0n, 0n]);
  c.eth.set(COMPOSER, "minUsdtPerUsdfr", REDEEM.maxFloor).set(COMPOSER, "soldAtMarket", false).set(COMPOSER, "settledSeenAt", 0n);
  c.eth.set(B.queue, "request", [COMPOSER, 0n, 104n * 10n ** 17n, 3n, 500n]).set(B.queue, "eligibleToSettleAt", 600n);
  c.eth.set(COMPOSER, "quoteParOnBsc", [10_400_000n, 10_407_280n, 10_386_465n, 10_348_000n]);
  c.eth.set(B.endpoint, "composeQueue", ZERO32);
  c.r = {eth: c.eth, bsc: c.bsc, bscReceipt: async tx => {c.receipts.push(tx); return c.receipt;}, logs: async () => []};
  return c;
}
const lookup = (value: Hex = GUID) => ({account: OWNER, lookup: value, cursor: {}});

describe("Track resolves a pasted value once (Corrovera BP-W1-06)", () => {
  it("is this wallet's BNB Chain transaction when its receipt exists, read once", async () => {
    const c = setup(2);
    c.receipt = {status: "success", from: OWNER, to: c.config.bindings.oft, blockNumber: 1_900n, blockHash: `0x${"aa".repeat(32)}`, logs: [oftSentLog(c.config.bindings.oft)]};
    const s = await readRedeemStatus(c.config, lookup(TX), c.r);
    expect(s.resolved).toBe("source");
    expect(s.source?.hash).toBe(TX);
    expect(s.guid).toBe(GUID);
    expect(c.receipts).toEqual([TX]);
  });
  it("is a redemption id when the composer knows the request, and the owner must be this wallet", async () => {
    const c = setup(2);
    const s = await readRedeemStatus(c.config, lookup(), c.r);
    expect(s.resolved).toBe("guid");
    expect(s.guid).toBe(GUID);
    expect(s.ethereum?.request.state).toBe("Queued");
    const other = setup(2, STRANGER);
    await expect(readRedeemStatus(other.config, lookup(), other.r)).rejects.toThrow(/belongs to another wallet/);
  });
  it("is a redemption id when it waits at the endpoint for its compose", async () => {
    const c = setup(0); c.eth.set(B.endpoint, "composeQueue", `0x${"77".repeat(32)}`);
    const s = await readRedeemStatus(c.config, lookup(), c.r);
    expect(s.resolved).toBe("guid");
    expect(s.compose).toBe("awaiting-compose");
  });
  it("is not found otherwise, and nothing else is read after the composer and the endpoint", async () => {
    const c = setup(0);
    const s = await readRedeemStatus(c.config, lookup(), c.r);
    expect(s).toMatchObject({resolved: "not-found", guid: null, source: null, ethereum: null});
    expect(c.eth.calls.filter(x => !["endpoint", "shareAdapter", "shares", "usdfr", "usdc", "usdt", "controller", "queue", "usdtPool", "router", "quoter", "compliance",
      "bscEid", "swapFee", "minUsdtPerUsdfrFloor", "MAX_MIN_USDT_PER_USDFR", "PAR_EXCLUSIVITY", "minReturnCredit", "MIN_QUEUE_GAS"].includes(x.name)).map(x => x.name)).toEqual(["requests", "composeQueue"]);
    expect(parseRedeemStatus(JSON.parse(bridgeJson(s))).resolved).toBe("not-found");
  });
  it("takes a lookup only with a wallet, and never with a hash or an id beside it", () => {
    expect(parseStatusInput({account: OWNER, lookup: GUID}).lookup).toBe(GUID);
    expect(() => parseStatusInput({lookup: GUID})).toThrow(/wallet is required/);
    expect(() => parseStatusInput({account: OWNER, lookup: GUID, guid: GUID})).toThrow(/exclusive/);
    expect(() => parseStatusInput({account: OWNER, lookup: GUID, sourceHash: TX})).toThrow(/exclusive/);
    expect(() => parseRedeemStatus({guid: null, source: null, compose: null, ethereum: null, delivery: null, cursor: {}, resolved: "maybe"})).toThrow(/lookup result/);
  });
});

describe("a held request's queue settlement freeze (Corrovera BA-E1-04, AE-W-04, AE-W-25)", () => {
  it("reads both freezes and the queue's pause for a held request only", async () => {
    const h = setup(1);
    const held = await readRedeemStatus(h.config, {guid: GUID, cursor: {}}, h.r);
    expect(held.ethereum?.settlement).toEqual({state: "open", reserveLossLocked: false, pastDueWei: null});
    expect(held.ethereum?.queuePaused).toBe(false);
    const c = setup(2);
    const queued = await readRedeemStatus(c.config, {guid: GUID, cursor: {}}, c.r);
    expect(queued.ethereum?.settlement).toBeNull();
    expect(queued.ethereum?.queuePaused).toBeNull();
    expect(c.eth.storageCalls).toEqual([]);
  });
  it("reports a lock as frozen and the queue's own pause", async () => {
    const c = setup(1);
    c.eth.set(REDEEM_FREEZE_READS.reserves, "reserveLossExitsLocked", true).set(B.queue, "paused", true);
    const s = await readRedeemStatus(c.config, {guid: GUID, cursor: {}}, c.r);
    expect(s.ethereum?.settlement).toEqual({state: "frozen", reserveLossLocked: true, pastDueWei: null});
    expect(s.ethereum?.queuePaused).toBe(true);
  });
  it("keeps the rest of the status when a freeze read fails, as unread", async () => {
    for (const fail of [(c: Setup) => c.eth.set(REDEEM_FREEZE_READS.reserves, "reserveLossExitsLocked", new Error("down")),
      (c: Setup) => c.eth.words.set(`${B.queue.toLowerCase()}:${REDEEM_FREEZE_READS.implementationSlot}`, new Error("down"))]) {
      const c = setup(1); fail(c);
      const s = await readRedeemStatus(c.config, {guid: GUID, cursor: {}}, c.r);
      expect(s.ethereum?.settlement).toEqual({state: "unread"});
      expect(s.ethereum?.request.state).toBe("Held");
      expect(parseRedeemStatus(JSON.parse(bridgeJson(s))).ethereum?.settlement).toEqual({state: "unread"});
    }
  });
  it("parses the new fields strictly", async () => {
    const c = setup(1);
    const s = JSON.parse(bridgeJson(await readRedeemStatus(c.config, {guid: GUID, cursor: {}}, c.r)));
    expect(parseRedeemStatus(s).ethereum?.settlement?.state).toBe("open");
    for (const change of [{settlement: undefined}, {settlement: null}, {queuePaused: undefined}, {queuePaused: "no"}, {settlement: {state: "open", reserveLossLocked: true, pastDueWei: null}},
      {settlement: {state: "unread", extra: 1}}, {returnCredit: undefined}, {parUsdt: "-1"}]) {
      expect(() => parseRedeemStatus({...s, ethereum: {...s.ethereum, ...change}})).toThrow();
    }
    // A settlement on a request that is not held is refused too.
    const q = setup(2);
    const queued = JSON.parse(bridgeJson(await readRedeemStatus(q.config, {guid: GUID, cursor: {}}, q.r)));
    expect(() => parseRedeemStatus({...queued, ethereum: {...queued.ethereum, settlement: {state: "open", reserveLossLocked: false, pastDueWei: null}}})).toThrow(/settlement/);
  });
});

describe("Stargate's USDT credit on a settled request (Corrovera BA-E1-01)", () => {
  it("reports the credit and the 1:1 USDT amount beside the return fee", async () => {
    const c = setup(2);
    const s = await readRedeemStatus(c.config, {guid: GUID, cursor: {}}, c.r);
    expect(s.ethereum).toMatchObject({returnFee: 4n * 10n ** 14n, returnCredit: 10n ** 15n, parUsdt: 10_407_280n});
  });
  it("still names the credit when 1:1 needs more of it than Stargate has", async () => {
    const c = setup(2);
    c.eth.set(COMPOSER, "quoteParOnBsc", new Error("reverted"));
    c.eth.set(B.usdtPool, "quoteOFT", (a: readonly unknown[]) => {const p = a[0] as {amountLD: bigint}; return [{minAmountLD: 0n, maxAmountLD: 5_000_000n}, [], {amountSentLD: p.amountLD, amountReceivedLD: p.amountLD}];});
    const s = await readRedeemStatus(c.config, {guid: GUID, cursor: {}}, c.r);
    expect(s.ethereum).toMatchObject({returnFee: null, returnCredit: 5_000_000n, parUsdt: 10_407_280n});
  });
});
