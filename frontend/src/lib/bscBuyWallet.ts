import {encodeFunctionData,type Address,type Hex} from "viem";
import {BRIDGE,BRIDGE_VIEW_ABI,sourceAsset,bindingId,hash,sendCalldata,uint,type BridgeBindings} from "./bscBridge";
import {assertBuyQuoteLive,assertCurrentQuote,bridgeJson,parseBuyInput,parseBuyQuote,type BscBuyQuote,type BuyInput} from "./bscBuyQuote";
import {isWalletRefusal} from "./walletRefusal";
import {parseBuyProgress} from "./bscBuyStatus";
import {primaryMintBuildEnabled} from "./bscPrimaryPolicy";

export type BscIntent = {
  profile?:BridgeBindings["profile"];trackingOnly?:true;trackingSourceGuid?:Hex;
  version:1;binding:Hex;account:Address;asset:BuyInput["asset"];route:BuyInput["route"];
  phase:"preparing"|"approval-wallet"|"approval-submitted"|"source-wallet"|"submitted"|"stopped"|"received"|"refunded";
  quote:unknown;slippageBps:string;createdAt:number;approvalHash?:Hex;sourceHash?:Hex;message?:string;progress?:unknown;
  /** Corrovera BP-W2-01: this wallet's confirmed transaction count read just before the open wallet prompt, so "I did not
   *  send this" can prove later that nothing was sent from it. Decimal string. Absent on intents saved before it. */
  nonceAtHandoff?:string;
};
export interface BscWalletPort {
  assertAccountAndChain():Promise<void>;
  assertAligned():Promise<void>;
  tokenBalance():Promise<bigint>;
  nativeBalance():Promise<bigint>;
  allowance():Promise<bigint>;
  simulate(to:Address,data:Hex,value:bigint):Promise<void>;
  send(to:Address,data:Hex,value:bigint,beforeHandoff:()=>void):Promise<Hex>;
  waitApproval(hash:Hex):Promise<boolean>;
  /** This wallet's transaction count on BNB Chain at "latest" or "pending", read through the site's read proxy. */
  nonce(tag:"latest"|"pending"):Promise<bigint>;
}
export interface BscJournal {load():BscIntent|null;save(intent:BscIntent):void;}
export class BscSubmissionError extends Error {
  constructor(readonly intent:BscIntent,cause:unknown){super(cause instanceof Error?cause.message:"The bridge request stopped.",{cause});}
}
export function isIntentPending(intent:BscIntent|null):boolean {
  return Boolean(intent && !["stopped","received","refunded"].includes(intent.phase));
}
/** An archived transfer remains pending, but no longer occupies the new-purchase form. */
export function isIntentBlocking(intent:BscIntent|null):boolean {
  return isIntentPending(intent) && intent?.trackingOnly!==true;
}
export function canMoveIntentToHistory(intent:BscIntent|null):boolean {
  // A known hash can remain in history even during an RPC outage or a source reorg.
  // A wallet handoff without a hash must still be reconciled before another purchase.
  return Boolean(intent && !intent.trackingOnly && intent.phase==="submitted" && intent.sourceHash);
}

export function recoverIntentQuote(intent:BscIntent,b:BridgeBindings):BscBuyQuote{
  if(intent.binding!==bindingId(b) || intent.profile!==b.profile)throw new Error("The saved bridge deployment or network changed. Resolve it on the original deployment.");
  if(!intent.quote || typeof intent.quote!=="object")throw new Error("Saved quote is unavailable.");
  const raw=intent.quote as Record<string,unknown>;
  const input=parseBuyInput({account:intent.account,asset:intent.asset,route:intent.route,amount:raw.amountRequested,slippageBps:intent.slippageBps});
  if(typeof raw.createdAt!=="number")throw new Error("Saved quote time is invalid.");
  // Shape and bindings only. submitBscBuy always checks the browser's own quote lifetime before any wallet handoff.
  return parseBuyQuote(raw,b,input,null);
}

