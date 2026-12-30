"use client";
import {useEffect, useState} from "react";
import {useQuery} from "@tanstack/react-query";
import {useAccount} from "wagmi";
import {EXPLORER_BASE_URL} from "@/config/contracts";
import {fmtAmount, shortAddress} from "@/lib/format";
import {useNowSeconds} from "@/components/app/useNowSeconds";

type Row = {
  rank: number;
  wallet: `0x${string}`;
  points: string;
  onchain: string;
  pendle: string;
  morpho: string;
  yn?: string;
  ecv?: string;
};

/** What /api/points/leaderboard answers (lib/pointsLeaderboard.server.ts builds and checks it). */
export type LeaderboardResponse =
  | {ok: true; enabled: false}
  | {
      ok: true;
      enabled: true;
      asOfBlock: string;
      asOfTimestamp: string;
      pendle: {enabled: false} | {enabled: true; asOfBlock: string; asOfTimestamp: number};
      morpho: {enabled: boolean; withheld: number};
      yn?: {enabled: boolean};
      ecv?: {enabled: boolean};
      ranked: number;
      rankedPoints: string;
      truncated: boolean;
      rows: Row[];
      forestRoad: {wallets: number; points: string};
      venues: {key: string; label: string; address: `0x${string}`; note: string; points: string}[];
      notRanked: {jurisdictionBlocked: number; belowOnePoint: number};
    };

/** Rows shown at first, and added by each "Show more". */
export const LEADERBOARD_STEP = 25;
/** How soon a failed answer is asked for again. */
export const LEADERBOARD_RETRY_MS = 60_000;
/** How soon a 503 is asked for again when the server names no delay: its instance keeps its progress. */
export const LEADERBOARD_CATCHING_UP_RETRY_MS = 10_000;
/** The bounds on a server-named retry delay. */
const RETRY_FLOOR_MS = 3_000;
const RETRY_CEILING_MS = 60_000;
/** How long the first load may take before the page says why it is taking a while. */
export const LEADERBOARD_SLOW_MS = 4_000;
/**
 * A board whose block is older than this is shown with a note while a newer one is read, and asked
 * for again sooner. A fresh answer is read at the finalized block, itself some 13 minutes behind.
 */
export const LEADERBOARD_STALE_SECONDS = 45 * 60;
export const LEADERBOARD_STALE_REFRESH_MS = 30_000;

/** The server answered with a failure: each answer is a full load on it, so it is not asked again at once. */
class LeaderboardRefused extends Error {
  constructor(
    message: string,
    readonly retryMs: number = LEADERBOARD_RETRY_MS,
  ) {
    super(message);
  }
}
/** The server's 503: a cold instance is still discovering participants and will answer shortly. */
class LeaderboardCatchingUp extends LeaderboardRefused {}

/** The server's Retry-After in milliseconds, within bounds, or the fallback when it names none. */
function retryAfterMs(response: Response, fallback: number): number {
  const seconds = Number(response.headers.get("retry-after"));
  if (!Number.isFinite(seconds) || seconds <= 0) return fallback;
  return Math.min(RETRY_CEILING_MS, Math.max(RETRY_FLOOR_MS, seconds * 1_000));
}

/** True once a load has been pending for `ms`; false again when it is not pending. */
function useSlow(pending: boolean, ms: number): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!pending) return;
    const id = setTimeout(() => setSlow(true), ms);
    return () => {
      clearTimeout(id);
      setSlow(false);
    };
  }, [pending, ms]);
  return slow;
}

