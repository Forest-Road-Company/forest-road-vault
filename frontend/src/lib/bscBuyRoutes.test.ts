import {bridgePurchaseAvailability} from "./bscBridgeAvailability";
vi.mock("./bscBridgeAvailability",async original=>{
 const actual=await original<typeof import("./bscBridgeAvailability")>();return {...actual,bridgePurchaseAvailability:vi.fn(actual.bridgePurchaseAvailability)};
});
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {BRIDGE,bindingId} from "./bscBridge";
import {ALICE,NOW,FixtureReader,fixtureBindings} from "@/test/fixtures/bscBridge";
import {primaryFixture} from "@/test/fixtures/bscPrimary";
import {testnetReaders} from "@/test/fixtures/bscTestnet";
afterEach(()=>vi.unstubAllEnvs());
const h=vi.hoisted(()=>({disabled:false,serverOff:false,config:null as unknown,clients:null as unknown,calls:0,throwProvider:false}));
vi.mock("@/lib/bscBuy.server",async original=>{
  const actual=await original<typeof import("./bscBuy.server")>();
  // `disabled`: the build switch is off. `serverOff`: only BSC_BUY_ENABLED is off (W-D4 (1)): tracking stays available.
  return {...actual,ensureBscRpcChainId:async()=>{},loadBscBuyConfig:()=>{if(h.disabled||h.serverOff)throw new Error("Disabled");return h.config;},loadBscBuyTrackingConfig:()=>{if(h.disabled)throw new Error("Disabled");return h.config;},bridgeClients:()=>{h.calls++;if(h.throwProvider)throw new Error("https://rpc.invalid/credential-must-not-leak");return h.clients;},bridgeReader:(client:unknown)=>client};
});
vi.mock("@/lib/bscBuyStatus.server",()=>({statusReader:()=>({receipt:async()=>{h.calls++;if(h.throwProvider)throw new Error("https://rpc.invalid/credential-must-not-leak");return null;}})}));
import {GET as configGET,POST as quotePOST} from "@/app/api/bsc/buy/route";
import {POST as readPOST} from "@/app/api/bsc/buy/read/route";
import {GET as positionGET} from "@/app/api/bsc/buy/position/route";
import {POST as statusPOST} from "@/app/api/bsc/buy/status/route";
const body=()=>({account:ALICE,asset:"USDC",route:"direct",amount:"100000000000000000000",slippageBps:"5"});
const request=(value:unknown,headers:Record<string,string>={})=>new Request("http://local.invalid/api/bsc/buy",{method:"POST",headers:{"content-type":"application/json",...headers},body:JSON.stringify(value)});
const getRequest=(headers:Record<string,string>={})=>new Request("http://local.invalid/api/bsc/buy",{headers});
beforeEach(()=>{vi.spyOn(Date,"now").mockReturnValue(NOW);h.disabled=false;h.serverOff=false;h.calls=0;h.throwProvider=false;const bindings=fixtureBindings();h.config={bindings,ethereumRpc:"https://ethereum.invalid/credential-must-not-leak",bscRpc:"https://bsc.invalid/credential-must-not-leak"};const e=new FixtureReader(1,bindings),s=new FixtureReader(56,bindings);Object.assign(s,{request:vi.fn().mockResolvedValue("0x38")});s.set(bindings.oft,"balanceOf",15n*10n**17n);h.clients={ethereum:e,bsc:s};});
describe("BSC API boundaries stay default-off, read-only and private",()=>{
  it("dispatches primary quotes with a separate reviewed policy when service admission permits the route",async()=>{
    vi.mocked(bridgePurchaseAvailability).mockReturnValueOnce({available:true}).mockReturnValueOnce({available:true}).mockReturnValueOnce({available:true});
    vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE","sepolia-bsc-testnet");vi.stubEnv("NEXT_PUBLIC_CHAIN_ID","11155111");vi.stubEnv("NEXT_PUBLIC_BSC_PRIMARY_MINT","true");const x=primaryFixture();vi.stubEnv("NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH",x.policyHash);h.config={bindings:x.b,primaryPolicy:x.policy};h.clients={ethereum:x.e,bsc:x.s};
    const response=await quotePOST(request({...body(),asset:"USDT",route:"mint",amount:"5000000"}));expect(response.status).toBe(200);expect((await response.json()).quote).toMatchObject({route:"mint",primaryPolicyHash:x.policyHash,routeId:"0"});
    x.e.set(x.b.depositComposer,"senderAllowed",false);const held=await quotePOST(request({...body(),asset:"USDT",route:"mint",amount:"5000000"}));expect(held.status).toBe(503);expect(await held.text()).toContain("not allowlisted");
    h.throwProvider=true;const failed=await quotePOST(request({...body(),asset:"USDT",route:"mint",amount:"5000000"}));expect(failed.status).toBe(503);expect(await failed.text()).not.toContain("credential-must-not-leak");
  });

  it("executes the selected testnet quote and position with explicit protocol bindings when service admission permits the route",async()=>{
    vi.mocked(bridgePurchaseAvailability).mockReturnValueOnce({available:true}).mockReturnValueOnce({available:true});
    vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE","sepolia-bsc-testnet");const x=testnetReaders();h.config={bindings:x.b};x.s.set(x.b.oft,"balanceOf",15n*10n**17n);h.clients={ethereum:x.e,bsc:x.s};
    const r=await quotePOST(request({...body(),asset:"USDT",amount:"100000000"}));expect(r.status).toBe(200);expect((await r.json()).quote.send.dstEid).toBe(40161);
    const position=await positionGET(new Request(`http://local.invalid?account=${ALICE}`));expect(position.status).toBe(200);expect(x.e.calls.find(c=>c.name==="previewRedeem")?.at).toBe(x.b.protocol!.vault);
    vi.spyOn(x.e,"code").mockResolvedValue("0x6000");expect((await positionGET(new Request(`http://local.invalid?account=${ALICE}`))).status).toBe(503);
    vi.mocked(x.e.code).mockResolvedValue(undefined);expect((await positionGET(new Request(`http://local.invalid?account=${ALICE}`))).status).toBe(503);
    h.calls=0;expect((await quotePOST(request(body()))).status).toBe(400);expect(h.calls).toBe(0);
  });
  it("disabled config and quote perform no provider calls",async()=>{h.disabled=true;expect((await configGET(getRequest())).status).toBe(503);expect((await quotePOST(request(body()))).status).toBe(503);expect(h.calls).toBe(0);});
  it("returns only public bindings with no-store headers",async()=>{const r=await configGET(getRequest());expect(r.status).toBe(200);expect(r.headers.get("cache-control")).toContain("no-store");const text=await r.text();expect(text).toContain("buyComposer");expect(text).not.toContain("credential");expect(text).not.toContain("ethereumRpc");});
  it("executes the real quote engine and returns decimal strings",async()=>{const r=await quotePOST(request(body()));expect(r.status).toBe(200);const json=await r.json();expect(json.quote.amountIn).toBe(body().amount);expect(json.quote.minimumBscShares).toMatch(/^[0-9]+$/);expect(h.calls).toBe(1);});
  it("invalid and oversized inputs are refused before provider work",async()=>{for(const value of [{...body(),asset:"DAI"},{...body(),amount:"-1"},{...body(),extra:"x".repeat(17_000)}])expect((await quotePOST(request(value))).status).toBe(400);expect(h.calls).toBe(0);});
  it("never serializes provider URLs or credential-bearing exceptions",async()=>{h.throwProvider=true;const r=await quotePOST(request(body()));expect(r.status).toBe(503);expect(await r.text()).not.toContain("credential-must-not-leak");});
  it("RPC gateway rejects signed submission and state overrides",async()=>{expect((await readPOST(request({method:"eth_sendRawTransaction",params:["0x1234"]}))).status).toBe(400);expect((await readPOST(request({method:"eth_call",params:[{},"latest",{}]}))).status).toBe(400);expect(h.calls).toBe(0);});
  it("RPC gateway returns a public raw chain read only",async()=>{const r=await readPOST(request({method:"eth_chainId",params:[]}));expect(r.status).toBe(200);expect(await r.json()).toEqual({result:"0x38"});});
  it("RPC gateway hides a provider failure and preserves its unavailable status",async()=>{
    h.throwProvider=true;const response=await readPOST(request({method:"eth_chainId",params:[]}));expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("credential-must-not-leak");expect(response.headers.get("cache-control")).toContain("no-store");
  });
  it("position reads BSC18 balance and passes Ethereum24 shares into fee-net conversion",async()=>{const r=await positionGET(new Request(`http://local.invalid/api/bsc/buy/position?account=${ALICE}`));expect(r.status).toBe(200);expect(await r.json()).toMatchObject({balance:"1500000000000000000",value:"1500000000000000000"});const clients=h.clients as {ethereum:FixtureReader};expect(clients.ethereum.calls.find(c=>c.at===BRIDGE.vault && c.name==="previewRedeem")?.args).toEqual([15n*10n**23n]);});
  it("position skips Ethereum previewRedeem(0) when BSC sUSDfr balance is zero",async()=>{
    const clients=h.clients as {ethereum:FixtureReader;bsc:FixtureReader};
    clients.bsc.set(fixtureBindings().oft,"balanceOf",0n);
    const r=await positionGET(new Request(`http://local.invalid/api/bsc/buy/position?account=${ALICE}`));
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({balance:"0",value:"0"});
    expect(clients.ethereum.calls.some(c=>c.name==="previewRedeem")).toBe(false);
  });
  it("position rejects an invalid wallet without provider work",async()=>{expect((await positionGET(new Request("http://local.invalid/api/bsc/buy/position?account=bad"))).status).toBe(400);expect(h.calls).toBe(0);});
  it("all read surfaces are unavailable without configuration and make no upstream calls",async()=>{
    h.disabled=true;
    expect((await readPOST(request({method:"eth_chainId",params:[]}))).status).toBe(503);
    expect((await statusPOST(request({}))).status).toBe(503);
    expect((await positionGET(new Request(`http://local.invalid?account=${ALICE}`))).status).toBe(503);
    expect(h.calls).toBe(0);
  });
  it("status validates input before observing and preserves unknown source state",async()=>{
    expect((await statusPOST(request({asset:"DAI"}))).status).toBe(400);expect(h.calls).toBe(0);
    const input={binding:bindingId(fixtureBindings()),account:ALICE,asset:"USDC",sourceHash:`0x${"ab".repeat(32)}`,calldataHash:`0x${"cd".repeat(32)}`,ethereumCursor:"100",bscCursor:"200"};
    const r=await statusPOST(request(input));expect(r.status).toBe(200);expect(r.headers.get("cache-control")).toContain("no-store");expect(await r.json()).toEqual({ok:true,progress:{phase:"source-pending",ethereumCursor:"100",bscCursor:"200"}});
    h.throwProvider=true;const unavailable=await statusPOST(request(input));expect(unavailable.status).toBe(503);expect(await unavailable.text()).not.toContain("credential");
  });
  it.each(["code","reorg","stale","future","provider"])("position refuses %s rather than serving a made-up value",async failure=>{
    const {ethereum,bsc}=h.clients as {ethereum:FixtureReader;bsc:FixtureReader};
    if(failure==="provider")h.throwProvider=true;
    if(failure==="code")vi.spyOn(bsc,"code").mockResolvedValue("0x6000");
    if(failure==="reorg"){const original=bsc.block.bind(bsc);vi.spyOn(bsc,"block").mockImplementation(async n=>({...await original(n),...(n!==undefined?{hash:`0x${"ff".repeat(32)}` as `0x${string}`}:{})}));}
    if(failure==="stale" || failure==="future"){const original=ethereum.block.bind(ethereum);vi.spyOn(ethereum,"block").mockImplementation(async n=>({...await original(n),timestamp:BigInt(NOW/1000)+(failure==="stale"?-91n:16n)}));}
    const r=await positionGET(new Request(`http://local.invalid?account=${ALICE}`));expect(r.status).toBe(503);expect(await r.text()).not.toContain("credential");
  });
});

