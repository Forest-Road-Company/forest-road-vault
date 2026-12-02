import {
  BRIDGE_RESPONSE_HEADERS,
  baseGetMethodNotAllowed,
  baseRouteGuard,
  loadBaseRedeemConfig,
  optionalBaseCurveDescriptor,
} from "@/lib/baseFeatures.server";
import {bridgeJson} from "@/lib/bscBuyQuote";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Configured Base redemption composer deployment (strictly default OFF; Phase-1 decoupled from Curve pool). */
export async function GET(request: Request) {
  let c: ReturnType<typeof loadBaseRedeemConfig>;
  try {
    c = loadBaseRedeemConfig();
  } catch {
    return Response.json(
      {ok: false, message: "Base redemption is not open on this site yet."},
      {status: 503, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
  if (!c.baseRpc || !c.ethereumRpc) {
    return Response.json(
      {ok: false, message: "Base quote RPC providers are not configured."},
      {status: 503, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
  const refused = baseRouteGuard(request);
  if (refused) return refused;
  const curveDesc = optionalBaseCurveDescriptor();
  const curve = curveDesc
    ? {
        pool: curveDesc.pool,
        adapter: curveDesc.adapter,
        stableIndex: curveDesc.stableIndex,
        susdfrIndex: curveDesc.susdfrIndex,
      }
    : undefined;
  return new Response(
    bridgeJson({ok: true, bindings: c.bindings, redeem: c.redeem, ...(curve ? {curve} : {})}),
    {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
  );
}

export function POST(): Response { return baseGetMethodNotAllowed(); }
export function OPTIONS(): Response { return baseGetMethodNotAllowed(); }
export function PUT(): Response { return baseGetMethodNotAllowed(); }
export function PATCH(): Response { return baseGetMethodNotAllowed(); }
export function DELETE(): Response { return baseGetMethodNotAllowed(); }
