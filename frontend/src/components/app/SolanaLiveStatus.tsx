"use client";

import {useCallback, useEffect, useRef, useState} from "react";
import {formatUnits} from "viem";
import {
  SOLANA_BRIDGE,
  decodeSolanaRateState,
  evaluateSolanaRateHealth,
  solanaApiErrorMessage,
  type SolanaRateHealth,
} from "@/lib/solanaBridge";
import {SolanaWalletProvider, useSolanaWallet} from "./SolanaWalletProvider";

async function solanaRpcCall(method: string, params: unknown[], signal?: AbortSignal): Promise<unknown> {
  const res = await fetch("/api/solana/rpc", {
    method: "POST",
    headers: {"content-type": "application/json"},
    cache: "no-store",
    body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params}),
    signal,
  });
  const json = (await res.json().catch(() => null)) as {result?: unknown; error?: {message?: string}} | null;
  if (!res.ok || !json || json.error || !("result" in json)) {
    throw new Error(json?.error?.message || "Solana RPC read unavailable.");
  }
  return json.result;
}

function decodeBase64Bytes(b64: string): Uint8Array {
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

export type SolanaRateBannerState = SolanaRateHealth | {status: "unavailable"};

/** Live on-chain Solana `RateState` PDA health widget backed by `/api/solana/rpc` (`CRV-WEB-16`). */
export function SolanaRateStateBanner({
  rateStatePda,
  rateReceiverProgram,
  active,
  onHealthChange,
}: {
  rateStatePda: string;
  rateReceiverProgram: string;
  active: boolean;
  onHealthChange?: (health: SolanaRateBannerState | null) => void;
}) {
  const [health, setHealth] = useState<SolanaRateHealth | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const onHealthRef = useRef(onHealthChange);
  const seqRef = useRef(0);
  const activeReqRef = useRef<AbortController | null>(null);
  useEffect(() => { onHealthRef.current = onHealthChange; }, [onHealthChange]);

  const scopeKey = active ? `${rateReceiverProgram}:${rateStatePda}` : "";
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey);
    setHealth(null);
    setUnavailable(false);
  }

  useEffect(() => {
    if (!active || !rateStatePda || !rateReceiverProgram) {
      onHealthRef.current?.(null);
      return;
    }
    const effectController = new AbortController();
    const load = async () => {
      if (typeof document !== "undefined" && document.hidden) return;
      const seq = ++seqRef.current;
      activeReqRef.current?.abort();
      const reqController = new AbortController();
      activeReqRef.current = reqController;
      const onEffectAbort = () => reqController.abort();
      effectController.signal.addEventListener("abort", onEffectAbort, {once: true});
      try {
        const res = (await solanaRpcCall("getAccountInfo", [rateStatePda], reqController.signal)) as {
          value?: {owner?: unknown; executable?: unknown; data?: unknown} | null;
        } | null;
        if (reqController.signal.aborted || seq !== seqRef.current) return;
        if (!res || typeof res !== "object" || !("value" in res)) {
          throw new Error("Malformed Solana getAccountInfo response.");
        }
        const accountValue = res.value;
        if (accountValue === null) {
          const next: SolanaRateHealth = {status: "uninitialised"};
          setHealth(next);
          setUnavailable(false);
          onHealthRef.current?.(next);
          return;
        }
        // CRV-WEB-16: Verify RateState account owner matches pinned rateReceiverProgram and executable === false before decoding.
        if (!accountValue || typeof accountValue !== "object" || accountValue.owner !== rateReceiverProgram || accountValue.executable !== false) {
          throw new Error("Solana RateState account owner or executable flag failed verification.");
        }
        const tuple = accountValue.data;
        if (!Array.isArray(tuple) || tuple.length < 2 || typeof tuple[0] !== "string" || tuple[1] !== "base64") {
          throw new Error("Malformed Solana RateState account encoding.");
        }
        const b64 = tuple[0];
        if (b64.length === 0) {
          const next: SolanaRateHealth = {status: "uninitialised"};
          setHealth(next);
          setUnavailable(false);
          onHealthRef.current?.(next);
          return;
        }
        const decoded = decodeSolanaRateState(decodeBase64Bytes(b64));
        const evaluated = evaluateSolanaRateHealth(decoded, BigInt(Math.floor(Date.now() / 1000)));
        setHealth(evaluated);
        setUnavailable(false);
        onHealthRef.current?.(evaluated);
      } catch {
        if (!reqController.signal.aborted && seq === seqRef.current) {
          setUnavailable(true);
          onHealthRef.current?.({status: "unavailable"});
        }
      } finally {
        effectController.signal.removeEventListener("abort", onEffectAbort);
      }
    };
    const onVis = () => {
      if (!document.hidden) void load();
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
    void load();
    const timer = window.setInterval(() => void load(), 30_000);
    return () => {
      seqRef.current += 1;
      effectController.abort();
      activeReqRef.current?.abort();
      window.clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis);
      onHealthRef.current?.(null);
    };
  }, [rateStatePda, rateReceiverProgram, active]);

  if (unavailable) {
    return (
      <p className="rounded-card border border-line bg-surface p-2.5 text-[11.5px] text-ink-faint" data-testid="solana-rate-status">
        Live Solana RateState PDA readout is currently unavailable.
      </p>
    );
  }
  if (!health) {
    return (
      <p className="rounded-card border border-line bg-surface p-2.5 font-mono text-[11px] text-ink-faint" data-testid="solana-rate-status">
        Reading live Solana RateState PDA...
      </p>
    );
  }

  if (health.status === "live") {
    const rateStr = Number(formatUnits(health.price, 18)).toFixed(6);
    return (
      <p className="rounded-card border border-line bg-surface p-2.5 font-mono text-[11.5px] text-ink-muted" data-testid="solana-rate-status">
        Live Solana RateState: <span className="text-ink">${rateStr} / sUSDfr</span> (active, verified from Ethereum EID {SOLANA_BRIDGE.ethereumEid}).
      </p>
    );
  }

  const label =
    health.status === "guardian-frozen"
      ? "Solana RateState is guardian-frozen; new lending/borrowing fails closed."
      : health.status === "large-move-pending"
        ? "Solana RateState has a pending large-move confirmation freeze; new entries fail closed."
        : health.status === "source-frozen"
          ? "Solana RateState is source-frozen from Ethereum; new entries fail closed."
          : health.status === "clamped"
            ? "Solana RateState growth clamp is active; new entries stand down until cleared."
            : health.status === "stale"
              ? `Solana RateState is stale (${Math.floor(Number(health.stalenessSec) / 3600)}h old); new entries fail closed.`
              : "Solana RateState PDA has not received its first live rate push yet.";

  return (
    <p role="alert" className="rounded-card border border-warn/40 bg-warn/10 p-2.5 text-[11.5px] text-warn" data-testid="solana-rate-status">
      {label}
    </p>
  );
}

