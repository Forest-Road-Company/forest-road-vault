import {encodePacked,parseAbi,encodeAbiParameters,encodeEventTopics,encodeFunctionData,keccak256,type Abi,type AbiEvent,type Address,type Hex} from "viem";
import {describe,expect,it,vi} from "vitest";
import {BRIDGE,BSC_ASSETS,COMPOSER_EVENTS,STARGATE_ABI,bindingId,recipientWord,sendCalldata} from "./bscBridge";
import {bridgeJson,prepareBscBuy} from "./bscBuyQuote";
import {COMPOSE_ALERT_ABI,parseBuyProgress,parseStatusInput,trackBscBuy,type BscBuyProgress,type BscStatusInput,type BscStatusReader,type BridgeLog,type BridgeReceipt} from "./bscBuyStatus";
import {ALICE,NOW,FixtureReader,fixtureBindings} from "@/test/fixtures/bscBridge";

const H=(byte:string)=>`0x${byte.repeat(32)}` as Hex;
const SOURCE=H("ab"),COMPOSE=H("cd"),DESTINATION=H("ef"),GUID=H("01"),RETURN=H("02"),BLOCK=H("03");
function log(at:Address,abi:Abi,name:string,args:Record<string,unknown>,tx:Hex,block:bigint):BridgeLog{
  const event=abi.find(x=>x.type==="event" && x.name===name) as AbiEvent;
  return {address:at,transactionHash:tx,blockNumber:block,blockHash:BLOCK,topics:encodeEventTopics({abi,eventName:name,args}) as Hex[],data:encodeAbiParameters(event.inputs.filter(x=>!x.indexed),event.inputs.filter(x=>!x.indexed).map(x=>args[x.name!]) as never)};
}
function receipt(tx:Hex,block:bigint,logs:BridgeLog[]):BridgeReceipt{return {transactionHash:tx,status:"success",blockNumber:block,blockHash:BLOCK,logs};}
// Match the panel's next status request: only the returned progress can retain a compose hash.
function nextPoll(input:BscStatusInput,p:BscBuyProgress):BscStatusInput{
  return {...input,ethereumCursor:p.ethereumCursor,bscCursor:p.bscCursor,...(p.composeHash && !p.reset?{composeHash:p.composeHash}:{})};
}
async function setup(){
  const b=fixtureBindings();const q=await prepareBscBuy(b,{account:ALICE,asset:"USDC",route:"direct",amount:100n*10n**18n,slippageBps:5n},new FixtureReader(1,b),new FixtureReader(56,b),()=>NOW);
  const data=sendCalldata(q.send,q.nativeFee,ALICE);
  const sourceLog=log(BSC_ASSETS.USDC.pool,STARGATE_ABI,"OFTSent",{guid:GUID,dstEid:30101,fromAddress:ALICE,amountSentLD:q.amountIn,amountReceivedLD:q.sourceMinimum},SOURCE,600n);
  const outcome=log(b.buyComposer,COMPOSER_EVENTS,"SharesDelivered",{guid:GUID,dstEid:30102,recipient:recipientWord(ALICE),usdcIn:q.quotedUsdc,sharesSent:q.expectedShares,dustRetained:0n,returnGuid:RETURN,nativeFee:1000n},COMPOSE,500n);
  const returnLog=log(b.adapter,STARGATE_ABI,"OFTSent",{guid:RETURN,dstEid:30102,fromAddress:b.buyComposer,amountSentLD:q.expectedShares,amountReceivedLD:q.expectedShares},COMPOSE,500n);
  const credit=log(b.oft,STARGATE_ABI,"OFTReceived",{guid:RETURN,srcEid:30101,toAddress:ALICE,amountReceivedLD:q.expectedBscShares},DESTINATION,800n);
  const receipts=new Map<Hex,BridgeReceipt>([[SOURCE,receipt(SOURCE,600n,[sourceLog])],[COMPOSE,receipt(COMPOSE,500n,[outcome,returnLog])],[DESTINATION,receipt(DESTINATION,800n,[credit])]]);
  let logs=[outcome,credit];
  const tx={from:ALICE as Address,to:BSC_ASSETS.USDC.pool as Address|null,input:data,value:q.nativeFee,blockHash:BLOCK as Hex|null};
  const reader:BscStatusReader={head:vi.fn(async chain=>chain===1?600n:1000n),receipt:vi.fn(async(_chain,tx)=>receipts.get(tx)??null),transaction:vi.fn(async()=>tx),logs:vi.fn(async(_chain,at,from,to)=>logs.filter(l=>l.address.toLowerCase()===at.toLowerCase() && l.blockNumber>=from && l.blockNumber<=to))};
  const input:BscStatusInput={binding:bindingId(b),account:ALICE,asset:"USDC",sourceHash:SOURCE,calldataHash:keccak256(data),ethereumCursor:480n,bscCursor:580n};
  return {b,q,tx,input,reader,receipts,sourceLog,outcome,returnLog,credit,setLogs:(value:BridgeLog[])=>{logs=value;}};
}
describe("BSC actual source GUID and destination receipt tracking",()=>{
  it("proves both hops before reporting a BSC share receipt",async()=>{
    const x=await setup();const p=await trackBscBuy(x.b,x.input,x.reader);
    expect(p).toMatchObject({phase:"received",sourceGuid:GUID,returnGuid:RETURN,destinationHash:DESTINATION,amount:x.q.expectedBscShares,asset:"sUSDfr"});
  });
  it("does not report Ethereum processing alone as completion",async()=>{
    const x=await setup();x.setLogs([x.outcome]);expect((await trackBscBuy(x.b,x.input,x.reader)).phase).toBe("return-pending");
  });
  it("reports the actual stablecoin refund, not purchased shares",async()=>{
    const x=await setup();
    const outcome=log(x.b.buyComposer,COMPOSER_EVENTS,"Refunded",{guid:GUID,srcEid:30102,composeFrom:recipientWord(ALICE),token:BRIDGE.usdc,amountLD:x.q.amountArrivingEthereum,refundGuid:RETURN,reason:"0x1234"},COMPOSE,500n);
    const sent=log(BSC_ASSETS.USDC.ethereumPool,STARGATE_ABI,"OFTSent",{guid:RETURN,dstEid:30102,fromAddress:x.b.buyComposer,amountSentLD:x.q.amountArrivingEthereum,amountReceivedLD:99_800_000n},COMPOSE,500n);
    const credit=log(BSC_ASSETS.USDC.pool,STARGATE_ABI,"OFTReceived",{guid:RETURN,srcEid:30101,toAddress:ALICE,amountReceivedLD:99_800_000n*10n**12n},DESTINATION,800n);
    x.receipts.set(COMPOSE,receipt(COMPOSE,500n,[outcome,sent]));x.receipts.set(DESTINATION,receipt(DESTINATION,800n,[credit]));x.setLogs([outcome,credit]);
    expect(await trackBscBuy(x.b,x.input,x.reader)).toMatchObject({phase:"refunded",asset:"USDC",amount:99_800_000n*10n**12n});
    x.setLogs([outcome]);expect((await trackBscBuy(x.b,x.input,x.reader)).phase).toBe("refund-pending");
  });
  it("preserves a frozen hold and later observes its separate governance resolution",async()=>{
    const x=await setup();const frozen=log(x.b.buyComposer,COMPOSER_EVENTS,"Frozen",{guid:GUID,srcEid:30102,composeFrom:recipientWord(ALICE),recipient:recipientWord(ALICE),token:BRIDGE.usdc,amount:x.q.amountArrivingEthereum},COMPOSE,500n);
    x.receipts.set(COMPOSE,receipt(COMPOSE,500n,[frozen]));x.setLogs([frozen]);const p=await trackBscBuy(x.b,x.input,x.reader);expect(p.phase).toBe("frozen");
    const resolve=log(x.b.buyComposer,COMPOSER_EVENTS,"FrozenResolved",{guid:GUID,to:ALICE,token:BRIDGE.usdc,amount:x.q.amountArrivingEthereum},H("dd"),550n);
    x.receipts.set(H("dd"),receipt(H("dd"),550n,[resolve]));x.setLogs([frozen,resolve]);
    expect((await trackBscBuy(x.b,{...x.input,composeHash:COMPOSE,ethereumCursor:501n},x.reader)).phase).toBe("hold-resolved");
  });
  it("reports an observed failed compose as retryable without resubmitting",async()=>{
    const x=await setup();x.receipts.delete(COMPOSE);
    const failure=log(BRIDGE.endpoint,COMPOSE_ALERT_ABI,"LzComposeAlert",{from:BSC_ASSETS.USDC.ethereumPool,to:x.b.buyComposer,executor:ALICE,guid:GUID,index:0,gas:4_000_000n,value:1n,message:"0x",extraData:"0x",reason:"0x1234"},COMPOSE,500n);
    x.setLogs([failure]);expect((await trackBscBuy(x.b,x.input,x.reader)).phase).toBe("retryable");
  });
  it("distinguishes pending, unconfirmed and canonically reverted source transactions",async()=>{
    const x=await setup();x.receipts.delete(SOURCE);expect((await trackBscBuy(x.b,x.input,x.reader)).phase).toBe("source-pending");
    x.receipts.set(SOURCE,receipt(SOURCE,600n,[x.sourceLog]));vi.mocked(x.reader.head).mockImplementation(async chain=>chain===1?600n:618n);expect((await trackBscBuy(x.b,x.input,x.reader)).phase).toBe("source-confirming");
    vi.mocked(x.reader.head).mockImplementation(async chain=>chain===1?600n:619n);x.receipts.get(SOURCE)!.status="reverted";expect((await trackBscBuy(x.b,x.input,x.reader)).phase).toBe("source-reverted");
  });
  it.each(["from","to","input","value","blockHash"] as const)("refuses a changed source %s",async field=>{
    const x=await setup();Object.assign(x.tx,{[field]:field==="value"?1n:field==="input"?"0x12345678":field==="blockHash"?H("ff"):x.b.adapter});
    await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(field==="value"?/source bridge route/:/source transaction/);
  });
  it("refuses duplicate source GUID events and wrong binding",async()=>{
    const x=await setup();x.receipts.get(SOURCE)!.logs=[x.sourceLog,x.sourceLog];await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/uniquely/);
    await expect(trackBscBuy(x.b,{...x.input,binding:H("ff")},x.reader)).rejects.toThrow(/deployment changed/);
  });
  it("does not unlock an unrelated reverted transaction as this purchase's failure",async()=>{
    const x=await setup();x.receipts.get(SOURCE)!.status="reverted";x.tx.to=x.b.adapter;
    await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/source transaction/);
  });
  it("refuses a composer result without the actual adapter return-send event",async()=>{
    const x=await setup();x.receipts.get(COMPOSE)!.logs=[x.outcome];await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/return-send/);
  });
  it("refuses a mismatched or duplicate return-send amount",async()=>{
    const x=await setup();
    const wrong=log(x.b.adapter,STARGATE_ABI,"OFTSent",{guid:RETURN,dstEid:30102,fromAddress:x.b.buyComposer,amountSentLD:x.q.expectedShares,amountReceivedLD:1n},COMPOSE,500n);
    x.receipts.get(COMPOSE)!.logs=[x.outcome,wrong];await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/return-send/);
    x.receipts.get(COMPOSE)!.logs=[x.outcome,x.returnLog,x.returnLog];await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/return-send/);
  });
  it("ignores removed or wrong-recipient destination logs",async()=>{
    const x=await setup();x.setLogs([x.outcome,{...x.credit,removed:true}]);expect((await trackBscBuy(x.b,x.input,x.reader)).phase).toBe("return-pending");
    const other=log(x.b.oft,STARGATE_ABI,"OFTReceived",{guid:RETURN,srcEid:30101,toAddress:x.b.adapter,amountReceivedLD:x.q.expectedBscShares},DESTINATION,800n);
    x.setLogs([x.outcome,other]);expect((await trackBscBuy(x.b,x.input,x.reader)).phase).toBe("return-pending");
  });
  it("rejects destination amount mismatch, missing canonical receipt and fabricated log-only credit",async()=>{
    const x=await setup();const wrong=log(x.b.oft,STARGATE_ABI,"OFTReceived",{guid:RETURN,srcEid:30101,toAddress:ALICE,amountReceivedLD:1n},DESTINATION,800n);
    x.setLogs([x.outcome,wrong]);await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/credit differs/);
    x.setLogs([x.outcome,x.credit]);x.receipts.delete(DESTINATION);await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/not canonical/);
    x.receipts.set(DESTINATION,receipt(DESTINATION,800n,[]));await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/receipt/);
  });
  it("restarts scans when a saved compose receipt was removed",async()=>{
    const x=await setup();x.receipts.delete(COMPOSE);
    const reset=await trackBscBuy(x.b,{...x.input,composeHash:COMPOSE},x.reader);
    expect(reset).toMatchObject({phase:"awaiting-compose",reset:true,ethereumCursor:100n,bscCursor:600n});
    expect(reset.composeHash).toBeUndefined();
  });
  it.each(["missing","confirming"] as const)("keeps the known compose receipt across a temporarily %s source receipt",async state=>{
    const x=await setup();const source=x.receipts.get(SOURCE)!;
    const known={...x.input,composeHash:COMPOSE,ethereumCursor:587n};
    if(state==="missing")x.receipts.delete(SOURCE);
    else vi.mocked(x.reader.head).mockImplementation(async chain=>chain===1?600n:618n);
    const waiting=await trackBscBuy(x.b,known,x.reader);
    expect(waiting.phase).toBe(state==="missing"?"source-pending":"source-confirming");
    x.receipts.set(SOURCE,source);vi.mocked(x.reader.head).mockImplementation(async chain=>chain===1?600n:1000n);
    const resumed=await trackBscBuy(x.b,nextPoll(x.input,waiting),x.reader);
    expect(resumed).toMatchObject({phase:"received",sourceGuid:GUID,returnGuid:RETURN,destinationHash:DESTINATION,amount:x.q.expectedBscShares});
    expect(waiting).toMatchObject({composeHash:COMPOSE,ethereumCursor:587n});
  });
  it("keeps the known compose receipt when its confirmations temporarily fall below the requirement",async()=>{
    const x=await setup();vi.mocked(x.reader.head).mockImplementation(async chain=>chain===1?513n:1000n);
    const waiting=await trackBscBuy(x.b,{...x.input,composeHash:COMPOSE,ethereumCursor:587n},x.reader);
    expect(waiting.phase).toBe("awaiting-compose");
    vi.mocked(x.reader.head).mockImplementation(async chain=>chain===1?600n:1000n);
    expect(await trackBscBuy(x.b,nextPoll(x.input,waiting),x.reader)).toMatchObject({phase:"received",destinationHash:DESTINATION});
    expect(waiting).toMatchObject({composeHash:COMPOSE,ethereumCursor:587n});
  });
  it("rechecks a discovered compose transaction before advancing past a temporarily missing receipt",async()=>{
    const x=await setup();const compose=x.receipts.get(COMPOSE)!;x.receipts.delete(COMPOSE);
    const waiting=await trackBscBuy(x.b,x.input,x.reader);
    expect(waiting.phase).toBe("awaiting-compose");
    x.receipts.set(COMPOSE,compose);
    expect(await trackBscBuy(x.b,nextPoll(x.input,waiting),x.reader)).toMatchObject({phase:"received",destinationHash:DESTINATION});
    expect(waiting).toMatchObject({composeHash:COMPOSE,ethereumCursor:x.input.ethereumCursor});
  });
  it("advances scans in bounded pages without inventing failure",async()=>{
    const x=await setup();x.setLogs([]);vi.mocked(x.reader.head).mockResolvedValue(10_000n);
    const p=await trackBscBuy(x.b,x.input,x.reader);expect(p.phase).toBe("awaiting-compose");expect(p.ethereumCursor).toBe(2480n);
    for(const call of vi.mocked(x.reader.logs).mock.calls)expect(call[3]-call[2]).toBeLessThan(2000n);
  });
  it("rejects untrusted status/credit response shapes",()=>{
    for(const v of [null,{},[],{asset:"DAI"}])expect(()=>parseStatusInput(v)).toThrow();
    expect(()=>parseBuyProgress({phase:"received",ethereumCursor:"1",bscCursor:"2"})).toThrow(/incomplete/);
    expect(()=>parseBuyProgress({phase:"healthy",ethereumCursor:"1",bscCursor:"2"})).toThrow();
  });
  it("binds the requested source receipt hash before interpreting its status",async()=>{
    const x=await setup();x.receipts.get(SOURCE)!.transactionHash=H("ff");
    await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/source receipt does not match/);
  });
  it("rejects a different Stargate selector even when the calldata hash matches",async()=>{
    const x=await setup();x.tx.input=encodeFunctionData({abi:STARGATE_ABI,functionName:"quoteSend",args:[x.q.send,false]});
    await expect(trackBscBuy(x.b,{...x.input,calldataHash:keccak256(x.tx.input)},x.reader)).rejects.toThrow(/not a Stargate send/);
  });
  it.each(["route","recipient","minimum"])("rejects a source payload with a changed %s",async kind=>{
    const x=await setup();const composeMsg=encodeAbiParameters([{type:"uint256"},{type:"bytes32"},{type:"uint256"}],[kind==="route"?99n:x.q.routeId,recipientWord(kind==="recipient"?x.b.adapter:ALICE),kind==="minimum"?0n:x.q.minimumShares]);
    x.tx.input=sendCalldata({...x.q.send,composeMsg},x.q.nativeFee,ALICE);
    await expect(trackBscBuy(x.b,{...x.input,calldataHash:keccak256(x.tx.input)},x.reader)).rejects.toThrow(/recipient or bound changed/);
  });
  it.each(["spend","arrival"])("rejects inconsistent source settlement %s",async kind=>{
    const x=await setup();x.receipts.get(SOURCE)!.logs=[log(BSC_ASSETS.USDC.pool,STARGATE_ABI,"OFTSent",{guid:GUID,dstEid:30101,fromAddress:ALICE,amountSentLD:kind==="spend"?1n:x.q.amountIn,amountReceivedLD:kind==="arrival"?1n:x.q.sourceMinimum},SOURCE,600n)];
    await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/Source settlement/);
  });
  it("bounds an empty scan before deployment and waits for a cursor ahead of the confirmed head",async()=>{
    const x=await setup();x.setLogs([]);
    expect((await trackBscBuy(x.b,{...x.input,ethereumCursor:0n},x.reader)).phase).toBe("awaiting-compose");
    expect(x.reader.logs).toHaveBeenCalledWith(1,x.b.buyComposer,100n,586n,GUID);
    vi.mocked(x.reader.logs).mockClear();const pending=await trackBscBuy(x.b,{...x.input,ethereumCursor:1000n},x.reader);
    expect(pending).toMatchObject({phase:"awaiting-compose",ethereumCursor:1000n});expect(pending.composeHash).toBeUndefined();expect(x.reader.logs).not.toHaveBeenCalled();
  });
  it("never treats a reverted or outcome-free compose receipt as completion",async()=>{
    const x=await setup();x.receipts.get(COMPOSE)!.status="reverted";
    await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/compose receipt did not succeed/);
    x.receipts.get(COMPOSE)!.status="success";x.receipts.get(COMPOSE)!.logs=[];
    await expect(trackBscBuy(x.b,{...x.input,composeHash:COMPOSE},x.reader)).rejects.toThrow(/no valid purchase outcome/);
  });
  it("labels a direct canonical hold resolution without inventing BSC credit",async()=>{
    const x=await setup();x.receipts.get(COMPOSE)!.logs=[log(x.b.buyComposer,COMPOSER_EVENTS,"FrozenResolved",{guid:GUID,to:ALICE,token:BRIDGE.usdc,amount:1n},COMPOSE,500n)];
    const progress=await trackBscBuy(x.b,{...x.input,composeHash:COMPOSE},x.reader);
    expect(progress.phase).toBe("hold-resolved");expect(progress.destinationHash).toBeUndefined();expect(progress.amount).toBeUndefined();
  });
  it("preserves a frozen hold when no later block is confirmed",async()=>{
    const x=await setup();const frozen=log(x.b.buyComposer,COMPOSER_EVENTS,"Frozen",{guid:GUID,srcEid:30102,composeFrom:recipientWord(ALICE),recipient:recipientWord(ALICE),token:BRIDGE.usdc,amount:x.q.amountArrivingEthereum},COMPOSE,500n);
    x.receipts.get(COMPOSE)!.logs=[frozen];vi.mocked(x.reader.head).mockImplementation(async chain=>chain===1?514n:1000n);
    expect(await trackBscBuy(x.b,{...x.input,composeHash:COMPOSE,ethereumCursor:501n},x.reader)).toMatchObject({phase:"frozen",composeHash:COMPOSE,ethereumCursor:501n});
    expect(x.reader.logs).not.toHaveBeenCalled();
  });
  it.each(["missing","reverted","hash","event"])("does not resolve a held intent from %s resolution evidence",async kind=>{
    const x=await setup();const frozen=log(x.b.buyComposer,COMPOSER_EVENTS,"Frozen",{guid:GUID,srcEid:30102,composeFrom:recipientWord(ALICE),recipient:recipientWord(ALICE),token:BRIDGE.usdc,amount:x.q.amountArrivingEthereum},COMPOSE,500n);
    const tx=H("dd"),resolved=log(x.b.buyComposer,COMPOSER_EVENTS,"FrozenResolved",{guid:GUID,to:ALICE,token:BRIDGE.usdc,amount:x.q.amountArrivingEthereum},tx,550n);
    x.receipts.get(COMPOSE)!.logs=[frozen];x.setLogs([resolved]);
    if(kind!=="missing")x.receipts.set(tx,{...receipt(tx,550n,kind==="event"?[]:[resolved]),status:kind==="reverted"?"reverted":"success",blockHash:kind==="hash"?H("ff"):BLOCK});
    await expect(trackBscBuy(x.b,{...x.input,composeHash:COMPOSE,ethereumCursor:501n},x.reader)).rejects.toThrow(/Hold resolution is not canonical/);
  });
  it.each(["destination","recipient","minimum","dust"])("rejects invalid share-return %s evidence",async kind=>{
    const x=await setup();x.receipts.get(COMPOSE)!.logs=[log(x.b.buyComposer,COMPOSER_EVENTS,"SharesDelivered",{guid:GUID,dstEid:kind==="destination"?30101:30102,recipient:recipientWord(kind==="recipient"?x.b.adapter:ALICE),usdcIn:x.q.quotedUsdc,sharesSent:kind==="minimum"?1n:kind==="dust"?x.q.expectedShares+1n:x.q.expectedShares,dustRetained:0n,returnGuid:RETURN,nativeFee:1n},COMPOSE,500n),x.returnLog];
    await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/share return does not match/);
  });
  it.each(["network","sender","token"])("rejects a refund whose %s differs from the source intent",async kind=>{
    const x=await setup();const refund=log(x.b.buyComposer,COMPOSER_EVENTS,"Refunded",{guid:GUID,srcEid:kind==="network"?30101:30102,composeFrom:recipientWord(kind==="sender"?x.b.adapter:ALICE),token:kind==="token"?BRIDGE.usdt:BRIDGE.usdc,amountLD:x.q.amountArrivingEthereum,refundGuid:RETURN,reason:"0x"},COMPOSE,500n);
    x.receipts.get(COMPOSE)!.logs=[refund];await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/refund does not match/);
  });
  it.each(["reverted","hash","number"])("rejects destination credit with %s receipt evidence",async kind=>{
    const x=await setup();const credit=x.receipts.get(DESTINATION)!;
    if(kind==="reverted")credit.status="reverted";if(kind==="hash")credit.blockHash=H("ff");if(kind==="number")credit.blockNumber++;
    await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/not canonical/);
  });
  it("waits until the actual destination receipt has twenty BSC confirmations",async()=>{
    const x=await setup();x.receipts.get(DESTINATION)!.blockNumber=982n;x.credit.blockNumber=982n;
    const pending=await trackBscBuy(x.b,x.input,x.reader);expect(pending.phase).toBe("return-pending");expect(pending.destinationHash).toBeUndefined();
    vi.mocked(x.reader.head).mockImplementation(async chain=>chain===1?600n:1001n);
    expect(await trackBscBuy(x.b,nextPoll(x.input,pending),x.reader)).toMatchObject({phase:"received",destinationHash:DESTINATION});
  });
  it("validates reset flags, terminal assets and optional compose references at the wire boundary",async()=>{
    const x=await setup();expect(parseStatusInput({...JSON.parse(bridgeJson(x.input)),composeHash:COMPOSE})).toEqual({...x.input,composeHash:COMPOSE});
    const raw={phase:"received",ethereumCursor:"1",bscCursor:"2",sourceGuid:GUID,returnGuid:RETURN,composeHash:COMPOSE,destinationHash:DESTINATION,amount:"1",asset:"sUSDfr",reset:true};
    expect(parseBuyProgress(raw).reset).toBe(true);expect(parseBuyProgress({...raw,reset:false}).reset).toBe(false);
    for(const value of [undefined,null,1,"true"])if(value!==undefined)expect(()=>parseBuyProgress({...raw,reset:value})).toThrow(/progress reset/);
    expect(()=>parseBuyProgress(null)).toThrow(/Invalid bridge progress/);
    expect(()=>parseBuyProgress({...raw,asset:"DAI"})).toThrow(/Invalid destination asset/);
    expect(()=>parseBuyProgress({...raw,asset:"USDC"})).toThrow(/asset is inconsistent/);
    expect(()=>parseBuyProgress({...raw,phase:"refunded"})).toThrow(/asset is inconsistent/);
  });
  it("D042 (XCH-06): returns exact canonical composeBlock and destinationBlock distinct from scan cursors",async()=>{
    const x=await setup();
    // Terminal received: compose at ETH block 500, destination credit at BSC block 800,
    // distinct from initial scan cursors ethereumCursor=480, bscCursor=580.
    const received=await trackBscBuy(x.b,x.input,x.reader);
    expect(received).toMatchObject({phase:"received",composeHash:COMPOSE,composeBlock:500n,destinationHash:DESTINATION,destinationBlock:800n});
    expect(received.composeBlock).not.toBe(received.ethereumCursor);
    expect(received.destinationBlock).not.toBe(received.bscCursor);

    // Terminal refunded: compose at ETH block 500, BSC refund receipt at block 812.
    const refundOutcome=log(x.b.buyComposer,COMPOSER_EVENTS,"Refunded",{guid:GUID,srcEid:30102,composeFrom:recipientWord(ALICE),token:BRIDGE.usdc,amountLD:x.q.amountArrivingEthereum,refundGuid:RETURN,reason:"0x1234"},COMPOSE,500n);
    const refundSent=log(BSC_ASSETS.USDC.ethereumPool,STARGATE_ABI,"OFTSent",{guid:RETURN,dstEid:30102,fromAddress:x.b.buyComposer,amountSentLD:x.q.amountArrivingEthereum,amountReceivedLD:99_800_000n},COMPOSE,500n);
    const refundCredit=log(BSC_ASSETS.USDC.pool,STARGATE_ABI,"OFTReceived",{guid:RETURN,srcEid:30101,toAddress:ALICE,amountReceivedLD:99_800_000n*10n**12n},DESTINATION,812n);
    x.receipts.set(COMPOSE,receipt(COMPOSE,500n,[refundOutcome,refundSent]));
    x.receipts.set(DESTINATION,receipt(DESTINATION,812n,[refundCredit]));
    x.setLogs([refundOutcome,refundCredit]);
    const refunded=await trackBscBuy(x.b,x.input,x.reader);
    expect(refunded).toMatchObject({phase:"refunded",composeBlock:500n,destinationBlock:812n});

    // Wire round-trip preserves optional composeBlock and destinationBlock
    const parsed=parseBuyProgress(JSON.parse(bridgeJson(received)));
    expect(parsed.composeBlock).toBe(500n);
    expect(parsed.destinationBlock).toBe(800n);
  });
});

