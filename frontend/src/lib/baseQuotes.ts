/**
 * Base cross-chain Circle CCTP V2 buy/mint (`BaseCctpBuyComposer` / `BaseCctpDepositComposer`) and
 * Base 1:1 FIFO queue redemption (`BaseRedeemComposer`) quote preparation & browser re-verification.
 * Fail-closed on paused contracts, compliance blocks, changed code hashes, enforced options, and reorgs.
 */
import {keccak256, parseAbi, zeroAddress, type Abi, type Address, type Hex} from "viem";
import {
  BASE_BRIDGE,
  BASE_COMPOSER_VIEW_ABI,
  BASE_MAINNET_PIN,
  baseAddress,
  baseBindingId,
  baseBuyHookData,
  baseDepositHookData,
  baseMinimumShares,
  baseRecipientWord,
  baseRoundedEthereumShares,
  baseSharesFromEthereum,
  baseUint,
  buildBaseCctpBurnCalldata,
  type BaseBridgeBindings,
  type BaseCoreBindings,
} from "./baseBridge";
import {
  BASE_REDEEM,
  BASE_REDEEM_VIEW_ABI,
  BaseOptionsNotEnforced,
  assertBaseComposerRecipient,
  assertBaseRedeemTerms,
  baseFloorUsdc,
  baseRedeemOptionsFor,
  baseRedeemableShares,
  buildBaseRedeemSendParam,
  type BaseOftSendParam,
  type BaseRedeemTerms,
} from "./baseRedeem";
import {BRIDGE, BRIDGE_VIEW_ABI, MAINNET_VAULT_PROXY_CODE_HASH, STARGATE_ABI} from "./bscBridge";
import {BRIDGE_V4_QUOTER_ABI, type BridgeHead, type BridgeReader} from "./bscBuyQuote";
import {OFT_OPTIONS_ABI, REDEEM_QUEUE_ABI} from "./bscRedeem";
import {CAPACITY_ABI, clearsQueueMinimum, queueMinimumRefusal} from "./bscRedeemQuote";
import {assertSettlement, parseSettlement, readSettlementFreeze, type SettlementFreeze} from "./bscRedeemFreeze";
import {isValidSharePriceUsd18, sharePricesConsistent} from "./chainSmartRouter";

const ZERO_BLOCK_HASH_RE = /^0x0{64}$/;

type OftQuote = readonly [
  {minAmountLD: bigint; maxAmountLD: bigint},
  readonly unknown[],
  {amountSentLD: bigint; amountReceivedLD: bigint},
];
type Fee = {nativeFee: bigint; lzTokenFee: bigint};

const BASE_PRIMARY_CORE_ABI = parseAbi([
  "function paused() view returns (bool)",
  "function modules() view returns (address usdfr, address compliance, address reserves)",
  "function backingDeficit() view returns (uint256)",
  "function idleCustodyShortfall() view returns (uint256)",
  "function requireAccrualFresh() view",
  "function previewRedeem(uint256 shares) view returns (uint256)",
]);

export class BaseQuoteUnavailable extends Error {}

function requireThat(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new BaseQuoteUnavailable(msg);
}

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export type BaseCctpFinality = "standard" | "fast";

export type BaseCctpBuyInput = {
  account: Address;
  route: "stake" | "mint";
  amountUsdc: bigint;
  slippageBps: bigint;
  finality: BaseCctpFinality;
};

export type BaseCctpBuyQuote = {
  version: 1;
  binding: Hex;
  account: Address;
  route: "stake" | "mint";
  routeId: bigint;
  composer: Address;
  amountUsdc: bigint;
  maxFeeUsdc: bigint;
  netUsdc: bigint;
  minFinalityThreshold: 1000 | 2000;
  slippageBps: bigint;
  deadline: bigint;
  expectedShares24: bigint;
  minimumShares24: bigint;
  expectedBaseShares18: bigint;
  minimumBaseShares18: bigint;
  /** Estimated Ethereum share-price NAV (18-dec USD per sUSDfr) at quote block for fair comparison. */
  sharePriceUsd18: bigint;
  /** LayerZero ETH message fee on Ethereum to deliver minted/bought sUSDfr back to Base. */
  returnNativeFeeWei: bigint;
  hookData: Hex;
  burnTo: Address;
  burnCalldata: Hex;
  ethereumBlock: BridgeHead;
  baseBlock: BridgeHead;
  createdAt: number;
  expiresAt: number;
  /** Browser-clock liveness deadline (`requestedAt + BASE_BRIDGE.quoteLifetimeMs`). Never sent by server. */
  validUntil?: number;
};

/** Default Fast Transfer max fee ceiling: 10 bps (0.1%), minimum 1 USDC unit, strictly below amountUsdc & 3% cap. */
export function computeBaseCctpMaxFee(amountUsdc: bigint, finality: BaseCctpFinality): bigint {
  if (finality === "standard") return 0n;
  const tenBps = (amountUsdc * 10n + 9_999n) / 10_000n;
  const maxAllowed = (amountUsdc * BASE_BRIDGE.maxCctpFeeBps) / 10_000n;
  const candidate = tenBps > 0n ? tenBps : 1n;
  requireThat(candidate < amountUsdc && candidate <= maxAllowed, "Amount is too small for CCTP fast transfer fee bounds.");
  return candidate;
}

export function parseBaseCctpBuyInput(raw: unknown): BaseCctpBuyInput {
  requireThat(raw && typeof raw === "object" && !Array.isArray(raw), "Invalid Base buy request.");
  const v = raw as Record<string, unknown>;
  requireThat(v.route === "stake" || v.route === "mint", "Unsupported Base cross-chain buy route.");
  const finality: BaseCctpFinality = v.finality === "fast" ? "fast" : "standard";
  const amountUsdc = baseUint(v.amountUsdc, "USDC amount", 128);
  requireThat(amountUsdc > 0n, "Enter a USDC amount greater than zero.");
  const slippageBps = baseUint(v.slippageBps, "slippage", 16);
  requireThat(slippageBps >= 5n && slippageBps <= 300n, "Slippage must be between 0.05% and 3%.");
  return {
    account: baseAddress(v.account, "account"),
    route: v.route,
    amountUsdc,
    slippageBps,
    finality,
  };
}

export function assertBaseQuoteLive(validUntil: number | undefined, now: number): void {
  requireThat(
    typeof validUntil === "number" && Number.isSafeInteger(validUntil) && Number.isSafeInteger(now) && now < validUntil,
    "The Base quote expired. Refresh and review it again.",
  );
}

