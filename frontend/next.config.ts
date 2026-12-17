import {execFileSync} from "node:child_process";
import {existsSync, readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import type { NextConfig } from "next";
import {PHASE_PRODUCTION_BUILD} from "next/constants.js";
import {getAddress, isAddress} from "viem";
import {isPrivateOrReservedHost} from "./src/lib/serverHostGuard.mjs";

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
  return isPrivateOrReservedHost(hostname, {blockExample: true, blockInvalid: isVercel});
}

const MULTICHAIN_BOOLEAN_FLAGS = [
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
] as const;

/**
 * Validates and trims all multichain boolean feature flags into one canonical env object
 * BEFORE any build gate runs (`CRV-FC-01`), so whitespace-padded values like `"true "` can
 * never bypass `evaluateRpcProxyBuild` or `frontend-env-from-manifest.mjs --verify-build-env`.
 */
export function normalizeMultichainBuildEnv(
  rawEnv: Readonly<Record<string, string | undefined>>,
): {env: Record<string, string | undefined>; problem: string | null} {
  const env: Record<string, string | undefined> = {...rawEnv};
  for (const key of MULTICHAIN_BOOLEAN_FLAGS) {
    const raw = rawEnv[key];
    if (raw === undefined || raw === "") continue;
    const trimmed = raw.trim();
    if (raw !== trimmed) {
      return {
        env,
        problem: `${key} contains leading or trailing whitespace; set exact "true" or "false" without padding.`,
      };
    }
    if (trimmed !== "true" && trimmed !== "false") {
      return {
        env,
        problem: `${key} must be exact "true" or "false" when set.`,
      };
    }
    env[key] = trimmed;
  }
  return {env, problem: null};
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
  rawEnv: Readonly<Record<string, string | undefined>>,
): {enforced: boolean; problem: string | null} {
  const enforced = rawEnv.VERCEL === "1" && rawEnv.NEXT_PUBLIC_CHAIN_ID?.trim() === "1";
  const normalized = normalizeMultichainBuildEnv(rawEnv);
  if (normalized.problem) {
    return {enforced, problem: normalized.problem};
  }
  const env = normalized.env;
  if (
    env.YN_POINTS_ENABLED !== undefined &&
    env.YN_POINTS_ENABLED !== "" &&
    env.YN_POINTS_ENABLED !== "true" &&
    env.YN_POINTS_ENABLED !== "false"
  ) {
    return {
      enforced,
      problem: 'YN_POINTS_ENABLED must be "true" or "false" with no whitespace when set.',
    };
  }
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
    env.NEXT_PUBLIC_BASE_MORPHO === "true" ||
    env.BASE_CURVE_ENABLED === "true";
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

  // CRV-YN-FE-02: On mainnet builds with /yn enabled, require strict EIP-55 checksummed
  // addresses (no whitespace padding) and committed YN_APPROVED_MANIFEST_SHA256 pin.
  if (env.NEXT_PUBLIC_YN_VAULT_ENABLED === "true") {
    const rawVault = env.NEXT_PUBLIC_YN_VAULT_ADDRESS;
    if (
      !rawVault ||
      rawVault !== rawVault.trim() ||
      !isAddress(rawVault, {strict: true}) ||
      getAddress(rawVault) !== rawVault ||
      rawVault.toLowerCase() === "0x0000000000000000000000000000000000000000"
    ) {
      return {
        enforced,
        problem:
          "NEXT_PUBLIC_YN_VAULT_ADDRESS must be a strict EIP-55 checksummed non-zero address with no whitespace when NEXT_PUBLIC_YN_VAULT_ENABLED=true.",
      };
    }
    const rawSylva = env.NEXT_PUBLIC_YN_SYLVA_ADDRESS;
    if (rawSylva !== undefined && rawSylva !== "") {
      if (
        rawSylva !== rawSylva.trim() ||
        !isAddress(rawSylva, {strict: true}) ||
        getAddress(rawSylva) !== rawSylva ||
        rawSylva.toLowerCase() === "0x0000000000000000000000000000000000000000"
      ) {
        return {
          enforced,
          problem:
            "NEXT_PUBLIC_YN_SYLVA_ADDRESS must be a strict EIP-55 checksummed non-zero address with no whitespace when set.",
        };
      }
    }
    const approvedYnSha = env.YN_APPROVED_MANIFEST_SHA256;
    if (
      !approvedYnSha ||
      approvedYnSha !== approvedYnSha.trim() ||
      !/^[0-9a-fA-F]{64}$/.test(approvedYnSha) ||
      /^0{64}$/.test(approvedYnSha)
    ) {
      return {
        enforced,
        problem:
          "YN_APPROVED_MANIFEST_SHA256 is required (64-hex SHA-256 of the committed mainnet YN deployment manifest) when NEXT_PUBLIC_YN_VAULT_ENABLED=true on mainnet.",
      };
    }
    // CRV-YN5-01: Require explicit "true" or "false" when YN is enabled on mainnet so omitted or
    // typo'd values never silently disable Phase-2 points or diverge across pages and routes.
    if (env.YN_POINTS_ENABLED !== "true" && env.YN_POINTS_ENABLED !== "false") {
      return {
        enforced,
        problem:
          'YN_POINTS_ENABLED must be explicitly set to "true" or "false" with no whitespace when NEXT_PUBLIC_YN_VAULT_ENABLED=true on mainnet.',
      };
    }
  } else if (
    env.YN_POINTS_ENABLED !== undefined &&
    env.YN_POINTS_ENABLED !== "" &&
    env.YN_POINTS_ENABLED !== "true" &&
    env.YN_POINTS_ENABLED !== "false"
  ) {
    return {
      enforced,
      problem: 'YN_POINTS_ENABLED must be "true" or "false" with no whitespace when set.',
    };
  }

  // Validate optional YN_VAULT_FROM_BLOCK whenever set on mainnet (including pre-staged envs)
  // so a malformed or pre-protocol block number fails at build time rather than 502-ing at runtime.
  const rawYnFromBlock = env.YN_VAULT_FROM_BLOCK;
  if (rawYnFromBlock !== undefined && rawYnFromBlock !== "") {
    if (rawYnFromBlock !== rawYnFromBlock.trim() || !/^[1-9][0-9]*$/.test(rawYnFromBlock)) {
      return {
        enforced,
        problem:
          "YN_VAULT_FROM_BLOCK must be a positive decimal block number with no whitespace when set.",
      };
    }
    const rawDeployBlock = env.NEXT_PUBLIC_PROTOCOL_DEPLOYMENT_BLOCK?.trim();
    if (!rawDeployBlock || !/^[1-9][0-9]*$/.test(rawDeployBlock)) {
      return {
        enforced,
        problem:
          "NEXT_PUBLIC_PROTOCOL_DEPLOYMENT_BLOCK must be a positive decimal block number when YN_VAULT_FROM_BLOCK is set.",
      };
    }
    if (BigInt(rawYnFromBlock) < BigInt(rawDeployBlock)) {
      return {
        enforced,
        problem: "YN_VAULT_FROM_BLOCK precedes NEXT_PUBLIC_PROTOCOL_DEPLOYMENT_BLOCK.",
      };
    }
  }

  return {enforced, problem: null};
}

