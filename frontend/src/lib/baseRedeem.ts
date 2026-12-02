/**
 * Base redemption through `BaseRedeemComposer` on Ethereum + Circle CCTP V2 back to native Base USDC (6 decimals).
 * Zero native compose value: `BaseRedeemComposer.lzCompose` reverts `UnexpectedNativeValue` if `msg.value != 0`.
 */
import {BaseError, ContractFunctionRevertedError, decodeAbiParameters, decodeErrorResult, encodeAbiParameters, encodePacked, formatUnits, getAddress, hexToBytes, parseAbi, parseUnits, type Address, type Hex} from "viem";
import {BASE_BRIDGE, baseRecipientWord} from "./baseBridge";
import {revertDataOf} from "./bscRevert";
import {decodeWriteError, type DecodedError} from "./errors";

export const BASE_REDEEM = {
  minFloor: 950_000_000_000_000_000n,
  /** Matches `BaseRedeemComposer.MAX_MIN_USDC_PER_USDFR` (`0.999e18`). */
  maxFloor: 999_000_000_000_000_000n,
  maxCctpFeeBps: 300n,
  cctpFastThreshold: 1000n,
  cctpStandardThreshold: 2000n,
  exclusivitySeconds: 86_400n,
  minParAttemptGas: 3_000_000n,
  marketEntryGas: 6_000_000n,
  /** Matches `BaseBridgeConfig.ETH_REDEEM_COMPOSE_GAS` after FRV-BASE-02 (`3_000_000`). */
  composeGas: 3_000_000n,
  /** Matches `BaseBridgeConfig.ETH_RECEIVE_GAS` (`400_000`). */
  receiveGas: 400_000n,
  minQueueGas: 1_500_000n,
  retryQueueGas: 4_000_000n,
  sendAndCallMsgType: 2,
  priceScale: 10n ** 18n,
  usdScale: 10n ** 12n,
  quoteLifetimeMs: 30_000,
} as const;

export const BASE_REDEEM_STATES = ["None", "Held", "Queued", "Completed", "Recovered"] as const;
export type BaseRedeemState = typeof BASE_REDEEM_STATES[number];

export const BASE_REDEEM_VIEW_ABI = parseAbi([
  "function paused() view returns (bool)",
  "function endpoint() view returns (address)",
  "function shareAdapter() view returns (address)",
  "function shares() view returns (address)",
  "function usdfr() view returns (address)",
  "function usdc() view returns (address)",
  "function controller() view returns (address)",
  "function queue() view returns (address)",
  "function tokenMessenger() view returns (address)",
  "function compliance() view returns (address)",
  "function baseEid() view returns (uint32)",
  "function baseDomain() view returns (uint32)",
  "function minUsdcPerUsdfrFloor() view returns (uint256)",
  "function MAX_MIN_USDC_PER_USDFR() view returns (uint256)",
  "function PAR_EXCLUSIVITY() view returns (uint256)",
  "function MIN_QUEUE_GAS() view returns (uint256)",
  "function requests(bytes32 guid) view returns (address owner, uint8 state, uint16 maxCctpFeeBps, uint32 minFinalityThreshold, bool validTerms, uint256 shares, uint256 queueId, uint256 usdcBurned, uint256 maxCctpFee)",
  "function minUsdcPerUsdfr(bytes32 guid) view returns (uint256)",
  "function soldAtMarket(bytes32 guid) view returns (bool)",
  "function settledSeenAt(bytes32 guid) view returns (uint256)",
  "function heldAt(bytes32 guid) view returns (uint256)",
  "function floorUsdc(uint256 usdfrAmount, uint256 minPrice) pure returns (uint256)",
  "function executorMarketBlock() view returns (bool controllerPaused, bool reservePaused, uint256 custodyShortfall, uint256 unratifiedArmId, uint256 openIncidentId)",
]);

/** Read-only `quoteParOnBase` ABI (`view` in `BaseRedeemComposer`). Kept separate from `BASE_REDEEM_WRITE_ABI`. */
export const BASE_REDEEM_QUOTE_ABI = parseAbi([
  "function quoteParOnBase(bytes32 guid) view returns (uint256 usdcAtPar, uint256 maxCctpFee, uint256 minBaseReceipt, uint256 minimumUsdc)",
]);

