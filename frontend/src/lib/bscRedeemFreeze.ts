/**
 * Queue settlement freezes on Ethereum, for the BNB Chain redemption screens (Corrovera BA-E1-04, with BF-SW-02's freeze
 * point). While either freeze holds, a request admitted to the queue settles nothing and can no longer be taken back as
 * sUSDfr, so the page warns before a send and withholds "Retry queue admission". The reads mirror Forest Road's
 * executor (`bsc-redeem-executor/src/chain.ts`): the reserve's loss lock always, and sUSDfr's unresolved past-due
 * exposure only while the queue proxy runs a reviewed implementation that freezes on it.
 */
import {getAddress, type Address, type Hex} from "viem";
import type {BridgeReader} from "./bscBuyQuote";
import {REDEEM_COMPOSER_BINDINGS, REDEEM_FREEZE_ABI, REDEEM_FREEZE_READS, REDEEM_REVIEWED_QUEUE_IMPLEMENTATIONS} from "./bscRedeem";
import {uint} from "./bscBridge";

/** "unknown": the queue runs an implementation this page has not been reviewed against, so a freeze cannot be ruled out. */
export type SettlementFreeze = {state: "open" | "frozen" | "unknown"; reserveLossLocked: boolean; pastDueWei: bigint | null};
/** The status path adds "unread": a freeze read failed, so the retry is withheld while the rest of the status stands. */
export type SettlementState = SettlementFreeze | {state: "unread"};

/** The implementation address in an ERC-1967 slot word; anything but a 20-byte address left-padded with zeros throws. */
export function implementationFromSlot(word: Hex | undefined): Address {
  if (typeof word !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(word) || !/^0x0{24}/.test(word)) throw new Error("The queue's implementation slot could not be read.");
  const implementation = `0x${word.slice(26)}`;
  if (/^0x0{40}$/.test(implementation)) throw new Error("The queue's implementation slot could not be read.");
  return getAddress(implementation);
}

/** Reads both freezes at `block`. Throws on any failed read; the caller decides whether that refuses or reads as unread. */
export async function readSettlementFreeze(eth: BridgeReader, block: bigint): Promise<SettlementFreeze> {
  if (!eth.storage) throw new Error("The queue's implementation slot could not be read.");
  const [reserveLossLocked, word] = await Promise.all([
    eth.read<boolean>(REDEEM_FREEZE_READS.reserves, REDEEM_FREEZE_ABI, "reserveLossExitsLocked", [], block),
    eth.storage(REDEEM_COMPOSER_BINDINGS.queue, REDEEM_FREEZE_READS.implementationSlot, block),
  ]);
  if (typeof reserveLossLocked !== "boolean") throw new Error("The reserve's loss lock could not be read.");
  const reviewed = REDEEM_REVIEWED_QUEUE_IMPLEMENTATIONS.get(implementationFromSlot(word));
  if (!reviewed) return {state: reserveLossLocked ? "frozen" : "unknown", reserveLossLocked, pastDueWei: null};
  const pastDueWei = reviewed.pastDueFreeze
    ? await eth.read<bigint>(REDEEM_FREEZE_READS.vault, REDEEM_FREEZE_ABI, "unresolvedPastDueExposure", [], block) : null;
  if (pastDueWei !== null && (typeof pastDueWei !== "bigint" || pastDueWei < 0n)) throw new Error("sUSDfr's past-due exposure could not be read.");
  return {state: reserveLossLocked || (pastDueWei ?? 0n) > 0n ? "frozen" : "open", reserveLossLocked, pastDueWei};
}

/** The causes of a freeze, in plain English, for the warning copy. */
export function settlementCauses(f: SettlementFreeze): string {
  const causes: string[] = [];
  if (f.reserveLossLocked) causes.push("the reserve has locked exits after a loss");
  if ((f.pastDueWei ?? 0n) > 0n) causes.push("a facility payment is past due and unresolved");
  return causes.length ? causes.join("; ") : "the cause could not be confirmed";
}

/** A settlement freeze whose state follows from its own reads, so a tampered "open" cannot hide a lock. */
export function assertSettlement(f: SettlementFreeze): SettlementFreeze {
  if (!f || typeof f !== "object" || !["open", "frozen", "unknown"].includes(f.state) || typeof f.reserveLossLocked !== "boolean"
    || !(f.pastDueWei === null || (typeof f.pastDueWei === "bigint" && f.pastDueWei >= 0n))) throw new Error("Invalid settlement state.");
  const frozen = f.reserveLossLocked || (f.pastDueWei ?? 0n) > 0n;
  if ((f.state === "open" && frozen) || (f.state === "frozen" && !frozen) || (f.state === "unknown" && (f.reserveLossLocked || f.pastDueWei !== null))) {
    throw new Error("Invalid settlement state.");
  }
  return f;
}

/** Untrusted HTTP data to a settlement state. `unread` is accepted only where the caller allows it (the status path). */
export function parseSettlement(value: unknown, allowUnread: boolean): SettlementState {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid settlement state.");
  const v = value as Record<string, unknown>;
  if (v.state === "unread" && allowUnread) {
    if (Object.keys(v).length !== 1) throw new Error("Invalid settlement state.");
    return {state: "unread"};
  }
  if (v.state !== "open" && v.state !== "frozen" && v.state !== "unknown") throw new Error("Invalid settlement state.");
  const pastDueWei = v.pastDueWei === null ? null : uint(v.pastDueWei, "past-due exposure");
  return assertSettlement({state: v.state, reserveLossLocked: v.reserveLossLocked as boolean, pastDueWei});
}
