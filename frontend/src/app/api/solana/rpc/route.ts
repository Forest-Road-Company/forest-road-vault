import {readBridgeBody} from "@/lib/bscBuy.server";
import {rpcProxyMethodNotAllowed} from "@/lib/rpcProxy.server";
import {
  SOLANA_RESPONSE_HEADERS,
  checkSolanaClientRateLimit,
  forwardSolanaReadRpc,
  loadSolanaReadAccess,
  solanaRouteGuard,
  validateSolanaWalletRpc,
  type SolanaRpcId,
} from "@/lib/solanaFeatures.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const HEADERS = {...SOLANA_RESPONSE_HEADERS, "content-type": "application/json"};
const reply = (id: SolanaRpcId, body: {result: unknown} | {error: {code: number; message: string}}, status = 200) =>
  new Response(JSON.stringify({jsonrpc: "2.0", id, ...body}), {status, headers: HEADERS});

/** Strictly method- & account/ATA-allowlisted, rate-limited, genesis-pinned read-only Solana RPC proxy. */
export async function POST(request: Request) {
  let access: ReturnType<typeof loadSolanaReadAccess>;
  try {
    access = loadSolanaReadAccess();
  } catch {
    return Response.json({error: "Solana reads are unavailable."}, {status: 503, headers: SOLANA_RESPONSE_HEADERS});
  }
  const refused = solanaRouteGuard(request);
  if (refused) return refused;
  const limited = checkSolanaClientRateLimit(request, "solana-rpc", 60);
  if (limited) return limited;

  let body: unknown;
  try {
    body = await readBridgeBody(request);
  } catch {
    return reply(null, {error: {code: -32700, message: "Parse error."}}, 400);
  }
  const call = validateSolanaWalletRpc(body, access.allowedAccounts, access.allowedMints, access.largeAccounts);
  if ("error" in call) return reply(call.id, {error: call.error});
  try {
    const result = await forwardSolanaReadRpc(
      access.solanaRpc,
      call.method,
      call.params,
      fetch,
      request.signal,
    );
    return reply(call.id, {result});
  } catch {
    return reply(call.id, {error: {code: -32603, message: "Solana read unavailable."}}, 502);
  }
}

export function GET(): Response { return rpcProxyMethodNotAllowed(); }
export function HEAD(): Response { return rpcProxyMethodNotAllowed(); }
export function OPTIONS(): Response { return rpcProxyMethodNotAllowed(); }
export function PUT(): Response { return rpcProxyMethodNotAllowed(); }
export function PATCH(): Response { return rpcProxyMethodNotAllowed(); }
export function DELETE(): Response { return rpcProxyMethodNotAllowed(); }
