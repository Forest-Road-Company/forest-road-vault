"use client";

import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {decodeFunctionResult, encodeFunctionData, formatUnits, type Address, type Hash} from "viem";
import {mainnet} from "viem/chains";
import {useAccount, usePublicClient, useWalletClient} from "wagmi";
import {
  ConfirmedEffectUnverifiedError,
  isReceiptNotFoundError,
  ReceiptStatusUnknownError,
  waitForReceiptRobustly,
} from "@/lib/receiptWait";

import {ConnectControl} from "@/components/app/ConnectControl";
import {LiquidityDiscardControl, LiquidityDiscardedList} from "@/components/app/LiquidityDiscardControl";
import {CHAIN_ID, CONTRACTS, EXPLORER_BASE_URL} from "@/config/contracts";
import {shortAddress} from "@/lib/format";
import {
  DISCARD_CHECK_UNANSWERED_MESSAGE,
  DISCARD_TRAIL_UNSAVED_MESSAGE,
  discardNotBefore,
  discardTooYoungMessage,
  isDiscardableOutcome,
  recordDiscarded,
} from "@/lib/liquidityDiscard";
import {blockAtOrAfterReceipt} from "@/lib/readAfterReceipt";
import {probeRpcAlignment, type RpcRequest} from "@/lib/rpcAlignment";
import {
  LIQUIDITY_OPERATOR,
  SUSDFR,
  SUSDFR_DECIMALS,
  USDC,
  V2_ADD_LIQUIDITY_GAS,
  V2_APPROVAL_GAS,
  V2_DEADLINE_SECONDS,
  V2_ERC20_ABI,
  V2_FACTORY,
  V2_FACTORY_ABI,
  V2_PAIR_ABI,
  V2_ROUTER,
  V2_ROUTER_ABI,
  V2_SUSDFR_ABI,
  V2_USDFR_VALUE,
  ZERO_ADDRESS,
  buildV2LiquidityPlan,
  encodeV2AddLiquidity,
  verifyV2MintReceipt,
  type V2LiquidityPlan,
  type V2MintEvidence,
  type V2ReceiptLog,
} from "@/lib/uniswapV2SusdfrLiquidity";

/**
 * THE STORED-HASH RULE (Fix-Check #10 response; limits restated after the Fix-Check #11 package check)
 *
 * This page asks the wallet for the liquidity transaction only while the transaction hash stored for
 * the operation is settled: proven minted by its receipt and the live pair, or proven reverted by its
 * receipt. A stored hash with any other answer (no receipt, a read that failed, a receipt that proves
 * neither) keeps the button locked. The operator's explicit discard is the one deliberate exception
 * (src/lib/liquidityDiscard.ts).
 *
 * How it is held:
 * - the stored hash is examined on load, on Refresh, and when another tab changes storage;
 * - the pair reads that follow a receipt are made at a block at or after the receipt's
 *   (src/lib/readAfterReceipt.ts), so a node that is behind cannot report minted liquidity as gone;
 * - when the operator starts the transaction, and again immediately before it is sent, storage must
 *   be writable and must still hold exactly what this page last examined.
 *
 * Limits, by design:
 * - Approvals are not part of the checks above. An approval cannot add liquidity, so it is asked for
 *   whatever is stored.
 * - The record is written when the wallet returns the hash. A page that is closed or reloaded while
 *   the wallet prompt is open leaves no record of what the wallet then sends, and a wallet that
 *   answers with something that is not a transaction hash leaves none either.
 * - If the record cannot be saved after the wallet has sent (storage filled or was blocked after the
 *   check above), the lock lives in this page only, and Refresh or a reload releases it. The hash is
 *   in the status line until then.
 * - A stored value this build cannot parse counts as nothing stored.
 * - A proven mint that the live pair or the treasury's LP balance no longer matches is offered again.
 * - Two tabs that pass the storage check in the same moment can both send.
 */
type Snapshot = {
  blockNumber: bigint;
  blockTimestamp: bigint;
  pair: Address;
  routerFactory: Address;
  usdcBalance: bigint;
  susdfrBalance: bigint;
  usdcAllowance: bigint;
  susdfrAllowance: bigint;
  plan: V2LiquidityPlan;
};

type StoredMint = {
  version: 1;
  owner: Address;
  hash: Hash;
  usdc: string;
  susdfr: string;
  /**
   * When this page wrote the hash the wallet returned (ms). A discard of a hash with no receipt waits
   * 30 minutes from it. A repriced transaction keeps the time of its first send.
   */
  recordedAt?: number;
};

type ConfirmedMint = {
  hash: Hash;
  evidence: V2MintEvidence;
};

type OperationStatus =
  | {phase: "idle"}
  | {phase: "reading" | "simulating" | "submitting"; message: string}
  | {phase: "pending" | "unknown" | "success"; message: string; hash: Hash}
  | {phase: "error"; message: string; hash?: Hash};

const STORAGE_KEY_PREFIX = "frv:uniswap-v2-susdfr-liquidity:v1";
const RECEIPT_TIMEOUT = 5 * 60 * 1_000;

function storageKey(owner: Address): string {
  return `${STORAGE_KEY_PREFIX}:${owner.toLowerCase()}`;
}

function formatToken(value: bigint, decimals: number, precision = 6): string {
  const [whole, fraction = ""] = formatUnits(value, decimals).split(".");
  const clipped = fraction.slice(0, precision).replace(/0+$/, "");
  return Number(whole).toLocaleString("en-US") + (clipped ? `.${clipped}` : "");
}

function messageFromError(error: unknown): string {
  if (error instanceof Error) {
    const detailed = error as Error & {shortMessage?: string};
    return detailed.shortMessage || error.message;
  }
  return String(error);
}

/** CRV-FC10-01: the standard "status unknown" text, with the read error that caused it. */
function storedStatusUnknownMessage(error: ReceiptStatusUnknownError): string {
  const cause = error.cause === undefined ? "" : messageFromError(error.cause);
  return cause ? `${error.message} Detail: ${cause}` : error.message;
}

