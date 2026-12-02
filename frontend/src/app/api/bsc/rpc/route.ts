import {checkBridgeRouteRateLimit} from "@/lib/baseFeatures.server";
import {BRIDGE_RESPONSE_HEADERS,BSC_RPC_MIN_HISTORY_BLOCK,bridgeClients,ensureBscRpcChainId,readBridgeBody} from "@/lib/bscBuy.server";
import {loadBscReadAccess} from "@/lib/bscFeatures.server";
import {bridgeNetworkFor} from "@/lib/bscNetworks";
import {bscRouteGuard} from "@/lib/bscRouteGuard.server";
import {validateBscWalletRpc,type BscWalletRpcId} from "@/lib/bscWalletRpc.server";
import {rpcProxyMethodNotAllowed} from "@/lib/rpcProxy.server";

export const runtime="nodejs";
export const dynamic="force-dynamic";
export const maxDuration=30;

/**
 * The read RPC a WalletConnect session uses for BNB Chain (owner decision W-D6 (a), Corrovera BP-W3-01). Built into
 * every build, it answers 503 unless a BNB Chain feature is enabled, and serves whichever profile is configured (chain
 * 56, or 97 under the testnet profile). Only the two methods of `validateBscWalletRpc`; provider text and URLs never
 * leave the server. If this URL ever changes, change `WALLETCONNECT_STORAGE_PREFIX` with it (`src/lib/wagmi.ts`).
 */
const HEADERS={...BRIDGE_RESPONSE_HEADERS,"content-type":"application/json"};
const reply=(id:BscWalletRpcId,body:{result:unknown}|{error:{code:number;message:string}},status=200)=>new Response(JSON.stringify({jsonrpc:"2.0",id,...body}),{status,headers:HEADERS});

export async function POST(request:Request){
  let access:ReturnType<typeof loadBscReadAccess>;
  try{access=loadBscReadAccess();}catch{return Response.json({error:"BNB Chain reads are unavailable."},{status:503,headers:BRIDGE_RESPONSE_HEADERS});}
  const refused=bscRouteGuard(request);if(refused)return refused;
  const limited=checkBridgeRouteRateLimit(request,"bsc-rpc",120);if(limited)return limited;
  let body:unknown;
  try{body=await readBridgeBody(request);}catch{return reply(null,{error:{code:-32700,message:"Parse error."}},400);}
  const minBlock=bridgeNetworkFor(access.config.bindings.profile).testnet?0n:BSC_RPC_MIN_HISTORY_BLOCK;
  const call=validateBscWalletRpc(body,minBlock);
  if("error" in call)return reply(call.id,{error:call.error});
  const signal=AbortSignal.any([request.signal,AbortSignal.timeout(25_000)]);
  try{
    await ensureBscRpcChainId(access.config,signal);
    const result=await bridgeClients(access.config,signal).bsc.request({method:call.method,params:call.params} as never);
    return reply(call.id,{result});
  }catch{
    return reply(call.id,{error:{code:-32603,message:"BNB Chain read unavailable."}},502);
  }
}

export function GET():Response{return rpcProxyMethodNotAllowed();}
export function HEAD():Response{return rpcProxyMethodNotAllowed();}
export function OPTIONS():Response{return rpcProxyMethodNotAllowed();}
export function PUT():Response{return rpcProxyMethodNotAllowed();}
export function PATCH():Response{return rpcProxyMethodNotAllowed();}
export function DELETE():Response{return rpcProxyMethodNotAllowed();}
