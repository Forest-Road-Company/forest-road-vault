/** Server-only read transport. Never imported by the wallet UI; no signing capability. */
import {createPublicClient, decodeFunctionResult, encodeFunctionData, http, type Abi, type Address} from "viem";
import {BRIDGE, sourceAsset, supportedBscAssets, bscBuyBuildEnabled, parseBindings, type BridgeBindings} from "./bscBridge";
import {bridgeNetworkFor} from './bscNetworks';
import {parsePrimaryPolicy,primaryMintBuildEnabled,type PrimaryMintPolicy} from './bscPrimaryPolicy';
import type {BridgeReader} from "./bscBuyQuote";
import {isPrivateOrReservedHost} from "./serverHostGuard.server";

export class BridgeUnavailable extends Error {}
/**
 * Tracking and recovery of saved transfers (owner decision W-D4 (1), Corrovera BP-W2-10, AE-W-03): the build switch, the
 * profile, the deployment and the read providers, but not the server switch BSC_BUY_ENABLED, which gates new quotes
 * only. So closing new purchases in an incident never strands a transfer already in flight. Do not turn the build switch
 * off while transfers are in flight.
 */
export function loadBscBuyTrackingConfig(env:Readonly<Record<string,string|undefined>>=process.env): {bindings:BridgeBindings;ethereumRpc:string;bscRpc:string} {
  const network = bridgeNetworkFor(env.NEXT_PUBLIC_BSC_BRIDGE_PROFILE);
  if(env.NEXT_PUBLIC_CROSS_CHAIN_BUY!=="true" || env.NEXT_PUBLIC_CHAIN_ID!==String(network.ethereumChainId)) throw new BridgeUnavailable("BSC transfer tracking is not enabled.");
  return loadBscBridgeBase(env);
}
export function loadBscBuyConfig(env:Readonly<Record<string,string|undefined>>=process.env): {bindings:BridgeBindings;ethereumRpc:string;bscRpc:string;primaryPolicy?:PrimaryMintPolicy} {
  const network = bridgeNetworkFor(env.NEXT_PUBLIC_BSC_BRIDGE_PROFILE);
  if(env.BSC_BUY_ENABLED!=="true" || env.NEXT_PUBLIC_CROSS_CHAIN_BUY!=="true" || env.NEXT_PUBLIC_CHAIN_ID!==String(network.ethereumChainId)) throw new BridgeUnavailable("BSC purchases are not enabled.");
  const base=loadBscBridgeBase(env);
  const primary=env.BSC_PRIMARY_MINT_ENABLED==="true"&&primaryMintBuildEnabled(env);
  let primaryPolicy:PrimaryMintPolicy|undefined;
  if(primary){
    // Fail closed ONLY on primary mint if BSC_PRIMARY_MINT_POLICY_JSON is unset or invalid,
    // never taking down secondary BSC Curve/Direct/Stake buys with 503.
    try{primaryPolicy=parsePrimaryPolicy(JSON.parse(env.BSC_PRIMARY_MINT_POLICY_JSON??"null"),env);}
    catch{primaryPolicy=undefined;}
  }
  return {...base,...(primaryPolicy?{primaryPolicy}:{})};
}

/** The live share bridge and both server-only read providers, shared by every BNB Chain feature.
 *  It enables nothing by itself: each feature checks its own switches before calling it. */
export function loadBscBridgeBase(env:Readonly<Record<string,string|undefined>>=process.env): {bindings:BridgeBindings;ethereumRpc:string;bscRpc:string} {
  const network = bridgeNetworkFor(env.NEXT_PUBLIC_BSC_BRIDGE_PROFILE);
  if(env.NEXT_PUBLIC_CHAIN_ID!==String(network.ethereumChainId)) throw new BridgeUnavailable("BSC features are not enabled.");
  const raw=env.BSC_BUY_DEPLOYMENT_JSON;
  if(!raw || raw.length>8192)throw new BridgeUnavailable("The BSC bridge deployment has not been configured.");
  const bindings=parseBindings(JSON.parse(raw),network);
  const rpc=(name:string)=>{
    const v=env[name]?.trim();if(!v)throw new BridgeUnavailable("A bridge read provider is not configured.");
    let u:URL;try{u=new URL(v);}catch{throw new BridgeUnavailable("A bridge read provider is invalid.");}
    const isLocal=env.NODE_ENV!=="production" && u.protocol==="http:" && ["localhost","127.0.0.1","[::1]"].includes(u.hostname);
    if(u.protocol!=="https:" && !isLocal)throw new BridgeUnavailable("A bridge read provider is invalid.");
    if(u.hostname.endsWith(".") || u.username!=="" || u.password!=="" || u.hash!=="")throw new BridgeUnavailable("A bridge read provider contains disallowed URL parts.");
    if(!isLocal && isPrivateOrReservedHost(u.hostname))throw new BridgeUnavailable("A bridge read provider must not target a private or metadata host.");
    return v;
  };
  return {bindings,ethereumRpc:rpc("BSC_BUY_ETHEREUM_RPC_URL"),bscRpc:rpc("BSC_BUY_BSC_RPC_URL")};
}

