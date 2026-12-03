/**
 * Server-only fail-closed configuration loaders, runtime kill-switches (OPS-R1-M03, R2-L03),
 * SSRF-hardened Solana RPC URL validator (OPS-R1-L04), bounded upstream response reader,
 * Vercel-safe per-client rate limiter (R2-H04), strict CCTP V2 BurnMessage authenticator (R2-H05),
 * and strictly method + account/ATA-allowlisted Solana JSON-RPC proxy validator (R2-H04).
 */
import {PublicKey} from "@solana/web3.js";
import {getAddress, type Address} from "viem";
import {BRIDGE_RESPONSE_HEADERS, BridgeUnavailable} from "./bscBuy.server";
import {
  baseRouteGuard,
  checkBridgeRouteRateLimit,
  parseIrisApiOrigin,
  resetBaseRedeemStatusRateLimits,
} from "./baseFeatures.server";
import {isPrivateOrReservedHost} from "./serverHostGuard.server";
import {
  SOLANA_BRIDGE,
  parseSolanaBindings,
  parseSolanaMarketsConfig,
  solanaAnyBuildEnabled,
  solanaBuyBuildEnabled,
  solanaJupiterMarketBuildEnabled,
  solanaKaminoMarketBuildEnabled,
  solanaMarketsBuildEnabled,
  solanaPrimaryMintBuildEnabled,
  solanaPubkey,
  solanaRedeemBuildEnabled,
  type SolanaBridgeBindings,
  type SolanaMarketsConfig,
} from "./solanaBridge";
import {getAssociatedTokenAddressSync} from "./solanaToken";

type Env = Readonly<Record<string, string | undefined>>;

export const SOLANA_RESPONSE_HEADERS = BRIDGE_RESPONSE_HEADERS;
export const solanaRouteGuard = baseRouteGuard;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const SOLANA_RPC_TIMEOUT_MS = 8_000;
export const SOLANA_UPSTREAM_MAX_BYTES = 131_072;
export const SOLANA_MULTI_ACCOUNT_MAX_BYTES = 262_144;
export const SOLANA_IRIS_MAX_BYTES = 1_048_576;
const SOLANA_ACCOUNT_SLICE_MAX_BYTES = 4_096;
const SOLANA_MARKET_ACCOUNT_SLICE_MAX_BYTES = 32_768;
const SOLANA_MULTI_MAX_ACCOUNTS = 8;
const SOLANA_MULTI_MAX_LARGE_ACCOUNTS = 4;
const EVEN_HEX_RE = /^0x([0-9a-fA-F]{2})+$/;
const CCTP_EXACT_BURN_MSG_BYTES = 376;
const CCTP_ATTESTATION_SIG_BYTES = 65;
const CCTP_MIN_ATTESTATION_BYTES = CCTP_ATTESTATION_SIG_BYTES * 2;
const CCTP_MAX_ATTESTATION_BYTES = 4_096;

const ALLOWED_SOLANA_RPC_METHODS = new Set([
  "getGenesisHash",
  "getSlot",
  "getLatestBlockhash",
  "getAccountInfo",
  "getMultipleAccounts",
  "getTokenAccountBalance",
  "getSignatureStatuses",
]);

const verifiedGenesisByUrl = new Set<string>();
const pendingGenesisByUrl = new Map<string, Promise<void>>();

/** Dedicated 405 Method Not Allowed for GET-only `/api/solana/*` endpoints (OPS-R1-L03). */
export function solanaGetMethodNotAllowed(): Response {
  return Response.json(
    {ok: false, message: "Only GET is accepted."},
    {status: 405, headers: {...SOLANA_RESPONSE_HEADERS, Allow: "GET, HEAD"}},
  );
}

/**
 * Per-client sliding-window LRU rate limiter delegating to `checkBridgeRouteRateLimit` (R2-H04),
 * preventing spoofed `X-Forwarded-For` bypasses and fixed-window boundary bursts.
 */
export function checkSolanaClientRateLimit(
  request: Request,
  bucket: string,
  maxPerMinute = 60,
  nowMs = Date.now(),
  env: Env = process.env,
): Response | null {
  return checkBridgeRouteRateLimit(request, bucket, maxPerMinute, nowMs, env);
}

/** Streaming bounded text reader preventing OOM from oversized upstream RPC/Iris responses (OPS-R1-H05/H06). */
export async function readBoundedText(res: Response, maxBytes = SOLANA_UPSTREAM_MAX_BYTES): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error("upstream_response_too_large");
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("upstream_response_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isPrivateOrMetadataHost(hostname: string): boolean {
  return isPrivateOrReservedHost(hostname);
}

export function parseSolanaRpcUrl(raw: string | undefined, env: Env = process.env): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) throw new BridgeUnavailable("Solana RPC URL is not configured.");
  let u: URL;
  try { u = new URL(trimmed); } catch { throw new BridgeUnavailable("Solana RPC URL is invalid."); }
  const isLocal = env.NODE_ENV !== "production" && u.protocol === "http:" && LOOPBACK.has(u.hostname);
  if (u.protocol !== "https:" && !isLocal) throw new BridgeUnavailable("Solana RPC URL must use https.");
  if (u.hostname.endsWith(".") || u.username !== "" || u.password !== "" || u.hash !== "") {
    throw new BridgeUnavailable("Solana RPC URL contains disallowed parts.");
  }
  if (!isLocal && isPrivateOrMetadataHost(u.hostname)) {
    throw new BridgeUnavailable("Solana RPC URL must not target a private or metadata host.");
  }
  return trimmed;
}

