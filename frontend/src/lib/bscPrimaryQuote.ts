import {keccak256,parseAbi,zeroAddress,type Address,type Hex} from "viem";
import {BRIDGE_VIEW_ABI,STARGATE_ABI,TESTNET_PROTOCOL_ROLES,bindingId,bridgeContext,bscShares,depositPayload,executorOptions,minimumShares,plainSend,recipientWord,roundedShares,sourceAsset,type BridgeBindings} from "./bscBridge";
import {BRIDGE_V3_QUOTER_ABI,BROWSER_MAX_BUY_COMPOSE_VALUE,assertCurrentQuote,assertServerQuoteLive,parseBuyInput,type BridgeReader,type BscBuyQuote,type BuyInput} from "./bscBuyQuote";
import {PRIMARY_CORE_ROLES,configuredPrimaryPolicyHash,primaryMintBuildEnabled,primaryPolicyHash,primaryUsdcMinimum,type PrimaryMintPolicy} from "./bscPrimaryPolicy";
import {revertDataOf} from "./bscRevert";

export class PrimaryMintUnavailable extends Error {}
function requireMint(ok:unknown,message:string):asserts ok{if(!ok)throw new PrimaryMintUnavailable(message);}
const same=(a:string,b:string)=>a.toLowerCase()===b.toLowerCase();
const SLOT="0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as Hex;
const PRIMARY_ABI=parseAbi(["function controller() view returns(address)","function senderAllowed(uint32,bytes32) view returns(bool)","function modules() view returns(address usdfr,address compliance,address reserves)","function usdc() view returns(address)","function asset() view returns(address)","function backingDeficit() view returns(uint256)","function idleCustodyShortfall() view returns(uint256)","function requireAccrualFresh() view"]);
type Fee={nativeFee:bigint;lzTokenFee:bigint};
type OftQuote=readonly [{minAmountLD:bigint;maxAmountLD:bigint},readonly unknown[],{amountSentLD:bigint;amountReceivedLD:bigint}];

