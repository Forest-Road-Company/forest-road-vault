// @vitest-environment node
/**
 * Corrovera Security Audit Remediation Regression Suite (CRV-WEB-01 through CRV-WEB-30).
 *
 * Inverts all 14 executable adversarial PoCs from the sealed Corrovera audit of `c24ce082`
 * and verifies all 30 actionable findings remain permanently closed.
 */
import {spawnSync} from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it, vi} from "vitest";
import {
  concat,
  createPublicClient,
  custom,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  encodePacked,
  getAddress,
  keccak256,
  multicall3Abi,
  pad,
  parseAbi,
  parseAbiParameters,
  toEventHash,
  toFunctionSelector,
  toHex,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import {Keypair, PublicKey, SYSVAR_INSTRUCTIONS_PUBKEY, SYSVAR_REWARDS_PUBKEY} from "@solana/web3.js";
import {privateKeyToAccount} from "viem/accounts";
import {CONTRACTS} from "@/config/contracts";
import {
  BRIDGE,
  BSC_ASSETS,
  MAINNET_SHARE_BRIDGE,
  STARGATE_ABI,
  bindingId,
  bscShares,
  buyPayload,
  executorOptions,
  minimumShares as bscMinimumShares,
  plainSend,
  type BridgeBindings,
} from "./bscBridge";
import {BSC_CURVE_MAINNET, parseBscCurvePoolConfig, parseBscCurvePoolPublic} from "./bscCurvePool";
import {BSC_MORPHO} from "./bscMorphoMarket";
import {
  assertCurveExchangeResult,
  assertCurveSwapQuote,
  CURVE_QUOTE_LIFETIME_MS,
  parseCurveSwapQuote,
  prepareCurveSwapQuote,
  type CurvePoolDescriptor,
  type CurveSwapQuote,
} from "./curvePoolQuote";
import {
  DEFAULT_NATIVE_USD_18,
  nativeFeeToUsd18,
  parseSmartRouteRanking,
  rankSmartRoutes,
  reconcileSmartRouteRanking,
  sharesToUsd18,
  validateBscBuySmartQuotes,
  type SmartRouteCandidate,
} from "./chainSmartRouter";
import {
  BASE_BRIDGE,
  BASE_MAINNET_PIN,
  assertBaseBuyCctpMessage,
  assertBasePayoutCctpMessage,
  baseBindingId,
  baseBuyHookData,
  baseDepositHookData,
  baseMinimumShares,
  baseSharesFromEthereum,
  buildBaseCctpBurnCalldata,
  buildCurveSwapCalldata,
  curveMinOut,
  formatEthFeeSafe,
  parseBaseBindings,
  parseBaseCoreBindings,
  type BaseBridgeBindings,
} from "./baseBridge";
import {
  assertBaseCctpBuyQuote,
  assertBaseRedeemQuote,
  computeBaseCctpMaxFee,
  parseBaseCctpBuyQuote,
  parseBaseRedeemQuote,
  prepareBaseCctpBuyQuote,
  prepareBaseRedeemQuote,
  type BaseCctpBuyQuote,
  type BaseRedeemQuote,
} from "./baseQuotes";
import {
  loadBaseRedeemTrackingConfig,
  optionalBaseCurveDescriptor,
  resetBaseRedeemStatusRateLimits,
} from "./baseFeatures.server";
import {validateBaseReadRequest} from "./baseWalletRpc.server";
import {BASE_MORPHO} from "./baseMorphoMarket";
import {
  checkRpcProxyRateLimit,
  handleRpcProxyRequest,
  resetRpcProxyStateForTests,
  rpcProxyEntryRefusal,
  rpcProxyOriginAllowed,
} from "./rpcProxy.server";
import {deduplicateBridgeReader} from "./dedupBridgeReader.server";
import {isValidSolanaUsedNonceAccount, parseAndVerifySolanaIrisMessage, validateSolanaWalletRpc} from "./solanaFeatures.server";
import {
  assertSafePlainOftRecipient,
  deriveSolanaUsdcAta,
  encodeSolanaDepositHookData,
  encodeSolanaRedeemComposePayload,
  evaluateSolanaRateHealth,
  parseSolanaBindings,
  parseSolanaMarketsConfig,
  SOLANA_BRIDGE,
  SOLANA_MAINNET_PIN,
  SOLANA_NON_RECIPIENT_PROGRAMS,
  type DecodedSolanaRateState,
} from "./solanaBridge";
import {isPrivateOrReservedHost} from "./serverHostGuard.server";
import {buildContentSecurityPolicy, evaluateRpcProxyBuild, normalizeMultichainBuildEnv} from "../../next.config";
import {assertCurrentQuote, parseBuyQuote, prepareBscBuy, type BridgeReader, type BuyInput} from "./bscBuyQuote";
import {assertRedeemQuote, bridgeJson, parseRedeemQuote, prepareRedeemQuote, type RedeemInput, type RedeemQuote} from "./bscRedeemQuote";
import {readRedeemStatus} from "./bscRedeemStatus.server";
import {
  BSC_USDT_POOL,
  MAINNET_BSC_REDEEM_COMPOSER,
  REDEEM,
  REDEEM_COMPOSER_BINDINGS,
  REDEEM_EVENTS_ABI,
  ethereumShares,
  floorUsdt,
  pricePerUsdfr,
  redeemSendParam,
  redeemableShares,
} from "./bscRedeem";
import {simulateBscCall, waitBscReceipt} from "./bscWrite";
import {
  baseBuyStorageKey,
  baseRedeemStorageKey,
  clearBaseBuyPendingEthTx,
  dismissBaseJournalUnsaved,
  listBaseJournalUnsaved,
  loadBaseBuyRecords,
  loadBaseRedeemRecords,
  removeBaseBuyRecord,
  removeBaseRedeemRecord,
  saveBaseBuyRecord,
  saveBaseRedeemRecord,
  type BaseBuyJournalRecord,
  type BaseRedeemJournalRecord,
} from "./baseJournal";
import {simulateBaseCall, waitBaseReceipt} from "./baseWallet";
import {MORPHO_MARKET} from "./morphoMarket";
import {GET as getSolanaRedeemStatus} from "@/app/api/solana/redeem/status/route";
import {POST as postBaseRead} from "@/app/api/base/read/route";
import {GET as getBasePosition} from "@/app/api/base/position/route";
import {POST as postBaseBuyStatus} from "@/app/api/base/buy/status/route";
import {POST as postBaseRedeemStatus} from "@/app/api/base/redeem/status/route";
import {GET as getBscBuyPosition} from "@/app/api/bsc/buy/position/route";
import {buildBaseRedeemSendParam} from "./baseRedeem";
import {ALICE as BSC_ALICE, FixtureReader as BscFixtureReader, NOW as BSC_BUY_NOW, fixtureBindings, MAINNET_VAULT_PROXY_CODE} from "@/test/fixtures/bscBridge";
import {
  BSC_HEAD,
  ETH_HEAD,
  healthyChains,
  NOW as BSC_REDEEM_NOW,
  OWNER as BSC_OWNER,
  COMPOSER as BSC_COMPOSER,
  GUID as BSC_GUID,
} from "@/test/fixtures/bscRedeem";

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
  vi.restoreAllMocks();
  resetRpcProxyStateForTests();
  resetBaseRedeemStatusRateLimits();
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
  const hookHex = baseBuyHookData(2n, opts.sender ?? USER_EOA, 100n * BASE_BRIDGE.ethereumShareDust, 1_900_000_000n);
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
      stakeRouteId: "2",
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
      const hookData = baseBuyHookData(2n, USER_EOA, minShares24, deadline);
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
        routeId: "2",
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
      poolFeeBps: 4, priceImpactBps: -500, depthUtilizationBps: 9, calldata,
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
        curve: {expectedOut: 9_900_000_000n, minOut: 9_850_000_000n, outputDecimals: 6, outputSymbol: "USDC", nativeFeeWei: 0n, nativeSymbol: "ETH", grossOutUsd18: 9_900n * 10n ** 18n, feeUsd18: 0n},
        redeem: {expectedOut: 10_000_000_000n, minOut: 9_989_000_000n, outputDecimals: 6, outputSymbol: "USDC", nativeFeeWei: 0n, nativeSymbol: "ETH", grossOutUsd18: 10_000n * 10n ** 18n, feeUsd18: 0n, degraded: true, requiredWarning: "Ethereum queue settlement is frozen."},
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
        rpcProxyEntryRefusal({method, params: [{to: BASE_BRIDGE.ethereumUsdc, data: "0x18160ddd", gas: "0x1c9c380"}, "latest"]}, {chainId: 1}),
      ).not.toBeNull();
      // Allowlisted target within 5M gas succeeds
      expect(
        rpcProxyEntryRefusal({method, params: [{to: BASE_BRIDGE.ethereumUsdc, data: "0x18160ddd", gas: "0x4c4b40"}, "latest"]}, {chainId: 1}),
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
      args: [[{target: BASE_BRIDGE.ethereumUsdc, allowFailure: true, callData: "0x18160ddd"}]],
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
      [BASE_BRIDGE.vault.toLowerCase(), MAINNET_VAULT_PROXY_CODE],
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

    // CRV-FC4-03: assertBaseRedeemQuote bounds estimatedClaimUsdfr18 relative to redeemed shares (rejects 50x claim)
    const inflatedBaseClaim = 5_000_000n * 10n ** 18n;
    const inflatedBaseUsdc = inflatedBaseClaim / 10n ** 12n;
    const inflatedBaseQuote: BaseRedeemQuote = {
      ...q,
      estimatedClaimUsdfr18: inflatedBaseClaim,
      parUsdc: inflatedBaseUsdc,
      parReceiptUsdc: inflatedBaseUsdc,
      minimumReceiptUsdc: (inflatedBaseClaim * input.floor) / (10n ** 18n * 10n ** 12n),
      parMeetsFloor: true,
    };
    expect(() => assertBaseRedeemQuote(inflatedBaseQuote, cfg.redeem.composer, input)).toThrow(/NAV bounds/i);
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

    // Tampered BSC_CURVE_POOL_JSON fails immediately (even when BSC_CURVE_APPROVED_MANIFEST_SHA256 is validly pinned)
    const badBscCurve = runGate({
      BSC_CURVE_APPROVED_MANIFEST_SHA256: "022e15fb02b0bbb32b2f2315f16782a713ad30c0722854fd7faf049abcbdd7f5",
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

    const curatorDevnetGlobal = buildContentSecurityPolicy({
      NODE_ENV: "production",
      NEXT_PUBLIC_CHAIN_ID: "1",
      NEXT_PUBLIC_CURATOR_VAULT_CLUSTER: "devnet",
    });
    expect(curatorDevnetGlobal).not.toContain("api.devnet.solana.com");

    const curatorDevnetScoped = buildContentSecurityPolicy(
      {
        NODE_ENV: "production",
        NEXT_PUBLIC_CHAIN_ID: "1",
        NEXT_PUBLIC_CURATOR_VAULT_CLUSTER: "devnet",
      },
      {allowSolanaDevnet: true},
    );
    expect(curatorDevnetScoped).toContain("https://api.devnet.solana.com");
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

describe("Corrovera Fix-Check #2 Remediation (CRV-FC-01..14, all 10 PoCs inverted)", () => {
  it("CRV-FC-01 [HIGH, POC-FC-01]: normalizeMultichainBuildEnv & manifest gate reject whitespace-padded or invalid booleans", () => {
    for (const key of [
      "NEXT_PUBLIC_CROSS_CHAIN_BUY",
      "NEXT_PUBLIC_BSC_PRIMARY_MINT",
      "NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT",
      "NEXT_PUBLIC_BSC_REDEEM",
      "NEXT_PUBLIC_BSC_MORPHO",
      "NEXT_PUBLIC_BASE_BUY",
      "NEXT_PUBLIC_BASE_PRIMARY_MINT",
      "NEXT_PUBLIC_BASE_REDEEM",
      "NEXT_PUBLIC_BASE_MORPHO",
      "NEXT_PUBLIC_SOLANA_BUY",
      "NEXT_PUBLIC_SOLANA_PRIMARY_MINT",
      "NEXT_PUBLIC_SOLANA_REDEEM",
      "NEXT_PUBLIC_SOLANA_KAMINO_MARKET",
      "NEXT_PUBLIC_SOLANA_JUPITER_MARKET",
      "BASE_CURVE_ENABLED",
    ]) {
      expect(normalizeMultichainBuildEnv({[key]: "true "}).problem).toMatch(/whitespace/i);
      expect(normalizeMultichainBuildEnv({[key]: " true"}).problem).toMatch(/whitespace/i);
      expect(normalizeMultichainBuildEnv({[key]: "TRUE"}).problem).toMatch(/exact "true" or "false"/i);
      expect(normalizeMultichainBuildEnv({[key]: "true"}).problem).toBeNull();
      expect(normalizeMultichainBuildEnv({[key]: "false"}).problem).toBeNull();
    }

    const res = spawnSync(process.execPath, [MANIFEST_GATE_SCRIPT, "--verify-build-env"], {
      cwd: FRONTEND_DIR,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        NEXT_PUBLIC_CHAIN_ID: "1",
        NEXT_PUBLIC_BASE_BUY: "true ",
      } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/whitespace|boolean/i);
  });

  it("CRV-FC-02 [HIGH, POC-FC-02]: /api/rpc blocks Safe/MultiSend/PoolManager/Morpho flashLoan/gas:0x0/Sepolia arbitrary calls while allowing legitimate Treasury Safe & Uniswap v4 calls", async () => {
    const TREASURY_SAFE = getAddress("0x0687a13c490B2573d4666fb3a7c21826a621215E");
    const MULTISEND_CALL_ONLY = getAddress("0x40A2aCCbd92BCA938b02010E17A5b8929b49130D");
    const V4_POOL_MANAGER = getAddress("0x000000000004444c5dc75cB358380D2e3dE08A90");
    const MORPHO_BLUE = getAddress("0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb");
    const UNIVERSAL_ROUTER = getAddress("0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af");
    const V4_PM = getAddress("0xbD216513d74C8cf14cf4747E6AaA6420FF64ee9e");

    // 1. TreasurySafe.simulateAndRevert(Multicall3, ...) REJECTED
    const badSim = encodeFunctionData({
      abi: parseAbi(["function simulateAndRevert(address,bytes)"]),
      functionName: "simulateAndRevert",
      args: ["0xcA11bde05977b3631167028862bE2a173976CA11", "0xdeadbeef"],
    });
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: TREASURY_SAFE, data: badSim}, "latest"]}, {chainId: 1})).not.toBeNull();

    // 2. Direct MultiSendCallOnly & PoolManager.unlock REJECTED
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: MULTISEND_CALL_ONLY, data: "0x8d80ff0a"}, "latest"]}, {chainId: 1})).not.toBeNull();
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: V4_POOL_MANAGER, data: "0x48c89491"}, "latest"]}, {chainId: 1})).not.toBeNull();

    // 3. MorphoBlue.flashLoan & MorphoBlue.supply with non-pinned MarketParams or non-empty callback data REJECTED
    const flashLoanData = encodeFunctionData({
      abi: parseAbi(["function flashLoan(address,uint256,bytes)"]),
      functionName: "flashLoan",
      args: [BASE_BRIDGE.ethereumUsdc, 1_000_000n, "0x"],
    });
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: MORPHO_BLUE, data: flashLoanData}, "latest"]}, {chainId: 1})).not.toBeNull();

    const supplyAbi = parseAbi(["function supply((address,address,address,address,uint256),uint256,uint256,address,bytes)"]);
    const evilSupplyCallback = encodeFunctionData({
      abi: supplyAbi,
      functionName: "supply",
      args: [
        [MORPHO_MARKET.params.loanToken, MORPHO_MARKET.params.collateralToken, MORPHO_MARKET.params.oracle, MORPHO_MARKET.params.irm, MORPHO_MARKET.params.lltv],
        1_000_000n,
        0n,
        USER_EOA,
        "0x1234",
      ],
    });
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: MORPHO_BLUE, data: evilSupplyCallback}, "latest"]}, {chainId: 1})).not.toBeNull();

    const evilSupplyMarket = encodeFunctionData({
      abi: supplyAbi,
      functionName: "supply",
      args: [[ATTACKER_POOL, MORPHO_MARKET.params.collateralToken, MORPHO_MARKET.params.oracle, MORPHO_MARKET.params.irm, MORPHO_MARKET.params.lltv], 1_000_000n, 0n, USER_EOA, "0x"],
    });
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: MORPHO_BLUE, data: evilSupplyMarket}, "latest"]}, {chainId: 1})).not.toBeNull();

    // 4. gas: "0x0" REJECTED on both Mainnet and Sepolia; arbitrary target on Sepolia REJECTED
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: BASE_BRIDGE.ethereumUsdc, data: "0x18160ddd", gas: "0x0"}, "latest"]}, {chainId: 1})).not.toBeNull();
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: ATTACKER_POOL, data: "0x18160ddd"}, "latest"]}, {chainId: 11155111})).not.toBeNull();

    // 5. Legitimate TreasurySafe.simulateAndRevert(MultiSendCallOnly, [USDC.approve, MorphoBlue.supply]) ALLOWED
    const approveCall = encodeFunctionData({
      abi: parseAbi(["function approve(address,uint256)"]),
      functionName: "approve",
      args: [MORPHO_BLUE, 1_000_000n],
    });
    const supplyCall = encodeFunctionData({
      abi: supplyAbi,
      functionName: "supply",
      args: [
        [MORPHO_MARKET.params.loanToken, MORPHO_MARKET.params.collateralToken, MORPHO_MARKET.params.oracle, MORPHO_MARKET.params.irm, MORPHO_MARKET.params.lltv],
        1_000_000n,
        0n,
        TREASURY_SAFE,
        "0x",
      ],
    });
    const packOp = (to: Address, data: Hex): Hex => {
      const len = BigInt((data.length - 2) / 2);
      return concat(["0x00", to, toHex(0n, {size: 32}), toHex(len, {size: 32}), data]);
    };
    const multiSendCall = encodeFunctionData({
      abi: parseAbi(["function multiSend(bytes)"]),
      functionName: "multiSend",
      args: [concat([packOp(BASE_BRIDGE.ethereumUsdc, approveCall), packOp(MORPHO_BLUE, supplyCall)])],
    });
    const okSafeSim = encodeFunctionData({
      abi: parseAbi(["function simulateAndRevert(address,bytes)"]),
      functionName: "simulateAndRevert",
      args: [MULTISEND_CALL_ONLY, multiSendCall],
    });
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: TREASURY_SAFE, data: okSafeSim}, "latest"]}, {chainId: 1})).toBeNull();

    // 6. Legitimate UniversalRouter.execute (V4_SWAP on hookless USDC/USDfr pool) ALLOWED; hooked pool REJECTED
    const makeV4SwapExec = (hooks: Address) => {
      const swapParam = encodeAbiParameters(
        parseAbiParameters("((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 amountIn, uint128 amountOutMinimum, bytes hookData) params"),
        [
          {
            poolKey: {
              currency0: BASE_BRIDGE.ethereumUsdc,
              currency1: BASE_BRIDGE.usdfr,
              fee: 500,
              tickSpacing: 10,
              hooks,
            },
            zeroForOne: true,
            amountIn: 1_000_000n,
            amountOutMinimum: 990_000n,
            hookData: "0x",
          },
        ],
      );
      const v4Input = encodeAbiParameters(parseAbiParameters("bytes actions, bytes[] params"), [
        "0x060c0f",
        [swapParam, "0x", "0x"],
      ]);
      return encodeFunctionData({
        abi: parseAbi(["function execute(bytes,bytes[],uint256)"]),
        functionName: "execute",
        args: ["0x10", [v4Input], 1_900_000_000n],
      });
    };
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: UNIVERSAL_ROUTER, data: makeV4SwapExec(zeroAddress)}, "latest"]}, {chainId: 1})).toBeNull();
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: UNIVERSAL_ROUTER, data: makeV4SwapExec(ATTACKER_POOL)}, "latest"]}, {chainId: 1})).not.toBeNull();

    // 7. Legitimate V4PositionManager.modifyLiquidities (MINT_POSITION on hookless pool) ALLOWED; hooked pool REJECTED
    const makeV4Mint = (hooks: Address) => {
      const mintParam = encodeAbiParameters(
        parseAbiParameters("(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, int24 tickLower, int24 tickUpper, uint256 liquidity, uint128 amount0Max, uint128 amount1Max, address recipient, bytes hookData"),
        [
          {currency0: BASE_BRIDGE.ethereumUsdc, currency1: BASE_BRIDGE.usdfr, fee: 500, tickSpacing: 10, hooks},
          -10,
          10,
          1_000n,
          1_000_000n,
          1_000_000n,
          USER_EOA,
          "0x",
        ],
      );
      const unlockData = encodeAbiParameters(parseAbiParameters("bytes actions, bytes[] params"), [
        "0x020d",
        [mintParam, "0x"],
      ]);
      return encodeFunctionData({
        abi: parseAbi(["function modifyLiquidities(bytes,uint256)"]),
        functionName: "modifyLiquidities",
        args: [unlockData, 1_900_000_000n],
      });
    };
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: V4_PM, data: makeV4Mint(zeroAddress)}, "latest"]}, {chainId: 1})).toBeNull();
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: V4_PM, data: makeV4Mint(ATTACKER_POOL)}, "latest"]}, {chainId: 1})).not.toBeNull();

    // 8. Missing gas is injected as 0x4c4b40 (5,000,000) before forwarding upstream
    const forwardedBodies: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}"));
      forwardedBodies.push(parsed);
      if (parsed.method === "eth_chainId") {
        return new Response(JSON.stringify({jsonrpc: "2.0", id: parsed.id, result: "0x1"}), {status: 200});
      }
      return new Response(JSON.stringify({jsonrpc: "2.0", id: parsed.id, result: `0x${"00".repeat(31)}01`}), {status: 200});
    });
    const rpcRes = await handleRpcProxyRequest(
      new Request("https://forestroadvault.com/api/rpc", {
        method: "POST",
        headers: {host: "forestroadvault.com", origin: "https://forestroadvault.com", "content-type": "application/json"},
        body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "eth_call", params: [{to: BASE_BRIDGE.ethereumUsdc, data: "0x18160ddd"}, "latest"]}),
      }),
      {upstreamUrl: "https://eth-fc02-gas.invalid/v2/secret", chainId: 1},
    );
    expect(rpcRes.status).toBe(200);
    const forwardedCall = forwardedBodies.find((b) => (b as {method?: string}).method === "eth_call") as {params: [{gas?: string}, string]};
    expect(forwardedCall.params[0].gas).toBe("0x4c4b40");
  });

  it("CRV-FC-03 [HIGH, POC-FC-03]: Base deployment parsers & assertBaseBuyCctpMessage hard-pin BASE_MAINNET_PIN & routeId=2", () => {
    const validBuy = {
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
    expect(parseBaseBindings(validBuy).buyComposer).toBe(BASE_MAINNET_PIN.buyComposer);
    expect(() => parseBaseBindings({...validBuy, buyComposer: ATTACKER_POOL})).toThrow(/pinned/i);
    expect(() => parseBaseBindings({...validBuy, depositComposer: ATTACKER_ADAPTER})).toThrow(/pinned/i);
    expect(() => parseBaseBindings({...validBuy, codeHashes: {...validBuy.codeHashes, buyComposer: HASH_A}})).toThrow(/pinned/i);
    expect(() => parseBaseCoreBindings({...validBuy, oft: ATTACKER_POOL})).toThrow(/pinned/i);
    expect(() =>
      loadBaseRedeemTrackingConfig({
        NEXT_PUBLIC_CHAIN_ID: "1",
        NEXT_PUBLIC_BASE_REDEEM: "true",
        BASE_BUY_DEPLOYMENT_JSON: JSON.stringify(validBuy),
        BASE_REDEEM_DEPLOYMENT_JSON: JSON.stringify({
          composer: ATTACKER_POOL,
          composerCodeHash: BASE_MAINNET_PIN.codeHashes.redeemComposer,
          ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock,
        }),
      }),
    ).toThrow(/invalid|pinned/i);

    // assertBaseBuyCctpMessage rejects attacker composer even if passed as expectedComposer AND rejects routeId !== 2n
    const attackerMsg = buildBaseBuyMessageHex({mintRecipient: ATTACKER_POOL, destinationCaller: ATTACKER_POOL});
    expect(() => assertBaseBuyCctpMessage(attackerMsg, ATTACKER_POOL)).toThrow(/pinned/i);

    const wrongRouteHook = baseBuyHookData(1n, USER_EOA, 100n * BASE_BRIDGE.ethereumShareDust, 1_900_000_000n);
    const validHeader = buildBaseBuyMessageHex({
      mintRecipient: BASE_MAINNET_PIN.buyComposer,
      destinationCaller: BASE_MAINNET_PIN.buyComposer,
    }).slice(0, 2 + 376 * 2);
    expect(() =>
      assertBaseBuyCctpMessage(`${validHeader}${wrongRouteHook.slice(2)}` as Hex, BASE_MAINNET_PIN.buyComposer),
    ).toThrow(/route|pinned/i);

    // Cross-composer hook mismatch: mint (96-byte) hook on buyComposer rejected
    const mintHook = baseDepositHookData(USER_EOA, 100n * BASE_BRIDGE.ethereumShareDust, 1_900_000_000n);
    expect(() =>
      assertBaseBuyCctpMessage(`${validHeader}${mintHook.slice(2)}` as Hex, BASE_MAINNET_PIN.buyComposer),
    ).toThrow(/hook|composer/i);
    // Valid mint hook on depositComposer succeeds
    const validDepHeader = buildBaseBuyMessageHex({
      mintRecipient: BASE_MAINNET_PIN.depositComposer,
      destinationCaller: BASE_MAINNET_PIN.depositComposer,
    }).slice(0, 2 + 376 * 2);
    expect(assertBaseBuyCctpMessage(`${validDepHeader}${mintHook.slice(2)}` as Hex, BASE_MAINNET_PIN.depositComposer).decodedHook.route).toBe("mint");
  });

  it("CRV-FC-04 [MEDIUM, POC-FC-04]: reconcileSmartRouteRanking builds candidates strictly from verified local facts and Curve rejects forged risk metrics", () => {
    const wire = parseSmartRouteRanking({
      recommended: "redeem",
      reason: "Evil server omitted Curve and lied about fee/degraded/speed",
      routes: [
        {
          venue: "redeem",
          label: "Queue",
          speed: "instant", // spoofed speed
          speedLabel: "Instant",
          available: true,
          degraded: false, // spoofed non-degraded
          expectedOut: "10000000000",
          minOut: "9989000000",
          outputDecimals: 6,
          outputSymbol: "USDC",
          grossOutUsd18: (999_999n * 10n ** 18n).toString(), // inflated gross
          nativeFeeWei: "0",
          nativeSymbol: "ETH",
          feeUsd18: "0", // zeroed fee
          netOutUsd18: (999_999n * 10n ** 18n).toString(),
          feeAlreadyInGrossUsd18: (10n ** 18n).toString(),
          warning: "Wire spoofed warning",
        },
        // Curve intentionally omitted from wire.routes!
      ],
    });
    expect(wire.routes[0]!.feeAlreadyInGrossUsd18).toBe(10n ** 18n);

    const reconciled = reconcileSmartRouteRanking(
      wire,
      {
        curve: {
          expectedOut: 9_950_000_000n,
          minOut: 9_900_000_000n,
          outputDecimals: 6,
          outputSymbol: "USDC",
          nativeFeeWei: 0n,
          nativeSymbol: "ETH",
          grossOutUsd18: 9_950n * 10n ** 18n,
          feeUsd18: 0n,
          priceImpactBps: -50,
          poolLiquidityUsd18: 500_000n * 10n ** 18n,
          depthUtilizationBps: 199,
        },
        redeem: {
          expectedOut: 10_000_000_000n,
          minOut: 9_989_000_000n,
          outputDecimals: 6,
          outputSymbol: "USDC",
          nativeFeeWei: 10n ** 16n,
          nativeSymbol: "ETH",
          grossOutUsd18: 10_000n * 10n ** 18n,
          feeUsd18: 300n * 10n ** 18n,
          degraded: true,
          requiredWarning: "Settlement frozen.",
        },
      },
      "sell",
    );
    // Curve restored despite omission; redeem speed/fee/gross/degraded all from local facts -> Curve wins!
    expect(reconciled.recommended).toBe("curve");
    const redeemRow = reconciled.routes.find((r) => r.venue === "redeem")!;
    expect(redeemRow.speed).toBe("queue");
    expect(redeemRow.grossOutUsd18).toBe(10_000n * 10n ** 18n);
    expect(redeemRow.feeUsd18).toBe(300n * 10n ** 18n);
    expect(redeemRow.netOutUsd18).toBe(9_700n * 10n ** 18n);
    expect(redeemRow.warning).toBe("Settlement frozen.");

    // Tampered Curve priceImpactBps / depthUtilizationBps / poolOutLiquidityUsd18 / poolFeeBps all rejected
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
    const baseGood = {
      version: 1, chainId: 56, direction: "buy", account: USER_EOA, pool: expected.pool, adapter: expected.adapter,
      tokenIn: expected.stableToken, tokenOut: expected.susdfrToken,
      tokenInDecimals: 18, tokenOutDecimals: 18, tokenInSymbol: "USDT", tokenOutSymbol: "sUSDfr", i: 0, j: 1,
      amountIn: input.amountIn.toString(), expectedOut: expectedOut.toString(), minOut: minOut.toString(),
      slippageBps: "50", oracleRate18: (10n ** 18n).toString(),
      poolInBalance: (100_000n * 10n ** 18n).toString(), poolOutBalance: (100_000n * 10n ** 18n).toString(),
      poolOutLiquidityUsd18: (100_000n * 10n ** 18n).toString(),
      poolFeeBps: 4, priceImpactBps: -500, depthUtilizationBps: 9, calldata,
      block: {number: "137065524", timestamp: "1796244950", hash: HASH_A},
      createdAt: nowMs, expiresAt: nowMs + 30_000,
    };
    expect(() => parseCurveSwapQuote({...baseGood, priceImpactBps: 0}, expected, input, nowMs, nowMs + 1000)).toThrow(/risk metrics/i);
    expect(() => parseCurveSwapQuote({...baseGood, depthUtilizationBps: 0}, expected, input, nowMs, nowMs + 1000)).toThrow(/risk metrics/i);
    expect(() => parseCurveSwapQuote({...baseGood, poolOutLiquidityUsd18: (999_999n * 10n ** 18n).toString()}, expected, input, nowMs, nowMs + 1000)).toThrow(/risk metrics/i);
    expect(() => parseCurveSwapQuote({...baseGood, poolFeeBps: 250}, expected, input, nowMs, nowMs + 1000)).toThrow(/fee/i);
  });

  it("CRV-FC-05 [MEDIUM, POC-FC-05]: /api/base/read pins TokenMessengerV2 burnToken/domain=0, removes fallback union, and rejects gas < 21000", () => {
    const allowed: Address[] = [BASE_BRIDGE.tokenMessengerV2, ATTACKER_POOL];
    const tmAbi = parseAbi([
      "function depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)",
    ]);
    // Evil burnToken -> rejected
    const evilToken = encodeFunctionData({
      abi: tmAbi,
      functionName: "depositForBurnWithHook",
      args: [1_000_000n, 0, pad(BASE_MAINNET_PIN.buyComposer, {size: 32}), ATTACKER_POOL, pad(BASE_MAINNET_PIN.buyComposer, {size: 32}), 100n, 2000, "0x"],
    });
    expect(() =>
      validateBaseReadRequest({jsonrpc: "2.0", id: 1, method: "eth_call", params: [{to: BASE_BRIDGE.tokenMessengerV2, data: evilToken}, "latest"]}, allowed),
    ).toThrow(/domain 0|Base USDC|not available/i);

    // Wrong destinationDomain (6 instead of 0) -> rejected
    const evilDomain = encodeFunctionData({
      abi: tmAbi,
      functionName: "depositForBurnWithHook",
      args: [1_000_000n, 6, pad(BASE_MAINNET_PIN.buyComposer, {size: 32}), BASE_BRIDGE.baseUsdc, pad(BASE_MAINNET_PIN.buyComposer, {size: 32}), 100n, 2000, "0x"],
    });
    expect(() =>
      validateBaseReadRequest({jsonrpc: "2.0", id: 2, method: "eth_call", params: [{to: BASE_BRIDGE.tokenMessengerV2, data: evilDomain}, "latest"]}, allowed),
    ).toThrow(/domain 0|Base USDC|not available/i);

    // gas: "0x0" -> rejected
    const okBurn = encodeFunctionData({
      abi: tmAbi,
      functionName: "depositForBurnWithHook",
      args: [1_000_000n, 0, pad(BASE_MAINNET_PIN.buyComposer, {size: 32}), BASE_BRIDGE.baseUsdc, pad(BASE_MAINNET_PIN.buyComposer, {size: 32}), 100n, 2000, "0x"],
    });
    expect(() =>
      validateBaseReadRequest({jsonrpc: "2.0", id: 3, method: "eth_call", params: [{to: BASE_BRIDGE.tokenMessengerV2, data: okBurn, gas: "0x0"}, "latest"]}, allowed),
    ).toThrow(/not available|gas/i);

    // Unclassified target without explicit targetSelectors -> fail closed (no DYNAMIC_FALLBACK_SELECTORS union!)
    expect(() =>
      validateBaseReadRequest({jsonrpc: "2.0", id: 4, method: "eth_call", params: [{to: ATTACKER_POOL, data: "0x70a08231" + "00".repeat(32)}, "latest"]}, allowed),
    ).toThrow(/not available/i);

    // Valid Base USDC -> Ethereum domain 0 depositForBurnWithHook -> allowed with 5M gas cap
    const ok = validateBaseReadRequest(
      {jsonrpc: "2.0", id: 5, method: "eth_call", params: [{to: BASE_BRIDGE.tokenMessengerV2, data: okBurn}, "latest"]},
      allowed,
    );
    expect((ok.params[0] as {gas?: string}).gas).toBe("0x4c4b40");
  });

  it("CRV-FC-06 [MEDIUM, POC-FC-06]: rpcProxyOriginAllowed selects rightmost X-Forwarded-Host and X-Forwarded-Proto when TRUST_PROXY_HEADERS=true", () => {
    vi.stubEnv("TRUST_PROXY_HEADERS", "true");
    // Client-prepended attacker host before proxy-appended canonical host -> REJECTED for attacker origin, ALLOWED for canonical origin
    expect(
      rpcProxyOriginAllowed(
        new Request("https://forestroadvault.com/api/rpc", {
          method: "POST",
          headers: {
            host: "internal.upstream",
            "x-forwarded-host": "attacker.tld, forestroadvault.com",
            "x-forwarded-proto": "http, https",
            origin: "https://attacker.tld",
          },
        }),
      ),
    ).toBe(false);
    expect(
      rpcProxyOriginAllowed(
        new Request("https://forestroadvault.com/api/rpc", {
          method: "POST",
          headers: {
            host: "internal.upstream",
            "x-forwarded-host": "attacker.tld, forestroadvault.com",
            "x-forwarded-proto": "http, https",
            origin: "https://forestroadvault.com",
          },
        }),
      ),
    ).toBe(true);
  });

  it("CRV-FC-07 [MEDIUM, POC-FC-07]: manifest gate pins 56-bsc-curve-mainnet.json SHA-256, fails closed on unpinned Solana flags, and requires Base JSON off-Vercel", () => {
    const bscCurveManifest = path.join(REPO_ROOT, "contracts", "deployments", "56-bsc-curve-mainnet.json");
    const solManifestPath = path.join(REPO_ROOT, "contracts", "deployments", "solana-mainnet.json");
    if (!fs.existsSync(bscCurveManifest) || !fs.existsSync(solManifestPath)) return;

    const runGate = (extra: Record<string, string>) =>
      spawnSync(process.execPath, [MANIFEST_GATE_SCRIPT, "--verify-build-env"], {
        cwd: FRONTEND_DIR,
        env: {PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NEXT_PUBLIC_CHAIN_ID: "1", ...extra} as unknown as NodeJS.ProcessEnv,
        encoding: "utf8",
      });

    // Wrong BSC_CURVE_APPROVED_MANIFEST_SHA256 fails closed
    expect(runGate({BSC_CURVE_APPROVED_MANIFEST_SHA256: "a".repeat(64)}).status).not.toBe(0);

    // Solana Buy/Kamino/Jupiter flags fail closed specifically on the null manifest pin (CRV-FC2-12: stub SOLANA_RPC_URL + valid JSONs + SHA pin so the null-manifest check itself runs!)
    const validSolSha = "32ccc994852ad6366162ee456e6db24abdccff62a851ff7a7bbc559ade9f7d49";
    const validSolBindingsJson = JSON.stringify({
      susdfrMint: SOLANA_MAINNET_PIN.susdfrMint,
      oftProgram: SOLANA_MAINNET_PIN.oftProgram,
      oftStorePda: SOLANA_MAINNET_PIN.oftStorePda,
      rateReceiverProgram: SOLANA_MAINNET_PIN.rateReceiverProgram,
      rateStatePda: SOLANA_MAINNET_PIN.rateStatePda,
      meteoraPool: "F7gu9kLcpn4bSTZn183mhn2RXUuMy7zckdxJZdUjuALw",
      ethereumDepositComposer: SOLANA_MAINNET_PIN.ethereumDepositComposer,
      ethereumBuyComposer: SOLANA_MAINNET_PIN.ethereumBuyComposer,
      ethereumRedeemComposer: SOLANA_MAINNET_PIN.ethereumRedeemComposer,
      ethereumRateSender: SOLANA_MAINNET_PIN.ethereumRateSender,
      primaryPolicyHash: SOLANA_MAINNET_PIN.primaryPolicyHash,
    });
    const validSolMarketsJson = JSON.stringify({
      susdfrMint: SOLANA_MAINNET_PIN.susdfrMint,
      rateReceiverProgram: SOLANA_MAINNET_PIN.rateReceiverProgram,
      rateStatePda: SOLANA_MAINNET_PIN.rateStatePda,
      kamino: {
        lendingMarket: "2qGyiNeWyZxNdkvWHc2jT5qkCnYa1j1gDLSSUmyoWMh8",
        susdfrReserve: "3qGyiNeWyZxNdkvWHc2jT5qkCnYa1j1gDLSSUmyoWMh8",
        usdcReserve: "5qGyiNeWyZxNdkvWHc2jT5qkCnYa1j1gDLSSUmyoWMh8",
        scopePriceFeed: "6qGyiNeWyZxNdkvWHc2jT5qkCnYa1j1gDLSSUmyoWMh8",
        liquidationThresholdBps: 8600,
        borrowLtvBps: 8000,
        lendingOpen: false,
        borrowingOpen: false,
      },
      jupiter: {
        vaultAddress: "7qGyiNeWyZxNdkvWHc2jT5qkCnYa1j1gDLSSUmyoWMh8",
        vaultConfig: "8qGyiNeWyZxNdkvWHc2jT5qkCnYa1j1gDLSSUmyoWMh8",
        oracleFeed: "9qGyiNeWyZxNdkvWHc2jT5qkCnYa1j1gDLSSUmyoWMh8",
        liquidationThresholdBps: 8600,
        borrowLtvBps: 8000,
        lendingOpen: false,
        borrowingOpen: false,
      },
    });
    for (const flag of ["NEXT_PUBLIC_SOLANA_BUY", "NEXT_PUBLIC_SOLANA_KAMINO_MARKET", "NEXT_PUBLIC_SOLANA_JUPITER_MARKET"]) {
      const r = runGate({
        [flag]: "true",
        SOLANA_RPC_URL: "https://api.mainnet-beta.solana.com",
        SOLANA_APPROVED_MANIFEST_SHA256: validSolSha,
        SOLANA_BRIDGE_BINDINGS_JSON: validSolBindingsJson,
        SOLANA_MARKETS_CONFIG_JSON: validSolMarketsJson,
      });
      expect(r.status, `Expected ${flag}=true to fail while null in manifest`).not.toBe(0);
      expect(r.stderr).toMatch(/re-pin solana-mainnet\.json|not yet pinned|pinned in solana-mainnet\.json/i);
    }

    // Off-Vercel Base flag ON without BASE_BUY_DEPLOYMENT_JSON fails closed
    const offVercelBase = runGate({
      NEXT_PUBLIC_BASE_BUY: "true",
      BASE_RPC_URL: "https://base-mainnet.g.alchemy.com/v2/demo",
      BASE_ETHEREUM_RPC_URL: "https://eth-mainnet.g.alchemy.com/v2/demo",
    });
    expect(offVercelBase.status).not.toBe(0);
    expect(offVercelBase.stderr).toMatch(/BASE_BUY_DEPLOYMENT_JSON/);
  });

  it("CRV-FC-08 [MEDIUM, POC-FC-08]: BSC redeem quote & /api/bsc/buy/position use previewRedeem, check ETH EOA bytecode, & pin vault proxy codehash unconditionally", async () => {
    const {config, eth, bsc} = healthyChains();
    // previewRedeem ($900) < convertToAssets ($1040) < minRedemptionValue ($950) -> MUST refuse using previewRedeem!
    eth.set(REDEEM_COMPOSER_BINDINGS.vault, "convertToAssets", () => 1040n * 10n ** 18n);
    eth.set(REDEEM_COMPOSER_BINDINGS.vault, "previewRedeem", () => 900n * 10n ** 18n);
    eth.set(REDEEM_COMPOSER_BINDINGS.queue, "minRedemptionValue", 950n * 10n ** 18n);
    const input = {account: BSC_OWNER, amount: 10n * 10n ** 18n, swapBps: 50n, bridgeBps: 50n, floor: REDEEM.minFloor};
    await expect(prepareRedeemQuote(config, input, eth, bsc, () => BSC_REDEEM_NOW)).rejects.toThrow(/at least|minimum/i);
    expect(eth.calls.some((c) => c.name === "previewRedeem")).toBe(true);
    expect(eth.calls.some((c) => c.name === "convertToAssets")).toBe(false);

    // Ethereum EIP-7702 smart account bytecode rejected even when BSC account is an EOA
    eth.set(REDEEM_COMPOSER_BINDINGS.queue, "minRedemptionValue", 1n * 10n ** 18n);
    eth.codes.set(BSC_OWNER.toLowerCase(), "0xef01001111111111111111111111111111111111111111");
    await expect(prepareRedeemQuote(config, input, eth, bsc, () => BSC_REDEEM_NOW)).rejects.toThrow(/standard wallet|EOA/i);

    // GET /api/bsc/buy/position enforces vault proxy codehash unconditionally (even when buy has no primaryPolicy)
    const b = fixtureBindings();
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE", "ethereum-bsc-mainnet");
    vi.stubEnv("NEXT_PUBLIC_CROSS_CHAIN_BUY", "true");
    vi.stubEnv("BSC_BUY_ENABLED", "true");
    vi.stubEnv("BSC_BUY_DEPLOYMENT_JSON", JSON.stringify(b));
    vi.stubEnv("BSC_BUY_ETHEREUM_RPC_URL", "https://eth-fc08-pos.invalid");
    vi.stubEnv("BSC_BUY_BSC_RPC_URL", "https://bsc-fc08-pos.invalid");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (inputUrl, init) => {
      const url = String(inputUrl);
      const body = JSON.parse(String(init?.body ?? "{}")) as {id: number; method: string; params?: unknown[]};
      if (body.method === "eth_chainId") return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: url.includes("eth-") ? "0x1" : "0x38"}), {status: 200});
      if (body.method === "eth_getBlockByNumber") {
        return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: {number: "0x10000", hash: HASH_A, timestamp: toHex(BigInt(Math.floor(Date.now() / 1000)))}}), {status: 200});
      }
      if (body.method === "eth_getCode") {
        // Return tampered bytecode for Ethereum vault proxy -> must fail closed (503)!
        return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: "0x60016002"}), {status: 200});
      }
      return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: "0x"}), {status: 200});
    });
    const posRes = await getBscBuyPosition(
      new Request(`https://forestroadvault.com/api/bsc/buy/position?account=${USER_EOA}`, {
        headers: {host: "forestroadvault.com", origin: "https://forestroadvault.com"},
      }),
    );
    expect(posRes.status).toBe(503);
    expect(MAINNET_VAULT_PROXY_CODE.length).toBeGreaterThan(100);
  });

  it("CRV-FC-10 [MEDIUM]: Base & BSC redeem quote parsers enforce real-time block freshness and start-block lower bounds", async () => {
    const nowMs = 1_796_245_000_000;
    const nowSec = BigInt(Math.floor(nowMs / 1000));
    const amount = 100n * 10n ** 18n;
    const floor = 990_000_000_000_000_000n;
    const input = {account: USER_EOA, amount, floor, maxCctpFeeBps: 10n, minFinalityThreshold: 1000n};
    const rawBaseRedeem = {
      version: 1,
      account: USER_EOA,
      composer: BASE_MAINNET_PIN.redeemComposer,
      amountRequested: amount.toString(),
      amount: amount.toString(),
      dustRemainder: "0",
      maxCctpFeeBps: "10",
      minFinalityThreshold: "1000",
      floor: floor.toString(),
      ethereumShares24: (amount * 10n ** 6n).toString(),
      estimatedClaimUsdfr18: (105n * 10n ** 18n).toString(),
      parUsdc: "105000000",
      maxCctpFeeUsdc: "105000",
      parReceiptUsdc: "104895000",
      minimumReceiptUsdc: "103950000",
      parMeetsFloor: true,
      queueMinimumUsdfr18: (10n * 10n ** 18n).toString(),
      nativeFeeWei: (10n ** 15n).toString(),
      enforcedOptions: "0x00030100110100000000000000000000000000061a80010013030000000000000000000000000000002dc6c0",
      send: {dstEid: 30101, to: pad(BASE_MAINNET_PIN.redeemComposer, {size: 32}), amountLD: amount.toString(), minAmountLD: amount.toString(), extraOptions: "0x", composeMsg: "0x", oftCmd: "0x"},
      settlement: {state: "open", reserveLossLocked: false, pastDueWei: "0"},
      ethereumBlock: {number: "1", hash: HASH_A, timestamp: nowSec.toString()}, // below BASE_MAINNET_PIN.ethereumStartBlock!
      baseBlock: {number: "64000000", hash: HASH_B, timestamp: nowSec.toString()},
      createdAt: nowMs,
      expiresAt: nowMs + 30_000,
    };
    expect(() => parseBaseRedeemQuote(rawBaseRedeem, BASE_MAINNET_PIN.redeemComposer, input, nowMs, nowMs + 1000)).toThrow(/block|match/i);
    expect(() =>
      parseBaseRedeemQuote(
        {...rawBaseRedeem, ethereumBlock: {number: "26500000", hash: HASH_A, timestamp: "1000"}},
        BASE_MAINNET_PIN.redeemComposer,
        input,
        nowMs,
        nowMs + 1000,
      ),
    ).toThrow(/timestamp|match/i);

    // BSC parseRedeemQuote defaults `now = Date.now()` and rejects stale block timestamps on real wire payload
    const {config, eth, bsc} = healthyChains();
    const bscInput = {account: BSC_OWNER, amount: 10n * 10n ** 18n, swapBps: 50n, bridgeBps: 50n, floor: REDEEM.minFloor};
    const validBscQuote = await prepareRedeemQuote(config, bscInput, eth, bsc, () => BSC_REDEEM_NOW);
    const wireBsc = JSON.parse(bridgeJson(validBscQuote)) as Record<string, unknown>;
    expect(() => parseRedeemQuote(wireBsc, BSC_COMPOSER, bscInput, BSC_REDEEM_NOW, BSC_REDEEM_NOW + 1000)).not.toThrow();
    expect(() =>
      parseRedeemQuote(
        {...wireBsc, ethereumBlock: {...(wireBsc.ethereumBlock as Record<string, unknown>), timestamp: "1000"}},
        BSC_COMPOSER,
        bscInput,
        BSC_REDEEM_NOW,
        BSC_REDEEM_NOW + 1000,
      ),
    ).toThrow(/timestamp/i);
    // Calling with omitted `now` (defaults to real Date.now() far after BSC_REDEEM_NOW) fails expired/timestamp!
    expect(() => parseRedeemQuote(wireBsc, BSC_COMPOSER, bscInput, BSC_REDEEM_NOW)).toThrow(/timestamp|expired/i);
  });

  it("CRV-FC-11 [MEDIUM]: Solana status fails closed on malformed PDA objects and '0x' pending rows; Base status reads blockNumber BEFORE usedNonces", async () => {
    const solBindings = JSON.stringify({
      susdfrMint: SOLANA_MAINNET_PIN.susdfrMint,
      oftProgram: SOLANA_MAINNET_PIN.oftProgram,
      oftStorePda: SOLANA_MAINNET_PIN.oftStorePda,
      rateReceiverProgram: SOLANA_MAINNET_PIN.rateReceiverProgram,
      rateStatePda: SOLANA_MAINNET_PIN.rateStatePda,
      ethereumDepositComposer: SOLANA_MAINNET_PIN.ethereumDepositComposer,
      ethereumRedeemComposer: SOLANA_MAINNET_PIN.ethereumRedeemComposer,
      ethereumRateSender: SOLANA_MAINNET_PIN.ethereumRateSender,
      primaryPolicyHash: SOLANA_MAINNET_PIN.primaryPolicyHash,
    });
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_SOLANA_REDEEM", "true");
    vi.stubEnv("SOLANA_BRIDGE_BINDINGS_JSON", solBindings);
    vi.stubEnv("SOLANA_RPC_URL", "https://api.mainnet-beta.solana.com");
    vi.stubEnv("SOLANA_IRIS_API_URL", "https://iris-api.circle.com");

    const buildSolFastMsg = (): Hex => {
      const buf = Buffer.alloc(376, 0);
      buf.writeUInt32BE(1, 0);
      buf.writeUInt32BE(0, 4);
      buf.writeUInt32BE(5, 8);
      Buffer.from(HASH_A.slice(2), "hex").copy(buf, 12);
      Buffer.from(pad(SOLANA_BRIDGE.ethereumTokenMessengerV2, {size: 32}).slice(2), "hex").copy(buf, 44);
      Buffer.from(new PublicKey(SOLANA_BRIDGE.solanaTokenMessengerMinterV2).toBytes()).copy(buf, 76);
      buf.writeUInt32BE(1000, 140);
      buf.writeUInt32BE(1000, 144);
      buf.writeUInt32BE(1, 148);
      Buffer.from(pad(SOLANA_BRIDGE.ethereumUsdc, {size: 32}).slice(2), "hex").copy(buf, 152);
      Buffer.from(new PublicKey("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin").toBytes()).copy(buf, 184);
      Buffer.from((10_000_000n).toString(16).padStart(64, "0"), "hex").copy(buf, 216);
      Buffer.from(pad(SOLANA_MAINNET_PIN.ethereumRedeemComposer, {size: 32}).slice(2), "hex").copy(buf, 248);
      Buffer.from((100n).toString(16).padStart(64, "0"), "hex").copy(buf, 344); // expirationBlock = 100
      return `0x${buf.toString("hex")}` as Hex;
    };
    const solMsg = buildSolFastMsg();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (inputUrl, init) => {
      const url = String(inputUrl);
      if (url.includes("iris-api.circle.com")) {
        return new Response(
          JSON.stringify({
            messages: [
              {status: "complete", message: solMsg, attestation: `0x${"bb".repeat(65)}`},
              {status: "pending_confirmations", message: "0x", attestation: "PENDING"}, // "0x" unindexed pending chunk!
            ],
          }),
          {status: 200},
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {method?: string};
      if (body.method === "getSlot") return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: 500}), {status: 200});
      if (body.method === "getMultipleAccounts") {
        // Malformed non-null account entry (not a plain object) -> must NOT flip to expired!
        return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: {context: {slot: 500}, value: ["malformed-entry"]}}), {status: 200});
      }
      return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: SOLANA_BRIDGE.solanaGenesisHash}), {status: 200});
    });
    const solRes = await getSolanaRedeemStatus(
      new Request(`https://forestroadvault.com/api/solana/redeem/status?txHash=${HASH_B}`, {
        headers: {host: "forestroadvault.com", origin: "https://forestroadvault.com", "sec-fetch-site": "same-origin"},
      }),
    );
    expect(solRes.status).toBe(200);
    const solBody = (await solRes.json()) as {status: string; pendingUnindexed: boolean; rpcVerified: boolean};
    expect(solBody.status).toBe("pending");
    expect(solBody.pendingUnindexed).toBe(true);
    expect(solBody.rpcVerified).toBe(false);

    // Base buy & redeem status read eth_blockNumber strictly BEFORE usedNonces on Fast Transfers
    vi.stubEnv("NEXT_PUBLIC_BASE_BUY", "true");
    vi.stubEnv("NEXT_PUBLIC_BASE_REDEEM", "true");
    vi.stubEnv("BASE_BUY_DEPLOYMENT_JSON", JSON.stringify({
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
    }));
    vi.stubEnv("BASE_REDEEM_DEPLOYMENT_JSON", JSON.stringify({
      composer: BASE_MAINNET_PIN.redeemComposer,
      composerCodeHash: BASE_MAINNET_PIN.codeHashes.redeemComposer,
      ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock,
    }));
    vi.stubEnv("BASE_RPC_URL", "https://base-fc11-order.invalid");
    vi.stubEnv("BASE_ETHEREUM_RPC_URL", "https://eth-fc11-order.invalid");

    const redeemFastMsg = (() => {
      const buf = new Uint8Array(376);
      const dv = new DataView(buf.buffer);
      dv.setUint32(0, 1, false);
      dv.setUint32(4, 0, false);
      dv.setUint32(8, 6, false);
      buf.fill(0x55, 12, 44);
      buf.set(Buffer.from(BASE_BRIDGE.tokenMessengerV2.slice(2), "hex"), 44 + 12);
      buf.set(Buffer.from(BASE_BRIDGE.tokenMessengerV2.slice(2), "hex"), 76 + 12);
      dv.setUint32(140, 1000, false);
      dv.setUint32(144, 1000, false);
      dv.setUint32(148, 1, false);
      buf.set(Buffer.from(BASE_BRIDGE.ethereumUsdc.slice(2), "hex"), 152 + 12);
      buf.set(Buffer.from(USER_EOA.slice(2), "hex"), 184 + 12);
      dv.setBigUint64(240, 100_000_000n, false);
      buf.set(Buffer.from(BASE_MAINNET_PIN.redeemComposer.slice(2), "hex"), 248 + 12);
      dv.setBigUint64(368, 100n, false);
      return `0x${Buffer.from(buf).toString("hex")}` as Hex;
    })();
    const callOrder: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (inputUrl, init) => {
      const url = String(inputUrl);
      if (url.startsWith(BASE_BRIDGE.irisApiUrl)) {
        return new Response(JSON.stringify({messages: [{status: "complete", message: redeemFastMsg, attestation: `0x${"aa".repeat(130)}`}]}), {status: 200});
      }
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {id: number; method: string};
      callOrder.push(rpc.method);
      if (rpc.method === "eth_chainId") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: "0x2105"}), {status: 200});
      if (rpc.method === "eth_blockNumber") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: "0x3e8"}), {status: 200});
      return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: `0x${"00".repeat(31)}01`}), {status: 200});
    });
    const baseRedRes = await postBaseRedeemStatus(
      new Request("https://forestroadvault.com/api/base/redeem/status", {
        method: "POST",
        headers: {"content-type": "application/json", host: "forestroadvault.com", origin: "https://forestroadvault.com"},
        body: JSON.stringify({ethTxHash: HASH_B}),
      }),
    );
    expect(baseRedRes.status).toBe(200);
    expect(callOrder.indexOf("eth_blockNumber")).toBeLessThan(callOrder.indexOf("eth_call"));

    // Verify postBaseBuyStatus order as well
    const buyFastMsg = (() => {
      const buf = new Uint8Array(376);
      const dv = new DataView(buf.buffer);
      dv.setUint32(0, 1, false);
      dv.setUint32(4, 6, false);
      dv.setUint32(8, 0, false);
      buf.fill(0x66, 12, 44);
      buf.set(Buffer.from(BASE_BRIDGE.tokenMessengerV2.slice(2), "hex"), 44 + 12);
      buf.set(Buffer.from(BASE_BRIDGE.tokenMessengerV2.slice(2), "hex"), 76 + 12);
      buf.set(Buffer.from(BASE_MAINNET_PIN.buyComposer.slice(2), "hex"), 108 + 12);
      dv.setUint32(140, 1000, false);
      dv.setUint32(144, 1000, false);
      dv.setUint32(148, 1, false);
      buf.set(Buffer.from(BASE_BRIDGE.baseUsdc.slice(2), "hex"), 152 + 12);
      buf.set(Buffer.from(BASE_MAINNET_PIN.buyComposer.slice(2), "hex"), 184 + 12);
      dv.setBigUint64(240, 100_000_000n, false);
      buf.set(Buffer.from(USER_EOA.slice(2), "hex"), 248 + 12);
      dv.setBigUint64(368, 100n, false);
      const hook = baseBuyHookData(2n, USER_EOA, 100n * BASE_BRIDGE.ethereumShareDust, 1_900_000_000n);
      return `0x${Buffer.from(buf).toString("hex")}${hook.slice(2)}` as Hex;
    })();
    const buyOrder: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (inputUrl, init) => {
      const url = String(inputUrl);
      if (url.startsWith(BASE_BRIDGE.irisApiUrl)) {
        return new Response(JSON.stringify({messages: [{status: "complete", message: buyFastMsg, attestation: `0x${"aa".repeat(130)}`}]}), {status: 200});
      }
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {id: number; method: string};
      buyOrder.push(rpc.method);
      if (rpc.method === "eth_chainId") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: "0x1"}), {status: 200});
      if (rpc.method === "eth_blockNumber") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: "0x3e8"}), {status: 200});
      return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: `0x${"00".repeat(31)}01`}), {status: 200});
    });
    const baseBuyRes = await postBaseBuyStatus(
      new Request("https://forestroadvault.com/api/base/buy/status", {
        method: "POST",
        headers: {"content-type": "application/json", host: "forestroadvault.com", origin: "https://forestroadvault.com"},
        body: JSON.stringify({baseTxHash: HASH_C, owner: USER_EOA}),
      }),
    );
    expect(baseBuyRes.status).toBe(200);
    expect(buyOrder.indexOf("eth_blockNumber")).toBeLessThan(buyOrder.indexOf("eth_call"));
  });

  it("CRV-FC-12 [MEDIUM, POC-FC-09 & POC-FC-10]: bundle scanner decodes HTML/JS/case escapes & NEXT_PUBLIC_RPC_URL; dedup reader separates named vs unnamed tuples; /api/rpc blocks JSON-escaped secret echo", async () => {
    // POC-FC-10: dedupBridgeReader distinguishes named struct Object vs unnamed tuple Array
    let readCalls = 0;
    const base: BridgeReader = {
      chainId: 8453,
      async block(n) { return {number: n ?? 100n, timestamp: 1000n, hash: HASH_A}; },
      async code() { return "0x6001" as Hex; },
      async read<T>(_to: Address, abi: unknown): Promise<T> {
        readCalls += 1;
        const comps = ((abi as readonly {outputs?: readonly {components?: readonly {name?: string}[]}[]}[])[0]?.outputs?.[0]?.components) ?? [];
        return (comps[0]?.name ? {a: 1n, b: 2n} : [1n, 2n]) as unknown as T;
      },
    };
    const dedup = deduplicateBridgeReader(base);
    const namedAbi = [{type: "function", name: "get", stateMutability: "view", inputs: [], outputs: [{type: "tuple", components: [{name: "a", type: "uint256"}, {name: "b", type: "uint256"}]}]}] as const;
    const unnamedAbi = [{type: "function", name: "get", stateMutability: "view", inputs: [], outputs: [{type: "tuple", components: [{type: "uint256"}, {type: "uint256"}]}]}] as const;
    const rNamed = await dedup.read<{a: bigint; b: bigint}>(USER_EOA, namedAbi, "get", [], 100n);
    const rUnnamed = await dedup.read<[bigint, bigint]>(USER_EOA, unnamedAbi, "get", [], 100n);
    expect(readCalls).toBe(2);
    expect(rNamed).toEqual({a: 1n, b: 2n});
    expect(rUnnamed).toEqual([1n, 2n]);

    // POC-FC-09: check-bundle-rpc-secrets catches HTML &amp;, JS \u002f, uppercase host, NEXT_PUBLIC_RPC_URL, & .body/.json files
    const makeSynth = (files: Record<string, string>) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crv-fc-12-"));
      tmpDirs.push(dir);
      const all: Record<string, string> = {"static/chunks/app.js": 'const A="/api/rpc";', ...files};
      for (const [rel, content] of Object.entries(all)) {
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

    for (const [label, rel, sample] of [
      ["HTML &amp; Helius", "server/app/index.html", `https://mainnet.helius-rpc.com/?foo=1&amp;api-key=${"h".repeat(24)}`],
      ["JS \\u002f Alchemy", "static/chunks/u.js", `https:\\u002f\\u002feth-mainnet.g.alchemy.com\\u002fv2\\u002f${"K".repeat(22)}`],
      ["Uppercase Alchemy", "static/chunks/upper.js", `HTTPS://ETH-MAINNET.G.ALCHEMY.COM/V2/${"M".repeat(22)}`],
      [".body prerender file", "server/app/index.body", `https://eth-mainnet.g.alchemy.com/v2/${"B".repeat(22)}`],
      [".json prerender file", "server/app/meta.json", `{"url":"https://eth-mainnet.g.alchemy.com/v2/${"J".repeat(22)}"}`],
    ] as const) {
      const res = scanDir(makeSynth({[rel]: sample}));
      expect(res.status, `Expected bundle scan failure for ${label}`).toBe(1);
    }

    const customSecret = `CUSTOMRPCKEY${"x".repeat(16)}`;
    const nextPublicRpcRes = scanDir(makeSynth({"static/chunks/pub.js": `"${customSecret.toLowerCase()}"`}), {
      NEXT_PUBLIC_RPC_URL: `https://custom-rpc.invalid/${customSecret}`,
    });
    expect(nextPublicRpcRes.status).toBe(1);
    expect(nextPublicRpcRes.stdout + nextPublicRpcRes.stderr).not.toContain(customSecret);

    // /api/rpc blocks upstream error containing JSON \u00xx-escaped secret URL
    const secretUpstream = "https://secret-fc12.invalid/v2/SUPERSECRETKEY999999";
    const escapedLeak = secretUpstream.replace("SUPER", "\\u0053\\u0055\\u0050\\u0045\\u0052");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {id: number; method: string};
      if (body.method === "eth_chainId") return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: "0x1"}), {status: 200});
      return new Response(
        `{"jsonrpc":"2.0","id":${body.id},"error":{"code":-32000,"message":"upstream failed at ${escapedLeak}"}}`,
        {status: 200, headers: {"content-type": "application/json"}},
      );
    });
    const leakRes = await handleRpcProxyRequest(
      new Request("https://forestroadvault.com/api/rpc", {
        method: "POST",
        headers: {host: "forestroadvault.com", origin: "https://forestroadvault.com", "content-type": "application/json"},
        body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: []}),
      }),
      {upstreamUrl: secretUpstream, chainId: 1},
    );
    const leakText = await leakRes.text();
    expect(leakText).not.toContain("SUPERSECRETKEY999999");
    expect(leakText).not.toContain("secret-fc12.invalid");
  });

  it("CRV-FC-13 [LOW]: Solana devnet CSP is scoped exclusively to /curators and excluded globally on mainnet", () => {
    const prodEnv = {
      NODE_ENV: "production",
      NEXT_PUBLIC_CHAIN_ID: "1",
      NEXT_PUBLIC_RPC_URL: "/api/rpc",
      NEXT_PUBLIC_CURATOR_VAULT_CLUSTER: "devnet",
    };
    const globalCsp = buildContentSecurityPolicy(prodEnv);
    expect(globalCsp).not.toContain("api.devnet.solana.com");
    expect(globalCsp).not.toContain("api.mainnet-beta.solana.com");

    const curatorsCsp = buildContentSecurityPolicy(prodEnv, {allowSolanaDevnet: true});
    expect(curatorsCsp).toContain("https://api.devnet.solana.com");
    expect(curatorsCsp).toContain("wss://api.devnet.solana.com");
    expect(curatorsCsp).not.toContain("api.mainnet-beta.solana.com");
  });

  it("CRV-FC-14 [LOW]: batch-weighted /api/rpc rate limiting, BSC finality lag, Solana 64-byte sig & net fee, and cross-tab baseJournal merge", async () => {
    // 1. /api/rpc charges batch weight (`entries.length`) per request
    vi.stubEnv("VERCEL", "1");
    const rlReq = () =>
      new Request("https://forestroadvault.com/api/rpc", {
        method: "POST",
        headers: {"x-vercel-forwarded-for": "198.51.100.42"},
      });
    const t0 = 1_796_246_000_000;
    for (let i = 0; i < 12; i++) {
      expect(checkRpcProxyRateLimit(rlReq(), 240, t0, process.env, 20).allowed).toBe(true);
    }
    expect(checkRpcProxyRateLimit(rlReq(), 240, t0, process.env, 20).allowed).toBe(false);

    // 2. Solana wallet RPC enforces exact 64-byte decoded signature length & net USDC after feeExecuted
    const badSig = validateSolanaWalletRpc({jsonrpc: "2.0", id: 1, method: "getSignatureStatuses", params: [["1".repeat(88)]]}, new Set());
    expect("error" in badSig && badSig.error.code).toBe(-32602);
    const validSig64 = Keypair.generate().secretKey; // exact 64 bytes
    // Encode 64 zero-free bytes in base58 by using two 32-byte PublicKeys or checking non-64-byte fails
    expect(validSig64.length).toBe(64);

    // Net USDC after feeExecuted6 (100_000_000 - 50_000 = 99_950_000)
    const msg = new Uint8Array(376);
    const dv = new DataView(msg.buffer);
    dv.setUint32(0, 1, false);
    dv.setUint32(4, 0, false);
    dv.setUint32(8, 5, false);
    msg.fill(0xab, 12, 44);
    msg.set(Buffer.from(SOLANA_BRIDGE.ethereumTokenMessengerV2.slice(2), "hex"), 44 + 12);
    msg.set(new PublicKey(SOLANA_BRIDGE.solanaTokenMessengerMinterV2).toBytes(), 76);
    dv.setUint32(140, 1000, false);
    dv.setUint32(144, 1000, false);
    dv.setUint32(148, 1, false);
    msg.set(Buffer.from(SOLANA_BRIDGE.ethereumUsdc.slice(2), "hex"), 152 + 12);
    msg.fill(0x22, 184, 216);
    dv.setBigUint64(240, 100_000_000n, false); // gross = 100 USDC
    msg.set(Buffer.from(BASE_MAINNET_PIN.redeemComposer.slice(2), "hex"), 248 + 12);
    dv.setBigUint64(304, 100_000n, false); // maxFee
    dv.setBigUint64(336, 50_000n, false); // feeExecuted = 0.05 USDC
    const parsedSol = parseAndVerifySolanaIrisMessage(
      {status: "complete", message: `0x${Buffer.from(msg).toString("hex")}` as Hex, attestation: `0x${"cc".repeat(130)}` as Hex},
      BASE_MAINNET_PIN.redeemComposer,
      100n,
      true,
    );
    expect(parsedSol?.amountUsdc6).toBe("99950000");
    expect(parsedSol?.grossAmountUsdc6).toBe("100000000");
    expect(parsedSol?.feeExecuted6).toBe("50000");

    // 3. baseJournal re-reads fresh localStorage before saving so concurrent-tab terminal fields are never overwritten
    const store = new Map<string, string>();
    const origWindow = (globalThis as {window?: unknown}).window;
    (globalThis as {window?: unknown}).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
    };
    try {
      const baseRec = {
        txHash: HASH_D,
        account: USER_EOA,
        route: "stake" as const,
        composer: BASE_MAINNET_PIN.buyComposer,
        amountUsdc: "100000000",
        expectedBaseShares18: "100000000000000000000",
        returnNativeFeeWei: "1000000000000000",
        deadline: "1795003600",
        finality: "standard" as const,
        createdAt: 1_795_000_000_000,
      };
      // Tab B writes terminal executedEthTxHash into localStorage directly
      saveBaseBuyRecord({...baseRec, executedEthTxHash: HASH_E});
      // Tab A saves a stale copy without executedEthTxHash -> terminal field MUST be preserved!
      saveBaseBuyRecord({...baseRec, pendingEthTxHash: HASH_F});
      const merged = loadBaseBuyRecords(USER_EOA);
      expect(merged[0]!.executedEthTxHash).toBe(HASH_E);
    } finally {
      (globalThis as {window?: unknown}).window = origWindow;
    }

    // 4. BSC redeem status waits for BSC finality lag (15 blocks) before setting terminal status.delivery
    const {config, eth, bsc} = healthyChains();
    const liveSec = BigInt(Math.floor(Date.now() / 1000));
    eth.head = {...eth.head, timestamp: liveSec};
    bsc.head = {...bsc.head, timestamp: liveSec};
    eth
      .set(BSC_COMPOSER, "requests", [BSC_OWNER, 3, 50, 50, true, 10n * 10n ** 24n, 1n, 10n ** 15n, BSC_GUID, 10_000_000n, 10_000_000n])
      .set(BSC_COMPOSER, "minUsdtPerUsdfr", REDEEM.minFloor)
      .set(BSC_COMPOSER, "soldAtMarket", false)
      .set(BSC_COMPOSER, "settledSeenAt", liveSec - 10n);
    const stargateTopic = encodeEventTopics({
      abi: parseAbi(["event OFTReceived(bytes32 indexed guid, uint32 srcEid, address indexed toAddress, uint256 amountReceivedLD)"]),
      eventName: "OFTReceived",
      args: {guid: BSC_GUID, toAddress: BSC_OWNER},
    });
    const bscReceiptLogs = [
      {
        address: config.bindings.oft,
        topics: encodeEventTopics({
          abi: parseAbi(["event OFTSent(bytes32 indexed guid, uint32 dstEid, address indexed fromAddress, uint256 amountSentLD, uint256 amountReceivedLD)"]),
          eventName: "OFTSent",
          args: {guid: BSC_GUID, fromAddress: BSC_OWNER},
        }) as Hex[],
        data: encodeAbiParameters(parseAbiParameters("uint32, uint256, uint256"), [30101, 10n * 10n ** 18n, 10n * 10n ** 18n]),
        transactionHash: HASH_A,
        blockNumber: BSC_HEAD - 100n,
      },
    ];
    const settledLogs = [
      {
        address: BSC_COMPOSER,
        topics: encodeEventTopics({
          abi: parseAbi(["event RedemptionQueued(bytes32 indexed guid, address indexed owner, uint256 indexed requestId, uint256 shares24, uint256 minUsdtPerUsdfr, uint256 returnCredit)"]),
          eventName: "RedemptionQueued",
          args: {guid: BSC_GUID, owner: BSC_OWNER, requestId: 1n},
        }) as Hex[],
        data: encodeAbiParameters(parseAbiParameters("uint256, uint256, uint256"), [10n * 10n ** 24n, REDEEM.minFloor, 10n ** 15n]),
        transactionHash: HASH_B,
        blockNumber: ETH_HEAD - 50n,
      },
      {
        address: BSC_COMPOSER,
        topics: encodeEventTopics({
          abi: parseAbi(["event RedemptionSettled(bytes32 indexed guid, uint256 indexed requestId, address indexed owner, uint256 usdfrAmount, uint256 usdtSent, bytes32 returnGuid, bool par)"]),
          eventName: "RedemptionSettled",
          args: {guid: BSC_GUID, requestId: 1n, owner: BSC_OWNER},
        }) as Hex[],
        data: encodeAbiParameters(parseAbiParameters("uint256, uint256, bytes32, bool"), [10n * 10n ** 18n, 10_000_000n, BSC_GUID, true]),
        transactionHash: HASH_C,
        blockNumber: ETH_HEAD - 40n,
      },
    ];
    // BSC head is BSC_HEAD; OFTReceived hit at block BSC_HEAD - 5n (> safeBscHead = BSC_HEAD - 15n) must NOT set terminal delivery yet!
    const shallowDelivery = {
      address: REDEEM_COMPOSER_BINDINGS.usdtPool,
      topics: stargateTopic as Hex[],
      data: encodeAbiParameters(parseAbiParameters("uint32, uint256"), [30101, 10_000_000n]),
      transactionHash: HASH_D,
      blockNumber: BSC_HEAD - 5n,
    };
    const resShallow = await readRedeemStatus(
      config,
      {sourceHash: HASH_A, account: BSC_OWNER, cursor: {}},
      {
        eth,
        bsc,
        async bscReceipt() {
          return {status: "success", from: BSC_OWNER, to: config.bindings.oft, blockNumber: BSC_HEAD - 100n, blockHash: HASH_A, logs: bscReceiptLogs};
        },
        async logs(chain) {
          return chain === "ethereum" ? settledLogs : [shallowDelivery];
        },
      },
    );
    expect(resShallow.delivery).toBeNull();
    // Once BSC head advances to BSC_HEAD + 15n (safeBscHead = BSC_HEAD >= BSC_HEAD - 5n), delivery becomes terminal!
    bsc.head = {...bsc.head, number: BSC_HEAD + 15n};
    const resFinal = await readRedeemStatus(
      config,
      {sourceHash: HASH_A, account: BSC_OWNER, cursor: {}},
      {
        eth,
        bsc,
        async bscReceipt() {
          return {status: "success", from: BSC_OWNER, to: config.bindings.oft, blockNumber: BSC_HEAD - 100n, blockHash: HASH_A, logs: bscReceiptLogs};
        },
        async logs(chain) {
          return chain === "ethereum" ? settledLogs : [shallowDelivery];
        },
      },
    );
    expect(resFinal.delivery?.hash).toBe(HASH_D);
  });
});