/** Browser-side re-verification of Base CCTP V2 buy/mint quote and exact `depositForBurnWithHook` calldata. */
export function assertBaseCctpBuyQuote(
  q: BaseCctpBuyQuote,
  bindings: BaseBridgeBindings,
  input: BaseCctpBuyInput,
  timing?: {requestedAt?: number; now?: number},
): void {
  requireThat(
    Number.isSafeInteger(q.createdAt) &&
      Number.isSafeInteger(q.expiresAt) &&
      q.expiresAt - q.createdAt === BASE_BRIDGE.quoteLifetimeMs,
    "The Base quote expired. Refresh and review it again.",
  );
  requireThat(
    q.ethereumBlock.number >= BigInt(bindings.ethereumStartBlock) &&
      q.baseBlock.number >= BigInt(bindings.baseStartBlock) &&
      !ZERO_BLOCK_HASH_RE.test(q.ethereumBlock.hash) &&
      !ZERO_BLOCK_HASH_RE.test(q.baseBlock.hash),
    "Base bridge quote block precedes the verified deployment start block or has an invalid hash.",
  );
  const anchorFromValidUntil =
    typeof q.validUntil === "number" && Number.isSafeInteger(q.validUntil)
      ? q.validUntil - BASE_BRIDGE.quoteLifetimeMs
      : undefined;
  const minAnchorMs = timing?.requestedAt ?? anchorFromValidUntil ?? q.createdAt;
  const maxAnchorMs = timing?.now ?? (anchorFromValidUntil !== undefined ? q.validUntil! : q.createdAt);
  requireThat(
    Number.isSafeInteger(minAnchorMs) && Number.isSafeInteger(maxAnchorMs) && maxAnchorMs >= minAnchorMs,
    "The Base quote clock bounds are invalid.",
  );
  const minBlockSec = BigInt(Math.floor(minAnchorMs / 1000) - 180);
  const maxBlockSec = BigInt(Math.floor(maxAnchorMs / 1000) + 60);
  for (const h of [q.ethereumBlock, q.baseBlock]) {
    requireThat(
      h.timestamp >= minBlockSec && h.timestamp <= maxBlockSec,
      "The Base quote block timestamp is outside acceptable real-time bounds.",
    );
  }
  const expectedComposer = input.route === "mint" ? bindings.depositComposer : bindings.buyComposer;
  const expectedRouteId = input.route === "mint" ? 0n : baseUint(bindings.stakeRouteId, "stakeRouteId");
  const expectedFinality = input.finality === "fast" ? BASE_BRIDGE.cctpFastFinality : BASE_BRIDGE.cctpStandardFinality;
  const expectedMaxFee = computeBaseCctpMaxFee(input.amountUsdc, input.finality);

  requireThat(
    q.version === 1 &&
      q.binding === baseBindingId(bindings) &&
      same(q.account, input.account) &&
      q.route === input.route &&
      q.routeId === expectedRouteId &&
      same(q.composer, expectedComposer) &&
      q.amountUsdc === input.amountUsdc &&
      q.maxFeeUsdc === expectedMaxFee &&
      q.netUsdc > 0n &&
      q.netUsdc === input.amountUsdc - expectedMaxFee &&
      q.minFinalityThreshold === expectedFinality &&
      q.slippageBps === input.slippageBps &&
      q.expectedShares24 > 0n &&
      q.expectedBaseShares18 > 0n &&
      q.expectedBaseShares18 === baseSharesFromEthereum(q.expectedShares24) &&
      isValidSharePriceUsd18(q.sharePriceUsd18),
    "The Base quote no longer matches the selected wallet, deployment, or amount.",
  );
  // CRV-FC4-03: enforce implied USDC-to-sUSDfr share-price consistency unconditionally (no $10 cutoff
  // and no expectedBaseShares18 === 0n bypass) so small-amount quotes cannot evade NAV bounds.
  const impliedSharePrice18 = (q.netUsdc * 10n ** 30n) / q.expectedBaseShares18;
  requireThat(
    isValidSharePriceUsd18(impliedSharePrice18) &&
      sharePricesConsistent(q.sharePriceUsd18, impliedSharePrice18, 3_500n),
    "The Base quote share price disagrees with the quoted USDC-to-sUSDfr conversion rate.",
  );
  const recomputedMin = baseMinimumShares(q.expectedShares24, input.slippageBps);
  requireThat(
    q.minimumShares24 === recomputedMin && q.minimumBaseShares18 === baseSharesFromEthereum(recomputedMin),
    "The Base slippage bound changed.",
  );
  requireThat(
    q.deadline === q.ethereumBlock.timestamp + BASE_BRIDGE.cctpDeadlineSeconds &&
      q.returnNativeFeeWei > 0n &&
      q.returnNativeFeeWei <= BASE_BRIDGE.maxNativeFeeWei,
    "The Base quote deadline or Ethereum return fee is invalid.",
  );
  const expectedHook =
    input.route === "mint"
      ? baseDepositHookData(input.account, recomputedMin, q.deadline)
      : baseBuyHookData(expectedRouteId, input.account, recomputedMin, q.deadline);
  requireThat(same(q.hookData, expectedHook), "The Base CCTP hookData does not match the reviewed quote.");
  const rebuilt = buildBaseCctpBurnCalldata({
    amountUsdc: input.amountUsdc,
    composer: expectedComposer,
    maxFeeUsdc: expectedMaxFee,
    minFinalityThreshold: expectedFinality,
    hookData: expectedHook,
  });
  requireThat(
    same(q.burnTo, rebuilt.to) && same(q.burnCalldata, rebuilt.data),
    "The prepared Base CCTP transaction does not match the reviewed quote.",
  );
}

