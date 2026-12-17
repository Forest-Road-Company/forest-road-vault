"use client";

import {TransactionReceiptNotFoundError,createPublicClient,custom,decodeFunctionData,decodeFunctionResult,toHex,type Address,type Hex} from "viem";
import {getBridgeNetwork} from './bscNetworks';
import {BRIDGE_VIEW_ABI,BSC_ASSETS,sourceAsset,STARGATE_ABI,hash} from "./bscBridge";
import {bridgeJson} from "./bscBuyQuote";
import {probeRpcAlignment,type RpcRequest} from "./rpcAlignment";
import type {BscWalletPort} from "./bscBuyWallet";
import {BSC_MAX_DRIFT_BLOCKS,walletChainId} from "./bscWrite";

export async function bridgeRequest(path:string,body?:unknown,signal?:AbortSignal):Promise<unknown>{
  const deadline=AbortSignal.timeout(28_000);
  const response=await fetch(path,{method:body===undefined?"GET":"POST",headers:body===undefined?undefined:{"content-type":"application/json"},body:body===undefined?undefined:bridgeJson(body),cache:"no-store",redirect:"error",signal:signal?AbortSignal.any([signal,deadline]):deadline});
  const reader=response.body?.getReader();if(!reader)throw new Error("The bridge service returned no response.");
  let text="";let size=0;const decoder=new TextDecoder();
  try{while(true){const x=await reader.read();if(x.done)break;size+=x.value.length;if(size>131_072)throw new Error("The bridge response was too large.");text+=decoder.decode(x.value,{stream:true});}text+=decoder.decode();}
  finally{await reader.cancel().catch(()=>undefined);reader.releaseLock();}
  const data=JSON.parse(text) as {message?:unknown;error?:unknown;revert?:unknown};
  if(!response.ok){
    const error=new Error(typeof data.message==="string"?data.message:typeof data.error==="string"?data.error:"The bridge service is unavailable.") as Error&{code?:number;data?:string};
    // A contract revert relayed by the read proxy: viem decodes `data` as the call's revert reason.
    if(typeof data.revert==="string"&&/^0x(?:[0-9a-fA-F]{2}){4,2048}$/.test(data.revert)){error.code=3;error.data=data.revert;}
    throw error;
  }
  return data;
}

export function bscReadClient(signal?:AbortSignal){
  return createPublicClient({chain:getBridgeNetwork().bsc,transport:custom({async request(args){
    const value=await bridgeRequest("/api/bsc/buy/read",{method:args.method,params:args.params??[]},signal) as {result?:unknown};
    if(!("result" in value))throw new Error("A BSC read returned no result.");
    return value.result;
  }},{retryCount:0})});
}

const BSC_READ_CHAIN_CACHE_TTL_MS=5*60_000;
let verifiedBscReadChain:{chainId:number;verifiedAt:number;expiresAt:number}|null=null;

/** Test helper: clears module-level verified BSC read chain cache. */
export function resetBscBuyClientCacheForTests():void{
  verifiedBscReadChain=null;
}

export async function readBscTokenBalance(account:Address,asset:keyof typeof BSC_ASSETS,signal?:AbortSignal):Promise<bigint>{
  const network=getBridgeNetwork(),client=bscReadClient(signal),token=sourceAsset(asset);
  const now=Date.now();
  if(
    !verifiedBscReadChain ||
    verifiedBscReadChain.chainId!==network.bscChainId ||
    now<verifiedBscReadChain.verifiedAt ||
    now>=verifiedBscReadChain.expiresAt
  ){
    const actual=await client.getChainId();
    if(actual!==network.bscChainId){
      verifiedBscReadChain=null;
      throw new Error("The source balance provider returned the wrong network.");
    }
    verifiedBscReadChain={chainId:network.bscChainId,verifiedAt:now,expiresAt:now+BSC_READ_CHAIN_CACHE_TTL_MS};
  }
  return client.readContract({address:token.token,abi:BRIDGE_VIEW_ABI,functionName:"balanceOf",args:[account]});
}

