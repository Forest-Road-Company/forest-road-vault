import {describe, expect, it, vi} from "vitest";
import {concat, getAddress, pad, toHex, zeroHash, type Address, type Hex} from "viem";
import {
  BASE_BRIDGE,
  BaseIrisAmbiguousError,
  baseStatusClientKey,
  checkBaseRedeemStatusRateLimit,
  createBaseBridgeReaders,
  fetchBaseIrisStatus,
  loadBaseBuyConfig,
  loadBaseMorphoConfig,
  loadBaseReadAccess,
  loadBaseReadTargets,
  loadBaseRedeemConfig,
  loadBaseRedeemTrackingConfig,
  parseIrisApiOrigin,
  resetBaseReaderCacheForTests,
  resetBaseRedeemStatusRateLimits,
  BridgeUnavailable,
} from "./baseFeatures.server";
import {BASE_MAINNET_PIN, baseRecipientWord} from "./baseBridge";
import {baseMorphoMarketId} from "./baseMorphoMarket";

const A1 = getAddress("0x1000000000000000000000000000000000000001");
const A2 = BASE_MAINNET_PIN.oft;
const A3 = BASE_MAINNET_PIN.buyComposer;
const A4 = BASE_MAINNET_PIN.depositComposer;
const A5 = BASE_MAINNET_PIN.curvePool;
const A6 = BASE_MAINNET_PIN.curveAdapter;
const A7 = BASE_MAINNET_PIN.redeemComposer;
const A8 = getAddress("0x69Ea1f34C145dF1a09A928b9B0dBb40cd67aCe78");
const A9 = getAddress("0xAbDf9914F0Df50829aBDb0704ca99A9413F14044");
const H = BASE_MAINNET_PIN.codeHashes.redeemComposer;
const H1 = BASE_MAINNET_PIN.codeHashes.adapter;
const H2 = BASE_MAINNET_PIN.codeHashes.oft;
const H3 = BASE_MAINNET_PIN.codeHashes.buyComposer;
const H4 = BASE_MAINNET_PIN.codeHashes.depositComposer;
const H5 = BASE_MAINNET_PIN.codeHashes.curvePool;
const H6 = BASE_MAINNET_PIN.codeHashes.curveAdapter;
const H8 = "0xe9db7e03bea3ada1a153790c6739ebb2f92e6a5e97e4d19a61b55fa043b0be45" as const;
const H9 = "0x340f13696ffa800f5a38d6476abc613908192ed45e509773e3029f998eecefe7" as const;
const VALID_ATT: Hex = `0x${"aa".repeat(130)}`;

function buildCctpV2Message(
  composer: Address = A7,
  srcDomain = 0,
  dstDomain = 6,
  mintRecipient: Address = A1,
  opts?: {finalityExecuted?: number; expirationBlock?: bigint},
): Hex {
  const u32 = (n: number) => toHex(n, {size: 4});
  const u256 = (n: bigint) => pad(toHex(n), {size: 32});
  return concat([
    u32(1),
    u32(srcDomain),
    u32(dstDomain),
    `0x${"00".repeat(31)}01`,
    baseRecipientWord(BASE_BRIDGE.tokenMessengerV2),
    baseRecipientWord(BASE_BRIDGE.tokenMessengerV2),
    zeroHash,
    u32(1000),
    u32(opts?.finalityExecuted ?? 1000),
    u32(1),
    baseRecipientWord(BASE_BRIDGE.ethereumUsdc),
    baseRecipientWord(mintRecipient),
    u256(1_000_000_000n),
    baseRecipientWord(composer),
    u256(1_000_000n),
    u256(100_000n),
    u256(opts?.expirationBlock ?? 0n),
  ]);
}

const CORE_DEPLOYMENT_JSON = JSON.stringify({
  adapter: BASE_BRIDGE.ethereumShareAdapter, oft: A2,
  ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock, baseStartBlock: BASE_MAINNET_PIN.baseStartBlock,
  codeHashes: {adapter: H1, oft: H2},
});

const DEPLOYMENT_JSON = JSON.stringify({
  adapter: BASE_BRIDGE.ethereumShareAdapter, oft: A2, buyComposer: A3, depositComposer: A4, curvePool: A5, curveAdapter: A6,
  usdcIndex: 0, susdfrIndex: 1, stakeRouteId: BASE_MAINNET_PIN.stakeRouteId,
  ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock, baseStartBlock: BASE_MAINNET_PIN.baseStartBlock,
  codeHashes: {adapter: H1, oft: H2, buyComposer: H3, depositComposer: H4, curvePool: H5, curveAdapter: H6},
});

