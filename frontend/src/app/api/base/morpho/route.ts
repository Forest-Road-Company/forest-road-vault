import {BRIDGE_RESPONSE_HEADERS, baseRouteGuard, loadBaseMorphoConfig} from "@/lib/baseFeatures.server";
import {bridgeJson} from "@/lib/bscBuyQuote";
import {rpcProxyMethodNotAllowed} from "@/lib/rpcProxy.server";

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
  const refused = baseRouteGuard(request);
  if (refused) return refused;
  return new Response(
    bridgeJson({ok: true, market: c.market, launch: c.launch}),
    {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
  );
}

export function POST(): Response { return rpcProxyMethodNotAllowed(); }
export function OPTIONS(): Response { return rpcProxyMethodNotAllowed(); }
export function PUT(): Response { return rpcProxyMethodNotAllowed(); }
export function PATCH(): Response { return rpcProxyMethodNotAllowed(); }
export function DELETE(): Response { return rpcProxyMethodNotAllowed(); }
