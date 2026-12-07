import type {Metadata} from "next";
import {notFound} from "next/navigation";
import {IS_LOCAL_FORK} from "@/config/contracts";
import {pageMetadata} from "@/lib/shareCards";
import {ynVaultAddress, ynVaultBuildEnabled} from "@/lib/yieldNetworkVault";
import {PageShell} from "@/components/site/PageShell";
import {YieldNetworkVaultSurface} from "@/components/app/YieldNetworkVaultSurface";

export function generateMetadata(): Metadata {
  if (!ynVaultBuildEnabled() || !ynVaultAddress()) {
    if (!IS_LOCAL_FORK) {
      notFound();
    }
  }
  return pageMetadata({
    title: "Yield Network Vault | Forest Road Vault",
    description:
      "Dedicated Yield Network (YN) deposit vault over sUSDfr featuring a 90-day fixed-rate launch term (14% / 13% / 12% p.a. with Sylva shortfall coverage and excess-yield retention), normal variable sUSDfr target yield thereafter, and canonical 21-day minimum FIFO RedemptionQueue withdrawals.",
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

  return (
    <PageShell
      section="Partner Deposit Vault · Yield Network"
      title="Yield Network deposit vault"
      lede="Dedicated USDC entry into Forest Road Vault's sUSDfr with a global 90-day fixed-rate launch term (14% Days 1–30, 13% Days 31–60, 12% Days 61–90): shortfalls below the fixed rate are covered by Sylva's isolated non-recourse USDC escrow, and excess sUSDfr yield above the fixed rate is retained by Forest Road. From Day 91 onward, positions pass through normal variable sUSDfr yield (~12% net variable target; variable and not guaranteed) with canonical 21-day minimum FIFO RedemptionQueue withdrawals."
    >
      <YieldNetworkVaultSurface />
    </PageShell>
  );
}
