"use client";

import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {
  formatUnits,
  maxUint256,
  recoverTypedDataAddress,
  type Address,
  type Hash,
  type TransactionReceipt,
} from "viem";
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
import {isProvenContractRevert} from "@/lib/contractRevert";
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
  ERC20_ABI,
  LIQUIDITY_OPERATOR,
  LIQUIDITY_TX_GAS,
  PERMIT2,
  PERMIT2_ABI,
  PERMIT2_DOMAIN,
  PERMIT2_TYPES,
  PILOT_USDC_CAP,
  POOL_ID,
  POSITION_MANAGER_ABI,
  STATE_VIEW_ABI,
  TARGET_TOTAL_LIQUIDITY,
  TARGET_USDC_MAX,
  TARGET_USDFR_MAX,
  TICK_LOWER,
  TICK_UPPER,
  USDC,
  USDFR,
  V4_POSITION_MANAGER,
  V4_STATE_VIEW,
  buildPermitBatchMessage,
  buildPilotPlan,
  buildRemainderPlan,
  encodeLiquidityTransaction,
  verifyMintReceipt,
  type LiquidityPlan,
  type MintEvidence,
  type PermitAllowance,
  type ReceiptLog,
} from "@/lib/uniswapV4Liquidity";

/**
 * THE STORED-HASH RULE (Fix-Check #10 response; limits restated after the Fix-Check #11 package check)
 *
 * This page asks the wallet for a mint only while every transaction hash stored for the operation
 * is settled: proven minted by its receipt and the live position, or proven reverted by its receipt.
 * A stored hash with any other answer (no receipt, a read that failed, a receipt that proves
 * neither) keeps both mint buttons locked. The operator's explicit discard is the one deliberate
 * exception (src/lib/liquidityDiscard.ts).
 *
 * How it is held:
 * - every stored hash is examined on load, on Refresh, and when another tab changes storage;
 * - the position reads that follow a receipt are made at a block at or after the receipt's
 *   (src/lib/readAfterReceipt.ts), so a node that is behind cannot report a minted position as gone;
 * - before the Permit2 signature is asked for, and again immediately before the mint is sent,
 *   storage must be writable and must still hold exactly what this page last examined.
 *
 * Limits, by design:
 * - Approvals and the Permit2 signature's own reads are not part of the second check. An approval
 *   cannot mint, so it is asked for whatever is stored.
 * - The record is written when the wallet returns the hash. A page that is closed or reloaded while
 *   the wallet prompt is open leaves no record of what the wallet then sends, and a wallet that
 *   answers with something that is not a transaction hash leaves none either.
 * - If the record cannot be saved after the wallet has sent (storage filled or was blocked after the
 *   check above), the lock lives in this page only, and Refresh or a reload releases it. The hash is
 *   in the status line until then.
 * - A stored value this build cannot parse counts as nothing stored.
 * - A proven mint whose position the chain says has since changed or gone is offered again.
 * - Two tabs that pass the storage check in the same moment can both send.
 */
type Snapshot = {
  blockNumber: bigint;
  sqrtPriceX96: bigint;
  tick: number;
  usdcBalance: bigint;
  usdfrBalance: bigint;
  usdcTokenAllowance: bigint;
  usdfrTokenAllowance: bigint;
  usdcPermit: PermitAllowance;
  usdfrPermit: PermitAllowance;
};

type StoredMint = {
  version: 1;
  kind: "pilot" | "remainder";
  owner: Address;
  hash: Hash;
  liquidity: string;
  tokenId?: string;
  usdcSpent?: string;
  usdfrSpent?: string;
  /**
   * When this page wrote the hash the wallet returned (ms). A discard of a hash with no receipt waits
   * 30 minutes from it. A repriced transaction keeps the time of its first send.
   */
  recordedAt?: number;
};

type ConfirmedMint = {
  hash: Hash;
  liquidity: bigint;
  evidence: MintEvidence;
};

type OperationStatus =
  | {phase: "idle"}
  | {phase: "reading"; message: string}
  | {phase: "signing"; message: string}
  | {phase: "simulating"; message: string}
  | {phase: "submitting"; message: string}
  | {phase: "pending"; message: string; hash: Hash}
  | {phase: "unknown"; message: string; hash: Hash}
  | {phase: "success"; message: string; hash: Hash}
  | {phase: "error"; message: string; hash?: Hash};

const STORAGE_PREFIX = "frv:uniswap-v4-liquidity:v1";
const TOKEN_APPROVAL_GAS = 200_000n;
const RECEIPT_TIMEOUT = 5 * 60 * 1_000;

function storageKey(kind: StoredMint["kind"], owner: Address): string {
  return `${STORAGE_PREFIX}:${kind}:${owner.toLowerCase()}`;
}

/**
 * Best effort, and never throws: every caller has already broadcast or proven the transaction, so a
 * full or blocked store must not turn its status into a failure. Returns whether it was saved.
 */
