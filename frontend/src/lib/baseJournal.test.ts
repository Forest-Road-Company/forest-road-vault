import {afterEach, describe, expect, it, vi} from "vitest";
import type {Address, Hash} from "viem";
import {
  BASE_JOURNAL_UNAVAILABLE_MESSAGE,
  BASE_JOURNAL_UNSAVED_EVENT,
  assertBaseJournalWritable,
  baseBuyStorageKey,
  baseRedeemStorageKey,
  clearBaseBuyPendingEthTx,
  dismissBaseJournalUnsaved,
  isBaseJournalWritable,
  listBaseJournalUnsaved,
  loadBaseBuyRecords,
  loadBaseRedeemRecords,
  removeBaseBuyRecord,
  removeBaseRedeemRecord,
  saveBaseBuyRecord,
  saveBaseRedeemRecord,
  type BaseBuyJournalRecord,
  type BaseRedeemJournalRecord,
} from "./baseJournal";

/**
 * The journal's storage rule: `localStorage` holds the only copy. A failed read or write changes
 * nothing, no record is kept in memory between calls, and a failed save is reported so the panel
 * can show the transaction hash. The last block replays every journal vector of Corrovera
 * Fix-Check #10 (CRV-FC10-03, -04, -07) and asserts the safe outcome.
 */

const ACCT = "0x1111111111111111111111111111111111111111" as Address;
const OTHER = "0x9999999999999999999999999999999999999999" as Address;
const COMPOSER = "0x2222222222222222222222222222222222222222" as Address;
const BUY_KEY = baseBuyStorageKey(ACCT);
const REDEEM_KEY = baseRedeemStorageKey(ACCT);
const H1 = `0x${"11".repeat(32)}` as Hash;
const H2 = `0x${"22".repeat(32)}` as Hash;
const EXEC = `0x${"ee".repeat(32)}` as Hash;
const CLAIM = `0x${"cc".repeat(32)}` as Hash;

const txOf = (idx: number) => `0x${idx.toString(16).padStart(64, "a")}` as Hash;

const mkBuy = (idx: number, overrides: Partial<BaseBuyJournalRecord> = {}): BaseBuyJournalRecord => ({
  txHash: txOf(idx),
  account: ACCT,
  route: "stake",
  composer: COMPOSER,
  amountUsdc: "1000000",
  expectedBaseShares18: "990000000000000000000",
  returnNativeFeeWei: "1000000000000000",
  deadline: "1700003600",
  finality: "standard",
  createdAt: 1_700_000_000_000 + idx,
  ...overrides,
});

/** What the tracker's paste-a-hash recovery saves before it has read the burn from the chain. */
const mkPlaceholder = (idx: number, overrides: Partial<BaseBuyJournalRecord> = {}): BaseBuyJournalRecord => ({
  txHash: txOf(idx),
  account: ACCT,
  route: "stake",
  amountUsdc: "0",
  expectedBaseShares18: "0",
  returnNativeFeeWei: "0",
  deadline: "0",
  finality: "standard",
  createdAt: 1_700_000_000_000 + idx,
  ...overrides,
});

const mkRedeem = (idx: number, overrides: Partial<BaseRedeemJournalRecord> = {}): BaseRedeemJournalRecord => ({
  txHash: txOf(idx),
  account: ACCT,
  amount: "5000000000000000000",
  floor: "4900000",
  cctpMode: "standard",
  composer: COMPOSER,
  createdAt: 1_700_000_000_000 + idx,
  ...overrides,
});

function installStorage(opts: {failSet?: boolean; failGet?: boolean} = {}) {
  const backing = new Map<string, string>();
  const state = {failSet: Boolean(opts.failSet), failGet: Boolean(opts.failGet)};
  const calls = {set: 0, remove: 0};
  const events: string[] = [];
  const storage: Storage = {
    get length() {
      return backing.size;
    },
    clear: () => backing.clear(),
    key: (index: number) => [...backing.keys()][index] ?? null,
    getItem(key: string) {
      if (state.failGet) throw new Error("getItem failed");
      return backing.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      calls.set += 1;
      if (state.failSet) throw new Error("QuotaExceededError");
      backing.set(key, value);
    },
    removeItem(key: string) {
      calls.remove += 1;
      backing.delete(key);
    },
  };
  vi.stubGlobal("window", {
    localStorage: storage,
    dispatchEvent: (event: Event) => {
      events.push(event.type);
      return true;
    },
  });
  const storedBuys = () => JSON.parse(backing.get(BUY_KEY) ?? "[]") as BaseBuyJournalRecord[];
  const storedRedeems = () => JSON.parse(backing.get(REDEEM_KEY) ?? "[]") as BaseRedeemJournalRecord[];
  /** What a sibling tab does: it writes the shared storage directly. */
  const siblingWritesBuys = (records: BaseBuyJournalRecord[]) => backing.set(BUY_KEY, JSON.stringify(records));
  return {backing, state, calls, events, storedBuys, storedRedeems, siblingWritesBuys};
}