/** Server-side fail-closed quote builder for Base CCTP V2 Buy (`stake`) or 1:1 Primary Mint (`mint`). */
export async function prepareBaseCctpBuyQuote(
  bindings: BaseBridgeBindings,
  input: BaseCctpBuyInput,
  eth: BridgeReader,
  base: BridgeReader,
  options: {primaryMintEnabled?: boolean; clock?: () => number} = {},
): Promise<BaseCctpBuyQuote> {
  const clock = options.clock ?? Date.now;
  requireThat(eth.chainId === BASE_BRIDGE.ethereumChain && base.chainId === BASE_BRIDGE.baseChain, "Wrong Base quote networks.");
  if (input.route === "mint") {
    requireThat(options.primaryMintEnabled === true, "Base 1:1 primary mint is not enabled.");
  }

  const started = clock();
  const [e, b] = await Promise.all([eth.block(), base.block()]);
  for (const h of [e, b]) {
    requireThat(
      h.number > 0n &&
        h.timestamp * 1000n <= BigInt(started + 15_000) &&
        h.timestamp * 1000n >= BigInt(started - 90_000),
      "A quote network head is stale or in the future.",
    );
  }
  requireThat(
    e.number >= BigInt(bindings.ethereumStartBlock) && b.number >= BigInt(bindings.baseStartBlock),
    "Base bridge deployment is ahead of the network head.",
  );

  const composer = input.route === "mint" ? bindings.depositComposer : bindings.buyComposer;
  const composerHash = input.route === "mint" ? bindings.codeHashes.depositComposer : bindings.codeHashes.buyComposer;
  const [adapterCode, oftCode, composerCode, vaultCode] = await Promise.all([
    eth.code(bindings.adapter, e.number),
    base.code(bindings.oft, b.number),
    eth.code(composer, e.number),
    eth.code(BASE_BRIDGE.vault, e.number),
  ]);
  requireThat(adapterCode && adapterCode !== "0x" && same(keccak256(adapterCode), bindings.codeHashes.adapter), "Runtime identity changed: adapter.");
  requireThat(oftCode && oftCode !== "0x" && same(keccak256(oftCode), bindings.codeHashes.oft), "Runtime identity changed: oft.");
  requireThat(composerCode && composerCode !== "0x" && same(keccak256(composerCode), composerHash), "Runtime identity changed: composer.");
  // CRV-FC4-08: Verify pinned Ethereum sUSDfr ERC1967Proxy runtime code hash on buy/mint parity with redeem.
  requireThat(
    vaultCode && vaultCode !== "0x" && same(keccak256(vaultCode), MAINNET_VAULT_PROXY_CODE_HASH),
    "Runtime identity changed: vault proxy.",
  );

  const er = <T>(at: Address, abi: Abi, name: string, args: readonly unknown[] = []) => eth.read<T>(at, abi, name, args, e.number);
  const br = <T>(at: Address, abi: Abi, name: string, args: readonly unknown[] = []) => base.read<T>(at, abi, name, args, b.number);
  const ev = <T>(at: Address, name: string, args: readonly unknown[] = []) => er<T>(at, BRIDGE_VIEW_ABI, name, args);
  const bv = <T>(at: Address, name: string, args: readonly unknown[] = []) => br<T>(at, BRIDGE_VIEW_ABI, name, args);

  const [
    composerPaused,
    adapterPaused,
    oftPaused,
    blockedEth,
    blockedBase,
    adapterPeer,
    oftPeer,
    adapterToken,
    oftDecimals,
    oftShared,
    vaultDecimals,
    adapterShared,
    inboundCapacity,
    oneShareUsd18,
  ] = await Promise.all([
    er<boolean>(composer, BASE_COMPOSER_VIEW_ABI, "paused"),
    ev<boolean>(bindings.adapter, "paused"),
    bv<boolean>(bindings.oft, "paused"),
    ev<boolean>(BASE_BRIDGE.compliance, "isJurisdictionBlocked", [input.account]),
    bv<boolean>(bindings.oft, "isBlocked", [input.account]),
    ev<Hex>(bindings.adapter, "peers", [BASE_BRIDGE.baseEid]),
    bv<Hex>(bindings.oft, "peers", [BASE_BRIDGE.ethereumEid]),
    ev<Address>(bindings.adapter, "token"),
    bv<number>(bindings.oft, "decimals"),
    bv<number>(bindings.oft, "sharedDecimals"),
    ev<number>(BASE_BRIDGE.vault, "decimals"),
    ev<number>(bindings.adapter, "sharedDecimals"),
    bv<readonly [bigint, bigint]>(bindings.oft, "inboundCapacity", [BASE_BRIDGE.ethereumEid]),
    ev<bigint>(BASE_BRIDGE.vault, "convertToAssets", [10n ** 24n]),
  ]);

  requireThat(!composerPaused && !adapterPaused && !oftPaused, "The Base bridge route is paused.");
  requireThat(!blockedEth && !blockedBase, "This wallet is subject to a compliance hold.");
  requireThat(
    same(adapterPeer, baseRecipientWord(bindings.oft)) &&
      same(oftPeer, baseRecipientWord(bindings.adapter)) &&
      same(adapterToken, BASE_BRIDGE.vault) &&
      Number(oftDecimals) === BASE_BRIDGE.baseShareDecimals &&
      Number(oftShared) === BASE_BRIDGE.sharedDecimals &&
      Number(vaultDecimals) === BASE_BRIDGE.ethereumShareDecimals &&
      Number(adapterShared) === BASE_BRIDGE.sharedDecimals,
    "The Base share bridge peer or precision binding changed.",
  );

  const maxFeeUsdc = computeBaseCctpMaxFee(input.amountUsdc, input.finality);
  const netUsdc = input.amountUsdc - maxFeeUsdc;
  requireThat(netUsdc > 0n && netUsdc < 1n << 128n, "Net USDC after CCTP fee must be positive.");

  let rawShares24: bigint;
  let routeId = 0n;

  if (input.route === "mint") {
    const [kycAllowed, composerKyc, senderAllowed, controllerPaused, vaultPaused, usdfrPaused, modules, deficit] =
      await Promise.all([
        ev<boolean>(BASE_BRIDGE.compliance, "isAllowed", [input.account]),
        ev<boolean>(BASE_BRIDGE.compliance, "isAllowed", [composer]),
        er<boolean>(composer, BASE_COMPOSER_VIEW_ABI, "senderAllowed", [input.account]),
        er<boolean>(BASE_BRIDGE.controller, BASE_PRIMARY_CORE_ABI, "paused"),
        er<boolean>(BASE_BRIDGE.vault, BASE_PRIMARY_CORE_ABI, "paused"),
        er<boolean>(BASE_BRIDGE.usdfr, BASE_PRIMARY_CORE_ABI, "paused"),
        er<readonly [Address, Address, Address]>(BASE_BRIDGE.controller, BASE_PRIMARY_CORE_ABI, "modules"),
        er<bigint>(BASE_BRIDGE.controller, BASE_PRIMARY_CORE_ABI, "backingDeficit"),
      ]);
    const [modUsdfr, modCompliance, reserves] = modules;
    requireThat(
      same(modUsdfr, BASE_BRIDGE.usdfr) && same(modCompliance, BASE_BRIDGE.compliance) && !same(reserves, zeroAddress),
      "Ethereum primary mint modules changed.",
    );
    const [reservesPaused, custodyShortfall] = await Promise.all([
      er<boolean>(reserves, BASE_PRIMARY_CORE_ABI, "paused"),
      er<bigint>(reserves, BASE_PRIMARY_CORE_ABI, "idleCustodyShortfall"),
    ]);
    requireThat(!controllerPaused && !vaultPaused && !usdfrPaused && !reservesPaused, "Ethereum primary minting is paused.");
    requireThat(composerKyc, "Base 1:1 deposit composer is not allowlisted on Ethereum.");
    requireThat(kycAllowed && senderAllowed, "This wallet is not allowlisted for Base 1:1 primary mint.");
    requireThat(deficit === 0n, "Primary minting is closed while backing has a deficit.");
    requireThat(custodyShortfall === 0n, "Primary minting is closed while reserve custody is under reconciliation.");
    try {
      await er<void>(reserves, BASE_PRIMARY_CORE_ABI, "requireAccrualFresh");
    } catch {
      throw new BaseQuoteUnavailable("Ethereum reserve accrual is stale; primary minting is temporarily closed.");
    }
    rawShares24 = await ev<bigint>(BASE_BRIDGE.vault, "previewDeposit", [netUsdc * 10n ** 12n]);
  } else {
    routeId = baseUint(bindings.stakeRouteId, "stakeRouteId");
    const [composerKyc, vaultPaused, usdfrPaused, routeInfo] = await Promise.all([
      ev<boolean>(BASE_BRIDGE.compliance, "isAllowed", [composer]),
      ev<boolean>(BASE_BRIDGE.vault, "paused"),
      ev<boolean>(BASE_BRIDGE.usdfr, "paused"),
      er<readonly [Address, boolean, number]>(composer, BASE_COMPOSER_VIEW_ABI, "routes", [routeId]),
    ]);
    requireThat(!vaultPaused && !usdfrPaused, "Ethereum vault or USDfr transfers are paused.");
    const [target, enabled, minNavBps] = routeInfo;
    requireThat(!composerKyc, "The public Base buy composer must not be on the primary allowlist.");
    requireThat(enabled && !same(target, zeroAddress) && Number(minNavBps) >= 9500, "The Base market buy route is unavailable.");
    const [routeKyc, key, manager, vault, tokenOut, stake] = await Promise.all([
      ev<boolean>(BASE_BRIDGE.compliance, "isAllowed", [target]),
      ev<{currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address}>(target, "poolKey"),
      ev<Address>(target, "poolManager"),
      ev<Address>(target, "vault"),
      ev<Address>(target, "tokenOut"),
      ev<boolean>(target, "stake"),
    ]);
    const usdcFirst = BigInt(BASE_BRIDGE.ethereumUsdc) < BigInt(BASE_BRIDGE.usdfr);
    requireThat(
      !routeKyc &&
        same(manager, BASE_BRIDGE.v4PoolManager) &&
        same(vault, BASE_BRIDGE.vault) &&
        same(tokenOut, BASE_BRIDGE.usdfr) &&
        stake === true &&
        same(key.currency0, usdcFirst ? BASE_BRIDGE.ethereumUsdc : BASE_BRIDGE.usdfr) &&
        same(key.currency1, usdcFirst ? BASE_BRIDGE.usdfr : BASE_BRIDGE.ethereumUsdc) &&
        key.fee === 375 &&
        key.tickSpacing === 4 &&
        same(key.hooks, zeroAddress),
      "The Ethereum market route no longer matches the reviewed pool.",
    );
    const [usdfrOut] = await er<readonly [bigint, bigint]>(BRIDGE.v4Quoter, BRIDGE_V4_QUOTER_ABI, "quoteExactInputSingle", [
      {poolKey: key, zeroForOne: usdcFirst, exactAmount: netUsdc, hookData: "0x"},
    ]);
    requireThat(usdfrOut > 0n, "The Ethereum market pool returned no output.");
    rawShares24 = await ev<bigint>(BASE_BRIDGE.vault, "previewDeposit", [usdfrOut]);
    const navShares = await ev<bigint>(BASE_BRIDGE.vault, "convertToShares", [netUsdc * 10n ** 12n]);
    requireThat(
      baseRoundedEthereumShares(rawShares24) >= (navShares * BigInt(minNavBps)) / 10_000n,
      "The Ethereum market quote is below the approved NAV floor.",
    );
  }

  const expectedShares24 = baseRoundedEthereumShares(rawShares24);
  const minimumShares24 = baseMinimumShares(expectedShares24, input.slippageBps);
  const sharedUnits = expectedShares24 / BASE_BRIDGE.ethereumShareDust;
  requireThat(sharedUnits > 0n && sharedUnits < 1n << 64n && sharedUnits <= inboundCapacity[1], "Base inbound share bridge capacity is insufficient right now.");

  const returnParam = {
    dstEid: BASE_BRIDGE.baseEid,
    to: baseRecipientWord(input.account),
    amountLD: expectedShares24,
    minAmountLD: minimumShares24,
    extraOptions: "0x" as Hex,
    composeMsg: "0x" as Hex,
    oftCmd: "0x" as Hex,
  };
  const [[returnLimit, , returnReceipt], returnFee] = await Promise.all([
    er<OftQuote>(bindings.adapter, STARGATE_ABI, "quoteOFT", [returnParam]),
    er<Fee>(bindings.adapter, STARGATE_ABI, "quoteSend", [returnParam, false]),
  ]);
  requireThat(
    expectedShares24 >= returnLimit.minAmountLD &&
      expectedShares24 <= returnLimit.maxAmountLD &&
      returnReceipt.amountSentLD === expectedShares24 &&
      returnReceipt.amountReceivedLD === expectedShares24,
    "The Base share return bridge has insufficient capacity.",
  );
  requireThat(
    returnFee.nativeFee > 0n && returnFee.nativeFee <= BASE_BRIDGE.maxNativeFeeWei && returnFee.lzTokenFee === 0n,
    "Could not quote LayerZero return fee.",
  );

  const minFinalityThreshold = input.finality === "fast" ? BASE_BRIDGE.cctpFastFinality : BASE_BRIDGE.cctpStandardFinality;
  const deadline = e.timestamp + BASE_BRIDGE.cctpDeadlineSeconds;
  const hookData =
    input.route === "mint"
      ? baseDepositHookData(input.account, minimumShares24, deadline)
      : baseBuyHookData(routeId, input.account, minimumShares24, deadline);
  const burn = buildBaseCctpBurnCalldata({
    amountUsdc: input.amountUsdc,
    composer,
    maxFeeUsdc,
    minFinalityThreshold,
    hookData,
  });

  const [eAgain, bAgain] = await Promise.all([eth.block(e.number), base.block(b.number)]);
  requireThat(eAgain.hash === e.hash && bAgain.hash === b.hash, "A quote block changed. Refresh the quote.");

  const quote: BaseCctpBuyQuote = {
    version: 1,
    binding: baseBindingId(bindings),
    account: input.account,
    route: input.route,
    routeId,
    composer,
    amountUsdc: input.amountUsdc,
    maxFeeUsdc,
    netUsdc,
    minFinalityThreshold,
    slippageBps: input.slippageBps,
    deadline,
    expectedShares24,
    minimumShares24,
    expectedBaseShares18: baseSharesFromEthereum(expectedShares24),
    minimumBaseShares18: baseSharesFromEthereum(minimumShares24),
    sharePriceUsd18: oneShareUsd18,
    returnNativeFeeWei: returnFee.nativeFee,
    hookData,
    burnTo: burn.to,
    burnCalldata: burn.data,
    ethereumBlock: e,
    baseBlock: b,
    createdAt: started,
    expiresAt: started + BASE_BRIDGE.quoteLifetimeMs,
  };
  assertBaseCctpBuyQuote(quote, bindings, input);
  return quote;
}

