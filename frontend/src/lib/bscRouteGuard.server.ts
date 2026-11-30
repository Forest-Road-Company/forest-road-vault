/** Server-only origin guard for every `/api/bsc/*` handler (Corrovera BP-W2-08). */
import {BRIDGE_RESPONSE_HEADERS} from "./bscBuy.server";
import {rpcProxyOriginAllowed} from "./rpcProxy.server";

/**
 * Refuses a browser on another site (a foreign `Origin`, or `Sec-Fetch-Site: cross-site`) with 403, by the same rule as
 * the Ethereum RPC proxy. A request without an Origin is allowed, because a script can omit it anyway: the per-source
 * limit is a Vercel firewall rule in deny or rate-limit mode covering `/api/bsc/*`, a named gate-7 precondition (D5).
 * Each route runs this after its own switch check, so a closed route still answers 503 first.
 */
export function bscRouteGuard(request: Request): Response | null {
  if (rpcProxyOriginAllowed(request)) return null;
  return Response.json({ok: false, message: "This endpoint serves this site only."}, {status: 403, headers: BRIDGE_RESPONSE_HEADERS});
}
