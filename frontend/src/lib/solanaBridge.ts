/**
 * Exact Solana-native sUSDfr bridge, Circle CCTP V2 (Domain 5 <-> Domain 0), LayerZero V2 (EID 30168),
 * Meteora DLMM, Kamino Lend V2 (Path A), and Jupiter Lend v2 (Path B) switches, decoders, and codecs.
 *
 * Every build switch defaults strictly OFF (`=== "true"` on Ethereum mainnet `NEXT_PUBLIC_CHAIN_ID=1` only).
 * Zero wallet, transport, or deployment side effects.
 */
import {PublicKey} from "@solana/web3.js";
import {encodeAbiParameters, getAddress, isAddress, zeroAddress, type Address, type Hex} from "viem";
import {getAssociatedTokenAddressSync} from "./solanaToken";

export const SOLANA_BRIDGE = {
  ethereumChain: 1,
  solanaCluster: "mainnet-beta",
  solanaGenesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  ethereumEid: 30101,
  solanaEid: 30168,
  ethereumCctpDomain: 0,
  solanaCctpDomain: 5,
  cctpFastFinality: 1000,
  cctpStandardFinality: 2000,
  maxCctpFeeBps: 300n,
  solanaDecimals: 6,
  sharedDecimals: 6,
  usdcDecimals: 6,
  minDepositUsdc: 1_000_000_000n, // 1,000 USDC (D-S5)
  maxRelayerFeeUsdc: 25_000_000n, // 25 USDC hard cap (D-S5)
  minRedeemShares: 100_000_000n, // 100 sUSDfr (D-S5)
  rateMaxStalenessSec: 129_600n, // 36 hours
  ethereumShareAdapter: getAddress("0x9022D706D15273865DbF3deAa34d0DdC465524aB"),
  ethereumUsdc: getAddress("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"),
  ethereumTokenMessengerV2: getAddress("0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d"),
  ethereumMessageTransmitterV2: getAddress("0x81D40F21F12A8F0E3252Bccb954D722d4c464B64"),
  solanaUsdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  solanaMessageTransmitterV2: "CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC",
  solanaTokenMessengerMinterV2: "CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe",
  solanaOpsSafeVault: "AybcEps9z8eUug3ct6L7KkLMH3SVG2Ss3dRVya7ave9n",
  solanaOpsSafeMultisig: "EbQvdfaBD4XvLRstremkjNdTtkKVBkR6av1kwRaXLEn4",
  kaminoKlendProgram: "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD",
  kaminoScopeProgram: "HFn8GnPADiny6XqUoWE8uRPPxb29ikn4yTuPa9MF2fWJ",
  jupiterLendingProgram: "jup3YeL8QhtSx1e253b2FDvsMNC87fDrgQZivbrndc9",
  jupiterLiquidityProgram: "jupeiUmn818Jg1ekPURTpr4mFo29p46vygyykFJ3wZC",
  jupiterVaultsProgram: "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi",
  jupiterOracleProgram: "jupnw4B6Eqs7ft6rxpzYLJZYSnrpRgPcr589n5Kv4oc",
  meteoraDlmmProgram: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
  irisApiUrl: "https://iris-api.circle.com",
  solanaExplorer: "https://solscan.io",
  ethereumExplorer: "https://etherscan.io",
} as const;

export const SOLANA_RATE_STATE_DISCRIMINATOR = new Uint8Array([252, 65, 187, 229, 155, 30, 161, 149]);
export const SOLANA_RATE_STATE_BYTE_LEN = 376;

export type SolanaBridgeBindings = {
  susdfrMint: string;
  oftProgram: string;
  oftStorePda: string;
  rateReceiverProgram: string;
  rateStatePda: string;
  meteoraPool: string;
  ethereumDepositComposer: Address;
  ethereumBuyComposer: Address;
  ethereumRedeemComposer: Address;
  ethereumRateSender: Address;
  primaryPolicyHash: Hex;
};

export type SolanaKaminoMarketConfig = {
  lendingMarket: string;
  susdfrReserve: string;
  usdcReserve: string;
  scopePriceFeed: string;
  liquidationThresholdBps: number;
  borrowLtvBps: number;
  lendingOpen: boolean;
  borrowingOpen: boolean;
};

export type SolanaJupiterMarketConfig = {
  vaultAddress: string;
  vaultConfig: string;
  oracleFeed: string;
  liquidationThresholdBps: number;
  borrowLtvBps: number;
  lendingOpen: boolean;
  borrowingOpen: boolean;
};

