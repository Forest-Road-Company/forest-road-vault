import {describe, expect, it} from "vitest";
import {ContractFunctionRevertedError, concatHex, decodeAbiParameters, encodeErrorResult, numberToHex, padHex, type Address, type Hex} from "viem";
import {BRIDGE, plainSend, recipientWord} from "./bscBridge";
import {OptionsNotEnforced, PHASE_COPY, REDEEM, REDEEM_ERRORS_ABI, REDEEM_WRITE_ABI, UnrecognisedOptions, assertComposerRecipient, assertTerms, bscUsdt, decodeRedeemWriteError, decodeRequest,
  enforcedOptionsSuffice, ethereumShares, executorOptionTotals, floorAboveParToday, floorUsdt, formatFloor, isRedeemPayload, openToAnyoneAt, parAdvice, parseFloor,
  pricePerUsdfr, redeemOptionsFor, redeemPayload, redeemPhase, redeemSendParam, redeemableShares, returnFunding, utc, type RedeemOptions, type RedeemRequest, type RedeemView} from "./bscRedeem";
import {ENFORCED_300K, ENFORCED_400K, ENFORCED_LIVE, MIN_RETURN_CREDIT} from "@/test/fixtures/bscRedeem";

const COMPOSER = "0x00000000000000000000000000000000c0c0c0c0" as Address;
const OWNER = "0x9999999999999999999999999999999999999999" as Address;
const ZERO32 = `0x${"0".repeat(64)}` as Hex;

describe("minimum price (floor) input", () => {
  it.each([["0.95", 950_000_000_000_000_000n], ["0.99", 990_000_000_000_000_000n], [".995", 995_000_000_000_000_000n], ["0.987654", 987_654_000_000_000_000n]])(
    "accepts %s inside [0.95, 0.995]", (text, value) => expect(parseFloor(text)).toBe(value));
  it.each(["0.949999", "0.995001", "0.996", "1", "1.0", "0.9876543", "", "abc", "-0.99", "0.99e1"])("refuses %s", text => expect(parseFloor(text)).toBeNull());
  it("formats without trailing zeros", () => {
    expect(formatFloor(990_000_000_000_000_000n)).toBe("0.99");
    expect(formatFloor(995_000_000_000_000_000n)).toBe("0.995");
    expect(formatFloor(998_712_345_678_000_000n)).toBe("0.998712");
  });
  it("enforces the composer's own bounds on every term", () => {
    expect(() => assertTerms({swapBps: 301n, bridgeBps: 0n, floor: REDEEM.minFloor})).toThrow(/between 0% and 3%/);
    expect(() => assertTerms({swapBps: 0n, bridgeBps: 301n, floor: REDEEM.minFloor})).toThrow(/between 0% and 3%/);
    expect(() => assertTerms({swapBps: 0n, bridgeBps: 0n, floor: REDEEM.minFloor - 1n})).toThrow(/0.95 and 0.995/);
    expect(() => assertTerms({swapBps: 0n, bridgeBps: 0n, floor: REDEEM.maxFloor + 1n})).toThrow(/0.95 and 0.995/);
    expect(() => assertTerms({swapBps: 300n, bridgeBps: 300n, floor: REDEEM.maxFloor})).not.toThrow();
  });
});

