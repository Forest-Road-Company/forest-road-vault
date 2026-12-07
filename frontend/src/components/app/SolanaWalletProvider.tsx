"use client";

import {createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode} from "react";
import type {Transaction} from "@solana/web3.js";
import {deriveSolanaUsdcAta, solanaPubkey} from "@/lib/solanaBridge";

/**
 * Supported wallet behaviour (stated 6 December 2026). The Wallet Standard path supports wallets
 * whose `wallet.accounts` lists the accounts the site is authorized for while connected, as the
 * standard defines it, and whose getters do not throw. That is the behaviour to verify against the
 * shipped Phantom, Solflare and Backpack adapters before the Solana flows are activated.
 *
 * Outside that behaviour the provider fails closed in these cases, and the user reconnects
 * (Corrovera CRV-FC10-02; SolanaWalletFailClosed.test.tsx covers the second and third):
 *   - a wallet that keeps `wallet.accounts` empty while connected is disconnected by a
 *     metadata-only `change` event, because the event and the live wallet together do not show
 *     that the same mainnet account is still authorized;
 *   - a getter that throws clears the session, including for a wallet that never listed accounts;
 *   - a wallet that has once listed live accounts stays reconciled against them, so an account
 *     revoked around a rapid reconnect clears the session when the earlier disconnect settles.
 *
 * It does NOT fail closed in one case, on purpose. A wallet that never lists live accounts can
 * only be followed through its `change` events. If such a wallet sends `change({accounts: []})`
 * while an earlier `disconnect()` of the same provider is still pending, the event is taken for
 * that disconnect's delayed echo and ignored, and the session stays shown as connected until the
 * next event or disconnect. Treating it as a revocation would break the healthy second session of
 * the same kind of wallet (CRV-FC9-02), and the two cannot be told apart without live accounts.
 * No branch is added for a wallet behaviour that has not been observed in a shipped wallet.
 */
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
  const safeWalletChains = (): {ok: boolean; chains: readonly string[]} => {
    try {
      return {
        ok: true,
        chains: Array.isArray(wallet.chains) ? wallet.chains.filter((c): c is string => typeof c === "string") : [],
      };
    } catch {
      return {ok: false, chains: []};
    }
  };
  const safeWalletAccounts = (): {ok: boolean; accounts: readonly WalletStandardAccount[]} => {
    try {
      return {ok: true, accounts: Array.isArray(wallet.accounts) ? wallet.accounts : []};
    } catch {
      return {ok: false, accounts: []};
    }
  };
  const initialChains = safeWalletChains();
  if (!initialChains.ok) return null;
  const chains = initialChains.chains;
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

  const initialAccounts = safeWalletAccounts();
  let activeAccount: WalletStandardAccount | null = initialAccounts.ok ? pickSolanaAccount(initialAccounts.accounts) : null;
  let activeAddress: string | null = typeof activeAccount?.address === "string" ? activeAccount.address : null;
  // CRV-FC9-02: Track whether this Wallet Standard wallet actually populates live `wallet.accounts`
  // (versus returning accounts solely from `standard:connect` while keeping `wallet.accounts = []`).
  let hasLiveWalletAccounts = initialAccounts.ok && activeAccount !== null;
  const setActiveAccount = (nextAcc: WalletStandardAccount | null) => {
    activeAccount = nextAcc;
    activeAddress = typeof nextAcc?.address === "string" ? nextAcc.address : null;
  };
  const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  let changeUnsub: (() => void) | null = null;
  let changeSubscribed = false;
  let changeSubGen = 0;
  const accountsArrayOffMainnet = (accounts: readonly WalletStandardAccount[] | undefined): boolean =>
    Array.isArray(accounts) &&
    accounts.length > 0 &&
    pickSolanaAccount(accounts) === null &&
    accounts.some(
      (a) =>
        a &&
        typeof a === "object" &&
        Array.isArray(a.chains) &&
        a.chains.length > 0 &&
        !a.chains.some(isSolanaMainnetChain),
    );
  const ensureChangeSubscription = () => {
    // CRV-FC4-05 / CRV-FC5-08 / CRV-FC6-06: Track subscription attachment via `changeSubscribed` +
    // monotonic `changeSubGen` so throwing `eventsFeat.on(...)` rolls back cleanly and throwing
    // `changeUnsub()` can never deliver stale events after teardown.
    if (changeSubscribed || !eventsFeat || typeof eventsFeat.on !== "function") return;
    const subGen = ++changeSubGen;
    changeSubscribed = true;
    try {
      const unsub = eventsFeat.on("change", (props) => {
        if (subGen !== changeSubGen || !changeSubscribed) return;
        if (!props || typeof props !== "object") return;
        const hasPropsChains = Array.isArray(props.chains);
        const liveWalletChains = safeWalletChains();
        const propsChainsOffMainnet =
          hasPropsChains && props.chains!.length > 0 && !props.chains!.some(isSolanaMainnetChain);
        const walletChainsOffMainnet =
          liveWalletChains.ok &&
          liveWalletChains.chains.length > 0 &&
          !liveWalletChains.chains.some(isSolanaMainnetChain);
        const hasPropsAccounts = Array.isArray(props.accounts);
        const liveWalletAccounts = safeWalletAccounts();
        // CRV-FC4-05 / CRV-FC5-08: Detect multi-cluster accounts-only switches off Solana Mainnet
        // across BOTH `props.accounts` AND live `wallet.accounts` (when `props.accounts` is omitted)
        // and emit `offMainnet` immediately so `pendingDisconnectGens` can never absorb it.
        const accountsOffMainnet =
          accountsArrayOffMainnet(props.accounts) ||
          (!hasPropsAccounts && liveWalletAccounts.ok && accountsArrayOffMainnet(liveWalletAccounts.accounts));
        if (propsChainsOffMainnet || walletChainsOffMainnet || accountsOffMainnet) {
          setActiveAccount(null);
          for (const fn of [...(eventListeners.get("offMainnet") ?? [])]) fn(null);
          for (const fn of [...(eventListeners.get("accountChanged") ?? [])]) fn(null);
          for (const fn of [...(eventListeners.get("disconnect") ?? [])]) fn(null);
          return;
        }
        // Fail closed if `props.chains` is omitted and `wallet.chains` getter throws.
        if (!hasPropsChains && !liveWalletChains.ok) {
          setActiveAccount(null);
          for (const fn of [...(eventListeners.get("accountChanged") ?? [])]) fn(null);
          for (const fn of [...(eventListeners.get("disconnect") ?? [])]) fn(null);
          return;
        }
        // CRV-FC9-02: Promote `hasLiveWalletAccounts` whenever `wallet.accounts` is readable and
        // populated (even on metadata-only `change({chains})` events before early return).
        if (liveWalletAccounts.ok && pickSolanaAccount(liveWalletAccounts.accounts) !== null) {
          hasLiveWalletAccounts = true;
        }
        // CRV-FC6-06: When `props.accounts` is omitted (e.g. `change({chains: ["solana:mainnet"]})`),
        // reconcile against live `wallet.accounts` so in-place Mainnet account switches or clears
        // never leave the UI stuck on a stale wallet (and fail closed if getter throws).
        if (!hasPropsAccounts && !liveWalletAccounts.ok) {
          setActiveAccount(null);
          for (const fn of [...(eventListeners.get("accountChanged") ?? [])]) fn(null);
          for (const fn of [...(eventListeners.get("disconnect") ?? [])]) fn(null);
          return;
        }
        const candidateAccounts = hasPropsAccounts ? props.accounts! : liveWalletAccounts.accounts;
        const prevAddress = activeAddress;
        const picked = pickSolanaAccount(candidateAccounts);
        const next = picked?.address ?? null;
        // CRV-FC7-06: Only suppress redundant metadata `change({chains})` events while a valid
        // account remains active (`next !== null && next === prevAddress`). When `next === null`,
        // always re-emit `accountChanged(null)` + `disconnect` so an account clear that was
        // previously suppressed during a prior in-flight `disconnect()` still disconnects once settled.
        if (!hasPropsAccounts && next !== null && next === prevAddress) return;
        // CRV-FC9-02: Do NOT wipe `activeAccount` on a delayed `change({accounts: []})` that is
        // suppressed by a prior pending `disconnect()` for this provider; wallets that keep
        // `wallet.accounts = []` rely on `activeAccount` to preserve live Session 2.
        const suppressEmptyDuringPriorDisconnect =
          !next && sharedProvider === provider && hasPendingPriorDisconnect(provider, sharedConnectionGen);
        if (!suppressEmptyDuringPriorDisconnect) {
          setActiveAccount(picked);
        }
        for (const fn of [...(eventListeners.get("accountChanged") ?? [])]) fn(next);
        if (!next) {
          for (const fn of [...(eventListeners.get("disconnect") ?? [])]) fn(null);
        }
      });
      if (typeof unsub === "function") changeUnsub = unsub;
    } catch (err) {
      if (changeSubGen === subGen) {
        changeSubGen += 1;
        changeSubscribed = false;
        changeUnsub = null;
      }
      throw err;
    }
  };
  const cleanupChangeSubscriptionIfEmpty = () => {
    for (const set of eventListeners.values()) {
      if (set.size > 0) return;
    }
    if (changeUnsub) {
      const unsub = changeUnsub;
      changeUnsub = null;
      changeSubscribed = false;
      changeSubGen += 1;
      try {
        unsub();
      } catch {
        // Never allow a throwing extension unsubscribe to abort session teardown.
      }
    }
  };
  const provider: SolanaProviderLike = {
    get publicKey() {
      const currentChains = safeWalletChains();
      if (!currentChains.ok || (currentChains.chains.length > 0 && !currentChains.chains.some(isSolanaMainnetChain))) {
        setActiveAccount(null);
        return null;
      }
      const liveAcc = safeWalletAccounts();
      const hasLiveAccounts = liveAcc.ok && liveAcc.accounts.length > 0;
      const picked = hasLiveAccounts ? pickSolanaAccount(liveAcc.accounts) : activeAccount;
      return typeof picked?.address === "string" ? picked.address : null;
    },
    async connect() {
      const preChains = safeWalletChains();
      if (!preChains.ok || (preChains.chains.length > 0 && !preChains.chains.some(isSolanaMainnetChain))) {
        setActiveAccount(null);
        throw new Error("Switch your Solana wallet to Solana Mainnet before connecting.");
      }
      const res = await connectFeat.connect!();
      const postChains = safeWalletChains();
      if (!postChains.ok || (postChains.chains.length > 0 && !postChains.chains.some(isSolanaMainnetChain))) {
        setActiveAccount(null);
        throw new Error("Switch your Solana wallet to Solana Mainnet before connecting.");
      }
      // CRV-FC5-08 / CRV-FC6-06: Treat ANY explicit array `res.accounts` (including empty `[]`) as
      // authoritative; never fall back to stale `wallet.accounts` when the user granted 0 accounts
      // or an off-mainnet account.
      const hasExplicitAccounts = Array.isArray(res?.accounts);
      const liveAcc = safeWalletAccounts();
      const picked = hasExplicitAccounts
        ? pickSolanaAccount(res.accounts)
        : liveAcc.ok
          ? pickSolanaAccount(liveAcc.accounts)
          : null;
      if (hasExplicitAccounts && !picked) {
        setActiveAccount(null);
        if ((res.accounts as readonly WalletStandardAccount[]).length === 0) {
          throw new Error("Wallet did not grant access to any Solana Mainnet account.");
        }
        throw new Error("Switch your Solana wallet to Solana Mainnet before connecting.");
      }
      if (!hasExplicitAccounts && !picked && liveAcc.ok && accountsArrayOffMainnet(liveAcc.accounts)) {
        setActiveAccount(null);
        throw new Error("Switch your Solana wallet to Solana Mainnet before connecting.");
      }
      setActiveAccount(picked);
      // Only ever promoted (CRV-FC10-02): a wallet that has listed live accounts stays reconciled
      // against them, even if `wallet.accounts` is briefly empty at a rapid reconnect.
      hasLiveWalletAccounts = hasLiveWalletAccounts || (liveAcc.ok && pickSolanaAccount(liveAcc.accounts) !== null);
      return {publicKey: picked?.address};
    },
    async disconnect() {
      setActiveAccount(null);
      await disconnectFeat?.disconnect?.();
    },
    ...(signSendFeat && typeof signSendFeat.signAndSendTransaction === "function"
      ? {
        async signAndSendTransaction(tx: Transaction) {
          const currentChains = safeWalletChains();
          if (
            !currentChains.ok ||
            (currentChains.chains.length > 0 && !currentChains.chains.some(isSolanaMainnetChain))
          ) {
            setActiveAccount(null);
            throw new Error("Switch your Solana wallet to Solana Mainnet before signing.");
          }
          const liveAcc = safeWalletAccounts();
          const hasLiveAccounts = liveAcc.ok && liveAcc.accounts.length > 0;
          const account = hasLiveAccounts ? pickSolanaAccount(liveAcc.accounts) : activeAccount;
          if (!account) {
            setActiveAccount(null);
            throw new Error(
              hasLiveAccounts
                ? "Switch your Solana wallet to Solana Mainnet before signing."
                : "Solana wallet is not connected.",
            );
          }
          const chain =
            (Array.isArray(account.chains) ? account.chains.find(isSolanaMainnetChain) : undefined) ??
            currentChains.chains.find(isSolanaMainnetChain) ??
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
      const fn = listener as (...args: unknown[]) => void;
      const alreadyPresent = set.has(fn);
      set.add(fn);
      try {
        ensureChangeSubscription();
      } catch (err) {
        // CRV-FC6-06: Transactional rollback so a throwing `eventsFeat.on("change")` never orphans
        // listeners in `eventListeners` and blocks future `changeUnsub()` cleanup.
        if (!alreadyPresent) {
          set.delete(fn);
          if (set.size === 0) eventListeners.delete(event);
        }
        throw err;
      }
    },
    off(event, listener) {
      const set = eventListeners.get(event);
      if (set) {
        set.delete(listener as (...args: unknown[]) => void);
        cleanupChangeSubscriptionIfEmpty();
      }
    },
  };
  // CRV-FC9-02: Register authoritative live-account reader for post-disconnect reconciliation so
  // wallets that keep `wallet.accounts = []` never falsely tear down Session 2 while wallets that
  // maintain live `wallet.accounts` still reconcile single final clears immediately.
  authoritativeLiveKeyReaders.set(provider, () => {
    const currentChains = safeWalletChains();
    if (!currentChains.ok) {
      setActiveAccount(null);
      throw new Error("Connected Solana wallet chains getter failed.");
    }
    const liveAcc = safeWalletAccounts();
    if (
      (currentChains.chains.length > 0 && !currentChains.chains.some(isSolanaMainnetChain)) ||
      (liveAcc.ok && accountsArrayOffMainnet(liveAcc.accounts))
    ) {
      setActiveAccount(null);
      return {supported: true, liveRaw: null, offMainnet: true};
    }
    // A getter that throws fails closed before anything else is decided (CRV-FC10-02): a wallet that
    // has never listed live accounts must not stay connected because its getter started throwing.
    if (!liveAcc.ok) {
      setActiveAccount(null);
      throw new Error("Connected Solana wallet accounts getter failed.");
    }
    if (!hasLiveWalletAccounts) {
      return {supported: false, liveRaw: null};
    }
    const livePicked = pickSolanaAccount(liveAcc.accounts);
    const liveRaw = typeof livePicked?.address === "string" ? livePicked.address : null;
    setActiveAccount(livePicked);
    return {supported: true, liveRaw};
  });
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
          let chains: string[] = [];
          try {
            chains = Array.isArray(wallet.chains) ? wallet.chains.filter((c): c is string => typeof c === "string") : [];
          } catch {
            chains = [];
          }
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
/** Strictly monotonic allocator for session generations; never rolls back on failed listener attach (CRV-FC7-05). */
let sharedConnectionSeq = 0;
type AuthoritativeLiveKeyRead = {
  supported: boolean;
  liveRaw: string | null;
  offMainnet?: boolean;
};

/** Authoritative live-key readers registered by Wallet Standard adapters (CRV-FC9-02). */
const authoritativeLiveKeyReaders = new WeakMap<SolanaProviderLike, () => AuthoritativeLiveKeyRead>();
/** Whether the active legacy provider exposed a live non-empty `provider.publicKey` at connect (CRV-FC9-02). */
let sharedProviderExposesLiveKey = false;
/** Pending extension disconnect() tokens tagged by originating session generation (CRV-FC5-11). */
const pendingDisconnectGens = new WeakMap<SolanaProviderLike, Set<number>>();
const storeSubscribers = new Set<() => void>();

function hasPendingPriorDisconnect(provider: SolanaProviderLike, connectionGen: number): boolean {
  const gens = pendingDisconnectGens.get(provider);
  if (!gens || gens.size === 0) return false;
  for (const g of gens) {
    if (g < connectionGen) return true;
  }
  return false;
}

function emitShared(): void {
  for (const fn of storeSubscribers) fn();
}

function setShared(patch: Partial<SharedWalletSnapshot>): void {
  sharedState = {...sharedState, ...patch};
  emitShared();
}

function clearSharedListeners(): void {
  const cleanup = sharedCleanup;
  sharedCleanup = null;
  if (!cleanup) return;
  try {
    cleanup();
  } catch {
    // CRV-FC5-08: Never allow a throwing wallet `off`/`removeListener` to abort session teardown.
  }
}

function clearActiveSession(error: string | null = null, clearConnecting = false): void {
  sharedProvider = null;
  sharedProviderExposesLiveKey = false;
  sharedConnectionGen = ++sharedConnectionSeq;
  try {
    clearSharedListeners();
  } finally {
    setShared({
      walletPubkey: null,
      usdcAta: null,
      providerName: null,
      ...(clearConnecting ? {connecting: false} : {}),
      error,
    });
  }
}

function resetSharedConnection(error: string | null = null): void {
  clearActiveSession(error, true);
}

function attachSharedListeners(provider: SolanaProviderLike, connectionGen: number): () => void {
  if (typeof provider.on !== "function") return () => undefined;
  const onAccountChanged = (nextKey?: SolanaPublicKeyLike | null) => {
    if (sharedProvider !== provider || sharedConnectionGen !== connectionGen) return;
    try {
      const raw = readPubkeyString(nextKey);
      if (!raw) {
        // CRV-FC2-10 / CRV-FC5-11: Ignore delayed Wallet Standard `change({accounts: []})` -> `accountChanged(null)`
        // emitted by an earlier in-flight disconnect() on the same provider (tagged with `originGen < connectionGen`).
        if (hasPendingPriorDisconnect(provider, connectionGen)) return;
        clearActiveSession(null, false);
        return;
      }
      const validated = solanaPubkey(raw, "wallet");
      const derivedAta = deriveSolanaUsdcAta(validated);
      if (!sharedProviderExposesLiveKey && !authoritativeLiveKeyReaders.has(provider)) {
        try {
          if (readPubkeyString(provider.publicKey)) sharedProviderExposesLiveKey = true;
        } catch {
          // Ignore throwing extension publicKey getter on accountChanged.
        }
      }
      setShared({walletPubkey: validated, usdcAta: derivedAta, error: null});
    } catch {
      clearActiveSession("Connected Solana wallet switched to an invalid public key.", false);
    }
  };
  const onDisconnect = () => {
    if (sharedProvider !== provider || sharedConnectionGen !== connectionGen) return;
    // CRV-FC-14 / CRV-FC2-10 / CRV-FC5-11: Ignore a delayed disconnect event emitted by an earlier in-flight disconnect().
    if (hasPendingPriorDisconnect(provider, connectionGen)) return;
    clearActiveSession(null, false);
  };
  const onOffMainnet = () => {
    // CRV-FC3-08: A Wallet Standard switch off Solana Mainnet (e.g. `solana:devnet`) MUST NEVER
    // be absorbed by `pendingDisconnectGens`, even if a prior extension disconnect() hung.
    if (sharedProvider !== provider || sharedConnectionGen !== connectionGen) return;
    clearActiveSession("Solana wallet switched off Mainnet. Reconnect on Solana Mainnet.", false);
  };
  type SharedProviderEvent = "accountChanged" | "disconnect" | "offMainnet";
  // CRV-FC6-06: Transactional attachment — if any `provider.on(...)` throws, roll back all
  // listeners already attached during this attempt before rethrowing.
  const entries: ReadonlyArray<readonly [SharedProviderEvent, (...args: unknown[]) => void]> = [
    ["accountChanged", onAccountChanged as (...args: unknown[]) => void],
    ["disconnect", onDisconnect],
    ["offMainnet", onOffMainnet],
  ];
  const attached: Array<readonly [SharedProviderEvent, (...args: unknown[]) => void]> = [];
  const detachEntries = (list: ReadonlyArray<readonly [SharedProviderEvent, (...args: unknown[]) => void]>) => {
    for (const [ev, handler] of list) {
      let detached = false;
      if (typeof provider.off === "function") {
        try {
          provider.off(ev, handler);
          detached = true;
        } catch {
          // CRV-FC7-05: Fall back to `removeListener` if `off` throws.
        }
      }
      if (!detached && typeof provider.removeListener === "function" && provider.removeListener !== provider.off) {
        try {
          provider.removeListener(ev, handler);
        } catch {
          // Continue detaching remaining listeners even if one extension call throws.
        }
      }
    }
  };
  try {
    for (const [ev, handler] of entries) {
      // CRV-FC7-05: Record before invoking `provider.on` so a provider that registers the
      // listener and then throws still receives rollback teardown.
      attached.push([ev, handler]);
      provider.on(ev, handler);
    }
  } catch (err) {
    detachEntries(attached);
    throw err;
  }
  return () => detachEntries(attached);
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
      let providerLiveKey: string | null = null;
      try {
        providerLiveKey = readPubkeyString(detected.provider.publicKey);
      } catch {
        providerLiveKey = null;
      }
      const rawKey =
        res && typeof res === "object" && res.publicKey === null
          ? null
          : (readPubkeyString(res?.publicKey) ?? providerLiveKey);
      if (!rawKey) throw new Error("Wallet did not return a public key.");
      const validated = solanaPubkey(rawKey, "wallet");
      const derivedAta = deriveSolanaUsdcAta(validated);
      // CRV-FC6-06 / CRV-FC7-05: Allocate a permanently unique generation from `sharedConnectionSeq`
      // and attach listeners transactionally BEFORE committing `sharedProvider` / `sharedConnectionGen`
      // so a throwing legacy `on(...)` on a provider without `off`/`removeListener` permanently burns
      // the leaked listener's generation token.
      const nextConnectionGen = ++sharedConnectionSeq;
      const nextCleanup = attachSharedListeners(detected.provider, nextConnectionGen);
      clearSharedListeners();
      sharedConnectionGen = nextConnectionGen;
      sharedProvider = detected.provider;
      sharedProviderExposesLiveKey = !authoritativeLiveKeyReaders.has(detected.provider) && Boolean(providerLiveKey);
      sharedCleanup = nextCleanup;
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
    const originGen = sharedConnectionGen;
    resetSharedConnection(null);
    if (!target) return;
    let gens = pendingDisconnectGens.get(target);
    if (!gens) {
      gens = new Set<number>();
      pendingDisconnectGens.set(target, gens);
    }
    gens.add(originGen);
    let released = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const releasePending = () => {
      if (released) return;
      released = true;
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      const activeGens = pendingDisconnectGens.get(target);
      activeGens?.delete(originGen);
      if (activeGens && activeGens.size === 0) pendingDisconnectGens.delete(target);
      // CRV-FC8-07 / CRV-FC9-02: Once no earlier disconnect tokens remain for the active session,
      // reconcile live wallet state ONLY when the provider actually exposes authoritative live state
      // (avoiding CRV-FC2-10 regressions on `wallet.accounts = []` Wallet Standard wallets or legacy
      // providers whose `publicKey` stays `null` at connect), while catching `publicKey = undefined`
      // clears and guarding throwing `publicKey` / `toBase58()` getters inside `try/catch`.
      if (
        sharedProvider === target &&
        sharedConnectionGen > originGen &&
        !hasPendingPriorDisconnect(target, sharedConnectionGen)
      ) {
        try {
          const authoritativeReader = authoritativeLiveKeyReaders.get(target);
          let shouldReconcile = false;
          let liveRaw: string | null = null;
          let offMainnet = false;
          if (authoritativeReader) {
            const liveRes = authoritativeReader();
            shouldReconcile = liveRes.supported;
            liveRaw = liveRes.liveRaw;
            offMainnet = Boolean(liveRes.offMainnet);
          } else if (sharedProviderExposesLiveKey) {
            shouldReconcile = true;
            liveRaw = readPubkeyString(target.publicKey);
          }
          if (shouldReconcile) {
            if (offMainnet) {
              clearActiveSession("Solana wallet switched off Mainnet. Reconnect on Solana Mainnet.", false);
            } else if (!liveRaw) {
              clearActiveSession(null, false);
            } else {
              const validated = solanaPubkey(liveRaw, "wallet");
              if (validated !== sharedState.walletPubkey) {
                const derivedAta = deriveSolanaUsdcAta(validated);
                setShared({walletPubkey: validated, usdcAta: derivedAta, error: null});
              }
            }
          }
        } catch {
          clearActiveSession("Connected Solana wallet switched to an invalid public key.", false);
        }
      }
    };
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
      // CRV-FC5-11: Release the session-tagged disconnect suppression token when `disconnectPromise`
      // actually settles (or after a bounded post-timeout grace window if the extension hangs forever).
      let timedOut = false;
      void disconnectPromise.then(
        () => {
          if (timedOut) releasePending();
        },
        () => {
          if (timedOut) releasePending();
        },
      );
      await Promise.race([
        disconnectPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, 1_500);
        }),
      ]);
      if (timedOut) {
        graceTimer = setTimeout(releasePending, 5_000);
      } else {
        releasePending();
      }
    } catch {
      releasePending();
      // Local state is already cleared even if provider disconnect throws.
    } finally {
      if (timer !== null) clearTimeout(timer);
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
