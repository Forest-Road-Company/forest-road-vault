"use client";

/**
 * Shared accessible multi-venue route comparison card for Base and BNB Chain buy & sell/redeem panels.
 * Displays the smart router's recommendation, plain-English efficiency rationale, per-venue expected output,
 * settlement speed, bridge fees, price impact, local Curve depth, warnings, and allows manual venue override.
 */
import {formatEther, formatUnits} from "viem";
import type {SmartRouteCandidate, SmartRouteRanking, SmartRouteVenue} from "@/lib/chainSmartRouter";

function formatAmount(amount: bigint, decimals: number, symbol: string): string {
  const num = Number(formatUnits(amount, decimals));
  if (!Number.isFinite(num)) return `0 ${symbol}`;
  const digits = num >= 1_000 ? 2 : num >= 1 ? 4 : 6;
  return `${num.toLocaleString("en-US", {maximumFractionDigits: digits})} ${symbol}`;
}

function formatUsd(usd18: bigint): string {
  const num = Number(formatUnits(usd18, 18));
  if (!Number.isFinite(num)) return "$0.00";
  if (num >= 1_000_000) return `$${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `$${Math.round(num).toLocaleString("en-US")}`;
  return `$${num.toFixed(2)}`;
}

function formatFee(wei: bigint, symbol: "ETH" | "BNB", feeUsd18: bigint): string {
  if (wei === 0n && feeUsd18 === 0n) return "No bridge fee";
  const native = wei > 0n ? `${Number(formatEther(wei)).toFixed(5)} ${symbol}` : "";
  const usd = feeUsd18 > 0n ? `~${formatUsd(feeUsd18)}` : "";
  if (native && usd) return `${native} (${usd})`;
  return native || usd;
}

function formatImpact(bps: number | null): string | null {
  if (bps === null) return null;
  const pct = (bps / 100).toFixed(2);
  return bps >= 0 ? `+${pct}% vs NAV` : `${pct}% vs NAV`;
}

function RouteOptionCard({
  route,
  selected,
  recommended,
  disabled,
  onSelect,
}: {
  route: SmartRouteCandidate;
  selected: boolean;
  recommended: boolean;
  disabled?: boolean;
  onSelect: (venue: SmartRouteVenue) => void;
}) {
  const impact = formatImpact(route.priceImpactBps);
  const canPick = route.available && !disabled;

  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      disabled={!canPick}
      onClick={() => canPick && onSelect(route.venue)}
      data-testid={`smart-route-${route.venue}`}
      className={`w-full rounded-card border p-3 text-left transition-colors ${
        selected
          ? "border-accent bg-accent-faint/60"
          : route.available
            ? "border-line bg-surface hover:border-ink-faint/60"
            : "border-line/60 bg-surface/50 opacity-70"
      } ${!canPick ? "cursor-not-allowed" : "cursor-pointer"}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="text-[12.5px] font-semibold text-ink">{route.label}</span>
          {recommended ? (
            <span className="rounded-pill border border-accent/40 bg-accent/15 px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide text-accent">
              Best route
            </span>
          ) : null}
          {selected && !recommended ? (
            <span className="rounded-pill border border-line bg-surface px-2 py-0.5 font-mono text-[10px] uppercase tracking-wide text-ink-muted">
              Selected
            </span>
          ) : null}
        </div>
        <span className="font-mono text-[10.5px] text-ink-faint">{route.speedLabel}</span>
      </div>

      {route.available ? (
        <div className="mt-2 space-y-1">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="font-mono text-[13.5px] font-semibold text-ink">
              {formatAmount(route.expectedOut, route.outputDecimals, route.outputSymbol)}
            </span>
            <span className="font-mono text-[11px] text-ink-muted">
              Net {formatUsd(route.netOutUsd18)}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-ink-faint">
            <span>Min: {formatAmount(route.minOut, route.outputDecimals, route.outputSymbol)}</span>
            <span>·</span>
            <span>{formatFee(route.nativeFeeWei, route.nativeSymbol, route.feeUsd18)}</span>
            {impact ? (
              <>
                <span>·</span>
                <span className={route.priceImpactBps !== null && route.priceImpactBps <= -100 ? "text-warn" : ""}>
                  {impact}
                </span>
              </>
            ) : null}
            {route.poolLiquidityUsd18 !== null ? (
              <>
                <span>·</span>
                <span>
                  Pool depth {formatUsd(route.poolLiquidityUsd18)}
                  {route.depthUtilizationBps !== null ? ` (${(route.depthUtilizationBps / 100).toFixed(1)}% used)` : ""}
                </span>
              </>
            ) : null}
          </div>
          {route.warning ? (
            <p className="mt-1.5 text-[11px] leading-snug text-warn">{route.warning}</p>
          ) : null}
        </div>
      ) : (
        <p className="mt-1.5 text-[11.5px] leading-snug text-ink-faint">
          Unavailable: {route.unavailableReason ?? "Route could not be quoted."}
        </p>
      )}
    </button>
  );
}

export function SmartRouteComparison({
  ranking,
  selectedVenue,
  onSelectVenue,
  disabled,
  label = "Route comparison",
}: {
  ranking: SmartRouteRanking;
  selectedVenue: SmartRouteVenue | null;
  onSelectVenue: (venue: SmartRouteVenue) => void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <div className="mt-4 space-y-2.5" data-testid="smart-route-comparison">
      <div className="rounded-card border border-line bg-surface px-3 py-2 text-[12px] leading-relaxed text-ink-muted">
        <span className="font-semibold text-ink">Smart router: </span>
        {ranking.reason}
      </div>
      <div role="radiogroup" aria-label={label} className="space-y-2">
        {ranking.routes.map((route) => (
          <RouteOptionCard
            key={route.venue}
            route={route}
            selected={selectedVenue === route.venue}
            recommended={ranking.recommended === route.venue}
            disabled={disabled}
            onSelect={onSelectVenue}
          />
        ))}
      </div>
    </div>
  );
}
