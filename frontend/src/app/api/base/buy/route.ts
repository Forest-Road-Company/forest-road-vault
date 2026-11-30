import {BRIDGE_RESPONSE_HEADERS, baseRouteGuard, loadBaseBuyConfig} from "@/lib/baseFeatures.server";
import {bridgeJson} from "@/lib/bscBuyQuote";
import {rpcProxyMethodNotAllowed} from "@/lib/rpcProxy.server";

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
  const refused = baseRouteGuard(request);
  if (refused) return refused;
  return new Response(
    bridgeJson({ok: true, bindings: c.bindings, primaryMintEnabled: c.primaryMintEnabled}),
    {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
  );
}

export function POST(): Response { return rpcProxyMethodNotAllowed(); }
export function OPTIONS(): Response { return rpcProxyMethodNotAllowed(); }
export function PUT(): Response { return rpcProxyMethodNotAllowed(); }
export function PATCH(): Response { return rpcProxyMethodNotAllowed(); }
export function DELETE(): Response { return rpcProxyMethodNotAllowed(); }