export function parseBaseCctpBuyQuote(
  raw: unknown,
  bindings: BaseBridgeBindings,
  input: BaseCctpBuyInput,
  requestedAt: number,
  now: number = Date.now(),
): BaseCctpBuyQuote {
  requireThat(raw && typeof raw === "object" && !Array.isArray(raw), "Invalid Base buy quote response.");
  const v = raw as Record<string, unknown>;
  requireThat(v.version === 1 && (v.route === "stake" || v.route === "mint"), "Invalid Base buy quote identity.");
  requireThat(typeof v.binding === "string" && /^0x[0-9a-fA-F]{64}$/.test(v.binding), "Invalid Base binding id.");
  requireThat(v.minFinalityThreshold === 1000 || v.minFinalityThreshold === 2000, "Invalid CCTP finality.");
  requireThat(typeof v.hookData === "string" && /^0x[0-9a-fA-F]+$/.test(v.hookData), "Invalid CCTP hookData.");
  requireThat(typeof v.burnCalldata === "string" && /^0x[0-9a-fA-F]+$/.test(v.burnCalldata), "Invalid CCTP burn calldata.");
  requireThat(Number.isSafeInteger(v.createdAt) && Number.isSafeInteger(v.expiresAt), "Invalid Base quote timestamps.");
  const parseHead = (h: unknown): BridgeHead => {
    requireThat(h && typeof h === "object" && !Array.isArray(h), "Invalid quote block.");
    const r = h as Record<string, unknown>;
    requireThat(
      typeof r.hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(r.hash) && !ZERO_BLOCK_HASH_RE.test(r.hash),
      "Invalid quote block hash.",
    );
    return {number: baseUint(r.number, "block", 64), timestamp: baseUint(r.timestamp, "timestamp", 64), hash: r.hash as Hex};
  };
  const quote: BaseCctpBuyQuote = {
    version: 1,
    binding: v.binding as Hex,
    account: baseAddress(v.account, "account"),
    route: v.route,
    routeId: baseUint(v.routeId, "routeId"),
    composer: baseAddress(v.composer, "composer"),
    amountUsdc: baseUint(v.amountUsdc, "amountUsdc"),
    maxFeeUsdc: baseUint(v.maxFeeUsdc, "maxFeeUsdc"),
    netUsdc: baseUint(v.netUsdc, "netUsdc"),
    minFinalityThreshold: v.minFinalityThreshold,
    slippageBps: baseUint(v.slippageBps, "slippageBps", 16),
    deadline: baseUint(v.deadline, "deadline"),
    expectedShares24: baseUint(v.expectedShares24, "expectedShares24"),
    minimumShares24: baseUint(v.minimumShares24, "minimumShares24"),
    expectedBaseShares18: baseUint(v.expectedBaseShares18, "expectedBaseShares18"),
    minimumBaseShares18: baseUint(v.minimumBaseShares18, "minimumBaseShares18"),
    sharePriceUsd18: baseUint(v.sharePriceUsd18, "sharePriceUsd18"),
    returnNativeFeeWei: baseUint(v.returnNativeFeeWei, "returnNativeFeeWei"),
    hookData: v.hookData as Hex,
    burnTo: baseAddress(v.burnTo, "burnTo"),
    burnCalldata: v.burnCalldata as Hex,
    ethereumBlock: parseHead(v.ethereumBlock),
    baseBlock: parseHead(v.baseBlock),
    createdAt: v.createdAt as number,
    expiresAt: v.expiresAt as number,
    validUntil: requestedAt + BASE_BRIDGE.quoteLifetimeMs,
  };
  assertBaseCctpBuyQuote(quote, bindings, input, {requestedAt, now});
  assertBaseQuoteLive(quote.validUntil, now);
  return quote;
}

