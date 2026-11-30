import {cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {YieldPositionPanel} from "@/components/app/YieldPositionPanel";
import {resetLiveYieldClientCacheForTests} from "@/components/site/useLiveYield";

vi.mock("wagmi", () => ({
  useAccount: () => ({address: undefined, chainId: 1}),
  usePublicClient: () => undefined,
  useBlockNumber: () => ({data: undefined}),
  useReadContracts: () => ({data: undefined}),
}));

vi.mock("@/components/app/useBookEconomics", () => ({
  useBookEconomics: () => ({projectedSeniorIncome: null, protocolFeeBps: undefined}),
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
    resetLiveYieldClientCacheForTests();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).startsWith("/api/yield")) {
        return new Response(JSON.stringify(MOCK_YIELD_WIRE), {
          status: 200,
          headers: {"content-type": "application/json"},
        });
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
});
