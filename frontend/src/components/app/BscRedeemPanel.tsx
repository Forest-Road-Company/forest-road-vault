"use client";

/**
 * Redeem or sell bridged sUSDfr held on BNB Chain for USDT delivered on BNB Chain:
 * when `BSC_CURVE_POOL_JSON` is configured, compares instant local BSC Curve sell (no KYC) against
 * `BscRedeemComposer` on Ethereum (1:1 FIFO queue with market fallback, Ethereum KYC required).
 */
import {useCallback, useEffect, useId, useRef, useState} from "react";
import {useAccount} from "wagmi";
import {decodeErrorResult, decodeFunctionResult, encodeFunctionData, formatEther, formatUnits, parseAbi, parseUnits, type Address, type Hex} from "viem";
import {bridgeRequest, bscReadClient, switchToBsc} from "@/lib/bscBuyClient";
import {MAINNET_SHARE_BRIDGE, STARGATE_ABI, address} from "@/lib/bscBridge";
import {getBridgeNetwork} from "@/lib/bscNetworks";
import {bridgeJson} from "@/lib/bscBuyQuote";
import {bscErrorMessage} from "@/lib/bscBridgeError";
import {parseBscCurvePoolPublic, type BscCurvePoolPublic} from "@/lib/bscCurvePool";
import {MAINNET_BSC_REDEEM_COMPOSER, OFT_OPTIONS_ABI, OFT_SEND_ABI, REDEEM, bscUsdt, formatFloor, parseFloor, redeemErrorCopy} from "@/lib/bscRedeem";
import {assertQuoteLive, assertRedeemQuote, parseRedeemQuote, type RedeemInput, type RedeemQuote} from "@/lib/bscRedeemQuote";
import {settlementCauses} from "@/lib/bscRedeemFreeze";
import {redeemJournal, type RedeemRecord} from "@/lib/bscRedeemJournal";
import {displayPhase, parseRedeemStatus, type RedeemStatus} from "@/lib/bscRedeemStatus";
import {DEFAULT_NATIVE_USD_18, nativeFeeToUsd18, normalizeTo18, parseSmartRouteRanking, reconcileSmartRouteRanking, sharePricesConsistent, type SmartRouteRanking, type SmartRouteVenue} from "@/lib/chainSmartRouter";
import {assertCurveExchangeResult, assertCurveQuoteLive, assertCurveSwapQuote, parseCurveSwapQuote, type CurveSwapQuote} from "@/lib/curvePoolQuote";
import {isWalletRefusal} from "@/lib/walletRefusal";
import type {BscProvider} from "@/lib/bscWrite";
import {useQuery} from "@tanstack/react-query";
import {MARKET_TOKEN_ABI} from "@/lib/morphoMarket";
import {ACCOUNT_POLL} from "@/lib/polling";
import {assertErc20ApproveResult} from "@/lib/baseWallet";
import {BscStatusLine, useBscWriteFlow} from "./useBscWriteFlow";
import {BscRedeemRequest, RedeemRecordBoundary} from "./BscRedeemRequest";
import {SmartRouteComparison} from "./SmartRouteComparison";

const FLOOR_PRESETS = ["0.95", "0.98", "0.99", "0.995"] as const;
const BOUNDS = [{bps: "10", label: "0.1%"}, {bps: "50", label: "0.5%"}, {bps: "100", label: "1%"}, {bps: "300", label: "3%"}] as const;
const ERC20_APPROVAL_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

type Deployment = {composer: Address; oft: Address; curve: BscCurvePoolPublic | null};
type BscSmartRedeemState = {
  account: string;
  amount: bigint;
  input: RedeemInput | null;
  slippageBps: bigint;
  ranking: SmartRouteRanking;
  curve: CurveSwapQuote | null;
  redeem: RedeemQuote | null;
};

async function loadDeployment(signal?: AbortSignal): Promise<Deployment> {
  const v = await bridgeRequest("/api/bsc/redeem", undefined, signal) as {composer?: unknown; oft?: unknown; curve?: unknown};
  const composer = address(v.composer, "composer");
  const oft = address(v.oft, "OFT");
  // CRV-FC4-08: Pin mainnet BSC redeem composer and OFT addresses client-side (parity with Base/Solana panels).
  if (!getBridgeNetwork().testnet) {
    if (
      composer.toLowerCase() !== MAINNET_BSC_REDEEM_COMPOSER.toLowerCase() ||
      oft.toLowerCase() !== MAINNET_SHARE_BRIDGE.oft.toLowerCase()
    ) {
      throw new Error("BNB Chain redemption deployment bindings failed validation.");
    }
  }
  let curve: BscCurvePoolPublic | null = null;
  try {curve = parseBscCurvePoolPublic(v.curve);} catch {curve = null;}
  return {composer, oft, curve};
}

/** Decoded, plain-English copy for a BNB Chain send failure (handles both viem decoded errors and raw eth_call hex reverts). */
export function redeemSendErrorMessage(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < 12 && current && typeof current === "object"; depth++) {
    const e = current as {data?: unknown; raw?: unknown; cause?: unknown; error?: unknown};
    const dataObj = e.data && typeof e.data === "object" ? e.data as {errorName?: unknown; data?: unknown; originalError?: unknown} : undefined;
    const name = typeof dataObj?.errorName === "string" ? dataObj.errorName : null;
    if (name && redeemErrorCopy(name)) return redeemErrorCopy(name)!;
    const rawHex = typeof e.raw === "string" ? e.raw : typeof e.data === "string" ? e.data : typeof dataObj?.data === "string" ? dataObj.data : undefined;
    if (typeof rawHex === "string" && /^0x[0-9a-fA-F]{8,}$/.test(rawHex)) {
      try {
        const d = decodeErrorResult({abi: OFT_SEND_ABI, data: rawHex as Hex}) as {errorName: string};
        if (redeemErrorCopy(d.errorName)) return redeemErrorCopy(d.errorName)!;
      } catch {/* Fall through to shared BSC error decoder below. */}
    }
    current = e.cause ?? e.error ?? dataObj?.originalError;
  }
  return bscErrorMessage(error);
}

