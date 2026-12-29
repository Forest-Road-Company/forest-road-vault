import {createPublicClient, http, type Address, type PublicClient} from "viem";
import {mainnet, sepolia} from "viem/chains";
import {EXPECTED_CHAIN, LOCAL_SEPOLIA_FORK} from "@/lib/chain";
import {rpcProxyUpstream} from "@/lib/rpcProxy.server";

export const MULTICALL3_ADDRESS: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
export const COW_MAINNET_QUOTE_URL = "https://api.cow.fi/mainnet/api/v1/quote";
export const MAX_UINT256 = (1n << 256n) - 1n;

export const ECV_RESPONSE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

export function ecvMethodNotAllowed(): Response {
  return new Response(JSON.stringify({error: "method_not_allowed"}), {
    status: 405,
    headers: {
      "Content-Type": "application/json",
      Allow: "GET",
      ...ECV_RESPONSE_HEADERS,
    },
  });
}

const RPC_MAX_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MiB
const COW_MAX_RESPONSE_BYTES = 32 * 1024; // 32 KiB
const MAX_VERIFIED_UPSTREAMS = 64;
const PRIMARY_COOLDOWN_MS = 30_000;
const CHAIN_MISMATCH_TTL_MS = 60_000;
const COW_CACHE_TTL_MS = 8_000;
const COW_CACHE_MAX_ENTRIES = 64;
const DISCOUNT_QUOTE_CACHE_TTL_MS = 3_500;
const DISCOUNT_QUOTE_CACHE_MAX_ENTRIES = 64;
const STATE_CACHE_TTL_MS = 4_000;
const STATE_CACHE_MAX_ENTRIES = 16;
const STORAGE_CACHE_TTL_MS = 60_000;
const STORAGE_CACHE_MAX_ENTRIES = 32;

const verifiedUpstreams = new Set<string>();
const chainMismatchUntil = new Map<string, number>();
const pendingChainVerifications = new Map<string, Promise<boolean>>();
const primaryCooldownUntil = new Map<string, number>();

export interface CowQuoteResult {
  readonly buyAmount: bigint;
  readonly feeAmount: bigint;
  readonly error: string | null;
}

export interface CachedVaultStorageConfig {
  readonly minDepositUsdc: bigint;
  readonly minFirstDepositUsdc: bigint;
}

interface MonotonicCacheEntry {
  readonly expiresAt: number;
  readonly blockNumber: bigint | null;
  readonly body: Record<string, unknown>;
}

const cowQuoteCache = new Map<string, {expiresAt: number; result: CowQuoteResult}>();
const cowQuoteInFlight = new Map<string, Promise<CowQuoteResult>>();
const discountQuoteCache = new Map<string, MonotonicCacheEntry>();
const discountQuoteInFlight = new Map<string, Promise<{status: 200 | 502; body: Record<string, unknown>}>>();
const ecvStateCache = new Map<string, MonotonicCacheEntry>();
const ecvStateInFlight = new Map<
  string,
  Promise<{status: 200 | 502; blockNumber?: bigint; body: Record<string, unknown>}>
>();
const vaultStorageCache = new Map<
  string,
  {expiresAt: number; blockNumber: bigint | null; value: CachedVaultStorageConfig}
>();

export function resetEcvRpcStateForTests(): void {
  verifiedUpstreams.clear();
  chainMismatchUntil.clear();
  pendingChainVerifications.clear();
  primaryCooldownUntil.clear();
  cowQuoteCache.clear();
  cowQuoteInFlight.clear();
  discountQuoteCache.clear();
  discountQuoteInFlight.clear();
  ecvStateCache.clear();
  ecvStateInFlight.clear();
  vaultStorageCache.clear();
}

/**
 * Returns true when an error wrapped inside viem `multicall({allowFailure: true})` came from an outer
 * HTTP/RPC/timeout transport failure rather than a deterministic Solidity subcall revert.
 */
export function isOuterRpcTransportError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== "object" || depth > 5) return false;
  const name = (err as {name?: unknown}).name;
  if (
    name === "HttpRequestError" ||
    name === "TimeoutError" ||
    name === "AbortError" ||
    name === "RpcRequestError" ||
    name === "LimitExceededRpcError" ||
    name === "InternalRpcError" ||
    name === "ResourceUnavailableRpcError"
  ) {
    return true;
  }
  const cause = (err as {cause?: unknown}).cause;
  return cause && cause !== err ? isOuterRpcTransportError(cause, depth + 1) : false;
}

