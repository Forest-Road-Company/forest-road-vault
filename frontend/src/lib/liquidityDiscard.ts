import type {Address, Hash} from "viem";

import {ConfirmedEffectUnverifiedError} from "@/lib/receiptWait";

/**
 * The operator's way out of a stored liquidity transaction that this browser can never prove
 * (Fix-Check #10 response review). The liquidity pages make no wallet request while a stored hash
 * is neither proven minted nor proven reverted, so a hash that will never be answered for (a
 * dropped transaction, a receipt this page cannot interpret) would lock its page for good, and the
 * only exit was clearing the site's storage, which is unrecorded and removes every guard at once.
 *
 * Discarding is an explicit act by the operator, who has to type the end of the hash, and it leaves
 * a trail: the discarded hash stays listed on the page. It is the one deliberate exception to the
 * rule above, and it moves the decision from the page to the person who checked the explorer.
 *
 * What the page itself guarantees about a discard (Fix-Check #11 package check):
 * - it decides on one check of the chain made after the operator confirms, and on nothing read
 *   before that (see {@link isDiscardableOutcome});
 * - that check must have read the receipt. A read that failed is not an answer, so nothing is
 *   discarded on it;
 * - a hash with no receipt is not discarded until 30 minutes after this page recorded it (the
 *   owner's decision, 6 December 2026; see {@link discardNotBefore});
 * - the trail is written first. If it cannot be saved, nothing is discarded.
 *
 * What it cannot guarantee: a transaction with no receipt may still be mined later, and one that
 * was replaced in the wallet (sped up) may have minted under another hash that this page never
 * saw. Only the explorer shows either, which is why the operator has to look. The 30 minutes do
 * not prove anything about the transaction. They keep the operator from discarding one that is
 * merely slow.
 */
export type DiscardedLiquidityRecord = {hash: Hash; step: string; at: string};

const MAX_DISCARDED = 20;
export const LIQUIDITY_DISCARD_EVENT = "frv-liquidity-record-discarded";

export function discardedStorageKey(prefix: string, owner: Address): string {
  return `${prefix}:discarded:${owner.toLowerCase()}`;
}

/** What the operator must type to discard `hash`: its last six characters. */
export function discardConfirmationText(hash: Hash): string {
  return hash.slice(-6).toLowerCase();
}

export function isDiscardConfirmed(hash: Hash, typed: string): boolean {
  return typed.trim().toLowerCase() === discardConfirmationText(hash);
}

/** The stored trail as text, for `useSyncExternalStore`. Never throws. */
export function readDiscardedRaw(prefix: string, owner: Address): string {
  try {
    return window.localStorage.getItem(discardedStorageKey(prefix, owner)) ?? "";
  } catch {
    return "";
  }
}

export function parseDiscarded(raw: string): DiscardedLiquidityRecord[] {
  if (!raw) return [];
  try {
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows)) return [];
    return rows.filter(
      (row): row is DiscardedLiquidityRecord =>
        typeof row === "object" &&
        row !== null &&
        typeof (row as DiscardedLiquidityRecord).hash === "string" &&
        /^0x[0-9a-fA-F]{64}$/.test((row as DiscardedLiquidityRecord).hash) &&
        typeof (row as DiscardedLiquidityRecord).step === "string" &&
        typeof (row as DiscardedLiquidityRecord).at === "string",
    );
  } catch {
    return [];
  }
}

/**
 * Whether a check of the chain made just now leaves a stored hash that the page can never prove by
 * itself, which is the only case the operator may discard:
 * - `pending`: the receipt was looked up and there is none;
 * - `unknown` with a {@link ConfirmedEffectUnverifiedError}: the receipt was read and it succeeded,
 *   but it does not show the planned mint, so no later read can settle it either.
 *
 * Everything else is refused: a proven mint (`confirmed`), a proven revert (`released`, which the
 * page clears by itself), and an `unknown` that comes from a read that failed or from a receipt the
 * node garbled. Those are not answers, and the next check may prove the mint.
 */
export function isDiscardableOutcome(step: {state: string; error?: unknown}): boolean {
  if (step.state === "pending") return true;
  return step.state === "unknown" && step.error instanceof ConfirmedEffectUnverifiedError;
}

/** How long after it was recorded a hash with no receipt cannot be discarded. */
export const DISCARD_MIN_AGE_MS = 30 * 60 * 1_000;

/**
 * The time from which a record with no receipt may be discarded, or null when it already may be.
 * `recordedAt` is the record's own field: the clock time, in milliseconds, at which the page wrote
 * the hash the wallet returned.
 *
 * - A record without that field (written before the field existed), or with a value that is not a
 *   time, counts as old: null.
 * - A record from less than 30 minutes ago waits until 30 minutes after it.
 * - So does one whose time lies up to 30 minutes ahead of this clock (a clock that was set back a
 *   little). One further ahead than that counts as old, so a wrong clock cannot lock the page for
 *   long.
 *
 * This is friction against haste, not a proof: the record lives in the operator's own browser.
 */
export function discardNotBefore(recordedAt: unknown, now: number): number | null {
  if (typeof recordedAt !== "number") return null;
  // NaN and the infinities compare false here, so a value that is not a time also counts as old.
  return Math.abs(now - recordedAt) < DISCARD_MIN_AGE_MS ? recordedAt + DISCARD_MIN_AGE_MS : null;
}

/** A clock time for the operator, in UTC like the discarded-records list. */
export function formatDiscardTime(time: number): string {
  return `${new Date(time).toISOString().slice(11, 16)} UTC`;
}

/** Shown when a discard is refused because the transaction was recorded too recently. */
export function discardTooYoungMessage(notBefore: number): string {
  return `Nothing was discarded: this transaction was sent less than 30 minutes ago and may still be mined. If it still has no receipt, its record can be discarded from ${formatDiscardTime(notBefore)}.`;
}

/** Shown when a discard is refused because the check made for it did not get an answer. */
export const DISCARD_CHECK_UNANSWERED_MESSAGE =
  "Nothing was discarded: the check made just now could not read this transaction from the chain. Try again when the page can read it.";

/** Shown when a discard is refused because its trail could not be saved. */
export const DISCARD_TRAIL_UNSAVED_MESSAGE =
  "Nothing was discarded: this browser could not save the list of discarded records (site storage is blocked or full).";

/**
 * Adds a discarded hash to the trail, newest first. Returns whether the trail was saved. The pages
 * call this before they remove the record and discard nothing when it returns false, so a discarded
 * hash is always listed.
 */
export function recordDiscarded(prefix: string, owner: Address, entry: DiscardedLiquidityRecord): boolean {
  let saved = false;
  try {
    const rows = [entry, ...parseDiscarded(readDiscardedRaw(prefix, owner)).filter((row) => row.hash.toLowerCase() !== entry.hash.toLowerCase())];
    window.localStorage.setItem(discardedStorageKey(prefix, owner), JSON.stringify(rows.slice(0, MAX_DISCARDED)));
    saved = true;
  } catch {
    saved = false;
  }
  try {
    window.dispatchEvent(new Event(LIQUIDITY_DISCARD_EVENT));
  } catch {
    // No listener to tell.
  }
  return saved;
}
