#!/usr/bin/env node
/**
 * Checks that a production build ships no configured RPC provider key to the browser. It is a check
 * against an accident, with stated limits (see "Threat model" and "Known limits" below), not a proof.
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
 *   - with --expect-proxy, or on any mainnet build (NEXT_PUBLIC_CHAIN_ID=1): a NEXT_PUBLIC_RPC_URL
 *     in this process's environment that is set to anything but /api/rpc, or a build with no quoted
 *     "/api/rpc" in its browser scripts at all. See "Proxy mode" below for what this does not show.
 * It never prints a configured value, only labels and file names.
 *
 * Proxy mode (corrected 6 December 2026). Until this date the check was a count: fewer than two
 * quoted "/api/rpc" in the browser scripts meant "not in proxy mode". Every build carries that
 * literal at least twice as shared constants, so a direct-mode build passed and the check could not
 * fail. It now reads the variable itself. `npm run build` runs this script in the build's own
 * environment, so there the answer is exact, and scripts/bundle-scan-positive-control.mjs requires
 * this check to fail on a direct-mode build. Run as a separate step with a different environment (as
 * CI's "No RPC key in the browser bundle" step is), it can only see whether the literal is present.
 * The guard that stops a production build that is not in proxy mode is next.config.ts
 * (evaluateRpcProxyBuild), not this script. The count is still printed, for information.
 *
 * Positive control (6 November 2026): a Sepolia build with NEXT_PUBLIC_RPC_URL set to the sentinel
 * URL (direct mode, still allowed on Sepolia) fails this scan on the sentinel in .next/static and on
 * the proxy-mode count. That was one manual run against an earlier version of this script. Since
 * 6 December 2026 scripts/bundle-scan-positive-control.mjs repeats it in CI on every run: it builds
 * with three NEXT_PUBLIC_ variables set to keyed sentinel URLs and with a server-only URL that a
 * temporary page renders, and requires this scan to fail on each. It is one end-to-end check that
 * the scan catches what a real build writes. It is not a test of every rule: the rules have their
 * own tests in src/lib/bundleScan.test.ts.
 *
 * CHECK_BUNDLE_NEXT_DIR points it at another build directory (tests only).
 *
 * Threat model (stated 6 December 2026). This is a check against an ACCIDENT: a configured RPC URL
 * or key reaching the build output because a NEXT_PUBLIC_ variable was set to a keyed URL, or a
 * server-only value was read somewhere Next.js inlines or prerenders. The value is then written by
 * the build tools themselves (SWC, the bundler, React server rendering) in the forms they emit:
 * verbatim, as a JS or JSON string literal, entity-escaped in HTML, or percent-encoded. The positive
 * control above shows the scan catching a real build's own inlining of a sentinel.
 *
 * It is NOT a defense against a person who deliberately hides a key in source: split across strings
 * or CDATA sections, base64, character codes, unusual escapes or text encodings. No scan of build
 * output can be complete against that, and this one does not try. Such a change is a matter for code
 * review, and the key's protections are that it is server-only, used only through the /api/rpc proxy,
 * and can be rotated. The decoders below already go further than build tools emit. That depth is kept
 * as it is and is frozen: a finding that needs a hand-written encoding to reach is outside this model
 * (Corrovera CRV-FC10-05 and CRV-FC10-06) and adds no decoder here.
 *
 * Known limits inside the model (stated 6 December 2026, from the review of the Fix-Check #10
 * response):
 *   - Key-shaped means a path segment or query value of 12 characters or more, a URL username or
 *     password of 8 or more, or a QuickNode subdomain token of 12 or more. Those parts are searched
 *     for on their own. A shorter key, or a key in another provider's subdomain, is not: for a
 *     server-only variable it is caught only as part of the whole URL (searched for unless the URL
 *     is a known public endpoint, see KNOWN_PUBLIC_RPC_URLS), and for a NEXT_PUBLIC_ variable, whose
 *     URL is meant to be in the bundle, it is not caught at all.
 *   - A value cut across two <script> tags in prerendered HTML is matched in that page's .rsc
 *     sibling, not in the HTML file.
 *   - Only the variables listed below are compared. A new RPC variable must be added to the list.
 *   - A URL is searched for as configured and as `new URL(value).toString()` writes it (default
 *     port dropped, "/" added before "?"), because server helpers pass it through that. Any other
 *     rewriting of a URL with nothing key-shaped in it is not followed.
 *   - A value that is a site path (it starts with a single "/") is never compared: it is the proxy
 *     path, not a provider URL.
 *   - The three non-RPC secrets (BLOB_READ_WRITE_TOKEN, CURATOR_INTEREST_KEY_SECRET, CRON_SECRET)
 *     are compared only when they are 12 characters or longer. A shorter value would match ordinary
 *     text.
 *   - Build output only. A server-only value that a route renders per request is in no file here.
 */
import fs from "node:fs";
import {createRequire} from "node:module";
import path from "node:path";
import {fileURLToPath} from "node:url";
import * as viemChains from "viem/chains";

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
const normalizeUrl = (value) => value.trim().toLowerCase().replace(/\/+$/, "");
/**
 * Public RPC endpoints that a healthy build already contains, so finding one in the output says
 * nothing about a configured value: every chain's RPC URLs in viem, Solana's public clusters (the
 * table in @solana/web3.js) and WalletConnect's public RPC. A server-only variable set to one of
 * these is not searched for whole. Anything else a server-only variable holds is.
 */
