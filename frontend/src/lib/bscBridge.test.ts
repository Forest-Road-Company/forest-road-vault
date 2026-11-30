import {decodeAbiParameters, decodeFunctionData, zeroAddress, type Address, type Hex} from "viem";
import {existsSync, readFileSync} from "node:fs";
import {resolve} from "node:path";
import {getAddress} from "viem";
import {describe, expect, it} from "vitest";
import {BSC_MORPHO} from "./bscMorphoMarket";
import {bridgeNetworkFor} from "./bscNetworks";
import {REDEEM_COMPOSER_BINDINGS} from "./bscRedeem";
import {MAINNET_SHARE_BRIDGE, BRIDGE, BSC_ASSETS, STARGATE_ABI, address, bindingId, bscBuyBuildEnabled, bscShares, buyPayload, depositPayload, executorOptions, hash, minimumShares, parseBindings, plainSend, recipientWord, roundedShares, sendCalldata, uint, type BridgeBindings} from "./bscBridge";

const ALICE = "0x1111111111111111111111111111111111111111" as const;
export function fixtureBindings(): BridgeBindings {
  return parseBindings({adapter: MAINNET_SHARE_BRIDGE.adapter, oft: MAINNET_SHARE_BRIDGE.oft, buyComposer: "0x3333333333333333333333333333333333333333", depositComposer: "0x4444444444444444444444444444444444444444", directRoute: "0x5555555555555555555555555555555555555555", stakeRoute: "0x6666666666666666666666666666666666666666", usdtSwapper: "0x7777777777777777777777777777777777777777", v3Quoter: "0x8888888888888888888888888888888888888888", directRouteId: "1", stakeRouteId: "2", ethereumStartBlock: "100", bscStartBlock: "200", codeHashes: Object.fromEntries(["adapter", "oft", "buyComposer", "depositComposer", "directRoute", "stakeRoute", "usdtSwapper", "v3Quoter"].map(k => [k, `0x${"ab".repeat(32)}`]))});
}
const word = (n: bigint) => n.toString(16).padStart(64, "0");

