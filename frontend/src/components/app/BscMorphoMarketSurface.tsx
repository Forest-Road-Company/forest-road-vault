"use client";

/**
 * The BNB Chain Morpho market (USDT loan, bridged sUSDfr collateral, 86% LLTV). It reuses the Ethereum market's
 * arithmetic, limits and copy (`morphoMarket*`, `validateAmount`, the 80% page buffer and the five-minute quote),
 * and adds what BNB Chain needs: the price feed's states shown plainly and enforced as Morpho enforces them, and
 * writes through the connected wallet's own BNB Chain provider.
 */
import Link from "next/link";
import {useEffect, useRef, useState} from "react";
import {useQuery, useQueryClient} from "@tanstack/react-query";
import {useAccount} from "wagmi";
import {decodeFunctionResult, encodeFunctionData, formatUnits, type Address, type Hex} from "viem";
import {fmtAmount} from "@/lib/format";
import {BSC_MARKET_POLL, BSC_MARKET_POLL_IDLE} from "@/lib/polling";
import {bridgeRequest, bscReadClient, switchToBsc} from "@/lib/bscBuyClient";
import {MARKET_TOKEN_ABI, marketAction, parseMarketAmount, type MarketAction} from "@/lib/morphoMarket";
import {postActionValues, repaymentQuote, safeBorrowMaximum, safeCollateralMaximum} from "@/lib/morphoMarketActions";
import {assertMarketQuoteCurrent, isMarketQuoteCurrent} from "@/lib/morphoMarketProjection";
import {BSC_MORPHO, BSC_PAGE_BUFFER_LTV_BPS, CLOSED_BSC_MARKET_LAUNCH, bscMarketErrorMessage, bscMarketTarget, couponStepDisclosure, healthFactor, lenderLossDisclosure, liquidationPrice,
  oracleStateMessage, pageBlockMessage, pageBlocksAction, parseBscMorphoConfig, type BscMarketLaunch, type BscMorphoConfig} from "@/lib/bscMorphoMarket";
import {bscBuyBuildEnabled} from "@/lib/bscBridge";
import {useReportBusy} from "./useReportBusy";
import {BscMarketNotCreated, readBscMorphoMarket, type BscMorphoSnapshot} from "@/lib/bscMorphoMarketReader";
import type {BscProvider} from "@/lib/bscWrite";
import {ActionButton, AmountInput} from "./WriteBits";
import {BscStatusLine, useBscWriteFlow} from "./useBscWriteFlow";
import {useNowSeconds} from "./useNowSeconds";
import {validateAmount} from "@/lib/morphoMarketValidation";

const UNITS = {loan: BSC_MORPHO.loanSymbol, collateral: BSC_MORPHO.collateralSymbol};
const titles: Record<MarketAction, string> = {supply: "Lend USDT", withdraw: "Withdraw USDT", supplyCollateral: "Add sUSDfr collateral",
  borrow: "Borrow USDT", repay: "Repay USDT", withdrawCollateral: "Withdraw collateral"};
const isCollateralAction = (a: MarketAction) => a === "supplyCollateral" || a === "withdrawCollateral";
const addsExposure = (a: MarketAction) => a === "supply" || a === "borrow" || a === "supplyCollateral";
/** Corrovera BP-RF-08 condition (a), owner decision W-D8 (a): borrowing and adding collateral need a second, specific
 *  acknowledgement of the coupon-step figures; the generic risk tick names none of them. */
export const needsCouponAcknowledgement = (a: MarketAction) => a === "borrow" || a === "supplyCollateral";
const BUFFER = `${Number(BSC_PAGE_BUFFER_LTV_BPS) / 100}%`;
export const bscActionOpen = (a: MarketAction, launch: BscMarketLaunch) => a === "supply" ? launch.lending
  : a === "borrow" || a === "supplyCollateral" ? launch.borrowing : true;

type Loaded = {config: BscMorphoConfig; launch: BscMarketLaunch};
export async function loadBscMarket(): Promise<Loaded> {
  const value = await bridgeRequest("/api/bsc/morpho") as {market?: unknown; launch?: unknown};
  const launch = value.launch as Record<string, unknown> | undefined;
  if (!launch || typeof launch.lending !== "boolean" || typeof launch.borrowing !== "boolean") throw new Error("Market availability could not be checked.");
  return {config: parseBscMorphoConfig(value.market), launch: {lending: launch.lending, borrowing: launch.borrowing}};
}