function parseBindingsEnv(env: Env): SolanaBridgeBindings {
  const raw = env.SOLANA_BRIDGE_BINDINGS_JSON?.trim();
  if (!raw || raw.length > 8_192) throw new BridgeUnavailable("Solana bridge deployment bindings are not configured.");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new BridgeUnavailable("Solana bridge bindings JSON is invalid."); }
  return parseSolanaBindings(parsed);
}

function assertSolanaBindingsMarketsAgreement(
  bindings: SolanaBridgeBindings,
  markets: SolanaMarketsConfig,
): void {
  if (
    markets.susdfrMint !== bindings.susdfrMint ||
    markets.rateStatePda !== bindings.rateStatePda ||
    markets.rateReceiverProgram !== bindings.rateReceiverProgram
  ) {
    throw new BridgeUnavailable("Solana markets config does not match bridge bindings.");
  }
  const bridgeOnly = new Set<string>([
    bindings.oftProgram,
    bindings.oftStorePda,
    bindings.rateReceiverProgram,
    ...(bindings.meteoraPool ? [bindings.meteoraPool] : []),
  ]);
  const venueAddrs: string[] = [];
  if (markets.kamino) {
    venueAddrs.push(
      markets.kamino.lendingMarket,
      markets.kamino.susdfrReserve,
      markets.kamino.usdcReserve,
      markets.kamino.scopePriceFeed,
    );
  }
  if (markets.jupiter) {
    venueAddrs.push(
      markets.jupiter.vaultAddress,
      markets.jupiter.vaultConfig,
      markets.jupiter.oracleFeed,
    );
  }
  for (const addr of venueAddrs) {
    if (bridgeOnly.has(addr)) {
      throw new BridgeUnavailable("Solana markets venue address overlaps with bridge bindings.");
    }
  }
}

/**
 * Loads Solana read proxy access strictly pairing build + server switches (R2-L03)
 * and scoping `allowedAccounts`, `largeAccounts` (32 KiB Kamino/Jupiter market accounts),
 * and `allowedMints` solely to actively enabled surfaces. Fails closed on missing/corrupt configs.
 */
export function loadSolanaReadAccess(env: Env = process.env): {
  solanaRpc: string;
  allowedAccounts: Set<string>;
  largeAccounts: Set<string>;
  allowedMints: Set<string>;
} {
  if (!solanaAnyBuildEnabled(env)) {
    throw new BridgeUnavailable("Solana reads are not enabled.");
  }
  const buyOpen = env.SOLANA_BUY_ENABLED === "true" && solanaBuyBuildEnabled(env);
  const primaryMintOpen = env.SOLANA_PRIMARY_MINT_ENABLED === "true" && solanaPrimaryMintBuildEnabled(env);
  // W-D4(1): redeem tracking reads stay open whenever NEXT_PUBLIC_SOLANA_REDEEM=true.
  const redeemOpen = solanaRedeemBuildEnabled(env);
  const kaminoOpen = env.SOLANA_KAMINO_MARKET_ENABLED === "true" && solanaKaminoMarketBuildEnabled(env);
  const jupiterOpen = env.SOLANA_JUPITER_MARKET_ENABLED === "true" && solanaJupiterMarketBuildEnabled(env);

  if (!buyOpen && !primaryMintOpen && !redeemOpen && !kaminoOpen && !jupiterOpen) {
    throw new BridgeUnavailable("Solana reads are paused.");
  }

  const allowedAccounts = new Set<string>([SOLANA_BRIDGE.solanaUsdcMint]);
  const largeAccounts = new Set<string>();
  const allowedMints = new Set<string>([SOLANA_BRIDGE.solanaUsdcMint]);

  let loadedBindings: SolanaBridgeBindings | null = null;
  if (buyOpen || primaryMintOpen || redeemOpen) {
    loadedBindings = parseBindingsEnv(env);
    allowedAccounts.add(loadedBindings.susdfrMint);
    allowedAccounts.add(loadedBindings.oftStorePda);
    allowedAccounts.add(loadedBindings.rateStatePda);
    allowedMints.add(loadedBindings.susdfrMint);
    if (buyOpen && loadedBindings.meteoraPool) allowedAccounts.add(loadedBindings.meteoraPool);
  }
  if (kaminoOpen || jupiterOpen) {
    const rawMarkets = env.SOLANA_MARKETS_CONFIG_JSON?.trim();
    if (!rawMarkets || rawMarkets.length > 8_192) {
      throw new BridgeUnavailable("Solana markets configuration is missing.");
    }
    let parsedMarkets: unknown;
    try {
      parsedMarkets = JSON.parse(rawMarkets);
    } catch {
      throw new BridgeUnavailable("Solana markets JSON is invalid.");
    }
    const m = parseSolanaMarketsConfig(parsedMarkets);
    if (!loadedBindings && env.SOLANA_BRIDGE_BINDINGS_JSON?.trim()) {
      loadedBindings = parseBindingsEnv(env);
    }
    if (loadedBindings) {
      assertSolanaBindingsMarketsAgreement(loadedBindings, m);
    }
    allowedAccounts.add(m.susdfrMint);
    allowedAccounts.add(m.rateStatePda);
    allowedMints.add(m.susdfrMint);
    if (kaminoOpen && m.kamino) {
      for (const acct of [m.kamino.lendingMarket, m.kamino.susdfrReserve, m.kamino.usdcReserve, m.kamino.scopePriceFeed]) {
        allowedAccounts.add(acct);
        largeAccounts.add(acct);
      }
    }
    if (jupiterOpen && m.jupiter) {
      for (const acct of [m.jupiter.vaultAddress, m.jupiter.vaultConfig, m.jupiter.oracleFeed]) {
        allowedAccounts.add(acct);
        largeAccounts.add(acct);
      }
    }
    if (!(buyOpen || primaryMintOpen || redeemOpen) && !(kaminoOpen && m.kamino) && !(jupiterOpen && m.jupiter)) {
      throw new BridgeUnavailable("No enabled Solana lending venue is configured.");
    }
  }

  return {
    solanaRpc: parseSolanaRpcUrl(env.SOLANA_RPC_URL, env),
    allowedAccounts,
    largeAccounts,
    allowedMints,
  };
}

