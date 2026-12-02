import {act,cleanup,render,screen,waitFor,within} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {BscBuyPanel} from "./BscBuyPanel";
import {prepareBscBuy,bridgeJson} from "@/lib/bscBuyQuote";
import {ALICE,NOW,FixtureReader,fixtureBindings} from "@/test/fixtures/bscBridge";
import type {BscWalletPort} from "@/lib/bscBuyWallet";
import {bindingId} from "@/lib/bscBridge";

const h=vi.hoisted(()=>({closed:false,owner:"0x9999999999999999999999999999999999999999" as `0x${string}`|undefined,chainId:56,request:vi.fn(),send:vi.fn(),simulate:vi.fn(),switch:vi.fn(),status:"return-pending",quoteError:false,statusError:false,configError:false,providerMode:"ready" as "ready"|"missing"|"invalid",port:undefined as unknown}));
vi.mock("wagmi",()=>({
  useAccount:()=>({
    address:h.owner,chainId:h.chainId,
    connector:{getProvider:async()=>h.providerMode==="missing"?undefined:h.providerMode==="invalid"?{}:{request:h.request}},
  }),
}));
vi.mock("@/lib/bscBuyClient",()=>({
  bridgeRequest:vi.fn(),readBscTokenBalance:vi.fn().mockResolvedValue(1000n*10n**18n),bscWalletPort:()=>h.port,bscNonceReader:()=>h.port,switchToBsc:h.switch,verifyApprovalHash:vi.fn(),verifySourceHash:vi.fn(),
}));
import {bridgeRequest,readBscTokenBalance,verifyApprovalHash,verifySourceHash} from "@/lib/bscBuyClient";
const TX=`0x${"ab".repeat(32)}` as const;
const GUID=`0x${"cd".repeat(32)}` as const;
const RET=`0x${"ef".repeat(32)}` as const;
beforeEach(()=>{
  localStorage.clear();h.owner=ALICE;h.chainId=56;h.status="return-pending";h.quoteError=false;h.statusError=false;
  h.configError=false;h.providerMode="ready";h.closed=false;
  vi.spyOn(Date,"now").mockReturnValue(NOW);h.send.mockReset().mockResolvedValue(TX);h.simulate.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator,"locks",{configurable:true,value:{request:vi.fn(async(_name:unknown,_options:unknown,fn:(lock:unknown)=>unknown)=>fn({name:"test-lock"}))}});
  h.port={nonce:vi.fn().mockResolvedValue(7n),assertAccountAndChain:vi.fn().mockResolvedValue(undefined),assertAligned:vi.fn().mockResolvedValue(undefined),tokenBalance:vi.fn().mockResolvedValue(1000n*10n**18n),nativeBalance:vi.fn().mockResolvedValue(10n**18n),allowance:vi.fn().mockResolvedValue(1000n*10n**18n),simulate:h.simulate,send:(to:unknown,data:unknown,value:unknown,before:()=>void)=>{before();return h.send(to,data,value);},waitApproval:vi.fn().mockResolvedValue(true)};
  vi.mocked(bridgeRequest).mockImplementation(async(path,body)=>{
    if(path==="/api/bsc/buy" && !body){if(h.configError)throw new Error("Bridge configuration unavailable");return {ok:true,bindings:fixtureBindings(),...(h.closed?{availability:{available:false,message:"New purchases are closed. Saved transfers can still be tracked."}}:{})};}
    if(path==="/api/bsc/buy" && body){
      if(h.quoteError)throw new Error("Quote unavailable");
      const b=fixtureBindings();const v=body as {account:typeof ALICE;asset:"USDC"|"USDT";route:"direct"|"stake";amount:string;slippageBps:string};
      const q=await prepareBscBuy(b,{...v,amount:BigInt(v.amount),slippageBps:BigInt(v.slippageBps)},new FixtureReader(1,b),new FixtureReader(56,b),()=>NOW);
      return JSON.parse(bridgeJson({ok:true,quote:q}));
    }
    if(path==="/api/bsc/buy/status"){
      if(h.statusError)throw new Error("provider unavailable");
      return {ok:true,progress:{phase:h.status,ethereumCursor:"500",bscCursor:"700",sourceGuid:GUID,...(h.status==="frozen"?{}:{returnGuid:RET}),composeHash:TX,...(["received","refunded"].includes(h.status)?{destinationHash:TX,amount:"99900000000000000000",asset:h.status==="received"?"sUSDfr":"USDC"}:{})}};
    }
    throw new Error(`Unmocked bridge route ${path}`);
  });
});
afterEach(()=>{cleanup();vi.restoreAllMocks();});
async function review(){const user=userEvent.setup();await user.type(screen.getByLabelText("Amount on BNB Chain"),"100");await user.click(screen.getByRole("button",{name:"Get quote"}));await screen.findByText("Minimum on BNB Chain");return user;}
async function persisted(phase:"preparing"|"submitted"){
  const bindings=fixtureBindings();const quote=await prepareBscBuy(bindings,{account:ALICE,asset:"USDC",route:"direct",amount:100n*10n**18n,slippageBps:5n},new FixtureReader(1,bindings),new FixtureReader(56,bindings),()=>NOW);
  const key=`frv:bsc-buy:v1:${ALICE.toLowerCase()}`;localStorage.setItem(key,bridgeJson({version:1,binding:bindingId(bindings),account:ALICE,asset:"USDC",route:"direct",phase,quote,slippageBps:"5",createdAt:NOW,...(phase==="submitted"?{sourceHash:TX}:{})}));return key;
}
describe("BSC Buy card",()=>{
  it("floors Max to bridge precision while keeping the exact token balance visible",async()=>{
    vi.mocked(readBscTokenBalance).mockResolvedValueOnce(99n*10n**18n+123456n*10n**12n+999999n);
    render(<BscBuyPanel active/>);await waitFor(()=>expect(screen.getByRole("status",{name:"USDC balance on BNB Chain"})).toHaveTextContent("99.123456000000999999 USDC"));
    await userEvent.setup().click(screen.getByRole("button",{name:"Use maximum USDC balance"}));expect(screen.getByLabelText("Amount on BNB Chain")).toHaveValue("99.123456");expect(h.send).not.toHaveBeenCalled();
  });
  it("disables Max when the balance is below the transferable precision",async()=>{
    vi.mocked(readBscTokenBalance).mockResolvedValueOnce(999999999999n);
    render(<BscBuyPanel active/>);await waitFor(()=>expect(screen.getByRole("status",{name:"USDC balance on BNB Chain"})).toHaveTextContent("0.000000999999999999 USDC"));expect(screen.getByRole("button",{name:"Use maximum USDC balance"})).toBeDisabled();expect(h.send).not.toHaveBeenCalled();
  });
  it("labels both networks and actual output, then reviews before any wallet request",async()=>{
    render(<BscBuyPanel active/>);await review();expect(screen.getByText("Message fee you pay")).toBeInTheDocument();expect(screen.getByText("Return/refund funding (included)")).toBeInTheDocument();expect(h.send).not.toHaveBeenCalled();expect(screen.getByRole("button",{name:"Buy on BNB Chain"})).toBeEnabled();
  });
  it("submits once and shows the return journey without claiming destination receipt",async()=>{
    render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));
    await screen.findByText("sUSDfr is on its return journey to BNB Chain");expect(h.send).toHaveBeenCalledTimes(1);expect(h.simulate).toHaveBeenCalledTimes(1);expect(screen.getByRole("button",{name:"Buy on BNB Chain"})).toBeDisabled();
    expect(screen.queryByText("sUSDfr received on BNB Chain")).not.toBeInTheDocument();expect(screen.getByRole("link",{name:/Source transaction/})).toHaveAttribute("href",`https://bscscan.com/tx/${TX}`);
  });
  it("shows verified final credit and both GUIDs when the API proves completion",async()=>{
    h.status="received";render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));
    await screen.findByText("sUSDfr received on BNB Chain");expect(screen.getByRole("link",{name:/Destination receipt/})).toBeInTheDocument();expect(screen.getByText(GUID)).toBeInTheDocument();expect(screen.getByText(RET)).toBeInTheDocument();expect(screen.getByRole('link',{name:'Track outbound message on LayerZero'})).toHaveAttribute('href',`https://layerzeroscan.com/tx/${TX}`);expect(screen.getByRole('link',{name:'Track return message on LayerZero'})).toHaveAttribute('href',`https://layerzeroscan.com/tx/${TX}`);expect(h.send).toHaveBeenCalledTimes(1);
  });
  it("retains frozen and unavailable status without enabling another send",async()=>{
    h.status="frozen";render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));await screen.findByText("Funds are held for compliance review");expect(screen.getByRole("button",{name:"Buy on BNB Chain"})).toBeDisabled();expect(h.send).toHaveBeenCalledTimes(1);
  });
  it("keeps a source hash when status reads fail and resumes tracking after reload",async()=>{
    h.statusError=true;const first=render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));await screen.findByText(/Status unavailable:/);
    first.unmount();h.statusError=false;render(<BscBuyPanel active/>);await screen.findByText("sUSDfr is on its return journey to BNB Chain");expect(h.send).toHaveBeenCalledTimes(1);expect(screen.getByRole("button",{name:"Get quote"})).toBeDisabled();
  });
  it("retains a wallet handoff without a hash as unresolved",async()=>{
    h.send.mockRejectedValue(new Error("connection closed"));render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));
    await screen.findByLabelText("Transaction hash from your wallet");expect(screen.getByRole("button",{name:"Buy on BNB Chain"})).toBeDisabled();expect(screen.getByText(/Checking it never submits the buy automatically/)).toBeInTheDocument();expect(h.send).toHaveBeenCalledTimes(1);
  });
  it("clears a reviewed quote when amount, asset or route changes",async()=>{
    render(<BscBuyPanel active/>);const user=await review();await user.selectOptions(screen.getByLabelText("You pay"),"USDT");expect(screen.queryByText("Minimum on BNB Chain")).not.toBeInTheDocument();expect(screen.getByRole("button",{name:"Buy on BNB Chain"})).toBeDisabled();expect(h.send).not.toHaveBeenCalled();
  });
  it("requires BNB Chain for a wallet handoff and supports a deliberate switch",async()=>{
    h.chainId=1;render(<BscBuyPanel active/>);const user=await review();expect(screen.getByRole("button",{name:"Buy on BNB Chain"})).toBeDisabled();await user.click(screen.getByRole("button",{name:"Switch wallet to BNB Chain"}));await waitFor(()=>expect(h.switch).toHaveBeenCalled());expect(h.send).not.toHaveBeenCalled();
  });
  it("shows unavailable quotes without fabricating numbers",async()=>{
    h.quoteError=true;render(<BscBuyPanel active/>);const user=userEvent.setup();await user.type(screen.getByLabelText("Amount on BNB Chain"),"100");await user.click(screen.getByRole("button",{name:"Get quote"}));await screen.findByText("Quote unavailable");expect(screen.queryByText("Minimum on BNB Chain")).not.toBeInTheDocument();expect(h.send).not.toHaveBeenCalled();
  });
  it("refuses another tab's lock without opening the wallet",async()=>{
    Object.defineProperty(navigator,"locks",{configurable:true,value:{request:async(_name:unknown,_options:unknown,fn:(lock:null)=>unknown)=>fn(null)}});
    render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));await screen.findByText(/Another tab is preparing/);expect(h.send).not.toHaveBeenCalled();
  });
  it("blocks corrupt saved tracking data",async()=>{
    localStorage.setItem(`frv:bsc-buy:v1:${ALICE.toLowerCase()}`,"corrupt");
    render(<BscBuyPanel active/>);await screen.findByText(/Status unavailable:/);
    const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));expect(h.send).not.toHaveBeenCalled();
  });
  it("recovers an unknown source handoff by verifying a pasted hash without submitting again",async()=>{
    h.send.mockRejectedValue(new Error("connection closed"));render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));
    await user.type(await screen.findByLabelText("Transaction hash from your wallet"),TX);await user.click(screen.getByRole("button",{name:"Check recorded transaction"}));await screen.findByText("sUSDfr is on its return journey to BNB Chain");expect(verifySourceHash).toHaveBeenCalledWith(TX,ALICE,"USDC",expect.any(String),30000n);expect(h.send).toHaveBeenCalledTimes(1);
  });
  it("does not replace an unresolved intent with a mismatched pasted transaction",async()=>{
    vi.mocked(verifySourceHash).mockRejectedValueOnce(new Error("does not match the saved send"));h.send.mockRejectedValue(new Error("connection closed"));render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));await user.type(await screen.findByLabelText("Transaction hash from your wallet"),TX);await user.click(screen.getByRole("button",{name:"Check recorded transaction"}));await screen.findByText("does not match the saved send");expect(screen.getByRole("button",{name:"Buy on BNB Chain"})).toBeDisabled();expect(h.send).toHaveBeenCalledTimes(1);
  });
  it("resolves a known approval receipt and requires a fresh review before buying",async()=>{
    const port=h.port as {allowance:ReturnType<typeof vi.fn>;waitApproval:ReturnType<typeof vi.fn>};port.allowance.mockResolvedValue(0n);port.waitApproval.mockRejectedValueOnce(new Error("receipt offline"));
    render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));await screen.findByRole("link",{name:/Token approval/});await user.click(screen.getByRole("button",{name:"Check recorded transaction"}));await screen.findByText(/Preparation resolved/);expect(verifyApprovalHash).toHaveBeenCalledWith(TX,ALICE,"USDC",100n*10n**18n);expect(h.send).toHaveBeenCalledTimes(1);expect(screen.getByRole("button",{name:"Buy on BNB Chain"})).toBeDisabled();
  });
  it.each(["refunded","source-reverted","hold-resolved"])("shows %s without mislabelling it as a share receipt",async phase=>{
    h.status=phase;render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));await screen.findByText(phase==="refunded"?"Stablecoin refund received on BNB Chain":phase==="source-reverted"?"The BSC transaction reverted":"The hold was resolved on Ethereum");expect(screen.queryByText("sUSDfr received on BNB Chain")).not.toBeInTheDocument();expect(h.send).toHaveBeenCalledTimes(1);expect(screen.getByRole("button",{name:"Buy on BNB Chain"})).toBeDisabled();
  });
  it("quotes the USDT market-then-stake route and shows input dust explicitly",async()=>{
    render(<BscBuyPanel active/>);const user=userEvent.setup();await user.selectOptions(screen.getByLabelText("You pay"),"USDT");await user.selectOptions(screen.getByLabelText("Ethereum purchase route"),"stake");await user.selectOptions(screen.getByLabelText("Slippage limit"),"50");await user.type(screen.getByLabelText("Amount on BNB Chain"),"100.000000000000000001");await user.click(screen.getByRole("button",{name:"Get quote"}));await screen.findByText("Dust left in your wallet");expect(bridgeRequest).toHaveBeenCalledWith("/api/bsc/buy",expect.objectContaining({asset:"USDT",route:"stake",slippageBps:"50"}),expect.any(AbortSignal));expect(h.send).not.toHaveBeenCalled();
  });
  it("offers no wallet request when the browser has no Web Locks",async()=>{
    render(<BscBuyPanel active/>);const user=await review();Object.defineProperty(navigator,"locks",{configurable:true,value:undefined});await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));await screen.findByText(/This browser cannot protect/);expect(h.send).not.toHaveBeenCalled();
  });
  it("keeps purchases disabled when the bridge configuration is unavailable",async()=>{
    h.configError=true;render(<BscBuyPanel active/>);await screen.findByText("Bridge configuration unavailable");
    const user=userEvent.setup();await user.type(screen.getByLabelText("Amount on BNB Chain"),"100");expect(screen.getByRole("button",{name:"Get quote"})).toBeDisabled();expect(h.send).not.toHaveBeenCalled();
  });
  it.each(["missing","invalid"] as const)("refuses a %s wallet provider before saving a handoff",async mode=>{
    h.providerMode=mode;render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));
    await screen.findByText("Connect a supported wallet first.");expect(h.send).not.toHaveBeenCalled();expect(localStorage.getItem(`frv:bsc-buy:v1:${ALICE.toLowerCase()}`)).toBeNull();
  });
  it.each(["resolve","reject"] as const)("ignores an old account's quote %s after a wallet change",async outcome=>{
    let finish!:(value:unknown)=>void,fail!:(reason:Error)=>void;const pending=new Promise((resolve,reject)=>{finish=resolve;fail=reject;});
    const base=vi.mocked(bridgeRequest).getMockImplementation()!;vi.mocked(bridgeRequest).mockImplementation((path,body,signal)=>path==="/api/bsc/buy"&&body?pending:base(path,body,signal));
    const view=render(<BscBuyPanel active/>);const user=userEvent.setup();await user.type(screen.getByLabelText("Amount on BNB Chain"),"100");await user.click(screen.getByRole("button",{name:"Get quote"}));
    const old=vi.mocked(bridgeRequest).mock.calls.find(([path,body])=>path==="/api/bsc/buy"&&body)!;
    h.owner="0x1111111111111111111111111111111111111111";view.rerender(<BscBuyPanel active/>);
    await act(async()=>{if(outcome==="resolve")finish(await base(...old));else fail(new Error("Old quote error"));await pending.catch(()=>undefined);});
    expect(screen.queryByText("Minimum on BNB Chain")).not.toBeInTheDocument();expect(screen.queryByText("Old quote error")).not.toBeInTheDocument();expect(h.send).not.toHaveBeenCalled();
  });
  it("does not let an old status reply overwrite another tab's newer intent",async()=>{
    let finish!:(value:unknown)=>void;const pending=new Promise(resolve=>{finish=resolve;});const next=`0x${"12".repeat(32)}`;
    const base=vi.mocked(bridgeRequest).getMockImplementation()!;vi.mocked(bridgeRequest).mockImplementation((path,body,signal)=>path==="/api/bsc/buy/status"&&(body as {sourceHash?:string})?.sourceHash===TX?pending:base(path,body,signal));
    render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));await waitFor(()=>expect(bridgeRequest).toHaveBeenCalledWith("/api/bsc/buy/status",expect.anything(),expect.anything()));
    const key=`frv:bsc-buy:v1:${ALICE.toLowerCase()}`,saved=JSON.parse(localStorage.getItem(key)!);localStorage.setItem(key,JSON.stringify({...saved,phase:"submitted",sourceHash:next,progress:undefined}));
    await act(async()=>{finish({progress:{phase:"received",ethereumCursor:"500",bscCursor:"700",sourceGuid:GUID,returnGuid:RET,composeHash:TX,destinationHash:TX,amount:"1",asset:"sUSDfr"}});await pending;});
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({phase:"submitted",sourceHash:next});expect(screen.queryByText("sUSDfr received on BNB Chain")).not.toBeInTheDocument();expect(h.send).toHaveBeenCalledTimes(1);
    await act(async()=>{window.dispatchEvent(new Event("storage"));});await screen.findByText("sUSDfr is on its return journey to BNB Chain");expect(screen.getByRole("link",{name:/Source transaction/})).toHaveAttribute("href",`https://bscscan.com/tx/${next}`);
  });
  it("does not replace a concurrently submitted intent while recovering an old wallet handoff",async()=>{
    h.send.mockRejectedValue(new Error("connection closed"));render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));await screen.findByLabelText("Transaction hash from your wallet");
    const key=`frv:bsc-buy:v1:${ALICE.toLowerCase()}`,saved=JSON.parse(localStorage.getItem(key)!);localStorage.setItem(key,JSON.stringify({...saved,phase:"submitted",sourceHash:TX}));
    await user.click(screen.getByRole("button",{name:"Check recorded transaction"}));await screen.findByText("Keep tracking this intent before another purchase.");
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({phase:"submitted",sourceHash:TX});expect(h.send).toHaveBeenCalledTimes(1);
  });
  it("resolves an interrupted pre-wallet preparation without submitting anything",async()=>{
    const key=await persisted("preparing");render(<BscBuyPanel active/>);await userEvent.setup().click(await screen.findByRole("button",{name:"Resolve interrupted preparation"}));
    await screen.findByText(/Preparation resolved/);expect(JSON.parse(localStorage.getItem(key)!).phase).toBe("stopped");expect(h.send).not.toHaveBeenCalled();expect(screen.getByRole("button",{name:"Buy on BNB Chain"})).toBeDisabled();
  });
  it.each(["resolve","reject"] as const)("discards a configuration response after unmount when it later %s",async outcome=>{
    let finish!:(value:unknown)=>void,fail!:(reason:Error)=>void;const pending=new Promise((resolve,reject)=>{finish=resolve;fail=reject;});vi.mocked(bridgeRequest).mockReturnValueOnce(pending);
    const view=render(<BscBuyPanel active/>);view.unmount();await act(async()=>{if(outcome==="resolve")finish({bindings:fixtureBindings()});else fail(new Error("old configuration unavailable"));await pending.catch(()=>undefined);});
    expect(h.send).not.toHaveBeenCalled();expect(localStorage.length).toBe(0);
  });
  it("resumes saved progress with its exact cursors and known compose hash",async()=>{
    const key=await persisted("submitted"),saved=JSON.parse(localStorage.getItem(key)!);const progress={phase:"return-pending",ethereumCursor:"500",bscCursor:"700",sourceGuid:GUID,returnGuid:RET,composeHash:TX};
    localStorage.setItem(key,JSON.stringify({...saved,progress}));render(<BscBuyPanel active/>);await screen.findByText("sUSDfr is on its return journey to BNB Chain");
    await waitFor(()=>expect(bridgeRequest).toHaveBeenCalledWith("/api/bsc/buy/status",expect.objectContaining({ethereumCursor:"500",bscCursor:"700",composeHash:TX}),expect.anything()));expect(h.send).not.toHaveBeenCalled();
  });
  it("retains a preparation while another tab holds its recovery lock",async()=>{
    const key=await persisted("preparing");Object.defineProperty(navigator,"locks",{configurable:true,value:{request:async(_name:unknown,_options:unknown,fn:(lock:null)=>unknown)=>fn(null)}});render(<BscBuyPanel active/>);
    await userEvent.setup().click(await screen.findByRole("button",{name:"Resolve interrupted preparation"}));await screen.findByText("Another tab is working on this intent.");expect(JSON.parse(localStorage.getItem(key)!).phase).toBe("preparing");expect(h.send).not.toHaveBeenCalled();
  });
  it("refuses recovery when another tab has removed the saved intent",async()=>{
    const key=await persisted("preparing");render(<BscBuyPanel active/>);const button=await screen.findByRole("button",{name:"Resolve interrupted preparation"});localStorage.removeItem(key);
    await userEvent.setup().click(button);await screen.findByText("No saved intent was found.");expect(localStorage.getItem(key)).toBeNull();expect(h.send).not.toHaveBeenCalled();
  });
  it("recovers an approval handoff from the wallet hash and requires a fresh review",async()=>{
    vi.mocked((h.port as BscWalletPort).allowance).mockResolvedValue(0n);h.send.mockRejectedValueOnce(new Error("connection closed"));render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));
    await user.type(await screen.findByLabelText("Transaction hash from your wallet"),TX);await user.click(screen.getByRole("button",{name:"Check recorded transaction"}));await screen.findByText(/Preparation resolved/);
    expect(verifyApprovalHash).toHaveBeenCalledWith(TX,ALICE,"USDC",100n*10n**18n);expect(h.send).toHaveBeenCalledTimes(1);expect(screen.getByRole("button",{name:"Buy on BNB Chain"})).toBeDisabled();
  });
  it("expires a visible quote before allowing another wallet request",async()=>{
    const timer=vi.spyOn(window,"setInterval");render(<BscBuyPanel active/>);await review();const tick=timer.mock.calls.find(([,ms])=>ms===1000)?.[0];expect(typeof tick).toBe("function");
    vi.mocked(Date.now).mockReturnValue(NOW+120_000);await act(async()=>{(tick as ()=>void)();});expect(screen.getByText("Expired; refresh before buying")).toBeInTheDocument();expect(screen.getByRole("button",{name:"Buy on BNB Chain"})).toBeDisabled();expect(h.send).not.toHaveBeenCalled();
  });
  it("keeps a saved preparation unresolved when this browser cannot protect recovery with Web Locks",async()=>{
    const key=await persisted("preparing");Object.defineProperty(navigator,"locks",{configurable:true,value:undefined});render(<BscBuyPanel active/>);
    await userEvent.setup().click(await screen.findByRole("button",{name:"Resolve interrupted preparation"}));await screen.findByText("Browser Web Locks support is required.");
    expect(JSON.parse(localStorage.getItem(key)!).phase).toBe("preparing");expect(h.send).not.toHaveBeenCalled();
  });
  it("keeps submitted tracking identifiers while Web Locks are unavailable",async()=>{
    const key=await persisted("submitted");Object.defineProperty(navigator,"locks",{configurable:true,value:undefined});render(<BscBuyPanel active/>);
    await screen.findByText(/Protected bridge tracking requires browser Web Locks support/);expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({phase:"submitted",sourceHash:TX});expect(h.send).not.toHaveBeenCalled();
  });
  it("does not commit a terminal status while another tab owns the wallet lock",async()=>{
    const key=await persisted("submitted");h.status="received";const locks=vi.fn(async(_name:unknown,_options:unknown,fn:(lock:null)=>unknown)=>fn(null));Object.defineProperty(navigator,"locks",{configurable:true,value:{request:locks}});render(<BscBuyPanel active/>);
    await waitFor(()=>expect(locks).toHaveBeenCalled());expect(JSON.parse(localStorage.getItem(key)!).phase).toBe("submitted");expect(screen.queryByText("sUSDfr received on BNB Chain")).not.toBeInTheDocument();expect(h.send).not.toHaveBeenCalled();
  });
  it("drops a status commit if the page unmounts while acquiring the browser lock",async()=>{
    const key=await persisted("submitted");let acquire!:()=>void,finish!:()=>void;const pending=new Promise<void>(resolve=>{finish=resolve;});
    const locks=vi.fn(async(_name:unknown,_options:unknown,fn:(lock:unknown)=>unknown)=>{acquire=()=>{fn({name:"held"});finish();};await pending;});Object.defineProperty(navigator,"locks",{configurable:true,value:{request:locks}});
    const view=render(<BscBuyPanel active/>);await waitFor(()=>expect(locks).toHaveBeenCalled());const saved=localStorage.getItem(key);view.unmount();
    await act(async()=>{acquire();await pending;});expect(localStorage.getItem(key)).toBe(saved);expect(h.send).not.toHaveBeenCalled();
  });
  it("keeps disconnected quoting disabled",async()=>{h.owner=undefined;render(<BscBuyPanel active/>);await screen.findByText("Connect a wallet to request a quote.");expect(screen.getByRole("button",{name:"Get quote"})).toBeDisabled();expect(h.send).not.toHaveBeenCalled();});
  it("ignores a terminal status acknowledgement received after unmount",async()=>{
    let acknowledge!:(value:unknown)=>void;const delayed=new Promise(resolve=>{acknowledge=resolve;});const base=vi.mocked(bridgeRequest).getMockImplementation()!;vi.mocked(bridgeRequest).mockImplementation((path,body,signal)=>path==="/api/bsc/buy/status"?delayed:base(path,body,signal));
    const view=render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));await waitFor(()=>expect(bridgeRequest).toHaveBeenCalledWith("/api/bsc/buy/status",expect.anything(),expect.anything()));view.unmount();
    await act(async()=>{acknowledge({ok:true,progress:{phase:"received",ethereumCursor:"500",bscCursor:"700",sourceGuid:GUID,returnGuid:RET,composeHash:TX,destinationHash:TX,amount:"99900000000000000000",asset:"sUSDfr"}});await delayed;});
    expect(JSON.parse(localStorage.getItem(`frv:bsc-buy:v1:${ALICE.toLowerCase()}`)!).phase).toBe("submitted");expect(h.send).toHaveBeenCalledTimes(1);
  });
  it.each(["alignment","approval"] as const)("opens no further wallet request after unmount during %s",async stage=>{
    const port=h.port as BscWalletPort;let release!:()=>void;const pending=new Promise<void>(resolve=>{release=resolve;});
    if(stage==="alignment")vi.mocked(port.assertAligned).mockImplementation(()=>pending);
    else{
      vi.mocked(port.allowance).mockResolvedValueOnce(0n).mockResolvedValue(100n*10n**18n);
      vi.mocked(port.waitApproval).mockImplementation(async()=>{await pending;return true;});
    }
    const view=render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));
    await waitFor(()=>expect(stage==="alignment"?port.assertAligned:port.waitApproval).toHaveBeenCalled());view.unmount();
    await act(async()=>{release();await pending;});
    expect(h.send).toHaveBeenCalledTimes(stage==="alignment"?0:1);
    expect(JSON.parse(localStorage.getItem(`frv:bsc-buy:v1:${ALICE.toLowerCase()}`)!).phase).toBe("stopped");
  });
  it("keeps a returned source hash when the wallet replies after unmount",async()=>{
    let acknowledge!:(hash:typeof TX)=>void;const pending=new Promise<typeof TX>(resolve=>{acknowledge=resolve;});h.send.mockImplementation(()=>pending);
    const view=render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));
    await waitFor(()=>expect(h.send).toHaveBeenCalledTimes(1));view.unmount();
    await act(async()=>{acknowledge(TX);await pending;});
    expect(JSON.parse(localStorage.getItem(`frv:bsc-buy:v1:${ALICE.toLowerCase()}`)!)).toMatchObject({phase:"submitted",sourceHash:TX});
    expect(h.send).toHaveBeenCalledTimes(1);
  });
  it("never carries a previous purchase's received badge into a new pending intent",async()=>{
    const nextTx=`0x${"12".repeat(32)}` as const;h.status="received";h.send.mockResolvedValueOnce(TX).mockResolvedValueOnce(nextTx);
    let acknowledge!:(value:unknown)=>void;const delayed=new Promise(resolve=>{acknowledge=resolve;});const base=vi.mocked(bridgeRequest).getMockImplementation()!;
    vi.mocked(bridgeRequest).mockImplementation((path,body,signal)=>path==="/api/bsc/buy/status" && (body as {sourceHash?:string})?.sourceHash===nextTx?delayed:base(path,body,signal));
    render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));await screen.findByText("sUSDfr received on BNB Chain");
    await user.click(screen.getByRole("button",{name:"Get quote"}));await screen.findByText("Minimum on BNB Chain");await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));await waitFor(()=>expect(h.send).toHaveBeenCalledTimes(2));
    try{const current=within(screen.getByRole("region",{name:"Current bridge transfer"}));expect(current.queryByText("sUSDfr received on BNB Chain")).not.toBeInTheDocument();expect(current.queryByRole("link",{name:/Destination receipt/})).not.toBeInTheDocument();expect(within(screen.getByRole("region",{name:`Saved bridge transfer ${TX}`})).getByText("sUSDfr received on BNB Chain")).toBeInTheDocument();}
    finally{await act(async()=>{acknowledge({ok:true,progress:{phase:"return-pending",ethereumCursor:"500",bscCursor:"700",sourceGuid:GUID,returnGuid:RET,composeHash:TX}});await delayed;});}
  });
});

