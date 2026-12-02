import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import type { NextConfig } from "next";
import {PHASE_PRODUCTION_BUILD} from "next/constants.js";

const sourceRevision = process.env.VERCEL_GIT_COMMIT_SHA?.toLowerCase();
if (
  process.env.VERCEL === "1" &&
  process.env.VERCEL_ENV !== "preview" &&
  !/^[0-9a-f]{40}$/.test(sourceRevision ?? "")
) {
  throw new Error("VERCEL_GIT_COMMIT_SHA must identify the exact source revision for a Vercel build");
}
/**
 * Production is built only from `main` through the Vercel Git integration (Forest Road decision,
 * 25 September 2026). A CLI upload (`vercel --prod`) ships whatever is on the uploader's disk,
 * possibly stale or uncommitted, and silently replaces what main deployed; four such uploads
 * reached production that day between Git deploys. The Git variables cannot tell the two apart:
 * the CLI reports the uploader's own checkout, and build variables can be set by hand. What an
 * upload cannot carry is the repository itself, because the CLI never uploads `.git` while an
 * integration build runs inside a clone. So a production build must run in a git checkout whose
 * HEAD is the reported commit on main. This is a guardrail against mistakes, not a security
 * boundary, and an instant rollback to an earlier deployment rebuilds nothing, so it stays open.
 */
export function evaluateDeploySource(
  env: Readonly<Record<string, string | undefined>>,
  checkoutHead: string | null,
): {enforced: boolean; allowed: boolean; summary: string} {
  const target = env.VERCEL_ENV || "unknown";
  const branch = env.VERCEL_GIT_COMMIT_REF || "none";
  const commit = (env.VERCEL_GIT_COMMIT_SHA ?? "").toLowerCase();
  const head = checkoutHead?.trim().toLowerCase() || null;
  const problems: string[] = [];
  if (branch !== "main") problems.push(`branch ${branch} is not main`);
  if (!/^[0-9a-f]{40}$/.test(commit)) problems.push("no commit SHA was reported");
  if (head === null) {
    problems.push("the build is not running in a git checkout, so it is an upload, not a Git integration build");
  } else if (head !== commit) {
    problems.push(`the checkout is at ${head.slice(0, 7)}, not the reported commit`);
  }
  const enforced = env.VERCEL_ENV === "production";
  const allowed = problems.length === 0;
  return {
    enforced,
    allowed,
    summary:
      `Deploy source gate: ${target} build of ${commit.slice(0, 7) || "an unreported commit"} on ${branch}: ` +
      `${allowed ? "built from git main" : problems.join("; ")}` +
      `${enforced ? "" : " (reported only; enforced for production)"}.`,
  };
}

/**
 * The browser reads mainnet through the site's own `/api/rpc` proxy (owner decision, 6 November
 * 2026), which forwards to the server-only RPC_PROXY_UPSTREAM_URL. A Vercel mainnet build without
 * that variable would deploy a site whose every read answers 503, so it stops here instead, while
 * the previous deployment stays live. Only the variable's presence and scheme are checked, and its
 * value is never printed; the manifest gate then verifies the endpoint itself against chain 1.
 * Server-only build code: nothing here reaches the client bundle.
 */
function isBlockedBuildRpcHost(hostname: string, isVercel = false): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    host === "" || host === "localhost" || host.endsWith(".localhost") ||
    host === "localhost.localdomain" || host.endsWith(".localhost.localdomain") ||
    host === "metadata.goog" || host.endsWith(".metadata.goog") ||
    host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".arpa") ||
    host.endsWith(".lan") || host.endsWith(".home") || host.endsWith(".corp") || host.endsWith(".intranet") ||
    host === "0.0.0.0" ||
    host === "example.com" || host.endsWith(".example.com") || host.endsWith(".example") ||
    (isVercel && host.endsWith(".invalid"))
  ) return true;
  if (host.includes(":")) {
    if (!/^[23][0-9a-f]{3}:/.test(host)) return true;
    if (/^2001:(0?db8|0{0,4}|0{0,3}2|0{0,2}[12][0-9a-f])(:|$)/.test(host) || /^2002:/.test(host) || /^3fff:/.test(host)) return true;
    return false;
  }
  if (!host.includes(".")) return true;
  const labels = host.split(".");
  if (labels.every((label) => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/.test(label))) {
    if (labels.length !== 4 || labels.some((label) => !/^(?:0|[1-9]\d{0,2})$/.test(label))) return true;
    const parts = labels.map(Number);
    const [a, b, c] = parts;
    if (parts.some((n) => n > 255)) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b! >= 64 && b! <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b! >= 16 && b! <= 31) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 192 && b === 88 && c === 99) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a! >= 224) return true;
  }
  return false;
}

