import {
  BASE_BRIDGE,
  BRIDGE_RESPONSE_HEADERS,
  baseRouteGuard,
  checkBridgeRouteRateLimit,
  createBaseRpcClient,
  ensureBaseRpcChainId,
  loadBaseReadAccess,
} from "@/lib/baseFeatures.server";
import {readBridgeBody} from "@/lib/bscBuy.server";
import {validateBaseWalletRpc, type BaseWalletRpcId} from "@/lib/baseWalletRpc.server";
import {rpcProxyMethodNotAllowed} from "@/lib/rpcProxy.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * The read RPC a WalletConnect session uses for Base mainnet (`WEB-A01`, mirroring `/api/bsc/rpc`). Built into
 * every build, it answers 503 unless a Base feature is enabled and `BASE_RPC_URL` is configured. Only the two
 * methods of `validateBaseWalletRpc` (`eth_blockNumber`, `eth_getBlockByNumber(tag, false)`) are served;
 * upstream `eth_chainId === 8453` is verified once per URL, and provider text/URLs never leave the server.
 */
const HEADERS = {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"};
const reply = (id: BaseWalletRpcId, body: {result: unknown} | {error: {code: number; message: string}}, status = 200) =>
  new Response(JSON.stringify({jsonrpc: "2.0", id, ...body}), {status, headers: HEADERS});

export async function POST(request: Request) {
  let access: ReturnType<typeof loadBaseReadAccess>;
  try {
    access = loadBaseReadAccess();
  } catch {
    return Response.json({error: "Base reads are unavailable."}, {status: 503, headers: BRIDGE_RESPONSE_HEADERS});
  }
  const refused = baseRouteGuard(request);
  if (refused) return refused;
  const limited = checkBridgeRouteRateLimit(request, "base-rpc", 120);
  if (limited) return limited;
  let body: unknown;
  try {
    body = await readBridgeBody(request);
  } catch {
    return reply(null, {error: {code: -32700, message: "Parse error."}}, 400);
  }
  const call = validateBaseWalletRpc(body);
  if ("error" in call) return reply(call.id, {error: call.error});
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(25_000)]);
  try {
    await ensureBaseRpcChainId(access.baseRpc, BASE_BRIDGE.baseChain, signal);
    const result = await createBaseRpcClient(access.baseRpc, signal).request({method: call.method, params: call.params} as never);
    return reply(call.id, {result});
  } catch {
    return reply(call.id, {error: {code: -32603, message: "Base read unavailable."}}, 502);
  }
}

export function GET(): Response { return rpcProxyMethodNotAllowed(); }
export function HEAD(): Response { return rpcProxyMethodNotAllowed(); }
export function OPTIONS(): Response { return rpcProxyMethodNotAllowed(); }
export function PUT(): Response { return rpcProxyMethodNotAllowed(); }
export function PATCH(): Response { return rpcProxyMethodNotAllowed(); }
export function DELETE(): Response { return rpcProxyMethodNotAllowed(); }
