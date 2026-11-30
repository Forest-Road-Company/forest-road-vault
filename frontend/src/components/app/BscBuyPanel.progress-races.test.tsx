import {act,cleanup,render,within} from "@testing-library/react";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import type {Hex} from "viem";
import {BscBuyPanel} from "./BscBuyPanel";
import {bindingId} from "@/lib/bscBridge";
import {bridgeJson} from "@/lib/bscBuyQuote";
import {parseBuyProgress} from "@/lib/bscBuyStatus";
import {browserBscJournal,type BscIntent} from "@/lib/bscBuyWallet";
import {prepareBscPrimaryMint} from "@/lib/bscPrimaryQuote";
import {ALICE,mainnetPrimaryFixture,mainnetPrimaryInput,NOW} from "@/test/fixtures/bscMainnetPrimary";

const state=vi.hoisted(()=>({bindings:null as unknown,requests:[] as {resolve:(value:unknown)=>void}[],walletRequests:0}));
vi.mock("wagmi",()=>({useAccount:()=>({address:"0x9999999999999999999999999999999999999999",chainId:56,connector:{id:"injected"}})}));
vi.mock("@/lib/useBscTokenBalance",()=>({useBscTokenBalance:()=>({status:"ready",balance:0n})}));
vi.mock("@/lib/bscBuyClient",()=>({
  bridgeRequest:vi.fn((path:string)=>{
    if(path==="/api/bsc/buy")return Promise.resolve({bindings:state.bindings});
    if(path==="/api/bsc/buy/status")return new Promise(resolve=>state.requests.push({resolve}));
    throw new Error("Unexpected mocked request: "+path);
  }),
  bscNonceReader:()=>{throw new Error("Receipt tracking must not read a transaction count");},
  bscWalletPort:()=>{state.walletRequests++;throw new Error("Receipt tracking must not request a wallet handoff");},
  switchToBsc:()=>{state.walletRequests++;},verifyApprovalHash:vi.fn(),verifySourceHash:vi.fn(),
}));

const TX=("0x"+"ab".repeat(32))as Hex,GUID=("0x"+"cd".repeat(32))as Hex,RETURN=("0x"+"ef".repeat(32))as Hex;
const pending={phase:"awaiting-verification",ethereumCursor:"500",bscCursor:"600",sourceGuid:GUID};
const received={phase:"received",ethereumCursor:"520",bscCursor:"650",sourceGuid:GUID,returnGuid:RETURN,composeHash:RETURN,destinationHash:RETURN,amount:"1000000000000000000",asset:"sUSDfr"};
const reset={phase:"awaiting-compose",ethereumCursor:"100",bscCursor:"600",sourceGuid:GUID,reset:true};
const activeKey=`frv:bsc-buy:v1:${ALICE.toLowerCase()}`;

beforeEach(()=>{
  vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE","ethereum-bsc-mainnet");vi.stubEnv("NEXT_PUBLIC_CHAIN_ID","1");
  vi.stubEnv("NEXT_PUBLIC_BSC_PRIMARY_MINT","true");vi.stubEnv("NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT","true");
  vi.stubEnv("NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH",mainnetPrimaryFixture().policyHash);
  vi.spyOn(Date,"now").mockReturnValue(NOW);localStorage.clear();state.requests=[];state.walletRequests=0;
  Object.defineProperty(navigator,"locks",{configurable:true,value:{request:async(_name:unknown,_options:unknown,callback:(lock:unknown)=>unknown)=>callback({mode:"exclusive"})}});
});
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.unstubAllEnvs();});
async function flush(){await act(async()=>{for(let n=0;n<12;n++)await Promise.resolve();});}
async function submitted(){
  const x=mainnetPrimaryFixture();
  const quote=await prepareBscPrimaryMint(x.b,mainnetPrimaryInput(),x.e,x.s,x.policy,()=>NOW);
  const journal=browserBscJournal(localStorage,x.b,ALICE);
  const intent:BscIntent={version:1,binding:bindingId(x.b),account:ALICE,asset:"USDC",route:"mint",phase:"submitted",quote:JSON.parse(bridgeJson(quote)),slippageBps:"5",createdAt:NOW,sourceHash:TX,progress:pending};
  journal.save(intent);state.bindings=x.b;return {journal,intent};
}

describe("BSC progress response revision checks",()=>{
  it("keeps a newer canonical active receipt when another tab's older poll returns last",async()=>{
    const {journal}=await submitted();render(<BscBuyPanel active mode="mint"/>);render(<BscBuyPanel active mode="mint"/>);
    await flush();expect(state.requests).toHaveLength(2);
    await act(async()=>state.requests[1].resolve({progress:received}));await flush();expect(journal.load()?.phase).toBe("received");
    await act(async()=>state.requests[0].resolve({progress:pending}));await flush();
    expect(journal.load()?.phase).toBe("received");expect((journal.load()?.progress as typeof received).destinationHash).toBe(RETURN);expect(state.walletRequests).toBe(0);
  });

  it("allows a fresh canonical reset of the current terminal active revision",async()=>{
    const {journal,intent}=await submitted();journal.save({...intent,phase:"received",progress:received});
    render(<BscBuyPanel active mode="mint"/>);await flush();expect(state.requests).toHaveLength(1);
    await act(async()=>state.requests[0].resolve({progress:reset}));await flush();
    expect(journal.load()?.phase).toBe("submitted");expect(journal.load()?.progress).toEqual(reset);expect(journal.load()?.sourceHash).toBe(TX);expect(state.walletRequests).toBe(0);
  });

  it("allows a fresh canonical history reset without changing the new active purchase",async()=>{
    const {journal,intent}=await submitted();journal.moveToHistory(TX);journal.updateHistory(intent.binding,TX,parseBuyProgress(received));
    journal.save({...intent,phase:"preparing",sourceHash:undefined,progress:undefined,createdAt:NOW+1});const activeBefore=localStorage.getItem(activeKey);
    const view=render(<BscBuyPanel active mode="mint"/>);await flush();
    await act(async()=>within(view.container).getByRole("button",{name:"Refresh saved transfer"}).click());await flush();expect(state.requests).toHaveLength(1);
    await act(async()=>state.requests[0].resolve({progress:reset}));await flush();
    expect(journal.history()[0].phase).toBe("submitted");expect(journal.history()[0].progress).toEqual(reset);expect(localStorage.getItem(activeKey)).toBe(activeBefore);expect(state.walletRequests).toBe(0);
  });

  it("keeps a newer canonical history receipt when another tab's older response returns last",async()=>{
    const {journal,intent}=await submitted();journal.moveToHistory(TX);
    journal.save({...intent,phase:"preparing",sourceHash:undefined,progress:undefined,createdAt:NOW+1});const activeBefore=localStorage.getItem(activeKey);
    const a=render(<BscBuyPanel active mode="mint"/>),b=render(<BscBuyPanel active mode="mint"/>);await flush();expect(state.requests).toHaveLength(0);
    await act(async()=>{within(a.container).getByRole("button",{name:"Refresh saved transfer"}).click();within(b.container).getByRole("button",{name:"Refresh saved transfer"}).click();});
    await flush();expect(state.requests).toHaveLength(2);
    await act(async()=>state.requests[1].resolve({progress:received}));await flush();expect(journal.history()[0].phase).toBe("received");
    await act(async()=>state.requests[0].resolve({progress:pending}));await flush();
    expect(journal.history()[0].phase).toBe("received");expect((journal.history()[0].progress as typeof received).destinationHash).toBe(RETURN);
    expect(localStorage.getItem(activeKey)).toBe(activeBefore);expect(state.walletRequests).toBe(0);
  });
});
