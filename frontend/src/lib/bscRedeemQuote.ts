/** Two-chain, read-only preparation of a BNB Chain redemption, and the browser's local re-derivation of the exact
 *  transaction from the quote. Every amount is an integer in its named units (see `bscRedeem.ts`). */
import {decodeErrorResult, encodePacked, formatUnits, keccak256, parseAbi, type Address, type Hex} from "viem";
import {BRIDGE, BRIDGE_VIEW_ABI, MAINNET_VAULT_PROXY_CODE_HASH, STARGATE_ABI, address, recipientWord, uint, type BridgeBindings, type SendParam} from "./bscBridge";
import {BRIDGE_V3_QUOTER_ABI, bridgeJson, type BridgeHead, type BridgeReader} from "./bscBuyQuote";
import {OFT_OPTIONS_ABI, OptionsNotEnforced, REDEEM, REDEEM_COMPOSER_BINDINGS, REDEEM_ERRORS_ABI, REDEEM_FREEZE_READS, REDEEM_QUEUE_ABI, REDEEM_VIEW_ABI, assertComposerRecipient, assertMinReturnCredit, assertTerms,
  ethereumShares, floorUsdt, parAdvice, pricePerUsdfr, redeemOptionsFor, redeemSendParam, redeemableShares, type RedeemOptions, type RedeemTerms} from "./bscRedeem";
import {assertSettlement, parseSettlement, readSettlementFreeze, type SettlementFreeze} from "./bscRedeemFreeze";
import {isValidSharePriceUsd18} from "./chainSmartRouter";
import {revertDataOf} from "./bscRevert";

export const CAPACITY_ABI = parseAbi([
  "function outboundCapacity(uint32 eid) view returns (uint256 inFlightSD, uint256 availableSD)",
  "function inboundCapacity(uint32 eid) view returns (uint256 inFlightSD, uint256 availableSD)",
]);
const REDEEM_ACCRUAL_ABI = parseAbi(["function requireAccrualFresh() view"]);
export type RedeemInput = {account: Address; amount: bigint} & RedeemTerms;
/** Version 3 (round E). Version 2 (FA-X3-01) added the composer's `minReturnCredit` and the OFT's enforced SEND_AND_CALL
 *  options as read at the quote's blocks. Version 3: the site adds no options of its own (W-D1), and the quote carries
 *  the queue's minimum admission value (BP-RC-01), Stargate's current USDT credit toward BNB Chain (BA-E1-01) and the
 *  queue settlement freeze (BA-E1-04). `validUntil` is the browser's own: its request time plus the quote lifetime
 *  (BP-W1-10); the server never sends it and the browser never trusts the server's clock for liveness. */
export type RedeemQuote = {
  version: 3; account: Address; composer: Address; amountRequested: bigint; amount: bigint; dustRemainder: bigint;
  swapBps: bigint; bridgeBps: bigint; floor: bigint;
  ethereumShares: bigint; estimatedClaim: bigint; parUsdc: bigint; parUsdt: bigint; parReceipt: bigint; minimumReceipt: bigint;
  parPrice: bigint; parMeetsFloor: boolean; returnFee: bigint; returnCredit: bigint; queueMinimum: bigint; minReturnCredit: bigint;
  enforcedOptions: Hex; optionsMode: RedeemOptions["mode"]; composeValueWei: bigint; nativeFee: bigint; send: SendParam;
  settlement: SettlementFreeze;
  ethereumBlock: BridgeHead; bscBlock: BridgeHead; createdAt: number; expiresAt: number; validUntil?: number;
};
type OftQuote = readonly [{minAmountLD: bigint; maxAmountLD: bigint}, readonly unknown[], {amountSentLD: bigint; amountReceivedLD: bigint}];
type Fee = {nativeFee: bigint; lzTokenFee: bigint};

export class RedeemRefusal extends Error {}
function requireThat(ok: unknown, message: string): asserts ok {if (!ok) throw new RedeemRefusal(message);}
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function parseRedeemInput(v: unknown): RedeemInput {
  requireThat(v && typeof v === "object" && !Array.isArray(v), "Invalid redemption request.");
  const r = v as Record<string, unknown>;
  const amount = uint(r.amount, "amount");
  requireThat(amount >= BRIDGE.sourceDust && amount / BRIDGE.sourceDust < 1n << 64n, "The amount is outside bridge precision or limits.");
  const terms = {swapBps: uint(r.swapBps, "swap bound", 16), bridgeBps: uint(r.bridgeBps, "bridge bound", 16), floor: uint(r.floor, "minimum price")};
  try {assertTerms(terms);} catch (error) {throw new RedeemRefusal((error as Error).message);}
  return {account: address(r.account, "account"), amount, ...terms};
}