/**
 * Decoupled Solana buy & 1:1 primary deposit loader:
 * opens when EITHER secondary buy (`NEXT_PUBLIC_SOLANA_BUY` + `SOLANA_BUY_ENABLED`) OR
 * institutional 1:1 primary deposit (`NEXT_PUBLIC_SOLANA_PRIMARY_MINT` + `SOLANA_PRIMARY_MINT_ENABLED`) is enabled.
 */
export function loadSolanaBuyConfig(env: Env = process.env): {
  bindings: SolanaBridgeBindings;
  secondaryBuyEnabled: boolean;
  primaryMintEnabled: boolean;
} {
  const secondaryBuyEnabled = env.SOLANA_BUY_ENABLED === "true" && solanaBuyBuildEnabled(env);
  const primaryMintEnabled = env.SOLANA_PRIMARY_MINT_ENABLED === "true" && solanaPrimaryMintBuildEnabled(env);
  if (!secondaryBuyEnabled && !primaryMintEnabled) {
    throw new BridgeUnavailable("Solana purchases are not open on this site yet.");
  }
  parseSolanaRpcUrl(env.SOLANA_RPC_URL, env);
  return {
    bindings: parseBindingsEnv(env),
    secondaryBuyEnabled,
    primaryMintEnabled,
  };
}

/**
 * Tracking-only Solana redemption loader (W-D4(1) / OPS-R1-M03): gated on `NEXT_PUBLIC_SOLANA_REDEEM=true`
 * (NOT `SOLANA_REDEEM_ENABLED`), so pausing new Solana redemptions never bricks in-flight Circle Iris lookups.
 */
export function loadSolanaRedeemTrackingConfig(env: Env = process.env): {
  bindings: SolanaBridgeBindings;
  irisApiUrl: string;
} {
  if (!solanaRedeemBuildEnabled(env)) {
    throw new BridgeUnavailable("Solana redemption tracking is not open on this site yet.");
  }
  return {
    bindings: parseBindingsEnv(env),
    irisApiUrl: parseIrisApiOrigin(env.SOLANA_IRIS_API_URL, env),
  };
}

/** Requires BOTH `NEXT_PUBLIC_SOLANA_REDEEM=true` AND runtime kill-switch `SOLANA_REDEEM_ENABLED=true` (OPS-R1-M03). */
export function loadSolanaRedeemConfig(env: Env = process.env): {
  bindings: SolanaBridgeBindings;
  irisApiUrl: string;
} {
  if (env.SOLANA_REDEEM_ENABLED !== "true" || !solanaRedeemBuildEnabled(env)) {
    throw new BridgeUnavailable("Solana redemption is not open on this site yet.");
  }
  parseSolanaRpcUrl(env.SOLANA_RPC_URL, env);
  return loadSolanaRedeemTrackingConfig(env);
}

