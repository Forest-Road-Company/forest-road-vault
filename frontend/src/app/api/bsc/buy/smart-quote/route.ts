/**
 * Smart multi-venue quote comparison for BNB Chain purchases:
 * compares Native BSC Curve Pool (instant, when configured & asset matches) vs
 * Stargate -> Ethereum Uniswap v4 Direct (`direct`) vs Stargate -> ETH USDfr + Stake (`stake`)
 * vs optional 1:1 Primary Mint (`mint`) in parallel and ranks by net USD efficiency after bridge fees.
 */
import {basePostMethodNotAllowed, checkBridgeRouteRateLimit} from "@/lib/baseFeatures.server";
import {BRIDGE_VIEW_ABI, address, bridgeContext, sourceAmountStep, sourceAsset, uint, type BscAsset} from "@/lib/bscBridge";
import {bridgePurchaseAvailability} from "@/lib/bscBridgeAvailability";
import {BRIDGE_RESPONSE_HEADERS, bridgeClients, bridgeReader, loadBscBuyConfig, readBridgeBody} from "@/lib/bscBuy.server";
import {bridgeJson, prepareBscBuy, type BscBuyQuote} from "@/lib/bscBuyQuote";
import {loadBscCurvePoolConfig} from "@/lib/bscFeatures.server";
import {prepareBscPrimaryMint, PrimaryMintUnavailable} from "@/lib/bscPrimaryQuote";
import {bscRouteGuard} from "@/lib/bscRouteGuard.server";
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
import {CurveQuoteUnavailable, prepareCurveSwapQuote, type CurvePoolDescriptor, type CurveSwapQuote} from "@/lib/curvePoolQuote";
import {deduplicateBridgeReader} from "@/lib/dedupBridgeReader.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(request: Request) {
  let config: ReturnType<typeof loadBscBuyConfig>;
  try {
    config = loadBscBuyConfig();
  } catch {
    return Response.json(
      {ok: false, message: "BSC purchases are not available in this deployment."},
      {status: 503, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }
  const availability = bridgePurchaseAvailability(config.bindings.profile);
  if (!availability.available) {
    return Response.json({ok: false, message: availability.message}, {status: 503, headers: BRIDGE_RESPONSE_HEADERS});
  }
  const refused = bscRouteGuard(request);
  if (refused) return refused;
  const limited = checkBridgeRouteRateLimit(request, "bsc-buy-smart-quote", 30);
  if (limited) return limited;

  let account: ReturnType<typeof address>;
  let asset: BscAsset;
  let amount: bigint;
  let slippageBps: bigint;
  let includeMint: boolean;
  try {
    const raw = await readBridgeBody(request);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid request.");
    const v = raw as Record<string, unknown>;
    if (v.asset !== "USDC" && v.asset !== "USDT") throw new Error("Unsupported source asset.");
    asset = v.asset;
    account = address(v.account, "account");
    amount = uint(v.amount, "amount");
    const step = sourceAmountStep(asset);
    if (amount < step || amount / step >= 1n << 64n) throw new Error("Amount outside bridge precision.");
    slippageBps = uint(v.slippageBps, "slippage", 16);
    if (slippageBps < 5n || slippageBps > 300n) throw new Error("Slippage out of bounds.");
    includeMint = v.includeMint === true && Boolean(config.primaryPolicy);
  } catch {
    return Response.json(
      {ok: false, message: "Invalid BSC smart buy quote request."},
      {status: 400, headers: BRIDGE_RESPONSE_HEADERS},
    );
  }

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(25_000)]);
  const clients = bridgeClients(config, signal);
  const ethReader = deduplicateBridgeReader(bridgeReader(clients.ethereum));
  const bscReader = deduplicateBridgeReader(bridgeReader(clients.bsc));

  let curveConfig: ReturnType<typeof loadBscCurvePoolConfig> = null;
  try {
    curveConfig = loadBscCurvePoolConfig(process.env, config.bindings);
  } catch {
    curveConfig = null;
  }

  const curveDescriptor: CurvePoolDescriptor | null =
    curveConfig && curveConfig.stableAsset === asset
      ? {
          chainId: 56,
          pool: curveConfig.pool,
          poolCodeHash: curveConfig.poolCodeHash,
          adapter: curveConfig.adapter,
          adapterCodeHash: curveConfig.adapterCodeHash,
          stableToken: curveConfig.stableToken,
          stableDecimals: sourceAsset(asset).decimals,
          stableSymbol: asset,
          susdfrToken: config.bindings.oft,
          susdfrDecimals: 18,
          stableIndex: curveConfig.stableIndex,
          susdfrIndex: curveConfig.susdfrIndex,
        }
      : null;

  const [curveRes, directRes, stakeRes, mintRes] = await Promise.allSettled([
    curveDescriptor
      ? prepareCurveSwapQuote(curveDescriptor, {account, direction: "buy", amountIn: amount, slippageBps}, bscReader)
      : Promise.resolve(null),
    prepareBscBuy(config.bindings, {account, asset, route: "direct", amount, slippageBps}, ethReader, bscReader),
    prepareBscBuy(config.bindings, {account, asset, route: "stake", amount, slippageBps}, ethReader, bscReader),
    includeMint
      ? prepareBscPrimaryMint(
          config.bindings,
          {account, asset, route: "mint", amount, slippageBps},
          ethReader,
          bscReader,
          config.primaryPolicy,
        )
      : Promise.resolve(null),
  ]);

  const curveQuote: CurveSwapQuote | null = curveRes.status === "fulfilled" ? curveRes.value : null;
  const directQuote: BscBuyQuote | null = directRes.status === "fulfilled" ? directRes.value : null;
  const stakeQuote: BscBuyQuote | null = stakeRes.status === "fulfilled" ? stakeRes.value : null;
  const mintQuote: BscBuyQuote | null = mintRes.status === "fulfilled" ? mintRes.value : null;

  let refSharePrice18 = curveQuote?.oracleRate18 ?? 0n;
  if (refSharePrice18 === 0n) {
    const refBlock = directQuote?.ethereumBlock.number ?? stakeQuote?.ethereumBlock.number ?? mintQuote?.ethereumBlock.number;
    if (refBlock !== undefined) {
      try {
        refSharePrice18 = await ethReader.read<bigint>(bridgeContext(config.bindings).vault, BRIDGE_VIEW_ABI, "convertToAssets", [10n ** 24n], refBlock);
      } catch {
        refSharePrice18 = 10n ** 18n;
      }
    } else {
      refSharePrice18 = 10n ** 18n;
    }
  }
  const fairInputUsd18 = normalizeTo18(amount, sourceAsset(asset).decimals);
  const candidates: SmartRouteCandidate[] = [];

  if (curveConfig) {
    if (curveConfig.stableAsset !== asset) {
      candidates.push({
        venue: "curve",
        label: `BSC Curve Pool (sUSDfr/${curveConfig.stableAsset})`,
        speed: "instant",
        speedLabel: "Instant · 1 tx on BNB Chain",
        available: false,
        unavailableReason: `Native BSC Curve pool trades ${curveConfig.stableAsset}/sUSDfr. Switch input asset to ${curveConfig.stableAsset} for instant swaps.`,
        expectedOut: 0n,
        minOut: 0n,
        outputDecimals: 18,
        outputSymbol: "sUSDfr",
        grossOutUsd18: 0n,
        nativeFeeWei: 0n,
        nativeSymbol: "BNB",
        feeUsd18: 0n,
        netOutUsd18: 0n,
        priceImpactBps: null,
        poolLiquidityUsd18: null,
        depthUtilizationBps: null,
      });
    } else if (curveQuote) {
      const grossOutUsd18 = sharesToUsd18(curveQuote.expectedOut, refSharePrice18);
      candidates.push({
        venue: "curve",
        label: `BSC Curve Pool (sUSDfr/${curveConfig.stableAsset})`,
        speed: "instant",
        speedLabel: "Instant · 1 tx on BNB Chain",
        available: true,
        expectedOut: curveQuote.expectedOut,
        minOut: curveQuote.minOut,
        outputDecimals: 18,
        outputSymbol: "sUSDfr",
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
        label: `BSC Curve Pool (sUSDfr/${curveConfig.stableAsset})`,
        speed: "instant",
        speedLabel: "Instant · 1 tx on BNB Chain",
        available: false,
        unavailableReason: safeSmartQuoteReason(
          curveRes.status === "rejected" ? curveRes.reason : null,
          "Local BSC Curve pool quote is currently unavailable.",
          [CurveQuoteUnavailable],
        ),
        expectedOut: 0n,
        minOut: 0n,
        outputDecimals: 18,
        outputSymbol: "sUSDfr",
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

  const pushStargate = (
    venue: "direct" | "stake" | "mint",
    label: string,
    q: BscBuyQuote | null,
    res: PromiseSettledResult<BscBuyQuote | null>,
    fallback: string,
  ) => {
    if (q) {
      const grossOutUsd18 = sharesToUsd18(q.expectedBscShares, refSharePrice18);
      const feeUsd18 = nativeFeeToUsd18(q.nativeFee, DEFAULT_NATIVE_USD_18.BNB);
      candidates.push({
        venue,
        label,
        speed: "async",
        speedLabel: "Cross-chain · ~2-5 min",
        available: true,
        expectedOut: q.expectedBscShares,
        minOut: q.minimumBscShares,
        outputDecimals: 18,
        outputSymbol: "sUSDfr",
        grossOutUsd18,
        nativeFeeWei: q.nativeFee,
        nativeSymbol: "BNB",
        feeUsd18,
        netOutUsd18: grossOutUsd18 > feeUsd18 ? grossOutUsd18 - feeUsd18 : 0n,
        priceImpactBps: computePriceImpactBps(grossOutUsd18, fairInputUsd18),
        poolLiquidityUsd18: null,
        depthUtilizationBps: null,
      });
    } else {
      candidates.push({
        venue,
        label,
        speed: "async",
        speedLabel: "Cross-chain · ~2-5 min",
        available: false,
        unavailableReason: safeSmartQuoteReason(
          res.status === "rejected" ? res.reason : null,
          fallback,
          [PrimaryMintUnavailable],
        ),
        expectedOut: 0n,
        minOut: 0n,
        outputDecimals: 18,
        outputSymbol: "sUSDfr",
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
  };

  pushStargate("direct", "Stargate → ETH Market (Direct sUSDfr)", directQuote, directRes, "Cross-chain direct route is currently unavailable.");
  pushStargate("stake", "Stargate → ETH Market (USDfr + Stake)", stakeQuote, stakeRes, "Cross-chain stake route is currently unavailable.");
  if (includeMint) {
    pushStargate("mint", "Stargate → 1:1 Primary Mint (Allowlisted)", mintQuote, mintRes, "1:1 primary mint route is unavailable for this wallet.");
  }

  const ranking = rankSmartRoutes(candidates, "buy");
  return new Response(
    bridgeJson({
      ok: true,
      ranking,
      quotes: {curve: curveQuote, direct: directQuote, stake: stakeQuote, mint: mintQuote},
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
