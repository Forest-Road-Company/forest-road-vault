"use client";

/**
 * One BNB Chain redemption, from the BNB Chain send to USDT arriving back on BNB Chain, with the owner's Ethereum
 * actions. Every action is simulated by the shared Ethereum write flow before the wallet opens, and every composer
 * refusal is decoded. `quoteParOnBsc` is read only by the server, inside eth_call.
 */
import {Component, useEffect, useRef, useState, type ErrorInfo, type ReactNode} from "react";
import {useQuery} from "@tanstack/react-query";
import {useAccount, useSwitchChain} from "wagmi";
import {formatEther, formatUnits, type Address} from "viem";
import {bridgeRequest} from "@/lib/bscBuyClient";
import {bridgeJson} from "@/lib/bscBuyQuote";
import {BSC_REDEEM_STATUS_POLL} from "@/lib/polling";
import {PHASE_COPY, REDEEM, REDEEM_WRITE_ABI, bscUsdt, decodeRedeemWriteError, formatFloor, parAdvice, returnFunding, utc, type RedeemWriteName} from "@/lib/bscRedeem";
import {settlementCauses} from "@/lib/bscRedeemFreeze";
import {SOURCE_COPY, displayPhase, openToAnyoneAt, parseRedeemStatus, type DisplayPhase, type RedeemStatus} from "@/lib/bscRedeemStatus";
import type {RedeemRecord} from "@/lib/bscRedeemJournal";
import {StatusLine, busyLabelFor} from "./WriteBits";
import {useWriteFlow} from "./useWriteFlow";
import {useNowSeconds} from "./useNowSeconds";

export async function fetchRedeemStatus(record: Pick<RedeemRecord, "account" | "sourceHash" | "guid" | "cursor">, signal?: AbortSignal): Promise<RedeemStatus> {
  const body = {account: record.account, ...(record.sourceHash ? {sourceHash: record.sourceHash} : {guid: record.guid}), cursor: record.cursor ?? {}};
  const value = await bridgeRequest("/api/bsc/redeem/status", JSON.parse(bridgeJson(body)), signal) as {status?: unknown};
  return parseRedeemStatus(value.status);
}

const STEPS = ["Sent from BNB Chain", "In the Ethereum queue", "Settled", "Completed", "Delivered on BNB Chain"] as const;
function stepIndex(p: DisplayPhase): number {
  switch (p) {
    case "source-pending": case "source-confirming": case "source-reverted": return 0;
    case "in-flight": case "awaiting-compose": case "held": case "held-invalid": return 1;
    case "queued": return 1;
    case "settled-unnoted": case "settled-reserved": case "settled-open": return 2;
    case "completed-par": case "completed-market": return 3;
    case "delivered-par": case "delivered-market": return 4;
    case "recovered": return 1;
  }
}

/** The ETH "Add ETH credit" would send: the return funding for the current fee, less the request's credit. */
export function fundRequestValue(e: NonNullable<RedeemStatus["ethereum"]>): bigint | null {
  if (e.returnFee === null || e.request.nativeCredit >= e.returnFee) return null;
  return returnFunding(e.returnFee) - e.request.nativeCredit;
}

/** Which owner and public Ethereum actions the page offers in a phase. The contract decides finally; this only
 *  hides actions that would certainly revert, or that the page will not send. `statusStale` is true when the last
 *  refetch failed: the shown status may predate a freeze, so the retry is withdrawn (AE-W-04). */
