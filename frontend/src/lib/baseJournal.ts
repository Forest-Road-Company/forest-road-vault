/**
 * Persistent browser `localStorage` journal + Web Locks guard for Base cross-chain flows:
 *  - Base CCTP V2 Buy/Mint (Step-1 Base burn -> Step-2 Ethereum `execute{value}` or `recoverViaCctp`)
 *  - Base 1:1 FIFO Queue Redemption (Base `OFT.send` -> Ethereum settle -> Base `receiveMessage` self-claim)
 *
 * Scoped per wallet address and resilient to corrupted/unavailable browser storage.
 */
import type {Address, Hex} from "viem";
import {baseAddress, baseHash} from "./baseBridge";

export type BaseBuyJournalRecord = {
  txHash: Hex;
  account: Address;
  route: "stake" | "mint";
  composer?: Address;
  amountUsdc: string;
  expectedBaseShares18: string;
  returnNativeFeeWei: string;
  deadline: string;
  finality: "standard" | "fast";
  createdAt: number;
  executedEthTxHash?: Hex;
  recoveredEthTxHash?: Hex;
  recoveryMode?: "refundToBase" | "recoverViaCctp";
  pendingEthTxHash?: Hex;
  pendingEthAction?: "execute" | "refundToBase" | "recoverViaCctp";
  refundBaseClaimTxHash?: Hex;
};

export type BaseRedeemJournalRecord = {
  txHash: Hex;
  account: Address;
  amount: string;
  floor: string;
  cctpMode: "standard" | "fast";
  composer: Address;
  createdAt: number;
  ethSettleTxHash?: Hex;
  baseClaimTxHash?: Hex;
};

const BUY_PREFIX = "frv-base-cctp-buy-v1:";
const REDEEM_PREFIX = "frv-base-redeem-v1:";
const MAX_RECORDS = 20;
const DECIMAL_UINT_RE = /^\d+$/;

export function baseBuyStorageKey(account: Address): string {
  return `${BUY_PREFIX}${account.toLowerCase()}`;
}

export function baseRedeemStorageKey(account: Address): string {
  return `${REDEEM_PREFIX}${account.toLowerCase()}`;
}

function safeStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Runs an async action under a Web Lock (when supported) so two open tabs cannot double-submit Base writes. */
export async function withBaseCrossTabLock<T>(lockName: string, fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (locks && typeof locks.request === "function") {
    return locks.request(`frv:${lockName}`, {ifAvailable: true}, async (lock) => {
      if (!lock) {
        throw new Error("Another browser tab already has a Base transaction in progress for this wallet.");
      }
      return fn();
    });
  }
  return fn();
}

