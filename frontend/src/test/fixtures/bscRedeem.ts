import {keccak256, type Abi, type Address, type Hex} from "viem";
import {parseBindings, recipientWord, type BridgeBindings} from "@/lib/bscBridge";
import {bridgeNetworkFor} from "@/lib/bscNetworks";
import type {BridgeHead, BridgeReader} from "@/lib/bscBuyQuote";
import {MAINNET_BSC_REDEEM_COMPOSER, REDEEM, REDEEM_COMPOSER_BINDINGS as B, REDEEM_FREEZE_READS} from "@/lib/bscRedeem";
import {MAINNET_VAULT_PROXY_CODE} from "./bscBridge";

export const OWNER = "0x9999999999999999999999999999999999999999" as Address;
export const COMPOSER = MAINNET_BSC_REDEEM_COMPOSER;
export const NOW = 1_795_000_000_000;
export const ETH_HEAD = 26_500_000n;
export const BSC_HEAD = 133_000_000n;
export const CODE = "0x6001600055" as const;
export const COMPOSER_CODE = "0x6002600055" as const;
export const GUID = `0x${"ab".repeat(32)}` as Hex;
/** The draft deployment's `minReturnCredit` (`bsc-redeem-mainnet.draft.json`): 0.001 ETH. */
export const MIN_RETURN_CREDIT = 10n ** 15n;
/** The prepared enforced SEND_AND_CALL options (FA-X3-01, review L-04): lzReceive 400,000 (the default, pending the owner's
 *  answer) or 300,000 (the alternative), then lzCompose index 0 with 2,500,000 gas and 0.001 ETH. Copied from
 *  governance/FA-X3-01_ENFORCED_OPTIONS_UNSIGNED.json and its 300k alternative. */
export const ENFORCED_400K = "0x00030100110100000000000000000000000000061a80010023030000000000000000000000000000002625a0000000000000000000038d7ea4c68000" as Hex;
export const ENFORCED_300K = "0x000301001101000000000000000000000000000493e0010023030000000000000000000000000000002625a0000000000000000000038d7ea4c68000" as Hex;
/** The enforced SEND_AND_CALL entry toward Ethereum that step 3 set on 24 November 2026, byte for byte as the step-3
 *  readback recorded it and as `bsc-bridge/test/fixtures/fa-x3-01-enforced-options.unsigned.json` seals it: lzReceive
 *  400,000, then lzCompose index 0 with 3,000,000 gas and 0.001 ETH. Under W-D1 this is what every redemption carries. */
export const ENFORCED_LIVE = "0x00030100110100000000000000000000000000061a80010023030000000000000000000000000000002dc6c0000000000000000000038d7ea4c68000" as Hex;
/** The queue's `minRedemptionValue()`: $1 of realized USDfr (the contract's default). */
export const QUEUE_MINIMUM = 10n ** 18n;
/** The v2 deployment's queue implementation, as its ERC-1967 slot holds it. */
export const QUEUE_IMPLEMENTATION_WORD = "0x000000000000000000000000f37cce1ff57f91504252c6cbb9ca9c481c80d9c1" as Hex;

/** Live mainnet adapter and OFT, so the composer's reviewed `shareAdapter` matches the bindings. */
export function redeemBindings(): BridgeBindings {
  const names = ["adapter", "oft", "buyComposer", "depositComposer", "directRoute", "stakeRoute", "usdtSwapper", "v3Quoter"];
  return parseBindings({adapter: B.shareAdapter, oft: "0xde6dDBFEbbEe79B5261A728d227ab3068fb21794", buyComposer: "0x3333333333333333333333333333333333333333",
    depositComposer: "0x4444444444444444444444444444444444444444", directRoute: "0x5555555555555555555555555555555555555555", stakeRoute: "0x6666666666666666666666666666666666666666",
    usdtSwapper: "0x7777777777777777777777777777777777777777", v3Quoter: "0x8888888888888888888888888888888888888888", directRouteId: "1", stakeRouteId: "2",
    ethereumStartBlock: "26378419", bscStartBlock: "132616430", codeHashes: Object.fromEntries(names.map(k => [k, keccak256(CODE)]))}, bridgeNetworkFor("ethereum-bsc-mainnet"));
}
export function redeemConfig() {
  return {bindings: redeemBindings(), redeem: {composer: COMPOSER, composerCodeHash: keccak256(COMPOSER_CODE), ethereumStartBlock: 26_378_419n},
    ethereumRpc: "https://ethereum.invalid/credential-must-not-leak", bscRpc: "https://bsc.invalid/credential-must-not-leak"};
}

