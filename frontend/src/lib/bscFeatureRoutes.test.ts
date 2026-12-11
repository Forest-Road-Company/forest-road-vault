import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {encodeErrorResult, keccak256} from "viem";
import {COMPOSER, COMPOSER_CODE, NOW, OWNER, healthyChains, redeemBindings} from "@/test/fixtures/bscRedeem";
import {BSC_ORACLE_ABI, bscMorphoMarketId} from "./bscMorphoMarket";

const h = vi.hoisted(() => ({clients: null as unknown, calls: 0, throwProvider: false, revert: null as null | string}));
vi.mock("@/lib/bscBuy.server", async original => {
  const actual = await original<typeof import("./bscBuy.server")>();
  return {...actual, ensureBscRpcChainId: async () => {}, bridgeReader: (client: unknown) => client, bridgeClients: () => {
    h.calls++;
    if (h.throwProvider) throw new Error("https://rpc.invalid/credential-must-not-leak");
    return h.clients;
  }};
});
import {GET as redeemGET, POST as redeemPOST} from "@/app/api/bsc/redeem/route";
import {GET as morphoGET} from "@/app/api/bsc/morpho/route";
import {POST as readPOST} from "@/app/api/bsc/buy/read/route";
import {GET as positionGET} from "@/app/api/bsc/buy/position/route";
import {POST as statusPOST} from "@/app/api/bsc/redeem/status/route";
import {POST as rpcPOST} from "@/app/api/bsc/rpc/route";
import {GET as buyGET, POST as buyPOST} from "@/app/api/bsc/buy/route";
import {POST as buyStatusPOST} from "@/app/api/bsc/buy/status/route";
import {loadBscMorphoConfig, loadBscReadAccess, loadBscRedeemConfig, loadBscRedeemTrackingConfig} from "./bscFeatures.server";
import {MAINNET_SHARE_BRIDGE, plainSend, sendCalldata} from "./bscBridge";
import {redeemPayload, REDEEM} from "./bscRedeem";
import {clearComposerVerificationCache} from "./bscRedeemQuote";

const ORACLE = "0x1000000000000000000000000000000000000001", FEED = "0x2000000000000000000000000000000000000002";
const market = {oracle: ORACLE, oracleCodeHash: keccak256("0x01"), rateFeed: FEED, rateFeedCodeHash: keccak256("0x02"), marketId: bscMorphoMarketId({oracle: ORACLE}), fromBlock: "134000000"};
const post = (url: string, value: unknown, headers: Record<string, string> = {}) => new Request(url, {method: "POST", headers: {"content-type": "application/json", ...headers}, body: JSON.stringify(value)});
const get = (headers: Record<string, string> = {}) => new Request("http://local.invalid/api/bsc", {headers});
function base() {
  vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
  vi.stubEnv("BSC_BUY_DEPLOYMENT_JSON", JSON.stringify(redeemBindings()));
  vi.stubEnv("BSC_BUY_ETHEREUM_RPC_URL", "https://ethereum.invalid/credential-must-not-leak");
  vi.stubEnv("BSC_BUY_BSC_RPC_URL", "https://bsc.invalid/credential-must-not-leak");
}
function redeemOn() {base(); vi.stubEnv("BSC_REDEEM_ENABLED", "true"); vi.stubEnv("NEXT_PUBLIC_BSC_REDEEM", "true");
  vi.stubEnv("BSC_REDEEM_DEPLOYMENT_JSON", JSON.stringify({composer: COMPOSER, composerCodeHash: keccak256(COMPOSER_CODE), ethereumStartBlock: "300"}));}
function morphoOn() {base(); vi.stubEnv("NEXT_PUBLIC_BSC_MORPHO", "true"); vi.stubEnv("BSC_MORPHO_MARKET_JSON", JSON.stringify(market));}
beforeEach(() => {vi.spyOn(Date, "now").mockReturnValue(NOW); h.calls = 0; h.throwProvider = false; const c = healthyChains(); h.clients = {ethereum: c.eth, bsc: c.bsc}; clearComposerVerificationCache();});
afterEach(() => {vi.unstubAllEnvs(); vi.restoreAllMocks();});

