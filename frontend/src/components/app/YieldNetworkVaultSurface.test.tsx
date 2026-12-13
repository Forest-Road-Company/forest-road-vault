import {cleanup, fireEvent, render, screen} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import type {Address} from "viem";

const VAULT_ADDR: Address = "0x31DF0240c577f16b73b6B7D5ba02268565321220";
const USER_ADDR: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

const mockRun = vi.fn();
const mockReset = vi.fn();

type ReadContractsArg = {contracts?: readonly {functionName?: string}[]};
let mockReadsHandler: (arg: ReadContractsArg) => {
  data?: Array<{status: "success"; result: unknown} | {status: "failure"; error: Error}>;
  isError?: boolean;
  isLoading?: boolean;
  refetch: ReturnType<typeof vi.fn>;
};
let mockPastDueResult: {data?: bigint; error?: Error | null; failureReason?: Error | null; refetch: ReturnType<typeof vi.fn>} = {
  data: 0n,
  error: null,
  failureReason: null,
  refetch: vi.fn(),
};
const STAGE2_IMPAIRMENT_SOURCE: Address = "0x43854EE26D293D9f5E4B01045ED4C2013964e8CC";
let mockPendingImpairmentResult: {data?: bigint; isError?: boolean; isLoading?: boolean; refetch: ReturnType<typeof vi.fn>} = {
  data: 0n,
  isError: false,
  isLoading: false,
  refetch: vi.fn(),
};
let mockRequestIdsSliceResult: {data?: bigint[]; isError?: boolean; isLoading?: boolean; refetch: ReturnType<typeof vi.fn>} = {
  data: [],
  isError: false,
  isLoading: false,
  refetch: vi.fn(),
};
let mockBlockTimestamp: bigint | undefined = 1_800_100_000n;
let mockConvertToAssetsOverride: ((shares: bigint) => bigint | undefined) | null = null;
const mockEnabledConvertToAssetsCalls: bigint[] = [];
let mockFailConvertToAssetsAbove: bigint | null = null;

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
    status: {phase: "idle"},
    run: mockRun,
    reset: mockReset,
    stopWaiting: vi.fn(),
    unlockStopped: vi.fn(),
    busy: false,
  }),
}));

vi.mock("wagmi/actions", () => ({
  getConnection: () => ({address: USER_ADDR, chainId: 1}),
}));

