/**
 * Exact Base bridge, Circle CCTP V2 composer, and Curve StableSwap-NG calldata and switches.
 * No wallet, transport, or deployment side effects. Every build switch defaults OFF (`=== "true"` only).
 */
import {decodeAbiParameters, decodeErrorResult, encodeAbiParameters, encodeFunctionData, getAddress, isAddress, keccak256, pad, parseAbi, zeroAddress, type Abi, type Address, type Hex} from "viem";
import {PROTOCOL_ERRORS} from "./abi";
import {ERROR_MESSAGES} from "./errors";
export {
  baseBuyBuildEnabled,
  basePrimaryMintBuildEnabled,
  baseRedeemBuildEnabled,
  baseMorphoBuildEnabled,
  baseBridgeBuildEnabled,
} from "./multichainFlags";

export const BASE_BRIDGE = {
  ethereumChain: 1,
  baseChain: 8453,
  ethereumEid: 30101,
  baseEid: 30184,
  ethereumCctpDomain: 0,
  baseCctpDomain: 6,
  cctpFastFinality: 1000,
  cctpStandardFinality: 2000,
  maxCctpFeeBps: 300n,
  ethereumShareDecimals: 24,
  baseShareDecimals: 18,
  sharedDecimals: 6,
  usdcDecimals: 6,
  /** OFT share dust on Ethereum (24 - 6 = 18 decimals) and Base (18 - 6 = 12 decimals). */
  ethereumShareDust: 10n ** 18n,
  baseShareDust: 10n ** 12n,
  curveRateMaxStaleness: 129_600n,
  cctpDeadlineSeconds: 3_600n,
  /** Browser-enforced ceiling on LayerZero ETH message fees (`0.05 ETH`, matching BSC W-D2 / BP-W1-02). */
  maxNativeFeeWei: 50_000_000_000_000_000n,
  quoteLifetimeMs: 30_000,
  ethereumUsdc: getAddress("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"),
  baseUsdc: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
  usdfr: getAddress("0xcC07e7c4E5E35AFFD47b351E420A22C667D7f83d"),
  vault: getAddress("0xAF559d1D59B33ca4b950AB2091372Af8a773E234"),
  controller: getAddress("0x50aC018eb6400F247ffe0fa7F1D4e0e900CdB47C"),
  redemptionQueue: getAddress("0xa3a91Cf083B76bCc1a963C81A2977c8F7350d1f8"),
  exitValueOracle: getAddress("0xa60a8c2824A2696D9D3ff05870cfa3c01BF9C4Eb"),
  ethereumTimelock: getAddress("0x28B36b6a48eD3f7409464c811A9eD538A824120E"),
  opsAdmin: getAddress("0x297e88C997c2e0EDF70A5F817AAdcA2858Aa6c04"),
  treasurySafe: getAddress("0x0687a13c490B2573d4666fb3a7c21826a621215E"),
  v4PoolManager: getAddress("0x000000000004444c5dc75cB358380D2e3dE08A90"),
  ethereumShareAdapter: getAddress("0x9022D706D15273865DbF3deAa34d0DdC465524aB"),
  compliance: getAddress("0x1f9491817a039A0Cc9781994F7B9E507ebAee062"),
  endpoint: getAddress("0x1a44076050125825900e736c501f859c50fE728c"),
  tokenMessengerV2: getAddress("0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d"),
  messageTransmitterV2: getAddress("0x81D40F21F12A8F0E3252Bccb954D722d4c464B64"),
  curveFactoryNg: getAddress("0xd2002373543Ce3527023C75e7518C274A51ce712"),
  morphoBlue: getAddress("0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb"),
  baseAdaptiveCurveIrm: getAddress("0x46415998764C29aB2a25CbeA6254146D50D22687"),
  irisApiUrl: "https://iris-api.circle.com",
  ethereumExplorer: "https://etherscan.io",
  baseExplorer: "https://basescan.org",
} as const;

export const BASE_CANONICAL_ADDRESSES: readonly Address[] = [
  BASE_BRIDGE.ethereumUsdc,
  BASE_BRIDGE.baseUsdc,
  BASE_BRIDGE.usdfr,
  BASE_BRIDGE.vault,
  BASE_BRIDGE.controller,
  BASE_BRIDGE.redemptionQueue,
  BASE_BRIDGE.exitValueOracle,
  BASE_BRIDGE.ethereumTimelock,
  BASE_BRIDGE.opsAdmin,
  BASE_BRIDGE.treasurySafe,
  BASE_BRIDGE.v4PoolManager,
  BASE_BRIDGE.compliance,
  BASE_BRIDGE.endpoint,
  BASE_BRIDGE.tokenMessengerV2,
  BASE_BRIDGE.messageTransmitterV2,
  BASE_BRIDGE.curveFactoryNg,
  BASE_BRIDGE.morphoBlue,
  BASE_BRIDGE.baseAdaptiveCurveIrm,
];

/** keccak256("") runtime code hash of an EOA/undeployed address (must be rejected for every contract binding). */
export const EMPTY_CODE_HASH: Hex = "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470";

export type BaseBuyRoute = "curve" | "stake" | "mint";

/** Phase-1 core bindings required for Base redemption and Morpho before the Phase-2 Curve pool exists (`WEB-E01`). */
export type BaseCoreBindings = {
  adapter: Address;
  oft: Address;
  ethereumStartBlock: string;
  baseStartBlock: string;
  codeHashes: Record<"adapter" | "oft", Hex>;
  buyComposer?: Address;
  depositComposer?: Address;
  curvePool?: Address;
  curveAdapter?: Address;
};

export type BaseBridgeBindings = BaseCoreBindings & {
  buyComposer: Address;
  depositComposer: Address;
  curvePool: Address;
  curveAdapter: Address;
  usdcIndex: 0 | 1;
  susdfrIndex: 0 | 1;
  stakeRouteId: string;
  codeHashes: Record<"adapter" | "oft" | "buyComposer" | "depositComposer" | "curvePool" | "curveAdapter", Hex>;
};

export const CCTP_TOKEN_MESSENGER_V2_ABI = parseAbi([
  "function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)",
  "function depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold)",
  "function localMessageTransmitter() view returns (address)",
]);