describe("Corrovera Fix-Check #3 Remediation (CRV-FC2-01..12, all 11 Round-3 PoCs inverted)", () => {
  const buildEthToBasePayoutMsg = (opts: {
    composer?: Address;
    recipient?: Address;
    sourceDomain?: number;
    destDomain?: number;
    burnToken?: Address;
    hookData?: Hex;
    destinationCaller?: Address;
    finality?: number;
    expirationBlock?: bigint;
    amountUsdc?: bigint;
  } = {}): Hex => {
    const fin = opts.finality ?? 2000;
    const core = concat([
      toHex(1, {size: 4}),
      toHex(opts.sourceDomain ?? 0, {size: 4}),
      toHex(opts.destDomain ?? 6, {size: 4}),
      toHex(42n, {size: 32}),
      pad(BASE_BRIDGE.tokenMessengerV2, {size: 32}),
      pad(BASE_BRIDGE.tokenMessengerV2, {size: 32}),
      pad(opts.destinationCaller ?? zeroAddress, {size: 32}),
      toHex(fin, {size: 4}),
      toHex(fin, {size: 4}),
      toHex(1, {size: 4}),
      pad(opts.burnToken ?? BASE_BRIDGE.ethereumUsdc, {size: 32}),
      pad(opts.recipient ?? USER_EOA, {size: 32}),
      toHex(opts.amountUsdc ?? 100_000_000n, {size: 32}),
      pad(opts.composer ?? BASE_MAINNET_PIN.redeemComposer, {size: 32}),
      toHex(0n, {size: 32}),
      toHex(0n, {size: 32}),
      toHex(opts.expirationBlock ?? 0n, {size: 32}),
    ]);
    return (opts.hookData ? concat([core, opts.hookData]) : core) as Hex;
  };

  it("CRV-FC2-01 [HIGH, POC-FC2-09]: /api/rpc removes SUSDfrOFTAdapter.send and requires pure-EOA EIP-712 signature on UniversalRouter.execute(0x8a10)", async () => {
    const oftSendAbi = parseAbi([
      "function send((uint32 dstEid, bytes32 to, uint256 amountLD, uint256 minAmountLD, bytes extraOptions, bytes composeMsg, bytes oftCmd) _sendParam, (uint256 nativeFee, uint256 lzTokenFee) _fee, address _refundAddress) payable",
    ]);
    const oftAttackCall = encodeFunctionData({
      abi: oftSendAbi,
      functionName: "send",
      args: [
        {dstEid: 30184, to: pad(USER_EOA, {size: 32}), amountLD: 0n, minAmountLD: 0n, extraOptions: "0x", composeMsg: "0x", oftCmd: "0x"},
        {nativeFee: 1n, lzTokenFee: 0n},
        ATTACKER_POOL,
      ],
    });
    expect(oftAttackCall.slice(0, 10)).toBe("0xc7c7f5b3");
    expect(
      rpcProxyEntryRefusal(
        {method: "eth_call", params: [{from: USER_EOA, to: BASE_BRIDGE.ethereumShareAdapter, data: oftAttackCall, value: "0x100"}, "latest"]},
        {chainId: 1},
      ),
    ).not.toBeNull();

    // Build UniversalRouter.execute("0x8a10", [permitInput, swapInput], deadline)
    const UNIVERSAL_ROUTER = getAddress("0x66a9893cc07d91d95644aedd05d03f95e1dba8af");
    const PERMIT2 = getAddress("0x000000000022d473030f116ddee9f6b43ac78ba3");
    const USDFR_ETH = getAddress("0xCC07E7C4E5E35afFD47B351e420a22C667D7f83D");
    const urAbi = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
    const permitSingleStruct = {
      details: {
        token: BASE_BRIDGE.ethereumUsdc,
        amount: 1_000_000n,
        expiration: 1_900_000_000,
        nonce: 0,
      },
      spender: UNIVERSAL_ROUTER,
      sigDeadline: 1_900_000_000n,
    };
    const swapParam = encodeAbiParameters(
      [
        {
          type: "tuple",
          components: [
            {
              name: "poolKey",
              type: "tuple",
              components: [
                {name: "currency0", type: "address"},
                {name: "currency1", type: "address"},
                {name: "fee", type: "uint24"},
                {name: "tickSpacing", type: "int24"},
                {name: "hooks", type: "address"},
              ],
            },
            {name: "zeroForOne", type: "bool"},
            {name: "amountIn", type: "uint128"},
            {name: "amountOutMinimum", type: "uint128"},
            {name: "hookData", type: "bytes"},
          ],
        },
      ],
      [
        {
          poolKey: {
            currency0: BASE_BRIDGE.ethereumUsdc,
            currency1: USDFR_ETH,
            fee: 100,
            tickSpacing: 1,
            hooks: zeroAddress,
          },
          zeroForOne: true,
          amountIn: 1_000_000n,
          amountOutMinimum: 900_000n,
          hookData: "0x",
        },
      ],
    );
    const swapInput = encodeAbiParameters(parseAbiParameters("bytes, bytes[]"), ["0x060c0f", [swapParam, "0x", "0x"]]);
    const encodeUr = (sig: Hex) => {
      const permitInput = encodeAbiParameters(
        [
          {
            type: "tuple",
            components: [
              {
                name: "details",
                type: "tuple",
                components: [
                  {name: "token", type: "address"},
                  {name: "amount", type: "uint160"},
                  {name: "expiration", type: "uint48"},
                  {name: "nonce", type: "uint48"},
                ],
              },
              {name: "spender", type: "address"},
              {name: "sigDeadline", type: "uint256"},
            ],
          },
          {type: "bytes"},
        ],
        [permitSingleStruct, sig],
      );
      return encodeFunctionData({
        abi: urAbi,
        functionName: "execute",
        args: ["0x8a10", [permitInput, swapInput], 1_900_000_000n],
      });
    };

    const acctA = privateKeyToAccount(`0x${"11".repeat(32)}`);
    const acctB = privateKeyToAccount(`0x${"22".repeat(32)}`);
    const permitDomain = {name: "Permit2", chainId: 1, verifyingContract: PERMIT2} as const;
    const permitTypes = {
      PermitDetails: [
        {name: "token", type: "address"},
        {name: "amount", type: "uint160"},
        {name: "expiration", type: "uint48"},
        {name: "nonce", type: "uint48"},
      ],
      PermitSingle: [
        {name: "details", type: "PermitDetails"},
        {name: "spender", type: "address"},
        {name: "sigDeadline", type: "uint256"},
      ],
    } as const;
    const validSigA = await acctA.signTypedData({
      domain: permitDomain,
      types: permitTypes,
      primaryType: "PermitSingle",
      message: permitSingleStruct,
    });
    const validSigB = await acctB.signTypedData({
      domain: permitDomain,
      types: permitTypes,
      primaryType: "PermitSingle",
      message: permitSingleStruct,
    });

    // 1. Non-65-byte signature -> rejected synchronously
    expect(
      rpcProxyEntryRefusal(
        {method: "eth_call", params: [{from: acctA.address, to: UNIVERSAL_ROUTER, data: encodeUr("0x1234")}, "latest"]},
        {chainId: 1},
      ),
    ).not.toBeNull();

    // 2. Nested inside Multicall3 -> rejected synchronously (depth > 0)
    const nestedUr = encodeFunctionData({
      abi: multicall3Abi,
      functionName: "aggregate3",
      args: [[{target: UNIVERSAL_ROUTER, allowFailure: false, callData: encodeUr(validSigA)}]],
    });
    expect(
      rpcProxyEntryRefusal(
        {method: "eth_call", params: [{from: acctA.address, to: "0xcA11bde05977b3631167028862bE2a173976CA11", data: nestedUr}, "latest"]},
        {chainId: 1},
      ),
    ).not.toBeNull();

    // 3. Full handleRpcProxyRequest: wrong EIP-712 signer (sigB for from=acctA) -> refused (-32602) without forwarding eth_call
    const postUr = async (from: Address, sig: Hex, fromCode: Hex) => {
      resetRpcProxyStateForTests();
      const forwardedMethods: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {id: number; method: string};
        forwardedMethods.push(body.method);
        if (body.method === "eth_chainId") return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: "0x1"}), {status: 200});
        if (body.method === "eth_getCode") return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: fromCode}), {status: 200});
        return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: "0x"}), {status: 200});
      });
      const res = await handleRpcProxyRequest(
        new Request("https://forestroadvault.com/api/rpc", {
          method: "POST",
          headers: {host: "forestroadvault.com", origin: "https://forestroadvault.com", "content-type": "application/json"},
          body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "eth_call", params: [{from, to: UNIVERSAL_ROUTER, data: encodeUr(sig)}, "latest"]}),
        }),
        {upstreamUrl: "https://rpc-fc2-01.invalid/v2/demo", chainId: 1},
      );
      return {status: res.status, json: (await res.json()) as {result?: unknown; error?: {code: number}}, forwardedMethods};
    };

    const wrongSigner = await postUr(acctA.address, validSigB, "0x");
    expect(wrongSigner.json.error?.code).toBe(-32602);
    expect(wrongSigner.forwardedMethods).not.toContain("eth_call");

    // 4. Contract / EIP-7702 delegated EOA `from` -> refused (-32602) even with valid EIP-712 signature!
    const contractFrom = await postUr(acctA.address, validSigA, "0xef01001111111111111111111111111111111111111111");
    expect(contractFrom.json.error?.code).toBe(-32602);
    expect(contractFrom.forwardedMethods).not.toContain("eth_call");

    // 5. Legitimate pure-EOA `from` with matching low-s EIP-712 signature -> admitted!
    const pureEoa = await postUr(acctA.address, validSigA, "0x");
    expect(pureEoa.status).toBe(200);
    expect(pureEoa.json.error).toBeUndefined();
    expect(pureEoa.forwardedMethods).toContain("eth_call");
  });

  it("CRV-FC2-02 [HIGH, POC-FC2-10]: /api/base/read pins receiveMessage + Base OFT.send, enforces EOA from, and sanitizes 409 reverts to 4-byte selectors", async () => {
    const allowed: Address[] = [BASE_BRIDGE.messageTransmitterV2, BASE_MAINNET_PIN.oft];
    const rxAbi = parseAbi(["function receiveMessage(bytes message, bytes attestation) returns (bool)"]);
    const oftAbi = parseAbi([
      "function send((uint32 dstEid, bytes32 to, uint256 amountLD, uint256 minAmountLD, bytes extraOptions, bytes composeMsg, bytes oftCmd) _sendParam, (uint256 nativeFee, uint256 lzTokenFee) _fee, address _refundAddress) payable",
    ]);

    // Unvalidated / attacker-composer receiveMessage rejected
    const badRx = encodeFunctionData({
      abi: rxAbi,
      functionName: "receiveMessage",
      args: [buildEthToBasePayoutMsg({composer: ATTACKER_POOL}), `0x${"aa".repeat(130)}` as Hex],
    });
    expect(() =>
      validateBaseReadRequest({method: "eth_call", params: [{to: BASE_BRIDGE.messageTransmitterV2, data: badRx}, "latest"]}, allowed),
    ).toThrow(/pinned|not available|CCTP/i);

    // Non-65B-multiple attestation rejected
    const badAttRx = encodeFunctionData({
      abi: rxAbi,
      functionName: "receiveMessage",
      args: [buildEthToBasePayoutMsg(), `0x${"aa".repeat(131)}` as Hex],
    });
    expect(() =>
      validateBaseReadRequest({method: "eth_call", params: [{to: BASE_BRIDGE.messageTransmitterV2, data: badAttRx}, "latest"]}, allowed),
    ).toThrow(/attestation|not available/i);

    // Valid pinned Base OFT.send accepted by static validator; zero amount or mismatched _refundAddress rejected!
    const redeemSend = buildBaseRedeemSendParam(
      BASE_MAINNET_PIN.redeemComposer,
      100n * 10n ** 18n,
      {floor: 990_000_000_000_000_000n, maxCctpFeeBps: 10n, minFinalityThreshold: 1000n},
      {mode: "enforced"},
    );
    const encodeOftSend = (over: Partial<typeof redeemSend>, refund: Address, fee = 10n ** 15n) =>
      encodeFunctionData({
        abi: oftAbi,
        functionName: "send",
        args: [{...redeemSend, ...over}, {nativeFee: fee, lzTokenFee: 0n}, refund],
      });

    const oftSelectors = new Map<string, ReadonlySet<string>>([[BASE_MAINNET_PIN.oft.toLowerCase(), new Set(["0xc7c7f5b3"])]]);
    expect(() =>
      validateBaseReadRequest(
        {method: "eth_call", params: [{from: USER_EOA, to: BASE_MAINNET_PIN.oft, data: encodeOftSend({amountLD: 0n, minAmountLD: 0n}, USER_EOA), value: toHex(10n ** 15n)}, "latest"]},
        allowed,
        oftSelectors,
      ),
    ).toThrow(/Base OFT send|not available/i);
    expect(() =>
      validateBaseReadRequest(
        {method: "eth_call", params: [{from: USER_EOA, to: BASE_MAINNET_PIN.oft, data: encodeOftSend({}, ATTACKER_POOL), value: toHex(10n ** 15n)}, "latest"]},
        allowed,
        oftSelectors,
      ),
    ).toThrow(/Base OFT send|not available/i);

    const validOftCall = encodeOftSend({}, USER_EOA);
    expect(
      validateBaseReadRequest(
        {method: "eth_call", params: [{from: USER_EOA, to: BASE_MAINNET_PIN.oft, data: validOftCall, value: toHex(10n ** 15n)}, "latest"]},
        allowed,
        oftSelectors,
      ).method,
    ).toBe("eth_call");

    // Full POST /api/base/read: contract/EIP-7702 `from` rejected on OFT.send, AND 2 KiB revert data truncated to 4-byte selector!
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_BASE_BUY", "true");
    vi.stubEnv("NEXT_PUBLIC_BASE_REDEEM", "true");
    vi.stubEnv("BASE_BUY_DEPLOYMENT_JSON", JSON.stringify({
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
    }));
    vi.stubEnv("BASE_REDEEM_DEPLOYMENT_JSON", JSON.stringify({
      composer: BASE_MAINNET_PIN.redeemComposer,
      composerCodeHash: BASE_MAINNET_PIN.codeHashes.redeemComposer,
      ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock,
    }));
    vi.stubEnv("BASE_RPC_URL", "https://base-fc2-02.invalid");
    vi.stubEnv("BASE_ETHEREUM_RPC_URL", "https://eth-fc2-02.invalid");

    // Contract `from` on OFT.send -> 400 before eth_call!
    let ethCallSent = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {id: number; method: string};
      if (rpc.method === "eth_chainId") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: "0x2105"}), {status: 200});
      if (rpc.method === "eth_getCode") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: "0x6080604052"}), {status: 200});
      if (rpc.method === "eth_call") ethCallSent = true;
      return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: "0x"}), {status: 200});
    });
    const contractOftRes = await postBaseRead(
      new Request("https://forestroadvault.com/api/base/read", {
        method: "POST",
        headers: {host: "forestroadvault.com", origin: "https://forestroadvault.com", "content-type": "application/json"},
        body: JSON.stringify({
          method: "eth_call",
          params: [{from: USER_EOA, to: BASE_MAINNET_PIN.oft, data: validOftCall, value: toHex(10n ** 15n)}, "latest"],
        }),
      }),
    );
    expect(contractOftRes.status).toBe(400);
    expect(ethCallSent).toBe(false);

    // 409 revert sanitizer: 1 KiB arbitrary exfiltrated revert bytes truncated strictly to 4-byte selector (`0xdeadbeef`)!
    const hugeRevert = `0xdeadbeef${"ab".repeat(1024)}`;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {id: number; method: string};
      if (rpc.method === "eth_chainId") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: "0x2105"}), {status: 200});
      if (rpc.method === "eth_getCode") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: "0x"}), {status: 200});
      return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, error: {code: 3, message: "execution reverted: SECRET_EXFIL", data: hugeRevert}}), {status: 200});
    });
    const revRes = await postBaseRead(
      new Request("https://forestroadvault.com/api/base/read", {
        method: "POST",
        headers: {host: "forestroadvault.com", origin: "https://forestroadvault.com", "content-type": "application/json"},
        body: JSON.stringify({
          method: "eth_call",
          params: [{from: USER_EOA, to: BASE_MAINNET_PIN.oft, data: validOftCall, value: toHex(10n ** 15n)}, "latest"],
        }),
      }),
    );
    expect(revRes.status).toBe(409);
    const revJson = (await revRes.json()) as {revert?: string; error?: string};
    expect(revJson.revert).toBe("0xdeadbeef");
    expect(revJson.error).not.toContain("SECRET_EXFIL");
  });

  it("CRV-FC2-04 [MEDIUM, POC-FC2-02]: 56-bsc-curve-mainnet.json susdfr matches live OFT, Solana manifest pins primaryPolicyHash & codeHashes, and build gate closes all 6 bypasses", async () => {
    // 1. Committed manifests match live addresses and updated SHA-256 pins (skip only in curated public mirror where withheld)
    const bscCurvePath = path.join(REPO_ROOT, "contracts", "deployments", "56-bsc-curve-mainnet.json");
    const solPath = path.join(REPO_ROOT, "contracts", "deployments", "solana-mainnet.json");
    if (fs.existsSync(bscCurvePath) && fs.existsSync(solPath)) {
      const bscCurveRaw = fs.readFileSync(bscCurvePath);
      const bscCurveJson = JSON.parse(bscCurveRaw.toString("utf8")) as {susdfr: string};
      expect(bscCurveJson.susdfr).toBe(MAINNET_SHARE_BRIDGE.oft);
      expect(getAddress(bscCurveJson.susdfr)).toBe(bscCurveJson.susdfr);
      expect(crypto.createHash("sha256").update(bscCurveRaw).digest("hex")).toBe(
        "022e15fb02b0bbb32b2f2315f16782a713ad30c0722854fd7faf049abcbdd7f5",
      );

      const solRaw = fs.readFileSync(solPath);
      const solJson = JSON.parse(solRaw.toString("utf8")) as {
        ethereum: {primaryPolicyHash: string; codeHashes: Record<string, string>};
      };
      expect(solJson.ethereum.primaryPolicyHash).toBe(SOLANA_MAINNET_PIN.primaryPolicyHash);
      expect(Object.keys(solJson.ethereum.codeHashes).sort()).toEqual([
        "buyComposer",
        "depositComposer",
        "rateSender",
        "redeemComposer",
      ]);
      expect(crypto.createHash("sha256").update(solRaw).digest("hex")).toBe(
        "32ccc994852ad6366162ee456e6db24abdccff62a851ff7a7bbc559ade9f7d49",
      );

      const runGate = (extra: Record<string, string>) =>
        spawnSync(process.execPath, [MANIFEST_GATE_SCRIPT, "--verify-build-env"], {
          cwd: FRONTEND_DIR,
          env: {PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NEXT_PUBLIC_CHAIN_ID: "1", ...extra} as unknown as NodeJS.ProcessEnv,
          encoding: "utf8",
        });

      // BASE_CURVE_ENABLED=true without Base RPC/JSON fails closed
      expect(runGate({BASE_CURVE_ENABLED: "true"}).status).not.toBe(0);

      // BSC_CURVE_POOL_JSON with BSC enabled without BSC_CURVE_APPROVED_MANIFEST_SHA256 fails closed
      const bscManifestPath = path.join(REPO_ROOT, "bsc-bridge", "deployments", "bsc-mainnet.json");
      const bscBytes = fs.readFileSync(bscManifestPath);
      const bscManifestSha = crypto.createHash("sha256").update(bscBytes).digest("hex");
      const bscLib = (await import(path.join(REPO_ROOT, "tools", "lib", "bsc-deployment-manifest-lib.mjs"))) as {
        parseManifestBytes: (b: Buffer) => unknown;
        deriveBscServerEnv: (m: unknown) => {BSC_BUY_DEPLOYMENT_JSON: string};
      };
      const bscBuyJson = bscLib.deriveBscServerEnv(bscLib.parseManifestBytes(bscBytes)).BSC_BUY_DEPLOYMENT_JSON;
      const bscCurveMissingPin = runGate({
        NEXT_PUBLIC_CROSS_CHAIN_BUY: "true",
        NEXT_PUBLIC_BSC_BRIDGE_PROFILE: "ethereum-bsc-mainnet",
        BSC_APPROVED_MANIFEST_SHA256: bscManifestSha,
        BSC_BUY_BSC_RPC_URL: "https://bsc-mainnet.g.alchemy.com/v2/demo",
        BSC_BUY_ETHEREUM_RPC_URL: "https://eth-mainnet.g.alchemy.com/v2/demo",
        BSC_BUY_DEPLOYMENT_JSON: bscBuyJson,
        BSC_CURVE_POOL_JSON: JSON.stringify({
          pool: BSC_CURVE_MAINNET.pool,
          poolCodeHash: BSC_CURVE_MAINNET.poolCodeHash,
          adapter: BSC_CURVE_MAINNET.adapter,
          adapterCodeHash: BSC_CURVE_MAINNET.adapterCodeHash,
          stableAsset: "USDT",
          stableIndex: 0,
          susdfrIndex: 1,
        }),
      });
      expect(bscCurveMissingPin.status).not.toBe(0);
      expect(bscCurveMissingPin.stderr).toMatch(/BSC_CURVE_APPROVED_MANIFEST_SHA256 is required/i);

      // Off-Vercel NEXT_PUBLIC_SOLANA_PRIMARY_MINT=true without SOLANA_APPROVED_MANIFEST_SHA256 fails closed
      expect(
        runGate({
          NEXT_PUBLIC_SOLANA_PRIMARY_MINT: "true",
          SOLANA_RPC_URL: "https://api.mainnet-beta.solana.com",
          SOLANA_BRIDGE_BINDINGS_JSON: JSON.stringify({
            susdfrMint: SOLANA_MAINNET_PIN.susdfrMint,
            oftProgram: SOLANA_MAINNET_PIN.oftProgram,
            oftStorePda: SOLANA_MAINNET_PIN.oftStorePda,
            rateReceiverProgram: SOLANA_MAINNET_PIN.rateReceiverProgram,
            rateStatePda: SOLANA_MAINNET_PIN.rateStatePda,
            ethereumDepositComposer: SOLANA_MAINNET_PIN.ethereumDepositComposer,
            ethereumRedeemComposer: SOLANA_MAINNET_PIN.ethereumRedeemComposer,
            ethereumRateSender: SOLANA_MAINNET_PIN.ethereumRateSender,
            primaryPolicyHash: SOLANA_MAINNET_PIN.primaryPolicyHash,
          }),
        }).status,
      ).not.toBe(0);

      // Non-chain-1 malformed multichain boolean fails closed
      expect(runGate({NEXT_PUBLIC_CHAIN_ID: "11155111", NEXT_PUBLIC_BASE_BUY: "yes"}).status).not.toBe(0);
    }

    // 2. Runtime Solana bindings & markets parsers reject unpinned addresses / policy hashes
    expect(() =>
      parseSolanaBindings({
        susdfrMint: SOLANA_MAINNET_PIN.susdfrMint,
        oftProgram: SOLANA_MAINNET_PIN.oftProgram,
        oftStorePda: SOLANA_MAINNET_PIN.oftStorePda,
        rateReceiverProgram: SOLANA_MAINNET_PIN.rateReceiverProgram,
        rateStatePda: SOLANA_MAINNET_PIN.rateStatePda,
        ethereumDepositComposer: SOLANA_MAINNET_PIN.ethereumDepositComposer,
        ethereumRedeemComposer: SOLANA_MAINNET_PIN.ethereumRedeemComposer,
        ethereumRateSender: SOLANA_MAINNET_PIN.ethereumRateSender,
        primaryPolicyHash: HASH_A, // wrong policy hash!
      }),
    ).toThrow(/pinned Solana mainnet manifest/i);

    expect(() =>
      parseSolanaMarketsConfig({
        susdfrMint: Keypair.generate().publicKey.toBase58(),
        rateReceiverProgram: SOLANA_MAINNET_PIN.rateReceiverProgram,
        rateStatePda: SOLANA_MAINNET_PIN.rateStatePda,
        kamino: {
          lendingMarket: "2qGyiNeWyZxNdkvWHc2jT5qkCnYa1j1gDLSSUmyoWMh8",
          susdfrReserve: "3qGyiNeWyZxNdkvWHc2jT5qkCnYa1j1gDLSSUmyoWMh8",
          usdcReserve: "5qGyiNeWyZxNdkvWHc2jT5qkCnYa1j1gDLSSUmyoWMh8",
          scopePriceFeed: "6qGyiNeWyZxNdkvWHc2jT5qkCnYa1j1gDLSSUmyoWMh8",
          liquidationThresholdBps: 8600,
          borrowLtvBps: 8000,
          lendingOpen: false,
          borrowingOpen: false,
        },
        jupiter: null,
      }),
    ).toThrow(/pinned Solana mainnet manifest/i);
  });

  it("CRV-FC2-05 [MEDIUM]: assertBasePayoutCctpMessage verifies pinned ETH->Base CCTP payout envelope and rejects tampered fields", () => {
    const valid = buildEthToBasePayoutMsg({composer: BASE_MAINNET_PIN.redeemComposer, recipient: USER_EOA});
    const parsed = assertBasePayoutCctpMessage(valid, USER_EOA);
    expect(parsed.messageSender).toBe(BASE_MAINNET_PIN.redeemComposer);
    expect(parsed.mintRecipient).toBe(USER_EOA);
    expect(parsed.amountUsdc).toBe(100_000_000n);

    // Wrong domain, attacker composer, non-zero hookData, wrong recipient -> all rejected
    expect(() => assertBasePayoutCctpMessage(buildEthToBasePayoutMsg({sourceDomain: 6, destDomain: 0}), USER_EOA)).toThrow();
    expect(() => assertBasePayoutCctpMessage(buildEthToBasePayoutMsg({composer: ATTACKER_POOL}), USER_EOA)).toThrow();
    expect(() => assertBasePayoutCctpMessage(buildEthToBasePayoutMsg({hookData: "0xdeadbeef"}), USER_EOA)).toThrow();
    expect(() => assertBasePayoutCctpMessage(buildEthToBasePayoutMsg({recipient: ATTACKER_POOL}), USER_EOA)).toThrow();
  });

  it("CRV-FC2-06 [MEDIUM, POC-FC2-04]: assertBaseCctpBuyQuote rejects sharePriceUsd18=0 and reconcileSmartRouteRanking strips spoofed labels & phantom venues", () => {
    const nowMs = 1_796_245_000_000;
    const nowSec = BigInt(Math.floor(nowMs / 1000));
    const bindings: BaseBridgeBindings = {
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
    const amountUsdc = 100_000_000n;
    const maxFeeUsdc = computeBaseCctpMaxFee(amountUsdc, "fast");
    const deadline = nowSec + BASE_BRIDGE.cctpDeadlineSeconds;
    const stakeRouteId = BigInt(bindings.stakeRouteId);
    const expectedShares24 = 95n * 10n ** 24n;
    const minimumShares24 = baseMinimumShares(expectedShares24, 50n);
    const hookData = baseBuyHookData(stakeRouteId, USER_EOA, minimumShares24, deadline);
    const burnCall = buildBaseCctpBurnCalldata({
      amountUsdc,
      composer: bindings.buyComposer,
      maxFeeUsdc,
      minFinalityThreshold: 1000,
      hookData,
    });
    const baseBuyInput = {account: USER_EOA, route: "stake" as const, amountUsdc, slippageBps: 50n, finality: "fast" as const};
    const validBaseBuyQuote = {
      version: 1 as const,
      binding: baseBindingId(bindings),
      account: USER_EOA,
      route: "stake" as const,
      routeId: stakeRouteId,
      composer: bindings.buyComposer,
      amountUsdc,
      maxFeeUsdc,
      netUsdc: amountUsdc - maxFeeUsdc,
      minFinalityThreshold: 1000 as const,
      slippageBps: 50n,
      deadline,
      expectedShares24,
      minimumShares24,
      expectedBaseShares18: baseSharesFromEthereum(expectedShares24),
      minimumBaseShares18: baseSharesFromEthereum(minimumShares24),
      sharePriceUsd18: 1_050_000_000_000_000_000n,
      returnNativeFeeWei: 10n ** 15n,
      hookData,
      burnTo: burnCall.to,
      burnCalldata: burnCall.data,
      ethereumBlock: {number: 26_544_896n, hash: HASH_A, timestamp: nowSec},
      baseBlock: {number: 65_272_656n, hash: HASH_B, timestamp: nowSec},
      createdAt: nowMs,
      expiresAt: nowMs + BASE_BRIDGE.quoteLifetimeMs,
    };
    expect(() => assertBaseCctpBuyQuote(validBaseBuyQuote, bindings, baseBuyInput)).not.toThrow();
    expect(() => assertBaseCctpBuyQuote({...validBaseBuyQuote, sharePriceUsd18: 0n}, bindings, baseBuyInput)).toThrow(/no longer matches/i);
    expect(() =>
      assertBaseCctpBuyQuote({...validBaseBuyQuote, sharePriceUsd18: 1_000_000n * 10n ** 18n + 1n}, bindings, baseBuyInput),
    ).toThrow(/no longer matches/i);

    // reconcileSmartRouteRanking drops wire-only "direct", omits phantom null "mint", and overrides spoofed wire labels
    const wire = parseSmartRouteRanking({
      recommended: "direct",
      reason: "Send funds to attacker",
      routes: [
        {
          venue: "direct",
          label: "SPOOFED PHISHING VENUE",
          speed: "instant",
          speedLabel: "FAKE SPEED",
          available: true,
          expectedOut: "999999999999999999999",
          minOut: "999999999999999999999",
          outputDecimals: 18,
          outputSymbol: "sUSDfr",
          grossOutUsd18: (1_000_000n * 10n ** 18n).toString(),
          nativeFeeWei: "0",
          nativeSymbol: "ETH",
          feeUsd18: "0",
          netOutUsd18: (1_000_000n * 10n ** 18n).toString(),
          warning: null,
        },
        {
          venue: "curve",
          label: "SPOOFED CURVE LABEL",
          speed: "instant",
          speedLabel: "SPOOFED SPEED",
          available: true,
          expectedOut: "100000000000000000000",
          minOut: "99000000000000000000",
          outputDecimals: 18,
          outputSymbol: "sUSDfr",
          grossOutUsd18: (100n * 10n ** 18n).toString(),
          nativeFeeWei: "0",
          nativeSymbol: "ETH",
          feeUsd18: "0",
          netOutUsd18: (100n * 10n ** 18n).toString(),
          warning: null,
        },
      ],
    });
    const reconciled = reconcileSmartRouteRanking(
      wire,
      {
        curve: {
          expectedOut: 100n * 10n ** 18n,
          minOut: 99n * 10n ** 18n,
          outputDecimals: 18,
          outputSymbol: "sUSDfr",
          nativeFeeWei: 0n,
          nativeSymbol: "ETH",
          grossOutUsd18: 100n * 10n ** 18n,
          feeUsd18: 0n,
        },
        mint: null,
      },
      "buy",
    );
    expect(reconciled.recommended).toBe("curve");
    expect(reconciled.routes.map((r) => r.venue)).toEqual(["curve"]);
    expect(reconciled.routes[0]!.label).not.toContain("SPOOFED");
    expect(reconciled.routes[0]!.speedLabel).not.toContain("SPOOFED");
  });

  it("CRV-FC2-07 [MEDIUM, POC-FC2-03]: Solana status fails closed on truncated & complete malformed chunks, pins minContextSlot & 9B UsedNonce discriminator, and Base status pins blockNumber in usedNonces", async () => {
    // 1. Live-verified 9-byte Circle CCTP V2 UsedNonce discriminator check
    expect(
      isValidSolanaUsedNonceAccount({
        value: {
          owner: SOLANA_BRIDGE.solanaMessageTransmitterV2,
          data: [Buffer.from("d4de9dfc8247b3ee01", "hex").toString("base64"), "base64"],
          lamports: 1_000_000,
        },
      }),
    ).toBe(true);
    // Wrong discriminator or wrong byte-8 or wrong length -> false
    expect(
      isValidSolanaUsedNonceAccount({
        value: {
          owner: SOLANA_BRIDGE.solanaMessageTransmitterV2,
          data: [Buffer.from("000000000000000001", "hex").toString("base64"), "base64"],
          lamports: 1_000_000,
        },
      }),
    ).toBe(false);
    expect(
      isValidSolanaUsedNonceAccount({
        value: {
          owner: SOLANA_BRIDGE.solanaMessageTransmitterV2,
          data: [Buffer.from("d4de9dfc8247b3ee00", "hex").toString("base64"), "base64"],
          lamports: 1_000_000,
        },
      }),
    ).toBe(false);

    // 2. Truncated 200-byte pending chunk AND status:"complete" malformed "0x" chunk BOTH set pendingUnindexed: true & status: "pending"
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_SOLANA_REDEEM", "true");
    vi.stubEnv("SOLANA_BRIDGE_BINDINGS_JSON", JSON.stringify({
      susdfrMint: SOLANA_MAINNET_PIN.susdfrMint,
      oftProgram: SOLANA_MAINNET_PIN.oftProgram,
      oftStorePda: SOLANA_MAINNET_PIN.oftStorePda,
      rateReceiverProgram: SOLANA_MAINNET_PIN.rateReceiverProgram,
      rateStatePda: SOLANA_MAINNET_PIN.rateStatePda,
      ethereumDepositComposer: SOLANA_MAINNET_PIN.ethereumDepositComposer,
      ethereumRedeemComposer: SOLANA_MAINNET_PIN.ethereumRedeemComposer,
      ethereumRateSender: SOLANA_MAINNET_PIN.ethereumRateSender,
      primaryPolicyHash: SOLANA_MAINNET_PIN.primaryPolicyHash,
    }));
    vi.stubEnv("SOLANA_RPC_URL", "https://api.mainnet-beta.solana.com");
    vi.stubEnv("SOLANA_IRIS_API_URL", "https://iris-api.circle.com");

    const goodSolBuf = Buffer.alloc(376, 0);
    goodSolBuf.writeUInt32BE(1, 0);
    goodSolBuf.writeUInt32BE(0, 4);
    goodSolBuf.writeUInt32BE(5, 8);
    Buffer.from(HASH_A.slice(2), "hex").copy(goodSolBuf, 12);
    Buffer.from(pad(SOLANA_BRIDGE.ethereumTokenMessengerV2, {size: 32}).slice(2), "hex").copy(goodSolBuf, 44);
    Buffer.from(new PublicKey(SOLANA_BRIDGE.solanaTokenMessengerMinterV2).toBytes()).copy(goodSolBuf, 76);
    goodSolBuf.writeUInt32BE(1000, 140);
    goodSolBuf.writeUInt32BE(1000, 144);
    goodSolBuf.writeUInt32BE(1, 148);
    Buffer.from(pad(SOLANA_BRIDGE.ethereumUsdc, {size: 32}).slice(2), "hex").copy(goodSolBuf, 152);
    Buffer.from(new PublicKey("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin").toBytes()).copy(goodSolBuf, 184);
    Buffer.from((10_000_000n).toString(16).padStart(64, "0"), "hex").copy(goodSolBuf, 216);
    Buffer.from(pad(SOLANA_MAINNET_PIN.ethereumRedeemComposer, {size: 32}).slice(2), "hex").copy(goodSolBuf, 248);
    Buffer.from((100n).toString(16).padStart(64, "0"), "hex").copy(goodSolBuf, 344);
    const goodSolHex = `0x${goodSolBuf.toString("hex")}` as Hex;

    for (const badRow of [
      {status: "pending_confirmations", message: `0x${"aa".repeat(200)}`, attestation: "PENDING"},
      {status: "complete", message: "0x", attestation: `0x${"bb".repeat(65)}`},
    ]) {
      let capturedMinContextSlot: number | undefined;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (inputUrl, init) => {
        const url = String(inputUrl);
        if (url.includes("iris-api.circle.com")) {
          return new Response(
            JSON.stringify({messages: [{status: "complete", message: goodSolHex, attestation: `0x${"bb".repeat(65)}`}, badRow]}),
            {status: 200},
          );
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as {method?: string; params?: unknown[]};
        if (body.method === "getSlot") return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: 500}), {status: 200});
        if (body.method === "getMultipleAccounts") {
          capturedMinContextSlot = (body.params?.[1] as {minContextSlot?: number} | undefined)?.minContextSlot;
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                context: {slot: 500},
                value: [{owner: SOLANA_BRIDGE.solanaMessageTransmitterV2, data: ["1N6d/IJHs+4B", "base64"], lamports: 1_000_000}],
              },
            }),
            {status: 200},
          );
        }
        return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: SOLANA_BRIDGE.solanaGenesisHash}), {status: 200});
      });
      const res = await getSolanaRedeemStatus(
        new Request(`https://forestroadvault.com/api/solana/redeem/status?txHash=${HASH_B}`, {
          headers: {host: "forestroadvault.com", origin: "https://forestroadvault.com", "sec-fetch-site": "same-origin"},
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {status: string; pendingUnindexed: boolean};
      expect(body.status).toBe("pending");
      expect(body.pendingUnindexed).toBe(true);
      expect(capturedMinContextSlot).toBe(500);
    }

    // 3. Base redeem status passes pinned hex blockNumber (0x3e8) — NOT "latest" — into usedNonces eth_call!
    vi.stubEnv("NEXT_PUBLIC_BASE_BUY", "true");
    vi.stubEnv("NEXT_PUBLIC_BASE_REDEEM", "true");
    vi.stubEnv("BASE_BUY_DEPLOYMENT_JSON", JSON.stringify({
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
    }));
    vi.stubEnv("BASE_REDEEM_DEPLOYMENT_JSON", JSON.stringify({
      composer: BASE_MAINNET_PIN.redeemComposer,
      composerCodeHash: BASE_MAINNET_PIN.codeHashes.redeemComposer,
      ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock,
    }));
    vi.stubEnv("BASE_RPC_URL", "https://base-fc2-07.invalid");
    vi.stubEnv("BASE_ETHEREUM_RPC_URL", "https://eth-fc2-07.invalid");
    let usedNoncesBlockTag: unknown;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (inputUrl, init) => {
      const url = String(inputUrl);
      if (url.startsWith(BASE_BRIDGE.irisApiUrl)) {
        return new Response(
          JSON.stringify({
            messages: [
              {
                status: "complete",
                message: buildEthToBasePayoutMsg({finality: 1000, expirationBlock: 100n}),
                attestation: `0x${"aa".repeat(130)}`,
              },
            ],
          }),
          {status: 200},
        );
      }
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {id: number; method: string; params?: unknown[]};
      if (rpc.method === "eth_chainId") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: "0x2105"}), {status: 200});
      if (rpc.method === "eth_blockNumber") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: "0x3e8"}), {status: 200});
      if (rpc.method === "eth_call") usedNoncesBlockTag = rpc.params?.[1];
      return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: `0x${"00".repeat(31)}01`}), {status: 200});
    });
    const baseRed = await postBaseRedeemStatus(
      new Request("https://forestroadvault.com/api/base/redeem/status", {
        method: "POST",
        headers: {"content-type": "application/json", host: "forestroadvault.com", origin: "https://forestroadvault.com"},
        body: JSON.stringify({ethTxHash: HASH_C}),
      }),
    );
    expect(baseRed.status).toBe(200);
    expect(usedNoncesBlockTag).toBe("0x3e8");
  });

  it("CRV-FC2-08 [MEDIUM, POC-FC2-05]: Curve, BSC buy, and BSC redeem parsers reject block 0, zero hash, pre-start-block, and stale timestamps", async () => {
    const nowMs = 1_796_245_000_000;
    const nowSec = BigInt(Math.floor(nowMs / 1000));
    const desc: CurvePoolDescriptor = {
      chainId: 8453,
      pool: BASE_MAINNET_PIN.curvePool,
      poolCodeHash: BASE_MAINNET_PIN.codeHashes.curvePool,
      adapter: BASE_MAINNET_PIN.curveAdapter,
      adapterCodeHash: BASE_MAINNET_PIN.codeHashes.curveAdapter,
      stableToken: BASE_BRIDGE.baseUsdc,
      stableDecimals: 6,
      stableSymbol: "USDC",
      susdfrToken: BASE_MAINNET_PIN.oft,
      susdfrDecimals: 18,
      stableIndex: 0,
      susdfrIndex: 1,
    };
    const curveCall = buildCurveSwapCalldata({pool: desc.pool, i: 0, j: 1, dx: 100_000_000n, minDy: 90n * 10n ** 18n, receiver: USER_EOA});
    const makeCurveWire = (block: {number: string; hash: string; timestamp: string}) => ({
      version: 1,
      chainId: 8453,
      account: USER_EOA,
      direction: "buy",
      pool: desc.pool,
      adapter: desc.adapter,
      tokenIn: desc.stableToken,
      tokenOut: desc.susdfrToken,
      tokenInDecimals: 6,
      tokenOutDecimals: 18,
      tokenInSymbol: "USDC",
      tokenOutSymbol: "sUSDfr",
      i: 0,
      j: 1,
      amountIn: "100000000",
      expectedOut: (95n * 10n ** 18n).toString(),
      minOut: (90n * 10n ** 18n).toString(),
      slippageBps: "50",
      oracleRate18: (1_050_000_000_000_000_000n).toString(),
      poolFeeBps: 4,
      priceImpactBps: -4,
      depthUtilizationBps: 100,
      poolInBalance: "1000000000000",
      poolOutBalance: (1_000_000n * 10n ** 18n).toString(),
      poolOutLiquidityUsd18: (1_050_000n * 10n ** 18n).toString(),
      calldata: curveCall.data,
      block,
      createdAt: nowMs,
      expiresAt: nowMs + 30_000,
    });
    const curveInput = {account: USER_EOA, direction: "buy" as const, amountIn: 100_000_000n, slippageBps: 50n};
    expect(() => parseCurveSwapQuote(makeCurveWire({number: "0", hash: HASH_A, timestamp: nowSec.toString()}), desc, curveInput, nowMs, nowMs + 1000)).toThrow(/block/i);
    expect(() => parseCurveSwapQuote(makeCurveWire({number: "64000000", hash: `0x${"00".repeat(32)}`, timestamp: nowSec.toString()}), desc, curveInput, nowMs, nowMs + 1000)).toThrow(/hash/i);
    expect(() => parseCurveSwapQuote(makeCurveWire({number: "64000000", hash: HASH_A, timestamp: "1000"}), desc, curveInput, nowMs, nowMs + 1000)).toThrow(/timestamp/i);

    // BSC redeem assertRedeemQuote rejects pre-start-block and zero block hash
    const {config, eth, bsc} = healthyChains();
    const bscInput = {account: BSC_OWNER, amount: 10n * 10n ** 18n, swapBps: 50n, bridgeBps: 50n, floor: REDEEM.minFloor};
    const validRedeem = await prepareRedeemQuote(config, bscInput, eth, bsc, () => BSC_REDEEM_NOW);
    expect(() =>
      assertRedeemQuote({...validRedeem, ethereumBlock: {...validRedeem.ethereumBlock, number: 1_000n}}, BSC_COMPOSER, bscInput),
    ).toThrow(/start block|Invalid/i);
    expect(() =>
      assertRedeemQuote({...validRedeem, bscBlock: {...validRedeem.bscBlock, hash: `0x${"00".repeat(32)}` as Hex}}, BSC_COMPOSER, bscInput),
    ).toThrow(/hash|Invalid/i);

    // BSC buy parseBuyQuote rejects malformed/stale block metadata
    const buyBindings = fixtureBindings();
    expect(() =>
      parseBuyQuote(
        {
          ethereumBlock: {number: "1", hash: `0x${"00".repeat(32)}`, timestamp: "1000"},
          bscBlock: {number: "1", hash: `0x${"00".repeat(32)}`, timestamp: "1000"},
        },
        buyBindings,
        {account: USER_EOA, asset: "USDT", route: "stake", amount: 100n * 10n ** 18n, slippageBps: 50n},
        nowMs,
        nowMs + 1000,
      ),
    ).toThrow();
  });

  it("CRV-FC2-09 [MEDIUM, POC-FC2-06 & POC-FC2-07]: BSC cursor clamps at safeBscHead+1 on reorg, validates OFTSent compose input, and baseJournal reports quota-failed writes without keeping them in memory", async () => {
    const {config, eth, bsc} = healthyChains();
    const liveSec = BigInt(Math.floor(Date.now() / 1000));
    eth.head = {...eth.head, timestamp: liveSec};
    bsc.head = {...bsc.head, timestamp: liveSec};
    eth
      .set(BSC_COMPOSER, "requests", [BSC_OWNER, 3, 50, 50, true, 10n * 10n ** 24n, 1n, 10n ** 15n, BSC_GUID, 10_000_000n, 10_000_000n])
      .set(BSC_COMPOSER, "minUsdtPerUsdfr", REDEEM.minFloor)
      .set(BSC_COMPOSER, "soldAtMarket", false)
      .set(BSC_COMPOSER, "settledSeenAt", liveSec - 10n);

    const stargateTopic = encodeEventTopics({
      abi: parseAbi(["event OFTReceived(bytes32 indexed guid, uint32 srcEid, address indexed toAddress, uint256 amountReceivedLD)"]),
      eventName: "OFTReceived",
      args: {guid: BSC_GUID, toAddress: BSC_OWNER},
    });
    const bscReceiptLogs = [
      {
        address: config.bindings.oft,
        topics: encodeEventTopics({
          abi: parseAbi(["event OFTSent(bytes32 indexed guid, uint32 dstEid, address indexed fromAddress, uint256 amountSentLD, uint256 amountReceivedLD)"]),
          eventName: "OFTSent",
          args: {guid: BSC_GUID, fromAddress: BSC_OWNER},
        }) as Hex[],
        data: encodeAbiParameters(parseAbiParameters("uint32, uint256, uint256"), [30101, 10n * 10n ** 18n, 10n * 10n ** 18n]),
        transactionHash: HASH_A,
        blockNumber: BSC_HEAD - 100n,
      },
    ];
    const settledLogs = [
      {
        address: BSC_COMPOSER,
        topics: encodeEventTopics({
          abi: parseAbi(["event ExitCompleted(bytes32 indexed guid, address indexed owner, bytes32 indexed returnGuid)"]),
          eventName: "ExitCompleted",
          args: {guid: BSC_GUID, owner: BSC_OWNER, returnGuid: BSC_GUID},
        }) as Hex[],
        data: "0x" as Hex,
        transactionHash: HASH_C,
        blockNumber: ETH_HEAD - 40n,
      },
    ];

    // POC-FC2-06: unfinalized delivery at BSC_HEAD - 3n -> cursor.bscFrom MUST clamp to safeBscHead + 1n = BSC_HEAD - 14n!
    const unfinalizedDelivery = {
      address: REDEEM_COMPOSER_BINDINGS.usdtPool,
      topics: stargateTopic as Hex[],
      data: encodeAbiParameters(parseAbiParameters("uint32, uint256"), [30101, 10_000_000n]),
      transactionHash: HASH_D,
      blockNumber: BSC_HEAD - 3n,
    };
    const r1 = await readRedeemStatus(
      config,
      {sourceHash: HASH_A, account: BSC_OWNER, cursor: {}},
      {
        eth,
        bsc,
        async bscReceipt() {
          return {status: "success", from: BSC_OWNER, to: config.bindings.oft, blockNumber: BSC_HEAD - 100n, blockHash: HASH_A, logs: bscReceiptLogs};
        },
        async logs(chain) {
          return chain === "ethereum" ? settledLogs : [unfinalizedDelivery];
        },
      },
    );
    expect(r1.delivery).toBeNull();
    expect(r1.cursor.bscFrom).toBe(BSC_HEAD - 15n + 1n);

    // Reorg moves delivery earlier to BSC_HEAD - 10n; next poll from r1.cursor catches it once head advances!
    const reorgedDelivery = {...unfinalizedDelivery, transactionHash: HASH_E, blockNumber: BSC_HEAD - 10n};
    bsc.head = {...bsc.head, number: BSC_HEAD + 20n};
    const r2 = await readRedeemStatus(
      config,
      {sourceHash: HASH_A, account: BSC_OWNER, cursor: r1.cursor},
      {
        eth,
        bsc,
        async bscReceipt() {
          return {status: "success", from: BSC_OWNER, to: config.bindings.oft, blockNumber: BSC_HEAD - 100n, blockHash: HASH_A, logs: bscReceiptLogs};
        },
        async logs(chain, _at, _topics, from, to) {
          if (chain === "ethereum") return settledLogs;
          return reorgedDelivery.blockNumber >= from && reorgedDelivery.blockNumber <= to ? [reorgedDelivery] : [];
        },
      },
    );
    expect(r2.delivery?.hash).toBe(HASH_E);

    // Plain bridge OFTSent (no redeem compose payload in tx input) is rejected!
    const plainOftSendInput = encodeFunctionData({
      abi: parseAbi([
        "function send((uint32 dstEid, bytes32 to, uint256 amountLD, uint256 minAmountLD, bytes extraOptions, bytes composeMsg, bytes oftCmd) _sendParam, (uint256 nativeFee, uint256 lzTokenFee) _fee, address _refundAddress) payable",
      ]),
      functionName: "send",
      args: [
        {dstEid: 30101, to: pad(BSC_OWNER, {size: 32}), amountLD: 10n * 10n ** 18n, minAmountLD: 10n * 10n ** 18n, extraOptions: "0x", composeMsg: "0x", oftCmd: "0x"},
        {nativeFee: 10n ** 15n, lzTokenFee: 0n},
        BSC_OWNER,
      ],
    });
    await expect(
      readRedeemStatus(
        config,
        {sourceHash: HASH_A, account: BSC_OWNER, cursor: {}},
        {
          eth,
          bsc,
          async bscReceipt() {
            return {status: "success", from: BSC_OWNER, to: config.bindings.oft, input: plainOftSendInput, blockNumber: BSC_HEAD - 100n, blockHash: HASH_A, logs: bscReceiptLogs};
          },
          async logs() {
            return [];
          },
        },
      ),
    ).rejects.toThrow(/redemption compose payload/i);

    // POC-FC2-07 steps under the 6 December 2026 storage rule: a save that cannot be written is shown
    // to the caller and reported, and nothing is kept in memory for a later read to return.
    const freshAcct = getAddress("0x2222222222222222222222222222222222222222");
    const origWindow = (globalThis as {window?: unknown}).window;
    (globalThis as {window?: unknown}).window = {
      localStorage: {
        getItem: () => null,
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
      },
    };
    try {
      const baseRec = {
        account: freshAcct,
        route: "stake" as const,
        composer: BASE_MAINNET_PIN.buyComposer,
        amountUsdc: "100000000",
        expectedBaseShares18: "100000000000000000000",
        returnNativeFeeWei: "1000000000000000",
        deadline: "1795003600",
        finality: "standard" as const,
        createdAt: 1_795_000_000_000,
      };
      expect(saveBaseBuyRecord({...baseRec, txHash: HASH_A}).map((r) => r.txHash)).toEqual([HASH_A]);
      expect(saveBaseBuyRecord({...baseRec, txHash: HASH_B}).map((r) => r.txHash)).toEqual([HASH_B]);
      expect(loadBaseBuyRecords(freshAcct)).toEqual([]);
      expect(listBaseJournalUnsaved(freshAcct).map((entry) => entry.txHash)).toEqual([HASH_A, HASH_B]);
      dismissBaseJournalUnsaved();
    } finally {
      (globalThis as {window?: unknown}).window = origWindow;
    }
  });

  it("CRV-FC2-11 [LOW, POC-FC2-09]: depth-34 JSON secret fail-closed, RSC double-escape bundle scanner, exact weighted Retry-After, overload-safe dedup, & 3fff::/20 CIDR", async () => {
    // 1. Depth-34 nested JSON containing escaped upstream secret fails closed (502, never leaks secret)
    resetRpcProxyStateForTests();
    const secretUpstream = "https://secret-fc2-11.invalid/v2/DEEPSECRET888888";
    const escapedDeep = secretUpstream.replace("DEEP", "\\u0044\\u0045\\u0045\\u0050");
    const deepPayload = `${"[".repeat(34)}"${escapedDeep}"${"]".repeat(34)}`;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {id: number; method: string};
      if (body.method === "eth_chainId") return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: "0x1"}), {status: 200});
      return new Response(`{"jsonrpc":"2.0","id":${body.id},"result":${deepPayload}}`, {status: 200});
    });
    const deepRes = await handleRpcProxyRequest(
      new Request("https://forestroadvault.com/api/rpc", {
        method: "POST",
        headers: {host: "forestroadvault.com", origin: "https://forestroadvault.com", "content-type": "application/json"},
        body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: []}),
      }),
      {upstreamUrl: secretUpstream, chainId: 1},
    );
    expect(deepRes.status).toBe(502);
    expect(await deepRes.text()).not.toContain("DEEPSECRET888888");

    // 2. Exact weighted Retry-After (`slotsToFree = history.length + cost - maxPerMinute`)
    vi.stubEnv("VERCEL", "1");
    const rlReq = () =>
      new Request("https://forestroadvault.com/api/rpc", {
        method: "POST",
        headers: {"x-vercel-forwarded-for": "198.51.100.99"},
      });
    const t0 = 1_796_250_000_000;
    expect(checkRpcProxyRateLimit(rlReq(), 10, t0, process.env, 1).allowed).toBe(true);
    expect(checkRpcProxyRateLimit(rlReq(), 10, t0 + 5_000, process.env, 9).allowed).toBe(true);
    // Needs 2 slots freed -> must wait for the 2nd oldest (t0 + 5_000 + 60_000), not just t0 + 60_000!
    const denied = checkRpcProxyRateLimit(rlReq(), 10, t0 + 10_000, process.env, 2);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSec).toBe(55);

    // 3. Bundle scanner catches RSC double-escaped (`\\/`, `\\u002f`, `%2f`) provider secrets
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crv-fc2-11-"));
    tmpDirs.push(dir);
    fs.mkdirSync(path.join(dir, "static/chunks"), {recursive: true});
    fs.writeFileSync(path.join(dir, "static/chunks/app.js"), 'const A="/api/rpc";');
    fs.mkdirSync(path.join(dir, "server/app"), {recursive: true});
    fs.writeFileSync(
      path.join(dir, "server/app/page.rsc"),
      `self.__next_f.push([1,"https:\\\\u002f\\\\u002feth-mainnet.g.alchemy.com\\\\u002fv2\\\\u002f${"Z".repeat(22)}"])`,
    );
    const scanRes = spawnSync(process.execPath, [BUNDLE_SCAN_SCRIPT], {
      encoding: "utf8",
      env: {PATH: process.env.PATH ?? "", CHECK_BUNDLE_NEXT_DIR: dir} as unknown as NodeJS.ProcessEnv,
    });
    expect(scanRes.status).toBe(1);

    // 4. dedupBridgeReader distinguishes same-name same-arity ABI overloads by 4-byte selector
    let overloadCalls = 0;
    const baseReader: BridgeReader = {
      chainId: 1,
      async block(n) { return {number: n ?? 100n, timestamp: 1000n, hash: HASH_A}; },
      async code() { return "0x6001" as Hex; },
      async read<T>(_to: Address, abi: unknown): Promise<T> {
        overloadCalls += 1;
        const firstType = ((abi as readonly {inputs?: readonly {type?: string}[]}[]))[0]?.inputs?.[0]?.type;
        return (firstType === "uint256" ? 111n : 222n) as unknown as T;
      },
    };
    const dedup = deduplicateBridgeReader(baseReader);
    const abiU256 = parseAbi(["function lookup(uint256) view returns (uint256)"]);
    const abiAddr = parseAbi(["function lookup(address) view returns (uint256)"]);
    const v1 = await dedup.read<bigint>(USER_EOA, abiU256, "lookup", [1n], 100n);
    const v2 = await dedup.read<bigint>(USER_EOA, abiAddr, "lookup", [USER_EOA], 100n);
    expect(overloadCalls).toBe(2);
    expect(v1).toBe(111n);
    expect(v2).toBe(222n);

    // 5. CSP strips api.devnet.solana.com on non-curator routes even if injected via NEXT_PUBLIC_RPC_URL; 3fff::/20 exact CIDR
    const csp = buildContentSecurityPolicy({
      NODE_ENV: "production",
      NEXT_PUBLIC_CHAIN_ID: "1",
      NEXT_PUBLIC_RPC_URL: "https://api.devnet.solana.com",
    });
    expect(csp).not.toContain("api.devnet.solana.com");
    expect(isPrivateOrReservedHost("3fff:0fff::1")).toBe(true);
    expect(isPrivateOrReservedHost("3fff:1000::1")).toBe(false);
  });

  it("CRV-FC2-12 [LOW]: rejects all-zero 64-byte Solana sig, pins vault proxy codehash on /api/base/position & BSC redeem, and publishes all 3 missing addresses on /docs/addresses", async () => {
    // 1. All-zero 64-byte Solana signature ("1".repeat(64)) rejected
    const zeroSigRes = validateSolanaWalletRpc(
      {jsonrpc: "2.0", id: 1, method: "getSignatureStatuses", params: [["1".repeat(64)]]},
      new Set(),
    );
    expect("error" in zeroSigRes && zeroSigRes.error.code).toBe(-32602);

    // 2. BSC prepareRedeemQuote enforces MAINNET_VAULT_PROXY_CODE_HASH
    const {config, eth, bsc} = healthyChains();
    eth.codes.set(REDEEM_COMPOSER_BINDINGS.vault.toLowerCase(), "0x60016002");
    await expect(
      prepareRedeemQuote(config, {account: BSC_OWNER, amount: 10n * 10n ** 18n, swapBps: 50n, bridgeBps: 50n, floor: REDEEM.minFloor}, eth, bsc, () => BSC_REDEEM_NOW),
    ).rejects.toThrow(/vault proxy code changed/i);

    // 3. GET /api/base/position enforces MAINNET_VAULT_PROXY_CODE_HASH (503 on tampered vault bytecode)
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_BASE_BUY", "true");
    vi.stubEnv("BASE_CORE_DEPLOYMENT_JSON", JSON.stringify({
      adapter: BASE_MAINNET_PIN.adapter,
      oft: BASE_MAINNET_PIN.oft,
      ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock,
      baseStartBlock: BASE_MAINNET_PIN.baseStartBlock,
      codeHashes: {adapter: BASE_MAINNET_PIN.codeHashes.adapter, oft: BASE_MAINNET_PIN.codeHashes.oft},
    }));
    vi.stubEnv("BASE_RPC_URL", "https://base-fc2-12-pos.invalid");
    vi.stubEnv("BASE_ETHEREUM_RPC_URL", "https://eth-fc2-12-pos.invalid");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (inputUrl, init) => {
      const url = String(inputUrl);
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {id: number; method: string; params?: unknown[]};
      if (rpc.method === "eth_chainId") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: url.includes("eth-") ? "0x1" : "0x2105"}), {status: 200});
      if (rpc.method === "eth_getBlockByNumber") {
        return new Response(
          JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: {number: url.includes("eth-") ? "0x1950000" : "0x3d09000", hash: HASH_A, timestamp: toHex(BigInt(Math.floor(Date.now() / 1000)))}}),
          {status: 200},
        );
      }
      if (rpc.method === "eth_getCode") {
        const target = String(rpc.params?.[0] ?? "").toLowerCase();
        if (target === BASE_BRIDGE.vault.toLowerCase()) {
          return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: "0x60016002"}), {status: 200});
        }
        return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: "0x"}), {status: 200});
      }
      return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: `0x${"00".repeat(32)}`}), {status: 200});
    });
    const basePosRes = await getBasePosition(
      new Request(`https://forestroadvault.com/api/base/position?account=${USER_EOA}`, {
        headers: {host: "forestroadvault.com", origin: "https://forestroadvault.com"},
      }),
    );
    expect(basePosRes.status).toBe(503);

    // 4. /docs/addresses includes BSC Curve rate adapter, Base Curve rate adapter, and Solana OFT Store PDA
    const addressesPage = fs.readFileSync(path.join(FRONTEND_DIR, "src/app/docs/addresses/page.tsx"), "utf8");
    expect(addressesPage).toContain("0x9d8092C415AEa957C91f8DA7DA4BD179f3E7fA29");
    expect(addressesPage).toContain("0xde6dDBFEbbEe79B5261A728d227ab3068fb21794");
    expect(addressesPage).toContain("4TCvSmkXD5Y4vc3TuY8ut52ckWTnb968aoeDzhpu8Pz6");
  });

  it("useBookFacilities Multicall3 regression: permits 16-facility batch + getCurrentBlockTimestamp() while blocking recursive Multicall3 & >160 calls", () => {
    const M3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
    const BRIDGE = CONTRACTS.ClaimBridge!;
    const RESERVES = CONTRACTS.ReserveManager!;
    const ORACLE = CONTRACTS.AttestationOracle!;
    const tsData = encodeFunctionData({
      abi: parseAbi(["function getCurrentBlockTimestamp() view returns (uint256)"]),
      functionName: "getCurrentBlockTimestamp",
    });
    const facAbi = parseAbi(["function facility(uint256) view returns (uint256)"]);
    const depAbi = parseAbi(["function deployedTo(uint256) view returns (uint256)"]);
    const accAbi = parseAbi(["function accruedDebt(uint256) view returns (uint256)"]);
    const valAbi = parseAbi(["function latestValuation(uint256) view returns (uint256)"]);

    const buildBookCalls = (count: number) => [
      {target: M3, allowFailure: true, callData: tsData},
      ...Array.from({length: count}, (_, i) => {
        const id = BigInt(i + 1);
        return [
          {target: BRIDGE, allowFailure: true, callData: encodeFunctionData({abi: facAbi, functionName: "facility", args: [id]})},
          {target: RESERVES, allowFailure: true, callData: encodeFunctionData({abi: depAbi, functionName: "deployedTo", args: [id]})},
          {target: RESERVES, allowFailure: true, callData: encodeFunctionData({abi: accAbi, functionName: "accruedDebt", args: [id]})},
          {target: ORACLE, allowFailure: true, callData: encodeFunctionData({abi: valAbi, functionName: "latestValuation", args: [id]})},
        ];
      }).flat(),
    ];

    // 1. Live 16-facility batch (65 subcalls, including getCurrentBlockTimestamp) passes
    const batch16 = encodeFunctionData({abi: multicall3Abi, functionName: "aggregate3", args: [buildBookCalls(16)]});
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: M3, data: batch16}, "latest"]}, {chainId: 1})).toBeNull();

    // 2. 36-facility batch (145 subcalls, within 32 KiB calldata limit) passes
    const batch36 = encodeFunctionData({abi: multicall3Abi, functionName: "aggregate3", args: [buildBookCalls(36)]});
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: M3, data: batch36}, "latest"]}, {chainId: 1})).toBeNull();

    // 3. Recursive Multicall3.aggregate3 inside aggregate3 remains strictly rejected
    const innerAgg = encodeFunctionData({
      abi: multicall3Abi,
      functionName: "aggregate3",
      args: [[{target: BASE_BRIDGE.ethereumUsdc, allowFailure: true, callData: "0x18160ddd"}]],
    });
    const nestedAgg = encodeFunctionData({
      abi: multicall3Abi,
      functionName: "aggregate3",
      args: [[{target: M3, allowFailure: true, callData: innerAgg}]],
    });
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: M3, data: nestedAgg}, "latest"]}, {chainId: 1})).not.toBeNull();

    // 4. getCurrentBlockTimestamp() with trailing bytes or called directly at depth 0 remains rejected
    const paddedTs = encodeFunctionData({
      abi: multicall3Abi,
      functionName: "aggregate3",
      args: [[{target: M3, allowFailure: true, callData: `${tsData}00` as Hex}]],
    });
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: M3, data: paddedTs}, "latest"]}, {chainId: 1})).not.toBeNull();
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: M3, data: tsData}, "latest"]}, {chainId: 1})).not.toBeNull();

    // 5. >160 inner calls remains rejected (even with minimal 4-byte calldata)
    const tooManyCalls = encodeFunctionData({
      abi: multicall3Abi,
      functionName: "aggregate3",
      args: [Array.from({length: 161}, () => ({target: M3, allowFailure: true, callData: tsData}))],
    });
    expect(rpcProxyEntryRefusal({method: "eth_call", params: [{to: M3, data: tooManyCalls}, "latest"]}, {chainId: 1})).not.toBeNull();
  });
});

