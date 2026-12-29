import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {encodeErrorResult, encodeFunctionResult, parseAbi, type Address, type Hex} from "viem";
import {
  EQUITY_CARRY_DISCOUNT_HOOK_ABI,
  EQUITY_CARRY_DISCOUNT_ROUTER_ABI,
  INT128_MAX,
  MAINNET_ECV_DISCOUNT_ROUTER_ADDRESS,
  MAINNET_FRQQQ_DISCOUNT_HOOK_ADDRESS,
  MAINNET_FRQQQ_VAULT_ADDRESS,
  MAINNET_FRSPY_DISCOUNT_HOOK_ADDRESS,
  MAINNET_FRSPY_VAULT_ADDRESS,
} from "@/lib/equityCarryVault";

const mocks = vi.hoisted(() => ({
  originAllowed: true,
  rateLimited: null as Response | null,
  getChainId: vi.fn<() => Promise<number>>(),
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
      readContract: (args: unknown) => mocks.readContract(args),
    }),
  };
});

import {resetEcvRpcStateForTests} from "@/lib/ecvRpc.server";
import {DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT} from "./route";

const MULTICALL3_META_ABI = parseAbi([
  "function getBlockNumber() view returns (uint256)",
  "function getCurrentBlockTimestamp() view returns (uint256)",
]);

const DEFAULT_HOOK_CFG = {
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
};

function encodeAggregate3Quote(opts: {
  blockNumber?: bigint;
  blockTimestamp?: bigint;
  cfg?: typeof DEFAULT_HOOK_CFG;
  liquidity?: readonly [bigint, bigint];
  authorized?: boolean;
  quote:
    | {ok: true; side: "sell" | "buy"; amountOut: bigint; navPerShareWad: bigint}
    | {ok: false; returnData: Hex};
}): Array<{success: boolean; returnData: Hex}> {
  const blockNumber = opts.blockNumber ?? 26_731_481n;
  const blockTimestamp = opts.blockTimestamp ?? 1_766_957_000n;
  const cfg = opts.cfg ?? DEFAULT_HOOK_CFG;
  const liquidity = opts.liquidity ?? ([25_000_000_000n, 0n] as const);
  const authorized = opts.authorized ?? true;

  const quoteResult = opts.quote.ok
    ? {
        success: true,
        returnData: encodeFunctionResult({
          abi: EQUITY_CARRY_DISCOUNT_HOOK_ABI,
          functionName: opts.quote.side === "sell" ? "quoteSellShares" : "quoteBuyShares",
          result: [opts.quote.amountOut, opts.quote.navPerShareWad],
        }),
      }
    : {
        success: false,
        returnData: opts.quote.returnData,
      };

  return [
    {
      success: true,
      returnData: encodeFunctionResult({
        abi: MULTICALL3_META_ABI,
        functionName: "getBlockNumber",
        result: blockNumber,
      }),
    },
    {
      success: true,
      returnData: encodeFunctionResult({
        abi: MULTICALL3_META_ABI,
        functionName: "getCurrentBlockTimestamp",
        result: blockTimestamp,
      }),
    },
    {
      success: true,
      returnData: encodeFunctionResult({
        abi: EQUITY_CARRY_DISCOUNT_HOOK_ABI,
        functionName: "config",
        result: cfg,
      }),
    },
    {
      success: true,
      returnData: encodeFunctionResult({
        abi: EQUITY_CARRY_DISCOUNT_HOOK_ABI,
        functionName: "availableLiquidity",
        result: liquidity,
      }),
    },
    {
      success: true,
      returnData: encodeFunctionResult({
        abi: EQUITY_CARRY_DISCOUNT_ROUTER_ABI,
        functionName: "isHookAuthorized",
        result: authorized,
      }),
    },
    quoteResult,
  ];
}

