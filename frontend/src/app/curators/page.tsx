import type { Metadata } from "next";
import { pageMetadata } from "@/lib/shareCards";
import Link from "next/link";
import { PageShell } from "@/components/site/PageShell";
import {
  Section,
  SectionHead,
  KpiBand,
  CardDeck,
  NumberedRows,
  HighlightBox,
} from "@/components/site/Blocks";
import { CuratorInterestForm } from "./CuratorInterestForm";
import { CuratorVaultSection } from "./CuratorVaultSection";
import { ProtocolScene } from "@/components/site/ProtocolScene";

export const metadata: Metadata = pageMetadata({
  title: "Curators | Forest Road Vault",
  description:
    "Curator capital stands first in line for losses on the Forest Road Vault credit book. How the programme works, what it earns in points, and how to register interest.",
  socialTitle: "Capital that stands first in line | Forest Road Vault",
  path: "/curators",
});

/* COPY RULES. This page describes a programme run under bilateral agreements with Forest Road.
   It states no rate, no yield and no return, and it does not characterise any instrument; the
   agreement governs and counsel clears any addition to this copy (brief Part 0.5, CLAUDE.md
   directive 6). The points figures and their wording are the ones the /points page carries. */

const facts = [
  {
    value: "First",
    label: "in line for losses",
    note: "layer one of the three-layer cascade, ahead of the sGROVE backstop and ahead of sUSDfr",
  },
  {
    value: "5× → 10×",
    label: "points multiple",
    note: "curator source multiple (governance-tunable within bounds), scaling over the fixed 365-day maturity ramp; pauses during a class-loss freeze until reconciled",
  },
  {
    value: "3 months",
    label: "minimum commitment",
    note: "and three months' notice to withdraw, under the agreement",
  },
  {
    value: "Solana and Ethereum",
    label: "subscriptions first",
    note: "Ethereum is live today through the CuratorModule; Solana subscription vault is in devnet preview after Corrovera's 20 Sep external audit, ahead of specialist Solana review and mainnet launch gates; Canton to follow",
  },
] as const;

const role = [
  {
    title: "Capital that absorbs the first dollar of loss",
    body: "Curator capital is posted per collateral class into the CuratorModule on the Ethereum instance. When a facility in that class realises a loss, curator capital absorbs it before the sGROVE backstop and before any sUSDfr holder is impaired. Senior capital is never subordinated to it.",
  },
  {
    title: "It cannot leave from under a live book",
    body: "Withdrawals are capped at each class's on-chain headroom above requiredFirstLoss = max(min(exposure, firstLossTarget), declared defaulted + past-due exposure) (failing closed if the credit book is unreadable) and freeze while any class default freeze or reserve custody incident is open. Resolving a borrower workout does not automatically clear a class default freeze: each freeze increment requires a separate timelocked governance liftDefaultFreeze call. The rules are on chain and the same for every curator, including Forest Road.",
  },
  {
    title: "Forest Road is the anchor curator",
    body: "Forest Road originates, underwrites and services every facility in house and posts first-loss capital from its AnchorCurator Safe. Capital committed through the bilateral programme either funds that anchor position (including via the Solana vault) or, for separately governance-approved Ethereum-native curators, is posted and withdrawn directly in CuratorModule from their own approved wallet.",
  },
];

const steps = [
  {
    label: "Register interest",
    body: "The form below. It records a contact and a preference and commits nothing.",
  },
  {
    label: "Eligibility and identity checks",
    body: "Forest Road confirms eligibility for your jurisdiction and completes know-your-customer checks through its provider. No wallet is approved before this is done.",
  },
  {
    label: "The agreement",
    body: "A bilateral agreement between you and Forest Road sets the commercial terms, the minimum commitment period, the notice period and what happens on a loss. It is the governing document; nothing on this page is.",
  },
  {
    label: "Subscription",
    body: "Ethereum-native curators post USDfr into the CuratorModule, which is live, from this page once governance has approved their wallet for a class. Solana-native curators will subscribe on this page through a dedicated vault program (currently in devnet preview — not mainnet) that records principal, commitment and notice on chain and pays under the agreement; revoking wallet approval blocks new deposits only, while existing committed principal remains subject to treasury draws, separate coupon holds, and undrawn-principal and vault-cash withdrawal limits. Corrovera completed an external review and two re-verifications on 20 September 2026, and specialist Solana review, counsel, and mainnet multisig gates remain required before taking any mainnet deposit.",
  },
];

