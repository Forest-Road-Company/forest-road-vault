/**
 * Shared Base & BNB Chain Curve StableSwap-NG Asset Type 1 quote preparation and browser verification.
 * Fail-closed on stale/frozen rate feeds, mismatched coins, changed code hashes, and slippage bounds.
 */
import {decodeFunctionResult, keccak256, type Address, type Hex} from "viem";
import {
  BASE_BRIDGE,
  BASE_MAINNET_PIN,
  CURVE_RATE_ADAPTER_ABI,
  CURVE_STABLESWAP_NG_ABI,
  baseAddress,
  baseUint,
  buildCurveSwapCalldata,
  curveMinOut,
  evaluateCurveRateHealth,
} from "./baseBridge";
import {BSC_ASSETS} from "./bscBridge";
import type {BridgeHead, BridgeReader} from "./bscBuyQuote";
import {
  computeDepthUtilizationBps,
  computePriceImpactBps,
  isValidSharePriceUsd18,
  normalizeTo18,
  sharesToUsd18,
} from "./chainSmartRouter";

export const CURVE_QUOTE_LIFETIME_MS = 30_000;

const CURVE_TOKEN_GUARD_ABI = [
  {type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{name: "", type: "bool"}]},
  {type: "function", name: "isBlocked", stateMutability: "view", inputs: [{name: "account", type: "address"}], outputs: [{name: "", type: "bool"}]},
] as const;

export type CurvePoolDescriptor = {
  chainId: 8453 | 56;
  pool: Address;
  poolCodeHash?: Hex;
  adapter: Address;
  adapterCodeHash?: Hex;
  stableToken: Address;
  stableDecimals: number;
  stableSymbol: string;
  susdfrToken: Address;
  susdfrDecimals: 18;
  stableIndex: 0 | 1;
  susdfrIndex: 0 | 1;
};

export type CurveSwapQuoteInput = {
  account: Address;
  direction: "buy" | "sell";
  amountIn: bigint;
  slippageBps: bigint;
};

export type CurveSwapQuote = {
  version: 1;
  chainId: 8453 | 56;
  direction: "buy" | "sell";
  account: Address;
  pool: Address;
  adapter: Address;
  tokenIn: Address;
  tokenOut: Address;
  tokenInDecimals: number;
  tokenOutDecimals: number;
  tokenInSymbol: string;
  tokenOutSymbol: string;
  i: 0 | 1;
  j: 0 | 1;
  amountIn: bigint;
  expectedOut: bigint;
  minOut: bigint;
  slippageBps: bigint;
  /** Live 18-decimal USD NAV per sUSDfr from SUSDfrCurveRateAdapter.rateStatus(). */
  oracleRate18: bigint;
  /** Pool balances in native coin units at quote block. */
  poolInBalance: bigint;
  poolOutBalance: bigint;
  /** Output-side pool liquidity valued in 18-decimal USD. */
  poolOutLiquidityUsd18: bigint;
  /** Curve pool fee in bps (e.g. 4 for 4 bps). */
  poolFeeBps: number;
  /** Signed price impact in bps relative to oracle NAV (negative = worse than NAV). */
  priceImpactBps: number | null;
  /** Percentage of pool output balance consumed by this swap, in bps (0..10000). */
  depthUtilizationBps: number | null;
  calldata: Hex;
  block: BridgeHead;
  createdAt: number;
  expiresAt: number;
  /** Browser-clock liveness deadline (`requestedAt + CURVE_QUOTE_LIFETIME_MS`). Never sent by server. */
  validUntil?: number;
};

export class CurveQuoteUnavailable extends Error {}

function requireThat(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new CurveQuoteUnavailable(msg);
}

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function assertCurveQuoteLive(validUntil: number | undefined, now: number): void {
  requireThat(
    typeof validUntil === "number" && Number.isSafeInteger(validUntil) && Number.isSafeInteger(now) && now < validUntil,
    "The Curve swap quote expired. Refresh and review it again.",
  );
}

/** Verifies simulated `exchange(i, j, dx, min_dy, receiver)` return data decodes to `dy >= minOut`. */
export function assertCurveExchangeResult(result: Hex, minOut: bigint): void {
  let dy: bigint;
  try {
    dy = decodeFunctionResult({
      abi: CURVE_STABLESWAP_NG_ABI,
      functionName: "exchange",
      data: result,
    }) as bigint;
  } catch {
    throw new CurveQuoteUnavailable("Curve swap simulation returned an unreadable result. Refresh the quote.");
  }
  requireThat(typeof dy === "bigint" && dy >= minOut, "Simulated Curve swap output fell below your slippage floor.");
}

