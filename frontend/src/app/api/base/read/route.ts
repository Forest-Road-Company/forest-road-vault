import {decodeErrorResult, parseAbi, type Hex} from "viem";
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
import {CURVE_RATE_ADAPTER_ABI} from "@/lib/baseBridge";
import {extractBaseOftSendSimulationFrom, validateBaseReadRequest} from "@/lib/baseWalletRpc.server";
import {readBridgeBody} from "@/lib/bscBuy.server";
import {revertDataOf} from "@/lib/bscRevert";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const BASE_READ_KNOWN_ERROR_ABI = [
  ...CURVE_RATE_ADAPTER_ABI,
  ...parseAbi([
    "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
    "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
    "error EnforcedPause()",
    "error SlippageExceeded(uint256 amountLD, uint256 minAmountLD)",
    "error RateLimitExceeded(uint32 eid, bool inbound, uint256 amountSD, uint256 availableSD)",
    "error AddressBlocked(address account)",
    "error InvalidAmount()",
  ]),
] as const;

const BASE_READ_ERROR_COPY: Record<string, string> = {
  ERC20InsufficientBalance: "Insufficient token balance for this Base transaction.",
  ERC20InsufficientAllowance: "Insufficient token allowance for this Base transaction.",
  EnforcedPause: "This Base contract path is currently paused.",
  SlippageExceeded: "Output fell below the minimum slippage bound.",
  RateLimitExceeded: "The bridge rate limit is temporarily full. Please try again shortly.",
  AddressBlocked: "This address is subject to a compliance hold.",
  InvalidAmount: "Transaction amount is invalid.",
  RateAdapter_GuardianFrozen: "Base Curve rate adapter is frozen by guardian.",
  RateAdapter_Uninitialised: "Base Curve rate adapter is uninitialised.",
  RateAdapter_SourceFrozen: "Base Curve rate feed is frozen.",
  RateAdapter_Stale: "Base Curve rate feed is stale.",
};

/**
 * CRV-FC2-02: never forward arbitrary multi-kilobyte revert payloads from `/api/base/read`.
 * Return strictly a 4-byte error selector (`0x` + 8 hex chars) plus an optional fixed human-readable
 * copy for known Base protocol/ERC-20/Curve/OFT errors.
 */
function sanitizeBaseReadRevert(raw: Hex): {error: string; revert: Hex} {
  const selector = raw.slice(0, 10).toLowerCase() as Hex;
  try {
    const decoded = decodeErrorResult({abi: BASE_READ_KNOWN_ERROR_ABI, data: raw});
    const mapped = BASE_READ_ERROR_COPY[decoded.errorName];
    if (mapped) return {error: mapped, revert: selector};
  } catch {
    // Unknown custom error or standard Error(string)/Panic: never reflect raw arguments.
  }
  return {error: "Base call reverted.", revert: selector};
}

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
    const client = createBaseRpcClient(access.baseRpc, signal);
    // CRV-FC2-02: confirm pure EOA (empty bytecode) before simulating Base SUSDfrOFT.send so
    // LayerZero EndpointV2 excess-ETH refund can never invoke arbitrary contract bytecode.
    const oftSendFrom = extractBaseOftSendSimulationFrom(read);
    if (oftSendFrom) {
      const code: unknown = await client.request({method: "eth_getCode", params: [oftSendFrom, "latest"]} as never);
      if (typeof code !== "string" || code.toLowerCase() !== "0x") {
        return Response.json(
          {error: "Base OFT send simulation requires an EOA sender."},
          {status: 400, headers: BRIDGE_RESPONSE_HEADERS},
        );
      }
    }
    const result = await client.request(read as never);
    return Response.json({result}, {headers: BRIDGE_RESPONSE_HEADERS});
  } catch (error) {
    // Only a 4-byte error selector and fixed mapped copy leave the server — never arbitrary revert payloads or URLs.
    const revert = read.method === "eth_call" ? revertDataOf(error) : undefined;
    if (revert) {
      return Response.json(sanitizeBaseReadRevert(revert), {status: 409, headers: BRIDGE_RESPONSE_HEADERS});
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
