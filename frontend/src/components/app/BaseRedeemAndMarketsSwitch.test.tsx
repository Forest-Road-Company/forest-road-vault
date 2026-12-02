import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
import {cleanup, fireEvent, render, screen} from "@testing-library/react";
import {useEffect} from "react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {MarketsSurface} from "./MarketsSurface";
import {RedeemCard} from "./RedeemCard";

const BUSY = vi.hoisted(() => ({eth: false, bsc: false, mountBscRedeem: vi.fn(), unmountBscRedeem: vi.fn()}));
const NOW = 1_800_000_000;

vi.mock("wagmi", () => ({
  useAccount: () => ({address: "0x1111111111111111111111111111111111111111", chainId: 1}),
  usePublicClient: () => ({getCode: vi.fn(), getLogs: vi.fn(async () => []), readContract: vi.fn(async () => 0n)}),
  useSwitchChain: () => ({switchChain: vi.fn(), isPending: false, error: null}),
  useReadContract: () => ({data: undefined, refetch: vi.fn()}),
  useReadContracts: () => ({data: [], refetch: vi.fn()}),
  useStorageAt: () => ({data: undefined, refetch: vi.fn()}),
  useWatchContractEvent: () => undefined,
}));

vi.mock("@/components/app/useWriteFlow", () => ({
  useWriteFlow: () => ({status: {phase: BUSY.eth ? "submitting" : "idle"}, run: vi.fn(), reset: vi.fn(), busy: BUSY.eth}),
}));

vi.mock("./useBscWriteFlow", () => ({
  BscStatusLine: () => null,
  useBscWriteFlow: () => ({status: {phase: BUSY.bsc ? "submitting" : "idle"}, run: vi.fn(), reset: vi.fn(), busy: BUSY.bsc}),
}));

vi.mock("./useMorphoSafe", () => ({useMorphoSafe: () => ({context: null, error: null})}));
vi.mock("./useNowSeconds", () => ({useNowSeconds: () => NOW}));
vi.mock("./ConnectControl", () => ({ConnectControl: () => <span>Connect</span>}));
vi.mock("./ActionRouteVisuals", () => ({RedeemRouteVisual: () => null}));
vi.mock("./MorphoMarketSurface", () => ({
  MorphoMarketSurface: ({onBusyChange}: {onBusyChange?: (busy: boolean) => void}) => {
    const busy = BUSY.eth;
    useEffect(() => {
      onBusyChange?.(busy);
      return () => { onBusyChange?.(false); };
    }, [busy, onBusyChange]);
    return <input aria-label="Ethereum market sentinel input" defaultValue="" />;
  },
}));
vi.mock("./BscRedeemPanel", () => ({
  BscRedeemPanel: ({active, onBusyChange}: {active: boolean; onBusyChange?: (busy: boolean) => void}) => {
    const busy = BUSY.bsc;
    useEffect(() => {
      BUSY.mountBscRedeem();
      return () => { BUSY.unmountBscRedeem(); };
    }, []);
    useEffect(() => {
      onBusyChange?.(busy);
      return () => { onBusyChange?.(false); };
    }, [busy, onBusyChange]);
    return <p data-active={String(active)}>BNB Chain redemption</p>;
  },
}));
vi.mock("./BscMorphoMarketSurface", () => ({BscMorphoMarketSurface: () => <p>BNB Chain market</p>}));
vi.mock("@/lib/morphoMarketReader", () => ({readMorphoMarket: vi.fn()}));
vi.mock("@/lib/morphoSafe", () => ({simulateSafeMarketCalls: vi.fn()}));

function withQuery(ui: React.ReactElement) {
  const client = new QueryClient({defaultOptions: {queries: {retry: false}}});
  return <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
}