export const BASE_REDEEM_EVENTS_ABI = parseAbi([
  "event ExitReceived(bytes32 indexed guid, address indexed owner, uint256 shares)",
  "event ExitTerms(bytes32 indexed guid, uint16 maxCctpFeeBps, uint32 minFinalityThreshold, uint256 minUsdcPerUsdfr)",
  "event ExitHeld(bytes32 indexed guid, bytes4 reason)",
  "event ExitQueued(bytes32 indexed guid, address indexed owner, uint256 indexed queueId, uint256 shares)",
  "event ExitSettlementNoted(bytes32 indexed guid, uint256 seenAt, uint256 openToAnyoneAt)",
  "event ExitCompleted(bytes32 indexed guid, address indexed owner, uint256 usdfrClaimed, uint256 usdcBurned, uint256 maxCctpFee, uint32 minFinalityThreshold)",
  "event ExitSoldAtMarket(bytes32 indexed guid, address indexed owner, uint256 usdfrSold, uint256 usdcBurned, uint256 maxCctpFee, uint32 minFinalityThreshold, uint256 minimumUsdc)",
  "event ExitRecovered(bytes32 indexed guid, address indexed owner, address token, uint256 amount)",
  "event ExitReturnedToBase(bytes32 indexed guid, address indexed owner, uint256 shares, bytes32 returnGuid, uint256 nativeFee)",
]);

export const BASE_REDEEM_ERRORS_ABI = parseAbi([
  "error InvalidConfiguration()",
  "error NotEndpoint()",
  "error WrongAdapter()",
  "error WrongSource()",
  "error BadEnvelope()",
  "error DuplicateGuid()",
  "error WrongState()",
  "error InvalidTerms()",
  "error NotSelf()",
  "error NotOwner()",
  "error ComplianceHold()",
  "error SharesNotFunded()",
  "error QueueMismatch()",
  "error NotFullySettled()",
  "error AmountMismatch()",
  "error UnexpectedNativeValue(uint256 value)",
  "error UnauthorizedMarketCaller(address caller)",
  "error BelowUserFloor(uint256 netUsdcOut, uint256 minimumUsdc)",
  "error ParAttemptGasTooLow(uint256 available, uint256 required)",
  "error ParAttemptStarved()",
  "error QueueGasTooLow(uint256 available, uint256 required)",
  "error QueueAttemptStarved(uint256 gasBefore, uint256 gasAfter)",
  "error ExecutorMarketSaleSuspended(bool controllerPaused, bool reservePaused, uint256 custodyShortfall, uint256 unratifiedArmId, uint256 openIncidentId)",
  "error ExecutorMarketSaleNotEligible(bytes4 parRefusal)",
  "error ParCompletionReserved(uint256 openToAnyoneAt)",
  "error SettlementAlreadyNoted(uint256 openToAnyoneAt)",
  "error EnforcedPause()",
  "error Controller_NotKYCAllowed(address account)",
  "error Controller_SlippageExceeded(uint256 out, uint256 minOut)",
  "error ReserveManager_InsufficientIdleValue(uint256 requestedValue, uint256 idleValue)",
  "error HoldReturnDelayActive(uint256 openAt)",
  "error AdapterPaused()",
  "error InsufficientReturnFee(uint256 required, uint256 available)",
  "error SanctionedParty()",
  "error NativeTransferFailed()",
  "error RateAdapter_GuardianFrozen()",
  "error RateAdapter_Uninitialised()",
  "error RateAdapter_SourceFrozen(uint64 ethTimestamp)",
  "error RateAdapter_Stale(uint256 staleness, uint256 maxStaleness)",
  "error AddressBlocked(address account)",
  "error RateLimitExceeded(uint32 eid, bool inbound, uint256 amountSD, uint256 availableSD)",
  "error SlippageExceeded(uint256 amountLD, uint256 minAmountLD)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
]);

/** Ethereum writes for `BaseRedeemComposer` with full custom error ABI for viem revert decoding. `quoteParOnBase` is absent by design. */
export const BASE_REDEEM_WRITE_ABI = [
  ...parseAbi([
    "function noteSettled(bytes32 guid) returns (uint256 openToAnyoneAt)",
    "function complete(bytes32 guid)",
    "function completeWithMarketFallback(bytes32 guid)",
    "function retryQueue(bytes32 guid) returns (bool queued)",
    "function recoverHeldShares(bytes32 guid)",
    "function recoverSettledUsdfr(bytes32 guid)",
    "function returnHeldSharesToBase(bytes32 guid) payable",
  ]),
  ...BASE_REDEEM_ERRORS_ABI,
] as const;

