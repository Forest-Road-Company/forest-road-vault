import Image from "next/image";
import Link from "next/link";
import {IS_LOCAL_FORK, IS_TESTNET} from "@/config/contracts";
import {resolveEquityCarryVaults} from "@/lib/equityCarryVault";

/**
 * The closing navy moment: the Vault lockup on a navy band, with the
 * product running head beneath it, matching the Vault decks' running
 * foot ("FOREST ROAD VAULT"). FRAM branding was retired from the site
 * in September 2026.
 */
export function SiteFooter() {
  const equityCarryEnabled = resolveEquityCarryVaults().length > 0;
  return (
    /* A visible rule at the seam: the closing anchor above is also navy, and
       without it the two bands read as one dark mass at a glance. */
    <footer className="site-footer navy-band-deep border-t border-white/20" style={{ viewTransitionName: "site-footer" }}>
      <div className="mx-auto max-w-6xl px-5 py-14">
        <div className="flex flex-col gap-10 lg:flex-row lg:justify-between">
          <div className="max-w-md space-y-4">
            <Image
              src="/brand/forest-road-vault-lockup-white.png"
              alt="Forest Road Vault"
              width={2400}
              height={173}
              sizes="208px"
              className="h-auto w-[208px]"
            />
            <p className="text-[13px] leading-relaxed text-on-navy-faint">
              Forest Road Vault records loans Forest Road originates,
              underwrites, and services on-chain. sUSDfr reflects net book
              performance after fees and losses; returns are variable and
              capital is at risk. Token characterization is a
              matter for counsel; nothing on this site is legal, tax, or
              investment advice, or an offer of securities.
            </p>
          </div>

          {/* The three link columns sit beside a max-w-md paragraph, but only from lg: at tablet
              widths the row left the third column past the viewport edge ("Community" was cut
              off), so the footer stacks until there is room. The gap grows with the width and a
              column is never narrower than its own text. */}
          <div className="grid grid-cols-2 gap-x-8 gap-y-8 text-[13px] sm:grid-cols-3 sm:gap-y-2 lg:gap-x-16 [&>div]:min-w-max">
            <div className="space-y-0.5">
              <p className="running-head text-on-navy-accent">Protocol</p>
              <Link href="/how-it-works" className="block py-1 text-on-navy-muted hover:text-on-navy">
                How it works
              </Link>
              <Link href="/sectors" className="block py-1 text-on-navy-muted hover:text-on-navy">
                Sectors
              </Link>
              <Link href="/transparency" className="block py-1 text-on-navy-muted hover:text-on-navy">
                Transparency
              </Link>
              <Link href="/docs" className="block py-1 text-on-navy-muted hover:text-on-navy">
                Docs
              </Link>
              <Link href="/points" prefetch={false} className="block py-1 text-on-navy-muted hover:text-on-navy">
                Points
              </Link>
              <Link href="/markets" className="block py-1 text-on-navy-muted hover:text-on-navy">
                Borrow &amp; lend
              </Link>
              {equityCarryEnabled ? (
                <Link
                  href="/equity-carry"
                  prefetch={false}
                  className="block py-1 text-on-navy-muted hover:text-on-navy"
                >
                  Equity Carry
                </Link>
              ) : null}
              <Link href="/curators" className="block py-1 text-on-navy-muted hover:text-on-navy">
                Curators
              </Link>
              <Link href="/app" className="block py-1 text-on-navy-muted hover:text-on-navy">
                App
              </Link>
            </div>
            <div className="space-y-0.5">
              <p className="running-head text-on-navy-accent">Legal</p>
              <Link href="/legal" className="block py-1 text-on-navy-muted hover:text-on-navy">
                Disclosures
              </Link>
              <Link href="/risk" className="block py-1 text-on-navy-muted hover:text-on-navy">
                Risk factors
              </Link>
              <Link href="/terms" className="block py-1 text-on-navy-muted hover:text-on-navy">
                Terms
              </Link>
            </div>
            <div className="space-y-0.5">
              <p className="running-head text-on-navy-accent">Community</p>
              {/* External destinations: plain anchors, not next/link, off-origin URLs are never
                  client-side navigations, so Link adds nothing and obscures the intent. */}
              <a
                href="https://discord.com/invite/swXQWqrAgf"
                target="_blank"
                rel="noreferrer noopener"
                className="block py-1 text-on-navy-muted hover:text-on-navy"
              >
                Discord
              </a>
              <a
                href="https://x.com/forestroadvault"
                target="_blank"
                rel="noreferrer noopener"
                className="block py-1 text-on-navy-muted hover:text-on-navy"
              >
                X
              </a>
            </div>
          </div>
        </div>

        <div className="mt-12 flex flex-col gap-3 border-t border-on-navy-line pt-6 md:flex-row md:items-baseline md:justify-between">
          <p className="text-[11px] font-medium uppercase tracking-[0.16em] text-on-navy-faint">
            Forest Road Vault
          </p>
          <p className="max-w-3xl text-[13px] leading-relaxed text-on-navy-faint md:text-right">
            {IS_LOCAL_FORK
              ? "LOCAL FORK PREVIEW: local sandbox transactions have no real-world value. A separate Ethereum mainnet contract deployment exists; this local preview does not establish that any product or entry path is open."
              : IS_TESTNET
                ? "SEPOLIA PREVIEW: test assets have no value. A separate Ethereum mainnet contract deployment exists; this preview does not establish that any product or entry path is open."
                : "ETHEREUM CONTRACTS DEPLOYED: deployment does not mean every product or entry path is open. Smart-contract, liquidity, credit, legal, oracle, governance, and operational risks remain."}
          </p>
        </div>
      </div>
    </footer>
  );
}
