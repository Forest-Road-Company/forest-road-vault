"use client";

import {toHex} from "viem";
import {getBridgeNetwork} from "@/lib/bscNetworks";
import {parseRpcQuantity, type RpcRequest} from "@/lib/rpcAlignment";
import {isWalletRefusal} from "@/lib/walletRefusal";

const BASE_CHAIN_ID = 8453;
const BASE_EXPLORER_URL = "https://basescan.org";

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
    const addParams = errorHasCode4902(err) ? addChainParamsForNetwork(target) : null;
    if (addParams) {
      await provider.request({
        method: "wallet_addEthereumChain",
        params: [addParams],
      });
      try {
        await provider.request({
          method: "wallet_switchEthereumChain",
          params: [{chainId: hexChainId}],
        });
      } catch {
        // Verify active chain below.
      }
      const activeAfterAdd = parseWalletChainId(await provider.request({method: "eth_chainId"}));
      if (activeAfterAdd !== BigInt(expectedId)) {
        throw new Error(`${label} was added to your wallet. Switch to ${label} (${expectedId}) to continue.`);
      }
      return;
    }
    throw err;
  }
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
  const firstLine = raw.split("\n")[0]?.replace(/https?:\/\/\S+/gi, "[rpc]").trim() ?? "";
  if (firstLine && firstLine.length <= 180) {
    return `Switch failed: ${firstLine}. Switch to ${networkLabelForSwitch(target)} manually in your wallet.`;
  }
  return `Could not switch networks automatically. Switch to ${networkLabelForSwitch(target)} manually in your wallet.`;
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
}): Promise<WalletSwitchResult> {
  if (!args.isConnected) return {ok: true, switched: false};
  const targetChainId = targetChainIdForNetwork(args.target);
  if (!args.forceSwitch && args.currentChainId === targetChainId) {
    return {ok: true, switched: false};
  }
  try {
    if (args.target === "ethereum" && args.switchEthereumChain) {
      await args.switchEthereumChain();
      args.onSwitched?.();
      return {ok: true, switched: true};
    }
    const provider = await resolveProvider(args.connector, args.walletClient);
    if (!provider) return {ok: true, switched: false};
    await switchProviderToNetwork(provider, args.target);
    args.onSwitched?.();
    return {ok: true, switched: true};
  } catch (error) {
    return {ok: false, message: formatSwitchError(error, args.target)};
  }
}
