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
 * `getMultipleAccounts` (`commitment: "finalized"`, `minContextSlot` pinned to pre-read finalized slot
 * per CRV-FC2-07, independent 5s timeout per CRV-WEB-26) so lagged RPC nodes cannot report delivered
 * transfers as expired and terminal `solanaDelivered` only reports once finalized on Solana.
 */
async function checkSolanaUsedNoncesBatch(
  safeUrl: string | null,
  eventNonces: readonly string[],
  minSlot: bigint | undefined,
  clientSignal: AbortSignal,
): Promise<Map<string, boolean>> {
  const deliveredMap = new Map<string, boolean>();
  if (!safeUrl || eventNonces.length === 0) return deliveredMap;
  const uniqueNonces = [...new Set(eventNonces.filter((n) => !ZERO_HASH_RE.test(n)))];
  if (uniqueNonces.length === 0) return deliveredMap;
  const signal = AbortSignal.any([clientSignal, AbortSignal.timeout(OPTIONAL_SOLANA_RPC_TIMEOUT_MS)]);
  const rpcOpts: Record<string, unknown> = {encoding: "base64", commitment: "finalized"};
  if (minSlot !== undefined && minSlot <= BigInt(Number.MAX_SAFE_INTEGER)) {
    rpcOpts.minContextSlot = Number(minSlot);
  }
  try {
    for (let i = 0; i < uniqueNonces.length; i += MULTI_ACCOUNT_BATCH_SIZE) {
      const slice = uniqueNonces.slice(i, i + MULTI_ACCOUNT_BATCH_SIZE);
      const pdas = slice.map((n) => deriveSolanaCctpUsedNoncePda(n));
      const res = await forwardSolanaReadRpc(
        safeUrl,
        "getMultipleAccounts",
        [pdas, rpcOpts],
        undefined,
        signal,
      );
      const ctxSlot =
        res && typeof res === "object"
          ? (res as {context?: {slot?: unknown}}).context?.slot
          : undefined;
      // CRV-FC3-06 / CRV-FC4-06 / CRV-FC5-09: Unconditionally require a strictly positive integer
      // `context.slot` (rejecting 0 as well as missing/negative) and reject any response lagging `minSlot`.
      if (
        typeof ctxSlot !== "number" ||
        !Number.isSafeInteger(ctxSlot) ||
        ctxSlot <= 0 ||
        (minSlot !== undefined && BigInt(ctxSlot) < minSlot)
      ) {
        return new Map();
      }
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
        // CRV-FC-11 / CRV-FC2-07: Leave malformed or discriminator-mismatched non-null RPC account
        // objects unset (undefined) so unfinalized Fast Transfers fail CLOSED to "pending".
      }
    }
  } catch {
    return new Map();
  }
  return deliveredMap;
}

const EXACT_BURN_MSG_HEX_RE = /^0x[0-9a-f]{752}$/;

/**
 * CRV-FC2-07: Returns true ONLY when an Iris row rejected by `parseAndVerifySolanaIrisMessage` is
 * positively decoded as an exact 376-byte BurnMessageV2 belonging to a provably foreign destination
 * domain or Ethereum composer. Every other rejected row (missing, `"0x"`, truncated, oversized,
 * zero-nonce, malformed attestation, etc. — regardless of `rec.status === "complete"`) fails CLOSED
 * into `pendingUnindexed = true` so multi-chunk payouts never prematurely report terminal `"complete"`.
 */
