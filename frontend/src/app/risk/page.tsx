import type { Metadata } from "next";
import { PageShell } from "@/components/site/PageShell";
import {
  Section,
  SectionHead,
  NumberedRows,
  CardDeck,
  HighlightBox,
} from "@/components/site/Blocks";
import {IS_MAINNET} from "@/config/contracts";
import { pageMetadata } from "@/lib/shareCards";
import { ProtocolScene } from "@/components/site/ProtocolScene";

export const metadata: Metadata = pageMetadata({
  title: "Risk factors | Forest Road Vault",
  description: "Understand the credit, liquidity, contract, regulatory and collateral risks before interacting with Forest Road Vault.",
  card: "risk",
  socialDescription: "The material assumptions and failure modes to understand before interacting with Forest Road Vault.",
  path: "/risk",
});

/**
 * Risk copy is disclosure material and is reproduced verbatim. The grouping
 * below is presentational only: the attestation assumption is pulled out
 * because the text itself calls it the primary one, class-specific risks are
 * separated from protocol-level ones, and nothing is reworded or dropped.
 */

const ATTESTATION = {
  name: "The primary trust assumption",
  detail:
    "On-chain state reflects what authorized attesters assert about off-chain legal facts. A false attestation or compromised attester key means the protocol acts on false information.",
};

const protocolRisks = [
  {
    label: "Credit risk",
    body: "Borrowers may fail to repay. Ordinary facility credit losses draw first from that loan's own class curator first-loss pool, then the shared sGROVE coverage reserve, and then sUSDfr principal (whereas reserve custody incidents via absorbGlobalLoss and impaired direct USDfr exits can draw globally across curator classes). Losses beyond both junior layers impair sUSDfr depositor principal, and an extreme loss above vested sUSDfr assets can leave direct USDfr redemptions sub-par.",
  },
  {
    label: "Liquidity timing",
    body: "The underlying is illiquid, amortizing credit. sUSDfr exits go through a redemption queue that settles in USDfr (converting USDfr to USDC is a separate KYC-gated step): each request waits out a governed minimum hold (currently 21 days, configurable 21–180 days), cannot be cancelled, and then fills first in, first out as settlement-qualified idle cash allows, which may take several daily settlements. Instant USDfr-to-USDC redemption is limited to idle reserves. Do not stake capital you may need on demand.",
  },
  {
    label: "Smart-contract risk",
    body: "Contracts can contain defects despite testing, invariant fuzzing, and security reviews. Reviews and monitoring reduce, but do not eliminate, this risk.",
  },
  {
    label: "Regulatory risk",
    body: "The regulatory treatment of tokenized credit instruments is unsettled and varies by jurisdiction. Access is KYC-gated and jurisdiction-restricted; rules may change adversely after launch.",
  },
  {
    label: "Secondary-market & workout execution risk",
    body: "Default recovery for the receivable-backed sectors depends on off-chain legal enforcement, UCC sale, escrow action, and selling assigned receivables into secondary markets whose prices, timing, and depth vary. On-chain default and remedy events record and trigger the workout state; they do not automatically execute off-chain collateral realization.",
  },
  {
    label: "Zero-recovery exit pricing & past-due exit hold",
    body: "Under LMV Stage 2 exit-integrity controls (ConservativeExitImpairmentSource, active since 6 December 2026), share-destroying sUSDfr exits and redemption-queue settlement are held while any facility has unresolved past-due exposure. Once a defaulted loan must be priced for queued redemptions, exits ALWAYS use DefaultManager's zero-recovery credit-book impairment mark; any governance-published recovery assessment in AssessedImpairmentSource applies strictly to performance-fee accounting (floored at the conservative senior mark) and does not lower queued exit impairment. No recovery top-up is deployed or promised on mainnet; any future top-up would require separate approval and funding.",
  },
  {
    label: "Third-party lending markets (Morpho Blue, Kamino, Jupiter)",
    body: "Borrowers posting sUSDfr as collateral on Morpho Blue (Ethereum, BNB Chain, or Base) or planned Solana lending venues face liquidation if debt exceeds the market's liquidation LTV as interest accrues or sUSDfr exit value falls. Lenders face withdrawal illiquidity when utilization is high and bad-debt loss if collateral cannot be liquidated in time. On remote chains, relayed sUSDfr price feeds freeze or expire if cross-chain updates halt.",
  },
  {
    label: "Cross-chain bridge, oracle-relay, and pool risk",
    body: "Bridging sUSDfr or stablecoins across Ethereum, BNB Chain, Base, and Solana depends on third-party messaging protocols (LayerZero V2 DVNs and Circle CCTP), remote rate-feed relayers, and secondary liquidity venues (Uniswap, Curve, Meteora). Message delays, relayer downtime, pool depegs, slippage, or smart-contract failures on any linked chain can delay settlement or cause loss.",
  },
];

