import type {BridgeChain} from './bscNetworks';
import {decodeAbiParameters,decodeEventLog,decodeFunctionData,keccak256,parseAbi,type Address,type Hex} from "viem";
import {bridgeContext,sourceAsset,COMPOSER_EVENTS,STARGATE_ABI,address,bindingId,hash,recipientWord,uint,type BscAsset,type BridgeBindings} from "./bscBridge";

export const COMPOSE_ALERT_ABI=parseAbi(["event LzComposeAlert(address indexed from, address indexed to, address indexed executor, bytes32 guid, uint16 index, uint256 gas, uint256 value, bytes message, bytes extraData, bytes reason)"]);
export type BridgeLog={address:Address;data:Hex;topics:readonly Hex[];transactionHash:Hex;blockNumber:bigint;blockHash:Hex;removed?:boolean};
export type BridgeReceipt={status:"success"|"reverted";transactionHash:Hex;blockNumber:bigint;blockHash:Hex;logs:readonly BridgeLog[]};
export interface BscStatusReader {
  head(chain:BridgeChain):Promise<bigint>;
  packetState?(packet:{receiver:Address;srcEid:number;sender:Hex;nonce:bigint},confirmedHead:bigint):Promise<"awaiting-verification"|"awaiting-receive"|"awaiting-compose">;
  receipt(chain:BridgeChain,tx:Hex):Promise<BridgeReceipt|null>;
  transaction(tx:Hex):Promise<{from:Address;to:Address|null;input:Hex;value:bigint;blockHash:Hex|null}>;
  logs(chain:BridgeChain,address:Address,from:bigint,to:bigint,guid:Hex,composeTarget?:Address):Promise<readonly BridgeLog[]>;
}
export type BscStatusInput={binding:Hex;account:Address;asset:BscAsset;sourceHash:Hex;calldataHash:Hex;ethereumCursor:bigint;bscCursor:bigint;composeHash?:Hex};
/**
 * Bounded BSC purchase progress snapshot.
 * `ethereumCursor` and `bscCursor` are internal log-scan pagination cursors;
 * `composeBlock` and `destinationBlock` report the exact verified canonical receipt block numbers (D042 / XCH-06).
 */
