/**
 * The BNB Chain Morpho Blue market: USDT loan, bridged sUSDfr collateral, 86% LLTV, priced by Forest Road's own
 * `SUSDfrMorphoOracle`. The reviewed constants are pinned here exactly as the Ethereum market's are; only the
 * not-yet-deployed oracle, its rate feed and the derived market id arrive from server configuration, and the id is
 * always recomputed from the pinned parameters plus the configured oracle. No URL, wallet input or API response
 * selects the market.
 */
import {decodeErrorResult, getAddress, isAddress, keccak256, parseAbi, type Address, type Hex} from "viem";
import {ceilDiv, morphoMarketId, WAD, type MarketAction, type MarketLaunch, type MorphoMarketParams} from "./morphoMarket";
import {isWalletRefusal} from "./walletRefusal";

export const BSC_MORPHO = {
  chainId: 56,
  /** Morpho Blue on BNB Smart Chain (Morpho's own address list; LLTV 86% and the IRM are enabled on chain). */
  address: getAddress("0x01b0Bd309AA75547f7a37Ad7B1219A898E67a83a"),
  /** AdaptiveCurveIrm on BNB Smart Chain. */
  irm: getAddress("0x7112D95cB5f6b13bF5F5B94a373bB3b2B381F979"),
  /** BSC-USD (Binance-Peg USDT): 18 decimals, read on chain 18 November 2026. */
  loanToken: getAddress("0x55d398326f99059fF775485246999027B3197955"),
  /** The live sUSDfr OFT on BNB Smart Chain (9 November 2026 bridge): 18 decimals. */
  collateralToken: getAddress("0xde6dDBFEbbEe79B5261A728d227ab3068fb21794"),
  lltv: 860_000_000_000_000_000n,
  loanDecimals: 18,
  collateralDecimals: 18,
  loanSymbol: "USDT",
  collateralSymbol: "sUSDfr",
  /** The oracle's reviewed staleness limit: 36 hours (`rate-feed-mainnet.draft.json`). */
  maxStaleness: 129_600n,
  /** price = feed value x 10^18 for an 18-decimal loan token. */
  priceScale: 10n ** 18n,
  explorer: "https://bscscan.com",
} as const;

export type BscMorphoConfig = {
  oracle: Address; oracleCodeHash: Hex; rateFeed: Address; rateFeedCodeHash: Hex; marketId: Hex; fromBlock: bigint;
};
export type BscMarketLaunch = Pick<MarketLaunch, "lending" | "borrowing">;
export const CLOSED_BSC_MARKET_LAUNCH: BscMarketLaunch = {lending: false, borrowing: false};

export const BSC_ORACLE_ABI = parseAbi([
  "function price() view returns (uint256)",
  "function feed() view returns (address)",
  "function collateralToken() view returns (address)",
  "function loanToken() view returns (address)",
  "function loanDecimals() view returns (uint8)",
  "function priceScale() view returns (uint256)",
  "function maxStaleness() view returns (uint256)",
  "error MorphoOracle_GuardianFrozen()",
  "error MorphoOracle_Uninitialised()",
  "error MorphoOracle_Frozen(uint64 ethTimestamp)",
  "error MorphoOracle_Stale(uint256 staleness, uint256 maxStaleness)",
]);
export const BSC_RATE_FEED_ABI = parseAbi([
  "function latestRate() view returns (uint256 price, uint64 ethTimestamp, uint64 receivedAt, bool ok)",
  "function guardianFrozen() view returns (bool)",
]);
/** Morpho Blue reverts with these reason strings (ErrorsLib); the oracle's custom errors bubble through it. */
export const MORPHO_REASONS: Record<string, string> = {
  "insufficient collateral": "Morpho refused: the position would be unhealthy at the current price. Borrow less or add collateral.",
  "insufficient liquidity": "Morpho refused: the market does not have enough unborrowed USDT for this amount.",
  "market not created": "This market has not been created on Morpho yet.",
  "inconsistent input": "Morpho refused the amount and share inputs. Refresh and try again.",
  "zero assets": "Enter an amount greater than zero.",
  "unauthorized": "Morpho refused: this wallet cannot act for that position.",
  "transferFrom reverted": "The token transfer failed. Check your balance and allowance.",
  "transfer reverted": "The token transfer failed.",
};

