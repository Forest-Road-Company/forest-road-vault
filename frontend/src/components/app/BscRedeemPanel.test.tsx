import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
import {cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {decodeAbiParameters, decodeFunctionData, encodeFunctionResult, type Hex} from "viem";
import {COMPOSER, ENFORCED_LIVE, GUID, NOW, OWNER, healthyChains} from "@/test/fixtures/bscRedeem";
import {STARGATE_ABI} from "@/lib/bscBridge";
import {bridgeJson} from "@/lib/bscBuyQuote";
import {OFT_SEND_ABI, REDEEM_COMPOSER_BINDINGS as B, REDEEM_FREEZE_READS} from "@/lib/bscRedeem";
import {clearComposerVerificationCache, prepareRedeemQuote} from "@/lib/bscRedeemQuote";

const OFT = "0xde6dDBFEbbEe79B5261A728d227ab3068fb21794";
const TX = `0x${"5e".repeat(32)}`;
const h = vi.hoisted(() => ({unavailable: false, parLow: false, enforced: null as `0x${string}` | Error | null, run: vi.fn(), requests: [] as {path: string; body: unknown}[],
  lock: false, slot: null as `0x${string}` | null, credit: null as bigint | null, reread: null as unknown, resolved: "guid" as string, chainId: 56}));
vi.mock("wagmi", () => ({useAccount: () => ({address: OWNER, chainId: h.chainId, connector: {getProvider: async () => ({request: vi.fn()})}})}));
vi.mock("./useBscWriteFlow", () => ({useBscWriteFlow: () => ({status: {phase: "idle"}, busy: false, run: h.run, reset: vi.fn(), stopWaiting: vi.fn()}), BscStatusLine: () => null}));
vi.mock("./BscRedeemRequest", () => ({BscRedeemRequest: ({record, onBusyChange}: {record: {createdAt: number; sourceHash?: string; guid?: string}; onBusyChange?: (createdAt: number, busy: boolean) => void}) =>
    <p>Tracked {record.sourceHash ?? record.guid ?? "pending"} <button type="button" onClick={() => onBusyChange?.(record.createdAt, true)}>row busy</button>
      <button type="button" onClick={() => onBusyChange?.(record.createdAt, false)}>row settles</button></p>,
  RedeemRecordBoundary: ({children}: {children: unknown}) => children}));
vi.mock("@/lib/bscBuyClient", () => ({
  bscReadClient: () => ({readContract: async (a: {functionName: string}) => a.functionName === "enforcedOptions" ? h.reread : 25n * 10n ** 18n}), switchToBsc: vi.fn(),
  bridgeRequest: async (path: string, body?: unknown) => {
    h.requests.push({path, body});
    if (h.unavailable) throw new Error("BNB Chain redemption is not available in this deployment.");
    if (body === undefined) return {ok: true, composer: COMPOSER, oft: OFT};
    if (path === "/api/bsc/redeem/status") {
      const b = body as {lookup: string};
      return {ok: true, status: {resolved: h.resolved, guid: h.resolved === "guid" ? b.lookup : null, source: null, compose: null, ethereum: null, delivery: null, cursor: {}}};
    }
    const c = healthyChains();
    if (h.parLow) c.eth.set(B.quoter, "quoteExactInputSingle", (a: readonly unknown[]) => [(a[0] as {amountIn: bigint}).amountIn * 9_950n / 10_000n, 0n, 0, 0n]);
    if (h.enforced !== null) c.bsc.set(c.config.bindings.oft, "enforcedOptions", h.enforced);
    if (h.lock) c.eth.set(REDEEM_FREEZE_READS.reserves, "reserveLossExitsLocked", true);
    if (h.slot) c.eth.words.set(`${B.queue.toLowerCase()}:${REDEEM_FREEZE_READS.implementationSlot}`, h.slot);
    if (h.credit !== null) {const max = h.credit; c.eth.set(B.usdtPool, "quoteOFT", (a: readonly unknown[]) => {const p = a[0] as {amountLD: bigint}; return [{minAmountLD: 0n, maxAmountLD: max}, [], {amountSentLD: p.amountLD, amountReceivedLD: p.amountLD * 9_980n / 10_000n}];});}
    const i = body as Record<string, string>;
    const quote = await prepareRedeemQuote(c.config, {account: OWNER, amount: BigInt(i.amount), floor: BigInt(i.floor), swapBps: BigInt(i.swapBps), bridgeBps: BigInt(i.bridgeBps)}, c.eth, c.bsc, () => NOW);
    return {ok: true, quote: JSON.parse(bridgeJson(quote))};
  }}));
import {BscRedeemPanel} from "./BscRedeemPanel";

function renderPanel(onBusyChange?: (busy: boolean) => void) {
  const client = new QueryClient({defaultOptions: {queries: {retry: false}}});
  return render(<QueryClientProvider client={client}><BscRedeemPanel active onBusyChange={onBusyChange} /></QueryClientProvider>);
}
beforeEach(() => {
  h.unavailable = false; h.parLow = false; h.enforced = null; h.requests = []; h.run.mockReset().mockResolvedValue(undefined); h.lock = false; h.slot = null; h.credit = null;
  h.reread = ENFORCED_LIVE; h.resolved = "guid"; h.chainId = 56; localStorage.clear(); vi.spyOn(Date, "now").mockReturnValue(NOW); clearComposerVerificationCache();
});
afterEach(() => {cleanup(); vi.restoreAllMocks();});
const amount = async (v: string) => fireEvent.change(await screen.findByLabelText("sUSDfr to redeem on BNB Chain"), {target: {value: v}});

describe("BNB Chain redemption form", () => {
  it("refuses cleanly when the route is not configured", async () => {
    h.unavailable = true;
    renderPanel();
    expect(await screen.findByText("BNB Chain redemption is not available in this deployment.")).toBeInTheDocument();
  });
  it("accepts only a minimum price between 0.95 and 0.995", async () => {
    renderPanel();
    fireEvent.change(await screen.findByLabelText("Minimum price"), {target: {value: "0.999"}});
    expect(screen.getByText("Choose a minimum between 0.95 and 0.995.")).toBeInTheDocument();
    await amount("10");
    expect(screen.getByRole("button", {name: "Get quote"})).toBeDisabled();
  });
  it("shows what 1:1 delivers today and needs the terms acknowledged before sending", async () => {
    renderPanel();
    await amount("10");
    fireEvent.click(await screen.findByRole("button", {name: "Get quote"}));
    expect(await screen.findByText("10.386465 USDT")).toBeInTheDocument();
    expect(screen.getByText("0.998698 USDT")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    const send = screen.getByRole("button", {name: "Redeem on BNB Chain"});
    expect(send).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", {name: /cannot be cancelled once sent/}));
    expect(send).toBeEnabled();
    expect(h.requests.find(r => r.body)?.body).toMatchObject({account: OWNER, amount: "10000000000000000000", floor: "990000000000000000", swapBps: "50", bridgeBps: "50"});
  });
  it("prompts the owner when their floor sits between what 1:1 delivers and 0.995, and needs that acknowledged too", async () => {
    h.parLow = true;
    renderPanel();
    await amount("10");
    fireEvent.click(await screen.findByRole("button", {name: "0.995"}));
    fireEvent.click(await screen.findByRole("button", {name: "Get quote"}));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("At today's prices 1:1 would deliver about 0.99301 USDT per USDfr, below your minimum of 0.995.");
    expect(alert).toHaveTextContent("Only your own Complete with market fallback can then finish it, by a market sale that never pays below your minimum.");
    fireEvent.click(screen.getByRole("checkbox", {name: /cannot be cancelled once sent/}));
    expect(screen.getByRole("button", {name: "Redeem on BNB Chain"})).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", {name: /my own action may be needed/}));
    expect(screen.getByRole("button", {name: "Redeem on BNB Chain"})).toBeEnabled();
  });
  it("sends exactly the reviewed OFT send to the composer, paying the quoted fee, and records it before the wallet opens", async () => {
    renderPanel();
    await amount("10.0000000000005");
    fireEvent.click(await screen.findByRole("button", {name: "Get quote"}));
    await screen.findByText("10.386465 USDT");
    fireEvent.click(screen.getByRole("checkbox", {name: /cannot be cancelled once sent/}));
    fireEvent.click(screen.getByRole("button", {name: "Redeem on BNB Chain"}));
    await waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    const p = h.run.mock.calls[0][0];
    expect(p.call.to).toBe(OFT);
    expect(p.call.value).toBe(3n * 10n ** 15n);
    const d = decodeFunctionData({abi: STARGATE_ABI, data: p.call.data as Hex});
    expect(d.functionName).toBe("send");
    const [send, fee, refund] = d.args as unknown as [{to: Hex; amountLD: bigint; composeMsg: Hex}, {nativeFee: bigint}, string];
    expect(send.to.toLowerCase()).toBe(`0x${"0".repeat(24)}${COMPOSER.slice(2).toLowerCase()}`);
    expect(send.amountLD).toBe(10n ** 19n);
    expect(decodeAbiParameters([{type: "uint256"}, {type: "uint256"}, {type: "uint256"}], send.composeMsg)).toEqual([50n, 50n, 990_000_000_000_000_000n]);
    expect(fee.nativeFee).toBe(3n * 10n ** 15n);
    expect(refund).toBe(OWNER);
    // The record exists before the wallet opens, then carries the hash.
    p.assertBeforeWallet();
    expect(JSON.parse(localStorage.getItem(`frv:bsc-redeem:v1:${OWNER.toLowerCase()}`)!)[0]).toMatchObject({phase: "wallet", amount: "10000000000000000000"});
    p.onSubmitted(`0x${"5e".repeat(32)}`);
    expect(JSON.parse(localStorage.getItem(`frv:bsc-redeem:v1:${OWNER.toLowerCase()}`)!)[0]).toMatchObject({phase: "submitted", sourceHash: `0x${"5e".repeat(32)}`});
    expect(() => p.checkResult("0x")).toThrow();
  });
  it("refuses until the bridge enforces options, then adds none of its own (W-D1)", async () => {
    h.enforced = "0x";
    renderPanel();
    await amount("10");
    fireEvent.click(await screen.findByRole("button", {name: "Get quote"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("The bridge on BNB Chain does not yet carry the delivery gas and ETH credit a redemption needs, so nothing was prepared.");
    expect(screen.getByRole("button", {name: "Redeem on BNB Chain"})).toBeDisabled();
    cleanup();
    h.enforced = null;
    renderPanel();
    await amount("10");
    fireEvent.click(await screen.findByRole("button", {name: "Get quote"}));
    expect(await screen.findByText("ETH credit for the USDT return (set by the bridge, included)")).toBeInTheDocument();
    expect(screen.getByText("0.001 ETH")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", {name: /cannot be cancelled once sent/}));
    fireEvent.click(screen.getByRole("button", {name: "Redeem on BNB Chain"}));
    await waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    const d = decodeFunctionData({abi: STARGATE_ABI, data: h.run.mock.calls[0][0].call.data as Hex});
    expect((d.args as unknown as [{extraOptions: Hex}])[0].extraOptions).toBe("0x");
  });
  it("refuses to prepare a redemption when the bridge's enforced options cannot be read", async () => {
    h.enforced = new Error("provider down");
    renderPanel();
    await amount("10");
    fireEvent.click(await screen.findByRole("button", {name: "Get quote"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("The bridge's delivery options on BNB Chain could not be read, so nothing was prepared.");
    expect(screen.getByRole("button", {name: "Redeem on BNB Chain"})).toBeDisabled();
  });
  it("refuses an expired quote at the final guard", async () => {
    renderPanel();
    await amount("10");
    fireEvent.click(await screen.findByRole("button", {name: "Get quote"}));
    await screen.findByText("10.386465 USDT");
    fireEvent.click(screen.getByRole("checkbox", {name: /cannot be cancelled once sent/}));
    fireEvent.click(screen.getByRole("button", {name: "Redeem on BNB Chain"}));
    await waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    // The lifetime counts on the browser's own clock from its request (BP-W1-10): 30 seconds after it, refused.
    vi.mocked(Date.now).mockReturnValue(NOW + 30_000);
    expect(() => h.run.mock.calls[0][0].assertBeforeWallet()).toThrow(/expired/);
    expect(localStorage.getItem(`frv:bsc-redeem:v1:${OWNER.toLowerCase()}`)).toBeNull();
  });
});

const quoteAndAccept = async () => {
  renderPanel();
  await amount("10");
  fireEvent.click(await screen.findByRole("button", {name: "Get quote"}));
  await screen.findByText("10.386465 USDT");
  fireEvent.click(screen.getByRole("checkbox", {name: /cannot be cancelled once sent/}));
};
describe("queue settlement freeze before a send (Corrovera BA-E1-04)", () => {
  it("shows nothing while settlement is open", async () => {
    await quoteAndAccept();
    expect(screen.queryByText(/Queue settlement on Ethereum is frozen/)).toBeNull();
    expect(screen.getByRole("button", {name: "Redeem on BNB Chain"})).toBeEnabled();
  });
  it("warns while it is frozen and keeps Send disabled until that is acknowledged", async () => {
    h.lock = true;
    await quoteAndAccept();
    expect(screen.getByRole("alert")).toHaveTextContent("Queue settlement on Ethereum is frozen (the reserve has locked exits after a loss). A redemption sent now joins the queue, but nothing settles until the freeze ends, and once it has joined it cannot be taken back as sUSDfr. You may prefer to wait.");
    expect(screen.getByRole("button", {name: "Redeem on BNB Chain"})).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", {name: /may wait in the queue until settlement resumes/}));
    expect(screen.getByRole("button", {name: "Redeem on BNB Chain"})).toBeEnabled();
  });
  it("warns the same way when the queue runs an unreviewed implementation", async () => {
    h.slot = `0x${"0".repeat(24)}${"ab".repeat(20)}`;
    await quoteAndAccept();
    expect(screen.getByRole("alert")).toHaveTextContent("This page could not confirm whether queue settlement is frozen: the queue runs a version this page has not been reviewed against.");
    expect(screen.getByRole("button", {name: "Redeem on BNB Chain"})).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", {name: /may wait in the queue until settlement resumes/}));
    expect(screen.getByRole("button", {name: "Redeem on BNB Chain"})).toBeEnabled();
  });
});

describe("Stargate's USDT credit toward BNB Chain (Corrovera BA-E1-01)", () => {
  // 1:1 needs 10,407,280 USDT units: the band appears once that is more than half of the credit.
  it("shows a non-blocking band above half the credit, at twice the amount less one unit", async () => {
    h.credit = 2n * 10_407_280n - 1n;
    await quoteAndAccept();
    expect(screen.getByText(/would use more than half of Stargate's current USDT limit toward BNB Chain \(10\.40728 of 20\.814559 USDT\)/)).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Redeem on BNB Chain"})).toBeEnabled();
  });
  it("shows no band at exactly twice the amount", async () => {
    h.credit = 2n * 10_407_280n;
    await quoteAndAccept();
    expect(screen.queryByText(/more than half of Stargate's current USDT limit/)).toBeNull();
  });
});

describe("the send re-reads the bridge's enforced options inside the flow (Corrovera BP-W1-02, AE-W-09)", () => {
  it("passes a preflight that refuses changed bytes and accepts the quoted ones", async () => {
    await quoteAndAccept();
    fireEvent.click(screen.getByRole("button", {name: "Redeem on BNB Chain"}));
    await waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    const p = h.run.mock.calls[0][0];
    await expect(p.preflight()).resolves.toBeUndefined();
    h.reread = `${ENFORCED_LIVE.slice(0, -2)}01`;
    await expect(p.preflight()).rejects.toThrow("The bridge's delivery options changed since your quote. Refresh it.");
  });
  it("discards the unsent record when the wallet refuses with 5000 (BP-W2-01)", async () => {
    h.run.mockImplementation(async (p: {assertBeforeWallet: () => void; describeError: (e: unknown) => string}) => {p.assertBeforeWallet(); p.describeError({code: 5000});});
    await quoteAndAccept();
    fireEvent.click(screen.getByRole("button", {name: "Redeem on BNB Chain"}));
    await waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(JSON.parse(localStorage.getItem(`frv:bsc-redeem:v1:${OWNER.toLowerCase()}`)!)).toEqual([]));
  });
});

describe("tracking a redemption by hash or id (Corrovera BP-W1-06)", () => {
  const track = async (value: string) => {
    renderPanel();
    fireEvent.change(await screen.findByLabelText("Track a redemption by BNB Chain transaction hash or redemption id"), {target: {value}});
    fireEvent.click(screen.getByRole("button", {name: "Track"}));
  };
  const saved = () => JSON.parse(localStorage.getItem(`frv:bsc-redeem:v1:${OWNER.toLowerCase()}`) ?? "[]");
  it("asks the server once and saves an id as an id", async () => {
    await track(GUID);
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect(saved()[0]).toMatchObject({phase: "tracking", guid: GUID});
    expect(saved()[0].sourceHash).toBeUndefined();
    expect(h.requests.filter(r => r.path === "/api/bsc/redeem/status")).toEqual([{path: "/api/bsc/redeem/status", body: {account: OWNER, lookup: GUID, cursor: {}}}]);
  });
  it("saves a transaction as a transaction", async () => {
    h.resolved = "source";
    await track(TX);
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect(saved()[0]).toMatchObject({phase: "tracking", sourceHash: TX});
    expect(saved()[0].guid).toBeUndefined();
  });
  it("saves nothing and explains when neither is found", async () => {
    h.resolved = "not-found";
    await track(GUID);
    expect(await screen.findByText("No BNB Chain transaction from this wallet, and no redemption with this id, was found. A redemption still crossing to Ethereum can be tracked now by its BNB Chain transaction hash, or by its id once it arrives.")).toBeInTheDocument();
    expect(localStorage.getItem(`frv:bsc-redeem:v1:${OWNER.toLowerCase()}`)).toBeNull();
  });
});

describe("unreadable saved records (Corrovera BP-W1-08)", () => {
  it("lists the readable ones and says how many were kept unchanged", async () => {
    localStorage.setItem(`frv:bsc-redeem:v1:${OWNER.toLowerCase()}`, `[{"version":1,"account":"${OWNER}","createdAt":1,"phase":"submitted","sourceHash":"${TX}"},{"bad":true}]`);
    renderPanel();
    expect(await screen.findByText(`Tracked ${TX}`)).toBeInTheDocument();
    expect(screen.getByText("1 saved redemption record could not be read and was kept unchanged.")).toBeInTheDocument();
  });
});

describe("the send's own checks (lens W1 P1, P3) and the panel's busy report (Corrovera BP-W3-02)", () => {
  it("refuses a simulated send that moves another amount", async () => {
    await quoteAndAccept();
    fireEvent.click(screen.getByRole("button", {name: "Redeem on BNB Chain"}));
    await waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    const p = h.run.mock.calls[0][0];
    const result = (sent: bigint, received: bigint) => encodeFunctionResult({abi: OFT_SEND_ABI, functionName: "send",
      result: [{guid: `0x${"ab".repeat(32)}`, nonce: 1n, fee: {nativeFee: 1n, lzTokenFee: 0n}}, {amountSentLD: sent, amountReceivedLD: received}]});
    expect(() => p.checkResult(result(10n ** 19n, 10n ** 19n))).not.toThrow();
    expect(() => p.checkResult(result(10n ** 19n - 1n, 10n ** 19n))).toThrow(/did not confirm the intended amount/);
    expect(() => p.checkResult(result(10n ** 19n, 10n ** 19n - 1n))).toThrow(/did not confirm the intended amount/);
  });
  it("keeps Redeem disabled on another network, and offers the switch", async () => {
    h.chainId = 1;
    await quoteAndAccept();
    expect(screen.getByRole("button", {name: "Redeem on BNB Chain"})).toBeDisabled();
    expect(screen.getByRole("button", {name: "Switch wallet to BNB Chain"})).toBeInTheDocument();
  });
  it("reports a busy row to the network tabs, and settles when it does", async () => {
    localStorage.setItem(`frv:bsc-redeem:v1:${OWNER.toLowerCase()}`, `[{"version":1,"account":"${OWNER}","createdAt":1,"phase":"submitted","sourceHash":"${TX}"}]`);
    const onBusy = vi.fn();
    renderPanel(onBusy);
    fireEvent.click(await screen.findByRole("button", {name: "row busy"}));
    await waitFor(() => expect(onBusy).toHaveBeenLastCalledWith(true));
    fireEvent.click(screen.getByRole("button", {name: "row settles"}));
    await waitFor(() => expect(onBusy).toHaveBeenLastCalledWith(false));
  });
});
