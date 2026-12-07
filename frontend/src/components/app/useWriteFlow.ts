"use client";

/**
 * The single write-path state machine (CLAUDE.md §2.2/3.3): every on-chain write in
 * the app goes simulate → sign → wait-for-receipt through this hook, so no write can
 * skip simulation, and every failure surfaces a decoded, human-readable revert.
 */

import {useCallback, useEffect, useRef, useState} from "react";
import {
  useAccount,
  useConfig,
  usePublicClient,
  useWalletClient,
  useWriteContract,
} from "wagmi";
import {getConnection} from "wagmi/actions";
import {useQueryClient} from "@tanstack/react-query";
import {createPublicClient, custom, type Abi, type Address, type Hex, type WaitForTransactionReceiptParameters} from "viem";
import {IS_LOCAL_FORK} from "@/config/contracts";
import {decodeWriteError, type DecodedError} from "@/lib/errors";
import {probeRpcAlignment, type RpcRequest} from "@/lib/rpcAlignment";
import {ReceiptStatusUnknownError, waitForReceiptRobustly} from "@/lib/receiptWait";
import {EXPECTED_CHAIN} from "@/lib/wagmi";

const RECEIPT_TIMEOUT_MS = 90_000;
/** Show the delayed hint + Stop checking control after 30s so a dropped tx never traps the user for 90s. */
const PENDING_DELAYED_HINT_MS = 30_000;
/** A submitted buy is never forgotten automatically, but its receipt poll is bounded. */
const MAX_BUY_RECEIPT_WAIT_MS = 30 * 60_000;

/**
 * Extra gas added to the estimate on every write.
 *
 * WHY THIS IS NOT OPTIONAL. `PointsHookGas` enforces an ABSOLUTE floor: the hook reverts unless
 * `gasleft()` is at least 500,000 when it is entered, and the hook runs inside every USDfr and
 * sUSDfr balance change. So a transaction's required gas LIMIT is
 * `(gas burned before the hook) + 500,000 + (hook cost)`, which is far above what it actually
 * consumes and, crucially, moves with the state: whether the points slots are cold or warm shifts
 * the pre-hook term, and the floor turns that shift into a revert rather than a cheaper receipt.
 *
 * `simulateContract` returns no `gas`, so without this the wallet estimates at submission time and
 * the transaction carries a limit that is exact for the state it was measured in and has zero
 * margin for the state it actually executes in.
 *
 * MEASURED, on the pinned fork of the 14 August Sepolia deployment (block 11,489,500), staking
 * 50 USDfr through this very hook:
 *   - the wallet sized the transaction at   985,116 gas  -> REVERTED, burning 505,611
 *   - the true minimum viable limit was   1,021,000 gas  -> succeeded, consuming 607,123
 * A 3.5% drift between estimate and execution was enough to fail a user's deposit and charge them
 * for it. Consumption (607k) is 68% below the limit the floor demands (1,021k), so no
 * consumption-derived estimate is safe on its own.
 *
 * 300,000 is ~8x the drift measured above and stays below the 500,000 floor itself, so it cannot
 * mask a transaction that is genuinely short. Unused gas is refunded; this raises the limit, not
 * the fee paid.
 */
const POINTS_HOOK_GAS_HEADROOM = 300_000n;
/** HV-09: latest-block RPC estimates can reuse a primed relief cache. The audited cold
 *  rebuild needs at least 2.15M additional limit. Unused gas is refunded. Approval does
 *  not convert vault assets or rebuild relief pricing and retains its existing margin. */
const RELIEF_REBUILD_GAS_HEADROOM = 2_150_000n;

export type WriteStatus =
  | {phase: "idle"}
  | {phase: "simulating"}
  | {phase: "signing"}
  | {phase: "pending"; hash: `0x${string}`; delayed?: boolean; stopped?: boolean}
  | {phase: "success"; hash: `0x${string}`}
  /** Sent, but its receipt could not be read: possibly mined, never shown as failed. */
  | {phase: "unknown"; hash: `0x${string}`}
  | {phase: "error"; message: string; errorName: string | null};

