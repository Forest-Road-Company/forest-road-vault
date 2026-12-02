import {cleanup, fireEvent, render, screen} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";

/** The BNB Chain screens are mounted only by their build switches; with the switches unset the existing Ethereum
 *  surfaces render exactly as before. */
/** Stubs that flip busy through the callback a surface receives, and record whether they received one. */
const h = vi.hoisted(() => {
  const state = {props: [] as {name: string; onBusyChange?: unknown}[], ethBusy: false,
    stub: (name: string) => function Stub(props: {onBusyChange?: (busy: boolean) => void}) {
      state.props.push({name, onBusyChange: props.onBusyChange});
      return <div><p>{name}</p>
        <button type="button" onClick={() => props.onBusyChange?.(true)}>{`${name} goes busy`}</button>
        <button type="button" onClick={() => props.onBusyChange?.(false)}>{`${name} settles`}</button></div>;
    }};
  return state;
});
vi.mock("./ConnectControl", () => ({ConnectControl: () => <span>Connect</span>}));
vi.mock("./MorphoMarketSurface", () => ({MorphoMarketSurface: h.stub("Ethereum market")}));
vi.mock("./BscMorphoMarketSurface", () => ({BscMorphoMarketSurface: h.stub("BNB Chain market")}));
vi.mock("./BscRedeemPanel", () => ({BscRedeemPanel: h.stub("BNB Chain redemption")}));
vi.mock("wagmi", () => ({
  useAccount: () => ({}),
  usePublicClient: () => ({getCode: vi.fn(), getLogs: vi.fn(async () => []), readContract: vi.fn(async () => 0n)}),
  useReadContract: () => ({}),
  useReadContracts: () => ({}),
  useStorageAt: () => ({}),
  useWatchContractEvent: () => {},
}));
vi.mock("@/components/app/useWriteFlow", () => ({useWriteFlow: () => ({status: {phase: "idle"}, run: vi.fn(), reset: vi.fn(), busy: h.ethBusy})}));
vi.mock("@/components/app/ActionRouteVisuals", () => ({RedeemRouteVisual: () => null}));
import {MarketsSurface} from "./MarketsSurface";
import {RedeemCard} from "./RedeemCard";

afterEach(() => {cleanup(); vi.unstubAllEnvs(); h.props = []; h.ethBusy = false;});
const mainnet = () => {vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1"); vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE", "");};

describe("markets page", () => {
  it("shows only the Ethereum market by default", () => {
    mainnet();
    render(<MarketsSurface />);
    expect(screen.getByText("Ethereum market")).toBeInTheDocument();
    expect(screen.queryByRole("group", {name: "Market network"})).toBeNull();
  });
  it("adds the BNB Chain market behind NEXT_PUBLIC_BSC_MORPHO on the mainnet profile only", async () => {
    mainnet(); vi.stubEnv("NEXT_PUBLIC_BSC_MORPHO", "true");
    render(<MarketsSurface />);
    fireEvent.click(screen.getByRole("button", {name: "BNB Chain · USDT"}));
    expect(await screen.findByText("BNB Chain market")).toBeInTheDocument();
    cleanup();
    vi.stubEnv("NEXT_PUBLIC_BSC_BRIDGE_PROFILE", "sepolia-bsc-testnet"); vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "11155111");
    render(<MarketsSurface />);
    expect(screen.queryByRole("group", {name: "Market network"})).toBeNull();
  });
});

describe("redeem card", () => {
  it("has no network choice by default", () => {
    mainnet();
    render(<RedeemCard writesEnabled chainOk />);
    expect(screen.queryByRole("group", {name: "Redemption network"})).toBeNull();
  });
  it("offers BNB Chain behind NEXT_PUBLIC_BSC_REDEEM", async () => {
    mainnet(); vi.stubEnv("NEXT_PUBLIC_BSC_REDEEM", "true");
    render(<RedeemCard writesEnabled chainOk />);
    fireEvent.click(screen.getByRole("button", {name: "BNB Chain"}));
    expect(await screen.findByText("BNB Chain redemption")).toBeVisible();
    fireEvent.click(screen.getByRole("button", {name: "Ethereum"}));
    expect(screen.getByText("BNB Chain redemption")).not.toBeVisible();
  });
});

describe("network tabs stay put while a transaction is in flight (Corrovera BP-W3-02)", () => {
  const hint = "Finish or wait for the pending transaction before switching networks.";
  it("markets: a busy surface disables both tabs until it settles, in either direction", async () => {
    mainnet(); vi.stubEnv("NEXT_PUBLIC_BSC_MORPHO", "true");
    render(<MarketsSurface />);
    fireEvent.click(screen.getByRole("button", {name: "Ethereum market goes busy"}));
    expect(screen.getByRole("button", {name: "BNB Chain · USDT"})).toBeDisabled();
    expect(screen.getByRole("button", {name: "Ethereum · USDC"})).toBeDisabled();
    expect(screen.getByText(hint)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Ethereum market settles"}));
    fireEvent.click(screen.getByRole("button", {name: "BNB Chain · USDT"}));
    fireEvent.click(await screen.findByRole("button", {name: "BNB Chain market goes busy"}));
    expect(screen.getByRole("button", {name: "Ethereum · USDC"})).toBeDisabled();
    fireEvent.click(screen.getByRole("button", {name: "BNB Chain market settles"}));
    expect(screen.getByRole("button", {name: "Ethereum · USDC"})).toBeEnabled();
    expect(screen.queryByText(hint)).toBeNull();
  });
  it("redeem card: a busy BNB Chain panel disables Ethereum, and a busy Ethereum card disables BNB Chain", async () => {
    mainnet(); vi.stubEnv("NEXT_PUBLIC_BSC_REDEEM", "true");
    render(<RedeemCard writesEnabled chainOk />);
    fireEvent.click(screen.getByRole("button", {name: "BNB Chain"}));
    fireEvent.click(await screen.findByRole("button", {name: "BNB Chain redemption goes busy"}));
    expect(screen.getByRole("button", {name: "Ethereum"})).toBeDisabled();
    expect(screen.getByText(hint)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "BNB Chain redemption settles"}));
    fireEvent.click(screen.getByRole("button", {name: "Ethereum"}));
    cleanup();
    h.ethBusy = true;
    render(<RedeemCard writesEnabled chainOk />);
    expect(screen.getByRole("button", {name: "BNB Chain"})).toBeDisabled();
  });
  it("default builds pass no callback and show no tabs", () => {
    mainnet();
    render(<MarketsSurface />);
    expect(h.props.length).toBeGreaterThan(0);
    expect(h.props.every(p => p.name === "Ethereum market" && p.onBusyChange === undefined)).toBe(true);
    render(<RedeemCard writesEnabled chainOk />);
    expect(screen.queryByRole("group", {name: "Redemption network"})).toBeNull();
  });
});