export const CCTP_MESSAGE_TRANSMITTER_V2_ABI = parseAbi([
  "function receiveMessage(bytes message, bytes attestation) returns (bool success)",
  "function usedNonces(bytes32 nonce) view returns (uint256)",
  "function localDomain() view returns (uint32)",
]);

export const CURVE_STABLESWAP_NG_ABI = parseAbi([
  "function coins(uint256 i) view returns (address)",
  "function balances(uint256 i) view returns (uint256)",
  "function stored_rates() view returns (uint256[])",
  "function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)",
  "function exchange(int128 i, int128 j, uint256 dx, uint256 min_dy, address receiver) returns (uint256)",
  "function fee() view returns (uint256)",
  "function A() view returns (uint256)",
]);

export const CURVE_RATE_ADAPTER_ABI = parseAbi([
  "function getRate() view returns (uint256)",
  "function feed() view returns (address)",
  "function maxStaleness() view returns (uint256)",
  "function rateStatus() view returns (uint256 price, uint64 ethTimestamp, uint64 receivedAt, bool ok, bool guardianFrozen)",
  "error RateAdapter_ZeroAddress()",
  "error RateAdapter_NoCode(address feed)",
  "error RateAdapter_InvalidStaleness(uint256 maxStaleness)",
  "error RateAdapter_GuardianFrozen()",
  "error RateAdapter_Uninitialised()",
  "error RateAdapter_SourceFrozen(uint64 ethTimestamp)",
  "error RateAdapter_Stale(uint256 staleness, uint256 maxStaleness)",
]);

/** Read-only views on `BaseCctpDepositComposer` and `BaseCctpBuyComposer`. */
export const BASE_COMPOSER_VIEW_ABI = parseAbi([
  "function paused() view returns (bool)",
  "function senderAllowed(address sender) view returns (bool)",
  "function routes(uint256 routeId) view returns (address target, bool enabled, uint16 minNavBps)",
]);

/** State-changing entrypoints and custom errors on `BaseCctpDepositComposer` and `BaseCctpBuyComposer`. */
export const BASE_COMPOSER_WRITE_ABI = parseAbi([
  "function execute(bytes message, bytes attestation) payable",
  "function recoverViaCctp(bytes message, bytes attestation)",
  "function refundToBase(bytes message, bytes attestation)",
  "error AdapterPaused()",
  "error WrongSourceDomain(uint32 actual, uint32 expected)",
  "error WrongDestinationDomain(uint32 actual, uint32 expected)",
  "error WrongCctpSender(bytes32 actual, bytes32 expected)",
  "error WrongCctpRecipient(bytes32 actual, bytes32 expected)",
  "error WrongDestinationCaller(bytes32 actual, bytes32 expected)",
  "error WrongBurnToken(bytes32 actual, bytes32 expected)",
  "error WrongMintRecipient(bytes32 actual, bytes32 expected)",
  "error ZeroNonce()",
  "error InvalidBurnAmount(uint256 amount, uint256 feeExecuted)",
  "error CctpReceiveFailed()",
  "error CctpDeliveryMismatch(uint256 expected, uint256 received)",
  "error BadPayload(uint256 length)",
  "error ZeroAddress()",
  "error ZeroMinShares()",
  "error NonCanonicalAddress(bytes32 value)",
  "error NotMessageSender(address caller, address expected)",
  "error SanctionedParty()",
  "error FrozenHoldExists(bytes32 nonce)",
  "error InsufficientReturnFee(uint256 required, uint256 available)",
  "error ShareSendMismatch(uint256 expected, uint256 moved)",
  "error ZeroSharesSent()",
  "error OrderExpired(uint256 currentTimestamp, uint256 deadline)",
  "error OrderStillActive()",
  "error RefundBurnMismatch(uint256 expected, uint256 burned)",
  "error SenderNotAllowed(address sender)",
  "error SenderKycNotAllowed(address sender)",
  "error MintNotAtPar(uint256 expected, uint256 received)",
  "error StakeMismatch(uint256 reported, uint256 received)",
  "error RouteUnavailable(uint256 routeId)",
  "error RouteSpendMismatch(uint256 expected, uint256 spent)",
  "error SharesBelowMinimum(uint256 received, uint256 minimum)",
  "error BadRouteConfig()",
]);

export type DecodedBaseCctpHookData = {
  route: "mint" | "stake";
  routeId?: bigint;
  recipient: Address;
  minShares24: bigint;
  deadline: bigint;
};

/** Decodes 96-byte deposit (`mint`) or 128-byte buy (`stake`) CCTP V2 hookData returned by Circle Iris. */
export function decodeBaseCctpHookData(hookData: Hex): DecodedBaseCctpHookData | null {
  if (!/^0x[0-9a-fA-F]+$/.test(hookData)) return null;
  const byteLen = (hookData.length - 2) / 2;
  try {
    const parseWordAddress = (word: Hex): Address | null => {
      if (!/^0x0{24}[0-9a-fA-F]{40}$/.test(word)) return null;
      const candidate = getAddress(`0x${word.slice(26)}`);
      return candidate.toLowerCase() === zeroAddress ? null : candidate;
    };
    if (byteLen === 96) {
      const [recipientWord, minShares24, deadline] = decodeAbiParameters(
        [{type: "bytes32"}, {type: "uint256"}, {type: "uint256"}],
        hookData,
      );
      const recipient = parseWordAddress(recipientWord);
      if (!recipient) return null;
      return {route: "mint", recipient, minShares24, deadline};
    }
    if (byteLen === 128) {
      const [routeId, recipientWord, minShares24, deadline] = decodeAbiParameters(
        [{type: "uint256"}, {type: "bytes32"}, {type: "uint256"}, {type: "uint256"}],
        hookData,
      );
      const recipient = parseWordAddress(recipientWord);
      if (!recipient) return null;
      return {route: "stake", routeId, recipient, minShares24, deadline};
    }
  } catch {
    return null;
  }
  return null;
}

const BASE_COMPOSER_EXTRA_ERRORS = parseAbi([
  "error AddressBlocked(address account)",
  "error RateLimitExceeded(uint32 eid, bool inbound, uint256 amountSD, uint256 availableSD)",
  "error SlippageExceeded(uint256 amountLD, uint256 minAmountLD)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
  "error EnforcedPause()",
]);

