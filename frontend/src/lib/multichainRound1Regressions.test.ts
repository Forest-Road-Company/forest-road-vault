// @vitest-environment node
import {afterEach, describe, expect, it, vi} from "vitest";
import {concat, encodeErrorResult, encodeFunctionResult, getAddress, keccak256, pad, parseAbi, toHex, zeroAddress, type Abi, type Address, type Hex} from "viem";
import {PublicKey} from "@solana/web3.js";
import {
  baseBridgeBuildEnabled,
  bscPrimaryMintBuildEnabled,
  solanaBuyBuildEnabled,
  solanaPrimaryMintBuildEnabled,
} from "./multichainFlags";
import {walletConnectStoragePrefix} from "./wagmi";
import {BASE_RPC_MIN_HISTORY_BLOCK, validateBaseReadRequest} from "./baseWalletRpc.server";
import {BASE_BRIDGE, BASE_MAINNET_PIN, baseRecipientWord} from "./baseBridge";
import {MAINNET_VAULT_PROXY_CODE} from "@/test/fixtures/bscBridge";
import {prepareBaseCctpBuyQuote, type BaseCctpBuyInput} from "./baseQuotes";
import {resetBaseRedeemStatusRateLimits} from "./baseFeatures.server";
import {assertErc20ApproveResult, switchToBase, waitBaseReceipt, type BaseProvider} from "./baseWallet";
import {
  BSC_RPC_MIN_HISTORY_BLOCK,
  ensureBscRpcChainId,
  loadBscBridgeBase,
  loadBscBuyConfig,
  validateBscReadRequest,
} from "./bscBuy.server";
import {
  decodeSolanaRateState,
  encodeSolanaDepositHookData,
  evaluateSolanaRateHealth,
  parseSolanaBindings,
  SOLANA_BRIDGE,
  SOLANA_MAINNET_PIN,
  SOLANA_RATE_STATE_BYTE_LEN,
  SOLANA_RATE_STATE_DISCRIMINATOR,
} from "./solanaBridge";
import {
  forwardSolanaReadRpc,
  loadSolanaBuyConfig,
  loadSolanaReadAccess,
  parseAndVerifySolanaIrisMessage,
  validateSolanaWalletRpc,
} from "./solanaFeatures.server";
import {POINTS_VENUES} from "@/config/pointsLeaderboard";
import {POST as postBaseRead} from "@/app/api/base/read/route";
import {POST as postBaseBuyStatus} from "@/app/api/base/buy/status/route";
import {POST as postBaseRedeemStatus} from "@/app/api/base/redeem/status/route";
import {GET as getBaseBuyQuote, POST as postBaseBuyQuote} from "@/app/api/base/buy/quote/route";
import {GET as getBaseRedeemQuote, POST as postBaseRedeemQuote} from "@/app/api/base/redeem/quote/route";
import type {BridgeHead, BridgeReader} from "./bscBuyQuote";
import {fixtureBindings} from "@/test/fixtures/bscBridge";

const A1 = getAddress("0x1000000000000000000000000000000000000001");
const A2 = getAddress("0x2000000000000000000000000000000000000002");
const A7 = getAddress("0x7000000000000000000000000000000000000007");
const H1 = `0x${"71".repeat(32)}` as const;
const VALID_ATT: Hex = `0x${"aa".repeat(130)}`;

function testSolKey(seed: number): string {
  const bytes = new Uint8Array(32);
  bytes.fill(seed);
  bytes[0] = (seed * 13 + 3) & 0xff;
  return new PublicKey(bytes).toBase58();
}

function buildCctpV2Message(
  sourceDomain: number,
  destDomain: number,
  mintRecipient: Address,
  sender: Address,
  opts: {
    nonce?: bigint;
    finalityExecuted?: number;
    expirationBlock?: bigint;
    burnToken?: Address;
    hookData?: Hex;
    destinationCaller?: Address;
  } = {},
): Hex {
  const burnToken = opts.burnToken ?? (sourceDomain === 0 ? BASE_BRIDGE.ethereumUsdc : BASE_BRIDGE.baseUsdc);
  const burnBody = concat([
    toHex(1, {size: 4}),
    pad(burnToken, {size: 32}),
    pad(mintRecipient, {size: 32}),
    toHex(1_000_000_000n, {size: 32}),
    pad(sender, {size: 32}),
    toHex(1_000_000n, {size: 32}),
    toHex(100_000n, {size: 32}),
    toHex(opts.expirationBlock ?? 0n, {size: 32}),
    ...(opts.hookData ? [opts.hookData] : []),
  ]);
  return concat([
    toHex(1, {size: 4}),
    toHex(sourceDomain, {size: 4}),
    toHex(destDomain, {size: 4}),
    toHex(opts.nonce ?? 7n, {size: 32}),
    pad(BASE_BRIDGE.tokenMessengerV2, {size: 32}),
    pad(BASE_BRIDGE.tokenMessengerV2, {size: 32}),
    pad(opts.destinationCaller ?? zeroAddress, {size: 32}),
    toHex(opts.finalityExecuted ?? 1000, {size: 4}),
    toHex(opts.finalityExecuted ?? 1000, {size: 4}),
    burnBody,
  ]) as Hex;
}

