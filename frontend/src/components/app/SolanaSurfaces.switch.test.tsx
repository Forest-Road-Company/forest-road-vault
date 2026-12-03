// @vitest-environment jsdom
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {cleanup, render, screen, waitFor} from "@testing-library/react";
import {PublicKey} from "@solana/web3.js";
import {SolanaBuyPanel} from "./SolanaBuyPanel";
import {SolanaRedeemPanel} from "./SolanaRedeemPanel";
import {SolanaMarketsSurface} from "./SolanaMarketsSurface";
import {SOLANA_MAINNET_PIN} from "@/lib/solanaBridge";

function testSolanaKey(seed: number): string {
  const bytes = new Uint8Array(32);
  bytes.fill(seed);
  bytes[0] = (seed * 7 + 1) & 0xff;
  return new PublicKey(bytes).toBase58();
}

const ENV_KEYS = [
  "NEXT_PUBLIC_CHAIN_ID",
  "NEXT_PUBLIC_SOLANA_BUY",
  "NEXT_PUBLIC_SOLANA_PRIMARY_MINT",
  "NEXT_PUBLIC_SOLANA_REDEEM",
  "NEXT_PUBLIC_SOLANA_KAMINO_MARKET",
  "NEXT_PUBLIC_SOLANA_JUPITER_MARKET",
];

describe("Solana UI surfaces default-OFF gating and dual-venue Fluid disclosure", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("renders nothing when default-OFF switches are unset", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const {container} = render(
      <>
        <SolanaBuyPanel active />
        <SolanaBuyPanel active mode="mint" />
        <SolanaRedeemPanel active />
        <SolanaMarketsSurface />
      </>,
    );
    expect(container.textContent).toBe("");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("renders separate Kamino isolated and Jupiter Lend Fluid-disclosure cards when enabled", async () => {
    process.env.NEXT_PUBLIC_CHAIN_ID = "1";
    process.env.NEXT_PUBLIC_SOLANA_KAMINO_MARKET = "true";
    process.env.NEXT_PUBLIC_SOLANA_JUPITER_MARKET = "true";

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          markets: {
            susdfrMint: SOLANA_MAINNET_PIN.susdfrMint,
            rateReceiverProgram: SOLANA_MAINNET_PIN.rateReceiverProgram,
            rateStatePda: SOLANA_MAINNET_PIN.rateStatePda,
            kamino: {
              lendingMarket: testSolanaKey(3),
              susdfrReserve: testSolanaKey(4),
              usdcReserve: testSolanaKey(5),
              scopePriceFeed: testSolanaKey(6),
              liquidationThresholdBps: 8600,
              borrowLtvBps: 8200,
              lendingOpen: false,
              borrowingOpen: false,
            },
            jupiter: {
              vaultAddress: testSolanaKey(7),
              vaultConfig: testSolanaKey(8),
              oracleFeed: testSolanaKey(9),
              liquidationThresholdBps: 8600,
              borrowLtvBps: 8200,
              lendingOpen: false,
              borrowingOpen: false,
            },
          },
        }),
        {status: 200, headers: {"content-type": "application/json"}},
      ),
    );

    render(<SolanaMarketsSurface />);
    await waitFor(() => {
      expect(screen.getByTestId("solana-kamino-card")).toBeTruthy();
      expect(screen.getByTestId("solana-jupiter-card")).toBeTruthy();
    });
    expect(screen.getByTestId("solana-kamino-card").textContent).toContain("strictly isolated");
    expect(screen.getByTestId("solana-jupiter-card").textContent).toContain("Fluid");
    expect(screen.getByTestId("solana-jupiter-card").textContent).toContain("20%");
  });
});
