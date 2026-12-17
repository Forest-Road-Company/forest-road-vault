/**
 * Contract-to-UI synchronization for the Base bridge, Curve rate adapter, CCTP V2 composers,
 * redemption composer, and Morpho oracle ABIs against the compiled artifacts in ../base-bridge/out.
 */
import {existsSync, readFileSync} from "node:fs";
import {join, resolve} from "node:path";
import {describe, expect, it} from "vitest";
import {parseAbi, type Abi, type AbiParameter} from "viem";
import {
  BASE_COMPOSER_VIEW_ABI,
  BASE_COMPOSER_WRITE_ABI,
  CURVE_RATE_ADAPTER_ABI,
} from "./baseBridge";
import {BASE_ORACLE_ABI, BASE_RATE_FEED_ABI} from "./baseMorphoMarket";
import {
  BASE_REDEEM_ERRORS_ABI,
  BASE_REDEEM_EVENTS_ABI,
  BASE_REDEEM_QUOTE_ABI,
  BASE_REDEEM_VIEW_ABI,
  BASE_REDEEM_WRITE_ABI,
} from "./baseRedeem";

const OUT = resolve(process.cwd(), "../base-bridge/out");
const built = existsSync(join(OUT, "BaseRedeemComposer.sol/BaseRedeemComposer.json"));

type Item = {
  type: string;
  name?: string;
  inputs?: readonly AbiParameter[];
  outputs?: readonly AbiParameter[];
  stateMutability?: string;
};

const canon = (p: AbiParameter): string =>
  p.type.startsWith("tuple")
    ? `(${((p as {components?: readonly AbiParameter[]}).components ?? []).map(canon).join(",")})${p.type.slice(5)}`
    : p.type;

const sig = (i: Item) =>
  `${i.type} ${i.name}(${(i.inputs ?? []).map((p) => canon(p) + ((p as {indexed?: boolean}).indexed ? " indexed" : "")).join(",")})` +
  (i.type === "function" ? ` -> (${(i.outputs ?? []).map(canon).join(",")})` : "");

const artifact = (file: string, name: string): Item[] =>
  JSON.parse(readFileSync(join(OUT, `${file}.sol/${name}.json`), "utf8")).abi;

function missing(frontend: Abi, compiled: Item[]) {
  const have = new Set(compiled.map(sig));
  return (frontend as readonly Item[])
    .filter((i) => ["function", "event", "error"].includes(i.type))
    .map(sig)
    .filter((s) => !have.has(s));
}

const BUBBLED = new Set([
  "Controller_NotKYCAllowed",
  "Controller_SlippageExceeded",
  "ReserveManager_InsufficientIdleValue",
]);

const EXTERNAL_REDEEM_ERROR_OWNERS = new Map<string, string>([
  ["RateAdapter_GuardianFrozen", "SUSDfrCurveRateAdapter"],
  ["RateAdapter_Uninitialised", "SUSDfrCurveRateAdapter"],
  ["RateAdapter_SourceFrozen", "SUSDfrCurveRateAdapter"],
  ["RateAdapter_Stale", "SUSDfrCurveRateAdapter"],
  ["AddressBlocked", "SUSDfrOFT"],
  ["RateLimitExceeded", "SUSDfrOFT"],
  ["SlippageExceeded", "SUSDfrOFT"],
  ["ERC20InsufficientBalance", "SUSDfrOFT"],
  ["ERC20InsufficientAllowance", "SUSDfrOFT"],
]);
const DEPOSIT_ONLY_ERRORS = new Set(["SenderNotAllowed", "SenderKycNotAllowed", "MintNotAtPar", "StakeMismatch"]);
const BUY_ONLY_ERRORS = new Set(["RouteUnavailable", "RouteSpendMismatch", "SharesBelowMinimum", "BadRouteConfig"]);

