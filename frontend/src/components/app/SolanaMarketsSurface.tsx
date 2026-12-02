"use client";

import {useEffect, useState} from "react";
import {
  SOLANA_BRIDGE,
  formatBpsPercent,
  parseSolanaMarketsConfig,
  solanaApiErrorMessage,
  solanaJupiterFluidDisclosure,
  solanaKaminoIsolationDisclosure,
  solanaMarketsBuildEnabled,
  type SolanaMarketsConfig,
} from "@/lib/solanaBridge";
import {useReportBusy} from "./useReportBusy";

type SolanaMarketsApiState =
  | {status: "loading"}
  | {status: "unavailable"; message: string}
  | {status: "ready"; markets: SolanaMarketsConfig};

function parseMarketsResponse(json: unknown): Exclude<SolanaMarketsApiState, {status: "loading"}> {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return {status: "unavailable", message: "Solana lending markets returned an invalid response."};
  }
  const body = json as Record<string, unknown>;
  if (body.ok !== true) {
    return {status: "unavailable", message: solanaApiErrorMessage(json, "Solana lending markets are not open on this site yet.")};
  }
  try {
    return {status: "ready", markets: parseSolanaMarketsConfig(body.markets)};
  } catch {
    return {status: "unavailable", message: "Solana lending market parameters failed validation."};
  }
}

/**
 * Dual-venue Solana lending surface displaying Path A (Kamino Lend V2 isolated LendingMarket)
 * and Path B (Jupiter Lend v2 isolated vault) as clearly separated cards with explicit
 * isolation vs. Fluid shared-liquidity rehypothecation disclosures (D-S3). Strictly default OFF.
 */
export function SolanaMarketsSurface({onBusyChange}: {onBusyChange?: (busy: boolean) => void} = {}) {
  const allowed = solanaMarketsBuildEnabled();
  const [state, setState] = useState<SolanaMarketsApiState>({status: "loading"});
  useReportBusy(false, onBusyChange);

  useEffect(() => {
    if (!allowed) return;
    const controller = new AbortController();
    fetch("/api/solana/markets", {cache: "no-store", signal: controller.signal})
      .then(async (res) => {
        const json: unknown = await res.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (!res.ok) {
          setState({
            status: "unavailable",
            message: solanaApiErrorMessage(json, "Solana lending markets are not open on this site yet."),
          });
          return;
        }
        setState(parseMarketsResponse(json));
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setState({status: "unavailable", message: "Solana lending markets could not be loaded."});
        }
      });
    return () => { controller.abort(); };
  }, [allowed]);

  if (!allowed) return null;

  return (
    <div className="space-y-4" data-testid="solana-markets-surface">
      <div className="panel space-y-3 p-6">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-display text-[18px] font-semibold tracking-tight">Solana Lending Markets · sUSDfr / USDC</h2>
          <span className="font-mono text-[11px] text-ink-faint">Classic SPL 6 dec · RateState PDA oracle</span>
        </div>
        <p className="rounded-card border border-line bg-surface p-2.5 text-[12px] text-ink-muted">
          New lending, borrowing, and collateral withdrawals with debt fail closed whenever the Solana RateState PDA is guardian-frozen, source-frozen, clamped, or stale beyond 36 hours.
        </p>

        {state.status === "loading" ? (
          <p className="font-mono text-[12px] text-ink-faint" role="status" aria-live="polite">Loading Solana market configuration...</p>
        ) : state.status === "unavailable" ? (
          <p className="text-[13px] text-ink-muted" role="status" aria-live="polite">{state.message}</p>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {state.markets.kamino ? (
              <section className="space-y-3 rounded-card border border-line bg-surface p-4" data-testid="solana-kamino-card">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="font-display text-[15px] font-semibold">Kamino Lend V2 · Isolated Market</h3>
                  <span className="font-mono text-[11px] text-accent">Primary · Isolated</span>
                </div>
                <p className="text-[12px] leading-relaxed text-ink-muted">{solanaKaminoIsolationDisclosure()}</p>
                <dl className="space-y-1 font-mono text-[11px] text-ink-faint">
                  <div className="flex justify-between gap-2">
                    <dt>Program</dt><dd className="break-all text-right text-ink-muted">{SOLANA_BRIDGE.kaminoKlendProgram}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt>LendingMarket</dt><dd className="break-all text-right text-ink-muted">{state.markets.kamino.lendingMarket}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt>LTV / LT</dt>
                    <dd className="text-right text-ink-muted">
                      {formatBpsPercent(state.markets.kamino.borrowLtvBps)} / {formatBpsPercent(state.markets.kamino.liquidationThresholdBps)}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt>Status</dt>
                    <dd className="text-right text-ink-muted">
                      Lending {state.markets.kamino.lendingOpen ? "OPEN" : "CLOSED"} · Borrowing {state.markets.kamino.borrowingOpen ? "OPEN" : "CLOSED"}
                    </dd>
                  </div>
                </dl>
              </section>
            ) : null}

            {state.markets.jupiter ? (
              <section className="space-y-3 rounded-card border border-warn/40 bg-surface p-4" data-testid="solana-jupiter-card">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="font-display text-[15px] font-semibold">Jupiter Lend v2 · Isolated Vault</h3>
                  <span className="font-mono text-[11px] text-ink-faint">Secondary · Fluid Layer</span>
                </div>
                <p className="rounded-card border border-warn/40 bg-warn/10 p-2.5 text-[12px] leading-relaxed text-ink-muted">
                  {solanaJupiterFluidDisclosure()}
                </p>
                <dl className="space-y-1 font-mono text-[11px] text-ink-faint">
                  <div className="flex justify-between gap-2">
                    <dt>Vaults program</dt><dd className="break-all text-right text-ink-muted">{SOLANA_BRIDGE.jupiterVaultsProgram}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt>Vault</dt><dd className="break-all text-right text-ink-muted">{state.markets.jupiter.vaultAddress}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt>LTV / LT</dt>
                    <dd className="text-right text-ink-muted">
                      {formatBpsPercent(state.markets.jupiter.borrowLtvBps)} / {formatBpsPercent(state.markets.jupiter.liquidationThresholdBps)}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt>Status</dt>
                    <dd className="text-right text-ink-muted">
                      Lending {state.markets.jupiter.lendingOpen ? "OPEN" : "CLOSED"} · Borrowing {state.markets.jupiter.borrowingOpen ? "OPEN" : "CLOSED"}
                    </dd>
                  </div>
                </dl>
              </section>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
