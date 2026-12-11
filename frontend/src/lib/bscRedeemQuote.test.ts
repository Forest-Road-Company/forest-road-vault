import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {decodeAbiParameters, type Hex} from "viem";
import {BSC_HEAD, COMPOSER, ENFORCED_300K, ENFORCED_400K, ENFORCED_LIVE, ETH_HEAD, MIN_RETURN_CREDIT, NOW, OWNER, QUEUE_MINIMUM, healthyChains} from "@/test/fixtures/bscRedeem";
import {REDEEM, REDEEM_COMPOSER_BINDINGS as B, REDEEM_FREEZE_READS, floorUsdt, returnFunding} from "./bscRedeem";
import {bridgeJson} from "./bscBuyQuote";
import {RedeemRefusal, assertQuoteLive, assertRedeemQuote, clearComposerVerificationCache, parseRedeemInput, parseRedeemQuote, prepareRedeemQuote, returnOptions,
  verifyComposer, type RedeemInput} from "./bscRedeemQuote";

const input = (over: Partial<RedeemInput> = {}): RedeemInput => ({account: OWNER, amount: 10n * 10n ** 18n + 5n, floor: 990_000_000_000_000_000n, swapBps: 50n, bridgeBps: 50n, ...over});
beforeEach(() => {vi.spyOn(Date, "now").mockReturnValue(NOW); clearComposerVerificationCache();});
afterEach(() => vi.restoreAllMocks());

