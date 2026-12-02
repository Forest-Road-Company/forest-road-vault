/**
 * Smart multi-venue quote comparison for BNB Chain sUSDfr sells & redemptions:
 * compares instant local BSC Curve Pool sell (sUSDfr -> USDT, no KYC, when `BSC_CURVE_POOL_JSON` configured)
 * vs cross-chain 1:1 Ethereum FIFO Redemption Queue + Stargate (`BscRedeemComposer`, requires Ethereum KYC).
 */
import {basePostMethodNotAllowed, checkBridgeRouteRateLimit} from "@/lib/baseFeatures.server";
import {address, sourceAsset, uint} from "@/lib/bscBridge";
import {BRIDGE_RESPONSE_HEADERS, bridgeClients, bridgeReader, readBridgeBody} from "@/lib/bscBuy.server";
import {loadBscCurvePoolConfig, loadBscRedeemConfig} from "@/lib/bscFeatures.server";
import {bscUsdt} from "@/lib/bscRedeem";
import {settlementCauses} from "@/lib/bscRedeemFreeze";
import {bridgeJson, parseRedeemInput, prepareRedeemQuote, RedeemRefusal, type RedeemInput, type RedeemQuote} from "@/lib/bscRedeemQuote";
import {bscRouteGuard} from "@/lib/bscRouteGuard.server";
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
import {CurveQuoteUnavailable, prepareCurveSwapQuote, type CurvePoolDescriptor, type CurveSwapQuote} from "@/lib/curvePoolQuote";
import {deduplicateBridgeReader} from "@/lib/dedupBridgeReader.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(request: Request) {
  let config: ReturnType<typeof loadBscRedeemConfig>;
  try {
    config = loadBscRedeemConfig();
  } catch {
    return Response.json(
      {ok: false, message: "BNB Chain redemption is not available in this deployment."},
      {status: 503, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
  const refused = bscRouteGuard(request);
  if (refused) return refused;
  const limited = checkBridgeRouteRateLimit(request, "bsc-redeem-smart-quote", 30);
  if (limited) return limited;

  let account: ReturnType<typeof address>;
  let amount: bigint;
  let slippageBps: bigint;
  let redeemInput: RedeemInput | null = null;
  let redeemInputError: unknown = null;
  try {
    const raw = await readBridgeBody(request);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid request.");
    const v = raw as Record<string, unknown>;
    account = address(v.account, "account");
    amount = uint(v.amount, "amount");
    if (amount <= 0n) throw new Error("Amount must be positive.");
    slippageBps = v.slippageBps !== undefined ? uint(v.slippageBps, "slippageBps", 16) : 50n;
    if (slippageBps < 5n || slippageBps > 300n) throw new Error("Slippage out of bounds.");
    try {
      redeemInput = parseRedeemInput(raw);
    } catch (err) {
      redeemInputError = err;
    }
  } catch (err) {
    return Response.json(
      {
        ok: false,
        message: err instanceof RedeemRefusal ? err.message : "Invalid redemption quote request.",
      },
      {status: 400, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }

  let curveConfig: ReturnType<typeof loadBscCurvePoolConfig> = null;
  try {
    curveConfig = loadBscCurvePoolConfig(process.env, config.bindings);
  } catch {
    curveConfig = null;
  }

  if (!curveConfig && !redeemInput) {
    return Response.json(
      {
        ok: false,
        message: redeemInputError instanceof RedeemRefusal ? redeemInputError.message : "Invalid redemption quote request.",
      },
      {status: 400, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(25_000)]);
  const clients = bridgeClients(config, signal);
  const ethReader = deduplicateBridgeReader(bridgeReader(clients.ethereum));
  const bscReader = deduplicateBridgeReader(bridgeReader(clients.bsc));

  const curveDescriptor: CurvePoolDescriptor | null = curveConfig
    ? {
        chainId: 56,
        pool: curveConfig.pool,
        poolCodeHash: curveConfig.poolCodeHash,
        adapter: curveConfig.adapter,
        adapterCodeHash: curveConfig.adapterCodeHash,
        stableToken: curveConfig.stableToken,
        stableDecimals: sourceAsset(curveConfig.stableAsset).decimals,
        stableSymbol: curveConfig.stableAsset,
        susdfrToken: config.bindings.oft,
        susdfrDecimals: 18,
        stableIndex: curveConfig.stableIndex,
        susdfrIndex: curveConfig.susdfrIndex,
      }
    : null;

  const [curveRes, redeemRes] = await Promise.allSettled([
    curveDescriptor
      ? prepareCurveSwapQuote(curveDescriptor, {account, direction: "sell", amountIn: amount, slippageBps}, bscReader)
      : Promise.resolve(null),
    redeemInput
      ? prepareRedeemQuote(config, redeemInput, ethReader, bscReader)
      : Promise.reject(redeemInputError ?? new RedeemRefusal("Invalid 1:1 queue redemption parameters.")),
  ]);

  const curveQuote: CurveSwapQuote | null = curveRes.status === "fulfilled" ? curveRes.value : null;
  const redeemQuote: RedeemQuote | null = redeemRes.status === "fulfilled" ? redeemRes.value : null;

  const candidates: SmartRouteCandidate[] = [];

  if (curveDescriptor) {
    if (curveQuote) {
      const grossOutUsd18 = normalizeTo18(curveQuote.expectedOut, curveDescriptor.stableDecimals);
      candidates.push({
        venue: "curve",
        label: `BSC Curve Pool (Instant ${curveDescriptor.stableSymbol} Sell)`,
        speed: "instant",
        speedLabel: "Instant · 1 tx on BNB Chain · No KYC",
        available: true,
        expectedOut: curveQuote.expectedOut,
        minOut: curveQuote.minOut,
        outputDecimals: curveDescriptor.stableDecimals,
        outputSymbol: curveDescriptor.stableSymbol,
        grossOutUsd18,
        nativeFeeWei: 0n,
        nativeSymbol: "BNB",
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
        label: `BSC Curve Pool (Instant ${curveDescriptor.stableSymbol} Sell)`,
        speed: "instant",
        speedLabel: "Instant · 1 tx on BNB Chain · No KYC",
        available: false,
        unavailableReason: safeSmartQuoteReason(
          curveRes.status === "rejected" ? curveRes.reason : null,
          "Local BSC Curve pool sell is currently unavailable.",
          [CurveQuoteUnavailable],
        ),
        expectedOut: 0n,
        minOut: 0n,
        outputDecimals: curveDescriptor.stableDecimals,
        outputSymbol: curveDescriptor.stableSymbol,
        grossOutUsd18: 0n,
        nativeFeeWei: 0n,
        nativeSymbol: "BNB",
        feeUsd18: 0n,
        netOutUsd18: 0n,
        priceImpactBps: null,
        poolLiquidityUsd18: null,
        depthUtilizationBps: null,
      });
    }
  }

  if (redeemQuote) {
    const out18 = bscUsdt(redeemQuote.parReceipt);
    const minOut18 = bscUsdt(redeemQuote.minimumReceipt);
    const feeUsd18 = nativeFeeToUsd18(redeemQuote.nativeFee, DEFAULT_NATIVE_USD_18.BNB);
    const warnings: string[] = [];
    if (redeemQuote.settlement.state !== "open") {
      warnings.push(`Ethereum queue settlement is frozen (${settlementCauses(redeemQuote.settlement)}).`);
    }
    if (!redeemQuote.parMeetsFloor) {
      warnings.push("Your chosen minimum price is above today's par return after bridge fees; completion may revert BelowUserFloor.");
    }
    if (redeemQuote.parUsdt * 2n > redeemQuote.returnCredit) {
      warnings.push("Uses more than half of Stargate's current USDT return credit toward BNB Chain.");
    }
    const queueDegraded = redeemQuote.settlement.state !== "open" || !redeemQuote.parMeetsFloor;
    candidates.push({
      venue: "redeem",
      label: "Ethereum 1:1 FIFO Queue + Stargate",
      speed: "queue",
      speedLabel: "Async queue · 1:1 NAV · Ethereum KYC",
      available: true,
      expectedOut: out18,
      minOut: minOut18,
      outputDecimals: 18,
      outputSymbol: "USDT",
      grossOutUsd18: out18,
      nativeFeeWei: redeemQuote.nativeFee,
      nativeSymbol: "BNB",
      feeUsd18,
      netOutUsd18: out18 > feeUsd18 ? out18 - feeUsd18 : 0n,
      priceImpactBps: computePriceImpactBps(out18, redeemQuote.estimatedClaim),
      poolLiquidityUsd18: null,
      depthUtilizationBps: null,
      warning: warnings.length > 0 ? warnings.join(" ") : null,
      degraded: queueDegraded,
    });
  } else {
    candidates.push({
      venue: "redeem",
      label: "Ethereum 1:1 FIFO Queue + Stargate",
      speed: "queue",
      speedLabel: "Async queue · 1:1 NAV · Ethereum KYC",
      available: false,
      unavailableReason: safeSmartQuoteReason(
        redeemRes.status === "rejected" ? redeemRes.reason : null,
        "1:1 Ethereum queue redemption is currently unavailable for this wallet.",
        [RedeemRefusal],
      ),
      expectedOut: 0n,
      minOut: 0n,
      outputDecimals: 18,
      outputSymbol: "USDT",
      grossOutUsd18: 0n,
      nativeFeeWei: 0n,
      nativeSymbol: "BNB",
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

export function GET(): Response { return basePostMethodNotAllowed(); }
export function HEAD(): Response { return basePostMethodNotAllowed(); }
export function OPTIONS(): Response { return basePostMethodNotAllowed(); }
export function PUT(): Response { return basePostMethodNotAllowed(); }
export function PATCH(): Response { return basePostMethodNotAllowed(); }
export function DELETE(): Response { return basePostMethodNotAllowed(); }
