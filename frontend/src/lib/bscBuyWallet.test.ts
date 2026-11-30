import {decodeFunctionData,type Hex} from "viem";
import {describe,expect,it,vi} from "vitest";
import {BRIDGE_VIEW_ABI,BSC_ASSETS,STARGATE_ABI,bindingId} from "./bscBridge";
import {prepareBscBuy,type BuyInput} from "./bscBuyQuote";
import {BscSubmissionError,RELEASE_DELAY_MS,browserBscJournal,isIntentPending,releasableIntent,releaseAvailableAt,releaseUnsentIntent,submitBscBuy,type BscIntent,type BscWalletPort} from "./bscBuyWallet";
import {ALICE,NOW,FixtureReader,browserQuote,fixtureBindings} from "@/test/fixtures/bscBridge";

const TX=`0x${"cd".repeat(32)}` as Hex;
const AP=`0x${"ab".repeat(32)}` as Hex;
async function setup(asset:BuyInput["asset"]="USDC"){
  const b=fixtureBindings();const input:BuyInput={account:ALICE,asset,route:"direct",amount:100n*10n**18n,slippageBps:5n};
  const q=browserQuote(await prepareBscBuy(b,input,new FixtureReader(1,b),new FixtureReader(56,b),()=>NOW));
  const storage=new Map<string,string>();
  const journal=browserBscJournal({getItem:k=>storage.get(k)??null,setItem:(k,v)=>{storage.set(k,v);}},b,ALICE);
  const dispatch=vi.fn().mockResolvedValue(TX);
  const port:BscWalletPort={nonce:vi.fn().mockResolvedValue(7n),assertAccountAndChain:vi.fn().mockResolvedValue(undefined),assertAligned:vi.fn().mockResolvedValue(undefined),tokenBalance:vi.fn().mockResolvedValue(input.amount),nativeBalance:vi.fn().mockResolvedValue(q.nativeFee+10n**18n),allowance:vi.fn().mockResolvedValue(input.amount),simulate:vi.fn().mockResolvedValue(undefined),send:vi.fn(async(to,data,value,before)=>{before();return dispatch(to,data,value);}),waitApproval:vi.fn().mockResolvedValue(true)};
  return {bindings:b,input,quote:q,port,journal,isCurrent:()=>true,clock:()=>NOW,storage,dispatch};
}

