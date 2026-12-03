import {afterEach, describe, expect, it, vi} from "vitest";
import {concat, getAddress, pad, toHex, zeroHash, type Address, type Hex} from "viem";
import {GET as getBuy, POST as postBuy} from "./buy/route";
import {GET as getRedeem, POST as postRedeem} from "./redeem/route";
import {GET as getRedeemStatus, POST as postRedeemStatus, PUT as putRedeemStatus} from "./redeem/status/route";
import {GET as getMorpho, POST as postMorpho} from "./morpho/route";
import {GET as getRpc, POST as postRpc} from "./rpc/route";
import {BASE_BRIDGE, BASE_MAINNET_PIN, baseRecipientWord} from "@/lib/baseBridge";
import {resetBaseRedeemStatusRateLimits} from "@/lib/baseFeatures.server";
import {baseMorphoMarketId} from "@/lib/baseMorphoMarket";

const A1 = getAddress("0x1000000000000000000000000000000000000001");
const A2 = BASE_MAINNET_PIN.oft;
const A3 = BASE_MAINNET_PIN.buyComposer;
const A4 = BASE_MAINNET_PIN.depositComposer;
const A5 = BASE_MAINNET_PIN.curvePool;
const A6 = BASE_MAINNET_PIN.curveAdapter;
const A7 = BASE_MAINNET_PIN.redeemComposer;
const A8 = getAddress("0x69Ea1f34C145dF1a09A928b9B0dBb40cd67aCe78");
const A9 = getAddress("0xAbDf9914F0Df50829aBDb0704ca99A9413F14044");
const H1 = BASE_MAINNET_PIN.codeHashes.adapter;
const H2 = BASE_MAINNET_PIN.codeHashes.oft;
const H3 = BASE_MAINNET_PIN.codeHashes.buyComposer;
const H4 = BASE_MAINNET_PIN.codeHashes.depositComposer;
const H5 = BASE_MAINNET_PIN.codeHashes.curvePool;
const H6 = BASE_MAINNET_PIN.codeHashes.curveAdapter;
const H7 = BASE_MAINNET_PIN.codeHashes.redeemComposer;
const H8 = "0xe9db7e03bea3ada1a153790c6739ebb2f92e6a5e97e4d19a61b55fa043b0be45" as const;
const H9 = "0x340f13696ffa800f5a38d6476abc613908192ed45e509773e3029f998eecefe7" as const;
const VALID_ATT: Hex = `0x${"bb".repeat(130)}`;

function buildRedeemMessage(composer: Address = A7, mintRecipient: Address = A1): Hex {
  const u32 = (n: number) => toHex(n, {size: 4});
  const u256 = (n: bigint) => pad(toHex(n), {size: 32});
  return concat([
    u32(1), u32(0), u32(6), `0x${"00".repeat(31)}09`,
    baseRecipientWord(BASE_BRIDGE.tokenMessengerV2),
    baseRecipientWord(BASE_BRIDGE.tokenMessengerV2),
    zeroHash, u32(1000), u32(1000), u32(1),
    baseRecipientWord(BASE_BRIDGE.ethereumUsdc),
    baseRecipientWord(mintRecipient),
    u256(1_000_000_000n),
    baseRecipientWord(composer),
    u256(1_000_000n),
    u256(100_000n),
    u256(0n),
  ]);
}

const DEPLOYMENT_JSON = JSON.stringify({
  adapter: BASE_BRIDGE.ethereumShareAdapter, oft: A2, buyComposer: A3, depositComposer: A4, curvePool: A5, curveAdapter: A6,
  usdcIndex: 0, susdfrIndex: 1, stakeRouteId: BASE_MAINNET_PIN.stakeRouteId,
  ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock, baseStartBlock: BASE_MAINNET_PIN.baseStartBlock,
  codeHashes: {adapter: H1, oft: H2, buyComposer: H3, depositComposer: H4, curvePool: H5, curveAdapter: H6},
});
const REDEEM_JSON = JSON.stringify({composer: A7, composerCodeHash: H7, ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock});
const MORPHO_JSON = JSON.stringify({
  susdfr: A2, oracle: A8, oracleCodeHash: H8, rateFeed: A9, rateFeedCodeHash: H9,
  marketId: baseMorphoMarketId({susdfr: A2, oracle: A8}), fromBlock: "25000000",
});

