/** Server-only read transport. Never imported by the wallet UI; no signing capability. */
import {createPublicClient, decodeAbiParameters, decodeFunctionData, decodeFunctionResult, encodeFunctionData, http, parseAbi, toFunctionSelector, zeroAddress, type Abi, type Address, type Hex} from "viem";
import {BRIDGE, executorOptions, recipientWord, sourceAmountStep, sourceAsset, supportedBscAssets, bscBuyBuildEnabled, parseBindings, type BridgeBindings} from "./bscBridge";
import {bridgeNetworkFor} from './bscNetworks';
import {BSC_MORPHO} from "./bscMorphoMarket";
import {isRedeemPayload} from "./bscRedeem";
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
const verifiedBridgeChainByUrl=new Set<string>();
const MAX_BRIDGE_CODE_CACHE=256;
const BRIDGE_CODE_CACHE_TTL_MS=5*60_000;
const cachedBridgeContractCode=new Map<string,{code:Hex;expiresAt:number}>();

/** Test helper: clears module-level verified chainId and immutable contract code caches. */
export function resetBscReaderCacheForTests():void{
  verifiedBscChainByUrl.clear();
  pendingBscChainChecks.clear();
  verifiedBridgeChainByUrl.clear();
  cachedBridgeContractCode.clear();
}

function bridgeClientUrl(client:{transport?:{url?:unknown}}):string|null{
  const u=client.transport?.url;
  return typeof u==="string"&&u.length>0?u:null;
}

function getBoundedBridgeCode(key:string,now=Date.now()):Hex|undefined{
  const entry=cachedBridgeContractCode.get(key);
  if(!entry)return undefined;
  if(now>=entry.expiresAt){cachedBridgeContractCode.delete(key);return undefined;}
  return entry.code;
}

function setBoundedBridgeCode(key:string,code:Hex,now=Date.now()):void{
  cachedBridgeContractCode.delete(key);
  if(cachedBridgeContractCode.size>=MAX_BRIDGE_CODE_CACHE){
    const oldest=cachedBridgeContractCode.keys().next().value;
    if(oldest!==undefined)cachedBridgeContractCode.delete(oldest);
  }
  cachedBridgeContractCode.set(key,{code,expiresAt:now+BRIDGE_CODE_CACHE_TTL_MS});
}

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
      verifiedBridgeChainByUrl.add(cacheKey);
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

/** Verifies and caches upstream `eth_chainId` once per `(chainId, rpcUrl)` so mispointed providers fail closed. */
export async function ensureBridgeClientChainId(
  client:{getChainId:()=>Promise<number>;transport?:{url?:unknown}},
  expectedChainId:number,
  mismatchMessage:string,
):Promise<void>{
  const rpcUrl=bridgeClientUrl(client);
  const cacheKey=rpcUrl?`${expectedChainId}:${rpcUrl}`:null;
  if(cacheKey&&verifiedBridgeChainByUrl.has(cacheKey))return;
  const actual=await client.getChainId();
  if(actual!==expectedChainId)throw new Error(mismatchMessage);
  if(cacheKey)verifiedBridgeChainByUrl.add(cacheKey);
}

