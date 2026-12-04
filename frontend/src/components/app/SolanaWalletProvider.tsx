"use client";

import {createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode} from "react";
import type {Transaction} from "@solana/web3.js";
import {deriveSolanaUsdcAta, solanaPubkey} from "@/lib/solanaBridge";

type SolanaPublicKeyLike = {toBase58(): string} | string;
export type SolanaProviderLike = {
  isPhantom?: boolean;
  isSolflare?: boolean;
  isBackpack?: boolean;
  isCoinbaseWallet?: boolean;
  isBraveWallet?: boolean;
  publicKey?: SolanaPublicKeyLike | null;
  connect(): Promise<{publicKey?: SolanaPublicKeyLike}>;
  disconnect(): Promise<void>;
  signTransaction?(tx: Transaction): Promise<Transaction>;
  signAndSendTransaction?(tx: Transaction): Promise<{signature: string} | string>;
  on?(event: "accountChanged" | "disconnect" | "offMainnet", listener: (arg?: SolanaPublicKeyLike | null) => void): void;
  off?(event: "accountChanged" | "disconnect" | "offMainnet", listener: (arg?: SolanaPublicKeyLike | null) => void): void;
  removeListener?(event: "accountChanged" | "disconnect" | "offMainnet", listener: (arg?: SolanaPublicKeyLike | null) => void): void;
};

type WalletStandardAccount = {
  address?: string;
  chains?: readonly string[];
};

type WalletStandardWallet = {
  name?: string;
  chains?: readonly string[];
  accounts?: readonly WalletStandardAccount[];
  features?: Record<string, unknown>;
};

export type DetectedSolanaWallet = {name: string; provider: SolanaProviderLike};

export type SolanaWalletState = {
  connected: boolean;
  connecting: boolean;
  walletPubkey: string | null;
  usdcAta: string | null;
  providerName: string | null;
  availableWallets: readonly string[];
  error: string | null;
  connect: (preferredName?: string) => Promise<void>;
  disconnect: () => Promise<void>;
  signAndSendTransaction: (tx: Transaction) => Promise<string>;
};

const SolanaWalletContext = createContext<SolanaWalletState>({
  connected: false,
  connecting: false,
  walletPubkey: null,
  usdcAta: null,
  providerName: null,
  availableWallets: [],
  error: null,
  connect: async () => {},
  disconnect: async () => {},
  signAndSendTransaction: async () => {
    throw new Error("Solana wallet is not connected.");
  },
});

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  if (zeros === bytes.length) return "1".repeat(zeros);
  const digits = [0];
  for (let i = zeros; i < bytes.length; i += 1) {
    let carry = bytes[i]!;
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j]! << 8;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let out = "1".repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i -= 1) out += BASE58_ALPHABET[digits[i]!]!;
  return out;
}

const SOLANA_MAINNET_CHAINS = new Set<string>([
  "solana:mainnet",
  "solana:mainnet-beta",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
]);

function isSolanaMainnetChain(chain: unknown): boolean {
  return typeof chain === "string" && SOLANA_MAINNET_CHAINS.has(chain);
}

function walletErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (err && typeof err === "object") {
    const m = (err as {message?: unknown}).message;
    if (typeof m === "string" && m.trim()) return m.trim();
  }
  return fallback;
}

function readPubkeyString(raw?: SolanaPublicKeyLike | null): string | null {
  if (!raw) return null;
  if (typeof raw === "string") return raw.trim() || null;
  if (typeof raw.toBase58 === "function") return raw.toBase58();
  return null;
}

const standardWallets = new Map<string, DetectedSolanaWallet>();
const rejectedStandardNames = new Set<string>();
const standardWalletListeners = new Set<() => void>();
let standardDiscoveryBound = false;

/** Normalizes legacy vs Wallet Standard display labels (e.g., "Brave" vs "Brave Wallet", `CRV-WEB-25`). */
function normalizeWalletKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+wallet$/, "").trim();
}

function isValidSolanaAddress(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    solanaPubkey(raw.trim(), "wallet");
    return true;
  } catch {
    return false;
  }
}

