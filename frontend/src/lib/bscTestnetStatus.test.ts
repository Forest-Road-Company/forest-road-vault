import {encodeAbiParameters,encodeEventTopics,keccak256,type Abi,type AbiEvent,type Address,type Hex} from 'viem';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {COMPOSER_EVENTS,STARGATE_ABI,bindingId,recipientWord,sendCalldata} from './bscBridge';
import {TESTNET_ASSETS} from './bscNetworks';
import {prepareBscBuy} from './bscBuyQuote';
import {parseStatusInput,trackBscBuy,type BscStatusInput,type BscStatusReader,type BridgeLog,type BridgeReceipt} from './bscBuyStatus';
import {ALICE,NOW} from '@/test/fixtures/bscBridge';
import {testnetReaders} from '@/test/fixtures/bscTestnet';
const H=(byte:string)=>`0x${byte.repeat(32)}` as Hex;
const SOURCE=H('ab'),COMPOSE=H('cd'),DEST=H('ef'),GUID=H('01'),RETURN=H('02'),BLOCK=H('03');
function log(at:Address,abi:Abi,name:string,args:Record<string,unknown>,tx:Hex,block:bigint):BridgeLog{
  const event=abi.find(x=>x.type==='event'&&x.name===name) as AbiEvent;
  return {address:at,transactionHash:tx,blockNumber:block,blockHash:BLOCK,topics:encodeEventTopics({abi,eventName:name,args}) as Hex[],data:encodeAbiParameters(event.inputs.filter(x=>!x.indexed),event.inputs.filter(x=>!x.indexed).map(x=>args[x.name!]) as never)};
}
const receipt=(tx:Hex,block:bigint,logs:BridgeLog[]):BridgeReceipt=>({transactionHash:tx,status:'success',blockNumber:block,blockHash:BLOCK,logs});
beforeEach(()=>{vi.stubEnv('NEXT_PUBLIC_BSC_BRIDGE_PROFILE','sepolia-bsc-testnet');});afterEach(()=>vi.unstubAllEnvs());
async function setup(refund=false,eids={ethereum:40161,bsc:40102}){
  const x=testnetReaders(),q=await prepareBscBuy(x.b,{account:ALICE,asset:'USDT',route:'direct',amount:100_000_000n,slippageBps:5n},x.e,x.s,()=>NOW),b=x.b,asset=TESTNET_ASSETS.USDT;
  const data=sendCalldata(q.send,q.nativeFee,ALICE);
  const source=log(asset.pool,STARGATE_ABI,'OFTSent',{guid:GUID,dstEid:eids.ethereum,fromAddress:ALICE,amountSentLD:q.amountIn,amountReceivedLD:q.sourceMinimum},SOURCE,600n);
  const outcome=refund?log(b.buyComposer,COMPOSER_EVENTS,'Refunded',{guid:GUID,srcEid:eids.bsc,composeFrom:recipientWord(ALICE),token:asset.ethereumToken,amountLD:q.amountArrivingEthereum,refundGuid:RETURN,reason:'0x12'},COMPOSE,500n):log(b.buyComposer,COMPOSER_EVENTS,'SharesDelivered',{guid:GUID,dstEid:eids.bsc,recipient:recipientWord(ALICE),usdcIn:q.quotedUsdc,sharesSent:q.expectedShares,dustRetained:0n,returnGuid:RETURN,nativeFee:1000n},COMPOSE,500n);
  const sent=log(refund?asset.ethereumPool:b.adapter,STARGATE_ABI,'OFTSent',{guid:RETURN,dstEid:eids.bsc,fromAddress:b.buyComposer,amountSentLD:refund?q.amountArrivingEthereum:q.expectedShares,amountReceivedLD:refund?99_800_000n:q.expectedShares},COMPOSE,500n);
  const credit=log(refund?asset.pool:b.oft,STARGATE_ABI,'OFTReceived',{guid:RETURN,srcEid:eids.ethereum,toAddress:ALICE,amountReceivedLD:refund?99_800_000n:q.expectedBscShares},DEST,800n);
  const receipts=new Map([[SOURCE,receipt(SOURCE,600n,[source])],[COMPOSE,receipt(COMPOSE,500n,[outcome,sent])],[DEST,receipt(DEST,800n,[credit])]]);
  const logs=[outcome,credit];const reader:BscStatusReader={head:vi.fn(async c=>{if(c===11155111)return 600n;if(c===97)return 1000n;throw new Error('Wrong testnet port');}),receipt:vi.fn(async(_chain,tx)=>receipts.get(tx)??null),transaction:vi.fn(async()=>({from:ALICE,to:asset.pool,input:data,value:q.nativeFee,blockHash:BLOCK})),logs:vi.fn(async(_chain,at,from,to)=>logs.filter(l=>l.address.toLowerCase()===at.toLowerCase()&&l.blockNumber>=from&&l.blockNumber<=to))};
  const input:BscStatusInput={binding:bindingId(b),account:ALICE,asset:'USDT',sourceHash:SOURCE,calldataHash:keccak256(data),ethereumCursor:480n,bscCursor:580n};return {b,q,input,reader,receipts,logs,credit};
}
describe('testnet receipts use the selected chains and EIDs',()=>{
  it('rejects unsupported testnetUSDC before any receipt read',async()=>{const x=await setup();expect(()=>parseStatusInput({...x.input,asset:'USDC'})).toThrow(/Unsupported/);await expect(trackBscBuy(x.b,{...x.input,asset:'USDC'},x.reader)).rejects.toThrow(/Unsupported/);expect(x.reader.receipt).not.toHaveBeenCalled();});
  it.each([false,true])('proves both hops for refund=%s without mainnet ports or unit inflation',async refund=>{
    const x=await setup(refund),p=await trackBscBuy(x.b,x.input,x.reader);expect(p).toMatchObject({phase:refund?'refunded':'received',amount:refund?99_800_000n:x.q.expectedBscShares,destinationHash:DEST});
    expect(vi.mocked(x.reader.receipt).mock.calls.map(c=>c[0])).toEqual([97,11155111,97]);expect(vi.mocked(x.reader.logs).mock.calls.map(c=>c[0])).toEqual([11155111,97]);
  });
  it.each([false,true])('rejects mainnet return EIDs for refund=%s',async refund=>{const x=await setup(refund,{ethereum:40161,bsc:30102});await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/does not match/);});
  it('rejects a mainnet source message even when its transaction targets the selected testnet pool',async()=>{const x=await setup(false,{ethereum:30101,bsc:40102});await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/GUID/);});
  it('does not accept a stablecoin refund inflated to mainnet18 precision',async()=>{
    const x=await setup(true),credit=log(TESTNET_ASSETS.USDT.pool,STARGATE_ABI,'OFTReceived',{guid:RETURN,srcEid:40161,toAddress:ALICE,amountReceivedLD:99_800_000n*10n**12n},DEST,800n);x.logs[1]=credit;x.receipts.set(DEST,receipt(DEST,800n,[credit]));await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/credit differs/);
  });
  it('requires the same20 BSC confirmations and preserves a known compose during regression',async()=>{
    const x=await setup();vi.mocked(x.reader.head).mockImplementation(async c=>c===11155111?600n:618n);expect(await trackBscBuy(x.b,{...x.input,composeHash:COMPOSE},x.reader)).toMatchObject({phase:'source-confirming',composeHash:COMPOSE});
    vi.mocked(x.reader.head).mockImplementation(async c=>c===11155111?600n:619n);expect((await trackBscBuy(x.b,x.input,x.reader)).phase).toBe('return-pending');
  });
  it('refuses another profile binding before reading any receipt',async()=>{const x=await setup();await expect(trackBscBuy(x.b,{...x.input,binding:H('ff')},x.reader)).rejects.toThrow(/deployment changed/);expect(x.reader.receipt).not.toHaveBeenCalled();});
});
