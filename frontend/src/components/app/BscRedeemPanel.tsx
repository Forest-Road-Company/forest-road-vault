"use client";

/**
 * Redeem bridged sUSDfr held on BNB Chain for USDT delivered on BNB Chain, through `BscRedeemComposer` on Ethereum:
 * 1:1 first, with a market-sale fallback that never pays below the owner's own minimum price.
 */
import {useCallback, useEffect, useId, useRef, useState} from "react";
import {useAccount} from "wagmi";
import {decodeFunctionResult, encodeFunctionData, formatEther, formatUnits, parseUnits, type Address, type Hex} from "viem";
import {bridgeRequest, bscReadClient, switchToBsc} from "@/lib/bscBuyClient";
import {STARGATE_ABI, address} from "@/lib/bscBridge";
import {bridgeJson} from "@/lib/bscBuyQuote";
import {bscErrorMessage} from "@/lib/bscBridgeError";
import {OFT_OPTIONS_ABI, OFT_SEND_ABI, REDEEM, bscUsdt, floorAboveParToday, formatFloor, parseFloor, redeemErrorCopy} from "@/lib/bscRedeem";
import {assertQuoteLive, assertRedeemQuote, parseRedeemQuote, type RedeemInput, type RedeemQuote} from "@/lib/bscRedeemQuote";
import {settlementCauses} from "@/lib/bscRedeemFreeze";
import {redeemJournal, type RedeemRecord} from "@/lib/bscRedeemJournal";
import {parseRedeemStatus, type RedeemStatus} from "@/lib/bscRedeemStatus";
import {isWalletRefusal} from "@/lib/walletRefusal";
import type {BscProvider} from "@/lib/bscWrite";
import {useQuery} from "@tanstack/react-query";
import {MARKET_TOKEN_ABI} from "@/lib/morphoMarket";
import {ACCOUNT_POLL} from "@/lib/polling";
import {BscStatusLine, useBscWriteFlow} from "./useBscWriteFlow";
import {BscRedeemRequest, RedeemRecordBoundary} from "./BscRedeemRequest";

const FLOOR_PRESETS = ["0.95", "0.98", "0.99", "0.995"] as const;
const BOUNDS = [{bps: "10", label: "0.1%"}, {bps: "50", label: "0.5%"}, {bps: "100", label: "1%"}, {bps: "300", label: "3%"}] as const;

type Deployment = {composer: Address; oft: Address};
async function loadDeployment(signal?: AbortSignal): Promise<Deployment> {
  const v = await bridgeRequest("/api/bsc/redeem", undefined, signal) as {composer?: unknown; oft?: unknown};
  return {composer: address(v.composer, "composer"), oft: address(v.oft, "OFT")};
}

