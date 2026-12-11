/** Server-only switches and deployment inputs for the BNB Chain redemption and Morpho features.
 *  Every switch defaults OFF; a missing or malformed input disables the feature rather than guessing. */
import type {Address, Hex} from "viem";
import {address, hash, uint, type BridgeBindings} from "./bscBridge";
import {BridgeUnavailable, BSC_READ_SELECTORS, loadBscBridgeBase, loadBscBuyTrackingConfig, type BscReadValidationContext} from "./bscBuy.server";
import {parseBscCurvePoolConfig, type BscCurvePoolConfig} from "./bscCurvePool";
import {bridgeNetworkFor} from "./bscNetworks";
import {BSC_MORPHO, bscMarketLaunch, bscMorphoReadTargets, parseBscMorphoConfig, type BscMarketLaunch, type BscMorphoConfig} from "./bscMorphoMarket";
import {BSC_USDT, BSC_USDT_POOL} from "./bscRedeem";

type Env = Readonly<Record<string, string | undefined>>;
export type RedeemDeployment = {composer: Address; composerCodeHash: Hex; ethereumStartBlock: bigint};
export type BscRedeemConfig = ReturnType<typeof loadBscBridgeBase> & {redeem: RedeemDeployment};
export type BscMorphoServerConfig = ReturnType<typeof loadBscBridgeBase> & {market: BscMorphoConfig; launch: BscMarketLaunch};

function mainnetProfile(env: Env) {
  const network = bridgeNetworkFor(env.NEXT_PUBLIC_BSC_BRIDGE_PROFILE);
  return !network.testnet && env.NEXT_PUBLIC_CHAIN_ID === String(network.ethereumChainId);
}

export function parseRedeemDeployment(raw: unknown, bindings: BridgeBindings): RedeemDeployment {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new BridgeUnavailable("The BNB Chain redemption deployment has not been configured.");
  const v = raw as Record<string, unknown>;
  const composer = address(v.composer, "composer");
  const taken = [bindings.adapter, bindings.oft, bindings.buyComposer, bindings.depositComposer, bindings.directRoute, bindings.stakeRoute, bindings.usdtSwapper, bindings.v3Quoter];
  if (taken.some(a => a.toLowerCase() === composer.toLowerCase())) throw new BridgeUnavailable("The redemption composer overlaps another bridge contract.");
  const ethereumStartBlock = uint(v.ethereumStartBlock, "Ethereum start block", 64);
  if (ethereumStartBlock === 0n) throw new BridgeUnavailable("The BNB Chain redemption start block must be positive.");
  return {composer, composerCodeHash: hash(v.composerCodeHash), ethereumStartBlock};
}

/** The redemption's identity and status (owner decision W-D4 (1), BP-W2-10): NEXT_PUBLIC_BSC_REDEEM (build), the mainnet
 *  profile and the deployment, but not BSC_REDEEM_ENABLED, which gates new quotes only. An owner can always see a sent
 *  request and recover it. Do not turn the build switch off while redemptions are in flight. */
export function loadBscRedeemTrackingConfig(env: Env = process.env): BscRedeemConfig {
  if (env.NEXT_PUBLIC_BSC_REDEEM !== "true" || !mainnetProfile(env)) throw new BridgeUnavailable("BNB Chain redemption is not enabled.");
  const base = loadBscBridgeBase(env);
  const raw = env.BSC_REDEEM_DEPLOYMENT_JSON;
  if (!raw || raw.length > 4096) throw new BridgeUnavailable("The BNB Chain redemption deployment has not been configured.");
  return {...base, redeem: parseRedeemDeployment(JSON.parse(raw), base.bindings)};
}

/** BSC_REDEEM_ENABLED (server) and NEXT_PUBLIC_BSC_REDEEM (build) must both be "true", on the mainnet profile. */
export function loadBscRedeemConfig(env: Env = process.env): BscRedeemConfig {
  if (env.BSC_REDEEM_ENABLED !== "true" || env.NEXT_PUBLIC_BSC_REDEEM !== "true" || !mainnetProfile(env)) {
    throw new BridgeUnavailable("BNB Chain redemption is not enabled.");
  }
  const base = loadBscBridgeBase(env);
  const raw = env.BSC_REDEEM_DEPLOYMENT_JSON;
  if (!raw || raw.length > 4096) throw new BridgeUnavailable("The BNB Chain redemption deployment has not been configured.");
  return {...base, redeem: parseRedeemDeployment(JSON.parse(raw), base.bindings)};
}

/** NEXT_PUBLIC_BSC_MORPHO (build) and a configured market. The two entry switches only open new positions. */
export function loadBscMorphoConfig(env: Env = process.env): BscMorphoServerConfig {
  if (env.NEXT_PUBLIC_BSC_MORPHO !== "true" || !mainnetProfile(env)) throw new BridgeUnavailable("The BNB Chain market is not enabled.");
  const base = loadBscBridgeBase(env);
  const raw = env.BSC_MORPHO_MARKET_JSON;
  if (!raw || raw.length > 4096) throw new BridgeUnavailable("The BNB Chain market has not been configured.");
  let market: BscMorphoConfig;
  try {market = parseBscMorphoConfig(JSON.parse(raw));} catch {throw new BridgeUnavailable("The BNB Chain market configuration is invalid.");}
  if (market.oracle.toLowerCase() === base.bindings.oft.toLowerCase()) throw new BridgeUnavailable("The BNB Chain market configuration is invalid.");
  return {...base, market, launch: bscMarketLaunch(env)};
}