export function bridgeReader(client:ReturnType<typeof bridgeClients>["ethereum"]|ReturnType<typeof bridgeClients>["bsc"]):BridgeReader {
  const rpcUrl=bridgeClientUrl(client as {transport?:{url?:unknown}});
  const chainCacheKey=rpcUrl?`${client.chain.id}:${rpcUrl}`:null;
  const verifyChainId=async():Promise<number>=>{
    if(chainCacheKey&&verifiedBridgeChainByUrl.has(chainCacheKey))return client.chain.id;
    const actual=await client.getChainId();
    if(actual===client.chain.id&&chainCacheKey)verifiedBridgeChainByUrl.add(chainCacheKey);
    return actual;
  };
  return {
    chainId:client.chain.id,
    async block(number){
      const [actual,block]=await Promise.all([verifyChainId(),client.getBlock(number===undefined?{blockTag:"latest"}:{blockNumber:number})]);
      if(actual!==client.chain.id || block.number===null || !block.hash || (number!==undefined && block.number!==number))throw new BridgeUnavailable("A bridge provider returned the wrong network or block.");
      return {number:block.number,hash:block.hash,timestamp:block.timestamp};
    },
    async code(at,block,options){
      const codeKey=rpcUrl?`${client.chain.id}:${rpcUrl}:${at.toLowerCase()}`:null;
      if(codeKey&&!options?.skipCache){
        const cached=getBoundedBridgeCode(codeKey);
        if(cached!==undefined)return cached;
      }
      const result=await client.getCode({address:at,blockNumber:block});
      // Only cache non-empty deployed contract runtime code with a bounded TTL; never cache
      // user account probes (skipCache), "0x" EOAs, or revocable EIP-7702 delegation designators.
      if(codeKey&&!options?.skipCache&&result&&result!=="0x"&&!/^0xef0100/i.test(result))setBoundedBridgeCode(codeKey,result);
      return result;
    },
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
export const BSC_READ_MIN_CALL_GAS=21_000n;
export const BSC_READ_MAX_CALL_GAS=5_000_000n;
export const BSC_READ_MAX_SEND_NATIVE_FEE_WEI=500_000_000_000_000_000n;
const BSC_READ_MAX_COMPOSE_ETH_VALUE_WEI=50_000_000_000_000_000n;
const BSC_READ_DEFAULT_CALL_GAS_HEX=`0x${BSC_READ_MAX_CALL_GAS.toString(16)}`;
const BSC_EXECUTOR_OPTIONS_RE=/^0x000301001101[0-9a-fA-F]{32}010023030000[0-9a-fA-F]{32}([0-9a-fA-F]{32})$/;

function bscSelectorSet(signatures:readonly string[]): ReadonlySet<string> {
  return new Set(signatures.map(sig=>toFunctionSelector(sig).toLowerCase()));
}

const SELECTOR_APPROVE=toFunctionSelector("approve(address,uint256)").toLowerCase();
const SELECTOR_SEND=toFunctionSelector("send((uint32,bytes32,uint256,uint256,bytes,bytes,bytes),(uint256,uint256),address)").toLowerCase();
const SELECTOR_EXCHANGE_4=toFunctionSelector("exchange(int128,int128,uint256,uint256)").toLowerCase();
const SELECTOR_EXCHANGE_5=toFunctionSelector("exchange(int128,int128,uint256,uint256,address)").toLowerCase();
const SELECTOR_MORPHO_SUPPLY=toFunctionSelector("supply((address,address,address,address,uint256),uint256,uint256,address,bytes)").toLowerCase();
const SELECTOR_MORPHO_WITHDRAW=toFunctionSelector("withdraw((address,address,address,address,uint256),uint256,uint256,address,address)").toLowerCase();
const SELECTOR_MORPHO_SUPPLY_COLLATERAL=toFunctionSelector("supplyCollateral((address,address,address,address,uint256),uint256,address,bytes)").toLowerCase();
const SELECTOR_MORPHO_BORROW=toFunctionSelector("borrow((address,address,address,address,uint256),uint256,uint256,address,address)").toLowerCase();
const SELECTOR_MORPHO_REPAY=toFunctionSelector("repay((address,address,address,address,uint256),uint256,uint256,address,bytes)").toLowerCase();
const SELECTOR_MORPHO_WITHDRAW_COLLATERAL=toFunctionSelector("withdrawCollateral((address,address,address,address,uint256),uint256,address,address)").toLowerCase();

const BSC_WRITE_SIMULATION_SELECTORS=new Set<string>([
  SELECTOR_APPROVE,SELECTOR_SEND,SELECTOR_EXCHANGE_4,SELECTOR_EXCHANGE_5,
  SELECTOR_MORPHO_SUPPLY,SELECTOR_MORPHO_WITHDRAW,SELECTOR_MORPHO_SUPPLY_COLLATERAL,
  SELECTOR_MORPHO_BORROW,SELECTOR_MORPHO_REPAY,SELECTOR_MORPHO_WITHDRAW_COLLATERAL,
]);

const BSC_SIM_DECODE_ABI=parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function send((uint32 dstEid, bytes32 to, uint256 amountLD, uint256 minAmountLD, bytes extraOptions, bytes composeMsg, bytes oftCmd) sendParam, (uint256 nativeFee, uint256 lzTokenFee) fee, address refundAddress) payable",
  "function supply((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, uint256 assets, uint256 shares, address onBehalf, bytes data) returns (uint256, uint256)",
  "function withdraw((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, uint256 assets, uint256 shares, address onBehalf, address receiver) returns (uint256, uint256)",
  "function supplyCollateral((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, uint256 assets, address onBehalf, bytes data)",
  "function borrow((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, uint256 assets, uint256 shares, address onBehalf, address receiver) returns (uint256, uint256)",
  "function repay((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, uint256 assets, uint256 shares, address onBehalf, bytes data) returns (uint256, uint256)",
  "function withdrawCollateral((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, uint256 assets, address onBehalf, address receiver)",
]);

