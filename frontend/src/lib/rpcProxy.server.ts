/**
 * The same-origin JSON-RPC proxy behind `/api/rpc` (owner decision, 6 November 2026).
 *
 * WHY IT EXISTS. Every NEXT_PUBLIC_ value is compiled into the browser bundle, so a provider URL
 * there publishes its key. A domain allowlist at the provider stops a browser on another site, but a
 * script can send any Origin header it likes and spend the account's compute units, and the
 * protocol's keepers draw on the same account. The browser now reads through this route, the
 * provider URL lives only in the server-only RPC_PROXY_UPSTREAM_URL, and the route admits only the
 * request shapes the site itself sends. Volume is limited per IP by a Vercel WAF rule in front of
 * the route, not here.
 *
 * WHAT IT REFUSES, in order:
 *   - a foreign Origin, or `Sec-Fetch-Site: cross-site` (403); a missing Origin is allowed;
 *   - a body that is not JSON (415), or over 256 KiB declared or actual (413);
 *   - anything but one JSON-RPC 2.0 request or a batch of 1 to 20, each with an id and a string
 *     method (400);
 *   - per entry, with a JSON-RPC error in a 200 answer so a batch fails only that entry: a method
 *     off the allowlist (-32601), or an eth_getLogs that names no contract address (-32602).
 *
 * WHAT IT NEVER SAYS. No answer and no log line carries the upstream URL, its key or a raw fetch
 * error: Node's fetch causes, and viem's error messages, embed the URL. Failures use fixed labels.
 * An upstream answer that echoes any part of the upstream URL is replaced by a fixed 502.
 *
 * WHAT PASSES THROUGH. The upstream's own answer to each forwarded entry, result or JSON-RPC error
 * (revert data included), under the client's id, uncached. That includes a 400 whose body answers
 * every entry, which is how Alchemy reports invalid params. Any other non-2xx, a timeout, a network
 * error or a malformed answer is the proxy's fixed failure (429, 502, 504), answered per entry.
 * An answer over 4,000,000 bytes (Vercel refuses a function body over 4.5 MB) loses its largest
 * entries, each to the named -32008 "too big" error, until the rest fits.
 *
 * THE UPSTREAM. Read per request from RPC_PROXY_UPSTREAM_URL and from nothing else: https only, no
 * credentials or fragment, and never a loopback or private address on mainnet or Sepolia. Before the
 * first forward, each instance checks that the upstream's eth_chainId is this build's chain. A
 * mismatch is remembered and refuses everything (503). A failed check is not remembered, in either
 * direction: the next request checks again.
 */

import {decodeFunctionData, multicall3Abi, type Hex} from "viem";
import {CHAIN_ID, CONTRACTS} from "@/config/contracts";
import {
  RPC_PROXY_CHAIN_PROBE_TIMEOUT_MS,
  RPC_PROXY_MAX_BATCH,
  RPC_PROXY_MAX_BODY_BYTES,
  RPC_PROXY_UPSTREAM_TIMEOUT_MS,
} from "@/lib/rpcProxyShared";
import {isPrivateOrReservedHost} from "@/lib/serverHostGuard.server";

const MORPHO_BLUE_MAINNET = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";
const MULTICALL3_MAINNET = "0xca11bde05977b3631167028862be2a173976ca11";
/** Forest Road's USDC/sUSDfr Morpho Blue market ID; Morpho Blue eth_getLogs must pin topics[1] to this market. */
export const RPC_PROXY_MORPHO_MARKET_ID =
  "0xf25b12a81e96dfcc882038cd53ec32a6d74ac46186c867ade041d1cf34e2e897";
export const RPC_PROXY_MAX_FULL_BLOCKS_PER_BATCH = 1;
export const RPC_PROXY_MAX_MORPHO_LOG_BLOCK_SPAN = 10_000n;
/** CRV-WEB-05: cap eth_call / eth_estimateGas gas at 5,000,000 (covers 4M held-request retries with headroom). */
export const RPC_PROXY_MAX_CALL_GAS = 5_000_000n;
export const RPC_PROXY_MAX_CALL_DATA_BYTES = 32_768;
export const RPC_PROXY_MAINNET_MIN_HISTORY_BLOCK = 25_000_000n;
export const RPC_PROXY_MAX_LOG_ADDRESSES = 8;
export const RPC_PROXY_MAX_TOPIC_ENTRIES = 16;
export const RPC_PROXY_RATE_LIMIT_WINDOW_MS = 60_000;
export const RPC_PROXY_DEFAULT_RATE_LIMIT_MAX = 240;
const RPC_PROXY_RATE_MAX_BUCKETS = 10_000;
const CHAIN_MISMATCH_TTL_MS = 60_000;

/** Canonical Ethereum mainnet third-party / bridge contracts used by live UI reads, quotes, and Step-2 trackers. */
const MAINNET_EXTRA_CALL_ADDRESSES: readonly string[] = [
  MULTICALL3_MAINNET,
  // Morpho Blue market + oracle + IRM + TreasurySafe + Safe MultiSendCallOnly
  MORPHO_BLUE_MAINNET,
  "0xa60a8c2824a2696d9d3ff05870cfa3c01bf9c4eb",
  "0x870ac11d48b15db9a138cf899d20f13f79ba00bc",
  "0x0687a13c490b2573d4666fb3a7c21826a621215e",
  "0x40a2accbd92bca938b02010e17a5b8929b49130d",
  // Uniswap v4 / v2 / Permit2
  "0x000000000004444c5dc75cb358380d2e3de08a90",
  "0x52f0e24d1c21c8a0cb1e5a5dd6198556bd9e1203",
  "0x66a9893cc07d91d95644aedd05d03f95e1dba8af",
  "0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e",
  "0x7ffe42c4a5deea5b0fec41c94c136cf115597227",
  "0x000000000022d473030f116ddee9f6b43ac78ba3",
  "0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f",
  "0x7a250d5630b4cf539739df2c5dacb4c659f2488d",
  // LayerZero share adapter + Base/BSC/Solana Ethereum bridge composers + Circle CCTP V2 contracts + OpsSafe
  "0x9022d706d15273865dbf3deaa34d0ddc465524ab",
  "0x98ed35df2cffe56f64ea59cda99d887d2252a66f",
  "0x128f22b3b25d167e6a4712bcaa275d9a62c074f1",
  "0x035297eff0e3512353ce14603ad5d058d6a208c8",
  "0x7756a05d04ff368e8a3fc46d97395db7e5306de1",
  "0xaeb2bb8604315143b86a5a9518655b3a3a0a67e7",
  "0x3bbef9a3dd57861cdae35e1c88254bc5bf91530c",
  "0x47037b3e051f1b2162e79cde52ab83b877ed0347",
  "0xca76b0d8b90e7ea867e41a9921e4dd98f69e74cc",
  "0x4b028316499e4af5a668759183cc652812f9b266",
  "0x3e8119c9f9dce49b6098210a188c51b034867b0f",
  "0x28b5a0e9c621a5badaa536219b3a228c8168cf5d",
  "0x81d40f21f12a8f0e3252bccb954d722d4c464b64",
  "0x297e88c997c2e0edf70a5f817aadca2858aa6c04",
];