function parseBuyRecord(raw: unknown): BaseBuyJournalRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  try {
    const txHash = baseHash(r.txHash, "txHash");
    const account = baseAddress(r.account, "account");
    const composer = r.composer !== undefined && r.composer !== null && r.composer !== "" ? baseAddress(r.composer, "composer") : undefined;
    if (r.route !== "stake" && r.route !== "mint") return null;
    if (r.finality !== "standard" && r.finality !== "fast") return null;
    if (
      typeof r.amountUsdc !== "string" ||
      !DECIMAL_UINT_RE.test(r.amountUsdc) ||
      typeof r.expectedBaseShares18 !== "string" ||
      !DECIMAL_UINT_RE.test(r.expectedBaseShares18) ||
      typeof r.returnNativeFeeWei !== "string" ||
      !DECIMAL_UINT_RE.test(r.returnNativeFeeWei) ||
      typeof r.deadline !== "string" ||
      !DECIMAL_UINT_RE.test(r.deadline) ||
      typeof r.createdAt !== "number" ||
      !Number.isSafeInteger(r.createdAt)
    ) {
      return null;
    }
    const executedEthTxHash = r.executedEthTxHash ? baseHash(r.executedEthTxHash, "executedEthTxHash") : undefined;
    const recoveredEthTxHash = r.recoveredEthTxHash ? baseHash(r.recoveredEthTxHash, "recoveredEthTxHash") : undefined;
    const recoveryMode =
      r.recoveryMode === "refundToBase" || r.recoveryMode === "recoverViaCctp" ? r.recoveryMode : undefined;
    const pendingEthTxHash = r.pendingEthTxHash ? baseHash(r.pendingEthTxHash, "pendingEthTxHash") : undefined;
    const pendingEthAction =
      r.pendingEthAction === "execute" || r.pendingEthAction === "refundToBase" || r.pendingEthAction === "recoverViaCctp"
        ? r.pendingEthAction
        : undefined;
    const refundBaseClaimTxHash = r.refundBaseClaimTxHash
      ? baseHash(r.refundBaseClaimTxHash, "refundBaseClaimTxHash")
      : undefined;
    return {
      txHash,
      account,
      route: r.route,
      ...(composer ? {composer} : {}),
      amountUsdc: r.amountUsdc,
      expectedBaseShares18: r.expectedBaseShares18,
      returnNativeFeeWei: r.returnNativeFeeWei,
      deadline: r.deadline,
      finality: r.finality,
      createdAt: r.createdAt,
      ...(executedEthTxHash ? {executedEthTxHash} : {}),
      ...(recoveredEthTxHash ? {recoveredEthTxHash} : {}),
      ...(recoveryMode ? {recoveryMode} : {}),
      ...(pendingEthTxHash ? {pendingEthTxHash} : {}),
      ...(pendingEthTxHash && pendingEthAction ? {pendingEthAction} : {}),
      ...(refundBaseClaimTxHash ? {refundBaseClaimTxHash} : {}),
    };
  } catch {
    return null;
  }
}

function parseRedeemRecord(raw: unknown): BaseRedeemJournalRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  try {
    const txHash = baseHash(r.txHash, "txHash");
    const account = baseAddress(r.account, "account");
    const composer = baseAddress(r.composer, "composer");
    if (r.cctpMode !== "standard" && r.cctpMode !== "fast") return null;
    if (
      typeof r.amount !== "string" ||
      !DECIMAL_UINT_RE.test(r.amount) ||
      typeof r.floor !== "string" ||
      !DECIMAL_UINT_RE.test(r.floor) ||
      typeof r.createdAt !== "number" ||
      !Number.isSafeInteger(r.createdAt)
    ) {
      return null;
    }
    const ethSettleTxHash = r.ethSettleTxHash ? baseHash(r.ethSettleTxHash, "ethSettleTxHash") : undefined;
    const baseClaimTxHash = r.baseClaimTxHash ? baseHash(r.baseClaimTxHash, "baseClaimTxHash") : undefined;
    return {
      txHash,
      account,
      amount: r.amount,
      floor: r.floor,
      cctpMode: r.cctpMode,
      composer,
      createdAt: r.createdAt,
      ...(ethSettleTxHash ? {ethSettleTxHash} : {}),
      ...(baseClaimTxHash ? {baseClaimTxHash} : {}),
    };
  } catch {
    return null;
  }
}

type JournalFallbackEntry<T> = {
  storage: Storage | null;
  /**
   * CRV-FC4-01: Track ONLY locally written dirty per-record deltas that failed to persist to
   * `localStorage` (keyed by lowercased txHash, insertion-ordered oldest -> newest), never
   * whole-account snapshots. Untouched records remain owned by `localStorage` so sibling tabs'
   * updates and dismissals are never clobbered or resurrected.
   */
  dirty: Map<string, T>;
  /** Lowercased txHashes explicitly removed in this tab while storage writes are failing (CRV-FC3-03). */
  removed: Set<string>;
};

const buyMemoryFallback = new Map<string, JournalFallbackEntry<BaseBuyJournalRecord>>();
const redeemMemoryFallback = new Map<string, JournalFallbackEntry<BaseRedeemJournalRecord>>();

function dirtyRecordsNewestFirst<T>(dirty: ReadonlyMap<string, T>): T[] {
  return [...dirty.values()].reverse();
}

