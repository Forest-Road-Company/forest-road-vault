import type {BridgeChain} from "./bscNetworks";
import {TransactionReceiptNotFoundError,getAddress,toEventSelector,toHex,parseAbi,type Hex} from "viem";
import {bridgeContext,sourceAsset,COMPOSER_EVENTS,STARGATE_ABI,hash,recipientWord} from "./bscBridge";
import {bridgeClients,type loadBscBuyConfig} from "./bscBuy.server";
import {COMPOSE_ALERT_ABI,type BscStatusInput,type BscStatusReader,type BridgeLog} from "./bscBuyStatus";

export function statusReader(config:ReturnType<typeof loadBscBuyConfig>,input:BscStatusInput,signal?:AbortSignal):BscStatusReader{
  const bridge=bridgeContext(config.bindings);
  const effectiveSignal=signal?AbortSignal.any([signal,AbortSignal.timeout(25_000)]):AbortSignal.timeout(25_000);
  const clients=bridgeClients(config,effectiveSignal);
  const client=(chain:BridgeChain)=>{if(chain===bridge.ethereumChain)return clients.ethereum;if(chain===bridge.bscChain)return clients.bsc;throw new Error("Wrong bridge read network.");};
  return {
    async packetState(packet,confirmedHead){
      if(await clients.ethereum.getChainId()!==bridge.ethereumChain)throw new Error("Wrong destination verification network.");
      const abi=parseAbi([
        "function inboundPayloadHash(address receiver,uint32 srcEid,bytes32 sender,uint64 nonce) view returns (bytes32)",
        "function lazyInboundNonce(address receiver,uint32 srcEid,bytes32 sender) view returns (uint64)",
      ]);
      const [payload,nonce]=await Promise.all([
        clients.ethereum.readContract({address:bridge.endpoint,abi,functionName:"inboundPayloadHash",args:[packet.receiver,packet.srcEid,packet.sender,packet.nonce],blockNumber:confirmedHead}),
        clients.ethereum.readContract({address:bridge.endpoint,abi,functionName:"lazyInboundNonce",args:[packet.receiver,packet.srcEid,packet.sender],blockNumber:confirmedHead}),
      ]);
      if(BigInt(payload)!==0n)return "awaiting-receive";
      return nonce<packet.nonce?"awaiting-verification":"awaiting-compose";
    },
    async head(chain){const c=client(chain);if(await c.getChainId()!==chain)throw new Error("Wrong bridge read network.");const h=await c.getBlock({blockTag:"latest"});const now=BigInt(Date.now());if(h.number===null || h.timestamp*1000n<now-90_000n || h.timestamp*1000n>now+15_000n)throw new Error("Stale bridge status head.");return h.number;},
    async receipt(chain,tx){
      const c=client(chain);
      try{
        if(await c.getChainId()!==chain)throw new Error("Wrong bridge receipt network.");
        const receipt=await c.getTransactionReceipt({hash:tx});
        const block=await c.getBlock({blockNumber:receipt.blockNumber});
        if(block.number!==receipt.blockNumber)throw new Error("Wrong bridge receipt block number.");
        if(block.hash!==receipt.blockHash)return null;
        if(receipt.transactionHash.toLowerCase()!==tx.toLowerCase() || receipt.logs.some(l=>l.transactionHash!==receipt.transactionHash || l.blockHash!==receipt.blockHash || l.blockNumber!==receipt.blockNumber))throw new Error("Inconsistent bridge receipt.");
        return {status:receipt.status,transactionHash:receipt.transactionHash,blockNumber:receipt.blockNumber,blockHash:receipt.blockHash,logs:receipt.logs.map(l=>({address:l.address,data:l.data,topics:l.topics,transactionHash:l.transactionHash,blockNumber:l.blockNumber,blockHash:l.blockHash,removed:l.removed}))};
      }catch(error){if(error instanceof TransactionReceiptNotFoundError)return null;throw error;}
    },
    async transaction(tx){const t=await clients.bsc.getTransaction({hash:tx});return {from:t.from,to:t.to,input:t.input,value:t.value,blockHash:t.blockHash};},
    async logs(chain,at,from,to,guid,composeTarget){
      const composer=composeTarget??config.bindings.buyComposer;
      if(composer.toLowerCase()!==config.bindings.buyComposer.toLowerCase() && composer.toLowerCase()!==config.bindings.depositComposer.toLowerCase())throw new Error("Wrong compose target.");
      if(to<from || to-from>=2000n)throw new Error("Invalid bridge event range.");
      if(await client(chain).getChainId()!==chain)throw new Error("Wrong bridge event network.");
      const topics=at.toLowerCase()===bridge.endpoint.toLowerCase()
        ? [toEventSelector(COMPOSE_ALERT_ABI[0]),recipientWord(sourceAsset(input.asset).ethereumPool),recipientWord(composer)]
        : [chain===bridge.ethereumChain?COMPOSER_EVENTS.map(e=>toEventSelector(e)):toEventSelector(STARGATE_ABI.find(e=>e.type==="event" && e.name==="OFTReceived")!),guid];
      const rows=await client(chain).request({method:"eth_getLogs",params:[{address:at,fromBlock:toHex(from),toBlock:toHex(to),topics:topics as Hex[]}]});
      return rows.map((l):BridgeLog=>{
        if(!l.blockNumber || !l.blockHash || !l.transactionHash || !Array.isArray(l.topics) || l.topics.length===0 || !/^0x(?:[0-9a-fA-F]{2})*$/.test(l.data))throw new Error("Malformed bridge event.");
        const number=BigInt(l.blockNumber);if(number<from || number>to || l.address.toLowerCase()!==at.toLowerCase())throw new Error("Bridge event is outside the requested range.");
        return {address:getAddress(l.address),data:l.data,topics:l.topics.map(hash),transactionHash:hash(l.transactionHash),blockHash:hash(l.blockHash),blockNumber:number,removed:l.removed};
      });
    },
  };
}