const KNOWN_PUBLIC_RPC_URLS = new Set(
  [
    "https://api.mainnet-beta.solana.com",
    "https://api.devnet.solana.com",
    "https://api.testnet.solana.com",
    "http://api.mainnet-beta.solana.com",
    "http://api.devnet.solana.com",
    "http://api.testnet.solana.com",
    "https://rpc.walletconnect.org",
    "https://rpc.walletconnect.org/v1",
    "https://rpc.walletconnect.org/v1/json-rpc",
  ].map(normalizeUrl),
);
for (const chain of Object.values(viemChains)) {
  if (!chain || typeof chain !== "object" || !chain.rpcUrls) continue;
  for (const group of Object.values(chain.rpcUrls)) {
    for (const url of [...(group?.http ?? []), ...(group?.webSocket ?? [])]) {
      if (typeof url === "string") KNOWN_PUBLIC_RPC_URLS.add(normalizeUrl(url));
    }
  }
}
for (const envName of [
  "NEXT_PUBLIC_RPC_URL",
  "RPC_PROXY_UPSTREAM_URL",
  "RPC_PROXY_FALLBACK_URL",
  "ETHEREUM_ARCHIVE_RPC_URL",
  "BASE_RPC_URL",
  "BASE_ETHEREUM_RPC_URL",
  "BSC_BUY_ETHEREUM_RPC_URL",
  "BSC_BUY_BSC_RPC_URL",
  "SOLANA_RPC_URL",
  "NEXT_PUBLIC_SOLANA_RPC_URL",
  // Read by src/lib/bscWalletNetworkSetup.ts. Next inlines it whatever that code then does with it.
  "NEXT_PUBLIC_BSC_TESTNET_WALLET_RPC_URL",
]) {
  const configured = process.env[envName]?.trim();
  // A site path ("/api/rpc") is the proxy, not a provider URL. "//host/..." is a URL without its
  // scheme, and is compared like any other value.
  if (!configured || (configured.startsWith("/") && !configured.startsWith("//"))) continue;
  const whole = {label: `this build's ${envName} (value not printed)`, needle: configured, caseInsensitive: true};
  try {
    const parsed = new URL(configured);
    // The same URL as `new URL(value).toString()` writes it. Server helpers pass a configured URL
    // through that, so the text that reaches the output can differ from the configured text.
    const wholeForms = parsed.href === configured
      ? [whole]
      : [whole, {label: `this build's ${envName} as URL.toString() writes it (value not printed)`, needle: parsed.href, caseInsensitive: true}];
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
    // A URL with something key-shaped in it is searched for whole, and its key-shaped parts are
    // searched on their own.
    //
    // A URL with nothing key-shaped in it may still hold a secret this script cannot recognise: a key
    // shorter than 12 characters, or one in the subdomain of a provider other than QuickNode. For a
    // server-only variable such a URL is searched for whole too, because a server-only value has no
    // business anywhere in the output. The exception is a known public endpoint, which a healthy
    // build already contains (viem ships its chains' public RPC URLs).
    //
    // A NEXT_PUBLIC_ variable is meant to be in the bundle, so its URL is a finding only when it
    // carries something key-shaped.
    if (secrets.length > 0) literals.push(...wholeForms, ...secrets);
    else if (!envName.startsWith("NEXT_PUBLIC_") && !KNOWN_PUBLIC_RPC_URLS.has(normalizeUrl(configured))) literals.push(...wholeForms);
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

const HTML5_NAMED_ENTITIES = {
  amp: "&",
  sol: "/",
  equals: "=",
  quest: "?",
  period: ".",
  colon: ":",
  lowbar: "_",
  underbar: "_",
  hyphen: "-",
  dash: "-",
  percnt: "%",
  bsol: "\\",
  num: "#",
  plus: "+",
  apos: "'",
  quot: '"',
  lt: "<",
  gt: ">",
  tilde: "~",
  tab: "\t",
  newline: "\n",
};

function isDecodableCodePoint(cp) {
  // CRV-FC8-06 / CRV-FC9-05: Include ASCII tab (0x09), LF (0x0A), FF (0x0C), and CR (0x0D) because
  // WHATWG URL parsing strips tab/CR/LF and CSS Syntax L3 treats `\<LF>` / `\<CR>` / `\<FF>` as
  // string line continuations and hex escape terminators.
  return (
    Number.isSafeInteger(cp) &&
    (cp === 0x09 ||
      cp === 0x0a ||
      cp === 0x0c ||
      cp === 0x0d ||
      (cp >= 0x20 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)))
  );
}

function decodeHtmlEntities(input, textMode = false) {
  if (!input.includes("&")) return input;
  const legacyRe = textMode ? /&(amp|quot|lt|gt)(?!;)/gi : /&(amp|quot|lt|gt)(?![A-Za-z0-9=;])/gi;
  return input
    .replace(
      /&(amp|sol|equals|quest|period|colon|lowbar|underbar|hyphen|dash|percnt|bsol|num|plus|apos|quot|lt|gt|tilde|tab|newline);/gi,
      (match, name) => {
        return HTML5_NAMED_ENTITIES[name.toLowerCase()] ?? match;
      },
    )
    // CRV-FC8-06 / CRV-FC9-05(d): HTML5 legacy semicolon-free named references in both attribute
    // state (`(?![A-Za-z0-9=;])`) and data/text-node state (`&amp=`, `&ampX`).
    .replace(legacyRe, (match, name) => {
      return HTML5_NAMED_ENTITIES[name.toLowerCase()] ?? match;
    })
    .replace(/&#0*([0-9]{1,7});?/g, (match, dec) => {
      const cp = Number.parseInt(dec, 10);
      return isDecodableCodePoint(cp) ? String.fromCodePoint(cp) : match;
    })
    .replace(/&#x0*([0-9a-fA-F]{1,6});?/gi, (match, hex) => {
      const cp = Number.parseInt(hex, 16);
      return isDecodableCodePoint(cp) ? String.fromCodePoint(cp) : match;
    });
}

