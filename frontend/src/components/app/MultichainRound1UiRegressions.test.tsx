// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {PublicKey, Transaction} from "@solana/web3.js";
import {concat, pad, toHex, zeroAddress, type Address, type Hex} from "viem";
import {BscRedeemRequest} from "./BscRedeemRequest";
import {BaseBuyTracker} from "./BaseCctpTrackers";
import {BasePositionPanel} from "./BasePositionPanel";
import {resetSolanaWalletStore, SolanaWalletProvider, useSolanaWallet} from "./SolanaWalletProvider";
import {SolanaMarketsSurface} from "./SolanaMarketsSurface";
import {SolanaRedeemPanel} from "./SolanaRedeemPanel";
import {useBaseWriteFlow} from "./useBaseWriteFlow";
import {BASE_BRIDGE, BASE_MAINNET_PIN} from "@/lib/baseBridge";
import {SOLANA_BRIDGE, SOLANA_MAINNET_PIN} from "@/lib/solanaBridge";
import type {RedeemRecord} from "@/lib/bscRedeemJournal";

const OWNER = "0x9999999999999999999999999999999999999999" as Address;
const COMPOSER = "0x3bbef9a3dd57861Cdae35E1C88254BC5bf91530C" as Address;
const TX = `0x${"ab".repeat(32)}` as Hex;
const GUID = `0x${"cd".repeat(32)}` as Hex;
const DELIVERY_TX = `0x${"ef".repeat(32)}` as Hex;

const mockState = vi.hoisted(() => ({
  address: "0x9999999999999999999999999999999999999999" as Address | undefined,
  chainId: 1,
  bridgeRequest: vi.fn(),
}));

vi.mock("@/lib/solanaToken", () => ({
  getAssociatedTokenAddressSync: (_mint: PublicKey, owner: PublicKey) => owner,
}));

vi.mock("wagmi", () => ({
  useAccount: () => ({address: mockState.address, chainId: mockState.chainId, isConnected: Boolean(mockState.address)}),
  useSwitchChain: () => ({switchChain: vi.fn(), isPending: false, error: null}),
}));

vi.mock("@/lib/bscBuyClient", () => ({
  bridgeRequest: mockState.bridgeRequest,
}));

vi.mock("./useWriteFlow", () => ({
  useWriteFlow: () => ({status: {phase: "idle"}, busy: false, run: vi.fn(), reset: vi.fn(), stopWaiting: vi.fn(), unlockStopped: vi.fn()}),
}));

vi.mock("./useNowSeconds", () => ({
  useNowSeconds: () => 1_795_000_000,
}));

function makeSolKey(seed: number): PublicKey {
  const bytes = new Uint8Array(32);
  bytes.fill(seed);
  bytes[0] = (seed * 17 + 5) & 0xff;
  return new PublicKey(bytes);
}

beforeEach(() => {
  mockState.address = OWNER;
  mockState.chainId = 1;
  mockState.bridgeRequest.mockReset();
});

afterEach(() => {
  cleanup();
  resetSolanaWalletStore();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).phantom;
  delete (window as unknown as Record<string, unknown>).solflare;
  delete (window as unknown as Record<string, unknown>).solana;
  delete (window as unknown as Record<string, unknown>).coinbaseSolana;
  delete (window as unknown as Record<string, unknown>).braveSolana;
});

