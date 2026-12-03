// @vitest-environment node
import {afterEach, describe, expect, it, vi} from "vitest";
import {
  concat,
  encodeErrorResult,
  encodeFunctionResult,
  getAddress,
  keccak256,
  pad,
  parseAbi,
  toHex,
  type Address,
  type Hex,
} from "viem";
import {
  BASE_BRIDGE,
  BASE_MAINNET_PIN,
  CURVE_RATE_ADAPTER_ABI,
  baseBindingId,
  baseDepositHookData,
  baseRecipientWord,
  baseSharesFromEthereum,
  buildBaseCctpBurnCalldata,
  decodeBaseComposerError,
} from "./baseBridge";
import {
  loadBaseReadTargets,
  resetBaseRedeemStatusRateLimits,
} from "./baseFeatures.server";
import {
  assertBaseCctpBuyQuote,
  computeBaseCctpMaxFee,
  type BaseCctpBuyInput,
  type BaseCctpBuyQuote,
} from "./baseQuotes";
import {decodeBaseRedeemWriteError} from "./baseRedeem";
import {waitBaseReceipt} from "./baseWallet";
import {loadBaseBuyRecords, loadBaseRedeemRecords} from "./baseJournal";
import {BSC_BUY_ERRORS, bscErrorMessage} from "./bscBridgeError";
import {isPrivateOrReservedHost} from "./serverHostGuard.server";
import {
  forwardSolanaReadRpc,
  resetSolanaGenesisCacheForTests,
} from "./solanaFeatures.server";
import {SOLANA_BRIDGE} from "./solanaBridge";
import {POST as postBaseBuyStatus} from "@/app/api/base/buy/status/route";
import {POST as postBaseBuyQuote} from "@/app/api/base/buy/quote/route";

const A3 = getAddress("0x3000000000000000000000000000000000000003");
const OWNER = getAddress("0x9999999999999999999999999999999999999999");

const H1 = keccak256("0x11");
const H2 = keccak256("0x22");
const TX_HASH = `0x${"cd".repeat(32)}` as Hex;
const ATTESTATION = `0x${"ee".repeat(130)}` as Hex;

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

function buildRefundCctpMessage(composer: Address, recipient: Address, amount: bigint): Hex {
  const burnBody = concat([
    toHex(1, {size: 4}),
    pad(BASE_BRIDGE.ethereumUsdc, {size: 32}),
    baseRecipientWord(recipient),
    toHex(amount, {size: 32}),
    baseRecipientWord(composer),
    toHex(0n, {size: 32}),
    toHex(0n, {size: 32}),
    toHex(0n, {size: 32}),
  ]);
  return concat([
    toHex(1, {size: 4}),
    toHex(0, {size: 4}),
    toHex(6, {size: 4}),
    pad("0x09", {size: 32}),
    baseRecipientWord(BASE_BRIDGE.tokenMessengerV2),
    baseRecipientWord(BASE_BRIDGE.tokenMessengerV2),
    pad("0x00", {size: 32}),
    toHex(2000, {size: 4}),
    toHex(2000, {size: 4}),
    burnBody,
  ]) as Hex;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetBaseRedeemStatusRateLimits();
  resetSolanaGenesisCacheForTests();
});