function pickSolanaAccount(accounts?: readonly WalletStandardAccount[]): WalletStandardAccount | null {
  if (!Array.isArray(accounts) || accounts.length === 0) return null;
  const mainnet = accounts.find(
    (a) =>
      a &&
      typeof a === "object" &&
      Array.isArray(a.chains) &&
      a.chains.some(isSolanaMainnetChain) &&
      isValidSolanaAddress(a.address),
  );
  if (mainnet) return mainnet;
  // Never fall back to explicitly non-mainnet Solana chains (devnet/testnet/localnet) or EVM/Sui accounts.
  const untagged = accounts.find(
    (a) =>
      a &&
      typeof a === "object" &&
      (!Array.isArray(a.chains) || a.chains.length === 0) &&
      isValidSolanaAddress(a.address),
  );
  return untagged ?? null;
}

function adaptWalletStandard(wallet: WalletStandardWallet): DetectedSolanaWallet | null {
  if (!wallet || typeof wallet !== "object") return null;
  const name = typeof wallet.name === "string" ? wallet.name.trim() : "";
  if (!name || !wallet.features || typeof wallet.features !== "object") return null;
  const liveChains = () =>
    Array.isArray(wallet.chains) ? wallet.chains.filter((c): c is string => typeof c === "string") : [];
  const chains = liveChains();
  if (chains.length > 0) {
    if (!chains.some(isSolanaMainnetChain)) return null;
  } else if (
    !("solana:signAndSendTransaction" in wallet.features) &&
    !("solana:signTransaction" in wallet.features)
  ) {
    return null;
  }
  const connectFeat = wallet.features["standard:connect"] as {connect?: () => Promise<{accounts?: readonly WalletStandardAccount[]}>} | undefined;
  if (!connectFeat || typeof connectFeat.connect !== "function") return null;
  const disconnectFeat = wallet.features["standard:disconnect"] as {disconnect?: () => Promise<void>} | undefined;
  const eventsFeat = wallet.features["standard:events"] as {
    on?: (event: string, listener: (props: {accounts?: readonly WalletStandardAccount[]; chains?: readonly string[]}) => void) => () => void;
  } | undefined;
  const signSendFeat = wallet.features["solana:signAndSendTransaction"] as {
    signAndSendTransaction?: (...inputs: unknown[]) => Promise<readonly {signature: Uint8Array}[]>;
  } | undefined;

  let activeAccount: WalletStandardAccount | null = pickSolanaAccount(wallet.accounts);
  const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  let changeUnsub: (() => void) | null = null;
  let changeSubscribed = false;
  const ensureChangeSubscription = () => {
    // CRV-FC4-05: Track subscription attachment via `changeSubscribed` so wallets whose
    // `eventsFeat.on("change", ...)` returns `undefined` never leak duplicate "change" listeners.
    if (changeSubscribed || !eventsFeat || typeof eventsFeat.on !== "function") return;
    changeSubscribed = true;
    const unsub = eventsFeat.on("change", (props) => {
      if (!props || typeof props !== "object") return;
      const currentWalletChains = liveChains();
      const propsChainsOffMainnet =
        Array.isArray(props.chains) && props.chains.length > 0 && !props.chains.some(isSolanaMainnetChain);
      const walletChainsOffMainnet =
        currentWalletChains.length > 0 && !currentWalletChains.some(isSolanaMainnetChain);
      // CRV-FC4-05: Detect multi-cluster accounts-only switches off Solana Mainnet (e.g.
      // `props.accounts` containing `solana:devnet` without `props.chains`) and emit `offMainnet`
      // immediately so `pendingDisconnectCount > 0` can never absorb a devnet switch.
      const accountsOffMainnet =
        Array.isArray(props.accounts) &&
        props.accounts.length > 0 &&
        pickSolanaAccount(props.accounts) === null &&
        props.accounts.some(
          (a) =>
            a &&
            typeof a === "object" &&
            Array.isArray(a.chains) &&
            a.chains.length > 0 &&
            !a.chains.some(isSolanaMainnetChain),
        );
      if (propsChainsOffMainnet || walletChainsOffMainnet || accountsOffMainnet) {
        activeAccount = null;
        for (const fn of [...(eventListeners.get("offMainnet") ?? [])]) fn(null);
        for (const fn of [...(eventListeners.get("accountChanged") ?? [])]) fn(null);
        for (const fn of [...(eventListeners.get("disconnect") ?? [])]) fn(null);
        return;
      }
      if (!Array.isArray(props.accounts)) return;
      const picked = pickSolanaAccount(props.accounts);
      activeAccount = picked;
      const next = picked?.address ?? null;
      for (const fn of [...(eventListeners.get("accountChanged") ?? [])]) fn(next);
      if (!next) {
        for (const fn of [...(eventListeners.get("disconnect") ?? [])]) fn(null);
      }
    });
    if (typeof unsub === "function") changeUnsub = unsub;
  };
  const cleanupChangeSubscriptionIfEmpty = () => {
    for (const set of eventListeners.values()) {
      if (set.size > 0) return;
    }
    if (changeUnsub) {
      changeUnsub();
      changeUnsub = null;
      changeSubscribed = false;
    }
  };
  const provider: SolanaProviderLike = {
    get publicKey() {
      const currentChains = liveChains();
      if (currentChains.length > 0 && !currentChains.some(isSolanaMainnetChain)) {
        activeAccount = null;
        return null;
      }
      const hasLiveAccounts = Array.isArray(wallet.accounts) && wallet.accounts.length > 0;
      const picked = hasLiveAccounts ? pickSolanaAccount(wallet.accounts) : activeAccount;
      return typeof picked?.address === "string" ? picked.address : null;
    },
    async connect() {
      const preChains = liveChains();
      if (preChains.length > 0 && !preChains.some(isSolanaMainnetChain)) {
        activeAccount = null;
        throw new Error("Switch your Solana wallet to Solana Mainnet before connecting.");
      }
      const res = await connectFeat.connect!();
      const postChains = liveChains();
      if (postChains.length > 0 && !postChains.some(isSolanaMainnetChain)) {
        activeAccount = null;
        throw new Error("Switch your Solana wallet to Solana Mainnet before connecting.");
      }
      const picked = pickSolanaAccount(res?.accounts) ?? pickSolanaAccount(wallet.accounts);
      activeAccount = picked;
      return {publicKey: picked?.address};
    },
    async disconnect() {
      activeAccount = null;
      await disconnectFeat?.disconnect?.();
    },
    ...(signSendFeat && typeof signSendFeat.signAndSendTransaction === "function"
      ? {
        async signAndSendTransaction(tx: Transaction) {
          const currentChains = liveChains();
          if (currentChains.length > 0 && !currentChains.some(isSolanaMainnetChain)) {
            activeAccount = null;
            throw new Error("Switch your Solana wallet to Solana Mainnet before signing.");
          }
          const hasLiveAccounts = Array.isArray(wallet.accounts) && wallet.accounts.length > 0;
          const account = hasLiveAccounts ? pickSolanaAccount(wallet.accounts) : activeAccount;
          if (!account) {
            activeAccount = null;
            throw new Error(
              hasLiveAccounts
                ? "Switch your Solana wallet to Solana Mainnet before signing."
                : "Solana wallet is not connected.",
            );
          }
          const chain =
            (Array.isArray(account.chains) ? account.chains.find(isSolanaMainnetChain) : undefined) ??
            currentChains.find(isSolanaMainnetChain) ??
            "solana:mainnet";
          const serialized = tx.serialize({requireAllSignatures: false, verifySignatures: false});
          const results = await signSendFeat.signAndSendTransaction!({
            account,
            transaction: serialized,
            chain,
          });
          const out = Array.isArray(results) ? results[0] : undefined;
          if (
            !out ||
            !(out.signature instanceof Uint8Array) ||
            out.signature.length !== 64 ||
            !out.signature.some((b: number) => b !== 0)
          ) {
            throw new Error("Wallet did not return a valid Solana signature.");
          }
          return {signature: encodeBase58(out.signature)};
        },
      }
      : {}),
    on(event, listener) {
      if (!eventsFeat || typeof eventsFeat.on !== "function") return;
      let set = eventListeners.get(event);
      if (!set) {
        set = new Set();
        eventListeners.set(event, set);
      }
      set.add(listener as (...args: unknown[]) => void);
      ensureChangeSubscription();
    },
    off(event, listener) {
      const set = eventListeners.get(event);
      if (set) {
        set.delete(listener as (...args: unknown[]) => void);
        cleanupChangeSubscriptionIfEmpty();
      }
    },
  };
  return {name, provider};
}