afterEach(() => {
  dismissBaseJournalUnsaved();
  vi.unstubAllGlobals();
});

describe("baseJournal with working storage", () => {
  it("stores a new burn, lists the latest change first, and keeps wallets apart", () => {
    const {backing} = installStorage();
    saveBaseBuyRecord(mkBuy(1));
    const afterSecond = saveBaseBuyRecord(mkBuy(2));
    expect(afterSecond.map((r) => r.txHash)).toEqual([txOf(2), txOf(1)]);
    expect(loadBaseBuyRecords(ACCT).map((r) => r.txHash)).toEqual([txOf(2), txOf(1)]);

    saveBaseBuyRecord(mkBuy(3, {account: OTHER}));
    expect(loadBaseBuyRecords(ACCT)).toHaveLength(2);
    expect(loadBaseBuyRecords(OTHER).map((r) => r.txHash)).toEqual([txOf(3)]);
    expect([...backing.keys()].sort()).toEqual([baseBuyStorageKey(OTHER), BUY_KEY].sort());
    expect(listBaseJournalUnsaved(ACCT)).toEqual([]);
  });

  it("never removes a finalized hash, and finalizing removes the pending hash", () => {
    const {storedBuys} = installStorage();
    saveBaseBuyRecord(mkBuy(1, {pendingEthTxHash: H1, pendingEthAction: "execute"}));
    saveBaseBuyRecord(mkBuy(1, {executedEthTxHash: EXEC}));
    expect(storedBuys()[0]).toMatchObject({executedEthTxHash: EXEC});
    expect(storedBuys()[0]).not.toHaveProperty("pendingEthTxHash");
    expect(storedBuys()[0]).not.toHaveProperty("pendingEthAction");

    // A tab that still holds the older copy saves it again, with and without its stale pending hash.
    saveBaseBuyRecord(mkBuy(1));
    saveBaseBuyRecord(mkBuy(1, {pendingEthTxHash: H1, pendingEthAction: "execute"}));
    expect(storedBuys()).toHaveLength(1);
    expect(storedBuys()[0]).toMatchObject({executedEthTxHash: EXEC});
    expect(storedBuys()[0]).not.toHaveProperty("pendingEthTxHash");

    for (const finalized of [
      {recoveredEthTxHash: EXEC, recoveryMode: "refundToBase" as const},
      {recoveredEthTxHash: EXEC, recoveryMode: "recoverViaCctp" as const},
      {refundBaseClaimTxHash: CLAIM},
    ]) {
      const {storedBuys: stored} = installStorage();
      saveBaseBuyRecord(mkBuy(5, {pendingEthTxHash: H1, pendingEthAction: "refundToBase"}));
      saveBaseBuyRecord(mkBuy(5, finalized));
      saveBaseBuyRecord(mkBuy(5, {pendingEthTxHash: H2, pendingEthAction: "execute"}));
      expect(stored()[0]).toMatchObject(finalized);
      expect(stored()[0]).not.toHaveProperty("pendingEthTxHash");
    }
  });

  it("keeps the stored pending hash when a save names none, and replaces it only with a named one", () => {
    const {storedBuys} = installStorage();
    saveBaseBuyRecord(mkBuy(1, {pendingEthTxHash: H1, pendingEthAction: "refundToBase"}));
    saveBaseBuyRecord(mkBuy(1, {deadline: "1800000000"}));
    expect(storedBuys()[0]).toMatchObject({pendingEthTxHash: H1, pendingEthAction: "refundToBase", deadline: "1800000000"});

    // Same hash again without an action: the stored action is kept.
    saveBaseBuyRecord(mkBuy(1, {pendingEthTxHash: H1}));
    expect(storedBuys()[0]).toMatchObject({pendingEthTxHash: H1, pendingEthAction: "refundToBase"});

    // A different hash without an action does not inherit the other transaction's action.
    saveBaseBuyRecord(mkBuy(1, {pendingEthTxHash: H2}));
    expect(storedBuys()[0]).toMatchObject({pendingEthTxHash: H2});
    expect(storedBuys()[0]).not.toHaveProperty("pendingEthAction");
  });

  it("clears a pending hash only by compare-and-swap on the expected hash", () => {
    const {storedBuys, calls} = installStorage();
    saveBaseBuyRecord(mkBuy(1, {pendingEthTxHash: H2, pendingEthAction: "execute"}));
    saveBaseBuyRecord(mkBuy(2, {pendingEthTxHash: H1, pendingEthAction: "execute"}));
    saveBaseBuyRecord(mkBuy(3));
    const writesBefore = calls.set;

    // A record with no pending hash and a call that names none: still nothing to do, nothing written.
    clearBaseBuyPendingEthTx(ACCT, txOf(3));
    // Another tab's newer hash (H2) is stored on record 1: clearing H1 there changes nothing.
    expect(clearBaseBuyPendingEthTx(ACCT, txOf(1), H1).find((r) => r.txHash === txOf(1))?.pendingEthTxHash).toBe(H2);
    // No expected hash, a short one, or an unknown record: nothing changes.
    clearBaseBuyPendingEthTx(ACCT, txOf(1));
    clearBaseBuyPendingEthTx(ACCT, txOf(1), "0x1234" as Hash);
    clearBaseBuyPendingEthTx(ACCT, txOf(9), H2);
    expect(calls.set).toBe(writesBefore);
    expect(storedBuys().find((r) => r.txHash === txOf(1))?.pendingEthTxHash).toBe(H2);

    // The matching hash clears that record only, whatever the hex casing.
    const cleared = clearBaseBuyPendingEthTx(ACCT, txOf(1).toUpperCase().replace("0X", "0x") as Hash, H2.toUpperCase().replace("0X", "0x") as Hash);
    expect(cleared.find((r) => r.txHash === txOf(1))).not.toHaveProperty("pendingEthTxHash");
    expect(cleared.find((r) => r.txHash === txOf(1))).not.toHaveProperty("pendingEthAction");
    expect(storedBuys().find((r) => r.txHash === txOf(2))?.pendingEthTxHash).toBe(H1);
    expect(storedBuys().find((r) => r.txHash === txOf(1))).not.toHaveProperty("pendingEthTxHash");
  });

  it("never replaces a known burn fact with a paste-recovery placeholder", () => {
    const {storedBuys} = installStorage();
    saveBaseBuyRecord(mkBuy(1, {route: "mint", finality: "fast"}));
    // A tab that has not read the burn yet saves its placeholder copy, with a pending hash.
    saveBaseBuyRecord(mkPlaceholder(1, {pendingEthTxHash: H1, pendingEthAction: "execute", createdAt: 5}));
    expect(storedBuys()[0]).toMatchObject({
      route: "mint",
      finality: "fast",
      composer: COMPOSER,
      amountUsdc: "1000000",
      expectedBaseShares18: "990000000000000000000",
      returnNativeFeeWei: "1000000000000000",
      deadline: "1700003600",
      createdAt: 1_700_000_000_001,
      pendingEthTxHash: H1,
    });

    // The other direction is the normal promotion: read facts replace the placeholder.
    const {storedBuys: stored} = installStorage();
    saveBaseBuyRecord(mkPlaceholder(2));
    saveBaseBuyRecord(mkPlaceholder(2, {route: "mint", amountUsdc: "7000000", deadline: "1700009999", composer: COMPOSER}));
    expect(stored()[0]).toMatchObject({route: "mint", amountUsdc: "7000000", deadline: "1700009999", composer: COMPOSER});

    // A promotion that knows the amount but not the quote-time fields keeps the stored quote-time fields.
    saveBaseBuyRecord(mkBuy(3));
    saveBaseBuyRecord(mkBuy(3, {expectedBaseShares18: "0", returnNativeFeeWei: "0", deadline: "0"}));
    expect(stored().find((r) => r.txHash === txOf(3))).toMatchObject({
      expectedBaseShares18: "990000000000000000000",
      returnNativeFeeWei: "1000000000000000",
      deadline: "1700003600",
    });
  });

  it("removes only the named record and writes nothing when there is nothing to remove", () => {
    const {storedBuys, calls} = installStorage();
    saveBaseBuyRecord(mkBuy(1));
    saveBaseBuyRecord(mkBuy(2));
    const writesBefore = calls.set;
    expect(removeBaseBuyRecord(ACCT, txOf(7)).map((r) => r.txHash)).toEqual([txOf(2), txOf(1)]);
    expect(calls.set).toBe(writesBefore);
    expect(removeBaseBuyRecord(ACCT, txOf(1)).map((r) => r.txHash)).toEqual([txOf(2)]);
    expect(storedBuys().map((r) => r.txHash)).toEqual([txOf(2)]);
  });

  it("at the 20-record cap evicts the oldest finished record and never an in-flight one", () => {
    const {storedBuys} = installStorage();
    for (let i = 1; i <= 18; i += 1) saveBaseBuyRecord(mkBuy(i));
    saveBaseBuyRecord(mkBuy(19, {executedEthTxHash: EXEC}));
    saveBaseBuyRecord(mkBuy(20, {refundBaseClaimTxHash: CLAIM}));
    expect(storedBuys()).toHaveLength(20);

    saveBaseBuyRecord(mkBuy(21));
    const hashes = storedBuys().map((r) => r.txHash);
    expect(hashes).toHaveLength(20);
    expect(hashes[0]).toBe(txOf(21));
    expect(hashes).not.toContain(txOf(19));
    expect(hashes).toContain(txOf(20));
    for (let i = 1; i <= 18; i += 1) expect(hashes).toContain(txOf(i));
  });

  it("recovers from a damaged stored value on the next save and drops entries that are not this wallet's valid records", () => {
    const {backing, storedBuys} = installStorage();
    backing.set(BUY_KEY, "{not json");
    expect(loadBaseBuyRecords(ACCT)).toEqual([]);
    saveBaseBuyRecord(mkBuy(1));
    expect(storedBuys().map((r) => r.txHash)).toEqual([txOf(1)]);

    backing.set(BUY_KEY, JSON.stringify({not: "a list"}));
    expect(loadBaseBuyRecords(ACCT)).toEqual([]);

    backing.set(
      BUY_KEY,
      JSON.stringify([
        mkBuy(2),
        {txHash: "0x12", account: ACCT},
        mkBuy(3, {account: OTHER}),
        mkBuy(2, {amountUsdc: "5"}),
        null,
        mkBuy(4, {deadline: "-1"}),
      ]),
    );
    const loaded = loadBaseBuyRecords(ACCT);
    expect(loaded.map((r) => r.txHash)).toEqual([txOf(2)]);
    expect(loaded[0]?.amountUsdc).toBe("1000000");
  });
});

