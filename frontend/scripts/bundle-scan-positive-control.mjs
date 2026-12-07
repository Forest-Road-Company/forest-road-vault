#!/usr/bin/env node
/**
 * Positive control for scripts/check-bundle-rpc-secrets.mjs (6 December 2026).
 *
 * CI's ordinary build uses sentinel values that must NOT reach the output, so it only ever shows that
 * a clean build passes the scan. It cannot show that the scan would catch a leak. This script does:
 * it makes a real production build in which the build tools themselves write configured values into
 * the output, by the two accidents the scan exists for:
 *   A. a NEXT_PUBLIC_ variable set to a keyed URL (three of them), which the bundler inlines into
 *      browser scripts;
 *   B. a server-only variable read by a page that is prerendered, which React writes into that
 *      page's HTML and RSC payload. The URL here has nothing key-shaped in it, so only the scan's
 *      whole-URL rule can find it, and the page writes it both as configured and as
 *      `new URL(value).toString()` rewrites it (added 6 December 2026, after the Fix-Check #11
 *      package check found the whole-URL rule had been tested on hand-written folders only).
 * It requires the scan to
 *   - exit non-zero,
 *   - report each of the three NEXT_PUBLIC_ variables in a file under .next/static,
 *   - report the server-only variable in both written forms in the prerendered page's output,
 *   - report, when asked with --expect-proxy, that this direct-mode build is not in proxy mode, and
 *   - print none of the values.
 * It exits 0 only when all of that holds. A scan that passes this build is a broken scan.
 *
 * This is one end-to-end check, not a test of every rule in the scan: a scan broken in a way this
 * build does not exercise still passes it. The rules have their own tests in
 * src/lib/bundleScan.test.ts.
 *
 * It builds on Sepolia in direct mode (NEXT_PUBLIC_RPC_URL is a URL, not the /api/rpc proxy), which
 * is allowed there and is how the manual control of 6 November 2026 was made.
 *
 * For accident B it writes one temporary page, src/app/scan-control-fixture/page.tsx, before the
 * build and removes it afterwards, also when the build fails, together with the route types the
 * build generated for it (.next/types). A leftover from an interrupted run is removed at the start
 * of the next one. The page is never committed.
 *
 * It OVERWRITES .next. In CI it is the last step of the frontend job; locally, rebuild afterwards.
 * Usage, from frontend/:  node scripts/bundle-scan-positive-control.mjs
 *   --reuse-build   scan the control build already in .next instead of building again (used to check
 *                   this control against a deliberately broken scan)
 */
