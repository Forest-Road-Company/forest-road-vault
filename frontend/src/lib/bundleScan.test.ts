// @vitest-environment node
import {spawnSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";

/**
 * scripts/check-bundle-rpc-secrets.mjs, the scan that ends every `npm run build`, against small
 * synthetic build directories. It must fail on any part of the build's own upstream URL anywhere in
 * the output, and on any keyed provider URL the browser could fetch, and never print the value.
 */

const SCRIPT = fileURLToPath(new URL("../../scripts/check-bundle-rpc-secrets.mjs", import.meta.url));
const KEY = `BUILDKEY${"b".repeat(20)}`;
const QUERY_KEY = `QUERYSECRET${"q".repeat(12)}`;
const UPSTREAM = `https://upstream.build.invalid/v2/${KEY}?apikey=${QUERY_KEY}`;
const PROXY_CONSTANT = 'let E="/api/rpc";';
const PROXY_INLINED = 'const T="/api/rpc",I=T===E;';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, {recursive: true, force: true});
});

function build(files: Record<string, string>): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-scan-"));
  directories.push(directory);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(directory, name)), {recursive: true});
    fs.writeFileSync(path.join(directory, name), content);
  }
  return directory;
}

function scan(directory: string, env: Record<string, string> = {}, args: string[] = []) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: {PATH: process.env.PATH ?? "", CHECK_BUNDLE_NEXT_DIR: directory, ...env} as unknown as NodeJS.ProcessEnv,
  });
  return {status: result.status, output: `${result.stdout}${result.stderr}`};
}

const clean = () => ({
  "static/chunks/app.js": `${PROXY_CONSTANT}${PROXY_INLINED}`,
  "server/app/page.js": "module.exports = {};",
});

