import {
  BASE_BRIDGE,
  BRIDGE_RESPONSE_HEADERS,
  basePostMethodNotAllowed,
  baseRouteGuard,
  checkBridgeRouteRateLimit,
  createBaseRpcClient,
  ensureBaseRpcChainId,
  loadBaseReadAccess,
} from "@/lib/baseFeatures.server";
import {validateBaseReadRequest} from "@/lib/baseWalletRpc.server";
import {readBridgeBody} from "@/lib/bscBuy.server";
import {revertDataOf} from "@/lib/bscRevert";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Target-allowlisted Base mainnet read proxy (mirroring `POST /api/bsc/buy/read`).
 * Routes browser & WalletConnect balance/allowance/EOA/simulation/receipt reads off the
 * head-only `/api/base/rpc` namespace without ever exposing `BASE_RPC_URL` or opening an
 * arbitrary Base RPC relay.
 */
export async function POST(request: Request) {
  let access: ReturnType<typeof loadBaseReadAccess>;
  try {
    access = loadBaseReadAccess();
  } catch {
    return Response.json({error: "Base reads are unavailable."}, {status: 503, headers: BRIDGE_RESPONSE_HEADERS});
  }
  const refused = baseRouteGuard(request);
  if (refused) return refused;
  const limited = checkBridgeRouteRateLimit(request, "base-read", 120);
  if (limited) return limited;

  let read: ReturnType<typeof validateBaseReadRequest>;
  try {
    read = validateBaseReadRequest(await readBridgeBody(request), access.targets, access.selectorsByTarget);
  } catch {
    return Response.json({error: "Invalid Base read request."}, {status: 400, headers: BRIDGE_RESPONSE_HEADERS});
  }

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(25_000)]);
  try {
    await ensureBaseRpcChainId(access.baseRpc, BASE_BRIDGE.baseChain, signal);
    const result = await createBaseRpcClient(access.baseRpc, signal).request(read as never);
    return Response.json({result}, {headers: BRIDGE_RESPONSE_HEADERS});
  } catch (error) {
    // Only an allowlisted contract's own revert bytes leave the server, never provider URLs or messages.
    const revert = read.method === "eth_call" ? revertDataOf(error) : undefined;
    if (revert) {
      return Response.json({error: "Base call reverted.", revert}, {status: 409, headers: BRIDGE_RESPONSE_HEADERS});
    }
    return Response.json({error: "Base read unavailable."}, {status: 503, headers: BRIDGE_RESPONSE_HEADERS});
  }
}

export function GET(): Response { return basePostMethodNotAllowed(); }
export function HEAD(): Response { return basePostMethodNotAllowed(); }
export function OPTIONS(): Response { return basePostMethodNotAllowed(); }
export function PUT(): Response { return basePostMethodNotAllowed(); }
export function PATCH(): Response { return basePostMethodNotAllowed(); }
export function DELETE(): Response { return basePostMethodNotAllowed(); }
