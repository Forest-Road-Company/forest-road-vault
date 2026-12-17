/** Two-chain read-only quote preparation. All amounts are integers in explicitly named units. */
import {keccak256, parseAbi, zeroAddress, type Abi, type Address, type Hex} from "viem";
import {configuredPrimaryPolicyHash,primaryUsdcMinimum} from "./bscPrimaryPolicy";
import {BRIDGE_VIEW_ABI, MAINNET_VAULT_PROXY_CODE_HASH, bridgeContext, sourceAsset, sourceAmountStep, TESTNET_PROTOCOL_ROLES, STARGATE_ABI, address, bindingId, bscShares, buyPayload, depositPayload, executorOptions, minimumShares, plainSend, recipientWord, roundedShares, uint, type BscAsset, type BridgeBindings, type BuyRoute, type SendParam} from "./bscBridge";
import {isValidSharePriceUsd18, normalizeTo18} from "./chainSmartRouter";

export type BridgeHead = {number: bigint; hash: Hex; timestamp: bigint};
export interface BridgeReader {
  readonly chainId: number;
  block(number?: bigint): Promise<BridgeHead>;
  code(address: Address, block: bigint, options?: {skipCache?: boolean}): Promise<Hex | undefined>;
  storage?(address:Address,slot:Hex,block:bigint):Promise<Hex|undefined>;
  read<T>(address: Address, abi: Abi, name: string, args: readonly unknown[], block: bigint): Promise<T>;
}
export type BuyInput = {account: Address; asset: BscAsset; route: BuyRoute; amount: bigint; slippageBps: bigint};
export type BscBuyQuote = {
  primaryPolicyHash?:Hex;
  version: 1; binding: Hex; account: Address; asset: BscAsset; route: BuyRoute; routeId: bigint;
  amountRequested: bigint; amountIn: bigint; sourceDustRemainder: bigint; sourceMinimum: bigint;
  amountArrivingEthereum: bigint; quotedUsdc: bigint; expectedShares: bigint; minimumShares: bigint;
  expectedBscShares: bigint; minimumBscShares: bigint; estimatedRefundBscAmount: bigint;
  composeValueWei: bigint; nativeFee: bigint; send: SendParam;
  ethereumBlock: BridgeHead; bscBlock: BridgeHead; createdAt: number; expiresAt: number;
  /** Browser only (Corrovera BP-W1-10): the browser's request time plus the quote lifetime, on the browser's own clock.
   *  Never sent by the server, and never saved as a basis for liveness: a reload has none. */
  validUntil?: number;
};
/** The most ETH a buy or mint quote may attach as compose funding (owner decision W-D2, Corrovera BP-W1-02): 0.05 ETH.
 *  Funding is the larger of the sUSDfr return fee and the Stargate refund fee, about 0.001 ETH today; a quote above this
 *  ceiling is refused before any wallet request, whatever the server says. */
export const BROWSER_MAX_BUY_COMPOSE_VALUE = 50_000_000_000_000_000n;
type OftQuote = readonly [{minAmountLD: bigint; maxAmountLD: bigint}, readonly unknown[], {amountSentLD: bigint; amountReceivedLD: bigint}];
type Fee = {nativeFee: bigint; lzTokenFee: bigint};
const KEY = "(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)";
export const BRIDGE_V4_QUOTER_ABI = parseAbi([`function quoteExactInputSingle((${KEY} poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData) params) returns (uint256 amountOut, uint256 gasEstimate)`]);
export const BRIDGE_V3_QUOTER_ABI = parseAbi(["function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)"]);