/** The composer's own Stargate return options: one lzReceive option of 450,000 gas and no value (`_returnParam`). */
export function returnOptions(): Hex {
  return encodePacked(["uint16", "uint8", "uint16", "uint8", "uint128"], [3, 1, 17, 1, REDEEM.returnReceiveGas]);
}
export function returnParam(owner: Address, usdt: bigint, minAmount: bigint): SendParam {
  return {dstEid: REDEEM_COMPOSER_BINDINGS.bscEid, to: recipientWord(owner), amountLD: usdt, minAmountLD: minAmount, extraOptions: returnOptions(), composeMsg: "0x", oftCmd: "0x"};
}

/**
 * Per-process cache of a full composer verification (AE-W-23, optional item 3.21). The composer's 17 constructor values
 * are immutables, which live in its runtime code, so for one (composer, runtime code hash, live adapter) the 19 view
 * reads cannot change. The code read and its hash comparison still run on every call, so changed code is never served
 * from here. Stream 1's prebuild gate binds the configured hash to the reviewed manifest.
 */
const composerVerifications = new Map<string, {minReturnCredit: bigint}>();
/** Test support: a fresh process. */
export function clearComposerVerificationCache() {composerVerifications.clear();}

/** The composer must be the reviewed contract, wired to the reviewed dependencies and the live share adapter. Returns
 *  its immutable `minReturnCredit`, the least ETH a compose must carry (FA-X3-01). */
export async function verifyComposer(eth: BridgeReader, composer: Address, codeHash: Hex, bindings: BridgeBindings, block: bigint): Promise<{minReturnCredit: bigint}> {
  const code = await eth.code(composer, block);
  requireThat(code && code !== "0x" && same(keccak256(code), codeHash), "The redemption contract's code changed.");
  const key = `${composer.toLowerCase()}:${keccak256(code).toLowerCase()}:${bindings.adapter.toLowerCase()}`;
  const cached = composerVerifications.get(key);
  if (cached) return {...cached};
  const v = <T>(name: string) => eth.read<T>(composer, REDEEM_VIEW_ABI, name, [], block);
  const B = REDEEM_COMPOSER_BINDINGS;
  const [endpoint, adapter, shares, usdfr, usdc, usdt, controller, queue, pool, router, quoter, compliance, eid, fee, minFloor, maxFloor, exclusivity,
    minReturnCredit, minQueueGas] = await Promise.all([
    v<Address>("endpoint"), v<Address>("shareAdapter"), v<Address>("shares"), v<Address>("usdfr"), v<Address>("usdc"), v<Address>("usdt"),
    v<Address>("controller"), v<Address>("queue"), v<Address>("usdtPool"), v<Address>("router"), v<Address>("quoter"), v<Address>("compliance"),
    v<number>("bscEid"), v<number>("swapFee"), v<bigint>("minUsdtPerUsdfrFloor"), v<bigint>("MAX_MIN_USDT_PER_USDFR"), v<bigint>("PAR_EXCLUSIVITY"),
    v<bigint>("minReturnCredit"), v<bigint>("MIN_QUEUE_GAS"),
  ]);
  requireThat(same(endpoint, B.endpoint) && same(adapter, B.shareAdapter) && same(adapter, bindings.adapter) && same(shares, B.vault)
    && same(usdfr, B.usdfr) && same(usdc, B.usdc) && same(usdt, B.usdt) && same(controller, B.controller) && same(queue, B.queue)
    && same(pool, B.usdtPool) && same(router, B.router) && same(quoter, B.quoter) && same(compliance, B.compliance)
    && Number(eid) === B.bscEid && Number(fee) === B.swapFee && minFloor === REDEEM.minFloor && maxFloor === REDEEM.maxFloor
    && exclusivity === REDEEM.exclusivitySeconds && minQueueGas === REDEEM.minQueueGas
    && minReturnCredit >= REDEEM.minReturnCreditLowerBound && minReturnCredit <= REDEEM.minReturnCreditUpperBound,
  "The redemption contract's wiring differs from the reviewed deployment.");
  composerVerifications.set(key, {minReturnCredit});
  return {minReturnCredit};
}

/** The options are re-derived from the quote's own reads. An entry that is readable but does not carry what a
 *  redemption needs refuses with its own copy; anything unrecognised refuses as before. */
