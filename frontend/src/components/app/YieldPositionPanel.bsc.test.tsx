import {act,cleanup,render,screen,waitFor,within} from "@testing-library/react";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {zeroAddress,type Address} from "viem";
import {YieldPositionPanel} from "./YieldPositionPanel";
import {ALICE} from "@/test/fixtures/bscBridge";

const h=vi.hoisted(()=>({
  owner:"0x9999999999999999999999999999999999999999" as Address|undefined,
  fees:true,tip:200n,vesting:0n,external:false,omitDepositSender:false,depositAssets:8n*10n**18n,missing:false,zero:false,
  read:vi.fn(),client:{getBlockNumber:vi.fn(),getBlock:vi.fn(),getContractEvents:vi.fn()},
}));
vi.mock("wagmi",()=>({useAccount:()=>({address:h.owner,chainId:56}),usePublicClient:()=>h.client,useBlockNumber:()=>({data:h.tip}),useReadContracts:h.read}));
vi.mock("@/config/contracts",async importOriginal=>{
  const actual=await importOriginal<typeof import("@/config/contracts")>();
  return {...actual,PROTOCOL_DEPLOYMENT_BLOCK:100n,get SUPPORTS_VAULT_FEE_ACCOUNTING(){return h.fees;}};
});
vi.mock("./useBookEconomics",()=>({useBookEconomics:()=>({projectedSeniorIncome:20n*10n**18n,protocolFeeBps:500n})}));
vi.mock("@/lib/bscBuyClient",()=>({bridgeRequest:vi.fn()}));
import {bridgeRequest} from "@/lib/bscBuyClient";

beforeEach(()=>{
  h.owner=ALICE;h.fees=true;h.tip=200n;h.vesting=0n;h.external=false;h.omitDepositSender=false;h.depositAssets=8n*10n**18n;h.missing=false;h.zero=false;
  vi.stubEnv("NEXT_PUBLIC_CROSS_CHAIN_BUY","true");vi.stubEnv("NEXT_PUBLIC_CHAIN_ID","1");
  h.client.getBlockNumber.mockReset().mockImplementation(async()=>h.tip);
  h.client.getBlock.mockReset().mockImplementation(async({blockNumber}:{blockNumber?:bigint})=>({number:blockNumber??h.tip,timestamp:1000n+((blockNumber??h.tip)-100n)*864n}));
  vi.spyOn(globalThis,"fetch").mockImplementation(async(input)=>{
    if(String(input).startsWith("/api/transparency/history")){
      const income=(h.tip>200n?5n:2n)*10n**18n;
      return new Response(JSON.stringify({
        ok:true,
        asOfBlock:h.tip.toString(),
        revenue:{originationFees:"0",interestFees:"0",performanceFees:"0",managementFees:"0"},
        seniorIncome:income.toString(),
        credit:{fundedPrincipal:"0",netLoss:"0",rateBps:null,byClass:[]},
      }),{status:200,headers:{"content-type":"application/json"}});
    }
    return new Response("Not found",{status:404});
  });
  h.client.getContractEvents.mockReset().mockImplementation(async({eventName,args,fromBlock}:{eventName:string;args?:{owner?:Address;to?:Address;from?:Address};fromBlock:bigint})=>{
    if(eventName==="Distributed")return [{blockNumber:fromBlock,logIndex:0,transactionHash:`0x${"11".repeat(32)}`,args:{toVault:(fromBlock>200n?3n:2n)*10n**18n}}];
    if(fromBlock>200n)return [];
    const owner=args?.owner??args?.to??h.owner??ALICE;
    const txHash=`0x${"22".repeat(32)}` as const;
    if(eventName==="Deposit")return [{blockNumber:150n,logIndex:0,transactionHash:txHash,args:{...(h.omitDepositSender?{}:{sender:owner}),assets:h.depositAssets,shares:10n*10n**24n}}];
    if(eventName==="Transfer"&&args?.to)return [{blockNumber:150n,logIndex:1,transactionHash:txHash,args:{from:h.external?"0x1111111111111111111111111111111111111111":zeroAddress,to:owner,value:10n*10n**24n}}];
    return [];
  });
  h.read.mockReset().mockImplementation(({contracts,query}:{contracts:readonly{functionName:string}[];query?:{enabled?:boolean}})=>{
    if(query?.enabled===false||h.missing)return {data:undefined};
    const values:Record<string,bigint|number>={totalAssets:h.zero?0n:100n*10n**18n,totalSupply:h.zero?0n:100n*10n**24n,unvestedYield:5n*10n**18n,yieldVestingPeriod:h.vesting,balanceOf:10n*10n**24n,previewRedeem:10n*10n**18n,performanceFeeBps:2000,managementFeeBps:100,maxManagementFeeBps:200,maxPerformanceFeeBps:3000};
    return {data:contracts.map(c=>({result:values[c.functionName]}))};
  });
  vi.mocked(bridgeRequest).mockReset().mockImplementation(async()=>({account:h.owner,balance:"1500000000000000000",value:"1600000000000000000",ethereumBlock:{number:"500"},bscBlock:{number:"600"}}));
});
afterEach(()=>{cleanup();vi.unstubAllEnvs();vi.restoreAllMocks();});