function requireThat(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
function same(a: string, b: string) { return a.toLowerCase() === b.toLowerCase(); }
export function parseBuyInput(v: unknown): BuyInput {
  requireThat(v && typeof v === "object" && !Array.isArray(v), "Invalid buy request.");
  const r = v as Record<string, unknown>;
  requireThat(r.asset === "USDC" || r.asset === "USDT", "Unsupported source asset.");
  requireThat(r.route === "direct" || r.route === "stake" || r.route === "mint", "Unsupported buy route.");
  const amount = uint(r.amount, "input amount");
  const amountStep = sourceAmountStep(r.asset);
  requireThat(amount >= amountStep && amount / amountStep < 1n << 64n, "Amount is outside bridge precision or limits.");
  const slippageBps = uint(r.slippageBps, "slippage", 16);
  requireThat(slippageBps >= 5n && slippageBps <= 300n, "Slippage must be between 0.05% and 3%.");
  return {account: address(r.account), asset: r.asset, route: r.route, amount, slippageBps};
}

/** Liveness on the browser's own clock (BP-W1-10): `validUntil` is the browser's request time plus the lifetime. */
export function assertBuyQuoteLive(validUntil: number | undefined, now: number): void {
  requireThat(typeof validUntil === "number" && Number.isSafeInteger(validUntil) && Number.isSafeInteger(now) && now < validUntil, "The bridge quote expired. Refresh and review it again.");
}

/** Refuse an altered quote before every wallet handoff: its shape, its bindings, block freshness and the transaction it names. Liveness is
 *  separate: the server checks its own clock, the browser `assertBuyQuoteLive`. A wallet prompt already open cannot be
 *  cancelled here. */
export function assertCurrentQuote(q: BscBuyQuote, b: BridgeBindings, input: BuyInput, timing?: {requestedAt?: number; now?: number}): void {
  const bridge = bridgeContext(b);
  sourceAsset(input.asset);
  requireThat(Number.isSafeInteger(q.createdAt) && Number.isSafeInteger(q.expiresAt) && q.expiresAt - q.createdAt === bridge.quoteLifetimeMs, "The bridge quote expired. Refresh and review it again.");
  // CRV-FC2-08: enforce non-zero block hashes, deployment start-block floors, and real-time block-timestamp window.
  requireThat(
    q.ethereumBlock.number > 0n &&
      q.bscBlock.number > 0n &&
      q.ethereumBlock.number >= BigInt(b.ethereumStartBlock) &&
      q.bscBlock.number >= BigInt(b.bscStartBlock) &&
      !/^0x0{64}$/.test(q.ethereumBlock.hash) &&
      !/^0x0{64}$/.test(q.bscBlock.hash),
    "The bridge quote block precedes the verified deployment start block or has a zero hash.",
  );
  const anchorFromValidUntil =
    typeof q.validUntil === "number" && Number.isSafeInteger(q.validUntil)
      ? q.validUntil - bridge.quoteLifetimeMs
      : undefined;
  const minAnchorMs = timing?.requestedAt ?? anchorFromValidUntil ?? q.createdAt;
  const maxAnchorMs = timing?.now ?? (anchorFromValidUntil !== undefined ? q.validUntil! : q.createdAt);
  requireThat(
    Number.isSafeInteger(minAnchorMs) && Number.isSafeInteger(maxAnchorMs) && maxAnchorMs >= minAnchorMs,
    "The bridge quote clock bounds are invalid.",
  );
  const minBlockSec = BigInt(Math.floor(minAnchorMs / 1000) - 180);
  const maxBlockSec = BigInt(Math.floor(maxAnchorMs / 1000) + 60);
  for (const h of [q.ethereumBlock, q.bscBlock]) {
    requireThat(
      h.timestamp >= minBlockSec && h.timestamp <= maxBlockSec,
      "The bridge quote block timestamp is outside acceptable real-time bounds.",
    );
  }
  requireThat(q.binding === bindingId(b) && same(q.account,input.account) && q.asset === input.asset && q.route === input.route && q.amountRequested === input.amount, "The wallet, deployment or amount changed. Review a new quote.");
  requireThat(q.minimumShares === minimumShares(q.expectedShares,input.slippageBps), "The slippage bound changed.");
  requireThat(q.composeValueWei <= BROWSER_MAX_BUY_COMPOSE_VALUE, "The quote asks for more ETH funding on Ethereum than this page will send. Nothing was sent; contact Forest Road.");
  const primary=input.route==="mint";
  if(primary)requireThat(q.primaryPolicyHash===configuredPrimaryPolicyHash(),"The primary mint deployment changed.");
  const p = {...plainSend(bridge.ethereumEid,primary?b.depositComposer:b.buyComposer,q.amountIn,q.sourceMinimum),composeMsg:primary?depositPayload(input.account,q.minimumShares,primaryUsdcMinimum(q.quotedUsdc,input.slippageBps)):buyPayload(q.routeId,input.account,q.minimumShares),extraOptions:executorOptions(q.composeValueWei)};
  const MAX_BSC_BUY_NATIVE_FEE_WEI = 500_000_000_000_000_000n;
  // CRV-FC6-04: Permit bounded Stargate V2 positive rebalance rewards (<= +2%) while keeping
  // the strict >= 97% source delivery floor and exact shared-decimal rounding invariant.
  requireThat(
    q.sourceMinimum > 0n &&
      q.sourceMinimum <= (q.amountIn * 10_200n) / 10_000n &&
      q.sourceMinimum >= (q.amountIn * 9_700n) / 10_000n &&
      q.amountArrivingEthereum * sourceAmountStep(input.asset) === q.sourceMinimum,
    "Invalid bridge amount quote.",
  );
  // CRV-FC5-03: Anchor `quotedUsdc` to `amountArrivingEthereum` across ALL routes (`direct`, `stake`, `mint`)
  // so lockstep spoofing of `quotedUsdc` and `expectedBscShares` cannot bypass smart-router or slippage checks.
  if (input.asset === "USDC") {
    requireThat(q.quotedUsdc === q.amountArrivingEthereum, "Invalid bridge amount quote.");
  } else {
    requireThat(
      q.quotedUsdc >= (q.amountArrivingEthereum * 9_950n) / 10_000n &&
        q.quotedUsdc <= (q.amountArrivingEthereum * 10_200n) / 10_000n,
      "The USDT conversion is outside its approved bounds.",
    );
  }
  requireThat(q.routeId === (primary?0n:uint(input.route === "direct" ? b.directRouteId : b.stakeRouteId,"route")) &&
    q.amountIn === input.amount / bridge.sourceDust * bridge.sourceDust &&
    q.nativeFee > 0n && q.nativeFee <= MAX_BSC_BUY_NATIVE_FEE_WEI &&
    q.minimumBscShares === bscShares(q.minimumShares) && q.expectedBscShares === bscShares(q.expectedShares) &&
    (["dstEid","to","amountLD","minAmountLD","extraOptions","composeMsg","oftCmd"] as const).every(k=>q.send[k]===p[k]),
  "The prepared bridge transaction does not match the reviewed quote.");
  // CRV-FC6-09: Enforce the sUSDfr NAV corridor directly in library `assertCurrentQuote` so direct
  // callers (e.g., `bscBuyWallet.ts`) also reject extreme spoofed `expectedShares`.
  const inputDecimals = sourceAsset(input.asset).decimals;
  const inputUsd18 = normalizeTo18(q.amountIn, inputDecimals);
  const impliedFromQuotedUsdc =
    q.expectedBscShares > 0n ? (q.quotedUsdc * 10n ** 30n) / q.expectedBscShares : 0n;
  const impliedFromAmountIn =
    q.expectedBscShares > 0n ? (inputUsd18 * 10n ** 18n) / q.expectedBscShares : 0n;
  requireThat(
    q.expectedShares > 0n &&
      q.expectedBscShares > 0n &&
      isValidSharePriceUsd18(impliedFromQuotedUsdc) &&
      isValidSharePriceUsd18(impliedFromAmountIn),
    "The bridge quote share price is outside acceptable NAV bounds.",
  );
}

export async function prepareBscBuy(b: BridgeBindings, input: BuyInput, eth: BridgeReader, bsc: BridgeReader, clock = Date.now): Promise<BscBuyQuote> {
  requireThat(input.route!=="mint","Primary minting requires its separate reviewed policy and quote path.");
  const bridge = bridgeContext(b);
  requireThat(eth.chainId === bridge.ethereumChain && bsc.chainId === bridge.bscChain,"Wrong quote networks.");
  // Validate typed callers too, so test/CLI callers cannot bypass the HTTP boundary.
  input = parseBuyInput({...input,amount:input.amount.toString(),slippageBps:input.slippageBps.toString()});
  const started = clock();
  const [e,s] = await Promise.all([eth.block(),bsc.block()]);
  for (const h of [e,s]) requireThat(h.number >= 0n && h.timestamp*1000n <= BigInt(started+15_000) && h.timestamp*1000n >= BigInt(started-90_000),"A quote network head is stale or in the future.");
  requireThat(e.number >= BigInt(b.ethereumStartBlock) && s.number >= BigInt(b.bscStartBlock),"Bridge deployment is ahead of the network head.");
  const er = <T>(at: Address, abi: Abi, name: string, args: readonly unknown[] = []) => eth.read<T>(at,abi,name,args,e.number);
  const sr = <T>(at: Address, abi: Abi, name: string, args: readonly unknown[] = []) => bsc.read<T>(at,abi,name,args,s.number);
  const ev = <T>(at: Address, name: string, args: readonly unknown[] = []) => er<T>(at,BRIDGE_VIEW_ABI,name,args);
  const sv = <T>(at: Address, name: string, args: readonly unknown[] = []) => sr<T>(at,BRIDGE_VIEW_ABI,name,args);
  await Promise.all((Object.keys(b.codeHashes) as (keyof BridgeBindings["codeHashes"])[]).map(async name => {
    const code = await (name === "oft" ? bsc : eth).code(b[name],name === "oft" ? s.number : e.number);
    requireThat(code && code !== "0x" && same(keccak256(code),b.codeHashes[name]),`Runtime identity changed: ${name}.`);
  }));
  if (b.profile) await Promise.all(TESTNET_PROTOCOL_ROLES.map(async name => {
    const code = await eth.code(bridge[name], e.number);
    requireThat(code && code !== '0x' && same(keccak256(code), b.protocolCodeHashes![name]), `Runtime identity changed: ${name}.`);
  }));
  else {
    // CRV-FC5-11: Verify Ethereum mainnet sUSDfr Vault proxy runtime codehash (parity with prepareBaseCctpBuyQuote & prepareRedeemQuote).
    const vaultCode = await eth.code(bridge.vault, e.number);
    requireThat(
      vaultCode && vaultCode !== "0x" && same(keccak256(vaultCode), MAINNET_VAULT_PROXY_CODE_HASH),
      "Runtime identity changed: vault.",
    );
  }
  const asset = sourceAsset(input.asset);
  const target = input.route === "direct" ? b.directRoute : b.stakeRoute;
  const routeId = BigInt(input.route === "direct" ? b.directRouteId : b.stakeRouteId);
  const [composerPaused,adapterPaused,oftPaused,vaultPaused,usdfrPaused,sourceAllowed,route,depositAsset,sourceToken,sourceApproval,sourceDecimals,sourceShared,
    adapterPeer,oftPeer,adapterToken,oftDecimals,oftShared,vaultDecimals,adapterShared,inboundCapacity,blockedEth,blockedBsc,composerKyc,routeKyc,key,manager,vault,tokenOut,stake] = await Promise.all([
    ev<boolean>(b.buyComposer,"paused"),ev<boolean>(b.adapter,"paused"),sv<boolean>(b.oft,"paused"),
    ev<boolean>(bridge.vault,"paused"),ev<boolean>(bridge.usdfr,"paused"),
    ev<boolean>(b.buyComposer,"sourceAllowed",[bridge.bscEid]),
    ev<readonly [Address,boolean,number]>(b.buyComposer,"routes",[routeId]),
    ev<readonly [Address,number,boolean,Address,number]>(b.buyComposer,"assets",[asset.ethereumPool]),
    sr<Address>(asset.pool,STARGATE_ABI,"token",[]),sr<boolean>(asset.pool,STARGATE_ABI,"approvalRequired",[]),
    sv<number>(asset.token,"decimals"),sr<number>(asset.pool,STARGATE_ABI,"sharedDecimals",[]),
    ev<Hex>(b.adapter,"peers",[bridge.bscEid]),sv<Hex>(b.oft,"peers",[bridge.ethereumEid]),
    ev<Address>(b.adapter,"token"),sv<number>(b.oft,"decimals"),sv<number>(b.oft,"sharedDecimals"),
    ev<number>(bridge.vault,"decimals"),ev<number>(b.adapter,"sharedDecimals"),sv<readonly [bigint,bigint]>(b.oft,"inboundCapacity",[bridge.ethereumEid]),
    ev<boolean>(bridge.compliance,"isJurisdictionBlocked",[input.account]),sv<boolean>(b.oft,"isBlocked",[input.account]),
    ev<boolean>(bridge.compliance,"isAllowed",[b.buyComposer]),ev<boolean>(bridge.compliance,"isAllowed",[target]),
    ev<{currency0:Address;currency1:Address;fee:number;tickSpacing:number;hooks:Address}>(target,"poolKey"),
    ev<Address>(target,"poolManager"),ev<Address>(target,"vault"),ev<Address>(target,"tokenOut"),ev<boolean>(target,"stake"),
  ]);
  requireThat(!composerPaused && !adapterPaused && !oftPaused && !vaultPaused && !usdfrPaused,"The bridge is paused. Ordinary BSC token transfers have separate sanctions controls.");
  requireThat(!blockedEth && !blockedBsc,"This wallet is subject to a compliance hold; no buy was prepared.");
  requireThat(!composerKyc && !routeKyc,"The public buy route must not be on the primary mint allowlist.");
  requireThat(sourceAllowed && route[1] && same(route[0],target) && Number(route[2]) === 9500,"The registered buy route changed or is unavailable.");
  requireThat(depositAsset[2] && same(depositAsset[0],asset.ethereumToken) && Number(depositAsset[1]) === 6 &&
    (input.asset === "USDC" || (same(depositAsset[3],b.usdtSwapper) && Number(depositAsset[4]) === 9950)),"The Ethereum input asset configuration changed.");
  requireThat(same(sourceToken,asset.token) && sourceApproval && Number(sourceDecimals) === asset.decimals && Number(sourceShared) === 6,"The source pool or token precision changed.");
  requireThat(same(adapterPeer,recipientWord(b.oft)) && same(oftPeer,recipientWord(b.adapter)) && same(adapterToken,bridge.vault) && Number(oftDecimals) === 18 && Number(oftShared) === 6 && Number(vaultDecimals) === 24 && Number(adapterShared) === 6,"The share bridge peer or token binding changed.");
  const expectedOut = input.route === "direct" ? bridge.vault : bridge.usdfr;
  const usdcFirst = BigInt(bridge.usdc) < BigInt(expectedOut);
  requireThat(same(manager,bridge.poolManager) && same(vault,bridge.vault) && same(tokenOut,expectedOut) && stake === (input.route === "stake") && same(key.currency0,usdcFirst ? bridge.usdc : expectedOut) && same(key.currency1,usdcFirst ? expectedOut : bridge.usdc) && key.fee === 375 && key.tickSpacing === 4 && same(key.hooks,zeroAddress),"The market route no longer matches the reviewed pool.");
  const amountIn = input.amount / bridge.sourceDust * bridge.sourceDust;
  const initial = plainSend(bridge.ethereumEid,b.buyComposer,amountIn);
  const [limit,,receipt] = await sr<OftQuote>(asset.pool,STARGATE_ABI,"quoteOFT",[initial]);
  requireThat(amountIn >= limit.minAmountLD && amountIn <= limit.maxAmountLD && receipt.amountSentLD === amountIn && receipt.amountReceivedLD > 0n && receipt.amountReceivedLD % bridge.sourceDust === 0n,"Stargate cannot deliver the complete quoted input.");
  const arriving = receipt.amountReceivedLD / bridge.sourceDust;
  let usdc = arriving;
  if (input.asset === "USDT") {
    const fee = await ev<number>(b.usdtSwapper,"fee");
    requireThat(Number.isInteger(fee) && fee > 0 && fee < 1_000_000,"The reviewed swapper fee is unavailable.");
    [usdc] = await er<readonly [bigint,bigint,number,bigint]>(b.v3Quoter,BRIDGE_V3_QUOTER_ABI,"quoteExactInputSingle",[{tokenIn:bridge.usdt,tokenOut:bridge.usdc,amountIn:arriving,fee,sqrtPriceLimitX96:0n}]);
    requireThat(usdc >= arriving * 9950n / 10_000n,"The USDT conversion is below its approved floor.");
  }
  requireThat(usdc > 0n && usdc < 1n << 128n,"Invalid market quote input.");
  const [marketOut] = await er<readonly [bigint,bigint]>(bridge.v4Quoter,BRIDGE_V4_QUOTER_ABI,"quoteExactInputSingle",[{poolKey:key,zeroForOne:usdcFirst,exactAmount:usdc,hookData:"0x"}]);
  if (input.route === "stake") {
    // Verify Ethereum vault accepts deposits right now (paused, stale accrual, or degenerate share price returns 0).
    const maxDep = await ev<bigint>(bridge.vault,"maxDeposit",[b.buyComposer]);
    requireThat(maxDep >= marketOut,"Ethereum sUSDfr staking is temporarily unavailable (accrual stale or vault closed).");
  }
  const shares = input.route === "stake" ? await ev<bigint>(bridge.vault,"previewDeposit",[marketOut]) : marketOut;
  const expected = roundedShares(shares);
  const minimum = minimumShares(expected,input.slippageBps);
  requireThat(expected / bridge.shareDust <= inboundCapacity[1],"The BSC destination has insufficient inbound capacity.");
  const navShares = await ev<bigint>(bridge.vault,"convertToShares",[usdc * 10n ** 12n]);
  requireThat(expected >= navShares * 9500n / 10_000n && expected / bridge.shareDust < 1n << 64n,"The market quote is outside the approved NAV or bridge bounds.");
  const returnParam = plainSend(bridge.bscEid,input.account,expected,minimum);
  const refundParam = plainSend(bridge.bscEid,input.account,arriving);
  const [[returnLimit,,returnReceipt],returnFee,refundFee,[refundLimit,,refundReceipt]] = await Promise.all([
    er<OftQuote>(b.adapter,STARGATE_ABI,"quoteOFT",[returnParam]),er<Fee>(b.adapter,STARGATE_ABI,"quoteSend",[returnParam,false]),
    er<Fee>(asset.ethereumPool,STARGATE_ABI,"quoteSend",[refundParam,false]),er<OftQuote>(asset.ethereumPool,STARGATE_ABI,"quoteOFT",[refundParam]),
  ]);
  requireThat(expected <= returnLimit.maxAmountLD && returnReceipt.amountSentLD === expected && returnReceipt.amountReceivedLD === expected,"The share return bridge has insufficient capacity.");
  requireThat(arriving <= refundLimit.maxAmountLD && refundReceipt.amountSentLD === arriving && refundReceipt.amountReceivedLD > 0n,"The quoted refund route has insufficient capacity.");
  requireThat(returnFee.lzTokenFee === 0n && refundFee.lzTokenFee === 0n,"Unexpected message fee token.");
  // 20% compose native-fee buffer so minor Ethereum basefee ticks during cross-chain transit do not strand composes;
  // clamped at the 0.05 ETH ceiling only when the raw quote itself fits within the ceiling (above-ceiling quotes still fail closed).
  const rawFunding = returnFee.nativeFee > refundFee.nativeFee ? returnFee.nativeFee : refundFee.nativeFee;
  const bufferedFunding = (rawFunding * 120n + 99n) / 100n;
  const funding = rawFunding <= BROWSER_MAX_BUY_COMPOSE_VALUE && bufferedFunding > BROWSER_MAX_BUY_COMPOSE_VALUE
    ? BROWSER_MAX_BUY_COMPOSE_VALUE
    : bufferedFunding;
  const send = {...initial,minAmountLD:receipt.amountReceivedLD,composeMsg:buyPayload(routeId,input.account,minimum),extraOptions:executorOptions(funding)};
  const sourceFee = await sr<Fee>(asset.pool,STARGATE_ABI,"quoteSend",[send,false]);
  requireThat(sourceFee.nativeFee > 0n && sourceFee.lzTokenFee === 0n,"A native-only source fee is required.");
  const [eAgain,sAgain] = await Promise.all([eth.block(e.number),bsc.block(s.number)]);
  requireThat(eAgain.hash === e.hash && sAgain.hash === s.hash,"A quote block changed. Refresh the quote.");
  requireThat(clock() - started < bridge.quoteLifetimeMs,"The quote took too long; review a new one.");
  const q: BscBuyQuote = {version:1,binding:bindingId(b),account:input.account,asset:input.asset,route:input.route,routeId,
    amountRequested:input.amount,amountIn,sourceDustRemainder:input.amount-amountIn,sourceMinimum:receipt.amountReceivedLD,
    amountArrivingEthereum:arriving,quotedUsdc:usdc,expectedShares:expected,minimumShares:minimum,
    expectedBscShares:bscShares(expected),minimumBscShares:bscShares(minimum),estimatedRefundBscAmount:refundReceipt.amountReceivedLD * bridge.sourceDust,
    composeValueWei:funding,nativeFee:sourceFee.nativeFee,send,ethereumBlock:e,bscBlock:s,createdAt:started,expiresAt:started+bridge.quoteLifetimeMs};
  assertCurrentQuote(q,b,input);
  assertServerQuoteLive(q,clock());
  return q;
}

/** The server's own same-clock check: a quote it builds is live by its clock when it leaves. */
export function assertServerQuoteLive(q: Pick<BscBuyQuote,"createdAt"|"expiresAt">, now: number): void {
  requireThat(Number.isSafeInteger(now) && q.createdAt <= now && now < q.expiresAt, "The quote took too long; review a new one.");
}

/** JSON wire format uses decimal strings; the consumer validates before building a wallet request. */
export function bridgeJson(value: unknown): string { return JSON.stringify(value,(_,v)=>typeof v === "bigint" ? v.toString() : v); }

/** Parse untrusted HTTP/storage data, then reconstruct the precise transaction locally. With `requestedAt` (the
 *  browser's clock just before it asked) the quote carries `validUntil` and must be live at `now`; with null (a saved
 *  quote, for recovery) only its shape and bindings are checked. */
export function parseBuyQuote(value: unknown, bindings: BridgeBindings, input: BuyInput, requestedAt: number | null, now: number = requestedAt ?? 0): BscBuyQuote {
  const bridge = bridgeContext(bindings);
  requireThat(value && typeof value === "object" && !Array.isArray(value),"Invalid bridge quote response.");
  const v=value as Record<string,unknown>;
  requireThat(v.version===1 && v.asset===input.asset && v.route===input.route,"Invalid bridge quote identity.");
  const fields=["routeId","amountRequested","amountIn","sourceDustRemainder","sourceMinimum","amountArrivingEthereum","quotedUsdc","expectedShares","minimumShares","expectedBscShares","minimumBscShares","estimatedRefundBscAmount","composeValueWei","nativeFee"] as const;
  const amounts=Object.fromEntries(fields.map(k=>[k,uint(v[k],k)])) as Pick<BscBuyQuote,typeof fields[number]>;
  const parseHead=(head:unknown):BridgeHead=>{
    requireThat(head && typeof head === "object","Invalid quote block.");const h=head as Record<string,unknown>;
    requireThat(typeof h.hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(h.hash),"Invalid quote block hash.");
    return {number:uint(h.number,"block",64),timestamp:uint(h.timestamp,"timestamp",64),hash:h.hash as Hex};
  };
  requireThat(typeof v.binding === "string" && /^0x[0-9a-f]{64}$/.test(v.binding) && Number.isSafeInteger(v.createdAt) && Number.isSafeInteger(v.expiresAt),"Invalid quote times or deployment.");
  const p=v.send as Record<string,unknown> | undefined;
  requireThat(p && p.dstEid===bridge.ethereumEid && typeof p.to==="string" && /^0x[0-9a-fA-F]{64}$/.test(p.to) && typeof p.composeMsg==="string" && /^0x[0-9a-fA-F]{192}$/.test(p.composeMsg) && typeof p.extraOptions==="string" && /^0x[0-9a-fA-F]+$/.test(p.extraOptions) && p.oftCmd==="0x","Invalid bridge calldata.");
  const send:SendParam={dstEid:bridge.ethereumEid,to:p.to as Hex,amountLD:uint(p.amountLD,"send amount"),minAmountLD:uint(p.minAmountLD,"source minimum"),composeMsg:p.composeMsg as Hex,extraOptions:p.extraOptions as Hex,oftCmd:"0x"};
  const q:BscBuyQuote={...amounts,...(input.route==="mint"?{primaryPolicyHash:configuredPrimaryPolicyHash()}:{}),version:1,binding:v.binding as Hex,account:address(v.account),asset:input.asset,route:input.route,createdAt:v.createdAt as number,expiresAt:v.expiresAt as number,ethereumBlock:parseHead(v.ethereumBlock),bscBlock:parseHead(v.bscBlock),send};
  if(input.route==="mint")requireThat(v.primaryPolicyHash===q.primaryPolicyHash,"Invalid primary policy identity.");
  requireThat(q.amountIn>0n && q.sourceMinimum>0n && q.quotedUsdc>0n && q.sourceDustRemainder===input.amount-q.amountIn && q.amountArrivingEthereum*sourceAmountStep(input.asset)===q.sourceMinimum,"Invalid bridge amount quote.");
  assertCurrentQuote(q,bindings,input,requestedAt!==null?{requestedAt,now}:undefined);
  if(requestedAt!==null){
    requireThat(Number.isSafeInteger(requestedAt) && v.validUntil===undefined,"Invalid quote times or deployment.");
    q.validUntil=requestedAt+bridge.quoteLifetimeMs;
    assertBuyQuoteLive(q.validUntil,now);
  }
  return q;
}
