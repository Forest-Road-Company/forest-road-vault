import {bridgeJson} from "@/lib/bscBuyQuote";
import {
  SOLANA_RESPONSE_HEADERS,
  loadSolanaMarketsConfig,
  solanaGetMethodNotAllowed,
  solanaRouteGuard,
} from "@/lib/solanaFeatures.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  let cfg: ReturnType<typeof loadSolanaMarketsConfig>;
  try {
    cfg = loadSolanaMarketsConfig();
  } catch {
    return Response.json(
      {ok: false, message: "Solana lending markets are not open on this site yet."},
      {status: 503, headers: SOLANA_RESPONSE_HEADERS},
    );
  }
  const refused = solanaRouteGuard(request);
  if (refused) return refused;
  return new Response(
    bridgeJson({
      ok: true,
      markets: cfg.markets,
      kaminoEnabled: cfg.kaminoEnabled,
      jupiterEnabled: cfg.jupiterEnabled,
    }),
    {headers: {...SOLANA_RESPONSE_HEADERS, "content-type": "application/json"}},
  );
}

export function POST(): Response { return solanaGetMethodNotAllowed(); }
export function OPTIONS(): Response { return solanaGetMethodNotAllowed(); }
export function PUT(): Response { return solanaGetMethodNotAllowed(); }
export function PATCH(): Response { return solanaGetMethodNotAllowed(); }
export function DELETE(): Response { return solanaGetMethodNotAllowed(); }
