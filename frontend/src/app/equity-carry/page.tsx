import type {Metadata} from "next";
import {notFound} from "next/navigation";
import {PageShell} from "@/components/site/PageShell";
import {EquityCarryVaultSurface} from "@/components/app/EquityCarryVaultSurface";
import {resolveEquityCarryVaults} from "@/lib/equityCarryVault";
import {pageMetadata} from "@/lib/shareCards";

export const dynamic = "force-dynamic";

export function generateMetadata(): Metadata {
  const vaults = resolveEquityCarryVaults();
  if (vaults.length === 0) {
    notFound();
  }
  return pageMetadata({
    title: "Equity-Carry Vaults (frQQQ & frSPY) | Forest Road Vault",
    description:
      "Get paid to own Nasdaq-100 (frQQQ) or S&P 500 (frSPY) exposure while your capital earns institutional private-credit yield underneath.",
    path: "/equity-carry",
    robots: {index: false, follow: false},
  });
}

export default function EquityCarryVaultPage() {
  const vaults = resolveEquityCarryVaults();
  if (vaults.length === 0) {
    notFound();
  }

  return (
    <PageShell
      section="Equity-Carry Vaults"
      title="Get paid to own equities."
      lede="Hold Nasdaq-100 (frQQQ) or S&P 500 (frSPY) exposure while your USDC earns institutional private-credit yield underneath. Deposit once; Forest Road handles best-execution routing, automatic TWAP slicing, and risk protection on-chain. Yields and equity returns are variable and not guaranteed."
    >
      <EquityCarryVaultSurface vaultAddress={vaults[0]!.address} vaults={vaults} />
    </PageShell>
  );
}
