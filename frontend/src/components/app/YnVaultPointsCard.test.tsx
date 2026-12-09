import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
import {render, screen, waitFor} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";

import {YnVaultPointsCard} from "./PointsDashboard";

const WALLET = "0x000000000000000000000000000000000000a11c" as const;
const E18 = 10n ** 18n;
const E24 = 10n ** 24n;

function renderCard(response: unknown, status = 200) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(response), {status, headers: {"content-type": "application/json"}})),
  );
  const client = new QueryClient({defaultOptions: {queries: {retry: false}}});
  const rendered = render(
    <QueryClientProvider client={client}>
      <YnVaultPointsCard wallet={WALLET} />
    </QueryClientProvider>,
  );
  return {...rendered, client};
}

afterEach(() => vi.unstubAllGlobals());

describe("YnVaultPointsCard", () => {
  it("renders nothing while Yield Network vault points are disabled, even if a later background poll errors", async () => {
    const {container, client} = renderCard({ok: true, enabled: false});
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        `/api/points/yn?wallet=${WALLET}`,
        expect.objectContaining({signal: expect.any(AbortSignal)}),
      ),
    );
    expect(container).toBeEmptyDOMElement();

    // Background poll fails after enabled:false -> must stay hidden (no phantom error card).
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ok: false}), {status: 502})));
    await client.refetchQueries({queryKey: ["yn-vault-points", WALLET]});
    expect(container).toBeEmptyDOMElement();
  });

  it("shows computed Yield Network points, active sUSDfr shares, and finalized block", async () => {
    renderCard({
      ok: true,
      enabled: true,
      asOfBlock: "26601234",
      activeShares: String(2_500n * E24),
      points: String(1_234n * E18),
    });
    expect(await screen.findByText("sUSDfr held in Yield Network Vault")).toBeInTheDocument();
    expect(screen.getByText("1,234")).toBeInTheDocument();
    expect(screen.getByText("2,500 sUSDfr")).toBeInTheDocument();
    expect(screen.getByText("26601234")).toBeInTheDocument();
    expect(screen.getByText(/applies to its whole Yield Network history/i)).toBeInTheDocument();
    expect(screen.getByText(/stop accruing once queued for withdrawal/i)).toBeInTheDocument();
  });

  it("shows catching-up and unavailable notices without assuming zero", async () => {
    const {unmount} = renderCard({ok: false, error: "catching up"}, 503);
    expect(await screen.findByText(/catching up with the chain and will appear shortly/)).toBeInTheDocument();
    unmount();

    renderCard({ok: false, error: "unavailable"}, 502);
    expect(await screen.findByText(/temporarily unavailable\. No zero balance has been assumed/)).toBeInTheDocument();
  });

  it("explains protocol-exempt and jurisdiction-blocked wallets, displays asOfBlock, and surfaces background refresh errors", async () => {
    const {unmount, client} = renderCard({
      ok: true,
      enabled: true,
      asOfBlock: "26601234",
      activeShares: "0",
      points: "0",
      excluded: "jurisdiction-blocked",
    });
    expect(await screen.findByText(/jurisdiction-blocked, so none of its Yield Network vault position earns points/)).toBeInTheDocument();
    expect(screen.getByText("26601234")).toBeInTheDocument();

    // Background refresh failure preserves status and surfaces muted refresh warning
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ok: false}), {status: 502})));
    await client.refetchQueries({queryKey: ["yn-vault-points", WALLET]});
    expect(await screen.findByText(/The latest refresh failed; this status still stands as of block 26601234/)).toBeInTheDocument();
    unmount();

    const exempt = renderCard({
      ok: true,
      enabled: true,
      asOfBlock: "26609999",
      activeShares: "0",
      points: "0",
      excluded: "protocol-exempt",
    });
    expect(await screen.findByText(/protocol address, so its Yield Network vault position does not accrue points/)).toBeInTheDocument();
    expect(screen.getByText("26609999")).toBeInTheDocument();
    exempt.unmount();

    // Malformed asOfBlock on an excluded payload must fail closed to unavailable
    renderCard({
      ok: true,
      enabled: true,
      asOfBlock: "not-a-block",
      activeShares: "0",
      points: "0",
      excluded: "protocol-exempt",
    });
    expect(await screen.findByText(/temporarily unavailable\. No zero balance has been assumed/)).toBeInTheDocument();
  });

  it("handles malformed numeric strings and unknown excluded codes cleanly without mislabeling as jurisdiction-blocked", async () => {
    const {unmount} = renderCard({
      ok: true,
      enabled: true,
      asOfBlock: "26601234",
      activeShares: "not-a-number",
      points: "100",
    });
    expect(await screen.findByText(/temporarily unavailable\. No zero balance has been assumed/)).toBeInTheDocument();
    unmount();

    renderCard({
      ok: true,
      enabled: true,
      asOfBlock: "26601234",
      activeShares: "0",
      points: "0",
      excluded: "unexpected-future-code",
    });
    expect(await screen.findByText(/temporarily unavailable\. No zero balance has been assumed/)).toBeInTheDocument();
    expect(screen.queryByText(/This address is jurisdiction-blocked/)).not.toBeInTheDocument();
  });

  it("rejects missing enabled flag, null JSON, and non-string numeric fields cleanly to unavailable", async () => {
    for (const payload of [
      {ok: true},
      null,
      {ok: true, enabled: true, asOfBlock: "26601234", activeShares: "0", points: [100]},
    ]) {
      const {unmount} = renderCard(payload);
      expect(await screen.findByText(/temporarily unavailable\. No zero balance has been assumed/)).toBeInTheDocument();
      unmount();
    }
  });
});
