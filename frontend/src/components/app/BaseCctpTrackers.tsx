"use client";

import {useCallback, useEffect, useRef, useState} from "react";
import {
  TransactionReceiptNotFoundError,
  createPublicClient,
  encodeFunctionData,
  formatUnits,
  http,
  type Address,
  type Hex,
} from "viem";
import {useAccount, useSwitchChain} from "wagmi";
import {
  BASE_BRIDGE,
  BASE_CANONICAL_ADDRESSES,
  BASE_COMPOSER_WRITE_ABI,
  BASE_MAINNET_PIN,
  BASE_PINNED_BUY_COMPOSERS,
  CCTP_MESSAGE_TRANSMITTER_V2_ABI,
  assertBaseBuyCctpMessage,
  assertBasePayoutCctpMessage,
  baseAddress,
  baseApiErrorMessage,
  baseHash,
  decodeBaseComposerError,
  formatEthFeeSafe,
  type VerifiedBaseBuyCctpMessage,
} from "@/lib/baseBridge";
import {
  clearBaseBuyPendingEthTx,
  removeBaseBuyRecord,
  removeBaseRedeemRecord,
  saveBaseBuyRecord,
  saveBaseRedeemRecord,
  withBaseCrossTabLock,
  type BaseBuyJournalRecord,
  type BaseRedeemJournalRecord,
} from "@/lib/baseJournal";
import {
  BASE_CHAIN_ID,
  baseErrorMessage,
  switchToBase,
  type BaseProvider,
} from "@/lib/baseWallet";
import {decodeWriteError} from "@/lib/errors";
import {BaseStatusLine, useBaseWriteFlow} from "./useBaseWriteFlow";
import {useWriteFlow} from "./useWriteFlow";
import {StatusLine} from "./WriteBits";
import {useReportBusy} from "./useReportBusy";

type BuyIrisPollState =
  | {phase: "loading"}
  | {phase: "pending"}
  | {phase: "expired"; expirationBlock: string}
  | {phase: "error"; message: string}
  | {
    phase: "complete";
    message: Hex;
    attestation: Hex;
    composer?: Address;
    ethereumExecuted?: boolean;
    returnNativeFeeWei?: bigint;
    warning?: string | null;
  };

type RedeemIrisPollState =
  | {phase: "idle"}
  | {phase: "loading"}
  | {phase: "pending"}
  | {phase: "expired"; expirationBlock: string}
  | {phase: "error"; message: string}
  | {
    phase: "complete";
    message: Hex;
    attestation: Hex;
    baseMinted?: boolean;
    ethTxHash?: Hex;
  };

const CANONICAL_SET = new Set([
  BASE_BRIDGE.ethereumShareAdapter.toLowerCase(),
  ...BASE_CANONICAL_ADDRESSES.map((a) => a.toLowerCase()),
]);
const PINNED_BUY_COMPOSER_SET = new Set(BASE_PINNED_BUY_COMPOSERS.map((a) => a.toLowerCase()));
const TRACKER_POLL_MS = 18_000;

function isAllowedBuyComposer(
  candidate: Address | undefined,
  allowedComposers: readonly Address[],
): candidate is Address {
  if (!candidate) return false;
  const lower = candidate.toLowerCase();
  if (CANONICAL_SET.has(lower)) return false;
  if (!PINNED_BUY_COMPOSER_SET.has(lower)) return false;
  return allowedComposers.some((a) => a.toLowerCase() === lower);
}

function retryAfterBackoffMs(res: Response): number {
  const raw = res.headers.get("retry-after")?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const sec = Number.parseInt(raw, 10);
    return Math.min(120_000, Math.max(1_000, sec * 1_000));
  }
  return TRACKER_POLL_MS;
}

function parseHexField(value: unknown): Hex | null {
  return typeof value === "string" && /^0x([0-9a-fA-F]{2})+$/.test(value) ? (value as Hex) : null;
}

function safeBigInt(value: string): bigint {
  return /^\d+$/.test(value) ? BigInt(value) : 0n;
}

function decodeBaseComposerOrWriteError(err: unknown) {
  const custom = decodeBaseComposerError(err);
  if (custom) return {message: custom, errorName: "BaseComposerRevert"};
  return decodeWriteError(err);
}

async function fetchEthereumReceiptStatus(
  hash: Hex,
  signal?: AbortSignal,
): Promise<"success" | "reverted" | "not-found" | "unknown" | "error"> {
  try {
    const client = createPublicClient({
      transport: http("/api/rpc", {retryCount: 0, fetchOptions: {cache: "no-store", signal}}),
    });
    const receipt = await client.getTransactionReceipt({hash});
    // CRV-FC4-04: Verify the receipt matches the queried tx hash and distinguish explicit "reverted"
    // from missing/malformed/"0x01" statuses (undefined in viem) so unknown statuses NEVER wipe
    // pendingEthTxHash/pendingEthAction.
    if (
      typeof receipt.transactionHash !== "string" ||
      receipt.transactionHash.toLowerCase() !== hash.toLowerCase()
    ) {
      return "unknown";
    }
    if (receipt.status === "success") return "success";
    if (receipt.status === "reverted") return "reverted";
    return "unknown";
  } catch (err) {
    if (
      err instanceof TransactionReceiptNotFoundError ||
      (err instanceof Error && err.name === "TransactionReceiptNotFoundError")
    ) {
      return "not-found";
    }
    return "error";
  }
}

