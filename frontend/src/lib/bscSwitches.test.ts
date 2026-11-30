import {afterEach, describe, expect, it, vi} from "vitest";
import {keccak256} from "viem";
import {bscBuyBuildEnabled, bscMorphoBuildEnabled, bscRedeemBuildEnabled} from "./bscBridge";
import {loadBscBuyConfig, loadBscBuyTrackingConfig} from "./bscBuy.server";
import {loadBscMorphoConfig, loadBscReadAccess, loadBscRedeemConfig, loadBscRedeemTrackingConfig} from "./bscFeatures.server";
import {bscMarketLaunch, bscMorphoMarketId} from "./bscMorphoMarket";
import {primaryMintBuildEnabled} from "./bscPrimaryPolicy";
import {bridgeJson} from "./bscBuyQuote";
import {COMPOSER, COMPOSER_CODE, redeemBindings} from "@/test/fixtures/bscRedeem";
import {mainnetPrimaryFixture} from "@/test/fixtures/bscMainnetPrimary";
import {GET as buyGET, POST as buyPOST} from "@/app/api/bsc/buy/route";
import {POST as buyReadPOST} from "@/app/api/bsc/buy/read/route";
import {GET as positionGET} from "@/app/api/bsc/buy/position/route";
import {POST as buyStatusPOST} from "@/app/api/bsc/buy/status/route";
import {GET as redeemGET, POST as redeemPOST} from "@/app/api/bsc/redeem/route";
import {POST as redeemStatusPOST} from "@/app/api/bsc/redeem/status/route";
import {GET as morphoGET} from "@/app/api/bsc/morpho/route";
import {POST as rpcPOST} from "@/app/api/bsc/rpc/route";

/**
 * The ten BNB Chain switches (Corrovera BP-W1-09's switch tests). Each opens only on the exact string "true": unset,
 * empty, "TRUE", "1" and "yes" all stay closed, with every other input staged as it would be in production.
 */
const ORACLE = "0x1000000000000000000000000000000000000001", FEED = "0x2000000000000000000000000000000000000002";
const MARKET = {oracle: ORACLE, oracleCodeHash: keccak256("0x01"), rateFeed: FEED, rateFeedCodeHash: keccak256("0x02"), marketId: bscMorphoMarketId({oracle: ORACLE}), fromBlock: "134000000"};
const primary = mainnetPrimaryFixture();
/** Every deployment input, both RPC URLs and the primary policy: everything except the switches themselves. */
const STAGED: Record<string, string> = {
  NEXT_PUBLIC_CHAIN_ID: "1", NEXT_PUBLIC_BSC_BRIDGE_PROFILE: "",
  BSC_BUY_DEPLOYMENT_JSON: JSON.stringify(redeemBindings()),
  BSC_REDEEM_DEPLOYMENT_JSON: JSON.stringify({composer: COMPOSER, composerCodeHash: keccak256(COMPOSER_CODE), ethereumStartBlock: "300"}),
  BSC_MORPHO_MARKET_JSON: JSON.stringify(MARKET),
  BSC_PRIMARY_MINT_POLICY_JSON: bridgeJson(primary.policy), NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH: primary.policyHash,
  BSC_BUY_ETHEREUM_RPC_URL: "https://ethereum.invalid/credential-must-not-leak", BSC_BUY_BSC_RPC_URL: "https://bsc.invalid/credential-must-not-leak",
};
const SWITCHES = ["NEXT_PUBLIC_CROSS_CHAIN_BUY", "BSC_BUY_ENABLED", "BSC_PRIMARY_MINT_ENABLED", "NEXT_PUBLIC_BSC_PRIMARY_MINT", "NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT",
  "NEXT_PUBLIC_BSC_REDEEM", "BSC_REDEEM_ENABLED", "NEXT_PUBLIC_BSC_MORPHO", "BSC_MORPHO_LENDING_ENABLED", "BSC_MORPHO_BORROWING_ENABLED"] as const;
type Switch = typeof SWITCHES[number];
function stage(env: Record<string, string | undefined>) {for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);}
/** Every switch on, with `name` at `value`. NEXT_PUBLIC_BSC_PRIMARY_MINT is the testnet profile's own switch. */
function env(name: Switch, value: string | undefined) {
  const all: Record<string, string | undefined> = {...STAGED, ...Object.fromEntries(SWITCHES.map(k => [k, "true"]))};
  all[name] = value;
  if (name === "NEXT_PUBLIC_BSC_PRIMARY_MINT") {all.NEXT_PUBLIC_CHAIN_ID = "11155111"; all.NEXT_PUBLIC_BSC_BRIDGE_PROFILE = "sepolia-bsc-testnet";}
  stage(all);
  return all;
}
const opens = (f: () => unknown) => {try {const v = f(); return v !== false && v !== undefined;} catch {return false;}};
/** What each switch alone opens, with every other input in place. A build switch is read in two places, the browser's
 *  build check and the server's loader; each is checked on its own, so one place cannot hide the other. */
