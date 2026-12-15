import type {Address, Hex} from "viem";

/**
 * Bounded per-instance cache of verified PointsModule ERC-1967 implementation slot and
 * `sUSDfr.pointsModule()` wiring, keyed strictly by `(chainId, finalizedBlockHash, points, susdfr)`.
 *
 * Security invariants:
 * - Only populated after BOTH `isVerifiedPointsModuleImplementation(implementation)` AND
 *   `sUSDfr.pointsModule() === points` succeed at `blockHash`.
 * - Keyed by the 32-byte canonical block hash (never a bare block number), so every new finalized
 *   block re-verifies fail-closed and a block-hash mismatch or missing hash always bypasses cache.
 * - Cleared by `resetPointsWiringCache()` from all points test reset helpers.
 */
const BLOCK_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const MAX_WIRING_CACHE_ENTRIES = 64;

export type VerifiedPointsModuleWiring = {
  readonly implementation: Address;
};

const wiringByBlockHash = new Map<string, VerifiedPointsModuleWiring>();

function cacheKey(
  chainId: number,
  blockHash: Hex | null | undefined,
  pointsAddress: Address,
  susdfrAddress: Address,
): string | null {
  if (typeof blockHash !== "string" || !BLOCK_HASH_RE.test(blockHash)) return null;
  return `${chainId}:${blockHash.toLowerCase()}:${pointsAddress.toLowerCase()}:${susdfrAddress.toLowerCase()}`;
}

export function getVerifiedPointsModuleWiring(
  chainId: number,
  blockHash: Hex | null | undefined,
  pointsAddress: Address,
  susdfrAddress: Address,
): VerifiedPointsModuleWiring | null {
  const key = cacheKey(chainId, blockHash, pointsAddress, susdfrAddress);
  if (!key) return null;
  const hit = wiringByBlockHash.get(key);
  if (!hit) return null;
  wiringByBlockHash.delete(key);
  wiringByBlockHash.set(key, hit);
  return hit;
}

export function setVerifiedPointsModuleWiring(
  chainId: number,
  blockHash: Hex | null | undefined,
  pointsAddress: Address,
  susdfrAddress: Address,
  wiring: VerifiedPointsModuleWiring,
): void {
  const key = cacheKey(chainId, blockHash, pointsAddress, susdfrAddress);
  if (!key) return;
  wiringByBlockHash.delete(key);
  if (wiringByBlockHash.size >= MAX_WIRING_CACHE_ENTRIES) {
    const oldest = wiringByBlockHash.keys().next().value;
    if (oldest !== undefined) wiringByBlockHash.delete(oldest);
  }
  wiringByBlockHash.set(key, wiring);
}

/** Clears verified PointsModule wiring cache entries. Tests only. */
export function resetPointsWiringCache(): void {
  wiringByBlockHash.clear();
}