export type BaseRedeemTerms = {
  maxCctpFeeBps: bigint;
  minFinalityThreshold: bigint;
  floor: bigint;
};

export function parseBaseRedeemFloor(text: string): bigint | null {
  if (!/^0?\.\d{1,6}$/.test(text.trim())) return null;
  const value = parseUnits(text.trim().replace(/^\./, "0."), 18);
  return value >= BASE_REDEEM.minFloor && value <= BASE_REDEEM.maxFloor ? value : null;
}

export function formatBaseRedeemFloor(floor: bigint): string {
  const s = ((floor * 1_000_000n) / BASE_REDEEM.priceScale).toString().padStart(7, "0");
  return `${s.slice(0, -6)}.${s.slice(-6)}`.replace(/0+$/, "").replace(/\.$/, ".0");
}

/** Validates coherence with `BaseRedeemComposer._recordTerms`: Standard (2000) requires 0 fee bps; Fast (1000) requires 1..300 bps. */
export function assertBaseRedeemTerms(t: BaseRedeemTerms): void {
  if (t.minFinalityThreshold === BASE_REDEEM.cctpStandardThreshold) {
    if (t.maxCctpFeeBps !== 0n) throw new Error("Standard CCTP transfer requires a 0% fee bound.");
  } else if (t.minFinalityThreshold === BASE_REDEEM.cctpFastThreshold) {
    if (t.maxCctpFeeBps < 1n || t.maxCctpFeeBps > BASE_REDEEM.maxCctpFeeBps) {
      throw new Error("Fast CCTP transfer requires a fee bound between 0.01% and 3%.");
    }
  } else {
    throw new Error("CCTP finality threshold must be 1000 (fast) or 2000 (standard).");
  }
  if (t.floor < BASE_REDEEM.minFloor || t.floor > BASE_REDEEM.maxFloor) {
    throw new Error("Minimum price must be between 0.95 and 0.999 USDC per USDfr.");
  }
  if (t.floor * 10_000n + t.maxCctpFeeBps * BASE_REDEEM.priceScale + BASE_REDEEM.priceScale > 10_000n * BASE_REDEEM.priceScale) {
    throw new Error("Minimum price plus CCTP fee bound must leave at least 1 bp headroom below par.");
  }
}

/** 96-byte compose payload for `BaseRedeemComposer`: abi.encode(uint256 maxCctpFeeBps, uint256 minFinalityThreshold, uint256 minUsdcPerUsdfr). */
export function baseRedeemPayload(t: BaseRedeemTerms): Hex {
  assertBaseRedeemTerms(t);
  return encodeAbiParameters(
    [{type: "uint256"}, {type: "uint256"}, {type: "uint256"}],
    [t.maxCctpFeeBps, t.minFinalityThreshold, t.floor],
  );
}

export function isBaseRedeemPayload(composeMsg: Hex): boolean {
  if (typeof composeMsg !== "string" || !/^0x[0-9a-fA-F]{192}$/.test(composeMsg)) return false;
  try {
    const [maxCctpFeeBps, minFinalityThreshold, floor] = decodeAbiParameters(
      [{type: "uint256"}, {type: "uint256"}, {type: "uint256"}],
      composeMsg,
    );
    assertBaseRedeemTerms({maxCctpFeeBps, minFinalityThreshold, floor});
    return true;
  } catch {
    return false;
  }
}

/** Base shares (18 decimals) stripped of unbridgeable OFT dust (below 1e12). */
export function baseRedeemableShares(baseShares18: bigint): bigint {
  if (baseShares18 <= 0n) throw new Error("Enter an amount greater than zero.");
  const whole = (baseShares18 / BASE_BRIDGE.baseShareDust) * BASE_BRIDGE.baseShareDust;
  if (whole === 0n) throw new Error("Amount is below bridge precision.");
  return whole;
}

export type BaseExecutorOptionTotals = {receiveGas: bigint; receiveValue: bigint; composeGas: bigint; composeValue: bigint};

