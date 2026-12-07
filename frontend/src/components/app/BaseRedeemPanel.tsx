"use client";

import {useEffect, useId, useRef, useState} from "react";
import {decodeFunctionResult, encodeFunctionData, formatEther, formatUnits, parseUnits, type Address, type Hex} from "viem";
import {useAccount} from "wagmi";
import {
  BASE_BRIDGE,
  BASE_CANONICAL_ADDRESSES,
  BASE_MAINNET_PIN,
  baseAddress,
  baseApiErrorMessage,
  baseRedeemComposerOverlaps,
  parseBaseCoreBindings,
  type BaseCoreBindings,
} from "@/lib/baseBridge";
import {baseRedeemBuildEnabled} from "@/lib/multichainFlags";
import {
  assertBaseJournalWritable,
  baseRedeemStorageKey,
  loadBaseRedeemRecords,
  removeBaseRedeemRecord,
  saveBaseRedeemRecord,
  withBaseCrossTabLock,
  type BaseRedeemJournalRecord,
} from "@/lib/baseJournal";
import {
  BASE_REDEEM,
  assertBaseRedeemTerms,
  baseRedeemOptionsFor,
  parseBaseRedeemFloor,
} from "@/lib/baseRedeem";
import {
  assertBaseQuoteLive,
  assertBaseRedeemQuote,
  parseBaseRedeemQuote,
  type BaseRedeemInput,
  type BaseRedeemQuote,
} from "@/lib/baseQuotes";
import {
  BASE_CHAIN_ID,
  assertErc20ApproveResult,
  baseErrorMessage,
  buildErc20ApproveCall,
  readBaseAllowance,
  readBaseEnforcedOptions,
  readBaseNativeBalance,
  readBaseTokenBalance,
  switchToBase,
  type BaseProvider,
} from "@/lib/baseWallet";
import {STARGATE_ABI} from "@/lib/bscBridge";
import {settlementCauses} from "@/lib/bscRedeemFreeze";
import {
  DEFAULT_NATIVE_USD_18,
  nativeFeeToUsd18,
  normalizeTo18,
  parseSmartRouteRanking,
  reconcileSmartRouteRanking,
  sharePricesConsistent,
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
import {BaseRedeemTracker} from "./BaseCctpTrackers";
import {BaseJournalUnsavedNotice} from "./BaseJournalUnsavedNotice";
import {SmartRouteComparison} from "./SmartRouteComparison";
import {BaseStatusLine, useBaseWriteFlow} from "./useBaseWriteFlow";
import {useReportBusy} from "./useReportBusy";

type BaseRedeemCurveInfo = {
  pool: Address;
  adapter: Address;
  stableIndex: 0 | 1;
  susdfrIndex: 0 | 1;
};

type RedeemApiBody =
  | {status: "unavailable"; message: string}
  | {status: "ready"; bindings: BaseCoreBindings; composer: Address; curve: BaseRedeemCurveInfo | null};

type RedeemApiResult = RedeemApiBody & {key: string};

type BaseSmartRedeemState = {
  account: string;
  amount: bigint;
  input: BaseRedeemInput | null;
  slippageBps: bigint;
  ranking: SmartRouteRanking;
  curve: CurveSwapQuote | null;
  redeem: BaseRedeemQuote | null;
};

const FLOOR_PRESETS = ["0.95", "0.98", "0.99", "0.995"] as const;

function parseRedeemApiResponse(json: unknown): RedeemApiBody {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return {status: "unavailable", message: "Base redemption configuration returned an invalid response."};
  }
  const body = json as Record<string, unknown>;
  if (body.ok !== true) {
    const message = typeof body.message === "string" && body.message.trim() ? body.message.trim() : "Base redemption is not open on this site yet.";
    return {status: "unavailable", message};
  }
  const redeem = body.redeem;
  if (!redeem || typeof redeem !== "object" || Array.isArray(redeem)) {
    return {status: "unavailable", message: "Base redemption composer details are missing."};
  }
  try {
    const bindings = parseBaseCoreBindings(body.bindings);
    const composer = baseAddress((redeem as Record<string, unknown>).composer, "composer");
    if (
      baseRedeemComposerOverlaps(composer, bindings) ||
      composer.toLowerCase() !== BASE_MAINNET_PIN.redeemComposer.toLowerCase()
    ) {
      return {status: "unavailable", message: "Base redemption bindings failed validation."};
    }
    let curve: BaseRedeemCurveInfo | null = null;
    if (body.curve && typeof body.curve === "object" && !Array.isArray(body.curve)) {
      const c = body.curve as Record<string, unknown>;
      if ((c.stableIndex === 0 || c.stableIndex === 1) && (c.susdfrIndex === 0 || c.susdfrIndex === 1) && c.stableIndex !== c.susdfrIndex) {
        const pool = baseAddress(c.pool, "curvePool");
        const adapter = baseAddress(c.adapter, "curveAdapter");
        const taken = new Set(
          [
            ...BASE_CANONICAL_ADDRESSES,
            bindings.adapter,
            bindings.oft,
            composer,
            ...(bindings.buyComposer ? [bindings.buyComposer] : []),
            ...(bindings.depositComposer ? [bindings.depositComposer] : []),
          ].map((a) => a.toLowerCase()),
        );
        if (
          pool.toLowerCase() === adapter.toLowerCase() ||
          taken.has(pool.toLowerCase()) ||
          taken.has(adapter.toLowerCase()) ||
          pool.toLowerCase() !== BASE_MAINNET_PIN.curvePool.toLowerCase() ||
          adapter.toLowerCase() !== BASE_MAINNET_PIN.curveAdapter.toLowerCase() ||
          c.stableIndex !== BASE_MAINNET_PIN.usdcIndex ||
          c.susdfrIndex !== BASE_MAINNET_PIN.susdfrIndex
        ) {
          return {status: "unavailable", message: "Base Curve pool bindings failed validation."};
        }
        if (
          (bindings.curvePool && bindings.curvePool.toLowerCase() !== pool.toLowerCase()) ||
          (bindings.curveAdapter && bindings.curveAdapter.toLowerCase() !== adapter.toLowerCase())
        ) {
          return {status: "unavailable", message: "Base Curve pool bindings do not match core deployment."};
        }
        curve = {
          pool,
          adapter,
          stableIndex: c.stableIndex,
          susdfrIndex: c.susdfrIndex,
        };
      }
    }
    return {status: "ready", bindings, composer, curve};
  } catch {
    return {status: "unavailable", message: "Base redemption bindings failed validation."};
  }
}

