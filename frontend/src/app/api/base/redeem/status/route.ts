import type {Address} from "viem";
import {BASE_BRIDGE, baseAddress} from "@/lib/baseBridge";
import {readBridgeBody} from "@/lib/bscBuy.server";
import {
  BaseIrisAmbiguousError,
  basePostMethodNotAllowed,
  baseRouteGuard,
  BRIDGE_RESPONSE_HEADERS,
  checkBridgeRouteRateLimit,
  fetchBaseIrisStatus,
  loadBaseRedeemTrackingConfig,
  readBaseBlockNumber,
  readBaseCctpNonceUsed,
} from "@/lib/baseFeatures.server";
import {bridgeJson} from "@/lib/bscBuyQuote";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const ZERO_HASH = /^0x0{64}$/;

/**
 * Circle Iris V2 attestation lookup for an Ethereum `BaseRedeemComposer` completion transaction (domain 0 -> Base domain 6).
 * Uses `loadBaseRedeemTrackingConfig()` (`WEB-E03` / W-D4(1)) so pausing new redemptions (`BASE_REDEEM_ENABLED=false`)
 * never bricks in-flight CCTP claims. Checks Base `MessageTransmitterV2.usedNonces` FIRST (so already-delivered Fast
 * Transfers never flip to `"expired"`), fails CLOSED to `"pending"` when Fast-Transfer expiry cannot be verified on
 * Base, and returns HTTP `409` on multi-burn disambiguation (`WEB-E04`).
 */
export async function POST(request: Request) {
  let config: ReturnType<typeof loadBaseRedeemTrackingConfig>;
  try {
    config = loadBaseRedeemTrackingConfig();
  } catch {
    return Response.json({ok: false, message: "Base redemption status is unavailable."}, {status: 503, headers: BRIDGE_RESPONSE_HEADERS});
  }
  const refused = baseRouteGuard(request);
  if (refused) return refused;
  const limited = checkBridgeRouteRateLimit(request, "base-redeem-status", 30);
  if (limited) return limited;
  let body: unknown;
  try {
    body = await readBridgeBody(request);
  } catch {
    return Response.json({ok: false, message: "Invalid Base redemption status request."}, {status: 400, headers: BRIDGE_RESPONSE_HEADERS});
  }
  const payload = body as {ethTxHash?: unknown; owner?: unknown};
  const txHash = payload?.ethTxHash;
  if (typeof txHash !== "string" || !TX_HASH.test(txHash) || ZERO_HASH.test(txHash)) {
    return Response.json({ok: false, message: "ethTxHash must be a non-zero 32-byte hex transaction hash."}, {status: 400, headers: BRIDGE_RESPONSE_HEADERS});
  }
  let owner: Address | undefined;
  if (payload?.owner !== undefined) {
    try {
      owner = baseAddress(payload.owner, "owner");
    } catch {
      return Response.json({ok: false, message: "owner must be a checksummed non-zero EVM address."}, {status: 400, headers: BRIDGE_RESPONSE_HEADERS});
    }
  }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(25_000)]);
  try {
    const iris = await fetchBaseIrisStatus(config.irisApiUrl, 0, txHash, undefined, {
      composer: config.redeem.composer,
      ...(owner ? {owner} : {}),
      signal,
    });
    if (iris.status === "complete") {
      // Check Base MessageTransmitterV2.usedNonces FIRST so already-delivered Fast Transfers
      // remain terminal "complete" (baseMinted: true) even after expirationBlock passes.
      let baseMinted: boolean | undefined;
      if (config.baseRpc) {
        try {
          baseMinted = await readBaseCctpNonceUsed(config.baseRpc, iris.nonce, signal);
        } catch {
          baseMinted = undefined;
        }
      }
      if (baseMinted === true) {
        return new Response(
          bridgeJson({ok: true, iris: {...iris, baseMinted: true}}),
          {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
        );
      }

      const expBlock = BigInt(iris.expirationBlock);
      if (iris.finalityThresholdExecuted < BASE_BRIDGE.cctpStandardFinality && expBlock > 0n) {
        // Circle CCTP V2 Fast Transfer `expirationBlock` is a DESTINATION-chain block number (Base for ETH -> Base).
        // CRV-WEB-17: Never mark an unverified Fast Transfer expired unless on-chain usedNonces explicitly returned false.
        if (!config.baseRpc || baseMinted !== false) {
          // Fail CLOSED to pending when unminted Fast Transfer expiry or nonce state cannot be verified on Base.
          return new Response(
            bridgeJson({ok: true, iris: {status: "pending"}}),
            {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
          );
        }
        try {
          const currentBaseBlock = await readBaseBlockNumber(config.baseRpc, signal);
          if (currentBaseBlock >= expBlock) {
            return new Response(
              bridgeJson({ok: true, iris: {status: "expired", expirationBlock: iris.expirationBlock}}),
              {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
            );
          }
        } catch {
          // Fail CLOSED to pending when Base RPC is temporarily unavailable on an unminted Fast Transfer.
          return new Response(
            bridgeJson({ok: true, iris: {status: "pending"}}),
            {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
          );
        }
      }

      if (baseMinted !== undefined) {
        return new Response(
          bridgeJson({ok: true, iris: {...iris, baseMinted}}),
          {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
        );
      }
    }
    return new Response(bridgeJson({ok: true, iris}), {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}});
  } catch (err) {
    if (err instanceof BaseIrisAmbiguousError) {
      return Response.json(
        {ok: false, message: "Multiple Base redemption burns were found in this transaction; specify owner to disambiguate."},
        {status: 409, headers: BRIDGE_RESPONSE_HEADERS},
      );
    }
    return Response.json({ok: false, message: "A fresh Base redemption status could not be read."}, {status: 503, headers: BRIDGE_RESPONSE_HEADERS});
  }
}

export function GET(): Response { return basePostMethodNotAllowed(); }
export function HEAD(): Response { return basePostMethodNotAllowed(); }
export function OPTIONS(): Response { return basePostMethodNotAllowed(); }
export function PUT(): Response { return basePostMethodNotAllowed(); }
export function PATCH(): Response { return basePostMethodNotAllowed(); }
export function DELETE(): Response { return basePostMethodNotAllowed(); }