const BASE_COMPOSER_DECODE_ABI = [
  ...BASE_COMPOSER_WRITE_ABI,
  ...BASE_COMPOSER_EXTRA_ERRORS,
  ...PROTOCOL_ERRORS,
] as unknown as Abi;

const COMPOSER_ERROR_COPY: Record<string, string> = {
  OrderStillActive: "This order is still active before its 1-hour deadline. Complete it on Ethereum now, or wait until the deadline passes to refund or recover.",
  OrderExpired: "This order's 1-hour execution deadline has passed. Use Refund USDC to Base (Standard CCTP) or Claim USDC on Ethereum instead.",
  InsufficientReturnFee: "LayerZero's return gas fee rose slightly. Refresh status and try again (any excess ETH is refunded automatically).",
  SharesBelowMinimum: "Market price moved below your minimum sUSDfr slippage guard. Wait for execution or refund your USDC once the deadline passes.",
  AdapterPaused: "The Ethereum share bridge adapter is temporarily paused. You can refund your USDC back to Base via Standard CCTP.",
  SenderNotAllowed: "This wallet is not allowlisted on the Base 1:1 deposit composer. Refund your USDC back to Base via Standard CCTP.",
  SenderKycNotAllowed: "This wallet is not KYC-verified on Ethereum for 1:1 primary minting. Refund your USDC back to Base via Standard CCTP.",
  RouteUnavailable: "The Ethereum market buy route is currently disabled. Refund your USDC back to Base via Standard CCTP.",
  NotMessageSender: "Only the original Base sender address can claim USDC directly on Ethereum. Use Refund USDC to Base (Standard CCTP), which any wallet can trigger.",
  SanctionedParty: "This address is subject to a compliance hold.",
  CctpReceiveFailed: "Circle CCTP receiveMessage failed (attestation may already be used or expired).",
  AddressBlocked: "This address is subject to a compliance hold.",
  RateLimitExceeded: "The bridge has insufficient rate-limit capacity right now. Wait for capacity to refill or refund your USDC to Base.",
  SlippageExceeded: "The share bridge return fell below its minimum deliverable amount. Refresh status and retry.",
  ERC20InsufficientBalance: "Insufficient token balance for this transaction.",
  ERC20InsufficientAllowance: "Insufficient token allowance for this transaction.",
  EnforcedPause: "The Ethereum contract path is currently paused. You can refund your USDC back to Base via Standard CCTP.",
};

/** Decodes a Base CCTP composer or downstream Ethereum protocol revert payload into a concise user-facing message, or null if unrelated. */
export function decodeBaseComposerError(error: unknown): string | null {
  const findRevertHex = (err: unknown, depth = 0): Hex | null => {
    if (!err || depth > 8) return null;
    if (typeof err === "string" && /^0x[0-9a-fA-F]{8,}$/.test(err)) return err as Hex;
    if (typeof err === "object") {
      const o = err as Record<string, unknown>;
      for (const k of ["data", "raw", "revert", "cause", "error", "originalError"]) {
        const hit = findRevertHex(o[k], depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  const hex = findRevertHex(error);
  if (!hex) return null;
  try {
    const decoded = decodeErrorResult({abi: BASE_COMPOSER_DECODE_ABI, data: hex}) as {
      errorName: string;
      args?: readonly unknown[];
    };
    if (decoded.errorName === "Error" && typeof decoded.args?.[0] === "string" && decoded.args[0].trim()) {
      return decoded.args[0].replace(/https?:\/\/\S+/gi, "[rpc]").trim().slice(0, 260);
    }
    if (decoded.errorName === "Panic") {
      return "The Ethereum contract reverted with an internal panic. Refresh and try again.";
    }
    return (
      COMPOSER_ERROR_COPY[decoded.errorName] ??
      ERROR_MESSAGES[decoded.errorName] ??
      `Ethereum composer reverted (${decoded.errorName}).`
    );
  } catch {
    return null;
  }
}

/** Requires strict EIP-55 checksummed non-zero EVM address (`BS-FE-04`). */
export function baseAddress(value: unknown, name = "address"): Address {
  if (typeof value !== "string" || !isAddress(value) || getAddress(value) !== value || value.toLowerCase() === zeroAddress) {
    throw new Error(`Invalid or unchecksummed Base ${name}.`);
  }
  return getAddress(value);
}

export function baseHash(value: unknown, name = "hash"): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value) || /^0x0{64}$/.test(value)) {
    throw new Error(`Invalid Base ${name}.`);
  }
  const lower = value.toLowerCase() as Hex;
  if (lower === EMPTY_CODE_HASH) throw new Error(`Invalid Base ${name}: empty code hash.`);
  return lower;
}

/** Guard against stranding sUSDfr via plain OFT transfers targeting any redemption composer (BS-RD-05). */
export function assertBaseSafePlainRecipient(recipient: Address, blockedComposers: readonly Address[]): void {
  const target = baseAddress(recipient, "recipient").toLowerCase();
  for (const composer of blockedComposers) {
    if (baseAddress(composer, "composer").toLowerCase() === target) {
      throw new Error("Refused plain OFT transfer targeting a redemption composer (use compose flow instead).");
    }
  }
}

export function baseUint(value: unknown, name: string, bits = 256): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(value)) throw new Error(`Invalid Base ${name}.`);
  const n = BigInt(value);
  if (n >= 1n << BigInt(bits)) throw new Error(`Invalid Base ${name}.`);
  return n;
}

export function baseRecipientWord(value: Address): Hex {
  return pad(baseAddress(value, "recipient").toLowerCase() as Hex, {size: 32});
}

export function baseRoundedEthereumShares(shares24: bigint): bigint {
  if (shares24 <= 0n) throw new Error("No shares were quoted.");
  return (shares24 / BASE_BRIDGE.ethereumShareDust) * BASE_BRIDGE.ethereumShareDust;
}

export function baseMinimumShares(shares24: bigint, slippageBps: bigint): bigint {
  if (slippageBps < 5n || slippageBps > 300n) throw new Error("Slippage must be between 0.05% and 3%.");
  const numerator = baseRoundedEthereumShares(shares24) * (10_000n - slippageBps);
  const denom = 10_000n * BASE_BRIDGE.ethereumShareDust;
  const minimum = (numerator / denom) * BASE_BRIDGE.ethereumShareDust;
  if (minimum === 0n) throw new Error("Amount is below bridge precision.");
  return minimum;
}