describe("actual legacy position panel embeds the separate BSC position",()=>{
  it("renders independent Ethereum and BSC units and direct-deposit gain",async()=>{
    render(<YieldPositionPanel/>);await screen.findByText(/^\+2(?:\.0+)? USDfr$/);
    const bsc=await screen.findByLabelText("BNB Chain sUSDfr position");expect(await within(bsc).findByText("1.5 sUSDfr")).toBeInTheDocument();expect(within(bsc).getByText("1.6 USDfr")).toBeInTheDocument();
    expect(screen.getByText(/^10(?:\.0+)? sUSDfr$/)).toBeInTheDocument();expect(screen.getByText("Your sUSDfr position")).toBeInTheDocument();expect(screen.getByText("Immediate")).toBeInTheDocument();
    expect(bridgeRequest).toHaveBeenCalledWith(`/api/bsc/buy/position?account=${ALICE}`,undefined,expect.anything());
  });
  it("keeps the existing position panel usable while the BSC slot is disabled",async()=>{
    vi.stubEnv("NEXT_PUBLIC_CROSS_CHAIN_BUY","false");render(<YieldPositionPanel/>);await screen.findByText(/^\+2(?:\.0+)? USDfr$/);
    expect(screen.queryByLabelText("BNB Chain sUSDfr position")).not.toBeInTheDocument();expect(bridgeRequest).not.toHaveBeenCalled();
  });
  it("does not request or invent a disconnected wallet's BSC position",async()=>{
    h.owner=undefined;render(<YieldPositionPanel/>);await screen.findByText(/Connect a wallet to see sUSDfr held/);
    expect(await screen.findByText("Connect to view")).toBeInTheDocument();expect(bridgeRequest).not.toHaveBeenCalled();
  });
  it("keeps live balances available while Ethereum history fails",async()=>{
    h.client.getContractEvents.mockRejectedValue(new Error("history unavailable"));render(<YieldPositionPanel/>);
    await screen.findByText(/Historical event reads are unavailable/);expect(screen.getByText(/^10(?:\.0+)? sUSDfr$/)).toBeInTheDocument();await screen.findByText("1.5 sUSDfr");expect(screen.getByText("Unavailable")).toBeInTheDocument();
  });
  it("does not replace Ethereum figures with a failed BSC read",async()=>{
    vi.mocked(bridgeRequest).mockRejectedValue(new Error("BSC unavailable"));render(<YieldPositionPanel/>);await screen.findByText("Read unavailable");await screen.findByText(/^\+2(?:\.0+)? USDfr$/);expect(screen.getByText(/^10(?:\.0+)? sUSDfr$/)).toBeInTheDocument();
  });
  it("does not infer personal gain for externally transferred Ethereum shares",async()=>{
    h.external=true;render(<YieldPositionPanel/>);await screen.findByText("incoming shares have no on-chain cost basis");expect(screen.getByText("Unavailable")).toBeInTheDocument();expect(screen.queryByText(/^\+2(?:\.0+)? USDfr$/)).not.toBeInTheDocument();
  });
  it("L-02 (D053): fails closed when Deposit log omits sender instead of attributing personal cost basis",async()=>{
    h.omitDepositSender=true;render(<YieldPositionPanel/>);await screen.findByText(/third-party-funded deposit|another payer/i);expect(screen.getByText("Unavailable")).toBeInTheDocument();expect(screen.queryByText(/^\+2(?:\.0+)? USDfr$/)).not.toBeInTheDocument();
  });
  it("shows a negative direct-deposit gain without changing the BSC valuation",async()=>{
    h.depositAssets=12n*10n**18n;render(<YieldPositionPanel/>);await screen.findByText(/^−2(?:\.0+)? USDfr$/);await screen.findByText("1.6 USDfr");
  });
  it("does not query unsupported legacy fee selectors",async()=>{
    h.fees=false;render(<YieldPositionPanel/>);await screen.findByText(/^\+2(?:\.0+)? USDfr$/);expect(screen.getAllByText("Not deployed")).toHaveLength(2);
    const feeReads=h.read.mock.calls.filter(([c])=>c.contracts.some((r:{functionName:string})=>r.functionName==="performanceFeeBps"));expect(feeReads.length).toBeGreaterThan(0);for(const [c] of feeReads)expect(c.query.enabled).toBe(false);
  });
  it("distinguishes active vesting from immediate recognition",async()=>{
    h.vesting=3600n;render(<YieldPositionPanel/>);await screen.findByText(/^\+2(?:\.0+)? USDfr$/);expect(screen.getByText("Vesting now")).toBeInTheDocument();expect(screen.queryByText("Immediate")).not.toBeInTheDocument();
  });
  it.each(["missing","zero"] as const)("does not invent finite yield from %s Ethereum data",async mode=>{
    h.missing=mode==="missing";h.zero=mode==="zero";const view=render(<YieldPositionPanel/>);await screen.findByText("1.5 sUSDfr");
    expect(view.container.textContent).not.toMatch(/NaN|Infinity/);expect(screen.getByText("Your sUSDfr position")).toBeInTheDocument();
  });
  it("reports a history head before deployment without discarding the BSC position",async()=>{
    h.tip=50n;render(<YieldPositionPanel/>);await screen.findByText(/Historical event reads are unavailable/);expect(h.client.getContractEvents).not.toHaveBeenCalled();await screen.findByText("1.5 sUSDfr");
  });
  it("advances Ethereum history only over new blocks and avoids counting a poll twice",async()=>{
    const view=render(<YieldPositionPanel/>);await screen.findByText(/^2(?:\.0+)? USDfr$/);expect(h.client.getBlockNumber).toHaveBeenCalledTimes(1);
    h.tip=202n;await act(async()=>{view.rerender(<YieldPositionPanel/>);});await screen.findByText(/^5(?:\.0+)? USDfr$/);
    const calls=h.client.getContractEvents.mock.calls.length;expect(calls).toBe(6);
    view.rerender(<YieldPositionPanel/>);await waitFor(()=>expect(h.client.getContractEvents).toHaveBeenCalledTimes(calls));expect(h.client.getBlockNumber).toHaveBeenCalledTimes(1);
  });
  it("keeps live Ethereum and BSC balances when an incremental history read fails",async()=>{
    const view=render(<YieldPositionPanel/>);await screen.findByText(/^\+2(?:\.0+)? USDfr$/);
    h.client.getContractEvents.mockRejectedValue(new Error("incremental history unavailable"));h.tip=202n;view.rerender(<YieldPositionPanel/>);
    await waitFor(()=>expect(h.client.getContractEvents.mock.calls.length).toBeGreaterThan(3));
    expect(screen.getByText(/^\+2(?:\.0+)? USDfr$/)).toBeInTheDocument();expect(screen.getByText(/^10(?:\.0+)? sUSDfr$/)).toBeInTheDocument();expect(screen.getByText("1.5 sUSDfr")).toBeInTheDocument();expect(h.client.getBlockNumber).toHaveBeenCalledTimes(1);
  });
  it.each(["resolve","reject"] as const)("does not overwrite a new wallet's history when its previous read later %s",async outcome=>{
    let finish!:(value:bigint)=>void,fail!:(reason:Error)=>void;const pending=new Promise<bigint>((resolve,reject)=>{finish=resolve;fail=reject;});h.client.getBlockNumber.mockReturnValueOnce(pending);
    const base=h.client.getContractEvents.getMockImplementation()!;
    h.client.getContractEvents.mockImplementation(async request=>request.eventName==="Deposit"&&request.args?.owner===ALICE?[{blockNumber:150n,logIndex:0,transactionHash:`0x${"22".repeat(32)}`,args:{assets:12n*10n**18n,shares:10n*10n**24n}}]:base(request));
    const view=render(<YieldPositionPanel/>);h.owner="0x1111111111111111111111111111111111111111";view.rerender(<YieldPositionPanel/>);await screen.findByText(/^\+2(?:\.0+)? USDfr$/);
    await act(async()=>{if(outcome==="resolve")finish(200n);else fail(new Error("old wallet unavailable"));await pending.catch(()=>undefined);});
    expect(screen.getByText(/^\+2(?:\.0+)? USDfr$/)).toBeInTheDocument();expect(screen.queryByText(/^−2(?:\.0+)? USDfr$/)).not.toBeInTheDocument();expect(screen.queryByText(/Historical event reads are unavailable/)).not.toBeInTheDocument();
  });
});
