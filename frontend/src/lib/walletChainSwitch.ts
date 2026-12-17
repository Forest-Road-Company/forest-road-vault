"use client";

import {toHex} from "viem";
import {getBridgeNetwork} from "@/lib/bscNetworks";
import {parseRpcQuantity, type RpcRequest} from "@/lib/rpcAlignment";
import {isWalletRefusal} from "@/lib/walletRefusal";

const BASE_CHAIN_ID = 8453;
const BASE_EXPLORER_URL = "https://basescan.org";
export const DEFAULT_WALLET_SWITCH_TIMEOUT_MS = 20_000;

export type EvmSurfaceNetwork = "ethereum" | "bsc" | "base";

export type WalletSwitchProvider = {
  request: RpcRequest;
};

export type WalletSwitchResult =
  | {ok: true; switched: boolean}
  | {ok: false; message: string};

function parseWalletChainId(value: unknown): bigint | null {
  return parseRpcQuantity(
    typeof value === "string" && /^0X[0-9a-fA-F]+$/.test(value) ? `0x${value.slice(2)}` : value,
  );
}

function errorHasCode4902(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const e = current as {
      code?: unknown;
      cause?: unknown;
      error?: unknown;
      data?: {code?: unknown; originalError?: unknown};
    };
    if (e.code === 4902 || e.code === "4902" || e.data?.code === 4902 || e.data?.code === "4902") {
      return true;
    }
    current = e.cause ?? e.error ?? e.data?.originalError;
  }
  return false;
}

function configuredEthereumChainId(): number | null {
  const raw = process.env.NEXT_PUBLIC_CHAIN_ID?.trim();
  if (!raw) return null;
  const parsed = Number(raw);
  if (parsed === 1 || parsed === 11155111 || parsed === 31337) return parsed;
  return null;
}

export function targetChainIdForNetwork(target: EvmSurfaceNetwork): number {
  const bridge = getBridgeNetwork();
  if (target === "bsc") return bridge.bscChainId;
  if (target === "base") return BASE_CHAIN_ID;
  return configuredEthereumChainId() ?? bridge.ethereumChainId;
}

export function networkLabelForSwitch(target: EvmSurfaceNetwork): string {
  const bridge = getBridgeNetwork();
  if (target === "bsc") return bridge.bscLabel;
  if (target === "base") return "Base";
  const ethId = configuredEthereumChainId();
  if (ethId === 31337) return process.env.NEXT_PUBLIC_NETWORK_NAME?.trim() || "local Sepolia fork";
  if (ethId === 11155111) return "Sepolia testnet";
  if (ethId === 1) return "Ethereum mainnet";
  return bridge.testnet ? "Sepolia testnet" : "Ethereum mainnet";
}

function addChainParamsForNetwork(target: EvmSurfaceNetwork): Record<string, unknown> | null {
  const bridge = getBridgeNetwork();
  if (target === "base") {
    return {
      chainId: toHex(BASE_CHAIN_ID),
      chainName: "Base",
      nativeCurrency: {name: "Ether", symbol: "ETH", decimals: 18},
      rpcUrls: ["https://mainnet.base.org"],
      blockExplorerUrls: [BASE_EXPLORER_URL],
    };
  }
  if (target === "bsc" && !bridge.testnet) {
    return {
      chainId: toHex(bridge.bscChainId),
      chainName: "BNB Smart Chain",
      nativeCurrency: {name: "BNB", symbol: "BNB", decimals: 18},
      rpcUrls: ["https://bsc-dataseed.binance.org"],
      blockExplorerUrls: [bridge.bscExplorer],
    };
  }
  return null;
}

export async function switchProviderToNetwork(
  provider: WalletSwitchProvider,
  target: EvmSurfaceNetwork,
  signal?: {aborted: boolean},
): Promise<void> {
  const expectedId = targetChainIdForNetwork(target);
  const label = networkLabelForSwitch(target);
  const hexChainId = toHex(expectedId);
  try {
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{chainId: hexChainId}],
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    const addParams = errorHasCode4902(err) ? addChainParamsForNetwork(target) : null;
    if (addParams) {
      await provider.request({
        method: "wallet_addEthereumChain",
        params: [addParams],
      });
      if (signal?.aborted) return;
      try {
        await provider.request({
          method: "wallet_switchEthereumChain",
          params: [{chainId: hexChainId}],
        });
      } catch {
        // Verify active chain below.
      }
      if (signal?.aborted) return;
      const activeAfterAdd = parseWalletChainId(await provider.request({method: "eth_chainId"}));
      if (activeAfterAdd !== BigInt(expectedId)) {
        throw new Error(`${label} was added to your wallet. Switch to ${label} (${expectedId}) to continue.`);
      }
      return;
    }
    throw err;
  }
  if (signal?.aborted) return;
  const active = parseWalletChainId(await provider.request({method: "eth_chainId"}));
  if (active !== BigInt(expectedId)) {
    throw new Error(`The wallet did not switch to ${label}.`);
  }
}