/** Applies runtime server kill-switches to Kamino & Jupiter lending/borrowing switches (OPS-R1-M03). */
export function loadSolanaMarketsConfig(env: Env = process.env): {
  markets: SolanaMarketsConfig;
  kaminoEnabled: boolean;
  jupiterEnabled: boolean;
} {
  if (!solanaMarketsBuildEnabled(env)) {
    throw new BridgeUnavailable("Solana lending markets are not open on this site yet.");
  }
  parseSolanaRpcUrl(env.SOLANA_RPC_URL, env);
  const raw = env.SOLANA_MARKETS_CONFIG_JSON?.trim();
  if (!raw || raw.length > 8_192) throw new BridgeUnavailable("Solana markets configuration is missing.");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new BridgeUnavailable("Solana markets JSON is invalid."); }
  const full = parseSolanaMarketsConfig(parsed);
  // Cross-validate against SOLANA_BRIDGE_BINDINGS_JSON whenever both are configured.
  if (env.SOLANA_BRIDGE_BINDINGS_JSON?.trim()) {
    const b = parseBindingsEnv(env);
    assertSolanaBindingsMarketsAgreement(b, full);
  }
  const kaminoEnabled =
    env.SOLANA_KAMINO_MARKET_ENABLED === "true" && solanaKaminoMarketBuildEnabled(env);
  const jupiterEnabled =
    env.SOLANA_JUPITER_MARKET_ENABLED === "true" && solanaJupiterMarketBuildEnabled(env);

  const kamino =
    kaminoEnabled && full.kamino
      ? {
        ...full.kamino,
        lendingOpen: full.kamino.lendingOpen && env.SOLANA_KAMINO_LENDING_OPEN === "true",
        borrowingOpen: full.kamino.borrowingOpen && env.SOLANA_KAMINO_BORROWING_OPEN === "true",
      }
      : null;
  const jupiter =
    jupiterEnabled && full.jupiter
      ? {
        ...full.jupiter,
        lendingOpen: full.jupiter.lendingOpen && env.SOLANA_JUPITER_LENDING_OPEN === "true",
        borrowingOpen: full.jupiter.borrowingOpen && env.SOLANA_JUPITER_BORROWING_OPEN === "true",
      }
      : null;

  const markets: SolanaMarketsConfig = {
    susdfrMint: full.susdfrMint,
    rateReceiverProgram: full.rateReceiverProgram,
    rateStatePda: full.rateStatePda,
    kamino,
    jupiter,
  };
  if (!markets.kamino && !markets.jupiter) {
    throw new BridgeUnavailable("No enabled Solana lending venue is configured.");
  }
  return {markets, kaminoEnabled, jupiterEnabled};
}

export type SolanaRpcId = string | number | null;
export type ValidatedSolanaRpcCall =
  | {id: SolanaRpcId; method: string; params: unknown[]}
  | {id: SolanaRpcId; error: {code: number; message: string}};

/**
 * Strictly validates JSON-RPC calls to `/api/solana/rpc` (OPS-R1-H05, R2-H04):
 * - `allowedAccounts` is REQUIRED (fail-closed, never optional).
 * - `getAccountInfo` ONLY permits accounts in `allowedAccounts` with a 4 KiB `dataSlice`.
 * - `getTokenAccountBalance` ONLY permits either an allowlisted protocol account OR
 *   `[ownerPubkey, mintPubkey]` where `mintPubkey` is in `allowedMints` (`{USDC, susdfrMint}`),
 *   deriving the canonical ATA server-side so arbitrary SPL token accounts cannot be probed.
 */
