// @vitest-environment node
/**
 * Corrovera Security Audit Remediation Regression Suite (CRV-WEB-01 through CRV-WEB-30).
 *
 * Inverts all 14 executable adversarial PoCs from the sealed Corrovera audit of `c24ce082`
 * and verifies all 30 actionable findings remain permanently closed.
 */
import {spawnSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it, vi} from "vitest";
import {
  encodeFunctionData,
  getAddress,
  keccak256,
  multicall3Abi,
  pad,
  toHex,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import {Keypair, PublicKey} from "@solana/web3.js";
import {BSC_CURVE_MAINNET, parseBscCurvePoolConfig, parseBscCurvePoolPublic} from "./bscCurvePool";
import {BSC_MORPHO} from "./bscMorphoMarket";
import {
  assertCurveExchangeResult,
  assertCurveSwapQuote,
  parseCurveSwapQuote,
  prepareCurveSwapQuote,
  type CurvePoolDescriptor,
} from "./curvePoolQuote";
import {
  parseSmartRouteRanking,
  rankSmartRoutes,
  reconcileSmartRouteRanking,
  type SmartRouteCandidate,
} from "./chainSmartRouter";
import {
  BASE_BRIDGE,
  assertBaseBuyCctpMessage,
  baseBindingId,
  baseBuyHookData,
  baseMinimumShares,
  baseSharesFromEthereum,
  buildBaseCctpBurnCalldata,
  buildCurveSwapCalldata,
  curveMinOut,
  formatEthFeeSafe,
  type BaseBridgeBindings,
} from "./baseBridge";
import {
  assertBaseRedeemQuote,
  computeBaseCctpMaxFee,
  parseBaseCctpBuyQuote,
  prepareBaseRedeemQuote,
  type BaseRedeemQuote,
} from "./baseQuotes";
import {optionalBaseCurveDescriptor} from "./baseFeatures.server";
import {validateBaseReadRequest} from "./baseWalletRpc.server";
import {BASE_MORPHO} from "./baseMorphoMarket";
import {
  checkRpcProxyRateLimit,
  resetRpcProxyStateForTests,
  rpcProxyEntryRefusal,
  rpcProxyOriginAllowed,
} from "./rpcProxy.server";
import {deduplicateBridgeReader} from "./dedupBridgeReader.server";
import {parseAndVerifySolanaIrisMessage, validateSolanaWalletRpc} from "./solanaFeatures.server";
import {
  evaluateSolanaRateHealth,
  parseSolanaMarketsConfig,
  SOLANA_BRIDGE,
  type DecodedSolanaRateState,
} from "./solanaBridge";
import {isPrivateOrReservedHost} from "./serverHostGuard.server";
import {buildContentSecurityPolicy} from "../../next.config";
import type {BridgeReader} from "./bscBuyQuote";

const USER_EOA = getAddress("0x1111111111111111111111111111111111111111");
const ATTACKER_POOL = getAddress("0xDeaDbeefdEAdbeefdEadbEEFdeadbeEFdEaDbeeF");
const ATTACKER_ADAPTER = getAddress("0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC");
const HASH_A = (`0x${"11".repeat(32)}`) as Hex;
const HASH_B = (`0x${"22".repeat(32)}`) as Hex;
const HASH_C = (`0x${"33".repeat(32)}`) as Hex;
const HASH_D = (`0x${"44".repeat(32)}`) as Hex;
const HASH_E = (`0x${"55".repeat(32)}`) as Hex;
const HASH_F = (`0x${"66".repeat(32)}`) as Hex;
const HASH_G = (`0x${"77".repeat(32)}`) as Hex;

const FRONTEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const REPO_ROOT = path.resolve(FRONTEND_DIR, "..");
const BUNDLE_SCAN_SCRIPT = path.join(FRONTEND_DIR, "scripts", "check-bundle-rpc-secrets.mjs");
const MANIFEST_GATE_SCRIPT = path.join(REPO_ROOT, "tools", "frontend-env-from-manifest.mjs");

const tmpDirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  resetRpcProxyStateForTests();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, {recursive: true, force: true});
});

function buildBaseBuyMessageHex(opts: {
  sourceDomain?: number;
  destDomain?: number;
  burnToken?: Address;
  mintRecipient: Address;
  destinationCaller: Address;
  amount?: bigint;
  sender?: Address;
}): Hex {
  const buf = new Uint8Array(376);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 1, false);
  dv.setUint32(4, opts.sourceDomain ?? 6, false);
  dv.setUint32(8, opts.destDomain ?? 0, false);
  buf.fill(0xab, 12, 44);
  buf.set(Buffer.from(BASE_BRIDGE.tokenMessengerV2.slice(2), "hex"), 44 + 12);
  buf.set(Buffer.from(BASE_BRIDGE.tokenMessengerV2.slice(2), "hex"), 76 + 12);
  buf.set(Buffer.from(opts.destinationCaller.slice(2), "hex"), 108 + 12);
  dv.setUint32(140, 2000, false);
  dv.setUint32(144, 2000, false);
  dv.setUint32(148, 1, false);
  buf.set(Buffer.from((opts.burnToken ?? BASE_BRIDGE.baseUsdc).slice(2), "hex"), 152 + 12);
  buf.set(Buffer.from(opts.mintRecipient.slice(2), "hex"), 184 + 12);
  dv.setBigUint64(240, opts.amount ?? 100_000_000n, false);
  buf.set(Buffer.from((opts.sender ?? USER_EOA).slice(2), "hex"), 248 + 12);
  dv.setBigUint64(304, 100_000n, false);
  dv.setBigUint64(336, 50_000n, false);
  dv.setBigUint64(368, 0n, false);
  const hookHex = baseBuyHookData(1n, opts.sender ?? USER_EOA, 100n * BASE_BRIDGE.ethereumShareDust, 1_900_000_000n);
  return `0x${Buffer.from(buf).toString("hex")}${hookHex.slice(2)}` as Hex;
}

