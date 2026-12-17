"use client";

/**
 * Redeem, two honest paths (ADR-0010/0018):
 *  - USDfr → USDC (or testnet stable): instant, burns against idle reserves via
 *    MintRedeemController.redeem (at par, or canonical 3-arg pro-rata when impaired;
 *    floors to a whole stable unit, no dust taken).
 *  - sUSDfr → queue: epoch FIFO. Requesting locks shares into the queue; fills happen
 *    at epoch settlement within the liquidity budget; claims are anytime after fill.
 *    Never presented as instant.
 * Below the form: this wallet's queue positions with live fill/claim state.
 */

import dynamic from "next/dynamic";
import {useCallback, useEffect, useId, useMemo, useRef, useState} from "react";
import {parseUnits, zeroAddress, type Address} from "viem";
import {useAccount, usePublicClient, useReadContract, useReadContracts} from "wagmi";
import {CONTRACTS, EXPLORER_BASE_URL, IS_TESTNET, STABLE_SYMBOL} from "@/config/contracts";
import {CONTROLLER_ABI, ERC20_ABI, IMPAIRMENT_SOURCE_ABI, QUEUE_ABI, RESERVES_ABI, SHARE_DECIMALS, VAULT_ABI} from "@/lib/abi";
import {fmtAmount, fmtCountdown} from "@/lib/format";
import {
  analyzeQueuePosition,
  eligibleAtSeconds,
  formatSafeUtcMinute,
  secondsUntilEligible,
  type ScannedQueueEntry,
} from "@/lib/queue";
import {exitFreezeExposure} from "@/lib/exitFreeze";
import {useWriteFlow} from "@/components/app/useWriteFlow";
import {useNowSeconds} from "@/components/app/useNowSeconds";
import {useVaultExitFreeze} from "@/components/app/useVaultExitFreeze";
import {ActionButton, AmountInput, StatusLine, busyLabelFor} from "@/components/app/WriteBits";
import {RedeemRouteVisual} from "@/components/app/ActionRouteVisuals";
import {RestartingEventWatcher} from "@/components/app/RestartingEventWatcher";
import {RemotePanelBoundary, createRetryableDynamic} from "@/components/app/RemotePanelBoundary";
import {ACCOUNT_POLL, EVENT_WATCH_POLL_MS, QUEUE_POLL} from "@/lib/polling";
import {
  baseRedeemBuildEnabled,
  bscRedeemBuildEnabled,
  solanaRedeemBuildEnabled,
} from "@/lib/multichainFlags";
import {NETWORK_TABS_BUSY_HINT, useReportBusy} from "@/components/app/useReportBusy";
import {
  createTabSwitchController,
  networkLabelForSwitch,
  requestWalletNetworkSwitch,
  type EvmSurfaceNetwork,
  type TabSwitchController,
  type TabSwitchRun,
  type WalletSwitchResult,
} from "@/lib/walletChainSwitch";

const {Panel: BscRedeemPanel, reset: resetBscRedeemPanel} = createRetryableDynamic(() =>
  dynamic(() => import("@/components/app/BscRedeemPanel").then((m) => m.BscRedeemPanel), {ssr: false}),
);
const {Panel: BaseRedeemPanel, reset: resetBaseRedeemPanel} = createRetryableDynamic(() =>
  dynamic(() => import("@/components/app/BaseRedeemPanel").then((m) => m.BaseRedeemPanel), {ssr: false}),
);
const {Panel: SolanaRedeemPanel, reset: resetSolanaRedeemPanel} = createRetryableDynamic(() =>
  dynamic(() => import("@/components/app/SolanaRedeemPanel").then((m) => m.SolanaRedeemPanel), {ssr: false}),
);

/** How many trailing queue requests to scan for this wallet's positions. One
 *  multicall regardless of size; on this testnet totalRequests stays far below
 *  this. If it's ever exceeded, the UI says so instead of silently hiding
 *  older (possibly claimable) positions. */
const REQUEST_SCAN_WINDOW = 500n;
const POLL = ACCOUNT_POLL;

/** Read only from the instant-redeem click handler: a clock is never consulted during render. */
function instantRedeemDeadline(): bigint {
  return BigInt(Math.floor(Date.now() / 1_000) + 1_200);
}

type Mode = "instant" | "queue";
type QueuePosition = {
  id: bigint;
  sharesRemaining: bigint;
  assetsClaimable: bigint;
  epochRequested: bigint;
  requestedAt: bigint;
};

