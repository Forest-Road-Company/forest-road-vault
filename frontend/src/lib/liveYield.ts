import {calculateProjectedSeniorIncome, type OutstandingLoan} from "@/lib/book";

const BPS = 10_000n;
const WAD = 10n ** 18n;
const ACTIVE = 1;
const AMORTIZING = 2;

export interface LiveVaultYieldInput {
  readonly chainId: number;
  readonly asOfBlock: bigint;
  readonly asOfIso: string;
  readonly loans: readonly OutstandingLoan[];
  readonly protocolFeeBps: bigint;
  readonly totalVaultAssets: bigint;
  readonly shareExchangeRate: bigint | null;
  readonly managementFeeBps: bigint;
  readonly performanceFeeBps: bigint;
  readonly feeAccountingSupported: boolean;
}

export interface LiveVaultYieldWire {
  readonly ok: true;
  readonly chainId: number;
  readonly asOfBlock: string;
  readonly asOfIso: string;
  /** Contractual annual performing-book yield after Waterfall protocolFeeBps, before ADR-0031 vault fees (bps). */
  readonly grossSeniorApyBps: number | null;
  /** Conservative indicative net APY after Waterfall protocolFeeBps, annual managementFeeBps, and performanceFeeBps (bps). */
  readonly netApyBps: number | null;
  readonly protocolFeeBps: number;
  readonly managementFeeBps: number;
  readonly performanceFeeBps: number;
  readonly performingFacilityCount: number;
  readonly totalFacilityCount: number;
  /** sUSDfr currentExchangeRate formatted to 6 decimals (USDfr per sUSDfr), or null. */
  readonly sharePriceUsd: string | null;
  readonly totalVaultAssetsUsd: string;
  readonly projectedSeniorIncomeUsd: string;
  readonly feeAccountingSupported: boolean;
}

function formatWadDecimal(value: bigint, decimals: number): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const scale = 10n ** BigInt(18 - decimals);
  const rounded = abs / scale;
  const div = 10n ** BigInt(decimals);
  const whole = rounded / div;
  const frac = (rounded % div).toString().padStart(decimals, "0");
  return `${negative ? "-" : ""}${whole.toString()}.${frac}`;
}

/**
 * Computes conservative net indicative APY (in bps) from gross senior APY (after Waterfall fee)
 * and ADR-0031 vault management + global-HWM performance fees.
 *
 * Formula:
 *   afterManagement = max(0, grossSeniorApyBps - managementFeeBps)
 *   netApyBps = floor(afterManagement * (10_000 - performanceFeeBps) / 10_000)
 */
export function computeNetApyBps(
  grossSeniorApyBps: bigint | null,
  managementFeeBps: bigint,
  performanceFeeBps: bigint,
  feeAccountingSupported: boolean,
): bigint | null {
  if (grossSeniorApyBps === null) return null;
  if (grossSeniorApyBps <= 0n) return 0n;
  if (!feeAccountingSupported) return grossSeniorApyBps;
  const mgmt = managementFeeBps < 0n ? 0n : managementFeeBps > BPS ? BPS : managementFeeBps;
  const perf = performanceFeeBps < 0n ? 0n : performanceFeeBps > BPS ? BPS : performanceFeeBps;
  const afterMgmt = grossSeniorApyBps > mgmt ? grossSeniorApyBps - mgmt : 0n;
  return (afterMgmt * (BPS - perf)) / BPS;
}

/**
 * Pure canonical calculation for `/api/yield`: derives current variable sUSDfr APY strictly from
 * live on-chain performing credit facilities (`state in {ACTIVE, AMORTIZING}`), Waterfall
 * `protocolFeeBps`, `sUSDfr.totalAssets()`, and ADR-0031 vault fee parameters.
 *
 * Returns `null` APY fields whenever `totalVaultAssets <= 0n` rather than inventing a rate.
 */
export function computeLiveVaultYield(input: LiveVaultYieldInput): LiveVaultYieldWire {
  const projectedSeniorIncome = calculateProjectedSeniorIncome(input.loans, input.protocolFeeBps);
  const performingFacilityCount = input.loans.filter(
    (loan) => loan.outstandingPrincipal > 0n && (loan.state === ACTIVE || loan.state === AMORTIZING),
  ).length;

  const grossBpsBig =
    input.totalVaultAssets > 0n
      ? (projectedSeniorIncome * BPS) / input.totalVaultAssets
      : null;

  const netBpsBig = computeNetApyBps(
    grossBpsBig,
    input.managementFeeBps,
    input.performanceFeeBps,
    input.feeAccountingSupported,
  );

  const sharePriceUsd =
    input.shareExchangeRate !== null && input.shareExchangeRate > 0n
      ? formatWadDecimal(input.shareExchangeRate, 6)
      : null;

  return {
    ok: true,
    chainId: input.chainId,
    asOfBlock: input.asOfBlock.toString(),
    asOfIso: input.asOfIso,
    grossSeniorApyBps: grossBpsBig === null ? null : Number(grossBpsBig),
    netApyBps: netBpsBig === null ? null : Number(netBpsBig),
    protocolFeeBps: Number(input.protocolFeeBps),
    managementFeeBps: input.feeAccountingSupported ? Number(input.managementFeeBps) : 0,
    performanceFeeBps: input.feeAccountingSupported ? Number(input.performanceFeeBps) : 0,
    performingFacilityCount,
    totalFacilityCount: input.loans.length,
    sharePriceUsd,
    totalVaultAssetsUsd: formatWadDecimal(input.totalVaultAssets, 2),
    projectedSeniorIncomeUsd: formatWadDecimal(projectedSeniorIncome, 2),
    feeAccountingSupported: input.feeAccountingSupported,
  };
}

export function formatYieldPercent(bps: number | null | undefined): string {
  if (typeof bps !== "number" || !Number.isFinite(bps) || bps < 0) return "–";
  return `${(bps / 100).toFixed(2)}%`;
}

export function estimateAnnualYieldUsd(depositUsd: number, apyBps: number | null | undefined): number | null {
  if (!Number.isFinite(depositUsd) || depositUsd <= 0) return null;
  if (typeof apyBps !== "number" || !Number.isFinite(apyBps) || apyBps < 0) return null;
  return (depositUsd * apyBps) / 10_000;
}

export function parseLiveVaultYieldWire(raw: unknown): LiveVaultYieldWire | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.ok !== true) return null;
  if (typeof obj.chainId !== "number" || !Number.isInteger(obj.chainId)) return null;
  if (typeof obj.asOfBlock !== "string" || !/^\d+$/.test(obj.asOfBlock)) return null;
  if (typeof obj.asOfIso !== "string" || obj.asOfIso.length === 0) return null;
  const validOptionalBps = (v: unknown) =>
    v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);
  if (!validOptionalBps(obj.grossSeniorApyBps) || !validOptionalBps(obj.netApyBps)) return null;
  if (
    typeof obj.protocolFeeBps !== "number" ||
    typeof obj.managementFeeBps !== "number" ||
    typeof obj.performanceFeeBps !== "number" ||
    typeof obj.performingFacilityCount !== "number" ||
    typeof obj.totalFacilityCount !== "number" ||
    typeof obj.totalVaultAssetsUsd !== "string" ||
    typeof obj.projectedSeniorIncomeUsd !== "string" ||
    typeof obj.feeAccountingSupported !== "boolean"
  ) {
    return null;
  }
  if (obj.sharePriceUsd !== null && typeof obj.sharePriceUsd !== "string") return null;
  return obj as unknown as LiveVaultYieldWire;
}

export {WAD};