export {RPC_PROXY_CHAIN_PROBE_TIMEOUT_MS, RPC_PROXY_UPSTREAM_TIMEOUT_MS};
export const RPC_PROXY_UPSTREAM_ENV = "RPC_PROXY_UPSTREAM_URL";

/**
 * The largest answer body the route returns. A Vercel Function refuses to return a (non-streamed)
 * body over 4.5 MB and the browser would see an opaque platform 500, which viem retries three times.
 * Answers over this budget lose their largest entries instead, each replaced by the named
 * {@link RPC_PROXY_RESPONSE_TOO_BIG} error, until the rest fits.
 *
 * What can reach it: a recent mainnet block with full transactions (waitForTransactionReceipt reads
 * one per new block while a sent transaction is pending) measured 417 KB median and 827 KB at most
 * over 60 blocks on 6 November 2026; a block stuffed with calldata could in principle pass 4.5 MB.
 * An eth_getLogs that a script aims at a busy contract can (Alchemy returns up to 10,000 logs). The
 * site's own log reads are scoped to its contracts and are kilobytes.
 */
export const RPC_PROXY_MAX_RESPONSE_BYTES = 4_000_000;

/** The most the route reads of one upstream answer; past it every forwarded entry is too big. */
export const RPC_PROXY_MAX_UPSTREAM_BYTES = 16 * 1024 * 1024;

/**
 * The named per-entry error for an answer the proxy will not return because of its size. The code
 * and wording follow the "Response is too big" refusal some providers already give (-32008), which
 * viem does not retry, so a client is not sent the same oversized read three more times.
 */
export const RPC_PROXY_RESPONSE_TOO_BIG = {
  code: -32008,
  message: "Response is too big for the RPC proxy: narrow the request",
} as const;

/**
 * The JSON-RPC methods the site's browser code sends, and nothing else. Derived from the viem and
 * Wagmi actions the client components call, and checked against what those actions actually send by
 * `rpcProxy.census.test.ts`, which fails on a missing entry and on an unused one.
 *
 * Deliberately absent, because no browser path sends them through this transport:
 *   eth_getBlockByHash  no getBlock({blockHash}) anywhere in browser code.
 *   eth_getBalance, eth_getTransactionCount, eth_gasPrice, eth_maxPriorityFeePerGas,
 *   eth_feeHistory      viem fills nonce and fees only for local accounts; this site signs with
 *                       wallets (json-rpc accounts), whose eth_sendTransaction goes to the wallet,
 *                       and WalletConnect routes it to the wallet session, not to this RPC.
 *   net_version         nothing calls it.
 *   eth_newFilter, eth_getFilterChanges, eth_uninstallFilter
 *                       viem's contract-event watcher tries a filter first, and on refusal falls
 *                       back to eth_blockNumber plus eth_getLogs (pinned by the census test).
 * Everything else, signing, raw transactions, debug_, trace_, admin_ and provider extensions
 * (alchemy_*), subscriptions and filters, is -32601.
 */
export const RPC_PROXY_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  // rpcAlignment's app-side probe; getChainId in morphoSafe.ts and morphoMarketReader.ts.
  "eth_chainId",
  // getBlockNumber, useBlockNumber, the receipt and event watchers' polling, rpcAlignment's tip
  // probe (also the wallet side when WalletConnect routes reads to this RPC).
  "eth_blockNumber",
  // getBlock and useBlock, rpcAlignment's header comparison, and waitForTransactionReceipt's
  // replacement check (the block with its transactions).
  "eth_getBlockByNumber",
  // readContract, multicall (useReadContract(s) through Multicall3), simulateContract, and call
  // (the Uniswap quoter, the Safe execution probe).
  "eth_call",
  // estimateContractGas in useWriteFlow, which sizes each transaction with headroom.
  "eth_estimateGas",
  // getCode: the Morpho surfaces' wallet and oracle checks, the Safe MultiSend probe.
  "eth_getCode",
  // getContractEvents (yield history), getLogs (Morpho treasury history) and the redemption-queue
  // event watcher's fallback. Always with a contract address; see the eth_getLogs rule below.
  "eth_getLogs",
  // getTransactionReceipt and waitForTransactionReceipt.
  "eth_getTransactionReceipt",
  // waitForTransactionReceipt reads the sent transaction to detect a replacement (speed-up/cancel).
  "eth_getTransactionByHash",
  // useStorageAt in useVaultExitFreeze (audit JO-04, owner KF-01): only the configured vault's ERC-1967 implementation slot
  // at "latest", to tell the pre-release vault from the released one; see the shape rule below. The
  // server-side archive reads (points) call it at pinned blocks directly, never through this proxy.
  "eth_getStorageAt",
]);

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const MAX_ID_LENGTH = 128;
const MAX_METHOD_LENGTH = 64;

type JsonRpcId = string | number;
type JsonRpcRequest = {jsonrpc: "2.0"; id: JsonRpcId; method: string; params?: unknown[]};
type JsonRpcError = {code: number; message: string; data?: unknown};
type JsonRpcResponse =
  | {jsonrpc: "2.0"; id: JsonRpcId | null; result: unknown}
  | {jsonrpc: "2.0"; id: JsonRpcId | null; error: JsonRpcError};

/** Every refusal and failure the route can give, with its fixed status and text. */
const FAILURES = {
  methodNotAllowed: {status: 405, code: -32600, message: "Only POST is accepted"},
  foreignOrigin: {status: 403, code: -32600, message: "Cross-origin requests are refused"},
  notJson: {status: 415, code: -32600, message: "Content-Type must be application/json"},
  tooLarge: {status: 413, code: -32600, message: "Request body too large"},
  parseError: {status: 400, code: -32700, message: "Parse error"},
  invalidRequest: {status: 400, code: -32600, message: "Invalid JSON-RPC request"},
  batchTooLarge: {status: 400, code: -32600, message: "Batch too large"},
  tooManyFullBlocks: {status: 400, code: -32602, message: "Too many full-transaction block reads in one batch"},
  unconfigured: {status: 503, code: -32603, message: "RPC proxy is not configured"},
  wrongChain: {status: 503, code: -32603, message: "RPC proxy upstream serves another chain"},
  upstreamUnavailable: {status: 502, code: -32603, message: "Upstream RPC unavailable"},
  upstreamTimeout: {status: 504, code: -32603, message: "Upstream RPC timed out"},
  clientGone: {status: 499, code: -32603, message: "Request cancelled by the client"},
  upstreamRateLimited: {status: 429, code: -32005, message: "Upstream RPC rate limited"},
  proxyRateLimited: {status: 429, code: -32005, message: "RPC proxy rate limited"},
  upstreamInvalid: {status: 502, code: -32603, message: "Upstream RPC returned an invalid response"},
} as const;

type FailureName = keyof typeof FAILURES;

/**
 * The widest eth_getLogs block span the proxy forwards. The site's own reads are 9,000-block history
 * chunks, 1,000-block Morpho treasury chunks, and the redemption-queue watcher's catch-up from its
 * last poll, which a tab that slept for days can stretch; 100,000 blocks (about 14 days) covers all
 * of them. Tags are refused because "earliest" to "latest" has no bound at all.
 */
export const RPC_PROXY_MAX_LOG_BLOCK_SPAN = 100_000n;