export type BscBuyProgress={phase:"source-pending"|"source-confirming"|"source-reverted"|"awaiting-verification"|"awaiting-receive"|"awaiting-compose"|"retryable"|"return-pending"|"refund-pending"|"frozen"|"hold-resolved"|"received"|"refunded";ethereumCursor:bigint;bscCursor:bigint;sourceGuid?:Hex;returnGuid?:Hex;composeHash?:Hex;composeBlock?:bigint;destinationHash?:Hex;destinationBlock?:bigint;amount?:bigint;asset?:BscAsset|"sUSDfr";reset?:boolean};
export function parseBuyProgress(value:unknown):BscBuyProgress{
  if(!value || typeof value!=="object")throw new Error("Invalid bridge progress.");const v=value as Record<string,unknown>;
  if(typeof v.phase!=="string" || !["source-pending","source-confirming","source-reverted","awaiting-verification","awaiting-receive","awaiting-compose","retryable","return-pending","refund-pending","frozen","hold-resolved","received","refunded"].includes(v.phase))throw new Error("Invalid bridge progress state.");
  const p:BscBuyProgress={phase:v.phase as BscBuyProgress["phase"],ethereumCursor:uint(v.ethereumCursor,"Ethereum cursor",64),bscCursor:uint(v.bscCursor,"BSC cursor",64)};
  for(const k of ["sourceGuid","returnGuid","composeHash","destinationHash"] as const)if(v[k]!==undefined)p[k]=hash(v[k]);
  if(v.composeBlock!==undefined)p.composeBlock=uint(v.composeBlock,"compose block",64);
  if(v.destinationBlock!==undefined)p.destinationBlock=uint(v.destinationBlock,"destination block",64);
  if(v.amount!==undefined)p.amount=uint(v.amount,"destination amount");
  if(v.asset!==undefined){if(!["USDC","USDT","sUSDfr"].includes(String(v.asset)))throw new Error("Invalid destination asset.");p.asset=v.asset as BscAsset|"sUSDfr";}
  if(v.reset!==undefined){if(typeof v.reset!=="boolean")throw new Error("Invalid progress reset.");p.reset=v.reset;}
  if(["received","refunded"].includes(p.phase) && (!p.destinationHash || !p.sourceGuid || !p.returnGuid || !p.amount || !p.asset))throw new Error("Destination receipt evidence is incomplete.");
  if(p.phase==="received" && p.asset!=="sUSDfr" || p.phase==="refunded" && p.asset!=="USDC" && p.asset!=="USDT")throw new Error("Destination receipt asset is inconsistent.");
  return p;
}
export function parseStatusInput(value:unknown):BscStatusInput {
  if(!value || typeof value!=="object" || Array.isArray(value))throw new Error("Invalid bridge status request.");const v=value as Record<string,unknown>;
  if(v.asset!=="USDC" && v.asset!=="USDT")throw new Error("Invalid source asset.");
  sourceAsset(v.asset);
  return {binding:hash(v.binding),account:address(v.account),asset:v.asset,sourceHash:hash(v.sourceHash),calldataHash:hash(v.calldataHash),ethereumCursor:uint(v.ethereumCursor,"Ethereum cursor",64),bscCursor:uint(v.bscCursor,"BSC cursor",64),...(v.composeHash?{composeHash:hash(v.composeHash)}:{})};
}
function same(a:string,b:string){return a.toLowerCase()===b.toLowerCase();}
function decode(log:BridgeLog,abi:typeof COMPOSER_EVENTS|typeof STARGATE_ABI|typeof COMPOSE_ALERT_ABI){
  try{return decodeEventLog({abi,data:log.data,topics:log.topics as [Hex,...Hex[]],strict:true});}catch{return null;}
}
function range(cursor:bigint,start:bigint,head:bigint):readonly [bigint,bigint]|null {
  const from=cursor<start?start:cursor;
  if(from>head)return null;return [from,from+1999n<head?from+1999n:head];
}