export function useWriteFlow() {
  const [status, setStatus] = useState<WriteStatus>({phase: "idle"});
  const publicClient = usePublicClient();
  const {data: walletClient} = useWalletClient();
  const {address} = useAccount();
  const {writeContractAsync} = useWriteContract();
  const queryClient = useQueryClient();
  const config = useConfig();
  const flowGeneration = useRef(0);
  const finalizingGenRef = useRef(0);
  const delayedHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearDelayedHint = useCallback(() => {
    if (delayedHintTimerRef.current !== null) {
      clearTimeout(delayedHintTimerRef.current);
      delayedHintTimerRef.current = null;
    }
  }, []);
  const statusRef = useRef<WriteStatus>(status);
  useEffect(() => {
    statusRef.current = status;
  }, [status]);
  const updateStatus = useCallback((next: WriteStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  // A status belongs to the account that produced it, clear it on switch
  // (derived-state reset during render, per React's adjust-state-on-prop-change
  // pattern; an effect would lag one paint and trip set-state-in-effect).
  const [statusOwner, setStatusOwner] = useState(address);
  if (statusOwner !== address) {
    setStatusOwner(address);
    setStatus({phase: "idle"});
  }
  useEffect(() => {
    // Invalidate every async continuation from the prior wallet session. The
    // render-time owner reset above keeps stale status out of the new account's UI;
    // this generation gate also suppresses its eventual callback/onSuccess.
    clearDelayedHint();
    statusRef.current = {phase: "idle"};
    flowGeneration.current += 1;
  }, [address, clearDelayedHint]);
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      clearDelayedHint();
    };
  }, [clearDelayedHint]);
  useEffect(() => () => {
    // An unmounted card must not keep launching receipt polls or report into a later mount.
    flowGeneration.current += 1;
  }, []);

  const run = useCallback(
    async (params: {
      address: Address;
      abi: Abi;
      functionName: string;
      args: readonly unknown[];
      /** Invoked immediately after the wallet broadcasts the tx hash (before receipt confirmation). */
      onSubmitted?: (hash: Hex) => void;
      onSuccess?: () => void;
      /** Revert copy for a call whose errors the protocol copy does not cover. The Uniswap buy
       *  route passes one: its reverts arrive wrapped by the router, Permit2 or the PoolManager. */
      decodeError?: (err: unknown) => DecodedError;
      /** A buy that was broadcast must never become buyable again merely because receipt
       *  polling timed out or the read RPC failed. Keep its hash pending and retry. */
      keepPendingUntilReceipt?: boolean;
      /** Last synchronous guard after all RPC work, immediately before wallet handoff. */
      assertBeforeWallet?: () => void;
      /** Native value for a payable call; simulated, estimated and sent unchanged. */
      value?: bigint;
      /** A gas limit floor for calls whose contract demands gas in hand (RedeemComposer's market entry). */
      minimumGas?: bigint;
      /** Omit the HV-09 +2.15M cold relief-cache rebuild headroom for calls that provably never
       *  touch vault relief pricing (e.g. Morpho supply/withdraw/repay/supplyCollateral, Uniswap v4 swap). */
      skipReliefGasHeadroom?: boolean;
    }) => {
      if (unmountedRef.current) return;
      clearDelayedHint();
      if (!address) {
        updateStatus({
          phase: "error",
          message: "Connect a wallet before submitting a transaction.",
          errorName: "WalletNotConnected",
        });
        return;
      }
      if (!walletClient) {
        updateStatus({
          phase: "error",
          message: "Your wallet connection is still initializing. Please retry.",
          errorName: "WalletInitializing",
        });
        return;
      }
      if (!publicClient) {
        updateStatus({
          phase: "error",
          message: "The configured chain connection is unavailable. Please retry.",
          errorName: "RpcUnavailable",
        });
        return;
      }
      const owner = address;
      const generation = ++flowGeneration.current;
      const isCurrentFlow = () =>
        flowGeneration.current === generation &&
        getConnection(config).address?.toLowerCase() === owner.toLowerCase();
      const setCurrentStatus = (next: WriteStatus) => {
        if (isCurrentFlow()) updateStatus(next);
      };
      let activeHash: `0x${string}` | undefined;
      try {
        setCurrentStatus({phase: "simulating"});
        const beforeSimulation = await probeRpcAlignment(
          publicClient.request as RpcRequest,
          walletClient.transport.request as RpcRequest,
          {
            expectedChainId: EXPECTED_CHAIN.id,
            requireExactTip: IS_LOCAL_FORK,
          },
        );
        if (!beforeSimulation.aligned) {
          throw new Error(`RPC mismatch: ${beforeSimulation.message}`);
        }
        if (!isCurrentFlow()) return;
        // Independent local nodes never propagate transactions to one another. In
        // local-fork mode the wallet provider is therefore authoritative for the
        // simulation and receipt as well as submission. The configured public RPC
        // remains available for disconnected/server reads only.
        const executionClient = IS_LOCAL_FORK
          ? createPublicClient({
              chain: EXPECTED_CHAIN,
              transport: custom(walletClient),
            })
          : publicClient;
        const {request} = await executionClient.simulateContract({
          account: address,
          address: params.address,
          abi: params.abi,
          functionName: params.functionName,
          args: params.args as unknown[],
          ...(params.value !== undefined ? {value: params.value} : {}),
        });
        if (!isCurrentFlow()) return;
        // Size the transaction ourselves rather than letting the wallet estimate with no margin.
        // See POINTS_HOOK_GAS_HEADROOM and RELIEF_REBUILD_GAS_HEADROOM (HV-09).
        const estimatedGas = await executionClient.estimateContractGas({
          account: address,
          address: params.address,
          abi: params.abi,
          functionName: params.functionName,
          args: params.args as unknown[],
          ...(params.value !== undefined ? {value: params.value} : {}),
        });
        const sizedGas =
          estimatedGas +
          POINTS_HOOK_GAS_HEADROOM +
          (params.functionName === "approve" || params.skipReliefGasHeadroom ? 0n : RELIEF_REBUILD_GAS_HEADROOM);
        if (!isCurrentFlow()) return;
        params.assertBeforeWallet?.();
        setCurrentStatus({phase: "signing"});
        // chainId makes wagmi assert the wallet is on the build-selected chain at submission time
        // (ChainMismatchError instead of a real tx on the wrong chain). Without it,
        // simulation can run against one network while the tx goes to another.
        const hash = await writeContractAsync({
          ...request,
          gas: params.minimumGas !== undefined && params.minimumGas > sizedGas ? params.minimumGas : sizedGas,
          chainId: EXPECTED_CHAIN.id,
        });
        params.onSubmitted?.(hash);
        setCurrentStatus({phase: "pending", hash});
        type CanonicalReplacementReason = "cancelled" | "replaced" | "repriced";
        const parseReplacementReason = (reason: unknown): CanonicalReplacementReason | undefined =>
          reason === "cancelled" || reason === "replaced" || reason === "repriced"
            ? reason
            : undefined;
        const isHexHash = (value: unknown): value is `0x${string}` =>
          typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value);
        // CRV-FC7-09: Only clear the shared delayed-hint timer when this flow still owns it;
        // a superseded flow settling late must never cancel a newer flow's 30s delayed-hint timer.
        const clearCurrentDelayedHint = () => {
          if (isCurrentFlow()) clearDelayedHint();
        };
        // CRV-FC7-04 / CRV-FC8-02: Persist canonical replacement metadata and active hash across
        // retries; any sticky `"cancelled"` or `"replaced"` reason is NEVER downgraded to
        // `"repriced"` if the replacement tx itself is later sped up.
        const mergeReplacementReason = (
          prev: CanonicalReplacementReason | undefined,
          next: CanonicalReplacementReason,
        ): CanonicalReplacementReason => (prev && prev !== "repriced" ? prev : next);
        activeHash = hash;
        let knownReplacement: {reason: CanonicalReplacementReason; hash: `0x${string}`} | undefined;
        let stickyInvalidReplacement = false;
        const receiptStartedAt = Date.now();
        let waitFailures = 0;
        let receipt;
        let minedHash: `0x${string}` = hash;
        if (params.keepPendingUntilReceipt && isCurrentFlow()) {
          delayedHintTimerRef.current = setTimeout(() => {
            delayedHintTimerRef.current = null;
            if (
              isCurrentFlow() &&
              statusRef.current.phase === "pending" &&
              !statusRef.current.delayed &&
              !statusRef.current.stopped
            ) {
              setCurrentStatus({phase: "pending", hash: activeHash ?? hash, delayed: true});
            }
          }, PENDING_DELAYED_HINT_MS);
        }
        for (;;) {
          if (!isCurrentFlow()) {
            return;
          }
          let attemptReplaced = false;
          let attemptInvalidReplacement = false;
          let attemptReason: CanonicalReplacementReason | undefined;
          let attemptHash: `0x${string}` | undefined;
          try {
            const waitArgs: WaitForTransactionReceiptParameters = {
              hash: activeHash,
              timeout: RECEIPT_TIMEOUT_MS,
              onReplaced: (info) => {
                attemptReplaced = true;
                const parsedReason = parseReplacementReason(info?.reason);
                const parsedHash = isHexHash(info?.transaction?.hash) ? info.transaction.hash : undefined;
                // CRV-FC9-01 / CRV-FC9-07: Merge sticky replacement reasons inside onReplaced
                // itself (across waitForReceiptRobustly internal restarts AND across Buy retry
                // iterations), preserve sticky `"cancelled"`/`"replaced"` even when `parsedHash` is
                // missing, mark malformed payloads stickily so later callbacks or retry iterations
                // can never confirm success, and preserve any prior valid `attemptHash` across
                // malformed follow-ups without advancing to an untrusted follow-up hash once tainted.
                if (parsedReason === "cancelled" || parsedReason === "replaced") {
                  attemptReason = mergeReplacementReason(attemptReason, parsedReason);
                  knownReplacement = {
                    reason: mergeReplacementReason(knownReplacement?.reason, parsedReason),
                    hash: knownReplacement?.hash ?? activeHash ?? hash,
                  };
                }
                if (parsedReason === undefined || parsedHash === undefined) {
                  attemptInvalidReplacement = true;
                  stickyInvalidReplacement = true;
                  return;
                }
                if (stickyInvalidReplacement) {
                  return;
                }
                attemptReason = mergeReplacementReason(attemptReason, parsedReason);
                attemptHash = parsedHash;
              },
            };
            // A Buy already keeps checking through any wait error (below). Every other write restarts
            // after a failed block or receipt read instead of reporting a failure: a block over the
            // RPC proxy's size budget, or any transient RPC error, is not evidence that the
            // transaction failed (see receiptWait.ts).
            receipt = params.keepPendingUntilReceipt
              ? await executionClient.waitForTransactionReceipt(waitArgs)
              : await waitForReceiptRobustly(executionClient, waitArgs);
            // CRV-FC5-07 / CRV-FC6-01 / CRV-FC7-04 / CRV-FC7-08 / CRV-FC8-02 / CRV-FC9-01 /
            // CRV-FC9-07: Persist canonical replacement `(reason, hash)` observed BEFORE any
            // malformed event so retries and non-Buy `unknown` statuses surface the latest valid
            // active hash rather than dead original `H1`, and fail closed on any sticky malformed
            // replacement payload or non-canonical receipt across all retry iterations.
            const rawMinedHash = receipt?.transactionHash;
            const validRawMinedHash = isHexHash(rawMinedHash) ? rawMinedHash : undefined;
            if (attemptReason !== undefined && attemptHash !== undefined) {
              knownReplacement = {
                reason: mergeReplacementReason(knownReplacement?.reason, attemptReason),
                hash: attemptHash,
              };
              activeHash = attemptHash;
            }
            if (
              stickyInvalidReplacement ||
              attemptInvalidReplacement ||
              (attemptReplaced && (attemptReason === undefined || attemptHash === undefined))
            ) {
              if (params.keepPendingUntilReceipt) {
                throw new Error("Indeterminate replacement receipt.");
              }
              clearCurrentDelayedHint();
              setCurrentStatus({phase: "unknown", hash: activeHash});
              if (isCurrentFlow()) void queryClient.invalidateQueries();
              return;
            }
            const expectedHash = activeHash;
            const hashMatches =
              validRawMinedHash !== undefined &&
              validRawMinedHash.toLowerCase() === expectedHash.toLowerCase();
            const canonicalStatus = receipt?.status === "success" || receipt?.status === "reverted";
            if (!hashMatches || !canonicalStatus) {
              if (params.keepPendingUntilReceipt) {
                throw new Error("Indeterminate transaction receipt.");
              }
              clearCurrentDelayedHint();
              setCurrentStatus({phase: "unknown", hash: hashMatches ? validRawMinedHash : activeHash});
              if (isCurrentFlow()) void queryClient.invalidateQueries();
              return;
            }
            minedHash = validRawMinedHash;
            clearCurrentDelayedHint();
            break;
          } catch (waitError) {
            if (attemptReason !== undefined && attemptHash !== undefined) {
              knownReplacement = {
                reason: mergeReplacementReason(knownReplacement?.reason, attemptReason),
                hash: attemptHash,
              };
              activeHash = attemptHash;
            }
            if (!params.keepPendingUntilReceipt) {
              clearCurrentDelayedHint();
              throw waitError;
            }
            // Broadcast already succeeded. A missing receipt is not evidence that the transaction
            // failed; another Buy would be an independent purchase under a standing allowance.
            if (!isCurrentFlow()) {
              return;
            }
            if (Date.now() - receiptStartedAt >= MAX_BUY_RECEIPT_WAIT_MS) {
              clearCurrentDelayedHint();
              setCurrentStatus({phase: "pending", hash: activeHash, delayed: true, stopped: true});
              return;
            }
            clearCurrentDelayedHint();
            setCurrentStatus({phase: "pending", hash: activeHash, delayed: true});
            const backoffMs = Math.min(5_000 * 2 ** Math.min(waitFailures++, 4), 60_000);
            await new Promise<void>((resolve) => setTimeout(resolve, backoffMs));
          }
        }
        // Refresh every on-chain read (balances, allowances, queue state) BEFORE
        // reporting success, revert, or replacement, so buttons/labels never show a pre-write
        // state (CRV-FC8-10). Mark this generation finalizing so a late click on "Stop checking"
        // during query refresh cannot orphan an already-mined receipt.
        if (!isCurrentFlow()) return;
        finalizingGenRef.current = generation;
        await queryClient.invalidateQueries();
        if (!isCurrentFlow()) return;
        const finalReplacementReason = knownReplacement?.reason;
        if (finalReplacementReason === "cancelled" || finalReplacementReason === "replaced") {
          setCurrentStatus({
            phase: "error",
            message:
              finalReplacementReason === "cancelled"
                ? "Transaction cancelled in the wallet."
                : "Transaction replaced by a different wallet transaction; the requested action was not confirmed.",
            errorName:
              finalReplacementReason === "cancelled"
                ? "TransactionCancelled"
                : "TransactionReplaced",
          });
          return;
        }
        if (receipt.status === "reverted") {
          // A tx that simulated fine but reverted on-chain, report it, never mask it.
          setCurrentStatus({
            phase: "error",
            message: "Transaction reverted on-chain.",
            errorName: null,
          });
          return;
        }
        if (stickyInvalidReplacement || (finalReplacementReason !== undefined && finalReplacementReason !== "repriced")) {
          setCurrentStatus({phase: "unknown", hash: minedHash});
          return;
        }
        // A repriced/speed-up transaction is the same call at the same nonce. Report
        // the hash that actually mined; the superseded hash has no receipt.
        setCurrentStatus({phase: "success", hash: minedHash});
        if (isCurrentFlow()) params.onSuccess?.();
      } catch (err) {
        if (isCurrentFlow()) clearDelayedHint();
        if (err instanceof ReceiptStatusUnknownError) {
          // Sent and possibly mined: never "failed", which would invite a duplicate submission.
          // CRV-FC8-10: Surface the latest active replacement hash rather than dead original H1.
          setCurrentStatus({phase: "unknown", hash: activeHash ?? err.hash});
          if (isCurrentFlow()) void queryClient.invalidateQueries();
          return;
        }
        const decoded = (params.decodeError ?? decodeWriteError)(err);
        setCurrentStatus({
          phase: "error",
          message: decoded.message,
          errorName: decoded.errorName,
        });
        // A timed-out wait can still land on-chain later, refresh reads anyway.
        if (isCurrentFlow()) void queryClient.invalidateQueries();
      }
    },
    [publicClient, walletClient, address, writeContractAsync, queryClient, config, clearDelayedHint, updateStatus],
  );

  // AUDIT FIX (RC-05): `reset` must never orphan an in-flight write. Bumping the
  // generation while a transaction is simulating, awaiting signature, or already
  // submitted would leave that transaction unable to report its own outcome, every
  // continuation is gated on `isCurrentFlow()`, so an on-chain revert would be
  // swallowed and the card would sit at "idle" while the transaction is live.
  // Callers that switch context should also disable their control while `busy`.
  const reset = useCallback(() => {
    const phase = statusRef.current.phase;
    if (phase === "simulating" || phase === "signing" || phase === "pending") return;
    clearDelayedHint();
    flowGeneration.current += 1;
    updateStatus({phase: "idle"});
  }, [clearDelayedHint, updateStatus]);

  const stopWaiting = useCallback(() => {
    const current = statusRef.current;
    if (current.phase !== "pending" || !current.delayed || current.stopped) return;
    if (finalizingGenRef.current === flowGeneration.current) return;
    clearDelayedHint();
    flowGeneration.current += 1;
    updateStatus({phase: "pending", hash: current.hash, delayed: true, stopped: true});
  }, [clearDelayedHint, updateStatus]);

  /** Deliberate second step after `stopWaiting()` once the user has checked their wallet or
   *  block explorer (e.g. a dropped/unbroadcast tx). Transitions to `unknown` (preserving the
   *  hash and warning, never claiming failure) and refreshes balances so the form unlocks. */
  const unlockStopped = useCallback(() => {
    const current = statusRef.current;
    if (current.phase !== "pending" || !current.stopped) return;
    clearDelayedHint();
    flowGeneration.current += 1;
    updateStatus({phase: "unknown", hash: current.hash});
    void queryClient.invalidateQueries();
  }, [clearDelayedHint, queryClient, updateStatus]);

  const busy =
    status.phase === "simulating" || status.phase === "signing" || status.phase === "pending";

  return {status, run, reset, stopWaiting, unlockStopped, busy};
}