export type SolanaMarketsConfig = {
  susdfrMint: string;
  rateStatePda: string;
  kamino: SolanaKaminoMarketConfig | null;
  jupiter: SolanaJupiterMarketConfig | null;
};

/** Solana secondary buy / Meteora swap UI (strictly default OFF). */
export function solanaBuyBuildEnabled(env?: Readonly<Record<string, string | undefined>>): boolean {
  const buy = env ? env.NEXT_PUBLIC_SOLANA_BUY : process.env.NEXT_PUBLIC_SOLANA_BUY;
  const chain = env ? env.NEXT_PUBLIC_CHAIN_ID : process.env.NEXT_PUBLIC_CHAIN_ID;
  return buy === "true" && chain === String(SOLANA_BRIDGE.ethereumChain);
}

/** Solana institutional 1:1 primary mint via SolanaCctpDepositComposer (strictly default OFF). */
export function solanaPrimaryMintBuildEnabled(env?: Readonly<Record<string, string | undefined>>): boolean {
  const mint = env ? env.NEXT_PUBLIC_SOLANA_PRIMARY_MINT : process.env.NEXT_PUBLIC_SOLANA_PRIMARY_MINT;
  return solanaBuyBuildEnabled(env) && mint === "true";
}

/** Solana sUSDfr redemption UI (strictly default OFF). */
export function solanaRedeemBuildEnabled(env?: Readonly<Record<string, string | undefined>>): boolean {
  const redeem = env ? env.NEXT_PUBLIC_SOLANA_REDEEM : process.env.NEXT_PUBLIC_SOLANA_REDEEM;
  const chain = env ? env.NEXT_PUBLIC_CHAIN_ID : process.env.NEXT_PUBLIC_CHAIN_ID;
  return redeem === "true" && chain === String(SOLANA_BRIDGE.ethereumChain);
}

/** Kamino Lend V2 isolated market surface (Path A, strictly default OFF). */
export function solanaKaminoMarketBuildEnabled(env?: Readonly<Record<string, string | undefined>>): boolean {
  const kamino = env ? env.NEXT_PUBLIC_SOLANA_KAMINO_MARKET : process.env.NEXT_PUBLIC_SOLANA_KAMINO_MARKET;
  const chain = env ? env.NEXT_PUBLIC_CHAIN_ID : process.env.NEXT_PUBLIC_CHAIN_ID;
  return kamino === "true" && chain === String(SOLANA_BRIDGE.ethereumChain);
}

/** Jupiter Lend v2 isolated vault surface (Path B, strictly default OFF). */
export function solanaJupiterMarketBuildEnabled(env?: Readonly<Record<string, string | undefined>>): boolean {
  const jup = env ? env.NEXT_PUBLIC_SOLANA_JUPITER_MARKET : process.env.NEXT_PUBLIC_SOLANA_JUPITER_MARKET;
  const chain = env ? env.NEXT_PUBLIC_CHAIN_ID : process.env.NEXT_PUBLIC_CHAIN_ID;
  return jup === "true" && chain === String(SOLANA_BRIDGE.ethereumChain);
}

export function solanaMarketsBuildEnabled(env?: Readonly<Record<string, string | undefined>>): boolean {
  return solanaKaminoMarketBuildEnabled(env) || solanaJupiterMarketBuildEnabled(env);
}

export function solanaAnyBuildEnabled(env?: Readonly<Record<string, string | undefined>>): boolean {
  return solanaBuyBuildEnabled(env) || solanaRedeemBuildEnabled(env) || solanaMarketsBuildEnabled(env);
}

/** Validates a canonical Base58 Solana public key (non-zero 32 bytes). */
export function solanaPubkey(value: unknown, label = "pubkey"): string {
  if (typeof value !== "string" || value.length < 32 || value.length > 44) {
    throw new Error(`Invalid Solana ${label}.`);
  }
  let pk: PublicKey;
  try {
    pk = new PublicKey(value);
  } catch {
    throw new Error(`Invalid Solana ${label}.`);
  }
  if (pk.toBase58() !== value || pk.equals(PublicKey.default)) {
    throw new Error(`Invalid or default Solana ${label}.`);
  }
  return value;
}

