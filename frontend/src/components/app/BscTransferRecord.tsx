"use client";

import {useEffect,useState,type ReactNode} from "react";
import {formatUnits,type Hex} from "viem";
import {bridgeNetworkFor} from "@/lib/bscNetworks";
import {sourceAsset} from "@/lib/bscBridge";
import {parseBuyProgress} from "@/lib/bscBuyStatus";
import {bscProgressMessage,bscRecoveryAdvice,bscRecoveryRecord} from "@/lib/bscBuyRecovery";
import type {BscIntent} from "@/lib/bscBuyWallet";

export function BscTransferRecord({intent,children}:{intent:BscIntent;children?:ReactNode}){
  const network=bridgeNetworkFor(intent.profile),progress=intent.progress?parseBuyProgress(intent.progress):null;
  const [downloadError,setDownloadError]=useState<string|null>(null);
  const guid=progress?.sourceGuid??intent.trackingSourceGuid;
  const unfinished=!["received","refunded","stopped"].includes(intent.phase);
  const [now,setNow]=useState<number|null>(null);
  useEffect(()=>{if(!unfinished)return;const init=window.setTimeout(()=>setNow(Date.now()),0);const timer=window.setInterval(()=>setNow(Date.now()),60_000);return ()=>{window.clearTimeout(init);window.clearInterval(timer);};},[unfinished]);
  const delayed=unfinished && now!==null && now-intent.createdAt>=30*60_000;
  const download=()=>{
    try{
      const blob=new Blob([JSON.stringify(bscRecoveryRecord(intent),null,2)+"\n"],{type:"application/json"});
      const url=URL.createObjectURL(blob),link=document.createElement("a");
      link.href=url;link.download=`forest-road-bridge-${intent.sourceHash??intent.createdAt}.json`;link.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);setDownloadError(null);
    }catch{setDownloadError("Download unavailable. Copy the transaction hashes and message IDs shown here for official support.");}
  };
  return <section aria-label={intent.trackingOnly?`Saved bridge transfer ${intent.sourceHash}`:"Current bridge transfer"} className="mt-4 min-w-0 rounded-xl border border-line bg-surface p-3 text-[12px] leading-relaxed" aria-live="polite">
    {intent.trackingOnly?<p className="mb-1 text-[11px] text-ink-muted">Saved transfer · {network.bscLabel} → {network.ethereumLabel}</p>:null}
    <p className="font-semibold">{progress?bscProgressMessage(progress,intent.profile):intent.message??"Tracking this purchase"}</p>
    {delayed?<p className="mt-2 text-warn">This transfer is taking longer than expected. Review recovery and support below; no automatic replacement has been sent.</p>:null}
    {intent.sourceHash?<LayerZeroLink profile={intent.profile} label="Track outbound message on LayerZero" tx={intent.sourceHash}/>:null}
    {progress?.composeHash&&progress.returnGuid?<LayerZeroLink profile={intent.profile} label="Track return message on LayerZero" tx={progress.composeHash}/>:null}
    {progress?.amount&&progress.asset?<p className="mt-1 font-mono [overflow-wrap:anywhere]">{formatUnits(progress.amount,progress.asset==="sUSDfr"?18:sourceAsset(progress.asset,network).decimals)} {progress.asset}</p>:null}
    {intent.sourceHash?<TransactionLink profile={intent.profile} label="Source transaction" tx={intent.sourceHash} chain="bsc"/>:null}
    {intent.approvalHash?<TransactionLink profile={intent.profile} label="Token approval" tx={intent.approvalHash} chain="bsc"/>:null}
    {progress?.composeHash?<TransactionLink profile={intent.profile} label={`${network.ethereumLabel} processing`} tx={progress.composeHash} chain="ethereum"/>:null}
    {progress?.destinationHash?<TransactionLink profile={intent.profile} label="Destination receipt" tx={progress.destinationHash} chain="bsc"/>:null}
    {guid?<p className="mt-2 text-[11px] text-ink-muted [overflow-wrap:anywhere]">LayerZero outbound message ID (GUID): <span className="select-all font-mono">{guid}</span></p>:null}
    {progress?.returnGuid?<p className="mt-1 text-[11px] text-ink-muted [overflow-wrap:anywhere]">LayerZero return message ID (GUID): <span className="select-all font-mono">{progress.returnGuid}</span></p>:null}
    {progress?.phase==="hold-resolved"?<p className="mt-2">Review the Ethereum resolution transaction for its recipient and asset. This status does not mean a BSC payment was received.</p>:null}
    <details className="mt-3 border-t border-line pt-2" open={delayed||undefined}>
      <summary className="cursor-pointer font-semibold">Recovery and support</summary>
      <p className="mt-2">{bscRecoveryAdvice(intent)}</p>
      {network.testnet&&unfinished?<p className="mt-2 text-warn">LayerZero no longer lists BNB Chain Testnet among its supported testnets. This route may require provider intervention rather than more waiting.</p>:null}
      <a className="u-link mt-2 block min-h-9" href="https://docs.layerzero.network/community" target="_blank" rel="noopener noreferrer">Official LayerZero support<span aria-hidden> ↗</span></a>
      <a className="u-link mt-1 block min-h-9" href="https://docs.layerzero.network/v2/concepts/troubleshooting/debugging-messages" target="_blank" rel="noopener noreferrer">LayerZero recovery guide<span aria-hidden> ↗</span></a>
      <button type="button" className="u-link mt-1 min-h-9" onClick={download}>Download recovery record</button>
      {downloadError?<p role="status" className="mt-2 text-warn">{downloadError}</p>:null}
    </details>
    {children}
  </section>;
}
function LayerZeroLink({label,tx,profile}:{label:string;tx:Hex;profile:BscIntent["profile"]}){const network=bridgeNetworkFor(profile);return <a className="u-link mt-2 block min-h-9 font-semibold [overflow-wrap:anywhere]" href={`https://${network.testnet?"testnet.":""}layerzeroscan.com/tx/${tx}`} target="_blank" rel="noopener noreferrer">{label}<span aria-hidden> ↗</span></a>;}
function TransactionLink({label,tx,chain,profile}:{label:string;tx:Hex;chain:"bsc"|"ethereum";profile:BscIntent["profile"]}){const network=bridgeNetworkFor(profile);return <a className="u-link mt-2 block min-h-7 [overflow-wrap:anywhere]" href={`${chain==="bsc"?network.bscExplorer:network.ethereumExplorer}/tx/${tx}`} target="_blank" rel="noopener noreferrer">{label} ↗ <span className="font-mono text-[10px]">{tx.slice(0,10)}…{tx.slice(-6)}</span></a>;}