/** Untrusted server JSON to a validated configuration. Refuses an id that is not this market's own. */
export function parseBscMorphoConfig(raw: unknown): BscMorphoConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("The BNB Chain market is not configured.");
  const v = raw as Record<string, unknown>;
  const addr = (x: unknown, name: string) => {
    if (typeof x !== "string" || !isAddress(x) || /^0x0{40}$/i.test(x)) throw new Error(`Invalid BNB Chain market ${name}.`);
    return getAddress(x);
  };
  const word = (x: unknown, name: string) => {
    if (typeof x !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(x) || /^0x0{64}$/.test(x)) throw new Error(`Invalid BNB Chain market ${name}.`);
    return x.toLowerCase() as Hex;
  };
  const oracle = addr(v.oracle, "oracle"), rateFeed = addr(v.rateFeed, "rate feed");
  const pinned = [BSC_MORPHO.address, BSC_MORPHO.irm, BSC_MORPHO.loanToken, BSC_MORPHO.collateralToken].map(a => a.toLowerCase());
  if (oracle.toLowerCase() === rateFeed.toLowerCase() || pinned.includes(oracle.toLowerCase()) || pinned.includes(rateFeed.toLowerCase())) {
    throw new Error("BNB Chain market addresses overlap.");
  }
  if (typeof v.fromBlock !== "string" || !/^[1-9][0-9]{0,18}$/.test(v.fromBlock)) throw new Error("Invalid BNB Chain market start block.");
  const config: BscMorphoConfig = {oracle, oracleCodeHash: word(v.oracleCodeHash, "oracle code hash"), rateFeed,
    rateFeedCodeHash: word(v.rateFeedCodeHash, "rate feed code hash"), marketId: word(v.marketId, "id"), fromBlock: BigInt(v.fromBlock)};
  if (config.marketId !== bscMorphoMarketId(config).toLowerCase()) throw new Error("The configured market id is not this market's id.");
  return config;
}

export function bscMarketParams(config: Pick<BscMorphoConfig, "oracle">): MorphoMarketParams {
  return {loanToken: BSC_MORPHO.loanToken, collateralToken: BSC_MORPHO.collateralToken, oracle: config.oracle, irm: BSC_MORPHO.irm, lltv: BSC_MORPHO.lltv};
}
export function bscMorphoMarketId(config: Pick<BscMorphoConfig, "oracle">): Hex {
  return morphoMarketId(bscMarketParams(config));
}
export function bscMarketTarget(config: Pick<BscMorphoConfig, "oracle">) {
  return {address: BSC_MORPHO.address, params: bscMarketParams(config)};
}

/** Operational switches only, as on Ethereum; a true flag does not attest to current chain or book health. */
export function bscMarketLaunch(env: Readonly<Record<string, string | undefined>>): BscMarketLaunch {
  return {lending: env.BSC_MORPHO_LENDING_ENABLED === "true", borrowing: env.BSC_MORPHO_BORROWING_ENABLED === "true"};
}

export type OracleState =
  | {status: "live"; price: bigint; value: bigint; ethTimestamp: bigint; receivedAt: bigint}
  | {status: "guardian-frozen"; ethTimestamp: bigint}
  | {status: "uninitialised"}
  | {status: "source-frozen"; ethTimestamp: bigint}
  | {status: "stale"; ethTimestamp: bigint; staleness: bigint; maxStaleness: bigint};

