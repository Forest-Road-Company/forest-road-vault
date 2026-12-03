import {describe, expect, it} from "vitest";
import {getAddress, keccak256, type Abi, type Address, type Hex} from "viem";
import {BASE_BRIDGE, buildCurveSwapCalldata} from "./baseBridge";
import {BSC_ASSETS} from "./bscBridge";
import {BSC_CURVE_MAINNET} from "./bscCurvePool";
import {bridgeJson, type BridgeHead, type BridgeReader} from "./bscBuyQuote";
import {
  CURVE_QUOTE_LIFETIME_MS,
  CurveQuoteUnavailable,
  assertCurveQuoteLive,
  assertCurveSwapQuote,
  parseCurveSwapQuote,
  prepareCurveSwapQuote,
  type CurvePoolDescriptor,
} from "./curvePoolQuote";

const ALICE = getAddress("0x9999999999999999999999999999999999999999");
const BASE_POOL = getAddress("0xe2E00C00909e0850BF2b0521379fDf394718D240");
const BASE_ADAPTER = getAddress("0xde6dDBFEbbEe79B5261A728d227ab3068fb21794");
const BASE_OFT = getAddress("0xf98B9A6d7E6F9E0d8C5A05A798A0f1a68c0f0f63");
const POOL_CODE: Hex = "0x6080604052aa";
const ADAPTER_CODE: Hex = "0x6080604052bb";
const NOW_MS = 1_796_130_000_000;
const NOW_SEC = BigInt(Math.floor(NOW_MS / 1000));
const RATE_18 = 1_046_955_000_000_000_000n; // $1.046955

const BASE_DESC: CurvePoolDescriptor = {
  chainId: 8453,
  pool: BASE_POOL,
  poolCodeHash: keccak256(POOL_CODE),
  adapter: BASE_ADAPTER,
  adapterCodeHash: keccak256(ADAPTER_CODE),
  stableToken: BASE_BRIDGE.baseUsdc,
  stableDecimals: 6,
  stableSymbol: "USDC",
  susdfrToken: BASE_OFT,
  susdfrDecimals: 18,
  stableIndex: 0,
  susdfrIndex: 1,
};

const BSC_DESC: CurvePoolDescriptor = {
  chainId: 56,
  pool: BSC_CURVE_MAINNET.pool,
  poolCodeHash: keccak256(POOL_CODE),
  adapter: BSC_CURVE_MAINNET.adapter,
  adapterCodeHash: keccak256(ADAPTER_CODE),
  stableToken: BSC_ASSETS.USDT.token,
  stableDecimals: 18,
  stableSymbol: "USDT",
  susdfrToken: BSC_CURVE_MAINNET.susdfr,
  susdfrDecimals: 18,
  stableIndex: 0,
  susdfrIndex: 1,
};