export function validateSolanaWalletRpc(
  body: unknown,
  allowedAccounts: ReadonlySet<string>,
  allowedMints: ReadonlySet<string> = new Set([SOLANA_BRIDGE.solanaUsdcMint]),
  largeAccounts?: ReadonlySet<string>,
): ValidatedSolanaRpcCall {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {id: null, error: {code: -32600, message: "Invalid JSON-RPC request."}};
  }
  const b = body as Record<string, unknown>;
  const validId =
    (typeof b.id === "string" && b.id.length <= 128) ||
    (typeof b.id === "number" && Number.isSafeInteger(b.id)) ||
    b.id === null;
  const id: SolanaRpcId = validId ? (b.id as SolanaRpcId) : null;
  if (!validId || b.jsonrpc !== "2.0" || typeof b.method !== "string") {
    return {id, error: {code: -32600, message: "Invalid JSON-RPC envelope."}};
  }
  if (!ALLOWED_SOLANA_RPC_METHODS.has(b.method)) {
    return {id, error: {code: -32601, message: "Method is not allowed on this Solana read proxy."}};
  }
  const rawParams = b.params === undefined ? [] : b.params;
  if (!Array.isArray(rawParams) || rawParams.length > 2) {
    return {id, error: {code: -32602, message: "Invalid RPC parameters."}};
  }

  if (b.method === "getGenesisHash" || b.method === "getSlot" || b.method === "getLatestBlockhash") {
    return {id, method: b.method, params: b.method === "getGenesisHash" ? [] : [{commitment: "confirmed"}]};
  }
  if (b.method === "getAccountInfo") {
    let account: string;
    try {
      account = solanaPubkey(rawParams[0], "account");
    } catch {
      return {id, error: {code: -32602, message: "Invalid Solana account address."}};
    }
    if (!allowedAccounts.has(account)) {
      return {id, error: {code: -32602, message: "Account is not allowlisted for getAccountInfo."}};
    }
    const maxSlice = largeAccounts?.has(account)
      ? SOLANA_MARKET_ACCOUNT_SLICE_MAX_BYTES
      : SOLANA_ACCOUNT_SLICE_MAX_BYTES;
    return {
      id,
      method: b.method,
      params: [
        account,
        {
          encoding: "base64",
          commitment: "confirmed",
          dataSlice: {offset: 0, length: maxSlice},
        },
      ],
    };
  }
  if (b.method === "getMultipleAccounts") {
    const accountsRaw = rawParams[0];
    if (!Array.isArray(accountsRaw) || accountsRaw.length === 0 || accountsRaw.length > SOLANA_MULTI_MAX_ACCOUNTS) {
      return {id, error: {code: -32602, message: "Invalid Solana account list."}};
    }
    const validated: string[] = [];
    const seen = new Set<string>();
    let largeCount = 0;
    for (const item of accountsRaw) {
      let account: string;
      try {
        account = solanaPubkey(item, "account");
      } catch {
        return {id, error: {code: -32602, message: "Invalid Solana account address."}};
      }
      if (seen.has(account)) {
        return {id, error: {code: -32602, message: "Duplicate Solana account in getMultipleAccounts."}};
      }
      if (!allowedAccounts.has(account)) {
        return {id, error: {code: -32602, message: "Account is not allowlisted for getMultipleAccounts."}};
      }
      seen.add(account);
      if (largeAccounts?.has(account)) largeCount += 1;
      validated.push(account);
    }
    if (largeCount > SOLANA_MULTI_MAX_LARGE_ACCOUNTS) {
      return {id, error: {code: -32602, message: "Too many large market accounts in a single batch."}};
    }
    // CRV-WEB-18: Forbid mixing large market accounts (32 KiB slice) and regular accounts (1 KiB slice) in one batch.
    if (largeCount > 0 && largeCount < validated.length) {
      return {id, error: {code: -32602, message: "Cannot mix large market accounts and regular accounts in getMultipleAccounts."}};
    }
    const hasLarge = largeCount > 0;
    return {
      id,
      method: b.method,
      params: [
        validated,
        {
          encoding: "base64",
          commitment: "confirmed",
          dataSlice: {offset: 0, length: hasLarge ? SOLANA_MARKET_ACCOUNT_SLICE_MAX_BYTES : SOLANA_ACCOUNT_SLICE_MAX_BYTES},
        },
      ],
    };
  }
  if (b.method === "getTokenAccountBalance") {
    // R2-H04: forbid arbitrary unvalidated SPL token accounts. Allow either an allowlisted account
    // OR `[ownerPubkey, mintPubkey]` where mint is strictly in `allowedMints`, deriving ATA server-side!
    if (rawParams.length === 2 && typeof rawParams[1] === "string") {
      let owner: string;
      let mint: string;
      try {
        owner = solanaPubkey(rawParams[0], "owner");
        mint = solanaPubkey(rawParams[1], "mint");
      } catch {
        return {id, error: {code: -32602, message: "Invalid Solana owner or mint address."}};
      }
      if (!allowedMints.has(mint)) {
        return {id, error: {code: -32602, message: "Mint is not allowlisted for token balance reads."}};
      }
      const derivedAta = getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true).toBase58();
      return {id, method: b.method, params: [derivedAta, {commitment: "confirmed"}]};
    }
    let account: string;
    try {
      account = solanaPubkey(rawParams[0], "account");
    } catch {
      return {id, error: {code: -32602, message: "Invalid Solana token account address."}};
    }
    if (!allowedAccounts.has(account)) {
      return {id, error: {code: -32602, message: "Token account is not allowlisted; pass [owner, mint]."}};
    }
    return {id, method: b.method, params: [account, {commitment: "confirmed"}]};
  }
  // getSignatureStatuses: strictly 1..4 Base58 signatures decoding to exact 64 Ed25519 bytes, searchTransactionHistory: false (OPS-R1-H05, CRV-FC-14)
  const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const isValidSolanaSignature64 = (s: unknown): s is string => {
    if (typeof s !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(s)) return false;
    let leadingOnes = 0;
    while (leadingOnes < s.length && s[leadingOnes] === "1") leadingOnes += 1;
    let value = 0n;
    for (let i = leadingOnes; i < s.length; i += 1) {
      const digit = BASE58_ALPHABET.indexOf(s[i]!);
      if (digit < 0) return false;
      value = value * 58n + BigInt(digit);
    }
    const valueBytes = value === 0n ? 0 : Math.ceil(value.toString(16).length / 2);
    // CRV-FC2-12: reject the all-zero 64-byte signature ("1".repeat(64)).
    return value > 0n && leadingOnes + valueBytes === 64;
  };
  const sigs = rawParams[0];
  if (
    !Array.isArray(sigs) ||
    sigs.length === 0 ||
    sigs.length > 4 ||
    sigs.some((s) => !isValidSolanaSignature64(s))
  ) {
    return {id, error: {code: -32602, message: "Invalid Solana signature list."}};
  }
  return {id, method: b.method, params: [sigs, {searchTransactionHistory: false}]};
}