/** Raised when Base OFT enforced options are unreadable or unsupported. */
export class BaseUnrecognisedOptions extends Error {}
/** Raised when on-chain enforced SEND_AND_CALL options do not cover Base redemption gas or carry non-zero value. */
export class BaseOptionsNotEnforced extends BaseUnrecognisedOptions {}

/** Decodes LayerZero V2 Type-3 executor options so enforced SEND_AND_CALL options can be checked before quoting/sending. */
export function baseExecutorOptionTotals(encoded: Hex): BaseExecutorOptionTotals {
  if (typeof encoded !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(encoded) || encoded.length > 2 + 2 * 1024) {
    throw new BaseUnrecognisedOptions("Unrecognised Base LayerZero executor options.");
  }
  const totals: BaseExecutorOptionTotals = {receiveGas: 0n, receiveValue: 0n, composeGas: 0n, composeValue: 0n};
  if (encoded === "0x") return totals;
  const b = hexToBytes(encoded);
  const u = (offset: number, size: number) => {
    let n = 0n;
    for (let i = 0; i < size; i++) n = (n << 8n) | BigInt(b[offset + i]!);
    return n;
  };
  if (b.length < 2 || u(0, 2) !== 3n) throw new BaseUnrecognisedOptions("Unrecognised Base LayerZero executor options.");
  let cursor = 2;
  while (cursor < b.length) {
    if (cursor + 4 > b.length) throw new BaseUnrecognisedOptions("Truncated Base LayerZero executor option.");
    const worker = b[cursor], size = Number(u(cursor + 1, 2)), type = b[cursor + 3];
    const start = cursor + 4, end = cursor + 3 + size;
    if (worker !== 1) throw new BaseUnrecognisedOptions("Unsupported LayerZero worker option.");
    if (size < 1 || end > b.length) throw new BaseUnrecognisedOptions("Truncated Base LayerZero executor option.");
    const length = end - start;
    if (type === 1) {
      if (length !== 16 && length !== 32) throw new BaseUnrecognisedOptions("Malformed lzReceive option.");
      totals.receiveGas += u(start, 16);
      totals.receiveValue += length === 32 ? u(start + 16, 16) : 0n;
    } else if (type === 3) {
      if (length !== 18 && length !== 34) throw new BaseUnrecognisedOptions("Malformed lzCompose option.");
      if (u(start, 2) !== 0n) throw new BaseUnrecognisedOptions("Compose option targets a non-zero index.");
      totals.composeGas += u(start + 2, 16);
      totals.composeValue += length === 34 ? u(start + 18, 16) : 0n;
    } else {
      throw new BaseUnrecognisedOptions("Unsupported LayerZero executor option.");
    }
    cursor = end;
  }
  return totals;
}

/**
 * Checks on-chain enforced SEND_AND_CALL options for `BaseRedeemComposer` (W-D1 / WEB-C01 parity with BSC Round E):
 * - Refuses ANY non-zero enforced `lzReceive` native value (would overcharge every redeemer and strand ETH on the adapter).
 * - Refuses ANY non-zero enforced `lzCompose` native value (`BaseRedeemComposer` reverts `UnexpectedNativeValue`).
 * - Refuses insufficient receive (< 400k) or compose (< 3.0M) gas rather than falling back to browser-crafted options.
 */
export function baseRedeemOptionsFor(enforced: Hex): {mode: "enforced"} {
  const t = baseExecutorOptionTotals(enforced);
  if (t.receiveValue !== 0n) {
    throw new BaseOptionsNotEnforced("Enforced Base redemption lzReceive options carry non-zero ETH value.");
  }
  if (t.composeValue !== 0n) {
    throw new BaseOptionsNotEnforced("Enforced Base redemption options carry non-zero ETH value, which BaseRedeemComposer refuses.");
  }
  if (t.receiveGas < BASE_REDEEM.receiveGas || t.composeGas < BASE_REDEEM.composeGas) {
    throw new BaseOptionsNotEnforced("The Base bridge does not yet enforce delivery options a redemption needs.");
  }
  return {mode: "enforced"};
}

/**
 * Reference Type-3 LayerZero executor options for `BaseRedeemComposer`:
 * receiveGas (400,000) + composeGas (3,000,000) with ZERO native value (`nativeValue = 0`).
 * Used for governance verification and tests; browser sends carry `extraOptions = "0x"` once enforced options are live.
 */
