import type {Address} from "viem";
import {BASE_BRIDGE, baseAddress} from "@/lib/baseBridge";
import {readBridgeBody} from "@/lib/bscBuy.server";
import {
  BaseIrisAmbiguousError,
  baseStatusClientKey,
  BRIDGE_RESPONSE_HEADERS,
  checkBaseRedeemStatusRateLimit,
  fetchBaseIrisStatus,
  loadBaseRedeemTrackingConfig,
  readBaseCctpNonceUsed,
  readBaseEthBlockNumber,
} from "@/lib/baseFeatures.server";
import {bridgeJson} from "@/lib/bscBuyQuote";
import {rpcProxyMethodNotAllowed, rpcProxyOriginAllowed} from "@/lib/rpcProxy.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const ZERO_HASH = /^0x0{64}$/;

/**
 * Circle Iris V2 attestation lookup for an Ethereum `BaseRedeemComposer` completion transaction (domain 0 -> Base domain 6).
 * Uses `loadBaseRedeemTrackingConfig()` (`WEB-E03` / W-D4(1)) so pausing new redemptions (`BASE_REDEEM_ENABLED=false`)
 * never bricks in-flight CCTP claims. Checks `expirationBlock` on Fast attestations, reads Base `MessageTransmitterV2.usedNonces`
 * when `BASE_RPC_URL` is configured, and returns HTTP `409` on multi-burn disambiguation (`WEB-E04`).
 */
export async function POST(request: Request) {
  if (!rpcProxyOriginAllowed(request)) {
    return Response.json(
      {ok: false, message: "Cross-origin requests are refused."},
      {status: 403, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
  const limit = checkBaseRedeemStatusRateLimit(baseStatusClientKey(request));
  if (!limit.allowed) {
    return Response.json(
      {ok: false, message: "Too many Base redemption status requests; slow down and retry."},
      {status: 429, headers: {...BRIDGE_RESPONSE_HEADERS, "retry-after": String(limit.retryAfterSec)}},
    );
  }
  let config: ReturnType<typeof loadBaseRedeemTrackingConfig>;
  try {
    config = loadBaseRedeemTrackingConfig();
  } catch {
    return Response.json({ok: false, message: "Base redemption status is unavailable."}, {status: 503, headers: BRIDGE_RESPONSE_HEADERS});
  }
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
  try {
    const iris = await fetchBaseIrisStatus(config.irisApiUrl, 0, txHash, undefined, {
      composer: config.redeem.composer,
      ...(owner ? {owner} : {}),
    });
    if (iris.status === "complete") {
      const expBlock = BigInt(iris.expirationBlock);
      if (
        iris.finalityThresholdExecuted < BASE_BRIDGE.cctpStandardFinality &&
        expBlock > 0n &&
        config.ethereumRpc
      ) {
        try {
          const currentEthBlock = await readBaseEthBlockNumber(config.ethereumRpc);
          if (currentEthBlock >= expBlock) {
            return new Response(
              bridgeJson({ok: true, iris: {status: "expired", expirationBlock: iris.expirationBlock}}),
              {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
            );
          }
        } catch {
          // If Ethereum RPC is temporarily unavailable, proceed without fabricating expiry.
        }
      }
      if (config.baseRpc) {
        try {
          const baseMinted = await readBaseCctpNonceUsed(config.baseRpc, iris.nonce);
          return new Response(
            bridgeJson({ok: true, iris: {...iris, baseMinted}}),
            {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
          );
        } catch {
          // If Base RPC is temporarily unavailable, still return the verified attestation without asserting baseMinted.
        }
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

export function GET(): Response { return rpcProxyMethodNotAllowed(); }
export function HEAD(): Response { return rpcProxyMethodNotAllowed(); }
export function OPTIONS(): Response { return rpcProxyMethodNotAllowed(); }
export function PUT(): Response { return rpcProxyMethodNotAllowed(); }
export function PATCH(): Response { return rpcProxyMethodNotAllowed(); }
export function DELETE(): Response { return rpcProxyMethodNotAllowed(); }
