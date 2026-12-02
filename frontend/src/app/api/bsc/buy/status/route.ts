import {basePostMethodNotAllowed,checkBridgeRouteRateLimit} from "@/lib/baseFeatures.server";
import {BRIDGE_RESPONSE_HEADERS,loadBscBuyTrackingConfig,readBridgeBody} from "@/lib/bscBuy.server";
import {bscRouteGuard} from "@/lib/bscRouteGuard.server";
import {bridgeJson} from "@/lib/bscBuyQuote";
import {parseStatusInput,trackBscBuy} from "@/lib/bscBuyStatus";
import {statusReader} from "@/lib/bscBuyStatus.server";

export const runtime="nodejs";
export const dynamic="force-dynamic";
export const maxDuration=30;
/** Tracking needs the build switch and the deployment, not BSC_BUY_ENABLED (owner decision W-D4 (1), BP-W2-10). */
export async function POST(request:Request){
  let config:ReturnType<typeof loadBscBuyTrackingConfig>;
  try{config=loadBscBuyTrackingConfig();}catch{return Response.json({ok:false,message:"BSC tracking is unavailable in this deployment. Preserve the transaction and message identifiers."},{status:503,headers:BRIDGE_RESPONSE_HEADERS});}
  const refused=bscRouteGuard(request);if(refused)return refused;
  const limited=checkBridgeRouteRateLimit(request,"bsc-buy-status",60);if(limited)return limited;
  let input:ReturnType<typeof parseStatusInput>;
  try{input=parseStatusInput(await readBridgeBody(request));}catch{return Response.json({ok:false,message:"Invalid BSC tracking request."},{status:400,headers:BRIDGE_RESPONSE_HEADERS});}
  try{
    const progress=await trackBscBuy(config.bindings,input,statusReader(config,input,request.signal));
    return new Response(bridgeJson({ok:true,progress}),{headers:{...BRIDGE_RESPONSE_HEADERS,"content-type":"application/json"}});
  }catch{return Response.json({ok:false,message:"Bridge status is unavailable or does not match the recorded intent. No replacement was submitted."},{status:503,headers:BRIDGE_RESPONSE_HEADERS});}
}
export function GET():Response{return basePostMethodNotAllowed();}
export function HEAD():Response{return basePostMethodNotAllowed();}
export function OPTIONS():Response{return basePostMethodNotAllowed();}
export function PUT():Response{return basePostMethodNotAllowed();}
export function PATCH():Response{return basePostMethodNotAllowed();}
export function DELETE():Response{return basePostMethodNotAllowed();}