describe("baseJournal when storage fails", () => {
  it("a save that cannot be written leaves storage as it was, returns the list to show, and is reported", () => {
    const {state, storedBuys, events} = installStorage();
    saveBaseBuyRecord(mkBuy(1));
    state.failSet = true;

    const view = saveBaseBuyRecord(mkBuy(2));
    expect(view.map((r) => r.txHash)).toEqual([txOf(2), txOf(1)]);
    expect(storedBuys().map((r) => r.txHash)).toEqual([txOf(1)]);
    expect(listBaseJournalUnsaved(ACCT)).toEqual([{kind: "buy", account: ACCT, txHash: txOf(2)}]);
    expect(listBaseJournalUnsaved(OTHER)).toEqual([]);
    expect(events).toEqual([BASE_JOURNAL_UNSAVED_EVENT]);

    // A second failed save of the same transfer is the same notice, not a new event.
    saveBaseBuyRecord(mkBuy(2, {pendingEthTxHash: H1, pendingEthAction: "execute"}));
    expect(events).toHaveLength(1);

    // Nothing is held in memory: the next read shows exactly what storage holds.
    expect(loadBaseBuyRecords(ACCT).map((r) => r.txHash)).toEqual([txOf(1)]);

    // Once storage works again, the caller's next save of that transfer is stored and the notice goes.
    state.failSet = false;
    saveBaseBuyRecord(mkBuy(2));
    expect(storedBuys().map((r) => r.txHash)).toEqual([txOf(2), txOf(1)]);
    expect(listBaseJournalUnsaved(ACCT)).toEqual([]);
    expect(events).toEqual([BASE_JOURNAL_UNSAVED_EVENT, BASE_JOURNAL_UNSAVED_EVENT]);
  });

  it("a save whose read failed never writes, so a list it could not see is never replaced", () => {
    const {state, calls, storedBuys} = installStorage();
    saveBaseBuyRecord(mkBuy(1));
    saveBaseBuyRecord(mkBuy(2));
    const writesBefore = calls.set;
    state.failGet = true;

    const view = saveBaseBuyRecord(mkBuy(3));
    expect(view.map((r) => r.txHash)).toEqual([txOf(3)]);
    expect(calls.set).toBe(writesBefore);
    expect(listBaseJournalUnsaved(ACCT)).toEqual([{kind: "buy", account: ACCT, txHash: txOf(3)}]);

    state.failGet = false;
    expect(storedBuys().map((r) => r.txHash)).toEqual([txOf(2), txOf(1)]);
    expect(loadBaseBuyRecords(ACCT).map((r) => r.txHash)).toEqual([txOf(2), txOf(1)]);
  });

  it("a clear or remove that cannot be written leaves storage as it was and leaves nothing behind", () => {
    const {state, storedBuys} = installStorage();
    saveBaseBuyRecord(mkBuy(1, {pendingEthTxHash: H1, pendingEthAction: "execute"}));
    saveBaseBuyRecord(mkBuy(2));
    state.failSet = true;

    expect(clearBaseBuyPendingEthTx(ACCT, txOf(1), H1).find((r) => r.txHash === txOf(1))).not.toHaveProperty("pendingEthTxHash");
    expect(removeBaseBuyRecord(ACCT, txOf(2)).map((r) => r.txHash)).toEqual([txOf(1)]);
    expect(listBaseJournalUnsaved(ACCT)).toEqual([]);

    // Storage still holds both records and the pending hash; the next read says so.
    state.failSet = false;
    expect(storedBuys().map((r) => r.txHash)).toEqual([txOf(2), txOf(1)]);
    expect(loadBaseBuyRecords(ACCT).find((r) => r.txHash === txOf(1))?.pendingEthTxHash).toBe(H1);
    // The same clear now succeeds.
    clearBaseBuyPendingEthTx(ACCT, txOf(1), H1);
    expect(storedBuys().find((r) => r.txHash === txOf(1))).not.toHaveProperty("pendingEthTxHash");
  });

  it("a load, clear or remove whose read failed returns an empty list and writes nothing", () => {
    const {state, calls, storedBuys} = installStorage();
    saveBaseBuyRecord(mkBuy(1, {pendingEthTxHash: H1, pendingEthAction: "execute"}));
    const writesBefore = calls.set;
    state.failGet = true;

    expect(loadBaseBuyRecords(ACCT)).toEqual([]);
    expect(clearBaseBuyPendingEthTx(ACCT, txOf(1), H1)).toEqual([]);
    expect(removeBaseBuyRecord(ACCT, txOf(1))).toEqual([]);
    expect(calls.set).toBe(writesBefore);
    expect(calls.remove).toBe(0);

    state.failGet = false;
    expect(storedBuys()[0]).toMatchObject({txHash: txOf(1), pendingEthTxHash: H1});
  });

  it("works without any storage: nothing is listed, a save is shown and reported, a new transfer is refused", () => {
    vi.stubGlobal("window", {
      get localStorage(): Storage {
        throw new Error("SecurityError");
      },
    });
    expect(loadBaseBuyRecords(ACCT)).toEqual([]);
    expect(saveBaseBuyRecord(mkBuy(1)).map((r) => r.txHash)).toEqual([txOf(1)]);
    expect(listBaseJournalUnsaved(ACCT)).toHaveLength(1);
    expect(loadBaseBuyRecords(ACCT)).toEqual([]);
    expect(removeBaseBuyRecord(ACCT, txOf(1))).toEqual([]);
    expect(isBaseJournalWritable("buy", ACCT)).toBe(false);
    expect(() => assertBaseJournalWritable("redeem", ACCT)).toThrow(BASE_JOURNAL_UNAVAILABLE_MESSAGE);

    vi.unstubAllGlobals();
    vi.stubGlobal("window", undefined);
    expect(loadBaseBuyRecords(ACCT)).toEqual([]);
    expect(isBaseJournalWritable("buy", ACCT)).toBe(false);
  });

  it("refuses a new transfer unless the journal can be read and has room, without touching the journal", () => {
    const {backing, state} = installStorage();
    saveBaseBuyRecord(mkBuy(1));
    const before = backing.get(BUY_KEY);

    expect(isBaseJournalWritable("buy", ACCT)).toBe(true);
    expect(isBaseJournalWritable("redeem", ACCT)).toBe(true);
    expect(() => assertBaseJournalWritable("buy", ACCT)).not.toThrow();
    expect([...backing.keys()]).toEqual([BUY_KEY]);
    expect(backing.get(BUY_KEY)).toBe(before);

    state.failSet = true;
    expect(isBaseJournalWritable("buy", ACCT)).toBe(false);
    expect(() => assertBaseJournalWritable("buy", ACCT)).toThrow(BASE_JOURNAL_UNAVAILABLE_MESSAGE);
    state.failSet = false;
    state.failGet = true;
    expect(isBaseJournalWritable("buy", ACCT)).toBe(false);
    state.failGet = false;
    expect([...backing.keys()]).toEqual([BUY_KEY]);
    expect(backing.get(BUY_KEY)).toBe(before);
  });

  it("refuses a new transfer when storage accepts small writes but has no room left for a record", () => {
    // A store with a size limit, as browsers have: a write fails only when it does not fit.
    const backing = new Map<string, string>();
    let capacity = 0;
    const used = () => [...backing].reduce((sum, [key, value]) => sum + key.length + value.length, 0);
    const storage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        const without = used() - (backing.has(key) ? key.length + backing.get(key)!.length : 0);
        if (without + key.length + value.length > capacity) throw new DOMException("Quota exceeded", "QuotaExceededError");
        backing.set(key, value);
      },
      removeItem: (key: string) => {
        backing.delete(key);
      },
    };
    vi.stubGlobal("window", {localStorage: storage, dispatchEvent: () => true});

    capacity = 100_000;
    saveBaseBuyRecord(mkBuy(1));
    expect(isBaseJournalWritable("buy", ACCT)).toBe(true);

    // 200 characters left: a small write still fits, one more record (about 700) does not.
    capacity = used() + 200;
    expect(() => storage.setItem("small", "x".repeat(50))).not.toThrow();
    storage.removeItem("small");
    expect(isBaseJournalWritable("buy", ACCT)).toBe(false);
    expect(() => assertBaseJournalWritable("buy", ACCT)).toThrow(BASE_JOURNAL_UNAVAILABLE_MESSAGE);
    // And the refusal is right: the save it guards would not have been stored.
    saveBaseBuyRecord(mkBuy(2));
    expect(loadBaseBuyRecords(ACCT).map((r) => r.txHash)).toEqual([txOf(1)]);
    expect([...backing.keys()]).toEqual([BUY_KEY]);
  });

  it("lets the user dismiss a notice, and drops the notice of a transfer the user removes", () => {
    const {state, events} = installStorage({failSet: true});
    saveBaseBuyRecord(mkBuy(1));
    saveBaseBuyRecord(mkBuy(2));
    saveBaseRedeemRecord(mkRedeem(3));
    expect(listBaseJournalUnsaved(ACCT).map((entry) => `${entry.kind}:${entry.txHash}`)).toEqual([
      `buy:${txOf(1)}`,
      `buy:${txOf(2)}`,
      `redeem:${txOf(3)}`,
    ]);

    dismissBaseJournalUnsaved({kind: "buy", account: ACCT, txHash: txOf(1)});
    removeBaseBuyRecord(ACCT, txOf(2));
    expect(listBaseJournalUnsaved(ACCT).map((entry) => entry.kind)).toEqual(["redeem"]);
    const eventsBefore = events.length;
    dismissBaseJournalUnsaved({kind: "buy", account: ACCT, txHash: txOf(1)});
    expect(events).toHaveLength(eventsBefore);

    state.failSet = false;
    dismissBaseJournalUnsaved();
    expect(listBaseJournalUnsaved(ACCT)).toEqual([]);
  });
});