/** Decoded, plain-English copy for a BNB Chain send failure. */
export function redeemSendErrorMessage(error: unknown): string {
  let current = error;
  for (let depth = 0; depth < 10 && current && typeof current === "object"; depth++) {
    const e = current as {data?: {errorName?: unknown}; cause?: unknown};
    const name = e.data && typeof e.data === "object" && typeof e.data.errorName === "string" ? e.data.errorName : null;
    if (name && redeemErrorCopy(name)) return redeemErrorCopy(name)!;
    current = e.cause;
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
  const [quote, setQuote] = useState<RedeemQuote | null>(null);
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
  const [now, setNow] = useState(Date.now);
  const flow = useBscWriteFlow();
  const balanceQuery = useQuery({queryKey: ["bsc-redeem-oft-balance", owner ?? null, deployment?.oft ?? null], enabled: !!owner && !!deployment && active,
    queryFn: () => bscReadClient().readContract({address: deployment!.oft, abi: MARKET_TOKEN_ABI, functionName: "balanceOf", args: [owner!]}), ...ACCOUNT_POLL});
  const balance = balanceQuery.data;
  useEffect(() => {
    const controller = new AbortController();
    loadDeployment(controller.signal).then(d => {if (!controller.signal.aborted) setDeployment(d);})
      .catch(e => {if (!controller.signal.aborted) setUnavailable(e instanceof Error ? e.message : "BNB Chain redemption is not available.");});
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (!owner) return;
    const load = () => {
      try {
        const loaded = redeemJournal(localStorage, owner).load();
        setRecords(loaded.records);
        setUnreadable(loaded.quarantined ? "Saved redemption data on this browser could not be read. It was kept unchanged and a fresh list started."
          : loaded.unreadable > 0 ? `${loaded.unreadable} saved redemption record${loaded.unreadable === 1 ? "" : "s"} could not be read and ${loaded.unreadable === 1 ? "was" : "were"} kept unchanged.` : null);
      } catch (e) {setError(e instanceof Error ? e.message : "Saved redemptions are unreadable.");}
    };
    void Promise.resolve().then(load);
    window.addEventListener("storage", load);
    return () => window.removeEventListener("storage", load);
  }, [owner]);
  useEffect(() => {if (!quote || !active) return; const t = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(t);}, [quote, active]);

  const floor = parseFloor(floorText);
  let input: RedeemInput | null = null;
  try {
    if (owner && floor !== null && /^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(amount)) {
      const shares = parseUnits(amount, 18);
      if (shares >= 10n ** 12n) input = {account: owner, amount: shares, floor, swapBps: BigInt(swapBps), bridgeBps: BigInt(bridgeBps)};
    }
  } catch {/* Incomplete input prepares nothing. */}
  // BP-W1-10: liveness on the browser's own clock, from the moment it asked for the quote.
  const live = quote && input && deployment && quote.validUntil !== undefined && now < quote.validUntil && quote.amountRequested === input.amount && quote.floor === input.floor
    && quote.swapBps === input.swapBps && quote.bridgeBps === input.bridgeBps && quote.account.toLowerCase() === input.account.toLowerCase() ? quote : null;
  const floorWarning = live ? floorAboveParToday(live.floor, live.parPrice) : false;
  const frozen = live ? live.settlement.state !== "open" : false;
  const onBsc = chainId === 56;
  const busy = flow.busy || rowsBusy.size > 0;
  const busyRef = useRef(onBusyChange);
  useEffect(() => {busyRef.current = onBusyChange;}, [onBusyChange]);
  useEffect(() => {busyRef.current?.(busy);}, [busy]);
  useEffect(() => () => {busyRef.current?.(false);}, []);
  const onRowBusy = useCallback((createdAt: number, rowBusy: boolean) => setRowsBusy(current => {
    if (current.has(createdAt) === rowBusy) return current;
    const next = new Set(current); if (rowBusy) next.add(createdAt); else next.delete(createdAt); return next;
  }), []);
  const edit = (fn: () => void) => {setQuote(null); setError(null); setFloorAcknowledged(false); setFreezeAcknowledged(false); fn();};
  const provider = async (): Promise<BscProvider> => {
    const p = await connector?.getProvider() as BscProvider | undefined;
    if (!p || typeof p.request !== "function") throw new Error("Connect a supported wallet first.");
    return p;
  };
  const getQuote = async () => {
    if (!input || !deployment) return;
    setQuoting(true); setError(null); setQuote(null); setFreezeAcknowledged(false);
    try {
      const requestedAt = Date.now();
      const value = await bridgeRequest("/api/bsc/redeem", JSON.parse(bridgeJson(input))) as {quote?: unknown};
      setQuote(parseRedeemQuote(value.quote, deployment.composer, input, requestedAt, Date.now())); setNow(Date.now());
    } catch (e) {setError(e instanceof Error ? e.message : "A redemption quote is unavailable.");}
    finally {setQuoting(false);}
  };
  const send = async () => {
    if (!live || !input || !owner || !deployment || flow.busy || (floorWarning && !floorAcknowledged) || (frozen && !freezeAcknowledged) || !termsAccepted) return;
    const q = live, i = input, journal = redeemJournal(localStorage, owner);
    const createdAt = Date.now();
    const data = encodeFunctionData({abi: STARGATE_ABI, functionName: "send", args: [q.send, {nativeFee: q.nativeFee, lzTokenFee: 0n}, owner]});
    let rejected = false;
    try {
      const p = await provider();
      const read = bscReadClient();
      await flow.run({call: {to: deployment.oft, data, value: q.nativeFee}, account: owner, provider: p, read,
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
          setRecords(journal.add({version: 1, account: owner, createdAt, phase: "wallet", amount: q.amount, floor: q.floor}));
        },
        onSubmitted: hash => setRecords(journal.update(createdAt, {phase: "submitted", sourceHash: hash})),
        onSuccess: () => {setQuote(null); setAmount("");}});
      // A wallet refusal sent nothing; any other failure after the handoff keeps the record for hash recovery.
      if (rejected) setRecords(journal.discardUnsent(createdAt));
    } catch (e) {setError(redeemSendErrorMessage(e));}
  };
  /** Corrovera BP-W1-06: one lookup asks the server what the pasted value is, and saves it by kind, or nothing. */
  const track = async () => {
    if (!owner || tracking) return;
    const value = lookup.trim();
    setTrackNote(null);
    if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {setError("Enter a BNB Chain transaction hash or a redemption id (0x followed by 64 hex characters)."); return;}
    setTracking(true); setError(null);
    try {
      const reply = await bridgeRequest("/api/bsc/redeem/status", JSON.parse(bridgeJson({account: owner, lookup: value.toLowerCase(), cursor: {}}))) as {status?: unknown};
      const s = parseRedeemStatus(reply.status);
      if (s.resolved === "not-found") {
        setTrackNote("No BNB Chain transaction from this wallet, and no redemption with this id, was found. A redemption still crossing to Ethereum can be tracked now by its BNB Chain transaction hash, or by its id once it arrives.");
        return;
      }
      const journal = redeemJournal(localStorage, owner);
      const record: RedeemRecord = s.resolved === "source"
        ? {version: 1, account: owner, createdAt: Date.now(), phase: "tracking", sourceHash: value.toLowerCase() as Hex}
        : {version: 1, account: owner, createdAt: Date.now(), phase: "tracking", guid: (s.guid ?? value.toLowerCase()) as Hex};
      if (s.resolved !== "source" && s.resolved !== "guid") throw new Error("The redemption could not be identified.");
      setRecords(journal.add(record));
      setLookup("");
    } catch (e) {setError(e instanceof Error ? e.message : "The redemption could not be saved.");}
    finally {setTracking(false);}
  };
  const remove = (record: RedeemRecord) => {
    if (!owner) return;
    try {setRecords(redeemJournal(localStorage, owner).removeUnconfirmed(record.createdAt));}
    catch (e) {setError(e instanceof Error ? e.message : "The record could not be removed.");}
  };
  const onCursor = (record: RedeemRecord, s: RedeemStatus) => {
    if (!owner) return;
    try {
      const journal = redeemJournal(localStorage, owner);
      const changed = JSON.stringify(bridgeJson(s.cursor)) !== JSON.stringify(bridgeJson(record.cursor ?? {})) || (s.guid && s.guid !== record.guid);
      if (changed) setRecords(journal.update(record.createdAt, {cursor: s.cursor, ...(s.guid ? {guid: s.guid} : {})}));
    } catch {/* The status display does not depend on saving its cursor. */}
  };

  if (unavailable) return <p role="status" className="mt-4 rounded-xl border border-line p-3 text-[12px] leading-relaxed text-ink-muted">{unavailable}</p>;
  return <div className="flex min-w-0 flex-1 flex-col" aria-label="Redeem sUSDfr on BNB Chain">
    <p className="mt-3 text-[13px] leading-relaxed text-ink-muted">Send sUSDfr from BNB Chain to the Ethereum redemption queue and receive USDT back on BNB Chain. When your request settles it is redeemed 1:1 first. If 1:1 cannot complete, a market sale can complete it instead, never below the minimum price you set. Your wallet must be KYC-verified on Ethereum.</p>
    <div className="action-card-route action-card-route--buy mt-5" aria-label="BNB Chain sUSDfr to Ethereum redemption queue to BNB Chain USDT">
      <span><b>sUSDfr</b><small>BNB Chain</small></span><i aria-hidden><em/></i><span className="action-card-route__core"><b>Queue, then 1:1</b><small>Ethereum</small></span><i aria-hidden><em/></i><span><b>USDT</b><small>BNB Chain</small></span>
    </div>
    <label htmlFor={`${id}-amount`} className="mt-5 text-[12px] font-semibold">sUSDfr to redeem on BNB Chain</label>
    <div className="mt-1 flex min-w-0 items-center gap-2">
      <input id={`${id}-amount`} value={amount} onChange={e => edit(() => setAmount(e.target.value))} disabled={flow.busy} inputMode="decimal" autoComplete="off" placeholder="0.00" className="op-field min-w-0 flex-1 px-4 py-3 font-mono text-[16px]"/>
      <button type="button" disabled={flow.busy || balance === undefined || balance < 10n ** 12n} onClick={() => edit(() => setAmount(formatUnits(balance! / 10n ** 12n * 10n ** 12n, 18)))} aria-label="Use maximum sUSDfr balance" className="u-link min-h-8 px-2 text-[12px] disabled:opacity-40">Max</button>
    </div>
    <p role="status" aria-label="sUSDfr balance on BNB Chain" className="mt-1.5 text-[11.5px] text-ink-muted">Balance: {balance !== undefined ? `${formatUnits(balance, 18)} sUSDfr` : !owner ? "Connect a wallet" : balanceQuery.isError ? "Unavailable" : "Loading…"}</p>
    <fieldset className="mt-4 min-w-0">
      <legend className="text-[12px] font-semibold">Your minimum price, USDT per USDfr</legend>
      <div className="mt-1 flex flex-wrap gap-2">{FLOOR_PRESETS.map(p => <button key={p} type="button" aria-pressed={floorText === p} disabled={flow.busy} onClick={() => edit(() => setFloorText(p))}
        className={`rounded-pill border px-3 py-1.5 text-[12px] ${floorText === p ? "border-accent bg-accent-faint text-accent" : "border-line text-ink-faint"}`}>{p}</button>)}</div>
      <label htmlFor={`${id}-floor`} className="sr-only">Minimum price</label>
      <input id={`${id}-floor`} value={floorText} onChange={e => edit(() => setFloorText(e.target.value))} disabled={flow.busy} inputMode="decimal" autoComplete="off" className="op-field mt-2 w-full px-3 py-2 font-mono text-[13px]" aria-invalid={floor === null || undefined}/>
      <p className={`mt-1 text-[11.5px] ${floor === null ? "text-danger" : "text-ink-muted"}`}>{floor === null ? "Choose a minimum between 0.95 and 0.995." : "Measured on the USDT that arrives on BNB Chain, after the bridge fee. 1:1 usually delivers about 0.998. A higher minimum leaves less room before a request can only complete by your own action."}</p>
    </fieldset>
    <details className="mt-3 text-[12px]"><summary className="cursor-pointer font-semibold">Swap and bridge-fee bounds</summary>
      <div className="mt-2 grid grid-cols-2 gap-3">
        <label className="min-w-0" htmlFor={`${id}-swap`}>USDC to USDT swap<select id={`${id}-swap`} value={swapBps} disabled={flow.busy} onChange={e => edit(() => setSwapBps(e.target.value))} className="op-field mt-1 w-full px-3 py-2">{BOUNDS.map(b => <option key={b.bps} value={b.bps}>{b.label}</option>)}</select></label>
        <label className="min-w-0" htmlFor={`${id}-bridge`}>USDT bridge fee<select id={`${id}-bridge`} value={bridgeBps} disabled={flow.busy} onChange={e => edit(() => setBridgeBps(e.target.value))} className="op-field mt-1 w-full px-3 py-2">{BOUNDS.map(b => <option key={b.bps} value={b.bps}>{b.label}</option>)}</select></label>
      </div>
      <p className="mt-2 text-[11.5px] text-ink-muted">Each is a ceiling the contract enforces when it completes your request. Your minimum price applies in every case.</p>
    </details>
    {live ? <dl className="mt-4 space-y-2 border-y border-line py-3 text-[12px]">
      <Row label="You send on BNB Chain" value={`${formatUnits(live.amount, 18)} sUSDfr`}/>
      {live.dustRemainder > 0n ? <Row label="Left in your wallet (below bridge precision)" value={`${formatUnits(live.dustRemainder, 18)} sUSDfr`}/> : null}
      <Row label="Redemption value today" value={`${formatUnits(live.estimatedClaim, 18)} USDfr`}/>
      <Row label="1:1 would deliver today" value={`${formatUnits(bscUsdt(live.parReceipt), 18)} USDT`}/>
      <Row label="That is, per USDfr" value={`${formatFloor(live.parPrice)} USDT`}/>
      <Row label="Your minimum" value={`${formatUnits(bscUsdt(live.minimumReceipt), 18)} USDT`}/>
      <Row label="BNB Chain message fee" value={`${formatEther(live.nativeFee)} BNB`}/>
      <Row label="ETH credit for the USDT return (set by the bridge, included)" value={`${formatEther(live.composeValueWei)} ETH`}/>
      <Row label="Quote" value={`${Math.max(0, Math.ceil((live.validUntil! - now) / 1000))}s remaining`}/>
    </dl> : quote ? <p className="mt-3 text-[12px] text-warn">Quote expired or inputs changed. Refresh before sending.</p> : null}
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
    {!owner ? <p className="mt-4 text-[12px] text-ink-muted">Connect a wallet to redeem.</p> : !onBsc ? <button type="button" className="op-action mt-4 w-full px-5 py-2.5 text-[13px]" onClick={() => {setError(null); void provider().then(switchToBsc).catch(e => setError(bscErrorMessage(e)));}}>Switch wallet to BNB Chain</button> : null}
    <div className="mt-4 grid grid-cols-2 gap-3">
      <button type="button" onClick={() => void getQuote()} disabled={!active || !input || !deployment || quoting || flow.busy} className="op-action px-3 py-2.5 text-[12px]">{quoting ? "Preparing…" : quote ? "Refresh quote" : "Get quote"}</button>
      <button type="button" onClick={() => void send()} disabled={!active || !live || !onBsc || flow.busy || !termsAccepted || (floorWarning && !floorAcknowledged) || (frozen && !freezeAcknowledged)} className="op-action px-3 py-2.5 text-[12px]">Redeem on BNB Chain</button>
    </div>
    <BscStatusLine status={flow.status} onStopWaiting={flow.stopWaiting} />
    {error ? <p role="alert" className="mt-3 text-[12px] leading-relaxed text-danger [overflow-wrap:anywhere]">{error}</p> : null}
    {owner && deployment ? <div className="mt-5 border-t border-line pt-3">
      <h4 className="text-[13px] font-semibold">Your BNB Chain redemptions</h4>
      {unreadable ? <p role="status" className="mt-1 text-[12px] text-warn">{unreadable}</p> : null}
      {records.length === 0 ? <p className="mt-1 text-[12px] text-ink-muted">None saved in this browser.</p> : null}
      {[...records].reverse().map(r => <RedeemRecordBoundary key={r.createdAt} record={r} onRemove={remove}>
        <BscRedeemRequest record={r} composer={deployment.composer} onCursor={onCursor} onRemove={remove} onBusyChange={onRowBusy} />
      </RedeemRecordBoundary>)}
      <label htmlFor={`${id}-lookup`} className="mt-4 block text-[12px] font-semibold">Track a redemption by BNB Chain transaction hash or redemption id</label>
      <div className="mt-1 flex gap-2"><input id={`${id}-lookup`} value={lookup} onChange={e => {setLookup(e.target.value); setTrackNote(null);}} maxLength={66} placeholder="0x…" className="op-field min-w-0 flex-1 px-2 py-2 font-mono text-[11px]"/>
        <button type="button" onClick={() => void track()} disabled={tracking} className="u-link min-h-9 px-2 text-[12px]">{tracking ? "Looking…" : "Track"}</button></div>
      {trackNote ? <p role="status" className="mt-2 text-[12px] leading-relaxed text-ink-muted">{trackNote}</p> : null}
    </div> : null}
  </div>;
}
function Row({label, value}: {label: string; value: string}) {return <div className="flex min-w-0 flex-wrap justify-between gap-x-3 gap-y-1"><dt className="text-ink-faint">{label}</dt><dd className="min-w-0 font-mono text-right [overflow-wrap:anywhere]">{value}</dd></div>;}
