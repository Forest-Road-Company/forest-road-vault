/** Browser record of this wallet's BNB Chain redemptions, so a reload, another tab or a closed laptop never loses
 *  a sent request. The chain stays the source of truth: this only remembers what to look up.
 *
 *  Corrovera BP-W1-08: one unreadable record never takes the list or the form down. Each entry is parsed on its own;
 *  an entry this page cannot read is kept byte for byte on every write and still counts towards the record limit. A
 *  saved value that is not a JSON array, or is too large, moves once to its own key and a fresh list starts. */
import type {Address, Hex} from "viem";
import {hash, uint} from "./bscBridge";
import {parseRedeemCursor, type RedeemCursor} from "./bscRedeemStatus";
import {bridgeJson} from "./bscBuyQuote";

export type RedeemRecord = {
  version: 1; account: Address; createdAt: number;
  /** "wallet": handed to the wallet with no hash yet (outcome unknown until the hash is known). */
  phase: "wallet" | "submitted" | "tracking";
  sourceHash?: Hex; guid?: Hex; amount?: bigint; floor?: bigint; cursor?: RedeemCursor;
  /** True once the redemption reached a verified terminal outcome (delivered/recovered with no ETH credit left, or reverted on BSC). */
  terminal?: boolean;
};
const KEY = (account: Address) => `frv:bsc-redeem:v1:${account.toLowerCase()}`;
/** Where a whole unreadable value moves to, once. */
export const QUARANTINE_KEY = (account: Address, at: number) => `${KEY(account)}:unreadable:${at}`;
/** Where removed unconfirmed records go (AE-W-16): their hashes are never simply deleted. */
export const REMOVED_KEY = (account: Address) => `${KEY(account)}:removed`;
/** Where unfinished records evicted at capacity are preserved instead of silently discarded (WEB-03 / W3). */
export const OVERFLOW_KEY = (account: Address) => `${KEY(account)}:overflow`;
const MAX_RECORDS = 200;
const MAX_REMOVED = 50;
const MAX_BYTES = 200_000;

function parseRecord(v: unknown, account: Address): RedeemRecord {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Saved redemption data is invalid.");
  const r = v as Record<string, unknown>;
  if (r.version !== 1 || typeof r.account !== "string" || r.account.toLowerCase() !== account.toLowerCase() || !Number.isSafeInteger(r.createdAt)
    || !["wallet", "submitted", "tracking"].includes(String(r.phase))) throw new Error("Saved redemption data is invalid.");
  const out: RedeemRecord = {version: 1, account, createdAt: r.createdAt as number, phase: r.phase as RedeemRecord["phase"]};
  if (r.sourceHash !== undefined) out.sourceHash = hash(r.sourceHash);
  if (r.guid !== undefined) out.guid = hash(r.guid);
  if (r.amount !== undefined) out.amount = uint(r.amount, "saved amount");
  if (r.floor !== undefined) out.floor = uint(r.floor, "saved floor");
  if (r.cursor !== undefined) out.cursor = parseRedeemCursor(r.cursor);
  if (r.terminal !== undefined) {
    if (typeof r.terminal !== "boolean") throw new Error("Saved redemption terminal state is invalid.");
    out.terminal = r.terminal;
  }
  if (out.phase === "submitted" && !out.sourceHash || out.phase === "tracking" && !out.sourceHash && !out.guid) throw new Error("Saved redemption data is inconsistent.");
  return out;
}

/** The exact source text of each top-level element of a JSON array, or null when `raw` is not one. */
export function jsonArrayElements(raw: string): string[] | null {
  let parsed: unknown;
  try {parsed = JSON.parse(raw);} catch {return null;}
  if (!Array.isArray(parsed)) return null;
  const out: string[] = [];
  let depth = 0, inString = false, escaped = false, start = -1;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (inString) {
      if (escaped) escaped = false; else if (c === "\\") escaped = true; else if (c === "\"") inString = false;
      continue;
    }
    if (c === "\"") {inString = true; if (depth === 1 && start < 0) start = i; continue;}
    if (c === "[" || c === "{") {
      if (depth === 1 && start < 0) start = i;
      depth++;
      continue;
    }
    if (c === "]" || c === "}") {
      depth--;
      if (depth === 0) {if (start >= 0) out.push(raw.slice(start, i).trim()); start = -1;}
      continue;
    }
    if (depth === 1) {
      if (c === ",") {out.push(raw.slice(start, i).trim()); start = -1;}
      else if (start < 0 && !/\s/.test(c)) start = i;
    }
  }
  return out.length === parsed.length ? out : null;
}

type Entry = {record: RedeemRecord; raw?: undefined} | {record?: undefined; raw: string};
export type JournalLoad = {records: RedeemRecord[]; unreadable: number; quarantined: string | null};

