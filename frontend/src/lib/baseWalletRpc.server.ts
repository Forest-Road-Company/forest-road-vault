/**
 * Request validators for `/api/base/rpc` (WalletConnect head-only Base namespace RPC, WEB-A01)
 * and `/api/base/read` (allowlisted Base contract/receipt read proxy for browser & WalletConnect flows).
 */
import {decodeFunctionData, parseAbi, toFunctionSelector, type Address, type Hex} from "viem";
import {BASE_BRIDGE} from "./baseBridge";

export const BASE_READ_MIN_CALL_GAS = 21_000n;
export const BASE_READ_MAX_CALL_GAS = 5_000_000n;
const BASE_READ_DEFAULT_CALL_GAS_HEX = `0x${BASE_READ_MAX_CALL_GAS.toString(16)}`;
const DEPOSIT_FOR_BURN_WITH_HOOK_SELECTOR = toFunctionSelector(
  "depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)",
).toLowerCase();
const TOKEN_MESSENGER_BURN_ABI = parseAbi([
  "function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)",
]);

function selectorSet(signatures: readonly string[]): ReadonlySet<string> {
  return new Set(signatures.map((sig) => toFunctionSelector(sig).toLowerCase()));
}

/**
 * Per-role 4-byte function selector allowlists for `POST /api/base/read` (`CRV-WEB-06`).
 * Strictly excludes Morpho Blue callback methods (`flashLoan`, `supply`, `supplyCollateral`, `repay`,
 * `liquidate`) and Base USDC EIP-1271 signature methods (`permit`, `transferWithAuthorization`,
 * `receiveWithAuthorization`) so allowlisted contracts cannot invoke attacker-supplied `call.from` callbacks.
 */
export const BASE_READ_SELECTORS = {
  usdc: selectorSet([
    "balanceOf(address)",
    "allowance(address,address)",
    "approve(address,uint256)",
  ]),
  tokenMessengerV2: selectorSet([
    "depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)",
    "localMessageTransmitter()",
  ]),
  messageTransmitterV2: selectorSet([
    "receiveMessage(bytes,bytes)",
    "usedNonces(bytes32)",
    "localDomain()",
  ]),
  morphoBlue: selectorSet([
    "idToMarketParams(bytes32)",
    "market(bytes32)",
    "position(bytes32,address)",
  ]),
  irm: selectorSet([
    "borrowRateView((address,address,address,address,uint256),(uint128,uint128,uint128,uint128,uint128,uint128))",
  ]),
  oft: selectorSet([
    "balanceOf(address)",
    "allowance(address,address)",
    "approve(address,uint256)",
    "enforcedOptions(uint32,uint16)",
    "send((uint32,bytes32,uint256,uint256,bytes,bytes,bytes),(uint256,uint256),address)",
  ]),
  curvePool: selectorSet([
    "exchange(int128,int128,uint256,uint256,address)",
    "get_dy(int128,int128,uint256)",
    "balances(uint256)",
    "coins(uint256)",
    "stored_rates()",
  ]),
  curveAdapter: selectorSet([
    "rateStatus()",
    "getRate()",
    "feed()",
    "maxStaleness()",
  ]),
  oracle: selectorSet([
    "price()",
    "rateFeed()",
    "maxStaleness()",
    "rate()",
    "getRate()",
    "latestRate()",
  ]),
} as const;

const CANONICAL_SELECTORS_BY_ADDRESS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [BASE_BRIDGE.baseUsdc.toLowerCase(), BASE_READ_SELECTORS.usdc],
  [BASE_BRIDGE.tokenMessengerV2.toLowerCase(), BASE_READ_SELECTORS.tokenMessengerV2],
  [BASE_BRIDGE.messageTransmitterV2.toLowerCase(), BASE_READ_SELECTORS.messageTransmitterV2],
  [BASE_BRIDGE.morphoBlue.toLowerCase(), BASE_READ_SELECTORS.morphoBlue],
  [BASE_BRIDGE.baseAdaptiveCurveIrm.toLowerCase(), BASE_READ_SELECTORS.irm],
]);