const ENTRY_REFUSALS = {
  methodNotFound: {code: -32601, message: "Method not available through this proxy"},
  logsWithoutAddress: {
    code: -32602,
    message: "eth_getLogs through this proxy must name a contract address",
  },
  logsDisallowedAddress: {
    code: -32602,
    message: "eth_getLogs through this proxy only serves protocol contract addresses",
  },
  logsRange: {
    code: -32602,
    message:
      "eth_getLogs through this proxy needs numeric fromBlock and toBlock at most 100,000 blocks apart, or a blockHash",
  },
  logsTopics: {
    code: -32602,
    message: "eth_getLogs topics through this proxy must be at most 4 valid 32-byte topic filters",
  },
  logsMorphoScope: {
    code: -32602,
    message: "Morpho Blue eth_getLogs through this proxy must pin Forest Road's market ID and at most 10,000 blocks",
  },
  callShape: {
    code: -32602,
    message: "eth_call and eth_estimateGas through this proxy take [transaction] or [transaction, block] with a contract address",
  },
  callDisallowedTarget: {
    code: -32602,
    message: "eth_call and eth_estimateGas through this proxy only serve protocol contract addresses",
  },
  storageShape: {
    code: -32602,
    message: "eth_getStorageAt through this proxy reads only the sUSDfr vault's ERC-1967 implementation slot at latest",
  },
  paramsShape: {
    code: -32602,
    message: "Invalid parameters for this method through this proxy",
  },
} as const;

function respond(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {"content-type": "application/json", "cache-control": "no-store", ...extra},
  });
}

/**
 * A refusal or failure. Before the body is understood it is one error object with a null id. Once
 * the entries are known it answers each entry under its own id, and a batch with an array: viem's
 * batch scheduler indexes into the answer, so a lone error object for a batch would surface in the
 * browser as a TypeError instead of an HTTP error it can retry. Entries the policy refused keep
 * their own refusal.
 */
function failure(
  name: FailureName,
  known?: {entries: JsonRpcRequest[]; refusals: (JsonRpcError | null)[]; asBatch: boolean},
  retryAfterSeconds?: number,
): Response {
  const {status, code, message} = FAILURES[name];
  const extra: Record<string, string> = {};
  if (name === "methodNotAllowed") extra.allow = "POST";
  if (name === "upstreamRateLimited" || name === "proxyRateLimited") {
    extra["retry-after"] = String(retryAfterSeconds ?? 2);
  }
  if (!known) return respond({jsonrpc: "2.0", id: null, error: {code, message}}, status, extra);
  const answers = known.entries.map((entry, index) => ({
    jsonrpc: "2.0",
    id: entry.id,
    error: known.refusals[index] ?? {code, message},
  }));
  return respond(known.asBatch ? answers : answers[0], status, extra);
}

/** Logs a fixed label only. Never an error object, a URL, or upstream text. */
function logFailure(label: string): void {
  console.error(`rpc.proxy ${label}`);
}

/** 405 for every method but POST, with no CORS headers. */
export function rpcProxyMethodNotAllowed(): Response {
  return failure("methodNotAllowed");
}

// ── origin ───────────────────────────────────────────────────────────────────

function isLoopbackHostWithOptionalPort(host: string): boolean {
  const lower = host.toLowerCase();
  if (lower.startsWith("[::1]")) return lower === "[::1]" || /^\[::1\]:\d+$/.test(lower);
  const withoutPort = lower.split(":")[0] ?? "";
  return withoutPort === "localhost" || withoutPort === "127.0.0.1";
}

function trustsProxyHeaders(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.VERCEL === "1" || env.TRUST_PROXY_HEADERS === "true";
}

/** The host this request was addressed to. Trusts x-forwarded-host only on Vercel or with TRUST_PROXY_HEADERS=true (`CRV-WEB-07`). */
function ownHost(request: Request, env: Readonly<Record<string, string | undefined>> = process.env): string {
  const forwarded = trustsProxyHeaders(env)
    ? request.headers.get("x-forwarded-host")?.split(",")[0]?.trim()
    : undefined;
  const host = forwarded || request.headers.get("host")?.trim() || new URL(request.url).host;
  return host.toLowerCase();
}

/**
 * Same-origin enforcement shared across `/api/rpc`, `/api/base/*`, `/api/bsc/*`, and `/api/solana/*` (`CRV-WEB-07`).
 * - Rejects `Sec-Fetch-Site` outside `{"same-origin", "none"}` when present (blocks both `cross-site` and `same-site` subdomains).
 * - Requires canonical `Origin` (`parsed.origin === origin.trim()`), rejecting userinfo, paths, queries, fragments, and trailing slashes.
 * - Enforces `https:` for non-loopback hosts in production (or on https URLs) even when `x-forwarded-proto` is absent.
 * - Trusts `x-forwarded-host` / `x-forwarded-proto` only on Vercel (`VERCEL === "1"`) or with `TRUST_PROXY_HEADERS === "true"`.
 */
export function rpcProxyOriginAllowed(
  request: Request,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  const trimmedOrigin = origin.trim();
  let originHost: string;
  let originProtocol: string;
  try {
    const parsed = new URL(trimmedOrigin);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (parsed.origin !== trimmedOrigin) return false;
    originHost = parsed.host.toLowerCase();
    originProtocol = parsed.protocol;
  } catch {
    // Includes the opaque origin "null" (sandboxed frames, file: pages).
    return false;
  }
  const targetHost = ownHost(request, env);
  if (originHost !== targetHost) return false;
  const forwardedProto = trustsProxyHeaders(env)
    ? request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase()
    : undefined;
  if (forwardedProto === "https" || forwardedProto === "http") {
    return originProtocol === `${forwardedProto}:`;
  }
  if (!isLoopbackHostWithOptionalPort(targetHost)) {
    let requestProtocol: string | null = null;
    try {
      requestProtocol = new URL(request.url).protocol;
    } catch {
      requestProtocol = null;
    }
    if (env.NODE_ENV === "production" || env.VERCEL === "1" || requestProtocol === "https:") {
      if (originProtocol !== "https:") return false;
    }
  }
  return true;
}

// ── body ─────────────────────────────────────────────────────────────────────

/**
 * Reads at most `limit` bytes of a request or upstream body; null when it is larger, in which case
 * reading stops there and the rest is cancelled. Throws on invalid UTF-8.
 */
async function readCapped(body: ReadableStream<Uint8Array> | null, limit: number): Promise<string | null> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", {fatal: true}).decode(bytes);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One request entry, canonicalized to the four JSON-RPC fields; null when malformed. */
function parseEntry(value: unknown): JsonRpcRequest | null {
  if (!isPlainObject(value)) return null;
  const {jsonrpc, id, method, params} = value;
  if (jsonrpc !== "2.0") return null;
  const validId =
    (typeof id === "string" && id.length <= MAX_ID_LENGTH) ||
    (typeof id === "number" && Number.isFinite(id));
  if (!validId) return null;
  if (typeof method !== "string" || method.length === 0 || method.length > MAX_METHOD_LENGTH) {
    return null;
  }
  if (params !== undefined && !Array.isArray(params)) return null;
  return params === undefined ? {jsonrpc, id, method} : {jsonrpc, id, method, params};
}

