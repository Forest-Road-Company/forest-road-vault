import {checkBridgeRouteRateLimit} from "@/lib/baseFeatures.server";
import {bridgeClients,bridgeReader,BRIDGE_RESPONSE_HEADERS,readBridgeBody} from "@/lib/bscBuy.server";
import {toPublicBscCurvePool} from "@/lib/bscCurvePool";
import {loadBscCurvePoolConfig,loadBscRedeemConfig,loadBscRedeemTrackingConfig} from "@/lib/bscFeatures.server";
import {bscRouteGuard} from "@/lib/bscRouteGuard.server";
import {bridgeJson,parseRedeemInput,prepareRedeemQuote,RedeemRefusal} from "@/lib/bscRedeemQuote";

export const runtime="nodejs";
export const dynamic="force-dynamic";
export const maxDuration=30;
const UNAVAILABLE="BNB Chain redemption is not available in this deployment.";
const allowGetPost=()=>Response.json({ok:false,message:"Only GET or POST is accepted."},{status:405,headers:{...BRIDGE_RESPONSE_HEADERS,Allow:"GET, HEAD, POST"}});

/** Public deployment identity only: the composer the browser must bind its transaction to. It needs the build switch and
 *  the deployment, not BSC_REDEEM_ENABLED, so saved redemptions stay visible while new ones are closed (W-D4 (1)). */
export async function GET(request:Request){
  let c:ReturnType<typeof loadBscRedeemTrackingConfig>;
  try{c=loadBscRedeemTrackingConfig();}catch{return Response.json({ok:false,message:UNAVAILABLE},{status:503,headers:BRIDGE_RESPONSE_HEADERS});}
  const refused=bscRouteGuard(request);if(refused)return refused;
  let curve:ReturnType<typeof toPublicBscCurvePool>|undefined;
  try{const cfg=loadBscCurvePoolConfig(process.env,c.bindings);if(cfg)curve=toPublicBscCurvePool(cfg);}catch{/* Malformed optional Curve config must not break redemption tracking. */}
  return new Response(bridgeJson({ok:true,composer:c.redeem.composer,oft:c.bindings.oft,adapter:c.bindings.adapter,...(curve?{curve}:{})}),{headers:{...BRIDGE_RESPONSE_HEADERS,"content-type":"application/json"}});
}
export async function POST(request:Request){
  let config:ReturnType<typeof loadBscRedeemConfig>;
  try{config=loadBscRedeemConfig();}catch{return Response.json({ok:false,message:UNAVAILABLE},{status:503,headers:BRIDGE_RESPONSE_HEADERS});}
  const refused=bscRouteGuard(request);if(refused)return refused;
  const limited=checkBridgeRouteRateLimit(request,"bsc-redeem",30);if(limited)return limited;
  let input:ReturnType<typeof parseRedeemInput>;
  try{input=parseRedeemInput(await readBridgeBody(request));}catch(error){return Response.json({ok:false,message:error instanceof RedeemRefusal?error.message:"Invalid redemption request."},{status:400,headers:BRIDGE_RESPONSE_HEADERS});}
  const signal=AbortSignal.any([request.signal,AbortSignal.timeout(25_000)]);
  try{
    const clients=bridgeClients(config,signal);
    const quote=await prepareRedeemQuote(config,input,bridgeReader(clients.ethereum),bridgeReader(clients.bsc));
    return new Response(bridgeJson({ok:true,quote}),{headers:{...BRIDGE_RESPONSE_HEADERS,"content-type":"application/json"}});
  }catch(error){
    // Only reviewed refusal copy is returned; provider errors can carry credential-bearing URLs.
    return Response.json({ok:false,message:error instanceof RedeemRefusal?error.message:"A redemption quote is unavailable. The route may be paused, restricted, out of capacity, or unable to read fresh state."},{status:503,headers:BRIDGE_RESPONSE_HEADERS});
  }
}
export function OPTIONS():Response{return allowGetPost();}
export function PUT():Response{return allowGetPost();}
export function PATCH():Response{return allowGetPost();}
export function DELETE():Response{return allowGetPost();}
