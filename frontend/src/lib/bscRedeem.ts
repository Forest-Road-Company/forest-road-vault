/**
 * BNB Chain redemption through `BscRedeemComposer` on Ethereum: exact units, encoders, the request lifecycle and the
 * owner's floor arithmetic. No wallet, transport or deployment side effects.
 *
 * Units, stated once:
 * - BSC sUSDfr (OFT) and BSC USDT (BSC-USD) have 18 decimals; Ethereum sUSDfr has 24, USDfr 18, USDC and USDT 6.
 * - Stargate's shared decimals are 6, so a USDT amount "received on BSC" is reported by Stargate in 6 decimals and
 *   credited on BSC as that amount x 1e12.
 * - A floor (minimum price) is USDT per USDfr in 18-decimal fixed point: 0.99e18 is 0.99 USDT per USDfr. It is
 *   measured on the USDT that arrives on BSC after Stargate's fee (owner decision 7, 17 November 2026).
 */
import {BaseError, ContractFunctionRevertedError, decodeAbiParameters, encodeAbiParameters, formatEther, formatUnits, getAddress, hexToBytes, parseAbi, parseUnits, type Address, type Hex} from "viem";
import {BRIDGE, recipientWord, type SendParam} from "./bscBridge";
import {decodeWriteError, type DecodedError} from "./errors";

export const REDEEM = {
  /** The composer's immutable lowest floor (owner decision 5; pinned in `bsc-redeem-mainnet.draft.json`). */
  minFloor: 950_000_000_000_000_000n,
  /** `MAX_MIN_USDT_PER_USDFR` (owner decision on re-review N-01). */
  maxFloor: 995_000_000_000_000_000n,
  /** `MAX_SLIPPAGE_BPS`: the largest swap or bridge-fee bound a request may carry. */
  maxBps: 300n,
  /** `PAR_EXCLUSIVITY`: for 24 hours after `noteSettled` only the executor or the owner may `complete`. */
  exclusivitySeconds: 86_400n,
  /** `MIN_PAR_ATTEMPT_GAS`; the owner's market entry needs it plus the market legs (about 5.2 million in all). */
  minParAttemptGas: 3_000_000n,
  /** Gas limit for the owner's `completeWithMarketFallback`, as the fork tests and the executor use. */
  marketEntryGas: 6_000_000n,
  /** The least enforced lzCompose gas toward Ethereum the site accepts (Corrovera BP-W1-04, owner decision W-D1 of 24 November
   *  2026). A points-fault hold needs 2,543,249 compose gas at R (Corrovera's 21 November status note); the least compose
   *  that queues was measured cold at 1,664,062 (FA-X3-01 fix report). The enforced entry set by step 3 carries 3,000,000.
   *  Since FA-X3-01 a compose below `MIN_QUEUE_GAS` at the admission point, or a starved admission, reverts and stays at
   *  the LayerZero endpoint instead of holding the request. The site adds no options of its own. */
  composeGas: 3_000_000n,
  /** The least enforced lzReceive gas toward Ethereum the site accepts (BP-W1-04): a first delivery needs 275,180. The
   *  enforced entry set by step 3 carries 400,000. Its own constant: `BRIDGE.receiveGas` (300,000) is Stargate's lzReceive
   *  for buy and mint, which BP-W1-04 did not measure. */
  receiveGas: 400_000n,
  /** The highest enforced compose value the site accepts, besides twice `minReturnCredit` (W-D1): 0.01 ETH, the composer's
   *  upper bound on `minReturnCredit` and the executor's per-call funding cap. Raising the enforced compose value above
   *  twice `minReturnCredit` makes the site refuse every redemption until a website release raises this bound. */
  maxComposeValue: 10_000_000_000_000_000n,
  /** The most the request view's "Add ETH credit" sends (owner decision W-D2): 0.01 ETH, the executor's per-call funding
   *  cap (`SIGNER_MAX_COMPLETE_FUNDED_WEI`) and the composer's upper bound on `minReturnCredit`. */
  maxFundRequestValue: 10_000_000_000_000_000n,
  /** `MIN_QUEUE_GAS`: with less gas than this at the admission point the composer reverts `QueueGasTooLow`. */
  minQueueGas: 1_500_000n,
  /** `MIN_RETURN_CREDIT_LOWER_BOUND` and `MIN_RETURN_CREDIT_UPPER_BOUND`, the composer's bounds on its immutable
   *  `minReturnCredit` (0.00001 and 0.01 ETH). */
  minReturnCreditLowerBound: 10_000_000_000_000n,
  minReturnCreditUpperBound: 10_000_000_000_000_000n,
  /** The least gas `retryQueue` is sent with (review L-02, Corrovera BP-RC-01): a retry sent at a bare estimate can land
   *  just above `MIN_QUEUE_GAS` and be held again by a gas-dependent refusal. A points-fault retry measured 3,466,279 gas
   *  at R (Corrovera's figure 3,466,612); Forest Road's executor sends 4,000,000 (`bsc-redeem-executor/src/abi.ts`). The
   *  shared write flow sends the larger of this and the estimate plus its 300,000 margin. */
  retryQueueGas: 4_000_000n,
  /** A queue admission refuses below the queue's `minRedemptionValue()` (`Queue_BelowMinRedemption`), and the compose then
   *  holds the request. The quote requires the claim to clear the minimum by 1%, which covers the fee accrual
   *  `requestRedeem` performs first (`RedemptionQueue.sol:238`). */
  queueMinimumCushionPercent: 101n,
  /** The OFT message type of a send that carries a compose message (SEND_AND_CALL), whose enforced options are read. */
  sendAndCallMsgType: 2,
  /** The composer's own Stargate return option (`_returnParam`): lzReceive 450,000 gas on BSC. */
  returnReceiveGas: 450_000n,
  /** Native credit for the later Stargate return is the current quote plus this margin; unused credit is refunded
   *  to the owner on Ethereum (`refundNative`). */
  returnFundingMarginBps: 5_000n,
  priceScale: 10n ** 18n,
  usdScale: 10n ** 12n,
  bscUsdtScale: 10n ** 12n,
  quoteLifetimeMs: 30_000,
} as const;