function isBuyRecordTerminal(r: BaseBuyJournalRecord): boolean {
  return Boolean(
    r.executedEthTxHash ||
      r.refundBaseClaimTxHash ||
      (r.recoveredEthTxHash && r.recoveryMode === "recoverViaCctp"),
  );
}

function isRedeemRecordTerminal(r: BaseRedeemJournalRecord): boolean {
  return Boolean(r.baseClaimTxHash);
}

/** Keeps up to `MAX_RECORDS`, evicting oldest terminal records before evicting any in-flight record (`CRV-WEB-29`). */
function trimRecords<T>(items: T[], isTerminal: (item: T) => boolean): T[] {
  if (items.length <= MAX_RECORDS) return items;
  const copy = [...items];
  while (copy.length > MAX_RECORDS) {
    let evictIdx = -1;
    for (let i = copy.length - 1; i >= 0; i--) {
      if (isTerminal(copy[i]!)) {
        evictIdx = i;
        break;
      }
    }
    copy.splice(evictIdx >= 0 ? evictIdx : copy.length - 1, 1);
  }
  return copy;
}

function readStorageBuyRecords(storage: Storage | null, account: Address): BaseBuyJournalRecord[] {
  if (!storage) return [];
  const key = account.toLowerCase();
  try {
    const raw = storage.getItem(baseBuyStorageKey(account));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(parseBuyRecord)
      .filter((x): x is BaseBuyJournalRecord => x !== null && x.account.toLowerCase() === key)
      .slice(0, MAX_RECORDS);
  } catch {
    return [];
  }
}

function readStorageRedeemRecords(storage: Storage | null, account: Address): BaseRedeemJournalRecord[] {
  if (!storage) return [];
  const key = account.toLowerCase();
  try {
    const raw = storage.getItem(baseRedeemStorageKey(account));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(parseRedeemRecord)
      .filter((x): x is BaseRedeemJournalRecord => x !== null && x.account.toLowerCase() === key)
      .slice(0, MAX_RECORDS);
  } catch {
    return [];
  }
}

/**
 * CRV-FC3-03: Layer unpersisted in-memory fallback records OVER the `localStorage` snapshot so
 * newer in-tab writes (including `pendingEthTxHash`, `pendingEthAction`, and updated terms) are
 * never clobbered by stale storage when consecutive `QuotaExceededError` writes occur, while still
 * preserving terminal hashes persisted by sibling tabs and honoring in-memory deletion tombstones.
 */
function mergeRecordSnapshots<T extends {txHash: Hex}>(
  storageRecords: readonly T[],
  fallbackRecords: readonly T[],
  merge: (prev: T | undefined, incoming: T) => T,
  removed?: ReadonlySet<string>,
): T[] {
  const byHash = new Map<string, T>();
  // Base layer: persisted localStorage snapshot (excluding tombstoned hashes).
  for (const item of storageRecords) {
    const h = item.txHash.toLowerCase();
    if (removed?.has(h)) continue;
    byHash.set(h, merge(byHash.get(h), item));
  }
  // Overlay layer: newer unpersisted in-memory fallback takes precedence.
  for (const item of fallbackRecords) {
    const h = item.txHash.toLowerCase();
    if (removed?.has(h)) continue;
    byHash.set(h, merge(byHash.get(h), item));
  }
  // Recency order: fallback order first, then any storage-only records.
  const order: string[] = [];
  const seen = new Set<string>();
  for (const item of fallbackRecords) {
    const h = item.txHash.toLowerCase();
    if (removed?.has(h) || seen.has(h)) continue;
    seen.add(h);
    order.push(h);
  }
  for (const item of storageRecords) {
    const h = item.txHash.toLowerCase();
    if (removed?.has(h) || seen.has(h)) continue;
    seen.add(h);
    order.push(h);
  }
  return order.map((h) => byHash.get(h)!);
}

