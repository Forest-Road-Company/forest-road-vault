"use client";

import dynamic from "next/dynamic";
import {Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode} from "react";
import {zeroAddress, type Address} from "viem";
import {useAccount, useBlockNumber, usePublicClient, useReadContracts} from "wagmi";
import {
  CONTRACTS,
  PROTOCOL_DEPLOYMENT_BLOCK,
  SUPPORTS_VAULT_FEE_ACCOUNTING,
} from "@/config/contracts";
import {EXPECTED_CHAIN} from "@/lib/chain";
import {
  ERC20_ABI,
  SHARE_DECIMALS,
  VAULT_ABI,
  VAULT_HISTORY_ABI,
} from "@/lib/abi";
import {fmtAmount} from "@/lib/format";
import {
  BROWSER_HISTORY_CONCURRENCY,
  DEFAULT_BLOCK_CHUNK,
  nextUnreadBlockRange,
  readBlockRangeChunked,
} from "@/lib/logs";
import {parseTransparencyHistoryResponse} from "@/lib/transparencyHistory";
import {
  applyShareBasisEvents,
  formatBps,
  INITIAL_SHARE_BASIS_STATE,
  walletDirectDepositBasis,
  type ShareBasisEvent,
  type ShareBasisState,
} from "@/lib/yield";
import {useBookEconomics} from "@/components/app/useBookEconomics";
import {ACCOUNT_POLL, PROTOCOL_POLL} from "@/lib/polling";
import {
  estimateAnnualYieldUsd,
  formatYieldPercent,
  resolveDisplayNetApyBps,
} from "@/lib/liveYield";
import {useLiveYield} from "@/components/site/useLiveYield";
import {
  baseBuyBuildEnabled,
  baseRedeemBuildEnabled,
  bscBuyBuildEnabled,
  bscRedeemBuildEnabled,
} from "@/lib/multichainFlags";

const BscPositionPanel = dynamic(
  () => import("@/components/app/BscPositionPanel").then((m) => m.BscPositionPanel),
  {ssr: false},
);
const BasePositionPanel = dynamic(
  () => import("@/components/app/BasePositionPanel").then((m) => m.BasePositionPanel),
  {ssr: false},
);

const NON_DEPOSITOR_ESTIMATE_PRESETS = [1_000, 10_000, 50_000, 100_000] as const;

type ProtocolHistoryState =
  | {phase: "loading"}
  | {
      phase: "ready";
      deliveredSeniorIncome: bigint;
      unissuedSeniorIncome: bigint;
      cumulativeAccruedSenior: bigint;
      observedSeconds: bigint;
    }
  | {phase: "error"};

type WalletHistoryCursor = {
  /** Confirmed state up to `finalizedBlock` (never re-scanned). */
  finalizedState: ShareBasisState;
  finalizedBlock: bigint | null;
  basisState: ShareBasisState;
  lastScannedBlock: bigint;
  /** Full chronological events when within the localStorage cap, for incremental reload resume. */
  events: ShareBasisEvent[] | null;
};

type WalletHistoryState =
  | {phase: "idle"}
  | {phase: "skipped_zero"}
  | {phase: "loading"}
  | {phase: "ready"; value: ShareBasisState; lastScannedBlock: bigint}
  | {phase: "error"};

const POLL = ACCOUNT_POLL;
/** Keep a 12-block unfinalized tail re-readable across polls so a 1-block tip reorg cannot
 *  permanently double-apply or drop a wallet's deposit/transfer in the lot-based basis tracker. */
const REORG_TAIL_BLOCKS = 12n;
/** Overlap window when resuming a persisted browser localStorage cursor across reloads. */
const PERSISTED_REORG_OVERLAP_BLOCKS = 64n;
const WALLET_HISTORY_SCHEMA_VERSION = 1;
const MAX_PERSISTED_EVENTS = 2_000;
const UNSIGNED_DEC_RE = /^(0|[1-9][0-9]*)$/;

type SerializedBasisEvent =
  | {
      kind: "deposit";
      blockNumber: string;
      logIndex: number;
      assets: string;
      shares: string;
      thirdPartyFunded?: boolean;
    }
  | {kind: "transfer_in"; blockNumber: string; logIndex: number; shares: string}
  | {kind: "transfer_out"; blockNumber: string; logIndex: number; shares: string};

type PersistedWalletHistoryPayload = {
  version: number;
  chainId: number;
  vaultAddress: string;
  walletAddress: string;
  cursor: string;
  events: SerializedBasisEvent[];
};

export function walletHistoryStorageKey(
  chainId: number,
  vaultAddress: Address,
  walletAddress: Address,
): string {
  return `frv:yield-history:v${WALLET_HISTORY_SCHEMA_VERSION}:${chainId}:${vaultAddress.toLowerCase()}:${walletAddress.toLowerCase()}`;
}

function parseUnsignedDec(value: unknown): bigint | null {
  if (typeof value !== "string" || !UNSIGNED_DEC_RE.test(value)) return null;
  return BigInt(value);
}

function serializeBasisEvent(event: ShareBasisEvent): SerializedBasisEvent {
  if (event.kind === "deposit") {
    return {
      kind: "deposit",
      blockNumber: event.blockNumber.toString(),
      logIndex: event.logIndex,
      assets: event.assets.toString(),
      shares: event.shares.toString(),
      ...(event.thirdPartyFunded ? {thirdPartyFunded: true} : {}),
    };
  }
  return {
    kind: event.kind,
    blockNumber: event.blockNumber.toString(),
    logIndex: event.logIndex,
    shares: event.shares.toString(),
  };
}

function parseBasisEvent(raw: unknown): ShareBasisEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const blockNumber = parseUnsignedDec(obj.blockNumber);
  const logIndex = obj.logIndex;
  const shares = parseUnsignedDec(obj.shares);
  if (
    blockNumber === null ||
    typeof logIndex !== "number" ||
    !Number.isSafeInteger(logIndex) ||
    logIndex < 0 ||
    shares === null
  ) {
    return null;
  }
  if (obj.kind === "deposit") {
    const assets = parseUnsignedDec(obj.assets);
    if (assets === null) return null;
    if (obj.thirdPartyFunded !== undefined && typeof obj.thirdPartyFunded !== "boolean") return null;
    return {
      kind: "deposit",
      blockNumber,
      logIndex,
      assets,
      shares,
      ...(obj.thirdPartyFunded ? {thirdPartyFunded: true} : {}),
    };
  }
  if (obj.kind === "transfer_in" || obj.kind === "transfer_out") {
    return {kind: obj.kind, blockNumber, logIndex, shares};
  }
  return null;
}