export async function forwardSolanaReadRpc(
  rpcUrl: string,
  method: string,
  params: unknown[],
  fetcher: typeof fetch = fetch,
  clientSignal?: AbortSignal,
): Promise<unknown> {
  const callUpstream = async (m: string, p: unknown[], signal?: AbortSignal) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SOLANA_RPC_TIMEOUT_MS);
    const onClientAbort = () => controller.abort();
    signal?.addEventListener("abort", onClientAbort, {once: true});
    try {
      if (signal?.aborted) throw new Error("solana_rpc_aborted");
      const res = await fetcher(rpcUrl, {
        method: "POST",
        headers: {"content-type": "application/json"},
        body: JSON.stringify({jsonrpc: "2.0", id: 1, method: m, params: p}),
        redirect: "error",
        cache: "no-store",
        signal: controller.signal,
      });
      // Some RPC gateways (including Alchemy) map JSON-RPC -32602 ("could not find account") to HTTP 400.
      const allowHttp400MissingAta = m === "getTokenAccountBalance" && res.status === 400;
      if (!res.ok && !allowHttp400MissingAta) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`solana_rpc_http_${res.status}`);
      }
      const maxBytes = m === "getMultipleAccounts" ? SOLANA_MULTI_ACCOUNT_MAX_BYTES : SOLANA_UPSTREAM_MAX_BYTES;
      const text = await readBoundedText(res, maxBytes);
      const json = JSON.parse(text) as {
        jsonrpc?: unknown;
        id?: unknown;
        result?: unknown;
        error?: {code?: unknown; message?: unknown};
      };
      // Normalize missing-ATA `-32602` ("could not find account") on `getTokenAccountBalance`
      // as a zero balance so wallets that have never held sUSDfr/USDC do not fail with HTTP 502.
      if (
        m === "getTokenAccountBalance" &&
        json &&
        typeof json === "object" &&
        json.jsonrpc === "2.0" &&
        json.id === 1 &&
        json.error &&
        json.error.code === -32602 &&
        typeof json.error.message === "string" &&
        /could not find account/i.test(json.error.message)
      ) {
        return {
          context: {slot: 0},
          value: {amount: "0", decimals: SOLANA_BRIDGE.solanaDecimals, uiAmount: 0, uiAmountString: "0"},
        };
      }
      if (!res.ok) {
        throw new Error(`solana_rpc_http_${res.status}`);
      }
      // R2-L03: verify JSON-RPC 2.0 envelope & id match before forwarding result
      if (
        !json ||
        typeof json !== "object" ||
        json.jsonrpc !== "2.0" ||
        json.id !== 1 ||
        json.error !== undefined ||
        !("result" in json)
      ) {
        throw new Error("solana_rpc_upstream_error");
      }
      return json.result;
    } catch (err) {
      // R2-L03: scrub any upstream RPC URL / API key from thrown errors
      if (err instanceof Error && err.message.startsWith("solana_rpc_")) throw err;
      throw new Error("solana_rpc_upstream_failed");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onClientAbort);
    }
  };

  if (!verifiedGenesisByUrl.has(rpcUrl)) {
    if (clientSignal?.aborted) throw new Error("solana_rpc_aborted");
    let pending = pendingGenesisByUrl.get(rpcUrl);
    if (!pending) {
      // Decouple shared genesis probe from any single client's AbortSignal so one disconnect never fails concurrent callers.
      pending = (async () => {
        const genesis = await callUpstream("getGenesisHash", [], undefined);
        if (genesis !== SOLANA_BRIDGE.solanaGenesisHash) {
          throw new Error("solana_rpc_genesis_mismatch");
        }
        verifiedGenesisByUrl.add(rpcUrl);
      })().finally(() => {
        pendingGenesisByUrl.delete(rpcUrl);
      });
      // Prevent unhandled rejection if every waiting caller aborts before the probe settles.
      pending.catch(() => {});
      pendingGenesisByUrl.set(rpcUrl, pending);
    }
    if (!clientSignal) {
      await pending;
    } else {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(new Error("solana_rpc_aborted"));
        if (clientSignal.aborted) {
          onAbort();
          return;
        }
        clientSignal.addEventListener("abort", onAbort, {once: true});
        pending!.then(
          () => {
            clientSignal.removeEventListener("abort", onAbort);
            resolve();
          },
          (err) => {
            clientSignal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    }
  }
  return callUpstream(method, params, clientSignal);
}

export type VerifiedSolanaIrisEntry = {
  status: "complete" | "pending" | "expired";
  eventNonce: string;
  mintRecipient: string;
  /** Net USDC payout after subtracting Circle CCTP `feeExecuted` (`CRV-FC-14`). */
  amountUsdc6: string;
  grossAmountUsdc6?: string;
  feeExecuted6?: string;
  finalityThresholdExecuted: number;
  expirationBlock: string;
  solanaDelivered?: boolean;
};

function padEvmAddress32(addr: Address): Buffer {
  const out = Buffer.alloc(32);
  Buffer.from(getAddress(addr).slice(2), "hex").copy(out, 12);
  return out;
}

/**
 * Authenticates a Circle Iris V2 BurnMessageV2 returned by `/api/solana/redeem/status`
 * (OPS-R1-H06, R2-H05):
/** Derives Circle CCTP V2 Solana `used_nonce` PDA `["used_nonce", nonceBytes32]` (CRV-SOL-08). */
export function deriveSolanaCctpUsedNoncePda(eventNonceHex: string): string {
  const clean = eventNonceHex.startsWith("0x") ? eventNonceHex.slice(2) : eventNonceHex;
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new Error("Invalid CCTP event nonce.");
  }
  const nonceBytes = Buffer.from(clean, "hex");
  const mtProgram = new PublicKey(SOLANA_BRIDGE.solanaMessageTransmitterV2);
  return PublicKey.findProgramAddressSync([Buffer.from("used_nonce"), nonceBytes], mtProgram)[0].toBase58();
}

