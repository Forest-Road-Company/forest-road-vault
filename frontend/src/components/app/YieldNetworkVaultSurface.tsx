"use client";

import Link from "next/link";
import {useEffect, useMemo, useRef, useState} from "react";
import {createPublicClient, custom, formatUnits, parseAbi, zeroAddress, type Abi} from "viem";
import {
  useAccount,
  useBlock,
  useConfig,
  usePublicClient,
  useReadContract,
  useReadContracts,
  useStorageAt,
  useWalletClient,
} from "wagmi";
import {getConnection} from "wagmi/actions";
import {CHAIN_ID, CONTRACTS, EXPLORER_BASE_URL, IS_LOCAL_FORK, NETWORK_NAME, RPC_URL} from "@/config/contracts";
import {
  CONTROLLER_ABI,
  ERC20_ABI,
  IMPAIRMENT_SOURCE_ABI,
  QUEUE_ABI,
  RESERVES_ABI,
  SHARE_DECIMALS,
  VAULT_ABI,
  VAULT_STAGE2_ABI,
} from "@/lib/abi";
import {
  ERC1967_IMPLEMENTATION_SLOT,
  classifyExitFreeze,
  exitFreezeExposure,
  needsImplementationProbe,
} from "@/lib/exitFreeze";
import {fmtAmount, shortAddress} from "@/lib/format";
import {ACCOUNT_POLL, PROTOCOL_POLL} from "@/lib/polling";
import {EXPECTED_CHAIN} from "@/lib/wagmi";
import {
  YIELD_NETWORK_VAULT_ABI,
  YIELD_NETWORK_VAULT_WRITE_ABI,
  YN_DEFAULT_DEADLINE_SEC,
  YN_LAUNCH_TIERS,
  YN_POST_LAUNCH_TARGET_LABEL,
  YN_SLIPPAGE_BPS,
  computeYnMinUsdcOut,
  computeYnPrincipalBasisDisplay,
  decodeQueueRequestTuple,
  decodeYnWriteError,
  estimate90DayLaunchFloor,
  formatSafeUtcTimestamp,
  formatYnDuration,
  parseExactDecimalInput,
  ynSylvaAddress,
  ynVaultAddress,
  ynVaultBuildEnabled,
} from "@/lib/yieldNetworkVault";
import {ConnectControl} from "@/components/app/ConnectControl";
import {NetworkBanner} from "@/components/app/NetworkBanner";
import {useWriteFlow, type WriteStatus} from "@/components/app/useWriteFlow";
import {requestWalletNetworkSwitch} from "@/lib/walletChainSwitch";

type Tab = "deposit" | "floor" | "withdraw";
type LocalBanner = {tone: "info" | "success" | "error"; text: string} | null;

const PAUSABLE_VIEW_ABI = parseAbi(["function paused() view returns (bool)"]);
const QUEUE_EXTRA_VIEW_ABI = parseAbi([
  "function minRedemptionValue() view returns (uint256)",
  "function paused() view returns (bool)",
]);
const COMPLIANCE_SANCTIONS_ABI = parseAbi(["function isJurisdictionBlocked(address account) view returns (bool)"]);
const RESERVE_CHECKPOINT_ABI = parseAbi([
  "function checkpointAccrual(uint256 maxFacilities) external returns (uint256 processed, bool fresh)",
  "function accrualSnapshot() view returns (uint256 gross, uint256 unposted, uint256 unissued, uint256 seniorUnissued, uint256 feeUnissued, address feeRecipient, uint64 accruedThrough, bool enabled, bool fresh)",
]);
const MAINNET_SUSDFR_PROXY = "0xaf559d1d59b33ca4b950ab2091372af8a773e234";

const ONE_USDC_WAD = 10n ** 12n;
const ONE_SHARE_WAD = 10n ** BigInt(SHARE_DECIMALS);
/** CRV-YN41-08(c): Sentinel threshold for `minDepositUsdc() == type(uint256).max` when conservative NAV is 0. */
const IMPAIRMENT_CLOSED_MIN_DEPOSIT = 1n << 255n;
/** CRV-YN41-08(a) + Adversarial R1-F2: Deposit-side `vaultReads` indices (including `minDepositUsdc` which calls
 *  `sUSDfr.previewRedeem()` -> `impairmentSource` on-chain) kept strictly isolated from withdrawal & claim gating. */
const DEPOSIT_VAULT_READ_INDICES = [0, 1, 2, 7, 8, 9] as const;
const STATUS_VAULT_READ_INDICES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 13] as const;
/** CRV-YN-FE-05: 20 requests x 3 reads = 60 Multicall3 calls (strictly under the 160-call /api/rpc cap). */
const REQUEST_PAGE_SIZE = 20;

function wallClockSec(): number {
  return Math.floor(Date.now() / 1000);
}

function fmtUsd(value: number): string {
  if (!Number.isFinite(value)) return "$0.00";
  return value.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** Fixed-decimal truncation (never rounds up) for consistent card & ledger alignment. */
function fmtFixedTrunc(value: bigint, decimals: number, dp = 2): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const raw = formatUnits(abs, decimals);
  const [intPart, fracPart = ""] = raw.split(".");
  const intFmt = BigInt(intPart).toLocaleString("en-US");
  if (dp === 0) return negative && BigInt(intPart) > 0n ? `-${intFmt}` : intFmt;
  const fracCut = fracPart.slice(0, dp).padEnd(dp, "0");
  const nonZero = BigInt(intPart) > 0n || /[1-9]/.test(fracCut);
  return `${negative && nonZero ? "-" : ""}${intFmt}.${fracCut}`;
}

function writeStatusBanner(status: WriteStatus, txExplorerBase: string | null) {
  if (status.phase === "idle") return null;
  if (status.phase === "simulating") {
    return {tone: "info" as const, text: "Simulating transaction and checking RPC alignment…"};
  }
  if (status.phase === "signing") {
    return {tone: "info" as const, text: "Awaiting wallet signature…"};
  }
  if (status.phase === "pending") {
    return {
      tone: "info" as const,
      text: status.delayed
        ? `Transaction submitted (${status.hash.slice(0, 10)}…). Still waiting for confirmation…`
        : `Transaction submitted (${status.hash.slice(0, 10)}…). Waiting for on-chain confirmation…`,
      hash: status.hash,
      txUrl: txExplorerBase ? `${txExplorerBase}${status.hash}` : null,
    };
  }
  if (status.phase === "success") {
    return {
      tone: "success" as const,
      text: `Confirmed on-chain (${status.hash.slice(0, 10)}…). Live balances refreshed.`,
      hash: status.hash,
      txUrl: txExplorerBase ? `${txExplorerBase}${status.hash}` : null,
    };
  }
  if (status.phase === "unknown") {
    return {
      tone: "info" as const,
      text: `Submitted (${status.hash.slice(0, 10)}…), but receipt confirmation timed out. Check your wallet before retrying.`,
      hash: status.hash,
      txUrl: txExplorerBase ? `${txExplorerBase}${status.hash}` : null,
    };
  }
  return {tone: "error" as const, text: status.message};
}