describe("BSC wallet submission never retries uncertain sends",()=>{
  it("simulates before the wallet and retains source submission as pending",async()=>{
    const x=await setup();const result=await submitBscBuy(x);
    expect(result.phase).toBe("submitted");expect(result.sourceHash).toBe(TX);expect(isIntentPending(x.journal.load())).toBe(true);
    expect(x.port.send).toHaveBeenCalledTimes(1);expect(x.port.simulate).toHaveBeenCalledWith(BSC_ASSETS.USDC.pool,expect.any(String),x.quote.nativeFee);
    expect(vi.mocked(x.port.simulate).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(x.port.send).mock.invocationCallOrder[0]);
    expect(x.journal.load()?.quote).toMatchObject({amountIn:x.quote.amountIn.toString()});
  });
  it("approves exactly the input to the source pool, then rechecks allowance",async()=>{
    const x=await setup();vi.mocked(x.port.allowance).mockResolvedValueOnce(0n).mockResolvedValue(x.quote.amountIn);
    x.dispatch.mockResolvedValueOnce(AP).mockResolvedValueOnce(TX);
    await submitBscBuy(x);const approval=vi.mocked(x.port.send).mock.calls[0];
    expect(approval[0]).toBe(BSC_ASSETS.USDC.token);expect(approval[2]).toBe(0n);
    expect(decodeFunctionData({abi:BRIDGE_VIEW_ABI,data:approval[1]})).toMatchObject({functionName:"approve",args:[BSC_ASSETS.USDC.pool,x.quote.amountIn]});
    expect(x.port.waitApproval).toHaveBeenCalledWith(AP);expect(x.journal.load()?.approvalHash).toBe(AP);
  });
  it("resets a partial USDT allowance before an exact approval",async()=>{
    const x=await setup("USDT");vi.mocked(x.port.allowance).mockResolvedValueOnce(1n).mockResolvedValue(x.quote.amountIn);
    await submitBscBuy(x);expect(x.port.send).toHaveBeenCalledTimes(3);
    const calls=vi.mocked(x.port.send).mock.calls;
    expect(decodeFunctionData({abi:BRIDGE_VIEW_ABI,data:calls[0][1]}).args).toEqual([BSC_ASSETS.USDT.pool,0n]);
    expect(decodeFunctionData({abi:BRIDGE_VIEW_ABI,data:calls[1][1]}).args).toEqual([BSC_ASSETS.USDT.pool,x.quote.amountIn]);
  });
  it.each(["assertAccountAndChain","assertAligned","simulate"] as const)("does not hand off when %s fails",async method=>{
    const x=await setup();vi.mocked(x.port[method]).mockRejectedValue(new Error("failed check"));
    await expect(submitBscBuy(x)).rejects.toThrow(/failed check/);expect(x.port.send).not.toHaveBeenCalled();expect(x.journal.load()?.phase).toBe("stopped");
  });
  it.each(["tokenBalance","nativeBalance"] as const)("refuses insufficient %s",async method=>{
    const x=await setup();vi.mocked(x.port[method]).mockResolvedValue(0n);await expect(submitBscBuy(x)).rejects.toThrow();expect(x.port.send).not.toHaveBeenCalled();
  });
  it("retains an ambiguous source wallet handoff across reload",async()=>{
    const x=await setup();x.dispatch.mockRejectedValue(new Error("provider disconnected"));
    await expect(submitBscBuy(x)).rejects.toBeInstanceOf(BscSubmissionError);
    expect(x.journal.load()?.phase).toBe("source-wallet");expect(isIntentPending(x.journal.load())).toBe(true);
    await expect(submitBscBuy(x)).rejects.toThrow(/earlier bridge intent/);expect(x.port.send).toHaveBeenCalledTimes(1);
  });
  it("retains an ambiguous approval handoff or receipt",async()=>{
    const x=await setup();vi.mocked(x.port.allowance).mockResolvedValue(0n);x.dispatch.mockRejectedValue(new Error("offline"));
    await expect(submitBscBuy(x)).rejects.toThrow();expect(x.journal.load()?.phase).toBe("approval-wallet");
    const y=await setup();vi.mocked(y.port.allowance).mockResolvedValue(0n);vi.mocked(y.port.waitApproval).mockRejectedValue(new Error("timeout"));
    await expect(submitBscBuy(y)).rejects.toThrow();expect(y.journal.load()?.phase).toBe("approval-submitted");expect(y.port.send).toHaveBeenCalledTimes(1);
  });
  it("keeps a known approval pending when a receipt read contains a wallet-rejection code",async()=>{
    const x=await setup();vi.mocked(x.port.allowance).mockResolvedValue(0n);
    vi.mocked(x.port.waitApproval).mockRejectedValue({cause:{code:4001,message:"Read request denied"}});
    await expect(submitBscBuy(x)).rejects.toMatchObject({intent:{phase:"approval-submitted",approvalHash:TX}});
    expect(x.journal.load()).toMatchObject({phase:"approval-submitted",approvalHash:TX});
    await expect(submitBscBuy(x)).rejects.toThrow(/earlier bridge intent/);expect(x.port.send).toHaveBeenCalledTimes(1);
  });
  it("records an explicit wallet rejection as stopped",async()=>{
    const x=await setup();x.dispatch.mockRejectedValue({code:4001,message:"Rejected"});
    await expect(submitBscBuy(x)).rejects.toThrow();expect(x.journal.load()?.phase).toBe("stopped");
  });
  it("never bridges after a reverted approval or ineffective allowance",async()=>{
    const x=await setup();vi.mocked(x.port.allowance).mockResolvedValue(0n);vi.mocked(x.port.waitApproval).mockResolvedValue(false);
    await expect(submitBscBuy(x)).rejects.toThrow(/approval reverted/);expect(x.journal.load()?.phase).toBe("stopped");expect(x.port.send).toHaveBeenCalledTimes(1);
    const y=await setup();vi.mocked(y.port.allowance).mockResolvedValue(0n);await expect(submitBscBuy(y)).rejects.toThrow(/allowance/);expect(y.port.send).toHaveBeenCalledTimes(1);
  });
  it("persists a returned source hash even if the account changed while the wallet was open",async()=>{
    const x=await setup();let current=true;x.isCurrent=()=>current;x.dispatch.mockImplementation(async()=>{current=false;return TX;});
    const result=await submitBscBuy(x);expect(result.sourceHash).toBe(TX);expect(x.journal.load()?.phase).toBe("submitted");
  });
  it("stops after an approval when the account or quote changes",async()=>{
    const x=await setup();let current=true;x.isCurrent=()=>current;vi.mocked(x.port.allowance).mockResolvedValue(0n);
    vi.mocked(x.port.waitApproval).mockImplementation(async()=>{current=false;return true;});
    await expect(submitBscBuy(x)).rejects.toThrow(/changed/);expect(x.port.send).toHaveBeenCalledTimes(1);expect(x.journal.load()?.phase).toBe("stopped");
  });
  it("rechecks balances immediately before the source wallet handoff",async()=>{
    const x=await setup();vi.mocked(x.port.tokenBalance).mockResolvedValueOnce(x.quote.amountIn).mockResolvedValue(0n);
    await expect(submitBscBuy(x)).rejects.toThrow(/balance changed/);expect(x.port.send).not.toHaveBeenCalled();
  });
  it("refuses a stale context after an awaited alignment check",async()=>{
    const x=await setup();let current=true;x.isCurrent=()=>current;vi.mocked(x.port.assertAligned).mockImplementation(async()=>{current=false;});
    await expect(submitBscBuy(x)).rejects.toThrow(/changed/);expect(x.port.send).not.toHaveBeenCalled();
  });
  it("requires durable tracking before the first wallet request",async()=>{
    const x=await setup();x.journal.save=()=>{throw new Error("storage denied");};
    await expect(submitBscBuy(x)).rejects.toThrow(/storage/);expect(x.port.send).not.toHaveBeenCalled();
  });
  it("fails closed on a non-Error preparation failure without a wallet request",async()=>{
    const x=await setup();vi.mocked(x.port.simulate).mockRejectedValue("read denied");
    await expect(submitBscBuy(x)).rejects.toMatchObject({message:"The bridge request stopped.",intent:{phase:"stopped",message:"The bridge preparation stopped. Nothing further was submitted."}});
    expect(x.port.send).not.toHaveBeenCalled();expect(x.journal.load()?.phase).toBe("stopped");
  });
  it("never turns a known submitted hash into a retryable stopped intent after storage failure",async()=>{
    const x=await setup();const save=x.journal.save;let failed=false;
    x.journal.save=(intent)=>{if(intent.sourceHash && !failed){failed=true;throw new Error("disk full");}save(intent);};
    await expect(submitBscBuy(x)).rejects.toBeInstanceOf(BscSubmissionError);
    expect(x.journal.load()?.phase).toBe("submitted");expect(x.journal.load()?.sourceHash).toBe(TX);
  });
  it("returns the learned hash in an error even if every later storage write fails",async()=>{
    const x=await setup();const save=x.journal.save;x.journal.save=(intent)=>{if(intent.sourceHash)throw new Error("disk full");save(intent);};
    try{await submitBscBuy(x);throw new Error("expected failure");}catch(error){expect(error).toBeInstanceOf(BscSubmissionError);expect((error as BscSubmissionError).intent.sourceHash).toBe(TX);}
    expect(x.journal.load()?.phase).toBe("source-wallet");
  });
  it("does not pretend expiry cancels an already-open wallet request",async()=>{
    const x=await setup();let now=NOW;x.clock=()=>now;x.dispatch.mockImplementation(async()=>{now+=60_000;return TX;});
    expect((await submitBscBuy(x)).phase).toBe("submitted");
  });
  it("checks expiry again after the wallet adapter's own asynchronous account read",async()=>{
    const x=await setup();let now=NOW;x.clock=()=>now;
    x.port.send=vi.fn(async(_to,_data,_value,before)=>{now=NOW+30_000;before();return TX;});
    await expect(submitBscBuy(x)).rejects.toThrow(/expired/);expect(x.dispatch).not.toHaveBeenCalled();expect(x.journal.load()?.phase).toBe("stopped");
  });
  it("separates journal keys by wallet and deployment and refuses corrupt storage",async()=>{
    const x=await setup();await submitBscBuy(x);
    const memory={getItem:(k:string)=>x.storage.get(k)??null,setItem:(k:string,v:string)=>{x.storage.set(k,v);}};
    expect(browserBscJournal(memory,x.bindings,x.bindings.adapter).load()).toBeNull();
    expect(browserBscJournal(memory,{...x.bindings,directRouteId:"3"},ALICE).load()?.sourceHash).toBe(TX);
    const key=[...x.storage.keys()][0];x.storage.set(key,"not json");expect(()=>x.journal.load()).toThrow();
    x.storage.set(key,JSON.stringify({version:1,binding:bindingId(x.bindings),account:ALICE,phase:"invented"}));expect(()=>x.journal.load()).toThrow();
  });
  it("refuses a lying storage implementation and cross-wallet records",async()=>{
    const x=await setup();const lie=browserBscJournal({getItem:()=>null,setItem:()=>undefined},x.bindings,ALICE);
    const i:BscIntent={version:1,binding:bindingId(x.bindings),account:ALICE,asset:"USDC",route:"direct",phase:"preparing",quote:{},slippageBps:"5",createdAt:NOW};
    expect(()=>lie.save(i)).toThrow(/could not be saved/);expect(()=>x.journal.save({...i,account:x.bindings.adapter})).toThrow(/different wallet/);
  });
});

