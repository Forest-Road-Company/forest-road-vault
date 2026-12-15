/**
 * How often the site re-reads chain state. Every open tab reads through the site's one public RPC key, and that
 * provider budget is shared with the protocol's own services, so polling is kept slow and set here in one place:
 * - a user's own transaction refreshes every query at once (useWriteFlow invalidates them all);
 * - returning to a tab refetches anything older than READ_STALE_MS;
 * - a tab in the background does not poll (TanStack Query's refetchIntervalInBackground defaults to false).
 * The Morpho markets (30s connected / 60s idle, plus a mandatory live re-read before signing) and the buy quote
 * keep their own timers.
 */

/** Queries younger than this are served from cache on mount and on window focus. */
export const READ_STALE_MS = 60_000;

/** A connected user's own balances, allowances, positions and points. */
export const ACCOUNT_POLL = {refetchInterval: 120_000} as const;

/** Redemption-queue state that moves without the user (epoch boundaries, keeper settlements). */
export const QUEUE_POLL = {refetchInterval: 120_000} as const;

/** Protocol-wide figures: supply, reserves, book economics, collateral value, the transparency dashboard. */
export const PROTOCOL_POLL = {refetchInterval: 300_000} as const;

/** Points served by the site's own API routes, which read the chain on the server. */
export const POINTS_API_POLL = {refetchInterval: 300_000} as const;

/** How often an event watcher over HTTP polls for new logs (wagmi's default is 4 s). */
export const EVENT_WATCH_POLL_MS = 60_000;

/** How often a connected wallet's RPC is re-checked against the site's. */
export const RPC_ALIGNMENT_POLL_MS = 60_000;

/** Ethereum Morpho market poll intervals (connected vs disconnected read-only display). */
export const MARKET_POLL_CONNECTED = {refetchInterval: 30_000} as const;
export const MARKET_POLL_IDLE = {refetchInterval: 60_000} as const;

/** BNB Chain reads go through the site's own server-side read proxy and its server-only BNB Chain and Ethereum
 *  providers, not the public key above. Connected tabs poll every 30s; disconnected read-only tabs poll every 60s. */
export const BSC_MARKET_POLL = {refetchInterval: 30_000} as const;
export const BSC_MARKET_POLL_IDLE = {refetchInterval: 60_000} as const;

/** A tracked BNB Chain redemption: its lifecycle moves over minutes to days. */
export const BSC_REDEEM_STATUS_POLL = {refetchInterval: 60_000} as const;

/** Human-readable cadence derived directly from a poll constant so UI copy cannot drift. */
export function formatPollCadence(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) {
    const minutes = ms / 60_000;
    return minutes === 1 ? "1 minute" : `${minutes} minutes`;
  }
  const seconds = Math.max(1, Math.round(ms / 1_000));
  return seconds === 1 ? "1 second" : `${seconds} seconds`;
}