const ONE_POINT = 10n ** 18n;
/** Whole points, truncated and never rounded up; a holding under one point reads "<1", not a ranked "0". */
const pts = (raw: string) => {
  const value = BigInt(raw);
  return value > 0n && value < ONE_POINT ? "<1" : fmtAmount(value, 18, 0);
};
const unit = (raw: string) => (["1", "<1"].includes(pts(raw)) ? "point" : "points");
const ptsLabel = (raw: string) => `${pts(raw)} ${unit(raw)}`;
/** A source's share of one wallet's total, used inside that wallet's bar. */
const compositionWidth = (part: string, total: string) => {
  const denominator = BigInt(total);
  return denominator === 0n ? 0 : Number((BigInt(part) * 10_000n) / denominator) / 100;
};
/** One wallet's total relative to rank #1, so bar length carries a comparable quantity. */
const relativeWidth = (value: string, maximum: string) => {
  const denominator = BigInt(maximum);
  return denominator === 0n ? 0 : Number((BigInt(value) * 10_000n) / denominator) / 100;
};
const count = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
/** A rough age for a note: minutes, then hours, then days. */
const age = (seconds: number) => {
  const minutes = Math.max(1, Math.floor(seconds / 60));
  if (minutes < 120) return count(minutes, "minute", "minutes");
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? count(hours, "hour", "hours") : count(Math.floor(hours / 24), "day", "days");
};
const utc = (seconds: number) => `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const MAINNET_EXPLORER_BASE_URL = "https://etherscan.io";
const explorer = (address: string, baseUrl: string | null) => (baseUrl ? `${baseUrl}/address/${address}` : null);

/** Azeret Mono's contextual alternates draw "0x" before a digit as "0×"; an address must read as typed. */
const ADDRESS_FONT = "font-mono [font-variant-ligatures:no-contextual]";

function WalletLink({wallet, explorerBaseUrl}: {wallet: string; explorerBaseUrl: string | null}) {
  const href = explorer(wallet, explorerBaseUrl);
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" className={`${ADDRESS_FONT} inline-flex min-h-[24px] items-center text-accent underline-offset-4 hover:underline`}>
      {shortAddress(wallet)}
    </a>
  ) : (
    <span className={ADDRESS_FONT}>{shortAddress(wallet)}</span>
  );
}

/**
 * The public points leaderboard: every wallet ranked by its on-chain points plus the points Forest
 * Road computes for sUSDfr and USDfr held through Pendle, Morpho, and the Yield Network partner
 * vault. Forest Road's own wallets and the venue contracts that hold tokens for many people are
 * reported below the table, never ranked. Hidden on a testnet build, where the server answers that
 * it is off.
 */
export function PointsLeaderboard({
  endpoint = "/api/points/leaderboard",
  explorerBaseUrl,
}: {
  endpoint?: string;
  explorerBaseUrl?: string | null;
} = {}) {
  const resolvedExplorerBaseUrl =
    explorerBaseUrl !== undefined
      ? explorerBaseUrl
      : endpoint === "/api/points/live-leaderboard"
        ? MAINNET_EXPLORER_BASE_URL
        : EXPLORER_BASE_URL;
  const {address} = useAccount();
  const [shown, setShown] = useState(LEADERBOARD_STEP);
  const nowSeconds = useNowSeconds(30_000);
  const {data, error, isError} = useQuery({
    queryKey: ["points-leaderboard", endpoint],
    queryFn: async (): Promise<LeaderboardResponse> => {
      const response = await fetch(endpoint);
      if (response.status === 503) {
        throw new LeaderboardCatchingUp("Leaderboard catching up", retryAfterMs(response, LEADERBOARD_CATCHING_UP_RETRY_MS));
      }
      if (!response.ok) throw new LeaderboardRefused("Leaderboard unavailable");
      const body = (await response.json()) as LeaderboardResponse | {ok: false};
      if (!body.ok) throw new LeaderboardRefused("Leaderboard unavailable");
      return body;
    },
    refetchInterval: (query) => {
      if (query.state.status === "error") {
        const failure = query.state.error;
        return failure instanceof LeaderboardRefused ? failure.retryMs : LEADERBOARD_RETRY_MS;
      }
      const answer = query.state.data;
      const asOf = answer?.enabled ? Number(answer.asOfTimestamp) : NaN;
      // An older board (a stand-in while the server catches up) is asked for again sooner.
      return Date.now() / 1000 - asOf > LEADERBOARD_STALE_SECONDS ? LEADERBOARD_STALE_REFRESH_MS : 300_000;
    },
    // The interval above asks a failing server again; only a request that never reached it is retried at once.
    retry: (failures, failure) => failures < 1 && !(failure instanceof LeaderboardRefused),
    refetchOnWindowFocus: false,
  });
  const slow = useSlow(!data && !isError, LEADERBOARD_SLOW_MS);

  if (data && !data.enabled) return null;
  if (isError && !data) {
    return (
      <div className="panel p-6" role="status" data-viewport-replay="" data-viewport-reveal="">
        <p className="text-[13px] leading-relaxed text-ink-muted">
          {error instanceof LeaderboardCatchingUp
            ? "The leaderboard is catching up with the chain and will appear here shortly. No ranking is shown from a partial view."
            : "The leaderboard is temporarily unavailable. No ranking is shown from a partial view."}
        </p>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="panel p-6" aria-busy="true" role="status" data-viewport-replay="" data-viewport-reveal="">
        <p className="text-[13px] leading-relaxed text-ink-muted">
          {slow
            ? "Reading the ranking from the chain. After a quiet spell this can take up to a minute; no ranking is shown from a partial view."
            : "Loading the leaderboard…"}
        </p>
      </div>
    );
  }
  const stale = nowSeconds !== null && nowSeconds - Number(data.asOfTimestamp) > LEADERBOARD_STALE_SECONDS;

  const me = address?.toLowerCase();
  const myIndex = me ? data.rows.findIndex((row) => row.wallet.toLowerCase() === me) : -1;
  const mine = myIndex >= 0 ? data.rows[myIndex] : undefined;
  const visible = data.rows.slice(0, shown);
  const venues = data.venues.filter((venue) => venue.points !== "0");
  const sources = [
    "on-chain",
    data.pendle.enabled ? "Pendle" : null,
    data.morpho.enabled ? "Morpho" : null,
    data.yn?.enabled ? "Yield Network" : null,
    data.ecv?.enabled ? "Equity Carry" : null,
  ].filter(Boolean);
  const showPendle = data.pendle.enabled;
  const showMorpho = data.morpho.enabled;
  const showYn = Boolean(data.yn?.enabled);
  const showEcv = Boolean(data.ecv?.enabled);
  const withheld = data.morpho.withheld;
  // The response is integrity-checked in descending order by the server. Keeping this
  // scale anchored to its first row makes every visible bar directly comparable.
  const maximumPoints = data.rows[0]?.points ?? "0";

  return (
    <div className="panel points-board-panel p-6" data-viewport-replay="" data-viewport-reveal="">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h3 className="font-display text-[15px] font-semibold tracking-tight text-ink">
          {count(data.ranked, "wallet ranked", "wallets ranked")}
        </h3>
        <span className="font-mono text-[11px] text-accent">{sources.join(" · ")}</span>
      </div>
      {data.rows.length > 0 ? (
        <div className="main-board-key" role="group" aria-label="Leaderboard bar key">
          <span>Bar length = total points relative to #1</span>
          <span><i className="is-onchain" /> On-chain</span>
          {showPendle ? <span><i className="is-pendle" /> Pendle</span> : null}
          {showMorpho ? <span><i className="is-morpho" /> Morpho</span> : null}
          {showYn ? <span><i className="is-yn" /> Yield Network</span> : null}
          {showEcv ? <span><i className="is-ecv" /> Equity Carry</span> : null}
        </div>
      ) : null}
      {showPendle ? null : (
        <p className="mt-2 text-[13px] leading-relaxed text-ink-muted" data-testid="leaderboard-pendle-off">
          Pendle points are not included in this ranking right now, so wallets holding sUSDfr or USDfr through Pendle
          rank on their other points only.
        </p>
      )}

      {me ? (
        <p className="mt-3 text-[13px] leading-relaxed text-ink-muted" data-testid="leaderboard-you">
          {mine
            ? `Your wallet ranks #${mine.rank.toLocaleString("en-US")} of ${data.ranked.toLocaleString("en-US")}, with ${ptsLabel(mine.points)} in total at block ${data.asOfBlock}.`
            : data.truncated
              ? `Your wallet is not in the top ${data.rows.length.toLocaleString("en-US")}.`
              : `Your wallet has no ranked points at block ${data.asOfBlock}.`}
          {mine && myIndex >= shown ? (
            <>
              {" "}
              <button
                type="button"
                onClick={() => setShown(Math.ceil((myIndex + 1) / LEADERBOARD_STEP) * LEADERBOARD_STEP)}
                className="font-semibold text-accent underline-offset-4 hover:underline"
              >
                Show my row
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      {isError ? (
        <p className="mt-2 text-[13px] leading-relaxed text-ink-faint" role="status">
          The latest refresh failed; this board still stands as of block {data.asOfBlock}.
        </p>
      ) : stale && nowSeconds !== null ? (
        <p className="mt-2 text-[13px] leading-relaxed text-ink-faint" role="status" data-testid="leaderboard-stale">
          This ranking was read at block {data.asOfBlock}, {age(nowSeconds - Number(data.asOfTimestamp))} ago. A newer one
          is being read from the chain and will replace it here.
        </p>
      ) : null}

      {data.rows.length === 0 ? (
        <p className="mt-4 text-[13px] leading-relaxed text-ink-muted">No wallet is ranked yet.</p>
      ) : (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-[13px]">
            <caption className="sr-only">Points leaderboard, most points first</caption>
            <thead>
              <tr className="text-left text-ink-faint">
                <th scope="col" className="py-1.5 pr-3 font-medium">Rank</th>
                <th scope="col" className="py-1.5 pr-3 font-medium">Wallet</th>
                <th scope="col" className="py-1.5 text-right font-medium md:pr-3">Points</th>
                <th scope="col" className={`hidden py-1.5 ${showPendle || showMorpho || showYn || showEcv ? "pr-3 " : ""}text-right font-medium whitespace-nowrap md:table-cell`}>On-chain</th>
                {showPendle ? <th scope="col" className={`hidden py-1.5 ${showMorpho || showYn || showEcv ? "pr-3 " : ""}text-right font-medium whitespace-nowrap md:table-cell`}>Pendle</th> : null}
                {showMorpho ? <th scope="col" className={`hidden py-1.5 ${showYn || showEcv ? "pr-3 " : ""}text-right font-medium whitespace-nowrap md:table-cell`}>Morpho</th> : null}
                {showYn ? <th scope="col" className={`hidden py-1.5 ${showEcv ? "pr-3 " : ""}text-right font-medium whitespace-nowrap md:table-cell`}>Yield Network</th> : null}
                {showEcv ? <th scope="col" className="hidden py-1.5 text-right font-medium whitespace-nowrap md:table-cell">Equity Carry</th> : null}
              </tr>
            </thead>
            <tbody>
              {visible.map((row) => {
                const isMe = row.wallet.toLowerCase() === me;
                const rowYn = row.yn ?? "0";
                const rowEcv = row.ecv ?? "0";
                return (
                  <tr
                    key={row.wallet}
                    className={`border-t border-line ${isMe ? "bg-accent-faint" : ""}`}
                    aria-current={isMe ? "true" : undefined}
                  >
                    <td className="py-1.5 pr-3 font-mono text-ink-muted">{row.rank}</td>
                    <td className="py-2.5 pr-3">
                      <WalletLink wallet={row.wallet} explorerBaseUrl={resolvedExplorerBaseUrl} />
                      {isMe ? <span className="ml-2 text-[11px] font-semibold text-accent">You</span> : null}
                      <span
                        className="main-board-meter"
                        role="img"
                        aria-label={`${ptsLabel(row.points)} total, scaled against the top-ranked wallet`}
                        data-testid="leaderboard-bar"
                      >
                        <span
                          className="main-board-composition"
                          style={{
                            width: `${relativeWidth(row.points, maximumPoints)}%`,
                            minWidth: BigInt(row.points) > 0n ? "2px" : undefined,
                          }}
                        >
                          <i className="is-onchain" style={{width: `${compositionWidth(row.onchain, row.points)}%`}} />
                          {showPendle ? <i className="is-pendle" style={{width: `${compositionWidth(row.pendle, row.points)}%`}} /> : null}
                          {showMorpho ? <i className="is-morpho" style={{width: `${compositionWidth(row.morpho, row.points)}%`}} /> : null}
                          {showYn ? <i className="is-yn" style={{width: `${compositionWidth(rowYn, row.points)}%`}} /> : null}
                          {showEcv ? <i className="is-ecv" style={{width: `${compositionWidth(rowEcv, row.points)}%`}} /> : null}
                        </span>
                      </span>
                    </td>
                    <td className="py-1.5 text-right font-mono text-ink md:pr-3">{pts(row.points)}</td>
                    <td className={`hidden py-1.5 ${showPendle || showMorpho || showYn || showEcv ? "pr-3 " : ""}text-right font-mono text-ink-muted md:table-cell`}>{pts(row.onchain)}</td>
                    {showPendle ? (
                      <td className={`hidden py-1.5 ${showMorpho || showYn || showEcv ? "pr-3 " : ""}text-right font-mono text-ink-muted md:table-cell`}>{pts(row.pendle)}</td>
                    ) : null}
                    {showMorpho ? (
                      <td className={`hidden py-1.5 ${showYn || showEcv ? "pr-3 " : ""}text-right font-mono text-ink-muted md:table-cell`}>{pts(row.morpho)}</td>
                    ) : null}
                    {showYn ? (
                      <td className={`hidden py-1.5 ${showEcv ? "pr-3 " : ""}text-right font-mono text-ink-muted md:table-cell`}>{pts(rowYn)}</td>
                    ) : null}
                    {showEcv ? (
                      <td className="hidden py-1.5 text-right font-mono text-ink-muted md:table-cell">{pts(rowEcv)}</td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {shown < data.rows.length ? (
            <button
              type="button"
              onClick={() => setShown((n) => n + LEADERBOARD_STEP)}
              className="mt-3 inline-flex min-h-[24px] items-center text-[13px] font-semibold text-accent underline-offset-4 hover:underline"
            >
              Show more
            </button>
          ) : null}
          {data.truncated ? (
            <p className="mt-2 text-[13px] text-ink-faint">
              The list holds the top {data.rows.length.toLocaleString("en-US")} of {data.ranked.toLocaleString("en-US")} ranked wallets.
            </p>
          ) : null}
        </div>
      )}

      <div className="mt-5 border-t border-line pt-3">
        <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-faint">Not ranked</p>
        <ul className="mt-2 space-y-1.5 text-[13px] leading-relaxed text-ink-faint">
          {data.forestRoad.wallets > 0 ? (
            <li>
              Forest Road wallets ({data.forestRoad.wallets}):{" "}
              <span className="font-mono text-ink-muted">{pts(data.forestRoad.points)}</span> {unit(data.forestRoad.points)}
            </li>
          ) : null}
          {venues.map((venue) => (
            <li key={venue.key}>
              {venue.label} (<WalletLink wallet={venue.address} explorerBaseUrl={resolvedExplorerBaseUrl} />):{" "}
              <span className="font-mono text-ink-muted">{pts(venue.points)}</span> {unit(venue.points)}
              <span className="block text-[13px]">{venue.note}</span>
            </li>
          ))}
          {data.notRanked.jurisdictionBlocked > 0 ? (
            <li>Jurisdiction-blocked wallets: {data.notRanked.jurisdictionBlocked.toLocaleString("en-US")}</li>
          ) : null}
          {data.notRanked.belowOnePoint > 0 ? (
            <li>Wallets with less than one point: {data.notRanked.belowOnePoint.toLocaleString("en-US")}</li>
          ) : null}
        </ul>
        {withheld > 0 ? (
          <p className="mt-2 text-[13px] leading-relaxed text-ink-faint">
            Morpho points are held back for {count(withheld, "wallet", "wallets")} until the PointsModule is reconciled
            for {withheld === 1 ? "it" : "them"}; {withheld === 1 ? "its" : "their"} other points still count.
          </p>
        ) : null}
      </div>

      <p className="mt-4 max-w-[80ch] text-[13px] leading-relaxed text-ink-faint">
        On-chain points are each wallet&apos;s points as the PointsModule reports them at finalized block{" "}
        <span className="text-ink-muted">{data.asOfBlock}</span> ({utc(Number(data.asOfTimestamp))}), read directly from
        the contract. Before anything is shown, the sUSDfr, USDfr and first-loss balances the PointsModule tracks for
        every wallet found must add up exactly to its own tracked totals at that block, so no current holder is missed.
        {data.morpho.enabled
          ? " Morpho points are computed by Forest Road from Morpho Blue’s events at the same block."
          : " Morpho points are not included in this answer."}
        {showYn
          ? " Yield Network vault points are computed by Forest Road from YieldNetworkVault’s events at the same block under the same sUSDfr share formula."
          : ""}
        {showEcv
          ? " Equity-Carry Vault points are computed by Forest Road from frQQQ and frSPY ERC-20 transfer history at the same block under the same 1×→2× sUSDfr share formula."
          : ""}
        {data.pendle.enabled
          ? ` Pendle points are computed by the Forest Road points site from the markets’ events, as of block ${data.pendle.asOfBlock} (${utc(data.pendle.asOfTimestamp)}).`
          : " Pendle points are not included in this answer."}{" "}
        Addresses the protocol exempts, such as the vault, the redemption queue and the reserves, earn no points, and
        jurisdiction-blocked wallets are not ranked. Points are not a token, and neither points nor a rank carry any
        promise of value or conversion.
      </p>
    </div>
  );
}