export function baseSharesFromEthereum(shares24: bigint): bigint {
  if (shares24 < 0n || shares24 % BASE_BRIDGE.ethereumShareDust !== 0n) throw new Error("Shares contain unbridgeable dust.");
  return shares24 / 10n ** 6n;
}

/** 96-byte hookData for `BaseCctpDepositComposer`: abi.encode(bytes32 recipient, uint256 minShares, uint256 deadline). */
export function baseDepositHookData(recipient: Address, minShares24: bigint, deadline: bigint): Hex {
  if (minShares24 <= 0n || minShares24 >= 1n << 256n || deadline <= 0n || deadline >= 1n << 256n) {
    throw new Error("Invalid Base deposit bounds.");
  }
  return encodeAbiParameters(
    [{type: "bytes32"}, {type: "uint256"}, {type: "uint256"}],
    [baseRecipientWord(recipient), minShares24, deadline],
  );
}

/** 128-byte hookData for `BaseCctpBuyComposer`: abi.encode(uint256 routeId, bytes32 recipient, uint256 minShares, uint256 deadline). */
export function baseBuyHookData(routeId: bigint, recipient: Address, minShares24: bigint, deadline: bigint): Hex {
  if (
    routeId < 0n || routeId >= 1n << 256n ||
    minShares24 <= 0n || minShares24 >= 1n << 256n ||
    deadline <= 0n || deadline >= 1n << 256n
  ) {
    throw new Error("Invalid Base buy bounds.");
  }
  return encodeAbiParameters(
    [{type: "uint256"}, {type: "bytes32"}, {type: "uint256"}, {type: "uint256"}],
    [routeId, baseRecipientWord(recipient), minShares24, deadline],
  );
}

export type CctpBurnRequest = {
  amountUsdc: bigint;
  composer: Address;
  maxFeeUsdc: bigint;
  minFinalityThreshold: 1000 | 2000;
  hookData: Hex;
};

/**
 * Builds `TokenMessengerV2.depositForBurnWithHook` calldata on Base targeting an Ethereum composer.
 * Strictly pins `destinationDomain = 0` (Ethereum), `burnToken = BASE_BRIDGE.baseUsdc`,
 * `mintRecipient = bytes32(composer)`, AND `destinationCaller = bytes32(composer)` so no external caller
 * can front-run `receiveMessage` on Ethereum.
 */
export function buildBaseCctpBurnCalldata(req: CctpBurnRequest): {to: Address; data: Hex} {
  const composer = baseAddress(req.composer, "composer");
  if (req.amountUsdc <= 0n || req.amountUsdc >= 1n << 256n) throw new Error("USDC amount must be greater than zero.");
  if (req.minFinalityThreshold !== BASE_BRIDGE.cctpFastFinality && req.minFinalityThreshold !== BASE_BRIDGE.cctpStandardFinality) {
    throw new Error("Unsupported CCTP finality threshold.");
  }
  if (req.maxFeeUsdc < 0n || req.maxFeeUsdc >= req.amountUsdc) {
    throw new Error("CCTP maxFee must be strictly below the USDC amount.");
  }
  const maxAllowedFee = (req.amountUsdc * BASE_BRIDGE.maxCctpFeeBps) / 10_000n;
  if (req.maxFeeUsdc > maxAllowedFee) throw new Error("CCTP maxFee exceeds 3% cap.");
  if (req.minFinalityThreshold === BASE_BRIDGE.cctpStandardFinality && req.maxFeeUsdc !== 0n) {
    throw new Error("Standard finality CCTP burns must set maxFee to zero.");
  }
  if (req.minFinalityThreshold === BASE_BRIDGE.cctpFastFinality && req.maxFeeUsdc === 0n) {
    throw new Error("Fast finality CCTP burns must set a positive maxFee.");
  }
  if (
    typeof req.hookData !== "string" ||
    !/^0x[0-9a-fA-F]+$/.test(req.hookData) ||
    (req.hookData.length !== 2 + 96 * 2 && req.hookData.length !== 2 + 128 * 2)
  ) {
    throw new Error("Unexpected CCTP hookData length.");
  }
  const composerWord = baseRecipientWord(composer);
  const data = encodeFunctionData({
    abi: CCTP_TOKEN_MESSENGER_V2_ABI,
    functionName: "depositForBurnWithHook",
    args: [
      req.amountUsdc,
      BASE_BRIDGE.ethereumCctpDomain,
      composerWord,
      BASE_BRIDGE.baseUsdc,
      composerWord,
      req.maxFeeUsdc,
      req.minFinalityThreshold,
      req.hookData,
    ],
  });
  return {to: BASE_BRIDGE.tokenMessengerV2, data};
}

export type CurveRateHealth =
  | {status: "live"; price: bigint; ethTimestamp: bigint; receivedAt: bigint}
  | {status: "uninitialised"}
  | {status: "guardian-frozen"; price: bigint; ethTimestamp: bigint}
  | {status: "source-frozen"; price: bigint; ethTimestamp: bigint}
  | {status: "stale"; price: bigint; ethTimestamp: bigint; staleness: bigint};

/** Evaluates `SUSDfrCurveRateAdapter.rateStatus()` so the Base Curve UI warns or gates swaps when rate is frozen/stale. */
export function evaluateCurveRateHealth(
  status: {price: bigint; ethTimestamp: bigint; receivedAt: bigint; ok: boolean; guardianFrozen: boolean},
  blockTimestamp: bigint,
  maxStaleness: bigint = BASE_BRIDGE.curveRateMaxStaleness,
): CurveRateHealth {
  if (status.guardianFrozen) return {status: "guardian-frozen", price: status.price, ethTimestamp: status.ethTimestamp};
  if (!status.ok) return status.ethTimestamp === 0n ? {status: "uninitialised"} : {status: "source-frozen", price: status.price, ethTimestamp: status.ethTimestamp};
  if (status.price === 0n || status.receivedAt === 0n) return {status: "uninitialised"};
  const staleness = blockTimestamp > status.ethTimestamp ? blockTimestamp - status.ethTimestamp : 0n;
  if (staleness > maxStaleness) return {status: "stale", price: status.price, ethTimestamp: status.ethTimestamp, staleness};
  return {status: "live", price: status.price, ethTimestamp: status.ethTimestamp, receivedAt: status.receivedAt};
}

