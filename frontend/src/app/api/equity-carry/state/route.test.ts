import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import type {Address, Hex} from "viem";

const VAULT: Address = "0x95401dc811bb5740090279Ba06cfA8fcF6113778";
const VAULT_FRSPY: Address = "0xFa45Fe8b5461e62EcBA976732C1Fa0de5308465c";
const USDC: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const ORACLE: Address = "0x3333333333333333333333333333333333333333";
const ROUTER: Address = "0x4444444444444444444444444444444444444444";
const COMPLIANCE: Address = "0x5555555555555555555555555555555555555555";
const ESCROW: Address = "0x6666666666666666666666666666666666666666";
const MORPHO: Address = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
const ACCOUNT: Address = "0x1111111111111111111111111111111111111111";
const MARKET_ID: Hex = `0x${"ab".repeat(32)}`;
const OPERATOR_ROLE: Hex = `0x${"cd".repeat(32)}`;
const ORDER_ID: Hex = `0x${"ef".repeat(32)}`;
const ZERO_BYTES32: Hex = `0x${"00".repeat(32)}`;

const mocks = vi.hoisted(() => ({
  originAllowed: true,
  rateLimited: null as Response | null,
  rpcUrl: "https://rpc.example.invalid" as string | null,
  fallbackRpcUrl: null as string | null,
  getChainId: vi.fn<() => Promise<number>>(),
  getBlock: vi.fn<() => Promise<{number: bigint | null; timestamp: bigint}>>(),
  multicall: vi.fn(),
  getStorageAt: vi.fn(),
  liveYieldNetApyPct: 15.29 as number | null,
  liveYieldDelayMs: 0,
}));

vi.mock("@/lib/chain", () => ({
  EXPECTED_CHAIN: {id: 1, name: "Ethereum"},
}));

vi.mock("@/lib/baseFeatures.server", () => ({
  checkBridgeRouteRateLimit: () => mocks.rateLimited,
}));

vi.mock("@/lib/liveYield.server", () => ({
  serveLiveVaultYield: async () => {
    if (mocks.liveYieldDelayMs > 0) {
      await new Promise((r) => setTimeout(r, mocks.liveYieldDelayMs));
    }
    return {
      answer: {
        ok: mocks.liveYieldNetApyPct !== null,
        netApyBps: mocks.liveYieldNetApyPct !== null ? Math.round(mocks.liveYieldNetApyPct * 100) : null,
      },
    };
  },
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
      getBlock: () => mocks.getBlock(),
      multicall: (args: unknown) => mocks.multicall(args),
      getStorageAt: (args: unknown) => mocks.getStorageAt(args),
    }),
  };
});

import {resetEcvRpcStateForTests} from "@/lib/ecvRpc.server";
import {DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT} from "./route";

const ok = <T,>(result: T) => ({status: "success" as const, result});

const INACTIVE_ORDER = [
  false,
  false,
  false,
  0,
  0,
  0,
  0,
  ZERO_BYTES32,
  ZERO_BYTES32,
  0n,
  0n,
  0n,
] as const;

const DEFAULT_COW_TAIL = [ok(INACTIVE_ORDER), ok([0n, 0n] as const), ok(false)] as const;

const DEFAULT_MORPHO_TAIL = [
  ok({supplyShares: 0n, borrowShares: 60_000_000_000n, collateral: 95_000n * 10n ** 18n}),
  ok({
    totalSupplyAssets: 200_000_000_000n,
    totalSupplyShares: 200_000_000_000n,
    totalBorrowAssets: 120_000_000_000n,
    totalBorrowShares: 120_000_000_000n,
    lastUpdate: 1_765_800_400n,
    fee: 0n,
  }),
] as const;