function makeCurveReader(
  desc: CurvePoolDescriptor,
  overrides: {
    rateTuple?: readonly [bigint, bigint, bigint, boolean, boolean];
    maxStaleness?: bigint;
    coin0?: Address;
    coin1?: Address;
    bal0?: bigint;
    bal1?: bigint;
    getDy?: bigint;
    poolCode?: Hex;
    adapterCode?: Hex;
    reorg?: boolean;
    blockTimestamp?: bigint;
    paused?: boolean;
    blocked?: boolean;
  } = {},
): BridgeReader {
  let blockCalls = 0;
  const ts = overrides.blockTimestamp ?? NOW_SEC - 5n;
  const bal0 = overrides.bal0 ?? (desc.stableDecimals === 6 ? 1_000_000_000n : 1_000n * 10n ** 18n);
  const bal1 = overrides.bal1 ?? 955n * 10n ** 18n;
  return {
    chainId: desc.chainId,
    async block(num?: bigint): Promise<BridgeHead> {
      blockCalls++;
      const hash = overrides.reorg && blockCalls > 1 ? (`0x${"22".repeat(32)}` as Hex) : (`0x${"11".repeat(32)}` as Hex);
      return {number: num ?? (desc.chainId === 8453 ? 64_000_000n : 133_000_000n), hash, timestamp: ts};
    },
    async code(address: Address): Promise<Hex | undefined> {
      if (address.toLowerCase() === desc.pool.toLowerCase()) return overrides.poolCode ?? POOL_CODE;
      if (address.toLowerCase() === desc.adapter.toLowerCase()) return overrides.adapterCode ?? ADAPTER_CODE;
      return "0x";
    },
    async read<T>(_at: Address, _abi: Abi, name: string, args: readonly unknown[]): Promise<T> {
      if (name === "rateStatus") {
        return (overrides.rateTuple ?? [RATE_18, ts - 120n, ts - 100n, true, false]) as unknown as T;
      }
      if (name === "maxStaleness") return (overrides.maxStaleness ?? 129_600n) as unknown as T;
      if (name === "coins") {
        const idx = args[0] as bigint;
        if (idx === 0n) return (overrides.coin0 ?? desc.stableToken) as unknown as T;
        return (overrides.coin1 ?? desc.susdfrToken) as unknown as T;
      }
      if (name === "balances") {
        const idx = args[0] as bigint;
        return (idx === 0n ? bal0 : bal1) as unknown as T;
      }
      if (name === "stored_rates") {
        const stableUnit = 10n ** BigInt(36 - desc.stableDecimals);
        const ratePrice = overrides.rateTuple ? overrides.rateTuple[0] : RATE_18;
        const rates: [bigint, bigint] = [0n, 0n];
        rates[desc.stableIndex] = stableUnit;
        rates[desc.susdfrIndex] = ratePrice;
        return rates as unknown as T;
      }
      if (name === "fee") return 4_000_000n as unknown as T; // 4 bps
      if (name === "paused") return Boolean(overrides.paused) as unknown as T;
      if (name === "isBlocked") return Boolean(overrides.blocked) as unknown as T;
      if (name === "get_dy") {
        if (overrides.getDy !== undefined) return overrides.getDy as unknown as T;
        const i = args[0] as bigint;
        const dx = args[2] as bigint;
        if (i === 0n) {
          // buy sUSDfr with stable
          const dx18 = desc.stableDecimals === 6 ? dx * 10n ** 12n : dx;
          return (((dx18 * 10n ** 18n) / RATE_18) * 9_996n) / 10_000n as unknown as T;
        }
        // sell sUSDfr for stable
        const out18 = (((dx * RATE_18) / 10n ** 18n) * 9_996n) / 10_000n;
        return (desc.stableDecimals === 6 ? out18 / 10n ** 12n : out18) as unknown as T;
      }
      throw new Error(`Unexpected read ${name}`);
    },
  };
}