export type ExpectedCurvePool = {
  chainId: 8453 | 56;
  pool: Address;
  adapter: Address;
  stableToken: Address;
  susdfrToken: Address;
  stableIndex: 0 | 1;
  susdfrIndex: 0 | 1;
  stableDecimals?: number;
  susdfrDecimals?: 18;
  stableSymbol?: string;
};

function expectedCurveMetadata(expected: ExpectedCurvePool): {
  stableDecimals: number;
  susdfrDecimals: 18;
  stableSymbol: string;
  susdfrSymbol: "sUSDfr";
} {
  if (expected.chainId === 8453) {
    requireThat(same(expected.stableToken, BASE_BRIDGE.baseUsdc), "Unexpected Base Curve stablecoin token.");
    const stableDecimals = expected.stableDecimals ?? BASE_BRIDGE.usdcDecimals;
    const stableSymbol = expected.stableSymbol ?? "USDC";
    requireThat(stableDecimals === BASE_BRIDGE.usdcDecimals && stableSymbol === "USDC", "Invalid Base Curve token metadata.");
    return {stableDecimals, susdfrDecimals: 18, stableSymbol, susdfrSymbol: "sUSDfr"};
  }
  const isUsdc = same(expected.stableToken, BSC_ASSETS.USDC.token);
  const isUsdt = same(expected.stableToken, BSC_ASSETS.USDT.token);
  requireThat(isUsdc || isUsdt, "Unexpected BNB Chain Curve stablecoin token.");
  const canonicalSymbol = isUsdc ? "USDC" : "USDT";
  const stableDecimals = expected.stableDecimals ?? 18;
  const stableSymbol = expected.stableSymbol ?? canonicalSymbol;
  requireThat(stableDecimals === 18 && stableSymbol === canonicalSymbol, "Invalid BNB Chain Curve token metadata.");
  return {stableDecimals, susdfrDecimals: 18, stableSymbol, susdfrSymbol: "sUSDfr"};
}

const CURVE_ZERO_BLOCK_HASH = /^0x0{64}$/;
const CURVE_MIN_MAINNET_BLOCK: Record<8453 | 56, bigint> = {
  8453: BigInt(BASE_MAINNET_PIN.baseStartBlock),
  56: 132_616_430n,
};

