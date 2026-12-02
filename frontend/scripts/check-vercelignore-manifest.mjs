#!/usr/bin/env node
/**
 * The site's build must see the reviewed BNB Chain deployment manifest and the tooling that checks it (Corrovera
 * BP-W2-03, frontend half). `.vercelignore` applies to git deployments as well as CLI uploads, and a bare pattern such
 * as `deployments/` matches at every depth, so this asks git's own ignore engine which paths the file would exclude.
 * The rules are evaluated alone, in an empty scratch repository: no `.gitignore` or local exclude can change the answer.
 *
 * The manifest path is stream 1's (SPEC-E-contracts-v2 section 10.1): `bsc-bridge/deployments/bsc-mainnet.json`. It is
 * checked as a path even before the file exists, together with every tracked path under `tools/` and
 * `contracts/deployments/`. Usage: node scripts/check-vercelignore-manifest.mjs [repository root]
 */
import {spawnSync} from "node:child_process";
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";

export const MANIFEST_PATH = "bsc-bridge/deployments/bsc-mainnet.json";
export const MUST_SHIP_PREFIXES = ["tools/", "contracts/deployments/", "bsc-bridge/deployments/"];

function git(args, options) {
  const result = spawnSync("git", args, {encoding: "utf8", ...options});
  if (result.error) throw result.error;
  return result;
}

/** Which of `paths` the ignore rules in `ignoreText` exclude, by git's own matching. */
export function excludedBy(ignoreText, paths) {
  const scratch = mkdtempSync(join(tmpdir(), "vercelignore-check-"));
  try {
    if (git(["init", "-q"], {cwd: scratch}).status !== 0) throw new Error("git init failed in the scratch directory.");
    const rules = join(scratch, "rules");
    writeFileSync(rules, ignoreText);
    const run = git(["-c", `core.excludesFile=${rules}`, "check-ignore", "--no-index", "--stdin"], {cwd: scratch, input: paths.join("\n") + "\n"});
    // 0: some path ignored; 1: none; anything else is a failure of the check itself.
    if (run.status !== 0 && run.status !== 1) throw new Error(`git check-ignore failed (exit ${run.status}).`);
    const ignored = new Set(run.stdout.split("\n").filter(Boolean));
    return paths.filter(p => ignored.has(p));
  } finally {
    rmSync(scratch, {recursive: true, force: true});
  }
}

/** The paths that must reach the build: the manifest, and every tracked path under the must-ship prefixes. */
export function pathsToCheck(repoRoot) {
  const tree = git(["ls-tree", "-r", "--name-only", "HEAD"], {cwd: repoRoot, maxBuffer: 64 * 1024 * 1024});
  if (tree.status !== 0) throw new Error("git ls-tree failed; run this in a checkout of the repository.");
  const tracked = tree.stdout.split("\n").filter(p => MUST_SHIP_PREFIXES.some(prefix => p.startsWith(prefix)));
  return [...new Set([MANIFEST_PATH, ...tracked])];
}

export function checkVercelignore(repoRoot) {
  const ignoreText = readFileSync(join(repoRoot, ".vercelignore"), "utf8");
  const paths = pathsToCheck(repoRoot);
  return {checked: paths.length, excluded: excludedBy(ignoreText, paths)};
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
  if (!existsSync(join(root, ".vercelignore")) && process.env.FRV_REQUIRE_CROSS_PACKAGE !== "1") {
    process.stdout.write(".vercelignore not present in this checkout; skipping manifest ignore check.\n");
    process.exit(0);
  }
  const {checked, excluded} = checkVercelignore(root);
  if (excluded.length) {
    process.stderr.write(`.vercelignore would exclude ${excluded.length} path(s) the build needs:\n${excluded.map(p => `  ${p}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write(`.vercelignore keeps all ${checked} checked paths, including ${MANIFEST_PATH}.\n`);
}
