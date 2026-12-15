import {
  calculateHistoricalNetDefaultMetrics,
  type HistoricalNetDefaultMetrics,
} from "@/lib/book";

type OriginatedArgs = {tokenId?: bigint; classId?: bigint};
type FundedArgs = {tokenId?: bigint; principal?: bigint};
type LossArgs = {classId?: bigint; loss?: bigint};
type FeeArgs = {fee?: bigint};
type DistributedArgs = {fee?: bigint; toVault?: bigint};
type MaterializedArgs = {senior?: bigint; fee?: bigint};
type VaultFeeArgs = {feeAssets?: bigint};

export interface UnissuedAccrualSnapshot {
  seniorUnissued: bigint;
  feeUnissued: bigint;
}

export interface SeniorIncomeBreakdown {
  /** Legacy pre-continuous-accrual `WaterfallEngine.Distributed.toVault` deliveries. */
  legacyDelivered: bigint;
  /** Continuous-accrual `ReserveManager.AccrualMaterialized.senior` physical deliveries. */
  materializedDelivered: bigint;
  /** Cumulative delivered senior tokens (`legacyDelivered + materializedDelivered`). */
  totalDelivered: bigint;
  /** Unissued senior accrual at `asOfBlock` (`ReserveManager.accrualSnapshot().seniorUnissued`), already reflected in NAV. */
  unissuedSenior: bigint;
  /** Unissued interest-fee accrual at `asOfBlock` (`ReserveManager.accrualSnapshot().feeUnissued`). */
  unissuedInterestFees: bigint;
  /** Cumulative accrued senior income (`totalDelivered + unissuedSenior`) with zero double-counting across deliveries. */
  cumulativeAccruedSenior: bigint;
}

export interface TransparencyHistory {
  asOfBlock: bigint;
  /** Optional unix timestamp (seconds) of `asOfBlock`, so browsers avoid extra `eth_getBlockByNumber` calls. */
  asOfTimestamp?: bigint;
  /** Optional unix timestamp (seconds) of `PROTOCOL_DEPLOYMENT_BLOCK`. */
  deploymentTimestamp?: bigint;
  revenue: {
    originationFees: bigint;
    /** Cumulative delivered interest fees (`WaterfallEngine.Distributed.fee + ReserveManager.AccrualMaterialized.fee`). */
    interestFees: bigint;
    performanceFees: bigint;
    managementFees: bigint;
  };
  /** Cumulative delivered senior income to sUSDfr (`legacyDelivered + materializedDelivered`). */
  seniorIncome: bigint;
  /** Disaggregated senior-income & unissued continuous-accrual accounting at `asOfBlock` (WEB-04 / D005). */
  seniorIncomeBreakdown: SeniorIncomeBreakdown;
  credit: HistoricalNetDefaultMetrics;
}

export interface TransparencyHistoryWire {
  ok: true;
  asOfBlock: string;
  asOfTimestamp?: string;
  deploymentTimestamp?: string;
  revenue: {
    originationFees: string;
    interestFees: string;
    performanceFees: string;
    managementFees: string;
  };
  seniorIncome: string;
  seniorIncomeBreakdown: {
    legacyDelivered: string;
    materializedDelivered: string;
    totalDelivered: string;
    unissuedSenior: string;
    unissuedInterestFees: string;
    cumulativeAccruedSenior: string;
  };
  credit: {
    fundedPrincipal: string;
    netLoss: string;
    rateBps: string | null;
    byClass: Array<{
      classId: number;
      fundedPrincipal: string;
      netLoss: string;
      rateBps: string | null;
    }>;
  };
}

function required(value: bigint | undefined, field: string): bigint {
  if (value === undefined) throw new Error(`incomplete ${field} event`);
  return value;
}

function sumFees(events: readonly FeeArgs[], field: string): bigint {
  return events.reduce((sum, event) => sum + required(event.fee, field), 0n);
}

function sumVaultFees(events: readonly VaultFeeArgs[], field: string): bigint {
  return events.reduce((sum, event) => sum + required(event.feeAssets, field), 0n);
}

