#!/usr/bin/env node
/**
 * Runs `scripts/bsc-two-fork.fork.test.ts` against two pinned anvil forks and requires its exact population (Corrovera
 * BP-W1-09, AE-W-07): the suite skips itself without its two loopback endpoints, so a missing secret would otherwise read
 * as a pass. The upstream endpoints come only from the environment (MAINNET_RPC_URL, and BSC_FORK_RPC_URL or
 * BSC_RPC_URL); each anvil is given a loopback read proxy, never the URL, and anvil's output, which would print its fork
 * URL, is discarded. Pins: BNB Chain 135,485,731 (after step 3, the block D2's ValidateEntryPointsBscFork uses) and
 * Ethereum 26,440,800 (the executor's fork pin, after the v2 core release), so local runs reuse the RPC cache.
 */
import {spawn} from "node:child_process";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";

export const BSC_FORK_BLOCK = 135_485_731n;
export const ETHEREUM_FORK_BLOCK = 26_440_800n;
/** The suite's population: every case must pass, none may skip. Change it only with the suite. */
export const EXPECTED_PASSED = 5;

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const READS = new Set(["eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_getBlockByHash", "eth_getBalance", "eth_getCode", "eth_getStorageAt",
  "eth_getTransactionCount", "eth_getTransactionByHash", "eth_getTransactionReceipt", "eth_getLogs", "eth_call", "eth_getProof", "net_version"]);

/** A loopback proxy that forwards read methods only; errors carry no upstream text. */
async function readProxy(upstream) {
  const server = createServer(async (request, response) => {
    let body = "";
    try {
      for await (const chunk of request) {body += String(chunk); if (body.length > 4_000_000) throw new Error("size");}
      const rows = [JSON.parse(body)].flat();
      if (!rows.length || rows.some(r => !r || !READS.has(r.method))) throw new Error("method");
      const answer = await fetch(upstream, {method: "POST", headers: {"content-type": "application/json"}, body, redirect: "manual", signal: AbortSignal.timeout(60_000)});
      if (!answer.ok) throw new Error("upstream");
      response.writeHead(200, {"content-type": "application/json"}); response.end(await answer.text());
    } catch {
      response.writeHead(502, {"content-type": "application/json"}); response.end(JSON.stringify({jsonrpc: "2.0", id: null, error: {code: -32603, message: "fork read proxy refused or unavailable"}}));
    }
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  return {url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(() => r()))};
}

async function anvil(proxyUrl, block, port) {
  const child = spawn("anvil", ["--fork-url", proxyUrl, "--fork-block-number", block.toString(), "--port", String(port), "--host", "127.0.0.1", "--silent"], {stdio: "ignore"});
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 240; i++) {
    try {
      const r = await fetch(url, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "eth_chainId", params: []})});
      if (r.ok) return {url, child};
    } catch {/* not up yet */}
    await new Promise(r => setTimeout(r, 500));
  }
  child.kill("SIGKILL");
  throw new Error("An anvil fork did not start.");
}

/** Runs vitest without blocking this process's event loop; at most 30 minutes. */
function vitest(args, env) {
  return new Promise((done, fail) => {
    const child = spawn(join(root, "node_modules/.bin/vitest"), args, {cwd: root, env, stdio: ["ignore", "pipe", "pipe"]});
    let stdout = "", stderr = "";
    child.stdout.on("data", d => {stdout = (stdout + d).slice(-1_000_000);});
    child.stderr.on("data", d => {stderr = (stderr + d).slice(-1_000_000);});
    const timer = setTimeout(() => child.kill("SIGKILL"), 1_800_000);
    child.on("error", error => {clearTimeout(timer); fail(error);});
    child.on("close", status => {clearTimeout(timer); done({status, stdout, stderr});});
  });
}

/** Exactly `expected` passed, none skipped or failed, from vitest's JSON report. */
export function population(report, expected = EXPECTED_PASSED) {
  const tests = report.testResults.flatMap(s => s.assertionResults);
  const count = status => tests.filter(t => t.status === status).length;
  const passed = count("passed"), failed = count("failed"), skipped = tests.length - passed - failed;
  if (passed !== expected || failed !== 0 || skipped !== 0 || report.numFailedTestSuites !== 0) {
    throw new Error(`Two-fork population: ${passed} passed, ${skipped} skipped, ${failed} failed; exactly ${expected} passed and none skipped or failed are required.`);
  }
  return {passed};
}

async function main() {
  const ethereum = process.env.MAINNET_RPC_URL, bsc = process.env.BSC_FORK_RPC_URL || process.env.BSC_RPC_URL;
  if (!ethereum || !bsc) throw new Error("MAINNET_RPC_URL and BSC_FORK_RPC_URL (or BSC_RPC_URL) are both required; a skipped fork suite is not a pass.");
  const proxies = [await readProxy(ethereum), await readProxy(bsc)];
  const forks = [];
  try {
    forks.push(await anvil(proxies[0].url, ETHEREUM_FORK_BLOCK, 8641), await anvil(proxies[1].url, BSC_FORK_BLOCK, 8642));
    const scratch = mkdtempSync(join(tmpdir(), "bsc-two-fork-")), reportFile = join(scratch, "report.json");
    let report, run;
    try {
      // Asynchronous on purpose: the two read proxies live in this process, so a synchronous spawn would stall them and
      // every fork read would time out.
      run = await vitest(["run", "--config", "vitest.fork.config.ts", "scripts/bsc-two-fork.fork.test.ts",
        "--reporter=default", "--reporter=json", `--outputFile.json=${reportFile}`],
        {PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, NODE_OPTIONS: "--no-experimental-webstorage", NO_COLOR: "1",
          BSC_TWO_FORK_ETH_RPC_URL: forks[0].url, BSC_TWO_FORK_BSC_RPC_URL: forks[1].url});
      try {report = JSON.parse(readFileSync(reportFile, "utf8"));} catch {throw new Error(`The fork suite gave no JSON report (exit ${run.status}).`);}
    } finally {rmSync(scratch, {recursive: true, force: true});}
    // A failed beforeAll reports every case as skipped and its error appears only in the default reporter's text; show
    // that text (URLs masked) before refusing.
    let passed;
    try {({passed} = population(report));} catch (error) {process.stderr.write(`${`${run.stdout}\n${run.stderr}`.replace(/https?:\/\/[^ "]+/g, "<url>").slice(-8000)}\n`); throw error;}
    process.stdout.write(`Two-fork suite: ${passed} passed, 0 skipped, 0 failed (BNB Chain ${BSC_FORK_BLOCK}, Ethereum ${ETHEREUM_FORK_BLOCK}).\n`);
  } finally {
    for (const f of forks) f.child.kill("SIGKILL");
    for (const p of proxies) await p.close();
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