/** Live Ethereum mainnet `BscRedeemComposer` address pinned client-side for BNB Chain redemption (`CRV-FC4-08`). */
export const MAINNET_BSC_REDEEM_COMPOSER = getAddress("0x3bbef9a3dd57861Cdae35E1C88254BC5bf91530C");

/** Reviewed Ethereum dependencies of the composer (`config/bsc-redeem-mainnet.draft.json`), checked against its
 *  immutables on every quote and status read. */
export const REDEEM_COMPOSER_BINDINGS = {
  endpoint: getAddress("0x1a44076050125825900e736c501f859c50fE728c"),
  shareAdapter: getAddress("0x9022D706D15273865DbF3deAa34d0DdC465524aB"),
  vault: getAddress("0xAF559d1D59B33ca4b950AB2091372Af8a773E234"),
  usdfr: getAddress("0xcC07e7c4E5E35AFFD47b351E420A22C667D7f83d"),
  usdc: getAddress("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"),
  usdt: getAddress("0xdAC17F958D2ee523a2206206994597C13D831ec7"),
  controller: getAddress("0x50aC018eb6400F247ffe0fa7F1D4e0e900CdB47C"),
  queue: getAddress("0xa3a91Cf083B76bCc1a963C81A2977c8F7350d1f8"),
  usdtPool: getAddress("0x933597a323Eb81cAe705C5bC29985172fd5A3973"),
  router: getAddress("0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45"),
  quoter: getAddress("0x61fFE014bA17989E743c5F6cB21bF9697530B21e"),
  compliance: getAddress("0x1f9491817a039A0Cc9781994F7B9E507ebAee062"),
  bscEid: 30102,
  swapFee: 100,
} as const;
/**
 * Queue settlement freezes on Ethereum (Corrovera BA-E1-04 with BF-SW-02), read exactly as Forest Road's executor reads
 * them (`bsc-redeem-executor/src/chain.ts`): the reserve's `reserveLossExitsLocked()`, and sUSDfr's
 * `unresolvedPastDueExposure()` only while the queue runs an implementation whose `closeEpoch` freezes on it. The
 * addresses agree with `contracts/deployments/1-production-v2.json` (`.reserves`, `.vault`).
 */
export const REDEEM_FREEZE_READS = {
  reserves: getAddress("0x8317736611B542DDb4A820fE344b621A904BdD48"),
  vault: REDEEM_COMPOSER_BINDINGS.vault,
  /** The ERC-1967 implementation slot, where the queue proxy keeps its implementation. */
  implementationSlot: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as Hex,
} as const;
/**
 * The RedemptionQueue implementations this page has been reviewed against, keyed by ERC-1967 implementation address,
 * exactly like the executor's `REVIEWED_QUEUE_IMPLEMENTATIONS` (a test compares the two). `pastDueFreeze` says whether
 * that implementation's `closeEpoch` freezes on sUSDfr's unresolved past-due exposure. `0xf37c...d9c1` is the v2
 * deployment's `impl_queue`. `0x35E3...fE4a` is the LMV release's RedemptionQueue implementation, listed with the
 * executor's entry after the bytecode check of 24 November 2026: its deployed runtime (code hash 0x9c034d19...1664) is
 * byte for byte LMV's source build of that contract, and its `closeEpoch` freezes on past-due exposure, so
 * `pastDueFreeze` is true. Listing it before the LMV upgrade executes is safe: until the queue proxy points at it, the
 * v2 entry applies. Any other implementation reads as "unknown".
 */
export const REDEEM_REVIEWED_QUEUE_IMPLEMENTATIONS: ReadonlyMap<Address, {readonly pastDueFreeze: boolean}> = new Map<Address, {readonly pastDueFreeze: boolean}>([
  [getAddress("0xF37ccE1ff57F91504252C6cBb9CA9c481c80D9c1"), Object.freeze({pastDueFreeze: false})],
  [getAddress("0x35E39a47DF8aFE08F953FfA0E81C8C82C925fE4a"), Object.freeze({pastDueFreeze: true})],
]);
export const REDEEM_FREEZE_ABI = parseAbi([
  "function reserveLossExitsLocked() view returns (bool)",
  "function unresolvedPastDueExposure() view returns (uint256)",
]);
/** The queue's own reads this page makes: its minimum admission value and its pause (`requestRedeem` is `whenNotPaused`). */
export const REDEEM_QUEUE_ABI = parseAbi([
  "function minRedemptionValue() view returns (uint256)",
  "function paused() view returns (bool)",
]);
/** BNB Chain Stargate USDT pool, where the return is credited (`OFTReceived`). */
export const BSC_USDT_POOL = getAddress("0x138EB30f73BC423c6455C53df6D89CB01d9eBc63");
export const BSC_USDT = getAddress("0x55d398326f99059fF775485246999027B3197955");

