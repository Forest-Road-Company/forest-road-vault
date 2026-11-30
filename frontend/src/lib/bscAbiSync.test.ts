/**
 * Contract-to-UI synchronization for the BNB Chain redemption and market ABIs. It compares every function, event and
 * error the website uses against the compiled artifacts in ../bsc-bridge/out (`forge build` in bsc-bridge). Locally,
 * without a build, the comparison is skipped and says so; it is not a pass. The `frontend-bsc` CI job builds both
 * projects and sets FRV_REQUIRE_BSC_ABI=1, under which a missing build fails (Corrovera BP-CI-06).
 */
import {existsSync, readFileSync} from "node:fs";
import {join, resolve} from "node:path";
import {describe, expect, it} from "vitest";
import {parseAbi, type Abi, type AbiParameter} from "viem";
import {BSC_ORACLE_ABI, BSC_RATE_FEED_ABI} from "./bscMorphoMarket";
import {OFT_OPTIONS_ABI, OFT_SEND_ABI, REDEEM_ERRORS_ABI, REDEEM_EVENTS_ABI, REDEEM_EXECUTOR_ABI, REDEEM_FREEZE_ABI, REDEEM_QUEUE_ABI, REDEEM_QUOTE_ABI, REDEEM_VIEW_ABI, REDEEM_WRITE_ABI} from "./bscRedeem";
import {CAPACITY_ABI} from "./bscRedeemQuote";

// Vitest runs from frontend/; the bridge project is its sibling.
const OUT = resolve(process.cwd(), "../bsc-bridge/out");
const built = existsSync(join(OUT, "BscRedeemComposer.sol/BscRedeemComposer.json"));
const required = process.env.FRV_REQUIRE_BSC_ABI === "1";
type Item = {type: string; name?: string; inputs?: readonly AbiParameter[]; outputs?: readonly AbiParameter[]; stateMutability?: string};
const canon = (p: AbiParameter): string => p.type.startsWith("tuple")
  ? `(${((p as {components?: readonly AbiParameter[]}).components ?? []).map(canon).join(",")})${p.type.slice(5)}` : p.type;
const sig = (i: Item) => `${i.type} ${i.name}(${(i.inputs ?? []).map(p => canon(p) + ((p as {indexed?: boolean}).indexed ? " indexed" : "")).join(",")})`
  + (i.type === "function" ? ` -> (${(i.outputs ?? []).map(canon).join(",")})` : "");
const artifact = (file: string, name: string): Item[] => JSON.parse(readFileSync(join(OUT, `${file}.sol/${name}.json`), "utf8")).abi;
function missing(frontend: Abi, compiled: Item[]) {
  const have = new Set(compiled.map(sig));
  return (frontend as readonly Item[]).filter(i => ["function", "event", "error"].includes(i.type)).map(sig).filter(s => !have.has(s));
}
/** Errors bubbled from other contracts (queue, controller, reserve, OFT) are matched against those contracts. */
const BUBBLED = new Set(["Controller_NotKYCAllowed", "Controller_SlippageExceeded", "ReserveManager_InsufficientIdleValue"]);

