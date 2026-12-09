import {describe, expect, it} from "vitest";
import type {Address, Hex} from "viem";
import {OVERFLOW_KEY, QUARANTINE_KEY, REMOVED_KEY, jsonArrayElements, redeemJournal, type RedeemRecord} from "./bscRedeemJournal";

const OWNER = "0x9999999999999999999999999999999999999999" as Address;
const KEY = `frv:bsc-redeem:v1:${OWNER.toLowerCase()}`;
const HASH = `0x${"5e".repeat(32)}` as Hex;
const GUID = `0x${"ab".repeat(32)}` as Hex;
function store(initial?: string) {
  const m = new Map<string, string>();
  if (initial !== undefined) m.set(KEY, initial);
  return {m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => {m.set(k, v);}};
}
const rec = (createdAt: number, over: Partial<RedeemRecord> = {}): RedeemRecord => ({version: 1, account: OWNER, createdAt, phase: "wallet", ...over});
const good = (createdAt: number, over: Record<string, unknown> = {}) => JSON.stringify({version: 1, account: OWNER, createdAt, phase: "wallet", ...over});

describe("one unreadable record never takes the list down (Corrovera BP-W1-08)", () => {
  it("reads every good record around a bad one, and keeps the bad one byte for byte on a later write", () => {
    const bad = `{"version": 9,  "odd":"\\u00e9 [x], {y}"}`;
    const s = store(`[${good(1)},${bad},${good(2, {phase: "submitted", sourceHash: HASH})}]`);
    const j = redeemJournal(s, OWNER);
    const loaded = j.load();
    expect(loaded.records.map(r => r.createdAt)).toEqual([1, 2]);
    expect(loaded.unreadable).toBe(1);
    expect(loaded.quarantined).toBeNull();
    j.add(rec(3));
    expect(s.m.get(KEY)).toContain(bad);
    expect(jsonArrayElements(s.m.get(KEY)!)).toEqual([good(1), bad, good(2, {phase: "submitted", sourceHash: HASH}), good(3)]);
    j.update(1, {phase: "submitted", sourceHash: HASH.replace("5e", "6e") as Hex});
    expect(s.m.get(KEY)).toContain(bad);
  });
  it("counts unreadable entries towards the 200-record limit", () => {
    const s = store(`[${Array.from({length: 200}, () => `{"x":1}`).join(",")}]`);
    expect(redeemJournal(s, OWNER).add(rec(1)).map(r => r.createdAt)).toEqual([1]);
    expect(jsonArrayElements(s.m.get(KEY)!)).toHaveLength(200);
  });
  it.each([["not JSON", "{oops"], ["not an array", `{"a":1}`], ["too large", `[${"\"x\",".repeat(70_000)}"x"]`]])("moves a value that is %s aside once, and starts a fresh list", (_name, raw) => {
    const s = store(raw);
    const j = redeemJournal(s, OWNER, () => 1_234);
    const loaded = j.load();
    expect(loaded).toEqual({records: [], unreadable: 0, quarantined: QUARANTINE_KEY(OWNER, 1_234)});
    expect(s.m.get(QUARANTINE_KEY(OWNER, 1_234))).toBe(raw);
    expect(s.m.get(KEY)).toBe("[]");
    // Sending works after quarantine.
    expect(j.add(rec(5)).map(r => r.createdAt)).toEqual([5]);
    expect(j.load().quarantined).toBeNull();
  });
  it("splits a JSON array into its elements' exact text", () => {
    expect(jsonArrayElements(` [ 1 , "a,]" , {"b":[2,3]} , null ] `)).toEqual(["1", "\"a,]\"", "{\"b\":[2,3]}", "null"]);
    expect(jsonArrayElements("[]")).toEqual([]);
    expect(jsonArrayElements("{}")).toBeNull();
    expect(jsonArrayElements("[1,")).toBeNull();
  });
});

