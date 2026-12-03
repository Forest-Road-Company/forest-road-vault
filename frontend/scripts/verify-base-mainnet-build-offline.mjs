#!/usr/bin/env node
/**
 * Runs a strictly offline production build of the Base-enabled Ethereum mainnet profile
 * against the committed production manifest, verifies bundle RPC secret non-leakage,
 * and confirms every Base surface compiles into the client chunks.
 */
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";

if (process.env.VERCEL || process.env.VERCEL_ENV) {
  throw new Error("verify-base-mainnet-build-offline.mjs is strictly a non-deploy audit check.");
}

const here = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.dirname(here);
const repoRoot = path.dirname(frontendDir);
const manifestPath = path.join(repoRoot, "contracts", "deployments", "1-production-v2.json");
const baseManifestPath = path.join(repoRoot, "contracts", "deployments", "8453-base-mainnet.json");
const stubPath = path.join(here, "offline-mainnet-rpc-stub.mjs");

if (!fs.existsSync(manifestPath) || !fs.existsSync(baseManifestPath)) {
  console.log(
    "verify-base-mainnet-build-offline: SKIP (private deployment manifests 1-production-v2.json / 8453-base-mainnet.json are not present in this checkout).",
  );
  process.exit(0);
}

const manifestBytes = fs.readFileSync(manifestPath);
const manifest = JSON.parse(manifestBytes.toString("utf8"));
const approvedDeploymentHash = String(manifest.mainnetApprovedDeploymentHash ?? "");
assert.match(approvedDeploymentHash, /^0x[0-9a-fA-F]{64}$/);
const approvedManifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");

const baseManifestBytes = fs.readFileSync(baseManifestPath);
const baseManifest = JSON.parse(baseManifestBytes.toString("utf8"));
const baseApprovedManifestSha256 = createHash("sha256").update(baseManifestBytes).digest("hex");

const exported = execFileSync(
  process.execPath,
  [path.join(repoRoot, "tools", "frontend-env-from-manifest.mjs"), manifestPath],
  {
    cwd: frontendDir,
    encoding: "utf8",
    env: {
      ...process.env,
      MAINNET_APPROVED_DEPLOYMENT_HASH: approvedDeploymentHash,
      MAINNET_APPROVED_MANIFEST_SHA256: approvedManifestSha256,
    },
  },
);

const buildEnv = {...process.env};
for (const line of exported.split("\n")) {
  const idx = line.indexOf("=");
  if (idx > 0) buildEnv[line.slice(0, idx)] = line.slice(idx + 1);
}

const auditNodeOpts = [
  process.env.NODE_OPTIONS?.includes("--max-old-space-size=") ? process.env.NODE_OPTIONS : `${process.env.NODE_OPTIONS ?? ""} --max-old-space-size=4096`.trim(),
  `--import=${stubPath}`,
].filter(Boolean).join(" ");

Object.assign(buildEnv, {
  NODE_OPTIONS: auditNodeOpts,
  MAINNET_FRONTEND_MANIFEST: manifestPath,
  MAINNET_APPROVED_DEPLOYMENT_HASH: approvedDeploymentHash,
  MAINNET_APPROVED_MANIFEST_SHA256: approvedManifestSha256,
  RPC_PROXY_UPSTREAM_URL: "https://sentinel-upstream.invalid/v2/SENTINELKEY0123456789",
  ETHEREUM_ARCHIVE_RPC_URL: "https://sentinel-upstream.invalid/v2/SENTINELKEYARCHIVE7890",
  BASE_ETHEREUM_RPC_URL: "https://sentinel-upstream.invalid/v2/SENTINELKEYBASEETH1234",
  BASE_RPC_URL: "https://sentinel-upstream.invalid/v2/SENTINELKEYBASEL25678",
  NEXT_PUBLIC_BASE_BUY: "true",
  NEXT_PUBLIC_BASE_PRIMARY_MINT: "true",
  NEXT_PUBLIC_BASE_REDEEM: "true",
  NEXT_PUBLIC_BASE_MORPHO: "true",
  BASE_CURVE_ENABLED: "true",
  BASE_APPROVED_MANIFEST_SHA256: baseApprovedManifestSha256,
  BASE_BUY_DEPLOYMENT_JSON: JSON.stringify(baseManifest.buy),
  BASE_REDEEM_DEPLOYMENT_JSON: JSON.stringify(baseManifest.redeem),
  BASE_MORPHO_MARKET_JSON: JSON.stringify(baseManifest.morpho),
});

const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
execFileSync(npmBin, ["run", "build"], {cwd: frontendDir, env: buildEnv, stdio: "inherit"});
execFileSync(process.execPath, ["scripts/check-bundle-rpc-secrets.mjs", "--expect-proxy"], {
  cwd: frontendDir,
  env: buildEnv,
  stdio: "inherit",
});

function collectJs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJs(full));
    else if (entry.isFile() && entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

const chunksDir = path.join(frontendDir, ".next", "static", "chunks");
const chunkCorpus = collectJs(chunksDir).map((f) => fs.readFileSync(f, "utf8")).join("\n");
for (const marker of ["BaseCctpDepositComposer", "base-redeem-panel", "base-morpho-surface", "base-position-panel"]) {
  assert.ok(chunkCorpus.includes(marker), `Expected ${marker} to compile into Base-on mainnet client bundle`);
}
console.log("verify-base-mainnet-build-offline: PASS (Base-on mainnet build, secret scan, and Base bundle markers verified)");
