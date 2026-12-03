import {SOLANA_BRIDGE} from "@/lib/solanaBridge";
import {
  SOLANA_IRIS_MAX_BYTES,
  SOLANA_RESPONSE_HEADERS,
  checkSolanaClientRateLimit,
  deriveSolanaCctpUsedNoncePda,
  forwardSolanaReadRpc,
  isValidSolanaUsedNonceAccount,
  loadSolanaRedeemTrackingConfig,
  parseAndVerifySolanaIrisMessage,
  parseSolanaRpcUrl,
  readBoundedText,
  solanaGetMethodNotAllowed,
  solanaRouteGuard,
  type VerifiedSolanaIrisEntry,
} from "@/lib/solanaFeatures.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const ETH_TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const ZERO_HASH_RE = /^0x0{64}$/;
const MAX_VERIFIED_MESSAGES = 128;
const MULTI_ACCOUNT_BATCH_SIZE = 100;

function resolveOptionalSolanaRpcUrl(): string | null {
  const rawUrl = process.env.SOLANA_RPC_URL?.trim();
  if (!rawUrl) return null;
  try {
    return parseSolanaRpcUrl(rawUrl);
  } catch {
    return null;
  }
}

const OPTIONAL_SOLANA_RPC_TIMEOUT_MS = 5_000;

async function readOptionalSolanaSlot(
  safeUrl: string | null,
  clientSignal: AbortSignal,
): Promise<bigint | undefined> {
  if (!safeUrl) return undefined;
  const signal = AbortSignal.any([clientSignal, AbortSignal.timeout(OPTIONAL_SOLANA_RPC_TIMEOUT_MS)]);
  try {
    const slot = await forwardSolanaReadRpc(
      safeUrl,
      "getSlot",
      [{commitment: "finalized"}],
      undefined,
      signal,
    );
    if (typeof slot === "number" && Number.isSafeInteger(slot) && slot > 0) {
      return BigInt(slot);
    }
  } catch {
    // Returns undefined so unfinalized Fast Transfers fail closed to "pending" (CRV-SOL-08 / CRV-WEB-26).
  }
  return undefined;
}

/**
 * Batch-checks Circle's Solana `used_nonce` PDAs across all non-zero event nonces via
 * `getMultipleAccounts` (`commitment: "finalized"`, independent 5s timeout per CRV-WEB-26)
 * so already-delivered transfers only report terminal `solanaDelivered` once finalized on Solana.
 */
async function checkSolanaUsedNoncesBatch(
  safeUrl: string | null,
  eventNonces: readonly string[],
  clientSignal: AbortSignal,
): Promise<Map<string, boolean>> {
  const deliveredMap = new Map<string, boolean>();
  if (!safeUrl || eventNonces.length === 0) return deliveredMap;
  const uniqueNonces = [...new Set(eventNonces.filter((n) => !ZERO_HASH_RE.test(n)))];
  if (uniqueNonces.length === 0) return deliveredMap;
  const signal = AbortSignal.any([clientSignal, AbortSignal.timeout(OPTIONAL_SOLANA_RPC_TIMEOUT_MS)]);
  try {
    for (let i = 0; i < uniqueNonces.length; i += MULTI_ACCOUNT_BATCH_SIZE) {
      const slice = uniqueNonces.slice(i, i + MULTI_ACCOUNT_BATCH_SIZE);
      const pdas = slice.map((n) => deriveSolanaCctpUsedNoncePda(n));
      const res = await forwardSolanaReadRpc(
        safeUrl,
        "getMultipleAccounts",
        [pdas, {encoding: "base64", commitment: "finalized"}],
        undefined,
        signal,
      );
      const values = res && typeof res === "object" && Array.isArray((res as {value?: unknown}).value)
        ? (res as {value: unknown[]}).value
        : null;
      if (!values || values.length !== slice.length) {
        return new Map();
      }
      for (let j = 0; j < slice.length; j += 1) {
        const acct = values[j];
        if (acct === null) {
          // Explicit null means the finalized used_nonce PDA does not exist (confirmed undelivered).
          deliveredMap.set(slice[j]!, false);
        } else if (isValidSolanaUsedNonceAccount(acct)) {
          deliveredMap.set(slice[j]!, true);
        }
        // CRV-FC-11: Leave malformed non-null RPC account objects unset (undefined) so unfinalized
        // Fast Transfers fail CLOSED to "pending" instead of falsely reporting "expired".
      }
    }
  } catch {
    return new Map();
  }
  return deliveredMap;
}

/**
 * Authenticated, bounded, rate-limited Circle Iris V2 attestation & Solana delivery status proxy
 * for Ethereum -> Solana CCTP V2 redemption payouts (OPS-R1-H06, R2-H05, CRV-SOL-08, W-D4(1)).
 */
