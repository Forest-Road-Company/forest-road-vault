import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
import {cleanup, configure, fireEvent, render, screen, waitFor, within} from "@testing-library/react";
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from "vitest";
import {decodeFunctionData, formatUnits, keccak256, type Hex} from "viem";
import {MARKET_TOKEN_ABI, MORPHO_MARKET_ABI, marketPositionValues} from "@/lib/morphoMarket";
import {BSC_MORPHO, BSC_PAGE_BUFFER_LTV_BPS, bscMorphoMarketId, couponStepDisclosure, deriveOracleState, lenderLossDisclosure, oracleStateMessage, type OracleState} from "@/lib/bscMorphoMarket";
import {MARKET_BUFFER_LTV_BPS, safeBorrowMaximum} from "@/lib/morphoMarketActions";
import type {BscMorphoSnapshot} from "@/lib/bscMorphoMarketReader";

const WALLET = "0x9999999999999999999999999999999999999999" as const;
const ORACLE = "0x1000000000000000000000000000000000000001", FEED = "0x2000000000000000000000000000000000000002";
const MARKET = {oracle: ORACLE, oracleCodeHash: keccak256("0x01"), rateFeed: FEED, rateFeedCodeHash: keccak256("0x02"), marketId: bscMorphoMarketId({oracle: ORACLE}), fromBlock: "100"};
const h = vi.hoisted(() => ({address: undefined as `0x${string}` | undefined, chainId: 56, launch: {lending: true, borrowing: true}, configFails: false,
  read: vi.fn(), run: vi.fn(), oracle: null as unknown, allowance: 0n}));
vi.mock("wagmi", () => ({useAccount: () => ({address: h.address, chainId: h.chainId, connector: {getProvider: async () => ({request: vi.fn()})}})}));
vi.mock("@/lib/bscBuyClient", () => ({bscReadClient: () => ({}), switchToBsc: vi.fn(),
  bridgeRequest: async () => {if (h.configFails) throw new Error("The BNB Chain market is not open on this site yet."); return {ok: true, market: MARKET, launch: h.launch};}}));
vi.mock("@/lib/bscMorphoMarketReader", async original => ({...await original<typeof import("@/lib/bscMorphoMarketReader")>(), readBscMorphoMarket: h.read}));
vi.mock("./useBscWriteFlow", () => ({useBscWriteFlow: () => ({status: {phase: "idle"}, busy: false, run: h.run, reset: vi.fn(), stopWaiting: vi.fn()}), BscStatusLine: () => null}));
import {BscMorphoMarketSurface, bscMarketDisabledReason, iso} from "./BscMorphoMarketSurface";

function snapshot(oracle: OracleState): BscMorphoSnapshot {
  const market = {totalSupplyAssets: 25_000n * 10n ** 18n, totalSupplyShares: 25_000n * 10n ** 24n, totalBorrowAssets: 5_000n * 10n ** 18n, totalBorrowShares: 5_000n * 10n ** 24n, lastUpdate: 1_794_999_000n, fee: 0n};
  const position = {supplyShares: 0n, borrowShares: 500n * 10n ** 24n, collateral: 1_000n * 10n ** 18n};
  const price = oracle.status === "live" ? oracle.price : 0n;
  return {block: 134_000_000n, blockHash: `0x${"ab".repeat(32)}`, timestamp: 1_795_000_000n, readAt: Date.now(), issuedAt: Date.now(), expiresAt: Date.now() + 300_000,
    projectedThrough: 1_795_000_357n, projectionSeconds: 357n, market, projectedMarket: market, price, rate: 1_000_000_000n, lltv: BSC_MORPHO.lltv, supplyRate: 0n,
    liquidity: 20_000n * 10n ** 18n, oracle, feed: {value: 1_040_000_000_000_000_000n, ethTimestamp: 1_794_990_000n, receivedAt: 1_794_990_100n, ok: oracle.status === "live", guardianFrozen: oracle.status === "guardian-frozen"},
    account: {wallet: WALLET, position, usdc: 1_000n * 10n ** 18n, collateral: 50n * 10n ** 18n, usdcAllowance: h.allowance, collateralAllowance: h.allowance, native: 10n ** 17n,
      values: marketPositionValues(market, position, price, BSC_MORPHO.lltv), safeNonce: null}};
}
const live = () => deriveOracleState({guardianFrozen: false, value: 1_040_000_000_000_000_000n, ethTimestamp: 1_794_990_000n, receivedAt: 1_794_990_100n, ok: true}, 1_795_000_000n);
const frozen = () => deriveOracleState({guardianFrozen: true, value: 1_040_000_000_000_000_000n, ethTimestamp: 1_794_990_000n, receivedAt: 1_794_990_100n, ok: true}, 1_795_000_000n);
function renderMarket() {
  const client = new QueryClient({defaultOptions: {queries: {retry: false, retryDelay: 0}}});
  return render(<QueryClientProvider client={client}><BscMorphoMarketSurface /></QueryClientProvider>);
}
beforeAll(() => {configure({asyncUtilTimeout: 5_000});});
afterAll(() => {configure({asyncUtilTimeout: 1_000});});
beforeEach(() => {h.address = WALLET; h.chainId = 56; h.launch = {lending: true, borrowing: true}; h.configFails = false; h.allowance = 0n;
  h.read.mockReset().mockImplementation(async () => snapshot(h.oracle as OracleState)); h.oracle = live(); h.run.mockReset().mockResolvedValue(undefined);});