function ensureWalletStandardDiscovery(): void {
  if (typeof window === "undefined" || standardDiscoveryBound) return;
  standardDiscoveryBound = true;
  const register = (...wallets: readonly WalletStandardWallet[]): (() => void) => {
    const added: Array<{key: string; adapted: DetectedSolanaWallet}> = [];
    const rejected: string[] = [];
    for (const wallet of wallets) {
      const adapted = adaptWalletStandard(wallet);
      if (!adapted) {
        // Track explicitly non-mainnet Solana Wallet Standard wallets so they don't fall back to legacy globals.
        if (wallet && typeof wallet === "object" && typeof wallet.name === "string" && wallet.name.trim()) {
          const chains = Array.isArray(wallet.chains) ? wallet.chains.filter((c): c is string => typeof c === "string") : [];
          if (chains.some((c) => c.startsWith("solana:")) && !chains.some(isSolanaMainnetChain)) {
            const rKey = normalizeWalletKey(wallet.name);
            rejectedStandardNames.add(rKey);
            rejected.push(rKey);
          }
        }
        continue;
      }
      const key = normalizeWalletKey(adapted.name);
      rejectedStandardNames.delete(key);
      standardWallets.set(key, adapted);
      added.push({key, adapted});
    }
    if (added.length > 0 || rejected.length > 0) {
      for (const fn of standardWalletListeners) fn();
    }
    return () => {
      let removed = false;
      for (const {key, adapted} of added) {
        if (standardWallets.get(key) === adapted) {
          standardWallets.delete(key);
          removed = true;
        }
      }
      for (const rKey of rejected) {
        if (rejectedStandardNames.delete(rKey)) removed = true;
      }
      if (removed) {
        for (const fn of standardWalletListeners) fn();
      }
    };
  };
  const onRegister = (event: Event) => {
    const detail = (event as CustomEvent<{register?: typeof register} | ((api: {register: typeof register}) => void)>).detail;
    if (typeof detail === "function") {
      try { detail({register}); } catch { /* Ignore malformed third-party wallet registration. */ }
    }
  };
  window.addEventListener("wallet-standard:register-wallet", onRegister);
  try {
    window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", {detail: {register}}));
  } catch {
    // Non-browser environment without CustomEvent support.
  }
}