/** Computes Curve StableSwap-NG `min_dy` with bounded slippage (5..300 bps, never zero). */
export function curveMinOut(quotedOut: bigint, slippageBps: bigint): bigint {
  if (quotedOut <= 0n) throw new Error("No Curve output was quoted.");
  if (slippageBps < 5n || slippageBps > 300n) throw new Error("Slippage must be between 0.05% and 3%.");
  const minOut = (quotedOut * (10_000n - slippageBps)) / 10_000n;
  if (minOut <= 0n) throw new Error("Curve output after slippage is zero.");
  return minOut;
}

/** Builds Curve StableSwap-NG `exchange(i, j, dx, min_dy, receiver)` calldata on Base. */
export function buildCurveSwapCalldata(params: {
  pool: Address;
  i: 0 | 1;
  j: 0 | 1;
  dx: bigint;
  minDy: bigint;
  receiver: Address;
}): {to: Address; data: Hex} {
  const pool = baseAddress(params.pool, "curvePool");
  const receiver = baseAddress(params.receiver, "receiver");
  if ((params.i !== 0 && params.i !== 1) || (params.j !== 0 && params.j !== 1) || params.i === params.j) {
    throw new Error("Curve swap coin indices must differ and be 0 or 1.");
  }
  if (params.dx <= 0n || params.dx >= 1n << 256n || params.minDy <= 0n || params.minDy >= 1n << 256n) {
    throw new Error("Curve swap amounts must be positive uint256 values.");
  }
  const data = encodeFunctionData({
    abi: CURVE_STABLESWAP_NG_ABI,
    functionName: "exchange",
    args: [BigInt(params.i), BigInt(params.j), params.dx, params.minDy, receiver],
  });
  return {to: pool, data};
}

export function baseBindingId(bindings: BaseBridgeBindings): Hex {
  return keccak256(new TextEncoder().encode(JSON.stringify(bindings)));
}

/**
 * Frozen Base mainnet deployment pin (`contracts/deployments/8453-base-mainnet.json`, `CRV-FC-03`).
 * Every runtime Base deployment parser pins all addresses, code hashes, indices, route IDs, and start blocks
 * against this constant so a tampered `/api/base/*` response or env override cannot redirect Step-2 execution.
 */
export const BASE_MAINNET_PIN = {
  adapter: getAddress("0x9022D706D15273865DbF3deAa34d0DdC465524aB"),
  oft: getAddress("0xf98B646c34964d8E0571B7b60b486973ACeE0f63"),
  buyComposer: getAddress("0x98eD35dF2cffe56f64Ea59cDA99D887D2252a66f"),
  depositComposer: getAddress("0x128F22B3B25D167e6a4712BCAA275d9A62C074F1"),
  curvePool: getAddress("0xe2E00C00909e0850BF2b0521379fDf394718D240"),
  curveAdapter: getAddress("0xde6dDBFEbbEe79B5261A728d227ab3068fb21794"),
  redeemComposer: getAddress("0x035297Eff0e3512353CE14603aD5D058D6A208c8"),
  usdcIndex: 0 as const,
  susdfrIndex: 1 as const,
  stakeRouteId: "2",
  ethereumStartBlock: "26497733",
  baseStartBlock: "63983892",
  codeHashes: {
    adapter: "0x767d38fb6b075d6d60fd96e0be314aaea562a74b8136cb3a04199696732f11fb" as Hex,
    oft: "0x89e4c000bd11a3d0b41a7636b5ae01b35dc62f164c7183315082f14d0706a98e" as Hex,
    buyComposer: "0x6ff104ce89b3417202c43a261f6a4d6dc4810d93688971e03c7675d9d49fce73" as Hex,
    depositComposer: "0x9ebfe84daf93352dbd57270094d9269831da74a055f5c56c44e777264884b0c4" as Hex,
    curvePool: "0x51fe610e8de2bd66224392ae210d9123c9514ed82e5ee3d7b788558a941301fc" as Hex,
    curveAdapter: "0xfee3c66bb1650e9da2d9139db3d2dbdaf079643ba322e691f017df7007e6ad53" as Hex,
    redeemComposer: "0xecc938f263e6764947519db5ee36028a11b03cd81387f55d2408bc50ae52171d" as Hex,
  },
} as const;

/**
 * Parses Phase-1 core Base bindings (`adapter`, `oft`, start blocks, and code hashes) without requiring
 * Phase-2 Curve pool or buy/deposit composer addresses (`WEB-E01`). Pins every address, code hash, and
 * start block against `BASE_MAINNET_PIN` (`CRV-FC-03`).
 */