afterEach(() => {cleanup(); vi.unstubAllEnvs();});
/** Ticks every acknowledgement the selected action shows (the risk tick, and on Borrow and Add collateral the coupon one). */
const acknowledgeAll = () => {for (const box of screen.getAllByRole("checkbox")) if (!(box as HTMLInputElement).checked) fireEvent.click(box);};
const choose = async (name: string) => fireEvent.click(within(await screen.findByLabelText("Market actions")).getByRole("button", {name}));
const actionButton = (name: string) => screen.getAllByRole("button", {name}).at(-1)!;
const type = async (value: string, token = "sUSDfr") => fireEvent.change(await screen.findByRole("textbox", {name: `Amount in ${token}`}), {target: {value}});

describe("BNB Chain market page", {timeout: 15_000}, () => {
  it("refuses cleanly while the market is not configured", async () => {
    h.configFails = true;
    renderMarket();
    expect(await screen.findByText(/not open on this site yet/)).toBeInTheDocument();
    expect(h.read).not.toHaveBeenCalled();
  });
  it("shows a guardian freeze plainly and blocks borrowing, while repaying stays open", async () => {
    h.oracle = frozen();
    renderMarket();
    expect(await screen.findByRole("alert")).toHaveTextContent(/BNB Chain Safe has frozen the sUSDfr price feed/);
    await choose("Borrow USDT"); await type("1", "USDT");
    expect(actionButton("Borrow USDT")).toBeDisabled();
    expect(screen.getAllByText(/BNB Chain Safe has frozen/).length).toBeGreaterThan(1);
    await choose("Repay USDT"); await type("1", "USDT");
    fireEvent.click(screen.getByRole("checkbox"));
    expect(await screen.findByRole("button", {name: "Approve USDT"})).toBeEnabled();
    expect(screen.getAllByText("Price unavailable").length).toBeGreaterThan(0);
  });
  it("defaults to Lend USDT so the primary open action is active when lending is live and borrowing is closed (H-3)", async () => {
    h.launch = {lending: true, borrowing: false};
    renderMarket();
    await type("1", "USDT");
    fireEvent.click(screen.getByRole("checkbox"));
    expect(await screen.findByRole("button", {name: "Approve USDT"})).toBeEnabled();
  });
  it("keeps new positions closed until launch while existing ones can be repaid", async () => {
    h.launch = {lending: false, borrowing: false};
    renderMarket();
    await type("1", "USDT");
    expect(await screen.findByText(/awaiting launch checks/)).toBeInTheDocument();
    await choose("Repay USDT"); await type("1", "USDT");
    await waitFor(() => expect(screen.queryByText(/awaiting launch checks/)).toBeNull());
  });
  it("asks to switch to BNB Chain from another network", async () => {
    h.chainId = 1;
    renderMarket();
    expect(await screen.findByRole("button", {name: "Switch to BNB Chain"})).toBeInTheDocument();
    await type("1", "USDT");
    expect(await screen.findByText("Switch your wallet to BNB Chain.")).toBeInTheDocument();
  });
  it("approves the exact collateral amount first, against BNB Chain Morpho", async () => {
    renderMarket();
    await choose("Add sUSDfr collateral");
    await type("2.5");
    acknowledgeAll();
    fireEvent.click(await screen.findByRole("button", {name: "Approve sUSDfr"}));
    await waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    const call = h.run.mock.calls[0][0].call as {to: string; data: Hex; value: bigint};
    expect(call.to).toBe(BSC_MORPHO.collateralToken);
    expect(call.value).toBe(0n);
    expect(decodeFunctionData({abi: MARKET_TOKEN_ABI, data: call.data}).args).toEqual([BSC_MORPHO.address, 2_500_000_000_000_000_000n]);
  });
  it("supplies collateral for the wallet itself once approved", async () => {
    h.allowance = 10n ** 30n;
    renderMarket();
    await choose("Add sUSDfr collateral");
    await type("2.5");
    acknowledgeAll();
    // An explicit 5-second bound: the 1-second default failed once under load (fix round B; test-only).
    await waitFor(() => expect(actionButton("Add sUSDfr collateral")).toBeEnabled(), {timeout: 5_000});
    fireEvent.click(actionButton("Add sUSDfr collateral"));
    await waitFor(() => expect(h.run).toHaveBeenCalledTimes(1), {timeout: 5_000});
    const call = h.run.mock.calls[0][0].call as {to: string; data: Hex};
    expect(call.to).toBe(BSC_MORPHO.address);
    const d = decodeFunctionData({abi: MORPHO_MARKET_ABI, data: call.data});
    expect(d.functionName).toBe("supplyCollateral");
    expect(d.args).toEqual([{loanToken: BSC_MORPHO.loanToken, collateralToken: BSC_MORPHO.collateralToken, oracle: ORACLE, irm: BSC_MORPHO.irm, lltv: BSC_MORPHO.lltv}, 2_500_000_000_000_000_000n, WALLET, "0x"]);
  });
  it("shows the liquidation price and health factor of a live position", async () => {
    renderMarket();
    // 1,000 sUSDfr, about 500 USDT debt: liquidation near 0.5814 USDT per sUSDfr.
    expect(await screen.findByText("0.5814")).toBeInTheDocument();
    // Health factor 894.4 / 500 truncated, never rounded up.
    expect(screen.getByText("1.78")).toBeInTheDocument();
  });
});

