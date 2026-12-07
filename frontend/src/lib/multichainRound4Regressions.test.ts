// @vitest-environment node
import {afterEach, describe, expect, it, vi} from "vitest";
import {
  concat,
  encodeErrorResult,
  getAddress,
  pad,
  parseAbi,
  toHex,
  type Address,
  type Hex,
} from "viem";
import {PublicKey} from "@solana/web3.js";
import {BASE_BRIDGE, BASE_MAINNET_PIN, decodeBaseComposerError, parseBaseBindings, parseBaseCoreBindings} from "./baseBridge";
import {loadBaseCoreBase, loadBaseRedeemTrackingConfig} from "./baseFeatures.server";
import {
  baseBuyStorageKey,
  baseRedeemStorageKey,
  dismissBaseJournalUnsaved,
  listBaseJournalUnsaved,
  loadBaseBuyRecords,
  saveBaseBuyRecord,
} from "./baseJournal";
import {
  assertBaseRedeemQuote,
  type BaseRedeemInput,
  type BaseRedeemQuote,
} from "./baseQuotes";
import {
  BASE_REDEEM,
  BASE_REDEEM_ERRORS_ABI,
  baseFloorUsdc,
  buildBaseRedeemSendParam,
  decodeBaseRedeemWriteError,
} from "./baseRedeem";
import {bscBlockAtOrBefore} from "./bscRedeemStatus.server";
import {switchToBase} from "./baseWallet";
import {BSC_BUY_ERRORS, bscErrorMessage} from "./bscBridgeError";
import {BSC_ORACLE_ABI, bscMarketErrorMessage} from "./bscMorphoMarket";
import {baseMarketErrorMessage} from "./baseMorphoMarket";
import {waitBscReceipt} from "./bscWrite";
import {isPrivateOrReservedHost} from "./serverHostGuard.server";
import {
  loadSolanaBuyConfig,
  loadSolanaMarketsConfig,
  loadSolanaReadAccess,
  loadSolanaRedeemConfig,
  parseAndVerifySolanaIrisMessage,
} from "./solanaFeatures.server";
import {SOLANA_BRIDGE, SOLANA_MAINNET_PIN} from "./solanaBridge";
import {GET as getBasePosition} from "@/app/api/base/position/route";
import {GET as getSolanaRedeemStatus} from "@/app/api/solana/redeem/status/route";

const OWNER = getAddress("0x1111111111111111111111111111111111111111");
const COMPOSER = getAddress("0x2222222222222222222222222222222222222222");
const H1 = (`0x${"11".repeat(32)}`) as Hex;
const H2 = (`0x${"22".repeat(32)}`) as Hex;
const TX_HASH = (`0x${"aa".repeat(32)}`) as Hex;

