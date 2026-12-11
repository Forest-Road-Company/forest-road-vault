import {basePostMethodNotAllowed,checkBridgeRouteRateLimit} from "@/lib/baseFeatures.server";
import {BRIDGE_RESPONSE_HEADERS,bridgeClients,ensureBscRpcChainId,extractBscSendSimulationFrom,readBridgeBody,validateBscReadRequest} from "@/lib/bscBuy.server";
import {loadBscReadAccess} from "@/lib/bscFeatures.server";
import {revertDataOf} from "@/lib/bscRevert";
import {bscRouteGuard} from "@/lib/bscRouteGuard.server";

export const runtime="nodejs";
export const dynamic="force-dynamic";
export const maxDuration=30;
export async function POST(request:Request){
  let access:ReturnType<typeof loadBscReadAccess>;
  try{access=loadBscReadAccess();}catch{return Response.json({error:"BSC reads are unavailable."},{status:503,headers:BRIDGE_RESPONSE_HEADERS});}
  const refused=bscRouteGuard(request);if(refused)return refused;
  const limited=checkBridgeRouteRateLimit(request,"bsc-read",120);if(limited)return limited;
  let read:ReturnType<typeof validateBscReadRequest>;
  try{read=validateBscReadRequest(await readBridgeBody(request),access.config.bindings,access.targets,access.readContext);}catch{return Response.json({error:"Invalid BSC read request."},{status:400,headers:BRIDGE_RESPONSE_HEADERS});}
  const signal=AbortSignal.any([request.signal,AbortSignal.timeout(25_000)]);
  try{
    await ensureBscRpcChainId(access.config,signal);
    const bsc=bridgeClients(access.config,signal).bsc;
    // Mirror Base CRV-FC2-02: verify pure EOA (empty bytecode) before simulating any LayerZero/Stargate
    // send(...) so EndpointV2 excess-BNB refunds can never invoke arbitrary BSC contract bytecode.
    const sendFrom=extractBscSendSimulationFrom(read);
    if(sendFrom){
      const code:unknown=await bsc.request({method:"eth_getCode",params:[sendFrom,"latest"]} as never);
      if(typeof code!=="string" || code.toLowerCase()!=="0x"){
        return Response.json({error:"BSC send simulation requires an EOA sender."},{status:400,headers:BRIDGE_RESPONSE_HEADERS});
      }
    }
    const result=await bsc.request(read as never);
    return Response.json({result},{headers:BRIDGE_RESPONSE_HEADERS});
  }catch(error){
    // Only an allowlisted contract's own revert bytes leave the server, never a provider message or URL.
    const revert=read.method==="eth_call"?revertDataOf(error):undefined;
    if(revert)return Response.json({error:"BSC call reverted.",revert},{status:409,headers:BRIDGE_RESPONSE_HEADERS});
    return Response.json({error:"BSC read unavailable."},{status:503,headers:BRIDGE_RESPONSE_HEADERS});
  }
}

export function GET():Response{return basePostMethodNotAllowed();}
export function HEAD():Response{return basePostMethodNotAllowed();}
export function OPTIONS():Response{return basePostMethodNotAllowed();}
export function PUT():Response{return basePostMethodNotAllowed();}
export function PATCH():Response{return basePostMethodNotAllowed();}
export function DELETE():Response{return basePostMethodNotAllowed();}