/**
 * Per-role 4-byte function selector allowlists for `POST /api/bsc/buy/read` (parity with Base `CRV-WEB-06`).
 * Strictly blocks Morpho Blue `flashLoan` and `liquidate`, and requires empty callback bytes (`0x`) plus exact
 * pinned market parameters on Morpho write simulations so allowlisted contracts cannot invoke `call.from` callbacks.
 */
export const BSC_READ_SELECTORS={
  token:bscSelectorSet(["balanceOf(address)","allowance(address,address)","decimals()","approve(address,uint256)"]),
  oft:bscSelectorSet([
    "balanceOf(address)","allowance(address,address)","decimals()","approve(address,uint256)",
    "enforcedOptions(uint32,uint16)","paused()","isBlocked(address)",
  ]),
  oftRedeem:bscSelectorSet([
    "balanceOf(address)","allowance(address,address)","decimals()","approve(address,uint256)",
    "enforcedOptions(uint32,uint16)","paused()","isBlocked(address)",
    "send((uint32,bytes32,uint256,uint256,bytes,bytes,bytes),(uint256,uint256),address)",
  ]),
  stargatePool:bscSelectorSet([
    "send((uint32,bytes32,uint256,uint256,bytes,bytes,bytes),(uint256,uint256),address)",
    "quoteOFT((uint32,bytes32,uint256,uint256,bytes,bytes,bytes))",
    "quoteSend((uint32,bytes32,uint256,uint256,bytes,bytes,bytes),bool)",
  ]),
  curvePool:bscSelectorSet([
    "exchange(int128,int128,uint256,uint256,address)","exchange(int128,int128,uint256,uint256)",
    "get_dy(int128,int128,uint256)","balances(uint256)","coins(uint256)","stored_rates()",
  ]),
  curveAdapter:bscSelectorSet(["rateStatus()","getRate()","feed()","maxStaleness()","rate()"]),
  morphoBlue:bscSelectorSet([
    "idToMarketParams(bytes32)","market(bytes32)","position(bytes32,address)",
    "supply((address,address,address,address,uint256),uint256,uint256,address,bytes)",
    "withdraw((address,address,address,address,uint256),uint256,uint256,address,address)",
    "supplyCollateral((address,address,address,address,uint256),uint256,address,bytes)",
    "borrow((address,address,address,address,uint256),uint256,uint256,address,address)",
    "repay((address,address,address,address,uint256),uint256,uint256,address,bytes)",
    "withdrawCollateral((address,address,address,address,uint256),uint256,address,address)",
  ]),
  irm:bscSelectorSet(["borrowRateView((address,address,address,address,uint256),(uint128,uint128,uint128,uint128,uint128,uint128))"]),
  oracle:bscSelectorSet(["price()","feed()","collateralToken()","loanToken()","loanDecimals()","priceScale()","maxStaleness()"]),
  rateFeed:bscSelectorSet(["latestRate()","guardianFrozen()"]),
} as const;

export type BscReadValidationContext={
  selectorsByTarget?:ReadonlyMap<string,ReadonlySet<string>>;
  approveSpenders?:ReadonlySet<string>;
  morphoOracle?:Address;
  redeemComposer?:Address;
};

