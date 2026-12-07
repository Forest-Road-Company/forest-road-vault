"use client";

import {useCallback, useEffect, useMemo, useState, useSyncExternalStore} from "react";
import type {Address, Hash} from "viem";

import {
  LIQUIDITY_DISCARD_EVENT,
  discardConfirmationText,
  discardNotBefore,
  formatDiscardTime,
  isDiscardConfirmed,
  parseDiscarded,
  readDiscardedRaw,
} from "@/lib/liquidityDiscard";

/**
 * The operator's explicit way out of a stored transaction this page cannot prove. Shown only while
 * the page is locked on that hash. Nothing is discarded until the operator opens the panel and types
 * the last six characters of the hash. See src/lib/liquidityDiscard.ts for why this exists.
 *
 * While the page is waiting for a receipt (`awaitingReceipt`) and the record is less than 30 minutes
 * old (`recordedAt`), the control is not offered and says from when it will be. The page enforces
 * the same rule again when the operator confirms; this is only what is shown.
 */
export function LiquidityDiscardControl({
  hash,
  explorerUrl,
  onDiscard,
  recordedAt,
  awaitingReceipt = false,
}: {
  hash: Hash;
  explorerUrl: string | null;
  onDiscard: () => Promise<void>;
  recordedAt?: unknown;
  awaitingReceipt?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [working, setWorking] = useState(false);
  // A clock for the minimum age, refreshed while this control is shown.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  const confirmed = isDiscardConfirmed(hash, typed);
  const inputId = `discard-${hash.slice(2, 10)}`;
  const notBefore = awaitingReceipt ? discardNotBefore(recordedAt, now) : null;

  if (notBefore !== null) {
    return (
      <p role="note" className="mt-3 text-[12.5px] leading-relaxed text-ink-muted">
        This transaction was sent less than 30 minutes ago and may still be mined. If it still has no receipt, its
        record can be discarded from {formatDiscardTime(notBefore)}.
      </p>
    );
  }

  const close = () => {
    setOpen(false);
    setTyped("");
  };

  if (!open) {
    return (
      <div className="mt-3">
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="rounded-pill border border-line-strong px-4 py-1.5 text-[12.5px] text-ink-muted"
        >
          Discard this record…
        </button>
      </div>
    );
  }

  return (
    <div
      role="group"
      aria-label="Discard the stored transaction record"
      className="mt-3 rounded-card border border-danger/30 bg-danger-faint px-4 py-3 text-[13px] leading-relaxed text-danger"
    >
      <p>
        Discard this record only after checking the transaction on the explorer. If it succeeded, or can still be
        mined, sending the step again creates a second position. The record is this page&apos;s only guard for the
        transaction; discarding it is your decision, and the hash stays listed below.
      </p>
      <p className="mt-2 break-all font-mono text-[11px]">{hash}</p>
      {explorerUrl ? (
        <a className="mt-1 inline-flex min-h-[24px] items-center underline" href={explorerUrl} target="_blank" rel="noreferrer">
          Open the transaction on the explorer
        </a>
      ) : null}
      <label htmlFor={inputId} className="mt-3 block">
        Type the last 6 characters of the hash to confirm
      </label>
      <input
        id={inputId}
        value={typed}
        onChange={(event) => setTyped(event.target.value)}
        autoComplete="off"
        spellCheck={false}
        maxLength={12}
        placeholder={"·".repeat(discardConfirmationText(hash).length)}
        className="mt-1 w-40 rounded-card border border-line-strong bg-app px-2 py-1 font-mono text-[13px] text-ink"
      />
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={!confirmed || working}
          onClick={() => {
            setWorking(true);
            void onDiscard().finally(() => {
              setWorking(false);
              close();
            });
          }}
          className="rounded-pill border border-danger/50 px-4 py-1.5 text-[12.5px] disabled:opacity-50"
        >
          {working ? "Checking…" : "Discard record and unlock"}
        </button>
        <button
          type="button"
          onClick={close}
          disabled={working}
          className="rounded-pill border border-line-strong px-4 py-1.5 text-[12.5px] text-ink-muted disabled:opacity-50"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

function subscribeToDiscards(onChange: () => void): () => void {
  window.addEventListener(LIQUIDITY_DISCARD_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(LIQUIDITY_DISCARD_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

/** The hashes the operator has discarded in this browser, so a discarded hash is never just gone. */
export function LiquidityDiscardedList({
  storagePrefix,
  owner,
  explorerBaseUrl,
}: {
  storagePrefix: string;
  owner: Address | undefined;
  explorerBaseUrl: string | null | undefined;
}) {
  const getSnapshot = useCallback(() => (owner ? readDiscardedRaw(storagePrefix, owner) : ""), [owner, storagePrefix]);
  const raw = useSyncExternalStore(subscribeToDiscards, getSnapshot, () => "");
  const rows = useMemo(() => parseDiscarded(raw), [raw]);
  if (rows.length === 0) return null;
  return (
    <div className="mt-4 rounded-card border border-line bg-app-toolbar px-4 py-3 text-[12.5px] text-ink-muted">
      <p className="font-medium text-ink">Records discarded by the operator in this browser</p>
      <ul className="mt-2 space-y-1">
        {rows.map((row) => (
          <li key={row.hash} className="break-all">
            <span>{row.step}, </span>
            <time dateTime={row.at}>{row.at.slice(0, 16).replace("T", " ")} UTC</time>
            <span>: </span>
            {explorerBaseUrl ? (
              <a className="font-mono text-[11px] underline" href={`${explorerBaseUrl}/tx/${row.hash}`} target="_blank" rel="noreferrer">
                {row.hash}
              </a>
            ) : (
              <span className="font-mono text-[11px]">{row.hash}</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
