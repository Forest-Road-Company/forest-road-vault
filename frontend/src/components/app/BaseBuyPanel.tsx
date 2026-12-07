"use client";

import {useEffect, useId, useRef, useState} from "react";
import {formatEther, formatUnits, parseUnits} from "viem";
import {useAccount} from "wagmi";
import {
  BASE_BRIDGE,
  BASE_PINNED_BUY_COMPOSERS,
  baseApiErrorMessage,
  parseBaseBindings,
  type BaseBridgeBindings,
} from "@/lib/baseBridge";
import {baseBuyBuildEnabled, basePrimaryMintBuildEnabled} from "@/lib/multichainFlags";
import {
  assertBaseJournalWritable,
  baseBuyStorageKey,
  loadBaseBuyRecords,
  removeBaseBuyRecord,
  saveBaseBuyRecord,
  withBaseCrossTabLock,
  type BaseBuyJournalRecord,
} from "@/lib/baseJournal";
import {
  assertBaseCctpBuyQuote,
  assertBaseQuoteLive,
  parseBaseCctpBuyQuote,
  type BaseCctpBuyInput,
  type BaseCctpBuyQuote,
  type BaseCctpFinality,
} from "@/lib/baseQuotes";
import {
  BASE_CHAIN_ID,
  assertErc20ApproveResult,
  baseErrorMessage,
  buildErc20ApproveCall,
  readBaseAllowance,
  readBaseNativeBalance,
  readBaseTokenBalance,
  switchToBase,
  type BaseProvider,
} from "@/lib/baseWallet";
import {
  DEFAULT_NATIVE_USD_18,
  nativeFeeToUsd18,
  normalizeTo18,
  parseSmartRouteRanking,
  reconcileSmartRouteRanking,
  sharePricesConsistent,
  sharesToUsd18,
  type SmartRouteRanking,
  type SmartRouteVenue,
} from "@/lib/chainSmartRouter";
import {
  assertCurveExchangeResult,
  assertCurveQuoteLive,
  assertCurveSwapQuote,
  parseCurveSwapQuote,
  type CurveSwapQuote,
} from "@/lib/curvePoolQuote";
import {BaseBuyTracker} from "./BaseCctpTrackers";
import {BaseJournalUnsavedNotice} from "./BaseJournalUnsavedNotice";
import {SmartRouteComparison} from "./SmartRouteComparison";
import {BaseStatusLine, useBaseWriteFlow} from "./useBaseWriteFlow";
import {useReportBusy} from "./useReportBusy";

type BuyApiBody =
  | {status: "unavailable"; message: string}
  | {status: "ready"; bindings: BaseBridgeBindings; primaryMintEnabled: boolean; curveEnabled: boolean};

type BuyApiResult = BuyApiBody & {key: string};

type BaseSmartBuyState = {
  account: string;
  amountUsdc: bigint;
  slippageBps: bigint;
  finality: BaseCctpFinality;
  ranking: SmartRouteRanking;
  curve: CurveSwapQuote | null;
  stake: BaseCctpBuyQuote | null;
  mint: BaseCctpBuyQuote | null;
};

function parseBuyApiResponse(json: unknown, mode: "buy" | "mint"): BuyApiBody {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return {status: "unavailable", message: "Base purchase configuration returned an invalid response."};
  }
  const body = json as Record<string, unknown>;
  if (body.ok !== true) {
    const message = typeof body.message === "string" && body.message.trim() ? body.message.trim() : "Base purchases are not open on this site yet.";
    return {status: "unavailable", message};
  }
  if (typeof body.primaryMintEnabled !== "boolean") {
    return {status: "unavailable", message: "Base purchase configuration is incomplete."};
  }
  let bindings: BaseBridgeBindings;
  try {
    bindings = parseBaseBindings(body.bindings);
  } catch {
    return {status: "unavailable", message: "Base purchase bindings failed validation."};
  }
  if (mode === "mint" && !body.primaryMintEnabled) {
    return {status: "unavailable", message: "Base 1:1 primary mint is not enabled."};
  }
  return {
    status: "ready",
    bindings,
    primaryMintEnabled: body.primaryMintEnabled,
    curveEnabled: body.curveEnabled === true,
  };
}

/**
 * Base secondary buy (auto-routed between Native Base Curve StableSwap-NG pool & Circle CCTP V2 BuyComposer)
 * and institutional 1:1 primary mint (BaseCctpDepositComposer). Strictly gated behind default-OFF switches.
 */