/** eth_getLogs must be scoped to one or more contract addresses (at most 8), never a chain-wide scan. */
function logsFilterAddresses(params: unknown[] | undefined): string[] | null {
  const filter = params?.[0];
  if (!isPlainObject(filter)) return null;
  const {address} = filter;
  if (typeof address === "string") return ADDRESS.test(address) ? [address.toLowerCase()] : null;
  if (
    Array.isArray(address) &&
    address.length > 0 &&
    address.length <= RPC_PROXY_MAX_LOG_ADDRESSES &&
    address.every((entry) => typeof entry === "string" && ADDRESS.test(entry))
  ) {
    return address.map((entry) => entry.toLowerCase());
  }
  return null;
}

const QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/;
const BLOCK_HASH = /^0x[0-9a-fA-F]{64}$/;
const BLOCK_TAG = /^(latest|pending|safe|finalized)$/;
const LOG_FILTER_KEYS = new Set(["address", "topics", "fromBlock", "toBlock", "blockHash"]);
const CALL_TX_KEYS = new Set([
  "from",
  "to",
  "data",
  "input",
  "value",
  "gas",
  "gasPrice",
  "maxFeePerGas",
  "maxPriorityFeePerGas",
  "type",
  "accessList",
  "chainId",
  "nonce",
]);

function isBlockSpec(value: unknown, chainId?: number): boolean {
  if (typeof value !== "string") return false;
  if (BLOCK_TAG.test(value)) return true;
  if (!QUANTITY.test(value)) return false;
  if (chainId === 1 && BigInt(value) < RPC_PROXY_MAINNET_MIN_HISTORY_BLOCK) return false;
  return true;
}

function logsTopicsAllowed(topics: unknown): boolean {
  if (topics === undefined) return true;
  if (!Array.isArray(topics) || topics.length > 4) return false;
  for (const item of topics) {
    if (item === null) continue;
    if (typeof item === "string") {
      if (!BLOCK_HASH.test(item)) return false;
      continue;
    }
    if (
      Array.isArray(item) &&
      item.length <= RPC_PROXY_MAX_TOPIC_ENTRIES &&
      item.every((entry) => typeof entry === "string" && BLOCK_HASH.test(entry))
    ) {
      continue;
    }
    return false;
  }
  return true;
}

/**
 * The block range of an eth_getLogs filter: one block by hash, or both numeric bounds, in order, no
 * more than {@link RPC_PROXY_MAX_LOG_BLOCK_SPAN} apart. Tags and missing bounds (which default to
 * "latest") are refused: the site always sends numbers, and a tag range has no bound to check.
 */
function logsRangeAllowed(filter: Record<string, unknown>, chainId?: number, maxSpan = RPC_PROXY_MAX_LOG_BLOCK_SPAN): boolean {
  if (Object.keys(filter).some((key) => !LOG_FILTER_KEYS.has(key))) return false;
  const {fromBlock, toBlock, blockHash} = filter;
  if (blockHash !== undefined) {
    return typeof blockHash === "string" && BLOCK_HASH.test(blockHash) && fromBlock === undefined && toBlock === undefined;
  }
  if (typeof fromBlock !== "string" || typeof toBlock !== "string") return false;
  if (!QUANTITY.test(fromBlock) || !QUANTITY.test(toBlock)) return false;
  const from = BigInt(fromBlock);
  const to = BigInt(toBlock);
  if (chainId === 1 && from < RPC_PROXY_MAINNET_MIN_HISTORY_BLOCK) return false;
  return to >= from && to - from + 1n <= maxSpan;
}

/**
 * eth_call and eth_estimateGas exactly as the site sends them: a transaction object to a contract,
 * and at most a block number or tag. A third parameter (state or block overrides) is refused: it lets
 * a 200-byte request make the upstream build and return megabytes.
 * On Ethereum mainnet (`chainId === 1`), targets are restricted to the protocol allowlist (including
 * decoding Multicall3 inner targets) and calldata size / gas are bounded (`CRV-WEB-05`).
 */
function callDataHex(transaction: Record<string, unknown>): string | null {
  const raw = transaction.data !== undefined ? transaction.data : transaction.input;
  if (raw === undefined) return "0x";
  if (typeof raw !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(raw)) return null;
  if ((raw.length - 2) / 2 > RPC_PROXY_MAX_CALL_DATA_BYTES) return null;
  return raw;
}

function multicall3TargetsAllowed(data: string, allowedCallAddresses: ReadonlySet<string>): boolean {
  if (data.length < 10) return false;
  try {
    const decoded = decodeFunctionData({abi: multicall3Abi, data: data as Hex});
    if (decoded.functionName === "aggregate3") {
      const calls = decoded.args[0];
      if (!Array.isArray(calls) || calls.length === 0 || calls.length > 64) return false;
      return calls.every((c) => {
        const t = c?.target?.toLowerCase();
        return Boolean(t && t !== MULTICALL3_MAINNET && allowedCallAddresses.has(t));
      });
    }
    return false;
  } catch {
    return false;
  }
}

function callShapeRefusal(
  params: unknown[] | undefined,
  chainId?: number,
  allowedCallAddresses?: ReadonlySet<string> | null,
): JsonRpcError | null {
  if (!params || params.length < 1 || params.length > 2) return {...ENTRY_REFUSALS.callShape};
  const [transaction, block] = params;
  if (!isPlainObject(transaction)) return {...ENTRY_REFUSALS.callShape};
  if (Object.keys(transaction).some((key) => !CALL_TX_KEYS.has(key))) return {...ENTRY_REFUSALS.callShape};
  if (typeof transaction.to !== "string" || !ADDRESS.test(transaction.to)) return {...ENTRY_REFUSALS.callShape};
  if (transaction.data !== undefined && transaction.input !== undefined) return {...ENTRY_REFUSALS.callShape};
  const hexData = callDataHex(transaction);
  if (hexData === null) return {...ENTRY_REFUSALS.callShape};
  if (transaction.gas !== undefined) {
    if (typeof transaction.gas !== "string" || !QUANTITY.test(transaction.gas)) return {...ENTRY_REFUSALS.callShape};
    if (BigInt(transaction.gas) > RPC_PROXY_MAX_CALL_GAS) return {...ENTRY_REFUSALS.callShape};
  }
  if (params.length === 2 && !isBlockSpec(block, chainId)) {
    return {...ENTRY_REFUSALS.callShape};
  }
  if (allowedCallAddresses) {
    const target = transaction.to.toLowerCase();
    if (!allowedCallAddresses.has(target)) {
      return {...ENTRY_REFUSALS.callDisallowedTarget};
    }
    if (target === MULTICALL3_MAINNET && !multicall3TargetsAllowed(hexData, allowedCallAddresses)) {
      return {...ENTRY_REFUSALS.callDisallowedTarget};
    }
  }
  return null;
}

/** The ERC-1967 implementation slot: keccak256("eip1967.proxy.implementation") - 1. */
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/**
 * eth_getStorageAt exactly as useVaultExitFreeze sends it: [address, implementation slot, "latest"].
 * Any other slot, a block number or hash (archive reads) or a missing tag is refused, so the method
 * cannot become a general storage reader or an archive scan through the site's key.
 */