function writeStoredMint(record: StoredMint): boolean {
  try {
    window.localStorage.setItem(storageKey(record.kind, record.owner), JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

/**
 * Refuses to send while the transaction's record cannot be saved here. This page's only guard against
 * a second mint is the stored hash, so a transaction is not broadcast that cannot be recorded.
 */
const STORAGE_PROBE_KEY = `${STORAGE_PREFIX}:write-probe`;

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

/**
 * Thrown before a wallet request when storage no longer holds what this page last checked for a
 * step: another tab or window recorded a transaction, or a recorded hash is not yet answered for.
 */
class StoredStepChangedError extends Error {
  constructor() {
    super(
      "A transaction is recorded for this operation that this page has not checked (it may have been sent from another tab). Nothing was sent. The page is checking it now.",
    );
    this.name = "StoredStepChangedError";
  }
}

function clearStoredMint(kind: StoredMint["kind"], owner: Address): void {
  window.localStorage.removeItem(storageKey(kind, owner));
}

function readStoredMint(kind: StoredMint["kind"], owner: Address): StoredMint | null {
  const encoded = window.localStorage.getItem(storageKey(kind, owner));
  if (!encoded) return null;
  try {
    const record = JSON.parse(encoded) as Partial<StoredMint>;
    if (
      record.version !== 1 ||
      record.kind !== kind ||
      record.owner?.toLowerCase() !== owner.toLowerCase() ||
      !record.hash?.match(/^0x[0-9a-f]{64}$/i) ||
      !record.liquidity?.match(/^\d+$/)
    ) {
      return null;
    }
    return record as StoredMint;
  } catch {
    return null;
  }
}

/** When the stored record for a step was written, if it says. Never throws (storage may be blocked). */
function storedRecordedAt(kind: StoredMint["kind"], owner: Address): unknown {
  try {
    return readStoredMint(kind, owner)?.recordedAt;
  } catch {
    return undefined;
  }
}

/** The step whose stored transaction is `hash`, if any. Never throws (storage may be blocked). */
function storedStepWithHash(owner: Address, hash: Hash): StoredMint["kind"] | null {
  try {
    for (const kind of ["pilot", "remainder"] as const) {
      if (readStoredMint(kind, owner)?.hash.toLowerCase() === hash.toLowerCase()) return kind;
    }
  } catch {
    return null;
  }
  return null;
}

function formatToken(value: bigint, decimals: number, precision = 6): string {
  const [whole, fraction = ""] = formatUnits(value, decimals).split(".");
  const clipped = fraction.slice(0, precision).replace(/0+$/, "");
  return Number(whole).toLocaleString("en-US") + (clipped ? `.${clipped}` : "");
}

function messageFromError(error: unknown): string {
  if (error instanceof Error) {
    const withShortMessage = error as Error & {shortMessage?: string};
    return withShortMessage.shortMessage || error.message;
  }
  if (typeof error === "object" && error && "message" in error) {
    return String((error as {message: unknown}).message);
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

async function verifyConfirmedMint(args: {
  publicClient: NonNullable<ReturnType<typeof usePublicClient>>;
  record: StoredMint;
}): Promise<ConfirmedMint | null> {
  // CRV-FC10-01: this stored hash was broadcast, so only two answers may unlock the page: a receipt
  // that proves the mint, or a receipt that proves a revert. A read that fails, or a receipt that is
  // not canonically for this hash, proves neither and is reported as status unknown.
  let receipt: TransactionReceipt;
  try {
    receipt = await args.publicClient.getTransactionReceipt({
      hash: args.record.hash,
    });
  } catch (error) {
    if (isReceiptNotFoundError(error)) return null;
    throw new ReceiptStatusUnknownError(args.record.hash, error);
  }
  const receiptHash: unknown = receipt?.transactionHash;
  if (
    typeof receiptHash !== "string" ||
    receiptHash.toLowerCase() !== args.record.hash.toLowerCase() ||
    (receipt.status !== "success" && receipt.status !== "reverted")
  ) {
    throw new ReceiptStatusUnknownError(args.record.hash, new Error("Indeterminate transaction receipt."));
  }
  if (receipt.status !== "success") {
    throw new Error(`${args.record.kind} transaction reverted on-chain.`);
  }
  const liquidity = BigInt(args.record.liquidity);
  // A successful receipt that does not show the planned mint proves neither a mint nor a revert.
  let evidence: MintEvidence;
  try {
    evidence = verifyMintReceipt({
      logs: receipt.logs as readonly ReceiptLog[],
      owner: args.record.owner,
      expectedLiquidity: liquidity,
    });
  } catch (error) {
    throw new ConfirmedEffectUnverifiedError(args.record.hash, error);
  }
  let positionLiquidity: bigint;
  let positionOwner: Address;
  try {
    // Read at a block at or after the receipt's, never at "latest": a node that has not seen the
    // mint's block would report the position as absent, which reads as "gone" and releases the step.
    const blockNumber = await blockAtOrAfterReceipt(args.publicClient, receipt.blockNumber);
    [positionLiquidity, positionOwner] = await Promise.all([
      args.publicClient.readContract({
        address: V4_POSITION_MANAGER,
        abi: POSITION_MANAGER_ABI,
        functionName: "getPositionLiquidity",
        args: [evidence.tokenId],
        blockNumber,
      }),
      args.publicClient.readContract({
        address: V4_POSITION_MANAGER,
        abi: POSITION_MANAGER_ABI,
        functionName: "ownerOf",
        args: [evidence.tokenId],
        blockNumber,
      }),
    ]);
  } catch (error) {
    // The contract rejecting the read (the position no longer exists) is an answer, like the two
    // checks below. Only a read that failed to get an answer is status unknown, and that includes
    // a node's internal error, which viem also reports as a revert (see isProvenContractRevert),
    // and a node that is behind the receipt's block.
    if (isProvenContractRevert(error)) throw error;
    throw new ReceiptStatusUnknownError(args.record.hash, error);
  }
  if (positionLiquidity !== liquidity) {
    throw new Error(
      `Position ${evidence.tokenId} no longer holds the liquidity minted by this step.`,
    );
  }
  if (positionOwner.toLowerCase() !== args.record.owner.toLowerCase()) {
    throw new Error(`Position ${evidence.tokenId} is no longer owned by the treasury.`);
  }
  const completed: StoredMint = {
    ...args.record,
    tokenId: evidence.tokenId.toString(),
    usdcSpent: evidence.usdcSpent.toString(),
    usdfrSpent: evidence.usdfrSpent.toString(),
  };
  writeStoredMint(completed);
  return {hash: args.record.hash, liquidity, evidence};
}

/**
 * What the chain says about one step's stored transaction:
 * - none: nothing is stored for the step;
 * - confirmed: the receipt and the live position prove the mint;
 * - pending: there is no receipt yet;
 * - unknown: the chain has not answered (a failed read, or a receipt that proves nothing);
 * - released: the chain answered and the step may be sent again (a proven revert, or a proven mint
 *   whose position the chain says has since changed or gone).
 */
type StoredStep =
  | {state: "none"}
  | {state: "confirmed"; hash: Hash; mint: ConfirmedMint}
  | {state: "pending"; hash: Hash}
  | {state: "unknown"; hash: Hash; error: ReceiptStatusUnknownError}
  | {state: "released"; hash: Hash; error: unknown};

async function examineStoredMint(
  publicClient: NonNullable<ReturnType<typeof usePublicClient>>,
  record: StoredMint | null,
): Promise<StoredStep> {
  if (!record) return {state: "none"};
  try {
    const mint = await verifyConfirmedMint({publicClient, record});
    return mint ? {state: "confirmed", hash: record.hash, mint} : {state: "pending", hash: record.hash};
  } catch (error) {
    if (error instanceof ReceiptStatusUnknownError) return {state: "unknown", hash: record.hash, error};
    return {state: "released", hash: record.hash, error};
  }
}

/** What this page last read from storage for a step: its hash, and what the chain said about it. */
type ExaminedStep = {hash: Hash | null; state: StoredStep["state"]};
const NOTHING_EXAMINED: ExaminedStep = {hash: null, state: "none"};

function PlanTable({plan}: {plan: LiquidityPlan}) {
  return (
    <dl className="mt-5 grid gap-x-6 gap-y-4 border-t border-line pt-5 sm:grid-cols-2">
      <div>
        <dt className="running-head">Expected USDC</dt>
        <dd className="mt-1 text-[17px] font-medium text-ink">
          {formatToken(plan.expectedUsdc, 6)}
        </dd>
      </div>
      <div>
        <dt className="running-head">Expected USDfr</dt>
        <dd className="mt-1 text-[17px] font-medium text-ink">
          {formatToken(plan.expectedUsdfr, 18)}
        </dd>
      </div>
      <div>
        <dt className="running-head">Hard USDC cap</dt>
        <dd className="mt-1 tnum text-[14px] text-ink-value">
          {formatToken(plan.maxUsdc, 6)}
        </dd>
      </div>
      <div>
        <dt className="running-head">Hard USDfr cap</dt>
        <dd className="mt-1 tnum text-[14px] text-ink-value">
          {formatToken(plan.maxUsdfr, 18)}
        </dd>
      </div>
    </dl>
  );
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

export function LiquidityOperation() {
  const {address, chainId, isConnected} = useAccount();
  const publicClient = usePublicClient();
  const {data: walletClient} = useWalletClient();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [pilot, setPilot] = useState<ConfirmedMint | null>(null);
  const [remainder, setRemainder] = useState<ConfirmedMint | null>(null);
  const [status, setStatus] = useState<OperationStatus>({phase: "idle"});
  const [loading, setLoading] = useState(false);

  const deploymentMatches =
    CHAIN_ID === 1 &&
    CONTRACTS.USDC?.toLowerCase() === USDC.toLowerCase() &&
    CONTRACTS.USDfr?.toLowerCase() === USDFR.toLowerCase();
  const walletMatches =
    address?.toLowerCase() === LIQUIDITY_OPERATOR.toLowerCase();
  const connectedCorrectly =
    Boolean(isConnected && walletMatches && chainId === mainnet.id && deploymentMatches);

  const pilotPlan = useMemo(() => {
    if (!snapshot) return null;
    try {
      return buildPilotPlan(snapshot.sqrtPriceX96);
    } catch {
      return null;
    }
  }, [snapshot]);

  const remainderPlan = useMemo(() => {
    if (!snapshot || !pilot) return null;
    try {
      return buildRemainderPlan(snapshot.sqrtPriceX96, {
        liquidity: pilot.liquidity,
        usdcSpent: pilot.evidence.usdcSpent,
        usdfrSpent: pilot.evidence.usdfrSpent,
      });
    } catch {
      return null;
    }
  }, [snapshot, pilot]);

  const inFlightRef = useRef(false);
  const [inFlight, setInFlight] = useState(false);
  const refreshSeqRef = useRef(0);
  // Bumped whenever a wallet action starts or ends, so a refresh that was reading across it is stale.
  const submitSeqRef = useRef(0);
  // What this page last read from storage for each step. A wallet request is refused when storage
  // holds anything else: this page only learns of another tab's transaction by reading storage.
  const examinedRef = useRef<Record<StoredMint["kind"], ExaminedStep>>({
    pilot: NOTHING_EXAMINED,
    remainder: NOTHING_EXAMINED,
  });
  useEffect(
    () => () => {
      refreshSeqRef.current += 1;
    },
    [],
  );

  const loadSnapshot = useCallback(async (shouldCommit: () => boolean = () => true): Promise<Snapshot> => {
    if (!publicClient || !address) throw new Error("Connect the treasury wallet first.");
    const [block, slot0, usdcBalance, usdfrBalance, usdcTokenAllowance, usdfrTokenAllowance, usdcPermit, usdfrPermit] =
      await Promise.all([
        publicClient.getBlock(),
        publicClient.readContract({
          address: V4_STATE_VIEW,
          abi: STATE_VIEW_ABI,
          functionName: "getSlot0",
          args: [POOL_ID],
        }),
        publicClient.readContract({
          address: USDC,
          abi: ERC20_ABI,
          functionName: "balanceOf",
          args: [address],
        }),
        publicClient.readContract({
          address: USDFR,
          abi: ERC20_ABI,
          functionName: "balanceOf",
          args: [address],
        }),
        publicClient.readContract({
          address: USDC,
          abi: ERC20_ABI,
          functionName: "allowance",
          args: [address, PERMIT2],
        }),
        publicClient.readContract({
          address: USDFR,
          abi: ERC20_ABI,
          functionName: "allowance",
          args: [address, PERMIT2],
        }),
        publicClient.readContract({
          address: PERMIT2,
          abi: PERMIT2_ABI,
          functionName: "allowance",
          args: [address, USDC, V4_POSITION_MANAGER],
        }),
        publicClient.readContract({
          address: PERMIT2,
          abi: PERMIT2_ABI,
          functionName: "allowance",
          args: [address, USDFR, V4_POSITION_MANAGER],
        }),
      ]);
    const next: Snapshot = {
      blockNumber: block.number,
      sqrtPriceX96: slot0[0],
      tick: slot0[1],
      usdcBalance,
      usdfrBalance,
      usdcTokenAllowance,
      usdfrTokenAllowance,
      usdcPermit: {
        amount: usdcPermit[0],
        expiration: usdcPermit[1],
        nonce: usdcPermit[2],
      },
      usdfrPermit: {
        amount: usdfrPermit[0],
        expiration: usdfrPermit[1],
        nonce: usdfrPermit[2],
      },
    };
    if (shouldCommit()) setSnapshot(next);
    return next;
  }, [address, publicClient]);

  const restoreProgress = useCallback(async (shouldCommit: () => boolean = () => true) => {
    if (!address || !publicClient || !walletMatches) {
      if (shouldCommit()) {
        setPilot(null);
        setRemainder(null);
      }
      return;
    }
    // Every stored hash is examined, whatever the other step's outcome. A hash the chain has not
    // answered for keeps the page locked: unknown first, then pending, then a by-design error.
    const pilotStep = await examineStoredMint(publicClient, readStoredMint("pilot", address));
    const remainderStep = await examineStoredMint(publicClient, readStoredMint("remainder", address));
    if (!shouldCommit()) return;
    if (!inFlightRef.current) {
      examinedRef.current = {
        pilot: {hash: pilotStep.state === "none" ? null : pilotStep.hash, state: pilotStep.state},
        remainder: {hash: remainderStep.state === "none" ? null : remainderStep.hash, state: remainderStep.state},
      };
    }
    if (pilotStep.state === "confirmed") setPilot(pilotStep.mint);
    if (remainderStep.state === "confirmed") setRemainder(remainderStep.mint);
    const steps = [
      {label: "Pilot", step: pilotStep},
      {label: "Remainder", step: remainderStep},
    ] as const;
    for (const {step} of steps) if (step.state === "unknown") throw step.error;
    for (const {label, step} of steps) {
      if (step.state !== "pending") continue;
      if (!inFlightRef.current) {
        setStatus({
          phase: "pending",
          message: `${label} mint transaction is still pending confirmation on-chain.`,
          hash: step.hash,
        });
      }
      return;
    }
    for (const {step} of steps) if (step.state === "released") throw step.error;
    if (!inFlightRef.current) {
      setStatus((prev) => (prev.phase === "pending" || prev.phase === "unknown" ? {phase: "idle"} : prev));
    }
  }, [address, publicClient, walletMatches]);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    const submitSeq = submitSeqRef.current;
    const isLatestRefresh = () => refreshSeqRef.current === seq;
    // What this refresh read is stale once a wallet action has started or ended since it began.
    const isCurrent = () => isLatestRefresh() && submitSeqRef.current === submitSeq;
    if (!address || !publicClient || !walletMatches) {
      setSnapshot(null);
      setPilot(null);
      setRemainder(null);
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
      if (event.key !== null && (!event.key.startsWith(`${STORAGE_PREFIX}:`) || event.key === STORAGE_PROBE_KEY)) return;
      void refresh();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [refresh]);

  /**
   * Refuses a wallet request unless storage still holds exactly what this page last checked, and
   * that check left the step free to send: nothing stored, or a stored hash the chain released.
   */
  const assertStoredStepsUnchanged = useCallback(
    (kind: StoredMint["kind"]) => {
      if (!address) throw new StoredStepChangedError();
      const check = (step: StoredMint["kind"], allowed: readonly StoredStep["state"][]) => {
        const stored = readStoredMint(step, address);
        const seen = examinedRef.current[step];
        const sameHash = (stored?.hash.toLowerCase() ?? null) === (seen.hash?.toLowerCase() ?? null);
        if (!sameHash || !allowed.includes(seen.state)) throw new StoredStepChangedError();
      };
      check(kind, ["none", "released"]);
      if (kind === "remainder") check("pilot", ["confirmed"]);
      else check("remainder", ["none", "released", "confirmed"]);
    },
    [address],
  );

  /**
   * The operator discards the stored transaction this page is locked on. The decision rests on one
   * check of the chain made here, after the operator confirmed, and on nothing this page read
   * before: not the last refresh, and not a refresh that runs meanwhile. See isDiscardableOutcome
   * for which answers allow it. The trail is written before the record is removed.
   */
  const discardStoredRecord = useCallback(
    async (hash: Hash) => {
      if (!address || !publicClient || inFlightRef.current) return;
      const kind = storedStepWithHash(address, hash);
      const record = kind ? readStoredMint(kind, address) : null;
      if (!kind || !record) {
        await refresh();
        return;
      }
      const step = await examineStoredMint(publicClient, record);
      if (inFlightRef.current) return;
      if (storedStepWithHash(address, hash) !== kind || !isDiscardableOutcome(step)) {
        // Proven either way, or storage moved on: show what a fresh check finds. A check that got
        // no answer discards nothing, and says so.
        await refresh();
        const seen = examinedRef.current[kind];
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
      if (!recordDiscarded(STORAGE_PREFIX, address, {hash, step: kind, at: new Date().toISOString()})) {
        setStatus({phase: step.state === "pending" ? "pending" : "unknown", message: DISCARD_TRAIL_UNSAVED_MESSAGE, hash});
        return;
      }
      try {
        clearStoredMint(kind, address);
      } catch {
        return;
      }
      examinedRef.current = {...examinedRef.current, [kind]: NOTHING_EXAMINED};
      await refresh();
    },
    [address, publicClient, refresh],
  );

  const approveToken = useCallback(
    async (token: typeof USDC | typeof USDFR, symbol: "USDC" | "USDfr") => {
      if (!connectedCorrectly || !walletClient || !publicClient || !address || inFlightRef.current) return;
      inFlightRef.current = true;
      submitSeqRef.current += 1;
      setInFlight(true);
      try {
        setStatus({phase: "simulating", message: `Checking ${symbol} approval…`});
        const alignment = await probeRpcAlignment(
          publicClient.request as RpcRequest,
          walletClient.transport.request as RpcRequest,
          {expectedChainId: mainnet.id, requireExactTip: false},
        );
        if (!alignment.aligned) throw new Error(alignment.message);
        await publicClient.simulateContract({
          account: address,
          address: token,
          abi: ERC20_ABI,
          functionName: "approve",
          args: [PERMIT2, maxUint256],
          gas: TOKEN_APPROVAL_GAS,
        });
        setStatus({phase: "submitting", message: `Approve ${symbol} in the wallet.`});
        const hash = await walletClient.writeContract({
          account: address,
          chain: mainnet,
          address: token,
          abi: ERC20_ABI,
          functionName: "approve",
          args: [PERMIT2, maxUint256],
          gas: TOKEN_APPROVAL_GAS,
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
    }, [address, connectedCorrectly, loadSnapshot, publicClient, walletClient],
  );

  const executePlan = useCallback(
    async (kind: StoredMint["kind"]) => {
      if (!connectedCorrectly || !walletClient || !publicClient || !address || inFlightRef.current) return;
      inFlightRef.current = true;
      submitSeqRef.current += 1;
      setInFlight(true);
      let pendingHash: Hash | undefined;
      let storedStepChanged = false;
      const remember = (hash: Hash | null, state: StoredStep["state"]) => {
        examinedRef.current = {...examinedRef.current, [kind]: {hash, state}};
      };
      try {
        assertStorageWritable();
        assertStoredStepsUnchanged(kind);
        setStatus({phase: "reading", message: "Refreshing price, balances, allowances, and nonces…"});
        const live = await loadSnapshot();
        const livePilot = pilot;
        const plan =
          kind === "pilot"
            ? buildPilotPlan(live.sqrtPriceX96)
            : livePilot
              ? buildRemainderPlan(live.sqrtPriceX96, {
                  liquidity: livePilot.liquidity,
                  usdcSpent: livePilot.evidence.usdcSpent,
                  usdfrSpent: livePilot.evidence.usdfrSpent,
                })
              : null;
        if (!plan) throw new Error("A verified pilot is required before the remainder.");
        if (live.usdcTokenAllowance < plan.maxUsdc) {
          throw new Error("USDC has not approved Permit2 for this operation.");
        }
        if (live.usdfrTokenAllowance < plan.maxUsdfr) {
          throw new Error("USDfr has not approved Permit2 for this operation.");
        }
        if (live.usdcBalance < plan.expectedUsdc) {
          throw new Error("The treasury does not hold the expected USDC contribution.");
        }
        if (live.usdfrBalance < plan.expectedUsdfr) {
          throw new Error("The treasury does not hold the expected USDfr contribution.");
        }
        const block = await publicClient.getBlock({blockNumber: live.blockNumber});
        const permit = buildPermitBatchMessage({
          plan,
          usdcNonce: live.usdcPermit.nonce,
          usdfrNonce: live.usdfrPermit.nonce,
          timestamp: Number(block.timestamp),
        });

        const alignment = await probeRpcAlignment(
          publicClient.request as RpcRequest,
          walletClient.transport.request as RpcRequest,
          {expectedChainId: mainnet.id, requireExactTip: false},
        );
        if (!alignment.aligned) throw new Error(alignment.message);

        setStatus({
          phase: "signing",
          message: "Sign the exact, 30-minute Permit2 allowance in the wallet.",
        });
        const signature = await walletClient.signTypedData({
          account: address,
          domain: PERMIT2_DOMAIN,
          types: PERMIT2_TYPES,
          primaryType: "PermitBatch",
          message: permit,
        });
        const recovered = await recoverTypedDataAddress({
          domain: PERMIT2_DOMAIN,
          types: PERMIT2_TYPES,
          primaryType: "PermitBatch",
          message: permit,
          signature,
        });
        if (recovered.toLowerCase() !== address.toLowerCase()) {
          throw new Error("The Permit2 signature does not belong to the connected treasury.");
        }
        const data = encodeLiquidityTransaction({owner: address, plan, permit, signature});

        setStatus({phase: "simulating", message: "Simulating the exact signed transaction…"});
        await publicClient.call({
          account: address,
          to: V4_POSITION_MANAGER,
          data,
          gas: LIQUIDITY_TX_GAS,
        });
        const [freshUsdcPermit, freshUsdfrPermit] = await Promise.all([
          publicClient.readContract({
            address: PERMIT2,
            abi: PERMIT2_ABI,
            functionName: "allowance",
            args: [address, USDC, V4_POSITION_MANAGER],
          }),
          publicClient.readContract({
            address: PERMIT2,
            abi: PERMIT2_ABI,
            functionName: "allowance",
            args: [address, USDFR, V4_POSITION_MANAGER],
          }),
        ]);
        if (
          freshUsdcPermit[2] !== live.usdcPermit.nonce ||
          freshUsdfrPermit[2] !== live.usdfrPermit.nonce
        ) {
          throw new Error("A Permit2 nonce changed while preparing the transaction; refresh and sign again.");
        }

        setStatus({
          phase: "submitting",
          message: `${kind === "pilot" ? "Submit the 50 USDC pilot" : "Submit the remaining position"} in the wallet.`,
        });
        assertStorageWritable();
        assertStoredStepsUnchanged(kind);
        const hash = await walletClient.sendTransaction({
          account: address,
          chain: mainnet,
          to: V4_POSITION_MANAGER,
          data,
          gas: LIQUIDITY_TX_GAS,
          value: 0n,
        });
        pendingHash = hash;
        const stored: StoredMint = {
          version: 1,
          kind,
          owner: address,
          hash,
          liquidity: plan.liquidity.toString(),
          recordedAt: Date.now(),
        };
        writeStoredMint(stored);
        remember(hash, "pending");
        setStatus({
          phase: "pending",
          message: "Transaction submitted. Waiting for the on-chain receipt and position checks…",
          hash,
        });
        let replacementReason: "cancelled" | "replaced" | "repriced" | null = null;
        let invalidReplacement = false;
        let trackedHash: Hash = hash;
        const receipt: TransactionReceipt =
          await waitForReceiptRobustly(publicClient, {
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
          clearStoredMint(kind, address);
          remember(null, "none");
          throw new Error("Transaction was cancelled in the wallet. No liquidity position was created.");
        }
        if (replacementReason === "replaced") {
          clearStoredMint(kind, address);
          remember(null, "none");
          throw new Error("Transaction was replaced by a different transaction. Check the explorer and refresh before retrying.");
        }
        if (receipt.status !== "success") {
          clearStoredMint(kind, address);
          remember(null, "none");
          throw new Error("Transaction reverted on-chain.");
        }
        const minedRecord: StoredMint = {...stored, hash: minedHash};
        writeStoredMint(minedRecord);
        remember(minedHash, "pending");
        const confirmed = await verifyConfirmedMint({publicClient, record: minedRecord});
        if (!confirmed) {
          throw new ReceiptStatusUnknownError(
            minedHash,
            new Error("Confirmed transaction receipt could not be verified on-chain."),
          );
        }
        remember(minedHash, "confirmed");
        if (kind === "pilot") setPilot(confirmed);
        else setRemainder(confirmed);
        await loadSnapshot();
        setStatus({
          phase: "success",
          message:
            kind === "pilot"
              ? `Pilot confirmed as Uniswap position ${confirmed.evidence.tokenId}. The remainder is now unlocked.`
              : `Remaining position confirmed as token ${confirmed.evidence.tokenId}. The staged operation is complete.`,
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
      // Storage holds something this page had not checked: check it now, which locks the page if
      // the chain has not answered for it.
      if (storedStepChanged) void refresh();
    }, [address, assertStoredStepsUnchanged, connectedCorrectly, loadSnapshot, pilot, publicClient, refresh, walletClient],
  );

  // The stored hash this page is locked on, which only the operator can release by discarding it.
  const lockedHash =
    !inFlight && !loading && walletMatches && address && (status.phase === "unknown" || status.phase === "pending")
      ? status.hash
      : null;
  const lockedKind = lockedHash && address ? storedStepWithHash(address, lockedHash) : null;
  const discardable = Boolean(lockedKind);
  const lockedRecordedAt = lockedKind && address ? storedRecordedAt(lockedKind, address) : undefined;
  const busy = !["idle", "success", "error"].includes(status.phase) || loading;
  const usdfrPrice = snapshot
    ? 1 / (Math.pow(1.0001, snapshot.tick) * 1e-12)
    : null;
  const activePlan = pilot ? remainderPlan : pilotPlan;
  const tokenApprovalsReady = Boolean(
    snapshot &&
      activePlan &&
      snapshot.usdcTokenAllowance >= activePlan.maxUsdc &&
      snapshot.usdfrTokenAllowance >= activePlan.maxUsdfr,
  );
  const pilotFundsReady = Boolean(
    snapshot &&
      pilotPlan &&
      snapshot.usdcBalance >= pilotPlan.expectedUsdc &&
      snapshot.usdfrBalance >= pilotPlan.expectedUsdfr,
  );
  const remainderFundsReady = Boolean(
    snapshot &&
      remainderPlan &&
      snapshot.usdcBalance >= remainderPlan.expectedUsdc &&
      snapshot.usdfrBalance >= remainderPlan.expectedUsdfr,
  );

  return (
    <div className="mx-auto max-w-4xl">
      <div className="rounded-card border border-line bg-raised p-5 md:p-7">
        <div className="flex flex-wrap items-start justify-between gap-5">
          <div className="min-w-0">
            <p className="running-head text-accent">Execution identity</p>
            <p className="mt-2 break-all font-mono text-[12px] text-ink">
              {LIQUIDITY_OPERATOR}
            </p>
            <p className="mt-2 max-w-[66ch] text-[13px] leading-relaxed text-ink-muted">
              Mainnet only. The recipient, tokens, pool, 0.9956–1.0300 price range,
              original liquidity target, and spending caps are fixed in code.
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
            Switch the wallet to Ethereum mainnet before continuing.
          </p>
        ) : null}

        {snapshot ? (
          <dl className="mt-6 grid gap-4 border-t border-line pt-5 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <dt className="running-head">Pool price</dt>
              <dd className="mt-1 tnum text-[15px] text-ink">
                ${usdfrPrice?.toFixed(6)} per USDfr
              </dd>
            </div>
            <div>
              <dt className="running-head">USDC balance</dt>
              <dd className="mt-1 tnum text-[15px] text-ink">
                {formatToken(snapshot.usdcBalance, 6, 2)}
              </dd>
            </div>
            <div>
              <dt className="running-head">USDfr balance</dt>
              <dd className="mt-1 tnum text-[15px] text-ink">
                {formatToken(snapshot.usdfrBalance, 18, 2)}
              </dd>
            </div>
            <div>
              <dt className="running-head">Read at block</dt>
              <dd className="mt-1 tnum text-[15px] text-ink">
                {snapshot.blockNumber.toLocaleString("en-US")}
              </dd>
            </div>
          </dl>
        ) : null}

        <button
          type="button"
          onClick={() => void refresh()}
          disabled={!walletMatches || loading || inFlight}
          className="mt-5 rounded-pill border border-line-strong px-4 py-1.5 text-[12.5px] text-ink-muted disabled:opacity-50"
        >
          {loading ? "Refreshing…" : "Refresh live checks"}
        </button>
      </div>

      {snapshot && activePlan && !tokenApprovalsReady ? (
        <section className="mt-6 rounded-card border border-warn/30 bg-warn-faint p-5 md:p-7">
          <h2 className="text-[20px] font-semibold text-ink">Permit2 token approvals</h2>
          <p className="mt-2 text-[13px] leading-relaxed text-ink-muted">
            A token-level Permit2 approval is missing. Each button submits a separate,
            reviewable approval; the liquidity transaction still needs its own short-lived
            signed allowance.
          </p>
          <div className="mt-4 flex flex-wrap gap-3">
            {snapshot.usdcTokenAllowance < activePlan.maxUsdc ? (
              <button
                type="button"
                onClick={() => void approveToken(USDC, "USDC")}
                disabled={!connectedCorrectly || busy}
                className="rounded-pill bg-accent px-5 py-2 text-[13px] font-medium text-raised disabled:opacity-50"
              >
                Approve USDC
              </button>
            ) : null}
            {snapshot.usdfrTokenAllowance < activePlan.maxUsdfr ? (
              <button
                type="button"
                onClick={() => void approveToken(USDFR, "USDfr")}
                disabled={!connectedCorrectly || busy}
                className="rounded-pill bg-accent px-5 py-2 text-[13px] font-medium text-raised disabled:opacity-50"
              >
                Approve USDfr
              </button>
            ) : null}
          </div>
        </section>
      ) : null}

      <section className="mt-6 rounded-card border border-line bg-raised p-5 md:p-7">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0">
            <p className="running-head text-accent">Step 1</p>
            <h2 className="mt-1 text-[22px] font-semibold text-ink">50 USDC pilot</h2>
          </div>
          <span className={`rounded-pill px-3 py-1 text-[12px] ${pilot ? "bg-ok-faint text-ok" : "bg-app-toolbar text-ink-muted"}`}>
            {pilot ? "Confirmed" : "Required"}
          </span>
        </div>
        <p className="mt-3 max-w-[68ch] text-[13.5px] leading-relaxed text-ink-muted">
          The contract takes no more than 50 USDC and the displayed hard USDfr cap.
          At the current price the corresponding USDfr contribution is shown below.
          Receipt verification must pass before step 2 unlocks.
        </p>
        {pilotPlan ? <PlanTable plan={pilotPlan} /> : null}
        {pilot ? (
          <p className="mt-5 text-[13px] text-ok">
            Position {pilot.evidence.tokenId.toString()} spent {formatToken(pilot.evidence.usdcSpent, 6)} USDC and {formatToken(pilot.evidence.usdfrSpent, 18)} USDfr.
          </p>
        ) : (
          <button
            type="button"
            onClick={() => void executePlan("pilot")}
            disabled={
              !connectedCorrectly ||
              !pilotPlan ||
              !tokenApprovalsReady ||
              !pilotFundsReady ||
              busy
            }
            className="mt-6 rounded-pill bg-accent px-6 py-2.5 text-[14px] font-medium text-raised transition-colors hover:bg-accent-strong disabled:cursor-not-allowed disabled:opacity-45"
          >
            Review and submit pilot
          </button>
        )}
      </section>

      <section className={`mt-6 rounded-card border p-5 md:p-7 ${pilot ? "border-line bg-raised" : "border-dashed border-line-strong bg-card"}`}>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0">
            <p className="running-head text-accent">Step 2</p>
            <h2 className="mt-1 text-[22px] font-semibold text-ink">Original target remainder</h2>
          </div>
          <span className={`rounded-pill px-3 py-1 text-[12px] ${remainder ? "bg-ok-faint text-ok" : "bg-app-toolbar text-ink-muted"}`}>
            {remainder ? "Complete" : pilot ? "Unlocked" : "Locked"}
          </span>
        </div>
        <p className="mt-3 max-w-[68ch] text-[13.5px] leading-relaxed text-ink-muted">
          This mints only the liquidity left after the confirmed pilot, so both
          positions together equal the original reviewed target. The pilot’s actual
          token spends are also removed from the original aggregate caps.
        </p>
        {remainderPlan ? <PlanTable plan={remainderPlan} /> : null}
        {!pilot ? (
          <p className="mt-5 text-[13px] text-ink-faint">
            Complete and verify step 1 to prepare this transaction.
          </p>
        ) : remainder ? (
          <p className="mt-5 text-[13px] text-ok">
            Position {remainder.evidence.tokenId.toString()} confirmed. Aggregate target liquidity: {TARGET_TOTAL_LIQUIDITY.toString()}.
          </p>
        ) : (
          <button
            type="button"
            onClick={() => void executePlan("remainder")}
            disabled={
              !connectedCorrectly ||
              !remainderPlan ||
              !tokenApprovalsReady ||
              !remainderFundsReady ||
              busy
            }
            className="mt-6 rounded-pill bg-accent px-6 py-2.5 text-[14px] font-medium text-raised transition-colors hover:bg-accent-strong disabled:cursor-not-allowed disabled:opacity-45"
          >
            Review and submit remainder
          </button>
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
        storagePrefix={STORAGE_PREFIX}
        owner={walletMatches ? address : undefined}
        explorerBaseUrl={EXPLORER_BASE_URL}
      />

      <div className="mt-6 rounded-card border border-line bg-card p-5 text-[12.5px] leading-relaxed text-ink-faint">
        <p>
          Position Manager {shortAddress(V4_POSITION_MANAGER)} · pool {POOL_ID.slice(0, 10)}… · ticks {TICK_LOWER.toLocaleString("en-US")} to {TICK_UPPER.toLocaleString("en-US")} · transaction gas limit {LIQUIDITY_TX_GAS.toLocaleString("en-US")}.
        </p>
        <p className="mt-2">
          Original aggregate caps: {formatToken(TARGET_USDC_MAX, 6)} USDC and {formatToken(TARGET_USDFR_MAX, 18)} USDfr. Permit2 allowances expire after one hour; each signature can be submitted for 30 minutes.
        </p>
        <p className="mt-2">
          The failed transaction is never replayed. Every step reads current nonces and price, creates a fresh signature, simulates the exact calldata, and verifies the mined result.
        </p>
        <p className="mt-2">
          Pilot cap: {formatToken(PILOT_USDC_CAP, 6)} USDC. Full target liquidity: {TARGET_TOTAL_LIQUIDITY.toString()}.
        </p>
      </div>
    </div>
  );
}
