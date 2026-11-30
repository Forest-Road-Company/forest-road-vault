/**
 * The BSC mainnet deployment manifest (bsc-bridge/deployments/bsc-mainnet.json, schema
 * FRV_BSC_MAINNET_DEPLOYMENT_V1) and the build gate that binds the website's BNB Chain server variables to it
 * (Corrovera BP-W2-03, 19 Nov 2026; BSC round E spec v2 section 10). Internal tooling; it reads no secret and makes no
 * network call. The RPC-backed parts (phase 1 capture and --verify) live in tools/bsc-deployment-manifest.mjs.
 *
 * What it binds. At every chain-1 build with the mainnet BSC profile, each of
 *   BSC_BUY_DEPLOYMENT_JSON, BSC_REDEEM_DEPLOYMENT_JSON, BSC_MORPHO_MARKET_JSON (the three deployment variables), and
 *   BSC_PRIMARY_MINT_POLICY_JSON with NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH (the primary-mint policy pair)
 * is either unset or byte-identical to the value derived from the committed manifest, whose sha256 must equal the
 * committed pin (tools/lib/bsc-manifest-pin.mjs) and, when any of them is set, the hosting project's
 * BSC_APPROVED_MANIFEST_SHA256. A build that sets none of them is not touched.
 *
 * The primary-mint policy pair is bound here (the coordinator's rule for round E: it carries addresses and runtime code
 * hashes). LMV's stage 1 (the ReserveManager implementation, executable from 29 Nov 2026) and stage 2 (eleven core
 * implementations) each change implementations this policy names, so the binding needs a reviewed manifest commit
 * after each; until that commit a mismatch fails the build closed.
 */
import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {BSC_MAINNET_MANIFEST_SHA256} from "./bsc-manifest-pin.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, "..", "..");
export const MANIFEST_RELATIVE_PATH = "bsc-bridge/deployments/bsc-mainnet.json";
/** The manifest's fixed path. The gate never takes a path from the environment. */
export const MANIFEST_PATH = path.join(REPO_ROOT, MANIFEST_RELATIVE_PATH);
export const FIXTURE_RELATIVE_PATH = "bsc-bridge/test/fixtures/mainnet-active/native-reviewed-runtimes.json";
export const CONFIG_NAMES = ["bsc-redeem-mainnet.draft.json", "rate-feed-mainnet.draft.json"];
export const SCHEMA = "FRV_BSC_MAINNET_DEPLOYMENT_V1";

const {encodeAbiParameters, getAddress, isAddress, keccak256} =
  createRequire(path.join(REPO_ROOT, "frontend", "package.json"))("viem");

/** A refusal with a fixed code. `detail` never carries a variable's value. */
export class ManifestError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
  }
}
const refuse = (code, detail) => {
  throw new ManifestError(code, detail);
};

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// ── Pinned values (each also asserted against its source of truth by tools/bsc-deployment-manifest.test.mjs) ──────

/** The live 9 Nov 2026 contracts: bsc-bridge/script/MainnetActivePolicy.sol:8-16, plus Uniswap QuoterV2 as in the
 *  redeem draft. Phase 1 of the manifest must name exactly these. */
export const PHASE1_ADDRESSES = Object.freeze({
  adapter: "0x9022D706D15273865DbF3deAa34d0DdC465524aB",
  usdtSwapper: "0x71b06c0f8E7d0c95c75A6b2b130524A6E31746E7",
  directRoute: "0x193a3AF8a9a09E950C2F2c51bFD408D6C32Cb5CC",
  stakeRoute: "0x6e14b3d1EBBeF0Bc63d363096D4a26d51CAFcd74",
  depositComposer: "0x7756A05d04ff368E8A3fC46d97395dB7e5306dE1",
  buyComposer: "0xAEb2bb8604315143B86A5A9518655B3A3A0A67e7",
  v3Quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
  oft: "0xde6dDBFEbbEe79B5261A728d227ab3068fb21794",
  safe: "0x30BfEd592b916a43Eda9615768236F1A5e4685f5",
  timelock: "0xAbDf9914F0Df50829aBDb0704ca99A9413F14044",
});
/** The route ids of the live buy composer (Validate.s.sol:302-306) and the two OApps' first blocks (Validate's
 *  documented OAPP_FROM_BLOCK values). */
export const PHASE1_CONSTANTS = Object.freeze({
  directRouteId: "1",
  stakeRouteId: "2",
  adapterFirstBlock: "26378419",
  oftFirstBlock: "132616430",
});
/** The BNB Chain Morpho market's fixed parameters (frontend/src/lib/bscMorphoMarket.ts BSC_MORPHO; the rate-feed
 *  draft's morphoMarketForPhase2). Only the oracle is chosen at deployment. */
