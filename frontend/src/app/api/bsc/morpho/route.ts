import {baseGetMethodNotAllowed} from "@/lib/baseFeatures.server";
import {BRIDGE_RESPONSE_HEADERS} from "@/lib/bscBuy.server";
import {loadBscMorphoConfig} from "@/lib/bscFeatures.server";
import {bridgeJson} from "@/lib/bscBuyQuote";
import {bscRouteGuard} from "@/lib/bscRouteGuard.server";

export const runtime="nodejs";
export const dynamic="force-dynamic";
/** The BNB Chain market's configured identity and its operational entry switches. A true switch does not attest
 *  to current chain, oracle or book health; the page verifies the market on chain before every action. */
export async function GET(request:Request){
  let c:ReturnType<typeof loadBscMorphoConfig>;
  try{c=loadBscMorphoConfig();}catch{return Response.json({ok:false,message:"The BNB Chain market is not open on this site yet."},{status:503,headers:BRIDGE_RESPONSE_HEADERS});}
  const refused=bscRouteGuard(request);if(refused)return refused;
  try{
    return new Response(bridgeJson({ok:true,market:c.market,launch:c.launch}),{headers:{...BRIDGE_RESPONSE_HEADERS,"content-type":"application/json"}});
  }catch{return Response.json({ok:false,message:"The BNB Chain market is not open on this site yet."},{status:503,headers:BRIDGE_RESPONSE_HEADERS});}
}
export function POST():Response{return baseGetMethodNotAllowed();}
export function OPTIONS():Response{return baseGetMethodNotAllowed();}
export function PUT():Response{return baseGetMethodNotAllowed();}
export function PATCH():Response{return baseGetMethodNotAllowed();}
export function DELETE():Response{return baseGetMethodNotAllowed();}