describe("retired testnet transport cannot accept another source deposit",()=>{
 it("refuses quote work but keeps bindings and original status reads available",async()=>{
  vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE","sepolia-bsc-testnet");const x=testnetReaders();h.config={bindings:x.b};h.clients={ethereum:x.e,bsc:x.s};
  const config=await configGET(getRequest());expect(config.status).toBe(200);expect((await config.json()).availability).toMatchObject({available:false});
  const quote=await quotePOST(request({...body(),asset:"USDT",amount:"100000000"}));expect(quote.status).toBe(503);expect(await quote.text()).toContain("New deposits on this route are disabled");expect(h.calls).toBe(0);
  const status=await statusPOST(request({binding:bindingId(x.b),account:ALICE,asset:"USDT",sourceHash:`0x${"ab".repeat(32)}`,calldataHash:`0x${"cd".repeat(32)}`,ethereumCursor:"100",bscCursor:"200"}));expect(status.status).toBe(200);expect((await status.json()).progress.phase).toBe("source-pending");
 });
});

describe("new purchases closed, saved transfers still tracked (owner decision W-D4 (1), Corrovera BP-W2-10, AE-W-03)",()=>{
 it("answers bindings, status and the recovery read with only BSC_BUY_ENABLED off, and refuses a quote",async()=>{
  h.serverOff=true;
  const config=await configGET(getRequest());expect(config.status).toBe(200);
  expect(await config.json()).toMatchObject({ok:true,availability:{available:false,message:"New purchases are closed. Saved transfers can still be tracked."}});
  expect((await quotePOST(request(body()))).status).toBe(503);
  const status=await statusPOST(request({binding:bindingId(fixtureBindings()),account:ALICE,asset:"USDC",sourceHash:`0x${"ab".repeat(32)}`,calldataHash:`0x${"cd".repeat(32)}`,ethereumCursor:"100",bscCursor:"200"}));
  expect(status.status).toBe(200);
  // The recovery path's reads and the release's transaction counts (BP-W2-01): answered, and forwarded unchanged.
  const bscRequest=(h.clients as {bsc:{request:ReturnType<typeof vi.fn>}}).bsc.request;
  const tx=await readPOST(request({method:"eth_getTransactionByHash",params:[`0x${"ab".repeat(32)}`]}));
  expect(tx.status).toBe(200);expect(await tx.json()).toEqual({result:"0x38"});
  const count=await readPOST(request({method:"eth_getTransactionCount",params:[ALICE,"pending"]}));
  expect(count.status).toBe(200);expect(await count.json()).toEqual({result:"0x38"});
  expect(bscRequest.mock.calls.map(([r])=>r)).toEqual([{method:"eth_getTransactionByHash",params:[`0x${"ab".repeat(32)}`]},{method:"eth_getTransactionCount",params:[ALICE,"pending"]}]);
 });
 it("still closes everything with the build switch off",async()=>{
  h.disabled=true;
  expect((await configGET(getRequest())).status).toBe(503);
  expect((await statusPOST(request({}))).status).toBe(503);
  expect((await readPOST(request({method:"eth_chainId",params:[]}))).status).toBe(503);
  expect(h.calls).toBe(0);
 });
});

describe("every BNB Chain buy route serves this site only (Corrovera BP-W2-08)",()=>{
 const foreign={origin:"https://evil.example"},crossSite={"sec-fetch-site":"cross-site"};
 const calls=(headers:Record<string,string>)=>[
  ()=>configGET(getRequest(headers)),()=>quotePOST(request(body(),headers)),()=>readPOST(request({method:"eth_chainId",params:[]},headers)),
  ()=>positionGET(new Request(`http://local.invalid/api/bsc/buy/position?account=${ALICE}`,{headers})),
  ()=>statusPOST(request({},headers)),
 ];
 it("refuses a foreign origin and a cross-site fetch with 403, before any provider work",async()=>{
  for(const headers of [foreign,crossSite])for(const call of calls(headers))expect((await call()).status).toBe(403);
  expect(h.calls).toBe(0);
 });
 it("answers 503 first while the route is off",async()=>{
  h.disabled=true;
  for(const call of calls(foreign))expect((await call()).status).toBe(503);
 });
 it("allows this site's own origin and a request with no Origin",async()=>{
  expect((await configGET(getRequest({origin:"http://local.invalid"}))).status).toBe(200);
  expect((await configGET(getRequest())).status).toBe(200);
 });
});
