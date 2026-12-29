import {NextResponse} from "next/server";
import {decodeFunctionResult, encodeFunctionData, isAddress, multicall3Abi, parseAbi, type Hex} from "viem";
import {checkBridgeRouteRateLimit} from "@/lib/baseFeatures.server";
import {EXPECTED_CHAIN} from "@/lib/chain";
import {
  EcvChainMismatchError,
  ecvMethodNotAllowed,
  ECV_RESPONSE_HEADERS,
  MULTICALL3_ADDRESS,
  resolveValidatedRpcCandidates,
  withCachedDiscountQuote,
  withEcvRpcFailover,
} from "@/lib/ecvRpc.server";
import {
  computeDiscountSwapMinOut,
  decodeEquityCarryCustomError,
  EQUITY_CARRY_DISCOUNT_HOOK_ABI,
  EQUITY_CARRY_DISCOUNT_ROUTER_ABI,
  INT128_MAX,
  resolveEquityCarryVaults,
} from "@/lib/equityCarryVault";
import {rpcProxyOriginAllowed} from "@/lib/rpcProxy.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

const MULTICALL3_META_ABI = parseAbi([
  "function getBlockNumber() view returns (uint256)",
  "function getCurrentBlockTimestamp() view returns (uint256)",
]);
const GET_BLOCK_NUMBER_CALLDATA = encodeFunctionData({
  abi: MULTICALL3_META_ABI,
  functionName: "getBlockNumber",
});
const GET_BLOCK_TIMESTAMP_CALLDATA = encodeFunctionData({
  abi: MULTICALL3_META_ABI,
  functionName: "getCurrentBlockTimestamp",
});
const HOOK_CONFIG_CALLDATA = encodeFunctionData({
  abi: EQUITY_CARRY_DISCOUNT_HOOK_ABI,
  functionName: "config",
});
const HOOK_LIQUIDITY_CALLDATA = encodeFunctionData({
  abi: EQUITY_CARRY_DISCOUNT_HOOK_ABI,
  functionName: "availableLiquidity",
});

export function POST(): Response {
  return ecvMethodNotAllowed();
}
export function PUT(): Response {
  return ecvMethodNotAllowed();
}
export function PATCH(): Response {
  return ecvMethodNotAllowed();
}
export function DELETE(): Response {
  return ecvMethodNotAllowed();
}
export function OPTIONS(): Response {
  return ecvMethodNotAllowed();
}
export function HEAD(): Response {
  return ecvMethodNotAllowed();
}

function selectVaultFromParam(
  configuredVaults: ReturnType<typeof resolveEquityCarryVaults>,
  vaultParam: string | null,
): (typeof configuredVaults)[number] | null {
  if (vaultParam === null || vaultParam === "") return configuredVaults[0]!;
  const lower = vaultParam.toLowerCase();
  const bySymbol = configuredVaults.find(
    (v) => v.id.toLowerCase() === lower || v.symbol.toLowerCase() === lower,
  );
  if (bySymbol) return bySymbol;
  if (!isAddress(vaultParam, {strict: false})) return null;
  return configuredVaults.find((v) => v.address.toLowerCase() === lower) ?? null;
}

/**
 * Parses a positive base-10 integer up to `INT128_MAX` (39 digits max, preventing BigInt parse DoS
 * while supporting 18-decimal share amounts such as `100e18` or `50_000e18`).
 */
function parsePositiveInt128Param(raw: string | null): bigint | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^[1-9]\d{0,38}$/.test(trimmed)) return null;
  const value = BigInt(trimmed);
  if (value <= 0n || value > INT128_MAX) return null;
  return value;
}