/**
 * CRV-YN5-05: Stamp the committed mainnet YN manifest's `preExemptionLaunch` mode into the build.
 * On Ethereum mainnet (chain 1), returns `"true"` (locked OFF) whenever:
 * - `NEXT_PUBLIC_YN_VAULT_ENABLED !== "true"` (the YN Phase-2 manifest/finality gate never ran),
 * - the manifest file is missing, non-object JSON, or has a non-boolean `preExemptionLaunch`, or
 * - `preExemptionLaunch === true`.
 * Only an explicitly verified Phase-2 mainnet build (`preExemptionLaunch === false` or omitted)
 * receives `"false"`, preventing runtime env toggles on YN-disabled or Phase-1 builds from
 * bypassing the Phase-2 `"latest"`/`"finalized"` cutover gate.
 */
export function resolveYnPreExemptionBuild(
  env: Readonly<Record<string, string | undefined>>,
  manifestPath: string = fileURLToPath(
    new URL("../contracts/deployments/1-yield-network-vault-mainnet.json", import.meta.url),
  ),
): "true" | "false" {
  if ((env.NEXT_PUBLIC_CHAIN_ID ?? "").trim() !== "1") {
    return "false";
  }
  if (env.NEXT_PUBLIC_YN_VAULT_ENABLED !== "true") {
    return "true";
  }
  if (!existsSync(manifestPath)) {
    return "true";
  }
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return "true";
    }
    const flag = (parsed as {preExemptionLaunch?: unknown}).preExemptionLaunch;
    if (flag !== undefined && typeof flag !== "boolean") {
      return "true";
    }
    return flag === true ? "true" : "false";
  } catch {
    return "true";
  }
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