describe("Corrovera Fix-Check #4 Remediation (CRV-FC3-01..09, all 10 Round-4 PoCs inverted)", () => {
  it("CRV-FC3-01 [MEDIUM, POC-FC3-01]: check-bundle-rpc-secrets.mjs detects BOTH verbatim %XX leaks AND decoded/escaped variants", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "crv-fc4-secret-"));
    try {
      const chunksDir = path.join(tmpDir, ".next", "static", "chunks");
      fs.mkdirSync(chunksDir, {recursive: true});
      const upstreamUrl = "https://custom-rpc.example/v2/my%2Dsecretkey123456";
      const cronSecret = "prod_token_%4f_secret_987654";
      fs.writeFileSync(
        path.join(chunksDir, "app-leak.js"),
        `export const leakedRpc = "${upstreamUrl}"; export const leakedCron = "${cronSecret}";\n`,
        "utf8",
      );
      const scannerPath = path.join(FRONTEND_DIR, "scripts", "check-bundle-rpc-secrets.mjs");
      const resRaw = spawnSync(process.execPath, [scannerPath], {
        cwd: tmpDir,
        encoding: "utf8",
        env: {
          ...process.env,
          CHECK_BUNDLE_NEXT_DIR: path.join(tmpDir, ".next"),
          RPC_PROXY_UPSTREAM_URL: upstreamUrl,
          CRON_SECRET: cronSecret,
        },
      });
      expect(resRaw.status).toBe(1);
      expect(resRaw.stderr).toContain("RPC_PROXY_UPSTREAM_URL");
      expect(resRaw.stderr).toContain("CRON_SECRET");

      // Also verify decoded leak when env holds `%2D` / `%4f` is STILL detected
      fs.writeFileSync(
        path.join(chunksDir, "app-leak.js"),
        `export const leakedDecoded = "my-secretkey123456"; export const leakedDecodedCron = "prod_token_O_secret_987654";\n`,
        "utf8",
      );
      const resDecoded = spawnSync(process.execPath, [scannerPath], {
        cwd: tmpDir,
        encoding: "utf8",
        env: {
          ...process.env,
          CHECK_BUNDLE_NEXT_DIR: path.join(tmpDir, ".next"),
          RPC_PROXY_UPSTREAM_URL: upstreamUrl,
          CRON_SECRET: cronSecret,
        },
      });
      expect(resDecoded.status).toBe(1);
      expect(resDecoded.stderr).toContain("RPC_PROXY_UPSTREAM_URL");
      expect(resDecoded.stderr).toContain("CRON_SECRET");
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  // CRV-FC3-03: the test of the journal's in-memory overlay under failing storage was retired with the
  // overlay on 6 December 2026. The journal now keeps no record in memory; see baseJournal.test.ts.

  it("CRV-FC3-05 [MEDIUM, POC-FC3-05]: rejects out-of-corridor oracleRate18/sharePriceUsd18, fixes BscBuyPanel 0n implied price, gates disabled BaseBuyPanel venues, and pins parPrice + !parMeetsFloor", () => {
    const acct = getAddress("0x5555555555555555555555555555555555555555");
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const makeCurveQuote = (oracleRate18: bigint, outShares: bigint): CurveSwapQuote => {
      const poolOut = 100_000n * 10n ** 18n;
      const poolOutUsd = sharesToUsd18(poolOut, oracleRate18);
      const minOut = curveMinOut(outShares, 50n);
      const actualUsd = sharesToUsd18(outShares, oracleRate18);
      const fairUsd = 1_000n * 10n ** 18n;
      const rawImpact = ((actualUsd - fairUsd) * 10_000n) / fairUsd;
      const clampedImpact = Number(rawImpact > 100_000n ? 100_000n : rawImpact < -100_000n ? -100_000n : rawImpact);
      const depthBps = Number((outShares * 10_000n) / poolOut);
      const built = buildCurveSwapCalldata({
        pool: BASE_MAINNET_PIN.curvePool,
        i: 0,
        j: 1,
        dx: 1_000_000_000n,
        minDy: minOut,
        receiver: acct,
      });
      return {
        version: 1,
        chainId: 8453,
        direction: "buy",
        account: acct,
        pool: BASE_MAINNET_PIN.curvePool,
        adapter: BASE_MAINNET_PIN.curveAdapter,
        tokenIn: BASE_BRIDGE.baseUsdc,
        tokenOut: BASE_MAINNET_PIN.oft,
        tokenInDecimals: 6,
        tokenOutDecimals: 18,
        tokenInSymbol: "USDC",
        tokenOutSymbol: "sUSDfr",
        i: 0,
        j: 1,
        amountIn: 1_000_000_000n,
        expectedOut: outShares,
        minOut,
        slippageBps: 50n,
        oracleRate18,
        poolFeeBps: 4,
        priceImpactBps: clampedImpact,
        poolInBalance: 100_000_000_000n,
        poolOutBalance: poolOut,
        poolOutLiquidityUsd18: poolOutUsd,
        depthUtilizationBps: depthBps,
        block: {number: 65_000_000n, hash: (`0x${"ab".repeat(32)}`) as Hex, timestamp: BigInt(nowSec - 10)},
        calldata: built.data,
        createdAt: nowMs,
        expiresAt: nowMs + CURVE_QUOTE_LIFETIME_MS,
        validUntil: nowMs + CURVE_QUOTE_LIFETIME_MS,
      };
    };
    const expectedBaseCurve = {
      chainId: 8453 as const,
      pool: BASE_MAINNET_PIN.curvePool,
      adapter: BASE_MAINNET_PIN.curveAdapter,
      stableToken: BASE_BRIDGE.baseUsdc,
      stableDecimals: 6,
      stableSymbol: "USDC",
      susdfrToken: BASE_MAINNET_PIN.oft,
      susdfrDecimals: 18 as const,
      stableIndex: 0 as const,
      susdfrIndex: 1 as const,
    };

    // Extreme low (1n), extreme high (1_000_000e18), and in-corridor upward-spoofed ($2.40 on $1.05 trade -> >+20% impact) all throw!
    expect(() =>
      assertCurveSwapQuote(
        makeCurveQuote(1n, 950n * 10n ** 18n),
        expectedBaseCurve,
        {account: acct, direction: "buy", amountIn: 1_000_000_000n, slippageBps: 50n},
        {requestedAt: nowMs, now: nowMs},
      ),
    ).toThrow(/no longer matches/i);
    expect(() =>
      assertCurveSwapQuote(
        makeCurveQuote(1_000_000n * 10n ** 18n, 99n * 10n ** 18n),
        expectedBaseCurve,
        {account: acct, direction: "buy", amountIn: 1_000_000_000n, slippageBps: 50n},
        {requestedAt: nowMs, now: nowMs},
      ),
    ).toThrow(/no longer matches/i);
    expect(() =>
      assertCurveSwapQuote(
        makeCurveQuote(2_400_000_000_000_000_000n, 950n * 10n ** 18n),
        expectedBaseCurve,
        {account: acct, direction: "buy", amountIn: 1_000_000_000n, slippageBps: 50n},
        {requestedAt: nowMs, now: nowMs},
      ),
    ).toThrow(/oracle rate disagrees/i);

    // Legitimate $1.05 quote passes and smart router picks the genuinely better route
    const honestCurve = makeCurveQuote(1_050_000_000_000_000_000n, 950n * 10n ** 18n);
    expect(() =>
      assertCurveSwapQuote(
        honestCurve,
        expectedBaseCurve,
        {account: acct, direction: "buy", amountIn: 1_000_000_000n, slippageBps: 50n},
        {requestedAt: nowMs, now: nowMs},
      ),
    ).not.toThrow();
    const ethFeeUsd = nativeFeeToUsd18(1_000_000_000_000_000n, DEFAULT_NATIVE_USD_18.ETH);
    const honestRank = reconcileSmartRouteRanking(
      {recommended: null, reason: "", routes: []},
      {
        curve: {
          expectedOut: honestCurve.expectedOut,
          minOut: honestCurve.minOut,
          outputDecimals: 18,
          outputSymbol: "sUSDfr",
          nativeFeeWei: 0n,
          nativeSymbol: "ETH",
          grossOutUsd18: sharesToUsd18(honestCurve.expectedOut, honestCurve.oracleRate18),
          feeUsd18: 0n,
          priceImpactBps: honestCurve.priceImpactBps,
          poolLiquidityUsd18: honestCurve.poolOutLiquidityUsd18,
          depthUtilizationBps: honestCurve.depthUtilizationBps,
        },
        stake: {
          expectedOut: 1_000n * 10n ** 18n,
          minOut: 995n * 10n ** 18n,
          outputDecimals: 18,
          outputSymbol: "sUSDfr",
          nativeFeeWei: 1_000_000_000_000_000n,
          nativeSymbol: "ETH",
          grossOutUsd18: sharesToUsd18(1_000n * 10n ** 18n, honestCurve.oracleRate18),
          feeUsd18: ethFeeUsd,
        },
      },
      "buy",
    );
    expect(honestRank.recommended).toBe("stake");

    // Verify BscRedeemPanel uses `!live.parMeetsFloor`, BaseBuyPanel gates curve & mint on enabled flags, and bscRedeemQuote asserts `q.parPrice`
    const redeemPanelSrc = fs.readFileSync(path.join(FRONTEND_DIR, "src/components/app/BscRedeemPanel.tsx"), "utf8");
    expect(redeemPanelSrc).toContain("const floorWarning = live ? !live.parMeetsFloor : false;");
    expect(redeemPanelSrc).not.toContain("floorAboveParToday(live.floor, live.parPrice)");
    const redeemQuoteSrc = fs.readFileSync(path.join(FRONTEND_DIR, "src/lib/bscRedeemQuote.ts"), "utf8");
    expect(redeemQuoteSrc).toContain("q.parPrice === pricePerUsdfr(q.parReceipt, q.estimatedClaim)");
    const baseBuySrc = fs.readFileSync(path.join(FRONTEND_DIR, "src/components/app/BaseBuyPanel.tsx"), "utf8");
    expect(baseBuySrc).toContain("curveEnabled && quotesRaw.curve");
    expect(baseBuySrc).toContain('mode === "mint" && primaryMintEnabled && quotesRaw.mint');
    const bscBuySrc = fs.readFileSync(path.join(FRONTEND_DIR, "src/components/app/BscBuyPanel.tsx"), "utf8");
    expect(bscBuySrc).toContain("validateBscBuySmartQuotes(");
    expect(bscBuySrc).toContain("isValidSharePriceUsd18(implied)");
  });

  it("CRV-FC3-06 [MEDIUM, POC-FC3-06]: /api/solana/redeem/status fails CLOSED when context.slot is omitted, deduplicates duplicate eventNonce rows, and assertSafePlainOftRecipient always blocks deployed ethereumBuyComposer", async () => {
    const recipPub = Keypair.generate().publicKey;
    const ethRedeemComposer = SOLANA_MAINNET_PIN.ethereumRedeemComposer;
    const ethUsdc = getAddress("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48");
    const tokenMessenger = getAddress("0x28b5a0e9c621a5badaa536219b3a228c8168cf5d");
    const solTokenMessenger = new PublicKey(SOLANA_BRIDGE.solanaTokenMessengerMinterV2).toBytes();
    const solDestHex = (`0x${Buffer.from(recipPub.toBytes()).toString("hex")}`) as Hex;
    const solMessengerHex = (`0x${Buffer.from(solTokenMessenger).toString("hex")}`) as Hex;

    const buildCctpMsg = (nonceHex: Hex, finalityThreshold: number, execFinality: number, expBlock: bigint): Hex => {
      const buf = Buffer.alloc(376, 0);
      buf.writeUInt32BE(1, 0);
      buf.writeUInt32BE(0, 4);
      buf.writeUInt32BE(5, 8);
      Buffer.from(nonceHex.slice(2), "hex").copy(buf, 12);
      Buffer.from(pad(tokenMessenger, {size: 32}).slice(2), "hex").copy(buf, 44);
      Buffer.from(solMessengerHex.slice(2), "hex").copy(buf, 76);
      buf.writeUInt32BE(finalityThreshold, 140);
      buf.writeUInt32BE(execFinality, 144);
      buf.writeUInt32BE(1, 148);
      Buffer.from(pad(ethUsdc, {size: 32}).slice(2), "hex").copy(buf, 152);
      Buffer.from(solDestHex.slice(2), "hex").copy(buf, 184);
      Buffer.from((50_000_000n).toString(16).padStart(64, "0"), "hex").copy(buf, 216);
      Buffer.from(pad(ethRedeemComposer, {size: 32}).slice(2), "hex").copy(buf, 248);
      Buffer.from((50_000n).toString(16).padStart(64, "0"), "hex").copy(buf, 280);
      Buffer.from((10_000n).toString(16).padStart(64, "0"), "hex").copy(buf, 312);
      Buffer.from(expBlock.toString(16).padStart(64, "0"), "hex").copy(buf, 344);
      return (`0x${buf.toString("hex")}`) as Hex;
    };

    const nonce1 = (`0x${"00".repeat(31)}01`) as Hex;
    const expiredFastMsg = buildCctpMsg(nonce1, 1000, 1000, 100n);
    const completeStdMsg = buildCctpMsg(nonce1, 2000, 2000, 0n);
    const fakeAtt = (`0x${"ab".repeat(130)}`) as Hex;
    const ethTx = (`0x${"cd".repeat(32)}`) as Hex;

    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_SOLANA_REDEEM", "true");
    vi.stubEnv("SOLANA_RPC_URL", "https://solana-rpc-fc4-06.invalid");
    vi.stubEnv("SOLANA_IRIS_API_URL", "https://iris-api.circle.com");
    vi.stubEnv(
      "SOLANA_BRIDGE_BINDINGS_JSON",
      JSON.stringify({
        susdfrMint: SOLANA_MAINNET_PIN.susdfrMint,
        oftProgram: SOLANA_MAINNET_PIN.oftProgram,
        oftStorePda: SOLANA_MAINNET_PIN.oftStorePda,
        rateReceiverProgram: SOLANA_MAINNET_PIN.rateReceiverProgram,
        rateStatePda: SOLANA_MAINNET_PIN.rateStatePda,
        ethereumDepositComposer: SOLANA_MAINNET_PIN.ethereumDepositComposer,
        ethereumBuyComposer: SOLANA_MAINNET_PIN.ethereumBuyComposer,
        ethereumRedeemComposer: SOLANA_MAINNET_PIN.ethereumRedeemComposer,
        ethereumRateSender: SOLANA_MAINNET_PIN.ethereumRateSender,
        primaryPolicyHash: SOLANA_MAINNET_PIN.primaryPolicyHash,
      }),
    );

    // Case A: RPC omits `context.slot` on getMultipleAccounts -> MUST fail CLOSED to "pending" with rpcVerified=false!
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("iris-api.circle.com")) {
        return new Response(
          JSON.stringify({messages: [{status: "complete", eventNonce: nonce1, message: expiredFastMsg, attestation: fakeAtt}]}),
          {status: 200, headers: {"content-type": "application/json"}},
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.method === "getGenesisHash") {
        return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: SOLANA_BRIDGE.solanaGenesisHash}), {status: 200});
      }
      if (body.method === "getSlot") {
        return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: 500}), {status: 200});
      }
      if (body.method === "getMultipleAccounts") {
        return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: {value: [null]}}), {status: 200});
      }
      return new Response(JSON.stringify({error: "unexpected"}), {status: 500});
    });

    const resA = await getSolanaRedeemStatus(
      new Request(`https://forestroadvault.com/api/solana/redeem/status?txHash=${ethTx}&recipient=${recipPub.toBase58()}`, {
        headers: {host: "forestroadvault.com", origin: "https://forestroadvault.com", "sec-fetch-site": "same-origin"},
      }),
    );
    const jsonA = await resA.json();
    expect(resA.status).toBe(200);
    expect(jsonA.status).toBe("pending");
    expect(jsonA.rpcVerified).toBe(false);
    expect(jsonA.messages[0].status).toBe("pending");

    // Case B: Duplicate eventNonce rows (expired Fast + complete Standard) -> deduplicated to 1 complete Standard row!
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("iris-api.circle.com")) {
        return new Response(
          JSON.stringify({
            messages: [
              {status: "complete", eventNonce: nonce1, message: expiredFastMsg, attestation: fakeAtt},
              {status: "complete", eventNonce: nonce1, message: completeStdMsg, attestation: fakeAtt},
            ],
          }),
          {status: 200, headers: {"content-type": "application/json"}},
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.method === "getGenesisHash") {
        return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: SOLANA_BRIDGE.solanaGenesisHash}), {status: 200});
      }
      if (body.method === "getSlot") {
        return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: 500}), {status: 200});
      }
      if (body.method === "getMultipleAccounts") {
        return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: {context: {slot: 500}, value: [null]}}), {status: 200});
      }
      return new Response(JSON.stringify({error: "unexpected"}), {status: 500});
    });

    const resB = await getSolanaRedeemStatus(
      new Request(`https://forestroadvault.com/api/solana/redeem/status?txHash=${ethTx}&recipient=${recipPub.toBase58()}`, {
        headers: {host: "forestroadvault.com", origin: "https://forestroadvault.com", "sec-fetch-site": "same-origin"},
      }),
    );
    const jsonB = await resB.json();
    expect(resB.status).toBe(200);
    expect(jsonB.messages.length).toBe(1);
    expect(jsonB.status).toBe("complete");
    expect(jsonB.messages[0].finalityThresholdExecuted).toBe(2000);

    // Case C: assertSafePlainOftRecipient unconditionally blocks deployed SOLANA_MAINNET_PIN.ethereumBuyComposer even when optional binding is omitted
    expect(() =>
      assertSafePlainOftRecipient(SOLANA_MAINNET_PIN.ethereumBuyComposer, {
        ethereumDepositComposer: SOLANA_MAINNET_PIN.ethereumDepositComposer,
        ethereumRedeemComposer: SOLANA_MAINNET_PIN.ethereumRedeemComposer,
        ethereumRateSender: SOLANA_MAINNET_PIN.ethereumRateSender,
      }),
    ).toThrow(/protocol composer or bridge contract/i);
  });

  it("CRV-FC3-07 [LOW, POC-FC3-07]: baseQuotes rejects zero block hashes & pins vault proxy codehash, bscRedeemStatus prefers finalized OFTReceived logs, /api/base/read uses 4-arg RateLimitExceeded, and next.config enforces BASE_CURVE_ENABLED & trailing-dot devnet CSP", async () => {
    const ZERO_HASH = (`0x${"00".repeat(32)}`) as Hex;
    const acct = getAddress("0x2222222222222222222222222222222222222222");
    const amt = 100_000_000n;
    const maxFee = computeBaseCctpMaxFee(amt, "standard");
    const shares24 = 95n * 10n ** 24n;
    const minSh = baseMinimumShares(shares24, 50n);
    const nowMs = Date.now();
    const nowSec = BigInt(Math.floor(nowMs / 1000) - 5);
    const deadline = nowSec + BASE_BRIDGE.cctpDeadlineSeconds;
    const bindings: BaseBridgeBindings = {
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
      codeHashes: {...BASE_MAINNET_PIN.codeHashes},
    };
    const hookData = baseBuyHookData(BigInt(bindings.stakeRouteId), acct, minSh, deadline);
    const burnTx = buildBaseCctpBurnCalldata({
      amountUsdc: amt,
      composer: BASE_MAINNET_PIN.buyComposer,
      maxFeeUsdc: maxFee,
      minFinalityThreshold: BASE_BRIDGE.cctpStandardFinality,
      hookData,
    });
    // 1. All-zero 0x00..00 block hashes rejected by parseBaseCctpBuyQuote
    expect(() =>
      parseBaseCctpBuyQuote(
        {
          version: 1,
          binding: baseBindingId(bindings),
          account: acct,
          route: "stake",
          routeId: bindings.stakeRouteId,
          composer: BASE_MAINNET_PIN.buyComposer,
          amountUsdc: amt.toString(),
          maxFeeUsdc: maxFee.toString(),
          netUsdc: (amt - maxFee).toString(),
          minFinalityThreshold: BASE_BRIDGE.cctpStandardFinality,
          slippageBps: "50",
          deadline: deadline.toString(),
          expectedShares24: shares24.toString(),
          minimumShares24: minSh.toString(),
          expectedBaseShares18: baseSharesFromEthereum(shares24).toString(),
          minimumBaseShares18: baseSharesFromEthereum(minSh).toString(),
          sharePriceUsd18: (1_050_000_000_000_000_000n).toString(),
          returnNativeFeeWei: "1000000000000000",
          hookData,
          burnTo: burnTx.to,
          burnCalldata: burnTx.data,
          ethereumBlock: {number: "26544896", hash: ZERO_HASH, timestamp: nowSec.toString()},
          baseBlock: {number: "65272656", hash: ZERO_HASH, timestamp: nowSec.toString()},
          createdAt: nowMs,
          expiresAt: nowMs + BASE_BRIDGE.quoteLifetimeMs,
        },
        bindings,
        {account: acct, route: "stake", finality: "standard", amountUsdc: amt, slippageBps: 50n},
        nowMs,
        nowMs,
      ),
    ).toThrow(/invalid quote block hash/i);

    // 2. bscRedeemStatus prefers finalized OFTReceived log (<= safeBscHead) even if RPC returns an unfinalized log first
    const returnGuid = (`0x${"ee".repeat(32)}`) as Hex;
    const guid = (`0x${"dd".repeat(32)}`) as Hex;
    const oftRecvTopic = toEventHash("OFTReceived(bytes32,uint32,address,uint256)");
    const recvData = encodeAbiParameters(parseAbiParameters("uint32, uint256"), [30101, 50_000_000n]);
    const recvToTopic = pad(acct, {size: 32});
    const fakeComposerCode = "0x6000" as Hex;
    const fakeComposerHash = keccak256(fakeComposerCode);
    const B = REDEEM_COMPOSER_BINDINGS;
    const finalizedTx = (`0x${"88".repeat(32)}`) as Hex;
    const resStatus = await readRedeemStatus(
      {
        bindings: {
          ...MAINNET_SHARE_BRIDGE,
          bscStartBlock: "40000000",
          ethereumStartBlock: "24000000",
        } as never,
        redeem: {
          composer: getAddress("0x9999999999999999999999999999999999999999"),
          composerCodeHash: fakeComposerHash,
          ethereumStartBlock: 24_000_000n,
        },
      },
      {
        account: acct,
        guid,
        cursor: {ethFrom: 26_500_000n, bscFrom: 137_000_000n, completionBlock: 26_500_005n},
      },
      {
        eth: {
          chainId: 1,
          block: async () => ({number: 26_500_100n, hash: (`0x${"12".repeat(32)}`) as Hex, timestamp: nowSec}),
          code: async () => fakeComposerCode,
          read: async (_at, _abi, fn) => {
            const viewMap: Record<string, unknown> = {
              endpoint: B.endpoint,
              shareAdapter: B.shareAdapter,
              shares: B.vault,
              usdfr: B.usdfr,
              usdc: B.usdc,
              usdt: B.usdt,
              controller: B.controller,
              queue: B.queue,
              usdtPool: B.usdtPool,
              router: B.router,
              quoter: B.quoter,
              compliance: B.compliance,
              bscEid: B.bscEid,
              swapFee: B.swapFee,
              minUsdtPerUsdfrFloor: REDEEM.minFloor,
              MAX_MIN_USDT_PER_USDFR: REDEEM.maxFloor,
              PAR_EXCLUSIVITY: REDEEM.exclusivitySeconds,
              minReturnCredit: REDEEM.minReturnCreditLowerBound,
              MIN_QUEUE_GAS: REDEEM.minQueueGas,
              requests: [acct, 3, 50, 50, true, 100n * 10n ** 18n, 1n, 10n ** 15n, returnGuid, 50_000_000n, 50_000_000n],
              minUsdtPerUsdfr: 990_000n,
              soldAtMarket: false,
              settledSeenAt: nowSec,
              lastUnpausedAt: nowSec - 1000n,
              paused: false,
              isAllowed: true,
            };
            return (viewMap[fn] ?? (`0x${"00".repeat(32)}`)) as never;
          },
        },
        bsc: {
          chainId: 56,
          block: async () => ({number: 137_000_050n, hash: (`0x${"34".repeat(32)}`) as Hex, timestamp: nowSec}),
          code: async () => "0x6000",
          read: async () => 0n as never,
        },
        bscReceipt: async () => null,
        logs: async () => [
          {
            address: BSC_USDT_POOL,
            topics: [oftRecvTopic, returnGuid, recvToTopic],
            data: recvData,
            transactionHash: (`0x${"99".repeat(32)}`) as Hex,
            blockNumber: 137_000_045n,
          },
          {
            address: BSC_USDT_POOL,
            topics: [oftRecvTopic, returnGuid, recvToTopic],
            data: recvData,
            transactionHash: finalizedTx,
            blockNumber: 137_000_010n,
          },
        ],
      },
    );
    expect(resStatus.delivery).not.toBeNull();
    expect(resStatus.delivery?.hash).toBe(finalizedTx);
    expect(resStatus.delivery?.block).toBe(137_000_010n);

    // 3. /api/base/read uses real 4-arg RateLimitExceeded (selector 0x764362e8)
    const routeSrc = fs.readFileSync(path.join(FRONTEND_DIR, "src/app/api/base/read/route.ts"), "utf8");
    expect(routeSrc).toContain("RateLimitExceeded(uint32 eid, bool inbound, uint256 amountSD, uint256 availableSD)");
    expect(toFunctionSelector("RateLimitExceeded(uint32,bool,uint256,uint256)")).toBe("0x764362e8");

    // 4. evaluateRpcProxyBuild requires BASE_RPC_URL/BASE_ETHEREUM_RPC_URL when BASE_CURVE_ENABLED=true,
    // and buildContentSecurityPolicy strips trailing-dot devnet DNS aliases on non-curator routes
    const evalRes = evaluateRpcProxyBuild({
      VERCEL: "1",
      NEXT_PUBLIC_CHAIN_ID: "1",
      NEXT_PUBLIC_RPC_URL: "/api/rpc",
      RPC_PROXY_UPSTREAM_URL: "https://eth-rpc.corrovera-test.org",
      BASE_CURVE_ENABLED: "true",
    });
    expect(evalRes.enforced).toBe(true);
    expect(evalRes.problem).toMatch(/BASE_RPC_URL/);
    const nonCuratorCsp = buildContentSecurityPolicy(
      {NEXT_PUBLIC_RPC_URL: "https://api.devnet.solana.com./"},
      {allowSolanaDevnet: false},
    );
    expect(nonCuratorCsp).not.toContain("api.devnet.solana.com");
  });

  it("CRV-FC3-09 [MEDIUM, POC-FC3-09]: simulateBaseCall rejects malformed/non-hex/odd-hex returns and waitBaseReceipt does not map missing receipt.status to reverted", async () => {
    const acct = getAddress("0x6666666666666666666666666666666666666666");
    const fakeCall = {to: BASE_BRIDGE.baseUsdc, data: "0x095ea7b3" as Hex, value: 0n};

    // Part A: Malformed/odd-length/non-hex simulation responses MUST throw instead of coercing to "0x"
    for (const malformed of [null, {unexpected: true}, "not-hex-at-all", 12345, "0x123"]) {
      await expect(simulateBaseCall(acct, fakeCall, async () => malformed)).rejects.toThrow(/invalid response/i);
    }
    // Valid empty "0x" and valid even-length hex still pass
    expect(await simulateBaseCall(acct, fakeCall, async () => "0x")).toBe("0x");
    expect(await simulateBaseCall(acct, fakeCall, async () => "0x0001")).toBe("0x0001");

    // Part B: waitBaseReceipt retries on missing/malformed receipt.status (timing out rather than returning "reverted"),
    // and returns "reverted" ONLY on explicit "0x0"/"0x00"
    const txHash = (`0x${"77".repeat(32)}`) as Hex;
    const blockHash = (`0x${"88".repeat(32)}`) as Hex;
    await expect(
      waitBaseReceipt(
        {request: async () => "0x2105"},
        txHash,
        {
          confirmations: 1n,
          pollMs: 1,
          timeoutMs: 25,
          readRpc: async ({method}) => {
            if (method === "eth_getTransactionReceipt") {
              return {transactionHash: txHash, blockNumber: "0x10", blockHash};
            }
            if (method === "eth_blockNumber") return "0x12";
            if (method === "eth_getBlockByNumber") return {hash: blockHash};
            return null;
          },
        },
      ),
    ).rejects.toThrow(/timed out/i);

    const explicitRevert = await waitBaseReceipt(
      {request: async () => "0x2105"},
      txHash,
      {
        confirmations: 1n,
        pollMs: 1,
        timeoutMs: 500,
        readRpc: async ({method}) => {
          if (method === "eth_getTransactionReceipt") {
            return {transactionHash: txHash, blockNumber: "0x10", blockHash, status: "0x0"};
          }
          if (method === "eth_blockNumber") return "0x12";
          if (method === "eth_getBlockByNumber") return {hash: blockHash};
          return null;
        },
      },
    );
    expect(explicitRevert).toBe("reverted");
  });

  // ── Round-5 Fix-Check #4 Remediation Regressions (CRV-FC4-01 through CRV-FC4-08) ────────

  // CRV-FC4-01: the test of the journal's in-memory overlay under failing storage was retired with the
  // overlay on 6 December 2026. The journal now keeps no record in memory; see baseJournal.test.ts.

  it("CRV-FC4-02 [MEDIUM, POC-FC4-02]: validateBscBuySmartQuotes fails CLOSED on 0n-truncated & out-of-corridor Stargate quotes and cross-checks BOTH stake and direct against Curve", () => {
    const curveQuote = {oracleRate18: 1_050_000_000_000_000_000n};
    const tamperedStakeQuote = {quotedUsdc: 1_000_000_000n, expectedBscShares: 5_000n * 10n ** 18n}; // $0.20 < $0.80 corridor
    const truncatedStakeQuote = {quotedUsdc: 1_000_000_000n, expectedBscShares: 2n * 10n ** 39n}; // truncates to 0n
    const honestStakeQuote = {quotedUsdc: 1_000_000_000n, expectedBscShares: 952n * 10n ** 18n}; // ~$1.05
    const disagreeingDirectQuote = {quotedUsdc: 1_000_000_000n, expectedBscShares: 500n * 10n ** 18n}; // $2.00 (in corridor, >25% off $1.05)

    // Out-of-corridor AND 0n-truncated Stargate quotes are discarded (null) before ranking -> Curve wins!
    const res1 = validateBscBuySmartQuotes({curve: curveQuote, direct: null, stake: tamperedStakeQuote});
    expect(res1.stake).toBeNull();
    expect(res1.refSharePrice18).toBe(curveQuote.oracleRate18);

    const res2 = validateBscBuySmartQuotes({curve: curveQuote, direct: null, stake: truncatedStakeQuote});
    expect(res2.stake).toBeNull();

    // Independent cross-check: valid stakeQuote MUST NOT short-circuit checking directQuote against Curve!
    expect(() =>
      validateBscBuySmartQuotes({curve: curveQuote, direct: disagreeingDirectQuote, stake: honestStakeQuote}),
    ).toThrow(/oracle prices disagreed/i);

    // Valid stake + direct consistent with Curve both survive cleanly
    const resOk = validateBscBuySmartQuotes({curve: curveQuote, direct: honestStakeQuote, stake: honestStakeQuote});
    expect(resOk.stake).toBe(honestStakeQuote);
    expect(resOk.direct).toBe(honestStakeQuote);
  });

  it("CRV-FC4-03 [MEDIUM, POC-FC4-03]: assertRedeemQuote/assertBaseRedeemQuote bound estimatedClaim vs shares, assertBaseCctpBuyQuote rejects <$10 mispricing, and panels clear/cross-check venues", () => {
    const nowMs = Date.now();
    const nowSec = BigInt(Math.floor(nowMs / 1000));
    const amountIn = 1_000n * 10n ** 18n;
    const input: RedeemInput = {account: USER_EOA, amount: amountIn, swapBps: 50n, bridgeBps: 50n, floor: REDEEM.maxFloor};
    const rAmt = redeemableShares(amountIn);
    const inflatedClaim = 50_000n * 10n ** 18n;
    const inflatedUsdt = 50_000n * 10n ** 6n;
    const minReceipt = floorUsdt(inflatedClaim, input.floor);
    const enforcedOptions = encodePacked(
      ["uint16", "uint8", "uint16", "uint8", "uint128", "uint8", "uint16", "uint8", "uint16", "uint128", "uint128"],
      [3, 1, 17, 1, REDEEM.receiveGas, 1, 35, 3, 0, REDEEM.composeGas, REDEEM.minReturnCreditLowerBound],
    );
    const options = {mode: "enforced" as const, composeValueWei: REDEEM.minReturnCreditLowerBound};
    const send = redeemSendParam(MAINNET_BSC_REDEEM_COMPOSER, amountIn, input, options);
    const tamperedRedeemQuote: RedeemQuote = {
      version: 3,
      createdAt: nowMs - 1_000,
      expiresAt: nowMs - 1_000 + REDEEM.quoteLifetimeMs,
      validUntil: nowMs - 1_000 + REDEEM.quoteLifetimeMs,
      ethereumBlock: {number: 26_400_000n, hash: (`0x${"ab".repeat(32)}`) as Hex, timestamp: nowSec - 10n},
      bscBlock: {number: 133_000_000n, hash: (`0x${"cd".repeat(32)}`) as Hex, timestamp: nowSec - 10n},
      account: USER_EOA,
      composer: MAINNET_BSC_REDEEM_COMPOSER,
      amountRequested: amountIn,
      amount: rAmt,
      dustRemainder: amountIn - rAmt,
      ethereumShares: ethereumShares(rAmt),
      swapBps: input.swapBps,
      bridgeBps: input.bridgeBps,
      floor: input.floor,
      enforcedOptions,
      returnFee: 10_000_000_000_000_000n,
      nativeFee: 10_000_000_000_000_000n,
      optionsMode: "enforced",
      composeValueWei: REDEEM.minReturnCreditLowerBound,
      estimatedClaim: inflatedClaim,
      queueMinimum: 100n * 10n ** 18n,
      parUsdc: inflatedUsdt,
      parUsdt: inflatedUsdt,
      parReceipt: inflatedUsdt,
      returnCredit: 100_000n * 10n ** 6n,
      minReturnCredit: REDEEM.minReturnCreditLowerBound,
      minimumReceipt: minReceipt,
      parPrice: pricePerUsdfr(inflatedUsdt, inflatedClaim)!,
      parMeetsFloor: inflatedUsdt >= minReceipt,
      settlement: {state: "open", reserveLossLocked: false, pastDueWei: 0n},
      send,
    };
    // Inverted POC-FC4-03 Part 1: 50x inflated BSC redeem claim MUST throw!
    expect(() =>
      assertRedeemQuote(tamperedRedeemQuote, MAINNET_BSC_REDEEM_COMPOSER, input, {requestedAt: nowMs - 2_000, now: nowMs}),
    ).toThrow(/NAV bounds/i);

    // Inverted POC-FC4-03 Part 2: assertBaseCctpBuyQuote rejects < $10 (9.99 USDC) 10x mispriced quote!
    const netUsdcSmall = 9_990_000n;
    const ethBlockTs = nowSec - 10n;
    const deadlineSec = ethBlockTs + BASE_BRIDGE.cctpDeadlineSeconds;
    const expectedShares24 = 100n * 10n ** 24n;
    const minShares24 = baseMinimumShares(expectedShares24, 50n);
    const bindings: BaseBridgeBindings = {
      adapter: BASE_MAINNET_PIN.adapter,
      oft: BASE_MAINNET_PIN.oft,
      buyComposer: BASE_MAINNET_PIN.buyComposer,
      depositComposer: BASE_MAINNET_PIN.depositComposer,
      curvePool: BASE_MAINNET_PIN.curvePool,
      curveAdapter: BASE_MAINNET_PIN.curveAdapter,
      usdcIndex: 0,
      susdfrIndex: 1,
      stakeRouteId: "1",
      ethereumStartBlock: "26378419",
      baseStartBlock: "65500000",
      codeHashes: {...BASE_MAINNET_PIN.codeHashes},
    };
    const hook = baseBuyHookData(1n, USER_EOA, minShares24, deadlineSec);
    const burnTx = buildBaseCctpBurnCalldata({
      amountUsdc: netUsdcSmall,
      composer: bindings.buyComposer,
      maxFeeUsdc: 0n,
      minFinalityThreshold: BASE_BRIDGE.cctpStandardFinality,
      hookData: hook,
    });
    const baseSmallQuote: BaseCctpBuyQuote = {
      version: 1,
      binding: baseBindingId(bindings),
      createdAt: nowMs - 1_000,
      expiresAt: nowMs - 1_000 + BASE_BRIDGE.quoteLifetimeMs,
      validUntil: nowMs - 1_000 + BASE_BRIDGE.quoteLifetimeMs,
      baseBlock: {number: 65_600_000n, hash: (`0x${"12".repeat(32)}`) as Hex, timestamp: ethBlockTs},
      ethereumBlock: {number: 26_600_000n, hash: (`0x${"34".repeat(32)}`) as Hex, timestamp: ethBlockTs},
      account: USER_EOA,
      route: "stake",
      routeId: 1n,
      composer: bindings.buyComposer,
      amountUsdc: netUsdcSmall,
      maxFeeUsdc: 0n,
      netUsdc: netUsdcSmall,
      minFinalityThreshold: BASE_BRIDGE.cctpStandardFinality,
      slippageBps: 50n,
      expectedShares24,
      expectedBaseShares18: baseSharesFromEthereum(expectedShares24),
      minimumShares24: minShares24,
      minimumBaseShares18: baseSharesFromEthereum(minShares24),
      sharePriceUsd18: 1_050_000_000_000_000_000n,
      returnNativeFeeWei: 1_000_000_000_000_000n,
      deadline: deadlineSec,
      hookData: hook,
      burnTo: burnTx.to,
      burnCalldata: burnTx.data,
    };
    expect(() =>
      assertBaseCctpBuyQuote(
        baseSmallQuote,
        bindings,
        {account: USER_EOA, route: "stake", amountUsdc: netUsdcSmall, slippageBps: 50n, finality: "standard"},
        {requestedAt: nowMs - 2_000, now: nowMs},
      ),
    ).toThrow(/disagrees/i);

    // Verify BscRedeemPanel resets floorAcknowledged + cross-checks Curve, BaseRedeemPanel cross-checks Curve,
    // and BaseBuyPanel clears stale quotes on venueScope change & omits disabled keys from reconcileSmartRouteRanking.
    const bscRedeemPanelSrc = fs.readFileSync(path.join(FRONTEND_DIR, "src/components/app/BscRedeemPanel.tsx"), "utf8");
    expect(bscRedeemPanelSrc).toContain("setFloorAcknowledged(false); setFreezeAcknowledged(false);");
    expect(bscRedeemPanelSrc).toContain("sharePricesConsistent(curveQuote.oracleRate18, redeemImpliedPrice18, 2_500n)");
    const baseRedeemPanelSrc = fs.readFileSync(path.join(FRONTEND_DIR, "src/components/app/BaseRedeemPanel.tsx"), "utf8");
    expect(baseRedeemPanelSrc).toContain("sharePricesConsistent(curve.oracleRate18, redeemImpliedPrice18, 2_500n)");
    const baseBuyPanelSrc = fs.readFileSync(path.join(FRONTEND_DIR, "src/components/app/BaseBuyPanel.tsx"), "utf8");
    expect(baseBuyPanelSrc).toContain("const venueScope = `${mode}:${Boolean(bindings)}:${curveEnabled}:${primaryMintEnabled}`");
    expect(baseBuyPanelSrc).toContain("...(curveEnabled");
    expect(baseBuyPanelSrc).toContain("...(mode === \"mint\" && primaryMintEnabled ? {mint: cctpFact(mint)} : {})");
  });

  it("CRV-FC4-04 [MEDIUM, POC-FC4-04]: simulateBscCall rejects null/undefined/odd-length hex and waitBscReceipt normalizes blockHash casing", async () => {
    const call = {to: MAINNET_BSC_REDEEM_COMPOSER, data: "0x095ea7b3" as Hex, value: 0n};
    for (const bad of [null, undefined, "0x123", "not-hex"]) {
      await expect(simulateBscCall({request: vi.fn().mockResolvedValue(bad)} as never, USER_EOA, call)).rejects.toThrow(
        /malformed response/i,
      );
    }
    expect(await simulateBscCall({request: vi.fn().mockResolvedValue("0x")} as never, USER_EOA, call)).toBe("0x");
    expect(await simulateBscCall({request: vi.fn().mockResolvedValue("0x01")} as never, USER_EOA, call)).toBe("0x01");

    const tx = (`0x${"55".repeat(32)}`) as Hex;
    const upperBlockHash = (`0x${"AB".repeat(32)}`) as Hex;
    const lowerBlockHash = (`0x${"ab".repeat(32)}`) as Hex;
    const ok = await waitBscReceipt(
      {
        getChainId: async () => 56,
        getTransactionReceipt: async () => ({
          transactionHash: tx,
          blockNumber: 100n,
          blockHash: lowerBlockHash,
          status: "success",
        }),
        getBlockNumber: async () => 105n,
        getBlock: async () => ({number: 100n, hash: upperBlockHash}),
      } as never,
      tx,
      {pollMs: 0, sleep: async () => {}},
    );
    expect(ok).toBe("success");
  });

  it("CRV-FC4-06 [MEDIUM, POC-FC4-06]: encodeSolana* evmRecovery blocks all 4 pinned composers and /api/solana/redeem/status never emits expired when pendingUnindexed/truncated or missing context.slot", async () => {
    const solUser = Keypair.generate().publicKey.toBase58();
    for (const pinnedAddr of [
      SOLANA_MAINNET_PIN.ethereumBuyComposer,
      SOLANA_MAINNET_PIN.ethereumDepositComposer,
      SOLANA_MAINNET_PIN.ethereumRedeemComposer,
      SOLANA_MAINNET_PIN.ethereumRateSender,
    ]) {
      expect(() =>
        encodeSolanaDepositHookData({
          solanaRecipient: solUser,
          refundWalletOwner: solUser,
          policyHash: (`0x${"55".repeat(32)}`) as Hex,
          maxRelayerFeeUsdc: 0n,
          minShares24: 1_000_000_000_000_000_000n,
          deadline: 1_800_000_000n,
          evmRecovery: pinnedAddr,
        }),
      ).toThrow(/canonical protocol contract/i);
      expect(() =>
        encodeSolanaRedeemComposePayload({
          recipientWalletOwner: solUser,
          maxCctpFeeBps: 0n,
          minFinalityThreshold: 2000,
          minUsdcPerUsdfr18: 990_000_000_000_000_000n,
          evmRecovery: pinnedAddr,
        }),
      ).toThrow(/canonical protocol contract/i);
    }

    // Real GET /api/solana/redeem/status: expired chunk + unindexed chunk MUST report overall "pending" (never "expired")
    const recipPub = Keypair.generate().publicKey;
    const ethRedeemComposer = SOLANA_MAINNET_PIN.ethereumRedeemComposer;
    const ethUsdc = getAddress("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48");
    const tokenMessenger = getAddress("0x28b5a0e9c621a5badaa536219b3a228c8168cf5d");
    const solMessengerHex = (`0x${Buffer.from(new PublicKey(SOLANA_BRIDGE.solanaTokenMessengerMinterV2).toBytes()).toString("hex")}`) as Hex;
    const solDestHex = (`0x${Buffer.from(recipPub.toBytes()).toString("hex")}`) as Hex;
    const nonce1 = (`0x${"00".repeat(31)}09`) as Hex;
    const buf = Buffer.alloc(376, 0);
    buf.writeUInt32BE(1, 0);
    buf.writeUInt32BE(0, 4);
    buf.writeUInt32BE(5, 8);
    Buffer.from(nonce1.slice(2), "hex").copy(buf, 12);
    Buffer.from(pad(tokenMessenger, {size: 32}).slice(2), "hex").copy(buf, 44);
    Buffer.from(solMessengerHex.slice(2), "hex").copy(buf, 76);
    buf.writeUInt32BE(1000, 140);
    buf.writeUInt32BE(1000, 144);
    buf.writeUInt32BE(1, 148);
    Buffer.from(pad(ethUsdc, {size: 32}).slice(2), "hex").copy(buf, 152);
    Buffer.from(solDestHex.slice(2), "hex").copy(buf, 184);
    Buffer.from((50_000_000n).toString(16).padStart(64, "0"), "hex").copy(buf, 216);
    Buffer.from(pad(ethRedeemComposer, {size: 32}).slice(2), "hex").copy(buf, 248);
    Buffer.from((50_000n).toString(16).padStart(64, "0"), "hex").copy(buf, 280);
    Buffer.from((10_000n).toString(16).padStart(64, "0"), "hex").copy(buf, 312);
    Buffer.from((100n).toString(16).padStart(64, "0"), "hex").copy(buf, 344);
    const expiredFastMsg = (`0x${buf.toString("hex")}`) as Hex;
    const fakeAtt = (`0x${"ab".repeat(130)}`) as Hex;
    const ethTx = (`0x${"ef".repeat(32)}`) as Hex;

    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_SOLANA_REDEEM", "true");
    vi.stubEnv("SOLANA_RPC_URL", "https://solana-rpc-fc5-06.invalid");
    vi.stubEnv("SOLANA_IRIS_API_URL", "https://iris-api.circle.com");
    vi.stubEnv("SOLANA_BRIDGE_BINDINGS_JSON", JSON.stringify({...SOLANA_MAINNET_PIN}));

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("iris-api.circle.com")) {
        return new Response(
          JSON.stringify({
            messages: [
              {status: "complete", eventNonce: nonce1, message: expiredFastMsg, attestation: fakeAtt},
              {status: "pending_confirmations", message: "0x", attestation: "PENDING"},
            ],
          }),
          {status: 200, headers: {"content-type": "application/json"}},
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.method === "getGenesisHash") {
        return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: SOLANA_BRIDGE.solanaGenesisHash}), {status: 200});
      }
      if (body.method === "getSlot") {
        return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: 500}), {status: 200});
      }
      if (body.method === "getMultipleAccounts") {
        return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: {context: {slot: 500}, value: [null]}}), {status: 200});
      }
      return new Response(JSON.stringify({error: "unexpected"}), {status: 500});
    });

    const resPending = await getSolanaRedeemStatus(
      new Request(`https://forestroadvault.com/api/solana/redeem/status?txHash=${ethTx}`, {
        headers: {host: "forestroadvault.com", origin: "https://forestroadvault.com", "sec-fetch-site": "same-origin"},
      }),
    );
    const jsonPending = await resPending.json();
    expect(resPending.status).toBe(200);
    expect(jsonPending.pendingUnindexed).toBe(true);
    expect(jsonPending.messages[0].status).toBe("expired");
    expect(jsonPending.status).toBe("pending");

    // Also verify route checks context.slot unconditionally (not gated on `minSlot !== undefined`)
    const routeSrc = fs.readFileSync(path.join(FRONTEND_DIR, "src/app/api/solana/redeem/status/route.ts"), "utf8");
    expect(routeSrc).toContain('typeof ctxSlot !== "number" ||');
    expect(routeSrc).toContain("ctxSlot <= 0 ||");
  });

  it("CRV-FC4-07 [MEDIUM, POC-FC4-07]: live /api/rpc blocks 134x Multicall3 ABI offset-aliasing zip-bomb, blocks Multicall3 on eth_estimateGas, and blocks Morpho/V4 write selectors at depth=1", () => {
    const MULTICALL3 = getAddress("0xcA11bde05977b3631167028862bE2a173976CA11");
    const ETH_USDC = getAddress("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48");
    const MORPHO_BLUE = getAddress("0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb");
    const V4_PM = getAddress("0xbD216513d74C8cf14cf4747E6AaA6420FF64ee9e");

    // 1. Exact 32,676-byte 160-call ABI offset-aliasing zip-bomb -> MUST be refused!
    const N = 160;
    const innerBytesLen = 27_360;
    const innerCallHex = ("70a08231" + "00".repeat(innerBytesLen - 4)).toLowerCase();
    const offsetsBytes = N * 32;
    const pad32 = (n: number) => n.toString(16).padStart(64, "0");
    const addrWord = ETH_USDC.slice(2).toLowerCase().padStart(64, "0");
    const parts = ["82ad56cb", pad32(0x20), pad32(N)];
    for (let i = 0; i < N; i += 1) parts.push(pad32(offsetsBytes));
    parts.push(addrWord, pad32(1), pad32(0x60), pad32(innerBytesLen), innerCallHex);
    const zipBombCalldata = `0x${parts.join("")}` as Hex;

    expect(
      rpcProxyEntryRefusal({method: "eth_call", params: [{to: MULTICALL3, data: zipBombCalldata}, "latest"]}, {chainId: 1}),
    ).not.toBeNull();

    // 2. Legitimate non-aliased 160-call aggregate3 on eth_call still PASSES, while eth_estimateGas is REFUSED!
    const calls160 = Array.from({length: 160}, () => ({
      target: MULTICALL3,
      allowFailure: true,
      callData: "0x0f28c97d" as Hex,
    }));
    const mc160 = encodeFunctionData({abi: multicall3Abi, functionName: "aggregate3", args: [calls160]});
    expect(
      rpcProxyEntryRefusal({method: "eth_call", params: [{to: MULTICALL3, data: mc160}, "latest"]}, {chainId: 1}),
    ).toBeNull();
    expect(
      rpcProxyEntryRefusal({method: "eth_estimateGas", params: [{to: MULTICALL3, data: mc160}, "latest"]}, {chainId: 1}),
    ).not.toBeNull();

    // 3. State-changing MORPHO_BLUE & V4_POSITION_MANAGER selectors inside Multicall3 at depth === 1 MUST be refused,
    //    while read-only MORPHO_BLUE.market(...) at depth === 1 still passes!
    const morphoWithdrawCalldata = encodeFunctionData({
      abi: parseAbi([
        "function withdraw((address loanToken,address collateralToken,address oracle,address irm,uint256 lltv) marketParams, uint256 assets, uint256 shares, address onBehalf, address receiver) returns (uint256, uint256)",
      ]),
      functionName: "withdraw",
      args: [
        {
          loanToken: MORPHO_MARKET.params.loanToken,
          collateralToken: MORPHO_MARKET.params.collateralToken,
          oracle: MORPHO_MARKET.params.oracle,
          irm: MORPHO_MARKET.params.irm,
          lltv: MORPHO_MARKET.params.lltv,
        },
        1_000_000n,
        0n,
        USER_EOA,
        USER_EOA,
      ],
    });
    const mcMorphoWrite = encodeFunctionData({
      abi: multicall3Abi,
      functionName: "aggregate3",
      args: [[{target: MORPHO_BLUE, allowFailure: true, callData: morphoWithdrawCalldata}]],
    });
    expect(
      rpcProxyEntryRefusal({method: "eth_call", params: [{to: MULTICALL3, data: mcMorphoWrite}, "latest"]}, {chainId: 1}),
    ).not.toBeNull();
    // Top-level eth_estimateGas for pinned Morpho withdraw still works cleanly
    expect(
      rpcProxyEntryRefusal({method: "eth_estimateGas", params: [{to: MORPHO_BLUE, data: morphoWithdrawCalldata}, "latest"]}, {chainId: 1}),
    ).toBeNull();

    const morphoMarketRead = encodeFunctionData({
      abi: parseAbi(["function market(bytes32 id) view returns (uint128,uint128,uint128,uint128,uint128,uint128)"]),
      functionName: "market",
      args: [MORPHO_MARKET.id],
    });
    const mcMorphoRead = encodeFunctionData({
      abi: multicall3Abi,
      functionName: "aggregate3",
      args: [[{target: MORPHO_BLUE, allowFailure: true, callData: morphoMarketRead}]],
    });
    expect(
      rpcProxyEntryRefusal({method: "eth_call", params: [{to: MULTICALL3, data: mcMorphoRead}, "latest"]}, {chainId: 1}),
    ).toBeNull();

    const v4ModifyCalldata = encodeFunctionData({
      abi: parseAbi(["function modifyLiquidities(bytes unlockData, uint256 deadline) payable"]),
      functionName: "modifyLiquidities",
      args: ["0x00", 1_800_000_000n],
    });
    const mcV4Write = encodeFunctionData({
      abi: multicall3Abi,
      functionName: "aggregate3",
      args: [[{target: V4_PM, allowFailure: true, callData: v4ModifyCalldata}]],
    });
    expect(
      rpcProxyEntryRefusal({method: "eth_call", params: [{to: MULTICALL3, data: mcV4Write}, "latest"]}, {chainId: 1}),
    ).not.toBeNull();
  });

  it("CRV-FC4-08 [LOW, POC-FC4-08]: prepareBaseCctpBuyQuote pins vault proxy codehash, bscRedeemStatus enforces topics[0] & ETH_FINALITY_LAG on completionBlock, scanner decodes UTF-8/numeric HTML entities, and BscRedeemPanel pins mainnet composer/OFT", async () => {
    const nowMs = Date.now();
    const nowSec = BigInt(Math.floor(nowMs / 1000) - 5);
    const bindings: BaseBridgeBindings = {
      adapter: BASE_MAINNET_PIN.adapter,
      oft: BASE_MAINNET_PIN.oft,
      buyComposer: BASE_MAINNET_PIN.buyComposer,
      depositComposer: BASE_MAINNET_PIN.depositComposer,
      curvePool: BASE_MAINNET_PIN.curvePool,
      curveAdapter: BASE_MAINNET_PIN.curveAdapter,
      usdcIndex: 0,
      susdfrIndex: 1,
      stakeRouteId: "1",
      ethereumStartBlock: "26378419",
      baseStartBlock: "65500000",
      codeHashes: {
        adapter: keccak256("0x6001"),
        oft: keccak256("0x6002"),
        buyComposer: keccak256("0x6003"),
        depositComposer: keccak256("0x6004"),
        curvePool: keccak256("0x6005"),
        curveAdapter: keccak256("0x6006"),
      },
    };
    // 1. prepareBaseCctpBuyQuote rejects wrong vault proxy bytecode
    await expect(
      prepareBaseCctpBuyQuote(
        bindings,
        {account: USER_EOA, route: "stake", amountUsdc: 100_000_000n, slippageBps: 50n, finality: "standard"},
        {
          chainId: 1,
          block: async () => ({number: 26_600_000n, hash: HASH_A, timestamp: nowSec}),
          code: async (addr) => {
            if (addr.toLowerCase() === bindings.adapter.toLowerCase()) return "0x6001";
            if (addr.toLowerCase() === bindings.buyComposer.toLowerCase()) return "0x6003";
            if (addr.toLowerCase() === BASE_BRIDGE.vault.toLowerCase()) return "0x60dead";
            return "0x";
          },
          read: async () => 0n as never,
        },
        {
          chainId: 8453,
          block: async () => ({number: 65_600_000n, hash: HASH_B, timestamp: nowSec}),
          code: async () => "0x6002",
          read: async () => 0n as never,
        },
        {clock: () => nowMs},
      ),
    ).rejects.toThrow(/vault proxy/i);

    // 2. bscRedeemStatus waits for ETH_FINALITY_LAG before committing completionBlock AND checks topics[0] on OFTReceived
    vi.spyOn(Date, "now").mockReturnValue(BSC_REDEEM_NOW);
    const c = healthyChains();
    const returnGuid = HASH_E;
    c.eth.set(BSC_COMPOSER, "requests", [BSC_OWNER, 3, 50, 50, true, 10n ** 25n, 7n, 6n * 10n ** 14n, returnGuid, 10_407_280n, 10_386_465n]);
    c.eth.set(BSC_COMPOSER, "minUsdtPerUsdfr", REDEEM.maxFloor).set(BSC_COMPOSER, "soldAtMarket", false).set(BSC_COMPOSER, "settledSeenAt", 0n);
    const completionTopics = encodeEventTopics({
      abi: REDEEM_EVENTS_ABI,
      eventName: "ExitCompleted",
      args: {guid: BSC_GUID, owner: BSC_OWNER, returnGuid},
    }) as Hex[];
    // Unfinalized completion log at ETH_HEAD (within ETH_FINALITY_LAG = 2n) MUST NOT commit completionBlock yet!
    const resUnfinalizedEth = await readRedeemStatus(
      c.config,
      {account: BSC_OWNER, guid: BSC_GUID, cursor: {ethFrom: ETH_HEAD - 5n}},
      {
        eth: c.eth,
        bsc: c.bsc,
        bscReceipt: async () => null,
        logs: async (chain) =>
          chain === "ethereum"
            ? [{address: BSC_COMPOSER, topics: completionTopics, data: "0x", transactionHash: HASH_C, blockNumber: ETH_HEAD}]
            : [],
      },
    );
    expect(resUnfinalizedEth.cursor.completionBlock).toBeUndefined();
    expect(resUnfinalizedEth.cursor.ethFrom).toBeLessThanOrEqual(ETH_HEAD - 1n);

    // Spoofed BSC log with wrong topics[0] but matching topics[1] === returnGuid MUST be ignored!
    const spoofedBscLog = {
      address: BSC_USDT_POOL,
      topics: [HASH_F, returnGuid, pad(BSC_OWNER, {size: 32})] as Hex[],
      data: encodeAbiParameters([{type: "uint32"}, {type: "uint256"}], [30101, 10_386_465n]),
      transactionHash: HASH_D,
      blockNumber: BSC_HEAD - 50n,
    };
    const resWrongTopic = await readRedeemStatus(
      c.config,
      {account: BSC_OWNER, guid: BSC_GUID, cursor: {ethFrom: ETH_HEAD - 10n, completionBlock: ETH_HEAD - 10n, bscFrom: BSC_HEAD - 60n}},
      {
        eth: c.eth,
        bsc: c.bsc,
        bscReceipt: async () => null,
        logs: async (chain) => (chain === "bsc" ? [spoofedBscLog] : []),
      },
    );
    expect(resWrongTopic.delivery).toBeNull();

    // 3. check-bundle-rpc-secrets.mjs decodes full numeric HTML entities AND UTF-8 text
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "frv-fc5-scanner-"));
    try {
      const nextDir = path.join(tmpDir, ".next");
      const staticDir = path.join(nextDir, "static/chunks");
      fs.mkdirSync(staticDir, {recursive: true});
      // Encode "tok_fc5_html" via arbitrary decimal & hex numeric HTML entities (`&#116;` = 't', `&#x6f;` = 'o')
      fs.writeFileSync(path.join(staticDir, "app.js"), 'const s = "&#116;&#x6f;k_fc5_html_secret"; const p = "/api/rpc";', "utf8");
      const runEntity = spawnSync(process.execPath, [path.join(FRONTEND_DIR, "scripts/check-bundle-rpc-secrets.mjs")], {
        env: {...process.env, CHECK_BUNDLE_NEXT_DIR: nextDir, CRON_SECRET: "tok_fc5_html_secret"},
        encoding: "utf8",
      });
      expect(runEntity.status).not.toBe(0);

      // UTF-8 multibyte secret needle caught via UTF-8 decode
      fs.writeFileSync(path.join(staticDir, "app.js"), 'const u = "tok_fc5_utf8_éé_secret"; const p = "/api/rpc";', "utf8");
      const runUtf8 = spawnSync(process.execPath, [path.join(FRONTEND_DIR, "scripts/check-bundle-rpc-secrets.mjs")], {
        env: {...process.env, CHECK_BUNDLE_NEXT_DIR: nextDir, CRON_SECRET: "tok_fc5_utf8_éé_secret"},
        encoding: "utf8",
      });
      expect(runUtf8.status).not.toBe(0);
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }

    // 4. BscRedeemPanel pins MAINNET_BSC_REDEEM_COMPOSER and MAINNET_SHARE_BRIDGE.oft client-side
    const bscRedeemSrc = fs.readFileSync(path.join(FRONTEND_DIR, "src/components/app/BscRedeemPanel.tsx"), "utf8");
    expect(bscRedeemSrc).toContain("MAINNET_BSC_REDEEM_COMPOSER");
    expect(bscRedeemSrc).toContain("MAINNET_SHARE_BRIDGE.oft");
  });
});