export interface BrowserBscJournal extends BscJournal {
  saveIfCurrent(intent:BscIntent,expected:BscIntent):boolean;
  history():BscIntent[];
  moveToHistory(expectedSourceHash:Hex):BscIntent;
  updateHistory(binding:Hex,sourceHash:Hex,progress:ReturnType<typeof parseBuyProgress>,expected?:BscIntent):boolean;
}
function parseSavedIntent(raw:string,account:Address):BscIntent {
  if(raw.length>24_000)throw new Error("Saved bridge tracking data is too large. Resolve it before another purchase.");
  let v:BscIntent;
  try{v=JSON.parse(raw) as BscIntent;}catch{throw new Error("Saved bridge tracking data is unreadable. Resolve it before another purchase.");}
  if(!v || v.version!==1 || typeof v.account!=="string" || v.account.toLowerCase()!==account.toLowerCase() || !["preparing","approval-wallet","approval-submitted","source-wallet","submitted","stopped","received","refunded"].includes(v.phase) || !["USDC","USDT"].includes(v.asset) || !["direct","stake","mint"].includes(v.route) || !Number.isSafeInteger(v.createdAt))throw new Error("Saved bridge tracking data is invalid. Resolve it before another purchase.");
  if(v.profile!==undefined && v.profile!=="sepolia-bsc-testnet")throw new Error("Saved bridge network is invalid. Resolve it before another purchase.");
  hash(v.binding);const slip=uint(v.slippageBps,"saved slippage",16);if(slip<5n || slip>300n)throw new Error("Saved slippage is invalid.");
  if(v.sourceHash)hash(v.sourceHash);if(v.approvalHash)hash(v.approvalHash);
  if(v.phase==="submitted" && !v.sourceHash || v.phase==="approval-submitted" && !v.approvalHash || v.sourceHash && ["preparing","approval-wallet","approval-submitted"].includes(v.phase))throw new Error("Saved bridge transaction state is inconsistent.");
  if(!v.quote || typeof v.quote!=="object" || Array.isArray(v.quote))throw new Error("Saved bridge quote is invalid.");
  const progress=v.progress===undefined?null:parseBuyProgress(v.progress);
  if(["received","refunded"].includes(v.phase) && (!v.sourceHash || progress?.phase!==v.phase) || v.sourceHash && v.phase==="stopped" && !["source-reverted","hold-resolved"].includes(progress?.phase??""))throw new Error("Saved terminal bridge evidence is inconsistent.");
  if(v.trackingOnly!==undefined && v.trackingOnly!==true)throw new Error("Invalid transfer-history marker.");
  if(v.trackingOnly && (!v.sourceHash || !["submitted","stopped","received","refunded"].includes(v.phase)))throw new Error("Transfer history lacks its source evidence.");
  if(v.trackingSourceGuid)hash(v.trackingSourceGuid);
  if(v.nonceAtHandoff!==undefined)uint(v.nonceAtHandoff,"saved transaction count",64);
  return v;
}
export function browserBscJournal(storage:Pick<Storage,"getItem"|"setItem">,b:BridgeBindings,account:Address):BrowserBscJournal {
  // Keep the original key so older tabs also see an outstanding intent and refuse a duplicate handoff.
  const key=`frv:bsc-buy:v1:${account.toLowerCase()}`;
  const historyKey=`frv:bsc-buy-history:v1:${account.toLowerCase()}`;
  const identity=(v:BscIntent)=>`${v.binding.toLowerCase()}:${v.sourceHash?.toLowerCase()}`;
  const history=():BscIntent[]=>{
    const raw=storage.getItem(historyKey);if(raw===null)return [];
    if(raw.length>2_400_000)throw new Error("Transfer history is too large. Export your recovery records before continuing.");
    let value:unknown;try{value=JSON.parse(raw);}catch{throw new Error("Transfer history is unreadable. Keep the saved data for recovery.");}
    const rows=value as {version?:unknown;intents?:unknown};
    if(!rows || rows.version!==1 || !Array.isArray(rows.intents) || rows.intents.length>100)throw new Error("Invalid transfer history.");
    const intents=rows.intents.map(v=>parseSavedIntent(bridgeJson(v),account));
    if(intents.some(v=>!v.trackingOnly) || new Set(intents.map(identity)).size!==intents.length)throw new Error("Transfer history contains inconsistent entries.");
    return intents;
  };
  const write=(at:string,value:unknown)=>{
    const raw=bridgeJson(value);storage.setItem(at,raw);
    if(storage.getItem(at)!==raw)throw new Error("Browser tracking could not be saved. No further wallet request was made.");
  };
  const signal=()=>{if(typeof window!=="undefined")window.dispatchEvent(new Event("frv-bsc-intent-change"));};
  const saveHistory=(intent:BscIntent)=>{
    const rows=history(),index=rows.findIndex(v=>identity(v)===identity(intent));
    if(index<0){if(rows.length>=100)throw new Error("Transfer history is full. Export and retain your recovery records before continuing.");rows.unshift(intent);}else rows[index]=intent;
    write(historyKey,{version:1,intents:rows});
  };
  const load=()=>{
    const raw=storage.getItem(key);if(raw===null)return null;
    const v=parseSavedIntent(raw,account);
    if(v.trackingOnly && !history().some(row=>identity(row)===identity(v) && row.trackingSourceGuid===v.trackingSourceGuid && bridgeJson(row.quote)===bridgeJson(v.quote)))throw new Error("The archived transfer is missing its durable recovery record.");
    if(v.binding!==bindingId(b) && !isIntentPending(v))return null;
    return v;
  };
  const journal:BrowserBscJournal={
    load,history,
    save(intent){
      if(intent.binding!==bindingId(b) || intent.profile!==b.profile || intent.account.toLowerCase()!==account.toLowerCase())throw new Error("Tracking data belongs to a different wallet or deployment.");
      parseSavedIntent(bridgeJson(intent),account);
      const previous=load();history();
      const original=storage.getItem(key);const prior=original?parseSavedIntent(original,account):null;
      if(prior?.sourceHash && prior.sourceHash!==intent.sourceHash && !isIntentBlocking(prior)){
        const previousProgress=prior.progress?parseBuyProgress(prior.progress):null;
        saveHistory({...prior,trackingOnly:true,...(previousProgress?.sourceGuid?{trackingSourceGuid:previousProgress.sourceGuid}:{})});
      }
      if(previous?.trackingOnly && previous.sourceHash!==intent.sourceHash && !history().some(v=>identity(v)===identity(previous)))throw new Error("Preserve the earlier transfer before another purchase.");
      if(intent.trackingOnly){
        saveHistory(intent);
        if(previous && previous.sourceHash!==intent.sourceHash){signal();return;}
      }
      write(key,intent);signal();
    },
    saveIfCurrent(intent,expected){
      // Callers hold the wallet Web Lock. Commit an async response only to
      // the complete revision it read before its request, including progress.
      const current=load();
      if(!current || bridgeJson(current)!==bridgeJson(expected))return false;
      journal.save(intent);return true;
    },
    moveToHistory(expectedSourceHash){
      const saved=load();
      if(!saved || saved.sourceHash!==expectedSourceHash || !canMoveIntentToHistory(saved))throw new Error("Only this submitted source transfer can move to history. Resolve any open wallet request first.");
      const progress=saved.progress?parseBuyProgress(saved.progress):null;
      const archived:BscIntent={...saved,trackingOnly:true,...(progress?.sourceGuid?{trackingSourceGuid:progress.sourceGuid}:{})};
      // Save and read back the full recovery record before releasing the form. Never delete the intent.
      saveHistory(archived);write(key,archived);signal();return archived;
    },
    updateHistory(binding,sourceHash,progress,expected){
      const saved=history().find(v=>v.binding===binding && v.sourceHash===sourceHash);
      if(!saved)throw new Error("The recorded transfer changed. Refresh its history.");
      if(expected && bridgeJson(saved)!==bridgeJson(expected))return false;
      const p=parseBuyProgress(JSON.parse(bridgeJson(progress)));
      const phase=p.phase==="received"?"received":p.phase==="refunded"?"refunded":["source-reverted","hold-resolved"].includes(p.phase)?"stopped":"submitted";
      const next:BscIntent={...saved,phase,progress:JSON.parse(bridgeJson(p))};
      parseSavedIntent(bridgeJson(next),account);saveHistory(next);
      // A history refresh must never replace a newer active purchase.
      const active=load();if(active?.trackingOnly && identity(active)===identity(saved))write(key,next);
      signal();return true;
    },
  };
  return journal;
}