function storageShapeAllowed(params: unknown[] | undefined): boolean {
  if (!params || params.length !== 3) return false;
  const [address, slot, block] = params;
  const vault = CONTRACTS.sUSDfr;
  return typeof vault === "string" && typeof address === "string" && ADDRESS.test(address) &&
    address.toLowerCase() === vault.toLowerCase() &&
    typeof slot === "string" && slot.toLowerCase() === IMPLEMENTATION_SLOT && block === "latest";
}

function defaultAllowedLogAddresses(chainId: number): ReadonlySet<string> | null {
  if (chainId !== 1) return null;
  const addresses = new Set<string>([MORPHO_BLUE_MAINNET]);
  for (const key of [
    "sUSDfr",
    "WaterfallEngine",
    "RedemptionQueue",
    "CuratorModule",
    "USDfr",
    "PointsModule",
  ] as const) {
    const addr = CONTRACTS[key];
    if (addr) addresses.add(addr.toLowerCase());
  }
  return addresses;
}

function addJsonAddresses(out: Set<string>, raw: string | undefined, keys: readonly string[]): void {
  if (!raw?.trim()) return;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!isPlainObject(parsed)) return;
    for (const k of keys) {
      const v = parsed[k];
      if (typeof v === "string" && ADDRESS.test(v)) out.add(v.toLowerCase());
    }
  } catch {
    // Ignore malformed optional deployment JSON here; route loaders enforce strict validation.
  }
}

/** Mainnet Ethereum contract allowlist for eth_call / eth_estimateGas (`CRV-WEB-05`). */
export function defaultAllowedCallAddresses(
  chainId: number,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReadonlySet<string> | null {
  if (chainId !== 1) return null;
  const addresses = new Set<string>(MAINNET_EXTRA_CALL_ADDRESSES);
  for (const addr of Object.values(CONTRACTS)) {
    if (typeof addr === "string" && ADDRESS.test(addr)) addresses.add(addr.toLowerCase());
  }
  addJsonAddresses(addresses, env.BASE_BUY_DEPLOYMENT_JSON, ["adapter", "buyComposer", "depositComposer"]);
  addJsonAddresses(addresses, env.BASE_CORE_DEPLOYMENT_JSON, ["adapter", "buyComposer", "depositComposer"]);
  addJsonAddresses(addresses, env.BASE_REDEEM_DEPLOYMENT_JSON, ["composer"]);
  addJsonAddresses(addresses, env.BSC_REDEEM_DEPLOYMENT_JSON, ["composer"]);
  addJsonAddresses(addresses, env.SOLANA_BRIDGE_BINDINGS_JSON, [
    "ethereumShareAdapter",
    "ethereumBuyComposer",
    "ethereumRedeemComposer",
  ]);
  return addresses;
}

/** Null when the entry may be forwarded, otherwise its JSON-RPC refusal. Exported for the census. */
export function rpcProxyEntryRefusal(
  entry: {method: string; params?: unknown[]},
  options?: {
    allowedLogAddresses?: ReadonlySet<string> | null;
    allowedCallAddresses?: ReadonlySet<string> | null;
    chainId?: number;
  },
): JsonRpcError | null {
  const chainId = options?.chainId;
  if (!RPC_PROXY_ALLOWED_METHODS.has(entry.method)) return {...ENTRY_REFUSALS.methodNotFound};
  if (entry.method === "eth_getLogs") {
    const addresses = logsFilterAddresses(entry.params);
    if (!addresses) return {...ENTRY_REFUSALS.logsWithoutAddress};
    const filter = entry.params![0] as Record<string, unknown>;
    if (entry.params!.length !== 1 || !logsRangeAllowed(filter, chainId)) {
      return {...ENTRY_REFUSALS.logsRange};
    }
    if (!logsTopicsAllowed(filter.topics)) return {...ENTRY_REFUSALS.logsTopics};
    if (
      options?.allowedLogAddresses &&
      addresses.some((address) => !options.allowedLogAddresses!.has(address))
    ) {
      return {...ENTRY_REFUSALS.logsDisallowedAddress};
    }
    if (chainId === 1 && addresses.includes(MORPHO_BLUE_MAINNET)) {
      const topics = Array.isArray(filter.topics) ? filter.topics : null;
      const marketTopic = typeof topics?.[1] === "string" ? topics[1].toLowerCase() : null;
      if (
        addresses.length !== 1 ||
        marketTopic !== RPC_PROXY_MORPHO_MARKET_ID ||
        !logsRangeAllowed(filter, chainId, RPC_PROXY_MAX_MORPHO_LOG_BLOCK_SPAN)
      ) {
        return {...ENTRY_REFUSALS.logsMorphoScope};
      }
    }
    return null;
  }
  if (entry.method === "eth_call" || entry.method === "eth_estimateGas") {
    const allowedCalls =
      options?.allowedCallAddresses !== undefined
        ? options.allowedCallAddresses
        : chainId !== undefined
          ? defaultAllowedCallAddresses(chainId)
          : null;
    return callShapeRefusal(entry.params, chainId, allowedCalls);
  }
  if (entry.method === "eth_getStorageAt" && !storageShapeAllowed(entry.params)) {
    return {...ENTRY_REFUSALS.storageShape};
  }
  if (entry.method === "eth_getBlockByNumber") {
    const params = entry.params;
    if (!params || params.length !== 2 || !isBlockSpec(params[0], chainId) || typeof params[1] !== "boolean") {
      return {...ENTRY_REFUSALS.paramsShape};
    }
    return null;
  }
  if (entry.method === "eth_getCode") {
    const params = entry.params;
    if (
      !params ||
      params.length < 1 ||
      params.length > 2 ||
      typeof params[0] !== "string" ||
      !ADDRESS.test(params[0]) ||
      (params.length === 2 && !isBlockSpec(params[1], chainId))
    ) {
      return {...ENTRY_REFUSALS.paramsShape};
    }
    return null;
  }
  if (entry.method === "eth_getTransactionReceipt" || entry.method === "eth_getTransactionByHash") {
    const params = entry.params;
    if (!params || params.length !== 1 || typeof params[0] !== "string" || !BLOCK_HASH.test(params[0])) {
      return {...ENTRY_REFUSALS.paramsShape};
    }
    return null;
  }
  if (entry.method === "eth_blockNumber" || entry.method === "eth_chainId") {
    if (entry.params !== undefined && entry.params.length !== 0) {
      return {...ENTRY_REFUSALS.paramsShape};
    }
    return null;
  }
  return null;
}

// ── upstream ─────────────────────────────────────────────────────────────────

const PUBLIC_CHAINS = new Set([1, 11155111]);

function isLoopbackOrPrivateHost(hostname: string): boolean {
  return isPrivateOrReservedHost(hostname);
}

/** The validated upstream URL, or null. Never logs or returns why in terms of its value. */
export function rpcProxyUpstream(
  raw: string | undefined,
  chainId: number,
): {url: string; secrets: string[]} | null {
  const value = raw?.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.hostname.endsWith(".")) return null;
  if (url.username || url.password || url.hash) return null;
  if (PUBLIC_CHAINS.has(chainId) && isLoopbackOrPrivateHost(url.hostname)) return null;
  return {url: url.toString(), secrets: urlSecrets(url)};
}

/**
 * Fragments of the upstream URL that must never appear in an answer: the whole URL, its host and
 * path, every long path segment or query value, QuickNode subdomain tokens, and percent-encoded /
 * JSON-escaped (`\/`) variants (`CRV-WEB-27`).
 */
