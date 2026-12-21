import fs from "node:fs";
import path from "node:path";
import type { Metadata } from "next";
import { pageMetadata } from "@/lib/shareCards";
import Link from "next/link";
import { notFound } from "next/navigation";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { AuditFindingsList } from "@/components/site/AuditFindings";
import { AUDITS, auditBySlug } from "@/content/audits";

export const dynamicParams = false;

export function generateStaticParams() {
  return AUDITS.map((a) => ({ slug: a.slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const audit = auditBySlug(slug);
  if (!audit) notFound();
  return pageMetadata({
    title: `${audit.title} | Forest Road Vault`,
    description: audit.summary,
    path: `/docs/audit/${slug}`,
  });
}

function readAudit(file: string): string {
  const full = path.join(process.cwd(), "src/content/docs", file);
  const md = fs.readFileSync(full, "utf8");
  // Drop the leading H1 (the page header renders the title itself).
  return md.replace(/^#\s+.*(\r?\n)+/, "");
}

export default async function AuditReportPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const audit = auditBySlug(slug);
  if (!audit) notFound();

  const markdown = readAudit(audit.file);
  const idx = AUDITS.findIndex((a) => a.slug === slug);
  // AUDITS is newest-first, so the "next" link walks backwards in time.
  const older = AUDITS[idx + 1];

  return (
    <div className="mx-auto max-w-3xl px-5 py-20">
      {/* Round and date do wayfinding work in a dated register, so they live
          in the trail rather than sitting as a kicker above the heading. */}
      <nav aria-label="Breadcrumb">
        <ol className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <li>
            <Link
              href="/docs/audit"
              className="running-head inline-flex min-h-[24px] items-center transition-colors hover:text-ink"
            >
              Audit register
            </Link>
          </li>
          <li aria-hidden className="running-head">
            /
          </li>
          <li>
            <span aria-current="page" className="running-head text-accent">
              {audit.eyebrow} · {audit.dateLabel}
            </span>
          </li>
        </ol>
      </nav>
      <div className="rule-head mt-3" />
      <h1 className="display mt-10 [overflow-wrap:anywhere] text-[31px] leading-[1.1] text-ink md:text-[46px]">
        {audit.title}
      </h1>

      <div className="mt-8 rounded-card border border-line bg-accent-faint/60 p-5">
        <p className="text-[13.5px] leading-relaxed text-ink-muted">
          {audit.external ? (
            <>
              <strong className="text-ink">External review.</strong> This review was
              conducted by a party other than Forest Road. What the engagement did and did
              not cover is set out under Method and in the report itself, the limits of a
              review bear on what its findings are worth, and should be read alongside them.
              It does not by itself authorize a production launch.
            </>
          ) : (
            <>
              <strong className="text-ink">Internal review.</strong> This is an internal
              engineering review of source, not an independent external audit, and it does
              not by itself authorize a production launch.
            </>
          )}{" "}
          It reviews the source at the baseline below, which is not necessarily identical to
          the code deployed on any network. Forest Road Vault V2 (including LMV Stage 2, executed
          6 December 2026, and the 13 December 2026 US 30/360 accrual and Step 0 sUSDfr upgrades)
          is live on Ethereum mainnet alongside Yield Network Vault v5.0 (deployed live 13 December
          2026; Option A Phase 2 live 20 December 2026) and the Equity-Carry Vaults (frQQQ &amp; frSPY,
          deployed live 20 December 2026; permissionless Uniswap v4 deposit routing live 21 December 2026); BNB Smart Chain Buy, Curve, 1:1 Primary Mint, 1:1 Redeem, and
          Morpho Lending opened live on forestroadvault.com on 11 December 2026 (BNB Chain Morpho
          Borrowing remains off pending liquidity); Base and Solana LayerZero V2 bridges, rate
          feeds, and keepers are live on-chain while their website switches remain off pending final
          web sign-off; and the separate Solana curator vault remains on devnet. See{" "}
          <Link href="/docs/status" className="u-link text-accent">
            Live deployment status
          </Link>{" "}
          for current state. An open finding applies only to the product, version and deployment
          state named by this review. Each review&apos;s scope bounds what its clean result is
          worth. Nothing here is a securities-law representation; token characterization is a
          matter for counsel.
        </p>
      </div>

      {audit.date < "2026-09-01" ? (
        <div className="mt-4 rounded-card border border-line bg-surface p-4 text-[13px] leading-relaxed text-ink-muted">
          <strong className="text-ink">Historical Ethereum V1 snapshot.</strong> This review predates
          the September 2026 Ethereum V2 deployment that superseded V1. Present-tense statements in
          the archived narrative below describe the state on {audit.dateLabel}; see{" "}
          <Link href="/docs/status" className="u-link text-accent">
            Live deployment status
          </Link>{" "}
          and the newer V2 reviews in the{" "}
          <Link href="/docs/audit" className="u-link text-accent">
            Audit register
          </Link>{" "}
          for current mainnet state.
        </div>
      ) : null}

      <dl className="mt-8 grid gap-x-8 gap-y-4 sm:grid-cols-2">
        <Meta term="Scope" value={audit.scope} />
        <Meta term="Method" value={audit.method} />
        {audit.baseline ? <Meta term="Reviewed baseline" value={audit.baseline} mono /> : null}
        {audit.archive ? (
          <Meta term={audit.external ? "Report archive" : "Internal report"} value={audit.archive} mono />
        ) : null}
      </dl>

      <h2 className="display mt-12 border-t border-line pt-6 text-[25px] leading-tight text-ink">
        Findings and remediation history
      </h2>
      <AuditFindingsList findings={audit.findings} />

      <article className="doc-prose mt-12">
        {/* Raw HTML is explicitly discarded. react-markdown also applies a safe URL transform,
            so repository prose cannot inject script URLs or executable markup into the site. */}
        <ReactMarkdown skipHtml
          remarkPlugins={[remarkGfm]}
          components={{
            table: ({children}) => (
              <div className="overflow-x-auto">
                <table>{children}</table>
              </div>
            ),
          }}
        >
          {markdown}
        </ReactMarkdown>
      </article>

      {older ? (
        <Link
          href={`/docs/audit/${older.slug}`}
          className="mt-16 flex items-center justify-between rounded-card border border-line bg-raised/70 p-5 transition-colors hover:border-accent/50 hover:bg-raised"
        >
          <span>
            <span className="text-[11px] font-semibold uppercase tracking-[0.2em] text-ink-faint">
              Earlier round
            </span>
            <span className="mt-1 block text-[15px] font-medium text-ink">
              {older.title}
            </span>
          </span>
          <span className="text-accent">→</span>
        </Link>
      ) : null}
    </div>
  );
}

function Meta({
  term,
  value,
  mono,
}: {
  term: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-semibold uppercase tracking-[0.2em] text-ink-faint">
        {term}
      </dt>
      <dd
        className={
          mono
            ? "mt-1 break-all font-mono text-[12px] leading-relaxed text-ink-muted"
            : "mt-1 [overflow-wrap:anywhere] text-[13.5px] leading-relaxed text-ink-muted"
        }
      >
        {value}
      </dd>
    </div>
  );
}
