import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import type {Config} from "wagmi";
const h=vi.hoisted(()=>({sessionChains:[] as number[],chain:1,local:false,rpc:"http://read.invalid" as string|undefined}));
// RPC_PROXY_MODE mirrors config/contracts.ts (RPC_URL === "/api/rpc"); main's appTransport reads it since the RPC proxy.
vi.mock("@/config/contracts",()=>({get CHAIN_ID(){return h.chain;},get IS_LOCAL_FORK(){return h.local;},get RPC_URL(){return h.rpc;},get RPC_PROXY_MODE(){return h.rpc==="/api/rpc";}}));
vi.mock("wagmi/connectors/walletConnect",async()=>{
  const {injected}=await import("wagmi/connectors/injected");
  return {walletConnect:()=>((config:Parameters<ReturnType<typeof injected>>[0])=>{h.sessionChains=config.chains.map(c=>c.id);return injected()(config);})};
});
beforeEach(()=>{vi.resetModules();h.sessionChains=[];h.chain=1;h.local=false;h.rpc="http://read.invalid";vi.stubEnv("NEXT_PUBLIC_CHAIN_ID","1");vi.stubEnv("NEXT_PUBLIC_CROSS_CHAIN_BUY","true");vi.stubEnv("NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID","1".repeat(32));});
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();vi.restoreAllMocks();});
describe("actual Wagmi config keeps protocol clients on Ethereum",()=>{
  it("requests97 in the explicit testnet session while the core client stays Sepolia",async()=>{
    h.chain=11155111;vi.stubEnv("NEXT_PUBLIC_CHAIN_ID","11155111");vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE","sepolia-bsc-testnet");
    const {wagmiConfig}=await import("./wagmi");expect(h.sessionChains).toEqual([11155111,97]);expect(wagmiConfig.chains.map(c=>c.id)).toEqual([11155111]);expect((wagmiConfig as Config).getClient().chain.id).toBe(11155111);
  });
  it("requests BSC for WalletConnect without making it a default protocol read chain",async()=>{
    const {wagmiConfig}=await import("./wagmi");expect(h.sessionChains).toEqual([1,56]);expect(wagmiConfig.chains.map(c=>c.id)).toEqual([1]);
    const connector=wagmiConfig.connectors[0];wagmiConfig.setState(x=>({...x,current:connector.uid,status:"connected",connections:new Map([[connector.uid,{accounts:["0x1111111111111111111111111111111111111111"],chainId:56,connector}]])}));
    const readConfig:Config=wagmiConfig;
    expect(readConfig.getClient().chain.id).toBe(1);
  });
  it("does not request BSC while the feature is off",async()=>{vi.stubEnv("NEXT_PUBLIC_CROSS_CHAIN_BUY","false");const {wagmiConfig}=await import("./wagmi");expect(h.sessionChains).toEqual([1]);expect(wagmiConfig.chains.map(c=>c.id)).toEqual([1]);});
  it("fails before connector setup for an invalid public WalletConnect project id",async()=>{
    vi.stubEnv("NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID","invalid");await expect(import("./wagmi")).rejects.toThrow(/32-character hexadecimal/);expect(h.sessionChains).toEqual([]);
  });
  it("keeps only the injected connector when no WalletConnect id is configured",async()=>{
    vi.stubEnv("NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID",undefined);const loaded=await import("./wagmi");expect(loaded.WALLETCONNECT_CONFIGURED).toBe(false);expect(loaded.wagmiConfig.connectors).toHaveLength(1);expect(h.sessionChains).toEqual([]);
  });
  it.each(["http://read.invalid",undefined])("preserves the Sepolia build profile with configured or default HTTP",async rpc=>{
    h.chain=11155111;h.rpc=rpc;vi.stubEnv("NEXT_PUBLIC_CHAIN_ID","11155111");const {wagmiConfig}=await import("./wagmi");expect(wagmiConfig.chains.map(c=>c.id)).toEqual([11155111]);expect(h.sessionChains).toEqual([11155111]);
  });
  it("uses HTTP only for a disconnected local-fork read",async()=>{
    h.chain=31337;h.local=true;vi.stubEnv("NEXT_PUBLIC_CHAIN_ID","31337");
    vi.stubGlobal("fetch",vi.fn(async(_input,init)=>{const request=JSON.parse(init?.body as string);return new Response(JSON.stringify({jsonrpc:"2.0",id:request.id,result:"0x64"}));}));
    const {wagmiConfig}=await import("./wagmi");const readConfig:Config=wagmiConfig;expect(await readConfig.getClient().request({method:"eth_blockNumber"})).toBe("0x64");expect(fetch).toHaveBeenCalled();expect(readConfig.getClient().chain.id).toBe(31337);
  });
  it.each(["healthy","missing","broken"] as const)("keeps connected local-fork reads on the %s wallet provider",async mode=>{
    h.chain=31337;h.local=true;vi.stubEnv("NEXT_PUBLIC_CHAIN_ID","31337");vi.stubGlobal("fetch",vi.fn());
    const {wagmiConfig}=await import("./wagmi");const connector=wagmiConfig.connectors[0];
    const request=vi.fn(async()=>{if(mode==="broken")throw new Error("wallet read failed");return "0x65";});
    vi.spyOn(connector,"getProvider").mockResolvedValue(mode==="missing"?undefined:{request});
    wagmiConfig.setState(x=>({...x,current:connector.uid,status:"connected",connections:new Map([[connector.uid,{accounts:["0x1111111111111111111111111111111111111111"],chainId:31337,connector}]])}));
    const readConfig:Config=wagmiConfig;const result=readConfig.getClient().request({method:"eth_blockNumber"});
    if(mode==="healthy"){expect(await result).toBe("0x65");expect(connector.getProvider).toHaveBeenCalledWith({chainId:31337});}
    else await expect(result).rejects.toThrow(mode==="missing"?/did not expose an RPC provider/:/wallet read failed/);
    expect(fetch).not.toHaveBeenCalled();
  });
});
