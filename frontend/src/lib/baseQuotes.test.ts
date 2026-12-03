import {describe, expect, it} from "vitest";
import {getAddress, keccak256, pad, toHex, zeroAddress, type Abi, type Address, type Hex} from "viem";
import {
  BASE_BRIDGE,
  baseRecipientWord,
  type BaseBridgeBindings,
} from "./baseBridge";
import {
  BASE_REDEEM,
  baseRedeemExecutorOptions,
} from "./baseRedeem";
import {
  BaseQuoteUnavailable,
  assertBaseCctpBuyQuote,
  assertBaseRedeemQuote,
  computeBaseCctpMaxFee,
  parseBaseCctpBuyQuote,
  parseBaseRedeemQuote,
  prepareBaseCctpBuyQuote,
  prepareBaseRedeemQuote,
} from "./baseQuotes";
import {bridgeJson, type BridgeHead, type BridgeReader} from "./bscBuyQuote";
import {REDEEM_FREEZE_READS, REDEEM_REVIEWED_QUEUE_IMPLEMENTATIONS} from "./bscRedeem";
import {MAINNET_VAULT_PROXY_CODE} from "../test/fixtures/bscBridge";

const ALICE = getAddress("0x9999999999999999999999999999999999999999");
const OFT = getAddress("0x2000000000000000000000000000000000000002");
const BUY_COMPOSER = getAddress("0x3000000000000000000000000000000000000003");
const DEPOSIT_COMPOSER = getAddress("0x4000000000000000000000000000000000000004");
const CURVE_POOL = getAddress("0x5000000000000000000000000000000000000005");
const CURVE_ADAPTER = getAddress("0x6000000000000000000000000000000000000006");
const REDEEM_COMPOSER = getAddress("0x7000000000000000000000000000000000000007");
const STAKE_TARGET = getAddress("0x8000000000000000000000000000000000000008");

const CODES: Record<string, Hex> = {
  [BASE_BRIDGE.ethereumShareAdapter.toLowerCase()]: "0x6001",
  [OFT.toLowerCase()]: "0x6002",
  [BUY_COMPOSER.toLowerCase()]: "0x6003",
  [DEPOSIT_COMPOSER.toLowerCase()]: "0x6004",
  [CURVE_POOL.toLowerCase()]: "0x6005",
  [CURVE_ADAPTER.toLowerCase()]: "0x6006",
  [REDEEM_COMPOSER.toLowerCase()]: "0x6007",
  [BASE_BRIDGE.vault.toLowerCase()]: MAINNET_VAULT_PROXY_CODE,
};

const BINDINGS: BaseBridgeBindings = {
  adapter: BASE_BRIDGE.ethereumShareAdapter,
  oft: OFT,
  buyComposer: BUY_COMPOSER,
  depositComposer: DEPOSIT_COMPOSER,
  curvePool: CURVE_POOL,
  curveAdapter: CURVE_ADAPTER,
  usdcIndex: 0,
  susdfrIndex: 1,
  stakeRouteId: "2",
  ethereumStartBlock: "24000000",
  baseStartBlock: "25000000",
  codeHashes: {
    adapter: keccak256("0x6001"),
    oft: keccak256("0x6002"),
    buyComposer: keccak256("0x6003"),
    depositComposer: keccak256("0x6004"),
    curvePool: keccak256("0x6005"),
    curveAdapter: keccak256("0x6006"),
  },
};

const REDEEM_CFG = {
  bindings: BINDINGS,
  redeem: {
    composer: REDEEM_COMPOSER,
    composerCodeHash: keccak256("0x6007"),
    ethereumStartBlock: 24_000_000n,
  },
};

const NOW_MS = 1_796_130_000_000;
const NOW_SEC = BigInt(Math.floor(NOW_MS / 1000));

