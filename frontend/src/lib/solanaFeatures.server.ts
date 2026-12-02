/**
 * Server-only fail-closed configuration loaders, runtime kill-switches (OPS-R1-M03, R2-L03),
 * SSRF-hardened Solana RPC URL validator (OPS-R1-L04), bounded upstream response reader,
 * Vercel-safe per-client rate limiter (R2-H04), strict CCTP V2 BurnMessage authenticator (R2-H05),
 * and strictly method + account/ATA-allowlisted Solana JSON-RPC proxy validator (R2-H04).
 */
import {PublicKey} from "@solana/web3.js";
import {getAddress, type Address} from "viem";
import {BRIDGE_RESPONSE_HEADERS, BridgeUnavailable} from "./bscBuy.server";
import {baseRouteGuard, baseStatusClientKey, parseIrisApiOrigin} from "./baseFeatures.server";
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
export const SOLANA_UPSTREAM_MAX_BYTES = 65_536;
const SOLANA_ACCOUNT_SLICE_MAX_BYTES = 4_096;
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
  "getTokenAccountBalance",
  "getSignatureStatuses",
]);

const verifiedGenesisByUrl = new Set<string>();
const rateLimitBuckets = new Map<string, {windowStartMs: number; count: number}>();

/** Dedicated 405 Method Not Allowed for GET-only `/api/solana/*` endpoints (OPS-R1-L03). */
export function solanaGetMethodNotAllowed(): Response {
  return Response.json(
    {ok: false, message: "Only GET is accepted."},
    {status: 405, headers: {...SOLANA_RESPONSE_HEADERS, Allow: "GET, HEAD"}},
  );
}

/**
 * Per-client fixed-window rate limiter using Vercel-safe `baseStatusClientKey` (R2-H04),
 * preventing spoofed leftmost `X-Forwarded-For` bypasses.
 */
export function checkSolanaClientRateLimit(
  request: Request,
  bucket: string,
  maxPerMinute = 60,
  nowMs = Date.now(),
  env: Env = process.env,
): Response | null {
  const clientIp = baseStatusClientKey(request, env as Record<string, string | undefined>);
  const clientKey = `${bucket}:${clientIp}`;
  const existing = rateLimitBuckets.get(clientKey);
  if (!existing || nowMs - existing.windowStartMs >= 60_000) {
    rateLimitBuckets.set(clientKey, {windowStartMs: nowMs, count: 1});
    if (rateLimitBuckets.size > 4_096) {
      const oldest = rateLimitBuckets.keys().next().value;
      if (oldest !== undefined) rateLimitBuckets.delete(oldest);
    }
    return null;
  }
  if (existing.count >= maxPerMinute) {
    return Response.json(
      {ok: false, message: "Too many Solana requests. Please retry shortly."},
      {status: 429, headers: {...SOLANA_RESPONSE_HEADERS, "retry-after": "60"}},
    );
  }
  existing.count += 1;
  return null;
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
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    host === "" || host === "localhost" || host.endsWith(".localhost") ||
    host === "metadata.google.internal" || host.endsWith(".internal") ||
    host.endsWith(".local") || host === "0.0.0.0"
  ) return true;
  if (host.includes(":")) {
    if (!/^[23][0-9a-f]{3}:/.test(host)) return true;
    if (/^2001:(0?db8|0{0,4})(:|$)/.test(host) || /^2002:/.test(host)) return true;
    return false;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split(".").map(Number);
    const [a, b, c] = parts;
    if (parts.some((n) => n > 255)) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b! >= 16 && b! <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && c === 0) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 100 && b! >= 64 && b! <= 127) return true;
    if (a! >= 224) return true;
  }
  return false;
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

/**
 * Loads Solana read proxy access strictly pairing build + server switches (R2-L03)
 * and scoping `allowedAccounts` and `allowedMints` solely to actively enabled surfaces.
 */