const REDEEM_JSON = JSON.stringify({composer: A7, composerCodeHash: H, ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock});
const MORPHO_JSON = JSON.stringify({
  susdfr: A2, oracle: A8, oracleCodeHash: H8, rateFeed: A9, rateFeedCodeHash: H9,
  marketId: baseMorphoMarketId({susdfr: A2, oracle: A8}), fromBlock: "25000000",
});

const BASE_ENV = {
  NEXT_PUBLIC_CHAIN_ID: "1",
  BASE_BUY_DEPLOYMENT_JSON: DEPLOYMENT_JSON,
  BASE_REDEEM_DEPLOYMENT_JSON: REDEEM_JSON,
  BASE_MORPHO_MARKET_JSON: MORPHO_JSON,
  BASE_ETHEREUM_RPC_URL: "https://eth.example.invalid/rpc",
  BASE_RPC_URL: "https://base.example.invalid/rpc",
};

describe("baseFeatures.server fail-closed loaders and Iris V2 client", () => {
  it("refuses all Base server loaders by default when switches are absent", () => {
    expect(() => loadBaseBuyConfig(BASE_ENV)).toThrow(/not enabled/);
    expect(() => loadBaseRedeemConfig(BASE_ENV)).toThrow(/not enabled/);
    expect(() => loadBaseMorphoConfig(BASE_ENV)).toThrow(/not enabled/);
    expect(() => loadBaseReadTargets(BASE_ENV)).toThrow(/unavailable/);
  });

  it("loads each Base feature only when both build and server switches are strictly true and rejects overlaps/SSRF", () => {
    const buy = loadBaseBuyConfig({...BASE_ENV, NEXT_PUBLIC_BASE_BUY: "true", BASE_BUY_ENABLED: "true"});
    expect(buy.primaryMintEnabled).toBe(false);
    const buyWithMint = loadBaseBuyConfig({
      ...BASE_ENV, NEXT_PUBLIC_BASE_BUY: "true", BASE_BUY_ENABLED: "true",
      NEXT_PUBLIC_BASE_PRIMARY_MINT: "true", BASE_PRIMARY_MINT_ENABLED: "true",
    });
    expect(buyWithMint.primaryMintEnabled).toBe(true);

    const redeem = loadBaseRedeemConfig({...BASE_ENV, NEXT_PUBLIC_BASE_REDEEM: "true", BASE_REDEEM_ENABLED: "true"});
    expect(redeem.redeem.composer).toBe(A7);

    // Invalid redeem deployment fields throw BridgeUnavailable (not raw Error) and refuse block zero or canonical overlap.
    expect(() => loadBaseRedeemConfig({
      ...BASE_ENV, NEXT_PUBLIC_BASE_REDEEM: "true", BASE_REDEEM_ENABLED: "true",
      BASE_REDEEM_DEPLOYMENT_JSON: JSON.stringify({composer: "bad", composerCodeHash: H, ethereumStartBlock: "1"}),
    })).toThrow(BridgeUnavailable);
    expect(() => loadBaseRedeemConfig({
      ...BASE_ENV, NEXT_PUBLIC_BASE_REDEEM: "true", BASE_REDEEM_ENABLED: "true",
      BASE_REDEEM_DEPLOYMENT_JSON: JSON.stringify({composer: A7, composerCodeHash: H, ethereumStartBlock: "0"}),
    })).toThrow(BridgeUnavailable);
    expect(() => loadBaseRedeemConfig({
      ...BASE_ENV, NEXT_PUBLIC_BASE_REDEEM: "true", BASE_REDEEM_ENABLED: "true",
      BASE_REDEEM_DEPLOYMENT_JSON: JSON.stringify({composer: BASE_BRIDGE.morphoBlue, composerCodeHash: H, ethereumStartBlock: "1"}),
    })).toThrow(BridgeUnavailable);

    const morpho = loadBaseMorphoConfig({...BASE_ENV, NEXT_PUBLIC_BASE_MORPHO: "true"});
    expect(morpho.launch).toEqual({lending: false, borrowing: false});
    expect(morpho.market.oracle).toBe(A8);

    // Refuses Morpho oracle colliding with Base bridge bindings.
    expect(() => loadBaseMorphoConfig({
      ...BASE_ENV, NEXT_PUBLIC_BASE_MORPHO: "true",
      BASE_MORPHO_MARKET_JSON: JSON.stringify({
        susdfr: A2, oracle: A5, oracleCodeHash: H8, rateFeed: A9, rateFeedCodeHash: H9,
        marketId: baseMorphoMarketId({susdfr: A2, oracle: A5}), fromBlock: "25000000",
      }),
    })).toThrow(BridgeUnavailable);

    // Optional RPC URLs are omitted cleanly while read-only configuration routes stay available (BS-FE-03).
    const noRpcBuy = loadBaseBuyConfig({
      NEXT_PUBLIC_CHAIN_ID: "1",
      BASE_BUY_DEPLOYMENT_JSON: DEPLOYMENT_JSON,
      NEXT_PUBLIC_BASE_BUY: "true",
      BASE_BUY_ENABLED: "true",
    });
    expect(noRpcBuy.ethereumRpc).toBeNull();
    expect(noRpcBuy.baseRpc).toBeNull();

    // Refuses private/metadata RPC URLs, trailing-dot hostnames, and non-global / IPv4-embedded IPv6 literals in production.
    for (const badUrl of [
      "https://169.254.169.254/latest/meta-data",
      "https://localhost./rpc",
      "https://foo.localhost./rpc",
      "https://metadata.google.internal./rpc",
      "https://rpc.example.com./rpc",
      "https://[::127.0.0.1]/rpc",
      "https://[::7f00:1]/rpc",
      "https://[64:ff9b::169.254.169.254]/rpc",
      "https://[2001:db8::1]/rpc",
      "https://[2001::1]/rpc",
      "https://[2002::1]/rpc",
    ]) {
      expect(() => loadBaseBuyConfig({
        ...BASE_ENV, NODE_ENV: "production", NEXT_PUBLIC_BASE_BUY: "true", BASE_BUY_ENABLED: "true",
        BASE_RPC_URL: badUrl,
      })).toThrow(BridgeUnavailable);
    }

    const ipv6Public = loadBaseBuyConfig({
      ...BASE_ENV, NODE_ENV: "production", NEXT_PUBLIC_BASE_BUY: "true", BASE_BUY_ENABLED: "true",
      BASE_RPC_URL: "https://[2606:4700:4700::1111]/rpc",
    });
    expect(ipv6Public.baseRpc).toBe("https://[2606:4700:4700::1111]/rpc");

    const targets = loadBaseReadTargets({...BASE_ENV, NEXT_PUBLIC_BASE_MORPHO: "true"});
    expect(targets.targets).toContain(A8);

    // WEB-E01: Phase-1 core deployment (without Phase-2 curvePool) enables Redeem, Redeem Tracking, Morpho, and Read Access.
    const phase1Env = {
      NEXT_PUBLIC_CHAIN_ID: "1",
      BASE_CORE_DEPLOYMENT_JSON: CORE_DEPLOYMENT_JSON,
      BASE_REDEEM_DEPLOYMENT_JSON: REDEEM_JSON,
      BASE_MORPHO_MARKET_JSON: MORPHO_JSON,
      BASE_RPC_URL: "https://base.example.invalid/rpc",
    };
    expect(() => loadBaseBuyConfig({...phase1Env, NEXT_PUBLIC_BASE_BUY: "true", BASE_BUY_ENABLED: "true"})).toThrow(BridgeUnavailable);
    expect(loadBaseRedeemConfig({...phase1Env, NEXT_PUBLIC_BASE_REDEEM: "true", BASE_REDEEM_ENABLED: "true"}).redeem.composer).toBe(A7);
    expect(loadBaseMorphoConfig({...phase1Env, NEXT_PUBLIC_BASE_MORPHO: "true"}).market.oracle).toBe(A8);
    expect(loadBaseReadAccess({...phase1Env, NEXT_PUBLIC_BASE_REDEEM: "true"}).baseRpc).toBe("https://base.example.invalid/rpc");

    // WEB-E03: Pausing BASE_REDEEM_ENABLED blocks new redemptions while keeping in-flight redeem tracking open.
    expect(() => loadBaseRedeemConfig({...phase1Env, NEXT_PUBLIC_BASE_REDEEM: "true", BASE_REDEEM_ENABLED: "false"})).toThrow(BridgeUnavailable);
    expect(loadBaseRedeemTrackingConfig({...phase1Env, NEXT_PUBLIC_BASE_REDEEM: "true", BASE_REDEEM_ENABLED: "false"}).redeem.composer).toBe(A7);

    // TOOL-ENV-01: Cross-check rejects redeem composer overlapping Morpho oracle.
    expect(() => loadBaseRedeemConfig({
      ...phase1Env, NEXT_PUBLIC_BASE_REDEEM: "true", BASE_REDEEM_ENABLED: "true",
      BASE_REDEEM_DEPLOYMENT_JSON: JSON.stringify({composer: A8, composerCodeHash: H, ethereumStartBlock: "24000000"}),
    })).toThrow(BridgeUnavailable);
  });

  it("pins Circle Iris V2 origin in production, handles 404 pending, validates MessageV2 headers, and matches multi-message burns", async () => {
    expect(parseIrisApiOrigin(undefined)).toBe("https://iris-api.circle.com");
    expect(() => parseIrisApiOrigin("http://iris-api.circle.com", {NODE_ENV: "production"})).toThrow(/https/);
    expect(() => parseIrisApiOrigin("https://evil.example.invalid", {NODE_ENV: "production"})).toThrow(/canonical mainnet origin/);
    expect(() => parseIrisApiOrigin("https://evil.example.invalid", {NODE_ENV: "test"})).toThrow(/canonical Circle origin/);
    expect(() => parseIrisApiOrigin("https://iris-api.circle.com/custom?x=1")).toThrow(/bare origin/);
    expect(parseIrisApiOrigin("http://127.0.0.1:9999", {NODE_ENV: "test"})).toBe("http://127.0.0.1:9999");

    const txHash = `0x${"aa".repeat(32)}`;
    await expect(fetchBaseIrisStatus("https://iris-api.circle.com", 0, "not-a-hash")).rejects.toThrow(/Invalid transaction hash/);
    await expect(fetchBaseIrisStatus("https://iris-api.circle.com", 0, zeroHash)).rejects.toThrow(/Invalid transaction hash/);

    const pending = await fetchBaseIrisStatus("https://iris-api.circle.com", 0, txHash, async () => new Response("", {status: 404}));
    expect(pending).toEqual({status: "pending"});

    // Rejects malformed / oversized / short-message / short-attestation Iris payloads.
    await expect(fetchBaseIrisStatus("https://iris-api.circle.com", 0, txHash, async () => new Response("null", {status: 200}))).rejects.toThrow(BridgeUnavailable);
    await expect(fetchBaseIrisStatus("https://iris-api.circle.com", 0, txHash, async () => new Response(JSON.stringify({messages: [null]}), {status: 200}))).rejects.toThrow(BridgeUnavailable);
    await expect(fetchBaseIrisStatus("https://iris-api.circle.com", 0, txHash, async () => new Response("x".repeat(70_000), {status: 200}))).rejects.toThrow(/size limit/);
    await expect(fetchBaseIrisStatus("https://iris-api.circle.com", 0, txHash, async () => new Response(JSON.stringify({messages: [{status: "complete", message: "0x1234", attestation: VALID_ATT}]}), {status: 200}))).rejects.toThrow(/malformed message/);
    await expect(fetchBaseIrisStatus("https://iris-api.circle.com", 0, txHash, async () => new Response(JSON.stringify({messages: [{status: "complete", message: buildCctpV2Message(), attestation: "0x1234"}]}), {status: 200}))).rejects.toThrow(/attestation length/);
    await expect(fetchBaseIrisStatus("https://iris-api.circle.com", 0, txHash, async () => new Response(JSON.stringify({messages: [{status: "complete", message: buildCctpV2Message(), attestation: `0x${"aa".repeat(65)}`}]}), {status: 200}))).rejects.toThrow(/attestation length/);
    await expect(fetchBaseIrisStatus("https://iris-api.circle.com", 0, txHash, async () => new Response(JSON.stringify({messages: [{status: "complete", message: buildCctpV2Message(), attestation: `0x${"aa".repeat(131)}`}]}), {status: 200}))).rejects.toThrow(/attestation length/);

    // Matches the exact composer burn in a multi-message Iris response and requires owner disambiguation across same-composer burns.
    const otherMsg = buildCctpV2Message(A6);
    const ourMsg = buildCctpV2Message(A7);
    const secondOwnerMsg = buildCctpV2Message(A7, 0, 6, A2);
    let seenUrl = "";
    const complete = await fetchBaseIrisStatus(
      "https://iris-api.circle.com",
      0,
      txHash,
      async (url) => {
        seenUrl = String(url);
        return new Response(
          JSON.stringify({
            messages: [
              {status: "complete", message: otherMsg, attestation: VALID_ATT},
              {status: "complete", message: ourMsg, attestation: VALID_ATT},
            ],
          }),
          {status: 200},
        );
      },
      {composer: A7},
    );
    expect(seenUrl).toBe(`https://iris-api.circle.com/v2/messages/0?transactionHash=${txHash}`);
    expect(complete).toEqual({
      status: "complete",
      message: ourMsg,
      attestation: VALID_ATT,
      nonce: `0x${"00".repeat(31)}01`,
      finalityThresholdExecuted: 1000,
      expirationBlock: "0",
      composer: A7,
    });

    // WEB-E04: Expired Fast Transfer attestation (expirationBlock <= currentDestinationBlock) is never reported as "complete".
    const expiringFastMsg = buildCctpV2Message(A7, 0, 6, A1, {finalityExecuted: 1000, expirationBlock: 25_000_000n});
    const expired = await fetchBaseIrisStatus(
      "https://iris-api.circle.com",
      0,
      txHash,
      async () => new Response(JSON.stringify({messages: [{status: "complete", message: expiringFastMsg, attestation: VALID_ATT}]}), {status: 200}),
      {composer: A7, currentDestinationBlock: 25_000_000n},
    );
    expect(expired).toEqual({status: "expired", expirationBlock: "25000000"});
    const stdReattested = buildCctpV2Message(A7, 0, 6, A1, {finalityExecuted: 2000, expirationBlock: 25_000_000n});
    const stdOk = await fetchBaseIrisStatus(
      "https://iris-api.circle.com",
      0,
      txHash,
      async () => new Response(JSON.stringify({messages: [{status: "complete", message: stdReattested, attestation: VALID_ATT}]}), {status: 200}),
      {composer: A7, currentDestinationBlock: 26_000_000n},
    );
    expect(stdOk.status).toBe("complete");

    await expect(
      fetchBaseIrisStatus(
        "https://iris-api.circle.com",
        0,
        txHash,
        async () =>
          new Response(
            JSON.stringify({
              messages: [
                {status: "complete", message: ourMsg, attestation: VALID_ATT},
                {status: "complete", message: secondOwnerMsg, attestation: VALID_ATT},
              ],
            }),
            {status: 200},
          ),
        {composer: A7},
      ),
    ).rejects.toThrow(BaseIrisAmbiguousError);

    const disambiguated = await fetchBaseIrisStatus(
      "https://iris-api.circle.com",
      0,
      txHash,
      async () =>
        new Response(
          JSON.stringify({
            messages: [
              {status: "complete", message: ourMsg, attestation: VALID_ATT},
              {status: "complete", message: secondOwnerMsg, attestation: VALID_ATT},
            ],
          }),
          {status: 200},
        ),
      {composer: A7, owner: A2},
    );
    expect(disambiguated).toEqual({
      status: "complete",
      message: secondOwnerMsg,
      attestation: VALID_ATT,
      nonce: `0x${"00".repeat(31)}01`,
      finalityThresholdExecuted: 1000,
      expirationBlock: "0",
      composer: A7,
    });

    // Normalizes response stream faults to BridgeUnavailable and enforces burn header fields.
    const brokenBody = new ReadableStream<Uint8Array>({
      pull(ctrl) { ctrl.error(new Error("socket closed")); },
    });
    await expect(
      fetchBaseIrisStatus("https://iris-api.circle.com", 0, txHash, async () => new Response(brokenBody, {status: 200})),
    ).rejects.toThrow(BridgeUnavailable);
    const badBurnTokenMsg = concat([
      toHex(1, {size: 4}), toHex(0, {size: 4}), toHex(6, {size: 4}), `0x${"00".repeat(31)}01`,
      baseRecipientWord(BASE_BRIDGE.tokenMessengerV2), baseRecipientWord(BASE_BRIDGE.tokenMessengerV2), zeroHash,
      toHex(1000, {size: 4}), toHex(1000, {size: 4}), toHex(1, {size: 4}),
      baseRecipientWord(A9), baseRecipientWord(A1), pad(toHex(1_000_000_000n), {size: 32}),
      baseRecipientWord(A7), pad(toHex(1_000_000n), {size: 32}), pad(toHex(100_000n), {size: 32}), pad(toHex(0n), {size: 32}),
    ]);
    await expect(
      fetchBaseIrisStatus("https://iris-api.circle.com", 0, txHash, async () =>
        new Response(JSON.stringify({messages: [{status: "complete", message: badBurnTokenMsg, attestation: VALID_ATT}]}), {status: 200}),
      ),
    ).rejects.toThrow(BridgeUnavailable);

    // Skips sibling non-Base or custom-destinationCaller burns in a multi-burn tx when matching composer (R3C-03).
    const otherDomainMsg = buildCctpV2Message(A6, 0, 3);
    const matchedMultiDomain = await fetchBaseIrisStatus(
      "https://iris-api.circle.com",
      0,
      txHash,
      async () =>
        new Response(
          JSON.stringify({
            messages: [
              {status: "complete", message: otherDomainMsg, attestation: VALID_ATT},
              {status: "complete", message: ourMsg, attestation: VALID_ATT},
            ],
          }),
          {status: 200},
        ),
      {composer: A7},
    );
    expect(matchedMultiDomain).toEqual({
      status: "complete",
      message: ourMsg,
      attestation: VALID_ATT,
      nonce: `0x${"00".repeat(31)}01`,
      finalityThresholdExecuted: 1000,
      expirationBlock: "0",
      composer: A7,
    });

    // Rejects unexpected hookData or malformed burn bounds when composer filter is supplied on Ethereum domain 0 (R3C-03).
    const hookMsg = concat([ourMsg, "0xdeadbeef"]) as Hex;
    await expect(
      fetchBaseIrisStatus(
        "https://iris-api.circle.com",
        0,
        txHash,
        async () => new Response(JSON.stringify({messages: [{status: "complete", message: hookMsg, attestation: VALID_ATT}]}), {status: 200}),
        {composer: A7},
      ),
    ).rejects.toThrow(BridgeUnavailable);
  });

  it("isolates Vercel vs proxy client IP headers, caps key length, and evicts bounded LRU buckets in O(1) without resetting active limits (D3-L-04 / D3-L-05)", () => {
    expect(baseStatusClientKey(new Request("https://app.invalid", {
      headers: {
        "x-vercel-forwarded-for": "203.0.113.10",
        "cf-connecting-ip": "198.51.100.77",
        "x-forwarded-for": "198.51.100.2",
      },
    }), {VERCEL: "1"})).toBe("203.0.113.10");
    expect(baseStatusClientKey(new Request("https://app.invalid", {
      headers: {"x-forwarded-for": "198.51.100.2"},
    }), {VERCEL: "1"})).toBe("198.51.100.2");
    expect(baseStatusClientKey(new Request("https://app.invalid"), {VERCEL: "1"})).toBe("unknown");
    // CRV-WEB-24: Off-Vercel proxy IP headers are ignored unless TRUST_PROXY_HEADERS === "true".
    expect(baseStatusClientKey(new Request("https://app.invalid", {
      headers: {
        "x-vercel-forwarded-for": "198.51.100.99",
        "cf-connecting-ip": "198.51.100.88",
        "x-real-ip": "198.51.100.1",
        "x-forwarded-for": "203.0.113.9, 198.51.100.55",
      },
    }), {})).toBe("local");
    expect(baseStatusClientKey(new Request("https://app.invalid", {
      headers: {
        "x-vercel-forwarded-for": "198.51.100.99",
        "cf-connecting-ip": "198.51.100.88",
        "x-real-ip": "198.51.100.1",
        "x-forwarded-for": "203.0.113.9, 198.51.100.55",
      },
    }), {TRUST_PROXY_HEADERS: "true"})).toBe("198.51.100.55");
    expect(baseStatusClientKey(new Request("https://app.invalid", {
      headers: {"x-forwarded-for": "a".repeat(200)},
    }), {TRUST_PROXY_HEADERS: "true"}).length).toBe(128);
    expect(baseStatusClientKey(new Request("https://app.invalid"), {})).toBe("local");

    resetBaseRedeemStatusRateLimits();
    try {
      const t0 = 1_700_000_000_000;
      for (let i = 0; i < 30; i++) {
        expect(checkBaseRedeemStatusRateLimit("attacker", t0).allowed).toBe(true);
      }
      expect(checkBaseRedeemStatusRateLimit("attacker", t0).allowed).toBe(false);

      // Expired churn keys prune before hitting cap, and 10,000 live keys evict only oldest keys without clearing active attacker.
      for (let i = 0; i < 200; i++) {
        checkBaseRedeemStatusRateLimit(`expired-${i}`, t0 - 120_000);
      }
      for (let i = 0; i < 10_005; i++) {
        checkBaseRedeemStatusRateLimit(`churn-${i}`, t0 + 1_000);
        if (i % 5_000 === 0) {
          expect(checkBaseRedeemStatusRateLimit("attacker", t0 + 1_000).allowed).toBe(false);
        }
      }
      expect(checkBaseRedeemStatusRateLimit("attacker", t0 + 1_000).allowed).toBe(false);
    } finally {
      resetBaseRedeemStatusRateLimits();
    }
  });

  it("caches verified getChainId and non-empty eth_getCode across createBaseBridgeReaders requests while never caching EOA 0x", async () => {
    resetBaseReaderCacheForTests();
    const EOA = getAddress("0x0000000000000000000000000000000000000e0b");
    let ethChainCalls = 0;
    let baseCodeCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as {id: number; method: string; params: unknown[]};
      if (body.method === "eth_chainId") {
        if (url.includes("eth-base-cache")) ethChainCalls += 1;
        return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: url.includes("eth-base-cache") ? "0x1" : "0x2105"}), {status: 200});
      }
      if (body.method === "eth_getBlockByNumber") {
        return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: {number: "0x64", hash: `0x${"cd".repeat(32)}`, timestamp: "0x64"}}), {status: 200});
      }
      if (body.method === "eth_getCode") {
        baseCodeCalls += 1;
        const target = String(body.params[0]).toLowerCase();
        return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: target === EOA.toLowerCase() ? "0x" : "0x6080"}), {status: 200});
      }
      return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: "0x"}), {status: 200});
    });
    try {
      const r1 = createBaseBridgeReaders("https://eth-base-cache.invalid", "https://base-cache-rpc.invalid");
      const r2 = createBaseBridgeReaders("https://eth-base-cache.invalid", "https://base-cache-rpc.invalid");
      await r1.ethereum.block();
      await r2.ethereum.block();
      expect(ethChainCalls).toBe(1);
      expect(await r1.base.code(A2, 100n)).toBe("0x6080");
      expect(await r2.base.code(A2, 101n)).toBe("0x6080");
      expect(baseCodeCalls).toBe(1);
      // EOA ("0x" normalized by viem getCode to undefined) must never be cached.
      expect(await r1.base.code(EOA, 100n)).toBeUndefined();
      expect(await r2.base.code(EOA, 101n)).toBeUndefined();
      expect(baseCodeCalls).toBe(3);
      // Explicit skipCache probes bypass both read and write of the cross-request cache.
      expect(await r1.base.code(A2, 102n, {skipCache: true})).toBe("0x6080");
      expect(baseCodeCalls).toBe(4);
    } finally {
      fetchSpy.mockRestore();
      resetBaseReaderCacheForTests();
    }
  });

  it("never caches EIP-7702 0xef0100 delegation designators in createBaseBridgeReaders", async () => {
    resetBaseReaderCacheForTests();
    const DELEGATED = getAddress("0x0000000000000000000000000000000000007702");
    let codeCalls = 0;
    let delegated = true;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {id: number; method: string};
      if (body.method === "eth_getCode") {
        codeCalls += 1;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: delegated ? `0xef0100${"11".repeat(20)}` : "0x",
          }),
          {status: 200},
        );
      }
      return new Response(JSON.stringify({jsonrpc: "2.0", id: body.id, result: "0x"}), {status: 200});
    });
    try {
      const r1 = createBaseBridgeReaders("https://eth-7702.invalid", "https://base-7702.invalid");
      const r2 = createBaseBridgeReaders("https://eth-7702.invalid", "https://base-7702.invalid");
      expect(await r1.base.code(DELEGATED, 100n)).toBe(`0xef0100${"11".repeat(20)}`);
      delegated = false;
      expect(await r2.base.code(DELEGATED, 101n)).toBeUndefined();
      expect(codeCalls).toBe(2);
    } finally {
      fetchSpy.mockRestore();
      resetBaseReaderCacheForTests();
    }
  });
});
