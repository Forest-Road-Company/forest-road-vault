import {afterEach, describe, expect, it, vi} from "vitest";
import {
  createPublicClient,
  custom,
  decodeFunctionResult,
  encodeFunctionData,
  encodeFunctionResult,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import {mainnet} from "viem/chains";
import {handleRpcProxyRequest, rpcProxyEntryRefusal} from "@/lib/rpcProxy.server";
import {V4_QUOTER, V4_QUOTER_ABI, encodeQuoteCall} from "@/lib/uniswapV4Swap";
import {MARKET_SAFE_ABI, MORPHO_MARKET, treasurySupplyDigest} from "@/lib/morphoMarket";
import {V2_ROUTER, V2_ROUTER_ABI} from "@/lib/uniswapV2SusdfrLiquidity";
import {treasuryProposalState, TREASURY_PROPOSAL_KEY} from "@/lib/morphoTreasury";
import type SafeAppsSDK from "@safe-global/safe-apps-sdk";

const UPSTREAM = "https://eth-mainnet.example.com/v2/testkey";
const FACTORY_ADDR = "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f" as Address;

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Wires a real viem PublicClient configured identically to production `wagmiConfig`
 * (`batch: {multicall: {wait: 16}}`) directly through `handleRpcProxyRequest`.
 * Any read/call that viem wraps into `Multicall3.aggregate3` hits `/api/rpc`'s real depth > 0
 * rules, catching regressions where a depth-0-only contract target silently fails with -32602.
 */
function makeProxyBackedMulticallClient(upstreamResponses: Record<string, Hex>) {
  const seenTargets: string[] = [];
  const fetchMock: typeof fetch = async (_input, init) => {
    const raw = JSON.parse(String(init?.body ?? "{}")) as
      | {id: number; method: string; params?: unknown[]}
      | Array<{id: number; method: string; params?: unknown[]}>;
    const list = Array.isArray(raw) ? raw : [raw];
    const answers = list.map((entry) => {
      if (entry.method === "eth_chainId") {
        return {jsonrpc: "2.0", id: entry.id, result: "0x1"};
      }
      if (entry.method === "eth_call") {
        const tx = entry.params?.[0] as {to?: string; data?: string} | undefined;
        const target = (tx?.to ?? "").toLowerCase();
        seenTargets.push(target);
        const result = upstreamResponses[target] ?? "0x";
        return {jsonrpc: "2.0", id: entry.id, result};
      }
      return {jsonrpc: "2.0", id: entry.id, error: {code: -32601, message: "unexpected method"}};
    });
    return new Response(JSON.stringify(Array.isArray(raw) ? answers : answers[0]), {
      status: 200,
      headers: {"content-type": "application/json"},
    });
  };
  vi.stubGlobal("fetch", fetchMock);

  let rpcId = 1;
  const client = createPublicClient({
    chain: mainnet,
    batch: {multicall: {wait: 16}},
    transport: custom({
      async request({method, params}) {
        const req = new Request("https://forestroadvault.com/api/rpc", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://forestroadvault.com",
            "sec-fetch-site": "same-origin",
          },
          body: JSON.stringify({jsonrpc: "2.0", id: rpcId++, method, params}),
        });
        const res = await handleRpcProxyRequest(req, {
          chainId: 1,
          upstreamUrl: UPSTREAM,
        });
        const body = (await res.json()) as {result?: unknown; error?: {code: number; message: string}};
        if (body.error) {
          const err = new Error(body.error.message) as Error & {code?: number};
          err.code = body.error.code;
          throw err;
        }
        return body.result;
      },
    }),
  });

  return {client, seenTargets};
}