export function parseBaseCoreBindings(value: unknown): BaseCoreBindings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Base bridge deployment bindings are unavailable.");
  }
  const v = value as Record<string, unknown>;
  const adapter = baseAddress(v.adapter, "adapter");
  const oft = baseAddress(v.oft, "oft");
  if (adapter.toLowerCase() !== BASE_MAINNET_PIN.adapter.toLowerCase()) {
    throw new Error(`Base Ethereum share adapter must equal pinned ${BASE_MAINNET_PIN.adapter}.`);
  }
  const optionalNames = ["buyComposer", "depositComposer", "curvePool", "curveAdapter"] as const;
  const optional: Partial<Record<typeof optionalNames[number], Address>> = {};
  for (const k of optionalNames) {
    if (v[k] !== undefined && v[k] !== null && v[k] !== "") optional[k] = baseAddress(v[k], k);
  }
  const canonical = new Set(BASE_CANONICAL_ADDRESSES.map((a) => a.toLowerCase()));
  const all = [adapter, oft, ...Object.values(optional)].map((a) => a.toLowerCase());
  if (new Set(all).size !== all.length || all.some((a) => canonical.has(a))) {
    throw new Error("Base bridge deployment addresses overlap.");
  }
  if (!v.codeHashes || typeof v.codeHashes !== "object" || Array.isArray(v.codeHashes)) {
    throw new Error("Base runtime code bindings are missing.");
  }
  const rawHashes = v.codeHashes as Record<string, unknown>;
  const adapterHash = baseHash(rawHashes.adapter, "adapter code hash");
  const oftHash = baseHash(rawHashes.oft, "oft code hash");
  if (adapterHash === oftHash) {
    throw new Error("Base runtime code hashes must be distinct per contract.");
  }
  const ethStart = baseUint(v.ethereumStartBlock, "Ethereum start block", 64);
  const baseStart = baseUint(v.baseStartBlock, "Base start block", 64);
  if (ethStart === 0n || baseStart === 0n) throw new Error("Base bridge start blocks must be greater than zero.");
  if (oft.toLowerCase() !== BASE_MAINNET_PIN.oft.toLowerCase()) {
    throw new Error(`Base sUSDfr OFT must equal pinned ${BASE_MAINNET_PIN.oft}.`);
  }
  for (const k of optionalNames) {
    if (optional[k] && optional[k]!.toLowerCase() !== BASE_MAINNET_PIN[k].toLowerCase()) {
      throw new Error(`Base ${k} must equal pinned ${BASE_MAINNET_PIN[k]}.`);
    }
  }
  if (adapterHash !== BASE_MAINNET_PIN.codeHashes.adapter || oftHash !== BASE_MAINNET_PIN.codeHashes.oft) {
    throw new Error("Base core runtime code hashes do not match the pinned Base mainnet manifest.");
  }
  if (ethStart.toString() !== BASE_MAINNET_PIN.ethereumStartBlock || baseStart.toString() !== BASE_MAINNET_PIN.baseStartBlock) {
    throw new Error("Base bridge start blocks do not match the pinned Base mainnet manifest.");
  }
  return {
    adapter,
    oft,
    ...optional,
    codeHashes: {adapter: adapterHash, oft: oftHash},
    ethereumStartBlock: ethStart.toString(),
    baseStartBlock: baseStart.toString(),
  };
}

/** Parses and validates Base bridge + Curve deployment JSON. Pins every address, code hash, index, route ID, and start block to `BASE_MAINNET_PIN` (`CRV-FC-03`). */
export function parseBaseBindings(value: unknown): BaseBridgeBindings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Base bridge deployment bindings are unavailable.");
  }
  const v = value as Record<string, unknown>;
  const names = ["adapter", "oft", "buyComposer", "depositComposer", "curvePool", "curveAdapter"] as const;
  const addresses = Object.fromEntries(names.map((k) => [k, baseAddress(v[k], k)])) as Pick<BaseBridgeBindings, typeof names[number]>;
  if (addresses.adapter.toLowerCase() !== BASE_MAINNET_PIN.adapter.toLowerCase()) {
    throw new Error(`Base Ethereum share adapter must equal pinned ${BASE_MAINNET_PIN.adapter}.`);
  }
  const canonical = new Set(BASE_CANONICAL_ADDRESSES.map((a) => a.toLowerCase()));
  const all = Object.values(addresses).map((a) => a.toLowerCase());
  if (new Set(all).size !== names.length || all.some((a) => canonical.has(a))) {
    throw new Error("Base bridge deployment addresses overlap.");
  }
  if (!v.codeHashes || typeof v.codeHashes !== "object" || Array.isArray(v.codeHashes)) {
    throw new Error("Base runtime code bindings are missing.");
  }
  const codeHashes = Object.fromEntries(
    names.map((k) => [k, baseHash((v.codeHashes as Record<string, unknown>)[k], `${k} code hash`)]),
  ) as BaseBridgeBindings["codeHashes"];
  if (new Set(Object.values(codeHashes)).size !== names.length) {
    throw new Error("Base runtime code hashes must be distinct per contract.");
  }
  if ((v.usdcIndex !== 0 && v.usdcIndex !== 1) || (v.susdfrIndex !== 0 && v.susdfrIndex !== 1) || v.usdcIndex === v.susdfrIndex) {
    throw new Error("Base Curve coin indices are invalid.");
  }
  const stakeRouteId = baseUint(v.stakeRouteId, "stake route", 64);
  if (stakeRouteId === 0n) throw new Error("Base stake route id must be greater than zero.");
  const ethStart = baseUint(v.ethereumStartBlock, "Ethereum start block", 64);
  const baseStart = baseUint(v.baseStartBlock, "Base start block", 64);
  if (ethStart === 0n || baseStart === 0n) throw new Error("Base bridge start blocks must be greater than zero.");
  for (const k of names) {
    if (addresses[k].toLowerCase() !== BASE_MAINNET_PIN[k].toLowerCase()) {
      throw new Error(`Base ${k} must equal pinned ${BASE_MAINNET_PIN[k]}.`);
    }
    if (codeHashes[k] !== BASE_MAINNET_PIN.codeHashes[k]) {
      throw new Error(`Base ${k} code hash does not match the pinned Base mainnet manifest.`);
    }
  }
  if (v.usdcIndex !== BASE_MAINNET_PIN.usdcIndex || v.susdfrIndex !== BASE_MAINNET_PIN.susdfrIndex) {
    throw new Error("Base Curve coin indices do not match the pinned Base mainnet manifest.");
  }
  if (stakeRouteId.toString() !== BASE_MAINNET_PIN.stakeRouteId) {
    throw new Error("Base stake route id does not match the pinned Base mainnet manifest.");
  }
  if (ethStart.toString() !== BASE_MAINNET_PIN.ethereumStartBlock || baseStart.toString() !== BASE_MAINNET_PIN.baseStartBlock) {
    throw new Error("Base bridge start blocks do not match the pinned Base mainnet manifest.");
  }
  return {
    ...addresses,
    codeHashes,
    usdcIndex: v.usdcIndex,
    susdfrIndex: v.susdfrIndex,
    stakeRouteId: stakeRouteId.toString(),
    ethereumStartBlock: ethStart.toString(),
    baseStartBlock: baseStart.toString(),
  };
}

/** Returns true if `composer` collides with any Base canonical address or configured deployment binding. */
export function baseRedeemComposerOverlaps(composer: Address, bindings: BaseCoreBindings): boolean {
  const taken = new Set(
    [
      ...BASE_CANONICAL_ADDRESSES,
      bindings.adapter,
      bindings.oft,
      ...(bindings.buyComposer ? [bindings.buyComposer] : []),
      ...(bindings.depositComposer ? [bindings.depositComposer] : []),
      ...(bindings.curvePool ? [bindings.curvePool] : []),
      ...(bindings.curveAdapter ? [bindings.curveAdapter] : []),
    ].map((a) => a.toLowerCase()),
  );
  return taken.has(composer.toLowerCase());
}

