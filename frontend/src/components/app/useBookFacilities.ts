"use client";

import {useMemo} from "react";
import {parseAbi} from "viem";
import {useReadContract, useReadContracts} from "wagmi";
import {CONTRACTS, IS_MAINNET} from "@/config/contracts";
import {ATTESTATION_ORACLE_ABI, BRIDGE_ABI, RESERVES_ABI} from "@/lib/abi";
import {
  decodeFacilityCollateral,
  decodeFacilityEconomics,
  resolveFacilityPrincipal,
} from "@/lib/book";
import {PROTOCOL_POLL} from "@/lib/polling";

const POLL = PROTOCOL_POLL;
export const MAX_CLIENT_FACILITIES = 1_000n;
/**
 * Bounds inner callData bytes per Multicall3 `aggregate3` batch so outer encoded calldata stays
 * strictly below `/api/rpc`'s 32,768-byte calldata cap and 160-subcall cap AND aligns chunk
 * boundaries to exact whole facilities (4 + 24 * 4 * 36 = 3,460 bytes = 24 full facilities per
 * batch, never splitting Facility #25 across two multicalls; WEB-12 / R044a / I-01).
 */
export const BOOK_FACILITIES_MULTICALL_BATCH_SIZE = 3_460;
const MULTICALL3_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
const MULTICALL3_TIMESTAMP_ABI = parseAbi([
  "function getCurrentBlockTimestamp() view returns (uint256 timestamp)",
]);

export type DecodedBookFacility = {
  tokenId: bigint;
  classId: number;
  originalPrincipal: bigint;
  ltvBps: bigint;
  interestRateBps: bigint;
  state: number;
  /** Contractual coupon-bearing principal (`accruedDebt.principal` on V2 mainnet; fails closed if missing). */
  outstandingPrincipal: bigint;
  valuation: bigint;
  valuationAsOf: bigint;
};

function decodeValuation(result: unknown): {value: bigint; asOf: bigint} | null {
  if (!result || typeof result !== "object") return null;
  const named = result as {value?: number | bigint; asOf?: number | bigint};
  const positional = result as readonly unknown[];
  const value = named.value ?? (Array.isArray(result) ? positional[0] : undefined);
  const asOf = named.asOf ?? (Array.isArray(result) ? positional[1] : undefined);
  if (
    (typeof value !== "number" && typeof value !== "bigint") ||
    (typeof asOf !== "number" && typeof asOf !== "bigint")
  ) {
    return null;
  }
  return {value: BigInt(value), asOf: BigInt(asOf)};
}

export function decodeBookFacilities(
  facilityCount: bigint | undefined,
  capped: boolean,
  data: readonly {status: "success" | "failure"; result?: unknown}[] | undefined,
  isMainnet: boolean = IS_MAINNET,
): {
  facilityCount: bigint | undefined;
  blockTimestamp: bigint | null;
  facilities: DecodedBookFacility[] | null;
  capped: boolean;
} {
  if (facilityCount === undefined || capped || !data) {
    return {facilityCount, blockTimestamp: null, facilities: null, capped};
  }
  const timestampEntry = data[0];
  const blockTimestamp =
    timestampEntry?.status === "success" && typeof timestampEntry.result === "bigint"
      ? timestampEntry.result
      : null;
  if (facilityCount === 0n) {
    return {facilityCount, blockTimestamp, facilities: [], capped};
  }

  const decoded: DecodedBookFacility[] = [];
  for (let index = 0; index < Number(facilityCount); index++) {
    const offset = 1 + index * 4;
    const facilityEntry = data[offset];
    const deployedEntry = data[offset + 1];
    const accruedEntry = data[offset + 2];
    const valuationEntry = data[offset + 3];
    if (
      facilityEntry?.status !== "success" ||
      deployedEntry?.status !== "success" ||
      valuationEntry?.status !== "success"
    ) {
      return {facilityCount, blockTimestamp, facilities: null, capped};
    }
    const economics = decodeFacilityEconomics(facilityEntry.result);
    const collateral = decodeFacilityCollateral(facilityEntry.result);
    const deployed = deployedEntry.result as bigint | undefined;
    const valuation = decodeValuation(valuationEntry.result);
    if (!economics || !collateral || deployed === undefined || !valuation) {
      return {facilityCount, blockTimestamp, facilities: null, capped};
    }
    // Fail closed on V2 mainnet if `accruedDebt` fails or is unknown for a non-zero facility,
    // never substituting `deployedTo` (which includes uncapitalized/frozen accrued interest; WEB-05 / D017).
    const outstandingPrincipal = resolveFacilityPrincipal({
      deployed,
      accruedEntry,
      isMainnet,
    });
    if (outstandingPrincipal === null) {
      return {facilityCount, blockTimestamp, facilities: null, capped};
    }
    decoded.push({
      tokenId: BigInt(index + 1),
      ...collateral,
      ...economics,
      outstandingPrincipal,
      valuation: valuation.value,
      valuationAsOf: valuation.asOf,
    });
  }
  return {facilityCount, blockTimestamp, facilities: decoded, capped};
}

