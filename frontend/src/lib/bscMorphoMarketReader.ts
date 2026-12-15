/**
 * Verified read of the BNB Chain Morpho market, mirroring the Ethereum reader (`morphoMarketReader.ts`): one pinned
 * fresh head, the market's identity, the oracle's and rate feed's runtime code, a bounded time budget, a closing
 * reorganisation check, and the same forward IRM projection for repay and borrow headroom. Unlike Ethereum, a
 * reverting oracle is a normal, displayed state here (guardian freeze, source freeze, stale, uninitialised): the
 * reader reproduces the oracle's decision from its feed and requires `price()` to agree with it in both directions (a
 * live state prices exactly; any other state does not price, and reverts with its own error when the revert reaches
 * the browser), so the page can show the state plainly and still allow the writes Morpho allows without a price.
 */
import {decodeErrorResult, type Address, type Hex, type PublicClient} from "viem";
import {revertDataOf} from "./bscRevert";
import {accrueMarket, MARKET_TOKEN_ABI, MORPHO_MARKET_ABI, marketPositionValues, type MarketPosition} from "./morphoMarket";
import {MARKET_EXECUTION_MARGIN_SECONDS, MARKET_FUTURE_SKEW_SECONDS, MARKET_READ_TIMEOUT_MS, REPAY_INTEREST_SECONDS} from "./morphoMarketProjection";
import {BSC_MORPHO, BSC_ORACLE_ABI, BSC_RATE_FEED_ABI, bscMarketParams, codeHash, deriveOracleState, type BscMorphoConfig, type OracleState} from "./bscMorphoMarket";

const HEAD_MAX_AGE_SECONDS = 90n;
/** The error `SUSDfrMorphoOracle.price()` reverts with in each state that does not price. */
export const ORACLE_ERROR_FOR_STATE: Record<Exclude<OracleState["status"], "live">, string> = {
  "guardian-frozen": "MorphoOracle_GuardianFrozen", "uninitialised": "MorphoOracle_Uninitialised", "source-frozen": "MorphoOracle_Frozen", "stale": "MorphoOracle_Stale",
};

export type BscMorphoReadOptions = {
  /**
   * When true (default, required for pre-signing quotes), re-verifies canonicality and head
   * freshness before and after the forward IRM projection. Background display polls pass `false`
   * to deduplicate 5 `eth_getBlockByNumber` calls per tick down to 1.
   */
  verifyClosingHead?: boolean;
};

/** Per-client cache of verified immutable contract bytecode and expected chain ID. */
const verifiedBscClientCode = new WeakMap<PublicClient, Map<string, Hex>>();
const verifiedBscClientChain = new WeakMap<PublicClient, number>();

function bscCodeCacheFor(client: PublicClient): Map<string, Hex> {
  let map = verifiedBscClientCode.get(client);
  if (!map) {
    map = new Map<string, Hex>();
    verifiedBscClientCode.set(client, map);
  }
  return map;
}

export class BscMarketNotCreated extends Error {constructor() {super("The BNB Chain market has not been created on Morpho yet.");}}

export async function readBscMorphoMarket(
  client: PublicClient,
  config: BscMorphoConfig,
  wallet?: Address,
  options?: BscMorphoReadOptions,
) {
  const startedAt = Date.now(), startedMonotonic = performance.now();
  let lastWall = startedAt, expired = false;
  const readError = () => new Error("Market read timed out or its clock changed. Refresh to request a new quote.");
  const checkWindow = () => {
    const now = Date.now();
    if (expired || !Number.isSafeInteger(now) || now < lastWall
      || now - startedAt >= MARKET_READ_TIMEOUT_MS || performance.now() - startedMonotonic >= MARKET_READ_TIMEOUT_MS) throw readError();
    lastWall = now;
    return now;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {expired = true; reject(readError());}, MARKET_READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      readWithinWindow(client, config, wallet, checkWindow, options?.verifyClosingHead ?? true),
      deadline,
    ]);
  }
  finally {clearTimeout(timer);}
}