describe("the build's own bundle scan", () => {
  it("passes a clean mainnet proxy-mode build", () => {
    const result = scan(build(clean()), {RPC_PROXY_UPSTREAM_URL: UPSTREAM, NEXT_PUBLIC_CHAIN_ID: "1"});
    expect(result.output).toContain("check-bundle-rpc-secrets: PASS");
    expect(result.status).toBe(0);
  });

  // Fix-Check #11 package check: the proxy-mode check used to count quoted "/api/rpc" literals and
  // wanted two. Every real build carries at least two as shared constants, so a direct-mode build
  // passed. It now reads the variable. The synthetic build here carries two literals, as a real
  // direct-mode build does, so the old count would pass every case below.
  describe("proxy mode", () => {
    const DIRECT = "https://rpc.direct-node.invalid";

    it.each([
      ["a mainnet build", {NEXT_PUBLIC_CHAIN_ID: "1"}, [] as string[]],
      ["a build scanned with --expect-proxy", {NEXT_PUBLIC_CHAIN_ID: "11155111"}, ["--expect-proxy"]],
    ])("fails %s whose NEXT_PUBLIC_RPC_URL is not /api/rpc", (_label, env, args) => {
      const result = scan(build(clean()), {...env, NEXT_PUBLIC_RPC_URL: DIRECT}, args);
      expect(result.status).toBe(1);
      expect(result.output).toContain("NEXT_PUBLIC_RPC_URL is set to something other than /api/rpc; this build is not in proxy mode");
      expect(result.output).not.toContain("direct-node.invalid");
    });

    it("passes the same build when the variable is /api/rpc, and does not judge a build nobody asked about", () => {
      expect(scan(build(clean()), {NEXT_PUBLIC_CHAIN_ID: "1", NEXT_PUBLIC_RPC_URL: " /api/rpc "}).status).toBe(0);
      expect(scan(build(clean()), {NEXT_PUBLIC_CHAIN_ID: "11155111", NEXT_PUBLIC_RPC_URL: DIRECT}).status).toBe(0);
    });

    it("fails a mainnet build with no quoted /api/rpc in its browser scripts at all", () => {
      const result = scan(build({"static/chunks/app.js": "let E=1;", "server/app/page.js": "module.exports = {};"}), {NEXT_PUBLIC_CHAIN_ID: "1"});
      expect(result.status).toBe(1);
      expect(result.output).toContain('no quoted "/api/rpc" in the browser scripts');
    });

    // The stated limit: run as a separate step without the build's NEXT_PUBLIC_RPC_URL, the scan
    // cannot tell a direct-mode build from a proxy-mode one. next.config.ts is the guard for that.
    it("cannot tell the modes apart when the variable is not in its environment", () => {
      const result = scan(build(clean()), {NEXT_PUBLIC_CHAIN_ID: "1"});
      expect(result.status).toBe(0);
      expect(result.output).toContain("the count does not tell the modes apart");
    });
  });

  it.each([
    ["the whole upstream URL in a browser script", "static/chunks/leak.js", UPSTREAM],
    ["its key path segment in a server bundle", "server/chunks/leak.js", `fetch("x/${KEY}")`],
    ["its query-string key in a server bundle", "server/chunks/leak.js", `"${QUERY_KEY}"`],
    ["its key in prerendered HTML", "server/app/index.html", `<script>${KEY}</script>`],
  ])("fails on %s, without printing the value", (_, file, content) => {
    const result = scan(build({...clean(), [file]: content}), {RPC_PROXY_UPSTREAM_URL: UPSTREAM});
    expect(result.status).toBe(1);
    expect(result.output).toContain("FOUND");
    expect(result.output).not.toContain(KEY);
    expect(result.output).not.toContain(QUERY_KEY);
    expect(result.output).not.toContain("upstream.build.invalid");
  });

  it.each([
    // Built at run time, so no key-shaped literal sits in the source for secret scanners to flag.
    ["an Alchemy key", `https://eth-mainnet.g.alchemy.com/v2/${"k".repeat(20)}`],
    ["an Infura key", `https://mainnet.infura.io/v3/${"a1".repeat(16)}`],
    ["a Helius Solana key", `https://mainnet.helius-rpc.com/?api-key=${"0f".repeat(18)}`],
    ["a QuickNode token", `https://solana-mainnet.quiknode.pro/${"ab".repeat(20)}/`],
    ["a Triton token", `https://example.rpcpool.com/${"ab".repeat(11)}`],
  ])("fails on %s in a browser script", (_, url) => {
    const result = scan(build({...clean(), "static/chunks/solana.js": `const rpc="${url}";`}));
    expect(result.status).toBe(1);
    expect(result.output).toContain("FOUND");
  });

  it("does not fail a keyless upstream that viem already ships in the bundle, but still fails a keyed one", () => {
    const keyless = "https://11155111.rpc.thirdweb.com";
    const bundle = {...clean(), "static/chunks/viem-chains.js": `rpcUrls:{default:{http:["${keyless}"]}}`};
    expect(scan(build(bundle), {RPC_PROXY_UPSTREAM_URL: keyless}).status).toBe(0);
    const keyed = `https://sepolia.example-provider.invalid/v2/${KEY}`;
    const leaked = scan(build({...clean(), "static/chunks/leak.js": `"${keyed}"`}), {RPC_PROXY_UPSTREAM_URL: keyed});
    expect(leaked.status).toBe(1);
    expect(leaked.output).toContain("this build's RPC_PROXY_UPSTREAM_URL (value not printed)");
  });

  it("does not flag a keyless public endpoint", () => {
    const result = scan(build({...clean(), "static/chunks/solana.js": 'const rpc="https://api.mainnet-beta.solana.com";'}));
    expect(result.status).toBe(0);
  });

  // Review of the Fix-Check #10 response: the app reads this NEXT_PUBLIC_ variable, so Next inlines
  // it, and the scan did not list it. The provider here matches none of the generic patterns, so
  // only the variable list can catch it.
  it("fails when NEXT_PUBLIC_BSC_TESTNET_WALLET_RPC_URL is a keyed URL that reached a browser script", () => {
    const walletKey = `WALLETKEY${"w".repeat(18)}`;
    const walletUrl = `https://bsc-testnet.private-node.invalid/rpc/${walletKey}`;
    const files = {...clean(), "static/chunks/bsc.js": `const u="${walletUrl}";`};

    const listed = scan(build(files), {NEXT_PUBLIC_BSC_TESTNET_WALLET_RPC_URL: walletUrl});
    expect(listed.status).toBe(1);
    expect(listed.output).toContain("NEXT_PUBLIC_BSC_TESTNET_WALLET_RPC_URL");
    expect(listed.output).not.toContain(walletKey);
    expect(listed.output).not.toContain("private-node.invalid");

    // Without the variable set there is nothing to compare, which is what made it a blind spot.
    expect(scan(build(files)).status).toBe(0);
  });

  // Review of the Fix-Check #10 response: a server-only value has no business anywhere in the output,
  // also when its secret is too short, or in the wrong place, to be recognised as a key.
  describe("a server-only URL with nothing key-shaped in it", () => {
    const SHORT_KEY = "https://rpc.private-node.invalid/v1/k9x2";
    const SUBDOMAIN_KEY = "https://t0ken77.rpc.private-node.invalid";

    it.each([
      ["a key shorter than 12 characters", SHORT_KEY],
      ["a key in another provider's subdomain", SUBDOMAIN_KEY],
    ])("fails when it reached a browser script whole, with %s", (_label, url) => {
      const result = scan(build({...clean(), "static/chunks/leak.js": `const u="${url}";`}), {BASE_RPC_URL: url});
      expect(result.status).toBe(1);
      expect(result.output).toContain("FOUND this build's BASE_RPC_URL");
      expect(result.output).not.toContain("private-node.invalid");
    });

    it("fails when it reached a server bundle, and passes when it is nowhere in the output", () => {
      expect(scan(build({...clean(), "server/chunks/leak.js": `"${SHORT_KEY}"`}), {BASE_RPC_URL: SHORT_KEY}).status).toBe(1);
      expect(scan(build(clean()), {BASE_RPC_URL: SHORT_KEY, SOLANA_RPC_URL: SUBDOMAIN_KEY}).status).toBe(0);
    });

    it.each([
      ["a viem chain's public endpoint", "BASE_RPC_URL", "https://mainnet.base.org", "https://mainnet.base.org"],
      ["the same endpoint in other letter case", "BASE_RPC_URL", "HTTPS://MAINNET.BASE.ORG", "https://mainnet.base.org"],
      ["the same endpoint written with a trailing slash", "BASE_RPC_URL", "https://mainnet.base.org/", "https://mainnet.base.org/"],
      ["a Solana public cluster", "SOLANA_RPC_URL", "https://api.mainnet-beta.solana.com", "https://api.mainnet-beta.solana.com"],
    ])("does not fail on %s that the bundle already contains", (_label, envName, configured, shipped) => {
      const files = {...clean(), "static/chunks/vendor.js": `const rpc=["${shipped}"];`};
      const result = scan(build(files), {[envName]: configured});
      expect(result.output).toContain("check-bundle-rpc-secrets: PASS");
      expect(result.status).toBe(0);
    });

    // Fix-Check #11 package check: server helpers pass a configured URL through
    // `new URL(value).toString()`, which drops a default port and adds "/" before "?". With nothing
    // key-shaped in the URL, only the whole text is searched for, so that form has to be searched too.
    it.each([
      ["a default port", "https://rpc.private-node.invalid:443/v1/k9x2", "https://rpc.private-node.invalid/v1/k9x2"],
      ["no path before the query", "https://rpc.private-node.invalid?net=1", "https://rpc.private-node.invalid/?net=1"],
    ])("fails on the form URL.toString() writes for a URL configured with %s", (_label, configured, written) => {
      expect(new URL(configured).toString()).toBe(written);
      const leaked = scan(build({...clean(), "server/app/leak.html": `<p>${written}</p>`}), {BASE_RPC_URL: configured});
      expect(leaked.status).toBe(1);
      expect(leaked.output).toContain("FOUND this build's BASE_RPC_URL as URL.toString() writes it");
      expect(leaked.output).not.toContain("private-node.invalid");
      expect(scan(build(clean()), {BASE_RPC_URL: configured}).status).toBe(0);
    });

    it("compares a URL configured without its scheme, which is not a site path", () => {
      const key = `PROTOKEY${"p".repeat(16)}`;
      const url = `//rpc.private-node.invalid/v2/${key}`;
      const files = {...clean(), "static/chunks/leak.js": `const u="${url}";`};
      const result = scan(build(files), {NEXT_PUBLIC_RPC_URL: url});
      expect(result.status).toBe(1);
      expect(result.output).toContain("FOUND this build's NEXT_PUBLIC_RPC_URL");
      expect(result.output).not.toContain(key);
      // A site path is the proxy, and is not compared.
      expect(scan(build(clean()), {NEXT_PUBLIC_RPC_URL: "/api/rpc"}).status).toBe(0);
    });

    it("does not fail on a keyless NEXT_PUBLIC_ URL, which is meant to be in the bundle", () => {
      const url = "https://solana.public-node.invalid";
      const result = scan(build({...clean(), "static/chunks/app2.js": `const s="${url}";`}), {NEXT_PUBLIC_SOLANA_RPC_URL: url});
      expect(result.status).toBe(0);
    });
  });

  it("refuses an empty scan", () => {
    const result = scan(build({"server/app/page.js": "module.exports = {};"}));
    expect(result.status).toBe(1);
  });
});
