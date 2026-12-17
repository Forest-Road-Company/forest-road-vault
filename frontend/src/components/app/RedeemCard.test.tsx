import {act, render, screen, within} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {afterEach, describe, expect, it, vi} from "vitest";
import {RedeemCard} from "@/components/app/RedeemCard";

/**
 * AUDIT FIX (round-9 structural item). Every claim about this card's BEHAVIOUR was
 * previously asserted by searching its own source text, "the request button is disabled
 * until the cooldown loads" was a grep for `disabled={`. Reviewers independently sketched
 * edits that keep those literals while restoring the published defect.
 *
 * These tests mount the component and assert what a user can actually see and do. They pin
 * FRV-FS-02 (the 21-day hold must be disclosed before an irrevocable, non-cancellable
 * queue entry) and RC-05 (a control that resets an in-flight write must be unavailable
 * while that write is in flight).
 */

const DAY = 86_400;
const COOLDOWN = BigInt(21 * DAY);
const NOW = 1_800_000_000;

type FlowStub = {status: Record<string, unknown>; run: ReturnType<typeof vi.fn>; reset: ReturnType<typeof vi.fn>; busy: boolean};

const flows: FlowStub[] = [];
let busyFlows = false;
let flowStatus: Record<string, unknown> = {phase: "idle"};

function makeFlow(): FlowStub {
  return {status: flowStatus, run: vi.fn(), reset: vi.fn(), busy: busyFlows};
}

/** Values the card reads from chain, keyed by the contract function it calls. */
let activeAddress = "0x1111111111111111111111111111111111111111";
let reads: Record<string, unknown> = {};
let getBlockImpl: () => Promise<{timestamp: bigint}> = async () => ({timestamp: BigInt(NOW)});
const getBlockNumberMock = vi.fn(async () => 100n);
const getContractEventsMock = vi.fn(async () => []);

vi.mock("wagmi", () => ({
  useAccount: () => ({address: activeAddress}),
  usePublicClient: () => ({
    getBlock: () => getBlockImpl(),
    getBlockNumber: getBlockNumberMock,
    getContractEvents: getContractEventsMock,
  }),
  useReadContract: ({functionName}: {functionName: string}) => ({
    data: reads[functionName],
    refetch: vi.fn(),
  }),
  useReadContracts: () => ({data: reads.__positions ?? [], refetch: vi.fn()}),
  useWatchContractEvent: () => undefined,
  // The exit-freeze implementation probe (JO-04) runs only after a failed read; see RedeemCard.exitFreeze.test.tsx.
  useStorageAt: () => ({data: undefined}),
}));

vi.mock("@/components/app/useWriteFlow", () => ({
  useWriteFlow: () => {
    const f = makeFlow();
    flows.push(f);
    return f;
  },
}));

vi.mock("@/components/app/useNowSeconds", () => ({useNowSeconds: () => NOW}));

function baseReads(overrides: Record<string, unknown> = {}) {
  return {
    balanceOf: 1_000n * 10n ** 18n,
    allowance: 0n,
    epochEndsAt: BigInt(NOW + 3600), // ~1h, the misleadingly short signal
    isSettling: false,
    paused: false,
    minRedemptionValue: 1n * 10n ** 18n,
    unresolvedPastDueExposure: 0n,
    reserveLossExitsLocked: false,
    totalRequests: 0n,
    redeemCooldown: COOLDOWN,
    previewRedeem: 0n,
    convertToAssets: 0n,
    __positions: [],
    ...overrides,
  };
}

async function openQueueMode(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", {name: "sUSDfr"}));
}

afterEach(() => {
  activeAddress = "0x1111111111111111111111111111111111111111";
  flows.length = 0;
  busyFlows = false;
  getBlockImpl = async () => ({timestamp: BigInt(NOW)});
  getBlockNumberMock.mockClear();
  getContractEventsMock.mockClear();
});