export function loadBaseBuyRecords(account: Address, options?: {fromStorageEvent?: boolean}): BaseBuyJournalRecord[] {
  const key = account.toLowerCase();
  const storage = safeStorage();
  const storageSnapshot = readStorageBuyRecords(storage, account);
  const fb = buyMemoryFallback.get(key);
  if (fb && fb.storage === storage) {
    if (options?.fromStorageEvent) {
      // CRV-FC4-01: Prune tombstones already absent from storage so sibling-tab re-tracks work,
      // and never copy untouched storageSnapshot records into `fb.dirty`.
      const storageHashes = new Set(storageSnapshot.map((r) => r.txHash.toLowerCase()));
      for (const h of [...fb.removed]) {
        if (!storageHashes.has(h)) fb.removed.delete(h);
      }
      if (fb.dirty.size === 0 && fb.removed.size === 0) {
        buyMemoryFallback.delete(key);
        return storageSnapshot;
      }
    }
    const merged = trimRecords(
      mergeRecordSnapshots(storageSnapshot, dirtyRecordsNewestFirst(fb.dirty), mergeBuyRecords, fb.removed),
      isBuyRecordTerminal,
    );
    return [...merged];
  }
  if (options?.fromStorageEvent) {
    buyMemoryFallback.delete(key);
  }
  return storageSnapshot;
}

function mergeBuyRecords(prev: BaseBuyJournalRecord | undefined, incoming: BaseBuyJournalRecord): BaseBuyJournalRecord {
  if (!prev) return incoming;
  const executedEthTxHash = incoming.executedEthTxHash ?? prev.executedEthTxHash;
  const recoveredEthTxHash = incoming.recoveredEthTxHash ?? prev.recoveredEthTxHash;
  const recoveryMode = incoming.recoveryMode ?? prev.recoveryMode;
  const refundBaseClaimTxHash = incoming.refundBaseClaimTxHash ?? prev.refundBaseClaimTxHash;
  const ethFinalized = Boolean(executedEthTxHash || recoveredEthTxHash);
  const {pendingEthTxHash: _dropHash, pendingEthAction: _dropAction, ...incomingBase} = incoming;
  void _dropHash;
  void _dropAction;
  return {
    ...incomingBase,
    ...(incoming.composer ?? prev.composer ? {composer: incoming.composer ?? prev.composer} : {}),
    ...(executedEthTxHash ? {executedEthTxHash} : {}),
    ...(recoveredEthTxHash ? {recoveredEthTxHash} : {}),
    ...(recoveryMode ? {recoveryMode} : {}),
    ...(!ethFinalized && incoming.pendingEthTxHash ? {pendingEthTxHash: incoming.pendingEthTxHash} : {}),
    ...(!ethFinalized && incoming.pendingEthTxHash && incoming.pendingEthAction
      ? {pendingEthAction: incoming.pendingEthAction}
      : {}),
    ...(refundBaseClaimTxHash ? {refundBaseClaimTxHash} : {}),
  };
}

function mergeRedeemRecords(prev: BaseRedeemJournalRecord | undefined, incoming: BaseRedeemJournalRecord): BaseRedeemJournalRecord {
  if (!prev) return incoming;
  return {
    ...incoming,
    ...(incoming.ethSettleTxHash ?? prev.ethSettleTxHash
      ? {ethSettleTxHash: incoming.ethSettleTxHash ?? prev.ethSettleTxHash}
      : {}),
    ...(incoming.baseClaimTxHash ?? prev.baseClaimTxHash
      ? {baseClaimTxHash: incoming.baseClaimTxHash ?? prev.baseClaimTxHash}
      : {}),
  };
}

