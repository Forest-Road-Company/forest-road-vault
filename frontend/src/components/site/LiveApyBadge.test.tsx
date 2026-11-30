import {cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {SiteNav} from "@/components/site/SiteNav";
import {HeroLiveStats} from "@/components/site/HeroLiveStats";
import {resetLiveYieldClientCacheForTests} from "@/components/site/useLiveYield";

vi.mock("next/navigation", () => ({
  useSelectedLayoutSegment: () => null,
}));

vi.mock("wagmi", () => ({
  useReadContracts: () => ({data: undefined}),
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

describe("continuous global live APY visibility (SiteNav + HeroLiveStats)", () => {
  beforeEach(() => {
    resetLiveYieldClientCacheForTests();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders live sUSDfr APY in both desktop nav pill and mobile sticky strip with a single deduplicated /api/yield fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(MOCK_YIELD_WIRE), {
        status: 200,
        headers: {"content-type": "application/json"},
      }),
    );

    render(
      <>
        <SiteNav />
        <HeroLiveStats />
      </>,
    );

    await waitFor(() => {
      // Desktop nav pill + mobile sticky strip + HeroLiveStats headline + HeroLiveStats live strip
      expect(screen.getAllByText("8.49%").length).toBeGreaterThanOrEqual(4);
    });

    // Deduplicated across all mounted LiveApyBadge & HeroLiveStats instances
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith("/api/yield", expect.objectContaining({method: "GET"}));

    // Opening mobile drawer also exposes live APY summary
    fireEvent.click(screen.getByRole("button", {name: "Open menu"}));
    expect(screen.getByText("Current sUSDfr APY")).toBeInTheDocument();
    expect(screen.getByText(/Variable net APY/)).toBeInTheDocument();
  });
});
