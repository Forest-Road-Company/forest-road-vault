/**
 * Exact Solana-native sUSDfr bridge, Circle CCTP V2 (Domain 5 <-> Domain 0), LayerZero V2 (EID 30168),
 * Meteora DLMM, Kamino Lend V2 (Path A), and Jupiter Lend v2 (Path B) switches, decoders, and codecs.
 *
 * Every build switch defaults strictly OFF (`=== "true"` on Ethereum mainnet `NEXT_PUBLIC_CHAIN_ID=1` only).
 * Zero wallet, transport, or deployment side effects.
 */
import {PublicKey, SYSVAR_INSTRUCTIONS_PUBKEY, SYSVAR_REWARDS_PUBKEY} from "@solana/web3.js";
import {bytesToHex, encodeAbiParameters, getAddress, isAddress, zeroAddress, type Address, type Hex} from "viem";
import {BASE_BRIDGE, BASE_MAINNET_PIN} from "./baseBridge";
import {BRIDGE} from "./bscBridge";
import {MAINNET_BSC_REDEEM_COMPOSER} from "./bscRedeem";
import {getAssociatedTokenAddressSync} from "./solanaToken";
export {
  solanaBuyBuildEnabled,
  solanaPrimaryMintBuildEnabled,
  solanaRedeemBuildEnabled,
  solanaKaminoMarketBuildEnabled,
  solanaJupiterMarketBuildEnabled,
  solanaMarketsBuildEnabled,
  solanaAnyBuildEnabled,
} from "./multichainFlags";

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
  /** Optional until the secondary Meteora DLMM pool is deployed (decoupled from Day-5 1:1 deposit/redeem). */
  meteoraPool?: string;
  ethereumDepositComposer: Address;
  /** Optional until secondary CCTP buy composer is allowlisted/enabled. */
  ethereumBuyComposer?: Address;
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
  rateReceiverProgram: string;
  rateStatePda: string;
  kamino: SolanaKaminoMarketConfig | null;
  jupiter: SolanaJupiterMarketConfig | null;
};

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
  return bytesToHex(pk.toBytes());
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
    // CRV-FC3-06 / CRV-FC5-09: Unconditionally deny all deployed mainnet composers/senders, Base/BSC
    // composers, core contracts, 0xdead, and precompiles even when optional runtime bindings omit them.
    SOLANA_MAINNET_PIN.ethereumDepositComposer.toLowerCase(),
    SOLANA_MAINNET_PIN.ethereumBuyComposer.toLowerCase(),
    SOLANA_MAINNET_PIN.ethereumRedeemComposer.toLowerCase(),
    SOLANA_MAINNET_PIN.ethereumRateSender.toLowerCase(),
    bindings.ethereumDepositComposer.toLowerCase(),
    ...(bindings.ethereumBuyComposer ? [bindings.ethereumBuyComposer.toLowerCase()] : []),
    bindings.ethereumRedeemComposer.toLowerCase(),
    bindings.ethereumRateSender.toLowerCase(),
  ]);
  if (forbidden.has(lower) || isEvmPrecompileOrReservedLowAddress(lower)) {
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

function isForbiddenSolanaRecipient(pubkey: string): boolean {
  return SOLANA_NON_RECIPIENT_PROGRAMS.has(pubkey) || SOLANA_PINNED_PROTOCOL_ADDRS.has(pubkey);
}

/**
 * Derives the canonical Classic SPL USDC ATA for a Solana wallet owner or Squads vault PDA
 * (D-S9 invariant: CCTP V2 Domain 5 `mintRecipient` MUST always be the derived USDC ATA,
 * never a bare wallet pubkey). `allowOwnerOffCurve = true` is required so Squads v4 vault PDAs
 * and institutional multisigs derive identically to Rust `anchor_spl`.
 */
export function deriveSolanaUsdcAta(ownerPubkey: string): string {
  const validated = solanaPubkey(ownerPubkey, "wallet");
  if (isForbiddenSolanaRecipient(validated)) {
    throw new Error("Solana USDC recipient owner cannot be a program, sysvar, or canonical mint address.");
  }
  const owner = new PublicKey(validated);
  const usdcMint = new PublicKey(SOLANA_BRIDGE.solanaUsdcMint);
  return getAssociatedTokenAddressSync(usdcMint, owner, true).toBase58();
}

function isEvmPrecompileOrReservedLowAddress(lowerAddr: string): boolean {
  try {
    return BigInt(lowerAddr) <= 0x100n;
  } catch {
    return true;
  }
}

function isForbiddenEvmRecoveryAddress(addr: Address): boolean {
  const lower = addr.toLowerCase();
  return (
    isEvmPrecompileOrReservedLowAddress(lower) ||
    CANONICAL_ETH_RESERVED_ADDRS.has(lower) ||
    lower === SOLANA_MAINNET_PIN.ethereumDepositComposer.toLowerCase() ||
    lower === SOLANA_MAINNET_PIN.ethereumBuyComposer.toLowerCase() ||
    lower === SOLANA_MAINNET_PIN.ethereumRedeemComposer.toLowerCase() ||
    lower === SOLANA_MAINNET_PIN.ethereumRateSender.toLowerCase()
  );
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
  const recipientValidated = solanaPubkey(params.solanaRecipient, "solanaRecipient");
  if (isForbiddenSolanaRecipient(recipientValidated)) {
    throw new Error("Solana recipient cannot be a program, sysvar, or canonical mint address.");
  }
  const refundUsdcAta = deriveSolanaUsdcAta(params.refundWalletOwner);
  const recovery = params.evmRecovery ? solanaEthAddress(params.evmRecovery, "evmRecovery") : zeroAddress;
  if (recovery !== zeroAddress && isForbiddenEvmRecoveryAddress(recovery)) {
    throw new Error("Ethereum recovery address cannot be a canonical protocol contract.");
  }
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
      solanaPubkeyBytes32(recipientValidated, "solanaRecipient"),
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
  if (recovery !== zeroAddress && isForbiddenEvmRecoveryAddress(recovery)) {
    throw new Error("Ethereum recovery address cannot be a canonical protocol contract.");
  }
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
  largeMovePending: boolean;
  srcEid: number;
  price: bigint;
  ethTimestamp: bigint;
  receivedAt: bigint;
  reportedPrice: bigint;
  maxReportAge: bigint;
};

export type SolanaRateHealth =
  | {status: "live"; price: bigint; ethTimestamp: bigint; receivedAt: bigint; isClamped: boolean}
  | {status: "uninitialised"}
  | {status: "guardian-frozen"; price: bigint; ethTimestamp: bigint}
  | {status: "large-move-pending"; price: bigint; ethTimestamp: bigint}
  | {status: "source-frozen"; price: bigint; ethTimestamp: bigint}
  | {status: "clamped"; price: bigint; reportedPrice: bigint; ethTimestamp: bigint}
  | {status: "stale"; price: bigint; ethTimestamp: bigint; stalenessSec: bigint};

const MAX_SOLANA_RATE_FUTURE_SKEW_SEC = 900n;
const MAX_I64 = (1n << 63n) - 1n;

/** Evaluates decoded Solana `RateState` PDA health matching on-chain fail-closed invariants (`CRV-WEB-25`). */
export function evaluateSolanaRateHealth(
  state: DecodedSolanaRateState,
  nowUnixSec: bigint,
): SolanaRateHealth {
  if (state.guardianFrozen) {
    return {status: "guardian-frozen", price: state.price, ethTimestamp: state.ethTimestamp};
  }
  if (state.largeMovePending) {
    return {status: "large-move-pending", price: state.price, ethTimestamp: state.ethTimestamp};
  }
  if (!state.ok) {
    return state.ethTimestamp === 0n
      ? {status: "uninitialised"}
      : {status: "source-frozen", price: state.price, ethTimestamp: state.ethTimestamp};
  }
  if (state.price === 0n || state.receivedAt === 0n) {
    return {status: "uninitialised"};
  }
  // Reject i64-overflow or future-skewed timestamps (> 900s ahead of browser clock).
  if (
    state.ethTimestamp > MAX_I64 ||
    state.receivedAt > MAX_I64 ||
    state.ethTimestamp > nowUnixSec + MAX_SOLANA_RATE_FUTURE_SKEW_SEC
  ) {
    return {status: "source-frozen", price: state.price, ethTimestamp: state.ethTimestamp};
  }
  const rawMaxAge = state.maxReportAge > 0n ? state.maxReportAge : SOLANA_BRIDGE.rateMaxStalenessSec;
  const maxAge =
    rawMaxAge > SOLANA_BRIDGE.rateMaxStalenessSec ? SOLANA_BRIDGE.rateMaxStalenessSec : rawMaxAge;
  const stalenessSec = nowUnixSec > state.ethTimestamp ? nowUnixSec - state.ethTimestamp : 0n;
  if (stalenessSec > maxAge) {
    return {status: "stale", price: state.price, ethTimestamp: state.ethTimestamp, stalenessSec};
  }
  const isClamped = state.reportedPrice > 0n && state.reportedPrice !== state.price;
  if (isClamped) {
    return {status: "clamped", price: state.price, reportedPrice: state.reportedPrice, ethTimestamp: state.ethTimestamp};
  }
  return {status: "live", price: state.price, ethTimestamp: state.ethTimestamp, receivedAt: state.receivedAt, isClamped: false};
}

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
  const largeMoveByte = bytes[312]!;
  if (okByte > 1 || frozenByte > 1 || largeMoveByte > 1) {
    throw new Error("Solana RateState boolean flag is invalid.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const srcEid = view.getUint32(12, true);
  if (srcEid !== SOLANA_BRIDGE.ethereumEid) {
    throw new Error("Solana RateState srcEid does not match Ethereum Mainnet.");
  }
  const readU128LE = (off: number) => view.getBigUint64(off, true) | (view.getBigUint64(off + 8, true) << 64n);
  return {
    version,
    ok: okByte === 1,
    guardianFrozen: frozenByte === 1,
    largeMovePending: largeMoveByte === 1,
    srcEid,
    price: readU128LE(16),
    ethTimestamp: view.getBigUint64(40, true),
    receivedAt: view.getBigUint64(64, true),
    reportedPrice: readU128LE(72),
    maxReportAge: view.getBigUint64(144, true),
  };
}

/** Program, sysvar, and canonical mint addresses that can never hold user sUSDfr as a Solana deposit recipient. */
export const SOLANA_NON_RECIPIENT_PROGRAMS: ReadonlySet<string> = new Set<string>([
  SOLANA_BRIDGE.solanaUsdcMint,
  SOLANA_BRIDGE.solanaMessageTransmitterV2,
  SOLANA_BRIDGE.solanaTokenMessengerMinterV2,
  SOLANA_BRIDGE.kaminoKlendProgram,
  SOLANA_BRIDGE.kaminoScopeProgram,
  SOLANA_BRIDGE.jupiterLendingProgram,
  SOLANA_BRIDGE.jupiterLiquidityProgram,
  SOLANA_BRIDGE.jupiterVaultsProgram,
  SOLANA_BRIDGE.jupiterOracleProgram,
  SOLANA_BRIDGE.meteoraDlmmProgram,
  "11111111111111111111111111111111",
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  "ComputeBudget111111111111111111111111111111",
  "SysvarRent111111111111111111111111111111111",
  "SysvarC1ock11111111111111111111111111111111",
  "SysvarS1otHashes111111111111111111111111111",
  "SysvarRecentB1ockHashes11111111111111111111",
  // CRV-FC6-07: Canonical `@solana/web3.js` sysvar constants + omitted built-in native programs.
  SYSVAR_INSTRUCTIONS_PUBKEY.toBase58(),
  "SysvarEpochSchedu1e111111111111111111111111",
  "SysvarFees111111111111111111111111111111111",
  SYSVAR_REWARDS_PUBKEY.toBase58(),
  "SysvarS1otHistory11111111111111111111111111",
  "SysvarStakeHistory1111111111111111111111111",
  "SysvarEpochRewards1111111111111111111111111",
  "SysvarLastRestartS1ot1111111111111111111111",
  "AddressLookupTab1e1111111111111111111111111",
  "Config1111111111111111111111111111111111111",
  "NativeLoader1111111111111111111111111111111",
  "BPFLoader1111111111111111111111111111111111",
  "BPFLoader2111111111111111111111111111111111",
  "Vote111111111111111111111111111111111111111",
  "Stake11111111111111111111111111111111111111",
  "BPFLoaderUpgradeab1e11111111111111111111111",
  "Ed25519SigVerify111111111111111111111111111",
  "KeccakSecp256k11111111111111111111111111111",
  "Secp256r1SigVerify1111111111111111111111111",
  "76y77prsiCMvXMjuoZ5VRrhG5qYBrUMYTE5WgHqgjEn6", // LayerZero EndpointV2
  "7a4WjyR8VZ7yZz5XJAKm39BUGn5iT9CKcv2pmG9tdXVH", // LayerZero ULN302
  "6doghB248px58JSSwG4qejQ46kFMW4AMj7vzJnWZHNZn", // LayerZero Executor
  "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf", // Squads v4 program
  // CRV-FC7-03: Remaining canonical Solana Mainnet-Beta native programs, burn/sysvar/stake-config
  // IDs, wrapped-SOL mints, SPL Memo programs, and Squads v4 Multisig config PDA.
  "LoaderV411111111111111111111111111111111111", // BPF Loader v4
  "ZkTokenProof1111111111111111111111111111111", // ZK Token Proof Program
  "ZkE1Gama1Proof11111111111111111111111111111", // ZK ElGamal Proof Program
  "Feature111111111111111111111111111111111111", // Feature Gate Program
  "Sysvar1111111111111111111111111111111111111", // Sysvar Owner ID
  "StakeConfig11111111111111111111111111111111", // Stake Config Account
  "1nc1nerator11111111111111111111111111111111", // Solana Incinerator burn address
  "Va1idator1nfo111111111111111111111111111111", // Validator Info Program
  "So11111111111111111111111111111111111111112", // SPL Wrapped SOL (NATIVE_MINT)
  "9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP", // Token-2022 Wrapped SOL (NATIVE_MINT_2022)
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", // SPL Memo Program v2
  "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo", // SPL Memo Program v1
  SOLANA_BRIDGE.solanaOpsSafeMultisig, // Squads v4 Multisig config PDA (non-signing)
  // CRV-FC8-08: 5-day Squads v4 Multisig config PDA + adjacent canonical Mainnet-Beta program/mint IDs.
  "29Ant5XHekfJrx9m51LST3qmdnZcL9g3Je2R1EuJaURq", // 5-day Squads v4 Timelock Multisig config PDA (non-signing)
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s", // Metaplex Token Metadata Program
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // Solana Mainnet USDT Mint
  "CCTPmbSD7gX1bxKPAmg77w8oFzNFpaQiQUWD43TKaecd", // Circle CCTP V1 MessageTransmitter
  "CCTPiPYPc6AsJuwueEnWgSgucamXDZwBd53dQ11YiKX3", // Circle CCTP V1 TokenMessengerMinter
]);

const CANONICAL_SOLANA_RESERVED_ADDRS = new Set<string>([
  ...SOLANA_NON_RECIPIENT_PROGRAMS,
  SOLANA_BRIDGE.solanaOpsSafeVault,
  SOLANA_BRIDGE.solanaOpsSafeMultisig,
  "4GTKuxTkBEedqaNzL6uvfKJtgmFgmsyyD8SJpySzk4P7", // 5-day Squads v4 Timelock Vault
]);

const CANONICAL_ETH_RESERVED_ADDRS = new Set<string>([
  SOLANA_BRIDGE.ethereumShareAdapter.toLowerCase(),
  SOLANA_BRIDGE.ethereumUsdc.toLowerCase(),
  BRIDGE.usdt.toLowerCase(),
  SOLANA_BRIDGE.ethereumTokenMessengerV2.toLowerCase(),
  SOLANA_BRIDGE.ethereumMessageTransmitterV2.toLowerCase(),
  BASE_BRIDGE.usdfr.toLowerCase(),
  BASE_BRIDGE.vault.toLowerCase(),
  BASE_BRIDGE.controller.toLowerCase(),
  BASE_BRIDGE.redemptionQueue.toLowerCase(),
  BASE_BRIDGE.exitValueOracle.toLowerCase(),
  BASE_BRIDGE.compliance.toLowerCase(),
  BASE_BRIDGE.endpoint.toLowerCase(),
  BASE_BRIDGE.ethereumTimelock.toLowerCase(),
  BASE_BRIDGE.opsAdmin.toLowerCase(),
  BASE_BRIDGE.treasurySafe.toLowerCase(),
  BASE_BRIDGE.v4PoolManager.toLowerCase(),
  BASE_BRIDGE.morphoBlue.toLowerCase(),
  "0x8317736611b542ddb4a820fe344b621a904bdd48", // ReserveManager
  // CRV-FC5-09: Deny all 6 pinned Base & BSC Ethereum composers (incl. no-sweep redeem composers) and 0xdead.
  BASE_MAINNET_PIN.buyComposer.toLowerCase(),
  BASE_MAINNET_PIN.depositComposer.toLowerCase(),
  BASE_MAINNET_PIN.redeemComposer.toLowerCase(),
  "0xaeb2bb8604315143b86a5a9518655b3a3a0a67e7", // BSC buyComposer
  "0x7756a05d04ff368e8a3fc46d97395db7e5306de1", // BSC depositComposer
  MAINNET_BSC_REDEEM_COMPOSER.toLowerCase(),
  "0x000000000000000000000000000000000000dead",
]);

/**
 * Frozen Solana mainnet deployment pin (`contracts/deployments/solana-mainnet.json`, `CRV-FC2-04`).
 * Runtime `parseSolanaBindings` and `parseSolanaMarketsConfig` pin all live Solana mainnet program/PDA/mint
 * addresses, Ethereum composers, and `primaryPolicyHash` against this constant so a tampered env var cannot
 * redirect browser or status tracking flows.
 */
export const SOLANA_MAINNET_PIN = {
  susdfrMint: "9NEJopisdEHQzvhx5KDtmQGNaFo3TvbjnvhbQoFwvufu",
  oftProgram: "9sdSA6pd3cdUWDqpgx2PBCv8DdLzzk6p1GPLT4FpPd87",
  oftStorePda: "4TCvSmkXD5Y4vc3TuY8ut52ckWTnb968aoeDzhpu8Pz6",
  rateReceiverProgram: "3aGd4sDxWHLomEUhZwjN1fpEcaM4XqhtwBqmb7W63gSj",
  rateStatePda: "6Go5nHReVJbKzkuu2XbxQvSa5BvonaAxqgjMXQqf6fMP",
  ethereumDepositComposer: getAddress("0xca76b0d8B90e7EA867e41A9921e4Dd98F69E74CC"),
  ethereumBuyComposer: getAddress("0x4b028316499E4Af5a668759183cc652812f9B266"),
  ethereumRedeemComposer: getAddress("0x3e8119c9f9Dce49B6098210a188C51B034867b0F"),
  ethereumRateSender: getAddress("0x47037b3e051f1b2162e79cDE52ab83B877Ed0347"),
  primaryPolicyHash: "0x9443d33bec89313f6193dd857a5ba28c580e4b583491a31923cf6c2d4df9cd42" as Hex,
} as const;

/** CRV-FC5-09 / CRV-FC8-08: Pinned Solana protocol program/PDA/mint addresses (incl. non-signing ProgramData & PeerConfig PDAs) that must never be deposit or refund recipients. */
const SOLANA_PINNED_PROTOCOL_ADDRS = new Set<string>([
  SOLANA_MAINNET_PIN.susdfrMint,
  SOLANA_MAINNET_PIN.oftProgram,
  SOLANA_MAINNET_PIN.oftStorePda,
  SOLANA_MAINNET_PIN.rateReceiverProgram,
  SOLANA_MAINNET_PIN.rateStatePda,
  "29Ant5XHekfJrx9m51LST3qmdnZcL9g3Je2R1EuJaURq", // governance.squads5dMultisig
  "HECsB1a1YnWFivnyS9WykXZEuYCNrynkE6c8MvWw68dG", // solana.oftProgramData
  "Bb9MDQxAZLakG7Y3dFVhV76MJgEczRGaoZxih6VgsD4P", // solana.rateReceiverProgramData
  "Bwz2hk5zMq3WRzVrTSdiEhtC9XNGjux7QdzwnG9oZCWw", // solana.ethPeerConfigPda
]);

export function parseSolanaBindings(value: unknown): SolanaBridgeBindings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Solana bridge bindings are unavailable.");
  }
  const v = value as Record<string, unknown>;
  const meteoraPool =
    v.meteoraPool !== undefined && v.meteoraPool !== null && v.meteoraPool !== ""
      ? solanaPubkey(v.meteoraPool, "meteoraPool")
      : undefined;
  const ethereumBuyComposer =
    v.ethereumBuyComposer !== undefined && v.ethereumBuyComposer !== null && v.ethereumBuyComposer !== ""
      ? solanaEthAddress(v.ethereumBuyComposer, "ethereumBuyComposer")
      : undefined;
  const bindings: SolanaBridgeBindings = {
    susdfrMint: solanaPubkey(v.susdfrMint, "susdfrMint"),
    oftProgram: solanaPubkey(v.oftProgram, "oftProgram"),
    oftStorePda: solanaPubkey(v.oftStorePda, "oftStorePda"),
    rateReceiverProgram: solanaPubkey(v.rateReceiverProgram, "rateReceiverProgram"),
    rateStatePda: solanaPubkey(v.rateStatePda, "rateStatePda"),
    ...(meteoraPool ? {meteoraPool} : {}),
    ethereumDepositComposer: solanaEthAddress(v.ethereumDepositComposer, "ethereumDepositComposer"),
    ...(ethereumBuyComposer ? {ethereumBuyComposer} : {}),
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
    ...(bindings.meteoraPool ? [bindings.meteoraPool] : []),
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
    ...(bindings.ethereumBuyComposer ? [bindings.ethereumBuyComposer] : []),
    bindings.ethereumRedeemComposer,
    bindings.ethereumRateSender,
  ].map((a) => a.toLowerCase());
  if (
    new Set(ethAddrs).size !== ethAddrs.length ||
    ethAddrs.some((addr) => CANONICAL_ETH_RESERVED_ADDRS.has(addr))
  ) {
    throw new Error("Solana Ethereum composer addresses overlap.");
  }
  // CRV-FC2-04: pin every deployed Solana mainnet address, Ethereum composer, and primaryPolicyHash.
  if (
    bindings.susdfrMint !== SOLANA_MAINNET_PIN.susdfrMint ||
    bindings.oftProgram !== SOLANA_MAINNET_PIN.oftProgram ||
    bindings.oftStorePda !== SOLANA_MAINNET_PIN.oftStorePda ||
    bindings.rateReceiverProgram !== SOLANA_MAINNET_PIN.rateReceiverProgram ||
    bindings.rateStatePda !== SOLANA_MAINNET_PIN.rateStatePda ||
    bindings.ethereumDepositComposer !== SOLANA_MAINNET_PIN.ethereumDepositComposer ||
    (bindings.ethereumBuyComposer && bindings.ethereumBuyComposer !== SOLANA_MAINNET_PIN.ethereumBuyComposer) ||
    bindings.ethereumRedeemComposer !== SOLANA_MAINNET_PIN.ethereumRedeemComposer ||
    bindings.ethereumRateSender !== SOLANA_MAINNET_PIN.ethereumRateSender ||
    bindings.primaryPolicyHash !== SOLANA_MAINNET_PIN.primaryPolicyHash
  ) {
    throw new Error("Solana bridge bindings do not match the pinned Solana mainnet manifest.");
  }
  return bindings;
}