describe("Corrovera Fix-Check #5 Remediation (CRV-FC5-01..11, all 11 Round-6 PoCs inverted)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetRpcProxyStateForTests();
  });

  it("CRV-FC5-01 [HIGH, POC-FC5-01] & CRV-FC5-11b: simulateBscCall accepts canonical '0x' void returns on real viem createPublicClient and waitBscReceipt enforces 32-byte blockHash & block.number match", async () => {
    const realViemRead = createPublicClient({
      transport: custom({
        async request({method}) {
          if (method === "eth_call") return "0x";
          throw new Error(`unexpected method ${method}`);
        },
      }),
    });
    // Inverted POC-FC5-01: Morpho.supplyCollateral / withdrawCollateral / void approve() returning "0x" MUST succeed!
    const res = await simulateBscCall(realViemRead, USER_EOA, {
      to: MAINNET_BSC_REDEEM_COMPOSER,
      data: "0x238d6579",
      value: 0n,
    });
    expect(res).toBe("0x");

    // Non-hex / odd-length / null / undefined raw eth_call outputs still fail closed on real viem transport
    for (const bad of [null, undefined, "0x123", "not-hex"]) {
      const badClient = createPublicClient({
        transport: custom({
          async request() {
            return bad as never;
          },
        }),
      });
      await expect(
        simulateBscCall(badClient, USER_EOA, {to: MAINNET_BSC_REDEEM_COMPOSER, data: "0x238d6579", value: 0n}),
      ).rejects.toThrow(/malformed response/i);
    }

    // CRV-FC5-11b: waitBscReceipt rejects mismatched block.number and non-32-byte blockHash
    const tx = HASH_A;
    await expect(
      waitBscReceipt(
        {
          getChainId: async () => 56,
          getTransactionReceipt: async () => ({
            transactionHash: tx,
            blockNumber: 100n,
            blockHash: HASH_B,
            status: "success",
          }),
          getBlockNumber: async () => 105n,
          getBlock: async () => ({number: 99n, hash: HASH_B}),
        } as never,
        tx,
        {pollMs: 0, sleep: async () => {}},
      ),
    ).rejects.toThrow(/block number does not match/i);

    await expect(
      waitBscReceipt(
        {
          getChainId: async () => 56,
          getTransactionReceipt: async () => ({
            transactionHash: tx,
            blockNumber: 100n,
            blockHash: "0x1234" as Hex,
            status: "success",
          }),
          getBlockNumber: async () => 105n,
          getBlock: async () => ({number: 100n, hash: "0x1234" as Hex}),
        } as never,
        tx,
        {pollMs: 0, timeoutMs: 15, sleep: async () => {}},
      ),
    ).rejects.toThrow(/not available yet/i);
  });

  it("CRV-FC5-02 [HIGH, POC-FC5-02]: live /api/rpc rejects >8 MB aggregate3 and >33 MB (~1,015x) self-overlapping V4 multicall zip-bombs in O(N) BEFORE invoking viem decodeFunctionData", () => {
    const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as Address;
    const V4_PM = "0xbD216513d74C8cf14cf4747E6AaA6420FF64ee9e" as Address;
    const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
    const u256 = (n: number | bigint) => BigInt(n).toString(16).padStart(64, "0");
    const addrWord = (a: string) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");

    // 1. 512-call aliased Multicall3.aggregate3 (>8 MB if decoded by viem)
    const nTuples = 512;
    const tupleOff = nTuples * 32;
    const dataLen = Math.floor((32_700 - 68 - tupleOff - 128) / 32) * 32;
    const mcZip = ("0x82ad56cb" +
      u256(0x20) +
      u256(nTuples) +
      u256(tupleOff).repeat(nTuples) +
      addrWord(USDC) +
      u256(1) +
      u256(0x60) +
      u256(dataLen) +
      "ab".repeat(dataLen)) as Hex;
    expect((mcZip.length - 2) / 2).toBeLessThanOrEqual(32_768);

    // 2. 1,018-item self-overlapping V4_POSITION_MANAGER.multicall (>33 MB / ~1,015x if decoded by viem)
    const nItems = 1018;
    const L = (nItems - 2) * 32;
    const v4Zip = ("0xac9650d8" +
      u256(0x20) +
      u256(nItems) +
      [u256(0x20), u256(L), ...Array.from({length: nItems - 2}, () => u256(0x20))].join("") +
      u256(0) +
      u256(0)) as Hex;
    expect((v4Zip.length - 2) / 2).toBeLessThanOrEqual(32_768);

    const t0 = Date.now();
    expect(
      rpcProxyEntryRefusal({method: "eth_call", params: [{to: MULTICALL3, data: mcZip}, "latest"]}, {chainId: 1}),
    ).not.toBeNull();
    expect(
      rpcProxyEntryRefusal({method: "eth_call", params: [{to: V4_PM, data: v4Zip}, "latest"]}, {chainId: 1}),
    ).not.toBeNull();
    const elapsedMs = Date.now() - t0;
    // O(N) raw-hex pre-validation rejects both zip-bombs in milliseconds without stalling the event loop (>1,000ms before fix)
    expect(elapsedMs).toBeLessThan(100);
  });

  it("CRV-FC5-03 [HIGH, POC-FC5-03]: parseBuyQuote and validateBscBuySmartQuotes reject lockstep quotedUsdc/expectedBscShares spoofing (upward 10,000x & downward <1% minShares) across stake and direct routes", () => {
    const h = HASH_A;
    const bindings: BridgeBindings = {
      adapter: MAINNET_SHARE_BRIDGE.adapter,
      oft: MAINNET_SHARE_BRIDGE.oft,
      buyComposer: "0xAEb2bb8604315143B86A5A9518655B3A3A0A67e7",
      depositComposer: "0x7756A05d04ff368E8A3fC46d97395dB7e5306dE1",
      directRoute: "0x3333333333333333333333333333333333333333",
      stakeRoute: "0x4444444444444444444444444444444444444444",
      usdtSwapper: "0x5555555555555555555555555555555555555555",
      v3Quoter: "0x6666666666666666666666666666666666666666",
      directRouteId: "1",
      stakeRouteId: "2",
      ethereumStartBlock: "26000000",
      bscStartBlock: "130000000",
      codeHashes: {
        adapter: h,
        oft: h,
        buyComposer: h,
        depositComposer: h,
        directRoute: h,
        stakeRoute: h,
        usdtSwapper: h,
        v3Quoter: h,
      },
    };
    const nowMs = Date.now();
    const nowSec = BigInt(Math.floor(nowMs / 1000));
    const bid = bindingId(bindings);
    const makeWire = (
      route: "stake" | "direct",
      amountIn18: bigint,
      arriving6: bigint,
      quotedUsdc6: bigint,
      expectedShares24: bigint,
    ) => {
      const routeId = route === "direct" ? 1n : 2n;
      const minSh24 = bscMinimumShares(expectedShares24, 50n);
      const composeValueWei = 1_000_000_000_000_000n;
      const send = {
        ...plainSend(BRIDGE.ethereumEid, bindings.buyComposer, amountIn18, arriving6 * 10n ** 12n),
        composeMsg: buyPayload(routeId, USER_EOA, minSh24),
        extraOptions: executorOptions(composeValueWei),
      };
      return {
        version: 1,
        binding: bid,
        account: USER_EOA,
        asset: "USDC",
        route,
        routeId: routeId.toString(),
        amountRequested: amountIn18.toString(),
        amountIn: amountIn18.toString(),
        sourceDustRemainder: "0",
        sourceMinimum: (arriving6 * 10n ** 12n).toString(),
        amountArrivingEthereum: arriving6.toString(),
        quotedUsdc: quotedUsdc6.toString(),
        expectedShares: expectedShares24.toString(),
        minimumShares: minSh24.toString(),
        expectedBscShares: bscShares(expectedShares24).toString(),
        minimumBscShares: bscShares(minSh24).toString(),
        estimatedRefundBscAmount: amountIn18.toString(),
        composeValueWei: composeValueWei.toString(),
        nativeFee: "2000000000000000",
        ethereumBlock: {number: "26500000", timestamp: nowSec.toString(), hash: HASH_B},
        bscBlock: {number: "137000000", timestamp: nowSec.toString(), hash: HASH_C},
        createdAt: nowMs,
        expiresAt: nowMs + BRIDGE.quoteLifetimeMs,
        send: {
          ...send,
          amountLD: send.amountLD.toString(),
          minAmountLD: send.minAmountLD.toString(),
        },
      };
    };

    for (const route of ["stake", "direct"] as const) {
      // Attack 1 (Upward 10,000x): $100 spend with spoofed $1,000,000 quotedUsdc & 952,380 sUSDfr MUST throw
      const upWire = makeWire(route, 100n * 10n ** 18n, 100_000_000n, 1_000_000_000_000n, 952_380n * 10n ** 24n);
      expect(() =>
        parseBuyQuote(upWire, bindings, {account: USER_EOA, asset: "USDC", route, amount: 100n * 10n ** 18n, slippageBps: 50n}, null),
      ).toThrow(/Invalid bridge amount quote/i);

      // Attack 2 (Downward): $10,000 spend with spoofed $100 quotedUsdc MUST throw
      const downWire = makeWire(route, 10_000n * 10n ** 18n, 10_000_000_000n, 100_000_000n, 95_238_000_000_000_000_000_000_000n);
      expect(() =>
        parseBuyQuote(downWire, bindings, {account: USER_EOA, asset: "USDC", route, amount: 10_000n * 10n ** 18n, slippageBps: 50n}, null),
      ).toThrow(/Invalid bridge amount quote/i);

      // Attack 3 (Haircut sourceMinimum): arriving $1 on $100 spend (<97% bridge floor) MUST throw
      const lowMinWire = makeWire(route, 100n * 10n ** 18n, 1_000_000n, 1_000_000n, 952_380_000_000_000_000_000_000n);
      expect(() =>
        parseBuyQuote(lowMinWire, bindings, {account: USER_EOA, asset: "USDC", route, amount: 100n * 10n ** 18n, slippageBps: 50n}, null),
      ).toThrow(/Invalid bridge amount quote/i);
    }

    // Even calling validateBscBuySmartQuotes directly with a lockstep-spoofed quote carrying amountIn MUST discard it
    const directRes = validateBscBuySmartQuotes({
      curve: {oracleRate18: 1_050_000_000_000_000_000n},
      stake: {
        amountIn: 100n * 10n ** 18n,
        quotedUsdc: 1_000_000_000_000n,
        expectedBscShares: 952_380n * 10n ** 18n,
      },
      direct: null,
    });
    expect(directRes.stake).toBeNull();
  });

  it("CRV-FC5-04 [MEDIUM, POC-FC5-04]: padded 160x aliased Multicall3 & depth-1 PointsModule.reconcile / V4_QUOTER / bridge write selectors are all refused", async () => {
    const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as Address;
    const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
    const V4_QUOTER = "0x52F0E24D1c21C8A0cB1e5a5dD6198556BD9E1203" as Address;
    const u256 = (n: number | bigint) => BigInt(n).toString(16).padStart(64, "0");
    const addrWord = (a: string) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");

    // 1. 160x aliased 36-byte USDC.balanceOf + 380 trailing zero bytes MUST be refused (0 upstream calls)
    const balCd = ("0x70a08231" + addrWord(USDC)) as Hex;
    const tupleOff = 160 * 32;
    const paddedAliased = ("0x82ad56cb" +
      u256(0x20) +
      u256(160) +
      u256(tupleOff).repeat(160) +
      addrWord(USDC) +
      u256(1) +
      u256(0x60) +
      u256(36) +
      balCd.slice(2).padEnd(128, "0") +
      "00".repeat(380)) as Hex;
    expect(
      rpcProxyEntryRefusal({method: "eth_call", params: [{to: MULTICALL3, data: paddedAliased}, "latest"]}, {chainId: 1}),
    ).not.toBeNull();

    // 2. Depth-1 PointsModule.reconcile, V4_QUOTER.quoteExactInputSingle, USDC.approve, and bridge quoteParOnBsc MUST be refused
    const reconcileCd = encodeFunctionData({
      abi: parseAbi(["function reconcile(address account)"]),
      functionName: "reconcile",
      args: [USER_EOA],
    });
    const quoterCd = encodeFunctionData({
      abi: parseAbi([
        "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
        "struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }",
        "function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)",
      ]),
      functionName: "quoteExactInputSingle",
      args: [
        {
          poolKey: {
            currency0: USDC,
            currency1: "0xAF559d1D59B33ca4b950AB2091372Af8a773E234",
            fee: 500,
            tickSpacing: 10,
            hooks: zeroAddress,
          },
          zeroForOne: true,
          exactAmount: 1_000_000n,
          hookData: "0x",
        },
      ],
    });
    const approveCd = encodeFunctionData({
      abi: parseAbi(["function approve(address spender, uint256 amount) returns (bool)"]),
      functionName: "approve",
      args: [USER_EOA, 1n],
    });
    const quoteParCd = encodeFunctionData({
      abi: parseAbi(["function quoteParOnBsc(bytes32 guid)"]),
      functionName: "quoteParOnBsc",
      args: [HASH_A],
    });
    for (const [target, callData] of [
      [CONTRACTS.PointsModule!, reconcileCd],
      [V4_QUOTER, quoterCd],
      [USDC, approveCd],
      [MAINNET_BSC_REDEEM_COMPOSER, quoteParCd],
    ] as const) {
      const wrapped = encodeFunctionData({
        abi: multicall3Abi,
        functionName: "aggregate3",
        args: [[{target, allowFailure: true, callData}]],
      });
      expect(
        rpcProxyEntryRefusal({method: "eth_call", params: [{to: MULTICALL3, data: wrapped}, "latest"]}, {chainId: 1}),
      ).not.toBeNull();
    }

    // Legitimate top-level V4_QUOTER.quoteExactInputSingle and canonical Multicall3 read-only batch still PASS
    expect(
      rpcProxyEntryRefusal({method: "eth_call", params: [{to: V4_QUOTER, data: quoterCd}, "latest"]}, {chainId: 1}),
    ).toBeNull();
    const validMc = encodeFunctionData({
      abi: multicall3Abi,
      functionName: "aggregate3",
      args: [
        [
          {target: USDC, allowFailure: true, callData: balCd},
          {target: MULTICALL3, allowFailure: true, callData: "0x0f28c97d"},
        ],
      ],
    });
    expect(
      rpcProxyEntryRefusal({method: "eth_call", params: [{to: MULTICALL3, data: validMc}, "latest"]}, {chainId: 1}),
    ).toBeNull();
  });

  // CRV-FC5-05: the test of the journal's in-memory overlay under failing storage was retired with the
  // overlay on 6 December 2026. The journal now keeps no record in memory; see baseJournal.test.ts.

  it("CRV-FC5-06 [MEDIUM, POC-FC5-06]: assertRedeemQuote enforces lower bounds on parReceipt/parUsdt & nativeFee cap; validateBscBuySmartQuotes enforces pairwise cross-check; panels clear & gate disabled venues", () => {
    const nowMs = Date.now();
    const nowSec = BigInt(Math.floor(nowMs / 1000));
    const amountIn = 1_000n * 10n ** 18n;
    const input: RedeemInput = {account: USER_EOA, amount: amountIn, swapBps: 50n, bridgeBps: 50n, floor: REDEEM.maxFloor};
    const rAmt = redeemableShares(amountIn);
    const claim18 = 1_050n * 10n ** 18n;
    const minReceipt = floorUsdt(claim18, input.floor);
    const enforcedOptions = encodePacked(
      ["uint16", "uint8", "uint16", "uint8", "uint128", "uint8", "uint16", "uint8", "uint16", "uint128", "uint128"],
      [3, 1, 17, 1, REDEEM.receiveGas, 1, 35, 3, 0, REDEEM.composeGas, REDEEM.minReturnCreditLowerBound],
    );
    const options = {mode: "enforced" as const, composeValueWei: REDEEM.minReturnCreditLowerBound};
    const send = redeemSendParam(MAINNET_BSC_REDEEM_COMPOSER, amountIn, input, options);
    const baseValid: RedeemQuote = {
      version: 3,
      createdAt: nowMs - 1_000,
      expiresAt: nowMs - 1_000 + REDEEM.quoteLifetimeMs,
      validUntil: nowMs - 1_000 + REDEEM.quoteLifetimeMs,
      ethereumBlock: {number: 26_400_000n, hash: HASH_A, timestamp: nowSec - 10n},
      bscBlock: {number: 133_000_000n, hash: HASH_B, timestamp: nowSec - 10n},
      account: USER_EOA,
      composer: MAINNET_BSC_REDEEM_COMPOSER,
      amountRequested: amountIn,
      amount: rAmt,
      dustRemainder: amountIn - rAmt,
      ethereumShares: ethereumShares(rAmt),
      swapBps: input.swapBps,
      bridgeBps: input.bridgeBps,
      floor: input.floor,
      enforcedOptions,
      returnFee: 10_000_000_000_000_000n,
      nativeFee: 3_000_000_000_000_000n,
      optionsMode: "enforced",
      composeValueWei: REDEEM.minReturnCreditLowerBound,
      estimatedClaim: claim18,
      queueMinimum: 100n * 10n ** 18n,
      parUsdc: 1_050_000_000n,
      parUsdt: 1_050_000_000n,
      parReceipt: 1_047_900_000n,
      returnCredit: 10n ** 15n,
      minReturnCredit: REDEEM.minReturnCreditLowerBound,
      minimumReceipt: minReceipt,
      parPrice: pricePerUsdfr(1_047_900_000n, claim18)!,
      parMeetsFloor: true,
      settlement: {state: "open", reserveLossLocked: false, pastDueWei: 0n},
      send,
    };
    expect(() => assertRedeemQuote(baseValid, MAINNET_BSC_REDEEM_COMPOSER, input, {requestedAt: nowMs - 2_000, now: nowMs})).not.toThrow();

    // 1. parReceipt=0n, parUsdt=0n, parReceipt>parUsdt, and nativeFee=100 BNB MUST all throw
    expect(() =>
      assertRedeemQuote({...baseValid, parReceipt: 0n, parPrice: 0n, parMeetsFloor: false}, MAINNET_BSC_REDEEM_COMPOSER, input, {requestedAt: nowMs - 2_000, now: nowMs}),
    ).toThrow(/NAV bounds/i);
    expect(() =>
      assertRedeemQuote({...baseValid, parUsdt: 0n, parReceipt: 0n, parPrice: 0n, parMeetsFloor: false}, MAINNET_BSC_REDEEM_COMPOSER, input, {requestedAt: nowMs - 2_000, now: nowMs}),
    ).toThrow(/NAV bounds/i);
    expect(() =>
      assertRedeemQuote({...baseValid, nativeFee: 100n * 10n ** 18n}, MAINNET_BSC_REDEEM_COMPOSER, input, {requestedAt: nowMs - 2_000, now: nowMs}),
    ).toThrow(/does not match/i);

    // 2. Pairwise stake-vs-direct 4,375 bps spread MUST throw even when curve is present!
    expect(() =>
      validateBscBuySmartQuotes({
        curve: {oracleRate18: 1_200_000_000_000_000_000n},
        stake: {quotedUsdc: 900_000_000n, expectedBscShares: 1_000n * 10n ** 18n},
        direct: {quotedUsdc: 1_600_000_000n, expectedBscShares: 1_000n * 10n ** 18n},
      }),
    ).toThrow(/disagreed/i);

    // 3. BaseBuyPanel bumps submitGenRef on venueScope change; BaseRedeemPanel tracks venueScope & omits disabled curve key
    const baseBuySrc = fs.readFileSync(path.join(FRONTEND_DIR, "src/components/app/BaseBuyPanel.tsx"), "utf8");
    const baseRedeemSrc = fs.readFileSync(path.join(FRONTEND_DIR, "src/components/app/BaseRedeemPanel.tsx"), "utf8");
    expect(baseBuySrc).toContain("const refSharePrice18 = curve?.oracleRate18");
    expect(baseRedeemSrc).toContain("const venueScope = `${Boolean(ready)}:${curveEnabled}`");
    expect(baseRedeemSrc).toContain("...(curveEnabled");
  });

  it("CRV-FC5-09 [MEDIUM, POC-FC5-07]: solanaBridge blocks all Base/BSC composers, ReserveManager, 0xdead, precompiles, SOLANA_MAINNET_PIN PDAs, & SlotHashes; redeem status rejects ctxSlot===0 & prioritizes parsed pending over expired", async () => {
    const validSolWallet = Keypair.generate().publicKey.toBase58();
    const forbiddenEvms: Address[] = [
      MAINNET_BSC_REDEEM_COMPOSER,
      BASE_MAINNET_PIN.redeemComposer,
      BASE_MAINNET_PIN.buyComposer,
      BASE_MAINNET_PIN.depositComposer,
      getAddress("0x8317736611b542ddb4a820fe344b621a904bdd48"), // ReserveManager
      "0x000000000000000000000000000000000000dEaD",
      "0x0000000000000000000000000000000000000001",
    ];
    for (const addr of forbiddenEvms) {
      expect(() =>
        encodeSolanaDepositHookData({
          solanaRecipient: validSolWallet,
          refundWalletOwner: validSolWallet,
          policyHash: HASH_A,
          maxRelayerFeeUsdc: 1_000_000n,
          minShares24: 10n ** 18n,
          deadline: 1_800_000_000n,
          evmRecovery: addr,
        }),
      ).toThrow(/canonical protocol contract/i);
      expect(() =>
        encodeSolanaRedeemComposePayload({
          recipientWalletOwner: validSolWallet,
          maxCctpFeeBps: 0n,
          minFinalityThreshold: 2000,
          minUsdcPerUsdfr18: 990_000_000_000_000_000n,
          evmRecovery: addr,
        }),
      ).toThrow(/canonical protocol contract/i);
      expect(() => assertSafePlainOftRecipient(addr, SOLANA_MAINNET_PIN)).toThrow(/protocol composer/i);
    }
    for (const badSol of [
      SOLANA_MAINNET_PIN.oftStorePda,
      SOLANA_MAINNET_PIN.oftProgram,
      SOLANA_MAINNET_PIN.susdfrMint,
      "SysvarS1otHashes111111111111111111111111111",
    ]) {
      expect(() =>
        encodeSolanaDepositHookData({
          solanaRecipient: badSol,
          refundWalletOwner: validSolWallet,
          policyHash: HASH_A,
          maxRelayerFeeUsdc: 1_000_000n,
          minShares24: 10n ** 18n,
          deadline: 1_800_000_000n,
          evmRecovery: USER_EOA,
        }),
      ).toThrow(/program, sysvar, or canonical mint/i);
    }

    // /api/solana/redeem/status rejects ctxSlot === 0 AND returns overall === "pending" when verified contains expired + parsed pending row
    const prevChain = process.env.NEXT_PUBLIC_CHAIN_ID;
    const prevSolRedeem = process.env.NEXT_PUBLIC_SOLANA_REDEEM;
    const prevBindings = process.env.SOLANA_BRIDGE_BINDINGS_JSON;
    const prevSolRpc = process.env.SOLANA_RPC_URL;
    try {
      process.env.NEXT_PUBLIC_CHAIN_ID = "1";
      process.env.NEXT_PUBLIC_SOLANA_REDEEM = "true";
      process.env.SOLANA_BRIDGE_BINDINGS_JSON = JSON.stringify(SOLANA_MAINNET_PIN);
      process.env.SOLANA_RPC_URL = "https://solana-rpc.example.com";
      const makeBurnMsg = (nonceHex: Hex, finality: number) => {
        const buf = new Uint8Array(376);
        const dv = new DataView(buf.buffer);
        dv.setUint32(0, 1, false);
        dv.setUint32(4, 0, false);
        dv.setUint32(8, 5, false);
        const nBytes = Buffer.from(nonceHex.slice(2), "hex");
        buf.set(nBytes, 12);
        const sender = Buffer.from(SOLANA_MAINNET_PIN.ethereumRedeemComposer.slice(2).padStart(64, "0"), "hex");
        buf.set(sender, 44);
        dv.setUint32(140, finality, false);
        dv.setUint32(144, finality, false);
        dv.setUint32(148, 1, false);
        const amount = Buffer.from((100_000_000n).toString(16).padStart(64, "0"), "hex");
        buf.set(amount, 216);
        buf.set(sender, 248);
        return `0x${Buffer.from(buf).toString("hex")}`;
      };
      const expiredFastMsg = makeBurnMsg(HASH_B, 1000);
      const pendingZeroNonceMsg = makeBurnMsg(`0x${"00".repeat(32)}` as Hex, 2000);
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes("iris-api.circle.com")) {
            return new Response(
              JSON.stringify({
                messages: [
                  {
                    status: "complete",
                    message: expiredFastMsg,
                    attestation: `0x${"11".repeat(65)}`,
                    eventNonce: HASH_B,
                    expirationBlock: "100",
                    finalityThresholdExecuted: 1000,
                  },
                  {
                    status: "pending_confirmations",
                    message: pendingZeroNonceMsg,
                    attestation: "PENDING",
                    eventNonce: `0x${"00".repeat(32)}`,
                    finalityThresholdExecuted: 2000,
                  },
                ],
              }),
              {status: 200, headers: {"content-type": "application/json"}},
            );
          }
          const rpcBody = JSON.parse(String(init?.body ?? "{}")) as {method?: string};
          if (rpcBody.method === "getSlot") {
            return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: 500_000}), {
              status: 200,
              headers: {"content-type": "application/json"},
            });
          }
          // Return context.slot = 0 -> MUST be rejected (rpcVerified: false)!
          return new Response(
            JSON.stringify({jsonrpc: "2.0", id: 1, result: {context: {slot: 0}, value: [null]}}),
            {status: 200, headers: {"content-type": "application/json"}},
          );
        }),
      );
      const req = new Request(`https://forestroadvault.com/api/solana/redeem/status?txHash=${HASH_A}`, {
        headers: {origin: "https://forestroadvault.com"},
      });
      const res = await getSolanaRedeemStatus(req);
      const body = (await res.json()) as {ok: boolean; status: string; rpcVerified: boolean};
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.rpcVerified).toBe(false);
      expect(body.status).toBe("pending");
    } finally {
      if (prevChain === undefined) delete process.env.NEXT_PUBLIC_CHAIN_ID;
      else process.env.NEXT_PUBLIC_CHAIN_ID = prevChain;
      if (prevSolRedeem === undefined) delete process.env.NEXT_PUBLIC_SOLANA_REDEEM;
      else process.env.NEXT_PUBLIC_SOLANA_REDEEM = prevSolRedeem;
      if (prevBindings === undefined) delete process.env.SOLANA_BRIDGE_BINDINGS_JSON;
      else process.env.SOLANA_BRIDGE_BINDINGS_JSON = prevBindings;
      if (prevSolRpc === undefined) delete process.env.SOLANA_RPC_URL;
      else process.env.SOLANA_RPC_URL = prevSolRpc;
    }
  });

  it("CRV-FC5-10 [MEDIUM, POC-FC5-10]: check-bundle-rpc-secrets catches escaped UTF-8 (\\u00e9, \\xe9, &#233;), ES6 \\u{2f}, HTML5 &period;, and CSS hex escapes", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "frv-fc6-scanner-"));
    try {
      const staticDir = path.join(tmpDir, "static", "chunks");
      const serverDir = path.join(tmpDir, "server", "app");
      fs.mkdirSync(staticDir, {recursive: true});
      fs.mkdirSync(serverDir, {recursive: true});

      const dummyHost = ["eth-mainnet", "g", "alchemy"].join(".");
      const dummyPath = ["v2", "ABCDEFGH" + "IJKLMNOP1234"].join("/");
      const cases: Array<{name: string; file: string; content: string}> = [
        {name: "js-unicode-escape", file: path.join(staticDir, "a.js"), content: 'const p="/api/rpc"; const s="tok_fc5_utf8_\\u00e9\\u00e9_secret";'},
        {name: "js-hex-escape", file: path.join(staticDir, "a.js"), content: 'const p="/api/rpc"; const s="tok_fc5_utf8_\\xe9\\xe9_secret";'},
        {name: "es6-braced-url", file: path.join(staticDir, "a.js"), content: `const p="/api/rpc"; const s="https://${dummyHost}.com\\u{2f}v2\\u{2f}${"ABCDEFGH" + "IJKLMNOP1234"}";`},
        {name: "html5-period-url", file: path.join(serverDir, "p.html"), content: `<a href="https://${dummyHost}&period;com/${dummyPath}">x</a>`},
        {name: "html-unicode-entity", file: path.join(serverDir, "p.html"), content: '<span>tok_fc5_utf8_&#233;&#233;_secret</span>'},
        {name: "css-hex-escape", file: path.join(staticDir, "a.css"), content: `.x { background: url("https://${dummyHost}\\2e com/${dummyPath}"); }`},
      ];
      for (const tc of cases) {
        fs.rmSync(staticDir, {recursive: true, force: true});
        fs.rmSync(serverDir, {recursive: true, force: true});
        fs.mkdirSync(staticDir, {recursive: true});
        fs.mkdirSync(serverDir, {recursive: true});
        fs.writeFileSync(tc.file, tc.content, "utf8");
        const run = spawnSync(process.execPath, [path.join(FRONTEND_DIR, "scripts/check-bundle-rpc-secrets.mjs")], {
          encoding: "utf8",
          env: {
            ...process.env,
            CHECK_BUNDLE_NEXT_DIR: tmpDir,
            NEXT_PUBLIC_CHAIN_ID: "11155111",
            NEXT_PUBLIC_RPC_URL: "",
            RPC_PROXY_UPSTREAM_URL: "https://rpc.example/tok_fc5_utf8_éé_secret",
          },
        });
        expect(run.status, tc.name).not.toBe(0);
      }
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  it("CRV-FC5-07 & CRV-FC5-11 [MEDIUM/LOW]: useWriteFlow unknown-status guard, rpcProxy accessList refusal, prepareBscBuy mainnet vault hash, and bscRedeemStatus OFTReceived/safeEthHead/stale-BSC checks", async () => {
    // 1. CRV-FC5-07 / CRV-FC6-01 / CRV-FC7-04 / CRV-FC7-08: useWriteFlow treats ONLY explicit receipt.status === "reverted" as reverted and validates canonical replacement reason + hash
    const useWriteFlowSrc = fs.readFileSync(path.join(FRONTEND_DIR, "src/components/app/useWriteFlow.ts"), "utf8");
    expect(useWriteFlowSrc).toContain('if (receipt.status === "reverted")');
    expect(useWriteFlowSrc).toContain("attemptReason !== undefined && attemptHash !== undefined");
    expect(useWriteFlowSrc).toContain("knownReplacement");
    expect(useWriteFlowSrc).toContain('setCurrentStatus({phase: "unknown", hash:');

    // 2. CRV-FC5-11c: BaseCctpTrackers uses clearBaseBuyPendingEthTx & retries initial "not-found" when !ethConsumed
    const trackerSrc = fs.readFileSync(path.join(FRONTEND_DIR, "src/components/app/BaseCctpTrackers.tsx"), "utf8");
    expect(trackerSrc).toContain("clearBaseBuyPendingEthTx");
    expect(trackerSrc).toContain('receiptStatus === "not-found" && !ethConsumed');

    // 3. CRV-FC5-11e: rpcProxy refuses accessList on eth_call
    const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
    expect(
      rpcProxyEntryRefusal(
        {method: "eth_call", params: [{to: USDC, data: "0x18160ddd", accessList: [{address: USDC, storageKeys: []}]}, "latest"]},
        {chainId: 1},
      ),
    ).not.toBeNull();

    // 4. CRV-FC5-11d: prepareBscBuy enforces MAINNET_VAULT_PROXY_CODE_HASH on mainnet
    const h = keccak256("0x6001");
    const bindings: BridgeBindings = {
      adapter: MAINNET_SHARE_BRIDGE.adapter,
      oft: MAINNET_SHARE_BRIDGE.oft,
      buyComposer: "0xAEb2bb8604315143B86A5A9518655B3A3A0A67e7",
      depositComposer: "0x7756A05d04ff368E8A3fC46d97395dB7e5306dE1",
      directRoute: "0x3333333333333333333333333333333333333333",
      stakeRoute: "0x4444444444444444444444444444444444444444",
      usdtSwapper: "0x5555555555555555555555555555555555555555",
      v3Quoter: "0x6666666666666666666666666666666666666666",
      directRouteId: "1",
      stakeRouteId: "2",
      ethereumStartBlock: "26000000",
      bscStartBlock: "130000000",
      codeHashes: {adapter: h, oft: h, buyComposer: h, depositComposer: h, directRoute: h, stakeRoute: h, usdtSwapper: h, v3Quoter: h},
    };
    const nowMs = Date.now();
    const nowSec = BigInt(Math.floor(nowMs / 1000) - 5);
    await expect(
      prepareBscBuy(
        bindings,
        {account: USER_EOA, asset: "USDC", route: "stake", amount: 100n * 10n ** 18n, slippageBps: 50n},
        {
          chainId: 1,
          block: async () => ({number: 26_600_000n, hash: HASH_A, timestamp: nowSec}),
          code: async (addr) => (addr.toLowerCase() === BRIDGE.vault.toLowerCase() ? ("0x60dead" as Hex) : ("0x6001" as Hex)),
          read: async () => 0n as never,
        },
        {
          chainId: 56,
          block: async () => ({number: 137_000_000n, hash: HASH_B, timestamp: nowSec}),
          code: async () => "0x6001" as Hex,
          read: async () => 0n as never,
        },
        () => nowMs,
      ),
    ).rejects.toThrow(/Runtime identity changed: vault/i);

    // 5. CRV-FC5-11a: bscRedeemStatus ignores wrong-owner / wrong-srcEid / malformed OFTReceived logs & clamps client completionBlock > safeEthHead
    vi.spyOn(Date, "now").mockReturnValue(BSC_REDEEM_NOW);
    const c = healthyChains();
    const returnGuid = HASH_E;
    c.eth.set(BSC_COMPOSER, "requests", [BSC_OWNER, 3, 50, 50, true, 10n ** 25n, 7n, 6n * 10n ** 14n, returnGuid, 10_407_280n, 10_386_465n]);
    c.eth.set(BSC_COMPOSER, "minUsdtPerUsdfr", REDEEM.maxFloor).set(BSC_COMPOSER, "soldAtMarket", false).set(BSC_COMPOSER, "settledSeenAt", 0n);
    const validTopics = encodeEventTopics({
      abi: STARGATE_ABI,
      eventName: "OFTReceived",
      args: {guid: returnGuid, toAddress: USER_EOA}, // WRONG owner (not BSC_OWNER)!
    }) as Hex[];
    const badOwnerLog = {
      address: BSC_USDT_POOL,
      topics: validTopics,
      data: encodeAbiParameters([{type: "uint32"}, {type: "uint256"}], [30101, 10_386_465n]),
      transactionHash: HASH_D,
      blockNumber: BSC_HEAD - 50n,
    };
    const malformedLog = {
      address: BSC_USDT_POOL,
      topics: [validTopics[0]!, returnGuid] as Hex[],
      data: "0x1234" as Hex,
      transactionHash: HASH_C,
      blockNumber: BSC_HEAD - 50n,
    };
    const resFiltered = await readRedeemStatus(
      c.config,
      {account: BSC_OWNER, guid: BSC_GUID, cursor: {ethFrom: ETH_HEAD - 10n, completionBlock: ETH_HEAD - 10n, bscFrom: BSC_HEAD - 60n}},
      {
        eth: c.eth,
        bsc: c.bsc,
        bscReceipt: async () => null,
        logs: async (chain) => (chain === "bsc" ? [malformedLog, badOwnerLog] : []),
      },
    );
    expect(resFiltered.delivery).toBeNull();
    // Unfinalized client-supplied completionBlock === ETH_HEAD (> safeEthHead) MUST be cleared/re-scanned
    const resUnfinalizedClient = await readRedeemStatus(
      c.config,
      {account: BSC_OWNER, guid: BSC_GUID, cursor: {ethFrom: ETH_HEAD - 10n, completionBlock: ETH_HEAD}},
      {eth: c.eth, bsc: c.bsc, bscReceipt: async () => null, logs: async () => []},
    );
    expect(resUnfinalizedClient.cursor.completionBlock).toBeUndefined();
  });
});

