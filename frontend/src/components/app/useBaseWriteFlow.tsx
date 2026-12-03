"use client";

/**
 * Base mainnet (chain 8453) wallet write flow mirroring `useBscWriteFlow`:
 * preflight -> wallet identity/chain check -> eth_call simulation -> final guard -> single eth_sendTransaction -> receipt wait.
 */
import {useCallback, useEffect, useRef, useState} from "react";
import type {Address, Hex} from "viem";
import {BASE_BRIDGE} from "@/lib/baseBridge";
import {BASE_MAX_DRIFT_BLOCKS} from "@/lib/baseMorphoMarket";
import {
  BASE_CHAIN_ID,
  assertBaseWallet,
  baseErrorMessage,
  baseReadRpc,
  sendBaseCall,
  simulateBaseCall,
  waitBaseReceipt,
  type BaseCall,
  type BaseProvider,
} from "@/lib/baseWallet";
import {probeRpcAlignment} from "@/lib/rpcAlignment";

export type BaseWriteStatus =
  | {phase: "idle"}
  | {phase: "simulating"; label?: string}
  | {phase: "signing"; label?: string}
  | {phase: "pending"; hash: Hex; unresolved?: boolean; label?: string}
  | {phase: "success"; hash: Hex; label?: string}
  | {phase: "error"; message: string; hash?: Hex}
  | {phase: "unknown"; hash: Hex};

export type BaseRunParams = {
  call: BaseCall;
  account: Address;
  provider: BaseProvider;
  label?: string;
  requireEoa?: boolean;
  skipAlignmentCheck?: boolean;
  preflight?: () => Promise<void>;
  checkResult?: (data: Hex) => void;
  assertBeforeWallet?: () => void;
  onSubmitted?: (hash: Hex) => void;
  onSuccess?: (hash: Hex) => void;
  onReverted?: (hash: Hex) => void;
  describeError?: (error: unknown) => string;
};

export function useBaseWriteFlow(owner?: Address) {
  const [status, setStatus] = useState<BaseWriteStatus>({phase: "idle"});
  const generation = useRef(0);
  const busyRef = useRef(false);
  const unmountedRef = useRef(false);
  const lastOwner = useRef<Address | undefined>(owner);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      generation.current += 1;
      busyRef.current = false;
    };
  }, []);

  // Invalidate any stale in-flight flow state when the connected wallet account changes.
  useEffect(() => {
    if (lastOwner.current?.toLowerCase() !== owner?.toLowerCase()) {
      lastOwner.current = owner;
      generation.current += 1;
      busyRef.current = false;
      setStatus({phase: "idle"});
    }
  }, [owner]);

  const run = useCallback(async (p: BaseRunParams): Promise<Hex | null> => {
    if (busyRef.current || unmountedRef.current) return null;
    busyRef.current = true;
    const mine = ++generation.current;
    const isCurrent = () => generation.current === mine && !unmountedRef.current;
    const set = (next: BaseWriteStatus) => {
      if (isCurrent()) setStatus(next);
    };
    let submitted: Hex | undefined;
    try {
      set({phase: "simulating", label: p.label});
      await p.preflight?.();
      if (!isCurrent()) return null;
      await assertBaseWallet(p.provider, p.account, {requireEoa: p.requireEoa});
      if (!p.skipAlignmentCheck) {
        const alignment = await probeRpcAlignment(baseReadRpc, p.provider.request.bind(p.provider), {
          expectedChainId: BASE_CHAIN_ID,
          requireExactTip: false,
          maxDriftBlocks: BASE_MAX_DRIFT_BLOCKS,
        });
        if (!alignment.aligned) {
          if (alignment.reason === "wallet-chain") {
            throw new Error("Switch your wallet to Base (8453) first.");
          }
          if (alignment.reason === "state") {
            throw new Error("Your wallet's Base RPC disagrees with canonical Base state. Check your wallet RPC settings.");
          }
          throw new Error(alignment.message);
        }
      }
      const data = await simulateBaseCall(p.account, p.call);
      p.checkResult?.(data);
      if (!isCurrent()) return null;
      set({phase: "signing", label: p.label});
      submitted = await sendBaseCall(
        p.provider,
        p.account,
        p.call,
        () => {
          if (!isCurrent()) throw new Error("Connected wallet changed before signing.");
          p.assertBeforeWallet?.();
        },
        {requireEoa: p.requireEoa},
      );
      if (isCurrent()) p.onSubmitted?.(submitted);
      set({phase: "pending", hash: submitted, label: p.label});
      const outcome = await waitBaseReceipt(p.provider, submitted);
      if (outcome !== "success") {
        set({phase: "error", message: "The transaction reverted on Base.", hash: submitted});
        if (isCurrent()) p.onReverted?.(submitted);
        return null;
      }
      set({phase: "success", hash: submitted, label: p.label});
      if (isCurrent()) {
        p.onSuccess?.(submitted);
        return submitted;
      }
      return null;
    } catch (error) {
      if (submitted) {
        set({phase: "pending", hash: submitted, unresolved: true, label: p.label});
      } else {
        set({phase: "error", message: (p.describeError ?? baseErrorMessage)(error)});
      }
      return null;
    } finally {
      if (generation.current === mine) busyRef.current = false;
    }
  }, []);

  const reset = useCallback(() => {
    setStatus((current) =>
      current.phase === "simulating" || current.phase === "signing" || current.phase === "pending"
        ? current
        : {phase: "idle"},
    );
  }, []);

  const stopWaiting = useCallback(() => {
    setStatus((current) =>
      current.phase === "pending" && current.unresolved ? {phase: "unknown", hash: current.hash} : current,
    );
  }, []);

  const busy = status.phase === "simulating" || status.phase === "signing" || status.phase === "pending";
  return {status, run, reset, stopWaiting, busy};
}