describe("BSC exact amounts and Solidity payloads", () => {
  it("retains distinct Ethereum, BSC and shared precisions", () => {
    expect(BRIDGE.ethereumShareDecimals).toBe(24); expect(BRIDGE.bscShareDecimals).toBe(18);
    expect(BSC_ASSETS.USDC.decimals).toBe(18); expect(BSC_ASSETS.USDT.decimals).toBe(18);
    expect(bscShares(10n ** 24n)).toBe(10n ** 18n);
    expect(roundedShares(10n ** 24n + 10n ** 18n - 1n)).toBe(10n ** 24n);
  });
  it("encodes the public buy as exactly three Solidity static words", () => {
    const shares = 25n * 10n ** 24n;
    expect(buyPayload(2n, ALICE, shares)).toBe(`0x${word(2n)}${"0".repeat(24)}${ALICE.slice(2)}${word(shares)}`);
    expect(decodeAbiParameters([{type:"uint256"},{type:"bytes32"},{type:"uint256"}],buyPayload(2n,ALICE,shares))).toEqual([2n,recipientWord(ALICE),shares]);
  });
  it("uses the distinct partner deposit payload, with no route or mint mode flag", () => {
    expect(depositPayload(ALICE, 1n, 7n)).toBe(`0x${"0".repeat(24)}${ALICE.slice(2)}${word(1n)}${word(7n)}`);
  });
  it("matches Type3 OptionsBuilder receive and compose bytes", () => {
    const funding = 123_456n;
    // Independently laid out worker/type/length and fixed-width payload fields.
    const expected = `0x0003` + `01001101` + (300_000n).toString(16).padStart(32,"0") +
      `01002303` + `0000` + (4_000_000n).toString(16).padStart(32,"0") + funding.toString(16).padStart(32,"0");
    expect(executorOptions(funding)).toBe(expected);
  });
  it("rounds the user's minimum up to a transferable shared unit", () => {
    expect(minimumShares(10n ** 24n + 1n,5n)).toBe(999_500n * 10n ** 18n);
    expect(minimumShares(10n ** 18n,5n)).toBe(10n ** 18n);
  });
  it("preserves the output bound over 10,000 deterministic rounding cases", () => {
    let seed = 0x1234abcd;
    for (let i=0;i<10_000;i++) {
      seed = (Math.imul(seed,1664525)+1013904223)>>>0;
      const shares = (BigInt(seed)+1n)*10n ** 18n + BigInt(i);
      const slip = 5n + BigInt(seed % 296);
      const m = minimumShares(shares,slip);
      expect(m % 10n ** 18n).toBe(0n);
      expect(m*10_000n).toBeGreaterThanOrEqual(roundedShares(shares)*(10_000n-slip));
      expect(m).toBeLessThanOrEqual(roundedShares(shares));
      expect(bscShares(m)*10n ** 6n).toBe(m);
    }
  });
  it("constructs a payable taxi send to the named composer and a source-chain refund", () => {
    const p = {...plainSend(30101,ALICE,100n,99n),composeMsg:buyPayload(1n,ALICE,1n)};
    const call = decodeFunctionData({abi:STARGATE_ABI,data:sendCalldata(p,5n,ALICE)});
    expect(call.functionName).toBe("send");
    expect(call.args).toEqual([p,{nativeFee:5n,lzTokenFee:0n},ALICE]);
    expect(p.oftCmd).toBe("0x");
  });
  it.each([0n,-1n])("rejects non-positive share quote %s", n => expect(()=>roundedShares(n)).toThrow());
  it.each([-1n,1n,10n**18n-1n])("rejects unbridgeable shares %s", n => expect(()=>bscShares(n)).toThrow());
  it.each([0n,-1n,1n<<128n])("rejects invalid compose value %s", n => expect(()=>executorOptions(n)).toThrow());
  it.each([0n,4n,301n])("rejects unsupported slippage %s", n=>expect(()=>minimumShares(10n**24n,n)).toThrow());
  it("rejects zero-precision minimum and zero native fee",()=>{
    expect(()=>minimumShares(1n,5n)).toThrow();expect(()=>sendCalldata(plainSend(30101,ALICE,1n),0n,ALICE)).toThrow();
  });
  it.each([[-1n,1n],[1n<<256n,1n],[1n,0n],[1n,1n<<256n]])("rejects invalid buy bounds %s %s",(route,minimum)=>expect(()=>buyPayload(route,ALICE,minimum)).toThrow());
  it.each([[0n,1n],[1n<<256n,1n],[1n,-1n],[1n,1n<<256n]])("rejects invalid deposit bounds %s %s",(minimum,out)=>expect(()=>depositPayload(ALICE,minimum,out)).toThrow());
});

describe("BSC deployment inputs fail closed",()=>{
  it("does not enable the feature by default",()=>expect(bscBuyBuildEnabled()).toBe(false));
  it.each([null,1,[],"0",{}])("refuses incomplete bindings %j",v=>expect(()=>parseBindings(v)).toThrow());
  it("accepts complete public bindings and gives them a stable identity",()=>{
    const b=fixtureBindings();expect(parseBindings(b)).toEqual(b);expect(bindingId(b)).toMatch(/^0x[0-9a-f]{64}$/);
    expect(bindingId({...b,stakeRouteId:"3"})).not.toBe(bindingId(b));
  });
  it("refuses overlapping addresses or route IDs",()=>{
    const b=fixtureBindings();expect(()=>parseBindings({...b,oft:b.adapter})).toThrow(/overlap/);
    expect(()=>parseBindings({...b,stakeRouteId:b.directRouteId})).toThrow(/overlap/);
  });
  it("refuses missing or zero runtime hashes",()=>{
    const b=fixtureBindings();expect(()=>parseBindings({...b,codeHashes:null})).toThrow();
    expect(()=>parseBindings({...b,codeHashes:{...b.codeHashes,oft:`0x${"00".repeat(32)}`}})).toThrow();
  });
  it.each(["01","1.0","-1"," 1",1,null,"1e18",(1n<<256n).toString()])("rejects noncanonical uint %j",v=>expect(()=>uint(v,"amount")).toThrow());
  it("accepts zero, uint maximum and strict bit bounds",()=>{
    expect(uint("0","zero")).toBe(0n);expect(uint(((1n<<256n)-1n).toString(),"max")).toBe((1n<<256n)-1n);
    expect(()=>uint((1n<<64n).toString(),"block",64)).toThrow();
  });
  it.each([zeroAddress,"0x11",null,5])("rejects invalid recipient %j",v=>expect(()=>address(v)).toThrow());
  it("rejects a noncanonical bytes32 recipient passed as an EVM address",()=>expect(()=>recipientWord(`0x01${"00".repeat(31)}` as Address)).toThrow());
  it.each(["0x",`0x${"00".repeat(32)}`,null])("rejects invalid hash %j",v=>expect(()=>hash(v)).toThrow());
  it("normalizes a valid hash",()=>expect(hash(`0x${"AB".repeat(32)}` as Hex)).toBe(`0x${"ab".repeat(32)}`));
});

