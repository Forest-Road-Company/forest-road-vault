import {bridgeJson} from "@/lib/bscBuyQuote";
import {
  SOLANA_RESPONSE_HEADERS,
  loadSolanaBuyConfig,
  solanaGetMethodNotAllowed,
  solanaRouteGuard,
} from "@/lib/solanaFeatures.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  let cfg: ReturnType<typeof loadSolanaBuyConfig>;
  try {
    cfg = loadSolanaBuyConfig();
  } catch {
    return Response.json(
      {ok: false, message: "Solana purchases are not open on this site yet."},
      {status: 503, headers: SOLANA_RESPONSE_HEADERS},
    );
  }
  const refused = solanaRouteGuard(request);
  if (refused) return refused;
  return new Response(
    bridgeJson({
      ok: true,
      bindings: cfg.bindings,
      secondaryBuyEnabled: cfg.secondaryBuyEnabled,
      primaryMintEnabled: cfg.primaryMintEnabled,
    }),
    {headers: {...SOLANA_RESPONSE_HEADERS, "content-type": "application/json"}},
  );
}

export function POST(): Response { return solanaGetMethodNotAllowed(); }
export function OPTIONS(): Response { return solanaGetMethodNotAllowed(); }
export function PUT(): Response { return solanaGetMethodNotAllowed(); }
export function PATCH(): Response { return solanaGetMethodNotAllowed(); }
export function DELETE(): Response { return solanaGetMethodNotAllowed(); }