function makeReaders(opts: {
  kycAlice?: boolean;
  senderAllowed?: boolean;
  enforcedOptions?: Hex;
  composerPaused?: boolean;
  aliceCode?: Hex;
  balance?: bigint;
  queueMin?: bigint;
} = {}): {eth: BridgeReader; base: BridgeReader} {
  const usdcFirst = BigInt(BASE_BRIDGE.ethereumUsdc) < BigInt(BASE_BRIDGE.usdfr);
  const eth: BridgeReader = {
    chainId: 1,
    async block(num?: bigint): Promise<BridgeHead> {
      return {number: num ?? 26_500_000n, hash: `0x${"aa".repeat(32)}`, timestamp: NOW_SEC - 4n};
    },
    async code(addr: Address) {
      return CODES[addr.toLowerCase()] ?? "0x";
    },
    async storage(_addr: Address, slot: Hex) {
      if (slot.toLowerCase() === REDEEM_FREEZE_READS.implementationSlot.toLowerCase()) {
        const reviewedImpl = [...REDEEM_REVIEWED_QUEUE_IMPLEMENTATIONS.keys()][1]!;
        return pad(reviewedImpl, {size: 32});
      }
      return pad("0x0", {size: 32});
    },
    async read<T>(at: Address, _abi: Abi, name: string, args: readonly unknown[]): Promise<T> {
      const a = at.toLowerCase();
      if (name === "paused") {
        if (a === BUY_COMPOSER.toLowerCase() || a === DEPOSIT_COMPOSER.toLowerCase() || a === REDEEM_COMPOSER.toLowerCase()) {
          return Boolean(opts.composerPaused) as unknown as T;
        }
        return false as unknown as T;
      }
      if (name === "isJurisdictionBlocked") return false as unknown as T;
      if (name === "isAllowed") {
        const who = (args[0] as Address).toLowerCase();
        if (who === ALICE.toLowerCase()) return (opts.kycAlice ?? true) as unknown as T;
        if (who === REDEEM_COMPOSER.toLowerCase() || who === DEPOSIT_COMPOSER.toLowerCase()) return true as unknown as T;
        return false as unknown as T;
      }
      if (name === "modules") {
        return [
          BASE_BRIDGE.usdfr,
          BASE_BRIDGE.compliance,
          getAddress("0x8317736611B542DDb4A820fE344b621A904BdD48"),
        ] as unknown as T;
      }
      if (name === "backingDeficit") return 0n as unknown as T;
      if (name === "idleCustodyShortfall") return 0n as unknown as T;
      if (name === "requireAccrualFresh") return undefined as unknown as T;
      if (name === "senderAllowed") return (opts.senderAllowed ?? true) as unknown as T;
      if (name === "peers") return baseRecipientWord(OFT) as unknown as T;
      if (name === "token") return BASE_BRIDGE.vault as unknown as T;
      if (name === "decimals") return 24 as unknown as T;
      if (name === "sharedDecimals") return 6 as unknown as T;
      if (name === "inboundCapacity") return [0n, 1_000_000_000_000n] as unknown as T;
      if (name === "routes") return [STAKE_TARGET, true, 9500] as unknown as T;
      if (name === "poolKey") {
        return {
          currency0: usdcFirst ? BASE_BRIDGE.ethereumUsdc : BASE_BRIDGE.usdfr,
          currency1: usdcFirst ? BASE_BRIDGE.usdfr : BASE_BRIDGE.ethereumUsdc,
          fee: 375,
          tickSpacing: 4,
          hooks: zeroAddress,
        } as unknown as T;
      }
      if (name === "poolManager") return BASE_BRIDGE.v4PoolManager as unknown as T;
      if (name === "vault") return BASE_BRIDGE.vault as unknown as T;
      if (name === "tokenOut") return BASE_BRIDGE.usdfr as unknown as T;
      if (name === "stake") return true as unknown as T;
      if (name === "quoteExactInputSingle") {
        const p = args[0] as {exactAmount: bigint};
        return [p.exactAmount * 10n ** 12n, 100_000n] as unknown as T;
      }
      if (name === "previewDeposit" || name === "convertToShares") {
        const assets = args[0] as bigint;
        // 1 sUSDfr = $1.04 USDfr => shares24 = assets * 1e6 * 100 / 104
        return ((assets * 10n ** 6n * 100n) / 104n) as unknown as T;
      }
      if (name === "convertToAssets" || name === "previewRedeem") {
        const shares24 = args[0] as bigint;
        return ((shares24 * 104n) / (100n * 10n ** 6n)) as unknown as T;
      }
      if (name === "quoteOFT") {
        const p = args[0] as {amountLD: bigint};
        return [{minAmountLD: 0n, maxAmountLD: 10n ** 30n}, [], {amountSentLD: p.amountLD, amountReceivedLD: p.amountLD}] as unknown as T;
      }
      if (name === "quoteSend") return {nativeFee: 1_200_000_000_000_000n, lzTokenFee: 0n} as unknown as T;
      if (name === "minRedemptionValue") return (opts.queueMin ?? 100n * 10n ** 18n) as unknown as T;
      if (name === "reserveLossExitsLocked" || name === "lmvFreezeActive") return false as unknown as T;
      if (name === "unresolvedPastDueExposure" || name === "unratifiedLmvArmId" || name === "openIncidentId") return 0n as unknown as T;
      throw new Error(`Unexpected eth read ${name} on ${at}`);
    },
  };

  const base: BridgeReader = {
    chainId: 8453,
    async block(num?: bigint): Promise<BridgeHead> {
      return {number: num ?? 64_000_000n, hash: `0x${"bb".repeat(32)}`, timestamp: NOW_SEC - 2n};
    },
    async code(addr: Address) {
      if (addr.toLowerCase() === ALICE.toLowerCase()) return opts.aliceCode ?? "0x";
      return CODES[addr.toLowerCase()] ?? "0x";
    },
    async read<T>(_at: Address, _abi: Abi, name: string, args: readonly unknown[]): Promise<T> {
      if (name === "paused" || name === "isBlocked") return false as unknown as T;
      if (name === "peers") return baseRecipientWord(BASE_BRIDGE.ethereumShareAdapter) as unknown as T;
      if (name === "decimals") return 18 as unknown as T;
      if (name === "sharedDecimals") return 6 as unknown as T;
      if (name === "inboundCapacity" || name === "outboundCapacity") return [0n, 1_000_000_000_000n] as unknown as T;
      if (name === "balanceOf") return (opts.balance ?? 500n * 10n ** 18n) as unknown as T;
      if (name === "enforcedOptions") {
        return (opts.enforcedOptions ?? baseRedeemExecutorOptions(3_000_000n, 400_000n)) as unknown as T;
      }
      if (name === "quoteOFT") {
        const p = args[0] as {amountLD: bigint};
        return [{minAmountLD: 0n, maxAmountLD: 10n ** 30n}, [], {amountSentLD: p.amountLD, amountReceivedLD: p.amountLD}] as unknown as T;
      }
      if (name === "quoteSend") return {nativeFee: 900_000_000_000_000n, lzTokenFee: 0n} as unknown as T;
      throw new Error(`Unexpected base read ${name}`);
    },
  };
  return {eth, base};
}