export const REDEEM_STATES = ["None", "Held", "Queued", "Completed", "Recovered"] as const;
export type RedeemState = typeof REDEEM_STATES[number];

/** Reads only. `quoteParOnBsc` is deliberately absent: it is not `view` and is called only with eth_call through
 *  `REDEEM_QUOTE_ABI`. */
export const REDEEM_VIEW_ABI = parseAbi([
  "function paused() view returns (bool)",
  "function endpoint() view returns (address)",
  "function shareAdapter() view returns (address)",
  "function shares() view returns (address)",
  "function usdfr() view returns (address)",
  "function usdc() view returns (address)",
  "function usdt() view returns (address)",
  "function controller() view returns (address)",
  "function queue() view returns (address)",
  "function usdtPool() view returns (address)",
  "function router() view returns (address)",
  "function quoter() view returns (address)",
  "function compliance() view returns (address)",
  "function bscEid() view returns (uint32)",
  "function swapFee() view returns (uint24)",
  "function minUsdtPerUsdfrFloor() view returns (uint256)",
  "function MAX_MIN_USDT_PER_USDFR() view returns (uint256)",
  "function PAR_EXCLUSIVITY() view returns (uint256)",
  "function minReturnCredit() view returns (uint256)",
  "function MIN_QUEUE_GAS() view returns (uint256)",
  "function requests(bytes32 guid) view returns (address owner, uint8 state, uint16 swapSlippageBps, uint16 bridgeFeeBps, bool validTerms, uint256 shares, uint256 queueId, uint256 nativeCredit, bytes32 returnGuid, uint256 usdtSent, uint256 usdtReceived)",
  "function minUsdtPerUsdfr(bytes32 guid) view returns (uint256)",
  "function soldAtMarket(bytes32 guid) view returns (bool)",
  "function settledSeenAt(bytes32 guid) view returns (uint256)",
  // Corrovera addendum review (20 November 2026), BA-E1-02: governance's last unpause; the window counts from the later
  // of the note and this, as the contract counts it.
  "function lastUnpausedAt() view returns (uint256)",
  "function floorUsdt(uint256 usdfrAmount, uint256 minPrice) pure returns (uint256)",
  "function executorMarketBlock() view returns (bool controllerPaused, bool reservePaused, uint256 custodyShortfall, uint256 unratifiedArmId, uint256 openIncidentId)",
]);
/** eth_call only. Never part of a write ABI. */
export const REDEEM_QUOTE_ABI = parseAbi([
  "function quoteParOnBsc(bytes32 guid) returns (uint256 usdcAtPar, uint256 usdtOut, uint256 bscReceipt, uint256 minimumUsdt)",
]);
export const REDEEM_ERRORS_ABI = parseAbi([
  "error InvalidConfiguration()", "error NotEndpoint()", "error WrongAdapter()", "error WrongSource()", "error BadEnvelope()",
  "error DuplicateGuid()", "error WrongState()", "error InvalidTerms()", "error NotSelf()", "error NotOwner()", "error ComplianceHold()",
  "error SharesNotFunded()", "error QueueMismatch()", "error NotFullySettled()", "error AmountMismatch()",
  "error InsufficientNativeCredit(uint256 required, uint256 available)", "error BadReturnQuote()", "error NativeRefundFailed()",
  "error UnauthorizedMarketCaller(address caller)", "error BelowUserFloor(uint256 usdtReceivedOnBsc, uint256 minimumUsdt)",
  "error ParAttemptGasTooLow(uint256 available, uint256 required)", "error ParAttemptStarved()",
  "error ExecutorMarketSaleSuspended(bool controllerPaused, bool reservePaused, uint256 custodyShortfall, uint256 unratifiedArmId, uint256 openIncidentId)",
  "error ExecutorMarketSaleNotEligible(bytes4 parRefusal)", "error ParCompletionReserved(uint256 openToAnyoneAt)",
  "error SettlementAlreadyNoted(uint256 openToAnyoneAt)", "error EnforcedPause()",
  // Corrovera BF-EA-01 (21 Nov 2026): retryQueue admits only the request's owner or EXECUTOR_ROLE.
  "error AccessControlUnauthorizedAccount(address account, bytes32 neededRole)",
  // FA-X3-01: a compose must carry the minimum return credit and enough gas; review L-01's funded completion.
  "error ReturnCreditTooLow(uint256 provided, uint256 required)", "error QueueGasTooLow(uint256 available, uint256 required)",
  "error QueueAttemptStarved(uint256 gasBefore, uint256 gasAfter)", "error SponsorRefundFailed()",
  // Bubbled from the queue, controller, reserve and points hook on the par leg.
  "error Controller_NotKYCAllowed(address account)", "error Controller_SlippageExceeded(uint256 out, uint256 minOut)",
  "error ReserveManager_InsufficientIdleValue(uint256 requestedValue, uint256 idleValue)",
]);
/** The owner's and anyone's Ethereum writes. `quoteParOnBsc` is not here by design. */
export const REDEEM_WRITE_ABI = [...parseAbi([
  "function noteSettled(bytes32 guid) returns (uint256 openToAnyoneAt)",
  "function complete(bytes32 guid)",
  "function completeWithMarketFallback(bytes32 guid)",
  "function retryQueue(bytes32 guid) returns (bool queued)",
  "function fundRequest(bytes32 guid) payable",
  "function refundNative(bytes32 guid)",
  "function recoverHeldShares(bytes32 guid)",
  "function recoverSettledUsdfr(bytes32 guid)",
]), ...REDEEM_ERRORS_ABI] as const;
export type RedeemWriteName = "noteSettled" | "complete" | "completeWithMarketFallback" | "retryQueue" | "fundRequest" | "refundNative" | "recoverHeldShares" | "recoverSettledUsdfr";
/** Forest Road's executor only (`EXECUTOR_ROLE`): the site never sends it. Listed so the compiled-ABI check covers the
 *  whole completion surface, and so its event can be decoded: the executor pays only a request's return-fee shortfall
 *  and the unused value returns to it in the same call (review L-01). */