function addSecretVariants(out: Set<string>, raw: string): void {
  const lower = raw.toLowerCase();
  if (!lower) return;
  out.add(lower);
  const jsonEscaped = lower.replace(/\//g, "\\/");
  if (jsonEscaped !== lower) out.add(jsonEscaped);
  try {
    const encoded = encodeURIComponent(raw).toLowerCase();
    if (encoded && encoded !== lower) out.add(encoded);
  } catch { /* Ignore invalid surrogate sequences. */ }
}

function urlSecrets(url: URL): string[] {
  const secrets = new Set<string>();
  addSecretVariants(secrets, url.toString());
  addSecretVariants(secrets, `${url.host}${url.pathname}`);
  if (url.hostname.length >= 12) addSecretVariants(secrets, url.hostname);
  const firstLabel = url.hostname.split(".")[0] ?? "";
  if (
    firstLabel.length >= 12 ||
    url.hostname.toLowerCase().endsWith(".quiknode.pro") ||
    url.hostname.toLowerCase().endsWith(".quicknode.com")
  ) {
    if (firstLabel.length >= 6) addSecretVariants(secrets, firstLabel);
  }
  if (url.pathname.length >= 12) addSecretVariants(secrets, url.pathname);
  for (const segment of url.pathname.split("/")) {
    if (segment.length >= 12) addSecretVariants(secrets, segment);
  }
  for (const value of url.searchParams.values()) {
    if (value.length >= 12) addSecretVariants(secrets, value);
  }
  if (url.search.length > 1) {
    for (const pair of url.search.slice(1).split("&")) {
      const eq = pair.indexOf("=");
      const rawVal = eq >= 0 ? pair.slice(eq + 1) : pair;
      if (rawVal.length >= 12) addSecretVariants(secrets, rawVal);
    }
  }
  return [...secrets];
}

type UpstreamAnswer =
  | {ok: true; body: unknown; text: string}
  | {ok: false; failure: "upstreamRateLimited"; retryAfter: number}
  | {ok: false; failure: "upstreamUnavailable" | "upstreamTimeout" | "upstreamInvalid" | "clientGone"}
  | {ok: false; failure: "tooBig"};

function parseClampedRetryAfterSeconds(header: string | null): number {
  if (!header) return 2;
  const trimmed = header.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(5, Math.max(1, Math.ceil(seconds)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const deltaSeconds = Math.ceil((dateMs - Date.now()) / 1_000);
    if (deltaSeconds > 0) return Math.min(5, Math.max(1, deltaSeconds));
  }
  return 2;
}

/**
 * One POST to the upstream. It is abandoned after `timeoutMs`, and also as soon as `clientSignal`
 * aborts (the browser went away), so a request nobody will read stops costing upstream work. Every
 * failure is reported by a fixed label, never by the error's text.
 */
async function postUpstream(
  upstream: string,
  payload: unknown,
  timeoutMs: number,
  clientSignal?: AbortSignal,
): Promise<UpstreamAnswer> {
  const timeout = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetch(upstream, {
      method: "POST",
      headers: {"content-type": "application/json", accept: "application/json"},
      body: JSON.stringify(payload),
      // A redirect could carry the request, and the key in its URL, to another host.
      redirect: "error",
      cache: "no-store",
      signal: clientSignal ? AbortSignal.any([clientSignal, timeout]) : timeout,
    });
  } catch {
    if (clientSignal?.aborted) {
      logFailure("upstream_cancelled_client_gone");
      return {ok: false, failure: "clientGone"};
    }
    if (timeout.aborted) {
      logFailure("upstream_timeout");
      return {ok: false, failure: "upstreamTimeout"};
    }
    logFailure("upstream_network_error");
    return {ok: false, failure: "upstreamUnavailable"};
  }
  if (response.status === 429) {
    const retryAfter = parseClampedRetryAfterSeconds(response.headers.get("retry-after"));
    await response.body?.cancel().catch(() => undefined);
    logFailure("upstream_http_429");
    return {ok: false, failure: "upstreamRateLimited", retryAfter};
  }
  // Alchemy answers a request it judges invalid (bad params, -32602) with HTTP 400 and a JSON-RPC
  // error per entry. That is the provider's answer to the caller, so it passes through, as a 200
  // with the per-entry errors, exactly as the browser saw it when it called the provider directly;
  // forward() still requires a well-formed answer for every entry, and anything else is a fixed
  // 502. Every other non-2xx status (401/403 key or capacity problems, 5xx) is the proxy's own
  // failure and never passes through.
  if (!response.ok && response.status !== 400) {
    await response.body?.cancel().catch(() => undefined);
    logFailure(`upstream_http_${response.status}`);
    return {ok: false, failure: "upstreamUnavailable"};
  }
  if (response.status === 400) logFailure("upstream_http_400_passed_through");
  let text: string | null;
  try {
    text = await readCapped(response.body, RPC_PROXY_MAX_UPSTREAM_BYTES);
  } catch {
    if (clientSignal?.aborted) {
      logFailure("upstream_cancelled_client_gone");
      return {ok: false, failure: "clientGone"};
    }
    if (timeout.aborted) {
      logFailure("upstream_timeout");
      return {ok: false, failure: "upstreamTimeout"};
    }
    logFailure("upstream_body_error");
    return {ok: false, failure: "upstreamUnavailable"};
  }
  if (text === null) {
    logFailure("upstream_answer_over_read_cap");
    return {ok: false, failure: "tooBig"};
  }
  try {
    return {ok: true, body: JSON.parse(text) as unknown, text};
  } catch {
    logFailure("upstream_non_json");
    return {ok: false, failure: "upstreamUnavailable"};
  }
}

// ── the chain check ──────────────────────────────────────────────────────────

type ChainVerdict =
  | {status: "verified"}
  | {status: "mismatch"}
  | {status: "unavailable"}
  | {status: "rateLimited"; retryAfter: number};

const settledChains = new Map<string, {verdict: "verified" | "mismatch"; at: number}>();
const pendingChains = new Map<string, Promise<ChainVerdict>>();
const rpcProxyRateBuckets = new Map<string, number[]>();

function rightmostIp(header: string | null): string | undefined {
  if (!header) return undefined;
  const parts = header.split(",");
  for (let i = parts.length - 1; i >= 0; i--) {
    const trimmed = parts[i]?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function rpcProxyClientKey(request: Request, env: Readonly<Record<string, string | undefined>> = process.env): string {
  const clean = (v: string) => v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 128);
  if (env.VERCEL === "1") {
    return (
      clean(
        rightmostIp(request.headers.get("x-vercel-forwarded-for")) ??
          rightmostIp(request.headers.get("x-real-ip")) ??
          rightmostIp(request.headers.get("x-forwarded-for")) ??
          "",
      ) || "unknown"
    );
  }
  if (env.TRUST_PROXY_HEADERS === "true") {
    return (
      clean(
        rightmostIp(request.headers.get("x-forwarded-for")) ??
          rightmostIp(request.headers.get("x-real-ip")) ??
          "",
      ) || "local"
    );
  }
  return "local";
}

export function checkRpcProxyRateLimit(
  request: Request,
  maxPerMinute: number,
  now = Date.now(),
  env: Readonly<Record<string, string | undefined>> = process.env,
): {allowed: boolean; retryAfterSec: number} {
  const clientKey = rpcProxyClientKey(request, env);
  const cutoff = now - RPC_PROXY_RATE_LIMIT_WINDOW_MS;
  if (!rpcProxyRateBuckets.has(clientKey) && rpcProxyRateBuckets.size >= RPC_PROXY_RATE_MAX_BUCKETS) {
    let swept = 0;
    for (const [k, ts] of rpcProxyRateBuckets) {
      if (swept++ >= 64) break;
      if (ts.length === 0 || ts[ts.length - 1]! <= cutoff) rpcProxyRateBuckets.delete(k);
      else break;
    }
    if (rpcProxyRateBuckets.size >= RPC_PROXY_RATE_MAX_BUCKETS) {
      const oldestKey = rpcProxyRateBuckets.keys().next().value;
      if (oldestKey !== undefined) rpcProxyRateBuckets.delete(oldestKey);
    }
  }
  const history = (rpcProxyRateBuckets.get(clientKey) ?? []).filter((ts) => ts > cutoff);
  rpcProxyRateBuckets.delete(clientKey);
  if (history.length >= maxPerMinute) {
    rpcProxyRateBuckets.set(clientKey, history);
    const oldest = history[0]!;
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((oldest + RPC_PROXY_RATE_LIMIT_WINDOW_MS - now) / 1000)),
    };
  }
  history.push(now);
  rpcProxyRateBuckets.set(clientKey, history);
  return {allowed: true, retryAfterSec: 0};
}

