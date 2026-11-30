import {describe, expect, it} from "vitest";
import {ContractFunctionRevertedError, decodeAbiParameters, encodeErrorResult, encodePacked, getAddress} from "viem";
import {
  assertBaseComposerRecipient,
  BASE_REDEEM,
  BASE_REDEEM_EVENTS_ABI,
  BASE_REDEEM_PHASE_COPY,
  BASE_REDEEM_VIEW_ABI,
  BASE_REDEEM_WRITE_ABI,
  BaseOptionsNotEnforced,
  baseExecutorOptionTotals,
  baseFloorUsdc,
  baseRedeemableShares,
  baseRedeemExecutorOptions,
  baseRedeemOptionsFor,
  baseRedeemPayload,
  baseRedeemPhase,
  buildBaseRedeemSendParam,
  decodeBaseRedeemRequest,
  decodeBaseRedeemWriteError,
  formatBaseRedeemFloor,
  isBaseRedeemPayload,
  parseBaseRedeemFloor,
} from "./baseRedeem";
import {BASE_BRIDGE, baseRecipientWord} from "./baseBridge";

const COMPOSER = getAddress("0x00000000000000000000000000000000000bc0de");
const USER = getAddress("0x000000000000000000000000000000000000cafe");

describe("baseRedeem payload, zero-value options, floor and lifecycle", () => {
  it("encodes 96-byte BaseRedeemComposer payload with coherent fee/finality terms and zero native value options", () => {
    const fastTerms = {maxCctpFeeBps: 50n, minFinalityThreshold: 1000n, floor: 994_000_000_000_000_000n};
    const payload = baseRedeemPayload(fastTerms);
    expect(payload.length).toBe(2 + 96 * 2);
    expect(isBaseRedeemPayload(payload)).toBe(true);
    expect(decodeAbiParameters([{type: "uint256"}, {type: "uint256"}, {type: "uint256"}], payload)).toEqual([50n, 1000n, 994_000_000_000_000_000n]);

    // Standard transfer requires 0 fee bps; Fast transfer requires >= 1 fee bps; Fast terms must leave >= 1 bp headroom below par.
    const stdPayload = baseRedeemPayload({maxCctpFeeBps: 0n, minFinalityThreshold: 2000n, floor: 990_000_000_000_000_000n});
    expect(isBaseRedeemPayload(stdPayload)).toBe(true);
    expect(() => baseRedeemPayload({maxCctpFeeBps: 10n, minFinalityThreshold: 2000n, floor: 990_000_000_000_000_000n})).toThrow(/0%/);
    expect(() => baseRedeemPayload({maxCctpFeeBps: 0n, minFinalityThreshold: 1000n, floor: 990_000_000_000_000_000n})).toThrow(/0\.01%/);
    expect(() => baseRedeemPayload({maxCctpFeeBps: 50n, minFinalityThreshold: 1000n, floor: 999_000_000_000_000_000n})).toThrow(/headroom/);
    expect(() => baseRedeemPayload({maxCctpFeeBps: 10n, minFinalityThreshold: 1000n, floor: 999_000_000_000_000_000n})).toThrow(/headroom/);
    expect(() => baseRedeemPayload({maxCctpFeeBps: 10n, minFinalityThreshold: 1000n, floor: 998_950_000_000_000_000n})).toThrow(/headroom/);
    expect(isBaseRedeemPayload(baseRedeemPayload({maxCctpFeeBps: 10n, minFinalityThreshold: 1000n, floor: 998_900_000_000_000_000n}))).toBe(true);

    const enforced = baseRedeemExecutorOptions();
    const send = buildBaseRedeemSendParam(COMPOSER, 10n * 10n ** 18n + 123n, fastTerms, enforced);
    expect(send.dstEid).toBe(BASE_BRIDGE.ethereumEid);
    expect(send.amountLD).toBe(10n * 10n ** 18n);
    expect(send.extraOptions).toBe("0x");
    expect(BASE_REDEEM.receiveGas).toBe(400_000n);
    expect(BASE_REDEEM.composeGas).toBe(3_000_000n);
    expect(BASE_REDEEM.retryQueueGas).toBe(4_000_000n);
    expect(BASE_REDEEM.maxFloor).toBe(999_000_000_000_000_000n);
    const decoded = baseExecutorOptionTotals(enforced);
    expect(decoded).toEqual({receiveGas: 400_000n, receiveValue: 0n, composeGas: 3_000_000n, composeValue: 0n});
    expect(baseRedeemOptionsFor(enforced)).toEqual({mode: "enforced"});
    // Browser never crafts "own" options (W-D1 / WEB-C01): empty or under-sized enforced options are refused.
    expect(() => baseRedeemOptionsFor("0x")).toThrow(BaseOptionsNotEnforced);
    expect(() => baseRedeemOptionsFor(baseRedeemExecutorOptions(2_500_000n))).toThrow(BaseOptionsNotEnforced);

    // Non-zero enforced lzReceive value MUST be rejected (WEB-C01 / round E L-1).
    const badReceiveValue = encodePacked(
      ["uint16", "uint8", "uint16", "uint8", "uint128", "uint128", "uint8", "uint16", "uint8", "uint16", "uint128", "uint128"],
      [3, 1, 33, 1, 400_000n, 1n, 1, 35, 3, 0, 3_000_000n, 0n],
    );
    expect(baseExecutorOptionTotals(badReceiveValue).receiveValue).toBe(1n);
    expect(() => baseRedeemOptionsFor(badReceiveValue)).toThrow(/lzReceive options carry non-zero ETH/);

    // Non-zero enforced compose value MUST be rejected (BaseRedeemComposer reverts UnexpectedNativeValue).
    const badEnforced = encodePacked(
      ["uint16", "uint8", "uint16", "uint8", "uint128", "uint8", "uint16", "uint8", "uint16", "uint128", "uint128"],
      [3, 1, 17, 1, 400_000n, 1, 35, 3, 0, 3_000_000n, 1n],
    );
    expect(() => baseRedeemOptionsFor(badEnforced)).toThrow(/non-zero ETH/);
  });

  it("includes custom errors and returnHeldSharesToBase in BASE_REDEEM ABIs and enforces FA-X3-04 payload guard", () => {
    expect(BASE_REDEEM_WRITE_ABI.some((item) => item.type === "error" && item.name === "BelowUserFloor")).toBe(true);
    expect(BASE_REDEEM_WRITE_ABI.some((item) => item.type === "error" && item.name === "ParCompletionReserved")).toBe(true);
    expect(BASE_REDEEM_WRITE_ABI.some((item) => item.type === "function" && item.name === "returnHeldSharesToBase" && item.stateMutability === "payable")).toBe(true);
    expect(BASE_REDEEM_EVENTS_ABI.some((item) => item.type === "event" && item.name === "ExitReturnedToBase")).toBe(true);
    for (const errName of ["HoldReturnDelayActive", "AdapterPaused", "InsufficientReturnFee", "SanctionedParty", "NativeTransferFailed"] as const) {
      expect(BASE_REDEEM_WRITE_ABI.some((item) => item.type === "error" && item.name === errName)).toBe(true);
      const data = errName === "HoldReturnDelayActive"
        ? encodeErrorResult({abi: BASE_REDEEM_WRITE_ABI, errorName: errName, args: [1_700_000_000n]})
        : errName === "InsufficientReturnFee"
          ? encodeErrorResult({abi: BASE_REDEEM_WRITE_ABI, errorName: errName, args: [2n, 1n]})
          : encodeErrorResult({abi: BASE_REDEEM_WRITE_ABI, errorName: errName});
      const revertErr = new ContractFunctionRevertedError({
        abi: BASE_REDEEM_WRITE_ABI,
        functionName: "returnHeldSharesToBase",
        data,
      });
      expect(decodeBaseRedeemWriteError(revertErr).errorName).toBe(errName);
    }
    expect(BASE_REDEEM_PHASE_COPY["held"]).toContain("returnHeldSharesToBase");
    expect(BASE_REDEEM_PHASE_COPY["held"]).toContain("24 hours");
    expect(BASE_REDEEM_PHASE_COPY["held-invalid"]).toContain("returnHeldSharesToBase");
    expect(BASE_REDEEM_PHASE_COPY["recovered"]).toContain("returnHeldSharesToBase");
    expect(BASE_REDEEM_VIEW_ABI.some((item) => item.type === "function" && item.name === "heldAt")).toBe(true);
    expect(() => assertBaseComposerRecipient({to: baseRecipientWord(COMPOSER), composeMsg: "0x"}, COMPOSER)).toThrow(/Refused/);
    expect(() => assertBaseComposerRecipient({to: baseRecipientWord(USER), composeMsg: "0x"}, COMPOSER, [USER])).toThrow(/another chain/);
    expect(() => assertBaseComposerRecipient({to: baseRecipientWord(USER), composeMsg: "0x"}, COMPOSER)).not.toThrow();
    expect(parseBaseRedeemFloor("0.999")).toBe(999_000_000_000_000_000n);
    expect(formatBaseRedeemFloor(999_000_000_000_000_000n)).toBe("0.999");
    expect(parseBaseRedeemFloor("0.94")).toBeNull();
    expect(parseBaseRedeemFloor("0.9991")).toBeNull();
    expect(() => baseRedeemableShares(10n ** 11n)).toThrow(/bridge precision/);
  });

  it("computes exact 6-dec USDC floor and drives full CCTP V2 Iris + Base delivery lifecycle", () => {
    expect(baseFloorUsdc(100n * 10n ** 18n, 990_000_000_000_000_000n)).toBe(99_000_000n);
    expect(baseFloorUsdc(100n * 10n ** 18n + 1n, 990_000_000_000_000_000n)).toBe(99_000_001n);

    const completed = decodeBaseRedeemRequest([USER, 3, 50, 1000, true, 10n ** 24n, 7n, 1_040_000n, 5_200n]);
    expect(baseRedeemPhase({request: completed, soldAtMarket: false, settledSeenAt: 100n, queue: null, irisStatus: "pending", baseMinted: false}, 200n)).toBe("cctp-pending-attestation");
    expect(baseRedeemPhase({request: completed, soldAtMarket: false, settledSeenAt: 100n, queue: null, irisStatus: "complete", baseMinted: false}, 200n)).toBe("cctp-ready-to-relay");
    expect(baseRedeemPhase({request: completed, soldAtMarket: false, settledSeenAt: 100n, queue: null, irisStatus: "complete", baseMinted: true}, 200n)).toBe("delivered-par");
    expect(baseRedeemPhase({request: completed, soldAtMarket: true, settledSeenAt: 100n, queue: null, irisStatus: "complete", baseMinted: true}, 200n)).toBe("delivered-market");

    const queued = decodeBaseRedeemRequest([USER, 2, 50, 1000, true, 10n ** 24n, 7n, 0n, 0n]);
    expect(baseRedeemPhase({request: queued, soldAtMarket: false, settledSeenAt: 1000n, queue: {remaining: 0n, claimable: 10n ** 18n}, irisStatus: "unknown", baseMinted: false}, 1000n + BASE_REDEEM.exclusivitySeconds - 1n)).toBe("settled-reserved");
    expect(baseRedeemPhase({request: queued, soldAtMarket: false, settledSeenAt: 1000n, queue: {remaining: 0n, claimable: 10n ** 18n}, irisStatus: "unknown", baseMinted: false}, 1000n + BASE_REDEEM.exclusivitySeconds)).toBe("settled-open");
  });
});