export function YieldNetworkVaultSurface({ynPointsEnabled = true}: {ynPointsEnabled?: boolean} = {}) {
  const enabled = ynVaultBuildEnabled();
  const vaultAddr = ynVaultAddress();
  const sylvaAddr = ynSylvaAddress();
  const usdcAddr = CONTRACTS.USDC;
  const susdfrAddr = CONTRACTS.sUSDfr;
  const controllerAddr = CONTRACTS.MintRedeemController;
  const queueAddr = CONTRACTS.RedemptionQueue;
  const reservesAddr = CONTRACTS.ReserveManager;
  const complianceAddr = CONTRACTS.ComplianceRegistry;

  const {address, isConnected, chainId, connector} = useAccount();
  const config = useConfig();
  const publicClient = usePublicClient();
  const {data: walletClient} = useWalletClient();
  const rightNetwork = chainId === EXPECTED_CHAIN.id;
  const [switchingNetwork, setSwitchingNetwork] = useState(false);
  const [switchNetworkError, setSwitchNetworkError] = useState<string | null>(null);

  const writeFlow = useWriteFlow();
  const txBusy =
    writeFlow.status.phase === "simulating" ||
    writeFlow.status.phase === "signing" ||
    writeFlow.status.phase === "pending";

  const [tab, setTab] = useState<Tab>("deposit");
  const [depositInput, setDepositInput] = useState("");
  const [withdrawInput, setWithdrawInput] = useState("");
  const [isMaxWithdraw, setIsMaxWithdraw] = useState(false);
  const [maxWithdrawGrossAnchor, setMaxWithdrawGrossAnchor] = useState<bigint | null>(null);
  const [withdrawAck, setWithdrawAck] = useState(false);
  const [approvalJustConfirmed, setApprovalJustConfirmed] = useState(false);
  const [estDepositInput, setEstDepositInput] = useState("1000000");
  const [estAprInput, setEstAprInput] = useState("10.5");
  const [requestPage, setRequestPage] = useState(0);
  const [preparing, setPreparing] = useState(false);
  const preparingRef = useRef(false);
  const prepGenRef = useRef(0);
  const [sandboxBusy, setSandboxBusy] = useState(false);
  const [sandboxBanner, setSandboxBanner] = useState<LocalBanner>(null);

  // Reset user-entered inputs, pagination, preparing state, approval confirmations, and acknowledgements whenever account or chain switches (`[HIGH-02]`, `CRV-YN4-FE-02`).
  const walletSessionKey = `${(address ?? "").toLowerCase()}:${chainId ?? ""}`;
  const [prevWalletSession, setPrevWalletSession] = useState(walletSessionKey);
  if (prevWalletSession !== walletSessionKey) {
    setPrevWalletSession(walletSessionKey);
    setDepositInput("");
    setWithdrawInput("");
    setIsMaxWithdraw(false);
    setMaxWithdrawGrossAnchor(null);
    setWithdrawAck(false);
    setApprovalJustConfirmed(false);
    setRequestPage(0);
    setPreparing(false);
    setSandboxBanner(null);
    setSwitchingNetwork(false);
    setSwitchNetworkError(null);
  }
  useEffect(() => {
    prepGenRef.current += 1;
    preparingRef.current = false;
  }, [walletSessionKey]);

  const busy = txBusy || preparing || sandboxBusy;
  const handleSwitchToEthereum = async () => {
    if (busy || switchingNetwork || !isConnected || rightNetwork) return;
    const gen = prepGenRef.current;
    setSwitchingNetwork(true);
    setSwitchNetworkError(null);
    const result = await requestWalletNetworkSwitch({
      target: "ethereum",
      isConnected,
      currentChainId: chainId,
      connector,
      walletClient: walletClient ?? undefined,
    });
    if (prepGenRef.current !== gen) return;
    setSwitchingNetwork(false);
    if (!result.ok) setSwitchNetworkError(result.message);
  };
  const addrExplorer = EXPLORER_BASE_URL ? `${EXPLORER_BASE_URL}/address/` : null;
  const txExplorer = EXPLORER_BASE_URL ? `${EXPLORER_BASE_URL}/tx/` : null;

  // ── 0. Latest Chain Block Timestamp (handles local-fork time travel accurately) ─
  const {data: latestBlock, isError: latestBlockError, refetch: refetchBlock} = useBlock({
    query: {enabled: Boolean(enabled && vaultAddr), ...PROTOCOL_POLL},
  });
  const chainNowSec = latestBlock?.timestamp !== undefined ? Number(latestBlock.timestamp) : undefined;

  // ── 1. YieldNetworkVault Global Reads (strict fail-closed, never default to false/0) ─
  const {
    data: vaultReads,
    isError: vaultReadsError,
    isLoading: vaultReadsLoading,
    refetch: refetchVault,
  } = useReadContracts({
    allowFailure: true,
    query: {enabled: Boolean(enabled && vaultAddr), ...PROTOCOL_POLL},
    contracts: vaultAddr
      ? ([
          {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "tvlCapUsdc"},
          {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "allowlistEnabled"},
          {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "depositsPaused"},
          {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "launchAt"},
          {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "programEndsAt"},
          {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "programState"},
          {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "currentFloorTier"},
          {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "minDepositUsdc"},
          {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "isAccrualFresh"},
          {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "totalActiveAssetsUsdfr"},
          {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "subsidyBalanceUsdc"},
          {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "totalSubsidyFundedUsdc"},
          {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "reservedSubsidyObligationUsdc"},
          {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "lossScaleWad"},
        ] as const)
      : ([] as const),
  });

  // ── 2. Canonical Protocol Status & Safety Interlock Reads (Dynamic Stage-2 Impairment Source — NEW-07) ──
  const {
    data: protocolReads,
    isError: protocolReadsError,
    isLoading: protocolReadsLoading,
    refetch: refetchProtocol,
  } = useReadContracts({
    allowFailure: true,
    query: {enabled: Boolean(enabled && vaultAddr && susdfrAddr && queueAddr), ...PROTOCOL_POLL},
    contracts:
      susdfrAddr && queueAddr && controllerAddr && reservesAddr
        ? ([
            {address: susdfrAddr, abi: VAULT_ABI, functionName: "currentExchangeRate"},
            {address: susdfrAddr, abi: PAUSABLE_VIEW_ABI, functionName: "paused"},
            {address: controllerAddr, abi: CONTROLLER_ABI, functionName: "paused"},
            {address: queueAddr, abi: QUEUE_ABI, functionName: "redeemCooldown"},
            {address: queueAddr, abi: QUEUE_EXTRA_VIEW_ABI, functionName: "minRedemptionValue"},
            {address: queueAddr, abi: QUEUE_EXTRA_VIEW_ABI, functionName: "paused"},
            {address: reservesAddr, abi: RESERVES_ABI, functionName: "reserveLossExitsLocked"},
            {address: susdfrAddr, abi: VAULT_ABI, functionName: "impairmentSource"},
            {address: susdfrAddr, abi: VAULT_ABI, functionName: "managementFeeBps"},
            {address: susdfrAddr, abi: VAULT_ABI, functionName: "performanceFeeBps"},
            {address: susdfrAddr, abi: VAULT_ABI, functionName: "previewRedeem", args: [ONE_SHARE_WAD]},
          ] as const)
        : ([] as const),
  });

  const liveImpairmentSource =
    protocolReads?.[7]?.status === "success" ? protocolReads[7].result : undefined;
  const hasLiveImpairmentSource =
    liveImpairmentSource !== undefined && liveImpairmentSource !== zeroAddress;
  const {
    data: livePendingImpairmentData,
    isError: livePendingImpairmentError,
    isLoading: livePendingImpairmentLoading,
    refetch: refetchPendingImpairment,
  } = useReadContract({
    address: liveImpairmentSource ?? zeroAddress,
    abi: IMPAIRMENT_SOURCE_ABI,
    functionName: "pendingSeniorImpairment",
    query: {enabled: Boolean(enabled && vaultAddr && hasLiveImpairmentSource), ...PROTOCOL_POLL},
  });

  // ── 2b. Fail-Closed Stage-2 Exit-Freeze Detection (JO-04, `[HIGH-01]`) ─
  const freezeChainId =
    IS_LOCAL_FORK && susdfrAddr?.toLowerCase() === MAINNET_SUSDFR_PROXY ? 1 : CHAIN_ID;
  const pastDueRead = useReadContract({
    address: susdfrAddr,
    abi: VAULT_STAGE2_ABI,
    functionName: "unresolvedPastDueExposure",
    query: {enabled: Boolean(enabled && vaultAddr && susdfrAddr), ...PROTOCOL_POLL},
  });
  const pastDueError = pastDueRead.failureReason ?? pastDueRead.error;
  const needsImplProbe = Boolean(
    enabled &&
      vaultAddr &&
      susdfrAddr &&
      needsImplementationProbe(freezeChainId, susdfrAddr, pastDueRead.data, pastDueError),
  );
  const implSlotRead = useStorageAt({
    address: susdfrAddr,
    slot: ERC1967_IMPLEMENTATION_SLOT,
    query: {enabled: needsImplProbe, ...PROTOCOL_POLL},
  });
  const exitFreezeState = susdfrAddr
    ? classifyExitFreeze({
        chainId: freezeChainId,
        vault: susdfrAddr,
        data: pastDueRead.data,
        error: pastDueError,
        implementationSlot: needsImplProbe ? implSlotRead.data : undefined,
        implementationError: needsImplProbe ? (implSlotRead.failureReason ?? implSlotRead.error) : undefined,
      })
    : ({kind: "unavailable"} as const);
  const unresolvedPastDue = exitFreezeExposure(exitFreezeState);

  // ── 3. Per-Wallet YN Vault, Paginated Withdrawal Count/Slice, Sanctions & USDC Reads ──
  const {
    data: userReads,
    isError: userReadsError,
    isLoading: userReadsLoading,
    refetch: refetchUser,
  } = useReadContracts({
    allowFailure: true,
    query: {enabled: Boolean(enabled && vaultAddr && address), ...ACCOUNT_POLL},
    contracts:
      vaultAddr && address
        ? ([
            {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "users", args: [address]},
            {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "previewUserShortfall", args: [address]},
            {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "depositorAllowed", args: [address]},
            {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "getUserRequestCount", args: [address]},
            {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "previewUserFloor", args: [address]},
          ] as const)
        : ([] as const),
  });

  const {
    data: walletExtraReads,
    isError: walletExtraReadsError,
    isLoading: walletExtraReadsLoading,
    refetch: refetchWalletExtra,
  } = useReadContracts({
    allowFailure: true,
    query: {enabled: Boolean(enabled && vaultAddr && usdcAddr && complianceAddr && address), ...ACCOUNT_POLL},
    contracts:
      vaultAddr && usdcAddr && complianceAddr && address
        ? ([
            {address: usdcAddr, abi: ERC20_ABI, functionName: "balanceOf", args: [address]},
            {address: usdcAddr, abi: ERC20_ABI, functionName: "allowance", args: [address, vaultAddr]},
            {address: complianceAddr, abi: COMPLIANCE_SANCTIONS_ABI, functionName: "isJurisdictionBlocked", args: [address]},
          ] as const)
        : ([] as const),
  });

  // Strict fail-closed extraction (`[H-06]`, `CRV-YN-FE-07`): `undefined` stays `undefined`, never coerced to `false`/`0`.
  const tvlCapUsdc = vaultReads?.[0]?.status === "success" ? vaultReads[0].result : undefined;
  const allowlistEnabled = vaultReads?.[1]?.status === "success" ? vaultReads[1].result : undefined;
  const depositsPaused = vaultReads?.[2]?.status === "success" ? vaultReads[2].result : undefined;
  const launchAt = vaultReads?.[3]?.status === "success" ? Number(vaultReads[3].result) : undefined;
  const programEndsAt = vaultReads?.[4]?.status === "success" ? Number(vaultReads[4].result) : undefined;
  const programState = vaultReads?.[5]?.status === "success" ? Number(vaultReads[5].result) : undefined;
  const tierTuple = vaultReads?.[6]?.status === "success" ? vaultReads[6].result : undefined;
  const minDepositUsdc = vaultReads?.[7]?.status === "success" ? vaultReads[7].result : undefined;
  const depositsClosedByImpairment =
    minDepositUsdc !== undefined && minDepositUsdc >= IMPAIRMENT_CLOSED_MIN_DEPOSIT;
  const accrualFresh = vaultReads?.[8]?.status === "success" ? vaultReads[8].result : undefined;
  const totalActiveAssetsUsdfr = vaultReads?.[9]?.status === "success" ? vaultReads[9].result : undefined;
  const subsidyBalanceUsdc = vaultReads?.[10]?.status === "success" ? vaultReads[10].result : undefined;
  const totalSubsidyFundedUsdc = vaultReads?.[11]?.status === "success" ? vaultReads[11].result : undefined;
  const reservedObligationUsdc = vaultReads?.[12]?.status === "success" ? vaultReads[12].result : undefined;
  const lossScaleWad = vaultReads?.[13]?.status === "success" ? vaultReads[13].result : undefined;

  // CRV-YN41-08(a) + Adversarial R1-F2: Decouple display-only (`11/12`) AND deposit-only (`0, 1, 2, 7, 8, 9`,
  // including `minDepositUsdc()` which calls `sUSDfr.previewRedeem()` -> `impairmentSource` on-chain) from
  // withdrawal/claim gating so a reverting `impairmentSource` never locks out exits or settled claims.
  const depositVaultTelemetryFailed =
    vaultReadsError ||
    (!vaultReadsLoading &&
      vaultReads !== undefined &&
      DEPOSIT_VAULT_READ_INDICES.some((i) => vaultReads[i]?.status === "failure"));
  const statusVaultTelemetryFailed =
    vaultReadsError ||
    (!vaultReadsLoading &&
      vaultReads !== undefined &&
      STATUS_VAULT_READ_INDICES.some((i) => vaultReads[i]?.status === "failure"));

  // CRV-YN4-FE-03: Scope `livePendingImpairmentError` (and deposit-only controller/impairment reads)
  // strictly to deposit gating rather than shared exit/claim telemetry so rotating `sUSDfr.impairmentSource()`
  // can NEVER lock out `/yn` withdrawals, dust exits, or claims.
  const coreExitProtocolFailed =
    protocolReadsError ||
    (!protocolReadsLoading &&
      protocolReads !== undefined &&
      [0, 1, 3, 4, 5, 6].some((i) => protocolReads[i]?.status === "failure"));

  // CRV-YN41-05: Gate `livePendingImpairmentError` on `hasLiveImpairmentSource` so `impairmentSource() == zeroAddress`
  // can never lock deposits after an approval or manual refresh.
  const depositImpairmentTelemetryFailed =
    (hasLiveImpairmentSource && livePendingImpairmentError) ||
    (!protocolReadsLoading &&
      protocolReads !== undefined &&
      (protocolReads[2]?.status === "failure" ||
        protocolReads[7]?.status === "failure" ||
        protocolReads[10]?.status === "failure")) ||
    (hasLiveImpairmentSource && !livePendingImpairmentLoading && livePendingImpairmentData === undefined);

  const protocolTelemetryFailed = coreExitProtocolFailed || depositImpairmentTelemetryFailed;

  const susdfrRate = protocolReads?.[0]?.status === "success" ? protocolReads[0].result : undefined;
  const susdfrPaused = protocolReads?.[1]?.status === "success" ? protocolReads[1].result : undefined;
  const controllerPaused = protocolReads?.[2]?.status === "success" ? protocolReads[2].result : undefined;
  const redeemCooldownSec = protocolReads?.[3]?.status === "success" ? Number(protocolReads[3].result) : undefined;
  const minRedemptionValue = protocolReads?.[4]?.status === "success" ? protocolReads[4].result : undefined;
  const queuePaused = protocolReads?.[5]?.status === "success" ? protocolReads[5].result : undefined;
  const reserveLossLocked = protocolReads?.[6]?.status === "success" ? protocolReads[6].result : undefined;
  const pendingSeniorImpairment =
    liveImpairmentSource === zeroAddress
      ? 0n
      : hasLiveImpairmentSource && livePendingImpairmentError
        ? undefined
        : livePendingImpairmentData;
  const managementFeeBps = protocolReads?.[8]?.status === "success" ? Number(protocolReads[8].result) : undefined;
  const performanceFeeBps = protocolReads?.[9]?.status === "success" ? Number(protocolReads[9].result) : undefined;
  // CRV-YN42-07: Never fall back to un-haircut `susdfrRate` when `previewRedeem(1e24)` fails.
  const conservativeSusdfrRate =
    protocolReads?.[10]?.status === "success" ? protocolReads[10].result : undefined;

  const userTuple = userReads?.[0]?.status === "success" ? userReads[0].result : undefined;
  const shortfallTuple = userReads?.[1]?.status === "success" ? userReads[1].result : undefined;
  const isUserAllowlisted = userReads?.[2]?.status === "success" ? userReads[2].result : undefined;
  const totalRequestCountBig = userReads?.[3]?.status === "success" ? userReads[3].result : undefined;
  const totalRequestCount = totalRequestCountBig !== undefined ? Number(totalRequestCountBig) : undefined;
  const floorTuple = userReads?.[4]?.status === "success" ? userReads[4].result : undefined;

  const walletUsdcBal = walletExtraReads?.[0]?.status === "success" ? walletExtraReads[0].result : undefined;
  const walletUsdcAllowance = walletExtraReads?.[1]?.status === "success" ? walletExtraReads[1].result : undefined;
  const isSanctioned = walletExtraReads?.[2]?.status === "success" ? walletExtraReads[2].result : undefined;

  // CRV-YN-FE-05: Paginate withdrawal request IDs newest-first using getUserRequestCount + getUserRequestIdsSlice
  // so accounts with >53 lifetime withdrawal requests NEVER exceed /api/rpc's 160-call Multicall3 cap.
  const totalRequestPages =
    totalRequestCountBig !== undefined && totalRequestCountBig > 0n
      ? Number((totalRequestCountBig + BigInt(REQUEST_PAGE_SIZE) - 1n) / BigInt(REQUEST_PAGE_SIZE))
      : 1;
  const safeRequestPage = Math.min(requestPage, Math.max(0, totalRequestPages - 1));
  const sliceEnd =
    totalRequestCountBig !== undefined
      ? totalRequestCountBig > BigInt(safeRequestPage) * BigInt(REQUEST_PAGE_SIZE)
        ? totalRequestCountBig - BigInt(safeRequestPage) * BigInt(REQUEST_PAGE_SIZE)
        : 0n
      : 0n;
  const sliceOffset = sliceEnd > BigInt(REQUEST_PAGE_SIZE) ? sliceEnd - BigInt(REQUEST_PAGE_SIZE) : 0n;
  const sliceLimit = sliceEnd - sliceOffset;

  const {
    data: requestIdsSliceData,
    isError: requestIdsSliceError,
    isLoading: requestIdsSliceLoading,
    refetch: refetchRequestIdsSlice,
  } = useReadContract({
    address: vaultAddr ?? undefined,
    abi: YIELD_NETWORK_VAULT_ABI,
    functionName: "getUserRequestIdsSlice",
    args: address && sliceLimit > 0n ? [address, sliceOffset, sliceLimit] : undefined,
    query: {
      enabled: Boolean(enabled && vaultAddr && address && sliceLimit > 0n),
      ...ACCOUNT_POLL,
    },
  });

  const userRequestIds = useMemo(
    () =>
      sliceLimit > 0n && Array.isArray(requestIdsSliceData)
        ? [...requestIdsSliceData].reverse()
        : [],
    [sliceLimit, requestIdsSliceData],
  );

  // CRV-YN-FE-07 / CRV-YN4-FE-03 / CRV-YN41-08(a): Fail closed strictly per action domain —
  // isolate `previewUserShortfall` (userReads[1]) strictly to shortfall claims so a shortfall read
  // hiccup never blocks queue exits, dust exits, settled claims, or deposits.
  const sanctionsTelemetryFailed = Boolean(
    isConnected &&
      (walletExtraReadsError ||
        (!walletExtraReadsLoading &&
          walletExtraReads !== undefined &&
          walletExtraReads[2]?.status === "failure")),
  );
  const shortfallReadFailed = Boolean(
    isConnected &&
      (userReadsError ||
        (!userReadsLoading && userReads !== undefined && userReads[1]?.status === "failure")),
  );
  const exitUserTelemetryFailed = Boolean(
    isConnected &&
      (userReadsError ||
        sanctionsTelemetryFailed ||
        (!userReadsLoading &&
          userReads !== undefined &&
          (userReads[0]?.status === "failure" || userReads[4]?.status === "failure"))),
  );
  const depositUserTelemetryFailed = Boolean(
    isConnected &&
      (userReadsError ||
        walletExtraReadsError ||
        (!userReadsLoading &&
          userReads !== undefined &&
          (userReads[0]?.status === "failure" || userReads[2]?.status === "failure")) ||
        (!walletExtraReadsLoading &&
          walletExtraReads !== undefined &&
          walletExtraReads.some((r) => r.status === "failure"))),
  );
  const requestCountFailed = Boolean(
    isConnected &&
      (userReadsError || (!userReadsLoading && userReads !== undefined && userReads[3]?.status === "failure")),
  );
  const requestIdsSliceFailed = Boolean(
    isConnected &&
      sliceLimit > 0n &&
      (requestIdsSliceError || (!requestIdsSliceLoading && requestIdsSliceData === undefined)),
  );
  const withdrawHistoryLoading = Boolean(
    isConnected && (userReadsLoading || (sliceLimit > 0n && requestIdsSliceLoading)),
  );

  // ── 4. Exact Deposit Input Validation & Canonical `sUSDfr.previewDeposit` (`[M-02]`, `[M-03]`) ─
  const depositParse = useMemo(() => parseExactDecimalInput(depositInput, 6), [depositInput]);
  const parsedDepositUsdc = depositParse.value;
  const depositUsdfrIn = parsedDepositUsdc !== null ? parsedDepositUsdc * ONE_USDC_WAD : undefined;

  const {
    data: previewDepositShares,
    isError: previewDepositError,
    refetch: refetchPreviewDeposit,
  } = useReadContract({
    address: susdfrAddr,
    abi: VAULT_ABI,
    functionName: "previewDeposit",
    args: depositUsdfrIn !== undefined ? [depositUsdfrIn] : undefined,
    query: {enabled: Boolean(enabled && vaultAddr && susdfrAddr && depositUsdfrIn !== undefined)},
  });

  // ── 5. Per-Request RedemptionQueue + Vault Withdrawal + Filtered `previewRedeem` Reads (`CRV-YN-FE-05`, `CRV-YN-FE-07`) ─
  const {
    data: queueReqReads,
    isError: queueReqReadsError,
    isLoading: queueReqReadsLoading,
    refetch: refetchQueueReqs,
  } = useReadContracts({
    allowFailure: true,
    query: {enabled: Boolean(enabled && vaultAddr && queueAddr && userRequestIds.length > 0), ...ACCOUNT_POLL},
    contracts:
      enabled && vaultAddr && queueAddr
        ? userRequestIds.flatMap((id) => [
            {address: queueAddr, abi: QUEUE_ABI, functionName: "request" as const, args: [id] as const},
            {address: queueAddr, abi: QUEUE_ABI, functionName: "eligibleToSettleAt" as const, args: [id] as const},
            {address: vaultAddr, abi: YIELD_NETWORK_VAULT_ABI, functionName: "withdrawals" as const, args: [id] as const},
          ])
        : [],
  });

  const withdrawHistoryFailed = Boolean(
    isConnected && (requestCountFailed || requestIdsSliceFailed || queueReqReadsError),
  );

  const baseRequests = useMemo(() => {
    return userRequestIds.map((id, idx) => {
      const reqEntry = queueReqReads?.[idx * 3];
      const eligEntry = queueReqReads?.[idx * 3 + 1];
      const recEntry = queueReqReads?.[idx * 3 + 2];
      const decoded = reqEntry?.status === "success" ? decodeQueueRequestTuple(reqEntry.result) : null;
      const reqLoading = queueReqReadsLoading && reqEntry === undefined;
      const reqReadFailed =
        queueReqReadsError || (!reqLoading && (reqEntry?.status !== "success" || decoded === null));
      // CRV-YN4-FE-06: Surface per-field row read failures explicitly instead of silently coercing to 0n.
      const eligReadFailed = !reqLoading && eligEntry !== undefined && eligEntry.status !== "success";
      const recReadFailed = !reqLoading && recEntry !== undefined && recEntry.status !== "success";
      const eligibleAt = eligEntry?.status === "success" ? Number(eligEntry.result as bigint) : undefined;
      const recTuple =
        recEntry?.status === "success"
          ? (recEntry.result as readonly [string, bigint, bigint, bigint])
          : undefined;
      return {
        id,
        reqLoading,
        reqReadFailed,
        eligReadFailed,
        recReadFailed,
        originalShares: recTuple?.[1],
        claimedUsdfrTotal: recTuple?.[3] ?? 0n,
        sharesRemaining: decoded?.sharesRemaining ?? 0n,
        claimableUsdfr: decoded?.assetsClaimable ?? 0n,
        requestedAt: decoded?.requestedAt ?? 0,
        eligibleAt,
      };
    });
  }, [queueReqReads, queueReqReadsError, queueReqReadsLoading, userRequestIds]);

  // CRV-YN-FE-05: Query previewRedeem strictly for claimable rows (zero dummy ONE_USDC_WAD calls).
  const claimableRequests = useMemo(
    () => baseRequests.filter((r) => !r.reqReadFailed && r.claimableUsdfr >= ONE_USDC_WAD),
    [baseRequests],
  );

  const {
    data: previewRedeemReads,
    isError: previewRedeemReadsError,
    refetch: refetchPreviews,
  } = useReadContracts({
    allowFailure: true,
    query: {
      enabled: Boolean(enabled && vaultAddr && controllerAddr && claimableRequests.length > 0),
      ...ACCOUNT_POLL,
    },
    contracts:
      enabled && vaultAddr && controllerAddr
        ? claimableRequests.map((r) => ({
            address: controllerAddr,
            abi: CONTROLLER_ABI,
            functionName: "previewRedeem" as const,
            args: [r.claimableUsdfr] as const,
          }))
        : [],
  });

  const parsedRequests = useMemo(() => {
    const previewIndexById = new Map<bigint, number>();
    claimableRequests.forEach((r, i) => previewIndexById.set(r.id, i));

    return baseRequests.map((r) => {
      const prevIdx = previewIndexById.get(r.id);
      const prevEntry = prevIdx !== undefined ? previewRedeemReads?.[prevIdx] : undefined;
      const previewFailed =
        r.claimableUsdfr >= ONE_USDC_WAD &&
        (previewRedeemReadsError || prevEntry?.status === "failure");
      const prevTuple =
        !previewRedeemReadsError &&
        r.claimableUsdfr >= ONE_USDC_WAD &&
        prevEntry?.status === "success"
          ? (prevEntry.result as readonly [bigint, bigint])
          : undefined;
      const previewUsdcOut = prevTuple?.[0];
      const parUsdc = r.claimableUsdfr / ONE_USDC_WAD;
      const isDirectUsdcUnavailable =
        r.claimableUsdfr >= ONE_USDC_WAD && (previewFailed || previewUsdcOut === 0n);
      const isImpairedQuote =
        !isDirectUsdcUnavailable &&
        previewUsdcOut !== undefined &&
        previewUsdcOut > 0n &&
        parUsdc > 0n &&
        previewUsdcOut * 1000n < parUsdc * 995n;

      let statusLabel:
        | "Loading…"
        | "Checking…"
        | "Read Error"
        | "Ready to Claim"
        | "Cooling Down"
        | "Eligible / Awaiting Epoch"
        | "Completed";
      if (r.reqLoading) {
        statusLabel = "Loading…";
      } else if (r.reqReadFailed) {
        statusLabel = "Read Error";
      } else if (r.claimableUsdfr > 0n) {
        statusLabel = "Ready to Claim";
      } else if (r.sharesRemaining === 0n) {
        statusLabel = "Completed";
      } else if (r.eligReadFailed || r.eligibleAt === undefined) {
        statusLabel = "Read Error";
      } else if (chainNowSec === undefined) {
        statusLabel = latestBlockError ? "Read Error" : "Checking…";
      } else if (r.eligibleAt > 0 && chainNowSec >= r.eligibleAt) {
        statusLabel = "Eligible / Awaiting Epoch";
      } else {
        statusLabel = "Cooling Down";
      }

      return {
        ...r,
        previewUsdcOut,
        previewFailed,
        isDirectUsdcUnavailable,
        isImpairedQuote,
        statusLabel,
      };
    });
  }, [baseRequests, claimableRequests, previewRedeemReads, previewRedeemReadsError, chainNowSec, latestBlockError]);

  // ── 6. Derived Telemetry & Fail-Closed Gates (`[H-04]`, `[H-06]`, `[M-04]`, `[L-02]`) ─
  const activeFloorBps = tierTuple?.[1];
  const programSecRemaining = tierTuple !== undefined ? Number(tierTuple[2]) : undefined;

  // Round TVL UP to match contract `Math.ceilDiv(totalActiveAssetsUsdfr(), 1e12)`
  const activeTvlUsdc =
    totalActiveAssetsUsdfr !== undefined
      ? (totalActiveAssetsUsdfr + ONE_USDC_WAD - 1n) / ONE_USDC_WAD
      : undefined;
  const tvlClosed = tvlCapUsdc === 0n;
  const tvlPct =
    tvlCapUsdc !== undefined && activeTvlUsdc !== undefined
      ? tvlCapUsdc === 0n
        ? 100
        : Math.min(100, Number((activeTvlUsdc * 10_000n) / tvlCapUsdc) / 100)
      : undefined;
  const tvlHeadroomUsdc =
    tvlCapUsdc !== undefined && activeTvlUsdc !== undefined
      ? tvlCapUsdc > activeTvlUsdc
        ? tvlCapUsdc - activeTvlUsdc
        : 0n
      : undefined;

  const userActiveShares = userTuple?.[0];
  const userActivePrincipal18 = userTuple?.[1];
  const userDepositedBasis18 = userTuple?.[2];
  const userCumReq18 = userTuple?.[5];
  const userCumActSigned18 = userTuple?.[6];
  const userClaimedShortfall18 = userTuple?.[7];
  const userProgramSettled = userTuple?.[10];
  const principalBasisDisplay = useMemo(
    () =>
      computeYnPrincipalBasisDisplay({
        activePrincipal18: userActivePrincipal18,
        depositedBasis18: userDepositedBasis18,
        lossScaleWad,
        programState,
        programSettled: userProgramSettled,
        cumReq18: userCumReq18,
        cumActSigned18: userCumActSigned18,
        claimedShortfall18: userClaimedShortfall18,
      }),
    [
      userActivePrincipal18,
      userDepositedBasis18,
      lossScaleWad,
      programState,
      userProgramSettled,
      userCumReq18,
      userCumActSigned18,
      userClaimedShortfall18,
    ],
  );
  // v5.0 one-way floor: 100% of activeShares is withdrawable with zero surplus skimming.
  const netWithdrawableShares = floorTuple?.[0];
  const aboveFloorYieldUsdfr = floorTuple?.[1];
  const aboveFloorDisplay =
    aboveFloorYieldUsdfr !== undefined ? fmtFixedTrunc(aboveFloorYieldUsdfr, 18, 2) : null;
  const hasAboveFloorDisplay = aboveFloorDisplay !== null && aboveFloorDisplay !== "0.00";

  const conservativeWithdrawRate = conservativeSusdfrRate;

  const userNetActiveUsdfr =
    netWithdrawableShares !== undefined && conservativeWithdrawRate !== undefined
      ? (netWithdrawableShares * conservativeWithdrawRate) / ONE_SHARE_WAD
      : undefined;

  const withdrawParse = useMemo(() => parseExactDecimalInput(withdrawInput, SHARE_DECIMALS), [withdrawInput]);
  const parsedWithdrawShares = withdrawParse.value;

  // Atomic MAX mode stays armed ONLY while the user's `activeShares` matches the anchor captured when
  // MAX was clicked (`[Round-3 MEDIUM-01]`). Any new deposit/withdrawal immediately disarms stale full-exit mode.
  const effectiveMaxWithdraw =
    isMaxWithdraw &&
    maxWithdrawGrossAnchor !== null &&
    userActiveShares !== undefined &&
    userActiveShares === maxWithdrawGrossAnchor &&
    netWithdrawableShares !== undefined &&
    netWithdrawableShares > 0n;

  const remNetSharesForRead =
    !effectiveMaxWithdraw &&
    netWithdrawableShares !== undefined &&
    parsedWithdrawShares !== null &&
    parsedWithdrawShares > 0n &&
    parsedWithdrawShares < netWithdrawableShares
      ? netWithdrawableShares - parsedWithdrawShares
      : undefined;

  // YN-02 / D068: Query whole-position `sUSDfr.convertToAssets(...)` directly so dust, queue-minimum,
  // and residual checks match on-chain `RedemptionQueue` & `YieldNetworkVaultMath.sol:1003,1106` to the wei
  // (avoiding two-step floor drift from multiplying by the rounded 1-share `currentExchangeRate`).
  const {
    data: wholeNetActiveAssetsRead,
    isError: wholeNetActiveAssetsError,
    refetch: refetchWholeNetActiveAssets,
  } = useReadContract({
    address: susdfrAddr,
    abi: VAULT_ABI,
    functionName: "convertToAssets",
    args: netWithdrawableShares !== undefined && netWithdrawableShares > 0n ? [netWithdrawableShares] : undefined,
    query: {
      enabled: Boolean(enabled && vaultAddr && susdfrAddr && netWithdrawableShares !== undefined && netWithdrawableShares > 0n),
      ...ACCOUNT_POLL,
    },
  });
  const withdrawSharesWithinBalance =
    !effectiveMaxWithdraw &&
    parsedWithdrawShares !== null &&
    parsedWithdrawShares > 0n &&
    netWithdrawableShares !== undefined &&
    parsedWithdrawShares <= netWithdrawableShares;

  const {
    data: wholeWithdrawAssetsRead,
    isError: wholeWithdrawAssetsError,
    refetch: refetchWholeWithdrawAssets,
  } = useReadContract({
    address: susdfrAddr,
    abi: VAULT_ABI,
    functionName: "convertToAssets",
    args: withdrawSharesWithinBalance ? [parsedWithdrawShares] : undefined,
    query: {
      enabled: Boolean(enabled && vaultAddr && susdfrAddr && withdrawSharesWithinBalance),
      ...ACCOUNT_POLL,
    },
  });
  const {
    data: wholeResidualAssetsRead,
    isError: wholeResidualAssetsError,
    refetch: refetchWholeResidualAssets,
  } = useReadContract({
    address: susdfrAddr,
    abi: VAULT_ABI,
    functionName: "convertToAssets",
    args: remNetSharesForRead !== undefined && remNetSharesForRead > 0n ? [remNetSharesForRead] : undefined,
    query: {
      enabled: Boolean(enabled && vaultAddr && susdfrAddr && remNetSharesForRead !== undefined && remNetSharesForRead > 0n),
      ...ACCOUNT_POLL,
    },
  });

  const userRealizedActiveUsdfr =
    netWithdrawableShares === 0n
      ? 0n
      : !wholeNetActiveAssetsError && typeof wholeNetActiveAssetsRead === "bigint"
        ? wholeNetActiveAssetsRead
        : undefined;
  const wholeWithdrawAssets =
    !wholeWithdrawAssetsError && typeof wholeWithdrawAssetsRead === "bigint"
      ? wholeWithdrawAssetsRead
      : undefined;
  const wholeResidualAssets =
    !wholeResidualAssetsError && typeof wholeResidualAssetsRead === "bigint"
      ? wholeResidualAssetsRead
      : undefined;

  const totalAccruedUsdc = shortfallTuple?.[0];
  const claimedUsdc = shortfallTuple?.[1];
  const claimableNowUsdc = shortfallTuple?.[2];
  const pendingTopUpUsdc = shortfallTuple?.[3];
  const claimUnlocked = shortfallTuple?.[4];

  const depositAllowanceReady = walletUsdcAllowance !== undefined;
  const needsApproval =
    parsedDepositUsdc !== null && depositAllowanceReady && walletUsdcAllowance < parsedDepositUsdc;

  const maxDepositableUsdc =
    walletUsdcBal !== undefined && tvlHeadroomUsdc !== undefined
      ? walletUsdcBal < tvlHeadroomUsdc
        ? walletUsdcBal
        : tvlHeadroomUsdc
      : undefined;

  const exitFrozen =
    (unresolvedPastDue !== undefined && unresolvedPastDue > 0n) ||
    reserveLossLocked === true ||
    queuePaused === true;

  // CRV-YN-FE-07 / CRV-YN4-FE-03 / CRV-YN41-08(a): Fail closed on all claim/escape actions unless compliance
  // AND core exit telemetry succeed — never let deposit-only `minDepositUsdc`/impairmentSource or display reads trap exits/claims.
  const claimsBlocked =
    vaultReadsError ||
    coreExitProtocolFailed ||
    sanctionsTelemetryFailed ||
    isSanctioned !== false;

  const depositBlockReason: string | null = useMemo(() => {
    if (!isConnected) return "Connect your wallet to deposit.";
    if (!rightNetwork) return `Switch your wallet to ${NETWORK_NAME}.`;
    if (
      depositVaultTelemetryFailed ||
      protocolTelemetryFailed ||
      depositUserTelemetryFailed ||
      exitFreezeState.kind === "unavailable"
    ) {
      return "On-chain vault, protocol, or exit-freeze reads failed; refresh before transacting.";
    }
    if (
      depositsPaused === undefined ||
      allowlistEnabled === undefined ||
      tvlCapUsdc === undefined ||
      tvlHeadroomUsdc === undefined ||
      minDepositUsdc === undefined ||
      accrualFresh === undefined ||
      controllerPaused === undefined ||
      susdfrPaused === undefined ||
      queuePaused === undefined ||
      reserveLossLocked === undefined ||
      pendingSeniorImpairment === undefined ||
      unresolvedPastDue === undefined ||
      walletUsdcBal === undefined ||
      walletUsdcAllowance === undefined ||
      isSanctioned === undefined
    ) {
      return "Loading live on-chain vault state…";
    }
    if (isSanctioned) return "This wallet is blocked under the sanctions compliance screen.";
    if (depositsPaused) {
      return exitFrozen
        ? "New Yield Network deposits and canonical exits are currently paused."
        : "New Yield Network deposits are paused (withdrawals and claims remain open).";
    }
    if (controllerPaused || susdfrPaused) return "Core protocol minting or sUSDfr staking is currently paused.";
    // CRV-YN-FE-06: Block new deposits whenever canonical exits are frozen or senior impairment is active.
    if (exitFrozen) {
      return "Canonical sUSDfr exits are temporarily frozen (past-due exposure, reserve-loss lock, or queue pause); new deposits are blocked.";
    }
    if (
      pendingSeniorImpairment > 0n ||
      (conservativeSusdfrRate !== undefined &&
        susdfrRate !== undefined &&
        susdfrRate > conservativeSusdfrRate + ONE_USDC_WAD)
    ) {
      return "An active senior impairment mark is declared on sUSDfr; new YN deposits are blocked until impairment resolves.";
    }
    if (tvlClosed) return "Vault TVL cap is currently set to $0 (deposits closed).";
    if (depositsClosedByImpairment) {
      return "Deposits Closed (Impairment): conservative exit NAV is currently zero.";
    }
    if (allowlistEnabled && isUserAllowlisted !== true) {
      return "Yield Network depositor allowlist is active and this wallet is not allowlisted.";
    }
    if (depositParse.error) return depositParse.error;
    if (parsedDepositUsdc === null) return "Enter a USDC deposit amount.";
    if (parsedDepositUsdc < minDepositUsdc) {
      return `Minimum deposit is ${fmtAmount(minDepositUsdc, 6, 2)} USDC (${launchAt === 0 ? "launch deposit floor" : "queue anti-dust minimum"}).`;
    }
    if (parsedDepositUsdc > walletUsdcBal) return "Deposit exceeds your wallet USDC balance.";
    if (parsedDepositUsdc > tvlHeadroomUsdc) {
      return `Deposit exceeds remaining TVL cap headroom (${fmtAmount(tvlHeadroomUsdc, 6, 2)} USDC).`;
    }
    if (!needsApproval) {
      if (previewDepositError) return "Unable to quote canonical sUSDfr shares from RPC. Refresh and retry.";
      if (previewDepositShares === undefined) return "Quoting canonical sUSDfr shares…";
      if (previewDepositShares === 0n) return "Deposit amount quotes 0 canonical sUSDfr shares.";
    }
    return null;
  }, [
    isConnected,
    rightNetwork,
    depositVaultTelemetryFailed,
    protocolTelemetryFailed,
    depositUserTelemetryFailed,
    exitFreezeState.kind,
    depositsPaused,
    allowlistEnabled,
    tvlCapUsdc,
    tvlHeadroomUsdc,
    minDepositUsdc,
    depositsClosedByImpairment,
    accrualFresh,
    controllerPaused,
    susdfrPaused,
    queuePaused,
    reserveLossLocked,
    pendingSeniorImpairment,
    conservativeSusdfrRate,
    susdfrRate,
    unresolvedPastDue,
    walletUsdcBal,
    walletUsdcAllowance,
    isSanctioned,
    exitFrozen,
    tvlClosed,
    isUserAllowlisted,
    depositParse.error,
    parsedDepositUsdc,
    launchAt,
    needsApproval,
    previewDepositError,
    previewDepositShares,
  ]);

  // CRV-YN-06 / NEW-05 / CRV-YN4-FE-06: Sub-minimum dust positions (< queue.minRedemptionValue at canonical realized NAV)
  // can exit directly as canonical sUSDfr via withdrawDustAsSUSDfr(), unlocking any accrued Sylva shortfall.
  // Require live pastDue (and implementation probe if needed) to finish loading before enabling dust escape hatch.
  const pastDueReady =
    !pastDueRead.isLoading &&
    unresolvedPastDue !== undefined &&
    (needsImplProbe
      ? !implSlotRead.isLoading && implSlotRead.data !== undefined
      : pastDueRead.data !== undefined);
  const isDustPosition = Boolean(
    netWithdrawableShares !== undefined &&
      netWithdrawableShares > 0n &&
      minRedemptionValue !== undefined &&
      userRealizedActiveUsdfr !== undefined &&
      userRealizedActiveUsdfr < minRedemptionValue,
  );
  const canWithdrawDust = Boolean(
    !busy &&
      isConnected &&
      rightNetwork &&
      isDustPosition &&
      !claimsBlocked &&
      !exitUserTelemetryFailed &&
      pastDueReady &&
      exitFreezeState.kind !== "unavailable" &&
      !exitFrozen &&
      susdfrPaused === false,
  );

  const withdrawBlockReason: string | null = useMemo(() => {
    if (!isConnected) return "Connect your wallet to request a withdrawal.";
    if (!rightNetwork) return `Switch your wallet to ${NETWORK_NAME}.`;
    if (
      vaultReadsError ||
      coreExitProtocolFailed ||
      exitUserTelemetryFailed ||
      exitFreezeState.kind === "unavailable" ||
      wholeNetActiveAssetsError ||
      (withdrawSharesWithinBalance && wholeWithdrawAssetsError) ||
      (!effectiveMaxWithdraw && wholeResidualAssetsError)
    ) {
      return "On-chain withdrawal safety reads failed; refresh before transacting.";
    }
    if (
      userActiveShares === undefined ||
      userActivePrincipal18 === undefined ||
      netWithdrawableShares === undefined ||
      susdfrRate === undefined ||
      minRedemptionValue === undefined ||
      queuePaused === undefined ||
      reserveLossLocked === undefined ||
      unresolvedPastDue === undefined ||
      isSanctioned === undefined
    ) {
      return "Loading live withdrawal eligibility…";
    }
    if (isSanctioned) return "This wallet is blocked under the sanctions compliance screen.";
    if (queuePaused) return "Canonical RedemptionQueue is currently paused.";
    if (unresolvedPastDue > 0n) return "A facility has unresolved past-due exposure; sUSDfr exits are temporarily frozen.";
    if (reserveLossLocked) return "Reserve-loss exit lock is active; queue withdrawals are frozen pending resolution.";
    if (effectiveMaxWithdraw) {
      if (netWithdrawableShares === 0n) return "No active sUSDfr balance available.";
      if (userRealizedActiveUsdfr === undefined) return "Quoting whole-position canonical sUSDfr value…";
      if (userRealizedActiveUsdfr < minRedemptionValue) {
        return `Position value is below the ${fmtAmount(minRedemptionValue, 18, 2)} USDfr RedemptionQueue minimum. Use "Withdraw Dust as sUSDfr" below to exit directly and unlock shortfall.`;
      }
    } else {
      if (withdrawParse.error) return withdrawParse.error;
      if (parsedWithdrawShares === null) return "Enter sUSDfr shares to queue.";
      if (parsedWithdrawShares > netWithdrawableShares) {
        return "Amount exceeds your active sUSDfr balance.";
      }
      if (wholeWithdrawAssets === undefined) return "Quoting whole-position canonical sUSDfr value…";
      if (wholeWithdrawAssets < minRedemptionValue) {
        return `Redemption must be worth at least ${fmtAmount(minRedemptionValue, 18, 2)} USDfr (RedemptionQueue minimum).`;
      }
      const remNetShares = netWithdrawableShares - parsedWithdrawShares;
      if (remNetShares > 0n) {
        if (wholeResidualAssets === undefined) return "Quoting residual position canonical sUSDfr value…";
        const effectiveMinVal =
          minRedemptionValue > ONE_USDC_WAD ? minRedemptionValue + 10n ** 18n : ONE_USDC_WAD + 10n ** 18n;
        // YN-02 / D068: Match contract _planWithdraw (`susdfr.convertToAssets(grossShares - shares)`).
        const remNetValue = wholeResidualAssets;
        const principalReduced =
          userActiveShares > 0n
            ? (userActivePrincipal18 * parsedWithdrawShares + userActiveShares - 1n) / userActiveShares
            : 0n;
        if (remNetValue < effectiveMinVal || principalReduced >= userActivePrincipal18) {
          return `Partial withdrawal would leave a sub-minimum residual (< ${fmtAmount(effectiveMinVal, 18, 2)} USDfr). Click MAX to withdraw your full position.`;
        }
      }
    }
    if (!withdrawAck) {
      return "Confirm that you understand queue entries are irrevocable with a minimum 21-day FIFO holding period.";
    }
    return null;
  }, [
    isConnected,
    rightNetwork,
    vaultReadsError,
    coreExitProtocolFailed,
    exitUserTelemetryFailed,
    exitFreezeState.kind,
    wholeNetActiveAssetsError,
    wholeWithdrawAssetsError,
    wholeResidualAssetsError,
    userActiveShares,
    userActivePrincipal18,
    netWithdrawableShares,
    susdfrRate,
    minRedemptionValue,
    queuePaused,
    reserveLossLocked,
    unresolvedPastDue,
    isSanctioned,
    effectiveMaxWithdraw,
    withdrawSharesWithinBalance,
    userRealizedActiveUsdfr,
    wholeWithdrawAssets,
    wholeResidualAssets,
    withdrawParse.error,
    parsedWithdrawShares,
    withdrawAck,
  ]);

  const hasLiveEstimatorClock = launchAt !== undefined && chainNowSec !== undefined;
  const elapsedProgramDays = useMemo(() => {
    if (!launchAt || launchAt === 0 || chainNowSec === undefined) return 0;
    return Math.max(0, Math.min(90, (chainNowSec - launchAt) / 86_400));
  }, [launchAt, chainNowSec]);

  const estDepositValid = estDepositInput.trim() !== "" && Number.isFinite(Number(estDepositInput)) && Number(estDepositInput) > 0;
  const estAprValid = estAprInput.trim() !== "" && Number.isFinite(Number(estAprInput)) && Number(estAprInput) >= 0;

  const estimate = useMemo(
    () => estimate90DayLaunchFloor(Number(estDepositInput), Number(estAprInput), elapsedProgramDays),
    [estDepositInput, estAprInput, elapsedProgramDays],
  );

  async function refreshAll() {
    await Promise.all([
      refetchBlock(),
      refetchVault(),
      refetchProtocol(),
      hasLiveImpairmentSource ? refetchPendingImpairment() : Promise.resolve(),
      pastDueRead.refetch(),
      refetchUser(),
      sliceLimit > 0n ? refetchRequestIdsSlice() : Promise.resolve(),
      refetchWalletExtra(),
      depositUsdfrIn !== undefined ? refetchPreviewDeposit() : Promise.resolve(),
      netWithdrawableShares !== undefined && netWithdrawableShares > 0n
        ? refetchWholeNetActiveAssets()
        : Promise.resolve(),
      withdrawSharesWithinBalance
        ? refetchWholeWithdrawAssets()
        : Promise.resolve(),
      remNetSharesForRead !== undefined && remNetSharesForRead > 0n
        ? refetchWholeResidualAssets()
        : Promise.resolve(),
      userRequestIds.length > 0 ? refetchQueueReqs() : Promise.resolve(),
      claimableRequests.length > 0 ? refetchPreviews() : Promise.resolve(),
    ]);
  }

  function assertSessionUnchanged(expectedAddr: string | undefined, expectedChain: number | undefined) {
    const conn = getConnection(config);
    if (!expectedAddr || conn.address?.toLowerCase() !== expectedAddr.toLowerCase()) {
      throw new Error("Wallet account changed while preparing transaction. Review details and retry.");
    }
    if (expectedChain === undefined || conn.chainId !== expectedChain || conn.chainId !== EXPECTED_CHAIN.id) {
      throw new Error(`Wallet network changed while preparing transaction. Switch back to ${NETWORK_NAME}.`);
    }
  }

  async function resolveChainDeadline(): Promise<bigint> {
    const client =
      IS_LOCAL_FORK && walletClient
        ? createPublicClient({chain: EXPECTED_CHAIN, transport: custom(walletClient)})
        : publicClient;
    if (client) {
      try {
        const blk = await client.getBlock();
        return blk.timestamp + BigInt(YN_DEFAULT_DEADLINE_SEC);
      } catch {
        // CRV-YN-FE-08: Fail closed on mainnet/testnet rather than signing with a stale cached block timestamp.
        if (!IS_LOCAL_FORK) {
          throw new Error("Unable to read live Ethereum block timestamp from RPC. Refresh and retry.");
        }
      }
    } else if (!IS_LOCAL_FORK) {
      throw new Error("Ethereum RPC client unavailable to compute transaction deadline. Refresh and retry.");
    }
    const baseSec = Math.max(chainNowSec ?? 0, wallClockSec());
    return BigInt(baseSec + YN_DEFAULT_DEADLINE_SEC);
  }

  function releasePreparing(gen: number) {
    if (prepGenRef.current === gen) {
      preparingRef.current = false;
      setPreparing(false);
    }
  }

  async function handleApproveOrDeposit() {
    if (preparingRef.current || busy || writeFlow.isBusy?.()) return;
    if (!vaultAddr || !usdcAddr || parsedDepositUsdc === null || depositBlockReason !== null) return;
    const expectedAddr = address;
    const expectedChain = chainId;
    const prepGen = ++prepGenRef.current;
    setSandboxBanner(null);
    preparingRef.current = true;
    setPreparing(true);
    try {
      if (needsApproval) {
        // CRV-YN4-FE-02: Release local preparing lock immediately upon handing off to `writeFlow.run`
        // so `writeFlow.unlockStopped()` and wallet/chain switches unlock controls immediately;
        // synchronous `writeFlow.isBusy()` prevents same-tick re-entry before React commits `busy`.
        const runPromise = writeFlow.run({
          address: usdcAddr,
          abi: ERC20_ABI as unknown as Abi,
          functionName: "approve",
          args: [vaultAddr, parsedDepositUsdc],
          skipReliefGasHeadroom: true,
          assertBeforeWallet: () => assertSessionUnchanged(expectedAddr, expectedChain),
          decodeError: (err) => decodeYnWriteError(err, {isLocalFork: IS_LOCAL_FORK}),
          onSuccess: () => {
            setApprovalJustConfirmed(true);
            void refreshAll();
          },
        });
        releasePreparing(prepGen);
        await runPromise;
        return;
      }

      const quotedShares = previewDepositShares;
      if (quotedShares === undefined || quotedShares === 0n) return;
      const minSharesOut = (quotedShares * (10_000n - YN_SLIPPAGE_BPS)) / 10_000n || 1n;

      const deadline = await resolveChainDeadline();
      if (prepGenRef.current !== prepGen || writeFlow.isBusy?.()) return;
      assertSessionUnchanged(expectedAddr, expectedChain);

      const runPromise = writeFlow.run({
        address: vaultAddr,
        abi: YIELD_NETWORK_VAULT_WRITE_ABI,
        functionName: "deposit",
        args: [parsedDepositUsdc, minSharesOut, deadline],
        keepPendingUntilReceipt: true,
        assertBeforeWallet: () => assertSessionUnchanged(expectedAddr, expectedChain),
        decodeError: (err) => decodeYnWriteError(err, {isLocalFork: IS_LOCAL_FORK}),
        onSuccess: () => {
          setDepositInput("");
          setWithdrawInput("");
          setIsMaxWithdraw(false);
          setMaxWithdrawGrossAnchor(null);
          setApprovalJustConfirmed(false);
          void refreshAll();
        },
      });
      releasePreparing(prepGen);
      await runPromise;
    } catch (err) {
      if (prepGenRef.current !== prepGen) return;
      if (writeFlow.status.phase === "success") writeFlow.reset();
      setSandboxBanner({
        tone: "error",
        text: err instanceof Error ? err.message : "Transaction aborted before signing.",
      });
    } finally {
      releasePreparing(prepGen);
    }
  }

  async function handleClaimShortfall() {
    if (preparingRef.current || busy || writeFlow.isBusy?.()) return;
    if (
      !vaultAddr ||
      !isConnected ||
      !rightNetwork ||
      claimsBlocked ||
      shortfallReadFailed ||
      claimUnlocked !== true ||
      claimableNowUsdc === undefined ||
      claimableNowUsdc === 0n
    ) {
      return;
    }
    const expectedAddr = address;
    const expectedChain = chainId;
    const prepGen = ++prepGenRef.current;
    setSandboxBanner(null);
    preparingRef.current = true;
    setPreparing(true);
    try {
      // CRV-YN-FE-03 / CRV-YN-FE-08 / CRV-YN4-FE-02: Retain full HV-09 relief gas headroom,
      // keep pending until canonical receipt, and hand off lock ownership to `writeFlow`.
      const runPromise = writeFlow.run({
        address: vaultAddr,
        abi: YIELD_NETWORK_VAULT_WRITE_ABI,
        functionName: "claimShortfall",
        args: [],
        keepPendingUntilReceipt: true,
        assertBeforeWallet: () => assertSessionUnchanged(expectedAddr, expectedChain),
        decodeError: (err) => decodeYnWriteError(err, {isLocalFork: IS_LOCAL_FORK}),
        onSuccess: () => {
          void refreshAll();
        },
      });
      releasePreparing(prepGen);
      await runPromise;
    } finally {
      releasePreparing(prepGen);
    }
  }

  async function handleRequestWithdraw() {
    if (preparingRef.current || busy || writeFlow.isBusy?.()) return;
    const useAtomicMax = effectiveMaxWithdraw;
    if (!vaultAddr || withdrawBlockReason !== null || (!useAtomicMax && parsedWithdrawShares === null)) return;
    const expectedAddr = address;
    const expectedChain = chainId;
    const prepGen = ++prepGenRef.current;
    setSandboxBanner(null);
    const minSharesOut =
      useAtomicMax && netWithdrawableShares !== undefined
        ? (netWithdrawableShares * (10_000n - YN_SLIPPAGE_BPS)) / 10_000n || 1n
        : 0n;
    preparingRef.current = true;
    setPreparing(true);
    try {
      const runPromise = writeFlow.run({
        address: vaultAddr,
        abi: YIELD_NETWORK_VAULT_WRITE_ABI,
        functionName: useAtomicMax ? "requestWithdrawAll" : "requestWithdraw",
        args: [useAtomicMax ? minSharesOut : parsedWithdrawShares!],
        keepPendingUntilReceipt: true,
        assertBeforeWallet: () => assertSessionUnchanged(expectedAddr, expectedChain),
        decodeError: (err) => decodeYnWriteError(err, {isLocalFork: IS_LOCAL_FORK}),
        onSuccess: () => {
          setWithdrawInput("");
          setIsMaxWithdraw(false);
          setMaxWithdrawGrossAnchor(null);
          setWithdrawAck(false);
          void refreshAll();
        },
      });
      releasePreparing(prepGen);
      await runPromise;
    } finally {
      releasePreparing(prepGen);
    }
  }

  async function handleWithdrawDust() {
    if (preparingRef.current || busy || writeFlow.isBusy?.()) return;
    if (!vaultAddr || !canWithdrawDust) return;
    const expectedAddr = address;
    const expectedChain = chainId;
    const prepGen = ++prepGenRef.current;
    setSandboxBanner(null);
    preparingRef.current = true;
    setPreparing(true);
    try {
      const runPromise = writeFlow.run({
        address: vaultAddr,
        abi: YIELD_NETWORK_VAULT_WRITE_ABI,
        functionName: "withdrawDustAsSUSDfr",
        args: [],
        keepPendingUntilReceipt: true,
        assertBeforeWallet: () => assertSessionUnchanged(expectedAddr, expectedChain),
        decodeError: (err) => decodeYnWriteError(err, {isLocalFork: IS_LOCAL_FORK}),
        onSuccess: () => {
          setWithdrawInput("");
          setIsMaxWithdraw(false);
          setMaxWithdrawGrossAnchor(null);
          void refreshAll();
        },
      });
      releasePreparing(prepGen);
      await runPromise;
    } finally {
      releasePreparing(prepGen);
    }
  }

  async function handleClaimWithdrawal(requestId: bigint, previewUsdcOut: bigint | undefined, asUsdfr: boolean) {
    if (preparingRef.current || busy || writeFlow.isBusy?.()) return;
    if (!vaultAddr || !isConnected || !rightNetwork || claimsBlocked) return;
    const expectedAddr = address;
    const expectedChain = chainId;
    const prepGen = ++prepGenRef.current;
    setSandboxBanner(null);
    preparingRef.current = true;
    setPreparing(true);
    try {
      if (asUsdfr) {
        const runPromise = writeFlow.run({
          address: vaultAddr,
          abi: YIELD_NETWORK_VAULT_WRITE_ABI,
          functionName: "claimWithdrawalAsUSDfr",
          args: [requestId],
          keepPendingUntilReceipt: true,
          assertBeforeWallet: () => assertSessionUnchanged(expectedAddr, expectedChain),
          decodeError: (err) => decodeYnWriteError(err, {isLocalFork: IS_LOCAL_FORK}),
          onSuccess: () => {
            void refreshAll();
          },
        });
        releasePreparing(prepGen);
        await runPromise;
        return;
      }

      if (previewRedeemReadsError || previewUsdcOut === undefined || previewUsdcOut === 0n) return;
      const minUsdcOut = computeYnMinUsdcOut(previewUsdcOut);

      const deadline = await resolveChainDeadline();
      if (prepGenRef.current !== prepGen || writeFlow.isBusy?.()) return;
      assertSessionUnchanged(expectedAddr, expectedChain);

      const runPromise = writeFlow.run({
        address: vaultAddr,
        abi: YIELD_NETWORK_VAULT_WRITE_ABI,
        functionName: "claimWithdrawal",
        args: [requestId, minUsdcOut, deadline],
        keepPendingUntilReceipt: true,
        assertBeforeWallet: () => assertSessionUnchanged(expectedAddr, expectedChain),
        decodeError: (err) => decodeYnWriteError(err, {isLocalFork: IS_LOCAL_FORK}),
        onSuccess: () => {
          void refreshAll();
        },
      });
      releasePreparing(prepGen);
      await runPromise;
    } catch (err) {
      if (prepGenRef.current !== prepGen) return;
      if (writeFlow.status.phase === "success") writeFlow.reset();
      setSandboxBanner({
        tone: "error",
        text: err instanceof Error ? err.message : "Transaction aborted before signing.",
      });
    } finally {
      releasePreparing(prepGen);
    }
  }

  async function handleLocalTimeTravel(days: number) {
    if (!IS_LOCAL_FORK || preparingRef.current || busy) return;
    setSandboxBusy(true);
    writeFlow.reset();
    setSandboxBanner({tone: "info", text: `Advancing local Anvil fork by +${days} days and catching up accrual…`});
    try {
      if (!RPC_URL) throw new Error("Local fork RPC URL not configured.");
      const rpcCall = async (method: string, params: unknown[]) => {
        const res = await fetch(RPC_URL, {
          method: "POST",
          headers: {"content-type": "application/json"},
          body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params}),
        });
        if (!res.ok) throw new Error(`Local RPC HTTP ${res.status} on ${method}`);
        const j = (await res.json()) as {result?: unknown; error?: {message?: string}};
        if (j.error) throw new Error(j.error.message ?? `${method} failed`);
        return j.result;
      };

      await rpcCall("evm_increaseTime", [days * 86_400]);
      await rpcCall("evm_mine", []);

      let checkpointNote = "";
      if (reservesAddr && isConnected && rightNetwork && walletClient && address) {
        const execClient = createPublicClient({chain: EXPECTED_CHAIN, transport: custom(walletClient)});
        try {
          for (let i = 0; i < 16; i += 1) {
            const snap = await execClient.readContract({
              address: reservesAddr,
              abi: RESERVE_CHECKPOINT_ABI,
              functionName: "accrualSnapshot",
            });
            const snapEnabled = snap[7];
            const snapFresh = snap[8];
            if (!snapEnabled || snapFresh) break;
            const {request} = await execClient.simulateContract({
              account: address,
              address: reservesAddr,
              abi: RESERVE_CHECKPOINT_ABI,
              functionName: "checkpointAccrual",
              args: [32n],
            });
            const hash = await walletClient.writeContract(request);
            const rec = await execClient.waitForTransactionReceipt({hash});
            if (rec.status !== "success") {
              checkpointNote = ` (Note: checkpointAccrual step ${i + 1} reverted on-chain.)`;
              break;
            }
          }
        } catch (cpErr) {
          const decoded = decodeYnWriteError(cpErr, {isLocalFork: true});
          checkpointNote = ` (Accrual catch-up note: ${decoded.message})`;
        }
      }

      await refreshAll();
      setSandboxBanner({
        tone: "success",
        text: `Local fork warped +${days} days. Live tier, shortfall, and queue telemetry refreshed.${checkpointNote}`,
      });
    } catch (err) {
      setSandboxBanner({
        tone: "error",
        text: err instanceof Error ? err.message : "Failed to advance local Anvil clock.",
      });
    } finally {
      setSandboxBusy(false);
    }
  }

  if (!enabled || !vaultAddr) {
    return (
      <div className="panel space-y-3 p-6">
        <h2 className="font-display text-[18px] font-semibold tracking-tight">
          Yield Network Vault Unavailable
        </h2>
        <p className="text-[14px] leading-relaxed text-ink-muted">
          This dedicated partner vault endpoint is not active in this deployment.
        </p>
      </div>
    );
  }

  const activeWriteBanner = writeStatusBanner(writeFlow.status, txExplorer);
  // CRV-YN4-FE-06: Pre-flight error banners always take priority over stale confirmation banners.
  const displayBanner =
    sandboxBanner?.tone === "error" ? sandboxBanner : activeWriteBanner ?? sandboxBanner;

  const subsidyFullyCovered =
    subsidyBalanceUsdc !== undefined && reservedObligationUsdc !== undefined
      ? subsidyBalanceUsdc >= reservedObligationUsdc
      : undefined;

  const statusBadgeText = statusVaultTelemetryFailed
    ? "RPC Read Error — Refresh Required"
    : programState === undefined
      ? "Loading Live Vault State…"
      : programState === 0
        ? "Awaiting First YN Deposit (90-Day Clock Armed)"
        : programState >= 1 && programState <= 3 && activeFloorBps !== undefined && programSecRemaining !== undefined
          ? `Tier ${programState} Active · ${(activeFloorBps / 100).toFixed(2)}% p.a. Floor · ${formatYnDuration(programSecRemaining)} left`
          : `90-Day Floor Completed · Normal Variable sUSDfr (${YN_POST_LAUNCH_TARGET_LABEL})`;

  const accessBadgeText =
    allowlistEnabled === undefined
      ? "Access: Loading…"
      : allowlistEnabled
        ? "YN Allowlist Active"
        : "Open Access (Allowlist Toggle Ready)";

  const feeSummaryText =
    managementFeeBps !== undefined && performanceFeeBps !== undefined
      ? `${(managementFeeBps / 100).toFixed(2)}% mgmt / ${(performanceFeeBps / 100).toFixed(2)}% perf (ADR-0031)`
      : "ADR-0031 protocol fee schedule";

  const feeCaptionShort =
    managementFeeBps !== undefined && performanceFeeBps !== undefined
      ? `Net of ${(managementFeeBps / 100).toFixed(2)}% mgmt · ${(performanceFeeBps / 100).toFixed(2)}% perf`
      : "Net of ADR-0031 fees";

  return (
    <div className="space-y-6">
      {/* ── Top Status & Wallet Bar ────────────────────────────────────── */}
      <div className="panel flex flex-col gap-4 p-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center whitespace-nowrap rounded-pill border border-line bg-surface px-3 py-1 text-[11.5px] font-medium text-accent">
              {statusBadgeText}
            </span>
            <span className="inline-flex items-center whitespace-nowrap rounded-pill border border-line bg-white px-3 py-1 text-[11.5px] font-medium text-ink-muted">
              {accessBadgeText}
            </span>
            {depositsPaused === true ? (
              <span className="inline-flex items-center whitespace-nowrap rounded-pill border border-amber-500/40 bg-amber-500/10 px-3 py-1 text-[11.5px] font-medium text-amber-800">
                {exitFrozen || exitFreezeState.kind === "unavailable"
                  ? "Deposits & Exits Paused"
                  : "Deposits Paused (Exits Open)"}
              </span>
            ) : null}
            {accrualFresh === false ? (
              <span className="inline-flex items-center whitespace-nowrap rounded-pill border border-amber-500/40 bg-amber-500/10 px-3 py-1 text-[11.5px] font-medium text-amber-800">
                Accrual Boundary Pending (Auto-Catchup Enabled)
              </span>
            ) : null}
            {exitFrozen ? (
              <span className="inline-flex items-center whitespace-nowrap rounded-pill border border-red-500/40 bg-red-500/10 px-3 py-1 text-[11.5px] font-medium text-red-800">
                Queue Exit Interlock Active
              </span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[12.5px] leading-5 text-ink-muted">
            <span className="inline-flex items-baseline gap-1.5 whitespace-nowrap">
              <span className="text-ink-faint">YN Vault</span>
              {addrExplorer ? (
                <a
                  href={`${addrExplorer}${vaultAddr}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={vaultAddr}
                  className="font-mono text-[11.5px] text-ink underline decoration-line-strong hover:text-accent"
                >
                  {shortAddress(vaultAddr)}
                </a>
              ) : (
                <span title={vaultAddr} className="font-mono text-[11.5px] text-ink">
                  {shortAddress(vaultAddr)}
                </span>
              )}
            </span>
            <span className="inline-flex items-baseline gap-1.5 whitespace-nowrap">
              <span className="text-ink-faint">Network</span>
              <span className="font-medium text-ink">{NETWORK_NAME}</span>
            </span>
            {sylvaAddr ? (
              <span className="inline-flex items-baseline gap-1.5 whitespace-nowrap">
                <span className="text-ink-faint">Sylva Sponsor</span>
                <span title={sylvaAddr} className="font-mono text-[11.5px] text-ink">
                  {shortAddress(sylvaAddr)}
                </span>
              </span>
            ) : null}
          </div>
        </div>
        <div className="shrink-0">
          <ConnectControl />
        </div>
      </div>

      <NetworkBanner />

      {(() => {
        const allActionsFailed = vaultReadsError || coreExitProtocolFailed || sanctionsTelemetryFailed;
        const depositSideFailed =
          depositVaultTelemetryFailed || depositImpairmentTelemetryFailed || depositUserTelemetryFailed;
        if (!allActionsFailed && !exitUserTelemetryFailed && !depositSideFailed && !shortfallReadFailed) {
          return null;
        }
        let alertCopy: string;
        if (allActionsFailed) {
          alertCopy =
            "Unable to read live YieldNetworkVault, protocol, or compliance state from the configured RPC. Transaction submission and claims are disabled until live on-chain telemetry is restored.";
        } else if (exitUserTelemetryFailed) {
          alertCopy =
            depositSideFailed || shortfallReadFailed
              ? "Unable to read live account telemetry from the configured RPC. Affected deposit, withdrawal, or shortfall actions are disabled until live telemetry is restored; settled claims remain available."
              : "Unable to read live position telemetry from the configured RPC. New withdrawals are disabled until live telemetry is restored; settled claims remain available.";
        } else if (depositSideFailed && shortfallReadFailed) {
          alertCopy =
            "Unable to read live deposit-side and Sylva shortfall telemetry from the configured RPC. New deposits and shortfall claims are disabled until live telemetry is restored; withdrawals remain available.";
        } else if (shortfallReadFailed) {
          alertCopy =
            "Unable to read live Sylva shortfall telemetry from the configured RPC. Shortfall claims are disabled until live telemetry is restored; deposits and withdrawals remain available.";
        } else {
          alertCopy =
            "Unable to read live deposit-side protocol or wallet telemetry from the configured RPC. New deposits are disabled until live telemetry is restored; withdrawals and claims remain available.";
        }
        return (
          <div
            role="alert"
            className="rounded-card border border-red-500/40 bg-red-500/10 px-4 py-3 text-[13px] text-red-900"
          >
            {alertCopy}
          </div>
        );
      })()}

      {/* ── Launch Floor 90-Day Schedule Cards ─────────────────────────── */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {YN_LAUNCH_TIERS.map((t) => {
          const isCurrent = programState === t.tier;
          const isPast = programState !== undefined && programState > t.tier;
          return (
            <div
              key={t.tier}
              className={`panel flex flex-col justify-between p-5 transition ${isCurrent ? "border-accent ring-1 ring-accent/30" : ""}`}
            >
              <div>
                <div className="flex h-6 items-center justify-between gap-2">
                  <span className="running-head whitespace-nowrap">{t.label}</span>
                  {isCurrent ? (
                    <span className="whitespace-nowrap rounded-pill bg-accent/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-accent">
                      Active
                    </span>
                  ) : isPast ? (
                    <span className="whitespace-nowrap rounded-pill bg-surface px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-faint">
                      Complete
                    </span>
                  ) : programState === 0 && t.tier === 1 ? (
                    <span className="whitespace-nowrap rounded-pill border border-line bg-surface px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-muted">
                      Next
                    </span>
                  ) : null}
                </div>
                <p className="mt-2.5 flex items-baseline gap-1.5 whitespace-nowrap font-display tnum text-[24px] font-semibold leading-tight tracking-tight text-ink">
                  <span>{(t.floorBps / 100).toFixed(2)}%</span>
                  <span className="font-sans text-[13px] font-medium text-ink-faint">p.a.</span>
                </p>
              </div>
              <p className="mt-3 text-[12px] leading-[1.45] text-ink-muted">
                One-way 90-day floor · shortfall via Sylva, 100% upside kept
              </p>
            </div>
          );
        })}

        <div
          className={`panel flex flex-col justify-between p-5 transition ${programState === 4 ? "border-accent ring-1 ring-accent/30" : ""}`}
        >
          <div>
            <div className="flex h-6 items-center justify-between gap-2">
              <span className="running-head whitespace-nowrap">Day 91+</span>
              {programState === 4 ? (
                <span className="whitespace-nowrap rounded-pill bg-accent/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-accent">
                  Active
                </span>
              ) : null}
            </div>
            <p className="mt-2.5 flex items-baseline gap-1.5 whitespace-nowrap font-display tnum text-[24px] font-semibold leading-tight tracking-tight text-ink">
              <span>~12.00%</span>
              <span className="font-sans text-[13px] font-medium text-ink-faint">p.a.</span>
            </p>
          </div>
          <p className="mt-3 text-[12px] leading-[1.45] text-ink-muted">
            Variable sUSDfr yield target · variable, not guaranteed
          </p>
        </div>
      </div>

      {/* ── Live Vault & Sylva Escrow Telemetry ────────────────────────── */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="panel flex flex-col justify-between p-5">
          <div>
            <div className="flex h-6 items-center justify-between gap-2">
              <span className="running-head whitespace-nowrap">YN Active TVL</span>
            </div>
            <p className="mt-2.5 flex flex-wrap items-baseline gap-1.5 tnum text-[20px] xl:text-[22px] font-semibold leading-tight tracking-tight text-ink">
              {activeTvlUsdc !== undefined ? `$${fmtFixedTrunc(activeTvlUsdc, 6, 2)}` : "–"}
            </p>
          </div>
          <p className="mt-2.5 tnum text-[12px] leading-[1.45] text-ink-muted">
            Cap:{" "}
            {tvlCapUsdc !== undefined
              ? tvlClosed
                ? "$0.00 (Deposits Closed)"
                : tvlPct !== undefined
                  ? `$${fmtAmount(tvlCapUsdc, 6, 0)} (${tvlPct.toFixed(1)}% used)`
                  : `$${fmtAmount(tvlCapUsdc, 6, 0)} (–)`
              : "–"}
          </p>
        </div>

        <div className="panel flex flex-col justify-between p-5">
          <div>
            <div className="flex h-6 items-center justify-between gap-2">
              <span className="running-head whitespace-nowrap">Sylva Escrow</span>
              {subsidyBalanceUsdc === 0n ? (
                <span className="shrink-0 whitespace-nowrap rounded-pill bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-amber-800">
                  Unfunded ($0)
                </span>
              ) : subsidyFullyCovered === true ? (
                <span className="shrink-0 whitespace-nowrap rounded-pill bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-emerald-800">
                  Covered
                </span>
              ) : subsidyFullyCovered === false ? (
                <span className="shrink-0 whitespace-nowrap rounded-pill bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-amber-800">
                  Top-Up Needed
                </span>
              ) : null}
            </div>
            <p className="mt-2.5 flex items-baseline gap-1.5 whitespace-nowrap tnum text-[22px] font-semibold leading-tight tracking-tight text-ink">
              {subsidyBalanceUsdc !== undefined ? (
                <>
                  <span>{fmtAmount(subsidyBalanceUsdc, 6, 2)}</span>
                  <span className="text-[13px] font-medium text-ink-faint">USDC</span>
                </>
              ) : (
                "–"
              )}
            </p>
          </div>
          <p className="mt-2.5 tnum text-[12px] leading-[1.45] text-ink-muted">
            Reserved:{" "}
            {reservedObligationUsdc !== undefined ? `${fmtAmount(reservedObligationUsdc, 6, 2)} USDC` : "–"} · Funded:{" "}
            {totalSubsidyFundedUsdc !== undefined ? fmtAmount(totalSubsidyFundedUsdc, 6, 0) : "–"}
          </p>
        </div>

        <div className="panel flex flex-col justify-between p-5">
          <div>
            <div className="flex h-6 items-center justify-between gap-2">
              <span className="running-head whitespace-nowrap">sUSDfr Rate</span>
            </div>
            <p className="mt-2.5 flex items-baseline gap-1.5 whitespace-nowrap tnum text-[22px] font-semibold leading-tight tracking-tight text-ink">
              {susdfrRate !== undefined ? (
                <>
                  <span>{fmtAmount(susdfrRate, 18, 6)}</span>
                  <span className="text-[13px] font-medium text-ink-faint">USDfr</span>
                </>
              ) : (
                "–"
              )}
            </p>
          </div>
          <p className="mt-2.5 tnum text-[12px] leading-[1.45] text-ink-muted">{feeCaptionShort}</p>
        </div>

        <div className="panel flex flex-col justify-between p-5">
          <div>
            <div className="flex h-6 items-center justify-between gap-2">
              <span className="running-head whitespace-nowrap">90-Day Floor Clock</span>
            </div>
            <p className="mt-2.5 flex items-baseline gap-1.5 whitespace-nowrap tnum text-[22px] font-semibold leading-tight tracking-tight text-ink">
              {programState === undefined ? (
                "–"
              ) : programState === 0 ? (
                <>
                  <span>90d 0h</span>
                  <span className="text-[13px] font-medium text-ink-faint">Armed</span>
                </>
              ) : programState === 4 ? (
                "Completed"
              ) : programSecRemaining !== undefined ? (
                formatYnDuration(programSecRemaining)
              ) : vaultReads?.[6]?.status === "failure" || vaultReadsError ? (
                "Read error"
              ) : (
                "–"
              )}
            </p>
          </div>
          <p className="mt-2.5 tnum text-[12px] leading-[1.45] text-ink-muted">
            {programEndsAt !== undefined && programEndsAt > 0
              ? `Ends ${formatSafeUtcTimestamp(programEndsAt)}`
              : redeemCooldownSec !== undefined
                ? `Min exit hold: ${Math.round(redeemCooldownSec / 86_400)}d FIFO queue`
                : "Starts on first qualifying deposit ($1,000+ USDC)"}
          </p>
        </div>
      </div>

      {/* ── Live Transaction / Sandbox Status Banner ───────────────────── */}
      {displayBanner ? (
        <div
          role="status"
          aria-live="polite"
          className={`rounded-card border px-4 py-3 text-[13px] leading-relaxed ${
            displayBanner.tone === "error"
              ? "border-red-500/40 bg-red-500/10 text-red-900"
              : displayBanner.tone === "success"
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-900"
                : "border-accent/40 bg-accent/10 text-ink"
          }`}
        >
          {displayBanner.text}{" "}
          {"txUrl" in displayBanner && typeof displayBanner.txUrl === "string" ? (
            <a
              href={displayBanner.txUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="ml-1 underline"
            >
              View tx
            </a>
          ) : null}
          {writeFlow.status.phase === "pending" && writeFlow.status.delayed && !writeFlow.status.stopped ? (
            <button
              type="button"
              onClick={() => writeFlow.stopWaiting()}
              className="ml-3 rounded-pill border border-line-strong bg-white px-2.5 py-0.5 text-[11.5px] font-medium text-ink hover:border-accent"
            >
              Stop checking
            </button>
          ) : null}
          {writeFlow.status.phase === "pending" && writeFlow.status.stopped ? (
            <button
              type="button"
              onClick={() => writeFlow.unlockStopped()}
              className="ml-3 rounded-pill border border-line-strong bg-white px-2.5 py-0.5 text-[11.5px] font-medium text-ink hover:border-accent"
            >
              I checked my wallet — unlock form
            </button>
          ) : null}
        </div>
      ) : null}

      {/* ── Main Interactive Vault Surface ─────────────────────────────── */}
      <div className="panel overflow-hidden">
        <div
          role="tablist"
          aria-label="Yield Network Vault actions"
          className="flex overflow-x-auto whitespace-nowrap border-b border-line bg-surface/60"
        >
          {(
            [
              ["deposit", "1. Deposit USDC"],
              ["floor", "2. 90-Day Floor & Shortfall"],
              ["withdraw", "3. Withdraw (21-Day Min FIFO)"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              role="tab"
              aria-selected={tab === id}
              type="button"
              onClick={() => setTab(id)}
              className={`px-5 py-3.5 text-[13px] font-medium transition ${
                tab === id
                  ? "border-b-2 border-accent bg-white text-ink"
                  : "text-ink-muted hover:text-ink"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="p-6">
          {/* ── TAB 1: DEPOSIT ──────────────────────────────────────────── */}
          {tab === "deposit" ? (
            <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
              <div className="space-y-4 lg:col-span-7">
                <div>
                  <div className="flex items-baseline justify-between gap-2 text-[12.5px]">
                    <label htmlFor="yn-deposit-usdc" className="font-medium text-ink">
                      USDC Deposit Amount
                    </label>
                    <span className="tnum text-ink-muted">
                      Wallet:{" "}
                      <span className="font-medium text-ink">
                        {walletUsdcBal !== undefined ? `${fmtAmount(walletUsdcBal, 6, 2)} USDC` : "–"}
                      </span>
                    </span>
                  </div>
                  <div
                    className="op-field mt-1.5 flex items-center gap-2 px-3.5 py-2.5"
                    data-invalid={depositParse.error ? "true" : undefined}
                  >
                    <input
                      id="yn-deposit-usdc"
                      type="text"
                      inputMode="decimal"
                      placeholder={launchAt === 0 ? "100000.00" : "25000.00"}
                      value={depositInput}
                      onChange={(e) => {
                        setDepositInput(e.target.value);
                        setApprovalJustConfirmed(false);
                      }}
                      className="w-full min-w-0 bg-transparent tnum text-[16px] font-medium text-ink outline-none placeholder:text-ink-faint"
                    />
                    <button
                      type="button"
                      disabled={maxDepositableUsdc === undefined || maxDepositableUsdc === 0n}
                      onClick={() => {
                        if (maxDepositableUsdc !== undefined && maxDepositableUsdc > 0n) {
                          setDepositInput(formatUnits(maxDepositableUsdc, 6));
                          setApprovalJustConfirmed(false);
                        }
                      }}
                      className="shrink-0 rounded-pill border border-line-strong bg-surface px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.1em] text-ink-muted transition-colors hover:border-accent hover:text-accent disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      MAX
                    </button>
                    <span className="shrink-0 text-[12.5px] font-semibold text-ink-faint">USDC</span>
                  </div>
                  {depositParse.error ? (
                    <p className="mt-1.5 text-[12px] text-red-700">{depositParse.error}</p>
                  ) : null}
                </div>

                {approvalJustConfirmed && !needsApproval ? (
                  <div className="rounded-card border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-[12.5px] leading-relaxed text-emerald-900">
                    Step 1 complete: USDC approved. Click below to execute Step 2 (Deposit into YN Vault).
                  </div>
                ) : null}

                {programState !== undefined && programState >= 1 && programState <= 3 ? (
                  <div className="rounded-card border border-line bg-surface/60 px-3.5 py-2.5 text-[12.5px] leading-relaxed text-ink-muted">
                    The global 90-day clock is already running (
                    {programSecRemaining !== undefined
                      ? `${formatYnDuration(programSecRemaining)} remaining`
                      : vaultReads?.[6]?.status === "failure" || vaultReadsError
                        ? "remaining time unavailable (read error)"
                        : "checking remaining time…"}
                    ). New deposits receive the active yield-floor tier (with 100% upside pass-through) for the remainder of the global 90-day window.
                  </div>
                ) : null}

                <div className="space-y-2.5 rounded-card border border-line bg-surface/50 p-4 text-[13px]">
                  <div className="flex items-baseline justify-between gap-4">
                    <span className="text-ink-muted">Minimum deposit</span>
                    <span className="tnum text-right font-medium text-ink">
                      {minDepositUsdc === undefined
                        ? "–"
                        : depositsClosedByImpairment
                          ? "Deposits Closed (Impairment)"
                          : `${fmtAmount(minDepositUsdc, 6, 2)} USDC`}
                    </span>
                  </div>
                  <div className="flex items-baseline justify-between gap-4">
                    <span className="text-ink-muted">Quoted canonical sUSDfr shares</span>
                    <span className="tnum text-right font-medium text-ink">
                      {previewDepositShares !== undefined
                        ? `${fmtAmount(previewDepositShares, SHARE_DECIMALS, 4)} sUSDfr`
                        : "–"}
                    </span>
                  </div>
                  <div className="flex items-baseline justify-between gap-4">
                    <span className="text-ink-muted">TVL cap headroom</span>
                    <span className="tnum text-right font-medium text-ink">
                      {tvlHeadroomUsdc !== undefined ? `${fmtAmount(tvlHeadroomUsdc, 6, 2)} USDC` : "–"}
                    </span>
                  </div>
                  <div className="flex items-baseline justify-between gap-4">
                    <span className="text-ink-muted">Access gate</span>
                    <span className="text-right font-medium text-ink">
                      {allowlistEnabled === undefined
                        ? "–"
                        : allowlistEnabled
                          ? !isConnected
                            ? "Allowlist active (connect wallet)"
                            : isUserAllowlisted === true
                              ? "Allowlisted"
                              : isUserAllowlisted === false
                                ? "Not Allowlisted"
                                : userReads?.[2]?.status === "failure" || userReadsError
                                  ? "Read error"
                                  : "Checking…"
                          : "Open (non-sanctioned)"}
                    </span>
                  </div>
                  <div className="flex items-baseline justify-between gap-4">
                    <span className="text-ink-muted">Slippage &amp; deadline guard</span>
                    <span className="tnum text-right font-medium text-ink">0.50% max slippage · 20m expiry</span>
                  </div>
                </div>

                {depositBlockReason && isConnected ? (
                  <p className="text-[12.5px] leading-relaxed text-ink-muted">{depositBlockReason}</p>
                ) : null}

                <button
                  type="button"
                  disabled={
                    isConnected && !rightNetwork
                      ? busy || switchingNetwork
                      : busy || depositBlockReason !== null
                  }
                  onClick={() => {
                    if (isConnected && !rightNetwork) {
                      void handleSwitchToEthereum();
                      return;
                    }
                    void handleApproveOrDeposit();
                  }}
                  className="op-action w-full px-5 py-3 text-[13.5px]"
                >
                  {busy
                    ? "Processing transaction…"
                    : !isConnected
                      ? "Connect Wallet to Deposit"
                      : !rightNetwork
                        ? switchingNetwork
                          ? "Switching…"
                          : `Switch to ${NETWORK_NAME}`
                        : !depositAllowanceReady
                          ? "Loading USDC Allowance…"
                          : needsApproval
                            ? "1 / 2 · Approve Exact USDC"
                            : "Deposit USDC into YN Vault"}
                </button>
                {isConnected && !rightNetwork && switchNetworkError ? (
                  <p role="alert" className="text-[12px] leading-snug text-danger">
                    {switchNetworkError}
                  </p>
                ) : null}
              </div>

              <div className="space-y-4 lg:col-span-5">
                <div className="space-y-3 rounded-card border border-line bg-surface/40 p-5">
                  <h2 className="font-display text-[15px] font-semibold tracking-tight text-ink">
                    Your Active YN Position
                  </h2>
                  <div className="space-y-2.5 text-[13px]">
                    <div className="flex items-baseline justify-between gap-4">
                      <span className="text-ink-muted">Active sUSDfr balance</span>
                      <span className="tnum text-right font-medium text-ink">
                        {netWithdrawableShares !== undefined
                          ? `${fmtAmount(netWithdrawableShares, SHARE_DECIMALS, 4)} sUSDfr`
                          : "–"}
                      </span>
                    </div>
                    <div className="flex items-baseline justify-between gap-4">
                      <span className="text-ink-muted">
                        {principalBasisDisplay?.label ?? "Surviving principal basis (last checkpointed)"}
                      </span>
                      <span className="tnum text-right font-medium text-ink">
                        {principalBasisDisplay !== null
                          ? `$${fmtFixedTrunc(principalBasisDisplay.primaryAmount18, 18, 2)}`
                          : "–"}
                      </span>
                    </div>
                    {principalBasisDisplay?.secondaryAmount18 !== undefined && principalBasisDisplay.secondaryLabel ? (
                      <div className="flex items-baseline justify-between gap-4 text-[12px]">
                        <span className="text-ink-faint">{principalBasisDisplay.secondaryLabel}</span>
                        <span className="tnum text-right text-ink-muted">
                          ${fmtFixedTrunc(principalBasisDisplay.secondaryAmount18, 18, 2)}
                        </span>
                      </div>
                    ) : null}
                    <div className="flex items-baseline justify-between gap-4">
                      <span className="text-ink-muted">Current NAV value</span>
                      <span className="tnum text-right font-medium text-ink">
                        {protocolReads?.[10]?.status === "failure"
                          ? "Read error"
                          : userNetActiveUsdfr !== undefined
                            ? `$${fmtFixedTrunc(userNetActiveUsdfr, 18, 2)}`
                            : "–"}
                      </span>
                    </div>
                    <div className="flex items-baseline justify-between gap-4">
                      <span className="text-ink-muted">Accrued shortfall (Sylva)</span>
                      <span className="tnum text-right font-medium text-accent">
                        {totalAccruedUsdc !== undefined ? `${fmtAmount(totalAccruedUsdc, 6, 2)} USDC` : "–"}
                      </span>
                    </div>
                    <div className="flex items-baseline justify-between gap-4">
                      <span className="text-ink-muted">Above-floor yield kept</span>
                      <span
                        className={`tnum text-right font-medium ${hasAboveFloorDisplay ? "text-emerald-700" : "text-ink"}`}
                      >
                        {aboveFloorDisplay !== null
                          ? `${hasAboveFloorDisplay ? "+" : ""}$${aboveFloorDisplay}`
                          : "–"}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="space-y-2 rounded-card border border-line p-5 text-[12.5px] leading-[1.55] text-ink-muted">
                  <h3 className="font-display text-[13.5px] font-semibold tracking-tight text-ink">
                    Key Wrapper Mechanics &amp; Risks
                  </h3>
                  <ol className="list-decimal space-y-1.5 pl-4">
                    <li>USDC mints canonical USDfr 1:1 and stakes into canonical sUSDfr (ADR-0002 variable yield).</li>
                    <li>
                      During Days 1–90, a cumulative one-way yield floor applies (14% / 13% / 12% p.a.): net shortfalls
                      below the floor are covered by Sylva&apos;s non-recourse USDC escrow (capped at balance), while
                      100% of sUSDfr yield above the floor passes through to depositors.
                    </li>
                    <li>
                      From Day 91 onward, positions continue passing through 100% of normal variable sUSDfr yield (~12%
                      net variable target; uncapped, unfloored, and not guaranteed).
                    </li>
                    <li>
                      Wrapped YN positions are non-transferable;{" "}
                      {ynPointsEnabled ? (
                        <>
                          active sUSDfr shares accrue Forest Road participation points off-chain via vault events (shown
                          on the{" "}
                          <Link href="/points" prefetch={false} className="underline underline-offset-2 hover:text-ink">
                            Points page
                          </Link>
                          ) rather than directly on the on-chain PointsModule
                        </>
                      ) : (
                        <>
                          off-chain per-depositor participation points attribution on the{" "}
                          <Link href="/points" prefetch={false} className="underline underline-offset-2 hover:text-ink">
                            Points page
                          </Link>{" "}
                          activates retroactively from deposit once protocol-exemption governance completes (pooled
                          vault custody is excluded from individual rankings until then)
                        </>
                      )}
                      , and credit losses remain subject to the 3-layer cascade (Curator → sGROVE → sUSDfr).
                    </li>
                    <li>Withdrawals enter canonical RedemptionQueue (irrevocable, 21-day min FIFO cooldown).</li>
                  </ol>
                </div>
              </div>
            </div>
          ) : null}

          {/* ── TAB 2: 90-DAY FLOOR & SHORTFALL ─────────────────────────── */}
          {tab === "floor" ? (
            <div className="space-y-6">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <div className="flex flex-col justify-between rounded-card border border-line bg-surface/40 p-4">
                  <div>
                    <p className="running-head whitespace-nowrap">Net Shortfall</p>
                    <p className="mt-2 whitespace-nowrap tnum text-[20px] font-semibold leading-tight text-ink">
                      {totalAccruedUsdc !== undefined ? `${fmtAmount(totalAccruedUsdc, 6, 2)} USDC` : "–"}
                    </p>
                  </div>
                  <p className="mt-1.5 text-[11.5px] text-ink-faint">If sUSDfr &lt; yield floor</p>
                </div>
                <div className="flex flex-col justify-between rounded-card border border-line bg-surface/40 p-4">
                  <div>
                    <p className="running-head whitespace-nowrap">Claimable Now</p>
                    <p className="mt-2 whitespace-nowrap tnum text-[20px] font-semibold leading-tight text-emerald-700">
                      {claimableNowUsdc !== undefined ? `${fmtAmount(claimableNowUsdc, 6, 2)} USDC` : "–"}
                    </p>
                  </div>
                  <p className="mt-1.5 text-[11.5px] text-ink-faint">
                    {claimUnlocked === false
                      ? "Unlocks at Day 90 or full exit"
                      : claimUnlocked === true
                        ? claimedUsdc !== undefined && claimedUsdc > 0n
                          ? `Claimed: ${fmtAmount(claimedUsdc, 6, 2)} USDC`
                          : "Unlocked"
                        : !isConnected
                          ? "Connect wallet to view"
                          : shortfallReadFailed
                            ? "Read error"
                            : "Loading…"}
                  </p>
                </div>
                <div className="flex flex-col justify-between rounded-card border border-line bg-surface/40 p-4">
                  <div>
                    <p className="running-head whitespace-nowrap">Above-Floor Yield Kept</p>
                    <p
                      className={`mt-2 whitespace-nowrap tnum text-[20px] font-semibold leading-tight ${
                        hasAboveFloorDisplay ? "text-emerald-700" : "text-ink"
                      }`}
                    >
                      {aboveFloorDisplay !== null
                        ? `${hasAboveFloorDisplay ? "+" : ""}$${aboveFloorDisplay}`
                        : "–"}
                    </p>
                  </div>
                  <p className="mt-1.5 text-[11.5px] text-ink-faint">100% upside kept by depositor</p>
                </div>
                <div className="flex flex-col justify-between rounded-card border border-line bg-surface/40 p-4">
                  <div>
                    <p className="running-head whitespace-nowrap">Pending Top-Up</p>
                    <p className="mt-2 whitespace-nowrap tnum text-[20px] font-semibold leading-tight text-amber-700">
                      {pendingTopUpUsdc !== undefined ? `${fmtAmount(pendingTopUpUsdc, 6, 2)} USDC` : "–"}
                    </p>
                  </div>
                  <p className="mt-1.5 text-[11.5px] text-ink-faint">Awaiting Sylva replenishment</p>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4 rounded-card border border-line bg-surface/50 p-4">
                <p className="max-w-2xl text-[13px] leading-relaxed text-ink-muted">
                  Cumulative one-way floor settlement nets above-floor and below-floor sub-periods across your active
                  90-day holding window. Net shortfalls below the floor pay from Sylva&apos;s non-recourse USDC escrow
                  (unlocking at Day 90 or full exit), while 100% of sUSDfr yield above the floor remains in your sUSDfr
                  shares with zero surplus skimming. Day 91+ continues passing through full variable sUSDfr yield.
                </p>
                <button
                  type="button"
                  disabled={
                    busy ||
                    !isConnected ||
                    !rightNetwork ||
                    claimsBlocked ||
                    shortfallReadFailed ||
                    claimUnlocked !== true ||
                    claimableNowUsdc === undefined ||
                    claimableNowUsdc === 0n
                  }
                  onClick={() => void handleClaimShortfall()}
                  className="op-action shrink-0 px-5 py-2.5 text-[13px]"
                >
                  {busy ? "Claiming…" : "Claim Sylva Shortfall USDC"}
                </button>
              </div>

              {/* Interactive 90-Day Floor & Upside Estimator */}
              <div className="space-y-4 rounded-card border border-line p-5">
                <div className="flex flex-wrap items-end justify-between gap-4">
                  <div className="space-y-1">
                    <h2 className="font-display text-[16px] font-semibold tracking-tight text-ink">
                      90-Day Floor &amp; Upside Estimator (
                      {hasLiveEstimatorClock
                        ? `${estimate.coveredDays.toFixed(1)} Remaining Program Days`
                        : "Illustrative 90-day full-term preview (live clock unavailable)"}
                      )
                    </h2>
                    <p className="text-[12.5px] text-ink-muted">
                      Illustrative simple-APR model matching on-chain cumulative one-way floor settlement (shortfall
                      paid by Sylva; 100% of above-floor upside kept by depositor).
                    </p>
                    {!estDepositValid || !estAprValid ? (
                      <p className="text-[12px] text-amber-700">
                        Enter a positive USDC deposit and non-negative assumed net APR (%) to compute an estimate.
                      </p>
                    ) : null}
                    {estimate.principalClamped ? (
                      <p className="text-[12px] text-amber-700">
                        Deposit input exceeds the $1,000,000,000,000 ($1T) estimator display cap and has been capped.
                      </p>
                    ) : null}
                    {estimate.aprClamped ? (
                      <p className="text-[12px] text-amber-700">
                        Assumed sUSDfr net APR exceeds the 100.00% estimator ceiling and has been capped.
                      </p>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-3">
                    <label className="text-[12px] font-medium text-ink-muted">
                      Deposit (USDC)
                      <input
                        type="number"
                        min="100"
                        max="1000000000000"
                        step="10000"
                        value={estDepositInput}
                        onChange={(e) => setEstDepositInput(e.target.value)}
                        className="op-field mt-1 block w-36 px-3 py-1.5 tnum text-[13.5px] font-medium text-ink outline-none"
                      />
                    </label>
                    <label className="text-[12px] font-medium text-ink-muted">
                      Assumed sUSDfr Net APR (%)
                      <input
                        type="number"
                        min="0"
                        max="100"
                        step="0.5"
                        value={estAprInput}
                        onChange={(e) => setEstAprInput(e.target.value)}
                        className="op-field mt-1 block w-36 px-3 py-1.5 tnum text-[13.5px] font-medium text-ink outline-none"
                      />
                    </label>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-[13px]">
                    <thead className="border-b border-line">
                      <tr>
                        <th className="running-head whitespace-nowrap py-2.5 pr-4 text-left">Window</th>
                        <th className="running-head whitespace-nowrap py-2.5 px-4 text-right">Days</th>
                        <th className="running-head whitespace-nowrap py-2.5 px-4 text-right">Floor APR</th>
                        <th className="running-head whitespace-nowrap py-2.5 px-4 text-right">Floor Target</th>
                        <th className="running-head whitespace-nowrap py-2.5 px-4 text-right">Base sUSDfr</th>
                        <th className="running-head whitespace-nowrap py-2.5 pl-4 text-right">
                          vs. Floor (Nets Cumulatively)
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line tnum">
                      {estimate.tiers.map((t) => {
                        const showTierDeficit = Math.round(t.sylvaShortfallUsd * 100) > 0;
                        const showTierUpside = Math.round(t.aboveFloorUpsideUsd * 100) > 0;
                        return (
                          <tr key={t.tier}>
                            <td className="whitespace-nowrap py-2.5 pr-4 font-medium text-ink">{t.label}</td>
                            <td className="whitespace-nowrap py-2.5 px-4 text-right text-ink-muted">
                              {t.days.toFixed(1)}d
                            </td>
                            <td className="whitespace-nowrap py-2.5 px-4 text-right text-ink">
                              {(t.floorBps / 100).toFixed(2)}% p.a.
                            </td>
                            <td className="whitespace-nowrap py-2.5 px-4 text-right text-ink">
                              {fmtUsd(t.requiredFloorUsd)}
                            </td>
                            <td className="whitespace-nowrap py-2.5 px-4 text-right text-ink-muted">
                              {fmtUsd(t.baseYieldUsd)}
                            </td>
                            <td
                              className={`whitespace-nowrap py-2.5 pl-4 text-right font-medium ${
                                showTierDeficit
                                  ? "text-accent"
                                  : showTierUpside
                                    ? "text-emerald-700"
                                    : "text-ink-muted"
                              }`}
                            >
                              {showTierDeficit
                                ? `-${fmtUsd(t.sylvaShortfallUsd)} vs floor`
                                : showTierUpside
                                  ? `+${fmtUsd(t.aboveFloorUpsideUsd)} vs floor`
                                  : "$0.00"}
                            </td>
                          </tr>
                        );
                      })}
                      {(() => {
                        const showTotalShortfall = Math.round(estimate.totalSylvaShortfallUsd * 100) > 0;
                        const showTotalUpside = Math.round(estimate.totalAboveFloorUpsideUsd * 100) > 0;
                        return (
                          <tr className="bg-surface/60 font-semibold">
                            <td className="whitespace-nowrap py-3 pr-4 text-ink">
                              Cumulative Total · {fmtUsd(estimate.totalCombinedYieldUsd)} (
                              {estimate.blendedAprPct.toFixed(2)}% APR)
                            </td>
                            <td className="whitespace-nowrap py-3 px-4 text-right text-ink">
                              {estimate.coveredDays.toFixed(1)}d
                            </td>
                            <td className="whitespace-nowrap py-3 px-4 text-right text-ink-faint">–</td>
                            <td className="whitespace-nowrap py-3 px-4 text-right text-ink">
                              {fmtUsd(estimate.totalRequiredFloorUsd)}
                            </td>
                            <td className="whitespace-nowrap py-3 px-4 text-right text-ink-muted">
                              {fmtUsd(estimate.totalBaseYieldUsd)}
                            </td>
                            <td
                              className={`whitespace-nowrap py-3 pl-4 text-right ${
                                showTotalShortfall
                                  ? "text-accent"
                                  : showTotalUpside
                                    ? "text-emerald-700"
                                    : "text-ink"
                              }`}
                            >
                              {showTotalShortfall
                                ? `+${fmtUsd(estimate.totalSylvaShortfallUsd)} Sylva`
                                : showTotalUpside
                                  ? `+${fmtUsd(estimate.totalAboveFloorUpsideUsd)} Upside Kept`
                                  : "$0.00"}
                            </td>
                          </tr>
                        );
                      })()}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : null}

          {/* ── TAB 3: WITHDRAW (NORMAL 21-DAY MIN FIFO QUEUE) ──────────── */}
          {tab === "withdraw" ? (
            <div className="space-y-6">
              {pendingSeniorImpairment !== undefined && pendingSeniorImpairment > 0n ? (
                <div className="rounded-card border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-[13px] leading-relaxed text-amber-900">
                  Active declared senior impairment mark ({fmtAmount(pendingSeniorImpairment, 18, 2)} USDfr):
                  queued exits settle at conservative redemption NAV (ADR-0022).
                </div>
              ) : null}

              <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
                <div className="space-y-4 lg:col-span-6">
                  <div>
                    <div className="flex items-baseline justify-between gap-2 text-[12.5px]">
                      <label htmlFor="yn-withdraw-shares" className="font-medium text-ink">
                        sUSDfr Shares to Queue for Withdrawal
                      </label>
                      <span className="tnum text-ink-muted">
                        Withdrawable:{" "}
                        <span className="font-medium text-ink">
                          {netWithdrawableShares !== undefined
                            ? `${fmtAmount(netWithdrawableShares, SHARE_DECIMALS, 4)} sUSDfr`
                            : "–"}
                        </span>
                      </span>
                    </div>
                    <div
                      className="op-field mt-1.5 flex items-center gap-2 px-3.5 py-2.5"
                      data-invalid={withdrawParse.error ? "true" : undefined}
                    >
                      <input
                        id="yn-withdraw-shares"
                        type="text"
                        inputMode="decimal"
                        placeholder="0.0000"
                        value={
                          effectiveMaxWithdraw && netWithdrawableShares !== undefined
                            ? formatUnits(netWithdrawableShares, SHARE_DECIMALS)
                            : withdrawInput
                        }
                        onChange={(e) => {
                          setWithdrawInput(e.target.value);
                          setIsMaxWithdraw(false);
                          setMaxWithdrawGrossAnchor(null);
                        }}
                        className="w-full min-w-0 bg-transparent tnum text-[16px] font-medium text-ink outline-none placeholder:text-ink-faint"
                      />
                      <button
                        type="button"
                        disabled={
                          netWithdrawableShares === undefined ||
                          netWithdrawableShares === 0n ||
                          userActiveShares === undefined
                        }
                        onClick={() => {
                          if (
                            netWithdrawableShares !== undefined &&
                            netWithdrawableShares > 0n &&
                            userActiveShares !== undefined
                          ) {
                            setWithdrawInput(formatUnits(netWithdrawableShares, SHARE_DECIMALS));
                            setIsMaxWithdraw(true);
                            setMaxWithdrawGrossAnchor(userActiveShares);
                          }
                        }}
                        className="shrink-0 rounded-pill border border-line-strong bg-surface px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.1em] text-ink-muted transition-colors hover:border-accent hover:text-accent disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {effectiveMaxWithdraw ? "MAX (100%)" : "MAX"}
                      </button>
                      <span className="shrink-0 text-[12.5px] font-semibold text-ink-faint">sUSDfr</span>
                    </div>
                    {effectiveMaxWithdraw ? (
                      <p className="mt-1.5 text-[12px] text-ink-muted">
                        Full-position atomic exit armed (<span className="font-medium text-ink">100% of active sUSDfr</span>). Editing the amount or adding a new deposit switches back to exact partial shares.
                      </p>
                    ) : null}
                    {withdrawParse.error && !effectiveMaxWithdraw ? (
                      <p className="mt-1.5 text-[12px] text-red-700">{withdrawParse.error}</p>
                    ) : null}
                  </div>

                  <label className="flex cursor-pointer items-start gap-2.5 rounded-card border border-line bg-surface/40 p-3.5 text-[12.5px] leading-[1.55] text-ink-muted">
                    <input
                      type="checkbox"
                      checked={withdrawAck}
                      onChange={(e) => setWithdrawAck(e.target.checked)}
                      className="mt-1 shrink-0"
                    />
                    <span>
                      I understand that queue requests are <strong className="font-medium text-ink">irrevocable</strong>,
                      90-day floor accrual stops immediately on queued shares, and settlement takes a minimum of{" "}
                      <span className="tnum font-medium text-ink">
                        {redeemCooldownSec !== undefined ? `${Math.round(redeemCooldownSec / 86_400)} days` : "21 days"}
                      </span>{" "}
                      subject to FIFO depth, epoch idle-liquidity caps, and conservative exit NAV.
                    </span>
                  </label>

                  {withdrawBlockReason && isConnected ? (
                    <p className="text-[12.5px] leading-relaxed text-ink-muted">{withdrawBlockReason}</p>
                  ) : null}

                  <button
                    type="button"
                    disabled={
                      isConnected && !rightNetwork
                        ? busy || switchingNetwork
                        : busy || withdrawBlockReason !== null
                    }
                    onClick={() => {
                      if (isConnected && !rightNetwork) {
                        void handleSwitchToEthereum();
                        return;
                      }
                      void handleRequestWithdraw();
                    }}
                    className="op-action w-full px-5 py-3 text-[13.5px]"
                  >
                    {busy
                      ? "Submitting…"
                      : isConnected && !rightNetwork
                        ? switchingNetwork
                          ? "Switching…"
                          : `Switch to ${NETWORK_NAME}`
                        : effectiveMaxWithdraw
                          ? "Queue Full Withdrawal (100%)"
                          : "Queue Withdrawal into RedemptionQueue"}
                  </button>
                  {isConnected && !rightNetwork && switchNetworkError ? (
                    <p role="alert" className="text-[12px] leading-snug text-danger">
                      {switchNetworkError}
                    </p>
                  ) : null}

                  {isDustPosition ? (
                    <div className="space-y-2.5 rounded-card border border-amber-500/40 bg-amber-500/10 p-4 text-[12.5px] leading-relaxed text-amber-900">
                      <p>
                        Your remaining active position is below the RedemptionQueue minimum (
                        {minRedemptionValue !== undefined ? `$${fmtAmount(minRedemptionValue, 18, 2)} USDfr` : "–"}).
                        You can withdraw the remaining dust directly as canonical sUSDfr shares and immediately unlock
                        any accrued Sylva shortfall.
                      </p>
                      <button
                        type="button"
                        disabled={!canWithdrawDust}
                        onClick={() => void handleWithdrawDust()}
                        className="rounded-pill bg-ink px-4 py-1.5 text-[12px] font-medium text-white transition hover:bg-ink/90 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {busy ? "Withdrawing…" : "Withdraw Dust as sUSDfr"}
                      </button>
                    </div>
                  ) : null}
                </div>

                <div className="space-y-2.5 rounded-card border border-line bg-surface/40 p-5 text-[13px] leading-[1.55] text-ink-muted lg:col-span-6">
                  <h3 className="font-display text-[14.5px] font-semibold tracking-tight text-ink">
                    Canonical Withdrawal Rules
                  </h3>
                  <ul className="list-disc space-y-2 pl-4">
                    <li>
                      Minimum holding period:{" "}
                      <span className="tnum font-medium text-ink">
                        {redeemCooldownSec !== undefined ? `${Math.round(redeemCooldownSec / 86_400)} days` : "–"}
                      </span>{" "}
                      (minimum hold only; FIFO order and epoch idle-USDC liquidity budgets determine actual settlement).
                    </li>
                    <li>
                      Queue entry minimum:{" "}
                      <span className="tnum font-medium text-ink">
                        {minRedemptionValue !== undefined ? `$${fmtAmount(minRedemptionValue, 18, 2)} USDfr` : "–"}
                      </span>
                      . Positions below the queue minimum exit directly via{" "}
                      <strong className="font-medium text-ink">Withdraw Dust as sUSDfr</strong>.
                    </li>
                    <li>
                      Early withdrawal during Days 1–90 stops 90-day floor accrual immediately on queued shares, delivers
                      100% of your active sUSDfr shares (including any above-floor yield earned) into the
                      RedemptionQueue with zero surplus skimming, and unlocks any accrued Sylva shortfall upon full
                      exit. Partial exits retire the exited tranche&apos;s pro-rata above-floor overhang and keep prior
                      cumulative shortfall in your single account-level ledger until Day 90 or full exit.
                    </li>
                    <li>
                      Once settled by the queue keeper, claim as <strong className="font-medium text-ink">USDC</strong>{" "}
                      (deadline-bound via MintRedeemController with automatic USDfr dust return) or use the{" "}
                      <strong className="font-medium text-ink">Claim USDfr</strong> escape hatch anytime.
                    </li>
                  </ul>
                </div>
              </div>

              {/* Queued Withdrawal Requests Table (Paginated — CRV-YN-FE-05 & CRV-YN-FE-07) */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="font-display text-[15px] font-semibold tracking-tight text-ink">
                    Your Queued Withdrawal Requests ({totalRequestCount ?? parsedRequests.length})
                  </h2>
                  {!withdrawHistoryFailed && totalRequestPages > 1 ? (
                    <div className="flex items-center gap-2 text-[12px] text-ink-muted">
                      <button
                        type="button"
                        disabled={safeRequestPage === 0}
                        onClick={() => setRequestPage((p) => Math.max(0, p - 1))}
                        className="rounded-pill border border-line-strong bg-white px-3 py-1 text-[11.5px] font-medium text-ink disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        Previous
                      </button>
                      <span className="tnum">
                        Page {safeRequestPage + 1} of {totalRequestPages}
                      </span>
                      <button
                        type="button"
                        disabled={safeRequestPage >= totalRequestPages - 1}
                        onClick={() => setRequestPage((p) => Math.min(totalRequestPages - 1, p + 1))}
                        className="rounded-pill border border-line-strong bg-white px-3 py-1 text-[11.5px] font-medium text-ink disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        Next
                      </button>
                    </div>
                  ) : null}
                </div>
                {withdrawHistoryFailed ? (
                  <div
                    role="alert"
                    className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-red-500/40 bg-red-500/10 p-4 text-[13px] text-red-900"
                  >
                    <span>
                      Unable to load your withdrawal history from RPC. Refresh to view queued or claimable requests.
                    </span>
                    <button
                      type="button"
                      onClick={() => void refreshAll()}
                      className="rounded-pill border border-red-500/40 bg-white px-3 py-1 text-[12px] font-medium text-red-900 hover:bg-red-50"
                    >
                      Retry
                    </button>
                  </div>
                ) : withdrawHistoryLoading ? (
                  <p className="rounded-card border border-line bg-surface/30 p-4 text-[13px] text-ink-muted">
                    Loading withdrawal history…
                  </p>
                ) : parsedRequests.length === 0 ? (
                  <p className="rounded-card border border-line bg-surface/30 p-4 text-[13px] text-ink-muted">
                    No withdrawal requests queued for this wallet yet.
                  </p>
                ) : (
                  <div className="overflow-x-auto rounded-card border border-line">
                    <table className="w-full text-left text-[13px]">
                      <thead className="border-b border-line bg-surface/60">
                        <tr>
                          <th className="running-head whitespace-nowrap px-3.5 py-2.5 text-left">Queue #</th>
                          <th className="running-head whitespace-nowrap px-3.5 py-2.5 text-left">Status</th>
                          <th className="running-head whitespace-nowrap px-3.5 py-2.5 text-right">Unfilled / Orig</th>
                          <th className="running-head whitespace-nowrap px-3.5 py-2.5 text-left">Eligible At</th>
                          <th className="running-head whitespace-nowrap px-3.5 py-2.5 text-right">Claimable (Quote)</th>
                          <th className="running-head whitespace-nowrap px-3.5 py-2.5 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line tnum">
                        {parsedRequests.map((r) => {
                          const canClaimUsdc =
                            !busy &&
                            isConnected &&
                            rightNetwork &&
                            !claimsBlocked &&
                            !previewRedeemReadsError &&
                            !r.reqReadFailed &&
                            !r.reqLoading &&
                            r.claimableUsdfr >= ONE_USDC_WAD &&
                            r.previewUsdcOut !== undefined &&
                            r.previewUsdcOut > 0n;
                          const canClaimUsdfr =
                            !busy &&
                            isConnected &&
                            rightNetwork &&
                            !claimsBlocked &&
                            !r.reqReadFailed &&
                            !r.reqLoading &&
                            r.claimableUsdfr > 0n;
                          return (
                            <tr key={r.id.toString()}>
                              <td className="whitespace-nowrap px-3.5 py-2.5 font-medium text-ink">#{r.id.toString()}</td>
                              <td className="whitespace-nowrap px-3.5 py-2.5">
                                <span
                                  className={`inline-flex rounded-pill px-2.5 py-0.5 text-[11px] font-medium ${
                                    r.statusLabel === "Ready to Claim"
                                      ? "bg-emerald-500/15 text-emerald-800"
                                      : r.statusLabel === "Read Error"
                                        ? "bg-red-500/15 text-red-800"
                                        : r.statusLabel === "Completed" ||
                                            r.statusLabel === "Loading…" ||
                                            r.statusLabel === "Checking…"
                                          ? "bg-surface text-ink-faint"
                                          : "bg-amber-500/10 text-amber-800"
                                  }`}
                                >
                                  {r.statusLabel}
                                </span>
                              </td>
                              <td className="whitespace-nowrap px-3.5 py-2.5 text-right text-ink">
                                {r.reqReadFailed || r.reqLoading
                                  ? "–"
                                  : `${fmtAmount(r.sharesRemaining, SHARE_DECIMALS, 4)} / ${
                                      r.recReadFailed || r.originalShares === undefined
                                        ? "Read error"
                                        : fmtAmount(r.originalShares, SHARE_DECIMALS, 4)
                                    }`}
                              </td>
                              <td className="whitespace-nowrap px-3.5 py-2.5 text-ink-muted">
                                {r.reqReadFailed || r.reqLoading
                                  ? "–"
                                  : r.eligReadFailed || r.eligibleAt === undefined
                                    ? "Read error"
                                    : formatSafeUtcTimestamp(r.eligibleAt)}
                              </td>
                              <td className="px-3.5 py-2.5 text-right text-ink">
                                {r.reqReadFailed || r.reqLoading ? (
                                  <div className="text-ink-muted">–</div>
                                ) : (
                                  <>
                                    <div className="whitespace-nowrap font-medium">
                                      {fmtAmount(r.claimableUsdfr, 18, 2)} USDfr
                                    </div>
                                    {r.isDirectUsdcUnavailable ? (
                                      <div className="text-[11.5px] text-amber-700">
                                        Direct USDC redemption currently unavailable — use Claim USDfr
                                      </div>
                                    ) : r.previewUsdcOut !== undefined && r.claimableUsdfr >= ONE_USDC_WAD ? (
                                      <>
                                        <div
                                          className={`whitespace-nowrap text-[11.5px] ${r.isImpairedQuote ? "text-amber-700" : "text-ink-muted"}`}
                                          title={
                                            r.isImpairedQuote
                                              ? "Sub-par (<99.5% of par): direct USDC redemption quotes more than 0.50% below 1:1 par."
                                              : undefined
                                          }
                                        >
                                          ≈ {fmtAmount(r.previewUsdcOut, 6, 2)} USDC
                                          {r.isImpairedQuote ? " · Sub-par (<99.5% of par)" : ""}
                                        </div>
                                        <div className="whitespace-nowrap text-[11px] text-ink-faint">
                                          Min received (0.50% slippage):{" "}
                                          {fmtAmount(computeYnMinUsdcOut(r.previewUsdcOut), 6, 2)} USDC
                                        </div>
                                      </>
                                    ) : r.claimableUsdfr > 0n && r.claimableUsdfr < ONE_USDC_WAD ? (
                                      <div className="text-[11.5px] text-amber-700">
                                        Dust (&lt; $0.000001) — Claim USDfr
                                      </div>
                                    ) : null}
                                  </>
                                )}
                              </td>
                              <td className="whitespace-nowrap px-3.5 py-2.5 text-right">
                                <div className="inline-flex gap-2">
                                  <button
                                    type="button"
                                    disabled={!canClaimUsdc}
                                    title={
                                      r.isDirectUsdcUnavailable
                                        ? "Direct USDC redemption is currently unavailable; use Claim USDfr instead."
                                        : undefined
                                    }
                                    onClick={() => void handleClaimWithdrawal(r.id, r.previewUsdcOut, false)}
                                    className="rounded-pill bg-ink px-3 py-1 text-[11.5px] font-medium text-white transition hover:bg-ink/90 disabled:cursor-not-allowed disabled:opacity-40"
                                  >
                                    Claim USDC
                                  </button>
                                  <button
                                    type="button"
                                    disabled={!canClaimUsdfr}
                                    onClick={() => void handleClaimWithdrawal(r.id, r.previewUsdcOut, true)}
                                    className="rounded-pill border border-line-strong bg-white px-3 py-1 text-[11.5px] font-medium text-ink transition hover:border-accent disabled:cursor-not-allowed disabled:opacity-40"
                                  >
                                    Claim USDfr
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* ── Local Fork Demo Controls (Compiled ONLY when Chain == 31337) ─ */}
      {IS_LOCAL_FORK ? (
        <div className="panel space-y-3 border-dashed border-accent/60 bg-surface/60 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-display text-[15px] font-semibold tracking-tight text-ink">
              Local Mainnet-Fork Sandbox Controls (Chain 31337 Only)
            </h2>
            <span className="whitespace-nowrap rounded-pill border border-accent/30 bg-accent/10 px-2.5 py-0.5 text-[11px] font-medium text-accent">
              Not compiled on mainnet builds
            </span>
          </div>
          <p className="text-[12.5px] leading-relaxed text-ink-muted">
            Fast-forward the local Anvil fork clock (current block time:{" "}
            <span className="tnum font-medium text-ink">{formatSafeUtcTimestamp(chainNowSec)}</span>) to verify Days
            1–30 (14%), Days 31–60 (13%), Days 61–90 (12%), and Day 91+ variable yield transitions. Live Sylva escrow:{" "}
            <span className="tnum font-medium text-ink">
              {subsidyBalanceUsdc !== undefined ? `${fmtAmount(subsidyBalanceUsdc, 6, 2)} USDC` : "–"}
            </span>
            .
          </p>
          <div className="flex flex-wrap gap-2">
            {[15, 30, 60, 91].map((d) => (
              <button
                key={d}
                type="button"
                disabled={busy}
                onClick={() => void handleLocalTimeTravel(d)}
                className="rounded-pill border border-line-strong bg-white px-3.5 py-1.5 tnum text-[12.5px] font-medium text-ink transition hover:border-accent hover:text-accent disabled:cursor-not-allowed disabled:opacity-40"
              >
                Warp +{d} days
              </button>
            ))}
            <button
              type="button"
              disabled={busy}
              onClick={() => void refreshAll()}
              className="rounded-pill border border-line-strong bg-white px-3.5 py-1.5 text-[12.5px] font-medium text-ink-muted transition hover:border-accent hover:text-ink"
            >
              Refresh on-chain reads
            </button>
          </div>
        </div>
      ) : null}

      {/* ── Institutional & Regulatory Disclosures (CLAUDE.md #6 & #7) ─── */}
      <div className="panel space-y-2.5 p-5 text-[12.5px] leading-[1.6] text-ink-muted">
        <p className="running-head">Important Disclosures</p>
        <p>
          Core sUSDfr remains a strictly variable-yield pass-through vault (ADR-0002) net of protocol management and
          performance fees ({feeSummaryText}) with no fixed-rate obligation on Forest Road Vault&apos;s credit
          portfolio. Credit losses follow the three-layer loss cascade (curator first-loss → sGROVE backstop → sUSDfr
          senior principal). During the 90-day Yield Network launch floor (14% p.a. Days 1–30, 13% Days 31–60, 12% Days
          61–90 from the first qualifying YN deposit), cumulative net shortfalls below the floor are funded strictly on
          a non-recourse basis from Sylva&apos;s isolated on-chain USDC subsidy escrow (capped at its live balance and
          excluding principal credit-loss write-downs), while 100% of sUSDfr yield above the floor passes through to
          depositors.
        </p>
        <p>
          After Day 90, the Sylva floor ends and returns continue strictly at standard variable sUSDfr net performance
          (~12% net variable target; variable, uncapped, unfloored, and not guaranteed). Withdrawals are irrevocable and
          subject to canonical 21-day minimum FIFO RedemptionQueue cooldown, epoch idle-liquidity caps, past-due/custody
          exit freezes, and conservative redemption NAV (ADR-0022).{" "}
          {ynPointsEnabled ? (
            <>
              Active sUSDfr shares held in the Yield Network vault accrue Forest Road participation points under the
              same 1×→2× 365-day schedule as direct sUSDfr, attributed off-chain to each depositor from vault events on
              the{" "}
              <Link href="/points" prefetch={false} className="underline underline-offset-2 hover:text-ink">
                Points page
              </Link>
            </>
          ) : (
            <>
              Off-chain per-depositor participation points attribution under the same 1×→2× 365-day schedule activates
              retroactively from deposit on the{" "}
              <Link href="/points" prefetch={false} className="underline underline-offset-2 hover:text-ink">
                Points page
              </Link>{" "}
              once protocol-exemption governance completes (pooled vault custody is excluded from individual rankings
              until then)
            </>
          )}{" "}
          (points are not a token and carry no promise of value or
          conversion). Nothing on this interface characterizes USDfr, sUSDfr, or the Yield Network vault under
          securities law; legal and KYC perimeter determinations remain counsel&apos;s.
        </p>
      </div>
    </div>
  );
}