describe("compose payload and send parameters", () => {
  it("is exactly abi.encode(uint256 swapBps, uint256 bridgeBps, uint256 minUsdtPerUsdfr): 96 bytes in that order", () => {
    const payload = redeemPayload({swapBps: 50n, bridgeBps: 20n, floor: 990_000_000_000_000_000n});
    expect((payload.length - 2) / 2).toBe(96);
    expect(payload).toBe(concatHex([padHex(numberToHex(50)), padHex(numberToHex(20)), padHex(numberToHex(990_000_000_000_000_000n))]));
    expect(decodeAbiParameters([{type: "uint256"}, {type: "uint256"}, {type: "uint256"}], payload)).toEqual([50n, 20n, 990_000_000_000_000_000n]);
  });
  it("never encodes a payload the composer would hold at intake", () => {
    expect(() => redeemPayload({swapBps: 50n, bridgeBps: 50n, floor: REDEEM.maxFloor + 1n})).toThrow();
  });
  it("sends the dust-free amount to the composer with the owner's terms and no options of its own (W-D1)", () => {
    const p = redeemSendParam(COMPOSER, 1_234_567_890_123_456_789n, {swapBps: 50n, bridgeBps: 50n, floor: REDEEM.minFloor}, {mode: "enforced", composeValueWei: MIN_RETURN_CREDIT});
    expect(p.dstEid).toBe(30101);
    expect(p.to.toLowerCase()).toBe(padHex(COMPOSER).toLowerCase());
    // Six shared decimals: 1e-6 sUSDfr, that is 1e12 base units of the 18-decimal OFT.
    expect(p.amountLD).toBe(1_234_567_000_000_000_000n);
    expect(p.minAmountLD).toBe(p.amountLD);
    expect(p.oftCmd).toBe("0x");
    expect(p.extraOptions).toBe("0x");
    // No other mode exists: a redemption never carries options of the site's own.
    expect(() => redeemSendParam(COMPOSER, 10n ** 18n, {swapBps: 50n, bridgeBps: 50n, floor: REDEEM.minFloor}, {mode: "own", composeValueWei: 7n} as unknown as RedeemOptions)).toThrow(UnrecognisedOptions);
  });
  it("adds no options of its own when the enforced ones suffice", () => {
    const p = redeemSendParam(COMPOSER, 10n ** 18n, {swapBps: 50n, bridgeBps: 50n, floor: REDEEM.minFloor}, {mode: "enforced", composeValueWei: MIN_RETURN_CREDIT});
    expect(p.extraOptions).toBe("0x");
    expect(isRedeemPayload(p.composeMsg)).toBe(true);
  });
  it("removes sub-precision dust and refuses an amount with nothing bridgeable", () => {
    expect(redeemableShares(10n ** 12n + 1n)).toBe(10n ** 12n);
    expect(() => redeemableShares(10n ** 12n - 1n)).toThrow(/bridge precision/);
    expect(() => redeemableShares(0n)).toThrow(/greater than zero/);
    expect(ethereumShares(10n ** 18n)).toBe(10n ** 24n);
  });
});

describe("floor arithmetic, in Stargate's 6 shared decimals", () => {
  const model = (usdfr: bigint, price: bigint) => {const d = 10n ** 30n; const n = usdfr * price; return n % d === 0n ? n / d : n / d + 1n;};
  it.each([[10n ** 18n, 990_000_000_000_000_000n, 990_000n], [5n * 10n ** 18n, REDEEM.maxFloor, 4_975_000n], [5n * 10n ** 18n + 1n, REDEEM.maxFloor, 4_975_001n], [1n, 1n, 1n], [0n, REDEEM.maxFloor, 0n]])(
    "floorUsdt(%s, %s) = %s, rounded up in the owner's favour", (usdfr, price, out) => {
      expect(floorUsdt(usdfr, price)).toBe(out);
      expect(floorUsdt(usdfr, price)).toBe(model(usdfr, price));
    });
  it("matches an independent model across magnitudes", () => {
    for (let i = 1n; i < 400n; i += 7n) for (const p of [REDEEM.minFloor, 987_654_321_000_000_001n, REDEEM.maxFloor]) {
      const usdfr = i ** 7n * 1_000_003n;
      expect(floorUsdt(usdfr, p)).toBe(model(usdfr, p));
    }
  });
  it("scales a shared receipt to BSC USDT's 18 decimals and prices it per USDfr", () => {
    expect(bscUsdt(2_097_793n)).toBe(2_097_793n * 10n ** 12n);
    expect(pricePerUsdfr(998_700n, 10n ** 18n)).toBe(998_700_000_000_000_000n);
    expect(pricePerUsdfr(1n, 0n)).toBeNull();
  });
  it("funds the return with the quote plus half again, rounded up, and refuses a zero quote", () => {
    expect(returnFunding(100n)).toBe(150n);
    expect(returnFunding(3n)).toBe(5n);
    expect(() => returnFunding(0n)).toThrow();
  });
});

