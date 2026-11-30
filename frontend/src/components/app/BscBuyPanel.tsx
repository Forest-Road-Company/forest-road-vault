"use client";

import {useEffect,useId,useRef,useState} from "react";
import {formatUnits,keccak256,parseUnits} from "viem";
import {useAccount} from "wagmi";
import {bridgeNetworkFor,getBridgeNetwork} from "@/lib/bscNetworks";
import {sourceAsset,sourceAmountStep,supportedBscAssets,bindingId,hash,parseBindings,sendCalldata,type BscAsset,type BridgeBindings,type BuyRoute} from "@/lib/bscBridge";
import {bridgeRequest,bscNonceReader,bscWalletPort,switchToBsc,verifyApprovalHash,verifySourceHash,type BscProvider} from "@/lib/bscBuyClient";
import {bridgeJson,parseBuyInput,parseBuyQuote,type BscBuyQuote,type BuyInput} from "@/lib/bscBuyQuote";
import {parseBuyProgress} from "@/lib/bscBuyStatus";
import {BscSubmissionError,browserBscJournal,isIntentBlocking,canMoveIntentToHistory,recoverIntentQuote,releasableIntent,releaseAvailableAt,releaseUnsentIntent,submitBscBuy,type BscIntent} from "@/lib/bscBuyWallet";
import {bscErrorMessage} from "@/lib/bscBridgeError";
import {BscTransferRecord} from "./BscTransferRecord";
import {bridgePurchaseAvailability} from "@/lib/bscBridgeAvailability";
import {BSC_PROGRESS as PROGRESS} from "@/lib/bscBuyRecovery";
import {useBscTokenBalance} from "@/lib/useBscTokenBalance";

import {addBscTestnetNetwork,bscTestnetWalletSetup} from "@/lib/bscWalletNetworkSetup";

const message=bscErrorMessage;
function lockName(owner:string){return `frv-bsc-buy:${owner.toLowerCase()}`;}