/** Corrovera BA-E1-01: above half of Stargate's current USDT credit toward BNB Chain, a completion may find it used up. */
export const creditBand = (q: Pick<RedeemQuote, "parUsdt" | "returnCredit">) => q.parUsdt * 2n > q.returnCredit;

/** `onBusyChange` (Corrovera BP-W3-02): reports whether this panel or any of its rows has a transaction in flight, so
 *  the network tabs above stay put until it resolves. Reported from an effect, and `false` on unmount. */
export function BscRedeemPanel({active, onBusyChange}: {active: boolean; onBusyChange?: (busy: boolean) => void}) {
  const {address: owner, chainId, connector} = useAccount();
  const id = useId();
  const [deployment, setDeployment] = useState<Deployment | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const [floorText, setFloorText] = useState("0.99");
  const [swapBps, setSwapBps] = useState("50");
  const [bridgeBps, setBridgeBps] = useState("50");
  const [curveSlippageBps, setCurveSlippageBps] = useState("50");
  const [quote, setQuote] = useState<RedeemQuote | null>(null);
  const [smart, setSmart] = useState<BscSmartRedeemState | null>(null);
  const [selectedVenue, setSelectedVenue] = useState<SmartRouteVenue | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [floorAcknowledged, setFloorAcknowledged] = useState(false);
  const [freezeAcknowledged, setFreezeAcknowledged] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [records, setRecords] = useState<RedeemRecord[]>([]);
  const [unreadable, setUnreadable] = useState<string | null>(null);
  const [trackNote, setTrackNote] = useState<string | null>(null);
  const [tracking, setTracking] = useState(false);
  const [rowsBusy, setRowsBusy] = useState<ReadonlySet<number>>(new Set());
  const [lookup, setLookup] = useState("");
  const [now, setNow] = useState<number | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const quoteGeneration = useRef(0);
  const quoteAbortRef = useRef<AbortController | null>(null);
  const trackAbortRef = useRef<AbortController | null>(null);
  const ownerRef = useRef(owner);
  const submittingRef = useRef(false);
  const submitGenRef = useRef(0);
  const flow = useBscWriteFlow(owner, chainId);
  const balanceQuery = useQuery({queryKey: ["bsc-redeem-oft-balance", owner ?? null, deployment?.oft ?? null], enabled: !!owner && !!deployment && active,
    queryFn: () => bscReadClient().readContract({address: deployment!.oft, abi: MARKET_TOKEN_ABI, functionName: "balanceOf", args: [owner!]}), ...ACCOUNT_POLL});
  const balance = balanceQuery.data;
  const walletScope = `${owner?.toLowerCase() ?? ""}:${chainId ?? ""}`;
  const [prevWalletScope, setPrevWalletScope] = useState(walletScope);
  const [prevOwner, setPrevOwner] = useState(owner?.toLowerCase() ?? "");
  const [prevActive, setPrevActive] = useState(active);
  if (prevWalletScope !== walletScope) {
    setPrevWalletScope(walletScope);
    setSubmitting(false);
    setQuoting(false);
    setQuote(null);
    setSmart(null);
    setSelectedVenue(null);
    setError(null);
    setFloorAcknowledged(false);
    setFreezeAcknowledged(false);
    setTermsAccepted(false);
  }
  if (prevOwner !== (owner?.toLowerCase() ?? "")) {
    setPrevOwner(owner?.toLowerCase() ?? "");
    setRecords([]);
    setUnreadable(null);
    setTrackNote(null);
    setTracking(false);
  }
  if (prevActive !== active) {
    setPrevActive(active);
    if (!active) {
      setQuoting(false);
      setTracking(false);
    }
  }
  useEffect(() => {
    ownerRef.current = owner;
    submitGenRef.current++;
    submittingRef.current = false;
  }, [owner, chainId]);
  useEffect(() => {
    if (!active) {
      quoteGeneration.current++;
      quoteAbortRef.current?.abort();
      trackAbortRef.current?.abort();
    }
  }, [active]);
  useEffect(() => {
    quoteGeneration.current++;
    quoteAbortRef.current?.abort();
    trackAbortRef.current?.abort();
  }, [owner, chainId]);
  useEffect(() => () => { submitGenRef.current++; quoteAbortRef.current?.abort(); trackAbortRef.current?.abort(); }, []);
  const deploymentLoadedRef = useRef(false);
  useEffect(() => {
    if (!active || deploymentLoadedRef.current) return;
    const controller = new AbortController();
    loadDeployment(controller.signal).then(d => {if (!controller.signal.aborted) {deploymentLoadedRef.current = true; setUnavailable(null); setDeployment(d);}})
      .catch(e => {if (!controller.signal.aborted) setUnavailable(e instanceof Error ? e.message : "BNB Chain redemption is not available.");});
    return () => controller.abort();
  }, [active]);
  useEffect(() => {
    if (!owner) return;
    let cancelled = false;
    const account = owner;
    const load = () => {
      if (cancelled || ownerRef.current?.toLowerCase() !== account.toLowerCase()) return;
      try {
        const loaded = redeemJournal(localStorage, account).load();
        if (cancelled || ownerRef.current?.toLowerCase() !== account.toLowerCase()) return;
        setRecords(loaded.records);
        setUnreadable(loaded.quarantined ? "Saved redemption data on this browser could not be read. It was kept unchanged and a fresh list started."
          : loaded.unreadable > 0 ? `${loaded.unreadable} saved redemption record${loaded.unreadable === 1 ? "" : "s"} could not be read and ${loaded.unreadable === 1 ? "was" : "were"} kept unchanged.` : null);
      } catch (e) {
        if (cancelled || ownerRef.current?.toLowerCase() !== account.toLowerCase()) return;
        setRecords([]);
        setUnreadable(null);
        setError(e instanceof Error ? e.message : "Saved redemptions are unreadable.");
      }
    };
    void Promise.resolve().then(load);
    window.addEventListener("storage", load);
    return () => { cancelled = true; window.removeEventListener("storage", load); };
  }, [owner]);
  useEffect(() => {
    if ((!quote && !smart) || !active) return;
    const tick = () => { if (typeof document !== "undefined" && document.hidden) return; setNow(Date.now()); };
    const init = window.setTimeout(tick, 0);
    const t = window.setInterval(tick, 1000);
    const onVis = () => { if (!document.hidden) setNow(Date.now()); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
    return () => { window.clearTimeout(init); window.clearInterval(t); if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis); };
  }, [quote, smart, active]);

  const useSmart = Boolean(deployment?.curve);
  const floor = parseFloor(floorText);
  let parsedShares: bigint | null = null;
  try {
    if (/^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(amount)) {
      const shares = parseUnits(amount, 18);
      if (shares > 0n) parsedShares = shares;
    }
  } catch {/* Incomplete input prepares nothing. */}
  let input: RedeemInput | null = null;
  if (owner && floor !== null && parsedShares !== null && parsedShares >= 10n ** 12n) {
    input = {account: owner, amount: parsedShares, floor, swapBps: BigInt(swapBps), bridgeBps: BigInt(bridgeBps)};
  }
  const canQuote = Boolean(deployment && owner && parsedShares !== null && (deployment.curve || input));

  const clockMs = now ?? 0;
  const activeRedeemQuote = useSmart ? (selectedVenue === "redeem" ? smart?.redeem ?? null : null) : quote;
  const activeCurveQuote = useSmart && selectedVenue === "curve" && smart?.curve && owner && parsedShares !== null && smart.account === owner.toLowerCase() && smart.amount === parsedShares && smart.curve.validUntil !== undefined && clockMs < smart.curve.validUntil ? smart.curve : null;

  // BP-W1-10: liveness on the browser's own clock, from the moment it asked for the quote.
  const live = activeRedeemQuote && input && deployment && activeRedeemQuote.validUntil !== undefined && clockMs < activeRedeemQuote.validUntil && activeRedeemQuote.amountRequested === input.amount && activeRedeemQuote.floor === input.floor
    && activeRedeemQuote.swapBps === input.swapBps && activeRedeemQuote.bridgeBps === input.bridgeBps && activeRedeemQuote.account.toLowerCase() === input.account.toLowerCase() ? activeRedeemQuote : null;
  const floorWarning = live ? !live.parMeetsFloor : false;
  const frozen = live ? live.settlement.state !== "open" : false;
  const onBsc = chainId === 56;
  const busy = flow.busy || submitting || rowsBusy.size > 0;
  const busyRef = useRef(onBusyChange);
  useEffect(() => {busyRef.current = onBusyChange;}, [onBusyChange]);
  useEffect(() => {busyRef.current?.(busy);}, [busy]);
  useEffect(() => () => {busyRef.current?.(false);}, []);
  const onRowBusy = useCallback((createdAt: number, rowBusy: boolean) => setRowsBusy(current => {
    if (current.has(createdAt) === rowBusy) return current;
    const next = new Set(current); if (rowBusy) next.add(createdAt); else next.delete(createdAt); return next;
  }), []);
  const edit = (fn: () => void) => {quoteGeneration.current++; quoteAbortRef.current?.abort(); setQuoting(false); setQuote(null); setSmart(null); setSelectedVenue(null); setError(null); setFloorAcknowledged(false); setFreezeAcknowledged(false); fn();};
  const provider = async (): Promise<BscProvider> => {
    const p = await connector?.getProvider() as BscProvider | undefined;
    if (!p || typeof p.request !== "function") throw new Error("Connect a supported wallet first.");
    return p;
  };
  const getQuote = async () => {
    if (!deployment || !owner || parsedShares === null || (!deployment.curve && !input)) return;
    const gen = ++quoteGeneration.current;
    quoteAbortRef.current?.abort();
    const controller = new AbortController();
    quoteAbortRef.current = controller;
    const reqShares = parsedShares;
    const reqInput = input;
    setQuoting(true); setError(null); setQuote(null); setSmart(null); setSelectedVenue(null); setFloorAcknowledged(false); setFreezeAcknowledged(false);
    try {
      const requestedAt = Date.now();
      if (deployment.curve) {
        const slip = BigInt(curveSlippageBps);
        const payload = reqInput
          ? JSON.parse(bridgeJson({...reqInput, slippageBps: slip}))
          : {account: owner, amount: reqShares.toString(), swapBps, bridgeBps, slippageBps: slip.toString()};
        const value = await bridgeRequest("/api/bsc/redeem/smart-quote", payload, controller.signal) as {ranking?: unknown; quotes?: Record<string, unknown>};
        if (gen !== quoteGeneration.current || controller.signal.aborted) return;
        const wireRanking = parseSmartRouteRanking(value.ranking);
        const rawQuotes = value.quotes && typeof value.quotes === "object" ? value.quotes : {};
        const checkedAt = Date.now();
        const curveQuote = rawQuotes.curve
          ? parseCurveSwapQuote(rawQuotes.curve, {chainId: 56, pool: deployment.curve.pool, adapter: deployment.curve.adapter, stableToken: deployment.curve.stableToken, susdfrToken: deployment.oft, stableIndex: deployment.curve.stableIndex, susdfrIndex: deployment.curve.susdfrIndex, stableDecimals: 18, susdfrDecimals: 18, stableSymbol: deployment.curve.stableAsset}, {account: owner, direction: "sell", amountIn: reqShares, slippageBps: slip}, requestedAt, checkedAt)
          : null;
        const redeemQuote = rawQuotes.redeem && reqInput
          ? parseRedeemQuote(rawQuotes.redeem, deployment.composer, reqInput, requestedAt, checkedAt)
          : null;
        // CRV-FC4-03: cross-check Curve oracleRate18 against the 1:1 redeem quote's implied share price.
        if (curveQuote && redeemQuote && redeemQuote.amount > 0n) {
          const redeemImpliedPrice18 = (redeemQuote.estimatedClaim * 10n ** 18n) / redeemQuote.amount;
          if (!sharePricesConsistent(curveQuote.oracleRate18, redeemImpliedPrice18, 2_500n)) {
            throw new Error("BNB Chain route oracle prices disagreed. Refresh the quote.");
          }
        }
        const redeemWarnings: string[] = [];
        if (redeemQuote && redeemQuote.settlement.state !== "open") {
          redeemWarnings.push(`Ethereum queue settlement is frozen (${settlementCauses(redeemQuote.settlement)}).`);
        }
        if (redeemQuote && !redeemQuote.parMeetsFloor) {
          redeemWarnings.push("Your chosen minimum price is above today's par return after bridge fees.");
        }
        const ranking = reconcileSmartRouteRanking(
          wireRanking,
          {
            curve: curveQuote
              ? {
                  expectedOut: curveQuote.expectedOut,
                  minOut: curveQuote.minOut,
                  outputDecimals: curveQuote.tokenOutDecimals,
                  outputSymbol: curveQuote.tokenOutSymbol,
                  nativeFeeWei: 0n,
                  nativeSymbol: "BNB",
                  grossOutUsd18: normalizeTo18(curveQuote.expectedOut, curveQuote.tokenOutDecimals),
                  feeUsd18: 0n,
                  priceImpactBps: curveQuote.priceImpactBps,
                  poolLiquidityUsd18: curveQuote.poolOutLiquidityUsd18,
                  depthUtilizationBps: curveQuote.depthUtilizationBps,
                }
              : null,
            redeem: redeemQuote
              ? {
                  expectedOut: bscUsdt(redeemQuote.parReceipt),
                  minOut: bscUsdt(redeemQuote.minimumReceipt),
                  outputDecimals: 18,
                  outputSymbol: "USDT",
                  nativeFeeWei: redeemQuote.nativeFee,
                  nativeSymbol: "BNB",
                  grossOutUsd18: bscUsdt(redeemQuote.parReceipt),
                  feeUsd18: nativeFeeToUsd18(redeemQuote.nativeFee, DEFAULT_NATIVE_USD_18.BNB),
                  degraded: redeemQuote.settlement.state !== "open" || !redeemQuote.parMeetsFloor,
                  requiredWarning: redeemWarnings.length > 0 ? redeemWarnings.join(" ") : null,
                }
              : null,
          },
          "sell",
        );
        setSmart({account: owner.toLowerCase(), amount: reqShares, input: reqInput, slippageBps: slip, ranking, curve: curveQuote, redeem: redeemQuote});
        const pick = (ranking.recommended === "curve" && curveQuote) || (ranking.recommended === "redeem" && redeemQuote)
          ? ranking.recommended
          : curveQuote ? "curve" : redeemQuote ? "redeem" : null;
        setSelectedVenue(pick);
        setNow(checkedAt);
      } else if (reqInput) {
        const value = await bridgeRequest("/api/bsc/redeem", JSON.parse(bridgeJson(reqInput)), controller.signal) as {quote?: unknown};
        if (gen !== quoteGeneration.current || controller.signal.aborted) return;
        setQuote(parseRedeemQuote(value.quote, deployment.composer, reqInput, requestedAt, Date.now())); setNow(Date.now());
      }
    } catch (e) {if (gen === quoteGeneration.current && !controller.signal.aborted) setError(e instanceof Error ? e.message : "A redemption quote is unavailable.");}
    finally {if (quoteAbortRef.current === controller) setQuoting(false);}
  };
  const sellOnBscCurve = async () => {
    if (!activeCurveQuote || !deployment?.curve || !owner || !smart || flow.busy || submittingRef.current) return;
    if (smart.account !== owner.toLowerCase()) {setError("Connected wallet changed since quoting. Refresh quote first."); return;}
    const q = activeCurveQuote, c = deployment.curve, oft = deployment.oft, account = owner, amt = smart.amount, slip = smart.slippageBps;
    const submitGen = ++submitGenRef.current;
    const isCurrentOwner = () => submitGenRef.current === submitGen && ownerRef.current?.toLowerCase() === account.toLowerCase();
    submittingRef.current = true; setSubmitting(true); setError(null);
    const runSell = async () => {
      const expectedCurve = {chainId: 56 as const, pool: c.pool, adapter: c.adapter, stableToken: c.stableToken, susdfrToken: oft, stableIndex: c.stableIndex, susdfrIndex: c.susdfrIndex, stableDecimals: 18, susdfrDecimals: 18 as const, stableSymbol: c.stableAsset};
      assertCurveSwapQuote(q, expectedCurve, {account, direction: "sell", amountIn: amt, slippageBps: slip});
      assertCurveQuoteLive(q.validUntil, Date.now());
      const p = await provider();
      if (!isCurrentOwner()) return;
      const read = bscReadClient();
      const [shareBal, bnbBal, currentAllowance] = await Promise.all([
        read.readContract({address: oft, abi: ERC20_APPROVAL_ABI, functionName: "balanceOf", args: [account]}),
        read.getBalance({address: account}),
        read.readContract({address: oft, abi: ERC20_APPROVAL_ABI, functionName: "allowance", args: [account, c.pool]}),
      ]);
      if (!isCurrentOwner()) return;
      if (shareBal < q.amountIn) throw new Error("Your BNB Chain sUSDfr balance is below the quoted amount.");
      if (bnbBal === 0n) throw new Error("You need BNB on BNB Chain to pay gas.");
      if (currentAllowance < q.amountIn) {
        const approveData = encodeFunctionData({abi: ERC20_APPROVAL_ABI, functionName: "approve", args: [c.pool, q.amountIn]});
        let approved = false;
        await flow.run({
          call: {to: oft, data: approveData, value: 0n},
          account, provider: p, read,
          checkResult: assertErc20ApproveResult,
          describeError: redeemSendErrorMessage,
          onSuccess: () => {approved = true;},
        });
        if (!approved || !isCurrentOwner()) return;
      }
      await flow.run({
        call: {to: q.pool, data: q.calldata, value: 0n},
        account, provider: p, read,
        checkResult: (data) => assertCurveExchangeResult(data, q.minOut),
        describeError: redeemSendErrorMessage,
        assertBeforeWallet: () => {
          assertCurveSwapQuote(q, expectedCurve, {account, direction: "sell", amountIn: amt, slippageBps: slip});
          assertCurveQuoteLive(q.validUntil, Date.now());
        },
        onSuccess: () => {void balanceQuery.refetch(); if (isCurrentOwner()) {setSmart(null); setSelectedVenue(null); setAmount("");}},
      });
    };
    try {
      if (typeof navigator !== "undefined" && navigator.locks && typeof navigator.locks.request === "function") {
        await navigator.locks.request(`frv:bsc-redeem:${account.toLowerCase()}`, {ifAvailable: true}, async (lock) => {
          if (!lock) throw new Error("Another tab is preparing a BNB Chain sale for this wallet.");
          await runSell();
        });
      } else {
        await runSell();
      }
    } catch (e) {if (isCurrentOwner()) setError(redeemSendErrorMessage(e));}
    finally {if (submitGenRef.current === submitGen) {submittingRef.current = false; setSubmitting(false);}}
  };
  const send = async () => {
    if (activeCurveQuote) {await sellOnBscCurve(); return;}
    if (!live || !input || !owner || !deployment || flow.busy || submittingRef.current || (floorWarning && !floorAcknowledged) || (frozen && !freezeAcknowledged) || !termsAccepted) return;
    const q = live, i = input, journal = redeemJournal(localStorage, owner);
    const createdAt = Date.now();
    const data = encodeFunctionData({abi: STARGATE_ABI, functionName: "send", args: [q.send, {nativeFee: q.nativeFee, lzTokenFee: 0n}, owner]});
    let rejected = false;
    const account = owner;
    const submitGen = ++submitGenRef.current;
    const isCurrentOwner = () => submitGenRef.current === submitGen && ownerRef.current?.toLowerCase() === account.toLowerCase();
    submittingRef.current = true; setSubmitting(true); setError(null);
    const runSend = async () => {
      const p = await provider();
      if (!isCurrentOwner()) return;
      const read = bscReadClient();
      await flow.run({call: {to: deployment.oft, data, value: q.nativeFee}, account, provider: p, read,
        // Corrovera BP-W1-02 (AE-W-09): the bridge's enforced options are read again inside the flow's busy state, and
        // must be exactly the bytes the quote was built on.
        preflight: async () => {
          const enforced = await read.readContract({address: deployment.oft, abi: OFT_OPTIONS_ABI, functionName: "enforcedOptions", args: [30101, REDEEM.sendAndCallMsgType]});
          if (typeof enforced !== "string" || enforced.toLowerCase() !== q.enforcedOptions.toLowerCase()) throw new Error("The bridge's delivery options changed since your quote. Refresh it.");
        },
        describeError: e => {if (isWalletRefusal(e)) rejected = true; return redeemSendErrorMessage(e);},
        checkResult: (result: Hex) => {
          const [message, receipt] = decodeFunctionResult({abi: OFT_SEND_ABI, functionName: "send", data: result});
          if (/^0x0{64}$/.test(message.guid) || receipt.amountSentLD !== q.amount || receipt.amountReceivedLD !== q.amount) throw new Error("The bridge send simulation did not confirm the intended amount.");
        },
        assertBeforeWallet: () => {
          assertRedeemQuote(q, deployment.composer, i);
          assertQuoteLive(q.validUntil, Date.now());
          const saved = journal.add({version: 1, account, createdAt, phase: "wallet", amount: q.amount, floor: q.floor});
          if (isCurrentOwner()) setRecords(saved);
        },
        onSubmitted: hash => {
          const updated = journal.update(createdAt, {phase: "submitted", sourceHash: hash});
          if (isCurrentOwner()) setRecords(updated);
        },
        onSuccess: () => {void balanceQuery.refetch(); if (isCurrentOwner()) {setQuote(null); setSmart(null); setSelectedVenue(null); setAmount("");}}});
      // A wallet refusal sent nothing; any other failure after the handoff keeps the record for hash recovery.
      if (rejected) {
        const cleaned = journal.discardUnsent(createdAt);
        if (isCurrentOwner()) setRecords(cleaned);
      }
    };
    try {
      if (typeof navigator !== "undefined" && navigator.locks && typeof navigator.locks.request === "function") {
        await navigator.locks.request(`frv:bsc-redeem:${account.toLowerCase()}`, {ifAvailable: true}, async (lock) => {
          if (!lock) throw new Error("Another tab is preparing a BNB Chain redemption for this wallet.");
          await runSend();
        });
      } else {
        await runSend();
      }
    } catch (e) {if (isCurrentOwner()) setError(redeemSendErrorMessage(e));}
    finally {if (submitGenRef.current === submitGen) {submittingRef.current = false; setSubmitting(false);}}
  };
  /** Corrovera BP-W1-06: one lookup asks the server what the pasted value is, and saves it by kind, or nothing. */
  const track = async () => {
    if (!owner || tracking) return;
    const account = owner;
    const value = lookup.trim();
    setTrackNote(null);
    if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {setError("Enter a BNB Chain transaction hash or a redemption id (0x followed by 64 hex characters)."); return;}
    trackAbortRef.current?.abort();
    const controller = new AbortController();
    trackAbortRef.current = controller;
    setTracking(true); setError(null);
    try {
      const reply = await bridgeRequest("/api/bsc/redeem/status", JSON.parse(bridgeJson({account, lookup: value.toLowerCase(), cursor: {}})), controller.signal) as {status?: unknown};
      if (controller.signal.aborted || ownerRef.current?.toLowerCase() !== account.toLowerCase()) return;
      const s = parseRedeemStatus(reply.status);
      if (s.resolved === "not-found") {
        setTrackNote("No BNB Chain transaction from this wallet, and no redemption with this id, was found. A redemption still crossing to Ethereum can be tracked now by its BNB Chain transaction hash, or by its id once it arrives.");
        return;
      }
      const journal = redeemJournal(localStorage, account);
      const record: RedeemRecord = s.resolved === "source"
        ? {version: 1, account, createdAt: Date.now(), phase: "tracking", sourceHash: value.toLowerCase() as Hex}
        : {version: 1, account, createdAt: Date.now(), phase: "tracking", guid: (s.guid ?? value.toLowerCase()) as Hex};
      if (s.resolved !== "source" && s.resolved !== "guid") throw new Error("The redemption could not be identified.");
      const next = journal.add(record);
      if (ownerRef.current?.toLowerCase() === account.toLowerCase()) {
        setRecords(next);
        setLookup("");
      }
    } catch (e) {
      if (!controller.signal.aborted && ownerRef.current?.toLowerCase() === account.toLowerCase()) {
        setError(e instanceof Error ? e.message : "The redemption could not be saved.");
      }
    }
    finally {if (trackAbortRef.current === controller) setTracking(false);}
  };
  const remove = (record: RedeemRecord) => {
    if (!owner || record.account.toLowerCase() !== owner.toLowerCase()) return;
    try {setRecords(redeemJournal(localStorage, owner).removeUnconfirmed(record.createdAt));}
    catch (e) {setError(e instanceof Error ? e.message : "The record could not be removed.");}
  };
  const onCursor = (record: RedeemRecord, s: RedeemStatus) => {
    const account = record.account;
    if (!ownerRef.current || ownerRef.current.toLowerCase() !== account.toLowerCase()) return;
    try {
      const journal = redeemJournal(localStorage, account);
      const phase = displayPhase(s);
      const isTerminal =
        phase === "source-reverted" ||
        ((phase === "delivered-par" || phase === "delivered-market" || phase === "recovered") &&
          (!s.ethereum || s.ethereum.request.nativeCredit === 0n));
      const changed =
        JSON.stringify(bridgeJson(s.cursor)) !== JSON.stringify(bridgeJson(record.cursor ?? {})) ||
        (s.guid && s.guid !== record.guid) ||
        (isTerminal && !record.terminal);
      if (changed) {
        const next = journal.update(record.createdAt, {
          cursor: s.cursor,
          ...(s.guid ? {guid: s.guid} : {}),
          ...(isTerminal ? {terminal: true} : {}),
        });
        if (ownerRef.current?.toLowerCase() === account.toLowerCase()) setRecords(next);
      }
    } catch {/* The status display does not depend on saving its cursor. */}
  };
  const ownRecords = owner ? records.filter(r => r.account.toLowerCase() === owner.toLowerCase()) : [];

  if (unavailable) return <p role="status" className="mt-4 rounded-xl border border-line p-3 text-[12px] leading-relaxed text-ink-muted">{unavailable}</p>;
  return <div className="flex min-w-0 flex-1 flex-col" aria-label="Redeem sUSDfr on BNB Chain">
    <p className="mt-3 text-[13px] leading-relaxed text-ink-muted">{useSmart ? `Exit sUSDfr on BNB Chain to ${deployment!.curve!.stableAsset}. Smart routing compares instant local BNB Chain Curve swaps (no KYC) against the Ethereum 1:1 FIFO redemption queue (KYC-verified wallets).` : "Send sUSDfr from BNB Chain to the Ethereum redemption queue and receive USDT back on BNB Chain. When your request settles it is redeemed 1:1 first. If 1:1 cannot complete, a market sale can complete it instead, never below the minimum price you set. Your wallet must be KYC-verified on Ethereum."}</p>
    <div className="action-card-route action-card-route--buy mt-5" aria-label="BNB Chain sUSDfr to Ethereum redemption queue to BNB Chain USDT">
      <span><b>sUSDfr</b><small>BNB Chain</small></span><i aria-hidden><em/></i><span className="action-card-route__core"><b>{activeCurveQuote ? "Curve Pool" : "Queue, then 1:1"}</b><small>{activeCurveQuote ? "BNB Chain" : "Ethereum"}</small></span><i aria-hidden><em/></i><span><b>{activeCurveQuote ? deployment!.curve!.stableAsset : "USDT"}</b><small>BNB Chain</small></span>
    </div>
    <label htmlFor={`${id}-amount`} className="mt-5 text-[12px] font-semibold">sUSDfr to redeem on BNB Chain</label>
    <div className="mt-1 flex min-w-0 items-center gap-2">
      <input id={`${id}-amount`} value={amount} onChange={e => edit(() => setAmount(e.target.value))} disabled={busy || quoting} inputMode="decimal" autoComplete="off" placeholder="0.00" className="op-field min-w-0 flex-1 px-4 py-3 font-mono text-[16px]"/>
      <button type="button" disabled={busy || quoting || balance === undefined || balance < 10n ** 12n} onClick={() => edit(() => setAmount(formatUnits(balance! / 10n ** 12n * 10n ** 12n, 18)))} aria-label="Use maximum sUSDfr balance" className="u-link min-h-8 px-2 text-[12px] disabled:opacity-40">Max</button>
    </div>
    <p role="status" aria-label="sUSDfr balance on BNB Chain" className="mt-1.5 text-[11.5px] text-ink-muted">Balance: {balance !== undefined ? `${formatUnits(balance, 18)} sUSDfr` : !owner ? "Connect a wallet" : balanceQuery.isError ? "Unavailable" : "Loading…"}</p>
    {useSmart ? <label className="mt-3 block text-[12px] font-semibold" htmlFor={`${id}-curve-slippage`}>Curve instant swap slippage
      <select id={`${id}-curve-slippage`} value={curveSlippageBps} disabled={busy || quoting} onChange={e => edit(() => setCurveSlippageBps(e.target.value))} className="op-field mt-1 w-full px-3 py-2">{BOUNDS.map(b => <option key={b.bps} value={b.bps}>{b.label}</option>)}</select>
    </label> : null}
    <fieldset className="mt-4 min-w-0">
      <legend className="text-[12px] font-semibold">Your minimum price, USDT per USDfr</legend>
      <div className="mt-1 flex flex-wrap gap-2">{FLOOR_PRESETS.map(p => <button key={p} type="button" aria-pressed={floorText === p} disabled={busy || quoting} onClick={() => edit(() => setFloorText(p))}
        className={`rounded-pill border px-3 py-1.5 text-[12px] ${floorText === p ? "border-accent bg-accent-faint text-accent" : "border-line text-ink-faint"}`}>{p}</button>)}</div>
      <label htmlFor={`${id}-floor`} className="sr-only">Minimum price</label>
      <input id={`${id}-floor`} value={floorText} onChange={e => edit(() => setFloorText(e.target.value))} disabled={busy || quoting} inputMode="decimal" autoComplete="off" className="op-field mt-2 w-full px-3 py-2 font-mono text-[13px]" aria-invalid={floor === null || undefined}/>
      <p className={`mt-1 text-[11.5px] ${floor === null ? "text-danger" : "text-ink-muted"}`}>{floor === null ? "Choose a minimum between 0.95 and 0.995." : "Measured on the USDT that arrives on BNB Chain, after the bridge fee. 1:1 usually delivers about 0.998. A higher minimum leaves less room before a request can only complete by your own action."}</p>
    </fieldset>
    <details className="mt-3 text-[12px]"><summary className="cursor-pointer font-semibold">Swap and bridge-fee bounds</summary>
      <div className="mt-2 grid grid-cols-2 gap-3">
        <label className="min-w-0" htmlFor={`${id}-swap`}>USDC to USDT swap<select id={`${id}-swap`} value={swapBps} disabled={busy || quoting} onChange={e => edit(() => setSwapBps(e.target.value))} className="op-field mt-1 w-full px-3 py-2">{BOUNDS.map(b => <option key={b.bps} value={b.bps}>{b.label}</option>)}</select></label>
        <label className="min-w-0" htmlFor={`${id}-bridge`}>USDT bridge fee<select id={`${id}-bridge`} value={bridgeBps} disabled={busy || quoting} onChange={e => edit(() => setBridgeBps(e.target.value))} className="op-field mt-1 w-full px-3 py-2">{BOUNDS.map(b => <option key={b.bps} value={b.bps}>{b.label}</option>)}</select></label>
      </div>
      <p className="mt-2 text-[11.5px] text-ink-muted">Each is a ceiling the contract enforces when it completes your request. Your minimum price applies in every case.</p>
    </details>
    {useSmart && smart ? <SmartRouteComparison ranking={smart.ranking} selectedVenue={selectedVenue} onSelectVenue={v => {setSelectedVenue(v); setError(null);}} disabled={busy} label="BNB Chain exit routes"/> : null}
    {activeCurveQuote ? <dl className="mt-4 space-y-2 border-y border-line py-3 text-[12px]">
      <Row label="Selected venue" value={`BSC Curve Pool (instant, no KYC)`}/>
      <Row label={`Expected ${activeCurveQuote.tokenOutSymbol}`} value={`${formatUnits(activeCurveQuote.expectedOut, activeCurveQuote.tokenOutDecimals)} ${activeCurveQuote.tokenOutSymbol}`}/>
      <Row label={`Minimum ${activeCurveQuote.tokenOutSymbol}`} value={`${formatUnits(activeCurveQuote.minOut, activeCurveQuote.tokenOutDecimals)} ${activeCurveQuote.tokenOutSymbol}`}/>
      <Row label="Oracle NAV rate" value={`$${Number(formatUnits(activeCurveQuote.oracleRate18, 18)).toFixed(6)}`}/>
      <Row label="Bridge message fee" value="None (single BNB Chain swap)"/>
      <Row label="Quote" value={`${Math.max(0, Math.ceil((activeCurveQuote.validUntil! - clockMs) / 1000))}s remaining`}/>
    </dl> : live ? <dl className="mt-4 space-y-2 border-y border-line py-3 text-[12px]">
      <Row label="You send on BNB Chain" value={`${formatUnits(live.amount, 18)} sUSDfr`}/>
      {live.dustRemainder > 0n ? <Row label="Left in your wallet (below bridge precision)" value={`${formatUnits(live.dustRemainder, 18)} sUSDfr`}/> : null}
      <Row label="Redemption value today" value={`${formatUnits(live.estimatedClaim, 18)} USDfr`}/>
      <Row label="1:1 would deliver today" value={`${formatUnits(bscUsdt(live.parReceipt), 18)} USDT`}/>
      <Row label="That is, per USDfr" value={`${formatFloor(live.parPrice)} USDT`}/>
      <Row label="Your minimum" value={`${formatUnits(bscUsdt(live.minimumReceipt), 18)} USDT`}/>
      <Row label="BNB Chain message fee" value={`${formatEther(live.nativeFee)} BNB`}/>
      <Row label="ETH credit for the USDT return (set by the bridge, included)" value={`${formatEther(live.composeValueWei)} ETH`}/>
      <Row label="Quote" value={`${Math.max(0, Math.ceil((live.validUntil! - clockMs) / 1000))}s remaining`}/>
    </dl> : (quote || (smart && selectedVenue)) ? <p className="mt-3 text-[12px] text-warn">Quote expired or inputs changed. Refresh before sending.</p> : null}
    {live ? <p className="mt-2 text-[11.5px] leading-relaxed text-ink-faint">The redemption value is set when the queue settles your request and can differ from today&apos;s figure, including after credit losses. Settlement can take days or longer. Unused ETH credit is refundable to you on Ethereum.</p> : null}
    {live && creditBand(live) ? <p role="status" className="mt-3 rounded-xl border border-warn p-3 text-[12px] leading-relaxed">This redemption would use more than half of Stargate&apos;s current USDT limit toward BNB Chain ({formatUnits(live.parUsdt, 6)} of {formatUnits(live.returnCredit, 6)} USDT). If the limit is used up when your request settles, completion waits until it recovers, and you can instead take USDfr on Ethereum.</p> : null}
    {live && frozen ? <div role="alert" className="mt-3 rounded-xl border border-warn p-3 text-[12px] leading-relaxed">
      <p className="font-semibold">{live.settlement.state === "unknown" ? "This page could not confirm whether queue settlement is frozen: the queue runs a version this page has not been reviewed against."
        : `Queue settlement on Ethereum is frozen (${settlementCauses(live.settlement)}). A redemption sent now joins the queue, but nothing settles until the freeze ends, and once it has joined it cannot be taken back as sUSDfr. You may prefer to wait.`}</p>
      <label className="mt-2 flex items-start gap-2"><input type="checkbox" checked={freezeAcknowledged} onChange={e => setFreezeAcknowledged(e.target.checked)} /><span>I understand my request may wait in the queue until settlement resumes</span></label>
    </div> : null}
    {live && floorWarning ? <div role="alert" className="mt-3 rounded-xl border border-warn p-3 text-[12px] leading-relaxed">
      <p className="font-semibold">At today&apos;s prices 1:1 would deliver about {formatFloor(live.parPrice)} USDT per USDfr, below your minimum of {formatFloor(live.floor)}.</p>
      <p className="mt-1">If that is still true when your request settles, Forest Road&apos;s executor and Complete at 1:1 will both refuse it. Only your own Complete with market fallback can then finish it, by a market sale that never pays below your minimum. Lower your minimum to {formatFloor(live.parPrice)} or less if you want 1:1 to remain possible.</p>
      <label className="mt-2 flex items-start gap-2"><input type="checkbox" checked={floorAcknowledged} onChange={e => setFloorAcknowledged(e.target.checked)} /><span>I understand my own action may be needed and the result may be a market sale</span></label>
    </div> : null}
    {live ? <label className="mt-3 flex items-start gap-2 text-[12px] leading-relaxed text-ink-muted"><input type="checkbox" checked={termsAccepted} onChange={e => setTermsAccepted(e.target.checked)} className="mt-0.5"/>
      <span>I understand this request joins the Ethereum redemption queue, cannot be cancelled once sent, and settles at the queue&apos;s value when it fills, not at today&apos;s figure.</span></label> : null}
    {!owner ? <p className="mt-4 text-[12px] text-ink-muted">Connect a wallet to redeem.</p> : !onBsc ? <button type="button" disabled={busy || quoting} className="op-action mt-4 w-full px-5 py-2.5 text-[13px]" onClick={() => {setError(null); void provider().then(switchToBsc).catch(e => setError(bscErrorMessage(e)));}}>Switch wallet to BNB Chain</button> : null}
    <div className="mt-4 grid grid-cols-2 gap-3">
      <button type="button" onClick={() => void getQuote()} disabled={!active || !canQuote || quoting || busy} className="op-action px-3 py-2.5 text-[12px]">{quoting ? "Preparing…" : quote || smart ? "Refresh quote" : "Get quote"}</button>
      <button type="button" onClick={() => void send()} disabled={!active || !onBsc || busy || (!activeCurveQuote && (!live || !termsAccepted || (floorWarning && !floorAcknowledged) || (frozen && !freezeAcknowledged)))} className="op-action px-3 py-2.5 text-[12px]">{activeCurveQuote ? "Sell on BSC Curve" : "Redeem on BNB Chain"}</button>
    </div>
    <BscStatusLine status={flow.status} onStopWaiting={flow.stopWaiting} />
    {error ? <p role="alert" className="mt-3 text-[12px] leading-relaxed text-danger [overflow-wrap:anywhere]">{error}</p> : null}
    {owner && deployment ? <div className="mt-5 border-t border-line pt-3">
      <h4 className="text-[13px] font-semibold">Your BNB Chain redemptions</h4>
      {unreadable ? <p role="status" className="mt-1 text-[12px] text-warn">{unreadable}</p> : null}
      {ownRecords.length === 0 ? <p className="mt-1 text-[12px] text-ink-muted">None saved in this browser.</p> : null}
      {[...ownRecords].reverse().map(r => <RedeemRecordBoundary key={`${owner.toLowerCase()}:${r.createdAt}`} record={r} onRemove={remove}>
        <BscRedeemRequest record={r} composer={deployment.composer} active={active} onCursor={onCursor} onRemove={remove} onBusyChange={onRowBusy} />
      </RedeemRecordBoundary>)}
      <label htmlFor={`${id}-lookup`} className="mt-4 block text-[12px] font-semibold">Track a redemption by BNB Chain transaction hash or redemption id</label>
      <div className="mt-1 flex gap-2"><input id={`${id}-lookup`} value={lookup} onChange={e => {setLookup(e.target.value); setTrackNote(null);}} maxLength={66} placeholder="0x…" className="op-field min-w-0 flex-1 px-2 py-2 font-mono text-[11px]"/>
        <button type="button" onClick={() => void track()} disabled={tracking} className="u-link min-h-9 px-2 text-[12px]">{tracking ? "Looking…" : "Track"}</button></div>
      {trackNote ? <p role="status" className="mt-2 text-[12px] leading-relaxed text-ink-muted">{trackNote}</p> : null}
    </div> : null}
  </div>;
}
function Row({label, value}: {label: string; value: string}) {return <div className="flex min-w-0 flex-wrap justify-between gap-x-3 gap-y-1"><dt className="text-ink-faint">{label}</dt><dd className="min-w-0 font-mono text-right [overflow-wrap:anywhere]">{value}</dd></div>;}