export function baseRedeemExecutorOptions(
  composeGas: bigint = BASE_REDEEM.composeGas,
  receiveGas: bigint = BASE_REDEEM.receiveGas,
): Hex {
  if (receiveGas < BASE_REDEEM.receiveGas || receiveGas >= 1n << 128n) throw new Error("Invalid Base redeem receive gas.");
  if (composeGas < BASE_REDEEM.minQueueGas || composeGas >= 1n << 128n) throw new Error("Invalid Base redeem compose gas.");
  return encodePacked(
    ["uint16", "uint8", "uint16", "uint8", "uint128", "uint8", "uint16", "uint8", "uint16", "uint128", "uint128"],
    [3, 1, 17, 1, receiveGas, 1, 35, 3, 0, composeGas, 0n],
  );
}

export type BaseOftSendParam = {
  dstEid: number;
  to: Hex;
  amountLD: bigint;
  minAmountLD: bigint;
  extraOptions: Hex;
  composeMsg: Hex;
  oftCmd: Hex;
};

/** Guard mirroring FA-X3-04 & BS-RD-05: refuse sending sUSDfr to a composer without a valid payload or to another chain's composer. */
export function assertBaseComposerRecipient(
  send: Pick<BaseOftSendParam, "to" | "composeMsg">,
  composer: Address,
  otherComposers: readonly Address[] = [],
): void {
  const target = send.to.toLowerCase();
  if (otherComposers.some((other) => other.toLowerCase() !== composer.toLowerCase() && baseRecipientWord(other).toLowerCase() === target)) {
    throw new Error("Refused sending sUSDfr to another chain's redemption composer.");
  }
  if (target !== baseRecipientWord(composer).toLowerCase()) return;
  if (!isBaseRedeemPayload(send.composeMsg)) {
    throw new Error("Refused sending sUSDfr to BaseRedeemComposer without a valid redemption payload.");
  }
}

export function buildBaseRedeemSendParam(
  composer: Address,
  baseShares18: bigint,
  terms: BaseRedeemTerms,
  enforcedOrOptions: Hex | {mode: "enforced"},
): BaseOftSendParam {
  const options = typeof enforcedOrOptions === "string"
    ? baseRedeemOptionsFor(enforcedOrOptions)
    : enforcedOrOptions;
  if (options.mode !== "enforced") {
    throw new BaseUnrecognisedOptions("A Base redemption carries only the bridge's enforced options.");
  }
  const amount = baseRedeemableShares(baseShares18);
  const send: BaseOftSendParam = {
    dstEid: BASE_BRIDGE.ethereumEid,
    to: baseRecipientWord(composer),
    amountLD: amount,
    minAmountLD: amount,
    extraOptions: "0x",
    composeMsg: baseRedeemPayload(terms),
    oftCmd: "0x",
  };
  assertBaseComposerRecipient(send, composer);
  return send;
}

/** Exact match to `BaseRedeemComposer.floorUsdc`: ceil(usdfrAmount * minPrice / (1e18 * 1e12)) in 6-dec USDC. */
export function baseFloorUsdc(usdfrAmount: bigint, minPrice: bigint): bigint {
  if (usdfrAmount < 0n || minPrice < 0n) throw new Error("Invalid floor input.");
  const d = BASE_REDEEM.priceScale * BASE_REDEEM.usdScale;
  return (usdfrAmount * minPrice + d - 1n) / d;
}

export type BaseRedeemRequest = {
  owner: Address;
  state: BaseRedeemState;
  maxCctpFeeBps: number;
  minFinalityThreshold: number;
  validTerms: boolean;
  shares: bigint;
  queueId: bigint;
  usdcBurned: bigint;
  maxCctpFee: bigint;
};

export function decodeBaseRedeemRequest(
  t: readonly [Address, number, number, number, boolean, bigint, bigint, bigint, bigint],
): BaseRedeemRequest {
  const state = BASE_REDEEM_STATES[Number(t[1])];
  if (!state) throw new Error("Unknown Base redemption state.");
  return {
    owner: getAddress(t[0]),
    state,
    maxCctpFeeBps: Number(t[2]),
    minFinalityThreshold: Number(t[3]),
    validTerms: t[4],
    shares: t[5],
    queueId: t[6],
    usdcBurned: t[7],
    maxCctpFee: t[8],
  };
}