export const REDEEM_EXECUTOR_ABI = parseAbi([
  "function completeFunded(bytes32 guid) payable",
  "event ReturnFeeSponsored(bytes32 indexed guid, address indexed sponsor, uint256 used, uint256 returned)",
]);
/** The BNB Chain OFT's enforced options (OAppOptionsType3), read before every redemption quote. */
export const OFT_OPTIONS_ABI = parseAbi(["function enforcedOptions(uint32 eid, uint16 msgType) view returns (bytes enforcedOption)"]);
export const REDEEM_EVENTS_ABI = parseAbi([
  "event ExitReceived(bytes32 indexed guid, address indexed owner, uint256 shares, uint256 nativeCredit)",
  "event ExitTerms(bytes32 indexed guid, uint16 swapSlippageBps, uint16 bridgeFeeBps, uint256 minUsdtPerUsdfr)",
  "event ExitHeld(bytes32 indexed guid, bytes4 reason)",
  "event ExitQueued(bytes32 indexed guid, address indexed owner, uint256 indexed queueId, uint256 shares)",
  "event ExitCompleted(bytes32 indexed guid, address indexed owner, bytes32 indexed returnGuid, uint256 usdfrClaimed, uint256 usdcRedeemed, uint256 usdtSent, uint256 usdtReceived, uint256 nativeFee)",
  "event ExitSoldAtMarket(bytes32 indexed guid, address indexed owner, bytes32 indexed returnGuid, uint256 usdfrSold, uint256 usdcBought, uint256 usdtSent, uint256 usdtReceived, uint256 nativeFee, uint256 minimumUsdt)",
  "event ExitSettlementNoted(bytes32 indexed guid, uint256 seenAt, uint256 openToAnyoneAt)",
  "event ExitRecovered(bytes32 indexed guid, address indexed owner, address token, uint256 amount)",
]);
export const OFT_SEND_ABI = parseAbi([
  "function quoteOFT((uint32 dstEid, bytes32 to, uint256 amountLD, uint256 minAmountLD, bytes extraOptions, bytes composeMsg, bytes oftCmd) p) view returns ((uint256 minAmountLD, uint256 maxAmountLD) limit, (int256 feeAmountLD, string description)[] fees, (uint256 amountSentLD, uint256 amountReceivedLD) receipt)",
  "function quoteSend((uint32 dstEid, bytes32 to, uint256 amountLD, uint256 minAmountLD, bytes extraOptions, bytes composeMsg, bytes oftCmd) p, bool payInLzToken) view returns ((uint256 nativeFee, uint256 lzTokenFee) fee)",
  "function send((uint32 dstEid, bytes32 to, uint256 amountLD, uint256 minAmountLD, bytes extraOptions, bytes composeMsg, bytes oftCmd) p, (uint256 nativeFee, uint256 lzTokenFee) fee, address refundAddress) payable returns ((bytes32 guid, uint64 nonce, (uint256 nativeFee, uint256 lzTokenFee) fee) message, (uint256 amountSentLD, uint256 amountReceivedLD) receipt)",
  "event OFTSent(bytes32 indexed guid, uint32 dstEid, address indexed fromAddress, uint256 amountSentLD, uint256 amountReceivedLD)",
  "error AddressBlocked(address account)", "error EnforcedPause()",
  "error RateLimitExceeded(uint32 eid, bool inbound, uint256 amountSD, uint256 availableSD)",
  "error SlippageExceeded(uint256 amountLD, uint256 minAmountLD)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
]);

export type RedeemTerms = {swapBps: bigint; bridgeBps: bigint; floor: bigint};

/** "0.99" to 0.99e18, refusing anything outside the composer's own [0.95, 0.995] window or finer than 1e-6. */
export function parseFloor(text: string): bigint | null {
  if (!/^0?\.\d{1,6}$/.test(text.trim())) return null;
  const value = parseUnits(text.trim().replace(/^\./, "0."), 18);
  return value >= REDEEM.minFloor && value <= REDEEM.maxFloor ? value : null;
}
export function formatFloor(floor: bigint): string {
  const s = (floor * 1_000_000n / REDEEM.priceScale).toString().padStart(7, "0");
  return `${s.slice(0, -6)}.${s.slice(-6)}`.replace(/0+$/, "").replace(/\.$/, ".0");
}

/** Mirrors the composer's `_recordTerms`: anything outside these bounds is held at intake, never queued. */
export function assertTerms(t: RedeemTerms) {
  if (t.swapBps < 0n || t.swapBps > REDEEM.maxBps || t.bridgeBps < 0n || t.bridgeBps > REDEEM.maxBps) throw new Error("Slippage bounds must be between 0% and 3%.");
  if (t.floor < REDEEM.minFloor || t.floor > REDEEM.maxFloor) throw new Error("Your minimum price must be between 0.95 and 0.995 USDT per USDfr.");
}

