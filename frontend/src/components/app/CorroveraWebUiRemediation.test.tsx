import fs from "node:fs";
import path from "node:path";
import {lazy, Suspense, useState} from "react";
import {act, fireEvent, render, screen, waitFor} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {afterEach, describe, expect, it, vi} from "vitest";
import {concat, getAddress, pad, toHex, zeroAddress, type Address, type Hex} from "viem";
import {Keypair, type PublicKey} from "@solana/web3.js";
import {createRetryableDynamic, RemotePanelBoundary} from "@/components/app/RemotePanelBoundary";
import {SolanaRateStateBanner} from "@/components/app/SolanaLiveStatus";
import {resetSolanaWalletStore, SolanaWalletProvider, useSolanaWallet} from "@/components/app/SolanaWalletProvider";
import {RedeemCard} from "@/components/app/RedeemCard";
import {BaseBuyPanel} from "@/components/app/BaseBuyPanel";
import {BaseBuyTracker} from "@/components/app/BaseCctpTrackers";
import {useBaseWriteFlow} from "@/components/app/useBaseWriteFlow";
import {useBscWriteFlow} from "@/components/app/useBscWriteFlow";
import {BASE_BRIDGE, BASE_MAINNET_PIN, baseBuyHookData, buildCurveSwapCalldata} from "@/lib/baseBridge";
import {CURVE_QUOTE_LIFETIME_MS} from "@/lib/curvePoolQuote";
import {computeDepthUtilizationBps, computePriceImpactBps, normalizeTo18, rankSmartRoutes, sharesToUsd18} from "@/lib/chainSmartRouter";
import {loadBaseBuyRecords, saveBaseBuyRecord, type BaseBuyJournalRecord} from "@/lib/baseJournal";
import {SOLANA_RATE_STATE_BYTE_LEN, SOLANA_RATE_STATE_DISCRIMINATOR} from "@/lib/solanaBridge";

vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    http: (url?: string, config?: Parameters<typeof actual.http>[1]) =>
      actual.http(url?.startsWith("/") ? `https://forestroadvault.com${url}` : url, config),
  };
});

const NOW = 1_800_000_000;
let mockReads: Record<string, unknown> = {};

vi.mock("@/lib/solanaToken", () => ({
  getAssociatedTokenAddressSync: (_mint: PublicKey, owner: PublicKey) => owner,
}));

vi.mock("@/config/contracts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/config/contracts")>();
  return {...actual, CHAIN_ID: 1, CONTRACTS: {...actual.CONTRACTS, sUSDfr: "0xAF559d1D59B33ca4b950AB2091372Af8a773E234"}};
});

const wagmiHarness = {
  address: "0x1111111111111111111111111111111111111111" as Address,
  chainId: 1 as number,
  connector: undefined as undefined | {getProvider: () => Promise<{request: (a: {method: string; params?: unknown[]}) => Promise<unknown>}>},
};

