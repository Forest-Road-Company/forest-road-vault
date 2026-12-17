import {readFileSync} from "node:fs";
import path from "node:path";
import {cleanup, render, screen, waitFor, within} from "@testing-library/react";
import {encodeFunctionData, multicall3Abi, type Address, type Hex} from "viem";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {resolveFacilityPrincipal} from "@/lib/book";
import {
  BOOK_FACILITIES_MULTICALL_BATCH_SIZE,
  buildBookFacilityContracts,
  decodeBookFacilities,
  useBookFacilities,
} from "@/components/app/useBookFacilities";
import {
  RPC_PROXY_MAX_CALL_DATA_BYTES,
  RPC_PROXY_MAX_MULTICALL_CALLS,
} from "@/lib/rpcProxy.server";

const E18 = 10n ** 18n;
const E24 = 10n ** 24n;
const NOW = 1_800_000_000;

const dashState = vi.hoisted(() => ({
  custodyShortfall: 0n,
  observedLiveUsdc: 203_420_467_390n,
  observedRecordedUsdc: 203_420_467_390n,
  isSettling: false,
  settlementBudgetRemaining: 0n,
  availableLiquidity: 120_000n * 10n ** 18n,
  totalRequests: 24n,
  queuePhysicalSusdfr: 69_918_983_954_000_000_000_000_000_000n,
  queuePhysicalUsdfr: 1_635_678_702_000_000_000_000n,
  queueAtomicPhysicalUsdfr: null as bigint | null,
  queueClaimantUsdfr: 1_635_678_702_000_000_000_000n,
  queueReconcileBatchSize: undefined as number | undefined,
  multicallBlock: 26_584_271n,
  bookFacilityResults: undefined as readonly {status: "success" | "failure"; result?: unknown}[] | undefined,
}));

vi.mock("@/config/contracts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/config/contracts")>();
  return {
    ...actual,
    CHAIN_ID: 1,
    IS_MAINNET: true,
    SUPPORTS_VAULT_FEE_ACCOUNTING: true,
    CONTRACTS: {
      ...actual.CONTRACTS,
      USDfr: "0xcc07e7c4e5e35affd47b351e420a22c667d7f83d",
      sUSDfr: "0xAF559d1D59B33ca4b950AB2091372Af8a773E234",
      ReserveManager: "0x8317736611B542DDb4A820fE344b621A904BdD48",
      MintRedeemController: "0x50aC018eb6400F247ffe0fa7F1D4e0e900CdB47C",
      RedemptionQueue: "0xa3a91Cf083B76bCc1a963C81A2977c8F7350d1f8",
      CuratorModule: "0x4a9996d51e54a0214e6e8b8a1058326a7c5e1000",
      CollateralRegistry: "0x5a9996d51e54a0214e6e8b8a1058326a7c5e2000",
      ClaimBridge: "0x6a9996d51e54a0214e6e8b8a1058326a7c5e3000",
      sGROVE: "0x7a9996d51e54a0214e6e8b8a1058326a7c5e4000",
      WaterfallEngine: "0x8a9996d51e54a0214e6e8b8a1058326a7c5e5000",
      LoanNFT: "0x9a9996d51e54a0214e6e8b8a1058326a7c5e6000",
    },
  };
});