/** A primary issuance quote, with its own runtime policy and source-sender gate. */
export async function prepareBscPrimaryMint(b:BridgeBindings,raw:BuyInput,e:BridgeReader,s:BridgeReader,policy:PrimaryMintPolicy|undefined,clock=Date.now):Promise<BscBuyQuote>{
 requireMint(primaryMintBuildEnabled()&&policy,"Allowlisted BSC primary minting is unavailable in this deployment.");
 requireMint(raw.route==="mint","This is a primary mint quote.");
 requireMint(primaryPolicyHash(policy)===configuredPrimaryPolicyHash(),"The primary mint policy changed.");
 const input=parseBuyInput({...raw,amount:raw.amount.toString(),slippageBps:raw.slippageBps.toString()});const ctx=bridgeContext(b);
 requireMint(e.chainId===ctx.ethereumChain&&s.chainId===ctx.bscChain,"Wrong primary mint networks.");
 const started=clock();const [eh,sh]=await Promise.all([e.block(),s.block()]);
 for(const h of [eh,sh])requireMint(h.number>=0n&&h.timestamp*1000n<=BigInt(started+15000)&&h.timestamp*1000n>=BigInt(started-90000),"A primary mint network head is stale or in the future.");
 requireMint(eh.number>=BigInt(b.ethereumStartBlock)&&sh.number>=BigInt(b.bscStartBlock),"Primary deployment is ahead of the network head.");
 requireMint(Boolean(e.storage),"Primary implementation reads are unavailable.");
 await Promise.all(PRIMARY_CORE_ROLES.map(async k=>{const x=policy.core[k];
  if(k==="vault"||k==="usdfr"||k==="compliance")requireMint(same(x.address,ctx[k]),"Primary protocol bindings differ.");
  const [proxy,slot,implementation]=await Promise.all([e.code(x.address,eh.number),e.storage!(x.address,SLOT,eh.number),e.code(x.implementation,eh.number)]);
  requireMint(proxy&&same(keccak256(proxy),x.proxyHash)&&slot&&same(slot,"0x"+"0".repeat(24)+x.implementation.slice(2))&&implementation&&same(keccak256(implementation),x.implementationHash),"A primary core implementation changed.");
 }));
 await Promise.all((Object.keys(b.codeHashes) as (keyof BridgeBindings["codeHashes"])[]).map(async k=>{const c=await (k==="oft"?s:e).code(b[k],k==="oft"?sh.number:eh.number);requireMint(c&&same(keccak256(c),b.codeHashes[k]),"A primary bridge runtime changed.");}));
 if(b.profile)await Promise.all(TESTNET_PROTOCOL_ROLES.map(async k=>{const c=await e.code(ctx[k],eh.number);requireMint(c&&same(keccak256(c),b.protocolCodeHashes![k]),"A primary protocol runtime changed.");}));
 const er=<T>(at:Address,abi:typeof PRIMARY_ABI|typeof BRIDGE_VIEW_ABI|typeof STARGATE_ABI,name:string,args:readonly unknown[]=[])=>e.read<T>(at,abi,name,args,eh.number);
 const ev=<T>(at:Address,name:string,args:readonly unknown[]=[])=>er<T>(at,BRIDGE_VIEW_ABI,name,args);
 const sv=<T>(at:Address,name:string,args:readonly unknown[]=[])=>s.read<T>(at,BRIDGE_VIEW_ABI,name,args,sh.number);
 const asset=sourceAsset(input.asset);const controller=policy.core.controller.address,reserves=policy.core.reserves.address;
 const [paused,composerPaused,adapterPaused,oftPaused,sourceEnabled,senderEnabled,composerKyc,walletKyc,ethBlocked,bscBlocked,assetConfig,controllerAddress,modules,reserveAsset,vaultAsset,deficit,peer,backPeer,adapterToken,decimals,shared,vaultDecimals,adapterShared,capacity,sourceToken,sourceDecimals,sourceShared,approval]=await Promise.all([
  Promise.all(PRIMARY_CORE_ROLES.filter(k=>k!=="compliance").map(k=>ev<boolean>(policy.core[k].address,"paused"))),
  ev<boolean>(b.depositComposer,"paused"),ev<boolean>(b.adapter,"paused"),sv<boolean>(b.oft,"paused"),ev<boolean>(b.depositComposer,"sourceAllowed",[ctx.bscEid]),
  er<boolean>(b.depositComposer,PRIMARY_ABI,"senderAllowed",[ctx.bscEid,recipientWord(input.account)]),ev<boolean>(ctx.compliance,"isAllowed",[b.depositComposer]),ev<boolean>(ctx.compliance,"isAllowed",[input.account]),
  ev<boolean>(ctx.compliance,"isJurisdictionBlocked",[input.account]),sv<boolean>(b.oft,"isBlocked",[input.account]),ev<readonly [Address,number,boolean,Address,number]>(b.depositComposer,"assets",[asset.ethereumPool]),
  er<Address>(b.depositComposer,PRIMARY_ABI,"controller"),er<readonly [Address,Address,Address]>(controller,PRIMARY_ABI,"modules"),er<Address>(reserves,PRIMARY_ABI,"usdc"),er<Address>(ctx.vault,PRIMARY_ABI,"asset"),er<bigint>(controller,PRIMARY_ABI,"backingDeficit"),
  ev<Hex>(b.adapter,"peers",[ctx.bscEid]),sv<Hex>(b.oft,"peers",[ctx.ethereumEid]),ev<Address>(b.adapter,"token"),sv<number>(b.oft,"decimals"),sv<number>(b.oft,"sharedDecimals"),ev<number>(ctx.vault,"decimals"),ev<number>(b.adapter,"sharedDecimals"),sv<readonly [bigint,bigint]>(b.oft,"inboundCapacity",[ctx.ethereumEid]),
  s.read<Address>(asset.pool,STARGATE_ABI,"token",[],sh.number),sv<number>(asset.token,"decimals"),s.read<number>(asset.pool,STARGATE_ABI,"sharedDecimals",[],sh.number),s.read<boolean>(asset.pool,STARGATE_ABI,"approvalRequired",[],sh.number),
 ]);
 requireMint(!paused.some(Boolean)&&!composerPaused&&!adapterPaused&&!oftPaused,"The primary mint or bridge path is paused.");
 requireMint(sourceEnabled&&senderEnabled&&composerKyc&&walletKyc,"This wallet or composer is not allowlisted for the primary mint route.");
 requireMint(!ethBlocked&&!bscBlocked,"This wallet is subject to a compliance hold.");
 requireMint(deficit===0n,"Primary minting is closed while backing has a deficit.");
 requireMint(same(controllerAddress,controller)&&same(modules[0],ctx.usdfr)&&same(modules[1],ctx.compliance)&&same(modules[2],reserves)&&same(reserveAsset,ctx.usdc)&&same(vaultAsset,ctx.usdfr),"The primary mint modules changed.");
 requireMint(assetConfig[2]&&same(assetConfig[0],asset.ethereumToken)&&Number(assetConfig[1])===6&&
  (input.asset==="USDC"?same(assetConfig[3],zeroAddress)&&Number(assetConfig[4])===0:same(assetConfig[3],b.usdtSwapper)&&Number(assetConfig[4])===9950),"The primary stablecoin conversion changed.");
 requireMint(same(sourceToken,asset.token)&&Number(sourceDecimals)===asset.decimals&&Number(sourceShared)===6&&approval,"The source OFT token or precision changed.");
 requireMint(same(peer,recipientWord(b.oft))&&same(backPeer,recipientWord(b.adapter))&&same(adapterToken,ctx.vault)&&decimals===18&&shared===6&&vaultDecimals===24&&adapterShared===6,"The primary share bridge binding changed.");
 const custodyShortfall=await er<bigint>(reserves,PRIMARY_ABI,"idleCustodyShortfall");
 requireMint(custodyShortfall===0n,"Primary minting is closed while reserve custody is under reconciliation.");
 try{await er<void>(reserves,PRIMARY_ABI,"requireAccrualFresh");}
 catch(error){
  if(revertDataOf(error) || (error instanceof Error && /AccrualNotFresh|execution reverted/i.test(error.message))){
   throw new PrimaryMintUnavailable("Ethereum reserve accrual is stale (AccrualNotFresh); primary minting is temporarily closed.");
  }
  throw error;
 }
 const amountIn=input.amount/ctx.sourceDust*ctx.sourceDust;const initial=plainSend(ctx.ethereumEid,b.depositComposer,amountIn);
 const [limit,,received]=await s.read<OftQuote>(asset.pool,STARGATE_ABI,"quoteOFT",[initial],sh.number);
 requireMint(amountIn>=limit.minAmountLD&&amountIn<=limit.maxAmountLD&&received.amountSentLD===amountIn&&received.amountReceivedLD>0n&&received.amountReceivedLD%ctx.sourceDust===0n,"Stargate cannot deliver the requested primary deposit.");
 const arriving=received.amountReceivedLD/ctx.sourceDust;
 let usdc=arriving;
 if(input.asset==="USDT"){
  const fee=await ev<number>(b.usdtSwapper,"fee");requireMint(Number(fee)===(b.profile?500:100),"The primary conversion fee changed.");
  [usdc]=await e.read<readonly [bigint,bigint,number,bigint]>(b.v3Quoter,BRIDGE_V3_QUOTER_ABI,"quoteExactInputSingle",[{tokenIn:ctx.usdt,tokenOut:ctx.usdc,amountIn:arriving,fee,sqrtPriceLimitX96:0n}],eh.number);
  requireMint(usdc>=arriving*9950n/10000n,"The primary USDT conversion is below its approved floor.");
 }
 requireMint(usdc>0n,"The primary stablecoin delivery is empty.");
 const maxDep=await ev<bigint>(ctx.vault,"maxDeposit",[b.depositComposer]);
 requireMint(maxDep>=usdc*10n**12n,"Ethereum sUSDfr staking is temporarily unavailable (accrual stale or vault closed).");
 const shares=roundedShares(await ev<bigint>(ctx.vault,"previewDeposit",[usdc*10n**12n]));const minimum=minimumShares(shares,input.slippageBps);
 requireMint(shares/ctx.shareDust<1n<<64n&&shares/ctx.shareDust<=capacity[1],"The primary destination has insufficient capacity.");
 const returnParam=plainSend(ctx.bscEid,input.account,shares,minimum),refundParam=plainSend(ctx.bscEid,input.account,arriving);
 const [[returnLimit,,returnReceipt],returnFee,refundFee,[refundLimit,,refundReceipt]]=await Promise.all([
  er<OftQuote>(b.adapter,STARGATE_ABI,"quoteOFT",[returnParam]),er<Fee>(b.adapter,STARGATE_ABI,"quoteSend",[returnParam,false]),er<Fee>(asset.ethereumPool,STARGATE_ABI,"quoteSend",[refundParam,false]),er<OftQuote>(asset.ethereumPool,STARGATE_ABI,"quoteOFT",[refundParam]),
 ]);
 requireMint(shares<=returnLimit.maxAmountLD&&returnReceipt.amountSentLD===shares&&returnReceipt.amountReceivedLD===shares,"The primary share return has insufficient capacity.");
 requireMint(arriving<=refundLimit.maxAmountLD&&refundReceipt.amountSentLD===arriving&&refundReceipt.amountReceivedLD>0n,"The primary refund route has insufficient capacity.");
 requireMint(returnFee.lzTokenFee===0n&&refundFee.lzTokenFee===0n,"Unexpected primary fee token.");
 const rawFunding=returnFee.nativeFee>refundFee.nativeFee?returnFee.nativeFee:refundFee.nativeFee;
 const bufferedFunding=(rawFunding*120n+99n)/100n;
 const funding=rawFunding<=BROWSER_MAX_BUY_COMPOSE_VALUE&&bufferedFunding>BROWSER_MAX_BUY_COMPOSE_VALUE?BROWSER_MAX_BUY_COMPOSE_VALUE:bufferedFunding;
 const send={...initial,minAmountLD:received.amountReceivedLD,composeMsg:depositPayload(input.account,minimum,primaryUsdcMinimum(usdc,input.slippageBps)),extraOptions:executorOptions(funding)};
 const sourceFee=await s.read<Fee>(asset.pool,STARGATE_ABI,"quoteSend",[send,false],sh.number);requireMint(sourceFee.nativeFee>0n&&sourceFee.lzTokenFee===0n,"A native-only primary source fee is required.");
 const [ea,sa]=await Promise.all([e.block(eh.number),s.block(sh.number)]);requireMint(ea.hash===eh.hash&&sa.hash===sh.hash,"A primary quote block changed.");requireMint(clock()-started<ctx.quoteLifetimeMs,"The primary quote took too long.");
 const q:BscBuyQuote={version:1,binding:bindingId(b),primaryPolicyHash:primaryPolicyHash(policy),account:input.account,asset:input.asset,route:"mint",routeId:0n,amountRequested:input.amount,amountIn,sourceDustRemainder:input.amount-amountIn,sourceMinimum:received.amountReceivedLD,amountArrivingEthereum:arriving,quotedUsdc:usdc,expectedShares:shares,minimumShares:minimum,expectedBscShares:bscShares(shares),minimumBscShares:bscShares(minimum),estimatedRefundBscAmount:refundReceipt.amountReceivedLD*ctx.sourceDust,composeValueWei:funding,nativeFee:sourceFee.nativeFee,send,ethereumBlock:eh,bscBlock:sh,createdAt:started,expiresAt:started+ctx.quoteLifetimeMs};
 assertCurrentQuote(q,b,input);assertServerQuoteLive(q,clock());return q;
}
