"use client";

import {useEffect,useState} from "react";
import type {Address} from "viem";
import {getBridgeNetwork} from "./bscNetworks";
import type {BscAsset} from "./bscBridge";
import {readBscTokenBalance} from "./bscBuyClient";

type Result={key:string;balance?:bigint;failed:boolean};
export function useBscTokenBalance(owner:Address|undefined,asset:BscAsset,active:boolean,refreshKey:string){
  const network=getBridgeNetwork();
  const key=owner&&active?`${network.id}:${owner.toLowerCase()}:${asset}`:null;
  const [result,setResult]=useState<Result|null>(null);
  useEffect(()=>{
    if(!owner||!key)return;
    const controller=new AbortController();let running=false;
    const load=async()=>{
      if(running||controller.signal.aborted)return;running=true;
      try{
        const balance=await readBscTokenBalance(owner,asset,controller.signal);
        if(!controller.signal.aborted)setResult({key,balance,failed:false});
      }catch{
        if(!controller.signal.aborted)setResult({key,failed:true});
      }finally{running=false;}
    };
    const onVisibility=()=>{if(!document.hidden)void load();};
    if(typeof document!=="undefined")document.addEventListener("visibilitychange",onVisibility);
    void load();
    const timer=window.setInterval(()=>{if(typeof document!=="undefined"&&document.hidden)return;void load();},15_000);
    return ()=>{controller.abort();window.clearInterval(timer);if(typeof document!=="undefined")document.removeEventListener("visibilitychange",onVisibility);};
  },[owner,asset,key,refreshKey]);
  const current=key&&result?.key===key?result:null;
  const status=!owner?"disconnected":!active?"inactive":!current?"loading":current.failed?"unavailable":"ready";
  return {status,balance:status==="ready"?current?.balance:undefined};
}