export const BSC_MORPHO_MARKET = Object.freeze({
  morpho: "0x01b0Bd309AA75547f7a37Ad7B1219A898E67a83a",
  irm: "0x7112D95cB5f6b13bF5F5B94a373bB3b2B381F979",
  loanToken: "0x55d398326f99059fF775485246999027B3197955",
  collateralToken: "0xde6dDBFEbbEe79B5261A728d227ab3068fb21794",
  lltv: "860000000000000000",
});
/** frontend/src/lib/bscPrimaryPolicy.ts PRIMARY_CORE_ROLES, in its order, and the live Ethereum core proxies. */
export const PRIMARY_CORE_ROLES = Object.freeze(["controller", "reserves", "usdfr", "vault", "compliance"]);
export const PRIMARY_CORE_ADDRESSES = Object.freeze({
  controller: "0x50aC018eb6400F247ffe0fa7F1D4e0e900CdB47C",
  reserves: "0x8317736611B542DDb4A820fE344b621A904BdD48",
  usdfr: "0xcC07e7c4E5E35AFFD47b351E420A22C667D7f83d",
  vault: "0xAF559d1D59B33ca4b950AB2091372Af8a773E234",
  compliance: "0x1f9491817a039A0Cc9781994F7B9E507ebAee062",
});
/** The EIP-1967 implementation slot. */
export const EIP1967_IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/** The variables the gate binds, in the order it reports them. */
export const DEPLOYMENT_VARIABLES = Object.freeze(["BSC_BUY_DEPLOYMENT_JSON", "BSC_REDEEM_DEPLOYMENT_JSON", "BSC_MORPHO_MARKET_JSON"]);
export const PRIMARY_MINT_VARIABLES = Object.freeze(["BSC_PRIMARY_MINT_POLICY_JSON", "NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH"]);
export const BOUND_VARIABLES = Object.freeze([...DEPLOYMENT_VARIABLES, ...PRIMARY_MINT_VARIABLES]);

// ── Strict JSON ─────────────────────────────────────────────────────────────────────────────────────────────────

/** JSON.parse keeps the last of two equal keys; this parser refuses them (Corrovera BA-CI-01 part 5, attack L6). It
 *  returns null-prototype objects, so a "__proto__" key is an ordinary key. Errors carry offsets, never content. */
export function parseStrictJson(text) {
  if (typeof text !== "string") refuse("JSON_NOT_TEXT");
  let i = 0;
  const fail = (what) => refuse("JSON_INVALID", `${what} at offset ${i}`);
  const ws = () => {
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  };
  const expect = (c) => {
    if (text[i] !== c) fail(`expected ${JSON.stringify(c)}`);
    i++;
  };
  function string() {
    expect('"');
    let out = "";
    for (;;) {
      if (i >= text.length) fail("unterminated string");
      const c = text[i++];
      if (c === '"') return out;
      if (c < " ") fail("control character in string");
      if (c !== "\\") {
        out += c;
        continue;
      }
      const e = text[i++];
      if (e === '"' || e === "\\" || e === "/") out += e;
      else if (e === "b") out += "\b";
      else if (e === "f") out += "\f";
      else if (e === "n") out += "\n";
      else if (e === "r") out += "\r";
      else if (e === "t") out += "\t";
      else if (e === "u") {
        const hex = text.slice(i, i + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("bad unicode escape");
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
      } else fail("bad escape");
    }
  }
  function number() {
    const m = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(i));
    if (!m) fail("bad number");
    i += m[0].length;
    return Number(m[0]);
  }
  function literal(word, v) {
    if (text.slice(i, i + word.length) !== word) fail("bad literal");
    i += word.length;
    return v;
  }
  function value() {
    ws();
    const c = text[i];
    if (c === "{") return object();
    if (c === "[") return array();
    if (c === '"') return string();
    if (c === "t") return literal("true", true);
    if (c === "f") return literal("false", false);
    if (c === "n") return literal("null", null);
    if (c === "-" || (c >= "0" && c <= "9")) return number();
    return fail("unexpected character");
  }
  function object() {
    expect("{");
    const o = Object.create(null);
    ws();
    if (text[i] === "}") {
      i++;
      return o;
    }
    for (;;) {
      ws();
      const key = string();
      if (Object.prototype.hasOwnProperty.call(o, key)) refuse("JSON_DUPLICATE_KEY", `at offset ${i}`);
      ws();
      expect(":");
      o[key] = value();
      ws();
      if (text[i] === ",") {
        i++;
        continue;
      }
      expect("}");
      return o;
    }
  }
  function array() {
    expect("[");
    const a = [];
    ws();
    if (text[i] === "]") {
      i++;
      return a;
    }
    for (;;) {
      a.push(value());
      ws();
      if (text[i] === ",") {
        i++;
        continue;
      }
      expect("]");
      return a;
    }
  }
  const v = value();
  ws();
  if (i !== text.length) fail("trailing content");
  return v;
}

/** UTF-8 bytes to text, refusing invalid UTF-8 and a byte-order mark. */
export function utf8Text(bytes) {
  let text;
  try {
    text = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(bytes);
  } catch {
    refuse("NOT_UTF8");
  }
  if (text.charCodeAt(0) === 0xfeff) refuse("BYTE_ORDER_MARK");
  return text;
}