/** Clears the per-instance chain-check and fallback rate-limit memory. Tests only. */
export function resetRpcProxyStateForTests(): void {
  settledChains.clear();
  pendingChains.clear();
  rpcProxyRateBuckets.clear();
}

async function probeChain(upstream: string, chainId: number, timeoutMs: number): Promise<ChainVerdict> {
  // Its own short timeout, and never tied to one client's request: concurrent requests share it.
  const answer = await postUpstream(upstream, {jsonrpc: "2.0", id: 1, method: "eth_chainId", params: []}, timeoutMs);
  if (!answer.ok) {
    if (answer.failure === "upstreamRateLimited") {
      return {status: "rateLimited", retryAfter: answer.retryAfter};
    }
    return {status: "unavailable"};
  }
  const body = answer.body;
  if (!isPlainObject(body) || body.id !== 1 || typeof body.result !== "string" || !/^0x[0-9a-fA-F]{1,16}$/.test(body.result)) {
    logFailure("chain_check_invalid_answer");
    return {status: "unavailable"};
  }
  if (BigInt(body.result) !== BigInt(chainId)) {
    logFailure(`chain_mismatch expected=${chainId} reported=${BigInt(body.result).toString()}`);
    return {status: "mismatch"};
  }
  return {status: "verified"};
}

/**
 * Once per instance, chainId and upstream: a verified chain is remembered for the instance; a
 * mismatch is remembered for 60s so a corrected upstream recovers without a redeploy; an
 * unavailable or rate-limited check is not remembered. Concurrent first requests share one probe.
 */
async function checkChain(upstream: string, chainId: number, timeoutMs: number): Promise<ChainVerdict> {
  const key = `${chainId}:${upstream}`;
  const settled = settledChains.get(key);
  if (settled) {
    if (settled.verdict === "verified" || Date.now() - settled.at < CHAIN_MISMATCH_TTL_MS) {
      return {status: settled.verdict};
    }
    settledChains.delete(key);
  }
  let pending = pendingChains.get(key);
  if (!pending) {
    pending = probeChain(upstream, chainId, timeoutMs)
      .then((verdict) => {
        if (verdict.status === "verified" || verdict.status === "mismatch") {
          settledChains.set(key, {verdict: verdict.status, at: Date.now()});
        }
        return verdict;
      })
      .finally(() => pendingChains.delete(key));
    pendingChains.set(key, pending);
  }
  return pending;
}

// ── forwarding ───────────────────────────────────────────────────────────────

/** An upstream answer entry for one of our ids, rebuilt with only the JSON-RPC fields. */
function upstreamEntry(value: unknown): {id: number; outcome: {result: unknown} | {error: JsonRpcError}} | null {
  if (!isPlainObject(value) || value.jsonrpc !== "2.0" || typeof value.id !== "number" || !Number.isInteger(value.id)) {
    return null;
  }
  if ("error" in value && value.error !== undefined && value.error !== null) {
    const error = value.error;
    if (!isPlainObject(error) || typeof error.code !== "number" || typeof error.message !== "string") {
      return null;
    }
    const rebuilt: JsonRpcError = {code: error.code, message: error.message};
    if ("data" in error) rebuilt.data = error.data;
    return {id: value.id, outcome: {error: rebuilt}};
  }
  if (!("result" in value)) return null;
  return {id: value.id, outcome: {result: value.result}};
}

/**
 * Forwards the admitted entries under the proxy's own ids (1..n), so a client's ids, duplicates
 * included, never decide how answers are matched, then restores the client's ids.
 */
async function forward(
  upstream: {url: string; secrets: string[]},
  entries: JsonRpcRequest[],
  asBatch: boolean,
  timeoutMs: number,
  clientSignal: AbortSignal,
): Promise<
  | {ok: true; outcomes: Map<number, {result: unknown} | {error: JsonRpcError}>}
  | {ok: false; failure: FailureName; retryAfter?: number}
> {
  const outbound = entries.map((entry, index) => ({...entry, id: index + 1}));
  const answer = await postUpstream(upstream.url, asBatch ? outbound : outbound[0], timeoutMs, clientSignal);
  if (!answer.ok && answer.failure === "tooBig") {
    // Too large to read, so too large to return: every forwarded entry gets the named error.
    return {ok: true, outcomes: new Map(outbound.map(({id}) => [id, {error: {...RPC_PROXY_RESPONSE_TOO_BIG}}]))};
  }
  if (!answer.ok) return answer;
  const answerLower = answer.text.toLowerCase();
  if (upstream.secrets.some((secret) => answerLower.includes(secret))) {
    logFailure("upstream_echoed_its_url");
    return {ok: false, failure: "upstreamInvalid"};
  }
  const raw = asBatch ? answer.body : [answer.body];
  if (!Array.isArray(raw) || raw.length !== outbound.length) {
    logFailure("upstream_malformed");
    return {ok: false, failure: "upstreamInvalid"};
  }
  const outcomes = new Map<number, {result: unknown} | {error: JsonRpcError}>();
  for (const value of raw) {
    const parsed = upstreamEntry(value);
    if (!parsed || parsed.id < 1 || parsed.id > outbound.length || outcomes.has(parsed.id)) {
      logFailure("upstream_malformed");
      return {ok: false, failure: "upstreamInvalid"};
    }
    outcomes.set(parsed.id, parsed.outcome);
  }
  return {ok: true, outcomes};
}

// ── the handler ──────────────────────────────────────────────────────────────

