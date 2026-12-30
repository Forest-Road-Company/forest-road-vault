"use client";

import {useQuery, useQueryClient} from "@tanstack/react-query";
import {useAccount, useReadContracts} from "wagmi";
import {CONTRACTS, IS_MAINNET, NETWORK_NAME} from "@/config/contracts";
import {POINTS_ABI, SHARE_DECIMALS} from "@/lib/abi";
import {fmtAmount} from "@/lib/format";
import {VERTICALS} from "@/lib/verticals";
import {EXPECTED_CHAIN} from "@/lib/wagmi";
import {ynVaultAddress, ynVaultBuildEnabled} from "@/lib/yieldNetworkVault";
import {ConnectControl} from "@/components/app/ConnectControl";
import {NetworkBanner} from "@/components/app/NetworkBanner";
import {PendlePointsCard} from "@/components/app/PendlePointsCard";
import {useWriteFlow, type WriteStatus} from "@/components/app/useWriteFlow";
import {ActionButton, StatusLine, busyLabelFor} from "@/components/app/WriteBits";
import {ACCOUNT_POLL, POINTS_API_POLL, formatPollCadence} from "@/lib/polling";

const BPS = 10_000n;
const CLASS_IDS = [1n, 2n, 3n, 4n, 5n] as const;
const POLL = ACCOUNT_POLL;

type Breakdown = readonly [bigint, bigint, bigint];
type TrackedBalances = readonly [bigint, bigint];
type FreezeStatus = readonly [boolean, bigint];

function multipleLabel(bps: number | undefined): string {
  if (bps === undefined) return "–";
  const value = BigInt(bps);
  return `${value / BPS}.${((value % BPS) / 100n).toString().padStart(2, "0")}×`;
}

function maturityRangeLabel(bps: number | undefined): string {
  if (bps === undefined) return "–";
  return `${multipleLabel(bps)} → ${multipleLabel(bps * 2)}`;
}

function SourceCard({
  title,
  balance,
  balanceDecimals,
  balanceSymbol,
  points,
  multiplierBps,
  baseRate,
  note,
}: {
  title: string;
  balance: bigint | undefined;
  balanceDecimals: number;
  balanceSymbol: string;
  points: bigint | undefined;
  multiplierBps: number | undefined;
  baseRate: bigint | undefined;
  note: string;
}) {
  const dailyBase =
    baseRate !== undefined && multiplierBps !== undefined
      ? (baseRate * BigInt(multiplierBps)) / BPS
      : undefined;

  return (
    <div className="panel h-full p-6">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="font-display text-[15px] font-semibold tracking-tight text-ink">
          {title}
        </h3>
        <span className="font-mono text-[11px] text-accent">
          {maturityRangeLabel(multiplierBps)}
        </span>
      </div>
      <p className="display mt-4 [overflow-wrap:anywhere] text-[clamp(1.5rem,7vw,2rem)] leading-none text-ink">
        {points !== undefined ? fmtAmount(points, 18, 4) : "–"}
      </p>
      <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-faint">
        points accrued
      </p>
      <div className="mt-4 border-t border-line pt-3 font-mono text-[11px] leading-relaxed text-ink-faint">
        <p>
          Tracked:{" "}
          <span className="text-ink-muted">
            {balance !== undefined ? fmtAmount(balance, balanceDecimals, 4) : "–"} {balanceSymbol}
          </span>
        </p>
        <p>
          Base rate:{" "}
          <span className="text-ink-muted">
            {dailyBase !== undefined ? fmtAmount(dailyBase, 18, 4) : "–"} points/unit/day
          </span>
        </p>
      </div>
      <p className="mt-3 text-[13px] leading-relaxed text-ink-faint">{note}</p>
    </div>
  );
}

type MorphoPointsResponse =
  | {ok: true; enabled: false}
  | {
      ok: true;
      enabled: true;
      collateral: string;
      points: string;
      asOfBlock: string;
      excluded?: "protocol-exempt" | "jurisdiction-blocked";
    }
  | {
      ok: true;
      enabled: true;
      collateral: string;
      asOfBlock: string;
      reconcileRequired: true;
      trackedShares: string;
      walletShares: string;
    };

class MorphoCatchingUpError extends Error {
  constructor(readonly retryMs: number) {
    super("Morpho collateral points catching up");
  }
}

class MorphoUnavailableError extends Error {
  constructor() {
    super("Morpho collateral points unavailable");
  }
}