export function redeemActions(s: RedeemStatus, wallet: Address | undefined, now: bigint, statusStale = false): RedeemWriteName[] {
  const e = s.ethereum;
  if (!e) return [];
  const owner = !!wallet && wallet.toLowerCase() === e.request.owner.toLowerCase();
  const phase = displayPhase(s), out: RedeemWriteName[] = [];
  // Corrovera BF-EA-01 and BF-SW-02 (21 Nov 2026): the composer admits a retry only from the request's owner or
  // Forest Road's executor, so the page offers it only to the owner. BA-E1-04: and only while queue settlement is
  // confirmed open, since an admitted request cannot be taken back as sUSDfr until a freeze ends.
  if (owner && phase === "held" && e.settlement?.state === "open" && !statusStale) out.push("retryQueue");
  if (owner && (phase === "held" || phase === "held-invalid")) out.push("recoverHeldShares");
  if (phase === "settled-unnoted" && !e.composerPaused) out.push("noteSettled");
  const settled = phase === "settled-unnoted" || phase === "settled-reserved" || phase === "settled-open";
  if (settled && !e.composerPaused) {
    const open = openToAnyoneAt(e.settledSeenAt, e.lastUnpausedAt);
    if (owner) out.push("complete", "completeWithMarketFallback");
    else if (open !== null && now >= open) out.push("complete");
  }
  if (owner && settled) out.push("recoverSettledUsdfr");
  // W-D2: the top-up sends at most 0.01 ETH; above that the page says so instead.
  const topUp = (e.request.state === "Queued" || e.request.state === "Held") ? fundRequestValue(e) : null;
  if (topUp !== null && topUp <= REDEEM.maxFundRequestValue) out.push("fundRequest");
  if ((e.request.state === "Completed" || e.request.state === "Recovered") && e.request.nativeCredit > 0n) out.push("refundNative");
  return out;
}

/** A record is removable while it has no redemption id and no confirmed source (BP-W1-06): the wallet may never have
 *  sent it, or its transaction reverted. */
export function removableRecord(record: RedeemRecord, s: RedeemStatus | undefined): boolean {
  if (record.guid || s?.guid) return false;
  return !s || !s.source || s.source.status === "pending" || s.source.status === "reverted";
}

const LABELS: Record<RedeemWriteName, string> = {
  noteSettled: "Note settlement", complete: "Complete at 1:1", completeWithMarketFallback: "Complete with market fallback",
  retryQueue: "Retry queue admission", fundRequest: "Add ETH credit", refundNative: "Refund unused ETH credit",
  recoverHeldShares: "Recover sUSDfr on Ethereum", recoverSettledUsdfr: "Take USDfr on Ethereum instead",
};
const HELP: Record<RedeemWriteName, string> = {
  noteSettled: "Records that the queue has fully settled this request. It starts the 24-hour window in which only you or Forest Road's executor can complete it. Anyone may send it.",
  complete: "Redeems your USDfr 1:1 for USDC, swaps it to USDT and sends it to your wallet on BNB Chain. It reverts, and changes nothing, if the USDT that would arrive is below your minimum price.",
  completeWithMarketFallback: "Tries 1:1 first. If 1:1 would miss your minimum, or the reserve refuses 1:1, it sells your USDfr on the market instead, never below your minimum. Your transaction is public before it lands: someone could move prices to push it to the market sale, but never below your minimum. Choose Complete at 1:1 if you want 1:1 only.",
  retryQueue: "Asks the redemption contract to admit this request to the queue again, for example after KYC was granted. Only you, the request's owner, or Forest Road's executor can send it; it never moves funds elsewhere. Once admitted, the request can no longer be recovered on Ethereum as sUSDfr, and while the queue's settlement is frozen it waits in the queue until the freeze ends. The page sends it with at least 4,000,000 gas, the limit Forest Road's executor uses, rather than a bare estimate.",
  fundRequest: "Adds ETH to this request's credit so it can pay the fee for sending USDT to BNB Chain. Unused credit is refundable to you on Ethereum after completion.",
  refundNative: "Returns this request's unused ETH credit to your address on Ethereum.",
  recoverHeldShares: "Sends the held sUSDfr to your address on Ethereum. Nothing is sent to BNB Chain.",
  recoverSettledUsdfr: "Opts out of the USDT conversion and sends the full USDfr claim to your address on Ethereum.",
};