/** When "I did not send this" is offered for an intent left at an open wallet prompt (BP-W2-01, AE-W-10): two minutes
 *  after the quote's lifetime, counted from the intent's own `createdAt`, so it survives a reload. */
export const RELEASE_DELAY_MS=120_000;
export function releaseAvailableAt(intent:BscIntent):number {
  // Both profiles use the same quote lifetime (`bridgeContext` spreads BRIDGE).
  return intent.createdAt+BRIDGE.quoteLifetimeMs+RELEASE_DELAY_MS;
}
export function releasableIntent(intent:BscIntent|null):intent is BscIntent {
  return Boolean(intent && !intent.trackingOnly && (intent.phase==="approval-wallet" || intent.phase==="source-wallet") && !intent.sourceHash && !(intent.phase==="approval-wallet" && intent.approvalHash));
}
/**
 * Releases an intent whose wallet prompt never produced a hash. With `nonceAtHandoff`, the wallet's latest and pending
 * transaction counts must both still equal it: a moved count means a transaction was sent, and the release is refused.
 * An intent saved before the count was recorded gets the release with its warning only. Never sends anything.
 */
export async function releaseUnsentIntent(args:{intent:BscIntent;port:Pick<BscWalletPort,"nonce">;journal:BscJournal;clock?:()=>number}):Promise<BscIntent>{
  const {intent,port,journal}=args;const clock=args.clock??Date.now;
  if(!releasableIntent(intent))throw new Error("Only an open wallet prompt with no transaction hash can be released.");
  if(clock()<releaseAvailableAt(intent))throw new Error("Wait until the quote has been expired for two minutes before releasing this prompt.");
  if(intent.nonceAtHandoff!==undefined){
    const expected=BigInt(intent.nonceAtHandoff);
    const [latest,pending]=await Promise.all([port.nonce("latest"),port.nonce("pending")]);
    if(latest!==expected || pending!==expected)throw new Error("This wallet sent a transaction after the prompt opened; paste its hash to track it.");
  }
  const next:BscIntent={...intent,phase:"stopped",message:"Released without a transaction. If a transaction from that prompt confirms later, this page will not track it."};
  journal.save(next);return next;
}