export function saveBaseBuyRecord(record: BaseBuyJournalRecord): BaseBuyJournalRecord[] {
  const key = record.account.toLowerCase();
  const txLower = record.txHash.toLowerCase();
  const storage = safeStorage();
  // CRV-FC-14 / CRV-FC2-09 / CRV-FC3-03 / CRV-FC4-01: Merge fresh cross-tab localStorage snapshot
  // beneath ONLY unpersisted dirty per-record deltas (honoring tombstones), never resurrecting
  // deleted optional fields when re-tracking a tombstoned key, and clearing fallback once persisted.
  const storageSnapshot = readStorageBuyRecords(storage, record.account);
  const fb = buyMemoryFallback.get(key);
  const validFb = fb && fb.storage === storage ? fb : null;
  const dirty = new Map<string, BaseBuyJournalRecord>(validFb ? validFb.dirty : []);
  const removed = new Set<string>(validFb ? validFb.removed : []);
  const wasTombstoned = removed.has(txLower);
  removed.delete(txLower);
  if (wasTombstoned) dirty.delete(txLower);
  const latest = mergeRecordSnapshots(storageSnapshot, dirtyRecordsNewestFirst(dirty), mergeBuyRecords, removed);
  const prior = wasTombstoned ? undefined : latest.find((item) => item.txHash.toLowerCase() === txLower);
  const existing = latest.filter((item) => item.txHash.toLowerCase() !== txLower);
  const merged = mergeBuyRecords(prior, record);
  const next = trimRecords([merged, ...existing], isBuyRecordTerminal);
  if (storage) {
    try {
      storage.setItem(baseBuyStorageKey(record.account), JSON.stringify(next));
      buyMemoryFallback.delete(key);
      return next;
    } catch {
      // Fall back to dirty per-record delta cache when storage quota/access fails.
    }
  }
  const kept = new Set(next.map((item) => item.txHash.toLowerCase()));
  for (const h of [...dirty.keys()]) {
    if (!kept.has(h)) dirty.delete(h);
  }
  dirty.delete(txLower);
  if (kept.has(txLower)) dirty.set(txLower, merged);
  buyMemoryFallback.set(key, {storage, dirty, removed});
  return next;
}

export function removeBaseBuyRecord(account: Address, txHash: Hex): BaseBuyJournalRecord[] {
  const key = account.toLowerCase();
  const txLower = txHash.toLowerCase();
  const storage = safeStorage();
  const storageSnapshot = readStorageBuyRecords(storage, account);
  const fb = buyMemoryFallback.get(key);
  const validFb = fb && fb.storage === storage ? fb : null;
  const dirty = new Map<string, BaseBuyJournalRecord>(validFb ? validFb.dirty : []);
  const removed = new Set<string>(validFb ? validFb.removed : []);
  dirty.delete(txLower);
  removed.add(txLower);
  const latest = mergeRecordSnapshots(storageSnapshot, dirtyRecordsNewestFirst(dirty), mergeBuyRecords, removed);
  const next = trimRecords(
    latest.filter((item) => item.txHash.toLowerCase() !== txLower),
    isBuyRecordTerminal,
  );
  if (storage) {
    try {
      storage.setItem(baseBuyStorageKey(account), JSON.stringify(next));
      buyMemoryFallback.delete(key);
      return next;
    } catch {
      // Keep dirty deltas & deletion tombstone consistent when storage writes fail so removed records never resurrect.
    }
  }
  const kept = new Set(next.map((item) => item.txHash.toLowerCase()));
  for (const h of [...dirty.keys()]) {
    if (!kept.has(h)) dirty.delete(h);
  }
  buyMemoryFallback.set(key, {storage, dirty, removed});
  return next;
}

export function loadBaseRedeemRecords(account: Address, options?: {fromStorageEvent?: boolean}): BaseRedeemJournalRecord[] {
  const key = account.toLowerCase();
  const storage = safeStorage();
  const storageSnapshot = readStorageRedeemRecords(storage, account);
  const fb = redeemMemoryFallback.get(key);
  if (fb && fb.storage === storage) {
    if (options?.fromStorageEvent) {
      const storageHashes = new Set(storageSnapshot.map((r) => r.txHash.toLowerCase()));
      for (const h of [...fb.removed]) {
        if (!storageHashes.has(h)) fb.removed.delete(h);
      }
      if (fb.dirty.size === 0 && fb.removed.size === 0) {
        redeemMemoryFallback.delete(key);
        return storageSnapshot;
      }
    }
    const merged = trimRecords(
      mergeRecordSnapshots(storageSnapshot, dirtyRecordsNewestFirst(fb.dirty), mergeRedeemRecords, fb.removed),
      isRedeemRecordTerminal,
    );
    return [...merged];
  }
  if (options?.fromStorageEvent) {
    redeemMemoryFallback.delete(key);
  }
  return storageSnapshot;
}

