import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import type {Address} from "viem";

const USDC: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const QQQX: Address = "0xa753A7395cAe905Cd615Da0B82A53E0560f250af";
const ESCROW: Address = "0x1583Fbd5687f7Ddf4A460175e28Edb48efCD214F";

const mocks = vi.hoisted(() => ({
  getChainIdByUrl: new Map<string, () => Promise<number>>(),
  lastClientUrl: "",
}));

vi.mock("@/lib/chain", () => ({
  EXPECTED_CHAIN: {id: 1, name: "Ethereum"},
  LOCAL_SEPOLIA_FORK: {id: 31337, name: "Local"},
}));

vi.mock("@/lib/rpcProxy.server", () => ({
  rpcProxyUpstream: (raw?: string) => (raw ? {url: raw} : null),
}));

vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    http: (url: string) => ({url}),
    createPublicClient: ({transport}: {transport: {url: string}}) => {
      const url = transport.url;
      mocks.lastClientUrl = url;
      return {
        transport: {url},
        getChainId: () => {
          const fn = mocks.getChainIdByUrl.get(url);
          return fn ? fn() : Promise.resolve(1);
        },
      };
    },
  };
});

import {
  EcvChainMismatchError,
  fetchCowMainnetQuote,
  getCachedVaultStorageConfig,
  isOuterRpcTransportError,
  readBoundedResponseText,
  resetEcvRpcStateForTests,
  resolveValidatedRpcCandidates,
  rethrowIfMulticallTransportFailure,
  setCachedVaultStorageConfig,
  withCachedDiscountQuote,
  withCachedEcvState,
  withEcvRpcFailover,
} from "./ecvRpc.server";