describe("stalled purchases keep recovery records while the wallet form can be reused",()=>{
 it("moves a pending transfer into history only after acknowledgement and never opens a wallet or claims a refund",async()=>{
  h.status="awaiting-verification";const key=await persisted("submitted");render(<BscBuyPanel active/>);
  await screen.findByText("Waiting for LayerZero verification on Ethereum");expect(screen.getByRole("button",{name:"Move to transfer history"})).toBeDisabled();
  const user=userEvent.setup();await user.click(screen.getByRole("checkbox",{name:"I understand this transfer may still complete"}));await user.click(screen.getByRole("button",{name:"Move to transfer history"}));
  await screen.findByText("Transfer history (1)");expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({phase:"submitted",sourceHash:TX,trackingOnly:true});
  expect(screen.getByLabelText("Amount on BNB Chain")).toBeEnabled();expect(screen.getByLabelText("Amount on BNB Chain")).toHaveValue("");expect(screen.queryByText("Stablecoin refund received on BNB Chain")).not.toBeInTheDocument();
  expect(screen.getByRole("link",{name:"Official LayerZero support"})).toHaveAttribute("href","https://docs.layerzero.network/community");expect(h.send).not.toHaveBeenCalled();
 });
 it("retains history after reload while allowing a fresh independent quote",async()=>{
  h.status="awaiting-verification";await persisted("submitted");const first=render(<BscBuyPanel active/>);const user=userEvent.setup();
  await user.click(await screen.findByRole("checkbox",{name:"I understand this transfer may still complete"}));await user.click(screen.getByRole("button",{name:"Move to transfer history"}));await screen.findByText("Transfer history (1)");first.unmount();
  render(<BscBuyPanel active/>);await screen.findByText("Transfer history (1)");await review();expect(screen.getByRole("button",{name:"Buy on BNB Chain"})).toBeEnabled();expect(h.send).not.toHaveBeenCalled();expect(screen.getByText(GUID)).toBeInTheDocument();
 });
 it("keeps the original transfer in history after a newly reviewed purchase is submitted",async()=>{
  h.status="awaiting-verification";await persisted("submitted");render(<BscBuyPanel active/>);const user=userEvent.setup();
  await user.click(await screen.findByRole("checkbox",{name:"I understand this transfer may still complete"}));await user.click(screen.getByRole("button",{name:"Move to transfer history"}));await screen.findByText("Transfer history (1)");
  const next=`0x${"12".repeat(32)}` as const;h.send.mockResolvedValueOnce(next);await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));await waitFor(()=>expect(h.send).toHaveBeenCalledTimes(1));
  const active=JSON.parse(localStorage.getItem(`frv:bsc-buy:v1:${ALICE.toLowerCase()}`)!);expect(active).toMatchObject({sourceHash:next,phase:"submitted"});expect(active.trackingOnly).toBeUndefined();
  const history=JSON.parse(localStorage.getItem(`frv:bsc-buy-history:v1:${ALICE.toLowerCase()}`)!);expect(history.intents).toHaveLength(1);expect(history.intents[0]).toMatchObject({sourceHash:TX,trackingOnly:true,phase:"submitted"});
 });
 it("does not offer a history release for a source handoff with no known hash",async()=>{
  h.send.mockRejectedValue(new Error("connection closed"));render(<BscBuyPanel active/>);const user=await review();await user.click(screen.getByRole("button",{name:"Buy on BNB Chain"}));await screen.findByLabelText("Transaction hash from your wallet");
  expect(screen.queryByRole("button",{name:"Move to transfer history"})).not.toBeInTheDocument();expect(h.send).toHaveBeenCalledTimes(1);
 });
 it("retains pending data if another tab holds the history handoff lock",async()=>{
  h.status="awaiting-verification";const key=await persisted("submitted");render(<BscBuyPanel active/>);const user=userEvent.setup();
  await user.click(await screen.findByRole("checkbox",{name:"I understand this transfer may still complete"}));Object.defineProperty(navigator,"locks",{configurable:true,value:{request:async(_name:unknown,_options:unknown,fn:(lock:null)=>unknown)=>fn(null)}});
  await user.click(screen.getByRole("button",{name:"Move to transfer history"}));await screen.findByText("Another tab is working on this transfer.");expect(JSON.parse(localStorage.getItem(key)!).trackingOnly).toBeUndefined();expect(h.send).not.toHaveBeenCalled();
 });
});

