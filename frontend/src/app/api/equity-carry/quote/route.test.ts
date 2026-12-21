import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import type {Address, Hex} from "viem";

const VAULT_FRQQQ: Address = "0x2d77c32144B60Dc816aD8630211a7ed0646F116a";
const VAULT_FRSPY: Address = "0xFa45Fe8b5461e62EcBA976732C1Fa0de5308465c";
const USDC: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const QQQX: Address = "0xa753A7395cAe905Cd615Da0B82A53E0560f250af";
const SPYX: Address = "0x90A2a4c76b5D8c0bc892A69EA28Aa775a8f2dD48";
const ORACLE: Address = "0x3333333333333333333333333333333333333333";
const ROUTER: Address = "0x4444444444444444444444444444444444444444";
const ESCROW: Address = "0x1583Fbd5687f7Ddf4A460175e28Edb48efCD214F";
const MORPHO: Address = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
const MARKET_ID: Hex = `0x${"ab".repeat(32)}`;

const mocks = vi.hoisted(() => ({
  originAllowed: true,
  rateLimited: null as Response | null,
  rpcUrl: "https://rpc.example.invalid" as string | null,
  fallbackRpcUrl: null as string | null,
  getChainId: vi.fn<() => Promise<number>>(),
  getBlockNumber: vi.fn<() => Promise<bigint>>(),
  multicall: vi.fn(),
  readContract: vi.fn(),
}));

vi.mock("@/lib/chain", () => ({
  EXPECTED_CHAIN: {id: 1, name: "Ethereum"},
}));

vi.mock("@/lib/baseFeatures.server", () => ({
  checkBridgeRouteRateLimit: () => mocks.rateLimited,
}));

vi.mock("@/lib/rpcProxy.server", () => ({
  rpcProxyOriginAllowed: () => mocks.originAllowed,
  rpcProxyUpstream: (raw?: string) => (raw ? {url: raw} : null),
}));

vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    createPublicClient: () => ({
      getChainId: () => mocks.getChainId(),
      getBlockNumber: () => mocks.getBlockNumber(),
      multicall: (args: unknown) => mocks.multicall(args),
      readContract: (args: unknown) => mocks.readContract(args),
    }),
  };
});

import {resetEcvRpcStateForTests} from "@/lib/ecvRpc.server";
import {DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT} from "./route";

const ok = <T,>(result: T) => ({status: "success" as const, result});

function makeCowOk(params: {
  buyToken: Address;
  sellAmountBeforeFee: bigint;
  feeAmount: bigint;
  buyAmount: bigint;
}) {
  return new Response(
    JSON.stringify({
      quote: {
        sellToken: USDC,
        buyToken: params.buyToken,
        sellAmount: (params.sellAmountBeforeFee - params.feeAmount).toString(),
        buyAmount: params.buyAmount.toString(),
        feeAmount: params.feeAmount.toString(),
      },
    }),
    {status: 200, headers: {"content-type": "application/json"}},
  );
}