/** The compose payload: exactly abi.encode(uint256 swapSlippageBps, uint256 bridgeFeeBps, uint256 minUsdtPerUsdfr). */
export function redeemPayload(t: RedeemTerms): Hex {
  assertTerms(t);
  return encodeAbiParameters([{type: "uint256"}, {type: "uint256"}, {type: "uint256"}], [t.swapBps, t.bridgeBps, t.floor]);
}

/** BSC shares (18 decimals) in whole shared units: the OFT removes anything below 1e12 base units. */
export function redeemableShares(bscShares: bigint): bigint {
  if (bscShares <= 0n) throw new Error("Enter an amount greater than zero.");
  const whole = bscShares / BRIDGE.sourceDust * BRIDGE.sourceDust;
  if (whole === 0n) throw new Error("Amount is below bridge precision.");
  return whole;
}
/** The Ethereum (24-decimal) shares that arrive for a BSC amount. */
export function ethereumShares(bscShares: bigint): bigint {return bscShares * 10n ** 6n;}

/** The LayerZero executor's totals for one options string, as its fee library and executor add them up: every lzReceive
 *  option's gas, and lzCompose index 0's gas and value. */
export type ExecutorOptionTotals = {receiveGas: bigint; receiveValue: bigint; composeGas: bigint; composeValue: bigint};
/** Raised for options this page does not recognise. The redemption is then refused, never guessed. */
export class UnrecognisedOptions extends Error {}

/**
 * Decodes type-3 executor options exactly as LayerZero's `ExecutorOptions` does: `0x0003`, then repeated
 * [worker id uint8][size uint16][option type uint8][option]. Empty bytes are "no options". Anything else this flow has
 * no reason to meet (another worker, native drop, ordered execution, a compose index other than 0, a malformed length)
 * is refused rather than interpreted.
 */
export function executorOptionTotals(options: Hex): ExecutorOptionTotals {
  if (typeof options !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(options) || options.length > 2 + 2 * 1024) throw new UnrecognisedOptions("Unreadable options.");
  const b = hexToBytes(options);
  const totals = {receiveGas: 0n, receiveValue: 0n, composeGas: 0n, composeValue: 0n};
  if (b.length === 0) return totals;
  const u = (at: number, n: number) => {let x = 0n; for (let i = 0; i < n; i++) x = (x << 8n) | BigInt(b[at + i]); return x;};
  if (b.length < 2 || u(0, 2) !== 3n) throw new UnrecognisedOptions("Not type-3 options.");
  let cursor = 2;
  while (cursor < b.length) {
    if (cursor + 4 > b.length) throw new UnrecognisedOptions("Truncated option.");
    const worker = b[cursor], size = Number(u(cursor + 1, 2)), type = b[cursor + 3];
    const start = cursor + 4, end = cursor + 3 + size;
    if (worker !== 1) throw new UnrecognisedOptions("An option for another worker.");
    if (size < 1 || end > b.length) throw new UnrecognisedOptions("Truncated option.");
    const length = end - start;
    if (type === 1) {
      if (length !== 16 && length !== 32) throw new UnrecognisedOptions("Malformed lzReceive option.");
      totals.receiveGas += u(start, 16);
      totals.receiveValue += length === 32 ? u(start + 16, 16) : 0n;
    } else if (type === 3) {
      if (length !== 18 && length !== 34) throw new UnrecognisedOptions("Malformed lzCompose option.");
      if (u(start, 2) !== 0n) throw new UnrecognisedOptions("A compose option for another index.");
      totals.composeGas += u(start + 2, 16);
      totals.composeValue += length === 34 ? u(start + 18, 16) : 0n;
    } else throw new UnrecognisedOptions("An executor option this flow does not use.");
    cursor = end;
  }
  return totals;
}

/** The enforced SEND_AND_CALL options carry everything a redemption needs (owner decision W-D1, 24 November 2026): at
 *  least 400,000 lzReceive gas, at least 3,000,000 lzCompose gas, and a compose value of at least the composer's
 *  `minReturnCredit`, at most twice it and never above 0.01 ETH. The upper bounds guard against a governance
 *  misconfiguration that would have every redeemer prepay a large, strippable credit (Corrovera BP-W1-02). For the same
 *  reason the lzReceive option must carry no native value: that value would be prepaid in every redeemer's fee and land
 *  with the adapter, not in the request's credit (round E review L-1). The live entry carries none. */
export function enforcedOptionsSuffice(t: ExecutorOptionTotals, minReturnCredit: bigint): boolean {
  return t.receiveValue === 0n && t.receiveGas >= REDEEM.receiveGas && t.composeGas >= REDEEM.composeGas && t.composeValue >= minReturnCredit
    && t.composeValue <= 2n * minReturnCredit && t.composeValue <= REDEEM.maxComposeValue;
}

/** The site adds no options of its own (W-D1): the compose arrives with the enforced value, read from chain. */
export type RedeemOptions = {mode: "enforced"; composeValueWei: bigint};
/** Raised when the bridge's enforced entry is readable but does not carry what a redemption needs. */
export class OptionsNotEnforced extends UnrecognisedOptions {}
export function assertMinReturnCredit(minReturnCredit: bigint) {
  if (minReturnCredit < REDEEM.minReturnCreditLowerBound || minReturnCredit > REDEEM.minReturnCreditUpperBound) throw new Error("The redemption contract's minimum return credit is outside its own bounds.");
}
export function redeemOptionsFor(enforced: Hex, minReturnCredit: bigint): RedeemOptions {
  assertMinReturnCredit(minReturnCredit);
  const t = executorOptionTotals(enforced);
  if (!enforcedOptionsSuffice(t, minReturnCredit)) throw new OptionsNotEnforced("The bridge does not yet enforce delivery options a redemption needs.");
  return {mode: "enforced", composeValueWei: t.composeValue};
}