function optionsOf(q: Pick<RedeemQuote, "enforcedOptions" | "minReturnCredit">): RedeemOptions {
  try {return redeemOptionsFor(q.enforcedOptions, q.minReturnCredit);}
  catch (error) {
    if (error instanceof OptionsNotEnforced) throw new RedeemRefusal("The bridge on BNB Chain does not yet carry the delivery gas and ETH credit a redemption needs, so nothing was prepared.");
    throw new RedeemRefusal("The bridge's delivery options on BNB Chain are not in a form this page recognises, so nothing was prepared.");
  }
}

const usdt6 = (v: bigint) => formatUnits(v, 6);
const usdfr18 = (v: bigint) => formatUnits(v, 18);
/** The refusal when 1:1 needs more of Stargate's USDT credit toward BNB Chain than it has (Corrovera BA-E1-01). */
export function returnCreditRefusal(credit: bigint, parUsdt: bigint) {
  return `Stargate can send at most ${usdt6(credit)} USDT to BNB Chain right now, and this redemption needs about ${usdt6(parUsdt)} USDT at 1:1. Redeem a smaller amount or try again later; the limit usually recovers within hours.`;
}
/** The refusal below the queue's minimum admission value, with its 1% cushion (Corrovera BP-RC-01). */
export function queueMinimumRefusal(minimum: bigint, claim: bigint) {
  return `The redemption queue admits requests worth at least ${usdfr18(minimum)} USDfr. This one is worth about ${usdfr18(claim)} USDfr. Redeem a larger amount.`;
}
export const clearsQueueMinimum = (claim: bigint, minimum: bigint) => claim * 100n >= minimum * REDEEM.queueMinimumCushionPercent;

/** Estimate what 1:1 delivers on BNB Chain for a claim of `claim` USDfr (18 decimals) sent to `owner`, with Stargate's
 *  current USDT credit toward BNB Chain (`returnCredit`, 6 decimals): each completion returns the whole claim in one
 *  taxi, limited to that credit. */
export async function estimateParOnBsc(eth: BridgeReader, owner: Address, claim: bigint, block: bigint) {
  const B = REDEEM_COMPOSER_BINDINGS;
  const parUsdc = claim / REDEEM.usdScale;
  requireThat(parUsdc > 0n, "The amount is below one USDC at 1:1.");
  const [parUsdt] = await eth.read<readonly [bigint, bigint, number, bigint]>(B.quoter, BRIDGE_V3_QUOTER_ABI, "quoteExactInputSingle",
    [{tokenIn: B.usdc, tokenOut: B.usdt, amountIn: parUsdc, fee: B.swapFee, sqrtPriceLimitX96: 0n}], block);
  requireThat(parUsdt > 0n, "The USDC to USDT pool returned no quote.");
  const [limit, , receipt] = await eth.read<OftQuote>(B.usdtPool, STARGATE_ABI, "quoteOFT", [returnParam(owner, parUsdt, 0n)], block);
  requireThat(parUsdt <= limit.maxAmountLD, returnCreditRefusal(limit.maxAmountLD, parUsdt));
  requireThat(parUsdt >= limit.minAmountLD && receipt.amountSentLD === parUsdt && receipt.amountReceivedLD > 0n,
    "Stargate cannot return this amount to BNB Chain right now.");
  const fee = await eth.read<Fee>(B.usdtPool, STARGATE_ABI, "quoteSend", [returnParam(owner, parUsdt, receipt.amountReceivedLD), false], block);
  requireThat(fee.nativeFee > 0n && fee.lzTokenFee === 0n, "The USDT return fee could not be quoted.");
  return {parUsdc, parUsdt, parReceipt: receipt.amountReceivedLD, returnFee: fee.nativeFee, returnCredit: limit.maxAmountLD};
}

/** The status path's non-throwing companion: whatever of the 1:1 USDT amount, Stargate's credit and the return fee
 *  could be read, so the request view can name a credit shortfall (BA-E1-01). The same three reads as before. */