// ── Field rules ────────────────────────────────────────────────────────────────────────────────────────────────

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const rules = {
  /** EIP-55, non-zero. */
  address: (v) => typeof v === "string" && isAddress(v, {strict: true}) && getAddress(v) === v && !/^0x0{40}$/i.test(v),
  /** A keccak256 or block hash: lowercase 0x and 64 hex digits, non-zero. */
  hash32: (v) => typeof v === "string" && /^0x[0-9a-f]{64}$/.test(v) && !/^0x0{64}$/.test(v),
  /** A sha256: 64 lowercase hex digits, no 0x. */
  sha256: (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v),
  /** A git object id. */
  git: (v) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v),
  /** A positive decimal string. */
  positive: (v) => typeof v === "string" && /^[1-9][0-9]{0,77}$/.test(v),
  /** ABI bytes: lowercase 0x and whole bytes. */
  bytes: (v) => typeof v === "string" && /^0x(?:[0-9a-f]{2})*$/.test(v),
};
const constant = (c) => (v) => v === c;
const oneOf = (...cs) => (v) => cs.includes(v);

/** Checks `value` against `schema`: an object schema is an array of [key, rule] pairs in the required order; a rule
 *  is a predicate, a nested object schema, or {array: rule, min}. Exact key set and order; anything else refuses. */
export function checkShape(value, schema, at = "$") {
  if (typeof schema === "function") {
    if (!schema(value)) refuse("SCHEMA", at);
    return;
  }
  if (!Array.isArray(schema) && schema.array) {
    if (!Array.isArray(value) || value.length < (schema.min ?? 0)) refuse("SCHEMA", at);
    value.forEach((item, k) => checkShape(item, schema.array, `${at}[${k}]`));
    return;
  }
  if (!isObject(value)) refuse("SCHEMA", at);
  const keys = Object.keys(value);
  const want = schema.map(([k]) => k);
  if (keys.length !== want.length || keys.some((k, n) => k !== want[n])) refuse("SCHEMA_KEYS", at);
  for (const [k, rule] of schema) checkShape(value[k], rule, `${at}.${k}`);
}

const contract = [["address", rules.address], ["extcodehash", rules.hash32]];
const withFirstBlock = [...contract, ["firstBlock", rules.positive]];
const withRouteId = (id) => [...contract, ["routeId", constant(id)]];
const blockRef = [["block", rules.positive], ["blockHash", rules.hash32]];
const deployed = [
  ["address", rules.address],
  ["extcodehash", rules.hash32],
  ["deployTx", rules.hash32],
  ["deployBlock", rules.positive],
  ["deployBlockHash", rules.hash32],
  ["from", rules.address],
  ["constructorArgs", rules.bytes],
];
const PHASE1 = [
  ["source", [
    ["commit", rules.git],
    ["reviewedRuntimesFixture", constant(FIXTURE_RELATIVE_PATH)],
    ["fixtureSha256", rules.sha256],
  ]],
  ["ethereum", [
    ["chainId", constant("1")],
    ["adapter", withFirstBlock],
    ["usdtSwapper", contract],
    ["directRoute", withRouteId(PHASE1_CONSTANTS.directRouteId)],
    ["stakeRoute", withRouteId(PHASE1_CONSTANTS.stakeRouteId)],
    ["depositComposer", contract],
    ["buyComposer", contract],
    ["v3Quoter", contract],
  ]],
  ["bsc", [
    ["chainId", constant("56")],
    ["oft", withFirstBlock],
    ["safe", contract],
    ["timelock", contract],
  ]],
  ["verifiedAt", [["ethereum", blockRef], ["bsc", blockRef]]],
];
const PHASE2_SOURCE = [["commit", rules.git], ["tree", rules.git]];
const PHASE2_CONFIGS = CONFIG_NAMES.map((n) => [n, rules.sha256]);
const PHASE2_NOT_DEPLOYED = [["source", PHASE2_SOURCE], ["configs", PHASE2_CONFIGS]];
const VALIDATION_SCRIPTS = Object.freeze({
  ValidateRedeem: ["deployed", "active"],
  ValidateRateFeed: ["deployed", "priced", "market"],
  ValidateRedeemPath: ["path"],
});
const VALIDATION = [
  ["script", oneOf(...Object.keys(VALIDATION_SCRIPTS))],
  ["stage", oneOf("deployed", "active", "priced", "market", "path")],
  ["chainId", oneOf("1", "56")],
  ["block", rules.positive],
  ["blockHash", rules.hash32],
  ["verdict", (v) => typeof v === "string" && /^VALID [a-z]+$/.test(v)],
  ["logSha256", rules.sha256],
];
const PHASE2_DEPLOYED = [
  ["source", PHASE2_SOURCE],
  ["configs", PHASE2_CONFIGS],
  ["ethereum", [["chainId", constant("1")], ["sellRoute", deployed], ["redeemComposer", deployed], ["rateSender", deployed]]],
  ["bsc", [
    ["chainId", constant("56")],
    ["rateReceiver", deployed],
    ["morphoOracle", deployed],
    ["morphoMarket", [
      ["morpho", rules.address],
      ["irm", rules.address],
      ["loanToken", rules.address],
      ["collateralToken", rules.address],
      ["oracle", rules.address],
      ["lltv", constant(BSC_MORPHO_MARKET.lltv)],
      ["marketId", rules.hash32],
    ]],
  ]],
  ["validation", {array: VALIDATION, min: 1}],
];
const coreBinding = [
  ["address", rules.address],
  ["proxyHash", rules.hash32],
  ["implementation", rules.address],
  ["implementationHash", rules.hash32],
];
const PRIMARY_MINT = [
  ["status", constant("BOUND")],
  ["verifiedAt", blockRef],
  ["policy", [["version", constant("1")], ["core", PRIMARY_CORE_ROLES.map((r) => [r, coreBinding])]]],
  ["policyHash", rules.hash32],
];