/** The OFT SendParam that delivers `bscShares` to the composer with the owner's terms and no options of its own: the
 *  enforced ones carry the receive and compose gas and the compose value. */
export function redeemSendParam(composer: Address, bscShares: bigint, terms: RedeemTerms, options: RedeemOptions): SendParam {
  const amount = redeemableShares(bscShares);
  if (options.mode !== "enforced") throw new UnrecognisedOptions("A redemption carries only the bridge's enforced options.");
  const send: SendParam = {dstEid: BRIDGE.ethereumEid, to: recipientWord(composer), amountLD: amount, minAmountLD: amount,
    extraOptions: "0x", composeMsg: redeemPayload(terms), oftCmd: "0x"};
  assertComposerRecipient(send, composer);
  return send;
}

/** A compose message the composer accepts as a redemption: exactly abi.encode of three uint256 terms within bounds. */
export function isRedeemPayload(composeMsg: Hex): boolean {
  if (typeof composeMsg !== "string" || !/^0x[0-9a-fA-F]{192}$/.test(composeMsg)) return false;
  const [swapBps, bridgeBps, floor] = decodeAbiParameters([{type: "uint256"}, {type: "uint256"}, {type: "uint256"}], composeMsg);
  try {assertTerms({swapBps, bridgeBps, floor}); return true;} catch {return false;}
}
/** FA-X3-04: an OFT send to the composer without a redemption payload is never recorded, and the composer has no sweep,
 *  so its sUSDfr would stay there for good. Every OFT send this site builds to the composer passes through this check. */
export function assertComposerRecipient(send: Pick<SendParam, "to" | "composeMsg">, composer: Address) {
  if (send.to.toLowerCase() !== recipientWord(composer).toLowerCase()) return;
  if (!isRedeemPayload(send.composeMsg)) throw new Error("This would send sUSDfr to the redemption contract without a redemption request. The contract would not record it and has no way to return it, so nothing was sent.");
}

/** The composer's `floorUsdt`: ceil(usdfr x minPrice / (1e18 x 1e12)), Stargate's 6 shared decimals. */
export function floorUsdt(usdfrAmount: bigint, minPrice: bigint): bigint {
  if (usdfrAmount < 0n || minPrice < 0n) throw new Error("Invalid floor input.");
  const d = REDEEM.priceScale * REDEEM.usdScale;
  return (usdfrAmount * minPrice + d - 1n) / d;
}
/** A Stargate shared-decimal receipt as BSC USDT base units (18 decimals). */
export function bscUsdt(shared: bigint): bigint {return shared * REDEEM.bscUsdtScale;}
/** USDT on BSC per USDfr, 18 decimals, rounded down: what a receipt actually pays per USDfr claimed. */
export function pricePerUsdfr(sharedReceipt: bigint, usdfrAmount: bigint): bigint | null {
  return usdfrAmount > 0n ? sharedReceipt * REDEEM.usdScale * REDEEM.priceScale / usdfrAmount : null;
}
/** The native credit to send for the later Stargate return: the current quote plus the reviewed margin. */
export function returnFunding(quotedReturnFee: bigint): bigint {
  if (quotedReturnFee <= 0n) throw new Error("No return fee was quoted.");
  return quotedReturnFee + (quotedReturnFee * REDEEM.returnFundingMarginBps + 9_999n) / 10_000n;
}

/**
 * What the owner should be told about 1:1 against their floor (re-review N-01). `parReceipt` and `minimum` are both
 * in Stargate's 6 shared decimals. Par completes only if parReceipt >= minimum; otherwise `complete()` and the
 * executor revert `BelowUserFloor`, and only the owner's own `completeWithMarketFallback` can complete, by a market
 * sale that is never below the floor.
 */
export type ParAdvice = {meetsFloor: boolean; parReceipt: bigint; minimum: bigint; shortfall: bigint};
export function parAdvice(parReceipt: bigint, minimum: bigint): ParAdvice {
  const meetsFloor = parReceipt >= minimum;
  return {meetsFloor, parReceipt, minimum, shortfall: meetsFloor ? 0n : minimum - parReceipt};
}
/** Before sending: does the chosen floor sit above what 1:1 delivers today (per USDfr) while still within 0.995? */
export function floorAboveParToday(floor: bigint, parPricePerUsdfr: bigint | null): boolean {
  return parPricePerUsdfr !== null && floor > parPricePerUsdfr && floor <= REDEEM.maxFloor;
}

export type RedeemRequest = {
  owner: Address; state: RedeemState; swapSlippageBps: number; bridgeFeeBps: number; validTerms: boolean; shares: bigint;
  queueId: bigint; nativeCredit: bigint; returnGuid: Hex; usdtSent: bigint; usdtReceived: bigint;
};
export function decodeRequest(t: readonly [Address, number, number, number, boolean, bigint, bigint, bigint, Hex, bigint, bigint]): RedeemRequest {
  const state = REDEEM_STATES[Number(t[1])];
  if (!state) throw new Error("Unknown redemption state.");
  return {owner: getAddress(t[0]), state, swapSlippageBps: Number(t[2]), bridgeFeeBps: Number(t[3]), validTerms: t[4], shares: t[5],
    queueId: t[6], nativeCredit: t[7], returnGuid: t[8], usdtSent: t[9], usdtReceived: t[10]};
}