/** Browser-side re-verification of every quote field, block freshness, and exact `exchange(i, j, dx, min_dy, receiver)` calldata. */
export function assertCurveSwapQuote(
  q: CurveSwapQuote,
  expected: ExpectedCurvePool,
  input: CurveSwapQuoteInput,
  timing?: {requestedAt?: number; now?: number},
): void {
  const meta = expectedCurveMetadata(expected);
  const expectedI = input.direction === "buy" ? expected.stableIndex : expected.susdfrIndex;
  const expectedJ = input.direction === "buy" ? expected.susdfrIndex : expected.stableIndex;
  const expectedIn = input.direction === "buy" ? expected.stableToken : expected.susdfrToken;
  const expectedOut = input.direction === "buy" ? expected.susdfrToken : expected.stableToken;
  const expectedInDecimals = input.direction === "buy" ? meta.stableDecimals : meta.susdfrDecimals;
  const expectedOutDecimals = input.direction === "buy" ? meta.susdfrDecimals : meta.stableDecimals;
  const expectedInSymbol = input.direction === "buy" ? meta.stableSymbol : meta.susdfrSymbol;
  const expectedOutSymbol = input.direction === "buy" ? meta.susdfrSymbol : meta.stableSymbol;
  requireThat(
    Number.isSafeInteger(q.createdAt) &&
      Number.isSafeInteger(q.expiresAt) &&
      q.expiresAt - q.createdAt === CURVE_QUOTE_LIFETIME_MS,
    "The Curve swap quote expired. Refresh and review it again.",
  );
  // CRV-FC2-08: enforce non-zero block hash, pinned mainnet start-block floor, and real-time block-timestamp window.
  requireThat(
    typeof q.block.hash === "string" &&
      /^0x[0-9a-fA-F]{64}$/.test(q.block.hash) &&
      !CURVE_ZERO_BLOCK_HASH.test(q.block.hash),
    "The Curve swap quote block hash is invalid.",
  );
  requireThat(
    q.block.number >= CURVE_MIN_MAINNET_BLOCK[expected.chainId],
    "The Curve swap quote block precedes the verified deployment start block.",
  );
  const anchorFromValidUntil =
    typeof q.validUntil === "number" && Number.isSafeInteger(q.validUntil)
      ? q.validUntil - CURVE_QUOTE_LIFETIME_MS
      : undefined;
  const minAnchorMs = timing?.requestedAt ?? anchorFromValidUntil ?? q.createdAt;
  const maxAnchorMs = timing?.now ?? (anchorFromValidUntil !== undefined ? q.validUntil! : q.createdAt);
  requireThat(
    Number.isSafeInteger(minAnchorMs) && Number.isSafeInteger(maxAnchorMs) && maxAnchorMs >= minAnchorMs,
    "The Curve swap quote clock bounds are invalid.",
  );
  const minBlockSec = BigInt(Math.floor(minAnchorMs / 1000) - 180);
  const maxBlockSec = BigInt(Math.floor(maxAnchorMs / 1000) + 60);
  requireThat(
    q.block.timestamp >= minBlockSec && q.block.timestamp <= maxBlockSec,
    "The Curve swap quote block timestamp is outside acceptable real-time bounds.",
  );
  requireThat(
    q.version === 1 &&
      q.chainId === expected.chainId &&
      q.direction === input.direction &&
      same(q.account, input.account) &&
      same(q.pool, expected.pool) &&
      same(q.adapter, expected.adapter) &&
      same(q.tokenIn, expectedIn) &&
      same(q.tokenOut, expectedOut) &&
      q.tokenInDecimals === expectedInDecimals &&
      q.tokenOutDecimals === expectedOutDecimals &&
      q.tokenInSymbol === expectedInSymbol &&
      q.tokenOutSymbol === expectedOutSymbol &&
      q.i === expectedI &&
      q.j === expectedJ &&
      q.amountIn === input.amountIn &&
      q.slippageBps === input.slippageBps &&
      q.expectedOut > 0n &&
      isValidSharePriceUsd18(q.oracleRate18),
    "The Curve swap quote no longer matches the selected pool or amount. Refresh the quote.",
  );
  const recomputedMin = curveMinOut(q.expectedOut, input.slippageBps);
  requireThat(q.minOut === recomputedMin, "The Curve swap slippage bound changed.");
  // CRV-FC-04: Locally recompute & verify Curve liquidity/impact/depth risk metrics instead of trusting wire display fields.
  requireThat(
    q.poolOutBalance > 0n && q.expectedOut < q.poolOutBalance,
    "The Curve quote pool output balance is insufficient for this swap.",
  );
  requireThat(
    typeof q.poolFeeBps === "number" && Number.isFinite(q.poolFeeBps) && q.poolFeeBps >= 0 && q.poolFeeBps <= 100,
    "The Curve pool fee is outside valid bounds.",
  );
  const fairUsd18 =
    input.direction === "buy"
      ? normalizeTo18(input.amountIn, meta.stableDecimals)
      : sharesToUsd18(input.amountIn, q.oracleRate18);
  const actualUsd18 =
    input.direction === "buy"
      ? sharesToUsd18(q.expectedOut, q.oracleRate18)
      : normalizeTo18(q.expectedOut, meta.stableDecimals);
  const expectedPoolOutLiquidityUsd18 =
    input.direction === "buy"
      ? sharesToUsd18(q.poolOutBalance, q.oracleRate18)
      : normalizeTo18(q.poolOutBalance, meta.stableDecimals);
  const expectedPriceImpactBps = computePriceImpactBps(actualUsd18, fairUsd18);
  const expectedDepthUtilizationBps = computeDepthUtilizationBps(q.expectedOut, q.poolOutBalance);
  // CRV-FC3-05: A live StableSwap pool cannot offer >+20% positive arbitrage over oracle NAV;
  // reject spoofed upward `oracleRate18` even inside the static NAV corridor.
  requireThat(
    expectedPriceImpactBps !== null && expectedPriceImpactBps <= 2_000,
    "The Curve swap quote oracle rate disagrees with the pool execution price.",
  );
  requireThat(
    q.poolOutLiquidityUsd18 === expectedPoolOutLiquidityUsd18 &&
      q.priceImpactBps === expectedPriceImpactBps &&
      q.depthUtilizationBps === expectedDepthUtilizationBps,
    "The Curve swap quote risk metrics do not match verified pool balances and oracle rate.",
  );
  const rebuilt = buildCurveSwapCalldata({
    pool: expected.pool,
    i: expectedI,
    j: expectedJ,
    dx: input.amountIn,
    minDy: recomputedMin,
    receiver: input.account,
  });
  requireThat(rebuilt.data.toLowerCase() === q.calldata.toLowerCase(), "The prepared Curve swap transaction does not match the reviewed quote.");
}