describe("RedeemCard, queue disclosure (FRV-FS-02)", () => {
  it("shows the unresolved-mark pause instead of promising settlement when the heartbeat is open", async () => {
    reads = baseReads({unresolvedPastDueExposure: 1n, epochEndsAt: BigInt(NOW - 1), isSettling: true});
    const user = userEvent.setup();
    render(<RedeemCard writesEnabled chainOk />);
    await openQueueMode(user);
    expect(screen.getByText(/Settlement paused until a verified cure or attested default/)).toBeInTheDocument();
    expect(screen.queryByText(/eligible requests settle as their hold ends/)).not.toBeInTheDocument();
    expect(screen.queryByText(/settling now/)).not.toBeInTheDocument();
  });

  it("does not claim settlement availability when the gate cannot be read", async () => {
    reads = baseReads({unresolvedPastDueExposure: undefined, epochEndsAt: BigInt(NOW - 1)});
    const user = userEvent.setup();
    render(<RedeemCard writesEnabled chainOk />);
    await openQueueMode(user);
    expect(screen.getByText(/Settlement availability is being checked/)).toBeInTheDocument();
  });

  it("changes the route diagram with the selected redemption path", async () => {
    reads = baseReads();
    const user = userEvent.setup();
    render(<RedeemCard writesEnabled chainOk />);

    expect(
      screen.getByLabelText(/USDfr is burned against idle reserves/i),
    ).toBeInTheDocument();
    await openQueueMode(user);
    expect(
      screen.getByLabelText(/sUSDfr completes its minimum hold.*FIFO queue/i),
    ).toBeInTheDocument();
  });

  it("discloses the live minimum hold, not just the epoch countdown", async () => {
    reads = baseReads();
    const user = userEvent.setup();
    render(<RedeemCard writesEnabled chainOk />);
    await openQueueMode(user);

    // The hold must be stated in its own right. Before the fix the only time signal was
    // the sub-24h epoch countdown, which understates the commitment by weeks.
    expect(screen.getByText(/Minimum hold before eligibility/i)).toBeInTheDocument();
    expect(screen.getByText(/21d/)).toBeInTheDocument();
  });

  it("reads the hold from chain rather than hardcoding it", async () => {
    // A governance change to 7 days must be reflected; a literal would not move.
    reads = baseReads({redeemCooldown: BigInt(7 * DAY)});
    const user = userEvent.setup();
    render(<RedeemCard writesEnabled chainOk />);
    await openQueueMode(user);

    expect(screen.getByText(/7d/)).toBeInTheDocument();
    expect(screen.queryByText(/21d/)).not.toBeInTheDocument();
  });

  it("blocks the request until the on-chain hold has loaded", async () => {
    reads = baseReads({redeemCooldown: undefined});
    const user = userEvent.setup();
    render(<RedeemCard writesEnabled chainOk />);
    await openQueueMode(user);

    // Neither the acknowledgement nor the action may be reachable while the hold is
    // unknown, signing without the term displayed is the defect.
    expect(screen.getByRole("checkbox")).toBeDisabled();
    expect(screen.getByRole("button", {name: /Request redemption/i})).toBeDisabled();
  });

  it("requires the non-cancellable acknowledgement before the request is submittable", async () => {
    // Allowance must already cover the amount, otherwise the primary action is "Approve",
    // which the acknowledgement deliberately does NOT gate, approving is not the
    // irrevocable step. The gate applies to the request itself.
    reads = baseReads({allowance: 10n ** 30n});
    const user = userEvent.setup();
    render(<RedeemCard writesEnabled chainOk />);
    await openQueueMode(user);

    // Two text inputs exist (amount, and the request-ID lookup), target the amount one.
    const amount = screen.getByPlaceholderText("0.00");
    await user.type(amount, "100");

    const submit = screen.getByRole("button", {name: /Request redemption/i});
    expect(submit).toBeDisabled();

    await user.click(screen.getByRole("checkbox"));
    expect(submit).toBeEnabled();
  });

  it("states that the entry cannot be cancelled or withdrawn", async () => {
    reads = baseReads();
    const user = userEvent.setup();
    render(<RedeemCard writesEnabled chainOk />);
    await openQueueMode(user);

    expect(
      screen.getByText(/cannot be cancelled or withdrawn/i),
    ).toBeInTheDocument();
  });
});