describe("ecvRpc.server hardened failover, signal isolation, CoW validation & bounded reads", () => {
  const origEnv = {...process.env};
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    resetEcvRpcStateForTests();
    mocks.getChainIdByUrl.clear();
    process.env.RPC_PROXY_UPSTREAM_URL = "https://primary.rpc.invalid";
    process.env.RPC_PROXY_FALLBACK_URL = "https://fallback.rpc.invalid";
  });

  afterEach(() => {
    process.env = {...origEnv};
    globalThis.fetch = origFetch;
  });

  it("enforces byte caps in readBoundedResponseText, cancels stream on overflow, and preserves TimeoutError", async () => {
    let cancelled = false;
    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64));
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = new Response(bigStream, {status: 200});
    const overflow = await readBoundedResponseText(res, 100);
    expect(overflow).toBeNull();
    expect(cancelled).toBe(true);

    const timeoutStream = new ReadableStream<Uint8Array>({
      pull() {
        const err = new Error("timed out");
        err.name = "TimeoutError";
        throw err;
      },
    });
    await expect(readBoundedResponseText(new Response(timeoutStream, {status: 200}), 1024)).rejects.toMatchObject({
      name: "TimeoutError",
    });
  });

  it("isolates shared chain-verification probes from first-caller abort and clears primary cooldown on recovery", async () => {
    let resolveChainId!: (id: number) => void;
    let probeCalls = 0;
    mocks.getChainIdByUrl.set("https://primary.rpc.invalid", () => {
      probeCalls += 1;
      return new Promise<number>((resolve) => {
        resolveChainId = resolve;
      });
    });

    const abortA = new AbortController();
    const callA = withEcvRpcFailover({
      timeoutMs: 5_000,
      signal: abortA.signal,
      run: async () => "fromA",
    });
    const callB = withEcvRpcFailover({
      timeoutMs: 5_000,
      run: async () => "fromB",
    });

    // Caller A disconnects mid-probe; Caller B must still succeed on primary without cooling down primary!
    abortA.abort();
    await expect(callA).rejects.toMatchObject({name: "AbortError"});

    resolveChainId(1);
    expect(await callB).toBe("fromB");
    expect(probeCalls).toBe(1);
    expect(resolveValidatedRpcCandidates()[0]?.role).toBe("primary");

    // Primary fails -> enters cooldown -> fallback becomes candidate[0]
    await expect(
      withEcvRpcFailover({
        timeoutMs: 5_000,
        run: async (client) => {
          const url = (client as unknown as {transport: {url: string}}).transport.url;
          if (url === "https://primary.rpc.invalid") throw new Error("primary_down");
          return "fromFallback";
        },
      }),
    ).resolves.toBe("fromFallback");
    expect(resolveValidatedRpcCandidates()[0]?.role).toBe("fallback");

    // Fallback now fails while primary recovers -> primary cooldown MUST clear immediately!
    await expect(
      withEcvRpcFailover({
        timeoutMs: 5_000,
        run: async (client) => {
          const url = (client as unknown as {transport: {url: string}}).transport.url;
          if (url === "https://fallback.rpc.invalid") throw new Error("fallback_down");
          return "primaryRecovered";
        },
      }),
    ).resolves.toBe("primaryRecovered");
    expect(resolveValidatedRpcCandidates()[0]?.role).toBe("primary");
  });

  it("isolates coalesced CoW quotes from sibling caller abort, rejects omitted/malformed fields, and uses single-entry LRU eviction", async () => {
    let resolveFetch!: (res: Response) => void;
    let fetchCount = 0;
    globalThis.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          fetchCount += 1;
          resolveFetch = resolve;
        }),
    ) as typeof fetch;

    const abortA = new AbortController();
    const pA = fetchCowMainnetQuote({
      sellToken: USDC,
      buyToken: QQQX,
      escrow: ESCROW,
      sellAmountBeforeFee: 686_000_000n,
      signal: abortA.signal,
    });
    const pB = fetchCowMainnetQuote({
      sellToken: USDC,
      buyToken: QQQX,
      escrow: ESCROW,
      sellAmountBeforeFee: 686_000_000n,
    });

    abortA.abort();
    expect((await pA).error).toBe("CoW quote cancelled");

    resolveFetch(
      new Response(
        JSON.stringify({
          quote: {
            sellToken: USDC,
            buyToken: QQQX,
            kind: "sell",
            sellAmount: "685900000",
            feeAmount: "100000",
            buyAmount: "1000000000000000000",
          },
        }),
        {status: 200},
      ),
    );
    const resB = await pB;
    expect(resB.error).toBeNull();
    expect(resB.buyAmount).toBe(1_000_000_000_000_000_000n);
    expect(fetchCount).toBe(1);

    // Reject omitted sellToken / missing sellAmount / invalid kind
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          quote: {
            buyToken: QQQX,
            buyAmount: "1000000000000000000",
            feeAmount: "100000",
          },
        }),
        {status: 200},
      ),
    ) as typeof fetch;
    const missingToken = await fetchCowMainnetQuote({
      sellToken: USDC,
      buyToken: QQQX,
      escrow: ESCROW,
      sellAmountBeforeFee: 500_000_000n,
    });
    expect(missingToken.error).toBe("CoW token mismatch");

    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          quote: {
            sellToken: USDC,
            buyToken: QQQX,
            kind: "sell",
            buyAmount: "1000000000000000000",
            feeAmount: "100000",
          },
        }),
        {status: 200},
      ),
    ) as typeof fetch;
    const missingSellAmt = await fetchCowMainnetQuote({
      sellToken: USDC,
      buyToken: QQQX,
      escrow: ESCROW,
      sellAmountBeforeFee: 501_000_000n,
    });
    expect(missingSellAmt.error).toBe("CoW sell amount mismatch");

    // LRU eviction: inserting 65 distinct sizes preserves the hot 686_000_000n entry (touched recently)
    let lruFetches = 0;
    globalThis.fetch = vi.fn(async (_url, init) => {
      lruFetches += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {sellAmountBeforeFee: string};
      const total = BigInt(body.sellAmountBeforeFee);
      return new Response(
        JSON.stringify({
          quote: {
            sellToken: USDC,
            buyToken: QQQX,
            kind: "sell",
            sellAmount: (total - 100n).toString(),
            feeAmount: "100",
            buyAmount: "1000000000000000000",
          },
        }),
        {status: 200},
      );
    }) as typeof fetch;

    for (let i = 1; i <= 65; i += 1) {
      // Periodically touch the hot default 686_000_000n entry so it stays fresh in LRU
      if (i === 50) {
        await fetchCowMainnetQuote({
          sellToken: USDC,
          buyToken: QQQX,
          escrow: ESCROW,
          sellAmountBeforeFee: 686_000_000n,
        });
      }
      await fetchCowMainnetQuote({
        sellToken: USDC,
        buyToken: QQQX,
        escrow: ESCROW,
        sellAmountBeforeFee: BigInt(100_000_000 + i),
      });
    }
    const fetchesBeforeHotCheck = lruFetches;
    const hotCheck = await fetchCowMainnetQuote({
      sellToken: USDC,
      buyToken: QQQX,
      escrow: ESCROW,
      sellAmountBeforeFee: 686_000_000n,
    });
    expect(hotCheck.error).toBeNull();
    expect(lruFetches).toBe(fetchesBeforeHotCheck); // Cache HIT — not wiped by single-entry LRU eviction!
  });

  it("enforces cumulative per-attempt deadline across multi-RTT workloads, cools down slow primary, and fails over (R3-M-01)", async () => {
    let fallbackCalled = false;
    const start = Date.now();
    const result = await withEcvRpcFailover({
      timeoutMs: 120,
      totalBudgetMs: 1_500,
      run: async (client) => {
        const url = (client as unknown as {transport: {url: string}}).transport.url;
        if (url === "https://primary.rpc.invalid") {
          // Simulate 4 sequential slow subcalls (~55ms each = 220ms > 120ms cumulative budget)
          for (let step = 0; step < 4; step += 1) {
            await new Promise((r) => setTimeout(r, 55));
          }
          return "tooSlowPrimary";
        }
        fallbackCalled = true;
        return "fastFallback";
      },
    });
    const elapsed = Date.now() - start;
    expect(result).toBe("fastFallback");
    expect(fallbackCalled).toBe(true);
    expect(elapsed).toBeLessThan(600);
    // Slow primary must now be placed in cooldown so subsequent reads start on fallback
    expect(resolveValidatedRpcCandidates()[0]?.role).toBe("fallback");
  });

  it("distinguishes outer RPC transport errors from Solidity reverts and coalesces discount quotes safely", async () => {
    // 1. Transport error classification vs deterministic contract revert
    const httpErr = Object.assign(new Error("HTTP 503"), {name: "HttpRequestError"});
    const timeoutErr = Object.assign(new Error("Timed out"), {name: "TimeoutError"});
    const revertErr = Object.assign(new Error("Execution reverted"), {
      name: "ContractFunctionExecutionError",
      cause: {name: "ContractFunctionRevertedError", raw: "0xdeadbeef"},
    });
    expect(isOuterRpcTransportError(httpErr)).toBe(true);
    expect(isOuterRpcTransportError(timeoutErr)).toBe(true);
    expect(isOuterRpcTransportError(revertErr)).toBe(false);

    // rethrowIfMulticallTransportFailure throws on full OR partial-chunk outer transport failure (B-3),
    // while keeping deterministic Solidity reverts local.
    expect(() =>
      rethrowIfMulticallTransportFailure([
        {status: "failure", error: httpErr},
        {status: "failure", error: httpErr},
      ]),
    ).toThrow("HTTP 503");
    expect(() =>
      rethrowIfMulticallTransportFailure([
        {status: "success"},
        {status: "failure", error: httpErr},
      ]),
    ).toThrow("HTTP 503");
    expect(() =>
      rethrowIfMulticallTransportFailure([
        {status: "failure", error: revertErr},
        {status: "failure", error: httpErr},
      ]),
    ).toThrow("HTTP 503");
    expect(() =>
      rethrowIfMulticallTransportFailure([
        {status: "failure", error: revertErr},
        {status: "failure", error: revertErr},
      ]),
    ).not.toThrow();

    // 2. withCachedDiscountQuote coalesces concurrent callers, isolates sibling aborts, honors bypassCache,
    // and prevents slow older-block quotes from overwriting fresher cached blocks (B-2).
    let computeCalls = 0;
    let resolveCompute!: (val: {status: 200 | 502; body: Record<string, unknown>}) => void;
    const makeCompute = () => {
      computeCalls += 1;
      return new Promise<{status: 200 | 502; body: Record<string, unknown>}>((resolve) => {
        resolveCompute = resolve;
      });
    };

    const abortA = new AbortController();
    const pA = withCachedDiscountQuote({
      cacheKey: "1:vault:hook:router:sell:100",
      bypassCache: false,
      signal: abortA.signal,
      compute: makeCompute,
    });
    const pB = withCachedDiscountQuote({
      cacheKey: "1:vault:hook:router:sell:100",
      bypassCache: false,
      compute: makeCompute,
    });

    abortA.abort();
    await expect(pA).rejects.toMatchObject({name: "AbortError"});

    resolveCompute({status: 200, body: {blockNumber: "100", amountOut: "94717571"}});
    expect(await pB).toEqual({status: 200, body: {blockNumber: "100", amountOut: "94717571"}});
    expect(computeCalls).toBe(1);

    // Cached hit avoids re-computation
    const cached = await withCachedDiscountQuote({
      cacheKey: "1:vault:hook:router:sell:100",
      bypassCache: false,
      compute: async () => {
        computeCalls += 1;
        return {status: 200, body: {blockNumber: "101", amountOut: "999"}};
      },
    });
    expect(cached).toEqual({status: 200, body: {blockNumber: "100", amountOut: "94717571"}});
    expect(computeCalls).toBe(1);

    // bypassCache forces fresh computation and updates cache on 200
    const fresh = await withCachedDiscountQuote({
      cacheKey: "1:vault:hook:router:sell:100",
      bypassCache: true,
      compute: async () => {
        computeCalls += 1;
        return {status: 200, body: {blockNumber: "102", amountOut: "94800000"}};
      },
    });
    expect(fresh).toEqual({status: 200, body: {blockNumber: "102", amountOut: "94800000"}});
    expect(computeCalls).toBe(2);

    // Stale-block overwrite race (B-2): slow block 100 finishing after fast ?fresh=1 block 105 MUST NOT overwrite cache
    let resolveSlow!: (val: {status: 200 | 502; body: Record<string, unknown>}) => void;
    const slowP = withCachedDiscountQuote({
      cacheKey: "1:vault:hook:router:sell:race",
      bypassCache: false,
      compute: () =>
        new Promise<{status: 200 | 502; body: Record<string, unknown>}>((resolve) => {
          resolveSlow = resolve;
        }),
    });
    const fastFresh = await withCachedDiscountQuote({
      cacheKey: "1:vault:hook:router:sell:race",
      bypassCache: true,
      compute: async () => ({status: 200, body: {blockNumber: "105", amountOut: "95000000"}}),
    });
    expect(fastFresh.body.blockNumber).toBe("105");
    resolveSlow({status: 200, body: {blockNumber: "100", amountOut: "94000000"}});
    await slowP;
    const afterRace = await withCachedDiscountQuote({
      cacheKey: "1:vault:hook:router:sell:race",
      bypassCache: false,
      compute: async () => ({status: 200, body: {blockNumber: "999", amountOut: "0"}}),
    });
    expect(afterRace.body).toEqual({blockNumber: "105", amountOut: "95000000"});

    // Non-200 results are NOT cached
    const errRes = await withCachedDiscountQuote({
      cacheKey: "1:vault:hook:router:sell:200",
      bypassCache: false,
      compute: async () => ({status: 502, body: {error: "quote_failed"}}),
    });
    expect(errRes.status).toBe(502);
    let secondCalls = 0;
    const retryRes = await withCachedDiscountQuote({
      cacheKey: "1:vault:hook:router:sell:200",
      bypassCache: false,
      compute: async () => {
        secondCalls += 1;
        return {status: 200, body: {amountOut: "189435142"}};
      },
    });
    expect(retryRes.status).toBe(200);
    expect(secondCalls).toBe(1);
  });

  it("aborts attemptSignal in finally (BE-M2), fails closed on primary chain mismatch with caching (BE-E1), and caches monotonic ECV state/storage (BE-O2)", async () => {
    // 1. attemptSignal is aborted in finally on both failover and early return so background fetches cancel cleanly
    const seenSignals: AbortSignal[] = [];
    const res = await withEcvRpcFailover({
      timeoutMs: 5_000,
      run: async (client, attemptSignal) => {
        seenSignals.push(attemptSignal);
        const url = (client as unknown as {transport: {url: string}}).transport.url;
        if (url === "https://primary.rpc.invalid") {
          throw new Error("primary_fast_fail");
        }
        return "ok";
      },
    });
    expect(res).toBe("ok");
    expect(seenSignals).toHaveLength(2);
    expect(seenSignals[0]?.aborted).toBe(true);
    expect(seenSignals[1]?.aborted).toBe(true);

    // 2. Primary chain mismatch fails closed immediately without invoking fallback and caches mismatch for 60s
    resetEcvRpcStateForTests();
    let primaryProbes = 0;
    let fallbackProbes = 0;
    mocks.getChainIdByUrl.set("https://primary.rpc.invalid", async () => {
      primaryProbes += 1;
      return 11155111; // Wrong chain (Sepolia instead of Ethereum mainnet)
    });
    mocks.getChainIdByUrl.set("https://fallback.rpc.invalid", async () => {
      fallbackProbes += 1;
      return 1;
    });
    await expect(
      withEcvRpcFailover({timeoutMs: 5_000, run: async () => "never"}),
    ).rejects.toBeInstanceOf(EcvChainMismatchError);
    await expect(
      withEcvRpcFailover({timeoutMs: 5_000, run: async () => "never"}),
    ).rejects.toBeInstanceOf(EcvChainMismatchError);
    expect(primaryProbes).toBe(1); // Negative chain-mismatch cached
    expect(fallbackProbes).toBe(0); // Did NOT silently fail over

    // 3. setCachedVaultStorageConfig rejects older-block stale overwrites
    setCachedVaultStorageConfig(USDC, {minDepositUsdc: 200_000_000n, minFirstDepositUsdc: 2_000_000_000n}, 200n);
    setCachedVaultStorageConfig(USDC, {minDepositUsdc: 100_000_000n, minFirstDepositUsdc: 1_000_000_000n}, 199n);
    expect(getCachedVaultStorageConfig(USDC)).toEqual({
      minDepositUsdc: 200_000_000n,
      minFirstDepositUsdc: 2_000_000_000n,
    });

    // 4. withCachedEcvState coalesces anonymous reads, enforces monotonic blockNumber, and honors bypassCache
    let stateCalls = 0;
    let resolveState!: (v: {status: 200 | 502; blockNumber?: bigint; body: Record<string, unknown>}) => void;
    const s1 = withCachedEcvState({
      cacheKey: "1:vault:hook",
      bypassCache: false,
      compute: () => {
        stateCalls += 1;
        return new Promise((r) => {
          resolveState = r;
        });
      },
    });
    const s2 = withCachedEcvState({
      cacheKey: "1:vault:hook",
      bypassCache: false,
      compute: async () => {
        stateCalls += 1;
        return {status: 200, blockNumber: 999n, body: {symbol: "never"}};
      },
    });
    resolveState({status: 200, blockNumber: 500n, body: {symbol: "frQQQ"}});
    expect(await s1).toEqual({status: 200, body: {symbol: "frQQQ"}});
    expect(await s2).toEqual({status: 200, body: {symbol: "frQQQ"}});
    expect(stateCalls).toBe(1);

    // Slower older-block bypass cannot overwrite block 500
    await withCachedEcvState({
      cacheKey: "1:vault:hook",
      bypassCache: true,
      compute: async () => ({status: 200, blockNumber: 499n, body: {symbol: "stale"}}),
    });
    const cachedState = await withCachedEcvState({
      cacheKey: "1:vault:hook",
      bypassCache: false,
      compute: async () => ({status: 200, blockNumber: 501n, body: {symbol: "unused"}}),
    });
    expect(cachedState).toEqual({status: 200, body: {symbol: "frQQQ"}});
  });
});
