"use client";

import {memo, useCallback, useEffect, useRef, useState} from "react";
import {formatUnits, type Address, type Hex} from "viem";
import {EXPECTED_CHAIN} from "@/lib/chain";
import {
  INT128_MAX,
  computeDiscountSwapMinOut,
  decodeEquityCarryError,
  parseExactDecimalInput,
} from "@/lib/equityCarryVault";

export interface DiscountHookSnapshot {
  hookAddress: Address;
  routerAddress: Address;
  authorized: boolean;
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
  usdcAvailable: bigint;
  sharesAvailable: bigint;
}

export interface DiscountHookTelemetryPatch {
  authorized?: boolean;
  paused?: boolean;
  resaleEnabled?: boolean;
  sellDiscountBps?: number;
  resaleSpreadBps?: number;
  usdcAvailable?: bigint;
  sharesAvailable?: bigint;
  remainingDailyOutflowUsdc?: bigint;
  maxSingleSwapUsdc?: bigint;
}

interface LiveDiscountQuoteData {
  side: "sell" | "buy";
  amountIn: bigint;
  executable: boolean;
  amountOut: bigint;
  minAmountOutDefault: bigint;
  navPerShareWad: bigint | null;
  impliedPriceWad: bigint | null;
  errorCode: string | null;
  reason: string | null;
  blockTimestamp: bigint;
  quotedAtIso: string;
}