/** Server-side fail-closed Curve StableSwap-NG quote builder for Base or BNB Chain. */
export async function prepareCurveSwapQuote(
  desc: CurvePoolDescriptor,
  input: CurveSwapQuoteInput,
  reader: BridgeReader,
  clock = Date.now,
): Promise<CurveSwapQuote> {
  requireThat(reader.chainId === desc.chainId, "Wrong Curve quote network.");
  requireThat(input.amountIn > 0n, "Enter an amount greater than zero.");
  requireThat(input.slippageBps >= 5n && input.slippageBps <= 300n, "Slippage must be between 0.05% and 3%.");

  const started = clock();
  const head = await reader.block();
  requireThat(
    head.number > 0n &&
      head.timestamp * 1000n <= BigInt(started + 15_000) &&
      head.timestamp * 1000n >= BigInt(started - 90_000),
    "The Curve network head is stale or in the future.",
  );

  // Verify pinned runtime code hashes when configured.
  if (desc.poolCodeHash || desc.adapterCodeHash) {
    const [poolCode, adapterCode] = await Promise.all([
      desc.poolCodeHash ? reader.code(desc.pool, head.number) : Promise.resolve(undefined),
      desc.adapterCodeHash ? reader.code(desc.adapter, head.number) : Promise.resolve(undefined),
    ]);
    if (desc.poolCodeHash) {
      requireThat(
        poolCode && poolCode !== "0x" && same(keccak256(poolCode), desc.poolCodeHash),
        "Curve pool runtime identity changed.",
      );
    }
    if (desc.adapterCodeHash) {
      requireThat(
        adapterCode && adapterCode !== "0x" && same(keccak256(adapterCode), desc.adapterCodeHash),
        "Curve rate adapter runtime identity changed.",
      );
    }
  }

  const [rateTuple, maxStaleness, coin0, coin1, bal0, bal1, poolFee, storedRates, tokenPaused, accountBlocked] = await Promise.all([
    reader.read<readonly [bigint, bigint, bigint, boolean, boolean]>(desc.adapter, CURVE_RATE_ADAPTER_ABI, "rateStatus", [], head.number),
    reader.read<bigint>(desc.adapter, CURVE_RATE_ADAPTER_ABI, "maxStaleness", [], head.number),
    reader.read<Address>(desc.pool, CURVE_STABLESWAP_NG_ABI, "coins", [0n], head.number),
    reader.read<Address>(desc.pool, CURVE_STABLESWAP_NG_ABI, "coins", [1n], head.number),
    reader.read<bigint>(desc.pool, CURVE_STABLESWAP_NG_ABI, "balances", [0n], head.number),
    reader.read<bigint>(desc.pool, CURVE_STABLESWAP_NG_ABI, "balances", [1n], head.number),
    reader.read<bigint>(desc.pool, CURVE_STABLESWAP_NG_ABI, "fee", [], head.number),
    reader.read<readonly bigint[]>(desc.pool, CURVE_STABLESWAP_NG_ABI, "stored_rates", [], head.number),
    reader.read<boolean>(desc.susdfrToken, CURVE_TOKEN_GUARD_ABI, "paused", [], head.number),
    reader.read<boolean>(desc.susdfrToken, CURVE_TOKEN_GUARD_ABI, "isBlocked", [input.account], head.number),
  ]);
  if (tokenPaused) throw new CurveQuoteUnavailable("sUSDfr transfers on this chain are currently paused.");
  if (accountBlocked) throw new CurveQuoteUnavailable("This wallet is restricted from transferring sUSDfr on this chain.");

  const health = evaluateCurveRateHealth(
    {
      price: rateTuple[0],
      ethTimestamp: rateTuple[1],
      receivedAt: rateTuple[2],
      ok: rateTuple[3],
      guardianFrozen: rateTuple[4],
    },
    head.timestamp,
    maxStaleness,
  );
  if (health.status !== "live") {
    const why =
      health.status === "guardian-frozen"
        ? "Curve rate feed is paused by guardian."
        : health.status === "source-frozen"
          ? "Curve rate feed is source-frozen pending Ethereum backing confirmation."
          : health.status === "stale"
            ? "Curve rate feed is stale."
            : "Curve rate feed is not initialised.";
    throw new CurveQuoteUnavailable(why);
  }

  const expectedCoin0 = desc.stableIndex === 0 ? desc.stableToken : desc.susdfrToken;
  const expectedCoin1 = desc.stableIndex === 0 ? desc.susdfrToken : desc.stableToken;
  requireThat(same(coin0, expectedCoin0) && same(coin1, expectedCoin1), "Curve pool coin wiring does not match configuration.");

  const expectedStableRate = 10n ** BigInt(36 - desc.stableDecimals);
  requireThat(
    Array.isArray(storedRates) &&
      storedRates.length === 2 &&
      storedRates[desc.stableIndex] === expectedStableRate &&
      storedRates[desc.susdfrIndex] === health.price,
    "Curve pool stored oracle rate does not match the verified rate adapter.",
  );

  const i = input.direction === "buy" ? desc.stableIndex : desc.susdfrIndex;
  const j = input.direction === "buy" ? desc.susdfrIndex : desc.stableIndex;
  const poolInBalance = i === 0 ? bal0 : bal1;
  const poolOutBalance = j === 0 ? bal0 : bal1;
  requireThat(poolOutBalance > 0n, "The local Curve pool has no output liquidity right now.");

  const expectedOut = await reader.read<bigint>(
    desc.pool,
    CURVE_STABLESWAP_NG_ABI,
    "get_dy",
    [BigInt(i), BigInt(j), input.amountIn],
    head.number,
  );
  requireThat(expectedOut > 0n && expectedOut < poolOutBalance, "Amount exceeds available local Curve pool liquidity.");

  const minOut = curveMinOut(expectedOut, input.slippageBps);
  const {data: calldata} = buildCurveSwapCalldata({
    pool: desc.pool,
    i,
    j,
    dx: input.amountIn,
    minDy: minOut,
    receiver: input.account,
  });

  const headAgain = await reader.block(head.number);
  requireThat(headAgain.hash === head.hash, "Curve quote block changed. Refresh the quote.");
  requireThat(clock() - started < CURVE_QUOTE_LIFETIME_MS, "Curve quote preparation took too long. Refresh the quote.");

  const tokenIn = input.direction === "buy" ? desc.stableToken : desc.susdfrToken;
  const tokenOut = input.direction === "buy" ? desc.susdfrToken : desc.stableToken;
  const tokenInDecimals = input.direction === "buy" ? desc.stableDecimals : desc.susdfrDecimals;
  const tokenOutDecimals = input.direction === "buy" ? desc.susdfrDecimals : desc.stableDecimals;
  const tokenInSymbol = input.direction === "buy" ? desc.stableSymbol : "sUSDfr";
  const tokenOutSymbol = input.direction === "buy" ? "sUSDfr" : desc.stableSymbol;

  const fairUsd18 =
    input.direction === "buy"
      ? normalizeTo18(input.amountIn, desc.stableDecimals)
      : sharesToUsd18(input.amountIn, health.price);
  const actualUsd18 =
    input.direction === "buy"
      ? sharesToUsd18(expectedOut, health.price)
      : normalizeTo18(expectedOut, desc.stableDecimals);
  const poolOutLiquidityUsd18 =
    input.direction === "buy"
      ? sharesToUsd18(poolOutBalance, health.price)
      : normalizeTo18(poolOutBalance, desc.stableDecimals);

  const quote: CurveSwapQuote = {
    version: 1,
    chainId: desc.chainId,
    direction: input.direction,
    account: baseAddress(input.account, "account"),
    pool: desc.pool,
    adapter: desc.adapter,
    tokenIn,
    tokenOut,
    tokenInDecimals,
    tokenOutDecimals,
    tokenInSymbol,
    tokenOutSymbol,
    i,
    j,
    amountIn: input.amountIn,
    expectedOut,
    minOut,
    slippageBps: input.slippageBps,
    oracleRate18: health.price,
    poolInBalance,
    poolOutBalance,
    poolOutLiquidityUsd18,
    poolFeeBps: Number(poolFee) / 1_000_000,
    priceImpactBps: computePriceImpactBps(actualUsd18, fairUsd18),
    depthUtilizationBps: computeDepthUtilizationBps(expectedOut, poolOutBalance),
    calldata,
    block: head,
    createdAt: started,
    expiresAt: started + CURVE_QUOTE_LIFETIME_MS,
  };
  assertCurveSwapQuote(quote, desc, input);
  return quote;
}