/**
 * Detects all installed Solana browser wallets (Phantom, Solflare, Backpack, Coinbase, Brave,
 * Wallet Standard, and legacy `window.solana`), deduplicating by both reference and lowercase name.
 */
export function detectSolanaProviders(): DetectedSolanaWallet[] {
  if (typeof window === "undefined") return [];
  ensureWalletStandardDiscovery();
  const w = window as unknown as {
    phantom?: {solana?: SolanaProviderLike};
    solflare?: SolanaProviderLike;
    backpack?: SolanaProviderLike & {solana?: SolanaProviderLike};
    coinbaseSolana?: SolanaProviderLike;
    braveSolana?: SolanaProviderLike;
    solana?: SolanaProviderLike;
  };
  const found: DetectedSolanaWallet[] = [];
  const seenProviders = new Set<SolanaProviderLike>();
  const seenNames = new Set<string>();
  const add = (name: string, provider?: SolanaProviderLike) => {
    const key = normalizeWalletKey(name);
    if (!key || !provider || typeof provider.connect !== "function") return;
    if (seenProviders.has(provider) || seenNames.has(key)) return;
    seenProviders.add(provider);
    seenNames.add(key);
    found.push({name: name.trim(), provider});
  };
  // Prefer Wallet Standard adapters over legacy `window.*` globals so mainnet chain filtering and
  // `standard:events` chain-switch disconnects are never shadowed by legacy shims.
  for (const sw of standardWallets.values()) {
    add(sw.name, sw.provider);
  }
  const addLegacy = (name: string, provider?: SolanaProviderLike) => {
    const key = normalizeWalletKey(name);
    if (rejectedStandardNames.has(key)) return;
    add(name, provider);
  };
  addLegacy("Phantom", w.phantom?.solana);
  addLegacy("Solflare", w.solflare);
  addLegacy("Backpack", w.backpack?.solana ?? w.backpack);
  addLegacy("Coinbase Wallet", w.coinbaseSolana);
  addLegacy("Brave Wallet", w.braveSolana);
  if (w.solana) {
    // Check specific wallet flags before `isPhantom` because Brave and other wallets set `isPhantom: true` for compat.
    const label = w.solana.isBraveWallet
      ? "Brave Wallet"
      : w.solana.isCoinbaseWallet
        ? "Coinbase Wallet"
        : w.solana.isBackpack
          ? "Backpack"
          : w.solana.isSolflare
            ? "Solflare"
            : w.solana.isPhantom
              ? "Phantom"
              : "Solana Wallet";
    addLegacy(label, w.solana);
  }
  return found;
}

// ── Shared module-level store so Solana wallet state persists cleanly across tab switches ──
type SharedWalletSnapshot = {
  walletPubkey: string | null;
  usdcAta: string | null;
  providerName: string | null;
  connecting: boolean;
  error: string | null;
};

