/**
 * Participation points for sUSDfr held inside Forest Road Equity-Carry Vaults (`frQQQ` & `frSPY`).
 *
 * Both EquityCarryVault proxies are marked protocol-exempt on ComplianceRegistry (and hold zero
 * trackedBalances / pointsOfWallet in PointsModule) so the vault contracts never accrue pooled
 * on-chain points. Instead, Forest Road attributes points off-chain to each active share holder
 * by replaying canonical ERC-20 `Transfer(from, to, value)` logs through the exact PointsModule
 * share formula reused from `morphoPoints.ts` (1x base sUSDfr rate, forward-only rate epochs,
 * 365-day 1x -> 2x maturity ramp).
 *
 * Decimal parity:
 * - `PointsModule` prices `sUSDfr` shares at `SHARE_UNIT = 10^24` (24 decimals).
 * - `frQQQ` and `frSPY` shares are 18-decimal ERC-20 tokens (`10^18` per whole share).
 * - Scaling 18-decimal ECV shares by `ECV_TO_SUSD_SHARE_SCALE = 10^6` maps 1 whole `frQQQ` / `frSPY`
 *   share to 1 base `sUSDfr` unit in `PointsModule`'s exact integer arithmetic.
 *
 * Lifecycle mapping via `Transfer(from, to, value)`:
 * - Settlement mint (`0x0 -> vault`): ignored (vault itself is protocol-exempt; depositors must
 *   claim their shares before accrual begins).
 * - Deposit claim (`vault -> holder`, via `claimDeposit`) or direct mint (`0x0 -> holder`, e.g.
 *   fee mint): `+value` tracked on `holder`.
 * - Peer transfer (`alice -> bob`): `-value` untracked on `alice`, `+value` tracked on `bob`
 *   (fresh maturity clock for recipient, matching `PointsModule` transfer rules).
 * - Self-transfer (`alice -> alice`): no-op (preserves maturity clock).
 * - `requestRedeem` (`holder -> vault`): `-value` untracked on `holder` (queued shares stop
 *   accruing while previously accrued points remain, matching `YieldNetworkVault`).
 * - `cancelRedeem` (`vault -> holder`): `+value` tracked on `holder`.
 * - Vault burn (`vault -> 0x0`): ignored (vault itself is protocol-exempt).
 *
 * Protocol-exempt addresses, jurisdiction-blocked addresses (decision D16), and pooled liquidity
 * venues (Discount Hooks, Uniswap, Morpho, Pendle SYs) are withheld by `ecvPoints.server.ts` at
 * the finalized block.
 */

import {
  emptyPosition,
  pointsAt,
  track,
  untrack,
  type Position,
  type RateEpoch,
} from "@/lib/morphoPoints";

export {MATURITY_RAMP, SHARE_UNIT, WAD, emptyPosition, pending, pointsAt, rampIntegral, track, untrack} from "@/lib/morphoPoints";
export type {Position, RateEpoch} from "@/lib/morphoPoints";

export const ECV_SHARE_DECIMALS = 18;
export const ECV_SHARE_UNIT = 10n ** 18n;
/** Scales 18-decimal ECV shares (`frQQQ` / `frSPY`) to `PointsModule`'s 24-decimal `SHARE_UNIT`. */
export const ECV_TO_SUSD_SHARE_SCALE = 10n ** 6n;

const ZERO_LOWER = "0x0000000000000000000000000000000000000000";

export type EcvVaultId = "frQQQ" | "frSPY";

/** A replay or history integrity failure. Its message names no endpoint and is safe to log. */
export class EcvPointsIntegrityError extends Error {
  override name = "EcvPointsIntegrityError";
}

/** One ERC-20 `Transfer` log emitted by an EquityCarryVault, in strict chain order. */
export type EcvTransferEvent = {
  blockNumber: bigint;
  logIndex: number;
  timestamp: bigint;
  from: `0x${string}`;
  to: `0x${string}`;
  shares: bigint;
};

export type EcvOwnerPoints = {
  owner: `0x${string}`;
  activeShares: bigint;
  points: bigint;
};

function validateEpochs(epochs: readonly RateEpoch[]): void {
  if (epochs.length === 0) {
    throw new EcvPointsIntegrityError("ecv points: at least the genesis rate epoch is required");
  }
  for (let i = 1; i < epochs.length; i += 1) {
    if (epochs[i].start < epochs[i - 1].start) {
      throw new EcvPointsIntegrityError("ecv points: rate epochs out of order");
    }
  }
}

/**
 * Replays one EquityCarryVault's ERC-20 `Transfer` events and returns each non-vault holder's
 * live 18-decimal `activeShares` and accrued + pending points at `asOf`.
 * Fails closed on any ordering violation, future event, negative share value, or balance underflow.
 */
export function replayEcvVaultPoints(
  vaultAddress: `0x${string}`,
  events: readonly EcvTransferEvent[],
  epochs: readonly RateEpoch[],
  asOf: bigint,
): Map<string, EcvOwnerPoints> {
  validateEpochs(epochs);
  const vaultLower = vaultAddress.toLowerCase();
  const positions = new Map<string, {owner: `0x${string}`; p: Position}>();
  let previous: EcvTransferEvent | undefined;

  for (const event of events) {
    if (!Number.isSafeInteger(event.logIndex) || event.logIndex < 0) {
      throw new EcvPointsIntegrityError("ecv points: invalid logIndex in vault history");
    }
    if (
      previous &&
      (event.blockNumber < previous.blockNumber ||
        (event.blockNumber === previous.blockNumber && event.logIndex <= previous.logIndex) ||
        event.timestamp < previous.timestamp)
    ) {
      throw new EcvPointsIntegrityError("ecv points: vault events out of order");
    }
    if (event.timestamp > asOf) {
      throw new EcvPointsIntegrityError("ecv points: vault event is after the snapshot timestamp");
    }
    if (event.shares < 0n) {
      throw new EcvPointsIntegrityError("ecv points: negative share amount in vault history");
    }
    previous = event;

    if (event.shares === 0n) continue;
    const fromLower = event.from.toLowerCase();
    const toLower = event.to.toLowerCase();
    // Self-transfer is a no-op: preserves balance and maturity start.
    if (fromLower === toLower) continue;

    const scaled = event.shares * ECV_TO_SUSD_SHARE_SCALE;

    if (fromLower !== ZERO_LOWER && fromLower !== vaultLower) {
      const fromEntry = positions.get(fromLower);
      if (!fromEntry || scaled > fromEntry.p.balance) {
        throw new EcvPointsIntegrityError("ecv points: transferred shares exceed replayed holder balance");
      }
      untrack(fromEntry.p, scaled, epochs, event.timestamp);
    }

    if (toLower !== ZERO_LOWER && toLower !== vaultLower) {
      let toEntry = positions.get(toLower);
      if (!toEntry) {
        toEntry = {owner: event.to, p: emptyPosition()};
        positions.set(toLower, toEntry);
      }
      track(toEntry.p, scaled, epochs, event.timestamp);
    }
  }

  const out = new Map<string, EcvOwnerPoints>();
  for (const [key, {owner, p}] of positions) {
    if (p.balance % ECV_TO_SUSD_SHARE_SCALE !== 0n) {
      throw new EcvPointsIntegrityError("ecv points: unaligned scaled share balance");
    }
    out.set(key, {
      owner,
      activeShares: p.balance / ECV_TO_SUSD_SHARE_SCALE,
      points: pointsAt(p, epochs, asOf),
    });
  }
  return out;
}
