import {existsSync, readFileSync} from "node:fs";
import {resolve} from "node:path";
import {describe, expect, it} from "vitest";
import {getAddress, type Hex} from "viem";
import {FakeChain, QUEUE_IMPLEMENTATION_WORD} from "@/test/fixtures/bscRedeem";
import {REDEEM_COMPOSER_BINDINGS as B, REDEEM_FREEZE_READS, REDEEM_REVIEWED_QUEUE_IMPLEMENTATIONS} from "./bscRedeem";
import {implementationFromSlot, parseSettlement, readSettlementFreeze, settlementCauses} from "./bscRedeemFreeze";

const SLOT_KEY = `${B.queue.toLowerCase()}:${REDEEM_FREEZE_READS.implementationSlot}`;
const LISTED_PAST_DUE = getAddress("0x00000000000000000000000000000000000fa11e");
function chain(lock: boolean | Error, word: Hex | Error = QUEUE_IMPLEMENTATION_WORD, exposure?: bigint | Error) {
  const eth = new FakeChain(1, 1_000n);
  eth.set(REDEEM_FREEZE_READS.reserves, "reserveLossExitsLocked", lock);
  eth.words.set(SLOT_KEY, word);
  if (exposure !== undefined) eth.set(REDEEM_FREEZE_READS.vault, "unresolvedPastDueExposure", exposure);
  return eth;
}
const wordFor = (a: string) => `0x${"0".repeat(24)}${a.slice(2).toLowerCase()}` as Hex;
/** A further reviewed implementation that freezes on past-due exposure, added for these tests only. */
function withPastDueImplementation<T>(f: () => Promise<T>): Promise<T> {
  const map = REDEEM_REVIEWED_QUEUE_IMPLEMENTATIONS as Map<string, {pastDueFreeze: boolean}>;
  map.set(LISTED_PAST_DUE, {pastDueFreeze: true});
  return f().finally(() => map.delete(LISTED_PAST_DUE));
}

describe("queue settlement freeze (Corrovera BA-E1-04 with BF-SW-02)", () => {
  it("is open with no lock on the reviewed v2 queue, which does not read past-due exposure", async () => {
    const eth = chain(false);
    expect(await readSettlementFreeze(eth, 1_000n)).toEqual({state: "open", reserveLossLocked: false, pastDueWei: null});
    expect(eth.calls.map(c => c.name)).toEqual(["reserveLossExitsLocked"]);
    expect(eth.storageCalls).toEqual([{at: B.queue, slot: REDEEM_FREEZE_READS.implementationSlot}]);
  });
  it("is frozen by the reserve's loss lock", async () => {
    expect(await readSettlementFreeze(chain(true), 1_000n)).toEqual({state: "frozen", reserveLossLocked: true, pastDueWei: null});
  });
  it("is frozen by past-due exposure on a listed past-due implementation, and open at zero exposure", () => withPastDueImplementation(async () => {
    expect(await readSettlementFreeze(chain(false, wordFor(LISTED_PAST_DUE), 5n), 1_000n)).toEqual({state: "frozen", reserveLossLocked: false, pastDueWei: 5n});
    expect(await readSettlementFreeze(chain(false, wordFor(LISTED_PAST_DUE), 0n), 1_000n)).toEqual({state: "open", reserveLossLocked: false, pastDueWei: 0n});
  }));
  it("lists the LMV release's queue implementation as freezing on past-due exposure, after its bytecode check (E3)", async () => {
    const lmv = getAddress("0x35E39a47DF8aFE08F953FfA0E81C8C82C925fE4a");
    expect([...REDEEM_REVIEWED_QUEUE_IMPLEMENTATIONS]).toEqual([
      [getAddress("0xF37ccE1ff57F91504252C6cBb9CA9c481c80D9c1"), {pastDueFreeze: false}],
      [lmv, {pastDueFreeze: true}],
    ]);
    // With the queue proxy pointing at it, the page reads past-due exposure and freezes on it.
    const eth = chain(false, wordFor(lmv), 9n);
    expect(await readSettlementFreeze(eth, 1_000n)).toEqual({state: "frozen", reserveLossLocked: false, pastDueWei: 9n});
    expect(eth.calls.map(c => c.name).sort()).toEqual(["reserveLossExitsLocked", "unresolvedPastDueExposure"]);
    expect(await readSettlementFreeze(chain(false, wordFor(lmv), 0n), 1_000n)).toEqual({state: "open", reserveLossLocked: false, pastDueWei: 0n});
  });
  it("is unknown on an implementation this page has not been reviewed against, unless the lock already freezes it", async () => {
    expect(await readSettlementFreeze(chain(false, wordFor("0x00000000000000000000000000000000000beef1")), 1_000n)).toEqual({state: "unknown", reserveLossLocked: false, pastDueWei: null});
    expect((await readSettlementFreeze(chain(true, wordFor("0x00000000000000000000000000000000000beef1")), 1_000n)).state).toBe("frozen");
  });
  it("throws on each failed read and on a malformed slot word", async () => {
    await expect(readSettlementFreeze(chain(new Error("down")), 1_000n)).rejects.toThrow(/down/);
    await expect(readSettlementFreeze(chain(false, new Error("down")), 1_000n)).rejects.toThrow(/down/);
    await expect(withPastDueImplementation(() => readSettlementFreeze(chain(false, wordFor(LISTED_PAST_DUE), new Error("down")), 1_000n))).rejects.toThrow(/down/);
    for (const word of [`0x01${"0".repeat(22)}${"ab".repeat(20)}`, "0x1234", `0x${"0".repeat(64)}`] as Hex[]) {
      await expect(readSettlementFreeze(chain(false, word), 1_000n)).rejects.toThrow(/implementation slot/);
    }
    expect(() => implementationFromSlot(undefined)).toThrow(/implementation slot/);
  });
  it("names its causes", () => {
    expect(settlementCauses({state: "frozen", reserveLossLocked: true, pastDueWei: 3n})).toBe("the reserve has locked exits after a loss; a facility payment is past due and unresolved");
    expect(settlementCauses({state: "unknown", reserveLossLocked: false, pastDueWei: null})).toBe("the cause could not be confirmed");
  });
  it("parses only a consistent state; unread only where allowed", () => {
    expect(parseSettlement({state: "unread"}, true)).toEqual({state: "unread"});
    expect(() => parseSettlement({state: "unread"}, false)).toThrow();
    expect(parseSettlement({state: "frozen", reserveLossLocked: false, pastDueWei: "7"}, false)).toEqual({state: "frozen", reserveLossLocked: false, pastDueWei: 7n});
    expect(() => parseSettlement({state: "open", reserveLossLocked: false, pastDueWei: "7"}, false)).toThrow();
    expect(() => parseSettlement({state: "frozen", reserveLossLocked: false, pastDueWei: null}, false)).toThrow();
  });
});