export function solanaPubkeyBytes32(value: string, label = "pubkey"): Hex {
  const pk = new PublicKey(solanaPubkey(value, label));
  return `0x${Buffer.from(pk.toBytes()).toString("hex")}` as Hex;
}

/** Strict EIP-55 checksummed non-zero Ethereum address validator. */
export function solanaEthAddress(value: unknown, label = "address"): Address {
  if (typeof value !== "string" || !isAddress(value) || getAddress(value) !== value || value.toLowerCase() === zeroAddress) {
    throw new Error(`Invalid or unchecksummed Ethereum ${label}.`);
  }
  return getAddress(value);
}

/**
 * Validates an Ethereum recipient for a plain (non-composed) Solana -> Ethereum sUSDfr OFT
 * transfer (CRV-SOL-13 frontend guard): forbids sending uncomposed sUSDfr to protocol composers,
 * rate senders, or canonical bridge contracts (where shares cannot be swept).
 */
export function assertSafePlainOftRecipient(
  recipient: unknown,
  bindings: Pick<
    SolanaBridgeBindings,
    "ethereumDepositComposer" | "ethereumBuyComposer" | "ethereumRedeemComposer" | "ethereumRateSender"
  >,
): Address {
  const checked = solanaEthAddress(recipient, "recipient");
  const lower = checked.toLowerCase();
  const forbidden = new Set<string>([
    ...CANONICAL_ETH_RESERVED_ADDRS,
    bindings.ethereumDepositComposer.toLowerCase(),
    bindings.ethereumBuyComposer.toLowerCase(),
    bindings.ethereumRedeemComposer.toLowerCase(),
    bindings.ethereumRateSender.toLowerCase(),
  ]);
  if (forbidden.has(lower)) {
    throw new Error("Plain sUSDfr bridge transfers cannot target a protocol composer or bridge contract.");
  }
  return checked;
}

export function solanaBytes32Hash(value: unknown, label = "hash"): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value) || /^0x0{64}$/.test(value)) {
    throw new Error(`Invalid Solana ${label}.`);
  }
  return value.toLowerCase() as Hex;
}

/**
 * Derives the canonical Classic SPL USDC ATA for a Solana wallet owner or Squads vault PDA
 * (D-S9 invariant: CCTP V2 Domain 5 `mintRecipient` MUST always be the derived USDC ATA,
 * never a bare wallet pubkey). `allowOwnerOffCurve = true` is required so Squads v4 vault PDAs
 * and institutional multisigs derive identically to Rust `anchor_spl`.
 */
export function deriveSolanaUsdcAta(ownerPubkey: string): string {
  const owner = new PublicKey(solanaPubkey(ownerPubkey, "wallet"));
  const usdcMint = new PublicKey(SOLANA_BRIDGE.solanaUsdcMint);
  return getAssociatedTokenAddressSync(usdcMint, owner, true).toBase58();
}

/** Encodes the 224-byte hookData expected by `SolanaCctpDepositComposer.sol`. */
export function encodeSolanaDepositHookData(params: {
  solanaRecipient: string;
  refundWalletOwner: string;
  policyHash: Hex;
  maxRelayerFeeUsdc: bigint;
  minShares24: bigint;
  deadline: bigint;
  evmRecovery?: Address;
}): Hex {
  if (params.maxRelayerFeeUsdc < 0n || params.maxRelayerFeeUsdc > SOLANA_BRIDGE.maxRelayerFeeUsdc) {
    throw new Error("Relayer fee cap exceeds 25 USDC limit.");
  }
  if (params.minShares24 <= 0n || params.deadline <= 0n) {
    throw new Error("Invalid deposit bounds.");
  }
  // CRV-SOL-02: Enforce 6-decimal Solana OFT alignment (1e18 local 24-dec units per shared unit)
  // matching SolanaCctpDepositComposer & SolanaCctpBuyComposer so SUSDfrOFTAdapter._removeDust never reverts.
  if (params.minShares24 % 1_000_000_000_000_000_000n !== 0n) {
    throw new Error("Minimum shares must align to 6-decimal Solana OFT granularity.");
  }
  const refundUsdcAta = deriveSolanaUsdcAta(params.refundWalletOwner);
  const recovery = params.evmRecovery ? solanaEthAddress(params.evmRecovery, "evmRecovery") : zeroAddress;
  return encodeAbiParameters(
    [
      {type: "bytes32"},
      {type: "bytes32"},
      {type: "bytes32"},
      {type: "uint256"},
      {type: "uint256"},
      {type: "uint256"},
      {type: "address"},
    ],
    [
      solanaPubkeyBytes32(params.solanaRecipient, "solanaRecipient"),
      solanaPubkeyBytes32(refundUsdcAta, "refundUsdcAta"),
      solanaBytes32Hash(params.policyHash, "policyHash"),
      params.maxRelayerFeeUsdc,
      params.minShares24,
      params.deadline,
      recovery,
    ],
  );
}