describe.skipIf(!built)("BNB Chain ABIs match the compiled bsc-bridge contracts", () => {
  it("BscRedeemComposer: views, the eth_call-only quote, writes, events and errors", () => {
    const compiled = artifact("BscRedeemComposer", "BscRedeemComposer");
    for (const abi of [REDEEM_VIEW_ABI, REDEEM_QUOTE_ABI, REDEEM_EVENTS_ABI, REDEEM_EXECUTOR_ABI]) expect(missing(abi, compiled)).toEqual([]);
    expect(missing(REDEEM_WRITE_ABI.filter(i => i.type === "function"), compiled)).toEqual([]);
    expect(missing(REDEEM_ERRORS_ABI.filter(i => !BUBBLED.has(i.name)), compiled)).toEqual([]);
  });
  it("quoteParOnBsc is non-view in the contract, so the site may only eth_call it", () => {
    const q = artifact("BscRedeemComposer", "BscRedeemComposer").find(i => i.name === "quoteParOnBsc");
    expect(q?.stateMutability).toBe("nonpayable");
    expect((REDEEM_WRITE_ABI as readonly Item[]).some(i => i.name === "quoteParOnBsc")).toBe(false);
  });
  it("SUSDfrMorphoOracle and SUSDfrRateReceiver", () => {
    expect(missing(BSC_ORACLE_ABI, artifact("SUSDfrMorphoOracle", "SUSDfrMorphoOracle"))).toEqual([]);
    expect(missing(BSC_RATE_FEED_ABI, artifact("SUSDfrRateReceiver", "SUSDfrRateReceiver"))).toEqual([]);
  });
  it("SUSDfrOFT send path, its capacity views and the adapter's inbound capacity", () => {
    const oft = artifact("SUSDfrOFT", "SUSDfrOFT");
    expect(missing(OFT_SEND_ABI.filter(i => i.type !== "error" || ["AddressBlocked", "EnforcedPause", "RateLimitExceeded", "SlippageExceeded", "ERC20InsufficientBalance"].includes(i.name)), oft)).toEqual([]);
    expect(missing(CAPACITY_ABI, oft)).toEqual([]);
    expect(missing(OFT_OPTIONS_ABI, oft)).toEqual([]);
    expect(missing(CAPACITY_ABI.filter(i => i.name === "inboundCapacity"), artifact("SUSDfrOFTAdapter", "SUSDfrOFTAdapter"))).toEqual([]);
  });
});
const CORE = resolve(process.cwd(), "../contracts/out");
const coreBuilt = existsSync(join(CORE, "MintRedeemController.sol/MintRedeemController.json"));
describe.skipIf(!built || !coreBuilt)("errors the composer bubbles from the core protocol", () => {
  const core = (file: string): Item[] => JSON.parse(readFileSync(join(CORE, `${file}.sol/${file}.json`), "utf8")).abi;
  it("match MintRedeemController and ReserveManager", () => {
    const bubbled = REDEEM_ERRORS_ABI.filter(i => BUBBLED.has(i.name));
    expect(bubbled).toHaveLength(3);
    expect(missing(bubbled, [...core("MintRedeemController"), ...core("ReserveManager")])).toEqual([]);
  });
  // Corrovera BP-RC-01 and BA-E1-04 (AE-W-20): the queue's minimum and pause, and the reserve's loss lock. sUSDfr's
  // unresolvedPastDueExposure() joins once LMV's artifacts are in contracts/out.
  it("the core reads the redemption screens make: the queue's minimum and pause, the reserve's loss lock", () => {
    expect(missing(REDEEM_QUEUE_ABI, core("RedemptionQueue"))).toEqual([]);
    expect(missing(REDEEM_FREEZE_ABI.filter(i => i.name === "reserveLossExitsLocked"), core("ReserveManager"))).toEqual([]);
  });
});
describe.skipIf(!built)("the comparison is not vacuous", () => {
  it("reports a changed argument type, a missing function and a dropped indexed flag", () => {
    const compiled = artifact("BscRedeemComposer", "BscRedeemComposer");
    expect(missing(parseAbi(["function complete(uint256 guid)"]), compiled)).toHaveLength(1);
    expect(missing(parseAbi(["function completeAtPar(bytes32 guid)"]), compiled)).toHaveLength(1);
    expect(missing(parseAbi(["event ExitSettlementNoted(bytes32 guid, uint256 seenAt, uint256 openToAnyoneAt)"]), compiled)).toHaveLength(1);
    // FA-X3-01: retryQueue now returns whether it queued; the old no-output form no longer matches.
    expect(missing(parseAbi(["function retryQueue(bytes32 guid)"]), compiled)).toHaveLength(1);
  });
});
describe.skipIf(built || required)("BNB Chain ABI synchronization", () => {
  it.skip("skipped: ../bsc-bridge/out is not built in this checkout (run forge build in bsc-bridge)", () => {});
});
describe.runIf(required)("BNB Chain ABI synchronization where it is required", () => {
  it("has the build output it compares against", () => {
    expect(built, "the bsc-bridge build output is required here").toBe(true);
    expect(coreBuilt, "the contracts build output is required here").toBe(true);
  });
});
