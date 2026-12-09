import type { Metadata } from "next";
import { pageMetadata } from "@/lib/shareCards";
import { PageShell } from "@/components/site/PageShell";
import { ProtocolScene } from "@/components/site/ProtocolScene";
import {
  Section,
  SectionHead,
  NumberedRows,
  FramTable,
} from "@/components/site/Blocks";

export const metadata: Metadata = pageMetadata({
  title: "How it works | Forest Road Vault",
  description:
    "How Forest Road Vault works: depositors provide capital through USDfr and sUSDfr, borrowers are financed against specific, named collateral, and each loan is kept in sync between its legal record and the chain.",
  socialTitle: "How the Vault works | Forest Road Vault",
  path: "/how-it-works",
});

const depositorSteps = [
  { label: "Connect & verify", body: "Connect a wallet. Minting USDfr and redeeming it for USDC are KYC-gated; holding, transferring and staking are open to any wallet that is not sanctions- or jurisdiction-blocked." },
  { label: "Mint USDfr", body: "Deposit USDC, receive USDfr 1:1. Idle reserves are held as USDC and earn nothing until lent." },
  { label: "Stake to sUSDfr", body: "Deposit USDfr into the ERC-4626 vault and receive sUSDfr shares at the current exchange rate." },
  { label: "Net performance accrues", body: "Recognized loan interest affects the exchange rate as it accrues, after protocol fees. Credit losses can lower the per-share rate. Returns are variable." },
  { label: "Redeem via the queue", body: "Request redemption. Each request waits out a 21-day minimum hold, cannot be cancelled, then fills first in, first out in daily settlements as idle cash allows. Claim the USDfr, then redeem it for USDC." },
];

const borrowerSteps = [
  { label: "Apply & underwrite", body: "Forest Road underwrites each facility in-house. Sectors set LTV, maturity, and concentration limits on-chain; the interest rate and payment terms are signed per facility." },
  { label: "Legal wrapper executes", body: "Off-chain: the receivable is assigned, the UCC-1 lien is filed, escrow is funded. Each fact is recorded on-chain by authorized attesters: named parties who certify off-chain facts to the contracts." },
  { label: "Synchronized NFT mint", body: "Each loan is recorded on-chain as an identified position, the loan NFT. It mints only when every required off-chain attestation and every on-chain condition holds, and escrow cannot release before it exists." },
  { label: "Funding & servicing", body: "Capital deploys against the identified facility. Repayments route automatically through a fixed order of priority written into the contract." },
  { label: "Repayment or remedy", body: "At maturity the facility repays and closes. In default, authorized attesters record the default on-chain and initiate on-chain freeze and remedy state while off-chain legal enforcement (such as UCC collateral sale, escrow claims, or negotiated workout) proceeds separately; mark-to-market valuations used for collateral triggers must also satisfy on-chain freshness bounds." },
];

const feeRows = [
  { label: "Origination fee", value: "2% of funded principal, charged once when a facility is funded. Timelocked governance may change it prospectively, up to a 10% cap." },
  { label: "Share of interest", value: "10% of the interest each facility earns; the balance goes to sUSDfr stakers. Timelocked governance may change it prospectively, up to a 20% cap." },
  { label: "Performance fee", value: "10% of vault profit above one protocol-wide high-water mark. Timelocked governance may change this prospectively, up to a 20% cap." },
  { label: "Management fee", value: "Starts at 0%. May change prospectively up to 2% per 365-day year. Each change locks in fees owed at the old rate first." },
  { label: "How fees are paid", value: "Vault fees mint shares to the protocol rather than remove backing assets." },
  { label: "High-water mark", value: "Global, not personal to your entry price. Enter during a drawdown and you share fee-free recovery to the old peak. Crystallized fees are not clawed back after a later loss." },
];

export default function HowItWorksPage() {
  return (
    <PageShell
      bleed
      section="How it works"
      title="How the Vault works"
      lede="Depositors provide capital through two tokens. Borrowers are financed against specific, named collateral. Between them sits a dual record: legally enforceable off-chain, visible on-chain, kept in sync."
      visual={<ProtocolScene scene="lifecycle" />}
    >
      {/* ── Depositor flow: numbered rows on the light field. ───────────── */}
      <Section tone="surface">
        <SectionHead
          title="How net performance reaches sUSDfr"
          lede="USDfr is backed by reserves and deployed loan principal. Stake USDfr into sUSDfr for exposure to the Vault's net book performance after fees and losses."
        />
        <NumberedRows
          heading="The depositor path, end to end."
          aside={
            <>
              Minting and redeeming USDfr are KYC-gated. Holding, transferring
              and staking are open to any wallet that is not sanctions- or
              jurisdiction-blocked. sUSDfr exits wait out a 21-day minimum hold,
              then settle first in, first out, paced by the cash the book
              holds.
            </>
          }
          rows={depositorSteps}
        />
      </Section>

      {/* ── Borrower flow: same content shape, inverted tone, so the two
             halves of the system read as counterparts rather than a
             repeated block. ─────────────────────────────────────────────── */}
      <Section tone="navy">
        <SectionHead
          tone="navy"
          title="How loans are made"
          lede="No blind pool. Every facility is an identified borrower against a perfected claim, with a documented remedy path that executes on default."
        />
        <NumberedRows
          tone="navy"
          heading="The borrower path, end to end."
          aside={
            <>
              The loan NFT and the legal wrapper are gated on each other. The
              NFT cannot mint until every required attestation is on-chain, and
              escrow cannot release until the NFT exists. A facility cannot
              be funded on one record alone.
            </>
          }
          rows={borrowerSteps}
        />
      </Section>

      {/* ── Fees: a navy-header table, not another prose slab. ──────────── */}
      <Section tone="light">
        <SectionHead
          title="What the protocol takes, and when."
          lede="Fees apply to what the book has actually earned, as it accrues, never to projections. Every rate below is prospective and capped. Final fees are set in definitive documents and may vary by sector and facility."
        />
        <FramTable caption="Fee stack: sUSDfr" rows={feeRows} />
      </Section>

      {/* ── Dual record: split composition, not a full-width box. ───────── */}
      <Section tone="surface">
        <div className="flex flex-col gap-12 lg:flex-row lg:gap-20">
          <div className="lg:w-[42%] lg:flex-none">
            <SectionHead
              title={
                <>
                  Two records,{" "}
                  <span className="display-accent">always in step.</span>
                </>
              }
            />
          </div>
          <div className="flex-1">
              <p className="max-w-[68ch] text-[15.5px] leading-relaxed text-ink-muted">
                Every facility exists in two synchronized records. Off-chain: an
                SPV holds the position, the security interest is perfected
                (UCC-1 and assignment), cash moves through escrow and controlled
                accounts. On-chain: the loan NFT is the position of record, the
                lender register is reconstructable from events, and the payment
                waterfall runs automatically. Neither side may advance without
                the other during origination: the NFT cannot mint until the
                legal facts are attested, and escrow cannot release until the
                NFT exists. In default, on-chain default and remedy events
                record the event, freeze the facility, and gate on-chain
                accounting (subject to valuation freshness bounds for
                mark-to-market triggers), while off-chain UCC sale, escrow
                enforcement, and realized cash recovery proceed separately and
                are attested back on-chain as they occur.
              </p>
          </div>
        </div>
      </Section>
    </PageShell>
  );
}