function baseBuyDeploymentJson(): string {
  return JSON.stringify({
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
}

function baseRedeemDeploymentJson(): string {
  return JSON.stringify({
    composer: BASE_MAINNET_PIN.redeemComposer,
    composerCodeHash: BASE_MAINNET_PIN.codeHashes.redeemComposer,
    ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock,
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetBaseRedeemStatusRateLimits();
});

describe("Round 1 multichain regressions (Flags, WC prefix, Points exclusions)", () => {
  it("decouples Solana primary mint from secondary buy and scopes WalletConnect storage prefix by enabled chains", () => {
    expect(
      solanaBuyBuildEnabled({NEXT_PUBLIC_CHAIN_ID: "1", NEXT_PUBLIC_SOLANA_BUY: "false", NEXT_PUBLIC_SOLANA_PRIMARY_MINT: "true"}),
    ).toBe(false);
    expect(
      solanaPrimaryMintBuildEnabled({NEXT_PUBLIC_CHAIN_ID: "1", NEXT_PUBLIC_SOLANA_BUY: "false", NEXT_PUBLIC_SOLANA_PRIMARY_MINT: "true"}),
    ).toBe(true);
    expect(
      bscPrimaryMintBuildEnabled({
        NEXT_PUBLIC_CHAIN_ID: "1",
        NEXT_PUBLIC_BSC_BRIDGE_PROFILE: "ethereum-bsc-mainnet",
        NEXT_PUBLIC_CROSS_CHAIN_BUY: "true",
        NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT: "true",
        NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH: H1,
      }),
    ).toBe(true);
    expect(
      baseBridgeBuildEnabled({NEXT_PUBLIC_CHAIN_ID: "1", NEXT_PUBLIC_BASE_BUY: "true", NEXT_PUBLIC_BASE_PRIMARY_MINT: "true"}),
    ).toBe(true);

    expect(walletConnectStoragePrefix(false, false)).toBe("forest-road-vault-rpc-proxy-2026-11");
    expect(walletConnectStoragePrefix(true, false)).toBe("forest-road-vault-rpc-proxy-2026-11-bsc");
    expect(walletConnectStoragePrefix(false, true)).toBe("forest-road-vault-rpc-proxy-2026-11-base");
    expect(walletConnectStoragePrefix(true, true)).toBe("forest-road-vault-rpc-proxy-2026-11-base-bsc");
  });

  it("excludes all BSC, Base, and Solana Day-0 Ethereum composers from personal leaderboard ranks", () => {
    const venueSet = new Set(POINTS_VENUES.map((v) => v.address.toLowerCase()));
    for (const addr of [
      "0x9022d706d15273865dbf3deaa34d0ddc465524ab", // Shared OFT lockbox
      "0x7756a05d04ff368e8a3fc46d97395db7e5306de1", // BscDepositComposer
      "0xaeb2bb8604315143b86a5a9518655b3a3a0a67e7", // BscBuyComposer
      "0x3bbef9a3dd57861cdae35e1c88254bc5bf91530c", // BscRedeemComposer
      "0x128f22b3b25d167e6a4712bcaa275d9a62c074f1", // BaseCctpDepositComposer
      "0x98ed35df2cffe56f64ea59cda99d887d2252a66f", // BaseCctpBuyComposer
      "0x035297eff0e3512353ce14603ad5d058d6a208c8", // BaseRedeemComposer
      "0xca76b0d8b90e7ea867e41a9921e4dd98f69e74cc", // SolanaCctpDepositComposer
      "0x4b028316499e4af5a668759183cc652812f9b266", // SolanaCctpBuyComposer
      "0x3e8119c9f9dce49b6098210a188c51b034867b0f", // SolanaRedeemComposer
    ]) {
      expect(venueSet.has(addr), `Missing POINTS_VENUES exclusion for ${addr}`).toBe(true);
    }
  });
});

describe("Round 1 Base regressions (/api/base/read, /buy/status, /redeem/status, baseWallet, baseQuotes)", () => {
  it("enforces target allowlist and archive block floor in validateBaseReadRequest and /api/base/read 409 revert forwarding", async () => {
    expect(() =>
      validateBaseReadRequest({method: "eth_getBlockByNumber", params: ["0x100", false]}, [A2]),
    ).toThrow(/not available/);
    expect(
      validateBaseReadRequest(
        {method: "eth_getBlockByNumber", params: [`0x${BASE_RPC_MIN_HISTORY_BLOCK.toString(16)}`, false]},
        [A2],
      ).method,
    ).toBe("eth_getBlockByNumber");
    expect(() =>
      validateBaseReadRequest({method: "eth_call", params: [{to: A7, data: "0x12345678"}, "latest"]}, [A2]),
    ).toThrow(/not available/);

    // Switch OFF -> 503
    const offRes = await postBaseRead(
      new Request("https://app.example.invalid/api/base/read", {
        method: "POST",
        headers: {"content-type": "application/json"},
        body: JSON.stringify({method: "eth_blockNumber", params: []}),
      }),
    );
    expect(offRes.status).toBe(503);

    // Switch ON -> forwards 409 revert data cleanly without leaking upstream URL
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_BASE_BUY", "true");
    vi.stubEnv("BASE_BUY_DEPLOYMENT_JSON", baseBuyDeploymentJson());
    vi.stubEnv("BASE_RPC_URL", "https://base-rpc-read-test.invalid/secret-key-must-not-leak");
    const revertBytes = encodeErrorResult({
      abi: parseAbi(["error CustomFail()"]),
      errorName: "CustomFail",
    });
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "0x2105"}), {status: 200}))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: {code: 3, message: "execution reverted https://base-rpc-read-test.invalid/secret-key-must-not-leak", data: revertBytes},
          }),
          {status: 200},
        ),
      );
    const revRes = await postBaseRead(
      new Request("https://app.example.invalid/api/base/read", {
        method: "POST",
        headers: {"content-type": "application/json"},
        body: JSON.stringify({
          method: "eth_call",
          params: [{to: BASE_MAINNET_PIN.oft, data: `0x70a08231${"00".repeat(32)}`}, "latest"],
        }),
      }),
    );
    expect(revRes.status).toBe(409);
    const revText = await revRes.text();
    expect(revText).not.toContain("secret-key-must-not-leak");
    expect(JSON.parse(revText)).toEqual({error: "Base call reverted.", revert: revertBytes});
  });

  it("checks Base usedNonces FIRST on /api/base/redeem/status so delivered Fast Transfers never flip to expired, and fails closed to pending when ETH RPC errors", async () => {
    const txHash = `0x${"55".repeat(32)}` as Hex;
    // 503 precedes 403 when tracking is disabled
    const offForeign = await postBaseRedeemStatus(
      new Request("https://app.example.invalid/api/base/redeem/status", {
        method: "POST",
        headers: {"content-type": "application/json", origin: "https://evil.example"},
        body: JSON.stringify({ethTxHash: txHash}),
      }),
    );
    expect(offForeign.status).toBe(503);

    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_BASE_REDEEM", "true");
    vi.stubEnv("BASE_BUY_DEPLOYMENT_JSON", baseBuyDeploymentJson());
    vi.stubEnv("BASE_REDEEM_DEPLOYMENT_JSON", baseRedeemDeploymentJson());
    vi.stubEnv("BASE_RPC_URL", "https://base-redeem-status-test.invalid");
    vi.stubEnv("BASE_ETHEREUM_RPC_URL", "https://eth-redeem-status-test.invalid");

    // Fast Transfer with past expirationBlock=100 but ALREADY minted on Base (usedNonces == 1): MUST return complete + baseMinted: true!
    // CRV-FC-11: eth_blockNumber is read BEFORE usedNonces to prevent TOCTOU false expiry.
    const deliveredFast = buildCctpV2Message(0, 6, A1, BASE_MAINNET_PIN.redeemComposer, {finalityExecuted: 1000, expirationBlock: 100n});
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({messages: [{status: "complete", message: deliveredFast, attestation: VALID_ATT}]}), {status: 200}),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "0x2105"}), {status: 200}),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "0x3e8"}), {status: 200}),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: `0x${"00".repeat(31)}01`}), {status: 200}),
      );
    const res1 = await postBaseRedeemStatus(
      new Request("https://app.example.invalid/api/base/redeem/status", {
        method: "POST",
        headers: {"content-type": "application/json"},
        body: JSON.stringify({ethTxHash: txHash}),
      }),
    );
    expect(res1.status).toBe(200);
    expect(await res1.json()).toMatchObject({ok: true, iris: {status: "complete", baseMinted: true}});

    // Unminted Fast Transfer (usedNonces == 0) when Base RPC head check errors -> fails CLOSED to "pending", never blindly "complete"!
    // (ensureBaseRpcChainId already cached this URL from res1, so eth_blockNumber runs first then usedNonces.)
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({messages: [{status: "complete", message: deliveredFast, attestation: VALID_ATT}]}), {status: 200}),
      )
      .mockRejectedValueOnce(new Error("Base RPC down"))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: `0x${"00".repeat(32)}`}), {status: 200}),
      );
    const res2 = await postBaseRedeemStatus(
      new Request("https://app.example.invalid/api/base/redeem/status", {
        method: "POST",
        headers: {"content-type": "application/json"},
        body: JSON.stringify({ethTxHash: txHash}),
      }),
    );
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ok: true, iris: {status: "pending"}});
  });

  it("authenticates domain-6 Base->ETH buy burns in /api/base/buy/status and prioritizes ETH usedNonces over Fast expiry", async () => {
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_BASE_BUY", "true");
    vi.stubEnv("BASE_BUY_DEPLOYMENT_JSON", baseBuyDeploymentJson());
    vi.stubEnv("BASE_RPC_URL", "https://base-buy-status-test.invalid");
    vi.stubEnv("BASE_ETHEREUM_RPC_URL", "https://eth-buy-status-test.invalid");

    const baseTxHash = `0x${"66".repeat(32)}` as Hex;
    // Genuine 128-byte BaseCctpBuyComposer hookData: [routeId(32), recipient(32), minShares(32), deadline(32)]
    const validBuyHook = concat([
      toHex(2n, {size: 32}),
      pad(A1, {size: 32}),
      toHex(900_000_000_000_000_000_000n, {size: 32}),
      toHex(1_900_000_000n, {size: 32}),
    ]) as Hex;
    const buyMsg = buildCctpV2Message(6, 0, BASE_MAINNET_PIN.buyComposer, A1, {
      finalityExecuted: 1000,
      expirationBlock: 500n,
      destinationCaller: BASE_MAINNET_PIN.buyComposer,
      hookData: validBuyHook,
    });
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({messages: [{status: "complete", message: buyMsg, attestation: VALID_ATT}]}), {status: 200}),
      )
      // ETH RPC chainId verification + eth_blockNumber (before usedNonces, CRV-FC-11) + MessageTransmitterV2.usedNonces -> 1 (already executed!)
      .mockResolvedValueOnce(new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "0x1"}), {status: 200}))
      .mockResolvedValueOnce(new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "0x1000"}), {status: 200}))
      .mockResolvedValueOnce(new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: `0x${"00".repeat(31)}01`}), {status: 200}));

    const res = await postBaseBuyStatus(
      new Request("https://app.example.invalid/api/base/buy/status", {
        method: "POST",
        headers: {"content-type": "application/json"},
        body: JSON.stringify({baseTxHash, owner: A1}),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      iris: {status: "complete", composer: BASE_MAINNET_PIN.buyComposer, ethereumExecuted: true},
    });
  });

  it("refuses Base 1:1 primary mint quotes when core reserves are paused, backingDeficit > 0, or composer is not allowlisted (M-03)", async () => {
    const nowSec = 1_795_000_000n;
    const fakeCode = "0x6001" as Hex;
    const fakeHash = keccak256(fakeCode);
    const matchingBindings = {
      ...JSON.parse(baseBuyDeploymentJson()),
      codeHashes: {adapter: fakeHash, oft: fakeHash, buyComposer: fakeHash, depositComposer: fakeHash, curvePool: fakeHash, curveAdapter: fakeHash},
    };
    const makeReaders = (overrides: {reservesPaused?: boolean; deficit?: bigint; composerKyc?: boolean; staleAccrual?: boolean}) => {
      const reservesAddr = getAddress("0x8317736611B542DDb4A820fE344b621A904BdD48");
      const eth: BridgeReader = {
        chainId: 1,
        async block(num?: bigint): Promise<BridgeHead> {
          return {number: num ?? 26_500_000n, hash: `0x${"aa".repeat(32)}`, timestamp: nowSec - 5n};
        },
        async code(addr: Address) {
          if (addr.toLowerCase() === BASE_BRIDGE.vault.toLowerCase()) return MAINNET_VAULT_PROXY_CODE;
          return fakeCode;
        },
        async read<T>(at: Address, _abi: Abi, name: string, args: readonly unknown[]): Promise<T> {
          if (name === "paused") return (at.toLowerCase() === reservesAddr.toLowerCase() ? (overrides.reservesPaused ?? false) : false) as unknown as T;
          if (name === "isJurisdictionBlocked") return false as unknown as T;
          if (name === "isAllowed") {
            const who = (args[0] as Address).toLowerCase();
            if (who === BASE_MAINNET_PIN.depositComposer.toLowerCase()) return (overrides.composerKyc ?? true) as unknown as T;
            return true as unknown as T;
          }
          if (name === "senderAllowed") return true as unknown as T;
          if (name === "modules") return [BASE_BRIDGE.usdfr, BASE_BRIDGE.compliance, reservesAddr] as unknown as T;
          if (name === "backingDeficit") return (overrides.deficit ?? 0n) as unknown as T;
          if (name === "idleCustodyShortfall") return 0n as unknown as T;
          if (name === "requireAccrualFresh") {
            if (overrides.staleAccrual) throw new Error("stale");
            return undefined as unknown as T;
          }
          if (name === "peers") return baseRecipientWord(BASE_MAINNET_PIN.oft) as unknown as T;
          if (name === "token") return BASE_BRIDGE.vault as unknown as T;
          if (name === "decimals") return 24 as unknown as T;
          if (name === "sharedDecimals") return 6 as unknown as T;
          if (name === "inboundCapacity") return [0n, 10n ** 12n] as unknown as T;
          if (name === "previewDeposit" || name === "convertToShares") return (((args[0] as bigint) * 10n ** 6n) as unknown) as T;
          if (name === "convertToAssets") return (((args[0] as bigint) / 10n ** 6n) as unknown) as T;
          if (name === "quoteOFT") {
            const p = args[0] as {amountLD: bigint};
            return [{minAmountLD: 0n, maxAmountLD: 10n ** 30n}, [], {amountSentLD: p.amountLD, amountReceivedLD: p.amountLD}] as unknown as T;
          }
          if (name === "quoteSend") return {nativeFee: 1_000_000_000_000_000n, lzTokenFee: 0n} as unknown as T;
          throw new Error(`Unexpected eth read ${name}`);
        },
      };
      const base: BridgeReader = {
        chainId: 8453,
        async block(num?: bigint): Promise<BridgeHead> {
          return {number: num ?? 64_000_000n, hash: `0x${"bb".repeat(32)}`, timestamp: nowSec - 2n};
        },
        async code(addr: Address) {
          return addr.toLowerCase() === BASE_MAINNET_PIN.oft.toLowerCase() ? fakeCode : "0x";
        },
        async read<T>(_at: Address, _abi: Abi, name: string): Promise<T> {
          if (name === "paused" || name === "isBlocked") return false as unknown as T;
          if (name === "peers") return baseRecipientWord(BASE_BRIDGE.ethereumShareAdapter) as unknown as T;
          if (name === "decimals") return 18 as unknown as T;
          if (name === "sharedDecimals") return 6 as unknown as T;
          if (name === "inboundCapacity") return [0n, 10n ** 24n] as unknown as T;
          throw new Error(`Unexpected base read ${name}`);
        },
      };
      return {eth, base};
    };
    const input: BaseCctpBuyInput = {
      account: getAddress("0x9999999999999999999999999999999999999999"),
      route: "mint",
      amountUsdc: 1_000_000_000n,
      slippageBps: 50n,
      finality: "standard",
    };
    const clock = () => Number(nowSec) * 1000;

    const rPaused = makeReaders({reservesPaused: true});
    await expect(prepareBaseCctpBuyQuote(matchingBindings, input, rPaused.eth, rPaused.base, {primaryMintEnabled: true, clock})).rejects.toThrow(/paused/);

    const rDeficit = makeReaders({deficit: 1n});
    await expect(prepareBaseCctpBuyQuote(matchingBindings, input, rDeficit.eth, rDeficit.base, {primaryMintEnabled: true, clock})).rejects.toThrow(/deficit/);

    const rStale = makeReaders({staleAccrual: true});
    await expect(prepareBaseCctpBuyQuote(matchingBindings, input, rStale.eth, rStale.base, {primaryMintEnabled: true, clock})).rejects.toThrow(/accrual is stale/);

    const rNoKyc = makeReaders({composerKyc: false});
    await expect(prepareBaseCctpBuyQuote(matchingBindings, input, rNoKyc.eth, rNoKyc.base, {primaryMintEnabled: true, clock})).rejects.toThrow(/composer is not allowlisted/);
  });

  it("handles switchToBase 4902 add+switch+verify, waitBaseReceipt reorg blockHash check, and assertErc20ApproveResult", async () => {
    let chain = "0x1";
    const calls: string[] = [];
    const provider: BaseProvider = {
      async request({method}) {
        calls.push(method);
        if (method === "wallet_switchEthereumChain" && chain !== "0x2105" && !calls.includes("wallet_addEthereumChain")) {
          throw Object.assign(new Error("Unrecognized chain"), {code: 4902});
        }
        if (method === "wallet_addEthereumChain") return null;
        if (method === "wallet_switchEthereumChain") {
          chain = "0x2105";
          return null;
        }
        if (method === "eth_chainId") return chain;
        return null;
      },
    };
    await switchToBase(provider);
    expect(calls).toEqual([
      "wallet_switchEthereumChain",
      "wallet_addEthereumChain",
      "wallet_switchEthereumChain",
      "eth_chainId",
    ]);

    // waitBaseReceipt rejects reorged block hash and accepts canonical match
    const tx = `0x${"12".repeat(32)}` as Hex;
    const bh = `0x${"34".repeat(32)}` as Hex;
    const otherBh = `0x${"56".repeat(32)}` as Hex;
    let pollCount = 0;
    const outcome = await waitBaseReceipt(provider, tx, {
      timeoutMs: 2_000,
      pollMs: 1,
      sleep: async () => undefined,
      readRpc: async ({method}) => {
        if (method === "eth_getTransactionReceipt") {
          pollCount++;
          return {transactionHash: tx, status: "0x1", blockNumber: "0x2000000", blockHash: pollCount === 1 ? otherBh : bh};
        }
        if (method === "eth_blockNumber") return "0x2000005";
        if (method === "eth_getBlockByNumber") return {hash: bh};
        return null;
      },
    });
    expect(outcome).toBe("success");
    expect(pollCount).toBe(2);

    // assertErc20ApproveResult accepts void 0x and ABI true, rejects ABI false
    expect(() => assertErc20ApproveResult("0x")).not.toThrow();
    expect(() => assertErc20ApproveResult(encodeFunctionResult({abi: parseAbi(["function approve(address,uint256) returns (bool)"]), functionName: "approve", result: true}))).not.toThrow();
    expect(() => assertErc20ApproveResult(encodeFunctionResult({abi: parseAbi(["function approve(address,uint256) returns (bool)"]), functionName: "approve", result: false}))).toThrow(/false/);
  });

  it("refuses /api/base/buy/quote and /api/base/redeem/quote with 405 Allow: POST on GET and 503 on POST when off", async () => {
    const buyGet = getBaseBuyQuote();
    expect(buyGet.status).toBe(405);
    expect(buyGet.headers.get("allow")).toBe("POST");
    const redeemGet = getBaseRedeemQuote();
    expect(redeemGet.status).toBe(405);
    expect(redeemGet.headers.get("allow")).toBe("POST");

    const buyOff = await postBaseBuyQuote(new Request("https://app.example.invalid/api/base/buy/quote", {method: "POST", body: "{}"}));
    expect(buyOff.status).toBe(503);
    const redeemOff = await postBaseRedeemQuote(new Request("https://app.example.invalid/api/base/redeem/quote", {method: "POST", body: "{}"}));
    expect(redeemOff.status).toBe(503);
  });
});