describe("Round 1 UI regressions (BscRedeemRequest C-04, BasePositionPanel, SolanaWalletProvider)", () => {
  it("formats BSC delivered USDT (18 dec) without 10^12 inflation (C-04)", async () => {
    mockState.bridgeRequest.mockResolvedValue({
      status: {
        guid: GUID,
        source: {hash: TX, status: "sent", block: "136800000"},
        compose: "composed",
        ethereum: null,
        delivery: {hash: DELIVERY_TX, block: "136805000", amount: (1_000n * 10n ** 18n).toString()},
        cursor: {ethFrom: "26500000", bscFrom: "136805000"},
      },
    });
    const record: RedeemRecord = {
      version: 1,
      account: OWNER,
      amount: 1_000n * 10n ** 18n,
      floor: 990n * 10n ** 15n,
      sourceHash: TX,
      guid: GUID,
      createdAt: 1_795_000_000_000,
      phase: "tracking",
      cursor: {},
    };
    const qc = new QueryClient({defaultOptions: {queries: {retry: false}}});
    render(
      <QueryClientProvider client={qc}>
        <BscRedeemRequest record={record} composer={COMPOSER} onCursor={vi.fn()} />
      </QueryClientProvider>,
    );
    const link = await screen.findByText(/USDT received on BNB Chain:/);
    expect(link.textContent).toContain("1000 USDT");
    expect(link.textContent).not.toContain("1000000000000000");
  });

  it("renders live Base sUSDfr balance and USDfr exit value in BasePositionPanel without contradictory copy", async () => {
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_BASE_BUY", "true");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          account: OWNER,
          balance: (25n * 10n ** 17n).toString(),
          value: (2625n * 10n ** 15n).toString(),
          ethereumBlock: {number: "26540000"},
          baseBlock: {number: "64000000"},
        }),
        {status: 200, headers: {"content-type": "application/json"}},
      ),
    );
    render(<BasePositionPanel />);
    const panel = await screen.findByTestId("base-position-panel");
    await waitFor(() => {
      expect(panel.textContent).toContain("2.5 sUSDfr");
      expect(panel.textContent).toContain("2.625 USDfr");
    });
    expect(panel.textContent).not.toContain("not enabled yet");
  });

  it("discovers multiple Solana wallets (Phantom & Solflare), selects one, handles accountChanged, and signs transactions", async () => {
    const pk1 = makeSolKey(1);
    const pk2 = makeSolKey(2);
    const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
    const validSig = "5".repeat(88);
    const solflareProvider = {
      isSolflare: true,
      publicKey: pk1,
      connect: vi.fn(async () => ({publicKey: pk1})),
      disconnect: vi.fn(async () => undefined),
      signAndSendTransaction: vi.fn(async () => ({signature: validSig})),
      on(ev: string, fn: (...args: unknown[]) => void) {
        const arr = listeners.get(ev) ?? [];
        arr.push(fn);
        listeners.set(ev, arr);
      },
      off(ev: string, fn: (...args: unknown[]) => void) {
        const arr = listeners.get(ev) ?? [];
        listeners.set(ev, arr.filter((f) => f !== fn));
      },
    };
    const phantomProvider = {
      isPhantom: true,
      publicKey: pk1,
      connect: vi.fn(async () => ({publicKey: pk1})),
      disconnect: vi.fn(async () => undefined),
    };
    (window as unknown as Record<string, unknown>).phantom = {solana: phantomProvider};
    (window as unknown as Record<string, unknown>).solflare = solflareProvider;

    let signBlockedError = "";
    function Harness() {
      const w = useSolanaWallet();
      return (
        <div>
          <span data-testid="wallets">{w.availableWallets.join(",")}</span>
          <span data-testid="provider">{w.providerName ?? "none"}</span>
          <span data-testid="pubkey">{w.walletPubkey ?? "none"}</span>
          <span data-testid="error">{w.error ?? ""}</span>
          <button type="button" onClick={() => void w.connect("Solflare")}>
            Connect Solflare
          </button>
          <button
            type="button"
            onClick={() => {
              void w.signAndSendTransaction({} as never).catch((e: unknown) => {
                signBlockedError = e instanceof Error ? e.message : String(e);
              });
            }}
          >
            Send Tx
          </button>
        </div>
      );
    }

    render(
      <SolanaWalletProvider>
        <Harness />
      </SolanaWalletProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("wallets").textContent).toBe("Phantom,Solflare");
    });

    fireEvent.click(screen.getByRole("button", {name: "Connect Solflare"}));
    await waitFor(() => {
      expect(screen.getByTestId("error").textContent).toBe("");
      expect(screen.getByTestId("provider").textContent).toBe("Solflare");
      expect(screen.getByTestId("pubkey").textContent).toBe(pk1.toBase58());
    });

    // CRV-WEB-25: Solana transaction signing is hard-disabled in read-only mode.
    fireEvent.click(screen.getByRole("button", {name: "Send Tx"}));
    await waitFor(() => expect(signBlockedError).toMatch(/disabled in read-only mode/i));
    expect(solflareProvider.signAndSendTransaction).not.toHaveBeenCalled();

    // accountChanged updates pubkey cleanly (including string pubkey)
    act(() => {
      for (const fn of listeners.get("accountChanged") ?? []) fn(pk2);
    });
    expect(screen.getByTestId("pubkey").textContent).toBe(pk2.toBase58());
    act(() => {
      for (const fn of listeners.get("accountChanged") ?? []) fn(pk1.toBase58());
    });
    expect(screen.getByTestId("pubkey").textContent).toBe(pk1.toBase58());
  });

  it("ignores concurrent Solana connect() double-click, deduplicates wallet names, and discovers Coinbase/Wallet Standard (R2-M5/M6/L2)", async () => {
    const pk1 = makeSolKey(3);
    let resolveConnect!: (v: {publicKey: PublicKey}) => void;
    const pendingConnect = new Promise<{publicKey: PublicKey}>((res) => {
      resolveConnect = res;
    });
    const phantom1 = {
      isPhantom: true,
      connect: vi.fn(() => pendingConnect),
      disconnect: vi.fn(async () => undefined),
    };
    // Separate proxy on window.solana with same Phantom name must be deduplicated by name
    const phantom2 = {
      isPhantom: true,
      connect: vi.fn(async () => ({publicKey: pk1})),
      disconnect: vi.fn(async () => undefined),
    };
    const coinbase = {
      isCoinbaseWallet: true,
      connect: vi.fn(async () => ({publicKey: pk1})),
      disconnect: vi.fn(async () => undefined),
    };
    (window as unknown as Record<string, unknown>).phantom = {solana: phantom1};
    (window as unknown as Record<string, unknown>).solana = phantom2;
    (window as unknown as Record<string, unknown>).coinbaseSolana = coinbase;

    function Harness() {
      const w = useSolanaWallet();
      return (
        <div>
          <span data-testid="wallets">{w.availableWallets.join(",")}</span>
          <span data-testid="connecting">{String(w.connecting)}</span>
          <span data-testid="pubkey">{w.walletPubkey ?? "none"}</span>
          <button type="button" onClick={() => void w.connect("Phantom")}>
            Connect Phantom
          </button>
        </div>
      );
    }

    render(
      <SolanaWalletProvider>
        <Harness />
      </SolanaWalletProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("wallets").textContent).toBe("Phantom,Coinbase Wallet");
    });

    // Double-clicking Connect while popup is open must NOT issue a second provider.connect() or discard the first approval
    fireEvent.click(screen.getByRole("button", {name: "Connect Phantom"}));
    fireEvent.click(screen.getByRole("button", {name: "Connect Phantom"}));
    expect(phantom1.connect).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("connecting").textContent).toBe("true");

    await act(async () => {
      resolveConnect({publicKey: pk1});
      await pendingConnect;
    });
    await waitFor(() => {
      expect(screen.getByTestId("connecting").textContent).toBe("false");
      expect(screen.getByTestId("pubkey").textContent).toBe(pk1.toBase58());
    });
  });

  it("binds class-based EIP-1193 provider.request inside useBaseWriteFlow so real wallets never throw detached `this` TypeError (R3-C1)", async () => {
    const hash = `0x${"77".repeat(32)}` as Hex;
    const blockHash = `0x${"88".repeat(32)}` as Hex;
    class RealEip1193Provider {
      private readonly tag = "metamask-instance";
      async request(args: {method: string; params?: readonly unknown[]}): Promise<unknown> {
        // Throws TypeError if invoked unbound (`this === undefined`), mirroring real EIP-1193 providers.
        if (this.tag !== "metamask-instance") throw new Error("Unbound provider");
        if (args.method === "eth_chainId") return "0x2105";
        if (args.method === "eth_accounts") return [OWNER];
        if (args.method === "eth_blockNumber") return "0x10";
        if (args.method === "eth_getBlockByNumber") return {number: "0x10", hash: blockHash};
        if (args.method === "eth_sendTransaction") return hash;
        throw new Error(`Unexpected wallet method ${args.method}`);
      }
    }
    const realProvider = new RealEip1193Provider();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {method: string};
      if (body.method === "eth_chainId") return new Response(JSON.stringify({result: "0x2105"}), {status: 200});
      if (body.method === "eth_getBlockByNumber") return new Response(JSON.stringify({result: {number: "0x10", hash: blockHash}}), {status: 200});
      if (body.method === "eth_call") return new Response(JSON.stringify({result: "0x"}), {status: 200});
      if (body.method === "eth_getTransactionReceipt") {
        return new Response(JSON.stringify({result: {transactionHash: hash, blockNumber: "0x10", blockHash, status: "0x1"}}), {status: 200});
      }
      if (body.method === "eth_blockNumber") return new Response(JSON.stringify({result: "0x11"}), {status: 200});
      throw new Error(`Unexpected /api/base/read ${body.method}`);
    });

    function Harness() {
      const flow = useBaseWriteFlow(OWNER);
      return (
        <div>
          <span data-testid="phase">{flow.status.phase}</span>
          <span data-testid="msg">{flow.status.phase === "error" ? flow.status.message : ""}</span>
          <button
            type="button"
            onClick={() =>
              void flow.run({
                label: "Swap",
                account: OWNER,
                provider: realProvider,
                call: {to: COMPOSER, data: "0x12345678", value: 0n},
              })
            }
          >
            Run Base Write
          </button>
        </div>
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByRole("button", {name: "Run Base Write"}));
    await waitFor(() => {
      expect(screen.getByTestId("msg").textContent).toBe("");
      expect(screen.getByTestId("phase").textContent).toBe("success");
    });
  });

  it("fails SolanaMarketsSurface CLOSED when RateState RPC is unavailable and picks solana:mainnet accounts from multi-chain Wallet Standard extensions (Sol-M1/M2/L1/L2)", async () => {
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_SOLANA_KAMINO_MARKET", "true");
    const pkMarket = makeSolKey(13).toBase58();
    const pkRes1 = makeSolKey(14).toBase58();
    const pkRes2 = makeSolKey(15).toBase58();
    const pkScope = makeSolKey(16).toBase58();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/solana/markets")) {
        return new Response(
          JSON.stringify({
            ok: true,
            markets: {
              susdfrMint: SOLANA_MAINNET_PIN.susdfrMint,
              rateReceiverProgram: SOLANA_MAINNET_PIN.rateReceiverProgram,
              rateStatePda: SOLANA_MAINNET_PIN.rateStatePda,
              kamino: {
                lendingMarket: pkMarket,
                susdfrReserve: pkRes1,
                usdcReserve: pkRes2,
                scopePriceFeed: pkScope,
                liquidationThresholdBps: 8500,
                borrowLtvBps: 7500,
                lendingOpen: true,
                borrowingOpen: true,
              },
              jupiter: null,
            },
          }),
          {status: 200, headers: {"content-type": "application/json"}},
        );
      }
      // /api/solana/rpc fails -> Kamino status MUST NOT fail open to "OPEN"!
      return new Response(JSON.stringify({error: {message: "Upstream timeout"}}), {status: 502});
    });

    render(<SolanaMarketsSurface active />);
    const card = await screen.findByTestId("solana-kamino-card");
    await waitFor(() => {
      expect(card.textContent).toContain("UNVERIFIED (RateState unavailable)");
      expect(card.textContent).not.toContain("Lending OPEN");
    });

    // Sol-M2 / L1 / L2: Brave wallet sets isPhantom+isBraveWallet; multi-chain Wallet Standard puts EVM at accounts[0] & Solana at accounts[1]
    const solPk = makeSolKey(21).toBase58();
    (window as unknown as Record<string, unknown>).solana = {
      isPhantom: true,
      isBraveWallet: true,
      connect: vi.fn(async () => ({publicKey: solPk})),
      disconnect: vi.fn(async () => undefined),
    };
    let changeHandler: ((p: {accounts?: readonly {address?: string; chains?: readonly string[]}[]}) => void) | null = null;
    const evmOnlyWallet = {name: "EVM Only", chains: ["eip155:1"], features: {"standard:connect": {connect: vi.fn()}}};
    const multiChainWallet = {
      name: "OKX Multi",
      chains: ["eip155:1", "solana:mainnet"],
      accounts: [{address: OWNER, chains: ["eip155:1"]}, {address: solPk, chains: ["solana:mainnet"]}],
      features: {
        "standard:connect": {
          connect: vi.fn(async () => ({
            accounts: [{address: OWNER, chains: ["eip155:1"]}, {address: solPk, chains: ["solana:mainnet"]}],
          })),
        },
        "standard:events": {
          on: (_ev: string, fn: (p: {accounts?: readonly {address?: string; chains?: readonly string[]}[]}) => void) => {
            changeHandler = fn;
            return () => {};
          },
        },
      },
    };
    let unregisterFn: (() => void) | undefined;
    window.dispatchEvent(
      new CustomEvent("wallet-standard:register-wallet", {
        detail: ({register}: {register: (...w: unknown[]) => () => void}) => {
          unregisterFn = register(evmOnlyWallet, multiChainWallet);
        },
      }),
    );
    expect(typeof unregisterFn).toBe("function");

    function WalletHarness() {
      const w = useSolanaWallet();
      return (
        <div>
          <span data-testid="r3-wallets">{w.availableWallets.join(",")}</span>
          <span data-testid="r3-pubkey">{w.walletPubkey ?? "none"}</span>
          <button type="button" onClick={() => void w.connect("OKX Multi")}>
            Connect OKX
          </button>
        </div>
      );
    }

    render(
      <SolanaWalletProvider>
        <WalletHarness />
      </SolanaWalletProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("r3-wallets").textContent).toContain("Brave Wallet");
      expect(screen.getByTestId("r3-wallets").textContent).toContain("OKX Multi");
      expect(screen.getByTestId("r3-wallets").textContent).not.toContain("EVM Only");
    });

    fireEvent.click(screen.getByRole("button", {name: "Connect OKX"}));
    await waitFor(() => {
      expect(screen.getByTestId("r3-pubkey").textContent).toBe(solPk);
    });
    // Non-array accounts update ({accounts: undefined}) MUST NOT erroneously disconnect!
    act(() => {
      changeHandler?.({accounts: undefined});
    });
    expect(screen.getByTestId("r3-pubkey").textContent).toBe(solPk);
    void SOLANA_BRIDGE.solanaUsdcMint;
    unregisterFn?.();
  });

  it("enforces Round 4 Solana wallet mainnet scoping, 21-day minimum hold disclosure, and BaseBuyTracker manual refund lookup (Sol M2/L1/L2, Core R4-M1, R4-H3)", async () => {
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "1");
    vi.stubEnv("NEXT_PUBLIC_SOLANA_REDEEM", "true");
    const solPk = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
    let changeHandler: ((p: {accounts?: readonly {address?: string; chains?: readonly string[]}[]; chains?: readonly string[]}) => void) | null = null;
    const devnetAccountWallet = {
      name: "Devnet Switched",
      chains: ["solana:mainnet", "solana:devnet"],
      accounts: [{address: solPk, chains: ["solana:devnet"]}],
      features: {
        "standard:connect": {
          connect: vi.fn(async () => ({accounts: [{address: solPk, chains: ["solana:devnet"]}]})),
        },
      },
    };
    const mainnetWallet = {
      name: "Mainnet Rejector",
      chains: ["solana:mainnet"],
      accounts: [{address: solPk, chains: ["solana:mainnet"]}],
      features: {
        "standard:connect": {
          connect: vi.fn(async () => ({accounts: [{address: solPk, chains: ["solana:mainnet"]}]})),
        },
        "solana:signAndSendTransaction": {
          signAndSendTransaction: vi.fn(async () => {
            throw {code: 4001, message: "User rejected tx"};
          }),
        },
        "standard:events": {
          on: (_ev: string, fn: (p: {accounts?: readonly {address?: string; chains?: readonly string[]}[]; chains?: readonly string[]}) => void) => {
            changeHandler = fn;
            return () => {};
          },
        },
      },
    };
    let unreg: (() => void) | undefined;
    window.dispatchEvent(
      new CustomEvent("wallet-standard:register-wallet", {
        detail: ({register}: {register: (...w: unknown[]) => () => void}) => {
          // Sol L2: null entry in variadic register must not throw or block valid wallets
          unreg = register(null, devnetAccountWallet, mainnetWallet);
        },
      }),
    );

    let signError = "";
    function Harness() {
      const w = useSolanaWallet();
      return (
        <div>
          <span data-testid="r4-pubkey">{w.walletPubkey ?? "none"}</span>
          <span data-testid="r4-err">{w.error ?? ""}</span>
          <button type="button" onClick={() => void w.connect("Devnet Switched")}>Connect Devnet</button>
          <button type="button" onClick={() => void w.connect("Mainnet Rejector")}>Connect Mainnet</button>
          <button
            type="button"
            onClick={() => {
              const fakeTx = {serialize: () => new Uint8Array([1, 2, 3])} as unknown as Transaction;
              void w.signAndSendTransaction(fakeTx).catch((e: unknown) => {
                signError = e instanceof Error ? e.message : "not-an-error";
              });
            }}
          >
            Sign Tx
          </button>
        </div>
      );
    }

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/api/solana/redeem")) {
        return new Response(JSON.stringify({ok: false, message: "paused"}), {status: 503});
      }
      if (url.includes("/api/base/buy/status")) {
        const validRefundMsg = concat([
          toHex(1, {size: 4}),
          toHex(0, {size: 4}),
          toHex(6, {size: 4}),
          toHex(99n, {size: 32}),
          pad(BASE_BRIDGE.tokenMessengerV2, {size: 32}),
          pad(BASE_BRIDGE.tokenMessengerV2, {size: 32}),
          pad(zeroAddress, {size: 32}),
          toHex(2000, {size: 4}),
          toHex(2000, {size: 4}),
          toHex(1, {size: 4}),
          pad(BASE_BRIDGE.ethereumUsdc, {size: 32}),
          pad(OWNER, {size: 32}),
          toHex(100_000_000n, {size: 32}),
          pad(BASE_MAINNET_PIN.buyComposer, {size: 32}),
          toHex(0n, {size: 32}),
          toHex(0n, {size: 32}),
          toHex(0n, {size: 32}),
        ]) as Hex;
        return new Response(
          JSON.stringify({
            ok: true,
            iris: {status: "complete", message: validRefundMsg, attestation: `0x${"56".repeat(130)}`, baseMinted: false},
          }),
          {status: 200},
        );
      }
      return new Response(JSON.stringify({ok: false}), {status: 503});
    });

    render(
      <div>
        <SolanaWalletProvider>
          <Harness />
        </SolanaWalletProvider>
        <SolanaRedeemPanel active />
        <BaseBuyTracker owner={OWNER} records={[]} onRecordsChange={vi.fn()} />
      </div>,
    );

    // Core R4-M1: accurate 21-day minimum hold disclosure (never "up to 21 days")
    expect(screen.getByText(/21-day minimum hold/i)).toBeInTheDocument();
    expect(screen.queryByText(/up to 21 days/i)).toBeNull();

    // Sol M2: Devnet-only account refused on mainnet connect
    fireEvent.click(screen.getByRole("button", {name: "Connect Devnet"}));
    await waitFor(() => {
      expect(screen.getByTestId("r4-pubkey").textContent).toBe("none");
      expect(screen.getByTestId("r4-err").textContent).toMatch(/Solana Mainnet/i);
    });

    // Sol L1 & M2: Mainnet connects, signAndSendTransaction normalizes plain-object error, and props.chains off-mainnet disconnects
    fireEvent.click(screen.getByRole("button", {name: "Connect Mainnet"}));
    await waitFor(() => {
      expect(screen.getByTestId("r4-pubkey").textContent).toBe(solPk);
    });
    fireEvent.click(screen.getByRole("button", {name: "Sign Tx"}));
    await waitFor(() => {
      expect(signError).toMatch(/disabled in read-only mode/i);
    });
    act(() => {
      changeHandler?.({chains: ["solana:devnet"]});
    });
    await waitFor(() => {
      expect(screen.getByTestId("r4-pubkey").textContent).toBe("none");
    });

    // R4-H3: Manual Ethereum refund tx lookup surfaces Base self-claim action
    fireEvent.change(screen.getByLabelText("Ethereum CCTP refund transaction hash"), {target: {value: TX}});
    fireEvent.click(screen.getByRole("button", {name: "Check refund"}));
    expect(await screen.findByRole("button", {name: /claim refunded USDC/i})).toBeInTheDocument();

    unreg?.();
  });

  it("prefers Wallet Standard over legacy window.phantom.solana and blocks Devnet-only fallback (Sol R5-L1)", async () => {
    const legacyConnect = vi.fn(async () => ({publicKey: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"}));
    const standardConnect = vi.fn(async () => ({
      accounts: [{address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", chains: ["solana:mainnet"]}],
    }));
    const w = window as unknown as {phantom?: {solana?: unknown}; solflare?: unknown};
    const origPhantom = w.phantom;
    const origSolflare = w.solflare;
    w.phantom = {solana: {isPhantom: true, connect: legacyConnect, disconnect: vi.fn()}};
    w.solflare = {isSolflare: true, connect: legacyConnect, disconnect: vi.fn()};
    let unreg: (() => void) | undefined;
    try {
      window.dispatchEvent(
        new CustomEvent("wallet-standard:register-wallet", {
          detail: ({register}: {register: (...x: unknown[]) => () => void}) => {
            unreg = register(
              {
                name: "Phantom",
                chains: ["solana:mainnet"],
                accounts: [{address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", chains: ["solana:mainnet"]}],
                features: {"standard:connect": {connect: standardConnect}},
              },
              {
                // Devnet-only Solflare registered via Wallet Standard MUST block legacy window.solflare fallback!
                name: "Solflare",
                chains: ["solana:devnet"],
                accounts: [],
                features: {"standard:connect": {connect: vi.fn()}},
              },
            );
          },
        }),
      );
      function Probe() {
        const wallet = useSolanaWallet();
        return (
          <div>
            <span data-testid="r5-wallets">{wallet.availableWallets.join(",")}</span>
            <button type="button" onClick={() => void wallet.connect("Phantom")}>Connect Phantom</button>
          </div>
        );
      }
      render(
        <SolanaWalletProvider>
          <Probe />
        </SolanaWalletProvider>,
      );
      await waitFor(() => {
        expect(screen.getByTestId("r5-wallets").textContent).toContain("Phantom");
        expect(screen.getByTestId("r5-wallets").textContent).not.toContain("Solflare");
      });
      fireEvent.click(screen.getByRole("button", {name: "Connect Phantom"}));
      await waitFor(() => {
        expect(standardConnect).toHaveBeenCalledTimes(1);
        expect(legacyConnect).not.toHaveBeenCalled();
      });
    } finally {
      unreg?.();
      w.phantom = origPhantom;
      w.solflare = origSolflare;
    }
  });
});