export function redeemJournal(storage: Pick<Storage, "getItem" | "setItem">, account: Address, clock: () => number = Date.now) {
  /** Reads the list entry by entry. A value that is not a JSON array, or is too large, moves once to its own key. */
  const entries = (): {list: Entry[]; quarantined: string | null} => {
    const raw = storage.getItem(KEY(account));
    if (raw === null) return {list: [], quarantined: null};
    const elements = raw.length > MAX_BYTES ? null : jsonArrayElements(raw);
    if (elements === null) {
      const at = QUARANTINE_KEY(account, clock());
      storage.setItem(at, raw);
      if (storage.getItem(at) !== raw) throw new Error("Saved redemption data could not be read or set aside. Nothing was changed.");
      storage.setItem(KEY(account), "[]");
      return {list: [], quarantined: at};
    }
    return {list: elements.map((text): Entry => {
      try {return {record: parseRecord(JSON.parse(text), account)};} catch {return {raw: text};}
    }), quarantined: null};
  };
  const records = (list: Entry[]) => list.flatMap(e => e.record ? [e.record] : []);
  const archiveOverflow = (evicted: RedeemRecord[]) => {
    if (evicted.length === 0) return;
    const raw = storage.getItem(OVERFLOW_KEY(account));
    const prior = raw === null ? [] : jsonArrayElements(raw);
    if (prior === null) {
      throw new Error("The overflow redemption archive is unreadable, so capacity eviction was refused.");
    }
    const appended = evicted.map(r => bridgeJson({...r, archivedAt: clock()}));
    const text = `[${[...prior, ...appended].join(",")}]`;
    storage.setItem(OVERFLOW_KEY(account), text);
    if (storage.getItem(OVERFLOW_KEY(account)) !== text) {
      throw new Error("Unfinished redemptions could not be archived to overflow storage. Nothing was changed.");
    }
  };
  /**
   * Trims to `MAX_RECORDS` without silently losing unfinished GUID-bearing redemptions (WEB-03 / W3):
   * 1) Evict oldest completed/terminal records first.
   * 2) Next evict oldest unreadable raw entries.
   * 3) Next evict oldest unsent wallet-only entries (no hash, no guid).
   * 4) If still over capacity, archive evicted unfinished records (preferring non-GUID before GUID)
   *    into `OVERFLOW_KEY` so every recovery hash/GUID remains preserved locally.
   */
  const trimToCapacity = (list: Entry[]): Entry[] => {
    if (list.length <= MAX_RECORDS) return list;
    const kept = [...list];
    const overflowed: RedeemRecord[] = [];
    while (kept.length > MAX_RECORDS) {
      let idx = kept.findIndex(e => e.record?.terminal === true);
      if (idx < 0) idx = kept.findIndex(e => !e.record);
      if (idx < 0) idx = kept.findIndex(e => e.record && !e.record.guid && !e.record.sourceHash);
      if (idx < 0) idx = kept.findIndex(e => e.record && !e.record.guid);
      if (idx < 0) idx = 0;
      const [removed] = kept.splice(idx, 1);
      if (removed?.record && !removed.record.terminal && (removed.record.guid || removed.record.sourceHash)) {
        overflowed.push(removed.record);
      }
    }
    archiveOverflow(overflowed);
    return kept;
  };
  const save = (list: Entry[]) => {
    const kept = trimToCapacity(list);
    storage.setItem(KEY(account), `[${kept.map(e => e.raw ?? bridgeJson(e.record)).join(",")}]`);
    return records(kept);
  };
  const same = (a: RedeemRecord, b: Pick<RedeemRecord, "createdAt" | "sourceHash" | "guid">) =>
    a.createdAt === b.createdAt || (!!a.sourceHash && a.sourceHash === b.sourceHash) || (!!a.guid && a.guid === b.guid);
  return {
    load(): JournalLoad {
      const {list, quarantined} = entries();
      return {records: records(list), unreadable: list.filter(e => !e.record).length, quarantined};
    },
    /** Reads any unfinished records preserved in overflow storage when active capacity was exceeded. */
    loadOverflow(): RedeemRecord[] {
      const raw = storage.getItem(OVERFLOW_KEY(account));
      if (raw === null) return [];
      const elements = jsonArrayElements(raw);
      if (elements === null) return [];
      const out: RedeemRecord[] = [];
      for (const text of elements) {
        try {out.push(parseRecord(JSON.parse(text), account));} catch {/* skip corrupted archive entry */}
      }
      return out;
    },
    /** Adds a record unless one for the same transaction or redemption id already exists. */
    add(record: RedeemRecord) {
      record = parseRecord(JSON.parse(bridgeJson(record)), account);
      const {list} = entries();
      if (records(list).some(r => same(r, record))) return records(list);
      return save([...list, {record}]);
    },
    update(createdAt: number, patch: Partial<Pick<RedeemRecord, "phase" | "sourceHash" | "guid" | "cursor" | "terminal">>) {
      const {list} = entries();
      const index = list.findIndex(e => e.record?.createdAt === createdAt);
      if (index < 0) return records(list);
      const merged = parseRecord(JSON.parse(bridgeJson({...list[index].record, ...patch})), account);
      return save(list.map((e, i): Entry => i === index ? {record: merged} : e));
    },
    /** Removes only a record that never reached the wallet with a hash; a sent redemption is never forgotten. */
    discardUnsent(createdAt: number) {
      const {list} = entries();
      return save(list.filter(e => !(e.record && e.record.createdAt === createdAt && e.record.phase === "wallet" && !e.record.sourceHash)));
    },
    /**
     * Corrovera BP-W1-06 and BP-W2-01 (redemption half): removes a record with no redemption id. The removed record moves
     * to an archive key that keeps the last 50, so a hash from a transaction still in a mempool is never lost. A record
     * with a redemption id is refused.
     */
    removeUnconfirmed(createdAt: number) {
      const {list} = entries();
      const index = list.findIndex(e => e.record?.createdAt === createdAt);
      if (index < 0) return records(list);
      const target = list[index].record!;
      if (target.guid) throw new Error("A redemption that reached Ethereum is never removed from this list.");
      const raw = storage.getItem(REMOVED_KEY(account));
      const archived = raw === null ? [] : jsonArrayElements(raw);
      if (archived === null) throw new Error("The removed-redemption archive is unreadable, so nothing was removed.");
      const text = `[${[...archived, bridgeJson({...target, removedAt: clock()})].slice(-MAX_REMOVED).join(",")}]`;
      storage.setItem(REMOVED_KEY(account), text);
      if (storage.getItem(REMOVED_KEY(account)) !== text) throw new Error("The removed redemption could not be archived, so nothing was removed.");
      return save(list.filter((_, i) => i !== index));
    },
  };
}
