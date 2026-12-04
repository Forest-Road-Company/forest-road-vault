// @vitest-environment node
import {afterEach, describe, expect, it, vi} from "vitest";
import {
  concat,
  encodeErrorResult,
  encodeFunctionData,
  encodeFunctionResult,
  getAddress,
  keccak256,
  pad,
  parseAbi,
  toHex,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import {PublicKey} from "@solana/web3.js";
import {
  BASE_BRIDGE,
  BASE_COMPOSER_WRITE_ABI,
  BASE_MAINNET_PIN,
  baseBuyHookData,
  baseDepositHookData,
  baseRecipientWord,
  decodeBaseCctpHookData,
  decodeBaseComposerError,
} from "./baseBridge";
import {loadBaseReadTargets, resetBaseRedeemStatusRateLimits} from "./baseFeatures.server";
import {validateBaseReadRequest} from "./baseWalletRpc.server";
import {prepareBaseCctpBuyQuote, type BaseCctpBuyInput} from "./baseQuotes";
import {MAINNET_VAULT_PROXY_CODE} from "@/test/fixtures/bscBridge";
import {isPrivateOrReservedHost} from "./serverHostGuard.server";
import {readBridgeBody} from "./bscBuy.server";
import {
  deriveSolanaUsdcAta,
  encodeSolanaDepositHookData,
  encodeSolanaRedeemComposePayload,
  parseSolanaMarketsConfig,
  SOLANA_BRIDGE,
} from "./solanaBridge";
import {
  forwardSolanaReadRpc,
  validateSolanaWalletRpc,
} from "./solanaFeatures.server";
import {POST as postBaseBuyStatus} from "@/app/api/base/buy/status/route";
import {GET as getBaseRedeemStatus, POST as postBaseRedeemStatus} from "@/app/api/base/redeem/status/route";
import type {BridgeHead, BridgeReader} from "./bscBuyQuote";

const A1 = getAddress("0x1000000000000000000000000000000000000001");
const A7 = getAddress("0x7000000000000000000000000000000000000007");
const OWNER = getAddress("0x9999999999999999999999999999999999999999");

const H1 = keccak256("0x11");
const H2 = keccak256("0x22");
const H3 = keccak256("0x33");
const H4 = keccak256("0x44");
const H5 = keccak256("0x55");
const H6 = keccak256("0x66");
const TX_HASH = `0x${"ab".repeat(32)}` as Hex;
const ATTESTATION = `0x${"cc".repeat(130)}` as Hex;

function testSolKey(seed: number): string {
  const bytes = new Uint8Array(32);
  bytes.fill(seed);
  bytes[0] = (seed * 19 + 11) & 0xff;
  return new PublicKey(bytes).toBase58();
}

function buildCctpV2Message(opts: {
  sourceDomain: 0 | 6;
  destDomain: 0 | 6;
  sender: Address;
  recipient: Address;
  destinationCaller: Address;
  finalityThresholdExecuted: number;
  expirationBlock: bigint;
  amount: bigint;
  hookData?: Hex;
}): Hex {
  const burnToken = opts.sourceDomain === 6 ? BASE_BRIDGE.baseUsdc : BASE_BRIDGE.ethereumUsdc;
  const burnBody = concat([
    toHex(1, {size: 4}),
    pad(burnToken, {size: 32}),
    baseRecipientWord(opts.recipient),
    toHex(opts.amount, {size: 32}),
    baseRecipientWord(opts.sender),
    toHex(10_000n, {size: 32}),
    toHex(1_000n, {size: 32}),
    toHex(opts.expirationBlock, {size: 32}),
    opts.hookData ?? "0x",
  ]);
  return concat([
    toHex(1, {size: 4}),
    toHex(opts.sourceDomain, {size: 4}),
    toHex(opts.destDomain, {size: 4}),
    pad("0x01", {size: 32}),
    baseRecipientWord(BASE_BRIDGE.tokenMessengerV2),
    baseRecipientWord(BASE_BRIDGE.tokenMessengerV2),
    opts.destinationCaller === zeroAddress ? pad("0x00", {size: 32}) : baseRecipientWord(opts.destinationCaller),
    toHex(1000, {size: 4}),
    toHex(opts.finalityThresholdExecuted, {size: 4}),
    burnBody,
  ]) as Hex;
}

const BUY_BINDINGS = {
  adapter: BASE_MAINNET_PIN.adapter,
  oft: BASE_MAINNET_PIN.oft,
  buyComposer: BASE_MAINNET_PIN.buyComposer,
  depositComposer: BASE_MAINNET_PIN.depositComposer,
  curvePool: BASE_MAINNET_PIN.curvePool,
  curveAdapter: BASE_MAINNET_PIN.curveAdapter,
  usdcIndex: BASE_MAINNET_PIN.usdcIndex,
  susdfrIndex: BASE_MAINNET_PIN.susdfrIndex,
  stakeRouteId: BASE_MAINNET_PIN.stakeRouteId,
  ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock,
  baseStartBlock: BASE_MAINNET_PIN.baseStartBlock,
  codeHashes: {
    adapter: BASE_MAINNET_PIN.codeHashes.adapter,
    oft: BASE_MAINNET_PIN.codeHashes.oft,
    buyComposer: BASE_MAINNET_PIN.codeHashes.buyComposer,
    depositComposer: BASE_MAINNET_PIN.codeHashes.depositComposer,
    curvePool: BASE_MAINNET_PIN.codeHashes.curvePool,
    curveAdapter: BASE_MAINNET_PIN.codeHashes.curveAdapter,
  },
};

const REDEEM_DEPLOYMENT_JSON = JSON.stringify({
  composer: BASE_MAINNET_PIN.redeemComposer,
  composerCodeHash: BASE_MAINNET_PIN.codeHashes.redeemComposer,
  ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock,
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetBaseRedeemStatusRateLimits();
});

describe("Round 2 Critical & High Base regressions", () => {
  it("compares Fast Transfer expirationBlock against DESTINATION chain height on /api/base/buy/status (ETH) and /api/base/redeem/status (Base) (R2-C1)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_BASE_BUY", "true");
    vi.stubEnv("NEXT_PUBLIC_BASE_REDEEM", "true");
    vi.stubEnv("BASE_BUY_DEPLOYMENT_JSON", JSON.stringify(BUY_BINDINGS));
    vi.stubEnv("BASE_REDEEM_DEPLOYMENT_JSON", REDEEM_DEPLOYMENT_JSON);
    vi.stubEnv("BASE_ETHEREUM_RPC_URL", "https://eth-r2c1.invalid");
    vi.stubEnv("BASE_RPC_URL", "https://base-r2c1.invalid");

    // 1) Base -> ETH Fast Buy: ETH head is 26.5M, Base head is 64.0M, expirationBlock is ETH 26.51M.
    // Must stay "complete" (NOT wrongly marked expired by Base's 64.0M head!), AND quoteSend must include +20% ETH buffer.
    const hook = baseDepositHookData(OWNER, 100n * BASE_BRIDGE.ethereumShareDust, 2_000_000_000n);
    const buyMsg = buildCctpV2Message({
      sourceDomain: 6,
      destDomain: 0,
      sender: OWNER,
      recipient: BASE_MAINNET_PIN.depositComposer,
      destinationCaller: BASE_MAINNET_PIN.depositComposer,
      finalityThresholdExecuted: 1000,
      expirationBlock: 26_510_000n,
      amount: 100_000_000n,
      hookData: hook,
    });
    const feeAbi = parseAbi(["function quoteSend((uint32,bytes32,uint256,uint256,bytes,bytes,bytes),bool) view returns ((uint256 nativeFee, uint256 lzTokenFee))"]);
    const usedAbi = parseAbi(["function usedNonces(bytes32) view returns (uint256)"]);

    const seenBuyRpc: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(BASE_BRIDGE.irisApiUrl)) {
        return new Response(
          JSON.stringify({messages: [{status: "complete", message: buyMsg, attestation: ATTESTATION}]}),
          {status: 200},
        );
      }
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {id: number; method: string; params?: unknown[]};
      seenBuyRpc.push(`${url}:${rpc.method}`);
      if (url.startsWith("https://eth-r2c1.invalid")) {
        if (rpc.method === "eth_chainId") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: "0x1"}), {status: 200});
        if (rpc.method === "eth_blockNumber") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: toHex(26_500_000n)}), {status: 200});
        if (rpc.method === "eth_call") {
          const callObj = (rpc.params?.[0] ?? {}) as {to?: string};
          if (callObj.to?.toLowerCase() === BASE_BRIDGE.messageTransmitterV2.toLowerCase()) {
            return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: encodeFunctionResult({abi: usedAbi, functionName: "usedNonces", result: 0n})}), {status: 200});
          }
          // Adapter.quoteSend returns 1_000_000_000_000_000n (0.001 ETH) -> route must buffer +20% to 1_200_000_000_000_000n
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: encodeFunctionResult({abi: feeAbi, functionName: "quoteSend", result: {nativeFee: 1_000_000_000_000_000n, lzTokenFee: 0n}}),
            }),
            {status: 200},
          );
        }
      }
      if (url.startsWith("https://base-r2c1.invalid")) {
        // Base is at 64M; if buy/status erroneously read Base head, it would wrongly mark 26.51M expired!
        if (rpc.method === "eth_chainId") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: "0x2105"}), {status: 200});
        if (rpc.method === "eth_blockNumber") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: toHex(64_000_000n)}), {status: 200});
      }
      throw new Error(`Unexpected fetch ${url} ${JSON.stringify(rpc)}`);
    });

    const buyRes = await postBaseBuyStatus(
      new Request("https://forestroadvault.com/api/base/buy/status", {
        method: "POST",
        headers: {"content-type": "application/json", origin: "https://forestroadvault.com", host: "forestroadvault.com"},
        body: JSON.stringify({baseTxHash: TX_HASH}),
      }),
    );
    expect(buyRes.status).toBe(200);
    const buyBody = (await buyRes.json()) as {ok: boolean; iris: {status: string; returnNativeFeeWei?: string}};
    expect(seenBuyRpc.some((s) => s.startsWith("https://eth-r2c1.invalid") && s.endsWith(":eth_blockNumber"))).toBe(true);
    expect(seenBuyRpc.some((s) => s.startsWith("https://base-r2c1.invalid"))).toBe(false);
    expect(buyBody.iris.status).toBe("complete");
    // +20% refundable buffer even when `owner` was omitted (decoded from hookData!)
    expect(buyBody.iris.returnNativeFeeWei).toBe("1200000000000000");

    // 2) ETH -> Base Fast Redeem: Base head is 64.0M, ETH head is 26.5M, expirationBlock is Base 63.99M (expired!).
    // Must detect Base expiry and return "expired" (NOT wrongly compare against ETH 26.5M!).
    const redeemMsg = buildCctpV2Message({
      sourceDomain: 0,
      destDomain: 6,
      sender: BASE_MAINNET_PIN.redeemComposer,
      recipient: OWNER,
      destinationCaller: zeroAddress,
      finalityThresholdExecuted: 1000,
      expirationBlock: 63_990_000n,
      amount: 100_000_000n,
    });
    const seenRedeemRpc: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(BASE_BRIDGE.irisApiUrl)) {
        return new Response(
          JSON.stringify({messages: [{status: "complete", message: redeemMsg, attestation: ATTESTATION}]}),
          {status: 200},
        );
      }
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {id: number; method: string};
      seenRedeemRpc.push(`${url}:${rpc.method}`);
      if (url.startsWith("https://base-r2c1.invalid")) {
        if (rpc.method === "eth_chainId") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: "0x2105"}), {status: 200});
        if (rpc.method === "eth_blockNumber") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: toHex(64_000_000n)}), {status: 200});
        if (rpc.method === "eth_call") {
          return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: encodeFunctionResult({abi: usedAbi, functionName: "usedNonces", result: 0n})}), {status: 200});
        }
      }
      throw new Error(`Unexpected fetch ${url}`);
    });

    const redeemRes = await postBaseRedeemStatus(
      new Request("https://forestroadvault.com/api/base/redeem/status", {
        method: "POST",
        headers: {"content-type": "application/json", origin: "https://forestroadvault.com", host: "forestroadvault.com"},
        body: JSON.stringify({ethTxHash: TX_HASH, owner: OWNER}),
      }),
    );
    expect(redeemRes.status).toBe(200);
    expect(seenRedeemRpc.some((s) => s.startsWith("https://base-r2c1.invalid") && s.endsWith(":eth_blockNumber"))).toBe(true);
    expect(seenRedeemRpc.some((s) => s.startsWith("https://eth-r2c1.invalid"))).toBe(false);
    const redeemBody = (await redeemRes.json()) as {ok: boolean; iris: {status: string; expirationBlock?: string}};
    expect(redeemBody.iris).toMatchObject({status: "expired", expirationBlock: "63990000"});

    // R2-L13: GET /api/base/redeem/status returns REST 405 envelope with nosniff
    const get405 = getBaseRedeemStatus();
    expect(get405.status).toBe(405);
    expect(get405.headers.get("allow")).toBe("POST");
    expect(get405.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await get405.json()).toMatchObject({ok: false});
  });

  it("exposes refundToBase, decodes 96/128-byte Base CCTP hookData and composer custom errors (R2-H1), and includes Curve targets in redeem-only loadBaseReadTargets (R2-H2)", () => {
    const depHook = baseDepositHookData(OWNER, 50n * BASE_BRIDGE.ethereumShareDust, 1_900_000_000n);
    expect(decodeBaseCctpHookData(depHook)).toEqual({
      route: "mint",
      recipient: OWNER,
      minShares24: 50n * BASE_BRIDGE.ethereumShareDust,
      deadline: 1_900_000_000n,
    });
    const buyHook = baseBuyHookData(2n, OWNER, 75n * BASE_BRIDGE.ethereumShareDust, 1_950_000_000n);
    expect(decodeBaseCctpHookData(buyHook)).toEqual({
      route: "stake",
      routeId: 2n,
      recipient: OWNER,
      minShares24: 75n * BASE_BRIDGE.ethereumShareDust,
      deadline: 1_950_000_000n,
    });
    const stillActiveHex = encodeErrorResult({abi: BASE_COMPOSER_WRITE_ABI, errorName: "OrderStillActive"});
    expect(decodeBaseComposerError({data: stillActiveHex})).toMatch(/1-hour deadline/i);
    const notSenderHex = encodeErrorResult({
      abi: BASE_COMPOSER_WRITE_ABI,
      errorName: "NotMessageSender",
      args: [A1, OWNER],
    });
    expect(decodeBaseComposerError({cause: {data: notSenderHex}})).toMatch(/Refund USDC to Base/i);

    // R2-H2 + CRV-WEB-22: NEXT_PUBLIC_BASE_REDEEM=true with NEXT_PUBLIC_BASE_BUY=false still allowlists curvePool & curveAdapter when BASE_CURVE_ENABLED=true
    const {targets} = loadBaseReadTargets({
      NEXT_PUBLIC_CHAIN_ID: "1",
      NEXT_PUBLIC_BASE_BUY: "false",
      NEXT_PUBLIC_BASE_REDEEM: "true",
      BASE_CURVE_ENABLED: "true",
      BASE_BUY_DEPLOYMENT_JSON: JSON.stringify(BUY_BINDINGS),
      BASE_REDEEM_DEPLOYMENT_JSON: REDEEM_DEPLOYMENT_JSON,
      BASE_RPC_URL: "https://base-redeem-only.invalid",
    });
    const lower = new Set(targets.map((t) => t.toLowerCase()));
    expect(lower.has(BUY_BINDINGS.curvePool.toLowerCase())).toBe(true);
    expect(lower.has(BUY_BINDINGS.curveAdapter.toLowerCase())).toBe(true);
  });

  it("refuses Base 1:1 primary mint quotes when reserves.idleCustodyShortfall() > 0n (R2-L8)", async () => {
    const nowSec = BigInt(Math.floor(Date.now() / 1000));
    const head: BridgeHead = {number: 26_500_000n, hash: H1, timestamp: nowSec};
    const mockBindings = {
      ...BUY_BINDINGS,
      codeHashes: {adapter: H1, oft: H2, buyComposer: H3, depositComposer: H4, curvePool: H5, curveAdapter: H6},
    };
    const ethReader: BridgeReader = {
      chainId: 1,
      block: async () => head,
      code: async (addr) => {
        if (addr.toLowerCase() === mockBindings.adapter.toLowerCase()) return "0x11";
        if (addr.toLowerCase() === mockBindings.depositComposer.toLowerCase()) return "0x44";
        if (addr.toLowerCase() === BASE_BRIDGE.vault.toLowerCase()) return MAINNET_VAULT_PROXY_CODE;
        return "0x6000";
      },
      read: async <T,>(address: Address, _abi: Abi, fn: string): Promise<T> => {
        if (fn === "paused") return false as T;
        if (fn === "isAllowed" || fn === "senderAllowed") return true as T;
        if (fn === "isJurisdictionBlocked") return false as T;
        if (fn === "modules") return [BASE_BRIDGE.usdfr, BASE_BRIDGE.compliance, A7] as T;
        if (fn === "backingDeficit") return 0n as T;
        if (fn === "idleCustodyShortfall") return 5_000_000n as T; // Non-zero shortfall must block mint!
        if (fn === "requireAccrualFresh") return undefined as T;
        if (fn === "peers") return baseRecipientWord(mockBindings.oft) as T;
        if (fn === "token") return BASE_BRIDGE.vault as T;
        if (fn === "decimals") return 24 as T;
        if (fn === "sharedDecimals") return 6 as T;
        if (fn === "previewDeposit" || fn === "convertToShares") return 100n * 10n ** 24n as T;
        if (fn === "convertToAssets") return 100n * 10n ** 18n as T;
        if (fn === "quoteOFT") return [{minAmountLD: 0n, maxAmountLD: 10n ** 30n}, [], {amountSentLD: 100n * 10n ** 24n, amountReceivedLD: 100n * 10n ** 24n}] as T;
        if (fn === "quoteSend") return {nativeFee: 10n ** 15n, lzTokenFee: 0n} as T;
        throw new Error(`Unexpected ETH read ${address}.${fn}`);
      },
    };
    const baseHead: BridgeHead = {number: 64_000_000n, hash: H2, timestamp: nowSec};
    const baseReader: BridgeReader = {
      chainId: 8453,
      block: async () => baseHead,
      code: async (addr) => (addr.toLowerCase() === mockBindings.oft.toLowerCase() ? "0x22" : "0x6000"),
      read: async <T,>(_addr: Address, _abi: Abi, fn: string): Promise<T> => {
        if (fn === "paused" || fn === "isBlocked") return false as T;
        if (fn === "peers") return baseRecipientWord(mockBindings.adapter) as T;
        if (fn === "decimals") return 18 as T;
        if (fn === "sharedDecimals") return 6 as T;
        if (fn === "inboundCapacity") return [10n ** 24n, 10n ** 24n] as T;
        if (fn === "localMessageTransmitter") return BASE_BRIDGE.messageTransmitterV2 as T;
        if (fn === "localDomain") return 6 as T;
        if (fn === "balanceOf") return 500_000_000n as T;
        throw new Error(`Unexpected Base read ${fn}`);
      },
    };
    const input: BaseCctpBuyInput = {
      account: OWNER,
      route: "mint",
      amountUsdc: 100_000_000n,
      slippageBps: 50n,
      finality: "standard",
    };
    await expect(
      prepareBaseCctpBuyQuote(mockBindings, input, ethReader, baseReader, {primaryMintEnabled: true}),
    ).rejects.toThrow(/custody/i);
  });
});

