#!/usr/bin/env node
/**
 * Proves a production build ships no RPC provider key to the browser.
 *
 * Runs at the end of every `npm run build` (the package "build" script, which is what Vercel runs
 * for this project), so the real production build checks its own output, and again in CI after a
 * proxy-mode build whose server-only RPC_PROXY_UPSTREAM_URL is a sentinel:
 *
 *   NEXT_PUBLIC_RPC_URL=/api/rpc \
 *   RPC_PROXY_UPSTREAM_URL=https://sentinel-upstream.invalid/v2/SENTINELKEY0123456789 npm run build
 *   node scripts/check-bundle-rpc-secrets.mjs --expect-proxy
 *
 * It fails on:
 *   - anywhere in the build output (the build cache excluded): the build's own
 *     RPC_PROXY_UPSTREAM_URL, its long path segments and its long query values (where providers put
 *     keys), and the CI sentinel's key and host. A server-only value is read at request time, so it
 *     must not be inlined in the server bundles either;
 *   - in .next/static, the only output a browser can fetch: any keyed URL of a common RPC provider
 *     (Alchemy, Infura, QuickNode, Helius, Ankr, Chainstack, GetBlock, Blast, NodeReal, dRPC,
 *     Triton, or any `api-key=` query), which also covers NEXT_PUBLIC_SOLANA_RPC_URL;
 *   - nothing to scan;
 *   - with --expect-proxy, or on any mainnet build (NEXT_PUBLIC_CHAIN_ID=1), a build that is not in
 *     proxy mode. Every build carries the quoted "/api/rpc" once, as the shared constant; a
 *     proxy-mode build carries it a second time, where Next inlines NEXT_PUBLIC_RPC_URL.
 * It never prints a configured value, only labels and file names.
 *
 * Positive control (6 November 2026): a Sepolia build with NEXT_PUBLIC_RPC_URL set to the sentinel
 * URL (direct mode, still allowed on Sepolia) fails this scan on the sentinel in .next/static and on
 * the proxy-mode count.
 *
 * CHECK_BUNDLE_NEXT_DIR points it at another build directory (tests only).
 */
import fs from "node:fs";
import {createRequire} from "node:module";
import path from "node:path";
import {fileURLToPath} from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// The same .env* files the build read, so a value set only there is compared too (never printed).
createRequire(path.join(root, "package.json"))("@next/env").loadEnvConfig(root, false, {info: () => undefined, error: () => undefined});
const nextDir = process.env.CHECK_BUNDLE_NEXT_DIR ? path.resolve(process.env.CHECK_BUNDLE_NEXT_DIR) : path.join(root, ".next");
const staticDir = path.join(nextDir, "static");
const expectProxy = process.argv.includes("--expect-proxy") || process.env.NEXT_PUBLIC_CHAIN_ID === "1";

