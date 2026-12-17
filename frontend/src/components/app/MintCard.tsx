"use client";

/**
 * Deposit USDC and mint USDfr 1:1 through the USDC-only controller.
 *
 * `MintCard` remains available as a standalone wrapper for focused use and tests. In the app the
 * same form is the "Mint 1:1" tab of the Get USDfr card, beside the default Buy tab, and
 * `onShowBuy` points addresses that are not KYC-verified back to that route.
 */

import {useId, useState} from "react";
import {parseUnits} from "viem";
import {useAccount, useReadContract} from "wagmi";
import {CONTRACTS, IS_TESTNET, STABLE_SYMBOL} from "@/config/contracts";
import {networkLabelForSwitch} from "@/lib/walletChainSwitch";
import {CONTROLLER_ABI, ERC20_ABI, TEST_STABLE_ABI} from "@/lib/abi";
import {fmtAmount} from "@/lib/format";
import {useWriteFlow} from "@/components/app/useWriteFlow";
import {useReportBusy} from "@/components/app/useReportBusy";
import {ActionButton, AmountInput, StatusLine, busyLabelFor} from "@/components/app/WriteBits";
import {ACCOUNT_POLL} from "@/lib/polling";

const STABLE_DECIMALS = 6;
const FAUCET_AMOUNT = parseUnits("10000", STABLE_DECIMALS);
const POLL = ACCOUNT_POLL;

export function MintCard({
  writesEnabled,
  chainOk,
  chainBlockReason,
  onRecheckRpc,
  onSwitchToEthereum,
  switchingToEthereum = false,
  switchToEthereumError,
}: {
  writesEnabled: boolean;
  chainOk: boolean;
  chainBlockReason?: string | null;
  onRecheckRpc?: () => void;
  onSwitchToEthereum?: () => void;
  switchingToEthereum?: boolean;
  switchToEthereumError?: string | null;
}) {
  return (
    <div className="panel flex h-full flex-col p-6">
      <div className="flex items-baseline justify-between">
        <h3 className="font-display text-[16px] font-semibold tracking-tight">Deposit &amp; mint</h3>
        <p className="text-[11px] font-semibold tracking-[0.03em] text-ink-faint">
          {STABLE_SYMBOL} → USDfr
        </p>
      </div>
      <MintForm
        writesEnabled={writesEnabled}
        chainOk={chainOk}
        chainBlockReason={chainBlockReason}
        onRecheckRpc={onRecheckRpc}
        onSwitchToEthereum={onSwitchToEthereum}
        switchingToEthereum={switchingToEthereum}
        switchToEthereumError={switchToEthereumError}
      />
    </div>
  );
}

