import {BRIDGE_RESPONSE_HEADERS, baseGetMethodNotAllowed, baseRouteGuard, loadBaseBuyConfig} from "@/lib/baseFeatures.server";
import {bridgeJson} from "@/lib/bscBuyQuote";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Configured Base buy, Curve StableSwap-NG, and optional primary-mint bindings (all strictly default OFF). */
export async function GET(request: Request) {
  let c: ReturnType<typeof loadBaseBuyConfig>;
  try {
    c = loadBaseBuyConfig();
  } catch {
    return Response.json(
      {ok: false, message: "Base purchases are not open on this site yet."},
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
  const curveEnabled = process.env.BASE_CURVE_ENABLED !== "false";
  return new Response(
    bridgeJson({ok: true, bindings: c.bindings, primaryMintEnabled: c.primaryMintEnabled, curveEnabled}),
    {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
  );
}

export function POST(): Response { return baseGetMethodNotAllowed(); }
export function OPTIONS(): Response { return baseGetMethodNotAllowed(); }
export function PUT(): Response { return baseGetMethodNotAllowed(); }
export function PATCH(): Response { return baseGetMethodNotAllowed(); }
export function DELETE(): Response { return baseGetMethodNotAllowed(); }
