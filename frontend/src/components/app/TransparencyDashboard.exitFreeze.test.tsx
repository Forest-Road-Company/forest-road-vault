import {render, screen} from "@testing-library/react";
import {afterEach, beforeAll, describe, expect, it, vi} from "vitest";
import {TransparencyDashboard} from "@/components/app/TransparencyDashboard";
import {
  LEGACY_IMPLEMENTATION_SLOT,
  RELEASED_IMPLEMENTATION_SLOT,
  readFailures,
} from "@/test/fixtures/contractReadErrors";

/** Audit JO-04: the dashboard's redemption-queue status on the pre-release and released vault. */

const NOW = 1_800_000_000;

vi.mock("@/config/contracts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/config/contracts")>();
  return {...actual, CHAIN_ID: 1, CONTRACTS: {...actual.CONTRACTS, sUSDfr: "0xAF559d1D59B33ca4b950AB2091372Af8a773E234"}};
});

let exposure: bigint | undefined;
let exposureError: unknown = null;
let implementationSlot: unknown;
let settlingFlag = false;
let pausedFlag = false;
let headlineError: unknown = null;
let headlineFacilities: bigint | undefined;
let headlineProtocolFeeBps: number | undefined;
const bookEconomicsSpy = vi.fn();
const collateralValueSpy = vi.fn();

/** The headline multicall: an open epoch (ends in one hour) with one queued request at the head. */
function headline(length: number) {
  const rows: unknown[] = Array.from({length}, () => ({status: "success", result: undefined}));
  if (headlineFacilities !== undefined) rows[8] = {status: "success", result: headlineFacilities};
  rows[11] = {status: "success", result: 3n};
  rows[12] = {status: "success", result: BigInt(NOW + 3_600)};
  rows[13] = {status: "success", result: 10n ** 24n};
  rows[15] = {status: "success", result: 1n};
  rows[16] = {status: "success", result: 0n};
  if (headlineProtocolFeeBps !== undefined) rows[17] = {status: "success", result: headlineProtocolFeeBps};
  rows[31] = {status: "success", result: false};
  rows[35] = {status: "success", result: settlingFlag};
  if (length > 59) rows[59] = {status: "success", result: pausedFlag};
  return rows;
}

vi.mock("wagmi", () => ({
  useBlockNumber: () => ({data: undefined}),
  useReadContracts: ({contracts}: {contracts: unknown[]}) => ({
    data: contracts.length >= 32 ? headline(contracts.length) : undefined,
    error: contracts.length >= 32 ? headlineError : null,
    failureReason: null,
  }),
  useReadContract: ({functionName}: {functionName: string}) =>
    functionName === "unresolvedPastDueExposure"
      ? {data: exposure, error: exposureError}
      : {data: undefined, error: null},
  useStorageAt: ({query}: {query?: {enabled?: unknown}}) => ({data: query?.enabled ? implementationSlot : undefined}),
}));
vi.mock("@/components/app/useBookEconomics", () => ({
  useBookEconomics: (...args: unknown[]) => {
    bookEconomicsSpy(...args);
    return {metrics: undefined};
  },
}));
vi.mock("@/components/app/useCollateralValue", () => ({
  useCollateralValue: (...args: unknown[]) => {
    collateralValueSpy(...args);
    return {metrics: undefined};
  },
}));
vi.mock("@/components/app/useNowSeconds", () => ({useNowSeconds: () => NOW}));

type Failures = Awaited<ReturnType<typeof readFailures>>;
let failures: Failures;
beforeAll(async () => {
  failures = await readFailures();
});

afterEach(() => {
  exposure = undefined;
  exposureError = null;
  implementationSlot = undefined;
  settlingFlag = false;
  pausedFlag = false;
  headlineError = null;
  headlineFacilities = undefined;
  headlineProtocolFeeBps = undefined;
  bookEconomicsSpy.mockClear();
  collateralValueSpy.mockClear();
});

const status = () => screen.getByText("Settlement status").nextElementSibling?.textContent;

describe("TransparencyDashboard settlement status (JO-04)", () => {
  it("LC-03: cached zero exposure does not show an open epoch after the latest read failed", () => {
    exposure = 0n;
    exposureError = failures.http;
    render(<TransparencyDashboard />);
    expect(status()).toBe("–");
  });
  it("the pre-release vault shows the epoch countdown, not a permanent dash", () => {
    exposureError = failures.multicallEmpty;
    implementationSlot = LEGACY_IMPLEMENTATION_SLOT;
    render(<TransparencyDashboard />);
    expect(status()).toBe("ends in 1h 0m");
  });

  it("an empty revert from any other implementation, or a transport failure, shows no status", () => {
    exposureError = failures.multicallEmpty;
    implementationSlot = RELEASED_IMPLEMENTATION_SLOT;
    const {unmount} = render(<TransparencyDashboard />);
    expect(status()).toBe("–");
    unmount();
    exposureError = failures.timeout;
    implementationSlot = LEGACY_IMPLEMENTATION_SLOT;
    render(<TransparencyDashboard />);
    expect(status()).toBe("–");
  });

  it("the released vault's freeze is shown", () => {
    exposure = 2n;
    render(<TransparencyDashboard />);
    expect(status()).toBe("settlement paused · awaiting verified loan resolution");
  });

  it("fails closed when isSettling is true while unresolvedPastDueExposure is undefined or headline multicall errors", () => {
    settlingFlag = true;
    exposure = undefined;
    const {unmount} = render(<TransparencyDashboard />);
    expect(status()).toBe("–");
    unmount();

    settlingFlag = true;
    exposure = 0n;
    headlineError = failures.http;
    render(<TransparencyDashboard />);
    expect(status()).toBe("–");
  });

  it("surfaces guardian pause on RedemptionQueue directly in Settlement status", () => {
    pausedFlag = true;
    exposure = 0n;
    render(<TransparencyDashboard />);
    expect(status()).toBe("paused · queue settlement paused");
  });

  it("gates useBookEconomics and useCollateralValue on live headline facilities and disables them fail-closed on headline error", () => {
    // 1. Before facilities resolves -> enabled === false (no duplicate totalOriginated/protocolFeeBps reads).
    headlineFacilities = undefined;
    const {unmount} = render(<TransparencyDashboard />);
    expect(bookEconomicsSpy).toHaveBeenLastCalledWith(undefined, false, undefined);
    expect(collateralValueSpy).toHaveBeenLastCalledWith(undefined, false);
    unmount();

    // 2. When headline resolves with facilities=17n and protocolFeeBps=1000 -> enabled === true + forwarded fee.
    headlineFacilities = 17n;
    headlineProtocolFeeBps = 1_000;
    const {unmount: unmountReady} = render(<TransparencyDashboard />);
    expect(bookEconomicsSpy).toHaveBeenLastCalledWith(17n, true, 1_000n);
    expect(collateralValueSpy).toHaveBeenLastCalledWith(17n, true);
    unmountReady();

    // 3. When headline multicall errors -> fails closed with enabled === false even if stale count existed.
    headlineError = failures.http;
    render(<TransparencyDashboard />);
    expect(bookEconomicsSpy).toHaveBeenLastCalledWith(undefined, false, undefined);
    expect(collateralValueSpy).toHaveBeenLastCalledWith(undefined, false);
  });
});
