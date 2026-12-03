import {render, screen, waitFor} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {afterEach, describe, expect, it, vi} from "vitest";
import {Keypair} from "@solana/web3.js";
import {RemotePanelBoundary} from "@/components/app/RemotePanelBoundary";
import {SolanaRateStateBanner} from "@/components/app/SolanaLiveStatus";
import {RedeemCard} from "@/components/app/RedeemCard";
import {SOLANA_RATE_STATE_BYTE_LEN, SOLANA_RATE_STATE_DISCRIMINATOR} from "@/lib/solanaBridge";

const NOW = 1_800_000_000;
let mockReads: Record<string, unknown> = {};

vi.mock("@/config/contracts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/config/contracts")>();
  return {...actual, CHAIN_ID: 1, CONTRACTS: {...actual.CONTRACTS, sUSDfr: "0xAF559d1D59B33ca4b950AB2091372Af8a773E234"}};
});

vi.mock("wagmi", () => ({
  useAccount: () => ({address: "0x1111111111111111111111111111111111111111"}),
  usePublicClient: () => ({
    getBlock: vi.fn(async () => ({timestamp: BigInt(NOW)})),
    getBlockNumber: vi.fn(async () => 100n),
    getContractEvents: vi.fn(async () => []),
  }),
  useReadContract: ({functionName}: {functionName: string}) => ({
    data: mockReads[functionName],
    error: null,
    refetch: vi.fn(),
  }),
  useReadContracts: () => ({data: [], refetch: vi.fn()}),
  useWatchContractEvent: () => undefined,
  useStorageAt: () => ({data: undefined, error: undefined}),
}));

vi.mock("@/components/app/useWriteFlow", () => ({
  useWriteFlow: () => ({status: {phase: "idle"}, run: vi.fn(), reset: vi.fn(), busy: false}),
}));
vi.mock("@/components/app/useNowSeconds", () => ({useNowSeconds: () => NOW}));

afterEach(() => {
  mockReads = {};
  vi.restoreAllMocks();
});

describe("Corrovera UI Remediation Regressions (CRV-WEB-16, 24, 28)", () => {
  it("CRV-WEB-16 [MEDIUM]: SolanaRateStateBanner refuses RateState owned by an attacker program or with executable=true", async () => {
    const rateStatePda = Keypair.generate().publicKey.toBase58();
    const realProgram = Keypair.generate().publicKey.toBase58();
    const attackerProgram = Keypair.generate().publicKey.toBase58();
    const buf = new Uint8Array(SOLANA_RATE_STATE_BYTE_LEN);
    buf.set(SOLANA_RATE_STATE_DISCRIMINATOR, 0);
    buf[8] = 1;
    buf[10] = 1;
    const dv = new DataView(buf.buffer);
    dv.setUint32(12, 30101, true);
    dv.setBigUint64(16, 1_050_000_000_000_000_000n, true);
    dv.setBigUint64(40, BigInt(Math.floor(Date.now() / 1000) - 60), true);
    dv.setBigUint64(64, BigInt(Math.floor(Date.now() / 1000) - 30), true);
    dv.setBigUint64(72, 1_050_000_000_000_000_000n, true);
    dv.setBigUint64(144, 36n * 3600n, true);
    const b64 = Buffer.from(buf).toString("base64");

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {context: {slot: 100}, value: {owner: attackerProgram, executable: false, data: [b64, "base64"]}},
        }),
        {status: 200, headers: {"content-type": "application/json"}},
      ),
    );

    const onHealth = vi.fn();
    render(
      <SolanaRateStateBanner
        rateStatePda={rateStatePda}
        rateReceiverProgram={realProgram}
        active
        onHealthChange={onHealth}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("solana-rate-status").textContent).toMatch(/unavailable/i);
    });
    expect(onHealth).toHaveBeenCalledWith({status: "unavailable"});
  });

  it("CRV-WEB-24 [LOW]: RemotePanelBoundary catches a crashing remote child, invokes onError to clear busy state, and renders Retry", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const onError = vi.fn();
    function ExplodingPanel(): never {
      throw new Error("ChunkLoadError simulated");
    }
    render(
      <RemotePanelBoundary label="Base purchase panel" onError={onError}>
        <ExplodingPanel />
      </RemotePanelBoundary>,
    );
    expect(onError).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert").textContent).toContain("Base purchase panel temporarily unavailable");
    expect(screen.getByRole("button", {name: "Retry"})).toBeInTheDocument();
    consoleSpy.mockRestore();
  });

  it("CRV-WEB-28 [LOW]: Ethereum RedeemCard never shows 'Settlement heartbeat: open' when reserveLossExitsLocked is undefined", async () => {
    mockReads = {
      balanceOf: 1_000n * 10n ** 18n,
      allowance: 0n,
      epochEndsAt: BigInt(NOW - 1),
      isSettling: true,
      unresolvedPastDueExposure: 0n,
      reserveLossExitsLocked: undefined,
      totalRequests: 0n,
      redeemCooldown: 21n * 86_400n,
      previewRedeem: 0n,
      convertToAssets: 0n,
    };
    const user = userEvent.setup();
    render(<RedeemCard writesEnabled chainOk />);
    await user.click(screen.getByRole("button", {name: "sUSDfr"}));
    expect(screen.getByText(/Settlement availability is being checked/)).toBeInTheDocument();
    expect(screen.queryByText(/Settlement heartbeat:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/settling now/)).not.toBeInTheDocument();
  });
});