/** The morpho market id, as Morpho's MarketParamsLib.id and tools/bsc-website-env.mjs compute it. */
export function bscMarketId(oracle) {
  return keccak256(encodeAbiParameters(
    [{type: "address"}, {type: "address"}, {type: "address"}, {type: "address"}, {type: "uint256"}],
    [BSC_MORPHO_MARKET.loanToken, BSC_MORPHO_MARKET.collateralToken, oracle, BSC_MORPHO_MARKET.irm, BigInt(BSC_MORPHO_MARKET.lltv)],
  ));
}

/** frontend/src/lib/bscPrimaryPolicy.ts primaryPolicyHash, from a manifest policy block. */
export function primaryPolicyHash(policy) {
  const tuples = PRIMARY_CORE_ROLES.map((role) => {
    const x = policy.core[role];
    return {address: x.address, proxyHash: x.proxyHash, implementation: x.implementation, implementationHash: x.implementationHash};
  });
  return keccak256(encodeAbiParameters(
    [{type: "uint256"}, {type: "tuple[]", components: [
      {name: "address", type: "address"},
      {name: "proxyHash", type: "bytes32"},
      {name: "implementation", type: "address"},
      {name: "implementationHash", type: "bytes32"},
    ]}],
    [1n, tuples],
  ));
}

/** Schema and every cross-field rule. Returns the manifest. */
export function validateManifest(m) {
  checkShape(m, [
    ["schema", constant(SCHEMA)],
    ["profile", constant("mainnet")],
    ["status", [["phase1", constant("LIVE")], ["phase2", oneOf("NOT_DEPLOYED", "DEPLOYED_PAUSED", "ACTIVE")]]],
    ["phase1", PHASE1],
    ["phase2", m?.status?.phase2 === "NOT_DEPLOYED" ? PHASE2_NOT_DEPLOYED : PHASE2_DEPLOYED],
    ["primaryMint", PRIMARY_MINT],
  ]);
  const e = m.phase1.ethereum, b = m.phase1.bsc;
  const named = {adapter: e.adapter, usdtSwapper: e.usdtSwapper, directRoute: e.directRoute, stakeRoute: e.stakeRoute,
    depositComposer: e.depositComposer, buyComposer: e.buyComposer, v3Quoter: e.v3Quoter, oft: b.oft, safe: b.safe,
    timelock: b.timelock};
  for (const [k, entry] of Object.entries(named)) {
    if (entry.address !== PHASE1_ADDRESSES[k]) refuse("PHASE1_ADDRESS", k);
  }
  if (e.adapter.firstBlock !== PHASE1_CONSTANTS.adapterFirstBlock) refuse("PHASE1_FIRST_BLOCK", "adapter");
  if (b.oft.firstBlock !== PHASE1_CONSTANTS.oftFirstBlock) refuse("PHASE1_FIRST_BLOCK", "oft");
  const all = Object.values(named).map((x) => x.address.toLowerCase());
  if (m.phase2.ethereum) {
    const p2 = [m.phase2.ethereum.sellRoute, m.phase2.ethereum.redeemComposer, m.phase2.ethereum.rateSender,
      m.phase2.bsc.rateReceiver, m.phase2.bsc.morphoOracle];
    all.push(...p2.map((x) => x.address.toLowerCase()));
    const mk = m.phase2.bsc.morphoMarket;
    for (const k of ["morpho", "irm", "loanToken", "collateralToken"]) {
      if (mk[k] !== BSC_MORPHO_MARKET[k]) refuse("MORPHO_MARKET", k);
    }
    if (mk.oracle !== m.phase2.bsc.morphoOracle.address) refuse("MORPHO_MARKET", "oracle");
    if (mk.marketId !== bscMarketId(mk.oracle)) refuse("MORPHO_MARKET", "marketId");
    const redeem = m.phase2.validation.filter((v) => v.script === "ValidateRedeem");
    for (const v of m.phase2.validation) {
      if (!VALIDATION_SCRIPTS[v.script].includes(v.stage) || v.verdict !== `VALID ${v.stage}`) refuse("VALIDATION", v.script);
    }
    if (redeem.length === 0) refuse("VALIDATION", "ValidateRedeem");
    const latest = redeem.reduce((a, c) => (BigInt(c.block) > BigInt(a.block) ? c : a));
    if (m.status.phase2 !== (latest.stage === "active" ? "ACTIVE" : "DEPLOYED_PAUSED")) refuse("STATUS");
  }
  if (new Set(all).size !== all.length) refuse("ADDRESS_OVERLAP");
  for (const role of PRIMARY_CORE_ROLES) {
    if (m.primaryMint.policy.core[role].address !== PRIMARY_CORE_ADDRESSES[role]) refuse("PRIMARY_CORE_ADDRESS", role);
  }
  if (m.primaryMint.policyHash !== primaryPolicyHash(m.primaryMint.policy)) refuse("PRIMARY_POLICY_HASH");
  return m;
}

