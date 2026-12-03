/**
 * Pure BNB Chain Curve StableSwap-NG pool deployment parsing and validation.
 * Mirror of Base's strict EIP-55 + code-hash + non-overlap binding guarantees, strictly opt-in via
 * `BSC_CURVE_POOL_JSON` so existing unconfigured or testnet BSC deployments remain unchanged.
 */
import {getAddress, type Address, type Hex} from "viem";
import {BRIDGE, BSC_ASSETS, MAINNET_SHARE_BRIDGE, type BridgeBindings, type BscAsset} from "./bscBridge";
import {BSC_MORPHO} from "./bscMorphoMarket";
import {baseAddress, baseHash} from "./baseBridge";

/** Live BNB Chain Curve StableSwap-NG deployment references (pinned 1-2 Dec 2026, runtime hashes verified on BSC block 137,065,524). */
export const BSC_CURVE_MAINNET = {
  factory: getAddress("0xd7E72f3615aa65b92A4DBdC211E296a35512988B"),
  pool: getAddress("0x0926404f90Cb0368b6a1f8bcAC6c9247F12427ec"),
  poolCodeHash: "0x3113dcc2ce1cf9b6fb7b1fd6efde9d083015acfb676dfd39cce9c3cd0b22d0bb" as Hex,
  adapter: getAddress("0x9d8092C415AEa957C91f8DA7DA4BD179f3E7fA29"),
  adapterCodeHash: "0x43f120f33618f6dbc6a68240743098c66fff7ce7256b1648d71751b2c1da926d" as Hex,
  rateFeed: getAddress("0x5E89ccd6002c2782498156A34f090a033f12b869"),
  stableAsset: "USDT" as const,
  stableToken: BSC_ASSETS.USDT.token,
  susdfr: MAINNET_SHARE_BRIDGE.oft,
  stableIndex: 0 as const,
  susdfrIndex: 1 as const,
} as const;

export type BscCurvePoolConfig = {
  pool: Address;
  poolCodeHash: Hex;
  adapter: Address;
  adapterCodeHash: Hex;
  stableAsset: BscAsset;
  stableToken: Address;
  stableIndex: 0 | 1;
  susdfrIndex: 0 | 1;
};

export type BscCurvePoolPublic = {
  pool: Address;
  adapter: Address;
  stableAsset: BscAsset;
  stableToken: Address;
  stableIndex: 0 | 1;
  susdfrIndex: 0 | 1;
};

export function toPublicBscCurvePool(c: BscCurvePoolConfig): BscCurvePoolPublic {
  return {
    pool: c.pool,
    adapter: c.adapter,
    stableAsset: c.stableAsset,
    stableToken: c.stableToken,
    stableIndex: c.stableIndex,
    susdfrIndex: c.susdfrIndex,
  };
}

