/**
 * Smart multi-venue quote comparison for Base sUSDfr sells & redemptions:
 * compares instant local Base Curve Pool sell (sUSDfr -> USDC, no KYC) vs
 * cross-chain 1:1 Ethereum FIFO Redemption Queue + Circle CCTP V2 (requires Ethereum KYC).
 */
import {BASE_BRIDGE, baseUint} from "@/lib/baseBridge";
import {
  BRIDGE_RESPONSE_HEADERS,
  baseRouteGuard,
  createBaseBridgeReaders,
  loadBaseRedeemConfig,
  optionalBaseCurveDescriptor,
} from "@/lib/baseFeatures.server";
import {
  BaseQuoteUnavailable,
  parseBaseRedeemInput,
  prepareBaseRedeemQuote,
  type BaseRedeemInput,
  type BaseRedeemQuote,
} from "@/lib/baseQuotes";
import {readBridgeBody} from "@/lib/bscBuy.server";
import {bridgeJson} from "@/lib/bscBuyQuote";
import {settlementCauses} from "@/lib/bscRedeemFreeze";
import {
  DEFAULT_NATIVE_USD_18,
  computePriceImpactBps,
  curveDepthWarning,
  nativeFeeToUsd18,
  normalizeTo18,
  rankSmartRoutes,
  safeSmartQuoteReason,
  type SmartRouteCandidate,
} from "@/lib/chainSmartRouter";
import {CurveQuoteUnavailable, prepareCurveSwapQuote, type CurveSwapQuote} from "@/lib/curvePoolQuote";
import {deduplicateBridgeReader} from "@/lib/dedupBridgeReader.server";
import {rpcProxyMethodNotAllowed} from "@/lib/rpcProxy.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  let config: ReturnType<typeof loadBaseRedeemConfig>;
  try {
    config = loadBaseRedeemConfig();
  } catch {
    return Response.json(
      {ok: false, message: "Base redemption is not open on this site yet."},
      {status: 503, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
  const refused = baseRouteGuard(request);
  if (refused) return refused;
  if (!config.baseRpc || !config.ethereumRpc) {
    return Response.json(
      {ok: false, message: "Base quote RPC providers are not configured."},
      {status: 503, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }

  let input: BaseRedeemInput;
  let slippageBps: bigint;
  try {
    const raw = await readBridgeBody(request);
    input = parseBaseRedeemInput(raw);
    const v = raw as Record<string, unknown>;
    slippageBps = v.slippageBps !== undefined ? baseUint(v.slippageBps, "slippageBps", 16) : 50n;
    if (slippageBps < 5n || slippageBps > 300n) throw new Error("Slippage out of bounds.");
  } catch (err) {
    return Response.json(
      {
        ok: false,
        message: err instanceof BaseQuoteUnavailable ? err.message : "Invalid Base redemption quote request.",
      },
      {status: 400, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }

  const rawReaders = createBaseBridgeReaders(config.ethereumRpc, config.baseRpc, AbortSignal.timeout(25_000));
  const readers = {
    ethereum: deduplicateBridgeReader(rawReaders.ethereum),
    base: deduplicateBridgeReader(rawReaders.base),
  };
  const curveDesc = optionalBaseCurveDescriptor();

  const [curveRes, redeemRes] = await Promise.allSettled([
    curveDesc
      ? prepareCurveSwapQuote(curveDesc, {account: input.account, direction: "sell", amountIn: input.amount, slippageBps}, readers.base)
      : Promise.resolve(null),
    prepareBaseRedeemQuote(config, input, readers.ethereum, readers.base),
  ]);

  const curveQuote: CurveSwapQuote | null = curveRes.status === "fulfilled" ? curveRes.value : null;
  const redeemQuote: BaseRedeemQuote | null = redeemRes.status === "fulfilled" ? redeemRes.value : null;

  const candidates: SmartRouteCandidate[] = [];

  if (curveDesc) {
    if (curveQuote) {
      const grossOutUsd18 = normalizeTo18(curveQuote.expectedOut, BASE_BRIDGE.usdcDecimals);
      candidates.push({
        venue: "curve",
        label: "Base Curve Pool (Instant Sell)",
        speed: "instant",
        speedLabel: "Instant · 1 tx on Base · No KYC",
        available: true,
        expectedOut: curveQuote.expectedOut,
        minOut: curveQuote.minOut,
        outputDecimals: BASE_BRIDGE.usdcDecimals,
        outputSymbol: "USDC",
        grossOutUsd18,
        nativeFeeWei: 0n,
        nativeSymbol: "ETH",
        feeUsd18: 0n,
        netOutUsd18: grossOutUsd18,
        priceImpactBps: curveQuote.priceImpactBps,
        poolLiquidityUsd18: curveQuote.poolOutLiquidityUsd18,
        depthUtilizationBps: curveQuote.depthUtilizationBps,
        warning: curveDepthWarning(
          curveQuote.depthUtilizationBps,
          curveQuote.poolOutLiquidityUsd18,
          curveQuote.priceImpactBps,
        ),
      });
    } else {
      candidates.push({
        venue: "curve",
        label: "Base Curve Pool (Instant Sell)",
        speed: "instant",
        speedLabel: "Instant · 1 tx on Base · No KYC",
        available: false,
        unavailableReason: safeSmartQuoteReason(
          curveRes.status === "rejected" ? curveRes.reason : null,
          "Local Base Curve pool sell is currently unavailable.",
          [CurveQuoteUnavailable],
        ),
        expectedOut: 0n,
        minOut: 0n,
        outputDecimals: BASE_BRIDGE.usdcDecimals,
        outputSymbol: "USDC",
        grossOutUsd18: 0n,
        nativeFeeWei: 0n,
        nativeSymbol: "ETH",
        feeUsd18: 0n,
        netOutUsd18: 0n,
        priceImpactBps: null,
        poolLiquidityUsd18: null,
        depthUtilizationBps: null,
      });
    }
  }

  if (redeemQuote) {
    const grossOutUsd18 = normalizeTo18(redeemQuote.parReceiptUsdc, BASE_BRIDGE.usdcDecimals);
    const feeUsd18 = nativeFeeToUsd18(redeemQuote.nativeFeeWei, DEFAULT_NATIVE_USD_18.ETH);
    const freezeWarn =
      redeemQuote.settlement.state !== "open"
        ? `Ethereum queue settlement is currently frozen (${settlementCauses(redeemQuote.settlement)}).`
        : null;
    candidates.push({
      venue: "redeem",
      label: "Ethereum 1:1 FIFO Queue + CCTP V2",
      speed: "queue",
      speedLabel: "Async queue · 1:1 NAV · Ethereum KYC",
      available: true,
      expectedOut: redeemQuote.parReceiptUsdc,
      minOut: redeemQuote.minimumReceiptUsdc,
      outputDecimals: BASE_BRIDGE.usdcDecimals,
      outputSymbol: "USDC",
      grossOutUsd18,
      nativeFeeWei: redeemQuote.nativeFeeWei,
      nativeSymbol: "ETH",
      feeUsd18,
      netOutUsd18: grossOutUsd18 > feeUsd18 ? grossOutUsd18 - feeUsd18 : 0n,
      priceImpactBps: computePriceImpactBps(grossOutUsd18, redeemQuote.estimatedClaimUsdfr18),
      poolLiquidityUsd18: null,
      depthUtilizationBps: null,
      warning: freezeWarn,
    });
  } else {
    candidates.push({
      venue: "redeem",
      label: "Ethereum 1:1 FIFO Queue + CCTP V2",
      speed: "queue",
      speedLabel: "Async queue · 1:1 NAV · Ethereum KYC",
      available: false,
      unavailableReason: safeSmartQuoteReason(
        redeemRes.status === "rejected" ? redeemRes.reason : null,
        "1:1 Ethereum queue redemption is currently unavailable for this wallet.",
        [BaseQuoteUnavailable],
      ),
      expectedOut: 0n,
      minOut: 0n,
      outputDecimals: BASE_BRIDGE.usdcDecimals,
      outputSymbol: "USDC",
      grossOutUsd18: 0n,
      nativeFeeWei: 0n,
      nativeSymbol: "ETH",
      feeUsd18: 0n,
      netOutUsd18: 0n,
      priceImpactBps: null,
      poolLiquidityUsd18: null,
      depthUtilizationBps: null,
    });
  }

  const ranking = rankSmartRoutes(candidates, "sell");
  return new Response(
    bridgeJson({
      ok: true,
      ranking,
      quotes: {curve: curveQuote, redeem: redeemQuote},
    }),
    {headers: {...BRIDGE_RESPONSE_HEADERS, "content-type": "application/json"}},
  );
}

export function GET(): Response { return rpcProxyMethodNotAllowed(); }
export function OPTIONS(): Response { return rpcProxyMethodNotAllowed(); }
export function PUT(): Response { return rpcProxyMethodNotAllowed(); }
export function PATCH(): Response { return rpcProxyMethodNotAllowed(); }
export function DELETE(): Response { return rpcProxyMethodNotAllowed(); }