describe("why an action is disabled", () => {
  const base = {action: "borrow" as const, launch: {lending: true, borrowing: true}, wallet: WALLET as `0x${string}`, onBsc: true, amount: 10n ** 18n, all: false, riskAccepted: true, couponAccepted: true};
  it("explains in order: wallet, network, data, launch, oracle, amount, risk", () => {
    h.allowance = 0n;
    expect(bscMarketDisabledReason({...base, wallet: undefined})).toMatch(/Connect/);
    expect(bscMarketDisabledReason({...base, onBsc: false})).toMatch(/Switch/);
    expect(bscMarketDisabledReason({...base})).toMatch(/Waiting for current/);
    expect(bscMarketDisabledReason({...base, snapshot: snapshot(live()), launch: {lending: true, borrowing: false}})).toMatch(/awaiting launch/);
    expect(bscMarketDisabledReason({...base, snapshot: snapshot(frozen())})).toMatch(/frozen/);
    expect(bscMarketDisabledReason({...base, snapshot: snapshot(live()), amount: 10n ** 40n})).toMatch(/exceeds/);
    // A typed borrow between this page's 70% buffer and Ethereum's 80% is refused here (W-D8 (b)).
    expect(bscMarketDisabledReason({...base, snapshot: snapshot(live()), amount: 250n * 10n ** 18n})).toBe("This borrow would exceed the page’s 70% LTV safety buffer. Reduce the amount.");
    expect(bscMarketDisabledReason({...base, snapshot: snapshot(live()), riskAccepted: false})).toMatch(/acknowledge/);
    expect(bscMarketDisabledReason({...base, snapshot: snapshot(live())})).toBeNull();
  });
  it("keeps lending closed on its own switch while borrowing is open (lens W2 M4)", () => {
    const launch = {lending: false, borrowing: true};
    expect(bscMarketDisabledReason({...base, action: "supply", launch, snapshot: snapshot(live())})).toMatch(/awaiting launch/);
    expect(bscMarketDisabledReason({...base, action: "borrow", launch, snapshot: snapshot(live())})).toBeNull();
  });
  it("then the coupon-step acknowledgement, on Borrow and Add collateral only (W-D8 (a))", () => {
    for (const action of ["borrow", "supplyCollateral"] as const) {
      expect(bscMarketDisabledReason({...base, action, snapshot: snapshot(live()), couponAccepted: false})).toBe("Acknowledge what a missed coupon can do to this position before continuing.");
      expect(bscMarketDisabledReason({...base, action, snapshot: snapshot(live()), couponAccepted: false, riskAccepted: false})).toMatch(/market risks/);
    }
    for (const action of ["supply", "repay"] as const) expect(bscMarketDisabledReason({...base, action, snapshot: snapshot(live()), couponAccepted: false})).toBeNull();
  });
  it("refuses new lending in every state that is not live, with the state's own reason, and leaves the exits open (W-D3)", () => {
    const states: OracleState[] = [frozen(), {status: "uninitialised"}, {status: "source-frozen", ethTimestamp: 1n}, {status: "stale", ethTimestamp: 1n, staleness: 200_000n, maxStaleness: 129_600n}];
    for (const o of states) {
      expect(bscMarketDisabledReason({...base, action: "supply", snapshot: snapshot(o)})).toBe(`${oracleStateMessage(o)} New lending is closed on this page until a live price returns: nobody can be liquidated meanwhile and interest keeps accruing. Lent USDT can still be withdrawn, subject to liquidity.`);
      for (const action of ["repay", "supplyCollateral", "withdraw"] as const) expect(bscMarketDisabledReason({...base, action, snapshot: snapshot(o), amount: 10n ** 15n}) ?? "").not.toMatch(/closed on this page|frozen|price feed|stale/);
    }
    expect(bscMarketDisabledReason({...base, action: "supply", snapshot: snapshot(live())})).toBeNull();
  });
});