/** Every reason the selected action cannot be submitted now, in the order the page explains them. */
export function bscMarketDisabledReason(o: {action: MarketAction; snapshot?: BscMorphoSnapshot; launch: BscMarketLaunch; wallet?: Address; onBsc: boolean;
  amount: bigint | null; all: boolean; riskAccepted: boolean; couponAccepted: boolean}): string | null {
  const a = o.snapshot?.account;
  if (!o.wallet) return "Connect your wallet to manage a position.";
  if (!o.onBsc) return "Switch your wallet to BNB Chain.";
  if (!o.snapshot) return "Waiting for current, verified market data.";
  if (!bscActionOpen(o.action, o.launch)) return "New positions are awaiting launch checks. Existing positions can still be repaid or withdrawn.";
  if (pageBlocksAction(o.action, o.snapshot.oracle, a?.position.borrowShares ?? 0n)) return pageBlockMessage(o.action, o.snapshot.oracle);
  const limit = a ? validateAmount(o.action, o.amount, o.all, o.snapshot, UNITS, BSC_PAGE_BUFFER_LTV_BPS) : "Connect your wallet and refresh its balances.";
  if (limit) return limit;
  const requiresRisk = addsExposure(o.action) || (o.action === "withdrawCollateral" && !!a?.position.borrowShares);
  if (requiresRisk && !o.riskAccepted) return "Review and acknowledge the market risks before continuing.";
  if (needsCouponAcknowledgement(o.action) && !o.couponAccepted) return "Acknowledge what a missed coupon can do to this position before continuing.";
  return null;
}

