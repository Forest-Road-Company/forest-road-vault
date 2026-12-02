import {SOLANA_BRIDGE} from "@/lib/solanaBridge";
import {
  SOLANA_RESPONSE_HEADERS,
  SOLANA_UPSTREAM_MAX_BYTES,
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

const ETH_TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const ZERO_HASH_RE = /^0x0{64}$/;
const MAX_VERIFIED_MESSAGES = 8;

function resolveOptionalSolanaRpcUrl(): string | null {
  const rawUrl = process.env.SOLANA_RPC_URL?.trim();
  if (!rawUrl) return null;
  try {
    return parseSolanaRpcUrl(rawUrl);
  } catch {
    return null;
  }
}

/**
 * Reads the current confirmed Solana slot via the genesis-pinned `SOLANA_RPC_URL` helper so
 * Fast Transfer `expirationBlock` (Solana destination slot per Circle CCTP V2, OPS-R3-H04)
 * is evaluated accurately. Returns `undefined` when Solana RPC is unset or offline (which now
 * fails CLOSED to `"pending"` for unfinalized Fast Transfers per CRV-SOL-08).
 */
async function readOptionalSolanaSlot(
  safeUrl: string | null,
  signal: AbortSignal,
): Promise<bigint | undefined> {
  if (!safeUrl) return undefined;
  try {
    const slot = await forwardSolanaReadRpc(
      safeUrl,
      "getSlot",
      [{commitment: "confirmed"}],
      undefined,
      signal,
    );
    if (typeof slot === "number" && Number.isSafeInteger(slot) && slot > 0) {
      return BigInt(slot);
    }
  } catch {
    // Returns undefined so unfinalized Fast Transfers fail closed to "pending" (CRV-SOL-08).
  }
  return undefined;
}

/**
 * Checks whether Circle's Solana `used_nonce` PDA exists on-chain for an event nonce so
 * already-delivered Fast Transfers stay `"complete"` even after `expirationBlock` passes (CRV-SOL-08).
 */
async function checkSolanaUsedNonceDelivered(
  safeUrl: string | null,
  eventNonceHex: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (!safeUrl) return false;
  try {
    const pda = deriveSolanaCctpUsedNoncePda(eventNonceHex);
    const info = await forwardSolanaReadRpc(
      safeUrl,
      "getAccountInfo",
      [pda, {encoding: "base64", commitment: "confirmed"}],
      undefined,
      signal,
    );
    // CRV-SOL-08-DUST: Require Circle MessageTransmitterV2 ownership and >= 8B data so
    // 1-lamport SystemProgram dust on an unused PDA cannot falsely report "complete".
    return isValidSolanaUsedNonceAccount(info);
  } catch {
    return false;
  }
}

/**
 * Authenticated, bounded, rate-limited Circle Iris V2 attestation status proxy for Ethereum -> Solana
 * CCTP V2 redemption payouts (OPS-R1-H06, R2-H05, W-D4(1) tracking stays open when new redemptions pause).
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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  const onClientAbort = () => controller.abort();
  request.signal.addEventListener("abort", onClientAbort, {once: true});
  const safeSolanaRpcUrl = resolveOptionalSolanaRpcUrl();
  try {
    const [res, currentSolanaSlot] = await Promise.all([
      fetch(
        `${cfg.irisApiUrl}/v2/messages/${SOLANA_BRIDGE.ethereumCctpDomain}?transactionHash=${encodeURIComponent(ethTxHash)}`,
        {
          headers: {accept: "application/json"},
          redirect: "error",
          cache: "no-store",
          signal: controller.signal,
        },
      ),
      readOptionalSolanaSlot(safeSolanaRpcUrl, controller.signal),
    ]);
    if (res.status === 404) {
      return Response.json(
        {ok: true, status: "pending", truncated: false, messages: []},
        {headers: SOLANA_RESPONSE_HEADERS},
      );
    }
    if (!res.ok) {
      return Response.json(
        {ok: false, message: "Circle Iris attestation status unavailable."},
        {status: 502, headers: SOLANA_RESPONSE_HEADERS},
      );
    }
    const text = await readBoundedText(res, SOLANA_UPSTREAM_MAX_BYTES);
    const body = JSON.parse(text) as {messages?: unknown};
    const rawAll = Array.isArray(body.messages) ? body.messages : [];
    const truncated = rawAll.length > MAX_VERIFIED_MESSAGES;
    const rawList = rawAll.slice(0, MAX_VERIFIED_MESSAGES);
    const verified: VerifiedSolanaIrisEntry[] = [];
    for (const item of rawList) {
      const prelim = parseAndVerifySolanaIrisMessage(
        item,
        cfg.bindings.ethereumRedeemComposer,
        currentSolanaSlot,
      );
      if (!prelim) continue;
      // CRV-SOL-08: For unfinalized Fast Transfers, verify on-chain Solana `used_nonce` PDA so
      // already-delivered payouts stay "complete" permanently even past `expirationBlock`.
      if (
        prelim.finalityThresholdExecuted < SOLANA_BRIDGE.cctpStandardFinality &&
        prelim.status !== "complete" &&
        safeSolanaRpcUrl
      ) {
        const delivered = await checkSolanaUsedNonceDelivered(
          safeSolanaRpcUrl,
          prelim.eventNonce,
          controller.signal,
        );
        if (delivered) {
          const confirmed = parseAndVerifySolanaIrisMessage(
            item,
            cfg.bindings.ethereumRedeemComposer,
            currentSolanaSlot,
            true,
          );
          if (confirmed) {
            verified.push(confirmed);
            continue;
          }
        }
      }
      verified.push(prelim);
    }
    // R2-H05: require ALL verified burn chunks complete (and not truncated) before reporting "complete".
    const overall =
      verified.length > 0 && !truncated && verified.every((m) => m.status === "complete")
        ? "complete"
        : verified.some((m) => m.status === "expired")
          ? "expired"
          : "pending";
    return Response.json(
      {ok: true, status: overall, truncated, messages: verified},
      {headers: SOLANA_RESPONSE_HEADERS},
    );
  } catch {
    return Response.json(
      {ok: false, message: "Circle Iris attestation status unavailable."},
      {status: 502, headers: SOLANA_RESPONSE_HEADERS},
    );
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener("abort", onClientAbort);
  }
}

export function POST(): Response { return solanaGetMethodNotAllowed(); }
export function OPTIONS(): Response { return solanaGetMethodNotAllowed(); }
export function PUT(): Response { return solanaGetMethodNotAllowed(); }
export function PATCH(): Response { return solanaGetMethodNotAllowed(); }
export function DELETE(): Response { return solanaGetMethodNotAllowed(); }
