import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {switchToBsc} from "./bscBuyClient";
import {addBscTestnetNetwork,bscTestnetWalletSetup} from "./bscWalletNetworkSetup";
import {bscErrorMessage} from "./bscBridgeError";
beforeEach(()=>{vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE","sepolia-bsc-testnet");vi.stubEnv("NEXT_PUBLIC_BSC_TESTNET_WALLET_RPC_URL","https://test-node.bnbchain.org:8545");});
afterEach(()=>{vi.unstubAllEnvs();vi.restoreAllMocks();});
describe("explicit testnet wallet setup",()=>{
  it("shows a useful error for Rabby's plain4902 object and nested errors",()=>{
    for(const error of [{code:4902,message:"unknown"},{cause:{code:4902}}])expect(bscErrorMessage(error)).toMatch(/BNB Chain Testnet.*97.*network setup/);
    expect(bscErrorMessage({code:4001})).toMatch(/rejected/);
  });
  it("does not automatically add a network when switch is refused",async()=>{
    const request=vi.fn().mockRejectedValue({code:4902});await expect(switchToBsc({request})).rejects.toMatchObject({code:4902});expect(request).toHaveBeenCalledTimes(1);expect(request.mock.calls[0][0].method).toBe("wallet_switchEthereumChain");
  });
  it("uses only chain97 and public official-node metadata after the explicit setup action",async()=>{
    const request=vi.fn(async({method}:{method:string})=>method==="eth_chainId"?"0x61":null);await addBscTestnetNetwork({request});
    expect(request.mock.calls.map(([r])=>r.method)).toEqual(["wallet_addEthereumChain","wallet_switchEthereumChain","eth_chainId"]);
    expect(request.mock.calls[0][0]).toEqual({method:"wallet_addEthereumChain",params:[{chainId:"0x61",chainName:"BNB Chain Testnet",nativeCurrency:{name:"Test BNB",symbol:"tBNB",decimals:18},rpcUrls:["https://test-node.bnbchain.org:8545/"],blockExplorerUrls:["https://testnet.bscscan.com"]}]});
  });
  it("stops after a rejected setup request and never sends a transaction",async()=>{
    const request=vi.fn().mockRejectedValue({code:4001});await expect(addBscTestnetNetwork({request})).rejects.toMatchObject({code:4001});expect(request).toHaveBeenCalledTimes(1);
  });
  it("refuses a wallet that remains on a different network",async()=>{
    const request=vi.fn(async({method}:{method:string})=>method==="eth_chainId"?"0x38":null);await expect(addBscTestnetNetwork({request})).rejects.toThrow(/did not switch/);
  });
  it.each(["","https://private.example/api-key","https://test-node.bnbchain.org/v2/secret","https://test-node.bnbchain.org?key=secret","https://user:secret@test-node.bnbchain.org","http://test-node.bnbchain.org","https://test-node.bnbchain.org/#key"])('rejects unqualified RPC metadata %s',value=>{vi.stubEnv("NEXT_PUBLIC_BSC_TESTNET_WALLET_RPC_URL",value);expect(bscTestnetWalletSetup()).toBeNull();});
  it("never applies the testnet add-network action to mainnet",async()=>{vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE","ethereum-bsc-mainnet");expect(bscTestnetWalletSetup()).toBeNull();const request=vi.fn();await expect(addBscTestnetNetwork({request})).rejects.toThrow(/unavailable/);expect(request).not.toHaveBeenCalled();});
});