export function formatSwitchError(error: unknown, target: EvmSurfaceNetwork): string {
  if (isWalletRefusal(error)) {
    return `Network switch to ${networkLabelForSwitch(target)} was cancelled in your wallet.`;
  }
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null && "message" in error && typeof (error as {message?: unknown}).message === "string"
        ? (error as {message: string}).message
        : "";
  const firstLine = (raw.split("\n")[0]?.replace(/https?:\/\/\S+/gi, "[rpc]").trim() ?? "").replace(/\.+$/, "");
  if (firstLine && firstLine.length <= 180) {
    return `Switch failed: ${firstLine}. Switch to ${networkLabelForSwitch(target)} manually in your wallet.`;
  }
  return `Could not switch networks automatically. Switch to ${networkLabelForSwitch(target)} manually in your wallet.`;
}

async function withSwitchTimeout<T>(
  promise: Promise<T> | T,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<T> {
  if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) {
    return await promise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(new Error("Wallet network switch timed out"));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export type TabSwitchRun = (
  target: EvmSurfaceNetwork,
  options?: {forceSwitch?: boolean},
) => Promise<WalletSwitchResult>;

export type TabSwitchController = {
  /** Re-enables the controller on mount (safe under React StrictMode double-mount). */
  activate: () => void;
  /** Invalidates in-flight error callbacks and clears any queued follow-up switch. */
  cancel: () => void;
  /** Disposes the controller on component unmount. */
  dispose: () => void;
  /**
   * Notifies the controller that wagmi observed a new active chain ID, without wiping
   * an intentional queued follow-up (e.g., A -> B -> A) when intermediate switch B lands.
   */
  notifyChainObserved: (chainId: number | undefined) => void;
  /**
   * Notifies the controller that Ethereum wallet-chain alignment succeeded (`chainOk === true`),
   * silencing any stale Ethereum error without disturbing active Base/BSC switches.
   */
  notifyEthereumAligned: () => void;
  /** Requests a network switch, serializing concurrent clicks and keeping only the latest target. */
  request: (
    target: EvmSurfaceNetwork,
    getRun: () => TabSwitchRun | null,
    onError: (message: string, target: EvmSurfaceNetwork) => void,
    immediateRun?: TabSwitchRun | null,
  ) => void;
};

/**
 * Serializes rapid EVM network tab clicks so an in-flight wallet prompt never triggers
 * overlapping `-32002` requests, never leaks stale rejection errors onto a newly selected
 * tab (including Solana or read-only tabs), and follows up with the latest requested tab
 * once the active prompt settles (passing `forceSwitch: true` when the intermediate switch
 * actually changed chains so a stale pre-render `chainId` never skips the return switch).
 */
export function createTabSwitchController(): TabSwitchController {
  let seq = 0;
  let inFlight = false;
  let disposed = false;
  let activeTarget: EvmSurfaceNetwork | null = null;
  let lastSettledTarget: EvmSurfaceNetwork | null = null;
  let activeRunSeq = 0;
  let activeOnError: ((message: string, target: EvmSurfaceNetwork) => void) | null = null;
  let queued: {
    target: EvmSurfaceNetwork;
    getRun: () => TabSwitchRun | null;
    onError: (message: string, target: EvmSurfaceNetwork) => void;
  } | null = null;

  const start = (
    target: EvmSurfaceNetwork,
    getRun: () => TabSwitchRun | null,
    onError: (message: string, target: EvmSurfaceNetwork) => void,
    runSeq: number,
    options?: {forceSwitch?: boolean},
    immediateRun?: TabSwitchRun | null,
  ) => {
    if (disposed) return;
    const run = immediateRun ?? getRun();
    if (!run) return;
    inFlight = true;
    activeTarget = target;
    activeRunSeq = runSeq;
    activeOnError = onError;
    let settledOk = false;
    let settledSwitched = false;
    let promise: Promise<WalletSwitchResult>;
    try {
      promise = Promise.resolve(options ? run(target, options) : run(target));
    } catch {
      inFlight = false;
      activeTarget = null;
      activeOnError = null;
      return;
    }
    void promise
      .then((result) => {
        settledOk = result.ok;
        settledSwitched = result.ok && result.switched;
        if (disposed || seq !== activeRunSeq) return;
        if (!result.ok) activeOnError?.(result.message, target);
      })
      .catch(() => {
        // Defensive: requestWalletNetworkSwitch never rejects, but keep the lock safe anyway.
      })
      .finally(() => {
        const finishedTarget = target;
        inFlight = false;
        activeTarget = null;
        activeOnError = null;
        if (disposed) {
          queued = null;
          lastSettledTarget = null;
          return;
        }
        const next = queued;
        queued = null;
        if (!next) {
          lastSettledTarget = null;
          return;
        }
        if (settledOk && next.target === finishedTarget) {
          lastSettledTarget = null;
          return;
        }
        const followUpForce = settledSwitched && next.target !== finishedTarget;
        lastSettledTarget = followUpForce ? finishedTarget : null;
        start(next.target, next.getRun, next.onError, seq, followUpForce ? {forceSwitch: true} : undefined);
      });
  };

  return {
    activate() {
      disposed = false;
    },
    cancel() {
      seq += 1;
      queued = null;
      activeOnError = null;
      lastSettledTarget = null;
    },
    dispose() {
      disposed = true;
      seq += 1;
      queued = null;
      activeOnError = null;
      lastSettledTarget = null;
    },
    notifyChainObserved(chainId) {
      if (disposed || !inFlight) {
        lastSettledTarget = null;
        return;
      }
      if (chainId === undefined) return;
      if (lastSettledTarget !== null && chainId === targetChainIdForNetwork(lastSettledTarget)) {
        // Ignore the delayed chainChanged event from an intermediate switch that just handed off.
        lastSettledTarget = null;
        return;
      }
      if (activeTarget !== null && chainId === targetChainIdForNetwork(activeTarget)) {
        // Wallet arrived on activeTarget (either from our own prompt or manually). Preserve any
        // queued follow-up switch (e.g. A -> B -> A), and silence late timeout errors if idle.
        if (queued === null) {
          activeOnError = null;
        }
        return;
      }
      // User manually switched to a different chain while no follow-up is queued: silence stale error.
      if (queued === null) {
        activeOnError = null;
      }
    },
    notifyEthereumAligned() {
      if (disposed || !inFlight) return;
      if (activeTarget === "ethereum" && queued === null) {
        activeOnError = null;
      }
    },
    request(target, getRun, onError, immediateRun) {
      if (disposed) return;
      lastSettledTarget = null;
      if (inFlight && activeTarget === target) {
        // Already prompting for this exact target: clear any intermediate queued target and
        // keep this target's error handler active without queueing a duplicate prompt.
        queued = null;
        seq += 1;
        activeRunSeq = seq;
        activeOnError = onError;
        return;
      }
      seq += 1;
      const runSeq = seq;
      if (inFlight) {
        queued = {target, getRun, onError};
        return;
      }
      queued = null;
      start(target, getRun, onError, runSeq, undefined, immediateRun);
    },
  };
}

async function resolveProvider(
  connector?: {getProvider?: () => Promise<unknown>},
  walletClient?: {transport?: {request?: RpcRequest}},
): Promise<WalletSwitchProvider | null> {
  if (connector && typeof connector.getProvider === "function") {
    const provider = await connector.getProvider().catch(() => null);
    if (
      provider &&
      typeof provider === "object" &&
      "request" in provider &&
      typeof (provider as {request?: unknown}).request === "function"
    ) {
      return provider as WalletSwitchProvider;
    }
  }
  const request = walletClient?.transport?.request;
  if (typeof request === "function") {
    return {request};
  }
  return null;
}

/**
 * Prompts a connected wallet to switch onto the target EVM network if it is currently on a
 * different chain. Never throws unhandled rejections, never prompts disconnected visitors,
 * and no-ops cleanly when no wallet provider is available.
 */
export async function requestWalletNetworkSwitch(args: {
  target: EvmSurfaceNetwork;
  isConnected?: boolean;
  currentChainId?: number;
  forceSwitch?: boolean;
  connector?: {getProvider?: () => Promise<unknown>};
  walletClient?: {transport?: {request?: RpcRequest}};
  switchEthereumChain?: () => void | Promise<void>;
  onSwitched?: () => void;
  timeoutMs?: number;
}): Promise<WalletSwitchResult> {
  if (!args.isConnected) return {ok: true, switched: false};
  const targetChainId = targetChainIdForNetwork(args.target);
  if (!args.forceSwitch && args.currentChainId === targetChainId) {
    return {ok: true, switched: false};
  }
  const timeoutMs = args.timeoutMs ?? DEFAULT_WALLET_SWITCH_TIMEOUT_MS;
  try {
    if (args.target === "ethereum" && args.switchEthereumChain) {
      await withSwitchTimeout(args.switchEthereumChain(), timeoutMs);
      args.onSwitched?.();
      return {ok: true, switched: true};
    }
    const provider = await withSwitchTimeout(resolveProvider(args.connector, args.walletClient), timeoutMs);
    if (!provider) return {ok: true, switched: false};
    const abortSignal = {aborted: false};
    await withSwitchTimeout(switchProviderToNetwork(provider, args.target, abortSignal), timeoutMs, () => {
      abortSignal.aborted = true;
    });
    args.onSwitched?.();
    return {ok: true, switched: true};
  } catch (error) {
    return {ok: false, message: formatSwitchError(error, args.target)};
  }
}
