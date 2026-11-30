import {BRIDGE_RESPONSE_HEADERS,bridgeClients,readBridgeBody,validateBscReadRequest} from "@/lib/bscBuy.server";
import {loadBscReadAccess} from "@/lib/bscFeatures.server";
import {revertDataOf} from "@/lib/bscRevert";
import {bscRouteGuard} from "@/lib/bscRouteGuard.server";

export const runtime="nodejs";
export const dynamic="force-dynamic";
export async function POST(request:Request){
  let access:ReturnType<typeof loadBscReadAccess>;
  try{access=loadBscReadAccess();}catch{return Response.json({error:"BSC reads are unavailable."},{status:503,headers:BRIDGE_RESPONSE_HEADERS});}
  const refused=bscRouteGuard(request);if(refused)return refused;
  let read:ReturnType<typeof validateBscReadRequest>;
  try{read=validateBscReadRequest(await readBridgeBody(request),access.config.bindings,access.targets);}catch{return Response.json({error:"Invalid BSC read request."},{status:400,headers:BRIDGE_RESPONSE_HEADERS});}
  try{
    const result=await bridgeClients(access.config).bsc.request(read as never);
    return Response.json({result},{headers:BRIDGE_RESPONSE_HEADERS});
  }catch(error){
    // Only an allowlisted contract's own revert bytes leave the server, never a provider message or URL.
    const revert=read.method==="eth_call"?revertDataOf(error):undefined;
    if(revert)return Response.json({error:"BSC call reverted.",revert},{status:409,headers:BRIDGE_RESPONSE_HEADERS});
    return Response.json({error:"BSC read unavailable."},{status:503,headers:BRIDGE_RESPONSE_HEADERS});
  }
}
