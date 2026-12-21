import {NextResponse} from "next/server";
import {getAddress, isAddress, type Address} from "viem";
import {checkBridgeRouteRateLimit} from "@/lib/baseFeatures.server";
import {EXPECTED_CHAIN} from "@/lib/chain";
import {
  EcvChainMismatchError,
  ecvMethodNotAllowed,
  ECV_RESPONSE_HEADERS,
  fetchCowMainnetQuote,
  MULTICALL3_ADDRESS,
  parseStrictPositiveBigIntParam,
  resolveValidatedRpcCandidates,
  withEcvRpcFailover,
  type CowQuoteResult,
} from "@/lib/ecvRpc.server";
import {
  BEST_EXECUTION_ROUTER_ABI,
  EQUITY_CARRY_ORACLE_ABI,
  EQUITY_CARRY_VAULT_ABI,
  evaluateLiveEquityQuote,
  MORPHO_BLUE_READ_ABI,
  resolveEquityCarryVaults,
} from "@/lib/equityCarryVault";
import {rpcProxyOriginAllowed} from "@/lib/rpcProxy.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const SAMPLE_QUOTE_USDC = 686_000_000n; // $686 (70% LTV on a $1,000 sample deposit)
const MIN_QUOTE_USDC = 10_000_000n; // $10
const MAX_QUOTE_USDC = 10_000_000_000_000n; // $10M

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
  const normalized = getAddress(vaultParam).toLowerCase();
  return configuredVaults.find((v) => v.address.toLowerCase() === normalized) ?? null;
}

