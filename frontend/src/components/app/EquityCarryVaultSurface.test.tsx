import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {encodeErrorResult, type Address, type Hex} from "viem";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {EQUITY_CARRY_VAULT_ABI, type EquityCarryVaultOption} from "@/lib/equityCarryVault";

const VAULT_ADDR: Address = "0x95401dc811bb5740090279Ba06cfA8fcF6113778";
const VAULT_FRSPY_ADDR: Address = "0xFa45Fe8b5461e62EcBA976732C1Fa0de5308465c";
const USDC_ADDR: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const ACCOUNT_A: Address = "0x1111111111111111111111111111111111111111";
const ACCOUNT_B: Address = "0x2222222222222222222222222222222222222222";
const ORIG_HASH: Hex = `0x${"aa".repeat(32)}`;
const REPL_HASH: Hex = `0x${"bb".repeat(32)}`;

const BOTH_VAULTS: readonly EquityCarryVaultOption[] = [
  {
    id: "frQQQ",
    symbol: "frQQQ",
    title: "Nasdaq-100 Carry",
    indexName: "Nasdaq-100",
    underlyingTicker: "QQQ",
    tagline: "Own Nasdaq-100 upside while your cash earns institutional private-credit yield.",
    address: VAULT_ADDR,
  },
  {
    id: "frSPY",
    symbol: "frSPY",
    title: "S&P 500 Carry",
    indexName: "S&P 500",
    underlyingTicker: "SPY",
    tagline: "Own S&P 500 upside while your cash earns institutional private-credit yield.",
    address: VAULT_FRSPY_ADDR,
  },
];

type WaitReceiptArgs = {
  hash: Hex;
  onReplaced?: (replacement: {reason: "cancelled" | "replaced" | "repriced"}) => void;
};

const mocks = vi.hoisted(() => ({
  account: "0x1111111111111111111111111111111111111111" as Address | undefined,
  chainId: 1,
  writeContract: vi.fn(),
  simulateContract: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
}));

vi.mock("@/lib/chain", () => ({
  EXPECTED_CHAIN: {id: 1, name: "Ethereum"},
}));

vi.mock("./ConnectControl", () => ({
  ConnectControl: () => <button type="button">Connect</button>,
}));

vi.mock("wagmi", () => ({
  useAccount: () => ({address: mocks.account, chainId: mocks.chainId}),
  useSwitchChain: () => ({switchChain: vi.fn(), isPending: false}),
  usePublicClient: () => ({
    simulateContract: (args: unknown) => mocks.simulateContract(args),
    waitForTransactionReceipt: (args: WaitReceiptArgs) => mocks.waitForTransactionReceipt(args),
  }),
  useWalletClient: () => ({
    data: {
      writeContract: (args: unknown) => mocks.writeContract(args),
    },
  }),
}));

import {EquityCarryVaultSurface} from "./EquityCarryVaultSurface";

function makeApiSnapshot(allowance = "0") {
  return {
    vaultAddress: VAULT_ADDR,
    symbol: "frQQQ",
    minDepositUsdc: "100000000",
    minFirstDepositUsdc: "1000000000",
    managementFeeBps: 50,
    performanceFeeBps: 500,
    susdfrNetApyBps: 1529,
    usdcAddr: USDC_ADDR,
    oracleAddr: "0x3333333333333333333333333333333333333333",
    routerAddr: "0x4444444444444444444444444444444444444444",
    targetDecimals: 18,
    totalSupply: "0",
    activeNavUsdc: "100000000000",
    grossUsdc: "100000000000",
    debtUsdc: "60000000000",
    morphoCollateralUsdc: "100000000000",
    availableMorphoUsdc: "50000000000",
    susdfrExitPriceWad: "1050000000000000000",
    activeIdleUsdc: "5000000000",
    navPerShareWad: "1000000000000000000",
    navUnavailable: false,
    morphoHealthUnavailable: false,
    highWaterMarkWad: "1000000000000000000",
    tvlCapUsdc: "10000000000000",
    depositsPaused: false,
    allowlistEnabled: true,
    vaultKycAllowed: true,
    ltvBps: "6000",
    borrowRateBps: "450",
    targetPriceWad: "600000000000000000000",
    creditHealthy: true,
    targetLtvBps: 7000,
    maxOpenLtvBps: 7500,
    rebalanceTriggerLtvBps: 7800,
    minBufferBps: 200,
    maxSlippageBps: 100,
    maxOpenBorrowRateBps: 1000,
    currentDepositEpoch: "1",
    currentRedeemEpoch: "1",
    pendingBatchUsdc: "0",
    redeemStatus: 0,
    redeemTotalShares: "0",
    susdfrRouteCount: 1,
    targetRouteCount: 1,
    susdfrQuoteInputUsdc: "10000000000",
    bestSusdfrQuoteOut: "9500000000000000000000",
    oracleSusdfrQuoteOut: "9523809523809523809523",
    targetQuoteInputUsdc: "10000000000",
    bestTargetQuoteOut: "16600000000000000000",
    userUsdcBalance: "50000000000",
    userUsdcAllowance: allowance,
    userShareBalance: "0",
    userAllowlisted: true,
    userDepositEligible: true,
    userHasOperator: false,
    userPendingDeposit: "0",
    claimableDeposits: [],
    claimableRedeems: [],
    claimScanMeta: {
      depScannedFrom: "1",
      depScannedToExclusive: "1",
      depHasOlderEpochs: false,
      redScannedFrom: "1",
      redScannedToExclusive: "1",
      redHasOlderEpochs: false,
    },
  };
}