describe("removing a record that never confirmed (Corrovera BP-W1-06, AE-W-16)", () => {
  it("removes a wallet or unconfirmed submitted record into an archive that keeps its hash", () => {
    const s = store();
    const j = redeemJournal(s, OWNER, () => 99);
    j.add(rec(1)); j.add(rec(2, {phase: "submitted", sourceHash: HASH}));
    expect(j.removeUnconfirmed(2).map(r => r.createdAt)).toEqual([1]);
    const archive = JSON.parse(s.m.get(REMOVED_KEY(OWNER))!);
    expect(archive).toEqual([{version: 1, account: OWNER, createdAt: 2, phase: "submitted", sourceHash: HASH, removedAt: 99}]);
    expect(j.removeUnconfirmed(1)).toEqual([]);
  });
  it("refuses a record with a redemption id", () => {
    const s = store();
    const j = redeemJournal(s, OWNER);
    j.add(rec(1, {phase: "tracking", guid: GUID}));
    expect(() => j.removeUnconfirmed(1)).toThrow(/never removed/);
    expect(j.load().records).toHaveLength(1);
    expect(s.m.has(REMOVED_KEY(OWNER))).toBe(false);
  });
  it("keeps the last 50 removed records, and refuses to remove when the archive is unreadable", () => {
    const s = store();
    const j = redeemJournal(s, OWNER);
    for (let i = 1; i <= 52; i++) {j.add(rec(i)); j.removeUnconfirmed(i);}
    const archive = JSON.parse(s.m.get(REMOVED_KEY(OWNER))!) as {createdAt: number}[];
    expect(archive.map(r => r.createdAt)).toEqual(Array.from({length: 50}, (_, i) => i + 3));
    s.m.set(REMOVED_KEY(OWNER), "{broken");
    j.add(rec(100));
    expect(() => j.removeUnconfirmed(100)).toThrow(/archive is unreadable/);
    expect(j.load().records.map(r => r.createdAt)).toEqual([100]);
  });
});

describe("WEB-03: capacity eviction preserves unfinished GUID-bearing redemptions", () => {
  it("retains index-0 unfinished GUID record when adding a 201st entry by evicting a terminal record first", () => {
    const s = store();
    const j = redeemJournal(s, OWNER, () => 500);
    // Index 0: unfinished GUID-bearing redemption
    j.add(rec(1, {phase: "tracking", guid: GUID, sourceHash: HASH}));
    // Index 1: completed terminal redemption (must be evicted before index 0)
    j.add(rec(2, {phase: "tracking", guid: `0x${"cd".repeat(32)}` as Hex, terminal: true}));
    // Fill remaining 198 slots with unfinished entries
    for (let i = 3; i <= 200; i++) {
      j.add(rec(i, {phase: "tracking", guid: `0x${i.toString(16).padStart(64, "0")}` as Hex}));
    }
    expect(j.load().records).toHaveLength(200);

    // 201st record triggers capacity eviction
    const after = j.add(rec(201, {phase: "tracking", guid: `0x${"fe".repeat(32)}` as Hex}));
    expect(after).toHaveLength(200);
    expect(after.some(r => r.createdAt === 1 && r.guid === GUID)).toBe(true);
    expect(after.some(r => r.createdAt === 2)).toBe(false);
    // Terminal eviction does not need the unfinished overflow archive
    expect(s.m.has(OVERFLOW_KEY(OWNER))).toBe(false);
  });

  it("archives an evicted unfinished GUID-bearing record into OVERFLOW_KEY when all 200 entries are unfinished GUIDs", () => {
    const s = store();
    const j = redeemJournal(s, OWNER, () => 777);
    for (let i = 1; i <= 200; i++) {
      j.add(rec(i, {phase: "tracking", guid: `0x${i.toString(16).padStart(64, "0")}` as Hex}));
    }
    const after = j.add(rec(201, {phase: "tracking", guid: `0x${"ee".repeat(32)}` as Hex}));
    expect(after).toHaveLength(200);
    expect(after.some(r => r.createdAt === 201)).toBe(true);
    // Oldest unfinished GUID (createdAt === 1) was moved safely into overflow archive, never silently dropped
    const overflow = j.loadOverflow();
    expect(overflow).toHaveLength(1);
    expect(overflow[0]).toMatchObject({createdAt: 1, guid: `0x${"1".padStart(64, "0")}`});
    expect(s.m.get(OVERFLOW_KEY(OWNER))).toContain(`"archivedAt":777`);
  });
});