const GATE: Record<Switch, (e: Record<string, string | undefined>) => boolean[]> = {
  NEXT_PUBLIC_CROSS_CHAIN_BUY: e => [bscBuyBuildEnabled(), opens(() => loadBscBuyTrackingConfig(e))],
  BSC_BUY_ENABLED: e => [opens(() => loadBscBuyConfig(e))],
  BSC_PRIMARY_MINT_ENABLED: e => [opens(() => loadBscBuyConfig(e).primaryPolicy)],
  NEXT_PUBLIC_BSC_PRIMARY_MINT: () => [primaryMintBuildEnabled()],
  NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT: () => [primaryMintBuildEnabled()],
  NEXT_PUBLIC_BSC_REDEEM: e => [bscRedeemBuildEnabled(), opens(() => loadBscRedeemTrackingConfig(e))],
  BSC_REDEEM_ENABLED: e => [opens(() => loadBscRedeemConfig(e))],
  NEXT_PUBLIC_BSC_MORPHO: e => [bscMorphoBuildEnabled(), opens(() => loadBscMorphoConfig(e))],
  BSC_MORPHO_LENDING_ENABLED: e => [bscMarketLaunch(e).lending],
  BSC_MORPHO_BORROWING_ENABLED: e => [bscMarketLaunch(e).borrowing],
};
afterEach(() => vi.unstubAllEnvs());

describe("every BNB Chain switch opens only on the exact string \"true\"", () => {
  for (const name of SWITCHES) {
    it.each([undefined, "", "TRUE", "1", "yes", " true"])(`${name} stays closed at %j`, value => {
      const readers = GATE[name](env(name, value));
      expect(readers).toEqual(readers.map(() => false));
    });
    it(`${name} opens at "true"`, () => {
      const readers = GATE[name](env(name, "true"));
      expect(readers).toEqual(readers.map(() => true));
    });
  }
});

describe("staged production inputs with every switch unset", () => {
  const off = () => stage({...STAGED, ...Object.fromEntries(SWITCHES.map(k => [k, undefined]))});
  it("open nothing", () => {
    off();
    expect([bscBuyBuildEnabled(), bscRedeemBuildEnabled(), bscMorphoBuildEnabled(), primaryMintBuildEnabled()]).toEqual([false, false, false, false]);
    for (const load of [() => loadBscBuyConfig(), () => loadBscBuyTrackingConfig(), () => loadBscRedeemConfig(), () => loadBscRedeemTrackingConfig(), () => loadBscMorphoConfig(), () => loadBscReadAccess()]) {
      expect(load).toThrow();
    }
    expect(bscMarketLaunch(process.env)).toEqual({lending: false, borrowing: false});
  });
  it("answer 503 on every /api/bsc route, and never mention a provider", async () => {
    off();
    const post = (body: unknown) => new Request("http://local.invalid/api/bsc", {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify(body)});
    const get = () => new Request("http://local.invalid/api/bsc?account=0x9999999999999999999999999999999999999999");
    const responses = await Promise.all([buyGET(get()), buyPOST(post({})), buyReadPOST(post({method: "eth_chainId", params: []})), positionGET(get()), buyStatusPOST(post({})),
      redeemGET(get()), redeemPOST(post({})), redeemStatusPOST(post({})), morphoGET(get()), rpcPOST(post({jsonrpc: "2.0", id: 1, method: "eth_blockNumber"}))]);
    expect(responses.map(r => r.status)).toEqual(Array(10).fill(503));
    for (const r of responses) expect(await r.text()).not.toMatch(/credential|invalid\//);
  });
  it("leave a primary mint closed without its own server switch, even with the build switch on", () => {
    off(); stage({NEXT_PUBLIC_CROSS_CHAIN_BUY: "true", BSC_BUY_ENABLED: "true", NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT: "true"});
    expect(primaryMintBuildEnabled()).toBe(true);
    expect(loadBscBuyConfig().primaryPolicy).toBeUndefined();
  });
});

describe("tracking and recovery while new purchases are closed (owner decision W-D4 (1), AE-W-03)", () => {
  it("tracking and recovery reads need only the build switch", () => {
    stage({...STAGED, ...Object.fromEntries(SWITCHES.map(k => [k, undefined])), NEXT_PUBLIC_CROSS_CHAIN_BUY: "true"});
    expect(() => loadBscBuyConfig()).toThrow(/not enabled/);
    expect(loadBscBuyTrackingConfig().bindings.oft).toBe(redeemBindings().oft);
    expect(loadBscReadAccess().config.bindings.oft).toBe(redeemBindings().oft);
    stage({NEXT_PUBLIC_CROSS_CHAIN_BUY: undefined, NEXT_PUBLIC_BSC_REDEEM: "true"});
    expect(() => loadBscRedeemConfig()).toThrow(/not enabled/);
    expect(loadBscRedeemTrackingConfig().redeem.composer).toBe(COMPOSER);
    expect(loadBscReadAccess().targets.length).toBeGreaterThan(0);
  });
});