/** The oracle's own decision, reproduced from the feed in the same order `SUSDfrMorphoOracle.price()` applies it. */
export function deriveOracleState(feed: {guardianFrozen: boolean; value: bigint; ethTimestamp: bigint; receivedAt: bigint; ok: boolean},
  blockTimestamp: bigint, maxStaleness: bigint = BSC_MORPHO.maxStaleness): OracleState {
  if (feed.guardianFrozen) return {status: "guardian-frozen", ethTimestamp: feed.ethTimestamp};
  if (!feed.ok) return feed.ethTimestamp === 0n ? {status: "uninitialised"} : {status: "source-frozen", ethTimestamp: feed.ethTimestamp};
  const staleness = blockTimestamp > feed.ethTimestamp ? blockTimestamp - feed.ethTimestamp : 0n;
  if (staleness > maxStaleness) return {status: "stale", ethTimestamp: feed.ethTimestamp, staleness, maxStaleness};
  return {status: "live", price: feed.value * BSC_MORPHO.priceScale, value: feed.value, ethTimestamp: feed.ethTimestamp, receivedAt: feed.receivedAt};
}

/** Plain-English oracle status for the page. */
export function oracleStateMessage(o: OracleState): string {
  switch (o.status) {
    case "live": return "The sUSDfr price feed is live.";
    case "guardian-frozen": return "The BNB Chain Safe has frozen the sUSDfr price feed. New borrowing, collateral withdrawals with debt, and liquidations are stopped until it is lifted.";
    // FA-X3-03: a change of the feed's Ethereum sender (setPeer) clears the latest price until the first one sent after it.
    case "uninitialised": return "The sUSDfr price feed has no current price from Ethereum: it has not received its first price, or its Ethereum sender was changed and the first price sent after the change has not arrived. Borrowing is not possible until it does.";
    // FA-X3-02: the Ethereum sender also reports no valid price while the protocol records a backing deficit.
    case "source-frozen": return "The sUSDfr price feed is frozen because Ethereum stopped reporting a valid price, for example while the protocol records a backing deficit. New borrowing, collateral withdrawals with debt, and liquidations are stopped until a valid price arrives.";
    case "stale": return `The sUSDfr price is ${hours(o.staleness)} old, past its ${hours(o.maxStaleness)} limit. New borrowing, collateral withdrawals with debt, and liquidations are stopped until a fresh price arrives.`;
  }
}
function hours(seconds: bigint) {const h = Number(seconds) / 3600; return `${h >= 10 ? Math.floor(h) : h.toFixed(1)} hours`;}

/**
 * Which writes the oracle state blocks, exactly as Morpho Blue does: `borrow` always reads the price, and
 * `withdrawCollateral` reads it only while the position has debt (`_isHealthy` returns early on zero borrow shares).
 * Supplying collateral, repaying, lending and withdrawing loans never read it.
 */
export function oracleBlocksAction(action: MarketAction, oracle: OracleState, borrowShares: bigint): boolean {
  if (oracle.status === "live") return false;
  return action === "borrow" || (action === "withdrawCollateral" && borrowShares > 0n);
}

/**
 * What this page refuses on top of Morpho's own rule (owner decision W-D3, Corrovera BP-W2-04): new lending while the
 * price is not live, because nobody can be liquidated meanwhile and interest keeps accruing. `oracleBlocksAction` stays
 * Morpho's exact mirror; repaying, adding collateral and withdrawing lent USDT stay open.
 */
export function pageBlocksAction(action: MarketAction, oracle: OracleState, borrowShares: bigint): boolean {
  return oracleBlocksAction(action, oracle, borrowShares) || (action === "supply" && oracle.status !== "live");
}
/** Why `pageBlocksAction` refuses, following the oracle's actual state. */
export function pageBlockMessage(action: MarketAction, oracle: OracleState): string {
  return action === "supply" && oracle.status !== "live"
    ? `${oracleStateMessage(oracle)} New lending is closed on this page until a live price returns: nobody can be liquidated meanwhile and interest keeps accruing. Lent USDT can still be withdrawn, subject to liquidity.`
    : oracleStateMessage(oracle);
}

/**
 * Corrovera BP-RF-08 condition (a), the borrower disclosure (gate 8). The step figures: six past-due coupon marks move
 * the pushed sUSDfr price down at once and then over time. Source: Corrovera, 19 November 2026, BP-RF-08, measured at R
 * on the post-release fork with the real Morpho Blue, the planned 86% limit and its 4.38% incentive. To be replaced by
 * stream 1's smoke case 8 re-measurement at the upgraded core before gate 8. Every threshold below is computed from
 * these steps and `BSC_MORPHO.lltv`, so a re-measured input moves every figure.
 */
