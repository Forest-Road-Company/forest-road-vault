#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {verifyCuratorDeploymentBinding} from "./curator-vault-manifest.mjs";
import {verifyReownOriginPolicy} from "../frontend/src/lib/reownOriginPolicy.mjs";
import {isPrivateOrReservedHost as sharedIsPrivateOrReservedHost} from "../frontend/src/lib/serverHostGuard.mjs";
import {PHASE1_ADDRESSES, verifyBscBuildEnv} from "./lib/bsc-deployment-manifest-lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.join(here, "..", "frontend");
const requireFromFrontend = createRequire(path.join(frontendDir, "package.json"));
const {loadEnvConfig} = requireFromFrontend("@next/env");
// This script runs before Next.js. Load the same .env* files Next will consume so
// a mainnet profile in `.env.local` cannot make this gate mistakenly take the
// non-mainnet no-op branch.
loadEnvConfig(frontendDir);
const args = process.argv.slice(2);
const verifyBuildEnv = args.includes("--verify-build-env");
const manifestArgument = args.find((arg) => arg !== "--verify-build-env");
const configuredBuildChainId = process.env.NEXT_PUBLIC_CHAIN_ID;
if (verifyBuildEnv && !configuredBuildChainId) {
  throw new Error(
    "NEXT_PUBLIC_CHAIN_ID is required for every frontend build; no network profile is selected implicitly",
  );
}
const buildChainId = Number(configuredBuildChainId);
if (
  verifyBuildEnv &&
  (!Number.isSafeInteger(buildChainId) ||
    (buildChainId !== 1 && buildChainId !== 11155111 && buildChainId !== 31337))
) {
  throw new Error(
    "NEXT_PUBLIC_CHAIN_ID must be Ethereum (1), Sepolia (11155111), or the local-fork profile (31337)",
  );
}

// ── Solana curator vault gate (every profile) ────────────────────────────────
// The /curators wallet surface is wired by three NEXT_PUBLIC_CURATOR_VAULT_* variables. A
// configured build is refused unless the cluster, program, mint and generated IDL all match a
// committed deployment manifest and its clean build receipt. This prevents a preview/devnet
// build from silently targeting an old rehearsal just as the mainnet checks prevent a release
// from targeting an unreviewed program or a look-alike mint.
if (verifyBuildEnv) {
  const cluster = process.env.NEXT_PUBLIC_CURATOR_VAULT_CLUSTER;
  const programId = process.env.NEXT_PUBLIC_CURATOR_VAULT_PROGRAM_ID;
  const mint = process.env.NEXT_PUBLIC_CURATOR_VAULT_MINT;
  const set = [cluster, programId, mint].filter((v) => v && v.length > 0).length;
  if (set !== 0 && set !== 3) {
    throw new Error("NEXT_PUBLIC_CURATOR_VAULT_{CLUSTER,PROGRAM_ID,MINT} must be set together or not at all");
  }
  if (cluster && cluster !== "devnet" && cluster !== "mainnet-beta") {
    throw new Error("NEXT_PUBLIC_CURATOR_VAULT_CLUSTER must be devnet or mainnet-beta");
  }
  const base58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  if (set === 3 && (!base58.test(programId) || !base58.test(mint))) {
    throw new Error("NEXT_PUBLIC_CURATOR_VAULT_PROGRAM_ID and _MINT must be base58 Solana addresses");
  }
  if (cluster === "mainnet-beta") {
    const CANONICAL_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    if (mint !== CANONICAL_USDC) {
      throw new Error("mainnet-beta curator vault builds must use canonical USDC");
    }
  }
  if (set === 3) {
    const deploymentDirectory = path.join(here, "..", "solana", "curator-vault", "deployments");
    const frontendIdlPath = path.join(frontendDir, "src", "config", "curator-vault.idl.json");
    verifyCuratorDeploymentBinding({cluster, programId, mint, deploymentDirectory, frontendIdlPath});
    process.stdout.write(
      `Curator vault gate: ${cluster} program ${programId}, IDL and clean build receipt match the committed manifest.\n`,
    );
  }
}

// A syntactically valid Reown project ID is still unusable when the deployed browser origin is
// absent from that project's dashboard allowlist. Verify the public configuration before every
// release build so QR/mobile connection cannot silently ship broken again.
if (verifyBuildEnv) {
  await verifyReownOriginPolicy();
}

function isPrivateOrReservedHost(hostname) {
  return sharedIsPrivateOrReservedHost(hostname, {
    blockExample: true,
    blockInvalid: process.env.VERCEL === "1",
  });
}

const BASE_MAINNET_MANIFEST_PATH = path.join(here, "..", "contracts", "deployments", "8453-base-mainnet.json");
const BASE_MAINNET_MANIFEST_SHA256 = "ec619f26c321b3833814a5a2a31b65eee35303fc27e99c06d1e59dd48f78bf3b";
const SOLANA_MAINNET_MANIFEST_PATH = path.join(here, "..", "contracts", "deployments", "solana-mainnet.json");
const SOLANA_MAINNET_MANIFEST_SHA256 = "32ccc994852ad6366162ee456e6db24abdccff62a851ff7a7bbc559ade9f7d49";
const BSC_CURVE_MAINNET_MANIFEST_PATH = path.join(here, "..", "contracts", "deployments", "56-bsc-curve-mainnet.json");
const BSC_CURVE_MAINNET_MANIFEST_SHA256 = "022e15fb02b0bbb32b2f2315f16782a713ad30c0722854fd7faf049abcbdd7f5";
// CRV-YN-FE-02: Mainnet YieldNetworkVault manifest pin (null until an audited mainnet deployment
// manifest is committed at contracts/deployments/1-yield-network-vault-mainnet.json).
const YN_MAINNET_MANIFEST_PATH = path.join(here, "..", "contracts", "deployments", "1-yield-network-vault-mainnet.json");
const YN_APPROVED_MANIFEST_SHA256 = null;
let pendingMultichainLiveChecks = null;
let parsedYnFromBlock = null;
let parsedYnManifestBlock = null;

// CRV-FC-01 / CRV-FC2-12: validate canonical multichain boolean syntax on EVERY build profile (including Sepolia/31337).
const MULTICHAIN_BOOL_FLAGS = [
  "NEXT_PUBLIC_CROSS_CHAIN_BUY",
  "NEXT_PUBLIC_BSC_PRIMARY_MINT",
  "NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT",
  "NEXT_PUBLIC_BSC_REDEEM",
  "NEXT_PUBLIC_BSC_MORPHO",
  "NEXT_PUBLIC_BASE_BUY",
  "NEXT_PUBLIC_BASE_PRIMARY_MINT",
  "NEXT_PUBLIC_BASE_REDEEM",
  "NEXT_PUBLIC_BASE_MORPHO",
  "NEXT_PUBLIC_SOLANA_BUY",
  "NEXT_PUBLIC_SOLANA_PRIMARY_MINT",
  "NEXT_PUBLIC_SOLANA_REDEEM",
  "NEXT_PUBLIC_SOLANA_KAMINO_MARKET",
  "NEXT_PUBLIC_SOLANA_JUPITER_MARKET",
  "NEXT_PUBLIC_YN_VAULT_ENABLED",
  "BASE_CURVE_ENABLED",
];
const flags = Object.create(null);
if (verifyBuildEnv) {
  for (const name of MULTICHAIN_BOOL_FLAGS) {
    const raw = process.env[name];
    if (raw === undefined || raw === "") {
      flags[name] = false;
      continue;
    }
    if (raw !== raw.trim()) {
      throw new Error(`${name} contains leading or trailing whitespace; set exact "true" or "false"`);
    }
    if (raw !== "true" && raw !== "false") {
      throw new Error(`${name} must be exact "true" or "false" when set`);
    }
    flags[name] = raw === "true";
  }
}

