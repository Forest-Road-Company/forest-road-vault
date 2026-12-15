import {methodNotAllowed} from "@/lib/httpMethod.server";
import {serveLiveVaultYield} from "@/lib/liveYield.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const BROWSER_CACHE = "public, max-age=0, must-revalidate";
const FRESH_CDN_CACHE = "public, s-maxage=300, stale-while-revalidate=600, stale-if-error=600";
const STALE_CDN_CACHE = "public, s-maxage=60";

export async function GET(request: Request) {
  if (new URL(request.url).search !== "") {
    return Response.json(
      {ok: false, error: "Live yield takes no parameters."},
      {status: 400, headers: {"cache-control": "no-store"}},
    );
  }
  try {
    const served = await serveLiveVaultYield();
    if (served.stale) {
      const name = served.error instanceof Error ? served.error.name : "UnknownError";
      console.error(`live.yield failed, serving last whole answer: ${name}`);
      return Response.json(
        {...served.answer, stale: true},
        {
          headers: {
            "cache-control": BROWSER_CACHE,
            "cdn-cache-control": STALE_CDN_CACHE,
            "vercel-cdn-cache-control": STALE_CDN_CACHE,
          },
        },
      );
    }
    return Response.json(
      {...served.answer, stale: false},
      {
        headers: {
          "cache-control": BROWSER_CACHE,
          "cdn-cache-control": FRESH_CDN_CACHE,
          "vercel-cdn-cache-control": FRESH_CDN_CACHE,
        },
      },
    );
  } catch (error) {
    const name = error instanceof Error ? error.name : "UnknownError";
    console.error(`live.yield failed: ${name}`);
    return Response.json(
      {ok: false, error: "Live yield data is temporarily unavailable."},
      {status: 502, headers: {"cache-control": "no-store"}},
    );
  }
}

const refuse = () => methodNotAllowed("GET");
export {refuse as POST, refuse as PUT, refuse as PATCH, refuse as DELETE, refuse as OPTIONS};
