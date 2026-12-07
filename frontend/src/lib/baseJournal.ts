/**
 * Persistent browser `localStorage` journal + Web Locks guard for Base cross-chain flows:
 *  - Base CCTP V2 Buy/Mint (Step-1 Base burn -> Step-2 Ethereum `execute{value}` or `recoverViaCctp`)
 *  - Base 1:1 FIFO Queue Redemption (Base `OFT.send` -> Ethereum settle -> Base `receiveMessage` self-claim)
 *
 * Scoped per wallet address.
 *
 * Storage rule (6 December 2026). `localStorage` holds the only copy of the journal. No version of a
 * record is kept in memory between calls, so two tabs never hold different versions that later have
 * to be reconciled. The one thing kept in memory is the list of unsaved-transfer notices described
 * below. Every change is one synchronous read, merge and write of the stored list:
 *   - a read that fails changes nothing and writes nothing;
 *   - a write that fails changes nothing in storage. The function still returns the list the caller
 *     should show now, and a failed save is reported (`listBaseJournalUnsaved`,
 *     `BASE_JOURNAL_UNSAVED_EVENT`) so the panel can show the transaction hash to copy. That list is
 *     storage plus this one change: a record that was only ever shown, never stored, is not in the
 *     list any later call returns, and its card can leave the page. The notice keeps its hash;
 *   - a new Base burn or OFT send is refused up front while the journal cannot be written
 *     (`assertBaseJournalWritable`), so a transfer is not started that this browser cannot track.
 * The journal is a convenience record. The chain and Circle Iris decide every status, and any burn
 * can be tracked again from its Base transaction hash, in this browser or another.
 *
 * What a save can and cannot do to a stored record:
 *   - it never removes a finalized hash (`executedEthTxHash`, `recoveredEthTxHash`,
 *     `refundBaseClaimTxHash`, `ethSettleTxHash`, `baseClaimTxHash`);
 *   - it never replaces a known burn fact with the "0" placeholder of a paste-recovery record;
 *   - it sets `pendingEthTxHash` only when the caller names one, and removes it only by finalizing
 *     the record. `clearBaseBuyPendingEthTx` is the one other way to remove it, and only when the
 *     stored hash is the hash the caller expects.
 *
 * Accepted limits:
 *   - Browsers do not make a `localStorage` read-then-write atomic across tabs, so two tabs that
 *     write the same wallet's list within the same few milliseconds can lose one of the two writes.
 *     Every tracker update is derived again from the chain on its next poll.
 *   - The unsaved-transfer notice lives in this tab's memory and is gone on reload. It shows the
 *     record's own hash (the Base burn or OFT send, which is what tracking again takes), also when
 *     the save that failed carried a later Ethereum hash.
 *   - The writability check runs before the wallet opens. Storage can still fill between that check
 *     and the save after broadcast; the save then fails and the notice is shown.
 *   - The list keeps `MAX_RECORDS` (20). Finalized records are evicted first. If all 20 are still in
 *     flight, a 21st evicts the oldest of them, which can then only be tracked again from its hash.
 *   - Compared with the overlay this replaced, a record whose write failed is no longer carried in
 *     memory for the rest of the session, and a browser with site storage blocked cannot start a
 *     Base buy or redemption here at all.
 *   - A stored list this build cannot parse (not JSON, or not a list) is read as empty, and the
 *     next write replaces it. Only this module writes these keys, and it writes whole lists, so
 *     that takes outside damage to the stored text. A transfer lost that way is tracked again from
 *     its hash.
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

type JournalKind = "buy" | "redeem";

function storageKeyFor(kind: JournalKind, account: Address): string {
  return kind === "buy" ? baseBuyStorageKey(account) : baseRedeemStorageKey(account);
}

/** One stored list, as read just now. `ok` is false when storage is missing or the read threw. */
type StoredRead<T> = {ok: boolean; records: T[]};