export function BaseBuyTracker({
  owner,
  records,
  allowedComposers = BASE_PINNED_BUY_COMPOSERS,
  active = true,
  onRecordsChange,
  onBusyChange,
}: {
  owner: Address;
  records: readonly BaseBuyJournalRecord[];
  allowedComposers?: readonly Address[];
  active?: boolean;
  onRecordsChange: (next: BaseBuyJournalRecord[]) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [lookupHash, setLookupHash] = useState("");
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [refundLookupHash, setRefundLookupHash] = useState("");
  const [refundLookupError, setRefundLookupError] = useState<string | null>(null);
  const [refundLookupPoll, setRefundLookupPoll] = useState<RedeemIrisPollState>({phase: "idle"});
  const [refundLookupClaimTx, setRefundLookupClaimTx] = useState<Hex | null>(null);
  const [childBusy, setChildBusy] = useState<Record<string, boolean>>({});
  const [prevOwner, setPrevOwner] = useState(owner.toLowerCase());
  const [prevActive, setPrevActive] = useState(active);
  if (prevOwner !== owner.toLowerCase()) {
    setPrevOwner(owner.toLowerCase());
    setLookupError(null);
    setRefundLookupError(null);
    setRefundLookupPoll({phase: "idle"});
    setRefundLookupClaimTx(null);
    setChildBusy({});
  }
  if (prevActive !== active) {
    setPrevActive(active);
    if (!active && refundLookupPoll.phase === "loading") {
      setRefundLookupPoll({phase: "idle"});
    }
  }
  const refundLookupAbortRef = useRef<AbortController | null>(null);
  const manualClaimBusyRef = useRef(false);
  useEffect(() => {
    if (!active) refundLookupAbortRef.current?.abort();
  }, [active]);
  useEffect(() => {
    refundLookupAbortRef.current?.abort();
    return () => { refundLookupAbortRef.current?.abort(); };
  }, [owner]);
  const {chainId, connector} = useAccount();
  const refundClaimFlow = useBaseWriteFlow(owner, chainId);
  const onBase = chainId === BASE_CHAIN_ID;
  const anyBusy = Object.values(childBusy).some(Boolean) || refundClaimFlow.busy;
  useReportBusy(anyBusy, onBusyChange);

  const checkManualRefund = async () => {
    if (refundClaimFlow.busy) return;
    setRefundLookupError(null);
    setRefundLookupClaimTx(null);
    let ethHash: Hex;
    try {
      ethHash = baseHash(refundLookupHash.trim(), "Ethereum refund transaction hash");
    } catch {
      setRefundLookupError("Enter a valid 32-byte Ethereum refund transaction hash (0x...).");
      return;
    }
    refundClaimFlow.reset();
    refundLookupAbortRef.current?.abort();
    const controller = new AbortController();
    refundLookupAbortRef.current = controller;
    let timedOut = false;
    const timeoutId = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 20_000);
    setRefundLookupPoll({phase: "loading"});
    try {
      let res = await fetch("/api/base/buy/status", {
        method: "POST",
        headers: {"content-type": "application/json"},
        cache: "no-store",
        body: JSON.stringify({refundEthTxHash: ethHash}),
        signal: controller.signal,
      });
      if (res.status === 409) {
        res = await fetch("/api/base/buy/status", {
          method: "POST",
          headers: {"content-type": "application/json"},
          cache: "no-store",
          body: JSON.stringify({refundEthTxHash: ethHash, owner}),
          signal: controller.signal,
        });
      }
      const json: unknown = await res.json().catch(() => null);
      if (timedOut && refundLookupAbortRef.current === controller) {
        setRefundLookupPoll({phase: "error", message: "Refund status check timed out. Please try again."});
        return;
      }
      if (controller.signal.aborted) return;
      if (!res.ok || !json || typeof json !== "object" || (json as {ok?: unknown}).ok !== true) {
        setRefundLookupPoll({phase: "error", message: baseApiErrorMessage(json, "Could not check Ethereum refund status.")});
        return;
      }
      const iris = (json as {iris?: Record<string, unknown>}).iris;
      if (!iris || typeof iris !== "object") {
        setRefundLookupPoll({phase: "error", message: "Invalid Circle Iris refund status payload."});
        return;
      }
      if (iris.status === "pending") {
        setRefundLookupPoll({phase: "pending"});
        return;
      }
      if (iris.status === "expired") {
        setRefundLookupPoll({phase: "expired", expirationBlock: String(iris.expirationBlock ?? "0")});
        return;
      }
      if (iris.status === "complete") {
        const message = parseHexField(iris.message);
        const attestation = parseHexField(iris.attestation);
        if (!message || !attestation) {
          setRefundLookupPoll({phase: "error", message: "Incomplete Circle attestation bytes."});
          return;
        }
        try {
          assertBasePayoutCctpMessage(message, owner, BASE_PINNED_BUY_COMPOSERS);
        } catch (err) {
          setRefundLookupPoll({
            phase: "error",
            message: err instanceof Error ? err.message : "Refund CCTP message failed verification.",
          });
          return;
        }
        setRefundLookupPoll({phase: "complete", message, attestation, baseMinted: iris.baseMinted === true, ethTxHash: ethHash});
        return;
      }
      setRefundLookupPoll({phase: "error", message: "Unrecognized Circle attestation status."});
    } catch {
      if (refundLookupAbortRef.current !== controller) return;
      if (timedOut) {
        setRefundLookupPoll({phase: "error", message: "Refund status check timed out. Please try again."});
      } else if (!controller.signal.aborted) {
        setRefundLookupPoll({phase: "error", message: "Could not check Ethereum refund status."});
      }
    } finally {
      window.clearTimeout(timeoutId);
    }
  };

  const claimManualRefundOnBase = async () => {
    if (refundLookupPoll.phase !== "complete" || refundLookupPoll.baseMinted || refundClaimFlow.busy || manualClaimBusyRef.current) return;
    manualClaimBusyRef.current = true;
    setRefundLookupError(null);
    const lockTarget = (refundLookupPoll.ethTxHash ?? refundLookupHash.trim()).toLowerCase();
    try {
      await withBaseCrossTabLock(`base-refund-claim:${owner.toLowerCase()}:${lockTarget}`, async () => {
        const p = (await connector?.getProvider?.()) as BaseProvider | undefined;
        if (!p || typeof p.request !== "function") throw new Error("Connect a supported wallet first.");
        if (!onBase) {
          await switchToBase(p);
          return;
        }
        // CRV-FC2-05: verify Ethereum->Base CCTP BurnMessageV2 header, pinned composer, and recipient === owner before signing.
        assertBasePayoutCctpMessage(refundLookupPoll.message, owner, BASE_PINNED_BUY_COMPOSERS);
        const data = encodeFunctionData({
          abi: CCTP_MESSAGE_TRANSMITTER_V2_ABI,
          functionName: "receiveMessage",
          args: [refundLookupPoll.message, refundLookupPoll.attestation],
        });
        const txHash = await refundClaimFlow.run({
          label: "Claim refunded USDC on Base",
          account: owner,
          provider: p,
          call: {to: BASE_BRIDGE.messageTransmitterV2, data, value: 0n},
          assertBeforeWallet: () => {
            assertBasePayoutCctpMessage(refundLookupPoll.message, owner, BASE_PINNED_BUY_COMPOSERS);
          },
        });
        if (txHash) {
          setRefundLookupClaimTx(txHash);
          setRefundLookupPoll((prev) => (prev.phase === "complete" ? {...prev, baseMinted: true} : prev));
        }
      });
    } catch (err) {
      setRefundLookupError(baseErrorMessage(err));
    } finally {
      manualClaimBusyRef.current = false;
    }
  };

  const addLookup = () => {
    setLookupError(null);
    let txHash: Hex;
    try {
      txHash = baseHash(lookupHash.trim(), "Base burn transaction hash");
    } catch {
      setLookupError("Enter a valid 32-byte Base CCTP burn transaction hash (0x...).");
      return;
    }
    if (records.some((r) => r.txHash.toLowerCase() === txHash.toLowerCase())) {
      setLookupError("This Base burn transaction is already being tracked above.");
      return;
    }
    const next = saveBaseBuyRecord({
      txHash,
      account: owner,
      route: "stake",
      amountUsdc: "0",
      expectedBaseShares18: "0",
      returnNativeFeeWei: "0",
      deadline: "0",
      finality: "standard",
      createdAt: Date.now(),
    });
    onRecordsChange(next);
    setLookupHash("");
  };

  return (
    <section className="mt-4 space-y-2 rounded-card border border-line bg-surface p-3 text-[12px]" data-testid="base-buy-tracker">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-semibold text-ink">Cross-chain CCTP Step-2 &amp; Recovery Tracker</h4>
        <span className="font-mono text-[10.5px] text-ink-faint">Base → Ethereum</span>
      </div>
      <p className="text-[11.5px] text-ink-muted">
        Base CCTP buy/mint requires Step 2 on Ethereum once Circle attests your Base burn. Saved burns stay tracked here even if new purchases pause.
      </p>
      {records.map((record) => (
        <BaseBuyRecordCard
          key={`${owner.toLowerCase()}:${record.txHash}`}
          record={record}
          owner={owner}
          allowedComposers={allowedComposers}
          active={active}
          onUpdate={(updated) => onRecordsChange(saveBaseBuyRecord(updated))}
          onClearPending={(txHash, expectedPendingHash) =>
            onRecordsChange(clearBaseBuyPendingEthTx(owner, txHash, expectedPendingHash))
          }
          onRemove={() => onRecordsChange(removeBaseBuyRecord(owner, record.txHash))}
          onBusyChange={(busy) => setChildBusy((prev) => ({...prev, [record.txHash]: busy}))}
        />
      ))}
      <details className="pt-1 text-[11.5px]">
        <summary className="cursor-pointer font-medium text-ink-muted">Track a Base CCTP burn by transaction hash</summary>
        <div className="mt-2 flex flex-wrap gap-2">
          <input
            aria-label="Base CCTP burn transaction hash"
            value={lookupHash}
            onChange={(e) => setLookupHash(e.target.value)}
            placeholder="0x... Base burn tx hash"
            className="op-field min-w-0 flex-1 px-2.5 py-1.5 font-mono text-[11.5px]"
          />
          <button type="button" onClick={addLookup} className="op-action px-3 py-1.5 text-[11.5px]">
            Track
          </button>
        </div>
        {lookupError ? <p role="alert" className="mt-1 text-danger">{lookupError}</p> : null}
      </details>
      <details className="pt-1 text-[11.5px]">
        <summary className="cursor-pointer font-medium text-ink-muted">Check Ethereum refund tx &amp; self-claim Base USDC</summary>
        <p className="mt-1.5 text-[11px] text-ink-faint">
          If you triggered Refund USDC to Base (Standard CCTP) from another wallet or closed the tab before confirmation, paste the Ethereum refund tx hash below to check Circle attestation and self-claim USDC on Base.
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <input
            aria-label="Ethereum CCTP refund transaction hash"
            value={refundLookupHash}
            onChange={(e) => setRefundLookupHash(e.target.value)}
            placeholder="0x... Ethereum refund tx hash"
            className="op-field min-w-0 flex-1 px-2.5 py-1.5 font-mono text-[11.5px]"
          />
          <button
            type="button"
            disabled={refundLookupPoll.phase === "loading" || refundClaimFlow.busy}
            onClick={() => void checkManualRefund()}
            className="op-action px-3 py-1.5 text-[11.5px] disabled:opacity-50"
          >
            {refundLookupPoll.phase === "loading" ? "Checking..." : "Check refund"}
          </button>
        </div>
        {refundLookupPoll.phase === "pending" ? (
          <p className="mt-1.5 text-ink-muted">Waiting for Circle Standard attestation (~15-20 min)...</p>
        ) : refundLookupPoll.phase === "expired" ? (
          <p className="mt-1.5 text-warn">Circle attestation expired at block {refundLookupPoll.expirationBlock}. Wait for Standard attestation or refresh.</p>
        ) : refundLookupPoll.phase === "error" ? (
          <p role="alert" className="mt-1.5 text-danger">{refundLookupPoll.message}</p>
        ) : refundLookupPoll.phase === "complete" ? (
          refundLookupPoll.baseMinted || refundLookupClaimTx ? (
            <p className="mt-1.5 text-ok">Refunded USDC has been minted on Base.</p>
          ) : (
            <button
              type="button"
              disabled={refundClaimFlow.busy}
              onClick={() => void claimManualRefundOnBase()}
              className="op-action mt-2 w-full px-3 py-1.5 text-[11.5px]"
            >
              {onBase ? "Claim refunded USDC on Base (receiveMessage)" : "Switch wallet to Base to claim refunded USDC"}
            </button>
          )
        ) : null}
        {refundClaimFlow.status.phase !== "idle" ? (
          <div className="mt-1.5">
            <BaseStatusLine status={refundClaimFlow.status} onStopWaiting={refundClaimFlow.stopWaiting} />
          </div>
        ) : null}
        {refundLookupClaimTx ? (
          <a
            className="u-link mt-1 block font-mono text-[11px] text-ok"
            href={`${BASE_BRIDGE.baseExplorer}/tx/${refundLookupClaimTx}`}
            target="_blank"
            rel="noopener noreferrer"
          >
            Base refund claim tx ↗
          </a>
        ) : null}
        {refundLookupError ? <p role="alert" className="mt-1 text-danger">{refundLookupError}</p> : null}
      </details>
    </section>
  );
}