export type BscProvider={request:RpcRequest};
function bscErrorHasCode4902(err:unknown):boolean{
  let cur:unknown=err;
  for(let depth=0;depth<8 && cur && typeof cur==="object";depth++){
    const e=cur as {code?:unknown;cause?:unknown;error?:unknown;data?:{originalError?:unknown}};
    if(e.code===4902 || e.code==="4902")return true;
    cur=e.cause??e.error??e.data?.originalError;
  }
  return false;
}
export async function switchToBsc(provider:BscProvider){
  const network=getBridgeNetwork();
  const hexChainId=toHex(network.bscChainId);
  try{
    await provider.request({method:"wallet_switchEthereumChain",params:[{chainId:hexChainId}]});
  }catch(err){
    if(!network.testnet && bscErrorHasCode4902(err)){
      await provider.request({
        method:"wallet_addEthereumChain",
        params:[{
          chainId:hexChainId,
          chainName:"BNB Smart Chain",
          nativeCurrency:{name:"BNB",symbol:"BNB",decimals:18},
          rpcUrls:["https://bsc-dataseed.binance.org"],
          blockExplorerUrls:[network.bscExplorer],
        }],
      });
      try{await provider.request({method:"wallet_switchEthereumChain",params:[{chainId:hexChainId}]});}catch{/* Verify active chain below. */}
      if(walletChainId(await provider.request({method:"eth_chainId"}))!==BigInt(network.bscChainId)){
        throw new Error(`${network.bscLabel} was added to your wallet. Switch to ${network.bscLabel} (${network.bscChainId}) to continue.`);
      }
      return;
    }
    throw err;
  }
  if(walletChainId(await provider.request({method:"eth_chainId"}))!==BigInt(network.bscChainId))throw new Error(`The wallet did not switch to ${network.bscLabel}.`);
}

/** This wallet's transaction count on BNB Chain, through the site's read proxy (Corrovera BP-W2-01). */
export function bscNonceReader(account:Address,signal?:AbortSignal){
  const source=bscReadClient(signal);
  return {async nonce(tag:"latest"|"pending"):Promise<bigint>{
    const value=await source.request({method:"eth_getTransactionCount",params:[account,tag]} as never) as unknown;
    if(typeof value!=="string" || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/.test(value))throw new Error("The BNB Chain transaction count could not be read.");
    return BigInt(value);
  }};
}