describe("1:1 against the owner's floor (re-review N-01)", () => {
  it("is inclusive: a receipt equal to the minimum completes at par, one unit short does not", () => {
    expect(parAdvice(4_975_000n, 4_975_000n)).toEqual({meetsFloor: true, parReceipt: 4_975_000n, minimum: 4_975_000n, shortfall: 0n});
    expect(parAdvice(4_974_999n, 4_975_000n)).toEqual({meetsFloor: false, parReceipt: 4_974_999n, minimum: 4_975_000n, shortfall: 1n});
  });
  it("prompts only when the floor sits above what 1:1 delivers and within the 0.995 maximum", () => {
    expect(floorAboveParToday(995_000_000_000_000_000n, 994_000_000_000_000_000n)).toBe(true);
    expect(floorAboveParToday(990_000_000_000_000_000n, 998_700_000_000_000_000n)).toBe(false);
    expect(floorAboveParToday(990_000_000_000_000_000n, 990_000_000_000_000_000n)).toBe(false);
    expect(floorAboveParToday(990_000_000_000_000_000n, null)).toBe(false);
  });
});

const request = (state: number, extra: Partial<RedeemRequest> = {}): RedeemRequest => ({...decodeRequest([OWNER, state, 50, 50, true, 10n ** 24n, 7n, 10n ** 15n, ZERO32, 0n, 0n]), ...extra});
const view = (r: RedeemRequest, v: Partial<RedeemView> = {}): RedeemView => ({request: r, floor: REDEEM.minFloor, soldAtMarket: false, settledSeenAt: 0n, lastUnpausedAt: 0n, queue: null, delivered: false, ...v});
describe("request lifecycle", () => {
  const settled = {remaining: 0n, claimable: 10n ** 18n};
  it("decodes the composer's states and refuses an unknown one", () => {
    expect(request(2).state).toBe("Queued");
    expect(() => decodeRequest([OWNER, 9, 0, 0, true, 0n, 0n, 0n, ZERO32, 0n, 0n])).toThrow(/Unknown/);
  });
  it.each([
    [view(request(0)), "in-flight"], [view(request(1)), "held"], [view(request(1, {validTerms: false})), "held-invalid"],
    [view(request(2), {queue: {remaining: 5n, claimable: 0n}}), "queued"], [view(request(2), {queue: {remaining: 0n, claimable: 0n}}), "queued"],
    [view(request(2), {queue: settled}), "settled-unnoted"], [view(request(3)), "completed-par"], [view(request(3), {soldAtMarket: true}), "completed-market"],
    [view(request(3), {delivered: true}), "delivered-par"], [view(request(3), {soldAtMarket: true, delivered: true}), "delivered-market"], [view(request(4)), "recovered"],
  ] as const)("phase %#", (v, phase) => expect(redeemPhase(v, 1_000n)).toBe(phase));
  it("opens completion to anyone exactly 24 hours after noteSettled, not a second earlier", () => {
    const v = view(request(2), {queue: settled, settledSeenAt: 1_000n});
    expect(redeemPhase(v, 1_000n + 86_399n)).toBe("settled-reserved");
    expect(redeemPhase(v, 1_000n + 86_400n)).toBe("settled-open");
    expect(openToAnyoneAt(1_000n, 0n)).toBe(87_400n);
    expect(openToAnyoneAt(0n, 0n)).toBeNull();
  });
  it("counts the 24 hours from the later of the note and the last unpause", () => {
    // Corrovera addendum review (20 November 2026), BA-E1-02: a pause after the note does not use up the window.
    const unpaused = 1_000n + 2n * 86_400n;
    const v = view(request(2), {queue: settled, settledSeenAt: 1_000n, lastUnpausedAt: unpaused});
    expect(redeemPhase(v, unpaused)).toBe("settled-reserved");
    expect(redeemPhase(v, unpaused + 86_399n)).toBe("settled-reserved");
    expect(redeemPhase(v, unpaused + 86_400n)).toBe("settled-open");
    expect(openToAnyoneAt(1_000n, unpaused)).toBe(unpaused + 86_400n);
    expect(openToAnyoneAt(1_000n, 999n)).toBe(87_400n);
    expect(openToAnyoneAt(1_000n, 1_001n)).toBe(87_401n);
    expect(openToAnyoneAt(0n, unpaused)).toBeNull();
    expect(redeemPhase(view(request(2), {queue: settled, lastUnpausedAt: unpaused}), unpaused + 86_400n)).toBe("settled-unnoted");
  });
});