export default function CuratorsPage() {
  return (
    <PageShell
      bleed
      section="Curators"
      title="Capital that stands first in line"
      lede="Curators commit capital that absorbs losses on the credit book before anyone else. Forest Road runs the programme under bilateral agreements with approved curators. This page describes it and takes registrations of interest; it is not an offer."
      visual={<ProtocolScene scene="risk" />}
    >
      {/* ── The facts, as numbers. ──────────────────────────────────────── */}
      <Section tone="navy">
        <KpiBand items={facts.map((f) => ({ value: f.value, label: f.label, note: f.note }))} preserveLabelCase />
      </Section>

      {/* ── What a curator is, here. ─────────────────────────────────────── */}
      <Section tone="light">
        <SectionHead
          title={
            <>
              A curator is a{" "}
              <span className="display-accent">first-loss investor.</span>
            </>
          }
          lede="The three-layer loss cascade is the protocol's safety spec: curator first-loss, then the sGROVE backstop, then sUSDfr principal, in that order and never inverted. Curator capital is the first layer."
        />
        <CardDeck columns={3} items={role} />
        <p className="mt-10 max-w-[64ch] text-[14px] leading-relaxed text-ink-muted">
          The mechanics are documented in full on{" "}
          <Link href="/how-it-works" className="text-accent underline-offset-4 hover:underline">
            How it works
          </Link>{" "}
          and in the{" "}
          <Link href="/docs" className="text-accent underline-offset-4 hover:underline">
            protocol docs
          </Link>
          ; the live curator position per class is on{" "}
          <Link href="/transparency" className="text-accent underline-offset-4 hover:underline">
            Transparency
          </Link>
          .
        </p>
      </Section>

      {/* ── Points, in the /points page's words. ────────────────────────── */}
      <Section tone="surface">
        <div className="flex flex-col gap-12 lg:flex-row lg:gap-16">
          <div className="lg:w-[42%] lg:flex-none">
            <SectionHead
              title={
                <>
                  Deeper risk earns the{" "}
                  <span className="display-accent">highest multiple.</span>
                </>
              }
            />
          </div>
          <div className="flex-1">
            <p className="max-w-[64ch] text-[14.5px] leading-relaxed text-ink-muted">
              Points track sustained participation. sUSDfr stakers already receive the
              protocol&apos;s variable yield, so their points use a fixed 1× base weight maturing to
              2×. USDfr holders forgo that yield and earn 3× to 6× in lieu of it. Curator
              first-loss capital, which absorbs the very first dollar of any loss, earns the
              most: <span className="text-ink">5× today, maturing to 10× over the fixed 365-day ramp</span>.
              In the on-chain PointsModule, the base accrual rate (<code className="font-mono text-[13px]">rate</code>),
              USDfr multiple (<code className="font-mono text-[13px]">usdfrMult</code>), and curator multiple
              (<code className="font-mono text-[13px]">curatorMult</code>) are bounded and governance-tunable
              going forward (never retroactively); sUSDfr&apos;s 1× relative weight and the 365-day maturity
              ramp are fixed constants.
            </p>
            <p className="mt-4 max-w-[64ch] text-[14.5px] leading-relaxed text-ink-muted">
              Points represent live first-loss capital, not the amount originally posted: when a
              class absorbs a loss, surviving curator positions in that class freeze accrual at the
              loss—permanently forfeiting points during the frozen interval—until a permissionless
              reconciliation call resumes accrual on what remains. Points are not a token, not a
              promise of one, and not an implied return; any future utility is discretionary and
              subject to counsel review.
            </p>
            <div className="mt-8">
              <HighlightBox title="Where the numbers come from">
                The governance-tunable parameters (<code className="font-mono text-[13px]">rate</code>,{" "}
                <code className="font-mono text-[13px]">usdfrMult</code>,{" "}
                <code className="font-mono text-[13px]">curatorMult</code>) and fixed constants
                (sUSDfr 1× relative weight and the 365-day maturity ramp) are enforced by the on-chain
                PointsModule, described on the{" "}
                <Link href="/points" prefetch={false} className="text-accent underline-offset-4 hover:underline">
                  Points
                </Link>{" "}
                page. Positions subscribed through the Solana vault will be scored by the same
                formula from the vault&apos;s own event log and shown separately until the two
                ledgers are reconciled in one index.
              </HighlightBox>
            </div>
          </div>
        </div>
      </Section>

      {/* ── How joining works. ──────────────────────────────────────────── */}
      <Section tone="light">
        <NumberedRows
          headingAs="h2"
          heading="How the programme works."
          aside="Four steps: eligibility and bilateral terms happen off-chain; registration and approved-wallet subscription live below."
          rows={steps}
        />
      </Section>

      {/* ── Your position: the wallet surface for approved curators. ──── */}
      <CuratorVaultSection />

      {/* ── Register interest. ─────────────────────────────────────────── */}
      <Section tone="surface" id="register">
        <div className="flex flex-col gap-12 lg:flex-row lg:gap-16">
          <div className="lg:w-[42%] lg:flex-none">
            <SectionHead
              title="Register interest."
              lede="Tell us where your capital sits and roughly how much. Forest Road follows up on eligibility; terms are settled directly and in writing."
            />
            <div className="mt-8">
              <HighlightBox title="What this is not">
                Not an offer, not a solicitation, and not a place to deposit. Whether any
                instrument in this programme is a security is a matter for counsel; nothing here
                is legal, tax or investment advice.
              </HighlightBox>
            </div>
          </div>
          <div className="flex-1">
            <CuratorInterestForm />
          </div>
        </div>
      </Section>
    </PageShell>
  );
}