// ── Base 1:1 FIFO Queue Redemption (`BaseRedeemComposer` + CCTP V2) ──────────

export type BaseRedeemInput = {account: Address; amount: bigint} & BaseRedeemTerms;

export type BaseRedeemQuote = {
  version: 1;
  account: Address;
  composer: Address;
  amountRequested: bigint;
  amount: bigint;
  dustRemainder: bigint;
  maxCctpFeeBps: bigint;
  minFinalityThreshold: bigint;
  floor: bigint;
  ethereumShares24: bigint;
  estimatedClaimUsdfr18: bigint;
  parUsdc: bigint;
  maxCctpFeeUsdc: bigint;
  parReceiptUsdc: bigint;
  minimumReceiptUsdc: bigint;
  parMeetsFloor: boolean;
  queueMinimumUsdfr18: bigint;
  enforcedOptions: Hex;
  nativeFeeWei: bigint;
  send: BaseOftSendParam;
  settlement: SettlementFreeze;
  ethereumBlock: BridgeHead;
  baseBlock: BridgeHead;
  createdAt: number;
  expiresAt: number;
  validUntil?: number;
};

export function parseBaseRedeemInput(raw: unknown): BaseRedeemInput {
  requireThat(raw && typeof raw === "object" && !Array.isArray(raw), "Invalid Base redemption request.");
  const v = raw as Record<string, unknown>;
  const amount = baseUint(v.amount, "amount");
  requireThat(amount >= BASE_BRIDGE.baseShareDust && amount / BASE_BRIDGE.baseShareDust < 1n << 64n, "Amount is outside Base bridge precision.");
  const terms: BaseRedeemTerms = {
    maxCctpFeeBps: baseUint(v.maxCctpFeeBps, "maxCctpFeeBps", 16),
    minFinalityThreshold: baseUint(v.minFinalityThreshold, "minFinalityThreshold", 32),
    floor: baseUint(v.floor, "floor"),
  };
  try {
    assertBaseRedeemTerms(terms);
  } catch (err) {
    throw new BaseQuoteUnavailable((err as Error).message);
  }
  return {account: baseAddress(v.account, "account"), amount, ...terms};
}