describe("Round 2 Solana & Cross-Chain Security regressions", () => {
  it("decouples shared Solana genesis probe from first caller abort, normalizes HTTP 400 missing-ATA -32602, and bounds getMultipleAccounts (R2-M1/M2/M3)", async () => {
    // R2-M1: First caller aborts while getGenesisHash is in-flight; second caller must still succeed!
    const solUrl = "https://sol-r2m1-shared-genesis.invalid";
    let resolveGenesis!: (r: Response) => void;
    const genesisPromise = new Promise<Response>((res) => {
      resolveGenesis = res;
    });
    let genesisCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {method: string};
      if (body.method === "getGenesisHash") {
        genesisCalls += 1;
        return genesisPromise;
      }
      if (body.method === "getSlot") {
        return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: 350_000_000}), {status: 200});
      }
      if (body.method === "getTokenAccountBalance") {
        return new Response(
          JSON.stringify({jsonrpc: "2.0", id: 1, error: {code: -32602, message: "Invalid param: could not find account"}}),
          {status: 400}, // Alchemy returns HTTP 400 on -32602!
        );
      }
      throw new Error(`Unexpected Solana RPC method ${body.method}`);
    });

    const abort1 = new AbortController();
    const p1 = forwardSolanaReadRpc(solUrl, "getSlot", [], fetch, abort1.signal);
    const p2 = forwardSolanaReadRpc(solUrl, "getSlot", [], fetch);
    abort1.abort();
    resolveGenesis(new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: SOLANA_BRIDGE.solanaGenesisHash}), {status: 200}));

    await expect(p1).rejects.toThrow(/aborted/i);
    await expect(p2).resolves.toBe(350_000_000);
    expect(genesisCalls).toBe(1);

    // R2-M2: HTTP 400 + JSON-RPC -32602 ("could not find account") on getTokenAccountBalance normalizes to zero
    const zeroBal = await forwardSolanaReadRpc(solUrl, "getTokenAccountBalance", [testSolKey(1)], fetch);
    expect(zeroBal).toEqual({
      context: {slot: 0},
      value: {amount: "0", decimals: 6, uiAmount: 0, uiAmountString: "0"},
    });

    // R2-M3: getMultipleAccounts rejects duplicate pubkeys and >4 large accounts
    const k1 = testSolKey(11);
    const k2 = testSolKey(12);
    const k3 = testSolKey(13);
    const k4 = testSolKey(14);
    const k5 = testSolKey(15);
    const allowed = new Set([k1, k2, k3, k4, k5]);
    const large = new Set([k1, k2, k3, k4, k5]);

    const dup = validateSolanaWalletRpc({jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [[k1, k1]]}, allowed, new Set(), large);
    expect("error" in dup && dup.error.code).toBe(-32602);
    const tooManyLarge = validateSolanaWalletRpc(
      {jsonrpc: "2.0", id: 2, method: "getMultipleAccounts", params: [[k1, k2, k3, k4, k5]]},
      allowed,
      new Set(),
      large,
    );
    expect("error" in tooManyLarge && tooManyLarge.error.code).toBe(-32602);
    const okLarge = validateSolanaWalletRpc(
      {jsonrpc: "2.0", id: 3, method: "getMultipleAccounts", params: [[k1, k2, k3, k4]]},
      allowed,
      new Set(),
      large,
    );
    expect("method" in okLarge && okLarge.method).toBe("getMultipleAccounts");
  });

  it("blocks canonical ULN302/Squads/Executor programs in deriveSolanaUsdcAta and evmRecovery, and rejects malformed kamino/jupiter fields (R2-M4/L1/I-04)", () => {
    const CANONICAL_ULN302 = "7a4WjyR8VZ7yZz5XJAKm39BUGn5iT9CKcv2pmG9tdXVH";
    const SQUADS_V4 = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf";
    const LZ_EXECUTOR = "6doghB248px58JSSwG4qejQ46kFMW4AMj7vzJnWZHNZn";
    for (const blocked of [CANONICAL_ULN302, SQUADS_V4, LZ_EXECUTOR, SOLANA_BRIDGE.solanaUsdcMint]) {
      expect(() => deriveSolanaUsdcAta(blocked)).toThrow(/program, sysvar, or canonical mint/i);
      expect(() =>
        encodeSolanaDepositHookData({
          solanaRecipient: testSolKey(21),
          refundWalletOwner: blocked,
          policyHash: H1,
          maxRelayerFeeUsdc: 1_000_000n,
          minShares24: 1_000_000_000_000_000_000n,
          deadline: 2_000_000_000n,
        }),
      ).toThrow(/program, sysvar, or canonical mint/i);
      expect(() =>
        encodeSolanaRedeemComposePayload({
          recipientWalletOwner: blocked,
          maxCctpFeeBps: 0n,
          minFinalityThreshold: 2000,
          minUsdcPerUsdfr18: 990_000_000_000_000_000n,
        }),
      ).toThrow(/program, sysvar, or canonical mint/i);
    }

    // Canonical protocol contract rejected as evmRecovery
    expect(() =>
      encodeSolanaDepositHookData({
        solanaRecipient: testSolKey(21),
        refundWalletOwner: testSolKey(22),
        policyHash: H1,
        maxRelayerFeeUsdc: 1_000_000n,
        minShares24: 1_000_000_000_000_000_000n,
        deadline: 2_000_000_000n,
        evmRecovery: BASE_BRIDGE.vault,
      }),
    ).toThrow(/canonical protocol contract/i);
    expect(() =>
      encodeSolanaRedeemComposePayload({
        recipientWalletOwner: testSolKey(22),
        maxCctpFeeBps: 0n,
        minFinalityThreshold: 2000,
        minUsdcPerUsdfr18: 990_000_000_000_000_000n,
        evmRecovery: BASE_BRIDGE.controller,
      }),
    ).toThrow(/canonical protocol contract/i);

    // Sol I-04: malformed non-object kamino field throws instead of silently returning null
    expect(() =>
      parseSolanaMarketsConfig({
        susdfrMint: testSolKey(31),
        rateReceiverProgram: testSolKey(36),
        rateStatePda: testSolKey(32),
        kamino: "bad-string",
        jupiter: {
          vaultAddress: testSolKey(33),
          vaultConfig: testSolKey(34),
          oracleFeed: testSolKey(35),
          borrowLtvBps: 8000,
          liquidationThresholdBps: 8600,
          lendingOpen: false,
          borrowingOpen: false,
        },
      }),
    ).toThrow(/Invalid Kamino market configuration/i);
  });

  it("enforces shared SSRF host blocking, 5 KiB CCTP calldata on messageTransmitterV2, uppercase hex, and strict JSON media type (R2-M12/M13/L13)", async () => {
    for (const bad of ["foo.local", "meta.internal", "192.0.0.1", "198.18.0.1", "224.0.0.1", "::ffff:127.0.0.1", "2001:db8::1"]) {
      expect(isPrivateOrReservedHost(bad)).toBe(true);
    }
    expect(isPrivateOrReservedHost("base-mainnet.g.alchemy.com")).toBe(false);

    // ~4,400 bytes CCTP receiveMessage(bytes,bytes) calldata with pinned ETH->Base BurnMessageV2 & valid attestation allowed on messageTransmitterV2 at "latest", rejected on other targets
    const validPayoutMsg = concat([
      toHex(1, {size: 4}),
      toHex(0, {size: 4}),
      toHex(6, {size: 4}),
      toHex(1n, {size: 32}),
      pad(BASE_BRIDGE.tokenMessengerV2, {size: 32}),
      pad(BASE_BRIDGE.tokenMessengerV2, {size: 32}),
      pad(zeroAddress, {size: 32}),
      toHex(2000, {size: 4}),
      toHex(2000, {size: 4}),
      toHex(1, {size: 4}),
      pad(BASE_BRIDGE.ethereumUsdc, {size: 32}),
      pad(OWNER, {size: 32}),
      toHex(100_000_000n, {size: 32}),
      pad(BASE_MAINNET_PIN.redeemComposer, {size: 32}),
      toHex(0n, {size: 32}),
      toHex(0n, {size: 32}),
      toHex(0n, {size: 32}),
    ]) as Hex;
    const bigCctpCalldata = encodeFunctionData({
      abi: parseAbi(["function receiveMessage(bytes message, bytes attestation) returns (bool)"]),
      functionName: "receiveMessage",
      args: [validPayoutMsg, `0x${"ab".repeat(65 * 60)}` as Hex],
    });
    const allowedMt = validateBaseReadRequest(
      {method: "eth_call", params: [{to: BASE_BRIDGE.messageTransmitterV2, data: bigCctpCalldata}, "latest"]},
      [BASE_BRIDGE.messageTransmitterV2, A1],
    );
    expect(allowedMt.method).toBe("eth_call");
    expect(() =>
      validateBaseReadRequest(
        {method: "eth_call", params: [{to: A1, data: bigCctpCalldata}, "latest"]},
        [BASE_BRIDGE.messageTransmitterV2, A1],
      ),
    ).toThrow(/not available/i);

    // Strict media type check in readBridgeBody
    await expect(
      readBridgeBody(new Request("https://forestroadvault.com/api/bsc/buy", {method: "POST", headers: {"content-type": "application/json-evil"}, body: "{}"})),
    ).rejects.toThrow(/JSON request/i);
  });
});
