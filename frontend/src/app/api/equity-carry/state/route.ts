import {NextResponse} from "next/server";
import {getAddress, isAddress, parseAbi, type Address, type Hex} from "viem";
import {checkBridgeRouteRateLimit} from "@/lib/baseFeatures.server";
import {EXPECTED_CHAIN} from "@/lib/chain";
import {
  EcvChainMismatchError,
  ecvMethodNotAllowed,
  ECV_RESPONSE_HEADERS,
  getCachedVaultStorageConfig,
  MULTICALL3_ADDRESS,
  parseStrictPositiveBigIntParam,
  raceWithSignal,
  resolveValidatedRpcCandidates,
  rethrowIfMulticallTransportFailure,
  setCachedVaultStorageConfig,
  withCachedEcvState,
  withEcvRpcFailover,
} from "@/lib/ecvRpc.server";
import {
  BEST_EXECUTION_ROUTER_ABI,
  COMPLIANCE_REGISTRY_READ_ABI,
  COW_ORDER_ESCROW_READ_ABI,
  ECV_MIN_DEPOSIT_SLOT,
  ECV_MIN_FIRST_DEPOSIT_SLOT,
  EQUITY_CARRY_DISCOUNT_HOOK_ABI,
  EQUITY_CARRY_DISCOUNT_ROUTER_ABI,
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
const ZERO_BYTES32 = `0x${"00".repeat(32)}`;
const MAX_EPOCH_SCAN = 64;
const ECV_MULTICALL_BATCH_SIZE = 16_384;
const DEFAULT_QUOTE_USDC = 10_000_000_000n; // $10,000 display default
const MIN_QUOTE_USDC = 1n; // Any positive USDC amount (>= 1e-6)
const MAX_QUOTE_USDC = 100_000_000_000_000n; // $100M
const MULTICALL3_META_ABI = parseAbi([
  "function getBlockNumber() view returns (uint256)",
  "function getCurrentBlockTimestamp() view returns (uint256)",
]);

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
  const configuredVaults = resolveEquityCarryVaults(undefined, EXPECTED_CHAIN.id);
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
  const discountHookAddr: Address | null =
    selectedVault.discountHookAddress && selectedVault.discountRouterAddress ? selectedVault.discountHookAddress : null;
  const discountRouterAddr: Address | null =
    selectedVault.discountHookAddress && selectedVault.discountRouterAddress ? selectedVault.discountRouterAddress : null;
  const bypassCache = url.searchParams.get("fresh") === "1";
  const isCacheableAnonymousDefault =
    account === null &&
    parsedQuoteSusdfr === null &&
    parsedQuoteTarget === null &&
    parsedDepBefore === null &&
    parsedRedBefore === null;
  const stateCacheKey = `${EXPECTED_CHAIN.id}:${vaultAddress.toLowerCase()}:${discountHookAddr?.toLowerCase() ?? "nohook"}:${discountRouterAddr?.toLowerCase() ?? "norouter"}`;

  const computeState = async (
    rpcSignal?: AbortSignal,
  ): Promise<{status: 200 | 502; blockNumber?: bigint; body: Record<string, unknown>}> => {
    const requestStartedAt = Date.now();
    // Launch cached live sUSDfr net APY in parallel with vault RPC reads, awaited OUTSIDE `withEcvRpcFailover`
    // with remaining time measured from request start so a cold/slow archive RPC can never abort failover into 502.
    let liveYieldSettled = false;
    let liveYieldValue: number | null = null;
    const rawLiveYieldPromise: Promise<number | null> = serveLiveVaultYield()
      .then((liveYield) => {
        const val =
          liveYield.answer.ok &&
          typeof liveYield.answer.netApyBps === "number" &&
          Number.isFinite(liveYield.answer.netApyBps)
            ? liveYield.answer.netApyBps
            : null;
        liveYieldSettled = true;
        liveYieldValue = val;
        return val;
      })
      .catch(() => {
        liveYieldSettled = true;
        liveYieldValue = null;
        return null;
      });
    const awaitBoundedLiveYield = async (): Promise<number | null> => {
      if (liveYieldSettled) return liveYieldValue;
      if (rpcSignal?.aborted) {
        const abortErr = new Error("request_aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      const remainingYieldMs = Math.max(0, 2_500 - (Date.now() - requestStartedAt));
      if (remainingYieldMs === 0) return null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeoutP = new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), remainingYieldMs);
        });
        // `rawLiveYieldPromise` already catches yield errors to `null`; letting `raceWithSignal`
        // reject on caller abort prevents an aborted `?fresh=1` read from caching `susdfrNetApyBps: null`.
        return await Promise.race([raceWithSignal(rawLiveYieldPromise, rpcSignal), timeoutP]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    const rpcResult = await withEcvRpcFailover({
      timeoutMs: 10_000,
      totalBudgetMs: 15_000,
      signal: rpcSignal,
      run: async (client, attemptSignal) => {
        // Batch 1 (latest): atomically fetches 23 core vault reads (incl. morpho, morphoMarketId, feeConfig) +
        // blockNumber + blockTimestamp + optional Track 1 Discount Hook telemetry in 1 RTT.
        const batch1Calls: Array<
          | {
              address: Address;
              abi: typeof EQUITY_CARRY_VAULT_ABI;
              functionName:
                | "symbol"
                | "usdc"
                | "oracle"
                | "router"
                | "totalSupply"
                | "activeNetAssetValueUsdc"
                | "activeGrossAndDebtUsdc"
                | "activeIdleUsdc"
                | "navPerShareWad"
                | "highWaterMarkWad"
                | "tvlCapUsdc"
                | "depositsPaused"
                | "riskConfig"
                | "currentDepositEpoch"
                | "currentRedeemEpoch"
                | "OPERATOR_ROLE"
                | "trackedPositions"
                | "allowlistEnabled"
                | "compliance"
                | "cowOrderEscrow"
                | "morpho"
                | "morphoMarketId"
                | "feeConfig";
            }
          | {address: Address; abi: typeof MULTICALL3_META_ABI; functionName: "getBlockNumber" | "getCurrentBlockTimestamp"}
          | {address: Address; abi: typeof EQUITY_CARRY_DISCOUNT_HOOK_ABI; functionName: "config" | "availableLiquidity"}
          | {
              address: Address;
              abi: typeof EQUITY_CARRY_DISCOUNT_ROUTER_ABI;
              functionName: "isHookAuthorized";
              args: readonly [Address];
            }
        > = [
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
          {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "morpho"},
          {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "morphoMarketId"},
          {address: vaultAddress, abi: EQUITY_CARRY_VAULT_ABI, functionName: "feeConfig"},
          {address: MULTICALL3_ADDRESS, abi: MULTICALL3_META_ABI, functionName: "getBlockNumber"},
          {address: MULTICALL3_ADDRESS, abi: MULTICALL3_META_ABI, functionName: "getCurrentBlockTimestamp"},
        ];
        const hookCfgIdx = discountHookAddr && discountRouterAddr ? batch1Calls.length : -1;
        const hookLiqIdx = discountHookAddr && discountRouterAddr ? batch1Calls.length + 1 : -1;
        const hookAuthIdx = discountHookAddr && discountRouterAddr ? batch1Calls.length + 2 : -1;
        if (discountHookAddr && discountRouterAddr) {
          batch1Calls.push(
            {address: discountHookAddr, abi: EQUITY_CARRY_DISCOUNT_HOOK_ABI, functionName: "config"},
            {address: discountHookAddr, abi: EQUITY_CARRY_DISCOUNT_HOOK_ABI, functionName: "availableLiquidity"},
            {
              address: discountRouterAddr,
              abi: EQUITY_CARRY_DISCOUNT_ROUTER_ABI,
              functionName: "isHookAuthorized",
              args: [discountHookAddr],
            },
          );
        }

        const batch1 = await client.multicall({
          multicallAddress: MULTICALL3_ADDRESS,
          batchSize: ECV_MULTICALL_BATCH_SIZE,
          allowFailure: true,
          contracts: batch1Calls,
        });
        rethrowIfMulticallTransportFailure(batch1);

        if (
          batch1.length < 25 ||
          batch1[0]?.status !== "success" ||
          batch1[1]?.status !== "success" ||
          batch1[2]?.status !== "success" ||
          batch1[3]?.status !== "success" ||
          batch1[4]?.status !== "success" ||
          batch1[7]?.status !== "success" ||
          batch1[9]?.status !== "success" ||
          batch1[10]?.status !== "success" ||
          batch1[11]?.status !== "success" ||
          batch1[12]?.status !== "success" ||
          batch1[13]?.status !== "success" ||
          batch1[14]?.status !== "success" ||
          batch1[15]?.status !== "success" ||
          batch1[16]?.status !== "success" ||
          batch1[17]?.status !== "success" ||
          batch1[18]?.status !== "success" ||
          batch1[23]?.status !== "success" ||
          batch1[24]?.status !== "success"
        ) {
          return {status: 502 as const, body: {error: "vault_read_failed"}};
        }

        const symbol = batch1[0].result as string;
        const usdcAddr = batch1[1].result as Address;
        const oracleAddr = batch1[2].result as Address;
        const routerAddr = batch1[3].result as Address;
        const totalSupply = batch1[4].result as bigint;
        const activeNavUsdc = batch1[5]?.status === "success" ? (batch1[5].result as bigint) : null;
        const grossAndDebt = batch1[6]?.status === "success" ? (batch1[6].result as readonly [bigint, bigint]) : null;
        const activeIdleUsdc = batch1[7].result as bigint;
        const navPerShareWad = batch1[8]?.status === "success" ? (batch1[8].result as bigint) : null;
        const highWaterMarkWad = batch1[9].result as bigint;
        const tvlCapUsdc = batch1[10].result as bigint;
        const depositsPaused = Boolean(batch1[11].result);
        const riskCfg = batch1[12].result as readonly [number, number, number, number, number, number, number];
        const curDepEpoch = batch1[13].result as bigint;
        const curRedEpoch = batch1[14].result as bigint;
        const operatorRole = batch1[15].result as Hex;
        const trackedPositionsTuple = batch1[16].result as readonly [bigint, bigint, bigint, bigint];
        const trackedMorphoCollateralShares = trackedPositionsTuple[0];
        const trackedIdleSusdfrShares = trackedPositionsTuple[1];
        const trackedIdleUsdfr = trackedPositionsTuple[2];
        const trackedTargetBalance = trackedPositionsTuple[3];
        const trackedSusdfrShares = trackedMorphoCollateralShares + trackedIdleSusdfrShares;
        const allowlistEnabled = Boolean(batch1[17].result);
        const complianceAddr = batch1[18].result as Address;
        const cowEscrowReadFailed = batch1[19]?.status !== "success";
        const rawCowEscrow = batch1[19]?.status === "success" ? (batch1[19].result as Address) : null;
        const cowOrderEscrow: Address | null =
          rawCowEscrow && rawCowEscrow.toLowerCase() !== ZERO_ADDRESS ? getAddress(rawCowEscrow) : null;
        const rawMorphoAddr = batch1[20]?.status === "success" ? (batch1[20].result as Address) : null;
        const morphoAddr: Address | null =
          rawMorphoAddr && rawMorphoAddr.toLowerCase() !== ZERO_ADDRESS ? getAddress(rawMorphoAddr) : null;
        const rawMarketId = batch1[21]?.status === "success" ? (batch1[21].result as Hex) : null;
        const marketId: Hex | null =
          rawMarketId && rawMarketId.toLowerCase() !== ZERO_BYTES32 ? rawMarketId : null;
        let managementFeeBps = 50;
        let performanceFeeBps = 500;
        if (batch1[22]?.status === "success") {
          const feeTuple = batch1[22].result as readonly [number, number, number, bigint];
          const parsedMgmt = Number(feeTuple[0]);
          const parsedPerf = Number(feeTuple[1]);
          if (parsedMgmt >= 0 && parsedMgmt <= 10_000 && parsedPerf >= 0 && parsedPerf <= 10_000) {
            managementFeeBps = parsedMgmt;
            performanceFeeBps = parsedPerf;
          }
        }
        const blockNumber = batch1[23].result as bigint;
        const blockTimestamp = batch1[24].result as bigint;
        const navUnavailable = activeNavUsdc === null || navPerShareWad === null;

        let discountHook: {
          hookAddress: Address;
          routerAddress: Address;
          authorized: boolean;
          sellDiscountBps: number;
          resaleSpreadBps: number;
          resaleEnabled: boolean;
          paused: boolean;
          maxPrimaryFeedAge: string;
          mgmtFeeHaircutBps: number;
          vaultPerfFeeBps: number;
          dailyUsdcOutflowCap: string;
          maxSingleSwapUsdc: string;
          currentWindowOutflowUsdc: string;
          remainingDailyOutflowUsdc: string;
          totalUsdcOutflowLifetime: string;
          totalUsdcResaleInflowLifetime: string;
          usdcAvailable: string;
          sharesAvailable: string;
        } | null = null;

        if (
          discountHookAddr &&
          discountRouterAddr &&
          hookCfgIdx >= 0 &&
          hookLiqIdx >= 0 &&
          hookAuthIdx >= 0 &&
          batch1[hookCfgIdx]?.status === "success" &&
          batch1[hookLiqIdx]?.status === "success" &&
          batch1[hookAuthIdx]?.status === "success"
        ) {
          const cfg = batch1[hookCfgIdx]!.result as {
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
          const liq = batch1[hookLiqIdx]!.result as readonly [bigint, bigint];
          discountHook = {
            hookAddress: discountHookAddr,
            routerAddress: discountRouterAddr,
            authorized: Boolean(batch1[hookAuthIdx]!.result),
            sellDiscountBps: Number(cfg.sellDiscountBps),
            resaleSpreadBps: Number(cfg.resaleSpreadBps),
            resaleEnabled: Boolean(cfg.resaleEnabled),
            paused: Boolean(cfg.paused),
            maxPrimaryFeedAge: cfg.maxPrimaryFeedAge.toString(),
            mgmtFeeHaircutBps: Number(cfg.mgmtFeeHaircutBps),
            vaultPerfFeeBps: Number(cfg.vaultPerfFeeBps),
            dailyUsdcOutflowCap: cfg.dailyUsdcOutflowCap.toString(),
            maxSingleSwapUsdc: cfg.maxSingleSwapUsdc.toString(),
            currentWindowOutflowUsdc: cfg.currentWindowOutflowUsdc.toString(),
            remainingDailyOutflowUsdc: cfg.remainingDailyOutflowUsdc.toString(),
            totalUsdcOutflowLifetime: cfg.totalUsdcOutflowLifetime.toString(),
            totalUsdcResaleInflowLifetime: cfg.totalUsdcResaleInflowLifetime.toString(),
            usdcAvailable: liq[0].toString(),
            sharesAvailable: liq[1].toString(),
          };
        }

        // Launch 60s-cached ERC-7201 deposit-minimum storage slot reads in parallel with Batch 2 + userBatch (0 added RTT)
        const storageReadsPromise = (async () => {
          const cachedCfg = getCachedVaultStorageConfig(vaultAddress);
          if (cachedCfg) return cachedCfg;
          let minDepositUsdc = 100_000_000n;
          let minFirstDepositUsdc = 1_000_000_000n;
          if (typeof client.getStorageAt === "function") {
            const [minDepRes, minFirstRes] = await Promise.allSettled([
              client.getStorageAt({address: vaultAddress, slot: ECV_MIN_DEPOSIT_SLOT, blockNumber}),
              client.getStorageAt({address: vaultAddress, slot: ECV_MIN_FIRST_DEPOSIT_SLOT, blockNumber}),
            ]);
            const minDepRaw = minDepRes.status === "fulfilled" ? minDepRes.value : undefined;
            const minFirstRaw = minFirstRes.status === "fulfilled" ? minFirstRes.value : undefined;
            if (minDepRaw && minDepRaw !== "0x") {
              const parsed = BigInt(minDepRaw);
              if (parsed > 0n) minDepositUsdc = parsed;
            }
            if (minFirstRaw && minFirstRaw !== "0x") {
              const parsed = BigInt(minFirstRaw);
              if (parsed > 0n) minFirstDepositUsdc = parsed;
            }
            if (
              !attemptSignal.aborted &&
              minDepRes.status === "fulfilled" &&
              minFirstRes.status === "fulfilled" &&
              minDepRaw !== undefined &&
              minFirstRaw !== undefined
            ) {
              setCachedVaultStorageConfig(vaultAddress, {minDepositUsdc, minFirstDepositUsdc}, blockNumber);
            }
          }
          return {minDepositUsdc, minFirstDepositUsdc};
        })();
        storageReadsPromise.catch(() => undefined);

    const depUpperExclusive =
      parsedDepBefore !== null && parsedDepBefore < curDepEpoch ? parsedDepBefore : curDepEpoch;
    const depStart =
      depUpperExclusive > BigInt(MAX_EPOCH_SCAN) ? depUpperExclusive - BigInt(MAX_EPOCH_SCAN) : 1n;
    const redUpperExclusive =
      parsedRedBefore !== null && parsedRedBefore < curRedEpoch ? parsedRedBefore : curRedEpoch;
    const redStart =
      redUpperExclusive > BigInt(MAX_EPOCH_SCAN) ? redUpperExclusive - BigInt(MAX_EPOCH_SCAN) : 1n;

    const depEpochs: bigint[] = [];
    const redEpochs: bigint[] = [];
    const hasAuthenticatedAccount = Boolean(account && account.toLowerCase() !== ZERO_ADDRESS);
    if (hasAuthenticatedAccount) {
      for (let ep = depStart; ep < depUpperExclusive; ep += 1n) depEpochs.push(ep);
      for (let ep = redStart; ep < redUpperExclusive; ep += 1n) redEpochs.push(ep);
    }

    // Batch 2 (oracle/router/epochs/CoW escrow/Morpho Blue) and authenticated userBatch both depend strictly on Batch 1;
    // execute them concurrently at the pinned Batch 1 blockNumber so the entire snapshot completes in 2 sequential RTTs.
    const batch2Calls: Array<
      | {
          address: Address;
          abi: typeof EQUITY_CARRY_ORACLE_ABI;
          functionName: "targetDecimals" | "targetPriceWad" | "isCreditExitHealthy" | "susdfrExitPriceWad";
        }
      | {address: Address; abi: typeof EQUITY_CARRY_ORACLE_ABI; functionName: "morphoPositionHealth"; args: readonly [Address]}
      | {address: Address; abi: typeof EQUITY_CARRY_ORACLE_ABI; functionName: "usdcToSusdfrMin"; args: readonly [bigint, number]}
      | {address: Address; abi: typeof EQUITY_CARRY_ORACLE_ABI; functionName: "susdfrToUsdc"; args: readonly [bigint]}
      | {address: Address; abi: typeof EQUITY_CARRY_VAULT_ABI; functionName: "depositEpoch" | "redeemEpoch"; args: readonly [bigint]}
      | {address: Address; abi: typeof BEST_EXECUTION_ROUTER_ABI; functionName: "susdfrRouteCount" | "targetRouteCount"}
      | {
          address: Address;
          abi: typeof BEST_EXECUTION_ROUTER_ABI;
          functionName: "quoteBestTargetBuy" | "quoteBestSUSDfrBuy";
          args: readonly [bigint, readonly `0x${string}`[]];
        }
      | {
          address: Address;
          abi: typeof COMPLIANCE_REGISTRY_READ_ABI;
          functionName: "isAllowed" | "isJurisdictionBlocked";
          args: readonly [Address];
        }
      | {
          address: Address;
          abi: typeof COW_ORDER_ESCROW_READ_ABI;
          functionName: "activeOrder" | "activeFilledSellAmount" | "hasPendingCleanup";
        }
      | {address: Address; abi: typeof MORPHO_BLUE_READ_ABI; functionName: "position"; args: readonly [Hex, Address]}
      | {address: Address; abi: typeof MORPHO_BLUE_READ_ABI; functionName: "market"; args: readonly [Hex]}
    > = [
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
      {address: complianceAddr, abi: COMPLIANCE_REGISTRY_READ_ABI, functionName: "isAllowed", args: [vaultAddress]},
      {
        address: complianceAddr,
        abi: COMPLIANCE_REGISTRY_READ_ABI,
        functionName: "isJurisdictionBlocked",
        args: [vaultAddress],
      },
    ];
    const cowIdx = cowOrderEscrow ? batch2Calls.length : -1;
    const cowFilledIdx = cowOrderEscrow ? batch2Calls.length + 1 : -1;
    const cowCleanupIdx = cowOrderEscrow ? batch2Calls.length + 2 : -1;
    if (cowOrderEscrow) {
      batch2Calls.push(
        {address: cowOrderEscrow, abi: COW_ORDER_ESCROW_READ_ABI, functionName: "activeOrder"},
        {address: cowOrderEscrow, abi: COW_ORDER_ESCROW_READ_ABI, functionName: "activeFilledSellAmount"},
        {address: cowOrderEscrow, abi: COW_ORDER_ESCROW_READ_ABI, functionName: "hasPendingCleanup"},
      );
    }
    const morphoPosIdx = morphoAddr && marketId ? batch2Calls.length : -1;
    const morphoMktIdx = morphoAddr && marketId ? batch2Calls.length + 1 : -1;
    if (morphoAddr && marketId) {
      batch2Calls.push(
        {address: morphoAddr, abi: MORPHO_BLUE_READ_ABI, functionName: "position", args: [marketId, vaultAddress]},
        {address: morphoAddr, abi: MORPHO_BLUE_READ_ABI, functionName: "market", args: [marketId]},
      );
    }

    const batch2Promise = client.multicall({
      blockNumber,
      multicallAddress: MULTICALL3_ADDRESS,
      batchSize: ECV_MULTICALL_BATCH_SIZE,
      allowFailure: true,
      contracts: batch2Calls,
    });

    const userBatchPromise =
      hasAuthenticatedAccount && account
        ? (() => {
            const userCalls: Array<
              | {address: Address; abi: typeof ERC20_APPROVE_ABI; functionName: "balanceOf"; args: readonly [Address]}
              | {
                  address: Address;
                  abi: typeof ERC20_APPROVE_ABI;
                  functionName: "allowance";
                  args: readonly [Address, Address];
                }
              | {
                  address: Address;
                  abi: typeof EQUITY_CARRY_VAULT_ABI;
                  functionName: "balanceOf" | "isDepositorAllowed";
                  args: readonly [Address];
                }
              | {
                  address: Address;
                  abi: typeof EQUITY_CARRY_VAULT_ABI;
                  functionName: "hasRole";
                  args: readonly [Hex, Address];
                }
              | {
                  address: Address;
                  abi: typeof EQUITY_CARRY_VAULT_ABI;
                  functionName:
                    | "pendingDepositRequest"
                    | "pendingRedeemRequest"
                    | "claimableDepositShares"
                    | "claimableRedeemUsdc"
                    | "claimableRedeemShares";
                  args: readonly [bigint, Address];
                }
              | {
                  address: Address;
                  abi: typeof COMPLIANCE_REGISTRY_READ_ABI;
                  functionName: "isJurisdictionBlocked";
                  args: readonly [Address];
                }
            > = [
              {address: usdcAddr, abi: ERC20_APPROVE_ABI, functionName: "balanceOf", args: [account]},
              {
                address: usdcAddr,
                abi: ERC20_APPROVE_ABI,
                functionName: "allowance",
                args: [account, vaultAddress],
              },
              {
                address: vaultAddress,
                abi: EQUITY_CARRY_VAULT_ABI,
                functionName: "balanceOf",
                args: [account],
              },
              {
                address: vaultAddress,
                abi: EQUITY_CARRY_VAULT_ABI,
                functionName: "isDepositorAllowed",
                args: [account],
              },
              {
                address: vaultAddress,
                abi: EQUITY_CARRY_VAULT_ABI,
                functionName: "hasRole",
                args: [operatorRole, account],
              },
              {
                address: vaultAddress,
                abi: EQUITY_CARRY_VAULT_ABI,
                functionName: "pendingDepositRequest",
                args: [curDepEpoch, account],
              },
              {
                address: complianceAddr,
                abi: COMPLIANCE_REGISTRY_READ_ABI,
                functionName: "isJurisdictionBlocked",
                args: [account],
              },
              {
                address: vaultAddress,
                abi: EQUITY_CARRY_VAULT_ABI,
                functionName: "pendingRedeemRequest",
                args: [curRedEpoch, account],
              },
            ];
            for (const ep of depEpochs) {
              userCalls.push({
                address: vaultAddress,
                abi: EQUITY_CARRY_VAULT_ABI,
                functionName: "claimableDepositShares",
                args: [ep, account],
              });
            }
            for (const ep of redEpochs) {
              userCalls.push({
                address: vaultAddress,
                abi: EQUITY_CARRY_VAULT_ABI,
                functionName: "claimableRedeemUsdc",
                args: [ep, account],
              });
            }
            for (const ep of redEpochs) {
              userCalls.push({
                address: vaultAddress,
                abi: EQUITY_CARRY_VAULT_ABI,
                functionName: "claimableRedeemShares",
                args: [ep, account],
              });
            }
            if (discountRouterAddr) {
              userCalls.push(
                {
                  address: usdcAddr,
                  abi: ERC20_APPROVE_ABI,
                  functionName: "allowance",
                  args: [account, discountRouterAddr],
                },
                {
                  address: vaultAddress,
                  abi: ERC20_APPROVE_ABI,
                  functionName: "allowance",
                  args: [account, discountRouterAddr],
                },
              );
            }
            return client.multicall({
              blockNumber,
              multicallAddress: MULTICALL3_ADDRESS,
              batchSize: ECV_MULTICALL_BATCH_SIZE,
              allowFailure: true,
              contracts: userCalls,
            });
          })()
        : Promise.resolve(null);

    const [batch2, userBatch] = await Promise.all([batch2Promise, userBatchPromise]);
    rethrowIfMulticallTransportFailure(batch2);
    if (userBatch) {
      rethrowIfMulticallTransportFailure(userBatch);
    }

    if (
      batch2.length < 15 ||
      batch2[0]?.status !== "success" ||
      batch2[4]?.status !== "success" ||
      batch2[5]?.status !== "success" ||
      batch2[6]?.status !== "success" ||
      batch2[7]?.status !== "success"
    ) {
      return {status: 502 as const, body: {error: "vault_read_failed"}};
    }

    const targetDecimals = Number(batch2[0].result);
    const morphoHealth =
      batch2[1]?.status === "success" ? (batch2[1].result as readonly [bigint, bigint, bigint, bigint]) : null;
    const morphoHealthUnavailable = morphoHealth === null;
    const targetPriceWad = batch2[2]?.status === "success" ? (batch2[2].result as bigint) : 0n;
    const creditHealthy = batch2[3]?.status === "success" ? Boolean(batch2[3].result) : false;
    const depEp = batch2[4].result as {totalAssetsUsdc: bigint; status: number};
    const redEp = batch2[5].result as {status: number; totalShares: bigint};
    const susdfrRouteCount = Number(batch2[6].result);
    const targetRouteCount = Number(batch2[7].result);
    const bestTargetQuoteOut =
      batch2[8]?.status === "success" ? (batch2[8].result as readonly [bigint, Address, bigint, bigint])[2] : 0n;
    const bestSusdfrQuoteOut =
      batch2[9]?.status === "success" ? (batch2[9].result as readonly [bigint, Address, bigint, bigint])[2] : 0n;
    const oracleSusdfrQuoteOut = batch2[10]?.status === "success" ? (batch2[10].result as bigint) : 0n;
    const trackedCollUsdc = batch2[11]?.status === "success" ? (batch2[11].result as bigint) : null;
    const susdfrExitPriceWad = batch2[12]?.status === "success" ? (batch2[12].result as bigint) : 0n;
    // Fail-closed vault ComplianceRegistry gate (`CRV-ECV-UUPS-04`)
    const vaultKycAllowed =
      batch2[13]?.status === "success" && batch2[14]?.status === "success"
        ? Boolean(batch2[13].result) && !Boolean(batch2[14].result)
        : false;

    // Validate & parse userBatch fail-closed before building final snapshot payload.
    let userUsdcBalance = 0n;
    let userUsdcAllowance = 0n;
    let userUsdcDiscountAllowance = 0n;
    let userShareBalance = 0n;
    let userShareDiscountAllowance = 0n;
    let userAllowlisted = false;
    let userJurisdictionBlocked = false;
    let userDepositEligible = false;
    let userHasOperator = false;
    let userPendingDeposit = 0n;
    let userPendingRedeemShares = 0n;
    const claimableDeposits: Array<{epochId: string; shares: string}> = [];
    const claimableRedeems: Array<{epochId: string; usdcOut: string; shares: string}> = [];

    if (userBatch) {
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
      userJurisdictionBlocked = Boolean(userBatch[6]!.result);
      userPendingRedeemShares = userBatch[7]!.result as bigint;
      userDepositEligible = !userJurisdictionBlocked && (!allowlistEnabled || userAllowlisted);

      const depOffset = STATIC_COUNT;
      const redUsdcOffset = depOffset + depEpochs.length;
      const redSharesOffset = redUsdcOffset + redEpochs.length;
      const discountAllowancesOffset = redSharesOffset + redEpochs.length;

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
      if (discountRouterAddr) {
        // Intentionally conservative 0n fallback if optional discount allowance subcalls fail:
        // triggers an explicit ERC-20 approve rather than skipping approval or failing core vault state.
        const usdcDiscRes = userBatch[discountAllowancesOffset];
        const shareDiscRes = userBatch[discountAllowancesOffset + 1];
        if (usdcDiscRes?.status === "success") {
          userUsdcDiscountAllowance = usdcDiscRes.result as bigint;
        }
        if (shareDiscRes?.status === "success") {
          userShareDiscountAllowance = shareDiscRes.result as bigint;
        }
      }
    }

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

    // Active CoW escrow status parsed directly from Batch 2
    let cowOrderActive = false;
    let cowPendingCleanup = false;
    let cowOrderStatus: "active" | "idle" | "unknown" = cowEscrowReadFailed ? "unknown" : "idle";
    let cowOrderIsTwap = false;
    let cowOrderIsBuy = false;
    let cowOrderNumParts = 0;
    let cowOrderValidTo: bigint | null = null;
    let cowOrderFilledSell: bigint | null = null;
    let cowOrderTotalSell = 0n;

    if (cowIdx >= 0) {
      if (batch2[cowIdx]?.status === "success") {
        const activeTuple = batch2[cowIdx]!.result as readonly [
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
    if (cowFilledIdx >= 0 && batch2[cowFilledIdx]?.status === "success") {
      const filledTuple = batch2[cowFilledIdx]!.result as readonly [bigint, bigint];
      cowOrderFilledSell = filledTuple[0];
      if (filledTuple[1] > 0n) {
        cowOrderTotalSell = filledTuple[1];
      }
    }
    // CRV-ECV-COW-FC2-07: Query `CowOrderEscrow.hasPendingCleanup()` in the same Multicall3 batch;
    // fail closed to `cowOrderStatus = "unknown"` if the subcall fails so settlement exports stay blocked.
    if (cowCleanupIdx >= 0) {
      if (batch2[cowCleanupIdx]?.status === "success") {
        cowPendingCleanup = Boolean(batch2[cowCleanupIdx]!.result);
      } else {
        cowOrderStatus = "unknown";
      }
    }

    // Morpho Blue liquidity & raw debt fallback folded directly into Batch 2 (0 Batch 3 RTTs)
    let debtUsdc: bigint | null = morphoHealth ? morphoHealth[1] : grossAndDebt ? grossAndDebt[1] : null;
    let availableMorphoUsdc: bigint | null = null;

    if (morphoMktIdx >= 0 && batch2[morphoMktIdx]?.status === "success") {
      const mkt = batch2[morphoMktIdx]!.result as {
        totalSupplyAssets: bigint;
        totalSupplyShares: bigint;
        totalBorrowAssets: bigint;
        totalBorrowShares: bigint;
      };
      availableMorphoUsdc =
        mkt.totalSupplyAssets > mkt.totalBorrowAssets ? mkt.totalSupplyAssets - mkt.totalBorrowAssets : 0n;
      if (morphoHealthUnavailable && debtUsdc === null && morphoPosIdx >= 0 && batch2[morphoPosIdx]?.status === "success") {
        const pos = batch2[morphoPosIdx]!.result as {borrowShares: bigint};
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

    const {minDepositUsdc, minFirstDepositUsdc} = await storageReadsPromise;

    return {
      status: 200 as const,
      blockNumber,
      body: {
        vaultAddress,
        symbol,
        minDepositUsdc: minDepositUsdc.toString(),
        minFirstDepositUsdc: minFirstDepositUsdc.toString(),
        managementFeeBps,
        performanceFeeBps,
        susdfrNetApyBps: null as number | null,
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
        userUsdcDiscountAllowance: userUsdcDiscountAllowance.toString(),
        userShareBalance: userShareBalance.toString(),
        userShareDiscountAllowance: userShareDiscountAllowance.toString(),
        discountHook,
        userAllowlisted,
        userJurisdictionBlocked,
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

    if (rpcResult.status !== 200) {
      return rpcResult;
    }
    const susdfrNetApyBps = await awaitBoundedLiveYield();
    return {
      status: 200 as const,
      blockNumber: rpcResult.blockNumber,
      body: {
        ...rpcResult.body,
        susdfrNetApyBps,
      },
    };
  };

  try {
    const result = isCacheableAnonymousDefault
      ? await withCachedEcvState({
          cacheKey: stateCacheKey,
          bypassCache,
          signal: request.signal,
          // Keep coalesced anonymous computes signal-isolated so a single disconnecting visitor cannot poison siblings.
          compute: () => computeState(bypassCache ? request.signal : undefined),
        })
      : await computeState(request.signal);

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
