/**
 * Zero-dependency build-time feature flags for Base, BNB Chain, and Solana surfaces.
 *
 * Kept intentionally free of `viem`, `wagmi`, and `@solana/web3.js` imports so client shells
 * (`/app`, `/markets`) can statically gate dynamic imports (`next/dynamic`) without pulling
 * disabled multichain SDKs into the initial browser bundle.
 *
 * Every switch defaults strictly OFF (`=== "true"` only).
 */

type Env = Readonly<Record<string, string | undefined>>;

const ETHEREUM_MAINNET_CHAIN_ID = "1";
const SEPOLIA_CHAIN_ID = "11155111";
const BSC_TESTNET_PROFILE = "sepolia-bsc-testnet";

function isBscTestnetProfile(env?: Env): boolean {
  const profile = env ? env.NEXT_PUBLIC_BSC_BRIDGE_PROFILE : process.env.NEXT_PUBLIC_BSC_BRIDGE_PROFILE;
  return profile === BSC_TESTNET_PROFILE;
}

function expectedBscEthereumChainId(env?: Env): string {
  return isBscTestnetProfile(env) ? SEPOLIA_CHAIN_ID : ETHEREUM_MAINNET_CHAIN_ID;
}

function activeChainId(env?: Env): string | undefined {
  return env ? env.NEXT_PUBLIC_CHAIN_ID : process.env.NEXT_PUBLIC_CHAIN_ID;
}

// ── BNB Chain (BSC) build flags ──────────────────────────────────────────────

export function bscBuyBuildEnabled(env?: Env): boolean {
  const flag = env ? env.NEXT_PUBLIC_CROSS_CHAIN_BUY : process.env.NEXT_PUBLIC_CROSS_CHAIN_BUY;
  return flag === "true" && activeChainId(env) === expectedBscEthereumChainId(env);
}

export function bscPrimaryMintBuildEnabled(env?: Env): boolean {
  const testnet = isBscTestnetProfile(env);
  const flag = testnet
    ? (env ? env.NEXT_PUBLIC_BSC_PRIMARY_MINT : process.env.NEXT_PUBLIC_BSC_PRIMARY_MINT)
    : (env ? env.NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT : process.env.NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT);
  return flag === "true" && activeChainId(env) === expectedBscEthereumChainId(env);
}

export function bscRedeemBuildEnabled(env?: Env): boolean {
  const flag = env ? env.NEXT_PUBLIC_BSC_REDEEM : process.env.NEXT_PUBLIC_BSC_REDEEM;
  return flag === "true" && !isBscTestnetProfile(env) && activeChainId(env) === ETHEREUM_MAINNET_CHAIN_ID;
}

export function bscMorphoBuildEnabled(env?: Env): boolean {
  const flag = env ? env.NEXT_PUBLIC_BSC_MORPHO : process.env.NEXT_PUBLIC_BSC_MORPHO;
  return flag === "true" && !isBscTestnetProfile(env) && activeChainId(env) === ETHEREUM_MAINNET_CHAIN_ID;
}

export function bscBridgeBuildEnabled(env?: Env): boolean {
  return bscBuyBuildEnabled(env) || bscRedeemBuildEnabled(env) || bscMorphoBuildEnabled(env);
}

// ── Base (8453) build flags ──────────────────────────────────────────────────

export function baseBuyBuildEnabled(env?: Env): boolean {
  const flag = env ? env.NEXT_PUBLIC_BASE_BUY : process.env.NEXT_PUBLIC_BASE_BUY;
  return flag === "true" && activeChainId(env) === ETHEREUM_MAINNET_CHAIN_ID;
}

export function basePrimaryMintBuildEnabled(env?: Env): boolean {
  const flag = env ? env.NEXT_PUBLIC_BASE_PRIMARY_MINT : process.env.NEXT_PUBLIC_BASE_PRIMARY_MINT;
  return baseBuyBuildEnabled(env) && flag === "true";
}

export function baseRedeemBuildEnabled(env?: Env): boolean {
  const flag = env ? env.NEXT_PUBLIC_BASE_REDEEM : process.env.NEXT_PUBLIC_BASE_REDEEM;
  return flag === "true" && activeChainId(env) === ETHEREUM_MAINNET_CHAIN_ID;
}

export function baseMorphoBuildEnabled(env?: Env): boolean {
  const flag = env ? env.NEXT_PUBLIC_BASE_MORPHO : process.env.NEXT_PUBLIC_BASE_MORPHO;
  return flag === "true" && activeChainId(env) === ETHEREUM_MAINNET_CHAIN_ID;
}

export function baseBridgeBuildEnabled(env?: Env): boolean {
  return baseBuyBuildEnabled(env) || basePrimaryMintBuildEnabled(env) || baseRedeemBuildEnabled(env) || baseMorphoBuildEnabled(env);
}

// ── Solana Native Stack build flags ──────────────────────────────────────────

export function solanaBuyBuildEnabled(env?: Env): boolean {
  const flag = env ? env.NEXT_PUBLIC_SOLANA_BUY : process.env.NEXT_PUBLIC_SOLANA_BUY;
  return flag === "true" && activeChainId(env) === ETHEREUM_MAINNET_CHAIN_ID;
}

/**
 * Decoupled from `NEXT_PUBLIC_SOLANA_BUY` so Day-5 institutional 1:1 primary deposits
 * (`SolanaCctpDepositComposer`) can open independently of the secondary Meteora DLMM pool.
 */
export function solanaPrimaryMintBuildEnabled(env?: Env): boolean {
  const flag = env ? env.NEXT_PUBLIC_SOLANA_PRIMARY_MINT : process.env.NEXT_PUBLIC_SOLANA_PRIMARY_MINT;
  return flag === "true" && activeChainId(env) === ETHEREUM_MAINNET_CHAIN_ID;
}

export function solanaRedeemBuildEnabled(env?: Env): boolean {
  const flag = env ? env.NEXT_PUBLIC_SOLANA_REDEEM : process.env.NEXT_PUBLIC_SOLANA_REDEEM;
  return flag === "true" && activeChainId(env) === ETHEREUM_MAINNET_CHAIN_ID;
}

export function solanaKaminoMarketBuildEnabled(env?: Env): boolean {
  const flag = env ? env.NEXT_PUBLIC_SOLANA_KAMINO_MARKET : process.env.NEXT_PUBLIC_SOLANA_KAMINO_MARKET;
  return flag === "true" && activeChainId(env) === ETHEREUM_MAINNET_CHAIN_ID;
}

export function solanaJupiterMarketBuildEnabled(env?: Env): boolean {
  const flag = env ? env.NEXT_PUBLIC_SOLANA_JUPITER_MARKET : process.env.NEXT_PUBLIC_SOLANA_JUPITER_MARKET;
  return flag === "true" && activeChainId(env) === ETHEREUM_MAINNET_CHAIN_ID;
}

export function solanaMarketsBuildEnabled(env?: Env): boolean {
  return solanaKaminoMarketBuildEnabled(env) || solanaJupiterMarketBuildEnabled(env);
}

export function solanaAnyBuildEnabled(env?: Env): boolean {
  return (
    solanaBuyBuildEnabled(env) ||
    solanaPrimaryMintBuildEnabled(env) ||
    solanaRedeemBuildEnabled(env) ||
    solanaMarketsBuildEnabled(env)
  );
}