/** Encodes the 160-byte composeMsg expected by `SolanaRedeemComposer.sol` and Rust `susdfr-oft/src/codec.rs`. */
export function encodeSolanaRedeemComposePayload(params: {
  recipientWalletOwner: string;
  maxCctpFeeBps: bigint;
  minFinalityThreshold: 1000 | 2000;
  minUsdcPerUsdfr18: bigint;
  evmRecovery?: Address;
}): Hex {
  const validPair =
    (params.minFinalityThreshold === 2000 && params.maxCctpFeeBps === 0n) ||
    (params.minFinalityThreshold === 1000 && params.maxCctpFeeBps > 0n && params.maxCctpFeeBps <= SOLANA_BRIDGE.maxCctpFeeBps);
  if (!validPair) {
    throw new Error("Invalid CCTP fee and finality threshold combination.");
  }
  if (params.minUsdcPerUsdfr18 < 950_000_000_000_000_000n || params.minUsdcPerUsdfr18 > 999_000_000_000_000_000n) {
    throw new Error("Minimum USDC per USDfr price is outside allowed range.");
  }
  // OPS-R1-M01: enforce combined PAR_HEADROOM (1 bp) matching Rust susdfr-oft & Solidity SolanaRedeemComposer
  const BPS = 10_000n;
  const PRICE_SCALE = 1_000_000_000_000_000_000n;
  if (params.minUsdcPerUsdfr18 * BPS + params.maxCctpFeeBps * PRICE_SCALE + PRICE_SCALE > BPS * PRICE_SCALE) {
    throw new Error("Minimum USDC price and CCTP fee leave insufficient par headroom.");
  }
  const usdcAta = deriveSolanaUsdcAta(params.recipientWalletOwner);
  const recovery = params.evmRecovery ? solanaEthAddress(params.evmRecovery, "evmRecovery") : zeroAddress;
  return encodeAbiParameters(
    [
      {type: "bytes32"},
      {type: "uint256"},
      {type: "uint256"},
      {type: "uint256"},
      {type: "address"},
    ],
    [
      solanaPubkeyBytes32(usdcAta, "recipientUsdcAta"),
      params.maxCctpFeeBps,
      BigInt(params.minFinalityThreshold),
      params.minUsdcPerUsdfr18,
      recovery,
    ],
  );
}

export type DecodedSolanaRateState = {
  version: number;
  ok: boolean;
  guardianFrozen: boolean;
  srcEid: number;
  price: bigint;
  ethTimestamp: bigint;
  receivedAt: bigint;
  reportedPrice: bigint;
  maxReportAge: bigint;
};