/** Ethereum redemption always; BNB Chain, Base, and Solana redemption only when their respective default-OFF build switches are true. */
export function RedeemCard({
  writesEnabled,
  chainOk,
  chainBlockReason,
  onRecheckRpc,
  onSwitchToEthereum,
  switchingToEthereum = false,
  switchToEthereumError,
  onSwitchNetwork,
}: {
  writesEnabled: boolean;
  chainOk: boolean;
  chainBlockReason?: string | null;
  onRecheckRpc?: () => void;
  onSwitchToEthereum?: () => void;
  switchingToEthereum?: boolean;
  switchToEthereumError?: string | null;
  onSwitchNetwork?: (
    target: EvmSurfaceNetwork,
    options?: {forceSwitch?: boolean},
  ) => Promise<WalletSwitchResult>;
}) {
  const {isConnected, chainId, connector} = useAccount();
  const [network, setNetwork] = useState<"ethereum" | "bsc" | "base" | "solana">("ethereum");
  const [visited, setVisited] = useState<{bsc?: boolean; base?: boolean; solana?: boolean}>({});
  const [tabSwitchErrorState, setTabSwitchErrorState] = useState<{
    message: string;
    target: EvmSurfaceNetwork;
  } | null>(null);
  const tabSwitchError = tabSwitchErrorState?.message ?? null;
  const [lastChainId, setLastChainId] = useState(chainId);
  const [lastConnected, setLastConnected] = useState(isConnected);
  const [lastChainOk, setLastChainOk] = useState(chainOk);
  if (
    lastChainId !== chainId ||
    lastConnected !== isConnected ||
    lastChainOk !== chainOk
  ) {
    const chainChanged = lastChainId !== chainId;
    const disconnected = lastConnected && !isConnected;
    setLastChainId(chainId);
    setLastConnected(isConnected);
    setLastChainOk(chainOk);
    if (
      tabSwitchErrorState !== null &&
      (chainChanged ||
        disconnected ||
        (chainOk && tabSwitchErrorState.target === "ethereum"))
    ) {
      setTabSwitchErrorState(null);
    }
  }
  const tabSwitchControllerRef = useRef<TabSwitchController | null>(null);
  const getTabSwitchController = () => {
    if (!tabSwitchControllerRef.current) {
      tabSwitchControllerRef.current = createTabSwitchController();
    }
    return tabSwitchControllerRef.current;
  };
  const runSwitchRef = useRef<TabSwitchRun | null>(null);
  const [ethBusy, setEthBusy] = useState(false);
  const [bscBusy, setBscBusy] = useState(false);
  const [baseBusy, setBaseBusy] = useState(false);
  const [solanaBusy, setSolanaBusy] = useState(false);
  const busy = ethBusy || bscBusy || baseBusy || solanaBusy;
  const runCurrentSwitch: TabSwitchRun | null = busy
    ? null
    : (target, options) =>
        onSwitchNetwork
          ? onSwitchNetwork(target, options)
          : requestWalletNetworkSwitch({
              target,
              isConnected,
              currentChainId: chainId,
              forceSwitch: Boolean(options?.forceSwitch) || (target === "ethereum" && Boolean(onSwitchToEthereum)),
              connector,
            });
  useEffect(() => {
    runSwitchRef.current = runCurrentSwitch;
  });
  useEffect(() => {
    if (!isConnected) {
      tabSwitchControllerRef.current?.cancel();
    }
  }, [isConnected]);
  useEffect(() => {
    tabSwitchControllerRef.current?.notifyChainObserved(chainId);
  }, [chainId]);
  useEffect(() => {
    if (chainOk) {
      tabSwitchControllerRef.current?.notifyEthereumAligned();
    }
  }, [chainOk]);
  useEffect(() => {
    const controller = getTabSwitchController();
    controller.activate();
    return () => {
      controller.dispose();
    };
  }, []);
  const handleCardSwitchToEthereum = onSwitchToEthereum
    ? () => {
        setTabSwitchErrorState(null);
        tabSwitchControllerRef.current?.cancel();
        onSwitchToEthereum();
      }
    : undefined;
  const showBsc = bscRedeemBuildEnabled();
  const showBase = baseRedeemBuildEnabled();
  const showSolana = solanaRedeemBuildEnabled();
  const anyRemote = showBsc || showBase || showSolana;
  const selectNetwork = (n: "ethereum" | "bsc" | "base" | "solana") => {
    setNetwork(n);
    setTabSwitchErrorState(null);
    if (n !== "ethereum") setVisited((v) => (v[n] ? v : {...v, [n]: true}));
    if (busy || n === "solana") {
      tabSwitchControllerRef.current?.cancel();
      return;
    }
    getTabSwitchController().request(
      n,
      () => runSwitchRef.current,
      (message, errTarget) => setTabSwitchErrorState({message, target: errTarget}),
      runCurrentSwitch,
    );
  };
  if (!anyRemote) {
    return (
      <div id="redeem-card" className="panel app-action-card app-action-card--redeem flex scroll-mt-24 flex-col p-6" data-viewport-replay="">
        <EthereumRedeemCard
          writesEnabled={writesEnabled}
          chainOk={chainOk}
          chainBlockReason={chainBlockReason}
          onRecheckRpc={onRecheckRpc}
          onSwitchToEthereum={onSwitchToEthereum}
          switchingToEthereum={switchingToEthereum}
          switchToEthereumError={switchToEthereumError}
          active
        />
      </div>
    );
  }
  const networks = (["ethereum", ...(showBsc ? ["bsc"] : []), ...(showBase ? ["base"] : []), ...(showSolana ? ["solana"] : [])]) as readonly ("ethereum" | "bsc" | "base" | "solana")[];
  // Corrovera BP-W3-02: the tabs are disabled while any card under them has a transaction in flight.
  return (
    <div id="redeem-card" className="panel app-action-card app-action-card--redeem flex scroll-mt-24 flex-col p-6" data-viewport-replay="">
      <h3 className="font-display text-[16px] font-semibold tracking-tight">Redeem</h3>
      <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="Redemption network">
        {networks.map((n) => (
          <button
            key={n}
            type="button"
            aria-pressed={network === n} disabled={busy} onClick={() => selectNetwork(n)}
            className={`min-h-9 rounded-pill border px-3 py-2 text-[12px] disabled:cursor-not-allowed disabled:opacity-50 ${
              network === n ? "border-accent bg-accent-faint text-accent" : "border-line text-ink-faint"
            }`}
          >
            {n === "ethereum" ? "Ethereum" : n === "bsc" ? "BNB Chain" : n === "base" ? "Base" : "Solana"}
          </button>
        ))}
      </div>
      {tabSwitchError ? <p role="status" className="mt-2 text-[12px] leading-snug text-danger">{tabSwitchError}</p> : null}
      {busy ? <p role="status" className="mt-2 text-[12px] text-ink-muted">{NETWORK_TABS_BUSY_HINT}</p> : null}
      <div hidden={network !== "ethereum"} className={network === "ethereum" ? "flex flex-1 flex-col" : undefined}>
        <EthereumRedeemCard
          writesEnabled={writesEnabled}
          chainOk={chainOk}
          chainBlockReason={chainBlockReason}
          onRecheckRpc={onRecheckRpc}
          onSwitchToEthereum={handleCardSwitchToEthereum}
          switchingToEthereum={switchingToEthereum}
          switchToEthereumError={switchToEthereumError}
          active={network === "ethereum"}
          hideHeading
          onBusyChange={setEthBusy}
        />
      </div>
      {showBsc && (visited.bsc || network === "bsc" || bscBusy) ? <div hidden={network !== "bsc"} className={network === "bsc" ? "flex flex-1 flex-col" : undefined}><RemotePanelBoundary label="BNB Chain redemption panel" onError={() => setBscBusy(false)} onRetry={resetBscRedeemPanel}><BscRedeemPanel active={network === "bsc"} onBusyChange={setBscBusy} /></RemotePanelBoundary></div> : null}
      {showBase && (visited.base || network === "base" || baseBusy) ? <div hidden={network !== "base"} className={network === "base" ? "flex flex-1 flex-col" : undefined}><RemotePanelBoundary label="Base redemption panel" onError={() => setBaseBusy(false)} onRetry={resetBaseRedeemPanel}><BaseRedeemPanel active={network === "base"} onBusyChange={setBaseBusy} /></RemotePanelBoundary></div> : null}
      {showSolana && (visited.solana || network === "solana" || solanaBusy) ? <div hidden={network !== "solana"} className={network === "solana" ? "flex flex-1 flex-col" : undefined}><RemotePanelBoundary label="Solana redemption panel" onError={() => setSolanaBusy(false)} onRetry={resetSolanaRedeemPanel}><SolanaRedeemPanel active={network === "solana"} onBusyChange={setSolanaBusy} /></RemotePanelBoundary></div> : null}
    </div>
  );
}