describe("GET /api/equity-carry/discount-quote", () => {
  const savedEnabled = process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED;
  const savedFrqqq = process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS;
  const savedFrspy = process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS;
  const savedDiscountEnabled = process.env.NEXT_PUBLIC_EQUITY_CARRY_DISCOUNT_HOOK_ENABLED;
  const savedRpcUpstream = process.env.RPC_PROXY_UPSTREAM_URL;
  const savedRpcFallback = process.env.RPC_PROXY_FALLBACK_URL;

  beforeEach(() => {
    resetEcvRpcStateForTests();
    process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED = "true";
    process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS = MAINNET_FRQQQ_VAULT_ADDRESS;
    process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS = MAINNET_FRSPY_VAULT_ADDRESS;
    delete process.env.NEXT_PUBLIC_EQUITY_CARRY_DISCOUNT_HOOK_ENABLED;
    process.env.RPC_PROXY_UPSTREAM_URL = "https://rpc.example.invalid";
    delete process.env.RPC_PROXY_FALLBACK_URL;
    mocks.originAllowed = true;
    mocks.rateLimited = null;
    mocks.getChainId.mockReset().mockResolvedValue(1);
    mocks.readContract.mockReset();
  });

  afterEach(() => {
    if (savedEnabled === undefined) delete process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED;
    else process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED = savedEnabled;
    if (savedFrqqq === undefined) delete process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS;
    else process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS = savedFrqqq;
    if (savedFrspy === undefined) delete process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS;
    else process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS = savedFrspy;
    if (savedDiscountEnabled === undefined) delete process.env.NEXT_PUBLIC_EQUITY_CARRY_DISCOUNT_HOOK_ENABLED;
    else process.env.NEXT_PUBLIC_EQUITY_CARRY_DISCOUNT_HOOK_ENABLED = savedDiscountEnabled;
    if (savedRpcUpstream === undefined) delete process.env.RPC_PROXY_UPSTREAM_URL;
    else process.env.RPC_PROXY_UPSTREAM_URL = savedRpcUpstream;
    if (savedRpcFallback === undefined) delete process.env.RPC_PROXY_FALLBACK_URL;
    else process.env.RPC_PROXY_FALLBACK_URL = savedRpcFallback;
  });

  it("refuses non-GET methods with 405 and validates origin, kill-switch, and query params", async () => {
    for (const handler of [POST, PUT, PATCH, DELETE, OPTIONS, HEAD]) {
      const res = handler();
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }

    mocks.originAllowed = false;
    const r403 = await GET(
      new Request("https://forestroadvault.com/api/equity-carry/discount-quote?side=sell&amountIn=1000000000000000000"),
    );
    expect(r403.status).toBe(403);
    mocks.originAllowed = true;

    const rSide = await GET(
      new Request("https://forestroadvault.com/api/equity-carry/discount-quote?side=invalid&amountIn=1000"),
    );
    expect(rSide.status).toBe(400);
    expect(await rSide.json()).toEqual({error: "invalid_side"});

    for (const badAmt of ["", "0", "01", "-5", "1.5", (INT128_MAX + 1n).toString()]) {
      const rAmt = await GET(
        new Request(`https://forestroadvault.com/api/equity-carry/discount-quote?side=sell&amountIn=${badAmt}`),
      );
      expect(rAmt.status).toBe(400);
      expect(await rAmt.json()).toEqual({error: "invalid_amount"});
    }

    process.env.NEXT_PUBLIC_EQUITY_CARRY_DISCOUNT_HOOK_ENABLED = "false";
    const r404 = await GET(
      new Request("https://forestroadvault.com/api/equity-carry/discount-quote?side=sell&amountIn=1000000000000000000"),
    );
    expect(r404.status).toBe(404);
    expect(await r404.json()).toEqual({error: "discount_hook_unavailable"});
  });

  it("quotes live Instant Exit and Discount Buy in a single atomic aggregate3 call, caches briefly, and honors ?fresh=1", async () => {
    // 100 frQQQ (100e18) -> $94.717571 USDC at conservative NAV $0.997027
    mocks.readContract.mockResolvedValueOnce(
      encodeAggregate3Quote({
        quote: {ok: true, side: "sell", amountOut: 94_717_571n, navPerShareWad: 997_027_063_000_000_000n},
      }),
    );

    const sellUrl = `https://forestroadvault.com/api/equity-carry/discount-quote?vault=frQQQ&side=sell&amountIn=${(100n * 10n ** 18n).toString()}`;
    const resSell = await GET(new Request(sellUrl));
    expect(resSell.status).toBe(200);
    expect(resSell.headers.get("cache-control")).toBe("no-store");
    expect(mocks.readContract).toHaveBeenCalledTimes(1);
    const sellBody = (await resSell.json()) as Record<string, unknown>;
    expect(sellBody.hookAddress).toBe(MAINNET_FRQQQ_DISCOUNT_HOOK_ADDRESS);
    expect(sellBody.routerAddress).toBe(MAINNET_ECV_DISCOUNT_ROUTER_ADDRESS);
    expect(sellBody.blockNumber).toBe("26731481");
    expect(sellBody.blockTimestamp).toBe("1766957000");
    expect(sellBody.executable).toBe(true);
    expect(sellBody.amountOut).toBe("94717571");
    expect(sellBody.minAmountOutDefault).toBe("94243983"); // 94_717_571 * 9950 / 10000
    expect(sellBody.impliedPriceWad).toBe("947175710000000000");
    expect(sellBody.navPerShareWad).toBe("997027063000000000");
    expect(sellBody.errorCode).toBeNull();
    expect(sellBody.reason).toBeNull();

    // Identical repeat request within micro-cache TTL reuses cached quote without another RPC call
    const resSellCached = await GET(new Request(sellUrl));
    expect(resSellCached.status).toBe(200);
    expect(mocks.readContract).toHaveBeenCalledTimes(1);
    expect(await resSellCached.json()).toEqual(sellBody);

    // Explicit ?fresh=1 bypasses the micro-cache and queries on-chain fresh
    mocks.readContract.mockResolvedValueOnce(
      encodeAggregate3Quote({
        blockNumber: 26_731_482n,
        blockTimestamp: 1_766_957_012n,
        quote: {ok: true, side: "sell", amountOut: 94_800_000n, navPerShareWad: 997_894_736_000_000_000n},
      }),
    );
    const resSellFresh = await GET(new Request(`${sellUrl}&fresh=1`));
    expect(resSellFresh.status).toBe(200);
    expect(mocks.readContract).toHaveBeenCalledTimes(2);
    expect((await resSellFresh.json()) as Record<string, unknown>).toMatchObject({
      blockNumber: "26731482",
      amountOut: "94800000",
    });

    // $1,000 USDC -> 1,015.2284 frSPY shares at 0.985x NAV ($1.00 NAV)
    const sharesOut = 1_015_228_426_395_939_086_294n;
    mocks.readContract.mockResolvedValueOnce(
      encodeAggregate3Quote({
        liquidity: [25_000_000_000n, 5_000n * 10n ** 18n],
        quote: {ok: true, side: "buy", amountOut: sharesOut, navPerShareWad: 10n ** 18n},
      }),
    );
    const resBuy = await GET(
      new Request("https://forestroadvault.com/api/equity-carry/discount-quote?vault=frSPY&side=buy&amountIn=1000000000"),
    );
    expect(resBuy.status).toBe(200);
    const buyBody = (await resBuy.json()) as Record<string, unknown>;
    expect(buyBody.hookAddress).toBe(MAINNET_FRSPY_DISCOUNT_HOOK_ADDRESS);
    expect(buyBody.executable).toBe(true);
    expect(buyBody.amountOut).toBe(sharesOut.toString());
    const buyCallArg = mocks.readContract.mock.calls[2]?.[0] as {
      functionName: string;
      args: [Array<{target: Address; allowFailure: boolean; callData: Hex}>];
    };
    expect(buyCallArg.functionName).toBe("aggregate3");
    expect(buyCallArg.args[0]).toHaveLength(6);
    expect(buyCallArg.args[0]?.[5]?.target).toBe(MAINNET_FRSPY_DISCOUNT_HOOK_ADDRESS);
  });

  it("decodes circuit-breaker & WrappedError reverts safely, fails over on RPC transport failure, and never leaks URLs", async () => {
    // 1. Typed Solidity revert bytes from Multicall3 aggregate3 subcall
    const staleHex = encodeErrorResult({
      abi: EQUITY_CARRY_DISCOUNT_HOOK_ABI,
      errorName: "DiscountHook_PrimaryFeedStale",
      args: [1_766_800_000n, 1_766_957_000n, 90_000n],
    });
    mocks.readContract.mockResolvedValueOnce(
      encodeAggregate3Quote({
        quote: {ok: false, returnData: staleHex},
      }),
    );
    const rStale = await GET(
      new Request(
        `https://forestroadvault.com/api/equity-carry/discount-quote?vault=frQQQ&side=sell&amountIn=${(10n * 10n ** 18n).toString()}&fresh=1`,
      ),
    );
    expect(rStale.status).toBe(200);
    const staleBody = (await rStale.json()) as Record<string, unknown>;
    expect(staleBody.executable).toBe(false);
    expect(staleBody.errorCode).toBe("DiscountHook_PrimaryFeedStale");
    expect(String(staleBody.reason)).toMatch(/Chainlink 24\/5 equity feed/i);

    // 2. WrappedError around Hook revert decodes recursively to inner error
    const wrappedAbi = parseAbi(["error WrappedError(address target, bytes4 selector, bytes reason, bytes details)"]);
    const wrappedStaleHex = encodeErrorResult({
      abi: wrappedAbi,
      errorName: "WrappedError",
      args: [MAINNET_FRQQQ_DISCOUNT_HOOK_ADDRESS, "0x575e24b4", staleHex, "0x"],
    });
    mocks.readContract.mockResolvedValueOnce(
      encodeAggregate3Quote({
        quote: {ok: false, returnData: wrappedStaleHex},
      }),
    );
    const rWrapped = await GET(
      new Request(
        `https://forestroadvault.com/api/equity-carry/discount-quote?vault=frQQQ&side=sell&amountIn=${(11n * 10n ** 18n).toString()}&fresh=1`,
      ),
    );
    expect(rWrapped.status).toBe(200);
    expect(await rWrapped.json()).toMatchObject({
      executable: false,
      errorCode: "DiscountHook_PrimaryFeedStale",
    });

    // 3. Unknown 4+ byte revert returns safe QUOTE_REVERTED; empty "0x" revert returns uncached 502 (BE-E2)
    mocks.readContract.mockResolvedValueOnce(
      encodeAggregate3Quote({
        quote: {ok: false, returnData: "0xdeadbeef"},
      }),
    );
    const rUnknown = await GET(
      new Request(
        `https://forestroadvault.com/api/equity-carry/discount-quote?vault=frQQQ&side=sell&amountIn=${(12n * 10n ** 18n).toString()}&fresh=1`,
      ),
    );
    expect(rUnknown.status).toBe(200);
    expect(await rUnknown.json()).toMatchObject({executable: false, errorCode: "QUOTE_REVERTED"});

    const emptyRevertUrl = `https://forestroadvault.com/api/equity-carry/discount-quote?vault=frQQQ&side=sell&amountIn=${(13n * 10n ** 18n).toString()}`;
    mocks.readContract
      .mockResolvedValueOnce(encodeAggregate3Quote({quote: {ok: false, returnData: "0x"}}))
      .mockResolvedValueOnce(
        encodeAggregate3Quote({
          quote: {ok: true, side: "sell", amountOut: 12_300_000n, navPerShareWad: 997_027_063_000_000_000n},
        }),
      );
    const rEmptyRevert = await GET(new Request(emptyRevertUrl));
    expect(rEmptyRevert.status).toBe(502);
    expect(await rEmptyRevert.json()).toEqual({error: "quote_failed"});
    // Must NOT be cached: immediate retry succeeds cleanly
    const rAfterEmptyRevert = await GET(new Request(emptyRevertUrl));
    expect(rAfterEmptyRevert.status).toBe(200);
    expect(await rAfterEmptyRevert.json()).toMatchObject({executable: true, amountOut: "12300000"});

    // 4. Outer RPC transport error with secret URL triggers failover to fallback RPC and never leaks URL on total failure
    process.env.RPC_PROXY_FALLBACK_URL = "https://fallback-rpc.example.invalid";
    mocks.readContract
      .mockRejectedValueOnce(new Error("https://eth-mainnet.rpc.example.invalid/v2/SUPER_SECRET_KEY 503"))
      .mockResolvedValueOnce(
        encodeAggregate3Quote({
          quote: {ok: true, side: "sell", amountOut: 9_471_757n, navPerShareWad: 997_027_063_000_000_000n},
        }),
      );
    const rFailover = await GET(
      new Request(
        `https://forestroadvault.com/api/equity-carry/discount-quote?vault=frQQQ&side=sell&amountIn=${(10n * 10n ** 18n).toString()}&fresh=1`,
      ),
    );
    expect(rFailover.status).toBe(200);
    expect(await rFailover.json()).toMatchObject({executable: true, amountOut: "9471757"});

    mocks.readContract
      .mockRejectedValueOnce(new Error("https://eth-mainnet.rpc.example.invalid/v2/SUPER_SECRET_KEY 503"))
      .mockRejectedValueOnce(new Error("https://fallback-rpc.example.invalid/v2/SECOND_SECRET 503"));
    const rAllDown = await GET(
      new Request(
        `https://forestroadvault.com/api/equity-carry/discount-quote?vault=frQQQ&side=sell&amountIn=${(15n * 10n ** 18n).toString()}&fresh=1`,
      ),
    );
    expect(rAllDown.status).toBe(502);
    const allDownText = await rAllDown.text();
    expect(allDownText).toBe('{"error":"quote_failed"}');
    expect(allDownText).not.toContain("SUPER_SECRET_KEY");
    expect(allDownText).not.toContain("SECOND_SECRET");

    // 5. Empty "0x" or truncated aggregate3 returnData returns 502 WITHOUT tripping primary RPC failover/cooldown (B-1)
    const callsBeforeDecodeFail = mocks.readContract.mock.calls.length;
    const validTuple = encodeAggregate3Quote({
      quote: {ok: true, side: "sell", amountOut: 94_717_571n, navPerShareWad: 997_027_063_000_000_000n},
    });
    mocks.readContract.mockResolvedValueOnce([
      validTuple[0]!,
      validTuple[1]!,
      {success: true, returnData: "0x"},
      validTuple[3]!,
      validTuple[4]!,
      validTuple[5]!,
    ]);
    const rEmptyReturn = await GET(
      new Request(
        `https://forestroadvault.com/api/equity-carry/discount-quote?vault=frQQQ&side=sell&amountIn=${(16n * 10n ** 18n).toString()}&fresh=1`,
      ),
    );
    expect(rEmptyReturn.status).toBe(502);
    expect(await rEmptyReturn.json()).toEqual({error: "quote_failed"});
    // Must NOT have retried on fallback RPC!
    expect(mocks.readContract.mock.calls.length).toBe(callsBeforeDecodeFail + 1);

    mocks.readContract.mockResolvedValueOnce([
      validTuple[0]!,
      validTuple[1]!,
      validTuple[2]!,
      validTuple[3]!,
      validTuple[4]!,
      {success: true, returnData: "0x1234"}, // truncated quote return bytes
    ]);
    const rTruncQuote = await GET(
      new Request(
        `https://forestroadvault.com/api/equity-carry/discount-quote?vault=frQQQ&side=sell&amountIn=${(17n * 10n ** 18n).toString()}&fresh=1`,
      ),
    );
    expect(rTruncQuote.status).toBe(502);
    expect(mocks.readContract.mock.calls.length).toBe(callsBeforeDecodeFail + 2);

    // 6. Unauthorized hook on router fails closed even when hook quote succeeds
    mocks.readContract.mockResolvedValueOnce(
      encodeAggregate3Quote({
        authorized: false,
        quote: {ok: true, side: "sell", amountOut: 94_717_571n, navPerShareWad: 997_027_063_000_000_000n},
      }),
    );
    const rUnauth = await GET(
      new Request(
        `https://forestroadvault.com/api/equity-carry/discount-quote?vault=frQQQ&side=sell&amountIn=${(100n * 10n ** 18n).toString()}&fresh=1`,
      ),
    );
    expect(rUnauth.status).toBe(200);
    expect(await rUnauth.json()).toMatchObject({
      executable: false,
      authorized: false,
      amountOut: "0",
      errorCode: "DiscountRouter_UnauthorizedHook",
    });
  });
});