export function summarizeTransparencyHistory(input: {
  asOfBlock: bigint;
  asOfTimestamp?: bigint;
  deploymentTimestamp?: bigint;
  classIds: readonly number[];
  originated: readonly OriginatedArgs[];
  funded: readonly FundedArgs[];
  losses: readonly LossArgs[];
  originationFees: readonly FeeArgs[];
  distributions: readonly DistributedArgs[];
  materializations?: readonly MaterializedArgs[];
  unissuedAccrual?: UnissuedAccrualSnapshot;
  performanceFees: readonly VaultFeeArgs[];
  managementFees: readonly VaultFeeArgs[];
}): TransparencyHistory {
  const classByToken = new Map<bigint, number>();
  for (const event of input.originated) {
    const tokenId = required(event.tokenId, "Originated");
    const classId = Number(required(event.classId, "Originated"));
    classByToken.set(tokenId, classId);
  }

  const funded = input.funded.map((event) => {
    const tokenId = required(event.tokenId, "Funded");
    const principal = required(event.principal, "Funded");
    const classId = classByToken.get(tokenId);
    if (classId === undefined) throw new Error(`missing origination for funded facility ${tokenId}`);
    return {classId, principal};
  });
  const losses = input.losses.map((event) => ({
    classId: Number(required(event.classId, "LossRealized")),
    loss: required(event.loss, "LossRealized"),
  }));
  const legacyDelivered = input.distributions.reduce((sum, event) => sum + (event.toVault ?? 0n), 0n);
  const materializations = input.materializations ?? [];
  const materializedDelivered = materializations.reduce(
    (sum, event) => sum + required(event.senior, "AccrualMaterialized"),
    0n,
  );
  const materializedFees = materializations.reduce(
    (sum, event) => sum + required(event.fee, "AccrualMaterialized"),
    0n,
  );
  const totalDelivered = legacyDelivered + materializedDelivered;
  const unissuedSenior = input.unissuedAccrual?.seniorUnissued ?? 0n;
  const unissuedInterestFees = input.unissuedAccrual?.feeUnissued ?? 0n;
  // On-chain delivery decrements `seniorUnissued` by the exact `AccrualMaterialized.senior`
  // amount in the same transaction, so `totalDelivered + unissuedSenior` equals cumulative
  // accrued senior income with zero double-counting across deliveries (WEB-04 / D005).
  const cumulativeAccruedSenior = totalDelivered + unissuedSenior;

  return {
    asOfBlock: input.asOfBlock,
    ...(input.asOfTimestamp !== undefined ? {asOfTimestamp: input.asOfTimestamp} : {}),
    ...(input.deploymentTimestamp !== undefined ? {deploymentTimestamp: input.deploymentTimestamp} : {}),
    revenue: {
      originationFees: sumFees(input.originationFees, "OriginationFeeCharged"),
      interestFees: sumFees(input.distributions, "Distributed") + materializedFees,
      performanceFees: sumVaultFees(input.performanceFees, "PerformanceFeeAccrued"),
      managementFees: sumVaultFees(input.managementFees, "ManagementFeeAccrued"),
    },
    seniorIncome: totalDelivered,
    seniorIncomeBreakdown: {
      legacyDelivered,
      materializedDelivered,
      totalDelivered,
      unissuedSenior,
      unissuedInterestFees,
      cumulativeAccruedSenior,
    },
    credit: calculateHistoricalNetDefaultMetrics(funded, losses, input.classIds),
  };
}

export function serializeTransparencyHistory(history: TransparencyHistory): TransparencyHistoryWire {
  return {
    ok: true,
    asOfBlock: history.asOfBlock.toString(),
    ...(history.asOfTimestamp !== undefined ? {asOfTimestamp: history.asOfTimestamp.toString()} : {}),
    ...(history.deploymentTimestamp !== undefined
      ? {deploymentTimestamp: history.deploymentTimestamp.toString()}
      : {}),
    revenue: {
      originationFees: history.revenue.originationFees.toString(),
      interestFees: history.revenue.interestFees.toString(),
      performanceFees: history.revenue.performanceFees.toString(),
      managementFees: history.revenue.managementFees.toString(),
    },
    seniorIncome: history.seniorIncome.toString(),
    seniorIncomeBreakdown: {
      legacyDelivered: history.seniorIncomeBreakdown.legacyDelivered.toString(),
      materializedDelivered: history.seniorIncomeBreakdown.materializedDelivered.toString(),
      totalDelivered: history.seniorIncomeBreakdown.totalDelivered.toString(),
      unissuedSenior: history.seniorIncomeBreakdown.unissuedSenior.toString(),
      unissuedInterestFees: history.seniorIncomeBreakdown.unissuedInterestFees.toString(),
      cumulativeAccruedSenior: history.seniorIncomeBreakdown.cumulativeAccruedSenior.toString(),
    },
    credit: {
      fundedPrincipal: history.credit.fundedPrincipal.toString(),
      netLoss: history.credit.netLoss.toString(),
      rateBps: history.credit.rateBps?.toString() ?? null,
      byClass: [...history.credit.byClass.entries()].map(([classId, metrics]) => ({
        classId,
        fundedPrincipal: metrics.fundedPrincipal.toString(),
        netLoss: metrics.netLoss.toString(),
        rateBps: metrics.rateBps?.toString() ?? null,
      })),
    },
  };
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function decimal(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new Error(`${field} must be an unsigned decimal string`);
  }
  return BigInt(value);
}