export async function GET(request: Request): Promise<Response> {
  const configuredVaults = resolveEquityCarryVaults();
  if (configuredVaults.length === 0) {
    return NextResponse.json({error: "not_found"}, {status: 404, headers: ECV_RESPONSE_HEADERS});
  }

  if (!rpcProxyOriginAllowed(request)) {
    return NextResponse.json({error: "origin_forbidden"}, {status: 403, headers: ECV_RESPONSE_HEADERS});
  }

  const limited = checkBridgeRouteRateLimit(request, "equity-carry-quote", 20);
  if (limited) return limited;

  const url = new URL(request.url);
  const vaultParam = url.searchParams.get("vault")?.trim() ?? null;
  const selectedVault = selectVaultFromParam(configuredVaults, vaultParam);
  if (!selectedVault) {
    return NextResponse.json({error: "invalid_vault"}, {status: 400, headers: ECV_RESPONSE_HEADERS});
  }

  const requestedUsdc = parseStrictPositiveBigIntParam(
    url.searchParams.get("usdc"),
    MIN_QUOTE_USDC,
    MAX_QUOTE_USDC,
  );
  if (requestedUsdc === "invalid") {
    return NextResponse.json({error: "invalid_usdc"}, {status: 400, headers: ECV_RESPONSE_HEADERS});
  }

  if (resolveValidatedRpcCandidates().length === 0) {
    return NextResponse.json({error: "rpc_unavailable"}, {status: 503, headers: ECV_RESPONSE_HEADERS});
  }

  const vaultAddress = selectedVault.address;

  try {
    const payload = await withEcvRpcFailover({
      timeoutMs: 7_500,
      totalBudgetMs: 11_000,
      signal: request.signal,
      run: async (client) => {
        // Pin a single consistent blockNumber across all Multicall3 rounds to prevent cross-block tearing
        const blockNumber = await client.getBlockNumber();

        const batch1 = await client.multicall({
          blockNumber,
          multicallAddress: MULTICALL3_ADDRESS,
          allowFailure: true,
          contracts: [
            {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "symbol"},
            {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "usdc"},
            {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "targetAsset"},
            {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "oracle"},
            {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "router"},
            {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "cowOrderEscrow"},
            {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "riskConfig"},
            {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "trackedPositions"},
          ],
        });

        if (
          batch1[0].status !== "success" ||
          batch1[1].status !== "success" ||
          batch1[2].status !== "success" ||
          batch1[3].status !== "success" ||
          batch1[4].status !== "success" ||
          batch1[6].status !== "success" ||
          batch1[7].status !== "success"
        ) {
          return {status: 502 as const, body: {error: "vault_read_failed"}};
        }

        const symbol = batch1[0].result;
        const usdcAddr = getAddress(batch1[1].result);
        const targetAddr = getAddress(batch1[2].result);
        const oracleAddr = getAddress(batch1[3].result);
        const routerAddr = getAddress(batch1[4].result);
        const cowEscrowReadFailed = batch1[5].status !== "success";
        const rawEscrow = batch1[5].status === "success" ? batch1[5].result : null;
        const cowEscrow: Address | null =
          rawEscrow && rawEscrow.toLowerCase() !== ZERO_ADDRESS ? getAddress(rawEscrow) : null;
        const riskCfg = batch1[6].result;
        const targetLtvBps = Number(riskCfg[0]);
        const maxSlippageBps = Number(riskCfg[5]);
        const trackedMorphoCollateralShares = batch1[7].result[0];

        const runCowQuote = (amountUsdc: bigint): Promise<CowQuoteResult> => {
          if (cowEscrowReadFailed) {
            return Promise.resolve({buyAmount: 0n, feeAmount: 0n, error: "CoW escrow read failed"});
          }
          if (EXPECTED_CHAIN.id !== 1) {
            return Promise.resolve({
              buyAmount: 0n,
              feeAmount: 0n,
              error: "CoW live quote available on Ethereum mainnet only",
            });
          }
          if (!cowEscrow) {
            return Promise.resolve({buyAmount: 0n, feeAmount: 0n, error: "CoW escrow not configured"});
          }
          return fetchCowMainnetQuote({
            sellToken: usdcAddr,
            buyToken: targetAddr,
            escrow: cowEscrow,
            sellAmountBeforeFee: amountUsdc,
            signal: request.signal,
          });
        };

        let targetDecimals: number;
        let targetPriceWad: bigint;
        let quoteUsdc: bigint;
        let quoteSizeReason: "custom" | "pending_sleeve" | "sample";
        let availableMorphoUsdc: bigint | null = null;
        let dexOut = 0n;
        let dexError: string | null = null;
        let cowQuoteRes: CowQuoteResult;

        if (requestedUsdc !== null) {
          // Fast path: custom size skips Morpho sizing calls and merges oracle + DEX quote into 1 Multicall3 alongside CoW
          quoteUsdc = requestedUsdc;
          quoteSizeReason = "custom";
          const [oracleAndDexBatch, cowRes] = await Promise.all([
            client.multicall({
              blockNumber,
              multicallAddress: MULTICALL3_ADDRESS,
              allowFailure: true,
              contracts: [
                {address: oracleAddr, abi: EQUITY_CARRY_ORACLE_ABI, functionName: "targetDecimals"},
                {address: oracleAddr, abi: EQUITY_CARRY_ORACLE_ABI, functionName: "targetPriceWad"},
                {
                  address: routerAddr,
                  abi: BEST_EXECUTION_ROUTER_ABI,
                  functionName: "quoteBestTargetBuy",
                  args: [quoteUsdc, []],
                },
              ],
            }),
            runCowQuote(quoteUsdc),
          ]);

          if (
            oracleAndDexBatch[0].status !== "success" ||
            oracleAndDexBatch[1].status !== "success" ||
            oracleAndDexBatch[1].result <= 0n
          ) {
            return {status: 502 as const, body: {error: "oracle_unavailable"}};
          }
          targetDecimals = Number(oracleAndDexBatch[0].result);
          targetPriceWad = oracleAndDexBatch[1].result;
          if (oracleAndDexBatch[2].status === "success") {
            dexOut = oracleAndDexBatch[2].result[2];
            dexError = null;
          } else {
            dexOut = 0n;
            dexError = "DEX quote unavailable";
          }
          cowQuoteRes = cowRes;
        } else {
          // Default sizing: conservative min(live, tracked) collateral against target LTV & live Morpho availability
          const batch2 = await client.multicall({
            blockNumber,
            multicallAddress: MULTICALL3_ADDRESS,
            allowFailure: true,
            contracts: [
              {address: oracleAddr, abi: EQUITY_CARRY_ORACLE_ABI, functionName: "targetDecimals"},
              {address: oracleAddr, abi: EQUITY_CARRY_ORACLE_ABI, functionName: "targetPriceWad"},
              {address: oracleAddr, abi: EQUITY_CARRY_ORACLE_ABI, functionName: "morphoPositionHealth", args: [vaultAddress]},
              {address: oracleAddr, abi: EQUITY_CARRY_ORACLE_ABI, functionName: "susdfrToUsdc", args: [trackedMorphoCollateralShares]},
              {address: oracleAddr, abi: EQUITY_CARRY_ORACLE_ABI, functionName: "morpho"},
              {address: oracleAddr, abi: EQUITY_CARRY_ORACLE_ABI, functionName: "morphoMarketId"},
            ],
          });

          if (batch2[0].status !== "success" || batch2[1].status !== "success" || batch2[1].result <= 0n) {
            return {status: 502 as const, body: {error: "oracle_unavailable"}};
          }
          targetDecimals = Number(batch2[0].result);
          targetPriceWad = batch2[1].result;
          const health = batch2[2].status === "success" ? batch2[2].result : null;
          const trackedCollUsdc = batch2[3].status === "success" ? batch2[3].result : null;

          quoteUsdc = SAMPLE_QUOTE_USDC;
          quoteSizeReason = "sample";

          if (health) {
            const conservativeCollUsdc =
              trackedCollUsdc !== null && trackedCollUsdc < health[0] ? trackedCollUsdc : health[0];
            const debtUsdc = health[1];
            const targetDebt = (conservativeCollUsdc * BigInt(targetLtvBps)) / 10_000n;
            let gap = targetDebt > debtUsdc ? targetDebt - debtUsdc : 0n;

            if (batch2[4].status === "success" && batch2[5].status === "success") {
              // Use Multicall3 allowFailure so EVM reverts are handled cleanly while RPC transport errors trigger failover
              const [marketEntry] = await client.multicall({
                blockNumber,
                multicallAddress: MULTICALL3_ADDRESS,
                allowFailure: true,
                contracts: [
                  {
                    address: batch2[4].result,
                    abi: MORPHO_BLUE_READ_ABI,
                    functionName: "market",
                    args: [batch2[5].result],
                  },
                ],
              });
              if (marketEntry?.status === "success") {
                const marketRes = marketEntry.result;
                const avail =
                  marketRes.totalSupplyAssets > marketRes.totalBorrowAssets
                    ? marketRes.totalSupplyAssets - marketRes.totalBorrowAssets
                    : 0n;
                availableMorphoUsdc = avail;
                // Cap unconditionally even when avail === 0n so zero-liquidity state falls back consistently
                if (gap > avail) gap = avail;
              }
            }
            if (gap >= MIN_QUOTE_USDC) {
              quoteUsdc = gap > MAX_QUOTE_USDC ? MAX_QUOTE_USDC : gap;
              quoteSizeReason = "pending_sleeve";
            }
          }

          const [[dexEntry], cowRes] = await Promise.all([
            client.multicall({
              blockNumber,
              multicallAddress: MULTICALL3_ADDRESS,
              allowFailure: true,
              contracts: [
                {
                  address: routerAddr,
                  abi: BEST_EXECUTION_ROUTER_ABI,
                  functionName: "quoteBestTargetBuy",
                  args: [quoteUsdc, []],
                },
              ],
            }),
            runCowQuote(quoteUsdc),
          ]);
          if (dexEntry?.status === "success") {
            dexOut = dexEntry.result[2];
            dexError = null;
          } else {
            dexOut = 0n;
            dexError = "DEX quote unavailable";
          }
          cowQuoteRes = cowRes;
        }

        const evaluation = evaluateLiveEquityQuote({
          quoteUsdc,
          targetPriceWad,
          targetDecimals,
          maxSlippageBps,
          dexOut,
          cowOut: cowQuoteRes.buyAmount,
        });

        return {
          status: 200 as const,
          body: {
            vaultAddress,
            symbol,
            blockNumber: blockNumber.toString(),
            quoteUsdc: quoteUsdc.toString(),
            quoteSizeReason,
            availableMorphoUsdc: availableMorphoUsdc !== null ? availableMorphoUsdc.toString() : null,
            targetDecimals,
            oraclePriceWad: targetPriceWad.toString(),
            maxSlippageBps,
            expectedTargetAtOracle: evaluation.expectedTargetAtOracle.toString(),
            bestVenue: evaluation.bestVenue,
            bestOut: evaluation.bestOut.toString(),
            bestImpliedPriceWad:
              evaluation.bestImpliedPriceWad !== null ? evaluation.bestImpliedPriceWad.toString() : null,
            bestSlippageBps: evaluation.bestSlippageBps,
            withinShield: evaluation.withinShield,
            dexOut: evaluation.dex.out.toString(),
            dexImpliedPriceWad:
              evaluation.dex.impliedPriceWad !== null ? evaluation.dex.impliedPriceWad.toString() : null,
            dexSlippageBps: evaluation.dex.slippageBps,
            dexError,
            cowOut: evaluation.cow.out.toString(),
            cowFeeUsdc: cowQuoteRes.feeAmount.toString(),
            cowImpliedPriceWad:
              evaluation.cow.impliedPriceWad !== null ? evaluation.cow.impliedPriceWad.toString() : null,
            cowSlippageBps: evaluation.cow.slippageBps,
            cowError: cowQuoteRes.error,
            quotedAtIso: new Date().toISOString(),
          },
        };
      },
    });

    return NextResponse.json(payload.body, {status: payload.status, headers: ECV_RESPONSE_HEADERS});
  } catch (err) {
    if (err instanceof EcvChainMismatchError) {
      return NextResponse.json({error: "chain_mismatch"}, {status: 502, headers: ECV_RESPONSE_HEADERS});
    }
    if (!request.signal.aborted) {
      console.error("[equity-carry/quote] quote_failed");
    }
    return NextResponse.json({error: "quote_failed"}, {status: 502, headers: ECV_RESPONSE_HEADERS});
  }
}
