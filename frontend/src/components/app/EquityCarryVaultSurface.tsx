"use client";

import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from "react";
import {formatUnits, type Address, type Hex} from "viem";
import {useAccount, usePublicClient, useSwitchChain, useWalletClient} from "wagmi";
import {EXPECTED_CHAIN} from "@/lib/chain";
import {
  EQUITY_CARRY_DISCOUNT_ROUTER_ABI,
  EQUITY_CARRY_VAULT_ABI,
  ERC20_APPROVE_ABI,
  buildDexSettleDepositSafeBatch,
  buildDexTrancheSafeBatch,
  computeExactSusdfrFloor,
  computeExactTargetFloor,
  computeExpectedSettlementBorrow,
  computeNetEquityCarryApy,
  computePortfolioBreakdown,
  decodeEquityCarryError,
  evaluateEquityDeploymentState,
  formatLtvBps,
  parseExactDecimalInput,
  type EquityCarryVaultOption,
} from "@/lib/equityCarryVault";
import {ConnectControl} from "./ConnectControl";
import {
  EquityCarryInstantLiquidityPanel,
  type DiscountHookSnapshot,
  type DiscountHookTelemetryPatch,
} from "./EquityCarryInstantLiquidityPanel";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;
const subscribeNoop = () => () => {};
const getOperatorQuerySnapshot = () =>
  typeof window !== "undefined" && new URLSearchParams(window.location.search).get("operator") === "1";
const getOperatorQueryServerSnapshot = () => false;

interface ClaimableDeposit {
  epochId: bigint;
  shares: bigint;
}

interface ClaimableRedeem {
  epochId: bigint;
  usdcOut: bigint;
  shares: bigint;
}

interface ClaimScanMeta {
  depScannedFrom: bigint;
  depScannedToExclusive: bigint;
  depHasOlderEpochs: boolean;
  redScannedFrom: bigint;
  redScannedToExclusive: bigint;
  redHasOlderEpochs: boolean;
}

interface ApiDiscountHookPayload {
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
}

interface LiveVaultSnapshot {
  vaultAddress: Address;
  symbol: string;
  minDepositUsdc: bigint;
  minFirstDepositUsdc: bigint;
  managementFeeBps: number;
  performanceFeeBps: number;
  susdfrNetApyBps: number | null;
  usdcAddr: Address;
  oracleAddr: Address;
  routerAddr: Address;
  targetDecimals: number;
  totalSupply: bigint;
  activeNavUsdc: bigint | null;
  grossUsdc: bigint | null;
  debtUsdc: bigint | null;
  morphoCollateralUsdc: bigint | null;
  availableMorphoUsdc: bigint | null;
  susdfrExitPriceWad: bigint;
  activeIdleUsdc: bigint;
  trackedSusdfrShares: bigint;
  trackedMorphoCollateralShares: bigint;
  trackedIdleSusdfrShares: bigint;
  trackedIdleUsdfr: bigint;
  trackedTargetBalance: bigint;
  navPerShareWad: bigint | null;
  navUnavailable: boolean;
  morphoHealthUnavailable: boolean;
  highWaterMarkWad: bigint;
  tvlCapUsdc: bigint;
  depositsPaused: boolean;
  allowlistEnabled: boolean;
  vaultKycAllowed: boolean;
  ltvBps: bigint | null;
  borrowRateBps: bigint | null;
  targetPriceWad: bigint;
  creditHealthy: boolean;
  targetLtvBps: number;
  maxOpenLtvBps: number;
  rebalanceTriggerLtvBps: number;
  minBufferBps: number;
  maxSlippageBps: number;
  maxOpenBorrowRateBps: number;
  blockTimestamp: bigint | null;
  cowOrderEscrow: Address | null;
  cowOrderActive: boolean;
  cowPendingCleanup: boolean;
  cowOrderStatus: "active" | "idle" | "unknown";
  cowOrderIsTwap: boolean;
  cowOrderIsBuy: boolean;
  cowOrderNumParts: number;
  cowOrderValidTo: bigint | null;
  cowOrderFilledSell: bigint | null;
  cowOrderTotalSell: bigint;
  currentDepositEpoch: bigint;
  currentRedeemEpoch: bigint;
  pendingBatchUsdc: bigint;
  redeemStatus: number;
  redeemTotalShares: bigint;
  susdfrRouteCount: number;
  targetRouteCount: number;
  susdfrQuoteInputUsdc: bigint;
  bestSusdfrQuoteOut: bigint;
  oracleSusdfrQuoteOut: bigint;
  targetQuoteInputUsdc: bigint;
  bestTargetQuoteOut: bigint;
  userUsdcBalance: bigint;
  userUsdcAllowance: bigint;
  userUsdcDiscountAllowance: bigint;
  userShareBalance: bigint;
  userShareDiscountAllowance: bigint;
  discountHook: DiscountHookSnapshot | null;
  userAllowlisted: boolean;
  userJurisdictionBlocked: boolean;
  userDepositEligible: boolean;
  userHasOperator: boolean;
  userPendingDeposit: bigint;
  userPendingRedeemShares: bigint;
  claimableDeposits: ClaimableDeposit[];
  claimableRedeems: ClaimableRedeem[];
  claimScanMeta: ClaimScanMeta;
}

interface ApiSnapshotPayload {
  vaultAddress?: Address;
  symbol: string;
  minDepositUsdc?: string;
  minFirstDepositUsdc?: string;
  managementFeeBps?: number;
  performanceFeeBps?: number;
  susdfrNetApyBps?: number | null;
  usdcAddr: Address;
  oracleAddr: Address;
  routerAddr: Address;
  targetDecimals: number;
  totalSupply: string;
  activeNavUsdc: string | null;
  grossUsdc: string | null;
  debtUsdc: string | null;
  morphoCollateralUsdc: string | null;
  availableMorphoUsdc: string | null;
  susdfrExitPriceWad: string;
  activeIdleUsdc: string;
  trackedSusdfrShares?: string;
  trackedMorphoCollateralShares?: string;
  trackedIdleSusdfrShares?: string;
  trackedIdleUsdfr?: string;
  trackedTargetBalance?: string;
  navPerShareWad: string | null;
  navUnavailable: boolean;
  morphoHealthUnavailable: boolean;
  highWaterMarkWad: string;
  tvlCapUsdc: string;
  depositsPaused: boolean;
  allowlistEnabled?: boolean;
  vaultKycAllowed?: boolean;
  ltvBps: string | null;
  borrowRateBps: string | null;
  targetPriceWad: string;
  creditHealthy: boolean;
  targetLtvBps: number;
  maxOpenLtvBps: number;
  rebalanceTriggerLtvBps: number;
  minBufferBps: number;
  maxSlippageBps: number;
  maxOpenBorrowRateBps?: number;
  blockTimestamp?: string | null;
  cowOrderEscrow?: Address | null;
  cowOrderActive?: boolean;
  cowPendingCleanup?: boolean;
  cowOrderStatus?: "active" | "idle" | "unknown";
  cowOrderIsTwap?: boolean;
  cowOrderIsBuy?: boolean;
  cowOrderNumParts?: number;
  cowOrderValidTo?: string | null;
  cowOrderFilledSell?: string | null;
  cowOrderTotalSell?: string;
  currentDepositEpoch: string;
  currentRedeemEpoch: string;
  pendingBatchUsdc: string;
  redeemStatus: number;
  redeemTotalShares: string;
  susdfrRouteCount: number;
  targetRouteCount: number;
  susdfrQuoteInputUsdc: string;
  bestSusdfrQuoteOut: string;
  oracleSusdfrQuoteOut: string;
  targetQuoteInputUsdc: string;
  bestTargetQuoteOut: string;
  userUsdcBalance: string;
  userUsdcAllowance: string;
  userUsdcDiscountAllowance?: string;
  userShareBalance: string;
  userShareDiscountAllowance?: string;
  discountHook?: ApiDiscountHookPayload | null;
  userAllowlisted: boolean;
  userJurisdictionBlocked?: boolean;
  userDepositEligible?: boolean;
  userHasOperator: boolean;
  userPendingDeposit: string;
  userPendingRedeemShares?: string;
  claimableDeposits: Array<{epochId: string; shares: string}>;
  claimableRedeems: Array<{epochId: string; usdcOut: string; shares?: string}>;
  claimScanMeta: {
    depScannedFrom: string;
    depScannedToExclusive: string;
    depHasOlderEpochs: boolean;
    redScannedFrom: string;
    redScannedToExclusive: string;
    redHasOlderEpochs: boolean;
  };
}

interface LiveQuoteData {
  quoteUsdc: bigint;
  quoteSizeReason: "custom" | "pending_sleeve" | "sample";
  targetDecimals: number;
  oraclePriceWad: bigint;
  maxSlippageBps: number;
  bestVenue: "dex" | "cow" | "none";
  bestOut: bigint;
  bestImpliedPriceWad: bigint | null;
  bestSlippageBps: number | null;
  withinShield: boolean;
  dexOut: bigint;
  dexError: string | null;
  cowOut: bigint;
  cowFeeUsdc: bigint;
  cowError: string | null;
  quotedAtIso: string;
}

const BPS = 10_000n;
const MAX_UI_QUOTE_USDC = 100_000_000_000_000n; // $100M single-trade UI cap
const DEFAULT_MIN_DEPOSIT_USDC = 100_000_000n; // $100
const DEFAULT_MIN_FIRST_DEPOSIT_USDC = 1_000_000_000n; // $1,000

const EXPLORER_BASE_URL: string | null =
  EXPECTED_CHAIN.blockExplorers?.default?.url ??
  (EXPECTED_CHAIN.id === 1
    ? "https://etherscan.io"
    : EXPECTED_CHAIN.id === 11155111
      ? "https://sepolia.etherscan.io"
      : null);

const USD_FMT = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const USD_4_FMT = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 4,
  maximumFractionDigits: 4,
});
const INT_FMT = new Intl.NumberFormat("en-US", {maximumFractionDigits: 0});
const NUM_FMT_CACHE = new Map<number, Intl.NumberFormat>();

function getNumFmt(maxFrac: number): Intl.NumberFormat {
  let fmt = NUM_FMT_CACHE.get(maxFrac);
  if (!fmt) {
    fmt = new Intl.NumberFormat("en-US", {minimumFractionDigits: 0, maximumFractionDigits: maxFrac});
    NUM_FMT_CACHE.set(maxFrac, fmt);
  }
  return fmt;
}

function fmtUsd(raw: bigint, dec = 6): string {
  const num = Number(formatUnits(raw, dec));
  if (!Number.isFinite(num)) return "$0.00";
  return USD_FMT.format(num);
}

function fmtUsdWad(raw: bigint, frac: 2 | 4 = 2): string {
  const num = Number(formatUnits(raw, 18));
  if (!Number.isFinite(num)) return frac === 4 ? "$0.0000" : "$0.00";
  return (frac === 4 ? USD_4_FMT : USD_FMT).format(num);
}

function fmtUsdOrUpdating(raw: bigint | null, dec = 6): string {
  return raw !== null ? fmtUsd(raw, dec) : "Updating...";
}

function fmtUsdCompact(raw: bigint, dec = 6): string {
  const num = Number(formatUnits(raw, dec));
  if (!Number.isFinite(num)) return "$0";
  if (num >= 1_000_000) return `$${(num / 1_000_000).toFixed(num % 1_000_000 === 0 ? 0 : 1)}M`;
  if (num >= 1_000 && num % 1_000 === 0) return `$${(num / 1_000).toFixed(0)}k`;
  return fmtUsd(raw, dec);
}

function fmtNum(raw: bigint, dec = 18, maxFrac = 4): string {
  const num = Number(formatUnits(raw, dec));
  if (!Number.isFinite(num)) return "0";
  const formatted = getNumFmt(maxFrac).format(num);
  if (raw > 0n && formatted === "0" && maxFrac > 0) {
    return `<${(10 ** -maxFrac).toFixed(maxFrac)}`;
  }
  return formatted;
}

function fmtPctBps(bps: number): string {
  return `${(bps / 100).toFixed(2)}%`;
}

function fmtPctCleanBps(bps: number): string {
  return bps % 100 === 0 ? (bps / 100).toFixed(0) : (bps / 100).toFixed(2);
}

function fmtBorrowRateBps(bps: bigint): string {
  if (bps > 100_000n) return ">1,000% APR";
  return `${fmtPctBps(Number(bps))} APR`;
}

function fmtUtcTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return `${new Date(ms).toISOString().slice(11, 19)} UTC`;
}