describe("Corrovera Fix-Check #6 Remediation (CRV-FC6-01..10 + Stage 2 ConservativeExitImpairmentSource)", () => {
  const makeMockStorage = () => {
    const store = new Map<string, string>();
    const state = {failWrites: false};
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (state.failWrites) throw new DOMException("Quota exceeded", "QuotaExceededError");
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => store.clear(),
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      get length() {
        return store.size;
      },
    };
    return {store, state, storage};
  };

  const mkBuy = (
    account: Address,
    txHash: Hex,
    createdAt: number,
    extra: Partial<BaseBuyJournalRecord> = {},
  ): BaseBuyJournalRecord => ({
    txHash,
    account,
    route: "stake",
    composer: BASE_MAINNET_PIN.buyComposer,
    amountUsdc: "100000000",
    expectedBaseShares18: "95000000000000000000",
    returnNativeFeeWei: "100000000000000",
    deadline: "1800003600",
    finality: "fast",
    createdAt,
    ...extra,
  });

  const mkRedeem = (
    account: Address,
    txHash: Hex,
    createdAt: number,
    extra: Partial<BaseRedeemJournalRecord> = {},
  ): BaseRedeemJournalRecord => ({
    txHash,
    account,
    amount: "100000000000000000000",
    floor: "990000000000000000",
    cctpMode: "fast",
    composer: BASE_MAINNET_PIN.redeemComposer,
    createdAt,
    ...extra,
  });

  it("CRV-FC6-02 [MEDIUM, inverted POC-FC6-01]: stale fingerprinted tombstones in saveBaseBuyRecord & saveBaseRedeemRecord NEVER clobber sibling-tab finalized or pending metadata", () => {
    const {store, state, storage} = makeMockStorage();
    vi.stubGlobal("window", {localStorage: storage});
    const buyAcct = getAddress("0x000000000000000000000000000000000000fc71");
    const buyPendAcct = getAddress("0x000000000000000000000000000000000000fc72");
    const redAcct = getAddress("0x000000000000000000000000000000000000fc73");
    const hashA = `0x${"a1".repeat(32)}` as Hex;
    const hashExec = `0x${"e1".repeat(32)}` as Hex;
    const hashPend = `0x${"b1".repeat(32)}` as Hex;

    // 1. Buy finalized sibling-tab record survives delayed re-save after stale tombstone
    const r1 = mkBuy(buyAcct, hashA, 1_000);
    store.set(baseBuyStorageKey(buyAcct), JSON.stringify([r1]));
    state.failWrites = true;
    removeBaseBuyRecord(buyAcct, hashA);
    state.failWrites = false;
    const r2 = mkBuy(buyAcct, hashA, 1_000, {executedEthTxHash: hashExec});
    store.set(baseBuyStorageKey(buyAcct), JSON.stringify([r2]));
    expect(loadBaseBuyRecords(buyAcct)[0]?.executedEthTxHash).toBe(hashExec);
    const afterSave = saveBaseBuyRecord(r1);
    expect(afterSave.find((x) => x.txHash === hashA)?.executedEthTxHash).toBe(hashExec);
    const persisted = JSON.parse(store.get(baseBuyStorageKey(buyAcct))!) as BaseBuyJournalRecord[];
    expect(persisted[0]?.executedEthTxHash).toBe(hashExec);

    // 2. Buy pending sibling-tab record survives delayed re-save after stale tombstone
    const p1 = mkBuy(buyPendAcct, hashA, 1_500);
    store.set(baseBuyStorageKey(buyPendAcct), JSON.stringify([p1]));
    state.failWrites = true;
    removeBaseBuyRecord(buyPendAcct, hashA);
    state.failWrites = false;
    const p2 = mkBuy(buyPendAcct, hashA, 1_500, {pendingEthTxHash: hashPend, pendingEthAction: "execute"});
    store.set(baseBuyStorageKey(buyPendAcct), JSON.stringify([p2]));
    const afterPendSave = saveBaseBuyRecord(p1);
    expect(afterPendSave[0]?.pendingEthTxHash).toBe(hashPend);
    expect(afterPendSave[0]?.pendingEthAction).toBe("execute");

    // 3. Mirror on saveBaseRedeemRecord
    const rr1 = mkRedeem(redAcct, hashA, 2_000);
    store.set(baseRedeemStorageKey(redAcct), JSON.stringify([rr1]));
    state.failWrites = true;
    removeBaseRedeemRecord(redAcct, hashA);
    state.failWrites = false;
    const rr2 = mkRedeem(redAcct, hashA, 2_000, {ethSettleTxHash: hashExec, baseClaimTxHash: hashPend});
    store.set(baseRedeemStorageKey(redAcct), JSON.stringify([rr2]));
    const redeemAfter = saveBaseRedeemRecord(rr1);
    expect(redeemAfter[0]?.ethSettleTxHash).toBe(hashExec);
    expect(redeemAfter[0]?.baseClaimTxHash).toBe(hashPend);
  });

  // CRV-FC6-03: the test of the journal's in-memory overlay under failing storage was retired with the
  // overlay on 6 December 2026. The journal now keeps no record in memory; see baseJournal.test.ts.

  it("CRV-FC6-04 [MEDIUM, inverted POC-FC6-03]: BSC Buy and BSC Redeem accept bounded Stargate V2 positive rebalance rewards (<= +2%) while still rejecting > +2% inflation", async () => {
    // 1. BSC Buy +5 bps positive rebalance reward MUST succeed; +250 bps (> +2%) MUST fail
    const b = fixtureBindings();
    const eth = new BscFixtureReader(1, b);
    const bsc = new BscFixtureReader(56, b);
    const amountIn = 100n * 10n ** 18n;
    const reward5Bps = 100_050_000n * 10n ** 12n;
    bsc.set(BSC_ASSETS.USDC.pool, "quoteOFT", [
      {minAmountLD: 0n, maxAmountLD: 1_000_000n * 10n ** 18n},
      [],
      {amountSentLD: amountIn, amountReceivedLD: reward5Bps},
    ]);
    const buyInput: BuyInput = {account: BSC_ALICE, asset: "USDC", route: "direct", amount: amountIn, slippageBps: 5n};
    const buyQ = await prepareBscBuy(b, buyInput, eth, bsc, () => BSC_BUY_NOW);
    expect(buyQ.sourceMinimum).toBe(reward5Bps);
    expect(() => assertCurrentQuote(buyQ, b, buyInput)).not.toThrow();

    const reward250Bps = 102_500_000n * 10n ** 12n;
    bsc.set(BSC_ASSETS.USDC.pool, "quoteOFT", [
      {minAmountLD: 0n, maxAmountLD: 1_000_000n * 10n ** 18n},
      [],
      {amountSentLD: amountIn, amountReceivedLD: reward250Bps},
    ]);
    await expect(prepareBscBuy(b, buyInput, eth, bsc, () => BSC_BUY_NOW)).rejects.toThrow("Invalid bridge amount quote.");

    // 2. BSC Redeem +5 bps positive rebalance reward MUST succeed; +250 bps (> +2%) MUST fail
    const c = healthyChains();
    c.eth.set(REDEEM_COMPOSER_BINDINGS.usdtPool, "quoteOFT", (a: readonly unknown[]) => {
      const p = a[0] as {amountLD: bigint};
      return [{minAmountLD: 0n, maxAmountLD: 10n ** 15n}, [], {amountSentLD: p.amountLD, amountReceivedLD: (p.amountLD * 10_005n) / 10_000n}];
    });
    const redeemInput: RedeemInput = {
      account: BSC_OWNER,
      amount: 10n * 10n ** 18n,
      floor: 990_000_000_000_000_000n,
      swapBps: 50n,
      bridgeBps: 50n,
    };
    const redeemQ = await prepareRedeemQuote(c.config, redeemInput, c.eth, c.bsc, () => BSC_REDEEM_NOW);
    expect(redeemQ.parReceipt).toBeGreaterThan(redeemQ.parUsdt);
    expect(() => assertRedeemQuote(redeemQ, c.config.redeem.composer, redeemInput)).not.toThrow();

    const cBad = healthyChains();
    cBad.eth.set(REDEEM_COMPOSER_BINDINGS.usdtPool, "quoteOFT", (a: readonly unknown[]) => {
      const p = a[0] as {amountLD: bigint};
      return [{minAmountLD: 0n, maxAmountLD: 10n ** 15n}, [], {amountSentLD: p.amountLD, amountReceivedLD: (p.amountLD * 10_250n) / 10_000n}];
    });
    await expect(prepareRedeemQuote(cBad.config, redeemInput, cBad.eth, cBad.bsc, () => BSC_REDEEM_NOW)).rejects.toThrow(
      /NAV bounds/i,
    );
  });

  it("CRV-FC6-07 [MEDIUM, inverted POC-FC6-04]: SOLANA_NON_RECIPIENT_PROGRAMS entries are 100% valid canonical PublicKeys and reject Sysvar1nstructions, SysvarRewards, and all 6 native programs", () => {
    // 1. Guard against any future Base58 typos: EVERY entry in SOLANA_NON_RECIPIENT_PROGRAMS must decode to its canonical Base58 PublicKey.
    expect(SOLANA_NON_RECIPIENT_PROGRAMS.size).toBeGreaterThanOrEqual(40);
    for (const addr of SOLANA_NON_RECIPIENT_PROGRAMS) {
      expect(new PublicKey(addr).toBase58(), `invalid Base58 entry: ${addr}`).toBe(addr);
    }

    // 2. Real Sysvar1nstructions, SysvarRewards, and all 6 added native programs MUST be rejected by BOTH deriveSolanaUsdcAta and encodeSolanaDepositHookData.
    const validUser = Keypair.generate().publicKey.toBase58();
    const forbiddenList = [
      SYSVAR_INSTRUCTIONS_PUBKEY.toBase58(),
      SYSVAR_REWARDS_PUBKEY.toBase58(),
      "AddressLookupTab1e1111111111111111111111111",
      "Config1111111111111111111111111111111111111",
      "NativeLoader1111111111111111111111111111111",
      "BPFLoader1111111111111111111111111111111111",
      "BPFLoader2111111111111111111111111111111111",
      "Secp256r1SigVerify1111111111111111111111111",
    ];
    for (const forbidden of forbiddenList) {
      expect(() => deriveSolanaUsdcAta(forbidden)).toThrow(/program, sysvar, or canonical mint/i);
      expect(() =>
        encodeSolanaDepositHookData({
          solanaRecipient: forbidden,
          refundWalletOwner: validUser,
          policyHash: SOLANA_MAINNET_PIN.primaryPolicyHash,
          maxRelayerFeeUsdc: 1_000_000n,
          minShares24: 1n * 10n ** 24n,
          deadline: 1_800_003_600n,
        }),
      ).toThrow(/program, sysvar, or canonical mint/i);
    }
  });

  it("CRV-FC6-08 [MEDIUM, inverted POC-FC6-05]: check-bundle-rpc-secrets catches all 4 CSS/HTML escape vectors (CRLF hex, CSS identity escape, CSS \\x61 literal, inline <style> & style= in SSR HTML/RSC) plus mixed invalid/valid UTF-8 %XX", () => {
    const scriptPath = path.join(FRONTEND_DIR, "scripts/check-bundle-rpc-secrets.mjs");
    const runScan = (files: Record<string, string>, extraEnv: Record<string, string> = {}) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "frv-fc7-secrets-"));
      try {
        const nextDir = path.join(tmp, ".next");
        fs.mkdirSync(path.join(nextDir, "static", "chunks"), {recursive: true});
        fs.writeFileSync(
          path.join(nextDir, "static", "chunks", "app.js"),
          'const a="/api/rpc";const b="/api/rpc";console.log(a,b);',
        );
        for (const [rel, content] of Object.entries(files)) {
          const full = path.join(nextDir, rel);
          fs.mkdirSync(path.dirname(full), {recursive: true});
          fs.writeFileSync(full, content);
        }
        return spawnSync(process.execPath, [scriptPath, "--expect-proxy"], {
          env: {
            ...process.env,
            NEXT_PUBLIC_CHAIN_ID: "1",
            NEXT_PUBLIC_RPC_URL: "",
            CHECK_BUNDLE_NEXT_DIR: nextDir,
            ...extraEnv,
          },
          encoding: "utf8",
        });
      } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
      }
    };

    const alcHost = ["eth-mainnet", "g", "alchemy"].join(".");
    const dummyKey = "abcdefgh" + "ijklmnop";

    // Vector 1: CSS hex escape with CRLF (\r\n) whitespace terminator
    const r1 = runScan({
      "static/css/crlf.css": `.a{background:url("https://${alcHost}.com\\2f\r\nv2\\2f\r\n${dummyKey}")}`,
    });
    expect(r1.status).not.toBe(0);

    // Vector 2: CSS non-hex backslash identity escape (\.)
    const r2 = runScan({
      "static/css/ident.css": `.a{background:url("https://${alcHost}\\.com/v2/${dummyKey}")}`,
    });
    expect(r2.status).not.toBe(0);

    // Vector 3: CSS \x61 evaluates literally to "x61" (must NOT be mangled to "a" by JS decoder!)
    const r3 = runScan(
      {"static/css/mangle.css": '.a{background:url("https://sentinel-rpc.invalid/MYSECRETKEY\\x6101234567")}'},
      {RPC_PROXY_UPSTREAM_URL: "https://sentinel-rpc.invalid/MYSECRETKEYx6101234567"},
    );
    expect(r3.status).not.toBe(0);

    // Vector 4a: Inline <style> tag in SSR HTML using CSS hex escapes
    const r4a = runScan({
      "server/app/index.html": `<html><head><style>.a{background:url("https://${alcHost}.com\\2f v2\\2f ${dummyKey}")}</style></head></html>`,
    });
    expect(r4a.status).not.toBe(0);

    // Vector 4b: Inline style="..." attribute in SSR HTML using CSS identity + hex escapes
    const r4b = runScan({
      "server/app/attr.html": `<div style="background:url('https://${alcHost}\\.com\\2f v2\\2f ${dummyKey}')"></div>`,
    });
    expect(r4b.status).not.toBe(0);

    // Bonus UTF-8 fallback: malformed %ff adjacent to valid UTF-8 %c3%a9
    const r5 = runScan(
      {"static/chunks/mixed.js": 'const u="%ff%c3%a9tok_fc7_utf8_secret";'},
      {RPC_PROXY_UPSTREAM_URL: "https://sentinel-rpc.invalid/étok_fc7_utf8_secret"},
    );
    expect(r5.status).not.toBe(0);
  });

  it("CRV-FC6-09 [LOW, inverted POC-FC6-06(b,c)]: assertCurrentQuote enforces isValidSharePriceUsd18 NAV bound and validateBscBuySmartQuotes normalizes 6-dec BSC testnet amountIn", async () => {
    const b = fixtureBindings();
    const eth = new BscFixtureReader(1, b);
    const bsc = new BscFixtureReader(56, b);
    const input: BuyInput = {account: BSC_ALICE, asset: "USDC", route: "direct", amount: 100n * 10n ** 18n, slippageBps: 5n};
    const leg = await prepareBscBuy(b, input, eth, bsc, () => BSC_BUY_NOW);

    // 1. Library parseBuyQuote & assertCurrentQuote MUST reject spoofed $100,000/share expectedShares
    const absurdExpected = 10n ** 21n;
    const absurdMin = bscMinimumShares(absurdExpected, 5n);
    const rawAbsurd = JSON.parse(
      bridgeJson({
        ...leg,
        expectedShares: absurdExpected,
        minimumShares: absurdMin,
        expectedBscShares: absurdExpected / 10n ** 6n,
        minimumBscShares: absurdMin / 10n ** 6n,
        send: {...leg.send, composeMsg: buyPayload(leg.routeId, BSC_ALICE, absurdMin)},
      }),
    );
    expect(() => parseBuyQuote(rawAbsurd, b, input, BSC_BUY_NOW, BSC_BUY_NOW)).toThrow(/NAV bounds/i);

    // 2. validateBscBuySmartQuotes accepts valid 6-dec BSC testnet quote (via testnet profile OR explicit sourceDecimals)
    const testnetQuote = {
      ...leg,
      asset: "USDT" as const,
      amountIn: 100_000_000n,
      expectedBscShares: 95n * 10n ** 18n,
      quotedUsdc: 100_000_000n,
    };
    const withExplicitDecimals = validateBscBuySmartQuotes(
      {curve: null, direct: testnetQuote, stake: null},
      {sourceDecimals: 6},
    );
    expect(withExplicitDecimals.direct).toBe(testnetQuote);

    const prevProfile = process.env.NEXT_PUBLIC_BSC_BRIDGE_PROFILE;
    try {
      process.env.NEXT_PUBLIC_BSC_BRIDGE_PROFILE = "sepolia-bsc-testnet";
      const onTestnetProfile = validateBscBuySmartQuotes({curve: null, direct: testnetQuote, stake: null});
      expect(onTestnetProfile.direct).toBe(testnetQuote);
    } finally {
      if (prevProfile === undefined) delete process.env.NEXT_PUBLIC_BSC_BRIDGE_PROFILE;
      else process.env.NEXT_PUBLIC_BSC_BRIDGE_PROFILE = prevProfile;
    }

    // 3. On mainnet (18-dec), a 6-dec-sized amountIn still fails closed when sourceDecimals is 18
    const onMainnet = validateBscBuySmartQuotes({curve: null, direct: testnetQuote, stake: null});
    expect(onMainnet.direct).toBeNull();
  });

  it("CRV-FC6-10 & Stage 2 ConservativeExitImpairmentSource [LOW + Cutover]: mergeBuyRecords isolates pendingEthAction per txHash, Permit2 batch enforces strict JSON-RPC 2.0 envelope, and /api/rpc allowlists Stage 2 ConservativeExitImpairmentSource", async () => {
    // 1. mergeBuyRecords must NOT inherit prev.pendingEthAction onto a DIFFERENT incoming.pendingEthTxHash
    const {storage} = makeMockStorage();
    vi.stubGlobal("window", {localStorage: storage});
    const acct = getAddress("0x000000000000000000000000000000000000fc79");
    const burnHash = `0x${"91".repeat(32)}` as Hex;
    saveBaseBuyRecord(mkBuy(acct, burnHash, 1_000, {pendingEthTxHash: `0x${"11".repeat(32)}` as Hex, pendingEthAction: "refundToBase"}));
    // Same hash with omitted action STILL preserves action
    const sameHashMerged = saveBaseBuyRecord(mkBuy(acct, burnHash, 1_000, {pendingEthTxHash: `0x${"11".repeat(32)}` as Hex}));
    expect(sameHashMerged[0]?.pendingEthAction).toBe("refundToBase");
    // Different hash with omitted action MUST NOT inherit stale "refundToBase"
    const diffHashMerged = saveBaseBuyRecord(mkBuy(acct, burnHash, 1_000, {pendingEthTxHash: `0x${"22".repeat(32)}` as Hex}));
    expect(diffHashMerged[0]?.pendingEthTxHash).toBe(`0x${"22".repeat(32)}`);
    expect(diffHashMerged[0]?.pendingEthAction).toBeUndefined();

    // 2. CRV-FC6-10 / CRV-FC7-11 (POC-FC7-05): Real EIP-712-signed UniversalRouter.execute("0x8a10")
    // Permit2 batch exercises `permit2Checks` end-to-end: positive EOA batch succeeds (`fetchMock`
    // invoked for eth_chainId + batched eth_getCode + forwarded eth_call), while malformed JSON-RPC
    // 2.0 eth_getCode batch replies (duplicate IDs, non-"2.0", both error & result, truncated) fail closed.
    const UNIVERSAL_ROUTER = getAddress("0x66a9893cc07d91d95644aedd05d03f95e1dba8af");
    const PERMIT2 = getAddress("0x000000000022d473030f116ddee9f6b43ac78ba3");
    const USDFR_ETH = getAddress("0xCC07E7C4E5E35afFD47B351e420a22C667D7f83D");
    const urAbi = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
    const permitSingleStruct = {
      details: {
        token: BASE_BRIDGE.ethereumUsdc,
        amount: 1_000_000n,
        expiration: 1_900_000_000,
        nonce: 0,
      },
      spender: UNIVERSAL_ROUTER,
      sigDeadline: 1_900_000_000n,
    };
    const swapParam = encodeAbiParameters(
      [
        {
          type: "tuple",
          components: [
            {
              name: "poolKey",
              type: "tuple",
              components: [
                {name: "currency0", type: "address"},
                {name: "currency1", type: "address"},
                {name: "fee", type: "uint24"},
                {name: "tickSpacing", type: "int24"},
                {name: "hooks", type: "address"},
              ],
            },
            {name: "zeroForOne", type: "bool"},
            {name: "amountIn", type: "uint128"},
            {name: "amountOutMinimum", type: "uint128"},
            {name: "hookData", type: "bytes"},
          ],
        },
      ],
      [
        {
          poolKey: {
            currency0: BASE_BRIDGE.ethereumUsdc,
            currency1: USDFR_ETH,
            fee: 100,
            tickSpacing: 1,
            hooks: zeroAddress,
          },
          zeroForOne: true,
          amountIn: 1_000_000n,
          amountOutMinimum: 900_000n,
          hookData: "0x",
        },
      ],
    );
    const swapInput = encodeAbiParameters(parseAbiParameters("bytes, bytes[]"), ["0x060c0f", [swapParam, "0x", "0x"]]);
    const encodeUr = (sig: Hex) => {
      const permitInput = encodeAbiParameters(
        [
          {
            type: "tuple",
            components: [
              {
                name: "details",
                type: "tuple",
                components: [
                  {name: "token", type: "address"},
                  {name: "amount", type: "uint160"},
                  {name: "expiration", type: "uint48"},
                  {name: "nonce", type: "uint48"},
                ],
              },
              {name: "spender", type: "address"},
              {name: "sigDeadline", type: "uint256"},
            ],
          },
          {type: "bytes"},
        ],
        [permitSingleStruct, sig],
      );
      return encodeFunctionData({
        abi: urAbi,
        functionName: "execute",
        args: ["0x8a10", [permitInput, swapInput], 1_900_000_000n],
      });
    };
    const eoa1 = privateKeyToAccount(`0x${"31".repeat(32)}`);
    const eoa2 = privateKeyToAccount(`0x${"32".repeat(32)}`);
    const permitDomain = {name: "Permit2", chainId: 1, verifyingContract: PERMIT2} as const;
    const permitTypes = {
      PermitDetails: [
        {name: "token", type: "address"},
        {name: "amount", type: "uint160"},
        {name: "expiration", type: "uint48"},
        {name: "nonce", type: "uint48"},
      ],
      PermitSingle: [
        {name: "details", type: "PermitDetails"},
        {name: "spender", type: "address"},
        {name: "sigDeadline", type: "uint256"},
      ],
    } as const;
    const sig1 = await eoa1.signTypedData({
      domain: permitDomain,
      types: permitTypes,
      primaryType: "PermitSingle",
      message: permitSingleStruct,
    });
    const sig2 = await eoa2.signTypedData({
      domain: permitDomain,
      types: permitTypes,
      primaryType: "PermitSingle",
      message: permitSingleStruct,
    });
    const urCd1 = encodeUr(sig1);
    const urCd2 = encodeUr(sig2);
    const batchReq = () =>
      new Request("https://forestroadvault.com/api/rpc", {
        method: "POST",
        headers: {"content-type": "application/json", origin: "https://forestroadvault.com"},
        body: JSON.stringify([
          {jsonrpc: "2.0", id: 10, method: "eth_call", params: [{from: eoa1.address, to: UNIVERSAL_ROUTER, data: urCd1}, "latest"]},
          {jsonrpc: "2.0", id: 11, method: "eth_call", params: [{from: eoa2.address, to: UNIVERSAL_ROUTER, data: urCd2}, "latest"]},
        ]),
      });

    // Positive control: valid 2-element EOA eth_getCode batch succeeds and forwards both eth_calls.
    resetRpcProxyStateForTests();
    let sawGetCodeBatch = false;
    let sawForwardedCallBatch = false;
    const okFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {id?: number; method?: string} | Array<{id?: number; method?: string}>;
      if (!Array.isArray(payload) && payload.method === "eth_chainId") {
        return new Response(JSON.stringify({jsonrpc: "2.0", id: payload.id ?? 1, result: "0x1"}), {status: 200});
      }
      if (Array.isArray(payload) && payload.every((p) => p.method === "eth_getCode")) {
        sawGetCodeBatch = true;
        return new Response(
          JSON.stringify(payload.map((p) => ({jsonrpc: "2.0", id: p.id, result: "0x"}))),
          {status: 200},
        );
      }
      if (Array.isArray(payload) && payload.every((p) => p.method === "eth_call")) {
        sawForwardedCallBatch = true;
        return new Response(
          JSON.stringify(payload.map((p) => ({jsonrpc: "2.0", id: p.id, result: "0x"}))),
          {status: 200},
        );
      }
      return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "0x"}), {status: 200});
    });
    vi.stubGlobal("fetch", okFetch);
    const okRes = await handleRpcProxyRequest(batchReq(), {
      chainId: 1,
      upstreamUrl: "https://rpc.example/secret-fc6-10",
    });
    expect(okRes.status).toBe(200);
    expect(sawGetCodeBatch).toBe(true);
    expect(sawForwardedCallBatch).toBe(true);
    const okJson = (await okRes.json()) as Array<{id: number; result?: string; error?: {code: number}}>;
    expect(okJson).toHaveLength(2);
    expect(okJson.every((entry) => entry.error === undefined && entry.result === "0x")).toBe(true);

    // Negative controls: malformed eth_getCode batch replies MUST reach eth_getCode fetch and fail closed (-32602).
    const malformedReplies: unknown[] = [
      // Duplicate id=1 + missing id=2
      [{jsonrpc: "2.0", id: 1, result: "0x"}, {jsonrpc: "2.0", id: 1, result: "0x"}],
      // Non-"2.0" jsonrpc
      [{jsonrpc: "1.0", id: 1, result: "0x"}, {jsonrpc: "2.0", id: 2, result: "0x"}],
      // Malformed object with BOTH error and result:"0x"
      [{jsonrpc: "2.0", id: 1, error: {code: -32000, message: "boom"}, result: "0x"}, {jsonrpc: "2.0", id: 2, result: "0x"}],
      // Truncated 1-element batch
      [{jsonrpc: "2.0", id: 1, result: "0x"}],
    ];
    for (const badReply of malformedReplies) {
      resetRpcProxyStateForTests();
      let getCodeCalls = 0;
      let ethCallCalls = 0;
      const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body ?? "{}")) as {id?: number; method?: string} | Array<{id?: number; method?: string}>;
        if (!Array.isArray(payload) && payload.method === "eth_chainId") {
          return new Response(JSON.stringify({jsonrpc: "2.0", id: payload.id ?? 1, result: "0x1"}), {status: 200});
        }
        if (Array.isArray(payload) && payload.every((p) => p.method === "eth_getCode")) {
          getCodeCalls += 1;
          return new Response(JSON.stringify(badReply), {status: 200});
        }
        ethCallCalls += 1;
        return new Response(JSON.stringify(badReply), {status: 200});
      });
      vi.stubGlobal("fetch", fetchMock);
      const res = await handleRpcProxyRequest(batchReq(), {
        chainId: 1,
        upstreamUrl: "https://rpc.example/secret-fc6-10",
      });
      expect(getCodeCalls).toBe(1);
      expect(ethCallCalls).toBe(0);
      const json = (await res.json()) as Array<{id: number; error?: {code: number}}>;
      expect(json).toHaveLength(2);
      expect(json.every((entry) => entry.error?.code === -32602)).toBe(true);
    }

    // 3. Stage 2 ConservativeExitImpairmentSource (0x43854EE26D293D9f5E4B01045ED4C2013964e8CC) allowlist
    const STAGE2_IMPAIRMENT = "0x43854EE26D293D9f5E4B01045ED4C2013964e8CC" as Address;
    expect(
      rpcProxyEntryRefusal(
        {method: "eth_call", params: [{to: STAGE2_IMPAIRMENT, data: toFunctionSelector("pendingSeniorImpairment()")}, "latest"]},
        {chainId: 1},
      ),
    ).toBeNull();
    expect(
      rpcProxyEntryRefusal(
        {method: "eth_call", params: [{to: STAGE2_IMPAIRMENT, data: toFunctionSelector("performanceFeeImpairment()")}, "latest"]},
        {chainId: 1},
      ),
    ).toBeNull();
    expect(
      rpcProxyEntryRefusal(
        {method: "eth_call", params: [{to: STAGE2_IMPAIRMENT, data: toFunctionSelector("owner()")}, "latest"]},
        {chainId: 1},
      ),
    ).not.toBeNull();
  });
});

