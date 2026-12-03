import {afterEach, describe, expect, it, vi} from "vitest";
import {cleanup, render, screen, waitFor} from "@testing-library/react";
import {getAddress} from "viem";
import {BaseBuyPanel} from "./BaseBuyPanel";
import {BaseRedeemPanel} from "./BaseRedeemPanel";
import {BaseMorphoMarketSurface} from "./BaseMorphoMarketSurface";
import {BasePositionPanel} from "./BasePositionPanel";
import {NetworkBanner} from "./NetworkBanner";
import {baseMorphoMarketId} from "@/lib/baseMorphoMarket";

const wagmiState = vi.hoisted(() => ({chainId: 8453, connected: true, switchFn: vi.fn()}));
vi.mock("wagmi", () => ({
  useAccount: () => ({isConnected: wagmiState.connected, chainId: wagmiState.chainId}),
  useSwitchChain: () => ({switchChain: wagmiState.switchFn, isPending: false, error: null}),
}));
vi.mock("@/config/contracts", () => ({NETWORK_NAME: "Ethereum", EXPLORER_BASE_URL: "https://etherscan.io"}));
vi.mock("@/lib/wagmi", () => ({EXPECTED_CHAIN: {id: 1}}));
vi.mock("./useWriteFlow", () => ({
  useWriteFlow: () => ({status: {phase: "idle"}, busy: false, run: vi.fn(), reset: vi.fn(), stopWaiting: vi.fn(), unlockStopped: vi.fn()}),
}));

const A2 = getAddress("0x2000000000000000000000000000000000000002");
const A3 = getAddress("0x3000000000000000000000000000000000000003");
const A4 = getAddress("0x4000000000000000000000000000000000000004");
const A5 = getAddress("0x5000000000000000000000000000000000000005");
const A6 = getAddress("0x6000000000000000000000000000000000000006");
const A7 = getAddress("0x7000000000000000000000000000000000000007");
const A8 = getAddress("0x8000000000000000000000000000000000000008");
const A9 = getAddress("0x9000000000000000000000000000000000000009");
const PINNED_ADAPTER = getAddress("0x9022D706D15273865DbF3deAa34d0DdC465524aB");
const H1 = `0x${"71".repeat(32)}` as const;
const H2 = `0x${"72".repeat(32)}` as const;
const H3 = `0x${"73".repeat(32)}` as const;
const H4 = `0x${"74".repeat(32)}` as const;
const H5 = `0x${"75".repeat(32)}` as const;
const H6 = `0x${"76".repeat(32)}` as const;
const H8 = `0x${"78".repeat(32)}` as const;
const H9 = `0x${"79".repeat(32)}` as const;

const ENV_KEYS = [
  "NEXT_PUBLIC_CHAIN_ID",
  "NEXT_PUBLIC_BASE_BUY",
  "NEXT_PUBLIC_BASE_PRIMARY_MINT",
  "NEXT_PUBLIC_BASE_REDEEM",
  "NEXT_PUBLIC_BASE_MORPHO",
] as const;