/** Decodes the exact 376-byte Anchor `RateState` PDA matching `susdfr-rate-receiver/src/state.rs` (OPS-R1-L08). */
export function decodeSolanaRateState(bytes: Uint8Array): DecodedSolanaRateState {
  if (bytes.length !== SOLANA_RATE_STATE_BYTE_LEN) {
    throw new Error("Solana RateState account length is invalid.");
  }
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== SOLANA_RATE_STATE_DISCRIMINATOR[i]) {
      throw new Error("Solana RateState discriminator mismatch.");
    }
  }
  const version = bytes[8]!;
  if (version !== 1) throw new Error("Unsupported Solana RateState version.");
  const okByte = bytes[10]!;
  const frozenByte = bytes[11]!;
  if (okByte > 1 || frozenByte > 1) {
    throw new Error("Solana RateState boolean flag is invalid.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const readU128LE = (off: number) => view.getBigUint64(off, true) | (view.getBigUint64(off + 8, true) << 64n);
  return {
    version,
    ok: okByte === 1,
    guardianFrozen: frozenByte === 1,
    srcEid: view.getUint32(12, true),
    price: readU128LE(16),
    ethTimestamp: view.getBigUint64(40, true),
    receivedAt: view.getBigUint64(64, true),
    reportedPrice: readU128LE(72),
    maxReportAge: view.getBigUint64(144, true),
  };
}

const CANONICAL_SOLANA_RESERVED_ADDRS = new Set<string>([
  SOLANA_BRIDGE.solanaUsdcMint,
  SOLANA_BRIDGE.solanaMessageTransmitterV2,
  SOLANA_BRIDGE.solanaTokenMessengerMinterV2,
  SOLANA_BRIDGE.solanaOpsSafeVault,
  SOLANA_BRIDGE.solanaOpsSafeMultisig,
  SOLANA_BRIDGE.kaminoKlendProgram,
  SOLANA_BRIDGE.kaminoScopeProgram,
  SOLANA_BRIDGE.jupiterLendingProgram,
  SOLANA_BRIDGE.jupiterLiquidityProgram,
  SOLANA_BRIDGE.jupiterVaultsProgram,
  SOLANA_BRIDGE.jupiterOracleProgram,
  SOLANA_BRIDGE.meteoraDlmmProgram,
  "11111111111111111111111111111111",
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
]);

const CANONICAL_ETH_RESERVED_ADDRS = new Set<string>([
  SOLANA_BRIDGE.ethereumShareAdapter.toLowerCase(),
  SOLANA_BRIDGE.ethereumUsdc.toLowerCase(),
  SOLANA_BRIDGE.ethereumTokenMessengerV2.toLowerCase(),
  SOLANA_BRIDGE.ethereumMessageTransmitterV2.toLowerCase(),
]);

export function parseSolanaBindings(value: unknown): SolanaBridgeBindings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Solana bridge bindings are unavailable.");
  }
  const v = value as Record<string, unknown>;
  const bindings: SolanaBridgeBindings = {
    susdfrMint: solanaPubkey(v.susdfrMint, "susdfrMint"),
    oftProgram: solanaPubkey(v.oftProgram, "oftProgram"),
    oftStorePda: solanaPubkey(v.oftStorePda, "oftStorePda"),
    rateReceiverProgram: solanaPubkey(v.rateReceiverProgram, "rateReceiverProgram"),
    rateStatePda: solanaPubkey(v.rateStatePda, "rateStatePda"),
    meteoraPool: solanaPubkey(v.meteoraPool, "meteoraPool"),
    ethereumDepositComposer: solanaEthAddress(v.ethereumDepositComposer, "ethereumDepositComposer"),
    ethereumBuyComposer: solanaEthAddress(v.ethereumBuyComposer, "ethereumBuyComposer"),
    ethereumRedeemComposer: solanaEthAddress(v.ethereumRedeemComposer, "ethereumRedeemComposer"),
    ethereumRateSender: solanaEthAddress(v.ethereumRateSender, "ethereumRateSender"),
    primaryPolicyHash: solanaBytes32Hash(v.primaryPolicyHash, "primaryPolicyHash"),
  };
  const solAddrs = [
    bindings.susdfrMint,
    bindings.oftProgram,
    bindings.oftStorePda,
    bindings.rateReceiverProgram,
    bindings.rateStatePda,
    bindings.meteoraPool,
  ];
  // R2-L04: reject overlap with each other OR with canonical Solana system/program/vault addresses.
  if (
    new Set(solAddrs).size !== solAddrs.length ||
    solAddrs.some((addr) => CANONICAL_SOLANA_RESERVED_ADDRS.has(addr))
  ) {
    throw new Error("Solana deployment addresses overlap.");
  }
  const ethAddrs = [
    bindings.ethereumDepositComposer,
    bindings.ethereumBuyComposer,
    bindings.ethereumRedeemComposer,
    bindings.ethereumRateSender,
  ].map((a) => a.toLowerCase());
  if (
    new Set(ethAddrs).size !== ethAddrs.length ||
    ethAddrs.some((addr) => CANONICAL_ETH_RESERVED_ADDRS.has(addr))
  ) {
    throw new Error("Solana Ethereum composer addresses overlap.");
  }
  return bindings;
}