/** Literal needles, searched in the whole build output. Labels only are ever printed. */
const literals = [
  {label: "sentinel key text", needle: "SENTINELKEY", caseInsensitive: true},
  {label: "sentinel host", needle: "sentinel-upstream.invalid", caseInsensitive: true},
  {label: "an Alchemy keyed path", needle: "alchemy.com/v2/", caseInsensitive: true},
  {label: "an Alchemy v3 keyed path", needle: "alchemy.com/v3/", caseInsensitive: true},
];
// Only QuickNode encodes a tenant identifier in the leftmost subdomain; Alchemy, Infura, and
// Helius use public network slugs (`eth-mainnet`, `base-mainnet`, `solana-mainnet`, etc.) as
// subdomains while placing credentials in the URL path or query string (checked below).
const SUBDOMAIN_KEY_SUFFIXES = [".quiknode.pro", ".quicknode.com"];
const PUBLIC_NETWORK_SLUGS = new Set([
  "eth-mainnet",
  "ethereum-mainnet",
  "base-mainnet",
  "bnb-mainnet",
  "solana-mainnet",
  "mainnet-beta",
  "eth-sepolia",
  "base-sepolia",
  "bnb-testnet",
  "solana-devnet",
  "mainnet",
  "devnet",
  "sepolia",
]);
for (const envName of [
  "NEXT_PUBLIC_RPC_URL",
  "RPC_PROXY_UPSTREAM_URL",
  "ETHEREUM_ARCHIVE_RPC_URL",
  "BASE_RPC_URL",
  "BASE_ETHEREUM_RPC_URL",
  "BSC_BUY_ETHEREUM_RPC_URL",
  "BSC_BUY_BSC_RPC_URL",
  "SOLANA_RPC_URL",
  "NEXT_PUBLIC_SOLANA_RPC_URL",
]) {
  const configured = process.env[envName]?.trim();
  if (!configured || configured.startsWith("/")) continue;
  const whole = {label: `this build's ${envName} (value not printed)`, needle: configured, caseInsensitive: true};
  try {
    const parsed = new URL(configured);
    const secrets = [];
    const seen = new Set();
    const pushSecret = (label, needle, caseInsensitive = false) => {
      if (!needle || seen.has(needle)) return;
      seen.add(needle);
      secrets.push({label, needle, caseInsensitive});
    };
    const hostLower = parsed.hostname.toLowerCase();
    for (const suffix of SUBDOMAIN_KEY_SUFFIXES) {
      if (hostLower.endsWith(suffix)) {
        const sub = hostLower.slice(0, -suffix.length).split(".")[0];
        if (sub && sub.length >= 12 && !PUBLIC_NETWORK_SLUGS.has(sub)) {
          pushSecret(`a subdomain token of ${envName} (value not printed)`, sub, true);
        }
      }
    }
    for (const segment of parsed.pathname.split("/")) {
      if (segment.length >= 12 && !PUBLIC_NETWORK_SLUGS.has(segment.toLowerCase())) {
        pushSecret(`a key-length path segment of ${envName} (value not printed)`, segment, true);
      }
    }
    for (const value of parsed.searchParams.values()) {
      if (value.length >= 12) {
        pushSecret(`a key-length query value of ${envName} (value not printed)`, value, true);
      }
    }
    if (parsed.search.length > 1) {
      for (const pair of parsed.search.slice(1).split("&")) {
        const eq = pair.indexOf("=");
        const rawVal = eq >= 0 ? pair.slice(eq + 1) : pair;
        if (rawVal.length >= 12) {
          pushSecret(`a raw query value of ${envName} (value not printed)`, rawVal, true);
        }
      }
    }
    if (parsed.username.length >= 8) {
      pushSecret(`the URL username of ${envName} (value not printed)`, parsed.username);
    }
    if (parsed.password.length >= 8) {
      pushSecret(`the URL password of ${envName} (value not printed)`, parsed.password);
    }
    // A URL with nothing key-shaped in it (a keyless public endpoint) carries no secret, and may well
    // already be in the bundle: viem ships its chains' public RPC URLs. Only a URL that could hold a
    // key is searched for whole; its key-shaped parts are always searched.
    if (secrets.length > 0) literals.push(whole, ...secrets);
  } catch {
    // Not a URL: search for the whole value.
    literals.push(whole);
  }
}

for (const secretEnv of [
  "BLOB_READ_WRITE_TOKEN",
  "CURATOR_INTEREST_KEY_SECRET",
  "CRON_SECRET",
]) {
  const secretVal = process.env[secretEnv]?.trim();
  if (secretVal && secretVal.length >= 12) {
    literals.push({label: `this build's ${secretEnv} (value not printed)`, needle: secretVal});
  }
}