export const BSC_COUPON_STEPS = {atOnceBps: 1558n, day1Bps: 1630n, day2Bps: 1700n, day7Bps: 2050n, day21Bps: 3050n} as const;
/** Owner decision W-D8 (b): this page's own borrow buffer on BNB Chain, below the first-step line. Ethereum keeps 80%. */
export const BSC_PAGE_BUFFER_LTV_BPS = 7_000n;
/** The worked example Corrovera gave (a borrower at 80% LTV). Recorded with owner decision W-D8: the example stays at 80%
 *  rather than this page's 70% buffer, because 70% is below the first-fall line (about 72.6% at the 86% limit), so a
 *  position there is not liquidated at the first fall and the first-fall loss formula does not apply to it. The
 *  disclosure instead says where 70% sits: below the first-fall line, but above the 21-day line (about 59.8%). */
export const BSC_EXAMPLE_LTV_BPS = 8_000n;
/**
 * Corrovera's per-event lender loss (BA-E2-04, accepted Medium; owner decision W-D8 (c)): a self-liquidating borrower at
 * the 86% line leaves this much bad debt per 25,000 USDT lent, for the first 15.58% fall and for a single 30.5% fall.
 * Source: Corrovera, 20 November 2026. To be replaced by stream 1's figures before gate 8 if they change.
 */
export const BSC_LENDER_LOSS = {perUsdtLent: 25_000n, firstFallUsdt: 1_489n, singleFallUsdt: 5_644n} as const;

const BPS = 10_000n;
/** Morpho Blue's liquidation incentive factor: min(1.15, 1 / (1 - 0.3 x (1 - lltv))), rounded down as `wDivDown`. */
export function liquidationIncentiveFactor(lltv: bigint = BSC_MORPHO.lltv): bigint {
  const cursor = 300_000_000_000_000_000n, max = 1_150_000_000_000_000_000n;
  const f = WAD * WAD / (WAD - cursor * (WAD - lltv) / WAD);
  return f < max ? f : max;
}
/** The disclosure's thresholds, in 18-decimal fractions. */
export function couponStepLines(steps: {atOnceBps: bigint; day21Bps: bigint} = BSC_COUPON_STEPS, lltv: bigint = BSC_MORPHO.lltv, exampleBps: bigint = BSC_EXAMPLE_LTV_BPS) {
  const lif = liquidationIncentiveFactor(lltv);
  const afterFirst = WAD * (BPS - steps.atOnceBps) / BPS;
  const example = WAD * exampleBps / BPS;
  const exampleCollateralLoss = example * (lif * WAD / afterFirst - WAD) / WAD;
  return {
    lif,
    /** Every position above this LTV is liquidated at the first fall: lltv x (1 - atOnce). */
    firstStep: lltv * (BPS - steps.atOnceBps) / BPS,
    /** And above this one by day 21: lltv x (1 - day21). */
    day21: lltv * (BPS - steps.day21Bps) / BPS,
    /** Above this, a first-fall liquidation also leaves lenders bad debt: (1 - atOnce) / LIF. */
    badDebt: afterFirst * WAD / lif,
    /** A borrower at the example LTV, liquidated in full at the first fall and then cured: loss of collateral value. */
    exampleCollateralLoss,
    /** The same loss over the position's equity, 1 - LTV. */
    exampleEquityLoss: exampleCollateralLoss * WAD / (WAD - example),
  };
}
/** An 18-decimal fraction as a percentage with one decimal, rounded half up, without a trailing ".0":
 *  726_012_000_000_000_000n is "72.6", and 860_000_000_000_000_000n is "86". */
