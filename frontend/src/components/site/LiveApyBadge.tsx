"use client";

import Link from "next/link";
import {formatAsOfUtcLabel, formatYieldPercent} from "@/lib/liveYield";
import {useLiveYield} from "@/components/site/useLiveYield";

interface LiveApyBadgeProps {
  readonly variant: "nav" | "mobile-strip" | "drawer";
  readonly isAppRoute?: boolean;
  readonly onClick?: () => void;
}

/**
 * Continuously visible live sUSDfr APY indicator rendered inside SiteNav across every route
 * of forestroadvault.com so non-depositors can immediately see expected yield anywhere on the site.
 *
 * Uses `/api/yield` (CDN-cached 60s server multicall — zero browser RPC calls), honestly
 * frames yield as current variable indicative net APY (not guaranteed), and clears the green
 * current state to an explicit amber stale indicator + timestamp if a refresh fails or expires.
 */
export function LiveApyBadge({variant, isAppRoute = false, onClick}: LiveApyBadgeProps) {
  const yieldState = useLiveYield();
  const data = yieldState.phase === "ready" ? yieldState.data : null;
  const isStale = yieldState.phase === "ready" && yieldState.stale;
  const netLabel = formatYieldPercent(data?.netApyBps ?? null);
  const grossLabel = formatYieldPercent(data?.grossSeniorApyBps ?? null);
  const asOfLabel = formatAsOfUtcLabel(data?.asOfIso);
  const hasValue = data !== null && data.netApyBps !== null;
  const dotClass = hasValue ? (isStale ? "bg-warn" : "bg-ok") : "bg-accent-light";

  const tooltip = hasValue
    ? isStale
      ? `Stale indicative net sUSDfr APY: ${netLabel} (${grossLabel} gross senior after Waterfall fee; refresh failed or expired; as of ${asOfLabel ?? data.asOfIso}, block ${data.asOfBlock}).`
      : `Current indicative net sUSDfr APY: ${netLabel} (${grossLabel} gross senior after Waterfall fee; as of ${asOfLabel ?? data.asOfIso}, block ${data.asOfBlock}; variable, not guaranteed).`
    : "Current indicative net sUSDfr APY from live on-chain performing credit facilities (variable, not guaranteed).";

  if (variant === "mobile-strip") {
    return (
      <div className="border-t border-line bg-surface/95 sm:hidden">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-2 px-5 py-1.5 text-[12px]">
          <Link
            href="/app"
            onClick={onClick}
            title={tooltip}
            aria-label={tooltip}
            className="flex min-w-0 items-center gap-1.5 text-ink"
          >
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`}
              aria-hidden
            />
            <span className="truncate font-medium text-ink-muted">sUSDfr APY</span>
            <span data-figure className="tnum shrink-0 font-semibold text-ink">
              {netLabel}
            </span>
            {isStale ? (
              <span className="shrink-0 font-medium text-warn">
                stale{asOfLabel ? ` · ${asOfLabel}` : ""}
              </span>
            ) : (
              <span className="hidden text-[11px] text-ink-faint min-[360px]:inline">variable</span>
            )}
          </Link>
          <Link
            href={isAppRoute ? "/transparency" : "/app"}
            onClick={onClick}
            className="shrink-0 font-semibold text-accent hover:text-navy"
          >
            {isAppRoute ? "Book →" : "Enter App →"}
          </Link>
        </div>
      </div>
    );
  }

  if (variant === "drawer") {
    return (
      <Link
        href="/app"
        onClick={onClick}
        title={tooltip}
        aria-label={tooltip}
        className="mb-2 flex items-center justify-between gap-3 rounded-card border border-line bg-surface px-3.5 py-2.5"
      >
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-[12px] font-semibold text-ink">
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`}
              aria-hidden
            />
            <span>{isStale ? "Stale sUSDfr APY" : "Current sUSDfr APY"}</span>
          </div>
          <p className="mt-0.5 text-[11px] text-ink-faint">
            {isStale
              ? `Last updated ${asOfLabel ?? data?.asOfIso ?? "unknown"} · refresh unavailable`
              : asOfLabel
                ? `Variable net APY · as of ${asOfLabel}`
                : "Variable net APY · not guaranteed"}
          </p>
        </div>
        <span data-figure className="tnum shrink-0 text-[16px] font-semibold text-navy">
          {netLabel}
        </span>
      </Link>
    );
  }

  // Desktop / tablet compact nav pill (`sm+`)
  return (
    <Link
      href="/app"
      onClick={onClick}
      title={tooltip}
      aria-label={tooltip}
      className={`hidden items-center gap-1.5 rounded-pill border bg-surface px-3 py-1.5 text-[12.5px] text-ink transition-colors hover:border-accent hover:bg-card sm:inline-flex ${
        isStale ? "border-warn/60" : "border-line-strong"
      }`}
    >
      <span
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`}
        aria-hidden
      />
      <span className="font-medium text-ink-muted">sUSDfr APY</span>
      <span data-figure className="tnum font-semibold text-navy">
        {netLabel}
      </span>
      {isStale ? (
        <span className="text-[11px] font-medium text-warn">
          stale{asOfLabel ? ` · ${asOfLabel}` : ""}
        </span>
      ) : null}
    </Link>
  );
}