const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  wagmiState.chainId = 8453;
  wagmiState.connected = true;
  wagmiState.switchFn.mockReset();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe("Base surfaces default-OFF gating, response validation, and NetworkBanner integration", () => {
  it("renders nothing for every Base component and keeps Wrong network on chain 8453 when Base switches are unset", () => {
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.NEXT_PUBLIC_CHAIN_ID = "1";
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const {container} = render(
      <>
        <BaseBuyPanel active />
        <BaseBuyPanel active mode="mint" />
        <BaseRedeemPanel active />
        <BaseMorphoMarketSurface />
        <BasePositionPanel />
      </>,
    );
    expect(container.innerHTML).toBe("");
    expect(fetchSpy).not.toHaveBeenCalled();

    render(<NetworkBanner bscBuyContext />);
    expect(screen.getByText("Wrong network.")).toBeInTheDocument();
  });

  it("renders Base surfaces, validates API JSON strictly, aborts in-flight fetch on unmount, and recognizes Base 8453 in NetworkBanner", async () => {
    process.env.NEXT_PUBLIC_CHAIN_ID = "1";
    process.env.NEXT_PUBLIC_BASE_BUY = "true";
    process.env.NEXT_PUBLIC_BASE_PRIMARY_MINT = "true";
    process.env.NEXT_PUBLIC_BASE_REDEEM = "true";
    process.env.NEXT_PUBLIC_BASE_MORPHO = "true";

    const bindings = {
      adapter: PINNED_ADAPTER, oft: A2, buyComposer: A3, depositComposer: A4, curvePool: A5, curveAdapter: A6,
      usdcIndex: 0, susdfrIndex: 1, stakeRouteId: "2", ethereumStartBlock: "24000000", baseStartBlock: "25000000",
      codeHashes: {adapter: H1, oft: H2, buyComposer: H3, depositComposer: H4, curvePool: H5, curveAdapter: H6},
    };
    const market = {
      susdfr: A2, oracle: A8, oracleCodeHash: H8, rateFeed: A9, rateFeedCodeHash: H9,
      marketId: baseMorphoMarketId({susdfr: A2, oracle: A8}), fromBlock: "25000000",
    };

    const signals: AbortSignal[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (init?.signal) signals.push(init.signal);
      const url = String(input);
      if (url === "/api/base/buy") return new Response(JSON.stringify({ok: true, bindings, primaryMintEnabled: true, curveEnabled: true}), {status: 200});
      if (url === "/api/base/redeem") return new Response(JSON.stringify({ok: true, bindings, redeem: {composer: A7}}), {status: 200});
      if (url === "/api/base/morpho") {
        // String "false" must NOT coerce to truthy OPEN!
        return new Response(JSON.stringify({ok: true, market, launch: {lending: "false", borrowing: false}}), {status: 200});
      }
      return new Response(JSON.stringify({ok: false, message: "Unexpected"}), {status: 503});
    });

    const view = render(
      <>
        <NetworkBanner bscBuyContext />
        <BaseBuyPanel active />
        <BaseBuyPanel active mode="mint" />
        <BaseRedeemPanel active />
        <BaseMorphoMarketSurface />
        <BasePositionPanel />
      </>,
    );

    expect(screen.getByText("Base connected.")).toBeInTheDocument();
    expect(screen.getByText(/Use the Base Buy or Mint 1:1 flow and redemption below\./)).toBeInTheDocument();
    expect(screen.getByTestId("base-buy-panel")).toBeInTheDocument();
    expect(screen.getByTestId("base-mint-panel")).toBeInTheDocument();
    expect(screen.getByTestId("base-redeem-panel")).toBeInTheDocument();
    expect(screen.getByTestId("base-morpho-surface")).toBeInTheDocument();
    expect(screen.getByTestId("base-position-panel")).toBeInTheDocument();
    expect(screen.queryByText(/at least ~4 minutes/)).not.toBeInTheDocument();
    expect(screen.getByText(/72\.6%/)).toBeInTheDocument();
    expect(screen.getByText(/80\.9%/)).toBeInTheDocument();
    expect(screen.getByText(/70%/)).toBeInTheDocument();
    expect(screen.getByText(/1,489 USDC/)).toBeInTheDocument();
    expect(screen.getByText(/4,000,000 gas/)).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText(/at least ~4 minutes/)).toBeInTheDocument();
      expect(screen.getByText(A5)).toBeInTheDocument();
      expect(screen.getByText(A7)).toBeInTheDocument();
      expect(screen.getByText(/Lending CLOSED · Borrowing CLOSED/)).toBeInTheDocument();
    });

    view.unmount();
    expect(signals.length).toBeGreaterThanOrEqual(4);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it("refuses malformed API JSON payloads in Base UI panels instead of rendering corrupted state", async () => {
    process.env.NEXT_PUBLIC_CHAIN_ID = "1";
    process.env.NEXT_PUBLIC_BASE_BUY = "true";
    process.env.NEXT_PUBLIC_BASE_REDEEM = "true";
    process.env.NEXT_PUBLIC_BASE_MORPHO = "true";

    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify({ok: true, bindings: {oft: "not-an-address"}, primaryMintEnabled: "true", market: {susdfr: "bad"}}), {status: 200}),
    );

    render(
      <>
        <BaseBuyPanel active />
        <BaseRedeemPanel active />
        <BaseMorphoMarketSurface />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByText(/Base purchase configuration is incomplete\./)).toBeInTheDocument();
      expect(screen.getByText(/Base redemption composer details are missing\./)).toBeInTheDocument();
      expect(screen.getByText(/The Base Morpho market parameters failed validation\./)).toBeInTheDocument();
    });
  });

  it("omits BasePositionPanel when only Morpho is enabled, trims blank error responses, and rejects overlapping redeem composer", async () => {
    process.env.NEXT_PUBLIC_CHAIN_ID = "1";
    process.env.NEXT_PUBLIC_BASE_MORPHO = "true";

    const bindings = {
      adapter: PINNED_ADAPTER, oft: A2, buyComposer: A3, depositComposer: A4, curvePool: A5, curveAdapter: A6,
      usdcIndex: 0, susdfrIndex: 1, stakeRouteId: "2", ethereumStartBlock: "24000000", baseStartBlock: "25000000",
      codeHashes: {adapter: H1, oft: H2, buyComposer: H3, depositComposer: H4, curvePool: H5, curveAdapter: H6},
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/base/redeem") {
        return new Response(JSON.stringify({ok: true, bindings, redeem: {composer: bindings.oft}}), {status: 200});
      }
      return new Response(JSON.stringify({ok: false, message: "   "}), {status: 503});
    });

    const first = render(
      <>
        <BasePositionPanel />
        <BaseMorphoMarketSurface />
      </>,
    );
    expect(screen.queryByTestId("base-position-panel")).toBeNull();
    expect(screen.getByTestId("base-morpho-surface")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText("The Base Morpho market is not open on this site yet.")).toBeInTheDocument();
    });
    first.unmount();

    process.env.NEXT_PUBLIC_BASE_REDEEM = "true";
    render(<BaseRedeemPanel active />);
    await waitFor(() => {
      expect(screen.getByText("Base redemption bindings failed validation.")).toBeInTheDocument();
    });
  });
});
