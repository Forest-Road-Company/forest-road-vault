"use client";

import {useEffect,useId,useRef,useState} from "react";
import {createPublicClient,custom,encodeFunctionData,formatUnits,keccak256,parseAbi,parseUnits} from "viem";
import {useAccount} from "wagmi";
import {bridgeNetworkFor,getBridgeNetwork} from "@/lib/bscNetworks";
import {sourceAsset,sourceAmountStep,supportedBscAssets,bindingId,hash,parseBindings,sendCalldata,type BscAsset,type BridgeBindings,type BuyRoute} from "@/lib/bscBridge";
import {bridgeRequest,bscNonceReader,bscWalletPort,switchToBsc,verifyApprovalHash,verifySourceHash,type BscProvider} from "@/lib/bscBuyClient";
import {bridgeJson,parseBuyInput,parseBuyQuote,type BscBuyQuote,type BuyInput} from "@/lib/bscBuyQuote";
import {parseBuyProgress} from "@/lib/bscBuyStatus";
import {BscSubmissionError,browserBscJournal,isIntentBlocking,canMoveIntentToHistory,recoverIntentQuote,releasableIntent,releaseAvailableAt,releaseUnsentIntent,submitBscBuy,type BscIntent} from "@/lib/bscBuyWallet";
import {bscErrorMessage} from "@/lib/bscBridgeError";
import {parseBscCurvePoolPublic,type BscCurvePoolPublic} from "@/lib/bscCurvePool";
import {DEFAULT_NATIVE_USD_18,isValidSharePriceUsd18,nativeFeeToUsd18,parseSmartRouteRanking,reconcileSmartRouteRanking,sharesToUsd18,validateBscBuySmartQuotes,type SmartRouteRanking,type SmartRouteVenue} from "@/lib/chainSmartRouter";
import {assertCurveExchangeResult,assertCurveQuoteLive,assertCurveSwapQuote,parseCurveSwapQuote,type CurveSwapQuote} from "@/lib/curvePoolQuote";
import {assertErc20ApproveResult} from "@/lib/baseWallet";
import {BscTransferRecord} from "./BscTransferRecord";
import {SmartRouteComparison} from "./SmartRouteComparison";
import {BscStatusLine,useBscWriteFlow} from "./useBscWriteFlow";
import {useReportBusy} from "./useReportBusy";
import {bridgePurchaseAvailability} from "@/lib/bscBridgeAvailability";
import {BSC_PROGRESS as PROGRESS} from "@/lib/bscBuyRecovery";
import {useBscTokenBalance} from "@/lib/useBscTokenBalance";

import {addBscTestnetNetwork,bscTestnetWalletSetup} from "@/lib/bscWalletNetworkSetup";

const message=bscErrorMessage;
const ERC20_APPROVAL_ABI=parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
function lockName(owner:string){return `frv-bsc-buy:${owner.toLowerCase()}`;}

type BscSmartBuyState={
  asset:BscAsset;
  amount:bigint;
  slippageBps:bigint;
  ranking:SmartRouteRanking;
  curve:CurveSwapQuote|null;
  direct:BscBuyQuote|null;
  stake:BscBuyQuote|null;
};

function makeBscProxyReadClient(){
  return createPublicClient({
    chain:getBridgeNetwork().bsc,
    transport:custom({
      async request(args){
        const value=await bridgeRequest("/api/bsc/buy/read",{method:args.method,params:args.params??[]}) as {result?:unknown};
        if(!("result" in value))throw new Error("A BSC read returned no result.");
        return value.result;
      },
    },{retryCount:0}),
  });
}

