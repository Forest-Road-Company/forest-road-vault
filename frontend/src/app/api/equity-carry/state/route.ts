import {NextResponse} from "next/server";
import {getAddress, isAddress, type Address, type Hex} from "viem";
import {checkBridgeRouteRateLimit} from "@/lib/baseFeatures.server";
import {
  EcvChainMismatchError,
  ecvMethodNotAllowed,
  ECV_RESPONSE_HEADERS,
  getCachedVaultStorageConfig,
  MULTICALL3_ADDRESS,
  parseStrictPositiveBigIntParam,
  raceWithSignal,
  resolveValidatedRpcCandidates,
  setCachedVaultStorageConfig,
  withEcvRpcFailover,
} from "@/lib/ecvRpc.server";
import {
  BEST_EXECUTION_ROUTER_ABI,
  COMPLIANCE_REGISTRY_READ_ABI,
  COW_ORDER_ESCROW_READ_ABI,
  ECV_FEE_CONFIG_SLOT,
  ECV_MIN_DEPOSIT_SLOT,
  ECV_MIN_FIRST_DEPOSIT_SLOT,
  EQUITY_CARRY_ORACLE_ABI,
  EQUITY_CARRY_VAULT_ABI,
  ERC20_APPROVE_ABI,
  MORPHO_BLUE_READ_ABI,
  resolveEquityCarryVaults,
} from "@/lib/equityCarryVault";
import {serveLiveVaultYield} from "@/lib/liveYield.server";
import {rpcProxyOriginAllowed} from "@/lib/rpcProxy.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 20;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const MAX_EPOCH_SCAN = 64;
const DEFAULT_QUOTE_USDC = 10_000_000_000n; // $10,000 display default
const MIN_QUOTE_USDC = 1n; // Any positive USDC amount (>= 1e-6)
const MAX_QUOTE_USDC = 100_000_000_000_000n; // $100M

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