function buildSolanaBurnMessageV2(opts: {
  nonceHex?: Hex;
  composer?: Address;
  recipient?: string;
  amountUsdc6?: bigint;
  minFinality?: number;
  executedFinality?: number;
}): Hex {
  const buf = Buffer.alloc(376, 0);
  buf.writeUInt32BE(1, 0);
  buf.writeUInt32BE(SOLANA_BRIDGE.ethereumCctpDomain, 4);
  buf.writeUInt32BE(SOLANA_BRIDGE.solanaCctpDomain, 8);
  Buffer.from((opts.nonceHex ?? H1).slice(2), "hex").copy(buf, 12);
  Buffer.from(pad(SOLANA_BRIDGE.ethereumTokenMessengerV2, {size: 32}).slice(2), "hex").copy(buf, 44);
  Buffer.from(new PublicKey(SOLANA_BRIDGE.solanaTokenMessengerMinterV2).toBytes()).copy(buf, 76);
  buf.writeUInt32BE(opts.minFinality ?? SOLANA_BRIDGE.cctpFastFinality, 140);
  buf.writeUInt32BE(opts.executedFinality ?? SOLANA_BRIDGE.cctpFastFinality, 144);
  buf.writeUInt32BE(1, 148);
  Buffer.from(pad(SOLANA_BRIDGE.ethereumUsdc, {size: 32}).slice(2), "hex").copy(buf, 152);
  const recipientPk = new PublicKey(opts.recipient ?? "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin");
  Buffer.from(recipientPk.toBytes()).copy(buf, 184);
  const amtHex = (opts.amountUsdc6 ?? 5_000_000n).toString(16).padStart(64, "0");
  Buffer.from(amtHex, "hex").copy(buf, 216);
  Buffer.from(pad(opts.composer ?? COMPOSER, {size: 32}).slice(2), "hex").copy(buf, 248);
  return `0x${buf.toString("hex")}` as Hex;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Round 4 multichain audit regressions", () => {
  it("decodes raw eth_call HTTP 409 reverts in bscMarketErrorMessage, baseMarketErrorMessage, bscErrorMessage & decodeBaseComposerError (R4-H1/M5)", () => {
    const frozenHex = encodeErrorResult({abi: BSC_ORACLE_ABI, errorName: "MorphoOracle_GuardianFrozen"});
    const simulated409 = Object.assign(new Error("CallExecutionError"), {
      cause: Object.assign(new Error("UnknownRpcError"), {
        cause: Object.assign(new Error("BSC call reverted."), {code: 3, data: frozenHex}),
      }),
    });
    expect(bscMarketErrorMessage(simulated409)).toMatch(/guardian|frozen/i);
    expect(baseMarketErrorMessage(simulated409)).toMatch(/guardian|frozen/i);

    const insufficientCollatHex = encodeErrorResult({
      abi: parseAbi(["error Error(string)"]),
      errorName: "Error",
      args: ["insufficient collateral"],
    });
    const simCollat = {cause: {code: 3, data: insufficientCollatHex}};
    expect(bscMarketErrorMessage(simCollat)).toMatch(/unhealthy/i);
    expect(baseMarketErrorMessage(simCollat)).toMatch(/unhealthy/i);

    // Case-insensitive URL sanitization
    expect(bscMarketErrorMessage(new Error("RPC failed at HTTPS://secret.provider.io/v2/KEY123"))).not.toContain("KEY123");
    expect(baseMarketErrorMessage(new Error("RPC failed at HTTPS://secret.provider.io/v2/KEY123"))).not.toContain("KEY123");

    // R4-M5: BSC SlippageExceeded and Base downstream PROTOCOL_ERRORS
    const slippageHex = encodeErrorResult({
      abi: BSC_BUY_ERRORS,
      errorName: "SlippageExceeded",
      args: [100n, 200n],
    });
    expect(bscErrorMessage({error: {data: slippageHex}})).toMatch(/LayerZero OFT send/i);

    const mintClosedHex = encodeErrorResult({
      abi: parseAbi(["error Controller_MintClosedWhileUnderBacked(uint256,uint256)"]),
      errorName: "Controller_MintClosedWhileUnderBacked",
      args: [100n, 90n],
    });
    expect(decodeBaseComposerError({cause: {data: mintClosedHex}})).toMatch(/Minting is closed/i);
  });

  it("retries transient RPC failures in waitBscReceipt while failing immediately on ReceiptIntegrityError (R4-M4)", async () => {
    let calls = 0;
    const receipt = {
      transactionHash: TX_HASH,
      blockNumber: 100n,
      blockHash: H1,
      status: "success" as const,
    };
    const flakyRead = {
      getChainId: async () => {
        calls++;
        if (calls === 1) throw new Error("HTTP 503 Service Unavailable");
        return 56;
      },
      getTransactionReceipt: async () => receipt,
      getBlockNumber: async () => 105n,
      getBlock: async () => ({hash: H1, number: 100n}),
    };
    const outcome = await waitBscReceipt(flakyRead as never, TX_HASH, {
      timeoutMs: 5_000,
      pollMs: 1,
      sleep: async () => {},
    });
    expect(outcome).toBe("success");
    expect(calls).toBeGreaterThanOrEqual(2);

    // Hard integrity failure (wrong chain) must abort on first iteration without retrying
    let wrongChainCalls = 0;
    await expect(
      waitBscReceipt(
        {
          getChainId: async () => {
            wrongChainCalls++;
            return 1;
          },
          getTransactionReceipt: async () => receipt,
          getBlockNumber: async () => 105n,
          getBlock: async () => ({hash: H1, number: 100n}),
        } as never,
        TX_HASH,
        {timeoutMs: 5_000, pollMs: 1, sleep: async () => {}},
      ),
    ).rejects.toThrow(/receipt read network changed/i);
    expect(wrongChainCalls).toBe(1);
  });

  it("recomputes parUsdc/maxCctpFeeUsdc/parReceiptUsdc in assertBaseRedeemQuote (R4-L1) and handles wrapped 4902 in switchToBase (R4-L3)", async () => {
    const amount = 100n * 10n ** 18n;
    const estimatedClaimUsdfr18 = 105n * 10n ** 18n;
    const floor = 990_000_000_000_000_000n;
    const input: BaseRedeemInput = {
      account: OWNER,
      amount,
      floor,
      maxCctpFeeBps: 10n,
      minFinalityThreshold: BigInt(BASE_BRIDGE.cctpFastFinality),
    };
    const enforcedOptions = concat([
      "0x0003",
      "0x01",
      "0x0011",
      "0x01",
      pad(toHex(400_000n), {size: 16}),
      "0x01",
      "0x0013",
      "0x03",
      "0x0000",
      pad(toHex(3_000_000n), {size: 16}),
    ]);
    const send = buildBaseRedeemSendParam(BASE_MAINNET_PIN.redeemComposer, amount, input, {mode: "enforced"});
    const parUsdc = estimatedClaimUsdfr18 / BASE_REDEEM.usdScale;
    const maxCctpFeeUsdc = (parUsdc * 10n + 9_999n) / 10_000n;
    const parReceiptUsdc = parUsdc - maxCctpFeeUsdc;
    const minimumReceiptUsdc = baseFloorUsdc(estimatedClaimUsdfr18, floor);
    const now = Date.now();
    const nowSec = BigInt(Math.floor(now / 1000));
    const quote: BaseRedeemQuote = {
      version: 1,
      account: OWNER,
      composer: BASE_MAINNET_PIN.redeemComposer,
      amountRequested: amount,
      amount,
      dustRemainder: 0n,
      maxCctpFeeBps: 10n,
      minFinalityThreshold: BigInt(BASE_BRIDGE.cctpFastFinality),
      floor,
      ethereumShares24: amount * 10n ** 6n,
      estimatedClaimUsdfr18,
      parUsdc,
      maxCctpFeeUsdc,
      parReceiptUsdc,
      minimumReceiptUsdc,
      parMeetsFloor: parReceiptUsdc >= minimumReceiptUsdc,
      queueMinimumUsdfr18: 10n * 10n ** 18n,
      nativeFeeWei: 10n ** 15n,
      enforcedOptions,
      send,
      settlement: {state: "open", reserveLossLocked: false, pastDueWei: 0n},
      ethereumBlock: {number: 26_500_000n, hash: H1, timestamp: nowSec},
      baseBlock: {number: 64_000_000n, hash: H2, timestamp: nowSec},
      createdAt: now,
      expiresAt: now + BASE_BRIDGE.quoteLifetimeMs,
    };
    expect(() => assertBaseRedeemQuote(quote, BASE_MAINNET_PIN.redeemComposer, input)).not.toThrow();
    expect(() => assertBaseRedeemQuote({...quote, parReceiptUsdc: parReceiptUsdc + 1_000_000n}, BASE_MAINNET_PIN.redeemComposer, input)).toThrow();

    // R4-L3: switchToBase handles nested cause.code === "4902"
    const methods: string[] = [];
    await switchToBase({
      request: async ({method}) => {
        methods.push(method);
        if (method === "wallet_switchEthereumChain" && methods.length === 1) {
          throw {cause: {code: "4902"}};
        }
        if (method === "eth_chainId") return "0x2105";
        return null;
      },
    });
    expect(methods).toContain("wallet_addEthereumChain");
  });

  it("handles multi-chunk pending_confirmations, malformed Iris 200, and CRV-SOL-08 terminal delivery in Solana redeem status (Sol M3)", async () => {
    // CRV-SOL-08: deliveredOnSolana === true && !nonceZero -> terminal "complete" even if item.status !== "complete"
    const msgHex = buildSolanaBurnMessageV2({nonceHex: H1, executedFinality: 1000});
    const delivered = parseAndVerifySolanaIrisMessage(
      {status: "pending_confirmations", message: msgHex, attestation: "PENDING"},
      COMPOSER,
      100n,
      true,
    );
    expect(delivered?.status).toBe("complete");
    expect(delivered?.solanaDelivered).toBe(true);

    // Setup env for GET /api/solana/redeem/status
    const solBindings = JSON.stringify({
      susdfrMint: SOLANA_MAINNET_PIN.susdfrMint,
      oftProgram: SOLANA_MAINNET_PIN.oftProgram,
      oftStorePda: SOLANA_MAINNET_PIN.oftStorePda,
      rateReceiverProgram: SOLANA_MAINNET_PIN.rateReceiverProgram,
      rateStatePda: SOLANA_MAINNET_PIN.rateStatePda,
      ethereumDepositComposer: SOLANA_MAINNET_PIN.ethereumDepositComposer,
      ethereumRedeemComposer: SOLANA_MAINNET_PIN.ethereumRedeemComposer,
      ethereumRateSender: SOLANA_MAINNET_PIN.ethereumRateSender,
      primaryPolicyHash: SOLANA_MAINNET_PIN.primaryPolicyHash,
    });
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_SOLANA_REDEEM", "true");
    vi.stubEnv("SOLANA_BRIDGE_BINDINGS_JSON", solBindings);
    vi.stubEnv("SOLANA_RPC_URL", "https://api.mainnet-beta.solana.com");
    vi.stubEnv("SOLANA_IRIS_API_URL", "https://iris-api.circle.com");

    // 1. Malformed Iris HTTP 200 without `messages` array -> 502
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("iris-api.circle.com")) {
        return new Response(JSON.stringify({error: "bad gateway"}), {status: 200});
      }
      return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: 100}), {status: 200});
    });
    const badRes = await getSolanaRedeemStatus(
      new Request(`https://forestroadvault.com/api/solana/redeem/status?txHash=${TX_HASH}`, {
        headers: {host: "forestroadvault.com", origin: "https://forestroadvault.com", "sec-fetch-site": "same-origin"},
      }),
    );
    expect(badRes.status).toBe(502);

    // 2. Multi-chunk: 1 complete chunk + 1 unindexed pending_confirmations chunk (message: null) -> overall "pending", pendingUnindexed: true
    const completeMsgHex = buildSolanaBurnMessageV2({
      nonceHex: H1,
      composer: SOLANA_MAINNET_PIN.ethereumRedeemComposer,
      executedFinality: 1000,
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("iris-api.circle.com")) {
        return new Response(
          JSON.stringify({
            messages: [
              {status: "complete", message: completeMsgHex, attestation: `0x${"bb".repeat(65)}`},
              {status: "pending_confirmations", message: null, attestation: "PENDING"},
            ],
          }),
          {status: 200},
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {method?: string};
      if (body.method === "getSlot") return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: 100}), {status: 200});
      if (body.method === "getMultipleAccounts") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              context: {slot: 100},
              value: [{owner: SOLANA_BRIDGE.solanaMessageTransmitterV2, data: ["1N6d/IJHs+4B", "base64"], lamports: 1_000_000}],
            },
          }),
          {status: 200},
        );
      }
      return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"}), {status: 200});
    });
    const multiRes = await getSolanaRedeemStatus(
      new Request(`https://forestroadvault.com/api/solana/redeem/status?txHash=${TX_HASH}`, {
        headers: {host: "forestroadvault.com", origin: "https://forestroadvault.com", "sec-fetch-site": "same-origin"},
      }),
    );
    expect(multiRes.status).toBe(200);
    const multiJson = (await multiRes.json()) as {status: string; pendingUnindexed: boolean; messages: unknown[]};
    expect(multiJson.status).toBe("pending");
    expect(multiJson.pendingUnindexed).toBe(true);
    expect(multiJson.messages).toHaveLength(1);
  });

  it("enforces missing-RPC 503 ahead of 403 on /api/base/position, SOLANA_RPC_URL on Solana loaders, and 3fff::/20 + 192.88.99.0/24 host guards (Sec L-1/L-2/I-1)", async () => {
    expect(isPrivateOrReservedHost("3fff::1")).toBe(true);
    expect(isPrivateOrReservedHost("192.88.99.1")).toBe(true);
    expect(isPrivateOrReservedHost("2606:4700:4700::1111")).toBe(false);

    // Sec L-1: /api/base/position fails closed 503 ahead of cross-origin 403 when BASE_ETHEREUM_RPC_URL is missing
    vi.stubEnv("NEXT_PUBLIC_BASE_REDEEM", "true");
    vi.stubEnv("BASE_REDEEM_ENABLED", "true");
    vi.stubEnv("BASE_RPC_URL", "https://base.example.net");
    vi.stubEnv("BASE_ETHEREUM_RPC_URL", "");
    vi.stubEnv(
      "BASE_CORE_DEPLOYMENT_JSON",
      JSON.stringify({
        adapter: BASE_MAINNET_PIN.adapter,
        oft: BASE_MAINNET_PIN.oft,
        ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock,
        baseStartBlock: BASE_MAINNET_PIN.baseStartBlock,
        codeHashes: {adapter: BASE_MAINNET_PIN.codeHashes.adapter, oft: BASE_MAINNET_PIN.codeHashes.oft},
      }),
    );
    const posRes = await getBasePosition(
      new Request(`https://forestroadvault.com/api/base/position?account=${OWNER}`, {
        headers: {host: "forestroadvault.com", origin: "https://evil.example"},
      }),
    );
    expect(posRes.status).toBe(503);

    // Sec L-2: Solana config loaders require SOLANA_RPC_URL, and loadSolanaReadAccess requires active configured venue
    const solBindings = JSON.stringify({
      susdfrMint: SOLANA_MAINNET_PIN.susdfrMint,
      oftProgram: SOLANA_MAINNET_PIN.oftProgram,
      oftStorePda: SOLANA_MAINNET_PIN.oftStorePda,
      rateReceiverProgram: SOLANA_MAINNET_PIN.rateReceiverProgram,
      rateStatePda: SOLANA_MAINNET_PIN.rateStatePda,
      ethereumDepositComposer: SOLANA_MAINNET_PIN.ethereumDepositComposer,
      ethereumRedeemComposer: SOLANA_MAINNET_PIN.ethereumRedeemComposer,
      ethereumRateSender: SOLANA_MAINNET_PIN.ethereumRateSender,
      primaryPolicyHash: SOLANA_MAINNET_PIN.primaryPolicyHash,
    });
    const jupiterOnlyMarkets = JSON.stringify({
      susdfrMint: SOLANA_MAINNET_PIN.susdfrMint,
      rateReceiverProgram: SOLANA_MAINNET_PIN.rateReceiverProgram,
      rateStatePda: SOLANA_MAINNET_PIN.rateStatePda,
      jupiter: {
        vaultAddress: "66666666666666666666666666666666666666666666",
        vaultConfig: "77777777777777777777777777777777777777777777",
        oracleFeed: "88888888888888888888888888888888888888888888",
        liquidationThresholdBps: 8600,
        borrowLtvBps: 8000,
        lendingOpen: true,
        borrowingOpen: true,
      },
    });
    expect(() =>
      loadSolanaBuyConfig({
        NEXT_PUBLIC_CHAIN_ID: "1",
        NEXT_PUBLIC_SOLANA_BUY: "true",
        SOLANA_BUY_ENABLED: "true",
        SOLANA_BRIDGE_BINDINGS_JSON: solBindings,
      }),
    ).toThrow(/Solana RPC URL/i);
    expect(() =>
      loadSolanaRedeemConfig({
        NEXT_PUBLIC_CHAIN_ID: "1",
        NEXT_PUBLIC_SOLANA_REDEEM: "true",
        SOLANA_REDEEM_ENABLED: "true",
        SOLANA_BRIDGE_BINDINGS_JSON: solBindings,
      }),
    ).toThrow(/Solana RPC URL/i);
    expect(() =>
      loadSolanaMarketsConfig({
        NEXT_PUBLIC_CHAIN_ID: "1",
        NEXT_PUBLIC_SOLANA_JUPITER_MARKET: "true",
        SOLANA_JUPITER_MARKET_ENABLED: "true",
        SOLANA_MARKETS_CONFIG_JSON: jupiterOnlyMarkets,
      }),
    ).toThrow(/Solana RPC URL/i);
    // Kamino enabled, only Jupiter configured -> loadSolanaReadAccess fails closed
    expect(() =>
      loadSolanaReadAccess({
        NEXT_PUBLIC_CHAIN_ID: "1",
        NEXT_PUBLIC_SOLANA_KAMINO_MARKET: "true",
        SOLANA_KAMINO_MARKET_ENABLED: "true",
        SOLANA_MARKETS_CONFIG_JSON: jupiterOnlyMarkets,
        SOLANA_RPC_URL: "https://api.mainnet-beta.solana.com",
      }),
    ).toThrow(/No enabled Solana lending venue/i);

    // Sec-R5-L3: split-brain between BASE_CORE_DEPLOYMENT_JSON and BASE_BUY_DEPLOYMENT_JSON fails closed
    const otherOft = getAddress("0x8888888888888888888888888888888888888888");
    expect(() =>
      loadBaseCoreBase({
        NEXT_PUBLIC_CHAIN_ID: "1",
        BASE_CORE_DEPLOYMENT_JSON: JSON.stringify({
          adapter: BASE_MAINNET_PIN.adapter,
          oft: otherOft,
          ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock,
          baseStartBlock: BASE_MAINNET_PIN.baseStartBlock,
          codeHashes: {adapter: BASE_MAINNET_PIN.codeHashes.adapter, oft: BASE_MAINNET_PIN.codeHashes.oft},
        }),
        BASE_BUY_DEPLOYMENT_JSON: JSON.stringify({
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
        }),
      }),
    ).toThrow(/disagrees|invalid|pinned/i);

    // R5-H1: pendingEthTxHash & pendingEthAction persist independently of confirmed executed/recovered hashes
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
      },
    });
    saveBaseBuyRecord({
      txHash: TX_HASH,
      account: OWNER,
      route: "stake",
      composer: COMPOSER,
      amountUsdc: "100000000",
      expectedBaseShares18: "100000000000000000000",
      returnNativeFeeWei: "1000000000000000",
      deadline: "1795003600",
      finality: "standard",
      createdAt: 1_795_000_000_000,
      pendingEthTxHash: H1,
      pendingEthAction: "refundToBase",
    });
    const loaded = loadBaseBuyRecords(OWNER);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.pendingEthTxHash).toBe(H1);
    expect(loaded[0]!.pendingEthAction).toBe("refundToBase");
    expect(loaded[0]!.executedEthTxHash).toBeUndefined();
    expect(loaded[0]!.recoveredEthTxHash).toBeUndefined();
  });

  it("enforces Round 6 cursor floor, Base core/buy overlap, Solana markets disjointness & split-brain, SlippageExceeded copy, and primary-mint parent flags", async () => {
    // Sec-R6-M1: bscBlockAtOrBefore respects minBlock floor and never probes below bscStartBlock
    const probed: bigint[] = [];
    const mockBsc = {
      chainId: 56,
      async block(num?: bigint) {
        if (num !== undefined) probed.push(num);
        const n = num ?? 50_000_000n;
        return {number: n, hash: H1, timestamp: n * 3n};
      },
      async code() { return "0x" as Hex; },
      async read() { throw new Error("unused"); },
    };
    const found = await bscBlockAtOrBefore(mockBsc as never, 0n, 45_000_000n);
    expect(found).toBe(45_000_000n);
    expect(probed.every((n) => n >= 45_000_000n)).toBe(true);

    // Sec-R6-L1: loadBaseCoreBase enforces Phase-2 overlap even when both BASE_CORE and BASE_BUY are set
    const baseCoreJson = JSON.stringify({
      adapter: BASE_MAINNET_PIN.adapter,
      oft: BASE_MAINNET_PIN.oft,
      ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock,
      baseStartBlock: BASE_MAINNET_PIN.baseStartBlock,
      codeHashes: {adapter: BASE_MAINNET_PIN.codeHashes.adapter, oft: BASE_MAINNET_PIN.codeHashes.oft},
    });
    const baseBuyJson = JSON.stringify({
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
    });
    expect(() =>
      loadBaseRedeemTrackingConfig({
        NEXT_PUBLIC_CHAIN_ID: "1",
        NEXT_PUBLIC_BASE_REDEEM: "true",
        BASE_CORE_DEPLOYMENT_JSON: baseCoreJson,
        BASE_BUY_DEPLOYMENT_JSON: baseBuyJson,
        BASE_REDEEM_DEPLOYMENT_JSON: JSON.stringify({
          composer: BASE_MAINNET_PIN.curvePool,
          composerCodeHash: BASE_MAINNET_PIN.codeHashes.redeemComposer,
          ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock,
        }),
      }),
    ).toThrow(/overlaps|pinned/i);

    // Sol L-2 & Sec-R6-L3: Solana markets venue overlap with bridge bindings fails closed on BOTH markets & read-access
    const solBindings = JSON.stringify({
      susdfrMint: SOLANA_MAINNET_PIN.susdfrMint,
      oftProgram: SOLANA_MAINNET_PIN.oftProgram,
      oftStorePda: SOLANA_MAINNET_PIN.oftStorePda,
      rateReceiverProgram: SOLANA_MAINNET_PIN.rateReceiverProgram,
      rateStatePda: SOLANA_MAINNET_PIN.rateStatePda,
      ethereumDepositComposer: SOLANA_MAINNET_PIN.ethereumDepositComposer,
      ethereumRedeemComposer: SOLANA_MAINNET_PIN.ethereumRedeemComposer,
      ethereumRateSender: SOLANA_MAINNET_PIN.ethereumRateSender,
      primaryPolicyHash: SOLANA_MAINNET_PIN.primaryPolicyHash,
    });
    const overlappingMarkets = JSON.stringify({
      susdfrMint: SOLANA_MAINNET_PIN.susdfrMint,
      rateReceiverProgram: SOLANA_MAINNET_PIN.rateReceiverProgram,
      rateStatePda: SOLANA_MAINNET_PIN.rateStatePda,
      kamino: {
        lendingMarket: SOLANA_MAINNET_PIN.oftStorePda, // collides with oftStorePda!
        susdfrReserve: "77777777777777777777777777777777777777777777",
        usdcReserve: "88888888888888888888888888888888888888888888",
        scopePriceFeed: "99999999999999999999999999999999999999999999",
        borrowLtvBps: 7000,
        liquidationThresholdBps: 8600,
        lendingOpen: true,
        borrowingOpen: false,
      },
    });
    const solMarketsOnlyEnv = {
      NEXT_PUBLIC_CHAIN_ID: "1",
      NEXT_PUBLIC_SOLANA_KAMINO_MARKET: "true",
      SOLANA_KAMINO_MARKET_ENABLED: "true",
      SOLANA_BRIDGE_BINDINGS_JSON: solBindings,
      SOLANA_MARKETS_CONFIG_JSON: overlappingMarkets,
      SOLANA_RPC_URL: "https://api.mainnet-beta.solana.com",
    };
    expect(() => loadSolanaMarketsConfig(solMarketsOnlyEnv)).toThrow(/overlaps/i);
    expect(() => loadSolanaReadAccess(solMarketsOnlyEnv)).toThrow(/overlaps/i);

    // R6-L2: SlippageExceeded decodes to dedicated copy instead of generic revert
    const slipData = encodeErrorResult({
      abi: BASE_REDEEM_ERRORS_ABI,
      errorName: "SlippageExceeded",
      args: [100n, 101n],
    });
    const decodedSlip = decodeBaseRedeemWriteError({data: slipData});
    expect(decodedSlip.errorName).toBe("SlippageExceeded");
    expect(decodedSlip.message).toMatch(/less than the minimum share amount/i);

    // Sec-R6-I2: primary mint build flag without parent buy build flag fails build gate
    const {evaluateRpcProxyBuild} = await import("../../next.config");
    const baseOrphan = evaluateRpcProxyBuild({
      VERCEL: "1",
      NEXT_PUBLIC_CHAIN_ID: "1",
      NEXT_PUBLIC_RPC_URL: "/api/rpc",
      RPC_PROXY_UPSTREAM_URL: "https://eth.example.net/v2/k",
      NEXT_PUBLIC_BASE_PRIMARY_MINT: "true",
      BASE_RPC_URL: "https://base.example.net/v2/k",
      BASE_ETHEREUM_RPC_URL: "https://eth.example.net/v2/k",
    });
    expect(baseOrphan.problem).toMatch(/NEXT_PUBLIC_BASE_BUY=true/);
    const bscOrphan = evaluateRpcProxyBuild({
      VERCEL: "1",
      NEXT_PUBLIC_CHAIN_ID: "1",
      NEXT_PUBLIC_RPC_URL: "/api/rpc",
      RPC_PROXY_UPSTREAM_URL: "https://eth.example.net/v2/k",
      NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT: "true",
      BSC_BUY_BSC_RPC_URL: "https://bsc.example.net/v2/k",
      BSC_BUY_ETHEREUM_RPC_URL: "https://eth.example.net/v2/k",
    });
    expect(bscOrphan.problem).toMatch(/NEXT_PUBLIC_CROSS_CHAIN_BUY=true/);

    // Sec-R7-L1: empty string optional Phase-2 fields in BASE_CORE_DEPLOYMENT_JSON match build gate
    const parsedCoreWithBlank = parseBaseCoreBindings({
      adapter: BASE_MAINNET_PIN.adapter,
      oft: BASE_MAINNET_PIN.oft,
      buyComposer: "",
      depositComposer: "",
      curvePool: "",
      curveAdapter: "",
      ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock,
      baseStartBlock: BASE_MAINNET_PIN.baseStartBlock,
      codeHashes: {adapter: BASE_MAINNET_PIN.codeHashes.adapter, oft: BASE_MAINNET_PIN.codeHashes.oft},
    });
    expect(parsedCoreWithBlank.oft).toBe(BASE_MAINNET_PIN.oft);
    expect(parsedCoreWithBlank.buyComposer).toBeUndefined();

    // R7-M1 steps under the 6 December 2026 storage rule: when localStorage throws QuotaExceededError the
    // save is shown to the caller and reported, and nothing is kept in memory for a later read to return.
    const throwingStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {},
    };
    vi.stubGlobal("window", {localStorage: throwingStorage});
    const shownAfterQuota = saveBaseBuyRecord({
      txHash: TX_HASH,
      account: OWNER,
      route: "stake",
      composer: COMPOSER,
      amountUsdc: "100000000",
      expectedBaseShares18: "100000000000000000000",
      returnNativeFeeWei: "1000000000000000",
      deadline: "1795003600",
      finality: "standard",
      createdAt: 1_795_000_000_000,
    });
    expect(shownAfterQuota.map((r) => r.txHash)).toEqual([TX_HASH]);
    expect(loadBaseBuyRecords(OWNER)).toEqual([]);
    expect(listBaseJournalUnsaved(OWNER).map((entry) => entry.txHash)).toEqual([TX_HASH]);
    dismissBaseJournalUnsaved();

    // R8-L1: storage key helpers match lowercase account scoping
    expect(baseBuyStorageKey(OWNER)).toBe(`frv-base-cctp-buy-v1:${OWNER.toLowerCase()}`);
    expect(baseRedeemStorageKey(OWNER)).toBe(`frv-base-redeem-v1:${OWNER.toLowerCase()}`);

    // Sec-R8-I1: parseBaseBindings enforces positive uint64 stakeRouteId matching frontend-env-from-manifest.mjs
    const validBuy = {
      adapter: BASE_MAINNET_PIN.adapter,
      oft: BASE_MAINNET_PIN.oft,
      buyComposer: BASE_MAINNET_PIN.buyComposer,
      depositComposer: BASE_MAINNET_PIN.depositComposer,
      curvePool: BASE_MAINNET_PIN.curvePool,
      curveAdapter: BASE_MAINNET_PIN.curveAdapter,
      codeHashes: {
        adapter: BASE_MAINNET_PIN.codeHashes.adapter,
        oft: BASE_MAINNET_PIN.codeHashes.oft,
        buyComposer: BASE_MAINNET_PIN.codeHashes.buyComposer,
        depositComposer: BASE_MAINNET_PIN.codeHashes.depositComposer,
        curvePool: BASE_MAINNET_PIN.codeHashes.curvePool,
        curveAdapter: BASE_MAINNET_PIN.codeHashes.curveAdapter,
      },
      usdcIndex: BASE_MAINNET_PIN.usdcIndex,
      susdfrIndex: BASE_MAINNET_PIN.susdfrIndex,
      stakeRouteId: BASE_MAINNET_PIN.stakeRouteId,
      ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock,
      baseStartBlock: BASE_MAINNET_PIN.baseStartBlock,
    };
    expect(parseBaseBindings(validBuy).stakeRouteId).toBe(BASE_MAINNET_PIN.stakeRouteId);
    expect(() => parseBaseBindings({...validBuy, stakeRouteId: "0"})).toThrow(/stake route id must be greater than zero/i);
    expect(() => parseBaseBindings({...validBuy, stakeRouteId: (1n << 64n).toString()})).toThrow(/stake route/i);
  });
});