export function bscWalletPort(provider:BscProvider,account:Address,asset:keyof typeof BSC_ASSETS):BscWalletPort {
  const network=getBridgeNetwork();
  const source=bscReadClient();
  const token=sourceAsset(asset);
  const assertAccountAndChain=async()=>{
      const [chain,accounts]=await Promise.all([provider.request({method:"eth_chainId"}),provider.request({method:"eth_accounts"})]);
      if(walletChainId(chain)!==BigInt(network.bscChainId))throw new Error(`Switch this wallet to ${network.bscLabel} before buying.`);
      if(!Array.isArray(accounts) || typeof accounts[0]!=="string" || accounts[0].toLowerCase()!==account.toLowerCase())throw new Error("The connected wallet account changed.");
      const code=await source.request({method:"eth_getCode",params:[account,"latest"]});
      if(typeof code!=="string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(code))throw new Error("The BSC wallet type could not be verified. No wallet request was opened.");
      if(code!=="0x")throw new Error("This BSC buy flow supports standard wallets. Smart-contract and delegated wallets need a separate transaction adapter; no wallet request was opened.");
  };
  const nonces=bscNonceReader(account);
  return {
    assertAccountAndChain,
    nonce:tag=>nonces.nonce(tag),
    async assertAligned(){
      const result=await probeRpcAlignment(source.request as RpcRequest,provider.request.bind(provider),{expectedChainId:network.bscChainId,requireExactTip:false,maxDriftBlocks:BSC_MAX_DRIFT_BLOCKS});
      if(!result.aligned)throw new Error(`BSC RPC check failed. ${result.message}`);
    },
    tokenBalance:()=>source.readContract({address:token.token,abi:BRIDGE_VIEW_ABI,functionName:"balanceOf",args:[account]}),
    nativeBalance:()=>source.getBalance({address:account}),
    allowance:()=>source.readContract({address:token.token,abi:BRIDGE_VIEW_ABI,functionName:"allowance",args:[account,token.pool]}),
    async simulate(to,data,value){
      const result=await source.call({account,to,data,value});
      if(to.toLowerCase()===token.token.toLowerCase()){
        if(!result.data || result.data==="0x" || decodeFunctionResult({abi:BRIDGE_VIEW_ABI,functionName:"approve",data:result.data})!==true)throw new Error("The token approval simulation did not confirm success.");
      }else if(to.toLowerCase()===token.pool.toLowerCase()){
        if(!result.data || result.data==="0x")throw new Error("The source send simulation returned no transfer receipt.");
        const call=decodeFunctionData({abi:STARGATE_ABI,data});
        const [,receipt]=decodeFunctionResult({abi:STARGATE_ABI,functionName:"send",data:result.data});
        if(call.functionName!=="send" || receipt.amountSentLD!==call.args[0].amountLD || receipt.amountReceivedLD<call.args[0].minAmountLD)throw new Error("The source send simulation did not confirm the intended transfer.");
      }else{
        throw new Error("This wallet adapter cannot simulate that target.");
      }
    },
    async send(to,data,value,beforeHandoff){
      await assertAccountAndChain();
      beforeHandoff();
      // Exactly one wallet method. viem's high-level sendTransaction can fall back to a second
      // wallet namespace after InvalidInput/InvalidParams; ambiguous broadcasts must stay unknown.
      return hash(await provider.request({method:"eth_sendTransaction",params:[{chainId:toHex(network.bscChainId),from:account,to,data,value:toHex(value)}]}));
    },
    async waitApproval(tx){
      // Poll reads only. Do not follow a guessed replacement or resubmit a transaction after timeout.
      class ApprovalIntegrityError extends Error {}
      const until=Date.now()+90_000;
      let consecutiveErrors=0;
      while(Date.now()<until){
        try{
          if(await source.getChainId()!==network.bscChainId)throw new ApprovalIntegrityError("The approval read network changed.");
          const receipt=await source.getTransactionReceipt({hash:tx});
          if(receipt.transactionHash.toLowerCase()!==tx.toLowerCase())throw new ApprovalIntegrityError("The approval receipt does not match the requested transaction.");
          const [head,block]=await Promise.all([source.getBlockNumber({cacheTime:0}),source.getBlock({blockNumber:receipt.blockNumber})]);
          if(block.number!==receipt.blockNumber)throw new ApprovalIntegrityError("The approval block number does not match its receipt.");
          consecutiveErrors=0;
          const sameBlockHash =
            typeof block.hash === "string" &&
            /^0x[0-9a-fA-F]{64}$/.test(block.hash) &&
            typeof receipt.blockHash === "string" &&
            /^0x[0-9a-fA-F]{64}$/.test(receipt.blockHash) &&
            block.hash.toLowerCase() === receipt.blockHash.toLowerCase();
          if(sameBlockHash && head>=receipt.blockNumber+19n && (receipt.status==="success" || receipt.status==="reverted"))return receipt.status==="success";
        }catch(error){
          if(error instanceof ApprovalIntegrityError)throw error;
          if(error instanceof TransactionReceiptNotFoundError){
            consecutiveErrors=0;
          }else{
            consecutiveErrors+=1;
            if(consecutiveErrors>=3)throw error;
            await new Promise(resolve=>setTimeout(resolve,400*consecutiveErrors));
            continue;
          }
        }
        await new Promise(resolve=>setTimeout(resolve,2_000));
      }
      throw new Error("The approval receipt remains unresolved. Keep tracking its hash before another buy.");
    },
  };
}

export async function verifyApprovalHash(tx:Hex,account:Address,asset:keyof typeof BSC_ASSETS,amount:bigint){
  const source=bscReadClient();const t=await source.getTransaction({hash:tx});const token=sourceAsset(asset);
  if(t.from.toLowerCase()!==account.toLowerCase() || t.to?.toLowerCase()!==token.token.toLowerCase() || t.value!==0n)throw new Error("This is not this wallet's token approval.");
  const call=decodeFunctionData({abi:BRIDGE_VIEW_ABI,data:t.input});
  if(call.functionName!=="approve" || call.args[0].toLowerCase()!==token.pool.toLowerCase() || ![0n,amount].includes(call.args[1]))throw new Error("This approval does not match the recorded purchase.");
}
export async function verifySourceHash(tx:Hex,account:Address,asset:keyof typeof BSC_ASSETS,data:Hex,value:bigint){
  const source=bscReadClient();const t=await source.getTransaction({hash:tx});
  if(t.from.toLowerCase()!==account.toLowerCase() || t.to?.toLowerCase()!==sourceAsset(asset).pool.toLowerCase() || t.input.toLowerCase()!==data.toLowerCase() || t.value!==value)throw new Error("This transaction does not match the saved BSC send. Keep the original intent and check its hash.");
}