function EthereumRedeemCard({
  writesEnabled,
  chainOk,
  chainBlockReason,
  onRecheckRpc,
  onSwitchToEthereum,
  switchingToEthereum = false,
  switchToEthereumError,
  active = true,
  hideHeading = false,
  onBusyChange,
}: {
  writesEnabled: boolean;
  chainOk: boolean;
  chainBlockReason?: string | null;
  onRecheckRpc?: () => void;
  onSwitchToEthereum?: () => void;
  switchingToEthereum?: boolean;
  switchToEthereumError?: string | null;
  active?: boolean;
  hideHeading?: boolean;
  onBusyChange?: (busy: boolean) => void;
}) {
  const {address} = useAccount();
  const chainBlockId = useId();
  const publicClient = usePublicClient();
  const [mode, setMode] = useState<Mode>("instant");
  const [amount, setAmount] = useState("");
  const [lookupIdText, setLookupIdText] = useState("");
  const [expandedDiagnosticIds, setExpandedDiagnosticIds] = useState<Record<string, boolean>>({});
  const [acknowledgedCooldown, setAcknowledgedCooldown] = useState<bigint | null>(null);
  const [acknowledgedSubParQuote, setAcknowledgedSubParQuote] = useState<string | null>(null);
  const [queueApprovalConfirmed, setQueueApprovalConfirmed] = useState(false);
  const [preparingInstant, setPreparingInstant] = useState(false);
  const [prepOwner, setPrepOwner] = useState(address);
  if (prepOwner !== address) {
    setPrepOwner(address);
    setAmount("");
    setLookupIdText("");
    setExpandedDiagnosticIds({});
    setAcknowledgedCooldown(null);
    setAcknowledgedSubParQuote(null);
    setQueueApprovalConfirmed(false);
    if (preparingInstant) setPreparingInstant(false);
  }
  const preparingInstantRef = useRef(false);
  const mountedRef = useRef(true);
  const instantPrepGenRef = useRef(0);
  const flow = useWriteFlow();
  const claimFlow = useWriteFlow();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      instantPrepGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    instantPrepGenRef.current += 1;
    preparingInstantRef.current = false;
  }, [address]);

  const usdfr = CONTRACTS.USDfr!;
  const vault = CONTRACTS.sUSDfr!;
  const controller = CONTRACTS.MintRedeemController!;
  const queue = CONTRACTS.RedemptionQueue!;
  // ── Reads ────────────────────────────────────────────────────────────
  const {data: usdfrBalance, isLoading: usdfrBalanceLoading} = useReadContract({
    address: usdfr, abi: ERC20_ABI, functionName: "balanceOf",
    args: address ? [address] : undefined, query: {enabled: Boolean(address) && active, ...POLL},
  });
  const {data: shareBalance, isLoading: shareBalanceLoading} = useReadContract({
    address: vault, abi: ERC20_ABI, functionName: "balanceOf",
    args: address ? [address] : undefined, query: {enabled: Boolean(address) && active, ...POLL},
  });
  const {data: shareAllowance} = useReadContract({
    address: vault, abi: ERC20_ABI, functionName: "allowance",
    args: address ? [address, queue] : undefined, query: {enabled: Boolean(address) && active, ...POLL},
  });
  const readOrUndefined = <T,>(read: {
    data: unknown;
    error?: unknown;
    failureReason?: unknown;
  }): T | undefined =>
    (read.failureReason ?? read.error) ? undefined : (read.data as T | undefined);
  // Queue state changes without user action (epoch boundary, keeper closes), poll it so the
  // countdown and settle badge don't freeze at page-load; clear stale cached values on refetch errors.
  const epochEndsAtRead = useReadContract({
    address: queue, abi: QUEUE_ABI, functionName: "epochEndsAt", query: {enabled: active, ...QUEUE_POLL},
  });
  const epochEndsAt = readOrUndefined<bigint>(epochEndsAtRead);
  const refetchEpochEndsAt = epochEndsAtRead.refetch;
  const isSettlingRead = useReadContract({
    address: queue, abi: QUEUE_ABI, functionName: "isSettling", query: {enabled: active, ...QUEUE_POLL},
  });
  const isSettling = readOrUndefined<boolean>(isSettlingRead);
  const refetchIsSettling = isSettlingRead.refetch;
  const settlementBudgetRead = useReadContract({
    address: queue,
    abi: QUEUE_ABI,
    functionName: "settlementBudgetRemaining",
    query: {enabled: active && isSettling === true, ...QUEUE_POLL},
  });
  const settlementBudgetRemaining = readOrUndefined<bigint>(settlementBudgetRead);
  const refetchSettlementBudget = settlementBudgetRead.refetch;
  const {data: totalRequests, refetch: refetchTotalRequests} = useReadContract({
    address: queue, abi: QUEUE_ABI, functionName: "totalRequests", query: {enabled: active, ...QUEUE_POLL},
  });
  const {data: redeemCooldown, refetch: refetchRedeemCooldown} = useReadContract({
    address: queue, abi: QUEUE_ABI, functionName: "redeemCooldown", query: {enabled: active, ...QUEUE_POLL},
  });
  const {data: impairmentSourceAddress} = useReadContract({
    address: vault, abi: VAULT_ABI, functionName: "impairmentSource", query: {enabled: active, ...QUEUE_POLL},
  });
  const hasImpairmentSource = Boolean(
    impairmentSourceAddress && impairmentSourceAddress !== zeroAddress,
  );
  const {data: pendingSeniorImpairment} = useReadContract({
    address: (impairmentSourceAddress ?? zeroAddress) as Address,
    abi: IMPAIRMENT_SOURCE_ABI,
    functionName: "pendingSeniorImpairment",
    query: {enabled: active && hasImpairmentSource, ...QUEUE_POLL},
  });
  // JO-04 + WEB-D02: fail-closed settlement freeze reads. `useVaultExitFreeze` returns 0n only
  // on a confirmed zero exposure or the reviewed pre-freeze implementation (never on a failed RPC),
  // and `reserveLossExitsLocked` clears cached data on any refetch failure.
  const unresolvedPastDueExposure = exitFreezeExposure(useVaultExitFreeze(vault, QUEUE_POLL, active));
  const reserveLossRead = useReadContract({
    address: CONTRACTS.ReserveManager!,
    abi: RESERVES_ABI,
    functionName: "reserveLossExitsLocked",
    query: {enabled: active, ...QUEUE_POLL},
  });
  const reserveLossExitsLocked =
    (reserveLossRead.failureReason ?? reserveLossRead.error)
      ? undefined
      : (reserveLossRead.data as boolean | undefined);
  const queueSettlementFrozen =
    (unresolvedPastDueExposure !== undefined && unresolvedPastDueExposure > 0n) ||
    reserveLossExitsLocked === true;
  const exitImpaired = (pendingSeniorImpairment ?? 0n) > 0n;

  // USDfr is 18-dec; sUSDfr shares are 24-dec (ERC-4626 decimals offset).
  const decimals = mode === "instant" ? 18 : SHARE_DECIMALS;
  let parsed: bigint | null = null;
  try {
    parsed = amount ? parseUnits(amount, decimals) : null;
  } catch {
    parsed = null;
  }

  // Direct USDfr -> USDC preview: captures both par and sub-par pro-rata settlements.
  const {
    data: instantPreviewRaw,
    isLoading: instantPreviewLoading,
    isError: instantPreviewError,
  } = useReadContract({
    address: controller,
    abi: CONTROLLER_ABI,
    functionName: "previewRedeem",
    args: parsed !== null && parsed > 0n ? [parsed] : undefined,
    query: {enabled: active && mode === "instant" && parsed !== null && parsed > 0n, ...POLL},
  });
  const instantQuote =
    Array.isArray(instantPreviewRaw) &&
    typeof instantPreviewRaw[0] === "bigint" &&
    typeof instantPreviewRaw[1] === "bigint"
      ? {usdcOut: instantPreviewRaw[0], usdfrIn: instantPreviewRaw[1]}
      : null;
  const instantRedeemable =
    instantQuote !== null && instantQuote.usdcOut > 0n && instantQuote.usdfrIn > 0n;
  const parUsdcOut = parsed !== null ? parsed / 10n ** 12n : 0n;
  const instantSubPar =
    mode === "instant" &&
    instantRedeemable &&
    parUsdcOut > 0n &&
    instantQuote.usdcOut < parUsdcOut;
  const subParQuoteKey =
    instantSubPar && parsed !== null && instantQuote !== null
      ? `${parsed.toString()}:${instantQuote.usdcOut.toString()}`
      : null;
  const subParAcknowledged =
    subParQuoteKey !== null && acknowledgedSubParQuote === subParQuoteKey;

  // ADR-0022 Option Y: a queued exit settles at the CONSERVATIVE redemption NAV
  // (`totalAssets - pendingSeniorImpairment`), not the deposit NAV. Previewing with
  // `convertToAssets` overstated what the user would receive during exactly the window the
  // conservative mark exists for, a declared-but-unrealized default. `previewRedeem` is the
  // number the contract will actually use.
  const {data: previewAssets} = useReadContract({
    address: vault, abi: VAULT_ABI, functionName: "previewRedeem",
    args: parsed !== null && parsed > 0n ? [parsed] : undefined,
    query: {enabled: active && mode === "queue" && parsed !== null && parsed > 0n, ...POLL},
  });

  // The deposit-price figure, read only so the UI can DISCLOSE a gap rather than hide it.
  const {data: depositPriceAssets} = useReadContract({
    address: vault, abi: VAULT_ABI, functionName: "convertToAssets",
    args: parsed !== null && parsed > 0n ? [parsed] : undefined,
    query: {enabled: active && mode === "queue" && parsed !== null && parsed > 0n, ...POLL},
  });

  // ── This wallet's queue positions (bounded trailing scan) ────────────
  const scanFrom = useMemo(() => {
    if (totalRequests === undefined || totalRequests === 0n) return 0n;
    return totalRequests > REQUEST_SCAN_WINDOW ? totalRequests - REQUEST_SCAN_WINDOW : 0n;
  }, [totalRequests]);
  const scanIds = useMemo(() => {
    if (totalRequests === undefined || totalRequests === 0n) return [] as bigint[];
    const ids: bigint[] = [];
    for (let i = scanFrom; i < totalRequests; i++) ids.push(i);
    return ids;
  }, [scanFrom, totalRequests]);

  const {data: scanned, refetch: refetchScanned} = useReadContracts({
    contracts: scanIds.map((id) => ({
      address: queue, abi: QUEUE_ABI, functionName: "request", args: [id] as const,
    })),
    query: {
      enabled: active && scanIds.length > 0 && Boolean(address),
      // Fallback for transports that cannot maintain an event watcher.
      ...QUEUE_POLL,
    },
  });

  const lookupId = useMemo(() => {
    if (!/^\d+$/.test(lookupIdText)) return undefined;
    if (totalRequests === undefined) return undefined;
    const id = BigInt(lookupIdText);
    if (id >= totalRequests) return undefined;
    return id;
  }, [lookupIdText, totalRequests]);
  const {data: lookedUpRequest, refetch: refetchLookedUpRequest} = useReadContract({
    address: queue,
    abi: QUEUE_ABI,
    functionName: "request",
    args: lookupId !== undefined ? [lookupId] : undefined,
    query: {enabled: active && lookupId !== undefined && Boolean(address), ...POLL},
  });

  const scannedEntries = useMemo(() => {
    const entries: ScannedQueueEntry[] = [];
    const list = scanned ?? [];
    for (let i = 0; i < list.length; i += 1) {
      const id = scanIds[i];
      const result = list[i]?.result as
        | readonly [string, bigint, bigint, bigint, bigint]
        | undefined;
      if (id !== undefined && result) {
        entries.push({
          id,
          sharesRemaining: result[1],
          requestedAt: result[4],
        });
      }
    }
    return entries;
  }, [scanned, scanIds]);

  const myRequests = useMemo(() => {
    if (!address) return [] as QueuePosition[];
    const positions = (scanned ?? [])
      .map((r, i) => ({id: scanIds[i], result: r.result as
        readonly [string, bigint, bigint, bigint, bigint] | undefined}))
      .filter((r) => r.result && r.result[0].toLowerCase() === address.toLowerCase())
      .map((r) => ({
        id: r.id,
        sharesRemaining: r.result![1],
        assetsClaimable: r.result![2],
        epochRequested: r.result![3],
        requestedAt: r.result![4],
      }));
    const direct = lookedUpRequest as
      readonly [string, bigint, bigint, bigint, bigint] | undefined;
    if (
      lookupId !== undefined &&
      direct &&
      direct[0].toLowerCase() === address.toLowerCase() &&
      !positions.some((position) => position.id === lookupId)
    ) {
      positions.push({
        id: lookupId,
        sharesRemaining: direct[1],
        assetsClaimable: direct[2],
        epochRequested: direct[3],
        requestedAt: direct[4],
      });
    }
    return positions;
  }, [scanned, scanIds, address, lookupId, lookedUpRequest]);

  // Gate FIFO diagnostic reads on actual active queued positions so disconnected visitors and
  // wallets with zero queued requests do not poll head/paused/minRedemptionValue/previewRedeem.
  const hasActiveQueuedRequest = myRequests.some((r) => r.sharesRemaining > 0n);
  const availableLiquidityRead = useReadContract({
    address: queue,
    abi: QUEUE_ABI,
    functionName: "availableLiquidity",
    query: {enabled: active && (mode === "queue" || hasActiveQueuedRequest), ...QUEUE_POLL},
  });
  const availableLiquidity = readOrUndefined<bigint>(availableLiquidityRead);
  const refetchAvailableLiquidity = availableLiquidityRead.refetch;
  const queuePausedRead = useReadContract({
    address: queue,
    abi: QUEUE_ABI,
    functionName: "paused",
    query: {enabled: active && (mode === "queue" || hasActiveQueuedRequest), ...QUEUE_POLL},
  });
  const queuePaused = readOrUndefined<boolean>(queuePausedRead);
  const refetchQueuePaused = queuePausedRead.refetch;
  const queueHeadRead = useReadContract({
    address: queue,
    abi: QUEUE_ABI,
    functionName: "head",
    query: {enabled: active && hasActiveQueuedRequest, ...QUEUE_POLL},
  });
  const queueHead = readOrUndefined<bigint>(queueHeadRead);
  const refetchQueueHead = queueHeadRead.refetch;
  const minRedemptionValueRead = useReadContract({
    address: queue,
    abi: QUEUE_ABI,
    functionName: "minRedemptionValue",
    query: {enabled: active && hasActiveQueuedRequest, ...QUEUE_POLL},
  });
  const minRedemptionValue = readOrUndefined<bigint>(minRedemptionValueRead);
  const refetchMinRedemptionValue = minRedemptionValueRead.refetch;
  const exitPricePerShareRead = useReadContract({
    address: vault,
    abi: VAULT_ABI,
    functionName: "previewRedeem",
    args: [10n ** BigInt(SHARE_DECIMALS)],
    query: {enabled: active && hasActiveQueuedRequest, ...QUEUE_POLL},
  });
  const exitPricePerShareUsdfr = readOrUndefined<bigint>(exitPricePerShareRead);
  const refetchExitPricePerShare = exitPricePerShareRead.refetch;

  // Keeper settlement happens outside this browser, so the app's write-flow
  // invalidation cannot see it. Refresh only queries whose `enabled` condition
  // is currently true (imperative `.refetch()` in TanStack Query bypasses `enabled: false`).
  const queueLogRefetchRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    queueLogRefetchRef.current = () => {
      void refetchEpochEndsAt();
      void refetchIsSettling();
      if (isSettling === true) void refetchSettlementBudget();
      if (mode === "queue" || hasActiveQueuedRequest) {
        void refetchAvailableLiquidity();
        void refetchQueuePaused();
      }
      if (hasActiveQueuedRequest) {
        void refetchQueueHead();
        void refetchMinRedemptionValue();
        void refetchExitPricePerShare();
      }
      void refetchTotalRequests();
      void refetchRedeemCooldown();
      if (address && scanIds.length > 0) void refetchScanned();
      if (address && lookupId !== undefined) void refetchLookedUpRequest();
    };
  }, [
    address,
    hasActiveQueuedRequest,
    isSettling,
    lookupId,
    mode,
    refetchAvailableLiquidity,
    refetchEpochEndsAt,
    refetchExitPricePerShare,
    refetchIsSettling,
    refetchLookedUpRequest,
    refetchMinRedemptionValue,
    refetchQueueHead,
    refetchQueuePaused,
    refetchRedeemCooldown,
    refetchScanned,
    refetchSettlementBudget,
    refetchTotalRequests,
    scanIds.length,
  ]);
  const onQueueLogs = useCallback(() => {
    queueLogRefetchRef.current();
  }, []);

  const lookupOwner = (
    lookedUpRequest as readonly [string, bigint, bigint, bigint, bigint] | undefined
  )?.[0];
  const lookupIsOutOfRange =
    /^\d+$/.test(lookupIdText) &&
    totalRequests !== undefined &&
    BigInt(lookupIdText) >= totalRequests;
  const lookupBelongsToAnotherWallet =
    lookupId !== undefined &&
    lookupOwner !== undefined &&
    address !== undefined &&
    lookupOwner.toLowerCase() !== address.toLowerCase();

  // ── Actions ──────────────────────────────────────────────────────────
  const needsApproval =
    mode === "queue" && parsed !== null && parsed > 0n &&
    shareAllowance !== undefined && shareAllowance < parsed;
  // Bind the acknowledgement to the value the user actually saw. A governance
  // change to the live cooldown invalidates an earlier acknowledgement.
  const queueAcknowledged =
    redeemCooldown !== undefined && acknowledgedCooldown === redeemCooldown;
  // Instant redeem is KYC-gated on-chain; the queue paths are not, the UI
  // mirrors the contracts exactly (never stricter, never looser).
  const actionAllowed = mode === "instant" ? writesEnabled : chainOk;
  // Queue mode needs the share allowance LOADED for an honest Approve/Request label.
  // Instant mode fails closed until previewRedeem returns a positive quote (never submitting
  // minUsdcOut = 0 or slipping back to 1-arg redeem), and requires explicit acknowledgement when sub-par.
  const writeBusy = flow.busy || preparingInstant;
  useReportBusy(flow.busy || claimFlow.busy || preparingInstant, onBusyChange);
  const canSubmit =
    actionAllowed && parsed !== null && parsed > 0n && !writeBusy &&
    (mode === "instant"
      ? instantRedeemable && (!instantSubPar || subParAcknowledged)
      : shareAllowance !== undefined &&
        (needsApproval || (redeemCooldown !== undefined && queueAcknowledged)));

  const act = () => {
    if (parsed === null || writeBusy) return;
    if (mode === "instant") {
      if (!instantRedeemable || instantQuote === null || preparingInstantRef.current) return;
      const runInstant = (deadline: bigint) => {
        flow.run({
          address: controller,
          abi: CONTROLLER_ABI,
          functionName: "redeem",
          args: [parsed, instantQuote.usdcOut, deadline],
          onSuccess: () => {
            setAmount("");
            setAcknowledgedSubParQuote(null);
          },
        });
      };
      if (!publicClient) {
        runInstant(instantRedeemDeadline());
        return;
      }
      const prepGen = ++instantPrepGenRef.current;
      preparingInstantRef.current = true;
      setPreparingInstant(true);
      void publicClient
        .getBlock()
        .then((block) => block.timestamp + 1_200n)
        .catch(() => instantRedeemDeadline())
        .then((deadline) => {
          if (!mountedRef.current || instantPrepGenRef.current !== prepGen) return;
          runInstant(deadline);
        })
        .finally(() => {
          if (instantPrepGenRef.current === prepGen) {
            preparingInstantRef.current = false;
            if (mountedRef.current) setPreparingInstant(false);
          }
        });
    } else if (needsApproval) {
      setQueueApprovalConfirmed(false);
      flow.run({
        address: vault,
        abi: ERC20_ABI,
        functionName: "approve",
        args: [queue, parsed],
        onSuccess: () => setQueueApprovalConfirmed(true),
      });
    } else if (queueAcknowledged) {
      setQueueApprovalConfirmed(false);
      flow.run({
        address: queue, abi: QUEUE_ABI, functionName: "requestRedeem",
        args: [parsed],
        onSuccess: () => {
          setAmount("");
          setAcknowledgedCooldown(null);
        },
      });
    }
  };
  const showQueueApprovalConfirmed =
    mode === "queue" && queueApprovalConfirmed && flow.status.phase === "success" && chainOk && parsed !== null && parsed > 0n;

  const now = useNowSeconds(30_000, active);
  // A lapsed heartbeat is left in the past on purpose: when nothing is eligible the keeper's
  // close abandons without advancing it, so the next request settles as soon as its hold ends.
  // Counting down to a time already gone would read "ends in now" for as long as that lasts.
  const epochOpen = epochEndsAt !== undefined && now !== null && Number(epochEndsAt) <= now;
  const epochCountdown =
    epochEndsAt !== undefined && now !== null ? fmtCountdown(Number(epochEndsAt) - now) : null;
  const cooldownDuration =
    redeemCooldown !== undefined ? fmtCountdown(Number(redeemCooldown)) : null;

  const balanceShown = mode === "instant" ? usdfrBalance : shareBalance;
  const balanceLoading = mode === "instant" ? usdfrBalanceLoading : shareBalanceLoading;
  const symbol = mode === "instant" ? "USDfr" : "sUSDfr";
  const activeRequests = myRequests.filter((r) => r.sharesRemaining > 0n || r.assetsClaimable > 0n);
  const completedRequests = myRequests.filter((r) => r.sharesRemaining === 0n && r.assetsClaimable === 0n);

  return (
    <>
      <RestartingEventWatcher
        label="redeem.queue_watcher"
        address={active && (mode === "queue" || activeRequests.length > 0) ? queue : undefined}
        abi={QUEUE_ABI}
        pollingInterval={EVENT_WATCH_POLL_MS}
        onLogs={onQueueLogs}
      />
      <div className={hideHeading ? "mt-3 flex items-baseline justify-end" : "flex items-baseline justify-between"}>
        {hideHeading ? null : <h3 className="font-display text-[16px] font-semibold tracking-tight">Redeem</h3>}
        <div
          className="flex gap-1 rounded-pill border border-line bg-surface p-0.5"
          role="group"
          aria-label="Redemption route"
        >
          {(["instant", "queue"] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              // AUDIT FIX (RC-05): switching mode resets both flows, so it must be
              // unavailable while either has a write in flight, otherwise the
              // in-flight transaction is orphaned and its outcome never surfaces.
              disabled={writeBusy || claimFlow.busy}
              onClick={() => {
                instantPrepGenRef.current += 1;
                preparingInstantRef.current = false;
                setPreparingInstant(false);
                setMode(m);
                setAmount("");
                setAcknowledgedCooldown(null);
                setAcknowledgedSubParQuote(null);
                setQueueApprovalConfirmed(false);
                flow.reset();
                claimFlow.reset();
              }}
              className={`min-h-9 rounded-pill px-3.5 py-2 text-[12px] font-semibold tracking-[0.02em] transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${ mode === m ?"bg-accent text-raised" : "text-ink-faint hover:text-ink-muted"
              }`}
            >
              {m === "instant" ? "USDfr" : "sUSDfr"}
            </button>
          ))}
        </div>
      </div>

      <p className="mt-2 text-[13px] leading-relaxed text-ink-muted">
        {mode === "instant"
          ? `Redeem USDfr for ${STABLE_SYMBOL} against idle reserves (1:1 at par while backing holds, or sub-par if impaired): instant, floored to a whole ${STABLE_SYMBOL} base unit (0.000001 ${STABLE_SYMBOL}).`
          : "Unstake through the non-cancellable redemption queue. A request first completes its minimum hold, then fills FIFO as liquidity allows. Actual settlement can take longer."}
      </p>

      <RedeemRouteVisual key={mode} mode={mode} stableSymbol={STABLE_SYMBOL} />

      {mode === "queue" ? (
        <div className="mt-3 space-y-1 font-mono text-[11px] text-ink-faint">
          <p>
            Minimum hold before eligibility:{" "}
            <span className="text-warn">{cooldownDuration ?? "loading…"}</span>
          </p>
          <p>
            {queuePaused === true ? (
              <span role="status" className="text-warn">Settlement is paused on the RedemptionQueue contract. You can still claim an already filled request.</span>
            ) : unresolvedPastDueExposure !== undefined && unresolvedPastDueExposure > 0n ? (
              <span role="status" className="text-warn">Settlement paused until a verified cure or attested default resolves the overdue loan mark. You can still claim an already filled request.</span>
            ) : reserveLossExitsLocked === true ? (
              <span role="status" className="text-warn">Settlement paused while a reserve custody loss or reserve-loss arm is active. You can still claim an already filled request.</span>
            ) : queuePaused === undefined || unresolvedPastDueExposure === undefined || reserveLossExitsLocked === undefined ? (
              <>Settlement availability is being checked. The hold countdown alone does not confirm settlement.</>
            ) : epochOpen ? (
              <>
                Settlement heartbeat: <span className="text-ink-muted">open</span>, eligible
                requests settle as their hold ends
              </>
            ) : (
              <>
                Settlement heartbeat ends in{" "}
                <span className="text-ink-muted">{epochCountdown ?? "–"}</span>
              </>
            )}
            {isSettling === true && queuePaused === false && unresolvedPastDueExposure === 0n && reserveLossExitsLocked === false ? <span className="ml-2 text-warn">settling now</span> : null}
          </p>
          {isSettling === true && queuePaused === false && unresolvedPastDueExposure === 0n && reserveLossExitsLocked === false ? (
            <p>
              Remaining epoch budget:{" "}
              <span className="text-ink-muted">
                {settlementBudgetRemaining !== undefined
                  ? `${fmtAmount(settlementBudgetRemaining, 18, 2)} USDfr`
                  : "–"}
              </span>
              {availableLiquidity !== undefined ? (
                <>
                  {" "}· Current epoch liquidity cap:{" "}
                  <span className="text-ink-muted">
                    {fmtAmount(availableLiquidity, 18, 2)} USDfr
                  </span>
                </>
              ) : null}
            </p>
          ) : null}
          <p>
            The heartbeat is not your exit date. FIFO order and available liquidity may extend
            the wait after your cooldown completes.
          </p>
        </div>
      ) : null}

      {/* Same balance vocabulary as the other two write cards. */}
      <p className="mt-4 font-mono text-[11px] text-ink-faint">
        Balance:{" "}
        {balanceLoading ? (
          <span>loading…</span>
        ) : balanceShown !== undefined ? (
          <span className="text-ink-muted">
            {fmtAmount(balanceShown, decimals)} {symbol}
          </span>
        ) : address ? (
          <span>unavailable</span>
        ) : (
          <span>wallet not connected</span>
        )}
      </p>

      <AmountInput
        value={amount}
        onChange={(value) => {
          instantPrepGenRef.current += 1;
          setAmount(value);
          setAcknowledgedSubParQuote(null);
          setQueueApprovalConfirmed(false);
        }}
        symbol={symbol}
        maxDecimals={decimals}
        disabled={!actionAllowed || writeBusy}
        ariaDescribedBy={!chainOk && chainBlockReason ? chainBlockId : undefined}
        onMax={
          balanceShown !== undefined && balanceShown > 0n
            ? () => {
                instantPrepGenRef.current += 1;
                setAmount(fmtAmount(balanceShown, decimals, decimals).replace(/,/g, ""));
                setAcknowledgedSubParQuote(null);
                setQueueApprovalConfirmed(false);
              }
            : undefined
        }
      />

      {!chainOk && chainBlockReason ? (
        <p id={chainBlockId} role={onRecheckRpc ? "status" : undefined} className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] leading-snug text-ink-muted">
          <span>{chainBlockReason}</span>
          {onRecheckRpc ? (
            <button type="button" onClick={onRecheckRpc} className="u-link text-accent">
              Check again
            </button>
          ) : null}
        </p>
      ) : null}

      {mode === "instant" && reserveLossExitsLocked ? (
        <div role="alert" className="mt-3 rounded-card border border-warn/50 bg-warn/10 p-3 text-[11.5px] leading-relaxed text-ink">
          <strong className="font-semibold text-warn">Direct redemptions are currently frozen on-chain.</strong>{" "}
          A reserve custody loss or reserve-loss arm is active until reconciliation completes.
        </div>
      ) : null}

      {mode === "instant" && parsed !== null && parsed > 0n ? (
        instantRedeemable && instantQuote !== null ? (
          <p className="mt-2 font-mono text-[11px] text-ink-faint">
            Quoted output:{" "}
            <span className="text-ink-muted">
              {fmtAmount(instantQuote.usdcOut, 6, 6)} {STABLE_SYMBOL}
            </span>{" "}
            for {fmtAmount(instantQuote.usdfrIn, 18, 6)} USDfr
            {instantSubPar ? " (undrawn floor below 1:1 par)" : " (1:1 par)"}
          </p>
        ) : instantQuote !== null ? (
          <p role="status" className="mt-2 font-mono text-[11px] text-warn">
            {parUsdcOut === 0n
              ? `Amount is below the 0.000001 USDfr (1 ${STABLE_SYMBOL} base unit) dust floor.`
              : `Direct redemption currently quotes 0 ${STABLE_SYMBOL} (paused, frozen, accrual pending, or below the minimum redeemable unit).`}
          </p>
        ) : instantPreviewError ? (
          <p role="status" className="mt-2 font-mono text-[11px] text-warn">
            Redemption quote unavailable on-chain. Check the amount or retry in a moment.
          </p>
        ) : instantPreviewLoading ? (
          <p className="mt-2 font-mono text-[11px] text-ink-faint">Quoting redemption…</p>
        ) : null
      ) : null}

      {mode === "instant" && instantSubPar && instantRedeemable && instantQuote !== null ? (
        <label className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-card border border-warn/50 bg-warn/10 p-3 text-[11px] leading-relaxed text-ink">
          <input
            type="checkbox"
            checked={subParAcknowledged}
            onChange={(event) =>
              setAcknowledgedSubParQuote(event.target.checked ? subParQuoteKey : null)
            }
            disabled={!writesEnabled || writeBusy}
            className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--color-accent)]"
          />
          <span>
            <strong className="font-semibold text-warn">Sub-par redemption quote.</strong>{" "}
            Recognized backing is below 1:1. The preview quotes an undrawn conservative lower
            bound of {fmtAmount(instantQuote.usdcOut, 6, 6)} {STABLE_SYMBOL} (submitted as your
            slippage-protected <span className="font-mono">minUsdcOut</span>); actual settlement
            may pay more — up to 1:1 par — if available junior protection is drawn on-chain,
            subject to eligibility and idle liquidity. I understand and want to submit with this
            minimum output.
          </span>
        </label>
      ) : null}

      {mode === "queue" && (queueSettlementFrozen || queuePaused === true) ? (
        <div role="alert" className="mt-3 rounded-card border border-warn/50 bg-warn/10 p-3 text-[11.5px] leading-relaxed text-ink">
          <strong className="font-semibold text-warn">
            {queuePaused === true
              ? "Queue operations are currently paused on-chain."
              : "Queue settlement is currently frozen on-chain."}
          </strong>{" "}
          {queuePaused === true
            ? "A guardian pause is active on the RedemptionQueue contract; new queue requests and settlement are paused until unpaused."
            : reserveLossExitsLocked
              ? "A reserve custody loss or reserve-loss arm is active. New queue requests remain non-cancellable and cannot settle until this condition clears."
              : "Unresolved past-due loan exposure is active. New queue requests remain non-cancellable and cannot settle until this condition clears."}
        </div>
      ) : null}

      {mode === "queue" && previewAssets !== undefined && parsed !== null && parsed > 0n ? (
        <p className="mt-2 font-mono text-[11px] text-ink-faint">
          Worth today ≈ <span className="text-ink-muted">{fmtAmount(previewAssets, 18, 4)} USDfr</span>{" "}
          (fills at settlement rate)
          {exitImpaired && depositPriceAssets !== undefined && depositPriceAssets > previewAssets ? (
            <>
              <span className="text-ink-muted">
               , marked down from {fmtAmount(depositPriceAssets, 18, 4)} using the current
                conservative default mark. The mark and settlement price can change before
                this request fills.
              </span>
            </>
          ) : null}
        </p>
      ) : null}

      {mode === "queue" && exitImpaired && depositPriceAssets !== undefined && previewAssets !== undefined &&
      depositPriceAssets > previewAssets ? (
        <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">
          Actual recovery may be higher or lower.{" "}
          {IS_TESTNET
            ? "A separately funded testnet top-up tool may be exercised, but any payment is discretionary and not included above."
            : "Mainnet has no recovery top-up distributor; no additional payment or airdrop is promised or included above."}
        </p>
      ) : null}

      {mode === "queue" ? (
        <label className="mt-4 flex cursor-pointer items-start gap-2.5 rounded-card border border-warn/40 bg-warn/5 p-3 text-[11px] leading-relaxed text-ink-muted">
          <input
            type="checkbox"
            checked={queueAcknowledged}
            onChange={(event) =>
              setAcknowledgedCooldown(
                event.target.checked && redeemCooldown !== undefined ? redeemCooldown : null,
              )
            }
            disabled={!chainOk || writeBusy || redeemCooldown === undefined}
            className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--color-accent)]"
          />
          <span>
            I understand this request cannot be cancelled or withdrawn, cannot settle before
            the live minimum hold shown above, and may wait longer for FIFO order and liquidity.
          </span>
        </label>
      ) : null}

      {mode === "queue" && needsApproval && !showQueueApprovalConfirmed ? (
        <p className="mt-3 text-[12px] leading-snug text-ink-muted">
          Two-step action: <span className="font-medium text-ink">Step 1 of 2</span> approves sUSDfr;
          then click <span className="font-medium text-ink">Request redemption</span> to enter the
          queue.
        </p>
      ) : null}

      <ActionButton
        label={
          onSwitchToEthereum
            ? `Switch to ${networkLabelForSwitch("ethereum")}`
            : mode === "instant"
              ? `Redeem to ${STABLE_SYMBOL}`
              : needsApproval
                ? "Approve sUSDfr"
                : "Request redemption"
        }
        busyLabel={
          onSwitchToEthereum ? "Switching…" : preparingInstant ? "Preparing…" : busyLabelFor(flow.status)
        }
        busy={onSwitchToEthereum ? switchingToEthereum : writeBusy}
        disabled={onSwitchToEthereum ? writeBusy || claimFlow.busy || switchingToEthereum : !canSubmit}
        onClick={onSwitchToEthereum ?? act}
      />
      {onSwitchToEthereum && switchToEthereumError ? (
        <p role="alert" className="mt-2 text-[12px] leading-snug text-danger">
          {switchToEthereumError}
        </p>
      ) : null}
      <StatusLine status={flow.status} />
      {showQueueApprovalConfirmed ? (
        needsApproval ? (
          <p
            role="status"
            className="mt-2 rounded-card border border-line bg-surface px-3.5 py-2.5 text-[12.5px] leading-snug text-ink-muted"
          >
            Step 1 of 2 confirmed — refreshing your updated sUSDfr allowance…
          </p>
        ) : !queueAcknowledged ? (
          <p
            role="status"
            className="mt-2 rounded-card border border-accent/40 bg-accent-faint px-3.5 py-2.5 text-[12.5px] leading-snug text-ink"
          >
            <span className="font-semibold">Step 1 of 2 complete (approval confirmed).</span> Your
            redemption is not queued yet — check the acknowledgement box above, then click{" "}
            <span className="font-semibold">Request redemption</span> to submit.
          </p>
        ) : (
          <p
            role="status"
            className="mt-2 rounded-card border border-accent/40 bg-accent-faint px-3.5 py-2.5 text-[12.5px] leading-snug text-ink"
          >
            <span className="font-semibold">Step 1 of 2 complete (approval confirmed).</span> Your
            redemption is not queued yet — click{" "}
            <span className="font-semibold">Request redemption</span> above to submit.
          </p>
        )
      ) : null}

      <div className="mt-auto border-t border-line pt-4">
        <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-ink-faint">
          Your queue positions
        </p>
        {totalRequests !== undefined && totalRequests > REQUEST_SCAN_WINDOW ? (
          <p className="mt-1 text-[11px] text-warn">
            Showing the latest {REQUEST_SCAN_WINDOW.toString()} of {totalRequests.toString()} queue
            requests. Enter an older request ID below to recover and claim it.
          </p>
        ) : null}
        <label className="mt-3 block">
          <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-faint">
            Find any request by ID
          </span>
          <input
            value={lookupIdText}
            onChange={(event) => setLookupIdText(event.target.value.trim())}
            inputMode="numeric"
            pattern="[0-9]*"
            placeholder="e.g. 42"
            className="op-field mt-1.5 w-full px-3 py-2 font-mono text-[16px] text-ink placeholder:text-ink-faint"
          />
        </label>
        {lookupIsOutOfRange ? (
          <p className="mt-1 text-[11px] text-warn">That request ID does not exist yet.</p>
        ) : lookupBelongsToAnotherWallet ? (
          <p className="mt-1 text-[11px] text-warn">
            That request belongs to a different wallet and cannot be claimed here.
          </p>
        ) : null}
        {myRequests.length === 0 ? (
          <p className="mt-2 text-[13px] text-ink-faint">
            No positions found in the latest scan or by request ID.
          </p>
        ) : (
          <>
            {activeRequests.length > 0 ? (
              <ul className="mt-2 space-y-2">
                {activeRequests.map((r) => {
                  // Eligibility arithmetic lives in lib/queue.ts so it is pinned by value
                  // tests rather than by a substring match over this component.
                  const untilEligible = secondsUntilEligible(r.requestedAt, redeemCooldown, now);
                  const eligibilityCountdown =
                    untilEligible !== null ? fmtCountdown(untilEligible) : null;
                  const diagnosis =
                    r.sharesRemaining > 0n
                      ? analyzeQueuePosition({
                          request: {
                            id: r.id,
                            sharesRemaining: r.sharesRemaining,
                            requestedAt: r.requestedAt,
                          },
                          head: queueHead as bigint | undefined,
                          scanFrom,
                          scannedEntries,
                          redeemCooldown,
                          nowSeconds: now,
                          epochEndsAt,
                          availableLiquidity,
                          unresolvedPastDueExposure,
                          reserveLossExitsLocked,
                          paused: queuePaused as boolean | undefined,
                          isSettling: isSettling as boolean | undefined,
                          settlementBudgetRemaining: settlementBudgetRemaining as bigint | undefined,
                          minRedemptionValue: minRedemptionValue as bigint | undefined,
                          exitPricePerShareUsdfr: exitPricePerShareUsdfr as bigint | undefined,
                        })
                      : null;
                  const eligibleAtIso =
                    redeemCooldown !== undefined
                      ? formatSafeUtcMinute(eligibleAtSeconds(r.requestedAt, redeemCooldown))
                      : null;
                  const epochEndsIso =
                    epochEndsAt !== undefined ? formatSafeUtcMinute(epochEndsAt) : null;
                  const queueExplorerUrl = EXPLORER_BASE_URL
                    ? `${EXPLORER_BASE_URL}/address/${queue}#readProxyContract`
                    : null;
                  return (
                    <li
                      key={r.id.toString()}
                      className="rounded-card border border-line bg-surface px-3.5 py-2.5"
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0 font-mono text-[11px] leading-relaxed text-ink-muted">
                          <span className="text-ink-faint">#{r.id.toString()}</span>{" "}
                          {r.sharesRemaining > 0n ? (
                            <>
                              queued {fmtAmount(r.sharesRemaining, SHARE_DECIMALS, 4)} sUSDfr
                              {" "}(epoch {r.epochRequested.toString()})
                            </>
                          ) : (
                            <>filled</>
                          )}
                          {r.sharesRemaining > 0n ? (
                            <span className="block text-ink-faint">
                              {eligibilityCountdown === null
                                ? "Loading cooldown eligibility…"
                                : eligibilityCountdown === "now"
                                  ? queuePaused === true
                                    ? "Queue settlement is paused on-chain"
                                    : unresolvedPastDueExposure !== undefined && unresolvedPastDueExposure > 0n
                                      ? "Waiting for verified loan resolution · settlement paused"
                                      : reserveLossExitsLocked === true
                                        ? "Waiting for reserve-loss lock to clear · settlement paused"
                                        : queuePaused === undefined || unresolvedPastDueExposure === undefined || reserveLossExitsLocked === undefined
                                          ? "Cooldown complete · settlement availability unavailable"
                                          : "Cooldown complete · awaiting FIFO settlement and liquidity"
                                  : `First eligible in ${eligibilityCountdown} · settlement may be later`}
                            </span>
                          ) : null}
                          {r.assetsClaimable > 0n ? (
                            <span className="ml-1 text-accent">
                              · {fmtAmount(r.assetsClaimable, 18)} USDfr claimable
                            </span>
                          ) : null}
                        </div>
                        {r.assetsClaimable > 0n ? (
                          <button
                            type="button"
                            onClick={() => {
                              if (onSwitchToEthereum) {
                                onSwitchToEthereum();
                                return;
                              }
                              claimFlow.run({
                                address: queue, abi: QUEUE_ABI, functionName: "claim", args: [r.id],
                              });
                            }}
                            disabled={
                              onSwitchToEthereum
                                ? writeBusy || claimFlow.busy || switchingToEthereum
                                : !chainOk || writeBusy || claimFlow.busy
                            }
                            className="min-h-9 shrink-0 rounded-pill bg-accent px-3.5 py-2 text-[12px] font-medium text-raised transition-transform hover:scale-[1.02] disabled:opacity-50"
                          >
                            {onSwitchToEthereum ? (switchingToEthereum ? "Switching…" : "Switch network") : "Claim"}
                          </button>
                        ) : null}
                      </div>
                      {diagnosis ? (() => {
                        const diagKey = r.id.toString();
                        const diagOpen = Boolean(expandedDiagnosticIds[diagKey]);
                        const diagPausedOrFrozen =
                          diagnosis.primaryReason === "queue-paused" ||
                          diagnosis.primaryReason === "reserve-loss-locked" ||
                          diagnosis.primaryReason === "past-due-frozen";
                        const timing = diagnosis.timingEstimate;
                        return (
                          <div className="mt-2 border-t border-line pt-2 text-[11.5px] leading-relaxed text-ink-muted">
                            <button
                              type="button"
                              aria-expanded={diagOpen}
                              onClick={() =>
                                setExpandedDiagnosticIds((prev) => ({
                                  ...prev,
                                  [diagKey]: !prev[diagKey],
                                }))
                              }
                              className="u-link cursor-pointer text-left font-medium text-ink hover:text-accent"
                            >
                              {eligibilityCountdown === "now" && r.assetsClaimable > 0n
                                ? "Partially filled · view remaining FIFO queue details"
                                : eligibilityCountdown === "now"
                                  ? "Why hasn't this settled yet? View live queue details"
                                  : "How settlement works & your FIFO queue position"}
                            </button>
                            {diagOpen ? (
                              <div className="mt-2 space-y-2">
                                <p className="font-medium text-ink">
                                  {diagnosis.primaryReason === "recently-settled"
                                    ? "Queue head has passed this request on-chain; refreshing your live claimable USDfr balance."
                                    : diagnosis.primaryReason === "queue-paused"
                                      ? "Settlement is currently paused on the RedemptionQueue contract until unpaused."
                                      : diagnosis.primaryReason === "reserve-loss-locked"
                                        ? "Settlement is currently paused by a reserve-loss lock until reconciliation completes."
                                        : diagnosis.primaryReason === "past-due-frozen"
                                          ? "Settlement is currently paused while unresolved past-due loan exposure is being resolved."
                                          : diagnosis.primaryReason === "zero-exit-nav"
                                            ? "Current conservative exit NAV is 0 USDfr per sUSDfr, so queued settlement cannot execute until vault exit value is positive."
                                            : diagnosis.primaryReason === "own-cooldown"
                                              ? `Still inside the mandatory minimum hold (${eligibilityCountdown ?? "loading"} left${eligibleAtIso ? `; eligible ${eligibleAtIso}` : ""}).`
                                              : diagnosis.primaryReason === "fifo-ahead"
                                                ? diagnosis.requestsAheadCount !== null
                                                  ? `${diagnosis.requestsAheadCount} ${diagnosis.requestsAheadCount === 1 ? "request is" : "requests are"} ahead of you in strict FIFO order${diagnosis.aheadIdsPreview.length > 0 ? ` (${diagnosis.aheadIdsPreview.map((id) => `#${id.toString()}`).join(", ")}${diagnosis.requestsAheadCount > diagnosis.aheadIdsPreview.length ? ", …" : ""})` : ""}${diagnosis.sharesAhead !== null ? `, totaling ${fmtAmount(diagnosis.sharesAhead, SHARE_DECIMALS, 4)} sUSDfr` : ""}${diagnosis.sharesAheadUsdfr !== null ? ` (~${fmtAmount(diagnosis.sharesAheadUsdfr, 18, 2)} USDfr)` : ""}. Earlier requests must fill first within each epoch's liquidity budget.`
                                                  : "Earlier requests are ahead of you in strict FIFO order (queue head sits before the latest 500-request scan window)."
                                                : diagnosis.primaryReason === "epoch-waiting"
                                                  ? `You are next in line at the front of the queue; the next settlement window opens in ${epochCountdown ?? "soon"}${epochEndsIso ? ` (${epochEndsIso})` : ""}.`
                                                  : diagnosis.primaryReason === "no-liquidity"
                                                    ? "You are eligible at the front of the queue, waiting for qualified idle reserve liquidity to replenish above the settlement minimum."
                                                    : diagnosis.primaryReason === "awaiting-keeper"
                                                      ? "Your request is eligible at the front of the queue and ready for the keeper's next settlement transaction."
                                                      : "Loading live queue state from chain…"}
                                </p>
                                {timing.kind !== "unavailable" ? (
                                  <p className="rounded-card border border-line bg-surface-2 px-2.5 py-2 text-[11px] leading-relaxed text-ink-muted">
                                    <span className="font-medium text-ink">Estimated claim timing (not guaranteed): </span>
                                    {timing.kind === "recently-settled"
                                      ? "Appears newly settled on-chain; wait a moment or refresh for the Claim button to appear."
                                      : timing.kind === "paused-or-frozen"
                                        ? "Paused until the active freeze or pause clears; FIFO settlement resumes afterward with no fixed payout date."
                                        : timing.kind === "cooldown"
                                          ? `Earliest possible settlement is in the first settlement window after ${eligibleAtIso ?? "your cooldown ends"}, subject to FIFO order and available epoch liquidity.`
                                          : timing.kind === "below-settlement-minimum"
                                            ? `Current epoch budget (${fmtAmount(timing.budgetUsdfr, 18, 2)} USDfr) is below the settlement minimum. Settlement will begin once qualified idle reserve liquidity replenishes from borrower repayments or seasoned primary inflows (21d), so an exact claim date cannot be fixed in advance.`
                                            : timing.kind === "fits-next-window"
                                              ? `At the current epoch budget (${fmtAmount(timing.budgetUsdfr, 18, 2)} USDfr), requests ahead plus yours (~${fmtAmount(timing.totalNeededUsdfr, 18, 2)} USDfr) fit within 1 settlement window${isSettling === true ? " (active settling epoch)" : epochOpen ? " (current open window, awaiting eligible head / keeper)" : epochEndsIso ? ` (next window ${epochEndsIso})` : ""}, subject to liquidity holding and no freeze activating.`
                                              : `Requests ahead plus yours (~${fmtAmount(timing.totalNeededUsdfr, 18, 2)} USDfr) exceed the current epoch budget (${fmtAmount(timing.budgetUsdfr, 18, 2)} USDfr). Settlement depends on idle reserve liquidity replenishing from borrower repayments or seasoned primary inflows (21d), so an exact claim date cannot be guaranteed in advance.`}
                                  </p>
                                ) : null}
                                <dl className="space-y-1 font-mono text-[11px] text-ink-faint">
                                  <div className="flex flex-wrap justify-between gap-x-2">
                                    <dt>Your request / Queue head</dt>
                                    <dd className="text-ink-muted">
                                      #{r.id.toString()} / {queueHead !== undefined ? `#${(queueHead as bigint).toString()}` : "loading"}
                                    </dd>
                                  </div>
                                  <div className="flex flex-wrap justify-between gap-x-2">
                                    <dt>Requests ahead (FIFO)</dt>
                                    <dd className="text-ink-muted">
                                      {diagnosis.primaryReason === "recently-settled"
                                        ? "Passed by queue head (refreshing)"
                                        : diagnosis.scanTruncatedBeforeHead
                                          ? "Outside 500-request scan (check Etherscan)"
                                          : diagnosis.scanIncomplete || diagnosis.requestsAheadCount === null
                                            ? "loading"
                                            : diagnosis.requestsAheadCount === 0
                                              ? "0 (front of queue)"
                                              : `${diagnosis.requestsAheadCount} (${fmtAmount(diagnosis.sharesAhead ?? 0n, SHARE_DECIMALS, 4)} sUSDfr${diagnosis.sharesAheadUsdfr !== null ? ` · ~${fmtAmount(diagnosis.sharesAheadUsdfr, 18, 2)} USDfr` : ""})`}
                                    </dd>
                                  </div>
                                  <div className="flex flex-wrap justify-between gap-x-2">
                                    <dt>Next settlement window</dt>
                                    <dd className="text-ink-muted">
                                      {diagPausedOrFrozen
                                        ? "Paused while freeze / pause is active"
                                        : queuePaused === undefined ||
                                            reserveLossExitsLocked === undefined ||
                                            unresolvedPastDueExposure === undefined ||
                                            isSettling === undefined
                                          ? "loading"
                                          : isSettling === true
                                            ? "Settling in progress"
                                            : epochOpen
                                              ? "Open now (awaiting eligible head / keeper)"
                                              : epochCountdown
                                                ? `In ${epochCountdown}${epochEndsIso ? ` (${epochEndsIso})` : ""}`
                                                : "loading"}
                                    </dd>
                                  </div>
                                  <div className="flex flex-wrap justify-between gap-x-2">
                                    <dt>{isSettling === true ? "Remaining settling budget" : "Current epoch budget"}</dt>
                                    <dd className="text-ink-muted">
                                      {diagnosis.effectiveEpochBudget !== undefined
                                        ? `${fmtAmount(diagnosis.effectiveEpochBudget, 18, 2)} USDfr`
                                        : "loading"}
                                    </dd>
                                  </div>
                                </dl>
                                <ul className="list-disc space-y-1 pl-4 text-[11px] text-ink-faint">
                                  <li>
                                    <span className="font-medium text-ink-muted">Minimum hold is a floor, not a payout timer:</span>{" "}
                                    requests become eligible after the live hold ({cooldownDuration ?? "configured hold"}), then settle in strict FIFO order.
                                  </li>
                                  <li>
                                    <span className="font-medium text-ink-muted">Epoch liquidity cap &amp; rollover:</span>{" "}
                                    each epoch snapshots a fresh budget from qualified idle reserve cash (unused epoch budget does not stack additively, while qualified idle cash remains available across epochs). Larger requests ahead can span multiple epochs.
                                  </li>
                                  <li>
                                    <span className="font-medium text-ink-muted">Unclaimed earlier fills do not block you:</span>{" "}
                                    once an earlier request fills, the queue head advances immediately even if that holder has not clicked Claim yet; partial fills accumulate claimable USDfr until claimed.
                                  </li>
                                  <li>
                                    <span className="font-medium text-ink-muted">Precautionary freezes:</span>{" "}
                                    settlement pauses if the queue is paused, any facility has unresolved past-due exposure, or a reserve-loss lock is active.
                                  </li>
                                  <li>
                                    <span className="font-medium text-ink-muted">Where to claim &amp; custody:</span>{" "}
                                    queued sUSDfr is held by the queue contract (non-transferable and non-cancellable). Once any portion fills, a <strong className="font-medium text-ink-muted">Claim</strong> button appears right on this row and pays USDfr to this wallet.
                                  </li>
                                </ul>
                                {queueExplorerUrl ? (
                                  <p className="text-[11px] text-ink-faint">
                                    Verify on-chain:{" "}
                                    <a
                                      href={queueExplorerUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="u-link text-ink"
                                    >
                                      Read RedemptionQueue on Etherscan
                                    </a>{" "}
                                    (<span className="font-mono">head</span>, <span className="font-mono">request</span>,{" "}
                                    <span className="font-mono">epochEndsAt</span>, <span className="font-mono">availableLiquidity</span>).
                                  </p>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        );
                      })() : null}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="mt-2 text-[13px] text-ink-faint">
                No active or claimable positions in the latest scan.
              </p>
            )}
            {completedRequests.length > 0 ? (
              <details className="mt-3 rounded-card border border-line bg-surface px-3.5 py-2">
                <summary className="min-h-[24px] cursor-pointer py-1 font-mono text-[11px] text-ink-faint hover:text-ink-muted">
                  Completed requests ({completedRequests.length})
                </summary>
                <ul className="mt-2 space-y-1.5 border-t border-line pt-2">
                  {completedRequests.map((r) => (
                    <li key={r.id.toString()} className="font-mono text-[11px] text-ink-faint">
                      #{r.id.toString()} · filled &amp; claimed (epoch {r.epochRequested.toString()})
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </>
        )}
        <StatusLine status={claimFlow.status} />
      </div>
    </>
  );
}
