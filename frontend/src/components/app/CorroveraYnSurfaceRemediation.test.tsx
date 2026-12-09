import {cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {zeroAddress, type Address} from "viem";
import type {WriteStatus} from "@/components/app/useWriteFlow";

const VAULT_ADDR: Address = "0x31DF0240c577f16b73b6B7D5ba02268565321220";
const USER_ADDR: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const STAGE2_IMPAIRMENT_SOURCE: Address = "0x43854EE26D293D9f5E4B01045ED4C2013964e8CC";

const mockRun = vi.fn();
const mockReset = vi.fn();
let mockWriteStatus: WriteStatus = {phase: "idle"};
let mockAccountAddr: Address = USER_ADDR;
let mockAccountChainId: number = 1;
const mockGetBlock = vi.fn().mockResolvedValue({timestamp: 1_800_100_000n});

type ReadContractsArg = {contracts?: readonly {functionName?: string}[]};
let mockReadsHandler: (arg: ReadContractsArg) => {
  data?: Array<{status: "success"; result: unknown} | {status: "failure"; error: Error}>;
  isError?: boolean;
  isLoading?: boolean;
  refetch: ReturnType<typeof vi.fn>;
};
let mockPastDueResult: {
  data?: bigint;
  error?: Error | null;
  failureReason?: Error | null;
  isLoading?: boolean;
  refetch: ReturnType<typeof vi.fn>;
} = {
  data: 0n,
  error: null,
  failureReason: null,
  isLoading: false,
  refetch: vi.fn(),
};
let mockRequestIdsSliceResult: {
  data?: bigint[];
  isError?: boolean;
  isLoading?: boolean;
  refetch: ReturnType<typeof vi.fn>;
} = {
  data: [],
  isError: false,
  isLoading: false,
  refetch: vi.fn(),
};
let mockPendingImpairmentResult: {
  data?: bigint;
  isError?: boolean;
  isLoading?: boolean;
  refetch: ReturnType<typeof vi.fn>;
} = {
  data: 0n,
  isError: false,
  isLoading: false,
  refetch: vi.fn(),
};
let lastImpairmentReadAddress: Address | undefined;
let lastSliceArgs: readonly unknown[] | undefined;

vi.mock("@/config/contracts", () => ({
  CHAIN_ID: 1,
  CONTRACTS: {
    USDC: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    sUSDfr: "0xAF559d1D59B33ca4b950AB2091372Af8a773E234",
    MintRedeemController: "0x50aC018eb6400F247ffe0fa7F1D4e0e900CdB47C",
    RedemptionQueue: "0xa3a91Cf083B76bCc1a963C81A2977c8F7350d1f8",
    ReserveManager: "0x8317736611B542DDb4A820fE344b621A904BdD48",
    ComplianceRegistry: "0x1f9491817a039A0Cc9781994F7B9E507ebAee062",
    AssessedImpairmentSource: "0x171e4Fc4CC6F39fc6f9813FF93992db573ec00EB",
  },
  EXPLORER_BASE_URL: null,
  IS_LOCAL_FORK: false,
  NETWORK_NAME: "Ethereum mainnet",
  RPC_URL: "/api/rpc",
}));

vi.mock("@/lib/wagmi", () => ({
  EXPECTED_CHAIN: {id: 1, name: "Ethereum"},
}));

vi.mock("@/components/app/ConnectControl", () => ({
  ConnectControl: () => <button type="button">Connect</button>,
}));

vi.mock("@/components/app/NetworkBanner", () => ({
  NetworkBanner: () => null,
}));

vi.mock("@/components/app/useWriteFlow", () => ({
  useWriteFlow: () => ({
    status: mockWriteStatus,
    run: mockRun,
    reset: mockReset,
    stopWaiting: vi.fn(),
    unlockStopped: vi.fn(() => {
      mockWriteStatus =
        mockWriteStatus.phase === "pending"
          ? {phase: "unknown", hash: mockWriteStatus.hash}
          : {phase: "idle"};
    }),
    isBusy: () =>
      mockWriteStatus.phase === "simulating" ||
      mockWriteStatus.phase === "signing" ||
      mockWriteStatus.phase === "pending",
    busy:
      mockWriteStatus.phase === "simulating" ||
      mockWriteStatus.phase === "signing" ||
      mockWriteStatus.phase === "pending",
  }),
}));

vi.mock("wagmi/actions", () => ({
  getConnection: () => ({address: mockAccountAddr, chainId: mockAccountChainId}),
}));

vi.mock("wagmi", () => ({
  useAccount: () => ({address: mockAccountAddr, isConnected: true, chainId: mockAccountChainId}),
  useConfig: () => ({}),
  useBlock: () => ({data: {timestamp: 1_800_100_000n}, refetch: vi.fn()}),
  usePublicClient: () => ({getBlock: mockGetBlock}),
  useWalletClient: () => ({data: undefined}),
  useStorageAt: () => ({data: undefined, error: null, failureReason: null}),
  useReadContract: (arg: {address?: Address; functionName?: string; args?: readonly unknown[]}) => {
    if (arg.functionName === "unresolvedPastDueExposure") return mockPastDueResult;
    if (arg.functionName === "pendingSeniorImpairment") {
      lastImpairmentReadAddress = arg.address;
      return mockPendingImpairmentResult;
    }
    if (arg.functionName === "getUserRequestIdsSlice") {
      lastSliceArgs = arg.args;
      return mockRequestIdsSliceResult;
    }
    if (arg.functionName === "convertToAssets") {
      const shares = typeof arg.args?.[0] === "bigint" ? arg.args[0] : 0n;
      return {data: (shares * 1_050_000_000_000_000_000n) / 10n ** 24n, isError: false, refetch: vi.fn()};
    }
    return {data: 95_000n * 10n ** 24n, isError: false, refetch: vi.fn()};
  },
  useReadContracts: (arg: ReadContractsArg) => mockReadsHandler(arg),
}));

import {YieldNetworkVaultSurface} from "@/components/app/YieldNetworkVaultSurface";

function ok(result: unknown) {
  return {status: "success" as const, result};
}

function fail(msg = "RPC error") {
  return {status: "failure" as const, error: new Error(msg)};
}

function makeVaultReads(
  overrides?: Partial<{
    depositsPaused: boolean;
    subsidyBal: bigint;
    reserved: bigint;
    minDepositUsdc: bigint;
    failTotalSubsidyFunded: boolean;
    failReservedObligation: boolean;
  }>,
) {
  return {
    data: [
      ok(10_000_000n * 10n ** 6n),
      ok(false),
      ok(overrides?.depositsPaused ?? false),
      ok(1_800_000_000n),
      ok(1_807_776_000n),
      ok(1),
      ok([1, 1400, 7_676_000n]),
      ok(overrides?.minDepositUsdc ?? 100n * 10n ** 6n),
      ok(true),
      ok(52_500n * 10n ** 18n),
      ok(overrides?.subsidyBal ?? 250_000n * 10n ** 6n),
      overrides?.failTotalSubsidyFunded
        ? fail("totalSubsidyFundedUsdc display read failed")
        : ok(overrides?.subsidyBal ?? 250_000n * 10n ** 6n),
      overrides?.failReservedObligation
        ? fail("reservedSubsidyObligationUsdc display read failed")
        : ok(overrides?.reserved ?? 5_000n * 10n ** 6n),
      ok(10n ** 18n),
    ],
    isError: false,
    isLoading: false,
    refetch: vi.fn(),
  };
}

function makeProtocolReads(
  overrides?: Partial<{
    queuePaused: boolean;
    reserveLossLocked: boolean;
    impairmentSource: Address;
    conservativeRate: bigint;
  }>,
) {
  return {
    data: [
      ok(1_050_000_000_000_000_000n),
      ok(false),
      ok(false),
      ok(21n * 86_400n),
      ok(1n * 10n ** 18n),
      ok(overrides?.queuePaused ?? false),
      ok(overrides?.reserveLossLocked ?? false),
      ok(overrides?.impairmentSource ?? STAGE2_IMPAIRMENT_SOURCE),
      ok(0),
      ok(1000),
      ok(overrides?.conservativeRate ?? 1_050_000_000_000_000_000n),
    ],
    isError: false,
    isLoading: false,
    refetch: vi.fn(),
  };
}

describe("Corrovera Audit Remediation — YieldNetworkVaultSurface & useWriteFlow", () => {
  const prevEnabled = process.env.NEXT_PUBLIC_YN_VAULT_ENABLED;
  const prevAddr = process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS;

  beforeEach(() => {
    process.env.NEXT_PUBLIC_YN_VAULT_ENABLED = "true";
    process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS = VAULT_ADDR;
    mockRun.mockReset();
    mockReset.mockReset();
    mockWriteStatus = {phase: "idle"};
    mockAccountAddr = USER_ADDR;
    mockAccountChainId = 1;
    mockGetBlock.mockReset();
    mockGetBlock.mockResolvedValue({timestamp: 1_800_100_000n});
    mockPastDueResult = {data: 0n, error: null, failureReason: null, isLoading: false, refetch: vi.fn()};
    mockPendingImpairmentResult = {data: 0n, isError: false, isLoading: false, refetch: vi.fn()};
    mockRequestIdsSliceResult = {data: [], isError: false, isLoading: false, refetch: vi.fn()};
    lastImpairmentReadAddress = undefined;
    lastSliceArgs = undefined;
  });

  afterEach(() => {
    cleanup();
    if (prevEnabled === undefined) delete process.env.NEXT_PUBLIC_YN_VAULT_ENABLED;
    else process.env.NEXT_PUBLIC_YN_VAULT_ENABLED = prevEnabled;
    if (prevAddr === undefined) delete process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS;
    else process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS = prevAddr;
  });

  it("CRV-YN-FE-03 & CRV-YN-FE-08 [MEDIUM]: handleClaimShortfall retains full HV-09 relief gas headroom AND passes keepPendingUntilReceipt: true", async () => {
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) return makeVaultReads();
      if (fns.includes("currentExchangeRate")) return makeProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, true]),
            ok([500n * 10n ** 6n, 0n, 500n * 10n ** 6n, 0n, true]),
            ok(true),
            ok(0n),
            ok([0n, 0n, 0n, 0n, 0n, 500n * 10n ** 6n, true]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };

    render(<YieldNetworkVaultSurface />);
    fireEvent.click(screen.getByRole("tab", {name: /2\./i}));
    const claimBtn = screen.getByRole("button", {name: /Claim Sylva Shortfall USDC/i});
    expect((claimBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(claimBtn);

    await waitFor(() => expect(mockRun).toHaveBeenCalledTimes(1));
    expect(mockRun.mock.calls[0][0].functionName).toBe("claimShortfall");
    expect(mockRun.mock.calls[0][0].skipReliefGasHeadroom).toBeUndefined();
    expect(mockRun.mock.calls[0][0].keepPendingUntilReceipt).toBe(true);
  });

  it("CRV-YN-FE-05 [MEDIUM]: 54 lifetime withdrawal requests paginate newest-first in slices of 20 (<= 60 Multicall3 calls) with Previous/Next controls", () => {
    const newestPage = Array.from({length: 20}, (_, i) => BigInt(35 + i));
    mockRequestIdsSliceResult = {data: newestPage, isError: false, isLoading: false, refetch: vi.fn()};
    let maxQueueContractsSent = 0;

    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) return makeVaultReads();
      if (fns.includes("currentExchangeRate")) return makeProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, true]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(54n), // 54 lifetime requests!
            ok([0n, 0n, 0n, 0n, 0n, 0n, true]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      if (fns.includes("request")) {
        maxQueueContractsSent = Math.max(maxQueueContractsSent, arg.contracts?.length ?? 0);
        return {
          data: newestPage.flatMap(() => [
            ok([VAULT_ADDR, 0n, 0n, 1n, 1_798_000_000n]),
            ok(1_799_814_400n),
            ok([USER_ADDR, 1_000n * 10n ** 24n, 1_798_000_000n, 0n]),
          ]),
          refetch: vi.fn(),
        };
      }
      return {data: [], refetch: vi.fn()};
    };

    render(<YieldNetworkVaultSurface />);
    fireEvent.click(screen.getByRole("tab", {name: /3\. Withdraw/i}));

    // Total count is 54, page 1 of 3 queries offset 34 limit 20 -> strictly 60 Multicall3 sub-calls!
    expect(screen.getByText(/Your Queued Withdrawal Requests \(54\)/i)).toBeTruthy();
    expect(screen.getByText(/Page 1 of 3/i)).toBeTruthy();
    expect(lastSliceArgs).toEqual([USER_ADDR, 34n, 20n]);
    expect(maxQueueContractsSent).toBe(60);
    expect(screen.getByText("#54")).toBeTruthy();
  });

  it("CRV-YN-FE-06 & NEW-07 [MEDIUM]: Deposit is BLOCKED on Stage-2 dynamic impairmentSource & conservativeRate < susdfrRate; paused deposits + exit lock show 'Deposits & Exits Paused'", async () => {
    // Part A: unresolvedPastDue > 0, reserveLossLocked = true, queuePaused = true, Stage-2 pendingSeniorImpairment = $2M -> Deposit BLOCKED!
    mockPastDueResult = {data: 1_000_000n * 10n ** 18n, error: null, failureReason: null, refetch: vi.fn()};
    mockPendingImpairmentResult = {data: 2_000_000n * 10n ** 18n, isError: false, isLoading: false, refetch: vi.fn()};
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) return makeVaultReads({depositsPaused: false});
      if (fns.includes("currentExchangeRate")) {
        return makeProtocolReads({queuePaused: true, reserveLossLocked: true});
      }
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, false]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(0n),
            ok([0n, 0n, 0n, 0n, 0n, 0n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };

    render(<YieldNetworkVaultSurface />);
    // Verifies NEW-07: queries live Stage-2 ConservativeExitImpairmentSource (0x43854...), NOT stale Stage-1 0x171e4...!
    expect(lastImpairmentReadAddress).toBe(STAGE2_IMPAIRMENT_SOURCE);
    fireEvent.change(screen.getByPlaceholderText("25000.00"), {target: {value: "1000"}});
    const depositBtn = screen.getByRole("button", {name: /Deposit USDC/i}) as HTMLButtonElement;
    expect(depositBtn.disabled).toBe(true);
    expect(screen.getByText(/Canonical sUSDfr exits are temporarily frozen/i)).toBeTruthy();

    // Part B: Stage-2 pendingSeniorImpairment > 0 alone (even with exits unfrozen) ALSO blocks Deposit!
    cleanup();
    mockPastDueResult = {data: 0n, error: null, failureReason: null, refetch: vi.fn()};
    mockPendingImpairmentResult = {data: 2_000_000n * 10n ** 18n, isError: false, isLoading: false, refetch: vi.fn()};
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) return makeVaultReads({depositsPaused: false});
      if (fns.includes("currentExchangeRate")) {
        return makeProtocolReads({queuePaused: false, reserveLossLocked: false});
      }
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, false]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(0n),
            ok([0n, 0n, 0n, 0n, 0n, 0n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };
    render(<YieldNetworkVaultSurface />);
    fireEvent.change(screen.getByPlaceholderText("25000.00"), {target: {value: "1000"}});
    expect((screen.getByRole("button", {name: /Deposit USDC/i}) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/senior impairment mark is declared/i)).toBeTruthy();

    // Part B2 (NEW-07 defense-in-depth): Even if pendingSeniorImpairment == 0, conservativeSusdfrRate < susdfrRate blocks Deposit!
    cleanup();
    mockPendingImpairmentResult = {data: 0n, isError: false, isLoading: false, refetch: vi.fn()};
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) return makeVaultReads({depositsPaused: false});
      if (fns.includes("currentExchangeRate")) {
        return makeProtocolReads({conservativeRate: 850_000_000_000_000_000n}); // 0.85 < 1.05 realized
      }
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, false]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(0n),
            ok([0n, 0n, 0n, 0n, 0n, 0n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };
    render(<YieldNetworkVaultSurface />);
    fireEvent.change(screen.getByPlaceholderText("25000.00"), {target: {value: "1000"}});
    expect((screen.getByRole("button", {name: /Deposit USDC/i}) as HTMLButtonElement).disabled).toBe(true);

    // Part C: depositsPaused = true AND reserveLossLocked = true -> renders "Deposits & Exits Paused" (NEVER "(Exits Open)")!
    cleanup();
    mockPendingImpairmentResult = {data: 0n, isError: false, isLoading: false, refetch: vi.fn()};
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) return makeVaultReads({depositsPaused: true});
      if (fns.includes("currentExchangeRate")) {
        return makeProtocolReads({queuePaused: true, reserveLossLocked: true});
      }
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, false]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(0n),
            ok([0n, 0n, 0n, 0n, 0n, 0n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };
    render(<YieldNetworkVaultSurface />);
    expect(screen.getByText("Deposits & Exits Paused")).toBeTruthy();
    expect(screen.queryByText(/Deposits Paused \(Exits Open\)/i)).toBeNull();

    // Part D: Healthy state Deposit passes keepPendingUntilReceipt: true (CRV-YN-FE-08)!
    cleanup();
    mockPendingImpairmentResult = {data: 0n, isError: false, isLoading: false, refetch: vi.fn()};
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) return makeVaultReads({depositsPaused: false});
      if (fns.includes("currentExchangeRate")) return makeProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, false]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(0n),
            ok([0n, 0n, 0n, 0n, 0n, 0n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };
    render(<YieldNetworkVaultSurface />);
    fireEvent.change(screen.getByPlaceholderText("25000.00"), {target: {value: "1000"}});
    fireEvent.click(screen.getByRole("button", {name: /Deposit USDC/i}));
    await waitFor(() => expect(mockRun).toHaveBeenCalledTimes(1));
    expect(mockRun.mock.calls[0][0]).toMatchObject({
      functionName: "deposit",
      keepPendingUntilReceipt: true,
    });
  });

  it("CRV-YN-FE-07 [MEDIUM]: Claim Shortfall & Claim Withdrawal FAIL CLOSED when isSanctioned fails; failed request count shows explicit error + Retry instead of silent empty queue", () => {
    // Part A: isJurisdictionBlocked fails -> Claim Shortfall, Claim USDC, AND Claim USDfr MUST ALL BE DISABLED!
    mockRequestIdsSliceResult = {data: [77n], isError: false, isLoading: false, refetch: vi.fn()};
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) return makeVaultReads();
      if (fns.includes("currentExchangeRate")) return makeProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, true]),
            ok([500n * 10n ** 6n, 0n, 500n * 10n ** 6n, 0n, true]),
            ok(true),
            ok(1n),
            ok([0n, 0n, 0n, 0n, 0n, 500n * 10n ** 6n, true]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), fail("Sanctions RPC down")], refetch: vi.fn()};
      }
      if (fns.includes("request")) {
        return {
          data: [
            ok([VAULT_ADDR, 0n, 5_000n * 10n ** 18n, 1n, 1_798_000_000n]),
            ok(1_799_814_400n),
            ok([USER_ADDR, 5_000n * 10n ** 24n, 1_798_000_000n, 0n]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("previewRedeem")) {
        return {data: [ok([5_000n * 10n ** 6n, 5_000n * 10n ** 18n])], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };

    render(<YieldNetworkVaultSurface />);
    fireEvent.click(screen.getByRole("tab", {name: /2\./i}));
    expect((screen.getByRole("button", {name: /Claim Sylva Shortfall USDC/i}) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("tab", {name: /3\. Withdraw/i}));
    expect((screen.getByRole("button", {name: "Claim USDC"}) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", {name: "Claim USDfr"}) as HTMLButtonElement).disabled).toBe(true);

    // Part B: getUserRequestCount RPC read FAILS -> MUST render explicit error alert + Retry (NEVER "No withdrawal requests queued...")!
    cleanup();
    mockRequestIdsSliceResult = {data: [], isError: false, isLoading: false, refetch: vi.fn()};
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) return makeVaultReads();
      if (fns.includes("currentExchangeRate")) return makeProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, true]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            fail("getUserRequestCount RPC error"),
            ok([0n, 0n, 0n, 0n, 0n, 0n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };

    render(<YieldNetworkVaultSurface />);
    fireEvent.click(screen.getByRole("tab", {name: /3\. Withdraw/i}));
    expect(screen.getByText(/Unable to load your withdrawal history from RPC/i)).toBeTruthy();
    expect(screen.getByRole("button", {name: "Retry"})).toBeTruthy();
    expect(screen.queryByText(/No withdrawal requests queued for this wallet yet/i)).toBeNull();
  });

  it("CRV-YN4-FE-02 & CRV-YN4-FE-05 [MEDIUM]: hung writeFlow.run() releases preparingRef immediately so real unlockStopped() click and wallet switches allow re-submission and suppress stale deadline rejections", async () => {
    const H1 = `0x${"aa".repeat(32)}` as `0x${string}`;
    mockRun.mockImplementation(() => {
      mockWriteStatus = {phase: "pending", hash: H1, delayed: true, stopped: true};
      return new Promise(() => {});
    });
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) return makeVaultReads();
      if (fns.includes("currentExchangeRate")) return makeProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, true]),
            ok([1_000n * 10n ** 6n, 0n, 1_000n * 10n ** 6n, 0n, true]),
            ok(true),
            ok(0n),
            ok([0n, 0n, 0n, 0n, 0n, 1_000n * 10n ** 6n, true]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };

    const {rerender} = render(<YieldNetworkVaultSurface />);
    fireEvent.click(screen.getByRole("tab", {name: /2\./i}));
    const claimBtn = screen.getByRole("button", {name: /Claim Sylva Shortfall USDC/i}) as HTMLButtonElement;
    expect(claimBtn.disabled).toBe(false);

    // Click #1 starts hung writeFlow.run() -> status moves to pending/stopped; same-tick Click #2 MUST be blocked by writeFlow.isBusy().
    fireEvent.click(claimBtn);
    fireEvent.click(claimBtn);
    await waitFor(() => expect(mockRun).toHaveBeenCalledTimes(1));

    // Re-render to display the real "I checked my wallet — unlock form" button and click it.
    rerender(<YieldNetworkVaultSurface />);
    const unlockBtn = screen.getByRole("button", {name: /I checked my wallet — unlock form/i});
    fireEvent.click(unlockBtn);
    rerender(<YieldNetworkVaultSurface />);

    // Click #3 MUST actually invoke mockRun a SECOND time (proving preparingRef.current is false!).
    const unlockedBtn = screen.getByRole("button", {name: /Claim Sylva Shortfall USDC/i}) as HTMLButtonElement;
    expect(unlockedBtn.disabled).toBe(false);
    fireEvent.click(unlockedBtn);
    await waitFor(() => expect(mockRun).toHaveBeenCalledTimes(2));

    // Wallet switch during a hung resolveChainDeadline() MUST immediately unlock the new session
    // and suppress any late rejection banner from the superseded session.
    let rejectStaleBlock!: (err: Error) => void;
    mockGetBlock.mockImplementationOnce(
      () => new Promise((_resolve, reject) => {
        rejectStaleBlock = reject;
      }),
    );
    mockWriteStatus = {phase: "idle"};
    rerender(<YieldNetworkVaultSurface />);
    fireEvent.click(screen.getByRole("tab", {name: /1\. Deposit/i}));
    const depositInput = screen.getByLabelText(/USDC Deposit Amount/i) as HTMLInputElement;
    fireEvent.change(depositInput, {target: {value: "1000"}});
    const depositBtn = screen.getByRole("button", {name: /Deposit USDC/i}) as HTMLButtonElement;
    fireEvent.click(depositBtn);
    expect(depositBtn.disabled).toBe(true);

    // Switch wallet account -> form clears input & unlocks preparing immediately; stale RPC rejection MUST NOT leak!
    mockAccountAddr = "0x3333333333333333333333333333333333333333";
    rerender(<YieldNetworkVaultSurface />);
    fireEvent.change(screen.getByLabelText(/USDC Deposit Amount/i), {target: {value: "1000"}});
    await waitFor(() => {
      expect((screen.getByRole("button", {name: /Deposit USDC/i}) as HTMLButtonElement).disabled).toBe(false);
    });
    rejectStaleBlock(new Error("stale_session_block_rpc_error"));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/stale_session_block_rpc_error/i)).toBeNull();
  });

  it("CRV-YN4-FE-03 [MEDIUM]: rotating sUSDfr.impairmentSource() & deposit-only failures block deposits fail-closed WITHOUT locking out non-dust withdrawals, dust exits, or claims, while userReadsError still blocks stale shortfall claims", async () => {
    const ROTATED_IMP_SOURCE: Address = "0x9999999999999999999999999999999999999999";
    mockPendingImpairmentResult = {data: undefined, isError: true, isLoading: false, refetch: vi.fn()};
    mockRequestIdsSliceResult = {data: [7n], isError: false, isLoading: false, refetch: vi.fn()};

    let activeShareMode: "dust" | "nonDust" = "dust";
    let forceUserReadsError = false;
    let failRequestCount = false;

    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) return makeVaultReads();
      if (fns.includes("currentExchangeRate")) {
        const proto = makeProtocolReads({impairmentSource: ROTATED_IMP_SOURCE});
        // Also simulate controller.paused() (index 2, deposit-only subcall) failing
        const data: Array<{status: "success"; result: unknown} | {status: "failure"; error: Error}> = [...proto.data];
        data[2] = fail("controller.paused deposit-only failure");
        return {...proto, data};
      }
      if (fns.includes("previewUserShortfall")) {
        const shares = activeShareMode === "dust" ? 5n * 10n ** 23n : 1_000n * 10n ** 24n;
        const principal = activeShareMode === "dust" ? 5n * 10n ** 17n : 1_000n * 10n ** 18n;
        return {
          isError: forceUserReadsError,
          data: [
            ok([shares, principal, principal, 0n, 0n, 0n, 0n, 0n, 0n, 0n, true, false]),
            ok([1_000n * 10n ** 6n, 0n, 1_000n * 10n ** 6n, 0n, true]),
            fail("depositorAllowed deposit-only failure"),
            failRequestCount ? fail("getUserRequestCount deposit-only failure") : ok(1n),
            ok([shares, 0n, shares, 0n, 0n, 1_000n * 10n ** 6n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {
          data: [fail("balanceOf deposit-only failure"), fail("allowance deposit-only failure"), ok(false)],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("eligibleToSettleAt")) {
        return {
          data: [
            ok([VAULT_ADDR, 0n, 500n * 10n ** 18n, 1n, 1_800_000_000n]),
            ok(1_800_050_000n),
            ok([USER_ADDR, 500n * 10n ** 24n, 1_800_000_000n, 0n]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("previewRedeem")) {
        return {data: [ok([500n * 10n ** 6n, 0n])], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };

    const {rerender} = render(<YieldNetworkVaultSurface />);
    expect(lastImpairmentReadAddress).toBe(ROTATED_IMP_SOURCE);

    // 1. Deposits MUST remain strictly fail-closed, and top alert banner accurately states withdrawals & claims remain available!
    expect(
      screen.getByText(/On-chain vault, protocol, or exit-freeze reads failed; refresh before transacting/i),
    ).toBeTruthy();
    expect(screen.getByText(/withdrawals and claims remain available/i)).toBeTruthy();

    // 2. Claim Sylva Shortfall MUST stay enabled when only deposit-side subcalls failed!
    fireEvent.click(screen.getByRole("tab", {name: /2\./i}));
    const claimShortfallBtn = screen.getByRole("button", {name: /Claim Sylva Shortfall USDC/i}) as HTMLButtonElement;
    expect(claimShortfallBtn.disabled).toBe(false);

    // 3. Withdraw Dust as sUSDfr + Claim USDC + Claim USDfr MUST ALL stay enabled!
    fireEvent.click(screen.getByRole("tab", {name: /3\. Withdraw/i}));
    const dustBtn = screen.getByRole("button", {name: /Withdraw Dust as sUSDfr/i}) as HTMLButtonElement;
    expect(dustBtn.disabled).toBe(false);
    const claimUsdcBtn = screen.getByRole("button", {name: "Claim USDC"}) as HTMLButtonElement;
    const claimUsdfrBtn = screen.getByRole("button", {name: "Claim USDfr"}) as HTMLButtonElement;
    expect(claimUsdcBtn.disabled).toBe(false);
    expect(claimUsdfrBtn.disabled).toBe(false);

    // 4. Non-dust position MUST ALSO allow queueing requestWithdrawAll even when getUserRequestCount fails too!
    activeShareMode = "nonDust";
    failRequestCount = true;
    rerender(<YieldNetworkVaultSurface />);
    fireEvent.click(screen.getByRole("button", {name: "MAX"}));
    const ackBox = screen.getByRole("checkbox");
    fireEvent.click(ackBox);
    const reqWithdrawBtn = screen.getByRole("button", {name: /Queue Full Withdrawal \(100%\)/i}) as HTMLButtonElement;
    expect(reqWithdrawBtn.disabled).toBe(false);

    // 5. When userReadsError === true with stale cached previewUserShortfall data, Claim Sylva Shortfall MUST fail CLOSED!
    forceUserReadsError = true;
    rerender(<YieldNetworkVaultSurface />);
    fireEvent.click(screen.getByRole("tab", {name: /2\./i}));
    const blockedShortfallBtn = screen.getByRole("button", {name: /Claim Sylva Shortfall USDC/i}) as HTMLButtonElement;
    expect(blockedShortfallBtn.disabled).toBe(true);
  });

  it("CRV-YN4-FE-06 [LOW]: renders loading copy during slice pagination, blocks dust exit while pastDue loads, prioritizes error sandboxBanner over stale success, and surfaces row subcall errors", async () => {
    // (a) & (b): While slice & pastDue are loading -> show loading copy (NOT empty queue copy) AND disable Withdraw Dust!
    mockPastDueResult = {data: undefined, error: null, failureReason: null, isLoading: true, refetch: vi.fn()};
    mockRequestIdsSliceResult = {data: undefined, isError: false, isLoading: true, refetch: vi.fn()};
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) return makeVaultReads();
      if (fns.includes("currentExchangeRate")) return makeProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([5n * 10n ** 23n, 5n * 10n ** 17n, 5n * 10n ** 17n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, true, false]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(5n),
            ok([5n * 10n ** 23n, 0n, 5n * 10n ** 23n, 0n, 0n, 0n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };

    const {rerender} = render(<YieldNetworkVaultSurface />);
    fireEvent.click(screen.getByRole("tab", {name: /3\. Withdraw/i}));
    expect(screen.getByText(/Loading withdrawal history/i)).toBeTruthy();
    expect(screen.queryByText(/No withdrawal requests queued for this wallet yet/i)).toBeNull();
    const dustBtn = screen.getByRole("button", {name: /Withdraw Dust as sUSDfr/i}) as HTMLButtonElement;
    expect(dustBtn.disabled).toBe(true);

    // (e): Per-field row subcall failures (`eligibleToSettleAt`, `withdrawals`) surface explicit Read error!
    mockPastDueResult = {data: 0n, error: null, failureReason: null, isLoading: false, refetch: vi.fn()};
    mockRequestIdsSliceResult = {data: [11n], isError: false, isLoading: false, refetch: vi.fn()};
    const prevHandler = mockReadsHandler;
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("eligibleToSettleAt")) {
        return {
          data: [
            ok([VAULT_ADDR, 100n * 10n ** 24n, 0n, 1n, 1_800_000_000n]),
            fail("eligibleToSettleAt subcall failed"),
            fail("withdrawals subcall failed"),
          ],
          refetch: vi.fn(),
        };
      }
      return prevHandler(arg);
    };
    rerender(<YieldNetworkVaultSurface />);
    expect(screen.getAllByText(/Read error/i).length).toBeGreaterThanOrEqual(2);

    // (c): Pre-flight error sandboxBanner overrides stale green activeWriteBanner!
    mockWriteStatus = {phase: "success", hash: `0x${"11".repeat(32)}` as `0x${string}`};
    mockGetBlock.mockRejectedValueOnce(new Error("RPC block fetch failed"));
    rerender(<YieldNetworkVaultSurface />);
    fireEvent.click(screen.getByRole("tab", {name: /1\. Deposit USDC/i}));
    const input = screen.getByLabelText(/USDC Deposit Amount/i);
    fireEvent.change(input, {target: {value: "1000"}});
    const depositBtn = screen.getByRole("button", {name: /Deposit USDC into YN Vault/i});
    fireEvent.click(depositBtn);
    await waitFor(() => {
      expect(screen.getByText(/Unable to read live Ethereum block timestamp from RPC/i)).toBeTruthy();
    });
    expect(mockReset).toHaveBeenCalled();
  });

  it("CRV-YN-FE-09b [LOW] & CRV-YN-06 [MEDIUM]: $0.00 unfunded Sylva escrow renders 'Unfunded ($0)' (never 'Covered') and sub-minimum dust exposes Withdraw Dust as sUSDfr", async () => {
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) return makeVaultReads({subsidyBal: 0n, reserved: 0n});
      if (fns.includes("currentExchangeRate")) return makeProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([5n * 10n ** 23n, 5n * 10n ** 17n, 5n * 10n ** 17n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, true, false]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(0n),
            // 0.5 sUSDfr shares (~$0.525 < $1.00 minRedemptionValue) -> dust escape hatch!
            ok([5n * 10n ** 23n, 0n, 5n * 10n ** 23n, 0n, 0n, 0n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };

    render(<YieldNetworkVaultSurface />);
    expect(screen.getByText("Unfunded ($0)")).toBeTruthy();
    expect(screen.queryByText("Covered")).toBeNull();

    fireEvent.click(screen.getByRole("tab", {name: /3\. Withdraw/i}));
    const dustBtn = screen.getByRole("button", {name: /Withdraw Dust as sUSDfr/i}) as HTMLButtonElement;
    expect(dustBtn.disabled).toBe(false);
    fireEvent.click(dustBtn);
    await waitFor(() => expect(mockRun).toHaveBeenCalledTimes(1));
    expect(mockRun.mock.calls[0][0]).toMatchObject({
      functionName: "withdrawDustAsSUSDfr",
      keepPendingUntilReceipt: true,
    });
  });

  it("CRV-YN41-05 [MEDIUM] (inverts POC-YN41-FE-02): when impairmentSource() == zeroAddress, approval refreshAll() skips refetchPendingImpairment() and Step 2 Deposit stays unlocked even if stale error flag is set", async () => {
    const refetchImpairmentSpy = vi.fn().mockResolvedValue({isError: true});
    mockPendingImpairmentResult = {
      data: undefined,
      isError: false,
      isLoading: false,
      refetch: refetchImpairmentSpy,
    };
    let allowance = 0n;
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) return makeVaultReads();
      if (fns.includes("currentExchangeRate")) return makeProtocolReads({impairmentSource: zeroAddress});
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, false]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(0n),
            ok([0n, 0n, 0n, 0n, 0n, 0n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(allowance), ok(false)], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };
    mockRun.mockImplementationOnce(async (opts: {onSuccess?: () => void}) => {
      opts.onSuccess?.();
    });

    const {rerender} = render(<YieldNetworkVaultSurface />);
    expect(lastImpairmentReadAddress).toBe(zeroAddress);
    fireEvent.change(screen.getByLabelText(/USDC Deposit Amount/i), {target: {value: "1000"}});
    fireEvent.click(screen.getByRole("button", {name: /Approve Exact USDC/i}));

    await waitFor(() => expect(mockRun).toHaveBeenCalledTimes(1));
    // Must NEVER call refetchPendingImpairment() when impairmentSource === zeroAddress!
    expect(refetchImpairmentSpy).not.toHaveBeenCalled();

    // Even if a stale livePendingImpairmentError flag were true while impairmentSource === zeroAddress,
    // Step 2 Deposit MUST stay enabled once allowance is granted!
    allowance = 1_000n * 10n ** 6n;
    mockPendingImpairmentResult = {
      data: undefined,
      isError: true,
      isLoading: false,
      refetch: refetchImpairmentSpy,
    };
    rerender(<YieldNetworkVaultSurface />);
    expect(
      screen.queryByText(/On-chain vault, protocol, or exit-freeze reads failed; refresh before transacting/i),
    ).toBeNull();
    const depositBtn = screen.getByRole("button", {name: /Deposit USDC into YN Vault/i}) as HTMLButtonElement;
    expect(depositBtn.disabled).toBe(false);
  });

  it("CRV-YN41-08(a) [LOW] (inverts POC-YN41-FE-03): display-only subsidy read failures never block claims/withdrawals, and previewUserShortfall failure blocks ONLY shortfall claims (never queue exits)", () => {
    let failDisplay = true;
    let failShortfall = false;
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) {
        // Unused totalActiveShares removed -> 14 vault reads (never includes totalActiveShares)
        expect(fns).not.toContain("totalActiveShares");
        return makeVaultReads({failTotalSubsidyFunded: failDisplay, failReservedObligation: failDisplay});
      }
      if (fns.includes("currentExchangeRate")) return makeProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([10_000n * 10n ** 24n, 10_000n * 10n ** 18n, 10_000n * 10n ** 18n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, true, false]),
            failShortfall
              ? fail("previewUserShortfall failed")
              : ok([5_000n * 10n ** 6n, 0n, 5_000n * 10n ** 6n, 0n, true]),
            ok(true),
            ok(0n),
            ok([10_000n * 10n ** 24n, 0n, 10_000n * 10n ** 24n, 0n, 0n, 5_000n * 10n ** 6n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };

    // Subcase 1: Display-only totalSubsidyFundedUsdc & reservedSubsidyObligationUsdc fail -> NO blocking alert, claims enabled!
    const {rerender} = render(<YieldNetworkVaultSurface />);
    expect(
      screen.queryByText(/Transaction submission and claims are disabled until live on-chain telemetry is restored/i),
    ).toBeNull();
    fireEvent.click(screen.getByRole("tab", {name: /2\./i}));
    expect((screen.getByRole("button", {name: /Claim Sylva Shortfall USDC/i}) as HTMLButtonElement).disabled).toBe(
      false,
    );

    // Subcase 2: ONLY previewUserShortfall fails -> Tab 2 shortfall claim blocked, Tab 3 queue withdraw UNAFFECTED!
    failDisplay = false;
    failShortfall = true;
    rerender(<YieldNetworkVaultSurface />);
    expect((screen.getByRole("button", {name: /Claim Sylva Shortfall USDC/i}) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.click(screen.getByRole("tab", {name: /3\. Withdraw/i}));
    expect(screen.queryByText(/On-chain withdrawal safety reads failed; refresh before transacting/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "MAX"}));
    fireEvent.click(screen.getByRole("checkbox"));
    const withdrawBtn = screen.getByRole("button", {name: /Queue Full Withdrawal \(100%\)/i}) as HTMLButtonElement;
    expect(withdrawBtn.disabled).toBe(false);
  });

  it("CRV-YN41-08(c) [LOW] (inverts POC-YN41-FE-05): minDepositUsdc() == type(uint256).max renders 'Deposits Closed (Impairment)' instead of raw 95-char uint256 string", () => {
    const MAX_UINT256 = (1n << 256n) - 1n;
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) return makeVaultReads({minDepositUsdc: MAX_UINT256});
      if (fns.includes("currentExchangeRate")) return makeProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, false]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(0n),
            ok([0n, 0n, 0n, 0n, 0n, 0n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };

    render(<YieldNetworkVaultSurface />);
    expect(screen.queryByText(/115,792,089,237,316,195,423,570,985,008/)).toBeNull();
    expect(screen.getAllByText(/Deposits Closed \(Impairment\)/i).length).toBeGreaterThanOrEqual(1);
    const depositBtn = screen.getByRole("button", {name: /Deposit USDC into YN Vault/i}) as HTMLButtonElement;
    expect(depositBtn.disabled).toBe(true);
  });

  it("Adversarial R1-F2 & R1-F3 [LOW]: reverting minDepositUsdc() (impairmentSource failure) keeps withdrawals & settled claims open, and combined deposit+shortfall failure displays truthful alert copy", () => {
    mockRequestIdsSliceResult = {data: [9n], isError: false, isLoading: false, refetch: vi.fn()};
    let failShortfallToo = false;
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) {
        const base = makeVaultReads();
        const data = [...base.data];
        data[7] = fail("minDepositUsdc reverted via broken impairmentSource");
        return {...base, data};
      }
      if (fns.includes("currentExchangeRate")) return makeProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([10_000n * 10n ** 24n, 10_000n * 10n ** 18n, 10_000n * 10n ** 18n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, true, false]),
            failShortfallToo
              ? fail("previewUserShortfall failed")
              : ok([1_000n * 10n ** 6n, 0n, 1_000n * 10n ** 6n, 0n, true]),
            ok(true),
            ok(1n),
            ok([10_000n * 10n ** 24n, 0n, 10_000n * 10n ** 24n, 0n, 0n, 1_000n * 10n ** 6n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      if (fns.includes("eligibleToSettleAt")) {
        return {
          data: [
            ok([VAULT_ADDR, 0n, 500n * 10n ** 18n, 1n, 1_800_000_000n]),
            ok(1_800_050_000n),
            ok([USER_ADDR, 500n * 10n ** 24n, 1_800_000_000n, 0n]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("previewRedeem")) {
        return {data: [ok([500n * 10n ** 6n, 0n])], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };

    // Part 1 (R1-F2): minDepositUsdc() fails -> deposits fail closed, yet Tab 3 withdrawals & settled Claim USDC/USDfr stay OPEN!
    const {rerender} = render(<YieldNetworkVaultSurface />);
    expect((screen.getByRole("button", {name: /Deposit USDC into YN Vault/i}) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("tab", {name: /3\. Withdraw/i}));
    expect((screen.getByRole("button", {name: "Claim USDC"}) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole("button", {name: "Claim USDfr"}) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", {name: "MAX"}));
    fireEvent.click(screen.getByRole("checkbox"));
    expect((screen.getByRole("button", {name: /Queue Full Withdrawal \(100%\)/i}) as HTMLButtonElement).disabled).toBe(
      false,
    );

    // Part 2 (R1-F3): Combined deposit-side failure + previewUserShortfall failure -> truthful banner copy!
    failShortfallToo = true;
    rerender(<YieldNetworkVaultSurface />);
    expect(
      screen.getByText(
        /New deposits and shortfall claims are disabled until live telemetry is restored; withdrawals remain available/i,
      ),
    ).toBeTruthy();
  });

  it("CRV-YN42-07 [LOW]: previewRedeem(1e24) failure displays Read error instead of silently falling back to un-haircut currentExchangeRate", () => {
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) return makeVaultReads();
      if (fns.includes("currentExchangeRate")) {
        const base = makeProtocolReads();
        const data: Array<ReturnType<typeof ok> | ReturnType<typeof fail>> = [...base.data];
        data[0] = ok(1_250_000_000_000_000_000n); // realized rate = $1.25
        data[10] = fail("previewRedeem(1e24) reverted"); // conservative rate failed
        return {...base, data};
      }
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([10_000n * 10n ** 24n, 10_000n * 10n ** 18n, 10_000n * 10n ** 18n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, true, false]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(0n),
            ok([10_000n * 10n ** 24n, 0n, 10_000n * 10n ** 24n, 0n, 0n, 0n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };

    render(<YieldNetworkVaultSurface />);
    // Deposits fail closed, and Current net NAV value shows explicit Read error rather than un-haircut $12,500.00!
    expect((screen.getByRole("button", {name: /Deposit USDC into YN Vault/i}) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/\$12,500\.00/)).toBeNull();
    expect(screen.getAllByText(/^Read error$/i).length).toBeGreaterThanOrEqual(1);
  });
});
