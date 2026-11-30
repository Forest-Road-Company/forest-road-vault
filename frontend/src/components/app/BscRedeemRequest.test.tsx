import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
import {cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {getAddress, type Address, type Hex} from "viem";
import {bridgeJson} from "@/lib/bscBuyQuote";
import {REDEEM, REDEEM_WRITE_ABI, decodeRedeemWriteError, decodeRequest} from "@/lib/bscRedeem";
import type {RedeemStatus} from "@/lib/bscRedeemStatus";

const OWNER = "0x9999999999999999999999999999999999999999" as Address;
const STRANGER = "0x1111111111111111111111111111111111111111" as Address;
const COMPOSER = getAddress("0xc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0");
const GUID = `0x${"ab".repeat(32)}` as Hex, TX = `0x${"5e".repeat(32)}` as Hex, ZERO32 = `0x${"0".repeat(64)}` as Hex;
const h = vi.hoisted(() => ({
  address: undefined as `0x${string}` | undefined,
  chainId: 1,
  status: null as unknown,
  flowStatus: {phase: "idle"} as Record<string, unknown>,
  run: vi.fn(),
  stopWaiting: vi.fn(),
  unlockStopped: vi.fn(),
  switchChain: vi.fn(),
  busy: false,
  fail: false,
}));
vi.mock("wagmi", () => ({useAccount: () => ({address: h.address, chainId: h.chainId}), useSwitchChain: () => ({switchChain: h.switchChain})}));
vi.mock("@/lib/bscBuyClient", () => ({bridgeRequest: async () => {if (h.fail) throw new Error("A fresh redemption status could not be read."); return {ok: true, status: JSON.parse(bridgeJson(h.status))};}}));
vi.mock("./useWriteFlow", () => ({useWriteFlow: () => ({status: h.flowStatus, busy: h.busy, run: h.run, stopWaiting: h.stopWaiting, unlockStopped: h.unlockStopped})}));
vi.mock("./WriteBits", () => ({StatusLine: () => null, busyLabelFor: () => "Working…"}));
import {BscRedeemRequest, RedeemRecordBoundary, redeemActions} from "./BscRedeemRequest";
import type {RedeemRecord} from "@/lib/bscRedeemJournal";
import type {SettlementState} from "@/lib/bscRedeemFreeze";

const NOW_S = 1_795_000_000n;
function status(o: {state?: number; seen?: bigint; unpaused?: bigint; remaining?: bigint; par?: [bigint, bigint]; paused?: boolean; credit?: bigint; fee?: bigint | null; market?: boolean; parError?: string | null;
  settlement?: SettlementState; queuePaused?: boolean; returnCredit?: bigint | null; parUsdt?: bigint | null} = {}): RedeemStatus {
  const state = o.state ?? 2;
  return {guid: GUID, source: {hash: TX, status: "sent", block: 1n, confirmations: 30n, amount: 10n ** 19n}, compose: "composed", delivery: null, cursor: {},
    ethereum: {block: 10n, timestamp: NOW_S, request: decodeRequest([OWNER, state, 50, 50, true, 10n ** 25n, 7n, o.credit ?? 6n * 10n ** 14n, state === 3 ? `0x${"cd".repeat(32)}` : ZERO32, 0n, state === 3 ? 10_386_465n : 0n]),
      floor: REDEEM.maxFloor, soldAtMarket: o.market ?? false, settledSeenAt: o.seen ?? 0n, lastUnpausedAt: o.unpaused ?? 0n,
      queue: state === 2 ? {remaining: o.remaining ?? 0n, claimable: 104n * 10n ** 17n, requestedAt: 1n, eligibleAt: 2n} : null,
      par: o.par ? {usdcAtPar: 10_400_000n, usdtOut: 10_407_280n, bscReceipt: o.par[0], minimumUsdt: o.par[1]} : null, parError: o.parError ?? null,
      returnFee: o.fee === undefined ? 4n * 10n ** 14n : o.fee, returnCredit: o.returnCredit === undefined ? 10n ** 15n : o.returnCredit, parUsdt: o.parUsdt === undefined ? 10_407_280n : o.parUsdt,
      settlement: state === 1 ? o.settlement ?? {state: "open", reserveLossLocked: false, pastDueWei: null} : null, queuePaused: state === 1 ? o.queuePaused ?? false : null,
      composerPaused: o.paused ?? false, ownerAllowed: true, composerAllowed: true}};
}

describe("which actions are offered", () => {
  const reserved = status({seen: NOW_S - 3_600n, par: [10_386_465n, 10_348_000n]});
  it("gives the owner both completions and the Ethereum opt-out during the 24-hour window", () => {
    expect(redeemActions(reserved, OWNER, NOW_S)).toEqual(["complete", "completeWithMarketFallback", "recoverSettledUsdfr"]);
  });
  it("gives anyone else nothing until the window ends, then 1:1 only", () => {
    expect(redeemActions(reserved, STRANGER, NOW_S)).toEqual([]);
    expect(redeemActions(reserved, STRANGER, NOW_S - 3_600n + 86_399n)).toEqual([]);
    expect(redeemActions(reserved, STRANGER, NOW_S - 3_600n + 86_400n)).toEqual(["complete"]);
  });
  it("BA-E1-02: counts the window from the later of the note and the last unpause, not from the note alone", () => {
    // Noted two days ago, open by the note alone; governance unpaused an hour ago, so it is reserved again.
    const restarted = status({seen: NOW_S - 2n * 86_400n, unpaused: NOW_S - 3_600n, par: [10_386_465n, 10_348_000n]});
    expect(redeemActions(restarted, STRANGER, NOW_S)).toEqual([]);
    expect(redeemActions(restarted, STRANGER, NOW_S - 3_600n + 86_399n)).toEqual([]);
    expect(redeemActions(restarted, STRANGER, NOW_S - 3_600n + 86_400n)).toEqual(["complete"]);
    expect(redeemActions(restarted, OWNER, NOW_S)).toEqual(["complete", "completeWithMarketFallback", "recoverSettledUsdfr"]);
  });
  it("offers noting settlement to anyone, and nothing that would revert while paused", () => {
    expect(redeemActions(status(), STRANGER, NOW_S)).toEqual(["noteSettled"]);
    expect(redeemActions(status({paused: true}), OWNER, NOW_S)).toEqual(["recoverSettledUsdfr"]);
  });
  it("asks for ETH credit only when the current fee exceeds it, and refunds unused credit after completion", () => {
    expect(redeemActions(status({remaining: 5n, credit: 1n}), STRANGER, NOW_S)).toEqual(["fundRequest"]);
    expect(redeemActions(status({remaining: 5n, fee: null}), STRANGER, NOW_S)).toEqual([]);
    expect(redeemActions(status({state: 3}), STRANGER, NOW_S)).toEqual(["refundNative"]);
    expect(redeemActions(status({state: 3, credit: 0n}), STRANGER, NOW_S)).toEqual([]);
  });
  it("offers a held request's retry and recovery only to its owner (Corrovera BF-EA-01 and BF-SW-02)", () => {
    expect(redeemActions(status({state: 1, fee: null}), STRANGER, NOW_S)).toEqual([]);
    expect(redeemActions(status({state: 1, fee: null}), undefined, NOW_S)).toEqual([]);
    expect(redeemActions(status({state: 1, fee: null}), OWNER, NOW_S)).toEqual(["retryQueue", "recoverHeldShares"]);
  });
  it("withholds the retry, and keeps recovery, unless settlement is confirmed open and the status is fresh (BA-E1-04, AE-W-04)", () => {
    for (const settlement of [{state: "frozen", reserveLossLocked: true, pastDueWei: null}, {state: "unknown", reserveLossLocked: false, pastDueWei: null}, {state: "unread"}] as SettlementState[]) {
      expect(redeemActions(status({state: 1, fee: null, settlement}), OWNER, NOW_S)).toEqual(["recoverHeldShares"]);
    }
    expect(redeemActions(status({state: 1, fee: null}), OWNER, NOW_S, true)).toEqual(["recoverHeldShares"]);
  });
  it("offers the top-up only while it is at most 0.01 ETH (W-D2)", () => {
    // returnFunding(fee) - credit: the fee's 150% less what the request already holds.
    expect(redeemActions(status({remaining: 5n, credit: 0n, fee: 2n * 10n ** 16n / 3n}), STRANGER, NOW_S)).toEqual(["fundRequest"]);
    expect(redeemActions(status({remaining: 5n, credit: 0n, fee: 2n * 10n ** 16n / 3n + 1n}), STRANGER, NOW_S)).toEqual([]);
  });
});

const SUBMITTED: RedeemRecord = {version: 1, account: OWNER, createdAt: 1, phase: "submitted", sourceHash: TX, amount: 10n ** 19n};
function renderRequest(record: RedeemRecord = SUBMITTED, onRemove?: (r: RedeemRecord) => void, onBusyChange?: (createdAt: number, busy: boolean) => void) {
  const client = new QueryClient({defaultOptions: {queries: {retry: false}}});
  const view = render(<QueryClientProvider client={client}><BscRedeemRequest record={record} composer={COMPOSER} onCursor={() => {}} onRemove={onRemove} onBusyChange={onBusyChange} /></QueryClientProvider>);
  return {...view, client};
}
beforeEach(() => {h.address = OWNER; h.chainId = 1; h.busy = false; h.fail = false; h.flowStatus = {phase: "idle"}; h.run.mockReset().mockResolvedValue(undefined); h.stopWaiting.mockReset(); h.unlockStopped.mockReset(); vi.spyOn(Date, "now").mockReturnValue(Number(NOW_S) * 1000);});
afterEach(() => {cleanup(); vi.restoreAllMocks();});

describe("the owner's request view", () => {
  it("prompts clearly when 1:1 would miss the owner's floor", async () => {
    h.status = status({seen: NOW_S - 3_600n, par: [10_300_000n, 10_348_000n]});
    renderRequest();
    expect(await screen.findByRole("alert")).toHaveTextContent("1:1 would miss your minimum by 0.048 USDT");
    expect(screen.getByText(/Complete with market fallback will sell your USDfr at market instead, and it never pays below your minimum/)).toBeInTheDocument();
    expect(screen.getByText(/1:1 now delivers 10.3 USDT on BNB Chain/)).toBeInTheDocument();
  });
  it("BA-E1-02: after an unpause shows the window counted from the unpause, and while paused says no one can complete", async () => {
    h.status = status({seen: NOW_S - 2n * 86_400n, unpaused: NOW_S - 3_600n, par: [10_386_465n, 10_348_000n]});
    renderRequest();
    expect(await screen.findByText(/Until 2026-11-19 10:06:40 UTC only you or Forest Road's executor can complete this request/)).toBeInTheDocument();
    expect(screen.queryByText(/The 24-hour owner window has ended/)).toBeNull();
    cleanup();
    h.status = status({seen: NOW_S - 2n * 86_400n, paused: true, par: [10_386_465n, 10_348_000n]});
    renderRequest();
    expect(await screen.findByText(/No one can complete this request while the route is paused. When it resumes, only you or Forest Road's executor can complete it for the next 24 hours./)).toBeInTheDocument();
    expect(screen.queryByText(/The 24-hour owner window has ended/)).toBeNull();
    expect(screen.queryByText(/^Until /)).toBeNull();
  });
  it("shows the 24-hour window and both completions with their explanations", async () => {
    h.status = status({seen: NOW_S - 3_600n, par: [10_386_465n, 10_348_000n]});
    renderRequest();
    expect(await screen.findByText(/Until 2026-11-19 10:06:40 UTC only you or Forest Road's executor can complete this request/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", {name: "Complete at 1:1"})).toBeEnabled();
    expect(screen.getByText(/It reverts, and changes nothing, if the USDT that would arrive is below your minimum price/)).toBeInTheDocument();
    expect(screen.getByText(/never below your minimum. Your transaction is public before it lands/)).toBeInTheDocument();
  });
  it("sends the market entry with the composer's gas floor and its own decoder, after simulation by the shared flow", async () => {
    h.status = status({seen: NOW_S - 3_600n, par: [10_300_000n, 10_348_000n]});
    renderRequest();
    fireEvent.click(await screen.findByRole("button", {name: "Complete with market fallback"}));
    await waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    const p = h.run.mock.calls[0][0];
    expect(p).toMatchObject({address: COMPOSER, abi: REDEEM_WRITE_ABI, functionName: "completeWithMarketFallback", args: [GUID], minimumGas: 6_000_000n, keepPendingUntilReceipt: true});
    expect(p.decodeError).toBe(decodeRedeemWriteError);
  });
  it("shows Retry queue admission only to the owner, with help that says who may send it (Corrovera BF-SW-02)", async () => {
    h.address = STRANGER;
    h.status = status({state: 1, fee: null});
    renderRequest();
    expect(await screen.findByText(/Redemption id/)).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: "Retry queue admission"})).toBeNull();
    cleanup();
    h.address = OWNER;
    renderRequest();
    expect(await screen.findByRole("button", {name: "Retry queue admission"})).toBeEnabled();
    expect(screen.getByText(/Only you, the request's owner, or Forest Road's executor can send it/)).toBeInTheDocument();
    expect(screen.queryByText(/Anyone may send it; it never moves funds/)).toBeNull();
    expect(screen.queryByText(/as Forest Road's executor does/)).toBeNull();
  });
  it("sends retryQueue with at least 4,000,000 gas, never a bare estimate (review L-02, Corrovera BP-RC-01)", async () => {
    h.status = status({state: 1, fee: null});
    renderRequest();
    fireEvent.click(await screen.findByRole("button", {name: "Retry queue admission"}));
    await waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    // The shared flow sends max(estimate + 300,000, minimumGas) (useWriteFlow.ts).
    expect(h.run.mock.calls[0][0]).toMatchObject({address: COMPOSER, abi: REDEEM_WRITE_ABI, functionName: "retryQueue", args: [GUID], minimumGas: 4_000_000n});
    expect(REDEEM.retryQueueGas).toBe(4_000_000n);
    expect(screen.getByText(/The page sends it with at least 4,000,000 gas, the limit Forest Road's executor uses, rather than a bare estimate\./)).toBeInTheDocument();
    expect(screen.queryByText(/fixed 3,000,000/)).toBeNull();
  });
  it("adds exactly the missing ETH credit, with margin, as the call's value", async () => {
    h.status = status({remaining: 5n, credit: 10n ** 14n});
    renderRequest();
    fireEvent.click(await screen.findByRole("button", {name: "Add ETH credit"}));
    await waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    expect(h.run.mock.calls[0][0]).toMatchObject({functionName: "fundRequest", value: 6n * 10n ** 14n - 10n ** 14n});
  });
  it("asks to switch to Ethereum before an Ethereum action", async () => {
    h.chainId = 56;
    h.status = status({seen: NOW_S - 3_600n, par: [10_386_465n, 10_348_000n]});
    renderRequest();
    fireEvent.click(await screen.findByRole("button", {name: "Switch wallet to Ethereum"}));
    expect(h.switchChain).toHaveBeenCalledWith({chainId: 1});
    expect(screen.getByRole("button", {name: "Complete at 1:1"})).toBeDisabled();
  });
  it("says when 1:1 cannot be quoted, without guessing", async () => {
    h.status = status({parError: "QuoteUnavailable"});
    renderRequest();
    expect(await screen.findByText(/1:1 cannot be quoted right now \(QuoteUnavailable\)/)).toBeInTheDocument();
  });
  it("a frozen held request offers recovery and no retry, and says why (BA-E1-04)", async () => {
    h.status = status({state: 1, fee: null, settlement: {state: "frozen", reserveLossLocked: true, pastDueWei: null}});
    renderRequest();
    expect(await screen.findByText("Queue settlement on Ethereum is frozen (the reserve has locked exits after a loss). Retrying admission is not offered: an admitted request could not be taken back as sUSDfr until the freeze ends. Forest Road's executor also waits. You can still recover your sUSDfr on Ethereum.")).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Recover sUSDfr on Ethereum"})).toBeEnabled();
    expect(screen.queryByRole("button", {name: "Retry queue admission"})).toBeNull();
    expect(screen.getByText("Received on Ethereum but not admitted to the redemption queue. You or Forest Road's executor can retry admission; you can also take your sUSDfr back on Ethereum.")).toBeInTheDocument();
    expect(screen.queryByText(/Anyone can retry/)).toBeNull();
  });
  it("an unread freeze offers recovery and no retry, with its own copy (AE-W-04)", async () => {
    h.status = status({state: 1, fee: null, settlement: {state: "unread"}});
    renderRequest();
    expect(await screen.findByText("This page could not check whether queue settlement is frozen, so it does not offer a retry right now. You can still recover your sUSDfr on Ethereum.")).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Recover sUSDfr on Ethereum"})).toBeEnabled();
    expect(screen.queryByRole("button", {name: "Retry queue admission"})).toBeNull();
  });
  it("withdraws the retry when a refetch after an open status fails (AE-W-04)", async () => {
    h.status = status({state: 1, fee: null});
    const {client} = renderRequest();
    expect(await screen.findByRole("button", {name: "Retry queue admission"})).toBeEnabled();
    h.fail = true;
    await client.refetchQueries();
    await waitFor(() => expect(screen.getByText(/Status unavailable/)).toBeInTheDocument(), {timeout: 4_000});
    expect(screen.queryByRole("button", {name: "Retry queue admission"})).toBeNull();
    expect(screen.getByRole("button", {name: "Recover sUSDfr on Ethereum"})).toBeEnabled();
  });
  it("says when the queue itself is paused (AE-W-25)", async () => {
    h.status = status({state: 1, fee: null, queuePaused: true});
    renderRequest();
    expect(await screen.findByText("The Ethereum redemption queue is paused, so admission waits until it resumes.")).toBeInTheDocument();
  });
  it("names Stargate's credit when it is what holds completion back, and keeps the old line when it is not (BA-E1-01)", async () => {
    h.status = status({parError: "BadReturnQuote", returnCredit: 5_000_000n, parUsdt: 10_407_280n});
    renderRequest();
    expect(await screen.findByText("Stargate's USDT limit toward BNB Chain is 5 USDT, below the 10.40728 USDT this request sends. Completion waits until it recovers, usually within hours. You can wait, or take USDfr on Ethereum instead.")).toBeInTheDocument();
    cleanup();
    h.status = status({parError: "BadReturnQuote", returnCredit: 10n ** 15n, parUsdt: 10_407_280n});
    renderRequest();
    expect(await screen.findByText(/1:1 cannot be quoted right now \(BadReturnQuote\)/)).toBeInTheDocument();
    expect(screen.queryByText(/Stargate's USDT limit toward BNB Chain/)).toBeNull();
  });
  it("does not offer a top-up above 0.01 ETH, and says so (W-D2)", async () => {
    h.status = status({remaining: 5n, credit: 0n, fee: 10n ** 16n});
    renderRequest();
    expect(await screen.findByText(/The fee needed is above what this page will send; contact Forest Road\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: "Add ETH credit"})).toBeNull();
  });
  it("shows fixed text for a time no Date can show (BP-W1-08)", async () => {
    h.status = status({seen: NOW_S - 3_600n, unpaused: 8_639_999_913_601n, par: [10_386_465n, 10_348_000n]});
    renderRequest();
    expect(await screen.findByText(/Until a time this page cannot show only you or Forest Road's executor can complete this request/)).toBeInTheDocument();
  });
  it("offers Remove on an unconfirmed record, showing its hash first, and not on one with a redemption id (BP-W1-06)", async () => {
    const onRemove = vi.fn();
    const wallet: RedeemRecord = {version: 1, account: OWNER, createdAt: 2, phase: "wallet"};
    renderRequest(wallet, onRemove);
    fireEvent.click(await screen.findByRole("button", {name: "Remove this record"}));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("This record has no transaction hash.");
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Only remove it if your wallet shows no transaction for it; a transaction sent later from that prompt would not be tracked here");
    fireEvent.click(screen.getByRole("button", {name: "Remove"}));
    expect(onRemove).toHaveBeenCalledWith(wallet);
    cleanup();
    h.status = {guid: null, source: {hash: TX, status: "pending"}, compose: null, ethereum: null, delivery: null, cursor: {}};
    renderRequest(SUBMITTED, onRemove);
    fireEvent.click(await screen.findByRole("button", {name: "Remove this record"}));
    expect(screen.getByRole("alertdialog")).toHaveTextContent(TX);
    cleanup();
    h.status = status();
    renderRequest(SUBMITTED, onRemove);
    expect(await screen.findByText(/Redemption id/)).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: "Remove this record"})).toBeNull();
    cleanup();
    renderRequest({version: 1, account: OWNER, createdAt: 3, phase: "tracking", guid: GUID}, onRemove);
    expect(await screen.findByText(/Redemption id/)).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: "Remove this record"})).toBeNull();
  });
  it("reports its Ethereum write as busy to the panel, and not busy on unmount (BP-W3-02)", async () => {
    h.busy = true;
    h.status = status();
    const onBusy = vi.fn();
    const {unmount} = renderRequest(SUBMITTED, undefined, onBusy);
    await waitFor(() => expect(onBusy).toHaveBeenCalledWith(1, true));
    unmount();
    expect(onBusy).toHaveBeenLastCalledWith(1, false);
  });
  it("shows a saved record that cannot be rendered as kept, with its hash and Remove, while other rows render (BP-W1-08)", () => {
    const onRemove = vi.fn();
    const Throws = () => {throw new Error("bad record");};
    vi.spyOn(console, "error").mockImplementation(() => {});
    const bad: RedeemRecord = {version: 1, account: OWNER, createdAt: 5, phase: "submitted", sourceHash: TX};
    render(<div><RedeemRecordBoundary record={bad} onRemove={onRemove}><Throws /></RedeemRecordBoundary><p>Other row</p></div>);
    expect(screen.getByText("This saved redemption could not be shown. Its record is kept.")).toBeInTheDocument();
    expect(screen.getByText(TX)).toBeInTheDocument();
    expect(screen.getByText("Other row")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Remove this record"}));
    fireEvent.click(screen.getByRole("button", {name: "Remove"}));
    expect(onRemove).toHaveBeenCalledWith(bad);
  });
  it("shows a market completion and its return message", async () => {
    h.status = status({state: 3, market: true});
    renderRequest();
    expect(await screen.findByText(/Completed by a market sale at or above your minimum price/)).toBeInTheDocument();
    expect(screen.getByText(/Sold at market: 10.386465 USDT/)).toBeInTheDocument();
    expect(screen.getByRole("link", {name: /USDT return on LayerZero/})).toHaveAttribute("href", `https://layerzeroscan.com/tx/0x${"cd".repeat(32)}`);
  });
  it("exposes Stop checking and Unlock form controls when a completion write stalls in pending", async () => {
    h.status = status({seen: NOW_S - 3_600n, par: [10_386_465n, 10_348_000n]});
    const view = renderRequest();
    fireEvent.click(await screen.findByRole("button", {name: "Complete at 1:1"}));
    await waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));

    h.flowStatus = {phase: "pending", hash: TX, delayed: true};
    h.busy = true;
    view.rerender(<QueryClientProvider client={view.client}><BscRedeemRequest record={SUBMITTED} composer={COMPOSER} onCursor={() => {}} /></QueryClientProvider>);
    fireEvent.click(screen.getByRole("button", {name: "Stop checking this transaction"}));
    expect(h.stopWaiting).toHaveBeenCalledTimes(1);

    h.flowStatus = {phase: "pending", hash: TX, delayed: true, stopped: true};
    view.rerender(<QueryClientProvider client={view.client}><BscRedeemRequest record={SUBMITTED} composer={COMPOSER} onCursor={() => {}} /></QueryClientProvider>);
    fireEvent.click(screen.getByRole("button", {name: /unlock form/i}));
    expect(h.unlockStopped).toHaveBeenCalledTimes(1);

    // Even if server polling empties `actions` (e.g. completed with 0 nativeCredit) while stopped, unlock stays reachable.
    h.status = status({state: 3, credit: 0n});
    await view.client.refetchQueries();
    await waitFor(() => expect(screen.queryByRole("button", {name: "Complete at 1:1"})).toBeNull());
    fireEvent.click(screen.getByRole("button", {name: /unlock form/i}));
    expect(h.unlockStopped).toHaveBeenCalledTimes(2);
  });
});