/**
 * CRV-FC9-04(b): Single-pass linear O(N) XML 1.0 tokenizer (immune to ReDoS and delimiter
 * desynchronization) that handles `<![CDATA[...]]>` (keeping inner text verbatim, ignoring any
 * `<!--` or `<?` inside CDATA), XML/HTML comments `<!--...-->` (dropping everything inside,
 * ignoring any `<![CDATA[` or `<?` inside comments), and XML processing instructions `<?...?>`.
 * Caches cursors across iterations so missing tokens never rescan to EOF (strictly O(N)), and on
 * an unclosed delimiter emits only the open token literally and disables that kind so subsequent
 * `<![CDATA[...]]>` blocks in HTML5 attributes/inline SVG are still unwrapped.
 */
function stripXmlMarkupLinear(input) {
  let cdataIdx = input.indexOf("<![CDATA[");
  let commentIdx = input.indexOf("<!--");
  let piIdx = input.indexOf("<?");
  if (cdataIdx === -1 && commentIdx === -1 && piIdx === -1) return input;
  let out = "";
  let pos = 0;
  const len = input.length;
  while (pos < len) {
    if (cdataIdx !== -1 && cdataIdx < pos) cdataIdx = input.indexOf("<![CDATA[", pos);
    if (commentIdx !== -1 && commentIdx < pos) commentIdx = input.indexOf("<!--", pos);
    if (piIdx !== -1 && piIdx < pos) piIdx = input.indexOf("<?", pos);
    let nextIdx = -1;
    let kind = 0;
    if (cdataIdx !== -1) {
      nextIdx = cdataIdx;
      kind = 1;
    }
    if (commentIdx !== -1 && (nextIdx === -1 || commentIdx < nextIdx)) {
      nextIdx = commentIdx;
      kind = 2;
    }
    if (piIdx !== -1 && (nextIdx === -1 || piIdx < nextIdx)) {
      nextIdx = piIdx;
      kind = 3;
    }
    if (nextIdx === -1) {
      out += input.slice(pos);
      break;
    }
    out += input.slice(pos, nextIdx);
    if (kind === 1) {
      const start = nextIdx + 9;
      const end = input.indexOf("]]>", start);
      if (end === -1) {
        out += "<![CDATA[";
        pos = start;
        cdataIdx = -1;
      } else {
        out += input.slice(start, end);
        pos = end + 3;
      }
    } else if (kind === 2) {
      const start = nextIdx + 4;
      const end = input.indexOf("-->", start);
      if (end === -1) {
        out += "<!--";
        pos = start;
        commentIdx = -1;
      } else {
        pos = end + 3;
      }
    } else {
      const start = nextIdx + 2;
      const end = input.indexOf("?>", start);
      if (end === -1) {
        out += "<?";
        pos = start;
        piIdx = -1;
      } else {
        pos = end + 2;
      }
    }
  }
  return out;
}

function decodePercentFallback(seq) {
  // Linear O(N) UTF-8 decoder for mixed invalid/valid %XX runs (e.g. `%ff%c3%a9%2f`)
  // so a lone invalid byte never blocks decoding of adjacent multi-byte UTF-8 or ASCII escapes.
  const bytes = [];
  for (let i = 0; i < seq.length; i += 3) {
    bytes.push(Number.parseInt(seq.slice(i + 1, i + 3), 16));
  }
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i];
    if (b0 >= 0x20 && b0 <= 0x7f) {
      out += String.fromCharCode(b0);
      i += 1;
    } else if (b0 >= 0xc2 && b0 <= 0xdf && i + 1 < bytes.length) {
      const b1 = bytes[i + 1];
      if ((b1 & 0xc0) === 0x80) {
        const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
        if (isDecodableCodePoint(cp)) {
          out += String.fromCodePoint(cp);
          i += 2;
          continue;
        }
      }
      out += seq.slice(i * 3, i * 3 + 3);
      i += 1;
    } else if (b0 >= 0xe0 && b0 <= 0xef && i + 2 < bytes.length) {
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      if ((b1 & 0xc0) === 0x80 && (b2 & 0xc0) === 0x80) {
        const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
        if (cp >= 0x800 && isDecodableCodePoint(cp)) {
          out += String.fromCodePoint(cp);
          i += 3;
          continue;
        }
      }
      out += seq.slice(i * 3, i * 3 + 3);
      i += 1;
    } else if (b0 >= 0xf0 && b0 <= 0xf4 && i + 3 < bytes.length) {
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      if ((b1 & 0xc0) === 0x80 && (b2 & 0xc0) === 0x80 && (b3 & 0xc0) === 0x80) {
        const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
        if (cp >= 0x10000 && isDecodableCodePoint(cp)) {
          out += String.fromCodePoint(cp);
          i += 4;
          continue;
        }
      }
      out += seq.slice(i * 3, i * 3 + 3);
      i += 1;
    } else {
      out += seq.slice(i * 3, i * 3 + 3);
      i += 1;
    }
  }
  return out;
}