/** The canonical bytes of a manifest: two-space JSON, keys in schema order, a final newline. */
export function canonicalManifestText(m) {
  return `${JSON.stringify(m, null, 2)}\n`;
}

/** Strict read of manifest bytes: UTF-8, no BOM, no duplicate key, the exact schema, and canonical bytes. */
export function parseManifestBytes(bytes) {
  const text = utf8Text(bytes);
  const m = validateManifest(parseStrictJson(text));
  if (canonicalManifestText(m) !== text) refuse("NOT_CANONICAL");
  return m;
}

// ── Derivation (the interface for stream 3, spec v2 section 10.1) ───────────────────────────────────────────────

const BUY_NAMES = ["adapter", "oft", "buyComposer", "depositComposer", "directRoute", "stakeRoute", "usdtSwapper", "v3Quoter"];

/**
 * @typedef {{BSC_BUY_DEPLOYMENT_JSON: string, BSC_REDEEM_DEPLOYMENT_JSON: string | null,
 *   BSC_MORPHO_MARKET_JSON: string | null, BSC_PRIMARY_MINT_POLICY_JSON: string,
 *   NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH: string}} BscServerEnv
 */
/** The server variables a manifest determines, each a canonical one-line JSON (or a hash), or null when the manifest
 *  does not determine one (the redeem and Morpho values before phase 2 deploys).
 *  @param {any} manifest  @returns {BscServerEnv} */
export function deriveBscServerEnv(manifest) {
  const e = manifest.phase1.ethereum, b = manifest.phase1.bsc;
  const entries = {adapter: e.adapter, oft: b.oft, buyComposer: e.buyComposer, depositComposer: e.depositComposer,
    directRoute: e.directRoute, stakeRoute: e.stakeRoute, usdtSwapper: e.usdtSwapper, v3Quoter: e.v3Quoter};
  const buy = {};
  for (const n of BUY_NAMES) buy[n] = entries[n].address;
  buy.codeHashes = {};
  for (const n of BUY_NAMES) buy.codeHashes[n] = entries[n].extcodehash;
  buy.directRouteId = e.directRoute.routeId;
  buy.stakeRouteId = e.stakeRoute.routeId;
  buy.ethereumStartBlock = e.adapter.firstBlock;
  buy.bscStartBlock = b.oft.firstBlock;
  /** @type {BscServerEnv} */
  const out = {
    BSC_BUY_DEPLOYMENT_JSON: JSON.stringify(buy),
    BSC_REDEEM_DEPLOYMENT_JSON: null,
    BSC_MORPHO_MARKET_JSON: null,
    BSC_PRIMARY_MINT_POLICY_JSON: "",
    NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH: "",
  };
  if (manifest.status.phase2 !== "NOT_DEPLOYED") {
    const c = manifest.phase2.ethereum.redeemComposer;
    out.BSC_REDEEM_DEPLOYMENT_JSON = JSON.stringify({composer: c.address, composerCodeHash: c.extcodehash, ethereumStartBlock: c.deployBlock});
    const o = manifest.phase2.bsc.morphoOracle, r = manifest.phase2.bsc.rateReceiver;
    out.BSC_MORPHO_MARKET_JSON = JSON.stringify({oracle: o.address, oracleCodeHash: o.extcodehash, rateFeed: r.address,
      rateFeedCodeHash: r.extcodehash, marketId: manifest.phase2.bsc.morphoMarket.marketId, fromBlock: r.deployBlock});
  }
  const core = {};
  for (const role of PRIMARY_CORE_ROLES) {
    const x = manifest.primaryMint.policy.core[role];
    core[role] = {address: x.address, proxyHash: x.proxyHash, implementation: x.implementation, implementationHash: x.implementationHash};
  }
  out.BSC_PRIMARY_MINT_POLICY_JSON = JSON.stringify({version: 1, core});
  out.NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH = manifest.primaryMint.policyHash;
  return out;
}

// ── The build gate (spec v2 section 10.3) ──────────────────────────────────────────────────────────────────────

const isSet = (env, name) => env[name] !== undefined && env[name] !== "";

/** Called by tools/frontend-env-from-manifest.mjs on every chain-1 build. A build that sets none of the bound
 *  variables is not touched (it returns {bound: false} and prints nothing). Otherwise the BSC profile must be the
 *  mainnet one; the committed manifest must hash to the pin and to BSC_APPROVED_MANIFEST_SHA256, parse strictly and
 *  canonically; and each bound variable must be unset or byte-identical to its derived value. `options` exists for the
 *  tests only: production passes nothing and reads the fixed path and the committed pin. */