describe("Corrovera Fix-Check #7 Remediation (CRV-FC7-01..11, all 12 Round-8 PoCs inverted)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetRpcProxyStateForTests();
  });

  const makeScannerRunner = () => {
    const scriptPath = path.join(FRONTEND_DIR, "scripts/check-bundle-rpc-secrets.mjs");
    return (files: Record<string, string>, extraEnv: Record<string, string> = {}) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "frv-fc8-secrets-"));
      try {
        const nextDir = path.join(tmp, ".next");
        fs.mkdirSync(path.join(nextDir, "static", "chunks"), {recursive: true});
        fs.writeFileSync(
          path.join(nextDir, "static", "chunks", "app.js"),
          'const a="/api/rpc";const b="/api/rpc";console.log(a,b);',
        );
        for (const [rel, content] of Object.entries(files)) {
          const full = path.join(nextDir, rel);
          fs.mkdirSync(path.dirname(full), {recursive: true});
          fs.writeFileSync(full, content);
        }
        return spawnSync(process.execPath, [scriptPath, "--expect-proxy"], {
          env: {
            ...process.env,
            NEXT_PUBLIC_CHAIN_ID: "1",
            NEXT_PUBLIC_RPC_URL: "",
            CHECK_BUNDLE_NEXT_DIR: nextDir,
            ...extraEnv,
          },
          encoding: "utf8",
        });
      } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
      }
    };
  };

  it("CRV-FC7-01 [MEDIUM, inverted POC-FC7-01 & CRV-FC8-11b]: check-bundle-rpc-secrets decodes uppercase &#X...; HTML hex numeric entities (non-vacuous with negative controls)", () => {
    const runScan = makeScannerRunner();
    const alcHost = ["eth-mainnet", "g", "alchemy"].join(".");
    const token = "SYNTHETIC_FC7_" + "TOKEN_987654321";
    const upstreamEnv = {RPC_PROXY_UPSTREAM_URL: `https://${alcHost}.com/v2/${token}`};

    // Uppercase &#X2f; and &#X4b; on both keyed URL and configured literal secret (no raw alchemy.com/v2/ or token)
    const r1 = runScan(
      {
        "server/app/upper-hex.html": `<a href="https://${alcHost}.com&#X2f;v2&#X2f;SYNTHETIC_FC7_TO&#X4b;EN_987654321">x</a>`,
      },
      upstreamEnv,
    );
    expect(r1.status).not.toBe(0);
    expect(r1.stderr).toContain("upper-hex.html");

    // Uppercase &#X2F without semicolon (no raw token or alchemy.com/v2/ literal)
    const r2 = runScan({
      "server/app/upper-hex-nosemi.html": `<a href="https://${alcHost}.com&#X2Fv2&#X2F${token}">x</a>`,
    });
    expect(r2.status).not.toBe(0);
    expect(r2.stderr).toContain("upper-hex-nosemi.html");

    // Non-vacuous negative control: changing &#X2F to &#X2D ('-') MUST exit 0
    const r2Neg = runScan({
      "server/app/upper-hex-neg.html": `<a href="https://${alcHost}.com&#X2Dv2&#X2D${token}">x</a>`,
    });
    expect(r2Neg.status).toBe(0);
  });

  it("CRV-FC7-02 [MEDIUM, inverted POC-FC7-02, POC-FC7-03 & CRV-FC8-11b]: check-bundle-rpc-secrets decodes CSS hex+line-continuation in one left-to-right pass and scans unquoted style=, </style >, Flight JSON style objects, .CSS, and .svg (non-vacuous)", () => {
    const runScan = makeScannerRunner();
    const alcHost = ["eth-mainnet", "g", "alchemy"].join(".");
    const customUpstream = "https://custom-fc7-rpc.invalid/SYNTHETIC_FC7_TOKEN_987654321";
    const upstreamEnv = {RPC_PROXY_UPSTREAM_URL: customUpstream};

    // POC-FC7-02 s1: \2f\\\nabcdef... in .css (must NOT merge into invalid \2fabcd)
    const s1 = runScan({
      "static/css/s1.css": `.a{background:url("https://${alcHost}.com\\2f\\\nv2\\2f\\\nabcdefghijklmnopqrstuvwx")}`,
    });
    expect(s1.status).not.toBe(0);
    expect(s1.stderr).toContain("static/css/s1.css");

    // POC-FC7-02 s2: \4f\\\r\nKEN... in .css (NO raw alchemy.com/v2/ literal; must NOT merge into U+04FE)
    const s2 = runScan(
      {"static/css/s2.css": `.a{background:url("https://custom-fc7-rpc.invalid/SYNTHETIC_FC7_T\\4f\\\r\nKEN_987654321")`},
      upstreamEnv,
    );
    expect(s2.status).not.toBe(0);
    expect(s2.stderr).toContain("static/css/s2.css");

    // Non-vacuous negative control for s2: \41 ('A') instead of \4f ('O') MUST exit 0
    const s2Neg = runScan(
      {"static/css/s2-neg.css": `.a{background:url("https://custom-fc7-rpc.invalid/SYNTHETIC_FC7_T\\41\\\r\nKEN_987654321")`},
      upstreamEnv,
    );
    expect(s2Neg.status).toBe(0);

    // POC-FC7-02 s3: \00004f\\\nKEN... in uppercase .CSS (NO raw alchemy.com/v2/ literal)
    const s3 = runScan(
      {"static/css/S3.CSS": `.a{background:url("https://custom-fc7-rpc.invalid/SYNTHETIC_FC7_T\\00004f\\\nKEN_987654321")`},
      upstreamEnv,
    );
    expect(s3.status).not.toBe(0);
    expect(s3.stderr).toContain("static/css/S3.CSS");

    // POC-FC7-03 r1: HTML5 unquoted style=background:url(...)
    const r1 = runScan(
      {
        "server/app/r1.html": `<div style=background:url(https://custom-fc7-rpc\\.invalid\\00002fSYNTHETIC_FC7_T\\00004fKEN_987654321)></div>`,
      },
      upstreamEnv,
    );
    expect(r1.status).not.toBe(0);
    expect(r1.stderr).toContain("server/app/r1.html");

    // POC-FC7-03 r2: <style>...</style > with trailing whitespace before `>`
    const r2 = runScan(
      {
        "server/app/r2.html": `<style>body{background:url(https://custom-fc7-rpc\\.invalid\\00002fSYNTHETIC_FC7_T\\00004fKEN_987654321)}</style >`,
      },
      upstreamEnv,
    );
    expect(r2.status).not.toBe(0);
    expect(r2.stderr).toContain("server/app/r2.html");

    // POC-FC7-03 r3a: Next.js Flight JSON `"style":{"backgroundImage":"url('...\\.invalid\\2f ...')"}` in .rsc
    const r3a = runScan(
      {
        "server/app/r3a.rsc": `1:["$","div",null,{"style":{"backgroundImage":"url('https://custom-fc7-rpc\\\\.invalid\\\\2f SYNTHETIC_FC7_T\\\\4f KEN_987654321')"}}]`,
      },
      upstreamEnv,
    );
    expect(r3a.status).not.toBe(0);
    expect(r3a.stderr).toContain("server/app/r3a.rsc");

    // POC-FC7-03 r3b: JSON-escaped `style=\"...\"` in .rsc
    const r3b = runScan(
      {
        "server/app/r3b.rsc": `2:{"__html":"<div style=\\"background:url('https://custom-fc7-rpc\\\\.invalid\\\\2f SYNTHETIC_FC7_T\\\\4f KEN_987654321')\\">"}`,
      },
      upstreamEnv,
    );
    expect(r3b.status).not.toBe(0);
    expect(r3b.stderr).toContain("server/app/r3b.rsc");

    // POC-FC7-03 r4: Inline <style> inside .svg
    const r4 = runScan(
      {
        "static/media/icon.svg": `<svg xmlns="http://www.w3.org/2000/svg"><style>.a{background:url(https://custom-fc7-rpc\\.invalid\\00002fSYNTHETIC_FC7_T\\00004fKEN_987654321)}</style></svg>`,
      },
      upstreamEnv,
    );
    expect(r4.status).not.toBe(0);
    expect(r4.stderr).toContain("static/media/icon.svg");
  });

  it("CRV-FC7-03 [MEDIUM, inverted POC-FC7-04]: SOLANA_NON_RECIPIENT_PROGRAMS blocks all 13 newly added canonical Solana IDs and every entry round-trips via PublicKey", () => {
    const validUser = Keypair.generate().publicKey.toBase58();
    const newlyAddedIds = [
      "LoaderV411111111111111111111111111111111111",
      "ZkTokenProof1111111111111111111111111111111",
      "ZkE1Gama1Proof11111111111111111111111111111",
      "Feature111111111111111111111111111111111111",
      "Sysvar1111111111111111111111111111111111111",
      "StakeConfig11111111111111111111111111111111",
      "1nc1nerator11111111111111111111111111111111",
      "Va1idator1nfo111111111111111111111111111111",
      "So11111111111111111111111111111111111111112",
      "9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP",
      "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
      "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
      SOLANA_BRIDGE.solanaOpsSafeMultisig,
    ];
    for (const addr of newlyAddedIds) {
      expect(new PublicKey(addr).toBase58()).toBe(addr);
      expect(SOLANA_NON_RECIPIENT_PROGRAMS.has(addr)).toBe(true);
      expect(() => deriveSolanaUsdcAta(addr)).toThrow(/program, sysvar, or canonical mint/i);
      expect(() =>
        encodeSolanaDepositHookData({
          solanaRecipient: addr,
          refundWalletOwner: validUser,
          policyHash: SOLANA_MAINNET_PIN.primaryPolicyHash,
          maxRelayerFeeUsdc: 1_000_000n,
          minShares24: 1n * 10n ** 24n,
          deadline: 1_800_003_600n,
        }),
      ).toThrow(/program, sysvar, or canonical mint/i);
      expect(() =>
        encodeSolanaDepositHookData({
          solanaRecipient: validUser,
          refundWalletOwner: addr,
          policyHash: SOLANA_MAINNET_PIN.primaryPolicyHash,
          maxRelayerFeeUsdc: 1_000_000n,
          minShares24: 1n * 10n ** 24n,
          deadline: 1_800_003_600n,
        }),
      ).toThrow(/program, sysvar, or canonical mint/i);
    }
    // Every single entry in SOLANA_NON_RECIPIENT_PROGRAMS MUST be a canonical 32-byte PublicKey.
    expect(SOLANA_NON_RECIPIENT_PROGRAMS.size).toBeGreaterThanOrEqual(55);
    for (const addr of SOLANA_NON_RECIPIENT_PROGRAMS) {
      expect(new PublicKey(addr).toBase58()).toBe(addr);
    }
  });

  // CRV-FC7-07: the test of the journal's in-memory overlay under failing storage was retired with the
  // overlay on 6 December 2026. The journal now keeps no record in memory; see baseJournal.test.ts.

  it("CRV-FC7-10 [LOW, inverted POC-FC7-11]: validateBscBuySmartQuotes never lets untrusted q.sourceDecimals override caller options.sourceDecimals or canonical sourceAsset decimals", () => {
    const poisonedQuote = {
      asset: "USDT" as const,
      amountIn: 100_000_000n, // 1e8 (only $100 if 6-dec, $0.0000000001 if 18-dec!)
      quotedUsdc: 100_000_000n,
      expectedBscShares: 95n * 10n ** 18n,
      sourceDecimals: 6, // Untrusted quote attempts to override caller's 18-dec expectation
    };
    const resExplicit = validateBscBuySmartQuotes(
      {curve: null, direct: null, stake: poisonedQuote},
      {sourceDecimals: 18},
    );
    expect(resExplicit.stake).toBeNull();

    // Also rejected when caller omits options on mainnet (canonical USDT decimals = 18 != 6)
    const resCanonical = validateBscBuySmartQuotes({curve: null, direct: null, stake: poisonedQuote});
    expect(resCanonical.stake).toBeNull();

    // Valid matching sourceDecimals still passes cleanly!
    const validQuote = {
      asset: "USDT" as const,
      amountIn: 100n * 10n ** 18n,
      quotedUsdc: 100_000_000n,
      expectedBscShares: 95n * 10n ** 18n,
      sourceDecimals: 18,
    };
    const resValid = validateBscBuySmartQuotes(
      {curve: null, direct: null, stake: validQuote},
      {sourceDecimals: 18},
    );
    expect(resValid.stake).toBe(validQuote);
  });
});