export function BscRedeemRequest({record, composer, active = true, onCursor, onRemove, onBusyChange}: {record: RedeemRecord; composer: Address;
  active?: boolean; onCursor: (record: RedeemRecord, s: RedeemStatus) => void; onRemove?: (record: RedeemRecord) => void; onBusyChange?: (createdAt: number, busy: boolean) => void}) {
  const {address: wallet, chainId} = useAccount();
  const {switchChain, switchChainAsync, isPending: switchingChain} = useSwitchChain();
  const flow = useWriteFlow();
  const now = useNowSeconds(30_000, active);
  const [pending, setPending] = useState<RedeemWriteName | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const query = useQuery({queryKey: ["bsc-redeem-status", record.account, record.sourceHash ?? record.guid ?? record.createdAt],
    queryFn: async ({signal}) => {const s = await fetchRedeemStatus(record, signal); if (!signal.aborted) onCursor(record, s); return s;},
    enabled: active && !!(record.sourceHash || record.guid), retry: 1, ...BSC_REDEEM_STATUS_POLL});
  // Corrovera BP-W3-02: report this row's Ethereum write to the panel, so the network tabs stay put until it resolves.
  const busyRef = useRef(onBusyChange);
  useEffect(() => {busyRef.current = onBusyChange;}, [onBusyChange]);
  useEffect(() => {busyRef.current?.(record.createdAt, flow.busy);}, [flow.busy, record.createdAt]);
  useEffect(() => () => {busyRef.current?.(record.createdAt, false);}, [record.createdAt]);
  const s = query.data;
  const e = s?.ethereum ?? null;
  const phase = s ? displayPhase(s) : null;
  const chainNow = e ? (now !== null && BigInt(now) > e.timestamp ? BigInt(now) : e.timestamp) : BigInt(now ?? 0);
  const actions = s ? redeemActions(s, wallet, chainNow, query.isError) : [];
  const onEthereum = chainId === 1;
  const open = e ? openToAnyoneAt(e.settledSeenAt, e.lastUnpausedAt) : null;
  const advice = e?.par ? parAdvice(e.par.bscReceipt, e.par.minimumUsdt) : null;
  const guid = s?.guid ?? record.guid ?? null;
  const topUp = e && (e.request.state === "Queued" || e.request.state === "Held") ? fundRequestValue(e) : null;
  const settlement = e?.settlement ?? null;
  const creditShort = e && phase?.startsWith("settled") && e.parError === "BadReturnQuote" && e.parUsdt !== null && e.returnCredit !== null && e.parUsdt > e.returnCredit;
  const removable = !!onRemove && removableRecord(record, s);

  const act = async (name: RedeemWriteName) => {
    if (!guid || flow.busy) return;
    setPending(name);
    const value = name === "fundRequest" ? topUp ?? undefined : undefined;
    if (name === "fundRequest" && (value === undefined || value > REDEEM.maxFundRequestValue)) return;
    await flow.run({address: composer, abi: REDEEM_WRITE_ABI, functionName: name, args: [guid], decodeError: decodeRedeemWriteError,
      ...(value !== undefined ? {value} : {}), ...(name === "completeWithMarketFallback" ? {minimumGas: REDEEM.marketEntryGas} : {}),
      ...(name === "retryQueue" ? {minimumGas: REDEEM.retryQueueGas} : {}),
      keepPendingUntilReceipt: name === "complete" || name === "completeWithMarketFallback",
      onSuccess: () => void query.refetch()});
  };

  return <section aria-label={`BNB Chain redemption ${guid ?? record.sourceHash ?? ""}`} className="mt-4 min-w-0 rounded-xl border border-line bg-surface p-3 text-[12px] leading-relaxed" aria-live="polite">
    <ol className="flex flex-wrap gap-x-3 gap-y-1 text-[11px]" aria-label="Redemption progress">
      {STEPS.map((step, i) => <li key={step} className={phase !== null && i <= stepIndex(phase) && phase !== "source-reverted" && phase !== "recovered" ? "font-semibold text-accent" : "text-ink-faint"}>{i + 1}. {step}</li>)}
    </ol>
    <p className="mt-2 font-semibold">{phase === null ? record.phase === "wallet" ? "Waiting for your wallet. If it shows a sent transaction, paste its hash below to track it." : "Reading status…"
      : phase in SOURCE_COPY ? SOURCE_COPY[phase as keyof typeof SOURCE_COPY] : PHASE_COPY[phase as keyof typeof PHASE_COPY]}</p>
    {record.amount !== undefined ? <p className="mt-1 font-mono">{formatUnits(record.amount, 18)} sUSDfr</p> : null}
    {e ? <p className="mt-1">Your minimum: {formatFloor(e.floor)} USDT per USDfr, measured on the USDT that arrives on BNB Chain.</p> : null}
    {e?.queue && phase === "queued" ? <p className="mt-1 text-ink-muted">Earliest settlement: {utc(e.queue.eligibleAt)}. FIFO order and available liquidity can make it later.</p> : null}
    {e && !e.ownerAllowed && (phase === "held" || phase?.startsWith("settled")) ? <p role="alert" className="mt-2 text-warn">This wallet is not currently KYC-verified on Ethereum. The contract refuses queue admission and completion until it is. You can still recover on Ethereum.</p> : null}
    {e?.composerPaused ? <p role="alert" className="mt-2 text-warn">The BNB Chain redemption route is paused by its guardian. Completion waits; recovery on Ethereum stays available.</p> : null}
    {phase === "held" && settlement?.state === "frozen" ? <p role="alert" className="mt-2 text-warn">Queue settlement on Ethereum is frozen ({settlementCauses(settlement)}). Retrying admission is not offered: an admitted request could not be taken back as sUSDfr until the freeze ends. Forest Road&apos;s executor also waits. You can still recover your sUSDfr on Ethereum.</p> : null}
    {phase === "held" && settlement?.state === "unknown" ? <p role="alert" className="mt-2 text-warn">This page could not confirm whether queue settlement is frozen: the queue runs a version this page has not been reviewed against. Retrying admission is not offered. You can still recover your sUSDfr on Ethereum.</p> : null}
    {phase === "held" && settlement?.state === "unread" ? <p role="alert" className="mt-2 text-warn">This page could not check whether queue settlement is frozen, so it does not offer a retry right now. You can still recover your sUSDfr on Ethereum.</p> : null}
    {phase === "held" && e?.queuePaused ? <p role="status" className="mt-2 text-warn">The Ethereum redemption queue is paused, so admission waits until it resumes.</p> : null}
    {e?.par ? <div className={`mt-3 rounded-lg border p-2 ${advice?.meetsFloor ? "border-line" : "border-warn"}`}>
      <p>1:1 now delivers {formatUnits(bscUsdt(e.par.bscReceipt), 18)} USDT on BNB Chain, after the bridge fee. Your minimum for this request is {formatUnits(bscUsdt(e.par.minimumUsdt), 18)} USDT.</p>
      {advice && !advice.meetsFloor ? <p role="alert" className="mt-1 font-semibold text-warn">1:1 would miss your minimum by {formatUnits(bscUsdt(advice.shortfall), 18)} USDT. Complete at 1:1 and Forest Road&apos;s executor will both refuse. Your own Complete with market fallback will sell your USDfr at market instead, and it never pays below your minimum. You can also wait, or take USDfr on Ethereum.</p> : null}
    </div> : creditShort && e ? <p className="mt-2 text-warn">Stargate&apos;s USDT limit toward BNB Chain is {formatUnits(e.returnCredit!, 6)} USDT, below the {formatUnits(e.parUsdt!, 6)} USDT this request sends. Completion waits until it recovers, usually within hours. You can wait, or take USDfr on Ethereum instead.</p>
      : e && phase?.startsWith("settled") && e.parError ? <p className="mt-2 text-warn">1:1 cannot be quoted right now ({e.parError}). The contract checks again when you complete.</p> : null}
    {phase === "settled-unnoted" ? <p className="mt-2 text-ink-muted">The 24-hour owner window starts when settlement is noted.</p> : null}
    {phase === "settled-reserved" && open !== null && !e?.composerPaused ? <p className="mt-2 text-ink-muted">Until {utc(open)} only you or Forest Road&apos;s executor can complete this request. After that anyone may complete it at 1:1, and only if 1:1 meets your minimum.</p> : null}
    {phase === "settled-open" && !e?.composerPaused ? <p className="mt-2 text-ink-muted">The 24-hour owner window has ended. Anyone may now complete this request at 1:1, and only if 1:1 meets your minimum.</p> : null}
    {(phase === "settled-reserved" || phase === "settled-open") && e?.composerPaused ? <p className="mt-2 text-ink-muted">No one can complete this request while the route is paused. When it resumes, only you or Forest Road&apos;s executor can complete it for the next 24 hours.</p> : null}
    {e && e.returnFee !== null && (e.request.state === "Queued" || e.request.state === "Held") ? <p className={`mt-2 ${e.request.nativeCredit < e.returnFee ? "text-warn" : "text-ink-muted"}`}>
      ETH credit for the USDT bridge fee: {formatEther(e.request.nativeCredit)} ETH. Current fee: {formatEther(e.returnFee)} ETH.{e.request.nativeCredit < e.returnFee ? topUp !== null && topUp > REDEEM.maxFundRequestValue ? " The fee needed is above what this page will send; contact Forest Road." : " Add ETH credit before completing." : ""}</p> : null}
    {e && (e.request.state === "Completed") ? <p className="mt-2">{e.soldAtMarket ? "Sold at market" : "Redeemed at 1:1"}: {formatUnits(bscUsdt(e.request.usdtReceived), 18)} USDT to arrive on BNB Chain.</p> : null}
    {guid ? <p className="mt-2 text-[11px] text-ink-muted [overflow-wrap:anywhere]">Redemption id (LayerZero GUID): <span className="select-all font-mono">{guid}</span></p> : null}
    {record.sourceHash ? <a className="u-link mt-1 block min-h-7 [overflow-wrap:anywhere]" href={`https://layerzeroscan.com/tx/${record.sourceHash}`} target="_blank" rel="noopener noreferrer">Track the BNB Chain to Ethereum message on LayerZero ↗</a> : null}
    {e && e.request.state === "Completed" ? <a className="u-link mt-1 block min-h-7 [overflow-wrap:anywhere]" href={`https://layerzeroscan.com/tx/${e.request.returnGuid}`} target="_blank" rel="noopener noreferrer">Track the USDT return on LayerZero ↗</a> : null}
    {s?.delivery ? <a className="u-link mt-1 block min-h-7" href={`https://bscscan.com/tx/${s.delivery.hash}`} target="_blank" rel="noopener noreferrer">USDT received on BNB Chain: {formatUnits(s.delivery.amount, 18)} USDT ↗</a> : null}
    {actions.length ? <div className="mt-3 border-t border-line pt-3">
      {!onEthereum ? (
        <div className="mb-2">
          <p>
            These actions run on Ethereum.{" "}
            <button
              type="button"
              disabled={switchingChain || flow.busy}
              className="u-link text-accent disabled:opacity-40"
              onClick={() => {
                setSwitchError(null);
                if (switchChainAsync) {
                  void switchChainAsync({chainId: 1}).catch((err) => setSwitchError(decodeRedeemWriteError(err).message));
                } else {
                  switchChain({chainId: 1});
                }
              }}
            >
              {switchingChain ? "Switching..." : "Switch wallet to Ethereum"}
            </button>
          </p>
          {switchError ? <p role="alert" className="mt-1 text-[11px] text-danger">{switchError}</p> : null}
        </div>
      ) : null}
      {actions.map(name => <div key={name} className="mt-2">
        <button type="button" disabled={!onEthereum || flow.busy} onClick={() => void act(name)} className="op-action w-full px-3 py-2 text-[12px]">
          {flow.busy && pending === name ? busyLabelFor(flow.status) : LABELS[name]}</button>
        <p className="mt-1 text-[11px] text-ink-muted">{HELP[name]}</p>
      </div>)}
    </div> : null}
    {pending && flow.status.phase !== "idle" ? (
      <div className={actions.length ? "mt-2" : "mt-3 border-t border-line pt-3"}>
        <StatusLine status={flow.status} canUnlockStopped />
        {flow.status.phase === "pending" && flow.status.delayed && !flow.status.stopped ? (
          <button type="button" className="u-link mt-2 inline-flex min-h-[24px] items-center text-[11.5px] text-ink-muted" onClick={flow.stopWaiting}>
            Stop checking this transaction
          </button>
        ) : null}
        {flow.status.phase === "pending" && flow.status.stopped ? (
          <button type="button" className="u-link mt-2 inline-flex min-h-[24px] items-center text-[11.5px] font-medium text-accent" onClick={flow.unlockStopped}>
            I checked my wallet / Etherscan — unlock form
          </button>
        ) : null}
      </div>
    ) : null}
    {removable ? <RemoveRecord record={record} confirming={confirmRemove} setConfirming={setConfirmRemove} onRemove={onRemove!} /> : null}
    {query.isError ? <p role="status" className="mt-2 text-warn [overflow-wrap:anywhere]">Status unavailable: {(query.error as Error).message} Your saved record is kept.</p> : null}
  </section>;
}

