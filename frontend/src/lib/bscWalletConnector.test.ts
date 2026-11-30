import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {createConfig,http,injected,type CreateConnectorFn} from "wagmi";
import {mainnet,bsc} from "viem/chains";
import {EthereumProvider} from "@walletconnect/ethereum-provider";
import {UniversalProvider} from "@walletconnect/universal-provider";
import {withBscWalletSession,bscWalletReadTransport} from "./bscWalletConnector";
import {WALLETCONNECT_GUARD_MESSAGE,isWalletConnectGuard,takeWalletConnectGuardHits} from "@/test/walletConnectGuard";

const h=vi.hoisted(()=>({chain:1,rpc:"/api/rpc" as string|undefined}));
vi.mock("@/config/contracts",()=>({get CHAIN_ID(){return h.chain;},IS_LOCAL_FORK:false,get RPC_URL(){return h.rpc;},get RPC_PROXY_MODE(){return h.rpc==="/api/rpc";}}));
const SWITCHES=["NEXT_PUBLIC_CROSS_CHAIN_BUY","NEXT_PUBLIC_BSC_REDEEM","NEXT_PUBLIC_BSC_MORPHO"] as const;
type InitOptions={projectId?:string;optionalChains?:number[];rpcMap?:Record<string,string>};
/** What EthereumProvider.init received. init is stubbed in every test here, so no provider starts and nothing reaches
 *  WalletConnect's relay (the repository guard in src/test/setup.ts would fail the test otherwise). */
const captured:InitOptions[]=[];
const fakeProvider=()=>({events:{setMaxListeners:()=>undefined},on:()=>undefined,off:()=>undefined,removeListener:()=>undefined,accounts:[],session:undefined}) as unknown as Awaited<ReturnType<typeof EthereumProvider.init>>;
beforeEach(()=>{
  vi.resetModules();captured.length=0;h.chain=1;h.rpc="/api/rpc";
  vi.stubEnv("NEXT_PUBLIC_CHAIN_ID","1");vi.stubEnv("NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID","1".repeat(32));for(const k of SWITCHES)vi.stubEnv(k,"");
  vi.spyOn(EthereumProvider,"init").mockImplementation(async options=>{captured.push(options as InitOptions);return fakeProvider();});
});
afterEach(()=>{vi.unstubAllEnvs();vi.restoreAllMocks();});
/**
 * The options the site's real WalletConnect connector hands EthereumProvider.init: wagmi's createConfig runs the
 * connector's setup, which initialises the provider once, and getProvider returns that same provider.
 */
async function initOptions(){
  const {wagmiConfig}=await import("./wagmi");
  const connector=wagmiConfig.connectors.find(c=>c.id==="walletConnect");
  expect(connector).toBeDefined();
  await connector!.getProvider();
  expect(captured).toHaveLength(1);
  return captured[0];
}

describe("BSC wallet sessions preserve Ethereum default reads",()=>{
  it("returns the original connector factory while disabled, and never builds the read transport",()=>{
    const factory=injected(),transport=vi.fn(()=>http("http://never.invalid"));
    expect(withBscWalletSession(factory,false,bsc,transport)).toBe(factory);expect(transport).not.toHaveBeenCalled();
  });
  it("adds BSC only to the connector session, not the shared protocol chains",()=>{
    const observed:number[][]=[];
    const factory:CreateConnectorFn=(config)=>{observed.push(config.chains.map(c=>c.id));return injected()(config);};
    const config=createConfig({chains:[mainnet],connectors:[withBscWalletSession(factory,true,bsc,()=>http("http://bsc.local.invalid"))],transports:{1:http("http://local.invalid")},ssr:true});
    expect(observed).toEqual([[1,56]]);expect(config.chains.map(c=>c.id)).toEqual([1]);
    const connector=config.connectors[0];
    config.setState(x=>({...x,status:"connected",current:connector.uid,connections:new Map([[connector.uid,{accounts:["0x1111111111111111111111111111111111111111"],chainId:56,connector}]])}));
    expect(config.state.chainId).toBe(1);expect(config.getClient().chain.id).toBe(1);
    connector.emitter.emit("change",{chainId:56});
    expect(config.getClient().chain.id).toBe(1);
  });
  it("does not duplicate an already approved BSC session chain",()=>{
    const observed:number[][]=[];
    const factory:CreateConnectorFn=config=>{observed.push(config.chains.map(c=>c.id));return injected()(config);};
    const config=createConfig({chains:[mainnet,bsc],connectors:[withBscWalletSession(factory,true,bsc,()=>http("http://bsc.local.invalid"))],transports:{1:http("http://local.invalid"),56:http("http://bsc.local.invalid")},ssr:true});
    expect(observed).toEqual([[1,56]]);expect(config.chains.map(c=>c.id)).toEqual([1,56]);
  });
});

