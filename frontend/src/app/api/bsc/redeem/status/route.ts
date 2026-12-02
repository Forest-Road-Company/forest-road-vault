import {basePostMethodNotAllowed,checkBridgeRouteRateLimit} from "@/lib/baseFeatures.server";
import {BRIDGE_RESPONSE_HEADERS,readBridgeBody} from "@/lib/bscBuy.server";
import {loadBscRedeemTrackingConfig} from "@/lib/bscFeatures.server";
import {bscRouteGuard} from "@/lib/bscRouteGuard.server";
import {bridgeJson} from "@/lib/bscRedeemQuote";
import {parseStatusInput,readRedeemStatus,redeemStatusReader} from "@/lib/bscRedeemStatus.server";

export const runtime="nodejs";
export const dynamic="force-dynamic";
export const maxDuration=30;
/** Status reads stay available while the route is paused, and while new redemptions are closed (W-D4 (1)): an owner must
 *  always be able to see and recover. */
export async function POST(request:Request){
  let config:ReturnType<typeof loadBscRedeemTrackingConfig>;
  try{config=loadBscRedeemTrackingConfig();}catch{return Response.json({ok:false,message:"BNB Chain redemption status is unavailable."},{status:503,headers:BRIDGE_RESPONSE_HEADERS});}
  const refused=bscRouteGuard(request);if(refused)return refused;
  const limited=checkBridgeRouteRateLimit(request,"bsc-redeem-status",30);if(limited)return limited;
  let input:ReturnType<typeof parseStatusInput>;
  try{input=parseStatusInput(await readBridgeBody(request));}catch{return Response.json({ok:false,message:"Invalid redemption status request."},{status:400,headers:BRIDGE_RESPONSE_HEADERS});}
  try{
    const status=await readRedeemStatus(config,input,redeemStatusReader(config,request.signal));
    return new Response(bridgeJson({ok:true,status}),{headers:{...BRIDGE_RESPONSE_HEADERS,"content-type":"application/json"}});
  }catch(error){
    const known=error instanceof Error&&/^(This transaction|This redemption|The transaction and|The redemption contract)/.test(error.message);
    return Response.json({ok:false,message:known?(error as Error).message:"A fresh redemption status could not be read."},{status:503,headers:BRIDGE_RESPONSE_HEADERS});
  }
}
export function GET():Response{return basePostMethodNotAllowed();}
export function HEAD():Response{return basePostMethodNotAllowed();}
export function OPTIONS():Response{return basePostMethodNotAllowed();}
export function PUT():Response{return basePostMethodNotAllowed();}
export function PATCH():Response{return basePostMethodNotAllowed();}
export function DELETE():Response{return basePostMethodNotAllowed();}