function loadPersistedWalletHistory(
  chainId: number,
  vaultAddress: Address,
  walletAddress: Address,
): {cursor: bigint; events: ShareBasisEvent[]} | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(
      walletHistoryStorageKey(chainId, vaultAddress, walletAddress),
    );
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      parsed.version !== WALLET_HISTORY_SCHEMA_VERSION ||
      parsed.chainId !== chainId ||
      typeof parsed.vaultAddress !== "string" ||
      parsed.vaultAddress.toLowerCase() !== vaultAddress.toLowerCase() ||
      typeof parsed.walletAddress !== "string" ||
      parsed.walletAddress.toLowerCase() !== walletAddress.toLowerCase() ||
      !Array.isArray(parsed.events) ||
      parsed.events.length > MAX_PERSISTED_EVENTS
    ) {
      return null;
    }
    const cursor = parseUnsignedDec(parsed.cursor);
    if (cursor === null) return null;
    const events: ShareBasisEvent[] = [];
    for (const item of parsed.events) {
      const ev = parseBasisEvent(item);
      if (!ev) return null;
      events.push(ev);
    }
    return {cursor, events};
  } catch {
    return null;
  }
}

function savePersistedWalletHistory(
  chainId: number,
  vaultAddress: Address,
  walletAddress: Address,
  cursor: bigint,
  events: readonly ShareBasisEvent[] | null,
): void {
  if (typeof window === "undefined" || !events || events.length > MAX_PERSISTED_EVENTS) return;
  try {
    const payload: PersistedWalletHistoryPayload = {
      version: WALLET_HISTORY_SCHEMA_VERSION,
      chainId,
      vaultAddress: vaultAddress.toLowerCase(),
      walletAddress: walletAddress.toLowerCase(),
      cursor: cursor.toString(),
      events: events.map(serializeBasisEvent),
    };
    window.localStorage.setItem(
      walletHistoryStorageKey(chainId, vaultAddress, walletAddress),
      JSON.stringify(payload),
    );
  } catch {
    // Safe in private browsing, disabled storage, or quota-exceeded environments.
  }
}