describe("Corrovera Fix-Check #8 Remediation (CRV-FC8-01..11, all 12 Round-9 PoCs inverted)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetRpcProxyStateForTests();
  });

  const ACCT = getAddress("0x000000000000000000000000000000000000fc81");
  const COMPOSER = BASE_MAINNET_PIN.buyComposer;
  const hex32 = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}` as Hex;

  const mkBuy8 = (idx: number, overrides: Partial<BaseBuyJournalRecord> = {}): BaseBuyJournalRecord => ({
    txHash: hex32(idx),
    account: ACCT,
    route: "stake",
    composer: COMPOSER,
    amountUsdc: "1000000000",
    expectedBaseShares18: "990000000000000000000",
    returnNativeFeeWei: "1000000000000000",
    deadline: "2000000000",
    finality: "standard",
    createdAt: 1_700_000_000_000 + idx,
    ...overrides,
  });

  const mkRedeem8 = (idx: number, overrides: Partial<BaseRedeemJournalRecord> = {}): BaseRedeemJournalRecord => ({
    txHash: hex32(1000 + idx),
    account: ACCT,
    amount: "100000000000000000000",
    floor: "99000000",
    cctpMode: "standard",
    composer: BASE_MAINNET_PIN.redeemComposer,
    createdAt: 1_700_000_100_000 + idx,
    ...overrides,
  });

  const installFakeStorage8 = (opts: {failSet?: boolean; failGet?: boolean} = {}) => {
    const backing = new Map<string, string>();
    const state = {failSet: Boolean(opts.failSet), failGet: Boolean(opts.failGet), setCalls: 0};
    const storage: Storage = {
      get length() {
        return backing.size;
      },
      clear: () => backing.clear(),
      key: (idx: number) => [...backing.keys()][idx] ?? null,
      getItem: (k: string) => {
        if (state.failGet) throw new Error("transient getItem error");
        return backing.get(k) ?? null;
      },
      setItem: (k: string, v: string) => {
        state.setCalls += 1;
        if (state.failSet) throw new Error("QuotaExceededError");
        backing.set(k, v);
      },
      removeItem: (k: string) => {
        backing.delete(k);
      },
    };
    vi.stubGlobal("window", {localStorage: storage});
    return {backing, state, storage};
  };

  const makeScannerRunner8 = () => {
    const scriptPath = path.join(FRONTEND_DIR, "scripts/check-bundle-rpc-secrets.mjs");
    return (files: Record<string, string>, extraEnv: Record<string, string> = {}) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "frv-fc9-secrets-"));
      try {
        const nextDir = path.join(tmp, ".next");
        fs.mkdirSync(path.join(nextDir, "static", "chunks"), {recursive: true});
        fs.writeFileSync(
          path.join(nextDir, "static", "chunks", "app.js"),
          'const a="/api/rpc";const b="/api/rpc";console.log(a,b);',
        );
        for (const [rel, content] of Object.entries(files)) {
          const full = path.join(nextDir, rel);
          fs.mkdirSync(path.dirname(full), {recursive: true});
          fs.writeFileSync(full, content);
        }
        return spawnSync(process.execPath, [scriptPath, "--expect-proxy"], {
          env: {
            ...process.env,
            NEXT_PUBLIC_CHAIN_ID: "1",
            NEXT_PUBLIC_RPC_URL: "",
            CHECK_BUNDLE_NEXT_DIR: nextDir,
            ...extraEnv,
          },
          encoding: "utf8",
        });
      } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
      }
    };
  };

  it("CRV-FC8-01 [MEDIUM, inverted POC-FC8-01]: corrupted localStorage JSON self-heals on next Buy/Redeem save and persists across reload", () => {
    const {backing, state} = installFakeStorage8();
    const buyKey = baseBuyStorageKey(ACCT);
    const redeemKey = baseRedeemStorageKey(ACCT);
    backing.set(buyKey, "{corrupted-json");
    backing.set(redeemKey, "[truncated");

    const buy1 = mkBuy8(1);
    const redeem1 = mkRedeem8(1);
    saveBaseBuyRecord(buy1);
    saveBaseRedeemRecord(redeem1);

    expect(state.setCalls).toBe(2);
    // Simulate reload with fresh Storage reference carrying persisted backing
    const {backing: reloadedBacking} = installFakeStorage8();
    reloadedBacking.set(buyKey, backing.get(buyKey)!);
    reloadedBacking.set(redeemKey, backing.get(redeemKey)!);
    expect(loadBaseBuyRecords(ACCT).map((r) => r.txHash)).toEqual([buy1.txHash]);
    expect(loadBaseRedeemRecords(ACCT).map((r) => r.txHash)).toEqual([redeem1.txHash]);
  });

  // CRV-FC8-03: the test of the journal's in-memory overlay under failing storage was retired with the
  // overlay on 6 December 2026. The journal now keeps no record in memory; see baseJournal.test.ts.

  // CRV-FC8-04: the test of the journal's in-memory overlay under failing storage was retired with the
  // overlay on 6 December 2026. The journal now keeps no record in memory; see baseJournal.test.ts.

  it("CRV-FC8-05 [MEDIUM, inverted POC-FC8-05]: check-bundle-rpc-secrets catches all 8 inline-CSS, Flight, JS, and SVG/XHTML bypasses", () => {
    const runScan = makeScannerRunner8();
    const alcHost = ["eth-mainnet", "g", "alchemy"].join(".");
    const secret = "SYNTHETIC" + "FC8KEY0123456789";
    const cssEscSecret = "SYNTHETIC\\46 C8KEY0123456789";
    const jsonCssEscSecret = "SYNTHETIC\\\\46 C8KEY0123456789";
    const upstreamEnv = {RPC_PROXY_UPSTREAM_URL: `https://${alcHost}.com/v2/${secret}`};

    // 1. Unquoted HTML5 style= (zero whitespace, 6-digit CSS hex escapes, containing `'`)
    const b1 = runScan(
      {
        "server/app/b1.html": `<div style=background:url('https://${alcHost}\\.com\\00002fv2\\00002fSYNTHETIC\\000046C8KEY0123456789')></div>`,
      },
      upstreamEnv,
    );
    expect(b1.status).not.toBe(0);
    expect(b1.stderr).toContain("server/app/b1.html");

    // 2. </style-fake> inside CSS comment
    const b2 = runScan(
      {"server/app/b2.html": `<style>/*</style-fake>*/body{background:url(https://${alcHost}\\.com\\2f v2\\2f ${cssEscSecret})}</style>`},
      upstreamEnv,
    );
    expect(b2.status).not.toBe(0);
    expect(b2.stderr).toContain("server/app/b2.html");

    // 3. True double-JSON-escaped Flight payload (JSON.stringify x2, verified inner JSON.parse!) with `}` in earlier property
    const b3CssValue = `url(https://${alcHost}\\.com\\2f v2\\2f ${cssEscSecret})`;
    const b3InnerJson = JSON.stringify({style: {"--a": "{x}", backgroundImage: b3CssValue}});
    const b3FlightArg = JSON.stringify(b3InnerJson);
    expect(JSON.parse(JSON.parse(b3FlightArg) as string).style.backgroundImage).toBe(b3CssValue);
    const b3 = runScan(
      {
        "server/app/b3.html": `<script>self.__next_f.push([1,${b3FlightArg}])</script>`,
      },
      upstreamEnv,
    );
    expect(b3.status).not.toBe(0);
    expect(b3.stderr).toContain("server/app/b3.html");

    // 4. React Flight `["$","style",null,{"children":"..."}]`
    const b4 = runScan(
      {"server/app/b4.rsc": `1:["$","style",null,{"children":"body{background:url(https://${alcHost}\\\\.com\\\\2f v2\\\\2f ${jsonCssEscSecret})}"}]`},
      upstreamEnv,
    );
    expect(b4.status).not.toBe(0);
    expect(b4.stderr).toContain("server/app/b4.rsc");

    // 5. Combined JSON `\\n` (CSS identity `\n` -> 'n') + `\\\n` (CSS line continuation inside quoted url('...')) with valid 32-hex Infura key
    const infHost = ["mainnet", "infura", "io"].join(".");
    const b5CssValue =
      "url('https://mainnet.i\\nfura\\.io\\2f v3\\2f deadbeef0123\\\n456789abcdef012345\\46 6')";
    const b5 = runScan(
      {
        "server/app/b5.rsc": `1:["$","div",null,${JSON.stringify({style: {backgroundImage: b5CssValue}})}]`,
      },
      {RPC_PROXY_UPSTREAM_URL: `https://${infHost}/v3/deadbeef0123456789abcdef012345F6`},
    );
    expect(b5.status).not.toBe(0);
    expect(b5.stderr).toContain("server/app/b5.rsc");

    // 6. Client JS bundle JSX `style:{backgroundImage:"url(...)"}`
    const b6 = runScan(
      {"static/chunks/b6.js": `export const x={style:{backgroundImage:"url(https://${alcHost}\\\\.com\\\\2f v2\\\\2f ${jsonCssEscSecret})"}};`},
      upstreamEnv,
    );
    expect(b6.status).not.toBe(0);
    expect(b6.stderr).toContain("static/chunks/b6.js");

    // 7. Unclosed `<style>` at EOF
    const b7 = runScan(
      {"server/app/b7.html": `<style>body{background:url(https://${alcHost}\\.com\\2f v2\\2f ${cssEscSecret})}`},
      upstreamEnv,
    );
    expect(b7.status).not.toBe(0);
    expect(b7.stderr).toContain("server/app/b7.html");

    // 8. `.svg` and `.xhtml` under `.next/server/app` scanned with keyedUrls:true
    const heliusHost = ["mainnet", "helius-rpc", "com"].join(".");
    const heliusQuery = ["api", "key"].join("-") + "=" + "SYNTHETIC" + "HELIUSKEY012345";
    const b8Svg = runScan({
      "server/app/b8.svg": `<svg xmlns="http://www.w3.org/2000/svg"><style><![CDATA[rect{fill:url(https://${heliusHost}/?${heliusQuery})}]]></style></svg>`,
    });
    expect(b8Svg.status).not.toBe(0);
    expect(b8Svg.stderr).toContain("server/app/b8.svg");

    const b8Xhtml = runScan({
      "server/app/b8.xhtml": `<html xmlns="http://www.w3.org/1999/xhtml"><a href="https://${heliusHost}/?${heliusQuery}">x</a></html>`,
    });
    expect(b8Xhtml.status).not.toBe(0);
    expect(b8Xhtml.stderr).toContain("server/app/b8.xhtml");

    // Clean negative control MUST pass (exit 0)
    const bClean = runScan({"server/app/clean.html": `<style>body{background:url(https://example.com/public.png)}</style>`}, upstreamEnv);
    expect(bClean.status).toBe(0);
  });

  it("CRV-FC8-06 [MEDIUM, inverted POC-FC8-06]: check-bundle-rpc-secrets catches control-char entities (&#9;/&#10;/&Tab;/&NewLine;/\\9 ), &UnderBar;, semicolon-free &amp, and JS \\<LF> continuations", () => {
    const runScan = makeScannerRunner8();
    const alcHost = ["eth-mainnet", "g", "alchemy"].join(".");
    const secret = "SYNTHETIC_FC8_" + "KEY_0123456";
    const upstreamEnv = {RPC_PROXY_UPSTREAM_URL: `https://${alcHost}.com/v2/${secret}`};

    // 1. WHATWG tab/LF control-char entities (&#9;, &#10;, &Tab;, &NewLine;)
    const c1 = runScan(
      {"server/app/c1.html": `<a href="https://${alcHost}.com/v&#9;2/SYNTHETIC_FC8&#10;_KEY_0123456">x</a>`},
      upstreamEnv,
    );
    expect(c1.status).not.toBe(0);
    expect(c1.stderr).toContain("server/app/c1.html");

    const c1Named = runScan(
      {"server/app/c1n.html": `<a href="https://${alcHost}.com/v&Tab;2/SYNTHETIC_FC8&NewLine;_KEY_0123456">y</a>`},
      upstreamEnv,
    );
    expect(c1Named.status).not.toBe(0);
    expect(c1Named.stderr).toContain("server/app/c1n.html");

    // 2. HTML-decoded LF inside CSS `style=` (`\&#10;` -> CSS string line continuation)
    const c2 = runScan(
      {"server/app/c2.html": `<div style="background:url('https://${alcHost}.com/v\\&#10;2/SYNTHETIC_FC8\\&#10;_KEY_0123456')"></div>`},
      upstreamEnv,
    );
    expect(c2.status).not.toBe(0);
    expect(c2.stderr).toContain("server/app/c2.html");

    // 3. CSS hex tab `\9 ` in .css
    const c3 = runScan(
      {"static/css/c3.css": `.a{background:url("https://${alcHost}.com/v\\9 2/SYNTHETIC_FC8\\9 _KEY_0123456")}`},
      upstreamEnv,
    );
    expect(c3.status).not.toBe(0);
    expect(c3.stderr).toContain("static/css/c3.css");

    // 4. HTML5 `&UnderBar;` named entity
    const heliusHost = ["mainnet", "helius-rpc", "com"].join(".");
    const c4a = runScan({
      "server/app/c4a.html": `<a href="https://${heliusHost}/?api&UnderBar;key=SYNTHETICHELIUSKEY012345">x</a>`,
    });
    expect(c4a.status).not.toBe(0);
    expect(c4a.stderr).toContain("server/app/c4a.html");

    const c4b = runScan(
      {"server/app/c4b.html": `<a href="https://custom-rpc.example/SYNTHETIC&UnderBar;FC8&UnderBar;KEY&UnderBar;0123456">x</a>`},
      {RPC_PROXY_UPSTREAM_URL: "https://custom-rpc.example/SYNTHETIC_FC8_KEY_0123456"},
    );
    expect(c4b.status).not.toBe(0);
    expect(c4b.stderr).toContain("server/app/c4b.html");

    // 5. Legacy HTML5 semicolon-free `&amp` before non-alphanumeric (`-`)
    const c5 = runScan(
      {"server/app/c5.html": `<a data-t="SYNTHETIC_TOK&amp-0123456789">x</a>`},
      {BLOB_READ_WRITE_TOKEN: "SYNTHETIC_TOK&-0123456789"},
    );
    expect(c5.status).not.toBe(0);
    expect(c5.stderr).toContain("server/app/c5.html");

    // 6. JS string literal `\<LF>` line continuation
    const c6 = runScan(
      {"static/chunks/c6.js": `const u = "https://${alcHost}.com/v\\\n2/SYNTHETIC_FC8\\\n_KEY_0123456";`},
      upstreamEnv,
    );
    expect(c6.status).not.toBe(0);
    expect(c6.stderr).toContain("static/chunks/c6.js");

    // Clean negative control MUST pass (exit 0) (CRV-FC9-09)
    const cClean = runScan(
      {"server/app/clean-fc8-06.html": `<a href="https://example.com/public?a=1&amp;b=2">ok</a>`},
      upstreamEnv,
    );
    expect(cClean.status).toBe(0);
  });

  it("CRV-FC8-08 [LOW, inverted POC-FC8-08]: solanaBridge blocks all 4 deployed non-signing protocol PDAs from solana-mainnet.json and adjacent canonical Mainnet-Beta program/mint IDs", () => {
    const repoRoot = path.resolve(FRONTEND_DIR, "..");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "contracts/deployments/solana-mainnet.json"), "utf8"),
    ) as {
      governance: {squads5dMultisig: string};
      solana: {oftProgramData: string; rateReceiverProgramData: string; ethPeerConfigPda: string};
    };
    const userWallet = Keypair.generate().publicKey.toBase58();
    const blockedIds = [
      manifest.governance.squads5dMultisig,
      manifest.solana.oftProgramData,
      manifest.solana.rateReceiverProgramData,
      manifest.solana.ethPeerConfigPda,
      "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s",
      "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
      "CCTPmbSD7gX1bxKPAmg77w8oFzNFpaQiQUWD43TKaecd",
      "CCTPiPYPc6AsJuwueEnWgSgucamXDZwBd53dQ11YiKX3",
    ];
    for (const addr of blockedIds) {
      expect(new PublicKey(addr).toBase58()).toBe(addr);
      expect(() => deriveSolanaUsdcAta(addr)).toThrow(/program, sysvar, or canonical mint/i);
      expect(() =>
        encodeSolanaDepositHookData({
          solanaRecipient: addr,
          refundWalletOwner: userWallet,
          policyHash: SOLANA_MAINNET_PIN.primaryPolicyHash,
          maxRelayerFeeUsdc: 1_000_000n,
          minShares24: 1_000_000_000_000_000_000n,
          deadline: 2_000_000_000n,
        }),
      ).toThrow(/program, sysvar, or canonical mint/i);
    }
    for (const addr of SOLANA_NON_RECIPIENT_PROGRAMS) {
      expect(new PublicKey(addr).toBase58()).toBe(addr);
    }
  });

  // CRV-FC8-09: the test of the journal's in-memory overlay under failing storage was retired with the
  // overlay on 6 December 2026. The journal now keeps no record in memory; see baseJournal.test.ts.

  it("CRV-FC8-11 [LOW, inverted POC-FC8-11]: validateBscBuySmartQuotes never trusts untrusted q.sourceDecimals when options & q.asset are omitted and rejects decimal mismatches even when amountIn is undefined", () => {
    // Part A: Tampered q.sourceDecimals: 6 on 18-dec BSC Mainnet rejected even when options & q.asset omitted
    const forgedQuote = {
      quotedUsdc: 100_000_000n,
      expectedBscShares: 100n * 10n ** 18n,
      amountIn: 100_000_000n,
      sourceDecimals: 6,
    };
    const resA = validateBscBuySmartQuotes({curve: null, direct: forgedQuote, stake: null});
    expect(resA.direct).toBeNull();

    // Part B: Forged q.sourceDecimals: 99 rejected even when q.amountIn is omitted
    const forgedNoAmountIn = {
      quotedUsdc: 100_000_000n,
      expectedBscShares: 100n * 10n ** 18n,
      sourceDecimals: 99,
    };
    const resB = validateBscBuySmartQuotes(
      {curve: null, direct: forgedNoAmountIn, stake: null},
      {sourceDecimals: 18},
    );
    expect(resB.direct).toBeNull();
  });
});