/**
 * Parses and strictly verifies a Circle Iris V2 BurnMessageV2 entry for Ethereum -> Solana redemptions:
 * - Exact 376-byte BurnMessageV2 (no trailing hookData on Ethereum -> Solana USDC payouts).
 * - Non-zero nonce, zero destinationCaller, valid finality thresholds ({1000, 2000}, executed >= min).
 * - version=1, sourceDomain=0, destinationDomain=5, sender=ETH TokenMessengerV2,
 *   recipient=Solana TokenMessengerMinterV2, burnVersion=1, burnToken=ETH USDC,
 *   non-zero mintRecipient, amount > 0, maxFee < amount, feeExecuted <= maxFee,
 *   messageSender=expectedRedeemComposer.
 * - Attestation length in [130, 4096] and exact multiple of 65 bytes.
 * - CRV-SOL-08:
 *   1. If `deliveredOnSolana === true` (verified via on-chain `used_nonce` PDA), always reports
 *      `"complete"` so already-delivered Fast Transfers never flip to `"expired"` past `expirationBlock`.
 *   2. For undelivered unfinalized Fast Transfers (`finalityThresholdExecuted < 2000 && expirationBlock > 0`),
 *      fails CLOSED to `"pending"` when `currentSolanaSlot === undefined` instead of failing open to `"complete"`,
 *      and reports `"expired"` when `currentSolanaSlot >= expirationBlock` (OPS-R3-H04).
 */
export function parseAndVerifySolanaIrisMessage(
  rawItem: unknown,
  expectedRedeemComposer: Address,
  currentSolanaSlot?: bigint,
  deliveredOnSolana?: boolean,
): VerifiedSolanaIrisEntry | null {
  if (!rawItem || typeof rawItem !== "object") return null;
  const item = rawItem as Record<string, unknown>;
  const msgHex = typeof item.message === "string" && EVEN_HEX_RE.test(item.message) ? item.message : null;
  if (!msgHex) return null;
  const msg = Buffer.from(msgHex.slice(2), "hex");
  if (msg.length !== CCTP_EXACT_BURN_MSG_BYTES) return null;

  const version = msg.readUInt32BE(0);
  const sourceDomain = msg.readUInt32BE(4);
  const destinationDomain = msg.readUInt32BE(8);
  const minFinalityThreshold = msg.readUInt32BE(140);
  const finalityThresholdExecuted = msg.readUInt32BE(144);
  const burnVersion = msg.readUInt32BE(148);
  if (
    version !== 1 ||
    sourceDomain !== SOLANA_BRIDGE.ethereumCctpDomain ||
    destinationDomain !== SOLANA_BRIDGE.solanaCctpDomain ||
    burnVersion !== 1 ||
    (minFinalityThreshold !== SOLANA_BRIDGE.cctpFastFinality &&
      minFinalityThreshold !== SOLANA_BRIDGE.cctpStandardFinality)
  ) {
    return null;
  }

  const nonceBuf = msg.subarray(12, 44);
  const sender = msg.subarray(44, 76);
  const recipient = msg.subarray(76, 108);
  const destinationCaller = msg.subarray(108, 140);
  const burnToken = msg.subarray(152, 184);
  const mintRecipientBuf = msg.subarray(184, 216);
  const messageSender = msg.subarray(248, 280);
  const expectedRecipient = Buffer.from(new PublicKey(SOLANA_BRIDGE.solanaTokenMessengerMinterV2).toBytes());

  // Validate static BurnMessageV2 envelope BEFORE requiring attested nonce / finalityThresholdExecuted
  // so genuine `pending_confirmations` chunks are surfaced as `"pending"` rather than silently dropped.
  if (
    !destinationCaller.every((b) => b === 0) ||
    mintRecipientBuf.every((b) => b === 0) ||
    !sender.equals(padEvmAddress32(SOLANA_BRIDGE.ethereumTokenMessengerV2)) ||
    !recipient.equals(expectedRecipient) ||
    !burnToken.equals(padEvmAddress32(SOLANA_BRIDGE.ethereumUsdc)) ||
    !messageSender.equals(padEvmAddress32(expectedRedeemComposer))
  ) {
    return null;
  }

  const amountUsdc6 = BigInt(`0x${msg.subarray(216, 248).toString("hex")}`);
  const maxFee6 = BigInt(`0x${msg.subarray(280, 312).toString("hex")}`);
  const feeExecuted6 = BigInt(`0x${msg.subarray(312, 344).toString("hex")}`);
  const expirationBlock = BigInt(`0x${msg.subarray(344, 376).toString("hex")}`);
  if (amountUsdc6 <= 0n || maxFee6 >= amountUsdc6 || feeExecuted6 > maxFee6 || feeExecuted6 >= amountUsdc6) {
    return null;
  }
  const netAmountUsdc6 = amountUsdc6 - feeExecuted6;
  const feeFields =
    feeExecuted6 > 0n
      ? {grossAmountUsdc6: amountUsdc6.toString(), feeExecuted6: feeExecuted6.toString()}
      : {};

  const nonceZero = nonceBuf.every((b) => b === 0);
  const nonceHex = `0x${nonceBuf.toString("hex")}`;
  const mintRecipient = new PublicKey(mintRecipientBuf).toBase58();

  if (item.status !== "complete") {
    if (
      finalityThresholdExecuted !== 0 &&
      finalityThresholdExecuted !== SOLANA_BRIDGE.cctpFastFinality &&
      finalityThresholdExecuted !== SOLANA_BRIDGE.cctpStandardFinality
    ) {
      return null;
    }
    return {
      // CRV-SOL-08: verified on-chain Solana `used_nonce` delivery is terminal complete even if Iris is transiently re-attesting.
      status: deliveredOnSolana === true && !nonceZero ? "complete" : "pending",
      eventNonce: nonceHex,
      mintRecipient,
      amountUsdc6: netAmountUsdc6.toString(),
      ...feeFields,
      finalityThresholdExecuted,
      expirationBlock: expirationBlock.toString(),
      ...(deliveredOnSolana !== undefined ? {solanaDelivered: deliveredOnSolana} : {}),
    };
  }

  if (
    nonceZero ||
    (finalityThresholdExecuted !== SOLANA_BRIDGE.cctpFastFinality &&
      finalityThresholdExecuted !== SOLANA_BRIDGE.cctpStandardFinality) ||
    finalityThresholdExecuted < minFinalityThreshold
  ) {
    return null;
  }

  const attHex =
    typeof item.attestation === "string" && EVEN_HEX_RE.test(item.attestation)
      ? item.attestation
      : "";
  const attByteLen = attHex.length > 2 ? (attHex.length - 2) / 2 : 0;
  const hasFullAttestation =
    attByteLen >= CCTP_MIN_ATTESTATION_BYTES &&
    attByteLen <= CCTP_MAX_ATTESTATION_BYTES &&
    attByteLen % CCTP_ATTESTATION_SIG_BYTES === 0;

  // CRV-SOL-08:
  // 1. On-chain delivery (`used_nonce` PDA exists on Solana) is terminal "complete" forever.
  // 2. Unfinalized Fast Transfers (`finalityThresholdExecuted < 2000 && expirationBlock > 0`) MUST
  //    NOT fail open to "complete" when `currentSolanaSlot === undefined`; fail closed to "pending"
  //    when slot cannot be checked, and report "expired" when `currentSolanaSlot >= expirationBlock`.
  const isUnfinalizedFast =
    finalityThresholdExecuted < SOLANA_BRIDGE.cctpStandardFinality && expirationBlock > 0n;

  let status: "complete" | "pending" | "expired";
  if (deliveredOnSolana === true) {
    status = "complete";
  } else if (isUnfinalizedFast) {
    if (currentSolanaSlot === undefined) {
      status = "pending";
    } else if (currentSolanaSlot >= expirationBlock) {
      // CRV-WEB-17: Never report "expired" unless on-chain used_nonce check explicitly returned false; fail closed to "pending".
      status = deliveredOnSolana === false ? "expired" : "pending";
    } else if (item.status === "complete" && hasFullAttestation) {
      status = "complete";
    } else {
      status = "pending";
    }
  } else if (item.status === "complete" && hasFullAttestation) {
    status = "complete";
  } else {
    status = "pending";
  }

  return {
    status,
    eventNonce: nonceHex,
    mintRecipient,
    amountUsdc6: netAmountUsdc6.toString(),
    ...feeFields,
    finalityThresholdExecuted,
    expirationBlock: expirationBlock.toString(),
    ...(deliveredOnSolana !== undefined ? {solanaDelivered: deliveredOnSolana} : {}),
  };
}

