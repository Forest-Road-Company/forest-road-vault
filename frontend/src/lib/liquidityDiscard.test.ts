import type {Address, Hash} from "viem";
import {beforeEach, describe, expect, it} from "vitest";

import {
  DISCARD_MIN_AGE_MS,
  discardConfirmationText,
  discardNotBefore,
  discardTooYoungMessage,
  discardedStorageKey,
  formatDiscardTime,
  isDiscardConfirmed,
  isDiscardableOutcome,
  parseDiscarded,
  readDiscardedRaw,
  recordDiscarded,
} from "./liquidityDiscard";
import {ConfirmedEffectUnverifiedError, ReceiptStatusUnknownError} from "./receiptWait";

const OWNER = "0x7FDe637d685A5486CCb1B0a8eF658Ad1a08e8337" as Address;
const PREFIX = "frv:test-liquidity:v1";
const hashOf = (n: number) => `0x${n.toString(16).padStart(2, "0").repeat(32)}` as Hash;

let failWrites = false;
beforeEach(() => {
  failWrites = false;
  const values = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      removeItem: (key: string) => values.delete(key),
      setItem: (key: string, value: string) => {
        if (failWrites) throw new DOMException("Quota exceeded", "QuotaExceededError");
        values.set(key, value);
      },
    },
  });
});

describe("the operator's discard of an unprovable liquidity record", () => {
  it("is confirmed only by the last six characters of the hash", () => {
    const hash = `0x${"ab".repeat(29)}123456` as Hash;
    expect(discardConfirmationText(hash)).toBe("123456");
    expect(isDiscardConfirmed(hash, " 123456 ")).toBe(true);
    expect(isDiscardConfirmed(`0x${"ab".repeat(29)}ABCDEF` as Hash, "abcdef")).toBe(true);
    expect(isDiscardConfirmed(hash, "")).toBe(false);
    expect(isDiscardConfirmed(hash, "23456")).toBe(false);
    expect(isDiscardConfirmed(hash, "0123456")).toBe(false);
    expect(isDiscardConfirmed(hash, hash)).toBe(false);
  });

  it("keeps a trail per wallet, newest first, without duplicates, capped at 20", () => {
    expect(discardedStorageKey(PREFIX, OWNER)).toBe(`${PREFIX}:discarded:${OWNER.toLowerCase()}`);
    for (let n = 1; n <= 22; n += 1) {
      expect(recordDiscarded(PREFIX, OWNER, {hash: hashOf(n), step: "pilot", at: `2026-12-06T10:${String(n).padStart(2, "0")}:00.000Z`})).toBe(true);
    }
    recordDiscarded(PREFIX, OWNER, {hash: hashOf(21), step: "remainder", at: "2026-12-06T11:00:00.000Z"});

    const rows = parseDiscarded(readDiscardedRaw(PREFIX, OWNER));
    expect(rows).toHaveLength(20);
    expect(rows[0]).toEqual({hash: hashOf(21), step: "remainder", at: "2026-12-06T11:00:00.000Z"});
    expect(rows.filter((row) => row.hash === hashOf(21))).toHaveLength(1);
    expect(rows.some((row) => row.hash === hashOf(1))).toBe(false);
    expect(readDiscardedRaw(PREFIX, "0x1111111111111111111111111111111111111111")).toBe("");
  });

  it("never throws when the trail cannot be saved or read, and ignores damaged rows", () => {
    failWrites = true;
    expect(recordDiscarded(PREFIX, OWNER, {hash: hashOf(3), step: "seed", at: "2026-12-06T10:00:00.000Z"})).toBe(false);
    expect(parseDiscarded("")).toEqual([]);
    expect(parseDiscarded("not json")).toEqual([]);
    expect(parseDiscarded('{"hash":"0x00"}')).toEqual([]);
    expect(parseDiscarded(JSON.stringify([{hash: "0x12", step: "seed", at: "x"}, {hash: hashOf(4), step: "seed", at: "y"}, null]))).toEqual([
      {hash: hashOf(4), step: "seed", at: "y"},
    ]);
  });
});

describe("which answers from the chain allow a discard", () => {
  const HASH = `0x${"ab".repeat(32)}` as const;

  it("allows a hash with no receipt, and one whose successful receipt does not show the planned mint", () => {
    expect(isDiscardableOutcome({state: "pending"})).toBe(true);
    expect(isDiscardableOutcome({state: "unknown", error: new ConfirmedEffectUnverifiedError(HASH, new Error("no mint"))})).toBe(true);
  });

  it.each([
    ["a proven mint", {state: "confirmed"}],
    ["a proven revert, which the page clears by itself", {state: "released", error: new Error("reverted")}],
    ["nothing stored", {state: "none"}],
    ["a read that failed", {state: "unknown", error: new ReceiptStatusUnknownError(HASH, new Error("upstream unavailable"))}],
    ["an unknown with no error at all", {state: "unknown"}],
    ["a released step carrying an unverified-effect error", {state: "released", error: new ConfirmedEffectUnverifiedError(HASH, new Error("x"))}],
  ])("refuses %s", (_label, step) => {
    expect(isDiscardableOutcome(step)).toBe(false);
  });
});

describe("the minimum age of a record with no receipt before it may be discarded", () => {
  const NOW = Date.UTC(2026, 11, 6, 14, 2, 0);
  const MINUTE = 60_000;

  it("is 30 minutes", () => {
    expect(DISCARD_MIN_AGE_MS).toBe(30 * MINUTE);
  });

  it.each([
    ["just recorded", NOW, NOW + 30 * MINUTE],
    ["recorded 29 minutes 59 seconds ago", NOW - 30 * MINUTE + 1_000, NOW + 1_000],
    ["recorded by a clock a little ahead of this one", NOW + 10 * MINUTE, NOW + 40 * MINUTE],
  ])("makes a record wait when it was %s", (_label, recordedAt, notBefore) => {
    expect(discardNotBefore(recordedAt, NOW)).toBe(notBefore);
  });

  it.each([
    ["recorded exactly 30 minutes ago", NOW - 30 * MINUTE],
    ["recorded an hour ago", NOW - 60 * MINUTE],
    ["recorded by a clock 30 minutes or more ahead, so a wrong clock cannot lock the page", NOW + 30 * MINUTE],
    ["without a time, as records written before the field existed are", undefined],
    ["with a time that is not a number", "1765029720000"],
    ["with a time that is not finite", Number.NaN],
    ["with a null time", null],
  ])("lets a record through when it is %s", (_label, recordedAt) => {
    expect(discardNotBefore(recordedAt, NOW)).toBeNull();
  });

  it("tells the operator the time from which the record can be discarded, in UTC", () => {
    expect(formatDiscardTime(NOW + 30 * MINUTE)).toBe("14:32 UTC");
    expect(discardTooYoungMessage(NOW + 30 * MINUTE)).toContain("can be discarded from 14:32 UTC");
    expect(discardTooYoungMessage(NOW + 30 * MINUTE)).toContain("Nothing was discarded");
  });
});