/** Optional mainnet BNB Chain Curve StableSwap-NG pool config (`BSC_CURVE_POOL_JSON`). Returns null when unset or on testnet. */
export function loadBscCurvePoolConfig(
  env: Env = process.env,
  bindings?: BridgeBindings,
): BscCurvePoolConfig | null {
  if (!mainnetProfile(env)) return null;
  const raw = env.BSC_CURVE_POOL_JSON?.trim();
  if (!raw) return null;
  if (raw.length > 4096) throw new BridgeUnavailable("The BSC Curve pool configuration is invalid.");
  let parsed: BscCurvePoolConfig;
  try {
    parsed = parseBscCurvePoolConfig(JSON.parse(raw), bindings);
  } catch {
    throw new BridgeUnavailable("The BSC Curve pool configuration is invalid.");
  }
  const extraForbidden = new Set<string>();
  const rawRedeem = env.BSC_REDEEM_DEPLOYMENT_JSON?.trim();
  if (rawRedeem && rawRedeem.length <= 4096) {
    try {
      const r = JSON.parse(rawRedeem) as Record<string, unknown>;
      if (typeof r?.composer === "string") extraForbidden.add(r.composer.toLowerCase());
    } catch {/* Handled by redeem config loader */}
  }
  const rawMorpho = env.BSC_MORPHO_MARKET_JSON?.trim();
  if (rawMorpho && rawMorpho.length <= 4096) {
    try {
      const m = JSON.parse(rawMorpho) as Record<string, unknown>;
      if (typeof m?.oracle === "string") extraForbidden.add(m.oracle.toLowerCase());
      if (typeof m?.rateFeed === "string") extraForbidden.add(m.rateFeed.toLowerCase());
    } catch {/* Handled by morpho config loader */}
  }
  if (extraForbidden.has(parsed.pool.toLowerCase()) || extraForbidden.has(parsed.adapter.toLowerCase())) {
    throw new BridgeUnavailable("The BSC Curve pool configuration overlaps another BSC deployment contract.");
  }
  return parsed;
}

/** The browser's BNB Chain read proxy: available while any BNB Chain feature is enabled, and only for the
 *  contracts and per-role 4-byte selectors those features read or simulate. */
export function loadBscReadAccess(env: Env = process.env): {
  config: ReturnType<typeof loadBscBridgeBase>;
  targets: Address[];
  readContext: BscReadValidationContext;
} {
  const targets: Address[] = [];
  const selectorsByTarget = new Map<string, ReadonlySet<string>>();
  const approveSpenders = new Set<string>();
  let morphoOracle: Address | undefined;
  let redeemComposer: Address | undefined;
  let config: ReturnType<typeof loadBscBridgeBase> | null = null;
  // Tracking configurations (AE-W-03): recovery of a saved transfer reads through here while new purchases are closed.
  try {config = loadBscBuyTrackingConfig(env);} catch {/* The buy build switch may be off while another feature is on. */}
  try {
    const redeem = loadBscRedeemTrackingConfig(env);
    config ??= redeem;
    redeemComposer = redeem.redeem.composer;
    targets.push(BSC_USDT, BSC_USDT_POOL);
    selectorsByTarget.set(BSC_USDT.toLowerCase(), BSC_READ_SELECTORS.token);
    selectorsByTarget.set(BSC_USDT_POOL.toLowerCase(), BSC_READ_SELECTORS.stargatePool);
    selectorsByTarget.set(redeem.bindings.oft.toLowerCase(), BSC_READ_SELECTORS.oftRedeem);
    approveSpenders.add(BSC_USDT_POOL.toLowerCase());
  } catch {/* Off or unconfigured. */}
  try {
    const morpho = loadBscMorphoConfig(env);
    config ??= morpho;
    targets.push(...bscMorphoReadTargets(morpho.market));
    selectorsByTarget.set(BSC_MORPHO.address.toLowerCase(), BSC_READ_SELECTORS.morphoBlue);
    selectorsByTarget.set(BSC_MORPHO.irm.toLowerCase(), BSC_READ_SELECTORS.irm);
    selectorsByTarget.set(BSC_MORPHO.loanToken.toLowerCase(), BSC_READ_SELECTORS.token);
    if (!selectorsByTarget.has(BSC_MORPHO.collateralToken.toLowerCase())) {
      selectorsByTarget.set(BSC_MORPHO.collateralToken.toLowerCase(), BSC_READ_SELECTORS.oft);
    }
    selectorsByTarget.set(morpho.market.oracle.toLowerCase(), BSC_READ_SELECTORS.oracle);
    selectorsByTarget.set(morpho.market.rateFeed.toLowerCase(), BSC_READ_SELECTORS.rateFeed);
    approveSpenders.add(BSC_MORPHO.address.toLowerCase());
    morphoOracle = morpho.market.oracle;
  } catch {/* Off or unconfigured. */}
  if (!config) throw new BridgeUnavailable("BSC reads are unavailable.");
  try {
    const curve = loadBscCurvePoolConfig(env, config.bindings);
    if (curve) {
      targets.push(curve.pool, curve.adapter);
      selectorsByTarget.set(curve.pool.toLowerCase(), BSC_READ_SELECTORS.curvePool);
      selectorsByTarget.set(curve.adapter.toLowerCase(), BSC_READ_SELECTORS.curveAdapter);
      approveSpenders.add(curve.pool.toLowerCase());
    }
  } catch {/* Malformed optional Curve config must not break existing bridge read access. */}
  return {config, targets, readContext: {selectorsByTarget, approveSpenders, morphoOracle, redeemComposer}};
}