export type RedeemPhase =
  | "in-flight" | "held" | "held-invalid" | "queued" | "settled-unnoted" | "settled-reserved" | "settled-open"
  | "completed-par" | "completed-market" | "delivered-par" | "delivered-market" | "recovered";

export type RedeemView = {
  request: RedeemRequest; floor: bigint; soldAtMarket: boolean; settledSeenAt: bigint; lastUnpausedAt: bigint;
  queue: {remaining: bigint; claimable: bigint} | null; delivered: boolean;
};
/** The lifecycle phase at Ethereum time `now` (seconds). */
export function redeemPhase(v: RedeemView, now: bigint): RedeemPhase {
  const r = v.request;
  switch (r.state) {
    case "None": return "in-flight";
    case "Held": return r.validTerms ? "held" : "held-invalid";
    case "Recovered": return "recovered";
    case "Completed": return v.soldAtMarket ? (v.delivered ? "delivered-market" : "completed-market") : (v.delivered ? "delivered-par" : "completed-par");
    case "Queued": {
      const settled = !!v.queue && v.queue.remaining === 0n && v.queue.claimable > 0n;
      if (!settled) return "queued";
      const open = openToAnyoneAt(v.settledSeenAt, v.lastUnpausedAt);
      if (open === null) return "settled-unnoted";
      return now < open ? "settled-reserved" : "settled-open";
    }
  }
}
/** When `complete` opens to every caller, or null before `noteSettled`: 24 hours after the later of the note and the
 *  contract's last unpause (`lastUnpausedAt`, read from its state; Corrovera BA-E1-02), exactly as the contract counts
 *  it, so a pause never makes the page announce the window early. */
export function openToAnyoneAt(settledSeenAt: bigint, lastUnpausedAt: bigint): bigint | null {
  if (settledSeenAt === 0n) return null;
  return (settledSeenAt > lastUnpausedAt ? settledSeenAt : lastUnpausedAt) + REDEEM.exclusivitySeconds;
}

export const PHASE_COPY: Record<RedeemPhase, string> = {
  "in-flight": "Sent from BNB Chain. Waiting for LayerZero to deliver it to Ethereum.",
  "held": "Received on Ethereum but not admitted to the redemption queue. You or Forest Road's executor can retry admission; you can also take your sUSDfr back on Ethereum.",
  "held-invalid": "Received on Ethereum with terms the contract does not accept. Only you can recover the sUSDfr, on Ethereum.",
  "queued": "In the Ethereum redemption queue. It fills in order as liquidity allows.",
  "settled-unnoted": "Fully settled in the queue. It is ready to complete once its settlement is noted.",
  "settled-reserved": "Fully settled. For 24 hours only you or Forest Road's executor can complete it.",
  "settled-open": "Fully settled. The 24-hour window has passed, so anyone may complete it at 1:1.",
  "completed-par": "Completed at 1:1. USDT is on its way to BNB Chain.",
  "completed-market": "Completed by a market sale at or above your minimum price. USDT is on its way to BNB Chain.",
  "delivered-par": "Completed at 1:1 and delivered on BNB Chain.",
  "delivered-market": "Completed by a market sale and delivered on BNB Chain.",
  "recovered": "Recovered on Ethereum. Nothing was sent to BNB Chain.",
};

