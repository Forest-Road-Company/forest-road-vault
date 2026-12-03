import {keccak256, parseAbi} from "viem";
import {BASE_BRIDGE, baseAddress} from "@/lib/baseBridge";
import {MAINNET_VAULT_PROXY_CODE_HASH} from "@/lib/bscBridge";
import {
  BRIDGE_RESPONSE_HEADERS,
  baseGetMethodNotAllowed,
  baseRouteGuard,
  checkBridgeRouteRateLimit,
  createBaseBridgeReaders,
  loadBaseReadAccess,
} from "@/lib/baseFeatures.server";
import {bridgeJson} from "@/lib/bscBuyQuote";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const POSITION_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function previewRedeem(uint256 shares) view returns (uint256)",
]);

/**
 * Live Base mainnet sUSDfr OFT position reader (mirroring `GET /api/bsc/buy/position`).
 * Returns the connected wallet's Base sUSDfr balance (18 dec) and its current Ethereum vault
 * USDfr value (18 dec) at verified block heads.
 */
export async function GET(request: Request) {
  let access: ReturnType<typeof loadBaseReadAccess>;
  try {
    access = loadBaseReadAccess();
  } catch {
    return Response.json(
      {ok: false, message: "Base positions are unavailable."},
      {status: 503, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
  if (!access.config.ethereumRpc) {
    return Response.json(
      {ok: false, message: "Base Ethereum RPC provider is not configured."},
      {status: 503, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
  const refused = baseRouteGuard(request);
  if (refused) return refused;
  const limited = checkBridgeRouteRateLimit(request, "base-position", 60);
  if (limited) return limited;

  let account: ReturnType<typeof baseAddress>;
  try {
    const rawAccount = new URL(request.url).searchParams.get("account");
    account = baseAddress(rawAccount, "account");
  } catch {
    return Response.json(
      {ok: false, message: "A checksummed non-zero wallet address is required."},
      {status: 400, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(25_000)]);
  try {
    const started = Date.now();
    const readers = createBaseBridgeReaders(access.config.ethereumRpc, access.baseRpc, signal);
    const [ethHead, baseHead] = await Promise.all([readers.ethereum.block(), readers.base.block()]);
    for (const head of [ethHead, baseHead]) {
      if (head.timestamp * 1000n < BigInt(started - 90_000) || head.timestamp * 1000n > BigInt(started + 15_000)) {
        throw new Error("Stale or future head.");
      }
    }
    const [oftCode, vaultCode] = await Promise.all([
      readers.base.code(access.config.bindings.oft, baseHead.number),
      readers.ethereum.code(BASE_BRIDGE.vault, ethHead.number),
    ]);
    if (!oftCode || keccak256(oftCode).toLowerCase() !== access.config.bindings.codeHashes.oft.toLowerCase()) {
      throw new Error("Base OFT runtime code mismatch.");
    }
    // CRV-FC2-12: verify Ethereum vault proxy runtime codehash parity with /api/bsc/buy/position.
    if (!vaultCode || vaultCode === "0x" || keccak256(vaultCode).toLowerCase() !== MAINNET_VAULT_PROXY_CODE_HASH.toLowerCase()) {
      throw new Error("Ethereum vault proxy runtime code mismatch.");
    }
    const balance = await readers.base.read<bigint>(
      access.config.bindings.oft,
      POSITION_ABI,
      "balanceOf",
      [account],
      baseHead.number,
    );
    const shares24 = balance * 10n ** 6n;
    const value = shares24 > 0n
      ? await readers.ethereum.read<bigint>(
          BASE_BRIDGE.vault,
          POSITION_ABI,
          "previewRedeem",
          [shares24],
          ethHead.number,
        )
      : 0n;
    const [ethCheck, baseCheck] = await Promise.all([
      readers.ethereum.block(ethHead.number),
      readers.base.block(baseHead.number),
    ]);
    if (ethCheck.hash !== ethHead.hash || baseCheck.hash !== baseHead.hash) {
      throw new Error("Block reorg detected during Base position read.");
    }
    return new Response(
      bridgeJson({
        ok: true,
        account,
        balance,
        value,
        ethereumBlock: ethHead,
        baseBlock: baseHead,
      }),
      {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
    );
  } catch {
    return Response.json(
      {ok: false, message: "Base position could not be read right now."},
      {status: 503, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
}

export function POST(): Response { return baseGetMethodNotAllowed(); }
export function OPTIONS(): Response { return baseGetMethodNotAllowed(); }
export function PUT(): Response { return baseGetMethodNotAllowed(); }
export function PATCH(): Response { return baseGetMethodNotAllowed(); }
export function DELETE(): Response { return baseGetMethodNotAllowed(); }
