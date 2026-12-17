import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {SiteNav} from "@/components/site/SiteNav";
import {HeroLiveStats, useHomeProtocolStats} from "@/components/site/HeroLiveStats";
import {resetLiveYieldClientCacheForTests, useLiveYield} from "@/components/site/useLiveYield";

vi.mock("next/navigation", () => ({
  useSelectedLayoutSegment: () => null,
}));

const homeReadMock = vi.hoisted(() => ({
  result: {data: undefined as unknown, error: null as unknown, failureReason: null as unknown},
}));

vi.mock("wagmi", () => ({
  useReadContracts: () => homeReadMock.result,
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
    homeReadMock.result = {data: undefined, error: null, failureReason: null};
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

  it("WEB-02: switches from green Current to amber Stale with asOf UTC timestamp after 200 followed by 502 refresh", async () => {
    vi.useFakeTimers({shouldAdvanceTime: true});
    try {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(JSON.stringify({...MOCK_YIELD_WIRE, stale: false}), {
            status: 200,
            headers: {"content-type": "application/json"},
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ok: false, error: "rpc_unavailable"}), {
            status: 502,
            headers: {"content-type": "application/json"},
          }),
        );

      const {container} = render(
        <>
          <SiteNav />
          <HeroLiveStats />
        </>,
      );

      await waitFor(() => {
        expect(screen.getAllByText("8.49%").length).toBeGreaterThanOrEqual(4);
      });
      // Initial fresh load shows Current state and green indicator
      expect(screen.getByText(/Current net APY/)).toBeInTheDocument();
      expect(container.querySelector(".bg-ok")).not.toBeNull();
      expect(container.querySelector(".bg-warn")).toBeNull();

      // Advance past 180s poll interval so refresh runs and receives 502
      await act(async () => {
        await vi.advanceTimersByTimeAsync(181_000);
      });

      await waitFor(() => {
        expect(fetchSpy).toHaveBeenCalledTimes(2);
      });

      // Green "Current" state clears and amber stale state + asOf timestamp render
      await waitFor(() => {
        expect(screen.queryByText(/^Current net APY/)).not.toBeInTheDocument();
        expect(screen.getAllByText(/Stale/i).length).toBeGreaterThanOrEqual(1);
        expect(screen.getAllByText(/2026-11-29 14:00 UTC/).length).toBeGreaterThanOrEqual(1);
      });
      expect(container.querySelector(".bg-ok")).toBeNull();
      expect(container.querySelector(".bg-warn")).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("WEB-02: renders stale indicator immediately when /api/yield returns stale: true", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({...MOCK_YIELD_WIRE, stale: true}), {
        status: 200,
        headers: {"content-type": "application/json"},
      }),
    );

    const {container} = render(
      <>
        <SiteNav />
        <HeroLiveStats />
      </>,
    );

    await waitFor(() => {
      expect(screen.getAllByText(/Stale/i).length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText(/2026-11-29 14:00 UTC/).length).toBeGreaterThanOrEqual(1);
    });
    expect(container.querySelector(".bg-ok")).toBeNull();
    expect(container.querySelector(".bg-warn")).not.toBeNull();
  });

  it("keeps healthy s-maxage=300 CDN hits (Age: 240 with JSON stale: false) in green Current state", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({...MOCK_YIELD_WIRE, stale: false}), {
        status: 200,
        headers: {"content-type": "application/json", age: "240"},
      }),
    );

    const {container} = render(
      <>
        <SiteNav />
        <HeroLiveStats />
      </>,
    );

    await waitFor(() => {
      expect(screen.getAllByText("8.49%").length).toBeGreaterThanOrEqual(4);
    });
    expect(screen.getByText(/Current net APY/)).toBeInTheDocument();
    expect(container.querySelector(".bg-ok")).not.toBeNull();
    expect(container.querySelector(".bg-warn")).toBeNull();
  });

  it("M-02: detects CDN stale-if-error responses via HTTP Age header (Age: 450 with JSON stale: false) and clears green Current state", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({...MOCK_YIELD_WIRE, stale: false}), {
        status: 200,
        headers: {"content-type": "application/json", age: "450"},
      }),
    );

    const {container} = render(
      <>
        <SiteNav />
        <HeroLiveStats />
      </>,
    );

    await waitFor(() => {
      expect(screen.getAllByText(/Stale/i).length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText(/2026-11-29 14:00 UTC/).length).toBeGreaterThanOrEqual(1);
    });
    expect(screen.queryByText(/^Current net APY/)).not.toBeInTheDocument();
    expect(container.querySelector(".bg-ok")).toBeNull();
    expect(container.querySelector(".bg-warn")).not.toBeNull();
  });

  it("refreshes a healthy Age: 350 SWR CDN response ahead of the 420s TTL without flashing stale", async () => {
    vi.useFakeTimers();
    try {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(JSON.stringify({...MOCK_YIELD_WIRE, stale: false}), {
            status: 200,
            headers: {"content-type": "application/json", age: "350"},
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({...MOCK_YIELD_WIRE, stale: false}), {
            status: 200,
            headers: {"content-type": "application/json", age: "0"},
          }),
        );

      function Probe() {
        const state = useLiveYield();
        return <span data-testid="stale">{state.phase === "ready" ? String(state.stale) : state.phase}</span>;
      }

      render(<Probe />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByTestId("stale")).toHaveTextContent("false");

      // Advance 45s (past the 40s pre-stale refresh lead for Age: 350, well before 420s TTL):
      // dynamic timer must refresh before the cached response ever crosses STALE_CLIENT_TTL_MS.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(45_000);
      });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("stale")).toHaveTextContent("false");
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off on /api/yield 502 errors and CDN stale-if-error responses instead of polling every 15s", async () => {
    vi.useFakeTimers();
    try {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(JSON.stringify({...MOCK_YIELD_WIRE, stale: false}), {
            status: 200,
            headers: {"content-type": "application/json", age: "350"},
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ok: false, error: "rpc_unavailable"}), {
            status: 502,
            headers: {"content-type": "application/json"},
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ok: false, error: "rpc_unavailable"}), {
            status: 502,
            headers: {"content-type": "application/json"},
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({...MOCK_YIELD_WIRE, stale: false}), {
            status: 200,
            headers: {"content-type": "application/json", age: "400"},
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({...MOCK_YIELD_WIRE, stale: false}), {
            status: 200,
            headers: {"content-type": "application/json", age: "0"},
          }),
        );

      function Probe() {
        const state = useLiveYield();
        return <span data-testid="stale">{state.phase === "ready" ? String(state.stale) : state.phase}</span>;
      }

      render(<Probe />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // 40s pre-stale refresh hits 502 -> first error backs off to 30s (NOT 15s).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40_000);
      });
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      // After 20s (past old 15s storm interval), still no retry.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      // At 30s after first 502, second 502 occurs -> backs off to 60s.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(11_000);
      });
      expect(fetchSpy).toHaveBeenCalledTimes(3);

      // 45s later, still no third retry (proves 60s backoff).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(45_000);
      });
      expect(fetchSpy).toHaveBeenCalledTimes(3);

      // At 60s, receives CDN stale-if-error Age: 400 -> backs off to 60s (NOT 15s),
      // while the UI-only transition timer still flips stale=true right at 420s (20s later) with 0 extra fetches.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(16_000);
      });
      expect(fetchSpy).toHaveBeenCalledTimes(4);
      expect(screen.getByTestId("stale")).toHaveTextContent("false");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(25_000);
      });
      expect(fetchSpy).toHaveBeenCalledTimes(4);
      expect(screen.getByTestId("stale")).toHaveTextContent("true");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(fetchSpy).toHaveBeenCalledTimes(4);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(16_000);
      });
      expect(fetchSpy).toHaveBeenCalledTimes(5);
      expect(screen.getByTestId("stale")).toHaveTextContent("false");
    } finally {
      vi.useRealTimers();
    }
  });

  it("M-02: transitions background-opened tab out of loading into unavailable when first visible fetch fails", async () => {
    let visibility: DocumentVisibilityState = "hidden";
    const visSpy = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ok: false, error: "rpc_unavailable"}), {
        status: 502,
        headers: {"content-type": "application/json"},
      }),
    );

    function Probe() {
      const state = useLiveYield();
      return (
        <div>
          <span data-testid="phase">{state.phase}</span>
          <span data-testid="err">{state.lastErrorAt === null ? "none" : "set"}</span>
        </div>
      );
    }

    try {
      render(<Probe />);
      // While opened in background tab, no fetch is issued and phase remains loading
      expect(screen.getByTestId("phase")).toHaveTextContent("loading");
      expect(fetchSpy).not.toHaveBeenCalled();

      // Tab becomes visible -> visibilitychange triggers fetchLiveYieldOnce -> 502 -> MUST transition to "unavailable"!
      visibility = "visible";
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });

      await waitFor(() => {
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId("phase")).toHaveTextContent("unavailable");
        expect(screen.getByTestId("err")).toHaveTextContent("set");
      });
    } finally {
      visSpy.mockRestore();
    }
  });

  it("useHomeProtocolStats fails closed on TanStack Query refetch error instead of keeping stale backing figures", () => {
    function StatsProbe() {
      const stats = useHomeProtocolStats();
      return (
        <div>
          <span data-testid="home-supply">{stats.supply?.toString() ?? "none"}</span>
          <span data-testid="home-backing">{stats.backing?.toString() ?? "none"}</span>
        </div>
      );
    }
    const E18 = 10n ** 18n;
    const populated = [
      {status: "success", result: 1_000n * E18},
      {status: "success", result: 1_000n * E18},
      {status: "success", result: 200n * E18},
      {status: "success", result: 800n * E18},
      {status: "success", result: E18},
      {status: "success", result: 17n},
      {status: "success", result: 1_000n * E18},
      {status: "success", result: 1_000n * E18},
    ];
    homeReadMock.result = {data: populated, error: null, failureReason: null};
    const view = render(<StatsProbe />);
    expect(screen.getByTestId("home-supply")).toHaveTextContent((1_000n * E18).toString());
    expect(screen.getByTestId("home-backing")).toHaveTextContent((1_000n * E18).toString());

    // Refetch error with stale cached `data` retained by TanStack Query -> must fail closed to undefined!
    homeReadMock.result = {data: populated, error: new Error("rpc_down"), failureReason: null};
    view.rerender(<StatsProbe />);
    expect(screen.getByTestId("home-supply")).toHaveTextContent("none");
    expect(screen.getByTestId("home-backing")).toHaveTextContent("none");
  });
});
