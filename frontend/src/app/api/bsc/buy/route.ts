import {bridgePurchaseAvailability} from "@/lib/bscBridgeAvailability";
import {bridgeClients,bridgeReader,BRIDGE_RESPONSE_HEADERS,loadBscBuyConfig,loadBscBuyTrackingConfig,readBridgeBody} from "@/lib/bscBuy.server";
import {bridgeJson,parseBuyInput,prepareBscBuy} from "@/lib/bscBuyQuote";
import {toPublicBscCurvePool} from "@/lib/bscCurvePool";
import {loadBscCurvePoolConfig} from "@/lib/bscFeatures.server";
import {prepareBscPrimaryMint,PrimaryMintUnavailable} from "@/lib/bscPrimaryQuote";
import {bscRouteGuard} from "@/lib/bscRouteGuard.server";

export const runtime="nodejs";
export const dynamic="force-dynamic";
/** Owner decision W-D4 (1): the bindings answer with the build switch alone, so saved transfers stay trackable while
 *  BSC_BUY_ENABLED closes new purchases; the availability then says so. */
const CLOSED={available:false,message:"New purchases are closed. Saved transfers can still be tracked."};
export async function GET(request:Request){
  let bindings:ReturnType<typeof loadBscBuyTrackingConfig>["bindings"];
  try{bindings=loadBscBuyTrackingConfig().bindings;}
  catch{return Response.json({ok:false,message:"BSC purchases are not available in this deployment."},{status:503,headers:BRIDGE_RESPONSE_HEADERS});}
  const refused=bscRouteGuard(request);if(refused)return refused;
  let open=true;try{loadBscBuyConfig();}catch{open=false;}
  let curve:ReturnType<typeof toPublicBscCurvePool>|undefined;
  try{const cfg=loadBscCurvePoolConfig(process.env,bindings);if(cfg)curve=toPublicBscCurvePool(cfg);}catch{/* Malformed optional Curve config must not break Stargate tracking. */}
  return Response.json({ok:true,bindings,availability:open?bridgePurchaseAvailability(bindings.profile):CLOSED,...(curve?{curve}:{})},{headers:BRIDGE_RESPONSE_HEADERS});
}
export async function POST(request:Request){
  let config:ReturnType<typeof loadBscBuyConfig>;
  try{config=loadBscBuyConfig();}catch{return Response.json({ok:false,message:"BSC purchases are not available in this deployment."},{status:503,headers:BRIDGE_RESPONSE_HEADERS});}
  const refused=bscRouteGuard(request);if(refused)return refused;
  const availability=bridgePurchaseAvailability(config.bindings.profile);
  if(!availability.available)return Response.json({ok:false,message:availability.message},{status:503,headers:BRIDGE_RESPONSE_HEADERS});
  let input:ReturnType<typeof parseBuyInput>;
  try{input=parseBuyInput(await readBridgeBody(request));}catch{return Response.json({ok:false,message:"Invalid BSC buy request."},{status:400,headers:BRIDGE_RESPONSE_HEADERS});}
  try{
    const clients=bridgeClients(config,AbortSignal.timeout(25_000));
    const quote=input.route==="mint"?await prepareBscPrimaryMint(config.bindings,input,bridgeReader(clients.ethereum),bridgeReader(clients.bsc),config.primaryPolicy):await prepareBscBuy(config.bindings,input,bridgeReader(clients.ethereum),bridgeReader(clients.bsc));
    return new Response(bridgeJson({ok:true,quote}),{headers:{...BRIDGE_RESPONSE_HEADERS,"content-type":"application/json"}});
  }catch(error){
    if(error instanceof PrimaryMintUnavailable)return Response.json({ok:false,message:error.message},{status:503,headers:BRIDGE_RESPONSE_HEADERS});
    // Provider exceptions can contain credential-bearing URLs and response bodies. Never serialize them.
    return Response.json({ok:false,message:input.route==="mint"?"A BSC primary mint quote is unavailable. Check the allowlist, current bridge state and stablecoin liquidity.":"A BSC buy quote is unavailable. The bridge may be paused, restricted, out of capacity, or unable to read fresh state."},{status:503,headers:BRIDGE_RESPONSE_HEADERS});
  }
}