export function percent1(fraction: bigint): string {
  const tenths = (fraction * 1_000n + WAD / 2n) / WAD;
  return tenths % 10n === 0n ? `${tenths / 10n}` : `${tenths / 10n}.${tenths % 10n}`;
}
/** Basis points as a percentage with one decimal, rounded half up: 1558n is "15.6". */
export function bpsPercent1(bps: bigint): string {return percent1(bps * WAD / BPS);}
/** The disclosure, true whether or not the core release has executed. */
export function couponStepDisclosure(pageBufferBps: bigint = BSC_PAGE_BUFFER_LTV_BPS): string {
  const l = couponStepLines();
  const page = WAD * pageBufferBps / BPS;
  const pageLine = page > l.firstStep ? "above the first-fall line" : page > l.day21 ? "below the first-fall line, but above the 21-day line" : "below both lines";
  return `If a coupon on the Ethereum credit book is missed, the sUSDfr price on BNB Chain can fall about ${bpsPercent1(BSC_COUPON_STEPS.atOnceBps)}% at once and about ${bpsPercent1(BSC_COUPON_STEPS.day21Bps)}% within 21 days. `
    + `With this market's ${percent1(BSC_MORPHO.lltv)}% limit, every position above about ${percent1(l.firstStep)}% loan-to-value is liquidated at the first fall, and above about ${percent1(l.day21)}% by day 21; `
    + `above about ${percent1(l.badDebt)}% the liquidation also leaves lenders a loss. A borrower at ${bpsPercent1(BSC_EXAMPLE_LTV_BPS)}% would lose about ${percent1(l.exampleCollateralLoss)}% of the collateral's value at the first fall, most of the position's equity (about ${percent1(l.exampleEquityLoss)}%). `
    + `This page lets you borrow up to ${bpsPercent1(pageBufferBps)}%: ${pageLine}.`;
}
/** The lender-side figure (W-D8 (c)). */
export function lenderLossDisclosure(): string {
  const n = (v: bigint) => v.toLocaleString("en-US");
  return `Corrovera measured that a borrower who borrows at this market's ${percent1(BSC_MORPHO.lltv)}% line before such a fall, then liquidates their own position, leaves lenders about ${n(BSC_LENDER_LOSS.firstFallUsdt)} USDT of bad debt for every ${n(BSC_LENDER_LOSS.perUsdtLent)} USDT lent at the first fall, and about ${n(BSC_LENDER_LOSS.singleFallUsdt)} USDT for a single ${bpsPercent1(BSC_COUPON_STEPS.day21Bps)}% fall.`;
}

/**
 * The sUSDfr price (USDT per whole sUSDfr, 18 decimals) at which this position reaches the liquidation LTV.
 * Liquidation is allowed when borrowed > collateral x price / 1e36 x lltv / 1e18, with price = v x 1e18, so the
 * threshold value is v* = borrowed x 1e36 / (collateral x lltv). Rounded up: at or below it the position is liquidatable.
 * Null with no debt or no collateral.
 */
export function liquidationPrice(collateral: bigint, borrowed: bigint, lltv: bigint = BSC_MORPHO.lltv): bigint | null {
  if (borrowed <= 0n || collateral <= 0n || lltv <= 0n) return null;
  return ceilDiv(borrowed * WAD * WAD, collateral * lltv);
}

/** Health factor in 18 decimals: liquidation debt over debt. Below 1e18 the position is liquidatable. */
export function healthFactor(liquidationDebt: bigint, borrowed: bigint): bigint | null {
  return borrowed <= 0n ? null : liquidationDebt * WAD / borrowed;
}

export const MORPHO_REVERT_ABI = parseAbi([
  "error MorphoOracle_GuardianFrozen()",
  "error MorphoOracle_Uninitialised()",
  "error MorphoOracle_Frozen(uint64 ethTimestamp)",
  "error MorphoOracle_Stale(uint256 staleness, uint256 maxStaleness)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
  "error AddressBlocked(address account)",
  "error EnforcedPause()",
]);