function requireHttpsEnv(env: Readonly<Record<string, string | undefined>>, name: string, reason: string): string | null {
  const value = env[name]?.trim();
  if (!value) return `${name} is not set: ${reason}. Set it as a Sensitive variable for this environment before building.`;
  let parsed: URL | null = null;
  try {
    parsed = new URL(value);
  } catch {
    parsed = null;
  }
  if (!parsed || parsed.protocol !== "https:") {
    return `${name} must be an https URL (its value is not printed).`;
  }
  if (parsed.username || parsed.password || parsed.hash || parsed.hostname.endsWith(".") || isBlockedBuildRpcHost(parsed.hostname, env.VERCEL === "1")) {
    return `${name} must be a credential-free public https URL (its value is not printed).`;
  }
  return null;
}

export function evaluateRpcProxyBuild(
  env: Readonly<Record<string, string | undefined>>,
): {enforced: boolean; problem: string | null} {
  const enforced = env.VERCEL === "1" && env.NEXT_PUBLIC_CHAIN_ID === "1";
  if (!enforced) return {enforced, problem: null};
  if (env.NEXT_PUBLIC_RPC_URL !== "/api/rpc") {
    return {
      enforced,
      problem: "A Vercel mainnet build requires NEXT_PUBLIC_RPC_URL=/api/rpc, so no provider key ships in the browser bundle.",
    };
  }
  const coreProblem = requireHttpsEnv(
    env,
    "RPC_PROXY_UPSTREAM_URL",
    "the site's RPC proxy would answer 503 to every read",
  );
  if (coreProblem) return {enforced, problem: coreProblem};

  if (env.NEXT_PUBLIC_BASE_PRIMARY_MINT === "true" && env.NEXT_PUBLIC_BASE_BUY !== "true") {
    return {
      enforced,
      problem: "NEXT_PUBLIC_BASE_PRIMARY_MINT=true requires NEXT_PUBLIC_BASE_BUY=true so Base Mint 1:1 is not silently disabled.",
    };
  }
  const baseEnabled =
    env.NEXT_PUBLIC_BASE_BUY === "true" ||
    env.NEXT_PUBLIC_BASE_PRIMARY_MINT === "true" ||
    env.NEXT_PUBLIC_BASE_REDEEM === "true" ||
    env.NEXT_PUBLIC_BASE_MORPHO === "true";
  if (baseEnabled) {
    const p1 = requireHttpsEnv(env, "BASE_RPC_URL", "enabled Base routes would answer 503");
    if (p1) return {enforced, problem: p1};
    const p2 = requireHttpsEnv(env, "BASE_ETHEREUM_RPC_URL", "enabled Base cross-chain routes would answer 503");
    if (p2) return {enforced, problem: p2};
  }

  if (env.NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT === "true" && env.NEXT_PUBLIC_CROSS_CHAIN_BUY !== "true") {
    return {
      enforced,
      problem: "NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT=true requires NEXT_PUBLIC_CROSS_CHAIN_BUY=true so BNB Chain Mint 1:1 is not silently disabled.",
    };
  }
  const bscEnabled =
    env.NEXT_PUBLIC_CROSS_CHAIN_BUY === "true" ||
    env.NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT === "true" ||
    env.NEXT_PUBLIC_BSC_REDEEM === "true" ||
    env.NEXT_PUBLIC_BSC_MORPHO === "true";
  if (bscEnabled) {
    const p1 = requireHttpsEnv(env, "BSC_BUY_BSC_RPC_URL", "enabled BNB Chain routes would answer 503");
    if (p1) return {enforced, problem: p1};
    const p2 = requireHttpsEnv(env, "BSC_BUY_ETHEREUM_RPC_URL", "enabled BNB Chain cross-chain routes would answer 503");
    if (p2) return {enforced, problem: p2};
  }

  const solanaEnabled =
    env.NEXT_PUBLIC_SOLANA_BUY === "true" ||
    env.NEXT_PUBLIC_SOLANA_PRIMARY_MINT === "true" ||
    env.NEXT_PUBLIC_SOLANA_REDEEM === "true" ||
    env.NEXT_PUBLIC_SOLANA_KAMINO_MARKET === "true" ||
    env.NEXT_PUBLIC_SOLANA_JUPITER_MARKET === "true";
  if (solanaEnabled) {
    const p1 = requireHttpsEnv(env, "SOLANA_RPC_URL", "enabled Solana routes would answer 503");
    if (p1) return {enforced, problem: p1};
  }

  return {enforced, problem: null};
}

