// @vitest-environment node
import {existsSync, readFileSync} from "node:fs";
import {resolve} from "node:path";
import {describe, expect, it} from "vitest";
import {MANIFEST_PATH, checkVercelignore, excludedBy} from "../../scripts/check-vercelignore-manifest.mjs";

/** Corrovera BP-W2-03, frontend half: the reviewed BNB Chain manifest and its tooling must reach the site's build. */
const ROOT = resolve(process.cwd(), "..");
const SAMPLE = [MANIFEST_PATH, "tools/frontend-env-from-manifest.mjs", "contracts/deployments/1-production-v2.json", "frontend/src/lib/abi.ts"];
describe("the .vercelignore check", () => {
  const present = existsSync(resolve(ROOT, ".vercelignore")) && existsSync(resolve(ROOT, ".git"));
  it.runIf(present || process.env.FRV_REQUIRE_CROSS_PACKAGE === "1")("passes on the tree as it is", () => {
    const result = checkVercelignore(ROOT) as {checked: number; excluded: string[]};
    expect(result.excluded).toEqual([]);
    expect(result.checked).toBeGreaterThan(10);
    expect(MANIFEST_PATH).toBe("bsc-bridge/deployments/bsc-mainnet.json");
    expect(excludedBy(readFileSync(resolve(ROOT, ".vercelignore"), "utf8"), SAMPLE)).toEqual([]);
  });
  it("fails on a bare deployments/ pattern and on bsc-bridge/", () => {
    expect(excludedBy("deployments/\n", SAMPLE)).toEqual([MANIFEST_PATH, "contracts/deployments/1-production-v2.json"]);
    expect(excludedBy("bsc-bridge/\n", SAMPLE)).toEqual([MANIFEST_PATH]);
    expect(excludedBy("tools/\n", SAMPLE)).toEqual(["tools/frontend-env-from-manifest.mjs"]);
    expect(excludedBy("contracts/out/\nnode_modules/\n", SAMPLE)).toEqual([]);
  });
});