export function parseSolanaMarketsConfig(value: unknown): SolanaMarketsConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Solana markets configuration is unavailable.");
  }
  const v = value as Record<string, unknown>;
  const susdfrMint = solanaPubkey(v.susdfrMint, "susdfrMint");
  const rateStatePda = solanaPubkey(v.rateStatePda, "rateStatePda");

  let kamino: SolanaKaminoMarketConfig | null = null;
  if (v.kamino && typeof v.kamino === "object" && !Array.isArray(v.kamino)) {
    const k = v.kamino as Record<string, unknown>;
    if (typeof k.liquidationThresholdBps !== "number" || typeof k.borrowLtvBps !== "number") {
      throw new Error("Invalid Kamino LTV bounds.");
    }
    const lt = k.liquidationThresholdBps;
    const ltv = k.borrowLtvBps;
    if (!Number.isInteger(lt) || !Number.isInteger(ltv) || ltv <= 0 || ltv >= lt || lt > 9500) {
      throw new Error("Invalid Kamino LTV bounds.");
    }
    kamino = {
      lendingMarket: solanaPubkey(k.lendingMarket, "kamino.lendingMarket"),
      susdfrReserve: solanaPubkey(k.susdfrReserve, "kamino.susdfrReserve"),
      usdcReserve: solanaPubkey(k.usdcReserve, "kamino.usdcReserve"),
      scopePriceFeed: solanaPubkey(k.scopePriceFeed, "kamino.scopePriceFeed"),
      liquidationThresholdBps: lt,
      borrowLtvBps: ltv,
      lendingOpen: k.lendingOpen === true,
      borrowingOpen: k.borrowingOpen === true,
    };
  }

  let jupiter: SolanaJupiterMarketConfig | null = null;
  if (v.jupiter && typeof v.jupiter === "object" && !Array.isArray(v.jupiter)) {
    const j = v.jupiter as Record<string, unknown>;
    if (typeof j.liquidationThresholdBps !== "number" || typeof j.borrowLtvBps !== "number") {
      throw new Error("Invalid Jupiter Lend LTV bounds.");
    }
    const lt = j.liquidationThresholdBps;
    const ltv = j.borrowLtvBps;
    if (!Number.isInteger(lt) || !Number.isInteger(ltv) || ltv <= 0 || ltv >= lt || lt > 9500) {
      throw new Error("Invalid Jupiter Lend LTV bounds.");
    }
    jupiter = {
      vaultAddress: solanaPubkey(j.vaultAddress, "jupiter.vaultAddress"),
      vaultConfig: solanaPubkey(j.vaultConfig, "jupiter.vaultConfig"),
      oracleFeed: solanaPubkey(j.oracleFeed, "jupiter.oracleFeed"),
      liquidationThresholdBps: lt,
      borrowLtvBps: ltv,
      lendingOpen: j.lendingOpen === true,
      borrowingOpen: j.borrowingOpen === true,
    };
  }

  if (!kamino && !jupiter) {
    throw new Error("At least one Solana lending venue must be configured.");
  }
  // OPS-R1-L05 / R2-L04: reject overlapping Solana market/mint/oracle or canonical program/vault addresses
  const allAddrs: string[] = [susdfrMint, rateStatePda];
  if (kamino) {
    allAddrs.push(kamino.lendingMarket, kamino.susdfrReserve, kamino.usdcReserve, kamino.scopePriceFeed);
  }
  if (jupiter) {
    allAddrs.push(jupiter.vaultAddress, jupiter.vaultConfig, jupiter.oracleFeed);
  }
  if (
    new Set(allAddrs).size !== allAddrs.length ||
    allAddrs.some((addr) => CANONICAL_SOLANA_RESERVED_ADDRS.has(addr))
  ) {
    throw new Error("Solana market addresses overlap.");
  }
  return {susdfrMint, rateStatePda, kamino, jupiter};
}

export function formatBpsPercent(bps: number): string {
  return `${Number((bps / 100).toFixed(2))}%`;
}

export function solanaKaminoIsolationDisclosure(): string {
  return "Path A (Primary): Kamino Lend V2 isolated LendingMarket. Supplied USDC is strictly isolated to the sUSDfr/USDC market with zero cross-market rehypothecation.";
}

export function solanaJupiterFluidDisclosure(): string {
  return "Path B (Secondary): Jupiter Lend v2 uses a Fluid-style shared liquidity layer across vaults. Vault bad debt is isolated per vault, while supplied liquidity is pooled at the protocol liquidity layer; Forest Road Treasury allocation is capped at 20% of the Solana lending budget.";
}

export function solanaApiErrorMessage(json: unknown, fallback: string): string {
  const raw = json && typeof json === "object" ? (json as {message?: unknown}).message : undefined;
  return typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
}