function downloadJson(filename: string, obj: unknown): void {
  const blob = new Blob([JSON.stringify(obj, null, 2)], {type: "application/json"});
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function extractApiError(body: unknown, status: number): string {
  if (body && typeof body === "object") {
    const rec = body as {error?: unknown; message?: unknown};
    if (typeof rec.error === "string" && rec.error.trim()) return rec.error;
    if (typeof rec.message === "string" && rec.message.trim()) return rec.message;
  }
  return `HTTP ${status}`;
}

function parseSnapshot(p: ApiSnapshotPayload, fallbackVaultAddress: Address): LiveVaultSnapshot {
  return {
    vaultAddress: p.vaultAddress ?? fallbackVaultAddress,
    symbol: p.symbol,
    minDepositUsdc: p.minDepositUsdc ? BigInt(p.minDepositUsdc) : DEFAULT_MIN_DEPOSIT_USDC,
    minFirstDepositUsdc: p.minFirstDepositUsdc ? BigInt(p.minFirstDepositUsdc) : DEFAULT_MIN_FIRST_DEPOSIT_USDC,
    managementFeeBps: typeof p.managementFeeBps === "number" ? p.managementFeeBps : 50,
    performanceFeeBps: typeof p.performanceFeeBps === "number" ? p.performanceFeeBps : 500,
    susdfrNetApyBps: typeof p.susdfrNetApyBps === "number" ? p.susdfrNetApyBps : null,
    usdcAddr: p.usdcAddr,
    oracleAddr: p.oracleAddr,
    routerAddr: p.routerAddr,
    targetDecimals: p.targetDecimals,
    totalSupply: BigInt(p.totalSupply),
    activeNavUsdc: p.activeNavUsdc !== null ? BigInt(p.activeNavUsdc) : null,
    grossUsdc: p.grossUsdc !== null ? BigInt(p.grossUsdc) : null,
    debtUsdc: p.debtUsdc !== null ? BigInt(p.debtUsdc) : null,
    morphoCollateralUsdc: p.morphoCollateralUsdc !== null ? BigInt(p.morphoCollateralUsdc) : null,
    availableMorphoUsdc: p.availableMorphoUsdc !== null ? BigInt(p.availableMorphoUsdc) : null,
    susdfrExitPriceWad: BigInt(p.susdfrExitPriceWad),
    activeIdleUsdc: BigInt(p.activeIdleUsdc),
    trackedSusdfrShares: p.trackedSusdfrShares ? BigInt(p.trackedSusdfrShares) : 0n,
    trackedMorphoCollateralShares: p.trackedMorphoCollateralShares ? BigInt(p.trackedMorphoCollateralShares) : 0n,
    trackedIdleSusdfrShares: p.trackedIdleSusdfrShares ? BigInt(p.trackedIdleSusdfrShares) : 0n,
    trackedIdleUsdfr: p.trackedIdleUsdfr ? BigInt(p.trackedIdleUsdfr) : 0n,
    trackedTargetBalance: p.trackedTargetBalance ? BigInt(p.trackedTargetBalance) : 0n,
    navPerShareWad: p.navPerShareWad !== null ? BigInt(p.navPerShareWad) : null,
    navUnavailable: p.navUnavailable,
    morphoHealthUnavailable: p.morphoHealthUnavailable,
    highWaterMarkWad: BigInt(p.highWaterMarkWad),
    tvlCapUsdc: BigInt(p.tvlCapUsdc),
    depositsPaused: p.depositsPaused,
    allowlistEnabled: p.allowlistEnabled !== false,
    vaultKycAllowed: p.vaultKycAllowed === true,
    ltvBps: p.ltvBps !== null ? BigInt(p.ltvBps) : null,
    borrowRateBps: p.borrowRateBps !== null ? BigInt(p.borrowRateBps) : null,
    targetPriceWad: BigInt(p.targetPriceWad),
    creditHealthy: p.creditHealthy,
    targetLtvBps: p.targetLtvBps,
    maxOpenLtvBps: p.maxOpenLtvBps,
    rebalanceTriggerLtvBps: p.rebalanceTriggerLtvBps,
    minBufferBps: p.minBufferBps,
    maxSlippageBps: p.maxSlippageBps,
    maxOpenBorrowRateBps: typeof p.maxOpenBorrowRateBps === "number" ? p.maxOpenBorrowRateBps : 0,
    blockTimestamp: p.blockTimestamp ? BigInt(p.blockTimestamp) : null,
    cowOrderEscrow: p.cowOrderEscrow ?? null,
    cowOrderActive: p.cowOrderActive === true,
    cowPendingCleanup: p.cowPendingCleanup === true,
    // CRV-ECV-COW-FC2-07: Fail closed to "unknown" when an escrow is configured but the API omitted
    // `cowPendingCleanup` (e.g., rolling deploy hitting a legacy API response), blocking settlement exports.
    cowOrderStatus:
      Boolean(p.cowOrderEscrow) && typeof p.cowPendingCleanup !== "boolean"
        ? "unknown"
        : p.cowOrderStatus === "active" || p.cowOrderStatus === "idle" || p.cowOrderStatus === "unknown"
          ? p.cowOrderStatus
          : p.cowOrderActive === true
            ? "active"
            : "idle",
    cowOrderIsTwap: p.cowOrderIsTwap === true,
    cowOrderIsBuy: p.cowOrderIsBuy === true,
    cowOrderNumParts: typeof p.cowOrderNumParts === "number" ? p.cowOrderNumParts : 0,
    cowOrderValidTo: p.cowOrderValidTo ? BigInt(p.cowOrderValidTo) : null,
    cowOrderFilledSell:
      p.cowOrderFilledSell !== undefined && p.cowOrderFilledSell !== null ? BigInt(p.cowOrderFilledSell) : null,
    cowOrderTotalSell: p.cowOrderTotalSell ? BigInt(p.cowOrderTotalSell) : 0n,
    currentDepositEpoch: BigInt(p.currentDepositEpoch),
    currentRedeemEpoch: BigInt(p.currentRedeemEpoch),
    pendingBatchUsdc: BigInt(p.pendingBatchUsdc),
    redeemStatus: p.redeemStatus,
    redeemTotalShares: BigInt(p.redeemTotalShares),
    susdfrRouteCount: p.susdfrRouteCount,
    targetRouteCount: p.targetRouteCount,
    susdfrQuoteInputUsdc: BigInt(p.susdfrQuoteInputUsdc),
    bestSusdfrQuoteOut: BigInt(p.bestSusdfrQuoteOut),
    oracleSusdfrQuoteOut: BigInt(p.oracleSusdfrQuoteOut),
    targetQuoteInputUsdc: BigInt(p.targetQuoteInputUsdc),
    bestTargetQuoteOut: BigInt(p.bestTargetQuoteOut),
    userUsdcBalance: BigInt(p.userUsdcBalance),
    userUsdcAllowance: BigInt(p.userUsdcAllowance),
    userUsdcDiscountAllowance: p.userUsdcDiscountAllowance ? BigInt(p.userUsdcDiscountAllowance) : 0n,
    userShareBalance: BigInt(p.userShareBalance),
    userShareDiscountAllowance: p.userShareDiscountAllowance ? BigInt(p.userShareDiscountAllowance) : 0n,
    discountHook: p.discountHook
      ? {
          hookAddress: p.discountHook.hookAddress,
          routerAddress: p.discountHook.routerAddress,
          authorized: Boolean(p.discountHook.authorized),
          sellDiscountBps: Number(p.discountHook.sellDiscountBps),
          resaleSpreadBps: Number(p.discountHook.resaleSpreadBps),
          resaleEnabled: Boolean(p.discountHook.resaleEnabled),
          paused: Boolean(p.discountHook.paused),
          maxPrimaryFeedAge: BigInt(p.discountHook.maxPrimaryFeedAge),
          mgmtFeeHaircutBps: Number(p.discountHook.mgmtFeeHaircutBps),
          vaultPerfFeeBps: Number(p.discountHook.vaultPerfFeeBps),
          dailyUsdcOutflowCap: BigInt(p.discountHook.dailyUsdcOutflowCap),
          maxSingleSwapUsdc: BigInt(p.discountHook.maxSingleSwapUsdc),
          currentWindowOutflowUsdc: BigInt(p.discountHook.currentWindowOutflowUsdc),
          remainingDailyOutflowUsdc: BigInt(p.discountHook.remainingDailyOutflowUsdc),
          totalUsdcOutflowLifetime: BigInt(p.discountHook.totalUsdcOutflowLifetime),
          totalUsdcResaleInflowLifetime: BigInt(p.discountHook.totalUsdcResaleInflowLifetime),
          usdcAvailable: BigInt(p.discountHook.usdcAvailable),
          sharesAvailable: BigInt(p.discountHook.sharesAvailable),
        }
      : null,
    userAllowlisted: p.userAllowlisted,
    userJurisdictionBlocked: p.userJurisdictionBlocked === true,
    userDepositEligible: p.userDepositEligible === true,
    userHasOperator: p.userHasOperator,
    userPendingDeposit: BigInt(p.userPendingDeposit),
    userPendingRedeemShares: p.userPendingRedeemShares ? BigInt(p.userPendingRedeemShares) : 0n,
    claimableDeposits: p.claimableDeposits.map((c) => ({epochId: BigInt(c.epochId), shares: BigInt(c.shares)})),
    claimableRedeems: p.claimableRedeems.map((c) => ({
      epochId: BigInt(c.epochId),
      usdcOut: BigInt(c.usdcOut),
      shares: c.shares ? BigInt(c.shares) : 0n,
    })),
    claimScanMeta: {
      depScannedFrom: BigInt(p.claimScanMeta.depScannedFrom),
      depScannedToExclusive: BigInt(p.claimScanMeta.depScannedToExclusive),
      depHasOlderEpochs: p.claimScanMeta.depHasOlderEpochs,
      redScannedFrom: BigInt(p.claimScanMeta.redScannedFrom),
      redScannedToExclusive: BigInt(p.claimScanMeta.redScannedToExclusive),
      redHasOlderEpochs: p.claimScanMeta.redHasOlderEpochs,
    },
  };
}

function ExplorerAddress({label, address}: {label: string; address: Address}) {
  return (
    <div className="min-w-0">
      <span className="block text-[10.5px] font-semibold uppercase tracking-[0.12em] text-ink-faint">{label}</span>
      {EXPLORER_BASE_URL ? (
        <a
          href={`${EXPLORER_BASE_URL}/address/${address}`}
          target="_blank"
          rel="noreferrer"
          className="u-link mt-0.5 inline-flex min-h-[24px] items-center break-all font-mono text-[11px] text-ink-muted hover:text-accent"
        >
          {address}
        </a>
      ) : (
        <span className="mt-0.5 block break-all font-mono text-[11px] text-ink-muted">{address}</span>
      )}
    </div>
  );
}

const SECONDARY_BTN =
  "inline-flex min-h-[36px] items-center justify-center rounded-pill border border-line-strong bg-raised px-3.5 py-1.5 text-xs font-semibold text-ink transition-colors hover:border-accent hover:bg-surface disabled:cursor-not-allowed disabled:border-line disabled:bg-surface disabled:text-ink-faint";

export function EquityCarryVaultSurface({
  vaultAddress,
  vaults,
  showOperatorTools = false,
}: {
  vaultAddress: Address;
  vaults?: readonly EquityCarryVaultOption[];
  showOperatorTools?: boolean;
}) {
  const vaultOptions: readonly EquityCarryVaultOption[] = useMemo(
    () =>
      vaults && vaults.length > 0
        ? vaults
        : [
            {
              id: "frQQQ",
              symbol: "frQQQ",
              title: "Nasdaq-100 Carry",
              indexName: "Nasdaq-100",
              underlyingTicker: "QQQ",
              tagline: "Own Nasdaq-100 upside while your cash earns institutional private-credit yield.",
              address: vaultAddress,
            },
          ],
    [vaults, vaultAddress],
  );

  const [selectedVaultAddress, setSelectedVaultAddress] = useState<Address>(vaultOptions[0]!.address);
  const activeVaultOption =
    vaultOptions.find((v) => v.address.toLowerCase() === selectedVaultAddress.toLowerCase()) ?? vaultOptions[0]!;
  const activeVaultAddress = activeVaultOption.address;

  const {address: account, chainId} = useAccount();
  const {switchChain, isPending: switchingChain} = useSwitchChain();
  const publicClient = usePublicClient();
  const {data: walletClient} = useWalletClient();

  const operatorQueryEnabled = useSyncExternalStore(
    subscribeNoop,
    getOperatorQuerySnapshot,
    getOperatorQueryServerSnapshot,
  );

  // Account + vault-tagged snapshot state: guarantees late async responses from a prior account or vault
  // settling before passive useEffect runs are dropped deterministically (`R3-L-02`).
  const [snapState, setSnapState] = useState<{
    account: Address | undefined;
    vault: Address;
    userDataPending: boolean;
    data: LiveVaultSnapshot | null;
  }>({
    account,
    vault: activeVaultAddress,
    userDataPending: false,
    data: null,
  });
  const [error, setError] = useState<string | null>(null);
  const [busyOps, setBusyOps] = useState<
    Array<{
      id: number;
      vault: Address;
      account: Address | undefined;
      kind: "tx" | "scan" | "export";
      label: string;
    }>
  >([]);
  const [status, setStatus] = useState<{kind: "ok" | "error"; text: string} | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [portfolioScope, setPortfolioScope] = useState<"auto" | "user" | "vault">("auto");
  const [liveQuote, setLiveQuote] = useState<{
    vault: Address;
    loading: boolean;
    error: string | null;
    data: LiveQuoteData | null;
  }>({vault: activeVaultAddress, loading: false, error: null, data: null});
  const [depositInput, setDepositInput] = useState("1000");
  const [redeemInput, setRedeemInput] = useState("");
  const [discountSideSignal, setDiscountSideSignal] = useState<{seq: number; side: "sell" | "buy"} | undefined>(
    undefined,
  );
  // Sibling vault-scoped Discount Hook telemetry slice so 12s leaky-bucket decay never clones `snapState.data`
  // or invalidates vault-level `useMemo` calculations (`FE-O1`).
  const [discountHookOverride, setDiscountHookOverride] = useState<{
    vault: Address;
    blockTs: bigint;
    data: DiscountHookSnapshot;
  } | null>(null);
  const [trancheUsdcInput, setTrancheUsdcInput] = useState("25000");
  const [slippageBpsInput, setSlippageBpsInput] = useState("100");

  // Render-phase derived-state reset on wallet OR vault switch: zero stale flash (`R2-L03`, `R3-L-02`).
  // Preserves in-flight `tx` busyOps entries scoped to other (vault, account) pairs so switching away and back
  // never clears a still-pending wallet transaction or allows duplicate submission (`R2-H-01`).
  if (snapState.vault !== activeVaultAddress) {
    setBusyOps((prev) => prev.filter((op) => op.kind === "tx"));
    setSnapState({account, vault: activeVaultAddress, userDataPending: Boolean(account), data: null});
    setDiscountHookOverride(null);
    setLiveQuote({vault: activeVaultAddress, loading: false, error: null, data: null});
    setRedeemInput("");
    setStatus(null);
    setError(null);
  } else if (snapState.account !== account) {
    setBusyOps((prev) => prev.filter((op) => op.kind === "tx"));
    setRedeemInput("");
    setStatus(null);
    setError(null);
    setSnapState({
      account,
      vault: activeVaultAddress,
      userDataPending: Boolean(account),
      data: snapState.data
        ? {
            ...snapState.data,
            userUsdcBalance: 0n,
            userUsdcAllowance: 0n,
            userUsdcDiscountAllowance: 0n,
            userShareBalance: 0n,
            userShareDiscountAllowance: 0n,
            userAllowlisted: false,
            userJurisdictionBlocked: false,
            userDepositEligible: false,
            userHasOperator: false,
            userPendingDeposit: 0n,
            userPendingRedeemShares: 0n,
            claimableDeposits: [],
            claimableRedeems: [],
            claimScanMeta: {
              depScannedFrom: snapState.data.currentDepositEpoch,
              depScannedToExclusive: snapState.data.currentDepositEpoch,
              depHasOlderEpochs: false,
              redScannedFrom: snapState.data.currentRedeemEpoch,
              redScannedToExclusive: snapState.data.currentRedeemEpoch,
              redHasOlderEpochs: false,
            },
          }
        : null,
    });
  }
  const snap = snapState.account === account && snapState.vault === activeVaultAddress ? snapState.data : null;
  const userDataPending =
    snapState.account === account && snapState.vault === activeVaultAddress && snapState.userDataPending;
  const busy =
    busyOps.find((op) => op.vault === activeVaultAddress && op.account === account)?.label ?? null;

  const activeLiveQuote = liveQuote.vault === activeVaultAddress ? liveQuote : null;
  const wrongChain = Boolean(account && chainId && chainId !== EXPECTED_CHAIN.id);
  const requestSeqRef = useRef(0);
  const quoteSeqRef = useRef(0);
  const busyOpIdRef = useRef(0);
  const activeAccountRef = useRef<Address | undefined>(account);
  const activeVaultRef = useRef<Address>(activeVaultAddress);
  const activeChainIdRef = useRef<number | undefined>(chainId);
  const accountSessionRef = useRef(0);
  const scanAbortRef = useRef<AbortController | null>(null);
  const quoteAbortRef = useRef<AbortController | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const activeWritesRef = useRef(new Set<string>());
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const walletClientRef = useRef(walletClient);
  const publicClientRef = useRef(publicClient);
  const sendTxRef = useRef<
    (
      label: string,
      run: () => Promise<Hex>,
      preflight?: () => Promise<void>,
      onStatus?: (status: {kind: "ok" | "error"; text: string} | null) => void,
      onOutcome?: (outcome: "confirmed" | "rejected" | "failed") => void,
      skipAutoRefresh?: boolean,
    ) => Promise<boolean>
  >(async () => false);
  const refreshRef = useRef<(signal?: AbortSignal) => Promise<void>>(async () => undefined);
  const activeDiscountHookRef = useRef<Address | null>(null);
  const snapDiscountHookRef = useRef<{vault: Address; blockTs: bigint; data: DiscountHookSnapshot | null}>({
    vault: activeVaultAddress,
    blockTs: 0n,
    data: null,
  });
  const discountHookWatermarkRef = useRef<{vault: Address; blockTs: bigint}>({
    vault: activeVaultAddress,
    blockTs: 0n,
  });

  const writeLockKey = (v: Address, a: Address) => `${v.toLowerCase()}:${a.toLowerCase()}`;
  const pushBusyOp = useCallback(
    (vault: Address, acct: Address | undefined, kind: "tx" | "scan" | "export", label: string): number => {
      const id = (busyOpIdRef.current += 1);
      setBusyOps((prev) => [...prev, {id, vault, account: acct, kind, label}]);
      return id;
    },
    [],
  );
  const clearBusyOp = useCallback((id: number) => {
    setBusyOps((prev) => (prev.some((op) => op.id === id) ? prev.filter((op) => op.id !== id) : prev));
  }, []);

  const handleCheckLiveQuote = async () => {
    const reqVault = activeVaultAddress;
    quoteAbortRef.current?.abort();
    const controller = new AbortController();
    quoteAbortRef.current = controller;
    const reqSeq = (quoteSeqRef.current += 1);
    setLiveQuote({vault: reqVault, loading: true, error: null, data: null});
    try {
      const params = new URLSearchParams();
      if (vaultOptions.length > 1) params.set("vault", reqVault);
      const qs = params.toString();
      const res = await fetch(`/api/equity-carry/quote${qs ? `?${qs}` : ""}`, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(extractApiError(body, res.status));
      }
      const p = (await res.json()) as {
        quoteUsdc: string;
        quoteSizeReason: "custom" | "pending_sleeve" | "sample";
        targetDecimals: number;
        oraclePriceWad: string;
        maxSlippageBps: number;
        bestVenue: "dex" | "cow" | "none";
        bestOut: string;
        bestImpliedPriceWad: string | null;
        bestSlippageBps: number | null;
        withinShield: boolean;
        dexOut: string;
        dexError?: string | null;
        cowOut: string;
        cowFeeUsdc: string;
        cowError: string | null;
        quotedAtIso: string;
      };
      if (controller.signal.aborted || reqSeq !== quoteSeqRef.current || reqVault !== activeVaultRef.current) return;
      setLiveQuote({
        vault: reqVault,
        loading: false,
        error: null,
        data: {
          quoteUsdc: BigInt(p.quoteUsdc),
          quoteSizeReason: p.quoteSizeReason,
          targetDecimals: p.targetDecimals,
          oraclePriceWad: BigInt(p.oraclePriceWad),
          maxSlippageBps: p.maxSlippageBps,
          bestVenue: p.bestVenue,
          bestOut: BigInt(p.bestOut),
          bestImpliedPriceWad: p.bestImpliedPriceWad !== null ? BigInt(p.bestImpliedPriceWad) : null,
          bestSlippageBps: p.bestSlippageBps,
          withinShield: p.withinShield,
          dexOut: BigInt(p.dexOut),
          dexError: typeof p.dexError === "string" ? p.dexError : null,
          cowOut: BigInt(p.cowOut),
          cowFeeUsdc: BigInt(p.cowFeeUsdc),
          cowError: p.cowError,
          quotedAtIso: p.quotedAtIso,
        },
      });
    } catch (err) {
      if (controller.signal.aborted || reqSeq !== quoteSeqRef.current || reqVault !== activeVaultRef.current) return;
      setLiveQuote({
        vault: reqVault,
        loading: false,
        error: decodeEquityCarryError(err),
        data: null,
      });
    } finally {
      if (quoteAbortRef.current === controller) {
        quoteAbortRef.current = null;
      }
    }
  };

  const fetchStateSnapshot = useCallback(
    async (opts?: {
      quoteSusdfrUsdc?: bigint;
      quoteTargetUsdc?: bigint;
      depBeforeEpoch?: bigint;
      redBeforeEpoch?: bigint;
      signal?: AbortSignal;
    }): Promise<LiveVaultSnapshot> => {
      const params = new URLSearchParams();
      if (vaultOptions.length > 1) params.set("vault", activeVaultAddress);
      if (account) params.set("account", account);
      if (opts?.quoteSusdfrUsdc !== undefined) params.set("quoteSusdfrUsdc", opts.quoteSusdfrUsdc.toString());
      if (opts?.quoteTargetUsdc !== undefined) params.set("quoteTargetUsdc", opts.quoteTargetUsdc.toString());
      if (opts?.depBeforeEpoch !== undefined) params.set("depBeforeEpoch", opts.depBeforeEpoch.toString());
      if (opts?.redBeforeEpoch !== undefined) params.set("redBeforeEpoch", opts.redBeforeEpoch.toString());
      const qs = params.toString();
      const res = await fetch(`/api/equity-carry/state${qs ? `?${qs}` : ""}`, {
        cache: "no-store",
        signal: opts?.signal,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(extractApiError(body, res.status));
      }
      const data = (await res.json()) as ApiSnapshotPayload;
      return parseSnapshot(data, activeVaultAddress);
    },
    [account, activeVaultAddress, vaultOptions.length],
  );

  const mergeVaultCoreFields = (prev: LiveVaultSnapshot | null, fresh: LiveVaultSnapshot): LiveVaultSnapshot => {
    if (!prev) return fresh;
    return {
      ...prev,
      minDepositUsdc: fresh.minDepositUsdc,
      minFirstDepositUsdc: fresh.minFirstDepositUsdc,
      managementFeeBps: fresh.managementFeeBps,
      performanceFeeBps: fresh.performanceFeeBps,
      susdfrNetApyBps: fresh.susdfrNetApyBps,
      totalSupply: fresh.totalSupply,
      activeNavUsdc: fresh.activeNavUsdc,
      grossUsdc: fresh.grossUsdc,
      debtUsdc: fresh.debtUsdc,
      morphoCollateralUsdc: fresh.morphoCollateralUsdc,
      availableMorphoUsdc: fresh.availableMorphoUsdc,
      susdfrExitPriceWad: fresh.susdfrExitPriceWad,
      activeIdleUsdc: fresh.activeIdleUsdc,
      trackedSusdfrShares: fresh.trackedSusdfrShares,
      trackedMorphoCollateralShares: fresh.trackedMorphoCollateralShares,
      trackedIdleSusdfrShares: fresh.trackedIdleSusdfrShares,
      trackedIdleUsdfr: fresh.trackedIdleUsdfr,
      trackedTargetBalance: fresh.trackedTargetBalance,
      navPerShareWad: fresh.navPerShareWad,
      navUnavailable: fresh.navUnavailable,
      morphoHealthUnavailable: fresh.morphoHealthUnavailable,
      highWaterMarkWad: fresh.highWaterMarkWad,
      tvlCapUsdc: fresh.tvlCapUsdc,
      depositsPaused: fresh.depositsPaused,
      allowlistEnabled: fresh.allowlistEnabled,
      vaultKycAllowed: fresh.vaultKycAllowed,
      ltvBps: fresh.ltvBps,
      borrowRateBps: fresh.borrowRateBps,
      targetPriceWad: fresh.targetPriceWad,
      creditHealthy: fresh.creditHealthy,
      targetLtvBps: fresh.targetLtvBps,
      maxOpenLtvBps: fresh.maxOpenLtvBps,
      rebalanceTriggerLtvBps: fresh.rebalanceTriggerLtvBps,
      minBufferBps: fresh.minBufferBps,
      maxSlippageBps: fresh.maxSlippageBps,
      currentDepositEpoch: fresh.currentDepositEpoch,
      currentRedeemEpoch: fresh.currentRedeemEpoch,
      pendingBatchUsdc: fresh.pendingBatchUsdc,
      redeemStatus: fresh.redeemStatus,
      redeemTotalShares: fresh.redeemTotalShares,
      susdfrRouteCount: fresh.susdfrRouteCount,
      targetRouteCount: fresh.targetRouteCount,
      maxOpenBorrowRateBps: fresh.maxOpenBorrowRateBps,
      blockTimestamp: fresh.blockTimestamp,
      cowOrderEscrow: fresh.cowOrderEscrow,
      cowOrderActive: fresh.cowOrderActive,
      cowPendingCleanup: fresh.cowPendingCleanup,
      cowOrderStatus: fresh.cowOrderStatus,
      cowOrderIsTwap: fresh.cowOrderIsTwap,
      cowOrderIsBuy: fresh.cowOrderIsBuy,
      cowOrderNumParts: fresh.cowOrderNumParts,
      cowOrderValidTo: fresh.cowOrderValidTo,
      cowOrderFilledSell: fresh.cowOrderFilledSell,
      cowOrderTotalSell: fresh.cowOrderTotalSell,
      discountHook: fresh.discountHook,
    };
  };

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      if (scanAbortRef.current) {
        scanAbortRef.current.abort();
        scanAbortRef.current = null;
        setBusyOps((prev) => prev.filter((op) => op.kind !== "scan"));
      }
      const reqSeq = (requestSeqRef.current += 1);
      const reqAccount = account;
      const reqVault = activeVaultAddress;
      try {
        setError(null);
        const fresh = await fetchStateSnapshot({signal});
        if (
          signal?.aborted ||
          reqSeq !== requestSeqRef.current ||
          reqAccount !== activeAccountRef.current ||
          reqVault !== activeVaultRef.current
        ) {
          return;
        }
        const freshTs = fresh.blockTimestamp ?? 0n;
        const freshHook = fresh.discountHook;
        activeDiscountHookRef.current = freshHook?.hookAddress ?? null;
        snapDiscountHookRef.current = {vault: reqVault, blockTs: freshTs, data: freshHook};
        if (!freshHook) {
          discountHookWatermarkRef.current = {vault: reqVault, blockTs: freshTs};
          setDiscountHookOverride(null);
        } else {
          const wm = discountHookWatermarkRef.current;
          if (wm.vault !== reqVault || freshTs >= wm.blockTs) {
            discountHookWatermarkRef.current = {vault: reqVault, blockTs: freshTs};
          }
          setDiscountHookOverride((prev) =>
            prev &&
            prev.vault === reqVault &&
            prev.data.hookAddress.toLowerCase() === freshHook.hookAddress.toLowerCase() &&
            prev.blockTs > freshTs
              ? prev
              : null,
          );
        }
        setSnapState((prev) =>
          prev.account !== reqAccount || prev.vault !== reqVault
            ? prev
            : {account: reqAccount, vault: reqVault, userDataPending: false, data: fresh},
        );
      } catch (err) {
        if (
          signal?.aborted ||
          reqSeq !== requestSeqRef.current ||
          reqAccount !== activeAccountRef.current ||
          reqVault !== activeVaultRef.current
        ) {
          return;
        }
        setSnapState((prev) =>
          prev.account !== reqAccount || prev.vault !== reqVault ? prev : {...prev, userDataPending: false},
        );
        setError(decodeEquityCarryError(err));
      }
    },
    [account, activeVaultAddress, fetchStateSnapshot],
  );

  const handleScanOlderEpochs = async (kind: "deposit" | "redeem") => {
    if (!snap || !account) return;
    const cursor = kind === "deposit" ? snap.claimScanMeta.depScannedFrom : snap.claimScanMeta.redScannedFrom;
    const hasOlder = kind === "deposit" ? snap.claimScanMeta.depHasOlderEpochs : snap.claimScanMeta.redHasOlderEpochs;
    if (!hasOlder || cursor <= 1n) return;
    scanAbortRef.current?.abort();
    const scanController = new AbortController();
    scanAbortRef.current = scanController;
    const reqAccount = account;
    const reqVault = activeVaultAddress;
    const reqSeq = (requestSeqRef.current += 1);
    const label = kind === "deposit" ? "Scanning older deposits" : "Scanning older redeems";
    const opId = pushBusyOp(reqVault, reqAccount, "scan", label);
    try {
      setStatus(null);
      const older = await fetchStateSnapshot(
        kind === "deposit"
          ? {depBeforeEpoch: cursor, signal: scanController.signal}
          : {redBeforeEpoch: cursor, signal: scanController.signal},
      );
      if (
        scanController.signal.aborted ||
        reqAccount !== activeAccountRef.current ||
        reqVault !== activeVaultRef.current ||
        reqSeq !== requestSeqRef.current
      ) {
        return;
      }
      setSnapState((prevState) => {
        if (prevState.account !== reqAccount || prevState.vault !== reqVault) return prevState;
        const prev = prevState.data;
        if (!prev) return {account: reqAccount, vault: reqVault, userDataPending: false, data: older};
        if (kind === "deposit") {
          const seen = new Set(prev.claimableDeposits.map((c) => c.epochId.toString()));
          const merged = [...prev.claimableDeposits];
          for (const item of older.claimableDeposits) {
            if (!seen.has(item.epochId.toString())) merged.push(item);
          }
          merged.sort((a, b) => (a.epochId < b.epochId ? -1 : a.epochId > b.epochId ? 1 : 0));
          return {
            account: reqAccount,
            vault: reqVault,
            userDataPending: prevState.userDataPending,
            data: {
              ...prev,
              claimableDeposits: merged,
              claimScanMeta: {
                ...prev.claimScanMeta,
                depScannedFrom: older.claimScanMeta.depScannedFrom,
                depHasOlderEpochs: older.claimScanMeta.depHasOlderEpochs,
              },
            },
          };
        }
        const seen = new Set(prev.claimableRedeems.map((c) => c.epochId.toString()));
        const merged = [...prev.claimableRedeems];
        for (const item of older.claimableRedeems) {
          if (!seen.has(item.epochId.toString())) merged.push(item);
        }
        merged.sort((a, b) => (a.epochId < b.epochId ? -1 : a.epochId > b.epochId ? 1 : 0));
        return {
          account: reqAccount,
          vault: reqVault,
          userDataPending: prevState.userDataPending,
          data: {
            ...prev,
            claimableRedeems: merged,
            claimScanMeta: {
              ...prev.claimScanMeta,
              redScannedFrom: older.claimScanMeta.redScannedFrom,
              redHasOlderEpochs: older.claimScanMeta.redHasOlderEpochs,
            },
          },
        };
      });
    } catch (err) {
      if (
        scanController.signal.aborted ||
        reqAccount !== activeAccountRef.current ||
        reqVault !== activeVaultRef.current ||
        reqSeq !== requestSeqRef.current
      ) {
        return;
      }
      setStatus({kind: "error", text: `Scan older epochs: ${decodeEquityCarryError(err)}`});
    } finally {
      if (scanAbortRef.current === scanController) {
        scanAbortRef.current = null;
      }
      clearBusyOp(opId);
    }
  };

  useIsomorphicLayoutEffect(() => {
    activeAccountRef.current = account;
    activeVaultRef.current = activeVaultAddress;
    activeChainIdRef.current = chainId;
    accountSessionRef.current += 1;
  }, [account, activeVaultAddress, chainId]);

  // Vault-scoped quote lifecycle: account switches never cancel or wedge vault-level liquidity quotes (`R2-M-01`)
  useEffect(() => {
    quoteSeqRef.current += 1;
    quoteAbortRef.current?.abort();
    quoteAbortRef.current = null;
    return () => {
      quoteAbortRef.current?.abort();
      quoteAbortRef.current = null;
    };
  }, [activeVaultAddress]);

  useEffect(() => {
    activeAccountRef.current = account;
    activeVaultRef.current = activeVaultAddress;
    requestSeqRef.current += 1;
    scanAbortRef.current?.abort();
    scanAbortRef.current = null;
    exportAbortRef.current?.abort();
    exportAbortRef.current = null;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void refresh(controller.signal);
    }, 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
      scanAbortRef.current?.abort();
      scanAbortRef.current = null;
      exportAbortRef.current?.abort();
      exportAbortRef.current = null;
    };
  }, [account, activeVaultAddress, refresh]);

  const sendTx = async (
    label: string,
    run: () => Promise<Hex>,
    preflight?: () => Promise<void>,
    onStatus?: (status: {kind: "ok" | "error"; text: string} | null) => void,
    onOutcome?: (outcome: "confirmed" | "rejected" | "failed") => void,
    skipAutoRefresh = false,
  ): Promise<boolean> => {
    const reportStatus = onStatus ?? setStatus;
    if (!publicClient || !account) {
      reportStatus({kind: "error", text: "Connect an eligible wallet first."});
      onOutcome?.("rejected");
      return false;
    }
    if (!walletClient) {
      reportStatus({kind: "error", text: "Wallet signer is still initializing; retry in a moment."});
      onOutcome?.("rejected");
      return false;
    }
    if (wrongChain || (activeChainIdRef.current !== undefined && activeChainIdRef.current !== EXPECTED_CHAIN.id)) {
      reportStatus({kind: "error", text: `Switch your wallet to ${EXPECTED_CHAIN.name} first.`});
      onOutcome?.("rejected");
      return false;
    }
    const txAccount = account;
    const txVault = activeVaultAddress;
    const txSession = accountSessionRef.current;
    const isSameSession = () =>
      txAccount === activeAccountRef.current &&
      txVault === activeVaultRef.current &&
      txSession === accountSessionRef.current;
    let broadcastHash: Hex | null = null;
    let receiptReceived = false;
    let replacementReason: "cancelled" | "replaced" | "repriced" | null = null;
    const opId = pushBusyOp(txVault, txAccount, "tx", label);
    try {
      reportStatus(null);
      if (preflight) {
        await preflight();
        if (!isSameSession()) return false;
      }
      const hash = await run();
      broadcastHash = hash;
      // CRV-ECV-FC2-06: distinguish repriced speed-ups from wallet cancellations and unrelated same-nonce replacements
      const receipt = await publicClient.waitForTransactionReceipt({
        hash,
        onReplaced: (replacement) => {
          replacementReason = replacement.reason;
        },
      });
      receiptReceived = true;
      if (replacementReason === "cancelled") {
        throw new Error("Transaction was cancelled in your wallet.");
      }
      if (replacementReason === "replaced") {
        throw new Error(
          `Transaction was replaced by a different same-nonce transaction (${receipt.transactionHash.slice(0, 10)}...); verify wallet state before retrying.`,
        );
      }
      const finalHash = receipt.transactionHash ?? hash;
      if (receipt.status !== "success") {
        throw new Error(`Transaction reverted (${finalHash})`);
      }
      if (!isSameSession()) {
        return false;
      }
      onOutcome?.("confirmed");
      reportStatus({kind: "ok", text: `${label} confirmed (${finalHash.slice(0, 10)}...${finalHash.slice(-6)})`});
      if (!skipAutoRefresh) {
        await refresh();
      }
      return isSameSession();
    } catch (err) {
      const rawErr = err instanceof Error ? err.message : String(err);
      const userRejected =
        replacementReason === "cancelled" || /User rejected|user denied|rejected the request/i.test(rawErr);
      onOutcome?.(userRejected ? "rejected" : "failed");
      if (isSameSession()) {
        // CRV-ECV-FC3-07: if a tx was already broadcast and only the receipt read timed out or failed,
        // tell the user explicitly so they check Etherscan instead of double-submitting.
        const detail =
          broadcastHash && !receiptReceived
            ? `Transaction broadcast (${broadcastHash.slice(0, 10)}...${broadcastHash.slice(-6)}), but confirmation read failed (${decodeEquityCarryError(err)}). Verify on Etherscan before retrying.`
            : decodeEquityCarryError(err);
        reportStatus({kind: "error", text: `${label}: ${detail}`});
      }
      return false;
    } finally {
      clearBusyOp(opId);
    }
  };

  useIsomorphicLayoutEffect(() => {
    walletClientRef.current = walletClient;
    publicClientRef.current = publicClient;
    sendTxRef.current = sendTx;
    refreshRef.current = refresh;
    activeDiscountHookRef.current = snap?.discountHook?.hookAddress ?? null;
    snapDiscountHookRef.current = {
      vault: activeVaultAddress,
      blockTs: snap?.blockTimestamp ?? 0n,
      data: snap?.discountHook ?? null,
    };
  });

  const stableSendTx = useCallback(
    (
      label: string,
      run: () => Promise<Hex>,
      preflight?: () => Promise<void>,
      onStatus?: (status: {kind: "ok" | "error"; text: string} | null) => void,
      onOutcome?: (outcome: "confirmed" | "rejected" | "failed") => void,
      skipAutoRefresh?: boolean,
    ) => sendTxRef.current(label, run, preflight, onStatus, onOutcome, skipAutoRefresh),
    [],
  );

  const refreshForPanel = useCallback(() => refreshRef.current(), []);

  const writeApproveForPanel = useCallback(
    async (params: {account: Address; tokenAddress: Address; spender: Address; amount: bigint}): Promise<Hex> => {
      const wc = walletClientRef.current;
      if (!wc) throw new Error("Wallet signer is still initializing; retry in a moment.");
      return wc.writeContract({
        account: params.account,
        chain: EXPECTED_CHAIN,
        address: params.tokenAddress,
        abi: ERC20_APPROVE_ABI,
        functionName: "approve",
        args: [params.spender, params.amount],
      });
    },
    [],
  );

  const writeSwapExactInForPanel = useCallback(
    async (params: {
      account: Address;
      routerAddress: Address;
      hookAddress: Address;
      isUserSell: boolean;
      amountIn: bigint;
      minAmountOut: bigint;
      receiver: Address;
      deadline: bigint;
    }): Promise<Hex> => {
      const wc = walletClientRef.current;
      if (!wc) throw new Error("Wallet signer is still initializing; retry in a moment.");
      return wc.writeContract({
        account: params.account,
        chain: EXPECTED_CHAIN,
        address: params.routerAddress,
        abi: EQUITY_CARRY_DISCOUNT_ROUTER_ABI,
        functionName: "swapExactIn",
        args: [
          params.hookAddress,
          params.isUserSell,
          params.amountIn,
          params.minAmountOut,
          params.receiver,
          params.deadline,
        ],
      });
    },
    [],
  );

  const simulateSwapExactInForPanel = useCallback(
    async (params: {
      account: Address;
      routerAddress: Address;
      hookAddress: Address;
      isUserSell: boolean;
      amountIn: bigint;
      minAmountOut: bigint;
      receiver: Address;
      deadline: bigint;
    }): Promise<void> => {
      const pc = publicClientRef.current;
      if (pc && typeof pc.simulateContract === "function") {
        await pc.simulateContract({
          account: params.account,
          address: params.routerAddress,
          abi: EQUITY_CARRY_DISCOUNT_ROUTER_ABI,
          functionName: "swapExactIn",
          args: [
            params.hookAddress,
            params.isUserSell,
            params.amountIn,
            params.minAmountOut,
            params.receiver,
            params.deadline,
          ],
        });
      }
    },
    [],
  );

  const acquireWriteLockForPanel = useCallback((v: Address, a: Address): boolean => {
    const key = writeLockKey(v, a);
    if (activeWritesRef.current.has(key)) return false;
    activeWritesRef.current.add(key);
    return true;
  }, []);

  const releaseWriteLockForPanel = useCallback((v: Address, a: Address): void => {
    activeWritesRef.current.delete(writeLockKey(v, a));
  }, []);

  const getSessionTokenForPanel = useCallback(() => accountSessionRef.current, []);

  const isSameSessionForPanel = useCallback(
    (v: Address, a: Address, sessionToken: number, expectedHook?: Address) =>
      a === activeAccountRef.current &&
      v === activeVaultRef.current &&
      sessionToken === accountSessionRef.current &&
      (expectedHook === undefined ||
        (activeDiscountHookRef.current !== null &&
          activeDiscountHookRef.current.toLowerCase() === expectedHook.toLowerCase())),
    [],
  );

  const isFirstDeposit = snap !== null && snap.totalSupply === 0n && snap.pendingBatchUsdc === 0n;
  const requiredMinDepositUsdc = snap
    ? isFirstDeposit
      ? snap.minFirstDepositUsdc
      : snap.minDepositUsdc
    : DEFAULT_MIN_FIRST_DEPOSIT_USDC;

  const handleDeposit = async () => {
    if (!account || !snap) return;
    if (!walletClient) {
      setStatus({kind: "error", text: "Wallet signer is still initializing; retry in a moment."});
      return;
    }
    const initiatorAccount = account;
    const initiatorVault = activeVaultAddress;
    const initiatorSession = accountSessionRef.current;
    const lockKey = writeLockKey(initiatorVault, initiatorAccount);
    if (activeWritesRef.current.has(lockKey)) return;
    let amount: bigint;
    try {
      amount = parseExactDecimalInput(depositInput, 6);
    } catch (err) {
      setStatus({kind: "error", text: decodeEquityCarryError(err)});
      return;
    }
    if (amount < requiredMinDepositUsdc) {
      setStatus({
        kind: "error",
        text: isFirstDeposit
          ? `The vault's initial deposit minimum is ${fmtUsd(requiredMinDepositUsdc)} USDC (${fmtUsd(snap.minDepositUsdc)} USDC once seeded).`
          : `Minimum deposit is ${fmtUsd(requiredMinDepositUsdc)} USDC.`,
      });
      return;
    }
    if (amount > snap.userUsdcBalance) {
      setStatus({
        kind: "error",
        text: `Insufficient USDC balance in your wallet (available: ${fmtUsd(snap.userUsdcBalance)}).`,
      });
      return;
    }
    if (
      snap.tvlCapUsdc > 0n &&
      snap.activeNavUsdc !== null &&
      snap.activeNavUsdc + snap.pendingBatchUsdc + amount > snap.tvlCapUsdc
    ) {
      setStatus({
        kind: "error",
        text: `This deposit would exceed the vault capacity cap (${fmtUsd(snap.tvlCapUsdc)}).`,
      });
      return;
    }

    activeWritesRef.current.add(lockKey);
    try {
      if (snap.userUsdcAllowance < amount) {
        const approved = await sendTx("Approve USDC", () =>
          walletClient.writeContract({
            account: initiatorAccount,
            chain: EXPECTED_CHAIN,
            address: snap.usdcAddr,
            abi: ERC20_APPROVE_ABI,
            functionName: "approve",
            args: [initiatorVault, amount],
          }),
        );
        if (
          !approved ||
          initiatorAccount !== activeAccountRef.current ||
          initiatorVault !== activeVaultRef.current ||
          initiatorSession !== accountSessionRef.current
        ) {
          return;
        }
      }

      await sendTx(
        "Request Deposit",
        () =>
          walletClient.writeContract({
            account: initiatorAccount,
            chain: EXPECTED_CHAIN,
            address: initiatorVault,
            abi: EQUITY_CARRY_VAULT_ABI,
            functionName: "requestDeposit",
            args: [amount, initiatorAccount],
          }),
        async () => {
          if (publicClient && typeof publicClient.simulateContract === "function") {
            await publicClient.simulateContract({
              account: initiatorAccount,
              address: initiatorVault,
              abi: EQUITY_CARRY_VAULT_ABI,
              functionName: "requestDeposit",
              args: [amount, initiatorAccount],
            });
          }
        },
      );
    } finally {
      activeWritesRef.current.delete(lockKey);
    }
  };

  const handleCancelDeposit = async () => {
    if (!account || !snap || snap.userPendingDeposit === 0n) return;
    if (!walletClient) {
      setStatus({kind: "error", text: "Wallet signer is still initializing; retry in a moment."});
      return;
    }
    const initiatorAccount = account;
    const initiatorVault = activeVaultAddress;
    const lockKey = writeLockKey(initiatorVault, initiatorAccount);
    if (activeWritesRef.current.has(lockKey)) return;
    activeWritesRef.current.add(lockKey);
    try {
      await sendTx(
        "Cancel Pending Deposit",
        () =>
          walletClient.writeContract({
            account: initiatorAccount,
            chain: EXPECTED_CHAIN,
            address: initiatorVault,
            abi: EQUITY_CARRY_VAULT_ABI,
            functionName: "cancelDepositRequest",
          }),
        async () => {
          if (publicClient && typeof publicClient.simulateContract === "function") {
            await publicClient.simulateContract({
              account: initiatorAccount,
              address: initiatorVault,
              abi: EQUITY_CARRY_VAULT_ABI,
              functionName: "cancelDepositRequest",
            });
          }
        },
      );
    } finally {
      activeWritesRef.current.delete(lockKey);
    }
  };

  const handleRequestRedeem = async () => {
    if (!account || !snap) return;
    if (!walletClient) {
      setStatus({kind: "error", text: "Wallet signer is still initializing; retry in a moment."});
      return;
    }
    const initiatorAccount = account;
    const initiatorVault = activeVaultAddress;
    const lockKey = writeLockKey(initiatorVault, initiatorAccount);
    if (activeWritesRef.current.has(lockKey)) return;
    let shares: bigint;
    try {
      shares = parseExactDecimalInput(redeemInput, 18);
    } catch (err) {
      setStatus({kind: "error", text: decodeEquityCarryError(err)});
      return;
    }
    if (shares > snap.userShareBalance) {
      setStatus({
        kind: "error",
        text: `Amount exceeds your ${snap.symbol} balance (${fmtNum(snap.userShareBalance, 18, 4)} ${snap.symbol}).`,
      });
      return;
    }
    activeWritesRef.current.add(lockKey);
    try {
      await sendTx(
        "Request Withdrawal",
        () =>
          walletClient.writeContract({
            account: initiatorAccount,
            chain: EXPECTED_CHAIN,
            address: initiatorVault,
            abi: EQUITY_CARRY_VAULT_ABI,
            functionName: "requestRedeem",
            args: [shares],
          }),
        async () => {
          if (publicClient && typeof publicClient.simulateContract === "function") {
            await publicClient.simulateContract({
              account: initiatorAccount,
              address: initiatorVault,
              abi: EQUITY_CARRY_VAULT_ABI,
              functionName: "requestRedeem",
              args: [shares],
            });
          }
        },
      );
    } finally {
      activeWritesRef.current.delete(lockKey);
    }
  };

  const parseSlippageBps = (maxSlippageBps: number): bigint => {
    const rawSlip = parseExactDecimalInput(slippageBpsInput, 0);
    const maxCap = BigInt(Math.max(1, Math.min(maxSlippageBps, 200)));
    const minCap = maxCap < 10n ? 1n : 10n;
    if (rawSlip < minCap || rawSlip > maxCap) {
      throw new Error(`Slippage collar must be an integer between ${minCap.toString()} and ${maxCap.toString()} bps.`);
    }
    return rawSlip;
  };

  const handleExportDexSettle = async (stageOnly: boolean) => {
    if (!snap) return;
    const initiatorAccount = account;
    const initiatorVault = activeVaultAddress;
    const initiatorSession = accountSessionRef.current;
    exportAbortRef.current?.abort();
    const controller = new AbortController();
    exportAbortRef.current = controller;
    const isSameSession = () =>
      !controller.signal.aborted &&
      initiatorAccount === activeAccountRef.current &&
      initiatorVault === activeVaultRef.current &&
      initiatorSession === accountSessionRef.current;
    const label = "Quoting exact settlement";
    const opId = pushBusyOp(initiatorVault, initiatorAccount, "export", label);
    try {
      setStatus(null);
      let slipBps = parseSlippageBps(snap.maxSlippageBps);

      const computeSizing = (s: LiveVaultSnapshot) => {
        if (s.susdfrExitPriceWad <= 0n) {
          throw new Error("sUSDfr exit-value oracle is unavailable; settlement cannot execute on-chain.");
        }
        const deploy = (s.pendingBatchUsdc * (BPS - BigInt(s.minBufferBps))) / BPS;
        if (stageOnly) return {deploy, borrow: 0n};
        if (s.morphoCollateralUsdc === null || s.debtUsdc === null || s.availableMorphoUsdc === null) {
          throw new Error("Morpho collateral/debt state unavailable; use Stage Collateral Only (0% LTV) instead.");
        }
        const expectedSusdfrOut =
          s.susdfrQuoteInputUsdc === deploy
            ? s.bestSusdfrQuoteOut > 0n
              ? s.bestSusdfrQuoteOut
              : s.oracleSusdfrQuoteOut
            : 0n;
        const borrow = computeExpectedSettlementBorrow({
          deployUsdc: deploy,
          expectedSusdfrOut,
          susdfrExitPriceWad: s.susdfrExitPriceWad,
          existingCollateralUsdc: s.morphoCollateralUsdc,
          existingDebtUsdc: s.debtUsdc,
          availableMorphoUsdc: s.availableMorphoUsdc,
          targetLtvBps: s.targetLtvBps,
        });
        return {deploy, borrow};
      };

      let {deploy: deployUsdc, borrow: maxBorrow} = computeSizing(snap);
      if (deployUsdc <= 0n) {
        throw new Error("No deployable pending deposit USDC.");
      }
      if (!stageOnly && maxBorrow === 0n) {
        throw new Error(
          "Vault is already at or above target LTV (or Morpho available liquidity is zero); use Stage Collateral Only (0% LTV) instead.",
        );
      }
      if (deployUsdc > MAX_UI_QUOTE_USDC || maxBorrow > MAX_UI_QUOTE_USDC) {
        throw new Error("Pending trade size exceeds $100M single-trade UI quote cap; split via Safe CLI.");
      }

      let quoted = await fetchStateSnapshot({
        quoteSusdfrUsdc: deployUsdc,
        quoteTargetUsdc: maxBorrow > 0n ? maxBorrow : undefined,
        signal: controller.signal,
      });
      if (!isSameSession()) return;

      const updatedSizing = computeSizing(quoted);
      const mergeIntoCurrentAccount = (fresh: LiveVaultSnapshot) =>
        setSnapState((prevState) =>
          prevState.data && prevState.vault === initiatorVault
            ? {
                account: prevState.account,
                vault: prevState.vault,
                userDataPending: prevState.userDataPending,
                data: mergeVaultCoreFields(prevState.data, fresh),
              }
            : prevState,
        );
      const assertNoCowLock = (fresh: LiveVaultSnapshot) => {
        if (fresh.cowOrderStatus === "unknown") {
          throw new Error("CoW order escrow status could not be verified via RPC; refresh before executing.");
        }
        if (fresh.cowPendingCleanup) {
          throw new Error("Complete CoW escrow emergency cleanup via reconcileCowOrder(true) before executing.");
        }
        if (fresh.cowOrderActive) {
          throw new Error("Reconcile the active CoW order before executing.");
        }
      };
      if (quoted.cowOrderStatus === "unknown" || quoted.cowPendingCleanup || quoted.cowOrderActive) {
        mergeIntoCurrentAccount(quoted);
        assertNoCowLock(quoted);
      }
      if (updatedSizing.deploy !== deployUsdc || updatedSizing.borrow !== maxBorrow) {
        deployUsdc = updatedSizing.deploy;
        maxBorrow = updatedSizing.borrow;
        mergeIntoCurrentAccount(quoted);
        if (deployUsdc <= 0n) {
          throw new Error("Pending deposit batch changed to zero on-chain; state refreshed.");
        }
        if (!stageOnly && maxBorrow === 0n) {
          throw new Error(
            "Updated vault LTV headroom / Morpho liquidity is zero; state refreshed, use Stage Collateral Only (0% LTV).",
          );
        }
        if (deployUsdc > MAX_UI_QUOTE_USDC || maxBorrow > MAX_UI_QUOTE_USDC) {
          throw new Error("Pending trade size exceeds $100M single-trade UI quote cap; split via Safe CLI.");
        }
        quoted = await fetchStateSnapshot({
          quoteSusdfrUsdc: deployUsdc,
          quoteTargetUsdc: maxBorrow > 0n ? maxBorrow : undefined,
          signal: controller.signal,
        });
        if (!isSameSession()) return;
        const recheck = computeSizing(quoted);
        if (quoted.cowOrderStatus === "unknown" || quoted.cowPendingCleanup || quoted.cowOrderActive) {
          mergeIntoCurrentAccount(quoted);
          assertNoCowLock(quoted);
        }
        if (recheck.deploy !== deployUsdc || recheck.borrow !== maxBorrow) {
          mergeIntoCurrentAccount(quoted);
          throw new Error("Pending deposit batch or borrow headroom changed while quoting; state refreshed, retry export.");
        }
      }
      mergeIntoCurrentAccount(quoted);
      assertNoCowLock(quoted);
      // CRV-ECV-COW-FC3-03: Re-validate slippage collar against freshly quoted on-chain maxSlippageBps
      slipBps = parseSlippageBps(quoted.maxSlippageBps);
      if (
        quoted.susdfrQuoteInputUsdc !== deployUsdc ||
        (maxBorrow > 0n && quoted.targetQuoteInputUsdc !== maxBorrow)
      ) {
        throw new Error("Returned quote size did not match requested trade size.");
      }

      const minSusdfrOut = computeExactSusdfrFloor({
        exactBestQuoteOut: quoted.bestSusdfrQuoteOut,
        exactOracleQuoteOut: quoted.oracleSusdfrQuoteOut,
        slipBps,
      });
      const minTargetOut = stageOnly
        ? 0n
        : computeExactTargetFloor({
            borrowUsdc: maxBorrow,
            exactBestQuoteOut: quoted.bestTargetQuoteOut,
            targetPriceWad: quoted.targetPriceWad,
            targetDecimals: quoted.targetDecimals,
            slipBps,
          });
      const batch = buildDexSettleDepositSafeBatch({
        chainId: EXPECTED_CHAIN.id,
        vaultAddress: initiatorVault,
        expectedBatchUsdc: quoted.pendingBatchUsdc,
        maxBorrowUsdc: maxBorrow,
        minSusdfrOut,
        minTargetOut,
        susdfrRouteCount: quoted.susdfrRouteCount,
        targetRouteCount: quoted.targetRouteCount,
      });
      if (!isSameSession()) return;
      downloadJson(
        stageOnly
          ? `ecv-${quoted.symbol.toLowerCase()}-epoch-${quoted.currentDepositEpoch.toString()}-stage-0ltv.safe.json`
          : `ecv-${quoted.symbol.toLowerCase()}-epoch-${quoted.currentDepositEpoch.toString()}-dex-settle.safe.json`,
        batch,
      );
      setStatus({
        kind: "ok",
        text: "Safe Transaction Builder JSON downloaded with pinned expectedBatchUsdc and exact-size slippage collars.",
      });
    } catch (err) {
      if (isSameSession()) {
        setStatus({kind: "error", text: decodeEquityCarryError(err)});
      }
    } finally {
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null;
      }
      clearBusyOp(opId);
    }
  };

  const handleExportDexTranche = async () => {
    if (!snap) return;
    const initiatorAccount = account;
    const initiatorVault = activeVaultAddress;
    const initiatorSession = accountSessionRef.current;
    exportAbortRef.current?.abort();
    const controller = new AbortController();
    exportAbortRef.current = controller;
    const isSameSession = () =>
      !controller.signal.aborted &&
      initiatorAccount === activeAccountRef.current &&
      initiatorVault === activeVaultRef.current &&
      initiatorSession === accountSessionRef.current;
    const label = "Quoting exact tranche";
    const opId = pushBusyOp(initiatorVault, initiatorAccount, "export", label);
    try {
      setStatus(null);
      let slipBps = parseSlippageBps(snap.maxSlippageBps);
      const borrowUsdc = parseExactDecimalInput(trancheUsdcInput, 6);
      if (borrowUsdc > MAX_UI_QUOTE_USDC) {
        throw new Error("Tranche size exceeds $100M single-trade UI quote cap; split into smaller tranches.");
      }
      const quoted = await fetchStateSnapshot({quoteTargetUsdc: borrowUsdc, signal: controller.signal});
      if (!isSameSession()) return;
      setSnapState((prevState) =>
        prevState.data && prevState.vault === initiatorVault
          ? {
              account: prevState.account,
              vault: prevState.vault,
              userDataPending: prevState.userDataPending,
              data: mergeVaultCoreFields(prevState.data, quoted),
            }
          : prevState,
      );
      if (quoted.cowOrderStatus === "unknown") {
        throw new Error("CoW order escrow status could not be verified via RPC; refresh before executing.");
      }
      if (quoted.cowPendingCleanup) {
        throw new Error("Complete CoW escrow emergency cleanup via reconcileCowOrder(true) before executing.");
      }
      if (quoted.cowOrderActive) {
        throw new Error("Reconcile the active CoW order before executing.");
      }
      // CRV-ECV-COW-FC3-03: Re-validate slippage collar against freshly quoted on-chain maxSlippageBps
      slipBps = parseSlippageBps(quoted.maxSlippageBps);
      if (quoted.targetQuoteInputUsdc !== borrowUsdc) {
        throw new Error("Returned quote size did not match requested tranche size.");
      }
      const minTargetOut = computeExactTargetFloor({
        borrowUsdc,
        exactBestQuoteOut: quoted.bestTargetQuoteOut,
        targetPriceWad: quoted.targetPriceWad,
        targetDecimals: quoted.targetDecimals,
        slipBps,
      });
      const batch = buildDexTrancheSafeBatch({
        chainId: EXPECTED_CHAIN.id,
        vaultAddress: initiatorVault,
        borrowUsdc,
        minTargetOut,
        targetRouteCount: quoted.targetRouteCount,
      });
      if (!isSameSession()) return;
      downloadJson(`ecv-${quoted.symbol.toLowerCase()}-tranche-${trancheUsdcInput.trim()}usdc.safe.json`, batch);
      setStatus({
        kind: "ok",
        text: "DEX tranche Safe JSON downloaded with exact-size on-chain slippage floor.",
      });
    } catch (err) {
      if (isSameSession()) {
        setStatus({kind: "error", text: decodeEquityCarryError(err)});
      }
    } finally {
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null;
      }
      clearBusyOp(opId);
    }
  };

  const handleDirectTranche = async () => {
    if (!account || !snap) return;
    if (!walletClient) {
      setStatus({kind: "error", text: "Wallet signer is still initializing; retry in a moment."});
      return;
    }
    const initiatorAccount = account;
    const initiatorVault = activeVaultAddress;
    const initiatorSession = accountSessionRef.current;
    const lockKey = writeLockKey(initiatorVault, initiatorAccount);
    if (activeWritesRef.current.has(lockKey)) return;
    exportAbortRef.current?.abort();
    const controller = new AbortController();
    exportAbortRef.current = controller;
    const isSameSession = () =>
      !controller.signal.aborted &&
      initiatorAccount === activeAccountRef.current &&
      initiatorVault === activeVaultRef.current &&
      initiatorSession === accountSessionRef.current;
    const label = "Quoting exact tranche";
    let borrowUsdc: bigint;
    let minTargetOut: bigint;
    let quoted: LiveVaultSnapshot;
    activeWritesRef.current.add(lockKey);
    try {
      const quoteOpId = pushBusyOp(initiatorVault, initiatorAccount, "export", label);
      try {
        setStatus(null);
        let slipBps = parseSlippageBps(snap.maxSlippageBps);
        borrowUsdc = parseExactDecimalInput(trancheUsdcInput, 6);
        if (borrowUsdc > MAX_UI_QUOTE_USDC) {
          throw new Error("Tranche size exceeds $100M single-trade UI quote cap; split into smaller tranches.");
        }
        quoted = await fetchStateSnapshot({quoteTargetUsdc: borrowUsdc, signal: controller.signal});
        if (!isSameSession()) return;
        setSnapState((prevState) =>
          prevState.data && prevState.vault === initiatorVault
            ? {
                account: prevState.account,
                vault: prevState.vault,
                userDataPending: prevState.userDataPending,
                data: mergeVaultCoreFields(prevState.data, quoted),
              }
            : prevState,
        );
        if (quoted.cowOrderStatus === "unknown") {
          throw new Error("CoW order escrow status could not be verified via RPC; refresh before executing.");
        }
        if (quoted.cowPendingCleanup) {
          throw new Error("Complete CoW escrow emergency cleanup via reconcileCowOrder(true) before executing.");
        }
        if (quoted.cowOrderActive) {
          throw new Error("Reconcile the active CoW order before executing.");
        }
        slipBps = parseSlippageBps(quoted.maxSlippageBps);
        if (quoted.targetQuoteInputUsdc !== borrowUsdc) {
          throw new Error("Returned quote size did not match requested tranche size.");
        }
        minTargetOut = computeExactTargetFloor({
          borrowUsdc,
          exactBestQuoteOut: quoted.bestTargetQuoteOut,
          targetPriceWad: quoted.targetPriceWad,
          targetDecimals: quoted.targetDecimals,
          slipBps,
        });
      } catch (err) {
        if (isSameSession()) {
          setStatus({kind: "error", text: decodeEquityCarryError(err)});
        }
        return;
      } finally {
        if (exportAbortRef.current === controller) {
          exportAbortRef.current = null;
        }
        clearBusyOp(quoteOpId);
      }
      if (!isSameSession()) return;
      if (quoted.targetRouteCount < 1) {
        setStatus({kind: "error", text: "No active target DEX route registered on router."});
        return;
      }
      if (minTargetOut <= 0n) {
        setStatus({kind: "error", text: "Unable to compute positive slippage floor from exact-size quote/oracle."});
        return;
      }
      await sendTx(
        "Execute DEX Tranche",
        () =>
          walletClient.writeContract({
            account: initiatorAccount,
            chain: EXPECTED_CHAIN,
            address: initiatorVault,
            abi: EQUITY_CARRY_VAULT_ABI,
            functionName: "deployTargetTranche",
            args: [borrowUsdc, minTargetOut, [], []],
          }),
        async () => {
          if (publicClient && typeof publicClient.simulateContract === "function") {
            await publicClient.simulateContract({
              account: initiatorAccount,
              address: initiatorVault,
              abi: EQUITY_CARRY_VAULT_ABI,
              functionName: "deployTargetTranche",
              args: [borrowUsdc, minTargetOut, [], []],
            });
          }
        },
      );
    } finally {
      activeWritesRef.current.delete(lockKey);
    }
  };

  let parsedEnteredDepositUsdc = 0n;
  let depositInputHasValue = false;
  let depositFormatError: string | null = null;
  try {
    depositInputHasValue = depositInput.trim().length > 0;
    if (depositInputHasValue) {
      parsedEnteredDepositUsdc = parseExactDecimalInput(depositInput, 6);
    }
  } catch (err) {
    parsedEnteredDepositUsdc = 0n;
    depositFormatError = decodeEquityCarryError(err);
  }

  let parsedRedeemShares = 0n;
  let redeemInputHasValue = false;
  let redeemFormatError: string | null = null;
  try {
    redeemInputHasValue = redeemInput.trim().length > 0;
    if (redeemInputHasValue) {
      parsedRedeemShares = parseExactDecimalInput(redeemInput, 18);
    }
  } catch (err) {
    parsedRedeemShares = 0n;
    redeemFormatError = decodeEquityCarryError(err);
  }

  const discountHook =
    snap?.discountHook
      ? discountHookOverride &&
        discountHookOverride.vault === activeVaultAddress &&
        discountHookOverride.data.hookAddress.toLowerCase() === snap.discountHook.hookAddress.toLowerCase() &&
        discountHookOverride.blockTs >= (snap.blockTimestamp ?? 0n)
        ? discountHookOverride.data
        : snap.discountHook
      : null;

  // Monotonic telemetry merge into sibling `discountHookOverride` state slice + strict 9-field equality short-circuit:
  // stale quotes never overwrite newer state, and 12s leaky-bucket ticks never clone `snapState.data` or recompute vault memos.
  const mergeDiscountHookTelemetry = useCallback(
    (reqVault: Address, blockTs: bigint, patch: DiscountHookTelemetryPatch) => {
      const wm = discountHookWatermarkRef.current;
      if (wm.vault === reqVault && blockTs < wm.blockTs) {
        return;
      }
      const baseRef = snapDiscountHookRef.current;
      if (baseRef.vault !== reqVault || !baseRef.data || blockTs < baseRef.blockTs) {
        return;
      }
      if (wm.vault !== reqVault || blockTs > wm.blockTs) {
        discountHookWatermarkRef.current = {vault: reqVault, blockTs};
      }
      const baseData = baseRef.data;
      const baseBlockTs = baseRef.blockTs;
      setDiscountHookOverride((prev) => {
        const cur =
          prev &&
          prev.vault === reqVault &&
          prev.data.hookAddress.toLowerCase() === baseData.hookAddress.toLowerCase() &&
          prev.blockTs >= baseBlockTs
            ? prev.data
            : baseData;
        const authorized = patch.authorized ?? cur.authorized;
        const paused = patch.paused ?? cur.paused;
        const resaleEnabled = patch.resaleEnabled ?? cur.resaleEnabled;
        const sellDiscountBps = patch.sellDiscountBps ?? cur.sellDiscountBps;
        const resaleSpreadBps = patch.resaleSpreadBps ?? cur.resaleSpreadBps;
        const usdcAvailable = patch.usdcAvailable ?? cur.usdcAvailable;
        const sharesAvailable = patch.sharesAvailable ?? cur.sharesAvailable;
        const remainingDailyOutflowUsdc = patch.remainingDailyOutflowUsdc ?? cur.remainingDailyOutflowUsdc;
        const maxSingleSwapUsdc = patch.maxSingleSwapUsdc ?? cur.maxSingleSwapUsdc;

        if (
          authorized === cur.authorized &&
          paused === cur.paused &&
          resaleEnabled === cur.resaleEnabled &&
          sellDiscountBps === cur.sellDiscountBps &&
          resaleSpreadBps === cur.resaleSpreadBps &&
          usdcAvailable === cur.usdcAvailable &&
          sharesAvailable === cur.sharesAvailable &&
          remainingDailyOutflowUsdc === cur.remainingDailyOutflowUsdc &&
          maxSingleSwapUsdc === cur.maxSingleSwapUsdc
        ) {
          return prev;
        }

        return {
          vault: reqVault,
          blockTs,
          data: {
            ...cur,
            authorized,
            paused,
            resaleEnabled,
            sellDiscountBps,
            resaleSpreadBps,
            usdcAvailable,
            sharesAvailable,
            remainingDailyOutflowUsdc,
            maxSingleSwapUsdc,
          },
        };
      });
    },
    [],
  );

  const instantExitAvailableUsdc =
    snap &&
    discountHook &&
    discountHook.authorized &&
    !discountHook.paused &&
    snap.totalSupply > 0n &&
    snap.redeemStatus === 0 &&
    !snap.navUnavailable &&
    !snap.cowOrderActive &&
    !snap.cowPendingCleanup &&
    snap.cowOrderStatus !== "unknown" &&
    snap.creditHealthy
      ? discountHook.usdcAvailable < discountHook.remainingDailyOutflowUsdc
        ? discountHook.usdcAvailable
        : discountHook.remainingDailyOutflowUsdc
      : 0n;

  const belowMinWarning =
    snap && depositInputHasValue && parsedEnteredDepositUsdc > 0n && parsedEnteredDepositUsdc < requiredMinDepositUsdc
      ? isFirstDeposit
        ? `First deposit into this vault requires at least ${fmtUsd(requiredMinDepositUsdc)} USDC (${fmtUsd(snap.minDepositUsdc)} thereafter).`
        : `Minimum deposit is ${fmtUsd(requiredMinDepositUsdc)} USDC.`
      : null;

  const exceedsBalanceWarning =
    snap && account && !userDataPending && parsedEnteredDepositUsdc > 0n && parsedEnteredDepositUsdc > snap.userUsdcBalance
      ? `Exceeds your wallet balance (${fmtUsd(snap.userUsdcBalance)} available).`
      : null;

  const exceedsTvlCapWarning =
    snap &&
    snap.tvlCapUsdc > 0n &&
    snap.activeNavUsdc !== null &&
    parsedEnteredDepositUsdc > 0n &&
    snap.activeNavUsdc + snap.pendingBatchUsdc + parsedEnteredDepositUsdc > snap.tvlCapUsdc
      ? `Exceeds remaining vault capacity (cap ${fmtUsd(snap.tvlCapUsdc)}).`
      : null;

  const depositInlineHint = depositFormatError ?? belowMinWarning ?? exceedsBalanceWarning ?? exceedsTvlCapWarning;

  const exceedsShareBalanceWarning =
    snap && account && !userDataPending && parsedRedeemShares > 0n && parsedRedeemShares > snap.userShareBalance
      ? `Exceeds your wallet balance (${fmtNum(snap.userShareBalance, 18, 4)} ${snap.symbol} available).`
      : null;

  const redeemInlineHint = redeemFormatError ?? exceedsShareBalanceWarning;

  const equityDeployment = useMemo(
    () =>
      snap
        ? evaluateEquityDeploymentState({
            availableMorphoUsdc: snap.availableMorphoUsdc,
            morphoCollateralUsdc: snap.morphoCollateralUsdc,
            debtUsdc: snap.debtUsdc,
            ltvBps: snap.ltvBps,
            borrowRateBps: snap.borrowRateBps,
            targetLtvBps: snap.targetLtvBps,
            minBufferBps: snap.minBufferBps,
            maxOpenBorrowRateBps: snap.maxOpenBorrowRateBps,
            enteredDepositUsdc: parsedEnteredDepositUsdc,
          })
        : null,
    [snap, parsedEnteredDepositUsdc],
  );

  const hasOpenDebt = snap !== null && snap.debtUsdc !== null && snap.debtUsdc > 0n;
  const depositsCurrentlyOpen =
    snap !== null && !snap.depositsPaused && snap.vaultKycAllowed && snap.creditHealthy && !snap.navUnavailable;
  const cowOrderFillUnknown = snap !== null && snap.cowOrderActive && snap.cowOrderFilledSell === null;
  const cowOrderFilled =
    snap !== null &&
    snap.cowOrderActive &&
    snap.cowOrderFilledSell !== null &&
    snap.cowOrderTotalSell > 0n &&
    snap.cowOrderFilledSell >= snap.cowOrderTotalSell;
  const cowOrderExpired =
    snap !== null &&
    snap.cowOrderActive &&
    snap.cowOrderValidTo !== null &&
    snap.blockTimestamp !== null &&
    snap.blockTimestamp > snap.cowOrderValidTo;

  const vaultStatusPill = !snap || !equityDeployment
    ? error
      ? {label: "Unavailable", tone: "border border-danger/30 bg-danger-faint text-danger"}
      : {label: "Loading...", tone: "border border-line bg-surface text-ink-faint"}
    : snap.depositsPaused
      ? {label: "Deposits Paused", tone: "border border-warn/30 bg-warn-faint text-warn"}
      : !snap.vaultKycAllowed
        ? {label: "Vault Onboarding", tone: "border border-warn/30 bg-warn-faint text-warn"}
        : !snap.creditHealthy
          ? {label: "Credit Protection Active", tone: "border border-danger/30 bg-danger-faint text-danger"}
          : snap.navUnavailable
            ? {label: "Pricing Updating", tone: "border border-warn/30 bg-warn-faint text-warn"}
            : equityDeployment.status === "rate_capped"
              ? {
                  label: hasOpenDebt ? "Rate Protection Active" : "Earning Credit Yield",
                  tone: "border border-warn/30 bg-warn-faint text-warn",
                }
              : equityDeployment.status === "awaiting_borrow"
                ? {
                    label:
                      snap.totalSupply === 0n && (snap.morphoCollateralUsdc ?? 0n) === 0n
                        ? "Open · Credit First"
                        : "Earning Credit Yield",
                    tone: "border border-accent/30 bg-accent-faint text-accent",
                  }
                : equityDeployment.status === "ready_for_equity"
                  ? {label: "Credit Active · Equity Pending", tone: "border border-accent/30 bg-accent-faint text-accent"}
                  : equityDeployment.status === "partially_deployed"
                    ? {label: "Credit + Partial Equity", tone: "border border-accent/30 bg-accent-faint text-accent"}
                    : equityDeployment.status === "active"
                      ? {label: "Active · Credit + Equity", tone: "border border-ok/30 bg-ok-faint text-ok"}
                      : depositsCurrentlyOpen
                        ? {label: "Open for Deposits", tone: "border border-ok/30 bg-ok-faint text-ok"}
                        : {label: "Deposits Restricted", tone: "border border-warn/30 bg-warn-faint text-warn"};

  const redeemStatusLabel = !snap
    ? error
      ? "Unavailable"
      : "Loading..."
    : snap.redeemStatus === 0
      ? "Open (Quarterly)"
      : snap.redeemStatus === 1
        ? "Unwinding"
        : "Ready to Claim";

  const needsApproval = Boolean(snap && parsedEnteredDepositUsdc > 0n && snap.userUsdcAllowance < parsedEnteredDepositUsdc);

  const depositButtonLabel =
    busy === "Approve USDC" || busy === "Request Deposit"
      ? `${busy}...`
      : !account
        ? "Connect Wallet to Deposit"
        : wrongChain
          ? `Switch to ${EXPECTED_CHAIN.name}`
          : !snap
            ? error
              ? "Vault Data Unavailable"
              : "Loading Vault..."
            : userDataPending
              ? "Loading Wallet..."
              : !snap.vaultKycAllowed
                ? "Vault Onboarding Pending"
                : !snap.userDepositEligible
                  ? snap.allowlistEnabled
                    ? "Wallet Not Allowlisted"
                    : "Wallet Restricted"
                  : snap.depositsPaused
                    ? "Deposits Paused"
                    : !snap.creditHealthy
                      ? "Deposits Temporarily Paused"
                      : snap.navUnavailable
                        ? "Price Feed Updating..."
                        : needsApproval
                          ? "Approve & Deposit USDC"
                          : "Deposit USDC";

  const userUnclaimedShares = useMemo(
    () => (snap ? snap.claimableDeposits.reduce((acc, item) => acc + item.shares, 0n) : 0n),
    [snap],
  );
  const userClaimableRedeemUsdc = useMemo(
    () => (snap ? snap.claimableRedeems.reduce((acc, item) => acc + item.usdcOut, 0n) : 0n),
    [snap],
  );
  const userTotalShares = snap ? snap.userShareBalance + userUnclaimedShares : 0n;

  const userShareValueUsdc =
    snap && userTotalShares > 0n && snap.navPerShareWad !== null
      ? (userTotalShares * snap.navPerShareWad) / 10n ** 30n
      : null;
  const userPendingRedeemValueUsdc =
    snap && snap.userPendingRedeemShares > 0n && snap.navPerShareWad !== null
      ? (snap.userPendingRedeemShares * snap.navPerShareWad) / 10n ** 30n
      : null;

  const portfolio = useMemo(
    () =>
      snap
        ? computePortfolioBreakdown({
            totalSupply: snap.totalSupply,
            userWalletShares: snap.userShareBalance,
            userUnclaimedShares,
            trackedSusdfrShares: snap.trackedSusdfrShares,
            trackedIdleUsdfr: snap.trackedIdleUsdfr,
            morphoCollateralUsdc: snap.morphoCollateralUsdc,
            susdfrExitPriceWad: snap.susdfrExitPriceWad,
            debtUsdc: snap.debtUsdc,
            trackedTargetBalance: snap.trackedTargetBalance,
            targetPriceWad: snap.targetPriceWad,
            targetDecimals: snap.targetDecimals,
            activeIdleUsdc: snap.activeIdleUsdc,
            activeNavUsdc: snap.activeNavUsdc,
            navPerShareWad: snap.navPerShareWad,
          })
        : null,
    [snap, userUnclaimedShares],
  );

  const effectivePortfolioView: "user" | "vault" =
    portfolioScope === "user" && portfolio?.user
      ? "user"
      : portfolioScope === "vault"
        ? "vault"
        : portfolio?.user
          ? "user"
          : "vault";
  const displayedPortfolio =
    portfolio ? (effectivePortfolioView === "user" && portfolio.user ? portfolio.user : portfolio.vault) : null;

  const operatorVisible = showOperatorTools || operatorQueryEnabled || Boolean(snap?.userHasOperator);

  const displaySymbol = snap?.symbol ?? activeVaultOption.symbol;
  const displayIndex =
    displaySymbol === "frSPY"
      ? "S&P 500"
      : displaySymbol === "frQQQ"
        ? "Nasdaq-100"
        : activeVaultOption.indexName;
  const displayTicker =
    displaySymbol === "frSPY" ? "SPY" : displaySymbol === "frQQQ" ? "QQQ" : activeVaultOption.underlyingTicker;
  const displayTargetToken =
    displaySymbol === "frSPY" ? "SPYx" : displaySymbol === "frQQQ" ? "QQQx" : `${displayTicker}x`;

  const netCarry = useMemo(
    () =>
      snap
        ? computeNetEquityCarryApy({
            susdfrNetApyBps: snap.susdfrNetApyBps,
            borrowRateBps: snap.borrowRateBps,
            ltvBps: snap.ltvBps,
            debtUsdc: snap.debtUsdc,
            targetLtvBps: snap.targetLtvBps,
            minBufferBps: snap.minBufferBps,
            maxOpenBorrowRateBps: snap.maxOpenBorrowRateBps,
            managementFeeBps: snap.managementFeeBps,
            performanceFeeBps: snap.performanceFeeBps,
          })
        : null,
    [snap],
  );

  const deployedBps = snap ? 10_000 - snap.minBufferBps : 9_800;
  const deployedPct = fmtPctCleanBps(deployedBps);
  const bufferPct = fmtPctCleanBps(snap ? snap.minBufferBps : 200);
  const targetExposurePctNum = snap ? ((10_000 - snap.minBufferBps) * snap.targetLtvBps) / 1_000_000 : 68.6;
  const equityExposurePctNum = netCarry ? netCarry.equityExposureBps / 100 : targetExposurePctNum;
  const equityExposurePctLabel = `${equityExposurePctNum.toFixed(1)}%`;
  const targetExposurePctLabel = `${targetExposurePctNum.toFixed(1)}%`;
  const sampleCollateralUsd = Math.round((deployedBps / 10_000) * 10_000);
  const sampleBufferUsd = 10_000 - sampleCollateralUsd;
  const sampleTargetEquityUsd = Math.round((targetExposurePctNum / 100) * 10_000);
  const liveLtvDisplayPct = netCarry
    ? `${(netCarry.effectiveLtvBps / 100).toFixed(0)}%`
    : snap
      ? `${(snap.targetLtvBps / 100).toFixed(0)}%`
      : "70%";
  const targetLtvDisplayPct = snap ? `${(snap.targetLtvBps / 100).toFixed(0)}%` : "70%";
  const maxBorrowRateLabel = snap && snap.maxOpenBorrowRateBps > 0 ? fmtPctBps(snap.maxOpenBorrowRateBps) : "10.00%";

  const isStage1SlippageWaiting =
    snap !== null &&
    !snap.cowOrderActive &&
    !snap.cowPendingCleanup &&
    (snap.debtUsdc === null || snap.debtUsdc === 0n) &&
    snap.trackedTargetBalance === 0n &&
    equityDeployment?.status === "ready_for_equity";

  const isStage1NoEquityHero =
    snap !== null &&
    snap.totalSupply > 0n &&
    snap.trackedTargetBalance === 0n &&
    (equityDeployment?.status === "ready_for_equity" || equityDeployment?.status === "awaiting_borrow");

  const handleVaultTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    const count = vaultOptions.length;
    if (count <= 1) return;
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % count;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + count) % count;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = count - 1;
    if (nextIdx !== null) {
      e.preventDefault();
      const targetOpt = vaultOptions[nextIdx];
      if (targetOpt) {
        setSelectedVaultAddress(targetOpt.address);
        tabRefs.current[nextIdx]?.focus();
      }
    }
  };

  return (
    <div className="operate space-y-6">
      {/* Top Bar: Vault Selector + Wallet Connect */}
      <div className="op-toolbar flex flex-wrap items-center justify-between gap-4 px-4 py-3">
        {vaultOptions.length > 1 ? (
          <div
            role="tablist"
            aria-label="Select Equity-Carry Vault"
            className="inline-flex flex-wrap gap-1 rounded-card border border-line bg-surface p-1"
          >
            {vaultOptions.map((opt, idx) => {
              const selected = opt.address.toLowerCase() === activeVaultAddress.toLowerCase();
              return (
                <button
                  key={opt.address}
                  ref={(el) => {
                    tabRefs.current[idx] = el;
                  }}
                  id={`ecv-tab-${opt.id}`}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-controls="ecv-vault-tabpanel"
                  tabIndex={selected ? 0 : -1}
                  onClick={() => setSelectedVaultAddress(opt.address)}
                  onKeyDown={(e) => handleVaultTabKeyDown(e, idx)}
                  className={`min-h-[38px] rounded-[8px] px-4 py-1.5 text-left transition-colors ${
                    selected
                      ? "bg-navy text-on-navy shadow-2xs"
                      : "text-ink-muted hover:bg-raised hover:text-ink"
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold">{opt.symbol}</span>
                    <span className={`text-xs ${selected ? "text-on-navy-muted" : "text-ink-faint"}`}>
                      {opt.indexName}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="flex items-center gap-3">
            <span className="rounded-pill bg-navy px-3 py-1 text-xs font-semibold text-on-navy">
              {displaySymbol}
            </span>
            <span className="text-sm font-medium text-ink-muted">{displayIndex} Equity-Carry Vault</span>
          </div>
        )}

        <ConnectControl />
      </div>

      <div
        id="ecv-vault-tabpanel"
        role={vaultOptions.length > 1 ? "tabpanel" : undefined}
        aria-labelledby={vaultOptions.length > 1 ? `ecv-tab-${activeVaultOption.id}` : undefined}
        className="space-y-6"
      >
        {/* Plain-English Hero Yield & Equity Exposure Callout + Step-by-Step Walkthrough */}
        <section className="panel border-line-strong bg-raised p-6 sm:p-7">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="running-head text-accent">
              Get Paid to Own {displayIndex} ({displaySymbol})
            </p>
            <span className={`rounded-pill px-3 py-1 text-xs font-semibold ${vaultStatusPill.tone}`}>
              {vaultStatusPill.label}
            </span>
          </div>

          {/* Prominent Net Yield Headline */}
          <div className="mt-4">
            {netCarry !== null ? (
              isStage1NoEquityHero ? (
                <h2 className="display text-2xl sm:text-[32px]">
                  Vault <code className="font-mono text-[0.82em] font-semibold">sUSDfr</code> collateral currently earns{" "}
                  <span className="tnum text-ok">{fmtPctBps(netCarry.susdfrNetApyBps)} APY</span>
                  {netCarry.netCarryApyBps > 0 ? (
                    <>
                      {" "}
                      <span className="text-ink-muted">
                        (targeting <span className="tnum text-ink">{fmtPctBps(netCarry.netCarryApyBps)} APY</span> net
                        carry once {displayTicker} deploys)
                      </span>
                    </>
                  ) : null}
                </h2>
              ) : netCarry.equityExposureBps > 0 ? (
                netCarry.netCarryApyBps > 0 ? (
                  <h2 className="display text-2xl sm:text-[32px]">
                    The vault currently pays depositors{" "}
                    <span className="tnum text-ok">{fmtPctBps(netCarry.netCarryApyBps)} APY</span> to hold{" "}
                    {displayTicker}
                  </h2>
                ) : (
                  <h2 className="display text-2xl sm:text-[32px]">
                    Current net carry is{" "}
                    <span className="tnum text-warn">{fmtPctBps(netCarry.netCarryApyBps)} APY</span> while holding{" "}
                    {displayTicker}
                  </h2>
                )
              ) : (
                <h2 className="display text-2xl sm:text-[32px]">
                  The vault currently earns{" "}
                  <span className={`tnum ${netCarry.netCarryApyBps <= 0 ? "text-warn" : "text-ok"}`}>
                    {fmtPctBps(netCarry.netCarryApyBps)} APY
                  </span>{" "}
                  in private credit while borrow rates normalize
                </h2>
              )
            ) : (
              <h2 className="display text-2xl sm:text-[32px]">
                {displaySymbol}: Get paid private-credit yield to hold {displayTicker}
              </h2>
            )}
          </div>

          {/* Equity Exposure Highlight Strip */}
          <div className="mt-5 grid gap-4 sm:grid-cols-2">
            <div className="rounded-card border border-line bg-surface p-4">
              <div className="running-head text-accent">{displayTicker} Price Exposure</div>
              <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="tnum text-2xl font-bold text-ink sm:text-3xl">
                  {isStage1NoEquityHero ? `Target ${equityExposurePctLabel}` : equityExposurePctLabel}
                </span>
                <span className="text-sm font-medium text-ink-muted">
                  {isStage1NoEquityHero ? "(0.0% deployed right now)" : "of your USDC value"}
                </span>
              </div>
              <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">
                {netCarry && netCarry.equityExposureBps === 0
                  ? `Equity leverage is paused while borrow rates exceed the ${maxBorrowRateLabel} cap; 0% ${displayTicker} exposure until rates normalize.`
                  : isStage1NoEquityHero && snap
                    ? equityDeployment?.status === "awaiting_borrow"
                      ? `Target ${equityExposurePctLabel} ${displayTicker} exposure (0.0% deployed right now while awaiting Morpho Blue borrow liquidity). Your ${deployedPct}% collateral already earns private-credit yield.`
                      : `Target ${equityExposurePctLabel} ${displayTicker} exposure (0.0% deployed right now while the ${fmtPctBps(snap.maxSlippageBps)} slippage shield waits for tight ${displayTargetToken} liquidity). Your ${deployedPct}% collateral already earns private-credit yield.`
                    : `For every $10,000 deposited, ~$${INT_FMT.format(sampleTargetEquityUsd)} tracks ${displayTicker} (${displayIndex}) while $${INT_FMT.format(sampleCollateralUsd)} earns private-credit yield.`}
              </p>
            </div>

            <div className="rounded-card border border-line bg-surface p-4">
              <div className="running-head text-ink-faint">Live Yield Breakdown (Variable)</div>
              <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span
                  className={`tnum text-2xl font-bold sm:text-3xl ${
                    netCarry !== null && netCarry.netCarryApyBps <= 0 ? "text-warn" : "text-ok"
                  }`}
                >
                  {netCarry !== null ? `${fmtPctBps(netCarry.netCarryApyBps)} APY` : "—"}
                </span>
                <span className="text-xs font-medium text-ink-faint">
                  {netCarry?.isProjectedAtTargetLtv ? `at ${liveLtvDisplayPct} target LTV` : "at current LTV"}
                </span>
              </div>
              <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">
                {netCarry !== null
                  ? `Credit yield (${fmtPctBps(netCarry.susdfrNetApyBps)}) minus borrow cost (${fmtPctBps(netCarry.borrowRateBps)} APR) and vault fees (${fmtPctBps(netCarry.managementFeeBps)} mgmt · ${fmtPctBps(netCarry.performanceFeeBps)} perf above HWM). Equity returns are separate and variable.`
                  : "Credit yield minus borrow cost and vault fees. Variable rate; equity returns are separate and not guaranteed."}
              </p>
            </div>
          </div>

          {/* Plain-English Step-by-Step Behind the Scenes */}
          <div className="mt-6 border-t border-line pt-5">
            <div className="running-head text-ink-faint">
              What happens behind the scenes (example: $10,000 USDC deposit at {targetLtvDisplayPct} target LTV)
            </div>
            <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-card border border-line bg-card p-3.5">
                <div className="tnum text-xs font-semibold text-ink">
                  1. Earn private-credit yield (${INT_FMT.format(sampleCollateralUsd)})
                </div>
                <p className="mt-1 text-xs leading-relaxed text-ink-muted">
                  {deployedPct}% of your USDC enters Forest Road&apos;s yield-bearing private-credit vault
                  {netCarry ? ` (${fmtPctBps(netCarry.susdfrNetApyBps)} APY)` : ""}, keeping {bufferPct}% ($
                  {INT_FMT.format(sampleBufferUsd)}) as a cash buffer.
                </p>
              </div>
              <div className="rounded-card border border-line bg-card p-3.5">
                <div className="tnum text-xs font-semibold text-ink">
                  2. Borrow conservatively (${INT_FMT.format(sampleTargetEquityUsd)})
                </div>
                <p className="mt-1 text-xs leading-relaxed text-ink-muted">
                  The vault uses that credit position as collateral to borrow USDC at low cost
                  {netCarry ? ` (${fmtPctBps(netCarry.borrowRateBps)} APR today, ${targetLtvDisplayPct} target LTV)` : ""}{" "}
                  — never opening new debt above {maxBorrowRateLabel}.
                </p>
              </div>
              <div className="rounded-card border border-line bg-card p-3.5">
                <div className="tnum text-xs font-semibold text-ink">
                  3. Buy {displayTicker} automatically ({targetExposurePctLabel})
                </div>
                <p className="mt-1 text-xs leading-relaxed text-ink-muted">
                  Borrowed USDC buys tokenized {displayTicker} ({displayIndex}) automatically via best-execution routing
                  and TWAP slicing inside the on-chain slippage shield.
                </p>
              </div>
              <div className="rounded-card border border-line bg-card p-3.5">
                <div className="text-xs font-semibold text-ink">4. Keep the spread + {displayTicker} upside</div>
                <p className="mt-1 text-xs leading-relaxed text-ink-muted">
                  Whenever credit yield beats borrowing cost, the net surplus
                  {netCarry && netCarry.netCarryApyBps > 0 ? ` (~${fmtPctBps(netCarry.netCarryApyBps)} APY)` : ""} grows
                  your share value alongside {targetExposurePctLabel} {displayTicker} exposure.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Actionable Status Banners (only shown when relevant) */}
        {wrongChain && (
          <div
            role="status"
            aria-live="polite"
            className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-warn/30 bg-warn-faint px-4 py-3 text-sm text-warn"
          >
            <span>Switch your wallet to {EXPECTED_CHAIN.name} to deposit or withdraw.</span>
            <button
              type="button"
              disabled={switchingChain}
              onClick={() => switchChain({chainId: EXPECTED_CHAIN.id})}
              className="op-action min-h-[36px] px-4 py-1.5 text-xs"
            >
              {switchingChain ? "Switching..." : `Switch to ${EXPECTED_CHAIN.name}`}
            </button>
          </div>
        )}

        {snap && snap.depositsPaused && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-card border border-warn/30 bg-warn-faint px-4 py-3 text-sm text-warn"
          >
            <strong>Deposits are currently paused.</strong> Existing vault positions continue to be managed on-chain,
            and cancellations and claims remain open.
          </div>
        )}

        {snap && !snap.vaultKycAllowed && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-card border border-warn/30 bg-warn-faint px-4 py-3 text-sm text-warn"
          >
            Vault onboarding is being finalized. New deposits will unlock shortly; cancellations and claims remain open.
          </div>
        )}

        {snap?.navUnavailable && (!snap.morphoHealthUnavailable || snap.targetPriceWad === 0n) && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-card border border-warn/30 bg-warn-faint px-4 py-3 text-sm text-warn"
          >
            Market price feeds are temporarily updating. New deposits pause automatically until live pricing resumes.
          </div>
        )}

        {snap?.morphoHealthUnavailable && (
          <div
            role="alert"
            aria-live="assertive"
            className="rounded-card border border-danger/30 bg-danger-faint px-4 py-3 text-sm text-danger"
          >
            Credit pricing is temporarily unavailable; new deposits pause automatically while withdrawals and
            cancellations remain protected.
          </div>
        )}

        {snap && equityDeployment?.status === "rate_capped" && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-card border border-warn/30 bg-warn-faint px-4 py-3 text-sm text-warn"
          >
            <strong>Rate protection active ({fmtPctBps(snap.maxOpenBorrowRateBps)} borrow cap):</strong>{" "}
            {depositsCurrentlyOpen
              ? "deposits remain open and immediately earn private-credit yield."
              : "deposits are currently paused; existing capital continues earning private-credit yield."}{" "}
            {hasOpenDebt
              ? "Existing equity leverage automatically scales down while borrow rates stay above the cap."
              : "The equity leg will deploy automatically once borrow rates drop below the cap."}
          </div>
        )}

        {snap && equityDeployment?.status === "awaiting_borrow" && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-card border border-accent/30 bg-accent-faint px-4 py-3 text-sm text-ink"
          >
            <strong>Earning credit yield first:</strong>{" "}
            {depositsCurrentlyOpen
              ? "settled deposits immediately earn institutional private-credit yield while waiting for low-cost borrow liquidity to open the equity leg."
              : "existing deposits continue earning institutional private-credit yield while waiting for borrow liquidity."}
          </div>
        )}

        {isStage1SlippageWaiting && snap && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-card border border-accent/30 bg-accent-faint px-4 py-3 text-sm text-ink"
            data-testid="ecv-slippage-shield-banner"
          >
            <strong>Stage 1 active · Waiting for tight {displayTargetToken} liquidity:</strong> Your capital is already
            earning private-credit yield{netCarry ? ` (${fmtPctBps(netCarry.susdfrNetApyBps)} APY)` : ""} in{" "}
            <code className="font-mono text-xs text-ink">sUSDfr</code> with <strong>$0.00 borrowed</strong>. The vault
            has not bought {displayTargetToken} yet until live DEX or CoW Protocol quotes clear the{" "}
            <strong>{fmtPctBps(snap.maxSlippageBps)} slippage shield</strong>
            {snap.targetPriceWad > 0n ? ` vs the ${fmtUsdWad(snap.targetPriceWad, 2)} oracle` : ""} (use{" "}
            <em>Get Current Quote</em> below to check live spreads). Our 24/7 keeper re-checks every 15 minutes and buys
            automatically as soon as spreads tighten.
          </div>
        )}

        {snap && !snap.cowOrderActive && equityDeployment?.status === "partially_deployed" && snap.trackedTargetBalance > 0n && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-card border border-accent/30 bg-accent-faint px-4 py-3 text-sm text-ink"
          >
            <strong>Partial {displayTicker} allocation active:</strong> The vault is earning credit yield and holding{" "}
            {displayTargetToken}, while probing DEX and CoW Protocol liquidity every 15 minutes to buy the remaining
            target sleeve within the {fmtPctBps(snap.maxSlippageBps)} slippage shield.
          </div>
        )}

        {snap?.cowOrderActive && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-card border border-accent/30 bg-accent-faint px-4 py-3 text-sm text-ink"
          >
            <strong>Automated execution in progress:</strong>{" "}
            {cowOrderFilled
              ? "an institutional order has filled and is awaiting automated reconciliation."
              : cowOrderExpired
                ? "an institutional order has expired and is awaiting automated reconciliation."
                : snap.cowOrderIsBuy
                  ? "an institutional buy order is currently filling."
                  : "an institutional unwind sell order is currently filling."}{" "}
            {depositsCurrentlyOpen
              ? "New deposit requests and cancellations remain open while settlement completes."
              : "Pending deposit cancellations and claims remain open while settlement completes."}
          </div>
        )}

        {error && (
          <div
            role="alert"
            aria-live="assertive"
            className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-danger/30 bg-danger-faint px-4 py-3 text-sm text-danger"
          >
            <span>Unable to load vault data: {error}</span>
            <button
              type="button"
              onClick={() => void refresh()}
              className="rounded-pill border border-danger/40 bg-raised px-3.5 py-1 text-xs font-semibold text-danger transition-colors hover:bg-danger/10"
            >
              Retry
            </button>
          </div>
        )}

        {status && (
          <div
            role={status.kind === "error" ? "alert" : "status"}
            aria-live={status.kind === "error" ? "assertive" : "polite"}
            className={`rounded-card border px-4 py-3 text-sm ${
              status.kind === "ok"
                ? "border-ok/30 bg-ok-faint text-ok"
                : "border-danger/30 bg-danger-faint text-danger"
            }`}
          >
            {status.text}
          </div>
        )}

        {/* Clean 3-Metric Summary */}
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="panel p-5">
            <div className="text-xs font-medium text-ink-faint">Total Vault Value</div>
            <div className="tnum mt-1.5 text-2xl font-semibold text-ink">
              {snap ? fmtUsdOrUpdating(snap.activeNavUsdc) : "—"}
            </div>
            <div className="tnum mt-1 text-xs text-ink-faint">
              Capacity: {snap ? (snap.tvlCapUsdc === 0n ? "Uncapped" : fmtUsdCompact(snap.tvlCapUsdc)) : "—"}
              {snap && snap.pendingBatchUsdc > 0n ? ` · ${fmtUsd(snap.pendingBatchUsdc)} queued` : ""}
            </div>
          </div>

          <div className="panel p-5">
            <div className="text-xs font-medium text-ink-faint">{displaySymbol} Share Price</div>
            <div className="tnum mt-1.5 text-2xl font-semibold text-ink">
              {snap
                ? snap.navPerShareWad !== null
                  ? fmtUsdWad(snap.navPerShareWad, 4)
                  : "Updating..."
                : "—"}
            </div>
            <div className="tnum mt-1 text-xs text-ink-faint">
              {displayTicker} reference price:{" "}
              {snap && snap.targetPriceWad > 0n ? fmtUsdWad(snap.targetPriceWad, 2) : "—"}
            </div>
          </div>

          <div className="panel p-5">
            <div className="text-xs font-medium text-ink-faint">Your Position</div>
            <div className="tnum mt-1.5 text-2xl font-semibold text-ink">
              {account && snap
                ? userDataPending
                  ? "Loading..."
                  : (userTotalShares > 0n || snap.userPendingRedeemShares > 0n) && snap.navPerShareWad === null
                    ? "Updating..."
                    : fmtUsd(
                        (userShareValueUsdc ?? 0n) +
                          (userPendingRedeemValueUsdc ?? 0n) +
                          snap.userPendingDeposit +
                          userClaimableRedeemUsdc,
                      )
                : "—"}
            </div>
            <div className="tnum mt-1 text-xs text-ink-faint">
              {account && snap
                ? userDataPending
                  ? "Fetching wallet balances..."
                  : (() => {
                      const parts: string[] = [];
                      if (userTotalShares > 0n) {
                        parts.push(
                          `${fmtNum(userTotalShares, 18, 4)} ${displaySymbol}${
                            userUnclaimedShares > 0n && snap.userShareBalance === 0n ? " (active in vault)" : ""
                          }`,
                        );
                      }
                      if (snap.userPendingDeposit > 0n) {
                        parts.push(`+${fmtUsd(snap.userPendingDeposit)} queued`);
                      }
                      if (snap.userPendingRedeemShares > 0n) {
                        parts.push(`${fmtNum(snap.userPendingRedeemShares, 18, 4)} ${displaySymbol} withdrawing`);
                      }
                      if (userClaimableRedeemUsdc > 0n) {
                        parts.push(`${fmtUsd(userClaimableRedeemUsdc)} claimable`);
                      }
                      return parts.length > 0 ? parts.join(" · ") : "No active deposit yet";
                    })()
                : "Connect wallet to view"}
            </div>
          </div>
        </div>

        {/* Live Portfolio Breakdown: Exact Underlying Holdings (sUSDfr, Borrowed USDC, QQQx/SPYx, Cash Buffer) */}
        {snap && displayedPortfolio && (
          <section className="panel p-6" data-testid="ecv-portfolio-view">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-ink">Live Portfolio Breakdown</h3>
                <p className="tnum mt-0.5 text-xs text-ink-faint">
                  {effectivePortfolioView === "user" && portfolio?.user
                    ? `Your pro-rata underlying holdings (${
                        portfolio.user.ownershipBps === 0 && portfolio.user.totalShares > 0n
                          ? "<0.01%"
                          : fmtPctBps(portfolio.user.ownershipBps)
                      } of ${displaySymbol} · ${fmtNum(portfolio.user.totalShares, 18, 4)} ${displaySymbol}${
                        snap.claimScanMeta.depHasOlderEpochs ? " · recent epochs" : ""
                      })`
                    : `Exact on-chain assets & debt held inside ${displaySymbol}`}
                </p>
              </div>
              <div
                role="group"
                aria-label="Portfolio breakdown scope"
                className="inline-flex rounded-card border border-line bg-surface p-0.5 text-xs"
              >
                <button
                  type="button"
                  aria-pressed={effectivePortfolioView === "user"}
                  disabled={!portfolio?.user}
                  onClick={() => setPortfolioScope("user")}
                  className={`min-h-[32px] rounded-[8px] px-3 py-1 font-medium transition-colors ${
                    effectivePortfolioView === "user"
                      ? "bg-navy text-on-navy"
                      : "text-ink-muted hover:text-ink disabled:cursor-not-allowed disabled:text-ink-faint"
                  }`}
                >
                  Your Position
                </button>
                <button
                  type="button"
                  aria-pressed={effectivePortfolioView === "vault"}
                  onClick={() => setPortfolioScope("vault")}
                  className={`min-h-[32px] rounded-[8px] px-3 py-1 font-medium transition-colors ${
                    effectivePortfolioView === "vault"
                      ? "bg-navy text-on-navy"
                      : "text-ink-muted hover:text-ink"
                  }`}
                >
                  Total Vault
                </button>
              </div>
            </div>

            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-card border border-line bg-surface p-4">
                <div className="running-head text-accent">sUSDfr Collateral</div>
                <div className="tnum mt-1.5 text-xl font-bold text-ink" data-testid="portfolio-susdfr-amount">
                  {fmtNum(displayedPortfolio.susdfrShares, 24, 4)}{" "}
                  <span className="text-sm font-semibold text-ink-faint">sUSDfr</span>
                </div>
                <div className="tnum mt-1 text-xs text-ink-muted">
                  Value:{" "}
                  <strong className="font-semibold text-ink">
                    {fmtUsdOrUpdating(displayedPortfolio.susdfrValueUsdc)}
                  </strong>
                  {snap.susdfrNetApyBps !== null ? ` · ${fmtPctBps(snap.susdfrNetApyBps)} APY` : ""}
                </div>
              </div>

              <div className="rounded-card border border-line bg-surface p-4">
                <div className="running-head text-ink-faint">Borrowed USDC</div>
                <div className="tnum mt-1.5 text-xl font-bold text-ink" data-testid="portfolio-borrowed-usdc">
                  {fmtUsdOrUpdating(displayedPortfolio.borrowedUsdc)}{" "}
                  <span className="text-sm font-semibold text-ink-faint">USDC</span>
                </div>
                <div className="tnum mt-1 text-xs text-ink-muted">
                  {snap.borrowRateBps !== null ? fmtBorrowRateBps(snap.borrowRateBps) : "Morpho Blue"}
                  {snap.ltvBps !== null ? ` · ${formatLtvBps(snap.ltvBps)} LTV` : ""}
                </div>
              </div>

              <div className="rounded-card border border-line bg-surface p-4">
                <div className="running-head text-accent">
                  {displayTicker} Equity Shares ({displayTargetToken})
                </div>
                <div className="tnum mt-1.5 text-xl font-bold text-ink" data-testid="portfolio-target-shares">
                  {fmtNum(displayedPortfolio.targetShares, snap.targetDecimals, 4)}{" "}
                  <span className="text-sm font-semibold text-ink-faint">{displayTargetToken}</span>
                </div>
                <div className="tnum mt-1 text-xs text-ink-muted">
                  {displayedPortfolio.targetShares > 0n ? (
                    <>
                      Value:{" "}
                      <strong className="font-semibold text-ink">
                        {fmtUsdOrUpdating(displayedPortfolio.targetValueUsdc)}
                      </strong>
                    </>
                  ) : displayedPortfolio.susdfrShares > 0n ? (
                    <span>
                      {snap.cowPendingCleanup
                        ? "Paused pending CoW escrow cleanup"
                        : snap.cowOrderActive
                          ? cowOrderFilled || cowOrderExpired
                            ? "Reconciling institutional CoW order..."
                            : snap.cowOrderIsBuy
                              ? `Filling ${displayTargetToken} via CoW Protocol...`
                              : "Unwinding position via CoW Protocol..."
                          : equityDeployment?.status === "unavailable"
                            ? "Updating..."
                            : equityDeployment?.status === "rate_capped"
                              ? `Paused by ${maxBorrowRateLabel} borrow cap`
                              : equityDeployment?.status === "awaiting_borrow"
                                ? "Awaiting Morpho borrow liquidity"
                                : equityDeployment?.status === "ready_for_equity"
                                  ? `Held by ${fmtPctBps(snap.maxSlippageBps)} slippage shield (re-checking every 15m)`
                                  : "No equity position yet"}
                    </span>
                  ) : (
                    <span>No equity position yet</span>
                  )}
                </div>
              </div>

              <div className="rounded-card border border-line bg-card p-4">
                <div className="running-head text-ink-faint">USDC Cash Buffer</div>
                <div className="tnum mt-1.5 text-xl font-bold text-ink" data-testid="portfolio-idle-usdc">
                  {fmtUsd(displayedPortfolio.idleUsdc)}{" "}
                  <span className="text-sm font-semibold text-ink-faint">USDC</span>
                </div>
                <div className="tnum mt-1 text-xs text-ink-muted">
                  Net position value (NAV):{" "}
                  <strong className="font-semibold text-ink">
                    {fmtUsdOrUpdating(displayedPortfolio.netValueUsdc)}
                  </strong>
                  {displayedPortfolio.idleUsdfrUsdc > 0n
                    ? ` · +${fmtUsd(displayedPortfolio.idleUsdfrUsdc)} USDfr unwinding`
                    : ""}
                </div>
              </div>
            </div>

            {isStage1SlippageWaiting && displayedPortfolio.susdfrShares > 0n && displayedPortfolio.targetShares === 0n && (
              <div
                className="mt-4 rounded-card border border-accent/25 bg-accent-faint px-4 py-3 text-xs leading-relaxed text-ink"
                data-testid="portfolio-equity-pending-reason"
              >
                <div className="font-semibold text-ink">
                  Why do {effectivePortfolioView === "user" ? "you" : "depositors"} hold 0 {displayTargetToken} and
                  $0.00 borrowed USDC right now?
                </div>
                <p className="mt-1 text-ink-muted">
                  <strong className="text-ink">Stage 1 is live:</strong>{" "}
                  <span className="tnum">
                    {fmtNum(displayedPortfolio.susdfrShares, 24, 3)} sUSDfr (
                    {fmtUsdOrUpdating(displayedPortfolio.susdfrValueUsdc)})
                  </span>{" "}
                  is already earning{" "}
                  <strong className="tnum text-ink">
                    {snap.susdfrNetApyBps !== null ? `${fmtPctBps(snap.susdfrNetApyBps)} APY` : "private-credit yield"}
                  </strong>{" "}
                  with zero borrow cost.{" "}
                  <strong className="text-ink">Stage 2 (borrowing USDC to buy {displayTargetToken})</strong> waits
                  behind the vault&apos;s{" "}
                  <strong className="tnum text-ink">{fmtPctBps(snap.maxSlippageBps)} max slippage shield</strong> until
                  live DEX or CoW Protocol quotes tighten within {fmtPctBps(snap.maxSlippageBps)} of the Chainlink
                  oracle. Use <em>Get Current Quote</em> below to inspect live executable spreads anytime.
                </p>
              </div>
            )}

            {/* Read-only On-Demand Live Execution Quote Bar (Single Canonical Control) */}
            <div className="mt-4 border-t border-line pt-3.5" data-testid="ecv-live-quote-panel">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="text-xs text-ink-muted">
                  <strong className="font-semibold text-ink">Live {displayTargetToken} Liquidity Check:</strong> Query
                  real-time CoW Protocol &amp; DEX pricing vs the Chainlink oracle (
                  <span className="tnum">{fmtPctBps(snap.maxSlippageBps)}</span> max shield).
                </div>
                <button
                  type="button"
                  disabled={Boolean(activeLiveQuote?.loading)}
                  onClick={() => void handleCheckLiveQuote()}
                  data-testid="ecv-get-quote-btn"
                  className={SECONDARY_BTN}
                >
                  {activeLiveQuote?.loading
                    ? "Quoting CoW & DEX..."
                    : activeLiveQuote?.data
                      ? "Refresh Quote"
                      : "Get Current Quote"}
                </button>
              </div>

              {activeLiveQuote?.error && (
                <div
                  role="alert"
                  aria-live="assertive"
                  className="mt-2.5 rounded-card border border-danger/30 bg-danger-faint px-3 py-2 text-xs text-danger"
                >
                  Quote check failed: {activeLiveQuote.error}
                </div>
              )}

              {activeLiveQuote?.data && (
                <div
                  role="status"
                  aria-live="polite"
                  className={`mt-3 rounded-card border px-4 py-3 text-xs ${
                    activeLiveQuote.data.withinShield
                      ? "border-ok/30 bg-ok-faint text-ink"
                      : "border-warn/30 bg-warn-faint text-ink"
                  }`}
                  data-testid="ecv-live-quote-result"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-semibold text-ink">
                      {activeLiveQuote.data.withinShield
                        ? `Executable now — within ${fmtPctBps(activeLiveQuote.data.maxSlippageBps)} slippage shield`
                        : activeLiveQuote.data.bestVenue === "none"
                          ? "No live executable quote available right now"
                          : `Blocked by ${fmtPctBps(activeLiveQuote.data.maxSlippageBps)} slippage shield — waiting for tighter quotes`}
                    </div>
                    <span
                      className={`tnum rounded-pill px-2.5 py-0.5 text-[11px] font-semibold ${
                        activeLiveQuote.data.withinShield
                          ? "border border-ok/30 bg-raised text-ok"
                          : "border border-warn/30 bg-raised text-warn"
                      }`}
                    >
                      {activeLiveQuote.data.bestSlippageBps !== null
                        ? activeLiveQuote.data.bestSlippageBps < 0
                          ? `${fmtPctBps(Math.abs(activeLiveQuote.data.bestSlippageBps))} better than oracle`
                          : activeLiveQuote.data.bestSlippageBps === 0
                            ? "At oracle (0.00%)"
                            : `${fmtPctBps(activeLiveQuote.data.bestSlippageBps)} slippage`
                        : "No active quote"}
                    </span>
                  </div>
                  <div className="tnum mt-2.5 grid gap-2.5 sm:grid-cols-3">
                    <div>
                      <span className="block text-[11px] text-ink-faint">
                        Quoted Size (
                        {activeLiveQuote.data.quoteSizeReason === "pending_sleeve"
                          ? "Vault Pending Sleeve"
                          : activeLiveQuote.data.quoteSizeReason === "custom"
                            ? "Custom Size"
                            : "Sample Sleeve"}
                        )
                      </span>
                      <strong className="font-semibold text-ink">
                        {fmtUsd(activeLiveQuote.data.quoteUsdc)} USDC →{" "}
                        {activeLiveQuote.data.bestOut > 0n
                          ? `${fmtNum(activeLiveQuote.data.bestOut, activeLiveQuote.data.targetDecimals, 4)} ${displayTargetToken}`
                          : `0 ${displayTargetToken}`}
                      </strong>
                    </div>
                    <div>
                      <span className="block text-[11px] text-ink-faint">Chainlink Oracle vs Best Fill</span>
                      <strong className="font-semibold text-ink">
                        {fmtUsdWad(activeLiveQuote.data.oraclePriceWad, 2)} oracle ·{" "}
                        {activeLiveQuote.data.bestImpliedPriceWad !== null
                          ? `${fmtUsdWad(activeLiveQuote.data.bestImpliedPriceWad, 2)} fill`
                          : "no fill"}
                      </strong>
                    </div>
                    <div>
                      <span className="block text-[11px] text-ink-faint">
                        Best Venue
                        {fmtUtcTime(activeLiveQuote.data.quotedAtIso)
                          ? ` · ${fmtUtcTime(activeLiveQuote.data.quotedAtIso)}`
                          : ""}
                      </span>
                      <strong className="font-semibold text-ink">
                        {activeLiveQuote.data.bestVenue === "cow"
                          ? "CoW Protocol (RFQ/Solvers)"
                          : activeLiveQuote.data.bestVenue === "dex"
                            ? "On-Chain DEX Router"
                            : activeLiveQuote.data.cowError ?? activeLiveQuote.data.dexError ?? "No live venue"}
                      </strong>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </section>
        )}

        {/* Main Action Cards: Deposit & Withdraw */}
        <div className="grid gap-6 lg:grid-cols-2">
          {/* Deposit USDC Card */}
          <section className="panel p-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-lg font-semibold text-ink">Deposit USDC</h3>
              <span className="tnum rounded-pill border border-line bg-surface px-2.5 py-0.5 text-xs font-medium text-ink-muted">
                {isFirstDeposit
                  ? `First deposit min: ${fmtUsdCompact(requiredMinDepositUsdc)}`
                  : `Min: ${fmtUsdCompact(requiredMinDepositUsdc)}`}
              </span>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">
              Queue USDC into {displaySymbol}. Forest Road automatically handles best-execution routing and TWAP slicing
              when settling each batch, and you can cancel any pending deposit before settlement.
            </p>

            <div className="mt-5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <label htmlFor="ecv-deposit-usdc" className="font-medium text-ink">
                  Amount (USDC)
                </label>
                <span className="tnum text-ink-faint">
                  Available:{" "}
                  <strong className="font-semibold text-ink">
                    {account && snap ? (userDataPending ? "Loading..." : fmtUsd(snap.userUsdcBalance)) : "—"}
                  </strong>
                </span>
              </div>
              <div
                className="op-field relative mt-1.5 flex items-center"
                data-invalid={Boolean(depositInlineHint) ? "true" : "false"}
              >
                <input
                  id="ecv-deposit-usdc"
                  type="text"
                  inputMode="decimal"
                  value={depositInput}
                  aria-invalid={Boolean(depositInlineHint)}
                  aria-describedby={depositInlineHint ? "ecv-deposit-hint" : undefined}
                  onChange={(e) => setDepositInput(e.target.value)}
                  className="tnum w-full bg-transparent py-2.5 pl-3.5 pr-16 text-base font-medium text-ink outline-none placeholder:text-ink-faint"
                  placeholder={isFirstDeposit ? "1000" : "100"}
                />
                <button
                  type="button"
                  aria-label="Max USDC deposit"
                  disabled={!account || !snap || userDataPending || snap.userUsdcBalance === 0n}
                  onClick={() => {
                    if (snap && snap.userUsdcBalance > 0n) {
                      setDepositInput(formatUnits(snap.userUsdcBalance, 6));
                    }
                  }}
                  className="absolute right-2 min-h-[30px] rounded-[7px] border border-line bg-surface px-2.5 py-1 text-xs font-semibold text-accent transition-colors hover:border-accent hover:bg-accent-faint disabled:cursor-not-allowed disabled:border-line disabled:bg-surface disabled:text-ink-faint"
                >
                  MAX
                </button>
              </div>
              {depositInlineHint && (
                <p id="ecv-deposit-hint" className="mt-1.5 text-xs font-medium text-warn">
                  {depositInlineHint}
                </p>
              )}
            </div>

            {snap && equityDeployment?.depositAwaitsBorrow && (
              <div className="mt-3 rounded-card border border-accent/25 bg-accent-faint px-3.5 py-2.5 text-xs leading-relaxed text-ink">
                {equityDeployment.rateExceedsCap ? (
                  <>
                    <strong>Earning credit yield first:</strong> borrow rates are currently above the{" "}
                    <span className="tnum">{fmtPctBps(snap.maxOpenBorrowRateBps)}</span> safety cap, so settled
                    deposits earn private-credit yield right away and deploy into {displayTicker} once rates normalize.
                  </>
                ) : (
                  <>
                    <strong>Earning credit yield first:</strong> settled deposits immediately earn institutional credit
                    yield while low-cost borrow liquidity opens for the {displayTicker} leg.
                  </>
                )}
              </div>
            )}

            <button
              type="button"
              aria-busy={busy === "Approve USDC" || busy === "Request Deposit" || undefined}
              disabled={
                Boolean(busy) ||
                wrongChain ||
                !account ||
                !snap ||
                userDataPending ||
                !snap.vaultKycAllowed ||
                !snap.userDepositEligible ||
                snap.depositsPaused ||
                !snap.creditHealthy ||
                snap.navUnavailable ||
                Boolean(depositInlineHint) ||
                parsedEnteredDepositUsdc === 0n
              }
              onClick={() => void handleDeposit()}
              className="op-action mt-5 min-h-[44px] w-full px-4 py-3 text-sm"
            >
              {depositButtonLabel}
            </button>

            {snap && snap.userPendingDeposit > 0n && (
              <div className="mt-4 rounded-card border border-ok/30 bg-ok-faint p-4 text-xs text-ink">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="tnum inline-flex items-center rounded-pill bg-navy px-2.5 py-0.5 text-[11px] font-semibold text-on-navy">
                      Batch #{snap.currentDepositEpoch.toString()} Queued
                    </span>
                    <span className="tnum font-semibold text-ink">{fmtUsd(snap.userPendingDeposit)} USDC</span>
                  </div>
                  <button
                    type="button"
                    aria-busy={busy === "Cancel Pending Deposit" || undefined}
                    disabled={Boolean(busy) || wrongChain}
                    onClick={() => void handleCancelDeposit()}
                    className={SECONDARY_BTN}
                  >
                    {busy === "Cancel Pending Deposit" ? "Cancelling..." : "Cancel & Refund"}
                  </button>
                </div>

                <div className="mt-3 border-t border-line pt-3">
                  <div className="font-semibold text-ink">What happens next &amp; when</div>
                  <ol className="mt-2 space-y-2 text-[11px] leading-relaxed text-ink-muted">
                    <li className="flex gap-2">
                      <span aria-hidden="true" className="font-bold text-ok">
                        ✓
                      </span>
                      <span>
                        <strong className="text-ink">1. USDC escrowed safely on-chain:</strong> Your{" "}
                        <span className="tnum">{fmtUsd(snap.userPendingDeposit)}</span> is locked in Batch #
                        {snap.currentDepositEpoch.toString()}. You can click <em>Cancel &amp; Refund</em> anytime before
                        settlement to get 100% back immediately.
                      </span>
                    </li>
                    <li className="flex gap-2">
                      <span aria-hidden="true" className="font-bold text-accent">
                        ●
                      </span>
                      <span>
                        <strong className="text-ink">
                          2. Automated best-execution settlement (anytime slippage is within bounds):
                        </strong>{" "}
                        Forest Road continuously tests live execution pricing across on-chain DEXs and institutional
                        solvers. Whenever instant execution meets our strict slippage collar (max{" "}
                        <span className="tnum">{fmtPctBps(snap.maxSlippageBps)}</span>), your batch settles right away —
                        24/7. If liquidity is temporarily thin, execution waits or slices automatically via TWAP to
                        protect your fill price. Your capital begins earning credit yield and tracking {displayTicker}{" "}
                        as soon as settlement completes.
                      </span>
                    </li>
                    <li className="flex gap-2">
                      <span aria-hidden="true" className="font-bold text-ink-faint">
                        ○
                      </span>
                      <span>
                        <strong className="text-ink">3. Claim your {displaySymbol} shares to your wallet:</strong> Once
                        settled, your shares appear in your Live Portfolio above and earn 100% of yield right away.
                        Click <em>Claim {displaySymbol}</em> anytime to move the ERC-20 tokens into your wallet (for
                        wallet display, transfers, or withdrawals — using a claim step keeps batch settlements fast and
                        gas-efficient for everyone).
                      </span>
                    </li>
                  </ol>
                </div>
              </div>
            )}

            {snap && snap.claimableDeposits.length > 0 && (
              <div className="mt-4 space-y-2">
                {snap.claimableDeposits.map((item) => {
                  const claimLabel = `Claim Deposit #${item.epochId.toString()}`;
                  return (
                    <div
                      key={item.epochId.toString()}
                      className="flex flex-col gap-3 rounded-card border border-ok/30 bg-ok-faint px-3.5 py-3 text-xs sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="tnum text-ink">
                          Ready to claim (Batch #{item.epochId.toString()}):{" "}
                          <strong>
                            {fmtNum(item.shares, 18, 4)} {displaySymbol}
                          </strong>
                        </div>
                        <p className="text-[11px] leading-relaxed text-ink-muted">
                          <strong className="font-semibold text-ink">Why claim?</strong> Your position is already active
                          and earning 100% of yield in the vault. Claiming moves the {displaySymbol} ERC-20 tokens into
                          your wallet so you can view them in your wallet, transfer them, or queue a withdrawal — using
                          a claim step keeps batch settlements gas-efficient for every depositor.
                        </p>
                      </div>
                      <button
                        type="button"
                        aria-busy={busy === claimLabel || undefined}
                        disabled={Boolean(busy) || wrongChain}
                        onClick={() => {
                          if (!account) return;
                          if (!walletClient) {
                            setStatus({kind: "error", text: "Wallet signer is still initializing; retry in a moment."});
                            return;
                          }
                          const initiatorAccount = account;
                          const initiatorVault = activeVaultAddress;
                          const lockKey = writeLockKey(initiatorVault, initiatorAccount);
                          if (activeWritesRef.current.has(lockKey)) return;
                          activeWritesRef.current.add(lockKey);
                          void sendTx(
                            claimLabel,
                            () =>
                              walletClient.writeContract({
                                account: initiatorAccount,
                                chain: EXPECTED_CHAIN,
                                address: initiatorVault,
                                abi: EQUITY_CARRY_VAULT_ABI,
                                functionName: "claimDeposit",
                                args: [item.epochId, initiatorAccount],
                              }),
                            async () => {
                              if (publicClient && typeof publicClient.simulateContract === "function") {
                                await publicClient.simulateContract({
                                  account: initiatorAccount,
                                  address: initiatorVault,
                                  abi: EQUITY_CARRY_VAULT_ABI,
                                  functionName: "claimDeposit",
                                  args: [item.epochId, initiatorAccount],
                                });
                              }
                            },
                          ).finally(() => {
                            activeWritesRef.current.delete(lockKey);
                          });
                        }}
                        className="op-action min-h-[36px] shrink-0 self-start px-3.5 py-1.5 text-xs sm:self-center"
                      >
                        {busy === claimLabel ? "Claiming..." : `Claim ${displaySymbol}`}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {account && snap?.claimScanMeta.depHasOlderEpochs && (
              <div className="mt-3">
                <button
                  type="button"
                  aria-busy={busy === "Scanning older deposits" || undefined}
                  disabled={Boolean(busy)}
                  onClick={() => void handleScanOlderEpochs("deposit")}
                  className="u-link inline-flex min-h-[36px] items-center text-xs font-medium text-accent hover:text-ink disabled:cursor-not-allowed disabled:text-ink-faint"
                >
                  {busy === "Scanning older deposits"
                    ? "Scanning older deposit epochs..."
                    : `Check older deposit epochs (< #${snap.claimScanMeta.depScannedFrom.toString()})`}
                </button>
              </div>
            )}
          </section>

          {/* Withdraw Card */}
          <section className="panel p-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-lg font-semibold text-ink">Withdraw</h3>
              <span className="rounded-pill border border-line bg-surface px-2.5 py-0.5 text-xs font-medium text-ink-muted">
                {redeemStatusLabel}
              </span>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">
              Withdrawals settle quarterly with 30 days&apos; notice so private credit and equity positions unwind
              orderly. Claim your USDC once the quarter settles.
            </p>
            {discountHook && instantExitAvailableUsdc >= 10_000n && (
              <p className="mt-2 text-xs text-ink-muted">
                Need immediate USDC?{" "}
                <a
                  href="#ecv-instant-liquidity"
                  onClick={() => {
                    if (!busy) {
                      setDiscountSideSignal((prev) => ({seq: (prev?.seq ?? 0) + 1, side: "sell"}));
                    }
                  }}
                  className="u-link font-medium text-accent hover:text-ink"
                >
                  Use the Instant Liquidity Pool below
                </a>{" "}
                (<span className="tnum">{fmtPctCleanBps(discountHook.sellDiscountBps)}%</span> discount ·{" "}
                <span className="tnum">{fmtUsd(instantExitAvailableUsdc)}</span> available).
              </p>
            )}

            <div className="mt-5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <label htmlFor="ecv-redeem-shares" className="font-medium text-ink">
                  Shares ({displaySymbol})
                </label>
                <span className="tnum text-ink-faint">
                  Wallet balance:{" "}
                  <strong className="font-semibold text-ink">
                    {account && snap
                      ? userDataPending
                        ? "Loading..."
                        : `${fmtNum(snap.userShareBalance, 18, 4)} ${displaySymbol}`
                      : "—"}
                  </strong>
                </span>
              </div>
              {account && snap && userUnclaimedShares > 0n && (
                <p className="tnum mt-1 text-[11px] text-accent">
                  You also have {fmtNum(userUnclaimedShares, 18, 4)} settled {displaySymbol} active in the vault — click{" "}
                  <em>Claim {displaySymbol}</em> in the Deposit card to move them to your wallet for withdrawal.
                </p>
              )}
              <div
                className="op-field relative mt-1.5 flex items-center"
                data-invalid={Boolean(redeemInlineHint) ? "true" : "false"}
              >
                <input
                  id="ecv-redeem-shares"
                  type="text"
                  inputMode="decimal"
                  value={redeemInput}
                  aria-invalid={Boolean(redeemInlineHint)}
                  aria-describedby={redeemInlineHint ? "ecv-redeem-hint" : undefined}
                  onChange={(e) => setRedeemInput(e.target.value)}
                  className="tnum w-full bg-transparent py-2.5 pl-3.5 pr-16 text-base font-medium text-ink outline-none placeholder:text-ink-faint"
                  placeholder="0.00"
                />
                <button
                  type="button"
                  aria-label="Max shares withdrawal"
                  disabled={!account || !snap || userDataPending || snap.userShareBalance === 0n}
                  onClick={() => {
                    if (snap && snap.userShareBalance > 0n) {
                      setRedeemInput(formatUnits(snap.userShareBalance, 18));
                    }
                  }}
                  className="absolute right-2 min-h-[30px] rounded-[7px] border border-line bg-surface px-2.5 py-1 text-xs font-semibold text-accent transition-colors hover:border-accent hover:bg-accent-faint disabled:cursor-not-allowed disabled:border-line disabled:bg-surface disabled:text-ink-faint"
                >
                  MAX
                </button>
              </div>
              {redeemInlineHint && (
                <p id="ecv-redeem-hint" className="mt-1.5 text-xs font-medium text-warn">
                  {redeemInlineHint}
                </p>
              )}
            </div>

            {snap && snap.redeemStatus === 1 && (
              <div className="mt-3 rounded-card border border-warn/30 bg-warn-faint px-3.5 py-2.5 text-xs leading-relaxed text-warn">
                Withdrawal Epoch #{snap.currentRedeemEpoch.toString()} is currently unwinding. New quarterly withdrawal
                requests reopen once this epoch finalizes.
              </div>
            )}

            <button
              type="button"
              aria-busy={busy === "Request Withdrawal" || undefined}
              disabled={
                Boolean(busy) ||
                wrongChain ||
                !account ||
                !snap ||
                userDataPending ||
                snap.redeemStatus !== 0 ||
                snap.userShareBalance === 0n ||
                Boolean(redeemInlineHint) ||
                parsedRedeemShares === 0n
              }
              onClick={() => void handleRequestRedeem()}
              className="op-action mt-5 min-h-[44px] w-full px-4 py-3 text-sm"
            >
              {busy === "Request Withdrawal"
                ? "Requesting..."
                : userDataPending
                  ? "Loading Wallet..."
                  : "Request Quarterly Withdrawal"}
            </button>

            {snap && snap.userPendingRedeemShares > 0n && (
              <div
                className="tnum mt-4 rounded-card border border-accent/25 bg-accent-faint px-3.5 py-3 text-xs text-ink"
                data-testid="ecv-pending-redeem-box"
              >
                <div className="font-semibold text-ink">
                  Queued for Quarterly Withdrawal (Epoch #{snap.currentRedeemEpoch.toString()}):{" "}
                  {fmtNum(snap.userPendingRedeemShares, 18, 4)} {displaySymbol}
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-ink-muted">
                  Your shares are queued for the active quarterly redemption window. Return here to claim USDC once the
                  epoch settles.
                </p>
              </div>
            )}

            {snap && snap.claimableRedeems.length > 0 && (
              <div className="mt-4 space-y-2">
                {snap.claimableRedeems.map((item) => {
                  const claimLabel = `Claim Withdrawal #${item.epochId.toString()}`;
                  return (
                    <div
                      key={item.epochId.toString()}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-ok/30 bg-ok-faint px-3.5 py-3 text-xs"
                    >
                      <span className="tnum text-ink">
                        Withdrawal ready (Epoch #{item.epochId.toString()}): <strong>{fmtUsd(item.usdcOut)}</strong>
                        {item.usdcOut === 0n && " (dust claim)"}
                      </span>
                      <button
                        type="button"
                        aria-busy={busy === claimLabel || undefined}
                        disabled={Boolean(busy) || wrongChain}
                        onClick={() => {
                          if (!account) return;
                          if (!walletClient) {
                            setStatus({kind: "error", text: "Wallet signer is still initializing; retry in a moment."});
                            return;
                          }
                          const initiatorAccount = account;
                          const initiatorVault = activeVaultAddress;
                          const lockKey = writeLockKey(initiatorVault, initiatorAccount);
                          if (activeWritesRef.current.has(lockKey)) return;
                          activeWritesRef.current.add(lockKey);
                          void sendTx(
                            claimLabel,
                            () =>
                              walletClient.writeContract({
                                account: initiatorAccount,
                                chain: EXPECTED_CHAIN,
                                address: initiatorVault,
                                abi: EQUITY_CARRY_VAULT_ABI,
                                functionName: "claimRedeem",
                                args: [item.epochId, initiatorAccount],
                              }),
                            async () => {
                              if (publicClient && typeof publicClient.simulateContract === "function") {
                                await publicClient.simulateContract({
                                  account: initiatorAccount,
                                  address: initiatorVault,
                                  abi: EQUITY_CARRY_VAULT_ABI,
                                  functionName: "claimRedeem",
                                  args: [item.epochId, initiatorAccount],
                                });
                              }
                            },
                          ).finally(() => {
                            activeWritesRef.current.delete(lockKey);
                          });
                        }}
                        className="op-action min-h-[36px] shrink-0 px-3.5 py-1.5 text-xs"
                      >
                        {busy === claimLabel
                          ? "Claiming..."
                          : item.usdcOut === 0n
                            ? "Clear Claim"
                            : "Claim USDC"}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {account && snap?.claimScanMeta.redHasOlderEpochs && (
              <div className="mt-3">
                <button
                  type="button"
                  aria-busy={busy === "Scanning older redeems" || undefined}
                  disabled={Boolean(busy)}
                  onClick={() => void handleScanOlderEpochs("redeem")}
                  className="u-link inline-flex min-h-[36px] items-center text-xs font-medium text-accent hover:text-ink disabled:cursor-not-allowed disabled:text-ink-faint"
                >
                  {busy === "Scanning older redeems"
                    ? "Scanning older withdrawal epochs..."
                    : `Check older withdrawal epochs (< #${snap.claimScanMeta.redScannedFrom.toString()})`}
                </button>
              </div>
            )}
          </section>
        </div>

        {/* Instant Liquidity Pool (Uniswap v4 Discount Hook) */}
        {snap && discountHook && (
          <EquityCarryInstantLiquidityPanel
            vaultAddress={activeVaultAddress}
            multiVault={vaultOptions.length > 1}
            displaySymbol={displaySymbol}
            usdcAddr={snap.usdcAddr}
            totalSupply={snap.totalSupply}
            navPerShareWad={snap.navPerShareWad}
            blockTimestamp={snap.blockTimestamp}
            depositsPaused={snap.depositsPaused}
            allowlistEnabled={snap.allowlistEnabled}
            discountHook={discountHook}
            account={account}
            wrongChain={wrongChain}
            userDataPending={userDataPending}
            userShareBalance={snap.userShareBalance}
            userUnclaimedShares={userUnclaimedShares}
            userUsdcBalance={snap.userUsdcBalance}
            userShareDiscountAllowance={snap.userShareDiscountAllowance}
            userUsdcDiscountAllowance={snap.userUsdcDiscountAllowance}
            userAllowlisted={snap.userAllowlisted}
            userJurisdictionBlocked={snap.userJurisdictionBlocked}
            busy={busy}
            hasWalletSigner={Boolean(walletClient)}
            sideOverrideSignal={discountSideSignal}
            writeApprove={writeApproveForPanel}
            writeSwapExactIn={writeSwapExactInForPanel}
            simulateSwapExactIn={simulateSwapExactInForPanel}
            sendTx={stableSendTx}
            onRefreshVaultState={refreshForPanel}
            pushBusyOp={pushBusyOp}
            clearBusyOp={clearBusyOp}
            acquireWriteLock={acquireWriteLockForPanel}
            releaseWriteLock={releaseWriteLockForPanel}
            getSessionToken={getSessionTokenForPanel}
            isSameSession={isSameSessionForPanel}
            onMergeHookTelemetry={mergeDiscountHookTelemetry}
            onStatusMessage={setStatus}
          />
        )}

        {/* Collapsible Vault Details & Live Risk Telemetry (closed by default to keep page clean) */}
        <section className="panel bg-surface">
          <button
            type="button"
            aria-expanded={detailsOpen}
            aria-controls="ecv-vault-details-panel"
            onClick={() => setDetailsOpen((open) => !open)}
            className="flex min-h-[48px] w-full items-center justify-between gap-3 px-5 py-3.5 text-left text-sm font-medium text-ink transition-colors hover:text-accent"
          >
            <span>Vault details, live risk parameters &amp; contract addresses</span>
            <span className="shrink-0 text-xs font-semibold text-accent">{detailsOpen ? "Hide" : "Show"}</span>
          </button>

          {detailsOpen && (
            <div id="ecv-vault-details-panel" className="border-t border-line bg-raised px-5 py-5 text-xs text-ink-muted">
              <div className="tnum grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <div className="font-medium text-ink-faint">Borrow LTV &amp; APR</div>
                  <div className="mt-1 font-semibold text-ink">
                    {snap && snap.ltvBps !== null ? formatLtvBps(snap.ltvBps) : "—"} ·{" "}
                    {snap && snap.borrowRateBps !== null ? fmtBorrowRateBps(snap.borrowRateBps) : "—"}
                  </div>
                  <div className="mt-0.5 text-ink-faint">
                    Target {snap ? fmtPctBps(snap.targetLtvBps) : "70.00%"} · Max rate{" "}
                    {snap && snap.maxOpenBorrowRateBps > 0 ? fmtPctBps(snap.maxOpenBorrowRateBps) : "10.00%"}
                  </div>
                </div>

                <div>
                  <div className="font-medium text-ink-faint">Credit &amp; Borrow Liquidity</div>
                  <div className="mt-1 font-semibold text-ink">
                    Debt: {snap && snap.debtUsdc !== null ? fmtUsd(snap.debtUsdc) : "—"}
                  </div>
                  <div className="mt-0.5 text-ink-faint">
                    Avail. borrow: {snap && snap.availableMorphoUsdc !== null ? fmtUsd(snap.availableMorphoUsdc) : "—"} ·
                    Cash buffer: {snap ? fmtPctBps(snap.minBufferBps) : "2.00%"}
                  </div>
                </div>

                <div>
                  <div className="font-medium text-ink-faint">Fees &amp; Governance</div>
                  <div className="mt-1 font-semibold text-ink">
                    {snap ? fmtPctBps(snap.managementFeeBps) : "0.50%"} mgmt ·{" "}
                    {snap ? fmtPctBps(snap.performanceFeeBps) : "5.00%"} perf (above HWM)
                  </div>
                  <div className="mt-0.5 text-ink-faint">
                    HWM: {snap ? fmtUsdWad(snap.highWaterMarkWad, 4) : "—"} · 48-hour timelock governance
                  </div>
                </div>

                <div>
                  <div className="font-medium text-ink-faint">Execution &amp; Epochs</div>
                  <div className="mt-1 font-semibold text-ink">
                    {snap?.cowOrderActive
                      ? cowOrderFilled
                        ? "Order Filled (Reconciling)"
                        : cowOrderExpired
                          ? "Order Expired (Reconciling)"
                          : cowOrderFillUnknown
                            ? "Active Order (Progress Updating)"
                            : snap.cowOrderIsTwap
                              ? `Automated TWAP (${snap.cowOrderNumParts} slices)`
                              : "Automated Order Active"
                      : "Automated Best Execution"}
                  </div>
                  <div className="mt-0.5 text-ink-faint">
                    Deposit Epoch #{snap?.currentDepositEpoch.toString() ?? "—"} · Withdraw Epoch #
                    {snap?.currentRedeemEpoch.toString() ?? "—"}
                  </div>
                </div>
              </div>

              <div className="mt-5 grid gap-3 border-t border-line pt-4 sm:grid-cols-2">
                <ExplorerAddress label={`${displaySymbol} Vault Proxy`} address={activeVaultAddress} />
                {snap && <ExplorerAddress label="EquityCarryOracle" address={snap.oracleAddr} />}
                {snap && <ExplorerAddress label="BestExecutionRouter" address={snap.routerAddr} />}
                {snap?.cowOrderEscrow && <ExplorerAddress label="CowOrderEscrow" address={snap.cowOrderEscrow} />}
                {discountHook && (
                  <ExplorerAddress label="Discount Hook (Uniswap v4)" address={discountHook.hookAddress} />
                )}
                {discountHook && (
                  <ExplorerAddress label="EquityCarryDiscountRouter" address={discountHook.routerAddress} />
                )}
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-end border-t border-line pt-3">
                <button type="button" onClick={() => void refresh()} className={SECONDARY_BTN}>
                  Refresh On-Chain State
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Operator Safe Builder Panel: hidden from investors unless operator role or ?operator=1 */}
        {operatorVisible && (
          <section className="panel border-line-strong bg-surface p-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-ink">
                  Operator Execution Tools (Safe Builder Export · {displaySymbol})
                </h2>
                <p className="mt-1 text-xs text-ink-muted">
                  Internal Safe multisig export for settling queued deposits or deploying tranches via registered
                  on-chain routes with exact-size slippage floors.
                </p>
              </div>
              <div className="tnum text-xs text-ink-muted">
                Sample {snap ? fmtUsd(snap.targetQuoteInputUsdc) : "$10,000"} DEX Quote:{" "}
                <strong className="text-ink">
                  {snap && snap.bestTargetQuoteOut > 0n
                    ? `${fmtNum(snap.bestTargetQuoteOut, snap.targetDecimals, 4)} target`
                    : "No active DEX quote"}
                </strong>
              </div>
            </div>

            {snap?.cowPendingCleanup && (
              <div
                role="alert"
                className="mt-3 rounded-card border border-danger/30 bg-danger-faint px-3 py-2 text-xs text-danger"
              >
                <strong>CoW Protocol emergency cleanup pending:</strong> complete cleanup via{" "}
                <code className="font-mono">reconcileCowOrder(true)</code> before settling epochs or deploying tranches.
              </div>
            )}

            {snap?.cowOrderStatus === "unknown" && (
              <div
                role="status"
                className="mt-3 rounded-card border border-warn/30 bg-warn-faint px-3 py-2 text-xs text-warn"
              >
                <strong>CoW Protocol escrow status unavailable:</strong> refresh before exporting Safe settlement
                batches.
              </div>
            )}

            <div className="mt-4 flex flex-wrap items-center gap-3 text-xs">
              <label htmlFor="ecv-slippage-bps" className="font-medium text-ink">
                Slippage Collar (bps, max {snap ? Math.min(snap.maxSlippageBps, 200) : 200}):
              </label>
              <input
                id="ecv-slippage-bps"
                type="text"
                inputMode="numeric"
                value={slippageBpsInput}
                onChange={(e) => setSlippageBpsInput(e.target.value)}
                className="op-field tnum w-24 px-2.5 py-1.5 text-xs text-ink"
              />
            </div>

            <div className="mt-4 grid gap-4 md:grid-cols-2">
              <div className="rounded-card border border-line bg-raised p-4">
                <div className="running-head tnum text-ink-faint">
                  1. Settle Pending Deposit Epoch ({snap ? fmtUsd(snap.pendingBatchUsdc) : "$0.00"})
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    aria-busy={busy === "Quoting exact settlement" || undefined}
                    disabled={
                      Boolean(busy) ||
                      !snap ||
                      snap.cowOrderActive ||
                      snap.cowPendingCleanup ||
                      snap.cowOrderStatus === "unknown" ||
                      snap.pendingBatchUsdc === 0n ||
                      snap.susdfrRouteCount < 1
                    }
                    onClick={() => void handleExportDexSettle(true)}
                    className={SECONDARY_BTN}
                  >
                    {busy === "Quoting exact settlement"
                      ? "Quoting..."
                      : "Export Safe JSON: Stage Collateral Only (0% LTV)"}
                  </button>
                  <button
                    type="button"
                    aria-busy={busy === "Quoting exact settlement" || undefined}
                    disabled={
                      Boolean(busy) ||
                      !snap ||
                      snap.cowOrderActive ||
                      snap.cowPendingCleanup ||
                      snap.cowOrderStatus === "unknown" ||
                      snap.pendingBatchUsdc === 0n ||
                      snap.susdfrRouteCount < 1 ||
                      snap.targetRouteCount < 1
                    }
                    onClick={() => void handleExportDexSettle(false)}
                    className="op-action min-h-[36px] px-3.5 py-1.5 text-xs"
                  >
                    {busy === "Quoting exact settlement" ? "Quoting..." : "Export Safe JSON: Settle & Buy on DEX"}
                  </button>
                </div>
                {(snap?.cowOrderActive || snap?.cowPendingCleanup || snap?.cowOrderStatus === "unknown") && (
                  <p className="mt-2 text-xs text-warn">
                    {snap.cowOrderStatus === "unknown"
                      ? "CoW order escrow status could not be verified via RPC; refresh before settling pending deposit epochs."
                      : snap.cowPendingCleanup
                        ? "Complete CoW escrow emergency cleanup via reconcileCowOrder(true) before settling pending deposit epochs."
                        : "Reconcile the active CoW order before settling pending deposit epochs."}
                  </p>
                )}
              </div>

              <div className="rounded-card border border-line bg-raised p-4">
                <div className="running-head text-ink-faint">2. Deploy Target Tranche (deployTargetTranche)</div>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <label htmlFor="ecv-tranche-usdc" className="sr-only">
                    Tranche borrow size (USDC)
                  </label>
                  <input
                    id="ecv-tranche-usdc"
                    type="text"
                    inputMode="decimal"
                    value={trancheUsdcInput}
                    onChange={(e) => setTrancheUsdcInput(e.target.value)}
                    className="op-field tnum min-h-[36px] w-36 px-2.5 py-1.5 text-xs text-ink"
                    placeholder="25000"
                  />
                  <button
                    type="button"
                    aria-busy={busy === "Quoting exact tranche" || undefined}
                    disabled={
                      Boolean(busy) ||
                      !snap ||
                      snap.cowOrderActive ||
                      snap.cowPendingCleanup ||
                      snap.cowOrderStatus === "unknown" ||
                      snap.targetRouteCount < 1
                    }
                    onClick={() => void handleExportDexTranche()}
                    className={SECONDARY_BTN}
                  >
                    {busy === "Quoting exact tranche" ? "Quoting..." : "Export Safe JSON"}
                  </button>
                  {snap?.userHasOperator && (
                    <button
                      type="button"
                      aria-busy={busy === "Execute DEX Tranche" || busy === "Quoting exact tranche" || undefined}
                      disabled={
                        Boolean(busy) ||
                        wrongChain ||
                        snap.cowOrderActive ||
                        snap.cowPendingCleanup ||
                        snap.cowOrderStatus === "unknown" ||
                        snap.targetRouteCount < 1
                      }
                      onClick={() => void handleDirectTranche()}
                      className="op-action min-h-[36px] px-3.5 py-1.5 text-xs"
                    >
                      {busy === "Execute DEX Tranche"
                        ? "Executing..."
                        : busy === "Quoting exact tranche"
                          ? "Quoting..."
                          : "Execute Tranche"}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