type Head = {number: bigint | null; hash: Hex | null; timestamp: bigint};
function assertFreshHead(block: Head, nowMs: number) {
  const now = BigInt(Math.floor(nowMs / 1_000));
  if (!block.number || !block.hash || now - block.timestamp > HEAD_MAX_AGE_SECONDS || block.timestamp > now + MARKET_FUTURE_SKEW_SECONDS) {
    throw new Error("Current BNB Chain state is unavailable.");
  }
}

async function readWithinWindow(
  client: PublicClient,
  config: BscMorphoConfig,
  wallet: Address | undefined,
  checkWindow: () => number,
  verifyClosingHead: boolean,
) {
  if (verifiedBscClientChain.get(client) !== BSC_MORPHO.chainId) {
    if (await client.getChainId() !== BSC_MORPHO.chainId) throw new Error("This market is on BNB Chain.");
    verifiedBscClientChain.set(client, BSC_MORPHO.chainId);
  }
  checkWindow();
  const block = await client.getBlock({blockTag: "latest"});
  assertFreshHead(block, checkWindow());
  const blockNumber = block.number!;
  if (blockNumber < config.fromBlock) throw new Error("The BNB Chain market deployment is ahead of the network head.");
  const validateHead = async () => {
    if (!verifyClosingHead) return;
    const [canonical, latest] = await Promise.all([client.getBlock({blockNumber}), client.getBlock({blockTag: "latest"})]);
    const now = checkWindow();
    if (canonical.hash !== block.hash || !latest.number || latest.number < blockNumber || latest.timestamp < block.timestamp
      || (latest.number === blockNumber && latest.hash !== block.hash)) throw new Error("BNB Chain reorganized during the market read. Refresh to retry.");
    assertFreshHead(latest, now);
  };
  const p = bscMarketParams(config), address = BSC_MORPHO.address, id = config.marketId;
  const read = <T>(to: Address, abi: typeof MORPHO_MARKET_ABI | typeof MARKET_TOKEN_ABI | typeof BSC_ORACLE_ABI | typeof BSC_RATE_FEED_ABI, functionName: string, args: readonly unknown[] = []) =>
    client.readContract({address: to, abi, functionName, args, blockNumber} as never) as Promise<T>;
  const codeCache = bscCodeCacheFor(client);
  const oracleCodeKey = `${BSC_MORPHO.chainId}:${config.oracle.toLowerCase()}`;
  const feedCodeKey = `${BSC_MORPHO.chainId}:${config.rateFeed.toLowerCase()}`;
  const cachedOracleCode = codeCache.get(oracleCodeKey);
  const cachedFeedCode = codeCache.get(feedCodeKey);
  const [params, stored, oracleCode, feedCode, loanDecimals, collateralDecimals, oracleFeed, oracleCollateral, oracleLoan,
    oracleLoanDecimals, oracleScale, oracleStaleness, latestRate, guardianFrozen] = await Promise.all([
    read<{loanToken: Address; collateralToken: Address; oracle: Address; irm: Address; lltv: bigint}>(address, MORPHO_MARKET_ABI, "idToMarketParams", [id]),
    read<readonly [bigint, bigint, bigint, bigint, bigint, bigint]>(address, MORPHO_MARKET_ABI, "market", [id]),
    cachedOracleCode !== undefined ? Promise.resolve(cachedOracleCode) : client.getCode({address: config.oracle, blockNumber}),
    cachedFeedCode !== undefined ? Promise.resolve(cachedFeedCode) : client.getCode({address: config.rateFeed, blockNumber}),
    read<number>(p.loanToken, MARKET_TOKEN_ABI, "decimals"),
    read<number>(p.collateralToken, MARKET_TOKEN_ABI, "decimals"),
    read<Address>(config.oracle, BSC_ORACLE_ABI, "feed"),
    read<Address>(config.oracle, BSC_ORACLE_ABI, "collateralToken"),
    read<Address>(config.oracle, BSC_ORACLE_ABI, "loanToken"),
    read<number>(config.oracle, BSC_ORACLE_ABI, "loanDecimals"),
    read<bigint>(config.oracle, BSC_ORACLE_ABI, "priceScale"),
    read<bigint>(config.oracle, BSC_ORACLE_ABI, "maxStaleness"),
    read<readonly [bigint, bigint, bigint, boolean]>(config.rateFeed, BSC_RATE_FEED_ABI, "latestRate"),
    read<boolean>(config.rateFeed, BSC_RATE_FEED_ABI, "guardianFrozen"),
  ]);
  checkWindow();
  if (codeHash(oracleCode) !== config.oracleCodeHash || codeHash(feedCode) !== config.rateFeedCodeHash
    || oracleFeed.toLowerCase() !== config.rateFeed.toLowerCase() || oracleCollateral.toLowerCase() !== p.collateralToken.toLowerCase()
    || oracleLoan.toLowerCase() !== p.loanToken.toLowerCase() || Number(oracleLoanDecimals) !== BSC_MORPHO.loanDecimals
    || oracleScale !== BSC_MORPHO.priceScale || oracleStaleness !== BSC_MORPHO.maxStaleness
    || Number(loanDecimals) !== BSC_MORPHO.loanDecimals || Number(collateralDecimals) !== BSC_MORPHO.collateralDecimals) {
    throw new Error("The BNB Chain oracle or tokens could not be verified.");
  }
  if (cachedOracleCode === undefined && oracleCode && oracleCode !== "0x") codeCache.set(oracleCodeKey, oracleCode);
  if (cachedFeedCode === undefined && feedCode && feedCode !== "0x") codeCache.set(feedCodeKey, feedCode);
  if (stored[4] === 0n) throw new BscMarketNotCreated();
  for (const key of ["loanToken", "collateralToken", "oracle", "irm"] as const) {
    if (params[key].toLowerCase() !== p[key].toLowerCase()) throw new Error("The live market identity differs from the reviewed market.");
  }
  if (params.lltv !== p.lltv || stored[4] < REPAY_INTEREST_SECONDS || stored[4] > block.timestamp) {
    throw new Error("The live market could not be verified.");
  }
  const oracle: OracleState = deriveOracleState({value: latestRate[0], ethTimestamp: latestRate[1], receivedAt: latestRate[2], ok: latestRate[3], guardianFrozen},
    block.timestamp, oracleStaleness);
  // The oracle must agree with the decision reproduced from its feed (Corrovera BP-W2-07, AE-W-05). A live state must
  // price exactly. Any other state must not price: a returned value refuses; revert data, when it reaches the browser,
  // must be the error that state implies. A read that fails with no revert data at all (a transport failure: the read
  // route relays revert bytes only when it finds them) is retried once and then accepted as the derived state, so
  // repaying and adding collateral stay possible during a freeze.
  const priceRead = async (): Promise<{value: bigint} | {error: unknown}> => {
    try {return {value: await read<bigint>(config.oracle, BSC_ORACLE_ABI, "price")};} catch (error) {return {error};}
  };
  const unverified = () => new Error("The BNB Chain oracle could not be verified.");
  let price = 0n;
  let answer = await priceRead();
  if (oracle.status === "live") {
    if (!("value" in answer) || answer.value !== oracle.price) throw unverified();
    price = answer.value;
  } else {
    if ("value" in answer) throw unverified();
    if (!revertDataOf(answer.error)) {
      checkWindow();
      answer = await priceRead();
      if ("value" in answer) throw unverified();
    }
    const data = revertDataOf(answer.error);
    if (data) {
      let name: string;
      try {name = decodeErrorResult({abi: BSC_ORACLE_ABI, data}).errorName;} catch {throw unverified();}
      if (name !== ORACLE_ERROR_FOR_STATE[oracle.status]) throw unverified();
    }
  }
  checkWindow();
  const state = {totalSupplyAssets: stored[0], totalSupplyShares: stored[1], totalBorrowAssets: stored[2],
    totalBorrowShares: stored[3], lastUpdate: stored[4], fee: stored[5]};
  const rate = await read<bigint>(p.irm, MORPHO_MARKET_ABI, "borrowRateView", [p, state]);
  checkWindow();
  const market = accrueMarket(state, rate, block.timestamp);
  const liquidity = market.totalSupplyAssets - market.totalBorrowAssets;
  if (liquidity < 0n) throw new Error("Market accounting is inconsistent.");
  const utilization = market.totalSupplyAssets === 0n ? 0n : market.totalBorrowAssets * 10n ** 18n / market.totalSupplyAssets;
  let account: null | {wallet: Address; position: MarketPosition; usdc: bigint; collateral: bigint; usdcAllowance: bigint; collateralAllowance: bigint;
    native: bigint; values: ReturnType<typeof marketPositionValues>; safeNonce: null} = null;
  if (wallet) {
    // `usdc` keeps the shared snapshot shape used by the Ethereum helpers; here it is the loan token, BSC-USD.
    const [pos, loanBalance, collateral, loanAllowance, collateralAllowance, native] = await Promise.all([
      read<readonly [bigint, bigint, bigint]>(address, MORPHO_MARKET_ABI, "position", [id, wallet]),
      read<bigint>(p.loanToken, MARKET_TOKEN_ABI, "balanceOf", [wallet]),
      read<bigint>(p.collateralToken, MARKET_TOKEN_ABI, "balanceOf", [wallet]),
      read<bigint>(p.loanToken, MARKET_TOKEN_ABI, "allowance", [wallet, address]),
      read<bigint>(p.collateralToken, MARKET_TOKEN_ABI, "allowance", [wallet, address]),
      client.getBalance({address: wallet, blockNumber}),
    ]);
    checkWindow();
    const position = {supplyShares: pos[0], borrowShares: pos[1], collateral: pos[2]};
    account = {wallet, position, usdc: loanBalance, collateral, usdcAllowance: loanAllowance, collateralAllowance, native,
      values: marketPositionValues(market, position, price, p.lltv), safeNonce: null};
  }
  await validateHead();
  const projectedThrough = BigInt(Math.ceil(checkWindow() / 1_000)) + REPAY_INTEREST_SECONDS
    + BigInt(MARKET_READ_TIMEOUT_MS / 1_000) + MARKET_FUTURE_SKEW_SECONDS + MARKET_EXECUTION_MARGIN_SECONDS;
  const projectionSeconds = projectedThrough - block.timestamp;
  if (state.lastUpdate < projectionSeconds) throw new Error("The live market could not be verified.");
  const horizonRate = await read<bigint>(p.irm, MORPHO_MARKET_ABI, "borrowRateView", [p, {...state, lastUpdate: state.lastUpdate - projectionSeconds}]);
  checkWindow();
  const projectedMarket = accrueMarket(state, horizonRate, projectedThrough);
  await validateHead();
  const issuedAt = checkWindow();
  const expiresAt = issuedAt + Number(REPAY_INTEREST_SECONDS) * 1_000;
  return {block: blockNumber, blockHash: block.hash!, timestamp: block.timestamp, readAt: issuedAt,
    issuedAt, expiresAt, projectedThrough, projectionSeconds, market, projectedMarket, price, rate, lltv: p.lltv,
    supplyRate: rate * utilization / 10n ** 18n * (10n ** 18n - market.fee) / 10n ** 18n, liquidity, account,
    oracle, feed: {value: latestRate[0], ethTimestamp: latestRate[1], receivedAt: latestRate[2], ok: latestRate[3], guardianFrozen}};
}

export type BscMorphoSnapshot = Awaited<ReturnType<typeof readBscMorphoMarket>>;
