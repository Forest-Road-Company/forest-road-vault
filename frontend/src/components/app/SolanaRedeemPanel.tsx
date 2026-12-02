"use client";

import {useEffect, useState} from "react";
import {
  SOLANA_BRIDGE,
  parseSolanaBindings,
  solanaApiErrorMessage,
  type SolanaBridgeBindings,
} from "@/lib/solanaBridge";
import {solanaRedeemBuildEnabled} from "@/lib/multichainFlags";
import {SolanaRateStateBanner, SolanaRedeemStatusTracker, SolanaWalletBar} from "./SolanaLiveStatus";
import {useReportBusy} from "./useReportBusy";

type SolanaRedeemApiBody =
  | {status: "unavailable"; message: string}
  | {status: "ready"; bindings: SolanaBridgeBindings};

type SolanaRedeemApiResult = SolanaRedeemApiBody & {key: string};

function parseRedeemApiResponse(json: unknown): SolanaRedeemApiBody {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return {status: "unavailable", message: "Solana redemption configuration returned an invalid response."};
  }
  const body = json as Record<string, unknown>;
  if (body.ok !== true) {
    return {status: "unavailable", message: solanaApiErrorMessage(json, "Solana redemption is not open on this site yet.")};
  }
  try {
    return {status: "ready", bindings: parseSolanaBindings(body.bindings)};
  } catch {
    return {status: "unavailable", message: "Solana redemption bindings failed validation."};
  }
}

/**
 * Solana sUSDfr redemption panel (top-level `susdfr-oft` LayerZero compose -> Ethereum `SolanaRedeemComposer`
 * -> Circle CCTP V2 Domain 0 to Domain 5 -> derived Solana USDC ATA). Strictly default OFF.
 */
export function SolanaRedeemPanel({active, onBusyChange}: {active: boolean; onBusyChange?: (busy: boolean) => void}) {
  const allowed = solanaRedeemBuildEnabled();
  const [activationNonce, setActivationNonce] = useState(0);
  const [prevActive, setPrevActive] = useState(active);
  if (prevActive !== active) {
    setPrevActive(active);
    if (active) setActivationNonce((n) => n + 1);
  }
  const requestKey = allowed && active ? `solana-redeem:active:${activationNonce}` : null;
  const [result, setResult] = useState<SolanaRedeemApiResult | null>(null);
  const [cctpMode, setCctpMode] = useState<"fast" | "standard">("fast");
  useReportBusy(false, onBusyChange);

  useEffect(() => {
    if (!requestKey) return;
    const controller = new AbortController();
    fetch("/api/solana/redeem", {cache: "no-store", signal: controller.signal})
      .then(async (res) => {
        const json: unknown = await res.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (!res.ok) {
          setResult({
            key: requestKey,
            status: "unavailable",
            message: solanaApiErrorMessage(json, "Solana redemption is not open on this site yet."),
          });
          return;
        }
        setResult({key: requestKey, ...parseRedeemApiResponse(json)});
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setResult({key: requestKey, status: "unavailable", message: "Solana redemption configuration could not be loaded."});
        }
      });
    return () => { controller.abort(); };
  }, [requestKey]);

  if (!allowed) return null;

  const isLoading = requestKey !== null && result?.key !== requestKey;
  const current = requestKey !== null && result?.key === requestKey ? result : null;

  return (
    <div className="mt-4 space-y-3 text-[13px] text-ink-muted" data-testid="solana-redeem-panel">
      <p>
        Solana sUSDfr redemptions invoke top-level LayerZero OFT compose (minimum 100 sUSDfr, zero EVM wallet required), enter Ethereum&apos;s FIFO redemption queue (each request waits out a 21-day minimum hold, cannot be cancelled, and then fills FIFO as Ethereum idle liquidity allows, which can take longer), and deliver canonical Solana USDC directly to your derived USDC ATA via Circle CCTP V2.
      </p>
      <p className="rounded-card border border-warn/40 bg-warn/10 p-2.5 text-[11.5px] text-ink-muted">
        Read-only configuration &amp; payout tracker: direct browser OFT compose submission is not enabled on this page yet. You can verify your wallet balances and track any Ethereum settlement payout below, even when new redemptions are paused.
      </p>
      <div className="flex flex-wrap gap-2" role="group" aria-label="CCTP return speed">
        <button
          type="button"
          aria-pressed={cctpMode === "fast"}
          onClick={() => setCctpMode("fast")}
          className={`min-h-8 rounded-pill border px-3 py-1.5 text-[11.5px] ${
            cctpMode === "fast" ? "border-accent bg-accent-faint text-accent" : "border-line text-ink-faint"
          }`}
        >
          CCTP Fast (after queue fill: ~15s, up to 0.1% fee)
        </button>
        <button
          type="button"
          aria-pressed={cctpMode === "standard"}
          onClick={() => setCctpMode("standard")}
          className={`min-h-8 rounded-pill border px-3 py-1.5 text-[11.5px] ${
            cctpMode === "standard" ? "border-accent bg-accent-faint text-accent" : "border-line text-ink-faint"
          }`}
        >
          CCTP Standard (after queue fill: ~15-20m, 0 bps fee)
        </button>
      </div>
      <p className="rounded-card border border-line bg-surface p-2.5 text-[11.5px] text-ink-faint">
        Escape guarantee: held requests are permissionlessly returnable back to your Solana wallet via returnHeldSharesToSolana after 24 hours (immediately for invalid terms), and CCTP relayers create your USDC ATA idempotently if closed.
      </p>
      {isLoading ? (
        <p className="font-mono text-[11px] text-ink-faint" role="status" aria-live="polite">Loading Solana redemption configuration...</p>
      ) : current?.status === "unavailable" ? (
        <p className="rounded-card border border-line bg-surface p-3 text-[12px] text-ink-faint" role="status" aria-live="polite">{current.message}</p>
      ) : current?.status === "ready" ? (
        <>
          <SolanaRateStateBanner
            rateStatePda={current.bindings.rateStatePda}
            rateReceiverProgram={current.bindings.rateReceiverProgram}
            active={active}
          />
          <dl className="space-y-1.5 rounded-card border border-line bg-surface p-3 font-mono text-[11px] text-ink-faint">
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">Solana OFT program</dt><dd className="min-w-0 break-all text-right text-ink-muted">{current.bindings.oftProgram}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">Ethereum redeem composer</dt><dd className="min-w-0 break-all text-right text-ink-muted">{current.bindings.ethereumRedeemComposer}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">Return rail</dt>
              <dd className="min-w-0 break-all text-right text-ink-muted">
                Circle CCTP V2 (Domain 0 to {SOLANA_BRIDGE.solanaCctpDomain}, threshold {cctpMode === "fast" ? SOLANA_BRIDGE.cctpFastFinality : SOLANA_BRIDGE.cctpStandardFinality})
              </dd>
            </div>
          </dl>
        </>
      ) : null}

      <SolanaWalletBar susdfrMint={current?.status === "ready" ? current.bindings.susdfrMint : undefined} active={active} />
      <SolanaRedeemStatusTracker active={active} />
    </div>
  );
}
