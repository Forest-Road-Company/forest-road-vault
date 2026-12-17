import {decodeFunctionData,encodeFunctionData,encodeFunctionResult,toHex,type Hex} from "viem";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {BRIDGE_VIEW_ABI,BSC_ASSETS,STARGATE_ABI,plainSend,sendCalldata} from "./bscBridge";
import {bridgeRequest,bscNonceReader,bscReadClient,readBscTokenBalance,resetBscBuyClientCacheForTests,bscWalletPort,switchToBsc,verifyApprovalHash,verifySourceHash} from "./bscBuyClient";
import {ALICE,NOW} from "@/test/fixtures/bscBridge";

const TX=`0x${"ab".repeat(32)}` as const,BLOCK=`0x${"cd".repeat(32)}` as const;
const approval=encodeFunctionData({abi:BRIDGE_VIEW_ABI,functionName:"approve",args:[BSC_ASSETS.USDC.pool,100n]});
let badApprove=false,badSendReceipt=false,smartWallet=false,malformedCode=false,rawTx:Record<string,unknown>,receiptStatus="0x1";
let readChainId="0x38",receiptOverrides:Record<string,unknown>={},blockOverrides:Record<string,unknown>={},readHead="0x80",nonceAnswers:Record<string,unknown>={};
const block=(number="0x80")=>({number,hash:BLOCK,parentHash:BLOCK,nonce:"0x0000000000000000",sha3Uncles:BLOCK,logsBloom:`0x${"00".repeat(256)}`,transactionsRoot:BLOCK,stateRoot:BLOCK,receiptsRoot:BLOCK,miner:ALICE,difficulty:"0x0",totalDifficulty:"0x0",gasLimit:"0x1c9c380",gasUsed:"0x0",size:"0x1",timestamp:toHex(NOW/1000),uncles:[],transactions:[],baseFeePerGas:"0x1",mixHash:BLOCK});
beforeEach(()=>{
  resetBscBuyClientCacheForTests();
  readChainId="0x38";receiptOverrides={};blockOverrides={};readHead="0x80";nonceAnswers={latest:"0x7",pending:"0x7"};
  badApprove=false;badSendReceipt=false;smartWallet=false;malformedCode=false;receiptStatus="0x1";rawTx={hash:TX,from:ALICE,to:BSC_ASSETS.USDC.token,input:approval,value:"0x0",nonce:"0x1",gas:"0x5208",gasPrice:"0x1",blockHash:BLOCK,blockNumber:"0x64",transactionIndex:"0x0",type:"0x0",v:"0x1",r:"0x1",s:"0x1",chainId:"0x38"};
  vi.spyOn(Date,"now").mockReturnValue(NOW);
  vi.stubGlobal("fetch",vi.fn(async(_url,init)=>{
    const r=JSON.parse(init?.body as string) as {method:string;params:unknown[]};let result:unknown;
    if(r.method==="eth_chainId")result=readChainId;
    else if(r.method==="eth_getCode")result=malformedCode?null:smartWallet?"0x6001":"0x";
    else if(r.method==="eth_blockNumber")result=readHead;
    else if(r.method==="eth_getTransactionCount")result=nonceAnswers[r.params[1] as string];
    else if(r.method==="eth_getBlockByNumber")result={...block(r.params[0]==="latest"?undefined:r.params[0] as string),...blockOverrides};
    else if(r.method==="eth_getBalance")result="0x100";
    else if(r.method==="eth_getTransactionByHash")result=rawTx;
    else if(r.method==="eth_getTransactionReceipt")result={transactionHash:TX,transactionIndex:"0x0",blockNumber:"0x64",blockHash:BLOCK,from:ALICE,to:BSC_ASSETS.USDC.token,contractAddress:null,status:receiptStatus,type:"0x0",gasUsed:"0x5208",cumulativeGasUsed:"0x5208",effectiveGasPrice:"0x1",logs:[],logsBloom:`0x${"00".repeat(256)}`,...receiptOverrides};
    else if(r.method==="eth_call"){
      const call=r.params[0] as {data:Hex;to:string};
      if(call.to.toLowerCase()===BSC_ASSETS.USDC.pool.toLowerCase()){
        const d=decodeFunctionData({abi:STARGATE_ABI,data:call.data});if(d.functionName!=="send")throw new Error("Not a send");
        result=encodeFunctionResult({abi:STARGATE_ABI,functionName:"send",result:[{guid:TX,nonce:1n,fee:{nativeFee:30000n,lzTokenFee:0n}},{amountSentLD:badSendReceipt?1n:d.args[0].amountLD,amountReceivedLD:d.args[0].minAmountLD}]});
      }else{
        const d=decodeFunctionData({abi:BRIDGE_VIEW_ABI,data:call.data});
        result=d.functionName==="approve"?encodeFunctionResult({abi:BRIDGE_VIEW_ABI,functionName:"approve",result:!badApprove}):encodeFunctionResult({abi:BRIDGE_VIEW_ABI,functionName:d.functionName,result:100n as never});
      }
    }else throw new Error(`Unexpected test read ${r.method}`);
    return new Response(JSON.stringify({result}),{headers:{"content-type":"application/json"}});
  }));
});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();vi.restoreAllMocks();});
const provider=()=>({request:vi.fn(async({method}:{method:string;params?:readonly unknown[]})=>method==="eth_chainId"?"0x38":method==="eth_accounts"?[ALICE]:method==="eth_blockNumber"?"0x80":method==="eth_getBlockByNumber"?block():method==="eth_sendTransaction"?TX:null)});
describe("the wallet's chain id and the alignment tolerance on the buy path (Corrovera BP-W3-01, BP-W2-02)",()=>{
  const wallet=(chain:unknown,head="0x80")=>({request:vi.fn(async({method}:{method:string})=>method==="eth_chainId"?chain:method==="eth_accounts"?[ALICE]:method==="eth_blockNumber"?head:method==="eth_getBlockByNumber"?block():null)});
  it.each([56,"0x38","0X38","56"])("accepts %j as BNB Chain, before buying and after a switch",async chain=>{
    await expect(bscWalletPort(wallet(chain),ALICE,"USDC").assertAccountAndChain()).resolves.toBeUndefined();
    await expect(switchToBsc(wallet(chain))).resolves.toBeUndefined();
  });
  it.each(["0x61",null,56.5,-1,"abc"])("refuses %j",async chain=>{
    await expect(bscWalletPort(wallet(chain),ALICE,"USDC").assertAccountAndChain()).rejects.toThrow(/Switch this wallet/);
    await expect(switchToBsc(wallet(chain))).rejects.toThrow(/did not switch/);
  });
  it("accepts a wallet 200 blocks behind the site and refuses one 300 behind",async()=>{
    readHead=toHex(1_000_000);
    await expect(bscWalletPort(wallet("0x38",toHex(999_800)),ALICE,"USDC").assertAligned()).resolves.toBeUndefined();
    await expect(bscWalletPort(wallet("0x38",toHex(999_700)),ALICE,"USDC").assertAligned()).rejects.toThrow(/300 blocks apart/);
  });
  it("reads this wallet's transaction counts through the read route only (BP-W2-01)",async()=>{
    nonceAnswers={latest:"0x7",pending:"0x9"};
    const reader=bscNonceReader(ALICE);
    expect(await reader.nonce("latest")).toBe(7n);expect(await reader.nonce("pending")).toBe(9n);
    expect(await bscWalletPort(wallet("0x38"),ALICE,"USDC").nonce("pending")).toBe(9n);
    expect(vi.mocked(fetch).mock.calls.every(c=>c[0]==="/api/bsc/buy/read")).toBe(true);
    nonceAnswers={latest:"7"};await expect(reader.nonce("latest")).rejects.toThrow(/transaction count/);
  });
});