export function BaseBuyPanel({
  active,
  mode = "buy",
  onBusyChange,
}: {
  active: boolean;
  mode?: "buy" | "mint";
  onBusyChange?: (busy: boolean) => void;
}) {
  const allowed = mode === "mint" ? basePrimaryMintBuildEnabled() : baseBuyBuildEnabled();
  const requestKey = allowed && active ? `${mode}:active` : null;
  const id = useId();
  const {address: owner, chainId, connector} = useAccount();
  const [trackerBusy, setTrackerBusy] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<BuyApiResult | null>(null);
  const [amount, setAmount] = useState("");
  const [slippage, setSlippage] = useState("50");
  const [finality, setFinality] = useState<BaseCctpFinality>("standard");
  const [balanceState, setBalanceState] = useState<{key: string; value: bigint} | null>(null);
  const [balanceNonce, setBalanceNonce] = useState(0);
  const [quoting, setQuoting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [smart, setSmart] = useState<BaseSmartBuyState | null>(null);
  const [selectedVenue, setSelectedVenue] = useState<SmartRouteVenue | null>(null);
  const [now, setNow] = useState<number | null>(null);
  const [records, setRecords] = useState<BaseBuyJournalRecord[]>([]);
  const generation = useRef(0);
  const quoteAbortRef = useRef<AbortController | null>(null);
  const submittingRef = useRef(false);
  const submitGenRef = useRef(0);
  const ownerRef = useRef(owner);
  const activeRef = useRef(active);
  const readyRef = useRef(false);

  const current = requestKey !== null && result?.key === requestKey ? result : null;
  const bindings = current?.status === "ready" ? current.bindings : null;
  const curveEnabled = current?.status === "ready" ? current.curveEnabled : false;
  const primaryMintEnabled = current?.status === "ready" ? current.primaryMintEnabled : false;

  // Clear stale quotes, in-flight quote spinner, and errors whenever wallet address, chain, venue flags, or active tab change.
  const walletScope = `${owner?.toLowerCase() ?? ""}:${chainId ?? ""}`;
  const venueScope = `${mode}:${Boolean(bindings)}:${curveEnabled}:${primaryMintEnabled}`;
  const flow = useBaseWriteFlow(owner, chainId, venueScope);

  const busy = flow.busy || submitting || trackerBusy;
  useReportBusy(busy, onBusyChange);
  const [prevWalletScope, setPrevWalletScope] = useState(walletScope);
  const [prevVenueScope, setPrevVenueScope] = useState(venueScope);
  const [prevOwner, setPrevOwner] = useState(owner?.toLowerCase() ?? "");
  const [prevActive, setPrevActive] = useState(active);
  if (prevWalletScope !== walletScope) {
    setPrevWalletScope(walletScope);
    setSubmitting(false);
    setQuoting(false);
    setSmart(null);
    setSelectedVenue(null);
    setError(null);
  }
  if (prevVenueScope !== venueScope) {
    setPrevVenueScope(venueScope);
    setSubmitting(false);
    setQuoting(false);
    setSmart(null);
    setSelectedVenue(null);
  }
  if (prevOwner !== (owner?.toLowerCase() ?? "")) {
    setPrevOwner(owner?.toLowerCase() ?? "");
  }
  if (prevActive !== active) {
    setPrevActive(active);
    if (!active) {
      setSubmitting(false);
      setQuoting(false);
    }
  }
  useEffect(() => {
    activeRef.current = active;
    if (!active) {
      generation.current++;
      submitGenRef.current++;
      submittingRef.current = false;
      quoteAbortRef.current?.abort();
    }
  }, [active]);
  useEffect(() => {
    readyRef.current = Boolean(bindings);
  }, [bindings]);
  useEffect(() => {
    generation.current++;
    submitGenRef.current++;
    submittingRef.current = false;
    quoteAbortRef.current?.abort();
  }, [venueScope]);
  useEffect(() => {
    generation.current++;
    submitGenRef.current++;
    submittingRef.current = false;
    quoteAbortRef.current?.abort();
  }, [owner, chainId]);
  useEffect(() => {
    ownerRef.current = owner;
    submitGenRef.current++;
    submittingRef.current = false;
    const loadInitial = () => {
      setRecords(owner ? loadBaseBuyRecords(owner) : []);
    };
    const expectedStorageKey = owner ? baseBuyStorageKey(owner) : null;
    const loadFromStorageEvent = (event: StorageEvent) => {
      if (!owner || !expectedStorageKey) return;
      if (event.key !== null && event.key !== expectedStorageKey) return;
      setRecords(loadBaseBuyRecords(owner));
    };
    const onLocalChange = (event: Event) => {
      if (!owner) return;
      const detail = (event as CustomEvent<{account?: string; records?: BaseBuyJournalRecord[]}>).detail;
      if (detail && detail.account === owner.toLowerCase() && Array.isArray(detail.records)) {
        setRecords(detail.records);
        return;
      }
      loadInitial();
    };
    const init = window.setTimeout(loadInitial, 0);
    window.addEventListener("storage", loadFromStorageEvent);
    window.addEventListener("frv-base-buy-change", onLocalChange);
    return () => {
      window.clearTimeout(init);
      window.removeEventListener("storage", loadFromStorageEvent);
      window.removeEventListener("frv-base-buy-change", onLocalChange);
    };
  }, [owner]);
  useEffect(() => () => { submitGenRef.current++; quoteAbortRef.current?.abort(); }, []);

  useEffect(() => {
    if (!requestKey) return;
    const controller = new AbortController();
    fetch("/api/base/buy", {cache: "no-store", signal: controller.signal})
      .then(async (res) => {
        const json: unknown = await res.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (!res.ok) {
          setResult({
            key: requestKey,
            status: "unavailable",
            message: baseApiErrorMessage(json, "Base purchases are not open on this site yet."),
          });
          return;
        }
        setResult({key: requestKey, ...parseBuyApiResponse(json, mode)});
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setResult({key: requestKey, status: "unavailable", message: "Base purchase configuration could not be loaded."});
        }
      });
    return () => { controller.abort(); };
  }, [requestKey, mode]);

  useEffect(() => {
    if (!active || !smart) return;
    const tick = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      setNow(Date.now());
    };
    const init = window.setTimeout(tick, 0);
    const timer = window.setInterval(tick, 1000);
    const onVis = () => {
      if (!document.hidden) setNow(Date.now());
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearTimeout(init);
      window.clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis);
    };
  }, [active, smart]);

  // Read Base USDC balance via server allowlist `/api/base/read` (works identically on WalletConnect & injected wallets).
  const balanceKey = active && owner && result?.status === "ready" ? `${owner.toLowerCase()}:${balanceNonce}` : null;
  useEffect(() => {
    if (!balanceKey || !owner) return;
    let cancelled = false;
    void (async () => {
      try {
        const bal = await readBaseTokenBalance(BASE_BRIDGE.baseUsdc, owner);
        if (!cancelled) setBalanceState({key: balanceKey, value: bal});
      } catch {
        if (!cancelled) setBalanceState(null);
      }
    })();
    return () => { cancelled = true; };
  }, [balanceKey, owner]);

  const balance = balanceKey && balanceState?.key === balanceKey ? balanceState.value : null;

  if (!allowed) return null;

  const isLoading = requestKey !== null && result?.key !== requestKey;
  const ownRecords = owner ? records.filter((r) => r.account.toLowerCase() === owner.toLowerCase()) : [];

  let amountUsdc: bigint | null = null;
  try {
    if (/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,6})?$/.test(amount.trim())) {
      const parsed = parseUnits(amount.trim(), BASE_BRIDGE.usdcDecimals);
      if (parsed > 0n) amountUsdc = parsed;
    }
  } catch { /* Incomplete input */ }
  const slippageBps = BigInt(slippage);

  const edit = (fn: () => void) => {
    generation.current++;
    quoteAbortRef.current?.abort();
    setQuoting(false);
    setSmart(null);
    setSelectedVenue(null);
    setError(null);
    flow.reset();
    fn();
  };

  const getProvider = async (): Promise<BaseProvider> => {
    const p = (await connector?.getProvider?.()) as BaseProvider | undefined;
    if (!p || typeof p.request !== "function") throw new Error("Connect a supported wallet first.");
    return p;
  };

  const compareRoutes = async () => {
    if (!bindings || !owner || amountUsdc === null) return;
    const gen = ++generation.current;
    quoteAbortRef.current?.abort();
    const controller = new AbortController();
    quoteAbortRef.current = controller;
    let timedOut = false;
    const timeoutId = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 20_000);
    const reqAmount = amountUsdc;
    const reqSlippage = slippageBps;
    const reqFinality = finality;
    setQuoting(true);
    setError(null);
    setSmart(null);
    setSelectedVenue(null);
    try {
      const requestedAt = Date.now();
      const res = await fetch("/api/base/buy/quote", {
        method: "POST",
        headers: {"content-type": "application/json"},
        cache: "no-store",
        signal: controller.signal,
        body: JSON.stringify({
          account: owner,
          amountUsdc: reqAmount.toString(),
          slippageBps: reqSlippage.toString(),
          finality: reqFinality,
          includeMint: mode === "mint",
        }),
      });
      const json: unknown = await res.json().catch(() => null);
      if (timedOut && gen === generation.current) {
        setError("Base quote request timed out. Please try again.");
        return;
      }
      if (gen !== generation.current || controller.signal.aborted) return;
      if (!res.ok || !json || typeof json !== "object" || (json as {ok?: unknown}).ok !== true) {
        setError(baseApiErrorMessage(json, "Could not compare Base purchase routes right now."));
        return;
      }
      const body = json as {ranking?: unknown; quotes?: Record<string, unknown>};
      const wireRanking = parseSmartRouteRanking(body.ranking);
      const quotesRaw = body.quotes && typeof body.quotes === "object" ? body.quotes : {};

      const expectedCurve = {
        chainId: BASE_BRIDGE.baseChain,
        pool: bindings.curvePool,
        adapter: bindings.curveAdapter,
        stableToken: BASE_BRIDGE.baseUsdc,
        susdfrToken: bindings.oft,
        stableIndex: bindings.usdcIndex,
        susdfrIndex: bindings.susdfrIndex,
        stableDecimals: BASE_BRIDGE.usdcDecimals,
        susdfrDecimals: 18 as const,
        stableSymbol: "USDC",
      };
      const checkedAt = Date.now();
      // CRV-FC3-05: ignore unsolicited wire quotes for disabled or unrequested venues.
      const curve =
        curveEnabled && quotesRaw.curve
          ? parseCurveSwapQuote(
              quotesRaw.curve,
              expectedCurve,
              {account: owner, direction: "buy", amountIn: reqAmount, slippageBps: reqSlippage},
              requestedAt,
              checkedAt,
            )
          : null;
      const stakeInput: BaseCctpBuyInput = {
        account: owner,
        route: "stake",
        amountUsdc: reqAmount,
        slippageBps: reqSlippage,
        finality: reqFinality,
      };
      const stake = quotesRaw.stake
        ? parseBaseCctpBuyQuote(quotesRaw.stake, bindings, stakeInput, requestedAt, checkedAt)
        : null;
      const mintInput: BaseCctpBuyInput = {
        account: owner,
        route: "mint",
        amountUsdc: reqAmount,
        slippageBps: reqSlippage,
        finality: reqFinality,
      };
      const mint =
        mode === "mint" && primaryMintEnabled && quotesRaw.mint
          ? parseBaseCctpBuyQuote(quotesRaw.mint, bindings, mintInput, requestedAt, checkedAt)
          : null;

      // CRV-FC4-03 / CRV-FC5-06: independently cross-check ALL venue pairs `(curve, stake)`, `(curve, mint)`,
      // AND `(stake, mint)` (never `else if`), and anchor `refSharePrice18` on `curve?.oracleRate18` first.
      if (curve) {
        if (stake && !sharePricesConsistent(curve.oracleRate18, stake.sharePriceUsd18, 2_500n)) {
          throw new Error("Base route oracle prices disagreed. Refresh the quote.");
        }
        if (mint && !sharePricesConsistent(curve.oracleRate18, mint.sharePriceUsd18, 2_500n)) {
          throw new Error("Base route oracle prices disagreed. Refresh the quote.");
        }
      }
      if (stake && mint && !sharePricesConsistent(stake.sharePriceUsd18, mint.sharePriceUsd18, 2_500n)) {
        throw new Error("Base route oracle prices disagreed. Refresh the quote.");
      }
      const refSharePrice18 = curve?.oracleRate18 ?? stake?.sharePriceUsd18 ?? mint?.sharePriceUsd18 ?? 10n ** 18n;
      const cctpFact = (q: BaseCctpBuyQuote | null) => {
        if (!q) return null;
        const maxFeeUsd18 = normalizeTo18(q.maxFeeUsdc, BASE_BRIDGE.usdcDecimals);
        const nativeFeeUsd18 = nativeFeeToUsd18(q.returnNativeFeeWei, DEFAULT_NATIVE_USD_18.ETH);
        return {
          expectedOut: q.expectedBaseShares18,
          minOut: q.minimumBaseShares18,
          outputDecimals: 18,
          outputSymbol: "sUSDfr",
          nativeFeeWei: q.returnNativeFeeWei,
          nativeSymbol: "ETH" as const,
          grossOutUsd18: sharesToUsd18(q.expectedBaseShares18, refSharePrice18),
          feeUsd18: nativeFeeUsd18 + maxFeeUsd18,
          feeAlreadyInGrossUsd18: maxFeeUsd18,
        };
      };
      // CRV-FC4-03: omit disabled venue keys from `verified` so disabled venues are never ranked or rendered.
      const ranking = reconcileSmartRouteRanking(
        wireRanking,
        {
          ...(curveEnabled
            ? {
                curve: curve
                  ? {
                      expectedOut: curve.expectedOut,
                      minOut: curve.minOut,
                      outputDecimals: curve.tokenOutDecimals,
                      outputSymbol: curve.tokenOutSymbol,
                      nativeFeeWei: 0n,
                      nativeSymbol: "ETH",
                      grossOutUsd18: sharesToUsd18(curve.expectedOut, refSharePrice18),
                      feeUsd18: 0n,
                      priceImpactBps: curve.priceImpactBps,
                      poolLiquidityUsd18: curve.poolOutLiquidityUsd18,
                      depthUtilizationBps: curve.depthUtilizationBps,
                    }
                  : null,
              }
            : {}),
          stake: cctpFact(stake),
          ...(mode === "mint" && primaryMintEnabled ? {mint: cctpFact(mint)} : {}),
        },
        "buy",
      );

      setSmart({
        account: owner.toLowerCase(),
        amountUsdc: reqAmount,
        slippageBps: reqSlippage,
        finality: reqFinality,
        ranking,
        curve,
        stake,
        mint,
      });
      const defaultPick =
        mode === "mint" && mint
          ? "mint"
          : (ranking.recommended === "curve" && curve) ||
              (ranking.recommended === "stake" && stake) ||
              (ranking.recommended === "mint" && mint)
            ? ranking.recommended
            : curve
              ? "curve"
              : stake
                ? "stake"
                : mint
                  ? "mint"
                  : null;
      setSelectedVenue(defaultPick);
      setNow(checkedAt);
    } catch (err) {
      if (gen === generation.current) {
        if (timedOut) setError("Base quote request timed out. Please try again.");
        else if (!controller.signal.aborted) setError(baseErrorMessage(err));
      }
    } finally {
      window.clearTimeout(timeoutId);
      if (quoteAbortRef.current === controller) setQuoting(false);
    }
  };

  const matchesOwner = Boolean(owner && smart && smart.account === owner.toLowerCase());
  const clockMs = now ?? 0;
  const activeCurve =
    curveEnabled &&
    matchesOwner &&
    smart &&
    selectedVenue === "curve" &&
    smart.curve &&
    smart.curve.validUntil !== undefined &&
    clockMs < smart.curve.validUntil
      ? smart.curve
      : null;
  const activeCctp =
    matchesOwner &&
    smart &&
    (selectedVenue === "stake" || (selectedVenue === "mint" && mode === "mint" && primaryMintEnabled)) &&
    smart[selectedVenue] &&
    smart[selectedVenue]!.validUntil !== undefined &&
    clockMs < smart[selectedVenue]!.validUntil
      ? smart[selectedVenue]!
      : null;
  const liveValidUntil = activeCurve?.validUntil ?? activeCctp?.validUntil ?? null;
  const onBase = chainId === BASE_CHAIN_ID;

  const executeSelected = async () => {
    if (!bindings || !owner || !smart || busy || !onBase || submittingRef.current) return;
    if (smart.account !== owner.toLowerCase()) {
      setError("Connected wallet changed since quoting. Refresh routes first.");
      return;
    }
    const account = owner;
    const submitGen = ++submitGenRef.current;
    const isCurrentOwner = () =>
      activeRef.current &&
      readyRef.current &&
      ownerRef.current?.toLowerCase() === account.toLowerCase() &&
      submitGenRef.current === submitGen;
    const assertCurrentSubmission = () => {
      if (!isCurrentOwner()) {
        throw new Error("Selected venue or wallet configuration changed before signing.");
      }
    };
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await withBaseCrossTabLock(`base-buy:${account.toLowerCase()}`, async () => {
        const p = await getProvider();
        if (!isCurrentOwner()) return;
        if (activeCurve) {
          const q = activeCurve;
          const expectedCurve = {
            chainId: BASE_BRIDGE.baseChain,
            pool: bindings.curvePool,
            adapter: bindings.curveAdapter,
            stableToken: BASE_BRIDGE.baseUsdc,
            susdfrToken: bindings.oft,
            stableIndex: bindings.usdcIndex,
            susdfrIndex: bindings.susdfrIndex,
            stableDecimals: BASE_BRIDGE.usdcDecimals,
            susdfrDecimals: 18 as const,
            stableSymbol: "USDC",
          };
          // Pre-approve guards: verify quote integrity, liveness, token balance & Base ETH gas BEFORE opening approve().
          assertCurveSwapQuote(q, expectedCurve, {
            account,
            direction: "buy",
            amountIn: smart.amountUsdc,
            slippageBps: smart.slippageBps,
          });
          assertCurveQuoteLive(q.validUntil, Date.now());
          const [usdcBal, ethBal, currentAllowance] = await Promise.all([
            readBaseTokenBalance(BASE_BRIDGE.baseUsdc, account),
            readBaseNativeBalance(account),
            readBaseAllowance(BASE_BRIDGE.baseUsdc, account, bindings.curvePool),
          ]);
          if (!isCurrentOwner()) return;
          if (usdcBal < q.amountIn) throw new Error("Your Base USDC balance is below the quoted amount.");
          if (ethBal === 0n) throw new Error("You need a small amount of Base ETH to pay gas.");

          if (currentAllowance < q.amountIn) {
            const approveHash = await flow.run({
              label: "Approve USDC for Curve",
              call: buildErc20ApproveCall(BASE_BRIDGE.baseUsdc, bindings.curvePool, q.amountIn),
              account,
              provider: p,
              checkResult: assertErc20ApproveResult,
              assertBeforeWallet: assertCurrentSubmission,
            });
            if (!approveHash || !isCurrentOwner()) return;
          }
          await flow.run({
            label: "Curve instant swap",
            call: {to: q.pool, data: q.calldata, value: 0n},
            account,
            provider: p,
            checkResult: (simData) => assertCurveExchangeResult(simData, q.minOut),
            assertBeforeWallet: () => {
              assertCurrentSubmission();
              assertCurveSwapQuote(q, expectedCurve, {
                account,
                direction: "buy",
                amountIn: smart.amountUsdc,
                slippageBps: smart.slippageBps,
              });
              assertCurveQuoteLive(q.validUntil, Date.now());
            },
            onSuccess: () => {
              if (!isCurrentOwner()) return;
              setBalanceNonce((n) => n + 1);
              setSmart(null);
              setSelectedVenue(null);
              setAmount("");
            },
          });
        } else if (activeCctp) {
          const q = activeCctp;
          const input: BaseCctpBuyInput = {
            account,
            route: q.route,
            amountUsdc: smart.amountUsdc,
            slippageBps: smart.slippageBps,
            finality: smart.finality,
          };
          // Pre-approve guards: verify quote integrity, liveness, USDC balance & Base ETH gas BEFORE approve().
          assertBaseCctpBuyQuote(q, bindings, input);
          assertBaseQuoteLive(q.validUntil, Date.now());
          // A burn this browser cannot record is not started (baseJournal storage rule).
          assertBaseJournalWritable("buy", account);
          const [usdcBal, ethBal, currentAllowance] = await Promise.all([
            readBaseTokenBalance(BASE_BRIDGE.baseUsdc, account),
            readBaseNativeBalance(account),
            readBaseAllowance(BASE_BRIDGE.baseUsdc, account, BASE_BRIDGE.tokenMessengerV2),
          ]);
          if (!isCurrentOwner()) return;
          if (usdcBal < q.amountUsdc) throw new Error("Your Base USDC balance is below the quoted amount.");
          if (ethBal === 0n) throw new Error("You need a small amount of Base ETH to pay gas.");

          if (currentAllowance < q.amountUsdc) {
            const approveHash = await flow.run({
              label: "Approve USDC for CCTP V2",
              call: buildErc20ApproveCall(BASE_BRIDGE.baseUsdc, BASE_BRIDGE.tokenMessengerV2, q.amountUsdc),
              account,
              provider: p,
              checkResult: assertErc20ApproveResult,
              assertBeforeWallet: assertCurrentSubmission,
            });
            if (!approveHash || !isCurrentOwner()) return;
          }
          const emitRecords = (next: BaseBuyJournalRecord[]) => {
            if (isCurrentOwner()) setRecords(next);
            window.dispatchEvent(
              new CustomEvent("frv-base-buy-change", {detail: {account: account.toLowerCase(), records: next}}),
            );
          };
          const persistBurn = (txHash: `0x${string}`) => {
            const next = saveBaseBuyRecord({
              txHash,
              account,
              route: q.route,
              composer: q.composer,
              amountUsdc: q.amountUsdc.toString(),
              expectedBaseShares18: q.expectedBaseShares18.toString(),
              returnNativeFeeWei: q.returnNativeFeeWei.toString(),
              deadline: q.deadline.toString(),
              finality: smart.finality,
              createdAt: Date.now(),
            });
            emitRecords(next);
          };
          await flow.run({
            label: q.route === "mint" ? "Step 1: CCTP 1:1 primary mint burn" : "Step 1: CCTP cross-chain buy burn",
            call: {to: q.burnTo, data: q.burnCalldata, value: 0n},
            account,
            provider: p,
            assertBeforeWallet: () => {
              assertCurrentSubmission();
              assertBaseCctpBuyQuote(q, bindings, input);
              assertBaseQuoteLive(q.validUntil, Date.now());
              assertBaseJournalWritable("buy", account);
            },
            onSubmitted: persistBurn,
            onReverted: (txHash) => {
              emitRecords(removeBaseBuyRecord(account, txHash));
            },
            onSuccess: (txHash) => {
              persistBurn(txHash);
              if (!isCurrentOwner()) return;
              setBalanceNonce((n) => n + 1);
              setSmart(null);
              setSelectedVenue(null);
              setAmount("");
            },
          });
        }
      });
    } catch (err) {
      if (isCurrentOwner()) setError(baseErrorMessage(err));
    } finally {
      if (submitGenRef.current === submitGen) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  };

  return (
    <div className="mt-4 space-y-3 text-[13px] text-ink-muted" data-testid={`base-${mode}-panel`}>
      <p>
        {mode === "mint"
          ? !curveEnabled
            ? "Deposit native Base USDC for 1:1 primary subscription via Circle CCTP V2 (2-step Base burn + Ethereum execute, destinationCaller pinned to BaseCctpDepositComposer)."
            : "Deposit native Base USDC for 1:1 primary subscription via Circle CCTP V2 (2-step Base burn + Ethereum execute, destinationCaller pinned to BaseCctpDepositComposer), or compare against the instant Base Curve StableSwap-NG pool."
          : !curveEnabled
            ? "Pay native Base USDC to acquire sUSDfr on Base via 2-step Circle CCTP V2 Ethereum market routing."
            : "Pay native Base USDC to acquire sUSDfr on Base. Smart routing compares the instant 1-tx Base Curve StableSwap-NG pool against 2-step Circle CCTP V2 Ethereum market routing."}
      </p>
      {mode === "buy" && curveEnabled ? (
        <p className="rounded-card border border-warn/40 bg-warn/10 p-2.5 text-[12px] text-ink-muted">
          Curve LP note: the Base Curve pool trades at the last relayed Ethereum rate until the next LayerZero rate push arrives (at least ~4 minutes). Until a guardian freeze lands beforehand, exit-value moves larger than the pool fee expose Curve liquidity providers to arbitrage.
        </p>
      ) : null}
      {isLoading ? (
        <p className="font-mono text-[11px] text-ink-faint" role="status" aria-live="polite">Loading Base configuration...</p>
      ) : current?.status === "unavailable" ? (
        <p className="rounded-card border border-line bg-surface p-3 text-[12px] text-ink-faint" role="status" aria-live="polite">{current.message}</p>
      ) : bindings ? (
        <>
          <div className="grid min-w-0 grid-cols-2 gap-3">
            <label className="min-w-0 text-[12px] font-semibold text-ink" htmlFor={`${id}-slippage`}>
              Slippage limit
              <select
                id={`${id}-slippage`}
                value={slippage}
                disabled={quoting || busy}
                onChange={(e) => edit(() => setSlippage(e.target.value))}
                className="op-field mt-1 w-full px-3 py-2"
              >
                <option value="10">0.1%</option>
                <option value="50">0.5%</option>
                <option value="100">1%</option>
                <option value="300">3%</option>
              </select>
            </label>
            <label className="min-w-0 text-[12px] font-semibold text-ink" htmlFor={`${id}-finality`}>
              Cross-chain CCTP speed
              <select
                id={`${id}-finality`}
                value={finality}
                disabled={quoting || busy}
                onChange={(e) => edit(() => setFinality(e.target.value as BaseCctpFinality))}
                className="op-field mt-1 w-full px-3 py-2"
              >
                <option value="standard">Standard (0% fee, ~15m)</option>
                <option value="fast">Fast (~0.1% cap, ~2m)</option>
              </select>
            </label>
          </div>

          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <label htmlFor={`${id}-amount`} className="text-[12px] font-semibold text-ink">
              USDC amount on Base
            </label>
            <button
              type="button"
              disabled={!active || quoting || busy || balance === null || balance === 0n}
              onClick={() => balance !== null && balance > 0n && edit(() => setAmount(formatUnits(balance, BASE_BRIDGE.usdcDecimals)))}
              aria-label="Use maximum Base USDC balance"
              className="u-link min-h-8 px-2 text-[12px] disabled:cursor-not-allowed disabled:opacity-40"
            >
              Max
            </button>
          </div>
          <input
            id={`${id}-amount`}
            value={amount}
            onChange={(e) => edit(() => setAmount(e.target.value))}
            disabled={quoting || busy}
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.00"
            className="op-field min-w-0 w-full px-4 py-3 font-mono text-[16px]"
          />
          <p role="status" aria-label="USDC balance on Base" className="text-[11.5px] text-ink-faint">
            Balance: {balance !== null ? `${formatUnits(balance, BASE_BRIDGE.usdcDecimals)} USDC` : !owner ? "Connect a wallet" : "—"}
          </p>

          {smart ? (
            <>
              <SmartRouteComparison
                ranking={smart.ranking}
                selectedVenue={selectedVenue}
                onSelectVenue={setSelectedVenue}
                disabled={busy}
                label="Base purchase routes"
              />
              {activeCurve ? (
                <dl className="space-y-1.5 border-y border-line py-2.5 text-[12px]">
                  <Row label="Selected venue" value="Base Curve Pool (instant, 1 tx)" />
                  <Row label="Expected sUSDfr" value={`${formatUnits(activeCurve.expectedOut, 18)} sUSDfr`} />
                  <Row label="Minimum sUSDfr" value={`${formatUnits(activeCurve.minOut, 18)} sUSDfr`} />
                  <Row label="Oracle NAV rate" value={`$${Number(formatUnits(activeCurve.oracleRate18, 18)).toFixed(6)}`} />
                  <Row label="Quote expires" value={`${Math.max(0, Math.ceil((liveValidUntil! - clockMs) / 1000))}s remaining`} />
                </dl>
              ) : activeCctp ? (
                <>
                  <dl className="space-y-1.5 border-y border-line py-2.5 text-[12px]">
                    <Row label="Selected venue" value={activeCctp.route === "mint" ? "CCTP V2 → 1:1 Primary Mint (2-step)" : "CCTP V2 → ETH Market + Stake (2-step)"} />
                    <Row label="Expected sUSDfr" value={`${formatUnits(activeCctp.expectedBaseShares18, 18)} sUSDfr`} />
                    <Row label="Minimum sUSDfr" value={`${formatUnits(activeCctp.minimumBaseShares18, 18)} sUSDfr`} />
                    <Row label="Max CCTP transfer fee" value={`${formatUnits(activeCctp.maxFeeUsdc, BASE_BRIDGE.usdcDecimals)} USDC`} />
                    <Row label="Step-2 ETH return message fee" value={`${formatEther(activeCctp.returnNativeFeeWei)} ETH`} />
                    <Row
                      label="Execution deadline (UTC)"
                      value={new Date(Number(activeCctp.deadline) * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC")}
                    />
                    <Row label="Quote expires" value={`${Math.max(0, Math.ceil((liveValidUntil! - clockMs) / 1000))}s remaining`} />
                  </dl>
                  <p className="rounded-card border border-line bg-surface p-2.5 text-[11.5px] text-ink-muted">
                    Two-step flow: Step 1 burns USDC on Base. Once Circle attests the burn, switch to Ethereum in the tracker below to execute Step 2 (requires ETH for gas + LayerZero return fee), or use Refund USDC to Base (Standard CCTP, 0% fee) if the 1-hour deadline passes.
                  </p>
                </>
              ) : (
                <p className="text-[12px] text-warn">Quote expired or route unavailable. Refresh routes before continuing.</p>
              )}
            </>
          ) : null}

          {!owner ? (
            <p className="text-[12px] text-ink-muted">Connect a wallet to compare live Base routes.</p>
          ) : !onBase ? (
            <button
              type="button"
              disabled={busy || quoting}
              className="op-action w-full px-5 py-2.5 text-[13px]"
              onClick={() => {
                setError(null);
                void getProvider().then(switchToBase).catch((e) => setError(baseErrorMessage(e)));
              }}
            >
              Switch wallet to Base
            </button>
          ) : null}

          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => void compareRoutes()}
              disabled={!active || !owner || amountUsdc === null || quoting || busy}
              className="op-action px-3 py-2.5 text-[12px]"
            >
              {quoting ? "Comparing..." : smart ? "Refresh routes" : "Compare best route"}
            </button>
            <button
              type="button"
              onClick={() => void executeSelected()}
              disabled={!active || !owner || !onBase || busy || (!activeCurve && !activeCctp)}
              className="op-action px-3 py-2.5 text-[12px]"
            >
              {activeCurve
                ? "Swap on Base Curve"
                : activeCctp?.route === "mint" || (!activeCctp && mode === "mint")
                  ? "Mint via CCTP"
                  : "Buy via Base CCTP"}
            </button>
          </div>

          <BaseStatusLine status={flow.status} onStopWaiting={flow.stopWaiting} />
          {error ? <p role="alert" className="text-[12px] leading-relaxed text-danger [overflow-wrap:anywhere]">{error}</p> : null}

          <dl className="space-y-1.5 rounded-card border border-line bg-surface p-3 font-mono text-[11px] text-ink-faint">
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">Chain</dt><dd className="min-w-0 break-all text-right text-ink-muted">Base ({BASE_BRIDGE.baseChain})</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">USDC</dt><dd className="min-w-0 break-all text-right text-ink-muted">{BASE_BRIDGE.baseUsdc}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">{mode === "mint" ? "Deposit composer" : curveEnabled ? "Curve pool" : "Buy composer"}</dt>
              <dd className="min-w-0 break-all text-right text-ink-muted">{mode === "mint" ? bindings.depositComposer : curveEnabled ? bindings.curvePool : bindings.buyComposer}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">sUSDfr OFT</dt><dd className="min-w-0 break-all text-right text-ink-muted">{bindings.oft}</dd>
            </div>
          </dl>
        </>
      ) : null}

      {owner ? <BaseJournalUnsavedNotice owner={owner} kind="buy" /> : null}
      {owner ? (
        <BaseBuyTracker
          owner={owner}
          active={active}
          allowedComposers={bindings ? [bindings.buyComposer, bindings.depositComposer] : BASE_PINNED_BUY_COMPOSERS}
          records={ownRecords}
          onRecordsChange={(next) => {
            if (ownerRef.current?.toLowerCase() === owner.toLowerCase()) setRecords(next);
            window.dispatchEvent(
              new CustomEvent("frv-base-buy-change", {detail: {account: owner.toLowerCase(), records: next}}),
            );
          }}
          onBusyChange={setTrackerBusy}
        />
      ) : null}
    </div>
  );
}

function Row({label, value}: {label: string; value: string}) {
  return (
    <div className="flex min-w-0 flex-wrap justify-between gap-x-3 gap-y-1">
      <dt className="text-ink-faint">{label}</dt>
      <dd className="min-w-0 font-mono text-right text-ink [overflow-wrap:anywhere]">{value}</dd>
    </div>
  );
}