// Executor options built byte by byte here, independently of the decoder under test.
const u = (n: bigint, bytes: number) => n.toString(16).padStart(bytes * 2, "0");
const receive = (gas: bigint, value?: bigint) => `01${u(value === undefined ? 17n : 33n, 2)}01${u(gas, 16)}${value === undefined ? "" : u(value, 16)}`;
const compose = (gas: bigint, value?: bigint, index = 0n) => `01${u(value === undefined ? 19n : 35n, 2)}03${u(index, 2)}${u(gas, 16)}${value === undefined ? "" : u(value, 16)}`;
const opts = (...parts: string[]) => `0x0003${parts.join("")}` as Hex;

describe("enforced SEND_AND_CALL options, decoded as LayerZero's executor adds them up", () => {
  it("reads the live entry step 3 set exactly: lzReceive 400,000, lzCompose 3,000,000 and 0.001 ETH", () => {
    expect(ENFORCED_LIVE).toBe(opts(receive(400_000n), compose(3_000_000n, 10n ** 15n)));
    expect(executorOptionTotals(ENFORCED_LIVE)).toEqual({receiveGas: 400_000n, receiveValue: 0n, composeGas: 3_000_000n, composeValue: 10n ** 15n});
  });
  it("reads both prepared governance files exactly", () => {
    expect(ENFORCED_400K).toBe(opts(receive(400_000n), compose(2_500_000n, 10n ** 15n)));
    expect(ENFORCED_300K).toBe(opts(receive(300_000n), compose(2_500_000n, 10n ** 15n)));
    expect(executorOptionTotals(ENFORCED_400K)).toEqual({receiveGas: 400_000n, receiveValue: 0n, composeGas: 2_500_000n, composeValue: 10n ** 15n});
    expect(executorOptionTotals(ENFORCED_300K)).toEqual({receiveGas: 300_000n, receiveValue: 0n, composeGas: 2_500_000n, composeValue: 10n ** 15n});
  });
  it("refuses an options entry longer than 1,024 bytes (lens W1 D1)", () => {
    // Each lzReceive entry is 20 bytes: 51 of them and the 2-byte type make 1,022 bytes, 52 make 1,042.
    const long = opts(...Array.from({length: 52}, () => receive(1n))) as Hex;
    expect((long.length - 2) / 2).toBeGreaterThan(1_024);
    expect(() => executorOptionTotals(long)).toThrow(UnrecognisedOptions);
    const atLimit = opts(...Array.from({length: 51}, () => receive(1n))) as Hex;
    expect(executorOptionTotals(atLimit).receiveGas).toBe(51n);
  });
  it("adds two compose values together, as the executor pays both (lens W1 D10)", () => {
    expect(executorOptionTotals(opts(receive(400_000n), compose(1_500_000n, 4n * 10n ** 14n), compose(1_500_000n, 6n * 10n ** 14n))))
      .toEqual({receiveGas: 400_000n, receiveValue: 0n, composeGas: 3_000_000n, composeValue: 10n ** 15n});
  });
  it("reads empty options as none, and adds repeated options together", () => {
    expect(executorOptionTotals("0x")).toEqual({receiveGas: 0n, receiveValue: 0n, composeGas: 0n, composeValue: 0n});
    expect(executorOptionTotals(opts(receive(200_000n), receive(100_000n, 0n), compose(2_000_000n), compose(500_000n, 10n ** 15n))))
      .toEqual({receiveGas: 300_000n, receiveValue: 0n, composeGas: 2_500_000n, composeValue: 10n ** 15n});
  });
  it.each([
    ["type 1 options", "0x0001" + receive(300_000n)],
    ["another worker", opts("02" + receive(300_000n).slice(2))],
    ["a native drop", opts(`01${u(49n, 2)}02${u(1n, 16)}${u(1n, 32)}`)],
    ["ordered execution", opts(`01${u(1n, 2)}04`)],
    ["a compose for index 1", opts(receive(300_000n), compose(2_500_000n, 10n ** 15n, 1n))],
    ["a truncated option", opts(receive(300_000n)).slice(0, -2)],
    ["a malformed lzReceive length", opts(`01${u(16n, 2)}01${u(300_000n, 15)}`)],
    ["a malformed compose length", opts(`01${u(20n, 2)}03${u(0n, 2)}${u(2_500_000n, 16)}00`)],
    ["a zero-size option", opts(`01${u(0n, 2)}01`)],
    ["odd hex", "0x000"],
  ])("refuses %s rather than guess", (_name, value) => {
    expect(() => executorOptionTotals(value as Hex)).toThrow(UnrecognisedOptions);
  });
});