/** Changes one byte of an address. */
const oneByte = (a: string) => getAddress(`${a.slice(0, -2)}${a.slice(-2).toLowerCase() === "00" ? "01" : "00"}`);
describe("the live share bridge, checked now (Corrovera BP-W2-03, frontend half)", () => {
  it("refuses, on the mainnet profile, an OFT or an adapter other than the live ones, each one byte off", () => {
    const b = fixtureBindings();
    expect(() => parseBindings({...b, oft: oneByte(b.oft)})).toThrow("The configured BNB Chain OFT is not the live sUSDfr OFT.");
    expect(() => parseBindings({...b, adapter: oneByte(b.adapter)})).toThrow("The configured share bridge adapter is not the live lockbox.");
    expect(parseBindings({...b, oft: b.oft.toLowerCase(), adapter: b.adapter.toLowerCase()})).toEqual(b);
  });
  it("leaves the testnet profile to its own explicit bindings", () => {
    const testnet = bridgeNetworkFor("sepolia-bsc-testnet");
    const hashes = Object.fromEntries(["usdfr", "vault", "compliance", "poolManager", "v4Quoter"].map((k, i) => [k, `0x${(i + 1).toString(16).padStart(64, "0")}`]));
    const protocol = Object.fromEntries(["usdfr", "vault", "compliance", "poolManager", "v4Quoter"].map((k, i) => [k, `0x${(0xa1 + i).toString(16).padStart(40, "0")}`]));
    const b = {...fixtureBindings(), adapter: "0x9999999999999999999999999999999999999991", oft: "0x9999999999999999999999999999999999999992", profile: testnet.id, protocol, protocolCodeHashes: hashes};
    expect(parseBindings(b, testnet).oft).toBe(getAddress("0x9999999999999999999999999999999999999992"));
  });
  it("is the same pair the market and the redemption composer pin", () => {
    expect(BSC_MORPHO.collateralToken).toBe(MAINNET_SHARE_BRIDGE.oft);
    expect(REDEEM_COMPOSER_BINDINGS.shareAdapter).toBe(MAINNET_SHARE_BRIDGE.adapter);
  });
  // The public frontend sync does not carry bsc-bridge: skip honestly there, fail where FRV_REQUIRE_CROSS_PACKAGE=1.
  const policy = resolve(process.cwd(), "../bsc-bridge/script/MainnetActivePolicy.sol");
  it.runIf(existsSync(policy) || process.env.FRV_REQUIRE_CROSS_PACKAGE === "1")("is the pair bsc-bridge's reviewed active policy names", () => {
    const text = readFileSync(policy, "utf8");
    const constant = (name: string) => getAddress(text.match(new RegExp(`address internal constant ${name} = (0x[0-9a-fA-F]{40});`))![1]);
    expect(constant("OFT")).toBe(MAINNET_SHARE_BRIDGE.oft);
    expect(constant("ADAPTER")).toBe(MAINNET_SHARE_BRIDGE.adapter);
  });
  // Stream 1 commits the deployment manifest (its v2 section 10.1). Until then this case skips; once it exists, phase 1's
  // OFT and adapter must equal these constants.
  const manifest = resolve(process.cwd(), "../bsc-bridge/deployments/bsc-mainnet.json");
  it.runIf(existsSync(manifest))("is the pair the reviewed deployment manifest records for phase 1", () => {
    const m = JSON.parse(readFileSync(manifest, "utf8")) as {schema: string; phase1: {ethereum: {adapter: {address: string}}; bsc: {oft: {address: string}}}};
    expect(m.schema).toBe("FRV_BSC_MAINNET_DEPLOYMENT_V1");
    expect(getAddress(m.phase1.bsc.oft.address)).toBe(MAINNET_SHARE_BRIDGE.oft);
    expect(getAddress(m.phase1.ethereum.adapter.address)).toBe(MAINNET_SHARE_BRIDGE.adapter);
  });
});