describe("RedeemCard, per-position eligibility (FRV-FS-02)", () => {
  it("renders each position's first eligibility from its own request timestamp", async () => {
    // Requested 20 days ago against a 21-day hold → one day left, per position.
    const requestedAt = BigInt(NOW - 20 * DAY);
    reads = baseReads({
      totalRequests: 1n,
      __positions: [
        {
          result: [
            "0x1111111111111111111111111111111111111111",
            5n * 10n ** 24n, // sharesRemaining
            0n, // assetsClaimable
            0n, // epochRequested
            requestedAt,
          ],
        },
      ],
    });
    const user = userEvent.setup();
    render(<RedeemCard writesEnabled chainOk />);
    await openQueueMode(user);

    const positions = screen.getByText(/Your queue positions/i).parentElement!;
    expect(within(positions).getByText(/First eligible in/i)).toBeInTheDocument();
    expect(within(positions).getByText(/1d/)).toBeInTheDocument();
  });
});

describe("RedeemCard, in-flight write protection (RC-05)", () => {
  it("disables the mode toggle while a write is in flight", async () => {
    reads = baseReads();
    busyFlows = true;
    render(<RedeemCard writesEnabled chainOk />);

    // Switching mode resets both flows; doing that mid-write orphaned the transaction so
    // its outcome never surfaced.
    expect(screen.getByRole("button", {name: "USDfr"})).toBeDisabled();
    expect(screen.getByRole("button", {name: "sUSDfr"})).toBeDisabled();
  });

  it("leaves the mode toggle usable when nothing is in flight", async () => {
    reads = baseReads();
    render(<RedeemCard writesEnabled chainOk />);

    expect(screen.getByRole("button", {name: "sUSDfr"})).toBeEnabled();
  });

  it("requires explicit acknowledgement on sub-par instant redeem and submits canonical 3-arg redeem", async () => {
    // 100 USDfr (1e20) quoted at 95 USDC (95e6) -> sub-par
    reads = baseReads({previewRedeem: [95_000_000n, 100n * 10n ** 18n]});
    const user = userEvent.setup();
    render(<RedeemCard writesEnabled chainOk />);

    const amount = screen.getByPlaceholderText("0.00");
    await user.type(amount, "100");

    const submit = screen.getByRole("button", {name: /Redeem to/i});
    expect(screen.getByText(/Sub-par redemption quote/i)).toBeInTheDocument();
    expect(submit).toBeDisabled();

    await user.click(screen.getByRole("checkbox"));
    expect(submit).toBeEnabled();
    await user.click(submit);

    const redeemCalls = flows.flatMap((f) => f.run.mock.calls);
    expect(redeemCalls).toHaveLength(1);
    expect(redeemCalls[0][0]).toEqual(
      expect.objectContaining({
        functionName: "redeem",
        args: [100n * 10n ** 18n, 95_000_000n, expect.any(BigInt)],
      }),
    );
  });

  it("refuses zero previewRedeem quotes instead of submitting minUsdcOut = 0", async () => {
    reads = baseReads({previewRedeem: [0n, 0n]});
    const user = userEvent.setup();
    render(<RedeemCard writesEnabled chainOk />);

    await user.type(screen.getByPlaceholderText("0.00"), "100");
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", {name: /Redeem to/i})).toBeDisabled();
    expect(screen.getByText(/currently quotes 0/i)).toBeInTheDocument();
  });

  it("fails closed when previewRedeem is loading or unavailable instead of calling 1-arg redeem", async () => {
    reads = baseReads({previewRedeem: undefined});
    const user = userEvent.setup();
    render(<RedeemCard writesEnabled chainOk />);

    await user.type(screen.getByPlaceholderText("0.00"), "100");
    expect(screen.getByRole("button", {name: /Redeem to/i})).toBeDisabled();
    expect(flows.flatMap((f) => f.run.mock.calls)).toHaveLength(0);
  });

  it("collapses fully claimed requests into a completed requests summary", async () => {
    reads = baseReads({
      totalRequests: 1n,
      __positions: [
        {
          result: [
            "0x1111111111111111111111111111111111111111",
            0n, // sharesRemaining
            0n, // assetsClaimable
            1n, // epochRequested
            BigInt(NOW - 30 * DAY),
          ],
        },
      ],
    });
    render(<RedeemCard writesEnabled chainOk />);
    expect(screen.getByText(/Completed requests \(1\)/i)).toBeInTheDocument();
  });

  it("locks mode toggle while fetching chain block timestamp and cancels stale instant redeem on unmount", async () => {
    let resolveBlock!: (value: {timestamp: bigint}) => void;
    getBlockImpl = () =>
      new Promise<{timestamp: bigint}>((resolve) => {
        resolveBlock = resolve;
      });
    reads = baseReads({previewRedeem: [100n * 10n ** 18n, 100_000_000n]});
    const user = userEvent.setup();
    const view = render(<RedeemCard writesEnabled chainOk />);

    await user.type(screen.getByPlaceholderText("0.00"), "100");
    await user.click(screen.getByRole("button", {name: /Redeem to/i}));

    // While awaiting getBlock(), controls must stay locked so the user cannot switch mode or double-submit.
    const route = screen.getByRole("group", {name: "Redemption route"});
    for (const button of within(route).getAllByRole("button")) {
      expect(button).toBeDisabled();
    }
    expect(screen.getByRole("button", {name: /Preparing/i})).toBeDisabled();

    // Unmount before getBlock() resolves: stale instant redeem must never invoke flow.run().
    view.unmount();
    resolveBlock({timestamp: BigInt(NOW)});
    await Promise.resolve();
    await Promise.resolve();
    expect(flows.flatMap((f) => f.run.mock.calls)).toHaveLength(0);
  });

  it("gates the queue event watcher to queue mode or active queued requests", async () => {
    reads = baseReads();
    const user = userEvent.setup();
    render(<RedeemCard writesEnabled chainOk />);
    await Promise.resolve();
    expect(getBlockNumberMock).not.toHaveBeenCalled();

    await openQueueMode(user);
    await vi.waitFor(() => expect(getBlockNumberMock).toHaveBeenCalled());
  });

  it("explains inline when !chainOk and guides Step 1 of 2 queue approval before and after checking cooldown acknowledgement", async () => {
    try {
      reads = baseReads({allowance: 0n});
      const onRecheckRpc = vi.fn();
      const user = userEvent.setup();
      const blocked = render(
        <RedeemCard
          writesEnabled={false}
          chainOk={false}
          chainBlockReason="Wallet RPC check failed — writes are temporarily disabled."
          onRecheckRpc={onRecheckRpc}
        />,
      );
      expect(screen.getByText(/Wallet RPC check failed/)).toBeInTheDocument();
      await user.click(screen.getByRole("button", {name: "Check again"}));
      expect(onRecheckRpc).toHaveBeenCalledTimes(1);
      blocked.unmount();

      flowStatus = {phase: "idle"};
      const view = render(<RedeemCard writesEnabled chainOk />);
      await openQueueMode(user);
      const input = screen.getByRole("textbox", {name: "Amount in sUSDfr"});
      await user.type(input, "10");
      expect(screen.getByText(/Two-step action:/i)).toBeInTheDocument();

      // Approve BEFORE checking cooldown box (the normal first-time user path).
      await user.click(screen.getByRole("button", {name: "Approve sUSDfr"}));
      const approveCall = flows.flatMap((f) => f.run.mock.calls).find(([c]) => c.functionName === "approve");
      expect(approveCall).toBeDefined();

      reads = baseReads({allowance: 10n * 10n ** 24n});
      flowStatus = {phase: "success", hash: `0x${"ab".repeat(32)}`};
      act(() => approveCall![0].onSuccess());
      view.rerender(<RedeemCard writesEnabled chainOk />);
      expect(screen.getByText(/check the acknowledgement box above, then click/i)).toBeInTheDocument();

      // Checking cooldown box updates callout to point directly at Request redemption.
      await user.click(screen.getByRole("checkbox"));
      expect(screen.getByText(/click/i, {selector: "p"})).toHaveTextContent(
        /Your redemption is not queued yet — click Request redemption above to submit\./i,
      );

      // Editing amount clears the stale Step 1 banner.
      await user.clear(input);
      await user.type(input, "20");
      expect(screen.queryByText(/Step 1 of 2 complete/i)).not.toBeInTheDocument();
    } finally {
      flowStatus = {phase: "idle"};
    }
  });

  it("WEB-11 (D066) & D024 (DOC-08): shows remaining epoch budget alongside liquidity cap during settling and clarifies sub-par conservative floor", async () => {
    const E18 = 10n ** 18n;
    reads = baseReads({
      isSettling: true,
      settlementBudgetRemaining: 110_000n * E18,
      availableLiquidity: 120_000n * E18,
      // Sub-par previewRedeem tuple [usdcOut, hairCutUsdfr] -> 950 USDC for 1,000 USDfr
      previewRedeem: [950_000_000n, 1_000n * E18],
    });
    const user = userEvent.setup();
    render(<RedeemCard writesEnabled chainOk />);

    // Direct USDfr redemption tab: enter 1000 USDfr to surface sub-par conservative floor notice & inline L-03 label
    const usdfrInput = screen.getByRole("textbox", {name: /Amount in USDfr/i});
    await user.type(usdfrInput, "1000");
    expect(screen.getByText(/\(undrawn floor below 1:1 par\)/i)).toBeInTheDocument();
    expect(screen.queryByText(/pro-rata below 1:1 par/i)).not.toBeInTheDocument();
    expect(screen.getByText(/conservative lower bound/i)).toBeInTheDocument();
    expect(screen.getByText(/junior protection/i)).toBeInTheDocument();

    // Queue tab: settling epoch displays both remaining epoch budget (110,000 USDfr) and current liquidity cap (120,000 USDfr)
    await openQueueMode(user);
    expect(screen.getByText(/Remaining epoch budget/i)).toBeInTheDocument();
    expect(screen.getByText(/110,000 USDfr/)).toBeInTheDocument();
    expect(screen.getByText(/Current epoch liquidity cap/i)).toBeInTheDocument();
    expect(screen.getByText(/120,000 USDfr/)).toBeInTheDocument();
  });

  it("shows an expandable live FIFO breakdown for queued positions past their minimum hold", async () => {
    const OTHER = "0x2222222222222222222222222222222222222222";
    const ME = "0x1111111111111111111111111111111111111111";
    const S = 10n ** 24n;
    reads = baseReads({
      head: 0n,
      totalRequests: 3n,
      availableLiquidity: 2_562n * 10n ** 18n,
      previewRedeem: 1_054_254_000_000_000_000n,
      __positions: [
        {result: [OTHER, 4_703n * S, 0n, 14n, BigInt(NOW - 23 * DAY)]},
        {result: [OTHER, 1n * S, 0n, 15n, BigInt(NOW - 22 * DAY)]},
        {result: [ME, 51n * S, 0n, 15n, BigInt(NOW - 22 * DAY)]},
      ],
    });
    const user = userEvent.setup();
    render(<RedeemCard writesEnabled chainOk />);

    const summary = screen.getByText(/Why hasn't this settled yet\? View live queue details/i);
    await user.click(summary);
    expect(
      screen.getByText(/2 requests are ahead of you in strict FIFO order \(#0, #1\), totaling 4,704 sUSDfr/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/exceed the current epoch budget \(2,562 USDfr\)/i),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/2,562 USDfr/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/Read RedemptionQueue on Etherscan/i)).toBeInTheDocument();
  });

  it("M-1: does not print a past epochEndsAt timestamp as next window when epochOpen is true", async () => {
    const ME = "0x1111111111111111111111111111111111111111";
    const S = 10n ** 24n;
    reads = baseReads({
      head: 0n,
      totalRequests: 1n,
      epochEndsAt: BigInt(NOW - 86_400), // lapsed heartbeat -> epochOpen === true
      isSettling: false,
      paused: false,
      minRedemptionValue: 1n * 10n ** 18n,
      availableLiquidity: 10_000n * 10n ** 18n,
      previewRedeem: 1_054_254_000_000_000_000n,
      __positions: [{result: [ME, 50n * S, 0n, 15n, BigInt(NOW - 22 * DAY)]}],
    });
    const user = userEvent.setup();
    render(<RedeemCard writesEnabled chainOk />);

    const summary = screen.getByText(/Why hasn't this settled yet\? View live queue details/i);
    await user.click(summary);
    expect(
      screen.getByText(/fit within 1 settlement window \(current open window, awaiting eligible head \/ keeper\)/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/next window 20/i)).not.toBeInTheDocument();
  });

  it("M-R1B-1: surfaces RedemptionQueue guardian pause consistently across header, banner, and row subtext and fails closed when paused() errors", async () => {
    const ME = "0x1111111111111111111111111111111111111111";
    const S = 10n ** 24n;
    reads = baseReads({
      head: 0n,
      totalRequests: 1n,
      epochEndsAt: BigInt(NOW - 10),
      isSettling: true,
      paused: true,
      __positions: [{result: [ME, 50n * S, 0n, 15n, BigInt(NOW - 22 * DAY)]}],
    });
    const user = userEvent.setup();
    const view = render(<RedeemCard writesEnabled chainOk />);
    await openQueueMode(user);
    expect(screen.getByText(/Settlement is paused on the RedemptionQueue contract/i)).toBeInTheDocument();
    expect(screen.getByText(/Queue operations are currently paused on-chain/i)).toBeInTheDocument();
    expect(screen.getByText(/Queue settlement is paused on-chain/i)).toBeInTheDocument();
    expect(screen.queryByText(/settling now/i)).not.toBeInTheDocument();

    reads = baseReads({
      head: 0n,
      totalRequests: 1n,
      epochEndsAt: BigInt(NOW - 10),
      isSettling: true,
      paused: undefined,
      __positions: [{result: [ME, 50n * S, 0n, 15n, BigInt(NOW - 22 * DAY)]}],
    });
    view.rerender(<RedeemCard writesEnabled chainOk />);
    expect(screen.getByText(/Settlement availability is being checked/i)).toBeInTheDocument();
    expect(screen.getByText(/Cooldown complete · settlement availability unavailable/i)).toBeInTheDocument();
    expect(screen.queryByText(/settling now/i)).not.toBeInTheDocument();
  });

  it("resets irreversible-redemption acknowledgements and amount when switching wallet accounts", async () => {
    reads = baseReads({allowance: 100n * 10n ** 24n, balanceOf: 100n * 10n ** 24n});
    const user = userEvent.setup();
    const view = render(<RedeemCard writesEnabled chainOk />);
    await openQueueMode(user);
    const input = screen.getByRole("textbox", {name: "Amount in sUSDfr"});
    await user.type(input, "10");
    const checkbox = screen.getByRole("checkbox");
    await user.click(checkbox);
    expect(checkbox).toBeChecked();
    expect(input).toHaveValue("10");

    // Switching to Account B must clear amount and uncheck the irreversible cooldown acknowledgement.
    activeAddress = "0x2222222222222222222222222222222222222222";
    view.rerender(<RedeemCard writesEnabled chainOk />);
    expect(screen.getByRole("checkbox")).not.toBeChecked();
    expect(screen.getByRole("textbox", {name: "Amount in sUSDfr"})).toHaveValue("");
  });
});
