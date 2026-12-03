import {describe, expect, it} from "vitest";
import {decodeAbiParameters, decodeFunctionData, getAddress, type Address} from "viem";
import {
  assertBaseSafePlainRecipient,
  BASE_BRIDGE,
  BASE_MAINNET_PIN,
  baseBridgeBuildEnabled,
  baseBuyBuildEnabled,
  baseBuyHookData,
  baseDepositHookData,
  baseMinimumShares,
  baseMorphoBuildEnabled,
  basePrimaryMintBuildEnabled,
  baseRecipientWord,
  baseRedeemBuildEnabled,
  baseRoundedEthereumShares,
  baseSharesFromEthereum,
  buildBaseCctpBurnCalldata,
  buildCurveSwapCalldata,
  CCTP_TOKEN_MESSENGER_V2_ABI,
  CURVE_STABLESWAP_NG_ABI,
  curveMinOut,
  EMPTY_CODE_HASH,
  evaluateCurveRateHealth,
  parseBaseBindings,
} from "./baseBridge";

const A3 = BASE_MAINNET_PIN.buyComposer;
const A4 = BASE_MAINNET_PIN.depositComposer;
const A5 = BASE_MAINNET_PIN.curvePool;
const OTHER_ADDR = getAddress("0x1000000000000000000000000000000000000001");
const USER = getAddress("0x000000000000000000000000000000000000cafe");
const DEADLINE = 1_800_000_000n;

describe("baseBridge build switches", () => {
  it("default every Base build switch strictly OFF", () => {
    expect(baseBuyBuildEnabled({})).toBe(false);
    expect(basePrimaryMintBuildEnabled({})).toBe(false);
    expect(baseRedeemBuildEnabled({})).toBe(false);
    expect(baseMorphoBuildEnabled({})).toBe(false);
    expect(baseBridgeBuildEnabled({})).toBe(false);
    // Non-"true" values and non-mainnet chain IDs stay OFF.
    expect(baseBuyBuildEnabled({NEXT_PUBLIC_BASE_BUY: "1", NEXT_PUBLIC_CHAIN_ID: "1"})).toBe(false);
    expect(baseBuyBuildEnabled({NEXT_PUBLIC_BASE_BUY: "true", NEXT_PUBLIC_CHAIN_ID: "11155111"})).toBe(false);
    expect(basePrimaryMintBuildEnabled({NEXT_PUBLIC_BASE_PRIMARY_MINT: "true", NEXT_PUBLIC_CHAIN_ID: "1"})).toBe(false);
  });

  it("enables each Base switch strictly when true on Ethereum mainnet", () => {
    expect(baseBuyBuildEnabled({NEXT_PUBLIC_BASE_BUY: "true", NEXT_PUBLIC_CHAIN_ID: "1"})).toBe(true);
    expect(basePrimaryMintBuildEnabled({NEXT_PUBLIC_BASE_BUY: "true", NEXT_PUBLIC_BASE_PRIMARY_MINT: "true", NEXT_PUBLIC_CHAIN_ID: "1"})).toBe(true);
    expect(baseRedeemBuildEnabled({NEXT_PUBLIC_BASE_REDEEM: "true", NEXT_PUBLIC_CHAIN_ID: "1"})).toBe(true);
    expect(baseMorphoBuildEnabled({NEXT_PUBLIC_BASE_MORPHO: "true", NEXT_PUBLIC_CHAIN_ID: "1"})).toBe(true);
    expect(baseBridgeBuildEnabled({NEXT_PUBLIC_BASE_MORPHO: "true", NEXT_PUBLIC_CHAIN_ID: "1"})).toBe(true);
  });
});