describe("actual Endpoint verification and delivery stages",()=>{
 async function waiting(){
  const x=await setup();x.setLogs([]);x.receipts.delete(COMPOSE);
  const packet=encodePacked(["uint8","uint64","uint32","bytes32","uint32","bytes32","bytes32","bytes"],[1,88n,30102,recipientWord(ALICE),30101,recipientWord(x.b.adapter),GUID,"0x"]);
  const abi=parseAbi(["event PacketSent(bytes encodedPayload,bytes options,address sendLibrary)"]);
  const event=log(BRIDGE.endpoint,abi,"PacketSent",{encodedPayload:packet,options:"0x",sendLibrary:x.b.adapter},SOURCE,600n);
  x.receipts.get(SOURCE)!.logs=[x.sourceLog,event];return {...x,packet,event,abi};
 }
 it.each(["awaiting-verification","awaiting-receive","awaiting-compose"] as const)("reports proven %s without inventing a destination receipt",async phase=>{
  const x=await waiting();x.reader.packetState=vi.fn().mockResolvedValue(phase);
  const p=await trackBscBuy(x.b,x.input,x.reader);expect(p).toMatchObject({phase,sourceGuid:GUID});expect(p.destinationHash).toBeUndefined();
  expect(x.reader.packetState).toHaveBeenCalledWith({receiver:x.b.adapter,srcEid:30102,sender:recipientWord(ALICE),nonce:88n},586n);
 });
 it.each(["missing","duplicate","wrong-route","wrong-guid"])("refuses %s packet evidence before reading destination state",async variant=>{
  const x=await waiting();x.reader.packetState=vi.fn().mockResolvedValue("awaiting-verification");
  if(variant==="missing")x.receipts.get(SOURCE)!.logs=[x.sourceLog];
  if(variant==="duplicate")x.receipts.get(SOURCE)!.logs=[x.sourceLog,x.event,x.event];
  if(variant==="wrong-route"||variant==="wrong-guid"){
   const packet=encodePacked(["uint8","uint64","uint32","bytes32","uint32","bytes32","bytes32","bytes"],[1,88n,30102,recipientWord(ALICE),variant==="wrong-route"?40161:30101,recipientWord(x.b.adapter),variant==="wrong-guid"?RETURN:GUID,"0x"]);
   x.receipts.get(SOURCE)!.logs=[x.sourceLog,log(BRIDGE.endpoint,x.abi,"PacketSent",{encodedPayload:packet,options:"0x",sendLibrary:x.b.adapter},SOURCE,600n)];
  }
  await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/packet/);expect(x.reader.packetState).not.toHaveBeenCalled();
 });
 it("propagates a destination read failure without declaring failure, refund or receipt",async()=>{const x=await waiting();x.reader.packetState=vi.fn().mockRejectedValue(new Error("verification read unavailable"));await expect(trackBscBuy(x.b,x.input,x.reader)).rejects.toThrow(/unavailable/);});
});