export type BaseRedeemPhase =
  | "in-flight"
  | "held"
  | "held-invalid"
  | "queued"
  | "settled-unnoted"
  | "settled-reserved"
  | "settled-open"
  | "cctp-pending-attestation"
  | "cctp-ready-to-relay"
  | "delivered-par"
  | "delivered-market"
  | "recovered";

export type BaseRedeemView = {
  request: BaseRedeemRequest;
  soldAtMarket: boolean;
  settledSeenAt: bigint;
  queue: {remaining: bigint; claimable: bigint} | null;
  irisStatus: "pending" | "complete" | "unknown";
  baseMinted: boolean;
};

export function baseRedeemPhase(v: BaseRedeemView, now: bigint): BaseRedeemPhase {
  const r = v.request;
  switch (r.state) {
    case "None": return "in-flight";
    case "Held": return r.validTerms ? "held" : "held-invalid";
    case "Recovered": return "recovered";
    case "Completed":
      if (v.baseMinted) return v.soldAtMarket ? "delivered-market" : "delivered-par";
      return v.irisStatus === "complete" ? "cctp-ready-to-relay" : "cctp-pending-attestation";
    case "Queued": {
      const settled = Boolean(v.queue && v.queue.remaining === 0n && v.queue.claimable > 0n);
      if (!settled) return "queued";
      if (v.settledSeenAt === 0n) return "settled-unnoted";
      return now < v.settledSeenAt + BASE_REDEEM.exclusivitySeconds ? "settled-reserved" : "settled-open";
    }
  }
}

export const BASE_REDEEM_PHASE_COPY: Record<BaseRedeemPhase, string> = {
  "in-flight": "Sent from Base. Waiting for LayerZero to deliver shares to Ethereum.",
  "held": "Received on Ethereum but not admitted to the redemption queue. Anyone may call retryQueue with at least 4,000,000 gas, the owner may recover sUSDfr on Ethereum or return held shares to Base via returnHeldSharesToBase (and anyone may return valid holds after 24 hours).",
  "held-invalid": "Received on Ethereum with invalid terms. Owner recovery runs on Ethereum via recoverHeldShares, or anyone may return the held sUSDfr shares directly back to the owner on Base via returnHeldSharesToBase.",
  "queued": "In the Ethereum redemption queue. Fills FIFO as liquidity allows.",
  "settled-unnoted": "Settled in the queue. Ready to note settlement and complete.",
  "settled-reserved": "Settled. For 24 hours only the owner or Forest Road's executor can complete.",
  "settled-open": "Settled. The 24-hour exclusivity window has passed; anyone can complete at par.",
  "cctp-pending-attestation": "Completed on Ethereum and USDC burned via Circle CCTP V2. Waiting for Circle Iris attestation.",
  "cctp-ready-to-relay": "Circle Iris attestation is ready. Waiting for Base CCTP relay or manual MessageTransmitterV2.receiveMessage on Base.",
  "delivered-par": "Completed at 1:1 par and canonical USDC minted on Base.",
  "delivered-market": "Completed via market sale at or above your floor and canonical USDC minted on Base.",
  "recovered": "Exited via recovery: either recovered by the owner on Ethereum (recoverHeldShares / recoverSettledUsdfr) or returned to the owner on Base via returnHeldSharesToBase.",
};

