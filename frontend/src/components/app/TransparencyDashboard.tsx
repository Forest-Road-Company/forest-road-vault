"use client";

/**
 * Transparency dashboard: live protocol balances and parameters come from on-chain multicalls,
 * ratio summaries are derived from those reads, and cumulative historical credit/revenue panels
 * come from server-cached contract event history through the reported block. Every panel links
 * its primary contract address so figures can be reconciled directly on Etherscan.
 */

import {useEffect, useMemo, useState} from "react";
import {parseAbi} from "viem";
import {useReadContract, useReadContracts} from "wagmi";
import {
  CONTRACTS,
  EXPLORER_BASE_URL,
  IS_MAINNET,
  IS_TESTNET,
  NETWORK_NAME,
  SUPPORTS_VAULT_FEE_ACCOUNTING,
} from "@/config/contracts";
import {
  BRIDGE_ABI,
  CONTROLLER_ABI,
  CURATOR_ABI,
  ERC20_ABI,
  QUEUE_ABI,
  REGISTRY_ABI,
  RESERVES_ABI,
  SGROVE_ABI,
  SHARE_DECIMALS,
  VAULT_ABI,
  WATERFALL_ABI,
} from "@/lib/abi";
import {formatUtcMinute, type HistoricalNetDefaultMetrics} from "@/lib/book";
import {fmtAmount, fmtCountdown, shortAddress} from "@/lib/format";
import {formatBps} from "@/lib/yield";
import {queueSettlementStatus} from "@/lib/queue";
import {exitFreezeExposure} from "@/lib/exitFreeze";
import {parseTransparencyHistoryResponse} from "@/lib/transparencyHistory";
import {VERTICALS} from "@/lib/verticals";
import {useNowSeconds} from "@/components/app/useNowSeconds";
import {useVaultExitFreeze} from "@/components/app/useVaultExitFreeze";
import {useBookEconomics} from "@/components/app/useBookEconomics";
import {useCollateralValue} from "@/components/app/useCollateralValue";
import {PROTOCOL_POLL} from "@/lib/polling";

const EXPLORER = EXPLORER_BASE_URL
  ? `${EXPLORER_BASE_URL}/address/`
  : null;
const MULTICALL3_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
const MULTICALL3_BLOCK_ABI = parseAbi([
  "function getBlockNumber() view returns (uint256 blockNumber)",
]);
const QUEUE_RECONCILE_MAX_REQUESTS = 100n;
/**
 * Bounds inner callData bytes for the atomic RedemptionQueue USDfr reconciliation multicall
 * (`USDfr.balanceOf(RedemptionQueue)` + `request(0..N-1)`). For N <= 100, 101 calls × 36 inner
 * bytes = 3,636 bytes <= 4,000 (~22.7 KiB outer `aggregate3` calldata), fitting inside a single
 * `/api/rpc`-compliant Multicall3 batch so physical custody and claimant liabilities always read
 * from the exact same EVM block (H-01 / D060).
 */
export const QUEUE_RECONCILE_MULTICALL_BATCH_SIZE = 4_000;

export function buildQueueReconcileContracts(totalQueueRequests: bigint | undefined) {
  if (
    totalQueueRequests === undefined ||
    totalQueueRequests === 0n ||
    totalQueueRequests > QUEUE_RECONCILE_MAX_REQUESTS ||
    !CONTRACTS.USDfr ||
    !CONTRACTS.RedemptionQueue
  ) {
    return [];
  }
  return [
    {
      address: CONTRACTS.USDfr,
      abi: ERC20_ABI,
      functionName: "balanceOf" as const,
      args: [CONTRACTS.RedemptionQueue] as const,
    },
    ...Array.from({length: Number(totalQueueRequests)}, (_, i) => ({
      address: CONTRACTS.RedemptionQueue!,
      abi: QUEUE_ABI,
      functionName: "request" as const,
      args: [BigInt(i)] as const,
    })),
  ];
}

type RevenueState =
  | {phase: "loading"}
  | {
      phase: "ready";
      originationFees: bigint;
      interestFees: bigint;
      unissuedInterestFees: bigint;
      performanceFees: bigint;
      managementFees: bigint;
    }
  | {phase: "error"};

type CreditPerformanceState =
  | {phase: "loading"}
  | {phase: "ready"; metrics: HistoricalNetDefaultMetrics}
  | {phase: "error"};