/** Lazy-mounted multi-wallet Solana connect bar + live SPL USDC & sUSDfr balance readout via `/api/solana/rpc`. */
export function SolanaWalletBar({susdfrMint, active}: {susdfrMint?: string; active: boolean}) {
  return (
    <SolanaWalletProvider>
      <SolanaWalletBarInner susdfrMint={susdfrMint} active={active} />
    </SolanaWalletProvider>
  );
}

function SolanaWalletBarInner({susdfrMint, active}: {susdfrMint?: string; active: boolean}) {
  const wallet = useSolanaWallet();
  const [balances, setBalances] = useState<{owner: string; usdc: string | null; susdfr: string | null; failed: boolean} | null>(null);
  const [prevConnected, setPrevConnected] = useState(wallet.connected);
  if (prevConnected !== wallet.connected) {
    setPrevConnected(wallet.connected);
    if (!wallet.connected) setBalances(null);
  }
  const [retryNonce, setRetryNonce] = useState(0);
  const seqRef = useRef(0);
  const activeReqRef = useRef<AbortController | null>(null);
  const usdcBal = wallet.connected && wallet.walletPubkey && balances?.owner === wallet.walletPubkey ? balances.usdc : null;
  const susdfrBal = wallet.connected && wallet.walletPubkey && balances?.owner === wallet.walletPubkey ? balances.susdfr : null;
  const balanceFailed = wallet.connected && wallet.walletPubkey && balances?.owner === wallet.walletPubkey ? balances.failed : false;

  useEffect(() => {
    if (!active || !wallet.connected || !wallet.walletPubkey) return;
    const effectController = new AbortController();
    const owner = wallet.walletPubkey;
    const loadBalances = async () => {
      if (typeof document !== "undefined" && document.hidden) return;
      const seq = ++seqRef.current;
      activeReqRef.current?.abort();
      const reqController = new AbortController();
      activeReqRef.current = reqController;
      const onEffectAbort = () => reqController.abort();
      effectController.signal.addEventListener("abort", onEffectAbort, {once: true});
      try {
        const calls: Promise<unknown>[] = [
          solanaRpcCall("getTokenAccountBalance", [owner, SOLANA_BRIDGE.solanaUsdcMint], reqController.signal),
          ...(susdfrMint
            ? [solanaRpcCall("getTokenAccountBalance", [owner, susdfrMint], reqController.signal)]
            : []),
        ];
        const results = await Promise.allSettled(calls);
        if (reqController.signal.aborted || seq !== seqRef.current) return;
        let nextUsdc: string | null = null;
        let nextSusdfr: string | null = null;
        let anyFailed = false;
        const uRes = results[0];
        if (uRes && uRes.status === "fulfilled") {
          const ui = (uRes.value as {value?: {uiAmountString?: unknown}} | null)?.value?.uiAmountString;
          if (typeof ui === "string" && ui.trim().length > 0) {
            nextUsdc = ui;
          } else {
            anyFailed = true;
          }
        } else {
          anyFailed = true;
        }
        if (susdfrMint) {
          const sRes = results[1];
          if (sRes && sRes.status === "fulfilled") {
            const ui = (sRes.value as {value?: {uiAmountString?: unknown}} | null)?.value?.uiAmountString;
            if (typeof ui === "string" && ui.trim().length > 0) {
              nextSusdfr = ui;
            } else {
              anyFailed = true;
            }
          } else {
            anyFailed = true;
          }
        }
        setBalances({owner, usdc: nextUsdc, susdfr: nextSusdfr, failed: anyFailed});
      } catch {
        if (!reqController.signal.aborted && seq === seqRef.current) {
          setBalances({owner, usdc: null, susdfr: null, failed: true});
        }
      } finally {
        effectController.signal.removeEventListener("abort", onEffectAbort);
      }
    };
    const onVis = () => {
      if (!document.hidden) void loadBalances();
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
    void loadBalances();
    const timer = window.setInterval(() => void loadBalances(), 30_000);
    return () => {
      seqRef.current += 1;
      effectController.abort();
      activeReqRef.current?.abort();
      window.clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis);
    };
  }, [active, wallet.connected, wallet.walletPubkey, susdfrMint, retryNonce]);

  return (
    <div className="space-y-2 rounded-card border border-line bg-surface p-3 text-[12px]" data-testid="solana-wallet-bar">
      {!wallet.connected ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-ink">Solana wallet (read &amp; ATA verification)</span>
            {wallet.availableWallets.length === 0 ? (
              <button
                type="button"
                disabled={wallet.connecting}
                onClick={() => void wallet.connect()}
                className="op-action px-3 py-1.5 text-[11.5px]"
              >
                {wallet.connecting ? "Connecting..." : "Connect Solana wallet"}
              </button>
            ) : null}
          </div>
          {wallet.availableWallets.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {wallet.availableWallets.map((name) => (
                <button
                  key={name}
                  type="button"
                  disabled={wallet.connecting}
                  onClick={() => void wallet.connect(name)}
                  className="op-action px-3 py-1.5 text-[11.5px]"
                >
                  {wallet.connecting ? "Connecting..." : `Connect ${name}`}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="space-y-1.5 font-mono text-[11px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-ink">
              {wallet.providerName}: {wallet.walletPubkey!.slice(0, 6)}...{wallet.walletPubkey!.slice(-6)}
            </span>
            <button type="button" onClick={() => void wallet.disconnect()} className="u-link text-[11px] text-ink-faint">
              Disconnect
            </button>
          </div>
          {wallet.usdcAta ? (
            <p className="break-all text-ink-faint">Derived USDC ATA: <span className="text-ink-muted">{wallet.usdcAta}</span></p>
          ) : null}
          <div className="flex flex-wrap items-center gap-4 text-ink-muted">
            <span>USDC: {usdcBal ?? "—"}</span>
            {susdfrMint ? <span>sUSDfr: {susdfrBal ?? "—"}</span> : null}
            {balanceFailed ? (
              <button type="button" onClick={() => setRetryNonce((n) => n + 1)} className="u-link text-[11px] text-warn">
                Balance unavailable · Retry
              </button>
            ) : null}
          </div>
        </div>
      )}
      {wallet.error ? <p role="alert" className="text-[11.5px] text-danger">{wallet.error}</p> : null}
    </div>
  );
}

type SolanaRedeemStatusMessage = {
  status: "complete" | "pending" | "expired";
  eventNonce: string;
  mintRecipient: string;
  amountUsdc6: string;
  finalityThresholdExecuted: number;
  expirationBlock: string;
  solanaDelivered?: boolean;
};

type SolanaTrackerState =
  | {phase: "idle"}
  | {phase: "loading"}
  | {phase: "error"; message: string}
  | {
    phase: "loaded";
    status: "complete" | "pending" | "expired";
    truncated: boolean;
    pendingUnindexed: boolean;
    rpcVerified: boolean;
    messages: SolanaRedeemStatusMessage[];
  };

/**
 * Interactive Solana CCTP V2 redemption tracker backed by `GET /api/solana/redeem/status?txHash=...`.
 * Stays usable even while `SOLANA_REDEEM_ENABLED=false` (W-D4(1)) so in-flight payouts are always trackable.
 */
export function SolanaRedeemStatusTracker({active}: {active: boolean}) {
  const [txInput, setTxInput] = useState("");
  const [trackedHash, setTrackedHash] = useState<string | null>(null);
  const [pollNonce, setPollNonce] = useState(0);
  const [inputError, setInputError] = useState<string | null>(null);
  const [state, setState] = useState<SolanaTrackerState>({phase: "idle"});
  const pollSeqRef = useRef(0);
  const activePollAbortRef = useRef<AbortController | null>(null);

  const pollStatus = useCallback(async (txHash: string, effectSignal?: AbortSignal) => {
    const seq = ++pollSeqRef.current;
    activePollAbortRef.current?.abort();
    const reqController = new AbortController();
    activePollAbortRef.current = reqController;
    const onEffectAbort = () => reqController.abort();
    effectSignal?.addEventListener("abort", onEffectAbort, {once: true});
    try {
      const res = await fetch(`/api/solana/redeem/status?txHash=${encodeURIComponent(txHash)}`, {
        cache: "no-store",
        signal: reqController.signal,
      });
      const json: unknown = await res.json().catch(() => null);
      if (reqController.signal.aborted || seq !== pollSeqRef.current) return;
      if (!res.ok || !json || typeof json !== "object" || (json as {ok?: unknown}).ok !== true) {
        setState({phase: "error", message: solanaApiErrorMessage(json, "Could not read Solana redemption status.")});
        return;
      }
      const b = json as {
        status?: unknown;
        truncated?: boolean;
        pendingUnindexed?: boolean;
        rpcVerified?: boolean;
        messages?: unknown;
      };
      if (
        !Array.isArray(b.messages) ||
        (b.status !== "complete" && b.status !== "pending" && b.status !== "expired")
      ) {
        setState({phase: "error", message: "Received malformed Solana redemption status response."});
        return;
      }
      const rawMessages = b.messages;
      const validMessages: SolanaRedeemStatusMessage[] = [];
      for (const item of rawMessages) {
        if (!item || typeof item !== "object") {
          setState({phase: "error", message: "Received malformed Solana redemption status message."});
          return;
        }
        const m = item as Record<string, unknown>;
        if (
          typeof m.eventNonce !== "string" ||
          typeof m.mintRecipient !== "string" ||
          typeof m.amountUsdc6 !== "string" ||
          !/^\d+$/.test(m.amountUsdc6) ||
          (m.status !== "complete" && m.status !== "pending" && m.status !== "expired")
        ) {
          setState({phase: "error", message: "Received malformed Solana redemption status message."});
          return;
        }
        validMessages.push(m as unknown as SolanaRedeemStatusMessage);
      }
      setState({
        phase: "loaded",
        status: b.status,
        truncated: b.truncated === true,
        pendingUnindexed: b.pendingUnindexed === true,
        rpcVerified: b.rpcVerified === true,
        messages: validMessages,
      });
    } catch {
      if (!reqController.signal.aborted && seq === pollSeqRef.current) {
        setState({phase: "error", message: "Could not read Solana redemption status."});
      }
    } finally {
      effectSignal?.removeEventListener("abort", onEffectAbort);
    }
  }, []);

  const allDelivered =
    state.phase === "loaded" &&
    state.messages.length > 0 &&
    !state.truncated &&
    !state.pendingUnindexed &&
    state.messages.every((m) => m.solanaDelivered === true);

  useEffect(() => {
    if (!active || !trackedHash || allDelivered) return;
    const controller = new AbortController();
    const init = window.setTimeout(() => {
      void pollStatus(trackedHash, controller.signal);
    }, 0);
    const onVis = () => {
      if (!document.hidden) void pollStatus(trackedHash, controller.signal);
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void pollStatus(trackedHash, controller.signal);
    }, 10_000);
    return () => {
      window.clearTimeout(init);
      controller.abort();
      activePollAbortRef.current?.abort();
      window.clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis);
    };
  }, [active, trackedHash, allDelivered, pollNonce, pollStatus]);

  const startTrack = () => {
    setInputError(null);
    const clean = txInput.trim();
    if (!/^0x[0-9a-fA-F]{64}$/.test(clean) || /^0x0{64}$/.test(clean)) {
      setInputError("Enter a valid non-zero Ethereum settlement transaction hash (0x...).");
      return;
    }
    setTrackedHash(clean);
    setPollNonce((n) => n + 1);
    setState({phase: "loading"});
  };

  return (
    <section className="space-y-2 rounded-card border border-line bg-surface p-3 text-[12px]" data-testid="solana-redeem-tracker">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-semibold text-ink">Track Solana CCTP V2 Payout Status</h4>
        <span className="font-mono text-[10.5px] text-ink-faint">Available even when paused</span>
      </div>
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          startTrack();
        }}
      >
        <input
          aria-label="Ethereum settlement transaction hash for Solana redemption"
          value={txInput}
          onChange={(e) => setTxInput(e.target.value)}
          placeholder="0x... Ethereum settlement tx hash"
          className="op-field min-w-0 flex-1 px-2.5 py-1.5 font-mono text-[11.5px]"
        />
        <button type="submit" className="op-action px-3 py-1.5 text-[11.5px]">
          Track payout
        </button>
      </form>
      {inputError ? <p role="alert" className="text-[11.5px] text-danger">{inputError}</p> : null}
      {state.phase === "loading" ? (
        <p className="font-mono text-[11px] text-ink-faint">Checking Circle Iris &amp; Solana used_nonce PDAs...</p>
      ) : state.phase === "error" ? (
        <p role="alert" className="text-[11.5px] text-warn">{state.message}</p>
      ) : state.phase === "loaded" ? (
        <div className="space-y-2">
          <p className="text-[11.5px] text-ink-muted">
            Attestation status: <span className="font-semibold text-ink">{state.status}</span>
            {state.truncated ? " (showing first 128 chunks)" : ""}
            {state.pendingUnindexed ? " · additional chunk(s) awaiting Circle Iris indexing" : ""}
            {!state.rpcVerified ? " · Solana on-chain delivery unverified (RPC unavailable)" : ""}
          </p>
          {state.messages.length === 0 ? (
            <p className="text-[11.5px] text-ink-faint">No Solana CCTP burn chunks attested yet for this Ethereum transaction.</p>
          ) : (
            <ul className="space-y-1.5">
              {state.messages.map((m, idx) => (
                <li key={`${m.eventNonce}-${idx}`} className="rounded-lg border border-line bg-raised p-2 font-mono text-[11px]">
                  <div className="flex flex-wrap justify-between gap-2">
                    <span className="text-ink">{formatUnits(BigInt(m.amountUsdc6), 6)} USDC</span>
                    <span className={m.solanaDelivered ? "text-ok" : m.status === "expired" ? "text-warn" : "text-ink-muted"}>
                      {m.solanaDelivered
                        ? "Delivered on Solana"
                        : m.status === "complete"
                          ? "Attested (awaiting Solana relay)"
                          : m.status === "expired"
                            ? "Fast attestation expired (awaiting Standard)"
                            : "Pending Circle attestation"}
                    </span>
                  </div>
                  <p className="mt-0.5 break-all text-[10.5px] text-ink-faint">Recipient ATA: {m.mintRecipient}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}
