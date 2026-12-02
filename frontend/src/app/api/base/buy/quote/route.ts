/**
 * Smart multi-venue quote comparison for Base purchases:
 * compares Native Base Curve Pool (instant) vs Circle CCTP V2 -> Ethereum Market + Stake (async)
 * vs optional Circle CCTP V2 -> 1:1 Primary Mint (allowlisted) in parallel and ranks by net efficiency.
 */
import {BASE_BRIDGE, baseAddress, baseUint} from "@/lib/baseBridge";
import {
  BRIDGE_RESPONSE_HEADERS,
  baseCurveDescriptorFromBindings,
  basePostMethodNotAllowed,
  baseRouteGuard,
  checkBridgeRouteRateLimit,
  createBaseBridgeReaders,
  loadBaseBuyConfig,
} from "@/lib/baseFeatures.server";
import {
  BaseQuoteUnavailable,
  prepareBaseCctpBuyQuote,
  type BaseCctpBuyQuote,
  type BaseCctpFinality,
} from "@/lib/baseQuotes";
import {readBridgeBody} from "@/lib/bscBuy.server";
import {bridgeJson} from "@/lib/bscBuyQuote";
import {
  DEFAULT_NATIVE_USD_18,
  computePriceImpactBps,
  curveDepthWarning,
  nativeFeeToUsd18,
  normalizeTo18,
  rankSmartRoutes,
  safeSmartQuoteReason,
  sharesToUsd18,
  type SmartRouteCandidate,
} from "@/lib/chainSmartRouter";
import {CurveQuoteUnavailable, prepareCurveSwapQuote, type CurveSwapQuote} from "@/lib/curvePoolQuote";
import {deduplicateBridgeReader} from "@/lib/dedupBridgeReader.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(request: Request) {
  let config: ReturnType<typeof loadBaseBuyConfig>;
  try {
    config = loadBaseBuyConfig();
  } catch {
    return Response.json(
      {ok: false, message: "Base purchases are not open on this site yet."},
      {status: 503, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
  if (!config.baseRpc || !config.ethereumRpc) {
    return Response.json(
      {ok: false, message: "Base quote RPC providers are not configured."},
      {status: 503, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
  const refused = baseRouteGuard(request);
  if (refused) return refused;
  const limited = checkBridgeRouteRateLimit(request, "base-buy-quote", 30);
  if (limited) return limited;

  let account: ReturnType<typeof baseAddress>;
  let amountUsdc: bigint;
  let slippageBps: bigint;
  let finality: BaseCctpFinality;
  let includeMint: boolean;
  try {
    const raw = await readBridgeBody(request);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid request.");
    const v = raw as Record<string, unknown>;
    account = baseAddress(v.account, "account");
    amountUsdc = baseUint(v.amountUsdc, "USDC amount", 128);
    if (amountUsdc <= 0n) throw new Error("Amount must be positive.");
    slippageBps = baseUint(v.slippageBps, "slippage", 16);
    if (slippageBps < 5n || slippageBps > 300n) throw new Error("Slippage out of bounds.");
    finality = v.finality === "fast" ? "fast" : "standard";
    includeMint = v.includeMint === true && config.primaryMintEnabled;
  } catch {
    return Response.json(
      {ok: false, message: "Invalid Base purchase quote request."},
      {status: 400, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(25_000)]);
  const rawReaders = createBaseBridgeReaders(config.ethereumRpc, config.baseRpc, signal);
  const readers = {
    ethereum: deduplicateBridgeReader(rawReaders.ethereum),
    base: deduplicateBridgeReader(rawReaders.base),
  };
  const curvePaused = process.env.BASE_CURVE_ENABLED === "false";
  const curveDesc = curvePaused ? null : baseCurveDescriptorFromBindings(config.bindings);

  const [curveRes, stakeRes, mintRes] = await Promise.allSettled([
    curveDesc
      ? prepareCurveSwapQuote(curveDesc, {account, direction: "buy", amountIn: amountUsdc, slippageBps}, readers.base)
      : Promise.resolve(null),
    prepareBaseCctpBuyQuote(
      config.bindings,
      {account, route: "stake", amountUsdc, slippageBps, finality},
      readers.ethereum,
      readers.base,
    ),
    includeMint
      ? prepareBaseCctpBuyQuote(
          config.bindings,
          {account, route: "mint", amountUsdc, slippageBps, finality},
          readers.ethereum,
          readers.base,
          {primaryMintEnabled: true},
        )
      : Promise.resolve(null),
  ]);

  const curveQuote: CurveSwapQuote | null = curveRes.status === "fulfilled" ? curveRes.value : null;
  const stakeQuote: BaseCctpBuyQuote | null = stakeRes.status === "fulfilled" ? stakeRes.value : null;
  const mintQuote: BaseCctpBuyQuote | null = mintRes.status === "fulfilled" ? mintRes.value : null;

  const refSharePrice18 =
    curveQuote?.oracleRate18 ?? stakeQuote?.sharePriceUsd18 ?? mintQuote?.sharePriceUsd18 ?? 10n ** 18n;
  const fairInputUsd18 = normalizeTo18(amountUsdc, BASE_BRIDGE.usdcDecimals);

  const candidates: SmartRouteCandidate[] = [];

  if (curveQuote) {
    const grossOutUsd18 = sharesToUsd18(curveQuote.expectedOut, refSharePrice18);
    candidates.push({
      venue: "curve",
      label: "Base Curve Pool (sUSDfr/USDC)",
      speed: "instant",
      speedLabel: "Instant · 1 tx on Base",
      available: true,
      expectedOut: curveQuote.expectedOut,
      minOut: curveQuote.minOut,
      outputDecimals: 18,
      outputSymbol: "sUSDfr",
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
      label: "Base Curve Pool (sUSDfr/USDC)",
      speed: "instant",
      speedLabel: "Instant · 1 tx on Base",
      available: false,
      unavailableReason: curvePaused
        ? "Base Curve pool quoting is paused."
        : safeSmartQuoteReason(
            curveRes.status === "rejected" ? curveRes.reason : null,
            "Local Base Curve pool quote is currently unavailable.",
            [CurveQuoteUnavailable],
          ),
      expectedOut: 0n,
      minOut: 0n,
      outputDecimals: 18,
      outputSymbol: "sUSDfr",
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

  if (stakeQuote) {
    // stakeQuote.expectedBaseShares18 was already quoted from netUsdc = amountUsdc - maxFeeUsdc,
    // so only the external ETH LayerZero return fee is deducted from grossOutUsd18 (never double-count maxFeeUsdc).
    const grossOutUsd18 = sharesToUsd18(stakeQuote.expectedBaseShares18, refSharePrice18);
    const nativeFeeUsd18 = nativeFeeToUsd18(stakeQuote.returnNativeFeeWei, DEFAULT_NATIVE_USD_18.ETH);
    const maxFeeUsd18 = normalizeTo18(stakeQuote.maxFeeUsdc, BASE_BRIDGE.usdcDecimals);
    const feeUsd18 = nativeFeeUsd18 + maxFeeUsd18;
    candidates.push({
      venue: "stake",
      label: "CCTP V2 → Ethereum Market + Stake",
      speed: "async",
      speedLabel: finality === "fast" ? "2-step (Base → ETH) · ~2-5 min" : "2-step (Base → ETH) · ~15-20 min",
      available: true,
      expectedOut: stakeQuote.expectedBaseShares18,
      minOut: stakeQuote.minimumBaseShares18,
      outputDecimals: 18,
      outputSymbol: "sUSDfr",
      grossOutUsd18,
      nativeFeeWei: stakeQuote.returnNativeFeeWei,
      nativeSymbol: "ETH",
      feeUsd18,
      feeAlreadyInGrossUsd18: maxFeeUsd18,
      netOutUsd18: grossOutUsd18 > nativeFeeUsd18 ? grossOutUsd18 - nativeFeeUsd18 : 0n,
      priceImpactBps: computePriceImpactBps(grossOutUsd18, fairInputUsd18),
      poolLiquidityUsd18: null,
      depthUtilizationBps: null,
    });
  } else {
    candidates.push({
      venue: "stake",
      label: "CCTP V2 → Ethereum Market + Stake",
      speed: "async",
      speedLabel: finality === "fast" ? "2-step (Base → ETH) · ~2-5 min" : "2-step (Base → ETH) · ~15-20 min",
      available: false,
      unavailableReason: safeSmartQuoteReason(
        stakeRes.status === "rejected" ? stakeRes.reason : null,
        "Cross-chain Ethereum market route is currently unavailable.",
        [BaseQuoteUnavailable],
      ),
      expectedOut: 0n,
      minOut: 0n,
      outputDecimals: 18,
      outputSymbol: "sUSDfr",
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

  if (includeMint) {
    if (mintQuote) {
      // mintQuote.expectedBaseShares18 was already quoted from netUsdc = amountUsdc - maxFeeUsdc.
      const grossOutUsd18 = sharesToUsd18(mintQuote.expectedBaseShares18, refSharePrice18);
      const nativeFeeUsd18 = nativeFeeToUsd18(mintQuote.returnNativeFeeWei, DEFAULT_NATIVE_USD_18.ETH);
      const maxFeeUsd18 = normalizeTo18(mintQuote.maxFeeUsdc, BASE_BRIDGE.usdcDecimals);
      const feeUsd18 = nativeFeeUsd18 + maxFeeUsd18;
      candidates.push({
        venue: "mint",
        label: "CCTP V2 → 1:1 Primary Mint (Allowlisted)",
        speed: "async",
        speedLabel: finality === "fast" ? "2-step (Base → ETH) · ~2-5 min" : "2-step (Base → ETH) · ~15-20 min",
        available: true,
        expectedOut: mintQuote.expectedBaseShares18,
        minOut: mintQuote.minimumBaseShares18,
        outputDecimals: 18,
        outputSymbol: "sUSDfr",
        grossOutUsd18,
        nativeFeeWei: mintQuote.returnNativeFeeWei,
        nativeSymbol: "ETH",
        feeUsd18,
        feeAlreadyInGrossUsd18: maxFeeUsd18,
        netOutUsd18: grossOutUsd18 > nativeFeeUsd18 ? grossOutUsd18 - nativeFeeUsd18 : 0n,
        priceImpactBps: computePriceImpactBps(grossOutUsd18, fairInputUsd18),
        poolLiquidityUsd18: null,
        depthUtilizationBps: null,
      });
    } else {
      candidates.push({
        venue: "mint",
        label: "CCTP V2 → 1:1 Primary Mint (Allowlisted)",
        speed: "async",
        speedLabel: finality === "fast" ? "2-step (Base → ETH) · ~2-5 min" : "2-step (Base → ETH) · ~15-20 min",
        available: false,
        unavailableReason: safeSmartQuoteReason(
          mintRes.status === "rejected" ? mintRes.reason : null,
          "1:1 primary mint route is unavailable for this wallet.",
          [BaseQuoteUnavailable],
        ),
        expectedOut: 0n,
        minOut: 0n,
        outputDecimals: 18,
        outputSymbol: "sUSDfr",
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

  const ranking = rankSmartRoutes(candidates, "buy");
  return new Response(
    bridgeJson({
      ok: true,
      ranking,
      quotes: {curve: curveQuote, stake: stakeQuote, mint: mintQuote},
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