export function BaseStatusLine({
  status,
  explorer = BASE_BRIDGE.baseExplorer,
  onStopWaiting,
}: {
  status: BaseWriteStatus;
  explorer?: string;
  onStopWaiting?: () => void;
}) {
  if (status.phase === "idle") return null;
  const link = (hash: Hex) => (
    <a className="u-link text-accent" href={`${explorer}/tx/${hash}`} target="_blank" rel="noreferrer">
      view on BaseScan
    </a>
  );
  const tone = status.phase === "success" ? "text-ok" : status.phase === "error" ? "text-danger" : "text-ink-muted";
  const prefix = "label" in status && status.label ? `${status.label}: ` : "";
  return (
    <p role="status" aria-live="polite" className={`mt-3 text-[12.5px] leading-relaxed ${tone} [overflow-wrap:anywhere]`}>
      {status.phase === "simulating" ? (
        `${prefix}Simulating against live Base state...`
      ) : status.phase === "signing" ? (
        `${prefix}Confirm in your wallet...`
      ) : status.phase === "pending" ? (
        <>
          {status.unresolved
            ? `${prefix}Submitted. Its receipt has not been seen yet; check your wallet before trying again. `
            : `${prefix}Transaction pending on Base... `}
          {link(status.hash)}
          {status.unresolved && onStopWaiting ? (
            <>
              {" "}
              <button type="button" className="u-link text-accent" onClick={onStopWaiting}>
                Stop waiting (it may still confirm)
              </button>
            </>
          ) : null}
        </>
      ) : status.phase === "unknown" ? (
        <>
          Stopped waiting. This transaction may still confirm; check your wallet before sending again.{" "}
          {link(status.hash)}
        </>
      ) : status.phase === "success" ? (
        <>
          <span className="font-medium">{prefix}Confirmed on Base.</span> {link(status.hash)}
        </>
      ) : (
        <>
          {status.message}
          {status.hash ? <> {link(status.hash)}</> : null}
        </>
      )}
    </p>
  );
}
