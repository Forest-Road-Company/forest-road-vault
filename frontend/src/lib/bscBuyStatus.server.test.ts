import {afterEach} from "vitest";
import {testnetBindings} from "@/test/fixtures/bscTestnet";
import {TESTNET_ASSETS} from "./bscNetworks";
afterEach(()=>vi.unstubAllEnvs());
import {TransactionReceiptNotFoundError,type Hex} from "viem";
import {beforeEach,describe,expect,it,vi} from "vitest";
import {BRIDGE,BSC_ASSETS,recipientWord} from "./bscBridge";
import {statusReader} from "./bscBuyStatus.server";
import {resetBscReaderCacheForTests} from "./bscBuy.server";
import {ALICE,NOW,fixtureBindings} from "@/test/fixtures/bscBridge";
const h=vi.hoisted(()=>({clients:null as unknown}));
vi.mock("./bscBuy.server",async(importOriginal)=>{
  const actual=await importOriginal<typeof import("./bscBuy.server")>();
  return {...actual,bridgeClients:()=>h.clients};
});
const H=(byte:string)=>`0x${byte.repeat(32)}` as Hex;const BLOCK=H("ab"),TX=H("cd"),GUID=H("ef");
type ReceiptLog={address:string;data:Hex;topics:Hex[];transactionHash:Hex;blockHash:Hex;blockNumber:bigint;removed:boolean};
function client(chainId:number,url?:string){
  return {
    ...(url?{transport:{url}}:{}),
    getChainId:vi.fn().mockResolvedValue(chainId),
    getBlock:vi.fn(async({blockNumber}:{blockNumber?:bigint})=>({number:blockNumber??1000n,hash:BLOCK,timestamp:BigInt(NOW/1000)})),
    getTransactionReceipt:vi.fn().mockResolvedValue({transactionHash:TX,blockNumber:100n,blockHash:BLOCK,status:"success",logs:[] as ReceiptLog[]}),
    getTransaction:vi.fn().mockResolvedValue({from:ALICE,to:BSC_ASSETS.USDC.pool,input:"0x1234",value:1n,blockHash:BLOCK}),
    request:vi.fn().mockResolvedValue([]),
  };
}
const config=()=>({bindings:fixtureBindings(),ethereumRpc:"https://ethereum.invalid",bscRpc:"https://bsc.invalid"});
const input=()=>({binding:GUID,account:ALICE,asset:"USDC" as const,sourceHash:TX,calldataHash:GUID,ethereumCursor:1n,bscCursor:1n});
beforeEach(()=>{resetBscReaderCacheForTests();vi.spyOn(Date,"now").mockReturnValue(NOW);});
describe("BSC status read adapter verifies network, canonicality and raw log bounds",()=>{
  it("filters primary executor alerts and refuses unrelated compose targets",async()=>{
    vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE","sepolia-bsc-testnet");const ethereum=client(11155111),bsc=client(97);h.clients={ethereum,bsc};const b=testnetBindings(),r=statusReader({...config(),bindings:b},{...input(),asset:"USDT"});
    await r.logs(11155111,TESTNET_ASSETS.endpoint,100n,110n,GUID,b.depositComposer);
    expect(ethereum.request.mock.calls[0][0].params[0].topics).toEqual([expect.any(String),recipientWord(TESTNET_ASSETS.USDT.ethereumPool),recipientWord(b.depositComposer)]);
    await expect(r.logs(11155111,TESTNET_ASSETS.endpoint,100n,110n,GUID,b.adapter)).rejects.toThrow(/compose target/);
    vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE","ethereum-bsc-mainnet");const mainEth=client(1);h.clients={ethereum:mainEth,bsc:client(56)};const mainnet=statusReader(config(),input());await mainnet.logs(1,BRIDGE.endpoint,100n,110n,GUID,config().bindings.depositComposer);
    expect(mainEth.request.mock.calls[0][0].params[0].topics).toEqual([expect.any(String),recipientWord(BSC_ASSETS.USDC.ethereumPool),recipientWord(config().bindings.depositComposer)]);
    await expect(mainnet.logs(1,BRIDGE.endpoint,100n,110n,GUID,config().bindings.adapter)).rejects.toThrow(/compose target/);
  });

  it("routes testnet reads explicitly and rejects mainnet chain arguments",async()=>{
    vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE","sepolia-bsc-testnet");const ethereum=client(11155111),bsc=client(97);h.clients={ethereum,bsc};const b=testnetBindings(),r=statusReader({...config(),bindings:b},{...input(),asset:"USDT"});
    expect(await r.head(11155111)).toBe(1000n);await r.receipt(97,TX);await r.logs(11155111,TESTNET_ASSETS.endpoint,100n,110n,GUID);
    expect(ethereum.request.mock.calls[0][0].params[0].topics).toEqual([expect.any(String),recipientWord(TESTNET_ASSETS.USDT.ethereumPool),recipientWord(b.buyComposer)]);
    await expect(r.head(56)).rejects.toThrow(/network/);await expect(r.logs(1,b.buyComposer,100n,110n,GUID)).rejects.toThrow(/network/);
  });

  it("reads fresh chain-scoped heads and the source transaction",async()=>{const ethereum=client(1),bsc=client(56);h.clients={ethereum,bsc};const r=statusReader(config(),input());expect(await r.head(1)).toBe(1000n);expect(await r.head(56)).toBe(1000n);expect(await r.transaction(TX)).toMatchObject({from:ALICE,value:1n});});
  it("rejects wrong chain and stale heads",async()=>{const ethereum=client(56),bsc=client(56);h.clients={ethereum,bsc};const r=statusReader(config(),input());await expect(r.head(1)).rejects.toThrow(/network/);ethereum.getChainId.mockResolvedValue(1);ethereum.getBlock.mockResolvedValue({number:1n,hash:BLOCK,timestamp:BigInt(NOW/1000)-91n});await expect(r.head(1)).rejects.toThrow(/Stale/);});
  it("distinguishes receipt absence from provider failure and wrong network",async()=>{const ethereum=client(1),bsc=client(56);h.clients={ethereum,bsc};const r=statusReader(config(),input());bsc.getTransactionReceipt.mockRejectedValue(new TransactionReceiptNotFoundError({hash:TX}));expect(await r.receipt(56,TX)).toBeNull();bsc.getTransactionReceipt.mockRejectedValue(new Error("provider failed"));await expect(r.receipt(56,TX)).rejects.toThrow(/provider failed/);bsc.getChainId.mockResolvedValue(1);await expect(r.receipt(56,TX)).rejects.toThrow(/network/);});
  it("rechecks receipt blocks and refuses inconsistent receipt/log identities",async()=>{
    const ethereum=client(1),bsc=client(56);h.clients={ethereum,bsc};const r=statusReader(config(),input());expect(await r.receipt(56,TX)).toMatchObject({transactionHash:TX});
    bsc.getBlock.mockResolvedValue({number:100n,hash:H("ff"),timestamp:BigInt(NOW/1000)});expect(await r.receipt(56,TX)).toBeNull();
    bsc.getBlock.mockResolvedValue({number:100n,hash:BLOCK,timestamp:BigInt(NOW/1000)});bsc.getTransactionReceipt.mockResolvedValue({transactionHash:H("ee"),blockNumber:100n,blockHash:BLOCK,status:"success",logs:[] as ReceiptLog[]});await expect(r.receipt(56,TX)).rejects.toThrow(/Inconsistent/);
  });
  it("refuses a matching block hash returned at a different block number",async()=>{
    const ethereum=client(1),bsc=client(56);h.clients={ethereum,bsc};const r=statusReader(config(),input());
    bsc.getBlock.mockResolvedValue({number:101n,hash:BLOCK,timestamp:BigInt(NOW/1000)});
    await expect(r.receipt(56,TX)).rejects.toThrow(/block/);
  });
  it("retains the exact canonical receipt log fields for domain validation",async()=>{
    const ethereum=client(1),bsc=client(56);h.clients={ethereum,bsc};const c=config(),r=statusReader(c,input());
    const log={address:c.bindings.oft,data:"0x1234" as Hex,topics:[GUID],transactionHash:TX,blockHash:BLOCK,blockNumber:100n,removed:false};
    bsc.getTransactionReceipt.mockResolvedValue({...await bsc.getTransactionReceipt(),logs:[log]});
    expect((await r.receipt(56,TX))?.logs).toEqual([log]);
  });
  it.each(["transactionHash","blockHash","blockNumber"] as const)("rejects a receipt log with mismatched %s",async field=>{
    const ethereum=client(1),bsc=client(56);h.clients={ethereum,bsc};const c=config(),r=statusReader(c,input());
    const log={address:c.bindings.oft,data:"0x" as Hex,topics:[GUID],transactionHash:TX,blockHash:BLOCK,blockNumber:100n,removed:false,[field]:field==="blockNumber"?101n:H("fe")};
    bsc.getTransactionReceipt.mockResolvedValue({...await bsc.getTransactionReceipt(),logs:[log]});
    await expect(r.receipt(56,TX)).rejects.toThrow("Inconsistent bridge receipt.");
  });
  it("does not read event history from the wrong network",async()=>{
    const ethereum=client(56),bsc=client(56);h.clients={ethereum,bsc};const c=config(),r=statusReader(c,input());
    await expect(r.logs(1,c.bindings.buyComposer,100n,200n,GUID)).rejects.toThrow(/network/);
    expect(ethereum.request).not.toHaveBeenCalled();
  });
  it("filters composer/credit GUIDs and executor alerts rather than reading all endpoint traffic",async()=>{
    const ethereum=client(1),bsc=client(56);h.clients={ethereum,bsc};const c=config(),r=statusReader(c,input());await r.logs(1,c.bindings.buyComposer,100n,200n,GUID);
    expect(ethereum.request.mock.calls[0][0]).toMatchObject({method:"eth_getLogs",params:[{topics:[expect.any(Array),GUID],fromBlock:"0x64",toBlock:"0xc8"}]});
    await r.logs(1,BRIDGE.endpoint,100n,200n,GUID);expect(ethereum.request.mock.calls[1][0].params[0].topics).toEqual([expect.any(String),recipientWord(BSC_ASSETS.USDC.ethereumPool),recipientWord(c.bindings.buyComposer)]);
  });
  it("rejects unbounded ranges and malformed or extraneous RPC logs",async()=>{
    const ethereum=client(1),bsc=client(56);h.clients={ethereum,bsc};const c=config(),r=statusReader(c,input());await expect(r.logs(56,c.bindings.oft,1n,2001n,GUID)).rejects.toThrow(/range/);
    bsc.request.mockResolvedValue([{address:c.bindings.oft,data:"0x",topics:[],transactionHash:TX,blockHash:BLOCK,blockNumber:"0x64"}]);await expect(r.logs(56,c.bindings.oft,100n,200n,GUID)).rejects.toThrow(/Malformed/);
    bsc.request.mockResolvedValue([{address:c.bindings.oft,data:"0x",topics:[GUID],transactionHash:TX,blockHash:BLOCK,blockNumber:"0x63"}]);await expect(r.logs(56,c.bindings.oft,100n,200n,GUID)).rejects.toThrow(/outside/);
  });
  it("normalizes a bounded raw log without converting amounts to floats",async()=>{
    const ethereum=client(1),bsc=client(56);h.clients={ethereum,bsc};const c=config(),r=statusReader(c,input());bsc.request.mockResolvedValue([{address:c.bindings.oft,data:"0x",topics:[GUID],transactionHash:TX,blockHash:BLOCK,blockNumber:"0x64",removed:false}]);
    expect(await r.logs(56,c.bindings.oft,100n,200n,GUID)).toEqual([{address:c.bindings.oft,data:"0x",topics:[GUID],transactionHash:TX,blockHash:BLOCK,blockNumber:100n,removed:false}]);
  });
  it("caches verified eth_chainId once per (chainId, rpcUrl) across repeated status polls",async()=>{
    const ethereum=client(1,"https://eth.cached.invalid"),bsc=client(56,"https://bsc.cached.invalid");
    h.clients={ethereum,bsc};
    const r=statusReader(config(),input());
    await r.head(1);await r.logs(1,config().bindings.buyComposer,100n,200n,GUID);
    await r.head(56);await r.receipt(56,TX);await r.logs(56,config().bindings.oft,100n,200n,GUID);
    expect(ethereum.getChainId).toHaveBeenCalledTimes(1);
    expect(bsc.getChainId).toHaveBeenCalledTimes(1);
  });
});