const BASE_REDEEM_ERROR_COPY: Record<string, string> = {
  UnexpectedNativeValue: "Base redemption composes must carry zero ETH. Nothing was changed.",
  WrongState: "This redemption request is not in a state that allows that action. Refresh its status.",
  InvalidTerms: "This request's terms were invalid; recover sUSDfr on Ethereum.",
  NotOwner: "Only the wallet that initiated this Base redemption can perform this action.",
  ComplianceHold: "This wallet or composer is blocked by Ethereum's compliance registry.",
  NotFullySettled: "The Ethereum redemption queue has not fully settled this request yet.",
  BelowUserFloor: "Net USDC after CCTP fee is below your minimum price floor.",
  QueueGasTooLow: "Too little gas was provided for queue admission.",
  QueueAttemptStarved: "Queue admission did not receive enough gas to run safely. Retry with the standard gas limit.",
  ParAttemptGasTooLow: "Too little gas was provided to attempt 1:1 par redemption first.",
  ParAttemptStarved: "The 1:1 par redemption check ran out of gas before completing.",
  ParCompletionReserved: "This settled redemption is inside its 24-hour exclusivity window for the owner and Forest Road's executor.",
  SettlementAlreadyNoted: "Settlement has already been noted for this request.",
  UnauthorizedMarketCaller: "Only the request owner or Forest Road's executor may invoke the market fallback.",
  ExecutorMarketSaleSuspended: "Automated market fallback is suspended while a pause or custody incident is open.",
  ExecutorMarketSaleNotEligible: "Automated market fallback is only eligible when the reserve is short of idle USDC.",
  EnforcedPause: "The Base redemption route is paused. Owner recovery on Ethereum remains available.",
  Controller_NotKYCAllowed: "The composer or account is not permitted to redeem through Ethereum's MintRedeemController.",
  Controller_SlippageExceeded: "Par redemption returned less USDC than required.",
  ReserveManager_InsufficientIdleValue: "The Ethereum reserve is temporarily short of idle USDC for 1:1 par redemption.",
  HoldReturnDelayActive: "Valid held shares can only be returned by the owner during the first 24 hours; anyone can return them after the delay expires.",
  AdapterPaused: "The Base sUSDfr share bridge is currently paused, so shares cannot be returned to Base right now.",
  InsufficientReturnFee: "Insufficient native ETH fee supplied for the LayerZero return message back to Base.",
  SanctionedParty: "The return destination or sender is restricted by the bridge compliance policy.",
  NativeTransferFailed: "Failed to refund excess native ETH fee to the caller.",
  RateAdapter_GuardianFrozen: "The Base Curve rate adapter is frozen by the guardian. Instant Curve swaps are temporarily paused.",
  RateAdapter_Uninitialised: "The Base Curve rate adapter has not been initialized yet.",
  RateAdapter_SourceFrozen: "The Ethereum sUSDfr rate source is frozen. Instant Curve swaps are temporarily paused.",
  RateAdapter_Stale: "The Base Curve sUSDfr rate oracle is stale. Instant Curve swaps are temporarily paused.",
  AddressBlocked: "This address is subject to a bridge compliance hold.",
  RateLimitExceeded: "The Base bridge currently has insufficient rate-limit capacity for this amount.",
  SlippageExceeded: "The Base bridge would deliver less than the minimum share amount. Refresh your quote and try again.",
  ERC20InsufficientBalance: "Your Base token balance is below the requested amount.",
  ERC20InsufficientAllowance: "Your Base token allowance is below the requested amount.",
};

function formatDecodedBaseError(name: string | null, args: readonly unknown[]): DecodedError | null {
  if (name === "Error" && typeof args[0] === "string" && args[0].trim()) {
    return {
      errorName: name,
      message: args[0].replace(/https?:\/\/\S+/gi, "[rpc]").trim().slice(0, 260),
    };
  }
  if (name === "Panic") {
    return {
      errorName: name,
      message: "The contract reverted with an internal panic. Refresh your quote and try again.",
    };
  }
  if (name === "BelowUserFloor" && typeof args[0] === "bigint" && typeof args[1] === "bigint") {
    return {
      errorName: name,
      message: `Net USDC (${formatUnits(args[0], 6)} USDC) is below your minimum floor of ${formatUnits(args[1], 6)} USDC.`,
    };
  }
  if (name && BASE_REDEEM_ERROR_COPY[name]) {
    return {errorName: name, message: BASE_REDEEM_ERROR_COPY[name]};
  }
  return null;
}

export function decodeBaseRedeemWriteError(err: unknown): DecodedError {
  if (err instanceof BaseError) {
    const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      const formatted = formatDecodedBaseError(
        revert.data?.errorName ?? null,
        (revert.data?.args ?? []) as readonly unknown[],
      );
      if (formatted) return formatted;
    }
  }
  // Also decode raw EIP-1193 provider reverts and `/api/base/read` HTTP 409 revert payloads.
  const rawRevert = revertDataOf(err);
  if (rawRevert) {
    try {
      const decoded = decodeErrorResult({abi: BASE_REDEEM_ERRORS_ABI, data: rawRevert});
      const formatted = formatDecodedBaseError(decoded.errorName, (decoded.args ?? []) as readonly unknown[]);
      if (formatted) return formatted;
    } catch {
      // Not one of the custom BaseRedeemComposer errors; fall through to generic decoder.
    }
  }
  return decodeWriteError(err);
}