function makeBatch1(
  escrow: Address = ESCROW,
  symbol = "frQQQ",
  extraHookEntries: ReadonlyArray<{status: "success"; result: unknown} | {status: "failure"; error: Error}> = [],
  feeCfg: readonly [number, number, number, bigint] = [50, 500, 0, 1_765_800_000n],
  blockNumber = 26_643_000n,
) {
  return [
    ok(symbol), // 0 symbol
    ok(USDC), // 1 usdc
    ok(ORACLE), // 2 oracle
    ok(ROUTER), // 3 router
    ok(100_000n * 10n ** 18n), // 4 totalSupply
    ok(100_000_000_000n), // 5 activeNavUsdc
    ok([160_000_000_000n, 60_000_000_000n] as const), // 6 activeGrossAndDebtUsdc
    ok(2_000_000_000n), // 7 activeIdleUsdc
    ok(10n ** 18n), // 8 navPerShareWad
    ok(10n ** 18n), // 9 highWaterMarkWad
    ok(10_000_000_000_000n), // 10 tvlCapUsdc
    ok(false), // 11 depositsPaused
    ok([6500, 7500, 7800, 8200, 200, 100, 1000] as const), // 12 riskConfig
    ok(2n), // 13 currentDepositEpoch
    ok(2n), // 14 currentRedeemEpoch
    ok(OPERATOR_ROLE), // 15 OPERATOR_ROLE
    ok([95_000n * 10n ** 18n, 0n, 0n, 100n * 10n ** 18n] as const), // 16 trackedPositions
    ok(true), // 17 allowlistEnabled
    ok(COMPLIANCE), // 18 compliance
    ok(escrow), // 19 cowOrderEscrow
    ok(MORPHO), // 20 morpho
    ok(MARKET_ID), // 21 morphoMarketId
    ok(feeCfg), // 22 feeConfig
    ok(blockNumber), // 23 Multicall3.getBlockNumber()
    ok(1_765_800_500n), // 24 Multicall3.getCurrentBlockTimestamp()
    ...extraHookEntries,
  ];
}

function makeBatch2(
  cowEntries: ReadonlyArray<{status: "success"; result: unknown} | {status: "failure"; error: Error}> = DEFAULT_COW_TAIL,
  morphoEntries: ReadonlyArray<{status: "success"; result: unknown} | {status: "failure"; error: Error}> = DEFAULT_MORPHO_TAIL,
) {
  return [
    ok(18), // 0 targetDecimals
    ok([100_000_000_000n, 60_000_000_000n, 6000n, 520n] as const), // 1 morphoPositionHealth
    ok(600n * 10n ** 18n), // 2 targetPriceWad
    ok(true), // 3 isCreditExitHealthy
    ok({totalAssetsUsdc: 25_000_000_000n, status: 0}), // 4 depositEpoch
    ok({status: 0, totalShares: 0n}), // 5 redeemEpoch
    ok(2n), // 6 susdfrRouteCount
    ok(1n), // 7 targetRouteCount
    ok([0n, ROUTER, 16_500_000_000_000_000_000n, 1n] as const), // 8 quoteBestTargetBuy
    ok([0n, ROUTER, 9_500_000_000_000_000_000_000n, 2n] as const), // 9 quoteBestSUSDfrBuy
    ok(9_520_000_000_000_000_000_000n), // 10 usdcToSusdfrMin
    ok(100_000_000_000n), // 11 susdfrToUsdc
    ok(1_050_000_000_000_000_000n), // 12 susdfrExitPriceWad
    ok(true), // 13 compliance.isAllowed(vault)
    ok(false), // 14 compliance.isJurisdictionBlocked(vault)
    ...cowEntries,
    ...morphoEntries,
  ];
}