/** Exact Anchor account discriminator `sha256("account:UsedNonce")[0..8]` for Circle CCTP V2 Solana `used_nonce` PDAs (verified live on mainnet). */
export const SOLANA_CCTP_USED_NONCE_DISCRIMINATOR = Uint8Array.from([
  0xd4, 0xde, 0x9d, 0xfc, 0x82, 0x47, 0xb3, 0xee,
]);

/**
 * Verifies a Solana `getAccountInfo` (`encoding: "base64"`) or `getMultipleAccounts` item for a
 * Circle CCTP V2 `used_nonce` PDA (CRV-SOL-08-DUST, CRV-FC2-07): requires Circle `MessageTransmitterV2`
 * ownership, exact 9-byte layout, matching Anchor `UsedNonce` discriminator, and `is_used === 1`.
 */
export function isValidSolanaUsedNonceAccount(info: unknown): boolean {
  if (!info || typeof info !== "object") return false;
  const raw = info as {value?: unknown; owner?: unknown; data?: unknown};
  const val = "value" in raw ? raw.value : raw;
  if (!val || typeof val !== "object") return false;
  const acct = val as {owner?: unknown; data?: unknown};
  if (acct.owner !== SOLANA_BRIDGE.solanaMessageTransmitterV2) return false;
  if (!Array.isArray(acct.data) || typeof acct.data[0] !== "string" || acct.data[1] !== "base64") {
    return false;
  }
  const buf = Buffer.from(acct.data[0], "base64");
  if (buf.length !== 9) return false;
  for (let i = 0; i < 8; i += 1) {
    if (buf[i] !== SOLANA_CCTP_USED_NONCE_DISCRIMINATOR[i]) return false;
  }
  return buf[8] === 1;
}

export function resetSolanaGenesisCacheForTests(): void {
  verifiedGenesisByUrl.clear();
  pendingGenesisByUrl.clear();
  resetBaseRedeemStatusRateLimits();
}