export function verifyBscBuildEnv(env, options = {}) {
  const set = BOUND_VARIABLES.filter((name) => isSet(env, name));
  if (set.length === 0) return {bound: false, checked: []};
  const profile = env.NEXT_PUBLIC_BSC_BRIDGE_PROFILE;
  if (profile === "sepolia-bsc-testnet") {
    refuse("BSC_GATE_NON_MAINNET_PROFILE", "on a non-mainnet BSC profile the BSC deployment and primary-mint variables must be unset");
  }
  if (profile !== undefined && profile !== "" && profile !== "ethereum-bsc-mainnet") {
    refuse("BSC_GATE_UNKNOWN_PROFILE", "NEXT_PUBLIC_BSC_BRIDGE_PROFILE is not a known BSC bridge profile");
  }
  const bytes = options.manifestBytes ?? fs.readFileSync(MANIFEST_PATH);
  const pin = options.pinSha256 ?? BSC_MAINNET_MANIFEST_SHA256;
  const actual = sha256Hex(bytes);
  if (actual !== pin) refuse("BSC_GATE_MANIFEST_PIN", `${MANIFEST_RELATIVE_PATH} does not hash to the committed pin`);
  const approved = env.BSC_APPROVED_MANIFEST_SHA256;
  if (typeof approved !== "string" || !/^[0-9a-fA-F]{64}$/.test(approved) || approved.toLowerCase() !== actual) {
    refuse("BSC_GATE_APPROVED_MANIFEST", "set BSC_APPROVED_MANIFEST_SHA256 to the independently approved BSC manifest checksum");
  }
  const derived = deriveBscServerEnv(parseManifestBytes(bytes));
  for (const name of set) {
    if (derived[name] === null) {
      refuse("BSC_GATE_NOT_DEPLOYED", `${name} must be unset: the BSC manifest records phase 2 as not deployed`);
    }
    if (env[name] !== derived[name]) {
      refuse("BSC_GATE_MISMATCH", `${name} is not the value derived from the pinned BSC manifest`);
    }
  }
  return {bound: true, checked: set, manifestSha256: actual};
}

// ── Phase 2 from a deployment's own records (tools/bsc-deployment-manifest.mjs build) ─────────────────────────

/** Where each deployed contract comes from: its forge script, chain and contract name. */
export const PHASE2_CONTRACTS = Object.freeze([
  {name: "sellRoute", script: "DeployRedeem", chainId: "1", contractName: "UniswapV4SellRoute"},
  {name: "redeemComposer", script: "DeployRedeem", chainId: "1", contractName: "BscRedeemComposer"},
  {name: "rateSender", script: "DeployRateFeedEthereum", chainId: "1", contractName: "SUSDfrRateSender"},
  {name: "rateReceiver", script: "DeployRateFeedBsc", chainId: "56", contractName: "SUSDfrRateReceiver"},
  {name: "morphoOracle", script: "DeployRateFeedBsc", chainId: "56", contractName: "SUSDfrMorphoOracle"},
]);
/** Every broadcast the deployment produces (forge's broadcast/<Script>.s.sol/<chainId>/run-latest.json). */
export const PHASE2_BROADCASTS = Object.freeze([
  {script: "DeployRedeem", chainId: "1"},
  {script: "DeployRateFeedEthereum", chainId: "1"},
  {script: "DeployRateFeedBsc", chainId: "56"},
  {script: "WireRateFeed", chainId: "56"},
  {script: "WireRateFeed", chainId: "1"},
]);

const MANIFEST_CONTRACT_LINE = [
  ["kind", constant("contract")],
  ["script", oneOf(...Object.keys(VALIDATION_SCRIPTS))],
  ["stage", oneOf("deployed", "active", "priced", "market", "path")],
  ["chainId", oneOf("1", "56")],
  ["block", rules.positive],
  ["blockHash", rules.hash32],
  ["name", oneOf(...PHASE2_CONTRACTS.map((c) => c.name))],
  ["address", rules.address],
  ["extcodehash", rules.hash32],
  ["configs", PHASE2_CONFIGS],
];
const MANIFEST_VERDICT_LINE = [
  ["kind", constant("verdict")],
  ["script", oneOf(...Object.keys(VALIDATION_SCRIPTS))],
  ["stage", oneOf("deployed", "active", "priced", "market", "path")],
  ["chainId", oneOf("1", "56")],
  ["block", rules.positive],
  ["blockHash", rules.hash32],
  ["verdict", (v) => typeof v === "string"],
];

/** The MANIFEST lines of one validator log (forge prints console output indented, so leading blanks are allowed).
 *  Refuses a log that holds a URL anywhere (forge error text can carry the RPC URL), any malformed or unknown line,
 *  and any verdict but "VALID <stage>". */