export function assertBaseRedeemQuote(
  q: BaseRedeemQuote,
  composer: Address,
  input: BaseRedeemInput,
  timing?: {requestedAt?: number; now?: number},
): void {
  requireThat(
    Number.isSafeInteger(q.createdAt) &&
      Number.isSafeInteger(q.expiresAt) &&
      q.expiresAt - q.createdAt === BASE_REDEEM.quoteLifetimeMs,
    "The Base redemption quote expired. Refresh and review it again.",
  );
  // CRV-FC-10 / CRV-FC3-07: Enforce deployment start-block floors, non-zero block hashes, and real-time block-timestamp freshness bounds matching assertBaseCctpBuyQuote.
  requireThat(
    q.ethereumBlock.number >= BigInt(BASE_MAINNET_PIN.ethereumStartBlock) &&
      q.baseBlock.number >= BigInt(BASE_MAINNET_PIN.baseStartBlock) &&
      !ZERO_BLOCK_HASH_RE.test(q.ethereumBlock.hash) &&
      !ZERO_BLOCK_HASH_RE.test(q.baseBlock.hash),
    "Base redemption quote block precedes the verified deployment start block or has an invalid hash.",
  );
  const anchorFromValidUntil =
    typeof q.validUntil === "number" && Number.isSafeInteger(q.validUntil)
      ? q.validUntil - BASE_REDEEM.quoteLifetimeMs
      : undefined;
  const minAnchorMs = timing?.requestedAt ?? anchorFromValidUntil ?? q.createdAt;
  const maxAnchorMs = timing?.now ?? (anchorFromValidUntil !== undefined ? q.validUntil! : q.createdAt);
  requireThat(
    Number.isSafeInteger(minAnchorMs) && Number.isSafeInteger(maxAnchorMs) && maxAnchorMs >= minAnchorMs,
    "The Base redemption quote clock bounds are invalid.",
  );
  const minBlockSec = BigInt(Math.floor(minAnchorMs / 1000) - 180);
  const maxBlockSec = BigInt(Math.floor(maxAnchorMs / 1000) + 60);
  for (const h of [q.ethereumBlock, q.baseBlock]) {
    requireThat(
      h.timestamp >= minBlockSec && h.timestamp <= maxBlockSec,
      "The Base redemption quote block timestamp is outside acceptable real-time bounds.",
    );
  }
  requireThat(
    q.version === 1 &&
      same(q.account, input.account) &&
      same(q.composer, composer) &&
      q.amountRequested === input.amount &&
      q.maxCctpFeeBps === input.maxCctpFeeBps &&
      q.minFinalityThreshold === input.minFinalityThreshold &&
      q.floor === input.floor,
    "The wallet, amount, or terms changed. Review a new quote.",
  );
  try {
    assertBaseComposerRecipient(q.send, composer);
    assertSettlement(q.settlement);
  } catch (err) {
    throw new BaseQuoteUnavailable((err as Error).message);
  }
  requireThat(clearsQueueMinimum(q.estimatedClaimUsdfr18, q.queueMinimumUsdfr18), queueMinimumRefusal(q.queueMinimumUsdfr18, q.estimatedClaimUsdfr18));
  let options: {mode: "enforced"};
  try {
    options = baseRedeemOptionsFor(q.enforcedOptions);
  } catch (err) {
    throw new BaseQuoteUnavailable(
      err instanceof BaseOptionsNotEnforced
        ? "The Base bridge does not yet enforce the 3,000,000 compose gas options required for redemption."
        : "The Base bridge delivery options are unrecognised.",
    );
  }
  const expectedSend = buildBaseRedeemSendParam(composer, input.amount, input, options);
  const amount = baseRedeemableShares(input.amount);
  const impliedRedeemSharePrice18 = amount > 0n ? (q.estimatedClaimUsdfr18 * 10n ** 18n) / amount : 0n;
  // CRV-FC4-03: bound `estimatedClaimUsdfr18` per redeemed share within the realistic sUSDfr NAV corridor.
  requireThat(
    amount > 0n && isValidSharePriceUsd18(impliedRedeemSharePrice18),
    "The Base redemption quote claim is outside acceptable NAV bounds.",
  );
  const expectedParUsdc = q.estimatedClaimUsdfr18 / BASE_REDEEM.usdScale;
  const expectedMaxCctpFeeUsdc =
    q.maxCctpFeeBps === 0n ? 0n : (expectedParUsdc * q.maxCctpFeeBps + 9_999n) / 10_000n;
  const expectedParReceiptUsdc = expectedParUsdc > expectedMaxCctpFeeUsdc ? expectedParUsdc - expectedMaxCctpFeeUsdc : 0n;
  requireThat(
    q.amount === amount &&
      q.dustRemainder === input.amount - amount &&
      q.ethereumShares24 === amount * 10n ** 6n &&
      q.nativeFeeWei > 0n &&
      q.nativeFeeWei <= BASE_BRIDGE.maxNativeFeeWei &&
      expectedParUsdc > 0n &&
      q.parUsdc === expectedParUsdc &&
      q.maxCctpFeeUsdc === expectedMaxCctpFeeUsdc &&
      q.parReceiptUsdc === expectedParReceiptUsdc &&
      q.minimumReceiptUsdc === baseFloorUsdc(q.estimatedClaimUsdfr18, q.floor) &&
      q.parMeetsFloor === (q.parReceiptUsdc >= q.minimumReceiptUsdc) &&
      (["dstEid", "to", "amountLD", "minAmountLD", "extraOptions", "composeMsg", "oftCmd"] as const).every(
        (k) => q.send[k] === expectedSend[k],
      ),
    "The prepared Base redemption transaction does not match the reviewed quote.",
  );
}