describe("Round 1 BSC regressions (loadBscBuyConfig policy fallback, SSRF, archive floor, chainId)", () => {
  it("keeps secondary BSC buys open if BSC_PRIMARY_MINT_POLICY_JSON is unset and rejects private/IPv6 SSRF hosts", () => {
    const b = fixtureBindings();
    const env: Readonly<Record<string, string | undefined>> = {
      NODE_ENV: "production",
      NEXT_PUBLIC_CHAIN_ID: "1",
      NEXT_PUBLIC_BSC_BRIDGE_PROFILE: "ethereum-bsc-mainnet",
      NEXT_PUBLIC_CROSS_CHAIN_BUY: "true",
      NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT: "true",
      NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH: H1,
      BSC_BUY_ENABLED: "true",
      BSC_PRIMARY_MINT_ENABLED: "true",
      BSC_BUY_DEPLOYMENT_JSON: JSON.stringify(b),
      BSC_BUY_ETHEREUM_RPC_URL: "https://eth.example.invalid",
      BSC_BUY_BSC_RPC_URL: "https://bsc.example.invalid",
    };
    const cfg = loadBscBuyConfig(env);
    expect(cfg.primaryPolicy).toBeUndefined();

    // SSRF rejection on private IP, metadata IP, IPv6 loopback, and embedded credentials
    for (const bad of [
      "https://169.254.169.254/latest",
      "https://10.0.0.1/rpc",
      "https://[::1]/rpc",
      "https://user:pass@eth.example.invalid/rpc",
    ]) {
      expect(() => loadBscBridgeBase({...env, BSC_BUY_ETHEREUM_RPC_URL: bad})).toThrow(/private|metadata|credential|URL/i);
    }

    // Archive floor on mainnet BSC read proxy
    expect(() =>
      validateBscReadRequest({method: "eth_getBlockByNumber", params: ["0x100", false]}, b),
    ).toThrow(/not available/);
    expect(
      validateBscReadRequest(
        {method: "eth_getBlockByNumber", params: [`0x${BSC_RPC_MIN_HISTORY_BLOCK.toString(16)}`, false]},
        b,
      ).method,
    ).toBe("eth_getBlockByNumber");
  });

  it("ensureBscRpcChainId rejects an upstream RPC reporting the wrong chain ID", async () => {
    const b = fixtureBindings();
    const cfg = loadBscBridgeBase({
      NEXT_PUBLIC_CHAIN_ID: "1",
      NEXT_PUBLIC_BSC_BRIDGE_PROFILE: "ethereum-bsc-mainnet",
      NEXT_PUBLIC_CROSS_CHAIN_BUY: "true",
      BSC_BUY_DEPLOYMENT_JSON: JSON.stringify(b),
      BSC_BUY_ETHEREUM_RPC_URL: "https://eth-chainid-test.invalid",
      BSC_BUY_BSC_RPC_URL: "https://wrong-bsc-chain.invalid",
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "0x1"}), {status: 200}),
    );
    await expect(ensureBscRpcChainId(cfg)).rejects.toThrow(/unexpected chain/i);
  });
});