function nullableDecimal(value: unknown, field: string): bigint | null {
  return value === null ? null : decimal(value, field);
}

export function parseTransparencyHistoryResponse(value: unknown): TransparencyHistory {
  const root = record(value, "history response");
  if (root.ok !== true) throw new Error("history response was not successful");
  const revenue = record(root.revenue, "revenue");
  const credit = record(root.credit, "credit");
  if (!Array.isArray(credit.byClass)) throw new Error("credit.byClass must be an array");
  const byClass = new Map<number, {fundedPrincipal: bigint; netLoss: bigint; rateBps: bigint | null}>();
  for (const rawSlice of credit.byClass) {
    const slice = record(rawSlice, "credit class");
    if (!Number.isSafeInteger(slice.classId) || Number(slice.classId) <= 0) {
      throw new Error("credit classId must be a positive integer");
    }
    const classId = Number(slice.classId);
    if (byClass.has(classId)) throw new Error(`duplicate credit class ${classId}`);
    byClass.set(classId, {
      fundedPrincipal: decimal(slice.fundedPrincipal, "credit class fundedPrincipal"),
      netLoss: decimal(slice.netLoss, "credit class netLoss"),
      rateBps: nullableDecimal(slice.rateBps, "credit class rateBps"),
    });
  }
  const seniorIncome = root.seniorIncome === undefined ? 0n : decimal(root.seniorIncome, "seniorIncome");
  let seniorIncomeBreakdown: SeniorIncomeBreakdown;
  if (root.seniorIncomeBreakdown !== undefined) {
    const b = record(root.seniorIncomeBreakdown, "seniorIncomeBreakdown");
    seniorIncomeBreakdown = {
      legacyDelivered: decimal(b.legacyDelivered, "seniorIncomeBreakdown.legacyDelivered"),
      materializedDelivered: decimal(
        b.materializedDelivered,
        "seniorIncomeBreakdown.materializedDelivered",
      ),
      totalDelivered: decimal(b.totalDelivered, "seniorIncomeBreakdown.totalDelivered"),
      unissuedSenior: decimal(b.unissuedSenior, "seniorIncomeBreakdown.unissuedSenior"),
      unissuedInterestFees: decimal(
        b.unissuedInterestFees,
        "seniorIncomeBreakdown.unissuedInterestFees",
      ),
      cumulativeAccruedSenior: decimal(
        b.cumulativeAccruedSenior,
        "seniorIncomeBreakdown.cumulativeAccruedSenior",
      ),
    };
  } else {
    seniorIncomeBreakdown = {
      legacyDelivered: seniorIncome,
      materializedDelivered: 0n,
      totalDelivered: seniorIncome,
      unissuedSenior: 0n,
      unissuedInterestFees: 0n,
      cumulativeAccruedSenior: seniorIncome,
    };
  }
  const asOfTimestamp =
    root.asOfTimestamp === undefined ? undefined : decimal(root.asOfTimestamp, "asOfTimestamp");
  const deploymentTimestamp =
    root.deploymentTimestamp === undefined
      ? undefined
      : decimal(root.deploymentTimestamp, "deploymentTimestamp");
  return {
    asOfBlock: decimal(root.asOfBlock, "asOfBlock"),
    ...(asOfTimestamp !== undefined ? {asOfTimestamp} : {}),
    ...(deploymentTimestamp !== undefined ? {deploymentTimestamp} : {}),
    revenue: {
      originationFees: decimal(revenue.originationFees, "originationFees"),
      interestFees: decimal(revenue.interestFees, "interestFees"),
      performanceFees: decimal(revenue.performanceFees, "performanceFees"),
      managementFees: decimal(revenue.managementFees, "managementFees"),
    },
    seniorIncome,
    seniorIncomeBreakdown,
    credit: {
      fundedPrincipal: decimal(credit.fundedPrincipal, "fundedPrincipal"),
      netLoss: decimal(credit.netLoss, "netLoss"),
      rateBps: nullableDecimal(credit.rateBps, "rateBps"),
      byClass,
    },
  };
}
