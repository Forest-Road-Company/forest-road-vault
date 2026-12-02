"use client";

import {useEffect, useId, useRef, useState} from "react";
import {formatEther, formatUnits, parseUnits} from "viem";
import {useAccount} from "wagmi";
import {
  BASE_BRIDGE,
  baseApiErrorMessage,
  baseBuyBuildEnabled,
  basePrimaryMintBuildEnabled,
  parseBaseBindings,
  type BaseBridgeBindings,
} from "@/lib/baseBridge";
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
  baseErrorMessage,
  buildErc20ApproveCall,
  readBaseAllowance,
  readBaseTokenBalance,
  switchToBase,
  type BaseProvider,
} from "@/lib/baseWallet";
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

type BuyApiBody =
  | {status: "unavailable"; message: string}
  | {status: "ready"; bindings: BaseBridgeBindings; primaryMintEnabled: boolean};

type BuyApiResult = BuyApiBody & {key: string};

type BaseSmartBuyState = {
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
  return {status: "ready", bindings, primaryMintEnabled: body.primaryMintEnabled};
}

/**
 * Base secondary buy (auto-routed between Native Base Curve StableSwap-NG pool & Circle CCTP V2 BuyComposer)
 * and institutional 1:1 primary mint (BaseCctpDepositComposer). Strictly gated behind default-OFF switches.
 */
