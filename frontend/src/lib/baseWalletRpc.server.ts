/**
 * Request validators for `/api/base/rpc` (WalletConnect head-only Base namespace RPC, WEB-A01)
 * and `/api/base/read` (allowlisted Base contract/receipt read proxy for browser & WalletConnect flows).
 */
import type {Address} from "viem";
import {BASE_BRIDGE} from "./baseBridge";

/** The universal provider answers `eth_chainId` itself and forwards only what its session cannot: in these flows, the
 *  alignment probe's `eth_blockNumber` and `eth_getBlockByNumber(tag, false)` (`rpcAlignment.ts`). Nothing else. */
export const BASE_WALLET_RPC_METHODS = ["eth_blockNumber", "eth_getBlockByNumber"] as const;
export type BaseWalletRpcId = string | number | null;
export type BaseWalletRpcCall = {id: BaseWalletRpcId; method: typeof BASE_WALLET_RPC_METHODS[number]; params: readonly unknown[]};
export type BaseWalletRpcRefusal = {id: BaseWalletRpcId; error: {code: number; message: string}};

/** Minimum Base mainnet block accepted for explicit hex block queries (blocks expensive pre-deployment archive scans). */
export const BASE_RPC_MIN_HISTORY_BLOCK = 25_000_000n;

function isValidBaseBlockTag(tag: unknown): boolean {
  if (typeof tag !== "string") return false;
  if (tag === "latest") return true;
  if (!/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/.test(tag)) return false;
  try {
    return BigInt(tag) >= BASE_RPC_MIN_HISTORY_BLOCK;
  } catch {
    return false;
  }
}

/** One JSON-RPC 2.0 request for one of the two served methods, or the JSON-RPC error to answer (fixed text only). */
export function validateBaseWalletRpc(value: unknown): BaseWalletRpcCall | BaseWalletRpcRefusal {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {id: null, error: {code: -32600, message: "Invalid request."}};
  const v = value as Record<string, unknown>;
  const id: BaseWalletRpcId = (typeof v.id === "string" && v.id.length <= 128) || (typeof v.id === "number" && Number.isSafeInteger(v.id)) || v.id === null ? v.id as BaseWalletRpcId : null;
  if (v.jsonrpc !== "2.0" || typeof v.method !== "string" || (v.params !== undefined && !Array.isArray(v.params)) || id !== v.id) {
    return {id, error: {code: -32600, message: "Invalid request."}};
  }
  const params = (v.params ?? []) as unknown[];
  if (v.method === "eth_blockNumber" && params.length === 0) return {id, method: "eth_blockNumber", params: []};
  const tag = params[0];
  if (v.method === "eth_getBlockByNumber" && params.length === 2 && params[1] === false && isValidBaseBlockTag(tag)) {
    return {id, method: "eth_getBlockByNumber", params: [tag, false]};
  }
  return {id, error: {code: -32601, message: "Method not available."}};
}

/**
 * Strict allowlist validator for `POST /api/base/read` (mirroring `validateBscReadRequest`).
 * Permits only public Base balance/EOA/receipt/head reads and `eth_call` targeting explicitly
 * allowlisted protocol contracts (`loadBaseReadTargets`), never an arbitrary Base RPC relay.
 */
export function validateBaseReadRequest(
  value: unknown,
  allowedTargets: readonly Address[],
): {method: string; params: readonly unknown[]} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Base read request.");
  }
  const v = value as {method?: unknown; params?: unknown};
  if (!Array.isArray(v.params)) throw new Error("Invalid Base read parameters.");
  const p = v.params;
  if (v.method === "eth_chainId" && p.length === 0) return {method: v.method, params: p};
  if (v.method === "eth_blockNumber" && p.length === 0) return {method: v.method, params: p};
  if (
    (v.method === "eth_getTransactionReceipt" || v.method === "eth_getTransactionByHash") &&
    p.length === 1 &&
    typeof p[0] === "string" &&
    /^0x[0-9a-fA-F]{64}$/.test(p[0])
  ) {
    return {method: v.method, params: p};
  }
  if (v.method === "eth_getBlockByNumber" && p.length === 2 && isValidBaseBlockTag(p[0]) && p[1] === false) {
    return {method: v.method, params: p};
  }
  if (
    v.method === "eth_getBlockByHash" &&
    p.length === 2 &&
    typeof p[0] === "string" &&
    /^0x[0-9a-fA-F]{64}$/.test(p[0]) &&
    p[1] === false
  ) {
    return {method: v.method, params: p};
  }
  if (
    (v.method === "eth_getBalance" || v.method === "eth_getCode") &&
    p.length === 2 &&
    typeof p[0] === "string" &&
    /^0x[0-9a-fA-F]{40}$/.test(p[0]) &&
    isValidBaseBlockTag(p[1])
  ) {
    return {method: v.method, params: p};
  }
  if (
    v.method === "eth_getTransactionCount" &&
    p.length === 2 &&
    typeof p[0] === "string" &&
    /^0x[0-9a-fA-F]{40}$/.test(p[0]) &&
    (p[1] === "latest" || p[1] === "pending")
  ) {
    return {method: v.method, params: p};
  }
  if (v.method === "eth_call" && p.length === 2 && p[0] && typeof p[0] === "object" && !Array.isArray(p[0]) && isValidBaseBlockTag(p[1])) {
    const call = p[0] as Record<string, unknown>;
    const allowed = new Set(allowedTargets.map((a) => a.toLowerCase()));
    const keys = Object.keys(call);
    const isMessageTransmitter =
      typeof call.to === "string" && call.to.toLowerCase() === BASE_BRIDGE.messageTransmitterV2.toLowerCase();
    // Circle CCTP V2 `receiveMessage(bytes message, bytes attestation)` allows up to 4 KiB attestations (~10 KiB hex).
    const maxDataHex = isMessageTransmitter ? 10_240 : 4_096;
    if (
      keys.every((k) => k === "to" || k === "data" || k === "from" || k === "value") &&
      typeof call.to === "string" &&
      allowed.has(call.to.toLowerCase()) &&
      typeof call.data === "string" &&
      call.data.length >= 10 &&
      call.data.length <= 2 + maxDataHex &&
      /^0x[0-9a-fA-F]+$/.test(call.data) &&
      (call.data.length - 2) % 2 === 0 &&
      (call.value === undefined || (typeof call.value === "string" && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(call.value))) &&
      (call.from === undefined || (typeof call.from === "string" && /^0x[0-9a-fA-F]{40}$/.test(call.from)))
    ) {
      return {method: v.method, params: p};
    }
  }
  throw new Error("This Base read method is not available.");
}