describe("BSC browser reads and actual wallet boundary",()=>{
  it("uses only the same-origin restricted read route",async()=>{
    expect(await bscReadClient().getChainId()).toBe(56);expect(vi.mocked(fetch).mock.calls[0][0]).toBe("/api/bsc/buy/read");
  });
  it("reads a source-token balance through the restricted transport on the expected chain and caches eth_chainId across polls",async()=>{
    expect(await readBscTokenBalance(ALICE,"USDC")).toBe(100n);
    expect(await readBscTokenBalance(ALICE,"USDC")).toBe(100n);
    const calls=vi.mocked(fetch).mock.calls.map(([url,init])=>({url,...JSON.parse(init?.body as string)}));
    expect(calls.every(c=>c.url==="/api/bsc/buy/read")).toBe(true);
    expect(calls.map(c=>c.method)).toEqual(["eth_chainId","eth_call","eth_call"]);
    expect(calls[1].params[0].to.toLowerCase()).toBe(BSC_ASSETS.USDC.token.toLowerCase());
    expect(calls[1].params[0].data.toLowerCase()).toBe(encodeFunctionData({abi:BRIDGE_VIEW_ABI,functionName:"balanceOf",args:[ALICE]}).toLowerCase());
  });
  it("refuses a source-token balance from a different read network and re-verifies on backward clock jump",async()=>{
    readChainId="0x1";await expect(readBscTokenBalance(ALICE,"USDC")).rejects.toThrow(/wrong network/);
    expect(vi.mocked(fetch).mock.calls).toHaveLength(1);
    readChainId="0x38";expect(await readBscTokenBalance(ALICE,"USDC")).toBe(100n);
    vi.spyOn(Date,"now").mockReturnValue(NOW-10_000);
    readChainId="0x1";await expect(readBscTokenBalance(ALICE,"USDC")).rejects.toThrow(/wrong network/);
  });
  it("checks wallet chain/account and independent RPC alignment",async()=>{
    const p=provider(),port=bscWalletPort(p,ALICE,"USDC");await port.assertAccountAndChain();await port.assertAligned();
    p.request.mockImplementation(async()=>"0x1");await expect(port.assertAccountAndChain()).rejects.toThrow(/BNB Chain/);
    p.request.mockImplementation(async({method})=>method==="eth_chainId"?"0x38":[]);await expect(port.assertAccountAndChain()).rejects.toThrow(/account changed/);
  });
  it("refuses independent RPC alignment against a different wallet network without sending",async()=>{
    const p=provider();p.request.mockImplementation(async({method})=>method==="eth_chainId"?"0x1":null);
    await expect(bscWalletPort(p,ALICE,"USDC").assertAligned()).rejects.toThrow(/BSC RPC check failed/);
    expect(p.request.mock.calls.some(([r])=>r.method==="eth_sendTransaction")).toBe(false);
  });
  it("carries caller cancellation into the bounded browser request",async()=>{
    const controller=new AbortController();vi.stubGlobal("fetch",vi.fn(async(_url,init)=>{
      const signal=init?.signal;expect(signal).toBeInstanceOf(AbortSignal);controller.abort();expect(signal?.aborted).toBe(true);throw new DOMException("Cancelled","AbortError");
    }));
    await expect(bridgeRequest("/api/bsc/buy",undefined,controller.signal)).rejects.toMatchObject({name:"AbortError"});
  });
  it("refuses unsupported smart-account envelopes before any approval or send",async()=>{
    smartWallet=true;const p=provider();await expect(bscWalletPort(p,ALICE,"USDC").send(BSC_ASSETS.USDC.pool,"0x1234",1n,()=>undefined)).rejects.toThrow(/separate transaction adapter/);expect(p.request.mock.calls.some(([r])=>r.method==="eth_sendTransaction")).toBe(false);
  });
  it("does not assume an ordinary EOA when wallet code data is malformed",async()=>{
    malformedCode=true;const p=provider();await expect(bscWalletPort(p,ALICE,"USDC").send(BSC_ASSETS.USDC.pool,"0x1234",1n,()=>undefined)).rejects.toThrow(/could not be verified/);expect(p.request.mock.calls.some(([r])=>r.method==="eth_sendTransaction")).toBe(false);
  });
  it("reads balances and exact pool allowance with BSC token precision",async()=>{
    const port=bscWalletPort(provider(),ALICE,"USDC");expect(await port.tokenBalance()).toBe(100n);expect(await port.allowance()).toBe(100n);expect(await port.nativeBalance()).toBe(256n);
  });
  it("refuses a false-returning token approval simulation",async()=>{
    const port=bscWalletPort(provider(),ALICE,"USDC");await port.simulate(BSC_ASSETS.USDC.token,approval,0n);badApprove=true;await expect(port.simulate(BSC_ASSETS.USDC.token,approval,0n)).rejects.toThrow(/did not confirm/);
  });
  it("requires a source simulation receipt proving the exact spend and minimum arrival",async()=>{
    const p=plainSend(30101,ALICE,100n*10n**18n,99n*10n**18n),data=sendCalldata(p,30000n,ALICE),port=bscWalletPort(provider(),ALICE,"USDC");
    await port.simulate(BSC_ASSETS.USDC.pool,data,30000n);badSendReceipt=true;await expect(port.simulate(BSC_ASSETS.USDC.pool,data,30000n)).rejects.toThrow(/intended transfer/);
  });
  it("binds the payable send to account and BSC, without an app-held key",async()=>{
    const p=provider();const result=await bscWalletPort(p,ALICE,"USDC").send(BSC_ASSETS.USDC.pool,"0x1234",42n,()=>undefined);expect(result).toBe(TX);
    const call=p.request.mock.calls.find(([r])=>r.method==="eth_sendTransaction")?.[0];
    expect(call).toMatchObject({method:"eth_sendTransaction",params:[expect.objectContaining({chainId:"0x38",from:ALICE,to:BSC_ASSETS.USDC.pool,data:"0x1234",value:"0x2a"})]});
  });
  it("waits for a canonical approval receipt and reports a confirmed revert",async()=>{
    const port=bscWalletPort(provider(),ALICE,"USDC");expect(await port.waitApproval(TX)).toBe(true);receiptStatus="0x0";expect(await port.waitApproval(TX)).toBe(false);
  });
  it.each(["network","transaction","block"] as const)("refuses approval completion from a mismatched %s",async kind=>{
    if(kind==="network")readChainId="0x1";
    if(kind==="transaction")receiptOverrides.transactionHash=`0x${"ef".repeat(32)}`;
    if(kind==="block")blockOverrides.number="0x65";
    await expect(bscWalletPort(provider(),ALICE,"USDC").waitApproval(TX)).rejects.toThrow(/approval.*(network|receipt|block)/i);
  });
  it("recovers only a matching approval or source transaction",async()=>{
    await verifyApprovalHash(TX,ALICE,"USDC",100n);rawTx.to=BSC_ASSETS.USDC.pool;rawTx.input="0x1234";rawTx.value="0x2a";
    await verifySourceHash(TX,ALICE,"USDC","0x1234",42n);
    await expect(verifySourceHash(TX,ALICE,"USDC","0x4321",42n)).rejects.toThrow(/does not match/);
    await expect(verifyApprovalHash(TX,ALICE,"USDC",100n)).rejects.toThrow(/not this wallet/);
  });
  it("switches deliberately and refuses an unaccepted network change",async()=>{
    const p=provider();await switchToBsc(p);expect(p.request).toHaveBeenCalledWith({method:"wallet_switchEthereumChain",params:[{chainId:"0x38"}]});
    p.request.mockResolvedValue("0x1");await expect(switchToBsc(p)).rejects.toThrow(/did not switch/);
  });
  it("falls back to wallet_addEthereumChain when BNB Chain is not yet configured in the wallet (error 4902, M-5)",async()=>{
    for(const missingErr of [{code:4902,message:"Unrecognized chain ID"},{data:{originalError:{code:4902}}}]){
      let switched=false;
      const p={request:vi.fn(async({method}:{method:string})=>{
        if(method==="wallet_switchEthereumChain"){if(!switched)throw missingErr;return null;}
        if(method==="wallet_addEthereumChain"){switched=true;return null;}
        if(method==="eth_chainId")return switched?"0x38":"0x1";
        return null;
      })};
      await expect(switchToBsc(p)).resolves.toBeUndefined();
      expect(p.request).toHaveBeenCalledWith({
        method:"wallet_addEthereumChain",
        params:[expect.objectContaining({chainId:"0x38",chainName:"BNB Smart Chain",nativeCurrency:{name:"BNB",symbol:"BNB",decimals:18}})],
      });
    }
  });
  it("never falls back to a second wallet submission method after an ambiguous RPC error",async()=>{
    const p=provider();p.request.mockImplementation(async({method})=>{if(method==="eth_chainId")return "0x38";if(method==="eth_accounts")return [ALICE];throw {code:-32602,message:"Invalid params after dispatch"};});
    const guard=vi.fn();await expect(bscWalletPort(p,ALICE,"USDC").send(BSC_ASSETS.USDC.pool,"0x1234",1n,guard)).rejects.toMatchObject({code:-32602});expect(guard).toHaveBeenCalledTimes(1);
    expect(p.request.mock.calls.filter(([r])=>r.method==="eth_sendTransaction")).toHaveLength(1);expect(p.request.mock.calls.some(([r])=>r.method==="wallet_sendTransaction")).toBe(false);
  });
  it("runs the final context guard after account reads and before dispatch",async()=>{
    const p=provider();await expect(bscWalletPort(p,ALICE,"USDC").send(BSC_ASSETS.USDC.pool,"0x1234",1n,()=>{throw new Error("quote expired");})).rejects.toThrow(/expired/);expect(p.request.mock.calls.some(([r])=>r.method==="eth_sendTransaction")).toBe(false);
  });
  it("bounds and validates HTTP responses without fabricating a result",async()=>{
    vi.stubGlobal("fetch",vi.fn().mockResolvedValue(new Response(JSON.stringify({message:"Paused"}),{status:503})));await expect(bridgeRequest("/api/bsc/buy")).rejects.toThrow("Paused");
    vi.stubGlobal("fetch",vi.fn().mockResolvedValue(new Response("x".repeat(131_073))));await expect(bridgeRequest("/api/bsc/buy")).rejects.toThrow(/too large/);
    vi.stubGlobal("fetch",vi.fn().mockResolvedValue(new Response("{}")));await expect(bscReadClient().getChainId()).rejects.toThrow(/no result/);
  });
  it.each(["approval","send"] as const)("refuses an empty %s simulation result",async kind=>{
    const base=vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((url,init)=>JSON.parse(init?.body as string).method==="eth_call"?Promise.resolve(new Response('{"result":"0x"}')):base(url,init));
    const p=provider(),port=bscWalletPort(p,ALICE,"USDC");
    const data=kind==="approval"?approval:sendCalldata(plainSend(30101,ALICE,100n,100n),1n,ALICE);
    await expect(port.simulate(kind==="approval"?BSC_ASSETS.USDC.token:BSC_ASSETS.USDC.pool,data,0n)).rejects.toThrow(/simulation/);
    expect(p.request.mock.calls.some(([r])=>r.method==="eth_sendTransaction")).toBe(false);
  });
  it("does not use a USDC wallet intent to simulate the other supported token",async()=>{
    await expect(bscWalletPort(provider(),ALICE,"USDC").simulate(BSC_ASSETS.USDT.token,approval,0n)).rejects.toThrow(/cannot simulate that target/);
  });
  it.each(["missing","reorg","confirming"] as const)("polls a temporarily %s approval without another wallet request",async mode=>{
    vi.mocked(Date.now).mockRestore();vi.useFakeTimers({now:NOW});let settled=false;
    const base=vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async(url,init)=>{
      const request=JSON.parse(init?.body as string);
      if(!settled){
        if(mode==="missing"&&request.method==="eth_getTransactionReceipt")return new Response('{"result":null}');
        if(mode==="confirming"&&request.method==="eth_blockNumber")return new Response('{"result":"0x76"}');
        if(mode==="reorg"&&request.method==="eth_getBlockByNumber")return new Response(JSON.stringify({result:{...block("0x64"),hash:`0x${"ef".repeat(32)}`}}));
      }
      return base(url,init);
    });
    const p=provider();const result=bscWalletPort(p,ALICE,"USDC").waitApproval(TX);const assertion=expect(result).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(0);settled=true;await vi.advanceTimersByTimeAsync(2000);await assertion;
    expect(p.request).not.toHaveBeenCalled();
    const queries=vi.mocked(fetch).mock.calls.map(([,init])=>JSON.parse(init?.body as string)).filter(r=>r.method==="eth_getTransactionReceipt");
    expect(queries.length).toBeGreaterThanOrEqual(2);for(const request of queries)expect(request.params).toEqual([TX]);
  });
  it("bounds an unavailable approval receipt and leaves it unresolved",async()=>{
    vi.mocked(Date.now).mockRestore();vi.useFakeTimers({now:NOW});const base=vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((url,init)=>JSON.parse(init?.body as string).method==="eth_getTransactionReceipt"?Promise.resolve(new Response('{"result":null}')):base(url,init));
    const p=provider();const assertion=expect(bscWalletPort(p,ALICE,"USDC").waitApproval(TX)).rejects.toThrow(/approval receipt remains unresolved/);
    await vi.advanceTimersByTimeAsync(90_000);await assertion;expect(p.request).not.toHaveBeenCalled();
    const reads=vi.mocked(fetch).mock.calls.filter(([,init])=>JSON.parse(init?.body as string).method==="eth_getTransactionReceipt");expect(reads.length).toBeGreaterThan(0);expect(reads.length).toBeLessThanOrEqual(45);
  });
  it.each(["sender","value","selector","spender","amount"] as const)("rejects an unrelated recovery approval %s",async field=>{
    if(field==="sender")rawTx.from=BSC_ASSETS.USDC.pool;
    if(field==="value")rawTx.value="0x1";
    if(field==="selector")rawTx.input=encodeFunctionData({abi:BRIDGE_VIEW_ABI,functionName:"balanceOf",args:[ALICE]});
    if(field==="spender")rawTx.input=encodeFunctionData({abi:BRIDGE_VIEW_ABI,functionName:"approve",args:[ALICE,100n]});
    if(field==="amount")rawTx.input=encodeFunctionData({abi:BRIDGE_VIEW_ABI,functionName:"approve",args:[BSC_ASSETS.USDC.pool,99n]});
    await expect(verifyApprovalHash(TX,ALICE,"USDC",100n)).rejects.toThrow(field==="sender"||field==="value"?/not this wallet/:/does not match/);
  });
  it("rejects missing, interrupted or unstructured service responses",async()=>{
    vi.stubGlobal("fetch",vi.fn().mockResolvedValue(new Response(null)));await expect(bridgeRequest("/api/bsc/buy")).rejects.toThrow(/no response/);
    vi.stubGlobal("fetch",vi.fn().mockResolvedValue(new Response("{bad")));await expect(bridgeRequest("/api/bsc/buy")).rejects.toBeInstanceOf(SyntaxError);
    vi.stubGlobal("fetch",vi.fn().mockResolvedValue(new Response(new ReadableStream({start(controller){controller.error(new Error("stream interrupted"));}}))));await expect(bridgeRequest("/api/bsc/buy")).rejects.toThrow(/stream interrupted/);
  });
  it.each([[{error:"Read paused"},"Read paused"],[{},"The bridge service is unavailable."],[{message:1,error:2},"The bridge service is unavailable."]])("shows only a supported error field from a failed service response",async(data,message)=>{
    vi.stubGlobal("fetch",vi.fn().mockResolvedValue(new Response(JSON.stringify(data),{status:503})));await expect(bridgeRequest("/api/bsc/buy")).rejects.toThrow(message as string);
  });
});