export function BaseBuyPanel({active, mode = "buy"}: {active: boolean; mode?: "buy" | "mint"}) {
  const allowed = mode === "mint" ? basePrimaryMintBuildEnabled() : baseBuyBuildEnabled();
  const requestKey = allowed && active ? `${mode}:active` : null;
  const id = useId();
  const {address: owner, chainId, connector} = useAccount();
  const flow = useBaseWriteFlow();
  const [result, setResult] = useState<BuyApiResult | null>(null);
  const [amount, setAmount] = useState("");
  const [slippage, setSlippage] = useState("50");
  const [finality, setFinality] = useState<BaseCctpFinality>("standard");
  const [balanceState, setBalanceState] = useState<{key: string; value: bigint} | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [smart, setSmart] = useState<BaseSmartBuyState | null>(null);
  const [selectedVenue, setSelectedVenue] = useState<SmartRouteVenue | null>(null);
  const [now, setNow] = useState(Date.now);
  const generation = useRef(0);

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
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active, smart]);

  const balanceKey = active && owner && chainId === BASE_CHAIN_ID ? `${owner.toLowerCase()}:${flow.status.phase}` : null;
  useEffect(() => {
    if (!balanceKey || !owner || !connector?.getProvider) return;
    let cancelled = false;
    void (async () => {
      try {
        const p = (await connector.getProvider()) as BaseProvider | undefined;
        if (!p || typeof p.request !== "function" || cancelled) return;
        const bal = await readBaseTokenBalance(p, BASE_BRIDGE.baseUsdc, owner);
        if (!cancelled) setBalanceState({key: balanceKey, value: bal});
      } catch {
        if (!cancelled) setBalanceState(null);
      }
    })();
    return () => { cancelled = true; };
  }, [balanceKey, owner, connector]);

  const balance = balanceKey && balanceState?.key === balanceKey ? balanceState.value : null;

  if (!allowed) return null;

  const isLoading = requestKey !== null && result?.key !== requestKey;
  const current = requestKey !== null && result?.key === requestKey ? result : null;
  const bindings = current?.status === "ready" ? current.bindings : null;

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
        body: JSON.stringify({
          account: owner,
          amountUsdc: reqAmount.toString(),
          slippageBps: reqSlippage.toString(),
          finality: reqFinality,
          includeMint: mode === "mint",
        }),
      });
      const json: unknown = await res.json().catch(() => null);
      if (gen !== generation.current) return;
      if (!res.ok || !json || typeof json !== "object" || (json as {ok?: unknown}).ok !== true) {
        setError(baseApiErrorMessage(json, "Could not compare Base purchase routes right now."));
        return;
      }
      const body = json as {ranking?: unknown; quotes?: Record<string, unknown>};
      const ranking = parseSmartRouteRanking(body.ranking);
      const quotesRaw = body.quotes && typeof body.quotes === "object" ? body.quotes : {};

      const expectedCurve = {
        chainId: BASE_BRIDGE.baseChain,
        pool: bindings.curvePool,
        adapter: bindings.curveAdapter,
        stableToken: BASE_BRIDGE.baseUsdc,
        susdfrToken: bindings.oft,
        stableIndex: bindings.usdcIndex,
        susdfrIndex: bindings.susdfrIndex,
      };
      const checkedAt = Date.now();
      const curve = quotesRaw.curve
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
      const mint = quotesRaw.mint
        ? parseBaseCctpBuyQuote(quotesRaw.mint, bindings, mintInput, requestedAt, checkedAt)
        : null;

      setSmart({amountUsdc: reqAmount, slippageBps: reqSlippage, finality: reqFinality, ranking, curve, stake, mint});
      const defaultPick =
        mode === "mint" && mint
          ? "mint"
          : ranking.recommended ?? (curve ? "curve" : stake ? "stake" : mint ? "mint" : null);
      setSelectedVenue(defaultPick);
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
  const activeCctp =
    smart &&
    (selectedVenue === "stake" || selectedVenue === "mint") &&
    smart[selectedVenue] &&
    smart[selectedVenue]!.validUntil !== undefined &&
    now < smart[selectedVenue]!.validUntil
      ? smart[selectedVenue]!
      : null;
  const liveValidUntil = activeCurve?.validUntil ?? activeCctp?.validUntil ?? null;
  const onBase = chainId === BASE_CHAIN_ID;

  const executeSelected = async () => {
    if (!bindings || !owner || !smart || flow.busy || !onBase) return;
    setError(null);
    try {
      const p = await getProvider();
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
        };
        const currentAllowance = await readBaseAllowance(p, BASE_BRIDGE.baseUsdc, owner, bindings.curvePool);
        if (currentAllowance < q.amountIn) {
          const approveHash = await flow.run({
            label: "Approve USDC for Curve",
            call: buildErc20ApproveCall(BASE_BRIDGE.baseUsdc, bindings.curvePool, q.amountIn),
            account: owner,
            provider: p,
          });
          if (!approveHash) return;
        }
        await flow.run({
          label: "Curve instant swap",
          call: {to: q.pool, data: q.calldata, value: 0n},
          account: owner,
          provider: p,
          assertBeforeWallet: () => {
            assertCurveSwapQuote(q, expectedCurve, {
              account: owner,
              direction: "buy",
              amountIn: smart.amountUsdc,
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
      } else if (activeCctp) {
        const q = activeCctp;
        const input: BaseCctpBuyInput = {
          account: owner,
          route: q.route,
          amountUsdc: smart.amountUsdc,
          slippageBps: smart.slippageBps,
          finality: smart.finality,
        };
        const currentAllowance = await readBaseAllowance(p, BASE_BRIDGE.baseUsdc, owner, BASE_BRIDGE.tokenMessengerV2);
        if (currentAllowance < q.amountUsdc) {
          const approveHash = await flow.run({
            label: "Approve USDC for CCTP V2",
            call: buildErc20ApproveCall(BASE_BRIDGE.baseUsdc, BASE_BRIDGE.tokenMessengerV2, q.amountUsdc),
            account: owner,
            provider: p,
          });
          if (!approveHash) return;
        }
        await flow.run({
          label: q.route === "mint" ? "CCTP 1:1 primary mint burn" : "CCTP cross-chain buy burn",
          call: {to: q.burnTo, data: q.burnCalldata, value: 0n},
          account: owner,
          provider: p,
          assertBeforeWallet: () => {
            assertBaseCctpBuyQuote(q, bindings, input);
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
    <div className="mt-4 space-y-3 text-[13px] text-ink-muted" data-testid={`base-${mode}-panel`}>
      <p>
        {mode === "mint"
          ? "Deposit native Base USDC for 1:1 primary subscription via Circle CCTP V2 (destinationCaller pinned to BaseCctpDepositComposer), or compare against the instant Base Curve StableSwap-NG pool."
          : "Pay native Base USDC to acquire sUSDfr on Base. Smart routing compares the instant Base Curve StableSwap-NG pool against Circle CCTP V2 Ethereum market routing for your exact trade size."}
      </p>
      {mode === "buy" ? (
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
            <label className="min-w-0 text-[12px] font-semibold text-ink" htmlFor={`${id}-finality`}>
              Cross-chain CCTP speed
              <select
                id={`${id}-finality`}
                value={finality}
                disabled={quoting || flow.busy}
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
              disabled={!active || quoting || flow.busy || balance === null || balance === 0n}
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
            disabled={quoting || flow.busy}
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.00"
            className="op-field min-w-0 w-full px-4 py-3 font-mono text-[16px]"
          />
          <p role="status" aria-label="USDC balance on Base" className="text-[11.5px] text-ink-faint">
            Balance: {balance !== null ? `${formatUnits(balance, BASE_BRIDGE.usdcDecimals)} USDC` : !owner ? "Connect a wallet" : !onBase ? "Switch wallet to Base" : "—"}
          </p>

          {smart ? (
            <>
              <SmartRouteComparison
                ranking={smart.ranking}
                selectedVenue={selectedVenue}
                onSelectVenue={setSelectedVenue}
                disabled={flow.busy}
                label="Base purchase routes"
              />
              {activeCurve ? (
                <dl className="space-y-1.5 border-y border-line py-2.5 text-[12px]">
                  <Row label="Selected venue" value="Base Curve Pool (instant)" />
                  <Row label="Expected sUSDfr" value={`${formatUnits(activeCurve.expectedOut, 18)} sUSDfr`} />
                  <Row label="Minimum sUSDfr" value={`${formatUnits(activeCurve.minOut, 18)} sUSDfr`} />
                  <Row label="Oracle NAV rate" value={`$${Number(formatUnits(activeCurve.oracleRate18, 18)).toFixed(6)}`} />
                  <Row label="Quote expires" value={`${Math.max(0, Math.ceil((liveValidUntil! - now) / 1000))}s remaining`} />
                </dl>
              ) : activeCctp ? (
                <dl className="space-y-1.5 border-y border-line py-2.5 text-[12px]">
                  <Row label="Selected venue" value={activeCctp.route === "mint" ? "CCTP V2 → 1:1 Primary Mint" : "CCTP V2 → ETH Market + Stake"} />
                  <Row label="Expected sUSDfr" value={`${formatUnits(activeCctp.expectedBaseShares18, 18)} sUSDfr`} />
                  <Row label="Minimum sUSDfr" value={`${formatUnits(activeCctp.minimumBaseShares18, 18)} sUSDfr`} />
                  <Row label="Max CCTP transfer fee" value={`${formatUnits(activeCctp.maxFeeUsdc, BASE_BRIDGE.usdcDecimals)} USDC`} />
                  <Row label="Est. ETH return message fee" value={`${formatEther(activeCctp.returnNativeFeeWei)} ETH`} />
                  <Row label="Quote expires" value={`${Math.max(0, Math.ceil((liveValidUntil! - now) / 1000))}s remaining`} />
                </dl>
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
              disabled={!active || !owner || amountUsdc === null || quoting || flow.busy}
              className="op-action px-3 py-2.5 text-[12px]"
            >
              {quoting ? "Comparing..." : smart ? "Refresh routes" : "Compare best route"}
            </button>
            <button
              type="button"
              onClick={() => void executeSelected()}
              disabled={!active || !owner || !onBase || flow.busy || (!activeCurve && !activeCctp)}
              className="op-action px-3 py-2.5 text-[12px]"
            >
              {activeCurve ? "Swap on Base Curve" : activeCctp?.route === "mint" ? "Mint via CCTP" : "Buy via Base CCTP"}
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
              <dt className="shrink-0">{mode === "mint" ? "Deposit composer" : "Curve pool"}</dt>
              <dd className="min-w-0 break-all text-right text-ink-muted">{mode === "mint" ? bindings.depositComposer : bindings.curvePool}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
              <dt className="shrink-0">sUSDfr OFT</dt><dd className="min-w-0 break-all text-right text-ink-muted">{bindings.oft}</dd>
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
