import {encodeAbiParameters,encodeEventTopics,keccak256,type Abi,type AbiEvent,type Address,type Hex} from 'viem';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {bindingId,COMPOSER_EVENTS,depositPayload,recipientWord,sendCalldata,sourceAsset,STARGATE_ABI} from './bscBridge';
import {COMPOSE_ALERT_ABI,trackBscBuy,type BridgeLog,type BridgeReceipt,type BscStatusInput,type BscStatusReader} from './bscBuyStatus';
import {fixtureBindings} from '@/test/fixtures/bscBridge';
import {ALICE} from '@/test/fixtures/bscBridge';
const h=(n:string)=>`0x${n.repeat(32)}` as Hex;
const SOURCE=h('01'),COMPOSE=h('02'),DEST=h('03'),GUID=h('04'),RETURN=h('05'),BLOCK=h('06');
function log(at:Address,abi:Abi,name:string,args:Record<string,unknown>,tx:Hex,block:bigint):BridgeLog{
 const event=abi.find(x=>x.type==='event'&&x.name===name) as AbiEvent;
 return {address:at,transactionHash:tx,blockNumber:block,blockHash:BLOCK,topics:encodeEventTopics({abi,eventName:name,args}) as Hex[],data:encodeAbiParameters(event.inputs.filter(x=>!x.indexed),event.inputs.filter(x=>!x.indexed).map(x=>args[x.name!]) as never)};
}
beforeEach(()=>{vi.stubEnv('NEXT_PUBLIC_BSC_BRIDGE_PROFILE','ethereum-bsc-mainnet');vi.stubEnv('NEXT_PUBLIC_CHAIN_ID','1');});
afterEach(()=>vi.unstubAllEnvs());
function setup(){
 const b=fixtureBindings(),asset=sourceAsset('USDT'),usdc=4_995_003n,shares=usdc*10n**18n,dust=123n;
 const send={dstEid:30101,to:recipientWord(b.depositComposer),amountLD:5_000_000n*10n**12n,minAmountLD:4_995_000n*10n**12n,extraOptions:'0x' as Hex,composeMsg:depositPayload(ALICE,4n*10n**24n,4_990_000n),oftCmd:'0x' as Hex};
 const tx={from:ALICE as Address,to:asset.pool as Address|null,input:sendCalldata(send,300n,ALICE),value:300n,blockHash:BLOCK as Hex|null};
 const source=log(asset.pool,STARGATE_ABI,'OFTSent',{guid:GUID,dstEid:30101,fromAddress:ALICE,amountSentLD:send.amountLD,amountReceivedLD:send.minAmountLD},SOURCE,600n);
 const outcomeArgs={guid:GUID,dstEid:30102,recipient:recipientWord(ALICE),usdcIn:usdc,sharesSent:shares,dustRetained:dust,returnGuid:RETURN,nativeFee:100n};
 const subscribedArgs={guid:GUID,usdcIn:usdc,usdfrMinted:usdc*10n**12n,sharesMinted:shares+dust};
 const outcome=log(b.depositComposer,COMPOSER_EVENTS,'SharesDelivered',outcomeArgs,COMPOSE,500n);
 const subscribed=log(b.depositComposer,COMPOSER_EVENTS,'Subscribed',subscribedArgs,COMPOSE,500n);
 const returned=log(b.adapter,STARGATE_ABI,'OFTSent',{guid:RETURN,dstEid:30102,fromAddress:b.depositComposer,amountSentLD:shares,amountReceivedLD:shares},COMPOSE,500n);
 const credit=log(b.oft,STARGATE_ABI,'OFTReceived',{guid:RETURN,srcEid:30101,toAddress:ALICE,amountReceivedLD:shares/10n**6n},DEST,800n);
 const receipt=(hash:Hex,n:bigint,logs:BridgeLog[]):BridgeReceipt=>({transactionHash:hash,blockNumber:n,blockHash:BLOCK,status:'success',logs});
 const receipts=new Map([[SOURCE,receipt(SOURCE,600n,[source])],[COMPOSE,receipt(COMPOSE,500n,[outcome,subscribed,returned])],[DEST,receipt(DEST,800n,[credit])]]);
 let logs=[outcome,subscribed,credit];
 const reader:BscStatusReader={head:vi.fn(async c=>c===1?600n:1000n),receipt:vi.fn(async(_c,t)=>receipts.get(t)??null),transaction:vi.fn(async()=>tx),logs:vi.fn(async(_c,at,from,to)=>logs.filter(l=>l.address.toLowerCase()===at.toLowerCase()&&l.blockNumber>=from&&l.blockNumber<=to))};
 const input:BscStatusInput={binding:bindingId(b),account:ALICE,asset:'USDT',sourceHash:SOURCE,calldataHash:keccak256(tx.input),ethereumCursor:480n,bscCursor:580n};
 return {b,asset,shares,send,tx,reader,input,receipts,outcome,subscribed,returned,credit,subscribedArgs,outcomeArgs,receipt,setLogs:(x:BridgeLog[])=>{logs=x;}};
}
describe('mainnet primary mint receipt tracking',()=>{
 it('requires exact issuance, retained dust, return send and canonical BSC credit',async()=>{const x=setup();expect(await trackBscBuy(x.b,x.input,x.reader)).toMatchObject({phase:'received',amount:x.shares/10n**6n,sourceGuid:GUID,returnGuid:RETURN,destinationHash:DEST});expect(x.reader.logs).toHaveBeenCalledWith(1,x.b.depositComposer,480n,586n,GUID);});
 it.each(['missing','duplicate','amount','par','shares','dust'] as const)('refuses %s issuance evidence',async kind=>{
  const x=setup();let subscribed=x.subscribed,outcome=x.outcome;
  if(['amount','par','shares'].includes(kind))subscribed=log(x.b.depositComposer,COMPOSER_EVENTS,'Subscribed',{...x.subscribedArgs,...(kind==='amount'?{usdcIn:1n}:kind==='par'?{usdfrMinted:x.subscribedArgs.usdfrMinted+1n}:{sharesMinted:x.subscribedArgs.sharesMinted+1n})},COMPOSE,500n);
  if(kind==='dust')outcome=log(x.b.depositComposer,COMPOSER_EVENTS,'SharesDelivered',{...x.outcomeArgs,dustRetained:10n**18n},COMPOSE,500n);
  x.receipts.get(COMPOSE)!.logs=[outcome,...(kind==='missing'?[]:kind==='duplicate'?[subscribed,subscribed]:[subscribed]),x.returned];
  await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/exact issuance/);
 });
 it('does not accept a public-composer outcome as primary issuance',async()=>{const x=setup();x.receipts.get(COMPOSE)!.logs=[{...x.outcome,address:x.b.buyComposer},x.subscribed,x.returned];await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/no valid purchase outcome/);});
 it('accepts a genuine primary refund without an issuance event',async()=>{
  const x=setup(),amount=4_995_000n;
  const refund=log(x.b.depositComposer,COMPOSER_EVENTS,'Refunded',{guid:GUID,srcEid:30102,composeFrom:recipientWord(ALICE),token:x.asset.ethereumToken,amountLD:amount,refundGuid:RETURN,reason:'0x1234'},COMPOSE,500n);
  const sent=log(x.asset.ethereumPool,STARGATE_ABI,'OFTSent',{guid:RETURN,dstEid:30102,fromAddress:x.b.depositComposer,amountSentLD:amount,amountReceivedLD:amount-1000n},COMPOSE,500n);
  const credit=log(x.asset.pool,STARGATE_ABI,'OFTReceived',{guid:RETURN,srcEid:30101,toAddress:ALICE,amountReceivedLD:(amount-1000n)*10n**12n},DEST,800n);
  x.receipts.set(COMPOSE,x.receipt(COMPOSE,500n,[refund,sent]));x.receipts.set(DEST,x.receipt(DEST,800n,[credit]));x.setLogs([refund,credit]);
  expect(await trackBscBuy(x.b,x.input,x.reader)).toMatchObject({phase:'refunded',amount:(amount-1000n)*10n**12n,asset:'USDT'});
 });
 it('filters endpoint failures by the actual primary compose target',async()=>{
  const x=setup();x.receipts.delete(COMPOSE);const alert=log('0x1a44076050125825900e736c501f859c50fE728c',COMPOSE_ALERT_ABI,'LzComposeAlert',{from:x.asset.ethereumPool,to:x.b.depositComposer,executor:ALICE,guid:GUID,index:0,gas:4_000_000n,value:100n,message:'0x',extraData:'0x',reason:'0x1234'},COMPOSE,500n);x.setLogs([alert]);
  expect((await trackBscBuy(x.b,x.input,x.reader)).phase).toBe('retryable');expect(x.reader.logs).toHaveBeenLastCalledWith(1,alert.address,480n,586n,GUID,x.b.depositComposer);
 });
 it('rejects zero USDC floor and wrong primary recipient in actual source calldata',async()=>{for(const recipient of [ALICE,xAddress()]){const x=setup();x.tx.input=sendCalldata({...x.send,composeMsg:depositPayload(recipient,1n,recipient===ALICE?0n:1n)},300n,ALICE);await expect(trackBscBuy(x.b,{...x.input,calldataHash:keccak256(x.tx.input)},x.reader)).rejects.toThrow(/recipient or bound/);}});
 it('retains tracking when the primary submission flag is disabled after sending',async()=>{const x=setup();vi.stubEnv('NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT','false');expect((await trackBscBuy(x.b,x.input,x.reader)).phase).toBe('received');});
});
function xAddress(){return '0x1111111111111111111111111111111111111111' as const;}