async function atPrompt(createdAt:number,nonceAtHandoff?:string){
  const bindings=fixtureBindings();const quote=await prepareBscBuy(bindings,{account:ALICE,asset:"USDC",route:"direct",amount:100n*10n**18n,slippageBps:5n},new FixtureReader(1,bindings),new FixtureReader(56,bindings),()=>NOW);
  localStorage.setItem(`frv:bsc-buy:v1:${ALICE.toLowerCase()}`,bridgeJson({version:1,binding:bindingId(bindings),account:ALICE,asset:"USDC",route:"direct",phase:"source-wallet",quote,slippageBps:"5",createdAt,...(nonceAtHandoff?{nonceAtHandoff}:{})}));
}
describe("purchases closed while saved transfers stay trackable (owner decision W-D4, Corrovera BP-W2-10)",()=>{
  it("shows the server's closed message and disables quote and buy, while Check recorded transaction stays enabled",async()=>{
    h.closed=true;await atPrompt(NOW);
    render(<BscBuyPanel active/>);
    expect(await screen.findByText("New purchases are closed. Saved transfers can still be tracked.")).toBeInTheDocument();
    expect(screen.getByRole("button",{name:"Get quote"})).toBeDisabled();
    expect(screen.getByRole("button",{name:"Buy on BNB Chain"})).toBeDisabled();
    expect(await screen.findByRole("button",{name:"Check recorded transaction"})).toBeEnabled();
  });
  it("says a first purchase needs a second quote after its approval",async()=>{
    render(<BscBuyPanel active/>);await review();
    expect(screen.getByText("Your first purchase needs a token approval first; after it confirms, refresh the quote and confirm again.")).toBeInTheDocument();
  });
});