describe("baseBridge CCTP V2 calldata and hookData", () => {
  it("pins destinationCaller, mintRecipient, minShares, and deadline identically to the composers", () => {
    const minShares = baseMinimumShares(100n * 10n ** 24n, 50n);
    expect(baseSharesFromEthereum(baseRoundedEthereumShares(minShares))).toBe(minShares / 10n ** 6n);
    // Floors rather than rounds up onto an unaligned dust multiple (D3-L-01).
    expect(baseMinimumShares(10n * BASE_BRIDGE.ethereumShareDust, 50n)).toBe(9n * BASE_BRIDGE.ethereumShareDust);
    expect(() => baseMinimumShares(1n * BASE_BRIDGE.ethereumShareDust, 50n)).toThrow(/bridge precision/);
    const depositHook = baseDepositHookData(USER, minShares, DEADLINE);
    expect(depositHook.length).toBe(2 + 96 * 2);
    const [dRecip, dMin, dDeadline] = decodeAbiParameters([{type: "bytes32"}, {type: "uint256"}, {type: "uint256"}], depositHook);
    expect(dRecip).toBe(baseRecipientWord(USER));
    expect(dMin).toBe(minShares);
    expect(dDeadline).toBe(DEADLINE);

    const burn = buildBaseCctpBurnCalldata({
      amountUsdc: 100_000_000n,
      composer: A4,
      maxFeeUsdc: 50_000n,
      minFinalityThreshold: 1000,
      hookData: depositHook,
    });
    expect(burn.to).toBe(BASE_BRIDGE.tokenMessengerV2);
    const decoded = decodeFunctionData({abi: CCTP_TOKEN_MESSENGER_V2_ABI, data: burn.data});
    expect(decoded.functionName).toBe("depositForBurnWithHook");
    expect(decoded.args[0]).toBe(100_000_000n);
    expect(decoded.args[1]).toBe(0); // Ethereum CCTP domain
    expect(decoded.args[2]).toBe(baseRecipientWord(A4)); // mintRecipient == composer
    expect(decoded.args[3]).toBe(BASE_BRIDGE.baseUsdc);
    expect(decoded.args[4]).toBe(baseRecipientWord(A4)); // destinationCaller == composer (anti-frontrun!)
    expect(decoded.args[5]).toBe(50_000n);
    expect(decoded.args[6]).toBe(1000);
    expect(decoded.args[7]).toBe(depositHook);

    const buyHook = baseBuyHookData(1n, USER, minShares, DEADLINE);
    expect(buyHook.length).toBe(2 + 128 * 2);
    const [bRoute, bRecip, bMin, bDeadline] = decodeAbiParameters(
      [{type: "uint256"}, {type: "bytes32"}, {type: "uint256"}, {type: "uint256"}],
      buyHook,
    );
    expect([bRoute, bRecip, bMin, bDeadline]).toEqual([1n, baseRecipientWord(USER), minShares, DEADLINE]);

    const buyBurn = buildBaseCctpBurnCalldata({
      amountUsdc: 100_000_000n,
      composer: A3,
      maxFeeUsdc: 0n,
      minFinalityThreshold: 2000,
      hookData: buyHook,
    });
    expect(decodeFunctionData({abi: CCTP_TOKEN_MESSENGER_V2_ABI, data: buyBurn.data}).args[4]).toBe(baseRecipientWord(A3));
  });

  it("refuses zero deadline, zero minShares, and unsafe CCTP burn parameters", () => {
    expect(() => baseDepositHookData(USER, 10n ** 24n, 0n)).toThrow(/bounds/);
    expect(() => baseBuyHookData(1n, USER, 0n, DEADLINE)).toThrow(/bounds/);
    expect(() => baseBuyHookData(1n, USER, 10n ** 24n, 0n)).toThrow(/bounds/);
    const hook = baseDepositHookData(USER, 10n ** 24n, DEADLINE);
    expect(() => buildBaseCctpBurnCalldata({amountUsdc: 0n, composer: A4, maxFeeUsdc: 0n, minFinalityThreshold: 2000, hookData: hook})).toThrow();
    expect(() => buildBaseCctpBurnCalldata({amountUsdc: 1_000_000n, composer: A4, maxFeeUsdc: 40_000n, minFinalityThreshold: 1000, hookData: hook})).toThrow(/3% cap/);
    expect(() => buildBaseCctpBurnCalldata({amountUsdc: 1_000_000n, composer: A4, maxFeeUsdc: 1_000n, minFinalityThreshold: 2000, hookData: hook})).toThrow(/zero/);
    expect(() => buildBaseCctpBurnCalldata({amountUsdc: 1_000_000n, composer: A4, maxFeeUsdc: 0n, minFinalityThreshold: 1000, hookData: hook})).toThrow(/positive/);
    expect(() => buildBaseCctpBurnCalldata({amountUsdc: 1_000_000n, composer: A4, maxFeeUsdc: 0n, minFinalityThreshold: 2000, hookData: "0x1234"})).toThrow(/hookData/);
  });
});