describe("Round 3 Base, BSC, Solana & Security regressions", () => {
  it("never returns undefined from bscErrorMessage or Base decoders on Solidity Error(string), Panic(uint256), or Curve/OFT custom errors (R3-H2/M3)", () => {
    const stdErrAbi = parseAbi(["error Error(string)", "error Panic(uint256)"]);
    const curveSlippageRevert = encodeErrorResult({
      abi: stdErrAbi,
      errorName: "Error",
      args: ["Exchange resulted in fewer coins than expected from https://secret.rpc.invalid/key"],
    });
    const panicRevert = encodeErrorResult({abi: stdErrAbi, errorName: "Panic", args: [0x11n]});
    const rateStaleRevert = encodeErrorResult({
      abi: CURVE_RATE_ADAPTER_ABI,
      errorName: "RateAdapter_Stale",
      args: [100_000n, 86_400n],
    });
    const blockedRevert = encodeErrorResult({
      abi: BSC_BUY_ERRORS,
      errorName: "AddressBlocked",
      args: [OWNER],
    });

    const bscMsg = bscErrorMessage({data: curveSlippageRevert});
    expect(typeof bscMsg).toBe("string");
    expect(bscMsg).toContain("Exchange resulted in fewer coins");
    expect(bscMsg).not.toContain("secret.rpc.invalid");
    expect(bscErrorMessage({data: panicRevert})).toMatch(/internal panic/i);
    expect(bscErrorMessage({data: rateStaleRevert})).toMatch(/stale/i);

    const baseComposerMsg = decodeBaseComposerError({data: curveSlippageRevert});
    expect(baseComposerMsg).toContain("Exchange resulted in fewer coins");
    expect(baseComposerMsg).not.toContain("secret.rpc.invalid");
    expect(decodeBaseComposerError({data: panicRevert})).toMatch(/internal panic/i);

    const baseRedeemStr = decodeBaseRedeemWriteError({data: curveSlippageRevert});
    expect(baseRedeemStr.message).toContain("Exchange resulted in fewer coins");
    expect(baseRedeemStr.message).not.toContain("secret.rpc.invalid");
    expect(decodeBaseRedeemWriteError({data: rateStaleRevert}).message).toMatch(/stale/i);
    expect(decodeBaseRedeemWriteError({data: blockedRevert}).message).toMatch(/compliance hold/i);
  });

  it("supports refundToBase domain-0 self-claim lookup in /api/base/buy/status, adds messageTransmitterV2 in Buy-only targets, and enforces BASE_CURVE_ENABLED=false (R3-M2/Sec-M1)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_BASE_BUY", "true");
    vi.stubEnv("BASE_BUY_ENABLED", "true");
    vi.stubEnv("BASE_CURVE_ENABLED", "false");
    vi.stubEnv("BASE_BUY_DEPLOYMENT_JSON", JSON.stringify(BUY_BINDINGS));
    vi.stubEnv("BASE_ETHEREUM_RPC_URL", "https://eth-r3m2.invalid");
    vi.stubEnv("BASE_RPC_URL", "https://base-r3m2.invalid");

    // Buy-only targets MUST include messageTransmitterV2 (for refundToBase Base self-claim) and MUST exclude Curve when BASE_CURVE_ENABLED=false!
    const {targets} = loadBaseReadTargets();
    const lower = new Set(targets.map((t) => t.toLowerCase()));
    expect(lower.has(BASE_BRIDGE.messageTransmitterV2.toLowerCase())).toBe(true);
    expect(lower.has(BUY_BINDINGS.curvePool.toLowerCase())).toBe(false);
    expect(lower.has(BUY_BINDINGS.curveAdapter.toLowerCase())).toBe(false);

    // /api/base/buy/status supports {refundEthTxHash} domain-0 lookup from buyComposer/depositComposer
    const refundMsg = buildRefundCctpMessage(BASE_MAINNET_PIN.depositComposer, OWNER, 250_000_000n);
    const usedAbi = parseAbi(["function usedNonces(bytes32) view returns (uint256)"]);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(`${BASE_BRIDGE.irisApiUrl}/v2/messages/0?`)) {
        return new Response(
          JSON.stringify({messages: [{status: "complete", message: refundMsg, attestation: ATTESTATION}]}),
          {status: 200},
        );
      }
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {id: number; method: string};
      if (url.startsWith("https://base-r3m2.invalid")) {
        if (rpc.method === "eth_chainId") return new Response(JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: "0x2105"}), {status: 200});
        if (rpc.method === "eth_call") {
          return new Response(
            JSON.stringify({jsonrpc: "2.0", id: rpc.id, result: encodeFunctionResult({abi: usedAbi, functionName: "usedNonces", result: 0n})}),
            {status: 200},
          );
        }
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    const refundRes = await postBaseBuyStatus(
      new Request("https://forestroadvault.com/api/base/buy/status", {
        method: "POST",
        headers: {"content-type": "application/json", origin: "https://forestroadvault.com", host: "forestroadvault.com"},
        body: JSON.stringify({refundEthTxHash: TX_HASH}),
      }),
    );
    expect(refundRes.status).toBe(200);
    expect(await refundRes.json()).toMatchObject({
      ok: true,
      iris: {status: "complete", composer: BASE_MAINNET_PIN.depositComposer, baseMinted: false},
    });

    // POST /api/base/buy/quote honors BASE_CURVE_ENABLED=false and returns 503 BEFORE 403 when RPC missing
    vi.stubEnv("BASE_RPC_URL", "");
    const noRpcForeign = await postBaseBuyQuote(
      new Request("https://forestroadvault.com/api/base/buy/quote", {
        method: "POST",
        headers: {"content-type": "application/json", origin: "https://evil.example", host: "forestroadvault.com"},
        body: JSON.stringify({account: OWNER, amountUsdc: "100000000", slippageBps: "50", finality: "standard"}),
      }),
    );
    expect(noRpcForeign.status).toBe(503);
  });

  it("enforces deadline and returnNativeFeeWei in assertBaseCctpBuyQuote, rejects non-numeric journal fields, and makes waitBaseReceipt resilient (R3-M6/L3/L5)", async () => {
    const ethTs = 1_795_000_000n;
    const nowMs = Number(ethTs) * 1000;
    const amountUsdc = 100_000_000n;
    const maxFeeUsdc = computeBaseCctpMaxFee(amountUsdc, "standard");
    const expectedShares24 = 100n * 10n ** 24n;
    const minShares24 = (expectedShares24 * 9950n) / 10_000n;
    const validDeadline = ethTs + BASE_BRIDGE.cctpDeadlineSeconds;
    const makeQuote = (deadline: bigint, returnNativeFeeWei: bigint): BaseCctpBuyQuote => {
      const hookData = baseDepositHookData(OWNER, minShares24, deadline);
      const burn = buildBaseCctpBurnCalldata({
        amountUsdc,
        composer: BUY_BINDINGS.depositComposer,
        maxFeeUsdc,
        minFinalityThreshold: BASE_BRIDGE.cctpStandardFinality,
        hookData,
      });
      return {
        version: 1,
        binding: baseBindingId(BUY_BINDINGS),
        account: OWNER,
        route: "mint",
        routeId: 0n,
        composer: BUY_BINDINGS.depositComposer,
        amountUsdc,
        maxFeeUsdc,
        netUsdc: amountUsdc - maxFeeUsdc,
        minFinalityThreshold: BASE_BRIDGE.cctpStandardFinality,
        slippageBps: 50n,
        expectedShares24,
        expectedBaseShares18: baseSharesFromEthereum(expectedShares24),
        minimumShares24: minShares24,
        minimumBaseShares18: baseSharesFromEthereum(minShares24),
        sharePriceUsd18: 10n ** 18n,
        returnNativeFeeWei,
        deadline,
        hookData,
        burnTo: burn.to,
        burnCalldata: burn.data,
        ethereumBlock: {number: 26_500_000n, hash: H1, timestamp: ethTs},
        baseBlock: {number: 64_000_000n, hash: H2, timestamp: ethTs},
        createdAt: nowMs,
        expiresAt: nowMs + BASE_BRIDGE.quoteLifetimeMs,
      };
    };
    const input: BaseCctpBuyInput = {account: OWNER, route: "mint", amountUsdc, slippageBps: 50n, finality: "standard"};
    expect(() => assertBaseCctpBuyQuote(makeQuote(validDeadline, 10n ** 15n), BUY_BINDINGS, input)).not.toThrow();
    expect(() => assertBaseCctpBuyQuote(makeQuote(1n, 10n ** 15n), BUY_BINDINGS, input)).toThrow(/deadline|fee/i);
    expect(() => assertBaseCctpBuyQuote(makeQuote(validDeadline, 0n), BUY_BINDINGS, input)).toThrow(/deadline|fee/i);

    // R3-L3: baseJournal rejects corrupted non-decimal uint fields in storage
    const store = new Map<string, string>();
    store.set(
      `frv-base-cctp-buy-v1:${OWNER.toLowerCase()}`,
      JSON.stringify([
        {
          txHash: TX_HASH,
          account: OWNER,
          route: "mint",
          composer: A3,
          amountUsdc: "not-a-number",
          expectedBaseShares18: "100",
          returnNativeFeeWei: "1000",
          deadline: "1795003600",
          finality: "standard",
          createdAt: nowMs,
        },
      ]),
    );
    store.set(
      `frv-base-redeem-v1:${OWNER.toLowerCase()}`,
      JSON.stringify([
        {
          txHash: TX_HASH,
          account: OWNER,
          amount: "-5",
          floor: "990000000000000000",
          cctpMode: "standard",
          composer: A3,
          createdAt: nowMs,
        },
      ]),
    );
    const origWindow = (globalThis as {window?: unknown}).window;
    (globalThis as {window?: unknown}).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
    };
    try {
      expect(loadBaseBuyRecords(OWNER)).toEqual([]);
      expect(loadBaseRedeemRecords(OWNER)).toEqual([]);
    } finally {
      (globalThis as {window?: unknown}).window = origWindow;
    }

    // R3-L5: waitBaseReceipt survives a transient RPC error AND does not abort if the wallet switched to Ethereum
    let calls = 0;
    const outcome = await waitBaseReceipt(
      {
        request: async () => "0x1", // Wallet already switched to Ethereum!
      },
      TX_HASH,
      {
        pollMs: 1,
        timeoutMs: 1_000,
        sleep: async () => undefined,
        readRpc: async ({method}) => {
          calls += 1;
          if (calls === 1) throw new Error("Transient 502");
          if (method === "eth_getTransactionReceipt") {
            return {transactionHash: TX_HASH, blockNumber: "0x10", blockHash: H1, status: "0x1"};
          }
          if (method === "eth_blockNumber") return "0x11";
          if (method === "eth_getBlockByNumber") return {hash: H1};
          throw new Error(`Unexpected ${method}`);
        },
      },
    );
    expect(outcome).toBe("success");
    expect(calls).toBeGreaterThanOrEqual(4);
  });

  it("blocks single-label dotless and RFC 5737 hosts in serverHostGuard and races clientSignal on Solana cold genesis probe (Sec-L2/I2, Sol-L3)", async () => {
    for (const bad of [
      "metadata",
      "kubernetes",
      "redis",
      "192.0.2.1",
      "198.51.100.1",
      "203.0.113.1",
      "[2001:2::1]",
      "[2001:10::1]",
      "[2001:20::1]",
    ]) {
      expect(isPrivateOrReservedHost(bad)).toBe(true);
    }
    expect(isPrivateOrReservedHost("base-mainnet.g.alchemy.com")).toBe(false);
    expect(isPrivateOrReservedHost("2606:4700:4700::1111")).toBe(false);

    // Sol-L3: First caller aborts immediately while genesis probe is slow; second caller completes cleanly
    const solUrl = "https://sol-r3l3-race.invalid";
    let releaseGenesis!: () => void;
    const gate = new Promise<void>((r) => { releaseGenesis = r; });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {method: string};
      if (body.method === "getGenesisHash") {
        await gate;
        return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: SOLANA_BRIDGE.solanaGenesisHash}), {status: 200});
      }
      return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: {value: null}}), {status: 200});
    });

    const ac1 = new AbortController();
    const p1 = forwardSolanaReadRpc(solUrl, "getAccountInfo", [SOLANA_BRIDGE.solanaUsdcMint], undefined, ac1.signal);
    const p2 = forwardSolanaReadRpc(solUrl, "getAccountInfo", [SOLANA_BRIDGE.solanaUsdcMint]);
    ac1.abort();
    await expect(p1).rejects.toThrow(/solana_rpc_aborted/);
    releaseGenesis();
    await expect(p2).resolves.toEqual({value: null});
  });
});