describe("releasing a wallet prompt that never produced a hash (Corrovera BP-W2-01)",()=>{
  it("is not offered before the quote has been expired for two minutes",async()=>{
    await atPrompt(NOW-149_999,"7");
    render(<BscBuyPanel active/>);
    expect(await screen.findByText(/you can release it here from/)).toBeInTheDocument();
    expect(screen.queryByRole("button",{name:"I did not send this"})).toBeNull();
  });
  it("releases after a reload when this wallet's transaction count has not moved",async()=>{
    await atPrompt(NOW-150_000,"7");
    render(<BscBuyPanel active/>);
    await userEvent.setup().click(await screen.findByRole("button",{name:"I did not send this"}));
    expect(await screen.findByText("Released without a transaction. If a transaction from that prompt confirms later, this page will not track it.")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(`frv:bsc-buy:v1:${ALICE.toLowerCase()}`)!).phase).toBe("stopped");
    expect(h.send).not.toHaveBeenCalled();
  });
  it("refuses when the count moved, and keeps the intent",async()=>{
    await atPrompt(NOW-150_000,"6");
    render(<BscBuyPanel active/>);
    await userEvent.setup().click(await screen.findByRole("button",{name:"I did not send this"}));
    expect(await screen.findByText("This wallet sent a transaction after the prompt opened; paste its hash to track it.")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(`frv:bsc-buy:v1:${ALICE.toLowerCase()}`)!).phase).toBe("source-wallet");
  });
});