/** Pinned Ethereum mainnet Base CCTP V2 composers (single source of truth for Step-2 tracking). */
export const BASE_PINNED_BUY_COMPOSERS: readonly Address[] = [
  BASE_MAINNET_PIN.buyComposer,
  BASE_MAINNET_PIN.depositComposer,
];

/** Formats an ETH wei fee with bounded fractional precision without ever truncating integer ETH digits. */
export function formatEthFeeSafe(wei: bigint, maxFractionDigits = 6): string {
  if (wei <= 0n) return "0";
  const whole = wei / 10n ** 18n;
  const frac = wei % 10n ** 18n;
  if (frac === 0n) return whole.toString();
  const trimmed = frac.toString().padStart(18, "0").slice(0, maxFractionDigits).replace(/0+$/, "");
  if (trimmed) return `${whole.toString()}.${trimmed}`;
  return whole === 0n ? `<0.${"0".repeat(Math.max(0, maxFractionDigits - 1))}1` : whole.toString();
}

export type VerifiedBaseBuyCctpMessage = {
  nonce: Hex;
  amountUsdc: bigint;
  finalityThresholdExecuted: number;
  hookData: Hex;
  decodedHook: DecodedBaseCctpHookData;
};

/**
 * Browser-side validation of a Base (domain 6) -> Ethereum (domain 0) CCTP V2 `MessageV2`/`BurnMessageV2`
 * payload before executing Step-2 `execute`, `refundToBase`, or `recoverViaCctp` on Ethereum (`CRV-WEB-02`, `CRV-FC-03`).
 */
export function assertBaseBuyCctpMessage(messageHex: Hex, expectedComposer: Address): VerifiedBaseBuyCctpMessage {
  const composer = baseAddress(expectedComposer, "composer");
  const isBuyComposer = composer.toLowerCase() === BASE_MAINNET_PIN.buyComposer.toLowerCase();
  const isDepositComposer = composer.toLowerCase() === BASE_MAINNET_PIN.depositComposer.toLowerCase();
  if (!isBuyComposer && !isDepositComposer) {
    throw new Error("Target Ethereum composer is not in the pinned Base mainnet deployment.");
  }
  if (typeof messageHex !== "string" || !/^0x([0-9a-fA-F]{2})+$/.test(messageHex)) {
    throw new Error("Invalid Base CCTP message bytes.");
  }
  const minBytes = 376;
  const byteLen = (messageHex.length - 2) / 2;
  if (byteLen < minBytes) {
    throw new Error("Base CCTP message is shorter than MessageV2 BurnMessageV2 header.");
  }
  const u32At = (offset: number): number => Number.parseInt(messageHex.slice(2 + offset * 2, 2 + offset * 2 + 8), 16);
  const wordAt = (offset: number): Hex =>
    `0x${messageHex.slice(2 + offset * 2, 2 + offset * 2 + 64).toLowerCase()}` as Hex;

  const version = u32At(0);
  const sourceDomain = u32At(4);
  const destinationDomain = u32At(8);
  const nonce = wordAt(12);
  const sender = wordAt(44);
  const recipient = wordAt(76);
  const destinationCaller = wordAt(108);
  const minFinality = u32At(140);
  const finalityThresholdExecuted = u32At(144);
  const burnVersion = u32At(148);
  const burnToken = wordAt(152);
  const mintRecipient = wordAt(184);
  const amountUsdc = BigInt(wordAt(216));
  const messageSender = wordAt(248);
  const maxFee = BigInt(wordAt(280));
  const feeExecuted = BigInt(wordAt(312));

  const messengerWord = baseRecipientWord(BASE_BRIDGE.tokenMessengerV2).toLowerCase();
  const burnTokenWord = baseRecipientWord(BASE_BRIDGE.baseUsdc).toLowerCase();
  const composerWord = baseRecipientWord(composer).toLowerCase();
  const zeroWord = `0x${"0".repeat(64)}`;

  if (
    version !== 1 ||
    sourceDomain !== BASE_BRIDGE.baseCctpDomain ||
    destinationDomain !== BASE_BRIDGE.ethereumCctpDomain ||
    nonce === zeroWord ||
    sender !== messengerWord ||
    recipient !== messengerWord ||
    destinationCaller !== composerWord ||
    (minFinality !== BASE_BRIDGE.cctpFastFinality && minFinality !== BASE_BRIDGE.cctpStandardFinality) ||
    (finalityThresholdExecuted !== BASE_BRIDGE.cctpFastFinality &&
      finalityThresholdExecuted !== BASE_BRIDGE.cctpStandardFinality) ||
    finalityThresholdExecuted < minFinality ||
    burnVersion !== 1 ||
    burnToken !== burnTokenWord ||
    mintRecipient !== composerWord ||
    amountUsdc <= 0n ||
    messageSender === zeroWord ||
    maxFee >= amountUsdc ||
    feeExecuted > maxFee
  ) {
    throw new Error("Base CCTP message header does not match the pinned Ethereum composer.");
  }

  const hookData = `0x${messageHex.slice(2 + minBytes * 2).toLowerCase()}` as Hex;
  const decodedHook = decodeBaseCctpHookData(hookData);
  if (!decodedHook || decodedHook.minShares24 <= 0n || decodedHook.deadline <= 0n) {
    throw new Error("Base CCTP message hookData failed validation.");
  }
  if (isBuyComposer && (decodedHook.route !== "stake" || decodedHook.routeId !== BigInt(BASE_MAINNET_PIN.stakeRouteId))) {
    throw new Error("Base CCTP buy composer message hookData route does not match pinned buy composer.");
  }
  if (isDepositComposer && decodedHook.route !== "mint") {
    throw new Error("Base CCTP deposit composer message hookData route does not match pinned deposit composer.");
  }
  return {nonce, amountUsdc, finalityThresholdExecuted, hookData, decodedHook};
}