function decodeMarketRevertName(
  name: string,
  args: readonly unknown[] | undefined,
  loanSymbol: "USDT" | "USDC",
  oracleMsg: (s: OracleState) => string,
  staleMsg: string,
): string | null {
  if (name === "MorphoOracle_GuardianFrozen") return oracleMsg({status: "guardian-frozen", ethTimestamp: 0n});
  if (name === "MorphoOracle_Uninitialised") return oracleMsg({status: "uninitialised"});
  if (name === "MorphoOracle_Frozen") return oracleMsg({status: "source-frozen", ethTimestamp: 0n});
  if (name === "MorphoOracle_Stale") return staleMsg;
  if (name === "ERC20InsufficientBalance") return "Your token balance is below this amount.";
  if (name === "ERC20InsufficientAllowance") return "Your token allowance is below this amount. Approve the market first.";
  if (name === "AddressBlocked") return "This address is subject to a compliance hold.";
  if (name === "EnforcedPause") return "Transfers are currently paused.";
  if (name === "Panic") return "The market contract reverted with an internal arithmetic error. Refresh and try again.";
  if (name === "Error" && Array.isArray(args) && typeof args[0] === "string" && args[0].trim()) {
    const mapped = MORPHO_REASONS[args[0]];
    if (mapped) return loanSymbol === "USDC" ? mapped.replace(/\bUSDT\b/g, "USDC") : mapped;
    return args[0].replace(/https?:\/\/\S+/gi, "[provider]").trim().slice(0, 300);
  }
  return null;
}

/** Morpho reason strings and oracle errors to plain English; decodes raw eth_call revert hex from simulateBscCall too. */
export function bscMarketErrorMessage(error: unknown): string {
  // Corrovera BP-W2-01: 4001, 5000 and "user rejected" are all a refusal.
  if (isWalletRefusal(error)) return "The wallet request was rejected.";
  const staleMsg = "The sUSDfr price is stale. New borrowing and collateral withdrawals with debt are stopped until a fresh price arrives.";
  let current: unknown = error;
  for (let depth = 0; depth < 12 && current && typeof current === "object"; depth++) {
    const e = current as {code?: unknown; data?: unknown; raw?: unknown; reason?: unknown; shortMessage?: unknown; cause?: unknown; error?: unknown; errorName?: unknown; args?: unknown};
    if (e.code === 4001) return "The wallet request was rejected.";
    const dataObj = e.data && typeof e.data === "object" ? e.data as {errorName?: unknown; args?: unknown; data?: unknown; originalError?: unknown} : undefined;
    const name = typeof e.errorName === "string" ? e.errorName : typeof dataObj?.errorName === "string" ? dataObj.errorName : null;
    if (name) {
      const decoded = decodeMarketRevertName(name, Array.isArray(e.args) ? e.args : Array.isArray(dataObj?.args) ? dataObj.args : undefined, "USDT", oracleStateMessage, staleMsg);
      if (decoded) return decoded;
    }
    if (typeof e.reason === "string" && MORPHO_REASONS[e.reason]) return MORPHO_REASONS[e.reason];
    const rawHex = typeof e.raw === "string" ? e.raw : typeof e.data === "string" ? e.data : typeof dataObj?.data === "string" ? dataObj.data : undefined;
    if (typeof rawHex === "string" && /^0x[0-9a-fA-F]{8,}$/.test(rawHex)) {
      try {
        const d = decodeErrorResult({abi: MORPHO_REVERT_ABI, data: rawHex as Hex}) as {errorName: string; args?: readonly unknown[]};
        const decoded = decodeMarketRevertName(d.errorName, d.args, "USDT", oracleStateMessage, staleMsg);
        if (decoded) return decoded;
      } catch {/* Unknown selector falls through to bounded error copy below. */}
    }
    current = e.cause ?? e.error ?? dataObj?.originalError;
  }
  const text = error instanceof Error ? ((error as {shortMessage?: string}).shortMessage ?? error.message) : "The market action could not be completed.";
  return text.replace(/https?:\/\/\S+/gi, "[provider]").slice(0, 300);
}

/** Every BNB Chain address the browser's read proxy may call for this market. */
export function bscMorphoReadTargets(config: Pick<BscMorphoConfig, "oracle" | "rateFeed">): Address[] {
  return [BSC_MORPHO.address, BSC_MORPHO.irm, BSC_MORPHO.loanToken, BSC_MORPHO.collateralToken, config.oracle, config.rateFeed];
}

export const codeHash = (code: Hex | undefined) => code && code !== "0x" ? keccak256(code).toLowerCase() : null;