describe("pinned destination Endpoint packet stage",()=>{
 const packet={receiver:ALICE,srcEid:30102,sender:recipientWord(ALICE),nonce:88n};
 it.each([[0n,87n,"awaiting-verification"],[1n,87n,"awaiting-receive"],[0n,88n,"awaiting-compose"]] as const)("distinguishes payload %s / nonce %s as %s",async(payload,nonce,expected)=>{
  const ethereum={...client(1),readContract:vi.fn(async({functionName}:{functionName:string})=>functionName==="inboundPayloadHash"?H(payload===0n?"00":"01"):nonce)},bsc=client(56);h.clients={ethereum,bsc};const r=statusReader(config(),input());
  expect(await r.packetState!(packet,986n)).toBe(expected);expect(ethereum.readContract).toHaveBeenCalledTimes(2);
  for(const [request] of ethereum.readContract.mock.calls)expect(request).toMatchObject({address:BRIDGE.endpoint,blockNumber:986n});
 });
 it("rejects a wrong verification chain before calling its contracts",async()=>{
  const ethereum={...client(56),readContract:vi.fn()},bsc=client(56);h.clients={ethereum,bsc};await expect(statusReader(config(),input()).packetState!(packet,986n)).rejects.toThrow(/verification network/);expect(ethereum.readContract).not.toHaveBeenCalled();
 });
});