function decodePercentEscapes(input) {
  if (!input.includes("%")) return input;
  return input.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return decodePercentFallback(seq);
    }
  });
}

const JS_SINGLE_ESCAPES = {
  "/": "/",
  '"': '"',
  "'": "'",
  "\\": "\\",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

/**
 * CRV-FC8-05: Single left-to-right JSON string unescaper so `\\n` (CSS identity `\n` -> `'n'`)
 * and `\\\n` (JSON `\\` + `\n` -> CSS `\<LF>` line continuation) are NEVER mangled by sequential
 * `.replace()` passes.
 */
function unescapeJsonOnce(str) {
  if (!str.includes("\\")) return str;
  return str.replace(
    /\\(["\\/bfnrt]|u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][cdefCDEF][0-9a-fA-F]{2})|u([0-9a-fA-F]{4}))/g,
    (match, esc, hi, lo, u4) => {
      if (hi !== undefined && lo !== undefined) {
        const cp = 0x10000 + ((Number.parseInt(hi, 16) - 0xd800) << 10) + (Number.parseInt(lo, 16) - 0xdc00);
        return String.fromCodePoint(cp);
      }
      if (u4 !== undefined) {
        const cp = Number.parseInt(u4, 16);
        return isDecodableCodePoint(cp) ? String.fromCodePoint(cp) : match;
      }
      return JS_SINGLE_ESCAPES[esc] ?? match;
    },
  );
}

/**
 * CRV-FC8-06: Single left-to-right JS/JSON escape pass handling JS string line continuations
 * (`\<LF>`, `\<CRLF>`, `\<CR>`, `\<U+2028>`, `\<U+2029>`), ES6 `\u{...}`, UTF-16 surrogate pairs,
 * BMP `\uXXXX`, `\xXX`, and single-char escapes (`\\`, `\/`, `\"`, `\'`, `\n`, `\r`, `\t`, etc.).
 */
function unescapeJsJsonOnce(str) {
  if (!str.includes("\\")) return str;
  return str.replace(
    /\\(?:(\r\n|[\r\n\u2028\u2029])|u\{0*([0-9a-fA-F]{1,6})\}|u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][cdefCDEF][0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\\/"'bfnrtv]))/g,
    (match, lineCont, uBrace, hi, lo, u4, x2, single) => {
      if (lineCont !== undefined) return "";
      if (uBrace !== undefined) {
        const cp = Number.parseInt(uBrace, 16);
        return isDecodableCodePoint(cp) ? String.fromCodePoint(cp) : match;
      }
      if (hi !== undefined && lo !== undefined) {
        const cp = 0x10000 + ((Number.parseInt(hi, 16) - 0xd800) << 10) + (Number.parseInt(lo, 16) - 0xdc00);
        return String.fromCodePoint(cp);
      }
      if (u4 !== undefined) {
        const cp = Number.parseInt(u4, 16);
        return isDecodableCodePoint(cp) ? String.fromCodePoint(cp) : match;
      }
      if (x2 !== undefined) {
        const cp = Number.parseInt(x2, 16);
        return cp === 0x09 || cp === 0x0a || cp === 0x0c || cp === 0x0d || (cp >= 0x20 && cp <= 0xff)
          ? String.fromCharCode(cp)
          : match;
      }
      if (single !== undefined) return JS_SINGLE_ESCAPES[single] ?? match;
      return match;
    },
  );
}

/**
 * CRV-FC9-05(b): Single left-to-right ECMA-262 JS string literal decoder covering strict-mode
 * `NonEscapeCharacter` identity escapes (`\c`, `\e`, `\d`, `\F`, etc.) and optional non-strict
 * `<script>` legacy octal (`\57`, `\057`, `\134`, `\014`) + `NonOctalDecimalEscapeSequence`
 * (`\8`, `\9`) escapes so JS string escapes are never mangled by CSS hex decoding.
 */
function unescapeJsStringLiteralOnce(str, allowOctal = false) {
  if (!str.includes("\\")) return str;
  const re = allowOctal
    ? /\\(?:(\r\n|[\r\n\u2028\u2029])|u\{0*([0-9a-fA-F]{1,6})\}|u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][cdefCDEF][0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([0-3][0-7]{0,2}|[4-7][0-7]?)|([\\/"'bfnrtv])|([^0-7xu\\/"'bfnrtv\r\n\u2028\u2029]))/g
    : /\\(?:(\r\n|[\r\n\u2028\u2029])|u\{0*([0-9a-fA-F]{1,6})\}|u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][cdefCDEF][0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\\/"'bfnrtv])|([^0-9xu\\/"'bfnrtv\r\n\u2028\u2029]))/g;
  return str.replace(re, (...args) => {
    const match = args[0];
    const lineCont = args[1];
    const uBrace = args[2];
    const hi = args[3];
    const lo = args[4];
    const u4 = args[5];
    const x2 = args[6];
    const oct = allowOctal ? args[7] : undefined;
    const single = allowOctal ? args[8] : args[7];
    const nonEsc = allowOctal ? args[9] : args[8];
    if (lineCont !== undefined) return "";
    if (uBrace !== undefined) {
      const cp = Number.parseInt(uBrace, 16);
      return isDecodableCodePoint(cp) ? String.fromCodePoint(cp) : match;
    }
    if (hi !== undefined && lo !== undefined) {
      const cp = 0x10000 + ((Number.parseInt(hi, 16) - 0xd800) << 10) + (Number.parseInt(lo, 16) - 0xdc00);
      return String.fromCodePoint(cp);
    }
    if (u4 !== undefined) {
      const cp = Number.parseInt(u4, 16);
      return isDecodableCodePoint(cp) ? String.fromCodePoint(cp) : match;
    }
    if (x2 !== undefined) {
      const cp = Number.parseInt(x2, 16);
      return cp === 0x09 || cp === 0x0a || cp === 0x0c || cp === 0x0d || (cp >= 0x20 && cp <= 0xff)
        ? String.fromCharCode(cp)
        : match;
    }
    if (oct !== undefined) {
      const cp = Number.parseInt(oct, 8);
      return isDecodableCodePoint(cp) ? String.fromCharCode(cp) : match;
    }
    if (single !== undefined) return JS_SINGLE_ESCAPES[single] ?? match;
    if (nonEsc !== undefined) return nonEsc;
    return match;
  });
}

function decodeJsStringHaystack(raw, allowOctal = false) {
  let out = raw;
  for (let pass = 0; pass < 4; pass += 1) {
    const prev = out;
    if (out.includes("\\")) out = unescapeJsStringLiteralOnce(out, allowOctal);
    out = decodeHtmlEntities(out);
    out = decodePercentEscapes(out);
    if (out === prev) break;
  }
  return out;
}

/**
 * CRV-FC9-09(a): Decode BOM-marked UTF-16LE/UTF-16BE and UTF-32LE/UTF-32BE artifacts (e.g. SVG or
 * XHTML documents serialized with a Unicode BOM) so UTF-8/Latin-1 decoding never misses them.
 */
function decodeBomEncodedText(buf) {
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xfe && buf[2] === 0x00 && buf[3] === 0x00) {
    let out = "";
    for (let i = 4; i + 3 < buf.length; i += 4) {
      const cp = buf.readUInt32LE(i);
      if (isDecodableCodePoint(cp)) out += String.fromCodePoint(cp);
    }
    return out;
  }
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0xfe && buf[3] === 0xff) {
    let out = "";
    for (let i = 4; i + 3 < buf.length; i += 4) {
      const cp = buf.readUInt32BE(i);
      if (isDecodableCodePoint(cp)) out += String.fromCodePoint(cp);
    }
    return out;
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    const slice = buf.subarray(2);
    const evenLen = slice.length - (slice.length & 1);
    return slice.subarray(0, evenLen).toString("utf16le");
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const slice = buf.subarray(2);
    const evenLen = slice.length - (slice.length & 1);
    const swapped = Buffer.allocUnsafe(evenLen);
    for (let i = 0; i < evenLen; i += 2) {
      swapped[i] = slice[i + 1];
      swapped[i + 1] = slice[i];
    }
    return swapped.toString("utf16le");
  }
  return null;
}

/**
 * CRV-FC6-08 / CRV-FC7-02 / CRV-FC8-05: Single left-to-right CSS Syntax Level 3 section 4.3.7
 * decoder pass (preserves single-pass `\\` / `\5c ` -> `\` before a second pass can over-decode
 * `\v` or `\012345` in WHATWG `\`-as-`/` URLs).
 */
function decodeCssTextOnce(raw) {
  let out = raw;
  if (out.includes("\\")) {
    out = out.replace(
      /\\(?:(\r\n|[\r\n\f])|([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|([^\r\n\f]))/g,
      (match, nl, hex, lit) => {
        if (nl !== undefined) return "";
        if (hex !== undefined) {
          const cp = Number.parseInt(hex, 16);
          return isDecodableCodePoint(cp) ? String.fromCodePoint(cp) : match;
        }
        return lit;
      },
    );
  }
  return decodePercentEscapes(out);
}

function decodeCssText(raw) {
  let out = raw;
  for (let pass = 0; pass < 4; pass += 1) {
    const prev = out;
    out = decodeCssTextOnce(out);
    if (out === prev) break;
  }
  return out;
}

/**
 * Linear O(N) HTML5 `<style>...</style>` rawtext extractor (immune to O(N^2) backtracking on
 * repeated unclosed `<style ` tokens). Honors HTML5 end-tag boundary `</style(?=[\s/>])` and
 * extends unclosed `<style>` to EOF.
 */
function forEachStyleTagContent(src, onBlock) {
  const lower = src.toLowerCase();
  let pos = 0;
  const len = lower.length;
  while (pos < len) {
    const start = lower.indexOf("<style", pos);
    if (start === -1) break;
    const afterTag = start + 6;
    const ch = afterTag < len ? lower[afterTag] : "";
    if (ch !== ">" && ch !== "/" && ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r" && ch !== "\f") {
      pos = afterTag;
      continue;
    }
    const openEnd = lower.indexOf(">", afterTag);
    if (openEnd === -1) break;
    const contentStart = openEnd + 1;
    let searchEnd = contentStart;
    let closeStart = -1;
    let nextPos = len;
    while (searchEnd < len) {
      const candidate = lower.indexOf("</style", searchEnd);
      if (candidate === -1) break;
      const boundary = candidate + 7;
      const bch = boundary < len ? lower[boundary] : "";
      if (bch === ">" || bch === "/" || bch === " " || bch === "\t" || bch === "\n" || bch === "\r" || bch === "\f") {
        closeStart = candidate;
        const closeEnd = lower.indexOf(">", boundary);
        nextPos = closeEnd === -1 ? len : closeEnd + 1;
        break;
      }
      searchEnd = boundary;
    }
    onBlock(src.slice(contentStart, closeStart === -1 ? len : closeStart));
    pos = nextPos;
  }
}

function emitInlineCssHaystacks(rawText, decodedText, emit) {
  const emitCssBlock = (val) => {
    if (!val) return;
    const entityDecoded = decodeHtmlEntities(val);
    const css1 = decodeCssTextOnce(entityDecoded);
    emit(css1);
    const cssFull = decodeCssText(css1);
    if (cssFull !== css1) emit(cssFull);
    if (val.includes("\\")) {
      const jsonOnce = unescapeJsonOnce(val);
      if (jsonOnce !== val) {
        const j1Ent = decodeHtmlEntities(jsonOnce);
        const j1Css1 = decodeCssTextOnce(j1Ent);
        emit(j1Css1);
        const j1CssFull = decodeCssText(j1Css1);
        if (j1CssFull !== j1Css1) emit(j1CssFull);
        if (jsonOnce.includes("\\")) {
          const jsonTwice = unescapeJsonOnce(jsonOnce);
          if (jsonTwice !== jsonOnce) {
            const j2Ent = decodeHtmlEntities(jsonTwice);
            const j2Css1 = decodeCssTextOnce(j2Ent);
            emit(j2Css1);
            const j2CssFull = decodeCssText(j2Css1);
            if (j2CssFull !== j2Css1) emit(j2CssFull);
          }
        }
      }
    }
  };
  const collectFrom = (src) => {
    if (!/style/i.test(src)) return;
    forEachStyleTagContent(src, emitCssBlock);
    // CRV-FC8-05: HTML5 style attributes including JSON-escaped `style=\"...\"`, double-quoted,
    // single-quoted, and unquoted `style=[^\s>]+` (which preserves `'`, `"`, `=` per HTML5 spec).
    const styleAttrRe =
      /\bstyle\s*=\s*(?:\\"((?:[^"\\]|\\[^"])*)\\"|"(?:([^"]*))"|'(?:([^']*))'|([^\s>]+))/gi;
    let m;
    while ((m = styleAttrRe.exec(src)) !== null) {
      emitCssBlock(m[1] ?? m[2] ?? m[3] ?? m[4]);
    }
  };
  collectFrom(rawText);
  if (decodedText !== rawText) collectFrom(decodedText);
}

function decodeEscapedText(raw, isCss = false) {
  if (isCss) return decodeCssText(raw);
  // CRV-FC2-11 / CRV-FC4-08 / CRV-FC5-10 / CRV-FC8-06: iteratively unwrap JS/JSON escapes (incl.
  // RSC double-escapes `\\/`, `\\u002f`, JS string `\<LF>` line continuations, ES6 `\u{...}`,
  // UTF-16 surrogate pairs, BMP `\uXXXX`, `\xXX`), HTML5 named (incl. `&Tab;`, `&NewLine;`,
  // `&UnderBar;`, legacy semicolon-free `&amp`) & numeric entities, and `%XX` UTF-8 percent escapes.
  let out = raw;
  for (let pass = 0; pass < 4; pass += 1) {
    const prev = out;
    if (out.includes("\\")) {
      out = unescapeJsJsonOnce(out);
    }
    out = decodeHtmlEntities(out);
    out = decodePercentEscapes(out);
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

const URL_CANDIDATE_RE = /(?:(?:https?|wss?):)?\/\/[^\s"'`<>()\\{}]+/gi;
const NEEDS_URL_NORM_RE = /(?::(?:\d*|\/)|\/\.{1,2}\/|[^\x20-\x7e])/;

/**
 * Emit all decoded variants of `rawText` into streaming callback `emit` (preserving Pass-1 outputs
 * before multi-pass over-decoding can destroy WHATWG `\`-as-`/` URLs, feeding strict JS
 * NonEscapeCharacter & non-strict octal/NonOctalDecimal passes into CSS decoding, and running
 * entity-decoded JS -> CSS chains).
 */
function emitHaystacksForText(rawText, file, isCss, emit) {
  const sources = [rawText];
  const xmlNormalized = stripXmlMarkupLinear(rawText);
  if (xmlNormalized !== rawText) sources.push(xmlNormalized);
  const hasInlineCssExt = /\.(?:x?html|rsc|body|json|svg|xml|meta)$/i.test(file);
  const emitCssBoth = (input) => {
    const c1 = decodeCssTextOnce(input);
    emit(c1);
    const cFull = decodeCssText(c1);
    if (cFull !== c1) emit(cFull);
  };
  for (const src of sources) {
    emit(src);
    if (isCss) {
      emitCssBoth(src);
      continue;
    }
    // Emit Pass-1..Pass-4 of standard JS/JSON + entity + percent decoding so Pass-1 WHATWG
    // backslash URLs (`"https://...\\v2\\..."` -> `...\v2\...`) are checked before Pass-2 `\v`!
    let decoded = src;
    for (let pass = 0; pass < 4; pass += 1) {
      const prev = decoded;
      if (decoded.includes("\\")) decoded = unescapeJsJsonOnce(decoded);
      decoded = decodeHtmlEntities(decoded);
      decoded = decodePercentEscapes(decoded);
      if (decoded === prev) break;
      emit(decoded);
    }
    if (hasInlineCssExt) {
      emitInlineCssHaystacks(src, decoded, emit);
    }
    // CRV-FC9-05(d): HTML5 data-state text-node legacy `&amp`/`&quot`/`&lt`/`&gt` decoding.
    if (src.includes("&")) {
      const textModeEnt = decodeHtmlEntities(src, true);
      if (textModeEnt !== src) {
        emit(textModeEnt);
        let td = textModeEnt;
        for (let pass = 0; pass < 4; pass += 1) {
          const prev = td;
          if (td.includes("\\")) td = unescapeJsJsonOnce(td);
          td = decodeHtmlEntities(td, true);
          td = decodePercentEscapes(td);
          if (td === prev) break;
          emit(td);
        }
      }
    }
    // CRV-FC9-05(b): Dedicated JS string literal haystacks (strict NonEscapeCharacter + non-strict
    // `<script>` octal & `\8`/`\9`), emitting Pass-1 AND multi-pass, AND feeding Pass-1 into CSS.
    if (src.includes("\\")) {
      const jsLit1 = unescapeJsStringLiteralOnce(src, false);
      if (jsLit1 !== src) {
        emit(jsLit1);
        const jsLitFull = decodeJsStringHaystack(jsLit1, false);
        if (jsLitFull !== jsLit1) emit(jsLitFull);
        emitCssBoth(decodeHtmlEntities(jsLit1));
      }
      const jsOct1 = unescapeJsStringLiteralOnce(src, true);
      if (jsOct1 !== src && jsOct1 !== jsLit1) {
        emit(jsOct1);
        const jsOctFull = decodeJsStringHaystack(jsOct1, true);
        if (jsOctFull !== jsOct1) emit(jsOctFull);
        emitCssBoth(decodeHtmlEntities(jsOct1));
      }
    }
    // CRV-FC8-05 / CRV-FC9-04(a): Broad CSS Syntax L3 decoding across entity-decoded text,
    // decoded text, 1-2 passes of JSON unescape, 1-2 passes of JS/JSON unescape, AND
    // entity-decoded JS -> CSS chains (`&#92;x5cv` in `.svg` `<script>` or `.html` `onclick=`).
    if (src.includes("\\") || src.includes("%") || src.includes("&")) {
      const ent = decodeHtmlEntities(src);
      if (ent.includes("\\") || ent.includes("%")) {
        emitCssBoth(ent);
      }
      if (ent !== src && ent.includes("\\")) {
        const entJs1 = unescapeJsJsonOnce(ent);
        if (entJs1 !== ent) {
          emit(entJs1);
          emitCssBoth(entJs1);
        }
        const entOct1 = unescapeJsStringLiteralOnce(ent, true);
        if (entOct1 !== ent && entOct1 !== entJs1) {
          emit(entOct1);
          emitCssBoth(entOct1);
        }
      }
      if (decoded.includes("\\") || decoded.includes("%")) {
        emitCssBoth(decoded);
      }
      if (src.includes("\\")) {
        const j1 = unescapeJsonOnce(src);
        if (j1 !== src) {
          emit(j1);
          emitCssBoth(decodeHtmlEntities(j1));
          if (j1.includes("\\")) {
            const j2 = unescapeJsonOnce(j1);
            if (j2 !== j1) {
              emit(j2);
              emitCssBoth(decodeHtmlEntities(j2));
            }
          }
        }
        const js1 = unescapeJsJsonOnce(src);
        if (js1 !== src && js1 !== j1) {
          emit(js1);
          emitCssBoth(decodeHtmlEntities(js1));
          if (js1.includes("\\")) {
            const js2 = unescapeJsJsonOnce(js1);
            if (js2 !== js1) {
              emit(js2);
              emitCssBoth(decodeHtmlEntities(js2));
            }
          }
        }
      }
    }
  }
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
    const relFile = path.relative(nextDir, file);
    const matchedLabels = new Set();
    let lastChecked = "";

    const testDirect = (str) => {
      if (!str || str === lastChecked) return;
      lastChecked = str;
      let strLower = null;
      for (const entry of preparedLiterals) {
        if (matchedLabels.has(entry.label)) continue;
        let matched = false;
        if (entry.caseInsensitive) {
          if (strLower === null) strLower = str.toLowerCase();
          matched = entry.variantsLower.some((n) => strLower.includes(n));
        } else {
          matched = entry.variants.some((n) => str.includes(n));
        }
        if (matched) {
          matchedLabels.add(entry.label);
          hits.push({file: relFile, label: entry.label});
        }
      }
      if (keyedUrls) {
        for (const {label, pattern} of KEYED_PROVIDER_URLS) {
          if (matchedLabels.has(label)) continue;
          if (pattern.test(str)) {
            matchedLabels.add(label);
            hits.push({file: relFile, label});
          }
        }
      }
    };

    // WHATWG URL canonicalization for explicit and protocol-relative (`//host...`) URLs containing
    // default ports (`:443`/`:80`), empty port (`:`), dot segments (`/./`, `/../`), or IDNA/UTS-46.
    const testWithUrlNorm = (str) => {
      testDirect(str);
      if (!str.includes("//")) return;
      URL_CANDIDATE_RE.lastIndex = 0;
      let m;
      while ((m = URL_CANDIDATE_RE.exec(str)) !== null) {
        const rawUrl = m[0];
        const slashIdx = rawUrl.indexOf("//");
        const afterSlashes = rawUrl.slice(slashIdx + 2);
        if (!afterSlashes || !NEEDS_URL_NORM_RE.test(afterSlashes)) continue;
        try {
          const toParse = rawUrl.startsWith("//") ? `https:${rawUrl}` : rawUrl;
          const normalized = new URL(toParse).href;
          if (normalized !== rawUrl) testDirect(normalized);
        } catch {
          // Ignore non-URL strings.
        }
      }
    };

    // Streaming variant tester (bounds peak heap on multi-MB chunks instead of retaining 190+ full copies).
    let lastEmitted = "";
    const emit = (variant) => {
      if (!variant || variant === lastEmitted) return;
      lastEmitted = variant;
      testWithUrlNorm(variant);
      if (variant.includes("\\")) {
        testWithUrlNorm(variant.replace(/\\/g, "/"));
      }
      if (/[\t\r\n]/.test(variant)) {
        const stripped = variant.replace(/[\t\r\n]+/g, "");
        testWithUrlNorm(stripped);
        if (stripped.includes("\\")) testWithUrlNorm(stripped.replace(/\\/g, "/"));
        let cur = stripped;
        for (let p = 0; p < 2 && cur.includes("%"); p += 1) {
          const next = decodePercentEscapes(cur);
          if (next === cur) break;
          cur = next;
          testWithUrlNorm(cur);
          if (cur.includes("\\")) testWithUrlNorm(cur.replace(/\\/g, "/"));
        }
      }
    };

    // CRV-FC4-08 / CRV-FC9-09(a): Scan UTF-8, Latin-1 (full pipeline when raw bytes aren't valid
    // UTF-8, direct byte match otherwise to avoid duplicating memory on normal UTF-8 bundles), and
    // BOM-marked UTF-16LE/BE / UTF-32LE/BE decodings through the full streaming pipeline.
    const isCss = /\.css$/i.test(file);
    const rawUtf8 = content.toString("utf8");
    const rawLatin1 = content.toString("latin1");
    const bomText = decodeBomEncodedText(content);
    emitHaystacksForText(rawUtf8, file, isCss, emit);
    if (rawLatin1 !== rawUtf8) {
      if (rawUtf8.includes("\uFFFD")) {
        emitHaystacksForText(rawLatin1, file, isCss, emit);
      } else {
        emit(rawLatin1);
      }
    }
    if (bomText !== null && bomText !== rawUtf8 && bomText !== rawLatin1) {
      emitHaystacksForText(bomText, file, isCss, emit);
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
// CRV-FC8-05 / CRV-FC9-04(c): Include `.svg`, `.xhtml`, `.xml`, and `.meta` (prerendered HTTP
// response headers such as `location`/`link`) under `.next/server/app` in browser-served payloads
// so KEYED_PROVIDER_URLS scanning applies equally to all browser-visible outputs.
const isBrowserServerPayload = (full) =>
  full.startsWith(serverAppDir + path.sep) && /\.(?:x?html|rsc|body|json|svg|xml|meta)$/i.test(full);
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
    "(for information: every build carries it as shared constants, so the count does not tell the modes apart).",
);

let failed = false;
for (const hit of [...browser.hits, ...renderedBrowser.hits, ...server.hits]) {
  console.error(`check-bundle-rpc-secrets: FOUND ${hit.label} in ${hit.file}`);
  failed = true;
}
// See "Proxy mode" in the header for what this can and cannot show.
const configuredBrowserRpc = process.env.NEXT_PUBLIC_RPC_URL?.trim();
if (expectProxy && configuredBrowserRpc && configuredBrowserRpc !== "/api/rpc") {
  console.error("check-bundle-rpc-secrets: NEXT_PUBLIC_RPC_URL is set to something other than /api/rpc; this build is not in proxy mode.");
  failed = true;
}
if (expectProxy && browser.proxyMentions < 1) {
  console.error('check-bundle-rpc-secrets: no quoted "/api/rpc" in the browser scripts; this build is not in proxy mode.');
  failed = true;
}
if (failed) process.exit(1);
console.log("check-bundle-rpc-secrets: PASS");