export function loadSolanaReadAccess(env: Env = process.env): {
  solanaRpc: string;
  allowedAccounts: Set<string>;
  allowedMints: Set<string>;
} {
  if (!solanaAnyBuildEnabled(env)) {
    throw new BridgeUnavailable("Solana reads are not enabled.");
  }
  const buyOpen = env.SOLANA_BUY_ENABLED === "true" && solanaBuyBuildEnabled(env);
  // W-D4(1): redeem tracking reads stay open whenever NEXT_PUBLIC_SOLANA_REDEEM=true.
  const redeemOpen = solanaRedeemBuildEnabled(env);
  const kaminoOpen = env.SOLANA_KAMINO_MARKET_ENABLED === "true" && solanaKaminoMarketBuildEnabled(env);
  const jupiterOpen = env.SOLANA_JUPITER_MARKET_ENABLED === "true" && solanaJupiterMarketBuildEnabled(env);

  if (!buyOpen && !redeemOpen && !kaminoOpen && !jupiterOpen) {
    throw new BridgeUnavailable("Solana reads are paused.");
  }

  const allowedAccounts = new Set<string>([SOLANA_BRIDGE.solanaUsdcMint]);
  const allowedMints = new Set<string>([SOLANA_BRIDGE.solanaUsdcMint]);

  if (buyOpen || redeemOpen) {
    try {
      const b = parseBindingsEnv(env);
      allowedAccounts.add(b.susdfrMint);
      allowedAccounts.add(b.oftStorePda);
      allowedAccounts.add(b.rateStatePda);
      allowedMints.add(b.susdfrMint);
      if (buyOpen) allowedAccounts.add(b.meteoraPool);
    } catch {
      // Bridge bindings optional when only lending markets are enabled
    }
  }
  if (kaminoOpen || jupiterOpen) {
    try {
      const rawMarkets = env.SOLANA_MARKETS_CONFIG_JSON?.trim();
      if (rawMarkets && rawMarkets.length <= 8_192) {
        const m = parseSolanaMarketsConfig(JSON.parse(rawMarkets));
        allowedAccounts.add(m.susdfrMint);
        allowedAccounts.add(m.rateStatePda);
        allowedMints.add(m.susdfrMint);
        if (kaminoOpen && m.kamino) {
          allowedAccounts.add(m.kamino.lendingMarket);
          allowedAccounts.add(m.kamino.susdfrReserve);
          allowedAccounts.add(m.kamino.usdcReserve);
          allowedAccounts.add(m.kamino.scopePriceFeed);
        }
        if (jupiterOpen && m.jupiter) {
          allowedAccounts.add(m.jupiter.vaultAddress);
          allowedAccounts.add(m.jupiter.vaultConfig);
          allowedAccounts.add(m.jupiter.oracleFeed);
        }
      }
    } catch {
      // Market config optional when only bridge surfaces are enabled
    }
  }

  return {
    solanaRpc: parseSolanaRpcUrl(env.SOLANA_RPC_URL, env),
    allowedAccounts,
    allowedMints,
  };
}

