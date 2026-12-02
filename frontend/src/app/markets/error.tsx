"use client";

import Link from "next/link";

export default function MarketsRouteError({
  error,
  reset,
}: {
  error: Error & {digest?: string};
  reset: () => void;
}) {
  return (
    <div className="mx-auto max-w-2xl px-5 py-24">
      <div className="panel space-y-5 p-8">
        <p className="running-head text-accent">Borrow &amp; lend</p>
        <h1 className="display text-[28px] leading-tight text-ink">
          The market console could not be displayed.
        </h1>
        <p className="text-[14px] leading-relaxed text-ink-muted">
          No market position was modified by this error. Retry loading the console, or inspect your
          position directly on the relevant block explorer if a transaction was already signed.
        </p>
        {error?.digest ? (
          <p className="font-mono text-[11px] text-ink-faint">Reference: {error.digest}</p>
        ) : null}
        <div className="flex flex-wrap gap-3 pt-2">
          <button
            type="button"
            onClick={() => reset()}
            className="rounded-pill bg-accent px-5 py-2.5 text-[13px] font-semibold text-raised transition-transform hover:scale-[1.02]"
          >
            Retry markets view
          </button>
          <Link
            href="/app"
            className="rounded-pill border border-line bg-surface px-5 py-2.5 text-[13px] font-medium text-ink transition-colors hover:border-accent/50"
          >
            Go to vault app
          </Link>
        </div>
      </div>
    </div>
  );
}