export function BscBuyPanel({active,mode="buy"}:{active:boolean;mode?:"buy"|"mint"}){
  const mintMode=mode==="mint";
  const network=getBridgeNetwork();
  // W-D4 (1): the server may answer with purchases closed while saved transfers stay trackable.
  const [serverAvailability,setServerAvailability]=useState<{available:boolean;message?:string}|null>(null);
  const localAvailability=bridgePurchaseAvailability(network.id);
  const availability=serverAvailability && !serverAvailability.available?serverAvailability:localAvailability;
  const walletSetup=bscTestnetWalletSetup();
  const {address:owner,chainId,connector}=useAccount();const id=useId();
  const [bindings,setBindings]=useState<BridgeBindings|null>(null);
  const [error,setError]=useState<string|null>(null);const [trackingError,setTrackingError]=useState<string|null>(null);
  const [asset,setAsset]=useState<BscAsset>(()=>supportedBscAssets()[0]);const [route,setRoute]=useState<BuyRoute>(mintMode?"mint":"direct");
  const [amount,setAmount]=useState("");const [slippage,setSlippage]=useState("5");
  const [quote,setQuote]=useState<BscBuyQuote|null>(null);const [busy,setBusy]=useState(false);const [now,setNow]=useState(Date.now);
  const [intent,setIntent]=useState<BscIntent|null>(null);
  const [history,setHistory]=useState<BscIntent[]>([]);const [historyBusy,setHistoryBusy]=useState<string|null>(null);
  const [historyError,setHistoryError]=useState<string|null>(null);const [historyAcknowledgement,setHistoryAcknowledgement]=useState("");
  const [recoveryHash,setRecoveryHash]=useState("");const generation=useRef(0);
  useEffect(()=>{
    const invalidate=()=>{generation.current++;};
    invalidate();return invalidate;
  },[owner,chainId,active]);
  useEffect(()=>{if(!quote || !active)return;const timer=window.setInterval(()=>setNow(Date.now()),1000);return ()=>window.clearInterval(timer);},[quote,active]);
  const releaseWaiting=intent!==null && releasableIntent(intent);
  useEffect(()=>{if(!releaseWaiting)return;const timer=window.setInterval(()=>setNow(Date.now()),1000);return ()=>window.clearInterval(timer);},[releaseWaiting]);
  useEffect(()=>{
    const controller=new AbortController();
    void (async()=>{try{const data=await bridgeRequest("/api/bsc/buy",undefined,controller.signal) as {bindings?:unknown;availability?:unknown};const b=parseBindings(data.bindings);
      const a=data.availability as {available?:unknown;message?:unknown}|undefined;
      if(!controller.signal.aborted){setBindings(b);setServerAvailability(a && a.available===false?{available:false,message:typeof a.message==="string"?a.message.slice(0,300):"New purchases are closed."}:{available:true});}}
      catch(e){if(!controller.signal.aborted)setError(message(e));}})();
    return ()=>controller.abort();
  },[]);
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
  const balance=useBscTokenBalance(owner,asset,active,`${sourceHash??""}:${progress?.phase??""}`);
  const sourceStep=sourceAmountStep(asset);
  const maximum=balance.balance===undefined?null:balance.balance/sourceStep*sourceStep;
  useEffect(()=>{
    if(!bindings || !owner || !sourceHash)return;
    const controller=new AbortController();let running=false;let done=false;
    const journal=browserBscJournal(localStorage,bindings,owner);
    const poll=async()=>{
      if(running || done || controller.signal.aborted)return;running=true;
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
    void poll();const timer=window.setInterval(()=>void poll(),4000);
    return ()=>{controller.abort();window.clearInterval(timer);};
  },[bindings,owner,sourceHash]);

  let input:BuyInput|null=null;
  try{if(owner && new RegExp(`^(?:0|[1-9][0-9]*)(?:\\.[0-9]{0,${sourceAsset(asset).decimals}})?$`).test(amount))input=parseBuyInput({account:owner,asset,route,amount:parseUnits(amount,sourceAsset(asset).decimals).toString(),slippageBps:slippage});}catch{/* Incomplete user input has no quote or transaction. */}
  // BP-W1-10: liveness on the browser's own clock, from the moment it asked for the quote.
  const live=quote && input && quote.account.toLowerCase()===input.account.toLowerCase() && quote.asset===asset && quote.route===route && quote.amountRequested===input.amount && quote.validUntil!==undefined && now<quote.validUntil?quote:null;
  // BP-W2-01: "I did not send this", for a prompt that never produced a hash, from the intent's own time.
  const releasable=releasableIntent(ownIntent)?ownIntent:null;
  const releaseAt=releasable?releaseAvailableAt(releasable):null;
  const pending=isIntentBlocking(ownIntent);
  const movable=canMoveIntentToHistory(ownIntent);
  const ownHistory=history.filter(v=>v.account.toLowerCase()===owner?.toLowerCase());
  const edit=(fn:()=>void)=>{generation.current++;setQuote(null);setError(null);fn();};
  const provider=async():Promise<BscProvider>=>{
    const p=await connector?.getProvider() as BscProvider|undefined;
    if(!p || typeof p.request!=="function")throw new Error("Connect a supported wallet first.");return p;
  };
  const getQuote=async()=>{
    if(!availability.available || !bindings || !input)return;const i=input;const gen=++generation.current;setBusy(true);setQuote(null);setError(null);
    try{const requestedAt=Date.now();const value=await bridgeRequest("/api/bsc/buy",{...i,amount:i.amount.toString(),slippageBps:i.slippageBps.toString()}) as {quote?:unknown};if(gen===generation.current){setQuote(parseBuyQuote(value.quote,bindings,i,requestedAt,Date.now()));setNow(Date.now());}}
    catch(e){if(gen===generation.current)setError(message(e));}finally{setBusy(false);}
  };
  const buy=async()=>{
    if(!availability.available || !bindings || !input || !live || !owner)return;
    const b=bindings,i=input,q=live,account=owner,gen=++generation.current;setBusy(true);setError(null);
    try{
      if(!navigator.locks)throw new Error("This browser cannot protect a bridge purchase across tabs. Use a browser with Web Locks support.");
      await navigator.locks.request(lockName(account),{ifAvailable:true},async lock=>{
        if(!lock)throw new Error("Another tab is preparing a bridge purchase for this wallet.");
        const port=bscWalletPort(await provider(),account,i.asset);
        await submitBscBuy({bindings:b,input:i,quote:q,port,journal:browserBscJournal(localStorage,b,account),isCurrent:()=>generation.current===gen,onIntent:saved=>{if(generation.current===gen)setIntent(saved);}});
      });
    }catch(e){if(generation.current===gen){if(e instanceof BscSubmissionError)setIntent(e.intent);setError(message(e));}}
    finally{setBusy(false);}
  };
  const recover=async()=>{
    if(!bindings || !owner || !ownIntent)return;const b=bindings,account=owner;setBusy(true);setError(null);
    try{
      if(!navigator.locks)throw new Error("Browser Web Locks support is required.");
      await navigator.locks.request(lockName(account),{ifAvailable:true},async lock=>{
        if(!lock)throw new Error("Another tab is working on this intent.");
        const journal=browserBscJournal(localStorage,b,account);const saved=journal.load();if(!saved)throw new Error("No saved intent was found.");
        const q=recoverIntentQuote(saved,b);
        if(saved.phase==="source-wallet"){
          const tx=hash(recoveryHash);await verifySourceHash(tx,account,saved.asset,sendCalldata(q.send,q.nativeFee,account),q.nativeFee);
          const next={...saved,sourceHash:tx,phase:"submitted" as const};journal.save(next);setIntent(next);return;
        }
        if(saved.phase==="approval-wallet" || saved.phase==="approval-submitted"){
          const tx=saved.approvalHash??hash(recoveryHash);await verifyApprovalHash(tx,account,saved.asset,q.amountIn);
          const submitted:BscIntent={...saved,phase:"approval-submitted",approvalHash:tx};journal.save(submitted);setIntent(submitted);
          await bscWalletPort(await provider(),account,saved.asset).waitApproval(tx);
        }else if(saved.phase!=="preparing")throw new Error("Keep tracking this intent before another purchase.");
        const next={...saved,phase:"stopped" as const,message:"Preparation resolved. Refresh the quote and review a new buy; nothing was submitted automatically."};journal.save(next);setIntent(next);setQuote(null);
      });
    }catch(e){setError(message(e));}finally{setBusy(false);}
  };

  const release=async()=>{
    if(!bindings || !owner || !releasable)return;const b=bindings,account=owner;setBusy(true);setError(null);
    try{
      if(!navigator.locks)throw new Error("Browser Web Locks support is required.");
      await navigator.locks.request(lockName(account),{ifAvailable:true},async lock=>{
        if(!lock)throw new Error("Another tab is working on this intent.");
        const journal=browserBscJournal(localStorage,b,account);const saved=journal.load();
        if(!saved || !releasableIntent(saved))throw new Error("This saved intent changed. Refresh and check it again.");
        setIntent(await releaseUnsentIntent({intent:saved,port:bscNonceReader(account),journal}));setQuote(null);
      });
    }catch(e){setError(message(e));}finally{setBusy(false);}
  };

  const moveToHistory=async()=>{
    if(!bindings || !owner || !sourceHash || busy || historyAcknowledgement!==`${owner}:${sourceHash}`)return;
    const account=owner,expected=sourceHash,gen=++generation.current;setBusy(true);setError(null);setQuote(null);
    try{
      if(!navigator.locks)throw new Error("Browser Web Locks support is required.");
      await navigator.locks.request(lockName(account),{ifAvailable:true},lock=>{
        if(!lock)throw new Error("Another tab is working on this transfer.");
        if(generation.current!==gen)return;
        const journal=browserBscJournal(localStorage,bindings,account);
        const archived=journal.moveToHistory(expected);setIntent(archived);setHistory(journal.history());
        setAmount("");setHistoryAcknowledgement("");setTrackingError(null);
      });
    }catch(e){if(generation.current===gen)setError(message(e));}finally{setBusy(false);}
  };
  const refreshHistory=async(record:BscIntent)=>{
    if(!bindings || !owner || !record.sourceHash || record.binding!==bindingId(bindings) || record.profile!==bindings.profile)return;
    const b=bindings,account=owner,tx=record.sourceHash,gen=generation.current;
    setHistoryBusy(tx);setHistoryError(null);
    try{
      const q=recoverIntentQuote(record,b),previous=record.progress?parseBuyProgress(record.progress):null;
      const result=await bridgeRequest("/api/bsc/buy/status",{binding:bindingId(b),account,asset:record.asset,sourceHash:tx,calldataHash:keccak256(sendCalldata(q.send,q.nativeFee,account)),ethereumCursor:(previous?.ethereumCursor??(q.ethereumBlock.number>20n?q.ethereumBlock.number-20n:0n)).toString(),bscCursor:(previous?.bscCursor??q.bscBlock.number).toString(),...(previous?.composeHash&&!previous.reset?{composeHash:previous.composeHash}:{})}) as {progress?:unknown};
      const p=parseBuyProgress(result.progress);
      if(!navigator.locks)throw new Error("Browser Web Locks support is required.");
      await navigator.locks.request(lockName(account),{ifAvailable:true},lock=>{
        if(!lock)throw new Error("Another request is using this wallet. Refresh history again after it finishes.");
        if(generation.current!==gen)return;
        const journal=browserBscJournal(localStorage,b,account);
        if(!journal.updateHistory(record.binding,tx,p,record))return;
        setHistory(journal.history());
      });
    }catch(e){if(generation.current===gen)setHistoryError(message(e));}finally{setHistoryBusy(null);}
  };

  return <div className="flex min-w-0 flex-1 flex-col" aria-label={`${mintMode?"Mint and bridge":"Buy sUSDfr"} on ${network.bscLabel}`}>
    <p className="mt-3 text-[13px] leading-relaxed text-ink-muted">{mintMode?<>Deposit {network.testnet?"test USDT":"USDC or USDT"} on {network.bscLabel}. LayerZero delivers it to {network.ethereumLabel}, where USDC received after conversion mints USDfr 1:1 and stakes it. Receive bridged sUSDfr back on {network.bscLabel}. Your wallet must be allowlisted.</>:<>Pay {network.testnet?"testnet USDT":"USDC or USDT"} on {network.bscLabel}. Buy through the {network.ethereumLabel} market and receive bridged sUSDfr back on {network.bscLabel}.</>}</p>
    <div className="action-card-route action-card-route--buy mt-5" aria-label={`${network.bscLabel} stablecoin to ${network.ethereumLabel} ${mintMode?"primary mint":"market"} to ${network.bscLabel} sUSDfr`}>
      <span><b>{asset}</b><small>{network.bscLabel}</small></span><i aria-hidden><em/></i><span className="action-card-route__core"><b>{mintMode?"Mint 1:1":"Market"}</b><small>{network.ethereumLabel}</small></span><i aria-hidden><em/></i><span><b>sUSDfr</b><small>{network.bscLabel}</small></span>
    </div>
    {!availability.available?<p role="status" className="mt-4 rounded-xl border border-line p-3 text-[12px] leading-relaxed text-warn">{availability.message}</p>:null}
    <div className="mt-5 grid min-w-0 grid-cols-2 gap-3">
      <label className="min-w-0 text-[12px] font-semibold" htmlFor={`${id}-asset`}>You pay<select id={`${id}-asset`} value={asset} disabled={busy||pending} onChange={e=>edit(()=>setAsset(e.target.value as BscAsset))} className="op-field mt-1 w-full px-3 py-2">{supportedBscAssets().map(asset=><option key={asset}>{asset}</option>)}</select></label>
      <label className="min-w-0 text-[12px] font-semibold" htmlFor={`${id}-slippage`}>Slippage limit<select id={`${id}-slippage`} value={slippage} disabled={busy||pending} onChange={e=>edit(()=>setSlippage(e.target.value))} className="op-field mt-1 w-full px-3 py-2"><option value="5">0.05%</option><option value="10">0.1%</option><option value="50">0.5%</option><option value="100">1%</option><option value="300">3%</option></select></label>
    </div>
    <div className="mt-4 flex min-w-0 flex-wrap items-center justify-between gap-2">
      <label htmlFor={`${id}-amount`} className="text-[12px] font-semibold">Amount on {network.bscLabel}</label>
      <button type="button" disabled={!active||busy||pending||maximum===null||maximum===0n} onClick={()=>{if(!busy&&!pending&&active&&maximum!==null&&maximum>0n)edit(()=>setAmount(formatUnits(maximum,sourceAsset(asset).decimals)));}} aria-label={`Use maximum ${asset} balance`} className="u-link min-h-8 px-2 text-[12px] disabled:cursor-not-allowed disabled:opacity-40">Max</button>
    </div>
    <input id={`${id}-amount`} value={amount} onChange={e=>edit(()=>setAmount(e.target.value))} disabled={busy||pending} inputMode="decimal" autoComplete="off" placeholder="0.00" className="op-field mt-1 min-w-0 w-full px-4 py-3 font-mono text-[16px]"/>
    <p role="status" aria-label={`${asset} balance on ${network.bscLabel}`} className="mt-1.5 text-[11.5px] text-ink-muted [overflow-wrap:anywhere]">
      Balance: {balance.balance!==undefined?`${formatUnits(balance.balance,sourceAsset(asset).decimals)} ${asset}`:balance.status==="loading"?"Loading…":balance.status==="unavailable"?"Unavailable":balance.status==="disconnected"?"Connect a wallet":"—"}
    </p>
    {!mintMode?<>
    <label htmlFor={`${id}-route`} className="mt-4 text-[12px] font-semibold">{network.ethereumLabel} purchase route</label>
    <select id={`${id}-route`} value={route} disabled={busy||pending} onChange={e=>edit(()=>setRoute(e.target.value as BuyRoute))} className="op-field mt-1 min-w-0 w-full px-3 py-2 text-[12px]"><option value="direct">Buy sUSDfr directly</option><option value="stake">Buy USDfr and stake</option></select>
    </>:null}
    {quote?<dl className="mt-4 space-y-2 border-y border-line py-3 text-[12px]">
      <QuoteRow label={`Expected on ${network.bscLabel}`} value={`${formatUnits(quote.expectedBscShares,18)} sUSDfr`}/>
      <QuoteRow label={`Minimum on ${network.bscLabel}`} value={`${formatUnits(quote.minimumBscShares,18)} sUSDfr`}/>
      <QuoteRow label="Message fee you pay" value={`${formatUnits(quote.nativeFee,18)} BNB`}/>
      <QuoteRow label="Return/refund funding (included)" value={`${formatUnits(quote.composeValueWei,18)} ETH`}/>
      <QuoteRow label="Estimated refund at this quote" value={`${formatUnits(quote.estimatedRefundBscAmount,sourceAsset(asset).decimals)} ${asset}`}/>
      {quote.sourceDustRemainder>0n?<QuoteRow label="Dust left in your wallet" value={`${formatUnits(quote.sourceDustRemainder,sourceAsset(asset).decimals)} ${asset}`}/>:null}
      <QuoteRow label="Quote" value={live?`${Math.max(0,Math.ceil((live.validUntil!-now)/1000))}s remaining`:"Expired; refresh before buying"}/>
    </dl>:null}
    <p className="mt-3 text-[11.5px] leading-relaxed text-ink-faint">{mintMode?"This is an asynchronous primary mint. The 1:1 rate applies to USDC received after bridge and conversion fees. A failed mint may refund less after fees.":"This is an asynchronous market purchase. A failed purchase may refund less after fees."} A compliance hold may freeze funds, and delayed execution may need extra gas or message funding. Unused compose funding stays in the {network.ethereumLabel} composer for governance recovery.</p>
    {!owner?<p className="mt-4 text-[12px] text-ink-muted">Connect a wallet to request a quote.</p>:chainId!==network.bscChainId?<>
      <button type="button" disabled={busy} className="op-action mt-4 w-full px-5 py-2.5 text-[13px]" onClick={()=>{setError(null);void provider().then(switchToBsc).catch(e=>setError(message(e)));}}>Switch wallet to {network.bscLabel}</button>
      {network.testnet?<details className="mt-3 rounded-xl border border-line p-3 text-[12px] leading-relaxed"><summary className="cursor-pointer font-semibold">BNB Chain Testnet setup</summary>
        <p className="mt-2">In Rabby, open More or Settings, then Add Custom Network. Add chain97 and select it for this website.</p>
        <dl className="mt-2 space-y-1"><QuoteRow label="Network" value={network.bscLabel}/><QuoteRow label="Chain ID" value="97"/><QuoteRow label="Currency" value="tBNB"/>{walletSetup?<QuoteRow label="Public RPC" value={walletSetup.rpcUrls[0]}/>:null}<QuoteRow label="Explorer" value={network.bscExplorer}/></dl>
        {walletSetup && connector?.id!=="walletConnect"?<button type="button" disabled={busy} className="op-action mt-3 w-full px-3 py-2" onClick={()=>{setError(null);void provider().then(addBscTestnetNetwork).catch(e=>setError(message(e)));}}>Add BNB Chain Testnet to wallet</button>:null}
        <a className="u-link mt-3 block" href="https://docs.bnbchain.org/bnb-smart-chain/developers/wallet-configuration/" target="_blank" rel="noopener noreferrer">Official network settings ↗</a>
      </details>:null}
    </>:null}
    <div className="mt-4 grid grid-cols-2 gap-3"><button type="button" onClick={()=>void getQuote()} disabled={!availability.available||!bindings||!input||busy||pending||!active} className="op-action px-3 py-2.5 text-[12px]">{busy?"Preparing…":quote?"Refresh quote":"Get quote"}</button><button type="button" onClick={()=>void buy()} disabled={!availability.available||!live||!bindings||chainId!==network.bscChainId||busy||pending||!active} className="op-action px-3 py-2.5 text-[12px]">{mintMode?"Mint and bridge on":"Buy on"} {network.bscLabel}</button></div>
    {live?<p className="mt-2 text-[11.5px] leading-relaxed text-ink-muted">Your first purchase needs a token approval first; after it confirms, refresh the quote and confirm again.</p>:null}
    {ownIntent&&!ownIntent.trackingOnly?<BscTransferRecord intent={ownIntent}>
      {ownIntent.profile!==bindings?.profile?<p className="mt-2">This saved transfer belongs to {intentNetwork.ethereumLabel} / {intentNetwork.bscLabel}. Its recovery record keeps the original network and deployment.</p>:null}
      {movable?<div className="mt-3 border-t border-line pt-3">
        <p>Move this submitted transfer to history to free the form. It stays pending and may still complete. This does not cancel, refund or resend it. Any new purchase is separate.</p>
        <label className="mt-2 flex items-start gap-2"><input type="checkbox" checked={historyAcknowledgement===`${owner}:${sourceHash}`} onChange={e=>setHistoryAcknowledgement(e.target.checked?`${owner}:${sourceHash}`:"")} disabled={busy}/><span>I understand this transfer may still complete</span></label>
        <button type="button" onClick={()=>void moveToHistory()} disabled={busy||historyAcknowledgement!==`${owner}:${sourceHash}`} className="u-link mt-2 min-h-9 disabled:opacity-40">Move to transfer history</button>
      </div>:null}
      {releasable&&releaseAt!==null?now>=releaseAt?<div className="mt-3 border-t border-line pt-3">
        <p>If your wallet never sent a transaction from this prompt, release it. This page checks that this wallet&apos;s transaction count has not moved since the prompt opened{releasable.nonceAtHandoff===undefined?"; this record was saved before that count was kept, so only this warning applies":""}. If a transaction from that prompt confirms later, this page will not track it.</p>
        <button type="button" onClick={()=>void release()} disabled={busy} className="u-link mt-2 min-h-9">I did not send this</button>
      </div>:<p className="mt-2 text-[11.5px] text-ink-muted">If your wallet never sends this, you can release it here from {new Date(releaseAt).toISOString().replace("T"," ").replace(/\.\d{3}Z$/," UTC")}.</p>:null}
      {pending&&!ownIntent.sourceHash?<><p className="mt-2">Resolve this saved intent before another purchase. Checking it never submits the buy automatically.</p>{["source-wallet","approval-wallet"].includes(ownIntent.phase)?<label className="mt-2 block" htmlFor={`${id}-recovery`}>Transaction hash from your wallet<input id={`${id}-recovery`} value={recoveryHash} onChange={e=>setRecoveryHash(e.target.value)} maxLength={66} className="op-field mt-1 w-full min-w-0 px-2 py-2 font-mono text-[11px]" placeholder="0x…"/></label>:null}<button type="button" onClick={()=>void recover()} disabled={busy} className="u-link mt-2 min-h-9">{ownIntent.phase==="preparing"?"Resolve interrupted preparation":"Check recorded transaction"}</button></>:null}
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