describe("EquityCarryVaultSurface (Investor UX, Safety & Operator Controls)", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    mocks.account = ACCOUNT_A;
    mocks.chainId = 1;
    mocks.writeContract.mockReset();
    mocks.simulateContract.mockReset().mockResolvedValue({});
    mocks.waitForTransactionReceipt.mockReset();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
  });

  it("hides Operator Safe Builder / JIT TWAP controls from regular investors and displays bold net yield + equity exposure + behind-the-scenes steps", async () => {
    const seededSnap = {
      ...makeApiSnapshot("50000000000"),
      debtUsdc: "0",
      ltvBps: "0",
      borrowRateBps: "25",
    };
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(seededSnap), {status: 200})) as typeof fetch;

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} vaults={BOTH_VAULTS} />);
    await screen.findByText(/The vault currently pays depositors/i);
    expect(screen.getAllByText(/13\.60% APY/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/^68\.6%$/)).toBeTruthy();
    expect(screen.getByText(/of your USDC value/i)).toBeTruthy();
    expect(screen.getByText(/What happens behind the scenes/i)).toBeTruthy();
    expect(screen.queryByText(/Operator Execution Tools/i)).toBeNull();
    expect(screen.queryByText(/Export Safe JSON/i)).toBeNull();
    expect(screen.queryByText(/Path 2 JIT TWAP/i)).toBeNull();
  });

  it("explains what happens next and when when a user has a pending deposit queued", async () => {
    const pendingSnap = {
      ...makeApiSnapshot("50000000000"),
      pendingBatchUsdc: "1000000000",
      userPendingDeposit: "1000000000",
    };
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(pendingSnap), {status: 200})) as typeof fetch;

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByText(/Batch #1 Queued/i);
    expect(screen.getByText(/What happens next & when/i)).toBeTruthy();
    expect(screen.getByText(/anytime slippage is within bounds/i)).toBeTruthy();
    expect(screen.getByRole("button", {name: /Cancel & Refund/i})).toBeTruthy();
  });

  it("switches cleanly between frQQQ and frSPY vaults and targets the selected vault on writes", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      if (urlStr.includes(VAULT_FRSPY_ADDR)) {
        return new Response(
          JSON.stringify({
            ...makeApiSnapshot("50000000000"),
            vaultAddress: VAULT_FRSPY_ADDR,
            symbol: "frSPY",
          }),
          {status: 200},
        );
      }
      return new Response(JSON.stringify(makeApiSnapshot("50000000000")), {status: 200});
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    mocks.writeContract.mockResolvedValueOnce(ORIG_HASH);
    mocks.waitForTransactionReceipt.mockResolvedValueOnce({status: "success", transactionHash: ORIG_HASH});

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} vaults={BOTH_VAULTS} />);
    await screen.findByText(/Get Paid to Own Nasdaq-100/i);

    const frSpyTab = screen.getByRole("tab", {name: /frSPY/i});
    fireEvent.click(frSpyTab);

    await screen.findByText(/Get Paid to Own S&P 500/i);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`vault=${VAULT_FRSPY_ADDR}`),
      expect.anything(),
    );

    const depositBtn = await screen.findByRole("button", {name: /^Deposit USDC$/i});
    await waitFor(() => expect(depositBtn).not.toBeDisabled());
    fireEvent.click(depositBtn);

    await waitFor(() => {
      expect(mocks.writeContract).toHaveBeenCalledWith(
        expect.objectContaining({
          address: VAULT_FRSPY_ADDR,
          functionName: "requestDeposit",
          args: [1_000_000_000n, ACCOUNT_A],
        }),
      );
    });
  });

  it("fills exact wallet balances via MAX buttons on both Deposit USDC and Withdraw cards", async () => {
    const snap = {
      ...makeApiSnapshot("50000000000"),
      userUsdcBalance: "12345678900", // 12345.6789 USDC
      userShareBalance: "42500000000000000000", // 42.5 frQQQ
    };
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(snap), {status: 200})) as typeof fetch;

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    const maxDepositBtn = await screen.findByRole("button", {name: /Max USDC deposit/i});
    await waitFor(() => expect(maxDepositBtn).not.toBeDisabled());
    fireEvent.click(maxDepositBtn);

    const depositInput = screen.getByLabelText(/Amount \(USDC\)/i) as HTMLInputElement;
    expect(depositInput.value).toBe("12345.6789");

    const maxWithdrawBtn = screen.getByRole("button", {name: /Max shares withdrawal/i});
    expect(maxWithdrawBtn).not.toBeDisabled();
    fireEvent.click(maxWithdrawBtn);

    const withdrawInput = screen.getByLabelText(/Shares \(frQQQ\)/i) as HTMLInputElement;
    expect(withdrawInput.value).toBe("42.5");
  });

  it("blocks deposits below the live $1,000 first-deposit minimum before wallet approval or tx send", async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(makeApiSnapshot("0")), {status: 200})) as typeof fetch;

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByText(/First deposit min: \$1k/i);

    const depositInput = screen.getByLabelText(/Amount \(USDC\)/i);
    fireEvent.change(depositInput, {target: {value: "100"}});

    expect(
      screen.getByText(/First deposit into this vault requires at least \$1,000\.00 USDC \(\$100\.00 thereafter\)/i),
    ).toBeTruthy();

    const depositBtn = screen.getByRole("button", {name: /Approve & Deposit USDC/i});
    expect(depositBtn).toBeDisabled();
    fireEvent.click(depositBtn);

    expect(mocks.writeContract).not.toHaveBeenCalled();
  });

  it("aborts before opening wallet and decodes custom Solidity revert when simulateContract fails", async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(makeApiSnapshot("50000000000")), {status: 200})) as typeof fetch;
    const encodedRevert = encodeErrorResult({
      abi: EQUITY_CARRY_VAULT_ABI,
      errorName: "ECV_DepositBelowMinimum",
      args: [100_000_000n, 1_000_000_000n],
    });
    mocks.simulateContract.mockRejectedValueOnce({cause: {data: encodedRevert}});

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    const btn = await screen.findByRole("button", {name: /^Deposit USDC$/i});
    await waitFor(() => expect(btn).not.toBeDisabled());

    fireEvent.click(btn);
    await screen.findByText(/Deposit amount \(\$100\.00\) is below the current minimum \(\$1,000\.00 USDC\)/i);
    expect(mocks.writeContract).not.toHaveBeenCalled();
  });

  it("rejects cancelled same-nonce replacement without showing confirmation or chaining deposit (CRV-ECV-FC2-06)", async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(makeApiSnapshot("0")), {status: 200})) as typeof fetch;
    mocks.writeContract.mockResolvedValueOnce(ORIG_HASH);
    mocks.waitForTransactionReceipt.mockImplementationOnce(async ({onReplaced}: WaitReceiptArgs) => {
      onReplaced?.({reason: "cancelled"});
      return {status: "success", transactionHash: REPL_HASH};
    });

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    const btn = await screen.findByRole("button", {name: /Approve & Deposit USDC/i});
    await waitFor(() => expect(btn).not.toBeDisabled());

    fireEvent.click(btn);
    await waitFor(() => {
      expect(screen.getByText(/Transaction was cancelled in your wallet/i)).toBeTruthy();
    });
    expect(mocks.writeContract).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/confirmed/i)).toBeNull();
  });

  it("rejects unrelated same-nonce replacement without showing confirmation", async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(makeApiSnapshot("50000000000")), {status: 200})) as typeof fetch;
    mocks.writeContract.mockResolvedValueOnce(ORIG_HASH);
    mocks.waitForTransactionReceipt.mockImplementationOnce(async ({onReplaced}: WaitReceiptArgs) => {
      onReplaced?.({reason: "replaced"});
      return {status: "success", transactionHash: REPL_HASH};
    });

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    const btn = await screen.findByRole("button", {name: /^Deposit USDC$/i});
    await waitFor(() => expect(btn).not.toBeDisabled());

    fireEvent.click(btn);
    await waitFor(() => {
      expect(screen.getByText(/replaced by a different same-nonce transaction/i)).toBeTruthy();
    });
    expect(screen.queryByText(/confirmed/i)).toBeNull();
  });

  it("accepts repriced speed-up replacement and displays the replacement transaction hash", async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(makeApiSnapshot("50000000000")), {status: 200})) as typeof fetch;
    mocks.writeContract.mockResolvedValueOnce(ORIG_HASH);
    mocks.waitForTransactionReceipt.mockImplementationOnce(async ({onReplaced}: WaitReceiptArgs) => {
      onReplaced?.({reason: "repriced"});
      return {status: "success", transactionHash: REPL_HASH};
    });

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    const btn = await screen.findByRole("button", {name: /^Deposit USDC$/i});
    await waitFor(() => expect(btn).not.toBeDisabled());

    fireEvent.click(btn);
    await waitFor(() => {
      expect(screen.getByText(/Request Deposit confirmed \(0xbbbbbbbb/i)).toBeTruthy();
    });
  });

  it("aborts chained deposit after an A -> B -> A wallet switch during pending approval (accountSessionRef)", async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(makeApiSnapshot("0")), {status: 200})) as typeof fetch;
    let resolveReceipt!: (value: {status: "success"; transactionHash: Hex}) => void;
    mocks.writeContract.mockResolvedValueOnce(ORIG_HASH);
    mocks.waitForTransactionReceipt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReceipt = resolve;
        }),
    );

    const {rerender} = render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    const btn = await screen.findByRole("button", {name: /Approve & Deposit USDC/i});
    await waitFor(() => expect(btn).not.toBeDisabled());

    fireEvent.click(btn);
    await waitFor(() => expect(mocks.writeContract).toHaveBeenCalledTimes(1));

    // Switch wallet A -> B -> A while approval receipt is still in flight
    mocks.account = ACCOUNT_B;
    rerender(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    mocks.account = ACCOUNT_A;
    rerender(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);

    await act(async () => {
      resolveReceipt({status: "success", transactionHash: ORIG_HASH});
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitFor(() => expect(btn).not.toBeDisabled());

    // Chained requestDeposit MUST NOT fire because accountSessionRef incremented across A -> B -> A
    expect(mocks.writeContract).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Approve USDC confirmed/i)).toBeNull();
  });

  it("distinguishes a post-broadcast receipt-wait RPC failure from a pre-broadcast error (CRV-ECV-FC3-07)", async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(makeApiSnapshot("50000000000")), {status: 200})) as typeof fetch;
    mocks.writeContract.mockResolvedValueOnce(ORIG_HASH);
    mocks.waitForTransactionReceipt.mockRejectedValueOnce(new Error("RPC timeout waiting for receipt"));

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    const btn = await screen.findByRole("button", {name: /^Deposit USDC$/i});
    await waitFor(() => expect(btn).not.toBeDisabled());

    fireEvent.click(btn);
    await waitFor(() => {
      expect(screen.getByText(/Transaction broadcast \(0xaaaaaaaa/i)).toBeTruthy();
      expect(screen.getByText(/Verify on Etherscan before retrying/i)).toBeTruthy();
    });
    expect(screen.queryByText(/confirmed/i)).toBeNull();
  });

  it("surfaces zero-payout dust redeem epochs and submits claimRedeem to clear them", async () => {
    const snapWithDust = {
      ...makeApiSnapshot("50000000000"),
      currentRedeemEpoch: "2",
      claimableRedeems: [{epochId: "1", usdcOut: "0", shares: "1"}],
    };
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(snapWithDust), {status: 200})) as typeof fetch;
    mocks.writeContract.mockResolvedValueOnce(ORIG_HASH);
    mocks.waitForTransactionReceipt.mockResolvedValueOnce({status: "success", transactionHash: ORIG_HASH});

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    const clearBtn = await screen.findByRole("button", {name: /Clear Claim/i});
    expect(screen.getByText(/\(dust claim\)/i)).toBeTruthy();
    fireEvent.click(clearBtn);

    await waitFor(() => {
      expect(mocks.writeContract).toHaveBeenCalledWith(
        expect.objectContaining({
          address: VAULT_ADDR,
          functionName: "claimRedeem",
          args: [1n, ACCOUNT_A],
        }),
      );
    });
  });

  it("enables deposits when allowlistEnabled is false for eligible non-allowlisted wallets and blocks when vaultKycAllowed is false (CRV-ECV-UUPS-04)", async () => {
    const openSnap = {
      ...makeApiSnapshot("50000000000"),
      allowlistEnabled: false,
      vaultKycAllowed: true,
      userAllowlisted: false,
      userDepositEligible: true,
    };
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(openSnap), {status: 200})) as typeof fetch;

    const {unmount} = render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    const depositBtn = await screen.findByRole("button", {name: /^Deposit USDC$/i});
    await waitFor(() => expect(depositBtn).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", {name: /Vault details, live risk parameters/i}));
    expect(screen.getByText(/48-hour timelock governance/i)).toBeTruthy();
    expect(screen.getByRole("link", {name: VAULT_ADDR})).toBeTruthy();
    unmount();

    const pendingKycSnap = {
      ...makeApiSnapshot("50000000000"),
      vaultKycAllowed: false,
      userAllowlisted: true,
      userDepositEligible: true,
    };
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(pendingKycSnap), {status: 200})) as typeof fetch;

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    const blockedBtn = await screen.findByRole("button", {name: /Vault Onboarding Pending/i});
    expect(blockedBtn).toBeDisabled();
    expect(screen.getByText(/Vault onboarding is being finalized/i)).toBeTruthy();
  });

  it("fails closed when vaultKycAllowed or userDepositEligible are omitted from API payload (CRV-ECV-UUPS-FC1-02)", async () => {
    const legacyNoVaultKyc = {...makeApiSnapshot("50000000000")} as Record<string, unknown>;
    delete legacyNoVaultKyc.vaultKycAllowed;
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(legacyNoVaultKyc), {status: 200}),
    ) as typeof fetch;

    const {unmount} = render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    const pendingBtn = await screen.findByRole("button", {name: /Vault Onboarding Pending/i});
    expect(pendingBtn).toBeDisabled();
    unmount();

    const legacyNoUserElig = {...makeApiSnapshot("50000000000")} as Record<string, unknown>;
    delete legacyNoUserElig.userDepositEligible;
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(legacyNoUserElig), {status: 200}),
    ) as typeof fetch;

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    const notEligibleBtn = await screen.findByRole("button", {name: /Wallet Not Allowlisted/i});
    expect(notEligibleBtn).toBeDisabled();
  });

  it("explains earning credit yield first when borrow liquidity is zero and displays active TWAP inside details drawer", async () => {
    const zeroBorrowSnap = {
      ...makeApiSnapshot("50000000000"),
      debtUsdc: "0",
      ltvBps: "0",
      availableMorphoUsdc: "0",
      maxOpenBorrowRateBps: 1000,
      cowOrderEscrow: "0x5555555555555555555555555555555555555555",
      cowOrderActive: true,
      cowPendingCleanup: false,
      cowOrderIsTwap: true,
      cowOrderIsBuy: true,
      cowOrderNumParts: 6,
      cowOrderFilledSell: "0",
      cowOrderTotalSell: "50000000000",
    };
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(zeroBorrowSnap), {status: 200}),
    ) as typeof fetch;

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    const depositBtn = await screen.findByRole("button", {name: /^Deposit USDC$/i});
    await waitFor(() => expect(depositBtn).not.toBeDisabled());
    expect(screen.getByText(/^Earning Credit Yield$/)).toBeTruthy();
    expect(screen.getAllByText(/Earning credit yield first:/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Automated execution in progress:/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", {name: /Vault details, live risk parameters/i}));
    expect(screen.getByText(/Automated TWAP \(6 slices\)/i)).toBeTruthy();
  });

  it("displays rate protection notice when borrow APR exceeds maxOpenBorrowRateBps", async () => {
    const highRateSnap = {
      ...makeApiSnapshot("50000000000"),
      borrowRateBps: "1150",
      maxOpenBorrowRateBps: 1000,
    };
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(highRateSnap), {status: 200}),
    ) as typeof fetch;

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    const depositBtn = await screen.findByRole("button", {name: /^Deposit USDC$/i});
    await waitFor(() => expect(depositBtn).not.toBeDisabled());
    expect(screen.getByText(/^Rate Protection Active$/)).toBeTruthy();
    expect(screen.getByText(/Existing equity leverage automatically scales down/i)).toBeTruthy();
  });

  it("enforces fail-closed CoW status, paused-banner honesty, cleanup blocks, TOCTOU guard, and slippage-cap revalidation (COW-12, FC1-08, FC2-07, FC3-03)", async () => {
    // 1. rate_capped with debtUsdc == 0 must NOT claim leverage scales down
    const zeroDebtRateCapped = {
      ...makeApiSnapshot("50000000000"),
      debtUsdc: "0",
      ltvBps: "0",
      borrowRateBps: "1150",
      maxOpenBorrowRateBps: 1000,
      cowOrderEscrow: null,
    };
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(zeroDebtRateCapped), {status: 200}),
    ) as typeof fetch;

    const r1 = render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByText(/The equity leg will deploy automatically once borrow rates drop below the cap/i);
    expect(screen.queryByText(/Existing equity leverage automatically scales down/i)).toBeNull();
    r1.unmount();

    // 2. Staged collateral at 0% LTV with Morpho liquidity available -> Credit Active · Equity Pending
    const stagedReadySnap = {
      ...makeApiSnapshot("50000000000"),
      debtUsdc: "0",
      ltvBps: "0",
      availableMorphoUsdc: "50000000000",
      morphoCollateralUsdc: "100000000000",
    };
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(stagedReadySnap), {status: 200}),
    ) as typeof fetch;

    const r2 = render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByText(/Credit Active · Equity Pending/i);
    r2.unmount();

    // 3. Active filled CoW order -> Order Filled (Reconciling) in details & operator settlement exports disabled
    const filledCowSnap = {
      ...makeApiSnapshot("50000000000"),
      pendingBatchUsdc: "25000000000",
      blockTimestamp: "1765800000",
      cowOrderEscrow: "0x5555555555555555555555555555555555555555",
      cowOrderActive: true,
      cowPendingCleanup: false,
      cowOrderIsTwap: true,
      cowOrderIsBuy: true,
      cowOrderNumParts: 4,
      cowOrderValidTo: "1765803600",
      cowOrderFilledSell: "100000000000",
      cowOrderTotalSell: "100000000000",
    };
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(filledCowSnap), {status: 200}),
    ) as typeof fetch;

    const r3 = render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} showOperatorTools />);
    await screen.findByText(/Reconcile the active CoW order before settling pending deposit epochs/i);
    fireEvent.click(screen.getByRole("button", {name: /Vault details, live risk parameters/i}));
    expect(screen.getByText(/Order Filled \(Reconciling\)/i)).toBeTruthy();
    expect(screen.getByRole("button", {name: /Stage Collateral Only \(0% LTV\)/i})).toBeDisabled();
    expect(screen.getByRole("button", {name: /Settle & Buy on DEX/i})).toBeDisabled();
    r3.unmount();

    // 4. Active expired unfilled CoW order -> Order Expired (Reconciling)
    const expiredCowSnap = {
      ...filledCowSnap,
      blockTimestamp: "1765804000",
      cowOrderValidTo: "1765803600",
      cowOrderFilledSell: "0",
    };
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(expiredCowSnap), {status: 200}),
    ) as typeof fetch;

    const r4 = render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByText(/Automated execution in progress:/i);
    fireEvent.click(screen.getByRole("button", {name: /Vault details, live risk parameters/i}));
    expect(screen.getByText(/Order Expired \(Reconciling\)/i)).toBeTruthy();
    r4.unmount();

    // 5. CRV-ECV-COW-09: Unknown CoW status (RPC error) disables operator settlement exports fail-closed
    const unknownCowSnap = {
      ...makeApiSnapshot("50000000000"),
      pendingBatchUsdc: "25000000000",
      debtUsdc: "0",
      morphoCollateralUsdc: "0",
      cowOrderEscrow: "0x5555555555555555555555555555555555555555",
      cowOrderActive: false,
      cowPendingCleanup: false,
      cowOrderStatus: "unknown",
    };
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(unknownCowSnap), {status: 200}),
    ) as typeof fetch;

    const r5 = render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} showOperatorTools />);
    await screen.findByText(/CoW Protocol escrow status unavailable:/i);
    expect(screen.getByRole("button", {name: /Stage Collateral Only \(0% LTV\)/i})).toBeDisabled();
    expect(screen.getByRole("button", {name: /Settle & Buy on DEX/i})).toBeDisabled();
    r5.unmount();

    // 6. CRV-ECV-COW-FC1-08: Active CoW order with null cowOrderFilledSell renders Progress Updating
    //    and paused banners never claim "deposits remain open" or "New deposit requests ... remain open"
    const fillUnknownPausedSnap = {
      ...filledCowSnap,
      depositsPaused: true,
      debtUsdc: "0",
      ltvBps: "0",
      availableMorphoUsdc: "0",
      morphoCollateralUsdc: "100000000000",
      cowOrderFilledSell: null,
    };
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(fillUnknownPausedSnap), {status: 200}),
    ) as typeof fetch;

    const r6 = render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByText(/Pending deposit cancellations and claims remain open/i);
    expect(screen.queryByText(/New deposit requests and cancellations remain open/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: /Vault details, live risk parameters/i}));
    expect(screen.getByText(/Active Order \(Progress Updating\)/i)).toBeTruthy();
    expect(screen.queryByText(/Order Filled \(Reconciling\)/i)).toBeNull();
    r6.unmount();

    // 7. CRV-ECV-COW-FC1-08: rate_capped banner when depositsPaused=true does NOT claim "deposits remain open"
    const rateCappedPausedSnap = {
      ...zeroDebtRateCapped,
      depositsPaused: true,
    };
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(rateCappedPausedSnap), {status: 200}),
    ) as typeof fetch;

    const r7 = render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByText(/deposits are currently paused; existing capital continues earning private-credit yield/i);
    expect(screen.queryByText(/deposits remain open/i)).toBeNull();
    r7.unmount();

    // 8. CRV-ECV-COW-FC2-07: cowPendingCleanup=true disables Safe settlement & tranche exports
    const pendingCleanupSnap = {
      ...makeApiSnapshot("50000000000"),
      pendingBatchUsdc: "25000000000",
      cowOrderEscrow: "0x5555555555555555555555555555555555555555",
      cowOrderActive: false,
      cowOrderStatus: "idle",
      cowPendingCleanup: true,
    };
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(pendingCleanupSnap), {status: 200}),
    ) as typeof fetch;

    const r8 = render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} showOperatorTools />);
    await screen.findByText(/CoW Protocol emergency cleanup pending:/i);
    expect(
      screen.getByText(/Complete CoW escrow emergency cleanup via reconcileCowOrder\(true\) before settling pending deposit epochs/i),
    ).toBeTruthy();
    expect(screen.getByRole("button", {name: /Stage Collateral Only \(0% LTV\)/i})).toBeDisabled();
    expect(screen.getByRole("button", {name: /Settle & Buy on DEX/i})).toBeDisabled();
    expect(screen.getByRole("button", {name: /^Export Safe JSON$/i})).toBeDisabled();
    r8.unmount();

    // 9. CRV-ECV-COW-FC2-07 fail-closed parseSnapshot: wired escrow with omitted `cowPendingCleanup`
    //    degrades to "unknown" and disables exports
    const legacyMissingCleanupSnap = {
      ...makeApiSnapshot("50000000000"),
      pendingBatchUsdc: "25000000000",
      cowOrderEscrow: "0x5555555555555555555555555555555555555555",
      cowOrderActive: false,
      cowOrderStatus: "idle",
    } as Record<string, unknown>;
    delete legacyMissingCleanupSnap.cowPendingCleanup;
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(legacyMissingCleanupSnap), {status: 200}),
    ) as typeof fetch;

    const r9 = render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} showOperatorTools />);
    await screen.findByText(/CoW Protocol escrow status unavailable:/i);
    expect(screen.getByRole("button", {name: /Stage Collateral Only \(0% LTV\)/i})).toBeDisabled();
    expect(screen.getByRole("button", {name: /^Export Safe JSON$/i})).toBeDisabled();
    r9.unmount();

    // 10. CRV-ECV-COW-FC2-07 TOCTOU guard: fresh quote blocks export if cleanup engages mid-click
    const idleEscrowSnap = {
      ...makeApiSnapshot("50000000000"),
      pendingBatchUsdc: "25000000000",
      cowOrderEscrow: "0x5555555555555555555555555555555555555555",
      cowOrderActive: false,
      cowOrderStatus: "idle",
      cowPendingCleanup: false,
    };
    const toctouCleanupSnap = {
      ...idleEscrowSnap,
      cowPendingCleanup: true,
    };
    let fetchCount = 0;
    globalThis.fetch = vi.fn(async () => {
      fetchCount += 1;
      const body = fetchCount === 1 ? idleEscrowSnap : toctouCleanupSnap;
      return new Response(JSON.stringify(body), {status: 200});
    }) as typeof fetch;

    const r10 = render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} showOperatorTools />);
    const stageBtn = await screen.findByRole("button", {name: /Stage Collateral Only \(0% LTV\)/i});
    await waitFor(() => expect(stageBtn).not.toBeDisabled());
    fireEvent.click(stageBtn);
    await screen.findByText(/Complete CoW escrow emergency cleanup via reconcileCowOrder\(true\) before executing/i);
    expect(screen.getByText(/CoW Protocol emergency cleanup pending:/i)).toBeTruthy();
    r10.unmount();

    // 11. CRV-ECV-COW-FC3-03: Fresh quote revalidates slippage collar against updated on-chain maxSlippageBps
    const wideSlipSnap = {
      ...idleEscrowSnap,
      maxSlippageBps: 200,
    };
    const tightenedSlipSnap = {
      ...idleEscrowSnap,
      maxSlippageBps: 100,
    };
    let slipFetchCount = 0;
    globalThis.fetch = vi.fn(async () => {
      slipFetchCount += 1;
      const body = slipFetchCount === 1 ? wideSlipSnap : tightenedSlipSnap;
      return new Response(JSON.stringify(body), {status: 200});
    }) as typeof fetch;

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} showOperatorTools />);
    const slipInput = await screen.findByLabelText(/Slippage Collar/i);
    fireEvent.change(slipInput, {target: {value: "150"}});
    const stageBtn2 = screen.getByRole("button", {name: /Stage Collateral Only \(0% LTV\)/i});
    await waitFor(() => expect(stageBtn2).not.toBeDisabled());
    fireEvent.click(stageBtn2);
    await screen.findByText(/Slippage collar must be an integer between 10 and 100 bps/i);
    expect(screen.getByText(/Slippage Collar \(bps, max 100\)/i)).toBeTruthy();
  });

  it("renders Live Portfolio Breakdown (sUSDfr, borrowed USDC, QQQx shares, cash buffer), counts unclaimed shares as active, and toggles Your Position vs Total Vault", async () => {
    const livePortfolioSnap = {
      ...makeApiSnapshot("0"),
      totalSupply: "2000000000000000000000", // 2,000 frQQQ total
      activeNavUsdc: "2000000000", // $2,000.00
      debtUsdc: "1370628000", // $1,370.63 borrowed
      morphoCollateralUsdc: "1960000000",
      susdfrExitPriceWad: "1055758000000000000",
      activeIdleUsdc: "40000000", // $40.00 buffer
      trackedSusdfrShares: "1856486064802445660708942000", // 1,856.4861 sUSDfr
      trackedMorphoCollateralShares: "1856486064802445660708942000",
      trackedIdleSusdfrShares: "0",
      trackedTargetBalance: "2020680000000000000", // 2.0207 QQQx
      targetPriceWad: "678300000000000000000",
      navPerShareWad: "1000000000000000000",
      userShareBalance: "0",
      claimableDeposits: [{epochId: "1", shares: "1000000000000000000000"}], // 1,000 frQQQ active unclaimed (50%)
    };
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(livePortfolioSnap), {status: 200})) as typeof fetch;

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} vaults={BOTH_VAULTS} />);
    await screen.findByTestId("ecv-portfolio-view");

    // Defaults to Your Position (50% pro-rata of vault) even though shares are unclaimed
    expect(screen.getByText(/50\.00% of frQQQ/i)).toBeTruthy();
    expect(screen.getByTestId("portfolio-susdfr-amount").textContent).toContain("928.243");
    expect(screen.getByTestId("portfolio-borrowed-usdc").textContent).toContain("$685.31");
    expect(screen.getByTestId("portfolio-target-shares").textContent).toContain("1.0103");
    expect(screen.getByTestId("portfolio-target-shares").textContent).toContain("QQQx");
    expect(screen.getByTestId("portfolio-idle-usdc").textContent).toContain("$20.00");
    expect(screen.getByText(/1,000 frQQQ \(active in vault\)/i)).toBeTruthy();
    expect(screen.getByText(/Why claim\?/i)).toBeTruthy();
    expect(screen.getByRole("button", {name: /^Claim frQQQ$/i})).toBeTruthy();

    // Switching to Total Vault displays full 100% vault balance sheet
    fireEvent.click(screen.getByRole("button", {name: /^Total Vault$/i}));
    expect(screen.getByTestId("portfolio-susdfr-amount").textContent).toContain("1,856.4861");
    expect(screen.getByTestId("portfolio-borrowed-usdc").textContent).toContain("$1,370.63");
    expect(screen.getByTestId("portfolio-target-shares").textContent).toContain("2.0207");
    expect(screen.getByTestId("portfolio-idle-usdc").textContent).toContain("$40.00");
  });

  it("explains clearly why 0 QQQx and $0.00 borrowed USDC are held when Stage 1 sUSDfr is active and Stage 2 awaits tight liquidity", async () => {
    const stagedOnlySnap = {
      ...makeApiSnapshot("0"),
      totalSupply: "1000000000000000000000", // 1,000 frQQQ
      activeNavUsdc: "1000000000", // $1,000.00
      debtUsdc: "0",
      ltvBps: "0",
      borrowRateBps: "22",
      morphoCollateralUsdc: "980000000",
      availableMorphoUsdc: "7000000000",
      susdfrExitPriceWad: "1055758000000000000",
      activeIdleUsdc: "20000000",
      trackedSusdfrShares: "928243032401222830354471000", // 928.243 sUSDfr
      trackedMorphoCollateralShares: "928243032401222830354471000",
      trackedIdleSusdfrShares: "0",
      trackedTargetBalance: "0",
      targetPriceWad: "678300000000000000000",
      navPerShareWad: "1000000000000000000",
      userShareBalance: "0",
      claimableDeposits: [{epochId: "1", shares: "1000000000000000000000"}],
    };
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(stagedOnlySnap), {status: 200})) as typeof fetch;

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} vaults={BOTH_VAULTS} />);
    await screen.findByTestId("ecv-slippage-shield-banner");

    expect(screen.getByTestId("ecv-slippage-shield-banner").textContent).toContain("Stage 1 active");
    expect(screen.getByTestId("ecv-slippage-shield-banner").textContent).toContain("1.00% slippage shield");
    expect(screen.getByTestId("portfolio-equity-pending-reason").textContent).toContain(
      "Why do you hold 0 QQQx and $0.00 borrowed USDC right now?",
    );
    expect(screen.getByText(/Net position value \(NAV\):/i)).toBeTruthy();
  });

  it("fetches and displays live CoW/DEX slippage when clicking Get Current Quote and clears on vault switch", async () => {
    const baseSnap = {
      ...makeApiSnapshot("0"),
      totalSupply: "1000000000000000000000",
      activeNavUsdc: "1000000000",
      debtUsdc: "0",
      ltvBps: "0",
      morphoCollateralUsdc: "980000000",
      availableMorphoUsdc: "7000000000",
      trackedSusdfrShares: "928243032401222830354471000",
      trackedTargetBalance: "0",
      targetPriceWad: "678300000000000000000",
    };
    const quotePayload = {
      vaultAddress: VAULT_ADDR,
      symbol: "frQQQ",
      quoteUsdc: "686000000",
      quoteSizeReason: "pending_sleeve",
      targetDecimals: 18,
      oraclePriceWad: "678300000000000000000",
      maxSlippageBps: 100,
      bestVenue: "cow",
      bestOut: "83756922236701816",
      bestImpliedPriceWad: "8190367818000000000000",
      bestSlippageBps: 9171,
      withinShield: false,
      dexOut: "0",
      cowOut: "83756922236701816",
      cowFeeUsdc: "166432",
      cowError: null,
      quotedAtIso: "2026-12-20T17:10:00.000Z",
    };
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/equity-carry/quote")) {
        return new Response(JSON.stringify(quotePayload), {status: 200});
      }
      return new Response(JSON.stringify(baseSnap), {status: 200});
    }) as typeof fetch;

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} vaults={BOTH_VAULTS} />);
    const quoteBtn = await screen.findByTestId("ecv-get-quote-btn");
    fireEvent.click(quoteBtn);

    const resBox = await screen.findByTestId("ecv-live-quote-result");
    expect(resBox.textContent).toContain("Blocked by 1.00% slippage shield");
    expect(resBox.textContent).toContain("91.71% slippage");
    expect(resBox.textContent).toContain("CoW Protocol");

    // Switching to frSPY immediately clears the previous frQQQ quote result
    fireEvent.click(screen.getByRole("tab", {name: /frSPY/i}));
    await waitFor(() => expect(screen.queryByTestId("ecv-live-quote-result")).toBeNull());
  });

  it("renders a single Get Current Quote button, displays Updating... during NAV/Morpho outages, elevates Deposits Paused, shows pending withdrawal shares, supports keyboard tab nav, and clears status on account switch", async () => {
    const outagePausedSnap = {
      ...makeApiSnapshot("0"),
      totalSupply: "1000000000000000000000",
      activeNavUsdc: null,
      grossUsdc: null,
      debtUsdc: null,
      morphoCollateralUsdc: null,
      susdfrExitPriceWad: "0",
      navPerShareWad: null,
      navUnavailable: true,
      morphoHealthUnavailable: true,
      depositsPaused: true,
      trackedSusdfrShares: "928243032401222830354471000",
      trackedTargetBalance: "0",
      userShareBalance: "500000000000000000000",
      userPendingRedeemShares: "125000000000000000000",
    };
    const exactOracleQuote = {
      vaultAddress: VAULT_ADDR,
      symbol: "frQQQ",
      quoteUsdc: "686000000",
      quoteSizeReason: "sample",
      targetDecimals: 18,
      oraclePriceWad: "678300000000000000000",
      maxSlippageBps: 100,
      bestVenue: "dex",
      bestOut: "1011351909184726522",
      bestImpliedPriceWad: "678300000000000000000",
      bestSlippageBps: 0,
      withinShield: true,
      dexOut: "1011351909184726522",
      dexError: null,
      cowOut: "0",
      cowFeeUsdc: "0",
      cowError: null,
      quotedAtIso: "2026-12-20T17:45:00.000Z",
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/equity-carry/quote")) {
        return new Response(JSON.stringify(exactOracleQuote), {status: 200});
      }
      if (url.includes(VAULT_FRSPY_ADDR)) {
        return new Response(
          JSON.stringify({...makeApiSnapshot("0"), vaultAddress: VAULT_FRSPY_ADDR, symbol: "frSPY"}),
          {status: 200},
        );
      }
      return new Response(JSON.stringify(outagePausedSnap), {status: 200});
    }) as typeof fetch;

    const {rerender} = render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} vaults={BOTH_VAULTS} />);
    await screen.findByText(/Deposits are currently paused\./i);

    // Status pill prioritizes Deposits Paused even during an outage
    expect(screen.getAllByText(/^Deposits Paused$/).length).toBeGreaterThanOrEqual(1);
    // Outage displays "Updating..." for portfolio debt & equity status — never fabricated "$0.00" or slippage shield
    expect(screen.getByTestId("portfolio-borrowed-usdc").textContent).toContain("Updating...");
    expect(screen.queryByText(/Held by 1\.00% slippage shield/i)).toBeNull();
    // Pending quarterly redemption shares appear explicitly in Withdraw card
    expect(screen.getByTestId("ecv-pending-redeem-box").textContent).toContain("125 frQQQ");
    // Exactly ONE Get Current Quote button
    expect(screen.getAllByRole("button", {name: /Get Current Quote/i}).length).toBe(1);

    // Clicking Get Current Quote with 0 bps renders "At oracle (0.00%)" + UTC time + institutional $678.30 formatting
    fireEvent.click(screen.getByTestId("ecv-get-quote-btn"));
    const quoteRes = await screen.findByTestId("ecv-live-quote-result");
    expect(quoteRes.textContent).toContain("At oracle (0.00%)");
    expect(quoteRes.textContent).toContain("$678.30 oracle");
    expect(quoteRes.textContent).toContain("17:45:00 UTC");

    // Keyboard ArrowRight on tablist moves to frSPY
    const frQqqTab = screen.getByRole("tab", {name: /frQQQ/i});
    fireEvent.keyDown(frQqqTab, {key: "ArrowRight"});
    await screen.findByText(/Get Paid to Own S&P 500/i);

    // Account switch clears redeemInput cleanly
    const redeemField = screen.getByLabelText(/Shares \(frSPY\)/i) as HTMLInputElement;
    fireEvent.change(redeemField, {target: {value: "12.5"}});
    expect(redeemField.value).toBe("12.5");
    mocks.account = ACCOUNT_B;
    rerender(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} vaults={BOTH_VAULTS} />);
    // R3-L-01: Deposit Available and Withdraw Wallet balance show Loading... while switched wallet refreshes (no $0.00 flash)
    expect(screen.getAllByText(/^Loading\.\.\.$/).length).toBeGreaterThanOrEqual(2);
    expect((screen.getByLabelText(/Shares \(frSPY\)/i) as HTMLInputElement).value).toBe("");
  });

  it("preserves in-flight tx lock across vault tab round-trips, does not wedge quote loading on account switch, and reconciles coexisting position segments (R2-H-01, R2-M-01, R2-M-04)", async () => {
    let resolveQuote!: (res: Response) => void;
    let resolveReceipt!: (value: {status: "success"; transactionHash: Hex}) => void;
    mocks.writeContract.mockResolvedValueOnce(ORIG_HASH);
    mocks.waitForTransactionReceipt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReceipt = resolve;
        }),
    );

    const coexistingSnap = {
      ...makeApiSnapshot("50000000000"),
      totalSupply: "1000000000000000000000",
      debtUsdc: "0",
      ltvBps: "0",
      availableMorphoUsdc: "0", // awaiting_borrow
      morphoCollateralUsdc: "980000000",
      trackedSusdfrShares: "928243032401222830354471000",
      trackedTargetBalance: "0",
      userPendingDeposit: "1000000000", // $1,000 queued
      userPendingRedeemShares: "200000000000000000000", // 200 frQQQ withdrawing ($200 at $1 NAV)
      claimableRedeems: [{epochId: "1", usdcOut: "500000000", shares: "500000000000000000000"}], // $500 claimable
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/equity-carry/quote")) {
        return new Promise<Response>((resolve) => {
          resolveQuote = resolve;
        });
      }
      if (url.includes(VAULT_FRSPY_ADDR)) {
        return new Response(
          JSON.stringify({...makeApiSnapshot("50000000000"), vaultAddress: VAULT_FRSPY_ADDR, symbol: "frSPY"}),
          {status: 200},
        );
      }
      return new Response(JSON.stringify(coexistingSnap), {status: 200});
    }) as typeof fetch;

    const {rerender} = render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} vaults={BOTH_VAULTS} />);
    await screen.findByText(/awaiting Morpho Blue borrow liquidity/i);

    // Honest Stage-1 headline + coexisting position segments ($1,000 + $200 + $500 = $1,700.00)
    const heroHeading = screen.getByRole("heading", {level: 2});
    expect(heroHeading.textContent).toMatch(/Vault sUSDfr collateral currently earns\s+15\.29% APY/i);
    expect(heroHeading.textContent).toMatch(/targeting\s+10\.83% APY\s+net carry once QQQ deploys/i);
    expect(screen.getByText(/\$1,700\.00/)).toBeTruthy();
    expect(screen.getByText(/\+\$1,000\.00 queued · 200 frQQQ withdrawing · \$500\.00 claimable/i)).toBeTruthy();

    // Start Deposit tx on frQQQ, switch frQQQ -> frSPY -> frQQQ while tx is in flight
    const depBtn = screen.getByRole("button", {name: /^Deposit USDC$/i});
    fireEvent.click(depBtn);
    await waitFor(() => expect(mocks.writeContract).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("tab", {name: /frSPY/i}));
    await screen.findByText(/Get Paid to Own S&P 500/i);
    // frSPY must NOT be blocked by frQQQ's in-flight tx
    const spyDepBtn = await screen.findByRole("button", {name: /^Deposit USDC$/i});
    await waitFor(() => expect(spyDepBtn).not.toBeDisabled());

    // Return to frQQQ while tx is STILL pending -> button remains disabled ("Request Deposit...")
    fireEvent.click(screen.getByRole("tab", {name: /frQQQ/i}));
    const pendingBtn = await screen.findByRole("button", {name: /Request Deposit\.\.\./i});
    expect(pendingBtn).toBeDisabled();

    // Start Get Current Quote, then switch account mid-quote -> quote must NOT wedge loading!
    const quoteBtn = await screen.findByTestId("ecv-get-quote-btn");
    fireEvent.click(quoteBtn);
    expect(screen.getByTestId("ecv-get-quote-btn")).toBeDisabled();

    mocks.account = ACCOUNT_B;
    rerender(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} vaults={BOTH_VAULTS} />);
    // R3-L-01: Deposit Available and Withdraw Wallet balance show Loading... while switched wallet refreshes (no $0.00 flash)
    expect(screen.getAllByText(/^Loading\.\.\.$/).length).toBeGreaterThanOrEqual(2);

    await act(async () => {
      resolveQuote(
        new Response(
          JSON.stringify({
            vaultAddress: VAULT_ADDR,
            symbol: "frQQQ",
            quoteUsdc: "686000000",
            quoteSizeReason: "sample",
            targetDecimals: 18,
            oraclePriceWad: "678300000000000000000",
            maxSlippageBps: 100,
            bestVenue: "none",
            bestOut: "0",
            bestImpliedPriceWad: null,
            bestSlippageBps: null,
            withinShield: false,
            dexOut: "0",
            dexError: null,
            cowOut: "0",
            cowFeeUsdc: "0",
            cowError: "CoW NoLiquidity",
            quotedAtIso: "2026-12-20T17:55:00.000Z",
          }),
          {status: 200},
        ),
      );
      resolveReceipt({status: "success", transactionHash: ORIG_HASH});
      await new Promise((r) => setTimeout(r, 0));
    });

    const quoteRes = await screen.findByTestId("ecv-live-quote-result");
    expect(quoteRes.textContent).toContain("No live executable quote available right now");
    expect(screen.getByTestId("ecv-get-quote-btn")).not.toBeDisabled();
  });

  it("shows Unavailable pills with a Retry button on API error and recovers when retried", async () => {
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({error: "vault_read_failed"}), {status: 503});
      }
      return new Response(JSON.stringify(makeApiSnapshot("50000000000")), {status: 200});
    }) as typeof fetch;

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);

    await screen.findByText(/Unable to load vault data: vault_read_failed/i);
    expect(screen.queryByText(/^Loading\.\.\.$/)).toBeNull();
    expect(screen.getAllByText(/^Unavailable$/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole("button", {name: /Vault Data Unavailable/i})).toBeDisabled();

    const retryBtn = screen.getByRole("button", {name: /^Retry$/i});
    fireEvent.click(retryBtn);

    await screen.findByRole("button", {name: /^Deposit USDC$/i});
    expect(screen.queryByText(/Unable to load vault data/i)).toBeNull();
  });

  it("shows inline TVL cap warning and disables Deposit when entered amount exceeds vault capacity", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ...makeApiSnapshot("50000000000000"),
          userUsdcBalance: "50000000000000", // $50M wallet balance
          tvlCapUsdc: "25000000000000", // $25M TVL cap
        }),
        {status: 200},
      ),
    ) as typeof fetch;

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByRole("button", {name: /^Deposit USDC$/i});

    const depositInput = screen.getByLabelText(/Amount \(USDC\)/i);
    fireEvent.change(depositInput, {target: {value: "30000000"}});

    expect(screen.getByText(/Exceeds remaining vault capacity \(cap \$25,000,000\.00\)/i)).toBeTruthy();
    expect(screen.getByRole("button", {name: /^Deposit USDC$/i})).toBeDisabled();
  });
});