function transactionUrl(hash: Hash): string | null {
  return EXPLORER_BASE_URL ? `${EXPLORER_BASE_URL}/tx/${hash}` : null;
}

function readStoredMint(owner: Address): StoredMint | null {
  const encoded = window.localStorage.getItem(storageKey(owner));
  if (!encoded) return null;
  try {
    const row = JSON.parse(encoded) as Partial<StoredMint>;
    if (
      row.version !== 1 ||
      row.owner?.toLowerCase() !== owner.toLowerCase() ||
      !row.hash?.match(/^0x[0-9a-f]{64}$/i) ||
      !row.usdc?.match(/^\d+$/) ||
      !row.susdfr?.match(/^\d+$/)
    ) {
      return null;
    }
    return row as StoredMint;
  } catch {
    return null;
  }
}

/**
 * Best effort, and never throws: every caller has already broadcast or proven the transaction, so a
 * full or blocked store must not turn its status into a failure. Returns whether it was saved.
 */
function writeStoredMint(row: StoredMint): boolean {
  try {
    window.localStorage.setItem(storageKey(row.owner), JSON.stringify(row));
    return true;
  } catch {
    return false;
  }
}

/**
 * Refuses to send while the transaction's record cannot be saved here. This page's only guard against
 * a second mint is the stored hash, so a transaction is not broadcast that cannot be recorded.
 */
const STORAGE_PROBE_KEY = `${STORAGE_KEY_PREFIX}:write-probe`;

/**
 * Thrown before a wallet request when storage no longer holds what this page last checked: another
 * tab or window recorded a transaction, or the recorded hash is not yet answered for.
 */
class StoredStepChangedError extends Error {
  constructor() {
    super(
      "A transaction is recorded for this operation that this page has not checked (it may have been sent from another tab). Nothing was sent. The page is checking it now.",
    );
    this.name = "StoredStepChangedError";
  }
}

/**
 * What this page last read from storage: the hash, and what the chain said about it. "released"
 * means the chain answered and the transaction may be sent again (a proven revert, or a proven mint
 * that the live pair no longer matches).
 */
type ExaminedMint = {hash: Hash | null; state: "none" | "confirmed" | "pending" | "unknown" | "released"};

function assertStorageWritable(): void {
  try {
    window.localStorage.setItem(STORAGE_PROBE_KEY, "0".repeat(1_024));
    window.localStorage.removeItem(STORAGE_PROBE_KEY);
  } catch {
    throw new Error(
      "This browser cannot save the record of this transaction (site storage is blocked or full), so it is not sent. Allow storage for this site, then try again.",
    );
  }
}

function clearStoredMint(owner: Address): void {
  window.localStorage.removeItem(storageKey(owner));
}

/** When the stored record was written, if it says. Never throws (storage may be blocked). */
function storedRecordedAt(owner: Address): unknown {
  try {
    return readStoredMint(owner)?.recordedAt;
  } catch {
    return undefined;
  }
}