vi.mock("wagmi", () => ({
  useAccount: () => ({address: wagmiHarness.address, isConnected: true, chainId: wagmiHarness.chainId, connector: wagmiHarness.connector}),
  useSwitchChain: () => ({switchChain: vi.fn(), switchChainAsync: vi.fn(), isPending: false, error: null}),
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
  wagmiHarness.address = "0x1111111111111111111111111111111111111111";
  wagmiHarness.chainId = 1;
  wagmiHarness.connector = undefined;
  delete (window as unknown as {phantom?: unknown}).phantom;
  resetSolanaWalletStore();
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

  it("CRV-FC-03 [HIGH]: BaseBuyTracker refuses attacker composer and ignores spoofed top-level poll.amountUsdc/poll.hookData", async () => {
    const owner = getAddress("0x1111111111111111111111111111111111111111");
    const attacker = getAddress("0xDeaDbeefdEAdbeefdEadbEEFdeadbeEFdEaDbeeF");
    const deadline = BigInt(NOW + 3600);
    const buildMsg = (composer: Address, recipient: Address, amountUsdc: bigint): Hex => {
      const buf = new Uint8Array(376);
      const dv = new DataView(buf.buffer);
      dv.setUint32(0, 1, false);
      dv.setUint32(4, 6, false);
      dv.setUint32(8, 0, false);
      buf.fill(0xab, 12, 44);
      buf.set(Buffer.from(BASE_BRIDGE.tokenMessengerV2.slice(2), "hex"), 44 + 12);
      buf.set(Buffer.from(BASE_BRIDGE.tokenMessengerV2.slice(2), "hex"), 76 + 12);
      buf.set(Buffer.from(composer.slice(2), "hex"), 108 + 12);
      dv.setUint32(140, 2000, false);
      dv.setUint32(144, 2000, false);
      dv.setUint32(148, 1, false);
      buf.set(Buffer.from(BASE_BRIDGE.baseUsdc.slice(2), "hex"), 152 + 12);
      buf.set(Buffer.from(composer.slice(2), "hex"), 184 + 12);
      dv.setBigUint64(240, amountUsdc, false);
      buf.set(Buffer.from(owner.slice(2), "hex"), 248 + 12);
      dv.setBigUint64(304, 100_000n, false);
      dv.setBigUint64(336, 50_000n, false);
      dv.setBigUint64(368, 0n, false);
      const hook = baseBuyHookData(2n, recipient, 100n * BASE_BRIDGE.ethereumShareDust, deadline);
      return `0x${Buffer.from(buf).toString("hex")}${hook.slice(2)}` as Hex;
    };

    // Server tries to spoof poll.composer to attacker and poll.amountUsdc to 999999 USDC,
    // while message encodes recipient = attacker (mismatching connected owner!).
    const forgedMsg = buildMsg(BASE_MAINNET_PIN.buyComposer, attacker, 100_000_000n);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          iris: {
            status: "complete",
            message: forgedMsg,
            attestation: `0x${"cc".repeat(130)}`,
            composer: attacker,
            amountUsdc: "999999000000",
            hookData: baseBuyHookData(2n, owner, 100n * BASE_BRIDGE.ethereumShareDust, deadline),
            ethereumExecuted: false,
            returnNativeFeeWei: "1000000000000000",
          },
        }),
        {status: 200, headers: {"content-type": "application/json"}},
      ),
    );

    render(
      <BaseBuyTracker
        owner={owner}
        allowedComposers={[BASE_MAINNET_PIN.buyComposer, attacker]}
        records={[
          {
            txHash: `0x${"44".repeat(32)}` as Hex,
            account: owner,
            route: "stake",
            composer: BASE_MAINNET_PIN.buyComposer,
            amountUsdc: "100000000",
            expectedBaseShares18: "100000000000000000000",
            returnNativeFeeWei: "1000000000000000",
            deadline: deadline.toString(),
            finality: "standard",
            createdAt: NOW * 1000,
          },
        ]}
        onRecordsChange={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/mismatch|pinned|failed/i)).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", {name: /Complete on Ethereum/i})).not.toBeInTheDocument();
    expect(screen.queryByText(/999,999/)).not.toBeInTheDocument();
  });

  it("CRV-FC-09 [MEDIUM]: useBaseWriteFlow ignores stale completion callbacks after wallet change or unmount", async () => {
    const ownerA = getAddress("0x1111111111111111111111111111111111111111");
    const ownerB = getAddress("0x2222222222222222222222222222222222222222");
    let releasePreflight!: () => void;
    const preflightGate = new Promise<void>((r) => {
      releasePreflight = r;
    });
    const onSubmitted = vi.fn();
    const onSuccess = vi.fn();
    const providerReq = vi.fn(async () => "0x2105");

    function Harness({owner}: {owner: Address}) {
      const flow = useBaseWriteFlow(owner);
      return (
        <div>
          <span data-testid="phase">{flow.status.phase}</span>
          <button
            type="button"
            onClick={() =>
              void flow.run({
                account: owner,
                provider: {request: providerReq},
                call: {to: BASE_MAINNET_PIN.oft, data: "0x12345678", value: 0n},
                preflight: () => preflightGate,
                onSubmitted,
                onSuccess,
              })
            }
          >
            Start
          </button>
        </div>
      );
    }

    const user = userEvent.setup();
    const {rerender, unmount} = render(<Harness owner={ownerA} />);
    await user.click(screen.getByRole("button", {name: "Start"}));
    expect(screen.getByTestId("phase").textContent).toBe("simulating");

    // Switch connected wallet before preflight resolves -> must invalidate generation and reset to idle
    rerender(<Harness owner={ownerB} />);
    expect(screen.getByTestId("phase").textContent).toBe("idle");
    releasePreflight();
    await new Promise((r) => setTimeout(r, 20));
    expect(providerReq).not.toHaveBeenCalled();
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
    unmount();
  });

  it("CRV-FC-14 [LOW]: RemotePanelBoundary Retry remounts subtree via retryKey and invokes onRetry", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const onRetry = vi.fn();
    let mounts = 0;
    let shouldCrash = true;

    function FlakyChild() {
      const [id] = useState(() => ++mounts);
      if (shouldCrash) throw new Error("Simulated first-render crash");
      return <div data-testid="recovered">Mounted #{id}</div>;
    }

    const user = userEvent.setup();
    render(
      <RemotePanelBoundary label="Base panel" onRetry={onRetry}>
        <FlakyChild />
      </RemotePanelBoundary>,
    );
    expect(screen.getByRole("alert")).toBeInTheDocument();
    shouldCrash = false;
    await user.click(screen.getByRole("button", {name: "Retry"}));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("recovered").textContent).toMatch(/^Mounted #\d+$/);
    expect(mounts).toBeGreaterThanOrEqual(2);
    consoleSpy.mockRestore();
  });

  it("CRV-FC2-03 [HIGH, POC-FC2-01]: useBaseWriteFlow & useBscWriteFlow clear busy on same-owner chainId change and still invoke onSubmitted for broadcast hashes", async () => {
    const owner = getAddress("0x1111111111111111111111111111111111111111");
    const sentHash = `0x${"99".repeat(32)}` as Hex;
    let resolveSend!: (h: Hex) => void;
    const sendGate = new Promise<Hex>((r) => {
      resolveSend = r;
    });
    const onSubmitted = vi.fn();
    const onSuccess = vi.fn();
    const provider = {
      request: vi.fn(async ({method}: {method: string}) => {
        if (method === "eth_chainId") return "0x2105";
        if (method === "eth_accounts") return [owner];
        if (method === "eth_blockNumber") return "0x3d09000";
        if (method === "eth_getBlockByNumber") return {number: "0x3d09000", hash: `0x${"aa".repeat(32)}`};
        if (method === "eth_sendTransaction") return sendGate;
        return null;
      }),
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {method?: string};
      if (body.method === "eth_chainId") return new Response(JSON.stringify({result: "0x2105"}), {status: 200});
      if (body.method === "eth_blockNumber") return new Response(JSON.stringify({result: "0x3d09000"}), {status: 200});
      if (body.method === "eth_getBlockByNumber") return new Response(JSON.stringify({result: {number: "0x3d09000", hash: `0x${"aa".repeat(32)}`}}), {status: 200});
      if (body.method === "eth_call") return new Response(JSON.stringify({result: "0x"}), {status: 200});
      return new Response(JSON.stringify({result: null}), {status: 200});
    });

    function Harness({chainId}: {chainId: number}) {
      const baseFlow = useBaseWriteFlow(owner, chainId);
      const bscFlow = useBscWriteFlow(owner, chainId);
      return (
        <div>
          <span data-testid="base-phase">{baseFlow.status.phase}</span>
          <span data-testid="base-busy">{String(baseFlow.busy)}</span>
          <span data-testid="bsc-phase">{bscFlow.status.phase}</span>
          <button
            type="button"
            onClick={() =>
              void baseFlow.run({
                account: owner,
                provider,
                call: {to: BASE_MAINNET_PIN.oft, data: "0x12345678", value: 0n},
                onSubmitted,
                onSuccess,
              })
            }
          >
            Run Base
          </button>
        </div>
      );
    }

    const user = userEvent.setup();
    const {rerender} = render(<Harness chainId={8453} />);
    await user.click(screen.getByRole("button", {name: "Run Base"}));
    await waitFor(() => {
      expect(screen.getByTestId("base-phase").textContent).toBe("signing");
      expect(screen.getByTestId("base-busy").textContent).toBe("true");
    });

    // Switch chainId (8453 -> 1) for the SAME owner while wallet send is in flight -> must NOT deadlock!
    rerender(<Harness chainId={1} />);
    expect(screen.getByTestId("base-phase").textContent).toBe("idle");
    expect(screen.getByTestId("base-busy").textContent).toBe("false");

    // Wallet resolves with broadcast tx hash after chain switch -> onSubmitted MUST still persist it, while onSuccess stays suppressed!
    await act(async () => {
      resolveSend(sentHash);
      await sendGate;
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(onSubmitted).toHaveBeenCalledWith(sentHash);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(screen.getByTestId("base-phase").textContent).toBe("idle");
  });

  it("CRV-FC2-05 [MEDIUM]: BaseBuyTracker refuses tampered ETH->Base refund payout and never marks forged ethereumExecuted=true as terminal", async () => {
    const owner = getAddress("0x1111111111111111111111111111111111111111");
    const attacker = getAddress("0xDeaDbeefdEAdbeefdEadbEEFdeadbeEFdEaDbeeF");
    const deadline = BigInt(NOW + 3600);
    const badRefundMsg = concat([
      toHex(1, {size: 4}),
      toHex(0, {size: 4}),
      toHex(6, {size: 4}),
      toHex(7n, {size: 32}),
      pad(BASE_BRIDGE.tokenMessengerV2, {size: 32}),
      pad(BASE_BRIDGE.tokenMessengerV2, {size: 32}),
      pad(zeroAddress, {size: 32}),
      toHex(2000, {size: 4}),
      toHex(2000, {size: 4}),
      toHex(1, {size: 4}),
      pad(BASE_BRIDGE.ethereumUsdc, {size: 32}),
      pad(owner, {size: 32}),
      toHex(100_000_000n, {size: 32}),
      pad(attacker, {size: 32}), // attacker composer!
      toHex(0n, {size: 32}),
      toHex(0n, {size: 32}),
      toHex(0n, {size: 32}),
    ]) as Hex;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {baseTxHash?: string; refundEthTxHash?: string};
      if (body.refundEthTxHash) {
        return new Response(
          JSON.stringify({ok: true, iris: {status: "complete", message: badRefundMsg, attestation: `0x${"cc".repeat(130)}`, baseMinted: false}}),
          {status: 200},
        );
      }
      // Step-2 response claims ethereumExecuted=true with a truncated/forged message!
      return new Response(
        JSON.stringify({
          ok: true,
          iris: {
            status: "complete",
            message: "0x1234",
            attestation: `0x${"cc".repeat(130)}`,
            ethereumExecuted: true,
          },
        }),
        {status: 200},
      );
    });

    render(
      <BaseBuyTracker
        owner={owner}
        allowedComposers={[BASE_MAINNET_PIN.buyComposer]}
        records={[
          {
            txHash: `0x${"55".repeat(32)}` as Hex,
            account: owner,
            route: "stake",
            composer: BASE_MAINNET_PIN.buyComposer,
            amountUsdc: "100000000",
            expectedBaseShares18: "100000000000000000000",
            returnNativeFeeWei: "1000000000000000",
            deadline: deadline.toString(),
            finality: "standard",
            createdAt: NOW * 1000,
          },
        ]}
        onRecordsChange={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/mismatch|pinned|failed|invalid|short/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(/Executed on Ethereum/i)).not.toBeInTheDocument();

    // Manual refund lookup with attacker composer -> refuses to show claim button!
    fireEvent.change(screen.getByLabelText("Ethereum CCTP refund transaction hash"), {target: {value: `0x${"66".repeat(32)}`}});
    fireEvent.click(screen.getByRole("button", {name: "Check refund"}));
    await waitFor(() => {
      expect(screen.queryByRole("button", {name: /claim refunded USDC/i})).not.toBeInTheDocument();
    });
  });

  it("CRV-FC2-10 [MEDIUM, POC-FC2-08A & POC-FC2-08B]: createRetryableDynamic genuinely reloads failed chunks on Retry and SolanaWalletProvider resists delayed disconnect events", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let loaderCalls = 0;
    const {Panel: RetryableWidget, reset} = createRetryableDynamic(() =>
      lazy(async () => {
        loaderCalls += 1;
        if (loaderCalls === 1) throw new Error("ChunkLoadError: simulated offline failure");
        return {default: () => <div data-testid="dynamic-ok">Loaded OK</div>};
      }),
    );

    const user = userEvent.setup();
    render(
      <RemotePanelBoundary label="Base panel" onRetry={reset}>
        <Suspense fallback={<div>Loading...</div>}>
          <RetryableWidget />
        </Suspense>
      </RemotePanelBoundary>,
    );
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(loaderCalls).toBe(1);

    await user.click(screen.getByRole("button", {name: "Retry"}));
    await waitFor(() => {
      expect(screen.getByTestId("dynamic-ok").textContent).toBe("Loaded OK");
    });
    expect(loaderCalls).toBe(2);
    consoleSpy.mockRestore();

    // POC-FC2-08B: delayed change({accounts: []}) from an in-flight disconnect MUST NOT drop a reconnected Wallet Standard session
    const pk = Keypair.generate().publicKey.toBase58();
    let emitChange: ((p: {accounts?: readonly {address?: string; chains?: readonly string[]}[]}) => void) | null = null;
    let resolveDisconnect!: () => void;
    const wsWallet = {
      name: "TestStandard",
      chains: ["solana:mainnet"],
      accounts: [{address: pk, chains: ["solana:mainnet"]}],
      features: {
        "standard:connect": {
          connect: vi.fn(async () => ({accounts: [{address: pk, chains: ["solana:mainnet"]}]})),
        },
        "standard:disconnect": {
          disconnect: vi.fn(
            () =>
              new Promise<void>((r) => {
                resolveDisconnect = r;
              }),
          ),
        },
        "standard:events": {
          on: (_ev: string, fn: (p: {accounts?: readonly {address?: string; chains?: readonly string[]}[]}) => void) => {
            emitChange = fn;
            return () => {};
          },
        },
      },
    };
    function SolHarness() {
      const w = useSolanaWallet();
      return (
        <div>
          <span data-testid="sol-wallets">{w.availableWallets.join(",")}</span>
          <span data-testid="sol-pk">{w.walletPubkey ?? "none"}</span>
          <span data-testid="sol-conn">{String(w.connecting)}</span>
          <button type="button" onClick={() => void w.connect("TestStandard")}>Connect Sol</button>
          <button type="button" onClick={() => void w.disconnect()}>Disconnect Sol</button>
        </div>
      );
    }

    render(
      <SolanaWalletProvider>
        <SolHarness />
      </SolanaWalletProvider>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
    let unreg: (() => void) | undefined;
    act(() => {
      window.dispatchEvent(
        new CustomEvent("wallet-standard:register-wallet", {
          detail: ({register}: {register: (...w: unknown[]) => () => void}) => {
            unreg = register(wsWallet);
          },
        }),
      );
    });
    await waitFor(() => expect(screen.getByTestId("sol-wallets").textContent).toContain("TestStandard"));
    await user.click(screen.getByRole("button", {name: "Connect Sol"}));
    await waitFor(() => expect(screen.getByTestId("sol-pk").textContent).toBe(pk));

    // Disconnect (provider.disconnect() stays pending) and immediately reconnect BEFORE delayed change({accounts: []}) arrives
    await user.click(screen.getByRole("button", {name: "Disconnect Sol"}));
    await waitFor(() => expect(screen.getByTestId("sol-pk").textContent).toBe("none"));
    await user.click(screen.getByRole("button", {name: "Connect Sol"}));
    await waitFor(() => expect(screen.getByTestId("sol-pk").textContent).toBe(pk));

    // Delayed empty-accounts event emitted while prior disconnect() is still settling must be absorbed!
    act(() => {
      emitChange?.({accounts: []});
    });
    expect(screen.getByTestId("sol-pk").textContent).toBe(pk);

    // Prior disconnect() settles cleanly
    await act(async () => {
      resolveDisconnect();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(screen.getByTestId("sol-pk").textContent).toBe(pk);

    // Next genuine user disconnect event DOES disconnect!
    act(() => {
      emitChange?.({accounts: []});
    });
    expect(screen.getByTestId("sol-pk").textContent).toBe("none");
    expect(screen.getByTestId("sol-conn").textContent).toBe("false");
    unreg?.();
  });

  it("CRV-FC3-02 [MEDIUM, POC-FC3-02]: BaseBuyTracker preserves pendingEthTxHash when forged ethereumExecuted:true accompanies an unverified CCTP message", async () => {
    const owner = getAddress("0x3333333333333333333333333333333333333333");
    const burnTx = (`0x${"33".repeat(32)}`) as Hex;
    const pendingRefundTx = (`0x${"bb".repeat(32)}`) as Hex;
    const rec: BaseBuyJournalRecord = {
      txHash: burnTx,
      account: owner,
      route: "stake",
      amountUsdc: "50000000",
      expectedBaseShares18: "49000000000000000000",
      returnNativeFeeWei: "1000000000000000",
      deadline: "1790000000",
      finality: "standard",
      createdAt: Date.now() - 60_000,
      pendingEthTxHash: pendingRefundTx,
      pendingEthAction: "refundToBase",
    };
    saveBaseBuyRecord(rec);

    let statusFetched = false;
    let rpcReceiptFetched = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/rpc")) {
        rpcReceiptFetched = true;
        const rawBody = init?.body ? String(init.body) : input instanceof Request ? await input.clone().text() : "{}";
        const reqBody = JSON.parse(rawBody || "{}") as {id?: unknown};
        return new Response(JSON.stringify({jsonrpc: "2.0", id: reqBody.id ?? 1, result: null}), {
          status: 200,
          headers: {"content-type": "application/json"},
        });
      }
      statusFetched = true;
      return new Response(
        JSON.stringify({
          ok: true,
          iris: {
            status: "complete",
            message: "0xdeadbeef",
            attestation: "0x1234",
            ethereumExecuted: true,
          },
        }),
        {status: 200, headers: {"content-type": "application/json"}},
      );
    });

    const onRecordsChange = vi.fn();
    render(<BaseBuyTracker owner={owner} records={loadBaseBuyRecords(owner)} onRecordsChange={onRecordsChange} />);

    await waitFor(() => {
      expect(statusFetched).toBe(true);
      expect(rpcReceiptFetched).toBe(true);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    // Forged ethereumExecuted:true on malformed 0xdeadbeef CCTP bytes MUST NOT wipe pendingEthTxHash/pendingEthAction!
    const saved = loadBaseBuyRecords(owner)[0];
    expect(saved?.pendingEthTxHash).toBe(pendingRefundTx);
    expect(saved?.pendingEthAction).toBe("refundToBase");
    expect(onRecordsChange).not.toHaveBeenCalled();
    window.localStorage.clear();
  });

  it("CRV-FC3-04 [MEDIUM, POC-FC3-04]: BscMorphoMarketSurface wires chainId into useBscWriteFlow and clears busy on same-owner chain switch", async () => {
    const surfaceSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/app/BscMorphoMarketSurface.tsx"),
      "utf8",
    );
    expect(surfaceSrc).toContain("useBscWriteFlow(wallet, chainId)");
    expect(surfaceSrc).not.toContain("useBscWriteFlow(wallet)");

    const owner = getAddress("0x4444444444444444444444444444444444444444");
    const fakeRead = {
      request: async ({method}: {method: string}) => {
        if (method === "eth_getCode") return "0x";
        if (method === "eth_chainId") return "0x38";
        if (method === "eth_blockNumber") return "0x100";
        if (method === "eth_getBlockByNumber") return {number: "0x100", hash: `0x${"aa".repeat(32)}`};
        return "0x";
      },
      call: async () => ({data: "0x" as Hex}),
      getChainId: async () => 56,
      getTransactionReceipt: async () => null,
      getBlockNumber: async () => 256n,
      getBlock: async () => ({hash: `0x${"aa".repeat(32)}`}),
    };
    const fakeProvider = {
      request: async ({method}: {method: string}) => {
        if (method === "eth_chainId") return "0x38";
        if (method === "eth_accounts") return [owner];
        if (method === "eth_blockNumber") return "0x100";
        if (method === "eth_getBlockByNumber") return {number: "0x100", hash: `0x${"aa".repeat(32)}`};
        if (method === "eth_sendTransaction") return new Promise<Hex>(() => {});
        return "0x";
      },
    };
    function Harness({chainId}: {chainId: number}) {
      const flow = useBscWriteFlow(owner, chainId);
      return (
        <div>
          <span data-testid="bsc-chain">{chainId}</span>
          <span data-testid="bsc-busy">{String(flow.busy)}</span>
          <span data-testid="bsc-phase">{flow.status.phase}</span>
          <button
            type="button"
            onClick={() =>
              void flow.run({
                provider: fakeProvider,
                account: owner,
                call: {to: owner, data: "0x" as Hex, value: 0n},
                read: fakeRead as never,
                describeError: (e) => String(e),
              })
            }
          >
            GoBsc
          </button>
        </div>
      );
    }

    const user = userEvent.setup();
    const {rerender} = render(<Harness chainId={56} />);
    await user.click(screen.getByText("GoBsc"));
    await waitFor(() => expect(screen.getByTestId("bsc-phase").textContent).toBe("signing"));
    expect(screen.getByTestId("bsc-busy").textContent).toBe("true");

    // Switching chainId 56 -> 1 for the same owner MUST clear busy immediately
    rerender(<Harness chainId={1} />);
    await waitFor(() => {
      expect(screen.getByTestId("bsc-busy").textContent).toBe("false");
      expect(screen.getByTestId("bsc-phase").textContent).toBe("idle");
    });
  });

  it("CRV-FC3-08 [LOW, POC-FC3-08]: GetUsdfrCard uses 6 distinct createRetryableDynamic slots AND SolanaWalletProvider hanging disconnect never absorbs solana:devnet chain switch", async () => {
    // Part A: 6 distinct createRetryableDynamic instances & separate Buy/Mint reset callbacks
    const cardSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/app/GetUsdfrCard.tsx"), "utf8");
    expect(cardSrc.match(/createRetryableDynamic\(/g)?.length).toBe(6);
    expect(cardSrc).toContain("onRetry={resetBaseBuyTabPanel}");
    expect(cardSrc).toContain("onRetry={resetBaseMintTabPanel}");
    expect(cardSrc).toContain("onRetry={resetBscBuyTabPanel}");
    expect(cardSrc).toContain("onRetry={resetBscMintTabPanel}");
    expect(cardSrc).toContain("onRetry={resetSolanaBuyTabPanel}");
    expect(cardSrc).toContain("onRetry={resetSolanaMintTabPanel}");

    // Part B: Hanging extension disconnect() MUST NOT absorb a subsequent solana:devnet switch after reconnect
    const kp = Keypair.generate();
    const listeners = new Set<(ev: {accounts?: unknown[]; chains?: string[]}) => void>();
    const hangingDisconnect = new Promise<void>(() => {});
    const fakeStdWallet = {
      name: "PhantomFc4",
      version: "1.0.0",
      chains: ["solana:mainnet"],
      accounts: [{address: kp.publicKey.toBase58(), chains: ["solana:mainnet"]}],
      features: {
        "standard:connect": {
          connect: async () => ({accounts: [{address: kp.publicKey.toBase58(), chains: ["solana:mainnet"]}]}),
        },
        "standard:disconnect": {
          disconnect: () => hangingDisconnect,
        },
        "standard:events": {
          on: (_event: string, fn: (ev: {accounts?: unknown[]; chains?: string[]}) => void) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
        },
      },
    };

    function Probe() {
      const w = useSolanaWallet();
      return (
        <div>
          <span data-testid="fc4-wallets">{w.availableWallets.join(",")}</span>
          <span data-testid="fc4-addr">{w.walletPubkey ?? "none"}</span>
          <button type="button" onClick={() => void w.connect("PhantomFc4")}>Connect4</button>
          <button type="button" onClick={() => void w.disconnect()}>Disconnect4</button>
        </div>
      );
    }

    const user = userEvent.setup();
    render(
      <SolanaWalletProvider>
        <Probe />
      </SolanaWalletProvider>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
    let unreg: (() => void) | undefined;
    act(() => {
      window.dispatchEvent(
        new CustomEvent("wallet-standard:register-wallet", {
          detail: ({register}: {register: (...w: unknown[]) => () => void}) => {
            unreg = register(fakeStdWallet);
          },
        }),
      );
    });
    await waitFor(() => expect(screen.getByTestId("fc4-wallets").textContent).toContain("PhantomFc4"));
    await user.click(screen.getByText("Connect4"));
    await waitFor(() => expect(screen.getByTestId("fc4-addr").textContent).toBe(kp.publicKey.toBase58()));

    // Hanging disconnect, then immediate reconnect
    await user.click(screen.getByText("Disconnect4"));
    await waitFor(() => expect(screen.getByTestId("fc4-addr").textContent).toBe("none"));
    await user.click(screen.getByText("Connect4"));
    await waitFor(() => expect(screen.getByTestId("fc4-addr").textContent).toBe(kp.publicKey.toBase58()));

    // Switch extension to solana:devnet -> MUST immediately clear active session (addr === "none")!
    await act(async () => {
      for (const fn of listeners) {
        fn({
          chains: ["solana:devnet"],
          accounts: [{address: kp.publicKey.toBase58(), chains: ["solana:devnet"]}],
        });
      }
    });
    expect(screen.getByTestId("fc4-addr").textContent).toBe("none");
    unreg?.();
  });

  it("CRV-FC3-09 [MEDIUM, POC-FC3-09-UI]: useBaseWriteFlow suppresses stale onReverted after wallet scope invalidation", async () => {
    const ownerA = getAddress("0x7777777777777777777777777777777777777777");
    const ownerB = getAddress("0x8888888888888888888888888888888888888888");
    const txHash = (`0x${"ef".repeat(32)}`) as Hex;
    const blockHash = (`0x${"55".repeat(32)}`) as Hex;
    const onReverted = vi.fn();

    let resolveReceiptFetch!: (res: Response) => void;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as {method?: string};
      if (url.includes("/api/base/read")) {
        if (body.method === "eth_call") {
          return new Response(JSON.stringify({ok: true, result: "0x"}), {status: 200});
        }
        if (body.method === "eth_getTransactionReceipt") {
          return new Promise<Response>((resolve) => {
            resolveReceiptFetch = resolve;
          });
        }
        if (body.method === "eth_blockNumber") {
          return new Response(JSON.stringify({ok: true, result: "0x12"}), {status: 200});
        }
        if (body.method === "eth_getBlockByNumber") {
          return new Response(JSON.stringify({ok: true, result: {hash: blockHash}}), {status: 200});
        }
      }
      return new Response(JSON.stringify({ok: true, result: "0x"}), {status: 200});
    });

    const fakeProvider = {
      request: async ({method}: {method: string}) => {
        if (method === "eth_chainId") return "0x2105";
        if (method === "eth_accounts") return [ownerA];
        if (method === "eth_sendTransaction") return txHash;
        return "0x";
      },
    };

    function Harness({owner, chainId}: {owner: Address; chainId: number}) {
      const flow = useBaseWriteFlow(owner, chainId);
      return (
        <div>
          <span data-testid="fc4-base-phase">{flow.status.phase}</span>
          <button
            type="button"
            onClick={() =>
              void flow.run({
                label: "Approve",
                provider: fakeProvider,
                account: owner,
                call: {to: owner, data: "0x" as Hex, value: 0n},
                skipAlignmentCheck: true,
                onReverted,
              })
            }
          >
            RunBaseFc4
          </button>
        </div>
      );
    }

    const user = userEvent.setup();
    const {rerender} = render(<Harness owner={ownerA} chainId={8453} />);
    await user.click(screen.getByText("RunBaseFc4"));
    await waitFor(() => expect(screen.getByTestId("fc4-base-phase").textContent).toBe("pending"));

    // Switch wallet scope to ownerB BEFORE the reverted receipt resolves
    rerender(<Harness owner={ownerB} chainId={8453} />);
    expect(screen.getByTestId("fc4-base-phase").textContent).toBe("idle");

    await act(async () => {
      resolveReceiptFetch?.(
        new Response(
          JSON.stringify({ok: true, result: {transactionHash: txHash, blockNumber: "0x10", blockHash, status: "0x0"}}),
          {status: 200},
        ),
      );
      await new Promise((r) => setTimeout(r, 30));
    });
    // onReverted MUST NOT fire after wallet scope changed!
    expect(onReverted).not.toHaveBeenCalled();
  });

  // ── Round-5 Fix-Check #4 UI Remediation Regressions (CRV-FC4-04-UI, CRV-FC4-05-UI) ──────

  it("CRV-FC4-04-UI [MEDIUM, POC-FC4-04-UI]: BaseBuyTracker preserves pendingEthTxHash when Ethereum receipt status is missing/malformed/'0x01' or hash mismatches", async () => {
    const owner = getAddress("0x1111111111111111111111111111111111111111");
    const pendingHash = (`0x${"ee".repeat(32)}`) as Hex;
    const baseTxHash = (`0x${"bb".repeat(32)}`) as Hex;
    const record: BaseBuyJournalRecord = {
      txHash: baseTxHash,
      account: owner,
      route: "stake",
      composer: BASE_MAINNET_PIN.buyComposer,
      amountUsdc: "10000000",
      expectedBaseShares18: "9500000000000000000",
      returnNativeFeeWei: "1000000000000000",
      deadline: "1800000000",
      finality: "standard",
      createdAt: Date.now() - 30_000,
      pendingEthTxHash: pendingHash,
      pendingEthAction: "refundToBase",
    };
    saveBaseBuyRecord(record);
    const onRecordsChange = vi.fn();

    let statusFetched = false;
    let rpcReceiptFetched = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/rpc")) {
        rpcReceiptFetched = true;
        const rawBody = init?.body ? String(init.body) : input instanceof Request ? await input.clone().text() : "{}";
        const reqBody = JSON.parse(rawBody || "{}") as {id?: unknown};
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: reqBody.id ?? 1,
            result: {
              transactionHash: pendingHash,
              transactionIndex: "0x0",
              blockHash: `0x${"11".repeat(32)}`,
              blockNumber: "0x1950000",
              from: owner,
              to: BASE_MAINNET_PIN.buyComposer,
              cumulativeGasUsed: "0x5208",
              gasUsed: "0x5208",
              effectiveGasPrice: "0x3b9aca00",
              contractAddress: null,
              logs: [],
              logsBloom: `0x${"00".repeat(256)}`,
              status: "0x01",
              type: "0x2",
            },
          }),
          {status: 200, headers: {"content-type": "application/json"}},
        );
      }
      statusFetched = true;
      return new Response(
        JSON.stringify({
          ok: true,
          iris: {
            status: "pending_confirmations",
            message: null,
            attestation: null,
            ethereumExecuted: false,
          },
        }),
        {status: 200, headers: {"content-type": "application/json"}},
      );
    });

    render(
      <BaseBuyTracker
        owner={owner}
        records={loadBaseBuyRecords(owner)}
        allowedComposers={[BASE_MAINNET_PIN.buyComposer]}
        onRecordsChange={onRecordsChange}
      />,
    );

    await waitFor(() => {
      expect(statusFetched).toBe(true);
      expect(rpcReceiptFetched).toBe(true);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    // Inverted POC-FC4-04-UI: "0x01" (viem undefined status) MUST NOT be coerced to "reverted" or wipe pendingEthTxHash!
    const saved = loadBaseBuyRecords(owner).find((r) => r.txHash === baseTxHash)!;
    expect(saved.pendingEthTxHash).toBe(pendingHash);
    expect(saved.pendingEthAction).toBe("refundToBase");
    expect(onRecordsChange).not.toHaveBeenCalled();
  });

  it("CRV-FC4-05-UI [MEDIUM, POC-FC4-05-UI]: SolanaWalletProvider deduplicates change listeners on undefined unsub, preserves same-tick disconnect/connect order, and disconnects accounts-only solana:devnet switch during disconnect window", async () => {
    const solKp = Keypair.generate();
    const solPk = solKp.publicKey.toBase58();
    const solPkBytes = solKp.publicKey.toBytes();
    const changeListeners: Array<(props: {accounts?: unknown[]; chains?: string[]}) => void> = [];
    const callOrder: string[] = [];

    const multiClusterWallet = {
      name: "MultiClusterFC4Wallet",
      version: "1.0.0",
      chains: ["solana:mainnet", "solana:devnet"],
      accounts: [{address: solPk, chains: ["solana:mainnet"]}],
      features: {
        "standard:connect": {
          version: "1.0.0",
          connect: async () => {
            callOrder.push("connect");
            return {accounts: [{address: solPk, chains: ["solana:mainnet"]}]};
          },
        },
        "standard:disconnect": {
          version: "1.0.0",
          disconnect: () => {
            callOrder.push("disconnect");
            return new Promise<void>(() => {}); // hangs > 1500ms
          },
        },
        "standard:events": {
          version: "1.0.0",
          on: (ev: string, fn: (props: {accounts?: unknown[]; chains?: string[]}) => void) => {
            if (ev === "change") changeListeners.push(fn);
            return undefined;
          },
        },
      },
    };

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
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
    let unreg: (() => void) | undefined;
    act(() => {
      window.dispatchEvent(
        new CustomEvent("wallet-standard:register-wallet", {
          detail: ({register}: {register: (...w: unknown[]) => () => void}) => {
            unreg = register(multiClusterWallet);
          },
        }),
      );
    });
    await waitFor(() => {
      expect(ctx.availableWallets).toContain("MultiClusterFC4Wallet");
    });

    await act(async () => {
      await ctx.connect("MultiClusterFC4Wallet");
    });
    expect(ctx.connected).toBe(true);
    expect(ctx.walletPubkey).toBe(solPk);
    // Inverted Part B: eventsFeat.on returning undefined MUST register only 1 "change" listener (never 3!)
    expect(changeListeners.length).toBe(1);

    // Inverted Part C: same-tick disconnect() -> connect() MUST call target.disconnect() BEFORE connect()!
    act(() => {
      void ctx.disconnect();
    });
    await act(async () => {
      await ctx.connect("MultiClusterFC4Wallet");
    });
    expect(ctx.connected).toBe(true);
    expect(callOrder.slice(0, 3)).toEqual(["connect", "disconnect", "connect"]);
    expect(changeListeners.length).toBe(1);

    // Inverted Part A: within the 1,500ms pendingDisconnectCount window, an accounts-only solana:devnet
    // switch MUST trigger offMainnet and immediately disconnect the session!
    act(() => {
      changeListeners[0]!({
        accounts: [{address: solPk, publicKey: solPkBytes, chains: ["solana:devnet"]}],
      });
    });
    expect(ctx.connected).toBe(false);
    expect(ctx.walletPubkey).toBeNull();
    expect(ctx.error).toMatch(/Mainnet/i);

    unreg?.();
  });

  // ── Round-6 Fix-Check #5 UI Remediation Regressions (CRV-FC5-08A/B/C-UI) ────────────────

  it("CRV-FC5-08A/B/C-UI [MEDIUM, POC-FC5-08A/B/C-UI]: SolanaWalletProvider rejects off-mainnet connect() without stale fallback, detects wallet.accounts-only devnet switches, rolls back changeSubscribed on throw, and clears UI when detach throws", async () => {
    // Part A: connect() returning explicitly devnet res.accounts MUST reject and NOT fall back to stale wallet.accounts
    const devnetPk = Keypair.generate().publicKey.toBase58();
    const staleMainnetPk = Keypair.generate().publicKey.toBase58();
    const walletA = {
      name: "FC5InvertedA",
      version: "1.0.0",
      chains: ["solana:mainnet", "solana:devnet"],
      accounts: [{address: staleMainnetPk, chains: ["solana:mainnet"]}],
      features: {
        "standard:connect": {
          version: "1.0.0",
          connect: vi.fn(async () => ({accounts: [{address: devnetPk, chains: ["solana:devnet"]}]})),
        },
        "standard:disconnect": {version: "1.0.0", disconnect: vi.fn(async () => undefined)},
        "standard:events": {version: "1.0.0", on: vi.fn(() => () => undefined)},
      },
    };

    // Part B: change({chains}) WITHOUT props.accounts when wallet.accounts mutated to devnet MUST disconnect
    const pkB = Keypair.generate().publicKey.toBase58();
    let emitChangeB: ((p: {chains?: readonly string[]}) => void) | null = null;
    const walletB = {
      name: "FC5InvertedB",
      version: "1.0.0",
      chains: ["solana:mainnet", "solana:devnet"],
      accounts: [{address: pkB, chains: ["solana:mainnet"]}],
      features: {
        "standard:connect": {
          version: "1.0.0",
          connect: vi.fn(async () => ({accounts: [{address: pkB, chains: ["solana:mainnet"]}]})),
        },
        "standard:disconnect": {version: "1.0.0", disconnect: vi.fn(async () => undefined)},
        "standard:events": {
          version: "1.0.0",
          on: (_ev: string, fn: (p: {chains?: readonly string[]}) => void) => {
            emitChangeB = fn;
            return () => {
              throw new Error("throwing unsubscribe must not leave UI stuck connected");
            };
          },
        },
      },
    };

    // Part C: throwing eventsFeat.on MUST roll back changeSubscribed=false so reconnect subscribes cleanly
    const pkC = Keypair.generate().publicKey.toBase58();
    let onCallsC = 0;
    const walletC = {
      name: "FC5InvertedC",
      version: "1.0.0",
      chains: ["solana:mainnet"],
      accounts: [{address: pkC, chains: ["solana:mainnet"]}],
      features: {
        "standard:connect": {
          version: "1.0.0",
          connect: vi.fn(async () => ({accounts: [{address: pkC, chains: ["solana:mainnet"]}]})),
        },
        "standard:disconnect": {version: "1.0.0", disconnect: vi.fn(async () => undefined)},
        "standard:events": {
          version: "1.0.0",
          on: vi.fn(() => {
            onCallsC += 1;
            if (onCallsC === 1) throw new Error("transient extension bridge error");
            return () => undefined;
          }),
        },
      },
    };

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
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
    let unreg: (() => void) | undefined;
    act(() => {
      window.dispatchEvent(
        new CustomEvent("wallet-standard:register-wallet", {
          detail: ({register}: {register: (...w: unknown[]) => () => void}) => {
            unreg = register(walletA, walletB, walletC);
          },
        }),
      );
    });
    await waitFor(() => {
      expect(ctx.availableWallets).toContain("FC5InvertedA");
      expect(ctx.availableWallets).toContain("FC5InvertedB");
      expect(ctx.availableWallets).toContain("FC5InvertedC");
    });

    // Inverted POC-FC5-08A-UI
    await act(async () => {
      await ctx.connect("FC5InvertedA");
    });
    expect(ctx.connected).toBe(false);
    expect(ctx.walletPubkey).toBeNull();
    expect(ctx.error).toMatch(/Mainnet/i);

    // Inverted POC-FC5-08B-UI (+ throwing changeUnsub must NOT keep UI stuck connected!)
    await act(async () => {
      await ctx.connect("FC5InvertedB");
    });
    expect(ctx.connected).toBe(true);
    expect(ctx.walletPubkey).toBe(pkB);
    walletB.accounts = [{address: pkB, chains: ["solana:devnet"]}];
    act(() => {
      emitChangeB?.({chains: ["solana:mainnet", "solana:devnet"]});
    });
    expect(ctx.connected).toBe(false);
    expect(ctx.walletPubkey).toBeNull();
    expect(ctx.error).toMatch(/Mainnet/i);

    // Inverted POC-FC5-08C-UI
    await act(async () => {
      await ctx.connect("FC5InvertedC");
    });
    expect(onCallsC).toBe(1);
    expect(ctx.connected).toBe(false);
    await act(async () => {
      await ctx.connect("FC5InvertedC");
    });
    expect(onCallsC).toBe(2);
    expect(ctx.connected).toBe(true);
    expect(ctx.walletPubkey).toBe(pkC);
    await act(async () => {
      await ctx.disconnect();
    });
    expect(ctx.connected).toBe(false);

    unreg?.();
  });

  it("CRV-FC6-06 [MEDIUM, inverted POC-FC6-08a/b/c]: SolanaWalletProvider rolls back listeners on Wallet Standard & legacy throw, rejects explicit empty accounts=[], and reconciles Mainnet switches on change({})", async () => {
    const aliceSol = Keypair.generate().publicKey.toBase58();
    const bobSol = Keypair.generate().publicKey.toBase58();
    let onCallsA = 0;
    const unsubSpyA = vi.fn();
    let emitChangeC: ((props: {accounts?: unknown[]; chains?: string[]}) => void) | null = null;
    let connectReturnsEmpty = true;

    const stdWalletA = {
      name: "FC6StdA",
      chains: ["solana:mainnet"],
      accounts: [{address: aliceSol, chains: ["solana:mainnet"]}],
      features: {
        "standard:connect": {
          connect: vi.fn(async () => ({accounts: [{address: aliceSol, chains: ["solana:mainnet"]}]})),
        },
        "standard:disconnect": {disconnect: vi.fn(async () => undefined)},
        "standard:events": {
          on: vi.fn(() => {
            onCallsA += 1;
            if (onCallsA === 1) throw new Error("transient extension event failure");
            return unsubSpyA;
          }),
        },
      },
    };
    const stdWalletC = {
      name: "FC6StdC",
      chains: ["solana:mainnet"],
      accounts: [{address: aliceSol, chains: ["solana:mainnet"]}],
      features: {
        "standard:connect": {
          connect: vi.fn(async () =>
            connectReturnsEmpty
              ? {accounts: []}
              : {accounts: [{address: aliceSol, chains: ["solana:mainnet"]}]},
          ),
        },
        "standard:disconnect": {disconnect: vi.fn(async () => undefined)},
        "standard:events": {
          on: vi.fn((_ev: string, cb: (props: {accounts?: unknown[]; chains?: string[]}) => void) => {
            emitChangeC = cb;
            return () => undefined;
          }),
        },
      },
    };

    const legacyListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const legacyOff = vi.fn();
    (window as unknown as {phantom?: unknown}).phantom = {
      solana: {
        isPhantom: true,
        publicKey: {toBase58: () => aliceSol},
        connect: vi.fn(async () => ({publicKey: {toBase58: () => aliceSol}})),
        disconnect: vi.fn(async () => undefined),
        on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
          if (event === "disconnect") throw new Error("disconnect listener unsupported");
          const arr = legacyListeners.get(event) ?? [];
          arr.push(fn);
          legacyListeners.set(event, arr);
        }),
        off: legacyOff,
      },
    };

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
    const unregHolder: {fn: (() => void) | null} = {fn: null};
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
      window.dispatchEvent(
        new CustomEvent("wallet-standard:register-wallet", {
          detail: (api: {register: (...wallets: unknown[]) => () => void}) => {
            unregHolder.fn = api.register(stdWalletA, stdWalletC);
          },
        }),
      );
    });

    // Inverted POC-FC6-08a: throwing eventsFeat.on("change") rolls back eventListeners so subsequent disconnect calls unsubSpyA()!
    await act(async () => {
      await ctx.connect("FC6StdA");
    });
    expect(ctx.connected).toBe(false);
    expect(ctx.error).toMatch(/transient extension event failure/);
    await act(async () => {
      await ctx.connect("FC6StdA");
    });
    expect(ctx.connected).toBe(true);
    expect(ctx.walletPubkey).toBe(aliceSol);
    await act(async () => {
      await ctx.disconnect();
    });
    expect(ctx.connected).toBe(false);
    expect(unsubSpyA).toHaveBeenCalledTimes(1);

    // Inverted POC-FC6-08b: legacy provider throwing in on("disconnect") detaches accountChanged and NEVER allows ghost connection!
    await act(async () => {
      await ctx.connect("Phantom");
    });
    expect(ctx.connected).toBe(false);
    expect(ctx.providerName).toBeNull();
    expect(ctx.error).toMatch(/disconnect listener unsupported/);
    expect(legacyOff).toHaveBeenCalled();
    act(() => {
      for (const fn of legacyListeners.get("accountChanged") ?? []) fn({toBase58: () => bobSol});
    });
    expect(ctx.connected).toBe(false);
    expect(ctx.walletPubkey).toBeNull();
    expect(ctx.providerName).toBeNull();

    // Inverted POC-FC6-08c (part 1): explicit empty connect() accounts:[] MUST NOT fall back to stale wallet.accounts!
    await act(async () => {
      await ctx.connect("FC6StdC");
    });
    expect(ctx.connected).toBe(false);
    expect(ctx.walletPubkey).toBeNull();
    expect(ctx.error).toMatch(/did not grant access/i);

    // Inverted POC-FC6-08c (part 2): connect succeeds, then change({chains:["solana:mainnet"]}) omitting props.accounts reconciles live wallet.accounts -> updates to bobSol!
    connectReturnsEmpty = false;
    await act(async () => {
      await ctx.connect("FC6StdC");
    });
    expect(ctx.connected).toBe(true);
    expect(ctx.walletPubkey).toBe(aliceSol);
    stdWalletC.accounts = [{address: bobSol, chains: ["solana:mainnet"]}];
    act(() => {
      emitChangeC?.({chains: ["solana:mainnet"]});
    });
    expect(ctx.connected).toBe(true);
    expect(ctx.walletPubkey).toBe(bobSol);

    unregHolder.fn?.();
  });

  it("CRV-FC6-05 [MEDIUM, inverted POC-FC6-09]: BaseBuyPanel venueScope invalidation during in-flight simulation blocks wallet eth_sendTransaction completely", async () => {
    const prevChain = process.env.NEXT_PUBLIC_CHAIN_ID;
    const prevBaseBuy = process.env.NEXT_PUBLIC_BASE_BUY;
    const prevBaseMint = process.env.NEXT_PUBLIC_BASE_PRIMARY_MINT;
    try {
      process.env.NEXT_PUBLIC_CHAIN_ID = "1";
      process.env.NEXT_PUBLIC_BASE_BUY = "true";
      process.env.NEXT_PUBLIC_BASE_PRIMARY_MINT = "true";

      const ALICE = getAddress("0x1111111111111111111111111111111111111111");
      const blockHash = `0x${"11".repeat(32)}` as Hex;
      const sendTxSpy = vi.fn(async () => `0x${"de".repeat(32)}` as Hex);
      const baseProvider = {
        request: vi.fn(async ({method}: {method: string}) => {
          if (method === "eth_chainId") return "0x2105";
          if (method === "eth_accounts") return [ALICE];
          if (method === "eth_blockNumber") return "0x1c9c380";
          if (method === "eth_getBlockByNumber") return {number: "0x1c9c380", hash: blockHash};
          if (method === "eth_sendTransaction") return sendTxSpy();
          return "0x";
        }),
      };
      wagmiHarness.address = ALICE;
      wagmiHarness.chainId = 8453;
      wagmiHarness.connector = {getProvider: async () => baseProvider};

      const bindings = {
        adapter: BASE_MAINNET_PIN.adapter,
        oft: BASE_MAINNET_PIN.oft,
        buyComposer: BASE_MAINNET_PIN.buyComposer,
        depositComposer: BASE_MAINNET_PIN.depositComposer,
        curvePool: BASE_MAINNET_PIN.curvePool,
        curveAdapter: BASE_MAINNET_PIN.curveAdapter,
        usdcIndex: 0,
        susdfrIndex: 1,
        stakeRouteId: BASE_MAINNET_PIN.stakeRouteId,
        ethereumStartBlock: BASE_MAINNET_PIN.ethereumStartBlock,
        baseStartBlock: BASE_MAINNET_PIN.baseStartBlock,
        codeHashes: BASE_MAINNET_PIN.codeHashes,
      };
      const nowSec = Math.floor(Date.now() / 1000);
      const createdAt = Date.now();
      const amountIn = 100_000_000n;
      const expectedOut = 95n * 10n ** 18n;
      const slippageBps = 50n;
      const minOut = (expectedOut * (10_000n - slippageBps)) / 10_000n;
      const oracleRate18 = 1_050_000_000_000_000_000n;
      const poolInBalance = 500_000_000_000n;
      const poolOutBalance = 500_000n * 10n ** 18n;
      const fairUsd18 = normalizeTo18(amountIn, 6);
      const actualUsd18 = sharesToUsd18(expectedOut, oracleRate18);
      const poolOutLiquidityUsd18 = sharesToUsd18(poolOutBalance, oracleRate18);
      const priceImpactBps = computePriceImpactBps(actualUsd18, fairUsd18);
      const depthUtilizationBps = computeDepthUtilizationBps(expectedOut, poolOutBalance);
      const curveCalldata = buildCurveSwapCalldata({
        pool: BASE_MAINNET_PIN.curvePool,
        i: 0,
        j: 1,
        dx: amountIn,
        minDy: minOut,
        receiver: ALICE,
      }).data;
      const curveQuoteWire = {
        version: 1,
        chainId: 8453,
        direction: "buy",
        account: ALICE,
        pool: BASE_MAINNET_PIN.curvePool,
        adapter: BASE_MAINNET_PIN.curveAdapter,
        tokenIn: BASE_BRIDGE.baseUsdc,
        tokenOut: BASE_MAINNET_PIN.oft,
        tokenInDecimals: 6,
        tokenOutDecimals: 18,
        tokenInSymbol: "USDC",
        tokenOutSymbol: "sUSDfr",
        i: 0,
        j: 1,
        amountIn: amountIn.toString(),
        expectedOut: expectedOut.toString(),
        minOut: minOut.toString(),
        slippageBps: slippageBps.toString(),
        oracleRate18: oracleRate18.toString(),
        poolInBalance: poolInBalance.toString(),
        poolOutBalance: poolOutBalance.toString(),
        poolOutLiquidityUsd18: poolOutLiquidityUsd18.toString(),
        poolFeeBps: 4,
        priceImpactBps,
        depthUtilizationBps,
        calldata: curveCalldata,
        block: {number: String(BigInt(BASE_MAINNET_PIN.baseStartBlock) + 100n), timestamp: String(nowSec), hash: `0x${"ab".repeat(32)}`},
        createdAt,
        expiresAt: createdAt + CURVE_QUOTE_LIFETIME_MS,
      };
      const ranking = rankSmartRoutes([
        {
          venue: "curve",
          label: "Base Curve Pool",
          speed: "instant",
          speedLabel: "~2 sec",
          available: true,
          expectedOut,
          minOut,
          outputDecimals: 18,
          outputSymbol: "sUSDfr",
          grossOutUsd18: actualUsd18,
          nativeFeeWei: 0n,
          nativeSymbol: "ETH",
          feeUsd18: 0n,
          netOutUsd18: actualUsd18,
          priceImpactBps,
          poolLiquidityUsd18: poolOutLiquidityUsd18,
          depthUtilizationBps,
        },
      ], "buy");
      const rankingWire = JSON.parse(JSON.stringify(ranking, (_, v) => (typeof v === "bigint" ? v.toString() : v)));

      let curveEnabledServer = true;
      let resolveCurveSim: ((res: Response) => void) | null = null;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === "/api/base/buy") {
          return new Response(
            JSON.stringify({ok: true, bindings, primaryMintEnabled: true, curveEnabled: curveEnabledServer}),
            {status: 200},
          );
        }
        if (url === "/api/base/buy/quote") {
          return new Response(JSON.stringify({ok: true, ranking: rankingWire, quotes: {curve: curveQuoteWire}}), {status: 200});
        }
        if (url === "/api/base/read") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {method?: string; params?: Array<{to?: string; data?: string}>};
          if (body.method === "eth_chainId") return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "0x2105"}), {status: 200});
          if (body.method === "eth_blockNumber") return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "0x1c9c380"}), {status: 200});
          if (body.method === "eth_getBlockByNumber") {
            return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: {number: "0x1c9c380", hash: blockHash}}), {status: 200});
          }
          if (body.method === "eth_getBalance") {
            return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: `0x${(10n ** 17n).toString(16)}`}), {status: 200});
          }
          if (body.method === "eth_call") {
            const txObj = body.params?.[0];
            if (txObj?.to?.toLowerCase() === BASE_MAINNET_PIN.curvePool.toLowerCase()) {
              return new Promise<Response>((resolve) => {
                resolveCurveSim = resolve;
              });
            }
            // USDC balanceOf / allowance -> 500 USDC (already approved)
            return new Response(
              JSON.stringify({jsonrpc: "2.0", id: 1, result: `0x${(500_000_000n).toString(16).padStart(64, "0")}`}),
              {status: 200},
            );
          }
        }
        return new Response(JSON.stringify({ok: false, message: "unexpected"}), {status: 503});
      });

      const {rerender} = render(<BaseBuyPanel active />);
      const inputEl = await screen.findByLabelText(/USDC amount on Base/i);
      fireEvent.change(inputEl, {target: {value: "100"}});
      fireEvent.click(screen.getByRole("button", {name: /Compare best route/i}));
      const submitBtn = await screen.findByRole("button", {name: /Swap on Base Curve/i});

      // Trigger execution -> pauses inside Curve eth_call simulation.
      fireEvent.click(submitBtn);
      await waitFor(() => expect(resolveCurveSim).not.toBeNull());

      // Disable Curve mid-simulation -> flips venueScope!
      curveEnabledServer = false;
      rerender(<BaseBuyPanel active={false} />);
      rerender(<BaseBuyPanel active />);
      await waitFor(() => expect(screen.queryByRole("button", {name: /Swap on Base Curve/i})).not.toBeInTheDocument());

      // Now resolve the paused Curve simulation -> eth_sendTransaction MUST NOT be called!
      await act(async () => {
        resolveCurveSim!(
          new Response(
            JSON.stringify({jsonrpc: "2.0", id: 1, result: `0x${(95n * 10n ** 18n).toString(16).padStart(64, "0")}`}),
            {status: 200},
          ),
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(sendTxSpy).not.toHaveBeenCalled();

      // Verify BaseRedeemPanel also gates every flow.run call with assertCurrentSubmission & venueScope
      const baseRedeemSrc = fs.readFileSync(
        path.resolve(process.cwd(), "src/components/app/BaseRedeemPanel.tsx"),
        "utf8",
      );
      expect(baseRedeemSrc).toContain("useBaseWriteFlow(owner, chainId, venueScope)");
      expect(baseRedeemSrc.split("assertCurrentSubmission").length - 1).toBeGreaterThanOrEqual(4);
    } finally {
      if (prevChain === undefined) delete process.env.NEXT_PUBLIC_CHAIN_ID;
      else process.env.NEXT_PUBLIC_CHAIN_ID = prevChain;
      if (prevBaseBuy === undefined) delete process.env.NEXT_PUBLIC_BASE_BUY;
      else process.env.NEXT_PUBLIC_BASE_BUY = prevBaseBuy;
      if (prevBaseMint === undefined) delete process.env.NEXT_PUBLIC_BASE_PRIMARY_MINT;
      else process.env.NEXT_PUBLIC_BASE_PRIMARY_MINT = prevBaseMint;
    }
  });

  it("CRV-FC7-05 & CRV-FC7-06 [MEDIUM, inverted POC-FC7-09 & POC-FC7-12]: SolanaWalletProvider burns generation token on failed listener attach without off/removeListener, falls back from throwing off to removeListener, and re-emits empty-accounts change after pending disconnect settles", async () => {
    const win = window as unknown as Record<string, unknown>;
    const alice = Keypair.generate().publicKey.toBase58();
    const bob = Keypair.generate().publicKey.toBase58();

    function Harness() {
      const w = useSolanaWallet();
      return (
        <div>
          <span data-testid="fc7-pk">{w.walletPubkey ?? "none"}</span>
          <span data-testid="fc7-err">{w.error ?? "ok"}</span>
          <button type="button" onClick={() => void w.connect("Phantom")}>connect-phantom</button>
          <button type="button" onClick={() => void w.connect("StdWallet")}>connect-std</button>
          <button type="button" onClick={() => void w.disconnect()}>disconnect</button>
        </div>
      );
    }

    // 1. POC-FC7-09 (CRV-FC7-05): Legacy provider WITHOUT `off` or `removeListener` throws on
    // `on("disconnect")` during attempt 1 (after registering `accountChanged`). Attempt 2 succeeds
    // with a fresh monotonic generation so firing the leaked attempt-1 handler MUST NOT tear down session 2.
    resetSolanaWalletStore();
    const savedPhantom = win.phantom;
    const savedSolana = win.solana;
    try {
      const leakedHandlers: Array<(arg?: unknown) => void> = [];
      let disconnectCalls = 0;
      const legacyProvider = {
        isPhantom: true,
        publicKey: {toBase58: () => alice},
        connect: vi.fn(async () => ({publicKey: {toBase58: () => alice}})),
        disconnect: vi.fn(async () => undefined),
        on: vi.fn((ev: string, fn: (arg?: unknown) => void) => {
          if (ev === "accountChanged") leakedHandlers.push(fn);
          if (ev === "disconnect") {
            disconnectCalls += 1;
            if (disconnectCalls === 1) throw new Error("disconnect listener unsupported on first call");
          }
        }),
        // Intentionally NO `off` and NO `removeListener`!
      };
      win.phantom = {solana: legacyProvider};
      win.solana = undefined;

      const view1 = render(
        <SolanaWalletProvider>
          <Harness />
        </SolanaWalletProvider>,
      );
      await userEvent.click(view1.getByText("connect-phantom"));
      await waitFor(() => expect(view1.getByTestId("fc7-err").textContent).toMatch(/unsupported/i));
      expect(view1.getByTestId("fc7-pk").textContent).toBe("none");
      expect(leakedHandlers).toHaveLength(1);

      // Attempt 2 succeeds!
      await userEvent.click(view1.getByText("connect-phantom"));
      await waitFor(() => expect(view1.getByTestId("fc7-pk").textContent).toBe(alice));
      expect(leakedHandlers).toHaveLength(2);

      // Fire the leaked attempt-1 `accountChanged(null)` handler — MUST be inert!
      act(() => {
        leakedHandlers[0]!(null);
      });
      expect(view1.getByTestId("fc7-pk").textContent).toBe(alice);

      // Live attempt-2 `accountChanged(bob)` still works cleanly!
      act(() => {
        leakedHandlers[1]!({toBase58: () => bob});
      });
      expect(view1.getByTestId("fc7-pk").textContent).toBe(bob);

      // Also verify `off` throwing falls back to `removeListener` during rollback!
      const removeListenerSpy = vi.fn();
      let offThrowsCalls = 0;
      const fallbackProvider = {
        isPhantom: true,
        publicKey: {toBase58: () => alice},
        connect: vi.fn(async () => ({publicKey: {toBase58: () => alice}})),
        disconnect: vi.fn(async () => undefined),
        on: vi.fn((ev: string) => {
          if (ev === "offMainnet") throw new Error("offMainnet failed");
        }),
        off: vi.fn(() => {
          offThrowsCalls += 1;
          throw new Error("off broken");
        }),
        removeListener: removeListenerSpy,
      };
      await userEvent.click(view1.getByText("disconnect"));
      win.phantom = {solana: fallbackProvider};
      await userEvent.click(view1.getByText("connect-phantom"));
      await waitFor(() => expect(view1.getByTestId("fc7-err").textContent).toMatch(/offMainnet failed/i));
      expect(offThrowsCalls).toBeGreaterThanOrEqual(3);
      expect(removeListenerSpy).toHaveBeenCalledTimes(3);
      view1.unmount();
    } finally {
      win.phantom = savedPhantom;
      win.solana = savedSolana;
      resetSolanaWalletStore();
    }

    // 2. POC-FC7-12 (CRV-FC7-06): Wallet Standard `change({chains: ["solana:mainnet"]})` with empty
    // `wallet.accounts = []` suppressed during a prior hanging disconnect MUST still disconnect the
    // UI when a subsequent `change({chains: ["solana:mainnet"]})` fires after disconnect settles.
    const savedPhantom2 = win.phantom;
    const savedSolana2 = win.solana;
    try {
      win.phantom = undefined;
      win.solana = undefined;
      let resolvePendingDisconnect: (() => void) | null = null;
      let changeCb: ((props: {chains?: string[]; accounts?: Array<{address: string; chains: string[]}>}) => void) | null = null;
      const stdWallet = {
        name: "StdWallet",
        chains: ["solana:mainnet"],
        accounts: [{address: alice, chains: ["solana:mainnet"]}] as Array<{address: string; chains: string[]}>,
        features: {
          "standard:connect": {
            connect: vi.fn(async () => ({accounts: stdWallet.accounts})),
          },
          "standard:disconnect": {
            disconnect: vi.fn(
              () =>
                new Promise<void>((resolve) => {
                  resolvePendingDisconnect = resolve;
                }),
            ),
          },
          "standard:events": {
            on: vi.fn((ev: string, cb: (props: {chains?: string[]; accounts?: Array<{address: string; chains: string[]}>}) => void) => {
              if (ev === "change") changeCb = cb;
              return () => undefined;
            }),
          },
        },
      };
      // Register via Wallet Standard `wallet-standard:register-wallet` event.
      const view2 = render(
        <SolanaWalletProvider>
          <Harness />
        </SolanaWalletProvider>,
      );
      act(() => {
        window.dispatchEvent(
          new CustomEvent("wallet-standard:register-wallet", {
            detail: (api: {register: (w: unknown) => void}) => api.register(stdWallet),
          }),
        );
      });

      // Connect session 1 -> trigger hanging disconnect -> reconnect session 2 while disconnect is still pending.
      await userEvent.click(view2.getByText("connect-std"));
      await waitFor(() => expect(view2.getByTestId("fc7-pk").textContent).toBe(alice));
      await userEvent.click(view2.getByText("disconnect"));
      await waitFor(() => expect(view2.getByTestId("fc7-pk").textContent).toBe("none"));
      await userEvent.click(view2.getByText("connect-std"));
      await waitFor(() => expect(view2.getByTestId("fc7-pk").textContent).toBe(alice));

      // Sanity: metadata-only change while account [alice] is still active keeps alice connected.
      act(() => {
        changeCb!({chains: ["solana:mainnet"]});
      });
      expect(view2.getByTestId("fc7-pk").textContent).toBe(alice);

      // Step 2: While prior disconnect is STILL pending, wallet revokes accounts -> [] and fires metadata-only change.
      stdWallet.accounts = [];
      act(() => {
        changeCb!({chains: ["solana:mainnet"]});
      });
      // Suppressed during pending prior disconnect.
      expect(view2.getByTestId("fc7-pk").textContent).toBe(alice);

      // Step 3: Prior disconnect settles!
      await act(async () => {
        resolvePendingDisconnect!();
        await Promise.resolve();
      });

      // Step 4: CRV-FC8-07 (POC-FC8-07 inverted): Even WITHOUT any second `change` event,
      // `releasePending()` reconciles live `target.publicKey === null` and disconnects immediately!
      await waitFor(() => expect(view2.getByTestId("fc7-pk").textContent).toBe("none"));
      // And any subsequent metadata-only `change({chains: ["solana:mainnet"]})` keeps it cleanly disconnected.
      act(() => {
        changeCb!({chains: ["solana:mainnet"]});
      });
      expect(view2.getByTestId("fc7-pk").textContent).toBe("none");
      view2.unmount();
    } finally {
      win.phantom = savedPhantom2;
      win.solana = savedSolana2;
      resetSolanaWalletStore();
    }
  });

  it("CRV-FC8-07 [MEDIUM, inverted POC-FC8-07]: Wallet Standard single final change({accounts: []}) during pending disconnect reconciles automatically when disconnect() settles without requiring a second change event", async () => {
    const win = window as unknown as Record<string, unknown>;
    const savedPhantom = win.phantom;
    const savedSolana = win.solana;
    const pk1 = Keypair.generate().publicKey;
    const pk1Str = pk1.toBase58();
    const pk1Bytes = pk1.toBytes();
    let emitChange: ((props: {accounts?: unknown[]; chains?: string[]}) => void) | null = null;
    let resolveDisconnect!: () => void;
    let unreg: (() => void) | undefined;

    try {
      win.phantom = undefined;
      win.solana = undefined;
      resetSolanaWalletStore();
      const wsWallet = {
        name: "SingleEventClearWalletFC8",
        version: "1.0.0",
        chains: ["solana:mainnet"],
        accounts: [
          {address: pk1Str, publicKey: pk1Bytes, chains: ["solana:mainnet"], features: ["solana:signAndSendTransaction"]},
        ] as unknown[],
        features: {
          "standard:connect": {
            version: "1.0.0",
            connect: vi.fn(async () => ({accounts: wsWallet.accounts})),
          },
          "standard:disconnect": {
            version: "1.0.0",
            disconnect: vi.fn(
              () =>
                new Promise<void>((r) => {
                  resolveDisconnect = r;
                }),
            ),
          },
          "standard:events": {
            version: "1.0.0",
            on: vi.fn((ev: string, fn: (props: {accounts?: unknown[]; chains?: string[]}) => void) => {
              if (ev === "change") emitChange = fn;
              return () => {};
            }),
          },
          "solana:signAndSendTransaction": {version: "1.0.0", signAndSendTransaction: vi.fn()},
        },
      };

      let ctx!: ReturnType<typeof useSolanaWallet>;
      function Harness() {
        ctx = useSolanaWallet();
        return null;
      }
      const view = render(
        <SolanaWalletProvider>
          <Harness />
        </SolanaWalletProvider>,
      );
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
      act(() => {
        window.dispatchEvent(
          new CustomEvent("wallet-standard:register-wallet", {
            detail: ({register}: {register: (...w: unknown[]) => () => void}) => {
              unreg = register(wsWallet);
            },
          }),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });

      // Connect -> start hanging disconnect -> immediately reconnect
      await act(async () => {
        await ctx.connect("SingleEventClearWalletFC8");
      });
      act(() => {
        void ctx.disconnect();
      });
      await act(async () => {
        await ctx.connect("SingleEventClearWalletFC8");
      });
      expect(ctx.connected).toBe(true);
      expect(ctx.walletPubkey).toBe(pk1Str);

      // Wallet revokes accounts=[] and emits its SINGLE final change({accounts: []}) while prior disconnect is pending
      act(() => {
        wsWallet.accounts = [];
        emitChange?.({accounts: []});
      });

      // Prior disconnect settles -> releasePending() reconciles target.publicKey === null -> UI disconnects immediately!
      await act(async () => {
        resolveDisconnect();
        await new Promise((r) => setTimeout(r, 25));
      });
      expect(ctx.connected).toBe(false);
      expect(ctx.walletPubkey).toBeNull();
      view.unmount();
    } finally {
      unreg?.();
      win.phantom = savedPhantom;
      win.solana = savedSolana;
      resetSolanaWalletStore();
    }
  });

  it("CRV-FC9-02 [MEDIUM, inverted POC-FC9-02]: releasePending() preserves live Session 2 on wallet.accounts=[] Wallet Standard & legacy provider.publicKey===null (no CRV-FC2-10 regression), catches legacy publicKey=undefined clears, and guards throwing publicKey getters", async () => {
    const win = window as unknown as Record<string, unknown>;
    const savedPhantom = win.phantom;
    const savedSolana = win.solana;
    const pk1 = Keypair.generate().publicKey;
    const pk1Str = pk1.toBase58();

    try {
      // Vector A2: Legacy provider returns {publicKey: pk1} from connect() while provider.publicKey stays null -> live Session 2 MUST stay connected!
      {
        win.phantom = undefined;
        win.solana = undefined;
        resetSolanaWalletStore();
        let resolveDisconnect1!: () => void;
        const listeners = new Map<string, Set<(...a: unknown[]) => void>>();
        const legacyNullProvider = {
          publicKey: null as PublicKey | null,
          connect: vi.fn(async () => ({publicKey: pk1})),
          disconnect: vi.fn(
            () =>
              new Promise<void>((res) => {
                resolveDisconnect1 = res;
              }),
          ),
          on(ev: string, fn: (...a: unknown[]) => void) {
            if (!listeners.has(ev)) listeners.set(ev, new Set());
            listeners.get(ev)!.add(fn);
          },
          off(ev: string, fn: (...a: unknown[]) => void) {
            listeners.get(ev)?.delete(fn);
          },
        };
        win.phantom = {solana: legacyNullProvider};
        let ctx!: ReturnType<typeof useSolanaWallet>;
        function Probe() {
          ctx = useSolanaWallet();
          return null;
        }
        const view = render(
          <SolanaWalletProvider>
            <Probe />
          </SolanaWalletProvider>,
        );
        await act(async () => {
          await new Promise((r) => setTimeout(r, 15));
        });
        await act(async () => {
          await ctx.connect("Phantom");
        });
        expect(ctx.walletPubkey).toBe(pk1Str);
        let discPromise!: Promise<void>;
        act(() => {
          discPromise = ctx.disconnect();
        });
        await act(async () => {
          await ctx.connect("Phantom");
        });
        expect(ctx.walletPubkey).toBe(pk1Str);
        await act(async () => {
          resolveDisconnect1();
          await discPromise;
          await new Promise((r) => setTimeout(r, 20));
        });
        expect(ctx.walletPubkey).toBe(pk1Str);
        expect(ctx.connected).toBe(true);
        view.unmount();
        resetSolanaWalletStore();
      }

      // Vector A1: Wallet Standard with wallet.accounts = [] ALWAYS -> delayed change({accounts: []}) from Disconnect 1 MUST NOT tear down live Session 2!
      {
        win.phantom = undefined;
        win.solana = undefined;
        resetSolanaWalletStore();
        let resolveDisconnect1!: () => void;
        let emitChange: ((props: {accounts?: unknown[]}) => void) | undefined;
        const wsWallet = {
          name: "AccountsEmptyWalletFC9",
          version: "1.0.0",
          chains: ["solana:mainnet"],
          accounts: [] as unknown[],
          features: {
            "standard:connect": {
              version: "1.0.0",
              connect: async () => ({
                accounts: [
                  {
                    address: pk1Str,
                    publicKey: pk1.toBytes(),
                    chains: ["solana:mainnet"],
                    features: ["solana:signAndSendTransaction"],
                  },
                ],
              }),
            },
            "standard:disconnect": {
              version: "1.0.0",
              disconnect: () =>
                new Promise<void>((res) => {
                  resolveDisconnect1 = res;
                }),
            },
            "standard:events": {
              version: "1.0.0",
              on: (ev: string, fn: (props: {accounts?: unknown[]}) => void) => {
                if (ev === "change") emitChange = fn;
                return () => {};
              },
            },
            "solana:signAndSendTransaction": {version: "1.0.0", signAndSendTransaction: vi.fn()},
          },
        };
        let ctx!: ReturnType<typeof useSolanaWallet>;
        function Probe() {
          ctx = useSolanaWallet();
          return null;
        }
        const view = render(
          <SolanaWalletProvider>
            <Probe />
          </SolanaWalletProvider>,
        );
        await act(async () => {
          await new Promise((r) => setTimeout(r, 15));
        });
        let unreg: (() => void) | undefined;
        act(() => {
          window.dispatchEvent(
            new CustomEvent("wallet-standard:register-wallet", {
              detail: ({register}: {register: (...w: unknown[]) => () => void}) => {
                unreg = register(wsWallet);
              },
            }),
          );
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 15));
        });
        await act(async () => {
          await ctx.connect("AccountsEmptyWalletFC9");
        });
        act(() => {
          void ctx.disconnect();
        });
        await act(async () => {
          await ctx.connect("AccountsEmptyWalletFC9");
        });
        expect(ctx.walletPubkey).toBe(pk1Str);
        act(() => {
          emitChange?.({accounts: []});
        });
        expect(ctx.walletPubkey).toBe(pk1Str);
        await act(async () => {
          resolveDisconnect1();
          await new Promise((r) => setTimeout(r, 25));
        });
        // Live Session 2 MUST stay connected!
        expect(ctx.walletPubkey).toBe(pk1Str);
        expect(ctx.connected).toBe(true);
        // Subsequent genuine disconnect after Disconnect 1 settled DOES disconnect cleanly!
        act(() => {
          emitChange?.({accounts: []});
        });
        expect(ctx.walletPubkey).toBeNull();
        unreg?.();
        view.unmount();
        resetSolanaWalletStore();
      }

      // Vector B: Legacy provider clearing publicKey = undefined during pending Disconnect 1 MUST reconcile & disconnect!
      {
        win.phantom = undefined;
        win.solana = undefined;
        resetSolanaWalletStore();
        let resolveDisconnect1!: () => void;
        const listeners = new Map<string, Set<(...a: unknown[]) => void>>();
        const legacyUndefProvider: {
          publicKey: PublicKey | undefined;
          connect: ReturnType<typeof vi.fn>;
          disconnect: ReturnType<typeof vi.fn>;
          on: (ev: string, fn: (...a: unknown[]) => void) => void;
          off: (ev: string, fn: (...a: unknown[]) => void) => void;
        } = {
          publicKey: pk1,
          connect: vi.fn(async () => {
            legacyUndefProvider.publicKey = pk1;
            return {publicKey: pk1};
          }),
          disconnect: vi.fn(
            () =>
              new Promise<void>((res) => {
                resolveDisconnect1 = res;
              }),
          ),
          on(ev: string, fn: (...a: unknown[]) => void) {
            if (!listeners.has(ev)) listeners.set(ev, new Set());
            listeners.get(ev)!.add(fn);
          },
          off(ev: string, fn: (...a: unknown[]) => void) {
            listeners.get(ev)?.delete(fn);
          },
        };
        win.phantom = {solana: legacyUndefProvider};
        let ctx!: ReturnType<typeof useSolanaWallet>;
        function Probe() {
          ctx = useSolanaWallet();
          return null;
        }
        const view = render(
          <SolanaWalletProvider>
            <Probe />
          </SolanaWalletProvider>,
        );
        await act(async () => {
          await new Promise((r) => setTimeout(r, 15));
        });
        await act(async () => {
          await ctx.connect("Phantom");
        });
        let discPromise!: Promise<void>;
        act(() => {
          discPromise = ctx.disconnect();
        });
        await act(async () => {
          await ctx.connect("Phantom");
        });
        expect(ctx.walletPubkey).toBe(pk1Str);
        act(() => {
          legacyUndefProvider.publicKey = undefined;
          listeners.get("disconnect")?.forEach((fn) => fn());
        });
        await act(async () => {
          resolveDisconnect1();
          await discPromise;
          await new Promise((r) => setTimeout(r, 20));
        });
        expect(ctx.walletPubkey).toBeNull();
        expect(ctx.connected).toBe(false);
        view.unmount();
        resetSolanaWalletStore();
      }

      // Vector D: Throwing publicKey getter inside releasePending() MUST be caught safely and fail closed (no unhandled rejection)!
      {
        win.phantom = undefined;
        win.solana = undefined;
        resetSolanaWalletStore();
        let resolveDisconnect1!: () => void;
        let shouldThrowGetter = false;
        const throwingProvider = {
          get publicKey() {
            if (shouldThrowGetter) throw new Error("extension getter crashed");
            return pk1;
          },
          connect: vi.fn(async () => ({publicKey: pk1})),
          disconnect: vi.fn(
            () =>
              new Promise<void>((res) => {
                resolveDisconnect1 = res;
              }),
          ),
          on: vi.fn(),
          off: vi.fn(),
        };
        win.phantom = {solana: throwingProvider};
        let ctx!: ReturnType<typeof useSolanaWallet>;
        function Probe() {
          ctx = useSolanaWallet();
          return null;
        }
        const view = render(
          <SolanaWalletProvider>
            <Probe />
          </SolanaWalletProvider>,
        );
        await act(async () => {
          await new Promise((r) => setTimeout(r, 15));
        });
        await act(async () => {
          await ctx.connect("Phantom");
        });
        let discPromise!: Promise<void>;
        act(() => {
          discPromise = ctx.disconnect();
        });
        await act(async () => {
          await ctx.connect("Phantom");
        });
        expect(ctx.walletPubkey).toBe(pk1Str);
        shouldThrowGetter = true;
        await act(async () => {
          resolveDisconnect1();
          await discPromise;
          await new Promise((r) => setTimeout(r, 20));
        });
        expect(ctx.walletPubkey).toBeNull();
        expect(ctx.error).toMatch(/invalid public key/i);
        view.unmount();
        resetSolanaWalletStore();
      }

      // Vector E (internal adversarial F3 & F4): Throwing wallet.accounts / wallet.chains getters on Wallet Standard change({accounts: []}) or change({chains: ["solana:devnet"]}) MUST NOT abort disconnect/offMainnet teardown, and in-place address mutation MUST emit accountChanged!
      {
        win.phantom = undefined;
        win.solana = undefined;
        resetSolanaWalletStore();
        const pk2Str = Keypair.generate().publicKey.toBase58();
        let emitChange: ((props: {accounts?: unknown[]; chains?: string[]}) => void) | undefined;
        let throwAccounts = false;
        let throwChains = false;
        const mutableAccount = {
          address: pk1Str,
          publicKey: pk1.toBytes(),
          chains: ["solana:mainnet"],
          features: ["solana:signAndSendTransaction"],
        };
        const wsWallet = {
          name: "ThrowingGetterWalletFC9",
          version: "1.0.0",
          get chains() {
            if (throwChains) throw new Error("chains getter failed");
            return ["solana:mainnet"];
          },
          get accounts() {
            if (throwAccounts) throw new Error("accounts getter failed");
            return [mutableAccount];
          },
          features: {
            "standard:connect": {
              version: "1.0.0",
              connect: async () => ({accounts: [mutableAccount]}),
            },
            "standard:disconnect": {version: "1.0.0", disconnect: async (): Promise<void> => undefined},
            "standard:events": {
              version: "1.0.0",
              on: (ev: string, fn: (props: {accounts?: unknown[]; chains?: string[]}) => void) => {
                if (ev === "change") emitChange = fn;
                return () => {};
              },
            },
            "solana:signAndSendTransaction": {version: "1.0.0", signAndSendTransaction: vi.fn()},
          },
        };
        let ctx!: ReturnType<typeof useSolanaWallet>;
        function Probe() {
          ctx = useSolanaWallet();
          return null;
        }
        const view = render(
          <SolanaWalletProvider>
            <Probe />
          </SolanaWalletProvider>,
        );
        await act(async () => {
          await new Promise((r) => setTimeout(r, 15));
        });
        let unreg: (() => void) | undefined;
        act(() => {
          window.dispatchEvent(
            new CustomEvent("wallet-standard:register-wallet", {
              detail: ({register}: {register: (...w: unknown[]) => () => void}) => {
                unreg = register(wsWallet);
              },
            }),
          );
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 15));
        });
        await act(async () => {
          await ctx.connect("ThrowingGetterWalletFC9");
        });
        expect(ctx.walletPubkey).toBe(pk1Str);
        // F4: In-place address mutation + metadata-only change({chains}) MUST detect pk1 -> pk2!
        act(() => {
          mutableAccount.address = pk2Str;
          emitChange?.({chains: ["solana:mainnet"]});
        });
        expect(ctx.walletPubkey).toBe(pk2Str);
        // F3: Throwing wallet.accounts + wallet.chains getters during change({accounts: []}) MUST NOT abort disconnect!
        throwAccounts = true;
        throwChains = true;
        act(() => {
          emitChange?.({accounts: []});
        });
        expect(ctx.walletPubkey).toBeNull();
        expect(ctx.connected).toBe(false);
        // Round-2 catch: Throwing wallet.chains getter inside releasePending() MUST fail closed!
        throwAccounts = false;
        throwChains = false;
        let resolveDiscChains!: () => void;
        wsWallet.features["standard:disconnect"].disconnect = () =>
          new Promise<void>((res) => {
            resolveDiscChains = res;
          });
        await act(async () => {
          await ctx.connect("ThrowingGetterWalletFC9");
        });
        expect(ctx.walletPubkey).toBe(pk2Str);
        act(() => {
          void ctx.disconnect();
        });
        await act(async () => {
          await ctx.connect("ThrowingGetterWalletFC9");
        });
        expect(ctx.walletPubkey).toBe(pk2Str);
        throwChains = true;
        await act(async () => {
          resolveDiscChains();
          await new Promise((r) => setTimeout(r, 25));
        });
        expect(ctx.walletPubkey).toBeNull();
        expect(ctx.connected).toBe(false);
        unreg?.();
        view.unmount();
        resetSolanaWalletStore();
      }
    } finally {
      win.phantom = savedPhantom;
      win.solana = savedSolana;
      resetSolanaWalletStore();
    }
  });
});