/** Call only while holding the browser's per-wallet Web Lock. No automatic submission retries. */
export async function submitBscBuy(args:{bindings:BridgeBindings;input:BuyInput;quote:BscBuyQuote;port:BscWalletPort;journal:BscJournal;isCurrent:()=>boolean;onIntent?:(intent:BscIntent)=>void;clock?:()=>number}):Promise<BscIntent>{
  const {bindings:b,input,quote:q,port,journal}=args;const clock=args.clock??Date.now;
  if(isIntentBlocking(journal.load()))throw new Error("An earlier bridge intent needs tracking or resolution before another purchase.");
  let intent:BscIntent={...(b.profile?{profile:b.profile}:{}),version:1,binding:bindingId(b),account:input.account,asset:input.asset,route:input.route,phase:"preparing",quote:JSON.parse(bridgeJson(q)),slippageBps:input.slippageBps.toString(),createdAt:clock()};
  let handedOff=false;
  const save=(delta:Partial<BscIntent>)=>{intent={...intent,...delta};journal.save(intent);args.onIntent?.(intent);};
  const current=()=>{if(!args.isCurrent())throw new Error("The wallet or purchase changed. Review a new quote.");if(input.route==="mint"&&!primaryMintBuildEnabled())throw new Error("Primary minting is disabled for this network.");assertCurrentQuote(q,b,input);assertBuyQuoteLive(q.validUntil,clock());};
  // BP-W2-01: the wallet's confirmed transaction count just before each wallet prompt. A failed read opens no prompt.
  const handoffNonce=async()=>{try{return (await port.nonce("latest")).toString();}catch{throw new Error("This wallet's BNB Chain transaction count could not be read, so no wallet request was opened. Try again shortly.");}};
  const check=async()=>{current();await port.assertAccountAndChain();current();await port.assertAligned();current();};
  save({});
  try{
    await check();
    const [balance,native,allowance]=await Promise.all([port.tokenBalance(),port.nativeBalance(),port.allowance()]);
    current();
    if(balance<q.amountIn)throw new Error("The BSC token balance is below this amount.");
    if(native<=q.nativeFee)throw new Error("Keep enough BNB for the quoted message fee and transaction gas.");
    const asset=sourceAsset(input.asset);
    const approve=async(amount:bigint)=>{
      const data=encodeFunctionData({abi:BRIDGE_VIEW_ABI,functionName:"approve",args:[asset.pool,amount]});
      await port.simulate(asset.token,data,0n);await check();
      const nonceAtHandoff=await handoffNonce();current();
      handedOff=false;
      const tx=hash(await port.send(asset.token,data,0n,()=>{current();save({phase:"approval-wallet",nonceAtHandoff,message:"Review the exact Stargate token approval in your wallet."});handedOff=true;}));
      // Always record a returned hash, including after an account switch or component unmount.
      save({phase:"approval-submitted",approvalHash:tx,message:"Token approval submitted. Nothing has been bridged yet."});
      if(!await port.waitApproval(tx)){handedOff=false;save({phase:"stopped",message:"The token approval reverted. Nothing was bridged."});throw new Error("The token approval reverted. Nothing was bridged.");}
      save({phase:"preparing",message:"Token approval confirmed."});
      handedOff=false;
      current();
    };
    if(allowance<q.amountIn){
      if(input.asset==="USDT" && allowance>0n)await approve(0n);
      await approve(q.amountIn);
      const actual=await port.allowance();current();
      if(actual<q.amountIn)throw new Error("The pool's token allowance is still below this amount.");
    }
    const data=sendCalldata(q.send,q.nativeFee,input.account);
    await port.simulate(asset.pool,data,q.nativeFee);await check();
    const [latestBalance,latestNative]=await Promise.all([port.tokenBalance(),port.nativeBalance()]);current();
    if(latestBalance<q.amountIn || latestNative<=q.nativeFee)throw new Error("The token or BNB balance changed before submission.");
    const nonceAtHandoff=await handoffNonce();current();
    handedOff=false;
    const tx=hash(await port.send(asset.pool,data,q.nativeFee,()=>{current();save({phase:"source-wallet",nonceAtHandoff,message:"Review the BSC send in your wallet. This quote cannot cancel an open wallet prompt."});handedOff=true;}));
    save({phase:"submitted",sourceHash:tx,message:"BSC source transaction submitted. Destination receipt is still pending."});
    return intent;
  }catch(error){
    const unknown=handedOff || intent.phase==="approval-submitted" || intent.phase==="submitted";
    try{
      if(isWalletRefusal(error) && !intent.sourceHash && intent.phase!=="approval-submitted")save({phase:"stopped",message:"The wallet request was rejected. Nothing further was submitted."});
      else if(unknown)save({message:"Wallet handoff or receipt is unresolved. Check the recorded transaction or wallet activity; do not submit a replacement automatically."});
      else save({phase:"stopped",message:error instanceof Error?error.message:"The bridge preparation stopped. Nothing further was submitted."});
    }catch{
      // A hash learned after wallet handoff must survive even if durable storage just failed.
      intent={...intent,message:"Tracking could not be saved. Copy the known transaction hash and resolve this intent before another purchase."};
    }
    throw new BscSubmissionError(intent,error);
  }
}
