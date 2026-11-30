"use client";

import {useEffect, useState} from "react";
import {
  BASE_BRIDGE,
  baseApiErrorMessage,
  baseBuyBuildEnabled,
  basePrimaryMintBuildEnabled,
  parseBaseBindings,
  type BaseBridgeBindings,
} from "@/lib/baseBridge";

type BuyApiBody =
  | {status: "unavailable"; message: string}
  | {status: "ready"; bindings: BaseBridgeBindings; primaryMintEnabled: boolean};

type BuyApiResult = BuyApiBody & {key: string};

function parseBuyApiResponse(json: unknown, mode: "buy" | "mint"): BuyApiBody {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return {status: "unavailable", message: "Base purchase configuration returned an invalid response."};
  }
  const body = json as Record<string, unknown>;
  if (body.ok !== true) {
    const message = typeof body.message === "string" && body.message.trim() ? body.message.trim() : "Base purchases are not open on this site yet.";
    return {status: "unavailable", message};
  }
  if (typeof body.primaryMintEnabled !== "boolean") {
    return {status: "unavailable", message: "Base purchase configuration is incomplete."};
  }
  let bindings: BaseBridgeBindings;
  try {
    bindings = parseBaseBindings(body.bindings);
  } catch {
    return {status: "unavailable", message: "Base purchase bindings failed validation."};
  }
  if (mode === "mint" && !body.primaryMintEnabled) {
    return {status: "unavailable", message: "Base 1:1 primary mint is not enabled."};
  }
  return {status: "ready", bindings, primaryMintEnabled: body.primaryMintEnabled};
}

/**
 * Base secondary buy (Curve StableSwap-NG direct swap or CCTP V2 BuyComposer) and optional
 * institutional 1:1 primary mint (BaseCctpDepositComposer). Strictly gated behind default-OFF
 * build + server switches.
 */
export function BaseBuyPanel({active, mode = "buy"}: {active: boolean; mode?: "buy" | "mint"}) {
  const allowed = mode === "mint" ? basePrimaryMintBuildEnabled() : baseBuyBuildEnabled();
  const requestKey = allowed && active ? `${mode}:active` : null;
  const [result, setResult] = useState<BuyApiResult | null>(null);

  useEffect(() => {
    if (!requestKey) return;
    const controller = new AbortController();
    fetch("/api/base/buy", {cache: "no-store", signal: controller.signal})
      .then(async (res) => {
        const json: unknown = await res.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (!res.ok) {
          setResult({
            key: requestKey,
            status: "unavailable",
            message: baseApiErrorMessage(json, "Base purchases are not open on this site yet."),
          });
          return;
        }
        setResult({key: requestKey, ...parseBuyApiResponse(json, mode)});
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setResult({key: requestKey, status: "unavailable", message: "Base purchase configuration could not be loaded."});
        }
      });
    return () => { controller.abort(); };
  }, [requestKey, mode]);

  if (!allowed) return null;

  const isLoading = requestKey !== null && result?.key !== requestKey;
  const current = requestKey !== null && result?.key === requestKey ? result : null;

  return (
    <div className="mt-4 space-y-3 text-[13px] text-ink-muted" data-testid={`base-${mode}-panel`}>
      <p>
        {mode === "mint"
          ? "Read-only configuration view (Base wallet submission is not wired yet). Configured Base 1:1 primary subscription bridges native Base USDC to Ethereum via Circle CCTP V2 (destinationCaller pinned to BaseCctpDepositComposer)."
          : "Read-only configuration view (Base wallet submission is not wired yet). Planned Base sUSDfr secondary liquidity uses the Curve StableSwap-NG pool or two-hop Circle CCTP V2 cross-chain routing."}
      </p>
      {mode === "buy" ? (
        <p className="rounded-card border border-warn/40 bg-warn/10 p-2.5 text-[12px] text-ink-muted">
          Curve LP note: the Base Curve pool trades at the last relayed Ethereum rate until the next LayerZero rate push arrives (at least ~4 minutes). Until a guardian freeze lands beforehand, exit-value moves larger than the pool fee expose Curve liquidity providers to arbitrage.
        </p>
      ) : null}
      {isLoading ? (
        <p className="font-mono text-[11px] text-ink-faint" role="status" aria-live="polite">Loading Base configuration...</p>
      ) : current?.status === "unavailable" ? (
        <p className="rounded-card border border-line bg-surface p-3 text-[12px] text-ink-faint" role="status" aria-live="polite">{current.message}</p>
      ) : current?.status === "ready" ? (
        <dl className="space-y-1.5 rounded-card border border-line bg-surface p-3 font-mono text-[11px] text-ink-faint">
          <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
            <dt className="shrink-0">Chain</dt><dd className="min-w-0 break-all text-right text-ink-muted">Base ({BASE_BRIDGE.baseChain})</dd>
          </div>
          <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
            <dt className="shrink-0">USDC</dt><dd className="min-w-0 break-all text-right text-ink-muted">{BASE_BRIDGE.baseUsdc}</dd>
          </div>
          <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
            <dt className="shrink-0">{mode === "mint" ? "Deposit composer" : "Curve pool"}</dt>
            <dd className="min-w-0 break-all text-right text-ink-muted">{mode === "mint" ? current.bindings.depositComposer : current.bindings.curvePool}</dd>
          </div>
          <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
            <dt className="shrink-0">sUSDfr OFT</dt><dd className="min-w-0 break-all text-right text-ink-muted">{current.bindings.oft}</dd>
          </div>
        </dl>
      ) : null}
    </div>
  );
}