/** Corrovera BP-W1-06: remove a record that never confirmed a source. The confirmation shows its hash first. */
function RemoveRecord({record, confirming, setConfirming, onRemove}: {record: RedeemRecord; confirming: boolean; setConfirming: (v: boolean) => void; onRemove: (r: RedeemRecord) => void}) {
  if (!confirming) return <button type="button" className="u-link mt-2 min-h-7 text-[11.5px]" onClick={() => setConfirming(true)}>Remove this record</button>;
  return <div role="alertdialog" aria-label="Remove this saved redemption" className="mt-2 rounded-lg border border-warn p-2">
    {record.sourceHash ? <p className="[overflow-wrap:anywhere]">BNB Chain transaction: <span className="select-all font-mono">{record.sourceHash}</span></p> : <p>This record has no transaction hash.</p>}
    <p className="mt-1">Only remove it if your wallet shows no transaction for it; a transaction sent later from that prompt would not be tracked here.</p>
    <div className="mt-2 flex gap-3">
      <button type="button" className="u-link text-danger" onClick={() => {setConfirming(false); onRemove(record);}}>Remove</button>
      <button type="button" className="u-link" onClick={() => setConfirming(false)}>Keep it</button>
    </div>
  </div>;
}

/**
 * Corrovera BP-W1-08: one saved redemption that cannot be shown never takes the panel down. The fallback keeps the
 * record, gives its hash or id as selectable text, and offers Remove when the record has no redemption id. A React
 * class boundary: Next 16's `catchError` is app-router only, and this panel also renders outside it under test.
 */
