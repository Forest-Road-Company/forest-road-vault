import {ynVaultBuildEnabled} from "@/lib/yieldNetworkVault";

/**
 * Compile-time Phase-1 lock injected by `next.config.ts` from `contracts/deployments/1-yield-network-vault-mainnet.json`.
 * When `preExemptionLaunch === true` in the manifest that built this deployment, webpack inlines
 * `process.env.YN_PRE_EXEMPTION_BUILD` to `"true"` so flipping `YN_POINTS_ENABLED="true"` at runtime
 * on a Phase-1 build cannot bypass the Phase-2 `"latest"` + `"finalized"` cutover gate (`CRV-YN5-05`).
 */
const BAKED_PRE_EXEMPTION_BUILD = process.env.YN_PRE_EXEMPTION_BUILD === "true";
/**
 * Compile-time YN-disabled lock: `next.config.ts` always bakes `NEXT_PUBLIC_YN_VAULT_ENABLED` to
 * `"true"` or `"false"`. When a Next.js bundle is compiled with YN disabled (`"false"`), webpack
 * constant-folds this to `true` so runtime env toggles can never activate YN points or create
 * split-brain UI on a build that never ran the YN manifest/finality gates (`CRV-YN5-05`).
 */
const BAKED_YN_VAULT_DISABLED = process.env.NEXT_PUBLIC_YN_VAULT_ENABLED === "false";

/**
 * Single fail-closed runtime parser for Yield Network points activation (`CRV-YN5-01`, `CRV-YN5-05`).
 *
 * Returns `true` ONLY when:
 * 1. `NEXT_PUBLIC_YN_VAULT_ENABLED === "true"` (and the compiled bundle was not built YN-disabled),
 * 2. this build is NOT locked to Option A Phase-1 pre-exemption launch (`YN_PRE_EXEMPTION_BUILD !== "true"`), and
 * 3. `YN_POINTS_ENABLED === "true"` (strict literal match).
 *
 * Any omitted, empty, `"false"`, or typo'd value (`"False"`, `"0"`, `"false "`, `"yes"`) fails closed
 * to `false` at runtime so `/api/points/leaderboard` stays HTTP 200 for Morpho, Pendle, and on-chain
 * participants, while build gates (`next.config.ts` and `tools/frontend-env-from-manifest.mjs`) reject
 * omitted or malformed values before deployment.
 */
export function isYnPointsEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
  preExemptionBuild: boolean = BAKED_PRE_EXEMPTION_BUILD || env.YN_PRE_EXEMPTION_BUILD === "true",
): boolean {
  if (env === process.env && BAKED_YN_VAULT_DISABLED) return false;
  if (!ynVaultBuildEnabled(env.NEXT_PUBLIC_YN_VAULT_ENABLED ?? "")) return false;
  if (preExemptionBuild) return false;
  return env.YN_POINTS_ENABLED === "true";
}
