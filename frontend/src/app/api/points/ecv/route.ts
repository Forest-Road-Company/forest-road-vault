import {getAddress, isAddress} from "viem";
import {methodNotAllowed} from "@/lib/httpMethod.server";
import {
  EcvPointsIntegrityError,
  EcvPointsNotReadyError,
  loadEcvVaultPoints,
} from "@/lib/ecvPoints.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const BROWSER_CACHE = "public, max-age=0, must-revalidate";
const FRESH_CDN_CACHE = "public, s-maxage=180, stale-while-revalidate=300, stale-if-error=600";
const REDIRECT_BROWSER_CACHE = "public, max-age=86400";
const REDIRECT_CDN_CACHE = "public, s-maxage=86400";

/** One wallet's active `frQQQ` & `frSPY` shares and the Forest Road Points earned on them. */
export async function GET(request: Request) {
  const arrivedAt = Date.now();
  const url = new URL(request.url);
  const params = url.searchParams;
  const wallet = params.get("wallet") ?? "";
  const unknown = [...params.keys()].some((key) => key !== "wallet");
  if (unknown || params.getAll("wallet").length !== 1 || !isAddress(wallet, {strict: true})) {
    return Response.json(
      {ok: false, error: "Exactly one wallet address is required."},
      {status: 400, headers: {"cache-control": "no-store"}},
    );
  }
  const canonical = getAddress(wallet);
  if (url.search !== `?wallet=${canonical}`) {
    return new Response(null, {
      status: 308,
      headers: {
        location: `/api/points/ecv?wallet=${canonical}`,
        "cache-control": REDIRECT_BROWSER_CACHE,
        "cdn-cache-control": REDIRECT_CDN_CACHE,
        "vercel-cdn-cache-control": REDIRECT_CDN_CACHE,
      },
    });
  }
  try {
    const result = await loadEcvVaultPoints(canonical, undefined, arrivedAt);
    return Response.json(result, {
      headers: {
        "cache-control": BROWSER_CACHE,
        "cdn-cache-control": FRESH_CDN_CACHE,
        "vercel-cdn-cache-control": FRESH_CDN_CACHE,
      },
    });
  } catch (error) {
    const notReady = error instanceof EcvPointsNotReadyError;
    const known = notReady || error instanceof EcvPointsIntegrityError;
    const detail = known ? `: ${(error as Error).message}` : "";
    const name = error instanceof Error ? error.name : "UnknownError";
    console.error(`points.ecv failed: ${name}${detail}`);
    if (notReady) {
      return Response.json(
        {ok: false, error: "Equity-Carry Vault points are catching up with the chain."},
        {status: 503, headers: {"cache-control": "no-store", "retry-after": "10"}},
      );
    }
    return Response.json(
      {ok: false, error: "Equity-Carry Vault points are temporarily unavailable."},
      {status: 502, headers: {"cache-control": "no-store"}},
    );
  }
}

const refuse = () => methodNotAllowed("GET");
export {refuse as POST, refuse as PUT, refuse as PATCH, refuse as DELETE, refuse as OPTIONS};