export class RedeemRecordBoundary extends Component<{record: RedeemRecord; onRemove?: (r: RedeemRecord) => void; children: ReactNode}, {failed: boolean; confirming: boolean}> {
  state = {failed: false, confirming: false};
  static getDerivedStateFromError() {return {failed: true};}
  componentDidCatch(_error: unknown, _info: ErrorInfo) {/* The fallback below is the whole response; nothing is logged with record data. */}
  render() {
    if (!this.state.failed) return this.props.children;
    const r = this.props.record;
    return <section aria-label="Saved BNB Chain redemption" className="mt-4 min-w-0 rounded-xl border border-warn p-3 text-[12px] leading-relaxed">
      <p className="font-semibold">This saved redemption could not be shown. Its record is kept.</p>
      {r.guid ? <p className="mt-1 [overflow-wrap:anywhere]">Redemption id: <span className="select-all font-mono">{r.guid}</span></p> : null}
      {r.sourceHash ? <p className="mt-1 [overflow-wrap:anywhere]">BNB Chain transaction: <span className="select-all font-mono">{r.sourceHash}</span></p> : null}
      {!r.guid && this.props.onRemove ? <RemoveRecord record={r} confirming={this.state.confirming} setConfirming={v => this.setState({confirming: v})} onRemove={this.props.onRemove} /> : null}
    </section>;
  }
}
