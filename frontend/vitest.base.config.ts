import {fileURLToPath} from "node:url";
import react from "@vitejs/plugin-react";
import {defineConfig} from "vitest/config";

/** Scoped Base frontend test and coverage config; no RPC or wallet is contacted. */
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {"@": fileURLToPath(new URL("./src", import.meta.url))},
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    include: [
      "src/lib/base*.test.ts",
      "src/components/app/Base*.test.tsx",
      "src/app/api/base/**/*.test.ts",
    ],
    env: {NEXT_PUBLIC_CHAIN_ID: "11155111"},
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "json-summary"],
      reportsDirectory: process.env.BASE_COVERAGE_DIR ?? "coverage/base",
      include: [
        "src/lib/baseBridge.ts",
        "src/lib/baseRedeem.ts",
        "src/lib/baseMorphoMarket.ts",
        "src/lib/baseFeatures.server.ts",
        "src/components/app/BaseBuyPanel.tsx",
        "src/components/app/BaseRedeemPanel.tsx",
        "src/components/app/BaseMorphoMarketSurface.tsx",
        "src/components/app/BasePositionPanel.tsx",
        "src/app/api/base/**/route.ts",
      ],
    },
  },
});