/** The browser needs only a small allowlist of public BSC read methods and bounded pre-sign simulations, never an arbitrary RPC relay. */
export function validateBscReadRequest(value:unknown,b:BridgeBindings,extraTargets:readonly Address[]=[],context?:BscReadValidationContext): {method:string;params:readonly unknown[]} {
  if(!value || typeof value!=="object" || Array.isArray(value))throw new Error("Invalid read request.");
  const v=value as {method?:unknown;params?:unknown};if(!Array.isArray(v.params))throw new Error("Invalid read parameters.");
  const p=v.params;
  if(v.method==="eth_chainId" && p.length===0)return {method:v.method,params:p};
  if(v.method==="eth_blockNumber" && p.length===0)return {method:v.method,params:p};
  if(["eth_getTransactionReceipt","eth_getTransactionByHash"].includes(String(v.method)) && p.length===1 && typeof p[0]==="string" && /^0x[0-9a-fA-F]{64}$/.test(p[0]))return {method:String(v.method),params:p};
  const network=bridgeNetworkFor(b.profile);
  const minBlock=network.testnet?0n:BSC_RPC_MIN_HISTORY_BLOCK;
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
  if(v.method==="eth_call" && p.length===2 && p[0] && typeof p[0]==="object" && !Array.isArray(p[0]) && block(p[1])){
    const call=p[0] as Record<string,unknown>;
    const assets=supportedBscAssets(network).map(asset=>sourceAsset(asset,network));
    const selectorMap=new Map<string,ReadonlySet<string>>();
    selectorMap.set(b.oft.toLowerCase(),BSC_READ_SELECTORS.oft);
    for(const a of assets){
      selectorMap.set(a.token.toLowerCase(),BSC_READ_SELECTORS.token);
      selectorMap.set(a.pool.toLowerCase(),BSC_READ_SELECTORS.stargatePool);
    }
    if(context?.selectorsByTarget){
      for(const [addr,sels] of context.selectorsByTarget)selectorMap.set(addr.toLowerCase(),sels);
    }
    const allowed=new Set<string>([b.oft,...assets.flatMap(a=>[a.token,a.pool]),...extraTargets].map(a=>a.toLowerCase()));
    const keys=Object.keys(call);
    const toLower=typeof call.to==="string"?call.to.toLowerCase():"";
    const valueOk=call.value===undefined || (typeof call.value==="string" && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(call.value));
    const valueHex=typeof call.value==="string"?call.value:undefined;
    if(
      keys.every(k=>["to","data","from","value","gas"].includes(k)) &&
      typeof call.to==="string" &&
      allowed.has(toLower) &&
      typeof call.data==="string" &&
      /^0x[0-9a-fA-F]{8,4096}$/.test(call.data) &&
      (call.data.length-2)%2===0 &&
      valueOk &&
      (call.from===undefined || (typeof call.from==="string" && /^0x[0-9a-fA-F]{40}$/.test(call.from))) &&
      (call.gas===undefined || (typeof call.gas==="string" && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/.test(call.gas) && BigInt(call.gas)>=BSC_READ_MIN_CALL_GAS && BigInt(call.gas)<=BSC_READ_MAX_CALL_GAS))
    ){
      const selector=call.data.slice(0,10).toLowerCase();
      const targetSelectors=selectorMap.get(toLower);
      if(!targetSelectors || !targetSelectors.has(selector)){
        throw new Error("This BSC call selector is not available.");
      }
      if(BSC_WRITE_SIMULATION_SELECTORS.has(selector) && p[1]!=="latest"){
        throw new Error("BSC write simulations require latest block tag.");
      }
      const valueWei=valueHex!==undefined?BigInt(valueHex):0n;
      if(selector!==SELECTOR_SEND && valueWei!==0n){
        throw new Error("Non-zero BNB value is only allowed on bridge send simulations.");
      }
      if(selector===SELECTOR_APPROVE){
        let decoded:ReturnType<typeof decodeFunctionData<typeof BSC_SIM_DECODE_ABI>>;
        try{decoded=decodeFunctionData({abi:BSC_SIM_DECODE_ABI,data:call.data as Hex});}
        catch{throw new Error("Malformed BSC approve simulation calldata.");}
        if(decoded.functionName!=="approve")throw new Error("Malformed BSC approve simulation calldata.");
        const spender=decoded.args[0].toLowerCase();
        const spenders=new Set<string>(assets.map(a=>a.pool.toLowerCase()));
        if(context?.approveSpenders)for(const s of context.approveSpenders)spenders.add(s.toLowerCase());
        if(!spenders.has(spender))throw new Error("BSC approve simulation spender is not allowlisted.");
      }else if(selector===SELECTOR_SEND){
        // Mirror Base CRV-FC2-02: pin every send(...) simulation to a non-zero EOA sender (verified via
        // eth_getCode in /api/bsc/buy/read), refundAddress === call.from, exact fee match, dust-aligned
        // positive amountLD, and reviewed composer target + payload so EndpointV2 refund cannot call arbitrary code.
        if(typeof call.from!=="string" || call.from.toLowerCase()===zeroAddress || valueHex===undefined){
          throw new Error("BSC send simulation requires a non-zero sender and native fee value.");
        }
        let decoded:ReturnType<typeof decodeFunctionData<typeof BSC_SIM_DECODE_ABI>>;
        try{decoded=decodeFunctionData({abi:BSC_SIM_DECODE_ABI,data:call.data as Hex});}
        catch{throw new Error("Malformed BSC send simulation calldata.");}
        if(decoded.functionName!=="send")throw new Error("Malformed BSC send simulation calldata.");
        const [sendParam,fee,refundAddress]=decoded.args;
        if(
          refundAddress.toLowerCase()!==call.from.toLowerCase() ||
          sendParam.dstEid!==network.ethereumEid ||
          fee.lzTokenFee!==0n ||
          fee.nativeFee<=0n ||
          fee.nativeFee>BSC_READ_MAX_SEND_NATIVE_FEE_WEI ||
          valueWei!==fee.nativeFee ||
          sendParam.oftCmd.toLowerCase()!=="0x" ||
          sendParam.amountLD<=0n
        ){
          throw new Error("BSC bridge send simulation failed strict parameter validation.");
        }
        if(toLower===b.oft.toLowerCase()){
          if(!context?.redeemComposer)throw new Error("BSC redeem send simulation is not configured.");
          if(
            sendParam.to.toLowerCase()!==recipientWord(context.redeemComposer).toLowerCase() ||
            sendParam.amountLD%BRIDGE.sourceDust!==0n ||
            sendParam.minAmountLD!==sendParam.amountLD ||
            sendParam.extraOptions.toLowerCase()!=="0x" ||
            !isRedeemPayload(sendParam.composeMsg)
          ){
            throw new Error("BSC OFT send simulation failed strict redeem parameter validation.");
          }
        }else{
          const matchedAssetName=supportedBscAssets(network).find(name=>sourceAsset(name,network).pool.toLowerCase()===toLower);
          if(!matchedAssetName)throw new Error("BSC bridge send target is not an allowlisted pool.");
          const step=sourceAmountStep(matchedAssetName,network);
          const optMatch=BSC_EXECUTOR_OPTIONS_RE.exec(sendParam.extraOptions);
          if(!optMatch)throw new Error("BSC bridge send simulation extraOptions are invalid.");
          const composeNativeEth=BigInt(`0x${optMatch[1]}`);
          if(
            sendParam.amountLD%step!==0n ||
            sendParam.minAmountLD<=0n ||
            sendParam.minAmountLD%step!==0n ||
            sendParam.minAmountLD<(sendParam.amountLD*9_700n)/10_000n ||
            sendParam.minAmountLD>(sendParam.amountLD*10_200n)/10_000n ||
            composeNativeEth<=0n ||
            composeNativeEth>BSC_READ_MAX_COMPOSE_ETH_VALUE_WEI ||
            sendParam.extraOptions.toLowerCase()!==executorOptions(composeNativeEth).toLowerCase()
          ){
            throw new Error("BSC bridge send simulation bounds are invalid.");
          }
          const senderWord=recipientWord(call.from as Address).toLowerCase();
          const toWord=sendParam.to.toLowerCase();
          if(toWord===recipientWord(b.buyComposer).toLowerCase()){
            if(sendParam.composeMsg.length!==2+96*2)throw new Error("Invalid BSC buy compose payload.");
            const [routeId,recipient,minShares]=decodeAbiParameters([{type:"uint256"},{type:"bytes32"},{type:"uint256"}],sendParam.composeMsg);
            if((routeId!==BigInt(b.directRouteId) && routeId!==BigInt(b.stakeRouteId)) || recipient.toLowerCase()!==senderWord || minShares<=0n){
              throw new Error("BSC buy compose payload failed validation.");
            }
          }else if(toWord===recipientWord(b.depositComposer).toLowerCase()){
            if(sendParam.composeMsg.length!==2+96*2)throw new Error("Invalid BSC deposit compose payload.");
            const [recipient,minShares,minUsdcOut]=decodeAbiParameters([{type:"bytes32"},{type:"uint256"},{type:"uint256"}],sendParam.composeMsg);
            if(recipient.toLowerCase()!==senderWord || minShares<=0n || minUsdcOut<=0n){
              throw new Error("BSC deposit compose payload failed validation.");
            }
          }else{
            throw new Error("BSC bridge send simulation must target the reviewed Ethereum composer.");
          }
        }
      }else if(toLower===BSC_MORPHO.address.toLowerCase() && BSC_WRITE_SIMULATION_SELECTORS.has(selector)){
        if(!context?.morphoOracle)throw new Error("BSC Morpho simulation target is not configured.");
        let decoded:ReturnType<typeof decodeFunctionData<typeof BSC_SIM_DECODE_ABI>>;
        try{decoded=decodeFunctionData({abi:BSC_SIM_DECODE_ABI,data:call.data as Hex});}
        catch{throw new Error("Malformed BSC Morpho simulation calldata.");}
        const mp=decoded.args[0] as {loanToken:Address;collateralToken:Address;oracle:Address;irm:Address;lltv:bigint};
        if(
          mp.loanToken.toLowerCase()!==BSC_MORPHO.loanToken.toLowerCase() ||
          mp.collateralToken.toLowerCase()!==BSC_MORPHO.collateralToken.toLowerCase() ||
          mp.oracle.toLowerCase()!==context.morphoOracle.toLowerCase() ||
          mp.irm.toLowerCase()!==BSC_MORPHO.irm.toLowerCase() ||
          mp.lltv!==BSC_MORPHO.lltv
        ){
          throw new Error("BSC Morpho simulation must target the pinned sUSDfr/USDT market.");
        }
        // Strictly block Morpho Blue flash/supply/repay callback data (empty "0x" only).
        if(decoded.functionName==="supply" || decoded.functionName==="repay"){
          if(decoded.args[4]!=="0x")throw new Error("BSC Morpho callback data is not permitted.");
        }else if(decoded.functionName==="supplyCollateral"){
          if(decoded.args[3]!=="0x")throw new Error("BSC Morpho callback data is not permitted.");
        }
      }
      const normalizedCall:Record<string,string>={
        to:call.to,
        data:call.data,
        ...(typeof call.from==="string"?{from:call.from}:{}),
        ...(valueHex!==undefined?{value:valueHex}:{}),
        gas:typeof call.gas==="string"?call.gas:BSC_READ_DEFAULT_CALL_GAS_HEX,
      };
      return {method:v.method,params:[normalizedCall,p[1]]};
    }
  }
  throw new Error("This BSC read method is not available.");
}

/** Returns `call.from` when a validated `/api/bsc/buy/read` request simulates `send(...)`, requiring an EOA check. */
export function extractBscSendSimulationFrom(read:{method:string;params:readonly unknown[]}): Address | null {
  if(read.method!=="eth_call")return null;
  const call=read.params[0] as Record<string,unknown>|undefined;
  if(!call || typeof call.data!=="string" || typeof call.from!=="string")return null;
  if(call.data.slice(0,10).toLowerCase()===SELECTOR_SEND)return call.from as Address;
  return null;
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