describe("which options a redemption carries (owner decision W-D1, Corrovera BP-W1-04 and BP-W1-02)", () => {
  const refuses = (enforced: Hex, minimum = MIN_RETURN_CREDIT) => expect(() => redeemOptionsFor(enforced, minimum)).toThrow(OptionsNotEnforced);
  it("adds no options of its own when the live enforced entry carries the gas and the credit", () => {
    expect(redeemOptionsFor(ENFORCED_LIVE, MIN_RETURN_CREDIT)).toEqual({mode: "enforced", composeValueWei: MIN_RETURN_CREDIT});
    expect(enforcedOptionsSuffice({receiveGas: 400_000n, receiveValue: 0n, composeGas: 3_000_000n, composeValue: MIN_RETURN_CREDIT}, MIN_RETURN_CREDIT)).toBe(true);
    // Two receive options summing to the floor are accepted, as LayerZero's executor adds them up.
    expect(redeemOptionsFor(opts(receive(250_000n), receive(150_000n), compose(3_000_000n, MIN_RETURN_CREDIT)), MIN_RETURN_CREDIT).mode).toBe("enforced");
  });
  it("refuses until the bridge enforces options: one gas unit short on either side, or nothing enforced", () => {
    refuses(opts(receive(399_999n), compose(3_000_000n, MIN_RETURN_CREDIT)));
    refuses(opts(receive(400_000n), compose(2_999_999n, MIN_RETURN_CREDIT)));
    refuses(opts(receive(400_000n)));
    refuses("0x");
    // The prepared files of 18 November carry 2,500,000 compose gas, below what a points-fault hold needs.
    refuses(ENFORCED_400K);
    refuses(ENFORCED_300K);
  });
  it("refuses an lzReceive option that carries a native value, which every redeemer would prepay (round E review L-1)", () => {
    // The live entry with a second lzReceive option of 0 gas and 1 wei: the gas still sums to 400,000.
    const liveWithValue = `${ENFORCED_LIVE}${receive(0n, 1n)}` as Hex;
    expect(executorOptionTotals(liveWithValue)).toEqual({receiveGas: 400_000n, receiveValue: 1n, composeGas: 3_000_000n, composeValue: 10n ** 15n});
    refuses(liveWithValue);
    refuses(opts(receive(400_000n, 1n), compose(3_000_000n, MIN_RETURN_CREDIT)));
    expect(enforcedOptionsSuffice({receiveGas: 400_000n, receiveValue: 1n, composeGas: 3_000_000n, composeValue: MIN_RETURN_CREDIT}, MIN_RETURN_CREDIT)).toBe(false);
    // A 32-byte lzReceive option whose value is zero changes nothing.
    expect(redeemOptionsFor(opts(receive(400_000n, 0n), compose(3_000_000n, MIN_RETURN_CREDIT)), MIN_RETURN_CREDIT)).toEqual({mode: "enforced", composeValueWei: MIN_RETURN_CREDIT});
  });
  it("refuses an enforced compose value below the minimum credit", () => {
    refuses(opts(receive(400_000n), compose(3_000_000n, MIN_RETURN_CREDIT - 1n)));
    refuses(opts(receive(400_000n), compose(3_000_000n)));
  });
  it("refuses an enforced compose value above twice the minimum credit, and above 0.01 ETH", () => {
    expect(redeemOptionsFor(opts(receive(400_000n), compose(3_000_000n, 2n * MIN_RETURN_CREDIT)), MIN_RETURN_CREDIT).composeValueWei).toBe(2n * MIN_RETURN_CREDIT);
    refuses(opts(receive(400_000n), compose(3_000_000n, 2n * MIN_RETURN_CREDIT + 1n)));
    // With the largest minimum credit the composer allows (0.01 ETH), twice it would be 0.02 ETH: the 0.01 ETH ceiling holds.
    const top = REDEEM.minReturnCreditUpperBound;
    expect(redeemOptionsFor(opts(receive(400_000n), compose(3_000_000n, top)), top).composeValueWei).toBe(top);
    refuses(opts(receive(400_000n), compose(3_000_000n, top + 1n)), top);
    expect(REDEEM.maxComposeValue).toBe(10n ** 16n);
  });
  it("refuses a minimum credit outside the composer's own bounds", () => {
    expect(() => redeemOptionsFor(ENFORCED_LIVE, REDEEM.minReturnCreditLowerBound - 1n)).toThrow(/outside its own bounds/);
    expect(() => redeemOptionsFor(ENFORCED_LIVE, REDEEM.minReturnCreditUpperBound + 1n)).toThrow(/outside its own bounds/);
  });
  it("keeps Stargate's own 300,000 lzReceive for buy and mint, apart from the redemption floor", () => {
    expect(BRIDGE.receiveGas).toBe(300_000n);
    expect(REDEEM.receiveGas).toBe(400_000n);
    expect(REDEEM.composeGas).toBe(3_000_000n);
    expect(returnFunding(8n * 10n ** 14n)).toBe(12n * 10n ** 14n);
  });
});