export function parseSolanaMarketsConfig(value: unknown): SolanaMarketsConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Solana markets configuration is unavailable.");
  }
  const v = value as Record<string, unknown>;
  const susdfrMint = solanaPubkey(v.susdfrMint, "susdfrMint");
  const rateReceiverProgram = solanaPubkey(v.rateReceiverProgram, "rateReceiverProgram");
  const rateStatePda = solanaPubkey(v.rateStatePda, "rateStatePda");

  let kamino: SolanaKaminoMarketConfig | null = null;
  if (v.kamino !== undefined && v.kamino !== null) {
    if (typeof v.kamino !== "object" || Array.isArray(v.kamino)) {
      throw new Error("Invalid Kamino market configuration.");
    }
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
  if (v.jupiter !== undefined && v.jupiter !== null) {
    if (typeof v.jupiter !== "object" || Array.isArray(v.jupiter)) {
      throw new Error("Invalid Jupiter Lend market configuration.");
    }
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
  // OPS-R1-L05 / R2-L04 / CRV-WEB-16: reject overlapping Solana market/mint/oracle/program or canonical vault addresses
  const allAddrs: string[] = [susdfrMint, rateReceiverProgram, rateStatePda];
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
  if (
    susdfrMint !== SOLANA_MAINNET_PIN.susdfrMint ||
    rateReceiverProgram !== SOLANA_MAINNET_PIN.rateReceiverProgram ||
    rateStatePda !== SOLANA_MAINNET_PIN.rateStatePda
  ) {
    throw new Error("Solana market core bindings do not match the pinned Solana mainnet manifest.");
  }
  return {susdfrMint, rateReceiverProgram, rateStatePda, kamino, jupiter};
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