/** Whether `hash` is this operation's stored transaction. Never throws (storage may be blocked). */
function isStoredMintHash(owner: Address, hash: Hash): boolean {
  try {
    return readStoredMint(owner)?.hash.toLowerCase() === hash.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * What the chain says about the stored transaction:
 * - none: nothing is stored;
 * - confirmed: the receipt and the live pair prove the mint;
 * - pending: there is no receipt yet;
 * - unknown: the chain has not answered (a failed read, or a receipt that proves nothing);
 * - released: the chain answered and the transaction may be sent again (a proven revert, or a proven
 *   mint that the live pair no longer matches).
 */
type StoredStep =
  | {state: "none"}
  | {state: "confirmed"; hash: Hash; mint: ConfirmedMint}
  | {state: "pending"; hash: Hash}
  | {state: "unknown"; hash: Hash; error: ReceiptStatusUnknownError}
  | {state: "released"; hash: Hash; error: unknown};

async function examineStoredMint(
  publicClient: NonNullable<ReturnType<typeof usePublicClient>>,
  stored: StoredMint | null,
): Promise<StoredStep> {
  if (!stored) return {state: "none"};
  try {
    let receipt;
    try {
      receipt = await publicClient.getTransactionReceipt({hash: stored.hash});
    } catch (error) {
      if (isReceiptNotFoundError(error)) return {state: "pending", hash: stored.hash};
      // CRV-FC10-01: a failed read proves neither a mint nor a revert for this broadcast hash.
      throw new ReceiptStatusUnknownError(stored.hash, error);
    }
    const receiptHash: unknown = receipt?.transactionHash;
    if (
      typeof receiptHash !== "string" ||
      receiptHash.toLowerCase() !== stored.hash.toLowerCase() ||
      (receipt.status !== "success" && receipt.status !== "reverted")
    ) {
      throw new ReceiptStatusUnknownError(stored.hash, new Error("Indeterminate transaction receipt."));
    }
    if (receipt.status !== "success") throw new Error("The stored V2 liquidity transaction reverted.");
    const plan: V2LiquidityPlan = {
      usdc: BigInt(stored.usdc),
      susdfr: BigInt(stored.susdfr),
      susdfrAssets: V2_USDFR_VALUE,
    };
    // A successful receipt that does not show the planned mint proves neither a mint nor a revert.
    let evidence: ReturnType<typeof verifyV2MintReceipt>;
    try {
      evidence = verifyV2MintReceipt({
        logs: receipt.logs as readonly V2ReceiptLog[],
        owner: stored.owner,
        plan,
      });
    } catch (error) {
      throw new ConfirmedEffectUnverifiedError(stored.hash, error);
    }
    let factoryPair: Address;
    let token0: Address;
    let token1: Address;
    let lpBalance: bigint;
    try {
      // Read at a block at or after the receipt's, never at "latest": a node that has not seen the
      // mint's block would report the pair or the LP balance from before it, which reads as "no
      // longer matches" and releases the transaction.
      const blockNumber = await blockAtOrAfterReceipt(publicClient, receipt.blockNumber);
      [factoryPair, token0, token1, lpBalance] = await Promise.all([
        publicClient.readContract({
          address: V2_FACTORY,
          abi: V2_FACTORY_ABI,
          functionName: "getPair",
          args: [USDC, SUSDFR],
          blockNumber,
        }),
        publicClient.readContract({address: evidence.pair, abi: V2_PAIR_ABI, functionName: "token0", blockNumber}),
        publicClient.readContract({address: evidence.pair, abi: V2_PAIR_ABI, functionName: "token1", blockNumber}),
        publicClient.readContract({
          address: evidence.pair,
          abi: V2_PAIR_ABI,
          functionName: "balanceOf",
          args: [stored.owner],
          blockNumber,
        }),
      ]);
    } catch (error) {
      throw new ReceiptStatusUnknownError(stored.hash, error);
    }
    if (
      factoryPair.toLowerCase() !== evidence.pair.toLowerCase() ||
      token0.toLowerCase() !== USDC.toLowerCase() ||
      token1.toLowerCase() !== SUSDFR.toLowerCase() ||
      lpBalance < evidence.lpTokens
    ) {
      throw new Error("The live pair or treasury LP balance no longer matches the receipt.");
    }
    return {state: "confirmed", hash: stored.hash, mint: {hash: stored.hash, evidence}};
  } catch (error) {
    if (error instanceof ReceiptStatusUnknownError) return {state: "unknown", hash: stored.hash, error};
    return {state: "released", hash: stored.hash, error};
  }
}

function StatusLine({status}: {status: OperationStatus}) {
  if (status.phase === "idle") return null;
  const isError = status.phase === "error";
  const isSuccess = status.phase === "success";
  const url = "hash" in status && status.hash ? transactionUrl(status.hash) : null;
  return (
    <div
      role={isError ? "alert" : "status"}
      className={`mt-5 rounded-card border px-4 py-3 text-[13px] leading-relaxed ${
        isError
          ? "border-danger/30 bg-danger-faint text-danger"
          : isSuccess
            ? "border-ok/30 bg-ok-faint text-ok"
            : "border-line bg-app-toolbar text-ink-muted"
      }`}
    >
      <p>{status.message}</p>
      {url ? (
        <a className="mt-1 inline-flex min-h-[24px] items-center underline" href={url} target="_blank" rel="noreferrer">
          View transaction
        </a>
      ) : null}
    </div>
  );
}

export function SusdfrV2LiquidityOperation() {
  const {address, chainId, isConnected} = useAccount();
  const publicClient = usePublicClient();
  const {data: walletClient} = useWalletClient();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [confirmed, setConfirmed] = useState<ConfirmedMint | null>(null);
  const [status, setStatus] = useState<OperationStatus>({phase: "idle"});
  const [loading, setLoading] = useState(false);

  const deploymentMatches =
    CHAIN_ID === 1 &&
    CONTRACTS.USDC?.toLowerCase() === USDC.toLowerCase() &&
    CONTRACTS.sUSDfr?.toLowerCase() === SUSDFR.toLowerCase();
  const walletMatches = address?.toLowerCase() === LIQUIDITY_OPERATOR.toLowerCase();
  const connectedCorrectly = Boolean(
    isConnected && walletMatches && chainId === mainnet.id && deploymentMatches,
  );

  const inFlightRef = useRef(false);
  const [inFlight, setInFlight] = useState(false);
  const refreshSeqRef = useRef(0);
  // Bumped whenever a wallet action starts or ends, so a refresh that was reading across it is stale.
  const submitSeqRef = useRef(0);
  // What this page last read from storage. A wallet request is refused when storage holds anything
  // else: this page only learns of another tab's transaction by reading storage.
  const examinedRef = useRef<ExaminedMint>({hash: null, state: "none"});
  useEffect(
    () => () => {
      refreshSeqRef.current += 1;
    },
    [],
  );

  const loadSnapshot = useCallback(async (shouldCommit: () => boolean = () => true): Promise<Snapshot> => {
    if (!publicClient || !address) throw new Error("Connect the treasury wallet first.");
    const block = await publicClient.getBlock();
    const blockNumber = block.number;
    const [pair, routerFactory, usdcBalance, susdfrBalance, usdcAllowance, susdfrAllowance, shares] =
      await Promise.all([
        publicClient.readContract({
          address: V2_FACTORY,
          abi: V2_FACTORY_ABI,
          functionName: "getPair",
          args: [USDC, SUSDFR],
          blockNumber,
        }),
        // `/api/rpc` allows V2_ROUTER_MAINNET only at depth === 0 (never inside Multicall3.aggregate3).
        Boolean((publicClient as {batch?: {multicall?: unknown}}).batch?.multicall) &&
        typeof publicClient.call === "function"
          ? publicClient
              .call({
                to: V2_ROUTER,
                data: encodeFunctionData({abi: V2_ROUTER_ABI, functionName: "factory"}),
                blockNumber,
                batch: false,
              })
              .then((res) => {
                if (!res.data || res.data === "0x") {
                  throw new Error("The Uniswap v2 router factory address could not be read.");
                }
                return decodeFunctionResult({
                  abi: V2_ROUTER_ABI,
                  functionName: "factory",
                  data: res.data,
                });
              })
          : publicClient.readContract({
              address: V2_ROUTER,
              abi: V2_ROUTER_ABI,
              functionName: "factory",
              blockNumber,
            }),
        publicClient.readContract({
          address: USDC,
          abi: V2_ERC20_ABI,
          functionName: "balanceOf",
          args: [address],
          blockNumber,
        }),
        publicClient.readContract({
          address: SUSDFR,
          abi: V2_ERC20_ABI,
          functionName: "balanceOf",
          args: [address],
          blockNumber,
        }),
        publicClient.readContract({
          address: USDC,
          abi: V2_ERC20_ABI,
          functionName: "allowance",
          args: [address, V2_ROUTER],
          blockNumber,
        }),
        publicClient.readContract({
          address: SUSDFR,
          abi: V2_ERC20_ABI,
          functionName: "allowance",
          args: [address, V2_ROUTER],
          blockNumber,
        }),
        publicClient.readContract({
          address: SUSDFR,
          abi: V2_SUSDFR_ABI,
          functionName: "convertToShares",
          args: [V2_USDFR_VALUE],
          blockNumber,
        }),
      ]);
    const assetsRepresented = await publicClient.readContract({
      address: SUSDFR,
      abi: V2_SUSDFR_ABI,
      functionName: "convertToAssets",
      args: [shares],
      blockNumber,
    });
    const next: Snapshot = {
      blockNumber,
      blockTimestamp: block.timestamp,
      pair,
      routerFactory,
      usdcBalance,
      susdfrBalance,
      usdcAllowance,
      susdfrAllowance,
      plan: buildV2LiquidityPlan({sharesForTargetAssets: shares, assetsRepresented}),
    };
    if (shouldCommit()) setSnapshot(next);
    return next;
  }, [address, publicClient]);

  const restoreProgress = useCallback(async (shouldCommit: () => boolean = () => true) => {
    const clearSettledStatus = () => {
      if (shouldCommit() && !inFlightRef.current) {
        setStatus((prev) =>
          prev.phase === "pending" || prev.phase === "unknown" ? {phase: "idle"} : prev,
        );
      }
    };
    if (!address || !publicClient || !walletMatches) {
      if (shouldCommit()) setConfirmed(null);
      return;
    }
    const step = await examineStoredMint(publicClient, readStoredMint(address));
    if (!shouldCommit()) return;
    if (!inFlightRef.current) {
      examinedRef.current = {hash: step.state === "none" ? null : step.hash, state: step.state};
    }
    if (step.state === "none") {
      clearSettledStatus();
      return;
    }
    if (step.state === "pending") {
      if (!inFlightRef.current) {
        setStatus({
          phase: "pending",
          message: "A previously submitted V2 liquidity transaction is still pending on-chain. Wait for confirmation before retrying.",
          hash: step.hash,
        });
      }
      return;
    }
    if (step.state !== "confirmed") throw step.error;
    setConfirmed(step.mint);
    clearSettledStatus();
  }, [address, publicClient, walletMatches]);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    const submitSeq = submitSeqRef.current;
    const isLatestRefresh = () => refreshSeqRef.current === seq;
    // What this refresh read is stale once a wallet action has started or ended since it began.
    const isCurrent = () => isLatestRefresh() && submitSeqRef.current === submitSeq;
    if (!address || !publicClient || !walletMatches) {
      setSnapshot(null);
      setConfirmed(null);
      if (!inFlightRef.current) setStatus({phase: "idle"});
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      // CRV-FC10-01: both reads always finish. The stored-mint check decides the status first, and a
      // failed snapshot read never replaces a pending or unknown status it set for a broadcast hash.
      const [snapshotResult, progressResult] = await Promise.allSettled([
        loadSnapshot(isCurrent),
        restoreProgress(isCurrent),
      ]);
      if (!isCurrent() || inFlightRef.current) return;
      if (progressResult.status === "rejected") {
        const error: unknown = progressResult.reason;
        if (error instanceof ReceiptStatusUnknownError) {
          setStatus({phase: "unknown", message: storedStatusUnknownMessage(error), hash: error.hash});
        } else {
          setStatus({phase: "error", message: messageFromError(error)});
        }
      } else if (snapshotResult.status === "rejected") {
        const message = messageFromError(snapshotResult.reason);
        setStatus((prev) =>
          prev.phase === "pending" || prev.phase === "unknown" ? prev : {phase: "error", message},
        );
      }
    } finally {
      if (isLatestRefresh()) setLoading(false);
    }
  }, [address, loadSnapshot, publicClient, restoreProgress, walletMatches]);

  useEffect(() => {
    const scheduled = window.setTimeout(() => void refresh(), 0);
    return () => window.clearTimeout(scheduled);
  }, [refresh]);

  // Another tab or window changed this operation's stored record: check it again here. The guard
  // before each wallet request does not depend on this event arriving.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (inFlightRef.current) return;
      if (event.key !== null && (!event.key.startsWith(`${STORAGE_KEY_PREFIX}:`) || event.key === STORAGE_PROBE_KEY)) return;
      void refresh();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [refresh]);

  /**
   * Refuses a wallet request unless storage still holds exactly what this page last checked, and
   * that check left the transaction free to send: nothing stored, or a stored hash the chain released.
   */
  const assertStoredMintUnchanged = useCallback(() => {
    if (!address) throw new StoredStepChangedError();
    const stored = readStoredMint(address);
    const seen = examinedRef.current;
    const sameHash = (stored?.hash.toLowerCase() ?? null) === (seen.hash?.toLowerCase() ?? null);
    if (!sameHash || (seen.state !== "none" && seen.state !== "released")) throw new StoredStepChangedError();
  }, [address]);

  /**
   * The operator discards the stored transaction this page is locked on. The decision rests on one
   * check of the chain made here, after the operator confirmed, and on nothing this page read
   * before: not the last refresh, and not a refresh that runs meanwhile. See isDiscardableOutcome
   * for which answers allow it. The trail is written before the record is removed.
   */
  const discardStoredRecord = useCallback(
    async (hash: Hash) => {
      if (!address || !publicClient || inFlightRef.current) return;
      const record = isStoredMintHash(address, hash) ? readStoredMint(address) : null;
      if (!record) {
        await refresh();
        return;
      }
      const step = await examineStoredMint(publicClient, record);
      if (inFlightRef.current) return;
      if (!isStoredMintHash(address, hash) || !isDiscardableOutcome(step)) {
        // Proven either way, or storage moved on: show what a fresh check finds. A check that got
        // no answer discards nothing, and says so.
        await refresh();
        const seen = examinedRef.current;
        const stillLocked = seen.hash?.toLowerCase() === hash.toLowerCase() && (seen.state === "pending" || seen.state === "unknown");
        if (step.state === "unknown" && stillLocked && !inFlightRef.current) {
          setStatus({phase: "unknown", message: DISCARD_CHECK_UNANSWERED_MESSAGE, hash});
        }
        return;
      }
      // A hash with no receipt may simply be slow: it is not discarded in its first 30 minutes.
      const notBefore = step.state === "pending" ? discardNotBefore(record.recordedAt, Date.now()) : null;
      if (notBefore !== null) {
        setStatus({phase: "pending", message: discardTooYoungMessage(notBefore), hash});
        return;
      }
      if (!recordDiscarded(STORAGE_KEY_PREFIX, address, {hash, step: "V2 liquidity", at: new Date().toISOString()})) {
        setStatus({phase: step.state === "pending" ? "pending" : "unknown", message: DISCARD_TRAIL_UNSAVED_MESSAGE, hash});
        return;
      }
      try {
        clearStoredMint(address);
      } catch {
        return;
      }
      examinedRef.current = {hash: null, state: "none"};
      await refresh();
    },
    [address, publicClient, refresh],
  );

  const approveToken = useCallback(
    async (token: typeof USDC | typeof SUSDFR, symbol: "USDC" | "sUSDfr") => {
      if (!connectedCorrectly || !walletClient || !publicClient || !address || inFlightRef.current) return;
      inFlightRef.current = true;
      submitSeqRef.current += 1;
      setInFlight(true);
      try {
        const live = await loadSnapshot();
        if (live.pair !== ZERO_ADDRESS) throw new Error("The V2 pair already exists; approvals are locked.");
        const amount = token.toLowerCase() === USDC.toLowerCase() ? live.plan.usdc : live.plan.susdfr;
        const alignment = await probeRpcAlignment(
          publicClient.request as RpcRequest,
          walletClient.transport.request as RpcRequest,
          {expectedChainId: mainnet.id, requireExactTip: false},
        );
        if (!alignment.aligned) throw new Error(alignment.message);
        setStatus({phase: "simulating", message: `Checking the exact ${symbol} approval…`});
        await publicClient.simulateContract({
          account: address,
          address: token,
          abi: V2_ERC20_ABI,
          functionName: "approve",
          args: [V2_ROUTER, amount],
          gas: V2_APPROVAL_GAS,
        });
        setStatus({phase: "submitting", message: `Approve the exact ${symbol} ceiling in the wallet.`});
        const hash = await walletClient.writeContract({
          account: address,
          chain: mainnet,
          address: token,
          abi: V2_ERC20_ABI,
          functionName: "approve",
          args: [V2_ROUTER, amount],
          gas: V2_APPROVAL_GAS,
        });
        setStatus({phase: "pending", message: `${symbol} approval is pending.`, hash});
        let replacementReason: "cancelled" | "replaced" | "repriced" | null = null;
        let invalidReplacement = false;
        let trackedHash: Hash = hash;
        const receipt = await waitForReceiptRobustly(publicClient, {
          hash,
          timeout: RECEIPT_TIMEOUT,
          onReplaced: (info) => {
            const reason = info?.reason;
            const nextHash = info?.transaction?.hash;
            const validHash = typeof nextHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(nextHash);
            if (reason === "cancelled" || reason === "replaced") {
              replacementReason = replacementReason && replacementReason !== "repriced" ? replacementReason : reason;
            }
            if ((reason !== "cancelled" && reason !== "replaced" && reason !== "repriced") || !validHash) {
              invalidReplacement = true;
              return;
            }
            if (invalidReplacement) return;
            if (replacementReason !== "cancelled" && replacementReason !== "replaced") {
              replacementReason = reason;
            }
            trackedHash = nextHash as Hash;
          },
        });
        const rawMinedHash = receipt?.transactionHash;
        const validMinedHash =
          typeof rawMinedHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(rawMinedHash)
            ? (rawMinedHash as Hash)
            : undefined;
        const hashMatches =
          validMinedHash !== undefined && validMinedHash.toLowerCase() === trackedHash.toLowerCase();
        const canonicalStatus = receipt?.status === "success" || receipt?.status === "reverted";
        if (invalidReplacement || !hashMatches || !canonicalStatus) {
          throw new ReceiptStatusUnknownError(trackedHash, new Error("Indeterminate transaction receipt."));
        }
        const minedHash = validMinedHash;
        if (replacementReason === "cancelled") {
          throw new Error(`${symbol} approval was cancelled in the wallet.`);
        }
        if (replacementReason === "replaced") {
          throw new Error(`${symbol} approval was replaced by a different transaction.`);
        }
        if (receipt.status !== "success") throw new Error(`${symbol} approval reverted.`);
        await loadSnapshot();
        setStatus({phase: "success", message: `${symbol} approval confirmed.`, hash: minedHash});
      } catch (error) {
        if (error instanceof ReceiptStatusUnknownError) {
          setStatus({phase: "unknown", message: error.message, hash: error.hash});
        } else {
          setStatus({phase: "error", message: messageFromError(error)});
        }
      } finally {
        inFlightRef.current = false;
        submitSeqRef.current += 1;
        setInFlight(false);
      }
    },
    [address, connectedCorrectly, loadSnapshot, publicClient, walletClient],
  );

  const execute = useCallback(async () => {
    if (!connectedCorrectly || !walletClient || !publicClient || !address || inFlightRef.current) return;
    inFlightRef.current = true;
    submitSeqRef.current += 1;
    setInFlight(true);
    let pendingHash: Hash | undefined;
    let storedStepChanged = false;
    const remember = (hash: Hash | null, state: ExaminedMint["state"]) => {
      examinedRef.current = {hash, state};
    };
    try {
      assertStorageWritable();
      assertStoredMintUnchanged();
      setStatus({phase: "reading", message: "Refreshing the pair, exchange rate, balances and exact allowances…"});
      const live = await loadSnapshot();
      if (live.routerFactory.toLowerCase() !== V2_FACTORY.toLowerCase()) {
        throw new Error("The canonical router does not report the approved factory.");
      }
      if (live.pair !== ZERO_ADDRESS) {
        throw new Error("The USDC/sUSDfr V2 pair already exists; fresh-pair submission is locked.");
      }
      if (live.usdcBalance < live.plan.usdc || live.susdfrBalance < live.plan.susdfr) {
        throw new Error("The treasury does not hold both approved contributions.");
      }
      if (live.usdcAllowance < live.plan.usdc || live.susdfrAllowance < live.plan.susdfr) {
        throw new Error("Both exact router approvals must be confirmed first.");
      }
      const alignment = await probeRpcAlignment(
        publicClient.request as RpcRequest,
        walletClient.transport.request as RpcRequest,
        {expectedChainId: mainnet.id, requireExactTip: false},
      );
      if (!alignment.aligned) throw new Error(alignment.message);

      const deadline = live.blockTimestamp + V2_DEADLINE_SECONDS;
      const data = encodeV2AddLiquidity({plan: live.plan, recipient: address, deadline});
      setStatus({phase: "simulating", message: "Simulating exact pair creation and full-range liquidity…"});
      await publicClient.call({
        account: address,
        to: V2_ROUTER,
        data,
        gas: V2_ADD_LIQUIDITY_GAS,
      });
      const pairAfterSimulation = await publicClient.readContract({
        address: V2_FACTORY,
        abi: V2_FACTORY_ABI,
        functionName: "getPair",
        args: [USDC, SUSDFR],
      });
      if (pairAfterSimulation !== ZERO_ADDRESS) {
        throw new Error("The pair appeared while preparing the transaction; refresh before retrying.");
      }

      setStatus({phase: "submitting", message: "Create the pair and add the exact liquidity in the wallet."});
      assertStorageWritable();
      assertStoredMintUnchanged();
      const hash = await walletClient.sendTransaction({
        account: address,
        chain: mainnet,
        to: V2_ROUTER,
        data,
        gas: V2_ADD_LIQUIDITY_GAS,
        value: 0n,
      });
      pendingHash = hash;
      const stored: StoredMint = {
        version: 1,
        owner: address,
        hash,
        usdc: live.plan.usdc.toString(),
        susdfr: live.plan.susdfr.toString(),
        recordedAt: Date.now(),
      };
      writeStoredMint(stored);
      remember(hash, "pending");
      setStatus({phase: "pending", message: "Transaction submitted. Verifying the fresh pair and LP tokens…", hash});
      let replacementReason: "cancelled" | "replaced" | "repriced" | null = null;
      let invalidReplacement = false;
      let trackedHash: Hash = hash;
      const receipt = await waitForReceiptRobustly(publicClient, {
        hash,
        timeout: RECEIPT_TIMEOUT,
        onReplaced: (info) => {
          const reason = info?.reason;
          const nextHash = info?.transaction?.hash;
          const validHash = typeof nextHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(nextHash);
          if (reason === "cancelled" || reason === "replaced") {
            replacementReason = replacementReason && replacementReason !== "repriced" ? replacementReason : reason;
          }
          if ((reason !== "cancelled" && reason !== "replaced" && reason !== "repriced") || !validHash) {
            invalidReplacement = true;
            return;
          }
          if (invalidReplacement) return;
          if (replacementReason !== "cancelled" && replacementReason !== "replaced") {
            replacementReason = reason;
          }
          trackedHash = nextHash as Hash;
          if (replacementReason === "repriced") {
            pendingHash = trackedHash;
            writeStoredMint({...stored, hash: trackedHash});
            remember(trackedHash, "pending");
          }
        },
      });
      const rawMinedHash = receipt?.transactionHash;
      const validMinedHash =
        typeof rawMinedHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(rawMinedHash)
          ? (rawMinedHash as Hash)
          : undefined;
      const hashMatches =
        validMinedHash !== undefined && validMinedHash.toLowerCase() === trackedHash.toLowerCase();
      const canonicalStatus = receipt?.status === "success" || receipt?.status === "reverted";
      if (invalidReplacement || !hashMatches || !canonicalStatus) {
        throw new ReceiptStatusUnknownError(trackedHash, new Error("Indeterminate transaction receipt."));
      }
      const minedHash = validMinedHash;
      pendingHash = minedHash;
      if (replacementReason === "cancelled") {
        clearStoredMint(address);
        remember(null, "none");
        throw new Error("Transaction was cancelled in the wallet. No liquidity position was created.");
      }
      if (replacementReason === "replaced") {
        clearStoredMint(address);
        remember(null, "none");
        throw new Error("Transaction was replaced by a different transaction. Check the explorer and refresh before retrying.");
      }
      if (receipt.status !== "success") {
        clearStoredMint(address);
        remember(null, "none");
        throw new Error("The V2 liquidity transaction reverted.");
      }
      writeStoredMint({...stored, hash: minedHash});
      remember(minedHash, "pending");
      let evidence: ReturnType<typeof verifyV2MintReceipt>;
      try {
        evidence = verifyV2MintReceipt({
          logs: receipt.logs as readonly V2ReceiptLog[],
          owner: address,
          plan: live.plan,
        });
      } catch (error) {
        throw new ConfirmedEffectUnverifiedError(minedHash, error);
      }
      // CRV-FC10-01: the mint is confirmed at this point; a failed follow-up read is status unknown.
      let factoryPair: Address;
      let token0: Address;
      let token1: Address;
      let lpBalance: bigint;
      try {
        // At a block at or after the receipt's, never at "latest" (see blockAtOrAfterReceipt).
        const blockNumber = await blockAtOrAfterReceipt(publicClient, receipt.blockNumber);
        [factoryPair, token0, token1, lpBalance] = await Promise.all([
          publicClient.readContract({
            address: V2_FACTORY,
            abi: V2_FACTORY_ABI,
            functionName: "getPair",
            args: [USDC, SUSDFR],
            blockNumber,
          }),
          publicClient.readContract({address: evidence.pair, abi: V2_PAIR_ABI, functionName: "token0", blockNumber}),
          publicClient.readContract({address: evidence.pair, abi: V2_PAIR_ABI, functionName: "token1", blockNumber}),
          publicClient.readContract({
            address: evidence.pair,
            abi: V2_PAIR_ABI,
            functionName: "balanceOf",
            args: [address],
            blockNumber,
          }),
        ]);
      } catch (error) {
        throw new ReceiptStatusUnknownError(minedHash, error);
      }
      if (
        factoryPair.toLowerCase() !== evidence.pair.toLowerCase() ||
        token0.toLowerCase() !== USDC.toLowerCase() ||
        token1.toLowerCase() !== SUSDFR.toLowerCase() ||
        lpBalance < evidence.lpTokens
      ) {
        throw new Error("The mined pair identity or treasury LP balance does not match the receipt.");
      }
      writeStoredMint({...stored, hash: minedHash});
      remember(minedHash, "confirmed");
      setConfirmed({hash: minedHash, evidence});
      await loadSnapshot();
      setStatus({
        phase: "success",
        message: `Full-range position confirmed. The treasury received ${formatToken(evidence.lpTokens, 18)} UNI-V2 LP tokens.`,
        hash: minedHash,
      });
    } catch (error) {
      storedStepChanged = error instanceof StoredStepChangedError;
      if (error instanceof ReceiptStatusUnknownError) {
        setStatus({phase: "unknown", message: error.message, hash: error.hash});
      } else {
        setStatus({phase: "error", message: messageFromError(error), hash: pendingHash});
      }
    } finally {
      inFlightRef.current = false;
      submitSeqRef.current += 1;
      setInFlight(false);
    }
    // Storage holds something this page had not checked: check it now, which locks the page if the
    // chain has not answered for it.
    if (storedStepChanged) void refresh();
  }, [address, assertStoredMintUnchanged, connectedCorrectly, loadSnapshot, publicClient, refresh, walletClient]);

  const plan = snapshot?.plan ?? null;
  const pairAbsent = snapshot?.pair === ZERO_ADDRESS;
  const approvalsReady = Boolean(
    plan && snapshot && snapshot.usdcAllowance >= plan.usdc && snapshot.susdfrAllowance >= plan.susdfr,
  );
  const fundsReady = Boolean(
    plan && snapshot && snapshot.usdcBalance >= plan.usdc && snapshot.susdfrBalance >= plan.susdfr,
  );
  const routerMatches = snapshot?.routerFactory.toLowerCase() === V2_FACTORY.toLowerCase();
  // The stored hash this page is locked on, which only the operator can release by discarding it.
  const lockedHash =
    !inFlight && !loading && walletMatches && address && (status.phase === "unknown" || status.phase === "pending")
      ? status.hash
      : null;
  const discardable = Boolean(lockedHash && address && isStoredMintHash(address, lockedHash));
  const lockedRecordedAt = discardable && address ? storedRecordedAt(address) : undefined;
  const busy = loading || !["idle", "success", "error"].includes(status.phase);
  const impliedPrice = useMemo(() => {
    if (!plan || plan.susdfr === 0n) return null;
    return Number(plan.usdc) * 1e18 / Number(plan.susdfr);
  }, [plan]);

  return (
    <div className="mx-auto max-w-4xl">
      <div className="rounded-card border border-line bg-raised p-5 md:p-7">
        <div className="flex flex-wrap items-start justify-between gap-5">
          <div className="min-w-0">
            <p className="running-head text-accent">Execution identity</p>
            <p className="mt-2 break-all font-mono text-[12px] text-ink">{LIQUIDITY_OPERATOR}</p>
            <p className="mt-2 max-w-[68ch] text-[13px] leading-relaxed text-ink-muted">
              Mainnet only. This creates the canonical Uniswap V2 USDC/sUSDfr pair and deposits
              exactly 25,000 USDC plus the sUSDfr representing 25,000 USDfr. V2 liquidity is full range.
            </p>
          </div>
          <ConnectControl />
        </div>

        {!deploymentMatches ? (
          <p role="alert" className="mt-5 rounded-card bg-danger-faint p-4 text-[13px] text-danger">
            This build is not bound to the approved Ethereum deployment. Writes are disabled.
          </p>
        ) : null}
        {isConnected && !walletMatches ? (
          <p role="alert" className="mt-5 rounded-card bg-danger-faint p-4 text-[13px] text-danger">
            Wrong wallet connected. This operation only accepts {shortAddress(LIQUIDITY_OPERATOR)}.
          </p>
        ) : null}
        {isConnected && chainId !== mainnet.id ? (
          <p role="alert" className="mt-5 rounded-card bg-danger-faint p-4 text-[13px] text-danger">
            Switch the connected wallet to Ethereum mainnet.
          </p>
        ) : null}
        {snapshot && !routerMatches ? (
          <p role="alert" className="mt-5 rounded-card bg-danger-faint p-4 text-[13px] text-danger">
            Router/factory identity mismatch. Writes are disabled.
          </p>
        ) : null}
        {snapshot && !pairAbsent && !confirmed ? (
          <p role="alert" className="mt-5 rounded-card bg-danger-faint p-4 text-[13px] text-danger">
            A V2 pair already exists without this browser’s verified creation receipt. Fresh-pair submission is locked.
          </p>
        ) : null}

        <dl className="mt-6 grid gap-4 border-t border-line pt-5 sm:grid-cols-3">
          <div>
            <dt className="running-head">Pair state</dt>
            <dd className="mt-1 text-[14px] text-ink">
              {snapshot ? (pairAbsent ? "Not created" : shortAddress(snapshot.pair)) : "Not read"}
            </dd>
          </div>
          <div>
            <dt className="running-head">USDC balance</dt>
            <dd className="mt-1 text-[14px] text-ink">
              {snapshot ? formatToken(snapshot.usdcBalance, 6, 2) : "—"}
            </dd>
          </div>
          <div>
            <dt className="running-head">sUSDfr balance</dt>
            <dd className="mt-1 text-[14px] text-ink">
              {snapshot ? formatToken(snapshot.susdfrBalance, SUSDFR_DECIMALS, 6) : "—"}
            </dd>
          </div>
        </dl>
      </div>

      <section className="mt-6 rounded-card border border-line bg-raised p-5 md:p-7">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0">
            <p className="running-head text-accent">Full-range position</p>
            <h2 className="mt-1 text-[22px] font-semibold text-ink">$50,000 total opening liquidity</h2>
          </div>
          <span className={`rounded-pill px-3 py-1 text-[12px] ${confirmed ? "bg-ok-faint text-ok" : "bg-app-toolbar text-ink-muted"}`}>
            {confirmed ? "Complete" : "Ready for approvals"}
          </span>
        </div>
        <p className="mt-3 max-w-[68ch] text-[13.5px] leading-relaxed text-ink-muted">
          The sUSDfr amount is refreshed from the vault’s live conversion immediately before submission.
          Desired amounts and minimum amounts are identical, so any pre-existing reserve or changed opening ratio makes the transaction revert in full.
        </p>

        <dl className="mt-5 grid gap-x-6 gap-y-4 border-t border-line pt-5 sm:grid-cols-2">
          <div>
            <dt className="running-head">USDC contribution</dt>
            <dd className="mt-1 text-[17px] font-medium text-ink">{plan ? formatToken(plan.usdc, 6, 2) : "—"}</dd>
          </div>
          <div>
            <dt className="running-head">sUSDfr contribution</dt>
            <dd className="mt-1 text-[17px] font-medium text-ink">
              {plan ? formatToken(plan.susdfr, SUSDFR_DECIMALS, 12) : "—"}
            </dd>
          </div>
          <div>
            <dt className="running-head">sUSDfr value represented</dt>
            <dd className="mt-1 tnum text-[14px] text-ink-value">
              {plan ? `${formatToken(plan.susdfrAssets, 18, 8)} USDfr` : "—"}
            </dd>
          </div>
          <div>
            <dt className="running-head">Opening price</dt>
            <dd className="mt-1 tnum text-[14px] text-ink-value">
              {impliedPrice ? `${impliedPrice.toFixed(8)} USDC / sUSDfr` : "—"}
            </dd>
          </div>
        </dl>

        {confirmed ? (
          <p className="mt-6 text-[13px] text-ok">
            Pair {shortAddress(confirmed.evidence.pair)} confirmed. The treasury owns the verified LP tokens.
          </p>
        ) : (
          <div className="mt-6 flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() => void approveToken(USDC, "USDC")}
              disabled={!connectedCorrectly || !pairAbsent || !plan || busy || Boolean(snapshot && snapshot.usdcAllowance >= plan.usdc)}
              className="rounded-pill border border-line px-5 py-2 text-[13px] text-ink disabled:opacity-45"
            >
              Approve 25,000 USDC
            </button>
            <button
              type="button"
              onClick={() => void approveToken(SUSDFR, "sUSDfr")}
              disabled={!connectedCorrectly || !pairAbsent || !plan || busy || Boolean(snapshot && snapshot.susdfrAllowance >= plan.susdfr)}
              className="rounded-pill border border-line px-5 py-2 text-[13px] text-ink disabled:opacity-45"
            >
              Approve exact sUSDfr
            </button>
            <button
              type="button"
              onClick={() => void execute()}
              disabled={!connectedCorrectly || !pairAbsent || !routerMatches || !approvalsReady || !fundsReady || busy}
              className="rounded-pill bg-accent px-6 py-2 text-[13px] font-medium text-raised disabled:cursor-not-allowed disabled:opacity-45"
            >
              Create pair and add liquidity
            </button>
            <button
              type="button"
              onClick={() => void refresh()}
              disabled={!walletMatches || loading || inFlight}
              className="rounded-pill border border-line px-5 py-2 text-[13px] text-ink disabled:opacity-45"
            >
              Refresh checks
            </button>
          </div>
        )}
      </section>

      <StatusLine status={status} />
      {lockedHash && discardable ? (
        <LiquidityDiscardControl
          key={lockedHash}
          hash={lockedHash}
          explorerUrl={transactionUrl(lockedHash)}
          onDiscard={() => discardStoredRecord(lockedHash)}
          recordedAt={lockedRecordedAt}
          awaitingReceipt={status.phase === "pending"}
        />
      ) : null}
      <LiquidityDiscardedList
        storagePrefix={STORAGE_KEY_PREFIX}
        owner={walletMatches ? address : undefined}
        explorerBaseUrl={EXPLORER_BASE_URL}
      />

      <div className="mt-6 rounded-card border border-line bg-card p-5 text-[12.5px] leading-relaxed text-ink-faint">
        <p>Factory {shortAddress(V2_FACTORY)} · Router {shortAddress(V2_ROUTER)} · transaction gas limit {V2_ADD_LIQUIDITY_GAS.toLocaleString("en-US")}.</p>
        <p className="mt-2">
          Approvals are exact rather than unlimited. The liquidity deadline is 30 minutes. Pair identity, token destinations, exact spends, opening reserves and LP ownership are checked from the mined receipt.
        </p>
      </div>
    </div>
  );
}