function readStored<T extends {txHash: Hex; account: Address}>(
  storage: Storage | null,
  storageKey: string,
  account: Address,
  parse: (raw: unknown) => T | null,
): StoredRead<T> {
  if (!storage) return {ok: false, records: []};
  let raw: string | null;
  try {
    raw = storage.getItem(storageKey);
  } catch {
    return {ok: false, records: []};
  }
  if (!raw) return {ok: true, records: []};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Storage works; the value is damaged. The next write replaces it.
    return {ok: true, records: []};
  }
  if (!Array.isArray(parsed)) return {ok: true, records: []};
  const owner = account.toLowerCase();
  const seen = new Set<string>();
  const records: T[] = [];
  for (const item of parsed) {
    const record = parse(item);
    if (!record || record.account.toLowerCase() !== owner) continue;
    const txLower = record.txHash.toLowerCase();
    if (seen.has(txLower)) continue;
    seen.add(txLower);
    records.push(record);
    if (records.length === MAX_RECORDS) break;
  }
  return {ok: true, records};
}

function writeStored<T>(storage: Storage | null, storageKey: string, records: T[]): boolean {
  if (!storage) return false;
  try {
    storage.setItem(storageKey, JSON.stringify(records));
    return true;
  } catch {
    return false;
  }
}

/** A save that did not reach storage. Display only: it is never merged back into the journal. */
export type BaseJournalUnsaved = {kind: JournalKind; account: Address; txHash: Hex};

/** Fired on `window` whenever the list returned by {@link listBaseJournalUnsaved} changes. */
export const BASE_JOURNAL_UNSAVED_EVENT = "frv-base-journal-unsaved";

export const BASE_JOURNAL_UNAVAILABLE_MESSAGE =
  "This browser cannot save the record of a cross-chain transfer (site storage is blocked or full), so a new transfer is not started here. Allow storage for this site or use another browser, then try again.";

const unsavedNotices = new Map<string, BaseJournalUnsaved>();

function unsavedId(kind: JournalKind, account: Address, txHash: Hex): string {
  return `${kind}:${account.toLowerCase()}:${txHash.toLowerCase()}`;
}

function announceUnsavedChange(): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  try {
    window.dispatchEvent(new Event(BASE_JOURNAL_UNSAVED_EVENT));
  } catch {
    // A notice is best effort; it never affects the journal.
  }
}

function noteSaveResult(kind: JournalKind, account: Address, txHash: Hex, persisted: boolean): void {
  const id = unsavedId(kind, account, txHash);
  if (persisted) {
    if (unsavedNotices.delete(id)) announceUnsavedChange();
    return;
  }
  if (unsavedNotices.has(id)) return;
  unsavedNotices.set(id, {kind, account, txHash});
  announceUnsavedChange();
}

/** Transfers of this wallet whose latest save did not reach storage, oldest first. */
export function listBaseJournalUnsaved(account: Address): BaseJournalUnsaved[] {
  const owner = account.toLowerCase();
  return [...unsavedNotices.values()].filter((entry) => entry.account.toLowerCase() === owner);
}

/** Drops one notice (the user has copied the hash) or, with no arguments, every notice. */
export function dismissBaseJournalUnsaved(entry?: BaseJournalUnsaved): void {
  if (!entry) {
    if (unsavedNotices.size === 0) return;
    unsavedNotices.clear();
    announceUnsavedChange();
    return;
  }
  if (unsavedNotices.delete(unsavedId(entry.kind, entry.account, entry.txHash))) announceUnsavedChange();
}

/** Room for one more record and its later updates; a stored record is under 1 KB. */
const WRITE_PROBE_VALUE = "0".repeat(2_048);

/**
 * True when this browser can read the wallet's journal and has room to add to it. Checked before a
 * new Base burn or OFT send, so a transfer is never started that cannot be recorded.
 */
export function isBaseJournalWritable(kind: JournalKind, account: Address): boolean {
  const storage = safeStorage();
  if (!storage) return false;
  const storageKey = storageKeyFor(kind, account);
  const probeKey = `${storageKey}:write-probe`;
  try {
    storage.getItem(storageKey);
    storage.setItem(probeKey, WRITE_PROBE_VALUE);
    storage.removeItem(probeKey);
    return true;
  } catch {
    try {
      storage.removeItem(probeKey);
    } catch {
      // Nothing more to do: the probe key holds no journal data.
    }
    return false;
  }
}

/** Throws {@link BASE_JOURNAL_UNAVAILABLE_MESSAGE} unless {@link isBaseJournalWritable}. */
export function assertBaseJournalWritable(kind: JournalKind, account: Address): void {
  if (!isBaseJournalWritable(kind, account)) throw new Error(BASE_JOURNAL_UNAVAILABLE_MESSAGE);
}