describe("baseJournal redemption records", () => {
  it("keeps settlement and claim hashes once stored, and removes only on request", () => {
    const {storedRedeems} = installStorage();
    saveBaseRedeemRecord(mkRedeem(1));
    saveBaseRedeemRecord(mkRedeem(2));
    saveBaseRedeemRecord(mkRedeem(1, {ethSettleTxHash: EXEC}));
    saveBaseRedeemRecord(mkRedeem(1, {baseClaimTxHash: CLAIM}));
    saveBaseRedeemRecord(mkRedeem(1));
    expect(storedRedeems().map((r) => r.txHash)).toEqual([txOf(1), txOf(2)]);
    expect(storedRedeems()[0]).toMatchObject({ethSettleTxHash: EXEC, baseClaimTxHash: CLAIM});
    expect(loadBaseRedeemRecords(ACCT)).toHaveLength(2);
    expect(loadBaseBuyRecords(ACCT)).toEqual([]);

    expect(removeBaseRedeemRecord(ACCT, txOf(1)).map((r) => r.txHash)).toEqual([txOf(2)]);
    expect(storedRedeems().map((r) => r.txHash)).toEqual([txOf(2)]);
  });

  it("follows the same storage rule as burns", () => {
    const {state, storedRedeems, calls} = installStorage();
    saveBaseRedeemRecord(mkRedeem(1));
    state.failSet = true;
    expect(saveBaseRedeemRecord(mkRedeem(2)).map((r) => r.txHash)).toEqual([txOf(2), txOf(1)]);
    expect(listBaseJournalUnsaved(ACCT)).toEqual([{kind: "redeem", account: ACCT, txHash: txOf(2)}]);
    expect(storedRedeems().map((r) => r.txHash)).toEqual([txOf(1)]);
    expect(loadBaseRedeemRecords(ACCT).map((r) => r.txHash)).toEqual([txOf(1)]);

    state.failSet = false;
    state.failGet = true;
    const writesBefore = calls.set;
    expect(saveBaseRedeemRecord(mkRedeem(3)).map((r) => r.txHash)).toEqual([txOf(3)]);
    expect(removeBaseRedeemRecord(ACCT, txOf(1))).toEqual([]);
    expect(calls.set).toBe(writesBefore);
    state.failGet = false;
    expect(storedRedeems().map((r) => r.txHash)).toEqual([txOf(1)]);
  });
});

