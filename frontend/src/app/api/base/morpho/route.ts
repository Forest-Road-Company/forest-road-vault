import {BRIDGE_RESPONSE_HEADERS, baseGetMethodNotAllowed, baseRouteGuard, loadBaseMorphoConfig} from "@/lib/baseFeatures.server";
import {bridgeJson} from "@/lib/bscBuyQuote";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Configured Base Morpho Blue sUSDfr/USDC (6-dec) market identity and operational entry switches (all strictly default OFF). */
export async function GET(request: Request) {
  let c: ReturnType<typeof loadBaseMorphoConfig>;
  try {
    c = loadBaseMorphoConfig();
  } catch {
    return Response.json(
      {ok: false, message: "The Base Morpho market is not open on this site yet."},
      {status: 503, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
  if (!c.baseRpc) {
    return Response.json(
      {ok: false, message: "Base RPC provider is not configured."},
      {status: 503, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
  const refused = baseRouteGuard(request);
  if (refused) return refused;
  return new Response(
    bridgeJson({ok: true, market: c.market, launch: c.launch}),
    {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
  );
}

export function POST(): Response { return baseGetMethodNotAllowed(); }
export function OPTIONS(): Response { return baseGetMethodNotAllowed(); }
export function PUT(): Response { return baseGetMethodNotAllowed(); }
export function PATCH(): Response { return baseGetMethodNotAllowed(); }
export function DELETE(): Response { return baseGetMethodNotAllowed(); }