describe("GET /api/equity-carry/state", () => {
  const savedEnabled = process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED;
  const savedVault = process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS;
  const savedFrqqq = process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS;
  const savedFrspy = process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS;
  const savedRpcUpstream = process.env.RPC_PROXY_UPSTREAM_URL;
  const savedRpcFallback = process.env.RPC_PROXY_FALLBACK_URL;

  beforeEach(() => {
    resetEcvRpcStateForTests();
    process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED = "true";
    process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS = VAULT;
    delete process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS;
    delete process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS;
    process.env.RPC_PROXY_UPSTREAM_URL = "https://rpc.example.invalid";
    delete process.env.RPC_PROXY_FALLBACK_URL;
    mocks.originAllowed = true;
    mocks.rateLimited = null;
    mocks.rpcUrl = "https://rpc.example.invalid";
    mocks.fallbackRpcUrl = null;
    mocks.liveYieldNetApyPct = 15.29;
    mocks.liveYieldDelayMs = 0;
    mocks.getChainId.mockReset().mockResolvedValue(1);
    mocks.getBlock.mockReset().mockResolvedValue({number: 26_643_000n, timestamp: 1_765_800_500n});
    mocks.multicall.mockReset();
    mocks.getStorageAt.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (savedEnabled === undefined) delete process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED;
    else process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED = savedEnabled;
    if (savedVault === undefined) delete process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS;
    else process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS = savedVault;
    if (savedFrqqq === undefined) delete process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS;
    else process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS = savedFrqqq;
    if (savedFrspy === undefined) delete process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS;
    else process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS = savedFrspy;
    if (savedRpcUpstream === undefined) delete process.env.RPC_PROXY_UPSTREAM_URL;
    else process.env.RPC_PROXY_UPSTREAM_URL = savedRpcUpstream;
    if (savedRpcFallback === undefined) delete process.env.RPC_PROXY_FALLBACK_URL;
    else process.env.RPC_PROXY_FALLBACK_URL = savedRpcFallback;
  });

  it("returns 404 when feature flag is disabled and 403 when origin is disallowed", async () => {
    process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED = "false";
    const r404 = await GET(new Request("https://forestroadvault.com/api/equity-carry/state"));
    expect(r404.status).toBe(404);
    expect(r404.headers.get("cache-control")).toBe("no-store");

    process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED = "true";
    mocks.originAllowed = false;
    const r403 = await GET(new Request("https://forestroadvault.com/api/equity-carry/state"));
    expect(r403.status).toBe(403);
    expect(r403.headers.get("cache-control")).toBe("no-store");
  });

  it("returns 400 on malformed account or out-of-range query params", async () => {
    const rAcct = await GET(new Request("https://forestroadvault.com/api/equity-carry/state?account=not-an-address"));
    expect(rAcct.status).toBe(400);
    expect(await rAcct.json()).toEqual({error: "invalid_account"});

    const rParam = await GET(new Request("https://forestroadvault.com/api/equity-carry/state?quoteTargetUsdc=0"));
    expect(rParam.status).toBe(400);
    expect(await rParam.json()).toEqual({error: "invalid_query_param"});
  });

  it("returns full pinned-block snapshot in 2 RTTs (0 Batch 3, 0 getBlock), including blockTimestamp, Morpho, and CoW escrow state", async () => {
    mocks.multicall
      .mockResolvedValueOnce(makeBatch1())
      .mockResolvedValueOnce(
        makeBatch2([
          ok([
            true,
            true,
            true,
            4,
            1_765_800_000,
            900,
            1_765_803_600,
            ORDER_ID,
            ZERO_BYTES32,
            25_000_000_000n,
            40n * 10n ** 18n,
            100_000_000_000n,
          ] as const), // activeOrder
          ok([50_000_000_000n, 100_000_000_000n] as const), // activeFilledSellAmount
          ok(false), // hasPendingCleanup
        ]),
      )
      .mockResolvedValueOnce([
        ok(50_000_000_000n), // userUsdcBalance
        ok(10_000_000_000n), // userUsdcAllowance
        ok(5_000n * 10n ** 18n), // userShareBalance
        ok(true), // isDepositorAllowed
        ok(false), // hasRole(OPERATOR_ROLE)
        ok(0n), // pendingDepositRequest
        ok(false), // isJurisdictionBlocked
        ok(250n * 10n ** 18n), // pendingRedeemRequest
        ok(0n), // claimableDepositShares(1)
        ok(0n), // claimableRedeemUsdc(1)
        ok(0n), // claimableRedeemShares(1)
      ]);

    const res = await GET(new Request(`https://forestroadvault.com/api/equity-carry/state?account=${ACCOUNT}`));
    expect(res.status).toBe(200);
    expect(mocks.getBlock).not.toHaveBeenCalled();
    expect(mocks.multicall).toHaveBeenCalledTimes(3); // Batch 1 + parallel (Batch 2 + userBatch); 0 Batch 3!
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.symbol).toBe("frQQQ");
    expect(body.susdfrNetApyBps).toBe(1529);
    expect(body.userPendingRedeemShares).toBe((250n * 10n ** 18n).toString());
    expect(body.blockTimestamp).toBe("1765800500");
    expect(body.maxOpenBorrowRateBps).toBe(1000);
    expect(body.availableMorphoUsdc).toBe("80000000000");
    expect(body.cowOrderEscrow).toBe(ESCROW);
    expect(body.cowOrderActive).toBe(true);
    expect(body.cowOrderStatus).toBe("active");
    expect(body.cowOrderIsBuy).toBe(true);
    expect(body.cowOrderIsTwap).toBe(true);
    expect(body.cowOrderNumParts).toBe(4);
    expect(body.cowOrderValidTo).toBe("1765803600");
    expect(body.cowOrderFilledSell).toBe("50000000000");
    expect(body.cowOrderTotalSell).toBe("100000000000");
    expect(body.userDepositEligible).toBe(true);
  });

  it("reports tri-state cowOrderStatus='unknown' when activeOrder RPC read fails (CRV-ECV-COW-09)", async () => {
    mocks.multicall
      .mockResolvedValueOnce(makeBatch1())
      .mockResolvedValueOnce(
        makeBatch2([
          {status: "failure", error: new Error("escrow_rpc_timeout")},
          {status: "failure", error: new Error("escrow_rpc_timeout")},
          {status: "failure", error: new Error("escrow_rpc_timeout")},
        ]),
      );
    const res = await GET(new Request("https://forestroadvault.com/api/equity-carry/state"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.cowOrderStatus).toBe("unknown");
    expect(body.cowOrderActive).toBe(false);
    expect(body.cowPendingCleanup).toBe(false);
    expect(body.cowOrderFilledSell).toBeNull();
  });

  it("returns cowOrderFilledSell=null when activeOrder succeeds but activeFilledSellAmount fails (CRV-ECV-COW-FC1-08)", async () => {
    mocks.multicall
      .mockResolvedValueOnce(makeBatch1())
      .mockResolvedValueOnce(
        makeBatch2([
          ok([
            true,
            true,
            true,
            4,
            1_765_800_000,
            900,
            1_765_803_600,
            ORDER_ID,
            ZERO_BYTES32,
            25_000_000_000n,
            40n * 10n ** 18n,
            100_000_000_000n,
          ] as const),
          {status: "failure", error: new Error("filled_subcall_failed")},
          ok(false),
        ]),
      );
    const res = await GET(new Request("https://forestroadvault.com/api/equity-carry/state"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.cowOrderStatus).toBe("active");
    expect(body.cowOrderActive).toBe(true);
    expect(body.cowPendingCleanup).toBe(false);
    expect(body.cowOrderFilledSell).toBeNull();
    expect(body.cowOrderTotalSell).toBe("100000000000");
  });

  it("reports cowPendingCleanup=true and fails closed to cowOrderStatus='unknown' if hasPendingCleanup subcall fails (CRV-ECV-COW-FC2-07)", async () => {
    // 1. hasPendingCleanup() == true surfaces cowPendingCleanup=true even when activeOrder.active == false
    mocks.multicall
      .mockResolvedValueOnce(makeBatch1())
      .mockResolvedValueOnce(makeBatch2([ok(INACTIVE_ORDER), ok([0n, 0n] as const), ok(true)]));
    const res1 = await GET(new Request("https://forestroadvault.com/api/equity-carry/state?fresh=1"));
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as Record<string, unknown>;
    expect(body1.cowOrderStatus).toBe("idle");
    expect(body1.cowOrderActive).toBe(false);
    expect(body1.cowPendingCleanup).toBe(true);

    // 2. hasPendingCleanup() subcall failure degrades cowOrderStatus to "unknown" fail-closed
    mocks.multicall
      .mockResolvedValueOnce(makeBatch1())
      .mockResolvedValueOnce(
        makeBatch2([
          ok(INACTIVE_ORDER),
          ok([0n, 0n] as const),
          {status: "failure", error: new Error("pending_cleanup_subcall_failed")},
        ]),
      );
    const res2 = await GET(new Request("https://forestroadvault.com/api/equity-carry/state?fresh=1"));
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as Record<string, unknown>;
    expect(body2.cowOrderStatus).toBe("unknown");
    expect(body2.cowPendingCleanup).toBe(false);
  });

  it("supports allowlisted ?vault=frSPY routing, reads live deposit minimums & Batch 1 feeConfig, and rejects unconfigured vaults", async () => {
    process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS = VAULT;
    process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS = VAULT_FRSPY;

    const rInvalid = await GET(
      new Request("https://forestroadvault.com/api/equity-carry/state?vault=0xdead000000000000000000000000000000000000"),
    );
    expect(rInvalid.status).toBe(400);
    expect(await rInvalid.json()).toEqual({error: "invalid_vault"});
    expect(rInvalid.headers.get("cache-control")).toBe("no-store");

    mocks.multicall
      .mockResolvedValueOnce(makeBatch1(ESCROW, "frSPY", [], [35, 750, 0, 1_765_800_000n]))
      .mockResolvedValueOnce(makeBatch2());
    mocks.getStorageAt
      .mockResolvedValueOnce("0x000000000000000000000000000000000000000000000000000000000ee6b280") // 250_000_000 ($250)
      .mockResolvedValueOnce("0x0000000000000000000000000000000000000000000000000000000077359400"); // 2_000_000_000 ($2,000)

    const res = await GET(new Request("https://forestroadvault.com/api/equity-carry/state?vault=frSPY"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.vaultAddress).toBe(VAULT_FRSPY);
    expect(body.symbol).toBe("frSPY");
    expect(body.minDepositUsdc).toBe("250000000");
    expect(body.minFirstDepositUsdc).toBe("2000000000");
    expect(body.managementFeeBps).toBe(35);
    expect(body.performanceFeeBps).toBe(750);
    expect(mocks.getStorageAt).toHaveBeenCalledTimes(2); // feeConfig read in Batch 1, only 2 storage slots read!
    const firstCall = mocks.multicall.mock.calls[0]?.[0] as {contracts: Array<{address: Address}>};
    expect(firstCall.contracts[0]?.address).toBe(VAULT_FRSPY);

    // Anonymous default repeat request hits 4s LRU micro-cache without extra RPC calls (BE-O2)
    const callsBeforeCacheHit = mocks.multicall.mock.calls.length;
    const resCached = await GET(new Request("https://forestroadvault.com/api/equity-carry/state?vault=frSPY"));
    expect(resCached.status).toBe(200);
    expect(mocks.multicall.mock.calls.length).toBe(callsBeforeCacheHit);
    expect(await resCached.json()).toEqual(body);

    // Explicit ?fresh=1 bypasses the anonymous micro-cache
    mocks.multicall
      .mockResolvedValueOnce(makeBatch1(ESCROW, "frSPY", [], [35, 750, 0, 1_765_800_000n], 26_643_001n))
      .mockResolvedValueOnce(makeBatch2());
    const resFresh = await GET(new Request("https://forestroadvault.com/api/equity-carry/state?vault=frSPY&fresh=1"));
    expect(resFresh.status).toBe(200);
    expect(mocks.multicall.mock.calls.length).toBe(callsBeforeCacheHit + 2);
  });

  it("returns fixed 502 error without leaking upstream RPC URLs when multicall throws", async () => {
    mocks.multicall.mockRejectedValueOnce(new Error("https://eth-mainnet.rpc.example.invalid/v2/secret-key-99999 timeout"));
    const res = await GET(new Request("https://forestroadvault.com/api/equity-carry/state"));
    expect(res.status).toBe(502);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(text).toBe('{"error":"vault_read_failed"}');
    expect(text).not.toContain("secret-key");
  });

  it("refuses non-GET methods with 405, fails fast with 502 on user-balance read failure before Morpho batch, and fails over to backup RPC", async () => {
    for (const handler of [POST, PUT, PATCH, DELETE, OPTIONS, HEAD]) {
      const res = handler();
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }

    // Core user balance OR pendingRedeemRequest subcall failure MUST return 502 immediately without running Morpho batch or fallback
    process.env.RPC_PROXY_FALLBACK_URL = "https://fallback-rpc.example.invalid";
    mocks.multicall
      .mockResolvedValueOnce(makeBatch1())
      .mockResolvedValueOnce(makeBatch2())
      .mockResolvedValueOnce([
        ok(0n),
        ok(0n),
        ok(0n),
        ok(true),
        ok(false),
        ok(0n),
        ok(false),
        {status: "failure", error: new Error("pending_redeem_revert")},
        ok(0n),
        ok(0n),
        ok(0n),
      ]);
    const callsBeforeFail = mocks.multicall.mock.calls.length;
    const rFail = await GET(new Request(`https://forestroadvault.com/api/equity-carry/state?account=${ACCOUNT}`));
    expect(rFail.status).toBe(502);
    expect(await rFail.json()).toEqual({error: "vault_read_failed"});
    // Exactly 3 multicalls (batch1, batch2, userBatch): failed fast before Morpho batch and did NOT retry on fallback
    expect(mocks.multicall.mock.calls.length).toBe(callsBeforeFail + 3);

    // Failover to distinct-origin fallback RPC succeeds when primary batch1 throws
    mocks.multicall
      .mockRejectedValueOnce(new Error("primary rpc 503"))
      .mockResolvedValueOnce(makeBatch1())
      .mockResolvedValueOnce(makeBatch2());
    const rFallback = await GET(new Request("https://forestroadvault.com/api/equity-carry/state?fresh=1"));
    expect(rFallback.status).toBe(200);

    // Outer HTTP transport error swallowed inside multicall({allowFailure: true}) (even partial chunk) MUST trigger fallback RPC failover
    const httpTransportErr = Object.assign(new Error("HTTP request failed (503)"), {
      name: "HttpRequestError",
      status: 503,
    });
    const partialTransportBatch1 = makeBatch1();
    partialTransportBatch1[19] = {status: "failure" as const, error: httpTransportErr} as never;
    const multicallsBeforeTransportFailover = mocks.multicall.mock.calls.length;
    mocks.multicall
      .mockResolvedValueOnce(partialTransportBatch1)
      .mockResolvedValueOnce(makeBatch1())
      .mockResolvedValueOnce(makeBatch2());
    const rTransportFallback = await GET(new Request("https://forestroadvault.com/api/equity-carry/state?fresh=1"));
    expect(rTransportFallback.status).toBe(200);
    expect(mocks.multicall.mock.calls.length).toBe(multicallsBeforeTransportFailover + 3);
  });

  it("includes live Track 1 Discount Hook telemetry in Batch 1 and router allowances for canonical mainnet frQQQ, and respects kill-switch", async () => {
    const MAINNET_FRQQQ: Address = "0x2d77c32144B60Dc816aD8630211a7ed0646F116a";
    const FRQQQ_HOOK: Address = "0xD5cefA8ac1EC3E52c001D6E8AE4b7370c7442888";
    const DISCOUNT_ROUTER: Address = "0x37C4459636a9AaF4Fa82c44Aa01F661dD09A22ae";
    process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS = MAINNET_FRQQQ;
    delete process.env.NEXT_PUBLIC_EQUITY_CARRY_DISCOUNT_HOOK_ENABLED;

    mocks.multicall
      .mockResolvedValueOnce(
        makeBatch1(ESCROW, "frQQQ", [
          ok({
            sellDiscountBps: 500,
            resaleSpreadBps: -150,
            resaleEnabled: true,
            paused: false,
            maxPrimaryFeedAge: 90_000n,
            mgmtFeeHaircutBps: 15,
            vaultPerfFeeBps: 500,
            dailyUsdcOutflowCap: 50_000_000_000n,
            maxSingleSwapUsdc: 50_000_000_000n,
            currentWindowOutflowUsdc: 0n,
            remainingDailyOutflowUsdc: 50_000_000_000n,
            totalUsdcOutflowLifetime: 0n,
            totalUsdcResaleInflowLifetime: 0n,
          }),
          ok([25_000_000_000n, 125n * 10n ** 18n] as const),
          ok(true),
        ]),
      )
      .mockResolvedValueOnce(makeBatch2())
      .mockResolvedValueOnce([
        ok(50_000_000_000n), // userUsdcBalance
        ok(10_000_000_000n), // userUsdcAllowance
        ok(5_000n * 10n ** 18n), // userShareBalance
        ok(true), // isDepositorAllowed
        ok(false), // hasRole
        ok(0n), // pendingDeposit
        ok(false), // isJurisdictionBlocked
        ok(0n), // pendingRedeem
        ok(0n), // claimableDeposit(1)
        ok(0n), // claimableRedeemUsdc(1)
        ok(0n), // claimableRedeemShares(1)
        ok(15_000_000_000n), // userUsdcDiscountAllowance
        ok(300n * 10n ** 18n), // userShareDiscountAllowance
      ]);

    const res = await GET(new Request(`https://forestroadvault.com/api/equity-carry/state?account=${ACCOUNT}`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.userUsdcDiscountAllowance).toBe("15000000000");
    expect(body.userShareDiscountAllowance).toBe((300n * 10n ** 18n).toString());
    expect(body.userJurisdictionBlocked).toBe(false);
    expect(body.discountHook).toEqual({
      hookAddress: FRQQQ_HOOK,
      routerAddress: DISCOUNT_ROUTER,
      authorized: true,
      sellDiscountBps: 500,
      resaleSpreadBps: -150,
      resaleEnabled: true,
      paused: false,
      maxPrimaryFeedAge: "90000",
      mgmtFeeHaircutBps: 15,
      vaultPerfFeeBps: 500,
      dailyUsdcOutflowCap: "50000000000",
      maxSingleSwapUsdc: "50000000000",
      currentWindowOutflowUsdc: "0",
      remainingDailyOutflowUsdc: "50000000000",
      totalUsdcOutflowLifetime: "0",
      totalUsdcResaleInflowLifetime: "0",
      usdcAvailable: "25000000000",
      sharesAvailable: (125n * 10n ** 18n).toString(),
    });

    // Kill-switch disables hook reads and returns discountHook: null (cache key includes hook state)
    process.env.NEXT_PUBLIC_EQUITY_CARRY_DISCOUNT_HOOK_ENABLED = "false";
    mocks.multicall
      .mockResolvedValueOnce(makeBatch1(ESCROW, "frQQQ"))
      .mockResolvedValueOnce(makeBatch2());
    const rOff = await GET(new Request("https://forestroadvault.com/api/equity-carry/state"));
    expect(rOff.status).toBe(200);
    const bodyOff = (await rOff.json()) as Record<string, unknown>;
    expect(bodyOff.discountHook).toBeNull();
    delete process.env.NEXT_PUBLIC_EQUITY_CARRY_DISCOUNT_HOOK_ENABLED;
  });

  it("runs awaitBoundedLiveYield outside RPC failover budget so a stalled liveYield never aborts a 200 read into 502 (BE-M1)", async () => {
    mocks.liveYieldDelayMs = 5_000;
    mocks.multicall
      .mockResolvedValueOnce(makeBatch1())
      .mockResolvedValueOnce(makeBatch2());
    const start = Date.now();
    const res = await GET(new Request("https://forestroadvault.com/api/equity-carry/state?fresh=1"));
    const elapsed = Date.now() - start;
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.susdfrNetApyBps).toBeNull();
    expect(elapsed).toBeLessThan(3_500);
  });
});