/**
 * Each block is one vector of Corrovera Fix-Check #10 (pocs/corroveraFc10NodePocs.test.ts), with the
 * same steps. The PoC asserted the unsafe outcome on 5a4eb9d4; these assert the safe one. They hold
 * because a failed write or read leaves nothing in memory to merge back later.
 */
describe("Corrovera Fix-Check #10 journal vectors (CRV-FC10-03, CRV-FC10-04, CRV-FC10-07)", () => {
  it("CRV-FC10-03(a): a burn finalized and dismissed in a sibling tab is not brought back", () => {
    const {state, siblingWritesBuys} = installStorage();
    siblingWritesBuys([mkBuy(1)]);
    state.failSet = true;
    saveBaseBuyRecord(mkBuy(1, {pendingEthTxHash: H1, pendingEthAction: "execute"}));
    siblingWritesBuys([mkBuy(1, {executedEthTxHash: EXEC})]);
    expect(loadBaseBuyRecords(ACCT)[0]?.executedEthTxHash).toBe(EXEC);
    expect(loadBaseBuyRecords(ACCT)[0]).not.toHaveProperty("pendingEthTxHash");
    siblingWritesBuys([]);
    state.failSet = false;
    expect(loadBaseBuyRecords(ACCT)).toEqual([]);
  });

  it("CRV-FC10-03(b): a failed save with different metadata over a finalized burn leaves nothing to bring back", () => {
    const {state, siblingWritesBuys} = installStorage({failSet: true});
    siblingWritesBuys([mkBuy(41, {executedEthTxHash: EXEC})]);
    const view = saveBaseBuyRecord(mkBuy(41, {deadline: "2500000000", pendingEthTxHash: H1, pendingEthAction: "execute"}));
    expect(view[0]).toMatchObject({executedEthTxHash: EXEC});
    expect(view[0]).not.toHaveProperty("pendingEthTxHash");
    siblingWritesBuys([]);
    state.failSet = false;
    expect(loadBaseBuyRecords(ACCT)).toEqual([]);
  });

  it("CRV-FC10-03(c): clearing this tab's unsaved speed-up hash neither restores the old hash's owner nor changes a sibling's metadata", () => {
    const {state, siblingWritesBuys, storedBuys, calls} = installStorage();
    saveBaseBuyRecord(mkBuy(40, {pendingEthTxHash: H1, pendingEthAction: "execute"}));
    state.failSet = true;
    saveBaseBuyRecord(mkBuy(40, {pendingEthTxHash: H2, pendingEthAction: "execute"}));
    siblingWritesBuys([mkBuy(40, {deadline: "2500000000", pendingEthTxHash: H1, pendingEthAction: "execute"})]);
    state.failSet = false;
    const writesBefore = calls.set;

    const cleared = clearBaseBuyPendingEthTx(ACCT, txOf(40), H2);
    // Storage holds H1, not the H2 this tab asked to clear, so nothing is written at all.
    expect(calls.set).toBe(writesBefore);
    expect(cleared[0]?.deadline).toBe("2500000000");
    expect(storedBuys()[0]).toMatchObject({deadline: "2500000000", pendingEthTxHash: H1});
  });

  it("CRV-FC10-03(d): saving an unrelated burn does not replace a sibling's newer pending hash", () => {
    const {state, siblingWritesBuys, storedBuys} = installStorage({failSet: true});
    siblingWritesBuys([mkBuy(50)]);
    saveBaseBuyRecord(mkBuy(50, {pendingEthTxHash: H1, pendingEthAction: "execute"}));
    siblingWritesBuys([mkBuy(50, {pendingEthTxHash: H2, pendingEthAction: "execute"})]);
    state.failSet = false;
    saveBaseBuyRecord(mkBuy(51));
    expect(storedBuys().map((r) => r.txHash)).toEqual([txOf(51), txOf(50)]);
    expect(storedBuys().find((r) => r.txHash === txOf(50))?.pendingEthTxHash).toBe(H2);
  });

  it("CRV-FC10-04(a): a speed-up and clear during a read outage leave no record to bring back", () => {
    const {state, siblingWritesBuys} = installStorage();
    saveBaseBuyRecord(mkBuy(43, {pendingEthTxHash: H1, pendingEthAction: "execute"}));
    state.failGet = true;
    saveBaseBuyRecord(mkBuy(43, {pendingEthTxHash: H2, pendingEthAction: "execute"}));
    clearBaseBuyPendingEthTx(ACCT, txOf(43), H2);
    state.failGet = false;
    siblingWritesBuys([]);
    expect(loadBaseBuyRecords(ACCT)).toEqual([]);
  });

  it("CRV-FC10-04(b): clearing a pending hash keeps the burn facts a sibling tab stored", () => {
    const {state, siblingWritesBuys, storedBuys} = installStorage();
    siblingWritesBuys([mkBuy(61, {deadline: "0", amountUsdc: "0"})]);
    state.failSet = true;
    saveBaseBuyRecord(mkBuy(61, {deadline: "0", amountUsdc: "0", pendingEthTxHash: H1, pendingEthAction: "execute"}));
    siblingWritesBuys([mkBuy(61, {deadline: "1700003600", amountUsdc: "1000000"})]);
    state.failSet = false;
    clearBaseBuyPendingEthTx(ACCT, txOf(61), H1);
    expect(storedBuys()[0]).toMatchObject({deadline: "1700003600", amountUsdc: "1000000"});

    // And with H1 really stored next to the sibling's facts, the clear removes only the hash.
    siblingWritesBuys([mkBuy(61, {deadline: "1700003600", amountUsdc: "1000000", pendingEthTxHash: H1, pendingEthAction: "execute"})]);
    clearBaseBuyPendingEthTx(ACCT, txOf(61), H1);
    expect(storedBuys()[0]).toMatchObject({deadline: "1700003600", amountUsdc: "1000000"});
    expect(storedBuys()[0]).not.toHaveProperty("pendingEthTxHash");
  });

  it("CRV-FC10-04(c): creating and removing a burn during a read outage does not hide a sibling's own creation", () => {
    const {state, siblingWritesBuys} = installStorage();
    expect(loadBaseBuyRecords(ACCT)).toEqual([]);
    state.failGet = true;
    saveBaseBuyRecord(mkBuy(71));
    removeBaseBuyRecord(ACCT, txOf(71));
    siblingWritesBuys([mkBuy(71, {amountUsdc: "9999999"})]);
    state.failGet = false;
    const loaded = loadBaseBuyRecords(ACCT);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.amountUsdc).toBe("9999999");
  });

  it("CRV-FC10-04(d): a remove during a read outage removes nothing, and the same remove works once storage reads", () => {
    const {state, siblingWritesBuys, storedBuys} = installStorage({failSet: true});
    siblingWritesBuys([mkBuy(81, {deadline: "100"})]);
    saveBaseBuyRecord(mkBuy(81, {deadline: "200"}));
    siblingWritesBuys([mkBuy(81, {deadline: "100", pendingEthTxHash: H2, pendingEthAction: "execute"})]);
    loadBaseBuyRecords(ACCT);
    state.failGet = true;
    // The remove reports an empty list for this moment; it cannot have removed what it could not read.
    expect(removeBaseBuyRecord(ACCT, txOf(81))).toEqual([]);
    state.failGet = false;
    state.failSet = false;
    // The burn is still stored and shown, with the sibling's pending hash, so the user can dismiss it again.
    expect(loadBaseBuyRecords(ACCT)[0]).toMatchObject({deadline: "100", pendingEthTxHash: H2});
    expect(removeBaseBuyRecord(ACCT, txOf(81))).toEqual([]);
    expect(storedBuys()).toEqual([]);
  });

  it("CRV-FC10-07(a): a repeated save after a failed clear writes nothing to memory", () => {
    const {state, siblingWritesBuys, storedBuys} = installStorage();
    saveBaseBuyRecord(mkBuy(10, {pendingEthTxHash: H1, pendingEthAction: "execute"}));
    state.failSet = true;
    clearBaseBuyPendingEthTx(ACCT, txOf(10), H1);
    saveBaseBuyRecord(mkBuy(10));
    state.failSet = false;
    // Storage is exactly what it was before the outage.
    expect(storedBuys()[0]).toMatchObject({txHash: txOf(10), pendingEthTxHash: H1});
    siblingWritesBuys([]);
    expect(loadBaseBuyRecords(ACCT)).toEqual([]);
  });

  it("CRV-FC10-07(b): a removed burn that a sibling tracks again is shown", () => {
    const {state, siblingWritesBuys} = installStorage();
    const rec = mkBuy(10, {pendingEthTxHash: H1, pendingEthAction: "execute"});
    saveBaseBuyRecord(rec);
    state.failSet = true;
    removeBaseBuyRecord(ACCT, rec.txHash);
    state.failSet = false;
    siblingWritesBuys([]);
    clearBaseBuyPendingEthTx(ACCT, rec.txHash, H1);
    siblingWritesBuys([rec]);
    expect(loadBaseBuyRecords(ACCT)).toEqual([rec]);
  });
});
