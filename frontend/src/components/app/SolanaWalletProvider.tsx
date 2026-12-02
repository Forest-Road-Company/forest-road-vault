"use client";

import {createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode} from "react";
import {deriveSolanaUsdcAta, solanaPubkey} from "@/lib/solanaBridge";

type SolanaPublicKeyLike = {toBase58(): string};
type SolanaProviderLike = {
  isPhantom?: boolean;
  isSolflare?: boolean;
  isBackpack?: boolean;
  publicKey?: SolanaPublicKeyLike | null;
  connect(): Promise<{publicKey?: SolanaPublicKeyLike}>;
  disconnect(): Promise<void>;
  on?(event: "accountChanged" | "disconnect", listener: (arg?: SolanaPublicKeyLike | null) => void): void;
  off?(event: "accountChanged" | "disconnect", listener: (arg?: SolanaPublicKeyLike | null) => void): void;
  removeListener?(event: "accountChanged" | "disconnect", listener: (arg?: SolanaPublicKeyLike | null) => void): void;
};

export type SolanaWalletState = {
  connected: boolean;
  walletPubkey: string | null;
  usdcAta: string | null;
  providerName: string | null;
  error: string | null;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
};

const SolanaWalletContext = createContext<SolanaWalletState>({
  connected: false,
  walletPubkey: null,
  usdcAta: null,
  providerName: null,
  error: null,
  connect: async () => {},
  disconnect: async () => {},
});

function detectSolanaProvider(): {name: string; provider: SolanaProviderLike} | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    phantom?: {solana?: SolanaProviderLike};
    solflare?: SolanaProviderLike;
    backpack?: {solana?: SolanaProviderLike};
    solana?: SolanaProviderLike;
  };
  if (w.phantom?.solana) return {name: "Phantom", provider: w.phantom.solana};
  if (w.solflare) return {name: "Solflare", provider: w.solflare};
  if (w.backpack?.solana) return {name: "Backpack", provider: w.backpack.solana};
  if (w.solana) return {name: "Solana Wallet", provider: w.solana};
  return null;
}

/**
 * Lightweight Solana wallet context (Phantom, Solflare, Backpack, Wallet Standard injected providers).
 * Hardened in Round 1 (OPS-R1-M02): subscribes to provider `accountChanged` and `disconnect` events
 * with deterministic cleanup, and uses a monotonic generation counter + mounted ref so stale async
 * `connect()` resolutions can never overwrite a subsequent disconnect or account switch.
 */
export function SolanaWalletProvider({children}: {children: ReactNode}) {
  const [walletPubkey, setWalletPubkey] = useState<string | null>(null);
  const [usdcAta, setUsdcAta] = useState<string | null>(null);
  const [providerName, setProviderName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeProviderRef = useRef<SolanaProviderLike | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);
  const genRef = useRef(0);

  const clearListeners = useCallback(() => {
    cleanupRef.current?.();
    cleanupRef.current = null;
  }, []);

  const resetWalletState = useCallback(() => {
    activeProviderRef.current = null;
    clearListeners();
    if (!mountedRef.current) return;
    setWalletPubkey(null);
    setUsdcAta(null);
    setProviderName(null);
  }, [clearListeners]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      genRef.current += 1;
      clearListeners();
    };
  }, [clearListeners]);

  const attachProviderListeners = useCallback(
    (provider: SolanaProviderLike) => {
      clearListeners();
      if (typeof provider.on !== "function") return;
      const onAccountChanged = (nextKey?: SolanaPublicKeyLike | null) => {
        if (!mountedRef.current || activeProviderRef.current !== provider) return;
        // R2-L02: advance generation counter on every account switch and guard toBase58() inside try/catch.
        genRef.current += 1;
        try {
          const raw = nextKey?.toBase58();
          if (!raw) {
            resetWalletState();
            return;
          }
          const validated = solanaPubkey(raw, "wallet");
          const derivedAta = deriveSolanaUsdcAta(validated);
          setWalletPubkey(validated);
          setUsdcAta(derivedAta);
          setError(null);
        } catch {
          resetWalletState();
          setError("Connected Solana wallet switched to an invalid public key.");
        }
      };
      const onDisconnect = () => {
        if (activeProviderRef.current !== provider) return;
        genRef.current += 1;
        resetWalletState();
      };
      provider.on("accountChanged", onAccountChanged);
      provider.on("disconnect", onDisconnect);
      cleanupRef.current = () => {
        const detach = provider.off ?? provider.removeListener;
        if (typeof detach === "function") {
          detach.call(provider, "accountChanged", onAccountChanged);
          detach.call(provider, "disconnect", onDisconnect);
        }
      };
    },
    [clearListeners, resetWalletState],
  );

  const connect = useCallback(async () => {
    setError(null);
    const detected = detectSolanaProvider();
    if (!detected) {
      setError("No Solana wallet extension detected (Phantom, Solflare, or Backpack).");
      return;
    }
    const opGen = ++genRef.current;
    try {
      const res = await detected.provider.connect();
      if (!mountedRef.current || genRef.current !== opGen) return;
      const rawKey = res?.publicKey?.toBase58() ?? detected.provider.publicKey?.toBase58();
      if (!rawKey) throw new Error("Wallet did not return a public key.");
      const validated = solanaPubkey(rawKey, "wallet");
      // R2-L02: derive ATA before mutating activeProviderRef or attaching listeners so throws leave state clean.
      const derivedAta = deriveSolanaUsdcAta(validated);
      activeProviderRef.current = detected.provider;
      attachProviderListeners(detected.provider);
      setWalletPubkey(validated);
      setUsdcAta(derivedAta);
      setProviderName(detected.name);
    } catch (err) {
      if (!mountedRef.current || genRef.current !== opGen) return;
      setError(err instanceof Error ? err.message : "Failed to connect Solana wallet.");
    }
  }, [attachProviderListeners]);

  const disconnect = useCallback(async () => {
    genRef.current += 1;
    const target = activeProviderRef.current ?? detectSolanaProvider()?.provider ?? null;
    resetWalletState();
    setError(null);
    try {
      await target?.disconnect();
    } catch {
      // Local state is already cleared even if provider disconnect throws
    }
  }, [resetWalletState]);

  return (
    <SolanaWalletContext.Provider
      value={{
        connected: walletPubkey !== null,
        walletPubkey,
        usdcAta,
        providerName,
        error,
        connect,
        disconnect,
      }}
    >
      {children}
    </SolanaWalletContext.Provider>
  );
}

export function useSolanaWallet(): SolanaWalletState {
  return useContext(SolanaWalletContext);
}