export async function GET(request: Request): Promise<Response> {
  const configuredVaults = resolveEquityCarryVaults(undefined, EXPECTED_CHAIN.id);
  if (configuredVaults.length === 0) {
    return NextResponse.json({error: "not_found"}, {status: 404, headers: ECV_RESPONSE_HEADERS});
  }

  if (!rpcProxyOriginAllowed(request)) {
    return NextResponse.json({error: "origin_forbidden"}, {status: 403, headers: ECV_RESPONSE_HEADERS});
  }

  const limited = checkBridgeRouteRateLimit(request, "equity-carry-discount-quote", 60);
  if (limited) return limited;

  const url = new URL(request.url);
  const vaultParam = url.searchParams.get("vault")?.trim() ?? null;
  const selectedVault = selectVaultFromParam(configuredVaults, vaultParam);
  if (!selectedVault) {
    return NextResponse.json({error: "invalid_vault"}, {status: 400, headers: ECV_RESPONSE_HEADERS});
  }

  const hookAddress = selectedVault.discountHookAddress ?? null;
  const routerAddress = selectedVault.discountRouterAddress ?? null;
  if (!hookAddress || !routerAddress) {
    return NextResponse.json({error: "discount_hook_unavailable"}, {status: 404, headers: ECV_RESPONSE_HEADERS});
  }

  const rawSide = (url.searchParams.get("side") ?? "").trim().toLowerCase();
  if (rawSide !== "sell" && rawSide !== "buy") {
    return NextResponse.json({error: "invalid_side"}, {status: 400, headers: ECV_RESPONSE_HEADERS});
  }
  const side: "sell" | "buy" = rawSide;

  const amountIn = parsePositiveInt128Param(url.searchParams.get("amountIn"));
  if (amountIn === null) {
    return NextResponse.json({error: "invalid_amount"}, {status: 400, headers: ECV_RESPONSE_HEADERS});
  }

  const bypassCache = url.searchParams.get("fresh") === "1";

  if (resolveValidatedRpcCandidates().length === 0) {
    return NextResponse.json({error: "rpc_unavailable"}, {status: 503, headers: ECV_RESPONSE_HEADERS});
  }

  const cacheKey = `${EXPECTED_CHAIN.id}:${selectedVault.address.toLowerCase()}:${hookAddress.toLowerCase()}:${routerAddress.toLowerCase()}:${side}:${amountIn.toString()}`;
  const isAuthorizedCalldata = encodeFunctionData({
    abi: EQUITY_CARRY_DISCOUNT_ROUTER_ABI,
    functionName: "isHookAuthorized",
    args: [hookAddress],
  });
  const quoteCalldata =
    side === "sell"
      ? encodeFunctionData({
          abi: EQUITY_CARRY_DISCOUNT_HOOK_ABI,
          functionName: "quoteSellShares",
          args: [amountIn],
        })
      : encodeFunctionData({
          abi: EQUITY_CARRY_DISCOUNT_HOOK_ABI,
          functionName: "quoteBuyShares",
          args: [amountIn],
        });

  try {
    const result = await withCachedDiscountQuote({
      cacheKey,
      bypassCache,
      signal: request.signal,
      compute: () =>
        withEcvRpcFailover({
          timeoutMs: 7_500,
          totalBudgetMs: 11_000,
          // Keep shared in-flight work signal-isolated when cacheable so one caller disconnecting
          // never aborts coalesced siblings; honor caller signal directly when bypassCache is set.
          signal: bypassCache ? request.signal : undefined,
          run: async (client) => {
            // Single atomic Multicall3.aggregate3 call: folds blockNumber + blockTimestamp + hook telemetry
            // + live quote into 1 RPC round-trip (eliminates cross-replica "header not found" and ensures
            // outer HTTP/timeout transport errors throw directly into `withEcvRpcFailover`).
            const rawResults = (await client.readContract({
              address: MULTICALL3_ADDRESS,
              abi: multicall3Abi,
              functionName: "aggregate3",
              blockTag: "latest",
              args: [
                [
                  {target: MULTICALL3_ADDRESS, allowFailure: false, callData: GET_BLOCK_NUMBER_CALLDATA},
                  {target: MULTICALL3_ADDRESS, allowFailure: false, callData: GET_BLOCK_TIMESTAMP_CALLDATA},
                  {target: hookAddress, allowFailure: true, callData: HOOK_CONFIG_CALLDATA},
                  {target: hookAddress, allowFailure: true, callData: HOOK_LIQUIDITY_CALLDATA},
                  {target: routerAddress, allowFailure: true, callData: isAuthorizedCalldata},
                  {target: hookAddress, allowFailure: true, callData: quoteCalldata},
                ],
              ],
            })) as readonly {success: boolean; returnData: Hex}[];

            const hasValidReturn = (entry?: {success: boolean; returnData: Hex}): entry is {success: true; returnData: Hex} =>
              Boolean(entry?.success && typeof entry.returnData === "string" && entry.returnData.length > 2);

            if (
              rawResults.length < 6 ||
              !hasValidReturn(rawResults[0]) ||
              !hasValidReturn(rawResults[1]) ||
              !hasValidReturn(rawResults[2]) ||
              !hasValidReturn(rawResults[3]) ||
              !hasValidReturn(rawResults[4])
            ) {
              return {status: 502 as const, body: {error: "quote_failed"}};
            }

            let blockNumber: bigint;
            let blockTimestamp: bigint;
            let cfg: {
              sellDiscountBps: number;
              resaleSpreadBps: number;
              resaleEnabled: boolean;
              paused: boolean;
              maxPrimaryFeedAge: bigint;
              mgmtFeeHaircutBps: number;
              vaultPerfFeeBps: number;
              dailyUsdcOutflowCap: bigint;
              maxSingleSwapUsdc: bigint;
              currentWindowOutflowUsdc: bigint;
              remainingDailyOutflowUsdc: bigint;
              totalUsdcOutflowLifetime: bigint;
              totalUsdcResaleInflowLifetime: bigint;
            };
            let usdcAvailable: bigint;
            let sharesAvailable: bigint;
            let authorized: boolean;
            try {
              blockNumber = decodeFunctionResult({
                abi: MULTICALL3_META_ABI,
                functionName: "getBlockNumber",
                data: rawResults[0].returnData,
              });
              blockTimestamp = decodeFunctionResult({
                abi: MULTICALL3_META_ABI,
                functionName: "getCurrentBlockTimestamp",
                data: rawResults[1].returnData,
              });
              cfg = decodeFunctionResult({
                abi: EQUITY_CARRY_DISCOUNT_HOOK_ABI,
                functionName: "config",
                data: rawResults[2].returnData,
              });
              [usdcAvailable, sharesAvailable] = decodeFunctionResult({
                abi: EQUITY_CARRY_DISCOUNT_HOOK_ABI,
                functionName: "availableLiquidity",
                data: rawResults[3].returnData,
              });
              authorized = Boolean(
                decodeFunctionResult({
                  abi: EQUITY_CARRY_DISCOUNT_ROUTER_ABI,
                  functionName: "isHookAuthorized",
                  data: rawResults[4].returnData,
                }),
              );
            } catch {
              // Deterministic ABI/no-code decode errors must return 502 without tripping global primary RPC cooldown.
              return {status: 502 as const, body: {error: "quote_failed"}};
            }
            const quoteEntry = rawResults[5]!;

            let executable = false;
            let amountOut = 0n;
            let minAmountOutDefault = 0n;
            let navPerShareWad: bigint | null = null;
            let impliedPriceWad: bigint | null = null;
            let errorCode: string | null = null;
            let reason: string | null = null;

            if (!authorized) {
              errorCode = "DiscountRouter_UnauthorizedHook";
              reason = "This instant liquidity pool is not currently authorized on the router.";
            } else if (quoteEntry.success) {
              if (typeof quoteEntry.returnData !== "string" || quoteEntry.returnData.length <= 2) {
                return {status: 502 as const, body: {error: "quote_failed"}};
              }
              let quotedOut: bigint;
              let quotedNavWad: bigint;
              try {
                [quotedOut, quotedNavWad] =
                  side === "sell"
                    ? decodeFunctionResult({
                        abi: EQUITY_CARRY_DISCOUNT_HOOK_ABI,
                        functionName: "quoteSellShares",
                        data: quoteEntry.returnData,
                      })
                    : decodeFunctionResult({
                        abi: EQUITY_CARRY_DISCOUNT_HOOK_ABI,
                        functionName: "quoteBuyShares",
                        data: quoteEntry.returnData,
                      });
              } catch {
                return {status: 502 as const, body: {error: "quote_failed"}};
              }
              navPerShareWad = quotedNavWad;
              if (quotedOut > 0n) {
                executable = true;
                amountOut = quotedOut;
                minAmountOutDefault = computeDiscountSwapMinOut(quotedOut, 50);
                const rawImplied =
                  side === "sell"
                    ? (quotedOut * 10n ** 30n) / amountIn
                    : (amountIn * 10n ** 30n) / quotedOut;
                impliedPriceWad = rawImplied > 0n ? rawImplied : null;
              } else {
                errorCode = "DiscountHook_ZeroOutput";
                reason = "Amount is too small to produce a non-zero output.";
              }
            } else {
              // Empty ("0x") or truncated (<4-byte selector) revert data indicates an abnormal EVM/replica
              // failure rather than a typed Hook circuit-breaker revert; return uncached 502.
              if (typeof quoteEntry.returnData !== "string" || quoteEntry.returnData.length < 10) {
                return {status: 502 as const, body: {error: "quote_failed"}};
              }
              const decoded = decodeEquityCarryCustomError({data: quoteEntry.returnData});
              if (decoded) {
                errorCode = decoded.errorName;
                reason = decoded.message;
              } else {
                errorCode = "QUOTE_REVERTED";
                reason = "Swap is currently unavailable on-chain (check pool status or try a smaller amount).";
              }
            }

            return {
              status: 200 as const,
              body: {
                vaultAddress: selectedVault.address,
                symbol: selectedVault.symbol,
                hookAddress,
                routerAddress,
                blockNumber: blockNumber.toString(),
                blockTimestamp: blockTimestamp.toString(),
                side,
                amountIn: amountIn.toString(),
                executable,
                amountOut: amountOut.toString(),
                minAmountOutDefault: minAmountOutDefault.toString(),
                navPerShareWad: navPerShareWad !== null ? navPerShareWad.toString() : null,
                impliedPriceWad: impliedPriceWad !== null ? impliedPriceWad.toString() : null,
                errorCode,
                reason,
                authorized,
                paused: Boolean(cfg.paused),
                resaleEnabled: Boolean(cfg.resaleEnabled),
                sellDiscountBps: Number(cfg.sellDiscountBps),
                resaleSpreadBps: Number(cfg.resaleSpreadBps),
                usdcAvailable: usdcAvailable.toString(),
                sharesAvailable: sharesAvailable.toString(),
                remainingDailyOutflowUsdc: cfg.remainingDailyOutflowUsdc.toString(),
                maxSingleSwapUsdc: cfg.maxSingleSwapUsdc.toString(),
                quotedAtIso: new Date().toISOString(),
              },
            };
          },
        }),
    });

    return NextResponse.json(result.body, {status: result.status, headers: ECV_RESPONSE_HEADERS});
  } catch (err) {
    if (err instanceof EcvChainMismatchError) {
      return NextResponse.json({error: "chain_mismatch"}, {status: 502, headers: ECV_RESPONSE_HEADERS});
    }
    if (!request.signal.aborted) {
      console.error("[equity-carry/discount-quote] quote_failed");
    }
    return NextResponse.json({error: "quote_failed"}, {status: 502, headers: ECV_RESPONSE_HEADERS});
  }
}
