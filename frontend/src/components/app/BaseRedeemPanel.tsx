"use client";

import {useEffect, useId, useRef, useState} from "react";
import {encodeFunctionData, formatEther, formatUnits, parseUnits, type Address} from "viem";
import {useAccount} from "wagmi";
import {
  BASE_BRIDGE,
  baseAddress,
  baseApiErrorMessage,
  baseRedeemBuildEnabled,
  baseRedeemComposerOverlaps,
  parseBaseCoreBindings,
  type BaseCoreBindings,
} from "@/lib/baseBridge";
import {
  BASE_REDEEM,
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
  baseErrorMessage,
  buildErc20ApproveCall,
  readBaseAllowance,
  readBaseTokenBalance,
  switchToBase,
  type BaseProvider,
} from "@/lib/baseWallet";
import {STARGATE_ABI} from "@/lib/bscBridge";
import {settlementCauses} from "@/lib/bscRedeemFreeze";
import {
  parseSmartRouteRanking,
  type SmartRouteRanking,
  type SmartRouteVenue,
} from "@/lib/chainSmartRouter";
import {
  assertCurveQuoteLive,
  assertCurveSwapQuote,
  parseCurveSwapQuote,
  type CurveSwapQuote,
} from "@/lib/curvePoolQuote";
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
  input: BaseRedeemInput;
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
    if (baseRedeemComposerOverlaps(composer, bindings)) {
      return {status: "unavailable", message: "Base redemption bindings failed validation."};
    }
    let curve: BaseRedeemCurveInfo | null = null;
    if (body.curve && typeof body.curve === "object" && !Array.isArray(body.curve)) {
      const c = body.curve as Record<string, unknown>;
      if ((c.stableIndex === 0 || c.stableIndex === 1) && (c.susdfrIndex === 0 || c.susdfrIndex === 1) && c.stableIndex !== c.susdfrIndex) {
        curve = {
          pool: baseAddress(c.pool, "curvePool"),
          adapter: baseAddress(c.adapter, "curveAdapter"),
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
  const flow = useBaseWriteFlow();
  const [result, setResult] = useState<RedeemApiResult | null>(null);
  const [amount, setAmount] = useState("");
  const [slippage, setSlippage] = useState("50");
  const [floorText, setFloorText] = useState("0.99");
  const [cctpMode, setCctpMode] = useState<"standard" | "fast">("standard");
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [freezeAccepted, setFreezeAccepted] = useState(false);
  const [balanceState, setBalanceState] = useState<{key: string; value: bigint} | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [smart, setSmart] = useState<BaseSmartRedeemState | null>(null);
  const [selectedVenue, setSelectedVenue] = useState<SmartRouteVenue | null>(null);
  const [now, setNow] = useState(Date.now);
  const generation = useRef(0);

  useReportBusy(flow.busy, onBusyChange);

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
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active, smart]);

  const current = requestKey !== null && result?.key === requestKey ? result : null;
  const ready = current?.status === "ready" ? current : null;

  const balanceKey =
    active && owner && ready && chainId === BASE_CHAIN_ID
      ? `${owner.toLowerCase()}:${ready.bindings.oft.toLowerCase()}:${flow.status.phase}`
      : null;
  useEffect(() => {
    if (!balanceKey || !owner || !ready || !connector?.getProvider) return;
    let cancelled = false;
    void (async () => {
      try {
        const p = (await connector.getProvider()) as BaseProvider | undefined;
        if (!p || typeof p.request !== "function" || cancelled) return;
        const bal = await readBaseTokenBalance(p, ready.bindings.oft, owner);
        if (!cancelled) setBalanceState({key: balanceKey, value: bal});
      } catch {
        if (!cancelled) setBalanceState(null);
      }
    })();
    return () => { cancelled = true; };
  }, [balanceKey, owner, ready, connector]);

  const balance = balanceKey && balanceState?.key === balanceKey ? balanceState.value : null;

  if (!allowed) return null;

  const isLoading = requestKey !== null && result?.key !== requestKey;
  const floor = parseBaseRedeemFloor(floorText);
  const slippageBps = BigInt(slippage);

  let redeemInput: BaseRedeemInput | null = null;
  try {
    if (owner && floor !== null && /^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(amount.trim())) {
      const shares = parseUnits(amount.trim(), 18);
      if (shares >= BASE_BRIDGE.baseShareDust) {
        redeemInput = {
          account: owner,
          amount: shares,
          maxCctpFeeBps: cctpMode === "fast" ? 10n : 0n,
          minFinalityThreshold: cctpMode === "fast" ? BASE_REDEEM.cctpFastThreshold : BASE_REDEEM.cctpStandardThreshold,
          floor,
        };
      }
    }
  } catch { /* Incomplete input */ }

  const edit = (fn: () => void) => {
    generation.current++;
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
    if (!ready || !redeemInput) return;
    const gen = ++generation.current;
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
        body: JSON.stringify({
          account: reqInput.account,
          amount: reqInput.amount.toString(),
          slippageBps: reqSlippage.toString(),
          maxCctpFeeBps: reqInput.maxCctpFeeBps.toString(),
          minFinalityThreshold: reqInput.minFinalityThreshold.toString(),
          floor: reqInput.floor.toString(),
        }),
      });
      const json: unknown = await res.json().catch(() => null);
      if (gen !== generation.current) return;
      if (!res.ok || !json || typeof json !== "object" || (json as {ok?: unknown}).ok !== true) {
        setError(baseApiErrorMessage(json, "Could not compare Base redemption routes right now."));
        return;
      }
      const body = json as {ranking?: unknown; quotes?: Record<string, unknown>};
      const ranking = parseSmartRouteRanking(body.ranking);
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
              },
              {account: reqInput.account, direction: "sell", amountIn: reqInput.amount, slippageBps: reqSlippage},
              requestedAt,
              checkedAt,
            )
          : null;

      const redeem = quotesRaw.redeem
        ? parseBaseRedeemQuote(quotesRaw.redeem, ready.composer, reqInput, requestedAt, checkedAt)
        : null;

      setSmart({input: reqInput, slippageBps: reqSlippage, ranking, curve, redeem});
      setSelectedVenue(ranking.recommended ?? (curve ? "curve" : redeem ? "redeem" : null));
      setNow(checkedAt);
    } catch (err) {
      if (gen === generation.current) setError(baseErrorMessage(err));
    } finally {
      if (gen === generation.current) setQuoting(false);
    }
  };

  const activeCurve =
    smart && selectedVenue === "curve" && smart.curve && smart.curve.validUntil !== undefined && now < smart.curve.validUntil
      ? smart.curve
      : null;
  const activeRedeem =
    smart && selectedVenue === "redeem" && smart.redeem && smart.redeem.validUntil !== undefined && now < smart.redeem.validUntil
      ? smart.redeem
      : null;
  const queueFrozen = activeRedeem ? activeRedeem.settlement.state !== "open" : false;
  const onBase = chainId === BASE_CHAIN_ID;

  const executeSelected = async () => {
    if (!ready || !owner || !smart || flow.busy || !onBase) return;
    setError(null);
    try {
      const p = await getProvider();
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
        };
        const currentAllowance = await readBaseAllowance(p, ready.bindings.oft, owner, ready.curve.pool);
        if (currentAllowance < q.amountIn) {
          const approveHash = await flow.run({
            label: "Approve sUSDfr for Curve",
            call: buildErc20ApproveCall(ready.bindings.oft, ready.curve.pool, q.amountIn),
            account: owner,
            provider: p,
          });
          if (!approveHash) return;
        }
        await flow.run({
          label: "Curve instant sell",
          call: {to: q.pool, data: q.calldata, value: 0n},
          account: owner,
          provider: p,
          assertBeforeWallet: () => {
            assertCurveSwapQuote(q, expectedCurve, {
              account: owner,
              direction: "sell",
              amountIn: smart.input.amount,
              slippageBps: smart.slippageBps,
            });
            assertCurveQuoteLive(q.validUntil, Date.now());
          },
          onSuccess: () => {
            setSmart(null);
            setSelectedVenue(null);
            setAmount("");
          },
        });
      } else if (activeRedeem) {
        if (!termsAccepted || (queueFrozen && !freezeAccepted)) return;
        const q = activeRedeem;
        const data = encodeFunctionData({
          abi: STARGATE_ABI,
          functionName: "send",
          args: [q.send, {nativeFee: q.nativeFeeWei, lzTokenFee: 0n}, owner],
        });
        await flow.run({
          label: "Base 1:1 queue redeem",
          call: {to: ready.bindings.oft, data, value: q.nativeFeeWei},
          account: owner,
          provider: p,
          requireEoa: true,
          assertBeforeWallet: () => {
            assertBaseRedeemQuote(q, ready.composer, smart.input);
            assertBaseQuoteLive(q.validUntil, Date.now());
          },
          onSuccess: () => {
            setSmart(null);
            setSelectedVenue(null);
            setAmount("");
          },
        });
      }
    } catch (err) {
      setError(baseErrorMessage(err));
    }
  };

  return (
    <div className="mt-4 space-y-3 text-[13px] text-ink-muted" data-testid="base-redeem-panel">
      <p>
        Exit Base sUSDfr to canonical Base USDC. Smart routing compares instant local Base Curve pool swaps (no KYC) against Ethereum&apos;s 1:1 FIFO redemption queue returning USDC via Circle CCTP V2 (zero ETH compose credit, Ethereum KYC required).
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
              disabled={!active || quoting || flow.busy || balance === null || balance < BASE_BRIDGE.baseShareDust}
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
            disabled={quoting || flow.busy}
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.00"
            className="op-field min-w-0 w-full px-4 py-3 font-mono text-[16px]"
          />
          <p role="status" aria-label="sUSDfr balance on Base" className="text-[11.5px] text-ink-faint">
            Balance: {balance !== null ? `${formatUnits(balance, 18)} sUSDfr` : !owner ? "Connect a wallet" : !onBase ? "Switch wallet to Base" : "—"}
          </p>

          <div className="grid min-w-0 grid-cols-2 gap-3">
            <label className="min-w-0 text-[12px] font-semibold text-ink" htmlFor={`${id}-slippage`}>
              Curve slippage
              <select
                id={`${id}-slippage`}
                value={slippage}
                disabled={quoting || flow.busy}
                onChange={(e) => edit(() => setSlippage(e.target.value))}
                className="op-field mt-1 w-full px-3 py-2"
              >
                <option value="10">0.1%</option>
                <option value="50">0.5%</option>
                <option value="100">1%</option>
                <option value="300">3%</option>
              </select>
            </label>
            <label className="min-w-0 text-[12px] font-semibold text-ink" htmlFor={`${id}-cctp`}>
              Queue return speed
              <select
                id={`${id}-cctp`}
                value={cctpMode}
                disabled={quoting || flow.busy}
                onChange={(e) => edit(() => setCctpMode(e.target.value as "standard" | "fast"))}
                className="op-field mt-1 w-full px-3 py-2"
              >
                <option value="standard">Standard (0% CCTP fee)</option>
                <option value="fast">Fast (0.1% cap)</option>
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
                    disabled={quoting || flow.busy}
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
                disabled={quoting || flow.busy}
                inputMode="decimal"
                autoComplete="off"
                className="op-field w-full px-3 py-2 font-mono text-[13px]"
              />
              {floor === null ? <p className="text-[11.5px] text-danger">Choose a minimum between 0.95 and 0.999.</p> : null}
            </div>
          </details>

          {smart ? (
            <>
              <SmartRouteComparison
                ranking={smart.ranking}
                selectedVenue={selectedVenue}
                onSelectVenue={setSelectedVenue}
                disabled={flow.busy}
                label="Base exit routes"
              />
              {activeCurve ? (
                <dl className="space-y-1.5 border-y border-line py-2.5 text-[12px]">
                  <Row label="Selected venue" value="Base Curve Pool (instant, no KYC)" />
                  <Row label="Expected USDC" value={`${formatUnits(activeCurve.expectedOut, BASE_BRIDGE.usdcDecimals)} USDC`} />
                  <Row label="Minimum USDC" value={`${formatUnits(activeCurve.minOut, BASE_BRIDGE.usdcDecimals)} USDC`} />
                  <Row label="Oracle NAV rate" value={`$${Number(formatUnits(activeCurve.oracleRate18, 18)).toFixed(6)}`} />
                  <Row label="Quote expires" value={`${Math.max(0, Math.ceil((activeCurve.validUntil! - now) / 1000))}s remaining`} />
                </dl>
              ) : activeRedeem ? (
                <>
                  <dl className="space-y-1.5 border-y border-line py-2.5 text-[12px]">
                    <Row label="Selected venue" value="Ethereum 1:1 Queue + CCTP V2" />
                    <Row label="Est. 1:1 USDC on Base" value={`${formatUnits(activeRedeem.parReceiptUsdc, BASE_BRIDGE.usdcDecimals)} USDC`} />
                    <Row label="Your minimum floor" value={`${formatUnits(activeRedeem.minimumReceiptUsdc, BASE_BRIDGE.usdcDecimals)} USDC`} />
                    <Row label="Base LayerZero fee" value={`${formatEther(activeRedeem.nativeFeeWei)} ETH`} />
                    <Row label="Quote expires" value={`${Math.max(0, Math.ceil((activeRedeem.validUntil! - now) / 1000))}s remaining`} />
                  </dl>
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
              disabled={flow.busy}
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
              disabled={!active || !redeemInput || quoting || flow.busy}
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
                flow.busy ||
                (!activeCurve && (!activeRedeem || !termsAccepted || (queueFrozen && !freezeAccepted)))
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