describe("switches default OFF", () => {
  it("keeps redemption, the market and the read proxy closed with no environment", async () => {
    for (const k of ["BSC_REDEEM_ENABLED", "NEXT_PUBLIC_BSC_REDEEM", "NEXT_PUBLIC_BSC_MORPHO", "BSC_MORPHO_MARKET_JSON", "BSC_BUY_ENABLED", "NEXT_PUBLIC_CROSS_CHAIN_BUY", "BSC_REDEEM_DEPLOYMENT_JSON"]) vi.stubEnv(k, "");
    base();
    expect(() => loadBscRedeemConfig()).toThrow(/not enabled/);
    expect(() => loadBscMorphoConfig()).toThrow(/not enabled/);
    expect(() => loadBscReadAccess()).toThrow(/unavailable/);
    expect((await redeemGET(get())).status).toBe(503);
    expect((await redeemPOST(post("http://local.invalid", {}))).status).toBe(503);
    expect((await morphoGET(get())).status).toBe(503);
    expect((await readPOST(post("http://local.invalid", {method: "eth_chainId", params: []}))).status).toBe(503);
    expect((await positionGET(new Request(`http://local.invalid?account=${OWNER}`))).status).toBe(503);
    expect(h.calls).toBe(0);
  });
  it.each([
    ["the server switch alone", () => {redeemOn(); vi.stubEnv("NEXT_PUBLIC_BSC_REDEEM", "");}],
    ["the build switch alone", () => {redeemOn(); vi.stubEnv("BSC_REDEEM_ENABLED", "");}],
    ["a testnet profile", () => {redeemOn(); vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE", "sepolia-bsc-testnet");}],
    ["an Ethereum build on another chain", () => {redeemOn(); vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "11155111");}],
    ["no composer configured", () => {redeemOn(); vi.stubEnv("BSC_REDEEM_DEPLOYMENT_JSON", "");}],
    ["a composer that overlaps a bridge contract", () => {redeemOn(); vi.stubEnv("BSC_REDEEM_DEPLOYMENT_JSON", JSON.stringify({composer: redeemBindings().adapter, composerCodeHash: keccak256("0x01"), ethereumStartBlock: "1"}));}],
  ])("redemption stays closed with %s", (_name, setup) => {setup(); expect(() => loadBscRedeemConfig()).toThrow();});
  it("the market stays closed without its configuration, or with a configuration for another market", () => {
    morphoOn(); vi.stubEnv("BSC_MORPHO_MARKET_JSON", "");
    expect(() => loadBscMorphoConfig()).toThrow(/not been configured/);
    vi.stubEnv("BSC_MORPHO_MARKET_JSON", JSON.stringify({...market, marketId: `0x${"12".repeat(32)}`}));
    expect(() => loadBscMorphoConfig()).toThrow(/invalid/);
  });
  it("opening the market page does not open lending or borrowing", async () => {
    morphoOn();
    const json = await (await morphoGET(get())).json();
    expect(json.launch).toEqual({lending: false, borrowing: false});
    expect(json.market.marketId).toBe(market.marketId);
    expect(JSON.stringify(json)).not.toContain("credential");
  });
});

describe("redemption routes", () => {
  it("serves only the public deployment identity", async () => {
    redeemOn();
    const r = await redeemGET(get());
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(JSON.parse(text)).toMatchObject({ok: true, composer: COMPOSER});
    expect(text).not.toContain("credential");
  });
  it("quotes through the real engine and returns decimal strings", async () => {
    redeemOn();
    const r = await redeemPOST(post("http://local.invalid", {account: OWNER, amount: "10000000000000000000", floor: "990000000000000000", swapBps: "50", bridgeBps: "50"}));
    expect(r.status).toBe(200);
    expect((await r.json()).quote).toMatchObject({amount: "10000000000000000000", parMeetsFloor: true});
  });
  it("refuses invalid input before any provider work, with the reviewed copy", async () => {
    redeemOn();
    const r = await redeemPOST(post("http://local.invalid", {account: OWNER, amount: "10000000000000000000", floor: "999000000000000000", swapBps: "50", bridgeBps: "50"}));
    expect(r.status).toBe(400);
    expect((await r.json()).message).toMatch(/0.95 and 0.995/);
    expect(h.calls).toBe(0);
  });
  it("passes a reviewed refusal through and hides provider failures", async () => {
    redeemOn();
    const c = healthyChains(); c.eth.set(COMPOSER, "paused", true); h.clients = {ethereum: c.eth, bsc: c.bsc};
    const paused = await redeemPOST(post("http://local.invalid", {account: OWNER, amount: "10000000000000000000", floor: "990000000000000000", swapBps: "50", bridgeBps: "50"}));
    expect((await paused.json()).message).toMatch(/redemption is paused/);
    h.throwProvider = true;
    const failed = await redeemPOST(post("http://local.invalid", {account: OWNER, amount: "10000000000000000000", floor: "990000000000000000", swapBps: "50", bridgeBps: "50"}));
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("credential-must-not-leak");
  });
});

describe("the BNB Chain read proxy", () => {
  const call = (to: string) => post("http://local.invalid", {method: "eth_call", params: [{to, data: "0xa035b1fe"}, "latest"]});
  it("opens for the market's own contracts only while the market is enabled", async () => {
    morphoOn();
    const bsc = {request: vi.fn(async () => "0x01")};
    h.clients = {ethereum: {}, bsc};
    expect((await readPOST(call(ORACLE))).status).toBe(200);
    expect((await readPOST(call("0x3000000000000000000000000000000000000003"))).status).toBe(400);
    vi.stubEnv("NEXT_PUBLIC_BSC_MORPHO", "");
    expect((await readPOST(call(ORACLE))).status).toBe(503);
  });
  it("relays a contract's revert bytes, and nothing of the provider's message", async () => {
    morphoOn();
    const revert = encodeErrorResult({abi: BSC_ORACLE_ABI, errorName: "MorphoOracle_GuardianFrozen"});
    h.clients = {ethereum: {}, bsc: {request: vi.fn(async () => {throw Object.assign(new Error("execution reverted at https://bsc.invalid/credential-must-not-leak"), {cause: {data: revert}});})}};
    const r = await readPOST(call(ORACLE));
    expect(r.status).toBe(409);
    const text = await r.text();
    expect(JSON.parse(text)).toEqual({error: "BSC call reverted.", revert});
    expect(text).not.toContain("credential");
    h.clients = {ethereum: {}, bsc: {request: vi.fn(async () => {throw new Error("https://bsc.invalid/credential-must-not-leak");})}};
    const down = await readPOST(call(ORACLE));
    expect(down.status).toBe(503);
    expect(await down.text()).not.toContain("credential");
  });
  it("verifies pure EOA bytecode before executing send(...) simulations (R1-HIGH-1 / CRV-FC2-02 parity)", async () => {
    redeemOn();
    const b = redeemBindings();
    const sendData = sendCalldata({
      ...plainSend(30101, COMPOSER, 10n * 10n ** 18n, 10n * 10n ** 18n),
      composeMsg: redeemPayload({swapBps: 50n, bridgeBps: 50n, floor: REDEEM.minFloor}),
      extraOptions: "0x",
    }, 3_000n, OWNER);
    const sendReq = () => post("http://local.invalid", {
      method: "eth_call",
      params: [{to: b.oft, from: OWNER, data: sendData, value: `0x${(3_000n).toString(16)}`}, "latest"],
    });
    // Contract bytecode on sender -> refused with 400 before eth_call runs.
    const contractBsc = {request: vi.fn(async ({method}: {method: string}) => method === "eth_getCode" ? "0x6001" : "0x01")};
    h.clients = {ethereum: {}, bsc: contractBsc};
    const blocked = await readPOST(sendReq());
    expect(blocked.status).toBe(400);
    expect(contractBsc.request).toHaveBeenCalledTimes(1);
    // Pure EOA (0x) -> proceeds to eth_call and returns 200.
    const eoaBsc = {request: vi.fn(async ({method}: {method: string}) => method === "eth_getCode" ? "0x" : "0x01")};
    h.clients = {ethereum: {}, bsc: eoaBsc};
    expect((await readPOST(sendReq())).status).toBe(200);
    expect(eoaBsc.request).toHaveBeenCalledTimes(2);
  });
});

const quoteBody = {account: OWNER, amount: "10000000000000000000", floor: "990000000000000000", swapBps: "50", bridgeBps: "50"};
describe("redemption closed, saved redemptions still visible (owner decision W-D4 (1))", () => {
  it("serves the identity and status with only BSC_REDEEM_ENABLED off, and refuses a quote", async () => {
    redeemOn(); vi.stubEnv("BSC_REDEEM_ENABLED", "");
    expect(() => loadBscRedeemConfig()).toThrow(/not enabled/);
    expect(loadBscRedeemTrackingConfig().redeem.composer).toBe(COMPOSER);
    expect((await redeemGET(get())).status).toBe(200);
    expect((await redeemPOST(post("http://local.invalid", quoteBody))).status).toBe(503);
    const c = healthyChains();
    c.eth.set(COMPOSER, "requests", [OWNER, 0, 0, 0, false, 0n, 0n, 0n, `0x${"0".repeat(64)}`, 0n, 0n]).set("0x1a44076050125825900e736c501f859c50fE728c", "composeQueue", `0x${"0".repeat(64)}`);
    h.clients = {ethereum: c.eth, bsc: c.bsc};
    const status = await statusPOST(post("http://local.invalid", {guid: `0x${"ab".repeat(32)}`, cursor: {}}));
    expect(status.status).toBe(200);
    expect((await status.json()).status.compose).toBe("in-flight");
  });
  it("closes all of it with the build switch off", async () => {
    redeemOn(); vi.stubEnv("NEXT_PUBLIC_BSC_REDEEM", "");
    expect(() => loadBscRedeemTrackingConfig()).toThrow(/not enabled/);
    expect((await redeemGET(get())).status).toBe(503);
    expect((await statusPOST(post("http://local.invalid", {guid: `0x${"ab".repeat(32)}`, cursor: {}}))).status).toBe(503);
    expect(h.calls).toBe(0);
  });
});

describe("every BNB Chain route serves this site only (Corrovera BP-W2-08)", () => {
  const all = (headers: Record<string, string>) => [
    () => redeemGET(get(headers)), () => redeemPOST(post("http://local.invalid", quoteBody, headers)), () => morphoGET(get(headers)),
    () => statusPOST(post("http://local.invalid", {guid: `0x${"ab".repeat(32)}`, cursor: {}}, headers)),
    () => readPOST(post("http://local.invalid", {method: "eth_chainId", params: []}, headers)),
    () => positionGET(new Request(`http://local.invalid?account=${OWNER}`, {headers})),
    () => rpcPOST(post("http://local.invalid", {jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: []}, headers)),
  ];
  it("refuses a foreign origin and a cross-site fetch with 403 when on, before provider work", async () => {
    redeemOn(); morphoOn();
    for (const headers of [{origin: "https://evil.example"}, {"sec-fetch-site": "cross-site"}] as Record<string, string>[]) for (const call of all(headers)) expect((await call()).status).toBe(403);
    expect(h.calls).toBe(0);
  });
  it("answers 503 first while off, whatever the origin", async () => {
    base();
    for (const call of all({origin: "https://evil.example"})) expect((await call()).status).toBe(503);
  });
  it("allows a request with no Origin, and one from this site", async () => {
    redeemOn();
    expect((await redeemGET(get())).status).toBe(200);
    expect((await redeemGET(get({origin: "http://local.invalid", "sec-fetch-site": "same-origin"}))).status).toBe(200);
  });
});

describe("the configured share bridge must be the live one (Corrovera BP-W2-03, the now check)", () => {
  it("closes every route that loads the bindings when the configuration names another OFT", async () => {
    redeemOn(); morphoOn(); vi.stubEnv("NEXT_PUBLIC_CROSS_CHAIN_BUY", "true"); vi.stubEnv("BSC_BUY_ENABLED", "true");
    vi.stubEnv("BSC_BUY_DEPLOYMENT_JSON", JSON.stringify({...redeemBindings(), oft: `${MAINNET_SHARE_BRIDGE.oft.slice(0, -2)}00`}));
    for (const call of [() => redeemGET(get()), () => redeemPOST(post("http://local.invalid", quoteBody)), () => morphoGET(get()),
      () => statusPOST(post("http://local.invalid", {guid: `0x${"ab".repeat(32)}`, cursor: {}})), () => readPOST(post("http://local.invalid", {method: "eth_chainId", params: []})),
      () => positionGET(new Request(`http://local.invalid?account=${OWNER}`)), () => buyGET(get()), () => buyPOST(post("http://local.invalid", {})),
      () => buyStatusPOST(post("http://local.invalid", {})), () => rpcPOST(post("http://local.invalid", {jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: []}))]) {
      expect((await call()).status).toBe(503);
    }
    expect(h.calls).toBe(0);
  });
});