describe("times and decoded refusals never take the screen down (Corrovera BP-W1-08)", () => {
  it("shows a time at the last instant a Date can show, and fixed text beyond it or below zero", () => {
    expect(utc(8_640_000_000_000n)).toBe("+275760-09-13 00:00:00 UTC");
    expect(utc(8_640_000_000_001n)).toBe("a time this page cannot show");
    expect(utc(-1n)).toBe("a time this page cannot show");
    expect(utc(0n)).toBe("1970-01-01 00:00:00 UTC");
  });
  it("decodes ParCompletionReserved with a time no Date can show, without throwing", () => {
    const d = decodeRedeemWriteError(revert("ParCompletionReserved", [2n ** 255n]));
    expect(d.errorName).toBe("ParCompletionReserved");
    expect(d.message).toContain("a time this page cannot show");
  });
  it("falls back to a fixed message when even the shared decoder fails", () => {
    const hostile = new Proxy({}, {get() {throw new Error("hostile");}, getPrototypeOf() {throw new Error("hostile");}});
    expect(decodeRedeemWriteError(hostile)).toEqual({errorName: null, message: "The transaction was refused, and its reason could not be shown."});
  });
  it("says the owner or Forest Road's executor may retry a held request, never anyone (BF-EA-01)", () => {
    expect(PHASE_COPY.held).toBe("Received on Ethereum but not admitted to the redemption queue. You or Forest Road's executor can retry admission; you can also take your sUSDfr back on Ethereum.");
    expect(PHASE_COPY.held).not.toMatch(/Anyone/);
  });
});

describe("the composer as an OFT recipient (FA-X3-04)", () => {
  const payload = redeemPayload({swapBps: 50n, bridgeBps: 50n, floor: REDEEM.minFloor});
  it("refuses a send to the composer without the redemption payload", () => {
    expect(() => assertComposerRecipient(plainSend(30101, COMPOSER, 10n ** 18n), COMPOSER)).toThrow(/without a redemption request/);
    expect(() => assertComposerRecipient({...plainSend(30101, COMPOSER, 10n ** 18n), composeMsg: payload.slice(0, -64) as Hex}, COMPOSER)).toThrow(/without a redemption request/);
    const outside = concatHex([padHex(numberToHex(50)), padHex(numberToHex(50)), padHex(numberToHex(REDEEM.maxFloor + 1n))]);
    expect(() => assertComposerRecipient({...plainSend(30101, COMPOSER, 10n ** 18n), composeMsg: outside}, COMPOSER)).toThrow(/without a redemption request/);
  });
  it("refuses a send to the composer named in another letter case (lens W1 C3)", () => {
    const upper = `0x${recipientWord(COMPOSER).slice(2).toUpperCase()}` as Hex;
    expect(() => assertComposerRecipient({...plainSend(30101, COMPOSER, 10n ** 18n), to: upper}, COMPOSER)).toThrow(/without a redemption request/);
  });
  it("allows the composer with the payload, and any other recipient", () => {
    expect(() => assertComposerRecipient({...plainSend(30101, COMPOSER, 10n ** 18n), composeMsg: payload}, COMPOSER)).not.toThrow();
    expect(() => assertComposerRecipient(plainSend(30101, OWNER, 10n ** 18n), COMPOSER)).not.toThrow();
  });
});