/** `onBusyChange` (Corrovera BP-W3-02): reports a pending transaction to the network tabs above. */
export function BscMorphoMarketSurface({
  onBusyChange,
  active = true,
}: {
  onBusyChange?: (busy: boolean) => void;
  active?: boolean;
} = {}) {
  const {address: wallet, chainId, connector} = useAccount();
  const cache = useQueryClient();
  const [action, setAction] = useState<MarketAction>("supply");
  const [amount, setAmount] = useState("");
  const [all, setAll] = useState(false);
  const [riskAccepted, setRiskAccepted] = useState(false);
  const [couponAccepted, setCouponAccepted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = useRef(false);
  const submitGenRef = useRef(0);
  const walletRef = useRef(wallet);
  const chainIdRef = useRef(chainId);
  const [preparing, setPreparing] = useState(false);
  // CRV-FC3-04: pass chainId into useBscWriteFlow and walletScope so same-owner chain switches
  // clear busy cleanly and abort in-flight receipt polling (matching BaseMorphoMarketSurface).
  const flow = useBscWriteFlow(wallet, chainId);
  const walletScope = `${wallet?.toLowerCase() ?? ""}:${chainId ?? ""}`;
  const [prevWalletScope, setPrevWalletScope] = useState(walletScope);
  if (prevWalletScope !== walletScope) {
    setPrevWalletScope(walletScope);
    setAmount("");
    setAll(false);
    setRiskAccepted(false);
    setCouponAccepted(false);
    setError(null);
    setPreparing(false);
  }
  useEffect(() => {
    walletRef.current = wallet;
    chainIdRef.current = chainId;
    submitGenRef.current += 1;
    locked.current = false;
  }, [wallet, chainId]);
  useEffect(() => () => { submitGenRef.current += 1; }, []);
  const now = useNowSeconds(1_000, active);
  const pollInterval = wallet
    ? BSC_MARKET_POLL.refetchInterval
    : BSC_MARKET_POLL_IDLE.refetchInterval;
  const maxSnapshotAgeMs = wallet ? 45_000 : 90_000;
  const configQuery = useQuery({
    queryKey: ["bsc-morpho-config"],
    queryFn: loadBscMarket,
    enabled: active,
    staleTime: 0,
    retry: 1,
    ...BSC_MARKET_POLL,
    refetchInterval: active ? pollInterval : false,
  });
  const loaded = configQuery.data;
  const launch = !configQuery.isError ? loaded?.launch ?? CLOSED_BSC_MARKET_LAUNCH : CLOSED_BSC_MARKET_LAUNCH;
  const marketQuery = useQuery({
    queryKey: ["bsc-morpho-market", loaded?.config.marketId ?? null, wallet ?? null],
    queryFn: () => readBscMorphoMarket(bscReadClient(), loaded!.config, wallet, {verifyClosingHead: false}),
    enabled: active && !!loaded,
    ...BSC_MARKET_POLL,
    refetchInterval: active ? pollInterval : false,
    staleTime: wallet ? 20_000 : 45_000,
    retry: 1,
  });
  const displayNow = now === null ? null : now * 1_000 + 999;
  const fresh = !!marketQuery.data && !marketQuery.isError && displayNow !== null && isMarketQuoteCurrent(marketQuery.data, displayNow) && displayNow - marketQuery.data.readAt < maxSnapshotAgeMs;
  const snapshot = fresh ? marketQuery.data : undefined;
  const account = snapshot?.account;
  const onBsc = chainId === BSC_MORPHO.chainId;
  const decimals = isCollateralAction(action) ? BSC_MORPHO.collateralDecimals : BSC_MORPHO.loanDecimals;
  const symbol = isCollateralAction(action) ? UNITS.collateral : UNITS.loan;
  const parsed = parseMarketAmount(amount, decimals);
  const repayAll = action === "repay" && all, withdrawAll = action === "withdraw" && all;
  const repayment = snapshot ? repaymentQuote(snapshot) : null;
  const required = repayAll ? repayment?.required ?? null : parsed;
  const approvalAction = action === "supply" || action === "supplyCollateral" || action === "repay";
  const allowance = isCollateralAction(action) ? account?.collateralAllowance : account?.usdcAllowance;
  const needsApproval = approvalAction && required !== null && allowance !== undefined && allowance < required;
  const requiresRisk = addsExposure(action) || (action === "withdrawCollateral" && !!account?.position.borrowShares);
  const disabledReason = !loaded ? null : bscMarketDisabledReason({action, snapshot, launch, wallet, onBsc, amount: parsed, all, riskAccepted, couponAccepted});
  const busy = flow.busy || preparing;
  useReportBusy(busy, onBusyChange);
  const maximum = account && snapshot ? action === "supply" ? account.usdc
    : action === "repay" ? min(account.usdc, max(0n, account.values.borrowed - 1n))
    : action === "supplyCollateral" ? account.collateral : action === "withdrawCollateral" ? safeCollateralMaximum(snapshot, BSC_PAGE_BUFFER_LTV_BPS)
    : action === "withdraw" ? min(account.values.supplied, snapshot.liquidity) : safeBorrowMaximum(snapshot, BSC_PAGE_BUFFER_LTV_BPS) : 0n;
  const preview = snapshot && snapshot.oracle.status === "live" && (all || parsed !== null) ? postActionValues(action, all ? 0n : parsed!, all, snapshot) : null;
  const switchAction = (next: MarketAction) => {if (busy) return; setAction(next); setAmount(""); setAll(false); setRiskAccepted(false); setCouponAccepted(false); flow.reset(); setError(null);};
  const provider = async (): Promise<BscProvider> => {
    const p = await connector?.getProvider() as BscProvider | undefined;
    if (!p || typeof p.request !== "function") throw new Error("Connect a supported wallet first.");
    return p;
  };

  async function submit() {
    if (disabledReason || busy || locked.current || !wallet || !loaded) return;
    const submitGen = ++submitGenRef.current;
    const submitWallet = wallet;
    const submitChainId = chainId;
    const isCurrentSubmit = () =>
      submitGenRef.current === submitGen &&
      walletRef.current?.toLowerCase() === submitWallet.toLowerCase() &&
      chainIdRef.current === submitChainId;
    locked.current = true; setPreparing(true); setError(null);
    try {
      const fresh = await loadBscMarket();
      if (!isCurrentSubmit()) return;
      if (fresh.config.marketId !== loaded.config.marketId) throw new Error("The configured market changed. Refresh before continuing.");
      const read = bscReadClient();
      const current = await readBscMorphoMarket(read, fresh.config, submitWallet);
      if (!isCurrentSubmit()) return;
      const reason = bscMarketDisabledReason({action, snapshot: current, launch: fresh.launch, wallet: submitWallet, onBsc: true, amount: parsed, all, riskAccepted, couponAccepted});
      if (reason) throw new Error(reason);
      assertMarketQuoteCurrent(current);
      const a = current.account!;
      const q = repaymentQuote(current);
      const currentRequired = repayAll ? q.required : parsed!;
      const currentApproval = repayAll ? q.approval : parsed!;
      const currentAllowance = isCollateralAction(action) ? a.collateralAllowance : a.usdcAllowance;
      const approve = approvalAction && currentAllowance < currentRequired;
      // Corrovera BP-W2-10 (3): the button was labelled from an earlier read; never send another action than it said.
      if (approve !== needsApproval) {
        void cache.invalidateQueries({queryKey: ["bsc-morpho-market"]});
        throw new Error("The approval state changed; check the button and try again.");
      }
      const token = isCollateralAction(action) ? BSC_MORPHO.collateralToken : BSC_MORPHO.loanToken;
      const target = marketAction(action, repayAll || withdrawAll ? 0n : parsed!, submitWallet,
        repayAll ? a.position.borrowShares : withdrawAll ? a.position.supplyShares : 0n, bscMarketTarget(fresh.config));
      const call = approve
        ? {to: token, value: 0n, data: encodeFunctionData({abi: MARKET_TOKEN_ABI, functionName: "approve", args: [BSC_MORPHO.address, currentApproval]})}
        : {to: target.address, value: 0n, data: encodeFunctionData(target as Parameters<typeof encodeFunctionData>[0])};
      const p = await provider();
      if (!isCurrentSubmit()) return;
      await flow.run({call, account: submitWallet, provider: p, read, describeError: bscMarketErrorMessage,
        checkResult: approve ? (data: Hex) => {
          if (decodeFunctionResult({abi: MARKET_TOKEN_ABI, functionName: "approve", data}) !== true) throw new Error("The approval simulation did not confirm success.");
        } : undefined,
        assertBeforeWallet: () => assertMarketQuoteCurrent(current),
        onSuccess: () => {void cache.invalidateQueries({queryKey: ["bsc-morpho-market"]}); if (!approve && isCurrentSubmit()) {setAmount(""); setAll(false);}}});
    } catch (e) {
      if (isCurrentSubmit()) setError(bscMarketErrorMessage(e));
    } finally {
      if (isCurrentSubmit()) {locked.current = false; setPreparing(false);}
    }
  }

  if (configQuery.isError) return <section aria-label="BNB Chain market" className="border-y border-line-strong py-6">
    <h2 className="font-display text-2xl font-semibold">USDT / sUSDfr on BNB Chain</h2>
    <p role="status" className="mt-3 text-sm text-ink-muted">The BNB Chain market is not open on this site yet. No balances have been assumed.</p>
  </section>;
  const notCreated = marketQuery.error instanceof BscMarketNotCreated;
  const o = snapshot?.oracle;
  return <div className="market-console space-y-8" aria-label="BNB Chain market">
    <section aria-label="BNB Chain market overview" className="market-console__overview border-y border-line-strong py-6">
      <div className="flex flex-wrap items-start justify-between gap-5">
        <div><h2 className="font-display text-2xl font-semibold">USDT / sUSDfr</h2>
          <p className="mt-2 text-sm text-ink-muted">BNB Chain · Morpho Blue · 86% liquidation LTV</p></div>
      </div>
      <dl className="mt-7 grid grid-cols-2 gap-6 md:grid-cols-4">
        <Metric label="Total lent" value={snapshot ? `${fmtAmount(snapshot.market.totalSupplyAssets, 18)} USDT` : "—"} />
        <Metric label="Available liquidity" value={snapshot ? `${fmtAmount(snapshot.liquidity, 18)} USDT` : "—"} />
        <Metric label="Lending APR · variable" value={snapshot ? apr(snapshot.supplyRate) : "—"} />
        <Metric label="Borrowing APR · variable" value={snapshot ? apr(snapshot.rate) : "—"} />
      </dl>
      <p className="mt-5 text-xs text-ink-faint">{fresh ? `Read at BNB Chain block ${snapshot!.block.toLocaleString("en-US")}. Displayed rates are averages since the market's last update and change with utilization.` : notCreated ? "This market has not been created on Morpho yet." : "Current market figures are unavailable. Refresh before making a decision."}</p>
    </section>
    {o ? o.status === "live"
      ? <p role="status" className="text-sm text-ink-muted">sUSDfr price on BNB Chain: {fmtAmount(o.value, 18, 6)} USDT, read on Ethereum at {iso(o.ethTimestamp)}. It refreshes from Ethereum at least every six hours and is refused after 36 hours.</p>
      : <div role="alert" className="border-l-2 border-warn pl-4 text-sm leading-relaxed">{oracleStateMessage(o)} While it lasts nobody can be liquidated and interest keeps accruing; at full utilisation a position at 80% LTV passes the 86% limit after between about 3 and 24 days, depending on the rate. You can still repay, add collateral and withdraw lent USDT, subject to liquidity. New lending and borrowing are closed on this page.</div> : null}
    {wallet && !onBsc ? <div role="status" className="border-l-2 border-accent pl-4 text-sm text-ink-muted">Switch your wallet to BNB Chain to manage this position.
      <button type="button" disabled={busy} className="u-link ml-2 text-accent disabled:opacity-40" onClick={() => {setError(null); void provider().then(switchToBsc).catch(e => setError(bscMarketErrorMessage(e)));}}>Switch to BNB Chain</button></div> : null}
    {marketQuery.isError && !notCreated ? <div role="alert" className="text-sm text-danger">Market data could not be verified. No balances have been assumed. <button type="button" className="u-link" onClick={() => void marketQuery.refetch()}>Retry</button></div> : null}
    <div className="grid gap-8 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
      <section className="market-console__action panel min-w-0 p-6 sm:p-8" aria-label="Manage BNB Chain market position">
        <div className="flex flex-wrap gap-2 border-b border-line pb-5" aria-label="Market actions">
          {(Object.keys(titles) as MarketAction[]).map(key => <button type="button" key={key} disabled={busy} aria-pressed={key === action} onClick={() => switchAction(key)}
            className={`rounded-pill border px-3 py-2 text-xs transition-colors ${key === action ? "border-navy bg-navy text-on-navy" : "border-line text-ink-muted hover:border-accent"}`}>{titles[key]}</button>)}
        </div>
        <h3 className="mt-6 font-display text-xl font-semibold">{titles[action]}</h3>
        <p className="mt-3 text-sm leading-relaxed text-ink-muted">{description(action)}</p>
        <AmountInput value={amount} onChange={v => {setAmount(v); setAll(false);}} symbol={symbol} maxDecimals={decimals} disabled={busy || repayAll || withdrawAll}
          onMax={account ? () => {
            const close = action === "repay" ? account.position.borrowShares > 0n && account.usdc >= repayment!.required
              : action === "withdraw" && account.position.supplyShares > 0n && account.values.supplied <= snapshot!.liquidity;
            setAll(close); setAmount(close ? "" : formatUnits(maximum, decimals));
          } : undefined} />
        {account ? <p className="mt-3 text-xs text-ink-muted">Wallet: {fmtAmount(account.usdc, 18, 6)} USDT · {fmtAmount(account.collateral, 18, 6)} sUSDfr · {fmtAmount(account.native, 18, 6)} BNB for gas</p> : null}
        {action === "borrow" || action === "withdrawCollateral" ? <p className="mt-2 text-xs text-ink-muted">Typed amounts and Max retain a {BUFFER} LTV buffer and interest headroom until quote expiry. This is a page-level limit, not protection from liquidation. The on-chain threshold is 86%; the sUSDfr price and interest can change.</p> : null}
        {needsCouponAcknowledgement(action) ? <p role="note" aria-label="Coupon-step disclosure" className="mt-3 border-l-2 border-warn pl-3 text-xs leading-relaxed">{couponStepDisclosure()}</p> : null}
        {action === "supply" ? <p role="note" aria-label="Lender loss disclosure" className="mt-3 border-l-2 border-warn pl-3 text-xs leading-relaxed">{lenderLossDisclosure()}</p> : null}
        {action === "repay" || action === "withdraw" ? <label className="mt-4 flex items-center gap-2 text-sm">
          <input type="checkbox" checked={all} disabled={busy} onChange={e => setAll(e.target.checked)} />
          {action === "repay" ? "Repay all debt, including accrued interest" : "Withdraw all lending shares"}</label> : null}
        {account && snapshot && (action === "borrow" || action === "withdrawCollateral" || action === "repay") ? <div className="mt-4 space-y-2 text-sm">
          <p>Current LTV: {formatLtv(account.values, snapshot.oracle.status === "live")} · liquidation LTV: 86%</p>
          {preview ? <p>Estimated post-action LTV: {formatLtv(preview, true)}. Rechecked before signing; execution conditions can change.</p> : null}
        </div> : null}
        {requiresRisk ? <label className="mt-5 flex items-start gap-3 text-sm leading-relaxed text-ink-muted">
          <input type="checkbox" checked={riskAccepted} disabled={busy} onChange={e => setRiskAccepted(e.target.checked)} className="mt-1" />
          <span>I understand the <Link href="/risk" className="u-link text-accent">market risks</Link>, including credit losses, liquidation, price-feed freezes and limited withdrawal liquidity.</span></label> : null}
        {needsCouponAcknowledgement(action) ? <label className="mt-3 flex items-start gap-3 text-sm leading-relaxed text-ink-muted">
          <input type="checkbox" checked={couponAccepted} disabled={busy} onChange={e => setCouponAccepted(e.target.checked)} className="mt-1" />
          <span>I understand a missed coupon can liquidate this position at the figures above</span></label> : null}
        <ActionButton label={needsApproval ? `Approve ${symbol}` : titles[action]} busyLabel={flow.status.phase === "signing" ? "Confirm in wallet…" : flow.status.phase === "pending" ? "Pending…" : "Simulating…"}
          busy={busy} disabled={!!disabledReason || !loaded} onClick={() => void submit()} />
        {disabledReason ? <p role="status" className="mt-3 text-xs leading-relaxed text-ink-muted">{disabledReason}</p> : null}
        <BscStatusLine status={flow.status} onStopWaiting={flow.stopWaiting} />
        {error ? <p role="alert" className="mt-3 text-sm text-danger [overflow-wrap:anywhere]">{error}</p> : null}
      </section>
      <aside className="market-console__aside min-w-0 space-y-7">
        <section className="border-t border-line-strong pt-6"><h3 className="font-display text-lg font-semibold">Your position</h3>
          <dl className="mt-5 grid grid-cols-2 gap-6">
            <Metric label="USDT lent" value={account ? fmtAmount(account.values.supplied, 18, 6) : "—"} />
            <Metric label="USDT borrowed" value={account ? fmtAmount(account.values.borrowed, 18, 6) : "—"} />
            <Metric label="sUSDfr collateral" value={account ? fmtAmount(account.position.collateral, 18, 6) : "—"} />
            <Metric label="Collateral value · USDT" value={account && o?.status === "live" ? fmtAmount(account.values.collateralValue, 18, 6) : account ? "Price unavailable" : "—"} />
            <Metric label="Health factor" value={account && o?.status === "live" ? formatHealth(healthFactor(account.values.liquidationDebt, account.values.borrowed)) : "—"} />
            <Metric label="Liquidation price · USDT per sUSDfr" value={account ? formatPrice(liquidationPrice(account.position.collateral, account.values.borrowed)) : "—"} />
          </dl>
          {!wallet ? <p className="mt-5 text-sm text-ink-muted">Connect a wallet to see your lending balance, collateral and debt.</p> : null}
          <p className="mt-4 text-xs leading-relaxed text-ink-faint">A position can be liquidated when the sUSDfr price on BNB Chain falls to the liquidation price. While the price feed is frozen or stale, Morpho prices nothing, so it also cannot liquidate.</p>
        </section>
        <section className="border-t border-line pt-6"><h3 className="font-display text-lg font-semibold">How this market works</h3>
          <p className="mt-3 text-sm leading-relaxed text-ink-muted">Lenders earn variable interest from USDT borrowers. Borrowers post bridged sUSDfr and must keep their debt below 86% of its value. The sUSDfr price comes from the Ethereum vault&apos;s exit value, carried to BNB Chain by Forest Road&apos;s own price feed. USDT is valued at one dollar.</p>
          <p className="mt-3 text-sm leading-relaxed text-ink-muted">sUSDfr carries the underlying credit book&apos;s gains and losses. If the Ethereum price source stops, the BNB Chain Safe freezes the feed, or the price is more than 36 hours old, new borrowing and collateral withdrawals with debt stop until a fresh price arrives.</p>
          <p className="mt-3 text-sm leading-relaxed text-ink-muted">{couponStepDisclosure()}</p>
          {bscBuyBuildEnabled() ? <Link href="/app" className="u-link mt-4 inline-block text-sm text-accent">Buy sUSDfr on BNB Chain →</Link> : null}
        </section>
        <details className="border-t border-line pt-5"><summary className="cursor-pointer text-sm font-medium">Verify the market</summary>
          <div className="mt-4 space-y-3 break-all font-mono text-xs text-ink-muted">
            {loaded ? <><p>Market ID: {loaded.config.marketId}</p><p>Oracle: {loaded.config.oracle}</p><p>Price feed: {loaded.config.rateFeed}</p></> : null}
            <a href={`${BSC_MORPHO.explorer}/address/${BSC_MORPHO.address}`} target="_blank" rel="noreferrer" className="u-link text-accent">Morpho Blue on BscScan</a>
          </div>
        </details>
      </aside>
    </div>
  </div>;
}

function min(a: bigint, b: bigint) {return a < b ? a : b;}
function max(a: bigint, b: bigint) {return a > b ? a : b;}
/** Corrovera BP-W1-08: a chain time no Date can show renders as fixed text instead of throwing. */
export function iso(seconds: bigint) {
  if (seconds < 0n || seconds > 8_640_000_000_000n) return "a time this page cannot show";
  return new Date(Number(seconds) * 1000).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}
function apr(rate: bigint) {return `${fmtAmount(rate * 31_536_000n * 100n, 18, 2)}%`;}
export function formatLtv(v: {borrowed: bigint; ltvBps: bigint | null}, priced: boolean) {
  if (v.borrowed === 0n) return "0%";
  if (!priced) return "unavailable while the price feed is not live";
  return v.ltvBps === null ? "undefined (no collateral value)" : `${Number(v.ltvBps) / 100}%`;
}
export function formatHealth(h: bigint | null) {return h === null ? "No debt" : fmtAmount(h, 18, 2);}
/** Rounded up to the fourth decimal: the shown liquidation price is never below the real one. */
export function formatPrice(p: bigint | null) {return p === null ? "No debt" : fmtAmount((p + 10n ** 14n - 1n) / 10n ** 14n * 10n ** 14n, 18, 4);}
function Metric({label, value}: {label: string; value: string}) {
  return <div className="min-w-0"><dt className="text-xs leading-relaxed text-ink-muted">{label}</dt><dd className="mt-2 break-words text-lg font-semibold tabular-nums">{value}</dd></div>;
}
function description(action: MarketAction) {
  return {supply: "Supply USDT directly to this market and receive lending shares. Interest is variable, and withdrawals depend on unborrowed liquidity.",
    withdraw: "Withdraw your supplied USDT and accrued interest to your connected wallet, subject to available liquidity.",
    supplyCollateral: "Deposit bridged sUSDfr into your own collateral position. Adding collateral alone does not borrow USDT.",
    borrow: "Receive USDT into your connected wallet against the sUSDfr already posted as collateral. Interest accrues until repayment.",
    repay: "Reduce your debt with USDT from the connected wallet. Repay all uses your debt shares to avoid leaving interest dust.",
    withdrawCollateral: "Return sUSDfr collateral to your connected wallet. Morpho refuses any withdrawal that would make your debt unhealthy."}[action];
}