describe("the borrower and lender disclosure (Corrovera BP-RF-08 (a), BA-E2-04; owner decision W-D8)", () => {
  it("shows the computed figures in Add collateral, Borrow and the aside, and keeps both disabled until the second box is ticked", async () => {
    renderMarket();
    await choose("Add sUSDfr collateral");
    await type("1");
    const disclosure = couponStepDisclosure();
    expect(disclosure).toBe("If a coupon on the Ethereum credit book is missed, the sUSDfr price on BNB Chain can fall about 15.6% at once and about 30.5% within 21 days. With this market's 86% limit, every position above about 72.6% loan-to-value is liquidated at the first fall, and above about 59.8% by day 21; above about 80.9% the liquidation also leaves lenders a loss. A borrower at 80% would lose about 18.9% of the collateral's value at the first fall, most of the position's equity (about 94.6%). This page lets you borrow up to 70%: below the first-fall line, but above the 21-day line.");
    expect(await screen.findByRole("note", {name: "Coupon-step disclosure"})).toHaveTextContent(disclosure);
    expect(screen.getAllByText(disclosure)).toHaveLength(2);
    fireEvent.click(screen.getByRole("checkbox", {name: /market risks/}));
    expect(await screen.findByText("Acknowledge what a missed coupon can do to this position before continuing.")).toBeInTheDocument();
    expect(actionButton("Approve sUSDfr")).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", {name: "I understand a missed coupon can liquidate this position at the figures above"}));
    await waitFor(() => expect(actionButton("Approve sUSDfr")).toBeEnabled());
    await choose("Borrow USDT");
    expect(screen.getByRole("note", {name: "Coupon-step disclosure"})).toBeInTheDocument();
    expect(screen.getByRole("checkbox", {name: /missed coupon can liquidate/})).not.toBeChecked();
  });
  it("stops Borrow's Max at this page's 70% buffer, not Ethereum's 80%", async () => {
    renderMarket();
    await choose("Borrow USDT");
    fireEvent.click(await screen.findByRole("button", {name: /^max$/i}));
    const snap = snapshot(live());
    expect(BSC_PAGE_BUFFER_LTV_BPS).toBe(7_000n);
    expect(MARKET_BUFFER_LTV_BPS).toBe(8_000n);
    expect(safeBorrowMaximum(snap, BSC_PAGE_BUFFER_LTV_BPS)).toBeLessThan(safeBorrowMaximum(snap));
    expect(screen.getByRole("textbox", {name: "Amount in USDT"})).toHaveValue(formatUnits(safeBorrowMaximum(snap, BSC_PAGE_BUFFER_LTV_BPS), 18));
    expect(screen.getByText(/Typed amounts and Max retain a 70% LTV buffer/)).toBeInTheDocument();
  });
  it("states the per-event lender loss on Lend", async () => {
    renderMarket();
    await choose("Lend USDT");
    expect(await screen.findByRole("note", {name: "Lender loss disclosure"})).toHaveTextContent("Corrovera measured that a borrower who borrows at this market's 86% line before such a fall, then liquidates their own position, leaves lenders about 1,489 USDT of bad debt for every 25,000 USDT lent at the first fall, and about 5,644 USDT for a single 30.5% fall.");
    expect(lenderLossDisclosure()).toContain("1,489 USDT");
    expect(screen.queryByRole("note", {name: "Coupon-step disclosure"})).toBeNull();
  });
});