const revert = (errorName: string, args: readonly unknown[] = []) => new ContractFunctionRevertedError({abi: REDEEM_ERRORS_ABI,
  data: encodeErrorResult({abi: REDEEM_ERRORS_ABI, errorName: errorName as never, args: args as never}), functionName: "complete"});
describe("composer refusals are decoded with their figures", () => {
  it("BelowUserFloor names both amounts and the market fallback", () => {
    const d = decodeRedeemWriteError(revert("BelowUserFloor", [2_089_005n, 2_090_050n]));
    expect(d.errorName).toBe("BelowUserFloor");
    expect(d.message).toContain("2.089005 USDT");
    expect(d.message).toContain("2.09005 USDT");
    expect(d.message).toMatch(/market fallback/);
  });
  it("ParCompletionReserved distinguishes not-yet-noted from the open time", () => {
    expect(decodeRedeemWriteError(revert("ParCompletionReserved", [0n])).message).toMatch(/Note settlement first/);
    expect(decodeRedeemWriteError(revert("ParCompletionReserved", [86_400n])).message).toContain("1970-01-02 00:00:00 UTC");
  });
  it("InsufficientNativeCredit names the fee and the credit", () => {
    const m = decodeRedeemWriteError(revert("InsufficientNativeCredit", [2n * 10n ** 15n, 10n ** 15n])).message;
    expect(m).toContain("0.002 ETH");
    expect(m).toContain("0.001 ETH");
  });
  it("ReturnCreditTooLow and QueueGasTooLow name both figures", () => {
    const credit = decodeRedeemWriteError(revert("ReturnCreditTooLow", [0n, 10n ** 15n]));
    expect(credit.errorName).toBe("ReturnCreditTooLow");
    expect(credit.message).toContain("0 ETH of credit");
    expect(credit.message).toContain("minimum of 0.001 ETH");
    const gas = decodeRedeemWriteError(revert("QueueGasTooLow", [1_200_000n, 1_500_000n]));
    expect(gas.message).toContain("needs 1500000 gas in hand but had 1200000");
  });
  it.each(["WrongState", "ComplianceHold", "ExecutorMarketSaleNotEligible", "UnauthorizedMarketCaller", "EnforcedPause", "ParAttemptGasTooLow", "ReserveManager_InsufficientIdleValue",
    "ReturnCreditTooLow", "QueueGasTooLow", "QueueAttemptStarved", "SponsorRefundFailed"])(
    "%s has plain-English copy", name => {
      const args = REDEEM_ERRORS_ABI.find(e => e.name === name)!.inputs.map(i => i.type === "address" ? OWNER : i.type === "bool" ? false : i.type === "bytes4" ? "0x12345678" : 1n);
      const d = decodeRedeemWriteError(revert(name, args));
      expect(d.errorName).toBe(name);
      expect(d.message).not.toMatch(/^Reverted:/);
      expect(d.message).not.toMatch(/—/);
    });
  it("AccessControlUnauthorizedAccount says only the owner or the executor may retry (Corrovera BF-EA-01)", () => {
    const d = decodeRedeemWriteError(revert("AccessControlUnauthorizedAccount", [OWNER, `0x${"d8".repeat(32)}`]));
    expect(d.errorName).toBe("AccessControlUnauthorizedAccount");
    expect(d.message).toContain("Only this request's owner or Forest Road's executor");
    expect(d.message).not.toMatch(/^Reverted:/);
    expect(d.message).not.toMatch(/—/);
  });
  it("falls back to the shared decoder for anything else", () => {
    expect(decodeRedeemWriteError(new Error("plain")).message).toBe("plain");
  });
  it("never offers quoteParOnBsc as a write", () => {
    expect(REDEEM_WRITE_ABI.some(i => i.type === "function" && i.name === ("quoteParOnBsc" as never))).toBe(false);
  });
  it("never offers the executor's completeFunded as a write, and reads retryQueue's result", () => {
    expect(REDEEM_WRITE_ABI.some(i => i.type === "function" && i.name === ("completeFunded" as never))).toBe(false);
    const retry = REDEEM_WRITE_ABI.find(i => i.type === "function" && i.name === "retryQueue") as {outputs: readonly {type: string}[]};
    expect(retry.outputs.map(o => o.type)).toEqual(["bool"]);
  });
});