describe("baseBridge Curve StableSwap-NG quote, swap and rate adapter health", () => {
  it("evaluates SUSDfrCurveRateAdapter health states accurately", () => {
    expect(evaluateCurveRateHealth({price: 0n, ethTimestamp: 0n, receivedAt: 0n, ok: false, guardianFrozen: false}, 1_000_000n).status).toBe("uninitialised");
    expect(evaluateCurveRateHealth({price: 104n * 10n ** 16n, ethTimestamp: 1_000_000n, receivedAt: 1_000_010n, ok: true, guardianFrozen: true}, 1_000_100n).status).toBe("guardian-frozen");
    expect(evaluateCurveRateHealth({price: 104n * 10n ** 16n, ethTimestamp: 1_000_000n, receivedAt: 1_000_010n, ok: false, guardianFrozen: false}, 1_000_100n).status).toBe("source-frozen");
    expect(evaluateCurveRateHealth({price: 104n * 10n ** 16n, ethTimestamp: 1_000_000n, receivedAt: 1_000_010n, ok: true, guardianFrozen: false}, 1_000_000n + 129_601n).status).toBe("stale");
    const live = evaluateCurveRateHealth({price: 104n * 10n ** 16n, ethTimestamp: 1_000_000n, receivedAt: 1_000_010n, ok: true, guardianFrozen: false}, 1_000_000n + 129_600n);
    expect(live.status).toBe("live");
  });

  it("encodes Curve exchange with strict slippage floor and coin index bounds", () => {
    const minDy = curveMinOut(96n * 10n ** 18n, 50n);
    expect(minDy).toBe((96n * 10n ** 18n * 9950n) / 10_000n);
    expect(() => curveMinOut(96n * 10n ** 18n, 4n)).toThrow();
    expect(() => curveMinOut(96n * 10n ** 18n, 301n)).toThrow();
    const tx = buildCurveSwapCalldata({pool: A5, i: 0, j: 1, dx: 100_000_000n, minDy, receiver: USER});
    expect(tx.to).toBe(A5);
    const decoded = decodeFunctionData({abi: CURVE_STABLESWAP_NG_ABI, data: tx.data});
    expect(decoded.functionName).toBe("exchange");
    expect(decoded.args).toEqual([0n, 1n, 100_000_000n, minDy, USER]);
    expect(() => buildCurveSwapCalldata({pool: A5, i: 0, j: 0, dx: 100n, minDy: 1n, receiver: USER})).toThrow();
    expect(() => buildCurveSwapCalldata({pool: A5, i: 2 as 0, j: 1, dx: 100n, minDy: 1n, receiver: USER})).toThrow();
  });

  it("parses valid Base bridge bindings and rejects canonical overlaps, block zero, checksum/empty-code/duplicate/unpinned errors, or invalid indices", () => {
    const valid = {
      adapter: BASE_MAINNET_PIN.adapter,
      oft: BASE_MAINNET_PIN.oft,
      buyComposer: BASE_MAINNET_PIN.buyComposer,
      depositComposer: BASE_MAINNET_PIN.depositComposer,
      curvePool: BASE_MAINNET_PIN.curvePool,
      curveAdapter: BASE_MAINNET_PIN.curveAdapter,
      usdcIndex: BASE_MAINNET_PIN.usdcIndex,
      susdfrIndex: BASE_MAINNET_PIN.susdfrIndex,
      stakeRouteId: BASE_MAINNET_PIN.stakeRouteId,
      ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock,
      baseStartBlock: BASE_MAINNET_PIN.baseStartBlock,
      codeHashes: {
        adapter: BASE_MAINNET_PIN.codeHashes.adapter,
        oft: BASE_MAINNET_PIN.codeHashes.oft,
        buyComposer: BASE_MAINNET_PIN.codeHashes.buyComposer,
        depositComposer: BASE_MAINNET_PIN.codeHashes.depositComposer,
        curvePool: BASE_MAINNET_PIN.codeHashes.curvePool,
        curveAdapter: BASE_MAINNET_PIN.codeHashes.curveAdapter,
      },
    };
    const parsed = parseBaseBindings(valid);
    expect(parsed.curvePool).toBe(BASE_MAINNET_PIN.curvePool);
    expect(parsed.adapter).toBe(BASE_BRIDGE.ethereumShareAdapter);
    expect(() => parseBaseBindings({...valid, adapter: OTHER_ADDR})).toThrow(/pinned/);
    expect(() => parseBaseBindings({...valid, buyComposer: OTHER_ADDR})).toThrow(/pinned/);
    expect(() => parseBaseBindings({...valid, depositComposer: OTHER_ADDR})).toThrow(/pinned/);
    expect(() => parseBaseBindings({...valid, curvePool: BASE_MAINNET_PIN.adapter})).toThrow(/overlap/);
    expect(() => parseBaseBindings({...valid, oft: "0x9022d706d15273865dbf3deaa34d0ddc465524ab"})).toThrow(/checksummed/);
    expect(() => parseBaseBindings({...valid, codeHashes: {...valid.codeHashes, oft: EMPTY_CODE_HASH}})).toThrow(/empty code/i);
    expect(() => parseBaseBindings({...valid, codeHashes: {...valid.codeHashes, curveAdapter: BASE_MAINNET_PIN.codeHashes.adapter}})).toThrow(/distinct/);
    expect(() => parseBaseBindings({...valid, curvePool: BASE_BRIDGE.baseUsdc as Address})).toThrow(/overlap/);
    expect(() => parseBaseBindings({...valid, curvePool: BASE_BRIDGE.usdfr as Address})).toThrow(/overlap/);
    expect(() => parseBaseBindings({...valid, curvePool: BASE_BRIDGE.morphoBlue as Address})).toThrow(/overlap/);
    expect(() => parseBaseBindings({...valid, usdcIndex: 1, susdfrIndex: 1})).toThrow(/indices/);
    expect(() => parseBaseBindings({...valid, ethereumStartBlock: "0"})).toThrow(/greater than zero/);
    expect(() => parseBaseBindings({...valid, baseStartBlock: "0"})).toThrow(/greater than zero/);
    expect(() => assertBaseSafePlainRecipient(A3, [A3, A4])).toThrow(/compose flow/);
    expect(() => assertBaseSafePlainRecipient(USER, [A3, A4])).not.toThrow();
  });
});