afterEach(() => {
  resetBaseRedeemStatusRateLimits();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const req = (path: string) => new Request(`https://app.example.invalid${path}`);

describe("Base Next.js API routes", () => {
  it("return 503 with no-store headers on every Base route when switches are unset", async () => {
    const rBuy = await getBuy(req("/api/base/buy"));
    expect(rBuy.status).toBe(503);
    expect(rBuy.headers.get("cache-control")).toMatch(/no-store/);

    const rRedeem = await getRedeem(req("/api/base/redeem"));
    expect(rRedeem.status).toBe(503);
    expect(rRedeem.headers.get("cache-control")).toMatch(/no-store/);

    const rStatus = await postRedeemStatus(new Request("https://app.example.invalid/api/base/redeem/status", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({ethTxHash: `0x${"ab".repeat(32)}`}),
    }));
    expect(rStatus.status).toBe(503);

    const rMorpho = await getMorpho(req("/api/base/morpho"));
    expect(rMorpho.status).toBe(503);
  });

  it("return configured bindings without RPC URLs when enabled, handle Iris 404 pending cleanly, and validate Iris payloads", async () => {
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_BASE_BUY", "true");
    vi.stubEnv("BASE_BUY_ENABLED", "true");
    vi.stubEnv("NEXT_PUBLIC_BASE_REDEEM", "true");
    vi.stubEnv("BASE_REDEEM_ENABLED", "true");
    vi.stubEnv("NEXT_PUBLIC_BASE_MORPHO", "true");
    vi.stubEnv("BASE_BUY_DEPLOYMENT_JSON", DEPLOYMENT_JSON);
    vi.stubEnv("BASE_REDEEM_DEPLOYMENT_JSON", REDEEM_JSON);
    vi.stubEnv("BASE_MORPHO_MARKET_JSON", MORPHO_JSON);
    vi.stubEnv("BASE_ETHEREUM_RPC_URL", "https://secret-eth.example.invalid/supersecretkey");
    vi.stubEnv("BASE_RPC_URL", "https://secret-base.example.invalid/supersecretkey");

    const buyBody = await (await getBuy(req("/api/base/buy"))).text();
    expect(buyBody).not.toContain("supersecretkey");
    expect(JSON.parse(buyBody).primaryMintEnabled).toBe(false);

    const redeemBody = await (await getRedeem(req("/api/base/redeem"))).text();
    expect(redeemBody).not.toContain("supersecretkey");
    expect(JSON.parse(redeemBody).redeem.composer).toBe(A7);

    const morphoBody = await (await getMorpho(req("/api/base/morpho"))).text();
    expect(morphoBody).not.toContain("supersecretkey");
    expect(JSON.parse(morphoBody).launch).toEqual({lending: false, borrowing: false});

    // Rejects invalid and zero txHash with 400
    for (const ethTxHash of ["0x1234", zeroHash]) {
      const badReq = await postRedeemStatus(new Request("https://app.example.invalid/api/base/redeem/status", {
        method: "POST",
        headers: {"content-type": "application/json"},
        body: JSON.stringify({ethTxHash}),
      }));
      expect(badReq.status).toBe(400);
    }

    // Default Iris fetch returns {status: "pending"} on HTTP 404 (not 503!).
    const txHash = `0x${"cd".repeat(32)}`;
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("", {status: 404}));
    const pendingStatus = await postRedeemStatus(new Request("https://app.example.invalid/api/base/redeem/status", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({ethTxHash: txHash}),
    }));
    expect(pendingStatus.status).toBe(200);
    expect(await pendingStatus.json()).toEqual({ok: true, iris: {status: "pending"}});

    // Proxies valid 376-byte CCTP V2 composer message + >=130-byte attestation cleanly, checks Base usedNonces, returns 409 on multi-burn, and enforces rate/origin/405 guards
    const msg = buildRedeemMessage(A7, A1);
    const msgTwo = buildRedeemMessage(A7, A2);
    const expectedNonce = `0x${"00".repeat(31)}09`;
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({messages: [{status: "complete", message: msg, attestation: VALID_ATT}]}), {status: 200}),
      )
      .mockResolvedValueOnce(
        // Base RPC chainId verification (`ensureBaseRpcChainId`)
        new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "0x2105"}), {status: 200}),
      )
      .mockResolvedValueOnce(
        // Base MessageTransmitterV2.usedNonces(nonce) -> 1 (already minted on Base)
        new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: `0x${"00".repeat(31)}01`}), {status: 200}),
      );
    const okStatus = await postRedeemStatus(new Request("https://app.example.invalid/api/base/redeem/status", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({ethTxHash: txHash}),
    }));
    expect(okStatus.status).toBe(200);
    expect(await okStatus.json()).toEqual({
      ok: true,
      iris: {
        status: "complete",
        message: msg,
        attestation: VALID_ATT,
        nonce: expectedNonce,
        finalityThresholdExecuted: 1000,
        expirationBlock: "0",
        composer: A7,
        baseMinted: true,
      },
    });

    // Multi-burn without owner returns actionable HTTP 409 (WEB-E04).
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          messages: [
            {status: "complete", message: msg, attestation: VALID_ATT},
            {status: "complete", message: msgTwo, attestation: VALID_ATT},
          ],
        }),
        {status: 200},
      ),
    );
    const ambiguous = await postRedeemStatus(new Request("https://app.example.invalid/api/base/redeem/status", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({ethTxHash: txHash}),
    }));
    expect(ambiguous.status).toBe(409);

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            messages: [
              {status: "complete", message: msg, attestation: VALID_ATT},
              {status: "complete", message: msgTwo, attestation: VALID_ATT},
            ],
          }),
          {status: 200},
        ),
      )
      .mockResolvedValueOnce(
        // Base MessageTransmitterV2.usedNonces(nonce) -> 0 (ready to relay)
        new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: `0x${"00".repeat(32)}`}), {status: 200}),
      );
    const ownerFiltered = await postRedeemStatus(new Request("https://app.example.invalid/api/base/redeem/status", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({ethTxHash: txHash, owner: A2}),
    }));
    expect(ownerFiltered.status).toBe(200);
    expect(await ownerFiltered.json()).toEqual({
      ok: true,
      iris: {
        status: "complete",
        message: msgTwo,
        attestation: VALID_ATT,
        nonce: expectedNonce,
        finalityThresholdExecuted: 1000,
        expirationBlock: "0",
        composer: A7,
        baseMinted: false,
      },
    });

    // WEB-C01 #1: Explicit 405 and cross-origin 403 across all Base routes.
    expect((await getRedeemStatus()).status).toBe(405);
    expect((await putRedeemStatus()).status).toBe(405);
    expect((await postBuy()).status).toBe(405);
    expect((await postRedeem()).status).toBe(405);
    expect((await postMorpho()).status).toBe(405);
    expect((await getRpc()).status).toBe(405);
    expect((await getBuy(new Request("https://app.example.invalid/api/base/buy", {headers: {origin: "https://evil.example.invalid"}}))).status).toBe(403);
    expect((await getRedeem(new Request("https://app.example.invalid/api/base/redeem", {headers: {origin: "https://evil.example.invalid"}}))).status).toBe(403);
    expect((await getMorpho(new Request("https://app.example.invalid/api/base/morpho", {headers: {origin: "https://evil.example.invalid"}}))).status).toBe(403);

    // WEB-A01: /api/base/rpc serves ONLY eth_blockNumber and eth_getBlockByNumber(tag, false), refusing eth_call and cross-origin.
    const rpcCrossOrigin = await postRpc(new Request("https://app.example.invalid/api/base/rpc", {
      method: "POST",
      headers: {"content-type": "application/json", origin: "https://evil.example.invalid"},
      body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: []}),
    }));
    expect(rpcCrossOrigin.status).toBe(403);
    const rpcDenied = await postRpc(new Request("https://app.example.invalid/api/base/rpc", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({jsonrpc: "2.0", id: 2, method: "eth_call", params: []}),
    }));
    expect((await rpcDenied.json()).error.code).toBe(-32601);
    vi.spyOn(globalThis, "fetch")
      // ensureBaseRpcChainId already verified and cached Base mainnet (0x2105) above for this URL
      .mockResolvedValueOnce(
        new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "0x3b31130"}), {status: 200}),
      );
    const rpcOk = await postRpc(new Request("https://app.example.invalid/api/base/rpc", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({jsonrpc: "2.0", id: 3, method: "eth_blockNumber", params: []}),
    }));
    expect(rpcOk.status).toBe(200);
    expect(await rpcOk.json()).toEqual({jsonrpc: "2.0", id: 3, result: "0x3b31130"});

    // WEB-E03: Pausing BASE_REDEEM_ENABLED returns 503 on /api/base/redeem while /api/base/redeem/status stays 200!
    vi.stubEnv("BASE_REDEEM_ENABLED", "false");
    expect((await getRedeem(req("/api/base/redeem"))).status).toBe(503);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("", {status: 404}));
    const trackingStillWorks = await postRedeemStatus(new Request("https://app.example.invalid/api/base/redeem/status", {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({ethTxHash: txHash}),
    }));
    expect(trackingStillWorks.status).toBe(200);
    vi.stubEnv("BASE_REDEEM_ENABLED", "true");

    const foreignOrigin = await postRedeemStatus(new Request("https://app.example.invalid/api/base/redeem/status", {
      method: "POST",
      headers: {"content-type": "application/json", origin: "https://evil.example.invalid"},
      body: JSON.stringify({ethTxHash: txHash}),
    }));
    expect(foreignOrigin.status).toBe(403);

    const crossSite = await postRedeemStatus(new Request("https://app.example.invalid/api/base/redeem/status", {
      method: "POST",
      headers: {"content-type": "application/json", "sec-fetch-site": "cross-site"},
      body: JSON.stringify({ethTxHash: txHash}),
    }));
    expect(crossSite.status).toBe(403);

    // Exhaust per-client window (30 requests) -> 429 on 31st request from same client key.
    resetBaseRedeemStatusRateLimits();
    for (let i = 0; i < 30; i++) {
      const r = await postRedeemStatus(new Request("https://app.example.invalid/api/base/redeem/status", {
        method: "POST",
        headers: {"content-type": "application/json", "x-real-ip": "203.0.113.99"},
        body: JSON.stringify({ethTxHash: "0x1234"}),
      }));
      expect(r.status).toBe(400);
    }
    const rateLimited = await postRedeemStatus(new Request("https://app.example.invalid/api/base/redeem/status", {
      method: "POST",
      headers: {"content-type": "application/json", "x-real-ip": "203.0.113.99"},
      body: JSON.stringify({ethTxHash: "0x1234"}),
    }));
    expect(rateLimited.status).toBe(429);
  });
});