export function MintForm({
  writesEnabled,
  chainOk,
  chainBlockReason,
  onRecheckRpc,
  onSwitchToEthereum,
  switchingToEthereum = false,
  switchToEthereumError,
  onShowBuy,
  onBusyChange,
  active = true,
  tabBusy = false,
}: {
  writesEnabled: boolean;
  chainOk: boolean;
  chainBlockReason?: string | null;
  onRecheckRpc?: () => void;
  onSwitchToEthereum?: () => void;
  switchingToEthereum?: boolean;
  switchToEthereumError?: string | null;
  /** Selects the Buy tab, the route for addresses the mint gate turns away. */
  onShowBuy?: () => void;
  /** Reports an in-flight write so tabs lock until it resolves. */
  onBusyChange?: (busy: boolean) => void;
  /** Whether the Mint tab is showing; hidden tabs pause polling. */
  active?: boolean;
  /** True while any sibling tab has a write in flight. */
  tabBusy?: boolean;
}) {
  const {address} = useAccount();
  const chainBlockId = useId();
  const [amount, setAmount] = useState("");
  const [approvalConfirmed, setApprovalConfirmed] = useState(false);
  const [stepOwner, setStepOwner] = useState(address);
  if (stepOwner !== address) {
    setStepOwner(address);
    setApprovalConfirmed(false);
  }
  const flow = useWriteFlow();
  const faucet = useWriteFlow();
  useReportBusy(flow.busy || faucet.busy, onBusyChange);

  const stable = CONTRACTS.USDC!;
  const controller = CONTRACTS.MintRedeemController!;

  const {data: balance, isLoading: balanceLoading} = useReadContract({
    address: stable,
    abi: ERC20_ABI,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    query: {enabled: Boolean(address) && active, ...POLL},
  });
  const {data: allowance} = useReadContract({
    address: stable,
    abi: ERC20_ABI,
    functionName: "allowance",
    args: address ? [address, controller] : undefined,
    query: {enabled: Boolean(address) && active, ...POLL},
  });

  let parsed: bigint | null = null;
  try {
    parsed = amount ? parseUnits(amount, STABLE_DECIMALS) : null;
  } catch {
    parsed = null;
  }
  const needsApproval =
    parsed !== null && parsed > 0n && allowance !== undefined && allowance < parsed;
  // allowance must have LOADED before we can honestly label the button
  // "Approve" vs "Mint", until then the action stays disabled.
  const canSubmit =
    writesEnabled && parsed !== null && parsed > 0n && allowance !== undefined && !flow.busy;

  const changeAmount = (value: string) => {
    setAmount(value);
    setApprovalConfirmed(false);
  };

  const act = () => {
    if (parsed === null) return;
    setApprovalConfirmed(false);
    if (needsApproval) {
      flow.run({
        address: stable,
        abi: ERC20_ABI,
        functionName: "approve",
        args: [controller, parsed],
        onSuccess: () => setApprovalConfirmed(true),
      });
    } else {
      flow.run({
        address: controller,
        abi: CONTROLLER_ABI,
        functionName: "mint",
        args: [parsed],
        onSuccess: () => setAmount(""),
      });
    }
  };
  const showApprovalConfirmed =
    approvalConfirmed && flow.status.phase === "success" && writesEnabled && parsed !== null && parsed > 0n;

  return (
    <>
      <p className="mt-2 text-[13px] leading-relaxed text-ink-muted">
        Deposit {STABLE_SYMBOL}, mint USDfr 1:1. KYC-verified addresses only.
      </p>
      {/* The route for the addresses the mint gate turns away, so it never follows
          writesEnabled. On testnet that tab is an explicit non-transactional preview. */}
      {onShowBuy ? (
        <p className="mt-1.5 text-[13px] leading-snug text-ink-faint">
          Not KYC-verified? Any address can{" "}
          <button type="button" disabled={flow.busy || faucet.busy || tabBusy} onClick={onShowBuy} className="u-link text-ink disabled:cursor-not-allowed disabled:opacity-50">
            buy USDfr in the Buy tab
          </button>
          , then stake it.
        </p>
      ) : null}

      {/* An in-flight read shows the shape of the value it is fetching; a value
          that needs a wallet says so. The two states are not the same thing and
          a bare em dash cannot tell them apart. */}
      <p className="mt-4 font-mono text-[11px] text-ink-faint">
        Balance:{" "}
        {balanceLoading ? (
          <span className="op-skeleton align-middle" aria-hidden>
            0,000.00 {STABLE_SYMBOL}
          </span>
        ) : balance !== undefined ? (
          <span className="text-ink-muted">
            {fmtAmount(balance, STABLE_DECIMALS)} {STABLE_SYMBOL}
          </span>
        ) : address ? (
          <span>unavailable</span>
        ) : (
          <span>wallet not connected</span>
        )}
      </p>

      <AmountInput
        value={amount}
        onChange={changeAmount}
        symbol={STABLE_SYMBOL}
        maxDecimals={STABLE_DECIMALS}
        disabled={!writesEnabled || flow.busy}
        ariaDescribedBy={!chainOk && chainBlockReason ? chainBlockId : undefined}
        onMax={
          balance !== undefined && balance > 0n
            ? () => changeAmount(fmtAmount(balance, STABLE_DECIMALS, STABLE_DECIMALS).replace(/,/g, ""))
            : undefined
        }
      />

      {!chainOk && chainBlockReason ? (
        <p id={chainBlockId} role={onRecheckRpc ? "status" : undefined} className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] leading-snug text-ink-muted">
          <span>{chainBlockReason}</span>
          {onRecheckRpc ? (
            <button type="button" onClick={onRecheckRpc} className="u-link text-accent">
              Check again
            </button>
          ) : null}
        </p>
      ) : null}

      {needsApproval && !showApprovalConfirmed ? (
        <p className="mt-3 text-[12px] leading-snug text-ink-muted">
          Two-step action: <span className="font-medium text-ink">Step 1 of 2</span> approves{" "}
          {STABLE_SYMBOL}; then click <span className="font-medium text-ink">Mint USDfr</span> to
          complete.
        </p>
      ) : null}

      <ActionButton
        label={
          onSwitchToEthereum
            ? `Switch to ${networkLabelForSwitch("ethereum")}`
            : needsApproval
              ? `Approve ${STABLE_SYMBOL}`
              : "Mint USDfr"
        }
        busyLabel={onSwitchToEthereum ? "Switching…" : busyLabelFor(flow.status)}
        busy={onSwitchToEthereum ? switchingToEthereum : flow.busy}
        disabled={onSwitchToEthereum ? flow.busy || faucet.busy || tabBusy || switchingToEthereum : !canSubmit}
        onClick={onSwitchToEthereum ?? act}
      />
      {onSwitchToEthereum && switchToEthereumError ? (
        <p role="alert" className="mt-2 text-[12px] leading-snug text-danger">
          {switchToEthereumError}
        </p>
      ) : null}
      <StatusLine status={flow.status} />
      {showApprovalConfirmed ? (
        needsApproval ? (
          <p
            role="status"
            className="mt-2 rounded-card border border-line bg-surface px-3.5 py-2.5 text-[12.5px] leading-snug text-ink-muted"
          >
            Step 1 of 2 confirmed — refreshing your updated {STABLE_SYMBOL} allowance…
          </p>
        ) : (
          <p
            role="status"
            className="mt-2 rounded-card border border-accent/40 bg-accent-faint px-3.5 py-2.5 text-[12.5px] leading-snug text-ink"
          >
            <span className="font-semibold">Step 1 of 2 complete (approval confirmed).</span> No USDfr
            has been minted yet — click <span className="font-semibold">Mint USDfr</span> above to
            finish.
          </p>
        )
      ) : null}

      {IS_TESTNET ? (
        <div className="mt-auto border-t border-line pt-4">
          <div className="flex items-center justify-between gap-3">
            <p className="text-[13px] leading-snug text-ink-faint">
              Need test funds? The testnet mock stable has an open faucet.
            </p>
            <button
              type="button"
              onClick={() =>
                address &&
                faucet.run({
                  address: stable,
                  abi: TEST_STABLE_ABI,
                  functionName: "mint",
                  args: [address, FAUCET_AMOUNT],
                })
              }
              disabled={!chainOk || !address || faucet.busy}
              className="min-h-9 shrink-0 rounded-pill border border-line-strong px-3.5 py-2 text-[11.5px] font-semibold tracking-[0.02em] text-ink-muted transition-colors hover:border-accent/60 hover:text-accent disabled:opacity-50"
            >
              {faucet.busy ? "Minting…" : "Get 10,000 tUSDC"}
            </button>
          </div>
          <StatusLine status={faucet.status} />
        </div>
      ) : (
        <p className="mt-auto border-t border-line pt-4 text-[13px] leading-snug text-ink-faint">
          Mainnet uses canonical Ethereum USDC. There is no faucet or alternate reserve asset.
        </p>
      )}
    </>
  );
}