/** Parses untrusted JSON wire Curve quote and re-derives calldata & slippage bounds locally. */
export function parseCurveSwapQuote(
  raw: unknown,
  expected: ExpectedCurvePool,
  input: CurveSwapQuoteInput,
  requestedAt: number,
  now: number = Date.now(),
): CurveSwapQuote {
  requireThat(raw && typeof raw === "object" && !Array.isArray(raw), "Invalid Curve swap quote response.");
  const v = raw as Record<string, unknown>;
  requireThat(v.version === 1 && (v.chainId === 8453 || v.chainId === 56) && (v.direction === "buy" || v.direction === "sell"), "Invalid Curve quote identity.");
  requireThat(v.i === 0 || v.i === 1, "Invalid Curve input coin index.");
  requireThat(v.j === 0 || v.j === 1, "Invalid Curve output coin index.");
  requireThat(typeof v.calldata === "string" && /^0x[0-9a-fA-F]+$/.test(v.calldata), "Invalid Curve swap calldata.");
  requireThat(Number.isSafeInteger(v.createdAt) && Number.isSafeInteger(v.expiresAt), "Invalid Curve quote timestamps.");
  requireThat(typeof v.tokenInSymbol === "string" && typeof v.tokenOutSymbol === "string", "Invalid Curve token symbols.");
  requireThat(typeof v.tokenInDecimals === "number" && typeof v.tokenOutDecimals === "number", "Invalid Curve token decimals.");
  const blk = v.block as Record<string, unknown> | undefined;
  requireThat(blk && typeof blk === "object" && typeof blk.hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(blk.hash), "Invalid Curve quote block.");

  requireThat(
    typeof v.poolFeeBps === "number" && Number.isFinite(v.poolFeeBps) && v.poolFeeBps >= 0 && v.poolFeeBps <= 100,
    "Invalid Curve pool fee.",
  );
  const quote: CurveSwapQuote = {
    version: 1,
    chainId: v.chainId,
    direction: v.direction,
    account: baseAddress(v.account, "account"),
    pool: baseAddress(v.pool, "pool"),
    adapter: baseAddress(v.adapter, "adapter"),
    tokenIn: baseAddress(v.tokenIn, "tokenIn"),
    tokenOut: baseAddress(v.tokenOut, "tokenOut"),
    tokenInDecimals: v.tokenInDecimals,
    tokenOutDecimals: v.tokenOutDecimals,
    tokenInSymbol: v.tokenInSymbol,
    tokenOutSymbol: v.tokenOutSymbol,
    i: v.i,
    j: v.j,
    amountIn: baseUint(v.amountIn, "amountIn"),
    expectedOut: baseUint(v.expectedOut, "expectedOut"),
    minOut: baseUint(v.minOut, "minOut"),
    slippageBps: baseUint(v.slippageBps, "slippageBps", 16),
    oracleRate18: baseUint(v.oracleRate18, "oracleRate18"),
    poolInBalance: baseUint(v.poolInBalance, "poolInBalance"),
    poolOutBalance: baseUint(v.poolOutBalance, "poolOutBalance"),
    poolOutLiquidityUsd18: baseUint(v.poolOutLiquidityUsd18, "poolOutLiquidityUsd18"),
    poolFeeBps: v.poolFeeBps,
    priceImpactBps: typeof v.priceImpactBps === "number" && Number.isFinite(v.priceImpactBps) ? v.priceImpactBps : null,
    depthUtilizationBps: typeof v.depthUtilizationBps === "number" && Number.isFinite(v.depthUtilizationBps) ? v.depthUtilizationBps : null,
    calldata: v.calldata as Hex,
    block: {
      number: baseUint(blk.number, "block number", 64),
      timestamp: baseUint(blk.timestamp, "block timestamp", 64),
      hash: blk.hash as Hex,
    },
    createdAt: v.createdAt as number,
    expiresAt: v.expiresAt as number,
    validUntil: requestedAt + CURVE_QUOTE_LIFETIME_MS,
  };
  assertCurveSwapQuote(quote, expected, input, {requestedAt, now});
  assertCurveQuoteLive(quote.validUntil, now);
  return quote;
}