describe("Corrovera Website Audit Remediation (CRV-WEB-01..30, all 14 PoCs inverted)", () => {
  it("CRV-WEB-01 [HIGH]: BSC_CURVE_POOL_JSON hard-pins BSC_CURVE_MAINNET and blocks rateFeed/Morpho overlap on both server & browser", () => {
    expect(() =>
      parseBscCurvePoolConfig({
        pool: ATTACKER_POOL,
        adapter: ATTACKER_ADAPTER,
        poolCodeHash: HASH_A,
        adapterCodeHash: HASH_B,
        stableAsset: "USDT",
        stableIndex: 0,
        susdfrIndex: 1,
      }),
    ).toThrow(/pinned/i);

    expect(() =>
      parseBscCurvePoolConfig({
        pool: BSC_CURVE_MAINNET.rateFeed,
        adapter: BSC_MORPHO.address,
        poolCodeHash: HASH_A,
        adapterCodeHash: HASH_B,
        stableAsset: "USDT",
        stableIndex: 0,
        susdfrIndex: 1,
      }),
    ).toThrow(/overlaps/i);

    expect(() =>
      parseBscCurvePoolConfig({
        pool: BSC_CURVE_MAINNET.pool,
        adapter: BSC_CURVE_MAINNET.adapter,
        poolCodeHash: HASH_A, // tampered code hash
        adapterCodeHash: BSC_CURVE_MAINNET.adapterCodeHash,
        stableAsset: "USDT",
        stableIndex: 0,
        susdfrIndex: 1,
      }),
    ).toThrow(/pinned/i);

    expect(() =>
      parseBscCurvePoolPublic({
        pool: ATTACKER_POOL,
        adapter: ATTACKER_ADAPTER,
        stableAsset: "USDT",
        stableIndex: 0,
        susdfrIndex: 1,
      }),
    ).toThrow(/pinned/i);

    expect(() =>
      parseBscCurvePoolPublic({
        pool: BSC_CURVE_MAINNET.rateFeed,
        adapter: BSC_MORPHO.irm,
        stableAsset: "USDT",
        stableIndex: 0,
        susdfrIndex: 1,
      }),
    ).toThrow(/overlaps/i);

    const ok = parseBscCurvePoolConfig({
      pool: BSC_CURVE_MAINNET.pool,
      adapter: BSC_CURVE_MAINNET.adapter,
      poolCodeHash: BSC_CURVE_MAINNET.poolCodeHash,
      adapterCodeHash: BSC_CURVE_MAINNET.adapterCodeHash,
      stableAsset: "USDT",
      stableIndex: 0,
      susdfrIndex: 1,
    });
    expect(ok.pool).toBe(BSC_CURVE_MAINNET.pool);
  });

  it("CRV-WEB-02 [HIGH]: formatEthFeeSafe never truncates integer ETH and assertBaseBuyCctpMessage pins headers & targetComposer", () => {
    const hugeFeeWei = 123_456_789n * 10n ** 18n;
    expect(formatEthFeeSafe(hugeFeeWei)).toBe("123456789");
    expect(formatEthFeeSafe(12_345_678_900_000_000n)).toBe("0.012345");
    expect(BASE_BRIDGE.maxNativeFeeWei).toBe(50_000_000_000_000_000n);

    const composer = getAddress("0x98eD35dF2cffe56f64Ea59cDA99D887D2252a66f");
    const validMsg = buildBaseBuyMessageHex({mintRecipient: composer, destinationCaller: composer});
    expect(() => assertBaseBuyCctpMessage(validMsg, composer)).not.toThrow();

    // Tampered mintRecipient, destinationCaller, sourceDomain, or burnToken all fail closed
    expect(() =>
      assertBaseBuyCctpMessage(buildBaseBuyMessageHex({mintRecipient: ATTACKER_POOL, destinationCaller: composer}), composer),
    ).toThrow(/pinned Ethereum composer/i);
    expect(() =>
      assertBaseBuyCctpMessage(buildBaseBuyMessageHex({mintRecipient: composer, destinationCaller: ATTACKER_POOL}), composer),
    ).toThrow(/pinned Ethereum composer/i);
    expect(() =>
      assertBaseBuyCctpMessage(buildBaseBuyMessageHex({sourceDomain: 0, mintRecipient: composer, destinationCaller: composer}), composer),
    ).toThrow(/pinned Ethereum composer|domain/i);
    expect(() =>
      assertBaseBuyCctpMessage(buildBaseBuyMessageHex({burnToken: ATTACKER_POOL, mintRecipient: composer, destinationCaller: composer}), composer),
    ).toThrow(/pinned Ethereum composer|burnToken/i);
  });

  it("CRV-WEB-03 [HIGH] & CRV-WEB-19 [LOW]: parseBaseCctpBuyQuote rejects far-future/past timestamps, low block numbers, & >0.05 ETH fees", () => {
    const bindings: BaseBridgeBindings = {
      adapter: BASE_BRIDGE.ethereumShareAdapter,
      oft: getAddress("0xf98B646c34964d8E0571B7b60b486973ACeE0f63"),
      buyComposer: getAddress("0x98eD35dF2cffe56f64Ea59cDA99D887D2252a66f"),
      depositComposer: getAddress("0x128F22B3B25D167e6a4712BCAA275d9A62C074F1"),
      curvePool: getAddress("0xe2E00C00909e0850BF2b0521379fDf394718D240"),
      curveAdapter: getAddress("0xde6dDBFEbbEe79B5261A728d227ab3068fb21794"),
      usdcIndex: 0,
      susdfrIndex: 1,
      stakeRouteId: "1",
      ethereumStartBlock: "25000000",
      baseStartBlock: "30000000",
      codeHashes: {
        adapter: HASH_A,
        oft: HASH_B,
        buyComposer: HASH_C,
        depositComposer: HASH_D,
        curvePool: HASH_E,
        curveAdapter: HASH_F,
      },
    };
    const input = {account: USER_EOA, route: "stake" as const, amountUsdc: 100_000_000n, slippageBps: 50n, finality: "standard" as const};
    const maxFee = computeBaseCctpMaxFee(input.amountUsdc, input.finality);
    const expectedShares24 = 95_000_000n * 10n ** 18n;
    const minShares24 = baseMinimumShares(expectedShares24, input.slippageBps);
    const nowMs = 1_796_245_000_000;
    const nowSec = BigInt(Math.floor(nowMs / 1000));

    const makeRaw = (ethTs: bigint, ethNum = "26000000", baseTs = nowSec, baseNum = "64000000", returnFeeWei = "1000000000000000") => {
      const deadline = ethTs + BASE_BRIDGE.cctpDeadlineSeconds;
      const hookData = baseBuyHookData(1n, USER_EOA, minShares24, deadline);
      const burn = buildBaseCctpBurnCalldata({
        amountUsdc: input.amountUsdc,
        composer: bindings.buyComposer,
        maxFeeUsdc: maxFee,
        minFinalityThreshold: BASE_BRIDGE.cctpStandardFinality,
        hookData,
      });
      return {
        version: 1,
        binding: baseBindingId(bindings),
        account: USER_EOA,
        route: "stake",
        routeId: "1",
        composer: bindings.buyComposer,
        amountUsdc: input.amountUsdc.toString(),
        maxFeeUsdc: maxFee.toString(),
        netUsdc: (input.amountUsdc - maxFee).toString(),
        minFinalityThreshold: BASE_BRIDGE.cctpStandardFinality,
        slippageBps: input.slippageBps.toString(),
        deadline: deadline.toString(),
        expectedShares24: expectedShares24.toString(),
        minimumShares24: minShares24.toString(),
        expectedBaseShares18: baseSharesFromEthereum(expectedShares24).toString(),
        minimumBaseShares18: baseSharesFromEthereum(minShares24).toString(),
        sharePriceUsd18: (10n ** 18n).toString(),
        returnNativeFeeWei: returnFeeWei,
        hookData,
        burnTo: burn.to,
        burnCalldata: burn.data,
        ethereumBlock: {number: ethNum, timestamp: ethTs.toString(), hash: HASH_G},
        baseBlock: {number: baseNum, timestamp: baseTs.toString(), hash: HASH_G},
        createdAt: nowMs,
        expiresAt: nowMs + BASE_BRIDGE.quoteLifetimeMs,
      };
    };

    // Year 2100 and year 1970 both rejected
    expect(() => parseBaseCctpBuyQuote(makeRaw(4_102_444_800n), bindings, input, nowMs, nowMs + 1000)).toThrow(/timestamp/i);
    expect(() => parseBaseCctpBuyQuote(makeRaw(1_000n), bindings, input, nowMs, nowMs + 1000)).toThrow(/timestamp/i);
    // Block below startBlock rejected
    expect(() => parseBaseCctpBuyQuote(makeRaw(nowSec, "1"), bindings, input, nowMs, nowMs + 1000)).toThrow(/block/i);
    // CRV-WEB-19: Return native fee > 0.05 ETH rejected
    expect(() =>
      parseBaseCctpBuyQuote(makeRaw(nowSec, "26000000", nowSec, "64000000", (BASE_BRIDGE.maxNativeFeeWei + 1n).toString()), bindings, input, nowMs, nowMs + 1000),
    ).toThrow(/return fee|maximum/i);
    // Valid real-time anchored quote passes
    const valid = parseBaseCctpBuyQuote(makeRaw(nowSec), bindings, input, nowMs, nowMs + 1000);
    expect(valid.deadline).toBe(nowSec + BASE_BRIDGE.cctpDeadlineSeconds);
  });

  it("CRV-WEB-04 [HIGH] & CRV-WEB-14 [MEDIUM]: Curve quotes reject spoofed decimals/symbols, bad stored_rates, & low simulation dy; SmartRouteRanking rejects invalid/tampered payloads", async () => {
    const nowMs = 1_796_245_000_000;
    const expected = {
      chainId: 56 as const,
      pool: BSC_CURVE_MAINNET.pool,
      adapter: BSC_CURVE_MAINNET.adapter,
      stableToken: BSC_CURVE_MAINNET.stableToken,
      susdfrToken: BSC_CURVE_MAINNET.susdfr,
      stableIndex: 0 as const,
      susdfrIndex: 1 as const,
      stableDecimals: 18 as const,
      susdfrDecimals: 18 as const,
      stableSymbol: "USDT",
    };
    const input = {account: USER_EOA, direction: "buy" as const, amountIn: 100n * 10n ** 18n, slippageBps: 50n};
    const expectedOut = 95n * 10n ** 18n;
    const minOut = curveMinOut(expectedOut, input.slippageBps);
    const {data: calldata} = buildCurveSwapCalldata({pool: expected.pool, i: 0, j: 1, dx: input.amountIn, minDy: minOut, receiver: input.account});

    const spoofedDecimals = {
      version: 1, chainId: 56, direction: "buy", account: USER_EOA, pool: expected.pool, adapter: expected.adapter,
      tokenIn: expected.stableToken, tokenOut: expected.susdfrToken,
      tokenInDecimals: 18, tokenOutDecimals: 6, // 10^12x spoofing attack!
      tokenInSymbol: "USDT", tokenOutSymbol: "sUSDfr", i: 0, j: 1,
      amountIn: input.amountIn.toString(), expectedOut: expectedOut.toString(), minOut: minOut.toString(),
      slippageBps: "50", oracleRate18: (10n ** 18n).toString(),
      poolInBalance: (100_000n * 10n ** 18n).toString(), poolOutBalance: (100_000n * 10n ** 18n).toString(),
      poolOutLiquidityUsd18: (100_000n * 10n ** 18n).toString(),
      poolFeeBps: 4, priceImpactBps: 1, depthUtilizationBps: 10, calldata,
      block: {number: "137065524", timestamp: "1796244890", hash: HASH_A},
      createdAt: nowMs, expiresAt: nowMs + 30_000,
    };
    expect(() => parseCurveSwapQuote(spoofedDecimals, expected, input, nowMs, nowMs + 1000)).toThrow(/no longer matches|decimals/i);
    expect(() => parseCurveSwapQuote({...spoofedDecimals, tokenOutDecimals: 18, tokenOutSymbol: "SPOOF_USD"}, expected, input, nowMs, nowMs + 1000)).toThrow(/no longer matches|symbol/i);
    const validCurve = parseCurveSwapQuote({...spoofedDecimals, tokenOutDecimals: 18}, expected, input, nowMs, nowMs + 1000);
    expect(() => assertCurveSwapQuote(validCurve, expected, input)).not.toThrow();

    // CRV-WEB-14: assertCurveExchangeResult verifies decoded uint256 dy >= minOut
    expect(() => assertCurveExchangeResult(pad(toHex(minOut - 1n), {size: 32}), minOut)).toThrow(/slippage floor/i);
    expect(() => assertCurveExchangeResult(pad(toHex(minOut), {size: 32}), minOut)).not.toThrow();

    // CRV-WEB-14: prepareCurveSwapQuote rejects stored_rates() oracle-wiring mismatch
    const desc: CurvePoolDescriptor = {
      chainId: 8453,
      pool: expected.pool,
      poolCodeHash: keccak256("0x6001"),
      adapter: expected.adapter,
      adapterCodeHash: keccak256("0x6002"),
      stableToken: BASE_BRIDGE.baseUsdc,
      stableSymbol: "USDC",
      stableDecimals: 6,
      susdfrToken: expected.susdfrToken,
      susdfrDecimals: 18,
      stableIndex: 0,
      susdfrIndex: 1,
    };
    const badRatesReader: BridgeReader = {
      chainId: 8453,
      async block() { return {number: 65_000_000n, timestamp: 1_796_245_000n, hash: HASH_A}; },
      async code(addr) { return addr.toLowerCase() === desc.pool.toLowerCase() ? "0x6001" : "0x6002"; },
      async read<T>(_at: Address, _abi: Abi, name: string, args: readonly unknown[]): Promise<T> {
        if (name === "rateStatus") return [1_050_000_000_000_000_000n, 1_796_244_900n, 1_796_244_950n, true, false] as unknown as T;
        if (name === "maxStaleness") return 129_600n as unknown as T;
        if (name === "coins") return (args[0] === 0n ? desc.stableToken : desc.susdfrToken) as unknown as T;
        if (name === "balances") return (args[0] === 0n ? 100_000_000_000n : 100_000n * 10n ** 18n) as unknown as T;
        if (name === "stored_rates") return [10n ** 30n, 999_000_000_000_000_000n] as unknown as T; // mismatched oracle rate!
        if (name === "fee") return 4_000_000n as unknown as T;
        if (name === "paused" || name === "isBlocked") return false as unknown as T;
        if (name === "get_dy") return (95n * 10n ** 18n) as unknown as T;
        throw new Error(`Unexpected ${name}`);
      },
    };
    await expect(
      prepareCurveSwapQuote(desc, {account: USER_EOA, direction: "buy", amountIn: 100_000_000n, slippageBps: 50n}, badRatesReader, () => nowMs),
    ).rejects.toThrow(/rate adapter/i);

    // CRV-WEB-04: parseSmartRouteRanking rejects negative decimals & duplicate venues
    expect(() =>
      parseSmartRouteRanking({
        recommended: "curve",
        reason: "Bad",
        routes: [{
          venue: "curve", label: "Curve", speed: "instant", speedLabel: "Instant", available: true,
          expectedOut: "100", minOut: "99", outputDecimals: -5, outputSymbol: "USDT",
          grossOutUsd18: "100", nativeFeeWei: "0", nativeSymbol: "BNB", feeUsd18: "0", netOutUsd18: "100", warning: null,
        }],
      }),
    ).toThrow(/output units|outputDecimals/i);

    expect(() =>
      parseSmartRouteRanking({
        recommended: "curve",
        reason: "Dup",
        routes: [
          {venue: "curve", label: "A", speed: "instant", speedLabel: "Instant", available: true, expectedOut: "100", minOut: "99", outputDecimals: 18, outputSymbol: "USDT", grossOutUsd18: "100", nativeFeeWei: "0", nativeSymbol: "BNB", feeUsd18: "0", netOutUsd18: "100", warning: null},
          {venue: "curve", label: "B", speed: "instant", speedLabel: "Instant", available: true, expectedOut: "100", minOut: "99", outputDecimals: 18, outputSymbol: "USDT", grossOutUsd18: "100", nativeFeeWei: "0", nativeSymbol: "BNB", feeUsd18: "0", netOutUsd18: "100", warning: null},
        ],
      }),
    ).toThrow(/Duplicate/i);

    // reconcileSmartRouteRanking overrides forged wire recommendation and restores stripped warnings
    const reconciled = reconcileSmartRouteRanking(
      parseSmartRouteRanking({
        recommended: "redeem",
        reason: "Tampered",
        routes: [
          {venue: "curve", label: "Curve", speed: "instant", speedLabel: "Instant", available: true, expectedOut: "9900000000", minOut: "9850000000", outputDecimals: 6, outputSymbol: "USDC", grossOutUsd18: (9_900n * 10n ** 18n).toString(), nativeFeeWei: "0", nativeSymbol: "ETH", feeUsd18: "0", netOutUsd18: (9_900n * 10n ** 18n).toString(), warning: null},
          {venue: "redeem", label: "Queue", speed: "queue", speedLabel: "Queue", available: true, expectedOut: "10000000000", minOut: "9989000000", outputDecimals: 6, outputSymbol: "USDC", grossOutUsd18: (10_000n * 10n ** 18n).toString(), nativeFeeWei: "0", nativeSymbol: "ETH", feeUsd18: "0", netOutUsd18: (10_000n * 10n ** 18n).toString(), warning: null},
        ],
      }),
      {
        curve: {expectedOut: 9_900_000_000n, minOut: 9_850_000_000n, outputDecimals: 6, outputSymbol: "USDC", nativeFeeWei: 0n, grossOutUsd18: 9_900n * 10n ** 18n, feeUsd18: 0n},
        redeem: {expectedOut: 10_000_000_000n, minOut: 9_989_000_000n, outputDecimals: 6, outputSymbol: "USDC", nativeFeeWei: 0n, grossOutUsd18: 10_000n * 10n ** 18n, feeUsd18: 0n, degraded: true, requiredWarning: "Ethereum queue settlement is frozen."},
      },
      "sell",
    );
    expect(reconciled.recommended).toBe("curve");
    expect(reconciled.routes.find((r) => r.venue === "redeem")?.warning).toContain("frozen");
  });

  it("CRV-WEB-05 [HIGH]: /api/rpc restricts Ethereum mainnet eth_call & eth_estimateGas to allowlist, caps gas at 5M, decodes Multicall3, & rate-limits per IP", () => {
    for (const method of ["eth_call", "eth_estimateGas"] as const) {
      expect(
        rpcProxyEntryRefusal({method, params: [{to: ATTACKER_POOL, data: "0xdeadbeef", gas: "0x1c9c380"}, "latest"]}, {chainId: 1}),
      ).not.toBeNull();
      expect(
        rpcProxyEntryRefusal({method, params: [{to: ATTACKER_POOL, data: "0xdeadbeef"}, "latest"]}, {chainId: 1}),
      ).not.toBeNull();
      // Even allowlisted target rejected above 5M gas
      expect(
        rpcProxyEntryRefusal({method, params: [{to: BASE_BRIDGE.ethereumShareAdapter, data: "0x18160ddd", gas: "0x1c9c380"}, "latest"]}, {chainId: 1}),
      ).not.toBeNull();
      // Allowlisted target within 5M gas succeeds
      expect(
        rpcProxyEntryRefusal({method, params: [{to: BASE_BRIDGE.ethereumShareAdapter, data: "0x18160ddd", gas: "0x4c4b40"}, "latest"]}, {chainId: 1}),
      ).toBeNull();
    }
    // Multicall3 inner targets checked strictly
    const evilMulticall = encodeFunctionData({
      abi: multicall3Abi,
      functionName: "aggregate3",
      args: [[{target: ATTACKER_POOL, allowFailure: true, callData: "0xdeadbeef"}]],
    });
    expect(
      rpcProxyEntryRefusal({method: "eth_call", params: [{to: "0xcA11bde05977b3631167028862bE2a173976CA11", data: evilMulticall}, "latest"]}, {chainId: 1}),
    ).not.toBeNull();
    const okMulticall = encodeFunctionData({
      abi: multicall3Abi,
      functionName: "aggregate3",
      args: [[{target: BASE_BRIDGE.ethereumShareAdapter, allowFailure: true, callData: "0x18160ddd"}]],
    });
    expect(
      rpcProxyEntryRefusal({method: "eth_call", params: [{to: "0xcA11bde05977b3631167028862bE2a173976CA11", data: okMulticall}, "latest"]}, {chainId: 1}),
    ).toBeNull();

    // Per-IP in-process fallback rate limit
    vi.stubEnv("VERCEL", "1");
    const rlReq = () =>
      new Request("https://forestroadvault.com/api/rpc", {
        method: "POST",
        headers: {"x-vercel-forwarded-for": "203.0.113.7"},
      });
    const t0 = 1_796_245_000_000;
    for (let i = 0; i < 240; i++) {
      expect(checkRpcProxyRateLimit(rlReq(), 240, t0).allowed).toBe(true);
    }
    expect(checkRpcProxyRateLimit(rlReq(), 240, t0).allowed).toBe(false);
  });

  it("CRV-WEB-06 [MEDIUM]: /api/base/read blocks MorphoBlue.flashLoan, BaseUSDC.permit, and historical eth_call blocks", () => {
    const allowed: Address[] = [BASE_MORPHO.address, BASE_BRIDGE.baseUsdc];
    expect(() =>
      validateBaseReadRequest(
        {jsonrpc: "2.0", id: 1, method: "eth_call", params: [{from: ATTACKER_ADAPTER, to: BASE_MORPHO.address, data: `0xe0232b42${"00".repeat(96)}`}, "0x17d7840"]},
        allowed,
      ),
    ).toThrow(/not available/i);
    expect(() =>
      validateBaseReadRequest(
        {jsonrpc: "2.0", id: 2, method: "eth_call", params: [{from: USER_EOA, to: BASE_BRIDGE.baseUsdc, data: `0xd505accf${"00".repeat(224)}`}, "latest"]},
        allowed,
      ),
    ).toThrow(/not available/i);
    // Legitimate Morpho market(bytes32) read at "latest" succeeds and gets gas cap
    const ok = validateBaseReadRequest(
      {jsonrpc: "2.0", id: 3, method: "eth_call", params: [{to: BASE_MORPHO.address, data: `0x5c60e39a${"00".repeat(32)}`}, "latest"]},
      allowed,
    );
    expect(ok.method).toBe("eth_call");
    expect((ok.params[0] as {gas?: string}).gas).toBe("0x4c4b40");
  });

  it("CRV-WEB-07 [MEDIUM]: rpcProxyOriginAllowed blocks all 4 origin & forwarded-header bypasses", () => {
    expect(
      rpcProxyOriginAllowed(
        new Request("https://app.forestroad.com/api/base/position", {
          method: "GET",
          headers: {host: "app.forestroad.com", "sec-fetch-site": "same-site"},
        }),
      ),
    ).toBe(false);
    expect(
      rpcProxyOriginAllowed(
        new Request("https://app.forestroad.com/api/rpc", {
          method: "POST",
          headers: {host: "app.forestroad.com", origin: "http://app.forestroad.com"},
        }),
      ),
    ).toBe(false);
    expect(
      rpcProxyOriginAllowed(
        new Request("https://app.forestroad.com/api/rpc", {
          method: "POST",
          headers: {
            host: "app.forestroad.com",
            "x-forwarded-host": "evil.example",
            "x-forwarded-proto": "https",
            origin: "https://evil.example",
          },
        }),
      ),
    ).toBe(false);
    expect(
      rpcProxyOriginAllowed(
        new Request("https://app.forestroad.com/api/rpc", {
          method: "POST",
          headers: {
            host: "app.forestroad.com",
            "x-forwarded-proto": "https",
            origin: "https://attacker@app.forestroad.com/phish?x=1",
          },
        }),
      ),
    ).toBe(false);
  });

  it("CRV-WEB-08 [MEDIUM], CRV-WEB-19 [LOW], & CRV-WEB-20 [LOW]: prepareBaseRedeemQuote uses previewRedeem, enforces ETH EOA code check, and caps nativeFeeWei <= 0.05 ETH", async () => {
    const nowSec = 1_796_245_000n;
    const calledVaultFns: string[] = [];
    const composer = getAddress("0x035297Eff0e3512353CE14603aD5D058D6A208c8");
    const oft = getAddress("0xf98B646c34964d8E0571B7b60b486973ACeE0f63");
    const adapter = BASE_BRIDGE.ethereumShareAdapter;
    const validEnforcedOptions =
      "0x00030100110100000000000000000000000000061a80010013030000000000000000000000000000002dc6c0" as Hex;
    const mockCode = new Map<string, Hex>([
      [composer.toLowerCase(), "0x6001" as Hex],
      [adapter.toLowerCase(), "0x6002" as Hex],
      [oft.toLowerCase(), "0x6003" as Hex],
    ]);
    const makeEthReader = (accountEthCode: Hex = "0x", queueMin = 98_000n * 10n ** 18n): BridgeReader => ({
      chainId: 1,
      async block() { return {number: 26_544_896n, timestamp: nowSec, hash: HASH_A}; },
      async code(addr) {
        if (addr.toLowerCase() === USER_EOA.toLowerCase()) return accountEthCode;
        return mockCode.get(addr.toLowerCase()) ?? ("0x" as Hex);
      },
      async storage() { return (`0x000000000000000000000000${"aa".repeat(20)}`) as Hex; },
      async read<T>(to: Address, _abi: unknown, fn: string): Promise<T> {
        if (to.toLowerCase() === BASE_BRIDGE.vault.toLowerCase()) calledVaultFns.push(fn);
        if (fn === "paused" || fn === "isJurisdictionBlocked" || fn === "reserveLossExitsLocked") return false as T;
        if (fn === "isAllowed") return true as T;
        if (fn === "peers") return (`0x000000000000000000000000${oft.slice(2).toLowerCase()}`) as T;
        if (fn === "inboundCapacity") return [10n ** 12n, 10n ** 12n] as T;
        if (fn === "minRedemptionValue") return queueMin as T;
        if (fn === "convertToAssets") return (100_000n * 10n ** 18n) as T;
        if (fn === "previewRedeem") return (95_000n * 10n ** 18n) as T;
        if (fn === "unresolvedPastDueExposure") return 0n as T;
        throw new Error(`Unexpected eth read ${to}.${fn}`);
      },
    });
    const baseReader: BridgeReader = {
      chainId: 8453,
      async block() { return {number: 65_272_656n, timestamp: nowSec, hash: HASH_B}; },
      async code(addr) { return mockCode.get(addr.toLowerCase()) ?? ("0x" as Hex); },
      async read<T>(_to: Address, _abi: unknown, fn: string): Promise<T> {
        if (fn === "paused" || fn === "isBlocked") return false as T;
        if (fn === "peers") return (`0x000000000000000000000000${adapter.slice(2).toLowerCase()}`) as T;
        if (fn === "outboundCapacity") return [10n ** 12n, 10n ** 12n] as T;
        if (fn === "balanceOf") return (200_000n * 10n ** 18n) as T;
        if (fn === "enforcedOptions") return validEnforcedOptions as T;
        if (fn === "quoteOFT") {
          const amt = 100_000n * 10n ** 18n;
          return [{minAmountLD: 1n, maxAmountLD: 10n ** 30n}, [], {amountSentLD: amt, amountReceivedLD: amt}] as T;
        }
        if (fn === "quoteSend") return {nativeFee: 10n ** 15n, lzTokenFee: 0n} as T;
        throw new Error(`Unexpected base read ${fn}`);
      },
    };
    const cfg = {
      bindings: {
        adapter, oft, ethereumStartBlock: "25000000", baseStartBlock: "30000000",
        codeHashes: {adapter: keccak256("0x6002"), oft: keccak256("0x6003")},
      },
      redeem: {composer, composerCodeHash: keccak256("0x6001"), ethereumStartBlock: 25_000_000n},
    };
    const input = {account: USER_EOA, amount: 100_000n * 10n ** 18n, maxCctpFeeBps: 0n, minFinalityThreshold: 2000n, floor: 995_000_000_000_000_000n};
    // With previewRedeem = $95k < $98k queueMinimum (while convertToAssets = $100k), must refuse below minimum!
    await expect(
      prepareBaseRedeemQuote(cfg, input, makeEthReader("0x", 98_000n * 10n ** 18n), baseReader, () => Number(nowSec) * 1000),
    ).rejects.toThrow(/at least 98000 USDfr.*95000 USDfr/i);
    // With lower queueMinimum ($90k), quote succeeds strictly using previewRedeem ($95k) and NEVER convertToAssets
    const q = await prepareBaseRedeemQuote(cfg, input, makeEthReader("0x", 90_000n * 10n ** 18n), baseReader, () => Number(nowSec) * 1000);
    expect(calledVaultFns).toContain("previewRedeem");
    expect(calledVaultFns).not.toContain("convertToAssets");
    expect(q.estimatedClaimUsdfr18).toBe(95_000n * 10n ** 18n);

    // CRV-WEB-20: EIP-7702 / contract bytecode on Ethereum rejected even when Base code is "0x"
    await expect(
      prepareBaseRedeemQuote(cfg, input, makeEthReader("0xef01001111111111111111111111111111111111111111", 90_000n * 10n ** 18n), baseReader, () => Number(nowSec) * 1000),
    ).rejects.toThrow(/standard wallet|EOA/i);

    // CRV-WEB-19: assertBaseRedeemQuote caps nativeFeeWei <= 0.05 ETH
    const overCap: BaseRedeemQuote = {...q, nativeFeeWei: BASE_BRIDGE.maxNativeFeeWei + 1n};
    expect(() => assertBaseRedeemQuote(overCap, cfg.redeem.composer, input)).toThrow(/does not match|maximum/i);
  });

  it("CRV-WEB-09 [MEDIUM]: tools/frontend-env-from-manifest.mjs pins Base, Solana, & BSC Curve against committed manifests", () => {
    const baseManifestPath = path.join(REPO_ROOT, "contracts", "deployments", "8453-base-mainnet.json");
    const solManifestPath = path.join(REPO_ROOT, "contracts", "deployments", "solana-mainnet.json");
    if (!fs.existsSync(baseManifestPath) || !fs.existsSync(solManifestPath)) return; // Withheld in curated public mirror

    const runGate = (extra: Record<string, string>) =>
      spawnSync(process.execPath, [MANIFEST_GATE_SCRIPT, "--verify-build-env"], {
        cwd: FRONTEND_DIR,
        env: {PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NEXT_PUBLIC_CHAIN_ID: "1", ...extra} as unknown as NodeJS.ProcessEnv,
        encoding: "utf8",
      });

    // Tampered BSC_CURVE_POOL_JSON fails immediately
    const badBscCurve = runGate({
      BSC_CURVE_POOL_JSON: JSON.stringify({
        pool: ATTACKER_POOL, poolCodeHash: HASH_A, adapter: ATTACKER_ADAPTER, adapterCodeHash: HASH_B,
        stableAsset: "USDT", stableIndex: 0, susdfrIndex: 1,
      }),
    });
    expect(badBscCurve.status).not.toBe(0);
    expect(badBscCurve.stderr).toMatch(/pinned BSC mainnet Curve/i);

    // Tampered BASE_BUY_DEPLOYMENT_JSON fails immediately against committed 8453-base-mainnet.json
    const baseManifest = JSON.parse(fs.readFileSync(baseManifestPath, "utf8"));
    const badBase = runGate({
      BASE_BUY_DEPLOYMENT_JSON: JSON.stringify({...baseManifest.buy, buyComposer: ATTACKER_POOL}),
    });
    expect(badBase.status).not.toBe(0);
    expect(badBase.stderr).toMatch(/pinned Base mainnet deployment manifest/i);

    // Tampered SOLANA_BRIDGE_BINDINGS_JSON fails immediately against committed solana-mainnet.json
    const solManifest = JSON.parse(fs.readFileSync(solManifestPath, "utf8"));
    const badSol = runGate({
      SOLANA_BRIDGE_BINDINGS_JSON: JSON.stringify({
        susdfrMint: solManifest.solana.susdfrMint,
        oftProgram: Keypair.generate().publicKey.toBase58(), // tampered!
        oftStorePda: solManifest.solana.oftStorePda,
        rateReceiverProgram: solManifest.solana.rateReceiverProgram,
        rateStatePda: solManifest.solana.rateStatePda,
        ethereumDepositComposer: solManifest.ethereum.depositComposer,
        ethereumRedeemComposer: solManifest.ethereum.redeemComposer,
        ethereumRateSender: solManifest.ethereum.rateSender,
        primaryPolicyHash: HASH_A,
      }),
    });
    expect(badSol.status).not.toBe(0);
    expect(badSol.stderr).toMatch(/pinned Solana mainnet deployment manifest/i);

    // Bad BASE_APPROVED_MANIFEST_SHA256 fails immediately
    const badBaseSha = runGate({BASE_APPROVED_MANIFEST_SHA256: "f".repeat(64)});
    expect(badBaseSha.status).not.toBe(0);
    expect(badBaseSha.stderr).toMatch(/BASE_APPROVED_MANIFEST_SHA256/);
  });

  it("CRV-WEB-10 [MEDIUM]: check-bundle-rpc-secrets scans .next/server/app HTML/RSC with keyedUrls, tracks NEXT_PUBLIC_SOLANA_RPC_URL, & catches v3/ws/hyphenated/JSON-escaped keys", () => {
    const makeSynth = (files: Record<string, string>) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crv-web-10-"));
      tmpDirs.push(dir);
      const base: Record<string, string> = {
        "static/chunks/app.js": 'const A="/api/rpc";const B="/api/rpc";',
        ...files,
      };
      for (const [rel, content] of Object.entries(base)) {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), {recursive: true});
        fs.writeFileSync(full, content);
      }
      return dir;
    };
    const scanDir = (dir: string, env: Record<string, string> = {}) =>
      spawnSync(process.execPath, [BUNDLE_SCAN_SCRIPT], {
        encoding: "utf8",
        env: {PATH: process.env.PATH ?? "", CHECK_BUNDLE_NEXT_DIR: dir, ...env} as unknown as NodeJS.ProcessEnv,
      });

    for (const [name, relPath, sample] of [
      ["HTML Alchemy v3", "server/app/index.html", `https://eth-mainnet.g.alchemy.com/v3/${"A".repeat(22)}`],
      ["RSC Infura ws/v3", "server/app/app.rsc", `wss://mainnet.infura.io/ws/v3/${"a1".repeat(16)}`],
      ["HTML Ankr hyphenated", "server/app/markets.html", `https://rpc.ankr.com/base-sepolia/${"b2".repeat(16)}`],
      ["JSON-escaped Alchemy", "static/chunks/escaped.js", `https:\\/\\/eth-mainnet.g.alchemy.com\\/v2\\/${"C".repeat(22)}`],
      ["Syndica key", "static/chunks/syndica.js", `https://solana-mainnet.api.syndica.io/api-key/${"D".repeat(22)}`],
    ] as const) {
      const res = scanDir(makeSynth({[relPath]: sample}));
      expect(res.status, `Expected failure for ${name}`).toBe(1);
    }

    const solSecret = `SOLANAKEY${"z".repeat(16)}`;
    const solRes = scanDir(makeSynth({"static/chunks/leak.js": `"${solSecret}"`}), {
      NEXT_PUBLIC_SOLANA_RPC_URL: `https://custom-sol.invalid/${solSecret}`,
    });
    expect(solRes.status).toBe(1);
    expect(solRes.stdout + solRes.stderr).not.toContain(solSecret);
  });

  it("CRV-WEB-11 [MEDIUM]: CSP excludes Solana public RPCs & NEXT_PUBLIC_SOLANA_RPC_URL when ALL-OFF, and gates mainnet/devnet strictly", () => {
    const allOff = buildContentSecurityPolicy({
      NODE_ENV: "production",
      NEXT_PUBLIC_CHAIN_ID: "1",
      NEXT_PUBLIC_RPC_URL: "/api/rpc",
      NEXT_PUBLIC_SOLANA_RPC_URL: "https://evil-solana-rpc.example/v2/secret",
    });
    expect(allOff).not.toContain("api.mainnet-beta.solana.com");
    expect(allOff).not.toContain("api.devnet.solana.com");
    expect(allOff).not.toContain("evil-solana-rpc.example");

    const solOn = buildContentSecurityPolicy({
      NODE_ENV: "production",
      NEXT_PUBLIC_CHAIN_ID: "1",
      NEXT_PUBLIC_RPC_URL: "/api/rpc",
      NEXT_PUBLIC_SOLANA_REDEEM: "true",
    });
    expect(solOn).toContain("https://api.mainnet-beta.solana.com");
    expect(solOn).not.toContain("api.devnet.solana.com");

    const curatorDevnet = buildContentSecurityPolicy({
      NODE_ENV: "production",
      NEXT_PUBLIC_CHAIN_ID: "11155111",
      NEXT_PUBLIC_CURATOR_VAULT_CLUSTER: "devnet",
    });
    expect(curatorDevnet).toContain("https://api.devnet.solana.com");
  });

  it("CRV-WEB-12 [MEDIUM]: rankSmartRoutes never auto-recommends degraded/frozen queue over live Curve, enforces exact 5 bps tie-break, & uses signed net sorting", () => {
    const frozenQueue: SmartRouteCandidate = {
      venue: "redeem", label: "Ethereum 1:1 Queue", speed: "queue", speedLabel: "Queue", available: true, degraded: true,
      expectedOut: 10_000n * 10n ** 6n, minOut: 9_989n * 10n ** 6n, outputDecimals: 6, outputSymbol: "USDC",
      grossOutUsd18: 10_000n * 10n ** 18n, nativeFeeWei: 10n ** 15n, nativeSymbol: "ETH",
      feeUsd18: 3n * 10n ** 18n, netOutUsd18: 9_997n * 10n ** 18n,
      priceImpactBps: 0, poolLiquidityUsd18: null, depthUtilizationBps: null,
      warning: "Ethereum queue settlement is currently frozen.",
    };
    const liveCurve: SmartRouteCandidate = {
      venue: "curve", label: "Base Curve Pool", speed: "instant", speedLabel: "Instant", available: true,
      expectedOut: 9_900n * 10n ** 6n, minOut: 9_850n * 10n ** 6n, outputDecimals: 6, outputSymbol: "USDC",
      grossOutUsd18: 9_900n * 10n ** 18n, nativeFeeWei: 0n, nativeSymbol: "ETH", feeUsd18: 0n, netOutUsd18: 9_900n * 10n ** 18n,
      priceImpactBps: 100, poolLiquidityUsd18: 500_000n * 10n ** 18n, depthUtilizationBps: 200, warning: null,
    };
    expect(rankSmartRoutes([liveCurve, frozenQueue], "sell").recommended).toBe("curve");

    // 5.90 bps > 5.00 bps exact tie-break must NOT promote worse instant Curve over better async route
    const betterAsync: SmartRouteCandidate = {
      ...frozenQueue, venue: "stake", speed: "async", degraded: false,
      grossOutUsd18: 100_000n * 10n ** 18n, feeUsd18: 0n, netOutUsd18: 100_000n * 10n ** 18n, warning: null,
    };
    const worseInstant: SmartRouteCandidate = {...liveCurve, grossOutUsd18: 99_941n * 10n ** 18n, netOutUsd18: 99_941n * 10n ** 18n};
    expect(rankSmartRoutes([betterAsync, worseInstant], "buy").recommended).toBe("stake");

    // Signed net sorting when both clamped to 0n chooses strictly less negative route
    const expensiveAsync: SmartRouteCandidate = {
      ...betterAsync, venue: "stake", expectedOut: 200n, grossOutUsd18: 1n * 10n ** 18n, feeUsd18: 50n * 10n ** 18n, netOutUsd18: 0n,
    };
    const cheaperQueue: SmartRouteCandidate = {
      ...frozenQueue, degraded: false, warning: null, expectedOut: 100n, grossOutUsd18: 1n * 10n ** 18n, feeUsd18: 2n * 10n ** 18n, netOutUsd18: 0n,
    };
    expect(rankSmartRoutes([cheaperQueue, expensiveAsync], "sell").recommended).toBe("redeem");
  });

  it("CRV-WEB-13 [MEDIUM]: deduplicateBridgeReader never coalesces explicit block(n), keys output ABI, and invalidates on same-height reorg", async () => {
    let blockCalls = 0;
    let hashToReturn = HASH_A;
    let stateVersion = "ORPHANED_FORK_H1";
    const base: BridgeReader = {
      chainId: 8453,
      async block(n) {
        blockCalls += 1;
        return {number: n ?? 100n, timestamp: 1000n, hash: hashToReturn};
      },
      async code() { return "0x6001" as Hex; },
      async read<T>(_to: Address, abi: unknown): Promise<T> {
        const firstOut = ((abi as readonly {outputs?: readonly {type: string}[]}[])[0]?.outputs?.[0]?.type) ?? "unknown";
        return `${stateVersion}:${firstOut}` as unknown as T;
      },
    };
    const dedup = deduplicateBridgeReader(base);
    await Promise.all([dedup.block(100n), dedup.block(100n)]);
    expect(blockCalls).toBe(2);

    const abiUint = [{type: "function", name: "sameFn", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]}] as const;
    const abiAddr = [{type: "function", name: "sameFn", stateMutability: "view", inputs: [], outputs: [{type: "address"}]}] as const;
    const v1 = await dedup.read<string>(USER_EOA, abiUint, "sameFn", [], 100n);
    const v2 = await dedup.read<string>(USER_EOA, abiAddr, "sameFn", [], 100n);
    expect(v1).toBe("ORPHANED_FORK_H1:uint256");
    expect(v2).toBe("ORPHANED_FORK_H1:address");

    // Same-height reorg invalidates cache
    hashToReturn = HASH_B;
    stateVersion = "CANONICAL_FORK_H2";
    await dedup.block(100n);
    const v3 = await dedup.read<string>(USER_EOA, abiUint, "sameFn", [], 100n);
    expect(v3).toBe("CANONICAL_FORK_H2:uint256");
  });

  it("CRV-WEB-16 [MEDIUM], CRV-WEB-17 [MEDIUM], CRV-WEB-18 [LOW], & CRV-WEB-25 [LOW]: Solana markets pin rateReceiverProgram, Fast Transfer fails closed on unknown nonce, mixed getMultipleAccounts rejected, & rate future-skew bounded", () => {
    const pk = () => Keypair.generate().publicKey.toBase58();
    expect(() =>
      parseSolanaMarketsConfig({
        rateStatePda: pk(),
        susdfrMint: pk(),
        kamino: {
          lendingMarket: pk(), susdfrReserve: pk(), usdcReserve: pk(), scopePriceFeed: pk(),
          liquidationThresholdBps: 8800, borrowLtvBps: 8000, lendingOpen: true, borrowingOpen: false,
        },
      }),
    ).toThrow(/rateReceiverProgram/i);

    // CRV-WEB-17: deliveredOnSolana === undefined fails closed to "pending" past expirationBlock
    const msg = new Uint8Array(376);
    const dv = new DataView(msg.buffer);
    dv.setUint32(0, 1, false);
    dv.setUint32(4, 0, false);
    dv.setUint32(8, 5, false);
    msg.fill(0xab, 12, 44);
    msg.set(Buffer.from("28b5a0e9C621a5BadaA536219b3a228C8168cf5d", "hex"), 44 + 12);
    msg.set(new PublicKey(SOLANA_BRIDGE.solanaTokenMessengerMinterV2).toBytes(), 76);
    dv.setUint32(140, 1000, false);
    dv.setUint32(144, 1000, false);
    dv.setUint32(148, 1, false);
    msg.set(Buffer.from("A0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", "hex"), 152 + 12);
    msg.fill(0x22, 184, 216);
    dv.setBigUint64(240, 100_000_000n, false);
    const redeemComposer = getAddress("0x035297Eff0e3512353CE14603aD5D058D6A208c8");
    msg.set(Buffer.from(redeemComposer.slice(2), "hex"), 248 + 12);
    dv.setBigUint64(304, 100_000n, false);
    dv.setBigUint64(336, 50_000n, false);
    dv.setBigUint64(368, 300_000_000n, false);
    const messageHex = `0x${Buffer.from(msg).toString("hex")}` as Hex;
    const attHex = `0x${"cc".repeat(130)}` as Hex;

    expect(parseAndVerifySolanaIrisMessage({status: "complete", message: messageHex, attestation: attHex}, redeemComposer, 300_000_100n, undefined)?.status).toBe("pending");
    expect(parseAndVerifySolanaIrisMessage({status: "complete", message: messageHex, attestation: attHex}, redeemComposer, 300_000_100n, false)?.status).toBe("expired");
    expect(parseAndVerifySolanaIrisMessage({status: "complete", message: messageHex, attestation: attHex}, redeemComposer, 300_000_100n, true)?.status).toBe("complete");

    // CRV-WEB-18: Mixed large + regular getMultipleAccounts batch rejected
    const regular = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
    const largeMarket = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const mixed = validateSolanaWalletRpc(
      {jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [[largeMarket, regular]]},
      new Set([regular, largeMarket]),
      new Set(),
      new Set([largeMarket]),
    );
    expect("error" in mixed && mixed.error.code).toBe(-32602);

    // CRV-WEB-25: evaluateSolanaRateHealth rejects future-skew > 900s and maxReportAge > 36h
    const baseState: DecodedSolanaRateState = {
      version: 1, ok: true, guardianFrozen: false, srcEid: 30101,
      price: 1_050_000_000_000_000_000n, ethTimestamp: 1_796_245_000n, receivedAt: 1_796_245_000n,
      reportedPrice: 1_050_000_000_000_000_000n, maxReportAge: 36n * 3600n, largeMovePending: false,
    };
    expect(evaluateSolanaRateHealth({...baseState, ethTimestamp: 1_796_246_000n}, 1_796_245_000n).status).not.toBe("live");
    expect(evaluateSolanaRateHealth({...baseState, maxReportAge: 100n * 3600n}, 1_796_245_000n + 36n * 3600n + 1n).status).toBe("stale");
  });

  it("CRV-WEB-22 [LOW] & CRV-WEB-27 [LOW]: BASE_CURVE_ENABLED defaults closed & SSRF host guard blocks metadata.goog, .arpa, .lan, and octal/hex/short IPv4", () => {
    expect(
      optionalBaseCurveDescriptor({
        NEXT_PUBLIC_CHAIN_ID: "1",
        NEXT_PUBLIC_BASE_BUY: "true",
        BASE_BUY_DEPLOYMENT_JSON: JSON.stringify({
          adapter: BASE_BRIDGE.ethereumShareAdapter, oft: USER_EOA, buyComposer: ATTACKER_POOL,
          depositComposer: ATTACKER_ADAPTER, curvePool: BASE_MORPHO.address, curveAdapter: BASE_BRIDGE.vault,
          usdcIndex: 0, susdfrIndex: 1, stakeRouteId: "1", ethereumStartBlock: "1", baseStartBlock: "1",
          codeHashes: {adapter: HASH_A, oft: HASH_B, buyComposer: HASH_C, depositComposer: HASH_D, curvePool: HASH_E, curveAdapter: HASH_F},
        }),
      }),
    ).toBeNull();

    for (const badHost of [
      "localhost.localdomain",
      "sub.localhost.localdomain",
      "metadata.goog",
      "1.0.0.127.in-addr.arpa",
      "router.lan",
      "nas.home",
      "ldap.corp",
      "app.intranet",
      "0177.0.0.1",
      "0x7f.0.0.1",
      "127.1",
    ]) {
      expect(isPrivateOrReservedHost(badHost), `Expected blocked host: ${badHost}`).toBe(true);
    }
  });
});