describe("redemption quote preparation", () => {
  it("prices 1:1 on BNB Chain from the live chain state and binds the exact transaction", async () => {
    const {config, eth, bsc} = healthyChains();
    const q = await prepareRedeemQuote(config, input(), eth, bsc, () => NOW);
    expect(q.amount).toBe(10n * 10n ** 18n);
    expect(q.dustRemainder).toBe(5n);
    expect(q.ethereumShares).toBe(10n * 10n ** 24n);
    expect(q.estimatedClaim).toBe(104n * 10n ** 17n);
    expect(q.parUsdc).toBe(10_400_000n);
    expect(q.parUsdt).toBe(10_407_280n);
    expect(q.parReceipt).toBe(10_386_465n);
    expect(q.minimumReceipt).toBe(floorUsdt(q.estimatedClaim, q.floor));
    expect(q.parMeetsFloor).toBe(true);
    expect(q.parPrice).toBe(998_698_557_692_307_692n);
    // The live enforced SEND_AND_CALL entry carries the gas and 0.001 ETH: the site adds no options of its own (W-D1).
    expect(q.version).toBe(3);
    expect(q.optionsMode).toBe("enforced");
    expect(q.enforcedOptions).toBe(ENFORCED_LIVE);
    expect(q.minReturnCredit).toBe(MIN_RETURN_CREDIT);
    expect(returnFunding(4n * 10n ** 14n) < MIN_RETURN_CREDIT).toBe(true);
    expect(q.composeValueWei).toBe(MIN_RETURN_CREDIT);
    expect(q.send.extraOptions).toBe("0x");
    expect(bsc.calls.find(c => c.name === "enforcedOptions")).toMatchObject({at: config.bindings.oft, args: [30101, 2], block: BSC_HEAD});
    // The BNB fee is quoted on the send exactly as it leaves: no options of the site's own.
    expect(bsc.calls.filter(c => c.name === "quoteSend").every(c => (c.args[0] as {extraOptions: Hex}).extraOptions === "0x")).toBe(true);
    expect(q.nativeFee).toBe(3n * 10n ** 15n);
    expect(decodeAbiParameters([{type: "uint256"}, {type: "uint256"}, {type: "uint256"}], q.send.composeMsg)).toEqual([50n, 50n, 990_000_000_000_000_000n]);
    // The composer's own return options were quoted, and USDC to USDT used the reviewed 0.01% pool.
    expect(eth.calls.find(c => c.name === "quoteSend")!.args[0]).toMatchObject({dstEid: 30102, extraOptions: returnOptions()});
    expect(eth.calls.find(c => c.name === "quoteExactInputSingle")!.args[0]).toEqual({tokenIn: B.usdc, tokenOut: B.usdt, amountIn: 10_400_000n, fee: 100, sqrtPriceLimitX96: 0n});
    expect(returnOptions()).toBe(`0x000301001101${(450_000).toString(16).padStart(32, "0")}`);
    // BP-RC-01, BA-E1-01 and BA-E1-04: the queue's minimum, Stargate's USDT credit and the settlement freeze, at e.number.
    expect(q.queueMinimum).toBe(QUEUE_MINIMUM);
    expect(eth.calls.find(c => c.name === "minRedemptionValue")).toMatchObject({at: B.queue, block: ETH_HEAD});
    expect(q.returnCredit).toBe(10n ** 15n);
    expect(q.settlement).toEqual({state: "open", reserveLossLocked: false, pastDueWei: null});
    expect(eth.storageCalls).toEqual([{at: B.queue, slot: REDEEM_FREEZE_READS.implementationSlot}]);
  });
  it("refuses until the bridge enforces options a redemption needs, with copy that says so (W-D1)", async () => {
    for (const enforced of ["0x", ENFORCED_400K, ENFORCED_300K] as Hex[]) {
      await refusal(({bsc, config}) => bsc.set(config.bindings.oft, "enforcedOptions", enforced),
        /^The bridge on BNB Chain does not yet carry the delivery gas and ETH credit a redemption needs, so nothing was prepared\.$/);
    }
  });
  it("refuses when the enforced options cannot be read, or are not understood, rather than guess", async () => {
    await refusal(({bsc, config}) => bsc.set(config.bindings.oft, "enforcedOptions", new Error("provider failure https://bsc.invalid/key")), /delivery options on BNB Chain could not be read/);
    await refusal(({bsc, config}) => bsc.set(config.bindings.oft, "enforcedOptions", "0x0001"), /not in a form this page recognises/);
  });
  it("refuses a composer whose minimum credit or queue gas floor differs from the reviewed contract", async () => {
    await refusal(({eth}) => eth.set(COMPOSER, "minReturnCredit", 0n), /wiring differs/);
    await refusal(({eth}) => eth.set(COMPOSER, "minReturnCredit", REDEEM.minReturnCreditUpperBound + 1n), /wiring differs/);
    await refusal(({eth}) => eth.set(COMPOSER, "MIN_QUEUE_GAS", 1_000_000n), /wiring differs/);
  });
  it("reports when 1:1 would miss the owner's floor today", async () => {
    const {config, eth, bsc} = healthyChains();
    eth.set(B.quoter, "quoteExactInputSingle", (a: readonly unknown[]) => [(a[0] as {amountIn: bigint}).amountIn * 9_950n / 10_000n, 0n, 0, 0n]);
    const q = await prepareRedeemQuote(config, input({floor: REDEEM.maxFloor}), eth, bsc, () => NOW);
    expect(q.parMeetsFloor).toBe(false);
    expect(q.parPrice < REDEEM.maxFloor).toBe(true);
  });
  const refusal = async (mutate: (c: ReturnType<typeof healthyChains>) => void, message: RegExp, over: Partial<RedeemInput> = {}) => {
    clearComposerVerificationCache();
    const c = healthyChains(); mutate(c);
    const p = prepareRedeemQuote(c.config, input(over), c.eth, c.bsc, () => NOW);
    await expect(p).rejects.toBeInstanceOf(RedeemRefusal);
    await expect(p).rejects.toThrow(message);
  };
  it("refuses an owner who is not KYC-verified, before anything is sent", () => refusal(({eth}) => eth.set(B.compliance, "isAllowed", (a: readonly unknown[]) => (a[0] as string).toLowerCase() !== OWNER.toLowerCase()), /not KYC-verified on Ethereum/));
  it("refuses when the composer itself is not allowed", () => refusal(({eth}) => eth.set(B.compliance, "isAllowed", (a: readonly unknown[]) => (a[0] as string).toLowerCase() !== COMPOSER.toLowerCase()), /redemption contract is not yet allowed/));
  it("refuses a compliance hold on either chain", async () => {
    await refusal(({eth}) => eth.set(B.compliance, "isJurisdictionBlocked", true), /compliance hold/);
    await refusal(({bsc, config}) => bsc.set(config.bindings.oft, "isBlocked", true), /compliance hold/);
  });
  it("refuses while the composer, adapter, OFT, Ethereum queue or vault is paused, or when accrual is stale (H-5)", async () => {
    await refusal(({eth}) => eth.set(COMPOSER, "paused", true), /redemption is paused/);
    await refusal(({eth, config}) => eth.set(config.bindings.adapter, "paused", true), /bridge is paused/);
    await refusal(({bsc, config}) => bsc.set(config.bindings.oft, "paused", true), /bridge is paused/);
    await refusal(({eth}) => eth.set(B.queue, "paused", true), /redemption queue is paused/);
    await refusal(({eth}) => eth.set(B.vault, "paused", true), /sUSDfr transfers are paused/);
    await refusal(({eth}) => eth.set(REDEEM_FREEZE_READS.reserves, "requireAccrualFresh", new Error("execution reverted: AccrualNotFresh")), /AccrualNotFresh/);
    // A transport failure on requireAccrualFresh must NOT be mislabelled as AccrualNotFresh.
    const t = healthyChains(); t.eth.set(REDEEM_FREEZE_READS.reserves, "requireAccrualFresh", new Error("provider down"));
    await expect(prepareRedeemQuote(t.config, input(), t.eth, t.bsc, () => NOW)).rejects.toThrow(/provider down/);
  });
  it("refuses a composer whose code or wiring differs from the reviewed deployment", async () => {
    await refusal(({eth}) => eth.codes.set(COMPOSER.toLowerCase(), "0x60016001"), /code changed/);
    await refusal(({eth}) => eth.set(COMPOSER, "minUsdtPerUsdfrFloor", 900_000_000_000_000_000n), /wiring differs/);
    await refusal(({eth}) => eth.set(COMPOSER, "quoter", "0x0000000000000000000000000000000000000001"), /wiring differs/);
    await refusal(({eth}) => eth.set(COMPOSER, "PAR_EXCLUSIVITY", 3_600n), /wiring differs/);
  });
  it("refuses a smart-contract or delegated wallet on BNB Chain (review I-06)", () => refusal(({bsc}) => bsc.codes.set(OWNER.toLowerCase(), "0xef0100aa"), /standard wallets only/));
  it("refuses more than the balance, more than the hourly bridge limit, and a stale head", async () => {
    await refusal(({bsc, config}) => bsc.set(config.bindings.oft, "balanceOf", 10n ** 18n), /balance on BNB Chain is below/);
    await refusal(({bsc, config}) => bsc.set(config.bindings.oft, "outboundCapacity", [0n, 9_999_999n]), /hourly limit/);
    await refusal(({eth, config}) => eth.set(config.bindings.adapter, "inboundCapacity", [0n, 1n]), /hourly limit/);
    await refusal(({eth}) => {eth.head = {...eth.head, timestamp: eth.head.timestamp - 91n};}, /stale/);
  });
  it("refuses a reorganised quote block", () => refusal(({bsc}) => {bsc.reorg = true;}, /block changed/));
  it("refuses changed share bridge code, changed peers, a future head and an Ethereum reorganisation (lens W1 S1 to S4)", async () => {
    await refusal(({eth, config}) => eth.codes.set(config.bindings.adapter.toLowerCase(), "0x60016001"), /share bridge's code changed/);
    await refusal(({bsc, config}) => bsc.codes.set(config.bindings.oft.toLowerCase(), "0x60016001"), /share bridge's code changed/);
    await refusal(({bsc, config}) => bsc.set(config.bindings.oft, "peers", `0x${"ab".repeat(32)}`), /peers changed/);
    await refusal(({eth, config}) => eth.set(config.bindings.adapter, "peers", `0x${"ab".repeat(32)}`), /peers changed/);
    await refusal(({bsc}) => {bsc.head = {...bsc.head, timestamp: bsc.head.timestamp + 16n};}, /in the future/);
    await refusal(({eth}) => {eth.reorg = true;}, /block changed/);
  });
  it("refuses a bridge that cannot carry the whole amount, and a fee in another token or of zero (lens W1 S5, S6)", async () => {
    await refusal(({bsc, config}) => bsc.set(config.bindings.oft, "quoteOFT", (a: readonly unknown[]) => {const p = a[0] as {amountLD: bigint}; return [{minAmountLD: 0n, maxAmountLD: 10n ** 25n}, [], {amountSentLD: p.amountLD, amountReceivedLD: p.amountLD - 1n}];}), /cannot carry the whole amount/);
    await refusal(({bsc, config}) => bsc.set(config.bindings.oft, "quoteOFT", (a: readonly unknown[]) => {const p = a[0] as {amountLD: bigint}; return [{minAmountLD: 0n, maxAmountLD: p.amountLD - 1n}, [], {amountSentLD: p.amountLD, amountReceivedLD: p.amountLD}];}), /cannot carry the whole amount/);
    await refusal(({bsc, config}) => bsc.set(config.bindings.oft, "quoteSend", {nativeFee: 3n * 10n ** 15n, lzTokenFee: 1n}), /native-only bridge fee/);
    await refusal(({bsc, config}) => bsc.set(config.bindings.oft, "quoteSend", {nativeFee: 0n, lzTokenFee: 0n}), /native-only bridge fee/);
  });
  it("refuses a composer wired to another queue, endpoint or BNB Chain id (lens W1 S7, S9, S10)", async () => {
    await refusal(({eth}) => eth.set(COMPOSER, "queue", "0x0000000000000000000000000000000000000001"), /wiring differs/);
    await refusal(({eth}) => eth.set(COMPOSER, "endpoint", "0x0000000000000000000000000000000000000001"), /wiring differs/);
    await refusal(({eth}) => eth.set(COMPOSER, "bscEid", 30_110), /wiring differs/);
  });
  it("refuses a claim below the queue's minimum with a 1% cushion, and accepts exactly that (Corrovera BP-RC-01)", async () => {
    // A claim of exactly 1.01 x the minimum passes; one wei less refuses with the named figures.
    const at = (claim: bigint) => (c: ReturnType<typeof healthyChains>) => {c.eth.set(B.vault, "previewRedeem", claim); c.eth.set(B.queue, "minRedemptionValue", 10n * 10n ** 18n);};
    const c = healthyChains(); at(101n * 10n ** 17n)(c);
    expect((await prepareRedeemQuote(c.config, input(), c.eth, c.bsc, () => NOW)).queueMinimum).toBe(10n * 10n ** 18n);
    await refusal(at(101n * 10n ** 17n - 1n), /^The redemption queue admits requests worth at least 10 USDfr\. This one is worth about 10\.099999999999999999 USDfr\. Redeem a larger amount\.$/);
    // Refused before any Stargate read: the minimum is checked where the claim is known, not only at the final guard.
    const early = healthyChains(); at(101n * 10n ** 17n - 1n)(early);
    await expect(prepareRedeemQuote(early.config, input(), early.eth, early.bsc, () => NOW)).rejects.toThrow(/admits requests worth at least/);
    expect(early.eth.calls.filter(c => c.at.toLowerCase() === B.usdtPool.toLowerCase() || c.name === "quoteExactInputSingle")).toEqual([]);
    // A failed read fails the quote like every read in its batch; the route answers its fixed copy, never this text.
    const f = healthyChains(); f.eth.set(B.queue, "minRedemptionValue", new Error("provider down"));
    await expect(prepareRedeemQuote(f.config, input(), f.eth, f.bsc, () => NOW)).rejects.toThrow(/provider down/);
  });
  it("names Stargate's USDT credit when 1:1 needs more of it, and accepts exactly the credit (Corrovera BA-E1-01)", async () => {
    // 1:1 needs 10,407,280 USDT units (6 decimals).
    const credit = (max: bigint) => ({eth}: ReturnType<typeof healthyChains>) => eth.set(B.usdtPool, "quoteOFT", (a: readonly unknown[]) => {
      const p = a[0] as {amountLD: bigint}; return [{minAmountLD: 0n, maxAmountLD: max}, [], {amountSentLD: p.amountLD, amountReceivedLD: p.amountLD * 9_980n / 10_000n}];});
    const c = healthyChains(); credit(10_407_280n)(c);
    expect((await prepareRedeemQuote(c.config, input(), c.eth, c.bsc, () => NOW)).returnCredit).toBe(10_407_280n);
    await refusal(credit(10_407_279n), /^Stargate can send at most 10\.407279 USDT to BNB Chain right now, and this redemption needs about 10\.40728 USDT at 1:1\. Redeem a smaller amount or try again later; the limit usually recovers within hours\.$/);
    // Refused before the return fee is quoted.
    const short = healthyChains(); credit(10_407_279n)(short);
    await expect(prepareRedeemQuote(short.config, input(), short.eth, short.bsc, () => NOW)).rejects.toThrow(/Stargate can send at most/);
    expect(short.eth.calls.filter(c => c.name === "quoteSend")).toEqual([]);
  });
  it("attaches the queue settlement freeze, and refuses when it cannot be read (Corrovera BA-E1-04)", async () => {
    const c = healthyChains(); c.eth.set(REDEEM_FREEZE_READS.reserves, "reserveLossExitsLocked", true);
    expect((await prepareRedeemQuote(c.config, input(), c.eth, c.bsc, () => NOW)).settlement).toEqual({state: "frozen", reserveLossLocked: true, pastDueWei: null});
    const u = healthyChains(); u.eth.words.set(`${B.queue.toLowerCase()}:${REDEEM_FREEZE_READS.implementationSlot}`, `0x${"0".repeat(24)}${"ab".repeat(20)}`);
    expect((await prepareRedeemQuote(u.config, input(), u.eth, u.bsc, () => NOW)).settlement).toEqual({state: "unknown", reserveLossLocked: false, pastDueWei: null});
    await refusal(({eth}) => eth.set(REDEEM_FREEZE_READS.reserves, "reserveLossExitsLocked", new Error("down")), /Whether queue settlement on Ethereum is frozen could not be read/);
    await refusal(({eth}) => eth.words.set(`${B.queue.toLowerCase()}:${REDEEM_FREEZE_READS.implementationSlot}`, new Error("down")), /Whether queue settlement on Ethereum is frozen could not be read/);
  });
  it("refuses a KYC-refused wallet after the first batch, with no code, composer view or Stargate read (Corrovera BP-W2-08, AE-W-12)", async () => {
    const c = healthyChains();
    c.eth.set(B.compliance, "isAllowed", (a: readonly unknown[]) => (a[0] as string).toLowerCase() !== OWNER.toLowerCase());
    await expect(prepareRedeemQuote(c.config, input(), c.eth, c.bsc, () => NOW)).rejects.toThrow(/not KYC-verified on Ethereum/);
    expect(c.eth.codeCalls).toEqual([]);
    expect(c.bsc.codeCalls).toEqual([]);
    expect(c.eth.calls.filter(x => x.at.toLowerCase() === COMPOSER.toLowerCase()).map(x => x.name)).toEqual(["paused"]);
    expect([...c.eth.calls, ...c.bsc.calls].filter(x => x.name === "quoteOFT" || x.name === "quoteSend" || x.name === "quoteExactInputSingle")).toEqual([]);
    expect(c.eth.calls.map(x => x.name).sort()).toEqual(["isAllowed", "isJurisdictionBlocked", "paused", "paused"]);
    expect(c.bsc.calls.map(x => x.name).sort()).toEqual(["isBlocked", "paused"]);
  });
  it("refuses an input outside the composer's terms before any read", () => {
    expect(() => parseRedeemInput({account: OWNER, amount: "1000000000000000000", floor: "996000000000000000", swapBps: "50", bridgeBps: "50"})).toThrow(/0.95 and 0.995/);
    expect(() => parseRedeemInput({account: OWNER, amount: "999999999999", floor: "990000000000000000", swapBps: "50", bridgeBps: "50"})).toThrow(/precision/);
    expect(() => parseRedeemInput({account: OWNER, amount: "1000000000000000000", floor: "990000000000000000", swapBps: "301", bridgeBps: "50"})).toThrow(RedeemRefusal);
  });
});

describe("the browser re-derives the exact transaction", () => {
  it("refuses a send to the composer without the redemption payload (FA-X3-04)", async () => {
    const {config, eth, bsc} = healthyChains();
    const q = await prepareRedeemQuote(config, input(), eth, bsc, () => NOW);
    const wire = JSON.parse(bridgeJson(q));
    wire.send.composeMsg = "0x";
    expect(() => parseRedeemQuote(wire, COMPOSER, input(), NOW)).toThrow(/without a redemption request/);
    expect(() => assertRedeemQuote({...q, send: {...q.send, composeMsg: "0x"}}, COMPOSER, input())).toThrow(RedeemRefusal);
  });
  it("round-trips the wire format and accepts it while current", async () => {
    const {config, eth, bsc} = healthyChains();
    const q = await prepareRedeemQuote(config, input(), eth, bsc, () => NOW);
    const parsed = parseRedeemQuote(JSON.parse(bridgeJson(q)), COMPOSER, input(), NOW + 1_000, NOW + 1_000);
    expect(parsed).toEqual({...q, validUntil: NOW + 1_000 + REDEEM.quoteLifetimeMs});
  });
  it("refuses an altered compose message, recipient, funding or amount", async () => {
    const {config, eth, bsc} = healthyChains();
    const q = await prepareRedeemQuote(config, input(), eth, bsc, () => NOW);
    const wire = () => JSON.parse(bridgeJson(q));
    const tampered = (f: (w: Record<string, Record<string, unknown>>) => void) => {const w = wire(); f(w); return w;};
    expect(() => parseRedeemQuote(tampered(w => {w.send.composeMsg = (w.send.composeMsg as Hex).replace(/.$/, "1");}), COMPOSER, input(), NOW)).toThrow(/does not match/);
    expect(() => parseRedeemQuote(tampered(w => {w.send.to = `0x${"00".repeat(12)}${"de".repeat(20)}`;}), COMPOSER, input(), NOW)).toThrow(/does not match/);
    expect(() => parseRedeemQuote(tampered(w => {(w as Record<string, unknown>).composeValueWei = "1";}), COMPOSER, input(), NOW)).toThrow(/does not match/);
    // The options are re-derived from the quote's own reads: a claimed mode, enforced bytes or credit must agree.
    expect(() => parseRedeemQuote(tampered(w => {(w as Record<string, unknown>).optionsMode = "own";}), COMPOSER, input(), NOW)).toThrow(/Invalid redemption quote/);
    // The server checks its own quote with assertRedeemQuote directly, without the wire parser's shape check.
    expect(() => assertRedeemQuote({...q, optionsMode: "own" as never}, COMPOSER, input())).toThrow(/does not match/);
    expect(() => parseRedeemQuote(tampered(w => {(w as Record<string, unknown>).enforcedOptions = ENFORCED_400K;}), COMPOSER, input(), NOW)).toThrow(/does not yet carry the delivery gas/);
    expect(() => parseRedeemQuote(tampered(w => {(w as Record<string, unknown>).minReturnCredit = "1";}), COMPOSER, input(), NOW)).toThrow(/outside its own bounds/);
    expect(() => parseRedeemQuote(tampered(w => {(w as Record<string, unknown>).version = 2;}), COMPOSER, input(), NOW)).toThrow(/Invalid redemption quote/);
    expect(() => parseRedeemQuote(wire(), COMPOSER, input({amount: 11n * 10n ** 18n}), NOW)).toThrow(/changed/);
    expect(() => parseRedeemQuote(wire(), "0x1234567890123456789012345678901234567890", input(), NOW)).toThrow(/changed/);
  });
  it("refuses a zero BNB fee, another options string or another minimum in the wire quote (lens W1 B3, B8, B9)", async () => {
    const {config, eth, bsc} = healthyChains();
    const q = await prepareRedeemQuote(config, input(), eth, bsc, () => NOW);
    const w = () => JSON.parse(bridgeJson(q)) as Record<string, Record<string, unknown>>;
    const fee = w(); (fee as Record<string, unknown>).nativeFee = "0";
    expect(() => parseRedeemQuote(fee, COMPOSER, input(), NOW)).toThrow(/does not match/);
    const options = w(); options.send.extraOptions = ENFORCED_LIVE;
    expect(() => parseRedeemQuote(options, COMPOSER, input(), NOW)).toThrow(/does not match/);
    const minimum = w(); minimum.send.minAmountLD = (q.send.minAmountLD - 1n).toString();
    expect(() => parseRedeemQuote(minimum, COMPOSER, input(), NOW)).toThrow(/does not match/);
  });
  it("re-checks the compose value bounds itself: at twice the minimum credit it passes, one wei above it refuses (BP-W1-02)", async () => {
    const twice = `0x00030100110100000000000000000000000000061a80010023030000000000000000000000000000002dc6c0${(2n * MIN_RETURN_CREDIT).toString(16).padStart(32, "0")}` as Hex;
    const over = `0x00030100110100000000000000000000000000061a80010023030000000000000000000000000000002dc6c0${(2n * MIN_RETURN_CREDIT + 1n).toString(16).padStart(32, "0")}` as Hex;
    const c = healthyChains(); c.bsc.set(c.config.bindings.oft, "enforcedOptions", twice);
    const q = await prepareRedeemQuote(c.config, input(), c.eth, c.bsc, () => NOW);
    expect(q.composeValueWei).toBe(2n * MIN_RETURN_CREDIT);
    const w = JSON.parse(bridgeJson(q)); w.enforcedOptions = over; w.composeValueWei = (2n * MIN_RETURN_CREDIT + 1n).toString();
    expect(() => parseRedeemQuote(w, COMPOSER, input(), NOW)).toThrow(/does not yet carry the delivery gas/);
  });
  it("refuses a claim below its own stated queue minimum, a parUsdt above its own credit, and a missing or malformed settlement", async () => {
    const {config, eth, bsc} = healthyChains();
    const q = await prepareRedeemQuote(config, input(), eth, bsc, () => NOW);
    const w = () => JSON.parse(bridgeJson(q)) as Record<string, unknown>;
    const minimum = w(); minimum.queueMinimum = (q.estimatedClaim * 100n / 101n + 1n).toString();
    expect(() => parseRedeemQuote(minimum, COMPOSER, input(), NOW)).toThrow(/admits requests worth at least/);
    const credit = w(); credit.returnCredit = (q.parUsdt - 1n).toString();
    expect(() => parseRedeemQuote(credit, COMPOSER, input(), NOW)).toThrow(/Stargate can send at most/);
    for (const settlement of [undefined, null, {state: "melted", reserveLossLocked: false, pastDueWei: null}, {state: "open", reserveLossLocked: true, pastDueWei: null},
      {state: "unread"}, {state: "open", reserveLossLocked: "no", pastDueWei: null}, {state: "frozen", reserveLossLocked: false, pastDueWei: "0"}]) {
      const x = w(); x.settlement = settlement;
      expect(() => parseRedeemQuote(x, COMPOSER, input(), NOW)).toThrow(/Invalid redemption quote/);
    }
    const unknown = w(); unknown.settlement = {state: "unknown", reserveLossLocked: false, pastDueWei: null};
    expect(parseRedeemQuote(unknown, COMPOSER, input(), NOW).settlement.state).toBe("unknown");
    const server = w(); server.validUntil = NOW + 10_000_000;
    expect(() => parseRedeemQuote(server, COMPOSER, input(), NOW)).toThrow(/Invalid redemption quote/);
  });
});

describe("liveness on the browser's own clock (Corrovera BP-W1-10)", () => {
  it("accepts a quote from a server whose clock disagrees with the browser's, for the lifetime from the browser's request", async () => {
    // The server stamps its quote at NOW. A browser 5 seconds slow asked at NOW - 5,000 and got the answer 2 seconds later;
    // a browser 30 seconds fast asked at NOW + 30,000.
    const {config, eth, bsc} = healthyChains();
    const q = await prepareRedeemQuote(config, input(), eth, bsc, () => NOW);
    for (const requestedAt of [NOW - 5_000, NOW + 30_000]) {
      const parsed = parseRedeemQuote(JSON.parse(bridgeJson(q)), COMPOSER, input(), requestedAt, requestedAt + 2_000);
      expect(parsed.validUntil).toBe(requestedAt + 30_000);
      expect(() => assertQuoteLive(parsed.validUntil, requestedAt + 29_999)).not.toThrow();
      expect(() => assertQuoteLive(parsed.validUntil, requestedAt + 30_000)).toThrow(/expired/);
    }
  });
  it("refuses a response that arrives after the browser's lifetime, and a missing validUntil", async () => {
    const {config, eth, bsc} = healthyChains();
    const q = await prepareRedeemQuote(config, input(), eth, bsc, () => NOW);
    expect(() => parseRedeemQuote(JSON.parse(bridgeJson(q)), COMPOSER, input(), NOW, NOW + 30_000)).toThrow(/expired/);
    expect(() => assertQuoteLive(undefined, NOW)).toThrow(/expired/);
    // The shape of the server's own stamps still has to hold: exactly one lifetime apart.
    expect(() => assertRedeemQuote({...q, expiresAt: q.expiresAt + 1}, COMPOSER, input())).toThrow(/expired/);
  });
  it("still checks the server's own clock on the server", async () => {
    const {config, eth, bsc} = healthyChains();
    let t = NOW;
    const clock = () => {const v = t; t += 29_999; return v;};
    await expect(prepareRedeemQuote(config, input(), eth, bsc, clock)).rejects.toThrow(/took too long/);
  });
});

describe("the composer verification cache (AE-W-23, optional item 3.21)", () => {
  it("serves a second verification from one code read and no view reads", async () => {
    const {config, eth} = healthyChains();
    expect(await verifyComposer(eth, COMPOSER, config.redeem.composerCodeHash, config.bindings, 1_000n)).toEqual({minReturnCredit: MIN_RETURN_CREDIT});
    const views = eth.calls.length;
    expect(views).toBe(19);
    eth.codeCalls.length = 0;
    expect(await verifyComposer(eth, COMPOSER, config.redeem.composerCodeHash, config.bindings, 1_000n)).toEqual({minReturnCredit: MIN_RETURN_CREDIT});
    expect(eth.codeCalls).toEqual([COMPOSER]);
    expect(eth.calls.length).toBe(views);
  });
  it("never serves changed code from the cache, and keys by composer as well as code", async () => {
    const {config, eth} = healthyChains();
    await verifyComposer(eth, COMPOSER, config.redeem.composerCodeHash, config.bindings, 1_000n);
    eth.codes.set(COMPOSER.toLowerCase(), "0x60016001");
    await expect(verifyComposer(eth, COMPOSER, config.redeem.composerCodeHash, config.bindings, 1_000n)).rejects.toThrow(/code changed/);
    // Another address with the same code is verified in full, and refused here because its views differ.
    const other = "0x00000000000000000000000000000000000c0c0c" as const;
    eth.codes.set(other, "0x6002600055");
    await expect(verifyComposer(eth, other, config.redeem.composerCodeHash, config.bindings, 1_000n)).rejects.toThrow(/Unexpected read/);
  });
});