/** Keyed URLs of common RPC providers, searched in what the browser can fetch (static + server HTML/RSC/body/JSON). */
export const KEYED_PROVIDER_URLS = [
  {label: "an Alchemy key", pattern: /alchemy\.com\/v[23]\/[A-Za-z0-9_-]{16,}/i},
  {label: "an Infura key", pattern: /infura\.io\/(?:ws\/)?v3\/[0-9a-fA-F]{32}/i},
  {label: "a QuickNode token", pattern: /(?:quiknode\.pro|quicknode\.com)\/[A-Za-z0-9_-]{20,}/i},
  {label: "a Helius or other api-key query", pattern: /[?&]api[-_]?key=[A-Za-z0-9_-]{16,}/i},
  {label: "an Ankr key", pattern: /rpc\.ankr\.com\/[a-z0-9_-]+\/[0-9a-fA-F]{32,}/i},
  {label: "a Chainstack key", pattern: /p2pify\.com\/[0-9a-fA-F]{32}/i},
  {label: "a GetBlock key", pattern: /getblock\.io\/[0-9a-fA-F-]{20,}/i},
  {label: "a Blast key", pattern: /blastapi\.io\/[0-9a-fA-F-]{36}/i},
  {label: "a NodeReal key", pattern: /nodereal\.io\/v1\/[0-9a-fA-F]{32}/i},
  {label: "a dRPC key", pattern: /[?&]dkey=[A-Za-z0-9_-]{16,}/i},
  {label: "a Triton token", pattern: /rpcpool\.com\/[A-Za-z0-9-]{16,}/i},
  {label: "a Syndica key", pattern: /syndica\.io\/api-key\/[A-Za-z0-9_-]{16,}/i},
  {label: "a Tenderly key", pattern: /gateway\.tenderly\.co\/(?!public\/)[A-Za-z0-9_-]{16,}/i},
];

