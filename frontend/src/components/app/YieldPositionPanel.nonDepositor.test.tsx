import {cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {YieldPositionPanel} from "@/components/app/YieldPositionPanel";
import {resetLiveYieldClientCacheForTests} from "@/components/site/useLiveYield";

const panelHarness = vi.hoisted(() => ({
  projectedSeniorIncome: null as bigint | null,
  protocolFeeBps: undefined as number | undefined,
  vaultTotalAssets: undefined as bigint | undefined,
  managementFeeBps: undefined as number | undefined,
  performanceFeeBps: undefined as number | undefined,
}));

vi.mock("@/config/contracts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/config/contracts")>();
  return {...actual, SUPPORTS_VAULT_FEE_ACCOUNTING: true};
});

const mockPublicClient = {
  getBlock: vi.fn(async ({blockNumber}: {blockNumber?: bigint}) => ({
    timestamp: blockNumber === 26_584_271n ? 1_800_000_000n : 1_795_000_000n,
  })),
};

vi.mock("wagmi", () => ({
  useAccount: () => ({address: undefined, chainId: 1}),
  usePublicClient: () => mockPublicClient,
  useBlockNumber: () => ({data: 26_584_271n}),
  useReadContracts: ({contracts}: {contracts: Array<{functionName?: string}>}) => {
    const fns = contracts.map((c) => c.functionName);
    if (fns.includes("totalAssets")) {
      return {
        data: contracts.map((c) => {
          if (c.functionName === "totalAssets" && panelHarness.vaultTotalAssets !== undefined) {
            return {status: "success", result: panelHarness.vaultTotalAssets};
          }
          if (c.functionName === "managementFeeBps" && panelHarness.managementFeeBps !== undefined) {
            return {status: "success", result: panelHarness.managementFeeBps};
          }
          if (c.functionName === "performanceFeeBps" && panelHarness.performanceFeeBps !== undefined) {
            return {status: "success", result: panelHarness.performanceFeeBps};
          }
          return {status: "failure", error: new Error("missing read")};
        }),
      };
    }
    return {data: undefined};
  },
}));

vi.mock("@/components/app/useBookEconomics", () => ({
  useBookEconomics: () => ({
    projectedSeniorIncome: panelHarness.projectedSeniorIncome,
    protocolFeeBps: panelHarness.protocolFeeBps,
  }),
}));

vi.mock("@/components/app/BscPositionPanel", () => ({
  BscPositionPanel: () => null,
}));

vi.mock("@/components/app/BasePositionPanel", () => ({
  BasePositionPanel: () => null,
}));

const MOCK_YIELD_WIRE = {
  ok: true,
  chainId: 1,
  asOfBlock: "26510000",
  asOfIso: "2026-11-29T14:00:00.000Z",
  grossSeniorApyBps: 1044,
  netApyBps: 849,
  protocolFeeBps: 1000,
  managementFeeBps: 100,
  performanceFeeBps: 1000,
  performingFacilityCount: 2,
  totalFacilityCount: 2,
  sharePriceUsd: "1.045000",
  totalVaultAssetsUsd: "1000000.00",
  projectedSeniorIncomeUsd: "104400.00",
  feeAccountingSupported: true,
};

describe("YieldPositionPanel non-depositor live APY & estimator", () => {
  beforeEach(() => {
    panelHarness.projectedSeniorIncome = null;
    panelHarness.protocolFeeBps = undefined;
    panelHarness.vaultTotalAssets = undefined;
    panelHarness.managementFeeBps = undefined;
    panelHarness.performanceFeeBps = undefined;
    resetLiveYieldClientCacheForTests();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).startsWith("/api/yield")) {
        return new Response(JSON.stringify(MOCK_YIELD_WIRE), {
          status: 200,
          headers: {"content-type": "application/json"},
        });
      }
      if (String(input).startsWith("/api/transparency/history")) {
        return new Response(
          JSON.stringify({
            ok: true,
            asOfBlock: "26584271",
            revenue: {
              originationFees: "0",
              interestFees: "24765519290882188451510",
              performanceFees: "0",
              managementFees: "0",
            },
            seniorIncome: "222889673617939696063592",
            seniorIncomeBreakdown: {
              legacyDelivered: "0",
              materializedDelivered: "222889673617939696063592",
              totalDelivered: "222889673617939696063592",
              unissuedSenior: "3270835000000000000000",
              unissuedInterestFees: "25128950000000000000000",
              cumulativeAccruedSenior: "226160508617939696063592",
            },
            credit: {fundedPrincipal: "0", netLoss: "0", rateBps: null, byClass: []},
          }),
          {status: 200, headers: {"content-type": "application/json"}},
        );
      }
      return new Response("Not found", {status: 404});
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("displays live net & gross APY and updates indicative annual USDfr across preset amounts before wallet connection", async () => {
    render(<YieldPositionPanel />);

    await waitFor(() => {
      expect(screen.getAllByText("8.49%").length).toBeGreaterThanOrEqual(2);
    });
    expect(screen.getByText("10.44%")).toBeInTheDocument();
    // Default $10,000 preset at 8.49% net APY -> +849.00 USDfr / year
    expect(screen.getByText("Est. +849.00 USDfr / year")).toBeInTheDocument();

    // Switching preset to $100,000 updates indicative annual USDfr to +8,490.00
    fireEvent.click(screen.getByRole("button", {name: "$100,000"}));
    expect(screen.getByText("Est. +8,490.00 USDfr / year")).toBeInTheDocument();
    expect(screen.getAllByText(/not guaranteed/i).length).toBeGreaterThanOrEqual(2);
  });

  it("WEB-01 & WEB-04: never displays gross APY as net when on-chain fee reads are missing, and displays delivered + unissued continuous-accrual senior income", async () => {
    // On-chain gross is 12.00% (1200 bps), but managementFeeBps & performanceFeeBps reads fail.
    // Must fall back to verified /api/yield net APY (8.49%), NEVER 12.00%.
    panelHarness.projectedSeniorIncome = 120_000n * 10n ** 18n;
    panelHarness.vaultTotalAssets = 1_000_000n * 10n ** 18n;
    panelHarness.managementFeeBps = undefined;
    panelHarness.performanceFeeBps = undefined;

    render(<YieldPositionPanel />);

    await waitFor(() => {
      expect(screen.getAllByText("8.49%").length).toBeGreaterThanOrEqual(2);
    });
    // Gross metric shows 12.00% while net metric shows 8.49% (never 12.00% as net!)
    expect(screen.getByText("Current expected net APY").nextElementSibling).toHaveTextContent("8.49%");
    expect(screen.getByText("Gross senior APY").nextElementSibling).toHaveTextContent("12.00%");

    // WEB-04: Historical senior income renders delivered (222,889.6736 USDfr) + unissued accrual in NAV
    await waitFor(() => {
      expect(screen.getByText("222,889.6736 USDfr")).toBeInTheDocument();
    });
    expect(screen.getByText(/3,270\.8350? USDfr unissued accrual in NAV/i)).toBeInTheDocument();
  });
});