export function YieldPositionPanel() {
  const {address} = useAccount();
  const publicClient = usePublicClient();
  const {data: blockNumber} = useBlockNumber({query: {...POLL, enabled: Boolean(address)}});
  const [protocolHistory, setProtocolHistory] = useState<ProtocolHistoryState>({phase: "loading"});
  const [walletHistory, setWalletHistory] = useState<WalletHistoryState>({phase: "idle"});
  const [manualZeroScanWallet, setManualZeroScanWallet] = useState<string | null>(null);
  const historyCursor = useRef<WalletHistoryCursor | null>(null);
  const historyGeneration = useRef(0);
  const pendingHistoryBlock = useRef<bigint | null>(null);
  const incrementalHistoryInFlight = useRef(false);
  const historyScanEligible = useRef(false);
  const deploymentTimestampCache = useRef<bigint | null>(null);
  const protocolHistoryBlockRef = useRef<bigint | undefined>(undefined);
  const loadProtocolHistoryRef = useRef<(() => void) | null>(null);
  const {
    projectedSeniorIncome,
    protocolFeeBps,
    capped: bookCapped,
    hasError: bookHasError,
  } = useBookEconomics(undefined, Boolean(address));
  const vault = CONTRACTS.sUSDfr;
  const historyChainId = EXPECTED_CHAIN.id;

  const liveYield = useLiveYield();
  const [estimateDepositUsd, setEstimateDepositUsd] = useState<number>(10_000);
  const vaultSummaryContracts = useMemo(
    () => [
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "totalAssets" as const},
      {address: CONTRACTS.sUSDfr!, abi: ERC20_ABI, functionName: "totalSupply" as const},
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "unvestedYield" as const},
      // AUDIT R15-03. The WINDOW, not the stream balance, `unvestedYield()` is zero for
      // three distinct reasons and cannot state whether streaming is configured.
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "yieldVestingPeriod" as const},
      ...(address
        ? [
            {
              address: CONTRACTS.sUSDfr!,
              abi: ERC20_ABI,
              functionName: "balanceOf" as const,
              args: [address] as const,
            },
          ]
        : []),
    ],
    [address],
  );
  const {
    data: rawSummaryData,
    error: summaryError,
    failureReason: summaryFailureReason,
  } = useReadContracts({
    query: address ? POLL : PROTOCOL_POLL,
    contracts: vaultSummaryContracts,
  });
  const summaryFailed = Boolean(summaryFailureReason ?? summaryError);
  const data = summaryFailed ? undefined : rawSummaryData;
  const summaryProjectionFailed =
    summaryFailed ||
    Boolean(data && (data[1]?.status === "failure" || (address && data[4]?.status === "failure")));

  const {data: feeData} = useReadContracts({
    query: {enabled: SUPPORTS_VAULT_FEE_ACCOUNTING && Boolean(address), ...POLL},
    contracts: [
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "performanceFeeBps"},
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "managementFeeBps"},
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "maxManagementFeeBps"},
      {address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "maxPerformanceFeeBps"},
    ],
  });

  const outstandingAssets = data?.[0]?.result as bigint | undefined;
  const outstandingShares = data?.[1]?.result as bigint | undefined;
  const unvestedIncome = data?.[2]?.result as bigint | undefined;
  const positionShares = address ? (data?.[4]?.result as bigint | undefined) : undefined;
  const yieldVestingPeriod = data?.[3]?.result as bigint | undefined;
  const performanceFeeBps = address ? (feeData?.[0]?.result as number | undefined) : undefined;
  const managementFeeBps = address ? (feeData?.[1]?.result as number | undefined) : undefined;
  const maxManagementFeeBps = address ? (feeData?.[2]?.result as number | undefined) : undefined;
  const maxPerformanceFeeBps = address ? (feeData?.[3]?.result as number | undefined) : undefined;

  const {data: positionAssets} = useReadContracts({
    query: {enabled: Boolean(address) && positionShares !== undefined && positionShares > 0n, ...POLL},
    contracts: [
      {
        address: CONTRACTS.sUSDfr!,
        abi: VAULT_ABI,
        functionName: "previewRedeem",
        args: [positionShares ?? 0n],
      },
    ],
  });
  const walletExitAssets =
    !address
      ? undefined
      : positionShares === 0n
        ? 0n
        : (positionAssets?.[0]?.result as bigint | undefined);

  // Protocol-wide cumulative senior income comes from the CDN/server-cached
  // `/api/transparency/history` route instead of scanning deployment-to-tip WaterfallEngine
  // logs in every visitor's browser. Starts immediately on mount (no `blockNumber` waterfall),
  // uses a bounded request timeout so stalled requests never wedge refreshes, retries after 30s
  // on transient errors, and runs on PROTOCOL_POLL (300s) when idle (plus connected block updates).
  useEffect(() => {
    const HISTORY_FETCH_TIMEOUT_MS = 30_000;
    const HISTORY_RETRY_DELAY_MS = 30_000;
    let disposed = false;
    let inFlight = false;
    let pendingRefresh = false;
    let lastFailed = false;
    let lastAttemptAt = 0;
    let activeController: AbortController | null = null;
    let nextTimer: ReturnType<typeof setTimeout> | null = null;

    const clearNextTimer = () => {
      if (nextTimer !== null) {
        clearTimeout(nextTimer);
        nextTimer = null;
      }
    };

    const scheduleAfter = (delayMs: number) => {
      clearNextTimer();
      if (disposed) return;
      nextTimer = setTimeout(() => {
        nextTimer = null;
        if (disposed) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        void loadProtocolHistory();
      }, delayMs);
    };

    async function loadProtocolHistory() {
      if (disposed || inFlight) return;
      clearNextTimer();
      inFlight = true;
      lastAttemptAt = Date.now();
      const controller = new AbortController();
      activeController = controller;
      let timedOut = false;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, HISTORY_FETCH_TIMEOUT_MS);
      try {
        const response = await fetch("/api/transparency/history", {
          headers: {accept: "application/json"},
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`history endpoint returned ${response.status}`);
        const parsed = parseTransparencyHistoryResponse(await response.json());
        if (disposed) return;
        let observedSeconds: bigint;
        if (
          parsed.deploymentTimestamp !== undefined &&
          parsed.asOfTimestamp !== undefined
        ) {
          deploymentTimestampCache.current = parsed.deploymentTimestamp;
          observedSeconds =
            parsed.asOfTimestamp > parsed.deploymentTimestamp
              ? parsed.asOfTimestamp - parsed.deploymentTimestamp
              : 0n;
        } else {
          if (controller.signal.aborted) throw new Error("history fetch timed out");
          if (!publicClient) throw new Error("public client unavailable for timestamp fallback");
          const client = publicClient;
          const [startTimestamp, endBlock] = await Promise.all([
            parsed.deploymentTimestamp !== undefined
              ? Promise.resolve(parsed.deploymentTimestamp)
              : deploymentTimestampCache.current !== null
                ? Promise.resolve(deploymentTimestampCache.current)
                : client.getBlock({blockNumber: PROTOCOL_DEPLOYMENT_BLOCK}).then((b) => {
                    deploymentTimestampCache.current = b.timestamp;
                    return b.timestamp;
                  }),
            parsed.asOfTimestamp !== undefined
              ? Promise.resolve({timestamp: parsed.asOfTimestamp})
              : client
                  .getBlock({blockNumber: parsed.asOfBlock})
                  .catch(() => client.getBlock({blockTag: "latest"})),
          ]);
          if (disposed) return;
          observedSeconds =
            endBlock.timestamp > startTimestamp ? endBlock.timestamp - startTimestamp : 0n;
        }
        lastFailed = false;
        setProtocolHistory({
          phase: "ready",
          deliveredSeniorIncome: parsed.seniorIncomeBreakdown.totalDelivered,
          unissuedSeniorIncome: parsed.seniorIncomeBreakdown.unissuedSenior,
          cumulativeAccruedSenior: parsed.seniorIncomeBreakdown.cumulativeAccruedSenior,
          observedSeconds,
        });
      } catch {
        if (disposed || (!timedOut && controller.signal.aborted)) return;
        lastFailed = true;
        setProtocolHistory((prev) => (prev.phase === "ready" ? prev : {phase: "error"}));
      } finally {
        clearTimeout(timeoutId);
        inFlight = false;
        if (activeController === controller) activeController = null;
        if (!disposed) {
          if (pendingRefresh) {
            pendingRefresh = false;
            void loadProtocolHistory();
          } else {
            scheduleAfter(lastFailed ? HISTORY_RETRY_DELAY_MS : PROTOCOL_POLL.refetchInterval);
          }
        }
      }
    }

    loadProtocolHistoryRef.current = () => {
      if (disposed) return;
      if (inFlight) {
        pendingRefresh = true;
        return;
      }
      void loadProtocolHistory();
    };
    void loadProtocolHistory();
    const onVisibilityChange = () => {
      if (disposed || typeof document === "undefined" || document.visibilityState !== "visible") return;
      const interval = lastFailed ? HISTORY_RETRY_DELAY_MS : PROTOCOL_POLL.refetchInterval;
      const elapsed = Date.now() - lastAttemptAt;
      if (elapsed < 0 || elapsed >= interval) {
        if (inFlight) {
          pendingRefresh = true;
        } else {
          void loadProtocolHistory();
        }
      } else if (!inFlight && nextTimer === null) {
        scheduleAfter(interval - elapsed);
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      disposed = true;
      loadProtocolHistoryRef.current = null;
      clearNextTimer();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      activeController?.abort();
    };
  }, [publicClient]);

  // When a connected wallet's block number advances from one known block to a newer block,
  // refresh `/api/transparency/history` (CDN-cached) without triggering a duplicate fetch when
  // `blockNumber` first hydrates from `undefined`.
  useEffect(() => {
    if (blockNumber === undefined) return;
    const prev = protocolHistoryBlockRef.current;
    protocolHistoryBlockRef.current = blockNumber;
    if (prev !== undefined && blockNumber !== prev) {
      loadProtocolHistoryRef.current?.();
    }
  }, [blockNumber]);

  const readWalletBasisEvents = useCallback(
    async (fromBlock: bigint, toBlock: bigint): Promise<ShareBasisEvent[]> => {
      if (!publicClient || !vault || !address) {
        throw new Error("Wallet history reader is unavailable.");
      }
      const vaultCommon = {
        address: vault,
        abi: VAULT_HISTORY_ABI,
      } as const;
      const [depositLogs, incomingLogs, outgoingLogs] = await Promise.all([
        readBlockRangeChunked(
          fromBlock,
          toBlock,
          (chunkFrom, chunkTo) =>
            publicClient.getContractEvents({
              ...vaultCommon,
              eventName: "Deposit",
              args: {owner: address},
              fromBlock: chunkFrom,
              toBlock: chunkTo,
            }),
          DEFAULT_BLOCK_CHUNK,
          BROWSER_HISTORY_CONCURRENCY,
        ),
        readBlockRangeChunked(
          fromBlock,
          toBlock,
          (chunkFrom, chunkTo) =>
            publicClient.getContractEvents({
              ...vaultCommon,
              eventName: "Transfer",
              args: {to: address},
              fromBlock: chunkFrom,
              toBlock: chunkTo,
            }),
          DEFAULT_BLOCK_CHUNK,
          BROWSER_HISTORY_CONCURRENCY,
        ),
        readBlockRangeChunked(
          fromBlock,
          toBlock,
          (chunkFrom, chunkTo) =>
            publicClient.getContractEvents({
              ...vaultCommon,
              eventName: "Transfer",
              args: {from: address},
              fromBlock: chunkFrom,
              toBlock: chunkTo,
            }),
          DEFAULT_BLOCK_CHUNK,
          BROWSER_HISTORY_CONCURRENCY,
        ),
      ]);

      const ownerLower = address.toLowerCase();
      const events: ShareBasisEvent[] = [];
      // Count minted shares paired with a Deposit in each transaction so unmatched zero-address
      // mints (e.g. fee shares minted directly without Deposit) are treated as external transfers.
      const depositMintCounts = new Map<string, number>();
      for (const log of depositLogs) {
        if (log.removed || log.blockNumber === null || log.logIndex === null) continue;
        const assets = log.args.assets ?? 0n;
        const shares = log.args.shares ?? 0n;
        const sender = (log.args.sender as Address | undefined)?.toLowerCase();
        // WEB-09 / D053 / L-02: separate third-party-funded deposits (sender !== owner) and fail
        // closed if `sender` is absent so unattributed assets are never counted as personal cost basis.
        const thirdPartyFunded = sender === undefined || sender !== ownerLower;
        events.push({
          kind: "deposit",
          blockNumber: log.blockNumber,
          logIndex: log.logIndex,
          assets,
          shares,
          thirdPartyFunded,
        });
        const key = `${log.transactionHash ?? ""}:${shares.toString()}`;
        depositMintCounts.set(key, (depositMintCounts.get(key) ?? 0) + 1);
      }

      const zeroLower = zeroAddress.toLowerCase();
      for (const log of incomingLogs) {
        if (log.removed || log.blockNumber === null || log.logIndex === null) continue;
        const from = (log.args.from as Address | undefined)?.toLowerCase();
        const to = (log.args.to as Address | undefined)?.toLowerCase();
        const shares = log.args.value ?? 0n;
        if (!from || from === to) continue; // ignore self-transfers
        if (from === zeroLower) {
          const key = `${log.transactionHash ?? ""}:${shares.toString()}`;
          const remaining = depositMintCounts.get(key) ?? 0;
          if (remaining > 0) {
            depositMintCounts.set(key, remaining - 1);
            continue;
          }
        }
        events.push({
          kind: "transfer_in",
          blockNumber: log.blockNumber,
          logIndex: log.logIndex,
          shares,
        });
      }

      for (const log of outgoingLogs) {
        if (log.removed || log.blockNumber === null || log.logIndex === null) continue;
        const to = (log.args.to as Address | undefined)?.toLowerCase();
        const shares = log.args.value ?? 0n;
        if (to === ownerLower) continue; // ignore self-transfers
        events.push({
          kind: "transfer_out",
          blockNumber: log.blockNumber,
          logIndex: log.logIndex,
          shares,
        });
      }

      return events;
    },
    [address, publicClient, vault],
  );

  const balanceKnown = positionShares !== undefined;
  const hasPositiveBalance = positionShares !== undefined && positionShares > 0n;
  const manualScanRequested = Boolean(address && manualZeroScanWallet === address.toLowerCase());

  const runInitialHistory = useCallback(
    async (generation: number) => {
      if (!address) {
        historyScanEligible.current = false;
        setWalletHistory({phase: "idle"});
        return;
      }
      if (!publicClient || !vault || !balanceKnown) {
        historyScanEligible.current = false;
        return;
      }
      const persisted = loadPersistedWalletHistory(historyChainId, vault, address);
      if (!hasPositiveBalance && persisted === null && !manualScanRequested) {
        historyScanEligible.current = false;
        setWalletHistory({phase: "skipped_zero"});
        return;
      }
      historyScanEligible.current = true;
      incrementalHistoryInFlight.current = true;
      setWalletHistory({phase: "loading"});
      try {
        const latestBlockNumber = await publicClient.getBlockNumber();
        if (latestBlockNumber < PROTOCOL_DEPLOYMENT_BLOCK) {
          if (generation === historyGeneration.current) {
            setWalletHistory({phase: "error"});
          }
          return;
        }

        let events: ShareBasisEvent[];
        if (
          persisted !== null &&
          persisted.cursor >= PROTOCOL_DEPLOYMENT_BLOCK &&
          persisted.cursor <= latestBlockNumber
        ) {
          const overlapStart =
            persisted.cursor > PROTOCOL_DEPLOYMENT_BLOCK + PERSISTED_REORG_OVERLAP_BLOCKS
              ? persisted.cursor - PERSISTED_REORG_OVERLAP_BLOCKS
              : PROTOCOL_DEPLOYMENT_BLOCK;
          const priorEvents = persisted.events.filter((e) => e.blockNumber < overlapStart);
          const freshEvents = await readWalletBasisEvents(overlapStart, latestBlockNumber);
          events = [...priorEvents, ...freshEvents];
        } else {
          events = await readWalletBasisEvents(PROTOCOL_DEPLOYMENT_BLOCK, latestBlockNumber);
        }
        if (generation !== historyGeneration.current) return;

        const safeCutoff =
          latestBlockNumber > PROTOCOL_DEPLOYMENT_BLOCK + REORG_TAIL_BLOCKS
            ? latestBlockNumber - REORG_TAIL_BLOCKS
            : null;
        const finalizedEvents =
          safeCutoff !== null ? events.filter((e) => e.blockNumber <= safeCutoff) : [];
        const tailEvents =
          safeCutoff !== null ? events.filter((e) => e.blockNumber > safeCutoff) : events;
        const finalizedState = applyShareBasisEvents(INITIAL_SHARE_BASIS_STATE, finalizedEvents);
        const basisState = applyShareBasisEvents(finalizedState, tailEvents);
        const retainedEvents = events.length <= MAX_PERSISTED_EVENTS ? events : null;
        const cursor: WalletHistoryCursor = {
          finalizedState,
          finalizedBlock: safeCutoff,
          basisState,
          lastScannedBlock: latestBlockNumber,
          events: retainedEvents,
        };
        historyCursor.current = cursor;
        savePersistedWalletHistory(historyChainId, vault, address, latestBlockNumber, retainedEvents);
        if (
          pendingHistoryBlock.current === null ||
          latestBlockNumber > pendingHistoryBlock.current
        ) {
          pendingHistoryBlock.current = latestBlockNumber;
        }
        setWalletHistory({phase: "ready", value: basisState, lastScannedBlock: latestBlockNumber});
      } catch {
        if (generation === historyGeneration.current) {
          setWalletHistory({phase: "error"});
        }
      } finally {
        if (generation === historyGeneration.current) {
          incrementalHistoryInFlight.current = false;
        }
      }
    },
    [
      address,
      balanceKnown,
      hasPositiveBalance,
      historyChainId,
      manualScanRequested,
      publicClient,
      readWalletBasisEvents,
      vault,
    ],
  );

  // The deployment-to-tip sweep runs only for a connected wallet when the wallet/client context
  // changes, resuming incrementally from localStorage when available and skipping zero-balance
  // wallets with no prior cursor unless the user explicitly clicks "Load past history".
  useEffect(() => {
    const generation = ++historyGeneration.current;
    historyCursor.current = null;
    pendingHistoryBlock.current = null;
    incrementalHistoryInFlight.current = false;
    historyScanEligible.current = false;

    void runInitialHistory(generation);
    return () => {
      if (generation === historyGeneration.current) {
        historyGeneration.current += 1;
      }
    };
  }, [address, publicClient, runInitialHistory, vault]);

  useEffect(() => {
    if (!publicClient || !vault || !address || blockNumber === undefined) return;
    if (
      pendingHistoryBlock.current === null ||
      blockNumber > pendingHistoryBlock.current
    ) {
      pendingHistoryBlock.current = blockNumber;
    }
    if (incrementalHistoryInFlight.current) return;

    const generation = historyGeneration.current;
    if (!historyCursor.current) {
      // Retry initial load after a transient failure on mount when scanning is eligible.
      if (historyScanEligible.current) {
        void runInitialHistory(generation);
      }
      return;
    }

    incrementalHistoryInFlight.current = true;

    async function advanceHistory() {
      try {
        while (generation === historyGeneration.current) {
          const cursor = historyCursor.current;
          const latestBlock = pendingHistoryBlock.current;
          if (!cursor || latestBlock === null) return;
          const range = nextUnreadBlockRange(cursor.lastScannedBlock, latestBlock);
          if (!range) return;
          const tailFrom =
            cursor.finalizedBlock !== null ? cursor.finalizedBlock + 1n : PROTOCOL_DEPLOYMENT_BLOCK;
          const events = await readWalletBasisEvents(tailFrom, range.toBlock);
          if (
            generation !== historyGeneration.current ||
            historyCursor.current !== cursor
          ) {
            return;
          }

          const safeCutoff =
            range.toBlock > PROTOCOL_DEPLOYMENT_BLOCK + REORG_TAIL_BLOCKS
              ? range.toBlock - REORG_TAIL_BLOCKS
              : cursor.finalizedBlock;
          const nextFinalizedBlock =
            safeCutoff !== null &&
            (cursor.finalizedBlock === null || safeCutoff > cursor.finalizedBlock)
              ? safeCutoff
              : cursor.finalizedBlock;
          const newlyFinalized =
            nextFinalizedBlock !== null
              ? events.filter((e) => e.blockNumber <= nextFinalizedBlock)
              : [];
          const tailEvents =
            nextFinalizedBlock !== null
              ? events.filter((e) => e.blockNumber > nextFinalizedBlock)
              : events;
          const nextFinalizedState = applyShareBasisEvents(cursor.finalizedState, newlyFinalized);
          const nextState = applyShareBasisEvents(nextFinalizedState, tailEvents);
          let nextEvents: ShareBasisEvent[] | null = null;
          if (cursor.events !== null) {
            const combined = [
              ...cursor.events.filter((e) => e.blockNumber < tailFrom),
              ...events,
            ];
            nextEvents = combined.length <= MAX_PERSISTED_EVENTS ? combined : null;
          }
          const next: WalletHistoryCursor = {
            finalizedState: nextFinalizedState,
            finalizedBlock: nextFinalizedBlock,
            basisState: nextState,
            lastScannedBlock: range.toBlock,
            events: nextEvents,
          };
          historyCursor.current = next;
          savePersistedWalletHistory(historyChainId, vault!, address!, range.toBlock, nextEvents);
          setWalletHistory({phase: "ready", value: nextState, lastScannedBlock: range.toBlock});
        }
      } catch {
        // Keep last-good wallet basis state across transient incremental poll failures.
      } finally {
        if (generation === historyGeneration.current) {
          incrementalHistoryInFlight.current = false;
        }
      }
    }

    void advanceHistory();
  }, [address, blockNumber, historyChainId, publicClient, readWalletBasisEvents, runInitialHistory, vault]);

  const metrics = useMemo(() => {
    const basis =
      walletHistory.phase !== "ready" || positionShares === undefined
        ? null
        : walletDirectDepositBasis(walletHistory.value, positionShares);
    return {
      basis,
      positionPnl:
        basis !== null && walletExitAssets !== undefined ? walletExitAssets - basis : null,
      projectedPositionIncome:
        address !== undefined &&
        projectedSeniorIncome !== null &&
        positionShares !== undefined &&
        outstandingShares !== undefined &&
        outstandingShares > 0n
          ? (projectedSeniorIncome * positionShares) / outstandingShares
          : null,
      projectedYieldBps:
        projectedSeniorIncome !== null &&
        outstandingAssets !== undefined &&
        outstandingAssets > 0n
          ? (projectedSeniorIncome * 10_000n) / outstandingAssets
          : null,
    };
  }, [
    address,
    outstandingAssets,
    outstandingShares,
    positionShares,
    projectedSeniorIncome,
    walletExitAssets,
    walletHistory,
  ]);

  const observedDays =
    protocolHistory.phase === "ready"
      ? Number(protocolHistory.observedSeconds) / 86_400
      : null;

  // Prefer live on-chain reads when present; fall back to CDN-cached `/api/yield` so non-depositors
  // immediately see expected yield before connecting a wallet or while wagmi multicalls hydrate.
  // WEB-01 / W1: when vault fee accounting is supported and either fee read is undefined, fail
  // closed to verified `/api/yield` net APY or `null` ("–") — NEVER display gross yield as net.
  const onChainGrossApyBps =
    metrics.projectedYieldBps !== null ? Number(metrics.projectedYieldBps) : null;
  const fallbackYield = liveYield.phase === "ready" ? liveYield.data : null;
  const displayGrossApyBps = onChainGrossApyBps ?? fallbackYield?.grossSeniorApyBps ?? null;
  const displayNetApyBps = resolveDisplayNetApyBps({
    onChainGrossApyBps: metrics.projectedYieldBps,
    managementFeeBps,
    performanceFeeBps,
    feeAccountingSupported: SUPPORTS_VAULT_FEE_ACCOUNTING,
    fallbackNetApyBps: fallbackYield?.netApyBps,
  });
  const estimatedAnnualUsdfr = estimateAnnualYieldUsd(estimateDepositUsd, displayNetApyBps);

  return (
    <section className="yield-position-instrument mt-8 overflow-hidden rounded-card bg-navy-deepest text-on-navy shadow-[0_24px_55px_-28px_rgba(15,26,46,0.7)]" data-viewport-replay="" data-viewport-reveal="">
      <div className="grid gap-px bg-white/10 lg:grid-cols-[1.05fr_1fr]">
        <div className="yield-position-card yield-position-card--income bg-navy-deepest p-7 sm:p-8">
          {/* The panel's heading, and the h2 that keeps /app from stepping
              h1 -> h3 at the first write card. Styling is unchanged. */}
          <h2 className="text-[12px] font-semibold uppercase tracking-[0.18em] text-on-navy/65">
            {metrics.projectedPositionIncome !== null
              ? "Projected position income"
              : "Current expected yield (sUSDfr)"}
          </h2>
          {/* A bare em dash at display scale reads as a redaction bar, not as
              an absent value. When there is no figure yet, the slot says why
              in words instead of standing there as a mark. */}
          {metrics.projectedPositionIncome !== null ? (
            <div className="mt-3 flex flex-wrap items-end gap-x-4 gap-y-2">
              <p
                data-figure
                className="display min-w-0 [overflow-wrap:anywhere] text-[clamp(2rem,4vw,3.375rem)] leading-none text-on-navy"
              >
                {fmtAmount(metrics.projectedPositionIncome, 18, 4)}
              </p>
              <p className="pb-1 text-[11px] font-semibold tracking-[0.03em] text-on-navy/70">
                USDfr / year
              </p>
            </div>
          ) : (
            <div className="mt-3 space-y-3">
              {displayNetApyBps !== null ? (
                <div className="flex flex-wrap items-end gap-x-4 gap-y-1.5">
                  <p
                    data-figure
                    className="display min-w-0 [overflow-wrap:anywhere] text-[clamp(2rem,4vw,3.375rem)] leading-none text-on-navy"
                  >
                    {formatYieldPercent(displayNetApyBps)}
                  </p>
                  <p className="pb-1 text-[11px] font-semibold tracking-[0.03em] text-on-navy/75">
                    indicative net APY · variable, not guaranteed
                  </p>
                </div>
              ) : null}
              <p className="max-w-md text-[14px] leading-relaxed text-on-navy/70">
                {!address
                  ? "Connect a wallet holding sUSDfr to see your projected share of the book's annual interest, in USDfr per year."
                  : positionShares === 0n
                    ? "Hold sUSDfr in this wallet to see your projected share of the book's annual interest, in USDfr per year."
                    : bookCapped === true
                      ? "The live credit book exceeds the browser projection limit for per-wallet annual interest."
                      : bookHasError === true || summaryProjectionFailed
                        ? "Live credit-book projection is temporarily unavailable; refresh to retry."
                        : "Reading the live credit book to calculate your projected share of annual interest, in USDfr per year."}
              </p>
            </div>
          )}
          <p className="mt-4 max-w-xl text-[13px] leading-relaxed text-on-navy/65">
            Nominal coupon projection: your pro-rata share of the current performing
            book&apos;s contractual annual interest on live contractual principal
            (uncompounded nominal rate; 365-day annual basis; after the Waterfall
            interest fee and before the global-HWM performance fee and 365-day
            management fee). It changes with your position, repayments, delinquencies,
            defaults, recoveries, and the composition of the book; it is indicative,
            not guaranteed.
          </p>
          {observedDays !== null && observedDays < 30 ? (
            <p className="mt-3 text-[13px] leading-relaxed text-warn">
              Short history: only {observedDays < 1 ? "<1" : Math.floor(observedDays)} day
              {observedDays >= 2 ? "s" : ""} observed, so historical income covers only a
              limited window.
            </p>
          ) : null}

          <div className="mt-7 grid gap-4 sm:grid-cols-3">
            <DarkMetric
              label="Historical senior income (delivered)"
              value={
                protocolHistory.phase === "ready"
                  ? `${fmtAmount(protocolHistory.deliveredSeniorIncome, 18, 4)} USDfr`
                  : "–"
              }
              note={
                protocolHistory.phase === "ready" && protocolHistory.unissuedSeniorIncome > 0n
                  ? `+ ${fmtAmount(protocolHistory.unissuedSeniorIncome, 18, 4)} USDfr unissued accrual in NAV (${fmtAmount(protocolHistory.cumulativeAccruedSenior, 18, 4)} total accrued; after interest fee, before vault fees)`
                  : "delivered to sUSDfr; after interest fee, before vault fees"
              }
            />
            <DarkMetric
              label="History observed"
              value={
                observedDays !== null
                  ? `${observedDays < 1 ? "<1" : Math.floor(observedDays)} day${observedDays >= 2 ? "s" : ""}`
                  : "–"
              }
              note="income measurement window"
            />
            {/* AUDIT R15-03. Decide on the WINDOW, not the stream balance: `unvestedYield()`
                returns zero when no window is set, when no stream is live, AND when a stream
                has run to completion, so it cannot state whether streaming is configured.
                ADR-0023 streaming is off at launch (zero window). */}
            {yieldVestingPeriod === undefined ? (
              <DarkMetric label="Yield recognition" value="–" note="reading vesting window" />
            ) : yieldVestingPeriod === 0n ? (
              <DarkMetric label="Yield recognition" value="Immediate" note="no vesting window set" />
            ) : (
              <DarkMetric
                label="Vesting now"
                value={
                  unvestedIncome !== undefined ? `${fmtAmount(unvestedIncome, 18, 4)} USDfr` : "–"
                }
                note="realized, not yet in NAV"
              />
            )}
          </div>
        </div>

        <div className="yield-position-card yield-position-card--wallet bg-navy-deep p-7 sm:p-8">
          <h2 className="text-[12.5px] font-semibold tracking-[0.035em] text-on-navy/65">
            Your sUSDfr position
          </h2>
          {address ? (
            <>
              <div className="mt-5 grid grid-cols-1 gap-x-6 gap-y-5 min-[420px]:grid-cols-2">
                <DarkMetric
                  label="Position"
                  value={
                    positionShares !== undefined
                      ? `${fmtAmount(positionShares, SHARE_DECIMALS, 4)} sUSDfr`
                      : "–"
                  }
                  note={
                    walletExitAssets !== undefined
                      ? `${fmtAmount(walletExitAssets, 18, 4)} USDfr at current exit NAV`
                      : "wallet balance"
                  }
                />
                <DarkMetric
                  label="Current expected yield"
                  value={
                    metrics.projectedYieldBps !== null
                      ? formatBps(metrics.projectedYieldBps)
                      : "–"
                  }
                  note={
                    SUPPORTS_VAULT_FEE_ACCOUNTING
                      ? "after interest fee; before vault fees"
                      : "after interest fee; legacy vault has no ADR-0031 fees"
                  }
                />
                <DarkMetric
                  label="Projected position income"
                  value={
                    metrics.projectedPositionIncome !== null
                      ? `${fmtAmount(metrics.projectedPositionIncome, 18, 4)} USDfr/yr`
                      : "–"
                  }
                  note={
                    protocolFeeBps !== undefined
                      ? SUPPORTS_VAULT_FEE_ACCOUNTING
                        ? `after ${formatBps(protocolFeeBps)} interest fee; before vault fees`
                        : `after ${formatBps(protocolFeeBps)} interest fee; legacy vault has no ADR-0031 fees`
                      : SUPPORTS_VAULT_FEE_ACCOUNTING
                        ? "after interest fee; before vault fees"
                        : "after interest fee; legacy vault has no ADR-0031 fees"
                  }
                />
                <DarkMetric
                  label="Historical position gain"
                  value={
                    walletHistory.phase === "loading"
                      ? "Loading…"
                      : walletHistory.phase === "skipped_zero"
                        ? "+0.0000 USDfr"
                        : metrics?.positionPnl !== null &&
                            metrics?.positionPnl !== undefined
                          ? `${metrics.positionPnl < 0n ? "−" : "+"}${fmtAmount(
                              metrics.positionPnl < 0n
                                ? -metrics.positionPnl
                                : metrics.positionPnl,
                              18,
                              4,
                            )} USDfr`
                          : walletHistory.phase === "ready" &&
                              blockNumber !== undefined &&
                              walletHistory.lastScannedBlock < blockNumber
                            ? "Updating…"
                            : "Unavailable"
                  }
                  note={
                    walletHistory.phase === "loading"
                      ? "reading direct-deposit history"
                      : walletHistory.phase === "skipped_zero"
                        ? "no active sUSDfr balance"
                        : walletHistory.phase === "ready" &&
                            metrics?.positionPnl === null &&
                            blockNumber !== undefined &&
                            walletHistory.lastScannedBlock < blockNumber
                          ? "syncing latest block"
                          : walletHistory.phase === "ready" &&
                              walletHistory.value.hasExternalShareTransfer
                            ? "incoming shares have no on-chain cost basis"
                            : walletHistory.phase === "ready" &&
                                walletHistory.value.hasThirdPartyDeposit
                              ? "third-party-funded deposits (sender ≠ owner) excluded from wallet basis"
                              : SUPPORTS_VAULT_FEE_ACCOUNTING
                                ? "fee-net exit value vs self-funded deposit basis"
                                : "legacy exit value vs self-funded deposit basis"
                  }
                  action={
                    walletHistory.phase === "skipped_zero" ? (
                      <button
                        type="button"
                        onClick={() => setManualZeroScanWallet(address.toLowerCase())}
                        className="mt-1.5 inline-flex items-center rounded-pill border border-white/20 px-2.5 py-0.5 text-[11px] font-medium text-on-navy/80 transition-colors hover:border-white/50 hover:text-on-navy"
                      >
                        Load past history
                      </button>
                    ) : undefined
                  }
                />
                <DarkMetric
                  label="Performance fee"
                  value={
                    !SUPPORTS_VAULT_FEE_ACCOUNTING
                      ? "Not deployed"
                      : performanceFeeBps !== undefined
                      ? formatBps(BigInt(performanceFeeBps))
                      : "–"
                  }
                  note={
                    !SUPPORTS_VAULT_FEE_ACCOUNTING
                      ? "legacy Sepolia deployment"
                      : maxPerformanceFeeBps !== undefined
                      ? `prospective · conservative global HWM · ${formatBps(
                          BigInt(maxPerformanceFeeBps),
                        )} cap`
                      : "prospective · conservative global HWM"
                  }
                />
                <DarkMetric
                  label="Management fee"
                  value={
                    !SUPPORTS_VAULT_FEE_ACCOUNTING
                      ? "Not deployed"
                      : managementFeeBps !== undefined
                      ? formatBps(BigInt(managementFeeBps))
                      : "–"
                  }
                  note={
                    !SUPPORTS_VAULT_FEE_ACCOUNTING
                      ? "legacy Sepolia deployment"
                      : maxManagementFeeBps !== undefined
                      ? `prospective annual · ${formatBps(BigInt(maxManagementFeeBps))} cap`
                      : "prospective · capped"
                  }
                />
              </div>
              <p className="mt-6 border-t border-white/10 pt-4 text-[13px] leading-relaxed text-on-navy/70">
                Position gain is not lifetime tax P&amp;L: it covers shares still in this
                wallet and uses proportional self-funded direct-deposit cost basis
                (where deposit sender equals this wallet). Queue positions, exited shares,
                externally transferred-in shares, and third-party-funded deposits
                (sender ≠ owner) are excluded.
                {SUPPORTS_VAULT_FEE_ACCOUNTING
                  ? " Current exit value simulates fees due now. Projected book income is contractual after the Waterfall interest fee but before the global-HWM performance fee, annual management fee, payment timing, delinquencies, defaults, recoveries, and book changes; it is not guaranteed. The HWM is global, not your personal entry basis."
                  : " This legacy Sepolia deployment predates the global-HWM performance and management fee implementation; those selectors and fee claims are disabled in this build."}
                {" "}No income is withheld for DSRA funding.
              </p>
            </>
          ) : (
            <div className="mt-5 space-y-5">
              <div className="grid grid-cols-1 gap-x-6 gap-y-4 min-[420px]:grid-cols-2">
                <DarkMetric
                  label="Current expected net APY"
                  value={formatYieldPercent(displayNetApyBps)}
                  note="nominal coupon projection · after Waterfall & 365d vault fees · variable"
                />
                <DarkMetric
                  label="Gross senior APY"
                  value={formatYieldPercent(displayGrossApyBps)}
                  note="after Waterfall fee; before vault fees"
                />
              </div>
              <div className="rounded-lg border border-white/15 bg-navy-deepest/60 p-4">
                <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-on-navy/65">
                  Non-depositor yield estimator
                </p>
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {NON_DEPOSITOR_ESTIMATE_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setEstimateDepositUsd(preset)}
                      aria-pressed={estimateDepositUsd === preset}
                      className={`tnum rounded-pill border px-2.5 py-1 text-[12px] font-medium transition-colors ${
                        estimateDepositUsd === preset
                          ? "border-white bg-white text-navy-deepest"
                          : "border-white/20 text-on-navy/80 hover:border-white/50 hover:text-on-navy"
                      }`}
                    >
                      ${preset.toLocaleString("en-US")}
                    </button>
                  ))}
                </div>
                <p className="tnum mt-3 text-[14px] font-medium text-on-navy">
                  {estimatedAnnualUsdfr !== null
                    ? `Est. +${estimatedAnnualUsdfr.toLocaleString("en-US", {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })} USDfr / year`
                    : "–"}
                </p>
                <p className="mt-1 text-[11px] leading-snug text-on-navy/65">
                  Indicative estimate for ${estimateDepositUsd.toLocaleString("en-US")} at current
                  variable net APY; actual results vary and are not guaranteed.
                </p>
              </div>
              <p className="text-[13px] leading-relaxed text-on-navy/60">
                Connect a wallet to see sUSDfr held, current USDfr value, indicative annual
                income, and gain on the wallet&apos;s directly deposited position.
              </p>
            </div>
          )}
        </div>
      </div>
      {bscBuyBuildEnabled() || bscRedeemBuildEnabled() ? (
        <RemotePositionBoundary label="BNB Chain"><BscPositionPanel /></RemotePositionBoundary>
      ) : null}
      {baseBuyBuildEnabled() || baseRedeemBuildEnabled() ? (
        <RemotePositionBoundary label="Base"><BasePositionPanel /></RemotePositionBoundary>
      ) : null}
      {protocolHistory.phase === "error" || walletHistory.phase === "error" ? (
        <p className="border-t border-warn/30 bg-warn/10 px-7 py-3 text-[13px] text-on-navy/65">
          Historical event reads are unavailable from the configured RPC. Historical income,
          realized yield, and direct-deposit gain are unavailable; projected position income
          and live balances remain direct contract reads.
        </p>
      ) : null}
    </section>
  );
}

class RemotePositionBoundary extends Component<{label: string; children: ReactNode}, {failed: boolean}> {
  state = {failed: false};
  static getDerivedStateFromError() { return {failed: true}; }
  componentDidCatch() {/* Keep Ethereum /app cards isolated from remote-chain render failures. */}
  render() {
    if (this.state.failed) {
      return (
        <p className="border-t border-white/10 px-7 py-3 text-[12px] text-on-navy/60">
          {this.props.label} balance readout unavailable.
        </p>
      );
    }
    return this.props.children;
  }
}

function DarkMetric({
  label,
  value,
  note,
  action,
}: {
  label: string;
  value: string;
  note: string;
  action?: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-on-navy/65">
        {label}
      </p>
      {/* Carries words ("Immediate") as well as figures, so this is the body face with
          tabular numerals rather than mono. */}
      <p className="tnum mt-1 [overflow-wrap:anywhere] text-[15px] font-medium text-on-navy">{value}</p>
      <p className="mt-1 text-[11px] leading-snug text-on-navy/65">{note}</p>
      {action}
    </div>
  );
}