/**
 * Rethrows outer RPC transport failures that viem `multicall({allowFailure: true})` otherwise
 * swallows into per-entry `{status: "failure"}` results, allowing `withEcvRpcFailover` to trip
 * primary cooldown and retry the fallback RPC while keeping deterministic Solidity reverts local.
 */
export function rethrowIfMulticallTransportFailure(
  results: readonly {status: "success" | "failure"; error?: unknown}[],
): void {
  const transportFailure = results.find((r) => r.status === "failure" && isOuterRpcTransportError(r.error));
  if (transportFailure) {
    throw transportFailure.error;
  }
}

function parseCachedBlockNumber(body: Record<string, unknown>, explicitBlock?: bigint): bigint | null {
  if (explicitBlock !== undefined) return explicitBlock;
  const raw = body.blockNumber;
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    return BigInt(raw);
  }
  return null;
}

async function withMonotonicLruResponseCache<
  T extends {status: 200 | 502; blockNumber?: bigint; body: Record<string, unknown>},
>(params: {
  readonly cache: Map<string, MonotonicCacheEntry>;
  readonly inFlight: Map<string, Promise<T>>;
  readonly ttlMs: number;
  readonly maxEntries: number;
  readonly cacheKey: string;
  readonly bypassCache: boolean;
  readonly signal?: AbortSignal;
  readonly compute: () => Promise<T>;
}): Promise<{status: 200 | 502; body: Record<string, unknown>}> {
  if (params.signal?.aborted) {
    const abortErr = new Error("request_aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }

  const now = Date.now();
  if (!params.bypassCache) {
    const cached = params.cache.get(params.cacheKey);
    if (cached) {
      if (cached.expiresAt > now) {
        params.cache.delete(params.cacheKey);
        params.cache.set(params.cacheKey, cached);
        return {status: 200, body: cached.body};
      }
      params.cache.delete(params.cacheKey);
    }

    const existing = params.inFlight.get(params.cacheKey);
    if (existing) {
      const res = await raceWithSignal(existing, params.signal);
      return {status: res.status, body: res.body};
    }
  }

  const created = params
    .compute()
    .then((res) => {
      if (res.status === 200) {
        const writeNow = Date.now();
        const existingEntry = params.cache.get(params.cacheKey);
        const existingBlock = existingEntry && existingEntry.expiresAt > writeNow ? existingEntry.blockNumber : null;
        const incomingBlock = parseCachedBlockNumber(res.body, res.blockNumber);
        const isStaleOverwrite =
          existingBlock !== null && incomingBlock !== null && incomingBlock < existingBlock;
        if (!isStaleOverwrite) {
          // Delete before capacity check so warm-key updates never evict unrelated entries and move to MRU tail.
          params.cache.delete(params.cacheKey);
          if (params.cache.size >= params.maxEntries) {
            for (const [k, v] of params.cache) {
              if (v.expiresAt <= writeNow) params.cache.delete(k);
            }
            if (params.cache.size >= params.maxEntries) {
              const oldestKey = params.cache.keys().next().value;
              if (oldestKey !== undefined) params.cache.delete(oldestKey);
            }
          }
          params.cache.set(params.cacheKey, {
            expiresAt: writeNow + params.ttlMs,
            blockNumber: incomingBlock,
            body: res.body,
          });
        }
      }
      return res;
    })
    .finally(() => {
      if (params.inFlight.get(params.cacheKey) === created) {
        params.inFlight.delete(params.cacheKey);
      }
    });
  created.catch(() => undefined);

  if (!params.bypassCache) {
    params.inFlight.set(params.cacheKey, created);
  }
  const settled = await raceWithSignal(created, params.signal);
  return {status: settled.status, body: settled.body};
}

/**
 * Bounded 3.5s LRU micro-cache + signal-isolated in-flight deduplication for `/api/equity-carry/discount-quote`.
 * Pass `bypassCache: true` (`?fresh=1`) on explicit user refresh or post-approval pre-swap re-quotes.
 */
export async function withCachedDiscountQuote(params: {
  readonly cacheKey: string;
  readonly bypassCache: boolean;
  readonly signal?: AbortSignal;
  readonly compute: () => Promise<{status: 200 | 502; body: Record<string, unknown>}>;
}): Promise<{status: 200 | 502; body: Record<string, unknown>}> {
  return withMonotonicLruResponseCache({
    cache: discountQuoteCache,
    inFlight: discountQuoteInFlight,
    ttlMs: DISCOUNT_QUOTE_CACHE_TTL_MS,
    maxEntries: DISCOUNT_QUOTE_CACHE_MAX_ENTRIES,
    ...params,
  });
}

/**
 * Bounded 4s LRU micro-cache + signal-isolated in-flight deduplication for unauthenticated default
 * `/api/equity-carry/state` snapshots (`account === null` with default quote inputs).
 */
export async function withCachedEcvState(params: {
  readonly cacheKey: string;
  readonly bypassCache: boolean;
  readonly signal?: AbortSignal;
  readonly compute: () => Promise<{status: 200 | 502; blockNumber?: bigint; body: Record<string, unknown>}>;
}): Promise<{status: 200 | 502; body: Record<string, unknown>}> {
  return withMonotonicLruResponseCache({
    cache: ecvStateCache,
    inFlight: ecvStateInFlight,
    ttlMs: STATE_CACHE_TTL_MS,
    maxEntries: STATE_CACHE_MAX_ENTRIES,
    ...params,
  });
}

export function getCachedVaultStorageConfig(vaultAddress: Address): CachedVaultStorageConfig | null {
  const key = `${EXPECTED_CHAIN.id}:${vaultAddress.toLowerCase()}`;
  const entry = vaultStorageCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    vaultStorageCache.delete(key);
    return null;
  }
  return entry.value;
}

export function setCachedVaultStorageConfig(
  vaultAddress: Address,
  value: CachedVaultStorageConfig,
  blockNumber?: bigint,
): void {
  const now = Date.now();
  const key = `${EXPECTED_CHAIN.id}:${vaultAddress.toLowerCase()}`;
  const existing = vaultStorageCache.get(key);
  if (
    existing &&
    existing.expiresAt > now &&
    existing.blockNumber !== null &&
    blockNumber !== undefined &&
    blockNumber < existing.blockNumber
  ) {
    return;
  }
  vaultStorageCache.delete(key);
  if (vaultStorageCache.size >= STORAGE_CACHE_MAX_ENTRIES) {
    for (const [k, v] of vaultStorageCache) {
      if (v.expiresAt <= now) vaultStorageCache.delete(k);
    }
    if (vaultStorageCache.size >= STORAGE_CACHE_MAX_ENTRIES) {
      const oldest = vaultStorageCache.keys().next().value;
      if (oldest !== undefined) vaultStorageCache.delete(oldest);
    }
  }
  vaultStorageCache.set(key, {expiresAt: now + STORAGE_CACHE_TTL_MS, blockNumber: blockNumber ?? null, value});
}

/**
 * Races an arbitrary promise against a caller's `AbortSignal` without aborting the underlying shared
 * work and without leaking event listeners.
 */
export function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  const toAbortError = () => {
    if (signal.reason instanceof Error) return signal.reason;
    const err = new Error("request_aborted");
    err.name = "AbortError";
    return err;
  };
  if (signal.aborted) {
    return Promise.reject(toAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(toAbortError());
    };
    signal.addEventListener("abort", onAbort, {once: true});
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Parses an optional bounded positive base-10 integer query param without permitting leading zeros
 * or unbounded digit lengths (`O(n^2)` V8 BigInt DoS mitigation).
 */
export function parseStrictPositiveBigIntParam(
  raw: string | null,
  min: bigint,
  max: bigint,
): bigint | null | "invalid" {
  if (raw === null || raw.trim() === "") return null;
  const trimmed = raw.trim();
  if (!/^[1-9]\d{0,17}$/.test(trimmed)) return "invalid";
  const val = BigInt(trimmed);
  if (val < min || val > max) return "invalid";
  return val;
}

/** Reads an HTTP response body up to `maxBytes`, cancelling and releasing the stream lock on exit/overflow. */
export async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string | null> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(value);
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw err;
    }
    throw new Error("response_read_failed");
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore already-released lock
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/** Creates a bounded fetch wrapper enforcing `redirect: "error"`, `cache: "no-store"`, response byte cap, and signal chaining. */
function makeBoundedRpcFetch(parentSignal?: AbortSignal): typeof fetch {
  return async (input, init) => {
    const signals: AbortSignal[] = [];
    if (parentSignal) signals.push(parentSignal);
    if (init?.signal) signals.push(init.signal);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    const res = await fetch(input, {
      ...init,
      redirect: "error",
      cache: "no-store",
      signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return new Response("", {status: res.status, statusText: res.statusText});
    }
    const text = await readBoundedResponseText(res, RPC_MAX_RESPONSE_BYTES);
    if (text === null) {
      throw new Error("rpc_response_too_large");
    }
    return new Response(text, {
      status: res.status,
      statusText: res.statusText,
      headers: {"content-type": res.headers.get("content-type") ?? "application/json"},
    });
  };
}

export interface ValidatedRpcCandidate {
  readonly url: string;
  readonly role: "primary" | "fallback";
}

/** Resolves ordered validated RPC candidates (primary + distinct-origin fallback, respecting primary cooldown). */
export function resolveValidatedRpcCandidates(): ValidatedRpcCandidate[] {
  const candidates: ValidatedRpcCandidate[] = [];
  const seenOrigins = new Set<string>();
  const tryAdd = (raw: string | undefined, role: "primary" | "fallback") => {
    const validated = rpcProxyUpstream(raw, EXPECTED_CHAIN.id);
    if (!validated) return;
    try {
      const origin = new URL(validated.url).origin;
      if (seenOrigins.has(origin)) return;
      seenOrigins.add(origin);
      candidates.push({url: validated.url, role});
    } catch {
      return;
    }
  };
  tryAdd(process.env.RPC_PROXY_UPSTREAM_URL, "primary");
  tryAdd(process.env.RPC_PROXY_FALLBACK_URL, "fallback");

  if (candidates.length === 0 && EXPECTED_CHAIN.id !== 1 && EXPECTED_CHAIN.id !== 11155111) {
    const localRaw = process.env.NEXT_PUBLIC_RPC_URL?.trim();
    if (localRaw) {
      try {
        const parsed = new URL(localRaw);
        if (
          parsed.protocol === "http:" &&
          ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) &&
          !parsed.username &&
          !parsed.password &&
          !parsed.hash
        ) {
          candidates.push({url: parsed.toString(), role: "primary"});
        }
      } catch {
        // ignore invalid local URL
      }
    }
  }

  if (candidates.length > 1) {
    const primary = candidates[0]!;
    const primaryKey = `${EXPECTED_CHAIN.id}:${primary.url}`;
    const cooldownEnd = primaryCooldownUntil.get(primaryKey) ?? 0;
    if (Date.now() < cooldownEnd) {
      return [candidates[1]!, primary];
    }
  }
  return candidates;
}

function makeEcvClient(rpcUrl: string, timeoutMs: number, parentSignal?: AbortSignal): PublicClient {
  const chain =
    EXPECTED_CHAIN.id === 1 ? mainnet : EXPECTED_CHAIN.id === 11155111 ? sepolia : LOCAL_SEPOLIA_FORK;
  return createPublicClient({
    chain,
    transport: http(rpcUrl, {
      timeout: timeoutMs,
      retryCount: 0,
      fetchFn: makeBoundedRpcFetch(parentSignal),
      fetchOptions: {redirect: "error", cache: "no-store"},
    }),
  });
}

/**
 * Verifies upstream `eth_chainId` via a dedicated signal-free shared probe so one caller disconnecting
 * cannot abort or poison concurrent requests (and races per-caller against `callerSignal`).
 */
async function ensureUpstreamChainVerified(
  rpcUrl: string,
  probeTimeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<boolean> {
  const key = `${EXPECTED_CHAIN.id}:${rpcUrl}`;
  if (verifiedUpstreams.has(key)) return true;
  const mismatchExpiry = chainMismatchUntil.get(key);
  if (mismatchExpiry !== undefined) {
    if (Date.now() < mismatchExpiry) return false;
    chainMismatchUntil.delete(key);
  }

  let check = pendingChainVerifications.get(key);
  if (!check) {
    const probeClient = makeEcvClient(rpcUrl, Math.min(probeTimeoutMs, 5_000));
    const created = (async () => {
      const actualChainId = await probeClient.getChainId();
      if (actualChainId !== EXPECTED_CHAIN.id) {
        const now = Date.now();
        chainMismatchUntil.delete(key);
        if (chainMismatchUntil.size >= MAX_VERIFIED_UPSTREAMS) {
          for (const [k, exp] of chainMismatchUntil) {
            if (exp <= now) chainMismatchUntil.delete(k);
          }
          if (chainMismatchUntil.size >= MAX_VERIFIED_UPSTREAMS) {
            const oldest = chainMismatchUntil.keys().next().value;
            if (oldest !== undefined) chainMismatchUntil.delete(oldest);
          }
        }
        chainMismatchUntil.set(key, now + CHAIN_MISMATCH_TTL_MS);
        return false;
      }
      chainMismatchUntil.delete(key);
      if (verifiedUpstreams.size >= MAX_VERIFIED_UPSTREAMS) {
        verifiedUpstreams.clear();
      }
      verifiedUpstreams.add(key);
      return true;
    })().finally(() => {
      if (pendingChainVerifications.get(key) === created) {
        pendingChainVerifications.delete(key);
      }
    });
    // Prevent unhandled rejection when all waiting callers disconnect before probe finishes
    created.catch(() => undefined);
    pendingChainVerifications.set(key, created);
    check = created;
  }

  return raceWithSignal(check, callerSignal);
}

export class EcvChainMismatchError extends Error {
  constructor() {
    super("chain_mismatch");
    this.name = "EcvChainMismatchError";
  }
}

/**
 * Executes an RPC workload against validated ECV upstreams with signal-isolated deduplicated chain
 * verification, single-attempt (`retryCount: 0`) per-call and total-budget deadline enforcement, and
 * automatic primary-cooldown failover to `RPC_PROXY_FALLBACK_URL`.
 */
export async function withEcvRpcFailover<T>(params: {
  readonly timeoutMs: number;
  readonly totalBudgetMs?: number;
  readonly signal?: AbortSignal;
  readonly run: (client: PublicClient, attemptSignal: AbortSignal) => Promise<T>;
}): Promise<T> {
  const candidates = resolveValidatedRpcCandidates();
  if (candidates.length === 0) {
    throw new Error("rpc_unavailable");
  }

  const totalBudgetMs = params.totalBudgetMs ?? params.timeoutMs * 2;
  const deadlineAt = Date.now() + totalBudgetMs;
  const hasFallback = candidates.length > 1;
  let lastErr: unknown = null;

  for (let i = 0; i < candidates.length; i += 1) {
    if (params.signal?.aborted) {
      const abortErr = new Error("request_aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs < 500) {
      throw lastErr ?? new Error("rpc_deadline_exceeded");
    }
    const candidate = candidates[i]!;
    const attemptTimeoutMs = Math.min(params.timeoutMs, remainingMs);
    // Cumulative per-attempt deadline across multi-RTT `run(client)` calls (R3-M-01)
    const attemptController = new AbortController();
    const attemptTimer = setTimeout(() => {
      const timeoutErr = new Error("rpc_attempt_timeout");
      timeoutErr.name = "TimeoutError";
      attemptController.abort(timeoutErr);
    }, attemptTimeoutMs);
    const attemptSignal = params.signal
      ? AbortSignal.any([params.signal, attemptController.signal])
      : attemptController.signal;
    const client = makeEcvClient(candidate.url, attemptTimeoutMs, attemptSignal);
    const primaryCooldownKey = `${EXPECTED_CHAIN.id}:${candidate.url}`;

    try {
      const ok = await ensureUpstreamChainVerified(candidate.url, attemptTimeoutMs, attemptSignal);
      if (!ok) {
        throw new EcvChainMismatchError();
      }
      const runPromise = params.run(client, attemptSignal);
      // Avoid unhandled rejection if attemptSignal aborts before runPromise settles
      runPromise.catch(() => undefined);
      const value = await raceWithSignal(runPromise, attemptSignal);
      if (candidate.role === "primary") {
        primaryCooldownUntil.delete(primaryCooldownKey);
      }
      return value;
    } catch (err) {
      lastErr = err;
      // Only caller disconnect short-circuits failover; per-attempt budget timeouts trigger cooldown & fallback
      if (params.signal?.aborted) throw err;
      // Align with `/api/rpc`: primary chain mismatch fails closed immediately rather than masking misconfiguration.
      if (err instanceof EcvChainMismatchError && (candidate.role === "primary" || i + 1 >= candidates.length)) {
        throw err;
      }
      if (candidate.role === "primary" && hasFallback) {
        primaryCooldownUntil.set(primaryCooldownKey, Date.now() + PRIMARY_COOLDOWN_MS);
      }
    } finally {
      clearTimeout(attemptTimer);
      // Cancel any orphaned background subcalls (e.g., `storageReadsPromise` or sibling multicalls) on attempt exit.
      if (!attemptController.signal.aborted) {
        const endedErr = new Error("rpc_attempt_ended");
        endedErr.name = "AbortError";
        attemptController.abort(endedErr);
      }
    }
  }
  throw lastErr ?? new Error("rpc_failed");
}

function parseUint256Decimal(raw: unknown): bigint | null {
  if (typeof raw !== "string" || !/^\d{1,78}$/.test(raw)) return null;
  const val = BigInt(raw);
  if (val > MAX_UINT256) return null;
  return val;
}

/**
 * Queries CoW Protocol Mainnet `/api/v1/quote` with bounded 32 KiB stream reading, strict payload
 * verification (`sellToken`, `buyToken`, `kind`, `sellAmount > 0`, `sellAmount + feeAmount ===
 * sellAmountBeforeFee`, `buyAmount > 0`), LRU short-TTL micro-caching (8s), and signal-isolated
 * in-flight request deduplication.
 */
export async function fetchCowMainnetQuote(params: {
  readonly sellToken: Address;
  readonly buyToken: Address;
  readonly escrow: Address;
  readonly sellAmountBeforeFee: bigint;
  readonly signal?: AbortSignal;
}): Promise<CowQuoteResult> {
  if (params.signal?.aborted) {
    return {buyAmount: 0n, feeAmount: 0n, error: "CoW quote cancelled"};
  }

  const cacheKey = `${params.sellToken.toLowerCase()}:${params.buyToken.toLowerCase()}:${params.escrow.toLowerCase()}:${params.sellAmountBeforeFee.toString()}`;
  const now = Date.now();
  const cached = cowQuoteCache.get(cacheKey);
  if (cached) {
    if (cached.expiresAt > now) {
      // Refresh LRU order on cache hit
      cowQuoteCache.delete(cacheKey);
      cowQuoteCache.set(cacheKey, cached);
      return cached.result;
    }
    cowQuoteCache.delete(cacheKey);
  }

  let sharedWork = cowQuoteInFlight.get(cacheKey);
  if (!sharedWork) {
    const created = (async (): Promise<CowQuoteResult> => {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        const timeoutErr = new Error("CoW quote timed out");
        timeoutErr.name = "TimeoutError";
        controller.abort(timeoutErr);
      }, 5_000);
      try {
        const res = await fetch(COW_MAINNET_QUOTE_URL, {
          method: "POST",
          headers: {"content-type": "application/json"},
          redirect: "error",
          cache: "no-store",
          signal: controller.signal,
          body: JSON.stringify({
            sellToken: params.sellToken,
            buyToken: params.buyToken,
            from: params.escrow,
            receiver: params.escrow,
            kind: "sell",
            sellAmountBeforeFee: params.sellAmountBeforeFee.toString(),
            partiallyFillable: true,
          }),
        });

        if (res.status === 429) {
          await res.body?.cancel().catch(() => undefined);
          return {buyAmount: 0n, feeAmount: 0n, error: "CoW rate limited"};
        }
        if (res.status >= 500) {
          await res.body?.cancel().catch(() => undefined);
          return {buyAmount: 0n, feeAmount: 0n, error: "CoW upstream unavailable"};
        }

        const rawText = await readBoundedResponseText(res, COW_MAX_RESPONSE_BYTES);
        if (rawText === null) {
          return {buyAmount: 0n, feeAmount: 0n, error: "CoW response oversized"};
        }

        let parsed: unknown = null;
        try {
          parsed = rawText.length > 0 ? JSON.parse(rawText) : null;
        } catch {
          parsed = null;
        }

        if (!res.ok) {
          const errType =
            parsed && typeof parsed === "object" && !Array.isArray(parsed) && "errorType" in parsed
              ? (parsed as {errorType?: unknown}).errorType
              : null;
          const safeErr =
            typeof errType === "string" && /^[A-Za-z0-9_]{1,64}$/.test(errType)
              ? `CoW ${errType}`
              : `CoW HTTP ${res.status}`;
          return {buyAmount: 0n, feeAmount: 0n, error: safeErr};
        }

        const rawQuote =
          parsed && typeof parsed === "object" && !Array.isArray(parsed) && "quote" in parsed
            ? (parsed as {quote?: unknown}).quote
            : null;
        const quote =
          rawQuote && typeof rawQuote === "object" && !Array.isArray(rawQuote)
            ? (rawQuote as Record<string, unknown>)
            : null;
        if (!quote) {
          return {buyAmount: 0n, feeAmount: 0n, error: "CoW invalid quote payload"};
        }

        // Strict required token-pair and kind verification
        if (
          typeof quote.sellToken !== "string" ||
          typeof quote.buyToken !== "string" ||
          quote.sellToken.toLowerCase() !== params.sellToken.toLowerCase() ||
          quote.buyToken.toLowerCase() !== params.buyToken.toLowerCase()
        ) {
          return {buyAmount: 0n, feeAmount: 0n, error: "CoW token mismatch"};
        }
        if (quote.kind !== undefined && quote.kind !== "sell") {
          return {buyAmount: 0n, feeAmount: 0n, error: "CoW invalid quote kind"};
        }

        const buyAmount = parseUint256Decimal(quote.buyAmount);
        const feeAmount = quote.feeAmount === undefined ? 0n : parseUint256Decimal(quote.feeAmount);
        const sellAmount = parseUint256Decimal(quote.sellAmount);

        if (buyAmount === null || feeAmount === null || buyAmount <= 0n) {
          return {buyAmount: 0n, feeAmount: 0n, error: "CoW zero or invalid quote"};
        }
        if (feeAmount >= params.sellAmountBeforeFee) {
          return {buyAmount: 0n, feeAmount: 0n, error: "CoW fee exceeds order size"};
        }
        if (sellAmount === null || sellAmount <= 0n || sellAmount + feeAmount !== params.sellAmountBeforeFee) {
          return {buyAmount: 0n, feeAmount: 0n, error: "CoW sell amount mismatch"};
        }

        const result: CowQuoteResult = {buyAmount, feeAmount, error: null};
        const writeNow = Date.now();
        cowQuoteCache.delete(cacheKey);
        if (cowQuoteCache.size >= COW_CACHE_MAX_ENTRIES) {
          for (const [k, v] of cowQuoteCache) {
            if (v.expiresAt <= writeNow) cowQuoteCache.delete(k);
          }
          if (cowQuoteCache.size >= COW_CACHE_MAX_ENTRIES) {
            const oldestKey = cowQuoteCache.keys().next().value;
            if (oldestKey !== undefined) cowQuoteCache.delete(oldestKey);
          }
        }
        cowQuoteCache.set(cacheKey, {expiresAt: writeNow + COW_CACHE_TTL_MS, result});
        return result;
      } catch (err) {
        const timedOut =
          (err instanceof Error && err.name === "TimeoutError") ||
          (controller.signal.aborted &&
            controller.signal.reason instanceof Error &&
            controller.signal.reason.name === "TimeoutError");
        return {
          buyAmount: 0n,
          feeAmount: 0n,
          error: timedOut ? "CoW quote timed out" : "CoW quote unavailable",
        };
      } finally {
        clearTimeout(timer);
      }
    })().finally(() => {
      if (cowQuoteInFlight.get(cacheKey) === created) {
        cowQuoteInFlight.delete(cacheKey);
      }
    });
    created.catch(() => undefined);

    cowQuoteInFlight.set(cacheKey, created);
    sharedWork = created;
  }

  try {
    return await raceWithSignal(sharedWork, params.signal);
  } catch {
    return {buyAmount: 0n, feeAmount: 0n, error: "CoW quote cancelled"};
  }
}