export async function GET(request: Request): Promise<Response> {
  const configuredVaults = resolveEquityCarryVaults();
  if (configuredVaults.length === 0) {
    return NextResponse.json({error: "not_found"}, {status: 404, headers: ECV_RESPONSE_HEADERS});
  }

  if (!rpcProxyOriginAllowed(request)) {
    return NextResponse.json({error: "origin_forbidden"}, {status: 403, headers: ECV_RESPONSE_HEADERS});
  }

  const limited = checkBridgeRouteRateLimit(request, "equity-carry-state", 60);
  if (limited) return limited;

  if (resolveValidatedRpcCandidates().length === 0) {
    return NextResponse.json({error: "rpc_not_configured"}, {status: 503, headers: ECV_RESPONSE_HEADERS});
  }

  const url = new URL(request.url);
  const rawVaultParam = url.searchParams.get("vault")?.trim() ?? "";
  let selectedVault = configuredVaults[0]!;
  if (rawVaultParam) {
    const matched = configuredVaults.find(
      (v) =>
        v.address.toLowerCase() === rawVaultParam.toLowerCase() ||
        v.id.toLowerCase() === rawVaultParam.toLowerCase() ||
        v.symbol.toLowerCase() === rawVaultParam.toLowerCase(),
    );
    if (!matched) {
      return NextResponse.json({error: "invalid_vault"}, {status: 400, headers: ECV_RESPONSE_HEADERS});
    }
    selectedVault = matched;
  }
  const rawAccount = url.searchParams.get("account")?.trim() ?? "";
  let account: Address | null = null;
  if (rawAccount) {
    if (!isAddress(rawAccount)) {
      return NextResponse.json({error: "invalid_account"}, {status: 400, headers: ECV_RESPONSE_HEADERS});
    }
    account = getAddress(rawAccount);
  }

  const parsedQuoteSusdfr = parseStrictPositiveBigIntParam(
    url.searchParams.get("quoteSusdfrUsdc"),
    MIN_QUOTE_USDC,
    MAX_QUOTE_USDC,
  );
  const parsedQuoteTarget = parseStrictPositiveBigIntParam(
    url.searchParams.get("quoteTargetUsdc"),
    MIN_QUOTE_USDC,
    MAX_QUOTE_USDC,
  );
  const parsedDepBefore = parseStrictPositiveBigIntParam(url.searchParams.get("depBeforeEpoch"), 1n, 1_000_000n);
  const parsedRedBefore = parseStrictPositiveBigIntParam(url.searchParams.get("redBeforeEpoch"), 1n, 1_000_000n);
  if (
    parsedQuoteSusdfr === "invalid" ||
    parsedQuoteTarget === "invalid" ||
    parsedDepBefore === "invalid" ||
    parsedRedBefore === "invalid"
  ) {
    return NextResponse.json({error: "invalid_query_param"}, {status: 400, headers: ECV_RESPONSE_HEADERS});
  }
  const susdfrQuoteInputUsdc = parsedQuoteSusdfr ?? DEFAULT_QUOTE_USDC;
  const targetQuoteInputUsdc = parsedQuoteTarget ?? DEFAULT_QUOTE_USDC;

  const vaultAddress = selectedVault.address;

  // Launch cached live sUSDfr net APY immediately in parallel with vault RPC reads.
  // Bounded by a 2.5s soft timeout at await time so a slow primary archive RPC can never stall failover into a 504.
  const rawLiveYieldPromise: Promise<number | null> = serveLiveVaultYield()
    .then((liveYield) =>
      liveYield.answer.ok &&
      typeof liveYield.answer.netApyBps === "number" &&
      Number.isFinite(liveYield.answer.netApyBps)
        ? liveYield.answer.netApyBps
        : null,
    )
    .catch(() => null);
  const awaitBoundedLiveYield = async (): Promise<number | null> => {
    if (request.signal.aborted) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutP = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 2_500);
      });
      return await Promise.race([raceWithSignal(rawLiveYieldPromise, request.signal).catch(() => null), timeoutP]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  try {
    const result = await withEcvRpcFailover({
      timeoutMs: 10_000,
      totalBudgetMs: 15_000,
      signal: request.signal,
      run: async (client) => {
        // Pin a single consistent blockNumber + timestamp across all Multicall3 rounds to prevent cross-block state tearing
        const latestBlock = await client.getBlock({blockTag: "latest"});
        if (latestBlock.number === null) {
          return {status: 502 as const, body: {error: "vault_read_failed"}};
        }
        const blockNumber = latestBlock.number;
        const blockTimestamp = latestBlock.timestamp;

        // Launch 60s-cached ERC-7201 governance storage slot reads in parallel with Multicall3 batches (0 added RTT)
        const storageReadsPromise = (async () => {
          const cachedCfg = getCachedVaultStorageConfig(vaultAddress);
          if (cachedCfg) return cachedCfg;
          let minDepositUsdc = 100_000_000n;
          let minFirstDepositUsdc = 1_000_000_000n;
          let managementFeeBps = 50;
          let performanceFeeBps = 500;
          if (typeof client.getStorageAt === "function") {
            const [minDepRes, minFirstRes, feeCfgRes] = await Promise.allSettled([
              client.getStorageAt({address: vaultAddress, slot: ECV_MIN_DEPOSIT_SLOT, blockNumber}),
              client.getStorageAt({address: vaultAddress, slot: ECV_MIN_FIRST_DEPOSIT_SLOT, blockNumber}),
              client.getStorageAt({address: vaultAddress, slot: ECV_FEE_CONFIG_SLOT, blockNumber}),
            ]);
            const minDepRaw = minDepRes.status === "fulfilled" ? minDepRes.value : undefined;
            const minFirstRaw = minFirstRes.status === "fulfilled" ? minFirstRes.value : undefined;
            const feeCfgRaw = feeCfgRes.status === "fulfilled" ? feeCfgRes.value : undefined;
            if (minDepRaw && minDepRaw !== "0x") {
              const parsed = BigInt(minDepRaw);
              if (parsed > 0n) minDepositUsdc = parsed;
            }
            if (minFirstRaw && minFirstRaw !== "0x") {
              const parsed = BigInt(minFirstRaw);
              if (parsed > 0n) minFirstDepositUsdc = parsed;
            }
            if (feeCfgRaw && feeCfgRaw !== "0x") {
              const packed = BigInt(feeCfgRaw);
              const parsedMgmt = Number((packed >> 112n) & 0xffffn);
              const parsedPerf = Number((packed >> 128n) & 0xffffn);
              if (packed !== 0n && parsedMgmt <= 10_000 && parsedPerf <= 10_000) {
                managementFeeBps = parsedMgmt;
                performanceFeeBps = parsedPerf;
              }
            }
            if (
              minDepRes.status === "fulfilled" &&
              minFirstRes.status === "fulfilled" &&
              feeCfgRes.status === "fulfilled" &&
              minDepRaw !== undefined &&
              minFirstRaw !== undefined &&
              feeCfgRaw !== undefined
            ) {
              setCachedVaultStorageConfig(vaultAddress, {
                minDepositUsdc,
                minFirstDepositUsdc,
                managementFeeBps,
                performanceFeeBps,
              });
            }
          }
          return {minDepositUsdc, minFirstDepositUsdc, managementFeeBps, performanceFeeBps};
        })();

        // Batch 1: Core vault metadata & state via Multicall3 (NAV views allowFailure for stale-oracle resilience)
        const batch1 = await client.multicall({
          blockNumber,
          multicallAddress: MULTICALL3_ADDRESS,
          allowFailure: true,
          contracts: [
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "symbol"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "usdc"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "oracle"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "router"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "totalSupply"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "activeNetAssetValueUsdc"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "activeGrossAndDebtUsdc"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "activeIdleUsdc"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "navPerShareWad"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "highWaterMarkWad"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "tvlCapUsdc"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "depositsPaused"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "riskConfig"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "currentDepositEpoch"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "currentRedeemEpoch"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "OPERATOR_ROLE"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "trackedPositions"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "allowlistEnabled"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "compliance"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "cowOrderEscrow"},
      ],
    });

    if (
      batch1[0].status !== "success" ||
      batch1[1].status !== "success" ||
      batch1[2].status !== "success" ||
      batch1[3].status !== "success" ||
      batch1[4].status !== "success" ||
      batch1[7].status !== "success" ||
      batch1[9].status !== "success" ||
      batch1[10].status !== "success" ||
      batch1[11].status !== "success" ||
      batch1[12].status !== "success" ||
      batch1[13].status !== "success" ||
      batch1[14].status !== "success" ||
      batch1[15].status !== "success" ||
      batch1[16].status !== "success" ||
      batch1[17].status !== "success" ||
      batch1[18].status !== "success"
    ) {
      return {status: 502 as const, body: {error: "vault_read_failed"}};
    }

    const symbol = batch1[0].result;
    const usdcAddr = batch1[1].result;
    const oracleAddr = batch1[2].result;
    const routerAddr = batch1[3].result;
    const totalSupply = batch1[4].result;
    const activeNavUsdc = batch1[5].status === "success" ? batch1[5].result : null;
    const grossAndDebt = batch1[6].status === "success" ? batch1[6].result : null;
    const activeIdleUsdc = batch1[7].result;
    const navPerShareWad = batch1[8].status === "success" ? batch1[8].result : null;
    const highWaterMarkWad = batch1[9].result;
    const tvlCapUsdc = batch1[10].result;
    const depositsPaused = batch1[11].result;
    const riskCfg = batch1[12].result;
    const curDepEpoch = batch1[13].result;
    const curRedEpoch = batch1[14].result;
    const operatorRole = batch1[15].result;
    const trackedMorphoCollateralShares = batch1[16].result[0];
    const trackedIdleSusdfrShares = batch1[16].result[1];
    const trackedIdleUsdfr = batch1[16].result[2];
    const trackedTargetBalance = batch1[16].result[3];
    const trackedSusdfrShares = trackedMorphoCollateralShares + trackedIdleSusdfrShares;
    const allowlistEnabled = Boolean(batch1[17].result);
    const complianceAddr = batch1[18].result;
    const cowEscrowReadFailed = batch1[19].status !== "success";
    const rawCowEscrow = batch1[19].status === "success" ? batch1[19].result : null;
    const cowOrderEscrow: Address | null =
      rawCowEscrow && rawCowEscrow.toLowerCase() !== ZERO_ADDRESS ? getAddress(rawCowEscrow) : null;
    const navUnavailable = activeNavUsdc === null || navPerShareWad === null;

    // Batch 2: Oracle, router, epoch snapshots, Morpho bindings, and exact-size DEX + oracle quotes
    // Allow morphoPositionHealth and isCreditExitHealthy to fail gracefully during an exit-oracle crisis
    const batch2 = await client.multicall({
      blockNumber,
      multicallAddress: MULTICALL3_ADDRESS,
      allowFailure: true,
      contracts: [
        {address: oracleAddr, abi: EQUITY_CARRY_ORACLE_ABI, functionName: "targetDecimals"},
        {
          address: oracleAddr,
          abi: EQUITY_CARRY_ORACLE_ABI,
          functionName: "morphoPositionHealth",
          args: [vaultAddress],
        },
        {address: oracleAddr, abi: EQUITY_CARRY_ORACLE_ABI, functionName: "targetPriceWad"},
        {address: oracleAddr, abi: EQUITY_CARRY_ORACLE_ABI, functionName: "isCreditExitHealthy"},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "depositEpoch", args: [curDepEpoch]},
        {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "redeemEpoch", args: [curRedEpoch]},
        {address: routerAddr, abi: BEST_EXECUTION_ROUTER_ABI, functionName: "susdfrRouteCount"},
        {address: routerAddr, abi: BEST_EXECUTION_ROUTER_ABI, functionName: "targetRouteCount"},
        {
          address: routerAddr,
          abi: BEST_EXECUTION_ROUTER_ABI,
          functionName: "quoteBestTargetBuy",
          args: [targetQuoteInputUsdc, []],
        },
        {
          address: routerAddr,
          abi: BEST_EXECUTION_ROUTER_ABI,
          functionName: "quoteBestSUSDfrBuy",
          args: [susdfrQuoteInputUsdc, []],
        },
        {
          address: oracleAddr,
          abi: EQUITY_CARRY_ORACLE_ABI,
          functionName: "usdcToSusdfrMin",
          args: [susdfrQuoteInputUsdc, 0],
        },
        {
          address: oracleAddr,
          abi: EQUITY_CARRY_ORACLE_ABI,
          functionName: "susdfrToUsdc",
          args: [trackedMorphoCollateralShares],
        },
        {address: oracleAddr, abi: EQUITY_CARRY_ORACLE_ABI, functionName: "susdfrExitPriceWad"},
        {address: oracleAddr, abi: EQUITY_CARRY_ORACLE_ABI, functionName: "morpho"},
        {address: oracleAddr, abi: EQUITY_CARRY_ORACLE_ABI, functionName: "morphoMarketId"},
        {address: complianceAddr, abi: COMPLIANCE_REGISTRY_READ_ABI, functionName: "isAllowed", args: [vaultAddress]},
        {
          address: complianceAddr,
          abi: COMPLIANCE_REGISTRY_READ_ABI,
          functionName: "isJurisdictionBlocked",
          args: [vaultAddress],
        },
      ],
    });

    if (
      batch2[0].status !== "success" ||
      batch2[4].status !== "success" ||
      batch2[5].status !== "success" ||
      batch2[6].status !== "success" ||
      batch2[7].status !== "success"
    ) {
      return {status: 502 as const, body: {error: "vault_read_failed"}};
    }

    const targetDecimals = Number(batch2[0].result);
    const morphoHealth = batch2[1].status === "success" ? batch2[1].result : null;
    const morphoHealthUnavailable = morphoHealth === null;
    const targetPriceWad = batch2[2].status === "success" ? batch2[2].result : 0n;
    const creditHealthy = batch2[3].status === "success" ? batch2[3].result : false;
    const depEp = batch2[4].result;
    const redEp = batch2[5].result;
    const susdfrRouteCount = Number(batch2[6].result);
    const targetRouteCount = Number(batch2[7].result);
    const bestTargetQuoteOut = batch2[8].status === "success" ? batch2[8].result[2] : 0n;
    const bestSusdfrQuoteOut = batch2[9].status === "success" ? batch2[9].result[2] : 0n;
    const oracleSusdfrQuoteOut = batch2[10].status === "success" ? batch2[10].result : 0n;
    const trackedCollUsdc = batch2[11].status === "success" ? batch2[11].result : null;
    const susdfrExitPriceWad = batch2[12].status === "success" ? batch2[12].result : 0n;
    const morphoAddr = batch2[13].status === "success" ? batch2[13].result : null;
    const marketId = batch2[14].status === "success" ? batch2[14].result : null;
    // Fail-closed vault ComplianceRegistry gate (`CRV-ECV-UUPS-04`)
    const vaultKycAllowed =
      batch2[15].status === "success" && batch2[16].status === "success"
        ? Boolean(batch2[15].result) && !Boolean(batch2[16].result)
        : false;

    // Conservative effective collateral (min(live, tracked)) & worst-case LTV matching EquityCarryVaultLogic (`R2-L05`)
    const morphoCollateralUsdc: bigint | null =
      morphoHealth !== null
        ? trackedCollUsdc !== null && trackedCollUsdc < morphoHealth[0]
          ? trackedCollUsdc
          : morphoHealth[0]
        : null;
    let effectiveLtvBps: bigint | null = morphoHealth ? morphoHealth[2] : null;
    if (morphoHealth !== null && morphoHealth[1] > 0n && morphoCollateralUsdc !== null) {
      const trackedLtvBps =
        morphoCollateralUsdc === 0n
          ? (1n << 256n) - 1n
          : (morphoHealth[1] * 10_000n + morphoCollateralUsdc - 1n) / morphoCollateralUsdc;
      if (effectiveLtvBps === null || trackedLtvBps > effectiveLtvBps) {
        effectiveLtvBps = trackedLtvBps;
      }
    }

    // Read Morpho Blue market liquidity (for exact settlement borrow sizing) + raw debt fallback + active CoW status
    let debtUsdc: bigint | null = morphoHealth ? morphoHealth[1] : grossAndDebt ? grossAndDebt[1] : null;
    let availableMorphoUsdc: bigint | null = null;
    let cowOrderActive = false;
    let cowPendingCleanup = false;
    let cowOrderStatus: "active" | "idle" | "unknown" = cowEscrowReadFailed ? "unknown" : "idle";
    let cowOrderIsTwap = false;
    let cowOrderIsBuy = false;
    let cowOrderNumParts = 0;
    let cowOrderValidTo: bigint | null = null;
    let cowOrderFilledSell: bigint | null = null;
    let cowOrderTotalSell = 0n;

    if ((morphoAddr && marketId) || cowOrderEscrow) {
      const auxCalls: Array<
        | {address: Address; abi: typeof MORPHO_BLUE_READ_ABI; functionName: "position"; args: readonly [Hex, Address]}
        | {address: Address; abi: typeof MORPHO_BLUE_READ_ABI; functionName: "market"; args: readonly [Hex]}
        | {address: Address; abi: typeof COW_ORDER_ESCROW_READ_ABI; functionName: "activeOrder"}
        | {address: Address; abi: typeof COW_ORDER_ESCROW_READ_ABI; functionName: "activeFilledSellAmount"}
        | {address: Address; abi: typeof COW_ORDER_ESCROW_READ_ABI; functionName: "hasPendingCleanup"}
      > = [];
      const morphoPosIdx = morphoAddr && marketId ? auxCalls.length : -1;
      if (morphoAddr && marketId) {
        auxCalls.push({
          address: morphoAddr,
          abi: MORPHO_BLUE_READ_ABI,
          functionName: "position",
          args: [marketId, vaultAddress],
        });
      }
      const morphoMktIdx = morphoAddr && marketId ? auxCalls.length : -1;
      if (morphoAddr && marketId) {
        auxCalls.push({
          address: morphoAddr,
          abi: MORPHO_BLUE_READ_ABI,
          functionName: "market",
          args: [marketId],
        });
      }
      const cowIdx = cowOrderEscrow ? auxCalls.length : -1;
      const cowFilledIdx = cowOrderEscrow ? auxCalls.length + 1 : -1;
      const cowCleanupIdx = cowOrderEscrow ? auxCalls.length + 2 : -1;
      if (cowOrderEscrow) {
        auxCalls.push(
          {
            address: cowOrderEscrow,
            abi: COW_ORDER_ESCROW_READ_ABI,
            functionName: "activeOrder",
          },
          {
            address: cowOrderEscrow,
            abi: COW_ORDER_ESCROW_READ_ABI,
            functionName: "activeFilledSellAmount",
          },
          {
            address: cowOrderEscrow,
            abi: COW_ORDER_ESCROW_READ_ABI,
            functionName: "hasPendingCleanup",
          },
        );
      }

      const morphoRaw = await client.multicall({
        blockNumber,
        multicallAddress: MULTICALL3_ADDRESS,
        allowFailure: true,
        contracts: auxCalls,
      });
      if (morphoMktIdx >= 0 && morphoRaw[morphoMktIdx]?.status === "success") {
        const mkt = morphoRaw[morphoMktIdx].result as {
          totalSupplyAssets: bigint;
          totalSupplyShares: bigint;
          totalBorrowAssets: bigint;
          totalBorrowShares: bigint;
        };
        availableMorphoUsdc =
          mkt.totalSupplyAssets > mkt.totalBorrowAssets ? mkt.totalSupplyAssets - mkt.totalBorrowAssets : 0n;
        if (
          morphoHealthUnavailable &&
          debtUsdc === null &&
          morphoPosIdx >= 0 &&
          morphoRaw[morphoPosIdx]?.status === "success"
        ) {
          const pos = morphoRaw[morphoPosIdx].result as {borrowShares: bigint};
          const borrowShares = pos.borrowShares;
          const totalBorrowAssets = mkt.totalBorrowAssets;
          const totalBorrowShares = mkt.totalBorrowShares;
          const MORPHO_VIRTUAL_ASSETS = 1n;
          const MORPHO_VIRTUAL_SHARES = 1_000_000n;
          debtUsdc =
            borrowShares > 0n
              ? (borrowShares * (totalBorrowAssets + MORPHO_VIRTUAL_ASSETS) +
                  totalBorrowShares +
                  MORPHO_VIRTUAL_SHARES -
                  1n) /
                (totalBorrowShares + MORPHO_VIRTUAL_SHARES)
              : 0n;
        }
      }
      if (cowIdx >= 0) {
        if (morphoRaw[cowIdx]?.status === "success") {
          const activeTuple = morphoRaw[cowIdx].result as readonly [
            boolean,
            boolean,
            boolean,
            number,
            number,
            number,
            number,
            Hex,
            Hex,
            bigint,
            bigint,
            bigint,
          ];
          cowOrderActive = Boolean(activeTuple[0]);
          cowOrderStatus = cowOrderActive ? "active" : "idle";
          cowOrderIsBuy = Boolean(activeTuple[1]);
          cowOrderIsTwap = Boolean(activeTuple[2]);
          cowOrderNumParts = Number(activeTuple[3]);
          cowOrderValidTo = cowOrderActive ? BigInt(activeTuple[6]) : null;
          cowOrderTotalSell = cowOrderActive ? BigInt(activeTuple[11]) : 0n;
        } else {
          // CRV-ECV-COW-09: Never collapse a failed CoW escrow RPC read to inactive ("idle").
          cowOrderStatus = "unknown";
        }
      }
      if (cowFilledIdx >= 0 && morphoRaw[cowFilledIdx]?.status === "success") {
        const filledTuple = morphoRaw[cowFilledIdx].result as readonly [bigint, bigint];
        cowOrderFilledSell = filledTuple[0];
        if (filledTuple[1] > 0n) {
          cowOrderTotalSell = filledTuple[1];
        }
      }
      // CRV-ECV-COW-FC2-07: Query `CowOrderEscrow.hasPendingCleanup()` in the same Multicall3 batch;
      // fail closed to `cowOrderStatus = "unknown"` if the subcall fails so settlement exports stay blocked.
      if (cowCleanupIdx >= 0) {
        if (morphoRaw[cowCleanupIdx]?.status === "success") {
          cowPendingCleanup = Boolean(morphoRaw[cowCleanupIdx].result);
        } else {
          cowOrderStatus = "unknown";
        }
      }
    }

    let userUsdcBalance = 0n;
    let userUsdcAllowance = 0n;
    let userShareBalance = 0n;
    let userAllowlisted = false;
    let userDepositEligible = false;
    let userHasOperator = false;
    let userPendingDeposit = 0n;
    let userPendingRedeemShares = 0n;
    const claimableDeposits: Array<{epochId: string; shares: string}> = [];
    const claimableRedeems: Array<{epochId: string; usdcOut: string; shares: string}> = [];

    const depUpperExclusive =
      parsedDepBefore !== null && parsedDepBefore < curDepEpoch ? parsedDepBefore : curDepEpoch;
    const depStart =
      depUpperExclusive > BigInt(MAX_EPOCH_SCAN) ? depUpperExclusive - BigInt(MAX_EPOCH_SCAN) : 1n;
    const redUpperExclusive =
      parsedRedBefore !== null && parsedRedBefore < curRedEpoch ? parsedRedBefore : curRedEpoch;
    const redStart =
      redUpperExclusive > BigInt(MAX_EPOCH_SCAN) ? redUpperExclusive - BigInt(MAX_EPOCH_SCAN) : 1n;

    if (account && account.toLowerCase() !== ZERO_ADDRESS) {
      const depEpochs: bigint[] = [];
      for (let ep = depStart; ep < depUpperExclusive; ep += 1n) depEpochs.push(ep);

      const redEpochs: bigint[] = [];
      for (let ep = redStart; ep < redUpperExclusive; ep += 1n) redEpochs.push(ep);

      // Single merged Multicall3 batch for all authenticated user reads + claimable epoch scans (saves 3 RPC calls)
      const userContracts = [
        {address: usdcAddr, abi: ERC20_APPROVE_ABI, functionName: "balanceOf" as const, args: [account] as const},
        {
          address: usdcAddr,
          abi: ERC20_APPROVE_ABI,
          functionName: "allowance" as const,
          args: [account, vaultAddress] as const,
        },
        {
          address: vaultAddress,
          abi: EQUITY_CARRY_VAULT_ABI,
          functionName: "balanceOf" as const,
          args: [account] as const,
        },
        {
          address: vaultAddress,
          abi: EQUITY_CARRY_VAULT_ABI,
          functionName: "isDepositorAllowed" as const,
          args: [account] as const,
        },
        {
          address: vaultAddress,
          abi: EQUITY_CARRY_VAULT_ABI,
          functionName: "hasRole" as const,
          args: [operatorRole, account] as const,
        },
        {
          address: vaultAddress,
          abi: EQUITY_CARRY_VAULT_ABI,
          functionName: "pendingDepositRequest" as const,
          args: [curDepEpoch, account] as const,
        },
        {
          address: complianceAddr,
          abi: COMPLIANCE_REGISTRY_READ_ABI,
          functionName: "isJurisdictionBlocked" as const,
          args: [account] as const,
        },
        {
          address: vaultAddress,
          abi: EQUITY_CARRY_VAULT_ABI,
          functionName: "pendingRedeemRequest" as const,
          args: [curRedEpoch, account] as const,
        },
        ...depEpochs.map((ep) => ({
          address: vaultAddress,
          abi: EQUITY_CARRY_VAULT_ABI,
          functionName: "claimableDepositShares" as const,
          args: [ep, account] as const,
        })),
        ...redEpochs.map((ep) => ({
          address: vaultAddress,
          abi: EQUITY_CARRY_VAULT_ABI,
          functionName: "claimableRedeemUsdc" as const,
          args: [ep, account] as const,
        })),
        ...redEpochs.map((ep) => ({
          address: vaultAddress,
          abi: EQUITY_CARRY_VAULT_ABI,
          functionName: "claimableRedeemShares" as const,
          args: [ep, account] as const,
        })),
      ];

      const userBatch = await client.multicall({
        blockNumber,
        multicallAddress: MULTICALL3_ADDRESS,
        allowFailure: true,
        contracts: userContracts,
      });

      const STATIC_COUNT = 8;
      // Fail closed if any core user balance/eligibility/pending-request subcall fails rather than showing fabricated $0.00
      for (let i = 0; i < STATIC_COUNT; i += 1) {
        if (!userBatch[i] || userBatch[i]!.status !== "success") {
          return {status: 502 as const, body: {error: "vault_read_failed"}};
        }
      }

      userUsdcBalance = userBatch[0]!.result as bigint;
      userUsdcAllowance = userBatch[1]!.result as bigint;
      userShareBalance = userBatch[2]!.result as bigint;
      userAllowlisted = Boolean(userBatch[3]!.result);
      userHasOperator = Boolean(userBatch[4]!.result);
      userPendingDeposit = userBatch[5]!.result as bigint;
      const userBlocked = Boolean(userBatch[6]!.result);
      userPendingRedeemShares = userBatch[7]!.result as bigint;
      userDepositEligible = !userBlocked && (!allowlistEnabled || userAllowlisted);

      const depOffset = STATIC_COUNT;
      const redUsdcOffset = depOffset + depEpochs.length;
      const redSharesOffset = redUsdcOffset + redEpochs.length;

      // CRV-ECV-FC1-03: fail closed if any Multicall3 claim subcall fails so pagination never drops
      // claimable epochs or advances depScannedFrom / redScannedFrom past unread epochs.
      for (let i = 0; i < depEpochs.length; i += 1) {
        const res = userBatch[depOffset + i];
        if (!res || res.status !== "success") {
          return {status: 502 as const, body: {error: "vault_read_failed"}};
        }
        const shares = res.result as bigint;
        if (shares > 0n) claimableDeposits.push({epochId: depEpochs[i]!.toString(), shares: shares.toString()});
      }
      for (let i = 0; i < redEpochs.length; i += 1) {
        const res = userBatch[redUsdcOffset + i];
        const sharesRes = userBatch[redSharesOffset + i];
        if (!res || res.status !== "success" || !sharesRes || sharesRes.status !== "success") {
          return {status: 502 as const, body: {error: "vault_read_failed"}};
        }
        const usdcOut = res.result as bigint;
        const shares = sharesRes.result as bigint;
        if (usdcOut > 0n || shares > 0n) {
          claimableRedeems.push({
            epochId: redEpochs[i]!.toString(),
            usdcOut: usdcOut.toString(),
            shares: shares.toString(),
          });
        }
      }
    }

    const [{minDepositUsdc, minFirstDepositUsdc, managementFeeBps, performanceFeeBps}, susdfrNetApyBps] =
      await Promise.all([storageReadsPromise, awaitBoundedLiveYield()]);

    return {
      status: 200 as const,
      body: {
        vaultAddress,
        symbol,
        minDepositUsdc: minDepositUsdc.toString(),
        minFirstDepositUsdc: minFirstDepositUsdc.toString(),
        managementFeeBps,
        performanceFeeBps,
        susdfrNetApyBps,
        usdcAddr,
        oracleAddr,
        routerAddr,
        targetDecimals,
        totalSupply: totalSupply.toString(),
        activeNavUsdc: activeNavUsdc !== null ? activeNavUsdc.toString() : null,
        grossUsdc: grossAndDebt !== null ? grossAndDebt[0].toString() : null,
        debtUsdc: debtUsdc !== null ? debtUsdc.toString() : null,
        morphoCollateralUsdc: morphoCollateralUsdc !== null ? morphoCollateralUsdc.toString() : null,
        availableMorphoUsdc: availableMorphoUsdc !== null ? availableMorphoUsdc.toString() : null,
        susdfrExitPriceWad: susdfrExitPriceWad.toString(),
        activeIdleUsdc: activeIdleUsdc.toString(),
        trackedSusdfrShares: trackedSusdfrShares.toString(),
        trackedMorphoCollateralShares: trackedMorphoCollateralShares.toString(),
        trackedIdleSusdfrShares: trackedIdleSusdfrShares.toString(),
        trackedIdleUsdfr: trackedIdleUsdfr.toString(),
        trackedTargetBalance: trackedTargetBalance.toString(),
        navPerShareWad: navPerShareWad !== null ? navPerShareWad.toString() : null,
        navUnavailable,
        morphoHealthUnavailable,
        highWaterMarkWad: highWaterMarkWad.toString(),
        tvlCapUsdc: tvlCapUsdc.toString(),
        depositsPaused,
        allowlistEnabled,
        vaultKycAllowed,
        ltvBps: effectiveLtvBps !== null ? effectiveLtvBps.toString() : null,
        borrowRateBps: morphoHealth ? morphoHealth[3].toString() : null,
        targetPriceWad: targetPriceWad.toString(),
        creditHealthy,
        targetLtvBps: riskCfg[0],
        maxOpenLtvBps: riskCfg[1],
        rebalanceTriggerLtvBps: riskCfg[2],
        minBufferBps: riskCfg[4],
        maxSlippageBps: riskCfg[5],
        maxOpenBorrowRateBps: riskCfg[6],
        blockTimestamp: blockTimestamp.toString(),
        cowOrderEscrow,
        cowOrderActive,
        cowPendingCleanup,
        cowOrderStatus,
        cowOrderIsTwap,
        cowOrderIsBuy,
        cowOrderNumParts,
        cowOrderValidTo: cowOrderValidTo !== null ? cowOrderValidTo.toString() : null,
        cowOrderFilledSell: cowOrderFilledSell !== null ? cowOrderFilledSell.toString() : null,
        cowOrderTotalSell: cowOrderTotalSell.toString(),
        currentDepositEpoch: curDepEpoch.toString(),
        currentRedeemEpoch: curRedEpoch.toString(),
        pendingBatchUsdc: depEp.status === 0 ? depEp.totalAssetsUsdc.toString() : "0",
        redeemStatus: redEp.status,
        redeemTotalShares: redEp.totalShares.toString(),
        susdfrRouteCount,
        targetRouteCount,
        susdfrQuoteInputUsdc: susdfrQuoteInputUsdc.toString(),
        bestSusdfrQuoteOut: bestSusdfrQuoteOut.toString(),
        oracleSusdfrQuoteOut: oracleSusdfrQuoteOut.toString(),
        targetQuoteInputUsdc: targetQuoteInputUsdc.toString(),
        bestTargetQuoteOut: bestTargetQuoteOut.toString(),
        userUsdcBalance: userUsdcBalance.toString(),
        userUsdcAllowance: userUsdcAllowance.toString(),
        userShareBalance: userShareBalance.toString(),
        userAllowlisted,
        userDepositEligible,
        userHasOperator,
        userPendingDeposit: userPendingDeposit.toString(),
        userPendingRedeemShares: userPendingRedeemShares.toString(),
        claimableDeposits,
        claimableRedeems,
        claimScanMeta: {
          depScannedFrom: depStart.toString(),
          depScannedToExclusive: depUpperExclusive.toString(),
          depHasOlderEpochs: depStart > 1n,
          redScannedFrom: redStart.toString(),
          redScannedToExclusive: redUpperExclusive.toString(),
          redHasOlderEpochs: redStart > 1n,
        },
      },
    };
      },
    });

    return NextResponse.json(result.body, {status: result.status, headers: ECV_RESPONSE_HEADERS});
  } catch (err) {
    if (err instanceof EcvChainMismatchError) {
      return NextResponse.json({error: "chain_mismatch"}, {status: 502, headers: ECV_RESPONSE_HEADERS});
    }
    // Strictly fixed error label: never reflect raw viem/fetch messages or keyed RPC URLs (`R2-H-02`)
    if (!request.signal.aborted) {
      console.error("[equity-carry/state] vault_read_failed");
    }
    return NextResponse.json({error: "vault_read_failed"}, {status: 502, headers: ECV_RESPONSE_HEADERS});
  }
}