describe("viem Multicall3 batching compatibility with /api/rpc depth-0-only rules", () => {
  it("refuses Multicall3-wrapped V4Quoter.quoteExactInputSingle (without batch: false) and admits batch: false", async () => {
    const quotedResult = encodeFunctionResult({
      abi: V4_QUOTER_ABI,
      functionName: "quoteExactInputSingle",
      result: [99_546_189_773_642_272_555n, 43_208n],
    });
    const {client, seenTargets} = makeProxyBackedMulticallClient({
      [V4_QUOTER.toLowerCase()]: quotedResult,
    });
    const quoteData = encodeQuoteCall(100n * 10n ** 6n);

    // Without `batch: false`, viem wraps `client.call({to, data})` in Multicall3.aggregate3,
    // which `/api/rpc` rejects at depth === 1 with -32602.
    await expect(client.call({to: V4_QUOTER, data: quoteData})).rejects.toThrow(
      /only serve protocol contract addresses/i,
    );
    expect(seenTargets).toHaveLength(0);

    // With `batch: false`, viem issues a top-level `eth_call` (depth === 0) straight to V4Quoter.
    const ok = await client.call({to: V4_QUOTER, data: quoteData, batch: false});
    expect(seenTargets).toEqual([V4_QUOTER.toLowerCase()]);
    const [amountOut, gasEstimate] = decodeFunctionResult({
      abi: V4_QUOTER_ABI,
      functionName: "quoteExactInputSingle",
      data: ok.data!,
    });
    expect(amountOut).toBe(99_546_189_773_642_272_555n);
    expect(gasEstimate).toBe(43_208n);
  });

  it("refuses Multicall3-wrapped TreasurySafe.nonce() and admits batch: false (including treasuryProposalState)", async () => {
    const nonceResult = encodeFunctionResult({
      abi: MARKET_SAFE_ABI,
      functionName: "nonce",
      result: 57n,
    });
    const {client, seenTargets} = makeProxyBackedMulticallClient({
      [MORPHO_MARKET.treasury.toLowerCase()]: nonceResult,
    });
    const nonceData = encodeFunctionData({abi: MARKET_SAFE_ABI, functionName: "nonce"});

    await expect(client.call({to: MORPHO_MARKET.treasury, data: nonceData})).rejects.toThrow(
      /only serve protocol contract addresses/i,
    );

    const direct = await client.call({to: MORPHO_MARKET.treasury, data: nonceData, batch: false});
    expect(decodeFunctionResult({abi: MARKET_SAFE_ABI, functionName: "nonce", data: direct.data!})).toBe(57n);

    // Verify `treasuryProposalState` also bypasses Multicall3 on a real batch-enabled client.
    const hash = `0x${"ab".repeat(32)}` as Hex;
    const store = new Map<string, string>([
      [
        TREASURY_PROPOSAL_KEY,
        JSON.stringify({
          version: 1,
          marketId: MORPHO_MARKET.id,
          safe: MORPHO_MARKET.treasury,
          nonce: "56",
          digest: treasurySupplyDigest(),
          createdAt: 1,
          hash,
        }),
      ],
    ]);
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };
    const sdk = {
      txs: {
        getBySafeTxHash: async () => ({
          safeAddress: MORPHO_MARKET.treasury,
          txStatus: "CANCELLED",
          detailedExecutionInfo: {type: "MULTISIG", safeTxHash: hash, nonce: 56},
        }),
      },
    } as unknown as SafeAppsSDK;

    const state = await treasuryProposalState(storage, sdk, client);
    expect(state.status).toBe("CANCELLED");
    expect(state.canClear).toBe(true);
    expect(seenTargets).toEqual([
      MORPHO_MARKET.treasury.toLowerCase(),
      MORPHO_MARKET.treasury.toLowerCase(),
    ]);
  });

  it("refuses Multicall3-wrapped V2Router.factory() and admits batch: false", async () => {
    const factoryResult = encodeFunctionResult({
      abi: V2_ROUTER_ABI,
      functionName: "factory",
      result: FACTORY_ADDR,
    });
    const {client, seenTargets} = makeProxyBackedMulticallClient({
      [V2_ROUTER.toLowerCase()]: factoryResult,
    });
    const factoryData = encodeFunctionData({abi: V2_ROUTER_ABI, functionName: "factory"});

    await expect(client.call({to: V2_ROUTER, data: factoryData})).rejects.toThrow(
      /only serve protocol contract addresses/i,
    );

    const direct = await client.call({to: V2_ROUTER, data: factoryData, batch: false});
    expect(seenTargets).toEqual([V2_ROUTER.toLowerCase()]);
    expect(decodeFunctionResult({abi: V2_ROUTER_ABI, functionName: "factory", data: direct.data!})).toBe(
      FACTORY_ADDR,
    );

    // Sanity check direct entry refusal confirms depth-0 admission.
    const refusal = rpcProxyEntryRefusal(
      {
        method: "eth_call",
        params: [{to: V2_ROUTER, data: encodeFunctionData({abi: parseAbi(["function factory() view returns (address)"]), functionName: "factory"})}, "latest"],
      },
      {chainId: 1},
    );
    expect(refusal).toBeNull();
  });
});
