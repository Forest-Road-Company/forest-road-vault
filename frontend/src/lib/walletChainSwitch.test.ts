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

  it("times out a hung wallet switch request cleanly without double periods", async () => {
    vi.useFakeTimers();
    try {
      const never = () => new Promise<never>(() => undefined);
      const pending = requestWalletNetworkSwitch({
        target: "bsc",
        isConnected: true,
        currentChainId: 1,
        timeoutMs: 500,
        connector: {getProvider: async () => ({request: never})},
      });
      await vi.advanceTimersByTimeAsync(500);
      const res = await pending;
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.message).toMatch(/timed out/i);
        expect(res.message).not.toContain("..");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("serializes rapid tab switches, drops stale rejection errors on cancel/switch, and follows up with the latest target", async () => {
    const {createTabSwitchController} = await import("./walletChainSwitch");
    const ctrl = createTabSwitchController();
    ctrl.activate();

    let resolveBase!: (v: {ok: true; switched: true} | {ok: false; message: string}) => void;
    let resolveBsc!: (v: {ok: true; switched: true} | {ok: false; message: string}) => void;
    const calls: string[] = [];
    const errors: string[] = [];
    const run = (target: "ethereum" | "bsc" | "base") => {
      calls.push(target);
      if (target === "base") {
        return new Promise<{ok: true; switched: true} | {ok: false; message: string}>((r) => {
          resolveBase = r;
        });
      }
      return new Promise<{ok: true; switched: true} | {ok: false; message: string}>((r) => {
        resolveBsc = r;
      });
    };

    // Rapid click Base -> BNB Chain while Base is still pending.
    ctrl.request("base", () => run, (m) => errors.push(`base:${m}`));
    ctrl.request("bsc", () => run, (m) => errors.push(`bsc:${m}`));
    expect(calls).toEqual(["base"]);

    // Rejecting Base must NOT leak onto BNB Chain and must trigger the queued BNB Chain switch.
    resolveBase({ok: false, message: "Base cancelled"});
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toEqual([]);
    expect(calls).toEqual(["base", "bsc"]);

    // Clicking Solana (`cancel`) while BNB Chain is pending drops BNB Chain's rejection error too.
    ctrl.cancel();
    resolveBsc({ok: false, message: "BSC cancelled"});
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toEqual([]);
  });

  it("forces queued follow-up switch after an A -> B -> A transition and deduplicates double-clicks on the same tab", async () => {
    const {createTabSwitchController} = await import("./walletChainSwitch");
    const ctrl = createTabSwitchController();
    ctrl.activate();

    let resolveFirst!: (v: {ok: true; switched: true} | {ok: false; message: string}) => void;
    const calls: Array<{target: string; forceSwitch?: boolean}> = [];
    const errors: string[] = [];
    const run = (target: "ethereum" | "bsc" | "base", options?: {forceSwitch?: boolean}) => {
      calls.push({target, forceSwitch: options?.forceSwitch});
      if (calls.length === 1) {
        return new Promise<{ok: true; switched: true} | {ok: false; message: string}>((r) => {
          resolveFirst = r;
        });
      }
      return Promise.resolve({ok: true as const, switched: true});
    };

    // Rapid A -> B -> A (Base then back to Ethereum while Base is in flight):
    // Even if wallet emits chainChanged(8453) BEFORE Base's eth_chainId finishes OR AFTER handoff,
    // follow-up Ethereum MUST NOT be cancelled and MUST receive forceSwitch: true.
    ctrl.request("base", () => run, (m) => errors.push(m));
    ctrl.request("ethereum", () => run, (m) => errors.push(m));
    ctrl.notifyChainObserved(8453); // intermediate B chainChanged arriving early
    resolveFirst({ok: true, switched: true});
    ctrl.notifyChainObserved(8453); // delayed B chainChanged arriving after handoff
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(calls).toEqual([
      {target: "base", forceSwitch: undefined},
      {target: "ethereum", forceSwitch: true},
    ]);

    // Double-clicking same tab while in flight does NOT spawn a second prompt on cancellation.
    let resolveDup!: (v: {ok: false; message: string}) => void;
    let dupCount = 0;
    const dupRun = () => {
      dupCount += 1;
      return new Promise<{ok: false; message: string}>((r) => {
        resolveDup = r;
      });
    };
    ctrl.request("bsc", () => dupRun, (m) => errors.push(m));
    ctrl.request("bsc", () => dupRun, (m) => errors.push(m));
    resolveDup({ok: false, message: "User rejected"});
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(dupCount).toBe(1);
    expect(errors).toEqual(["User rejected"]);
  });
});