function parseRetryAfterMs(response: Response, fallbackMs = 10_000): number {
  const seconds = Number(response.headers.get("retry-after"));
  if (!Number.isFinite(seconds) || seconds <= 0) return fallbackMs;
  return Math.min(60_000, Math.max(3_000, seconds * 1_000));
}

export type ReconcileAction = {
  busy: boolean;
  status: WriteStatus;
  onReconcile: () => void;
};

/**
 * sUSDfr posted in the Forest Road Morpho market leaves the wallet, so PointsModule credits the
 * Morpho Blue contract rather than the owner. The server replays the market's own collateral
 * events through the same formula and reconciles the balance with Morpho Blue before answering.
 * Hidden until the market is configured.
 */
export function MorphoCollateralCard({
  wallet,
  reconcile,
}: {
  wallet: `0x${string}`;
  reconcile?: ReconcileAction;
}) {
  const {data, error, isError} = useQuery({
    queryKey: ["morpho-collateral-points", wallet],
    queryFn: async ({signal}): Promise<MorphoPointsResponse> => {
      const response = await fetch(`/api/points/morpho?wallet=${wallet}`, {signal});
      if (response.status === 503) {
        throw new MorphoCatchingUpError(parseRetryAfterMs(response));
      }
      if (!response.ok) throw new MorphoUnavailableError();
      const body = (await response.json()) as MorphoPointsResponse | {ok: false};
      if (!body.ok) throw new MorphoUnavailableError();
      return body;
    },
    ...POINTS_API_POLL,
    retry: (failureCount, queryError) =>
      failureCount < 1 &&
      !(queryError instanceof MorphoCatchingUpError) &&
      !(queryError instanceof MorphoUnavailableError),
    refetchInterval: (query) => {
      if (query.state.status === "error" && query.state.error instanceof MorphoCatchingUpError) {
        return query.state.error.retryMs;
      }
      return POINTS_API_POLL.refetchInterval;
    },
  });

  if (!isError && (!data || !data.enabled)) return null;

  return (
    <div className="panel mt-5 p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h3 className="font-display text-[15px] font-semibold tracking-tight text-ink">
          sUSDfr posted as collateral on Morpho
        </h3>
        <span className="font-mono text-[11px] text-accent">{maturityRangeLabel(10_000)}</span>
      </div>
      {isError || !data?.enabled ? (
        <p className="mt-4 text-[13px] leading-relaxed text-ink-muted">
          {error instanceof MorphoCatchingUpError
            ? "Morpho collateral points are catching up with the chain and will appear shortly. No zero balance has been assumed."
            : "Morpho collateral points are temporarily unavailable. No zero balance has been assumed."}
        </p>
      ) : "reconcileRequired" in data ? (
        <div className="mt-4">
          <p className="text-[13px] leading-relaxed text-ink-muted">
            These points are held back until the on-chain points ledger is reconciled for this address.
            The ledger still counts {fmtAmount(BigInt(data.trackedShares), SHARE_DECIMALS, 4)} sUSDfr in
            this wallet, which holds {fmtAmount(BigInt(data.walletShares), SHARE_DECIMALS, 4)}, because a
            points update was dropped. Anyone can call <span className="font-mono">reconcile</span> on the
            PointsModule for this address; the points then show here.
          </p>
          {reconcile ? (
            <div className="mt-3 max-w-md">
              <ActionButton
                label={
                  reconcile.status.phase === "success"
                    ? "Reconcile confirmed"
                    : "Reconcile points"
                }
                busyLabel={busyLabelFor(reconcile.status)}
                busy={reconcile.busy}
                disabled={reconcile.busy || reconcile.status.phase === "success"}
                onClick={reconcile.onReconcile}
              />
              <StatusLine status={reconcile.status} />
              {reconcile.status.phase === "success" ? (
                <p className="mt-2 text-[11.5px] leading-relaxed text-ink-faint">
                  Reconcile confirmed on-chain. Morpho collateral points update automatically once
                  the reconcile block finalizes (~15 minutes).
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : data.excluded ? (
        <p className="mt-4 text-[13px] leading-relaxed text-ink-muted">
          {data.excluded === "protocol-exempt"
            ? "This address is a protocol address, so its collateral does not accrue points."
            : "This address is jurisdiction-blocked, so none of its collateral earns points while that status stands."}
        </p>
      ) : (
        <>
          <p className="display mt-4 [overflow-wrap:anywhere] text-[clamp(1.5rem,7vw,2rem)] leading-none text-ink">
            {fmtAmount(BigInt(data.points), 18, 4)}
          </p>
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-faint">
            points computed from Morpho events
          </p>
          <div className="mt-4 border-t border-line pt-3 font-mono text-[11px] leading-relaxed text-ink-faint">
            <p>
              Collateral:{" "}
              <span className="text-ink-muted">{fmtAmount(BigInt(data.collateral), SHARE_DECIMALS, 4)} sUSDfr</span>
            </p>
            <p>
              As of block <span className="text-ink-muted">{data.asOfBlock}</span>
            </p>
          </div>
        </>
      )}
      <p className="mt-3 max-w-[80ch] text-[13px] leading-relaxed text-ink-faint">
        sUSDfr posted as collateral in the Forest Road USDC/sUSDfr market on Morpho moves to the Morpho
        Blue contract, and the on-chain ledger above records its points against that contract rather
        than against you. This card shows the points the same collateral earns under the same formula
        as sUSDfr held in a wallet, computed by Forest Road from Morpho Blue&apos;s own events, with the
        ramp starting when the collateral is posted. They are shown separately from the on-chain total
        above. Whether an address is a protocol address or jurisdiction-blocked is read at the block
        shown and applies to its whole collateral history: while that status stands the card shows no
        points, and if it changes, the full history counts under the new status.
      </p>
    </div>
  );
}

type YnPointsResponse =
  | {ok: true; enabled: false}
  | {
      ok: true;
      enabled: true;
      activeShares: string;
      points: string;
      asOfBlock: string;
      excluded?: "protocol-exempt" | "jurisdiction-blocked";
    };

class YnCatchingUpError extends Error {
  constructor(readonly retryMs: number) {
    super("Yield Network vault points catching up");
  }
}

class YnUnavailableError extends Error {
  constructor() {
    super("Yield Network vault points unavailable");
  }
}

/**
 * sUSDfr held inside YieldNetworkVault is custodied by a protocol-exempt wrapper contract so the
 * contract itself never accrues pooled points on-chain. The server replays YieldNetworkVault's
 * active-share events through the same PointsModule share formula and reconciles every depositor's
 * activeShares and totalActiveShares before answering. Hidden until the YN vault is enabled.
 */
export function YnVaultPointsCard({wallet}: {wallet: `0x${string}`}) {
  const {data, error, isError} = useQuery({
    queryKey: ["yn-vault-points", wallet],
    queryFn: async ({signal}): Promise<YnPointsResponse> => {
      const response = await fetch(`/api/points/yn?wallet=${wallet}`, {signal});
      if (response.status === 503) {
        throw new YnCatchingUpError(parseRetryAfterMs(response));
      }
      if (!response.ok) throw new YnUnavailableError();
      const raw = (await response.json()) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new YnUnavailableError();
      const body = raw as Record<string, unknown>;
      if (body.ok !== true || typeof body.enabled !== "boolean") throw new YnUnavailableError();
      if (body.enabled) {
        if (
          body.excluded !== undefined &&
          body.excluded !== "protocol-exempt" &&
          body.excluded !== "jurisdiction-blocked"
        ) {
          throw new YnUnavailableError();
        }
        if (typeof body.asOfBlock !== "string" || !/^(0|[1-9][0-9]*)$/.test(body.asOfBlock)) {
          throw new YnUnavailableError();
        }
        if (
          !body.excluded &&
          (typeof body.points !== "string" ||
            !/^(0|[1-9][0-9]*)$/.test(body.points) ||
            typeof body.activeShares !== "string" ||
            !/^(0|[1-9][0-9]*)$/.test(body.activeShares))
        ) {
          throw new YnUnavailableError();
        }
      }
      return body as YnPointsResponse;
    },
    ...POINTS_API_POLL,
    refetchOnWindowFocus: false,
    retry: (failureCount, queryError) =>
      failureCount < 1 &&
      !(queryError instanceof YnCatchingUpError) &&
      !(queryError instanceof YnUnavailableError),
    refetchInterval: (query) => {
      if (query.state.status === "error" && query.state.error instanceof YnCatchingUpError) {
        return query.state.error.retryMs;
      }
      return POINTS_API_POLL.refetchInterval;
    },
  });

  if (data && !data.enabled) return null;
  if (!isError && !data) return null;

  return (
    <div className="panel mt-5 p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h3 className="font-display text-[15px] font-semibold tracking-tight text-ink">
          sUSDfr held in Yield Network Vault
        </h3>
        <span className="font-mono text-[11px] text-accent">{maturityRangeLabel(10_000)}</span>
      </div>
      {!data?.enabled ? (
        <p className="mt-4 text-[13px] leading-relaxed text-ink-muted">
          {error instanceof YnCatchingUpError
            ? "Yield Network vault points are catching up with the chain and will appear shortly. No zero balance has been assumed."
            : "Yield Network vault points are temporarily unavailable. No zero balance has been assumed."}
        </p>
      ) : (
        <>
          {isError ? (
            <p className="mt-2 text-[12px] leading-relaxed text-ink-faint" role="status">
              {data.excluded
                ? `The latest refresh failed; this status still stands as of block ${data.asOfBlock}.`
                : `The latest refresh failed; this balance still stands as of block ${data.asOfBlock}.`}
            </p>
          ) : null}
          {data.excluded === "protocol-exempt" ? (
            <>
              <p className="mt-4 text-[13px] leading-relaxed text-ink-muted">
                This address is a protocol address, so its Yield Network vault position does not accrue points.
              </p>
              <div className="mt-4 border-t border-line pt-3 font-mono text-[11px] leading-relaxed text-ink-faint">
                <p>
                  As of block <span className="text-ink-muted">{data.asOfBlock}</span>
                </p>
              </div>
            </>
          ) : data.excluded === "jurisdiction-blocked" ? (
            <>
              <p className="mt-4 text-[13px] leading-relaxed text-ink-muted">
                This address is jurisdiction-blocked, so none of its Yield Network vault position earns points while that status stands.
              </p>
              <div className="mt-4 border-t border-line pt-3 font-mono text-[11px] leading-relaxed text-ink-faint">
                <p>
                  As of block <span className="text-ink-muted">{data.asOfBlock}</span>
                </p>
              </div>
            </>
          ) : (
            <>
              <p className="display mt-4 [overflow-wrap:anywhere] text-[clamp(1.5rem,7vw,2rem)] leading-none text-ink">
                {fmtAmount(BigInt(data.points), 18, 4)}
              </p>
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-faint">
                points computed from Yield Network vault events
              </p>
              <div className="mt-4 border-t border-line pt-3 font-mono text-[11px] leading-relaxed text-ink-faint">
                <p>
                  Active shares:{" "}
                  <span className="text-ink-muted">{fmtAmount(BigInt(data.activeShares), SHARE_DECIMALS, 4)} sUSDfr</span>
                </p>
                <p>
                  As of block <span className="text-ink-muted">{data.asOfBlock}</span>
                </p>
              </div>
            </>
          )}
        </>
      )}
      <p className="mt-3 max-w-[80ch] text-[13px] leading-relaxed text-ink-faint">
        sUSDfr held inside the Yield Network partner vault is custodied by a protocol-exempt wrapper
        contract, so the on-chain ledger above does not accrue points to the vault contract itself.
        This card shows the points your active Yield Network sUSDfr shares earn under the same
        1×→2× formula as sUSDfr held directly in a wallet, computed by Forest Road from
        YieldNetworkVault&apos;s own events and reconciled against the contract&apos;s live share balances.
        Shares stop accruing once queued for withdrawal, while previously accrued points remain.
        They are shown separately from the on-chain total above and included in the public leaderboard.
        Whether an address is a protocol address or jurisdiction-blocked is read at the block
        shown and applies to its whole Yield Network history: while that status stands the card shows no
        points, and if it changes, the full history counts under the new status.
      </p>
    </div>
  );
}

type EcvPointsResponse =
  | {ok: true; enabled: false}
  | {
      ok: true;
      enabled: true;
      asOfBlock: string;
      totalPoints: string;
      vaults: {
        id: "frQQQ" | "frSPY";
        symbol: "frQQQ" | "frSPY";
        vaultAddress: `0x${string}`;
        activeShares: string;
        points: string;
      }[];
      excluded?: "protocol-exempt" | "jurisdiction-blocked" | "pooled-venue";
    };

class EcvCatchingUpError extends Error {
  constructor(readonly retryMs: number) {
    super("Equity-Carry Vault points catching up");
  }
}

class EcvUnavailableError extends Error {
  constructor() {
    super("Equity-Carry Vault points unavailable");
  }
}

/**
 * sUSDfr held inside Forest Road Equity-Carry Vaults (`frQQQ` & `frSPY`) is custodied by
 * protocol-exempt vault contracts so the vaults never accrue pooled points on-chain. The server
 * replays ERC-20 `Transfer` logs through the same PointsModule share formula (1x -> 2x over 365
 * days) and reconciles every active holder's live `balanceOf` and `totalSupply` before answering.
 */
export function EcvVaultPointsCard({wallet}: {wallet: `0x${string}`}) {
  const {data, error, isError} = useQuery({
    queryKey: ["ecv-vault-points", wallet],
    queryFn: async ({signal}): Promise<EcvPointsResponse> => {
      const response = await fetch(`/api/points/ecv?wallet=${wallet}`, {signal});
      if (response.status === 503) {
        throw new EcvCatchingUpError(parseRetryAfterMs(response));
      }
      if (!response.ok) throw new EcvUnavailableError();
      const raw = (await response.json()) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new EcvUnavailableError();
      const body = raw as Record<string, unknown>;
      if (body.ok !== true || typeof body.enabled !== "boolean") throw new EcvUnavailableError();
      if (body.enabled) {
        if (
          body.excluded !== undefined &&
          body.excluded !== "protocol-exempt" &&
          body.excluded !== "jurisdiction-blocked" &&
          body.excluded !== "pooled-venue"
        ) {
          throw new EcvUnavailableError();
        }
        if (
          typeof body.asOfBlock !== "string" ||
          !/^(0|[1-9][0-9]*)$/.test(body.asOfBlock) ||
          typeof body.totalPoints !== "string" ||
          !/^(0|[1-9][0-9]*)$/.test(body.totalPoints) ||
          !Array.isArray(body.vaults) ||
          body.vaults.length > 2
        ) {
          throw new EcvUnavailableError();
        }
        if (body.excluded && body.totalPoints !== "0") {
          throw new EcvUnavailableError();
        }
        const seenIds = new Set<string>();
        let vaultPointsSum = 0n;
        for (const v of body.vaults) {
          if (!v || typeof v !== "object" || Array.isArray(v)) throw new EcvUnavailableError();
          const entry = v as Record<string, unknown>;
          if (
            (entry.id !== "frQQQ" && entry.id !== "frSPY") ||
            seenIds.has(entry.id) ||
            entry.symbol !== entry.id ||
            typeof entry.vaultAddress !== "string" ||
            !/^0x[0-9a-fA-F]{40}$/.test(entry.vaultAddress) ||
            typeof entry.activeShares !== "string" ||
            !/^(0|[1-9][0-9]*)$/.test(entry.activeShares) ||
            typeof entry.points !== "string" ||
            !/^(0|[1-9][0-9]*)$/.test(entry.points)
          ) {
            throw new EcvUnavailableError();
          }
          seenIds.add(entry.id);
          vaultPointsSum += BigInt(entry.points);
        }
        if (!body.excluded && vaultPointsSum !== BigInt(body.totalPoints)) {
          throw new EcvUnavailableError();
        }
      }
      return body as EcvPointsResponse;
    },
    ...POINTS_API_POLL,
    refetchOnWindowFocus: false,
    retry: (failureCount, queryError) =>
      failureCount < 1 &&
      !(queryError instanceof EcvCatchingUpError) &&
      !(queryError instanceof EcvUnavailableError),
    refetchInterval: (query) => {
      if (query.state.status === "error" && query.state.error instanceof EcvCatchingUpError) {
        return query.state.error.retryMs;
      }
      return POINTS_API_POLL.refetchInterval;
    },
  });

  if (data && !data.enabled) return null;
  if (!isError && !data) return null;

  return (
    <div className="panel mt-5 p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h3 className="font-display text-[15px] font-semibold tracking-tight text-ink">
          Equity-Carry Vaults (frQQQ &amp; frSPY)
        </h3>
        <span className="font-mono text-[11px] text-accent">{maturityRangeLabel(10_000)}</span>
      </div>
      {!data?.enabled ? (
        <p className="mt-4 text-[13px] leading-relaxed text-ink-muted">
          {error instanceof EcvCatchingUpError
            ? "Equity-Carry Vault points are catching up with the chain and will appear shortly. No zero balance has been assumed."
            : "Equity-Carry Vault points are temporarily unavailable. No zero balance has been assumed."}
        </p>
      ) : (
        <>
          {isError ? (
            <p className="mt-2 text-[12px] leading-relaxed text-ink-faint" role="status">
              {data.excluded
                ? `The latest refresh failed; this status still stands as of block ${data.asOfBlock}.`
                : `The latest refresh failed; this balance still stands as of block ${data.asOfBlock}.`}
            </p>
          ) : null}
          {data.excluded === "protocol-exempt" ? (
            <>
              <p className="mt-4 text-[13px] leading-relaxed text-ink-muted">
                This address is a protocol address, so its Equity-Carry Vault shares do not accrue points.
              </p>
              <div className="mt-4 border-t border-line pt-3 font-mono text-[11px] leading-relaxed text-ink-faint">
                <p>
                  As of block <span className="text-ink-muted">{data.asOfBlock}</span>
                </p>
              </div>
            </>
          ) : data.excluded === "jurisdiction-blocked" ? (
            <>
              <p className="mt-4 text-[13px] leading-relaxed text-ink-muted">
                This address is jurisdiction-blocked, so none of its Equity-Carry Vault shares earn points while that status stands.
              </p>
              <div className="mt-4 border-t border-line pt-3 font-mono text-[11px] leading-relaxed text-ink-faint">
                <p>
                  As of block <span className="text-ink-muted">{data.asOfBlock}</span>
                </p>
              </div>
            </>
          ) : data.excluded === "pooled-venue" ? (
            <>
              <p className="mt-4 text-[13px] leading-relaxed text-ink-muted">
                This address is a pooled liquidity or wrapper contract, so its Equity-Carry Vault balance is excluded from individual point attribution.
              </p>
              <div className="mt-4 border-t border-line pt-3 font-mono text-[11px] leading-relaxed text-ink-faint">
                <p>
                  As of block <span className="text-ink-muted">{data.asOfBlock}</span>
                </p>
              </div>
            </>
          ) : (
            <>
              <p className="display mt-4 [overflow-wrap:anywhere] text-[clamp(1.5rem,7vw,2rem)] leading-none text-ink">
                {fmtAmount(BigInt(data.totalPoints), 18, 4)}
              </p>
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-faint">
                points computed from frQQQ &amp; frSPY vault events
              </p>
              <div className="mt-4 border-t border-line pt-3 font-mono text-[11px] leading-relaxed text-ink-faint">
                {data.vaults.map((vault) => (
                  <p key={vault.id}>
                    {vault.symbol}:{" "}
                    <span className="text-ink-muted">
                      {fmtAmount(BigInt(vault.activeShares), 18, 4)} {vault.symbol}
                    </span>{" "}
                    ·{" "}
                    <span className="text-ink-muted">
                      {fmtAmount(BigInt(vault.points), 18, 4)} pts
                    </span>
                  </p>
                ))}
                <p>
                  As of block <span className="text-ink-muted">{data.asOfBlock}</span>
                </p>
              </div>
            </>
          )}
        </>
      )}
      <p className="mt-3 max-w-[80ch] text-[13px] leading-relaxed text-ink-faint">
        sUSDfr held inside the frQQQ and frSPY Equity-Carry Vaults is custodied by protocol-exempt
        vault contracts, so the on-chain ledger above does not accrue points to the vaults
        themselves. This card shows the points your active frQQQ and frSPY shares earn under the
        same 1×→2× formula as sUSDfr held directly in a wallet, computed by Forest Road from each
        vault&apos;s ERC-20 transfer history and reconciled against live share balances and total
        supply. Shares start accruing once claimed from a settled deposit epoch and stop accruing
        once escrowed for epoch redemption, while previously accrued points remain; shares held
        inside pooled venues (such as Discount Hooks or Pendle SY wrappers) are excluded here so
        they are never double-counted. Shown separately from the on-chain total above and included
        in the public leaderboard.
      </p>
    </div>
  );
}

export function PointsDashboard({
  ynPointsEnabled = false,
  ecvPointsEnabled = false,
}: {
  ynPointsEnabled?: boolean;
  ecvPointsEnabled?: boolean;
} = {}) {
  const {address, isConnected, chainId} = useAccount();
  const points = CONTRACTS.PointsModule;
  const rightNetwork = chainId === EXPECTED_CHAIN.id;
  const queryClient = useQueryClient();
  const reconcileFlow = useWriteFlow();

  const contracts =
    address && points
      ? [
          {address: points, abi: POINTS_ABI, functionName: "pointsOfWallet", args: [address]},
          {address: points, abi: POINTS_ABI, functionName: "pointsBreakdown", args: [address]},
          {address: points, abi: POINTS_ABI, functionName: "trackedBalances", args: [address]},
          {address: points, abi: POINTS_ABI, functionName: "ratePerUnitDay"},
          {address: points, abi: POINTS_ABI, functionName: "usdfrMultiplierBps"},
          {address: points, abi: POINTS_ABI, functionName: "curatorMultiplierBps"},
          {address: points, abi: POINTS_ABI, functionName: "rateEpochCount"},
          ...CLASS_IDS.flatMap((classId) => [
            {address: points, abi: POINTS_ABI, functionName: "curatorTracked", args: [address, classId]},
            {address: points, abi: POINTS_ABI, functionName: "curatorPointsInClass", args: [address, classId]},
            {address: points, abi: POINTS_ABI, functionName: "curatorFreezeStatus", args: [address, classId]},
          ]),
        ]
      : [];

  const {data, isLoading, isError} = useReadContracts({
    contracts,
    allowFailure: true,
    query: {
      enabled: Boolean(address && points && rightNetwork),
      ...POLL,
    },
  });

  const result = (index: number) =>
    data?.[index]?.status === "success" ? data[index].result : undefined;

  const totalPoints = result(0) as bigint | undefined;
  const breakdown = result(1) as Breakdown | undefined;
  const tracked = result(2) as TrackedBalances | undefined;
  const baseRate = result(3) as bigint | undefined;
  const usdfrMultiplier = result(4) as number | undefined;
  const curatorMultiplier = result(5) as number | undefined;
  const rateEpochCount = result(6) as bigint | undefined;

  const classRows = CLASS_IDS.map((classId, index) => {
    const offset = 7 + index * 3;
    const freeze = result(offset + 2) as FreezeStatus | undefined;
    return {
      classId,
      name: VERTICALS[index]?.name ?? `Class ${classId.toString()}`,
      balance: result(offset) as bigint | undefined,
      points: result(offset + 1) as bigint | undefined,
      frozen: freeze?.[0],
      frozenAt: freeze?.[1],
    };
  });

  const formatUtcTimestamp = (seconds: bigint | undefined): string => {
    if (seconds === undefined || seconds <= 0n) return "unknown";
    const ms = Number(seconds) * 1_000;
    if (!Number.isFinite(ms)) return seconds.toString();
    return new Date(ms).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  };

  const curatorBalance =
    classRows.every((row) => row.balance !== undefined)
      ? classRows.reduce((sum, row) => sum + (row.balance ?? 0n), 0n)
      : undefined;

  return (
    <div className="mt-12">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-card border border-line bg-raised/70 px-5 py-4">
        <ConnectControl />
        <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-faint">
          live on-chain ledger · refreshes every {formatPollCadence(ACCOUNT_POLL.refetchInterval)}
        </span>
      </div>
      <NetworkBanner />

      {!isConnected ? (
        <div className="mt-5 rounded-card border border-dashed border-line-strong bg-raised/60 p-10 text-center">
          <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-ink-faint">
            Connect a wallet
          </p>
          <p className="mx-auto mt-3 max-w-md text-[13.5px] leading-relaxed text-ink-muted">
            Connect the wallet whose participation you want to inspect. The dashboard reads
            its existing on-chain history; connecting does not start, reset, or checkpoint accrual.
          </p>
        </div>
      ) : !rightNetwork ? (
        <div className="mt-5 rounded-card border border-warn/40 bg-warn/10 p-6 text-[13px] text-ink-muted">
          Switch the wallet to {NETWORK_NAME} to read the deployed points ledger.
        </div>
      ) : isError ? (
        <div className="mt-5 rounded-card border border-danger/40 bg-danger/10 p-6 text-[13px] text-ink-muted">
          Points reads are unavailable from the configured RPC. No zero balance has been assumed.
        </div>
      ) : (
        <>
          <div className="mt-5 grid gap-5 lg:grid-cols-3">
            <div className="panel p-7 lg:col-span-2">
              <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-ink-faint">
                Your points
              </p>
              <p className="display mt-4 break-all text-[clamp(2rem,4vw,3.375rem)] leading-none text-ink">
                {totalPoints !== undefined ? fmtAmount(totalPoints, 18, 4) : isLoading ? "…" : "–"}
              </p>
              <p className="mt-4 max-w-2xl text-[13px] leading-relaxed text-ink-muted">
                Accrued and pending points from this wallet&apos;s complete on-chain position
                history. The view is lazy: it calculates pending time since the last checkpoint
                without requiring a transaction.
              </p>
            </div>
            <div className="panel p-7">
              <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-accent">
                Live parameters
              </p>
              <dl className="mt-4 space-y-3 font-mono text-[11px]">
                <div className="flex justify-between gap-4">
                  <dt className="text-ink-faint">Base rate</dt>
                  <dd className="text-ink">
                    {baseRate !== undefined ? `${fmtAmount(baseRate, 18, 4)}/unit/day` : "–"}
                  </dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-ink-faint">USDfr</dt>
                  <dd className="text-ink">{multipleLabel(usdfrMultiplier)}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-ink-faint">Curator</dt>
                  <dd className="text-ink">{multipleLabel(curatorMultiplier)}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-ink-faint">Rate epochs</dt>
                  <dd className="text-ink">{rateEpochCount?.toString() ?? "–"}</dd>
                </div>
              </dl>
              <p className="mt-4 text-[11px] leading-relaxed text-ink-faint">
                Every source has the same 1×→2× maturity factor over 365 days:
                currently sUSDfr {maturityRangeLabel(10_000)}, USDfr{" "}
                {maturityRangeLabel(usdfrMultiplier)}, and curator
                first-loss {maturityRangeLabel(curatorMultiplier)}. Governance
                changes append forward-only rate epochs.
              </p>
            </div>
          </div>

          <div className="mt-5 grid gap-5 md:grid-cols-3">
            <SourceCard
              title="sUSDfr staked"
              balance={tracked?.[0]}
              balanceDecimals={SHARE_DECIMALS}
              balanceSymbol="sUSDfr"
              points={breakdown?.[0]}
              multiplierBps={10_000}
              baseRate={baseRate}
              note="The base source. sUSDfr already receives the vault’s variable income."
            />
            <SourceCard
              title="USDfr held"
              balance={tracked?.[1]}
              balanceDecimals={18}
              balanceSymbol="USDfr"
              points={breakdown?.[1]}
              multiplierBps={usdfrMultiplier}
              baseRate={baseRate}
              note="Higher participation weighting for holding USDfr without staking it for vault income."
            />
            <SourceCard
              title="Curator first-loss"
              balance={curatorBalance}
              balanceDecimals={18}
              balanceSymbol="USDfr"
              points={breakdown?.[2]}
              multiplierBps={curatorMultiplier}
              baseRate={baseRate}
              note="The highest weighting reflects capital that absorbs realized class losses first."
            />
          </div>

          {address ? (
            <MorphoCollateralCard
              wallet={address}
              reconcile={
                points && rightNetwork
                  ? {
                      busy: reconcileFlow.busy,
                      status: reconcileFlow.status,
                      onReconcile: () => {
                        void reconcileFlow.run({
                          address: points,
                          abi: POINTS_ABI,
                          functionName: "reconcile",
                          args: [address],
                          onSuccess: () => {
                            void queryClient.invalidateQueries({
                              queryKey: ["morpho-collateral-points", address],
                            });
                          },
                        });
                      },
                    }
                  : undefined
              }
            />
          ) : null}
          {address && IS_MAINNET && ynPointsEnabled && ynVaultBuildEnabled() && ynVaultAddress() ? (
            <YnVaultPointsCard wallet={address} />
          ) : null}
          {address && IS_MAINNET && ecvPointsEnabled ? (
            <EcvVaultPointsCard wallet={address} />
          ) : null}
          {address ? <PendlePointsCard wallet={address} /> : null}

          <div className="panel mt-5 overflow-hidden">
            <div className="border-b border-line px-6 py-4">
              <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-ink-faint">
                Curator positions by class
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[680px] text-left">
                <thead className="text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-faint">
                  <tr>
                    <th scope="col" className="px-6 py-3 font-normal">Class</th>
                    <th scope="col" className="px-6 py-3 text-right font-normal">Tracked capital</th>
                    <th scope="col" className="px-6 py-3 text-right font-normal">Points</th>
                    <th scope="col" className="px-6 py-3 text-right font-normal">Accrual status</th>
                  </tr>
                </thead>
                <tbody className="font-mono text-[11px] text-ink-muted">
                  {classRows.map((row) => (
                    <tr key={row.classId.toString()} className="border-t border-line">
                      <td className="px-6 py-3.5 text-ink">{row.name}</td>
                      <td className="px-6 py-3.5 text-right">
                        {row.balance !== undefined ? `${fmtAmount(row.balance, 18, 2)} USDfr` : "–"}
                      </td>
                      <td className="px-6 py-3.5 text-right">
                        {row.points !== undefined ? fmtAmount(row.points, 18, 2) : "–"}
                      </td>
                      <td className={`px-6 py-3.5 text-right ${row.frozen === true ? "text-warn" : row.frozen === false ? "text-accent" : "text-ink-faint"}`}>
                        {row.frozen === undefined
                          ? "–"
                          : row.frozen
                            ? `frozen since ${formatUtcTimestamp(row.frozenAt)}`
                            : "active"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
