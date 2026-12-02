"use client";

import {useEffect, useState} from "react";
import {baseApiErrorMessage, baseMorphoBuildEnabled} from "@/lib/baseBridge";
import {
  BASE_MORPHO,
  CLOSED_BASE_MARKET_LAUNCH,
  baseCouponStepDisclosure,
  baseLenderLossDisclosure,
  parseBaseMorphoConfig,
  type BaseMarketLaunch,
  type BaseMorphoConfig,
} from "@/lib/baseMorphoMarket";
import {useReportBusy} from "./useReportBusy";

type MorphoApiState =
  | {status: "loading"}
  | {status: "unavailable"; message: string}
  | {status: "ready"; market: BaseMorphoConfig; launch: BaseMarketLaunch};

function parseMorphoApiResponse(json: unknown): Exclude<MorphoApiState, {status: "loading"}> {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return {status: "unavailable", message: "The Base Morpho market returned an invalid response."};
  }
  const body = json as Record<string, unknown>;
  if (body.ok !== true) {
    const message = typeof body.message === "string" && body.message.trim() ? body.message.trim() : "The Base Morpho market is not open on this site yet.";
    return {status: "unavailable", message};
  }
  let market: BaseMorphoConfig;
  try {
    market = parseBaseMorphoConfig(body.market);
  } catch {
    return {status: "unavailable", message: "The Base Morpho market parameters failed validation."};
  }
  const rawLaunch = body.launch;
  const launch: BaseMarketLaunch = rawLaunch && typeof rawLaunch === "object" && !Array.isArray(rawLaunch)
    ? {
      lending: (rawLaunch as Record<string, unknown>).lending === true,
      borrowing: (rawLaunch as Record<string, unknown>).borrowing === true,
    }
    : CLOSED_BASE_MARKET_LAUNCH;
  return {status: "ready", market, launch};
}

/** Base Morpho Blue sUSDfr/USDC (6-dec native USDC, 86% LLTV) surface. Strictly gated behind NEXT_PUBLIC_BASE_MORPHO=true. */
export function BaseMorphoMarketSurface({
  active = true,
  onBusyChange,
}: {
  active?: boolean;
  onBusyChange?: (busy: boolean) => void;
} = {}) {
  const allowed = baseMorphoBuildEnabled();
  const [state, setState] = useState<MorphoApiState>({status: "loading"});
  const [prevActive, setPrevActive] = useState(active);
  if (prevActive !== active) {
    setPrevActive(active);
    if (active) setState({status: "loading"});
  }
  useReportBusy(false, onBusyChange);

  useEffect(() => {
    if (!allowed || !active) return;
    const controller = new AbortController();
    fetch("/api/base/morpho", {cache: "no-store", signal: controller.signal})
      .then(async (res) => {
        const json: unknown = await res.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (!res.ok) {
          setState({
            status: "unavailable",
            message: baseApiErrorMessage(json, "The Base Morpho market is not open on this site yet."),
          });
          return;
        }
        setState(parseMorphoApiResponse(json));
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setState({status: "unavailable", message: "The Base Morpho market could not be loaded."});
        }
      });
    return () => { controller.abort(); };
  }, [allowed, active]);

  if (!allowed) return null;

  return (
    <div className="panel space-y-4 p-6" data-testid="base-morpho-surface">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-display text-[18px] font-semibold tracking-tight">Base Morpho Blue · sUSDfr / USDC</h2>
        <span className="font-mono text-[11px] text-ink-faint">86% LLTV · 6-dec native USDC · Read-only view</span>
      </div>
      <div className="space-y-2 rounded-card border border-warn/40 bg-warn/10 p-3 text-[12px] leading-relaxed text-ink-muted">
        <p>Informational deployment view (no Base wallet writes wired yet). {baseCouponStepDisclosure()}</p>
        <p>{baseLenderLossDisclosure()}</p>
        <p>New lending, borrowing, and collateral withdrawals with debt close whenever the Base sUSDfr price feed is frozen, uninitialised, or stale.</p>
      </div>
      {state.status === "loading" ? (
        <p className="font-mono text-[12px] text-ink-faint" role="status" aria-live="polite">Loading Base market configuration...</p>
      ) : state.status === "unavailable" ? (
        <p className="text-[13px] text-ink-muted" role="status" aria-live="polite">{state.message}</p>
      ) : (
        <div className="space-y-3 text-[13px] text-ink-muted">
          <dl className="space-y-1.5 rounded-card border border-line bg-surface p-3 font-mono text-[11px] text-ink-faint">
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">Morpho Blue</dt><dd className="min-w-0 break-all text-right text-ink-muted">{BASE_MORPHO.address}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">Loan asset</dt><dd className="min-w-0 break-all text-right text-ink-muted">{BASE_MORPHO.loanToken} (USDC, 6 dec)</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">Collateral</dt><dd className="min-w-0 break-all text-right text-ink-muted">{state.market.susdfr} (sUSDfr OFT, 18 dec)</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">Oracle</dt><dd className="min-w-0 break-all text-right text-ink-muted">{state.market.oracle}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">Market ID</dt><dd className="min-w-0 break-all text-right text-ink-muted">{state.market.marketId}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">Entry switches</dt>
              <dd className="min-w-0 break-all text-right text-ink-muted">
                Lending {state.launch.lending ? "OPEN" : "CLOSED"} · Borrowing {state.launch.borrowing ? "OPEN" : "CLOSED"}
              </dd>
            </div>
          </dl>
        </div>
      )}
    </div>
  );
}