describe("GET /api/equity-carry/quote", () => {
  const origEnv = {...process.env};
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    resetEcvRpcStateForTests();
    process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED = "true";
    process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS = VAULT_FRQQQ;
    process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS = VAULT_FRSPY;
    process.env.RPC_PROXY_UPSTREAM_URL = "https://rpc.example.invalid";
    delete process.env.RPC_PROXY_FALLBACK_URL;
    mocks.originAllowed = true;
    mocks.rateLimited = null;
    mocks.rpcUrl = "https://rpc.example.invalid";
    mocks.fallbackRpcUrl = null;
    mocks.getChainId.mockResolvedValue(1);
    mocks.getBlockNumber.mockResolvedValue(26_672_900n);
  });

  afterEach(() => {
    process.env = {...origEnv};
    globalThis.fetch = origFetch;
  });

  it("refuses non-GET methods with 405 and Allow: GET", () => {
    for (const handler of [POST, PUT, PATCH, DELETE, OPTIONS, HEAD]) {
      const res = handler();
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("returns 404 when feature flag is off, 403 on disallowed origin, and 400 on invalid vault or usdc params", async () => {
    process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED = "false";
    const r404 = await GET(new Request("https://forestroadvault.com/api/equity-carry/quote"));
    expect(r404.status).toBe(404);

    process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED = "true";
    mocks.originAllowed = false;
    const r403 = await GET(new Request("https://forestroadvault.com/api/equity-carry/quote"));
    expect(r403.status).toBe(403);
    mocks.originAllowed = true;

    const rBadVault = await GET(new Request("https://forestroadvault.com/api/equity-carry/quote?vault=not-an-address"));
    expect(rBadVault.status).toBe(400);

    for (const badUsdc of ["0", "00001000000", "999999999999999999999999", "-500", "abc"]) {
      const rBadUsdc = await GET(
        new Request(`https://forestroadvault.com/api/equity-carry/quote?vault=frQQQ&usdc=${badUsdc}`),
      );
      expect(rBadUsdc.status).toBe(400);
    }
  });

  it("returns live slippage vs oracle and flags wide CoW quotes as blocked by the 1.00% shield", async () => {
    mocks.multicall
      .mockResolvedValueOnce([
        ok("frQQQ"),
        ok(USDC),
        ok(QQQX),
        ok(ORACLE),
        ok(ROUTER),
        ok(ESCROW),
        ok([7000, 7500, 7800, 8000, 200, 100, 1000] as const),
        ok([928n * 10n ** 24n, 0n, 0n, 0n] as const),
      ])
      .mockResolvedValueOnce([
        ok(18),
        ok(678_300_000_000_000_000_000n), // $678.30
        ok([980_000_000n, 0n, 0n, 22n] as const), // $980 coll, $0 debt -> $686 pending sleeve
        ok(980_000_000n), // trackedCollUsdc
        ok(MORPHO),
        ok(MARKET_ID),
      ])
      .mockResolvedValueOnce([ok({totalSupplyAssets: 50_000_000_000n, totalBorrowAssets: 42_000_000_000n})]) // Morpho market ($8k avail)
      .mockResolvedValueOnce([ok([0n, ROUTER, 0n, 1n])]); // DEX returns 0

    globalThis.fetch = vi.fn(async () =>
      makeCowOk({
        buyToken: QQQX,
        sellAmountBeforeFee: 686_000_000n,
        feeAmount: 166_432n,
        buyAmount: 83_756_922_236_701_816n, // ~91.7% loss
      }),
    ) as typeof fetch;

    const res = await GET(
      new Request(`https://forestroadvault.com/api/equity-carry/quote?vault=${VAULT_FRQQQ}`),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const body = (await res.json()) as {
      symbol: string;
      blockNumber: string;
      quoteUsdc: string;
      quoteSizeReason: string;
      bestVenue: string;
      bestSlippageBps: number;
      withinShield: boolean;
    };
    expect(body.symbol).toBe("frQQQ");
    expect(body.blockNumber).toBe("26672900");
    expect(body.quoteUsdc).toBe("686000000");
    expect(body.quoteSizeReason).toBe("pending_sleeve");
    expect(body.bestVenue).toBe("cow");
    expect(body.withinShield).toBe(false);
    expect(body.bestSlippageBps).toBeGreaterThan(9_000);
  });

  it("supports ?vault=frSPY symbol routing and marks tight CoW quotes within maxSlippageBps as executable now", async () => {
    mocks.multicall
      .mockResolvedValueOnce([
        ok("frSPY"),
        ok(USDC),
        ok(SPYX),
        ok(ORACLE),
        ok(ROUTER),
        ok(ESCROW),
        ok([7000, 7500, 7800, 8000, 200, 100, 1000] as const),
        ok([0n, 0n, 0n, 0n] as const),
      ])
      .mockResolvedValueOnce([
        ok(18),
        ok(727_010_000_000_000_000_000n), // $727.01
        ok([0n, 0n, 0n, 22n] as const), // empty vault -> sample $686
        ok(0n),
        ok(MORPHO),
        ok(MARKET_ID),
      ])
      .mockResolvedValueOnce([ok({totalSupplyAssets: 50_000_000_000n, totalBorrowAssets: 42_000_000_000n})])
      .mockResolvedValueOnce([ok([0n, ROUTER, 0n, 1n])]); // DEX returns 0
    globalThis.fetch = vi.fn(async () =>
      makeCowOk({
        buyToken: SPYX,
        sellAmountBeforeFee: 686_000_000n,
        feeAmount: 92_339n,
        buyAmount: 942_400_000_000_000_000n, // ~$727.93 implied (~0.12% slip)
      }),
    ) as typeof fetch;

    const res = await GET(new Request("https://forestroadvault.com/api/equity-carry/quote?vault=frSPY"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      quoteSizeReason: string;
      withinShield: boolean;
      bestSlippageBps: number;
    };
    expect(body.quoteSizeReason).toBe("sample");
    expect(body.withinShield).toBe(true);
    expect(body.bestSlippageBps).toBeLessThanOrEqual(100);
  });

  it("caps pending_sleeve to sample when Morpho available liquidity is zero and rejects corrupted CoW token payloads", async () => {
    mocks.multicall
      .mockResolvedValueOnce([
        ok("frQQQ"),
        ok(USDC),
        ok(QQQX),
        ok(ORACLE),
        ok(ROUTER),
        ok(ESCROW),
        ok([7000, 7500, 7800, 8000, 200, 100, 1000] as const),
        ok([928n * 10n ** 24n, 0n, 0n, 0n] as const),
      ])
      .mockResolvedValueOnce([
        ok(18),
        ok(678_300_000_000_000_000_000n),
        ok([980_000_000n, 0n, 0n, 22n] as const),
        ok(980_000_000n),
        ok(MORPHO),
        ok(MARKET_ID),
      ])
      .mockResolvedValueOnce([ok({totalSupplyAssets: 50_000_000_000n, totalBorrowAssets: 50_000_000_000n})]) // avail === 0n
      .mockResolvedValueOnce([ok([0n, ROUTER, 0n, 1n])]);

    // Corrupted CoW response returning wrong buyToken -> must be rejected cleanly
    globalThis.fetch = vi.fn(async () =>
      makeCowOk({
        buyToken: SPYX, // mismatched!
        sellAmountBeforeFee: 686_000_000n,
        feeAmount: 100_000n,
        buyAmount: 1_000_000_000_000_000_000n,
      }),
    ) as typeof fetch;

    const res = await GET(new Request("https://forestroadvault.com/api/equity-carry/quote?vault=frQQQ"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      quoteSizeReason: string;
      availableMorphoUsdc: string | null;
      bestVenue: string;
      withinShield: boolean;
      cowError: string | null;
    };
    expect(body.availableMorphoUsdc).toBe("0");
    expect(body.quoteSizeReason).toBe("sample");
    expect(body.bestVenue).toBe("none");
    expect(body.withinShield).toBe(false);
    expect(body.cowError).toBe("CoW token mismatch");
  });

  it("uses the parallel custom-usdc fast path and fails over to distinct-origin fallback RPC on primary failure", async () => {
    process.env.RPC_PROXY_FALLBACK_URL = "https://fallback-rpc.example.invalid";
    mocks.getBlockNumber
      .mockRejectedValueOnce(new Error("primary rpc 503"))
      .mockResolvedValueOnce(26_672_901n);
    mocks.multicall
      .mockResolvedValueOnce([
        ok("frQQQ"),
        ok(USDC),
        ok(QQQX),
        ok(ORACLE),
        ok(ROUTER),
        ok(ESCROW),
        ok([7000, 7500, 7800, 8000, 200, 100, 1000] as const),
        ok([0n, 0n, 0n, 0n] as const),
      ])
      .mockResolvedValueOnce([
        ok(18),
        ok(500_000_000_000_000_000_000n), // $500
        ok([0n, ROUTER, 2_000_000_000_000_000_000n, 1n]), // exact $500 on DEX (merged into oracle multicall)
      ]);
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({errorType: "NoLiquidity"}), {status: 400})) as typeof fetch;

    const res = await GET(
      new Request("https://forestroadvault.com/api/equity-carry/quote?vault=frQQQ&usdc=1000000000"),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      quoteSizeReason: string;
      quoteUsdc: string;
      bestVenue: string;
      bestSlippageBps: number;
      withinShield: boolean;
    };
    expect(body.quoteSizeReason).toBe("custom");
    expect(body.quoteUsdc).toBe("1000000000");
    expect(body.bestVenue).toBe("dex");
    expect(body.bestSlippageBps).toBe(0);
    expect(body.withinShield).toBe(true);
  });
});