function buildHeadline(length: number) {
  const rows: Array<{status: "success"; result: unknown}> = Array.from({length}, () => ({
    status: "success",
    result: undefined,
  }));
  const deployed = 11_069_917_245_467_000_000_000_000n;
  const idle = 203_420_467_390_000_000_000_000n;
  const backing = deployed + idle;
  rows[0] = {status: "success", result: backing};
  rows[1] = {status: "success", result: backing};
  rows[2] = {status: "success", result: idle};
  rows[3] = {status: "success", result: deployed};
  rows[4] = {status: "success", result: 10_000_000n * E18};
  rows[5] = {status: "success", result: 9_500_000n * E24};
  rows[6] = {status: "success", result: 1_052_631_578_947_368_421n};
  rows[7] = {status: "success", result: deployed};
  rows[8] = {status: "success", result: 16n};
  rows[9] = {status: "success", result: 10_000n * E18};
  rows[10] = {status: "success", result: 10_000n * E18};
  rows[11] = {status: "success", result: 12n};
  rows[12] = {status: "success", result: BigInt(NOW + 3_600)};
  rows[13] = {status: "success", result: 69_918_983_954_000_000_000_000_000_000n};
  rows[14] = {status: "success", result: dashState.availableLiquidity};
  rows[15] = {status: "success", result: dashState.totalRequests};
  rows[16] = {status: "success", result: 1n};
  rows[17] = {status: "success", result: 1_000n};
  rows[18] = {status: "success", result: "0x1111111111111111111111111111111111111111"};
  // Pool balances (Classes 1..5): Class 2 = $500,000, Class 5 = $1.00
  rows[19] = {status: "success", result: 0n};
  rows[20] = {status: "success", result: 500_000n * E18};
  rows[21] = {status: "success", result: 0n};
  rows[22] = {status: "success", result: 0n};
  rows[23] = {status: "success", result: 1n * E18};
  // Origination fee bps (Classes 1..5)
  rows[24] = {status: "success", result: 200n};
  rows[25] = {status: "success", result: 200n};
  rows[26] = {status: "success", result: 200n};
  rows[27] = {status: "success", result: 200n};
  rows[28] = {status: "success", result: 200n};
  // Atomic backing invariant & lock
  rows[29] = {status: "success", result: backing};
  rows[30] = {status: "success", result: backing - dashState.custodyShortfall};
  rows[31] = {status: "success", result: false};
  // Index 32: Multicall3.getBlockNumber()
  rows[32] = {status: "success", result: dashState.multicallBlock};
  // Indices 33-34: idleCustodyShortfall() (18d), observeIdleUSDC() -> [recorded (6d), live (6d), shortfall (6d)] (ReserveManager.sol:218)
  rows[33] = {status: "success", result: dashState.custodyShortfall};
  rows[34] = {
    status: "success",
    result: [
      dashState.observedRecordedUsdc,
      dashState.observedLiveUsdc,
      dashState.custodyShortfall / 10n ** 12n,
    ],
  };
  // Indices 35-36: isSettling(), settlementBudgetRemaining()
  rows[35] = {status: "success", result: dashState.isSettling};
  rows[36] = {status: "success", result: dashState.settlementBudgetRemaining};
  // Indices 37-38: queue physical sUSDfr & USDfr balances
  rows[37] = {status: "success", result: dashState.queuePhysicalSusdfr};
  rows[38] = {status: "success", result: dashState.queuePhysicalUsdfr};
  // Indices 39-43: firstLossTarget(1..5)
  rows[39] = {status: "success", result: 10_000_000n * E18};
  rows[40] = {status: "success", result: 10_000_000n * E18};
  rows[41] = {status: "success", result: 10_000_000n * E18};
  rows[42] = {status: "success", result: 10_000_000n * E18};
  rows[43] = {status: "success", result: 10_000_000n * E18};
  // Indices 44-48: requiredFirstLoss(1..5)
  rows[44] = {status: "success", result: 0n};
  rows[45] = {status: "success", result: 5_848_279_240_000_000_000_000_000n};
  rows[46] = {status: "success", result: 0n};
  rows[47] = {status: "success", result: 0n};
  rows[48] = {status: "success", result: 5_221_638_000_000_000_000_000_000n};
  // Indices 49-53: headroom(1..5)
  rows[49] = {status: "success", result: 0n};
  rows[50] = {status: "success", result: 0n};
  rows[51] = {status: "success", result: 0n};
  rows[52] = {status: "success", result: 0n};
  rows[53] = {status: "success", result: 0n};
  // Indices 54-58: unresolvedDefaults(1..5)
  rows[54] = {status: "success", result: 0n};
  rows[55] = {status: "success", result: 0n};
  rows[56] = {status: "success", result: 0n};
  rows[57] = {status: "success", result: 0n};
  rows[58] = {status: "success", result: 0n};
  return rows;
}

