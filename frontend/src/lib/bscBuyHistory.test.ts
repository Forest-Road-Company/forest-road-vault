import {beforeEach,afterEach,describe,expect,it,vi} from "vitest";
import {browserBscJournal,isIntentBlocking,isIntentPending,type BscIntent} from "./bscBuyWallet";
import {bscRecoveryAdvice,bscRecoveryRecord} from "./bscBuyRecovery";
import {bridgeJson,prepareBscBuy} from "./bscBuyQuote";
import {bindingId} from "./bscBridge";
import {ALICE,NOW,FixtureReader,fixtureBindings} from "@/test/fixtures/bscBridge";
import {testnetReaders} from "@/test/fixtures/bscTestnet";
const TX=`0x${"ab".repeat(32)}` as const,GUID=`0x${"cd".repeat(32)}` as const,NEXT=`0x${"ef".repeat(32)}` as const;
const key=`frv:bsc-buy:v1:${ALICE.toLowerCase()}`,historyKey=`frv:bsc-buy-history:v1:${ALICE.toLowerCase()}`;
async function setup(){
 const b=fixtureBindings(),q=await prepareBscBuy(b,{account:ALICE,asset:"USDC",route:"direct",amount:100n*10n**18n,slippageBps:5n},new FixtureReader(1,b),new FixtureReader(56,b),()=>NOW);
 const intent:BscIntent={version:1,binding:bindingId(b),account:ALICE,asset:"USDC",route:"direct",phase:"submitted",quote:JSON.parse(bridgeJson(q)),slippageBps:"5",createdAt:NOW,sourceHash:TX,progress:{phase:"awaiting-verification",ethereumCursor:"500",bscCursor:"700",sourceGuid:GUID}};
 const journal=browserBscJournal(localStorage,b,ALICE);journal.save(intent);return {b,q,intent,journal};
}
beforeEach(()=>{localStorage.clear();vi.spyOn(Date,"now").mockReturnValue(NOW);});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();});
describe("submitted bridge transfers can leave the form without losing funds tracking",()=>{
 it("migrates an existing v1 intent into durable history without marking it complete or deleting the original key",async()=>{
  const x=await setup(),archived=x.journal.moveToHistory(TX);
  expect(isIntentPending(archived)).toBe(true);expect(isIntentBlocking(archived)).toBe(false);
  expect(x.journal.load()).toMatchObject({phase:"submitted",sourceHash:TX,trackingOnly:true,trackingSourceGuid:GUID});
  expect(x.journal.history()).toEqual([archived]);expect(JSON.parse(localStorage.getItem(key)!)).toEqual(archived);
  expect(archived.quote).toEqual(x.intent.quote);expect(archived.progress).toEqual(x.intent.progress);
  const reloaded=browserBscJournal(localStorage,x.b,ALICE);expect(reloaded.history()).toEqual([archived]);expect(isIntentBlocking(reloaded.load())).toBe(false);
 });
 it.each(["source-pending","source-confirming"])("keeps an unconfirmed %s transfer pending in history without inventing a source receipt",async phase=>{
  const x=await setup();x.journal.save({...x.intent,progress:{phase,ethereumCursor:"1",bscCursor:"2"}});
  const archived=x.journal.moveToHistory(TX);expect(archived.phase).toBe("submitted");expect(isIntentPending(archived)).toBe(true);expect(isIntentBlocking(archived)).toBe(false);expect(bscRecoveryRecord(archived).sourceGuid).toBeNull();
 });
 it("does not release an unknown wallet handoff or another tab's source hash",async()=>{
  const x=await setup();expect(()=>x.journal.moveToHistory(NEXT)).toThrow(/submitted/);
  x.journal.save({...x.intent,phase:"source-wallet",sourceHash:undefined,progress:undefined});
  expect(()=>x.journal.moveToHistory(TX)).toThrow(/submitted/);expect(x.journal.history()).toEqual([]);expect(isIntentBlocking(x.journal.load())).toBe(true);
 });
 it.each(["history","active"])("keeps the form protected if %s storage fails while archiving",async stage=>{
  const x=await setup(),before=localStorage.getItem(key),store=new Map([[key,before!]]);
  const storage={getItem:(at:string)=>store.get(at)??null,setItem:(at:string,v:string)=>{if(at===(stage==="history"?historyKey:key))throw new Error("quota exceeded");store.set(at,v);}};
  const journal=browserBscJournal(storage,x.b,ALICE);expect(()=>journal.moveToHistory(TX)).toThrow(/quota/);
  expect(store.get(key)).toBe(before);expect(isIntentBlocking(journal.load())).toBe(true);
  if(stage==="active")expect(journal.history()).toHaveLength(1);
 });
 it("requires successful history readback before releasing the form",async()=>{
  const x=await setup(),before=localStorage.getItem(key);const storage={getItem:(at:string)=>localStorage.getItem(at),setItem:(at:string,v:string)=>{if(at!==historyKey)localStorage.setItem(at,v);}};
  expect(()=>browserBscJournal(storage,x.b,ALICE).moveToHistory(TX)).toThrow(/could not be saved/);expect(localStorage.getItem(key)).toBe(before);
 });
 it("preserves recovery history when a new independent purchase replaces the active marker",async()=>{
  const x=await setup(),archived=x.journal.moveToHistory(TX);
  const next:BscIntent={...x.intent,phase:"preparing",sourceHash:undefined,progress:undefined,createdAt:NOW+1};x.journal.save(next);
  expect(x.journal.load()).toEqual(next);expect(x.journal.history()).toEqual([archived]);expect(isIntentBlocking(x.journal.load())).toBe(true);
 });
 it("updates an archived receipt without overwriting another active purchase",async()=>{
  const x=await setup();x.journal.moveToHistory(TX);x.journal.save({...x.intent,sourceHash:NEXT,createdAt:NOW+1});const before=localStorage.getItem(key);
  x.journal.updateHistory(x.intent.binding,TX,{phase:"received",ethereumCursor:510n,bscCursor:810n,sourceGuid:GUID,returnGuid:NEXT,composeHash:NEXT,destinationHash:NEXT,amount:1n,asset:"sUSDfr"});
  expect(localStorage.getItem(key)).toBe(before);expect(x.journal.history()[0]).toMatchObject({phase:"received",sourceHash:TX});
 });
 it("a stale background save cannot replace a newer active wallet request",async()=>{
  const x=await setup(),archived=x.journal.moveToHistory(TX);x.journal.save({...x.intent,phase:"source-wallet",sourceHash:undefined,progress:undefined});const before=localStorage.getItem(key);
  x.journal.save(archived);expect(localStorage.getItem(key)).toBe(before);expect(x.journal.history()[0].sourceHash).toBe(TX);
 });
 it("retains the first observed GUID when a history recheck sees a source reorg or unavailable receipt",async()=>{
  const x=await setup();x.journal.moveToHistory(TX);x.journal.updateHistory(x.intent.binding,TX,{phase:"source-pending",ethereumCursor:500n,bscCursor:700n});
  const saved=x.journal.history()[0];expect(saved.phase).toBe("submitted");expect(bscRecoveryRecord(saved).sourceGuid).toBe(GUID);expect(bscRecoveryRecord(saved).lastKnownPhase).toBe("source-pending");
 });
 it("refuses a forged tracking-only marker whose durable history is missing",async()=>{
  const x=await setup();localStorage.setItem(key,bridgeJson({...x.intent,trackingOnly:true,trackingSourceGuid:GUID}));expect(()=>x.journal.load()).toThrow(/missing.*durable/);
 });
 it("keeps old-deployment transfers recoverable while allowing a separately bound deployment",async()=>{
  const x=await setup(),b={...x.b,buyComposer:x.b.adapter};const journal=browserBscJournal(localStorage,b,ALICE);
  journal.moveToHistory(TX);expect(isIntentBlocking(journal.load())).toBe(false);expect(journal.history()[0].binding).toBe(x.intent.binding);
  journal.save({...x.intent,binding:bindingId(b),phase:"preparing",sourceHash:undefined,progress:undefined});expect(journal.history()[0].sourceHash).toBe(TX);
 });
 it("isolates history by wallet and fails closed on malformed retained entries",async()=>{
  const x=await setup();x.journal.moveToHistory(TX);expect(browserBscJournal(localStorage,x.b,x.b.adapter).history()).toEqual([]);
  localStorage.setItem(historyKey,JSON.stringify({version:1,intents:[{...x.intent,account:x.b.adapter,trackingOnly:true,trackingSourceGuid:GUID}]}));expect(()=>x.journal.history()).toThrow();expect(()=>x.journal.load()).toThrow();
 });
 it("exports only public recovery fields using the saved profile, never an embedded quote or current network",async()=>{
  vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE","sepolia-bsc-testnet");const {b,e,s}=testnetReaders();const q=await prepareBscBuy(b,{account:ALICE,asset:"USDT",route:"direct",amount:100_000_000n,slippageBps:50n},e,s,()=>NOW);
  const intent:BscIntent={version:1,profile:b.profile,binding:bindingId(b),account:ALICE,asset:"USDT",route:"direct",phase:"submitted",quote:{...JSON.parse(bridgeJson(q)),privateRpcSentinel:"do-not-export"},slippageBps:"50",createdAt:NOW,sourceHash:TX,progress:{phase:"awaiting-verification",sourceGuid:GUID,ethereumCursor:"1",bscCursor:"2"}};
  vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE","ethereum-bsc-mainnet");const record=bscRecoveryRecord(intent);
  expect(record).toMatchObject({sourceChainId:97,destinationChainId:11155111,sourceGuid:GUID});expect(record.outboundTracking).toContain("testnet.layerzeroscan.com");expect(JSON.stringify(record)).not.toContain("do-not-export");expect(JSON.stringify(record)).not.toContain("quote");expect(record.guidance).toContain("no automatic source-chain timeout refund");
 });
 it("distinguishes a compliance hold from a refundable execution failure",async()=>{const x=await setup();expect(bscRecoveryAdvice({...x.intent,progress:{phase:"frozen",ethereumCursor:"1",bscCursor:"2"}})).toContain("cannot bypass the hold or guarantee a refund");});
});
