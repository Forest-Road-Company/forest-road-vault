import {defineConfig} from "vitest/config";
import base from "./vitest.config";

/**
 * The BNB Chain website suite. `include` REPLACES the base list (Corrovera BP-W1-09): `mergeConfig` concatenated it, so
 * this config ran every test in the site. `scripts/check-bsc-vitest-listing.mjs` lists what this config selects and
 * fails on any file outside these patterns. Optional scoped coverage tooling must match Vitest 4.1.12; no provider or
 * wallet is contacted.
 */
export const BSC_TEST_INCLUDE = [
  "src/lib/bsc*.test.ts", "src/components/app/Bsc*.test.tsx", "src/components/app/GetUsdfrCard*.test.tsx", "src/components/app/NetworkBanner*.test.tsx",
  "src/components/app/YieldPositionPanel.bsc.test.tsx", "src/components/app/useBscWriteFlow.test.tsx", "src/lib/useBscTokenBalance.test.tsx",
  "src/lib/walletRefusal.test.ts", "src/lib/rpcAlignment.test.ts", "src/lib/morphoMarketActions.test.ts", "src/app/api/bsc/**/*.test.ts",
];
export default defineConfig({...base, test: {...base.test, include: BSC_TEST_INCLUDE,
  coverage: {provider: "v8", reporter: ["text", "json", "json-summary", "html"], reportsDirectory: process.env.BSC_COVERAGE_DIR ?? "coverage/bsc", include: [
    "src/lib/bscNetworks.ts", "src/lib/bscBridge.ts", "src/lib/bscBridgeError.ts", "src/lib/bscBuyQuote.ts", "src/lib/bscBuyWallet.ts", "src/lib/bscBuyClient.ts", "src/lib/bscBuy.server.ts",
    "src/lib/bscBuyStatus.ts", "src/lib/bscBuyStatus.server.ts", "src/lib/bscDepositCalldata.ts", "src/lib/bscWalletConnector.ts", "src/lib/bscRedeem.ts", "src/lib/bscRedeemQuote.ts",
    "src/lib/bscRedeemStatus.ts", "src/lib/bscRedeemStatus.server.ts", "src/lib/bscRedeemFreeze.ts", "src/lib/bscRedeemJournal.ts", "src/lib/bscWrite.ts", "src/lib/bscFeatures.server.ts",
    "src/lib/bscRouteGuard.server.ts", "src/lib/bscWalletRpc.server.ts", "src/lib/bscMorphoMarket.ts", "src/lib/bscMorphoMarketReader.ts", "src/lib/walletRefusal.ts", "src/lib/rpcAlignment.ts",
    "src/components/app/BscBuyPanel.tsx", "src/components/app/BscPositionPanel.tsx", "src/components/app/BscRedeemPanel.tsx", "src/components/app/BscRedeemRequest.tsx",
    "src/components/app/BscMorphoMarketSurface.tsx", "src/components/app/useBscWriteFlow.tsx", "src/components/app/GetUsdfrCard.tsx", "src/components/app/NetworkBanner.tsx",
    "src/lib/wagmi.ts", "src/components/app/YieldPositionPanel.tsx", "src/app/api/bsc/**/route.ts",
  ]},
}});