/** Validates `BSC_CURVE_POOL_JSON` strictly (EIP-55 addresses, non-empty distinct code hashes, zero overlap). */
export function parseBscCurvePoolConfig(raw: unknown, bindings?: BridgeBindings): BscCurvePoolConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("BSC Curve pool configuration is invalid.");
  }
  const v = raw as Record<string, unknown>;
  const pool = baseAddress(v.pool, "BSC Curve pool");
  const adapter = baseAddress(v.adapter, "BSC Curve rate adapter");
  const poolCodeHash = baseHash(v.poolCodeHash, "BSC Curve pool code hash");
  const adapterCodeHash = baseHash(v.adapterCodeHash, "BSC Curve rate adapter code hash");
  if (pool.toLowerCase() === adapter.toLowerCase()) {
    throw new Error("BSC Curve pool and adapter addresses must differ.");
  }
  if (poolCodeHash === adapterCodeHash) {
    throw new Error("BSC Curve pool and adapter code hashes must differ.");
  }
  if (v.stableAsset !== "USDT" && v.stableAsset !== "USDC") {
    throw new Error("BSC Curve stable asset must be USDT or USDC.");
  }
  if ((v.stableIndex !== 0 && v.stableIndex !== 1) || (v.susdfrIndex !== 0 && v.susdfrIndex !== 1) || v.stableIndex === v.susdfrIndex) {
    throw new Error("BSC Curve coin indices are invalid.");
  }
  const stableToken = BSC_ASSETS[v.stableAsset].token;
  const forbidden = new Set<string>([
    BSC_ASSETS.USDT.token,
    BSC_ASSETS.USDT.pool,
    BSC_ASSETS.USDC.token,
    BSC_ASSETS.USDC.pool,
    BRIDGE.endpoint,
    MAINNET_SHARE_BRIDGE.oft,
    MAINNET_SHARE_BRIDGE.adapter,
    BSC_CURVE_MAINNET.factory,
    BSC_CURVE_MAINNET.rateFeed,
    BSC_MORPHO.address,
    BSC_MORPHO.irm,
    ...(bindings
      ? [
          bindings.adapter,
          bindings.oft,
          bindings.buyComposer,
          bindings.depositComposer,
          bindings.directRoute,
          bindings.stakeRoute,
          bindings.usdtSwapper,
          bindings.v3Quoter,
        ]
      : []),
  ].map((a) => a.toLowerCase()));
  if (forbidden.has(pool.toLowerCase()) || forbidden.has(adapter.toLowerCase())) {
    throw new Error("BSC Curve pool or adapter overlaps another bridge or canonical contract.");
  }
  if (
    pool !== BSC_CURVE_MAINNET.pool ||
    adapter !== BSC_CURVE_MAINNET.adapter ||
    poolCodeHash.toLowerCase() !== BSC_CURVE_MAINNET.poolCodeHash.toLowerCase() ||
    adapterCodeHash.toLowerCase() !== BSC_CURVE_MAINNET.adapterCodeHash.toLowerCase() ||
    v.stableAsset !== BSC_CURVE_MAINNET.stableAsset ||
    v.stableIndex !== BSC_CURVE_MAINNET.stableIndex ||
    v.susdfrIndex !== BSC_CURVE_MAINNET.susdfrIndex
  ) {
    throw new Error("BSC Curve pool configuration does not match the pinned BNB Chain mainnet deployment.");
  }
  return {
    pool,
    poolCodeHash,
    adapter,
    adapterCodeHash,
    stableAsset: v.stableAsset,
    stableToken,
    stableIndex: v.stableIndex,
    susdfrIndex: v.susdfrIndex,
  };
}

/** Browser parser for public `curve` config returned by `GET /api/bsc/buy` or `GET /api/bsc/redeem`. */
export function parseBscCurvePoolPublic(raw: unknown): BscCurvePoolPublic | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid BSC Curve pool details.");
  const v = raw as Record<string, unknown>;
  const pool = baseAddress(v.pool, "BSC Curve pool");
  const adapter = baseAddress(v.adapter, "BSC Curve rate adapter");
  if (pool.toLowerCase() === adapter.toLowerCase()) throw new Error("BSC Curve pool and adapter must differ.");
  if (v.stableAsset !== "USDT" && v.stableAsset !== "USDC") throw new Error("Unsupported BSC Curve stable asset.");
  if ((v.stableIndex !== 0 && v.stableIndex !== 1) || (v.susdfrIndex !== 0 && v.susdfrIndex !== 1) || v.stableIndex === v.susdfrIndex) {
    throw new Error("Invalid BSC Curve coin indices.");
  }
  const forbidden = new Set<string>([
    BSC_ASSETS.USDT.token,
    BSC_ASSETS.USDT.pool,
    BSC_ASSETS.USDC.token,
    BSC_ASSETS.USDC.pool,
    BRIDGE.endpoint,
    MAINNET_SHARE_BRIDGE.oft,
    MAINNET_SHARE_BRIDGE.adapter,
    BSC_CURVE_MAINNET.factory,
    BSC_CURVE_MAINNET.rateFeed,
    BSC_MORPHO.address,
    BSC_MORPHO.irm,
  ].map((a) => a.toLowerCase()));
  if (forbidden.has(pool.toLowerCase()) || forbidden.has(adapter.toLowerCase())) {
    throw new Error("BSC Curve pool or adapter overlaps another bridge or canonical contract.");
  }
  if (
    pool !== BSC_CURVE_MAINNET.pool ||
    adapter !== BSC_CURVE_MAINNET.adapter ||
    v.stableAsset !== BSC_CURVE_MAINNET.stableAsset ||
    v.stableIndex !== BSC_CURVE_MAINNET.stableIndex ||
    v.susdfrIndex !== BSC_CURVE_MAINNET.susdfrIndex
  ) {
    throw new Error("BSC Curve pool details do not match the pinned BNB Chain mainnet deployment.");
  }
  return {
    pool,
    adapter,
    stableAsset: v.stableAsset,
    stableToken: BSC_ASSETS[v.stableAsset].token,
    stableIndex: v.stableIndex,
    susdfrIndex: v.susdfrIndex,
  };
}