export type VerifiedBasePayoutCctpMessage = {
  nonce: Hex;
  amountUsdc: bigint;
  feeExecuted: bigint;
  netUsdc: bigint;
  finalityThresholdExecuted: number;
  mintRecipient: Address;
  messageSender: Address;
};

/** Pinned Ethereum composers permitted to burn Ethereum USDC -> Base USDC via Circle CCTP V2 (`CRV-FC2-02`, `CRV-FC2-05`). */
export const BASE_PINNED_PAYOUT_COMPOSERS: readonly Address[] = [
  BASE_MAINNET_PIN.buyComposer,
  BASE_MAINNET_PIN.depositComposer,
  BASE_MAINNET_PIN.redeemComposer,
];

/**
 * Validates an Ethereum (domain 0) -> Base (domain 6) CCTP V2 `MessageV2`/`BurnMessageV2` payout or
 * refund message before calling `MessageTransmitterV2.receiveMessage` on Base (both client self-claims
 * in `BaseCctpTrackers.tsx` and `/api/base/read` simulation validation).
 *
 * Enforces exact 376-byte BurnMessageV2 (zero `hookData`), `sourceDomain === 0`, `destinationDomain === 6`,
 * pinned `TokenMessengerV2` sender/recipient, canonical Ethereum USDC `burnToken`, pinned Ethereum composer
 * `messageSender`, canonical non-zero EVM `mintRecipient` (matching `expectedOwner` when supplied), and
 * `destinationCaller` either zero (permissionless) or matching `mintRecipient` / `expectedOwner`.
 */
export function assertBasePayoutCctpMessage(
  messageHex: Hex,
  expectedOwner?: Address,
  allowedComposers: readonly Address[] = BASE_PINNED_PAYOUT_COMPOSERS,
): VerifiedBasePayoutCctpMessage {
  if (typeof messageHex !== "string" || !/^0x([0-9a-fA-F]{2})+$/.test(messageHex)) {
    throw new Error("Invalid Ethereum-to-Base CCTP message bytes.");
  }
  const exactBytes = 376;
  const byteLen = (messageHex.length - 2) / 2;
  if (byteLen !== exactBytes) {
    throw new Error("Ethereum-to-Base CCTP message must be an exact 376-byte BurnMessageV2 without hookData.");
  }
  const u32At = (offset: number): number => Number.parseInt(messageHex.slice(2 + offset * 2, 2 + offset * 2 + 8), 16);
  const wordAt = (offset: number): Hex =>
    `0x${messageHex.slice(2 + offset * 2, 2 + offset * 2 + 64).toLowerCase()}` as Hex;

  const version = u32At(0);
  const sourceDomain = u32At(4);
  const destinationDomain = u32At(8);
  const nonce = wordAt(12);
  const sender = wordAt(44);
  const recipient = wordAt(76);
  const destinationCaller = wordAt(108);
  const minFinality = u32At(140);
  const finalityThresholdExecuted = u32At(144);
  const burnVersion = u32At(148);
  const burnToken = wordAt(152);
  const mintRecipientWord = wordAt(184);
  const amountUsdc = BigInt(wordAt(216));
  const messageSenderWord = wordAt(248);
  const maxFee = BigInt(wordAt(280));
  const feeExecuted = BigInt(wordAt(312));

  const messengerWord = baseRecipientWord(BASE_BRIDGE.tokenMessengerV2).toLowerCase();
  const burnTokenWord = baseRecipientWord(BASE_BRIDGE.ethereumUsdc).toLowerCase();
  const zeroWord = `0x${"0".repeat(64)}`;
  const pinnedByWord = new Map(
    allowedComposers.map((c) => {
      const checked = baseAddress(c, "composer");
      return [baseRecipientWord(checked).toLowerCase(), checked] as const;
    }),
  );
  const matchedComposer = pinnedByWord.get(messageSenderWord);
  const isCanonicalEvmWord = (w: string): boolean =>
    /^0x0{24}[0-9a-f]{40}$/.test(w) && w !== zeroWord;

  if (
    version !== 1 ||
    sourceDomain !== BASE_BRIDGE.ethereumCctpDomain ||
    destinationDomain !== BASE_BRIDGE.baseCctpDomain ||
    nonce === zeroWord ||
    sender !== messengerWord ||
    recipient !== messengerWord ||
    (minFinality !== BASE_BRIDGE.cctpFastFinality && minFinality !== BASE_BRIDGE.cctpStandardFinality) ||
    (finalityThresholdExecuted !== BASE_BRIDGE.cctpFastFinality &&
      finalityThresholdExecuted !== BASE_BRIDGE.cctpStandardFinality) ||
    finalityThresholdExecuted < minFinality ||
    burnVersion !== 1 ||
    burnToken !== burnTokenWord ||
    !isCanonicalEvmWord(mintRecipientWord) ||
    !matchedComposer ||
    amountUsdc <= 0n ||
    maxFee >= amountUsdc ||
    feeExecuted > maxFee
  ) {
    throw new Error("Ethereum-to-Base CCTP message header does not match pinned Forest Road composers.");
  }

  const mintRecipient = getAddress(`0x${mintRecipientWord.slice(26)}`);
  if (expectedOwner !== undefined) {
    const owner = baseAddress(expectedOwner, "owner");
    const ownerWord = baseRecipientWord(owner).toLowerCase();
    if (mintRecipientWord !== ownerWord) {
      throw new Error("Ethereum-to-Base CCTP payout recipient does not match the connected wallet.");
    }
    if (destinationCaller !== zeroWord && destinationCaller !== ownerWord) {
      throw new Error("Ethereum-to-Base CCTP destinationCaller does not permit this wallet to claim.");
    }
  } else if (destinationCaller !== zeroWord && destinationCaller !== mintRecipientWord) {
    throw new Error("Ethereum-to-Base CCTP destinationCaller must be permissionless or match mintRecipient.");
  }

  return {
    nonce,
    amountUsdc,
    feeExecuted,
    netUsdc: amountUsdc - feeExecuted,
    finalityThresholdExecuted,
    mintRecipient,
    messageSender: matchedComposer,
  };
}

/** Extracts a trimmed non-empty error string from a failed JSON response payload. */
export function baseApiErrorMessage(json: unknown, fallback: string): string {
  const raw = json && typeof json === "object" ? (json as {message?: unknown}).message : undefined;
  return typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
}