let sharedState: SharedWalletSnapshot = {
  walletPubkey: null,
  usdcAta: null,
  providerName: null,
  connecting: false,
  error: null,
};
let sharedProvider: SolanaProviderLike | null = null;
let sharedCleanup: (() => void) | null = null;
/** Monotonic token for connect/disconnect attempts (decoupled from active-session events per CRV-FC2-10). */
let sharedConnectGen = 0;
let sharedConnectionGen = 0;
const pendingDisconnectCount = new WeakMap<SolanaProviderLike, number>();
const storeSubscribers = new Set<() => void>();

function emitShared(): void {
  for (const fn of storeSubscribers) fn();
}

function setShared(patch: Partial<SharedWalletSnapshot>): void {
  sharedState = {...sharedState, ...patch};
  emitShared();
}

function clearSharedListeners(): void {
  sharedCleanup?.();
  sharedCleanup = null;
}

function clearActiveSession(error: string | null = null, clearConnecting = false): void {
  sharedProvider = null;
  sharedConnectionGen += 1;
  clearSharedListeners();
  setShared({
    walletPubkey: null,
    usdcAta: null,
    providerName: null,
    ...(clearConnecting ? {connecting: false} : {}),
    error,
  });
}

function resetSharedConnection(error: string | null = null): void {
  clearActiveSession(error, true);
}

function attachSharedListeners(provider: SolanaProviderLike, connectionGen: number): void {
  clearSharedListeners();
  if (typeof provider.on !== "function") return;
  const onAccountChanged = (nextKey?: SolanaPublicKeyLike | null) => {
    if (sharedProvider !== provider || sharedConnectionGen !== connectionGen) return;
    try {
      const raw = readPubkeyString(nextKey);
      if (!raw) {
        // CRV-FC2-10: Ignore delayed Wallet Standard `change({accounts: []})` -> `accountChanged(null)`
        // emitted by an earlier in-flight disconnect() on the same provider.
        if ((pendingDisconnectCount.get(provider) ?? 0) > 0) return;
        clearActiveSession(null, false);
        return;
      }
      const validated = solanaPubkey(raw, "wallet");
      const derivedAta = deriveSolanaUsdcAta(validated);
      setShared({walletPubkey: validated, usdcAta: derivedAta, error: null});
    } catch {
      clearActiveSession("Connected Solana wallet switched to an invalid public key.", false);
    }
  };
  const onDisconnect = () => {
    if (sharedProvider !== provider || sharedConnectionGen !== connectionGen) return;
    // CRV-FC-14 / CRV-FC2-10: Ignore a delayed disconnect event emitted by an earlier in-flight disconnect() on the same provider.
    const pending = pendingDisconnectCount.get(provider) ?? 0;
    if (pending > 0) return;
    clearActiveSession(null, false);
  };
  const onOffMainnet = () => {
    // CRV-FC3-08: A Wallet Standard switch off Solana Mainnet (e.g. `solana:devnet`) MUST NEVER
    // be absorbed by `pendingDisconnectCount`, even if a prior extension disconnect() hung.
    if (sharedProvider !== provider || sharedConnectionGen !== connectionGen) return;
    clearActiveSession("Solana wallet switched off Mainnet. Reconnect on Solana Mainnet.", false);
  };
  provider.on("accountChanged", onAccountChanged);
  provider.on("disconnect", onDisconnect);
  provider.on("offMainnet", onOffMainnet);
  sharedCleanup = () => {
    const detach = provider.off ?? provider.removeListener;
    if (typeof detach === "function") {
      detach.call(provider, "accountChanged", onAccountChanged);
      detach.call(provider, "disconnect", onDisconnect);
      detach.call(provider, "offMainnet", onOffMainnet);
    }
  };
}

/** Test-only helper to reset shared Solana wallet state between isolated test runs. */
export function resetSolanaWalletStore(): void {
  sharedConnectGen += 1;
  standardWallets.clear();
  rejectedStandardNames.clear();
  resetSharedConnection(null);
}

/**
 * Multi-wallet Solana context (Phantom, Solflare, Backpack, Coinbase, Brave, and Wallet Standard).
 * Persists connected wallet across Buy/Mint/Redeem/Markets tab switches via a shared client store
 * without pulling `@solana/web3.js` into initial Ethereum bundles.
 */
