import {encodeFunctionData,encodeFunctionResult,parseAbi} from "viem";
import {afterEach,describe,expect,it,vi} from "vitest";
import {BRIDGE,BRIDGE_VIEW_ABI,BSC_ASSETS,buyPayload,depositPayload,executorOptions,plainSend,sendCalldata} from "./bscBridge";
import {BSC_READ_MAX_CALL_GAS,BSC_READ_MAX_SEND_NATIVE_FEE_WEI,BSC_READ_SELECTORS,bridgeClients,bridgeReader,bridgeFetch,extractBscSendSimulationFrom,loadBscBuyConfig,readBridgeBody,resetBscReaderCacheForTests,validateBscReadRequest} from "./bscBuy.server";
import {BSC_MORPHO} from "./bscMorphoMarket";
import {redeemPayload,REDEEM} from "./bscRedeem";
import {MORPHO_MARKET_ABI} from "./morphoMarket";
import {fixtureBindings,ALICE} from "@/test/fixtures/bscBridge";

const env=()=>({NEXT_PUBLIC_CROSS_CHAIN_BUY:"true",NEXT_PUBLIC_CHAIN_ID:"1",BSC_BUY_ENABLED:"true",BSC_BUY_DEPLOYMENT_JSON:JSON.stringify(fixtureBindings()),BSC_BUY_ETHEREUM_RPC_URL:"https://ethereum.invalid/private-key",BSC_BUY_BSC_RPC_URL:"https://bsc.invalid/private-key"});
afterEach(()=>{resetBscReaderCacheForTests();vi.unstubAllGlobals();vi.useRealTimers();});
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
    const validSend=sendCalldata({
      ...plainSend(30101,b.buyComposer,100n*10n**18n,99n*10n**18n),
      composeMsg:buyPayload(1n,ALICE,90n*10n**24n),
      extraOptions:executorOptions(2_400n),
    },1n,ALICE);
    const defaultGas=`0x${BSC_READ_MAX_CALL_GAS.toString(16)}`;
    const reads=[
      {method:"eth_chainId",params:[]},
      {method:"eth_blockNumber",params:[]},
      {method:"eth_getBlockByNumber",params:["latest",false]},
      {method:"eth_getBlockByHash",params:[`0x${"ab".repeat(32)}`,false]},
      {method:"eth_getBalance",params:[ALICE,"latest"]},
      {method:"eth_getTransactionReceipt",params:[`0x${"ab".repeat(32)}`]},
      {method:"eth_getTransactionByHash",params:[`0x${"ab".repeat(32)}`]},
    ];
    for(const r of reads)expect(validateBscReadRequest(r,b)).toEqual(r);
    const validated=validateBscReadRequest({method:"eth_call",params:[{to:BSC_ASSETS.USDC.pool,from:ALICE,data:validSend,value:"0x1"},"latest"]},b);
    expect(validated).toEqual({
      method:"eth_call",
      params:[{to:BSC_ASSETS.USDC.pool,from:ALICE,data:validSend,value:"0x1",gas:defaultGas},"latest"],
    });
    expect(extractBscSendSimulationFrom(validated)).toBe(ALICE);
  });
  it("enforces per-target 4-byte selectors, gas bounds, latest-only write simulations, strict send pinning, and Morpho callback/market guards (H-1, R1-HIGH-1)",()=>{
    const b=fixtureBindings();
    const oracle="0x1000000000000000000000000000000000000001" as const;
    const redeemComposer="0x3bbef9a3dd57861Cdae35E1C88254BC5bf91530C" as const;
    const context={
      selectorsByTarget:new Map<string,ReadonlySet<string>>([
        [BSC_MORPHO.address.toLowerCase(),BSC_READ_SELECTORS.morphoBlue],
        [oracle.toLowerCase(),BSC_READ_SELECTORS.oracle],
        [b.oft.toLowerCase(),BSC_READ_SELECTORS.oftRedeem],
      ]),
      approveSpenders:new Set<string>([BSC_MORPHO.address.toLowerCase()]),
      morphoOracle:oracle,
      redeemComposer,
    };
    const pinnedParams={loanToken:BSC_MORPHO.loanToken,collateralToken:BSC_MORPHO.collateralToken,oracle,irm:BSC_MORPHO.irm,lltv:BSC_MORPHO.lltv};
    const validBalance=encodeFunctionData({abi:BRIDGE_VIEW_ABI,functionName:"balanceOf",args:[ALICE]});
    const validApprove=encodeFunctionData({abi:BRIDGE_VIEW_ABI,functionName:"approve",args:[BSC_ASSETS.USDC.pool,100n]});
    const badApprove=encodeFunctionData({abi:BRIDGE_VIEW_ABI,functionName:"approve",args:["0x000000000000000000000000000000000000dead",100n]});
    const validDepositSend=sendCalldata({
      ...plainSend(30101,b.depositComposer,100n*10n**18n,99n*10n**18n),
      composeMsg:depositPayload(ALICE,90n*10n**24n,98_000_000n),
      extraOptions:executorOptions(2_400n),
    },1n,ALICE);
    const positiveRewardSend=sendCalldata({
      ...plainSend(30101,b.buyComposer,100n*10n**18n,101n*10n**18n),
      composeMsg:buyPayload(1n,ALICE,90n*10n**24n),
      extraOptions:executorOptions(2_400n),
    },1n,ALICE);
    const excessiveRewardSend=sendCalldata({
      ...plainSend(30101,b.buyComposer,100n*10n**18n,103n*10n**18n),
      composeMsg:buyPayload(1n,ALICE,90n*10n**24n),
      extraOptions:executorOptions(2_400n),
    },1n,ALICE);
    const validRedeemSend=sendCalldata({
      ...plainSend(30101,redeemComposer,10n*10n**18n,10n*10n**18n),
      composeMsg:redeemPayload({swapBps:50n,bridgeBps:50n,floor:REDEEM.minFloor}),
      extraOptions:"0x",
    },3_000n,ALICE);
    const wrongRefundSend=sendCalldata({
      ...plainSend(30101,b.buyComposer,100n*10n**18n,99n*10n**18n),
      composeMsg:buyPayload(1n,ALICE,90n*10n**24n),
      extraOptions:executorOptions(2_400n),
    },1n,"0x000000000000000000000000000000000000dead");
    const zeroAmountRedeem=sendCalldata({
      ...plainSend(30101,redeemComposer,0n,0n),
      composeMsg:redeemPayload({swapBps:50n,bridgeBps:50n,floor:REDEEM.minFloor}),
      extraOptions:"0x",
    },3_000n,ALICE);
    const wrongEidSend=sendCalldata({
      ...plainSend(30184,b.buyComposer,100n*10n**18n,99n*10n**18n),
      composeMsg:buyPayload(1n,ALICE,90n*10n**24n),
      extraOptions:executorOptions(2_400n),
    },1n,ALICE);
    const overMaxFeeSend=sendCalldata({
      ...plainSend(30101,b.buyComposer,100n*10n**18n,99n*10n**18n),
      composeMsg:buyPayload(1n,ALICE,90n*10n**24n),
      extraOptions:executorOptions(2_400n),
    },BSC_READ_MAX_SEND_NATIVE_FEE_WEI+1n,ALICE);
    const validMorphoSupply=encodeFunctionData({abi:MORPHO_MARKET_ABI,functionName:"supply",args:[pinnedParams,100n,0n,ALICE,"0x"]});
    const callbackMorphoSupply=encodeFunctionData({abi:MORPHO_MARKET_ABI,functionName:"supply",args:[pinnedParams,100n,0n,ALICE,"0x01"]});
    const callbackMorphoCollateral=encodeFunctionData({abi:MORPHO_MARKET_ABI,functionName:"supplyCollateral",args:[pinnedParams,100n,ALICE,"0xdead"]});
    const wrongMarketSupply=encodeFunctionData({abi:MORPHO_MARKET_ABI,functionName:"supply",args:[{...pinnedParams,oracle:ALICE},100n,0n,ALICE,"0x"]});
    const morphoFlashLoan=encodeFunctionData({abi:parseAbi(["function flashLoan(address,uint256,bytes)"]),functionName:"flashLoan",args:[BSC_MORPHO.loanToken,100n,"0x01"]});

    // Valid read-only view at pinned historical block >= 40M and explicit valid gas pass.
    const validRead=validateBscReadRequest({method:"eth_call",params:[{to:BSC_ASSETS.USDC.token,data:validBalance,gas:"0x100000"},"0x8440588"]},b);
    expect(validRead).toEqual({method:"eth_call",params:[{to:BSC_ASSETS.USDC.token,data:validBalance,gas:"0x100000"},"0x8440588"]});
    expect(extractBscSendSimulationFrom(validRead)).toBeNull();
    // Valid approve, primary deposit send, OFT redeem send (with redeem enabled), and Morpho supply pass at latest.
    expect(validateBscReadRequest({method:"eth_call",params:[{to:BSC_ASSETS.USDC.token,from:ALICE,data:validApprove},"latest"]},b,undefined,context).method).toBe("eth_call");
    expect(validateBscReadRequest({method:"eth_call",params:[{to:BSC_ASSETS.USDC.pool,from:ALICE,data:validDepositSend,value:"0x1"},"latest"]},b,undefined,context).method).toBe("eth_call");
    expect(validateBscReadRequest({method:"eth_call",params:[{to:BSC_ASSETS.USDC.pool,from:ALICE,data:positiveRewardSend,value:"0x1"},"latest"]},b,undefined,context).method).toBe("eth_call");
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:BSC_ASSETS.USDC.pool,from:ALICE,data:excessiveRewardSend,value:"0x1"},"latest"]},b,undefined,context)).toThrow(/bounds are invalid/i);
    expect(validateBscReadRequest({method:"eth_call",params:[{to:b.oft,from:ALICE,data:validRedeemSend,value:`0x${(3_000n).toString(16)}`},"latest"]},b,undefined,context).method).toBe("eth_call");
    expect(validateBscReadRequest({method:"eth_call",params:[{to:BSC_MORPHO.address,from:ALICE,data:validMorphoSupply},"latest"]},b,[BSC_MORPHO.address,oracle],context).method).toBe("eth_call");

    // OFT send is blocked when redeem is disabled (default BSC_READ_SELECTORS.oft omits send).
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:b.oft,from:ALICE,data:validRedeemSend,value:`0x${(3_000n).toString(16)}`},"latest"]},b)).toThrow(/selector/i);

    // Blocked selectors, write simulations at historical blocks, non-zero value on non-send, non-string value, gas bounds, unallowlisted spender, send bypasses, Morpho flashLoan/callbacks/wrong market.
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:BSC_ASSETS.USDC.pool,data:"0x12345678"},"latest"]},b)).toThrow(/selector/i);
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:BSC_ASSETS.USDC.token,data:validApprove},"0x8440588"]},b)).toThrow(/latest/i);
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:BSC_ASSETS.USDC.token,data:validBalance,value:"0x1"},"latest"]},b)).toThrow(/Non-zero BNB value/);
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:BSC_ASSETS.USDC.token,data:validBalance,value:1},"latest"]},b)).toThrow(/not available/);
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:BSC_ASSETS.USDC.token,data:validBalance,gas:"0x100"},"latest"]},b)).toThrow(/not available/);
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:BSC_ASSETS.USDC.token,data:validBalance,gas:"0x4c4b41"},"latest"]},b)).toThrow(/not available/);
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:BSC_ASSETS.USDC.token,data:badApprove},"latest"]},b,undefined,context)).toThrow(/spender/i);
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:BSC_ASSETS.USDC.pool,from:ALICE,data:wrongRefundSend,value:"0x1"},"latest"]},b)).toThrow(/parameter validation/i);
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:BSC_ASSETS.USDC.pool,from:ALICE,data:validDepositSend,value:"0x2"},"latest"]},b)).toThrow(/parameter validation/i);
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:BSC_ASSETS.USDC.pool,from:ALICE,data:overMaxFeeSend,value:`0x${(BSC_READ_MAX_SEND_NATIVE_FEE_WEI+1n).toString(16)}`},"latest"]},b)).toThrow(/parameter validation/i);
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:b.oft,from:ALICE,data:zeroAmountRedeem,value:`0x${(3_000n).toString(16)}`},"latest"]},b,undefined,context)).toThrow(/parameter validation/i);
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:BSC_ASSETS.USDC.pool,from:ALICE,data:wrongEidSend,value:"0x1"},"latest"]},b)).toThrow(/parameter validation/i);
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:BSC_MORPHO.address,data:morphoFlashLoan},"latest"]},b,[BSC_MORPHO.address],context)).toThrow(/selector/i);
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:BSC_MORPHO.address,data:callbackMorphoSupply},"latest"]},b,[BSC_MORPHO.address],context)).toThrow(/callback/i);
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:BSC_MORPHO.address,data:callbackMorphoCollateral},"latest"]},b,[BSC_MORPHO.address],context)).toThrow(/callback/i);
    expect(()=>validateBscReadRequest({method:"eth_call",params:[{to:BSC_MORPHO.address,data:wrongMarketSupply},"latest"]},b,[BSC_MORPHO.address],context)).toThrow(/pinned sUSDfr\/USDT market/i);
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
    resetBscReaderCacheForTests();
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
  it("caches verified getChainId and non-empty eth_getCode across requests while never caching EOA 0x",async()=>{
    const EOA="0x0000000000000000000000000000000000000e0a" as const;
    let chainCalls=0,codeCalls=0;
    vi.stubGlobal("fetch",vi.fn(async(_url,init)=>{
      const r=JSON.parse(init?.body as string) as {id:number;method:string;params:unknown[]};
      if(r.method==="eth_chainId"){chainCalls+=1;return new Response(JSON.stringify({jsonrpc:"2.0",id:r.id,result:"0x1"}));}
      if(r.method==="eth_getBlockByNumber"){return new Response(JSON.stringify({jsonrpc:"2.0",id:r.id,result:{number:"0x64",hash:`0x${"ab".repeat(32)}`,timestamp:"0x64"}}));}
      if(r.method==="eth_getCode"){codeCalls+=1;const target=String(r.params[0]).toLowerCase();return new Response(JSON.stringify({jsonrpc:"2.0",id:r.id,result:target===EOA?"0x":"0x6001"}));}
      return new Response(JSON.stringify({jsonrpc:"2.0",id:r.id,result:"0x"}));
    }));
    const cfg=loadBscBuyConfig({...env(),BSC_BUY_ETHEREUM_RPC_URL:"https://ethereum-cache-test.invalid/key"});
    const r1=bridgeReader(bridgeClients(cfg).ethereum);
    const r2=bridgeReader(bridgeClients(cfg).ethereum);
    await r1.block();await r2.block();
    expect(chainCalls).toBe(1);
    expect(await r1.code(ALICE,100n)).toBe("0x6001");
    expect(await r2.code(ALICE,101n)).toBe("0x6001");
    expect(codeCalls).toBe(1);
    // EOA ("0x" normalized by viem getCode to undefined) must never be cached.
    expect(await r1.code(EOA,100n)).toBeUndefined();
    expect(await r2.code(EOA,101n)).toBeUndefined();
    expect(codeCalls).toBe(3);
    // Explicit skipCache probes bypass the cross-request contract code cache.
    expect(await r1.code(ALICE,102n,{skipCache:true})).toBe("0x6001");
    expect(codeCalls).toBe(4);
  });
  it("never caches EIP-7702 0xef0100 delegation designators across bridgeReader requests",async()=>{
    const DELEGATED="0x0000000000000000000000000000000000007702" as const;
    let codeCalls=0,delegated=true;
    vi.stubGlobal("fetch",vi.fn(async(_url,init)=>{
      const r=JSON.parse(init?.body as string) as {id:number;method:string};
      if(r.method==="eth_getCode"){codeCalls+=1;return new Response(JSON.stringify({jsonrpc:"2.0",id:r.id,result:delegated?`0xef0100${"22".repeat(20)}`:"0x"}));}
      return new Response(JSON.stringify({jsonrpc:"2.0",id:r.id,result:"0x"}));
    }));
    const cfg=loadBscBuyConfig({...env(),BSC_BUY_ETHEREUM_RPC_URL:"https://ethereum-7702-test.invalid/key"});
    const r1=bridgeReader(bridgeClients(cfg).ethereum);
    const r2=bridgeReader(bridgeClients(cfg).ethereum);
    expect(await r1.code(DELEGATED,100n)).toBe(`0xef0100${"22".repeat(20)}`);
    delegated=false;
    expect(await r2.code(DELEGATED,101n)).toBeUndefined();
    expect(codeCalls).toBe(2);
  });
});