export async function prepareBaseRedeemQuote(
  config: {bindings: BaseCoreBindings; redeem: {composer: Address; composerCodeHash: Hex; ethereumStartBlock: bigint}},
  input: BaseRedeemInput,
  eth: BridgeReader,
  base: BridgeReader,
  clock = Date.now,
): Promise<BaseRedeemQuote> {
  const {bindings, redeem} = config;
  const composer = redeem.composer;
  requireThat(eth.chainId === BASE_BRIDGE.ethereumChain && base.chainId === BASE_BRIDGE.baseChain, "Wrong Base redemption networks.");

  const started = clock();
  const [e, b] = await Promise.all([eth.block(), base.block()]);
  for (const h of [e, b]) {
    requireThat(
      h.number > 0n &&
        h.timestamp * 1000n <= BigInt(started + 15_000) &&
        h.timestamp * 1000n >= BigInt(started - 90_000),
      "A network head is stale or in the future.",
    );
  }
  requireThat(
    e.number >= redeem.ethereumStartBlock && b.number >= BigInt(bindings.baseStartBlock),
    "The Base redemption deployment is ahead of the network head.",
  );

  const ev = <T>(at: Address, name: string, args: readonly unknown[] = []) => eth.read<T>(at, BRIDGE_VIEW_ABI, name, args, e.number);
  const bv = <T>(at: Address, name: string, args: readonly unknown[] = []) => base.read<T>(at, BRIDGE_VIEW_ABI, name, args, b.number);

  const [composerPaused, adapterPaused, oftPaused, kycOwner, blockedEth, blockedBase] = await Promise.all([
    eth.read<boolean>(composer, BASE_REDEEM_VIEW_ABI, "paused", [], e.number),
    ev<boolean>(bindings.adapter, "paused"),
    bv<boolean>(bindings.oft, "paused"),
    ev<boolean>(BASE_BRIDGE.compliance, "isAllowed", [input.account]),
    ev<boolean>(BASE_BRIDGE.compliance, "isJurisdictionBlocked", [input.account]),
    bv<boolean>(bindings.oft, "isBlocked", [input.account]),
  ]);
  requireThat(!composerPaused, "Base queue redemption is paused.");
  requireThat(!adapterPaused && !oftPaused, "The Base sUSDfr share bridge is paused.");
  requireThat(!blockedEth && !blockedBase, "This wallet is subject to a compliance hold.");
  requireThat(kycOwner, "This wallet is not KYC-verified on Ethereum. Only KYC-verified wallets can redeem through the Ethereum 1:1 queue (use the local Curve pool for instant non-KYC swaps).");

  const [composerCode, adapterCode, oftCode, vaultCode, baseAccountCode, ethAccountCode] = await Promise.all([
    eth.code(composer, e.number),
    eth.code(bindings.adapter, e.number),
    base.code(bindings.oft, b.number),
    eth.code(BASE_BRIDGE.vault, e.number),
    base.code(input.account, b.number, {skipCache: true}),
    eth.code(input.account, e.number, {skipCache: true}),
  ]);
  requireThat(composerCode && composerCode !== "0x" && same(keccak256(composerCode), redeem.composerCodeHash), "BaseRedeemComposer code changed.");
  requireThat(adapterCode && adapterCode !== "0x" && same(keccak256(adapterCode), bindings.codeHashes.adapter), "Share adapter code changed.");
  requireThat(oftCode && oftCode !== "0x" && same(keccak256(oftCode), bindings.codeHashes.oft), "Base OFT code changed.");
  // CRV-FC3-07: Enforce pinned mainnet vault proxy codehash parity with /api/base/position and bscRedeemQuote.ts.
  requireThat(vaultCode && vaultCode !== "0x" && same(keccak256(vaultCode), MAINNET_VAULT_PROXY_CODE_HASH), "Ethereum vault proxy code changed.");
  requireThat(
    (!baseAccountCode || baseAccountCode === "0x") && (!ethAccountCode || ethAccountCode === "0x"),
    "Queue redemption supports standard wallets only (EOA).",
  );

  const [kycComposer, oftPeer, adapterPeer, outbound, inbound, balance, queueMinimum] = await Promise.all([
    ev<boolean>(BASE_BRIDGE.compliance, "isAllowed", [composer]),
    bv<Hex>(bindings.oft, "peers", [BASE_BRIDGE.ethereumEid]),
    ev<Hex>(bindings.adapter, "peers", [BASE_BRIDGE.baseEid]),
    base.read<readonly [bigint, bigint]>(bindings.oft, CAPACITY_ABI, "outboundCapacity", [BASE_BRIDGE.ethereumEid], b.number),
    eth.read<readonly [bigint, bigint]>(bindings.adapter, CAPACITY_ABI, "inboundCapacity", [BASE_BRIDGE.baseEid], e.number),
    bv<bigint>(bindings.oft, "balanceOf", [input.account]),
    eth.read<bigint>(BASE_BRIDGE.redemptionQueue, REDEEM_QUEUE_ABI, "minRedemptionValue", [], e.number),
  ]);
  requireThat(kycComposer, "BaseRedeemComposer is not yet allowlisted on Ethereum.");
  requireThat(same(oftPeer, baseRecipientWord(bindings.adapter)) && same(adapterPeer, baseRecipientWord(bindings.oft)), "Base share bridge peers changed.");

  const amount = baseRedeemableShares(input.amount);
  requireThat(balance >= amount, "Your Base sUSDfr balance is below this amount.");
  const shared = amount / BASE_BRIDGE.baseShareDust;
  requireThat(shared <= outbound[1] && shared <= inbound[1], "The Base bridge hourly limit does not have room for this amount right now.");

  const ethereumShares24 = amount * 10n ** 6n;
  const estimatedClaimUsdfr18 = await eth.read<bigint>(BASE_BRIDGE.vault, BASE_PRIMARY_CORE_ABI, "previewRedeem", [ethereumShares24], e.number);
  requireThat(estimatedClaimUsdfr18 > 0n, "This amount has no redemption value.");
  requireThat(clearsQueueMinimum(estimatedClaimUsdfr18, queueMinimum), queueMinimumRefusal(queueMinimum, estimatedClaimUsdfr18));

  let settlement: SettlementFreeze;
  try {
    settlement = await readSettlementFreeze(eth, e.number);
  } catch {
    throw new BaseQuoteUnavailable("Could not confirm Ethereum queue settlement status.");
  }

  let enforcedOptions: Hex;
  try {
    enforcedOptions = await base.read<Hex>(
      bindings.oft,
      OFT_OPTIONS_ABI,
      "enforcedOptions",
      [BASE_BRIDGE.ethereumEid, BASE_REDEEM.sendAndCallMsgType],
      b.number,
    );
  } catch {
    throw new BaseQuoteUnavailable("Could not read enforced Base delivery options.");
  }
  let options: {mode: "enforced"};
  try {
    options = baseRedeemOptionsFor(enforcedOptions);
  } catch (err) {
    throw new BaseQuoteUnavailable(
      err instanceof BaseOptionsNotEnforced
        ? "Base bridge does not yet enforce the 3,000,000 compose gas options required for queue redemptions."
        : "Unrecognised Base bridge delivery options.",
    );
  }

  const send = buildBaseRedeemSendParam(composer, amount, input, options);
  const [[limit, , receipt], fee] = await Promise.all([
    base.read<OftQuote>(bindings.oft, STARGATE_ABI, "quoteOFT", [send], b.number),
    base.read<Fee>(bindings.oft, STARGATE_ABI, "quoteSend", [send, false], b.number),
  ]);
  requireThat(
    amount >= limit.minAmountLD &&
      amount <= limit.maxAmountLD &&
      receipt.amountSentLD === amount &&
      receipt.amountReceivedLD === amount,
    "The Base share bridge cannot carry the full amount right now.",
  );
  requireThat(
    fee.nativeFee > 0n && fee.nativeFee <= BASE_BRIDGE.maxNativeFeeWei && fee.lzTokenFee === 0n,
    "A native ETH bridge fee is required.",
  );

  const parUsdc = estimatedClaimUsdfr18 / BASE_REDEEM.usdScale;
  requireThat(parUsdc > 0n, "Amount is below 1 USDC unit at 1:1.");
  const maxCctpFeeUsdc = input.maxCctpFeeBps === 0n ? 0n : (parUsdc * input.maxCctpFeeBps + 9_999n) / 10_000n;
  const parReceiptUsdc = parUsdc > maxCctpFeeUsdc ? parUsdc - maxCctpFeeUsdc : 0n;
  const minimumReceiptUsdc = baseFloorUsdc(estimatedClaimUsdfr18, input.floor);

  const [eAgain, bAgain] = await Promise.all([eth.block(e.number), base.block(b.number)]);
  requireThat(eAgain.hash === e.hash && bAgain.hash === b.hash, "A quote block changed. Refresh the quote.");

  const quote: BaseRedeemQuote = {
    version: 1,
    account: input.account,
    composer,
    amountRequested: input.amount,
    amount,
    dustRemainder: input.amount - amount,
    maxCctpFeeBps: input.maxCctpFeeBps,
    minFinalityThreshold: input.minFinalityThreshold,
    floor: input.floor,
    ethereumShares24,
    estimatedClaimUsdfr18,
    parUsdc,
    maxCctpFeeUsdc,
    parReceiptUsdc,
    minimumReceiptUsdc,
    parMeetsFloor: parReceiptUsdc >= minimumReceiptUsdc,
    queueMinimumUsdfr18: queueMinimum,
    enforcedOptions,
    nativeFeeWei: fee.nativeFee,
    send,
    settlement,
    ethereumBlock: e,
    baseBlock: b,
    createdAt: started,
    expiresAt: started + BASE_REDEEM.quoteLifetimeMs,
  };
  assertBaseRedeemQuote(quote, composer, input);
  return quote;
}

