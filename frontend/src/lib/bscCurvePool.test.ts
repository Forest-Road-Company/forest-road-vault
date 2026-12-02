import {describe, expect, it} from "vitest";
import {getAddress} from "viem";
import {EMPTY_CODE_HASH} from "./baseBridge";
import {BSC_ASSETS} from "./bscBridge";
import {
  BSC_CURVE_MAINNET,
  parseBscCurvePoolConfig,
  parseBscCurvePoolPublic,
  toPublicBscCurvePool,
} from "./bscCurvePool";
import {loadBscCurvePoolConfig, loadBscReadAccess} from "./bscFeatures.server";
import {fixtureBindings} from "@/test/fixtures/bscBridge";

const POOL_HASH = BSC_CURVE_MAINNET.poolCodeHash;
const ADAPTER_HASH = BSC_CURVE_MAINNET.adapterCodeHash;

const VALID_CURVE_RAW = {
  pool: BSC_CURVE_MAINNET.pool,
  poolCodeHash: POOL_HASH,
  adapter: BSC_CURVE_MAINNET.adapter,
  adapterCodeHash: ADAPTER_HASH,
  stableAsset: "USDT",
  stableIndex: 0,
  susdfrIndex: 1,
};

describe("bscCurvePool config & server loaders", () => {
  it("parses valid live mainnet BSC Curve pool JSON and builds public projection", () => {
    const bindings = fixtureBindings();
    const parsed = parseBscCurvePoolConfig(VALID_CURVE_RAW, bindings);
    expect(parsed.pool).toBe(BSC_CURVE_MAINNET.pool);
    expect(parsed.adapter).toBe(BSC_CURVE_MAINNET.adapter);
    expect(parsed.stableAsset).toBe("USDT");
    expect(parsed.stableToken).toBe(BSC_ASSETS.USDT.token);
    expect(parsed.stableIndex).toBe(0);
    expect(parsed.susdfrIndex).toBe(1);

    const pub = toPublicBscCurvePool(parsed);
    expect(parseBscCurvePoolPublic(pub)).toEqual(pub);
    expect(parseBscCurvePoolPublic(undefined)).toBeNull();
    expect(parseBscCurvePoolPublic(null)).toBeNull();
  });

  it("rejects malformed, unchecksummed, empty-hash, duplicate-hash, and overlapping Curve configs", () => {
    const bindings = fixtureBindings();
    expect(() => parseBscCurvePoolConfig(null, bindings)).toThrow();
    expect(() => parseBscCurvePoolConfig({...VALID_CURVE_RAW, pool: VALID_CURVE_RAW.pool.toLowerCase()}, bindings)).toThrow();
    expect(() => parseBscCurvePoolConfig({...VALID_CURVE_RAW, poolCodeHash: EMPTY_CODE_HASH}, bindings)).toThrow();
    expect(() => parseBscCurvePoolConfig({...VALID_CURVE_RAW, adapterCodeHash: POOL_HASH}, bindings)).toThrow();
    expect(() => parseBscCurvePoolConfig({...VALID_CURVE_RAW, adapter: VALID_CURVE_RAW.pool}, bindings)).toThrow();
    expect(() => parseBscCurvePoolConfig({...VALID_CURVE_RAW, stableAsset: "DAI"}, bindings)).toThrow();
    expect(() => parseBscCurvePoolConfig({...VALID_CURVE_RAW, stableIndex: 1, susdfrIndex: 1}, bindings)).toThrow();
    expect(() => parseBscCurvePoolConfig({...VALID_CURVE_RAW, pool: bindings.oft}, bindings)).toThrow(/overlaps/);
    expect(() => parseBscCurvePoolConfig({...VALID_CURVE_RAW, adapter: BSC_ASSETS.USDT.token}, bindings)).toThrow(/overlaps/);
    expect(() => parseBscCurvePoolConfig({...VALID_CURVE_RAW, pool: BSC_CURVE_MAINNET.factory}, bindings)).toThrow(/overlaps/);
    expect(() => parseBscCurvePoolPublic({pool: getAddress("0x1111111111111111111111111111111111111111"), adapter: getAddress("0x1111111111111111111111111111111111111111"), stableAsset: "USDT", stableIndex: 0, susdfrIndex: 1})).toThrow();
  });

  it("returns null from loadBscCurvePoolConfig when unset or on testnet, and adds Curve targets to loadBscReadAccess on mainnet", () => {
    const bindings = fixtureBindings();
    expect(loadBscCurvePoolConfig({NEXT_PUBLIC_CHAIN_ID: "1"}, bindings)).toBeNull();
    expect(
      loadBscCurvePoolConfig(
        {
          NEXT_PUBLIC_CHAIN_ID: "11155111",
          NEXT_PUBLIC_BSC_BRIDGE_PROFILE: "sepolia-bsc-testnet",
          BSC_CURVE_POOL_JSON: JSON.stringify(VALID_CURVE_RAW),
        },
        bindings,
      ),
    ).toBeNull();

    const loaded = loadBscCurvePoolConfig(
      {
        NEXT_PUBLIC_CHAIN_ID: "1",
        BSC_CURVE_POOL_JSON: JSON.stringify(VALID_CURVE_RAW),
      },
      bindings,
    );
    expect(loaded?.pool).toBe(BSC_CURVE_MAINNET.pool);

    expect(() =>
      loadBscCurvePoolConfig({NEXT_PUBLIC_CHAIN_ID: "1", BSC_CURVE_POOL_JSON: "{bad"}, bindings),
    ).toThrow(/invalid/);

    const access = loadBscReadAccess({
      NEXT_PUBLIC_CHAIN_ID: "1",
      NEXT_PUBLIC_CROSS_CHAIN_BUY: "true",
      BSC_BUY_DEPLOYMENT_JSON: JSON.stringify(bindings),
      BSC_BUY_ETHEREUM_RPC_URL: "https://eth.example.invalid",
      BSC_BUY_BSC_RPC_URL: "https://bsc.example.invalid",
      BSC_CURVE_POOL_JSON: JSON.stringify(VALID_CURVE_RAW),
    });
    expect(access.targets).toContain(BSC_CURVE_MAINNET.pool);
    expect(access.targets).toContain(BSC_CURVE_MAINNET.adapter);
  });
});