function isProvablyForeignSolanaIrisRow(item: unknown, expectedEthereumComposer: string): boolean {
  if (!item || typeof item !== "object") return false;
  const rec = item as Record<string, unknown>;
  const msgStr = typeof rec.message === "string" ? rec.message.trim().toLowerCase() : "";
  if (!EXACT_BURN_MSG_HEX_RE.test(msgStr)) return false;
  const u32At = (byteOffset: number): number =>
    Number.parseInt(msgStr.slice(2 + byteOffset * 2, 2 + byteOffset * 2 + 8), 16);
  const wordAt = (byteOffset: number): string =>
    `0x${msgStr.slice(2 + byteOffset * 2, 2 + byteOffset * 2 + 64)}`;
  const version = u32At(0);
  const sourceDomain = u32At(4);
  const destDomain = u32At(8);
  const nonce = wordAt(12);
  const burnVersion = u32At(148);
  const messageSender = wordAt(248);
  if (version !== 1 || burnVersion !== 1 || sourceDomain !== SOLANA_BRIDGE.ethereumCctpDomain) {
    return false;
  }
  if (ZERO_HASH_RE.test(nonce)) return false;
  const expectedComposerWord = `0x${"0".repeat(24)}${expectedEthereumComposer.toLowerCase().replace(/^0x/, "")}`;
  return destDomain !== SOLANA_BRIDGE.solanaCctpDomain || messageSender !== expectedComposerWord;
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
      } else if (!isProvablyForeignSolanaIrisRow(item, cfg.bindings.ethereumRedeemComposer)) {
        // CRV-FC2-07: Fail closed for EVERY unverified Iris row (regardless of `rec.status`) unless
        // positively decoded as an exact 376-byte BurnMessageV2 for a foreign domain or composer.
        pendingUnindexed = true;
      }
    }

    // Second pass: batch-check Solana `used_nonce` PDAs with an independent 5s timeout (CRV-WEB-26)
    // and `minContextSlot` pinned to `currentSolanaSlot` (CRV-FC2-07).
    const noncesToCheck = prelimPairs.map((p) => p.entry.eventNonce);
    const deliveredMap = await checkSolanaUsedNoncesBatch(
      safeSolanaRpcUrl,
      noncesToCheck,
      currentSolanaSlot,
      request.signal,
    );

    const rawVerified: VerifiedSolanaIrisEntry[] = [];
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
          rawVerified.push(finalized);
          continue;
        }
      }
      rawVerified.push(pair.entry);
    }

    // CRV-FC3-06: Deduplicate Circle Iris rows sharing the same non-zero `eventNonce` (e.g. an
    // expired Fast Transfer row alongside a complete/pending Standard re-attestation for the same
    // burn nonce), preferring complete > pending > expired and delivered/Standard over Fast.
    const irisPriority = (entry: VerifiedSolanaIrisEntry): number => {
      const statusRank = entry.status === "complete" ? 300 : entry.status === "pending" ? 200 : 100;
      const deliveredBonus = entry.solanaDelivered === true ? 50 : 0;
      const standardBonus = entry.finalityThresholdExecuted >= SOLANA_BRIDGE.cctpStandardFinality ? 10 : 0;
      return statusRank + deliveredBonus + standardBonus;
    };
    const verified: VerifiedSolanaIrisEntry[] = [];
    const seenNonceIdx = new Map<string, number>();
    for (const entry of rawVerified) {
      if (ZERO_HASH_RE.test(entry.eventNonce)) {
        verified.push(entry);
        continue;
      }
      const nKey = entry.eventNonce.toLowerCase();
      const prevIdx = seenNonceIdx.get(nKey);
      if (prevIdx === undefined) {
        seenNonceIdx.set(nKey, verified.length);
        verified.push(entry);
      } else if (irisPriority(entry) > irisPriority(verified[prevIdx]!)) {
        verified[prevIdx] = entry;
      }
    }

    const rpcVerified =
      currentSolanaSlot !== undefined &&
      noncesToCheck.every((n) => ZERO_HASH_RE.test(n) || deliveredMap.has(n));
    // R2-H05 / CRV-FC4-06 / CRV-FC5-09: never report terminal "complete" OR "expired" while
    // `truncated`, `pendingUnindexed`, or ANY parsed `"pending"` row exists (e.g. a zero-nonce
    // `pending_confirmations` re-attestation alongside an older expired Fast row).
    const overall =
      truncated || pendingUnindexed || verified.some((m) => m.status === "pending")
        ? "pending"
        : verified.length > 0 && verified.every((m) => m.status === "complete")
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