describe("curvePoolQuote (Base & BSC shared Curve StableSwap-NG quote engine)", () => {
  it("prepares verified buy quote on Base (6-dec USDC -> 18-dec sUSDfr) and sell quote on BSC (18-dec sUSDfr -> 18-dec USDT)", async () => {
    const baseQuote = await prepareCurveSwapQuote(
      BASE_DESC,
      {account: ALICE, direction: "buy", amountIn: 100_000_000n, slippageBps: 50n},
      makeCurveReader(BASE_DESC),
      () => NOW_MS,
    );
    expect(baseQuote.chainId).toBe(8453);
    expect(baseQuote.tokenInSymbol).toBe("USDC");
    expect(baseQuote.tokenOutSymbol).toBe("sUSDfr");
    expect(baseQuote.oracleRate18).toBe(RATE_18);
    expect(baseQuote.poolFeeBps).toBe(4);
    expect(baseQuote.depthUtilizationBps).toBeGreaterThan(900);
    expect(baseQuote.depthUtilizationBps).toBeLessThan(1_100);
    expect(baseQuote.priceImpactBps).toBe(-4);

    // Round-trip browser parsing & calldata verification
    const parsedBase = parseCurveSwapQuote(
      JSON.parse(bridgeJson(baseQuote)),
      BASE_DESC,
      {account: ALICE, direction: "buy", amountIn: 100_000_000n, slippageBps: 50n},
      NOW_MS,
      NOW_MS + 1000,
    );
    expect(parsedBase.calldata).toBe(baseQuote.calldata);

    const bscSell = await prepareCurveSwapQuote(
      BSC_DESC,
      {account: ALICE, direction: "sell", amountIn: 50n * 10n ** 18n, slippageBps: 50n},
      makeCurveReader(BSC_DESC),
      () => NOW_MS,
    );
    expect(bscSell.chainId).toBe(56);
    expect(bscSell.i).toBe(1);
    expect(bscSell.j).toBe(0);
    expect(bscSell.tokenInSymbol).toBe("sUSDfr");
    expect(bscSell.tokenOutSymbol).toBe("USDT");
    expect(bscSell.expectedOut).toBeGreaterThan(52n * 10n ** 18n);
  });

  it("fails closed on guardian-frozen, source-frozen, stale, uninitialised, code-hash drift, coin mismatch, reorg, and insufficient depth", async () => {
    await expect(
      prepareCurveSwapQuote(
        BASE_DESC,
        {account: ALICE, direction: "buy", amountIn: 10_000_000n, slippageBps: 50n},
        makeCurveReader(BASE_DESC, {rateTuple: [RATE_18, NOW_SEC - 100n, NOW_SEC - 90n, true, true]}),
        () => NOW_MS,
      ),
    ).rejects.toThrow(/paused by guardian/);

    await expect(
      prepareCurveSwapQuote(
        BASE_DESC,
        {account: ALICE, direction: "buy", amountIn: 10_000_000n, slippageBps: 50n},
        makeCurveReader(BASE_DESC, {rateTuple: [RATE_18, NOW_SEC - 100n, NOW_SEC - 90n, false, false]}),
        () => NOW_MS,
      ),
    ).rejects.toThrow(/source-frozen/);

    await expect(
      prepareCurveSwapQuote(
        BASE_DESC,
        {account: ALICE, direction: "buy", amountIn: 10_000_000n, slippageBps: 50n},
        makeCurveReader(BASE_DESC, {rateTuple: [RATE_18, NOW_SEC - 200_000n, NOW_SEC - 100n, true, false]}),
        () => NOW_MS,
      ),
    ).rejects.toThrow(/stale/);

    await expect(
      prepareCurveSwapQuote(
        BASE_DESC,
        {account: ALICE, direction: "buy", amountIn: 10_000_000n, slippageBps: 50n},
        makeCurveReader(BASE_DESC, {poolCode: "0xdeadbeef"}),
        () => NOW_MS,
      ),
    ).rejects.toThrow(/runtime identity changed/);

    await expect(
      prepareCurveSwapQuote(
        BASE_DESC,
        {account: ALICE, direction: "buy", amountIn: 10_000_000n, slippageBps: 50n},
        makeCurveReader(BASE_DESC, {coin0: ALICE}),
        () => NOW_MS,
      ),
    ).rejects.toThrow(/coin wiring/);

    await expect(
      prepareCurveSwapQuote(
        BASE_DESC,
        {account: ALICE, direction: "buy", amountIn: 10_000_000n, slippageBps: 50n},
        makeCurveReader(BASE_DESC, {getDy: 1_000n * 10n ** 18n, bal1: 955n * 10n ** 18n}),
        () => NOW_MS,
      ),
    ).rejects.toThrow(/exceeds available local Curve pool liquidity/);

    await expect(
      prepareCurveSwapQuote(
        BASE_DESC,
        {account: ALICE, direction: "buy", amountIn: 10_000_000n, slippageBps: 50n},
        makeCurveReader(BASE_DESC, {reorg: true}),
        () => NOW_MS,
      ),
    ).rejects.toThrow(/block changed/);

    await expect(
      prepareCurveSwapQuote(
        BASE_DESC,
        {account: ALICE, direction: "buy", amountIn: 10_000_000n, slippageBps: 50n},
        makeCurveReader(BASE_DESC, {paused: true}),
        () => NOW_MS,
      ),
    ).rejects.toThrow(/currently paused/);

    await expect(
      prepareCurveSwapQuote(
        BASE_DESC,
        {account: ALICE, direction: "buy", amountIn: 10_000_000n, slippageBps: 50n},
        makeCurveReader(BASE_DESC, {blocked: true}),
        () => NOW_MS,
      ),
    ).rejects.toThrow(/restricted from transferring/);
  });

  it("refuses tampered calldata, tampered minOut, and expired browser-clock validUntil", async () => {
    const q = await prepareCurveSwapQuote(
      BASE_DESC,
      {account: ALICE, direction: "buy", amountIn: 50_000_000n, slippageBps: 50n},
      makeCurveReader(BASE_DESC),
      () => NOW_MS,
    );
    const evilCall = buildCurveSwapCalldata({
      pool: BASE_DESC.pool,
      i: 0,
      j: 1,
      dx: 50_000_000n,
      minDy: q.minOut,
      receiver: getAddress("0x1111111111111111111111111111111111111111"),
    });
    expect(() =>
      assertCurveSwapQuote({...q, calldata: evilCall.data}, BASE_DESC, {account: ALICE, direction: "buy", amountIn: 50_000_000n, slippageBps: 50n}),
    ).toThrow(CurveQuoteUnavailable);

    expect(() =>
      assertCurveSwapQuote({...q, minOut: 1n}, BASE_DESC, {account: ALICE, direction: "buy", amountIn: 50_000_000n, slippageBps: 50n}),
    ).toThrow(/slippage bound/);

    expect(() => assertCurveQuoteLive(NOW_MS + CURVE_QUOTE_LIFETIME_MS, NOW_MS + CURVE_QUOTE_LIFETIME_MS)).toThrow(/expired/);
  });
});