const ERROR_COPY: Record<string, string> = {
  WrongState: "This request is not in a state that allows that action. Refresh its status.",
  InvalidTerms: "This request's terms were not accepted, so it can only be recovered on Ethereum.",
  NotOwner: "Only the wallet that sent this redemption can do that.",
  ComplianceHold: "This wallet, or the redemption contract, is not currently allowed by the KYC and sanctions registry. Completion is refused on chain. You can still recover on Ethereum where the contract allows it.",
  NotFullySettled: "The redemption queue has not fully settled this request yet.",
  AmountMismatch: "A measured amount did not match. Nothing was changed. Refresh and try again.",
  InsufficientNativeCredit: "This request's ETH credit cannot pay the current fee to send USDT to BNB Chain. Add ETH credit to the request, then try again.",
  BadReturnQuote: "The USDT bridge quote is outside this request's bridge-fee bound. Try again later.",
  NativeRefundFailed: "Your wallet refused the ETH refund.",
  UnauthorizedMarketCaller: "Only the request's owner or Forest Road's executor can use the market fallback.",
  AccessControlUnauthorizedAccount: "Only this request's owner or Forest Road's executor can retry its queue admission. Connect the wallet that sent this redemption.",
  BelowUserFloor: "The USDT that would arrive on BNB Chain is below your minimum price, so the contract refused. If 1:1 misses your floor, use Complete with market fallback; it never pays below your floor.",
  ParAttemptGasTooLow: "Too little gas was supplied to attempt 1:1. Retry; the page sets a sufficient gas limit.",
  ParAttemptStarved: "The 1:1 attempt ran out of gas. Retry with the gas limit the page sets.",
  ReturnCreditTooLow: "This redemption reached Ethereum with less ETH credit for the USDT return than the redemption contract requires, so it was not admitted. Its sUSDfr waits at the LayerZero endpoint on Ethereum until the delivery step is run again with at least the minimum ETH credit. Contact Forest Road if it does not complete.",
  QueueGasTooLow: "Too little gas was supplied to attempt queue admission, so nothing was recorded. Retry; the page sets a sufficient gas limit.",
  QueueAttemptStarved: "Queue admission ran out of gas, so nothing was recorded. Retry with the gas limit the page sets.",
  SponsorRefundFailed: "The unused ETH could not be returned to the sender of this completion, so the whole completion was undone. Nothing changed.",
  ExecutorMarketSaleSuspended: "Forest Road's executor cannot sell at market while the protocol is paused or a custody incident is open.",
  ExecutorMarketSaleNotEligible: "The executor may sell at market only when the reserve is short of USDC.",
  ParCompletionReserved: "For 24 hours after settlement is noted, only the owner or Forest Road's executor can complete this request.",
  SettlementAlreadyNoted: "Settlement has already been noted for this request.",
  EnforcedPause: "The BNB Chain redemption route is paused by its guardian. Recovery on Ethereum stays available.",
  Controller_NotKYCAllowed: "The redemption controller refused an address that is not KYC-allowed.",
  Controller_SlippageExceeded: "1:1 redemption would pay less than par right now, so it was refused.",
  ReserveManager_InsufficientIdleValue: "The reserve does not hold enough idle USDC for 1:1 right now. Wait, or use Complete with market fallback.",
  AddressBlocked: "This address is on the sanctions block list for bridged sUSDfr.",
  RateLimitExceeded: "The bridge's hourly limit is used up for this amount. Try a smaller amount or wait.",
  SlippageExceeded: "The bridge would deliver less than the minimum. Refresh the quote.",
  ERC20InsufficientBalance: "Your sUSDfr balance is below this amount.",
};
export function redeemErrorCopy(errorName: string): string | null {return ERROR_COPY[errorName] ?? null;}

/** Composer reverts to plain English with their figures; anything else falls back to the shared protocol decoder. A
 *  decoder failure never takes the screen down (Corrovera BP-W1-08): it falls back to the shared decoder, then to a
 *  fixed message. */
export function decodeRedeemWriteError(err: unknown): DecodedError {
  try {return decodeComposerRevert(err) ?? decodeWriteError(err);}
  catch {
    try {return decodeWriteError(err);}
    catch {return {errorName: null, message: "The transaction was refused, and its reason could not be shown."};}
  }
}
function decodeComposerRevert(err: unknown): DecodedError | null {
  if (!(err instanceof BaseError)) return null;
  const revert = err.walk(e => e instanceof ContractFunctionRevertedError);
  if (!(revert instanceof ContractFunctionRevertedError)) return null;
  const name = revert.data?.errorName ?? null;
  const args = (revert.data?.args ?? []) as readonly unknown[];
  if (name === "BelowUserFloor" && typeof args[0] === "bigint" && typeof args[1] === "bigint") {
    return {errorName: name, message: `1:1 would deliver ${fmtUsdt(args[0])} USDT on BNB Chain, below your minimum of ${fmtUsdt(args[1])} USDT, so the contract refused. Use Complete with market fallback: it sells at market and never pays below your minimum.`};
  }
  if (name === "ParCompletionReserved" && typeof args[0] === "bigint") {
    return {errorName: name, message: args[0] === 0n ? "Settlement has not been noted yet. Note settlement first; the 24-hour owner window then starts." : `Only the owner or Forest Road's executor can complete this request until ${utc(args[0])}.`};
  }
  if (name === "InsufficientNativeCredit" && typeof args[0] === "bigint" && typeof args[1] === "bigint") {
    return {errorName: name, message: `The fee to send USDT to BNB Chain is ${formatEther(args[0])} ETH, but this request holds ${formatEther(args[1])} ETH of credit. Add ETH credit to the request, then try again.`};
  }
  if (name === "ReturnCreditTooLow" && typeof args[0] === "bigint" && typeof args[1] === "bigint") {
    return {errorName: name, message: `This redemption reached Ethereum with ${formatEther(args[0])} ETH of credit for the USDT return, below the redemption contract's minimum of ${formatEther(args[1])} ETH, so it was not admitted. Its sUSDfr waits at the LayerZero endpoint on Ethereum until the delivery step is run again with at least ${formatEther(args[1])} ETH. Contact Forest Road if it does not complete.`};
  }
  if (name === "QueueGasTooLow" && typeof args[0] === "bigint" && typeof args[1] === "bigint") {
    return {errorName: name, message: `Queue admission needs ${args[1].toString()} gas in hand but had ${args[0].toString()}, so nothing was recorded. Retry; the page sets a sufficient gas limit.`};
  }
  if (name && redeemErrorCopy(name)) return {errorName: name, message: redeemErrorCopy(name)!};
  return null;
}
function fmtUsdt(shared: bigint) {return formatUnits(shared, 6);}
/** The largest time JavaScript's Date can show: 8,640,000,000,000 seconds after 1970 (Corrovera BP-W1-08). */
export const LATEST_SHOWABLE_SECONDS = 8_640_000_000_000n;
/** Seconds since 1970 as a UTC time, or a fixed phrase for a value no Date can show, so no chain value crashes the page. */
export function utc(seconds: bigint) {
  if (typeof seconds !== "bigint" || seconds < 0n || seconds > LATEST_SHOWABLE_SECONDS) return "a time this page cannot show";
  return new Date(Number(seconds) * 1000).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}