describe.skipIf(!built)("Base ABIs match the compiled base-bridge contracts", () => {
  it("BaseRedeemComposer: views, eth_call-only quote, writes, events and errors", () => {
    const compiled = artifact("BaseRedeemComposer", "BaseRedeemComposer");
    for (const abi of [BASE_REDEEM_VIEW_ABI, BASE_REDEEM_QUOTE_ABI, BASE_REDEEM_EVENTS_ABI]) {
      expect(missing(abi, compiled)).toEqual([]);
    }
    expect(missing(BASE_REDEEM_WRITE_ABI.filter((i) => i.type === "function"), compiled)).toEqual([]);
    expect(BASE_REDEEM_ERRORS_ABI.filter((i) => EXTERNAL_REDEEM_ERROR_OWNERS.has(i.name))).toHaveLength(9);
    expect(missing(BASE_REDEEM_ERRORS_ABI.filter((i) => !BUBBLED.has(i.name) && !EXTERNAL_REDEEM_ERROR_OWNERS.has(i.name)), compiled)).toEqual([]);
    for (const owner of new Set(EXTERNAL_REDEEM_ERROR_OWNERS.values())) {
      expect(missing(BASE_REDEEM_ERRORS_ABI.filter((i) => EXTERNAL_REDEEM_ERROR_OWNERS.get(i.name) === owner), artifact(owner, owner))).toEqual([]);
    }
  });

  it("quoteParOnBase is view in BaseRedeemComposer and excluded from BASE_REDEEM_WRITE_ABI", () => {
    const q = artifact("BaseRedeemComposer", "BaseRedeemComposer").find((i) => i.name === "quoteParOnBase");
    expect(q?.stateMutability).toBe("view");
    expect((BASE_REDEEM_WRITE_ABI as readonly Item[]).some((i) => i.name === "quoteParOnBase")).toBe(false);
  });

  it("BaseCctpDepositComposer and BaseCctpBuyComposer views and writes", () => {
    const deposit = artifact("BaseCctpDepositComposer", "BaseCctpDepositComposer");
    const buy = artifact("BaseCctpBuyComposer", "BaseCctpBuyComposer");
    expect(BASE_COMPOSER_WRITE_ABI.filter((i) => DEPOSIT_ONLY_ERRORS.has(i.name))).toHaveLength(4);
    expect(BASE_COMPOSER_WRITE_ABI.filter((i) => BUY_ONLY_ERRORS.has(i.name))).toHaveLength(4);
    expect(missing(BASE_COMPOSER_WRITE_ABI.filter((i) => !BUY_ONLY_ERRORS.has(i.name)), deposit)).toEqual([]);
    expect(missing(BASE_COMPOSER_WRITE_ABI.filter((i) => !DEPOSIT_ONLY_ERRORS.has(i.name)), buy)).toEqual([]);
    expect(missing(BASE_COMPOSER_VIEW_ABI.filter((i) => i.name !== "routes"), deposit)).toEqual([]);
    expect(missing(BASE_COMPOSER_VIEW_ABI.filter((i) => i.name !== "senderAllowed"), buy)).toEqual([]);
  });

  it("SUSDfrCurveRateAdapter, SUSDfrMorphoOracle and SUSDfrRateReceiver", () => {
    expect(missing(CURVE_RATE_ADAPTER_ABI, artifact("SUSDfrCurveRateAdapter", "SUSDfrCurveRateAdapter"))).toEqual([]);
    expect(missing(BASE_ORACLE_ABI, artifact("SUSDfrMorphoOracle", "SUSDfrMorphoOracle"))).toEqual([]);
    expect(missing(BASE_RATE_FEED_ABI, artifact("SUSDfrRateReceiver", "SUSDfrRateReceiver"))).toEqual([]);
  });

  it("is not vacuous: detects a wrong argument type, missing function, or dropped indexed flag", () => {
    const compiled = artifact("BaseRedeemComposer", "BaseRedeemComposer");
    expect(missing(parseAbi(["function complete(uint256 guid)"]), compiled)).toHaveLength(1);
    expect(missing(parseAbi(["function completeAtPar(bytes32 guid)"]), compiled)).toHaveLength(1);
    expect(missing(parseAbi(["event ExitCompleted(bytes32 guid, address owner, uint256 usdfrClaimed, uint256 usdcBurned, uint256 maxCctpFee, uint32 minFinalityThreshold)"]), compiled)).toHaveLength(1);
  });
});

describe.skipIf(built)("Base ABI synchronization", () => {
  it.skip("skipped: ../base-bridge/out is not built in this checkout (run forge build in base-bridge)", () => {});
});