import {spawnSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Distinct key texts, none of which the scan's own sentinel needles ("SENTINELKEY", the sentinel
// host) or a provider pattern can match: each must be found through its own variable.
const CONTROLS = [
  {env: "NEXT_PUBLIC_RPC_URL", key: "CTRLDIRECT0123456789abcdef", url: (key) => `https://control-direct.invalid/v2/${key}`},
  {env: "NEXT_PUBLIC_SOLANA_RPC_URL", key: "CTRLSOLANA0123456789abcdef", url: (key) => `https://control-solana.invalid/rpc?token=${key}`},
  {env: "NEXT_PUBLIC_BSC_TESTNET_WALLET_RPC_URL", key: "CTRLBSCWALLET0123456789abc", url: (key) => `https://control-bsc.invalid/rpc/${key}`},
];

// Accident B. Nothing in this URL is key-shaped (no segment or query value of 12 characters), and
// URL.toString() rewrites it: the default port goes and "/" appears before "?".
const SERVER_ONLY = {
  env: "RPC_PROXY_UPSTREAM_URL",
  configured: "https://scan-control.invalid:443?net=ctl",
  written: "https://scan-control.invalid/?net=ctl",
};
const FIXTURE_DIR = path.join(root, "src", "app", "scan-control-fixture");
const FIXTURE_PAGE = `// Written by scripts/bundle-scan-positive-control.mjs for one build, then removed. Never commit.
export default function ScanControlFixture() {
  const configured = process.env.${SERVER_ONLY.env} ?? "";
  return (
    <main>
      <p>{configured}</p>
      <p>{configured ? new URL(configured).toString() : ""}</p>
    </main>
  );
}
`;

const env = {...process.env, NEXT_PUBLIC_CHAIN_ID: "11155111", [SERVER_ONLY.env]: SERVER_ONLY.configured};
for (const control of CONTROLS) env[control.env] = control.url(control.key);

const fail = (message) => {
  console.error(`bundle-scan-positive-control: FAIL: ${message}`);
  process.exit(1);
};

if (new URL(SERVER_ONLY.configured).toString() !== SERVER_ONLY.written) fail("the control's own server-only URL is not rewritten as it assumes");

if (!process.argv.includes("--reuse-build")) {
  console.log(
    "bundle-scan-positive-control: building with three keyed NEXT_PUBLIC_ sentinel URLs and a prerendered server-only URL (this overwrites .next)…",
  );
  let status;
  fs.rmSync(FIXTURE_DIR, {recursive: true, force: true});
  try {
    fs.mkdirSync(FIXTURE_DIR, {recursive: true});
    fs.writeFileSync(path.join(FIXTURE_DIR, "page.tsx"), FIXTURE_PAGE);
    status = spawnSync(path.join(root, "node_modules", ".bin", "next"), ["build", "--webpack"], {cwd: root, env, stdio: "inherit"}).status;
  } finally {
    fs.rmSync(FIXTURE_DIR, {recursive: true, force: true});
    // The build generated route types that import the page just removed. Left in place they fail
    // the next `tsc --noEmit`, which reads .next/types. The scan does not need them.
    fs.rmSync(path.join(root, ".next", "types"), {recursive: true, force: true});
  }
  if (fs.existsSync(FIXTURE_DIR)) fail("the temporary control page could not be removed from src/app");
  if (status !== 0) fail(`the control build itself did not complete (exit ${status}); nothing was shown about the scan`);
}

const scanScript = path.join(root, "scripts", "check-bundle-rpc-secrets.mjs");
const scan = spawnSync(process.execPath, [scanScript], {cwd: root, env, encoding: "utf8"});
const proxyScan = spawnSync(process.execPath, [scanScript, "--expect-proxy"], {cwd: root, env, encoding: "utf8"});
const proxyOutput = `${proxyScan.stdout ?? ""}${proxyScan.stderr ?? ""}`;
const output = `${scan.stdout ?? ""}${scan.stderr ?? ""}`;
const found = output.split("\n").filter((line) => line.startsWith("check-bundle-rpc-secrets: FOUND "));
const fileOf = (line) => line.split(" in ").pop() ?? "";

const problems = [];
if (scan.status === 0) problems.push("the scan PASSED a build that writes four configured URLs into its output");
// Accident B: both written forms, in the prerendered page's own output.
const inFixtureOutput = (line) => /(^|[\\/])server[\\/]app[\\/]scan-control-fixture\./.test(fileOf(line));
const serverOnlyLines = found.filter((line) => line.includes(`this build's ${SERVER_ONLY.env}`) && inFixtureOutput(line));
if (!serverOnlyLines.some((line) => !line.includes("as URL.toString() writes it"))) {
  problems.push(`the scan did not report ${SERVER_ONLY.env} as configured in the prerendered control page`);
}
if (!serverOnlyLines.some((line) => line.includes("as URL.toString() writes it"))) {
  problems.push(`the scan did not report ${SERVER_ONLY.env} as URL.toString() writes it in the prerendered control page`);
}
if (!proxyOutput.includes("this build is not in proxy mode")) {
  problems.push("with --expect-proxy the scan did not report that this direct-mode build is not in proxy mode");
}
if (`${output}${proxyOutput}`.includes("scan-control.invalid")) problems.push(`the scan printed the value of ${SERVER_ONLY.env}`);
for (const control of CONTROLS) {
  const inBrowserFile = found.some((line) => line.includes(control.env) && /(^|[\\/])static[\\/]/.test(fileOf(line)));
  if (!inBrowserFile) problems.push(`the scan did not report ${control.env} in a file under .next/static`);
  if (output.includes(control.key)) problems.push(`the scan printed the value of ${control.env}`);
}
if (/control-(direct|solana|bsc)\.invalid/.test(output)) problems.push("the scan printed a configured host");

if (problems.length > 0) {
  for (const line of found.slice(0, 12)) console.error(`  ${line}`);
  fail(problems.join("; "));
}
console.log(
  `bundle-scan-positive-control: OK. The scan exited ${scan.status} and reported all ${CONTROLS.length} inlined variables ` +
    `in browser files and the server-only URL in both written forms in the prerendered page (${found.length} findings), ` +
    "reported the build as not in proxy mode when asked, and printed no value.",
);