describe("the reviewed queue implementations agree with Forest Road's executor (AE-W-18)", () => {
  // The public frontend sync does not carry the executor: skip honestly here, fail where FRV_REQUIRE_CROSS_PACKAGE=1 (the
  // frontend-bsc CI job). The LMV implementation joined both lists after its bytecode check (E3), never predicted.
  const abi = resolve(process.cwd(), "../bsc-redeem-executor/src/abi.ts");
  const present = existsSync(abi);
  it.runIf(present || process.env.FRV_REQUIRE_CROSS_PACKAGE === "1")("lists exactly the executor's implementations with the same flags", () => {
    expect(present, "../bsc-redeem-executor/src/abi.ts is required here").toBe(true);
    const text = readFileSync(abi, "utf8");
    const block = text.slice(text.indexOf("export const REVIEWED_QUEUE_IMPLEMENTATIONS"));
    const end = block.indexOf("]);");
    const entries = [...block.slice(0, end).matchAll(/getAddress\("(0x[0-9a-fA-F]{40})"\),\s*Object\.freeze\(\{pastDueFreeze:\s*(true|false)\}\)/g)]
      .map(m => [getAddress(m[1]), m[2] === "true"] as const);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries).toEqual([...REDEEM_REVIEWED_QUEUE_IMPLEMENTATIONS].map(([a, f]) => [a, f.pastDueFreeze]));
  });
  it("matches the deployment record's reserves, vault and queue implementation", () => {
    const record = resolve(process.cwd(), "../contracts/deployments/1-production-v2.json");
    if (!existsSync(record)) {expect(process.env.FRV_REQUIRE_CROSS_PACKAGE).not.toBe("1"); return;}
    const d = JSON.parse(readFileSync(record, "utf8")) as Record<string, string>;
    expect(getAddress(d.reserves)).toBe(REDEEM_FREEZE_READS.reserves);
    expect(getAddress(d.vault)).toBe(REDEEM_FREEZE_READS.vault);
    expect(getAddress(d.queue)).toBe(B.queue);
    expect(REDEEM_REVIEWED_QUEUE_IMPLEMENTATIONS.get(getAddress(d.impl_queue))).toEqual({pastDueFreeze: false});
  });
});