export function buildContentSecurityPolicy(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: {allowSolanaDevnet?: boolean} = {},
): string {
  const dev = env.NODE_ENV === "development";
  const localFork = env.NEXT_PUBLIC_CHAIN_ID === "31337";
  const solanaMainnetEnabled =
    env.NEXT_PUBLIC_SOLANA_BUY === "true" ||
    env.NEXT_PUBLIC_SOLANA_PRIMARY_MINT === "true" ||
    env.NEXT_PUBLIC_SOLANA_REDEEM === "true" ||
    env.NEXT_PUBLIC_SOLANA_KAMINO_MARKET === "true" ||
    env.NEXT_PUBLIC_SOLANA_JUPITER_MARKET === "true" ||
    env.NEXT_PUBLIC_CURATOR_VAULT_CLUSTER?.trim() === "mainnet-beta";
  // CRV-FC-13: scope api.devnet.solana.com exclusively to /curators route headers when devnet curator preview is active.
  const solanaDevnetEnabled =
    Boolean(options.allowSolanaDevnet) &&
    env.NEXT_PUBLIC_CURATOR_VAULT_CLUSTER?.trim() === "devnet";
  const localConnectSources = dev || localFork
    ? " http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*"
    : "";
  const mergedConnectSources = [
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
  ];
  // CRV-FC2-13 / CRV-FC3-07: apply Solana devnet exclusion after merging configured RPC origins
  // (including trailing-dot DNS aliases & optional ports) so non-curator routes cannot inherit devnet.
  const connectSources = mergedConnectSources
    .filter((origin) => solanaDevnetEnabled || !/^(?:https?|wss?):\/\/api\.devnet\.solana\.com\.?(?::\d+)?(?:\/|$)/i.test(origin))
    .join(" ");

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

function buildSecurityHeaders(csp: string) {
  return [
    {key: "Content-Security-Policy", value: csp},
    {key: "Referrer-Policy", value: "strict-origin-when-cross-origin"},
    {key: "X-Content-Type-Options", value: "nosniff"},
    {key: "X-Frame-Options", value: "DENY"},
    {key: "Cross-Origin-Opener-Policy", value: "same-origin"},
    {key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()"},
    {key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload"},
    ...(sourceRevision ? [{key: "X-FRV-Source-Revision", value: sourceRevision}] : []),
  ] as const;
}

export default function createNextConfig(phase: string): NextConfig {
  // CRV-FC-01: normalize and validate all multichain boolean env vars BEFORE build gates and bundle env export.
  const normalized = normalizeMultichainBuildEnv(process.env);
  if (phase === PHASE_PRODUCTION_BUILD && normalized.problem) {
    throw new Error(`Multichain feature flag gate: ${normalized.problem}`);
  }
  const canonicalEnv = normalized.env;
  const securityHeaders = buildSecurityHeaders(buildContentSecurityPolicy(canonicalEnv));
  const curatorSecurityHeaders = buildSecurityHeaders(
    buildContentSecurityPolicy(canonicalEnv, {allowSolanaDevnet: true}),
  );

  if (phase === PHASE_PRODUCTION_BUILD) {
    // Git builds report where they came from. A CLI Preview upload has no commit metadata and is
    // reported as such, but only Production refuses it. Plain local `next build` runs have no
    // VERCEL_ENV and skip the source report entirely.
    if (canonicalEnv.VERCEL_ENV) {
      const source = evaluateDeploySource(canonicalEnv, checkoutHead());
      console.log(source.summary);
      if (source.enforced && !source.allowed) {
        throw new Error(
          `${source.summary} Production deploys come only from main through the Git integration: ` +
            "merge to main instead of running `vercel --prod`.",
        );
      }
    }
    const rpcProxy = evaluateRpcProxyBuild(canonicalEnv);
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
      {stdio: "inherit", env: canonicalEnv as NodeJS.ProcessEnv},
    );
  }

  return {
    poweredByHeader: false,
    env: {
      NEXT_PUBLIC_CROSS_CHAIN_BUY: canonicalEnv.NEXT_PUBLIC_CROSS_CHAIN_BUY === "true" ? "true" : "false",
      NEXT_PUBLIC_BSC_PRIMARY_MINT: canonicalEnv.NEXT_PUBLIC_BSC_PRIMARY_MINT === "true" ? "true" : "false",
      NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT: canonicalEnv.NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT === "true" ? "true" : "false",
      NEXT_PUBLIC_BSC_REDEEM: canonicalEnv.NEXT_PUBLIC_BSC_REDEEM === "true" ? "true" : "false",
      NEXT_PUBLIC_BSC_MORPHO: canonicalEnv.NEXT_PUBLIC_BSC_MORPHO === "true" ? "true" : "false",
      ...(canonicalEnv.NEXT_PUBLIC_BSC_BRIDGE_PROFILE?.trim()
        ? {NEXT_PUBLIC_BSC_BRIDGE_PROFILE: canonicalEnv.NEXT_PUBLIC_BSC_BRIDGE_PROFILE.trim()}
        : {}),
      NEXT_PUBLIC_BASE_BUY: canonicalEnv.NEXT_PUBLIC_BASE_BUY === "true" ? "true" : "false",
      NEXT_PUBLIC_BASE_PRIMARY_MINT: canonicalEnv.NEXT_PUBLIC_BASE_PRIMARY_MINT === "true" ? "true" : "false",
      NEXT_PUBLIC_BASE_REDEEM: canonicalEnv.NEXT_PUBLIC_BASE_REDEEM === "true" ? "true" : "false",
      NEXT_PUBLIC_BASE_MORPHO: canonicalEnv.NEXT_PUBLIC_BASE_MORPHO === "true" ? "true" : "false",
      NEXT_PUBLIC_SOLANA_BUY: canonicalEnv.NEXT_PUBLIC_SOLANA_BUY === "true" ? "true" : "false",
      NEXT_PUBLIC_SOLANA_PRIMARY_MINT: canonicalEnv.NEXT_PUBLIC_SOLANA_PRIMARY_MINT === "true" ? "true" : "false",
      NEXT_PUBLIC_SOLANA_REDEEM: canonicalEnv.NEXT_PUBLIC_SOLANA_REDEEM === "true" ? "true" : "false",
      NEXT_PUBLIC_SOLANA_KAMINO_MARKET: canonicalEnv.NEXT_PUBLIC_SOLANA_KAMINO_MARKET === "true" ? "true" : "false",
      NEXT_PUBLIC_SOLANA_JUPITER_MARKET: canonicalEnv.NEXT_PUBLIC_SOLANA_JUPITER_MARKET === "true" ? "true" : "false",
      NEXT_PUBLIC_YN_VAULT_ENABLED: canonicalEnv.NEXT_PUBLIC_YN_VAULT_ENABLED === "true" ? "true" : "false",
      YN_PRE_EXEMPTION_BUILD: resolveYnPreExemptionBuild(canonicalEnv),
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
        {
          source: "/status",
          destination: "/docs/status",
          permanent: true,
        },
      ];
    },
    async headers() {
      return [
        {
          source: "/((?!markets/?$|curators(?:/.*)?$).*)",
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
          // Devnet curator vault preview RPC access is scoped exclusively to /curators (CRV-FC-13).
          source: "/curators",
          headers: [...curatorSecurityHeaders],
        },
        {
          source: "/curators/:path*",
          headers: [...curatorSecurityHeaders],
        },
        {
          source: "/manifest.json",
          headers: [{key: "Access-Control-Allow-Origin", value: "*"}],
        },
      ];
    },
  };
}