beforeEach(() => {
  BUSY.eth = false;
  BUSY.bsc = false;
  BUSY.mountBscRedeem.mockReset();
  BUSY.unmountBscRedeem.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ok: false, message: "unavailable"}), {status: 503})),
  );
  vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
  vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE", "");
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("BS-FE-02: RedeemCard and MarketsSurface keep Ethereum mounted and lock network switches while busy", () => {
  it("RedeemCard keeps EthereumRedeemCard mounted across Base/BSC clicks and disables switches while busy", async () => {
    vi.stubEnv("NEXT_PUBLIC_BASE_REDEEM", "true");
    vi.stubEnv("NEXT_PUBLIC_BSC_REDEEM", "true");

    const view = render(withQuery(<RedeemCard writesEnabled chainOk />));
    const ethInput = screen.getByRole("textbox", {name: "Amount in USDfr"}) as HTMLInputElement;
    fireEvent.change(ethInput, {target: {value: "42"}});

    // Switch to Base then BNB Chain while idle: Ethereum DOM node & typed amount remain mounted (hidden).
    fireEvent.click(screen.getAllByRole("button", {name: "Base"})[0]!);
    expect(await screen.findByTestId("base-redeem-panel")).toBeInTheDocument();
    expect(screen.getByLabelText("Amount in USDfr")).toBe(ethInput);
    expect(ethInput.value).toBe("42");

    expect(BUSY.mountBscRedeem).not.toHaveBeenCalled();

    fireEvent.click(screen.getAllByRole("button", {name: "BNB Chain"})[0]!);
    const bscPanel = await screen.findByText("BNB Chain redemption");
    expect(bscPanel).toBeVisible();
    expect(bscPanel).toHaveAttribute("data-active", "true");
    expect(BUSY.mountBscRedeem).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Amount in USDfr")).toBe(ethInput);

    // Switching back to Ethereum while BSC is idle hides BSC and pauses it (`active=false`) while keeping state mounted.
    fireEvent.click(screen.getAllByRole("button", {name: "Ethereum"})[0]!);
    expect(bscPanel).not.toBeVisible();
    expect(bscPanel).toHaveAttribute("data-active", "false");
    expect(BUSY.unmountBscRedeem).not.toHaveBeenCalled();

    // When Ethereum write flow is busy, Base and BNB Chain buttons are disabled.
    BUSY.eth = true;
    view.rerender(withQuery(<RedeemCard writesEnabled chainOk />));
    for (const btn of screen.getAllByRole("button", {name: "Base"})) expect(btn).toBeDisabled();
    for (const btn of screen.getAllByRole("button", {name: "BNB Chain"})) expect(btn).toBeDisabled();
    fireEvent.click(screen.getAllByRole("button", {name: "Base"})[0]!);
    expect(screen.getAllByRole("button", {name: "Ethereum"})[0]).toHaveAttribute("aria-pressed", "true");

    // When BSC write flow is busy on the BNB Chain tab, Ethereum and Base buttons are disabled and BSC stays mounted.
    BUSY.eth = false;
    view.rerender(withQuery(<RedeemCard writesEnabled chainOk />));
    fireEvent.click(screen.getAllByRole("button", {name: "BNB Chain"})[0]!);
    expect(await screen.findByText("BNB Chain redemption")).toBeInTheDocument();
    BUSY.bsc = true;
    view.rerender(withQuery(<RedeemCard writesEnabled chainOk />));
    for (const btn of screen.getAllByRole("button", {name: "Ethereum"})) expect(btn).toBeDisabled();
    for (const btn of screen.getAllByRole("button", {name: "Base"})) expect(btn).toBeDisabled();
    expect(screen.getByText("BNB Chain redemption")).toBeInTheDocument();
  });

  it("MarketsSurface keeps MorphoMarketSurface mounted across Base/BSC switches and disables switches while busy", async () => {
    vi.stubEnv("NEXT_PUBLIC_BASE_MORPHO", "true");
    vi.stubEnv("NEXT_PUBLIC_BSC_MORPHO", "true");

    const view = render(withQuery(<MarketsSurface />));
    const ethInput = screen.getByLabelText("Ethereum market sentinel input") as HTMLInputElement;
    fireEvent.change(ethInput, {target: {value: "99"}});

    fireEvent.click(screen.getByRole("button", {name: "Base · USDC"}));
    expect(await screen.findByTestId("base-morpho-surface")).toBeInTheDocument();
    expect(screen.getByLabelText("Ethereum market sentinel input")).toBe(ethInput);
    expect(ethInput.value).toBe("99");

    fireEvent.click(screen.getByRole("button", {name: "BNB Chain · USDT"}));
    expect(await screen.findByText("BNB Chain market")).toBeInTheDocument();
    expect(screen.getByLabelText("Ethereum market sentinel input")).toBe(ethInput);

    fireEvent.click(screen.getByRole("button", {name: "Ethereum · USDC"}));
    BUSY.eth = true;
    view.rerender(withQuery(<MarketsSurface />));
    expect(screen.getByRole("button", {name: "Base · USDC"})).toBeDisabled();
    expect(screen.getByRole("button", {name: "BNB Chain · USDT"})).toBeDisabled();
    fireEvent.click(screen.getByRole("button", {name: "Base · USDC"}));
    expect(screen.getByRole("button", {name: "Ethereum · USDC"})).toHaveAttribute("aria-pressed", "true");
  });
});
