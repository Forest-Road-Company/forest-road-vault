"use client";

import {useEffect, useState} from "react";
import {
  SOLANA_BRIDGE,
  parseSolanaBindings,
  solanaApiErrorMessage,
  type SolanaBridgeBindings,
} from "@/lib/solanaBridge";
import {solanaBuyBuildEnabled, solanaPrimaryMintBuildEnabled} from "@/lib/multichainFlags";
import {SolanaRateStateBanner, SolanaWalletBar} from "./SolanaLiveStatus";
import {useReportBusy} from "./useReportBusy";

type SolanaBuyApiBody =
  | {status: "unavailable"; message: string}
  | {status: "ready"; bindings: SolanaBridgeBindings; secondaryBuyEnabled: boolean; primaryMintEnabled: boolean};

type SolanaBuyApiResult = SolanaBuyApiBody & {key: string};

function parseBuyApiResponse(json: unknown, mode: "buy" | "mint"): SolanaBuyApiBody {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return {status: "unavailable", message: "Solana purchase configuration returned an invalid response."};
  }
  const body = json as Record<string, unknown>;
  if (body.ok !== true) {
    return {status: "unavailable", message: solanaApiErrorMessage(json, "Solana purchases are not open on this site yet.")};
  }
  if (typeof body.primaryMintEnabled !== "boolean" || typeof body.secondaryBuyEnabled !== "boolean") {
    return {status: "unavailable", message: "Solana purchase configuration is incomplete."};
  }
  const secondaryBuyEnabled = body.secondaryBuyEnabled;
  let bindings: SolanaBridgeBindings;
  try {
    bindings = parseSolanaBindings(body.bindings);
  } catch {
    return {status: "unavailable", message: "Solana purchase bindings failed validation."};
  }
  if (mode === "mint" && !body.primaryMintEnabled) {
    return {status: "unavailable", message: "Solana 1:1 primary deposit is not enabled."};
  }
  if (mode === "buy" && !secondaryBuyEnabled) {
    return {status: "unavailable", message: "Solana secondary purchases are not enabled."};
  }
  return {status: "ready", bindings, secondaryBuyEnabled, primaryMintEnabled: body.primaryMintEnabled};
}

/**
 * Solana sUSDfr secondary swap (Meteora DLMM / Jupiter) and institutional 1:1 CCTP V2 primary deposit
 * (`SolanaCctpDepositComposer`, MIN_DEPOSIT_USDC = 1,000 USDC, zero EVM wallet required).
 * Strictly gated behind default-OFF `NEXT_PUBLIC_SOLANA_BUY` / `NEXT_PUBLIC_SOLANA_PRIMARY_MINT`.
 */
export function SolanaBuyPanel({
  active,
  mode = "buy",
  onBusyChange,
}: {
  active: boolean;
  mode?: "buy" | "mint";
  onBusyChange?: (busy: boolean) => void;
}) {
  const allowed = mode === "mint" ? solanaPrimaryMintBuildEnabled() : solanaBuyBuildEnabled();
  const [activationNonce, setActivationNonce] = useState(0);
  const [prevActive, setPrevActive] = useState(active);
  if (prevActive !== active) {
    setPrevActive(active);
    if (active) setActivationNonce((n) => n + 1);
  }
  const requestKey = allowed && active ? `solana-${mode}:active:${activationNonce}` : null;
  const [result, setResult] = useState<SolanaBuyApiResult | null>(null);
  useReportBusy(false, onBusyChange);

  useEffect(() => {
    if (!requestKey) return;
    const controller = new AbortController();
    fetch("/api/solana/buy", {cache: "no-store", signal: controller.signal})
      .then(async (res) => {
        const json: unknown = await res.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (!res.ok) {
          setResult({
            key: requestKey,
            status: "unavailable",
            message: solanaApiErrorMessage(json, "Solana purchases are not open on this site yet."),
          });
          return;
        }
        setResult({key: requestKey, ...parseBuyApiResponse(json, mode)});
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setResult({key: requestKey, status: "unavailable", message: "Solana purchase configuration could not be loaded."});
        }
      });
    return () => { controller.abort(); };
  }, [requestKey, mode]);

  if (!allowed) return null;

  const isLoading = requestKey !== null && result?.key !== requestKey;
  const current = requestKey !== null && result?.key === requestKey ? result : null;

  return (
    <div className="mt-4 space-y-3 text-[13px] text-ink-muted" data-testid={`solana-${mode}-panel`}>
      <p>
        {mode === "mint"
          ? "Solana 1:1 primary subscription bridges native Solana USDC (6 decimals, minimum 1,000 USDC) to Ethereum via Circle CCTP V2 (Domain 5 to Domain 0) with zero EVM wallet required and returns Classic SPL sUSDfr via LayerZero OFT."
          : "Solana sUSDfr secondary liquidity routes through the Meteora DLMM sUSDfr/USDC pool (1 bps bins, 0.04% fee, Jupiter-routed) or Circle CCTP V2 cross-chain execution for larger tickets (minimum 1,000 USDC)."}
      </p>
      <p className="rounded-card border border-warn/40 bg-warn/10 p-2.5 text-[11.5px] text-ink-muted">
        Read-only verification &amp; balance panel: direct browser transaction submission for Solana {mode === "mint" ? "1:1 CCTP deposits" : "Meteora swaps"} is not enabled on this page yet. Verify canonical addresses, live RateState, and your derived USDC ATA below.
      </p>
      <p className="rounded-card border border-line bg-surface p-2.5 text-[11.5px] text-ink-faint">
        Escape guarantee: any expired, paused, or unexecutable CCTP V2 deposit is permissionlessly refundable back to your derived Solana USDC ATA via Circle CCTP Standard (0 bps protocol fee).
      </p>
      {isLoading ? (
        <p className="font-mono text-[11px] text-ink-faint" role="status" aria-live="polite">Loading Solana configuration...</p>
      ) : current?.status === "unavailable" ? (
        <p className="rounded-card border border-line bg-surface p-3 text-[12px] text-ink-faint" role="status" aria-live="polite">{current.message}</p>
      ) : current?.status === "ready" ? (
        <>
          <SolanaRateStateBanner
            rateStatePda={current.bindings.rateStatePda}
            rateReceiverProgram={current.bindings.rateReceiverProgram}
            active={active}
          />
          <SolanaWalletBar susdfrMint={current.bindings.susdfrMint} active={active} />
          <dl className="space-y-1.5 rounded-card border border-line bg-surface p-3 font-mono text-[11px] text-ink-faint">
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">Network</dt><dd className="min-w-0 break-all text-right text-ink-muted">Solana Mainnet (EID {SOLANA_BRIDGE.solanaEid})</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">USDC mint</dt><dd className="min-w-0 break-all text-right text-ink-muted">{SOLANA_BRIDGE.solanaUsdcMint}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">sUSDfr mint (6 dec)</dt><dd className="min-w-0 break-all text-right text-ink-muted">{current.bindings.susdfrMint}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">{mode === "mint" ? "Ethereum Deposit Composer" : "Meteora DLMM Pool"}</dt>
              <dd className="min-w-0 break-all text-right text-ink-muted">
                {mode === "mint"
                  ? current.bindings.ethereumDepositComposer
                  : current.bindings.meteoraPool ?? "Not yet deployed"}
              </dd>
            </div>
            {mode === "mint" ? (
              <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
                <dt className="shrink-0">Primary policy hash</dt>
                <dd className="min-w-0 break-all text-right text-ink-muted">{current.bindings.primaryPolicyHash}</dd>
              </div>
            ) : null}
          </dl>
        </>
      ) : null}
    </div>
  );
}