export function readValidatorLog(bytes) {
  const text = utf8Text(bytes);
  if (text.includes("://")) refuse("LOG_HAS_URL");
  const lines = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "").replace(/^[ \t]+/, "");
    if (!line.startsWith("MANIFEST ")) continue;
    const v = parseStrictJson(line.slice("MANIFEST ".length));
    if (!isObject(v)) refuse("MANIFEST_LINE");
    checkShape(v, v.kind === "verdict" ? MANIFEST_VERDICT_LINE : MANIFEST_CONTRACT_LINE, "MANIFEST");
    if (!VALIDATION_SCRIPTS[v.script].includes(v.stage)) refuse("MANIFEST_STAGE", v.script);
    if (v.kind === "verdict" && v.verdict !== `VALID ${v.stage}`) refuse("VERDICT_NOT_VALID", v.script);
    lines.push(v);
  }
  const verdicts = lines.filter((l) => l.kind === "verdict");
  if (verdicts.length === 0) refuse("LOG_WITHOUT_VERDICT");
  if (new Set(verdicts.map((l) => `${l.script} ${l.stage}`)).size !== 1) refuse("LOG_MIXES_RUNS");
  const key = (l) => `${l.script}|${l.stage}|${l.chainId}|${l.block}|${l.blockHash}`;
  const verdictKeys = new Set(verdicts.map(key));
  if (verdictKeys.size !== verdicts.length) refuse("DUPLICATE_VERDICT");
  for (const l of lines) if (l.kind === "contract" && !verdictKeys.has(key(l))) refuse("CONTRACT_LINE_WITHOUT_VERDICT", l.name);
  return {sha256: sha256Hex(bytes), lines};
}

const hexBlock = (v, code) => {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]+$/.test(v)) refuse(code);
  return BigInt(v).toString();
};
const lower = (v) => (typeof v === "string" ? v.toLowerCase() : v);

/**
 * The deployed phase 2 block and status from forge's broadcast records, the validators' logs, the creation bytecode of
 * each contract (bsc-bridge/out) and the drafts' sha256. Every cross-check refuses with a fixed code.
 *   broadcasts: {"<Script>/<chainId>": parsed run-latest.json}
 *   logs: [Buffer]            artifacts: {contractName: "0x<creation bytecode>"}
 *   configs: {"<draft name>": "<sha256>"}   source: {commit, tree}
 */