export async function parReturnState(eth: BridgeReader, owner: Address, claim: bigint, block: bigint): Promise<{returnFee: bigint | null; returnCredit: bigint | null; parUsdt: bigint | null}> {
  const out: {returnFee: bigint | null; returnCredit: bigint | null; parUsdt: bigint | null} = {returnFee: null, returnCredit: null, parUsdt: null};
  const B = REDEEM_COMPOSER_BINDINGS;
  try {
    const parUsdc = claim / REDEEM.usdScale;
    if (parUsdc <= 0n) return out;
    const [parUsdt] = await eth.read<readonly [bigint, bigint, number, bigint]>(B.quoter, BRIDGE_V3_QUOTER_ABI, "quoteExactInputSingle",
      [{tokenIn: B.usdc, tokenOut: B.usdt, amountIn: parUsdc, fee: B.swapFee, sqrtPriceLimitX96: 0n}], block);
    if (parUsdt <= 0n) return out;
    out.parUsdt = parUsdt;
    const [limit, , receipt] = await eth.read<OftQuote>(B.usdtPool, STARGATE_ABI, "quoteOFT", [returnParam(owner, parUsdt, 0n)], block);
    out.returnCredit = limit.maxAmountLD;
    if (parUsdt < limit.minAmountLD || parUsdt > limit.maxAmountLD || receipt.amountSentLD !== parUsdt || receipt.amountReceivedLD <= 0n) return out;
    const fee = await eth.read<Fee>(B.usdtPool, STARGATE_ABI, "quoteSend", [returnParam(owner, parUsdt, receipt.amountReceivedLD), false], block);
    if (fee.nativeFee > 0n && fee.lzTokenFee === 0n) out.returnFee = fee.nativeFee;
  } catch {/* Whatever was read stands; the rest stays unknown. */}
  return out;
}

/** A browser-side liveness check against the browser's own clock (Corrovera BP-W1-10): `validUntil` is the browser's
 *  request time plus the quote lifetime, so a browser clock that disagrees with the server's never blocks a quote. */
export function assertQuoteLive(validUntil: number | undefined, now: number) {
  requireThat(typeof validUntil === "number" && Number.isSafeInteger(validUntil) && Number.isSafeInteger(now) && now < validUntil,
    "The redemption quote expired. Refresh and review it again.");
}

/** Refuse an altered quote before every wallet handoff: its shape, its bindings, real-time block freshness, and the transaction it names. Liveness is
 *  separate: the server checks its own clock against `createdAt`/`expiresAt`, the browser `assertQuoteLive`. */