export function saveBaseRedeemRecord(record: BaseRedeemJournalRecord): BaseRedeemJournalRecord[] {
  const key = record.account.toLowerCase();
  const txLower = record.txHash.toLowerCase();
  const storage = safeStorage();
  const storageSnapshot = readStorageRedeemRecords(storage, record.account);
  const fb = redeemMemoryFallback.get(key);
  const validFb = fb && fb.storage === storage ? fb : null;
  const dirty = new Map<string, BaseRedeemJournalRecord>(validFb ? validFb.dirty : []);
  const removed = new Set<string>(validFb ? validFb.removed : []);
  const wasTombstoned = removed.has(txLower);
  removed.delete(txLower);
  if (wasTombstoned) dirty.delete(txLower);
  const latest = mergeRecordSnapshots(storageSnapshot, dirtyRecordsNewestFirst(dirty), mergeRedeemRecords, removed);
  const prior = wasTombstoned ? undefined : latest.find((item) => item.txHash.toLowerCase() === txLower);
  const existing = latest.filter((item) => item.txHash.toLowerCase() !== txLower);
  const merged = mergeRedeemRecords(prior, record);
  const next = trimRecords([merged, ...existing], isRedeemRecordTerminal);
  if (storage) {
    try {
      storage.setItem(baseRedeemStorageKey(record.account), JSON.stringify(next));
      redeemMemoryFallback.delete(key);
      return next;
    } catch {
      // Fall back to dirty per-record delta cache when storage quota/access fails.
    }
  }
  const kept = new Set(next.map((item) => item.txHash.toLowerCase()));
  for (const h of [...dirty.keys()]) {
    if (!kept.has(h)) dirty.delete(h);
  }
  dirty.delete(txLower);
  if (kept.has(txLower)) dirty.set(txLower, merged);
  redeemMemoryFallback.set(key, {storage, dirty, removed});
  return next;
}

export function removeBaseRedeemRecord(account: Address, txHash: Hex): BaseRedeemJournalRecord[] {
  const key = account.toLowerCase();
  const txLower = txHash.toLowerCase();
  const storage = safeStorage();
  const storageSnapshot = readStorageRedeemRecords(storage, account);
  const fb = redeemMemoryFallback.get(key);
  const validFb = fb && fb.storage === storage ? fb : null;
  const dirty = new Map<string, BaseRedeemJournalRecord>(validFb ? validFb.dirty : []);
  const removed = new Set<string>(validFb ? validFb.removed : []);
  dirty.delete(txLower);
  removed.add(txLower);
  const latest = mergeRecordSnapshots(storageSnapshot, dirtyRecordsNewestFirst(dirty), mergeRedeemRecords, removed);
  const next = trimRecords(
    latest.filter((item) => item.txHash.toLowerCase() !== txLower),
    isRedeemRecordTerminal,
  );
  if (storage) {
    try {
      storage.setItem(baseRedeemStorageKey(account), JSON.stringify(next));
      redeemMemoryFallback.delete(key);
      return next;
    } catch {
      // Keep dirty deltas & deletion tombstone consistent when storage writes fail.
    }
  }
  const kept = new Set(next.map((item) => item.txHash.toLowerCase()));
  for (const h of [...dirty.keys()]) {
    if (!kept.has(h)) dirty.delete(h);
  }
  redeemMemoryFallback.set(key, {storage, dirty, removed});
  return next;
}