export function buildDeployedPhase2({broadcasts, logs, artifacts, configs, source}) {
  checkShape(configs, PHASE2_CONFIGS, "configs");
  checkShape(source, PHASE2_SOURCE, "source");
  const created = new Map();
  for (const {script, chainId} of PHASE2_BROADCASTS) {
    const run = broadcasts[`${script}/${chainId}`];
    if (!isObject(run) || !Array.isArray(run.transactions) || !Array.isArray(run.receipts)) refuse("BROADCAST_MISSING", `${script}/${chainId}`);
    if (String(run.chain) !== chainId) refuse("BROADCAST_CHAIN", `${script}/${chainId}`);
    if (Array.isArray(run.pending) && run.pending.length !== 0) refuse("BROADCAST_PENDING", `${script}/${chainId}`);
    if (run.receipts.length !== run.transactions.length) refuse("BROADCAST_RECEIPTS", `${script}/${chainId}`);
    const receipts = new Map(run.receipts.map((r) => [lower(r.transactionHash), r]));
    for (const tx of run.transactions) {
      const r = receipts.get(lower(tx.hash));
      if (!r) refuse("BROADCAST_RECEIPT_MISSING", `${script}/${chainId}`);
      if (r.status !== "0x1") refuse("BROADCAST_RECEIPT_STATUS", `${script}/${chainId}`);
      if (lower(r.from) !== lower(tx.transaction?.from)) refuse("BROADCAST_FROM", `${script}/${chainId}`);
      if (Array.isArray(tx.additionalContracts) && tx.additionalContracts.length !== 0) refuse("BROADCAST_ADDITIONAL_CONTRACT", `${script}/${chainId}`);
      if (tx.transactionType !== "CREATE") continue;
      const spec = PHASE2_CONTRACTS.find((c) => c.script === script && c.chainId === chainId && c.contractName === tx.contractName);
      if (!spec) refuse("BROADCAST_UNKNOWN_CONTRACT", `${script}/${chainId}`);
      if (created.has(spec.name)) refuse("BROADCAST_DUPLICATE_CONTRACT", spec.name);
      if (!r.contractAddress || lower(r.contractAddress) !== lower(tx.contractAddress)) refuse("BROADCAST_ADDRESS", spec.name);
      const code = lower(artifacts[spec.contractName]);
      const input = lower(tx.transaction?.input);
      if (!rules.bytes(code) || code.length <= 2 || typeof input !== "string" || !input.startsWith(code)) refuse("CREATION_CODE", spec.name);
      created.set(spec.name, {
        address: getAddress(r.contractAddress),
        deployTx: lower(r.transactionHash),
        deployBlock: hexBlock(r.blockNumber, "BROADCAST_BLOCK"),
        deployBlockHash: lower(r.blockHash),
        from: getAddress(r.from),
        constructorArgs: `0x${input.slice(code.length)}`,
      });
    }
  }
  for (const c of PHASE2_CONTRACTS) if (!created.has(c.name)) refuse("CONTRACT_MISSING", c.name);
  for (const chainId of ["1", "56"]) {
    const froms = new Set(PHASE2_CONTRACTS.filter((c) => c.chainId === chainId).map((c) => created.get(c.name).from));
    if (froms.size !== 1) refuse("DEPLOYER_DIFFERS", chainId);
  }

  const validation = [];
  const codeHashes = new Map();
  for (const bytes of logs) {
    const {sha256, lines} = readValidatorLog(bytes);
    for (const l of lines) {
      if (l.kind === "verdict") {
        validation.push({script: l.script, stage: l.stage, chainId: l.chainId, block: l.block, blockHash: l.blockHash, verdict: l.verdict, logSha256: sha256});
        continue;
      }
      for (const n of CONFIG_NAMES) if (l.configs[n] !== configs[n]) refuse("CONFIG_SHA256", n);
      const spec = PHASE2_CONTRACTS.find((c) => c.name === l.name);
      const d = created.get(l.name);
      if (l.chainId !== spec.chainId) refuse("CONTRACT_CHAIN", l.name);
      if (l.address !== d.address) refuse("RECEIPT_DISAGREES", l.name);
      if (BigInt(l.block) < BigInt(d.deployBlock)) refuse("VALIDATED_BEFORE_DEPLOY", l.name);
      if (codeHashes.has(l.name) && codeHashes.get(l.name) !== l.extcodehash) refuse("CODEHASH_DISAGREES", l.name);
      codeHashes.set(l.name, l.extcodehash);
    }
  }
  for (const c of PHASE2_CONTRACTS) if (!codeHashes.has(c.name)) refuse("CONTRACT_NOT_VALIDATED", c.name);
  const order = Object.keys(VALIDATION_SCRIPTS);
  validation.sort((a, b) => order.indexOf(a.script) - order.indexOf(b.script) || Number(a.chainId) - Number(b.chainId)
    || (BigInt(a.block) < BigInt(b.block) ? -1 : BigInt(a.block) > BigInt(b.block) ? 1 : 0) || a.stage.localeCompare(b.stage));
  const has = (script, chainId) => validation.some((v) => v.script === script && v.chainId === chainId);
  if (!has("ValidateRedeem", "1")) refuse("VALIDATION_MISSING", "ValidateRedeem");
  if (!has("ValidateRateFeed", "1") || !has("ValidateRateFeed", "56")) refuse("VALIDATION_MISSING", "ValidateRateFeed");
  const redeem = validation.filter((v) => v.script === "ValidateRedeem");
  const latest = redeem.reduce((a, c) => (BigInt(c.block) > BigInt(a.block) ? c : a));
  const entry = (name) => {
    const d = created.get(name);
    return {address: d.address, extcodehash: codeHashes.get(name), deployTx: d.deployTx, deployBlock: d.deployBlock,
      deployBlockHash: d.deployBlockHash, from: d.from, constructorArgs: d.constructorArgs};
  };
  const oracle = created.get("morphoOracle").address;
  const phase2 = {
    source: {commit: source.commit, tree: source.tree},
    configs: Object.fromEntries(CONFIG_NAMES.map((n) => [n, configs[n]])),
    ethereum: {chainId: "1", sellRoute: entry("sellRoute"), redeemComposer: entry("redeemComposer"), rateSender: entry("rateSender")},
    bsc: {chainId: "56", rateReceiver: entry("rateReceiver"), morphoOracle: entry("morphoOracle"), morphoMarket: {
      morpho: BSC_MORPHO_MARKET.morpho, irm: BSC_MORPHO_MARKET.irm, loanToken: BSC_MORPHO_MARKET.loanToken,
      collateralToken: BSC_MORPHO_MARKET.collateralToken, oracle, lltv: BSC_MORPHO_MARKET.lltv, marketId: bscMarketId(oracle)}},
    validation,
  };
  return {phase2, status: latest.stage === "active" ? "ACTIVE" : "DEPLOYED_PAUSED"};
}

/** Checks the rate-feed draft's phase 2 market against the pinned parameters (the draft is not the authority for the
 *  market; a draft that disagrees is a stop, not a value to adopt). */
export function checkDraftMarket(rateFeedDraft) {
  const d = rateFeedDraft?.bsc?.morphoMarketForPhase2;
  if (!isObject(d)) refuse("DRAFT_MARKET_MISSING");
  const want = {morpho: BSC_MORPHO_MARKET.morpho, irm: BSC_MORPHO_MARKET.irm, loanAsset: BSC_MORPHO_MARKET.loanToken,
    collateralAsset: BSC_MORPHO_MARKET.collateralToken, lltv: BSC_MORPHO_MARKET.lltv};
  for (const [k, v] of Object.entries(want)) if (String(d[k]) !== v) refuse("DRAFT_MARKET", k);
}

/** Assembles a manifest object in canonical key order. */
export function assembleManifest({status2, phase1, phase2, primaryMint}) {
  return {schema: SCHEMA, profile: "mainnet", status: {phase1: "LIVE", phase2: status2}, phase1, phase2, primaryMint};
}
