import {encodeFunctionResult,parseAbi} from "viem";
import {afterEach,describe,expect,it,vi} from "vitest";
import {BRIDGE,BRIDGE_VIEW_ABI,BSC_ASSETS} from "./bscBridge";
import {bridgeClients,bridgeReader,bridgeFetch,loadBscBuyConfig,readBridgeBody,validateBscReadRequest} from "./bscBuy.server";
import {fixtureBindings,ALICE} from "@/test/fixtures/bscBridge";

const env=()=>({NEXT_PUBLIC_CROSS_CHAIN_BUY:"true",NEXT_PUBLIC_CHAIN_ID:"1",BSC_BUY_ENABLED:"true",BSC_BUY_DEPLOYMENT_JSON:JSON.stringify(fixtureBindings()),BSC_BUY_ETHEREUM_RPC_URL:"https://ethereum.invalid/private-key",BSC_BUY_BSC_RPC_URL:"https://bsc.invalid/private-key"});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();});
describe("BSC server configuration and RPC boundary",()=>{
  it("requires both flags and the mainnet build before touching deployment JSON",()=>{
    for(const change of [{BSC_BUY_ENABLED:"false"},{NEXT_PUBLIC_CROSS_CHAIN_BUY:"false"},{NEXT_PUBLIC_CHAIN_ID:"11155111"}])expect(()=>loadBscBuyConfig({...env(),...change,BSC_BUY_DEPLOYMENT_JSON:"garbage"})).toThrow(/not enabled/);
  });
  it("returns public bindings separately from private provider URLs",()=>{
    const c=loadBscBuyConfig(env());expect(JSON.stringify(c.bindings)).not.toContain("private-key");expect(c.bscRpc).toContain("private-key");
  });
  it.each(["", "{", "x".repeat(8193)])("refuses bad deployment JSON",raw=>expect(()=>loadBscBuyConfig({...env(),BSC_BUY_DEPLOYMENT_JSON:raw})).toThrow());
  it.each(["http://example.invalid","file:///tmp/secret","javascript:alert(1)","not-a-url",""])("rejects unsafe or missing provider %s",url=>expect(()=>loadBscBuyConfig({...env(),BSC_BUY_BSC_RPC_URL:url})).toThrow());
  it("permits an explicit localhost development fork, never production HTTP",()=>{
    expect(loadBscBuyConfig({...env(),NODE_ENV:"test",BSC_BUY_BSC_RPC_URL:"http://127.0.0.1:8556"}).bscRpc).toContain("8556");
    expect(()=>loadBscBuyConfig({...env(),NODE_ENV:"production",BSC_BUY_BSC_RPC_URL:"http://127.0.0.1:8556"})).toThrow();
  });
  it.each([null,[],{}, {method:"eth_chainId",params:[] ,unused:"ignored"}])("validates RPC request shape",r=>{
    if(r && !Array.isArray(r) && "method" in r)expect(validateBscReadRequest(r,fixtureBindings()).method).toBe("eth_chainId");else expect(()=>validateBscReadRequest(r,fixtureBindings())).toThrow();
  });
  it("allows only bounded source reads needed for alignment, simulation and receipt waiting",()=>{
    const b=fixtureBindings();
    const reads=[{method:"eth_chainId",params:[]},{method:"eth_blockNumber",params:[]},{method:"eth_getBlockByNumber",params:["latest",false]},{method:"eth_getBlockByHash",params:[`0x${"ab".repeat(32)}`,false]},{method:"eth_getBalance",params:[ALICE,"latest"]},{method:"eth_getTransactionReceipt",params:[`0x${"ab".repeat(32)}`]},{method:"eth_getTransactionByHash",params:[`0x${"ab".repeat(32)}`]},{method:"eth_call",params:[{to:BSC_ASSETS.USDC.pool,from:ALICE,data:"0x12345678",value:"0x1"},"latest"]}];
    for(const r of reads)expect(validateBscReadRequest(r,b)).toEqual(r);
  });
  it.each([
    {method:"eth_sendRawTransaction",params:["0x1234"]}, {method:"eth_sendTransaction",params:[{}]},
    {method:"eth_getLogs",params:[{}]}, {method:"eth_getBlockByNumber",params:["latest",true]},
    {method:"eth_getBalance",params:[ALICE,"pending"]}, {method:"eth_getBalance",params:["0x", "latest"]},
    {method:"eth_getBlockByNumber",params:["0x00",false]}, {method:"eth_getTransactionReceipt",params:["0xab"]},
    {method:"eth_call",params:[{to:BRIDGE.usdc,data:"0x12345678"},"latest"]},
    {method:"eth_call",params:[{to:BSC_ASSETS.USDC.pool,data:"0x123456789"},"latest"]},
    {method:"eth_call",params:[{to:BSC_ASSETS.USDC.pool,data:"0x12345678",value:"0x00"},"latest"]},
    {method:"eth_call",params:[{to:BSC_ASSETS.USDC.pool,data:"0x12345678",from:"bad"},"latest"]},
    {method:"eth_call",params:[{to:BSC_ASSETS.USDC.pool,data:"0x12345678",gas:"0xffffffffff"},"latest"]},
    {method:"eth_call",params:[{to:BSC_ASSETS.USDC.pool,data:"0x12345678"},"latest",{}]},
  ])("refuses unbounded, unsigned-write relay and malformed requests %j",r=>expect(()=>validateBscReadRequest(r,fixtureBindings())).toThrow());
  it("allows this wallet's transaction count at latest or pending only, for the guarded release (Corrovera BP-W2-01)",()=>{
    const b=fixtureBindings();
    for(const tag of ["latest","pending"])expect(validateBscReadRequest({method:"eth_getTransactionCount",params:[ALICE,tag]},b)).toEqual({method:"eth_getTransactionCount",params:[ALICE,tag]});
    for(const params of [[ALICE,"earliest"],[ALICE,"0x10"],[ALICE],["0x12","latest"],[ALICE,"latest",1]])expect(()=>validateBscReadRequest({method:"eth_getTransactionCount",params},b)).toThrow();
  });
  it("rejects invalid JSON, content type and oversized body streams",async()=>{
    await expect(readBridgeBody(new Request("http://local.invalid",{method:"POST",body:"{}"}))).rejects.toThrow(/JSON/);
    await expect(readBridgeBody(new Request("http://local.invalid",{method:"POST",headers:{"content-type":"application/json"},body:"{"}))).rejects.toThrow();
    await expect(readBridgeBody(new Request("http://local.invalid",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify("x".repeat(17_000))}))).rejects.toThrow(/too large/);
  });
  it("parses a small JSON body",async()=>expect(await readBridgeBody(new Request("http://local.invalid",{method:"POST",headers:{"content-type":"application/json"},body:'{"a":1}'}))).toEqual({a:1}));
  it("bounds provider response bytes and hides error bodies",async()=>{
    vi.stubGlobal("fetch",vi.fn().mockResolvedValue(new Response("credentials",{status:500})));
    await expect(bridgeFetch("https://rpc.invalid")).rejects.toThrow("A bridge read provider is unavailable.");
    vi.stubGlobal("fetch",vi.fn().mockResolvedValue(new Response("x".repeat(1_048_577))));
    await expect(bridgeFetch("https://rpc.invalid")).rejects.toThrow(/limit/);
  });
  it("uses a bounded, no-store, nonredirecting provider read",async()=>{
    const fetch=vi.fn().mockResolvedValue(new Response('{"result":"0x38"}'));vi.stubGlobal("fetch",fetch);
    expect(await (await bridgeFetch("https://rpc.invalid",{signal:new AbortController().signal})).json()).toEqual({result:"0x38"});
    expect(fetch.mock.calls[0][1]).toMatchObject({cache:"no-store",redirect:"error"});expect(fetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });
  it("constructs real viem clients and reads pinned numbers, runtime code and ABI results",async()=>{
    let wrongChain=false,empty=false,wrongNumber=false;
    vi.stubGlobal("fetch",vi.fn(async(_url,init)=>{
      const r=JSON.parse(init?.body as string) as {id:number;method:string;params:unknown[]};
      const result=r.method==="eth_chainId"?(wrongChain?"0x38":"0x1"):r.method==="eth_getCode"?"0x6001":r.method==="eth_getBlockByNumber"?{number:wrongNumber?"0x65":"0x64",hash:`0x${"ab".repeat(32)}`,timestamp:"0x64"}:empty?"0x":encodeFunctionResult({abi:BRIDGE_VIEW_ABI,functionName:"balanceOf",result:5n});
      return new Response(JSON.stringify({jsonrpc:"2.0",id:r.id,result}));
    }));
    const clients=bridgeClients(loadBscBuyConfig(env()),new AbortController().signal);const r=bridgeReader(clients.ethereum);
    expect((await r.block()).number).toBe(100n);expect((await r.block(100n)).number).toBe(100n);expect(await r.code(ALICE,100n)).toBe("0x6001");
    expect(await r.read(ALICE,BRIDGE_VIEW_ABI,"balanceOf",[ALICE],100n)).toBe(5n);
    empty=true;await expect(r.read(ALICE,BRIDGE_VIEW_ABI,"balanceOf",[ALICE],100n)).rejects.toThrow(/no data/);
    expect(await r.read(ALICE,parseAbi(["function requireAccrualFresh() view"]),"requireAccrualFresh",[],100n)).toBeUndefined();
    wrongChain=true;await expect(r.block()).rejects.toThrow(/wrong network/);wrongChain=false;wrongNumber=true;await expect(r.block(100n)).rejects.toThrow(/wrong network or block/);
  });
  it("rejects a missing provider body and oversized declared request before reading",async()=>{
    vi.stubGlobal("fetch",vi.fn().mockResolvedValue(new Response(null)));await expect(bridgeFetch("https://rpc.invalid")).rejects.toThrow(/no body/);
    await expect(readBridgeBody(new Request("http://local.invalid",{method:"POST",headers:{"content-type":"application/json","content-length":"20000"},body:"{}"}))).rejects.toThrow(/too large/);
    await expect(readBridgeBody(new Request("http://local.invalid",{method:"POST",headers:{"content-type":"application/json"}}))).rejects.toThrow(/body is required/);
  });
  it("times out an incoming body that never finishes",async()=>{
    vi.useFakeTimers();let finish!:(value:{done:true;value:undefined})=>void;
    const reader={read:()=>new Promise(resolve=>{finish=resolve;}),cancel:vi.fn(async()=>{finish({done:true,value:undefined});}),releaseLock:vi.fn()};
    const request={headers:new Headers({"content-type":"application/json"}),body:{getReader:()=>reader}} as unknown as Request;
    const promise=readBridgeBody(request);const assertion=expect(promise).rejects.toThrow(/timed out/);await vi.advanceTimersByTimeAsync(5000);await assertion;expect(reader.releaseLock).toHaveBeenCalled();
  });
});