type EthStep2Action = "execute" | "refundToBase" | "recoverEth";

function BaseBuyRecordCard({
  record,
  owner,
  allowedComposers,
  active,
  onUpdate,
  onClearPending,
  onRemove,
  onBusyChange,
}: {
  record: BaseBuyJournalRecord;
  owner: Address;
  allowedComposers: readonly Address[];
  active: boolean;
  onUpdate: (next: BaseBuyJournalRecord) => void;
  onClearPending: (txHash: Hex, expectedPendingHash?: Hex) => void;
  onRemove: () => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const {chainId, connector} = useAccount();
  const {switchChainAsync, isPending: switching} = useSwitchChain();
  const ethFlow = useWriteFlow();
  const baseFlow = useBaseWriteFlow(owner, chainId);
  const {stopWaiting: stopBaseWaiting} = baseFlow;
  const [poll, setPoll] = useState<BuyIrisPollState>({phase: "loading"});
  const [refundPoll, setRefundPoll] = useState<RedeemIrisPollState>({phase: "idle"});
  const [actionError, setActionError] = useState<string | null>(null);
  const [nowSec, setNowSec] = useState<bigint | null>(null);
  const pollBackoffUntilRef = useRef(0);
  const refundBackoffUntilRef = useRef(0);
  const step2BusyRef = useRef(false);
  const refundClaimBusyRef = useRef(false);

  const cardBusy = ethFlow.busy || baseFlow.busy;
  useReportBusy(cardBusy, onBusyChange);

  // CRV-WEB-02 / CRV-FC-03 / CRV-FC2-05: Pin Step-2 Ethereum targetComposer strictly to BASE_PINNED_BUY_COMPOSERS
  // intersected with allowedComposers and verify raw MessageV2/BurnMessageV2 bytes BEFORE trusting
  // `poll.ethereumExecuted` for terminal state or deriving route/amount/deadline.
  const pinnedRecordComposer = isAllowedBuyComposer(record.composer, allowedComposers) ? record.composer : null;
  const pollComposerRaw = poll.phase === "complete" ? poll.composer : undefined;
  const pollComposer = isAllowedBuyComposer(pollComposerRaw, allowedComposers) ? pollComposerRaw : null;
  let step2VerificationError: string | null = null;
  if (poll.phase === "complete") {
    if (pollComposerRaw && !pollComposer) {
      step2VerificationError = "Attested Ethereum composer is not in the pinned Base deployment.";
    } else if (pinnedRecordComposer && pollComposer && pinnedRecordComposer.toLowerCase() !== pollComposer.toLowerCase()) {
      step2VerificationError = "Attested Ethereum composer does not match the original burn record.";
    }
  }
  const targetComposer: Address | null = step2VerificationError ? null : (pinnedRecordComposer ?? pollComposer ?? null);
  let verifiedMessage: VerifiedBaseBuyCctpMessage | null = null;
  if (poll.phase === "complete" && !step2VerificationError) {
    if (!targetComposer) {
      step2VerificationError = "Verified Ethereum composer address is missing for this burn.";
    } else {
      try {
        const verified = assertBaseBuyCctpMessage(poll.message, targetComposer);
        const recordHasAmount = /^[1-9][0-9]*$/.test(record.amountUsdc);
        const recordHasDeadline = /^[1-9][0-9]*$/.test(record.deadline);
        if (verified.decodedHook.recipient.toLowerCase() !== owner.toLowerCase()) {
          step2VerificationError = "Attested Base CCTP message recipient does not match the connected wallet.";
        } else if (recordHasAmount && verified.amountUsdc.toString() !== record.amountUsdc) {
          step2VerificationError = "Attested Base CCTP message amount does not match the tracked burn record.";
        } else if (recordHasAmount && verified.decodedHook.route !== record.route) {
          step2VerificationError = "Attested Base CCTP message route does not match the tracked burn record.";
        } else if (recordHasDeadline && verified.decodedHook.deadline.toString() !== record.deadline) {
          step2VerificationError = "Attested Base CCTP message deadline does not match the tracked burn record.";
        } else {
          verifiedMessage = verified;
        }
      } catch (err) {
        step2VerificationError = err instanceof Error ? err.message : "Base CCTP message verification failed.";
      }
    }
  }

  const terminal = Boolean(
    record.executedEthTxHash ||
      record.recoveredEthTxHash ||
      (poll.phase === "complete" && poll.ethereumExecuted && !step2VerificationError && verifiedMessage !== null),
  );
  const needsRefundClaim = Boolean(
    record.recoveredEthTxHash &&
      record.recoveryMode !== "recoverViaCctp" &&
      !record.refundBaseClaimTxHash &&
      !(refundPoll.phase === "complete" && refundPoll.baseMinted),
  );

  useEffect(() => {
    if (!active || terminal) return;
    const tick = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      setNowSec(BigInt(Math.floor(Date.now() / 1000)));
    };
    const init = window.setTimeout(tick, 0);
    const t = window.setInterval(tick, 5_000);
    const onVis = () => {
      if (!document.hidden) setNowSec(BigInt(Math.floor(Date.now() / 1000)));
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearTimeout(init);
      window.clearInterval(t);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis);
    };
  }, [active, terminal]);

  const fetchStatus = useCallback(async (signal?: AbortSignal) => {
    const reportPollError = (message: string) => {
      setPoll((prev) => (prev.phase === "complete" ? {...prev, warning: message} : {phase: "error", message}));
    };
    try {
      // Omit `owner` first so permissionless Step-2 execute / refundToBase works from ANY Ethereum wallet;
      // only pass `owner` to disambiguate if a multi-burn tx returns HTTP 409.
      let res = await fetch("/api/base/buy/status", {
        method: "POST",
        headers: {"content-type": "application/json"},
        cache: "no-store",
        body: JSON.stringify({baseTxHash: record.txHash}),
        signal,
      });
      if (res.status === 409) {
        res = await fetch("/api/base/buy/status", {
          method: "POST",
          headers: {"content-type": "application/json"},
          cache: "no-store",
          body: JSON.stringify({baseTxHash: record.txHash, owner}),
          signal,
        });
      }
      const json: unknown = await res.json().catch(() => null);
      if (signal?.aborted) return;
      if (res.status === 429) {
        pollBackoffUntilRef.current = Date.now() + retryAfterBackoffMs(res);
      }
      if (!res.ok || !json || typeof json !== "object" || (json as {ok?: unknown}).ok !== true) {
        reportPollError(baseApiErrorMessage(json, "Could not check Circle Iris status."));
        return;
      }
      const iris = (json as {iris?: Record<string, unknown>}).iris;
      if (!iris || typeof iris !== "object") {
        reportPollError("Invalid Circle Iris status payload.");
        return;
      }
      if (iris.status === "pending") {
        setPoll({phase: "pending"});
        return;
      }
      if (iris.status === "expired") {
        setPoll({phase: "expired", expirationBlock: String(iris.expirationBlock ?? "0")});
        return;
      }
      if (iris.status === "complete") {
        const message = parseHexField(iris.message);
        const attestation = parseHexField(iris.attestation);
        if (!message || !attestation) {
          reportPollError("Incomplete Circle attestation bytes.");
          return;
        }
        let composer: Address | undefined;
        try {
          if (typeof iris.composer === "string") composer = baseAddress(iris.composer, "composer");
        } catch {
          composer = undefined;
        }
        const returnNativeFeeWei =
          typeof iris.returnNativeFeeWei === "string" && /^[0-9]+$/.test(iris.returnNativeFeeWei)
            ? BigInt(iris.returnNativeFeeWei)
            : undefined;
        setPoll({
          phase: "complete",
          message,
          attestation,
          composer,
          ethereumExecuted: iris.ethereumExecuted === true,
          returnNativeFeeWei,
          warning: null,
        });
        return;
      }
      reportPollError("Unrecognized Circle Iris status.");
    } catch {
      if (!signal?.aborted) reportPollError("Could not check Circle Iris status.");
    }
  }, [record.txHash, owner]);

  useEffect(() => {
    if (!active || terminal) return;
    const controller = new AbortController();
    const init = window.setTimeout(() => {
      void fetchStatus(controller.signal);
    }, 0);
    const onVis = () => {
      if (!document.hidden) void fetchStatus(controller.signal);
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (Date.now() < pollBackoffUntilRef.current) return;
      void fetchStatus(controller.signal);
    }, TRACKER_POLL_MS);
    return () => {
      window.clearTimeout(init);
      controller.abort();
      window.clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis);
    };
  }, [active, fetchStatus, terminal]);

  // Poll Circle Iris domain-0 attestation for `refundToBase` Standard CCTP burns so users can self-claim USDC on Base.
  useEffect(() => {
    if (!active || !needsRefundClaim || !record.recoveredEthTxHash) return;
    const controller = new AbortController();
    const refundHash = record.recoveredEthTxHash;
    const checkRefund = async () => {
      try {
        let res = await fetch("/api/base/buy/status", {
          method: "POST",
          headers: {"content-type": "application/json"},
          cache: "no-store",
          body: JSON.stringify({refundEthTxHash: refundHash}),
          signal: controller.signal,
        });
        if (res.status === 409) {
          res = await fetch("/api/base/buy/status", {
            method: "POST",
            headers: {"content-type": "application/json"},
            cache: "no-store",
            body: JSON.stringify({refundEthTxHash: refundHash, owner}),
            signal: controller.signal,
          });
        }
        const json: unknown = await res.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (res.status === 429) {
          refundBackoffUntilRef.current = Date.now() + retryAfterBackoffMs(res);
        }
        if (!res.ok || !json || typeof json !== "object" || (json as {ok?: unknown}).ok !== true) {
          setRefundPoll((prev) =>
            prev.phase === "complete"
              ? prev
              : {phase: "error", message: baseApiErrorMessage(json, "Could not check refund attestation status.")},
          );
          return;
        }
        const iris = (json as {iris?: Record<string, unknown>}).iris;
        if (!iris || typeof iris !== "object") {
          setRefundPoll((prev) =>
            prev.phase === "complete" ? prev : {phase: "error", message: "Invalid refund attestation status payload."},
          );
          return;
        }
        if (iris.status === "pending") {
          setRefundPoll({phase: "pending"});
          return;
        }
        if (iris.status === "expired") {
          setRefundPoll({phase: "expired", expirationBlock: String(iris.expirationBlock ?? "0")});
          return;
        }
        if (iris.status === "complete") {
          const message = parseHexField(iris.message);
          const attestation = parseHexField(iris.attestation);
          if (!message || !attestation) {
            setRefundPoll((prev) =>
              prev.phase === "complete" ? prev : {phase: "error", message: "Incomplete Circle refund attestation bytes."},
            );
            return;
          }
          try {
            assertBasePayoutCctpMessage(message, owner, BASE_PINNED_BUY_COMPOSERS);
          } catch (err) {
            setRefundPoll((prev) =>
              prev.phase === "complete"
                ? prev
                : {phase: "error", message: err instanceof Error ? err.message : "Refund CCTP message failed verification."},
            );
            return;
          }
          const minted = iris.baseMinted === true;
          setRefundPoll({phase: "complete", message, attestation, baseMinted: minted});
          if (minted) stopBaseWaiting();
          return;
        }
        setRefundPoll((prev) =>
          prev.phase === "complete" ? prev : {phase: "error", message: "Unrecognized Circle refund attestation status."},
        );
      } catch {
        if (!controller.signal.aborted) {
          setRefundPoll((prev) =>
            prev.phase === "complete" ? prev : {phase: "error", message: "Could not check refund attestation status."},
          );
        }
      }
    };
    const init = window.setTimeout(() => { void checkRefund(); }, 0);
    const onVis = () => { if (!document.hidden) void checkRefund(); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (Date.now() < refundBackoffUntilRef.current) return;
      void checkRefund();
    }, TRACKER_POLL_MS);
    return () => {
      window.clearTimeout(init);
      controller.abort();
      window.clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis);
    };
  }, [active, needsRefundClaim, owner, record.recoveredEthTxHash, stopBaseWaiting]);

  const onEthereum = chainId === BASE_BRIDGE.ethereumChain;

  const effectiveRoute: "mint" | "stake" = verifiedMessage?.decodedHook.route ?? record.route;
  const effectiveAmountUsdc = verifiedMessage
    ? verifiedMessage.amountUsdc.toString()
    : record.amountUsdc !== "0"
      ? record.amountUsdc
      : "0";
  const deadlineSec = verifiedMessage
    ? verifiedMessage.decodedHook.deadline
    : /^[0-9]+$/.test(record.deadline)
      ? BigInt(record.deadline)
      : 0n;

  const feeWei =
    poll.phase === "complete" && poll.returnNativeFeeWei !== undefined
      ? poll.returnNativeFeeWei
      : /^[0-9]+$/.test(record.returnNativeFeeWei)
        ? BigInt(record.returnNativeFeeWei)
        : 0n;
  const feeOverCeiling = feeWei > BASE_BRIDGE.maxNativeFeeWei;
  const pastDeadline = nowSec !== null && deadlineSec > 0n && nowSec >= deadlineSec;

  const lastActionRef = useRef<EthStep2Action | null>(null);
  const lastTargetRef = useRef<Address | null>(targetComposer);
  const submittedPendingRef = useRef<Hex | null>(null);
  const onUpdateRef = useRef(onUpdate);
  const onClearPendingRef = useRef(onClearPending);
  const latestMetaRef = useRef({
    record,
    effectiveRoute,
    effectiveAmountUsdc,
    deadlineSec,
    targetComposer,
  });
  useEffect(() => {
    onUpdateRef.current = onUpdate;
    onClearPendingRef.current = onClearPending;
    latestMetaRef.current = {record, effectiveRoute, effectiveAmountUsdc, deadlineSec, targetComposer};
  }, [onUpdate, onClearPending, record, effectiveRoute, effectiveAmountUsdc, deadlineSec, targetComposer]);

  useEffect(() => {
    if (
      baseFlow.status.phase === "pending" &&
      baseFlow.status.unresolved &&
      ((refundPoll.phase === "complete" && refundPoll.baseMinted) || Boolean(record.refundBaseClaimTxHash))
    ) {
      stopBaseWaiting();
    }
  }, [baseFlow.status, record.refundBaseClaimTxHash, refundPoll, stopBaseWaiting]);

  useEffect(() => {
    if (ethFlow.status.phase === "success" && lastActionRef.current !== null) {
      const action = lastActionRef.current;
      lastActionRef.current = null;
      submittedPendingRef.current = null;
      const {record: rec, effectiveRoute: route, effectiveAmountUsdc: amountUsdc, deadlineSec: deadline} = latestMetaRef.current;
      const {pendingEthTxHash: _pHash, pendingEthAction: _pAct, ...clean} = rec;
      void _pHash;
      void _pAct;
      onUpdateRef.current({
        ...clean,
        route,
        amountUsdc,
        deadline: deadline.toString(),
        ...(lastTargetRef.current ? {composer: lastTargetRef.current} : {}),
        ...(action === "execute"
          ? {executedEthTxHash: ethFlow.status.hash}
          : {
              recoveredEthTxHash: ethFlow.status.hash,
              recoveryMode: action === "refundToBase" ? ("refundToBase" as const) : ("recoverViaCctp" as const),
            }),
      });
      return;
    }
    if (ethFlow.status.phase === "unknown") {
      lastActionRef.current = null;
      submittedPendingRef.current = null;
      return;
    }
    if (ethFlow.status.phase === "error") {
      const failedHash = submittedPendingRef.current;
      lastActionRef.current = null;
      submittedPendingRef.current = null;
      const rec = latestMetaRef.current.record;
      // Only strip `pendingEthTxHash` if *that* submitted tx reverted/cancelled in this flow;
      // a pre-broadcast simulation/wallet refusal must not wipe an unrelated mempool tx.
      if (
        failedHash !== null &&
        rec.pendingEthTxHash &&
        rec.pendingEthTxHash.toLowerCase() === failedHash.toLowerCase()
      ) {
        onClearPendingRef.current(rec.txHash, failedHash);
      }
    }
  }, [ethFlow.status]);

  // Verify any persisted `pendingEthTxHash` against its Ethereum receipt when idle (e.g., after reload or timeout):
  // - reverted receipt -> clear stale pending hash without promoting;
  // - confirmed success + `ethereumExecuted` -> promote to executed/recovered so refund self-claim resumes;
  // - dropped/missing receipt + `ethereumExecuted` -> clear pending hash so card falls back honestly to neutral copy;
  // - transient `/api/rpc` error -> schedule bounded retries so promotion never stalls permanently.
  const pendingHash = record.pendingEthTxHash;
  const pendingAction = record.pendingEthAction;
  const alreadyFinal = Boolean(record.executedEthTxHash || record.recoveredEthTxHash);
  // CRV-FC3-02: gate `ethConsumed` identically to `terminal` so a forged `ethereumExecuted: true`
  // paired with an unverified/malformed CCTP message cannot wipe pending recovery hashes.
  const ethConsumed =
    poll.phase === "complete" &&
    poll.ethereumExecuted === true &&
    !step2VerificationError &&
    verifiedMessage !== null;

  useEffect(() => {
    if (!active || ethFlow.busy || !pendingHash || alreadyFinal) {
      return;
    }
    let cancelled = false;
    let retryTimer: number | null = null;
    let controller: AbortController | null = null;
    const MAX_RETRIES = 5;

    const verify = (attempt: number) => {
      if (cancelled) return;
      controller = new AbortController();
      const activeController = controller;
      void fetchEthereumReceiptStatus(pendingHash, activeController.signal).then((receiptStatus) => {
        if (cancelled || activeController.signal.aborted) return;
        const {
          record: rec,
          effectiveRoute: route,
          effectiveAmountUsdc: amountUsdc,
          deadlineSec: deadline,
          targetComposer: composer,
        } = latestMetaRef.current;
        if (rec.pendingEthTxHash?.toLowerCase() !== pendingHash.toLowerCase()) return;
        const {pendingEthTxHash: _pHash, pendingEthAction: _pAct, ...clean} = rec;
        void _pHash;
        void _pAct;
        if (receiptStatus === "reverted") {
          onClearPendingRef.current(rec.txHash, pendingHash);
          return;
        }
        if (receiptStatus === "success" && ethConsumed) {
          onUpdateRef.current({
            ...clean,
            route,
            amountUsdc,
            deadline: deadline.toString(),
            ...(composer ? {composer} : {}),
            ...(pendingAction === "refundToBase" || pendingAction === "recoverViaCctp"
              ? {recoveredEthTxHash: pendingHash, recoveryMode: pendingAction}
              : {executedEthTxHash: pendingHash}),
          });
          return;
        }
        if (receiptStatus === "not-found" && ethConsumed) {
          onClearPendingRef.current(rec.txHash, pendingHash);
          return;
        }
        // CRV-FC5-11: Also retry initial `"not-found"` mempool receipts when `!ethConsumed` so a
        // pending mempool tx that subsequently confirms or reverts is detected cleanly.
        if (
          (receiptStatus === "error" || receiptStatus === "unknown" || (receiptStatus === "not-found" && !ethConsumed)) &&
          attempt < MAX_RETRIES
        ) {
          retryTimer = window.setTimeout(() => verify(attempt + 1), 6_000);
        }
      });
    };

    verify(0);
    return () => {
      cancelled = true;
      controller?.abort();
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [active, alreadyFinal, ethConsumed, ethFlow.busy, pendingAction, pendingHash]);

  const onBase = chainId === BASE_CHAIN_ID;

  const claimRefundOnBase = async () => {
    if (refundPoll.phase !== "complete" || baseFlow.busy || refundClaimBusyRef.current) return;
    refundClaimBusyRef.current = true;
    setActionError(null);
    const lockTarget = (record.recoveredEthTxHash ?? record.txHash).toLowerCase();
    try {
      await withBaseCrossTabLock(`base-refund-claim:${owner.toLowerCase()}:${lockTarget}`, async () => {
        const p = (await connector?.getProvider?.()) as BaseProvider | undefined;
        if (!p || typeof p.request !== "function") throw new Error("Connect a supported wallet first.");
        if (!onBase) {
          await switchToBase(p);
          return;
        }
        // CRV-FC2-05: verify Ethereum->Base CCTP BurnMessageV2 header, pinned composer, and recipient === owner before signing.
        assertBasePayoutCctpMessage(refundPoll.message, owner, BASE_PINNED_BUY_COMPOSERS);
        const data = encodeFunctionData({
          abi: CCTP_MESSAGE_TRANSMITTER_V2_ABI,
          functionName: "receiveMessage",
          args: [refundPoll.message, refundPoll.attestation],
        });
        const txHash = await baseFlow.run({
          label: "Claim refunded USDC on Base",
          account: owner,
          provider: p,
          call: {to: BASE_BRIDGE.messageTransmitterV2, data, value: 0n},
          assertBeforeWallet: () => {
            assertBasePayoutCctpMessage(refundPoll.message, owner, BASE_PINNED_BUY_COMPOSERS);
          },
        });
        if (txHash) {
          onUpdate({...record, refundBaseClaimTxHash: txHash});
          setRefundPoll((prev) => (prev.phase === "complete" ? {...prev, baseMinted: true} : prev));
        }
      });
    } catch (err) {
      setActionError(baseErrorMessage(err));
    } finally {
      refundClaimBusyRef.current = false;
    }
  };

  const runEthStep2 = async (action: EthStep2Action) => {
    if (poll.phase !== "complete" || !onEthereum || ethFlow.busy || step2BusyRef.current) return;
    setActionError(null);
    if (step2VerificationError || !verifiedMessage || !targetComposer || !isAllowedBuyComposer(targetComposer, allowedComposers)) {
      setActionError(step2VerificationError ?? "Verified Ethereum composer address is unavailable for this burn.");
      return;
    }
    try {
      const rechecked = assertBaseBuyCctpMessage(poll.message, targetComposer);
      if (rechecked.decodedHook.recipient.toLowerCase() !== owner.toLowerCase()) {
        throw new Error("Attested Base CCTP message recipient does not match the connected wallet.");
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Base CCTP message verification failed.");
      return;
    }
    if (action === "execute") {
      if (feeWei <= 0n) {
        setActionError("Could not determine the LayerZero ETH return fee. Refresh status before executing.");
        return;
      }
      if (feeWei > BASE_BRIDGE.maxNativeFeeWei) {
        setActionError(
          `Quoted LayerZero ETH return fee (${formatEthFeeSafe(feeWei)} ETH) exceeds the ${formatEthFeeSafe(BASE_BRIDGE.maxNativeFeeWei)} ETH safety ceiling.`,
        );
        return;
      }
    }
    step2BusyRef.current = true;
    try {
      await withBaseCrossTabLock(`base-buy-step2:${owner.toLowerCase()}:${record.txHash.toLowerCase()}`, async () => {
        lastActionRef.current = action;
        lastTargetRef.current = targetComposer;
        submittedPendingRef.current = null;
        const fnName =
          action === "execute" ? "execute" : action === "refundToBase" ? "refundToBase" : "recoverViaCctp";
        await ethFlow.run({
          address: targetComposer,
          abi: BASE_COMPOSER_WRITE_ABI,
          functionName: fnName,
          args: [poll.message, poll.attestation],
          decodeError: decodeBaseComposerOrWriteError,
          onSubmitted: (hash) => {
            submittedPendingRef.current = hash;
            onUpdate({
              ...record,
              route: effectiveRoute,
              amountUsdc: effectiveAmountUsdc,
              deadline: deadlineSec.toString(),
              composer: targetComposer,
              pendingEthTxHash: hash,
              pendingEthAction: action === "execute" ? "execute" : action === "refundToBase" ? "refundToBase" : "recoverViaCctp",
            });
          },
          ...(action === "execute" ? {value: feeWei} : {skipReliefGasHeadroom: true}),
        });
      });
    } catch (err) {
      setActionError(baseErrorMessage(err));
    } finally {
      step2BusyRef.current = false;
    }
  };

  const handleSwitchToEth = async () => {
    setActionError(null);
    try {
      await switchChainAsync({chainId: BASE_BRIDGE.ethereumChain});
    } catch (err) {
      setActionError(baseErrorMessage(err));
    }
  };

  return (
    <div className="space-y-1.5 rounded-lg border border-line bg-raised p-2.5 text-[11.5px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-ink">
          {effectiveAmountUsdc !== "0" ? `${formatUnits(safeBigInt(effectiveAmountUsdc), BASE_BRIDGE.usdcDecimals)} USDC` : "Tracked CCTP burn"} ({effectiveRoute === "mint" ? "1:1 Mint" : "Market + Stake"})
        </span>
        <a
          className="u-link font-mono text-[11px]"
          href={`${BASE_BRIDGE.baseExplorer}/tx/${record.txHash}`}
          target="_blank"
          rel="noopener noreferrer"
        >
          Base tx {record.txHash.slice(0, 10)}... ↗
        </a>
      </div>

      {terminal ? (
        <div className="space-y-1.5">
          <p className={record.executedEthTxHash || record.recoveredEthTxHash || record.refundBaseClaimTxHash ? "text-ok" : "text-ink-muted"}>
            {record.refundBaseClaimTxHash || (refundPoll.phase === "complete" && refundPoll.baseMinted)
              ? "Refunded USDC has been minted on Base."
              : record.recoveredEthTxHash && record.recoveryMode === "recoverViaCctp"
                ? "USDC recovery claimed directly on Ethereum."
                : record.recoveredEthTxHash
                  ? "Refund submitted on Ethereum (Standard CCTP, 0% fee). Waiting for Circle Standard attestation (~15-20 min) to mint USDC on Base."
                  : record.executedEthTxHash
                    ? "Completed on Ethereum; sUSDfr returning to Base via LayerZero."
                    : "CCTP burn consumed on Ethereum (completed or refunded). If you triggered Refund USDC to Base, paste the Ethereum refund tx hash below to track or self-claim Base USDC."}
          </p>
          {needsRefundClaim && refundPoll.phase === "complete" && !refundPoll.baseMinted ? (
            <button
              type="button"
              disabled={baseFlow.busy}
              onClick={() => void claimRefundOnBase()}
              className="op-action w-full px-3 py-1.5 text-[11.5px]"
            >
              {onBase ? "Claim refunded USDC on Base (receiveMessage)" : "Switch wallet to Base to claim refunded USDC"}
            </button>
          ) : needsRefundClaim && refundPoll.phase === "expired" ? (
            <p className="text-warn">Circle attestation expired at block {refundPoll.expirationBlock}. Waiting for Standard attestation...</p>
          ) : needsRefundClaim && refundPoll.phase === "error" ? (
            <p className="text-warn">{refundPoll.message}</p>
          ) : null}
          {baseFlow.status.phase !== "idle" ? <BaseStatusLine status={baseFlow.status} onStopWaiting={stopBaseWaiting} /> : null}
          {needsRefundClaim && actionError ? <p role="alert" className="text-danger">{actionError}</p> : null}
        </div>
      ) : poll.phase === "loading" ? (
        <p className="text-ink-faint">Checking Circle Iris attestation...</p>
      ) : poll.phase === "pending" ? (
        <p className="text-ink-muted">Waiting for Circle Iris attestation ({record.finality === "fast" ? "~2 min" : "~15-20 min"})...</p>
      ) : poll.phase === "expired" ? (
        <p className="text-warn">Fast Transfer attestation expired at Ethereum block {poll.expirationBlock}. Waiting for Circle Standard attestation (~15-20 min)...</p>
      ) : poll.phase === "error" ? (
        <p className="text-warn">{poll.message}</p>
      ) : (
        <div className="space-y-2 pt-1">
          <p className="font-medium text-accent">Circle attestation ready! Execute Step 2 on Ethereum:</p>
          {pastDeadline ? (
            <p className="text-warn">The 1-hour execution deadline has passed. Use Refund USDC to Base (Standard CCTP, 0% fee) or Claim USDC on Ethereum.</p>
          ) : deadlineSec > 0n ? (
            <p className="text-[11px] text-ink-faint">
              Refund/recovery unlocks after the 1-hour deadline passes (or immediately if the composer/route is paused or sender is disallowed).
            </p>
          ) : null}
          {!onEthereum ? (
            <button
              type="button"
              disabled={switching || ethFlow.busy}
              onClick={() => void handleSwitchToEth()}
              className="op-action w-full px-3 py-1.5 text-[11.5px]"
            >
              {switching ? "Switching..." : "Switch wallet to Ethereum for Step 2"}
            </button>
          ) : (
            <div className="space-y-1.5">
              {step2VerificationError ? (
                <p role="alert" className="text-danger">{step2VerificationError}</p>
              ) : feeOverCeiling ? (
                <p role="alert" className="text-danger">
                  Quoted LayerZero ETH return fee ({formatEthFeeSafe(feeWei)} ETH) exceeds the {formatEthFeeSafe(BASE_BRIDGE.maxNativeFeeWei)} ETH safety ceiling. Refresh status or refund USDC instead.
                </p>
              ) : null}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={ethFlow.busy || pastDeadline || feeWei === 0n || feeOverCeiling || Boolean(step2VerificationError) || !targetComposer}
                  onClick={() => void runEthStep2("execute")}
                  className="op-action px-2.5 py-1.5 text-[11.5px]"
                >
                  Complete on ETH {feeWei > 0n ? `(${formatEthFeeSafe(feeWei)} ETH)` : ""}
                </button>
                <button
                  type="button"
                  disabled={ethFlow.busy || Boolean(step2VerificationError) || !targetComposer}
                  onClick={() => void runEthStep2("refundToBase")}
                  className="rounded-pill border border-warn px-2.5 py-1.5 text-[11.5px] font-medium text-warn disabled:opacity-50"
                >
                  Refund USDC to Base
                </button>
              </div>
              <button
                type="button"
                disabled={ethFlow.busy || Boolean(step2VerificationError) || !targetComposer}
                onClick={() => void runEthStep2("recoverEth")}
                className="u-link block text-[11px] text-ink-faint disabled:opacity-50"
              >
                Or claim USDC directly on Ethereum (original sender EOA only)
              </button>
            </div>
          )}
          {poll.warning ? <p className="text-[11px] text-warn">{poll.warning} (using last attested payload)</p> : null}
        </div>
      )}

      {!terminal || ethFlow.status.phase === "error" ? (
        <>
          <StatusLine status={ethFlow.status} />
          {!terminal &&
          record.pendingEthTxHash &&
          !ethFlow.busy &&
          !(
            ethFlow.status.phase === "unknown" &&
            ethFlow.status.hash.toLowerCase() === record.pendingEthTxHash.toLowerCase()
          ) ? (
            <p className="text-[11px] text-warn">
              Previously submitted Ethereum tx (unconfirmed):{" "}
              <a
                className="u-link font-mono"
                href={`${BASE_BRIDGE.ethereumExplorer}/tx/${record.pendingEthTxHash}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                {record.pendingEthTxHash.slice(0, 10)}... ↗
              </a>
            </p>
          ) : null}
          {!terminal && actionError ? <p role="alert" className="text-danger">{actionError}</p> : null}
        </>
      ) : null}

      {record.executedEthTxHash ? (
        <a className="u-link block font-mono text-[11px]" href={`${BASE_BRIDGE.ethereumExplorer}/tx/${record.executedEthTxHash}`} target="_blank" rel="noopener noreferrer">
          Ethereum execute tx ↗
        </a>
      ) : null}
      {record.recoveredEthTxHash ? (
        <a className="u-link block font-mono text-[11px]" href={`${BASE_BRIDGE.ethereumExplorer}/tx/${record.recoveredEthTxHash}`} target="_blank" rel="noopener noreferrer">
          Ethereum recovery tx ↗
        </a>
      ) : null}
      {record.refundBaseClaimTxHash ? (
        <a className="u-link block font-mono text-[11px] text-ok" href={`${BASE_BRIDGE.baseExplorer}/tx/${record.refundBaseClaimTxHash}`} target="_blank" rel="noopener noreferrer">
          Base refund claim tx ↗
        </a>
      ) : null}
      <div className="flex justify-end">
        <button type="button" disabled={cardBusy} onClick={onRemove} className="u-link text-[10.5px] text-ink-faint disabled:opacity-40">
          Dismiss
        </button>
      </div>
    </div>
  );
}

export function BaseRedeemTracker({
  owner,
  records,
  active = true,
  onRecordsChange,
  onBusyChange,
}: {
  owner: Address;
  records: readonly BaseRedeemJournalRecord[];
  active?: boolean;
  onRecordsChange: (next: BaseRedeemJournalRecord[]) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const {chainId, connector} = useAccount();
  const baseFlow = useBaseWriteFlow(owner, chainId);
  const {stopWaiting: stopRedeemBaseWaiting} = baseFlow;
  const [scopeOwner, setScopeOwner] = useState(owner.toLowerCase());
  const [ethTxInput, setEthTxInput] = useState("");
  const [poll, setPoll] = useState<RedeemIrisPollState>({phase: "idle"});
  const [trackedEthHash, setTrackedEthHash] = useState<Hex | null>(null);
  const [claimError, setClaimError] = useState<string | null>(null);
  const [claimed, setClaimed] = useState<{ethTxHash: Hex; claimTxHash: Hex} | null>(null);
  const pollBackoffUntilRef = useRef(0);
  const claimBusyRef = useRef(false);

  if (scopeOwner !== owner.toLowerCase()) {
    setScopeOwner(owner.toLowerCase());
    setEthTxInput("");
    setPoll({phase: "idle"});
    setTrackedEthHash(null);
    setClaimError(null);
    setClaimed(null);
  }

  useReportBusy(baseFlow.busy, onBusyChange);

  const checkEthTx = useCallback(async (ethTxHash: Hex, signal?: AbortSignal) => {
    const reportPollError = (message: string) => {
      setPoll((prev) => (prev.phase === "complete" ? prev : {phase: "error", message}));
    };
    try {
      const res = await fetch("/api/base/redeem/status", {
        method: "POST",
        headers: {"content-type": "application/json"},
        cache: "no-store",
        body: JSON.stringify({ethTxHash, owner}),
        signal,
      });
      const json: unknown = await res.json().catch(() => null);
      if (signal?.aborted) return;
      if (res.status === 429) {
        pollBackoffUntilRef.current = Date.now() + retryAfterBackoffMs(res);
      }
      if (!res.ok || !json || typeof json !== "object" || (json as {ok?: unknown}).ok !== true) {
        reportPollError(baseApiErrorMessage(json, "Could not check Base CCTP payout status."));
        return;
      }
      const iris = (json as {iris?: Record<string, unknown>}).iris;
      if (!iris || typeof iris !== "object") {
        reportPollError("Invalid Base redemption status payload.");
        return;
      }
      if (iris.status === "pending") {
        setPoll({phase: "pending"});
        return;
      }
      if (iris.status === "expired") {
        setPoll({phase: "expired", expirationBlock: String(iris.expirationBlock ?? "0")});
        return;
      }
      if (iris.status === "complete") {
        const message = parseHexField(iris.message);
        const attestation = parseHexField(iris.attestation);
        if (!message || !attestation) {
          reportPollError("Incomplete Circle attestation bytes.");
          return;
        }
        try {
          assertBasePayoutCctpMessage(message, owner, [BASE_MAINNET_PIN.redeemComposer]);
        } catch (err) {
          reportPollError(err instanceof Error ? err.message : "Base CCTP payout message failed verification.");
          return;
        }
        const minted = iris.baseMinted === true;
        setPoll({phase: "complete", message, attestation, baseMinted: minted});
        if (minted) stopRedeemBaseWaiting();
        return;
      }
      reportPollError("Unrecognized Circle attestation status.");
    } catch {
      if (!signal?.aborted) reportPollError("Could not check Base CCTP payout status.");
    }
  }, [owner, stopRedeemBaseWaiting]);

  const activeClaimTxHash =
    claimed && trackedEthHash && claimed.ethTxHash.toLowerCase() === trackedEthHash.toLowerCase()
      ? claimed.claimTxHash
      : null;
  const terminal = Boolean(activeClaimTxHash || (poll.phase === "complete" && poll.baseMinted));

  useEffect(() => {
    if (baseFlow.status.phase === "pending" && baseFlow.status.unresolved && terminal) {
      stopRedeemBaseWaiting();
    }
  }, [baseFlow.status, stopRedeemBaseWaiting, terminal]);

  useEffect(() => {
    if (!active || !trackedEthHash || terminal) return;
    const controller = new AbortController();
    const init = window.setTimeout(() => {
      void checkEthTx(trackedEthHash, controller.signal);
    }, 0);
    const onVis = () => {
      if (!document.hidden) void checkEthTx(trackedEthHash, controller.signal);
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (Date.now() < pollBackoffUntilRef.current) return;
      void checkEthTx(trackedEthHash, controller.signal);
    }, TRACKER_POLL_MS);
    return () => {
      window.clearTimeout(init);
      controller.abort();
      window.clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis);
    };
  }, [active, trackedEthHash, terminal, checkEthTx]);

  const startLookup = () => {
    if (baseFlow.busy) return;
    setClaimError(null);
    setClaimed(null);
    try {
      const h = baseHash(ethTxInput.trim(), "Ethereum settlement transaction hash");
      baseFlow.reset();
      setTrackedEthHash(h);
      setPoll({phase: "loading"});
    } catch {
      setClaimError("Enter a valid 32-byte Ethereum settlement transaction hash (0x...).");
    }
  };

  const claimOnBase = async () => {
    if (poll.phase !== "complete" || baseFlow.busy || !trackedEthHash || claimBusyRef.current) return;
    const claimForEthHash = trackedEthHash;
    claimBusyRef.current = true;
    setClaimError(null);
    try {
      await withBaseCrossTabLock(`base-redeem-claim:${owner.toLowerCase()}`, async () => {
        const p = (await connector?.getProvider?.()) as BaseProvider | undefined;
        if (!p || typeof p.request !== "function") throw new Error("Connect a supported wallet first.");
        if (chainId !== BASE_CHAIN_ID) {
          await switchToBase(p);
          return;
        }
        // CRV-FC2-05: verify Ethereum->Base redeem CCTP BurnMessageV2 header, pinned redeemComposer, and recipient === owner before signing.
        assertBasePayoutCctpMessage(poll.message, owner, [BASE_MAINNET_PIN.redeemComposer]);
        const data = encodeFunctionData({
          abi: CCTP_MESSAGE_TRANSMITTER_V2_ABI,
          functionName: "receiveMessage",
          args: [poll.message, poll.attestation],
        });
        await baseFlow.run({
          label: "Claim USDC on Base",
          call: {to: BASE_BRIDGE.messageTransmitterV2, data, value: 0n},
          account: owner,
          provider: p,
          assertBeforeWallet: () => {
            assertBasePayoutCctpMessage(poll.message, owner, [BASE_MAINNET_PIN.redeemComposer]);
          },
          onSuccess: (hash) => {
            setClaimed({ethTxHash: claimForEthHash, claimTxHash: hash});
            // CRV-WEB-21: Only attach claim tx when ethSettleTxHash matches explicitly; never overwrite unrelated records.
            const matched = records.find((r) => r.ethSettleTxHash?.toLowerCase() === claimForEthHash.toLowerCase());
            if (matched) {
              onRecordsChange(
                saveBaseRedeemRecord({
                  ...matched,
                  ethSettleTxHash: claimForEthHash,
                  baseClaimTxHash: hash,
                }),
              );
            }
          },
        });
      });
    } catch (err) {
      setClaimError(baseErrorMessage(err));
    } finally {
      claimBusyRef.current = false;
    }
  };

  return (
    <section className="mt-4 space-y-2 rounded-card border border-line bg-surface p-3 text-[12px]" data-testid="base-redeem-tracker">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-semibold text-ink">Base 1:1 Queue &amp; CCTP Payout Tracker</h4>
        <span className="font-mono text-[10.5px] text-ink-faint">Tracks even when paused</span>
      </div>

      {records.map((rec) => (
        <div key={`${owner.toLowerCase()}:${rec.txHash}`} className="space-y-1 rounded-lg border border-line bg-raised p-2.5 text-[11.5px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-ink">{formatUnits(safeBigInt(rec.amount), 18)} sUSDfr ({rec.cctpMode})</span>
            <button
              type="button"
              disabled={baseFlow.busy}
              onClick={() => onRecordsChange(removeBaseRedeemRecord(owner, rec.txHash))}
              className="u-link text-[10.5px] text-ink-faint disabled:opacity-40"
            >
              Dismiss
            </button>
          </div>
          <div className="flex flex-wrap gap-3 font-mono text-[11px]">
            <a className="u-link" href={`${BASE_BRIDGE.baseExplorer}/tx/${rec.txHash}`} target="_blank" rel="noopener noreferrer">
              Base tx ↗
            </a>
            <a className="u-link" href={`https://layerzeroscan.com/tx/${rec.txHash}`} target="_blank" rel="noopener noreferrer">
              LayerZero scan ↗
            </a>
            {rec.baseClaimTxHash ? (
              <a className="u-link text-ok" href={`${BASE_BRIDGE.baseExplorer}/tx/${rec.baseClaimTxHash}`} target="_blank" rel="noopener noreferrer">
                Claimed on Base ↗
              </a>
            ) : null}
          </div>
        </div>
      ))}

      <div className="space-y-2 pt-1">
        <label className="block text-[11.5px] font-medium text-ink-muted">
          Check Ethereum settlement payout &amp; self-claim Base USDC:
          <div className="mt-1.5 flex flex-wrap gap-2">
            <input
              aria-label="Ethereum settlement transaction hash"
              value={ethTxInput}
              disabled={baseFlow.busy}
              onChange={(e) => setEthTxInput(e.target.value)}
              placeholder="0x... Ethereum ExitCompleted tx hash"
              className="op-field min-w-0 flex-1 px-2.5 py-1.5 font-mono text-[11.5px] disabled:opacity-50"
            />
            <button type="button" disabled={baseFlow.busy} onClick={startLookup} className="op-action px-3 py-1.5 text-[11.5px] disabled:opacity-50">
              Check CCTP
            </button>
          </div>
        </label>

        {poll.phase === "loading" ? (
          <p className="text-[11.5px] text-ink-faint">Checking Circle Iris attestation...</p>
        ) : poll.phase === "pending" ? (
          <p className="text-[11.5px] text-ink-muted">Waiting for Circle Iris attestation for Ethereum tx {trackedEthHash?.slice(0, 10)}...</p>
        ) : poll.phase === "expired" ? (
          <p className="text-[11.5px] text-warn">Fast Transfer attestation expired at Base block {poll.expirationBlock}; waiting for Standard attestation...</p>
        ) : poll.phase === "error" ? (
          <p role="alert" className="text-[11.5px] text-warn">{poll.message}</p>
        ) : poll.phase === "complete" ? (
          poll.baseMinted || activeClaimTxHash ? (
            <p className="text-[11.5px] text-ok">
              USDC has been minted on Base for this redemption.
              {activeClaimTxHash ? (
                <>
                  {" "}
                  <a className="u-link font-mono" href={`${BASE_BRIDGE.baseExplorer}/tx/${activeClaimTxHash}`} target="_blank" rel="noopener noreferrer">
                    Base claim tx ↗
                  </a>
                </>
              ) : null}
            </p>
          ) : (
            <div className="space-y-2">
              <p className="text-[11.5px] text-accent">Circle attestation is ready. If the relayer has not minted your Base USDC yet, you can self-claim below:</p>
              <button
                type="button"
                disabled={baseFlow.busy}
                onClick={() => void claimOnBase()}
                className="op-action w-full px-3 py-1.5 text-[11.5px]"
              >
                {chainId !== BASE_CHAIN_ID ? "Switch wallet to Base" : "Claim USDC on Base"}
              </button>
            </div>
          )
        ) : null}

        <BaseStatusLine status={baseFlow.status} onStopWaiting={baseFlow.stopWaiting} />
        {claimError ? <p role="alert" className="text-[11.5px] text-danger">{claimError}</p> : null}
      </div>
    </section>
  );
}
