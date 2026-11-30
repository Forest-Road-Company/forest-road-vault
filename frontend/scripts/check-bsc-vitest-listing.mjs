#!/usr/bin/env node
/**
 * Lists what `vitest.bsc.config.ts` selects and fails if any file lies outside the BNB Chain patterns, or if the list is
 * empty (Corrovera BP-W1-09, AE-W-21): the config once concatenated its include onto the base list and ran every test.
 */
import {spawnSync} from "node:child_process";
import {dirname, join, relative} from "node:path";
import {fileURLToPath} from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const BSC = /^src\/(lib\/bsc[^/]*\.test\.ts|components\/app\/Bsc[^/]*\.test\.tsx|components\/app\/GetUsdfrCard[^/]*\.test\.tsx|components\/app\/NetworkBanner[^/]*\.test\.tsx|components\/app\/YieldPositionPanel\.bsc\.test\.tsx|components\/app\/useBscWriteFlow\.test\.tsx|lib\/useBscTokenBalance\.test\.tsx|lib\/walletRefusal\.test\.ts|lib\/rpcAlignment\.test\.ts|lib\/morphoMarketActions\.test\.ts|app\/api\/bsc\/.+\.test\.ts)$/;
const run = spawnSync(join(root, "node_modules/.bin/vitest"), ["list", "--config", "vitest.bsc.config.ts", "--filesOnly", "--json"], {cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024});
if (run.status !== 0) throw new Error(`vitest list failed (exit ${run.status}). ${run.stderr}`);
const files = [...new Set(JSON.parse(run.stdout).map(entry => relative(root, entry.file).split("\\").join("/")))].sort();
const outside = files.filter(f => !BSC.test(f));
if (files.length === 0) throw new Error("The BNB Chain config selects no test files.");
if (outside.length) throw new Error(`The BNB Chain config selects files outside its patterns:\n${outside.join("\n")}`);
for (const required of ["src/lib/bscRedeem.test.ts", "src/components/app/useBscWriteFlow.test.tsx", "src/app/api/bsc/rpc/route.test.ts"]) {
  if (!files.includes(required)) throw new Error(`The BNB Chain config no longer selects ${required}.`);
}
process.stdout.write(`The BNB Chain config selects ${files.length} test files, all inside its patterns.\n`);