export function assertRedeemQuote(
  q: RedeemQuote,
  composer: Address,
  input: RedeemInput,
  timing?: {requestedAt?: number; now?: number},
) {
  requireThat(Number.isSafeInteger(q.createdAt) && Number.isSafeInteger(q.expiresAt) && q.expiresAt - q.createdAt === REDEEM.quoteLifetimeMs,
    "The redemption quote expired. Refresh and review it again.");
  // CRV-FC-10 / CRV-FC2-08: enforce pinned mainnet deployment start-block floors, non-zero block hashes, and real-time timestamp bounds.
  const BSC_REDEEM_ETH_MIN_BLOCK = 26_378_419n;
  const BSC_REDEEM_BSC_MIN_BLOCK = 132_616_430n;
  requireThat(
    q.ethereumBlock.number >= BSC_REDEEM_ETH_MIN_BLOCK &&
      q.bscBlock.number >= BSC_REDEEM_BSC_MIN_BLOCK &&
      !/^0x0{64}$/.test(q.ethereumBlock.hash) &&
      !/^0x0{64}$/.test(q.bscBlock.hash),
    "The redemption quote block numbers or hashes are invalid.",
  );
  const anchorFromValidUntil =
    typeof q.validUntil === "number" && Number.isSafeInteger(q.validUntil)
      ? q.validUntil - REDEEM.quoteLifetimeMs
      : undefined;
  const minAnchorMs = timing?.requestedAt ?? anchorFromValidUntil ?? q.createdAt;
  const maxAnchorMs = timing?.now ?? (anchorFromValidUntil !== undefined ? q.validUntil! : q.createdAt);
  requireThat(
    Number.isSafeInteger(minAnchorMs) && Number.isSafeInteger(maxAnchorMs) && maxAnchorMs >= minAnchorMs,
    "The redemption quote clock bounds are invalid.",
  );
  const minBlockSec = BigInt(Math.floor(minAnchorMs / 1000) - 180);
  const maxBlockSec = BigInt(Math.floor(maxAnchorMs / 1000) + 60);
  for (const h of [q.ethereumBlock, q.bscBlock]) {
    requireThat(
      h.timestamp >= minBlockSec && h.timestamp <= maxBlockSec,
      "The redemption quote block timestamp is outside acceptable real-time bounds.",
    );
  }
  requireThat(same(q.account, input.account) && same(q.composer, composer) && q.amountRequested === input.amount && q.swapBps === input.swapBps
    && q.bridgeBps === input.bridgeBps && q.floor === input.floor, "The wallet, amount or terms changed. Review a new quote.");
  try {assertComposerRecipient(q.send, composer); assertMinReturnCredit(q.minReturnCredit);}
  catch (error) {throw new RedeemRefusal((error as Error).message);}
  requireThat(clearsQueueMinimum(q.estimatedClaim, q.queueMinimum), queueMinimumRefusal(q.queueMinimum, q.estimatedClaim));
  requireThat(q.parUsdt <= q.returnCredit, returnCreditRefusal(q.returnCredit, q.parUsdt));
  try {assertSettlement(q.settlement);} catch {throw new RedeemRefusal("The queue settlement state could not be confirmed. Refresh the quote.");}
  const options = optionsOf(q);
  const expected = redeemSendParam(composer, input.amount, input, options);
  const MAX_BSC_REDEEM_NATIVE_FEE_WEI = 500_000_000_000_000_000n;
  const expectedAmount = redeemableShares(input.amount);
  const impliedSharePrice18 = expectedAmount > 0n ? (q.estimatedClaim * 10n ** 18n) / expectedAmount : 0n;
  // CRV-FC4-03 / CRV-FC5-06: bound `estimatedClaim` per redeemed share within the realistic sUSDfr NAV corridor,
  // enforce strict lower & upper bounds on `parUsdc`, `parUsdt`, and `parReceipt` relative to `estimatedClaim`,
  // and cap `nativeFee` so tampered quotes cannot invert smart routing or bypass Stargate return-credit checks.
  requireThat(
    expectedAmount > 0n &&
      isValidSharePriceUsd18(impliedSharePrice18) &&
      q.parUsdc > 0n &&
      q.parUsdc === q.estimatedClaim / REDEEM.usdScale &&
      q.parUsdt > 0n &&
      q.parReceipt > 0n &&
      // CRV-FC6-04: Permit bounded Stargate V2 positive rebalance rewards (<= +2%) while keeping
      // the [90%, 102%] claim corridor on both `parUsdt` and `parReceipt`.
      q.parReceipt <= (q.parUsdt * 10_200n) / 10_000n &&
      q.parUsdt * REDEEM.usdScale >= (q.estimatedClaim * 90n) / 100n &&
      q.parUsdt * REDEEM.usdScale <= (q.estimatedClaim * 102n) / 100n &&
      q.parReceipt * REDEEM.usdScale >= (q.estimatedClaim * 90n) / 100n &&
      q.parReceipt * REDEEM.usdScale <= (q.estimatedClaim * 102n) / 100n,
    "The redemption quote claim or payout is outside acceptable NAV bounds.",
  );
  requireThat(q.amount === expectedAmount && q.dustRemainder === input.amount - q.amount && q.ethereumShares === ethereumShares(q.amount)
    && q.nativeFee > 0n && q.nativeFee <= MAX_BSC_REDEEM_NATIVE_FEE_WEI && q.optionsMode === options.mode && q.composeValueWei === options.composeValueWei && q.minimumReceipt === floorUsdt(q.estimatedClaim, q.floor)
    && q.parPrice === pricePerUsdfr(q.parReceipt, q.estimatedClaim)
    && q.parMeetsFloor === parAdvice(q.parReceipt, q.minimumReceipt).meetsFloor
    && (["dstEid", "to", "amountLD", "minAmountLD", "extraOptions", "composeMsg", "oftCmd"] as const).every(k => q.send[k] === expected[k]),
  "The prepared redemption transaction does not match the reviewed quote.");
}

