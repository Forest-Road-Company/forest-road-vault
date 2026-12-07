import {act, cleanup, render} from "@testing-library/react";
import {Keypair} from "@solana/web3.js";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

vi.mock("@/lib/solanaToken", () => ({
  getAssociatedTokenAddressSync: (_mint: unknown, owner: unknown) => owner,
}));

import {SolanaWalletProvider, resetSolanaWalletStore, useSolanaWallet} from "@/components/app/SolanaWalletProvider";

// CRV-FC10-02, the two behaviours that left a session shown as connected. Both now fail closed.
// The third (a revocation that arrives while an earlier disconnect is still pending, from a wallet
// that never lists live accounts) is the stated trade-off in the provider's header and is not here.

type ChangeProps = {accounts?: unknown[]; chains?: string[]};

function standardAccount(pk: Keypair["publicKey"]) {
  return {
    address: pk.toBase58(),
    publicKey: pk.toBytes(),
    chains: ["solana:mainnet"],
    features: ["solana:signAndSendTransaction"],
  };
}

/** A Wallet Standard wallet whose `accounts` getter and pending `disconnect()` the test controls. */
function makeWallet(name: string, pk: Keypair["publicKey"], readAccounts: () => unknown[]) {
  const control = {
    emitChange: undefined as ((props: ChangeProps) => void) | undefined,
    settleDisconnects: [] as Array<() => void>,
  };
  const wallet = {
    name,
    version: "1.0.0",
    chains: ["solana:mainnet"],
    get accounts(): unknown[] {
      return readAccounts();
    },
    features: {
      "standard:connect": {version: "1.0.0", connect: async () => ({accounts: [standardAccount(pk)]})},
      "standard:disconnect": {
        version: "1.0.0",
        disconnect: () =>
          new Promise<void>((resolve) => {
            control.settleDisconnects.push(resolve);
          }),
      },
      "standard:events": {
        version: "1.0.0",
        on: (event: string, listener: (props: ChangeProps) => void) => {
          if (event === "change") control.emitChange = listener;
          return () => {};
        },
      },
      "solana:signAndSendTransaction": {version: "1.0.0", signAndSendTransaction: vi.fn()},
    },
  };
  return {wallet, control};
}

const tick = (ms: number) => act(async () => void (await new Promise((resolve) => setTimeout(resolve, ms))));

async function mountWith(wallet: unknown) {
  let ctx!: ReturnType<typeof useSolanaWallet>;
  function Probe() {
    ctx = useSolanaWallet();
    return null;
  }
  render(
    <SolanaWalletProvider>
      <Probe />
    </SolanaWalletProvider>,
  );
  await tick(15);
  act(() => {
    window.dispatchEvent(
      new CustomEvent("wallet-standard:register-wallet", {
        detail: ({register}: {register: (...wallets: unknown[]) => () => void}) => {
          register(wallet);
        },
      }),
    );
  });
  await tick(15);
  return () => ctx;
}

beforeEach(() => {
  const win = window as unknown as {phantom?: unknown; solana?: unknown};
  win.phantom = undefined;
  win.solana = undefined;
  resetSolanaWalletStore();
});

afterEach(() => {
  cleanup();
  resetSolanaWalletStore();
});

describe("the Solana wallet session fails closed (CRV-FC10-02)", () => {
  it("clears the session when the accounts getter of a wallet that never listed live accounts starts throwing", async () => {
    const pk = Keypair.generate().publicKey;
    let throwOnAccounts = false;
    const {wallet, control} = makeWallet("NeverListsAccounts", pk, () => {
      if (throwOnAccounts) throw new Error("wallet.accounts getter threw");
      return [];
    });
    const ctx = await mountWith(wallet);

    await act(async () => void (await ctx().connect("NeverListsAccounts")));
    // A slow disconnect of session 1, then session 2 connects while it is still pending.
    act(() => void ctx().disconnect());
    await act(async () => void (await ctx().connect("NeverListsAccounts")));
    expect(ctx().connected).toBe(true);

    throwOnAccounts = true;
    act(() => control.emitChange?.({chains: ["solana:mainnet"]}));
    await act(async () => {
      control.settleDisconnects[0]!();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(ctx().connected).toBe(false);
    expect(ctx().walletPubkey).toBeNull();
  });

  describe("a wallet that has listed live accounts stays reconciled against them after a rapid reconnect", () => {
    async function reconnectWithAccountsBrieflyEmpty() {
      const pk = Keypair.generate().publicKey;
      let live: unknown[] = [standardAccount(pk)];
      const {wallet, control} = makeWallet("ListsAccounts", pk, () => live);
      const ctx = await mountWith(wallet);

      await act(async () => void (await ctx().connect("ListsAccounts")));
      expect(ctx().connected).toBe(true);
      act(() => void ctx().disconnect());
      // As a wallet does on disconnect, its live list is empty at the moment session 2 connects.
      live = [];
      await act(async () => void (await ctx().connect("ListsAccounts")));
      expect(ctx().connected).toBe(true);
      return {
        ctx,
        pk,
        setLive: (next: unknown[]) => {
          live = next;
        },
        control,
      };
    }

    it("clears the session when the account is revoked before the earlier disconnect settles", async () => {
      const {ctx, control} = await reconnectWithAccountsBrieflyEmpty();

      // The revocation arrives while disconnect 1 is pending, so the event itself is absorbed.
      act(() => control.emitChange?.({accounts: []}));
      await act(async () => {
        control.settleDisconnects[0]!();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      expect(ctx().connected).toBe(false);
      expect(ctx().walletPubkey).toBeNull();
    });

    it("keeps the session when the wallet lists the account again", async () => {
      const {ctx, pk, setLive, control} = await reconnectWithAccountsBrieflyEmpty();

      setLive([standardAccount(pk)]);
      await act(async () => {
        control.settleDisconnects[0]!();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      expect(ctx().connected).toBe(true);
      expect(ctx().walletPubkey).toBe(pk.toBase58());
    });
  });
});
