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
}));

vi.mock("@/lib/chain", () => ({
  EXPECTED_CHAIN: {id: 1, name: "Ethereum"},
}));

vi.mock("@/lib/baseFeatures.server", () => ({
  checkBridgeRouteRateLimit: () => mocks.rateLimited,
}));

vi.mock("@/lib/liveYield.server", () => ({
  serveLiveVaultYield: async () => ({
    answer: {
      ok: mocks.liveYieldNetApyPct !== null,
      netApyBps: mocks.liveYieldNetApyPct !== null ? Math.round(mocks.liveYieldNetApyPct * 100) : null,
    },
  }),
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

function makeBatch1(escrow: Address = ESCROW, symbol = "frQQQ") {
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
  ];
}

function makeBatch2() {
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
    ok(MORPHO), // 13 morpho
    ok(MARKET_ID), // 14 morphoMarketId
    ok(true), // 15 compliance.isAllowed(vault)
    ok(false), // 16 compliance.isJurisdictionBlocked(vault)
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

  it("returns full pinned-block snapshot including blockTimestamp and CoW escrow active/filled/validTo state", async () => {
    mocks.multicall
      .mockResolvedValueOnce(makeBatch1())
      .mockResolvedValueOnce(makeBatch2())
      .mockResolvedValueOnce([
        ok({supplyShares: 0n, borrowShares: 60_000_000_000n, collateral: 95_000n * 10n ** 18n}), // position
        ok({
          totalSupplyAssets: 200_000_000_000n,
          totalSupplyShares: 200_000_000_000n,
          totalBorrowAssets: 120_000_000_000n,
          totalBorrowShares: 120_000_000_000n,
          lastUpdate: 1_765_800_400n,
          fee: 0n,
        }), // market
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
      ])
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
      .mockResolvedValueOnce(makeBatch2())
      .mockResolvedValueOnce([
        ok({supplyShares: 0n, borrowShares: 60_000_000_000n, collateral: 95_000n * 10n ** 18n}),
        ok({
          totalSupplyAssets: 200_000_000_000n,
          totalSupplyShares: 200_000_000_000n,
          totalBorrowAssets: 120_000_000_000n,
          totalBorrowShares: 120_000_000_000n,
          lastUpdate: 1_765_800_400n,
          fee: 0n,
        }),
        {status: "failure", error: new Error("escrow_rpc_timeout")},
        {status: "failure", error: new Error("escrow_rpc_timeout")},
        {status: "failure", error: new Error("escrow_rpc_timeout")},
      ]);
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
      .mockResolvedValueOnce(makeBatch2())
      .mockResolvedValueOnce([
        ok({supplyShares: 0n, borrowShares: 60_000_000_000n, collateral: 95_000n * 10n ** 18n}),
        ok({
          totalSupplyAssets: 200_000_000_000n,
          totalSupplyShares: 200_000_000_000n,
          totalBorrowAssets: 120_000_000_000n,
          totalBorrowShares: 120_000_000_000n,
          lastUpdate: 1_765_800_400n,
          fee: 0n,
        }),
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
      ]);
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
    const inactiveOrder = [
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

    // 1. hasPendingCleanup() == true surfaces cowPendingCleanup=true even when activeOrder.active == false
    mocks.multicall
      .mockResolvedValueOnce(makeBatch1())
      .mockResolvedValueOnce(makeBatch2())
      .mockResolvedValueOnce([
        ok({supplyShares: 0n, borrowShares: 60_000_000_000n, collateral: 95_000n * 10n ** 18n}),
        ok({
          totalSupplyAssets: 200_000_000_000n,
          totalSupplyShares: 200_000_000_000n,
          totalBorrowAssets: 120_000_000_000n,
          totalBorrowShares: 120_000_000_000n,
          lastUpdate: 1_765_800_400n,
          fee: 0n,
        }),
        ok(inactiveOrder),
        ok([0n, 0n] as const),
        ok(true),
      ]);
    const res1 = await GET(new Request("https://forestroadvault.com/api/equity-carry/state"));
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as Record<string, unknown>;
    expect(body1.cowOrderStatus).toBe("idle");
    expect(body1.cowOrderActive).toBe(false);
    expect(body1.cowPendingCleanup).toBe(true);

    // 2. hasPendingCleanup() subcall failure degrades cowOrderStatus to "unknown" fail-closed
    mocks.multicall
      .mockResolvedValueOnce(makeBatch1())
      .mockResolvedValueOnce(makeBatch2())
      .mockResolvedValueOnce([
        ok({supplyShares: 0n, borrowShares: 60_000_000_000n, collateral: 95_000n * 10n ** 18n}),
        ok({
          totalSupplyAssets: 200_000_000_000n,
          totalSupplyShares: 200_000_000_000n,
          totalBorrowAssets: 120_000_000_000n,
          totalBorrowShares: 120_000_000_000n,
          lastUpdate: 1_765_800_400n,
          fee: 0n,
        }),
        ok(inactiveOrder),
        ok([0n, 0n] as const),
        {status: "failure", error: new Error("pending_cleanup_subcall_failed")},
      ]);
    const res2 = await GET(new Request("https://forestroadvault.com/api/equity-carry/state"));
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as Record<string, unknown>;
    expect(body2.cowOrderStatus).toBe("unknown");
    expect(body2.cowPendingCleanup).toBe(false);
  });

  it("supports allowlisted ?vault=frSPY routing, reads live deposit minimums, and rejects unconfigured vaults", async () => {
    process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS = VAULT;
    process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS = VAULT_FRSPY;

    const rInvalid = await GET(
      new Request("https://forestroadvault.com/api/equity-carry/state?vault=0xdead000000000000000000000000000000000000"),
    );
    expect(rInvalid.status).toBe(400);
    expect(await rInvalid.json()).toEqual({error: "invalid_vault"});
    expect(rInvalid.headers.get("cache-control")).toBe("no-store");

    mocks.multicall
      .mockResolvedValueOnce(makeBatch1(ESCROW, "frSPY"))
      .mockResolvedValueOnce(makeBatch2())
      .mockResolvedValueOnce([
        ok({supplyShares: 0n, borrowShares: 0n, collateral: 0n}),
        ok({
          totalSupplyAssets: 200_000_000_000n,
          totalSupplyShares: 200_000_000_000n,
          totalBorrowAssets: 120_000_000_000n,
          totalBorrowShares: 120_000_000_000n,
          lastUpdate: 1_765_800_400n,
          fee: 0n,
        }),
        ok([false, false, false, 0, 0, 0, 0, ZERO_BYTES32, ZERO_BYTES32, 0n, 0n, 0n] as const),
        ok([0n, 0n] as const),
        ok(false),
      ]);
    mocks.getStorageAt
      .mockResolvedValueOnce("0x000000000000000000000000000000000000000000000000000000000ee6b280") // 250_000_000 ($250)
      .mockResolvedValueOnce("0x0000000000000000000000000000000000000000000000000000000077359400") // 2_000_000_000 ($2,000)
      .mockResolvedValueOnce("0x00000000000000000076a700000001f4003203e8006400c81f401e781d4c1b58"); // mgmt 50, perf 500

    const res = await GET(new Request("https://forestroadvault.com/api/equity-carry/state?vault=frSPY"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.vaultAddress).toBe(VAULT_FRSPY);
    expect(body.symbol).toBe("frSPY");
    expect(body.minDepositUsdc).toBe("250000000");
    expect(body.minFirstDepositUsdc).toBe("2000000000");
    expect(body.managementFeeBps).toBe(50);
    expect(body.performanceFeeBps).toBe(500);
    const firstCall = mocks.multicall.mock.calls[0]?.[0] as {contracts: Array<{address: Address}>};
    expect(firstCall.contracts[0]?.address).toBe(VAULT_FRSPY);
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

  it("refuses non-GET methods with 405, fails closed with 502 on user-balance read failure, and fails over to backup RPC", async () => {
    for (const handler of [POST, PUT, PATCH, DELETE, OPTIONS, HEAD]) {
      const res = handler();
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }

    // Core user balance OR pendingRedeemRequest subcall failure MUST return 502 deterministically without triggering failover
    process.env.RPC_PROXY_FALLBACK_URL = "https://fallback-rpc.example.invalid";
    mocks.multicall
      .mockResolvedValueOnce(makeBatch1())
      .mockResolvedValueOnce(makeBatch2())
      .mockResolvedValueOnce([
        ok({supplyShares: 0n, borrowShares: 0n, collateral: 0n}),
        ok({
          totalSupplyAssets: 200_000_000_000n,
          totalSupplyShares: 200_000_000_000n,
          totalBorrowAssets: 120_000_000_000n,
          totalBorrowShares: 120_000_000_000n,
          lastUpdate: 1_765_800_400n,
          fee: 0n,
        }),
        ok([false, false, false, 0, 0, 0, 0, ZERO_BYTES32, ZERO_BYTES32, 0n, 0n, 0n] as const),
        ok([0n, 0n] as const),
        ok(false),
      ])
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
    const callsBeforeFail = mocks.getBlock.mock.calls.length;
    const rFail = await GET(new Request(`https://forestroadvault.com/api/equity-carry/state?account=${ACCOUNT}`));
    expect(rFail.status).toBe(502);
    expect(await rFail.json()).toEqual({error: "vault_read_failed"});
    // Deterministic subcall revert must NOT retry on fallback
    expect(mocks.getBlock.mock.calls.length).toBe(callsBeforeFail + 1);

    // Failover to distinct-origin fallback RPC succeeds when primary getBlock fails
    mocks.getBlock
      .mockRejectedValueOnce(new Error("primary rpc 503"))
      .mockResolvedValueOnce({number: 26_643_001n, timestamp: 1_765_800_512n});
    mocks.multicall
      .mockResolvedValueOnce(makeBatch1())
      .mockResolvedValueOnce(makeBatch2())
      .mockResolvedValueOnce([
        ok({supplyShares: 0n, borrowShares: 0n, collateral: 0n}),
        ok({
          totalSupplyAssets: 200_000_000_000n,
          totalSupplyShares: 200_000_000_000n,
          totalBorrowAssets: 120_000_000_000n,
          totalBorrowShares: 120_000_000_000n,
          lastUpdate: 1_765_800_400n,
          fee: 0n,
        }),
        ok([false, false, false, 0, 0, 0, 0, ZERO_BYTES32, ZERO_BYTES32, 0n, 0n, 0n] as const),
        ok([0n, 0n] as const),
        ok(false),
      ]);
    const rFallback = await GET(new Request("https://forestroadvault.com/api/equity-carry/state"));
    expect(rFallback.status).toBe(200);
  });
});