describe("a refused or abandoned wallet prompt never locks the form (Corrovera BP-W2-01)",()=>{
  it("counts a 5000 refusal before the handoff as a refusal: stopped, nothing sent, the form free",async()=>{
    const x=await setup();vi.mocked(x.port.send).mockImplementation(async(_to,_data,_value,before)=>{before();throw {code:5000,message:"Rejected"};});
    await expect(submitBscBuy(x)).rejects.toBeInstanceOf(BscSubmissionError);
    expect(x.journal.load()).toMatchObject({phase:"stopped",message:"The wallet request was rejected. Nothing further was submitted."});
    expect(isIntentPending(x.journal.load())).toBe(false);
  });
  it("persists the wallet's transaction count read just before each handoff",async()=>{
    const x=await setup();vi.mocked(x.port.nonce).mockResolvedValue(41n);
    let seen:BscIntent|null=null;vi.mocked(x.port.send).mockImplementation(async(_to,_data,_value,before)=>{before();seen=x.journal.load();return TX;});
    await submitBscBuy(x);
    expect(seen).toMatchObject({phase:"source-wallet",nonceAtHandoff:"41"});
    expect(x.port.nonce).toHaveBeenCalledWith("latest");
    expect(vi.mocked(x.port.nonce).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(x.port.send).mock.invocationCallOrder[0]);
  });
  it("opens no prompt when that read fails",async()=>{
    const x=await setup();vi.mocked(x.port.nonce).mockRejectedValue(new Error("read proxy down"));
    await expect(submitBscBuy(x)).rejects.toThrow(/transaction count could not be read, so no wallet request was opened/);
    expect(x.port.send).not.toHaveBeenCalled();expect(x.journal.load()?.phase).toBe("stopped");
  });
  const leftAtPrompt=async(nonceAtHandoff?:string)=>{
    const x=await setup();vi.mocked(x.port.send).mockImplementation(async(_to,_data,_value,before)=>{before();return new Promise<Hex>(()=>{});});
    void submitBscBuy(x);await vi.waitFor(()=>expect(x.journal.load()?.phase).toBe("source-wallet"));
    const saved=x.journal.load()!;
    if(nonceAtHandoff===undefined){const legacy={...saved};delete legacy.nonceAtHandoff;x.journal.save(legacy);}
    return {...x,intent:x.journal.load()!};
  };
  it("offers the release only from createdAt + the quote lifetime + 2 minutes, which survives a reload",async()=>{
    const x=await leftAtPrompt("7");
    expect(releasableIntent(x.intent)).toBe(true);
    expect(releaseAvailableAt(x.intent)).toBe(NOW+30_000+RELEASE_DELAY_MS);expect(RELEASE_DELAY_MS).toBe(120_000);
    await expect(releaseUnsentIntent({intent:x.intent,port:x.port,journal:x.journal,clock:()=>NOW+149_999})).rejects.toThrow(/Wait until/);
    // A reload: a fresh journal over the same storage, the browser-only validUntil gone.
    const reloaded=browserBscJournal({getItem:k=>x.storage.get(k)??null,setItem:(k,v)=>{x.storage.set(k,v);}},x.bindings,ALICE).load()!;
    expect(releaseAvailableAt(reloaded)).toBe(NOW+150_000);
    const released=await releaseUnsentIntent({intent:reloaded,port:x.port,journal:x.journal,clock:()=>NOW+150_000});
    expect(released).toMatchObject({phase:"stopped",message:"Released without a transaction. If a transaction from that prompt confirms later, this page will not track it."});
    expect(isIntentPending(x.journal.load())).toBe(false);
  });
  it("refuses when either count moved since the handoff",async()=>{
    for(const moved of ["latest","pending"] as const){
      const x=await leftAtPrompt("7");
      vi.mocked(x.port.nonce).mockImplementation(async tag=>tag===moved?8n:7n);
      await expect(releaseUnsentIntent({intent:x.intent,port:x.port,journal:x.journal,clock:()=>NOW+150_000})).rejects.toThrow("This wallet sent a transaction after the prompt opened; paste its hash to track it.");
      expect(x.journal.load()?.phase).toBe("source-wallet");
    }
  });
  it("releases an intent saved before the count was kept with the warning only",async()=>{
    const x=await leftAtPrompt();
    expect(x.intent.nonceAtHandoff).toBeUndefined();
    vi.mocked(x.port.nonce).mockClear();
    expect((await releaseUnsentIntent({intent:x.intent,port:x.port,journal:x.journal,clock:()=>NOW+150_000})).phase).toBe("stopped");
    expect(x.port.nonce).not.toHaveBeenCalled();
  });
  it("never releases an intent with a hash, or a submitted approval",async()=>{
    const x=await setup();await submitBscBuy(x);
    expect(releasableIntent(x.journal.load())).toBe(false);
    await expect(releaseUnsentIntent({intent:x.journal.load()!,port:x.port,journal:x.journal,clock:()=>NOW+10**9})).rejects.toThrow(/Only an open wallet prompt/);
    expect(releasableIntent({...x.journal.load()!,phase:"approval-wallet",sourceHash:undefined,approvalHash:AP})).toBe(false);
  });
});

describe("the buy's bridge refund (lens W2 B4)",()=>{
  it("sends the bridge's refund to the buying wallet, never the composer",async()=>{
    const x=await setup();await submitBscBuy(x);
    const send=vi.mocked(x.port.send).mock.calls.at(-1)!;
    const call=decodeFunctionData({abi:STARGATE_ABI,data:send[1]});
    expect(call.functionName).toBe("send");
    expect(call.args[2]).toBe(ALICE);
  });
});