vi.mock("wagmi", () => ({
  useBlockNumber: () => ({data: 99_999_999n}),
  useReadContracts: ({
    contracts,
    batchSize,
  }: {
    contracts: Array<{functionName?: string}>;
    batchSize?: number;
  }) => {
    if (contracts.length >= 59) {
      return {data: buildHeadline(contracts.length)};
    }
    // H-01: Atomic queue USDfr custody + claimant requests multicall (USDfr.balanceOf + request(0..23))
    if (
      contracts.length > 1 &&
      contracts[0]?.functionName === "balanceOf" &&
      contracts[1]?.functionName === "request"
    ) {
      dashState.queueReconcileBatchSize = batchSize;
      const atomicBalance = dashState.queueAtomicPhysicalUsdfr ?? dashState.queuePhysicalUsdfr;
      return {
        data: [
          {status: "success", result: atomicBalance},
          ...contracts.slice(1).map((_, idx) => ({
            status: "success",
            result: [
              "0x1111111111111111111111111111111111111111",
              idx === 0 ? 69_918_983_954_000_000_000_000_000_000n : 0n,
              idx === 0 ? dashState.queueClaimantUsdfr : 0n,
              0n,
              BigInt(NOW - 10_000),
            ],
          })),
        ],
      };
    }
    if (
      contracts.length > 0 &&
      contracts[0]?.functionName === "getCurrentBlockTimestamp" &&
      dashState.bookFacilityResults !== undefined
    ) {
      return {data: dashState.bookFacilityResults, error: null, failureReason: null};
    }
    return {data: undefined};
  },
  useReadContract: ({functionName}: {functionName: string}) =>
    functionName === "unresolvedPastDueExposure"
      ? {data: 0n, error: null}
      : {data: undefined, error: null},
  useStorageAt: () => ({data: undefined}),
}));
vi.mock("@/components/app/useBookEconomics", () => ({useBookEconomics: () => ({metrics: undefined})}));
vi.mock("@/components/app/useCollateralValue", () => ({useCollateralValue: () => ({metrics: undefined})}));
vi.mock("@/components/app/useNowSeconds", () => ({useNowSeconds: () => NOW}));

import {
  buildQueueReconcileContracts,
  QUEUE_RECONCILE_MULTICALL_BATCH_SIZE,
  TransparencyDashboard,
} from "@/components/app/TransparencyDashboard";