type Value = unknown | ((args: readonly unknown[]) => unknown);
/** A two-chain fake for the BridgeReader interface: values keyed by `address:function`, every read recorded. */
export class FakeChain implements BridgeReader {
  readonly calls: {at: Address; name: string; args: readonly unknown[]; block: bigint}[] = [];
  readonly values = new Map<string, Value>();
  readonly codes = new Map<string, Hex | undefined>();
  /** Every runtime-code read, so a test can assert what was not read. */
  readonly codeCalls: Address[] = [];
  /** Storage words by `address:slot`; a value that is an Error is thrown. */
  readonly words = new Map<string, Hex | Error>();
  readonly storageCalls: {at: Address; slot: Hex}[] = [];
  head: BridgeHead;
  blocks = new Map<bigint, BridgeHead>();
  reorg = false;
  constructor(readonly chainId: number, number: bigint) {
    this.head = {number, hash: `0x${(chainId === 1 ? "11" : "22").repeat(32)}`, timestamp: BigInt(NOW / 1000)};
  }
  set(at: Address, name: string, value: Value) {this.values.set(`${at.toLowerCase()}:${name}`, value); return this;}
  async block(number?: bigint) {
    if (number === undefined) return this.head;
    if (number === this.head.number) return this.reorg ? {...this.head, hash: `0x${"ff".repeat(32)}` as Hex} : this.head;
    return this.blocks.get(number) ?? {number, hash: `0x${number.toString(16).padStart(64, "0")}` as Hex, timestamp: this.head.timestamp - (this.head.number - number)};
  }
  async code(at: Address) {this.codeCalls.push(at); return this.codes.has(at.toLowerCase()) ? this.codes.get(at.toLowerCase()) : CODE;}
  async storage(at: Address, slot: Hex) {
    this.storageCalls.push({at, slot});
    const key = `${at.toLowerCase()}:${slot.toLowerCase()}`;
    if (!this.words.has(key)) throw new Error(`Unexpected storage read ${key}`);
    const v = this.words.get(key)!;
    if (v instanceof Error) throw v;
    return v;
  }
  async read<T>(at: Address, _abi: Abi, name: string, args: readonly unknown[], block: bigint): Promise<T> {
    this.calls.push({at, name, args, block});
    const key = `${at.toLowerCase()}:${name}`;
    if (!this.values.has(key)) throw new Error(`Unexpected read ${key}`);
    const v = this.values.get(key);
    const out = typeof v === "function" ? (v as (a: readonly unknown[]) => unknown)(args) : v;
    if (out instanceof Error) throw out;
    return out as T;
  }
}