/**
 * Base sUSDfr sell & redemption panel: compares instant local Base Curve StableSwap-NG sell (no KYC)
 * against Ethereum 1:1 FIFO redemption queue + Circle CCTP V2 (requires Ethereum KYC).
 */
export function BaseRedeemPanel({active, onBusyChange}: {active: boolean; onBusyChange?: (busy: boolean) => void}) {
  const allowed = baseRedeemBuildEnabled();
  const requestKey = allowed && active ? "redeem:active" : null;
  const id = useId();
  const {address: owner, chainId, connector} = useAccount();
  const [trackerBusy, setTrackerBusy] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<RedeemApiResult | null>(null);
  const [amount, setAmount] = useState("");
  const [slippage, setSlippage] = useState("50");
  const [floorText, setFloorText] = useState("0.99");
  const [cctpMode, setCctpMode] = useState<"standard" | "fast">("standard");
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [freezeAccepted, setFreezeAccepted] = useState(false);
  const [balanceState, setBalanceState] = useState<{key: string; value: bigint} | null>(null);
  const [balanceNonce, setBalanceNonce] = useState(0);
  const [quoting, setQuoting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [smart, setSmart] = useState<BaseSmartRedeemState | null>(null);
  const [selectedVenue, setSelectedVenue] = useState<SmartRouteVenue | null>(null);
  const [now, setNow] = useState<number | null>(null);
  const [records, setRecords] = useState<BaseRedeemJournalRecord[]>([]);
  const generation = useRef(0);
  const quoteAbortRef = useRef<AbortController | null>(null);
  const submittingRef = useRef(false);
  const submitGenRef = useRef(0);
  const ownerRef = useRef(owner);
  const activeRef = useRef(active);
  const readyRef = useRef(false);

  const current = requestKey !== null && result?.key === requestKey ? result : null;
  const ready = current?.status === "ready" ? current : null;
  const curveEnabled = Boolean(ready?.curve);
  const venueScope = `${Boolean(ready)}:${curveEnabled}`;
  const flow = useBaseWriteFlow(owner, chainId, venueScope);

  const busy = flow.busy || submitting || trackerBusy;
  useReportBusy(busy, onBusyChange);

  // Clear stale quotes, in-flight quote spinner, acknowledgements, and errors whenever connected wallet, chain, venue flags, or active tab changes.
  const walletScope = `${owner?.toLowerCase() ?? ""}:${chainId ?? ""}`;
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
    setTermsAccepted(false);
    setFreezeAccepted(false);
  }
  if (prevVenueScope !== venueScope) {
    setPrevVenueScope(venueScope);
    setSubmitting(false);
    setQuoting(false);
    setSmart(null);
    setSelectedVenue(null);
    setTermsAccepted(false);
    setFreezeAccepted(false);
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
    readyRef.current = Boolean(ready);
  }, [ready]);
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
      setRecords(owner ? loadBaseRedeemRecords(owner) : []);
    };
    const expectedStorageKey = owner ? baseRedeemStorageKey(owner) : null;
    const loadFromStorageEvent = (event: StorageEvent) => {
      if (!owner || !expectedStorageKey) return;
      if (event.key !== null && event.key !== expectedStorageKey) return;
      setRecords(loadBaseRedeemRecords(owner));
    };
    const onLocalChange = (event: Event) => {
      if (!owner) return;
      const detail = (event as CustomEvent<{account?: string; records?: BaseRedeemJournalRecord[]}>).detail;
      if (detail && detail.account === owner.toLowerCase() && Array.isArray(detail.records)) {
        setRecords(detail.records);
        return;
      }
      loadInitial();
    };
    const init = window.setTimeout(loadInitial, 0);
    window.addEventListener("storage", loadFromStorageEvent);
    window.addEventListener("frv-base-redeem-change", onLocalChange);
    return () => {
      window.clearTimeout(init);
      window.removeEventListener("storage", loadFromStorageEvent);
      window.removeEventListener("frv-base-redeem-change", onLocalChange);
    };
  }, [owner]);
  useEffect(() => () => { submitGenRef.current++; quoteAbortRef.current?.abort(); }, []);

  useEffect(() => {
    if (!requestKey) return;
    const controller = new AbortController();
    fetch("/api/base/redeem", {cache: "no-store", signal: controller.signal})
      .then(async (res) => {
        const json: unknown = await res.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (!res.ok) {
          setResult({
            key: requestKey,
            status: "unavailable",
            message: baseApiErrorMessage(json, "Base redemption is not open on this site yet."),
          });
          return;
        }
        setResult({key: requestKey, ...parseRedeemApiResponse(json)});
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setResult({key: requestKey, status: "unavailable", message: "Base redemption configuration could not be loaded."});
        }
      });
    return () => { controller.abort(); };
  }, [requestKey]);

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

  // Read Base sUSDfr balance via `/api/base/read` (works identically on WalletConnect & injected wallets).
  const balanceKey =
    active && owner && ready
      ? `${owner.toLowerCase()}:${ready.bindings.oft.toLowerCase()}:${balanceNonce}`
      : null;
  useEffect(() => {
    if (!balanceKey || !owner || !ready) return;
    let cancelled = false;
    void (async () => {
      try {
        const bal = await readBaseTokenBalance(ready.bindings.oft, owner);
        if (!cancelled) setBalanceState({key: balanceKey, value: bal});
      } catch {
        if (!cancelled) setBalanceState(null);
      }
    })();
    return () => { cancelled = true; };
  }, [balanceKey, owner, ready]);

  const balance = balanceKey && balanceState?.key === balanceKey ? balanceState.value : null;

  if (!allowed) return null;

  const isLoading = requestKey !== null && result?.key !== requestKey;
  const floor = parseBaseRedeemFloor(floorText);
  const maxCctpFeeBps = cctpMode === "fast" ? 10n : 0n;
  const minFinalityThreshold = cctpMode === "fast" ? BASE_REDEEM.cctpFastThreshold : BASE_REDEEM.cctpStandardThreshold;
  let floorWarning: string | null = null;
  if (floor === null) {
    floorWarning = cctpMode === "fast"
      ? "Choose a minimum between 0.95 and 0.9989 for Fast CCTP (0.999 in Standard)."
      : "Choose a minimum between 0.95 and 0.999.";
  } else {
    try {
      assertBaseRedeemTerms({maxCctpFeeBps, minFinalityThreshold, floor});
    } catch {
      floorWarning = "Fast CCTP (0.1% fee cap) requires a 1:1 queue floor of at most 0.9989 (Base Curve instant sell stays available).";
    }
  }
  const slippageBps = BigInt(slippage);

  let parsedShares: bigint | null = null;
  try {
    if (/^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(amount.trim())) {
      const shares = parseUnits(amount.trim(), 18);
      if (shares > 0n) parsedShares = shares;
    }
  } catch { /* Incomplete input */ }

  let redeemInput: BaseRedeemInput | null = null;
  if (owner && parsedShares !== null && parsedShares >= BASE_BRIDGE.baseShareDust && floor !== null && !floorWarning) {
    redeemInput = {
      account: owner,
      amount: parsedShares,
      maxCctpFeeBps,
      minFinalityThreshold,
      floor,
    };
  }
  const canCompare = Boolean(ready && owner && parsedShares !== null && (ready.curve || redeemInput));

  const edit = (fn: () => void) => {
    generation.current++;
    quoteAbortRef.current?.abort();
    setQuoting(false);
    setSmart(null);
    setSelectedVenue(null);
    setError(null);
    setFreezeAccepted(false);
    flow.reset();
    fn();
  };

  const getProvider = async (): Promise<BaseProvider> => {
    const p = (await connector?.getProvider?.()) as BaseProvider | undefined;
    if (!p || typeof p.request !== "function") throw new Error("Connect a supported wallet first.");
    return p;
  };

  const compareRoutes = async () => {
    if (!ready || !owner || parsedShares === null || (!ready.curve && !redeemInput)) return;
    const gen = ++generation.current;
    quoteAbortRef.current?.abort();
    const controller = new AbortController();
    quoteAbortRef.current = controller;
    let timedOut = false;
    const timeoutId = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 20_000);
    const reqAmount = parsedShares;
    const reqInput = redeemInput;
    const reqSlippage = slippageBps;
    setQuoting(true);
    setError(null);
    setSmart(null);
    setSelectedVenue(null);
    setFreezeAccepted(false);
    try {
      const requestedAt = Date.now();
      const res = await fetch("/api/base/redeem/quote", {
        method: "POST",
        headers: {"content-type": "application/json"},
        cache: "no-store",
        signal: controller.signal,
        body: JSON.stringify({
          account: owner,
          amount: reqAmount.toString(),
          slippageBps: reqSlippage.toString(),
          maxCctpFeeBps: maxCctpFeeBps.toString(),
          minFinalityThreshold: minFinalityThreshold.toString(),
          ...(reqInput ? {floor: reqInput.floor.toString()} : {}),
        }),
      });
      const json: unknown = await res.json().catch(() => null);
      if (timedOut && gen === generation.current) {
        setError("Base quote request timed out. Please try again.");
        return;
      }
      if (gen !== generation.current || controller.signal.aborted) return;
      if (!res.ok || !json || typeof json !== "object" || (json as {ok?: unknown}).ok !== true) {
        setError(baseApiErrorMessage(json, "Could not compare Base redemption routes right now."));
        return;
      }
      const body = json as {ranking?: unknown; quotes?: Record<string, unknown>};
      const wireRanking = parseSmartRouteRanking(body.ranking);
      const quotesRaw = body.quotes && typeof body.quotes === "object" ? body.quotes : {};
      const checkedAt = Date.now();

      const curve =
        quotesRaw.curve && ready.curve
          ? parseCurveSwapQuote(
              quotesRaw.curve,
              {
                chainId: BASE_BRIDGE.baseChain,
                pool: ready.curve.pool,
                adapter: ready.curve.adapter,
                stableToken: BASE_BRIDGE.baseUsdc,
                susdfrToken: ready.bindings.oft,
                stableIndex: ready.curve.stableIndex,
                susdfrIndex: ready.curve.susdfrIndex,
                stableDecimals: BASE_BRIDGE.usdcDecimals,
                susdfrDecimals: 18,
                stableSymbol: "USDC",
              },
              {account: owner, direction: "sell", amountIn: reqAmount, slippageBps: reqSlippage},
              requestedAt,
              checkedAt,
            )
          : null;

      const redeem = quotesRaw.redeem && reqInput
        ? parseBaseRedeemQuote(quotesRaw.redeem, ready.composer, reqInput, requestedAt, checkedAt)
        : null;

      // CRV-FC4-03: cross-check Curve oracleRate18 against the 1:1 Base redeem quote's implied share price.
      if (curve && redeem && redeem.amount > 0n) {
        const redeemImpliedPrice18 = (redeem.estimatedClaimUsdfr18 * 10n ** 18n) / redeem.amount;
        if (!sharePricesConsistent(curve.oracleRate18, redeemImpliedPrice18, 2_500n)) {
          throw new Error("Base route oracle prices disagreed. Refresh the quote.");
        }
      }

      const redeemNativeFeeUsd18 = redeem ? nativeFeeToUsd18(redeem.nativeFeeWei, DEFAULT_NATIVE_USD_18.ETH) : 0n;
      const redeemCctpFeeUsd18 = redeem ? normalizeTo18(redeem.maxCctpFeeUsdc, BASE_BRIDGE.usdcDecimals) : 0n;
      const redeemWarnings: string[] = [];
      if (redeem && redeem.settlement.state !== "open") {
        redeemWarnings.push(`Ethereum queue settlement is currently frozen (${settlementCauses(redeem.settlement)}).`);
      }
      if (redeem && !redeem.parMeetsFloor) {
        redeemWarnings.push("Estimated 1:1 receipt after max CCTP fee is below your chosen minimum floor.");
      }
      // CRV-FC5-06: omit disabled `curve` key from `verified` so disabled Curve routes cannot be injected or ranked.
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
                      grossOutUsd18: normalizeTo18(curve.expectedOut, BASE_BRIDGE.usdcDecimals),
                      feeUsd18: 0n,
                      priceImpactBps: curve.priceImpactBps,
                      poolLiquidityUsd18: curve.poolOutLiquidityUsd18,
                      depthUtilizationBps: curve.depthUtilizationBps,
                    }
                  : null,
              }
            : {}),
          redeem: redeem
            ? {
                expectedOut: redeem.parReceiptUsdc,
                minOut: redeem.minimumReceiptUsdc,
                outputDecimals: BASE_BRIDGE.usdcDecimals,
                outputSymbol: "USDC",
                nativeFeeWei: redeem.nativeFeeWei,
                nativeSymbol: "ETH",
                grossOutUsd18: normalizeTo18(redeem.parReceiptUsdc, BASE_BRIDGE.usdcDecimals),
                feeUsd18: redeemNativeFeeUsd18 + redeemCctpFeeUsd18,
                feeAlreadyInGrossUsd18: redeemCctpFeeUsd18,
                degraded: redeem.settlement.state !== "open" || !redeem.parMeetsFloor,
                requiredWarning: redeemWarnings.length > 0 ? redeemWarnings.join(" ") : null,
              }
            : null,
        },
        "sell",
      );

      setSmart({account: owner.toLowerCase(), amount: reqAmount, input: reqInput, slippageBps: reqSlippage, ranking, curve, redeem});
      const pick =
        (ranking.recommended === "curve" && curve) || (ranking.recommended === "redeem" && redeem)
          ? ranking.recommended
          : curve
            ? "curve"
            : redeem
              ? "redeem"
              : null;
      setSelectedVenue(pick);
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
  const activeRedeem =
    matchesOwner && smart && selectedVenue === "redeem" && smart.redeem && smart.redeem.validUntil !== undefined && clockMs < smart.redeem.validUntil
      ? smart.redeem
      : null;
  const queueFrozen = activeRedeem ? activeRedeem.settlement.state !== "open" : false;
  const onBase = chainId === BASE_CHAIN_ID;

  const executeSelected = async () => {
    if (!ready || !owner || !smart || busy || !onBase || submittingRef.current) return;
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
      await withBaseCrossTabLock(`base-redeem:${account.toLowerCase()}`, async () => {
        const p = await getProvider();
        if (!isCurrentOwner()) return;
        if (activeCurve && ready.curve) {
          const q = activeCurve;
          const expectedCurve = {
            chainId: BASE_BRIDGE.baseChain,
            pool: ready.curve.pool,
            adapter: ready.curve.adapter,
            stableToken: BASE_BRIDGE.baseUsdc,
            susdfrToken: ready.bindings.oft,
            stableIndex: ready.curve.stableIndex,
            susdfrIndex: ready.curve.susdfrIndex,
            stableDecimals: BASE_BRIDGE.usdcDecimals,
            susdfrDecimals: 18 as const,
            stableSymbol: "USDC",
          };
          assertCurveSwapQuote(q, expectedCurve, {
            account,
            direction: "sell",
            amountIn: smart.amount,
            slippageBps: smart.slippageBps,
          });
          assertCurveQuoteLive(q.validUntil, Date.now());
          const [shareBal, ethBal, currentAllowance] = await Promise.all([
            readBaseTokenBalance(ready.bindings.oft, account),
            readBaseNativeBalance(account),
            readBaseAllowance(ready.bindings.oft, account, ready.curve.pool),
          ]);
          if (!isCurrentOwner()) return;
          if (shareBal < q.amountIn) throw new Error("Your Base sUSDfr balance is below the quoted amount.");
          if (ethBal === 0n) throw new Error("You need a small amount of Base ETH to pay gas.");

          if (currentAllowance < q.amountIn) {
            const approveHash = await flow.run({
              label: "Approve sUSDfr for Curve",
              call: buildErc20ApproveCall(ready.bindings.oft, ready.curve.pool, q.amountIn),
              account,
              provider: p,
              checkResult: assertErc20ApproveResult,
              assertBeforeWallet: assertCurrentSubmission,
            });
            if (!approveHash || !isCurrentOwner()) return;
          }
          await flow.run({
            label: "Curve instant sell",
            call: {to: q.pool, data: q.calldata, value: 0n},
            account,
            provider: p,
            checkResult: (simData) => assertCurveExchangeResult(simData, q.minOut),
            assertBeforeWallet: () => {
              assertCurrentSubmission();
              assertCurveSwapQuote(q, expectedCurve, {
                account,
                direction: "sell",
                amountIn: smart.amount,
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
        } else if (activeRedeem && smart.input) {
          if (!activeRedeem.parMeetsFloor || !termsAccepted || (queueFrozen && !freezeAccepted)) return;
          const q = activeRedeem;
          assertBaseRedeemQuote(q, ready.composer, smart.input);
          assertBaseQuoteLive(q.validUntil, Date.now());
          // A redemption this browser cannot record is not started (baseJournal storage rule).
          assertBaseJournalWritable("redeem", account);
          const [shareBal, ethBal] = await Promise.all([
            readBaseTokenBalance(ready.bindings.oft, account),
            readBaseNativeBalance(account),
          ]);
          if (!isCurrentOwner()) return;
          if (shareBal < q.amount) throw new Error("Your Base sUSDfr balance is below this redemption amount.");
          if (ethBal <= q.nativeFeeWei) {
            throw new Error(`Insufficient Base ETH for LayerZero bridge fee (${formatEther(q.nativeFeeWei)} ETH plus gas).`);
          }
          const data = encodeFunctionData({
            abi: STARGATE_ABI,
            functionName: "send",
            args: [q.send, {nativeFee: q.nativeFeeWei, lzTokenFee: 0n}, account],
          });
          const emitRecords = (next: BaseRedeemJournalRecord[]) => {
            if (isCurrentOwner()) setRecords(next);
            window.dispatchEvent(
              new CustomEvent("frv-base-redeem-change", {detail: {account: account.toLowerCase(), records: next}}),
            );
          };
          const persistRedeem = (txHash: Hex) => {
            const next = saveBaseRedeemRecord({
              txHash,
              account,
              amount: q.amount.toString(),
              floor: q.floor.toString(),
              cctpMode: q.maxCctpFeeBps > 0n ? "fast" : "standard",
              composer: ready.composer,
              createdAt: Date.now(),
            });
            emitRecords(next);
          };
          await flow.run({
            label: "Base 1:1 queue redeem",
            call: {to: ready.bindings.oft, data, value: q.nativeFeeWei},
            account,
            provider: p,
            requireEoa: true,
            preflight: async () => {
              // Live on-chain enforcedOptions preflight before submitting Base OFT compose send.
              const liveOptions = await readBaseEnforcedOptions(
                ready.bindings.oft,
                BASE_BRIDGE.ethereumEid,
                BASE_REDEEM.sendAndCallMsgType,
              );
              baseRedeemOptionsFor(liveOptions);
            },
            checkResult: (simData) => {
              const [, receipt] = decodeFunctionResult({
                abi: STARGATE_ABI,
                functionName: "send",
                data: simData,
              }) as [unknown, {amountSentLD: bigint; amountReceivedLD: bigint}];
              if (receipt.amountSentLD !== q.amount || receipt.amountReceivedLD !== q.amount) {
                throw new Error("Base OFT send simulation returned an unexpected share amount.");
              }
            },
            assertBeforeWallet: () => {
              assertCurrentSubmission();
              assertBaseRedeemQuote(q, ready.composer, smart.input!);
              assertBaseQuoteLive(q.validUntil, Date.now());
              assertBaseJournalWritable("redeem", account);
            },
            onSubmitted: persistRedeem,
            onReverted: (txHash) => {
              emitRecords(removeBaseRedeemRecord(account, txHash));
            },
            onSuccess: (txHash) => {
              persistRedeem(txHash);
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

  const hasCurve = Boolean(ready?.curve);

  return (
    <div className="mt-4 space-y-3 text-[13px] text-ink-muted" data-testid="base-redeem-panel">
      <p>
        {hasCurve
          ? "Exit Base sUSDfr to canonical Base USDC. Smart routing compares instant local Base Curve pool swaps (no KYC) against Ethereum's 1:1 FIFO redemption queue returning USDC via Circle CCTP V2 (zero ETH compose credit, Ethereum KYC required)."
          : "Exit Base sUSDfr to canonical Base USDC via Ethereum's 1:1 FIFO redemption queue returning USDC via Circle CCTP V2 (zero ETH compose credit, Ethereum KYC required)."}
      </p>
      <p className="rounded-card border border-line bg-surface p-2.5 text-[11.5px] text-ink-faint">
        Recovery note: manual held-request queue retry requires at least 4,000,000 gas, and owner recovery calls (recoverHeldShares / recoverSettledUsdfr) execute on Ethereum.
      </p>
      {isLoading ? (
        <p className="font-mono text-[11px] text-ink-faint" role="status" aria-live="polite">Loading Base redemption configuration...</p>
      ) : current?.status === "unavailable" ? (
        <p className="rounded-card border border-line bg-surface p-3 text-[12px] text-ink-faint" role="status" aria-live="polite">{current.message}</p>
      ) : ready ? (
        <>
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <label htmlFor={`${id}-amount`} className="text-[12px] font-semibold text-ink">
              sUSDfr to exit on Base
            </label>
            <button
              type="button"
              disabled={!active || quoting || busy || balance === null || balance < BASE_BRIDGE.baseShareDust}
              onClick={() => {
                if (balance !== null && balance >= BASE_BRIDGE.baseShareDust) {
                  const whole = (balance / BASE_BRIDGE.baseShareDust) * BASE_BRIDGE.baseShareDust;
                  edit(() => setAmount(formatUnits(whole, 18)));
                }
              }}
              aria-label="Use maximum Base sUSDfr balance"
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
          <p role="status" aria-label="sUSDfr balance on Base" className="text-[11.5px] text-ink-faint">
            Balance: {balance !== null ? `${formatUnits(balance, 18)} sUSDfr` : !owner ? "Connect a wallet" : "—"}
          </p>

          <div className={`grid min-w-0 ${hasCurve ? "grid-cols-2" : "grid-cols-1"} gap-3`}>
            {hasCurve ? (
              <label className="min-w-0 text-[12px] font-semibold text-ink" htmlFor={`${id}-slippage`}>
                Curve slippage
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
            ) : null}
            <label className="min-w-0 text-[12px] font-semibold text-ink" htmlFor={`${id}-cctp`}>
              Queue return speed
              <select
                id={`${id}-cctp`}
                value={cctpMode}
                disabled={quoting || busy}
                onChange={(e) => edit(() => setCctpMode(e.target.value as "standard" | "fast"))}
                className="op-field mt-1 w-full px-3 py-2"
              >
                <option value="standard">Standard (0% CCTP fee)</option>
                <option value="fast">Fast (0.1% cap, max floor 0.9989)</option>
              </select>
            </label>
          </div>

          <details className="text-[12px]">
            <summary className="cursor-pointer font-semibold text-ink">1:1 Queue minimum price floor</summary>
            <div className="mt-2 space-y-2">
              <div className="flex flex-wrap gap-2">
                {FLOOR_PRESETS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    aria-pressed={floorText === p}
                    disabled={quoting || busy}
                    onClick={() => edit(() => setFloorText(p))}
                    className={`rounded-pill border px-3 py-1 text-[12px] ${floorText === p ? "border-accent bg-accent-faint text-accent" : "border-line text-ink-faint"}`}
                  >
                    {p}
                  </button>
                ))}
              </div>
              <input
                aria-label="Queue minimum USDC per USDfr"
                value={floorText}
                onChange={(e) => edit(() => setFloorText(e.target.value))}
                disabled={quoting || busy}
                inputMode="decimal"
                autoComplete="off"
                className="op-field w-full px-3 py-2 font-mono text-[13px]"
              />
              {floorWarning ? <p className="text-[11.5px] text-danger">{floorWarning}</p> : null}
            </div>
          </details>

          {smart ? (
            <>
              <SmartRouteComparison
                ranking={smart.ranking}
                selectedVenue={selectedVenue}
                onSelectVenue={setSelectedVenue}
                disabled={busy}
                label="Base exit routes"
              />
              {activeCurve ? (
                <dl className="space-y-1.5 border-y border-line py-2.5 text-[12px]">
                  <Row label="Selected venue" value="Base Curve Pool (instant, no KYC)" />
                  <Row label="Expected USDC" value={`${formatUnits(activeCurve.expectedOut, BASE_BRIDGE.usdcDecimals)} USDC`} />
                  <Row label="Minimum USDC" value={`${formatUnits(activeCurve.minOut, BASE_BRIDGE.usdcDecimals)} USDC`} />
                  <Row label="Oracle NAV rate" value={`$${Number(formatUnits(activeCurve.oracleRate18, 18)).toFixed(6)}`} />
                  <Row label="Quote expires" value={`${Math.max(0, Math.ceil((activeCurve.validUntil! - clockMs) / 1000))}s remaining`} />
                </dl>
              ) : activeRedeem ? (
                <>
                  <dl className="space-y-1.5 border-y border-line py-2.5 text-[12px]">
                    <Row label="Selected venue" value="Ethereum 1:1 Queue + CCTP V2" />
                    <Row label="Est. 1:1 USDC on Base" value={`${formatUnits(activeRedeem.parReceiptUsdc, BASE_BRIDGE.usdcDecimals)} USDC`} />
                    <Row label="Your minimum floor" value={`${formatUnits(activeRedeem.minimumReceiptUsdc, BASE_BRIDGE.usdcDecimals)} USDC`} />
                    <Row label="Base LayerZero fee" value={`${formatEther(activeRedeem.nativeFeeWei)} ETH`} />
                    <Row label="Quote expires" value={`${Math.max(0, Math.ceil((activeRedeem.validUntil! - clockMs) / 1000))}s remaining`} />
                  </dl>
                  {!activeRedeem.parMeetsFloor ? (
                    <p role="alert" className="rounded-card border border-warn bg-warn/10 p-2.5 text-[12px] text-warn">
                      At the current max CCTP fee, 1:1 completion ({formatUnits(activeRedeem.parReceiptUsdc, BASE_BRIDGE.usdcDecimals)} USDC) would be below your chosen minimum ({formatUnits(activeRedeem.minimumReceiptUsdc, BASE_BRIDGE.usdcDecimals)} USDC). Lower your floor or use Standard CCTP (0% fee).
                    </p>
                  ) : null}
                  {queueFrozen ? (
                    <div role="alert" className="rounded-card border border-warn p-3 text-[12px] leading-relaxed">
                      <p className="font-semibold">
                        Ethereum queue settlement is currently frozen ({settlementCauses(activeRedeem.settlement)}).
                      </p>
                      <label className="mt-2 flex items-start gap-2">
                        <input type="checkbox" checked={freezeAccepted} onChange={(e) => setFreezeAccepted(e.target.checked)} />
                        <span>I understand my request may wait in the queue until settlement resumes</span>
                      </label>
                    </div>
                  ) : null}
                  <label className="flex items-start gap-2 text-[12px] leading-relaxed text-ink-muted">
                    <input
                      type="checkbox"
                      checked={termsAccepted}
                      onChange={(e) => setTermsAccepted(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span>
                      I understand this request joins the Ethereum redemption queue, cannot be cancelled once sent, and settles at the queue&apos;s value when it fills.
                    </span>
                  </label>
                </>
              ) : (
                <p className="text-[12px] text-warn">Quote expired or route unavailable. Refresh routes before continuing.</p>
              )}
            </>
          ) : null}

          {!owner ? (
            <p className="text-[12px] text-ink-muted">Connect a wallet to compare live Base exit routes.</p>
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
              disabled={!active || !canCompare || quoting || busy}
              className="op-action px-3 py-2.5 text-[12px]"
            >
              {quoting ? "Comparing..." : smart ? "Refresh routes" : "Compare best route"}
            </button>
            <button
              type="button"
              onClick={() => void executeSelected()}
              disabled={
                !active ||
                !owner ||
                !onBase ||
                busy ||
                (!activeCurve && (!activeRedeem || !activeRedeem.parMeetsFloor || !termsAccepted || (queueFrozen && !freezeAccepted)))
              }
              className="op-action px-3 py-2.5 text-[12px]"
            >
              {activeCurve ? "Sell on Base Curve" : "Redeem via 1:1 Queue"}
            </button>
          </div>

          <BaseStatusLine status={flow.status} onStopWaiting={flow.stopWaiting} />
          {error ? <p role="alert" className="text-[12px] leading-relaxed text-danger [overflow-wrap:anywhere]">{error}</p> : null}

          <dl className="space-y-1.5 rounded-card border border-line bg-surface p-3 font-mono text-[11px] text-ink-faint">
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">Base sUSDfr OFT</dt><dd className="min-w-0 break-all text-right text-ink-muted">{ready.bindings.oft}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">Ethereum composer</dt><dd className="min-w-0 break-all text-right text-ink-muted">{ready.composer}</dd>
            </div>
            {ready.curve ? (
              <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
                <dt className="shrink-0">Base Curve pool</dt><dd className="min-w-0 break-all text-right text-ink-muted">{ready.curve.pool}</dd>
              </div>
            ) : null}
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">Return rail</dt><dd className="min-w-0 break-all text-right text-ink-muted">Circle CCTP V2 (Domain 0 to {BASE_BRIDGE.baseCctpDomain})</dd>
            </div>
          </dl>
        </>
      ) : null}

      {owner ? <BaseJournalUnsavedNotice owner={owner} kind="redeem" /> : null}
      {owner ? (
        <BaseRedeemTracker
          owner={owner}
          active={active}
          records={records.filter((r) => r.account.toLowerCase() === owner.toLowerCase())}
          onRecordsChange={(next) => {
            if (ownerRef.current?.toLowerCase() === owner.toLowerCase()) setRecords(next);
            window.dispatchEvent(
              new CustomEvent("frv-base-redeem-change", {detail: {account: owner.toLowerCase(), records: next}}),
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