/** Builds the enumerable facility multicall contract descriptor list (exported for batch-bound tests). */
export function buildBookFacilityContracts(facilityCount: bigint) {
  if (facilityCount > MAX_CLIENT_FACILITIES) return [];
  const perFacility = Array.from({length: Number(facilityCount)}, (_, index) => {
    const tokenId = BigInt(index + 1);
    return [
      {
        address: CONTRACTS.ClaimBridge!,
        abi: BRIDGE_ABI,
        functionName: "facility" as const,
        args: [tokenId] as const,
      },
      {
        address: CONTRACTS.ReserveManager!,
        abi: RESERVES_ABI,
        functionName: "deployedTo" as const,
        args: [tokenId] as const,
      },
      {
        address: CONTRACTS.ReserveManager!,
        abi: RESERVES_ABI,
        functionName: "accruedDebt" as const,
        args: [tokenId] as const,
      },
      {
        address: CONTRACTS.AttestationOracle!,
        abi: ATTESTATION_ORACLE_ABI,
        functionName: "latestValuation" as const,
        args: [tokenId] as const,
      },
    ];
  }).flat();
  return [
    {
      address: MULTICALL3_ADDRESS,
      abi: MULTICALL3_TIMESTAMP_ABI,
      functionName: "getCurrentBlockTimestamp" as const,
    },
    ...perFacility,
  ];
}

/**
 * Shared multicall over enumerable facility NFTs. Used by both `useBookEconomics` and
 * `useCollateralValue` so React Query deduplicates all facility reads into bounded multicall batches,
 * including `Multicall3.getCurrentBlockTimestamp()` (eliminating block-vs-multicall timestamp skew)
 * and `ReserveManager.accruedDebt(tokenId)` (failing closed on mainnet if principal cannot be read).
 */
export function useBookFacilities(knownFacilityCount?: bigint, enabled = true) {
  const {
    data: fetchedFacilityCount,
    error: countError,
    failureReason: countFailureReason,
  } = useReadContract({
    address: CONTRACTS.ClaimBridge!,
    abi: BRIDGE_ABI,
    functionName: "totalOriginated",
    query: {
      ...POLL,
      enabled: enabled && knownFacilityCount === undefined,
    },
  });
  const countFailed = enabled && knownFacilityCount === undefined && Boolean(countFailureReason ?? countError);
  const facilityCount = enabled
    ? (knownFacilityCount ?? (countFailed ? undefined : fetchedFacilityCount))
    : undefined;
  const capped = facilityCount !== undefined && facilityCount > MAX_CLIENT_FACILITIES;

  const contracts = useMemo(() => {
    if (!enabled || facilityCount === undefined || facilityCount > MAX_CLIENT_FACILITIES) return [];
    return buildBookFacilityContracts(facilityCount);
  }, [enabled, facilityCount]);

  const {
    data,
    error: facilitiesError,
    failureReason: facilitiesFailureReason,
  } = useReadContracts({
    contracts,
    allowFailure: true,
    batchSize: BOOK_FACILITIES_MULTICALL_BATCH_SIZE,
    query: {
      ...POLL,
      enabled: enabled && facilityCount !== undefined && facilityCount <= MAX_CLIENT_FACILITIES,
    },
  });
  const facilitiesFailed =
    enabled &&
    facilityCount !== undefined &&
    facilityCount <= MAX_CLIENT_FACILITIES &&
    Boolean(facilitiesFailureReason ?? facilitiesError);
  const hasError = countFailed || facilitiesFailed;

  return useMemo(() => {
    const effectiveData = enabled && !facilitiesFailed ? data : undefined;
    const decoded = decodeBookFacilities(facilityCount, capped, effectiveData);
    // Surface partial `allowFailure: true` subcall or decode failures (where outer multicall
    // succeeded without transport error, yet fail-closed decoding returned `facilities: null`).
    const decodeFailed =
      enabled &&
      facilityCount !== undefined &&
      !capped &&
      !facilitiesFailed &&
      effectiveData !== undefined &&
      decoded.facilities === null;
    return {
      ...decoded,
      hasError: hasError || decodeFailed,
    };
  }, [capped, data, enabled, facilitiesFailed, facilityCount, hasError]);
}
