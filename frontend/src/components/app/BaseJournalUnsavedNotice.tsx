"use client";

import {useEffect, useState} from "react";
import type {Address} from "viem";
import {
  BASE_JOURNAL_UNSAVED_EVENT,
  dismissBaseJournalUnsaved,
  listBaseJournalUnsaved,
  type BaseJournalUnsaved,
} from "@/lib/baseJournal";

const COPY: Record<BaseJournalUnsaved["kind"], string> = {
  buy:
    "This browser could not save the record of this transfer. Your funds are not affected: the burn is on Base and can be completed from its transaction hash. Copy the hash now. If this page stops showing the transfer, paste the hash into the Base burn field of the tracker below, in this browser or another.",
  redeem:
    "This browser could not save the record of this redemption. Your funds are not affected: the request is on-chain. Copy the Base transaction hash now. The payout can still be claimed from the tracker below with the Ethereum settlement transaction hash.",
};

/**
 * Shown when a journal save did not reach `localStorage` after a broadcast. The journal keeps no
 * in-memory copy, so the user is given the transaction hash, which is all recovery needs.
 */
export function BaseJournalUnsavedNotice({owner, kind}: {owner: Address; kind: BaseJournalUnsaved["kind"]}) {
  const [entries, setEntries] = useState<BaseJournalUnsaved[]>([]);
  useEffect(() => {
    const sync = () => setEntries(listBaseJournalUnsaved(owner).filter((entry) => entry.kind === kind));
    const init = window.setTimeout(sync, 0);
    window.addEventListener(BASE_JOURNAL_UNSAVED_EVENT, sync);
    return () => {
      window.clearTimeout(init);
      window.removeEventListener(BASE_JOURNAL_UNSAVED_EVENT, sync);
    };
  }, [owner, kind]);
  if (entries.length === 0) return null;
  return (
    <div
      role="alert"
      data-testid={`base-${kind}-journal-unsaved`}
      className="mt-4 space-y-2 rounded-card border border-warn bg-surface p-3 text-[12px] text-ink"
    >
      <p className="font-semibold">Transfer record not saved in this browser</p>
      <p className="text-[11.5px] text-ink-muted">{COPY[kind]}</p>
      <ul className="space-y-1">
        {entries.map((entry) => (
          <li key={entry.txHash} className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 break-all font-mono text-[11px]">{entry.txHash}</span>
            <button
              type="button"
              onClick={() => dismissBaseJournalUnsaved(entry)}
              className="u-link text-[10.5px] text-ink-faint"
            >
              I have copied it
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