describe("Round 1 Solana regressions (optional meteoraPool, RateState, recipient guard, RPC 32KiB/ATA/pending)", () => {
  it("allows optional meteoraPool & ethereumBuyComposer, blocks system/program recipients, and decodes RateState srcEid + largeMovePending", () => {
    const parsed = parseSolanaBindings({
      susdfrMint: SOLANA_MAINNET_PIN.susdfrMint,
      oftProgram: SOLANA_MAINNET_PIN.oftProgram,
      oftStorePda: SOLANA_MAINNET_PIN.oftStorePda,
      rateReceiverProgram: SOLANA_MAINNET_PIN.rateReceiverProgram,
      rateStatePda: SOLANA_MAINNET_PIN.rateStatePda,
      ethereumDepositComposer: SOLANA_MAINNET_PIN.ethereumDepositComposer,
      ethereumRedeemComposer: SOLANA_MAINNET_PIN.ethereumRedeemComposer,
      ethereumRateSender: SOLANA_MAINNET_PIN.ethereumRateSender,
      primaryPolicyHash: SOLANA_MAINNET_PIN.primaryPolicyHash,
      ethereumStartBlock: "26540841",
    });
    expect(parsed.meteoraPool).toBeUndefined();
    expect(parsed.ethereumBuyComposer).toBeUndefined();

    // Non-recipient programs rejected; Squads vault allowed
    expect(() =>
      encodeSolanaDepositHookData({
        solanaRecipient: SOLANA_BRIDGE.solanaUsdcMint,
        refundWalletOwner: testSolKey(6),
        policyHash: H1,
        maxRelayerFeeUsdc: 1_000_000n,
        minShares24: 1_000_000_000_000_000_000n,
        deadline: 2_000_000_000n,
      }),
    ).toThrow(/program, sysvar, or canonical mint/i);
    expect(() =>
      encodeSolanaDepositHookData({
        solanaRecipient: SOLANA_BRIDGE.solanaOpsSafeVault,
        refundWalletOwner: testSolKey(6),
        policyHash: H1,
        maxRelayerFeeUsdc: 1_000_000n,
        minShares24: 1_000_000_000_000_000_000n,
        deadline: 2_000_000_000n,
      }),
    ).not.toThrow();

    // RateState decode with srcEid=30101 and largeMovePending=true at byte 312
    const raw = new Uint8Array(SOLANA_RATE_STATE_BYTE_LEN);
    raw.set(SOLANA_RATE_STATE_DISCRIMINATOR, 0);
    raw[8] = 1; // version
    raw[10] = 1; // ok
    raw[11] = 0; // guardianFrozen
    const dv = new DataView(raw.buffer);
    dv.setUint32(12, 30101, true); // src_eid
    dv.setBigUint64(16, 1_050_000_000_000_000_000n, true); // price (u128 LE low)
    dv.setBigUint64(40, 1_795_000_000n, true); // eth_timestamp
    dv.setBigUint64(64, 1_795_000_060n, true); // received_at
    dv.setBigUint64(72, 1_050_000_000_000_000_000n, true); // reported_price
    dv.setBigUint64(144, 36n * 3600n, true); // max_report_age
    raw[312] = 1; // large_move_pending
    const state = decodeSolanaRateState(raw);
    expect(state.srcEid).toBe(30101);
    expect(state.largeMovePending).toBe(true);
    expect(evaluateSolanaRateHealth(state, 1_795_000_120n)).toMatchObject({status: "large-move-pending"});

    // Wrong srcEid rejected
    dv.setUint32(12, 30102, true);
    expect(() => decodeSolanaRateState(raw)).toThrow(/srcEid/i);
  });

  it("supports 32 KiB Kamino/Jupiter market slice, getMultipleAccounts, strict RPC id, missing-ATA normalization, fail-closed read access, and pending_confirmations Iris chunks", async () => {
    const k1 = testSolKey(11);
    const k2 = testSolKey(12);
    const k3 = testSolKey(13);
    const allowed = new Set([k1, k2, k3]);
    const large = new Set([k2]);

    const bigSlice = validateSolanaWalletRpc(
      {jsonrpc: "2.0", id: "req-1", method: "getAccountInfo", params: [k2]},
      allowed,
      new Set([SOLANA_BRIDGE.solanaUsdcMint]),
      large,
    );
    expect("params" in bigSlice && (bigSlice.params[1] as {dataSlice: {length: number}}).dataSlice.length).toBe(32_768);

    const multi = validateSolanaWalletRpc(
      {jsonrpc: "2.0", id: 2, method: "getMultipleAccounts", params: [[k1, k3]]},
      allowed,
      new Set(),
      large,
    );
    expect("method" in multi && multi.method).toBe("getMultipleAccounts");
    // CRV-WEB-18: mixing regular + large accounts in one getMultipleAccounts call is rejected
    const mixed = validateSolanaWalletRpc(
      {jsonrpc: "2.0", id: 20, method: "getMultipleAccounts", params: [[k1, k2]]},
      allowed,
      new Set(),
      large,
    );
    expect("error" in mixed && mixed.error.code).toBe(-32602);

    // Non-integer float id rejected
    const badId = validateSolanaWalletRpc({jsonrpc: "2.0", id: 1.5, method: "getSlot", params: []}, allowed);
    expect("error" in badId && badId.error.code).toBe(-32600);

    // Fail-closed loadSolanaReadAccess when bindings JSON missing
    expect(() =>
      loadSolanaReadAccess({
        NEXT_PUBLIC_CHAIN_ID: "1",
        NEXT_PUBLIC_SOLANA_BUY: "true",
        SOLANA_RPC_URL: "https://sol-read-test.invalid",
      }),
    ).toThrow(/paused|unavailable/i);

    // loadSolanaBuyConfig decouples secondaryBuyEnabled vs primaryMintEnabled
    const buyCfg = loadSolanaBuyConfig({
      NEXT_PUBLIC_CHAIN_ID: "1",
      NEXT_PUBLIC_SOLANA_PRIMARY_MINT: "true",
      SOLANA_PRIMARY_MINT_ENABLED: "true",
      SOLANA_RPC_URL: "https://sol-buy-test.invalid",
      SOLANA_BRIDGE_BINDINGS_JSON: JSON.stringify({
        susdfrMint: SOLANA_MAINNET_PIN.susdfrMint,
        oftProgram: SOLANA_MAINNET_PIN.oftProgram,
        oftStorePda: SOLANA_MAINNET_PIN.oftStorePda,
        rateReceiverProgram: SOLANA_MAINNET_PIN.rateReceiverProgram,
        rateStatePda: SOLANA_MAINNET_PIN.rateStatePda,
        ethereumDepositComposer: SOLANA_MAINNET_PIN.ethereumDepositComposer,
        ethereumRedeemComposer: SOLANA_MAINNET_PIN.ethereumRedeemComposer,
        ethereumRateSender: SOLANA_MAINNET_PIN.ethereumRateSender,
        primaryPolicyHash: SOLANA_MAINNET_PIN.primaryPolicyHash,
        ethereumStartBlock: "26540841",
      }),
    });
    expect(buyCfg.secondaryBuyEnabled).toBe(false);
    expect(buyCfg.primaryMintEnabled).toBe(true);

    // Missing ATA -32602 normalized to zero balance on getTokenAccountBalance
    const solUrl = "https://sol-ata-norm-test.invalid";
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: SOLANA_BRIDGE.solanaGenesisHash}), {status: 200}),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({jsonrpc: "2.0", id: 1, error: {code: -32602, message: "Invalid param: could not find account"}}),
          {status: 200},
        ),
      );
    const bal = await forwardSolanaReadRpc(solUrl, "getTokenAccountBalance", [testSolKey(20)]);
    expect(bal).toEqual({
      context: {slot: 0},
      value: {amount: "0", decimals: 6, uiAmount: 0, uiAmountString: "0"},
    });

    // pending_confirmations Iris chunk surfaced instead of silently dropped
    const burnMsg = concat([
      toHex(1, {size: 4}),
      toHex(0, {size: 4}),
      toHex(5, {size: 4}),
      toHex(42n, {size: 32}),
      pad(BASE_BRIDGE.tokenMessengerV2, {size: 32}),
      pad(`0x${Buffer.from(new PublicKey(SOLANA_BRIDGE.solanaTokenMessengerMinterV2).toBytes()).toString("hex")}` as Hex, {size: 32}),
      pad(zeroAddress, {size: 32}),
      toHex(1000, {size: 4}),
      toHex(1000, {size: 4}),
      toHex(1, {size: 4}),
      pad(BASE_BRIDGE.ethereumUsdc, {size: 32}),
      pad(`0x${Buffer.from(new PublicKey(testSolKey(30)).toBytes()).toString("hex")}` as Hex, {size: 32}),
      toHex(500_000_000n, {size: 32}),
      pad(A2, {size: 32}),
      toHex(0n, {size: 32}),
      toHex(0n, {size: 32}),
      toHex(0n, {size: 32}),
    ]) as Hex;
    const pendingChunk = parseAndVerifySolanaIrisMessage(
      {status: "pending_confirmations", message: burnMsg, attestation: "PENDING"},
      A2,
    );
    expect(pendingChunk).toMatchObject({status: "pending", amountUsdc6: "500000000"});
  });
});
