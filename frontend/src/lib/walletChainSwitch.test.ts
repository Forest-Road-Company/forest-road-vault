import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {
  networkLabelForSwitch,
  requestWalletNetworkSwitch,
  targetChainIdForNetwork,
} from "@/lib/walletChainSwitch";

describe("requestWalletNetworkSwitch", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it("no-ops cleanly when wallet is not connected", async () => {
    const request = vi.fn();
    const res = await requestWalletNetworkSwitch({
      target: "bsc",
      isConnected: false,
      currentChainId: 1,
      connector: {getProvider: async () => ({request})},
    });
    expect(res).toEqual({ok: true, switched: false});
    expect(request).not.toHaveBeenCalled();
  });

  it("no-ops when already on the target network unless forceSwitch is set", async () => {
    const switchEth = vi.fn();
    const res = await requestWalletNetworkSwitch({
      target: "ethereum",
      isConnected: true,
      currentChainId: 1,
      switchEthereumChain: switchEth,
    });
    expect(res).toEqual({ok: true, switched: false});
    expect(switchEth).not.toHaveBeenCalled();

    const forced = await requestWalletNetworkSwitch({
      target: "ethereum",
      isConnected: true,
      currentChainId: 1,
      forceSwitch: true,
      switchEthereumChain: switchEth,
    });
    expect(forced).toEqual({ok: true, switched: true});
    expect(switchEth).toHaveBeenCalledTimes(1);
  });

  it("switches a connected Ethereum wallet to BNB Chain (0x38) when selecting BNB Chain", async () => {
    const request = vi.fn(async ({method}: {method: string}) => {
      if (method === "wallet_switchEthereumChain") return null;
      if (method === "eth_chainId") return "0x38";
      return null;
    });
    const onSwitched = vi.fn();
    const res = await requestWalletNetworkSwitch({
      target: "bsc",
      isConnected: true,
      currentChainId: 1,
      connector: {getProvider: async () => ({request})},
      onSwitched,
    });
    expect(res).toEqual({ok: true, switched: true});
    expect(request).toHaveBeenCalledWith({
      method: "wallet_switchEthereumChain",
      params: [{chainId: "0x38"}],
    });
    expect(onSwitched).toHaveBeenCalledTimes(1);
  });

  it("switches a connected BNB Chain wallet back to Ethereum (0x1) via provider fallback", async () => {
    const request = vi.fn(async ({method}: {method: string}) => {
      if (method === "wallet_switchEthereumChain") return null;
      if (method === "eth_chainId") return "0x1";
      return null;
    });
    const res = await requestWalletNetworkSwitch({
      target: "ethereum",
      isConnected: true,
      currentChainId: 56,
      connector: {getProvider: async () => ({request})},
    });
    expect(res).toEqual({ok: true, switched: true});
    expect(request).toHaveBeenCalledWith({
      method: "wallet_switchEthereumChain",
      params: [{chainId: "0x1"}],
    });
  });

  it("switches a connected wallet to Base (0x2105) when selecting Base", async () => {
    const request = vi.fn(async ({method}: {method: string}) => {
      if (method === "wallet_switchEthereumChain") return null;
      if (method === "eth_chainId") return "0x2105";
      return null;
    });
    const res = await requestWalletNetworkSwitch({
      target: "base",
      isConnected: true,
      currentChainId: 1,
      connector: {getProvider: async () => ({request})},
    });
    expect(res).toEqual({ok: true, switched: true});
    expect(request).toHaveBeenCalledWith({
      method: "wallet_switchEthereumChain",
      params: [{chainId: "0x2105"}],
    });
  });

  it("falls back to wallet_addEthereumChain on EIP-3326 error 4902 for Base and BNB Chain", async () => {
    let added = false;
    const request = vi.fn(async ({method}: {method: string}) => {
      if (method === "wallet_switchEthereumChain" && !added) {
        const err = new Error("Unrecognized chain ID") as Error & {code: number};
        err.code = 4902;
        throw err;
      }
      if (method === "wallet_addEthereumChain") {
        added = true;
        return null;
      }
      if (method === "eth_chainId") return "0x2105";
      return null;
    });
    const res = await requestWalletNetworkSwitch({
      target: "base",
      isConnected: true,
      currentChainId: 1,
      connector: {getProvider: async () => ({request})},
    });
    expect(res).toEqual({ok: true, switched: true});
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "wallet_addEthereumChain",
        params: [expect.objectContaining({chainId: "0x2105", chainName: "Base"})],
      }),
    );
  });

  it("honors NEXT_PUBLIC_CHAIN_ID on Sepolia and local fork even when NEXT_PUBLIC_BSC_BRIDGE_PROFILE is unset", () => {
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "11155111");
    vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE", "");
    expect(targetChainIdForNetwork("ethereum")).toBe(11155111);
    expect(networkLabelForSwitch("ethereum")).toBe("Sepolia testnet");

    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "31337");
    expect(targetChainIdForNetwork("ethereum")).toBe(31337);
    expect(networkLabelForSwitch("ethereum")).toBe("local Sepolia fork");
  });

  it("handles nested data.code 4902 and string 4001 / User denied refusals cleanly", async () => {
    let added = false;
    const request4902 = vi.fn(async ({method}: {method: string}) => {
      if (method === "wallet_switchEthereumChain" && !added) {
        throw {data: {code: "4902"}};
      }
      if (method === "wallet_addEthereumChain") {
        added = true;
        return null;
      }
      if (method === "eth_chainId") return "0x38";
      return null;
    });
    expect(
      await requestWalletNetworkSwitch({
        target: "bsc",
        isConnected: true,
        currentChainId: 1,
        connector: {getProvider: async () => ({request: request4902})},
      }),
    ).toEqual({ok: true, switched: true});

    const requestDenied = vi.fn(async () => {
      throw {error: {code: "4001", message: "User denied network switch"}};
    });
    expect(
      await requestWalletNetworkSwitch({
        target: "bsc",
        isConnected: true,
        currentChainId: 1,
        connector: {getProvider: async () => ({request: requestDenied})},
      }),
    ).toEqual({
      ok: false,
      message: "Network switch to BNB Chain was cancelled in your wallet.",
    });
  });

  it("returns a clean error when the user rejects the switch prompt", async () => {
    const request = vi.fn(async () => {
      const err = new Error("User rejected the request.") as Error & {code: number};
      err.code = 4001;
      throw err;
    });
    const res = await requestWalletNetworkSwitch({
      target: "bsc",
      isConnected: true,
      currentChainId: 1,
      connector: {getProvider: async () => ({request})},
    });
    expect(res).toEqual({
      ok: false,
      message: "Network switch to BNB Chain was cancelled in your wallet.",
    });
  });
});
