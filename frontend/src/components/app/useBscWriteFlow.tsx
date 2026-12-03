"use client";

/**
 * The BNB Chain counterpart of `useWriteFlow`: wallet checks, RPC alignment, an eth_call simulation, a final guard,
 * one wallet request, then a canonical receipt. Every failure surfaces decoded, URL-free copy. A broadcast whose
 * receipt is not seen stays pending with its hash; nothing is resent.
 */
import {useCallback, useEffect, useRef, useState} from "react";
import type {Address, Hex, PublicClient} from "viem";
import {assertBscAligned, assertBscWallet, sendBscCall, simulateBscCall, waitBscReceipt, type BscCall, type BscProvider} from "@/lib/bscWrite";

export type BscWriteStatus =
  | {phase: "idle"}
  | {phase: "simulating"}
  | {phase: "signing"}
  | {phase: "pending"; hash: Hex; unresolved?: boolean}
  | {phase: "success"; hash: Hex}
  | {phase: "error"; message: string; hash?: Hex}
  /** The owner stopped waiting for an unresolved send (AE-W-15): not busy, and the hash is kept. */
  | {phase: "unknown"; hash: Hex};

export type BscRunParams = {
  call: BscCall; account: Address; provider: BscProvider; read: PublicClient;
  /** Runs first, inside the busy state, before any wallet check (Corrovera BP-W1-02, AE-W-09): a failure sends nothing,
   *  and a second click meanwhile finds the flow busy. */
  preflight?: () => Promise<void>;
  /** Checks the simulated return data (e.g. the bridge receipt) before any wallet request. */
  checkResult?: (data: Hex) => void;
  assertBeforeWallet?: () => void;
  onSubmitted?: (hash: Hex) => void;
  onSuccess?: (hash: Hex) => void;
  describeError: (error: unknown) => string;
};

export function useBscWriteFlow(owner?: Address, chainId?: number) {
  const [status, setStatus] = useState<BscWriteStatus>({phase: "idle"});
  const generation = useRef(0);
  const busyRef = useRef(false);
  const unmountedRef = useRef(false);
  const activeAbortRef = useRef<AbortController | null>(null);
  const scopeKey = `${owner?.toLowerCase() ?? ""}:${chainId ?? ""}`;
  const lastScope = useRef<string>(scopeKey);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      generation.current += 1;
      busyRef.current = false;
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
    };
  }, []);
  useEffect(() => {
    if (lastScope.current !== scopeKey) {
      lastScope.current = scopeKey;
      generation.current += 1;
      busyRef.current = false;
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
      setStatus({phase: "idle"});
    }
  }, [scopeKey]);
  const run = useCallback(async (p: BscRunParams) => {
    if (busyRef.current || unmountedRef.current) return;
    busyRef.current = true;
    const mine = ++generation.current;
    const abortController = new AbortController();
    activeAbortRef.current = abortController;
    const isCurrent = () => generation.current === mine && !unmountedRef.current;
    const set = (next: BscWriteStatus) => {if (isCurrent()) setStatus(next);};
    let submitted: Hex | undefined;
    try {
      set({phase: "simulating"});
      await p.preflight?.();
      if (!isCurrent()) return;
      await assertBscWallet(p.provider, p.account, p.read);
      if (!isCurrent()) return;
      await assertBscAligned(p.provider, p.read);
      if (!isCurrent()) return;
      const data = await simulateBscCall(p.read, p.account, p.call);
      if (!isCurrent()) return;
      p.checkResult?.(data);
      if (!isCurrent()) return;
      set({phase: "signing"});
      submitted = await sendBscCall(p.provider, p.account, p.call, p.read, () => {
        if (!isCurrent()) throw new Error("Connected wallet changed before signing.");
        p.assertBeforeWallet?.();
      });
      // CRV-FC2-03: ALWAYS persist an already-broadcast txHash to the originating owner's
      // recovery journal even if wallet/chain switched or component unmounted mid-broadcast.
      p.onSubmitted?.(submitted);
      if (!isCurrent()) return;
      set({phase: "pending", hash: submitted});
      const outcome = await waitBscReceipt(p.read, submitted, {signal: abortController.signal});
      if (outcome !== "success") {set({phase: "error", message: "The transaction reverted on BNB Chain.", hash: submitted}); return;}
      set({phase: "success", hash: submitted});
      if (isCurrent()) p.onSuccess?.(submitted);
    } catch (error) {
      if (!isCurrent()) return;
      if (submitted) set({phase: "pending", hash: submitted, unresolved: true});
      else set({phase: "error", message: p.describeError(error)});
    } finally {
      if (activeAbortRef.current === abortController) activeAbortRef.current = null;
      if (generation.current === mine) busyRef.current = false;
    }
  }, []);
  const reset = useCallback(() => {
    setStatus(current => current.phase === "simulating" || current.phase === "signing" || current.phase === "pending" ? current : {phase: "idle"});
  }, []);
  /** Offered only for a pending send whose receipt was not seen: moves it out of busy, keeping its hash. */
  const stopWaiting = useCallback(() => {
    setStatus(current => current.phase === "pending" && current.unresolved ? {phase: "unknown", hash: current.hash} : current);
  }, []);
  const busy = status.phase === "simulating" || status.phase === "signing" || status.phase === "pending";
  return {status, run, reset, stopWaiting, busy};
}

export function BscStatusLine({status, explorer = "https://bscscan.com", onStopWaiting}: {status: BscWriteStatus; explorer?: string; onStopWaiting?: () => void}) {
  if (status.phase === "idle") return null;
  const link = (hash: Hex) => <a className="u-link text-accent" href={`${explorer}/tx/${hash}`} target="_blank" rel="noreferrer">view on BscScan</a>;
  const tone = status.phase === "success" ? "text-ok" : status.phase === "error" ? "text-danger" : "text-ink-muted";
  return <p role="status" aria-live="polite" className={`mt-3 text-[12.5px] leading-relaxed ${tone} [overflow-wrap:anywhere]`}>
    {status.phase === "simulating" ? "Simulating against live BNB Chain state…"
      : status.phase === "signing" ? "Confirm in your wallet…"
      : status.phase === "pending" ? <>{status.unresolved ? "Submitted. Its receipt has not been seen yet, so it may still confirm. Check your wallet before trying again. " : "Transaction pending… "}{link(status.hash)}
        {status.unresolved && onStopWaiting ? <> <button type="button" className="u-link text-accent" onClick={onStopWaiting}>Stop waiting (it may still confirm; check your wallet before sending again)</button></> : null}</>
      : status.phase === "unknown" ? <>Stopped waiting. This transaction may still confirm; check your wallet before sending again. {link(status.hash)}</>
      : status.phase === "success" ? <><span className="font-medium">Confirmed.</span> {link(status.hash)}</>
      : <>{status.message}{status.hash ? <> {link(status.hash)}</> : null}</>}
  </p>;
}