export async function prepareRedeemQuote(config: {bindings: BridgeBindings; redeem: {composer: Address; composerCodeHash: Hex; ethereumStartBlock: bigint}},
  input: RedeemInput, eth: BridgeReader, bsc: BridgeReader, clock = Date.now): Promise<RedeemQuote> {
  const b = config.bindings, composer = config.redeem.composer;
  requireThat(eth.chainId === BRIDGE.ethereumChain && bsc.chainId === BRIDGE.bscChain, "Wrong quote networks.");
  input = parseRedeemInput({...input, amount: input.amount.toString(), swapBps: input.swapBps.toString(), bridgeBps: input.bridgeBps.toString(), floor: input.floor.toString()});
  const started = clock();
  const [e, s] = await Promise.all([eth.block(), bsc.block()]);
  for (const h of [e, s]) requireThat(h.timestamp * 1000n <= BigInt(started + 15_000) && h.timestamp * 1000n >= BigInt(started - 90_000), "A network head is stale or in the future.");
  requireThat(e.number >= config.redeem.ethereumStartBlock && s.number >= BigInt(b.bscStartBlock), "The deployment is ahead of the network head.");
  const ev = <T>(at: Address, name: string, args: readonly unknown[] = []) => eth.read<T>(at, BRIDGE_VIEW_ABI, name, args, e.number);
  const sv = <T>(at: Address, name: string, args: readonly unknown[] = []) => bsc.read<T>(at, BRIDGE_VIEW_ABI, name, args, s.number);
  const B = REDEEM_COMPOSER_BINDINGS;
  // Corrovera BP-W2-08: the cheap refusals first, in one batch, so a paused route or a refused wallet costs one round of
  // reads instead of the composer verification and the Stargate quotes. No accepted quote skips any of these.
  const [composerPaused, adapterPaused, oftPaused, kycOwner, jurisdictionBlocked, blockedBsc] = await Promise.all([
    eth.read<boolean>(composer, REDEEM_VIEW_ABI, "paused", [], e.number), ev<boolean>(b.adapter, "paused"), sv<boolean>(b.oft, "paused"),
    ev<boolean>(B.compliance, "isAllowed", [input.account]), ev<boolean>(B.compliance, "isJurisdictionBlocked", [input.account]),
    sv<boolean>(b.oft, "isBlocked", [input.account]),
  ]);
  requireThat(!composerPaused, "BNB Chain redemption is paused. Nothing was prepared.");
  requireThat(!adapterPaused && !oftPaused, "The sUSDfr bridge is paused. Nothing was prepared.");
  requireThat(!jurisdictionBlocked && !blockedBsc, "This wallet is subject to a compliance hold. Nothing was prepared.");
  requireThat(kycOwner, "This wallet is not KYC-verified on Ethereum. The redemption contract admits only KYC-verified owners to the queue, so it would hold your sUSDfr instead. Complete KYC before redeeming this way.");
  const [queuePaused, vaultPaused] = await Promise.all([
    eth.read<boolean>(B.queue, REDEEM_QUEUE_ABI, "paused", [], e.number),
    ev<boolean>(B.vault, "paused"),
  ]);
  requireThat(!queuePaused, "The Ethereum redemption queue is paused. Nothing was prepared.");
  requireThat(!vaultPaused, "Ethereum sUSDfr transfers are paused. Nothing was prepared.");
  try {await eth.read<void>(REDEEM_FREEZE_READS.reserves, REDEEM_ACCRUAL_ABI, "requireAccrualFresh", [], e.number);}
  catch (error) {
    if (revertDataOf(error) || (error instanceof Error && /AccrualNotFresh|execution reverted/i.test(error.message))) {
      throw new RedeemRefusal("Ethereum reserve accrual is stale (AccrualNotFresh); redemption admission is temporarily closed.");
    }
    throw error;
  }
  const {minReturnCredit} = await verifyComposer(eth, composer, config.redeem.composerCodeHash, b, e.number);
  // CRV-FC-08 / CRV-FC2-12: Verify EOA bytecode on BOTH BNB Chain and Ethereum plus pinned mainnet vault proxy codehash.
  const [adapterCode, oftCode, vaultCode, bscAccountCode, ethAccountCode] = await Promise.all([
    eth.code(b.adapter, e.number),
    bsc.code(b.oft, s.number),
    eth.code(B.vault, e.number),
    bsc.code(input.account, s.number, {skipCache: true}),
    eth.code(input.account, e.number, {skipCache: true}),
  ]);
  requireThat(adapterCode && oftCode && same(keccak256(adapterCode), b.codeHashes.adapter) && same(keccak256(oftCode), b.codeHashes.oft), "The share bridge's code changed.");
  requireThat(vaultCode && vaultCode !== "0x" && same(keccak256(vaultCode), MAINNET_VAULT_PROXY_CODE_HASH), "The Ethereum vault proxy code changed.");
  requireThat(
    (!bscAccountCode || bscAccountCode === "0x") && (!ethAccountCode || ethAccountCode === "0x"),
    "This flow supports standard wallets only. A smart-contract wallet on BNB Chain or Ethereum could not act for itself across chains.",
  );
  // BP-RC-01: the queue's minimum admission value, read with the rest; BA-E1-04: the settlement freeze. A failed freeze
  // read refuses the quote.
  const [kycComposer, oftPeer, adapterPeer, outbound, inbound, balance, queueMinimum] = await Promise.all([
    ev<boolean>(B.compliance, "isAllowed", [composer]),
    sv<Hex>(b.oft, "peers", [BRIDGE.ethereumEid]), ev<Hex>(b.adapter, "peers", [BRIDGE.bscEid]),
    bsc.read<readonly [bigint, bigint]>(b.oft, CAPACITY_ABI, "outboundCapacity", [BRIDGE.ethereumEid], s.number),
    eth.read<readonly [bigint, bigint]>(b.adapter, CAPACITY_ABI, "inboundCapacity", [BRIDGE.bscEid], e.number),
    sv<bigint>(b.oft, "balanceOf", [input.account]),
    eth.read<bigint>(B.queue, REDEEM_QUEUE_ABI, "minRedemptionValue", [], e.number),
  ]);
  requireThat(kycComposer, "The redemption contract is not yet allowed by the KYC registry. Nothing was prepared.");
  requireThat(same(oftPeer, recipientWord(b.adapter)) && same(adapterPeer, recipientWord(b.oft)), "The share bridge peers changed.");
  const amount = redeemableShares(input.amount);
  requireThat(balance >= amount, "Your sUSDfr balance on BNB Chain is below this amount.");
  const shared = amount / BRIDGE.sourceDust;
  requireThat(shared <= outbound[1] && shared <= inbound[1], "The bridge's hourly limit does not have room for this amount right now.");
  const ethShares = ethereumShares(amount);
  // CRV-FC-08: Use conservative fee-net previewRedeem instead of gross convertToAssets (ADR-0022 Option Y parity with Base).
  const claim = await ev<bigint>(B.vault, "previewRedeem", [ethShares]);
  requireThat(claim > 0n, "This amount has no redemption value.");
  requireThat(clearsQueueMinimum(claim, queueMinimum), queueMinimumRefusal(queueMinimum, claim));
  let settlement: SettlementFreeze;
  try {settlement = await readSettlementFreeze(eth, e.number);}
  catch {throw new RedeemRefusal("Whether queue settlement on Ethereum is frozen could not be read, so nothing was prepared. Try again shortly.");}
  const par = await estimateParOnBsc(eth, input.account, claim, e.number);
  const minimumReceipt = floorUsdt(claim, input.floor);
  // FA-X3-01 and W-D1: the site adds no options; the enforced SEND_AND_CALL entry must carry the gas and the credit. A
  // failed read refuses; the page never guesses.
  let enforcedOptions: Hex;
  try {enforcedOptions = await bsc.read<Hex>(b.oft, OFT_OPTIONS_ABI, "enforcedOptions", [BRIDGE.ethereumEid, REDEEM.sendAndCallMsgType], s.number);}
  catch {throw new RedeemRefusal("The bridge's delivery options on BNB Chain could not be read, so nothing was prepared. Try again shortly.");}
  const options = optionsOf({enforcedOptions, minReturnCredit});
  const composeValueWei = options.composeValueWei;
  const send = redeemSendParam(composer, amount, input, options);
  const [[limit, , receipt], fee] = await Promise.all([
    bsc.read<OftQuote>(b.oft, STARGATE_ABI, "quoteOFT", [send], s.number),
    bsc.read<Fee>(b.oft, STARGATE_ABI, "quoteSend", [send, false], s.number),
  ]);
  requireThat(amount <= limit.maxAmountLD && receipt.amountSentLD === amount && receipt.amountReceivedLD === amount, "The bridge cannot carry the whole amount.");
  requireThat(fee.nativeFee > 0n && fee.lzTokenFee === 0n, "A native-only bridge fee is required.");
  const [eAgain, sAgain] = await Promise.all([eth.block(e.number), bsc.block(s.number)]);
  requireThat(eAgain.hash === e.hash && sAgain.hash === s.hash, "A quote block changed. Refresh the quote.");
  requireThat(clock() - started < REDEEM.quoteLifetimeMs, "The quote took too long; review a new one.");
  const q: RedeemQuote = {version: 3, account: input.account, composer, amountRequested: input.amount, amount, dustRemainder: input.amount - amount,
    swapBps: input.swapBps, bridgeBps: input.bridgeBps, floor: input.floor, ethereumShares: ethShares, estimatedClaim: claim,
    parUsdc: par.parUsdc, parUsdt: par.parUsdt, parReceipt: par.parReceipt, minimumReceipt, parPrice: pricePerUsdfr(par.parReceipt, claim)!,
    parMeetsFloor: parAdvice(par.parReceipt, minimumReceipt).meetsFloor, returnFee: par.returnFee, returnCredit: par.returnCredit, queueMinimum, minReturnCredit,
    enforcedOptions, optionsMode: options.mode, composeValueWei, nativeFee: fee.nativeFee, send, settlement,
    ethereumBlock: e, bscBlock: s, createdAt: started, expiresAt: started + REDEEM.quoteLifetimeMs};
  assertRedeemQuote(q, composer, input);
  // The server checks liveness on its own clock; the browser checks its own (`assertQuoteLive`).
  const now = clock();
  requireThat(q.createdAt <= now && now < q.expiresAt, "The quote took too long; review a new one.");
  return q;
}

