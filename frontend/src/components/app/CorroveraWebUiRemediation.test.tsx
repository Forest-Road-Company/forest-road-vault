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
import {BaseBuyTracker} from "@/components/app/BaseCctpTrackers";
import {useBaseWriteFlow} from "@/components/app/useBaseWriteFlow";
import {useBscWriteFlow} from "@/components/app/useBscWriteFlow";
import {BASE_BRIDGE, BASE_MAINNET_PIN, baseBuyHookData} from "@/lib/baseBridge";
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

vi.mock("wagmi", () => ({
  useAccount: () => ({address: "0x1111111111111111111111111111111111111111", chainId: 1, connector: undefined}),
  useSwitchChain: () => ({switchChainAsync: vi.fn(), isPending: false}),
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
});