export type RpcProxyOptions = {
  /** Defaults to process.env.RPC_PROXY_UPSTREAM_URL, read per request. */
  upstreamUrl?: string;
  /** Defaults to this build's NEXT_PUBLIC_CHAIN_ID. */
  chainId?: number;
  /** Defaults to RPC_PROXY_UPSTREAM_TIMEOUT_MS. */
  upstreamTimeoutMs?: number;
  /** Defaults to RPC_PROXY_CHAIN_PROBE_TIMEOUT_MS. */
  probeTimeoutMs?: number;
  /** Contract allowlist for eth_getLogs (defaults to protocol contracts + Morpho Blue on mainnet). */
  allowedLogAddresses?: ReadonlySet<string> | null;
  /** Contract allowlist for eth_call / eth_estimateGas (defaults to protocol + DEX + Morpho + bridge contracts on mainnet). */
  allowedCallAddresses?: ReadonlySet<string> | null;
  /** In-process per-IP fallback rate limit per minute (defaults to RPC_PROXY_DEFAULT_RATE_LIMIT_MAX). */
  rateLimitMaxPerMinute?: number;
};

export async function handleRpcProxyRequest(request: Request, options: RpcProxyOptions = {}): Promise<Response> {
  if (request.method !== "POST") return failure("methodNotAllowed");
  if (!rpcProxyOriginAllowed(request)) return failure("foreignOrigin");
  const rateLimit = checkRpcProxyRateLimit(request, options.rateLimitMaxPerMinute ?? RPC_PROXY_DEFAULT_RATE_LIMIT_MAX);
  if (!rateLimit.allowed) return failure("proxyRateLimited", undefined, rateLimit.retryAfterSec);

  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") return failure("notJson");
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const trimmed = declared.trim();
    if (!/^\d+$/.test(trimmed)) return failure("invalidRequest");
    if (Number(trimmed) > RPC_PROXY_MAX_BODY_BYTES) return failure("tooLarge");
  }

  let text: string | null;
  try {
    text = await readCapped(request.body, RPC_PROXY_MAX_BODY_BYTES);
  } catch {
    return failure("parseError");
  }
  if (text === null) return failure("tooLarge");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return failure("parseError");
  }

  const asBatch = Array.isArray(parsed);
  const rawEntries = asBatch ? (parsed as unknown[]) : [parsed];
  if (asBatch && rawEntries.length === 0) return failure("invalidRequest");
  if (rawEntries.length > RPC_PROXY_MAX_BATCH) return failure("batchTooLarge");
  const entries: JsonRpcRequest[] = [];
  for (const raw of rawEntries) {
    const entry = parseEntry(raw);
    if (!entry) return failure("invalidRequest");
    entries.push(entry);
  }

  const chainId = options.chainId ?? CHAIN_ID;
  const allowedLogAddresses =
    options.allowedLogAddresses !== undefined
      ? options.allowedLogAddresses
      : defaultAllowedLogAddresses(chainId);
  const allowedCallAddresses =
    options.allowedCallAddresses !== undefined
      ? options.allowedCallAddresses
      : defaultAllowedCallAddresses(chainId);
  let fullBlockCount = 0;
  const refusals = entries.map((entry) => {
    const refusal = rpcProxyEntryRefusal(entry, {allowedLogAddresses, allowedCallAddresses, chainId});
    if (refusal) return refusal;
    if (entry.method === "eth_getBlockByNumber" && entry.params?.[1] === true) {
      fullBlockCount += 1;
    }
    return null;
  });
  if (fullBlockCount > RPC_PROXY_MAX_FULL_BLOCKS_PER_BATCH) {
    return failure("tooManyFullBlocks", {entries, refusals, asBatch});
  }
  const DEFAULT_MAINNET_CALL_GAS = `0x${RPC_PROXY_MAX_CALL_GAS.toString(16)}`;
  const admitted = entries
    .filter((_, index) => refusals[index] === null)
    .map((entry) => {
      if (
        chainId === 1 &&
        (entry.method === "eth_call" || entry.method === "eth_estimateGas") &&
        entry.params &&
        isPlainObject(entry.params[0]) &&
        entry.params[0].gas === undefined
      ) {
        const nextParams = [{...entry.params[0], gas: DEFAULT_MAINNET_CALL_GAS}, ...entry.params.slice(1)];
        return {...entry, params: nextParams};
      }
      return entry;
    });
  let outcomes = new Map<number, {result: unknown} | {error: JsonRpcError}>();

  if (admitted.length > 0) {
    const known = {entries, refusals, asBatch};
    const upstream = rpcProxyUpstream(
      options.upstreamUrl ?? process.env[RPC_PROXY_UPSTREAM_ENV],
      chainId,
    );
    if (!upstream) {
      logFailure("upstream_unconfigured_or_invalid");
      return failure("unconfigured", known);
    }
    const verdict = await checkChain(upstream.url, chainId, options.probeTimeoutMs ?? RPC_PROXY_CHAIN_PROBE_TIMEOUT_MS);
    if (verdict.status === "mismatch") return failure("wrongChain", known);
    if (verdict.status === "rateLimited") return failure("upstreamRateLimited", known, verdict.retryAfter);
    if (verdict.status === "unavailable") return failure("upstreamUnavailable", known);
    const forwarded = await forward(
      upstream,
      admitted,
      asBatch,
      options.upstreamTimeoutMs ?? RPC_PROXY_UPSTREAM_TIMEOUT_MS,
      request.signal,
    );
    if (!forwarded.ok) return failure(forwarded.failure, known, forwarded.retryAfter);
    outcomes = forwarded.outcomes;
  }

  let forwardedIndex = 0;
  const answers: JsonRpcResponse[] = entries.map((entry, index) => {
    const refusal = refusals[index];
    if (refusal) return {jsonrpc: "2.0", id: entry.id, error: refusal};
    forwardedIndex += 1;
    const outcome = outcomes.get(forwardedIndex)!;
    return {jsonrpc: "2.0", id: entry.id, ...outcome};
  });
  const fitted = fitResponseBudget(answers);
  return respond(asBatch ? fitted : fitted[0], 200);
}

/**
 * Keeps the answer under {@link RPC_PROXY_MAX_RESPONSE_BYTES}: while it is over, the largest entry
 * is replaced by the named too-big error. Small entries in the same batch still answer.
 */
function fitResponseBudget(answers: JsonRpcResponse[]): JsonRpcResponse[] {
  const sizes = answers.map((answer) => Buffer.byteLength(JSON.stringify(answer)));
  // An array adds its brackets and one comma between entries.
  let total = sizes.reduce((sum, size) => sum + size, 0) + answers.length + 1;
  if (total <= RPC_PROXY_MAX_RESPONSE_BYTES) return answers;
  const fitted = [...answers];
  let replaced = 0;
  while (total > RPC_PROXY_MAX_RESPONSE_BYTES) {
    let largest = 0;
    for (let index = 1; index < sizes.length; index += 1) if (sizes[index] > sizes[largest]) largest = index;
    const tooBig: JsonRpcResponse = {jsonrpc: "2.0", id: fitted[largest].id, error: {...RPC_PROXY_RESPONSE_TOO_BIG}};
    const size = Buffer.byteLength(JSON.stringify(tooBig));
    if (size >= sizes[largest]) break; // nothing left to shrink; cannot happen with a 4 MB budget
    total -= sizes[largest] - size;
    sizes[largest] = size;
    fitted[largest] = tooBig;
    replaced += 1;
  }
  logFailure(`response_over_budget entries_replaced=${replaced}`);
  return fitted;
}