const classRisks = [
  {
    title: "Per-sector asset risk",
    body: "Media receivables carry payment-timing, audit/clawback, obligor-counterparty, and secondary-price risk. Renewables carry construction/completion risk.",
  },
  {
    title: "Related-party exposure (Digital Assets & Renewables facility 16)",
    body: `The digital-assets sector lends to Forest Road's own trading subsidiary, and Renewables facility 16 (USD 500,000 mixed cash+PIK, funded 30 November 2026) is also a related-party facility. Forest Road is simultaneously originator, servicer, and borrower-affiliate for those exposures, a structural conflict of interest. It is mitigated by arm's-length terms, on-chain concentration caps, conservative collateral and dynamic LTV rules, and plain disclosure. ${IS_MAINNET ? "Their approval does not eliminate the conflict; both remain subject to ongoing review." : "It must be expressly considered in the launch economic review."}`,
  },
  {
    title: "Crypto-collateral volatility (Digital Assets sector)",
    body: "Unlike the receivable-backed sectors, the digital-assets sector is secured by liquid, price-volatile crypto positions that can gap through margin levels faster than remedies execute. On-chain margin calls, cures, and liquidations also enforce strict valuation freshness windows (stale marks cannot trigger on-chain MTM transitions until a fresh 2-of-n valuation is attested). Valuation freshness rules, conservative LTV, and rapid liquidation paths reduce, but do not eliminate, this risk.",
  },
];

export default function RiskPage() {
  return (
    <PageShell
      bleed
      section="Risk"
      title="Risk factors"
      lede="These are the material risks. The documentation covers each one in depth."
      heroTone="forest"
      visual={<ProtocolScene scene="risk" />}
    >
      {/* ── The primary trust assumption, given its own band. ───────────── */}
      {/* The callout sits under the headline in the left column rather than
          below the detail on the right: a two-word headline at display scale
          left the left half of this band empty. */}
      <Section tone="navy">
        <div className="flex flex-col gap-10 lg:flex-row lg:gap-20">
          <div className="lg:w-[36%] lg:flex-none">
            <SectionHead tone="navy" title={ATTESTATION.name} />
            <div className="mt-9">
              <HighlightBox tone="navy">
                Every other risk on this page sits downstream of this one. If
                the attested facts are wrong, the on-chain record is wrong, and
                the remedies below execute against a position that does not
                exist as described.
              </HighlightBox>
            </div>
          </div>
          <div className="flex-1">
            <p className="max-w-[62ch] text-[19px] leading-relaxed text-on-navy-muted">
              {ATTESTATION.detail}
            </p>
          </div>
        </div>
      </Section>

      {/* ── Protocol-level risks: numbered register. ────────────────────── */}
      <Section tone="surface">
        <SectionHead
          title="Risks that apply across the whole book."
        />
        <NumberedRows
          heading="Eight that affect depositors and market participants."
          aside={
            <>
              These are structural to the design rather than to any one
              sector. None of them is eliminated by the loss
              cascade. The cascade governs the order in which losses land,
              not whether they occur.
            </>
          }
          rows={protocolRisks}
        />
      </Section>

      {/* ── Class-specific risks: three cards, three columns, no orphan. ── */}
      <Section tone="light">
        <SectionHead
          title="Risks that attach to particular collateral."
          lede="Each sector carries its own risks, set out in full on its own page. The related-party exposure has its own entry below."
        />
        <CardDeck columns={3} items={classRisks} />
      </Section>
    </PageShell>
  );
}