const USD_2_FMT = new Intl.NumberFormat("en-US", {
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
const NUM_4_FMT = new Intl.NumberFormat("en-US", {minimumFractionDigits: 0, maximumFractionDigits: 4});
const NUM_2_FMT = new Intl.NumberFormat("en-US", {minimumFractionDigits: 0, maximumFractionDigits: 2});

function fmtUsd(raw: bigint): string {
  const num = Number(formatUnits(raw, 6));
  if (!Number.isFinite(num)) return "$0.00";
  return USD_2_FMT.format(num);
}

function fmtUsdTelemetry(raw: bigint): string {
  if (raw > 0n && raw < 5_000n) return "<$0.01";
  return fmtUsd(raw);
}

function fmtUsdQuote(raw: bigint, mode: "round" | "floor" = "round"): string {
  if (raw === 0n) return "$0.00";
  if (raw < 100n) return "<$0.0001";
  // Show 4 decimals under $10 so Estimated Receive and 0.50%-lower Minimum Received stay visibly distinct;
  // floor mode guarantees displayed Minimum Received never rounds upward above the exact on-chain floor.
  if (raw < 10_000_000n) {
    const adjusted = mode === "floor" ? (raw / 100n) * 100n : raw;
    const num = Number(formatUnits(adjusted, 6));
    if (!Number.isFinite(num)) return "$0.0000";
    return USD_4_FMT.format(num);
  }
  const adjusted = mode === "floor" ? (raw / 10_000n) * 10_000n : raw;
  const num = Number(formatUnits(adjusted, 6));
  if (!Number.isFinite(num)) return "$0.00";
  return USD_2_FMT.format(num);
}

function fmtUsdCompact(raw: bigint): string {
  const num = Number(formatUnits(raw, 6));
  if (!Number.isFinite(num)) return "$0";
  if (num >= 1_000_000) return `$${(num / 1_000_000).toFixed(num % 1_000_000 === 0 ? 0 : 1)}M`;
  if (num >= 1_000 && num % 1_000 === 0) return `$${(num / 1_000).toFixed(0)}k`;
  return fmtUsd(raw);
}

function fmtUsdWad(raw: bigint): string {
  const num = Number(formatUnits(raw, 18));
  if (!Number.isFinite(num)) return "$0.0000";
  return USD_4_FMT.format(num);
}

function fmtShares(raw: bigint, maxFrac: 2 | 4 = 4, mode: "round" | "floor" = "round"): string {
  if (raw === 0n) return "0";
  const fmt = maxFrac === 2 ? NUM_2_FMT : NUM_4_FMT;
  if (mode === "floor") {
    const step = maxFrac === 2 ? 10n ** 16n : 10n ** 14n;
    if (raw < step) {
      return maxFrac === 2 ? "<0.01" : "<0.0001";
    }
    const floored = (raw / step) * step;
    const num = Number(formatUnits(floored, 18));
    if (!Number.isFinite(num)) return "0";
    return fmt.format(num);
  }
  const num = Number(formatUnits(raw, 18));
  if (!Number.isFinite(num)) return "0";
  const formatted = fmt.format(num);
  if (raw > 0n && formatted === "0") {
    return maxFrac === 2 ? "<0.01" : "<0.0001";
  }
  return formatted;
}

function fmtPctCleanBps(bps: number): string {
  return bps % 100 === 0 ? (bps / 100).toFixed(0) : (bps / 100).toFixed(2);
}

function fmtPctBps(bps: number): string {
  return `${(bps / 100).toFixed(2)}%`;
}

function fmtUtcTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return `${new Date(ms).toISOString().slice(11, 19)} UTC`;
}

function extractApiError(body: unknown, status: number): string {
  if (body && typeof body === "object") {
    const rec = body as {error?: unknown; message?: unknown};
    if (typeof rec.error === "string" && rec.error.trim()) return rec.error;
    if (typeof rec.message === "string" && rec.message.trim()) return rec.message;
  }
  return `HTTP ${status}`;
}

function isDiscountQuoteStale(fetchedAtMs: number): boolean {
  return fetchedAtMs === 0 || Date.now() - fetchedAtMs > 60_000;
}

function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function computeCappedMaxInput(params: {
  readonly side: "sell" | "buy";
  readonly userShareBalance: bigint;
  readonly userUsdcBalance: bigint;
  readonly navPerShareWad: bigint | null;
  readonly hook: DiscountHookSnapshot;
}): {amount: bigint; cappedByPool: boolean} {
  if (params.side === "sell") {
    const maxWallet = minBigInt(params.userShareBalance, INT128_MAX);
    if (maxWallet <= 0n) return {amount: 0n, cappedByPool: false};
    let maxExitUsdc = minBigInt(params.hook.usdcAvailable, params.hook.remainingDailyOutflowUsdc);
    if (params.hook.maxSingleSwapUsdc > 0n) {
      maxExitUsdc = minBigInt(maxExitUsdc, params.hook.maxSingleSwapUsdc);
    }
    if (maxExitUsdc <= 0n || !params.navPerShareWad || params.navPerShareWad <= 0n) {
      return {amount: maxWallet, cappedByPool: false};
    }
    const netFactor = BigInt(Math.max(1, 10_000 - params.hook.sellDiscountBps));
    // Leave a 25 bps safety margin above exact boundary so minor NAV ticks don't trip cap/liquidity reverts.
    const estPriceWad = (params.navPerShareWad * netFactor * 10_025n) / (10_000n * 10_000n);
    if (estPriceWad <= 0n) return {amount: maxWallet, cappedByPool: false};
    const estMaxShares = minBigInt((maxExitUsdc * 10n ** 30n) / estPriceWad, INT128_MAX);
    if (estMaxShares > 0n && estMaxShares < maxWallet) {
      const roundedDown = (estMaxShares / 10n ** 14n) * 10n ** 14n;
      return {amount: roundedDown > 0n ? roundedDown : estMaxShares, cappedByPool: true};
    }
    return {amount: maxWallet, cappedByPool: false};
  }

  const maxWalletUsdc = minBigInt(params.userUsdcBalance, INT128_MAX);
  if (maxWalletUsdc <= 0n) return {amount: 0n, cappedByPool: false};
  if (params.hook.sharesAvailable <= 0n || !params.navPerShareWad || params.navPerShareWad <= 0n) {
    return {amount: maxWalletUsdc, cappedByPool: false};
  }
  const resaleFactor = BigInt(Math.max(1, 10_000 + params.hook.resaleSpreadBps));
  const estBuyPriceWad = (params.navPerShareWad * resaleFactor) / 10_000n;
  // On-chain `_previewResale()` caps by `sharesAvailable` & `INT128_MAX` (not `maxSingleSwapUsdc`).
  const estMaxUsdc = minBigInt((params.hook.sharesAvailable * estBuyPriceWad * 9_975n) / (10n ** 30n * 10_000n), INT128_MAX);
  if (estMaxUsdc > 0n && estMaxUsdc < maxWalletUsdc) {
    const roundedDown = (estMaxUsdc / 10_000n) * 10_000n;
    return {amount: roundedDown > 0n ? roundedDown : estMaxUsdc, cappedByPool: true};
  }
  return {amount: maxWalletUsdc, cappedByPool: false};
}

export interface EquityCarryInstantLiquidityPanelProps {
  readonly vaultAddress: Address;
  readonly multiVault: boolean;
  readonly displaySymbol: string;
  readonly usdcAddr: Address;
  readonly totalSupply: bigint;
  readonly navPerShareWad: bigint | null;
  readonly blockTimestamp: bigint | null;
  readonly depositsPaused: boolean;
  readonly allowlistEnabled: boolean;
  readonly discountHook: DiscountHookSnapshot;
  readonly account: Address | undefined;
  readonly wrongChain: boolean;
  readonly userDataPending: boolean;
  readonly userShareBalance: bigint;
  readonly userUnclaimedShares: bigint;
  readonly userUsdcBalance: bigint;
  readonly userShareDiscountAllowance: bigint;
  readonly userUsdcDiscountAllowance: bigint;
  readonly userAllowlisted: boolean;
  readonly userJurisdictionBlocked: boolean;
  readonly busy: string | null;
  readonly hasWalletSigner: boolean;
  readonly sideOverrideSignal?: {readonly seq: number; readonly side: "sell" | "buy"};
  readonly writeApprove: (params: {
    account: Address;
    tokenAddress: Address;
    spender: Address;
    amount: bigint;
  }) => Promise<Hex>;
  readonly writeSwapExactIn: (params: {
    account: Address;
    routerAddress: Address;
    hookAddress: Address;
    isUserSell: boolean;
    amountIn: bigint;
    minAmountOut: bigint;
    receiver: Address;
    deadline: bigint;
  }) => Promise<Hex>;
  readonly simulateSwapExactIn: (params: {
    account: Address;
    routerAddress: Address;
    hookAddress: Address;
    isUserSell: boolean;
    amountIn: bigint;
    minAmountOut: bigint;
    receiver: Address;
    deadline: bigint;
  }) => Promise<void>;
  readonly sendTx: (
    label: string,
    run: () => Promise<Hex>,
    preflight?: () => Promise<void>,
    onStatus?: (status: {kind: "ok" | "error"; text: string} | null) => void,
    onOutcome?: (outcome: "confirmed" | "rejected" | "failed") => void,
    skipAutoRefresh?: boolean,
  ) => Promise<boolean>;
  readonly onRefreshVaultState: () => Promise<void>;
  readonly pushBusyOp: (vault: Address, acct: Address | undefined, kind: "tx" | "scan" | "export", label: string) => number;
  readonly clearBusyOp: (id: number) => void;
  readonly acquireWriteLock: (vault: Address, acct: Address) => boolean;
  readonly releaseWriteLock: (vault: Address, acct: Address) => void;
  readonly getSessionToken: () => number;
  readonly isSameSession: (vault: Address, acct: Address, sessionToken: number, expectedHook?: Address) => boolean;
  readonly onMergeHookTelemetry: (vault: Address, blockTs: bigint, patch: DiscountHookTelemetryPatch) => void;
  readonly onStatusMessage: (status: {kind: "ok" | "error"; text: string} | null) => void;
}

export const EquityCarryInstantLiquidityPanel = memo(function EquityCarryInstantLiquidityPanel(
  props: EquityCarryInstantLiquidityPanelProps,
) {
  const {
    vaultAddress,
    multiVault,
    displaySymbol,
    usdcAddr,
    totalSupply,
    navPerShareWad,
    blockTimestamp,
    depositsPaused,
    allowlistEnabled,
    discountHook,
    account,
    wrongChain,
    userDataPending,
    userShareBalance,
    userUnclaimedShares,
    userUsdcBalance,
    userShareDiscountAllowance,
    userUsdcDiscountAllowance,
    userAllowlisted,
    userJurisdictionBlocked,
    busy,
    hasWalletSigner,
    sideOverrideSignal,
    writeApprove,
    writeSwapExactIn,
    simulateSwapExactIn,
    sendTx,
    onRefreshVaultState,
    pushBusyOp,
    clearBusyOp,
    acquireWriteLock,
    releaseWriteLock,
    getSessionToken,
    isSameSession,
    onMergeHookTelemetry,
    onStatusMessage,
  } = props;

  const [scopeKey, setScopeKey] = useState<{vault: Address; account: Address | undefined; sideSeq: number}>({
    vault: vaultAddress,
    account,
    sideSeq: sideOverrideSignal?.seq ?? 0,
  });
  const [discountSide, setDiscountSide] = useState<"sell" | "buy">("sell");
  const [discountInput, setDiscountInput] = useState("");
  const [maxCapNotice, setMaxCapNotice] = useState<string | null>(null);
  const [localStatus, setLocalStatus] = useState<{kind: "ok" | "error"; text: string} | null>(null);
  const [quoteTrigger, setQuoteTrigger] = useState<{nonce: number; immediate: boolean; fresh: boolean}>({
    nonce: 0,
    immediate: false,
    fresh: false,
  });
  const [discountQuote, setDiscountQuote] = useState<{
    vault: Address;
    side: "sell" | "buy";
    amountIn: bigint;
    refreshNonce: number;
    fetchedAtMs: number;
    error: string | null;
    data: LiveDiscountQuoteData | null;
  }>({
    vault: vaultAddress,
    side: "sell",
    amountIn: 0n,
    refreshNonce: -1,
    fetchedAtMs: 0,
    error: null,
    data: null,
  });

  // Render-phase reset on vault switch, account switch, or Withdraw quick-link side signal (uses -1 sentinel).
  const incomingSideSeq = sideOverrideSignal?.seq ?? 0;
  if (scopeKey.vault !== vaultAddress) {
    setScopeKey({vault: vaultAddress, account, sideSeq: incomingSideSeq});
    setDiscountSide("sell");
    setDiscountInput("");
    setMaxCapNotice(null);
    setLocalStatus(null);
    setQuoteTrigger((prev) => ({nonce: prev.nonce + 1, immediate: false, fresh: false}));
    setDiscountQuote({
      vault: vaultAddress,
      side: "sell",
      amountIn: 0n,
      refreshNonce: -1,
      fetchedAtMs: 0,
      error: null,
      data: null,
    });
  } else if (scopeKey.account !== account) {
    setScopeKey({vault: vaultAddress, account, sideSeq: incomingSideSeq});
    setDiscountInput("");
    setMaxCapNotice(null);
    setLocalStatus(null);
    setQuoteTrigger((prev) => ({nonce: prev.nonce + 1, immediate: false, fresh: false}));
    setDiscountQuote({
      vault: vaultAddress,
      side: discountSide,
      amountIn: 0n,
      refreshNonce: -1,
      fetchedAtMs: 0,
      error: null,
      data: null,
    });
  } else if (sideOverrideSignal && scopeKey.sideSeq !== incomingSideSeq) {
    setScopeKey({vault: vaultAddress, account, sideSeq: incomingSideSeq});
    if (!busy && discountSide !== sideOverrideSignal.side) {
      setDiscountSide(sideOverrideSignal.side);
      setDiscountInput("");
      setMaxCapNotice(null);
      setLocalStatus(null);
      setQuoteTrigger((prev) => ({nonce: prev.nonce + 1, immediate: false, fresh: false}));
      setDiscountQuote({
        vault: vaultAddress,
        side: sideOverrideSignal.side,
        amountIn: 0n,
        refreshNonce: -1,
        fetchedAtMs: 0,
        error: null,
        data: null,
      });
    }
  }

  const mountedRef = useRef(true);
  const quoteSeqRef = useRef(0);
  const quoteAbortRef = useRef<AbortController | null>(null);
  const requoteAbortRef = useRef<AbortController | null>(null);
  const activeVaultRef = useRef(vaultAddress);
  const activeRefreshNonceRef = useRef(quoteTrigger.nonce);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    activeVaultRef.current = vaultAddress;
    activeRefreshNonceRef.current = quoteTrigger.nonce;
  }, [vaultAddress, quoteTrigger.nonce]);

  // Abort any in-flight post-approval re-quote on unmount or vault/account switch.
  useEffect(() => {
    return () => {
      requoteAbortRef.current?.abort();
      requoteAbortRef.current = null;
    };
  }, [vaultAddress, account]);

  const discountInputDecimals = discountSide === "sell" ? 18 : 6;
  let parsedDiscountAmountIn = 0n;
  let discountInputHasValue = false;
  let discountFormatError: string | null = null;
  try {
    discountInputHasValue = discountInput.trim().length > 0;
    if (discountInputHasValue) {
      parsedDiscountAmountIn = parseExactDecimalInput(discountInput, discountInputDecimals);
      if (parsedDiscountAmountIn > INT128_MAX) {
        parsedDiscountAmountIn = 0n;
        discountFormatError = "Amount exceeds the maximum supported swap size.";
      }
    }
  } catch (err) {
    parsedDiscountAmountIn = 0n;
    discountFormatError = decodeEquityCarryError(err);
  }

  const buyDisabledByState = !discountHook.resaleEnabled || depositsPaused;
  const buyNotAllowlisted = Boolean(account) && discountSide === "buy" && allowlistEnabled && !userAllowlisted;
  const discountPoolUnfunded = discountHook.usdcAvailable === 0n && discountHook.sharesAvailable === 0n;
  const discountSideNoLiquidity =
    discountSide === "sell" ? discountHook.usdcAvailable === 0n : discountHook.sharesAvailable === 0n;

  // Skip automatic debounced quoting on structurally halted or unfunded zero-supply pools to save RPC CUs,
  // while keeping quoting active on funded 0-inventory pools so live inventory recovery (H-1) unblocks seamlessly.
  const structurallyHalted =
    !discountHook.authorized ||
    discountHook.paused ||
    (discountPoolUnfunded && totalSupply === 0n) ||
    (discountSide === "buy" && buyDisabledByState);

  // FE-M3: Invalidate any pre-halt quote when `structurallyHalted` toggles so halt recovery (`true -> false`)
  // immediately enters loading + ?fresh=1 instead of resurrecting a stale pre-halt quote during the 350ms debounce.
  const [prevStructurallyHalted, setPrevStructurallyHalted] = useState(structurallyHalted);
  if (prevStructurallyHalted !== structurallyHalted) {
    setPrevStructurallyHalted(structurallyHalted);
    setDiscountQuote({
      vault: vaultAddress,
      side: discountSide,
      amountIn: 0n,
      refreshNonce: -1,
      fetchedAtMs: 0,
      error: null,
      data: null,
    });
    if (!structurallyHalted && parsedDiscountAmountIn > 0n && discountFormatError === null) {
      setQuoteTrigger((prev) => ({nonce: prev.nonce + 1, immediate: true, fresh: true}));
    }
  }

  const resetDiscountQuoteCache = useCallback(
    (nextVault: Address, nextSide: "sell" | "buy", opts?: {immediate?: boolean; fresh?: boolean}) => {
      quoteAbortRef.current?.abort();
      quoteAbortRef.current = null;
      quoteSeqRef.current += 1;
      setQuoteTrigger((prev) => ({
        nonce: prev.nonce + 1,
        immediate: Boolean(opts?.immediate),
        fresh: Boolean(opts?.fresh),
      }));
      setDiscountQuote({
        vault: nextVault,
        side: nextSide,
        amountIn: 0n,
        refreshNonce: -1,
        fetchedAtMs: 0,
        error: null,
        data: null,
      });
    },
    [],
  );

  const fetchDiscountQuoteFromApi = useCallback(
    async (
      reqVault: Address,
      reqSide: "sell" | "buy",
      reqAmount: bigint,
      opts?: {signal?: AbortSignal; fresh?: boolean},
    ): Promise<{quote: LiveDiscountQuoteData; poolPatch: DiscountHookTelemetryPatch}> => {
      const params = new URLSearchParams();
      if (multiVault) params.set("vault", reqVault);
      params.set("side", reqSide);
      params.set("amountIn", reqAmount.toString());
      if (opts?.fresh) params.set("fresh", "1");
      const res = await fetch(`/api/equity-carry/discount-quote?${params.toString()}`, {
        cache: "no-store",
        signal: opts?.signal,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(extractApiError(body, res.status));
      }
      const p = (await res.json()) as {
        side: "sell" | "buy";
        amountIn: string;
        executable: boolean;
        amountOut: string;
        minAmountOutDefault: string;
        navPerShareWad: string | null;
        impliedPriceWad: string | null;
        errorCode: string | null;
        reason: string | null;
        blockTimestamp: string;
        quotedAtIso: string;
        authorized?: boolean;
        paused?: boolean;
        resaleEnabled?: boolean;
        sellDiscountBps?: number;
        resaleSpreadBps?: number;
        usdcAvailable?: string;
        sharesAvailable?: string;
        remainingDailyOutflowUsdc?: string;
        maxSingleSwapUsdc?: string;
      };
      return {
        quote: {
          side: p.side,
          amountIn: BigInt(p.amountIn),
          executable: Boolean(p.executable),
          amountOut: BigInt(p.amountOut),
          minAmountOutDefault: BigInt(p.minAmountOutDefault),
          navPerShareWad: p.navPerShareWad !== null ? BigInt(p.navPerShareWad) : null,
          impliedPriceWad: p.impliedPriceWad !== null ? BigInt(p.impliedPriceWad) : null,
          errorCode: p.errorCode,
          reason: p.reason,
          blockTimestamp: BigInt(p.blockTimestamp),
          quotedAtIso: p.quotedAtIso,
        },
        poolPatch: {
          authorized: typeof p.authorized === "boolean" ? p.authorized : undefined,
          paused: typeof p.paused === "boolean" ? p.paused : undefined,
          resaleEnabled: typeof p.resaleEnabled === "boolean" ? p.resaleEnabled : undefined,
          sellDiscountBps: typeof p.sellDiscountBps === "number" ? p.sellDiscountBps : undefined,
          resaleSpreadBps: typeof p.resaleSpreadBps === "number" ? p.resaleSpreadBps : undefined,
          usdcAvailable: typeof p.usdcAvailable === "string" ? BigInt(p.usdcAvailable) : undefined,
          sharesAvailable: typeof p.sharesAvailable === "string" ? BigInt(p.sharesAvailable) : undefined,
          remainingDailyOutflowUsdc:
            typeof p.remainingDailyOutflowUsdc === "string" ? BigInt(p.remainingDailyOutflowUsdc) : undefined,
          maxSingleSwapUsdc: typeof p.maxSingleSwapUsdc === "string" ? BigInt(p.maxSingleSwapUsdc) : undefined,
        },
      };
    },
    [multiVault],
  );

  const hookAddr = discountHook.hookAddress;
  useEffect(() => {
    quoteAbortRef.current?.abort();
    quoteAbortRef.current = null;
    const reqSeq = (quoteSeqRef.current += 1);
    const reqVault = vaultAddress;
    const reqSide = discountSide;
    const reqAmount = parsedDiscountAmountIn;
    const reqNonce = quoteTrigger.nonce;
    const reqFresh = quoteTrigger.fresh;
    const delayMs = quoteTrigger.immediate ? 0 : 350;

    if (!hookAddr || reqAmount <= 0n || discountFormatError !== null || structurallyHalted) {
      return;
    }

    const controller = new AbortController();
    quoteAbortRef.current = controller;

    const timer = setTimeout(() => {
      void (async () => {
        try {
          const {quote, poolPatch} = await fetchDiscountQuoteFromApi(reqVault, reqSide, reqAmount, {
            signal: controller.signal,
            fresh: reqFresh,
          });
          if (
            controller.signal.aborted ||
            reqSeq !== quoteSeqRef.current ||
            reqVault !== activeVaultRef.current
          ) {
            return;
          }
          onMergeHookTelemetry(reqVault, quote.blockTimestamp, poolPatch);
          setDiscountQuote({
            vault: reqVault,
            side: reqSide,
            amountIn: reqAmount,
            refreshNonce: reqNonce,
            fetchedAtMs: Date.now(),
            error: null,
            data: quote,
          });
        } catch (err) {
          if (
            controller.signal.aborted ||
            reqSeq !== quoteSeqRef.current ||
            reqVault !== activeVaultRef.current
          ) {
            return;
          }
          setDiscountQuote({
            vault: reqVault,
            side: reqSide,
            amountIn: reqAmount,
            refreshNonce: reqNonce,
            fetchedAtMs: Date.now(),
            error: decodeEquityCarryError(err),
            data: null,
          });
        } finally {
          if (quoteAbortRef.current === controller) {
            quoteAbortRef.current = null;
          }
        }
      })();
    }, delayMs);

    return () => {
      clearTimeout(timer);
      controller.abort();
      if (quoteAbortRef.current === controller) {
        quoteAbortRef.current = null;
      }
    };
  }, [
    discountFormatError,
    discountSide,
    fetchDiscountQuoteFromApi,
    hookAddr,
    onMergeHookTelemetry,
    parsedDiscountAmountIn,
    quoteTrigger.fresh,
    quoteTrigger.immediate,
    quoteTrigger.nonce,
    structurallyHalted,
    vaultAddress,
  ]);

  const activeDiscountQuote: {
    vault: Address;
    side: "sell" | "buy";
    amountIn: bigint;
    loading: boolean;
    error: string | null;
    data: LiveDiscountQuoteData | null;
  } | null = !hookAddr || parsedDiscountAmountIn <= 0n || discountFormatError !== null || structurallyHalted
    ? null
    : discountQuote.vault === vaultAddress &&
        discountQuote.side === discountSide &&
        discountQuote.amountIn === parsedDiscountAmountIn &&
        discountQuote.refreshNonce === quoteTrigger.nonce
      ? {
          vault: vaultAddress,
          side: discountSide,
          amountIn: parsedDiscountAmountIn,
          loading: false,
          error: discountQuote.error,
          data: discountQuote.data,
        }
      : {
          vault: vaultAddress,
          side: discountSide,
          amountIn: parsedDiscountAmountIn,
          loading: true,
          error: null,
          data: null,
        };

  const setPanelStatus = useCallback(
    (next: {kind: "ok" | "error"; text: string} | null) => {
      setLocalStatus(next);
      if (next !== null) {
        onStatusMessage(null);
      }
    },
    [onStatusMessage],
  );

  const reportError = (text: string) => {
    setPanelStatus({kind: "error", text});
  };

  const handleDiscountSwap = async () => {
    if (!account) return;
    if (!hasWalletSigner) {
      reportError("Wallet signer is still initializing; retry in a moment.");
      return;
    }
    if (userJurisdictionBlocked) {
      reportError("This wallet is restricted by compliance controls.");
      return;
    }
    if (!discountHook.authorized) {
      reportError("This instant liquidity pool is not currently authorized on the router.");
      return;
    }
    if (discountHook.paused) {
      reportError("The instant liquidity pool is currently paused by risk controls.");
      return;
    }
    const reqSide = discountSide;
    const isUserSell = reqSide === "sell";
    const isBuyDiscount = discountHook.resaleSpreadBps < 0;
    if (!isUserSell && buyDisabledByState) {
      const buyNoun = isBuyDiscount ? "Discount buys" : "Instant buys";
      reportError(
        depositsPaused
          ? `${buyNoun} are temporarily paused while vault deposits are paused.`
          : `${buyNoun} are currently disabled on this pool.`,
      );
      return;
    }
    if (!isUserSell && buyNotAllowlisted) {
      reportError("This wallet is not yet allowlisted for this vault.");
      return;
    }

    const initiatorAccount = account;
    const initiatorVault = vaultAddress;
    const initiatorHook = discountHook.hookAddress;
    const initiatorSession = getSessionToken();
    const stillSameSession = () =>
      mountedRef.current && isSameSession(initiatorVault, initiatorAccount, initiatorSession, initiatorHook);
    if (!acquireWriteLock(initiatorVault, initiatorAccount)) return;

    let amountIn: bigint;
    try {
      amountIn = parseExactDecimalInput(discountInput, isUserSell ? 18 : 6);
    } catch (err) {
      releaseWriteLock(initiatorVault, initiatorAccount);
      reportError(decodeEquityCarryError(err));
      return;
    }
    if (amountIn > INT128_MAX) {
      releaseWriteLock(initiatorVault, initiatorAccount);
      reportError("Amount exceeds the maximum supported swap size.");
      return;
    }
    if (isUserSell && amountIn > userShareBalance) {
      releaseWriteLock(initiatorVault, initiatorAccount);
      reportError(`Amount exceeds your ${displaySymbol} balance (${fmtShares(userShareBalance, 4)} ${displaySymbol}).`);
      return;
    }
    if (!isUserSell && amountIn > userUsdcBalance) {
      releaseWriteLock(initiatorVault, initiatorAccount);
      reportError(`Insufficient USDC balance in your wallet (available: ${fmtUsd(userUsdcBalance)}).`);
      return;
    }

    const liveQ = activeDiscountQuote?.data;
    if (!liveQ || !liveQ.executable || liveQ.amountOut <= 0n) {
      releaseWriteLock(initiatorVault, initiatorAccount);
      reportError(liveQ?.reason ?? "Wait for an executable on-chain quote before submitting.");
      return;
    }

    // FE-M1 defense-in-depth: never submit an on-chain floor looser than the displayed `Minimum Received`.
    const baseMinOut = computeDiscountSwapMinOut(liveQ.amountOut, 50);
    const clickedMinOut = liveQ.minAmountOutDefault > baseMinOut ? liveQ.minAmountOutDefault : baseMinOut;
    const inputTokenAddress = isUserSell ? initiatorVault : usdcAddr;
    const currentAllowance = isUserSell ? userShareDiscountAllowance : userUsdcDiscountAllowance;
    const needsApproval = currentAllowance < amountIn;
    const quoteStale = isDiscountQuoteStale(discountQuote.fetchedAtMs);
    const approveLabel = isUserSell
      ? `Approve ${displaySymbol} for Instant Exit`
      : isBuyDiscount
        ? "Approve USDC for Discount Buy"
        : "Approve USDC for Instant Buy";
    const swapLabel = isUserSell
      ? "Instant Exit to USDC"
      : isBuyDiscount
        ? `Buy ${displaySymbol} at Discount`
        : `Buy ${displaySymbol} from Pool`;

    let effectiveMinOut = clickedMinOut;
    let effectiveBlockTs = liveQ.blockTimestamp;

    const restoreExactDefaultFloor = () => {
      setDiscountQuote((prev) =>
        prev.data && prev.data.amountOut > 0n
          ? {
              ...prev,
              data: {
                ...prev.data,
                minAmountOutDefault: computeDiscountSwapMinOut(prev.data.amountOut, 50),
              },
            }
          : prev,
      );
    };

    const runFreshRequote = async (minFloor: bigint, parallelRefresh?: Promise<void>): Promise<boolean> => {
      requoteAbortRef.current?.abort();
      const controller = new AbortController();
      requoteAbortRef.current = controller;
      const requoteOpId = pushBusyOp(initiatorVault, initiatorAccount, "tx", "Refreshing quote");
      const refreshWithAbort = parallelRefresh
        ? parallelRefresh.then(() => {
            if (!stillSameSession()) controller.abort();
          })
        : undefined;
      try {
        const quotePromise = fetchDiscountQuoteFromApi(initiatorVault, reqSide, amountIn, {
          signal: controller.signal,
          fresh: true,
        });
        const [{quote: freshQ, poolPatch}] = refreshWithAbort
          ? await Promise.all([quotePromise, refreshWithAbort])
          : [await quotePromise];
        if (controller.signal.aborted || !stillSameSession()) return false;
        onMergeHookTelemetry(initiatorVault, freshQ.blockTimestamp, poolPatch);
        const freshMinOut = freshQ.amountOut > 0n ? computeDiscountSwapMinOut(freshQ.amountOut, 50) : 0n;
        const enforcedMinOut = freshMinOut > minFloor ? freshMinOut : minFloor;
        setDiscountQuote({
          vault: initiatorVault,
          side: reqSide,
          amountIn,
          refreshNonce: activeRefreshNonceRef.current,
          fetchedAtMs: Date.now(),
          error: null,
          data: {
            ...freshQ,
            minAmountOutDefault:
              freshQ.executable && freshQ.amountOut >= minFloor ? enforcedMinOut : freshQ.minAmountOutDefault,
          },
        });
        if (!freshQ.executable || freshQ.amountOut <= 0n) {
          reportError(freshQ.reason ?? "Swap is no longer executable on-chain; review the refreshed pool status.");
          return false;
        }
        if (freshQ.amountOut < minFloor) {
          reportError(
            "Live execution price moved outside your 0.50% slippage protection; review the refreshed quote and retry.",
          );
          return false;
        }
        effectiveMinOut = enforcedMinOut;
        effectiveBlockTs = freshQ.blockTimestamp;
        return true;
      } catch (err) {
        // Only await sibling `refreshWithAbort` when the session is still active (e.g. quote 502);
        // on vault/account switch or unmount abort, release `busyOp` and `writeLock` immediately (`FC3-L2`).
        if (refreshWithAbort && !controller.signal.aborted && stillSameSession()) {
          await refreshWithAbort.catch(() => undefined);
        }
        if (stillSameSession()) {
          // Invalidate pre-approval cached quote so immediate retry must re-quote fresh on-chain.
          resetDiscountQuoteCache(initiatorVault, reqSide, {immediate: true, fresh: true});
          reportError(`Refreshing quote: ${decodeEquityCarryError(err)}`);
        }
        return false;
      } finally {
        if (requoteAbortRef.current === controller) {
          requoteAbortRef.current = null;
        }
        clearBusyOp(requoteOpId);
      }
    };

    setLocalStatus(null);
    onStatusMessage(null);
    try {
      // FE-M2: When quote is >60s stale, re-quote fresh BEFORE spending mainnet gas on ERC-20 approval.
      if (quoteStale) {
        const stillExecutable = await runFreshRequote(effectiveMinOut);
        if (!stillExecutable || !stillSameSession()) {
          return;
        }
      }

      if (needsApproval) {
        // FE-O2: Overlap post-approval vault state refresh with the post-approval ?fresh=1 quote to cut 1+ RTT.
        const approved = await sendTx(
          approveLabel,
          () =>
            writeApprove({
              account: initiatorAccount,
              tokenAddress: inputTokenAddress,
              spender: discountHook.routerAddress,
              amount: amountIn,
            }),
          undefined,
          setPanelStatus,
          undefined,
          true,
        );
        if (!approved || !stillSameSession()) {
          if (stillSameSession()) restoreExactDefaultFloor();
          return;
        }
        const postApproveOk = await runFreshRequote(effectiveMinOut, onRefreshVaultState());
        if (!postApproveOk || !stillSameSession()) {
          return;
        }
      }

      const nowSec = BigInt(Math.floor(Date.now() / 1000));
      const chainTs =
        blockTimestamp !== null && blockTimestamp > effectiveBlockTs ? blockTimestamp : effectiveBlockTs;
      const deadline = (nowSec > chainTs ? nowSec : chainTs) + 600n;

      const swapOutcomeBox: {current: "confirmed" | "rejected" | "failed"} = {current: "failed"};
      const swapped = await sendTx(
        swapLabel,
        () =>
          writeSwapExactIn({
            account: initiatorAccount,
            routerAddress: discountHook.routerAddress,
            hookAddress: discountHook.hookAddress,
            isUserSell,
            amountIn,
            minAmountOut: effectiveMinOut,
            receiver: initiatorAccount,
            deadline,
          }),
        async () => {
          await simulateSwapExactIn({
            account: initiatorAccount,
            routerAddress: discountHook.routerAddress,
            hookAddress: discountHook.hookAddress,
            isUserSell,
            amountIn,
            minAmountOut: effectiveMinOut,
            receiver: initiatorAccount,
            deadline,
          });
        },
        setPanelStatus,
        (outcome) => {
          swapOutcomeBox.current = outcome;
        },
      );
      if (!stillSameSession()) return;
      if (swapped) {
        setDiscountInput("");
        setMaxCapNotice(null);
        resetDiscountQuoteCache(initiatorVault, reqSide);
      } else if (swapOutcomeBox.current === "rejected") {
        // FE-M1: Restore exact 0.50% floor in UI state on wallet rejection so displayed Minimum Received
        // matches the "0.50% floor" label and any retry click without wasting a ?fresh=1 RPC call.
        restoreExactDefaultFloor();
      } else {
        // Refresh both the on-chain quote and vault/allowance state after any simulation or tx revert
        // (skipping unnecessary RPC refreshes when the user simply clicked Reject in their wallet).
        resetDiscountQuoteCache(initiatorVault, reqSide, {immediate: true, fresh: true});
        void onRefreshVaultState();
      }
    } finally {
      releaseWriteLock(initiatorVault, initiatorAccount);
    }
  };

  const exceedsDiscountBalanceWarning =
    account && !userDataPending && parsedDiscountAmountIn > 0n
      ? discountSide === "sell"
        ? parsedDiscountAmountIn > userShareBalance
          ? `Exceeds your wallet balance (${fmtShares(userShareBalance, 4)} ${displaySymbol} available).`
          : null
        : parsedDiscountAmountIn > userUsdcBalance
          ? `Exceeds your wallet balance (${fmtUsd(userUsdcBalance)} available).`
          : null
      : null;

  const discountInlineHint = discountFormatError ?? exceedsDiscountBalanceWarning;
  const discountNeedsApproval = Boolean(
    parsedDiscountAmountIn > 0n &&
      (discountSide === "sell"
        ? userShareDiscountAllowance < parsedDiscountAmountIn
        : userUsdcDiscountAllowance < parsedDiscountAmountIn),
  );

  const isResaleDiscount = discountHook.resaleSpreadBps < 0;
  const buyModeTitle = isResaleDiscount ? "Discount Buy" : "Instant Buy";
  const buyActionPhrase = isResaleDiscount ? `Buy ${displaySymbol} at Discount` : `Buy ${displaySymbol} from Pool`;

  // FE-E1: Match all panel tx labels independent of active `discountSide` so pending Buy txs retain
  // their busy label and `aria-busy` across vault tab round-trips (`frQQQ -> frSPY -> frQQQ`).
  const isPanelBusy =
    busy === `Approve ${displaySymbol} for Instant Exit` ||
    busy === "Instant Exit to USDC" ||
    busy === "Approve USDC for Discount Buy" ||
    busy === "Approve USDC for Instant Buy" ||
    busy === `Buy ${displaySymbol} at Discount` ||
    busy === `Buy ${displaySymbol} from Pool` ||
    busy === "Refreshing quote";

  const discountSwapButtonLabel = isPanelBusy
    ? `${busy}...`
    : !account
      ? "Connect Wallet to Swap"
      : wrongChain
        ? `Switch to ${EXPECTED_CHAIN.name}`
        : userDataPending
          ? "Loading Wallet..."
          : userJurisdictionBlocked
            ? "Wallet Restricted"
            : buyNotAllowlisted
              ? "Wallet Not Allowlisted"
              : !discountHook.authorized
                ? "Router Syncing"
                : discountHook.paused
                  ? "Instant Pool Paused"
                  : discountSide === "buy" && buyDisabledByState
                    ? depositsPaused
                      ? `${buyModeTitle}s Paused`
                      : `${buyModeTitle}s Disabled`
                    : discountPoolUnfunded
                      ? "Pool Unfunded"
                      : discountSideNoLiquidity
                        ? discountSide === "sell"
                          ? "No USDC Buffer Available"
                          : "No Pool Share Inventory"
                        : activeDiscountQuote?.loading
                          ? "Quoting On-Chain..."
                          : activeDiscountQuote?.error
                            ? "Quote Unavailable"
                            : activeDiscountQuote?.data && !activeDiscountQuote.data.executable
                              ? "Swap Unavailable"
                              : discountSide === "sell"
                                ? discountNeedsApproval
                                  ? `Approve & Instant Exit ${displaySymbol}`
                                  : `Instant Exit ${displaySymbol} to USDC`
                                : discountNeedsApproval
                                  ? `Approve & ${buyActionPhrase}`
                                  : buyActionPhrase;

  const discountStatusPill = !discountHook.authorized
    ? {label: "Router Syncing", tone: "border border-warn/30 bg-warn-faint text-warn"}
    : discountHook.paused
      ? {label: "Paused", tone: "border border-warn/30 bg-warn-faint text-warn"}
      : discountPoolUnfunded
        ? {label: "Unfunded", tone: "border border-line bg-surface text-ink-faint"}
        : discountHook.usdcAvailable > 0n
          ? {
              label: `Live · ${fmtUsdTelemetry(discountHook.usdcAvailable)} Buffer`,
              tone: "border border-ok/30 bg-ok-faint text-ok",
            }
          : {
              label: `Live · ${fmtShares(discountHook.sharesAvailable, 2)} ${displaySymbol}`,
              tone: "border border-ok/30 bg-ok-faint text-ok",
            };

  const maxAgeHours = Math.max(1, Math.round(Number(discountHook.maxPrimaryFeedAge) / 3600));

  const handleInputChange = (nextVal: string) => {
    setDiscountInput(nextVal);
    setMaxCapNotice(null);
    setLocalStatus(null);
    let nextParsed = 0n;
    const trimmed = nextVal.trim();
    if (trimmed.length > 0) {
      try {
        const val = parseExactDecimalInput(trimmed, discountInputDecimals);
        if (val <= INT128_MAX) nextParsed = val;
      } catch {
        nextParsed = 0n;
      }
    }
    if (nextParsed <= 0n || nextParsed !== parsedDiscountAmountIn) {
      resetDiscountQuoteCache(vaultAddress, discountSide, {immediate: false, fresh: false});
    }
  };

  const handleClickMax = () => {
    const {amount, cappedByPool} = computeCappedMaxInput({
      side: discountSide,
      userShareBalance,
      userUsdcBalance,
      navPerShareWad,
      hook: discountHook,
    });
    if (amount <= 0n) return;
    setDiscountInput(formatUnits(amount, discountInputDecimals));
    setLocalStatus(null);
    setMaxCapNotice(
      cappedByPool
        ? discountSide === "sell"
          ? "Capped to estimated pool USDC buffer & swap limits."
          : "Capped to estimated available pool share inventory."
        : null,
    );
    resetDiscountQuoteCache(vaultAddress, discountSide, {immediate: true, fresh: false});
  };

  return (
    <section
      id="ecv-instant-liquidity"
      data-testid="ecv-discount-hook-panel"
      className="panel border-line-strong bg-raised p-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-lg font-semibold text-ink">Instant Liquidity Pool</h3>
            <span className="rounded-pill border border-line bg-surface px-2.5 py-0.5 text-[11px] font-medium text-ink-muted">
              Uniswap v4 Discount Hook
            </span>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-ink-muted">
            Sell {displaySymbol} instantly for USDC without waiting for the quarterly redemption window, or buy recycled{" "}
            {displaySymbol} inventory{" "}
            {isResaleDiscount
              ? "at a discount to live NAV"
              : discountHook.resaleSpreadBps === 0
                ? "at live NAV"
                : "directly from the pool"}
            . Powered by non-custodial Uniswap v4 atomic settlement with on-chain Chainlink 24/5 &amp; vault risk
            circuit breakers.
          </p>
        </div>
        <span className={`tnum shrink-0 rounded-pill px-3 py-1 text-xs font-semibold ${discountStatusPill.tone}`}>
          {discountStatusPill.label}
        </span>
      </div>

      {/* Live Pool Telemetry Strip */}
      <div className="mt-4 grid gap-3 sm:grid-cols-3">
        <div className="rounded-card border border-line bg-surface p-3.5">
          <div className="running-head text-accent">Instant Exit USDC Buffer</div>
          <div className="tnum mt-1 text-lg font-bold text-ink" data-testid="ecv-discount-usdc-available">
            {fmtUsdTelemetry(discountHook.usdcAvailable)}{" "}
            <span className="text-xs font-semibold text-ink-faint">USDC</span>
          </div>
          <div className="tnum mt-0.5 text-[11px] text-ink-faint">
            24h cap left: {fmtUsdTelemetry(discountHook.remainingDailyOutflowUsdc)} · Max/swap:{" "}
            {fmtUsdCompact(discountHook.maxSingleSwapUsdc)}
          </div>
        </div>

        <div className="rounded-card border border-line bg-surface p-3.5">
          <div className="running-head text-ink-faint">{buyModeTitle} Inventory</div>
          <div className="tnum mt-1 text-lg font-bold text-ink" data-testid="ecv-discount-shares-available">
            {fmtShares(discountHook.sharesAvailable, 4)}{" "}
            <span className="text-xs font-semibold text-ink-faint">{displaySymbol}</span>
          </div>
          <div className="mt-0.5 text-[11px] text-ink-faint">
            {discountHook.sharesAvailable > 0n
              ? `Available immediately via ${buyModeTitle}`
              : "Populates automatically from Instant Exits"}
          </div>
        </div>

        <div className="rounded-card border border-line bg-surface p-3.5">
          <div className="running-head text-ink-faint">On-Chain Pricing Rules</div>
          <div className="tnum mt-1 text-sm font-semibold text-ink">
            Exit: {((10_000 - discountHook.sellDiscountBps) / 10_000).toFixed(3)}x NAV{" "}
            <span className="text-xs font-normal text-ink-faint">
              (-{fmtPctCleanBps(discountHook.sellDiscountBps)}%)
            </span>
          </div>
          <div className="tnum mt-0.5 text-[11px] text-ink-muted">
            Buy:{" "}
            {!buyDisabledByState
              ? `${((10_000 + discountHook.resaleSpreadBps) / 10_000).toFixed(3)}x NAV (${
                  discountHook.resaleSpreadBps < 0
                    ? `-${fmtPctCleanBps(Math.abs(discountHook.resaleSpreadBps))}%`
                    : discountHook.resaleSpreadBps === 0
                      ? "at NAV"
                      : `+${fmtPctCleanBps(discountHook.resaleSpreadBps)}%`
                })`
              : depositsPaused
                ? "Paused (vault deposits paused)"
                : "Disabled"}
          </div>
        </div>
      </div>

      <p className="tnum mt-2.5 text-[11px] text-ink-faint">
        Chainlink 24/5 equity feed (pauses automatically during extended market closures &gt;{maxAgeHours}h) · Exit NAV
        includes conservative accrued-fee haircuts ({fmtPctBps(discountHook.mgmtFeeHaircutBps)} mgmt +{" "}
        {fmtPctBps(discountHook.vaultPerfFeeBps)} above-HWM perf).
      </p>

      {discountPoolUnfunded && (
        <div
          role="status"
          aria-live="polite"
          className="mt-3 rounded-card border border-line bg-surface px-4 py-3 text-xs text-ink-muted"
        >
          {totalSupply === 0n
            ? `The ${displaySymbol} Instant Liquidity Pool is deployed on ${EXPECTED_CHAIN.name} and will be funded once vault supply is active.`
            : `The ${displaySymbol} Instant Liquidity Pool currently has $0.00 USDC buffer and 0 ${displaySymbol} share inventory.`}
        </div>
      )}

      {/* Mode Switcher + Swap Ticket */}
      <div className="mt-4 rounded-card border border-line bg-surface p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div
            role="group"
            aria-label="Instant Liquidity Pool mode"
            className="flex flex-wrap gap-1 rounded-card border border-line bg-raised p-0.5 text-xs"
          >
            <button
              type="button"
              data-testid="ecv-discount-mode-sell"
              aria-pressed={discountSide === "sell"}
              disabled={Boolean(busy)}
              onClick={() => {
                if (discountSide !== "sell") {
                  setDiscountSide("sell");
                  setDiscountInput("");
                  setMaxCapNotice(null);
                  setLocalStatus(null);
                  resetDiscountQuoteCache(vaultAddress, "sell");
                }
              }}
              className={`min-h-[34px] rounded-[8px] px-3.5 py-1.5 font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                discountSide === "sell" ? "bg-navy text-on-navy" : "text-ink-muted hover:text-ink"
              }`}
            >
              Instant Exit ({displaySymbol} → USDC)
            </button>
            <button
              type="button"
              data-testid="ecv-discount-mode-buy"
              aria-pressed={discountSide === "buy"}
              disabled={Boolean(busy)}
              onClick={() => {
                if (discountSide !== "buy") {
                  setDiscountSide("buy");
                  setDiscountInput("");
                  setMaxCapNotice(null);
                  setLocalStatus(null);
                  resetDiscountQuoteCache(vaultAddress, "buy");
                }
              }}
              className={`min-h-[34px] rounded-[8px] px-3.5 py-1.5 font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                discountSide === "buy" ? "bg-navy text-on-navy" : "text-ink-muted hover:text-ink"
              }`}
            >
              {buyModeTitle} (USDC → {displaySymbol})
            </button>
          </div>

          <span className="tnum text-xs text-ink-faint">
            Slippage protection: <strong className="font-semibold text-ink">0.50%</strong> · 10m deadline
          </span>
        </div>

        {buyNotAllowlisted && !userDataPending && (
          <div className="mt-3 rounded-card border border-warn/30 bg-warn-faint px-3.5 py-2.5 text-xs text-warn">
            This vault currently restricts new share acquisitions to allowlisted wallets. Your connected wallet is not
            allowlisted for {buyModeTitle}.
          </div>
        )}

        {discountSide === "buy" && !discountPoolUnfunded && discountHook.sharesAvailable === 0n && (
          <div className="mt-3 rounded-card border border-line bg-raised px-3.5 py-2.5 text-xs text-ink-muted">
            No {displaySymbol} share inventory is currently held in the pool. {buyModeTitle}s open automatically as soon
            as holders exit via Instant Exit.
          </div>
        )}

        {discountSide === "sell" && !discountPoolUnfunded && discountHook.usdcAvailable === 0n && (
          <div className="mt-3 rounded-card border border-line bg-raised px-3.5 py-2.5 text-xs text-ink-muted">
            No USDC buffer is currently available for Instant Exit. Buffer refills automatically from {buyModeTitle}s or
            treasury replenishment.
          </div>
        )}

        <div className="mt-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <label htmlFor="ecv-discount-amount" className="font-medium text-ink">
              {discountSide === "sell" ? `Sell Amount (${displaySymbol})` : "Pay Amount (USDC)"}
            </label>
            <span className="tnum text-ink-faint">
              Wallet balance:{" "}
              <strong className="font-semibold text-ink">
                {account
                  ? userDataPending
                    ? "Loading..."
                    : discountSide === "sell"
                      ? `${fmtShares(userShareBalance, 4)} ${displaySymbol}`
                      : fmtUsd(userUsdcBalance)
                  : "—"}
              </strong>
            </span>
          </div>

          {discountSide === "sell" && account && userUnclaimedShares > 0n && (
            <p className="tnum mt-1 text-[11px] text-accent">
              You also have {fmtShares(userUnclaimedShares, 4)} settled {displaySymbol} active in the vault — click{" "}
              <em>Claim {displaySymbol}</em> in the Deposit card to move them to your wallet for instant exit.
            </p>
          )}

          <div
            className="op-field relative mt-1.5 flex items-center"
            data-invalid={Boolean(discountInlineHint) ? "true" : "false"}
          >
            <input
              id="ecv-discount-amount"
              data-testid="ecv-discount-amount-input"
              type="text"
              inputMode="decimal"
              disabled={Boolean(busy) || structurallyHalted}
              value={discountInput}
              aria-invalid={Boolean(discountInlineHint)}
              aria-describedby={
                discountInlineHint ? "ecv-discount-hint" : maxCapNotice ? "ecv-discount-cap-notice" : undefined
              }
              onChange={(e) => handleInputChange(e.target.value)}
              className="tnum w-full bg-transparent py-2.5 pl-3.5 pr-16 text-base font-medium text-ink outline-none placeholder:text-ink-faint disabled:cursor-not-allowed disabled:opacity-60"
              placeholder={discountSide === "sell" ? "100.00" : "1000.00"}
            />
            <button
              type="button"
              aria-label={discountSide === "sell" ? "Max shares instant exit" : `Max USDC ${buyModeTitle.toLowerCase()}`}
              disabled={
                Boolean(busy) ||
                structurallyHalted ||
                !account ||
                userDataPending ||
                (discountSide === "sell" ? userShareBalance === 0n : userUsdcBalance === 0n)
              }
              onClick={handleClickMax}
              className="absolute right-2 min-h-[30px] rounded-[7px] border border-line bg-surface px-2.5 py-1 text-xs font-semibold text-accent transition-colors hover:border-accent hover:bg-accent-faint disabled:cursor-not-allowed disabled:border-line disabled:bg-surface disabled:text-ink-faint"
            >
              MAX
            </button>
          </div>
          {discountInlineHint && (
            <p id="ecv-discount-hint" className="mt-1.5 text-xs font-medium text-warn">
              {discountInlineHint}
            </p>
          )}
          {!discountInlineHint && maxCapNotice && (
            <p id="ecv-discount-cap-notice" role="status" aria-live="polite" className="mt-1.5 text-[11px] text-ink-muted">
              {maxCapNotice}
            </p>
          )}
        </div>

        {/* Live Quote Output / Circuit-Breaker Box */}
        {activeDiscountQuote && (
          <div
            data-testid="ecv-discount-quote-box"
            role={activeDiscountQuote.error ? "alert" : "status"}
            aria-live={activeDiscountQuote.error ? "assertive" : "polite"}
            aria-busy={activeDiscountQuote.loading || undefined}
            className={`mt-4 rounded-card border px-4 py-3 text-xs ${
              activeDiscountQuote.loading
                ? "border-line bg-raised text-ink-muted"
                : activeDiscountQuote.error
                  ? "border-danger/30 bg-danger-faint text-danger"
                  : activeDiscountQuote.data?.executable
                    ? "border-ok/30 bg-ok-faint text-ink"
                    : "border-warn/30 bg-warn-faint text-warn"
            }`}
          >
            {activeDiscountQuote.loading ? (
              <div className="flex items-center justify-between gap-2">
                <span>Quoting exact on-chain execution via Uniswap v4 Discount Hook...</span>
              </div>
            ) : activeDiscountQuote.error ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>Quote check failed: {activeDiscountQuote.error}</span>
                <button
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() =>
                    resetDiscountQuoteCache(vaultAddress, discountSide, {immediate: true, fresh: true})
                  }
                  className="inline-flex min-h-[32px] items-center rounded-pill border border-danger/40 bg-raised px-3 py-1 text-[11px] font-semibold text-danger disabled:cursor-not-allowed disabled:opacity-60"
                >
                  Retry
                </button>
              </div>
            ) : activeDiscountQuote.data?.executable ? (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-ink">
                    Estimated Receive:{" "}
                    <strong className="tnum text-sm text-ok" data-testid="ecv-discount-quote-out">
                      {discountSide === "sell"
                        ? `${fmtUsdQuote(activeDiscountQuote.data.amountOut)} USDC`
                        : `${fmtShares(activeDiscountQuote.data.amountOut, 4)} ${displaySymbol}`}
                    </strong>
                  </span>
                  <button
                    type="button"
                    disabled={Boolean(busy)}
                    onClick={() =>
                      resetDiscountQuoteCache(vaultAddress, discountSide, {immediate: true, fresh: true})
                    }
                    className="u-link inline-flex min-h-[32px] items-center px-1.5 text-[11px] font-semibold text-accent hover:text-ink disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    Refresh quote
                  </button>
                </div>
                <div className="tnum grid gap-2 border-t border-line/60 pt-2 text-[11px] text-ink-muted sm:grid-cols-3">
                  <div>
                    <span className="block text-ink-faint">Minimum Received (0.50% floor)</span>
                    <strong className="font-semibold text-ink">
                      {discountSide === "sell"
                        ? `${fmtUsdQuote(activeDiscountQuote.data.minAmountOutDefault, "floor")} USDC`
                        : `${fmtShares(activeDiscountQuote.data.minAmountOutDefault, 4, "floor")} ${displaySymbol}`}
                    </strong>
                  </div>
                  <div>
                    <span className="block text-ink-faint">Implied Execution Price</span>
                    <strong className="font-semibold text-ink">
                      {activeDiscountQuote.data.impliedPriceWad !== null
                        ? `${fmtUsdWad(activeDiscountQuote.data.impliedPriceWad)} / ${displaySymbol}`
                        : "—"}
                    </strong>
                  </div>
                  <div>
                    <span className="block text-ink-faint">
                      {discountSide === "sell" ? "Conservative Exit NAV" : "Live Vault NAV"}
                      {fmtUtcTime(activeDiscountQuote.data.quotedAtIso)
                        ? ` · ${fmtUtcTime(activeDiscountQuote.data.quotedAtIso)}`
                        : ""}
                    </span>
                    <strong className="font-semibold text-ink">
                      {activeDiscountQuote.data.navPerShareWad !== null
                        ? fmtUsdWad(activeDiscountQuote.data.navPerShareWad)
                        : "—"}
                    </strong>
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>{activeDiscountQuote.data?.reason ?? "Swap is currently unavailable on-chain."}</span>
                <button
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() =>
                    resetDiscountQuoteCache(vaultAddress, discountSide, {immediate: true, fresh: true})
                  }
                  className="u-link inline-flex min-h-[32px] shrink-0 items-center px-1.5 text-[11px] font-semibold text-warn hover:text-ink disabled:cursor-not-allowed disabled:opacity-60"
                >
                  Re-check
                </button>
              </div>
            )}
          </div>
        )}

        {/* Local panel status notice so confirmations/reverts stay visible while scrolled to #ecv-instant-liquidity */}
        {localStatus && (
          <div
            data-testid="ecv-discount-local-status"
            role={localStatus.kind === "error" ? "alert" : "status"}
            aria-live={localStatus.kind === "error" ? "assertive" : "polite"}
            className={`mt-3 rounded-card border px-3.5 py-2.5 text-xs ${
              localStatus.kind === "ok"
                ? "border-ok/30 bg-ok-faint text-ok"
                : "border-danger/30 bg-danger-faint text-danger"
            }`}
          >
            {localStatus.text}
          </div>
        )}

        <button
          type="button"
          data-testid="ecv-discount-swap-btn"
          aria-busy={isPanelBusy || undefined}
          disabled={
            Boolean(busy) ||
            wrongChain ||
            !account ||
            userDataPending ||
            userJurisdictionBlocked ||
            buyNotAllowlisted ||
            !discountHook.authorized ||
            discountHook.paused ||
            (discountSide === "buy" && buyDisabledByState) ||
            discountPoolUnfunded ||
            discountSideNoLiquidity ||
            Boolean(discountInlineHint) ||
            parsedDiscountAmountIn === 0n ||
            !activeDiscountQuote ||
            activeDiscountQuote.loading ||
            Boolean(activeDiscountQuote.error) ||
            !activeDiscountQuote.data?.executable ||
            activeDiscountQuote.data.amountOut <= 0n
          }
          onClick={() => void handleDiscountSwap()}
          className="op-action mt-4 min-h-[44px] w-full px-4 py-3 text-sm"
        >
          {discountSwapButtonLabel}
        </button>
      </div>
    </section>
  );
});