export function parseBaseRedeemQuote(
  raw: unknown,
  composer: Address,
  input: BaseRedeemInput,
  requestedAt: number,
  now: number = Date.now(),
): BaseRedeemQuote {
  requireThat(raw && typeof raw === "object" && !Array.isArray(raw), "Invalid Base redemption quote.");
  const v = raw as Record<string, unknown>;
  requireThat(
    v.version === 1 &&
      typeof v.parMeetsFloor === "boolean" &&
      typeof v.enforcedOptions === "string" &&
      /^0x(?:[0-9a-fA-F]{2}){0,1024}$/.test(v.enforcedOptions) &&
      Number.isSafeInteger(v.createdAt) &&
      Number.isSafeInteger(v.expiresAt),
    "Invalid Base redemption quote.",
  );
  let settlement: SettlementFreeze;
  try {
    settlement = parseSettlement(v.settlement, false) as SettlementFreeze;
  } catch {
    throw new BaseQuoteUnavailable("Invalid Base redemption settlement status.");
  }
  const parseHead = (h: unknown): BridgeHead => {
    requireThat(h && typeof h === "object" && !Array.isArray(h), "Invalid quote block.");
    const r = h as Record<string, unknown>;
    requireThat(
      typeof r.hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(r.hash) && !ZERO_BLOCK_HASH_RE.test(r.hash),
      "Invalid quote block hash.",
    );
    return {number: baseUint(r.number, "block", 64), timestamp: baseUint(r.timestamp, "timestamp", 64), hash: r.hash as Hex};
  };
  const p = v.send as Record<string, unknown> | undefined;
  requireThat(
    p &&
      p.dstEid === BASE_BRIDGE.ethereumEid &&
      typeof p.to === "string" &&
      typeof p.extraOptions === "string" &&
      typeof p.composeMsg === "string" &&
      p.oftCmd === "0x",
    "Invalid Base redemption calldata.",
  );
  const send: BaseOftSendParam = {
    dstEid: BASE_BRIDGE.ethereumEid,
    to: p.to as Hex,
    amountLD: baseUint(p.amountLD, "send amount"),
    minAmountLD: baseUint(p.minAmountLD, "send minimum"),
    extraOptions: p.extraOptions as Hex,
    composeMsg: p.composeMsg as Hex,
    oftCmd: "0x",
  };
  const quote: BaseRedeemQuote = {
    version: 1,
    account: baseAddress(v.account, "account"),
    composer: baseAddress(v.composer, "composer"),
    amountRequested: baseUint(v.amountRequested, "amountRequested"),
    amount: baseUint(v.amount, "amount"),
    dustRemainder: baseUint(v.dustRemainder, "dustRemainder"),
    maxCctpFeeBps: baseUint(v.maxCctpFeeBps, "maxCctpFeeBps", 16),
    minFinalityThreshold: baseUint(v.minFinalityThreshold, "minFinalityThreshold", 32),
    floor: baseUint(v.floor, "floor"),
    ethereumShares24: baseUint(v.ethereumShares24, "ethereumShares24"),
    estimatedClaimUsdfr18: baseUint(v.estimatedClaimUsdfr18, "estimatedClaimUsdfr18"),
    parUsdc: baseUint(v.parUsdc, "parUsdc"),
    maxCctpFeeUsdc: baseUint(v.maxCctpFeeUsdc, "maxCctpFeeUsdc"),
    parReceiptUsdc: baseUint(v.parReceiptUsdc, "parReceiptUsdc"),
    minimumReceiptUsdc: baseUint(v.minimumReceiptUsdc, "minimumReceiptUsdc"),
    parMeetsFloor: v.parMeetsFloor as boolean,
    queueMinimumUsdfr18: baseUint(v.queueMinimumUsdfr18, "queueMinimumUsdfr18"),
    enforcedOptions: v.enforcedOptions as Hex,
    nativeFeeWei: baseUint(v.nativeFeeWei, "nativeFeeWei"),
    send,
    settlement,
    ethereumBlock: parseHead(v.ethereumBlock),
    baseBlock: parseHead(v.baseBlock),
    createdAt: v.createdAt as number,
    expiresAt: v.expiresAt as number,
    validUntil: requestedAt + BASE_REDEEM.quoteLifetimeMs,
  };
  assertBaseRedeemQuote(quote, composer, input, {requestedAt, now});
  assertBaseQuoteLive(quote.validUntil, now);
  return quote;
}