export function TransparencyDashboard() {
  // JO-04: zero on the reviewed pre-freeze vault implementation, undefined while unknown.
  const unresolvedPastDueExposure = exitFreezeExposure(useVaultExitFreeze(CONTRACTS.sUSDfr!, PROTOCOL_POLL));
  // A "live" dashboard that freezes at page-load is dishonest, so it polls, every
  // five minutes (a single multicall including MULTICALL3.getBlockNumber(); lib/polling.ts).
  const POLL = PROTOCOL_POLL;
  const [revenue, setRevenue] = useState<RevenueState>({phase: "loading"});
  const [creditPerformance, setCreditPerformance] =
    useState<CreditPerformanceState>({phase: "loading"});
  const [historyBlock, setHistoryBlock] = useState<bigint>();
  const {
    data: headlineData,
    error: headlineError,
    failureReason: headlineFailureReason,
  } = useReadContracts({
    allowFailure: true,
    batchSize: 65_536,
    query: POLL,
    contracts: [
      {address: CONTRACTS.USDfr!, abi: ERC20_ABI, functionName: "totalSupply"},
      {address: CONTRACTS.ReserveManager!, abi: RESERVES_ABI, functionName: "totalBackingValue"},
      {address: CONTRACTS.ReserveManager!, abi: RESERVES_ABI, functionName: "idleReserve"},
      {address: CONTRACTS.ReserveManager!, abi: RESERVES_ABI, functionName: "deployedPrincipal"},
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "totalAssets"},
      {address: CONTRACTS.sUSDfr!, abi: ERC20_ABI, functionName: "totalSupply"},
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "currentExchangeRate"},
      {address: CONTRACTS.CollateralRegistry!, abi: REGISTRY_ABI, functionName: "totalBookExposure"},
      {address: CONTRACTS.ClaimBridge!, abi: BRIDGE_ABI, functionName: "totalOriginated"},
      {address: CONTRACTS.sGROVE!, abi: SGROVE_ABI, functionName: "coverageCapacity"},
      {address: CONTRACTS.sGROVE!, abi: SGROVE_ABI, functionName: "coverageReserve"},
      {address: CONTRACTS.RedemptionQueue!, abi: QUEUE_ABI, functionName: "currentEpoch"},
      {address: CONTRACTS.RedemptionQueue!, abi: QUEUE_ABI, functionName: "epochEndsAt"},
      {address: CONTRACTS.RedemptionQueue!, abi: QUEUE_ABI, functionName: "totalQueuedShares"},
      {address: CONTRACTS.RedemptionQueue!, abi: QUEUE_ABI, functionName: "availableLiquidity"},
      {address: CONTRACTS.RedemptionQueue!, abi: QUEUE_ABI, functionName: "totalRequests"},
      {address: CONTRACTS.RedemptionQueue!, abi: QUEUE_ABI, functionName: "head"},
      {address: CONTRACTS.WaterfallEngine!, abi: WATERFALL_ABI, functionName: "protocolFeeBps"},
      {address: CONTRACTS.WaterfallEngine!, abi: WATERFALL_ABI, functionName: "feeRecipient"},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "poolBalance", args: [1n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "poolBalance", args: [2n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "poolBalance", args: [3n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "poolBalance", args: [4n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "poolBalance", args: [5n]},
      {address: CONTRACTS.WaterfallEngine!, abi: WATERFALL_ABI, functionName: "originationFeeBps", args: [1n]},
      {address: CONTRACTS.WaterfallEngine!, abi: WATERFALL_ABI, functionName: "originationFeeBps", args: [2n]},
      {address: CONTRACTS.WaterfallEngine!, abi: WATERFALL_ABI, functionName: "originationFeeBps", args: [3n]},
      {address: CONTRACTS.WaterfallEngine!, abi: WATERFALL_ABI, functionName: "originationFeeBps", args: [4n]},
      {address: CONTRACTS.WaterfallEngine!, abi: WATERFALL_ABI, functionName: "originationFeeBps", args: [5n]},
      // Atomic backing-invariant & freeze reads in the same Multicall3 batch so supply and
      // recognizedBackingValue can never straddle a mint/burn block boundary.
      {address: CONTRACTS.MintRedeemController!, abi: CONTROLLER_ABI, functionName: "totalUSDfr"},
      {address: CONTRACTS.ReserveManager!, abi: RESERVES_ABI, functionName: "recognizedBackingValue"},
      {address: CONTRACTS.ReserveManager!, abi: RESERVES_ABI, functionName: "reserveLossExitsLocked"},
      // Index 32: pin displayed snapshot block directly to this multicall (WEB-12 / R044a).
      {address: MULTICALL3_ADDRESS, abi: MULTICALL3_BLOCK_ABI, functionName: "getBlockNumber"},
      // Indices 33-34: physical USDC custody check against recorded idle reserve (WEB-10 / D064).
      {address: CONTRACTS.ReserveManager!, abi: RESERVES_ABI, functionName: "idleCustodyShortfall"},
      {address: CONTRACTS.ReserveManager!, abi: RESERVES_ABI, functionName: "observeIdleUSDC"},
      // Indices 35-36: settling epoch state & remaining locked budget (WEB-11 / D066).
      {address: CONTRACTS.RedemptionQueue!, abi: QUEUE_ABI, functionName: "isSettling"},
      {address: CONTRACTS.RedemptionQueue!, abi: QUEUE_ABI, functionName: "settlementBudgetRemaining"},
      // Indices 37-38: physical sUSDfr & USDfr custody held by RedemptionQueue (D060 / DOC-28).
      {address: CONTRACTS.sUSDfr!, abi: ERC20_ABI, functionName: "balanceOf", args: [CONTRACTS.RedemptionQueue!]},
      {address: CONTRACTS.USDfr!, abi: ERC20_ABI, functionName: "balanceOf", args: [CONTRACTS.RedemptionQueue!]},
      // Indices 39-58: per-class CuratorModule target, requirement, headroom & unresolved defaults (WEB-08 / D049).
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "firstLossTarget", args: [1n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "firstLossTarget", args: [2n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "firstLossTarget", args: [3n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "firstLossTarget", args: [4n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "firstLossTarget", args: [5n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "requiredFirstLoss", args: [1n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "requiredFirstLoss", args: [2n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "requiredFirstLoss", args: [3n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "requiredFirstLoss", args: [4n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "requiredFirstLoss", args: [5n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "headroom", args: [1n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "headroom", args: [2n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "headroom", args: [3n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "headroom", args: [4n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "headroom", args: [5n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "unresolvedDefaults", args: [1n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "unresolvedDefaults", args: [2n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "unresolvedDefaults", args: [3n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "unresolvedDefaults", args: [4n]},
      {address: CONTRACTS.CuratorModule!, abi: CURATOR_ABI, functionName: "unresolvedDefaults", args: [5n]},
      // Index 59: Guardian pause state on RedemptionQueue (fail-closed settlement status).
      {address: CONTRACTS.RedemptionQueue!, abi: QUEUE_ABI, functionName: "paused"},
    ],
  });
  const {data: feeData} = useReadContracts({
    query: {enabled: SUPPORTS_VAULT_FEE_ACCOUNTING, ...POLL},
    contracts: [
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "performanceFeeBps"},
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "managementFeeBps"},
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "maxManagementFeeBps"},
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "feeRecipient"},
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "highWaterMark"},
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "feeExchangeRate"},
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "lastFeeAccrual"},
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "managementFeeYear"},
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "maxPerformanceFeeBps"},
    ],
  });

  // Fail closed on any headline multicall transport/refetch error so TanStack Query's stale
  // cached data cannot keep reporting active settlement or live balances during an RPC outage.
  const data = (headlineFailureReason ?? headlineError) ? undefined : headlineData;
  const v = (i: number) =>
    data?.[i]?.status === "success" ? (data[i].result as bigint) : undefined;
  const totalUsdfrEntry = data?.[29];
  const recognizedBackingEntry = data?.[30];
  // Match MintRedeemController.backingInvariantHolds(): compare economic supply
  // (totalUSDfr = physical supply + unissued continuous accrual) against recognizedBackingValue
  // (backing net of physical USDC custody shortfall) from the same atomic multicall.
  const supply =
    totalUsdfrEntry?.status === "success"
      ? (totalUsdfrEntry.result as bigint)
      : !IS_MAINNET && totalUsdfrEntry?.status === "failure"
        ? v(0)
        : undefined;
  const backing =
    recognizedBackingEntry?.status === "success"
      ? (recognizedBackingEntry.result as bigint)
      : !IS_MAINNET && recognizedBackingEntry?.status === "failure"
        ? v(1)
        : undefined;
  const reserveLossExitsLocked =
    data?.[31]?.status === "success" ? (data[31].result as boolean) : undefined;
  const blockNumber = v(32);
  const snapshotBlock = blockNumber;
  const custodyShortfall = v(33);
  const observedIdleRaw =
    data?.[34]?.status === "success"
      ? (data[34].result as readonly [bigint, bigint, bigint] | undefined)
      : undefined;
  const observedIdle =
    Array.isArray(observedIdleRaw) &&
    typeof observedIdleRaw[0] === "bigint" &&
    typeof observedIdleRaw[1] === "bigint" &&
    typeof observedIdleRaw[2] === "bigint"
      ? {recorded: observedIdleRaw[0], live: observedIdleRaw[1], shortfall: observedIdleRaw[2]}
      : undefined;
  const observedIdleSurplus =
    observedIdle && observedIdle.live > observedIdle.recorded
      ? observedIdle.live - observedIdle.recorded
      : 0n;
  const queueIsSettling =
    data?.[35]?.status === "success" ? (data[35].result as boolean) : undefined;
  const queuePaused =
    data?.[59]?.status === "success" ? (data[59].result as boolean) : undefined;
  const queueSettlementBudgetRemaining = v(36);
  const queuePhysicalSusdfr = v(37);
  const headlineQueuePhysicalUsdfr = v(38);
  const queueSettlementFrozen =
    (unresolvedPastDueExposure !== undefined && unresolvedPastDueExposure > 0n) ||
    reserveLossExitsLocked === true;
  const idle = v(2);
  const deployed = v(3);
  const vaultAssets = v(4);
  const vaultShares = v(5);
  const rate = v(6);
  const bookExposure = v(7);
  const facilities = v(8);
  const coverageCapacity = v(9);
  const coverageReserve = v(10);
  const epoch = v(11);
  const epochEndsAt = v(12);
  const queuedShares = v(13);
  const queueLiquidity = v(14);
  const totalQueueRequests = v(15);
  const queueHead = v(16);
  const protocolFeeBps = data?.[17]?.status === "success" ? (data[17].result as number) : undefined;
  const waterfallFeeRecipient = data?.[18]?.status === "success" ? (data[18].result as string) : undefined;
  const curatorPools = [v(19), v(20), v(21), v(22), v(23)];
  const curatorTargets = [v(39), v(40), v(41), v(42), v(43)];
  const curatorRequired = [v(44), v(45), v(46), v(47), v(48)];
  const curatorHeadroom = [v(49), v(50), v(51), v(52), v(53)];
  const curatorUnresolvedDefaults = [v(54), v(55), v(56), v(57), v(58)];
  const curatorClasses = VERTICALS.map((vertical, index) => {
    const pool = curatorPools[index];
    const required = curatorRequired[index];
    const target = curatorTargets[index];
    const derivedHeadroom =
      pool !== undefined && required !== undefined
        ? pool > required
          ? pool - required
          : 0n
        : undefined;
    return {
      classId: index + 1,
      name: vertical.name,
      slug: vertical.slug,
      pool,
      required,
      target,
      headroom: curatorHeadroom[index] ?? derivedHeadroom,
      unresolvedDefaults: curatorUnresolvedDefaults[index],
    };
  });
  const originationFeeBps = [24, 25, 26, 27, 28].map(
    (index) => data?.[index]?.result as number | undefined,
  );
  const hasQueueHead =
    queuedShares !== undefined &&
    queuedShares > 0n &&
    queueHead !== undefined &&
    totalQueueRequests !== undefined &&
    queueHead < totalQueueRequests;
  const {data: headEligibleAt} = useReadContract({
    address: CONTRACTS.RedemptionQueue!,
    abi: QUEUE_ABI,
    functionName: "eligibleToSettleAt",
    args: [queueHead ?? 0n],
    query: {...POLL, enabled: hasQueueHead},
  });
  // H-01 / D060 / DOC-28: atomic single-block reconciliation of queue physical USDfr custody
  // (`balanceOf` at index 0) alongside bounded claimant sums (`request(0..N-1)` at indices 1..N).
  const queueRequestContracts = useMemo(
    () => buildQueueReconcileContracts(totalQueueRequests),
    [totalQueueRequests],
  );
  const {data: queueRequestRows} = useReadContracts({
    contracts: queueRequestContracts,
    allowFailure: true,
    batchSize: QUEUE_RECONCILE_MULTICALL_BATCH_SIZE,
    query: {...POLL, enabled: queueRequestContracts.length > 0},
  });
  const queueClaimantTotals = useMemo(() => {
    if (totalQueueRequests === undefined) return undefined;
    if (totalQueueRequests === 0n) {
      return {
        shares: 0n,
        claimableUsdfr: 0n,
        physicalUsdfr: headlineQueuePhysicalUsdfr,
        capped: false as const,
      };
    }
    if (totalQueueRequests > QUEUE_RECONCILE_MAX_REQUESTS) {
      return {
        shares: queuedShares,
        claimableUsdfr: undefined,
        physicalUsdfr: undefined,
        capped: true as const,
      };
    }
    if (!queueRequestRows || queueRequestRows.length !== 1 + Number(totalQueueRequests)) {
      return undefined;
    }
    const physicalEntry = queueRequestRows[0];
    if (physicalEntry?.status !== "success" || typeof physicalEntry.result !== "bigint") {
      return undefined;
    }
    let shares = 0n;
    let claimableUsdfr = 0n;
    for (let i = 1; i < queueRequestRows.length; i++) {
      const row = queueRequestRows[i];
      if (row.status !== "success" || !Array.isArray(row.result)) return undefined;
      const tuple = row.result as readonly [string, bigint, bigint, bigint, bigint];
      if (typeof tuple[1] !== "bigint" || typeof tuple[2] !== "bigint") return undefined;
      shares += tuple[1];
      claimableUsdfr += tuple[2];
    }
    return {shares, claimableUsdfr, physicalUsdfr: physicalEntry.result, capped: false as const};
  }, [headlineQueuePhysicalUsdfr, queueRequestRows, queuedShares, totalQueueRequests]);
  const queuePhysicalUsdfr =
    queueClaimantTotals !== undefined &&
    !queueClaimantTotals.capped &&
    queueClaimantTotals.physicalUsdfr !== undefined
      ? queueClaimantTotals.physicalUsdfr
      : headlineQueuePhysicalUsdfr;
  const queueSusdfrDelta =
    queuePhysicalSusdfr !== undefined && queuedShares !== undefined
      ? queuePhysicalSusdfr - queuedShares
      : undefined;
  const queueUsdfrDelta =
    queueClaimantTotals !== undefined &&
    !queueClaimantTotals.capped &&
    queueClaimantTotals.physicalUsdfr !== undefined &&
    queueClaimantTotals.claimableUsdfr !== undefined
      ? queueClaimantTotals.physicalUsdfr - queueClaimantTotals.claimableUsdfr
      : undefined;
  const fv = (i: number) => feeData?.[i]?.result as bigint | undefined;
  const performanceFeeBps = feeData?.[0]?.result as number | undefined;
  const managementFeeBps = feeData?.[1]?.result as number | undefined;
  const maxManagementFeeBps = feeData?.[2]?.result as number | undefined;
  const vaultFeeRecipient = feeData?.[3]?.result as string | undefined;
  const highWaterMark = fv(4);
  const feeExchangeRate = fv(5);
  const lastFeeAccrual = fv(6);
  const managementFeeYear = fv(7);
  const maxPerformanceFeeBps = feeData?.[8]?.result as number | undefined;
  const feeRecipientsMatch =
    waterfallFeeRecipient !== undefined && vaultFeeRecipient !== undefined
      ? waterfallFeeRecipient.toLowerCase() === vaultFeeRecipient.toLowerCase()
      : undefined;
  const curatorCapital = curatorPools.every(
    (balance): balance is bigint => balance !== undefined,
  )
    ? curatorPools.reduce((total, balance) => total + balance, 0n)
    : undefined;
  // Gate downstream facility/collateral reads on a live headline facility count so mount never
  // fires duplicate totalOriginated/protocolFeeBps reads and headline errors fail closed across
  // book yield and gross collateral too.
  const bookEnabled = facilities !== undefined;
  const knownProtocolFeeBps = protocolFeeBps !== undefined ? BigInt(protocolFeeBps) : undefined;
  const {metrics: bookYield} = useBookEconomics(facilities, bookEnabled, knownProtocolFeeBps);
  const {metrics: collateralValue} = useCollateralValue(facilities, bookEnabled);
  const grossCollateralAndReserves =
    idle !== undefined && collateralValue?.complete
      ? idle + collateralValue.referenceValue
      : undefined;
  const grossCollateralAndReservesBps =
    grossCollateralAndReserves !== undefined && deployed !== undefined && deployed > 0n
      ? (grossCollateralAndReserves * 10_000n) / deployed
      : null;
  const curatorCapitalBps =
    curatorCapital !== undefined && deployed !== undefined && deployed > 0n
      ? (curatorCapital * 10_000n) / deployed
      : null;
  const backstopReserveBps =
    coverageReserve !== undefined && deployed !== undefined && deployed > 0n
      ? (coverageReserve * 10_000n) / deployed
      : null;

  useEffect(() => {
    const HISTORY_FETCH_TIMEOUT_MS = 30_000;
    const HISTORY_RETRY_DELAY_MS = 30_000;
    let disposed = false;
    let inFlight = false;
    let pendingRefresh = false;
    let lastFailed = false;
    let lastAttemptAt = 0;
    let activeController: AbortController | null = null;
    let nextTimer: ReturnType<typeof setTimeout> | null = null;

    const clearNextTimer = () => {
      if (nextTimer !== null) {
        clearTimeout(nextTimer);
        nextTimer = null;
      }
    };

    const scheduleAfter = (delayMs: number) => {
      clearNextTimer();
      if (disposed) return;
      nextTimer = setTimeout(() => {
        nextTimer = null;
        if (disposed) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        void loadHistory();
      }, delayMs);
    };

    async function loadHistory() {
      if (disposed || inFlight) return;
      clearNextTimer();
      inFlight = true;
      lastAttemptAt = Date.now();
      const controller = new AbortController();
      activeController = controller;
      let timedOut = false;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, HISTORY_FETCH_TIMEOUT_MS);
      try {
        const response = await fetch("/api/transparency/history", {
          headers: {accept: "application/json"},
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`history endpoint returned ${response.status}`);
        const history = parseTransparencyHistoryResponse(await response.json());
        if (disposed) return;
        lastFailed = false;
        setHistoryBlock(history.asOfBlock);
        setRevenue({
          phase: "ready",
          ...history.revenue,
          unissuedInterestFees: history.seniorIncomeBreakdown.unissuedInterestFees,
        });
        setCreditPerformance({phase: "ready", metrics: history.credit});
      } catch {
        if (disposed || (!timedOut && controller.signal.aborted)) return;
        lastFailed = true;
        // Preserve previously loaded figures across transient refresh failures instead of wiping the panel.
        setRevenue((prev) => (prev.phase === "ready" ? prev : {phase: "error"}));
        setCreditPerformance((prev) => (prev.phase === "ready" ? prev : {phase: "error"}));
      } finally {
        clearTimeout(timeoutId);
        inFlight = false;
        if (activeController === controller) activeController = null;
        if (!disposed) {
          if (pendingRefresh) {
            pendingRefresh = false;
            void loadHistory();
          } else {
            scheduleAfter(lastFailed ? HISTORY_RETRY_DELAY_MS : PROTOCOL_POLL.refetchInterval);
          }
        }
      }
    }

    void loadHistory();
    const onVisibilityChange = () => {
      if (disposed || typeof document === "undefined" || document.visibilityState !== "visible") return;
      const interval = lastFailed ? HISTORY_RETRY_DELAY_MS : PROTOCOL_POLL.refetchInterval;
      const elapsed = Date.now() - lastAttemptAt;
      if (elapsed < 0 || elapsed >= interval) {
        if (inFlight) {
          pendingRefresh = true;
        } else {
          void loadHistory();
        }
      } else if (!inFlight && nextTimer === null) {
        scheduleAfter(interval - elapsed);
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      disposed = true;
      clearNextTimer();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      activeController?.abort();
    };
  }, []);

  const totalRevenue =
    revenue.phase === "ready"
      ? revenue.originationFees +
        revenue.interestFees +
        revenue.performanceFees +
        revenue.managementFees
      : undefined;

  const backingOk =
    supply !== undefined && backing !== undefined ? supply <= backing : undefined;
  const now = useNowSeconds();
  const settlementStatus = queueSettlementStatus(
    epochEndsAt,
    queuedShares,
    hasQueueHead ? headEligibleAt : undefined,
    now,
    unresolvedPastDueExposure,
  );
  const settlementStatusText =
    settlementStatus.kind === "exit-frozen"
      ? "settlement paused · awaiting verified loan resolution"
      : settlementStatus.kind === "epoch-open"
        ? `ends in ${fmtCountdown(settlementStatus.secondsRemaining)}`
        : settlementStatus.kind === "queue-empty"
          ? "ended · queue empty"
          : settlementStatus.kind === "head-cooldown"
            ? `ended · head eligible in ${fmtCountdown(settlementStatus.secondsRemaining)}`
            : settlementStatus.kind === "settlement-due"
              ? "ended · keeper settlement due"
              : "–";
  const currentOriginationFee = originationFeeBps.every(
    (fee): fee is number => fee !== undefined,
  )
    ? new Set(originationFeeBps).size === 1
      ? `${formatBps(BigInt(originationFeeBps[0]))} · all classes`
      : VERTICALS.map(
          (vertical, index) => `${vertical.name}: ${formatBps(BigInt(originationFeeBps[index]))}`,
        ).join(" · ")
    : "–";

  const fmt = (x: bigint | undefined, dp = 2) => (x !== undefined ? fmtAmount(x, 18, dp) : "–");
  /* Band figures only: house-style compact notation past $1mm using exact BigInt truncation
     (never float rounding up) so a mainnet-sized number cannot overflow its fifth of the band. */
  const fmtBand = (x: bigint | undefined) => {
    if (x === undefined) return "–";
    const negative = x < 0n;
    const abs = negative ? -x : x;
    const sign = negative ? "-" : "";
    const BILLION = 1_000_000_000n * 10n ** 18n;
    const MILLION = 1_000_000n * 10n ** 18n;
    if (abs >= BILLION) {
      const scaled = (abs * 100n) / BILLION;
      return `${sign}${scaled / 100n}.${(scaled % 100n).toString().padStart(2, "0")}bn`;
    }
    if (abs >= MILLION) {
      const scaled = (abs * 10n) / MILLION;
      return `${sign}${scaled / 10n}.${(scaled % 10n).toString()}mm`;
    }
    return fmtAmount(x, 18, 2);
  };

  return (
    <div className="transparency-console mt-12">
      <div className="transparency-ledger-rail" role="region" aria-label="Live transparency reconciliation path" data-viewport-replay="" data-viewport-reveal="">
        <div><span><i /> Snapshot block</span><strong>{snapshotBlock?.toLocaleString("en-US") ?? "reading"}</strong></div>
        <b aria-hidden><i /></b>
        <div><span>USDfr supply</span><strong>{fmtBand(supply)}</strong></div>
        <b aria-hidden><i /></b>
        <div><span>Backing</span><strong>${fmtBand(backing)}</strong></div>
        <b aria-hidden><i /></b>
        <div><span>Book exposure</span><strong>{bookExposure === undefined ? "—" : `$${fmtAmount(bookExposure, 18, 0)}`}</strong></div>
        <b aria-hidden><i /></b>
        <div><span>Queue</span><strong>{queuedShares === undefined ? "—" : fmtAmount(queuedShares, SHARE_DECIMALS, 0)}</strong></div>
      </div>
      {/* ── Backing invariant ──────────────────────────────────────────
             The house KPI band: the figures a reader should leave with sit
             on navy, not in another white panel among eight. ───────────── */}
      <div className="transparency-invariant navy-band rounded-card p-7 md:p-9" data-viewport-replay="" data-viewport-reveal="">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          {/* This already was the section's heading; it was only marked up as
              a paragraph, which left the page stepping h1 -> h3 at the first
              panel. Styling is unchanged. */}
          <h2 className="text-[11px] font-semibold uppercase tracking-[0.2em] text-on-navy-accent">
            The backing invariant: supply ≤ backing, enforced in-contract
          </h2>
          {backingOk === undefined ? null : backingOk ? (
            <span className="rounded-pill border border-on-navy-line bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.14em] text-on-navy">
              holding
            </span>
          ) : (
            <span className="rounded-pill border border-danger bg-danger px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.14em] text-navy-deepest">
              backing deficit
            </span>
          )}
        </div>
        {/* min-w-0 on every cell: a grid track's default min-width is its content, so one long
            figure would otherwise widen its column and push the neighbouring figures into it
            (reported from a cached build showing pre-compact figures, 22 September). */}
        <div className="transparency-invariant__metrics mt-5">
          <div>
            <p className="text-[11px] font-semibold tracking-[0.04em] text-on-navy-muted">USDfr supply</p>
            <p className="tnum display mt-1 text-[clamp(22px,2vw,36px)] leading-[1.06] text-on-navy [overflow-wrap:anywhere]">{fmtBand(supply)}</p>
            <Reconcile
              addr={IS_MAINNET || totalUsdfrEntry?.status === "success" ? CONTRACTS.MintRedeemController! : CONTRACTS.USDfr!}
              fn={IS_MAINNET || totalUsdfrEntry?.status === "success" ? "totalUSDfr" : "totalSupply"}
            />
          </div>
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-on-navy-muted">Backing value</p>
            <p className="tnum display mt-1 text-[clamp(22px,2vw,36px)] leading-[1.06] text-on-navy [overflow-wrap:anywhere]">${fmtBand(backing)}</p>
            <Reconcile
              addr={CONTRACTS.ReserveManager!}
              fn={IS_MAINNET || recognizedBackingEntry?.status === "success" ? "recognizedBackingValue" : "totalBackingValue"}
            />
          </div>
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-on-navy-muted">
              Gross collateral &amp; reserves
            </p>
            <p className="tnum display mt-1 text-[clamp(22px,2vw,36px)] leading-[1.06] text-on-navy [overflow-wrap:anywhere]">
              {grossCollateralAndReserves !== undefined
                ? `$${fmtBand(grossCollateralAndReserves)}`
                : "–"}
            </p>
            <p className="mt-1 text-[13px] text-on-navy-muted">
              {/* A mark past its freshness window still stands until the next one arrives
                  (owner direction, 2026-09-24), so the figure stays up and says how old the
                  mark behind it is. Only a loan with no mark at all withholds the figure. */}
              {collateralValue && !collateralValue.complete
                ? "collateral mark unavailable"
                : collateralValue?.staleMarkAsOf != null
                  ? `last digital-asset mark ${formatUtcMinute(collateralValue.staleMarkAsOf)}, awaiting update`
                  : grossCollateralAndReservesBps !== null
                  ? `${formatBps(grossCollateralAndReservesBps)} of deployed credit (incl. accrued interest)`
                  : deployed === 0n
                    ? "no funds currently on loan"
                    : "recorded idle reserve + gross loan collateral"}
            </p>
          </div>
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-on-navy-muted">
              Curator first-loss capital
            </p>
            <p className="tnum display mt-1 text-[clamp(22px,2vw,36px)] leading-[1.06] text-on-navy [overflow-wrap:anywhere]">
              {curatorCapital !== undefined ? `$${fmtBand(curatorCapital)}` : "–"}
            </p>
            <p className="mt-1 text-[13px] text-on-navy-muted">
              {curatorCapitalBps !== null
                ? `${formatBps(curatorCapitalBps)} of deployed credit (incl. accrued interest)`
                : "sum of all sector pools"}
            </p>
          </div>
          <div>
            <p className="text-[11px] font-semibold tracking-[0.04em] text-on-navy-muted">
              sGROVE total backstop
            </p>
            <p className="tnum display mt-1 text-[clamp(22px,2vw,36px)] leading-[1.06] text-on-navy [overflow-wrap:anywhere]">
              {coverageReserve !== undefined ? `$${fmtBand(coverageReserve)}` : "–"}
            </p>
            <p className="mt-1 text-[13px] text-on-navy-muted">
              {backstopReserveBps !== null
                ? `${formatBps(backstopReserveBps)} of deployed credit (incl. accrued interest) · $${fmtBand(coverageCapacity)} live callable reserve`
                : `$${fmtBand(coverageCapacity)} live callable reserve`}
            </p>
          </div>
        </div>
        <p className="mt-7 max-w-4xl border-t border-on-navy-line pt-5 text-[13px] leading-relaxed text-on-navy-muted">
          Backing is the protocol&apos;s accounting claim: idle reserves plus
          deployed loan principal and accrued interest. Gross collateral &amp; reserves replaces loan
          principal with the broader collateral reference: receivables scale their
          live outstanding principal by the signed LTV, so the reference amortizes
          with the loan and falls on a write-down, and digital-asset loans use the
          latest m-of-n attested mark, dated when it is older than its class&apos;s
          freshness window, until the next one arrives; closed facilities are excluded. Curator
          capital is
          shown separately because it is subordinated USDfr already backed by this
          same asset pool, not an additional external asset to add a second time.
          The sGROVE figure is its total funded USDfr coverage reserve. A loss
          can call the smaller of its amount and that live shared reserve; each
          draw depletes the same pool.
        </p>
      </div>

      {/* ── Panels ────────────────────────────────────────────────────── */}
      <div className="transparency-modules mt-5">
        <Panel
          title="Reserves"
          eyebrow="Liquidity"
          kind="reserves"
          provenance="On-chain multicall"
          liveDot
          addr={CONTRACTS.ReserveManager!}
        >
          <Row k="Recorded idle USDC" val={`$${fmt(idle)}`} />
          {observedIdle !== undefined ? (
            <Row k="Physical USDC custody" val={`$${fmtAmount(observedIdle.live, 6, 2)}`} />
          ) : null}
          <Row k="Deployed credit face (incl. accrued interest)" val={`$${fmt(deployed)}`} />
          {custodyShortfall !== undefined && custodyShortfall > 0n ? (
            <p role="alert" className="mt-3 rounded-md border border-danger/50 bg-danger/10 px-3 py-2 text-[12.5px] font-medium text-danger">
              Custody shortfall detected: physical USDC custody is ${fmt(custodyShortfall)} below recorded idle reserves.
            </p>
          ) : observedIdleSurplus > 0n ? (
            <p className="mt-3 text-[12.5px] leading-relaxed text-ink-muted">
              Reconciliation note: physical USDC balance exceeds recorded idle reserves by ${fmtAmount(observedIdleSurplus, 6, 6)} USDC (unclassified direct transfer surplus).
            </p>
          ) : null}
        </Panel>

        <Panel
          title="sGROVE backstop"
          eyebrow="Loss protection"
          kind="backstop"
          provenance="On-chain multicall"
          liveDot
          addr={CONTRACTS.sGROVE!}
        >
          <Row k="Live callable reserve" val={`$${fmt(coverageCapacity)}`} />
          <Row k="Funded coverage reserve" val={`$${fmt(coverageReserve)}`} />
          <p className="mt-3 text-[13px] leading-relaxed text-ink-faint">
            Each loss may call min(loss amount, live USDfr coverage reserve).
            There is no per-event cap; draws share and deplete the same reserve.
          </p>
        </Panel>

        <Panel
          title="Redemption queue"
          eyebrow="Redemptions"
          kind="queue"
          provenance="On-chain multicall"
          liveDot
          addr={CONTRACTS.RedemptionQueue!}
        >
          <Row k="Current epoch" val={epoch?.toString() ?? "–"} />
          <Row
            k="Settlement status"
            val={
              queuePaused === true
                ? "paused · queue settlement paused"
                : reserveLossExitsLocked === true
                  ? "frozen · reserve-loss exit lock active"
                  : unresolvedPastDueExposure !== undefined && unresolvedPastDueExposure > 0n
                    ? "settlement paused · awaiting verified loan resolution"
                    : queuePaused === undefined ||
                        reserveLossExitsLocked === undefined ||
                        unresolvedPastDueExposure === undefined ||
                        queueIsSettling === undefined
                      ? "–"
                      : queueIsSettling === true
                        ? "settling epoch in progress"
                        : settlementStatusText
            }
          />
          <Row
            k="Queued shares (claimants)"
            val={queuedShares !== undefined ? `${fmtAmount(queuedShares, SHARE_DECIMALS, 4)} sUSDfr` : "–"}
          />
          {queuePhysicalSusdfr !== undefined ? (
            <Row
              k="Queue sUSDfr custody"
              val={`${fmtAmount(queuePhysicalSusdfr, SHARE_DECIMALS, 4)} sUSDfr`}
            />
          ) : null}
          {queueClaimantTotals && !queueClaimantTotals.capped && queueClaimantTotals.claimableUsdfr !== undefined ? (
            <Row
              k="Claimable USDfr (claimants)"
              val={`${fmt(queueClaimantTotals.claimableUsdfr, 4)} USDfr`}
            />
          ) : null}
          {queuePhysicalUsdfr !== undefined ? (
            <Row
              k="Queue USDfr custody"
              val={`${fmt(queuePhysicalUsdfr, 4)} USDfr`}
            />
          ) : null}
          {queueIsSettling === true ? (
            <Row
              k="Remaining epoch budget"
              val={`$${fmt(queueSettlementBudgetRemaining)}`}
            />
          ) : null}
          <Row k="Current epoch liquidity cap" val={`$${fmt(queueLiquidity)}`} />
          {queueSusdfrDelta !== undefined && queueSusdfrDelta !== 0n ? (
            <p role="status" className="mt-3 text-[12.5px] font-medium text-warn">
              Queue sUSDfr custody reconciliation item:{" "}
              {queueSusdfrDelta > 0n
                ? `+${queueSusdfrDelta.toString()} raw share units (${fmtAmount(queueSusdfrDelta, SHARE_DECIMALS, 6)} sUSDfr) above claimant total (direct transfer surplus).`
                : `${queueSusdfrDelta.toString()} raw share units below claimant total.`}
            </p>
          ) : null}
          {queueUsdfrDelta !== undefined && queueUsdfrDelta !== 0n ? (
            <p role="status" className="mt-2 text-[12.5px] font-medium text-warn">
              Queue USDfr custody reconciliation item:{" "}
              {queueUsdfrDelta > 0n
                ? `+${queueUsdfrDelta.toString()} wei (${fmtAmount(queueUsdfrDelta, 18, 6)} USDfr) above summed claimant balances (unclassified direct transfer surplus).`
                : `${queueUsdfrDelta.toString()} wei below summed claimant balances.`}
            </p>
          ) : null}
          {queueClaimantTotals?.capped ? (
            <p className="mt-2 text-[12px] leading-relaxed text-ink-faint">
              Queue USDfr claimant sum exceeds the {QUEUE_RECONCILE_MAX_REQUESTS.toString()}-request browser read bound; physical USDfr custody is shown above.
            </p>
          ) : null}
          {queueSettlementFrozen || queuePaused === true ? (
            <p className="mt-3 text-[13px] font-medium text-warn">
              Settlement is currently {queuePaused === true ? "paused" : "frozen"} on-chain until{" "}
              {queuePaused === true
                ? "the RedemptionQueue guardian pause"
                : reserveLossExitsLocked
                  ? "the reserve-loss exit lock"
                  : "unresolved past-due exposure"}{" "}
              clears.
            </p>
          ) : null}
        </Panel>

        <Panel
          title="Curator first-loss by class"
          eyebrow="First-loss protection"
          kind="curator"
          provenance="On-chain multicall"
          liveDot
          addr={CONTRACTS.CuratorModule!}
        >
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead>
                <tr className="border-b border-line text-left text-ink-faint">
                  <th scope="col" className="whitespace-nowrap py-2 pr-4 font-medium">Risk class</th>
                  <th scope="col" className="whitespace-nowrap py-2 pr-4 text-right font-medium">Pool balance</th>
                  <th scope="col" className="whitespace-nowrap py-2 pr-4 text-right font-medium">Required first-loss</th>
                  <th scope="col" className="whitespace-nowrap py-2 pr-4 text-right font-medium">First-loss target</th>
                  <th scope="col" className="whitespace-nowrap py-2 pr-4 text-right font-medium">Headroom</th>
                  <th scope="col" className="whitespace-nowrap py-2 text-right font-medium">Unresolved defaults</th>
                </tr>
              </thead>
              <tbody>
                {curatorClasses.map((row) => (
                  <tr key={row.slug} className="border-t border-line">
                    <td className="whitespace-nowrap py-2 pr-4 font-medium text-ink">
                      Class {row.classId} · {row.name}
                    </td>
                    <td className="tnum whitespace-nowrap py-2 pr-4 text-right font-mono text-ink">
                      {row.pool !== undefined ? `$${fmt(row.pool)}` : "–"}
                    </td>
                    <td className="tnum whitespace-nowrap py-2 pr-4 text-right font-mono text-ink">
                      {row.required !== undefined ? `$${fmt(row.required)}` : "–"}
                    </td>
                    <td className="tnum whitespace-nowrap py-2 pr-4 text-right font-mono text-ink">
                      {row.target !== undefined ? `$${fmt(row.target)}` : "–"}
                    </td>
                    <td className="tnum whitespace-nowrap py-2 pr-4 text-right font-mono text-ink">
                      {row.headroom !== undefined ? `$${fmt(row.headroom)}` : "–"}
                    </td>
                    <td className="tnum whitespace-nowrap py-2 text-right font-mono text-ink">
                      {row.unresolvedDefaults !== undefined ? row.unresolvedDefaults.toString() : "–"}
                    </td>
                  </tr>
                ))}
                <tr className="border-t-2 border-line font-semibold">
                  <td className="whitespace-nowrap py-2 pr-4 text-ink">All classes (sum)</td>
                  <td className="tnum whitespace-nowrap py-2 pr-4 text-right font-mono text-ink">
                    {curatorCapital !== undefined ? `$${fmt(curatorCapital)}` : "–"}
                  </td>
                  <td className="tnum whitespace-nowrap py-2 pr-4 text-right font-mono text-ink">
                    {curatorRequired.every((x): x is bigint => x !== undefined)
                      ? `$${fmt(curatorRequired.reduce((a, b) => a + b, 0n))}`
                      : "–"}
                  </td>
                  <td className="tnum whitespace-nowrap py-2 pr-4 text-right font-mono text-ink">
                    {curatorTargets.every((x): x is bigint => x !== undefined)
                      ? `$${fmt(curatorTargets.reduce((a, b) => a + b, 0n))}`
                      : "–"}
                  </td>
                  <td className="tnum whitespace-nowrap py-2 pr-4 text-right font-mono text-ink">
                    {curatorClasses.every((c) => c.headroom !== undefined)
                      ? `$${fmt(curatorClasses.reduce((a, c) => a + c.headroom!, 0n))}`
                      : "–"}
                  </td>
                  <td className="tnum whitespace-nowrap py-2 text-right font-mono text-ink">
                    {curatorUnresolvedDefaults.every((x): x is bigint => x !== undefined)
                      ? curatorUnresolvedDefaults.reduce((a, b) => a + b, 0n).toString()
                      : "–"}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-[12.5px] leading-relaxed text-ink-faint">
            Ordinary facility credit losses draw only from that loan&apos;s own class pool — pools
            do not cross-subsidize ordinary credit losses in other classes. Reserve custody
            incidents (<span className="font-mono">absorbGlobalLoss</span>) and impaired direct
            USDfr exits can draw globally across classes. Headroom is{" "}
            <span className="font-mono">max(0, poolBalance − requiredFirstLoss)</span>, and
            withdrawals also remain frozen per class until timelocked governance explicitly calls{" "}
            <span className="font-mono">liftDefaultFreeze</span> for each recorded default.
          </p>
        </Panel>

        <Panel
          title="sUSDfr vault"
          eyebrow="Senior position"
          kind="vault"
          provenance="On-chain multicall"
          liveDot
          addr={CONTRACTS.sUSDfr!}
        >
          <Row k="Staked assets" val={`${fmt(vaultAssets)} USDfr`} />
          <Row k="Shares outstanding" val={vaultShares !== undefined ? fmtAmount(vaultShares, SHARE_DECIMALS) : "–"} />
          <Row
            k={SUPPORTS_VAULT_FEE_ACCOUNTING ? "Fee-net exchange rate" : "Legacy exchange rate"}
            val={rate !== undefined ? `${fmtAmount(rate, 18, 6)} USDfr/share` : "–"}
          />
          <Row
            k="Performance-fee NAV rate"
            val={
              feeExchangeRate !== undefined
                ? `${fmtAmount(feeExchangeRate, 18, 6)} USDfr/share`
                : SUPPORTS_VAULT_FEE_ACCOUNTING
                  ? "–"
                  : "Not deployed"
            }
          />
          <Row
            k="Global high-water mark"
            val={
              highWaterMark !== undefined
                ? `${fmtAmount(highWaterMark, 18, 6)} USDfr/share`
                : SUPPORTS_VAULT_FEE_ACCOUNTING
                  ? "–"
                  : "Not deployed"
            }
          />
          <Row
            k="Last fee checkpoint"
            val={
              lastFeeAccrual !== undefined &&
              Number.isFinite(Number(lastFeeAccrual) * 1_000) &&
              Math.abs(Number(lastFeeAccrual) * 1_000) <= 8.64e15
                ? new Date(Number(lastFeeAccrual) * 1_000).toISOString()
                : SUPPORTS_VAULT_FEE_ACCOUNTING
                  ? "–"
                  : "Not deployed"
            }
          />
          <p className="mt-3 text-[13px] leading-relaxed text-ink-faint">
            {SUPPORTS_VAULT_FEE_ACCOUNTING
              ? "The displayed exchange rate simulates fees due now. Gross marked fee NAV is the conservative impairment-netted rate tested against the global HWM before fee shares are minted."
              : "The configured legacy testnet vault predates ADR-0031. Fee selectors are disabled and no performance, management, HWM, or fee-checkpoint values are inferred."}
          </p>
        </Panel>

        <Panel
          title="The book"
          eyebrow="Credit portfolio"
          kind="book"
          provenance="On-chain multicall · derived"
          liveDot
          addr={CONTRACTS.CollateralRegistry!}
        >
          <Row k="Facilities originated" val={facilities?.toString() ?? "–"} />
          <Row k="Book exposure" val={`$${fmt(bookExposure)}`} />
          <Row
            k="Performing weighted coupon"
            val={
              bookYield?.performingWeightedAverageBps !== null &&
              bookYield?.performingWeightedAverageBps !== undefined
                ? formatBps(bookYield.performingWeightedAverageBps)
                : "–"
            }
          />
          <Row
            k="All-outstanding contractual coupon"
            val={
              bookYield?.weightedAverageBps !== null &&
              bookYield?.weightedAverageBps !== undefined
                ? formatBps(bookYield.weightedAverageBps)
                : "–"
            }
          />
          <Row
            k="Live contractual principal (performing, incl. capitalized PIK)"
            val={bookYield ? `$${fmt(bookYield.performingPrincipal)}` : "–"}
          />
          <Row
            k="Gross performing coupon run-rate (nominal)"
            val={
              bookYield
                ? `${fmt(bookYield.performingGrossAnnualInterest, 2)} USDfr/yr`
                : "–"
            }
          />
          <Row
            k="Non-performing contractual principal"
            val={bookYield ? `$${fmt(bookYield.nonPerformingPrincipal)}` : "–"}
          />
          <p className="mt-3 text-[13px] leading-relaxed text-ink-faint">
            Nominal gross contractual coupon projection weighted by live contractual principal
            (incl. capitalized PIK, distinct from deployed credit face incl. uncapitalized
            accrued interest and from cumulative original funded principal). Performing rates
            include only Active and Amortizing loans on an annualized 365-day contractual basis
            before Waterfall interest fees and ADR-0031 vault fees; they are not realized cash
            yield or an sUSDfr return.
          </p>
        </Panel>

        <Panel
          title="Historical credit performance"
          eyebrow="Realised outcomes"
          kind="history"
          provenance={
            historyBlock !== undefined
              ? `Cached event history · block ${historyBlock.toLocaleString("en-US")}`
              : "Cached event history"
          }
          addr={CONTRACTS.DefaultManager!}
        >
          <Row
            k="Overall net default rate"
            val={
              creditPerformance.phase === "ready" &&
              creditPerformance.metrics.rateBps !== null
                ? formatBps(creditPerformance.metrics.rateBps)
                : "–"
            }
          />
          <Row
            k="Cumulative realized credit loss (principal & accrued interest written down)"
            val={
              creditPerformance.phase === "ready"
                ? `$${fmt(creditPerformance.metrics.netLoss)}`
                : "–"
            }
          />
          <Row
            k="Cumulative original funded principal"
            val={
              creditPerformance.phase === "ready"
                ? `$${fmt(creditPerformance.metrics.fundedPrincipal)}`
                : "–"
            }
          />
          {VERTICALS.map((vertical, index) => {
            const slice =
              creditPerformance.phase === "ready"
                ? creditPerformance.metrics.byClass.get(index + 1)
                : undefined;
            return (
              <Row
                key={vertical.slug}
                k={vertical.name}
                val={
                  slice?.rateBps !== null && slice?.rateBps !== undefined
                    ? formatBps(slice.rateBps)
                    : "–"
                }
              />
            );
          })}
          <p className="mt-3 text-[13px] leading-relaxed text-ink-faint">
            Cumulative realized credit loss (principal and accrued interest written down after cash
            recoveries) divided by cumulative original funded principal. Because written-down
            accrued interest is included in the numerator, the realized loss rate can exceed 100%.
            Full recoveries contribute zero. Unresolved defaults remain in live risk metrics and
            are not counted as historical loss until realized.
          </p>
          {creditPerformance.phase === "error" ? (
            <p className="mt-2 text-[13px] text-warn">
              Historical credit data is temporarily unavailable.
            </p>
          ) : null}
        </Panel>

        <Panel
          title="Protocol revenue"
          eyebrow="Protocol economics"
          kind="revenue"
          provenance={
            historyBlock !== undefined
              ? `Cached event history · block ${historyBlock.toLocaleString("en-US")}`
              : "Cached event history"
          }
          addr={CONTRACTS.WaterfallEngine!}
        >
          <Row k="Delivered revenue since deployment" val={`${fmt(totalRevenue, 4)} USDfr-equiv.`} />
          <Row
            k="Origination fees collected"
            val={
              revenue.phase === "ready"
                ? `${fmt(revenue.originationFees, 4)} USDfr`
                : "–"
            }
          />
          <Row
            k="Interest fees delivered"
            val={
              revenue.phase === "ready"
                ? `${fmt(revenue.interestFees, 4)} USDfr`
                : "–"
            }
          />
          {revenue.phase === "ready" && revenue.unissuedInterestFees > 0n ? (
            <Row
              k="Unissued accrued interest fees"
              val={`${fmt(revenue.unissuedInterestFees, 4)} USDfr`}
            />
          ) : null}
          <Row
            k="Performance fees"
            val={
              !SUPPORTS_VAULT_FEE_ACCOUNTING
                ? "Not deployed"
                : revenue.phase === "ready"
                ? `${fmt(revenue.performanceFees, 4)} USDfr-equiv.`
                : "–"
            }
          />
          <Row
            k="Management fees"
            val={
              !SUPPORTS_VAULT_FEE_ACCOUNTING
                ? "Not deployed"
                : revenue.phase === "ready"
                ? `${fmt(revenue.managementFees, 4)} USDfr-equiv.`
                : "–"
            }
          />
          <Row
            k="Current origination fee"
            val={currentOriginationFee}
          />
          <Row
            k="Current interest fee"
            val={protocolFeeBps !== undefined ? formatBps(BigInt(protocolFeeBps)) : "–"}
          />
          <Row
            k="Current performance fee"
            val={
              performanceFeeBps !== undefined && maxPerformanceFeeBps !== undefined
                ? `${formatBps(BigInt(performanceFeeBps))} · global HWM · ${formatBps(
                    BigInt(maxPerformanceFeeBps),
                  )} cap`
                : SUPPORTS_VAULT_FEE_ACCOUNTING
                  ? "–"
                  : "Not deployed"
            }
          />
          <Row
            k="Current management fee"
            val={
              managementFeeBps !== undefined && maxManagementFeeBps !== undefined
                ? `${formatBps(BigInt(managementFeeBps))} · ${
                    managementFeeYear !== undefined
                      ? `${Number(managementFeeYear) / 86_400}d basis · `
                      : ""
                  }${formatBps(BigInt(maxManagementFeeBps))} cap`
                : SUPPORTS_VAULT_FEE_ACCOUNTING
                  ? "–"
                  : "Not deployed"
            }
          />
          <Row
            k="Waterfall recipient"
            val={
              waterfallFeeRecipient
                ? shortAddress(waterfallFeeRecipient)
                : "–"
            }
          />
          <Row
            k="Vault recipient"
            val={vaultFeeRecipient ? shortAddress(vaultFeeRecipient) : "–"}
          />
          <p className="mt-3 text-[13px] leading-relaxed text-ink-faint">
            {SUPPORTS_VAULT_FEE_ACCOUNTING
              ? "Event-summed fees at receipt or crystallization. Performance and management amounts are denominated in USDfr at the checkpoint but paid as sUSDfr shares, whose later value can change. Recipient wallet balances are not used because fee assets/shares can be transferred. Principal repayments and depositor income are excluded. The HWM is protocol-wide, not personal cost-basis accounting."
              : "The configured legacy testnet vault has only the Waterfall fee model. Switch to an ADR-0031-compatible vault and ABI version 1 before vault fee reads or claims are shown."}
          </p>
          {feeRecipientsMatch === false ? (
            <p className="mt-2 text-[13px] font-medium text-danger">
              Alert: Waterfall and vault fee recipients do not match.
            </p>
          ) : null}
          {revenue.phase === "error" ? (
            <p className="mt-2 text-[13px] text-warn">
              Historical revenue data is temporarily unavailable.
            </p>
          ) : null}
        </Panel>

        <Panel
          title="Provenance"
          eyebrow="Source & freshness"
          kind="provenance"
          provenance="Metadata"
          addr={CONTRACTS.MintRedeemController!}
        >
          <Row k="Network" val={NETWORK_NAME} />
          <Row k="Multicall snapshot block" val={snapshotBlock?.toString() ?? "–"} />
          <Row k="Cached history through block" val={historyBlock?.toString() ?? "–"} />
          <p className="mt-3 text-[13px] leading-relaxed text-ink-faint">
            Live balances and parameters are read via on-chain multicall pinned to the snapshot
            block above; ratios are derived from those reads; cumulative credit outcomes and
            protocol revenue come from server-cached contract event history through the history
            block shown
            {EXPLORER
              ? ". Click any panel's contract address to reconcile it on Etherscan. "
              : ". This local fork has no block explorer. "}
            {IS_TESTNET ? "Test tokens; no real value." : "Live Ethereum mainnet state."}
          </p>
        </Panel>
      </div>
    </div>
  );
}

type TransparencyPanelKind =
  | "reserves"
  | "backstop"
  | "queue"
  | "curator"
  | "vault"
  | "book"
  | "history"
  | "revenue"
  | "provenance";

function Panel({
  title,
  eyebrow,
  kind,
  provenance,
  liveDot = false,
  addr,
  children,
}: {
  title: string;
  eyebrow: string;
  kind: TransparencyPanelKind;
  provenance: string;
  liveDot?: boolean;
  addr: string;
  children: React.ReactNode;
}) {
  return (
    <article className={`panel transparency-module transparency-module--${kind} p-6`} data-viewport-replay="">
      <header className="transparency-module__head">
        <div className="transparency-module__meta">
          <p>{eyebrow}</p>
          <span>{liveDot ? <i aria-hidden="true" /> : null} {provenance}</span>
        </div>
        <div className="transparency-module__title">
          <h3 className="font-display text-[17px] font-semibold tracking-tight">{title}</h3>
          {EXPLORER ? (
            <a
              href={`${EXPLORER}${addr}`}
              target="_blank"
              rel="noreferrer"
              className="u-link inline-flex min-h-[24px] items-center font-mono text-[11px] text-ink-faint hover:text-accent"
            >
              {addr.slice(0, 6)}…{addr.slice(-4)}
            </a>
          ) : (
            <span className="font-mono text-[11px] text-ink-faint">
              {addr.slice(0, 6)}…{addr.slice(-4)}
            </span>
          )}
        </div>
      </header>
      <div className="transparency-module__body">{children}</div>
    </article>
  );
}

function Row({k, val}: {k: string; val: string}) {
  return (
    <div className="transparency-row">
      <p className="transparency-row__label">{k}</p>
      <p className="transparency-row__value">{val}</p>
    </div>
  );
}

/** Both call sites sit inside the navy backing-invariant band, so this reads
 *  on-navy ink rather than page ink. */
function Reconcile({addr, fn}: {addr: string; fn: string}) {
  if (!EXPLORER) {
    return (
      <span className="mt-1 inline-flex min-h-[24px] items-center font-mono text-[11px] text-on-navy-muted">
        {fn}() · {shortAddress(addr)}
      </span>
    );
  }
  return (
    <a
      href={`${EXPLORER}${addr}#readProxyContract`}
      target="_blank"
      rel="noreferrer"
      className="u-link mt-1 inline-flex min-h-[24px] items-center font-mono text-[11px] text-on-navy-muted hover:text-on-navy"
    >
      {fn}() on Etherscan →
    </a>
  );
}
