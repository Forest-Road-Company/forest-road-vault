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

  it("renders the Instant Liquidity Pool, quotes live Instant Exit & Discount Buy, executes approve+swapExactIn, and surfaces circuit breakers", async () => {
    const HOOK_ADDR: Address = "0xD5cefA8ac1EC3E52c001D6E8AE4b7370c7442888";
    const DISCOUNT_ROUTER: Address = "0x37C4459636a9AaF4Fa82c44Aa01F661dD09A22ae";

    const snapWithHook = {
      ...makeApiSnapshot("50000000000"),
      totalSupply: (1_100n * 10n ** 18n).toString(),
      blockTimestamp: "1766957000",
      userShareBalance: (500n * 10n ** 18n).toString(),
      userShareDiscountAllowance: "0",
      userUsdcBalance: "50000000000",
      userUsdcDiscountAllowance: "0",
      discountHook: {
        hookAddress: HOOK_ADDR,
        routerAddress: DISCOUNT_ROUTER,
        authorized: true,
        sellDiscountBps: 500,
        resaleSpreadBps: -150,
        resaleEnabled: true,
        paused: false,
        maxPrimaryFeedAge: "90000",
        mgmtFeeHaircutBps: 15,
        vaultPerfFeeBps: 500,
        dailyUsdcOutflowCap: "50000000000",
        maxSingleSwapUsdc: "50000000000",
        currentWindowOutflowUsdc: "0",
        remainingDailyOutflowUsdc: "50000000000",
        totalUsdcOutflowLifetime: "0",
        totalUsdcResaleInflowLifetime: "0",
        usdcAvailable: "25000000000",
        sharesAvailable: (200n * 10n ** 18n).toString(),
      },
    };

    let quoteCircuitBroken = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/equity-carry/discount-quote")) {
        const parsed = new URL(url, "https://forestroadvault.com");
        const side = parsed.searchParams.get("side");
        const amountIn = parsed.searchParams.get("amountIn") ?? "0";
        if (quoteCircuitBroken) {
          return new Response(
            JSON.stringify({
              side,
              amountIn,
              executable: false,
              amountOut: "0",
              minAmountOutDefault: "0",
              navPerShareWad: null,
              impliedPriceWad: null,
              errorCode: "DiscountHook_PrimaryFeedStale",
              reason: "Chainlink 24/5 equity feed is currently closed or updating; instant swaps resume once live pricing updates.",
              blockTimestamp: "1766957000",
              quotedAtIso: "2026-12-28T21:30:00.000Z",
            }),
            {status: 200},
          );
        }
        if (side === "sell") {
          return new Response(
            JSON.stringify({
              side: "sell",
              amountIn,
              executable: true,
              amountOut: "94717571",
              minAmountOutDefault: "94243983",
              navPerShareWad: "997027063000000000",
              impliedPriceWad: "947175710000000000",
              errorCode: null,
              reason: null,
              blockTimestamp: "1766957000",
              quotedAtIso: "2026-12-28T21:30:00.000Z",
            }),
            {status: 200},
          );
        }
        return new Response(
          JSON.stringify({
            side: "buy",
            amountIn,
            executable: true,
            amountOut: (101_522_842_639_593_908_629n).toString(),
            minAmountOutDefault: (101_015_228_426_395_939_086n).toString(),
            navPerShareWad: "1000000000000000000",
            impliedPriceWad: "985000000000000000",
            errorCode: null,
            reason: null,
            blockTimestamp: "1766957000",
            quotedAtIso: "2026-12-28T21:30:00.000Z",
          }),
          {status: 200},
        );
      }
      return new Response(JSON.stringify(snapWithHook), {status: 200});
    }) as typeof fetch;

    mocks.writeContract.mockResolvedValue(ORIG_HASH);
    mocks.waitForTransactionReceipt.mockResolvedValue({status: "success", transactionHash: ORIG_HASH});

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);

    // Panel renders live USDC buffer & dynamic pricing rules
    const panel = await screen.findByTestId("ecv-discount-hook-panel");
    expect(panel.textContent).toContain("$25,000.00");
    expect(panel.textContent).toContain("0.950x NAV");
    expect(panel.textContent).toContain("0.985x NAV");

    // Enter 100 frQQQ to Instant Exit -> debounced quote renders $94.72 USDC & approves + executes swapExactIn
    const amountInput = screen.getByTestId("ecv-discount-amount-input");
    fireEvent.change(amountInput, {target: {value: "100"}});

    const quoteOut = await screen.findByTestId("ecv-discount-quote-out", {}, {timeout: 3000});
    expect(quoteOut.textContent).toContain("$94.72 USDC");

    const swapBtn = screen.getByTestId("ecv-discount-swap-btn");
    expect(swapBtn.textContent).toMatch(/Approve & Instant Exit frQQQ/i);
    expect(swapBtn).not.toBeDisabled();
    fireEvent.click(swapBtn);

    await waitFor(() => expect(mocks.writeContract).toHaveBeenCalledTimes(2));
    // Call 1: frQQQ.approve(discountRouter, 100e18)
    expect(mocks.writeContract.mock.calls[0]?.[0]).toMatchObject({
      address: VAULT_ADDR,
      functionName: "approve",
      args: [DISCOUNT_ROUTER, 100n * 10n ** 18n],
    });
    // Call 2: discountRouter.swapExactIn(hook, true, 100e18, 94_243_983, account, deadline)
    expect(mocks.simulateContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: DISCOUNT_ROUTER,
        functionName: "swapExactIn",
      }),
    );
    const swapCall = mocks.writeContract.mock.calls[1]?.[0] as {
      address: Address;
      functionName: string;
      args: [Address, boolean, bigint, bigint, Address, bigint];
    };
    expect(swapCall.address).toBe(DISCOUNT_ROUTER);
    expect(swapCall.functionName).toBe("swapExactIn");
    expect(swapCall.args[0]).toBe(HOOK_ADDR);
    expect(swapCall.args[1]).toBe(true);
    expect(swapCall.args[2]).toBe(100n * 10n ** 18n);
    expect(swapCall.args[3]).toBe(94_243_983n);
    expect(swapCall.args[4]).toBe(ACCOUNT_A);
    expect(swapCall.args[5]).toBeGreaterThan(1_766_957_000n);

    // Switch to Discount Buy, simulate circuit-breaker revert -> button disabled and reason shown
    quoteCircuitBroken = true;
    fireEvent.click(screen.getByTestId("ecv-discount-mode-buy"));
    fireEvent.change(screen.getByTestId("ecv-discount-amount-input"), {target: {value: "100"}});
    const quoteBox = await screen.findByTestId("ecv-discount-quote-box", {}, {timeout: 3000});
    await waitFor(() => expect(quoteBox.textContent).toMatch(/Chainlink 24\/5 equity feed/i));
    expect(screen.getByTestId("ecv-discount-swap-btn")).toBeDisabled();
  });

  it("shows Unfunded status and disables swap CTA when pool has zero USDC and zero share inventory", async () => {
    const unfundedSnap = {
      ...makeApiSnapshot("50000000000"),
      symbol: "frSPY",
      discountHook: {
        hookAddress: "0x95151bCc474A2d6E07e5864f71843a001F1ae888" as Address,
        routerAddress: "0x37C4459636a9AaF4Fa82c44Aa01F661dD09A22ae" as Address,
        authorized: true,
        sellDiscountBps: 500,
        resaleSpreadBps: -150,
        resaleEnabled: true,
        paused: false,
        maxPrimaryFeedAge: "90000",
        mgmtFeeHaircutBps: 15,
        vaultPerfFeeBps: 500,
        dailyUsdcOutflowCap: "50000000000",
        maxSingleSwapUsdc: "50000000000",
        currentWindowOutflowUsdc: "0",
        remainingDailyOutflowUsdc: "50000000000",
        totalUsdcOutflowLifetime: "0",
        totalUsdcResaleInflowLifetime: "0",
        usdcAvailable: "0",
        sharesAvailable: "0",
      },
    };
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(unfundedSnap), {status: 200})) as typeof fetch;

    render(<EquityCarryVaultSurface vaultAddress={VAULT_FRSPY_ADDR} />);
    const panel = await screen.findByTestId("ecv-discount-hook-panel");
    expect(panel.textContent).toContain("Unfunded");
    const btn = screen.getByTestId("ecv-discount-swap-btn");
    expect(btn.textContent).toMatch(/Pool Unfunded/i);
    expect(btn).toBeDisabled();
  });

  it("merges fresh discount-quote pool telemetry to unblock zero-inventory Discount Buy (H-1), prevents stale post-swap quotes (H-2), and guards approve-to-swap TOCTOU & sanctioned wallets (H-3)", async () => {
    const HOOK_ADDR: Address = "0xD5cefA8ac1EC3E52c001D6E8AE4b7370c7442888";
    const DISCOUNT_ROUTER: Address = "0x37C4459636a9AaF4Fa82c44Aa01F661dD09A22ae";

    // Start like live mainnet today: $25,000 USDC buffer, 0 sharesAvailable
    const initialSnap = {
      ...makeApiSnapshot("50000000000"),
      totalSupply: (1_100n * 10n ** 18n).toString(),
      blockTimestamp: "1766957000",
      userShareBalance: (500n * 10n ** 18n).toString(),
      userShareDiscountAllowance: "0",
      userUsdcBalance: "50000000000",
      userUsdcDiscountAllowance: "0",
      userJurisdictionBlocked: false,
      discountHook: {
        hookAddress: HOOK_ADDR,
        routerAddress: DISCOUNT_ROUTER,
        authorized: true,
        sellDiscountBps: 500,
        resaleSpreadBps: -150,
        resaleEnabled: true,
        paused: false,
        maxPrimaryFeedAge: "90000",
        mgmtFeeHaircutBps: 15,
        vaultPerfFeeBps: 500,
        dailyUsdcOutflowCap: "50000000000",
        maxSingleSwapUsdc: "50000000000",
        currentWindowOutflowUsdc: "0",
        remainingDailyOutflowUsdc: "50000000000",
        totalUsdcOutflowLifetime: "0",
        totalUsdcResaleInflowLifetime: "0",
        usdcAvailable: "25000000000",
        sharesAvailable: "0",
      },
    };

    let quoteCallCount = 0;
    let postApproveDrop = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/equity-carry/discount-quote")) {
        quoteCallCount += 1;
        const parsed = new URL(url, "https://forestroadvault.com");
        const side = parsed.searchParams.get("side");
        const amountIn = parsed.searchParams.get("amountIn") ?? "0";
        if (postApproveDrop) {
          // Simulates >0.50% adverse price move during approval confirmation (H-3)
          return new Response(
            JSON.stringify({
              side,
              amountIn,
              executable: true,
              amountOut: (99n * 10n ** 18n).toString(),
              minAmountOutDefault: (98_505_000_000_000_000_000n).toString(),
              navPerShareWad: "1020000000000000000",
              impliedPriceWad: "1010101010101010101",
              errorCode: null,
              reason: null,
              blockTimestamp: "1766957040",
              quotedAtIso: "2026-12-28T21:30:40.000Z",
              authorized: true,
              paused: false,
              resaleEnabled: true,
              sellDiscountBps: 500,
              resaleSpreadBps: -150,
              usdcAvailable: "24800000000",
              sharesAvailable: (200n * 10n ** 18n).toString(),
              remainingDailyOutflowUsdc: "49800000000",
              maxSingleSwapUsdc: "50000000000",
            }),
            {status: 200},
          );
        }
        return new Response(
          JSON.stringify({
            side,
            amountIn,
            executable: true,
            amountOut: (101_522_842_639_593_908_629n).toString(),
            minAmountOutDefault: (101_015_228_426_395_939_086n).toString(),
            navPerShareWad: "1000000000000000000",
            impliedPriceWad: "985000000000000000",
            errorCode: null,
            reason: null,
            blockTimestamp: "1766957020",
            quotedAtIso: "2026-12-28T21:30:20.000Z",
            authorized: true,
            paused: false,
            resaleEnabled: true,
            sellDiscountBps: 500,
            resaleSpreadBps: -150,
            usdcAvailable: "24800000000",
            sharesAvailable: (200n * 10n ** 18n).toString(),
            remainingDailyOutflowUsdc: "49800000000",
            maxSingleSwapUsdc: "50000000000",
          }),
          {status: 200},
        );
      }
      return new Response(JSON.stringify(initialSnap), {status: 200});
    }) as typeof fetch;

    let resolveApprove!: (hash: Hex) => void;
    mocks.writeContract.mockImplementation(
      () =>
        new Promise<Hex>((resolve) => {
          resolveApprove = resolve;
        }),
    );
    mocks.waitForTransactionReceipt.mockResolvedValue({status: "success", transactionHash: ORIG_HASH});

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByTestId("ecv-discount-hook-panel");
    expect(screen.getByTestId("ecv-discount-shares-available").textContent).toContain("0 frQQQ");

    // H-1: Switch to Discount Buy (initially 0 inventory); entering 100 USDC fetches fresh quote with 200 sharesAvailable
    fireEvent.click(screen.getByTestId("ecv-discount-mode-buy"));
    expect(screen.getByTestId("ecv-discount-swap-btn")).toBeDisabled();
    fireEvent.change(screen.getByTestId("ecv-discount-amount-input"), {target: {value: "100"}});

    await screen.findByTestId("ecv-discount-quote-out", {}, {timeout: 3000});
    expect(screen.getByTestId("ecv-discount-shares-available").textContent).toContain("200 frQQQ");
    expect(screen.getByTestId("ecv-discount-swap-btn")).not.toBeDisabled();

    // H-3: Start Approve & Buy -> controls MUST disable during in-flight approval, and post-approval adverse price move aborts cleanly before swapExactIn!
    postApproveDrop = true;
    fireEvent.click(screen.getByTestId("ecv-discount-swap-btn"));
    await waitFor(() => expect(screen.getByTestId("ecv-discount-mode-sell")).toBeDisabled());
    expect(screen.getByTestId("ecv-discount-amount-input")).toBeDisabled();

    await act(async () => {
      resolveApprove(ORIG_HASH);
      await new Promise((r) => setTimeout(r, 0));
    });

    await screen.findByText(/moved outside your 0\.50% slippage protection/i);
    // Only approve was sent; swapExactIn was aborted cleanly without loosening slippage!
    expect(mocks.writeContract).toHaveBeenCalledTimes(1);
    expect(quoteCallCount).toBe(2);

    // H-2: Toggling Sell -> Buy and re-entering "100" triggers a fresh quote instead of reusing stale cached quote
    fireEvent.click(screen.getByTestId("ecv-discount-mode-sell"));
    fireEvent.click(screen.getByTestId("ecv-discount-mode-buy"));
    fireEvent.change(screen.getByTestId("ecv-discount-amount-input"), {target: {value: "100"}});
    expect(screen.getByTestId("ecv-discount-swap-btn").textContent).toMatch(/Quoting On-Chain/i);
    await waitFor(() => expect(quoteCallCount).toBe(3), {timeout: 3000});

    // H-3: Sanctioned wallet blocked prior to approve
    cleanup();
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({...initialSnap, userJurisdictionBlocked: true}), {status: 200}),
    ) as typeof fetch;
    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByTestId("ecv-discount-hook-panel");
    const restrictedBtn = screen.getByTestId("ecv-discount-swap-btn");
    expect(restrictedBtn.textContent).toMatch(/Wallet Restricted/i);
    expect(restrictedBtn).toBeDisabled();
  });

  it("enforces allowlist & depositsPaused Buy gates, recovers from post-approval re-quote failure & invalid-input round-trips, rejects stale telemetry, surfaces local status, and caps MAX to pool liquidity", async () => {
    const HOOK_ADDR: Address = "0xD5cefA8ac1EC3E52c001D6E8AE4b7370c7442888";
    const DISCOUNT_ROUTER: Address = "0x37C4459636a9AaF4Fa82c44Aa01F661dD09A22ae";

    const baseSnap = {
      ...makeApiSnapshot("50000000000"),
      totalSupply: (50_000n * 10n ** 18n).toString(),
      navPerShareWad: (10n ** 18n).toString(),
      blockTimestamp: "1766957100",
      allowlistEnabled: true,
      userAllowlisted: false,
      depositsPaused: false,
      userShareBalance: (50_000n * 10n ** 18n).toString(),
      userShareDiscountAllowance: "0",
      userUsdcBalance: "50000000000",
      userUsdcDiscountAllowance: "0",
      discountHook: {
        hookAddress: HOOK_ADDR,
        routerAddress: DISCOUNT_ROUTER,
        authorized: true,
        sellDiscountBps: 500,
        resaleSpreadBps: -150,
        resaleEnabled: true,
        paused: false,
        maxPrimaryFeedAge: "90000",
        mgmtFeeHaircutBps: 15,
        vaultPerfFeeBps: 500,
        dailyUsdcOutflowCap: "50000000000",
        maxSingleSwapUsdc: "50000000000",
        currentWindowOutflowUsdc: "0",
        remainingDailyOutflowUsdc: "10000000000", // $10,000 remaining daily cap < $25,000 USDC buffer
        totalUsdcOutflowLifetime: "0",
        totalUsdcResaleInflowLifetime: "0",
        usdcAvailable: "25000000000",
        sharesAvailable: (500n * 10n ** 18n).toString(),
      },
    };

    const quoteUrls: string[] = [];
    let nextQuoteShouldFail = false;
    let quoteBlockTs = "1766957050"; // Stale (< 1766957100) initially to test monotonic guard (M-10)
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/equity-carry/discount-quote")) {
        quoteUrls.push(url);
        if (nextQuoteShouldFail) {
          nextQuoteShouldFail = false;
          return new Response(JSON.stringify({error: "quote_failed"}), {status: 502});
        }
        const parsed = new URL(url, "https://forestroadvault.com");
        const side = parsed.searchParams.get("side") ?? "sell";
        const amountIn = parsed.searchParams.get("amountIn") ?? "0";
        return new Response(
          JSON.stringify({
            side,
            amountIn,
            executable: true,
            amountOut: side === "sell" ? "95000000" : (101_522_842_639_593_908_629n).toString(),
            minAmountOutDefault: side === "sell" ? "94525000" : (101_015_228_426_395_939_086n).toString(),
            navPerShareWad: "1000000000000000000",
            impliedPriceWad: side === "sell" ? "950000000000000000" : "985000000000000000",
            errorCode: null,
            reason: null,
            blockTimestamp: quoteBlockTs,
            quotedAtIso: "2026-12-28T21:35:00.000Z",
            authorized: true,
            paused: false,
            resaleEnabled: true,
            sellDiscountBps: 500,
            resaleSpreadBps: -150,
            // Would drop usdcAvailable to $1,000 if stale blockTimestamp were wrongly accepted
            usdcAvailable: "1000000000",
            sharesAvailable: (500n * 10n ** 18n).toString(),
            remainingDailyOutflowUsdc: "1000000000",
            maxSingleSwapUsdc: "50000000000",
          }),
          {status: 200},
        );
      }
      return new Response(JSON.stringify(baseSnap), {status: 200});
    }) as typeof fetch;

    mocks.writeContract.mockResolvedValue(ORIG_HASH);
    mocks.waitForTransactionReceipt.mockResolvedValue({status: "success", transactionHash: ORIG_HASH});

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByTestId("ecv-discount-hook-panel");

    // 1. Withdraw quick-link reports min(usdcAvailable, remainingDailyOutflowUsdc) = $10,000.00 (not $25,000.00)
    expect(screen.getByText(/Use the Instant Liquidity Pool below/i).parentElement?.textContent).toContain("$10,000.00");

    // 2. High #3: Non-allowlisted user blocked on Discount Buy prior to approve, while Instant Exit stays allowed
    fireEvent.click(screen.getByTestId("ecv-discount-mode-buy"));
    expect(screen.getByTestId("ecv-discount-swap-btn").textContent).toMatch(/Wallet Not Allowlisted/i);
    expect(screen.getByTestId("ecv-discount-swap-btn")).toBeDisabled();
    expect(screen.getByText(/restricts new share acquisitions to allowlisted wallets/i)).toBeTruthy();

    // 3. Clicking Withdraw quick-link switches mode back to Instant Exit ("sell")
    fireEvent.click(screen.getByText(/Use the Instant Liquidity Pool below/i));
    expect(screen.getByTestId("ecv-discount-mode-sell").getAttribute("aria-pressed")).toBe("true");

    // 4. Smart pool-capped MAX caps 50,000 frQQQ down to ~$10,500 shares for $10k remaining daily cap and quotes immediately
    fireEvent.click(screen.getByLabelText(/Max shares instant exit/i));
    const maxInputVal = Number((screen.getByTestId("ecv-discount-amount-input") as HTMLInputElement).value);
    expect(maxInputVal).toBeGreaterThan(10_000);
    expect(maxInputVal).toBeLessThan(11_000);
    expect(screen.getByText(/Capped to estimated pool USDC buffer/i)).toBeTruthy();
    await screen.findByTestId("ecv-discount-quote-out", {}, {timeout: 3000});
    // Medium #10: Stale quote (blockTimestamp 1766957050 < 1766957100) MUST NOT overwrite $25,000.00 buffer to $1,000.00!
    expect(screen.getByTestId("ecv-discount-usdc-available").textContent).toContain("$25,000.00");

    // 5. Medium #8: Invalid-to-valid input round-trip ("100" -> "100a" -> "100") never flashes stale quote & re-quotes
    quoteBlockTs = "1766957120";
    fireEvent.change(screen.getByTestId("ecv-discount-amount-input"), {target: {value: "100"}});
    await waitFor(() => expect(quoteUrls.length).toBe(2), {timeout: 3000});
    await screen.findByTestId("ecv-discount-quote-out", {}, {timeout: 3000});
    fireEvent.change(screen.getByTestId("ecv-discount-amount-input"), {target: {value: "100a"}});
    expect(screen.queryByTestId("ecv-discount-quote-box")).toBeNull();
    fireEvent.change(screen.getByTestId("ecv-discount-amount-input"), {target: {value: "100"}});
    expect(screen.getByTestId("ecv-discount-swap-btn").textContent).toMatch(/Quoting On-Chain/i);
    await waitFor(() => expect(quoteUrls.length).toBe(3), {timeout: 3000});
    await screen.findByTestId("ecv-discount-quote-out", {}, {timeout: 3000});

    // 6. High #4: Post-approval re-quote failure clears cache & triggers immediate ?fresh=1 retry
    nextQuoteShouldFail = true;
    fireEvent.click(screen.getByTestId("ecv-discount-swap-btn"));
    await waitFor(() => expect(mocks.writeContract).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(quoteUrls.some((u) => u.includes("fresh=1"))).toBe(true), {timeout: 3000});
    expect(screen.getByTestId("ecv-discount-local-status").textContent).toMatch(/Refreshing quote/i);
    // Auto-triggered fresh re-quote succeeds so user can retry cleanly without stale cache
    await waitFor(() => expect(quoteUrls.filter((u) => u.includes("fresh=1")).length).toBeGreaterThanOrEqual(2), {
      timeout: 3000,
    });

    // 7. Medium #9: Swap simulation revert shows inline local status inside panel and refreshes quote
    const freshCountBeforeRevert = quoteUrls.filter((u) => u.includes("fresh=1")).length;
    mocks.simulateContract.mockRejectedValueOnce(new Error("Simulated swap revert"));
    // Refresh snapshot with sufficient allowance so swap goes straight to simulateContract
    baseSnap.userShareDiscountAllowance = (50_000n * 10n ** 18n).toString();
    cleanup();
    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByTestId("ecv-discount-hook-panel");
    fireEvent.change(screen.getByTestId("ecv-discount-amount-input"), {target: {value: "100"}});
    await screen.findByTestId("ecv-discount-quote-out", {}, {timeout: 3000});
    fireEvent.click(screen.getByTestId("ecv-discount-swap-btn"));
    const localErr = await screen.findByTestId("ecv-discount-local-status", {}, {timeout: 3000});
    expect(localErr.textContent).toMatch(/Simulated swap revert/i);
    await waitFor(() => expect(quoteUrls.filter((u) => u.includes("fresh=1")).length).toBeGreaterThan(freshCountBeforeRevert), {
      timeout: 3000,
    });

    // 8. Medium #11: depositsPaused blocks Discount Buy and skips unnecessary discount-quote RPC calls
    cleanup();
    const callsBeforePaused = quoteUrls.length;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/equity-carry/discount-quote")) quoteUrls.push(url);
      return new Response(
        JSON.stringify({...baseSnap, allowlistEnabled: false, depositsPaused: true}),
        {status: 200},
      );
    }) as typeof fetch;
    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByTestId("ecv-discount-hook-panel");
    fireEvent.click(screen.getByTestId("ecv-discount-mode-buy"));
    expect(screen.getByTestId("ecv-discount-swap-btn").textContent).toMatch(/Discount Buys Paused/i);
    expect(screen.getByTestId("ecv-discount-swap-btn")).toBeDisabled();
    expect(screen.getByTestId("ecv-discount-amount-input")).toBeDisabled();
    expect(quoteUrls.length).toBe(callsBeforePaused);
  });

  it("guards unmount during post-approval refresh, floors small minOut, hides Withdraw quick-link during unwind/dust, avoids ?fresh=1 on wallet reject, and uncapped Buy MAX ignores maxSingleSwapUsdc", async () => {
    const HOOK_ADDR: Address = "0xD5cefA8ac1EC3E52c001D6E8AE4b7370c7442888";
    const DISCOUNT_ROUTER: Address = "0x37C4459636a9AaF4Fa82c44Aa01F661dD09A22ae";

    const makeHookSnap = (overrides?: Record<string, unknown>) => ({
      ...makeApiSnapshot("50000000000"),
      totalSupply: (100_000n * 10n ** 18n).toString(),
      navPerShareWad: (10n ** 18n).toString(),
      blockTimestamp: "1766957100",
      redeemStatus: 0,
      creditHealthy: true,
      cowOrderActive: false,
      cowPendingCleanup: false,
      allowlistEnabled: false,
      userAllowlisted: true,
      depositsPaused: false,
      userShareBalance: (100n * 10n ** 18n).toString(),
      userShareDiscountAllowance: "0",
      userUsdcBalance: "80000000000", // $80,000 USDC
      userUsdcDiscountAllowance: "80000000000",
      discountHook: {
        hookAddress: HOOK_ADDR,
        routerAddress: DISCOUNT_ROUTER,
        authorized: true,
        sellDiscountBps: 500,
        resaleSpreadBps: -150,
        resaleEnabled: true,
        paused: false,
        maxPrimaryFeedAge: "90000",
        mgmtFeeHaircutBps: 15,
        vaultPerfFeeBps: 500,
        dailyUsdcOutflowCap: "50000000000",
        maxSingleSwapUsdc: "50000000000", // $50,000 cap applies to Exit ONLY, not Buy
        currentWindowOutflowUsdc: "0",
        remainingDailyOutflowUsdc: "50000000000",
        totalUsdcOutflowLifetime: "0",
        totalUsdcResaleInflowLifetime: "0",
        usdcAvailable: "25000000000",
        sharesAvailable: (70_000n * 10n ** 18n).toString(), // ~$68,950 worth > $50,000 maxSingleSwapUsdc
      },
      ...overrides,
    });

    // 1. Medium #4: If post-approval refresh() returns discountHook: null (unmounting panel), handleDiscountSwap MUST NOT re-quote or call swapExactIn
    let stateFetchCount = 0;
    let freshQuoteCalls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/equity-carry/discount-quote")) {
        if (url.includes("fresh=1")) freshQuoteCalls += 1;
        return new Response(
          JSON.stringify({
            side: "sell",
            amountIn: (10n * 10n ** 18n).toString(),
            executable: true,
            amountOut: "5010", // $0.00501 -> displays $0.0050 est and $0.0049 floored min (Low #9)
            minAmountOutDefault: "4984",
            navPerShareWad: "1000000000000000000",
            impliedPriceWad: "950000000000000000",
            errorCode: null,
            reason: null,
            blockTimestamp: "1766957110",
            quotedAtIso: "2026-12-28T21:35:10.000Z",
            authorized: true,
            paused: false,
            resaleEnabled: true,
            sellDiscountBps: 500,
            resaleSpreadBps: -150,
            usdcAvailable: "25000000000",
            sharesAvailable: (70_000n * 10n ** 18n).toString(),
            remainingDailyOutflowUsdc: "50000000000",
            maxSingleSwapUsdc: "50000000000",
          }),
          {status: 200},
        );
      }
      stateFetchCount += 1;
      // 1st state load returns hook; 2nd (post-approval refresh) returns discountHook: null to unmount panel
      return new Response(JSON.stringify(makeHookSnap(stateFetchCount >= 2 ? {discountHook: null} : {})), {status: 200});
    }) as typeof fetch;

    mocks.writeContract.mockResolvedValue(ORIG_HASH);
    mocks.waitForTransactionReceipt.mockResolvedValue({status: "success", transactionHash: ORIG_HASH});

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    const panel = await screen.findByTestId("ecv-discount-hook-panel");
    // Low #10: footnote includes both mgmt and above-HWM perf fee haircuts
    expect(panel.textContent).toContain("0.15% mgmt + 5.00% above-HWM perf");

    fireEvent.change(screen.getByTestId("ecv-discount-amount-input"), {target: {value: "10"}});
    const quoteBox = await screen.findByTestId("ecv-discount-quote-box", {}, {timeout: 3000});
    await waitFor(() => expect(quoteBox.textContent).toContain("$0.0050 USDC"));
    // Low #9: Minimum Received floors cleanly to $0.0049 USDC (never <$0.01 or rounded up to $0.0050)
    expect(quoteBox.textContent).toContain("$0.0049 USDC");

    fireEvent.click(screen.getByTestId("ecv-discount-swap-btn"));
    await waitFor(() => expect(screen.queryByTestId("ecv-discount-hook-panel")).toBeNull());
    // Wait a tick to ensure no orphaned post-unmount swapExactIn or simulateContract fired
    // (parallel post-approval quote is aborted cleanly as soon as refresh returns discountHook: null)
    await new Promise((r) => setTimeout(r, 50));
    expect(mocks.writeContract).toHaveBeenCalledTimes(1); // approve only, ZERO orphaned swapExactIn!
    expect(mocks.simulateContract).not.toHaveBeenCalled();

    // 2. Low #7 (Buy MAX ignores maxSingleSwapUsdc), Low #6 (Withdraw quick-link clears Buy localStatus), Opt #3 (wallet reject skips ?fresh=1)
    cleanup();
    freshQuoteCalls = 0;
    const stableSnap = makeHookSnap();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/equity-carry/discount-quote")) {
        if (url.includes("fresh=1")) freshQuoteCalls += 1;
        const parsed = new URL(url, "https://forestroadvault.com");
        return new Response(
          JSON.stringify({
            side: parsed.searchParams.get("side") ?? "buy",
            amountIn: parsed.searchParams.get("amountIn") ?? "0",
            executable: true,
            amountOut: (68_000n * 10n ** 18n).toString(),
            minAmountOutDefault: (67_660n * 10n ** 18n).toString(),
            navPerShareWad: "1000000000000000000",
            impliedPriceWad: "985000000000000000",
            errorCode: null,
            reason: null,
            blockTimestamp: "1766957120",
            quotedAtIso: "2026-12-28T21:35:20.000Z",
            authorized: true,
            paused: false,
            resaleEnabled: true,
            sellDiscountBps: 500,
            resaleSpreadBps: -150,
            usdcAvailable: "25000000000",
            sharesAvailable: (70_000n * 10n ** 18n).toString(),
            remainingDailyOutflowUsdc: "50000000000",
            maxSingleSwapUsdc: "50000000000",
          }),
          {status: 200},
        );
      }
      return new Response(JSON.stringify(stableSnap), {status: 200});
    }) as typeof fetch;

    mocks.writeContract.mockReset().mockRejectedValueOnce(new Error("User rejected the request."));

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByTestId("ecv-discount-hook-panel");
    fireEvent.click(screen.getByTestId("ecv-discount-mode-buy"));
    fireEvent.click(screen.getByLabelText(/Max USDC discount buy/i));
    const buyMaxVal = Number((screen.getByTestId("ecv-discount-amount-input") as HTMLInputElement).value);
    // Low #7: 70,000 shares * $0.985 * 0.9975 ≈ $68,777 > $50,000 maxSingleSwapUsdc!
    expect(buyMaxVal).toBeGreaterThan(68_000);
    expect(buyMaxVal).toBeLessThan(69_500);
    await screen.findByTestId("ecv-discount-quote-out", {}, {timeout: 3000});

    // Opt #3: User clicking Reject in wallet shows local error WITHOUT wasting a ?fresh=1 RPC call
    fireEvent.click(screen.getByTestId("ecv-discount-swap-btn"));
    const rejNotice = await screen.findByTestId("ecv-discount-local-status", {}, {timeout: 3000});
    expect(rejNotice.textContent).toMatch(/Request cancelled in your wallet/i);
    await new Promise((r) => setTimeout(r, 50));
    expect(freshQuoteCalls).toBe(0);

    // Low #6: Clicking Withdraw quick-link switches Buy -> Sell AND clears stale Buy localStatus
    fireEvent.click(screen.getByText(/Use the Instant Liquidity Pool below/i));
    expect(screen.getByTestId("ecv-discount-mode-sell").getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByTestId("ecv-discount-local-status")).toBeNull();

    // 3. Low #8 & FE-E2: Withdraw quick-link hides during quarterly unwind, navUnavailable, or cowOrderStatus="unknown"
    cleanup();
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify(makeHookSnap({redeemStatus: 1})), {status: 200}),
    ) as typeof fetch;
    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByTestId("ecv-discount-hook-panel");
    expect(screen.queryByText(/Use the Instant Liquidity Pool below/i)).toBeNull();

    cleanup();
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify(makeHookSnap({navUnavailable: true, activeNavUsdc: null, navPerShareWad: null})), {
        status: 200,
      }),
    ) as typeof fetch;
    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByTestId("ecv-discount-hook-panel");
    expect(screen.queryByText(/Use the Instant Liquidity Pool below/i)).toBeNull();

    cleanup();
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify(makeHookSnap({cowOrderStatus: "unknown"})), {status: 200}),
    ) as typeof fetch;
    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByTestId("ecv-discount-hook-panel");
    expect(screen.queryByText(/Use the Instant Liquidity Pool below/i)).toBeNull();
  });

  it("enforces R3 FE fixes: stale quote re-quotes before approve (FE-M2), post-reject floor consistency (FE-M1), floored Buy minOut (FE-L1), sub-cent dust consistency (FE-L2), and non-discount Buy copy (FE-L3)", async () => {
    const HOOK_ADDR: Address = "0xD5cefA8ac1EC3E52c001D6E8AE4b7370c7442888";
    const DISCOUNT_ROUTER: Address = "0x37C4459636a9AaF4Fa82c44Aa01F661dD09A22ae";

    const makeR3Snap = (hookOverrides?: Record<string, unknown>, snapOverrides?: Record<string, unknown>) => ({
      ...makeApiSnapshot("50000000000"),
      totalSupply: (100_000n * 10n ** 18n).toString(),
      navPerShareWad: (10n ** 18n).toString(),
      blockTimestamp: "1766957100",
      userShareBalance: (100n * 10n ** 18n).toString(),
      userShareDiscountAllowance: "0",
      userUsdcBalance: "50000000000",
      userUsdcDiscountAllowance: "50000000000",
      discountHook: {
        hookAddress: HOOK_ADDR,
        routerAddress: DISCOUNT_ROUTER,
        authorized: true,
        sellDiscountBps: 500,
        resaleSpreadBps: -150,
        resaleEnabled: true,
        paused: false,
        maxPrimaryFeedAge: "90000",
        mgmtFeeHaircutBps: 15,
        vaultPerfFeeBps: 500,
        dailyUsdcOutflowCap: "50000000000",
        maxSingleSwapUsdc: "50000000000",
        currentWindowOutflowUsdc: "0",
        remainingDailyOutflowUsdc: "50000000000",
        totalUsdcOutflowLifetime: "0",
        totalUsdcResaleInflowLifetime: "0",
        usdcAvailable: "25000000000",
        sharesAvailable: (500n * 10n ** 18n).toString(),
        ...hookOverrides,
      },
      ...snapOverrides,
    });

    // 1. FE-M2: When displayed quote is >60s stale and needsApproval=true, re-quoting BEFORE approve aborts with ZERO gas spent
    let nowMs = 1_767_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    let requoteBroken = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/equity-carry/discount-quote")) {
        if (requoteBroken) {
          return new Response(
            JSON.stringify({
              side: "sell",
              amountIn: (10n * 10n ** 18n).toString(),
              executable: false,
              amountOut: "0",
              minAmountOutDefault: "0",
              navPerShareWad: null,
              impliedPriceWad: null,
              errorCode: "DiscountHook_Paused",
              reason: "Instant Liquidity Pool is currently paused.",
              blockTimestamp: "1766957160",
              quotedAtIso: "2026-12-28T21:36:00.000Z",
              authorized: true,
              paused: true,
              resaleEnabled: true,
              sellDiscountBps: 500,
              resaleSpreadBps: -150,
              usdcAvailable: "25000000000",
              sharesAvailable: (500n * 10n ** 18n).toString(),
              remainingDailyOutflowUsdc: "50000000000",
              maxSingleSwapUsdc: "50000000000",
            }),
            {status: 200},
          );
        }
        return new Response(
          JSON.stringify({
            side: "sell",
            amountIn: (10n * 10n ** 18n).toString(),
            executable: true,
            amountOut: "100000000", // $100.00
            minAmountOutDefault: "99500000", // $99.50
            navPerShareWad: "1000000000000000000",
            impliedPriceWad: "950000000000000000",
            errorCode: null,
            reason: null,
            blockTimestamp: "1766957110",
            quotedAtIso: "2026-12-28T21:35:10.000Z",
            authorized: true,
            paused: false,
            resaleEnabled: true,
            sellDiscountBps: 500,
            resaleSpreadBps: -150,
            usdcAvailable: "25000000000",
            sharesAvailable: (500n * 10n ** 18n).toString(),
            remainingDailyOutflowUsdc: "50000000000",
            maxSingleSwapUsdc: "50000000000",
          }),
          {status: 200},
        );
      }
      return new Response(JSON.stringify(makeR3Snap()), {status: 200});
    }) as typeof fetch;

    mocks.writeContract.mockReset().mockResolvedValue(ORIG_HASH);
    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByTestId("ecv-discount-hook-panel");
    fireEvent.change(screen.getByTestId("ecv-discount-amount-input"), {target: {value: "10"}});
    await screen.findByTestId("ecv-discount-quote-out", {}, {timeout: 3000});

    // Advance clock >60s so quote is stale, then mark pool paused -> clicking Approve & Exit MUST NOT call approve!
    nowMs += 65_000;
    requoteBroken = true;
    fireEvent.click(screen.getByTestId("ecv-discount-swap-btn"));
    await screen.findByText(/Instant Liquidity Pool is currently paused/i);
    expect(mocks.writeContract).not.toHaveBeenCalled();

    // 2. FE-M1: Stale-quote minor drift ($100 -> $99.60) + wallet Reject restores exact 0.50% floor ($99.10) matching retry minAmountOut 1:1
    cleanup();
    let quoteStep = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/equity-carry/discount-quote")) {
        quoteStep += 1;
        const out = quoteStep === 1 ? "100000000" : "99600000"; // $100.00 -> $99.60 (-40 bps, within 50 bps)
        const minOut = quoteStep === 1 ? "99500000" : "99102000";
        return new Response(
          JSON.stringify({
            side: "sell",
            amountIn: (10n * 10n ** 18n).toString(),
            executable: true,
            amountOut: out,
            minAmountOutDefault: minOut,
            navPerShareWad: "1000000000000000000",
            impliedPriceWad: "950000000000000000",
            errorCode: null,
            reason: null,
            blockTimestamp: String(1766957110 + quoteStep * 12),
            quotedAtIso: "2026-12-28T21:35:10.000Z",
            authorized: true,
            paused: false,
            resaleEnabled: true,
            sellDiscountBps: 500,
            resaleSpreadBps: -150,
            usdcAvailable: "25000000000",
            sharesAvailable: (500n * 10n ** 18n).toString(),
            remainingDailyOutflowUsdc: "50000000000",
            maxSingleSwapUsdc: "50000000000",
          }),
          {status: 200},
        );
      }
      return new Response(
        JSON.stringify(makeR3Snap({}, {userShareDiscountAllowance: (100n * 10n ** 18n).toString()})),
        {status: 200},
      );
    }) as typeof fetch;

    mocks.writeContract
      .mockReset()
      .mockRejectedValueOnce(new Error("User rejected the request."))
      .mockResolvedValueOnce(ORIG_HASH);
    mocks.waitForTransactionReceipt.mockResolvedValue({status: "success", transactionHash: ORIG_HASH});

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByTestId("ecv-discount-hook-panel");
    fireEvent.change(screen.getByTestId("ecv-discount-amount-input"), {target: {value: "10"}});
    await screen.findByTestId("ecv-discount-quote-out", {}, {timeout: 3000});

    // Make quote stale -> click Swap -> fresh quote is $99.60, wallet rejects -> UI must show $99.10 (NOT $99.50)
    nowMs += 65_000;
    fireEvent.click(screen.getByTestId("ecv-discount-swap-btn"));
    await screen.findByTestId("ecv-discount-local-status", {}, {timeout: 3000});
    expect(screen.getByTestId("ecv-discount-quote-box").textContent).toContain("$99.10 USDC");
    // Retry click within 60s sends exact 99_102_000n matching displayed $99.10 USDC
    fireEvent.click(screen.getByTestId("ecv-discount-swap-btn"));
    await waitFor(() => expect(mocks.writeContract).toHaveBeenCalledTimes(2));
    const retryCall = mocks.writeContract.mock.calls[1]?.[0] as {args: [Address, boolean, bigint, bigint, Address, bigint]};
    expect(retryCall.args[3]).toBe(99_102_000n);
    nowSpy.mockRestore();

    // 3. FE-L1 (floored Buy shares minOut), FE-L2 (sub-cent dust telemetry consistency), FE-L3 (resaleSpreadBps >= 0 Instant Buy copy)
    cleanup();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/equity-carry/discount-quote")) {
        return new Response(
          JSON.stringify({
            side: "buy",
            amountIn: "10000000",
            executable: true,
            amountOut: "10101775387024269515", // 10.101775...
            minAmountOutDefault: "10051266510089148167", // 10.051266... -> MUST floor to 10.0512 (NOT 10.0513!)
            navPerShareWad: "1000000000000000000",
            impliedPriceWad: "1000000000000000000",
            errorCode: null,
            reason: null,
            blockTimestamp: "1766957120",
            quotedAtIso: "2026-12-28T21:35:20.000Z",
            authorized: true,
            paused: false,
            resaleEnabled: true,
            sellDiscountBps: 500,
            resaleSpreadBps: 0, // Par NAV (>= 0) -> must display "Instant Buy", NOT "Discount Buy"
            usdcAvailable: "1000", // $0.001 dust -> must show "<$0.01" in BOTH pill and buffer card
            sharesAvailable: (500n * 10n ** 18n).toString(),
            remainingDailyOutflowUsdc: "1000",
            maxSingleSwapUsdc: "50000000000",
          }),
          {status: 200},
        );
      }
      return new Response(
        JSON.stringify(
          makeR3Snap({
            resaleSpreadBps: 0,
            usdcAvailable: "1000",
            remainingDailyOutflowUsdc: "1000",
          }),
        ),
        {status: 200},
      );
    }) as typeof fetch;

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    const r3Panel = await screen.findByTestId("ecv-discount-hook-panel");
    // FE-L2: sub-cent dust shows <$0.01 consistently in both pill and telemetry strip
    expect(screen.getByTestId("ecv-discount-usdc-available").textContent).toContain("<$0.01");
    // FE-L3: par NAV uses "Instant Buy", not "Discount Buy"
    expect(screen.getByTestId("ecv-discount-mode-buy").textContent).toContain("Instant Buy");
    expect(r3Panel.textContent).not.toContain("Discount Buy Inventory");

    fireEvent.click(screen.getByTestId("ecv-discount-mode-buy"));
    fireEvent.change(screen.getByTestId("ecv-discount-amount-input"), {target: {value: "10"}});
    await screen.findByTestId("ecv-discount-quote-out", {}, {timeout: 3000});
    const buyQuoteBox = screen.getByTestId("ecv-discount-quote-box");
    // FE-L1: 10.051266... floors strictly downward to 10.0512 (never rounds up to 10.0513)
    expect(buyQuoteBox.textContent).toContain("10.0512 frQQQ");
    expect(buyQuoteBox.textContent).not.toContain("10.0513 frQQQ");
    expect(screen.getByTestId("ecv-discount-swap-btn").textContent).toContain("Buy frQQQ from Pool");

    // 4. FE-M3: structurallyHalted toggling false -> true -> false clears pre-halt quote & immediately reloads ?fresh=1
    cleanup();
    let haltPaused = false;
    let haltFreshCalls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/equity-carry/discount-quote")) {
        if (url.includes("fresh=1")) haltFreshCalls += 1;
        return new Response(
          JSON.stringify({
            side: "sell",
            amountIn: (10n * 10n ** 18n).toString(),
            executable: true,
            amountOut: haltFreshCalls > 0 ? "96000000" : "95000000",
            minAmountOutDefault: haltFreshCalls > 0 ? "95520000" : "94525000",
            navPerShareWad: "1000000000000000000",
            impliedPriceWad: "950000000000000000",
            errorCode: null,
            reason: null,
            blockTimestamp: String(1766957120 + haltFreshCalls * 12),
            quotedAtIso: "2026-12-28T21:35:20.000Z",
            authorized: true,
            paused: false,
            resaleEnabled: true,
            sellDiscountBps: 500,
            resaleSpreadBps: -150,
            usdcAvailable: "25000000000",
            sharesAvailable: (500n * 10n ** 18n).toString(),
            remainingDailyOutflowUsdc: "50000000000",
            maxSingleSwapUsdc: "50000000000",
          }),
          {status: 200},
        );
      }
      return new Response(
        JSON.stringify(
          makeR3Snap(
            {paused: haltPaused},
            {blockTimestamp: haltPaused ? "1766957130" : "1766957140"},
          ),
        ),
        {status: 200},
      );
    }) as typeof fetch;

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} />);
    await screen.findByTestId("ecv-discount-hook-panel");
    fireEvent.change(screen.getByTestId("ecv-discount-amount-input"), {target: {value: "10"}});
    await screen.findByTestId("ecv-discount-quote-out", {}, {timeout: 3000});
    expect(screen.getByTestId("ecv-discount-quote-out").textContent).toContain("$95.00");

    // Open Vault Details to access the Refresh On-Chain State button
    fireEvent.click(screen.getByRole("button", {name: /Vault details, live risk parameters/i}));

    // Refresh into paused state (structurallyHalted = true)
    haltPaused = true;
    fireEvent.click(screen.getByRole("button", {name: /Refresh On-Chain State/i}));
    await waitFor(() => expect(screen.getByTestId("ecv-discount-swap-btn").textContent).toMatch(/Instant Pool Paused/i));

    // Refresh back to unpaused (structurallyHalted = false) -> MUST trigger fresh quote ($96.00), never resurrect $95.00
    haltPaused = false;
    fireEvent.click(screen.getByRole("button", {name: /Refresh On-Chain State/i}));
    await waitFor(() => expect(haltFreshCalls).toBeGreaterThanOrEqual(1), {timeout: 3000});
    await waitFor(() => expect(screen.getByTestId("ecv-discount-quote-out").textContent).toContain("$96.00"));

    // 5. FE-E1: Pending Discount Buy retains busy label & aria-busy across vault tab round-trip (frQQQ -> frSPY -> frQQQ)
    cleanup();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/equity-carry/discount-quote")) {
        return new Response(
          JSON.stringify({
            side: "buy",
            amountIn: "10000000",
            executable: true,
            amountOut: (10n * 10n ** 18n).toString(),
            minAmountOutDefault: (9_950_000_000_000_000_000n).toString(),
            navPerShareWad: "1000000000000000000",
            impliedPriceWad: "985000000000000000",
            errorCode: null,
            reason: null,
            blockTimestamp: "1766957120",
            quotedAtIso: "2026-12-28T21:35:20.000Z",
            authorized: true,
            paused: false,
            resaleEnabled: true,
            sellDiscountBps: 500,
            resaleSpreadBps: -150,
            usdcAvailable: "25000000000",
            sharesAvailable: (500n * 10n ** 18n).toString(),
            remainingDailyOutflowUsdc: "50000000000",
            maxSingleSwapUsdc: "50000000000",
          }),
          {status: 200},
        );
      }
      const isFrspy = url.toLowerCase().includes(VAULT_FRSPY_ADDR.toLowerCase());
      return new Response(
        JSON.stringify(
          makeR3Snap(
            {},
            {
              vaultAddress: isFrspy ? VAULT_FRSPY_ADDR : VAULT_ADDR,
              symbol: isFrspy ? "frSPY" : "frQQQ",
            },
          ),
        ),
        {status: 200},
      );
    }) as typeof fetch;

    let resolvePendingBuy!: (hash: Hex) => void;
    mocks.writeContract.mockReset().mockImplementation(
      () =>
        new Promise<Hex>((resolve) => {
          resolvePendingBuy = resolve;
        }),
    );

    render(<EquityCarryVaultSurface vaultAddress={VAULT_ADDR} vaults={BOTH_VAULTS} />);
    await screen.findByTestId("ecv-discount-hook-panel");
    fireEvent.click(screen.getByTestId("ecv-discount-mode-buy"));
    fireEvent.change(screen.getByTestId("ecv-discount-amount-input"), {target: {value: "10"}});
    await screen.findByTestId("ecv-discount-quote-out", {}, {timeout: 3000});
    fireEvent.click(screen.getByTestId("ecv-discount-swap-btn"));
    await waitFor(() => expect(screen.getByTestId("ecv-discount-swap-btn").getAttribute("aria-busy")).toBe("true"));

    // Switch tab frQQQ -> frSPY -> frQQQ while Buy tx is still in-flight (panel remounts with default side="sell")
    fireEvent.click(screen.getByRole("tab", {name: /frSPY/i}));
    await waitFor(() => expect(screen.getByTestId("ecv-discount-mode-sell").textContent).toContain("frSPY"));
    fireEvent.click(screen.getByRole("tab", {name: /frQQQ/i}));
    await waitFor(() => expect(screen.getByTestId("ecv-discount-mode-sell").textContent).toContain("frQQQ"));
    const restoredBtn = screen.getByTestId("ecv-discount-swap-btn");
    expect(restoredBtn.getAttribute("aria-busy")).toBe("true");
    expect(restoredBtn.textContent).toContain("Buy frQQQ at Discount...");
    expect(restoredBtn).toBeDisabled();

    // Cleanly settle the pending write so no dangling promise remains
    await act(async () => {
      resolvePendingBuy(ORIG_HASH);
      await new Promise((r) => setTimeout(r, 0));
    });
  });
});