/** Bound headers AND body, without provider URLs or error bodies reaching app responses. */
export const bridgeFetch:typeof fetch=async (input,init)=>{
  const deadline=AbortSignal.timeout(8_000);
  const signal=init?.signal?AbortSignal.any([init.signal,deadline]):deadline;
  const response=await fetch(input,{...init,signal,redirect:"error",cache:"no-store"});
  if(!response.ok){await response.body?.cancel();throw new BridgeUnavailable("A bridge read provider is unavailable.");}
  const reader=response.body?.getReader();if(!reader)throw new BridgeUnavailable("A bridge read provider returned no body.");
  const chunks:Uint8Array[]=[];let size=0;
  try{
    while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>1_048_576)throw new BridgeUnavailable("A bridge read response exceeded its limit.");chunks.push(value);}
  }catch(error){await reader.cancel().catch(()=>undefined);throw error;}finally{reader.releaseLock();}
  const body=new Uint8Array(size);let offset=0;for(const chunk of chunks){body.set(chunk,offset);offset+=chunk.length;}
  return new Response(body,{status:response.status,headers:{"content-type":"application/json"}});
};

export function bridgeClients(config:ReturnType<typeof loadBscBuyConfig>,signal?:AbortSignal){
  const network=bridgeNetworkFor(config.bindings.profile);
  const transport=(url:string)=>http(url,{retryCount:0,timeout:8_000,fetchFn:(input,init)=>bridgeFetch(input,{...init,signal:signal?AbortSignal.any([signal,...(init?.signal?[init.signal]:[])]):init?.signal})});
  return {ethereum:createPublicClient({chain:network.ethereum,transport:transport(config.ethereumRpc)}),bsc:createPublicClient({chain:network.bsc,transport:transport(config.bscRpc)})};
}
const verifiedBscChainByUrl=new Set<string>();
const pendingBscChainChecks=new Map<string,Promise<void>>();

/** Verifies and caches upstream `eth_chainId` once per BSC RPC URL so mispointed providers fail closed. */
export async function ensureBscRpcChainId(config:ReturnType<typeof loadBscBridgeBase>,signal?:AbortSignal):Promise<void>{
  const network=bridgeNetworkFor(config.bindings.profile);
  const cacheKey=`${network.bscChainId}:${config.bscRpc}`;
  if(verifiedBscChainByUrl.has(cacheKey))return;
  if(signal?.aborted)throw signal.reason??new Error("aborted");
  let pending=pendingBscChainChecks.get(cacheKey);
  if(!pending){
    // Decouple shared chain-ID probe from any single caller's AbortSignal so one disconnect cannot poison siblings.
    pending=(async()=>{
      const actual=await bridgeClients(config,AbortSignal.timeout(8_000)).bsc.getChainId();
      if(actual!==network.bscChainId)throw new BridgeUnavailable("BNB Chain provider returned an unexpected chain ID.");
      verifiedBscChainByUrl.add(cacheKey);
    })().finally(()=>{pendingBscChainChecks.delete(cacheKey);});
    pending.catch(()=>{});
    pendingBscChainChecks.set(cacheKey,pending);
  }
  if(!signal){await pending;return;}
  await new Promise<void>((resolve,reject)=>{
    const onAbort=()=>reject(signal.reason??new Error("aborted"));
    if(signal.aborted){onAbort();return;}
    signal.addEventListener("abort",onAbort,{once:true});
    pending!.then(()=>{signal.removeEventListener("abort",onAbort);resolve();},(err)=>{signal.removeEventListener("abort",onAbort);reject(err);});
  });
}

export function bridgeReader(client:ReturnType<typeof bridgeClients>["ethereum"]|ReturnType<typeof bridgeClients>["bsc"]):BridgeReader {
  return {
    chainId:client.chain.id,
    async block(number){
      const [actual,block]=await Promise.all([client.getChainId(),client.getBlock(number===undefined?{blockTag:"latest"}:{blockNumber:number})]);
      if(actual!==client.chain.id || block.number===null || !block.hash || (number!==undefined && block.number!==number))throw new BridgeUnavailable("A bridge provider returned the wrong network or block.");
      return {number:block.number,hash:block.hash,timestamp:block.timestamp};
    },
    code:(at,block)=>client.getCode({address:at,blockNumber:block}),
    storage:(at,slot,block)=>client.getStorageAt({address:at,slot,blockNumber:block}),
    async read<T>(at:Address,abi:Abi,name:string,args:readonly unknown[],block:bigint):Promise<T>{
      const result=await client.call({to:at,data:encodeFunctionData({abi,functionName:name,args}),blockNumber:block});
      const fn=abi.find(item=>item.type==="function"&&item.name===name);
      if((!result.data || result.data==="0x")&&!(fn?.type==="function"&&fn.outputs.length===0))throw new BridgeUnavailable("A bridge contract returned no data.");
      return decodeFunctionResult({abi,functionName:name,data:result.data??"0x"}) as T;
    },
  };
}