function isBuyRecordTerminal(r: BaseBuyJournalRecord): boolean {
  return Boolean(
    r.executedEthTxHash ||
      r.refundBaseClaimTxHash ||
      (r.recoveredEthTxHash && r.recoveryMode === "recoverViaCctp"),
  );
}

/**
 * True once the Ethereum Step-2 leg of a Base buy is finalized (execute, recoverViaCctp,
 * refundToBase, or the Base refund claim). A finalized record carries no pending hash.
 */
function isBuyEthFinalized(r: BaseBuyJournalRecord): boolean {
  return Boolean(r.executedEthTxHash || r.recoveredEthTxHash || r.refundBaseClaimTxHash);
}

function stripBuyPending(r: BaseBuyJournalRecord): BaseBuyJournalRecord {
  if (!r.pendingEthTxHash && !r.pendingEthAction) return r;
  const {pendingEthTxHash: _dropH, pendingEthAction: _dropA, ...rest} = r;
  void _dropH;
  void _dropA;
  return rest;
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

/** A burn fact recorded by paste recovery before the chain has been read: the "0" placeholder. */
function knownFact(prev: string, incoming: string): string {
  return incoming === "0" && prev !== "0" ? prev : incoming;
}

function mergeBuyRecords(prev: BaseBuyJournalRecord | undefined, incoming: BaseBuyJournalRecord): BaseBuyJournalRecord {
  if (!prev) return isBuyEthFinalized(incoming) ? stripBuyPending(incoming) : incoming;
  const executedEthTxHash = incoming.executedEthTxHash ?? prev.executedEthTxHash;
  const recoveredEthTxHash = incoming.recoveredEthTxHash ?? prev.recoveredEthTxHash;
  const recoveryMode = incoming.recoveryMode ?? prev.recoveryMode;
  const refundBaseClaimTxHash = incoming.refundBaseClaimTxHash ?? prev.refundBaseClaimTxHash;
  const ethFinalized = Boolean(executedEthTxHash || recoveredEthTxHash || refundBaseClaimTxHash);
  // CRV-FC5-05 / CRV-FC6-10: keep the stored pending hash whenever an incoming save names none, and
  // carry the stored action onto an incoming hash only when both name the same transaction.
  const pendingEthTxHash = ethFinalized ? undefined : (incoming.pendingEthTxHash ?? prev.pendingEthTxHash);
  const samePendingHash = Boolean(
    incoming.pendingEthTxHash &&
      prev.pendingEthTxHash &&
      incoming.pendingEthTxHash.toLowerCase() === prev.pendingEthTxHash.toLowerCase(),
  );
  const pendingEthAction = ethFinalized
    ? undefined
    : incoming.pendingEthTxHash
      ? (incoming.pendingEthAction ?? (samePendingHash ? prev.pendingEthAction : undefined))
      : prev.pendingEthAction;
  // A paste-recovery record (amount "0") from a tab that has not read the burn yet never replaces
  // burn facts another tab has already stored.
  const placeholderOverKnown = incoming.amountUsdc === "0" && prev.amountUsdc !== "0";
  const facts = placeholderOverKnown ? prev : incoming;
  const composer = facts.composer ?? (placeholderOverKnown ? incoming.composer : prev.composer);
  return {
    txHash: incoming.txHash,
    account: incoming.account,
    route: facts.route,
    ...(composer ? {composer} : {}),
    amountUsdc: knownFact(prev.amountUsdc, incoming.amountUsdc),
    expectedBaseShares18: knownFact(prev.expectedBaseShares18, incoming.expectedBaseShares18),
    returnNativeFeeWei: knownFact(prev.returnNativeFeeWei, incoming.returnNativeFeeWei),
    deadline: knownFact(prev.deadline, incoming.deadline),
    finality: facts.finality,
    createdAt: facts.createdAt,
    ...(executedEthTxHash ? {executedEthTxHash} : {}),
    ...(recoveredEthTxHash ? {recoveredEthTxHash} : {}),
    ...(recoveryMode ? {recoveryMode} : {}),
    ...(pendingEthTxHash ? {pendingEthTxHash} : {}),
    ...(pendingEthTxHash && pendingEthAction ? {pendingEthAction} : {}),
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

/**
 * One read, merge and write. Returns the list to show now: the stored list with `record` merged in,
 * whether or not the write reached storage. A failed read is never followed by a write, so a list
 * this call could not see is never replaced.
 */
function saveRecord<T extends {txHash: Hex; account: Address}>(
  kind: JournalKind,
  record: T,
  parse: (raw: unknown) => T | null,
  merge: (prev: T | undefined, incoming: T) => T,
  isTerminal: (item: T) => boolean,
): T[] {
  const storage = safeStorage();
  const storageKey = storageKeyFor(kind, record.account);
  const stored = readStored(storage, storageKey, record.account, parse);
  const txLower = record.txHash.toLowerCase();
  const prior = stored.records.find((item) => item.txHash.toLowerCase() === txLower);
  const merged = merge(prior, record);
  const next = trimRecords(
    [merged, ...stored.records.filter((item) => item.txHash.toLowerCase() !== txLower)],
    isTerminal,
  );
  const persisted = stored.ok && writeStored(storage, storageKey, next);
  noteSaveResult(kind, record.account, record.txHash, persisted);
  return next;
}

/** One read, filter and write. Returns the list to show now. */
function removeRecord<T extends {txHash: Hex; account: Address}>(
  kind: JournalKind,
  account: Address,
  txHash: Hex,
  parse: (raw: unknown) => T | null,
): T[] {
  const storage = safeStorage();
  const storageKey = storageKeyFor(kind, account);
  const stored = readStored(storage, storageKey, account, parse);
  const txLower = txHash.toLowerCase();
  // The user has dismissed this transfer, so a "not saved" notice for it has nothing left to say.
  noteSaveResult(kind, account, txHash, true);
  const next = stored.records.filter((item) => item.txHash.toLowerCase() !== txLower);
  if (!stored.ok || next.length === stored.records.length) return stored.records;
  writeStored(storage, storageKey, next);
  return next;
}

export function loadBaseBuyRecords(account: Address): BaseBuyJournalRecord[] {
  return readStored(safeStorage(), baseBuyStorageKey(account), account, parseBuyRecord).records;
}

export function saveBaseBuyRecord(record: BaseBuyJournalRecord): BaseBuyJournalRecord[] {
  return saveRecord("buy", record, parseBuyRecord, mergeBuyRecords, isBuyRecordTerminal);
}

/**
 * Clears `pendingEthTxHash` / `pendingEthAction` from one stored Base buy record by compare-and-swap:
 * only when `expectedPendingHash` is a 32-byte hash and the stored record holds exactly that hash.
 * A missing or different stored hash (another tab's newer Step-2 transaction) is left alone.
 */
export function clearBaseBuyPendingEthTx(
  account: Address,
  txHash: Hex,
  expectedPendingHash?: Hex,
): BaseBuyJournalRecord[] {
  const storage = safeStorage();
  const storageKey = baseBuyStorageKey(account);
  const stored = readStored(storage, storageKey, account, parseBuyRecord);
  const expectedLower =
    typeof expectedPendingHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(expectedPendingHash)
      ? expectedPendingHash.toLowerCase()
      : undefined;
  if (!stored.ok || !expectedLower) return stored.records;
  const txLower = txHash.toLowerCase();
  let changed = false;
  const next = stored.records.map((item) => {
    if (item.txHash.toLowerCase() !== txLower) return item;
    if (item.pendingEthTxHash?.toLowerCase() !== expectedLower) return item;
    changed = true;
    return stripBuyPending(item);
  });
  if (!changed) return stored.records;
  // If this write fails the stored hash stays, and the tracker's next receipt check clears it again.
  writeStored(storage, storageKey, next);
  return next;
}

export function removeBaseBuyRecord(account: Address, txHash: Hex): BaseBuyJournalRecord[] {
  return removeRecord("buy", account, txHash, parseBuyRecord);
}

export function loadBaseRedeemRecords(account: Address): BaseRedeemJournalRecord[] {
  return readStored(safeStorage(), baseRedeemStorageKey(account), account, parseRedeemRecord).records;
}

export function saveBaseRedeemRecord(record: BaseRedeemJournalRecord): BaseRedeemJournalRecord[] {
  return saveRecord("redeem", record, parseRedeemRecord, mergeRedeemRecords, isRedeemRecordTerminal);
}

export function removeBaseRedeemRecord(account: Address, txHash: Hex): BaseRedeemJournalRecord[] {
  return removeRecord("redeem", account, txHash, parseRedeemRecord);
}
