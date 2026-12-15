import {keccak256} from "viem";
import {baseGetMethodNotAllowed,checkBridgeRouteRateLimit} from "@/lib/baseFeatures.server";
import {bridgeContext,BRIDGE_VIEW_ABI,MAINNET_VAULT_PROXY_CODE_HASH,address} from "@/lib/bscBridge";
import {BRIDGE_RESPONSE_HEADERS,bridgeClients,bridgeReader,type loadBscBridgeBase} from "@/lib/bscBuy.server";
import {loadBscReadAccess} from "@/lib/bscFeatures.server";
import {bridgeJson} from "@/lib/bscBuyQuote";
import {bscRouteGuard} from "@/lib/bscRouteGuard.server";

export const runtime="nodejs";
export const dynamic="force-dynamic";
export const maxDuration=30;
export async function GET(request:Request){
  let config:ReturnType<typeof loadBscBridgeBase>;
  try{config=loadBscReadAccess().config;}catch{return Response.json({ok:false,message:"BSC position reads are unavailable."},{status:503,headers:BRIDGE_RESPONSE_HEADERS});}
  const refused=bscRouteGuard(request);if(refused)return refused;
  const limited=checkBridgeRouteRateLimit(request,"bsc-position",60);if(limited)return limited;
  let owner:ReturnType<typeof address>;
  try{owner=address(new URL(request.url).searchParams.get("account"));}catch{return Response.json({ok:false,message:"Invalid position wallet."},{status:400,headers:BRIDGE_RESPONSE_HEADERS});}
  const signal=AbortSignal.any([request.signal,AbortSignal.timeout(15_000)]);
  try{
    const bridge=bridgeContext(config.bindings);
    const clients=bridgeClients(config,signal);const e=bridgeReader(clients.ethereum);const s=bridgeReader(clients.bsc);
    const [eh,sh]=await Promise.all([e.block(),s.block()]);
    const expectedVaultHash=config.bindings.profile?config.bindings.protocolCodeHashes?.vault:MAINNET_VAULT_PROXY_CODE_HASH;
    const [oftCode,vaultCode]=await Promise.all([s.code(config.bindings.oft,sh.number),e.code(bridge.vault,eh.number)]);
    if(!oftCode || oftCode==="0x" || keccak256(oftCode).toLowerCase()!==config.bindings.codeHashes.oft.toLowerCase())throw new Error("OFT identity changed");
    if(!vaultCode || vaultCode==="0x" || !expectedVaultHash || keccak256(vaultCode).toLowerCase()!==expectedVaultHash.toLowerCase())throw new Error("Vault identity changed");
    const balance=await s.read<bigint>(config.bindings.oft,BRIDGE_VIEW_ABI,"balanceOf",[owner],sh.number);
    const value=balance>0n?await e.read<bigint>(bridge.vault,BRIDGE_VIEW_ABI,"previewRedeem",[balance*10n**6n],eh.number):0n;
    const [ea,sa]=await Promise.all([e.block(eh.number),s.block(sh.number)]);if(ea.hash!==eh.hash || sa.hash!==sh.hash)throw new Error("Position block changed");
    const now=BigInt(Date.now());for(const h of [eh,sh])if(h.timestamp*1000n<now-90_000n || h.timestamp*1000n>now+15_000n)throw new Error("Stale position head");
    return new Response(bridgeJson({ok:true,account:owner,balance,value,ethereumBlock:eh,bscBlock:sh}),{headers:{...BRIDGE_RESPONSE_HEADERS,"content-type":"application/json"}});
  }catch{return Response.json({ok:false,message:"A fresh BSC position value could not be read."},{status:503,headers:BRIDGE_RESPONSE_HEADERS});}
}
export function POST():Response{return baseGetMethodNotAllowed();}
export function OPTIONS():Response{return baseGetMethodNotAllowed();}
export function PUT():Response{return baseGetMethodNotAllowed();}
export function PATCH():Response{return baseGetMethodNotAllowed();}
export function DELETE():Response{return baseGetMethodNotAllowed();}
