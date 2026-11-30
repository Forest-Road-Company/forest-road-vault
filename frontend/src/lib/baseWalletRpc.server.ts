/** The request rule of `/api/base/rpc`, the read RPC of a WalletConnect session's Base mainnet namespace (WEB-A01). */

/** The universal provider answers `eth_chainId` itself and forwards only what its session cannot: in these flows, the
 *  alignment probe's `eth_blockNumber` and `eth_getBlockByNumber(tag, false)` (`rpcAlignment.ts`). Nothing else. */
export const BASE_WALLET_RPC_METHODS = ["eth_blockNumber", "eth_getBlockByNumber"] as const;
export type BaseWalletRpcId = string | number | null;
export type BaseWalletRpcCall = {id: BaseWalletRpcId; method: typeof BASE_WALLET_RPC_METHODS[number]; params: readonly unknown[]};
export type BaseWalletRpcRefusal = {id: BaseWalletRpcId; error: {code: number; message: string}};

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
  if (v.method === "eth_getBlockByNumber" && params.length === 2 && params[1] === false && typeof tag === "string"
    && (tag === "latest" || /^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/.test(tag))) return {id, method: "eth_getBlockByNumber", params: [tag, false]};
  return {id, error: {code: -32601, message: "Method not available."}};
}