// BNB Chain bindings (Corrovera BP-W2-03, 19 Nov 2026; BSC round E spec v2 section 10.3). On a chain-1 build the three
// BSC deployment variables (BSC_BUY_DEPLOYMENT_JSON, BSC_REDEEM_DEPLOYMENT_JSON, BSC_MORPHO_MARKET_JSON) and the
// primary-mint policy pair (BSC_PRIMARY_MINT_POLICY_JSON, NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH) must each be unset or
// byte-identical to the value derived from the committed BSC manifest, whose sha256 must equal the committed pin and,
// when any of them is set, BSC_APPROVED_MANIFEST_SHA256. A build that sets none of them is not touched.
if (verifyBuildEnv && buildChainId === 1) {
  const bsc = verifyBscBuildEnv(process.env);
  if (bsc.bound) {
    process.stdout.write(
      `BSC manifest gate: ${bsc.checked.join(", ")} match the pinned BSC manifest ${bsc.manifestSha256}.\n`,
    );
  }
  const {encodeAbiParameters, getAddress, isAddress, keccak256} = requireFromFrontend("viem");
  const {PublicKey} = requireFromFrontend("@solana/web3.js");
  const checkedExtra = [];
  const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
  const EMPTY_CODE = "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470";
  const BASE_ETH_SHARE_ADAPTER = "0x9022D706D15273865DbF3deAa34d0DdC465524aB";
  const BASE_MORPHO_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const BASE_MORPHO_IRM = "0x46415998764C29aB2a25CbeA6254146D50D22687";
  const BASE_MORPHO_LLTV = 860_000_000_000_000_000n;
  const SOLANA_RESERVED_ADDRS = new Set([
    "11111111111111111111111111111111",
    "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
    "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
    "ComputeBudget111111111111111111111111111111",
    "SysvarRent111111111111111111111111111111111",
    "SysvarC1ock11111111111111111111111111111111",
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    "CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC",
    "CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe",
    "76y77prsiCMvXMjuoZ5VRrhG5qYBrUMYTE5WgHqgjEn6",
    "7a4WjyR8VZ7yZz5XJAKm39BUGn5iT9CKcv2pmG9tdXVH",
    "6doghB248px58JSSwG4qejQ46kFMW4AMj7vzJnWZHNZn",
    "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf",
    "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD",
    "HFn8GnPADiny6XqUoWE8uRPPxb29ikn4yTuPa9MF2fWJ",
    "jup3YeL8QhtSx1e253b2FDvsMNC87fDrgQZivbrndc9",
    "jupeiUmn818Jg1ekPURTpr4mFo29p46vygyykFJ3wZC",
    "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi",
    "jupnw4B6Eqs7ft6rxpzYLJZYSnrpRgPcr589n5Kv4oc",
    "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
    "AybcEps9z8eUug3ct6L7KkLMH3SVG2Ss3dRVya7ave9n",
    "EbQvdfaBD4XvLRstremkjNdTtkKVBkR6av1kwRaXLEn4",
    "4GTKuxTkBEedqaNzL6uvfKJtgmFgmsyyD8SJpySzk4P7",
  ]);
  const ETH_RESERVED_ADDRS = new Set([
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    "0xcc07e7c4e5e35affd47b351e420a22c667d7f83d",
    "0xaf559d1d59b33ca4b950ab2091372af8a773e234",
    "0x50ac018eb6400f247ffe0fa7f1d4e0e900cdb47c",
    "0xa3a91cf083b76bcc1a963c81a2977c8f7350d1f8",
    "0xa60a8c2824a2696d9d3ff05870cfa3c01bf9c4eb",
    "0x1f9491817a039a0cc9781994f7b9e507ebaee062",
    "0x28b36b6a48ed3f7409464c811a9ed538a824120e",
    "0x297e88c997c2e0edf70a5f817aadca2858aa6c04",
    "0x0687a13c490b2573d4666fb3a7c21826a621215e",
    "0x28b5a0e9c621a5badaa536219b3a228c8168cf5d",
    "0x81d40f21f12a8f0e3252bccb954d722d4c464b64",
    "0x1a44076050125825900e736c501f859c50fe728c",
    "0x9022d706d15273865dbf3deaa34d0ddc465524ab",
  ]);
  const BSC_CANONICAL_FORBIDDEN = new Set([
    "0x55d398326f99059ff775485246999027b3197955",
    "0x138eb30f73bc423c6455c53df6d89cb01d9ebc63",
    "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d",
    "0x962bd449e630b0d928f308ce63f1a21f02576057",
    "0x1a44076050125825900e736c501f859c50fe728c",
    "0xde6ddbfebbee79b5261a728d227ab3068fb21794",
    "0x9022d706d15273865dbf3deaa34d0ddc465524ab",
    "0xd7e72f3615aa65b92a4dbdc211e296a35512988b",
    "0x5e89ccd6002c2782498156a34f090a033f12b869",
    "0x01b0bd309aa75547f7a37ad7b1219a898e67a83a",
    "0x7112d95cb5f6b13bf5f5b94a373bb3b2b381f979",
  ]);
  const BASE_CANONICAL_FORBIDDEN = new Set([
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    "0xcc07e7c4e5e35affd47b351e420a22c667d7f83d",
    "0xaf559d1d59b33ca4b950ab2091372af8a773e234",
    "0x50ac018eb6400f247ffe0fa7f1d4e0e900cdb47c",
    "0xa3a91cf083b76bcc1a963c81a2977c8f7350d1f8",
    "0xa60a8c2824a2696d9d3ff05870cfa3c01bf9c4eb",
    "0x28b36b6a48ed3f7409464c811a9ed538a824120e",
    "0x297e88c997c2e0edf70a5f817aadca2858aa6c04",
    "0x0687a13c490b2573d4666fb3a7c21826a621215e",
    "0x000000000004444c5dc75cb358380d2e3de08a90",
    "0x1f9491817a039a0cc9781994f7b9e507ebaee062",
    "0x1a44076050125825900e736c501f859c50fe728c",
    "0x28b5a0e9c621a5badaa536219b3a228c8168cf5d",
    "0x81d40f21f12a8f0e3252bccb954d722d4c464b64",
    "0xd2002373543ce3527023c75e7518c274a51ce712",
    "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb",
    "0x46415998764c29ab2a25cbea6254146d50d22687",
  ]);
  // Strict EIP-55 checksummed non-zero EVM address (matches runtime `baseAddress` / `solanaEthAddress`).
  const isEvmAddr = (v) =>
    typeof v === "string" && isAddress(v) && getAddress(v) === v && v.toLowerCase() !== ZERO_ADDR;
  const isCodeHash = (v) =>
    typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v) && !/^0x0{64}$/.test(v) && v.toLowerCase() !== EMPTY_CODE;
  // Canonical 32-byte non-default Solana Base58 pubkey (matches runtime `solanaPubkey`).
  const isBase58Pk = (v) => {
    if (typeof v !== "string" || v.length < 32 || v.length > 44) return false;
    try {
      const pk = new PublicKey(v);
      return pk.toBase58() === v && !pk.equals(PublicKey.default);
    } catch {
      return false;
    }
  };
  // String-only canonical uint64 (no leading zeros, matches runtime `baseUint(..., 64)`).
  const MAX_U64 = (1n << 64n) - 1n;
  const isPositiveStringUint = (v) => {
    try { return typeof v === "string" && /^[1-9][0-9]*$/.test(v) && BigInt(v) <= MAX_U64; }
    catch { return false; }
  };
  const requirePinnedIrisIfSet = (name) => {
    const raw = process.env[name]?.trim();
    if (!raw) return;
    let u;
    try { u = new URL(raw); } catch { throw new Error(`${name} must be a valid HTTPS URL`); }
    if (
      u.origin !== "https://iris-api.circle.com" ||
      (u.pathname !== "" && u.pathname !== "/") ||
      u.search || u.hash || u.username || u.password
    ) {
      throw new Error(`${name} must be the bare production origin https://iris-api.circle.com on mainnet`);
    }
    checkedExtra.push(name);
  };
  const requireHttps = (name) => {
    const raw = process.env[name]?.trim();
    if (!raw) throw new Error(`${name} is required when its mainnet chain feature is enabled`);
    let u;
    try { u = new URL(raw); } catch { throw new Error(`${name} must be a valid HTTPS URL`); }
    if (u.protocol !== "https:" || u.username || u.password || u.hash || u.hostname.endsWith(".")) {
      throw new Error(`${name} must be a credential-free HTTPS URL`);
    }
    if (isPrivateOrReservedHost(u.hostname)) {
      throw new Error(`${name} must target a public remote mainnet RPC host`);
    }
  };
  const parseJsonEnv = (name, maxBytes = 8192) => {
    const raw = process.env[name]?.trim();
    if (!raw) return null;
    if (raw.length > maxBytes) throw new Error(`${name} exceeds ${maxBytes} byte limit`);
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw new Error(`${name} is not valid JSON`); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${name} must be a JSON object`);
    }
    return parsed;
  };

  // Helper to load and SHA-256-verify a committed multichain deployment manifest (`CRV-WEB-09`, `CRV-FC-07`, `CRV-FC2-04`).
  const loadPinnedManifest = (label, filePath, expectedSha256, approvedEnvName, requireApprovedEnv) => {
    if (!fs.existsSync(filePath)) {
      throw new Error(`${label} deployment manifest not found: ${path.basename(filePath)}`);
    }
    const rawBytes = fs.readFileSync(filePath);
    const actualSha256 = createHash("sha256").update(rawBytes).digest("hex");
    if (actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new Error(`${label} deployment manifest SHA-256 differs from committed pin`);
    }
    const approvedSha = process.env[approvedEnvName]?.trim();
    if (requireApprovedEnv && !approvedSha) {
      throw new Error(`${approvedEnvName} is required when ${label} mainnet features or config are enabled`);
    }
    if (approvedSha) {
      if (!/^[0-9a-fA-F]{64}$/.test(approvedSha) || approvedSha.toLowerCase() !== expectedSha256.toLowerCase()) {
        throw new Error(`${approvedEnvName} does not match the pinned ${label} deployment manifest SHA-256`);
      }
      checkedExtra.push(approvedEnvName);
    }
    return JSON.parse(rawBytes.toString("utf8"));
  };

  // Enforce required BSC RPCs & deployment/policy JSONs whenever BSC switches are ON (both Vercel and non-Vercel, `CRV-FC2-04`).
  if (flags.NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT && !flags.NEXT_PUBLIC_CROSS_CHAIN_BUY) {
    throw new Error("NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT=true requires NEXT_PUBLIC_CROSS_CHAIN_BUY=true");
  }
  const bscOn =
    flags.NEXT_PUBLIC_CROSS_CHAIN_BUY ||
    flags.NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT ||
    flags.NEXT_PUBLIC_BSC_REDEEM ||
    flags.NEXT_PUBLIC_BSC_MORPHO;
  if (bscOn) {
    requireHttps("BSC_BUY_BSC_RPC_URL");
    requireHttps("BSC_BUY_ETHEREUM_RPC_URL");
    checkedExtra.push("BSC_BUY_BSC_RPC_URL", "BSC_BUY_ETHEREUM_RPC_URL");
    if (!process.env.BSC_APPROVED_MANIFEST_SHA256?.trim()) {
      throw new Error("BSC_APPROVED_MANIFEST_SHA256 is required when any BSC mainnet feature is enabled");
    }
    if (flags.NEXT_PUBLIC_CROSS_CHAIN_BUY && !process.env.BSC_BUY_DEPLOYMENT_JSON?.trim()) {
      throw new Error("BSC_BUY_DEPLOYMENT_JSON is required when NEXT_PUBLIC_CROSS_CHAIN_BUY=true");
    }
    if (flags.NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT) {
      if (!process.env.BSC_BUY_DEPLOYMENT_JSON?.trim() || !process.env.BSC_PRIMARY_MINT_POLICY_JSON?.trim() || !process.env.NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH?.trim()) {
        throw new Error("BSC_BUY_DEPLOYMENT_JSON, BSC_PRIMARY_MINT_POLICY_JSON, and NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH are required when NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT=true");
      }
    }
    if (flags.NEXT_PUBLIC_BSC_REDEEM && (!process.env.BSC_BUY_DEPLOYMENT_JSON?.trim() || !process.env.BSC_REDEEM_DEPLOYMENT_JSON?.trim())) {
      throw new Error("BSC_BUY_DEPLOYMENT_JSON and BSC_REDEEM_DEPLOYMENT_JSON are required when NEXT_PUBLIC_BSC_REDEEM=true");
    }
    if (flags.NEXT_PUBLIC_BSC_MORPHO && (!process.env.BSC_BUY_DEPLOYMENT_JSON?.trim() || !process.env.BSC_MORPHO_MARKET_JSON?.trim())) {
      throw new Error("BSC_BUY_DEPLOYMENT_JSON and BSC_MORPHO_MARKET_JSON are required when NEXT_PUBLIC_BSC_MORPHO=true");
    }
  }

  // Validate BSC_CURVE_POOL_JSON against the committed SHA-256-pinned BSC Curve manifest (`CRV-FC-07`, `CRV-FC2-04`)
  const bscCurve = parseJsonEnv("BSC_CURVE_POOL_JSON", 4096);
  const bscBuyParsed = parseJsonEnv("BSC_BUY_DEPLOYMENT_JSON", 8192);
  const bscRedeemParsed = parseJsonEnv("BSC_REDEEM_DEPLOYMENT_JSON", 4096);
  const bscMorphoParsed = parseJsonEnv("BSC_MORPHO_MARKET_JSON", 4096);
  let bscCurveManifest = null;
  if (bscCurve || process.env.BSC_CURVE_APPROVED_MANIFEST_SHA256?.trim()) {
    bscCurveManifest = loadPinnedManifest(
      "BSC Curve",
      BSC_CURVE_MAINNET_MANIFEST_PATH,
      BSC_CURVE_MAINNET_MANIFEST_SHA256,
      "BSC_CURVE_APPROVED_MANIFEST_SHA256",
      Boolean(bscCurve && bscOn),
    );
    if (
      !isEvmAddr(bscCurveManifest.susdfr) ||
      !isEvmAddr(bscCurveManifest.stableToken) ||
      bscCurveManifest.susdfr !== PHASE1_ADDRESSES.oft
    ) {
      throw new Error("Pinned BSC Curve manifest susdfr does not match canonical BSC MAINNET_SHARE_BRIDGE.oft");
    }
  }
  if (bscCurve) {
    if (
      !bscCurve || typeof bscCurve !== "object" || Array.isArray(bscCurve) ||
      !isEvmAddr(bscCurve.pool) || !isEvmAddr(bscCurve.adapter) ||
      !isCodeHash(bscCurve.poolCodeHash) || !isCodeHash(bscCurve.adapterCodeHash) ||
      bscCurve.poolCodeHash.toLowerCase() === bscCurve.adapterCodeHash.toLowerCase() ||
      bscCurve.pool.toLowerCase() === bscCurve.adapter.toLowerCase() ||
      (bscCurve.stableAsset !== "USDT" && bscCurve.stableAsset !== "USDC") ||
      (bscCurve.stableIndex !== 0 && bscCurve.stableIndex !== 1) ||
      (bscCurve.susdfrIndex !== 0 && bscCurve.susdfrIndex !== 1) ||
      bscCurve.stableIndex === bscCurve.susdfrIndex
    ) {
      throw new Error("BSC_CURVE_POOL_JSON failed structural validation");
    }
    const forbidden = new Set(BSC_CANONICAL_FORBIDDEN);
    if (bscBuyParsed) {
      for (const k of ["adapter", "oft", "buyComposer", "depositComposer", "directRoute", "stakeRoute", "usdtSwapper", "v3Quoter"]) {
        if (typeof bscBuyParsed[k] === "string") forbidden.add(bscBuyParsed[k].toLowerCase());
      }
    }
    if (bscRedeemParsed && typeof bscRedeemParsed.composer === "string") {
      forbidden.add(bscRedeemParsed.composer.toLowerCase());
    }
    if (bscMorphoParsed) {
      if (typeof bscMorphoParsed.oracle === "string") forbidden.add(bscMorphoParsed.oracle.toLowerCase());
      if (typeof bscMorphoParsed.rateFeed === "string") forbidden.add(bscMorphoParsed.rateFeed.toLowerCase());
    }
    if (forbidden.has(bscCurve.pool.toLowerCase()) || forbidden.has(bscCurve.adapter.toLowerCase())) {
      throw new Error("BSC_CURVE_POOL_JSON pool or adapter overlaps another bridge or canonical contract");
    }
    if (
      !bscCurveManifest ||
      bscCurve.pool !== bscCurveManifest.pool ||
      bscCurve.adapter !== bscCurveManifest.adapter ||
      bscCurve.poolCodeHash.toLowerCase() !== bscCurveManifest.poolCodeHash.toLowerCase() ||
      bscCurve.adapterCodeHash.toLowerCase() !== bscCurveManifest.adapterCodeHash.toLowerCase() ||
      bscCurve.stableAsset !== bscCurveManifest.stableAsset ||
      bscCurve.stableIndex !== bscCurveManifest.stableIndex ||
      bscCurve.susdfrIndex !== bscCurveManifest.susdfrIndex
    ) {
      throw new Error("BSC_CURVE_POOL_JSON does not match the pinned BSC mainnet Curve deployment manifest");
    }
    checkedExtra.push("BSC_CURVE_POOL_JSON");
  }

  // Validate Base RPCs, Circle Iris origin, and deployment JSONs
  if (flags.NEXT_PUBLIC_BASE_PRIMARY_MINT && !flags.NEXT_PUBLIC_BASE_BUY) {
    throw new Error("NEXT_PUBLIC_BASE_PRIMARY_MINT=true requires NEXT_PUBLIC_BASE_BUY=true");
  }
  const baseOn =
    flags.NEXT_PUBLIC_BASE_BUY ||
    flags.NEXT_PUBLIC_BASE_PRIMARY_MINT ||
    flags.NEXT_PUBLIC_BASE_REDEEM ||
    flags.NEXT_PUBLIC_BASE_MORPHO ||
    flags.BASE_CURVE_ENABLED;
  if (baseOn) {
    requireHttps("BASE_RPC_URL");
    requireHttps("BASE_ETHEREUM_RPC_URL");
    checkedExtra.push("BASE_RPC_URL", "BASE_ETHEREUM_RPC_URL");
  }
  requirePinnedIrisIfSet("BASE_IRIS_API_URL");
  const baseBuy = parseJsonEnv("BASE_BUY_DEPLOYMENT_JSON", 8192);
  const baseCore = parseJsonEnv("BASE_CORE_DEPLOYMENT_JSON", 8192);
  const baseRedeem = parseJsonEnv("BASE_REDEEM_DEPLOYMENT_JSON", 4096);
  const baseMorpho = parseJsonEnv("BASE_MORPHO_MARKET_JSON", 4096);
  // CRV-FC-07 / CRV-FC2-04: require matching Base deployment JSONs whenever Base flags (including BASE_CURVE_ENABLED) are active.
  if ((flags.NEXT_PUBLIC_BASE_BUY || flags.NEXT_PUBLIC_BASE_PRIMARY_MINT || flags.BASE_CURVE_ENABLED) && !baseBuy) {
    throw new Error("BASE_BUY_DEPLOYMENT_JSON is required when Base buy, primary mint, or Curve is enabled");
  }
  if (flags.NEXT_PUBLIC_BASE_REDEEM && (!baseRedeem || (!baseCore && !baseBuy))) {
    throw new Error("BASE_REDEEM_DEPLOYMENT_JSON and BASE_{CORE,BUY}_DEPLOYMENT_JSON are required when NEXT_PUBLIC_BASE_REDEEM=true");
  }
  if (flags.NEXT_PUBLIC_BASE_MORPHO && (!baseMorpho || (!baseCore && !baseBuy))) {
    throw new Error("BASE_MORPHO_MARKET_JSON and BASE_{CORE,BUY}_DEPLOYMENT_JSON are required when NEXT_PUBLIC_BASE_MORPHO=true");
  }
  if (baseBuy) {
    const ch = baseBuy.codeHashes && typeof baseBuy.codeHashes === "object" ? baseBuy.codeHashes : null;
    if (
      !isEvmAddr(baseBuy.adapter) || !isEvmAddr(baseBuy.oft) ||
      !isEvmAddr(baseBuy.buyComposer) || !isEvmAddr(baseBuy.depositComposer) ||
      !isEvmAddr(baseBuy.curvePool) || !isEvmAddr(baseBuy.curveAdapter) ||
      baseBuy.adapter !== BASE_ETH_SHARE_ADAPTER ||
      !ch || !isCodeHash(ch.adapter) || !isCodeHash(ch.oft) || !isCodeHash(ch.buyComposer) ||
      !isCodeHash(ch.depositComposer) || !isCodeHash(ch.curvePool) || !isCodeHash(ch.curveAdapter) ||
      (baseBuy.usdcIndex !== 0 && baseBuy.usdcIndex !== 1) ||
      (baseBuy.susdfrIndex !== 0 && baseBuy.susdfrIndex !== 1) ||
      baseBuy.usdcIndex === baseBuy.susdfrIndex ||
      !isPositiveStringUint(baseBuy.stakeRouteId) ||
      !isPositiveStringUint(baseBuy.ethereumStartBlock) || !isPositiveStringUint(baseBuy.baseStartBlock)
    ) {
      throw new Error("BASE_BUY_DEPLOYMENT_JSON failed structural validation");
    }
    const buyAddrs = [baseBuy.adapter, baseBuy.oft, baseBuy.buyComposer, baseBuy.depositComposer, baseBuy.curvePool, baseBuy.curveAdapter].map((a) => a.toLowerCase());
    if (new Set(buyAddrs).size !== buyAddrs.length || buyAddrs.some((a) => BASE_CANONICAL_FORBIDDEN.has(a))) {
      throw new Error("BASE_BUY_DEPLOYMENT_JSON contains duplicate or canonical protocol addresses");
    }
    const buyHashes = [ch.adapter, ch.oft, ch.buyComposer, ch.depositComposer, ch.curvePool, ch.curveAdapter].map((h) => h.toLowerCase());
    if (new Set(buyHashes).size !== buyHashes.length) {
      throw new Error("BASE_BUY_DEPLOYMENT_JSON contains duplicate code hashes");
    }
    checkedExtra.push("BASE_BUY_DEPLOYMENT_JSON");
  }
  if (baseCore) {
    const ch = baseCore.codeHashes && typeof baseCore.codeHashes === "object" ? baseCore.codeHashes : null;
    const optPhase2 = ["buyComposer", "depositComposer", "curvePool", "curveAdapter"]
      .filter((k) => baseCore[k] !== undefined && baseCore[k] !== null && baseCore[k] !== "");
    if (
      !isEvmAddr(baseCore.adapter) || !isEvmAddr(baseCore.oft) ||
      baseCore.adapter !== BASE_ETH_SHARE_ADAPTER ||
      baseCore.adapter.toLowerCase() === baseCore.oft.toLowerCase() ||
      optPhase2.some((k) => !isEvmAddr(baseCore[k])) ||
      !ch || !isCodeHash(ch.adapter) || !isCodeHash(ch.oft) ||
      ch.adapter.toLowerCase() === ch.oft.toLowerCase() ||
      !isPositiveStringUint(baseCore.ethereumStartBlock) || !isPositiveStringUint(baseCore.baseStartBlock)
    ) {
      throw new Error("BASE_CORE_DEPLOYMENT_JSON failed structural validation");
    }
    const coreAddrs = [baseCore.adapter, baseCore.oft, ...optPhase2.map((k) => baseCore[k])].map((a) => a.toLowerCase());
    if (new Set(coreAddrs).size !== coreAddrs.length || coreAddrs.some((a) => BASE_CANONICAL_FORBIDDEN.has(a))) {
      throw new Error("BASE_CORE_DEPLOYMENT_JSON contains duplicate or canonical protocol addresses");
    }
    checkedExtra.push("BASE_CORE_DEPLOYMENT_JSON");
  }
  if (baseCore && baseBuy) {
    if (
      baseCore.oft !== baseBuy.oft ||
      baseCore.codeHashes.oft.toLowerCase() !== baseBuy.codeHashes.oft.toLowerCase() ||
      baseCore.codeHashes.adapter.toLowerCase() !== baseBuy.codeHashes.adapter.toLowerCase() ||
      baseCore.ethereumStartBlock !== baseBuy.ethereumStartBlock ||
      baseCore.baseStartBlock !== baseBuy.baseStartBlock ||
      (baseCore.buyComposer && baseCore.buyComposer !== baseBuy.buyComposer) ||
      (baseCore.depositComposer && baseCore.depositComposer !== baseBuy.depositComposer) ||
      (baseCore.curvePool && baseCore.curvePool !== baseBuy.curvePool) ||
      (baseCore.curveAdapter && baseCore.curveAdapter !== baseBuy.curveAdapter)
    ) {
      throw new Error("BASE_CORE_DEPLOYMENT_JSON disagrees with BASE_BUY_DEPLOYMENT_JSON");
    }
  }
  const baseKnownContracts = new Set(BASE_CANONICAL_FORBIDDEN);
  for (const src of [baseCore, baseBuy]) {
    if (!src) continue;
    for (const k of ["adapter", "oft", "buyComposer", "depositComposer", "curvePool", "curveAdapter"]) {
      if (typeof src[k] === "string") baseKnownContracts.add(src[k].toLowerCase());
    }
  }
  if (baseRedeem) {
    if (
      !isEvmAddr(baseRedeem.composer) ||
      !isCodeHash(baseRedeem.composerCodeHash) ||
      !isPositiveStringUint(baseRedeem.ethereumStartBlock)
    ) {
      throw new Error("BASE_REDEEM_DEPLOYMENT_JSON failed structural validation");
    }
    if (baseKnownContracts.has(baseRedeem.composer.toLowerCase())) {
      throw new Error("BASE_REDEEM_DEPLOYMENT_JSON composer overlaps another Base or canonical contract");
    }
    checkedExtra.push("BASE_REDEEM_DEPLOYMENT_JSON");
  }
  if (baseMorpho) {
    if (
      !isEvmAddr(baseMorpho.susdfr) || !isEvmAddr(baseMorpho.oracle) || !isEvmAddr(baseMorpho.rateFeed) ||
      !isCodeHash(baseMorpho.marketId) || !isCodeHash(baseMorpho.oracleCodeHash) ||
      !isCodeHash(baseMorpho.rateFeedCodeHash) || !isPositiveStringUint(baseMorpho.fromBlock)
    ) {
      throw new Error("BASE_MORPHO_MARKET_JSON failed structural validation");
    }
    const morphoAddrs = [baseMorpho.susdfr, baseMorpho.oracle, baseMorpho.rateFeed].map((a) => a.toLowerCase());
    if (
      new Set(morphoAddrs).size !== morphoAddrs.length ||
      baseMorpho.oracleCodeHash.toLowerCase() === baseMorpho.rateFeedCodeHash.toLowerCase() ||
      morphoAddrs.some((a) => BASE_CANONICAL_FORBIDDEN.has(a))
    ) {
      throw new Error("BASE_MORPHO_MARKET_JSON contains overlapping or canonical addresses/code hashes");
    }
    const coreOft = baseCore?.oft ?? baseBuy?.oft;
    if (coreOft && baseMorpho.susdfr.toLowerCase() !== coreOft.toLowerCase()) {
      throw new Error("BASE_MORPHO_MARKET_JSON susdfr does not match BASE_{CORE,BUY}_DEPLOYMENT_JSON oft");
    }
    const morphoForbidden = new Set(baseKnownContracts);
    if (baseRedeem) morphoForbidden.add(baseRedeem.composer.toLowerCase());
    if (morphoForbidden.has(baseMorpho.oracle.toLowerCase()) || morphoForbidden.has(baseMorpho.rateFeed.toLowerCase())) {
      throw new Error("BASE_MORPHO_MARKET_JSON oracle or rateFeed overlaps another Base or canonical contract");
    }
    const expectedMarketId = keccak256(
      encodeAbiParameters(
        [{type: "address"}, {type: "address"}, {type: "address"}, {type: "address"}, {type: "uint256"}],
        [BASE_MORPHO_USDC, baseMorpho.susdfr, baseMorpho.oracle, BASE_MORPHO_IRM, BASE_MORPHO_LLTV],
      ),
    );
    if (baseMorpho.marketId.toLowerCase() !== expectedMarketId.toLowerCase()) {
      throw new Error("BASE_MORPHO_MARKET_JSON marketId does not match pinned Base Morpho parameters");
    }
    checkedExtra.push("BASE_MORPHO_MARKET_JSON");
  }
  const hasAnyBaseEnv = Boolean(baseBuy || baseCore || baseRedeem || baseMorpho || process.env.BASE_APPROVED_MANIFEST_SHA256?.trim());
  let baseManifest = null;
  if (hasAnyBaseEnv || baseOn) {
    baseManifest = loadPinnedManifest(
      "Base",
      BASE_MAINNET_MANIFEST_PATH,
      BASE_MAINNET_MANIFEST_SHA256,
      "BASE_APPROVED_MANIFEST_SHA256",
      baseOn,
    );
    const eqHash = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
    if (baseBuy) {
      const m = baseManifest.buy;
      if (
        baseBuy.adapter !== m.adapter ||
        baseBuy.oft !== m.oft ||
        baseBuy.buyComposer !== m.buyComposer ||
        baseBuy.depositComposer !== m.depositComposer ||
        baseBuy.curvePool !== m.curvePool ||
        baseBuy.curveAdapter !== m.curveAdapter ||
        baseBuy.usdcIndex !== m.usdcIndex ||
        baseBuy.susdfrIndex !== m.susdfrIndex ||
        baseBuy.stakeRouteId !== m.stakeRouteId ||
        baseBuy.ethereumStartBlock !== m.ethereumStartBlock ||
        baseBuy.baseStartBlock !== m.baseStartBlock ||
        !eqHash(baseBuy.codeHashes.adapter, m.codeHashes.adapter) ||
        !eqHash(baseBuy.codeHashes.oft, m.codeHashes.oft) ||
        !eqHash(baseBuy.codeHashes.buyComposer, m.codeHashes.buyComposer) ||
        !eqHash(baseBuy.codeHashes.depositComposer, m.codeHashes.depositComposer) ||
        !eqHash(baseBuy.codeHashes.curvePool, m.codeHashes.curvePool) ||
        !eqHash(baseBuy.codeHashes.curveAdapter, m.codeHashes.curveAdapter)
      ) {
        throw new Error("BASE_BUY_DEPLOYMENT_JSON does not match the pinned Base mainnet deployment manifest");
      }
    }
    if (baseCore) {
      const m = baseManifest.buy;
      if (
        baseCore.adapter !== m.adapter ||
        baseCore.oft !== m.oft ||
        baseCore.ethereumStartBlock !== m.ethereumStartBlock ||
        baseCore.baseStartBlock !== m.baseStartBlock ||
        !eqHash(baseCore.codeHashes.adapter, m.codeHashes.adapter) ||
        !eqHash(baseCore.codeHashes.oft, m.codeHashes.oft) ||
        (baseCore.buyComposer && baseCore.buyComposer !== m.buyComposer) ||
        (baseCore.depositComposer && baseCore.depositComposer !== m.depositComposer) ||
        (baseCore.curvePool && baseCore.curvePool !== m.curvePool) ||
        (baseCore.curveAdapter && baseCore.curveAdapter !== m.curveAdapter)
      ) {
        throw new Error("BASE_CORE_DEPLOYMENT_JSON does not match the pinned Base mainnet deployment manifest");
      }
    }
    if (baseRedeem) {
      const m = baseManifest.redeem;
      if (
        baseRedeem.composer !== m.composer ||
        !eqHash(baseRedeem.composerCodeHash, m.composerCodeHash) ||
        baseRedeem.ethereumStartBlock !== m.ethereumStartBlock
      ) {
        throw new Error("BASE_REDEEM_DEPLOYMENT_JSON does not match the pinned Base mainnet deployment manifest");
      }
    }
    if (baseMorpho) {
      const m = baseManifest.morpho;
      if (
        baseMorpho.susdfr !== m.susdfr ||
        baseMorpho.oracle !== m.oracle ||
        !eqHash(baseMorpho.oracleCodeHash, m.oracleCodeHash) ||
        baseMorpho.rateFeed !== m.rateFeed ||
        !eqHash(baseMorpho.rateFeedCodeHash, m.rateFeedCodeHash) ||
        !eqHash(baseMorpho.marketId, m.marketId) ||
        baseMorpho.fromBlock !== m.fromBlock
      ) {
        throw new Error("BASE_MORPHO_MARKET_JSON does not match the pinned Base mainnet deployment manifest");
      }
    }
  }

  // Validate Solana Native Stack RPC, Circle Iris origin, & deployment JSONs
  const solOn =
    flags.NEXT_PUBLIC_SOLANA_BUY ||
    flags.NEXT_PUBLIC_SOLANA_PRIMARY_MINT ||
    flags.NEXT_PUBLIC_SOLANA_REDEEM ||
    flags.NEXT_PUBLIC_SOLANA_KAMINO_MARKET ||
    flags.NEXT_PUBLIC_SOLANA_JUPITER_MARKET;
  if (solOn) {
    requireHttps("SOLANA_RPC_URL");
    checkedExtra.push("SOLANA_RPC_URL");
  }
  requirePinnedIrisIfSet("SOLANA_IRIS_API_URL");
  const solBindings = parseJsonEnv("SOLANA_BRIDGE_BINDINGS_JSON", 8192);
  const solMarkets = parseJsonEnv("SOLANA_MARKETS_CONFIG_JSON", 8192);
  const solBridgeOn =
    flags.NEXT_PUBLIC_SOLANA_BUY ||
    flags.NEXT_PUBLIC_SOLANA_PRIMARY_MINT ||
    flags.NEXT_PUBLIC_SOLANA_REDEEM;
  const solMarketsOn =
    flags.NEXT_PUBLIC_SOLANA_KAMINO_MARKET ||
    flags.NEXT_PUBLIC_SOLANA_JUPITER_MARKET;
  if (solBridgeOn && !solBindings) {
    throw new Error("SOLANA_BRIDGE_BINDINGS_JSON is required when Solana buy/mint/redeem is enabled");
  }
  if (solMarketsOn && !solMarkets) {
    throw new Error("SOLANA_MARKETS_CONFIG_JSON is required when Solana lending markets are enabled");
  }
  if (solBindings) {
    const hasOptionalMeteora = solBindings.meteoraPool !== undefined && solBindings.meteoraPool !== null && solBindings.meteoraPool !== "";
    const hasOptionalBuyComposer = solBindings.ethereumBuyComposer !== undefined && solBindings.ethereumBuyComposer !== null && solBindings.ethereumBuyComposer !== "";
    if (
      !isBase58Pk(solBindings.susdfrMint) || !isBase58Pk(solBindings.oftProgram) ||
      !isBase58Pk(solBindings.oftStorePda) || !isBase58Pk(solBindings.rateReceiverProgram) ||
      !isBase58Pk(solBindings.rateStatePda) || !isEvmAddr(solBindings.ethereumDepositComposer) ||
      !isEvmAddr(solBindings.ethereumRedeemComposer) || !isEvmAddr(solBindings.ethereumRateSender) ||
      !isCodeHash(solBindings.primaryPolicyHash) ||
      (hasOptionalMeteora && !isBase58Pk(solBindings.meteoraPool)) ||
      (hasOptionalBuyComposer && !isEvmAddr(solBindings.ethereumBuyComposer))
    ) {
      throw new Error("SOLANA_BRIDGE_BINDINGS_JSON failed structural validation");
    }
    if (flags.NEXT_PUBLIC_SOLANA_BUY && (!hasOptionalMeteora || !hasOptionalBuyComposer)) {
      throw new Error("SOLANA_BRIDGE_BINDINGS_JSON must include meteoraPool and ethereumBuyComposer when NEXT_PUBLIC_SOLANA_BUY=true");
    }
    const solAddrs = [
      solBindings.susdfrMint,
      solBindings.oftProgram,
      solBindings.oftStorePda,
      solBindings.rateReceiverProgram,
      solBindings.rateStatePda,
      ...(hasOptionalMeteora ? [solBindings.meteoraPool] : []),
    ];
    if (new Set(solAddrs).size !== solAddrs.length || solAddrs.some((a) => SOLANA_RESERVED_ADDRS.has(a))) {
      throw new Error("SOLANA_BRIDGE_BINDINGS_JSON contains overlapping or reserved Solana addresses");
    }
    const ethAddrs = [
      solBindings.ethereumDepositComposer,
      ...(hasOptionalBuyComposer ? [solBindings.ethereumBuyComposer] : []),
      solBindings.ethereumRedeemComposer,
      solBindings.ethereumRateSender,
    ].map((a) => a.toLowerCase());
    if (new Set(ethAddrs).size !== ethAddrs.length || ethAddrs.some((a) => ETH_RESERVED_ADDRS.has(a))) {
      throw new Error("SOLANA_BRIDGE_BINDINGS_JSON contains overlapping or reserved Ethereum addresses");
    }
    checkedExtra.push("SOLANA_BRIDGE_BINDINGS_JSON");
  }
  if (solMarkets) {
    if (
      !isBase58Pk(solMarkets.susdfrMint) ||
      !isBase58Pk(solMarkets.rateReceiverProgram) ||
      !isBase58Pk(solMarkets.rateStatePda)
    ) {
      throw new Error("SOLANA_MARKETS_CONFIG_JSON failed structural validation");
    }
    if (
      solBindings &&
      (solMarkets.susdfrMint !== solBindings.susdfrMint ||
        solMarkets.rateReceiverProgram !== solBindings.rateReceiverProgram ||
        solMarkets.rateStatePda !== solBindings.rateStatePda)
    ) {
      throw new Error("SOLANA_MARKETS_CONFIG_JSON susdfrMint/rateReceiverProgram/rateStatePda does not match SOLANA_BRIDGE_BINDINGS_JSON");
    }
    const isValidLtv = (v) =>
      typeof v.liquidationThresholdBps === "number" &&
      typeof v.borrowLtvBps === "number" &&
      Number.isInteger(v.liquidationThresholdBps) &&
      Number.isInteger(v.borrowLtvBps) &&
      v.borrowLtvBps > 0 &&
      v.borrowLtvBps < v.liquidationThresholdBps &&
      v.liquidationThresholdBps <= 9500;
    const marketAddrs = [solMarkets.susdfrMint, solMarkets.rateReceiverProgram, solMarkets.rateStatePda];
    let hasKamino = false;
    if (solMarkets.kamino !== undefined && solMarkets.kamino !== null) {
      const k = solMarkets.kamino;
      if (
        typeof k !== "object" || Array.isArray(k) || !isValidLtv(k) ||
        !isBase58Pk(k.lendingMarket) || !isBase58Pk(k.susdfrReserve) ||
        !isBase58Pk(k.usdcReserve) || !isBase58Pk(k.scopePriceFeed)
      ) {
        throw new Error("SOLANA_MARKETS_CONFIG_JSON kamino block failed structural validation");
      }
      marketAddrs.push(k.lendingMarket, k.susdfrReserve, k.usdcReserve, k.scopePriceFeed);
      hasKamino = true;
    }
    let hasJupiter = false;
    if (solMarkets.jupiter !== undefined && solMarkets.jupiter !== null) {
      const j = solMarkets.jupiter;
      if (
        typeof j !== "object" || Array.isArray(j) || !isValidLtv(j) ||
        !isBase58Pk(j.vaultAddress) || !isBase58Pk(j.vaultConfig) || !isBase58Pk(j.oracleFeed)
      ) {
        throw new Error("SOLANA_MARKETS_CONFIG_JSON jupiter block failed structural validation");
      }
      marketAddrs.push(j.vaultAddress, j.vaultConfig, j.oracleFeed);
      hasJupiter = true;
    }
    if (!hasKamino && !hasJupiter) {
      throw new Error("SOLANA_MARKETS_CONFIG_JSON must configure kamino or jupiter");
    }
    if (new Set(marketAddrs).size !== marketAddrs.length || marketAddrs.some((a) => SOLANA_RESERVED_ADDRS.has(a))) {
      throw new Error("SOLANA_MARKETS_CONFIG_JSON contains overlapping or reserved Solana addresses");
    }
    if (solBindings) {
      const bridgeOnly = new Set([
        solBindings.oftProgram,
        solBindings.oftStorePda,
        ...(solBindings.meteoraPool ? [solBindings.meteoraPool] : []),
      ]);
      const venueOnly = marketAddrs.slice(3);
      if (venueOnly.some((a) => bridgeOnly.has(a))) {
        throw new Error("SOLANA_MARKETS_CONFIG_JSON venue address overlaps SOLANA_BRIDGE_BINDINGS_JSON");
      }
    }
    if (flags.NEXT_PUBLIC_SOLANA_KAMINO_MARKET && !hasKamino) {
      throw new Error("SOLANA_MARKETS_CONFIG_JSON must include kamino when NEXT_PUBLIC_SOLANA_KAMINO_MARKET=true");
    }
    if (flags.NEXT_PUBLIC_SOLANA_JUPITER_MARKET && !hasJupiter) {
      throw new Error("SOLANA_MARKETS_CONFIG_JSON must include jupiter when NEXT_PUBLIC_SOLANA_JUPITER_MARKET=true");
    }
    checkedExtra.push("SOLANA_MARKETS_CONFIG_JSON");
  }
  const hasAnySolEnv = Boolean(solBindings || solMarkets || process.env.SOLANA_APPROVED_MANIFEST_SHA256?.trim());
  let solManifest = null;
  if (hasAnySolEnv || solOn) {
    solManifest = loadPinnedManifest(
      "Solana",
      SOLANA_MAINNET_MANIFEST_PATH,
      SOLANA_MAINNET_MANIFEST_SHA256,
      "SOLANA_APPROVED_MANIFEST_SHA256",
      solOn,
    );
    const sm = solManifest.solana;
    const em = solManifest.ethereum;
    const mm = solManifest.markets ?? {kamino: null, jupiter: null};
    // CRV-FC-07: fail closed whenever Solana buy or markets are enabled or configured while the pinned manifest records null.
    if (flags.NEXT_PUBLIC_SOLANA_BUY && sm.meteoraPool === null) {
      throw new Error("Solana mainnet deployment manifest has meteoraPool: null; update and re-pin solana-mainnet.json before enabling NEXT_PUBLIC_SOLANA_BUY");
    }
    if (flags.NEXT_PUBLIC_SOLANA_KAMINO_MARKET && mm.kamino === null) {
      throw new Error("Solana mainnet deployment manifest has markets.kamino: null; update and re-pin solana-mainnet.json before enabling NEXT_PUBLIC_SOLANA_KAMINO_MARKET");
    }
    if (flags.NEXT_PUBLIC_SOLANA_JUPITER_MARKET && mm.jupiter === null) {
      throw new Error("Solana mainnet deployment manifest has markets.jupiter: null; update and re-pin solana-mainnet.json before enabling NEXT_PUBLIC_SOLANA_JUPITER_MARKET");
    }
    if (solBindings) {
      const hasBindingMeteora = solBindings.meteoraPool !== undefined && solBindings.meteoraPool !== null && solBindings.meteoraPool !== "";
      if (hasBindingMeteora && sm.meteoraPool === null) {
        throw new Error("SOLANA_BRIDGE_BINDINGS_JSON configures meteoraPool while solana-mainnet.json records meteoraPool: null");
      }
      if (
        solBindings.susdfrMint !== sm.susdfrMint ||
        solBindings.oftProgram !== sm.oftProgram ||
        solBindings.oftStorePda !== sm.oftStorePda ||
        solBindings.rateReceiverProgram !== sm.rateReceiverProgram ||
        solBindings.rateStatePda !== sm.rateStatePda ||
        solBindings.ethereumDepositComposer !== em.depositComposer ||
        solBindings.ethereumRedeemComposer !== em.redeemComposer ||
        solBindings.ethereumRateSender !== em.rateSender ||
        solBindings.primaryPolicyHash.toLowerCase() !== String(em.primaryPolicyHash ?? "").toLowerCase() ||
        (solBindings.ethereumBuyComposer && solBindings.ethereumBuyComposer !== em.buyComposer) ||
        (sm.meteoraPool !== null && hasBindingMeteora && solBindings.meteoraPool !== sm.meteoraPool)
      ) {
        throw new Error("SOLANA_BRIDGE_BINDINGS_JSON does not match the pinned Solana mainnet deployment manifest");
      }
    }
    if (solMarkets) {
      if (
        solMarkets.susdfrMint !== sm.susdfrMint ||
        solMarkets.rateReceiverProgram !== sm.rateReceiverProgram ||
        solMarkets.rateStatePda !== sm.rateStatePda
      ) {
        throw new Error("SOLANA_MARKETS_CONFIG_JSON does not match the pinned Solana mainnet deployment manifest");
      }
      if (solMarkets.kamino !== undefined && solMarkets.kamino !== null) {
        const mk = mm.kamino;
        const k = solMarkets.kamino;
        if (
          !mk ||
          k.lendingMarket !== mk.lendingMarket ||
          k.susdfrReserve !== mk.susdfrReserve ||
          k.usdcReserve !== mk.usdcReserve ||
          k.scopePriceFeed !== mk.scopePriceFeed ||
          k.borrowLtvBps !== mk.borrowLtvBps ||
          k.liquidationThresholdBps !== mk.liquidationThresholdBps
        ) {
          throw new Error("SOLANA_MARKETS_CONFIG_JSON kamino block does not match the pinned Solana mainnet deployment manifest");
        }
      }
      if (solMarkets.jupiter !== undefined && solMarkets.jupiter !== null) {
        const mj = mm.jupiter;
        const j = solMarkets.jupiter;
        if (
          !mj ||
          j.vaultAddress !== mj.vaultAddress ||
          j.vaultConfig !== mj.vaultConfig ||
          j.oracleFeed !== mj.oracleFeed ||
          j.borrowLtvBps !== mj.borrowLtvBps ||
          j.liquidationThresholdBps !== mj.liquidationThresholdBps
        ) {
          throw new Error("SOLANA_MARKETS_CONFIG_JSON jupiter block does not match the pinned Solana mainnet deployment manifest");
        }
      }
    }
  }
  // CRV-YN-FE-02 / CRV-YN4-FE-06: Strict YieldNetworkVault mainnet activation gate — enforces zero-whitespace
  // EIP-55 checksums, ALL 18 canonical V2 + DeFi address collision rejection, committed SHA-256 manifest
  // pinning (YN_APPROVED_MANIFEST_SHA256), and live chain-1 bytecode + 7-binding + ComplianceRegistry checks.
  const YN_FORBIDDEN_COLLISION_ADDRS = new Set([
    ...ETH_RESERVED_ADDRS,
    // Complete canonical Ethereum mainnet V2 contracts from contracts/deployments/1-production-v2.json
    "0x02c7608407e1a2f55e795bbf4ee69a0f18a59066", // anchorCurator
    "0x37b71fec40b5dd04f29c5698b4112ef2ad0c980e", // bridge (ClaimBridge)
    "0x867e888afc76f8b20c27698d886ea4180b555214", // curator (CuratorModule)
    "0xd08fa0dc72232c9cf5c8c6a0c4ed9e0074037263", // defaultManager
    "0x9fa085bfd15e5f80d7df056e7cd654c1dea4d297", // feeRecipient
    "0x6cbb4ca6769dd4b57f51d1e62a000110b7fd2d1b", // governor (FRGovernor)
    "0x24e7181c9ad81049cedda99bb124e13e54065b3c", // grove (GROVE)
    "0x953866914ce71bda67d860204255c1bf370522f6", // mtmExecutor
    "0xb53977a70d755a56d3ce26926acb4c33f7861c61", // oracle (RateOracle)
    "0xef80f6b70fd91f162c2f1be533fc1d270cdea9fa", // points (PointsModule)
    "0x1df7adb9911e59d78c023b09e68711f97e05f4cc", // queueKeeper
    "0xe5621a5c6760dbcd76ac94012769a2d604844f7d", // registry (CollateralRegistry)
    "0x5608144285eab640df97937a772a8737c1f88a72", // sGrove (sGROVE)
    "0x297ab97621b8b7734bbb0da6a4047ea873da5b04", // votesAggregator
    "0xed7f98103ef13d27d572cb4b790e6cf54c27b063", // waterfall (WaterfallEngine)
    "0xca11bde05977b3631167028862be2a173976ca11", // Multicall3
    "0x000000000022d473030f116ddee9f6b43ac78ba3", // Permit2
    "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb", // Morpho Blue
    "0x870ac11d48b15db9a138cf899d20f13f79ba00bc", // Morpho IRM
    "0x000000000004444c5dc75cb358380d2e3de08a90", // Uniswap v4 PoolManager
    "0x66a9893cc07d91d95644aedd05d03f95e1dba8af", // Uniswap UniversalRouter
    "0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e", // Uniswap v4 PositionManager
    "0x7ffe42c4a5deea5b0fec41c94c136cf115597227", // Uniswap v4 StateView
    "0x52f0e24d1c21c8a0cb1e5a5dd6198556bd9e1203", // Uniswap v4 Quoter
    "0x7a250d5630b4cf539739df2c5dacb4c659f2488d", // Uniswap v2 Router
    "0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f", // Uniswap v2 Factory
    "0x8317736611b542ddb4a820fe344b621a904bdd48", // ReserveManager
    "0x171e4fc4cc6f39fc6f9813ff93992db573ec00eb", // AssessedImpairmentSource (v1)
    "0x43854ee26d293d9f5e4b01045ed4c2013964e8cc", // ConservativeExitImpairmentSource (Stage 2)
    "0xdac17f958d2ee523a2206206994597c13d831ec7", // USDT
    "0x40a2accbd92bca938b02010e17a5b8929b49130d", // Safe MultiSendCallOnly
    "0x7fde637d685a5486ccb1b0a8ef658ad1a08e8337", // Liquidity / Facility Funding Operator
  ]);
  let ynLiveCheck = null;
  const rawYnVaultAddr = process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS;
  const rawYnSylvaAddr = process.env.NEXT_PUBLIC_YN_SYLVA_ADDRESS;
  const rawYnFromBlock = process.env.YN_VAULT_FROM_BLOCK;
  if (rawYnFromBlock !== undefined && rawYnFromBlock !== "") {
    if (rawYnFromBlock !== rawYnFromBlock.trim() || !/^[1-9][0-9]*$/.test(rawYnFromBlock)) {
      throw new Error("YN_VAULT_FROM_BLOCK must be a positive decimal block number with no leading/trailing whitespace");
    }
    parsedYnFromBlock = BigInt(rawYnFromBlock);
  }
  const hasYnConfig = Boolean(
    flags.NEXT_PUBLIC_YN_VAULT_ENABLED ||
      (rawYnVaultAddr !== undefined && rawYnVaultAddr !== "") ||
      (rawYnSylvaAddr !== undefined && rawYnSylvaAddr !== "") ||
      process.env.YN_APPROVED_MANIFEST_SHA256?.trim(),
  );
  if (hasYnConfig) {
    if (!rawYnVaultAddr || rawYnVaultAddr !== rawYnVaultAddr.trim() || !isEvmAddr(rawYnVaultAddr)) {
      throw new Error(
        "NEXT_PUBLIC_YN_VAULT_ADDRESS must be a strict EIP-55 checksummed non-zero EVM address with no leading/trailing whitespace",
      );
    }
    if (YN_FORBIDDEN_COLLISION_ADDRS.has(rawYnVaultAddr.toLowerCase())) {
      throw new Error(
        "NEXT_PUBLIC_YN_VAULT_ADDRESS must not collide with any core protocol, Multicall3, Permit2, Morpho, Curve, or Uniswap contract",
      );
    }
    if (rawYnSylvaAddr !== undefined && rawYnSylvaAddr !== "") {
      if (rawYnSylvaAddr !== rawYnSylvaAddr.trim() || !isEvmAddr(rawYnSylvaAddr)) {
        throw new Error(
          "NEXT_PUBLIC_YN_SYLVA_ADDRESS must be a strict EIP-55 checksummed non-zero EVM address with no leading/trailing whitespace",
        );
      }
      if (
        rawYnSylvaAddr.toLowerCase() === rawYnVaultAddr.toLowerCase() ||
        YN_FORBIDDEN_COLLISION_ADDRS.has(rawYnSylvaAddr.toLowerCase())
      ) {
        throw new Error(
          "NEXT_PUBLIC_YN_SYLVA_ADDRESS must not collide with NEXT_PUBLIC_YN_VAULT_ADDRESS or any reserved protocol/DeFi address",
        );
      }
    }
    if (!YN_APPROVED_MANIFEST_SHA256) {
      throw new Error(
        "YieldNetworkVault mainnet manifest SHA-256 pin (YN_APPROVED_MANIFEST_SHA256) is not committed; commit contracts/deployments/1-yield-network-vault-mainnet.json and pin its SHA-256 before enabling NEXT_PUBLIC_YN_VAULT_ENABLED on Ethereum mainnet",
      );
    }
    const ynManifest = loadPinnedManifest(
      "YieldNetworkVault",
      YN_MAINNET_MANIFEST_PATH,
      YN_APPROVED_MANIFEST_SHA256,
      "YN_APPROVED_MANIFEST_SHA256",
      Boolean(flags.NEXT_PUBLIC_YN_VAULT_ENABLED),
    );
    if (
      Number(ynManifest.chainId) !== 1 ||
      ynManifest.vault !== rawYnVaultAddr ||
      !isCodeHash(ynManifest.vaultCodeHash)
    ) {
      throw new Error(
        "NEXT_PUBLIC_YN_VAULT_ADDRESS or vaultCodeHash does not match the pinned 1-yield-network-vault-mainnet.json manifest",
      );
    }
    if (rawYnSylvaAddr && (!ynManifest.sylva || ynManifest.sylva !== rawYnSylvaAddr)) {
      throw new Error("NEXT_PUBLIC_YN_SYLVA_ADDRESS does not match the pinned 1-yield-network-vault-mainnet.json manifest");
    }
    if (ynManifest.deployedAtBlock !== undefined && ynManifest.deployedAtBlock !== null) {
      const validManifestBlock =
        (typeof ynManifest.deployedAtBlock === "number" &&
          Number.isSafeInteger(ynManifest.deployedAtBlock) &&
          ynManifest.deployedAtBlock > 0) ||
        (typeof ynManifest.deployedAtBlock === "string" && /^[1-9][0-9]*$/.test(ynManifest.deployedAtBlock));
      if (!validManifestBlock) {
        throw new Error(
          "1-yield-network-vault-mainnet.json has an invalid deployedAtBlock (expected positive integer or decimal string)",
        );
      }
      parsedYnManifestBlock = BigInt(ynManifest.deployedAtBlock);
      if (parsedYnFromBlock !== null && parsedYnManifestBlock !== parsedYnFromBlock) {
        throw new Error(
          `YN_VAULT_FROM_BLOCK (${parsedYnFromBlock}) does not match deployedAtBlock (${ynManifest.deployedAtBlock}) in 1-yield-network-vault-mainnet.json`,
        );
      }
    }
    checkedExtra.push("NEXT_PUBLIC_YN_VAULT_ADDRESS");
    if (rawYnSylvaAddr) checkedExtra.push("NEXT_PUBLIC_YN_SYLVA_ADDRESS");
    if (parsedYnFromBlock !== null) checkedExtra.push("YN_VAULT_FROM_BLOCK");
    if (flags.NEXT_PUBLIC_YN_VAULT_ENABLED) {
      ynLiveCheck = {
        vault: rawYnVaultAddr,
        expectedCodeHash: ynManifest.vaultCodeHash,
        fromBlock: parsedYnFromBlock ?? parsedYnManifestBlock,
      };
    }
  }
  if (baseOn || solOn || (bscOn && bscCurve) || ynLiveCheck) {
    pendingMultichainLiveChecks = {
      bscCurve: bscOn && bscCurve && bscCurveManifest ? {bscRpcUrl: process.env.BSC_BUY_BSC_RPC_URL.trim(), pin: bscCurveManifest} : null,
      base: baseOn && baseManifest ? {
        baseRpcUrl: process.env.BASE_RPC_URL.trim(),
        ethRpcUrl: process.env.BASE_ETHEREUM_RPC_URL.trim(),
        manifest: baseManifest,
        verifyCodeHashes: true,
      } : null,
      solana: solOn && solManifest ? {
        solanaRpcUrl: process.env.SOLANA_RPC_URL.trim(),
        ethRpcUrl: process.env.RPC_PROXY_UPSTREAM_URL?.trim() || process.env.BASE_ETHEREUM_RPC_URL?.trim() || null,
        manifest: solManifest,
      } : null,
      ynVault: ynLiveCheck,
    };
  }
  if (checkedExtra.length > 0) {
    process.stdout.write(`Multichain build env gate: verified ${checkedExtra.join(", ")}.\n`);
  }
}

// `npm run build` invokes this mode for every profile. Sepolia and the dedicated
// local-fork profile use committed addresses and therefore have no mainnet
// manifest to bind. Mainnet must proceed through the full check below.
if (verifyBuildEnv && buildChainId !== 1) {
  process.stdout.write("Frontend manifest gate: non-mainnet build; no production manifest required.\n");
  process.exit(0);
}

const manifestPath = path.resolve(
  manifestArgument ??
    process.env.MAINNET_FRONTEND_MANIFEST ??
    path.join(here, "..", "contracts", "deployments", "1-production-v1.json"),
);
if (!fs.existsSync(manifestPath)) {
  throw new Error(`Deployment manifest not found: ${manifestPath}`);
}

const manifestBytes = fs.readFileSync(manifestPath);
const deployment = JSON.parse(manifestBytes.toString("utf8"));
const mainnet = Number(deployment.chainId) === 1;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ZERO_BYTES32 = `0x${"0".repeat(64)}`;
const ZERO_SHA256 = "0".repeat(64);
const isAddress = (value) => /^0x[0-9a-fA-F]{40}$/.test(String(value ?? ""));
const isNonZeroAddress = (value) =>
  isAddress(value) && String(value).toLowerCase() !== ZERO_ADDRESS;
const isBytes32 = (value) =>
  /^0x[0-9a-fA-F]{64}$/.test(String(value ?? "")) &&
  String(value).toLowerCase() !== ZERO_BYTES32;

function requireMainnetRpcUrl(value, variable = "NEXT_PUBLIC_RPC_URL") {
  let parsed;
  try {
    parsed = new URL(String(value));
  } catch {
    throw new Error(`${variable} must be a valid HTTPS URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${variable} must use HTTPS for a mainnet build`);
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error(`${variable} must not contain URL credentials or a fragment`);
  }
  if (parsed.hostname.endsWith(".") || isPrivateOrReservedHost(parsed.hostname)) {
    throw new Error(`${variable} must be a real remote mainnet endpoint`);
  }
  return parsed.toString();
}

/* The browser no longer holds an RPC URL: a mainnet build sets NEXT_PUBLIC_RPC_URL to the literal
   below, and the site's /api/rpc route forwards to the server-only RPC_PROXY_UPSTREAM_URL (owner
   decision, 6 November 2026). The upstream is called from a server with no Origin header, so this
   gate verifies it the same way: as an anonymous server, never presenting a browser origin. */
const RPC_PROXY_PATH = "/api/rpc";
const RPC_PROXY_UPSTREAM_PLACEHOLDER = "<SERVER_ONLY_MAINNET_RPC_URL>";

let rpcRequestId = 0;
async function rpcCall(rpcUrl, method, params = []) {
  let response;
  const requestId = ++rpcRequestId;
  try {
    response = await fetch(rpcUrl, {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: requestId,
        method,
        params,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    // The error's name only: fetch error text and its cause can carry the URL, and with it the key.
    throw new Error(
      `Mainnet RPC ${method} request failed: ${error instanceof Error ? error.name : "unknown error"}`,
    );
  }
  if (!response.ok) {
    throw new Error(`Mainnet RPC ${method} returned HTTP ${response.status}`);
  }
  const payload = await response.json();
  if (
    typeof payload !== "object" ||
    payload === null ||
    payload.error ||
    payload.jsonrpc !== "2.0" ||
    payload.id !== requestId ||
    !("result" in payload)
  ) {
    throw new Error(`Mainnet RPC ${method} returned an invalid JSON-RPC response`);
  }
  return payload.result;
}

async function verifyMainnetRpc(rpcUrl, deployment, addressMappings, variable = "RPC_PROXY_UPSTREAM_URL") {
  /* The endpoint every browser read reaches through the proxy. Verified as the proxy calls it: from
     a server, with no Origin header. A key restricted to browser origins fails here, as it would
     fail every proxied read. */
  const chainIdRaw = await rpcCall(rpcUrl, "eth_chainId", []);
  if (
    typeof chainIdRaw !== "string" ||
    !/^0x[0-9a-fA-F]+$/.test(chainIdRaw) ||
    BigInt(chainIdRaw) !== 1n
  ) {
    throw new Error(`${variable} does not report Ethereum mainnet chain ID 1`);
  }

  const blockNumberRaw = await rpcCall(rpcUrl, "eth_blockNumber", []);
  if (
    typeof blockNumberRaw !== "string" ||
    !/^0x[0-9a-fA-F]+$/.test(blockNumberRaw) ||
    BigInt(blockNumberRaw) < BigInt(deployment.deployedAtBlock)
  ) {
    throw new Error(`${variable} has not reached the manifest deployment block`);
  }

  // Limit concurrency so a correct but rate-limited release RPC is not rejected
  // merely because the frontend gate opened twenty simultaneous requests.
  for (let i = 0; i < addressMappings.length; i += 4) {
    const group = addressMappings.slice(i, i + 4);
    await Promise.all(
      group.map(async ([, key]) => {
        const code = await rpcCall(rpcUrl, "eth_getCode", [deployment[key], "latest"]);
        if (
          typeof code !== "string" ||
          !/^0x[0-9a-fA-F]*$/.test(code) ||
          /^0x0*$/i.test(code)
        ) {
          throw new Error(`${variable} has no deployed code at manifest .${key}`);
        }
      }),
    );
  }
}

async function verifyMainnetArchiveRpc(rpcUrl, deployment) {
  const chainIdRaw = await rpcCall(rpcUrl, "eth_chainId");
  if (
    typeof chainIdRaw !== "string" ||
    !/^0x[0-9a-fA-F]+$/.test(chainIdRaw) ||
    BigInt(chainIdRaw) !== 1n
  ) {
    throw new Error("ETHEREUM_ARCHIVE_RPC_URL does not report Ethereum mainnet chain ID 1");
  }

  const deploymentBlock = `0x${BigInt(deployment.deployedAtBlock).toString(16)}`;
  const logs = await rpcCall(rpcUrl, "eth_getLogs", [
    {
      address: deployment.bridge,
      fromBlock: deploymentBlock,
      toBlock: deploymentBlock,
    },
  ]);
  if (!Array.isArray(logs)) {
    throw new Error("ETHEREUM_ARCHIVE_RPC_URL did not return a log array for the deployment block");
  }
  // deployedAtBlock marks the start of the multi-block protocol deployment sequence, so
  // query canonical USDC (already live at deployedAtBlock) to prove historical EVM state access.
  const historicalCallTarget =
    deployment.stable ?? deployment.canonicalUSDC ?? deployment.usdfr;
  const historicalCall = await rpcCall(rpcUrl, "eth_call", [
    {to: historicalCallTarget, data: "0x18160ddd"},
    deploymentBlock,
  ]);
  if (typeof historicalCall !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(historicalCall)) {
    throw new Error("ETHEREUM_ARCHIVE_RPC_URL did not return valid historical state for eth_call at the deployment block");
  }
}

async function verifyYnVaultMainnetRpc(ethRpcUrl, ynCheck, deployment) {
  if (!ynCheck) return;
  const {keccak256, toFunctionSelector} = requireFromFrontend("viem");
  const code = await rpcCall(ethRpcUrl, "eth_getCode", [ynCheck.vault, "latest"]);
  if (typeof code !== "string" || !/^0x[0-9a-fA-F]*$/.test(code) || /^0x0*$/i.test(code)) {
    throw new Error(`YieldNetworkVault has no deployed runtime bytecode at ${ynCheck.vault}`);
  }
  if (ynCheck.expectedCodeHash && keccak256(code).toLowerCase() !== ynCheck.expectedCodeHash.toLowerCase()) {
    throw new Error(`YieldNetworkVault runtime bytecode hash at ${ynCheck.vault} does not match pinned manifest`);
  }
  if (ynCheck.fromBlock !== null && ynCheck.fromBlock !== undefined) {
    const archiveUrl = process.env.ETHEREUM_ARCHIVE_RPC_URL?.trim() || ethRpcUrl;
    const beforeHex = `0x${(ynCheck.fromBlock - 1n).toString(16)}`;
    const atHex = `0x${ynCheck.fromBlock.toString(16)}`;
    const [codeBefore, codeAt] = await Promise.all([
      rpcCall(archiveUrl, "eth_getCode", [ynCheck.vault, beforeHex]),
      rpcCall(archiveUrl, "eth_getCode", [ynCheck.vault, atHex]),
    ]);
    const isHexData = (c) => typeof c === "string" && /^0x[0-9a-fA-F]*$/.test(c);
    const hasCode = (c) => isHexData(c) && !/^0x0*$/i.test(c);
    if (!isHexData(codeBefore) || !isHexData(codeAt)) {
      throw new Error(
        `ETHEREUM_ARCHIVE_RPC_URL returned malformed eth_getCode response while verifying YN_VAULT_FROM_BLOCK (${ynCheck.fromBlock})`,
      );
    }
    if (hasCode(codeBefore) || !hasCode(codeAt)) {
      throw new Error(
        `YN_VAULT_FROM_BLOCK (${ynCheck.fromBlock}) is not the exact creation block of YieldNetworkVault (${ynCheck.vault})`,
      );
    }
  }
  const decodeWordAddr = (raw) =>
    typeof raw === "string" && /^0x0{24}[0-9a-fA-F]{40}$/.test(raw) ? `0x${raw.slice(26).toLowerCase()}` : null;
  const expectedBindings = [
    ["usdc()", deployment.stable],
    ["usdfr()", deployment.usdfr],
    ["susdfr()", deployment.vault],
    ["controller()", deployment.controller],
    ["queue()", deployment.queue],
    ["compliance()", deployment.compliance],
    ["reserves()", deployment.reserves],
  ];
  await Promise.all(
    expectedBindings.map(async ([sig, expectedAddr]) => {
      const sel = toFunctionSelector(sig);
      const raw = await rpcCall(ethRpcUrl, "eth_call", [{to: ynCheck.vault, data: sel}, "latest"]);
      if (decodeWordAddr(raw) !== String(expectedAddr).toLowerCase()) {
        throw new Error(`Live YieldNetworkVault.${sig} does not match canonical mainnet deployment manifest`);
      }
    }),
  );
  // CRV-YN4-08: Verify YieldNetworkVault is both KYC-allowlisted and protocol-exempt on ComplianceRegistry
  // before mainnet activation so PointsModule never accrues stranded points on address(yn).
  const paddedVault = ynCheck.vault.toLowerCase().slice(2).padStart(64, "0");
  const decodeBoolTrue = (raw) => typeof raw === "string" && /^0x0{63}1$/.test(raw);
  const [allowedRaw, exemptRaw] = await Promise.all([
    rpcCall(ethRpcUrl, "eth_call", [
      {to: deployment.compliance, data: `${toFunctionSelector("isAllowed(address)")}${paddedVault}`},
      "latest",
    ]),
    rpcCall(ethRpcUrl, "eth_call", [
      {to: deployment.compliance, data: `${toFunctionSelector("isProtocolExempt(address)")}${paddedVault}`},
      "latest",
    ]),
  ]);
  if (!decodeBoolTrue(allowedRaw)) {
    throw new Error(`Live ComplianceRegistry.isAllowed(${ynCheck.vault}) is not true`);
  }
  if (!decodeBoolTrue(exemptRaw)) {
    throw new Error(`Live ComplianceRegistry.isProtocolExempt(${ynCheck.vault}) is not true`);
  }
  // CRV-YN41-07: Verify PointsModule.trackedBalances(yn) == (0, 0) across both sUSDfr.pointsModule() and
  // USDfr.pointsModule() whenever wired so pre-exemption dust transfers cannot leave stale phantom points on yn.
  const pointsModules = new Set();
  for (const [label, target] of [
    ["sUSDfr", deployment.vault],
    ["USDfr", deployment.usdfr],
  ]) {
    const pointsRaw = await rpcCall(ethRpcUrl, "eth_call", [
      {to: target, data: toFunctionSelector("pointsModule()")},
      "latest",
    ]);
    const pm = decodeWordAddr(pointsRaw);
    if (!pm) {
      throw new Error(`Live ${label}.pointsModule() returned an invalid address`);
    }
    if (pm !== "0x0000000000000000000000000000000000000000") {
      pointsModules.add(pm);
    }
  }
  for (const pointsModule of pointsModules) {
    const trackedRaw = await rpcCall(ethRpcUrl, "eth_call", [
      {to: pointsModule, data: `${toFunctionSelector("trackedBalances(address)")}${paddedVault}`},
      "latest",
    ]);
    if (typeof trackedRaw !== "string" || !/^0x0{128}$/.test(trackedRaw)) {
      throw new Error(
        `Live PointsModule.trackedBalances(${ynCheck.vault}) is non-zero; run PointsModule.reconcile(${ynCheck.vault}) before mainnet activation`,
      );
    }
    const pointsRaw = await rpcCall(ethRpcUrl, "eth_call", [
      {to: pointsModule, data: `${toFunctionSelector("pointsOfWallet(address)")}${paddedVault}`},
      "latest",
    ]);
    if (typeof pointsRaw !== "string" || !/^0x0{64}$/.test(pointsRaw)) {
      throw new Error(
        `Live PointsModule.pointsOfWallet(${ynCheck.vault}) is non-zero; run PointsModule.retireProtocolCustodyPoints(${ynCheck.vault}) before mainnet activation`,
      );
    }
  }
  // Option 1 prerequisite: Verify live sUSDfr exposes passive accountingIndices() with valid RAY indices.
  let indicesRaw;
  try {
    indicesRaw = await rpcCall(ethRpcUrl, "eth_call", [
      {to: deployment.vault, data: toFunctionSelector("accountingIndices()")},
      "latest",
    ]);
  } catch (err) {
    throw new Error(
      `Live sUSDfr (${deployment.vault}) accountingIndices() call reverted or failed (${err instanceof Error ? err.message : String(err)}); complete the Timelock sUSDfr UUPS upgrade before YieldNetworkVault mainnet activation`,
    );
  }
  if (typeof indicesRaw !== "string" || !/^0x[0-9a-fA-F]{128}$/.test(indicesRaw)) {
    throw new Error(
      `Live sUSDfr (${deployment.vault}) does not expose valid accountingIndices(); complete the Timelock sUSDfr UUPS upgrade before YieldNetworkVault mainnet activation`,
    );
  }
  const feeIdx = BigInt(`0x${indicesRaw.slice(2, 66)}`);
  const exitIdx = BigInt(`0x${indicesRaw.slice(66, 130)}`);
  if (feeIdx === 0n || feeIdx > 10n ** 27n || exitIdx < 10n ** 27n) {
    throw new Error(
      `Live sUSDfr (${deployment.vault}) accountingIndices() returned out-of-range values (${feeIdx}, ${exitIdx})`,
    );
  }
}

async function verifyMultichainLiveRpcs(checks, mainnetRpcUrl = null, mainnetDeployment = null) {
  if (!checks) return;
  const {keccak256} = requireFromFrontend("viem");
  const verifyEvmCode = async (rpcUrl, label, address, expectedCodeHash, enforceHash) => {
    const code = await rpcCall(rpcUrl, "eth_getCode", [address, "latest"]);
    if (typeof code !== "string" || !/^0x[0-9a-fA-F]*$/.test(code) || /^0x0*$/i.test(code)) {
      throw new Error(`${label} has no deployed runtime bytecode at ${address}`);
    }
    if (enforceHash && expectedCodeHash && keccak256(code).toLowerCase() !== expectedCodeHash.toLowerCase()) {
      throw new Error(`${label} runtime bytecode hash at ${address} does not match the pinned manifest`);
    }
  };
  if (checks.bscCurve) {
    const {bscRpcUrl, pin} = checks.bscCurve;
    const chainIdRaw = await rpcCall(bscRpcUrl, "eth_chainId", []);
    if (typeof chainIdRaw !== "string" || !/^0x[0-9a-fA-F]+$/.test(chainIdRaw) || BigInt(chainIdRaw) !== 56n) {
      throw new Error("BSC_BUY_BSC_RPC_URL does not report BNB Chain mainnet chain ID 56");
    }
    await verifyEvmCode(bscRpcUrl, "BSC Curve pool", pin.pool, pin.poolCodeHash, true);
    await verifyEvmCode(bscRpcUrl, "BSC Curve adapter", pin.adapter, pin.adapterCodeHash, true);
    // CRV-FC2-04: verify live Curve pool.coins(stableIndex) and pool.coins(susdfrIndex) match the pinned manifest & OFT.
    const coinCall = (idx) => `0xc6610657${BigInt(idx).toString(16).padStart(64, "0")}`;
    const [stableCoinRaw, susdfrCoinRaw] = await Promise.all([
      rpcCall(bscRpcUrl, "eth_call", [{to: pin.pool, data: coinCall(pin.stableIndex)}, "latest"]),
      rpcCall(bscRpcUrl, "eth_call", [{to: pin.pool, data: coinCall(pin.susdfrIndex)}, "latest"]),
    ]);
    const decodeWordAddr = (raw) =>
      typeof raw === "string" && /^0x0{24}[0-9a-fA-F]{40}$/.test(raw) ? `0x${raw.slice(26).toLowerCase()}` : null;
    if (decodeWordAddr(stableCoinRaw) !== pin.stableToken.toLowerCase()) {
      throw new Error("Live BSC Curve pool stable coin does not match pinned 56-bsc-curve-mainnet.json");
    }
    if (decodeWordAddr(susdfrCoinRaw) !== pin.susdfr.toLowerCase()) {
      throw new Error("Live BSC Curve pool sUSDfr coin does not match pinned 56-bsc-curve-mainnet.json");
    }
  }
  if (checks.base) {
    const {baseRpcUrl, ethRpcUrl, manifest, verifyCodeHashes} = checks.base;
    const [baseChainRaw, ethChainRaw, baseBlockRaw, ethBlockRaw] = await Promise.all([
      rpcCall(baseRpcUrl, "eth_chainId", []),
      rpcCall(ethRpcUrl, "eth_chainId", []),
      rpcCall(baseRpcUrl, "eth_blockNumber", []),
      rpcCall(ethRpcUrl, "eth_blockNumber", []),
    ]);
    if (typeof baseChainRaw !== "string" || !/^0x[0-9a-fA-F]+$/.test(baseChainRaw) || BigInt(baseChainRaw) !== 8453n) {
      throw new Error("BASE_RPC_URL does not report Base mainnet chain ID 8453");
    }
    if (typeof ethChainRaw !== "string" || !/^0x[0-9a-fA-F]+$/.test(ethChainRaw) || BigInt(ethChainRaw) !== 1n) {
      throw new Error("BASE_ETHEREUM_RPC_URL does not report Ethereum mainnet chain ID 1");
    }
    if (typeof baseBlockRaw !== "string" || !/^0x[0-9a-fA-F]+$/.test(baseBlockRaw) || BigInt(baseBlockRaw) < BigInt(manifest.buy.baseStartBlock)) {
      throw new Error("BASE_RPC_URL has not reached the Base manifest start block");
    }
    if (typeof ethBlockRaw !== "string" || !/^0x[0-9a-fA-F]+$/.test(ethBlockRaw) || BigInt(ethBlockRaw) < BigInt(manifest.buy.ethereumStartBlock)) {
      throw new Error("BASE_ETHEREUM_RPC_URL has not reached the Base manifest Ethereum start block");
    }
    const ethTargets = [
      ["Base ETH shareAdapter", manifest.buy.adapter, manifest.buy.codeHashes.adapter],
      ["Base ETH buyComposer", manifest.buy.buyComposer, manifest.buy.codeHashes.buyComposer],
      ["Base ETH depositComposer", manifest.buy.depositComposer, manifest.buy.codeHashes.depositComposer],
      ["Base ETH redeemComposer", manifest.redeem.composer, manifest.redeem.composerCodeHash],
    ];
    const baseTargets = [
      ["Base OFT", manifest.buy.oft, manifest.buy.codeHashes.oft],
      ["Base Curve pool", manifest.buy.curvePool, manifest.buy.codeHashes.curvePool],
      ["Base Curve adapter", manifest.buy.curveAdapter, manifest.buy.codeHashes.curveAdapter],
      ["Base Morpho oracle", manifest.morpho.oracle, manifest.morpho.oracleCodeHash],
      ["Base Morpho rateFeed", manifest.morpho.rateFeed, manifest.morpho.rateFeedCodeHash],
    ];
    await Promise.all([
      ...ethTargets.map(([label, addr, hash]) => verifyEvmCode(ethRpcUrl, label, addr, hash, verifyCodeHashes)),
      ...baseTargets.map(([label, addr, hash]) => verifyEvmCode(baseRpcUrl, label, addr, hash, verifyCodeHashes)),
    ]);
  }
  if (checks.solana) {
    const {solanaRpcUrl, ethRpcUrl, manifest} = checks.solana;
    const genesis = await rpcCall(solanaRpcUrl, "getGenesisHash", []);
    if (genesis !== manifest.genesisHash) {
      throw new Error("SOLANA_RPC_URL does not report canonical Solana mainnet-beta genesis hash");
    }
    const sm = manifest.solana;
    const checksList = [
      ["Solana sUSDfr mint", sm.susdfrMint, "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", false],
      ["Solana OFT program", sm.oftProgram, "BPFLoaderUpgradeab1e11111111111111111111111", true],
      ["Solana OFT store PDA", sm.oftStorePda, sm.oftProgram, false],
      ["Solana RateReceiver program", sm.rateReceiverProgram, "BPFLoaderUpgradeab1e11111111111111111111111", true],
      ["Solana RateState PDA", sm.rateStatePda, sm.rateReceiverProgram, false],
    ];
    await Promise.all(
      checksList.map(async ([label, pubkey, expectedOwner, expectedExecutable]) => {
        const res = await rpcCall(solanaRpcUrl, "getAccountInfo", [
          pubkey,
          {encoding: "base64", commitment: "finalized", dataSlice: {offset: 0, length: 0}},
        ]);
        const value = res && typeof res === "object" ? res.value : null;
        if (!value || value.owner !== expectedOwner || Boolean(value.executable) !== expectedExecutable) {
          throw new Error(`${label} (${pubkey}) failed live Solana mainnet account verification`);
        }
      }),
    );
    // CRV-FC2-04: when Ethereum RPC is available on mainnet builds, verify Solana Ethereum composers'
    // runtime code hashes and on-chain `SolanaCctpDepositComposer.primaryPolicyHash()`.
    if (ethRpcUrl && manifest.ethereum?.codeHashes) {
      const em = manifest.ethereum;
      const ch = em.codeHashes;
      await Promise.all([
        verifyEvmCode(ethRpcUrl, "Solana ETH depositComposer", em.depositComposer, ch.depositComposer, true),
        verifyEvmCode(ethRpcUrl, "Solana ETH buyComposer", em.buyComposer, ch.buyComposer, true),
        verifyEvmCode(ethRpcUrl, "Solana ETH redeemComposer", em.redeemComposer, ch.redeemComposer, true),
        verifyEvmCode(ethRpcUrl, "Solana ETH rateSender", em.rateSender, ch.rateSender, true),
      ]);
      const policyRaw = await rpcCall(ethRpcUrl, "eth_call", [{to: em.depositComposer, data: "0x091bf1ef"}, "latest"]);
      if (typeof policyRaw !== "string" || policyRaw.toLowerCase() !== String(em.primaryPolicyHash ?? "").toLowerCase()) {
        throw new Error("Live SolanaCctpDepositComposer.primaryPolicyHash() does not match pinned solana-mainnet.json");
      }
    }
  }
  if (checks.ynVault) {
    if (!mainnetRpcUrl || !mainnetDeployment) {
      throw new Error("RPC_PROXY_UPSTREAM_URL and mainnet deployment manifest are required for live YieldNetworkVault verification");
    }
    await verifyYnVaultMainnetRpc(mainnetRpcUrl, checks.ynVault, mainnetDeployment);
  }
}

if (mainnet) {
  if (deployment.production !== true || deployment.profile !== "mainnet-v1") {
    throw new Error("Refusing to export a mainnet frontend config from a non-production manifest");
  }
  const canonical = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  if (String(deployment.stable).toLowerCase() !== canonical) {
    throw new Error("Mainnet manifest does not use canonical Ethereum USDC");
  }
  if (String(deployment.canonicalUSDC).toLowerCase() !== canonical) {
    throw new Error("Mainnet manifest does not pin canonical Ethereum USDC");
  }
  const receiptFields = [
    "mainnetConfigHash",
    "mainnetDeploymentScriptRuntimeHash",
    "mainnetArtifactSetHash",
    "mainnetPrincipalSetHash",
    "mainnetGasPolicyHash",
    "mainnetDeploymentHash",
    "mainnetApprovedDeploymentHash",
  ];
  for (const field of receiptFields) {
    if (!isBytes32(deployment[field])) {
      throw new Error(`Mainnet manifest is missing a non-zero .${field} receipt`);
    }
  }
  if (deployment.keepOpsAdmin !== false) {
    throw new Error("Mainnet manifest retains an ops administrator");
  }
  if (
    !Number.isSafeInteger(Number(deployment.mainnetExpectedDeployerNonce)) ||
    Number(deployment.mainnetExpectedDeployerNonce) < 0
  ) {
    throw new Error("Mainnet manifest has an invalid deployer nonce");
  }
  const gasPolicyFields = [
    "mainnetApprovedTotalGasLimit",
    "mainnetMaxFeePerGasWei",
    "mainnetPriorityFeePerGasWei",
    "mainnetMinDeployerEthWei",
  ];
  const gasPolicy = Object.fromEntries(
    gasPolicyFields.map((field) => {
      if (
        typeof deployment[field] !== "string" ||
        !/^(0|[1-9][0-9]*)$/.test(deployment[field])
      ) {
        throw new Error(`Mainnet manifest has an invalid .${field}`);
      }
      return [field, BigInt(deployment[field])];
    }),
  );
  if (gasPolicy.mainnetApprovedTotalGasLimit === 0n) {
    throw new Error("Mainnet manifest gas limit must be greater than zero");
  }
  if (gasPolicy.mainnetMaxFeePerGasWei === 0n) {
    throw new Error("Mainnet manifest max fee must be greater than zero");
  }
  if (gasPolicy.mainnetPriorityFeePerGasWei > gasPolicy.mainnetMaxFeePerGasWei) {
    throw new Error("Mainnet manifest priority fee exceeds its max fee");
  }
  const approvedMaximumGasCost =
    gasPolicy.mainnetApprovedTotalGasLimit * gasPolicy.mainnetMaxFeePerGasWei;
  if (gasPolicy.mainnetMinDeployerEthWei < approvedMaximumGasCost) {
    throw new Error("Mainnet manifest deployer funding is below its maximum gas cost");
  }

  const approvedDeploymentHash = process.env.MAINNET_APPROVED_DEPLOYMENT_HASH;
  if (!isBytes32(approvedDeploymentHash)) {
    throw new Error(
      "Set MAINNET_APPROVED_DEPLOYMENT_HASH to the independently approved deployment receipt",
    );
  }
  if (
    String(deployment.mainnetApprovedDeploymentHash).toLowerCase() !==
      approvedDeploymentHash.toLowerCase() ||
    String(deployment.mainnetDeploymentHash).toLowerCase() !==
      approvedDeploymentHash.toLowerCase()
  ) {
    throw new Error("Manifest deployment receipt differs from the independent approval");
  }

  const approvedManifestSha256 = process.env.MAINNET_APPROVED_MANIFEST_SHA256;
  if (
    !/^[0-9a-fA-F]{64}$/.test(String(approvedManifestSha256 ?? "")) ||
    String(approvedManifestSha256).toLowerCase() === ZERO_SHA256
  ) {
    throw new Error(
      "Set MAINNET_APPROVED_MANIFEST_SHA256 to the independently archived manifest checksum",
    );
  }
  const actualManifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
  if (actualManifestSha256.toLowerCase() !== approvedManifestSha256.toLowerCase()) {
    throw new Error("Production manifest checksum differs from the independent approval");
  }

  const {encodeAbiParameters, getContractAddress, keccak256, stringToHex} =
    await import(requireFromFrontend.resolve("viem"));
  const principalKeys = [
    "deployer",
    "opsAdmin",
    "frTreasury",
    "feeRecipient",
    "anchorCurator",
    "attester1",
    "attester2",
    "queueKeeper",
    "canonicalUSDC",
  ];
  for (const key of principalKeys) {
    if (!isNonZeroAddress(deployment[key])) {
      throw new Error(`Mainnet manifest is missing a non-zero .${key} principal`);
    }
  }
  const principalSetHash = keccak256(
    encodeAbiParameters(
      [
        {type: "string"},
        ...principalKeys.map(() => ({type: "address"})),
      ],
      [
        "FOREST_ROAD_MAINNET_V1_PRINCIPAL_SET",
        ...principalKeys.map((key) => deployment[key]),
      ],
    ),
  );
  if (principalSetHash.toLowerCase() !== String(deployment.mainnetPrincipalSetHash).toLowerCase()) {
    throw new Error("Mainnet principal-set receipt does not match the manifest principals");
  }

  const gasPolicyHash = keccak256(
    encodeAbiParameters(
      [
        {type: "string"},
        {type: "uint256"},
        {type: "uint256"},
        {type: "uint256"},
        {type: "uint256"},
      ],
      [
        "FOREST_ROAD_MAINNET_V1_GAS_POLICY",
        gasPolicy.mainnetApprovedTotalGasLimit,
        gasPolicy.mainnetMaxFeePerGasWei,
        gasPolicy.mainnetPriorityFeePerGasWei,
        gasPolicy.mainnetMinDeployerEthWei,
      ],
    ),
  );
  if (gasPolicyHash.toLowerCase() !== String(deployment.mainnetGasPolicyHash).toLowerCase()) {
    throw new Error("Mainnet gas-policy receipt does not match the manifest policy");
  }

  const deploymentHash = keccak256(
    encodeAbiParameters(
      [
        {type: "string"},
        {type: "uint256"},
        {type: "bytes32"},
        {type: "bytes32"},
        {type: "bytes32"},
        {type: "bytes32"},
        {type: "bytes32"},
        {type: "uint256"},
      ],
      [
        "FOREST_ROAD_MAINNET_V1_DEPLOYMENT",
        1n,
        keccak256(stringToHex("mainnet-v1")),
        deployment.mainnetConfigHash,
        deployment.mainnetArtifactSetHash,
        principalSetHash,
        gasPolicyHash,
        BigInt(deployment.mainnetExpectedDeployerNonce),
      ],
    ),
  );
  if (deploymentHash.toLowerCase() !== approvedDeploymentHash.toLowerCase()) {
    throw new Error("Mainnet deployment receipt does not recompute to the independent approval");
  }

  const proxyCreateKeys = [
    "timelock",
    "grove",
    "compliance",
    "usdfr",
    "reserves",
    "controller",
    "vault",
    "points",
    "registry",
    "oracle",
    "bridge",
    "curator",
    "waterfall",
    "defaultManager",
    "assessedImpairmentSource",
    "queue",
    "sGrove",
  ];
  let createNonce = BigInt(deployment.mainnetExpectedDeployerNonce);
  for (const key of proxyCreateKeys) {
    const expectedImplementation = getContractAddress({
      from: deployment.deployer,
      nonce: createNonce,
    });
    createNonce += 1n;
    const expectedProxy = getContractAddress({
      from: deployment.deployer,
      nonce: createNonce,
    });
    createNonce += 1n;
    if (
      !isNonZeroAddress(deployment[`impl_${key}`]) ||
      String(deployment[`impl_${key}`]).toLowerCase() !== expectedImplementation.toLowerCase()
    ) {
      throw new Error(`Manifest .impl_${key} does not match the approved CREATE sequence`);
    }
    if (
      !isNonZeroAddress(deployment[key]) ||
      String(deployment[key]).toLowerCase() !== expectedProxy.toLowerCase()
    ) {
      throw new Error(`Manifest .${key} does not match the approved CREATE sequence`);
    }
  }
  const expectedVotesAggregator = getContractAddress({
    from: deployment.deployer,
    nonce: createNonce,
  });
  createNonce += 1n;
  if (
    String(deployment.votesAggregator).toLowerCase() !==
    expectedVotesAggregator.toLowerCase()
  ) {
    throw new Error("Manifest .votesAggregator does not match the approved CREATE sequence");
  }
  const expectedGovernorImplementation = getContractAddress({
    from: deployment.deployer,
    nonce: createNonce,
  });
  createNonce += 1n;
  const expectedGovernor = getContractAddress({
    from: deployment.deployer,
    nonce: createNonce,
  });
  if (
    String(deployment.impl_governor).toLowerCase() !==
      expectedGovernorImplementation.toLowerCase() ||
    String(deployment.governor).toLowerCase() !== expectedGovernor.toLowerCase()
  ) {
    throw new Error("Manifest governor does not match the approved CREATE sequence");
  }
  createNonce += 1n;
  const expectedMtmExecutor = getContractAddress({
    from: deployment.deployer,
    nonce: createNonce,
  });
  if (
    !isNonZeroAddress(deployment.mtmExecutor) ||
    String(deployment.mtmExecutor).toLowerCase() !== expectedMtmExecutor.toLowerCase()
  ) {
    throw new Error("Manifest .mtmExecutor does not match the approved CREATE sequence");
  }
}

const mappings = [
  ["NEXT_PUBLIC_USDFR_ADDRESS", "usdfr"],
  ["NEXT_PUBLIC_SUSDFR_ADDRESS", "vault"],
  ["NEXT_PUBLIC_COMPLIANCE_REGISTRY_ADDRESS", "compliance"],
  ["NEXT_PUBLIC_USDC_ADDRESS", "stable"],
  ["NEXT_PUBLIC_MINT_REDEEM_CONTROLLER_ADDRESS", "controller"],
  ["NEXT_PUBLIC_RESERVE_MANAGER_ADDRESS", "reserves"],
  ["NEXT_PUBLIC_REDEMPTION_QUEUE_ADDRESS", "queue"],
  ["NEXT_PUBLIC_CLAIM_BRIDGE_ADDRESS", "bridge"],
  ["NEXT_PUBLIC_COLLATERAL_REGISTRY_ADDRESS", "registry"],
  ["NEXT_PUBLIC_CURATOR_MODULE_ADDRESS", "curator"],
  ["NEXT_PUBLIC_WATERFALL_ENGINE_ADDRESS", "waterfall"],
  ["NEXT_PUBLIC_DEFAULT_MANAGER_ADDRESS", "defaultManager"],
  ["NEXT_PUBLIC_ASSESSED_IMPAIRMENT_SOURCE_ADDRESS", "assessedImpairmentSource"],
  ["NEXT_PUBLIC_ATTESTATION_ORACLE_ADDRESS", "oracle"],
  ["NEXT_PUBLIC_POINTS_MODULE_ADDRESS", "points"],
  ["NEXT_PUBLIC_GROVE_ADDRESS", "grove"],
  ["NEXT_PUBLIC_SGROVE_ADDRESS", "sGrove"],
  ["NEXT_PUBLIC_GROVE_VOTES_AGGREGATOR_ADDRESS", "votesAggregator"],
  ["NEXT_PUBLIC_GOVERNOR_ADDRESS", "governor"],
  ["NEXT_PUBLIC_TIMELOCK_ADDRESS", "timelock"],
  ["NEXT_PUBLIC_MTM_EXECUTOR_ADDRESS", "mtmExecutor"],
];

const lines = [
  `NEXT_PUBLIC_CHAIN_ID=${deployment.chainId}`,
  `NEXT_PUBLIC_RPC_URL=${RPC_PROXY_PATH}`,
  `RPC_PROXY_UPSTREAM_URL=${RPC_PROXY_UPSTREAM_PLACEHOLDER}`,
  `NEXT_PUBLIC_PROTOCOL_DEPLOYMENT_BLOCK=${deployment.deployedAtBlock}`,
  "NEXT_PUBLIC_SUSDFR_FEE_ABI_VERSION=1",
];
if (!Number.isSafeInteger(Number(deployment.deployedAtBlock)) || Number(deployment.deployedAtBlock) <= 0) {
  throw new Error("Manifest is missing a positive deployment block");
}

const seenAddresses = new Map();
for (const [envName, key] of mappings) {
  const value = deployment[key];
  if (!isNonZeroAddress(value)) {
    throw new Error(`Manifest is missing a non-zero .${key} address`);
  }
  const normalized = String(value).toLowerCase();
  const firstKey = seenAddresses.get(normalized);
  if (firstKey) {
    throw new Error(`Manifest reuses ${value} for .${firstKey} and .${key}`);
  }
  seenAddresses.set(normalized, key);
  lines.push(`${envName}=${value}`);
}
if (mainnet) {
  lines.push(`NEXT_PUBLIC_MAINNET_DEPLOYMENT_HASH=${deployment.mainnetDeploymentHash}`);
  lines.push(
    `NEXT_PUBLIC_MAINNET_MANIFEST_SHA256=${createHash("sha256").update(manifestBytes).digest("hex")}`,
  );
}

if (verifyBuildEnv) {
  if (!mainnet) {
    throw new Error("A mainnet frontend build must use a chain-1 production manifest");
  }
  if (parsedYnFromBlock !== null && parsedYnFromBlock < BigInt(deployment.deployedAtBlock)) {
    throw new Error(
      `YN_VAULT_FROM_BLOCK (${parsedYnFromBlock}) precedes protocol deployment block (${deployment.deployedAtBlock})`,
    );
  }
  if (parsedYnManifestBlock !== null && parsedYnManifestBlock < BigInt(deployment.deployedAtBlock)) {
    throw new Error(
      `1-yield-network-vault-mainnet.json deployedAtBlock (${parsedYnManifestBlock}) precedes protocol deployment block (${deployment.deployedAtBlock})`,
    );
  }
  let mainnetRpcUrl;
  let archiveRpcUrl;
  for (const line of lines) {
    const separator = line.indexOf("=");
    const name = line.slice(0, separator);
    const expected = line.slice(separator + 1);
    const actual = process.env[name];
    if (name === "NEXT_PUBLIC_RPC_URL") {
      // Never a provider URL: every NEXT_PUBLIC_ value ships in the browser bundle.
      if (actual !== RPC_PROXY_PATH) {
        throw new Error(
          `NEXT_PUBLIC_RPC_URL must be exactly ${RPC_PROXY_PATH} for a mainnet build: the browser reads through the site's RPC proxy so no provider key ships in the bundle`,
        );
      }
      continue;
    }
    if (name === "RPC_PROXY_UPSTREAM_URL") {
      if (!actual || actual.trim() === "" || actual === RPC_PROXY_UPSTREAM_PLACEHOLDER) {
        throw new Error("RPC_PROXY_UPSTREAM_URL is required for a mainnet build: it is the server-only endpoint behind /api/rpc");
      }
      mainnetRpcUrl = requireMainnetRpcUrl(actual.trim(), "RPC_PROXY_UPSTREAM_URL");
      continue;
    }
    const addressField = /^NEXT_PUBLIC_.*_ADDRESS$/.test(name);
    const matches =
      actual !== undefined &&
      (addressField
        ? actual.toLowerCase() === expected.toLowerCase()
        : actual === expected);
    if (!matches) {
      throw new Error(
        `${name} does not match the independently approved production manifest`,
      );
    }
  }
  const configuredArchiveRpcUrl = process.env.ETHEREUM_ARCHIVE_RPC_URL;
  if (!configuredArchiveRpcUrl || configuredArchiveRpcUrl.trim() === "") {
    throw new Error("ETHEREUM_ARCHIVE_RPC_URL is required for mainnet historical reads");
  }
  archiveRpcUrl = requireMainnetRpcUrl(
    configuredArchiveRpcUrl,
    "ETHEREUM_ARCHIVE_RPC_URL",
  );
  // Every exported address, the roleless MTM executor included, must have live code at build
  // time: the site publishes all of them on its deployed-addresses page.
  await verifyMainnetRpc(mainnetRpcUrl, deployment, mappings);
  await verifyMainnetArchiveRpc(archiveRpcUrl, deployment);
  await verifyMultichainLiveRpcs(pendingMultichainLiveChecks, mainnetRpcUrl, deployment);
  process.stdout.write(
    `Frontend manifest gate: ${manifestPath} matches its independent approvals, every mainnet build variable, live chain-1 contract code, and an archive log/state read.\n`,
  );
} else {
  process.stdout.write(`${lines.join("\n")}\n`);
}