function decodeEscapedText(raw) {
  // CRV-FC2-11: iteratively unwrap RSC double-escapes (`\\/`, `\\u002f`, `\\u003d`),
  // arbitrary ASCII JS `\u00XX`/`\xXX` escapes, HTML entities, and URL `%XX` percent-encoding.
  let out = raw;
  for (let pass = 0; pass < 4; pass += 1) {
    const prev = out;
    if (out.includes("\\")) {
      out = out
        .replace(/\\\\(?=[/uUxX\\])/g, "\\")
        .replace(/\\\//g, "/")
        .replace(/\\u00([2-7][0-9a-fA-F])/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
        .replace(/\\x([2-7][0-9a-fA-F])/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
    }
    if (out.includes("&")) {
      // CRV-FC4-08: Decode full decimal/hex numeric HTML character references (printable ASCII)
      // alongside named entities so any numeric entity encoding of a secret or URL is unwrapped.
      out = out
        .replace(/&amp;/gi, "&")
        .replace(/&sol;/gi, "/")
        .replace(/&equals;/gi, "=")
        .replace(/&quest;/gi, "?")
        .replace(/&#0*(\d{1,3});/g, (match, dec) => {
          const cp = Number.parseInt(dec, 10);
          return cp >= 0x20 && cp <= 0x7e ? String.fromCharCode(cp) : match;
        })
        .replace(/&#x0*([0-9a-fA-F]{1,2});/gi, (match, hex) => {
          const cp = Number.parseInt(hex, 16);
          return cp >= 0x20 && cp <= 0x7e ? String.fromCharCode(cp) : match;
        });
    }
    if (out.includes("%")) {
      out = out.replace(/%([2-7][0-9a-fA-F])/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
    }
    if (out === prev) break;
  }
  return out;
}

function walk(directory, skip = () => false) {
  const files = [];
  for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
    const full = path.join(directory, entry.name);
    if (skip(full)) continue;
    if (entry.isDirectory()) files.push(...walk(full, skip));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

function scan(files, {keyedUrls}) {
  const hits = [];
  let bytes = 0;
  let proxyMentions = 0;
  // Precompute raw + decoded forms of every configured literal needle so verbatim `%XX`
  // secrets AND escaped/percent-encoded leaks both match in either direction (CRV-FC3-01).
  const preparedLiterals = literals.map((entry) => {
    const decodedNeedle = decodeEscapedText(entry.needle);
    const variants = decodedNeedle !== entry.needle ? [entry.needle, decodedNeedle] : [entry.needle];
    return {
      label: entry.label,
      caseInsensitive: Boolean(entry.caseInsensitive),
      variants,
      variantsLower: variants.map((v) => v.toLowerCase()),
    };
  });
  for (const file of files) {
    const content = fs.readFileSync(file);
    bytes += content.length;
    // CRV-FC4-08: Scan BOTH UTF-8 and Latin-1 decodings (raw + entity/escape/percent decoded) so
    // non-ASCII UTF-8 secrets and raw byte patterns are both caught without mangling.
    const rawUtf8 = content.toString("utf8");
    const rawLatin1 = content.toString("latin1");
    const decodedUtf8 = decodeEscapedText(rawUtf8);
    const decodedLatin1 = rawLatin1 === rawUtf8 ? decodedUtf8 : decodeEscapedText(rawLatin1);
    const haystacks = rawLatin1 === rawUtf8
      ? [rawUtf8, decodedUtf8]
      : [rawUtf8, decodedUtf8, rawLatin1, decodedLatin1];
    const haystacksLower = haystacks.map((h) => h.toLowerCase());
    for (const entry of preparedLiterals) {
      const matched = entry.caseInsensitive
        ? entry.variantsLower.some((n) => haystacksLower.some((h) => h.includes(n)))
        : entry.variants.some((n) => haystacks.some((h) => h.includes(n)));
      if (matched) hits.push({file: path.relative(nextDir, file), label: entry.label});
    }
    if (keyedUrls) {
      for (const {label, pattern} of KEYED_PROVIDER_URLS) {
        if (haystacks.some((h) => pattern.test(h))) {
          hits.push({file: path.relative(nextDir, file), label});
        }
      }
    }
    if (/\.m?js$/.test(file)) proxyMentions += rawUtf8.split('"/api/rpc"').length - 1;
  }
  return {hits, bytes, proxyMentions};
}

if (!fs.existsSync(staticDir)) {
  console.error("check-bundle-rpc-secrets: .next/static does not exist; run a production build first.");
  process.exit(1);
}
const staticFiles = walk(staticDir);
const staticScripts = staticFiles.filter((file) => /\.m?js$/.test(file));
if (staticScripts.length === 0) {
  console.error("check-bundle-rpc-secrets: .next/static holds no scripts; refusing to pass an empty scan.");
  process.exit(1);
}
const browser = scan(staticFiles, {keyedUrls: true});
const serverAppDir = path.join(nextDir, "server", "app");
const isBrowserServerPayload = (full) =>
  full.startsWith(serverAppDir + path.sep) && /\.(?:html|rsc|body|json)$/i.test(full);
const nonStaticFiles = walk(nextDir, (full) => full === staticDir || full === path.join(nextDir, "cache"));
const browserServedPayloads = nonStaticFiles.filter(isBrowserServerPayload);
const serverInternalFiles = nonStaticFiles.filter((full) => !isBrowserServerPayload(full));
const renderedBrowser = scan(browserServedPayloads, {keyedUrls: true});
const server = scan(serverInternalFiles, {keyedUrls: false});

console.log(
  `check-bundle-rpc-secrets: .next/static: ${staticFiles.length} files (${staticScripts.length} scripts), ` +
    `${browser.bytes} bytes; .next/server/app HTML/RSC: ${browserServedPayloads.length} files (${renderedBrowser.bytes} bytes); ` +
    `needles: ${literals.map((needle) => needle.label).join("; ")}; ` +
    `${KEYED_PROVIDER_URLS.length} keyed-provider URL patterns.`,
);
console.log(`check-bundle-rpc-secrets: .next/static matches: ${browser.hits.length}; rendered HTML/RSC matches: ${renderedBrowser.hits.length}.`);
console.log(`check-bundle-rpc-secrets: rest of .next (cache excluded): ${server.bytes} bytes, matches: ${server.hits.length}.`);
console.log(
  `check-bundle-rpc-secrets: quoted "/api/rpc" in browser scripts: ${browser.proxyMentions} ` +
    "(1 is the shared constant; 2 or more means NEXT_PUBLIC_RPC_URL is the proxy).",
);

let failed = false;
for (const hit of [...browser.hits, ...renderedBrowser.hits, ...server.hits]) {
  console.error(`check-bundle-rpc-secrets: FOUND ${hit.label} in ${hit.file}`);
  failed = true;
}
if (expectProxy && browser.proxyMentions < 2) {
  console.error("check-bundle-rpc-secrets: NEXT_PUBLIC_RPC_URL was not inlined as /api/rpc; this build was not in proxy mode.");
  failed = true;
}
if (failed) process.exit(1);
console.log("check-bundle-rpc-secrets: PASS");