const EMPTY_SELECTORS: ReadonlySet<string> = new Set();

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
 * Strict allowlist validator for `POST /api/base/read` (mirroring `validateBscReadRequest`, hardened for `CRV-WEB-06`).
 * Permits only public Base balance/EOA/receipt/head reads and `"latest"`-only `eth_call` targeting explicitly
 * allowlisted protocol contracts (`loadBaseReadTargets`) with strictly allowlisted per-target 4-byte selectors
 * and a 5,000,000 gas cap.
 */
export function validateBaseReadRequest(
  value: unknown,
  allowedTargets: readonly Address[],
  selectorsByTarget?: ReadonlyMap<string, ReadonlySet<string>>,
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
  // CRV-WEB-06: Restrict eth_call on /api/base/read to "latest" only, per-target 4-byte selector allowlist, and <= 5M gas.
  if (v.method === "eth_call" && p.length === 2 && p[0] && typeof p[0] === "object" && !Array.isArray(p[0]) && p[1] === "latest") {
    const call = p[0] as Record<string, unknown>;
    const allowed = new Set(allowedTargets.map((a) => a.toLowerCase()));
    const keys = Object.keys(call);
    const toLower = typeof call.to === "string" ? call.to.toLowerCase() : "";
    const isMessageTransmitter = toLower === BASE_BRIDGE.messageTransmitterV2.toLowerCase();
    // Circle CCTP V2 `receiveMessage(bytes message, bytes attestation)` allows up to 4 KiB attestations (~10 KiB hex).
    const maxDataHex = isMessageTransmitter ? 10_240 : 4_096;
    if (
      keys.every((k) => k === "to" || k === "data" || k === "from" || k === "value" || k === "gas") &&
      typeof call.to === "string" &&
      allowed.has(toLower) &&
      typeof call.data === "string" &&
      call.data.length >= 10 &&
      call.data.length <= 2 + maxDataHex &&
      /^0x[0-9a-fA-F]+$/.test(call.data) &&
      (call.data.length - 2) % 2 === 0 &&
      (call.value === undefined || (typeof call.value === "string" && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(call.value))) &&
      (call.from === undefined || (typeof call.from === "string" && /^0x[0-9a-fA-F]{40}$/.test(call.from))) &&
      (call.gas === undefined ||
        (typeof call.gas === "string" &&
          /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/.test(call.gas) &&
          BigInt(call.gas) >= BASE_READ_MIN_CALL_GAS &&
          BigInt(call.gas) <= BASE_READ_MAX_CALL_GAS))
    ) {
      const selector = call.data.slice(0, 10).toLowerCase();
      // CRV-FC-05: fail closed when a target is absent from per-target selector maps (zero cross-role fallback).
      const allowedSelectors =
        CANONICAL_SELECTORS_BY_ADDRESS.get(toLower) ??
        selectorsByTarget?.get(toLower) ??
        EMPTY_SELECTORS;
      if (!allowedSelectors.has(selector)) {
        throw new Error("This Base call selector is not available.");
      }
      // CRV-FC-05: pin TokenMessengerV2.depositForBurnWithHook burnToken === Base USDC and destinationDomain === 0 (Ethereum).
      if (
        toLower === BASE_BRIDGE.tokenMessengerV2.toLowerCase() &&
        selector === DEPOSIT_FOR_BURN_WITH_HOOK_SELECTOR
      ) {
        let decoded: ReturnType<typeof decodeFunctionData<typeof TOKEN_MESSENGER_BURN_ABI>>;
        try {
          decoded = decodeFunctionData({abi: TOKEN_MESSENGER_BURN_ABI, data: call.data as Hex});
        } catch {
          throw new Error("Malformed Base CCTP burn simulation calldata.");
        }
        const [, destinationDomain, , burnToken] = decoded.args;
        if (
          destinationDomain !== BASE_BRIDGE.ethereumCctpDomain ||
          burnToken.toLowerCase() !== BASE_BRIDGE.baseUsdc.toLowerCase()
        ) {
          throw new Error("Base CCTP burn simulation must target Ethereum domain 0 and Base USDC.");
        }
      }
      const boundedCall = call.gas === undefined ? {...call, gas: BASE_READ_DEFAULT_CALL_GAS_HEX} : call;
      return {method: v.method, params: [boundedCall, "latest"]};
    }
  }
  throw new Error("This Base read method is not available.");
}