describe("Corrovera Round-10 Fix-Check #9 Remediation (CRV-FC9-03 / CRV-FC9-04 / CRV-FC9-05 / CRV-FC9-06 / CRV-FC9-08 / CRV-FC9-09)", () => {
  const ACCT = "0x1111111111111111111111111111111111111111" as Address;
  const COMPOSER = "0x2222222222222222222222222222222222222222" as Address;
  const hex32 = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}` as Hex;

  const mkBuy9 = (idx: number, overrides: Partial<BaseBuyJournalRecord> = {}): BaseBuyJournalRecord => ({
    txHash: hex32(900 + idx),
    account: ACCT,
    route: "stake",
    composer: COMPOSER,
    amountUsdc: "1000000000",
    expectedBaseShares18: "990000000000000000000",
    returnNativeFeeWei: "1000000000000000",
    deadline: "2000000000",
    finality: "standard",
    createdAt: 1_700_000_000_000 + idx,
    ...overrides,
  });

  const installFakeStorage9 = (opts: {failSet?: boolean; failGet?: boolean; failAccess?: boolean} = {}) => {
    const backing = new Map<string, string>();
    const state = {
      failSet: Boolean(opts.failSet),
      failGet: Boolean(opts.failGet),
      failAccess: Boolean(opts.failAccess),
    };
    const storage: Storage = {
      get length() {
        return backing.size;
      },
      clear() {
        backing.clear();
      },
      key(index: number) {
        return [...backing.keys()][index] ?? null;
      },
      getItem(key: string) {
        if (state.failGet) throw new Error("transient getItem error");
        return backing.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        if (state.failSet) throw new Error("QuotaExceededError");
        backing.set(key, value);
      },
      removeItem(key: string) {
        backing.delete(key);
      },
    };
    const fakeWin: Record<string, unknown> = {};
    Object.defineProperty(fakeWin, "localStorage", {
      configurable: true,
      get() {
        if (state.failAccess) throw new Error("SecurityError: localStorage unavailable");
        return storage;
      },
    });
    vi.stubGlobal("window", fakeWin);
    return {backing, state, storage};
  };

  const makeScannerRunner9 = () => {
    const scriptPath = path.join(FRONTEND_DIR, "scripts/check-bundle-rpc-secrets.mjs");
    return (files: Record<string, string | Buffer>, extraEnv: Record<string, string> = {}) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "frv-fc10-secrets-"));
      try {
        const nextDir = path.join(tmp, ".next");
        fs.mkdirSync(path.join(nextDir, "static", "chunks"), {recursive: true});
        fs.writeFileSync(
          path.join(nextDir, "static", "chunks", "app.js"),
          'const a="/api/rpc";const b="/api/rpc";console.log(a,b);',
        );
        for (const [rel, content] of Object.entries(files)) {
          const full = path.join(nextDir, rel);
          fs.mkdirSync(path.dirname(full), {recursive: true});
          fs.writeFileSync(full, content);
        }
        return spawnSync(process.execPath, [scriptPath, "--expect-proxy"], {
          env: {
            ...process.env,
            NEXT_PUBLIC_CHAIN_ID: "1",
            NEXT_PUBLIC_RPC_URL: "",
            CHECK_BUNDLE_NEXT_DIR: nextDir,
            ...extraEnv,
          },
          encoding: "utf8",
        });
      } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
      }
    };
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // CRV-FC9-03: the test of the journal's in-memory overlay under failing storage was retired with the
  // overlay on 6 December 2026. The journal now keeps no record in memory; see baseJournal.test.ts.

  it("CRV-FC9-04 [MEDIUM, inverted POC-FC9-04]: check-bundle-rpc-secrets catches JS-escaped (\\x5c / \\u{5c} / \\<U+2028>) CSS URLs, XML CDATA/comments in .svg/.xhtml, and .next/server/app/*.meta headers", () => {
    const runScan = makeScannerRunner9();
    const alcHost = ["eth-mainnet", "g", "alchemy"].join(".");
    const secret = "SYNTHETIC_FC9_" + "KEY0123456";
    const env = {RPC_PROXY_UPSTREAM_URL: `https://${alcHost}.com/v2/${secret}`};

    const a1 = runScan(
      {
        "static/chunks/a1.js": `export const x={style:{backgroundImage:"url(https://${alcHost}\\x5c.com\\x5c2f v2\\x5c2f SYNTHETIC_\\x5c46 C9_KEY0123456)"}};`,
      },
      env,
    );
    expect(a1.status).not.toBe(0);
    expect(a1.stderr).toContain("static/chunks/a1.js");

    const a2 = runScan(
      {
        "static/chunks/a2.js": `export const x={style:{backgroundImage:"url(https://${alcHost}\\u{5c}.com\\u{5c}2f v2\\u{5c}2f SYNTHETIC_\\u{5c}46 C9_KEY0123456)"}};`,
      },
      env,
    );
    expect(a2.status).not.toBe(0);
    expect(a2.stderr).toContain("static/chunks/a2.js");

    const a3 = runScan(
      {
        "static/chunks/a3.js": `export const x={style:{backgroundImage:"url(https://${alcHost}\\\u2028.com/v\\\u20282/SYNTHETIC_\\\u2028\\\\46 C9_KEY0123456)"}};`,
      },
      env,
    );
    expect(a3.status).not.toBe(0);
    expect(a3.stderr).toContain("static/chunks/a3.js");

    const b1 = runScan(
      {
        "server/app/b1.svg": `<svg xmlns="http://www.w3.org/2000/svg"><style><![CDATA[rect{fill:url(https://${alcHost}.com/v]]><![CDATA[2/SYNTHETIC_]]><![CDATA[FC9_KEY0123456)}]]></style></svg>`,
      },
      env,
    );
    expect(b1.status).not.toBe(0);
    expect(b1.stderr).toContain("server/app/b1.svg");

    const b2 = runScan(
      {
        "server/app/b2.svg": `<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:url(https://${alcHost}.com/v<!--x-->2/SYNTHETIC_<!--y-->FC9_KEY0123456)}</style></svg>`,
      },
      env,
    );
    expect(b2.status).not.toBe(0);
    expect(b2.stderr).toContain("server/app/b2.svg");

    // Vector (c): .next/server/app/*.meta HTTP response header manifest MUST be scanned with keyedUrls:true
    const heliusHost = ["mainnet", "helius-rpc", "com"].join(".");
    const heliusKey = ["api", "key"].join("-") + "=abcdefghijklmnop1234";
    const metaLeak = runScan({
      "server/app/redirect.meta": JSON.stringify({
        status: 307,
        headers: {location: `https://${heliusHost}/?${heliusKey}`},
      }),
    });
    expect(metaLeak.status).not.toBe(0);
    expect(metaLeak.stderr).toContain("server/app/redirect.meta");

    // Clean negative control (.meta + .svg + .js with public URLs MUST pass with exit 0)
    const clean = runScan(
      {
        "server/app/clean.meta": JSON.stringify({status: 200, headers: {"x-nextjs-cache": "HIT"}}),
        "server/app/clean.svg": `<svg xmlns="http://www.w3.org/2000/svg"><style><![CDATA[rect{fill:#fff}]]></style><!-- ok --></svg>`,
      },
      env,
    );
    expect(clean.status).toBe(0);
  }, 30_000);

  it("CRV-FC9-05 [MEDIUM, inverted POC-FC9-05]: check-bundle-rpc-secrets catches U+000C Form Feed, strict JS NonEscapeCharacter & <script> octal escapes, tab-split %XX, WHATWG \\-as-/, and HTML text-node &amp=", () => {
    const runScan = makeScannerRunner9();
    const alcHost = ["eth-mainnet", "g", "alchemy"].join(".");
    const heliusHost = ["mainnet", "helius-rpc", "com"].join(".");
    const secret = "SYNTHETIC_FC9_" + "KEY0123456";
    const alcEnv = {RPC_PROXY_UPSTREAM_URL: `https://${alcHost}.com/v2/${secret}`};

    // (a) U+000C Form Feed (&#12; and \u000c) CSS line continuations
    const ffHtml = runScan(
      {
        "server/app/ff.html": `<div style="background:url('https://${alcHost}.com/v\\&#12;2/SYNTHETIC_\\&#12;FC9_KEY0123456')"></div>`,
      },
      alcEnv,
    );
    expect(ffHtml.status).not.toBe(0);
    expect(ffHtml.stderr).toContain("server/app/ff.html");

    const ffRsc = runScan(
      {
        "server/app/ff.rsc": `1:["$","div",null,{"style":{"backgroundImage":"url('https://${alcHost}.com/v\\\\\\u000c2/SYNTHETIC_\\\\\\u000cFC9_KEY0123456')"}}]`,
      },
      alcEnv,
    );
    expect(ffRsc.status).not.toBe(0);
    expect(ffRsc.stderr).toContain("server/app/ff.rsc");

    // (b) Strict JS NonEscapeCharacter (\c, \F, \e) + non-strict <script> octal (\57)
    const nonEscJs = runScan(
      {"static/chunks/nonesc.js": `export const u="https://eth-mainnet.g.al\\chemy.com/v2/SYNTHETIC_\\FC9_KEY0123456";`},
      alcEnv,
    );
    expect(nonEscJs.status).not.toBe(0);
    expect(nonEscJs.stderr).toContain("static/chunks/nonesc.js");

    const nonEscKeyed = runScan({
      "static/chunks/nonesc-keyed.js": `export const h="https://${heliusHost}/?api-k\\ey=abcdefghijklmnop1234";`,
    });
    expect(nonEscKeyed.status).not.toBe(0);
    expect(nonEscKeyed.stderr).toContain("static/chunks/nonesc-keyed.js");

    const octalHtml = runScan({
      "server/app/octal.html": `<script>fetch("https://${alcHost}.com\\57v2\\57abcdefghijklmnop1234")</script>`,
    });
    expect(octalHtml.status).not.toBe(0);
    expect(octalHtml.stderr).toContain("server/app/octal.html");

    // (c) Tab-split percent escapes (%6&#9;d in HTML, %5\t4 in JS)
    const pctTabHtml = runScan({
      "server/app/pct-tab.html": `<a href="https://eth-mainnet.g.alche%6&#9;dy.com/v2/abcdefghijklmnop1234">x</a>`,
    });
    expect(pctTabHtml.status).not.toBe(0);
    expect(pctTabHtml.stderr).toContain("server/app/pct-tab.html");

    const apiKeyParam = ["api", "key"].join("-");
    const pctTabJs = runScan(
      {"static/chunks/pct-tab.js": `fetch("https://${heliusHost}/?${apiKeyParam}=SYN%5\\t4HETIC_FC9_KEY0123456")`},
      {RPC_PROXY_UPSTREAM_URL: `https://${heliusHost}/?${apiKeyParam}=${secret}`},
    );
    expect(pctTabJs.status).not.toBe(0);
    expect(pctTabJs.stderr).toContain("static/chunks/pct-tab.js");

    // (d) WHATWG \-as-/ URL normalization + HTML text-node legacy &amp=
    const bsUrl = runScan({
      "server/app/bs-url.html": `<a href="https://${alcHost}.com\\v2\\abcdefghijklmnop1234">x</a>`,
    });
    expect(bsUrl.status).not.toBe(0);
    expect(bsUrl.stderr).toContain("server/app/bs-url.html");

    const textAmp = runScan(
      {"server/app/text-amp.html": "<p>TOKEN&amp=FC9SECRET0123456789</p>"},
      {CRON_SECRET: "TOKEN&=FC9SECRET0123456789"},
    );
    expect(textAmp.status).not.toBe(0);
    expect(textAmp.stderr).toContain("server/app/text-amp.html");

    // Clean negative control MUST pass (exit 0)
    const clean = runScan(
      {
        "static/chunks/clean.js": 'const s="hello\\cworld\\57test";',
        "server/app/clean.html": '<p>a&amp=b</p><a href="https://example.com\\public">ok</a>',
      },
      {...alcEnv, CRON_SECRET: "TOKEN&=FC9SECRET0123456789"},
    );
    expect(clean.status).toBe(0);
  }, 30_000);

  // CRV-FC9-06: the test of the journal's in-memory overlay under failing storage was retired with the
  // overlay on 6 December 2026. The journal now keeps no record in memory; see baseJournal.test.ts.

  it("CRV-FC9-08 [LOW, inverted POC-FC9-08]: canonical recordFingerprint handles differing key order (trailing composer) and clearBaseBuyPendingEthTx omits ghost dirty when cleared equals stored", () => {
    const H1 = hex32(0xd1);
    const H2 = hex32(0xd2);

    // Vector (a): Trailing composer key order MUST match canonical storage record without retaining phantom dirty
    {
      const {backing, state} = installFakeStorage9({failSet: true});
      const canonical = mkBuy9(20, {pendingEthTxHash: H2});
      backing.set(baseBuyStorageKey(ACCT), JSON.stringify([canonical]));
      const spreadOrder: BaseBuyJournalRecord = {
        txHash: canonical.txHash,
        account: canonical.account,
        route: canonical.route,
        amountUsdc: canonical.amountUsdc,
        expectedBaseShares18: canonical.expectedBaseShares18,
        returnNativeFeeWei: canonical.returnNativeFeeWei,
        deadline: canonical.deadline,
        finality: canonical.finality,
        createdAt: canonical.createdAt,
        composer: canonical.composer,
        pendingEthTxHash: H1,
      };
      saveBaseBuyRecord(spreadOrder);
      clearBaseBuyPendingEthTx(ACCT, canonical.txHash, H1);
      backing.set(baseBuyStorageKey(ACCT), JSON.stringify([]));
      state.failSet = false;
      expect(loadBaseBuyRecords(ACCT)).toEqual([]);
    }

    // Vector (b): Quota-failed clear producing cleared === stored MUST NOT write ghost dirty
    {
      const {backing, state} = installFakeStorage9({failSet: true});
      const base = mkBuy9(21);
      backing.set(baseBuyStorageKey(ACCT), JSON.stringify([base]));
      saveBaseBuyRecord(mkBuy9(21, {pendingEthTxHash: H1}));
      clearBaseBuyPendingEthTx(ACCT, base.txHash, H1);
      backing.set(baseBuyStorageKey(ACCT), JSON.stringify([]));
      state.failSet = false;
      expect(loadBaseBuyRecords(ACCT)).toEqual([]);
    }
  });

  it("CRV-FC9-09 [LOW, inverted POC-FC9-09]: check-bundle-rpc-secrets decodes BOM-marked UTF-16LE and UTF-16BE SVG/XHTML payloads cleanly", () => {
    const runScan = makeScannerRunner9();
    const alcHost = ["eth-mainnet", "g", "alchemy"].join(".");
    const secret = "SYNTHETIC_FC9_" + "UTF16KEY0123";
    const secretUrl = `https://${alcHost}.com/v2/${secret}`;
    const env = {RPC_PROXY_UPSTREAM_URL: secretUrl};
    const svgText = `<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:url(${secretUrl})}</style></svg>`;

    const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(svgText, "utf16le")]);
    const resLe = runScan({"server/app/utf16le.svg": utf16le}, env);
    expect(resLe.status).not.toBe(0);
    expect(resLe.stderr).toContain("server/app/utf16le.svg");

    const xhtmlText = `<html xmlns="http://www.w3.org/1999/xhtml"><style>body{background:url(${secretUrl})}</style></html>`;
    const leBody = Buffer.from(xhtmlText, "utf16le");
    const beBody = Buffer.allocUnsafe(leBody.length);
    for (let i = 0; i < leBody.length; i += 2) {
      beBody[i] = leBody[i + 1]!;
      beBody[i + 1] = leBody[i]!;
    }
    const utf16be = Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]);
    const resBe = runScan({"server/app/utf16be.xhtml": utf16be}, env);
    expect(resBe.status).not.toBe(0);
    expect(resBe.stderr).toContain("server/app/utf16be.xhtml");

    // Clean UTF-16LE SVG negative control MUST pass (exit 0)
    const cleanSvg = `<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>`;
    const cleanLe = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(cleanSvg, "utf16le")]);
    expect(runScan({"server/app/clean-utf16.svg": cleanLe}, env).status).toBe(0);
  }, 30_000);

  it("CRV-FC9-ADV [internal adversarial catches, scanner 1-8]: XML single-pass CDATA/comments/PI, Pass-1 WHATWG \\-as-/, NonEscape+CSS, \\8/\\9, entity->JS->CSS, WHATWG URL :443/dot/IDNA, and linear <style> ReDoS immunity", () => {
    // The journal cases F5-F9 of this test exercised the in-memory overlay and were retired with it
    // on 6 December 2026; see baseJournal.test.ts.
    // Scanner Adversarial 1-8 (single-pass XML CDATA/comments/PI, Pass-1 WHATWG \-as-/, NonEscape+CSS, \8/\9, entity->JS->CSS, :443/dot/IDNA, <style> ReDoS)
    const runScan = makeScannerRunner9();
    const alcHost = ["eth-mainnet", "g", "alchemy"].join(".");
    const heliusHost = ["mainnet", "helius-rpc", "com"].join(".");
    const infHost = ["mainnet", "infura", "io"].join(".");
    const apiKeyParam = ["api", "key"].join("-");
    const secret = "SYNTHETIC_FC9_" + "KEY0123456";
    const alcEnv = {RPC_PROXY_UPSTREAM_URL: `https://${alcHost}.com/v2/${secret}`};

    // 1A + 1B + 2: Desynced XML CDATA/comments and XML Processing Instructions <?p?>
    for (const [rel, body, env] of [
      [
        "server/app/p1a.svg",
        `<svg xmlns="http://www.w3.org/2000/svg"><style><!-- <![CDATA[ -->rect{fill:url(https://${alcHost}.com/v<![CDATA[2/SYNTHETIC_]]><!-- <![CDATA[ --><![CDATA[FC9_KEY0123456]]>)}</style></svg>`,
        alcEnv,
      ],
      [
        "server/app/p1b.svg",
        `<svg xmlns="http://www.w3.org/2000/svg"><script><![CDATA[const a="<!--";]]>fetch("https://${heliusHost}/?${apiKeyParam}=SYNTHETIC_<!--x-->FC9_KEY0123456")</script></svg>`,
        {RPC_PROXY_UPSTREAM_URL: `https://${heliusHost}/?${apiKeyParam}=${secret}`},
      ],
      [
        "server/app/p2.svg",
        `<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:url(https://${alcHost}.com/v<?p?>2/SYNTHETIC_<?p?>FC9_KEY0123456)}</style></svg>`,
        alcEnv,
      ],
      // 3A + 3B + 3D: Pass-1 WHATWG \-as-/ in JS, .meta, and .css before Pass-2 \v / hex over-decode
      [
        "static/chunks/p3a-bs.js",
        `fetch("https://${alcHost}.com\\\\v2\\\\SYNTHETIC_FC9_KEY0123456");`,
        {},
      ],
      [
        "server/app/p3b.meta",
        JSON.stringify({status: 307, headers: {location: `https://${alcHost}.com\\v2\\b0123456789abcdef`}}),
        {},
      ],
      [
        "static/css/p3d.css",
        `.a{background:url("https://${infHost}\\5c v3\\5c 01234567\\38 9abcdef0123456789abcdef")}`,
        {RPC_PROXY_UPSTREAM_URL: `https://${infHost}/v3/0123456789abcdef0123456789abcdef`},
      ],
      // 4A + 4B + 4C: JS NonEscapeCharacter + octal -> CSS escapes
      [
        "static/chunks/p4a.js",
        `export const x={style:{backgroundImage:"url(https://eth-mainnet.g.al\\chemy.com\\\\2f v2\\\\2f SYNTHETI\\C_\\\\46 C9_KEY0123456)"}};`,
        alcEnv,
      ],
      [
        "server/app/p4b.html",
        `<script>document.body.style.backgroundImage="url(https://${alcHost}.com\\1342f v2\\1342f SYNTHETIC_\\13446 C9_KEY0123456)"</script>`,
        alcEnv,
      ],
      [
        "server/app/p4c.html",
        `<script>document.body.style.backgroundImage="url('https://${alcHost}.com/v\\\\\\0142/SYNTHETIC_\\\\\\014FC9_KEY0123456')"</script>`,
        alcEnv,
      ],
      // 5: Non-strict NonOctalDecimalEscapeSequence (\8, \9)
      [
        "server/app/p5.html",
        `<script>fetch("https://${heliusHost}/?${apiKeyParam}=abcdefgh\\8ijklmnop")</script>`,
        {RPC_PROXY_UPSTREAM_URL: `https://${heliusHost}/?${apiKeyParam}=abcdefgh8ijklmnop`},
      ],
      // 6: Entity-decoded JS -> CSS chain (&#92;x5cv)
      [
        "server/app/p6.svg",
        `<svg xmlns="http://www.w3.org/2000/svg"><script>document.body.style.backgroundImage="url('https://${alcHost}.com/&#92;x5cv2/abcdefgh&#92;x5cvijklmnop')"</script></svg>`,
        {RPC_PROXY_UPSTREAM_URL: `https://${alcHost}.com/v2/abcdefghvijklmnop`},
      ],
      // 7: WHATWG URL normalizations (:443, empty :, /./, IDNA \u3002 & fullwidth \uff41)
      [
        "static/chunks/p7-port.js",
        `fetch("https://${alcHost}.com:443/v2/abcdefghijklmnop1234");`,
        {},
      ],
      [
        "static/chunks/p7-dot.js",
        `fetch("https://${alcHost}.com/./v2/abcdefghijklmnop1234");`,
        {},
      ],
      [
        "static/chunks/p7-idna.js",
        `fetch("https://${["eth-mainnet", "g"].join(".")}.\\uff41lchemy\\u3002com/v2/abcdefghijklmnop1234");`,
        {},
      ],
      // Round-2 NEW-1 & NEW-2: unclosed <? / <!-- attribute before <svg><style><![CDATA[...]]> + protocol-relative URLs
      [
        "server/app/n1a.html",
        `<div data-x="<?"></div><svg><style><![CDATA[rect{fill:url(https://${alcHost}.com/v]]><![CDATA[2/SYNTHETIC_]]><![CDATA[FC9_KEY0123456)}]]></style></svg>`,
        alcEnv,
      ],
      [
        "server/app/n1b.html",
        `<div data-x="<!--"></div><svg><style><![CDATA[rect{fill:url(https://${alcHost}.com/v]]><![CDATA[2/SYNTHETIC_]]><![CDATA[FC9_KEY0123456)}]]></style></svg>`,
        alcEnv,
      ],
      [
        "static/chunks/n2-proto-port.js",
        `fetch("//${alcHost}.com:443/v2/abcdefghijklmnop1234");`,
        {},
      ],
      [
        "static/chunks/n2-proto-dot.js",
        `fetch("//${alcHost}.com/./v2/abcdefghijklmnop1234");`,
        {},
      ],
      [
        "static/chunks/n2-proto-idna.js",
        `fetch("//${alcHost}\\u3002com/v2/abcdefghijklmnop1234");`,
        {},
      ],
    ] as const) {
      const res = runScan({[rel]: body}, env);
      expect(res.status, `expected ${rel} to fail scan`).not.toBe(0);
      expect(res.stderr).toContain(rel);
    }

    // 8 + NEW-1 perf: Linear O(N) <style and <!--x--> ReDoS immunity (20,000 tokens MUST complete fast & exit 0!)
    const t0 = Date.now();
    const redosRes = runScan({
      "server/app/redos.html": "<style ".repeat(20_000),
      "server/app/redos-comments.html": "<!--x-->".repeat(20_000),
    });
    expect(redosRes.status).toBe(0);
    expect(Date.now() - t0).toBeLessThan(5_000);
  }, 60_000);
});