export function SolanaWalletProvider({children}: {children: ReactNode}) {
  const [snap, setSnap] = useState<SharedWalletSnapshot>(sharedState);
  const [availableWallets, setAvailableWallets] = useState<string[]>([]);

  useEffect(() => {
    const sync = () => setSnap(sharedState);
    storeSubscribers.add(sync);
    const refreshProviders = () => {
      setAvailableWallets(detectSolanaProviders().map((p) => p.name));
    };
    standardWalletListeners.add(refreshProviders);
    const init = window.setTimeout(() => {
      sync();
      refreshProviders();
    }, 0);
    return () => {
      window.clearTimeout(init);
      storeSubscribers.delete(sync);
      standardWalletListeners.delete(refreshProviders);
    };
  }, []);

  const connect = useCallback(async (preferredName?: string) => {
    // Ignore re-entrant clicks while a wallet approval popup is already open (prevents discarding approval).
    if (sharedState.connecting) return;
    const providers = detectSolanaProviders();
    setAvailableWallets(providers.map((p) => p.name));
    const detected = preferredName
      ? providers.find((p) => normalizeWalletKey(p.name) === normalizeWalletKey(preferredName)) ?? null
      : providers[0] ?? null;
    if (!detected) {
      setShared({
        error: preferredName
          ? `${preferredName} wallet extension was not detected.`
          : "No Solana wallet extension detected (Phantom, Solflare, Backpack, Coinbase, or Brave).",
      });
      return;
    }
    const opGen = ++sharedConnectGen;
    setShared({connecting: true, error: null});
    try {
      const res = await detected.provider.connect();
      if (sharedConnectGen !== opGen) return;
      const rawKey = readPubkeyString(res?.publicKey) ?? readPubkeyString(detected.provider.publicKey);
      if (!rawKey) throw new Error("Wallet did not return a public key.");
      const validated = solanaPubkey(rawKey, "wallet");
      const derivedAta = deriveSolanaUsdcAta(validated);
      const connectionGen = ++sharedConnectionGen;
      sharedProvider = detected.provider;
      attachSharedListeners(detected.provider, connectionGen);
      setShared({
        walletPubkey: validated,
        usdcAta: derivedAta,
        providerName: detected.name,
        connecting: false,
        error: null,
      });
    } catch (err) {
      if (sharedConnectGen !== opGen) return;
      setShared({
        connecting: false,
        error: walletErrorMessage(err, "Failed to connect Solana wallet."),
      });
    } finally {
      if (sharedConnectGen === opGen && sharedState.connecting) {
        setShared({connecting: false});
      }
    }
  }, []);

  const disconnect = useCallback(async () => {
    sharedConnectGen += 1;
    const target = sharedProvider;
    resetSharedConnection(null);
    if (!target) return;
    pendingDisconnectCount.set(target, (pendingDisconnectCount.get(target) ?? 0) + 1);
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      // CRV-FC3-08 / CRV-FC4-05: Invoke target.disconnect() synchronously before racing the 1,500ms
      // timeout so a same-tick `disconnect() -> connect()` never inverts provider ordering.
      let disconnectPromise: Promise<unknown>;
      try {
        disconnectPromise = Promise.resolve(target.disconnect());
      } catch (err) {
        disconnectPromise = Promise.reject(err);
      }
      await Promise.race([
        disconnectPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 1_500);
        }),
      ]);
    } catch {
      // Local state is already cleared even if provider disconnect throws.
    } finally {
      if (timer !== null) clearTimeout(timer);
      const remaining = (pendingDisconnectCount.get(target) ?? 1) - 1;
      if (remaining <= 0) pendingDisconnectCount.delete(target);
      else pendingDisconnectCount.set(target, remaining);
    }
  }, []);

  /** CRV-WEB-25: Hard-disabled stub while Solana surfaces remain read-only (no active browser signing). */
  const signAndSendTransaction = useCallback(async (_tx: Transaction): Promise<string> => {
    void _tx;
    throw new Error("Solana transaction signing is disabled in read-only mode.");
  }, []);

  const value = useMemo<SolanaWalletState>(
    () => ({
      connected: snap.walletPubkey !== null,
      connecting: snap.connecting,
      walletPubkey: snap.walletPubkey,
      usdcAta: snap.usdcAta,
      providerName: snap.providerName,
      availableWallets,
      error: snap.error,
      connect,
      disconnect,
      signAndSendTransaction,
    }),
    [snap, availableWallets, connect, disconnect, signAndSendTransaction],
  );

  return <SolanaWalletContext.Provider value={value}>{children}</SolanaWalletContext.Provider>;
}

export function useSolanaWallet(): SolanaWalletState {
  return useContext(SolanaWalletContext);
}
