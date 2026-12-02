import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {bridgeNetworkFor} from "@/lib/bscNetworks";
import {bridgeJson} from "@/lib/bscBuyQuote";
import {redeemBindings} from "@/test/fixtures/bscRedeem";
import {testnetBindings} from "@/test/fixtures/bscTestnet";
import {BSC_WALLET_RPC_METHODS, validateBscWalletRpc} from "@/lib/bscWalletRpc.server";

const h = vi.hoisted(() => ({requests: [] as {method: string; params: unknown}[], chains: [] as number[], fail: false}));
vi.mock("@/lib/bscBuy.server", async original => {
  const actual = await original<typeof import("@/lib/bscBuy.server")>();
  return {...actual, ensureBscRpcChainId: async () => {}, bridgeClients: (config: {bindings: {profile?: string}}) => {
    h.chains.push(bridgeNetworkFor(config.bindings.profile).bscChainId);
    return {bsc: {request: async (r: {method: string; params: unknown}) => {
      h.requests.push(r);
      if (h.fail) throw new Error("upstream https://bsc.invalid/credential-must-not-leak said no");
      return r.method === "eth_blockNumber" ? "0x800b2c3" : {hash: `0x${"ab".repeat(32)}`, number: "0x800b2c3"};
    }}};
  }};
});
import {POST} from "./route";

const rpc = (body: unknown, headers: Record<string, string> = {}) => new Request("http://local.invalid/api/bsc/rpc", {method: "POST", headers: {"content-type": "application/json", ...headers}, body: JSON.stringify(body)});
const call = (method: string, params?: unknown[]) => ({jsonrpc: "2.0", id: 7, method, ...(params ? {params} : {})});
function mainnet() {
  vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1"); vi.stubEnv("NEXT_PUBLIC_CROSS_CHAIN_BUY", "true");
  vi.stubEnv("BSC_BUY_DEPLOYMENT_JSON", JSON.stringify(redeemBindings()));
  vi.stubEnv("BSC_BUY_ETHEREUM_RPC_URL", "https://ethereum.invalid/credential-must-not-leak"); vi.stubEnv("BSC_BUY_BSC_RPC_URL", "https://bsc.invalid/credential-must-not-leak");
}
function testnet() {
  vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "11155111"); vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE", "sepolia-bsc-testnet"); vi.stubEnv("NEXT_PUBLIC_CROSS_CHAIN_BUY", "true");
  vi.stubEnv("BSC_BUY_DEPLOYMENT_JSON", bridgeJson(testnetBindings()));
  vi.stubEnv("BSC_BUY_ETHEREUM_RPC_URL", "https://sepolia.invalid"); vi.stubEnv("BSC_BUY_BSC_RPC_URL", "https://bsc-testnet.invalid");
}
beforeEach(() => {h.requests = []; h.chains = []; h.fail = false;});
afterEach(() => vi.unstubAllEnvs());

describe("/api/bsc/rpc, the WalletConnect session's BNB Chain read route (owner decision W-D6 (a))", () => {
  it("answers 503 while every BNB Chain switch is off, and makes no provider call", async () => {
    for (const k of ["NEXT_PUBLIC_CROSS_CHAIN_BUY", "NEXT_PUBLIC_BSC_REDEEM", "NEXT_PUBLIC_BSC_MORPHO"]) vi.stubEnv(k, "");
    expect((await POST(rpc(call("eth_blockNumber", [])))).status).toBe(503);
    expect(h.requests).toEqual([]);
  });
  it("refuses a foreign origin and a cross-site fetch with 403", async () => {
    mainnet();
    expect((await POST(rpc(call("eth_blockNumber", []), {origin: "https://evil.example"}))).status).toBe(403);
    expect((await POST(rpc(call("eth_blockNumber", []), {"sec-fetch-site": "cross-site"}))).status).toBe(403);
    expect(h.requests).toEqual([]);
  });
  it.each([["mainnet", mainnet, 56], ["testnet", testnet, 97]] as const)("forwards exactly the two probe reads on the %s profile, to chain %s", async (_name, setup, chain) => {
    setup();
    const head = await POST(rpc(call("eth_blockNumber", [])));
    expect(await head.json()).toEqual({jsonrpc: "2.0", id: 7, result: "0x800b2c3"});
    for (const tag of ["latest", "0x800b2c3"]) {
      const block = await POST(rpc(call("eth_getBlockByNumber", [tag, false])));
      expect((await block.json()).result.hash).toBe(`0x${"ab".repeat(32)}`);
    }
    expect(h.requests).toEqual([{method: "eth_blockNumber", params: []}, {method: "eth_getBlockByNumber", params: ["latest", false]}, {method: "eth_getBlockByNumber", params: ["0x800b2c3", false]}]);
    expect(new Set(h.chains)).toEqual(new Set([chain]));
  });
  it.each([
    ["eth_call", [{to: "0x0000000000000000000000000000000000000001", data: "0x"}, "latest"]],
    ["eth_getBalance", ["0x0000000000000000000000000000000000000001", "latest"]],
    ["eth_sendRawTransaction", ["0x01"]], ["eth_chainId", []], ["eth_getBlockByNumber", ["latest", true]], ["eth_getBlockByNumber", ["pending", false]],
    ["eth_blockNumber", [1]],
  ])("refuses %s %j with -32601 and calls no provider", async (method, params) => {
    mainnet();
    const r = await POST(rpc(call(method, params as unknown[])));
    expect(await r.json()).toEqual({jsonrpc: "2.0", id: 7, error: {code: -32601, message: "Method not available."}});
    expect(h.requests).toEqual([]);
  });
  it("refuses a batch, a malformed request and a body over 16 KiB", async () => {
    mainnet();
    expect((await (await POST(rpc([call("eth_blockNumber", [])]))).json()).error.code).toBe(-32600);
    expect((await (await POST(rpc({...call("eth_blockNumber", []), jsonrpc: "1.0"}))).json()).error.code).toBe(-32600);
    expect((await POST(rpc({...call("eth_blockNumber", []), pad: "x".repeat(17_000)}))).status).toBe(400);
    expect(h.requests).toEqual([]);
  });
  it("answers a provider failure with fixed text, never the provider's", async () => {
    mainnet(); h.fail = true;
    const r = await POST(rpc(call("eth_blockNumber", [])));
    expect(r.status).toBe(502);
    const text = await r.text();
    expect(JSON.parse(text)).toEqual({jsonrpc: "2.0", id: 7, error: {code: -32603, message: "BNB Chain read unavailable."}});
    expect(text).not.toContain("credential");
  });
  it("serves only the two methods the alignment probe asks the wallet side for", () => {
    expect([...BSC_WALLET_RPC_METHODS]).toEqual(["eth_blockNumber", "eth_getBlockByNumber"]);
    expect(validateBscWalletRpc({jsonrpc: "2.0", id: "a", method: "eth_blockNumber"})).toEqual({id: "a", method: "eth_blockNumber", params: []});
  });
});
