import type {Metadata} from "next";
import {notFound} from "next/navigation";
import {IS_LOCAL_FORK, IS_MAINNET} from "@/config/contracts";
import {pageMetadata} from "@/lib/shareCards";
import {ynVaultAddress, ynVaultBuildEnabled} from "@/lib/yieldNetworkVault";
import {isYnPointsEnabled} from "@/lib/ynPointsFlag.server";
import {PageShell} from "@/components/site/PageShell";
import {YieldNetworkVaultSurface} from "@/components/app/YieldNetworkVaultSurface";

// CRV-YN5-02: Render dynamically so runtime YN_POINTS_ENABLED switches never diverge from /api/points/*.
export const dynamic = "force-dynamic";

export function generateMetadata(): Metadata {
  if (!ynVaultBuildEnabled() || !ynVaultAddress()) {
    if (!IS_LOCAL_FORK) {
      notFound();
    }
  }
  return pageMetadata({
    title: "Yield Network Vault | Forest Road Vault",
    description:
      "Dedicated Yield Network (YN) deposit vault over sUSDfr featuring a cumulative 90-day one-way yield floor (14% / 13% / 12% p.a. via Sylva's isolated USDC escrow) with 100% upside pass-through above the floor, normal variable sUSDfr yield thereafter, and canonical 21-day minimum FIFO RedemptionQueue withdrawals.",
    path: "/yn",
    robots: {index: false, follow: false},
  });
}

export default function YieldNetworkVaultPage() {
  if (!ynVaultBuildEnabled() || !ynVaultAddress()) {
    if (!IS_LOCAL_FORK) {
      notFound();
    }
  }
  const ynPointsEnabled = IS_MAINNET && Boolean(ynVaultAddress()) && isYnPointsEnabled();

  return (
    <PageShell
      section="Partner Deposit Vault · Yield Network"
      title="Yield Network deposit vault"
      lede="Dedicated USDC entry into Forest Road Vault's sUSDfr with a global 90-day one-way yield floor (14% Days 1–30, 13% Days 31–60, 12% Days 61–90): cumulative shortfalls below the floor are covered by Sylva's isolated non-recourse USDC escrow, while 100% of sUSDfr yield above the floor passes through to depositors. From Day 91 onward, positions continue passing through normal variable sUSDfr yield (~12% net variable target; variable and not guaranteed) with canonical 21-day minimum FIFO RedemptionQueue withdrawals."
    >
      <YieldNetworkVaultSurface ynPointsEnabled={ynPointsEnabled} />
    </PageShell>
  );
}
