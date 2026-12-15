"use client";

import {useEffect,useState} from "react";
import {formatUnits} from "viem";
import {useAccount} from "wagmi";
import {getBridgeNetwork} from "@/lib/bscNetworks";
import {address,bscBridgeBuildEnabled,uint} from "@/lib/bscBridge";
import {bridgeRequest} from "@/lib/bscBuyClient";
import {ACCOUNT_POLL} from "@/lib/polling";

export function BscPositionPanel(){return bscBridgeBuildEnabled()?<BscPosition/>:null;}
function BscPosition(){
  const network=getBridgeNetwork();
  const {address:owner}=useAccount();
  const [value,setValue]=useState<{owner:string;balance:bigint;value:bigint;ethereumBlock:bigint;bscBlock:bigint}|null>(null);
  const [errorOwner,setErrorOwner]=useState<string|null>(null);
  const error=Boolean(owner && errorOwner===owner.toLowerCase());
  useEffect(()=>{
    if(!owner)return;const controller=new AbortController();let running=false;
    const read=async()=>{
      if(running)return;running=true;
      try{
        const raw=await bridgeRequest(`/api/bsc/buy/position?account=${owner}`,undefined,controller.signal) as Record<string,unknown>;
        if(address(raw.account).toLowerCase()!==owner.toLowerCase())throw new Error("Position wallet changed");
        const e=raw.ethereumBlock as Record<string,unknown>,s=raw.bscBlock as Record<string,unknown>;
        const next={owner,balance:uint(raw.balance,"BSC balance"),value:uint(raw.value,"position value"),ethereumBlock:uint(e?.number,"Ethereum block",64),bscBlock:uint(s?.number,"BSC block",64)};
        if(!controller.signal.aborted){setValue(next);setErrorOwner(null);}
      }catch{if(!controller.signal.aborted)setErrorOwner(owner.toLowerCase());}finally{running=false;}
    };
    const onVisibility=()=>{if(!document.hidden)void read();};
    if(typeof document!=="undefined")document.addEventListener("visibilitychange",onVisibility);
    void read();
    const timer=window.setInterval(()=>{if(typeof document!=="undefined"&&document.hidden)return;void read();},ACCOUNT_POLL.refetchInterval);
    return ()=>{controller.abort();window.clearInterval(timer);if(typeof document!=="undefined")document.removeEventListener("visibilitychange",onVisibility);};
  },[owner]);
  const current=value?.owner.toLowerCase()===owner?.toLowerCase() && !error?value:null;
  return <div className="border-t border-white/10 px-7 py-6 sm:px-8" aria-label={`${network.bscLabel} sUSDfr position`}>
    <div className="flex flex-wrap items-start justify-between gap-5">
      <div className="min-w-0"><h3 className="text-[12px] font-semibold uppercase tracking-[0.15em] text-on-navy/60">{network.bscLabel} position</h3><p className="mt-2 font-mono text-[clamp(1.3rem,3vw,1.9rem)] leading-tight [overflow-wrap:anywhere]">{current?`${formatUnits(current.balance,18)} sUSDfr`:!owner?"Connect to view":error?"Read unavailable":"Reading position…"}</p></div>
      <div className="min-w-0"><p className="text-[12px] text-on-navy/60">Current vault value</p><p className="mt-2 font-mono text-[18px] [overflow-wrap:anywhere]">{current?`${formatUnits(current.value,18)} USDfr`:"Not available"}</p></div>
    </div>
    <p className="mt-3 max-w-2xl text-[12px] leading-relaxed text-on-navy/60">Bridged sUSDfr is valued at the {network.ethereumLabel} vault&apos;s fee-net exchange rate. Transfers alone do not establish your personal earned income.</p>
    {current?<p className="mt-2 text-[10px] text-on-navy/45">Observed at {network.bscLabel} block {current.bscBlock.toString()} and {network.ethereumLabel} block {current.ethereumBlock.toString()}.</p>:null}
  </div>;
}