function checkoutHead(): string | null {
  try {
    return execFileSync("git", ["-c", "safe.directory=*", "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function extraConnectOrigins(env: Readonly<Record<string, string | undefined>>): string[] {
  const out = new Set<string>();
  const rpcRaw = env.NEXT_PUBLIC_RPC_URL?.trim();
  if (!rpcRaw && env.NEXT_PUBLIC_CHAIN_ID === "11155111") {
    // viem's built-in Sepolia default when NEXT_PUBLIC_RPC_URL is unset on testnet builds.
    out.add("https://11155111.rpc.thirdweb.com");
  }
  // Never widen connect-src with unvalidated NEXT_PUBLIC_SOLANA_RPC_URL (CRV-WEB-11); Solana browser reads route through /api/solana/rpc.
  if (rpcRaw && !rpcRaw.startsWith("/")) {
    try {
      const parsed = new URL(rpcRaw);
      if (
        (parsed.protocol === "https:" || parsed.protocol === "wss:") &&
        !parsed.username &&
        !parsed.password &&
        !isBlockedBuildRpcHost(parsed.hostname, env.VERCEL === "1")
      ) {
        out.add(parsed.origin);
        if (parsed.protocol === "https:") out.add(`wss://${parsed.host}`);
      }
    } catch {
      // Ignore non-URL values; dedicated config validators handle them.
    }
  }
  return [...out];
}

export function buildContentSecurityPolicy(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const dev = env.NODE_ENV === "development";
  const localFork = env.NEXT_PUBLIC_CHAIN_ID === "31337";
  const solanaMainnetEnabled =
    env.NEXT_PUBLIC_SOLANA_BUY?.trim() === "true" ||
    env.NEXT_PUBLIC_SOLANA_PRIMARY_MINT?.trim() === "true" ||
    env.NEXT_PUBLIC_SOLANA_REDEEM?.trim() === "true" ||
    env.NEXT_PUBLIC_SOLANA_KAMINO_MARKET?.trim() === "true" ||
    env.NEXT_PUBLIC_SOLANA_JUPITER_MARKET?.trim() === "true" ||
    env.NEXT_PUBLIC_CURATOR_VAULT_CLUSTER?.trim() === "mainnet-beta";
  const solanaDevnetEnabled = env.NEXT_PUBLIC_CURATOR_VAULT_CLUSTER?.trim() === "devnet";
  const localConnectSources = dev || localFork
    ? " http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*"
    : "";
  const connectSources = [
    "'self'",
    "https://*.walletconnect.com",
    "https://*.walletconnect.org",
    "wss://*.walletconnect.com",
    "wss://*.walletconnect.org",
    "https://*.reown.com",
    "wss://*.reown.com",
    "https://*.web3modal.org",
    "https://*.web3modal.com",
    ...(solanaMainnetEnabled ? ["https://api.mainnet-beta.solana.com", "wss://api.mainnet-beta.solana.com"] : []),
    ...(solanaDevnetEnabled ? ["https://api.devnet.solana.com", "wss://api.devnet.solana.com"] : []),
    "https://safe-transaction-mainnet.safe.global",
    "https://safe-client.safe.global",
    "https://vitals.vercel-insights.com",
    ...extraConnectOrigins(env),
  ].join(" ");

  return [
    "default-src 'self'",
    // Note (CRV-WEB-11): per-request nonce CSP in Next.js App Router requires dynamic SSR middleware,
    // which disables static SSG prerendering across all 62 marketing/docs/app routes. Deferred by owner
    // decision (2 Dec 2026) until static/dynamic split architecture is scheduled.
    `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval' https://va.vercel-scripts.com" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://api.web3modal.org https://secure.walletconnect.org",
    "font-src 'self' data: https://fonts.reown.com",
    "frame-src https://verify.walletconnect.com https://verify.walletconnect.org",
    // Explicit origin allowlist for WalletConnect/Reown, gated Solana RPC, Safe & analytics (plus loopback on dev/local fork).
    `connect-src ${connectSources}${localConnectSources}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(dev || localFork ? [] : ["upgrade-insecure-requests"]),
  ].join("; ");
}

const contentSecurityPolicy = buildContentSecurityPolicy(process.env);

const securityHeaders = [
  {key: "Content-Security-Policy", value: contentSecurityPolicy},
  {key: "Referrer-Policy", value: "strict-origin-when-cross-origin"},
  {key: "X-Content-Type-Options", value: "nosniff"},
  {key: "X-Frame-Options", value: "DENY"},
  {key: "Cross-Origin-Opener-Policy", value: "same-origin"},
  {key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()"},
  {key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload"},
  ...(sourceRevision ? [{key: "X-FRV-Source-Revision", value: sourceRevision}] : []),
] as const;

export default function createNextConfig(phase: string): NextConfig {
  if (phase === PHASE_PRODUCTION_BUILD) {
    // Git builds report where they came from. A CLI Preview upload has no commit metadata and is
    // reported as such, but only Production refuses it. Plain local `next build` runs have no
    // VERCEL_ENV and skip the source report entirely.
    if (process.env.VERCEL_ENV) {
      const source = evaluateDeploySource(process.env, checkoutHead());
      console.log(source.summary);
      if (source.enforced && !source.allowed) {
        throw new Error(
          `${source.summary} Production deploys come only from main through the Git integration: ` +
            "merge to main instead of running `vercel --prod`.",
        );
      }
    }
    const rpcProxy = evaluateRpcProxyBuild(process.env);
    if (rpcProxy.problem) throw new Error(`RPC proxy build gate: ${rpcProxy.problem}`);
    // This runs from Next's own production-build phase, so `next build` cannot
    // bypass the receipt-bound deployment verifier by skipping npm lifecycle hooks.
    execFileSync(
      process.execPath,
      [
        fileURLToPath(
          new URL("../tools/frontend-env-from-manifest.mjs", import.meta.url),
        ),
        "--verify-build-env",
      ],
      {stdio: "inherit", env: process.env},
    );
  }

  return {
    poweredByHeader: false,
    env: {
      NEXT_PUBLIC_CROSS_CHAIN_BUY: process.env.NEXT_PUBLIC_CROSS_CHAIN_BUY?.trim() === "true" ? "true" : "false",
      NEXT_PUBLIC_BSC_PRIMARY_MINT: process.env.NEXT_PUBLIC_BSC_PRIMARY_MINT?.trim() === "true" ? "true" : "false",
      NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT: process.env.NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT?.trim() === "true" ? "true" : "false",
      NEXT_PUBLIC_BSC_REDEEM: process.env.NEXT_PUBLIC_BSC_REDEEM?.trim() === "true" ? "true" : "false",
      NEXT_PUBLIC_BSC_MORPHO: process.env.NEXT_PUBLIC_BSC_MORPHO?.trim() === "true" ? "true" : "false",
      ...(process.env.NEXT_PUBLIC_BSC_BRIDGE_PROFILE?.trim()
        ? {NEXT_PUBLIC_BSC_BRIDGE_PROFILE: process.env.NEXT_PUBLIC_BSC_BRIDGE_PROFILE.trim()}
        : {}),
      NEXT_PUBLIC_BASE_BUY: process.env.NEXT_PUBLIC_BASE_BUY?.trim() === "true" ? "true" : "false",
      NEXT_PUBLIC_BASE_PRIMARY_MINT: process.env.NEXT_PUBLIC_BASE_PRIMARY_MINT?.trim() === "true" ? "true" : "false",
      NEXT_PUBLIC_BASE_REDEEM: process.env.NEXT_PUBLIC_BASE_REDEEM?.trim() === "true" ? "true" : "false",
      NEXT_PUBLIC_BASE_MORPHO: process.env.NEXT_PUBLIC_BASE_MORPHO?.trim() === "true" ? "true" : "false",
      NEXT_PUBLIC_SOLANA_BUY: process.env.NEXT_PUBLIC_SOLANA_BUY?.trim() === "true" ? "true" : "false",
      NEXT_PUBLIC_SOLANA_PRIMARY_MINT: process.env.NEXT_PUBLIC_SOLANA_PRIMARY_MINT?.trim() === "true" ? "true" : "false",
      NEXT_PUBLIC_SOLANA_REDEEM: process.env.NEXT_PUBLIC_SOLANA_REDEEM?.trim() === "true" ? "true" : "false",
      NEXT_PUBLIC_SOLANA_KAMINO_MARKET: process.env.NEXT_PUBLIC_SOLANA_KAMINO_MARKET?.trim() === "true" ? "true" : "false",
      NEXT_PUBLIC_SOLANA_JUPITER_MARKET: process.env.NEXT_PUBLIC_SOLANA_JUPITER_MARKET?.trim() === "true" ? "true" : "false",
    },
    turbopack: {
      root: process.cwd(),
    },
    async redirects() {
      return [
        // "Verticals" became "sectors" (Aug 2026 content review), and the
        // film-tax-credits class was folded into the broader media sector.
        {
          source: "/verticals/film-tax-credits",
          destination: "/sectors/media",
          permanent: true,
        },
        // Life sciences and real estate remain on-chain classes but are no longer
        // marketed as sectors, so /sectors/<slug> would 404. Both URLs are live today,
        // and a permanent redirect into a 404 is cached by the browser forever. Send
        // them to the sector index instead. MUST precede the generic rule below.
        {
          source: "/verticals/life-sciences",
          destination: "/sectors",
          permanent: true,
        },
        {
          source: "/verticals/real-estate",
          destination: "/sectors",
          permanent: true,
        },
        {
          source: "/verticals/:slug",
          destination: "/sectors/:slug",
          permanent: true,
        },
        {
          source: "/verticals",
          destination: "/sectors",
          permanent: true,
        },
      ];
    },
    async headers() {
      return [
        {
          source: "/((?!markets/?$).*)",
          headers: [...securityHeaders],
        },
        {
          // Only the market screen may be embedded, and only by the canonical Safe app.
          // Next also matches case/trailing-slash variants; those never widen the parent origin.
          // X-Frame-Options has no supported single-origin mode; CSP enforces this allowance.
          source: "/markets",
          headers: securityHeaders.filter(header => header.key !== "X-Frame-Options").map(header =>
            header.key === "Content-Security-Policy"
              ? {...header, value: header.value.replace("frame-ancestors 'none'", "frame-ancestors https://app.safe.global")}
              : header),
        },
        {
          source: "/manifest.json",
          headers: [{key: "Access-Control-Allow-Origin", value: "*"}],
        },
      ];
    },
  };
}