vi.mock("wagmi", () => ({
  useAccount: () => ({address: USER_ADDR, isConnected: true, chainId: 1}),
  useConfig: () => ({}),
  useBlock: () => ({
    data: mockBlockTimestamp !== undefined ? {timestamp: mockBlockTimestamp} : undefined,
    refetch: vi.fn(),
  }),
  usePublicClient: () => ({getBlock: vi.fn().mockResolvedValue({timestamp: mockBlockTimestamp ?? 1_800_100_000n})}),
  useWalletClient: () => ({data: undefined}),
  useStorageAt: () => ({data: undefined, error: null, failureReason: null}),
  useReadContract: (arg: {functionName?: string; args?: readonly unknown[]; query?: {enabled?: boolean}}) => {
    if (arg.functionName === "unresolvedPastDueExposure") return mockPastDueResult;
    if (arg.functionName === "pendingSeniorImpairment") return mockPendingImpairmentResult;
    if (arg.functionName === "getUserRequestIdsSlice") return mockRequestIdsSliceResult;
    if (arg.functionName === "convertToAssets") {
      if (arg.query?.enabled === false) {
        return {data: undefined, isError: false, refetch: vi.fn()};
      }
      const shares = typeof arg.args?.[0] === "bigint" ? arg.args[0] : 0n;
      mockEnabledConvertToAssetsCalls.push(shares);
      if (mockFailConvertToAssetsAbove !== null && shares > mockFailConvertToAssetsAbove) {
        return {data: undefined, isError: true, refetch: vi.fn()};
      }
      const value = mockConvertToAssetsOverride
        ? mockConvertToAssetsOverride(shares)
        : (shares * 1_050_000_000_000_000_000n) / 10n ** 24n;
      return {data: value, isError: false, refetch: vi.fn()};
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

function baseProtocolReads() {
  return {
    data: [
      ok(1_050_000_000_000_000_000n), // susdfrRate
      ok(false), // susdfrPaused
      ok(false), // controllerPaused
      ok(21n * 86_400n), // redeemCooldown
      ok(1n * 10n ** 18n), // minRedemptionValue
      ok(false), // queuePaused
      ok(false), // reserveLossLocked
      ok(STAGE2_IMPAIRMENT_SOURCE), // dynamic sUSDfr.impairmentSource() (Stage-2 ConservativeExitImpairmentSource)
      ok(50), // managementFeeBps
      ok(1000), // performanceFeeBps
      ok(1_050_000_000_000_000_000n), // previewRedeem(1e24) conservative rate
    ],
    refetch: vi.fn(),
  };
}

describe("YieldNetworkVaultSurface UI regressions", () => {
  const prevEnabled = process.env.NEXT_PUBLIC_YN_VAULT_ENABLED;
  const prevAddr = process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS;

  beforeEach(() => {
    process.env.NEXT_PUBLIC_YN_VAULT_ENABLED = "true";
    process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS = VAULT_ADDR;
    mockRun.mockReset();
    mockReset.mockReset();
    mockPastDueResult = {data: 0n, error: null, failureReason: null, refetch: vi.fn()};
    mockPendingImpairmentResult = {data: 0n, isError: false, isLoading: false, refetch: vi.fn()};
    mockRequestIdsSliceResult = {data: [], isError: false, isLoading: false, refetch: vi.fn()};
    mockBlockTimestamp = 1_800_100_000n;
    mockConvertToAssetsOverride = null;
    mockEnabledConvertToAssetsCalls.length = 0;
    mockFailConvertToAssetsAbove = null;
  });

  afterEach(() => {
    cleanup();
    if (prevEnabled === undefined) delete process.env.NEXT_PUBLIC_YN_VAULT_ENABLED;
    else process.env.NEXT_PUBLIC_YN_VAULT_ENABLED = prevEnabled;
    if (prevAddr === undefined) delete process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS;
    else process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS = prevAddr;
  });

  it("fails closed on RPC read failures without misreporting Open Access or Awaiting First Deposit ([H-06])", () => {
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) {
        return {data: fns.map(() => fail("RPC 503")), isError: true, isLoading: false, refetch: vi.fn()};
      }
      return {data: [], isError: false, isLoading: false, refetch: vi.fn()};
    };

    render(<YieldNetworkVaultSurface />);
    expect(screen.getByText(/RPC Read Error/i)).toBeTruthy();
    expect(screen.queryByText(/Awaiting First YN Deposit/i)).toBeNull();
    expect(screen.queryByText(/Open Access/i)).toBeNull();
    const submitBtn = screen.getByRole("button", {name: /Loading USDC Allowance|Deposit USDC/i});
    expect((submitBtn as HTMLButtonElement).disabled).toBe(true);
  });

  it("decodes positional RedemptionQueue.request 5-tuple, handles zero-quote USDC & failed queue reads cleanly ([C-01], [H-03], [MEDIUM-01])", () => {
    // getUserRequestIdsSlice returns ascending [45n, 44n, 43n, 42n] -> reversed newest-first to [#42, #43, #44, #45]
    mockRequestIdsSliceResult = {data: [45n, 44n, 43n, 42n], isError: false, isLoading: false, refetch: vi.fn()};
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) {
        return {
          data: [
            ok(10_000_000n * 10n ** 6n),
            ok(false),
            ok(false),
            ok(1_800_000_000n),
            ok(1_807_776_000n),
            ok(1),
            ok([1, 1400, 7_676_000n]),
            ok(100n * 10n ** 6n),
            ok(true),
            ok(52_500n * 10n ** 18n),
            ok(250_000n * 10n ** 6n),
            ok(250_000n * 10n ** 6n),
            ok(5_000n * 10n ** 6n),
            ok(10n ** 18n),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("currentExchangeRate")) return baseProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([10_000n * 10n ** 24n, 10_500n * 10n ** 18n, 10_500n * 10n ** 18n, 0n, 0n, 0n, 0n, 0n, 0n, true, false]),
            ok([500n * 10n ** 6n, 0n, 0n, 0n, false]),
            ok(true),
            ok(4n),
            ok([10_000n * 10n ** 24n, 0n, 500n * 10n ** 6n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      if (fns.includes("request")) {
        return {
          data: [
            // #42: normal settled
            ok([VAULT_ADDR, 0n, 5_000n * 10n ** 18n, 1n, 1_798_000_000n]),
            ok(1_799_814_400n),
            ok([USER_ADDR, 5_000n * 10n ** 24n, 1_798_000_000n, 0n]),
            // #43: dust (< 1e12) -> Claim USDC disabled, Claim USDfr enabled
            ok([VAULT_ADDR, 0n, 500n, 1n, 1_798_000_000n]),
            ok(1_799_814_400n),
            ok([USER_ADDR, 1_000n * 10n ** 24n, 1_798_000_000n, 0n]),
            // #44: settled >= 1e12 BUT controller previewRedeem returns [0n, 0n] (paused/shortfall)
            ok([VAULT_ADDR, 0n, 2_000n * 10n ** 18n, 1n, 1_798_000_000n]),
            ok(1_799_814_400n),
            ok([USER_ADDR, 2_000n * 10n ** 24n, 1_798_000_000n, 0n]),
            // #45: RPC failure on request() -> MUST show "Read Error", NEVER "Completed"!
            fail("RPC timeout"),
            fail("RPC timeout"),
            fail("RPC timeout"),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("previewRedeem")) {
        // CRV-YN-FE-05: previewRedeem is queried ONLY for the 2 claimable rows (#42 and #44), zero dummy calls!
        expect(arg.contracts?.length).toBe(2);
        return {
          data: [
            ok([5_000n * 10n ** 6n, 5_000n * 10n ** 18n]),
            ok([0n, 0n]),
          ],
          refetch: vi.fn(),
        };
      }
      return {data: [], refetch: vi.fn()};
    };

    render(<YieldNetworkVaultSurface />);
    fireEvent.click(screen.getByRole("tab", {name: /3\. Withdraw/i}));

    const claimUsdcBtns = screen.getAllByRole("button", {name: "Claim USDC"}) as HTMLButtonElement[];
    const claimUsdfrBtns = screen.getAllByRole("button", {name: "Claim USDfr"}) as HTMLButtonElement[];

    // #42: both enabled
    expect(claimUsdcBtns[0].disabled).toBe(false);
    expect(claimUsdfrBtns[0].disabled).toBe(false);
    // #43 (dust): USDC disabled, USDfr enabled
    expect(claimUsdcBtns[1].disabled).toBe(true);
    expect(claimUsdfrBtns[1].disabled).toBe(false);
    // #44 (previewRedeem == [0, 0]): explicit prompt to use Claim USDfr, NOT "0.00 USDC (sub-par)"!
    expect(claimUsdcBtns[2].disabled).toBe(true);
    expect(claimUsdfrBtns[2].disabled).toBe(false);
    expect(screen.getByText(/Direct USDC redemption currently unavailable — use Claim USDfr/i)).toBeTruthy();
    expect(screen.queryByText(/0\.00 USDC \(sub-par\)/i)).toBeNull();
    // #45 (RPC error): shows "Read Error", NEVER "Completed"!
    expect(screen.getByText("Read Error")).toBeTruthy();
    expect(screen.queryByText("Completed")).toBeNull();
  });

  it("fails closed on Withdraw when unresolvedPastDueExposure read fails ([HIGH-01])", () => {
    mockPastDueResult = {
      data: undefined,
      error: new Error("upstream RPC failure"),
      failureReason: new Error("upstream RPC failure"),
      refetch: vi.fn(),
    };
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) {
        return {
          data: [
            ok(10_000_000n * 10n ** 6n),
            ok(false),
            ok(false),
            ok(1_800_000_000n),
            ok(1_807_776_000n),
            ok(1),
            ok([1, 1400, 7_676_000n]),
            ok(100n * 10n ** 6n),
            ok(true),
            ok(52_500n * 10n ** 18n),
            ok(250_000n * 10n ** 6n),
            ok(250_000n * 10n ** 6n),
            ok(0n),
            ok(10n ** 18n),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("currentExchangeRate")) return baseProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([10_000n * 10n ** 24n, 10_500n * 10n ** 18n, 10_500n * 10n ** 18n, 0n, 0n, 0n, 0n, 0n, 0n, true, false]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(0n),
            ok([10_000n * 10n ** 24n, 0n, 0n, false]),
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
    expect(screen.getByText(/On-chain withdrawal safety reads failed/i)).toBeTruthy();
    const queueBtn = screen.getByRole("button", {name: /Queue Withdrawal into RedemptionQueue/i}) as HTMLButtonElement;
    expect(queueBtn.disabled).toBe(true);
  });

  it("caps Deposit MAX to remaining TVL headroom and marks tvlCap=0 as Deposits Closed ([H-04], [L-02])", () => {
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) {
        return {
          data: [
            ok(0n),
            ok(false),
            ok(false),
            ok(0n),
            ok(0n),
            ok(0),
            ok([0, 1400, 7_776_000n]),
            ok(1_000n * 10n ** 6n),
            ok(true),
            ok(0n),
            ok(250_000n * 10n ** 6n),
            ok(250_000n * 10n ** 6n),
            ok(0n),
            ok(10n ** 18n),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("currentExchangeRate")) return baseProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, false]),
            ok([0n, 0n, 0n, 0n, true]),
            ok(false),
            ok(0n),
            ok([0n, 0n, 0n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(0n), ok(false)], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };

    render(<YieldNetworkVaultSurface />);
    expect(screen.getByText(/\$0\.00 \(Deposits Closed\)/i)).toBeTruthy();
    const maxBtn = screen.getByRole("button", {name: "MAX"}) as HTMLButtonElement;
    expect(maxBtn.disabled).toBe(true);
  });

  it("v5.0 one-way floor: displays Above-Floor Yield Kept (+$262.00), shows Upside Kept in estimator, and withdraws 100% of activeShares on MAX with zero skimming", () => {
    const active = 10_000n * 10n ** 24n;
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) {
        return {
          data: [
            ok(10_000_000n * 10n ** 6n),
            ok(false),
            ok(false),
            ok(1_800_000_000n),
            ok(1_807_776_000n),
            ok(1),
            ok([1, 1400, 7_000_000n]),
            ok(100n * 10n ** 6n),
            ok(true),
            ok(10_500n * 10n ** 18n),
            ok(250_000n * 10n ** 6n),
            ok(250_000n * 10n ** 6n),
            ok(0n),
            ok(10n ** 18n),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("currentExchangeRate")) return baseProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([active, 10_000n * 10n ** 18n, 10_000n * 10n ** 18n, 0n, 0n, 100n * 10n ** 18n, 362n * 10n ** 18n, 0n, 0n, true, false]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(0n),
            ok([active, 262n * 10n ** 18n, 0n, false]),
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
    expect(screen.getByText("+$262.00")).toBeTruthy();

    // Check Tab 2: Above-Floor Yield Kept card & upside estimator (16.5% APR -> Upside Kept, never Retained!)
    fireEvent.click(screen.getByRole("tab", {name: /2\. 90-Day Floor/i}));
    expect(screen.getByText("Above-Floor Yield Kept")).toBeTruthy();
    expect(screen.getByText("+$262.00")).toBeTruthy();
    expect(screen.getByText(/vs\. Floor \(Nets Cumulatively\)/i)).toBeTruthy();
    const aprInput = screen.getByLabelText(/Assumed sUSDfr Net APR/i) as HTMLInputElement;
    // In the 12%–14% band (13.0% APR), per-tier rows show signed "vs floor" variance (never settled payouts)
    fireEvent.change(aprInput, {target: {value: "13.0"}});
    expect(screen.getByText(/^-\$\d[\d,]*\.\d{2} vs floor$/)).toBeTruthy();
    expect(screen.getByText(/^\+\$\d[\d,]*\.\d{2} vs floor$/)).toBeTruthy();
    expect(screen.queryByText(/\+\$0\.00/i)).toBeNull();
    // 16.5% APR -> positive Cumulative Total "+$X Upside Kept" and zero "Retained"
    fireEvent.change(aprInput, {target: {value: "16.5"}});
    expect(screen.getAllByText(/^\+\$\d[\d,]*\.\d{2} Upside Kept$/).length).toBe(1);
    expect(screen.queryByText(/Retained/i)).toBeNull();

    // Tab 3: MAX withdraws 100% of activeShares (10000) with zero surplus skimming!
    fireEvent.click(screen.getByRole("tab", {name: /3\. Withdraw/i}));
    fireEvent.click(screen.getByRole("button", {name: "MAX"}));
    const input = screen.getByLabelText(/sUSDfr Shares to Queue for Withdrawal/i) as HTMLInputElement;
    expect(input.value).toBe("10000");

    // Clicking MAX + acknowledging + submitting MUST invoke atomic requestWithdrawAll with 0.50% slippage bound ([HIGH-01])
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", {name: /Queue Full Withdrawal \(100%\)/i}));
    expect(mockRun).toHaveBeenCalledTimes(1);
    expect(mockRun.mock.calls[0][0].functionName).toBe("requestWithdrawAll");
    expect(mockRun.mock.calls[0][0].args[0]).toBe((active * 9_950n) / 10_000n);
  });

  it("v5.0 estimator break-even ($100k @ 13.0% pre-launch) avoids +$0.00 drift and Claimable Now shows Read error on shortfall RPC failure", () => {
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) {
        return {
          data: [
            ok(10_000_000n * 10n ** 6n),
            ok(false),
            ok(false),
            ok(0n), // pre-launch -> exact 0 elapsed days (30/30/30)
            ok(0n),
            ok(0),
            ok([0, 1400, 0n]),
            ok(1_000n * 10n ** 6n),
            ok(true),
            ok(0n),
            ok(250_000n * 10n ** 6n),
            ok(250_000n * 10n ** 6n),
            ok(0n),
            ok(10n ** 18n),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("currentExchangeRate")) return baseProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, false]),
            fail("rpc error"), // previewUserShortfall failed while wallet is connected!
            ok(true),
            ok(0n),
            ok([0n, 0n, 0n, false]),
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
    fireEvent.click(screen.getByRole("tab", {name: /2\. 90-Day Floor/i}));
    // Connected wallet with failed previewUserShortfall MUST say "Read error", NEVER "Connect wallet to view"
    expect(screen.getByText("Read error")).toBeTruthy();
    expect(screen.queryByText("Connect wallet to view")).toBeNull();

    const depositInput = screen.getByLabelText(/Deposit \(USDC\)/i) as HTMLInputElement;
    const aprInput = screen.getByLabelText(/Assumed sUSDfr Net APR/i) as HTMLInputElement;
    fireEvent.change(depositInput, {target: {value: "100000"}});
    fireEvent.change(aprInput, {target: {value: "13.0"}});
    expect(screen.getByText("-$82.19 vs floor")).toBeTruthy();
    expect(screen.getByText("+$82.19 vs floor")).toBeTruthy();
    expect(screen.queryByText(/\+\$0\.00/i)).toBeNull();
    expect(screen.queryByText(/Sylva$/)).toBeNull();
  });

  it("v5.0 Option A pre-exemption mode discloses retroactive Points page activation when ynPointsEnabled is false", () => {
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) {
        return {
          data: [
            ok(10_000_000n * 10n ** 6n),
            ok(false),
            ok(false),
            ok(0n),
            ok(0n),
            ok(0),
            ok([0, 1400, 0n]),
            ok(1_000n * 10n ** 6n),
            ok(true),
            ok(0n),
            ok(250_000n * 10n ** 6n),
            ok(250_000n * 10n ** 6n),
            ok(0n),
            ok(10n ** 18n),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("currentExchangeRate")) return baseProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, false]),
            ok([0n, 0n, 0n, 0n, true]),
            ok(true),
            ok(0n),
            ok([0n, 0n, 0n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };

    render(<YieldNetworkVaultSurface ynPointsEnabled={false} />);
    expect(screen.getAllByText(/activates retroactively from deposit once protocol-exemption governance completes/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/rather than directly on the on-chain PointsModule/i)).toBeNull();
  });

  it("keeps MAX withdraw enabled across background above-floor accrual polls and scales surviving principal by lossScaleWad", () => {
    const active = 10_000n * 10n ** 24n;
    let currentAboveFloor = 100n * 10n ** 18n;
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) {
        return {
          data: [
            ok(10_000_000n * 10n ** 6n),
            ok(false),
            ok(false),
            ok(1_800_000_000n),
            ok(1_807_776_000n),
            ok(1),
            ok([1, 1400, 7_000_000n]),
            ok(100n * 10n ** 6n),
            ok(true),
            ok(10_500n * 10n ** 18n),
            ok(250_000n * 10n ** 6n),
            ok(250_000n * 10n ** 6n),
            ok(0n),
            ok(5n * 10n ** 17n), // 0.50e18 lossScaleWad (-50% credit loss)
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("currentExchangeRate")) return baseProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([active, 1_000_000n * 10n ** 18n, 1_000_000n * 10n ** 18n, 0n, 0n, 0n, 0n, 0n, 0n, true, false]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(0n),
            ok([active, currentAboveFloor, 0n, false]),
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
    // Normalized 1,000,000e18 * 0.50e18 lossScaleWad MUST display exact surviving $500,000.00 (not $1,000,000.00!)
    expect(screen.getByText("$500,000.00")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", {name: /3\. Withdraw/i}));
    fireEvent.click(screen.getByRole("button", {name: "MAX"}));
    fireEvent.click(screen.getByRole("checkbox"));

    // Simulate background yield accrual updating aboveFloorYieldUsdfr while activeShares stays anchored
    currentAboveFloor = 150n * 10n ** 18n;
    rerender(<YieldNetworkVaultSurface />);
    const fullBtn = screen.getByRole("button", {name: /Queue Full Withdrawal \(100%\)/i}) as HTMLButtonElement;
    expect(fullBtn.disabled).toBe(false);

    fireEvent.click(fullBtn);
    expect(mockRun).toHaveBeenCalledTimes(1);
    expect(mockRun.mock.calls[0][0].functionName).toBe("requestWithdrawAll");
    expect(mockRun.mock.calls[0][0].args[0]).toBe((active * 9_950n) / 10_000n);
  });

  it("disarms stale atomic MAX when activeShares changes (e.g. new deposit), routing to partial requestWithdraw", () => {
    let active = 1_000n * 10n ** 24n;

    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) {
        return {
          data: [
            ok(10_000_000n * 10n ** 6n),
            ok(false),
            ok(false),
            ok(1_800_000_000n),
            ok(1_807_776_000n),
            ok(1),
            ok([1, 1400, 7_000_000n]),
            ok(100n * 10n ** 6n),
            ok(true),
            ok(100_000n * 10n ** 18n),
            ok(250_000n * 10n ** 6n),
            ok(250_000n * 10n ** 6n),
            ok(0n),
            ok(10n ** 18n),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("currentExchangeRate")) return baseProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([active, 100_000n * 10n ** 18n, 100_000n * 10n ** 18n, 0n, 0n, 0n, 0n, 0n, 0n, true, false]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(0n),
            ok([active, 0n, 0n, false]),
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
    fireEvent.click(screen.getByRole("button", {name: "MAX"}));
    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByRole("button", {name: /Queue Full Withdrawal \(100%\)/i})).toBeTruthy();

    // A new $100k deposit lands (in Tab 1 or another browser tab), increasing activeShares
    active = 96_238n * 10n ** 24n;
    rerender(<YieldNetworkVaultSurface />);

    // Atomic MAX MUST immediately disarm; submit MUST use exact partial requestWithdraw(1,000e24), NOT requestWithdrawAll!
    const partialBtn = screen.getByRole("button", {name: /Queue Withdrawal into RedemptionQueue/i}) as HTMLButtonElement;
    expect(partialBtn.disabled).toBe(false);
    fireEvent.click(partialBtn);
    expect(mockRun).toHaveBeenCalledTimes(1);
    expect(mockRun.mock.calls[0][0].functionName).toBe("requestWithdraw");
    expect(mockRun.mock.calls[0][0].args[0]).toBe(1_000n * 10n ** 24n);
  });

  it("YN-01 (D094a): renders fresh $1,000 post-term deposit as $1,000.00 (not $800.00) when historical lossScaleWad is 0.8e18", () => {
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) {
        return {
          data: [
            ok(10_000_000n * 10n ** 6n),
            ok(false),
            ok(false),
            ok(1_790_000_000n),
            ok(1_797_776_000n),
            ok(4), // programState === 4 (Finalized / post-term)
            ok([0, 0, 0n]),
            ok(100n * 10n ** 6n),
            ok(false),
            ok(100_000n * 10n ** 18n),
            ok(100_000n * 10n ** 6n),
            ok(100_000n * 10n ** 6n),
            ok(0n),
            ok(800_000_000_000_000_000n), // 0.8e18 historical lossScaleWad
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("currentExchangeRate")) return baseProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            // Post-term fresh $1,000 deposit: activePrincipal18 = 1000e18 (raw unscaled), depositedBasis18 = 1000e18, programSettled = true (index 10)
            ok([
              952_380_952_380_952_380_952_380_952n,
              1_000n * 10n ** 18n,
              1_000n * 10n ** 18n,
              0n,
              0n,
              0n,
              0n,
              0n,
              0n,
              true,
              true, // programSettled (index 10)
            ]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(0n),
            ok([952_380_952_380_952_380_952_380_952n, 0n, 0n, true]),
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
    expect(screen.getByText("Post-term deposit basis (unscaled)")).toBeTruthy();
    expect(screen.getByText("$1,000.00")).toBeTruthy();
    expect(screen.queryByText("$800.00")).toBeNull();
  });

  it("H-02 (YN-01 / D094a): keeps unsettled Day 90+ in-term depositor at loss-scaled $800.00 instead of jumping to $1,000.00", () => {
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) {
        return {
          data: [
            ok(10_000_000n * 10n ** 6n),
            ok(false),
            ok(false),
            ok(1_790_000_000n),
            ok(1_797_776_000n),
            ok(4), // Day 90+ (programState === 4), pre-finalization / user unsettled
            ok([0, 0, 0n]),
            ok(100n * 10n ** 6n),
            ok(false),
            ok(100_000n * 10n ** 18n),
            ok(100_000n * 10n ** 6n),
            ok(100_000n * 10n ** 6n),
            ok(0n),
            ok(800_000_000_000_000_000n), // 0.8e18 Layer-3 lossScaleWad
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("currentExchangeRate")) return baseProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            // In-term depositor at Day 90 before settlement: activePrincipal18 = 1000e18, depositedBasis18 = 1000e18, programSettled = false (index 10)
            ok([
              952_380_952_380_952_380_952_380_952n,
              1_000n * 10n ** 18n,
              1_000n * 10n ** 18n,
              0n,
              0n,
              30n * 10n ** 18n,
              25n * 10n ** 18n,
              0n,
              0n,
              true,
              false, // programSettled === false! (index 10)
            ]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(0n),
            ok([952_380_952_380_952_380_952_380_952n, 0n, 0n, false]),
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
    expect(screen.getByText("Surviving principal basis (loss-adjusted)")).toBeTruthy();
    expect(screen.getByText("$800.00")).toBeTruthy();
    expect(screen.queryByText(/excludes post-term scaling/i)).toBeNull();
  });

  it("L-01 (YN-02): gates wholeWithdrawAssetsRead on parsedWithdrawShares <= netWithdrawableShares so oversized input never triggers overflowing convertToAssets RPC", () => {
    const netShares = 1_000n * 10n ** 24n;
    mockFailConvertToAssetsAbove = netShares;
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) {
        return {
          data: [
            ok(10_000_000n * 10n ** 6n),
            ok(false),
            ok(false),
            ok(1_800_000_000n),
            ok(1_807_776_000n),
            ok(1),
            ok([1, 1400, 7_000_000n]),
            ok(100n * 10n ** 6n),
            ok(false),
            ok(100_000n * 10n ** 18n),
            ok(250_000n * 10n ** 6n),
            ok(250_000n * 10n ** 6n),
            ok(0n),
            ok(10n ** 18n),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("currentExchangeRate")) return baseProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([netShares, 1_000n * 10n ** 18n, 1_000n * 10n ** 18n, 0n, 0n, 0n, 0n, 0n, 0n, true, false]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(0n),
            ok([netShares, 0n, 0n, false]),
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
    mockEnabledConvertToAssetsCalls.length = 0;

    // Enter an oversized amount (far above netWithdrawableShares = 1,000 sUSDfr, even exceeding uint256!)
    const input = screen.getByPlaceholderText("0.0000");
    fireEvent.change(input, {target: {value: "99999999999999999999999999999999999999999999999999999999"}});

    // Must show exact balance-exceeded message, NOT RPC failure, and MUST NOT call convertToAssets for oversized shares!
    expect(screen.getByText("Amount exceeds your active sUSDfr balance.")).toBeTruthy();
    expect(screen.queryByText(/On-chain withdrawal safety reads failed/i)).toBeNull();
    expect(mockEnabledConvertToAssetsCalls.some((s) => s > netShares)).toBe(false);
  });

  it("YN-02 (D068): uses whole-position convertToAssets so exact minRedemptionValue boundary enables MAX queue and suppresses dust exit", () => {
    // 1-share susdfrRate = 1.05e18 -> (shares * susdfrRate) / 1e24 floors to minRedemptionValue - 1 wei,
    // while single-step whole-position sUSDfr.convertToAssets(shares) equals exact minRedemptionValue (1e18).
    const minVal = 1_000_000_000_000_000_000n;
    const boundaryShares = 952_380_952_380_952_380_952_380n; // floor(boundaryShares * 1.05e18 / 1e24) === 999_999_999_999_999_999n (< 1e18)
    expect((boundaryShares * 1_050_000_000_000_000_000n) / 10n ** 24n).toBe(minVal - 1n);
    mockConvertToAssetsOverride = (shares) => (shares === boundaryShares ? minVal : 0n);

    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) {
        return {
          data: [
            ok(10_000_000n * 10n ** 6n),
            ok(false),
            ok(false),
            ok(1_800_000_000n),
            ok(1_807_776_000n),
            ok(1),
            ok([1, 1400, 7_000_000n]),
            ok(100n * 10n ** 6n),
            ok(false),
            ok(100_000n * 10n ** 18n),
            ok(250_000n * 10n ** 6n),
            ok(250_000n * 10n ** 6n),
            ok(0n),
            ok(10n ** 18n),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("currentExchangeRate")) return baseProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([boundaryShares, minVal, minVal, 0n, 0n, 0n, 0n, 0n, 0n, true, false]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(0n),
            ok([boundaryShares, 0n, 0n, false]),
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
    // Dust direct-exit MUST be suppressed because whole-position convertToAssets == minRedemptionValue
    expect(screen.queryByRole("button", {name: /Withdraw Dust/i})).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "MAX"}));
    fireEvent.click(screen.getByRole("checkbox"));
    const fullBtn = screen.getByRole("button", {name: /Queue Full Withdrawal \(100%\)/i}) as HTMLButtonElement;
    expect(fullBtn.disabled).toBe(false);
  });

  it("YN-03 (D012 + D070): renders zero definite false labels across all 4 partial-RPC failures and unavailable block clock", () => {
    mockBlockTimestamp = undefined;
    mockRequestIdsSliceResult = {data: [77n], isError: false, isLoading: false, refetch: vi.fn()};
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) {
        return {
          data: [
            ok(10_000_000n * 10n ** 6n), // nonzero tvlCapUsdc
            ok(true), // allowlistEnabled === true
            ok(false),
            ok(1_800_000_000n),
            ok(1_807_776_000n),
            ok(1), // active programState (1..3)
            fail("currentFloorTier RPC error"), // (2) failed currentFloorTier -> MUST NOT render "Ended"
            ok(100n * 10n ** 6n),
            ok(false),
            ok(100_000n * 10n ** 18n),
            fail("activeTvlUsdc RPC error"), // (1) undefined activeTvlUsdc -> MUST NOT render "0.0% used"
            ok(250_000n * 10n ** 6n),
            ok(0n),
            ok(10n ** 18n),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("currentExchangeRate")) return baseProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([1_000n * 10n ** 24n, 1_000n * 10n ** 18n, 1_000n * 10n ** 18n, 0n, 0n, 0n, 0n, 0n, 0n, true, false]),
            ok([0n, 0n, 0n, 0n, false]),
            fail("isUserAllowlisted RPC error"), // (4) undefined isUserAllowlisted -> MUST NOT render "Not Allowlisted"
            ok(1n),
            ok([1_000n * 10n ** 24n, 0n, 0n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      if (fns.includes("request")) {
        return {
          data: [
            // Pending request with known eligibleAt while chainNowSec is undefined -> (3) MUST NOT render "Cooling Down"
            ok([VAULT_ADDR, 1_000n * 10n ** 24n, 0n, 0n, 1_800_000_000n]),
            ok(1_801_814_400n),
            ok([USER_ADDR, 1_000n * 10n ** 24n, 1_800_000_000n, 0n]),
          ],
          refetch: vi.fn(),
        };
      }
      return {data: [], refetch: vi.fn()};
    };

    render(<YieldNetworkVaultSurface />);
    // (1) Never "0.0% used" when activeTvlUsdc failed
    expect(screen.queryByText(/0\.0% used/i)).toBeNull();
    // (2) Never "Ended" or "Ended remaining" when programState is active and currentFloorTier failed
    expect(screen.queryByText(/^Ended$/)).toBeNull();
    expect(screen.queryByText(/Ended remaining/i)).toBeNull();
    // (4) Never "Not Allowlisted" when isUserAllowlisted read failed
    expect(screen.queryByText(/^Not Allowlisted$/)).toBeNull();
    // D012: Estimator tab with latestBlock = undefined renders explicit unavailable-clock qualifier
    fireEvent.click(screen.getByRole("tab", {name: /2\. 90-Day Floor/i}));
    expect(screen.getByText(/Illustrative 90-day full-term preview \(live clock unavailable\)/i)).toBeTruthy();
    expect(screen.queryByText(/90\.0 Remaining Program Days/i)).toBeNull();

    // (3) Check Withdraw tab: pending request with undefined chainNowSec MUST NOT claim "Cooling Down"
    fireEvent.click(screen.getByRole("tab", {name: /3\. Withdraw/i}));
    expect(screen.queryByText(/^Cooling Down$/)).toBeNull();
    expect(screen.getByText(/^Checking…$/)).toBeTruthy();
  });

  it("YN-03 (D070): displays explicit Min received (0.50% slippage) and Sub-par (<99.5% of par) warning in claim table", () => {
    mockRequestIdsSliceResult = {data: [88n], isError: false, isLoading: false, refetch: vi.fn()};
    mockReadsHandler = (arg) => {
      const fns = (arg.contracts ?? []).map((c) => c.functionName);
      if (fns.includes("tvlCapUsdc")) {
        return {
          data: [
            ok(10_000_000n * 10n ** 6n),
            ok(false),
            ok(false),
            ok(1_800_000_000n),
            ok(1_807_776_000n),
            ok(1),
            ok([1, 1400, 7_676_000n]),
            ok(100n * 10n ** 6n),
            ok(false),
            ok(52_500n * 10n ** 18n),
            ok(250_000n * 10n ** 6n),
            ok(250_000n * 10n ** 6n),
            ok(0n),
            ok(10n ** 18n),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("currentExchangeRate")) return baseProtocolReads();
      if (fns.includes("previewUserShortfall")) {
        return {
          data: [
            ok([1_000n * 10n ** 24n, 1_000n * 10n ** 18n, 1_000n * 10n ** 18n, 0n, 0n, 0n, 0n, 0n, 0n, true, false]),
            ok([0n, 0n, 0n, 0n, false]),
            ok(true),
            ok(1n),
            ok([1_000n * 10n ** 24n, 0n, 0n, false]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("isJurisdictionBlocked")) {
        return {data: [ok(500_000n * 10n ** 6n), ok(500_000n * 10n ** 6n), ok(false)], refetch: vi.fn()};
      }
      if (fns.includes("request")) {
        return {
          data: [
            ok([VAULT_ADDR, 0n, 1_000n * 10n ** 18n, 1n, 1_798_000_000n]),
            ok(1_799_814_400n),
            ok([USER_ADDR, 1_000n * 10n ** 24n, 1_798_000_000n, 0n]),
          ],
          refetch: vi.fn(),
        };
      }
      if (fns.includes("previewRedeem")) {
        // Sub-par quote: 980.00 USDC for 1,000.00 USDfr (< 99.5% of par); minUsdcOut = floor(980 * 0.995) = 975.10 USDC
        return {data: [ok([980_000_000n, 1_000n * 10n ** 18n])], refetch: vi.fn()};
      }
      return {data: [], refetch: vi.fn()};
    };

    render(<YieldNetworkVaultSurface />);
    fireEvent.click(screen.getByRole("tab", {name: /3\. Withdraw/i}));
    expect(screen.getByText(/Sub-par \(<99\.5% of par\)/i)).toBeTruthy();
    expect(screen.getByText(/Min received \(0\.50% slippage\): 975\.10? USDC/i)).toBeTruthy();
  });
});