describe("baseQuotes (Base CCTP V2 buy/mint + BaseRedeemComposer)", () => {
  it("prepares and browser-verifies Base CCTP stake buy and allowlisted 1:1 primary mint quotes", async () => {
    const {eth, base} = makeReaders();
    const stakeInput = {account: ALICE, route: "stake" as const, amountUsdc: 1_000_000_000n, slippageBps: 50n, finality: "standard" as const};
    const stakeQuote = await prepareBaseCctpBuyQuote(BINDINGS, stakeInput, eth, base, {clock: () => NOW_MS});
    expect(stakeQuote.burnTo).toBe(BASE_BRIDGE.tokenMessengerV2);
    expect(stakeQuote.maxFeeUsdc).toBe(0n);
    expect(stakeQuote.minFinalityThreshold).toBe(2000);
    expect(stakeQuote.hookData.length).toBe(2 + 128 * 2);
    expect(stakeQuote.expectedBaseShares18).toBeGreaterThan(950n * 10n ** 18n);

    const parsedStake = parseBaseCctpBuyQuote(JSON.parse(bridgeJson(stakeQuote)), BINDINGS, stakeInput, NOW_MS, NOW_MS + 1000);
    expect(parsedStake.burnCalldata).toBe(stakeQuote.burnCalldata);

    // Tampered calldata must be rejected
    expect(() => assertBaseCctpBuyQuote({...stakeQuote, burnCalldata: toHex("evil")}, BINDINGS, stakeInput)).toThrow(BaseQuoteUnavailable);

    // Fast finality 1:1 primary mint
    const mintInput = {account: ALICE, route: "mint" as const, amountUsdc: 1_000_000_000n, slippageBps: 50n, finality: "fast" as const};
    const mintQuote = await prepareBaseCctpBuyQuote(BINDINGS, mintInput, eth, base, {primaryMintEnabled: true, clock: () => NOW_MS});
    expect(mintQuote.maxFeeUsdc).toBe(computeBaseCctpMaxFee(1_000_000_000n, "fast"));
    expect(mintQuote.minFinalityThreshold).toBe(1000);
    expect(mintQuote.hookData.length).toBe(2 + 96 * 2);
    expect(mintQuote.composer).toBe(DEPOSIT_COMPOSER);
  });

  it("refuses non-allowlisted wallets on 1:1 primary mint and paused composers", async () => {
    const nonAllow = makeReaders({senderAllowed: false});
    await expect(
      prepareBaseCctpBuyQuote(
        BINDINGS,
        {account: ALICE, route: "mint", amountUsdc: 1_000_000_000n, slippageBps: 50n, finality: "standard"},
        nonAllow.eth,
        nonAllow.base,
        {primaryMintEnabled: true, clock: () => NOW_MS},
      ),
    ).rejects.toThrow(/not allowlisted/);

    const paused = makeReaders({composerPaused: true});
    await expect(
      prepareBaseCctpBuyQuote(
        BINDINGS,
        {account: ALICE, route: "stake", amountUsdc: 1_000_000_000n, slippageBps: 50n, finality: "standard"},
        paused.eth,
        paused.base,
        {clock: () => NOW_MS},
      ),
    ).rejects.toThrow(/paused/);
  });

  it("prepares and verifies Base 1:1 queue redemption quotes and fails closed on non-KYC, insufficient enforced options, or non-EOA wallets", async () => {
    const {eth, base} = makeReaders();
    const redeemInput = {
      account: ALICE,
      amount: 200n * 10n ** 18n,
      maxCctpFeeBps: 0n,
      minFinalityThreshold: BASE_REDEEM.cctpStandardThreshold,
      floor: 990_000_000_000_000_000n,
    };
    const q = await prepareBaseRedeemQuote(REDEEM_CFG, redeemInput, eth, base, () => NOW_MS);
    expect(q.parReceiptUsdc).toBe(208_000_000n); // 200 sUSDfr * 1.04 = $208 USDC
    expect(q.parMeetsFloor).toBe(true);
    expect(q.send.extraOptions).toBe("0x");

    const parsed = parseBaseRedeemQuote(JSON.parse(bridgeJson(q)), REDEEM_COMPOSER, redeemInput, NOW_MS, NOW_MS + 1000);
    expect(parsed.send.composeMsg).toBe(q.send.composeMsg);
    expect(() => assertBaseRedeemQuote({...q, send: {...q.send, extraOptions: "0x1234"}}, REDEEM_COMPOSER, redeemInput)).toThrow();

    // Non-KYC wallet fails closed with clear Curve guidance
    const noKyc = makeReaders({kycAlice: false});
    await expect(prepareBaseRedeemQuote(REDEEM_CFG, redeemInput, noKyc.eth, noKyc.base, () => NOW_MS)).rejects.toThrow(/not KYC-verified/);

    // Insufficient enforced compose gas (pre-FRV-BASE-02 2.5M < 3.0M) fails closed!
    const oldGas = makeReaders({enforcedOptions: baseRedeemExecutorOptions(2_500_000n, 400_000n)});
    await expect(prepareBaseRedeemQuote(REDEEM_CFG, redeemInput, oldGas.eth, oldGas.base, () => NOW_MS)).rejects.toThrow(/3,000,000 compose gas/);

    // Smart contract wallet fails closed
    const scWallet = makeReaders({aliceCode: "0x6001"});
    await expect(prepareBaseRedeemQuote(REDEEM_CFG, redeemInput, scWallet.eth, scWallet.base, () => NOW_MS)).rejects.toThrow(/standard wallets only/);
  });
});