describe("Batch 1 Audit Remediation — WEB-05, WEB-06, WEB-07, WEB-08, WEB-10, WEB-11, WEB-12, D060, DOC-05", () => {
  beforeEach(() => {
    dashState.custodyShortfall = 0n;
    dashState.observedLiveUsdc = 203_420_467_390n;
    dashState.observedRecordedUsdc = 203_420_467_390n;
    dashState.isSettling = false;
    dashState.settlementBudgetRemaining = 0n;
    dashState.availableLiquidity = 120_000n * E18;
    dashState.totalRequests = 24n;
    dashState.queuePhysicalSusdfr = 69_918_983_954_000_000_000_000_000_000n;
    dashState.queuePhysicalUsdfr = 1_635_678_702_000_000_000_000n;
    dashState.queueAtomicPhysicalUsdfr = null;
    dashState.queueClaimantUsdfr = 1_635_678_702_000_000_000_000n;
    dashState.queueReconcileBatchSize = undefined;
    dashState.multicallBlock = 26_584_271n;

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          asOfBlock: "26584271",
          revenue: {
            originationFees: "216531938200000000000000",
            interestFees: "24765519290882188451510",
            performanceFees: "0",
            managementFees: "0",
          },
          seniorIncome: "222889673617939696063592",
          seniorIncomeBreakdown: {
            legacyDelivered: "0",
            materializedDelivered: "222889673617939696063592",
            totalDelivered: "222889673617939696063592",
            unissuedSenior: "3270835000000000000000",
            unissuedInterestFees: "25128950000000000000000",
            cumulativeAccruedSenior: "226160508617939696063592",
          },
          credit: {
            fundedPrincipal: "10826596910000000000000000",
            netLoss: "0",
            rateBps: "0",
            byClass: [
              {classId: 1, fundedPrincipal: "0", netLoss: "0", rateBps: null},
              {classId: 2, fundedPrincipal: "5605000000000000000000000", netLoss: "0", rateBps: "0"},
              {classId: 3, fundedPrincipal: "0", netLoss: "0", rateBps: null},
              {classId: 4, fundedPrincipal: "0", netLoss: "0", rateBps: null},
              {classId: 5, fundedPrincipal: "5221596910000000000000000", netLoss: "0", rateBps: "0"},
            ],
          },
        }),
        {status: 200, headers: {"content-type": "application/json"}},
      ),
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("WEB-05 (D017): fails closed on V2 mainnet when accruedDebt fails or known===false, and preserves DA001 principal=0 with frozen interest", () => {
    // Failed accruedDebt read on mainnet MUST fail closed (null), NEVER substitute deployedTo!
    expect(
      resolveFacilityPrincipal({
        accruedEntry: {status: "failure"},
        deployed: 527_730_000_000_000_000n,
        isMainnet: true,
      }),
    ).toBeNull();

    // known === false with non-zero deployedTo on mainnet MUST fail closed (null)
    expect(
      resolveFacilityPrincipal({
        accruedEntry: {status: "success", result: {principal: 500_000n * E18, known: false}},
        deployed: 500_000n * E18,
        isMainnet: true,
      }),
    ).toBeNull();

    // DA001 payoff window: principal = 0n, frozen accrued interest = 0.527730e18, known = true -> MUST return 0n
    expect(
      resolveFacilityPrincipal({
        accruedEntry: {status: "success", result: {principal: 0n, accruedInterest: 527_730_000_000_000_000n, known: true}},
        deployed: 527_730_000_000_000_000n,
        isMainnet: true,
      }),
    ).toBe(0n);

    // decodeBookFacilities also fails closed (facilities === null) on mainnet when any loan's accruedDebt fails
    const decoded = decodeBookFacilities(
      1n,
      false,
      [
        {status: "success", result: 1_800_000_000n},
        {status: "success", result: {principal: 100n * E18, interestRateBps: 1_200n, state: 1, ltvBps: 7_000n, classId: 2n}},
        {status: "success", result: 100n * E18},
        {status: "failure"},
        {status: "success", result: [0n, 0n, 0n, false]},
      ],
      true,
    );
    expect(decoded.facilities).toBeNull();
  });

  it("WEB-12 (R044a): chunks 45 synthetic facilities cleanly below RPC proxy 32,768B calldata and 160-call limits", () => {
    const contracts = buildBookFacilityContracts(45n);
    expect(contracts).toHaveLength(1 + 45 * 4); // 181 calls total -> exceeds 160 in a single batch

    // Mirror viem's multicall batchSize chunker (sums inner callData byte lengths up to batchSize)
    const chunks: Array<Array<{target: Address; allowFailure: boolean; callData: Hex}>> = [];
    let current: Array<{target: Address; allowFailure: boolean; callData: Hex}> = [];
    let currentInnerBytes = 0;

    for (const c of contracts) {
      const callData = encodeFunctionData({
        abi: c.abi,
        functionName: c.functionName,
        args: "args" in c ? c.args : undefined,
      } as never);
      const byteLen = (callData.length - 2) / 2;
      if (current.length > 0 && currentInnerBytes + byteLen > BOOK_FACILITIES_MULTICALL_BATCH_SIZE) {
        chunks.push(current);
        current = [];
        currentInnerBytes = 0;
      }
      current.push({target: c.address, allowFailure: true, callData});
      currentInnerBytes += byteLen;
    }
    if (current.length > 0) chunks.push(current);

    expect(BOOK_FACILITIES_MULTICALL_BATCH_SIZE).toBe(3_460);
    expect(chunks.length).toBe(2);
    // I-01: Batch 1 holds timestamp + 24 complete facilities (97 calls), Batch 2 holds 21 complete facilities (84 calls);
    // never splits Facility #25 (or any facility) across two multicall batches.
    expect(chunks[0]).toHaveLength(1 + 24 * 4);
    expect(chunks[1]).toHaveLength(21 * 4);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(RPC_PROXY_MAX_MULTICALL_CALLS);
      const outerCalldata = encodeFunctionData({
        abi: multicall3Abi,
        functionName: "aggregate3",
        args: [chunk],
      });
      const outerBytes = (outerCalldata.length - 2) / 2;
      expect(outerBytes).toBeLessThanOrEqual(RPC_PROXY_MAX_CALL_DATA_BYTES);
    }
  });

  it("H-01: batches USDfr.balanceOf(RedemptionQueue) + request(0..99) atomically within /api/rpc limits and eliminates cross-block false insolvency", async () => {
    // 100 queued requests -> 101 calls (balanceOf + request(0..99)) MUST fit in ONE Multicall3 chunk at batchSize=4_000
    const reconcileContracts = buildQueueReconcileContracts(100n);
    expect(reconcileContracts).toHaveLength(101);
    expect(reconcileContracts[0].functionName).toBe("balanceOf");
    expect(reconcileContracts[1].functionName).toBe("request");
    expect(QUEUE_RECONCILE_MULTICALL_BATCH_SIZE).toBe(4_000);

    let innerBytes = 0;
    const calls = reconcileContracts.map((c) => {
      const callData = encodeFunctionData({
        abi: c.abi,
        functionName: c.functionName,
        args: c.args,
      } as never);
      innerBytes += (callData.length - 2) / 2;
      return {target: c.address, allowFailure: true, callData};
    });
    expect(innerBytes).toBeLessThanOrEqual(QUEUE_RECONCILE_MULTICALL_BATCH_SIZE);
    expect(calls.length).toBeLessThanOrEqual(RPC_PROXY_MAX_MULTICALL_CALLS);
    const outerCalldata = encodeFunctionData({
      abi: multicall3Abi,
      functionName: "aggregate3",
      args: [calls],
    });
    expect((outerCalldata.length - 2) / 2).toBeLessThanOrEqual(RPC_PROXY_MAX_CALL_DATA_BYTES);

    // Simulate cross-block race: headline multicall saw stale lower USDfr balance (block B),
    // while atomic queue reconcile batch at block B+1 saw both balanceOf and request(0..23) increase together.
    dashState.queuePhysicalUsdfr = 500n * E18; // stale block B headline read (below claimant sum!)
    dashState.queueAtomicPhysicalUsdfr = 1_635_678_702_000_000_000_000n; // block B+1 atomic balanceOf
    dashState.queueClaimantUsdfr = 1_635_678_702_000_000_000_000n; // block B+1 atomic request(0..23) sum

    render(<TransparencyDashboard />);
    expect(dashState.queueReconcileBatchSize).toBe(4_000);
    // ZERO false insolvency / reconciliation warning despite stale headline balance!
    expect(screen.queryByText(/Queue USDfr custody reconciliation item/i)).not.toBeInTheDocument();
    // Displayed Queue USDfr custody comes from the atomic batch, matching Claimable USDfr (claimants)
    expect(screen.getByText("Queue USDfr custody").nextElementSibling).toHaveTextContent("1,635.6787 USDfr");
    await waitFor(() => {
      expect(screen.getAllByText(/Cached event history/i).length).toBeGreaterThanOrEqual(2);
    });
  });

  it("WEB-07, WEB-08, WEB-10, WEB-11, WEB-12, D060: renders custody shortfall alert, settling budget vs cap, 5 curator classes, +1 wei queue surplus, and honest provenance", async () => {
    dashState.custodyShortfall = 5_000n * E18;
    dashState.observedLiveUsdc = 198_420_467_390n;
    dashState.isSettling = true;
    dashState.settlementBudgetRemaining = 110_000n * E18;
    dashState.availableLiquidity = 120_000n * E18;
    // +1 wei synthetic direct USDfr donation into RedemptionQueue above claimant sum
    dashState.queuePhysicalUsdfr = dashState.queueClaimantUsdfr + 1n;

    render(<TransparencyDashboard />);

    // WEB-10 (D064) & L-04: Recorded idle USDC label, physical live USDC (index 1 of observeIdleUSDC), custody shortfall banner, deployed-credit-with-accrued-interest denominators
    expect(screen.getByText("Recorded idle USDC")).toBeInTheDocument();
    expect(screen.getByText("Physical USDC custody").nextElementSibling).toHaveTextContent("$198,420.46");
    expect(screen.getByRole("alert")).toHaveTextContent(/Custody shortfall detected.*\$5,000/i);
    expect(screen.getAllByText(/of deployed credit \(incl\. accrued interest\)/i).length).toBeGreaterThanOrEqual(2);

    // WEB-11 (D066): Settling epoch shows BOTH Remaining epoch budget ($110,000) and Current epoch liquidity cap ($120,000)
    expect(screen.getByText("Remaining epoch budget").nextElementSibling).toHaveTextContent("$110,000");
    expect(screen.getByText("Current epoch liquidity cap").nextElementSibling).toHaveTextContent("$120,000");

    // WEB-08 (D049): Per-class Curator first-loss panel shows all 5 classes separately with exact Class 2 & Class 5 figures
    const c2Row = screen.getByRole("row", {name: /Class 2/});
    expect(c2Row).toHaveTextContent("$500,000");
    expect(c2Row).toHaveTextContent("$5,848,279.24");
    expect(c2Row).toHaveTextContent("$10,000,000");
    expect(within(c2Row).getAllByText("$0").length).toBeGreaterThanOrEqual(1);
    const c5Row = screen.getByRole("row", {name: /Class 5/});
    expect(c5Row).toHaveTextContent("$1");
    expect(c5Row).toHaveTextContent("$5,221,638");
    expect(c5Row).toHaveTextContent("$10,000,000");

    // D060 (DOC-28): +1 wei direct USDfr donation to RedemptionQueue flagged as reconciliation item
    expect(screen.getByText(/Queue USDfr custody reconciliation item: \+1 wei/i)).toBeInTheDocument();

    // WEB-12 (R044a): No blanket "Live read" badge or "Every figure on this page is a direct contract read"; pinned multicall block shown
    expect(screen.queryByText(/^Live read$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Every figure on this page is a direct contract read/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Multicall snapshot block/i)).toBeInTheDocument();
    expect(screen.getByText(/26,584,271/)).toBeInTheDocument();

    // WEB-07 (D044) & WEB-04: Wait for /api/transparency/history to populate Cached event history panels
    await waitFor(() => {
      expect(screen.getAllByText(/Cached event history/i).length).toBeGreaterThanOrEqual(2);
    });
    expect(screen.getByText(/Cumulative realized credit loss \(principal & accrued interest written down\)/i)).toBeInTheDocument();
    expect(screen.getAllByText(/Cumulative original funded principal/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/can exceed 100%/i)).toBeInTheDocument();
    expect(screen.getByText(/Unissued accrued interest fees/i)).toBeInTheDocument();
  });

  it("WEB-06 (D030) & DOC-05 (D016): verifies exact mined FRV-SOL-01 tx hash and post-Stage-2 zero-recovery exit wording across all 4 routes", () => {
    const root = path.resolve(__dirname, "../../..");
    const statusMd = readFileSync(path.join(root, "src/content/docs/status.md"), "utf8");
    expect(statusMd).toContain("0xbd02bceb24ab413b499d43423b8c3472ad666e638dccdfabdf570f9baa94c96c");
    expect(statusMd).not.toContain("0xbd027df313ff2952aa592ff73380e4a98f5900894f974cfccbb88c744e74c96c");

    const doc05Files = [
      "src/app/risk/page.tsx",
      "src/content/docs/how-to.md",
      "src/content/docs/overview.md",
      "src/content/docs/recovery.md",
    ];
    for (const rel of doc05Files) {
      const content = readFileSync(path.join(root, rel), "utf8");
      expect(content, `${rel} must reference Stage 2 / 6 December 2026 zero-recovery exit cutover`).toMatch(
        /6 December 2026|Stage 2/i,
      );
      expect(content, `${rel} must state recovery assessments apply to performance-fee accounting only`).toMatch(
        /performance[- ]fee/i,
      );
      expect(content, `${rel} must NOT claim assessments reduce queued exit impairment`).not.toMatch(
        /assessment.*reduces.*exit impairment|reduces.*pending senior impairment.*for.*exits/i,
      );
    }
  });

  it("sets useBookFacilities.hasError = true when an allowFailure:true subcall fails closed to facilities:null", () => {
    function Probe({count}: {count: bigint}) {
      const state = useBookFacilities(count, true);
      return (
        <div>
          <span data-testid="fac-state">{state.facilities === null ? "null" : String(state.facilities.length)}</span>
          <span data-testid="fac-err">{String(state.hasError)}</span>
        </div>
      );
    }

    try {
      // 1. Outer multicall succeeds without transport error, yet accruedDebt subcall fails -> facilities=null, hasError=true
      dashState.bookFacilityResults = [
        {status: "success", result: 1_800_000_000n},
        {status: "success", result: {principal: 100n * E18, interestRateBps: 1_200n, state: 1, ltvBps: 7_000n, classId: 2n}},
        {status: "success", result: 100n * E18},
        {status: "failure"},
        {status: "success", result: [0n, 0n, 0n, false]},
      ];
      const view = render(<Probe count={1n} />);
      expect(screen.getByTestId("fac-state")).toHaveTextContent("null");
      expect(screen.getByTestId("fac-err")).toHaveTextContent("true");

      // 2. Empty book (count === 0n) decodes cleanly with facilities=[] and hasError=false
      dashState.bookFacilityResults = [{status: "success", result: 1_800_000_000n}];
      view.rerender(<Probe count={0n} />);
      expect(screen.getByTestId("fac-state")).toHaveTextContent("0");
      expect(screen.getByTestId("fac-err")).toHaveTextContent("false");
    } finally {
      dashState.bookFacilityResults = undefined;
    }
  });
});
