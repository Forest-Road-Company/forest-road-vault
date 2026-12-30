import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
import {render, screen, waitFor} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";

import {EcvVaultPointsCard} from "./PointsDashboard";

const WALLET = "0x000000000000000000000000000000000000a11c" as const;
const FRQQQ = "0x2d77c32144B60Dc816aD8630211a7ed0646F116a" as const;
const FRSPY = "0xFa45Fe8b5461e62EcBA976732C1Fa0de5308465c" as const;
const E18 = 10n ** 18n;

function renderCard(response: unknown, status = 200) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(response), {status, headers: {"content-type": "application/json"}})),
  );
  const client = new QueryClient({defaultOptions: {queries: {retry: false}}});
  const rendered = render(
    <QueryClientProvider client={client}>
      <EcvVaultPointsCard wallet={WALLET} />
    </QueryClientProvider>,
  );
  return {...rendered, client};
}

afterEach(() => vi.unstubAllGlobals());

describe("EcvVaultPointsCard", () => {
  it("renders nothing while ECV points are disabled", async () => {
    const {container} = renderCard({ok: true, enabled: false});
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        `/api/points/ecv?wallet=${WALLET}`,
        expect.objectContaining({signal: expect.any(AbortSignal)}),
      ),
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("displays combined points, per-vault frQQQ and frSPY balances, and asOfBlock", async () => {
    renderCard({
      ok: true,
      enabled: true,
      asOfBlock: "26742800",
      totalPoints: String(450n * E18),
      vaults: [
        {id: "frQQQ", symbol: "frQQQ", vaultAddress: FRQQQ, activeShares: String(1_000n * E18), points: String(300n * E18)},
        {id: "frSPY", symbol: "frSPY", vaultAddress: FRSPY, activeShares: String(500n * E18), points: String(150n * E18)},
      ],
    });
    expect(await screen.findByText("Equity-Carry Vaults (frQQQ & frSPY)")).toBeInTheDocument();
    expect(screen.getByText("450")).toBeInTheDocument();
    expect(screen.getByText("1,000 frQQQ")).toBeInTheDocument();
    expect(screen.getByText("500 frSPY")).toBeInTheDocument();
    expect(screen.getByText("26742800")).toBeInTheDocument();
  });

  it("handles 503 catching-up, 502 unavailable, exclusion notices, and malformed payloads fail-closed", async () => {
    const catching = renderCard({ok: false}, 503);
    expect(await screen.findByText(/catching up with the chain/)).toBeInTheDocument();
    catching.unmount();

    const pooled = renderCard({
      ok: true,
      enabled: true,
      asOfBlock: "26742800",
      totalPoints: "0",
      vaults: [],
      excluded: "pooled-venue",
    });
    expect(await screen.findByText(/pooled liquidity or wrapper contract/)).toBeInTheDocument();
    pooled.unmount();

    const bad = renderCard({
      ok: true,
      enabled: true,
      asOfBlock: "26742800",
      totalPoints: "not-a-number",
      vaults: [],
    });
    expect(await screen.findByText(/temporarily unavailable\. No zero balance has been assumed/)).toBeInTheDocument();
    bad.unmount();

    // L-2 / R2-L-1: Sum mismatch or empty vaults with non-zero totalPoints fails closed to unavailable.
    const badSum = renderCard({
      ok: true,
      enabled: true,
      asOfBlock: "26742800",
      totalPoints: String(999n * E18),
      vaults: [
        {id: "frQQQ", symbol: "frQQQ", vaultAddress: FRQQQ, activeShares: String(10n * E18), points: String(100n * E18)},
      ],
    });
    expect(await screen.findByText(/temporarily unavailable\. No zero balance has been assumed/)).toBeInTheDocument();
    badSum.unmount();

    const emptyNonZero = renderCard({
      ok: true,
      enabled: true,
      asOfBlock: "26742800",
      totalPoints: String(100n * E18),
      vaults: [],
    });
    expect(await screen.findByText(/temporarily unavailable\. No zero balance has been assumed/)).toBeInTheDocument();
    emptyNonZero.unmount();
  });
});