/** Untrusted HTTP data to a quote; the browser then rebuilds the exact transaction itself and compares. `requestedAt` is
 *  the browser's clock just before it asked: the quote is live for the lifetime from then, by the browser's clock. */
export function parseRedeemQuote(value: unknown, composer: Address, input: RedeemInput, requestedAt: number, now: number = Date.now()): RedeemQuote {
  requireThat(value && typeof value === "object" && !Array.isArray(value), "Invalid redemption quote.");
  const v = value as Record<string, unknown>;
  requireThat(v.version === 3 && typeof v.parMeetsFloor === "boolean" && Number.isSafeInteger(v.createdAt) && Number.isSafeInteger(v.expiresAt), "Invalid redemption quote.");
  requireThat(v.optionsMode === "enforced" && typeof v.enforcedOptions === "string" && /^0x(?:[0-9a-fA-F]{2}){0,1024}$/.test(v.enforcedOptions), "Invalid redemption quote.");
  requireThat(Number.isSafeInteger(requestedAt) && v.validUntil === undefined, "Invalid redemption quote.");
  const fields = ["amountRequested", "amount", "dustRemainder", "swapBps", "bridgeBps", "floor", "ethereumShares", "estimatedClaim", "parUsdc", "parUsdt",
    "parReceipt", "minimumReceipt", "parPrice", "returnFee", "returnCredit", "queueMinimum", "minReturnCredit", "composeValueWei", "nativeFee"] as const;
  const amounts = Object.fromEntries(fields.map(k => [k, uint(v[k], k)])) as Pick<RedeemQuote, typeof fields[number]>;
  let settlement: SettlementFreeze;
  try {settlement = parseSettlement(v.settlement, false) as SettlementFreeze;} catch {throw new RedeemRefusal("Invalid redemption quote.");}
  const head = (x: unknown): BridgeHead => {
    requireThat(x && typeof x === "object", "Invalid quote block.");
    const h = x as Record<string, unknown>;
    requireThat(typeof h.hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(h.hash), "Invalid quote block hash.");
    return {number: uint(h.number, "block", 64), timestamp: uint(h.timestamp, "timestamp", 64), hash: h.hash as Hex};
  };
  const p = v.send as Record<string, unknown> | undefined;
  requireThat(p && p.dstEid === BRIDGE.ethereumEid && typeof p.to === "string" && typeof p.extraOptions === "string" && typeof p.composeMsg === "string" && p.oftCmd === "0x", "Invalid redemption calldata.");
  const send: SendParam = {dstEid: BRIDGE.ethereumEid, to: p.to as Hex, amountLD: uint(p.amountLD, "send amount"), minAmountLD: uint(p.minAmountLD, "send minimum"),
    extraOptions: p.extraOptions as Hex, composeMsg: p.composeMsg as Hex, oftCmd: "0x"};
  const q: RedeemQuote = {...amounts, version: 3, account: address(v.account), composer: address(v.composer), parMeetsFloor: v.parMeetsFloor as boolean,
    enforcedOptions: v.enforcedOptions as Hex, optionsMode: "enforced", settlement,
    send, ethereumBlock: head(v.ethereumBlock), bscBlock: head(v.bscBlock), createdAt: v.createdAt as number, expiresAt: v.expiresAt as number,
    validUntil: requestedAt + REDEEM.quoteLifetimeMs};
  assertRedeemQuote(q, composer, input, {requestedAt, now});
  assertQuoteLive(q.validUntil, now);
  return q;
}

/** The name of a composer revert carried by an error, for eth_call reads such as `quoteParOnBsc`. */
export function redeemRevertName(error: unknown): string | null {
  const data = revertDataOf(error);
  if (!data) return null;
  try {return decodeErrorResult({abi: REDEEM_ERRORS_ABI, data}).errorName;} catch {return data.slice(0, 10);}
}
export {bridgeJson};
