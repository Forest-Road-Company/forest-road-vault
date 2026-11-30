import {describe,expect,it} from "vitest";
import {bindingId} from "./bscBridge";
import {bridgeJson,prepareBscBuy} from "./bscBuyQuote";
import {browserBscJournal,isIntentPending,recoverIntentQuote,type BscIntent} from "./bscBuyWallet";
import {ALICE,NOW,FixtureReader,fixtureBindings} from "@/test/fixtures/bscBridge";

const TX=`0x${"ab".repeat(32)}` as const;
async function setup(){
  const bindings=fixtureBindings();
  const quote=await prepareBscBuy(bindings,{account:ALICE,asset:"USDC",route:"direct",amount:10n**18n,slippageBps:5n},new FixtureReader(1,bindings),new FixtureReader(56,bindings),()=>NOW);
  const intent:BscIntent={version:1,binding:bindingId(bindings),account:ALICE,asset:"USDC",route:"direct",phase:"preparing",quote:JSON.parse(bridgeJson(quote)),slippageBps:"5",createdAt:NOW};
  let saved=bridgeJson(intent);
  const journal=browserBscJournal({getItem:()=>saved,setItem:(_key,value)=>{saved=value;}},bindings,ALICE);
  return {bindings,intent,journal,put:(value:unknown)=>{saved=typeof value==="string"?value:JSON.stringify(value);}};
}

describe("durable BSC intent rejects corrupt state before a later wallet handoff",()=>{
  const malformed:[string,(row:Record<string,unknown>)=>void,RegExp][]=[
    ["version",r=>{r.version=2;},/tracking data is invalid/],
    ["wallet",r=>{r.account=fixtureBindings().adapter;},/tracking data is invalid/],
    ["phase",r=>{r.phase="paid";},/tracking data is invalid/],
    ["asset",r=>{r.asset="DAI";},/tracking data is invalid/],
    ["route",r=>{r.route="unsupported";},/tracking data is invalid/],
    ["time",r=>{r.createdAt=1.5;},/tracking data is invalid/],
    ["binding hash",r=>{r.binding="0x1234";},/hash/i],
    ["low slippage",r=>{r.slippageBps="4";},/slippage/],
    ["high slippage",r=>{r.slippageBps="301";},/slippage/],
    ["source hash",r=>{r.sourceHash="0x1234";},/hash/i],
    ["approval hash",r=>{r.approvalHash="0x1234";},/hash/i],
    ["submitted without source",r=>{r.phase="submitted";},/state is inconsistent/],
    ["approval submitted without hash",r=>{r.phase="approval-submitted";},/state is inconsistent/],
    ["source hash during preparation",r=>{r.sourceHash=TX;},/state is inconsistent/],
    ["missing quote",r=>{r.quote=null;},/quote is invalid/],
    ["array quote",r=>{r.quote=[];},/quote is invalid/],
    ["paid without receipt",r=>{r.phase="received";r.sourceHash=TX;},/terminal bridge evidence is inconsistent/],
    ["stopped source without failure proof",r=>{r.phase="stopped";r.sourceHash=TX;},/terminal bridge evidence is inconsistent/],
  ];
  it.each(malformed)("refuses %s",async(_name,mutate,message)=>{
    const x=await setup();const row=JSON.parse(bridgeJson(x.intent));mutate(row);x.put(row);
    expect(()=>x.journal.load()).toThrow(message);
  });
  it("refuses an oversized or unreadable browser record",async()=>{
    const x=await setup();x.put(" ".repeat(24_001));expect(()=>x.journal.load()).toThrow(/too large/);
    x.put("{");expect(()=>x.journal.load()).toThrow(/unreadable/);
    x.put(null);expect(()=>x.journal.load()).toThrow(/tracking data is invalid/);
  });
  it("validates historical quote structure independently of a new submission's expiry",async()=>{
    const x=await setup();expect(recoverIntentQuote(x.intent,x.bindings).createdAt).toBe(NOW);
    expect(()=>recoverIntentQuote({...x.intent,quote:null},x.bindings)).toThrow(/quote is unavailable/);
    expect(()=>recoverIntentQuote({...x.intent,quote:{createdAt:"invalid",amountRequested:"1000000000000000000"}},x.bindings)).toThrow(/quote time is invalid/);
  });
  it.each(["received","refunded"] as const)("requires matching terminal %s evidence",async phase=>{
    const x=await setup();const progress={phase,ethereumCursor:"1",bscCursor:"2",sourceGuid:TX,returnGuid:TX,destinationHash:TX,amount:"1",asset:phase==="received"?"sUSDfr":"USDC"};
    const terminal={...x.intent,phase,sourceHash:TX,progress};x.put(terminal);
    expect(isIntentPending(x.journal.load())).toBe(false);
    x.put({...terminal,progress:{...progress,phase:"return-pending"}});
    expect(()=>x.journal.load()).toThrow(/terminal bridge evidence is inconsistent/);
  });
  it("retains unresolved intents across a deployment change but discards a completed older deployment",async()=>{
    const x=await setup();let saved=bridgeJson({...x.intent,phase:"submitted",sourceHash:TX});
    const journal=browserBscJournal({getItem:()=>saved,setItem:(_key,value)=>{saved=value;}},{...x.bindings,directRouteId:"3"},ALICE);
    expect(journal.load()).toMatchObject({sourceHash:TX,phase:"submitted"});
    saved=bridgeJson({...x.intent,phase:"stopped"});expect(journal.load()).toBeNull();
  });
});