export function BscBuyPanel({active,mode="buy",onBusyChange}:{active:boolean;mode?:"buy"|"mint";onBusyChange?:(busy:boolean)=>void}){
  const mintMode=mode==="mint";
  const network=getBridgeNetwork();
  // W-D4 (1): the server may answer with purchases closed while saved transfers stay trackable.
  const [serverAvailability,setServerAvailability]=useState<{available:boolean;message?:string}|null>(null);
  const localAvailability=bridgePurchaseAvailability(network.id);
  const availability=serverAvailability && !serverAvailability.available?serverAvailability:localAvailability;
  const walletSetup=bscTestnetWalletSetup();
  const {address:owner,chainId,connector}=useAccount();const id=useId();
  const [bindings,setBindings]=useState<BridgeBindings|null>(null);
  const [curveConfig,setCurveConfig]=useState<BscCurvePoolPublic|null>(null);
  const [error,setError]=useState<string|null>(null);const [trackingError,setTrackingError]=useState<string|null>(null);
  const [asset,setAsset]=useState<BscAsset>(()=>supportedBscAssets()[0]);
  const [route,setRoute]=useState<BuyRoute|"auto"|"curve">(mintMode?"mint":"direct");
  const [amount,setAmount]=useState("");const [slippage,setSlippage]=useState("50");
  const [quote,setQuote]=useState<BscBuyQuote|null>(null);
  const [smart,setSmart]=useState<BscSmartBuyState|null>(null);
  const [selectedVenue,setSelectedVenue]=useState<SmartRouteVenue|null>(null);
  const [busy,setBusy]=useState(false);const [quoting,setQuoting]=useState(false);const [now,setNow]=useState<number|null>(null);
  const [balanceNonce,setBalanceNonce]=useState(0);
  const [intent,setIntent]=useState<BscIntent|null>(null);
  const [history,setHistory]=useState<BscIntent[]>([]);const [historyBusy,setHistoryBusy]=useState<string|null>(null);
  const [historyError,setHistoryError]=useState<string|null>(null);const [historyAcknowledgement,setHistoryAcknowledgement]=useState("");
  const [recoveryHash,setRecoveryHash]=useState("");const generation=useRef(0);
  const quoteAbortRef=useRef<AbortController|null>(null);
  const historyAbortRef=useRef<AbortController|null>(null);
  const ownerRef=useRef(owner);
  const submittingRef=useRef(false);
  const submitGenRef=useRef(0);
  const bindingsLoadedRef=useRef(false);
  const assetTouchedRef=useRef(false);
  const manualVenueRef=useRef<{venue:SmartRouteVenue;asset:BscAsset;amount:string;slippage:string}|null>(null);
  const curveFlow=useBscWriteFlow(owner,chainId);

  const walletScope=`${owner?.toLowerCase()??""}:${chainId??""}`;
  const [prevWalletScope,setPrevWalletScope]=useState(walletScope);
  const [prevOwner,setPrevOwner]=useState(owner?.toLowerCase()??"");
  if(prevWalletScope!==walletScope){
    setPrevWalletScope(walletScope);
    setBusy(false);
    setQuoting(false);
    setQuote(null);
    setSmart(null);
    setSelectedVenue(null);
    setError(null);
  }
  if(prevOwner!==(owner?.toLowerCase()??"")){
    setPrevOwner(owner?.toLowerCase()??"");
    setTrackingError(null);
    setHistoryError(null);
    setHistoryBusy(null);
    setHistoryAcknowledgement("");
    setRecoveryHash("");
  }
  const [prevActive,setPrevActive]=useState(active);
  if(prevActive!==active){
    setPrevActive(active);
    if(!active)setQuoting(false);
  }
  useEffect(()=>{
    ownerRef.current=owner;
    submitGenRef.current++;
    submittingRef.current=false;
    manualVenueRef.current=null;
  },[owner,chainId]);
  useEffect(()=>{
    const invalidate=()=>{generation.current++;quoteAbortRef.current?.abort();historyAbortRef.current?.abort();};
    invalidate();return invalidate;
  },[owner,chainId,active]);
  useEffect(()=>()=>{submitGenRef.current++;},[]);
  useEffect(()=>{
    if((!quote && !smart) || !active)return;
    const tick=()=>{if(typeof document!=="undefined" && document.hidden)return;setNow(Date.now());};
    const init=window.setTimeout(tick,0);
    const timer=window.setInterval(tick,1000);
    const onVis=()=>{if(!document.hidden)setNow(Date.now());};
    if(typeof document!=="undefined")document.addEventListener("visibilitychange",onVis);
    return ()=>{window.clearTimeout(init);window.clearInterval(timer);if(typeof document!=="undefined")document.removeEventListener("visibilitychange",onVis);};
  },[quote,smart,active]);
  const releaseWaiting=intent!==null && releasableIntent(intent);
  useEffect(()=>{
    if(!releaseWaiting || !active)return;
    const tick=()=>{if(typeof document!=="undefined" && document.hidden)return;setNow(Date.now());};
    const init=window.setTimeout(tick,0);
    const timer=window.setInterval(tick,1000);
    const onVis=()=>{if(!document.hidden)setNow(Date.now());};
    if(typeof document!=="undefined")document.addEventListener("visibilitychange",onVis);
    return ()=>{window.clearTimeout(init);window.clearInterval(timer);if(typeof document!=="undefined")document.removeEventListener("visibilitychange",onVis);};
  },[releaseWaiting,active]);
  useEffect(()=>{
    if(!active || bindingsLoadedRef.current)return;
    const controller=new AbortController();
    void (async()=>{try{const data=await bridgeRequest("/api/bsc/buy",undefined,controller.signal) as {bindings?:unknown;availability?:unknown;curve?:unknown};const b=parseBindings(data.bindings);
      const a=data.availability as {available?:unknown;message?:unknown}|undefined;
      let parsedCurve:BscCurvePoolPublic|null=null;
      try{parsedCurve=parseBscCurvePoolPublic(data.curve);}catch{parsedCurve=null;}
      if(!controller.signal.aborted){
        bindingsLoadedRef.current=true;
        setError(null);
        setBindings(b);
        setCurveConfig(parsedCurve);
        if(parsedCurve && !mintMode){
          setRoute(prev=>prev==="direct"?"auto":prev);
          if(!assetTouchedRef.current && supportedBscAssets().includes(parsedCurve.stableAsset)){
            setAsset(parsedCurve.stableAsset);
          }
        }
        setServerAvailability(a && a.available===false?{available:false,message:typeof a.message==="string"?a.message.slice(0,300):"New purchases are closed."}:{available:true});
      }}
      catch(e){if(!controller.signal.aborted)setError(message(e));}})();
    return ()=>controller.abort();
  },[mintMode,active]);
  useEffect(()=>{
    if(!bindings || !owner)return;
    let cancelled=false;
    const load=()=>{try{const journal=browserBscJournal(localStorage,bindings,owner),saved=journal.load(),records=journal.history();if(!cancelled){setIntent(saved);setHistory(records);}}catch(e){if(!cancelled)setTrackingError(message(e));}};
    void Promise.resolve().then(load);window.addEventListener("storage",load);window.addEventListener("frv-bsc-intent-change",load);
    return ()=>{cancelled=true;window.removeEventListener("storage",load);window.removeEventListener("frv-bsc-intent-change",load);};
  },[bindings,owner]);
  const ownIntent=intent?.account.toLowerCase()===owner?.toLowerCase()?intent:null;
  // Progress belongs to exactly this intent. A separate state cell can retain an earlier purchase's success.
  const intentNetwork=bridgeNetworkFor(ownIntent?.profile);
  const progress=ownIntent?.progress?parseBuyProgress(ownIntent.progress):null;
  const sourceHash=ownIntent?.sourceHash;
  const balance=useBscTokenBalance(owner,asset,active && Boolean(bindings),`${sourceHash??""}:${progress?.phase??""}:${balanceNonce}`);
  const sourceStep=sourceAmountStep(asset);
  const maximum=balance.balance===undefined?null:balance.balance/sourceStep*sourceStep;
  useEffect(()=>{
    if(!bindings || !owner || !sourceHash || !active)return;
    const controller=new AbortController();let running=false;let done=false;
    const journal=browserBscJournal(localStorage,bindings,owner);
    const poll=async()=>{
      if(running || done || controller.signal.aborted)return;
      if(typeof document!=="undefined" && document.hidden)return;
      running=true;
      try{
        const saved=journal.load();if(!saved || saved.sourceHash!==sourceHash)return;
        const q=recoverIntentQuote(saved,bindings);
        const previous=saved.progress?parseBuyProgress(saved.progress):null;
        const result=await bridgeRequest("/api/bsc/buy/status",{binding:bindingId(bindings),account:owner,asset:saved.asset,sourceHash,calldataHash:keccak256(sendCalldata(q.send,q.nativeFee,owner)),ethereumCursor:(previous?.ethereumCursor??(q.ethereumBlock.number>20n?q.ethereumBlock.number-20n:0n)).toString(),bscCursor:(previous?.bscCursor??q.bscBlock.number).toString(),...(previous?.composeHash && !previous.reset?{composeHash:previous.composeHash}:{})},controller.signal) as {progress?:unknown};
        const p=parseBuyProgress(result.progress);if(controller.signal.aborted)return;
        if(!navigator.locks)throw new Error("Protected bridge tracking requires browser Web Locks support.");
        await navigator.locks.request(lockName(owner),{ifAvailable:true},lock=>{
          if(!lock || controller.signal.aborted)return;
          const latest=journal.load();if(latest?.sourceHash!==sourceHash)return;
          const phase=p.phase==="received"?"received":p.phase==="refunded"?"refunded":["source-reverted","hold-resolved"].includes(p.phase)?"stopped":"submitted";
          const next:BscIntent={...latest,phase,progress:JSON.parse(bridgeJson(p)),message:PROGRESS[p.phase]};
          if(!journal.saveIfCurrent(next,saved))return;
          setIntent(next);setTrackingError(null);
          done=["received","refunded","source-reverted","hold-resolved"].includes(p.phase);
          if(done)setQuote(null);
        });
      }catch(e){if(!controller.signal.aborted)setTrackingError(message(e));}finally{running=false;}
    };
    const onVisibility=()=>{if(!document.hidden)void poll();};
    if(typeof document!=="undefined")document.addEventListener("visibilitychange",onVisibility);
    void poll();const timer=window.setInterval(()=>void poll(),4000);
    return ()=>{controller.abort();window.clearInterval(timer);if(typeof document!=="undefined")document.removeEventListener("visibilitychange",onVisibility);};
  },[bindings,owner,sourceHash,active]);

  const useSmartQuote=!mintMode && curveConfig!==null;
  const effectiveStargateRoute:BuyRoute=mintMode?"mint":(route==="direct"||route==="stake"?route:"direct");

  let input:BuyInput|null=null;
  try{if(owner && new RegExp(`^(?:0|[1-9][0-9]*)(?:\\.[0-9]{0,${sourceAsset(asset).decimals}})?$`).test(amount))input=parseBuyInput({account:owner,asset,route:effectiveStargateRoute,amount:parseUnits(amount,sourceAsset(asset).decimals).toString(),slippageBps:slippage});}catch{/* Incomplete user input has no quote or transaction. */}

  const clockMs=now??0;
  const activeSmartCurve=useSmartQuote && smart && selectedVenue==="curve" && smart.curve && input && smart.asset===asset && smart.amount===input.amount && smart.curve.account.toLowerCase()===input.account.toLowerCase() && smart.curve.validUntil!==undefined && clockMs<smart.curve.validUntil ? smart.curve : null;
  const expiredSmartCurve=Boolean(useSmartQuote && smart && selectedVenue==="curve" && smart.curve && (!activeSmartCurve));
  const activeSmartStargate:BscBuyQuote|null=useSmartQuote && smart && (selectedVenue==="direct"||selectedVenue==="stake") && input && smart.asset===asset && smart.amount===input.amount
    ? (selectedVenue==="direct"?smart.direct:smart.stake)
    : null;
  const displayedStargateQuote=useSmartQuote ? activeSmartStargate : quote;

  // BP-W1-10: liveness on the browser's own clock, from the moment it asked for the quote.
  const live=displayedStargateQuote && input && displayedStargateQuote.account.toLowerCase()===input.account.toLowerCase() && displayedStargateQuote.asset===asset && (useSmartQuote || displayedStargateQuote.route===effectiveStargateRoute) && displayedStargateQuote.amountRequested===input.amount && displayedStargateQuote.validUntil!==undefined && clockMs<displayedStargateQuote.validUntil?displayedStargateQuote:null;
  // BP-W2-01: "I did not send this", for a prompt that never produced a hash, from the intent's own time.
  const releasable=releasableIntent(ownIntent)?ownIntent:null;
  const releaseAt=releasable?releaseAvailableAt(releasable):null;
  const pending=isIntentBlocking(ownIntent);
  const allBusy=busy || curveFlow.busy;
  useReportBusy(allBusy,onBusyChange);
  const movable=canMoveIntentToHistory(ownIntent);
  const ownHistory=history.filter(v=>v.account.toLowerCase()===owner?.toLowerCase());
  const edit=(fn:()=>void)=>{generation.current++;quoteAbortRef.current?.abort();manualVenueRef.current=null;setQuoting(false);setQuote(null);setSmart(null);setSelectedVenue(null);setError(null);curveFlow.reset();fn();};
  const provider=async():Promise<BscProvider>=>{
    const p=await connector?.getProvider() as BscProvider|undefined;
    if(!p || typeof p.request!=="function")throw new Error("Connect a supported wallet first.");return p;
  };
  const getQuote=async()=>{
    if(!availability.available || !bindings || !input || allBusy || submittingRef.current)return;
    const i=input;const gen=++generation.current;
    quoteAbortRef.current?.abort();
    const controller=new AbortController();
    quoteAbortRef.current=controller;
    setQuoting(true);setQuote(null);setSmart(null);setSelectedVenue(null);setError(null);
    try{
      const requestedAt=Date.now();
      if(useSmartQuote && curveConfig){
        const value=await bridgeRequest("/api/bsc/buy/smart-quote",{account:i.account,asset:i.asset,amount:i.amount.toString(),slippageBps:i.slippageBps.toString()},controller.signal) as {ranking?:unknown;quotes?:Record<string,unknown>};
        if(gen!==generation.current || controller.signal.aborted)return;
        const wireRanking=parseSmartRouteRanking(value.ranking);
        const rawQuotes=value.quotes && typeof value.quotes==="object"?value.quotes:{};
        const checkedAt=Date.now();
        const curveQuote=rawQuotes.curve && curveConfig.stableAsset===i.asset
          ? parseCurveSwapQuote(rawQuotes.curve,{chainId:56,pool:curveConfig.pool,adapter:curveConfig.adapter,stableToken:curveConfig.stableToken,susdfrToken:bindings.oft,stableIndex:curveConfig.stableIndex,susdfrIndex:curveConfig.susdfrIndex,stableDecimals:18,susdfrDecimals:18,stableSymbol:curveConfig.stableAsset},{account:i.account,direction:"buy",amountIn:i.amount,slippageBps:i.slippageBps},requestedAt,checkedAt)
          : null;
        const rawDirectQuote=rawQuotes.direct?parseBuyQuote(rawQuotes.direct,bindings,{...i,route:"direct"},requestedAt,checkedAt):null;
        const rawStakeQuote=rawQuotes.stake?parseBuyQuote(rawQuotes.stake,bindings,{...i,route:"stake"},requestedAt,checkedAt):null;
        const {direct:directQuote,stake:stakeQuote,refSharePrice18}=validateBscBuySmartQuotes({
          curve:curveQuote,
          direct:rawDirectQuote,
          stake:rawStakeQuote,
        },{sourceDecimals:sourceAsset(i.asset).decimals});
        const stargateFact=(q:BscBuyQuote|null)=>q?{
          expectedOut:q.expectedBscShares,
          minOut:q.minimumBscShares,
          outputDecimals:18,
          outputSymbol:"sUSDfr",
          nativeFeeWei:q.nativeFee,
          nativeSymbol:"BNB" as const,
          grossOutUsd18:sharesToUsd18(q.expectedBscShares,refSharePrice18),
          feeUsd18:nativeFeeToUsd18(q.nativeFee,DEFAULT_NATIVE_USD_18.BNB),
        }:null;
        const ranking=reconcileSmartRouteRanking(wireRanking,{
          curve:curveQuote?{
            expectedOut:curveQuote.expectedOut,
            minOut:curveQuote.minOut,
            outputDecimals:18,
            outputSymbol:"sUSDfr",
            nativeFeeWei:0n,
            nativeSymbol:"BNB",
            grossOutUsd18:sharesToUsd18(curveQuote.expectedOut,refSharePrice18),
            feeUsd18:0n,
            priceImpactBps:curveQuote.priceImpactBps,
            poolLiquidityUsd18:curveQuote.poolOutLiquidityUsd18,
            depthUtilizationBps:curveQuote.depthUtilizationBps,
          }:null,
          direct:stargateFact(directQuote),
          stake:stargateFact(stakeQuote),
        },"buy");
        setSmart({asset:i.asset,amount:i.amount,slippageBps:i.slippageBps,ranking,curve:curveQuote,direct:directQuote,stake:stakeQuote});
        const quoteFor=(v:SmartRouteVenue|null)=>v==="curve"?curveQuote:v==="direct"?directQuote:v==="stake"?stakeQuote:null;
        const fallbackVenue:SmartRouteVenue|null=curveQuote?"curve":directQuote?"direct":stakeQuote?"stake":null;
        // CRV-WEB-23: when the user explicitly selects a route, never silently fall back if unavailable.
        // Under Auto, preserve an explicit venue-card override across Refresh quote when inputs did not change.
        const manual=manualVenueRef.current;
        const manualOverride=route==="auto" && manual && manual.asset===asset && manual.amount===amount && manual.slippage===slippage && quoteFor(manual.venue) ? manual.venue : null;
        const preferred:SmartRouteVenue|null=
          route==="curve" ? (curveQuote ? "curve" : null)
          : route==="direct" ? (directQuote ? "direct" : null)
          : route==="stake" ? (stakeQuote ? "stake" : null)
          : manualOverride ?? (ranking.recommended && quoteFor(ranking.recommended) ? ranking.recommended : fallbackVenue);
        setSelectedVenue(preferred);
        if(route!=="auto" && !preferred){
          const fallbackMsg=route==="curve"
            ? "Native BSC Curve pool is unavailable for this asset or amount. Switch route to Auto or Ethereum to use Stargate."
            : "Selected purchase route is unavailable for this asset or amount. Switch route to Auto to compare available routes.";
          setError(ranking.routes.find(r=>r.venue===route)?.unavailableReason ?? fallbackMsg);
        }
        setNow(checkedAt);
      }else{
        const value=await bridgeRequest("/api/bsc/buy",{...i,amount:i.amount.toString(),slippageBps:i.slippageBps.toString()},controller.signal) as {quote?:unknown};
        if(gen===generation.current && !controller.signal.aborted){
          const parsed=parseBuyQuote(value.quote,bindings,i,requestedAt,Date.now());
          const implied=parsed.quotedUsdc>0n && parsed.expectedBscShares>0n ? (parsed.quotedUsdc*10n**30n)/parsed.expectedBscShares : 0n;
          const inputDecimals=sourceAsset(parsed.asset).decimals;
          const inputUsd18=inputDecimals===18 ? parsed.amountIn : parsed.amountIn*10n**BigInt(18-inputDecimals);
          const impliedFromInput=inputUsd18>0n && parsed.expectedBscShares>0n ? (inputUsd18*10n**18n)/parsed.expectedBscShares : 0n;
          if(implied<=0n || !isValidSharePriceUsd18(implied) || impliedFromInput<=0n || !isValidSharePriceUsd18(impliedFromInput)){
            throw new Error("BNB Chain quote share price is outside acceptable NAV bounds. Refresh the quote.");
          }
          setQuote(parsed);setNow(Date.now());
        }
      }
    }
    catch(e){if(gen===generation.current && !controller.signal.aborted)setError(message(e));}
    finally{if(quoteAbortRef.current===controller)setQuoting(false);}
  };
  const swapOnBscCurve=async()=>{
    if(!availability.available || !bindings || !curveConfig || !activeSmartCurve || !owner || !smart || allBusy || submittingRef.current)return;
    const q=activeSmartCurve,c=curveConfig,b=bindings,account=owner,amt=smart.amount,slip=smart.slippageBps;
    const submitGen=++submitGenRef.current;
    const isCurrentOwner=()=>submitGenRef.current===submitGen && ownerRef.current?.toLowerCase()===account.toLowerCase();
    submittingRef.current=true;setBusy(true);setError(null);
    const runSwap=async()=>{
      // Pre-approve guards: verify quote integrity, liveness, token balance & BNB gas BEFORE approve().
      const expectedCurve={chainId:56 as const,pool:c.pool,adapter:c.adapter,stableToken:c.stableToken,susdfrToken:b.oft,stableIndex:c.stableIndex,susdfrIndex:c.susdfrIndex,stableDecimals:18,susdfrDecimals:18 as const,stableSymbol:c.stableAsset};
      assertCurveSwapQuote(q,expectedCurve,{account,direction:"buy",amountIn:amt,slippageBps:slip});
      assertCurveQuoteLive(q.validUntil,Date.now());
      const p=await provider();
      if(!isCurrentOwner())return;
      const read=makeBscProxyReadClient();
      const [tokenBal,bnbBal,currentAllowance]=await Promise.all([
        read.readContract({address:c.stableToken,abi:ERC20_APPROVAL_ABI,functionName:"balanceOf",args:[account]}),
        read.getBalance({address:account}),
        read.readContract({address:c.stableToken,abi:ERC20_APPROVAL_ABI,functionName:"allowance",args:[account,c.pool]}),
      ]);
      if(!isCurrentOwner())return;
      if(tokenBal<q.amountIn)throw new Error(`Your ${c.stableAsset} balance is below the quoted amount.`);
      if(bnbBal===0n)throw new Error("You need BNB on BNB Chain to pay gas.");
      if(currentAllowance<q.amountIn){
        const approveData=encodeFunctionData({abi:ERC20_APPROVAL_ABI,functionName:"approve",args:[c.pool,q.amountIn]});
        let approved=false;
        await curveFlow.run({
          call:{to:c.stableToken,data:approveData,value:0n},
          account,provider:p,read,
          checkResult:assertErc20ApproveResult,
          describeError:message,
          onSuccess:()=>{approved=true;},
        });
        if(!approved || !isCurrentOwner())return;
      }
      await curveFlow.run({
        call:{to:q.pool,data:q.calldata,value:0n},
        account,provider:p,read,
        checkResult:(data)=>assertCurveExchangeResult(data,q.minOut),
        describeError:message,
        assertBeforeWallet:()=>{
          assertCurveSwapQuote(q,expectedCurve,{account,direction:"buy",amountIn:amt,slippageBps:slip});
          assertCurveQuoteLive(q.validUntil,Date.now());
        },
        onSuccess:()=>{if(isCurrentOwner()){setBalanceNonce(n=>n+1);setSmart(null);setSelectedVenue(null);setAmount("");}},
      });
    };
    try{
      if(typeof navigator!=="undefined" && navigator.locks && typeof navigator.locks.request==="function"){
        await navigator.locks.request(lockName(account),{ifAvailable:true},async lock=>{
          if(!lock)throw new Error("Another tab is preparing a BNB Chain purchase for this wallet.");
          await runSwap();
        });
      }else{
        await runSwap();
      }
    }catch(e){if(isCurrentOwner())setError(message(e));}
    finally{if(submitGenRef.current===submitGen){submittingRef.current=false;setBusy(false);}}
  };
  const buy=async()=>{
    if(activeSmartCurve){await swapOnBscCurve();return;}
    if(!availability.available || !bindings || !input || !live || !owner || allBusy || submittingRef.current)return;
    const b=bindings,i={...input,route:live.route},q=live,account=owner,gen=++generation.current,submitGen=++submitGenRef.current;
    submittingRef.current=true;setBusy(true);setError(null);
    try{
      if(!navigator.locks)throw new Error("This browser cannot protect a bridge purchase across tabs. Use a browser with Web Locks support.");
      await navigator.locks.request(lockName(account),{ifAvailable:true},async lock=>{
        if(!lock)throw new Error("Another tab is preparing a bridge purchase for this wallet.");
        const port=bscWalletPort(await provider(),account,i.asset);
        await submitBscBuy({bindings:b,input:i,quote:q,port,journal:browserBscJournal(localStorage,b,account),isCurrent:()=>generation.current===gen,onIntent:saved=>{if(generation.current===gen)setIntent(saved);}});
      });
    }catch(e){if(generation.current===gen){if(e instanceof BscSubmissionError)setIntent(e.intent);setError(message(e));}}
    finally{if(submitGenRef.current===submitGen){submittingRef.current=false;setBusy(false);}}
  };
  const recover=async()=>{
    if(!bindings || !owner || !ownIntent || allBusy || submittingRef.current)return;
    const b=bindings,account=owner,submitGen=++submitGenRef.current;
    const isCurrentOwner=()=>submitGenRef.current===submitGen && ownerRef.current?.toLowerCase()===account.toLowerCase();
    submittingRef.current=true;setBusy(true);setError(null);
    try{
      if(!navigator.locks)throw new Error("Browser Web Locks support is required.");
      await navigator.locks.request(lockName(account),{ifAvailable:true},async lock=>{
        if(!lock)throw new Error("Another tab is working on this intent.");
        const journal=browserBscJournal(localStorage,b,account);const saved=journal.load();if(!saved)throw new Error("No saved intent was found.");
        const q=recoverIntentQuote(saved,b);
        if(saved.phase==="source-wallet"){
          const tx=hash(recoveryHash);await verifySourceHash(tx,account,saved.asset,sendCalldata(q.send,q.nativeFee,account),q.nativeFee);
          const next={...saved,sourceHash:tx,phase:"submitted" as const};journal.save(next);if(isCurrentOwner())setIntent(next);return;
        }
        if(saved.phase==="approval-wallet" || saved.phase==="approval-submitted"){
          const tx=saved.approvalHash??hash(recoveryHash);await verifyApprovalHash(tx,account,saved.asset,q.amountIn);
          const submitted:BscIntent={...saved,phase:"approval-submitted",approvalHash:tx};journal.save(submitted);if(isCurrentOwner())setIntent(submitted);
          if(!isCurrentOwner())return;
          await bscWalletPort(await provider(),account,saved.asset).waitApproval(tx);
        }else if(saved.phase!=="preparing")throw new Error("Keep tracking this intent before another purchase.");
        const next={...saved,phase:"stopped" as const,message:"Preparation resolved. Refresh the quote and review a new buy; nothing was submitted automatically."};journal.save(next);if(isCurrentOwner()){setIntent(next);setQuote(null);}
      });
    }catch(e){if(isCurrentOwner())setError(message(e));}finally{if(submitGenRef.current===submitGen){submittingRef.current=false;setBusy(false);}}
  };

  const release=async()=>{
    if(!bindings || !owner || !releasable || allBusy || submittingRef.current)return;
    const b=bindings,account=owner,submitGen=++submitGenRef.current;
    const isCurrentOwner=()=>submitGenRef.current===submitGen && ownerRef.current?.toLowerCase()===account.toLowerCase();
    submittingRef.current=true;setBusy(true);setError(null);
    try{
      if(!navigator.locks)throw new Error("Browser Web Locks support is required.");
      await navigator.locks.request(lockName(account),{ifAvailable:true},async lock=>{
        if(!lock)throw new Error("Another tab is working on this intent.");
        const journal=browserBscJournal(localStorage,b,account);const saved=journal.load();
        if(!saved || !releasableIntent(saved))throw new Error("This saved intent changed. Refresh and check it again.");
        const next=await releaseUnsentIntent({intent:saved,port:bscNonceReader(account),journal});
        if(isCurrentOwner()){setIntent(next);setQuote(null);}
      });
    }catch(e){if(isCurrentOwner())setError(message(e));}finally{if(submitGenRef.current===submitGen){submittingRef.current=false;setBusy(false);}}
  };

  const moveToHistory=async()=>{
    if(!bindings || !owner || !sourceHash || allBusy || submittingRef.current || historyAcknowledgement!==`${owner}:${sourceHash}`)return;
    const account=owner,expected=sourceHash,gen=++generation.current,submitGen=++submitGenRef.current;
    submittingRef.current=true;setBusy(true);setError(null);setQuote(null);
    try{
      if(!navigator.locks)throw new Error("Browser Web Locks support is required.");
      await navigator.locks.request(lockName(account),{ifAvailable:true},lock=>{
        if(!lock)throw new Error("Another tab is working on this transfer.");
        if(generation.current!==gen)return;
        const journal=browserBscJournal(localStorage,bindings,account);
        const archived=journal.moveToHistory(expected);setIntent(archived);setHistory(journal.history());
        setAmount("");setHistoryAcknowledgement("");setTrackingError(null);
      });
    }catch(e){if(generation.current===gen)setError(message(e));}finally{if(submitGenRef.current===submitGen){submittingRef.current=false;setBusy(false);}}
  };
  const refreshHistory=async(record:BscIntent)=>{
    if(!bindings || !owner || !record.sourceHash || record.binding!==bindingId(bindings) || record.profile!==bindings.profile)return;
    const b=bindings,account=owner,tx=record.sourceHash,gen=generation.current;
    historyAbortRef.current?.abort();
    const controller=new AbortController();
    historyAbortRef.current=controller;
    setHistoryBusy(tx);setHistoryError(null);
    try{
      const q=recoverIntentQuote(record,b),previous=record.progress?parseBuyProgress(record.progress):null;
      const result=await bridgeRequest("/api/bsc/buy/status",{binding:bindingId(b),account,asset:record.asset,sourceHash:tx,calldataHash:keccak256(sendCalldata(q.send,q.nativeFee,account)),ethereumCursor:(previous?.ethereumCursor??(q.ethereumBlock.number>20n?q.ethereumBlock.number-20n:0n)).toString(),bscCursor:(previous?.bscCursor??q.bscBlock.number).toString(),...(previous?.composeHash&&!previous.reset?{composeHash:previous.composeHash}:{})},controller.signal) as {progress?:unknown};
      if(controller.signal.aborted || generation.current!==gen)return;
      const p=parseBuyProgress(result.progress);
      if(!navigator.locks)throw new Error("Browser Web Locks support is required.");
      await navigator.locks.request(lockName(account),{ifAvailable:true},lock=>{
        if(!lock)throw new Error("Another request is using this wallet. Refresh history again after it finishes.");
        if(controller.signal.aborted || generation.current!==gen)return;
        const journal=browserBscJournal(localStorage,b,account);
        if(!journal.updateHistory(record.binding,tx,p,record))return;
        setHistory(journal.history());
      });
    }catch(e){if(!controller.signal.aborted && generation.current===gen)setHistoryError(message(e));}
    finally{if(historyAbortRef.current===controller)setHistoryBusy(null);}
  };

  return <div className="flex min-w-0 flex-1 flex-col" aria-label={`${mintMode?"Mint and bridge":"Buy sUSDfr"} on ${network.bscLabel}`}>
    <p className="mt-3 text-[13px] leading-relaxed text-ink-muted">{mintMode?<>Deposit {network.testnet?"test USDT":"USDC or USDT"} on {network.bscLabel}. LayerZero delivers it to {network.ethereumLabel}, where USDC received after conversion mints USDfr 1:1 and stakes it. Receive bridged sUSDfr back on {network.bscLabel}. Your wallet must be allowlisted.</>:useSmartQuote?<>Pay USDC or USDT on {network.bscLabel}. Smart routing compares the instant native {network.bscLabel} Curve pool (sUSDfr/{curveConfig!.stableAsset}) against Stargate → {network.ethereumLabel} market liquidity for your exact trade size.</>:<>Pay {network.testnet?"testnet USDT":"USDC or USDT"} on {network.bscLabel}. Buy through the {network.ethereumLabel} market and receive bridged sUSDfr back on {network.bscLabel}.</>}</p>
    <div className="action-card-route action-card-route--buy mt-5" aria-label={`${network.bscLabel} stablecoin to ${network.ethereumLabel} ${mintMode?"primary mint":"market"} to ${network.bscLabel} sUSDfr`}>
      <span><b>{asset}</b><small>{network.bscLabel}</small></span><i aria-hidden><em/></i><span className="action-card-route__core"><b>{mintMode?"Mint 1:1":activeSmartCurve?"Curve Pool":"Market"}</b><small>{activeSmartCurve?network.bscLabel:network.ethereumLabel}</small></span><i aria-hidden><em/></i><span><b>sUSDfr</b><small>{network.bscLabel}</small></span>
    </div>
    {!availability.available?<p role="status" className="mt-4 rounded-xl border border-line p-3 text-[12px] leading-relaxed text-warn">{availability.message}</p>:null}
    <div className="mt-5 grid min-w-0 grid-cols-2 gap-3">
      <label className="min-w-0 text-[12px] font-semibold" htmlFor={`${id}-asset`}>You pay<select id={`${id}-asset`} value={asset} disabled={allBusy||quoting||pending} onChange={e=>{assetTouchedRef.current=true;edit(()=>setAsset(e.target.value as BscAsset));}} className="op-field mt-1 w-full px-3 py-2">{supportedBscAssets().map(asset=><option key={asset}>{asset}</option>)}</select></label>
      <label className="min-w-0 text-[12px] font-semibold" htmlFor={`${id}-slippage`}>Slippage limit<select id={`${id}-slippage`} value={slippage} disabled={allBusy||quoting||pending} onChange={e=>edit(()=>setSlippage(e.target.value))} className="op-field mt-1 w-full px-3 py-2"><option value="5">0.05%</option><option value="10">0.1%</option><option value="50">0.5%</option><option value="100">1%</option><option value="300">3%</option></select></label>
    </div>
    <div className="mt-4 flex min-w-0 flex-wrap items-center justify-between gap-2">
      <label htmlFor={`${id}-amount`} className="text-[12px] font-semibold">Amount on {network.bscLabel}</label>
      <button type="button" disabled={!active||!bindings||allBusy||quoting||pending||maximum===null||maximum===0n} onClick={()=>{if(!allBusy&&!quoting&&!pending&&active&&bindings&&maximum!==null&&maximum>0n){assetTouchedRef.current=true;edit(()=>setAmount(formatUnits(maximum,sourceAsset(asset).decimals)));}}} aria-label={`Use maximum ${asset} balance`} className="u-link min-h-8 px-2 text-[12px] disabled:cursor-not-allowed disabled:opacity-40">Max</button>
    </div>
    <input id={`${id}-amount`} value={amount} onChange={e=>{if(e.target.value.trim()!=="")assetTouchedRef.current=true;edit(()=>setAmount(e.target.value));}} disabled={allBusy||quoting||pending} inputMode="decimal" autoComplete="off" placeholder="0.00" className="op-field mt-1 min-w-0 w-full px-4 py-3 font-mono text-[16px]"/>
    <p role="status" aria-label={`${asset} balance on ${network.bscLabel}`} className="mt-1.5 text-[11.5px] text-ink-muted [overflow-wrap:anywhere]">
      Balance: {balance.balance!==undefined?`${formatUnits(balance.balance,sourceAsset(asset).decimals)} ${asset}`:balance.status==="loading"?"Loading…":balance.status==="unavailable"?"Unavailable":balance.status==="disconnected"?"Connect a wallet":"—"}
    </p>
    {!mintMode?<>
    <label htmlFor={`${id}-route`} className="mt-4 text-[12px] font-semibold">{useSmartQuote?"Purchase route":`${network.ethereumLabel} purchase route`}</label>
    <select id={`${id}-route`} value={route} disabled={allBusy||quoting||pending} onChange={e=>edit(()=>setRoute(e.target.value as BuyRoute|"auto"|"curve"))} className="op-field mt-1 min-w-0 w-full px-3 py-2 text-[12px]">
      {useSmartQuote?<option value="auto">Auto (best route across Curve &amp; Ethereum)</option>:null}
      {useSmartQuote?<option value="curve">Native BSC Curve pool (instant)</option>:null}
      <option value="direct">Buy sUSDfr directly</option>
      <option value="stake">Buy USDfr and stake</option>
    </select>
    </>:null}
    {useSmartQuote && smart ? <SmartRouteComparison ranking={smart.ranking} selectedVenue={selectedVenue} onSelectVenue={v=>{setSelectedVenue(v);setError(null);if(route!=="auto" && (v==="curve" || v==="direct" || v==="stake")){setRoute(v);manualVenueRef.current=null;}else{manualVenueRef.current={venue:v,asset,amount,slippage};}}} disabled={allBusy||quoting||pending} label="BNB Chain purchase routes"/> : null}
    {activeSmartCurve?<dl className="mt-4 space-y-2 border-y border-line py-3 text-[12px]">
      <QuoteRow label="Selected venue" value={`BSC Curve Pool (sUSDfr/${curveConfig!.stableAsset})`}/>
      <QuoteRow label={`Expected on ${network.bscLabel}`} value={`${formatUnits(activeSmartCurve.expectedOut,18)} sUSDfr`}/>
      <QuoteRow label={`Minimum on ${network.bscLabel}`} value={`${formatUnits(activeSmartCurve.minOut,18)} sUSDfr`}/>
      <QuoteRow label="Oracle NAV rate" value={`$${Number(formatUnits(activeSmartCurve.oracleRate18,18)).toFixed(6)}`}/>
      <QuoteRow label="Bridge message fee" value="None (single BNB Chain swap)"/>
      <QuoteRow label="Quote" value={`${Math.max(0,Math.ceil((activeSmartCurve.validUntil!-clockMs)/1000))}s remaining`}/>
    </dl>:expiredSmartCurve?<p role="status" className="mt-4 text-[12px] text-warn">Curve quote expired. Refresh quote before swapping.</p>:displayedStargateQuote?<dl className="mt-4 space-y-2 border-y border-line py-3 text-[12px]">
      <QuoteRow label={`Expected on ${network.bscLabel}`} value={`${formatUnits(displayedStargateQuote.expectedBscShares,18)} sUSDfr`}/>
      <QuoteRow label={`Minimum on ${network.bscLabel}`} value={`${formatUnits(displayedStargateQuote.minimumBscShares,18)} sUSDfr`}/>
      <QuoteRow label="Message fee you pay" value={`${formatUnits(displayedStargateQuote.nativeFee,18)} BNB`}/>
      <QuoteRow label="Return/refund funding (included)" value={`${formatUnits(displayedStargateQuote.composeValueWei,18)} ETH`}/>
      <QuoteRow label="Estimated refund at this quote" value={`${formatUnits(displayedStargateQuote.estimatedRefundBscAmount,sourceAsset(asset).decimals)} ${asset}`}/>
      {displayedStargateQuote.sourceDustRemainder>0n?<QuoteRow label="Dust left in your wallet" value={`${formatUnits(displayedStargateQuote.sourceDustRemainder,sourceAsset(asset).decimals)} ${asset}`}/>:null}
      <QuoteRow label="Quote" value={live?`${Math.max(0,Math.ceil((live.validUntil!-clockMs)/1000))}s remaining`:"Expired; refresh before buying"}/>
    </dl>:null}
    <p className="mt-3 text-[11.5px] leading-relaxed text-ink-faint">{activeSmartCurve?"Instant local Curve swaps settle in one BNB Chain transaction using the latest relayed Ethereum NAV rate. Larger orders automatically route cross-chain when deeper Ethereum liquidity is more efficient.":mintMode?"This is an asynchronous primary mint. The 1:1 rate applies to USDC received after bridge and conversion fees. A failed mint may refund less after fees. A compliance hold may freeze funds, and delayed execution may need extra gas or message funding. Unused compose funding stays in the Ethereum composer for governance recovery.":"This is an asynchronous market purchase. A failed purchase may refund less after fees. A compliance hold may freeze funds, and delayed execution may need extra gas or message funding. Unused compose funding stays in the "+network.ethereumLabel+" composer for governance recovery."}</p>
    {!owner?<p className="mt-4 text-[12px] text-ink-muted">Connect a wallet to request a quote.</p>:chainId!==network.bscChainId?<>
      <button type="button" disabled={allBusy||quoting} className="op-action mt-4 w-full px-5 py-2.5 text-[13px]" onClick={()=>{setError(null);void provider().then(switchToBsc).catch(e=>setError(message(e)));}}>Switch wallet to {network.bscLabel}</button>
      {network.testnet?<details className="mt-3 rounded-xl border border-line p-3 text-[12px] leading-relaxed"><summary className="cursor-pointer font-semibold">BNB Chain Testnet setup</summary>
        <p className="mt-2">In Rabby, open More or Settings, then Add Custom Network. Add chain97 and select it for this website.</p>
        <dl className="mt-2 space-y-1"><QuoteRow label="Network" value={network.bscLabel}/><QuoteRow label="Chain ID" value="97"/><QuoteRow label="Currency" value="tBNB"/>{walletSetup?<QuoteRow label="Public RPC" value={walletSetup.rpcUrls[0]}/>:null}<QuoteRow label="Explorer" value={network.bscExplorer}/></dl>
        {walletSetup && connector?.id!=="walletConnect"?<button type="button" disabled={allBusy||quoting} className="op-action mt-3 w-full px-3 py-2" onClick={()=>{setError(null);void provider().then(addBscTestnetNetwork).catch(e=>setError(message(e)));}}>Add BNB Chain Testnet to wallet</button>:null}
        <a className="u-link mt-3 block" href="https://docs.bnbchain.org/bnb-smart-chain/developers/wallet-configuration/" target="_blank" rel="noopener noreferrer">Official network settings ↗</a>
      </details>:null}
    </>:null}
    <div className="mt-4 grid grid-cols-2 gap-3"><button type="button" onClick={()=>void getQuote()} disabled={!availability.available||!bindings||!input||allBusy||quoting||pending||!active} className="op-action px-3 py-2.5 text-[12px]">{quoting?"Quoting…":busy?"Preparing…":quote||smart?"Refresh quote":"Get quote"}</button><button type="button" onClick={()=>void buy()} disabled={!availability.available||(!live && !activeSmartCurve)||!bindings||chainId!==network.bscChainId||allBusy||quoting||pending||!active} className="op-action px-3 py-2.5 text-[12px]">{activeSmartCurve?"Swap on BSC Curve":`${mintMode?"Mint and bridge on":"Buy on"} ${network.bscLabel}`}</button></div>
    {live?<p className="mt-2 text-[11.5px] leading-relaxed text-ink-muted">Your first purchase needs a token approval first; after it confirms, refresh the quote and confirm again.</p>:null}
    <BscStatusLine status={curveFlow.status} explorer={network.bscExplorer} onStopWaiting={curveFlow.stopWaiting}/>
    {ownIntent&&!ownIntent.trackingOnly?<BscTransferRecord intent={ownIntent}>
      {ownIntent.profile!==bindings?.profile?<p className="mt-2">This saved transfer belongs to {intentNetwork.ethereumLabel} / {intentNetwork.bscLabel}. Its recovery record keeps the original network and deployment.</p>:null}
      {movable?<div className="mt-3 border-t border-line pt-3">
        <p>Move this submitted transfer to history to free the form. It stays pending and may still complete. This does not cancel, refund or resend it. Any new purchase is separate.</p>
        <label className="mt-2 flex items-start gap-2"><input type="checkbox" checked={historyAcknowledgement===`${owner}:${sourceHash}`} onChange={e=>setHistoryAcknowledgement(e.target.checked?`${owner}:${sourceHash}`:"")} disabled={allBusy}/><span>I understand this transfer may still complete</span></label>
        <button type="button" onClick={()=>void moveToHistory()} disabled={allBusy||historyAcknowledgement!==`${owner}:${sourceHash}`} className="u-link mt-2 min-h-9 disabled:opacity-40">Move to transfer history</button>
      </div>:null}
      {releasable&&releaseAt!==null?now!==null&&now>=releaseAt?<div className="mt-3 border-t border-line pt-3">
        <p>If your wallet never sent a transaction from this prompt, release it. This page checks that this wallet&apos;s transaction count has not moved since the prompt opened{releasable.nonceAtHandoff===undefined?"; this record was saved before that count was kept, so only this warning applies":""}. If a transaction from that prompt confirms later, this page will not track it.</p>
        <button type="button" onClick={()=>void release()} disabled={allBusy} className="u-link mt-2 min-h-9">I did not send this</button>
      </div>:<p className="mt-2 text-[11.5px] text-ink-muted">If your wallet never sends this, you can release it here from {new Date(releaseAt).toISOString().replace("T"," ").replace(/\.\d{3}Z$/," UTC")}.</p>:null}
      {pending&&!ownIntent.sourceHash?<><p className="mt-2">Resolve this saved intent before another purchase. Checking it never submits the buy automatically.</p>{["source-wallet","approval-wallet"].includes(ownIntent.phase)?<label className="mt-2 block" htmlFor={`${id}-recovery`}>Transaction hash from your wallet<input id={`${id}-recovery`} value={recoveryHash} onChange={e=>setRecoveryHash(e.target.value)} maxLength={66} className="op-field mt-1 w-full min-w-0 px-2 py-2 font-mono text-[11px]" placeholder="0x…"/></label>:null}<button type="button" onClick={()=>void recover()} disabled={allBusy} className="u-link mt-2 min-h-9">{ownIntent.phase==="preparing"?"Resolve interrupted preparation":"Check recorded transaction"}</button></>:null}
    </BscTransferRecord>:null}
    {ownHistory.length?<details className="mt-4 min-w-0 border-t border-line pt-3" open>
      <summary className="cursor-pointer text-[13px] font-semibold">Transfer history ({ownHistory.length})</summary>
      <p className="mt-2 text-[11.5px] text-ink-muted">These records remain available after a reload. Saved status is the last recorded observation; check LayerZero or refresh it for the latest state.</p>
      {ownHistory.map(record=><BscTransferRecord key={`${record.binding}:${record.sourceHash}`} intent={record}>
        {bindings&&record.binding===bindingId(bindings)&&record.profile===bindings?.profile?<button type="button" className="u-link mt-2 min-h-9" disabled={historyBusy!==null} onClick={()=>void refreshHistory(record)}>{historyBusy===record.sourceHash?"Checking status…":"Refresh saved transfer"}</button>:<p className="mt-2">This record uses an earlier network or deployment. Use its original LayerZero links and recovery record.</p>}
      </BscTransferRecord>)}
      {historyError?<p role="status" className="mt-2 text-[12px] text-warn [overflow-wrap:anywhere]">History status unavailable: {historyError} Your saved transfer was retained.</p>:null}
    </details>:null}
    {error?<p role="alert" className="mt-3 text-[12px] leading-relaxed text-danger [overflow-wrap:anywhere]">{error}</p>:null}
    {trackingError?<p role="status" className="mt-3 text-[12px] leading-relaxed text-warn [overflow-wrap:anywhere]">Status unavailable: {trackingError} Keep the recorded identifiers; no replacement was sent.</p>:null}
  </div>;
}
function QuoteRow({label,value}:{label:string;value:string}){return <div className="flex min-w-0 flex-wrap justify-between gap-x-3 gap-y-1"><dt className="text-ink-faint">{label}</dt><dd className="min-w-0 font-mono text-right [overflow-wrap:anywhere]">{value}</dd></div>;}
