"use client";

import {useMemo} from "react";
import {useReadContract} from "wagmi";
import {CONTRACTS} from "@/config/contracts";
import {WATERFALL_ABI} from "@/lib/abi";
import {
  calculateBookYield,
  calculateProjectedSeniorIncome,
  type OutstandingLoan,
} from "@/lib/book";
import {useBookFacilities} from "@/components/app/useBookFacilities";
import {PROTOCOL_POLL} from "@/lib/polling";

const POLL = PROTOCOL_POLL;

/**
 * Client-side aggregation over enumerable facility NFTs. Shares `useBookFacilities` with
 * `useCollateralValue` so `/transparency` performs one deduplicated multicall and uses principal-only
 * `accruedDebt.principal` (fallback `deployedTo`) everywhere.
 */
export function useBookEconomics(
  knownFacilityCount?: bigint,
  enabled = true,
  knownProtocolFeeBps?: bigint,
) {
  const {facilityCount, facilities, capped, hasError: facilitiesHasError} = useBookFacilities(
    knownFacilityCount,
    enabled,
  );
  const {
    data: fetchedProtocolFeeBps,
    error: feeError,
    failureReason: feeFailureReason,
  } = useReadContract({
    address: CONTRACTS.WaterfallEngine!,
    abi: WATERFALL_ABI,
    functionName: "protocolFeeBps",
    query: {
      ...POLL,
      enabled: enabled && knownProtocolFeeBps === undefined,
    },
  });
  const feeFailed = enabled && knownProtocolFeeBps === undefined && Boolean(feeFailureReason ?? feeError);
  const resolvedProtocolFeeBps = !enabled
    ? undefined
    : knownProtocolFeeBps !== undefined
      ? knownProtocolFeeBps
      : feeFailed || fetchedProtocolFeeBps === undefined
        ? undefined
        : BigInt(fetchedProtocolFeeBps);

  const loans = useMemo(() => {
    if (!enabled || !facilities) return null;
    return facilities.map(
      (facility): OutstandingLoan => ({
        outstandingPrincipal: facility.outstandingPrincipal,
        interestRateBps: facility.interestRateBps,
        state: facility.state,
      }),
    );
  }, [enabled, facilities]);

  const metrics = useMemo(
    () => (loans === null ? null : calculateBookYield(loans)),
    [loans],
  );
  const projectedSeniorIncome =
    enabled && loans !== null && resolvedProtocolFeeBps !== undefined
      ? calculateProjectedSeniorIncome(loans, resolvedProtocolFeeBps)
      : null;

  return {
    facilityCount,
    metrics,
    protocolFeeBps: resolvedProtocolFeeBps,
    projectedSeniorIncome,
    capped,
    hasError: facilitiesHasError || feeFailed,
  };
}