/** Requires BOTH build switch `NEXT_PUBLIC_SOLANA_BUY=true` AND runtime kill-switch `SOLANA_BUY_ENABLED=true` (OPS-R1-M03). */
export function loadSolanaBuyConfig(env: Env = process.env): {
  bindings: SolanaBridgeBindings;
  primaryMintEnabled: boolean;
} {
  if (env.SOLANA_BUY_ENABLED !== "true" || !solanaBuyBuildEnabled(env)) {
    throw new BridgeUnavailable("Solana purchases are not open on this site yet.");
  }
  return {
    bindings: parseBindingsEnv(env),
    primaryMintEnabled:
      env.SOLANA_PRIMARY_MINT_ENABLED === "true" && solanaPrimaryMintBuildEnabled(env),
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
  const raw = env.SOLANA_MARKETS_CONFIG_JSON?.trim();
  if (!raw || raw.length > 8_192) throw new BridgeUnavailable("Solana markets configuration is missing.");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new BridgeUnavailable("Solana markets JSON is invalid."); }
  const full = parseSolanaMarketsConfig(parsed);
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
): ValidatedSolanaRpcCall {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {id: null, error: {code: -32600, message: "Invalid JSON-RPC request."}};
  }
  const b = body as Record<string, unknown>;
  const id: SolanaRpcId =
    typeof b.id === "string" || (typeof b.id === "number" && Number.isFinite(b.id)) || b.id === null
      ? (b.id as SolanaRpcId)
      : null;
  if (b.jsonrpc !== "2.0" || typeof b.method !== "string") {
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
    return {
      id,
      method: b.method,
      params: [
        account,
        {
          encoding: "base64",
          commitment: "confirmed",
          dataSlice: {offset: 0, length: SOLANA_ACCOUNT_SLICE_MAX_BYTES},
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
  // getSignatureStatuses: strictly 1..4 Base58 signatures, searchTransactionHistory: false (OPS-R1-H05)
  const sigs = rawParams[0];
  if (
    !Array.isArray(sigs) ||
    sigs.length === 0 ||
    sigs.length > 4 ||
    sigs.some((s) => typeof s !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(s))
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
  const callUpstream = async (m: string, p: unknown[]) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SOLANA_RPC_TIMEOUT_MS);
    const onClientAbort = () => controller.abort();
    clientSignal?.addEventListener("abort", onClientAbort, {once: true});
    try {
      if (clientSignal?.aborted) throw new Error("solana_rpc_aborted");
      const res = await fetcher(rpcUrl, {
        method: "POST",
        headers: {"content-type": "application/json"},
        body: JSON.stringify({jsonrpc: "2.0", id: 1, method: m, params: p}),
        redirect: "error",
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`solana_rpc_http_${res.status}`);
      const text = await readBoundedText(res, SOLANA_UPSTREAM_MAX_BYTES);
      const json = JSON.parse(text) as {jsonrpc?: unknown; id?: unknown; result?: unknown; error?: unknown};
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
      clientSignal?.removeEventListener("abort", onClientAbort);
    }
  };

  if (!verifiedGenesisByUrl.has(rpcUrl)) {
    const genesis = await callUpstream("getGenesisHash", []);
    if (genesis !== SOLANA_BRIDGE.solanaGenesisHash) {
      throw new Error("solana_rpc_genesis_mismatch");
    }
    verifiedGenesisByUrl.add(rpcUrl);
  }
  return callUpstream(method, params);
}

export type VerifiedSolanaIrisEntry = {
  status: "complete" | "pending" | "expired";
  eventNonce: string;
  mintRecipient: string;
  amountUsdc6: string;
  finalityThresholdExecuted: number;
  expirationBlock: string;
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
      minFinalityThreshold !== SOLANA_BRIDGE.cctpStandardFinality) ||
    (finalityThresholdExecuted !== SOLANA_BRIDGE.cctpFastFinality &&
      finalityThresholdExecuted !== SOLANA_BRIDGE.cctpStandardFinality) ||
    finalityThresholdExecuted < minFinalityThreshold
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

  if (
    nonceBuf.every((b) => b === 0) ||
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

  const nonceHex = `0x${nonceBuf.toString("hex")}`;
  const mintRecipient = new PublicKey(mintRecipientBuf).toBase58();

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
      status = "expired";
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
    amountUsdc6: amountUsdc6.toString(),
    finalityThresholdExecuted,
    expirationBlock: expirationBlock.toString(),
  };
}

/**
 * Verifies a Solana `getAccountInfo` (`encoding: "base64"`) response for a Circle CCTP V2
 * `used_nonce` PDA (CRV-SOL-08-DUST): requires Circle `MessageTransmitterV2` program ownership
 * and non-empty account data (`>= 8` bytes) so 1-lamport SystemProgram dust on an unused PDA
 * cannot spoof `"complete"` status.
 */
export function isValidSolanaUsedNonceAccount(info: unknown): boolean {
  if (!info || typeof info !== "object") return false;
  const val = (info as {value?: unknown}).value;
  if (!val || typeof val !== "object") return false;
  const acct = val as {owner?: unknown; data?: unknown};
  if (acct.owner !== SOLANA_BRIDGE.solanaMessageTransmitterV2) return false;
  if (!Array.isArray(acct.data) || typeof acct.data[0] !== "string" || acct.data[1] !== "base64") {
    return false;
  }
  return Buffer.from(acct.data[0], "base64").length >= 8;
}

export function resetSolanaGenesisCacheForTests(): void {
  verifiedGenesisByUrl.clear();
  rateLimitBuckets.clear();
}