/** A bounded status page. Cursors only advance over confirmed blocks; known compose receipts are revalidated. */
export async function trackBscBuy(b:BridgeBindings,i:BscStatusInput,r:BscStatusReader):Promise<BscBuyProgress>{
  const bridge=bridgeContext(b);
  const asset=sourceAsset(i.asset);
  if(i.binding!==bindingId(b))throw new Error("The bridge deployment changed. Preserve the original intent for review.");
  // A temporary read/confirmation regression must not drop a receipt whose event is behind the cursor.
  // Only the explicit reorg reset below discards a known compose hash and restarts the scan.
  const base={ethereumCursor:i.ethereumCursor,bscCursor:i.bscCursor,...(i.composeHash?{composeHash:i.composeHash}:{})};
  const source=await r.receipt(bridge.bscChain,i.sourceHash);if(!source)return {phase:"source-pending",...base};
  if(!same(source.transactionHash,i.sourceHash))throw new Error("The source receipt does not match the requested hash.");
  const [eh,sh]=await Promise.all([r.head(bridge.ethereumChain),r.head(bridge.bscChain)]);
  if(sh<source.blockNumber+19n)return {phase:"source-confirming",...base};
  const tx=await r.transaction(i.sourceHash);
  if(!tx.to || !same(tx.from,i.account) || !same(tx.to,asset.pool) || tx.blockHash!==source.blockHash || keccak256(tx.input)!==i.calldataHash)throw new Error("The source transaction does not match this intent.");
  const call=decodeFunctionData({abi:STARGATE_ABI,data:tx.input});
  if(call.functionName!=="send")throw new Error("The source call is not a Stargate send.");
  const [p,fee,refund]=call.args;
  const primary=same(p.to,recipientWord(b.depositComposer));
  const composer=primary?b.depositComposer:b.buyComposer;
  if(p.dstEid!==bridge.ethereumEid || !same(p.to,recipientWord(composer)) || p.oftCmd!=="0x" || !same(refund,i.account) || fee.nativeFee!==tx.value || fee.lzTokenFee!==0n || p.composeMsg.length!==194)throw new Error("The source bridge route changed.");
  let minimum:bigint;let primaryMinimumUsdc=0n;
  if(primary){
    const [recipient,shares,usdc]=decodeAbiParameters([{type:"bytes32"},{type:"uint256"},{type:"uint256"}],p.composeMsg);
    if(!same(recipient,recipientWord(i.account)) || shares<=0n || usdc<=0n)throw new Error("The primary mint recipient or bound changed.");
    minimum=shares;primaryMinimumUsdc=usdc;
  }else{
    const [routeId,recipient,shares]=decodeAbiParameters([{type:"uint256"},{type:"bytes32"},{type:"uint256"}],p.composeMsg);
    if(![BigInt(b.directRouteId),BigInt(b.stakeRouteId)].includes(routeId) || !same(recipient,recipientWord(i.account)) || shares<=0n)throw new Error("The source purchase recipient or bound changed.");
    minimum=shares;
  }
  if(source.status==="reverted")return {phase:"source-reverted",...base};
  const sent=source.logs.filter(l=>!l.removed && same(l.address,asset.pool)).map(l=>decode(l,STARGATE_ABI)).filter(l=>l?.eventName==="OFTSent" && same(l.args.fromAddress,i.account) && l.args.dstEid===bridge.ethereumEid);
  if(sent.length!==1 || sent[0]?.eventName!=="OFTSent")throw new Error("The source GUID is not uniquely proven.");
  const event=sent[0].args;const guid=hash(event.guid);
  if(event.amountSentLD!==p.amountLD || event.amountReceivedLD<p.minAmountLD)throw new Error("Source settlement does not match the prepared amount.");
  const waitingPhase=async():Promise<BscBuyProgress["phase"]>=>{
    if(!r.packetState)return "awaiting-compose";
    const packets=source.logs.filter(l=>!l.removed && same(l.address,bridge.endpoint)).flatMap(l=>{
      try{return [decodeEventLog({abi:parseAbi(["event PacketSent(bytes encodedPayload,bytes options,address sendLibrary)"]),data:l.data,topics:l.topics as [Hex,...Hex[]],strict:true}).args.encodedPayload];}catch{return [];}
    }).filter(packet=>packet.length>=228 && same(`0x${packet.slice(164,228)}`,guid));
    if(packets.length!==1)throw new Error("The source message packet is not uniquely proven.");
    const packet=packets[0].slice(2);
    const srcEid=parseInt(packet.slice(18,26),16),dstEid=parseInt(packet.slice(90,98),16);
    if(packet.slice(0,2)!=="01" || srcEid!==bridge.bscEid || dstEid!==bridge.ethereumEid || !/^0{24}/.test(packet.slice(98,162)))throw new Error("The source packet route is inconsistent.");
    return r.packetState({receiver:address(`0x${packet.slice(122,162)}`),srcEid,sender:hash(`0x${packet.slice(26,90)}`),nonce:BigInt(`0x${packet.slice(2,18)}`)},eh>14n?eh-14n:0n);
  };
  let compose:BridgeReceipt|null=null;
  if(i.composeHash){
    compose=await r.receipt(bridge.ethereumChain,i.composeHash);
    if(!compose || compose.status!=="success")return {phase:await waitingPhase(),ethereumCursor:BigInt(b.ethereumStartBlock),bscCursor:source.blockNumber,sourceGuid:guid,reset:true};
  }else{
    const scan=range(i.ethereumCursor,BigInt(b.ethereumStartBlock),eh-14n);
    if(scan){
      const logs=await r.logs(bridge.ethereumChain,composer,...scan,guid);
      const found=logs.find(l=>!l.removed && decode(l,COMPOSER_EVENTS)?.args.guid===guid);
      if(found){
        compose=await r.receipt(bridge.ethereumChain,found.transactionHash);
        // Provider backends can expose logs before the receipt. Recheck this hash on the next poll
        // without committing a cursor beyond the event or treating an unverified outcome as complete.
        if(!compose)return {phase:"awaiting-compose",...base,sourceGuid:guid,composeHash:found.transactionHash};
      }
      if(!compose){
        const alerts=await r.logs(bridge.ethereumChain,bridge.endpoint,...scan,guid,composer);
        const failed=alerts.some(l=>{const d=decode(l,COMPOSE_ALERT_ABI);return !l.removed && d?.eventName==="LzComposeAlert" && same(d.args.from,asset.ethereumPool) && same(d.args.to,composer) && d.args.guid===guid;});
        return {phase:failed?"retryable":await waitingPhase(),...base,ethereumCursor:scan[1]+1n,sourceGuid:guid};
      }
    }
  }
  if(!compose || compose.blockNumber>eh-14n)return {phase:compose?"awaiting-compose":await waitingPhase(),...base,sourceGuid:guid,...(compose?{composeHash:compose.transactionHash}:{})};
  if(compose.status!=="success")throw new Error("The compose receipt did not succeed.");
  const outcomes=compose.logs.filter(l=>same(l.address,composer) && !l.removed).map(l=>decode(l,COMPOSER_EVENTS)).filter(l=>l?.args.guid===guid);
  const resolved=outcomes.find(l=>l?.eventName==="FrozenResolved");
  if(resolved)return {phase:"hold-resolved",...base,sourceGuid:guid,composeHash:compose.transactionHash,composeBlock:compose.blockNumber};
  const frozen=outcomes.find(l=>l?.eventName==="Frozen");
  if(frozen){
    const scan=range(i.ethereumCursor>compose.blockNumber?i.ethereumCursor:compose.blockNumber+1n,BigInt(b.ethereumStartBlock),eh-14n);
    if(scan){
      const future=await r.logs(bridge.ethereumChain,composer,...scan,guid);
      const resolution=future.find(l=>!l.removed && decode(l,COMPOSER_EVENTS)?.eventName==="FrozenResolved" && decode(l,COMPOSER_EVENTS)?.args.guid===guid);
      if(resolution){const receipt=await r.receipt(bridge.ethereumChain,resolution.transactionHash);if(!receipt || receipt.status!=="success" || receipt.blockHash!==resolution.blockHash || !receipt.logs.some(l=>same(l.address,composer) && !l.removed && decode(l,COMPOSER_EVENTS)?.eventName==="FrozenResolved" && decode(l,COMPOSER_EVENTS)?.args.guid===guid))throw new Error("Hold resolution is not canonical.");return {phase:"hold-resolved",...base,sourceGuid:guid,composeHash:receipt.transactionHash,composeBlock:receipt.blockNumber};}
      base.ethereumCursor=scan[1]+1n;
    }
    return {phase:"frozen",...base,sourceGuid:guid,composeHash:compose.transactionHash,composeBlock:compose.blockNumber};
  }
  const result=outcomes.find(l=>l?.eventName==="SharesDelivered" || l?.eventName==="Refunded");
  if(!result || (result.eventName!=="SharesDelivered" && result.eventName!=="Refunded"))throw new Error("The compose receipt has no valid purchase outcome.");
  const delivered=result.eventName==="SharesDelivered";
  let returnGuid:Hex;let expected:bigint|undefined;
  if(result.eventName==="SharesDelivered"){
    if(result.args.dstEid!==bridge.bscEid || !same(result.args.recipient,recipientWord(i.account)) || result.args.sharesSent<minimum || result.args.sharesSent%bridge.shareDust!==0n)throw new Error("The share return does not match the purchase.");
    if(primary){
      const issued=outcomes.filter(l=>l?.eventName==="Subscribed");const subscribed=issued[0];
      if(issued.length!==1 || subscribed?.eventName!=="Subscribed" || subscribed.args.usdcIn<primaryMinimumUsdc || subscribed.args.usdcIn!==result.args.usdcIn || subscribed.args.usdfrMinted!==subscribed.args.usdcIn*10n**12n || subscribed.args.sharesMinted!==result.args.sharesSent+result.args.dustRetained || result.args.dustRetained>=bridge.shareDust)throw new Error("The primary mint receipt does not prove exact issuance and share conservation.");
    }
    returnGuid=hash(result.args.returnGuid);expected=result.args.sharesSent/10n**6n;
  }else{
    if(result.args.srcEid!==bridge.bscEid || !same(result.args.composeFrom,recipientWord(i.account)) || !same(result.args.token,asset.ethereumToken))throw new Error("The refund does not match the purchase.");
    returnGuid=hash(result.args.refundGuid);
  }
  const returnPool=delivered?b.adapter:asset.ethereumPool;
  const returnSent=compose.logs.filter(l=>same(l.address,returnPool) && !l.removed).map(l=>decode(l,STARGATE_ABI)).filter(l=>l?.eventName==="OFTSent" && l.args.guid===returnGuid && same(l.args.fromAddress,composer) && l.args.dstEid===bridge.bscEid);
  const send=returnSent[0];
  if(returnSent.length!==1 || send?.eventName!=="OFTSent" || send.args.amountReceivedLD<=0n || send.args.amountSentLD!==(result.eventName==="SharesDelivered"?result.args.sharesSent:result.args.amountLD) || (delivered && send.args.amountReceivedLD!==send.args.amountSentLD))throw new Error("The compose has no matching return-send receipt.");
  if(!delivered)expected=send.args.amountReceivedLD*bridge.sourceDust;
  const progress={...base,sourceGuid:guid,returnGuid,composeHash:compose.transactionHash,composeBlock:compose.blockNumber};
  const scan=range(i.bscCursor>source.blockNumber?i.bscCursor:source.blockNumber,BigInt(b.bscStartBlock),sh-19n);
  if(scan){
    const logs=await r.logs(bridge.bscChain,delivered?b.oft:asset.pool,...scan,returnGuid);
    for(const log of logs){
      const d=decode(log,STARGATE_ABI);
      if(log.removed || d?.eventName!=="OFTReceived" || d.args.guid!==returnGuid || d.args.srcEid!==bridge.ethereumEid || !same(d.args.toAddress,i.account))continue;
      if(d.args.amountReceivedLD<=0n || (expected!==undefined && d.args.amountReceivedLD!==expected))throw new Error("Destination credit differs from the return message.");
      const receipt=await r.receipt(bridge.bscChain,log.transactionHash);
      if(!receipt || receipt.status!=="success" || receipt.blockHash!==log.blockHash || receipt.blockNumber!==log.blockNumber || receipt.blockNumber>sh-19n)throw new Error("Destination credit is not canonical.");
      const inReceipt=receipt.logs.some(l=>{
        const credit=decode(l,STARGATE_ABI);
        return !l.removed && same(l.address,delivered?b.oft:asset.pool) && credit?.eventName==="OFTReceived" && credit.args.guid===returnGuid && credit.args.srcEid===bridge.ethereumEid && same(credit.args.toAddress,i.account) && credit.args.amountReceivedLD===d.args.amountReceivedLD;
      });
      if(!inReceipt)throw new Error("Destination receipt does not contain the proven credit.");
      return {phase:delivered?"received":"refunded",...progress,destinationHash:log.transactionHash,destinationBlock:receipt.blockNumber,amount:d.args.amountReceivedLD,asset:delivered?"sUSDfr":i.asset};
    }
    progress.bscCursor=scan[1]+1n;
  }
  return {phase:delivered?"return-pending":"refund-pending",...progress};
}