describe("what the page says and sends while the price is not live (W-D3, BP-W2-04)", () => {
  it("disables Lend with the state's reason, lists the exits, and keeps repaying open", async () => {
    h.oracle = frozen();
    renderMarket();
    expect(await screen.findByRole("alert")).toHaveTextContent("You can still repay, add collateral and withdraw lent USDT, subject to liquidity. New lending and borrowing are closed on this page.");
    expect(screen.getByRole("alert")).toHaveTextContent(/at full utilisation a position at 80% LTV passes the 86% limit after between about 3 and 24 days/);
    await choose("Lend USDT"); await type("1", "USDT");
    fireEvent.click(screen.getByRole("checkbox"));
    expect(actionButton("Approve USDT")).toBeDisabled();
    expect(screen.getByText(/New lending is closed on this page until a live price returns/)).toBeInTheDocument();
  });
});

describe("the action the button names is the action sent (Corrovera BP-W2-10 (3), (4))", () => {
  it("stops before the wallet when the approval state changed since the button was labelled", async () => {
    renderMarket();
    await choose("Add sUSDfr collateral");
    await type("2.5");
    acknowledgeAll();
    const approve = await screen.findByRole("button", {name: "Approve sUSDfr"});
    h.allowance = 10n ** 30n;
    fireEvent.click(approve);
    expect(await screen.findByText("The approval state changed; check the button and try again.")).toBeInTheDocument();
    expect(h.run).not.toHaveBeenCalled();
  });
  it("links to buying only in a build where BNB Chain buying exists", async () => {
    renderMarket();
    await screen.findByText(/How this market works/);
    expect(screen.queryByRole("link", {name: /Buy sUSDfr on BNB Chain/})).toBeNull();
    cleanup();
    vi.stubEnv("NEXT_PUBLIC_CROSS_CHAIN_BUY", "true"); vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    renderMarket();
    expect(await screen.findByRole("link", {name: /Buy sUSDfr on BNB Chain/})).toBeInTheDocument();
  });
  it("shows fixed text for a time no Date can show (BP-W1-08)", () => {
    expect(iso(8_640_000_000_001n)).toBe("a time this page cannot show");
    expect(iso(-1n)).toBe("a time this page cannot show");
    expect(iso(0n)).toBe("1970-01-01 00:00:00 UTC");
  });
});