/** Both chains in the reviewed, healthy state: a KYC-verified owner redeeming 10 sUSDfr. */
export function healthyChains() {
  const config = redeemConfig(), b = config.bindings;
  const eth = new FakeChain(1, ETH_HEAD), bsc = new FakeChain(56, BSC_HEAD);
  eth.codes.set(COMPOSER.toLowerCase(), COMPOSER_CODE);
  eth.codes.set(B.vault.toLowerCase(), MAINNET_VAULT_PROXY_CODE);
  eth.codes.set(OWNER.toLowerCase(), undefined);
  bsc.codes.set(OWNER.toLowerCase(), undefined);
  const composerViews: Record<string, unknown> = {endpoint: B.endpoint, shareAdapter: B.shareAdapter, shares: B.vault, usdfr: B.usdfr, usdc: B.usdc, usdt: B.usdt,
    controller: B.controller, queue: B.queue, usdtPool: B.usdtPool, router: B.router, quoter: B.quoter, compliance: B.compliance, bscEid: B.bscEid, swapFee: B.swapFee,
    minUsdtPerUsdfrFloor: REDEEM.minFloor, MAX_MIN_USDT_PER_USDFR: REDEEM.maxFloor, PAR_EXCLUSIVITY: REDEEM.exclusivitySeconds, paused: false, lastUnpausedAt: 0n,
    minReturnCredit: MIN_RETURN_CREDIT, MIN_QUEUE_GAS: REDEEM.minQueueGas};
  for (const [k, v] of Object.entries(composerViews)) eth.set(COMPOSER, k, v);
  eth.set(b.adapter, "paused", false).set(b.adapter, "peers", recipientWord(b.oft)).set(b.adapter, "inboundCapacity", [0n, 10n ** 13n]);
  eth.set(B.compliance, "isAllowed", () => true).set(B.compliance, "isJurisdictionBlocked", false);
  // 1 sUSDfr is worth 1.04 USDfr; USDC to USDT at 1.0007; Stargate keeps 20 bps.
  eth.set(B.vault, "convertToAssets", (a: readonly unknown[]) => (a[0] as bigint) * 104n / 100n / 10n ** 6n);
  eth.set(B.vault, "previewRedeem", (a: readonly unknown[]) => (a[0] as bigint) * 104n / 100n / 10n ** 6n);
  eth.set(B.quoter, "quoteExactInputSingle", (a: readonly unknown[]) => [(a[0] as {amountIn: bigint}).amountIn * 10_007n / 10_000n, 0n, 0, 0n]);
  eth.set(B.usdtPool, "quoteOFT", (a: readonly unknown[]) => {const p = a[0] as {amountLD: bigint}; return [{minAmountLD: 0n, maxAmountLD: 10n ** 15n}, [], {amountSentLD: p.amountLD, amountReceivedLD: p.amountLD * 9_980n / 10_000n}];});
  eth.set(B.usdtPool, "quoteSend", {nativeFee: 4n * 10n ** 14n, lzTokenFee: 0n});
  bsc.set(b.oft, "paused", false).set(b.oft, "isBlocked", false).set(b.oft, "peers", recipientWord(b.adapter)).set(b.oft, "outboundCapacity", [0n, 10n ** 13n]);
  bsc.set(b.oft, "balanceOf", 100n * 10n ** 18n);
  // The live enforced SEND_AND_CALL entry since step 3 (24 November 2026); the site adds no options of its own (W-D1).
  bsc.set(b.oft, "enforcedOptions", ENFORCED_LIVE);
  // BP-RC-01: the queue's minimum admission value. BA-E1-04: no reserve loss lock, the reviewed v2 queue implementation.
  eth.set(B.queue, "minRedemptionValue", QUEUE_MINIMUM).set(B.queue, "paused", false);
  eth.set(B.vault, "paused", false);
  eth.set(REDEEM_FREEZE_READS.reserves, "reserveLossExitsLocked", false).set(REDEEM_FREEZE_READS.reserves, "requireAccrualFresh", undefined);
  eth.words.set(`${B.queue.toLowerCase()}:${REDEEM_FREEZE_READS.implementationSlot}`, QUEUE_IMPLEMENTATION_WORD);
  bsc.set(b.oft, "quoteOFT", (a: readonly unknown[]) => {const p = a[0] as {amountLD: bigint}; return [{minAmountLD: 0n, maxAmountLD: 10n ** 25n}, [], {amountSentLD: p.amountLD, amountReceivedLD: p.amountLD}];});
  bsc.set(b.oft, "quoteSend", {nativeFee: 3n * 10n ** 15n, lzTokenFee: 0n});
  return {config, eth, bsc};
}