export async function GET(request: Request) {
  let cfg: ReturnType<typeof loadSolanaRedeemTrackingConfig>;
  try {
    cfg = loadSolanaRedeemTrackingConfig();
  } catch {
    return Response.json(
      {ok: false, message: "Solana redemption status is not open on this site yet."},
      {status: 503, headers: SOLANA_RESPONSE_HEADERS},
    );
  }
  const refused = solanaRouteGuard(request);
  if (refused) return refused;
  const limited = checkSolanaClientRateLimit(request, "solana-redeem-status", 30);
  if (limited) return limited;

  const url = new URL(request.url);
  const ethTxHash = url.searchParams.get("txHash")?.trim() ?? "";
  if (!ETH_TX_HASH_RE.test(ethTxHash) || ZERO_HASH_RE.test(ethTxHash)) {
    return Response.json(
      {ok: false, message: "Valid non-zero Ethereum transaction hash is required."},
      {status: 400, headers: SOLANA_RESPONSE_HEADERS},
    );
  }

  const irisController = new AbortController();
  const irisTimer = setTimeout(() => irisController.abort(), 15_000);
  const onClientAbort = () => irisController.abort();
  request.signal.addEventListener("abort", onClientAbort, {once: true});
  const safeSolanaRpcUrl = resolveOptionalSolanaRpcUrl();
  try {
    const [res, currentSolanaSlot] = await Promise.all([
      fetch(
        `${cfg.irisApiUrl}/v2/messages/${SOLANA_BRIDGE.ethereumCctpDomain}?transactionHash=${encodeURIComponent(ethTxHash.toLowerCase())}`,
        {
          headers: {accept: "application/json"},
          redirect: "error",
          cache: "no-store",
          signal: irisController.signal,
        },
      ),
      readOptionalSolanaSlot(safeSolanaRpcUrl, request.signal),
    ]);
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return Response.json(
        {ok: true, status: "pending", truncated: false, rpcVerified: currentSolanaSlot !== undefined, messages: []},
        {headers: SOLANA_RESPONSE_HEADERS},
      );
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return Response.json(
        {ok: false, message: "Circle Iris attestation status unavailable."},
        {status: 502, headers: SOLANA_RESPONSE_HEADERS},
      );
    }
    const text = await readBoundedText(res, SOLANA_IRIS_MAX_BYTES);
    const body = JSON.parse(text) as {messages?: unknown} | null;
    if (!body || typeof body !== "object" || !Array.isArray(body.messages)) {
      return Response.json(
        {ok: false, message: "Circle Iris returned an invalid attestation payload."},
        {status: 502, headers: SOLANA_RESPONSE_HEADERS},
      );
    }
    const rawAll = body.messages;
    const truncated = rawAll.length > MAX_VERIFIED_MESSAGES;
    const rawList = rawAll.slice(0, MAX_VERIFIED_MESSAGES);

    // First pass: validate static BurnMessageV2 envelope (including pending_confirmations chunks).
    // Track any unindexed pending item whose `message` bytes are not yet populated by Circle Iris
    // so multi-chunk settlements never falsely report terminal `"complete"` and stop UI polling.
    const prelimPairs: {raw: unknown; entry: VerifiedSolanaIrisEntry}[] = [];
    let pendingUnindexed = false;
    for (const item of rawList) {
      const prelim = parseAndVerifySolanaIrisMessage(
        item,
        cfg.bindings.ethereumRedeemComposer,
        currentSolanaSlot,
      );
      if (prelim) {
        prelimPairs.push({raw: item, entry: prelim});
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const msgStr = typeof rec.message === "string" ? rec.message.trim().toLowerCase() : "";
        // CRV-FC-11: Treat missing, empty, placeholder "0x", or unparseable/truncated message payloads
        // on non-complete Iris rows as pendingUnindexed so partial multi-chunk settlements stay pending.
        const msgUnindexed =
          rec.message === null ||
          rec.message === undefined ||
          msgStr === "" ||
          msgStr === "0x" ||
          !/^0x([0-9a-f]{2}){188,}$/.test(msgStr);
        if (rec.status !== "complete" && msgUnindexed) pendingUnindexed = true;
      }
    }

    // Second pass: batch-check Solana `used_nonce` PDAs with an independent 5s timeout (CRV-WEB-26)
    // so a stalled optional Solana RPC cannot abort a completed Circle Iris lookup into HTTP 502.
    const noncesToCheck = prelimPairs.map((p) => p.entry.eventNonce);
    const deliveredMap = await checkSolanaUsedNoncesBatch(safeSolanaRpcUrl, noncesToCheck, request.signal);

    const verified: VerifiedSolanaIrisEntry[] = [];
    for (const pair of prelimPairs) {
      const delivered = deliveredMap.has(pair.entry.eventNonce)
        ? deliveredMap.get(pair.entry.eventNonce)
        : undefined;
      if (delivered !== undefined) {
        const finalized = parseAndVerifySolanaIrisMessage(
          pair.raw,
          cfg.bindings.ethereumRedeemComposer,
          currentSolanaSlot,
          delivered,
        );
        if (finalized) {
          verified.push(finalized);
          continue;
        }
      }
      verified.push(pair.entry);
    }

    const rpcVerified =
      currentSolanaSlot !== undefined &&
      noncesToCheck.every((n) => ZERO_HASH_RE.test(n) || deliveredMap.has(n));
    // R2-H05: require ALL verified burn chunks complete (and neither truncated nor pending unindexed) before reporting "complete".
    const overall =
      verified.length > 0 && !truncated && !pendingUnindexed && verified.every((m) => m.status === "complete")
        ? "complete"
        : verified.some((m) => m.status === "expired")
          ? "expired"
          : "pending";
    return Response.json(
      {ok: true, status: overall, truncated, pendingUnindexed, rpcVerified, messages: verified},
      {headers: SOLANA_RESPONSE_HEADERS},
    );
  } catch {
    return Response.json(
      {ok: false, message: "Circle Iris attestation status unavailable."},
      {status: 502, headers: SOLANA_RESPONSE_HEADERS},
    );
  } finally {
    clearTimeout(irisTimer);
    irisController.abort();
    request.signal.removeEventListener("abort", onClientAbort);
  }
}

export function POST(): Response { return solanaGetMethodNotAllowed(); }
export function OPTIONS(): Response { return solanaGetMethodNotAllowed(); }
export function PUT(): Response { return solanaGetMethodNotAllowed(); }
export function PATCH(): Response { return solanaGetMethodNotAllowed(); }
export function DELETE(): Response { return solanaGetMethodNotAllowed(); }
