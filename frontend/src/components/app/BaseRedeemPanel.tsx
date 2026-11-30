"use client";

import {useEffect, useState} from "react";
import type {Address} from "viem";
import {
  BASE_BRIDGE,
  baseAddress,
  baseApiErrorMessage,
  baseRedeemBuildEnabled,
  baseRedeemComposerOverlaps,
  parseBaseCoreBindings,
  type BaseCoreBindings,
} from "@/lib/baseBridge";
import {useReportBusy} from "./useReportBusy";

type RedeemApiBody =
  | {status: "unavailable"; message: string}
  | {status: "ready"; bindings: BaseCoreBindings; composer: Address};

type RedeemApiResult = RedeemApiBody & {key: string};

function parseRedeemApiResponse(json: unknown): RedeemApiBody {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return {status: "unavailable", message: "Base redemption configuration returned an invalid response."};
  }
  const body = json as Record<string, unknown>;
  if (body.ok !== true) {
    const message = typeof body.message === "string" && body.message.trim() ? body.message.trim() : "Base redemption is not open on this site yet.";
    return {status: "unavailable", message};
  }
  const redeem = body.redeem;
  if (!redeem || typeof redeem !== "object" || Array.isArray(redeem)) {
    return {status: "unavailable", message: "Base redemption composer details are missing."};
  }
  try {
    const bindings = parseBaseCoreBindings(body.bindings);
    const composer = baseAddress((redeem as Record<string, unknown>).composer, "composer");
    if (baseRedeemComposerOverlaps(composer, bindings)) {
      return {status: "unavailable", message: "Base redemption bindings failed validation."};
    }
    return {status: "ready", bindings, composer};
  } catch {
    return {status: "unavailable", message: "Base redemption bindings failed validation."};
  }
}

/** Base sUSDfr redemption panel (LayerZero OFT compose -> Ethereum BaseRedeemComposer -> Circle CCTP V2 -> Base USDC). */
export function BaseRedeemPanel({active, onBusyChange}: {active: boolean; onBusyChange?: (busy: boolean) => void}) {
  const allowed = baseRedeemBuildEnabled();
  const requestKey = allowed && active ? "redeem:active" : null;
  const [result, setResult] = useState<RedeemApiResult | null>(null);
  useReportBusy(false, onBusyChange);

  useEffect(() => {
    if (!requestKey) return;
    const controller = new AbortController();
    fetch("/api/base/redeem", {cache: "no-store", signal: controller.signal})
      .then(async (res) => {
        const json: unknown = await res.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (!res.ok) {
          setResult({
            key: requestKey,
            status: "unavailable",
            message: baseApiErrorMessage(json, "Base redemption is not open on this site yet."),
          });
          return;
        }
        setResult({key: requestKey, ...parseRedeemApiResponse(json)});
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setResult({key: requestKey, status: "unavailable", message: "Base redemption configuration could not be loaded."});
        }
      });
    return () => { controller.abort(); };
  }, [requestKey]);

  if (!allowed) return null;

  const isLoading = requestKey !== null && result?.key !== requestKey;
  const current = requestKey !== null && result?.key === requestKey ? result : null;

  return (
    <div className="mt-4 space-y-3 text-[13px] text-ink-muted" data-testid="base-redeem-panel">
      <p>
        Read-only configuration view (Base wallet submission is not wired yet). Planned Base sUSDfr redemptions compose onto Ethereum&apos;s FIFO redemption queue and return canonical native USDC (6 decimals) to Base via Circle CCTP V2 with zero ETH compose credit.
      </p>
      <p className="rounded-card border border-line bg-surface p-2.5 text-[11.5px] text-ink-faint">
        Recovery note: manual held-request queue retry requires at least 4,000,000 gas, and owner recovery calls (recoverHeldShares / recoverSettledUsdfr) execute on Ethereum.
      </p>
      {isLoading ? (
        <p className="font-mono text-[11px] text-ink-faint" role="status" aria-live="polite">Loading Base redemption configuration...</p>
      ) : current?.status === "unavailable" ? (
        <p className="rounded-card border border-line bg-surface p-3 text-[12px] text-ink-faint" role="status" aria-live="polite">{current.message}</p>
      ) : current?.status === "ready" ? (
        <dl className="space-y-1.5 rounded-card border border-line bg-surface p-3 font-mono text-[11px] text-ink-faint">
          <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
            <dt className="shrink-0">Base sUSDfr OFT</dt><dd className="min-w-0 break-all text-right text-ink-muted">{current.bindings.oft}</dd>
          </div>
          <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
            <dt className="shrink-0">Ethereum composer</dt><dd className="min-w-0 break-all text-right text-ink-muted">{current.composer}</dd>
          </div>
          <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
            <dt className="shrink-0">Return rail</dt><dd className="min-w-0 break-all text-right text-ink-muted">Circle CCTP V2 (Domain 0 to {BASE_BRIDGE.baseCctpDomain})</dd>
          </div>
        </dl>
      ) : null}
    </div>
  );
}