describe("the WalletConnect session's BNB Chain read RPC (Corrovera BP-W3-01, owner decision W-D6 (a))",()=>{
  it.each(SWITCHES)("is this site's /api/bsc/rpc with %s on, never viem's default endpoint, and Ethereum stays on the proxy",async name=>{
    vi.stubEnv(name,"true");
    const options=await initOptions();
    expect(options.optionalChains).toEqual([1,56]);
    expect(options.rpcMap).toEqual({1:`${window.location.origin}/api/rpc`,56:`${window.location.origin}/api/bsc/rpc`});
    expect(options.projectId).toBe("1".repeat(32));
  });
  it("is the same route for chain 97 under the testnet profile",async()=>{
    h.chain=11155111;h.rpc="https://sepolia.invalid/read";vi.stubEnv("NEXT_PUBLIC_CHAIN_ID","11155111");vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE","sepolia-bsc-testnet");vi.stubEnv("NEXT_PUBLIC_CROSS_CHAIN_BUY","true");
    const options=await initOptions();
    expect(options.optionalChains).toEqual([11155111,97]);
    expect(options.rpcMap?.[97]).toBe(`${window.location.origin}/api/bsc/rpc`);
    expect(Object.keys(options.rpcMap??{})).toEqual(["97","11155111"]);
  });
  it("is absent in the default build: the session carries chain 1 only",async()=>{
    const options=await initOptions();
    expect(options.optionalChains).toEqual([1]);
    expect(options.rpcMap).toEqual({1:`${window.location.origin}/api/rpc`});
  });
  it("refuses to guess a host on the server, and refuses an opaque origin",async()=>{
    await expect(bscWalletReadTransport(null)({chain:bsc}).request({method:"eth_blockNumber"})).rejects.toThrow(/browser-only/);
    expect(()=>bscWalletReadTransport("file:///x")).toThrow(/http\(s\) page origin/);
  });
});

describe("no test reaches a real WalletConnect provider (round E review M-1)",()=>{
  it("guards both providers' init, and restoreAllMocks returns to the guard, not the real function",async()=>{
    vi.restoreAllMocks();
    expect(isWalletConnectGuard(EthereumProvider.init)).toBe(true);
    expect(isWalletConnectGuard(UniversalProvider.init)).toBe(true);
    await expect(EthereumProvider.init({projectId:"2".repeat(32),optionalChains:[1],showQrModal:false})).rejects.toThrow(WALLETCONNECT_GUARD_MESSAGE);
    await expect(UniversalProvider.init({projectId:"2".repeat(32)})).rejects.toThrow(WALLETCONNECT_GUARD_MESSAGE);
    expect(takeWalletConnectGuardHits()).toEqual([
      {provider:"EthereumProvider",projectIdLength:32,chains:"1"},{provider:"UniversalProvider",projectIdLength:32,chains:""},
    ]);
  });
  it("records a call that wagmi's connector setup swallows, so the test that made it fails",async()=>{
    vi.restoreAllMocks();
    expect(isWalletConnectGuard(EthereumProvider.init)).toBe(true);
    const {wagmiConfig}=await import("./wagmi");
    const connector=wagmiConfig.connectors.find(c=>c.id==="walletConnect")!;
    await expect(connector.getProvider()).rejects.toThrow(WALLETCONNECT_GUARD_MESSAGE);
    // createConfig's setup reached the guard first and swallowed its refusal; getProvider shares that one attempt.
    expect(takeWalletConnectGuardHits()).toEqual([{provider:"EthereumProvider",projectIdLength:32,chains:"1"}]);
  });
});