/** Minimum mainnet BSC block accepted for explicit hex block tags (blocks pre-deployment archive CU scans). */
export const BSC_RPC_MIN_HISTORY_BLOCK=40_000_000n;

/** The browser needs only a small allowlist of public BSC read methods, never an arbitrary RPC relay. */
export function validateBscReadRequest(value:unknown,b:BridgeBindings,extraTargets:readonly Address[]=[]): {method:string;params:readonly unknown[]} {
  if(!value || typeof value!=="object" || Array.isArray(value))throw new Error("Invalid read request.");
  const v=value as {method?:unknown;params?:unknown};if(!Array.isArray(v.params))throw new Error("Invalid read parameters.");
  const p=v.params;
  if(v.method==="eth_chainId" && p.length===0)return {method:v.method,params:p};
  if(v.method==="eth_blockNumber" && p.length===0)return {method:v.method,params:p};
  if(["eth_getTransactionReceipt","eth_getTransactionByHash"].includes(String(v.method)) && p.length===1 && typeof p[0]==="string" && /^0x[0-9a-fA-F]{64}$/.test(p[0]))return {method:String(v.method),params:p};
  const minBlock=bridgeNetworkFor(b.profile).testnet?0n:BSC_RPC_MIN_HISTORY_BLOCK;
  const block=(x:unknown)=>{
    if(typeof x!=="string")return false;
    if(x==="latest")return true;
    if(!/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/.test(x))return false;
    try{return BigInt(x)>=minBlock;}catch{return false;}
  };
  if(v.method==="eth_getBlockByNumber" && p.length===2 && block(p[0]) && p[1]===false)return {method:v.method,params:p};
  if(v.method==="eth_getBlockByHash" && p.length===2 && typeof p[0]==="string" && /^0x[0-9a-fA-F]{64}$/.test(p[0]) && p[1]===false)return {method:v.method,params:p};
  if((v.method==="eth_getBalance" || v.method==="eth_getCode") && p.length===2 && typeof p[0]==="string" && /^0x[0-9a-fA-F]{40}$/.test(p[0]) && block(p[1]))return {method:v.method,params:p};
  // Corrovera BP-W2-01: a wallet's transaction count at a named tag only, for the guarded release of an open prompt.
  if(v.method==="eth_getTransactionCount" && p.length===2 && typeof p[0]==="string" && /^0x[0-9a-fA-F]{40}$/.test(p[0]) && (p[1]==="latest" || p[1]==="pending"))return {method:v.method,params:p};
  if(v.method==="eth_call" && p.length===2 && p[0] && typeof p[0]==="object" && block(p[1])){
    const call=p[0] as Record<string,unknown>;const allowed=[b.oft,...supportedBscAssets(bridgeNetworkFor(b.profile)).map(asset=>sourceAsset(asset,bridgeNetworkFor(b.profile))).flatMap(a=>[a.token,a.pool]),...extraTargets].map(a=>a.toLowerCase());
    const keys=Object.keys(call);
    if(keys.every(k=>["to","data","from","value"].includes(k)) && typeof call.to==="string" && allowed.includes(call.to.toLowerCase()) && typeof call.data==="string" && /^0x[0-9a-fA-F]{8,4096}$/.test(call.data) && (call.data.length-2)%2===0 && (call.value===undefined || (typeof call.value==="string" && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(call.value))) && (call.from===undefined || (typeof call.from==="string" && /^0x[0-9a-fA-F]{40}$/.test(call.from))))return {method:v.method,params:p};
  }
  throw new Error("This BSC read method is not available.");
}

export const BRIDGE_RESPONSE_HEADERS={"cache-control":"no-store, max-age=0","x-content-type-options":"nosniff"};
export async function readBridgeBody(request:Request):Promise<unknown>{
  const mediaType=request.headers.get("content-type")?.split(";",1)[0]?.trim().toLowerCase();
  if(mediaType!=="application/json")throw new Error("Use a JSON request.");
  if(Number(request.headers.get("content-length"))>16_384)throw new Error("Bridge request is too large.");
  const reader=request.body?.getReader();if(!reader)throw new Error("A bridge request body is required.");
  const decoder=new TextDecoder();let text="";let size=0;
  let expired=false;const timer=setTimeout(()=>{expired=true;void reader.cancel().catch(()=>undefined);},5000);
  try{while(true){const r=await reader.read();if(expired)throw new Error("Bridge request body timed out.");if(r.done)break;size+=r.value.length;if(size>16_384)throw new Error("Bridge request is too large.");text+=decoder.decode(r.value,{stream:true});}text+=decoder.decode();return JSON.parse(text);}
  finally{clearTimeout(timer);void reader.cancel().catch(()=>undefined);reader.releaseLock();}
}

// Exporting the build check here keeps route tests explicit; client code imports the pure module only.
export {bscBuyBuildEnabled,BRIDGE};
