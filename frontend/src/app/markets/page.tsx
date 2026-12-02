import type {Metadata} from "next";
import {PageShell} from "@/components/site/PageShell";
import {ProtocolScene} from "@/components/site/ProtocolScene";
import {MarketsSurface} from "@/components/app/MarketsSurface";
import {
  baseMorphoBuildEnabled,
  bscMorphoBuildEnabled,
  solanaMarketsBuildEnabled,
} from "@/lib/multichainFlags";
import {pageMetadata} from "@/lib/shareCards";

const anyRemoteMarket =
  bscMorphoBuildEnabled() || baseMorphoBuildEnabled() || solanaMarketsBuildEnabled();

export const metadata: Metadata = pageMetadata({
  title: "Borrow & lend | Forest Road Vault",
  description: anyRemoteMarket
    ? "Lend stablecoins or borrow against sUSDfr across Forest Road's Ethereum and supported multichain markets."
    : "Lend USDC or borrow it against sUSDfr in Forest Road’s Ethereum market on Morpho.",
  card: "markets",
  path: "/markets",
});

export default function MarketsPage() {
  const multichain =
    bscMorphoBuildEnabled() || baseMorphoBuildEnabled() || solanaMarketsBuildEnabled();
  return <PageShell section="Borrow & lend" title="Put your capital to work."
    lede={multichain
      ? "Lend stablecoins to supported markets, or use sUSDfr as collateral to borrow with variable rates and live oracle safeguards."
      : "Lend USDC to the market, or use sUSDfr as collateral to borrow USDC. Manage your position directly on Morpho, with variable rates and Ethereum settlement."}
    visual={<ProtocolScene scene="markets" />}>
    <MarketsSurface />
  </PageShell>;
}
