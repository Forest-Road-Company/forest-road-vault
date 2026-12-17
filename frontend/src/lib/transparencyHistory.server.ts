import {BlobPreconditionFailedError, del as delBlob, get as getBlob, put as putBlob} from "@vercel/blob";
import {createPublicClient} from "viem";
import {
  BRIDGE_HISTORY_ABI,
  DEFAULT_HISTORY_ABI,
  RESERVE_HISTORY_ABI,
  RESERVES_ABI,
  VAULT_HISTORY_ABI,
  WATERFALL_HISTORY_ABI,
} from "@/lib/abi";
import {createArchiveRpcTransport, isLogSizeLimitError} from "@/lib/archiveTransport.server";
import {
  CONTRACTS,
  IS_LOCAL_FORK,
  IS_MAINNET,
  PROTOCOL_DEPLOYMENT_BLOCK,
  RPC_PROXY_MODE,
  RPC_URL,
} from "@/config/contracts";
import {EXPECTED_CHAIN} from "@/lib/chain";
import {DEFAULT_BLOCK_CHUNK, readBlockRangeChunked} from "@/lib/logs";
import {isPrivateOrReservedHost} from "@/lib/serverHostGuard.server";
import {VERTICALS} from "@/lib/verticals";
import {
  serializeTransparencyHistory,
  summarizeTransparencyHistory,
  type TransparencyHistoryWire,
  type UnissuedAccrualSnapshot,
} from "@/lib/transparencyHistory";

const CACHE_TTL_MS = 300_000;
const STALE_IF_ERROR_MS = 600_000;
const ARCHIVE_HISTORY_CONCURRENCY = 3;
const MAX_SPLITS_PER_CHUNK = 64;
const LOG_RESULT_LIMIT = 1_000;
const SNAPSHOT_BLOB_PATH = `transparency-history/chain-${EXPECTED_CHAIN.id}-finalized-v2.json`;
const SNAPSHOT_IO_TIMEOUT_MS = 4_000;
const SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;
const SNAPSHOT_MAX_EVENTS = 100_000;
const UINT_STRING = /^(0|[1-9][0-9]*)$/;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The archive RPC for server-side history reads; required on mainnet (public HTTPS only),
 * HTTPS or loopback HTTP on testnet/local fork.
 *
 * A testnet build without it falls back to the browser RPC, but never to the proxy path: in proxy
 * mode NEXT_PUBLIC_RPC_URL is `/api/rpc`, which is not a URL a server can read from. That case
 * fails loudly by name rather than as an unparseable URL, and does not borrow the proxy's upstream.
 */
export function archiveRpcUrl(): string {
  const configured = process.env.ETHEREUM_ARCHIVE_RPC_URL?.trim();
  if (!configured && !IS_MAINNET && RPC_PROXY_MODE) {
    throw new Error("ETHEREUM_ARCHIVE_RPC_URL is required when the browser RPC is the same-origin proxy");
  }
  const value = configured || (IS_MAINNET ? "" : RPC_URL);
  if (!value) throw new Error("ETHEREUM_ARCHIVE_RPC_URL is required on mainnet");
  const url = new URL(value);
  const isLoopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  if (IS_MAINNET) {
    if (url.protocol !== "https:") throw new Error("archive RPC must use HTTPS on mainnet");
    if (url.hostname.endsWith(".") || isPrivateOrReservedHost(url.hostname)) {
      throw new Error("archive RPC must not target loopback or private hosts on mainnet");
    }
  } else if (url.protocol === "http:") {
    if (!isLoopback) throw new Error("archive RPC must use HTTPS or loopback HTTP");
  } else if (url.protocol === "https:") {
    if (url.hostname.endsWith(".") || (!isLoopback && isPrivateOrReservedHost(url.hostname))) {
      throw new Error("archive RPC must not target private or reserved hosts");
    }
  } else {
    throw new Error("archive RPC must use HTTPS or loopback HTTP");
  }
  if (url.username || url.password) throw new Error("archive RPC must not contain URL credentials");
  if (url.hash) throw new Error("archive RPC must not contain a URL fragment");
  return url.toString();
}

export interface TransparencyEventsBatch {
  originated: Array<{tokenId?: bigint; classId?: bigint}>;
  funded: Array<{tokenId?: bigint; principal?: bigint}>;
  losses: Array<{classId?: bigint; loss?: bigint}>;
  originationFees: Array<{fee?: bigint}>;
  distributions: Array<{fee?: bigint; toVault?: bigint}>;
  /** Continuous-accrual physical deliveries (`ReserveManager.AccrualMaterialized`, WEB-04 / D005). */
  materializations?: Array<{senior?: bigint; fee?: bigint}>;
  performanceFees: Array<{feeAssets?: bigint}>;
  managementFees: Array<{feeAssets?: bigint}>;
}

export interface TransparencyHistorySnapshotStore {
  load: (expectedKey: string) => Promise<FinalizedCursor | null>;
  save: (key: string, cursor: FinalizedCursor) => Promise<boolean | void>;
  clear?: () => Promise<void>;
}

export interface TransparencyHistoryDeps {
  now: () => number;
  getChainId: () => Promise<number>;
  getLatestAndFinalizedBlocks: () => Promise<{
    latest: bigint;
    finalized: bigint;
    latestTimestamp?: bigint;
    finalizedTimestamp?: bigint;
  }>;
  /** Optional once-cached reader for `PROTOCOL_DEPLOYMENT_BLOCK`'s timestamp. */
  getDeploymentTimestamp?: () => Promise<bigint>;
  readRange: (fromBlock: bigint, toBlock: bigint) => Promise<TransparencyEventsBatch>;
  /** Optional pinned-block read of `ReserveManager.accrualSnapshot()` for unissued senior & fee claims. */
  readUnissuedAccrual?: (asOfBlock: bigint) => Promise<UnissuedAccrualSnapshot>;
  snapshotKey?: string;
  snapshotStore?: TransparencyHistorySnapshotStore;
}

interface FinalizedCursor {
  finalizedBlock: bigint;
  events: TransparencyEventsBatch;
}

async function readBoundedStreamText(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) return null;
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", {fatal: true}).decode(bytes);
}

function parseRequiredBigInt(value: unknown): bigint | null {
  if (typeof value !== "string" || !UINT_STRING.test(value)) return null;
  return BigInt(value);
}

function serializeBatch(events: TransparencyEventsBatch) {
  return {
    originated: events.originated.map((e) => ({
      ...(e.tokenId !== undefined ? {tokenId: e.tokenId.toString()} : {}),
      ...(e.classId !== undefined ? {classId: e.classId.toString()} : {}),
    })),
    funded: events.funded.map((e) => ({
      ...(e.tokenId !== undefined ? {tokenId: e.tokenId.toString()} : {}),
      ...(e.principal !== undefined ? {principal: e.principal.toString()} : {}),
    })),
    losses: events.losses.map((e) => ({
      ...(e.classId !== undefined ? {classId: e.classId.toString()} : {}),
      ...(e.loss !== undefined ? {loss: e.loss.toString()} : {}),
    })),
    originationFees: events.originationFees.map((e) => ({
      ...(e.fee !== undefined ? {fee: e.fee.toString()} : {}),
    })),
    distributions: events.distributions.map((e) => ({
      ...(e.fee !== undefined ? {fee: e.fee.toString()} : {}),
      ...(e.toVault !== undefined ? {toVault: e.toVault.toString()} : {}),
    })),
    materializations: (events.materializations ?? []).map((e) => ({
      ...(e.senior !== undefined ? {senior: e.senior.toString()} : {}),
      ...(e.fee !== undefined ? {fee: e.fee.toString()} : {}),
    })),
    performanceFees: events.performanceFees.map((e) => ({
      ...(e.feeAssets !== undefined ? {feeAssets: e.feeAssets.toString()} : {}),
    })),
    managementFees: events.managementFees.map((e) => ({
      ...(e.feeAssets !== undefined ? {feeAssets: e.feeAssets.toString()} : {}),
    })),
  };
}

function parseBatch(raw: unknown): TransparencyEventsBatch | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const list = (key: string): Record<string, unknown>[] | null => {
    const arr = obj[key];
    if (!Array.isArray(arr) || arr.length > SNAPSHOT_MAX_EVENTS) return null;
    for (const item of arr) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    }
    return arr as Record<string, unknown>[];
  };
  const originatedRaw = list("originated");
  const fundedRaw = list("funded");
  const lossesRaw = list("losses");
  const originationFeesRaw = list("originationFees");
  const distributionsRaw = list("distributions");
  const materializationsRaw = obj.materializations === undefined ? [] : list("materializations");
  const performanceFeesRaw = list("performanceFees");
  const managementFeesRaw = list("managementFees");
  if (
    !originatedRaw ||
    !fundedRaw ||
    !lossesRaw ||
    !originationFeesRaw ||
    !distributionsRaw ||
    !materializationsRaw ||
    !performanceFeesRaw ||
    !managementFeesRaw
  ) {
    return null;
  }
  const originated: TransparencyEventsBatch["originated"] = [];
  for (const item of originatedRaw) {
    const tokenId = parseRequiredBigInt(item.tokenId);
    const classId = parseRequiredBigInt(item.classId);
    if (tokenId === null || classId === null) return null;
    originated.push({tokenId, classId});
  }
  const funded: TransparencyEventsBatch["funded"] = [];
  for (const item of fundedRaw) {
    const tokenId = parseRequiredBigInt(item.tokenId);
    const principal = parseRequiredBigInt(item.principal);
    if (tokenId === null || principal === null) return null;
    funded.push({tokenId, principal});
  }
  const losses: TransparencyEventsBatch["losses"] = [];
  for (const item of lossesRaw) {
    const classId = parseRequiredBigInt(item.classId);
    const loss = parseRequiredBigInt(item.loss);
    if (classId === null || loss === null) return null;
    losses.push({classId, loss});
  }
  const originationFees: TransparencyEventsBatch["originationFees"] = [];
  for (const item of originationFeesRaw) {
    const fee = parseRequiredBigInt(item.fee);
    if (fee === null) return null;
    originationFees.push({fee});
  }
  const distributions: TransparencyEventsBatch["distributions"] = [];
  for (const item of distributionsRaw) {
    const fee = parseRequiredBigInt(item.fee);
    const toVault = parseRequiredBigInt(item.toVault);
    if (fee === null || toVault === null) return null;
    distributions.push({fee, toVault});
  }
  const materializations: NonNullable<TransparencyEventsBatch["materializations"]> = [];
  for (const item of materializationsRaw) {
    const senior = parseRequiredBigInt(item.senior);
    const fee = parseRequiredBigInt(item.fee);
    if (senior === null || fee === null) return null;
    materializations.push({senior, fee});
  }
  const performanceFees: TransparencyEventsBatch["performanceFees"] = [];
  for (const item of performanceFeesRaw) {
    const feeAssets = parseRequiredBigInt(item.feeAssets);
    if (feeAssets === null) return null;
    performanceFees.push({feeAssets});
  }
  const managementFees: TransparencyEventsBatch["managementFees"] = [];
  for (const item of managementFeesRaw) {
    const feeAssets = parseRequiredBigInt(item.feeAssets);
    if (feeAssets === null) return null;
    managementFees.push({feeAssets});
  }
  return {
    originated,
    funded,
    losses,
    originationFees,
    distributions,
    materializations,
    performanceFees,
    managementFees,
  };
}

function isBlobConflict(error: unknown): boolean {
  if (error instanceof BlobPreconditionFailedError) return true;
  return error instanceof Error && /already exists|precondition/i.test(error.message);
}

function parseTransparencySnapshotV1(text: string): {key: string; cursor: FinalizedCursor} | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      parsed.version !== 1 ||
      typeof parsed.key !== "string" ||
      parsed.key.length === 0 ||
      typeof parsed.finalizedBlock !== "string" ||
      !/^[1-9][0-9]*$/.test(parsed.finalizedBlock)
    ) {
      return null;
    }
    const events = parseBatch(parsed.events);
    if (!events) return null;
    return {
      key: parsed.key,
      cursor: {finalizedBlock: BigInt(parsed.finalizedBlock), events},
    };
  } catch {
    return null;
  }
}

function parseRemoteFinalizedBlock(
  text: string,
  expectedKey: string,
): {kind: "match"; finalizedBlock: bigint} | {kind: "different-key"} | {kind: "invalid"} {
  const parsed = parseTransparencySnapshotV1(text);
  if (!parsed) return {kind: "invalid"};
  if (parsed.key !== expectedKey) return {kind: "different-key"};
  return {kind: "match", finalizedBlock: parsed.cursor.finalizedBlock};
}

/** Private Vercel Blob store for finalized transparency history; exported for direct CAS tests. */
export function blobTransparencySnapshotStore(): TransparencyHistorySnapshotStore | undefined {
  if (!process.env.BLOB_READ_WRITE_TOKEN || IS_LOCAL_FORK) return undefined;
  return {
    async load(expectedKey: string): Promise<FinalizedCursor | null> {
      observedBlobEtag = null;
      clearableBlobEtag = null;
      try {
        const result = await getBlob(SNAPSHOT_BLOB_PATH, {
          access: "private",
          useCache: false,
          abortSignal: AbortSignal.timeout(SNAPSHOT_IO_TIMEOUT_MS),
        });
        if (!result) return null;
        if (result.statusCode !== 200 || !result.stream) return null;
        const text = await readBoundedStreamText(result.stream, SNAPSHOT_MAX_BYTES);
        if (text === null) return null;
        const parsed = parseTransparencySnapshotV1(text);
        if (!parsed || parsed.key !== expectedKey) return null;
        const etag = result.blob.etag || null;
        observedBlobEtag = etag;
        clearableBlobEtag = etag;
        return parsed.cursor;
      } catch (error) {
        const name = error instanceof Error ? error.name : "UnknownError";
        console.error(`transparency.snapshot load failed: ${name}`);
        return null;
      }
    },
    async save(key: string, cursor: FinalizedCursor): Promise<boolean> {
      const payload = JSON.stringify({
        version: 1,
        key,
        finalizedBlock: cursor.finalizedBlock.toString(),
        events: serializeBatch(cursor.events),
      });
      if (Buffer.byteLength(payload, "utf8") > SNAPSHOT_MAX_BYTES) {
        console.error("transparency.snapshot save skipped: payload exceeds size cap");
        return false;
      }
      const attemptPut = async (etag: string | null) =>
        putBlob(
          SNAPSHOT_BLOB_PATH,
          payload,
          etag
            ? {
                access: "private",
                contentType: "application/json",
                addRandomSuffix: false,
                allowOverwrite: true,
                ifMatch: etag,
                abortSignal: AbortSignal.timeout(SNAPSHOT_IO_TIMEOUT_MS),
              }
            : {
                access: "private",
                contentType: "application/json",
                addRandomSuffix: false,
                allowOverwrite: false,
                abortSignal: AbortSignal.timeout(SNAPSHOT_IO_TIMEOUT_MS),
              },
        );
      try {
        const saved = await attemptPut(observedBlobEtag);
        const newEtag = saved.etag || null;
        observedBlobEtag = newEtag;
        clearableBlobEtag = newEtag;
        return true;
      } catch (error) {
        if (!isBlobConflict(error)) throw error;
        // Clear superseded ETags immediately so any failed conflict branch leaves no stale ETag.
        observedBlobEtag = null;
        clearableBlobEtag = null;
        // One bounded CAS conflict resolution: refresh ETag and compare monotonic finalizedBlock
        // so concurrent instances or post-timeout/post-clear instances never wedge permanently.
        const remote = await getBlob(SNAPSHOT_BLOB_PATH, {
          access: "private",
          useCache: false,
          abortSignal: AbortSignal.timeout(SNAPSHOT_IO_TIMEOUT_MS),
        });
        if (!remote) {
          try {
            const retried = await attemptPut(null);
            const newEtag = retried.etag || null;
            observedBlobEtag = newEtag;
            clearableBlobEtag = newEtag;
            return true;
          } catch (retryError) {
            if (isBlobConflict(retryError)) return false;
            throw retryError;
          }
        }
        if (remote.statusCode !== 200 || !remote.stream) return false;
        const freshEtag = remote.blob.etag || null;
        let text: string | null;
        try {
          text = await readBoundedStreamText(remote.stream, SNAPSHOT_MAX_BYTES);
        } catch {
          // Stream timeout or fatal UTF-8 decode error: fail closed without adopting freshEtag
          // or overwriting an unread remote Blob.
          return false;
        }
        if (text === null) return false;
        const remoteInspect = parseRemoteFinalizedBlock(text, key);
        if (remoteInspect.kind === "invalid") return false;
        if (remoteInspect.kind === "match" && remoteInspect.finalizedBlock >= cursor.finalizedBlock) {
          if (remoteInspect.finalizedBlock > lastSavedFinalizedBlock) {
            lastSavedFinalizedBlock = remoteInspect.finalizedBlock;
          }
          observedBlobEtag = freshEtag;
          clearableBlobEtag = null;
          return true;
        }
        if (!freshEtag) return false;
        try {
          const retried = await attemptPut(freshEtag);
          const newEtag = retried.etag || null;
          observedBlobEtag = newEtag;
          clearableBlobEtag = newEtag;
          return true;
        } catch (retryError) {
          if (isBlobConflict(retryError)) return false;
          throw retryError;
        }
      }
    },
    async clear(): Promise<void> {
      const etag = clearableBlobEtag;
      if (!etag) {
        observedBlobEtag = null;
        return;
      }
      try {
        await delBlob(SNAPSHOT_BLOB_PATH, {
          ifMatch: etag,
          abortSignal: AbortSignal.timeout(SNAPSHOT_IO_TIMEOUT_MS),
        });
        if (clearableBlobEtag === etag) clearableBlobEtag = null;
        if (observedBlobEtag === etag) observedBlobEtag = null;
      } catch (error) {
        if (isBlobConflict(error)) {
          if (clearableBlobEtag === etag) clearableBlobEtag = null;
          if (observedBlobEtag === etag) observedBlobEtag = null;
          return;
        }
        const name = error instanceof Error ? error.name : "UnknownError";
        console.error(`transparency.snapshot clear failed: ${name}`);
      }
    },
  };
}

const VAULT_FEE_EVENTS_ABI = VAULT_HISTORY_ABI.filter(
  (entry) => entry.name === "PerformanceFeeAccrued" || entry.name === "ManagementFeeAccrued",
);

function emptyBatch(): TransparencyEventsBatch {
  return {
    originated: [],
    funded: [],
    losses: [],
    originationFees: [],
    distributions: [],
    materializations: [],
    performanceFees: [],
    managementFees: [],
  };
}

function mergeBatches(a: TransparencyEventsBatch, b: TransparencyEventsBatch): TransparencyEventsBatch {
  return {
    originated: [...a.originated, ...b.originated],
    funded: [...a.funded, ...b.funded],
    losses: [...a.losses, ...b.losses],
    originationFees: [...a.originationFees, ...b.originationFees],
    distributions: [...a.distributions, ...b.distributions],
    materializations: [...(a.materializations ?? []), ...(b.materializations ?? [])],
    performanceFees: [...a.performanceFees, ...b.performanceFees],
    managementFees: [...a.managementFees, ...b.managementFees],
  };
}

async function readRangeAdaptive<T>(
  fromBlock: bigint,
  toBlock: bigint,
  fetchEvents: (from: bigint, to: bigint) => Promise<readonly T[]>,
  budget: {remaining: number} = {remaining: MAX_SPLITS_PER_CHUNK},
): Promise<T[]> {
  const split = async (): Promise<T[]> => {
    if (fromBlock >= toBlock || budget.remaining <= 0) {
      throw new Error("transparency history: log range hit result cap or split limit");
    }
    budget.remaining -= 1;
    const mid = fromBlock + (toBlock - fromBlock) / 2n;
    const left = await readRangeAdaptive(fromBlock, mid, fetchEvents, budget);
    const right = await readRangeAdaptive(mid + 1n, toBlock, fetchEvents, budget);
    return [...left, ...right];
  };
  let events: T[];
  try {
    events = [...(await fetchEvents(fromBlock, toBlock))];
  } catch (error) {
    if (!isLogSizeLimitError(error) || fromBlock >= toBlock || budget.remaining <= 0) {
      throw error;
    }
    return split();
  }
  if (events.length >= LOG_RESULT_LIMIT) {
    if (fromBlock < toBlock) return split();
    throw new Error("transparency history: single block reached log result limit");
  }
  return events;
}

const COMBINED_HISTORY_ABI = [
  ...BRIDGE_HISTORY_ABI,
  ...DEFAULT_HISTORY_ABI,
  ...WATERFALL_HISTORY_ABI,
  ...RESERVE_HISTORY_ABI,
  ...VAULT_FEE_EVENTS_ABI,
] as const;

function decodeUnissuedAccrualSnapshot(raw: unknown): UnissuedAccrualSnapshot {
  if (!raw || typeof raw !== "object") {
    return {seniorUnissued: 0n, feeUnissued: 0n};
  }
  const named = raw as {seniorUnissued?: bigint | number; feeUnissued?: bigint | number; enabled?: boolean};
  const positional = raw as readonly unknown[];
  const enabled = named.enabled ?? (Array.isArray(raw) ? positional[7] : undefined);
  if (enabled === false) return {seniorUnissued: 0n, feeUnissued: 0n};
  const senior = named.seniorUnissued ?? (Array.isArray(raw) ? positional[3] : undefined);
  const fee = named.feeUnissued ?? (Array.isArray(raw) ? positional[4] : undefined);
  return {
    seniorUnissued: typeof senior === "bigint" || typeof senior === "number" ? BigInt(senior) : 0n,
    feeUnissued: typeof fee === "bigint" || typeof fee === "number" ? BigInt(fee) : 0n,
  };
}

function defaultDeps(): TransparencyHistoryDeps {
  const client = createPublicClient({
    chain: EXPECTED_CHAIN,
    transport: createArchiveRpcTransport(archiveRpcUrl()),
  });

  // Include ReserveManager + schema marker `v2` so existing v1 Blob snapshots without
  // `AccrualMaterialized` events automatically rebuild cleanly on upgrade (WEB-04 / D005).
  const snapshotKey = [
    "v2",
    EXPECTED_CHAIN.id.toString(),
    CONTRACTS.ClaimBridge!,
    CONTRACTS.DefaultManager!,
    CONTRACTS.WaterfallEngine!,
    CONTRACTS.ReserveManager!,
    CONTRACTS.sUSDfr!,
    PROTOCOL_DEPLOYMENT_BLOCK.toString(),
  ]
    .join(":")
    .toLowerCase();

  return {
    now: () => Date.now(),
    snapshotKey,
    snapshotStore: blobTransparencySnapshotStore(),
    getChainId: () => client.getChainId(),
    getLatestAndFinalizedBlocks: async () => {
      const [latestBlock, finalizedBlock] = await Promise.all([
        client.getBlock({blockTag: "latest"}),
        client.getBlock({blockTag: "finalized"}).catch(() => null),
      ]);
      if (latestBlock.number === null) {
        throw new Error("archive RPC returned pending block for latest");
      }
      const latest = latestBlock.number;
      // Fall back to a conservative 64-block finality margin if the RPC omits the finalized tag (e.g. local anvil).
      const fallbackFinalized = latest > 64n ? latest - 64n : 0n;
      const finalized = finalizedBlock?.number != null && finalizedBlock.number <= latest
        ? finalizedBlock.number
        : fallbackFinalized;
      return {
        latest,
        finalized,
        latestTimestamp: latestBlock.timestamp,
        ...(finalizedBlock?.timestamp !== undefined ? {finalizedTimestamp: finalizedBlock.timestamp} : {}),
      };
    },
    getDeploymentTimestamp: async () => {
      const deploymentBlock = await client.getBlock({blockNumber: PROTOCOL_DEPLOYMENT_BLOCK});
      return deploymentBlock.timestamp;
    },
    readUnissuedAccrual: async (asOfBlock) => {
      if (!CONTRACTS.ReserveManager) return {seniorUnissued: 0n, feeUnissued: 0n};
      try {
        const snapshot = await client.readContract({
          address: CONTRACTS.ReserveManager,
          abi: RESERVES_ABI,
          functionName: "accrualSnapshot",
          blockNumber: asOfBlock,
        });
        return decodeUnissuedAccrualSnapshot(snapshot);
      } catch (error) {
        if (!IS_MAINNET) return {seniorUnissued: 0n, feeUnissued: 0n};
        throw error;
      }
    },
    readRange: async (fromBlock, toBlock) => {
      const bridgeAddress = CONTRACTS.ClaimBridge!.toLowerCase();
      const defaultAddress = CONTRACTS.DefaultManager!.toLowerCase();
      const waterfallAddress = CONTRACTS.WaterfallEngine!.toLowerCase();
      const reserveAddress = CONTRACTS.ReserveManager!.toLowerCase();
      const vaultAddress = CONTRACTS.sUSDfr!.toLowerCase();
      const addresses = [
        CONTRACTS.ClaimBridge!,
        CONTRACTS.DefaultManager!,
        CONTRACTS.WaterfallEngine!,
        CONTRACTS.ReserveManager!,
        CONTRACTS.sUSDfr!,
      ];

      // Read all 5 protocol contracts in one multi-address eth_getLogs call per chunk.
      const logs = await readBlockRangeChunked(
        fromBlock,
        toBlock,
        (chunkFrom, chunkTo) =>
          readRangeAdaptive(chunkFrom, chunkTo, async (from, to) => {
            const batch = await client.getContractEvents({
              address: addresses,
              abi: COMBINED_HISTORY_ABI,
              fromBlock: from,
              toBlock: to,
            });
            const cleaned = [];
            for (const log of batch) {
              if (log.removed) continue;
              if (log.blockNumber === null || log.blockNumber < from || log.blockNumber > to) {
                throw new Error("transparency history: RPC returned a log outside the requested range");
              }
              cleaned.push(log);
            }
            return cleaned;
          }),
        DEFAULT_BLOCK_CHUNK,
        ARCHIVE_HISTORY_CONCURRENCY,
      );

      const originated: TransparencyEventsBatch["originated"] = [];
      const losses: TransparencyEventsBatch["losses"] = [];
      const funded: TransparencyEventsBatch["funded"] = [];
      const originationFees: TransparencyEventsBatch["originationFees"] = [];
      const distributions: TransparencyEventsBatch["distributions"] = [];
      const materializations: NonNullable<TransparencyEventsBatch["materializations"]> = [];
      const performanceFees: TransparencyEventsBatch["performanceFees"] = [];
      const managementFees: TransparencyEventsBatch["managementFees"] = [];

      for (const log of logs) {
        const addr = log.address.toLowerCase();
        if (log.eventName === "Originated" && addr === bridgeAddress) {
          originated.push(log.args);
        } else if (log.eventName === "LossRealized" && addr === defaultAddress) {
          losses.push(log.args);
        } else if (log.eventName === "Funded" && addr === waterfallAddress) {
          funded.push(log.args);
        } else if (log.eventName === "OriginationFeeCharged" && addr === waterfallAddress) {
          originationFees.push(log.args);
        } else if (log.eventName === "Distributed" && addr === waterfallAddress) {
          distributions.push(log.args);
        } else if (log.eventName === "AccrualMaterialized" && addr === reserveAddress) {
          materializations.push(log.args);
        } else if (log.eventName === "PerformanceFeeAccrued" && addr === vaultAddress) {
          performanceFees.push(log.args);
        } else if (log.eventName === "ManagementFeeAccrued" && addr === vaultAddress) {
          managementFees.push(log.args);
        }
      }

      return {
        originated,
        funded,
        losses,
        originationFees,
        distributions,
        materializations,
        performanceFees,
        managementFees,
      };
    },
  };
}

let verifiedChain = false;
let cachedDeploymentTimestamp: bigint | null = null;
let lastSnapshotKey = "";
let finalizedCursor: FinalizedCursor | null = null;
let hydratedFromStore = false;
let skipSnapshotUntilVerified = false;
let lastSavedFinalizedBlock = 0n;
let observedBlobEtag: string | null = null;
let clearableBlobEtag: string | null = null;
let cachedAnswer: {value: TransparencyHistoryWire; expiresAt: number; staleUntil: number} | null = null;
let answerInFlight: Promise<TransparencyHistoryWire> | null = null;

/** Test helper: clears module-level caches between isolated test cases. */
export function resetTransparencyHistoryCacheForTests(): void {
  verifiedChain = false;
  cachedDeploymentTimestamp = null;
  lastSnapshotKey = "";
  finalizedCursor = null;
  hydratedFromStore = false;
  skipSnapshotUntilVerified = false;
  lastSavedFinalizedBlock = 0n;
  observedBlobEtag = null;
  clearableBlobEtag = null;
  cachedAnswer = null;
  answerInFlight = null;
}

async function persistTransparencySnapshot(deps: TransparencyHistoryDeps, cursor: FinalizedCursor): Promise<void> {
  if (!deps.snapshotStore || !deps.snapshotKey || cursor.finalizedBlock <= lastSavedFinalizedBlock) return;
  try {
    const saved = await deps.snapshotStore.save(deps.snapshotKey, cursor);
    if (saved === false) return;
    if (cursor.finalizedBlock > lastSavedFinalizedBlock) {
      lastSavedFinalizedBlock = cursor.finalizedBlock;
    }
  } catch (error) {
    const name = error instanceof Error ? error.name : "UnknownError";
    console.error(`transparency.snapshot save failed: ${name}`);
  }
}

async function computeTransparencyHistory(deps: TransparencyHistoryDeps): Promise<TransparencyHistoryWire> {
  if (!verifiedChain) {
    const chainId = await deps.getChainId();
    if (chainId !== EXPECTED_CHAIN.id) {
      throw new Error(`archive RPC chain mismatch: expected ${EXPECTED_CHAIN.id}, got ${chainId}`);
    }
    verifiedChain = true;
  }

  const {
    latest: asOfBlock,
    finalized,
    latestTimestamp,
    finalizedTimestamp,
  } = await deps.getLatestAndFinalizedBlocks();
  if (asOfBlock < PROTOCOL_DEPLOYMENT_BLOCK) throw new Error("archive RPC is behind deployment");

  let deploymentTimestamp = cachedDeploymentTimestamp ?? undefined;
  if (deploymentTimestamp === undefined && deps.getDeploymentTimestamp) {
    try {
      const ts = await deps.getDeploymentTimestamp();
      cachedDeploymentTimestamp = ts;
      deploymentTimestamp = ts;
    } catch {
      // Optional optimization metadata: proceed cleanly without failing history reads.
      deploymentTimestamp = undefined;
    }
  }

  if (deps.snapshotKey) {
    if (lastSnapshotKey && lastSnapshotKey !== deps.snapshotKey) {
      finalizedCursor = null;
      hydratedFromStore = false;
      skipSnapshotUntilVerified = false;
      lastSavedFinalizedBlock = 0n;
      observedBlobEtag = null;
      clearableBlobEtag = null;
    }
    lastSnapshotKey = deps.snapshotKey;
  }

  let cursor = finalizedCursor;
  if (
    !cursor &&
    !hydratedFromStore &&
    !skipSnapshotUntilVerified &&
    deps.snapshotStore &&
    deps.snapshotKey &&
    finalized >= PROTOCOL_DEPLOYMENT_BLOCK
  ) {
    const snap = await deps.snapshotStore.load(deps.snapshotKey);
    if (snap) {
      if (snap.finalizedBlock >= PROTOCOL_DEPLOYMENT_BLOCK) {
        if (snap.finalizedBlock > lastSavedFinalizedBlock) {
          lastSavedFinalizedBlock = snap.finalizedBlock;
        }
        if (snap.finalizedBlock <= finalized) {
          cursor = snap;
        } else {
          // Healthy newer sibling Blob from a slightly fresher finality replica: keep observedBlobEtag
          // for future CAS updates once we advance, never clear the sibling's untouched Blob, and
          // leave hydratedFromStore = false until a cursor actually commits.
          clearableBlobEtag = null;
        }
      } else {
        observedBlobEtag = null;
        clearableBlobEtag = null;
      }
    }
  }

  if (finalized >= PROTOCOL_DEPLOYMENT_BLOCK) {
    if (!cursor) {
      const events = await deps.readRange(PROTOCOL_DEPLOYMENT_BLOCK, finalized);
      cursor = {finalizedBlock: finalized, events};
    } else if (finalized > cursor.finalizedBlock) {
      const delta = await deps.readRange(cursor.finalizedBlock + 1n, finalized);
      cursor = {finalizedBlock: finalized, events: mergeBatches(cursor.events, delta)};
    }
  }

  // If a lagging RPC replica reports `asOfBlock < cursor.finalizedBlock`, keep the monotonic
  // finalized block number so cached finalized events are never stamped with an older block.
  const effectiveAsOfBlock =
    cursor && asOfBlock < cursor.finalizedBlock ? cursor.finalizedBlock : asOfBlock;
  const baseEvents = cursor ? cursor.events : emptyBatch();
  const tailFrom = cursor ? cursor.finalizedBlock + 1n : PROTOCOL_DEPLOYMENT_BLOCK;
  const allEvents =
    tailFrom <= effectiveAsOfBlock
      ? mergeBatches(baseEvents, await deps.readRange(tailFrom, effectiveAsOfBlock))
      : baseEvents;

  const unissuedAccrual = deps.readUnissuedAccrual
    ? await deps.readUnissuedAccrual(effectiveAsOfBlock)
    : {seniorUnissued: 0n, feeUnissued: 0n};

  const effectiveAsOfTimestamp =
    effectiveAsOfBlock === asOfBlock
      ? latestTimestamp
      : effectiveAsOfBlock === finalized
        ? finalizedTimestamp
        : undefined;

  let wire: TransparencyHistoryWire;
  try {
    wire = serializeTransparencyHistory(
      summarizeTransparencyHistory({
        asOfBlock: effectiveAsOfBlock,
        ...(effectiveAsOfTimestamp !== undefined ? {asOfTimestamp: effectiveAsOfTimestamp} : {}),
        ...(deploymentTimestamp !== undefined ? {deploymentTimestamp} : {}),
        classIds: VERTICALS.map((_, index) => index + 1),
        originated: allEvents.originated,
        funded: allEvents.funded,
        losses: allEvents.losses,
        originationFees: allEvents.originationFees,
        distributions: allEvents.distributions,
        materializations: allEvents.materializations ?? [],
        unissuedAccrual,
        performanceFees: allEvents.performanceFees,
        managementFees: allEvents.managementFees,
      }),
    );
  } catch (error) {
    // Never retain or persist a malformed cursor or snapshot that fails summarization.
    finalizedCursor = null;
    hydratedFromStore = false;
    skipSnapshotUntilVerified = true;
    lastSavedFinalizedBlock = 0n;
    if (cursor !== null) {
      await deps.snapshotStore?.clear?.().catch(() => undefined);
    } else {
      observedBlobEtag = null;
      clearableBlobEtag = null;
    }
    throw error;
  }

  if (cursor) {
    finalizedCursor = cursor;
    hydratedFromStore = true;
    skipSnapshotUntilVerified = false;
    await persistTransparencySnapshot(deps, cursor);
  }
  return wire;
}

export type ServedTransparencyHistory =
  | {answer: TransparencyHistoryWire; stale: false}
  | {answer: TransparencyHistoryWire; stale: true; error: unknown};

/**
 * Route-facing loader: caches finalized logs incrementally (plus optional private Blob snapshot),
 * coalesces concurrent cold requests, reuses answers for 300s, and surfaces stale fallback errors
 * explicitly so the HTTP route logs failures and shortens CDN TTL instead of re-stamping fresh TTL.
 */
export async function serveTransparencyHistory(
  depsOverride?: TransparencyHistoryDeps,
): Promise<ServedTransparencyHistory> {
  const now = depsOverride ? depsOverride.now() : Date.now();
  if (cachedAnswer && now < cachedAnswer.expiresAt) return {answer: cachedAnswer.value, stale: false};
  const staleFallback = cachedAnswer && now < cachedAnswer.staleUntil ? cachedAnswer.value : null;

  if (!answerInFlight) {
    const deps = depsOverride ?? defaultDeps();
    const pending = computeTransparencyHistory(deps).then((value) => {
      const finishedAt = deps.now();
      cachedAnswer = {
        value,
        expiresAt: finishedAt + CACHE_TTL_MS,
        staleUntil: finishedAt + STALE_IF_ERROR_MS,
      };
      return value;
    });
    answerInFlight = pending;
    void pending.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      if (answerInFlight === pending) answerInFlight = null;
    });
  }

  try {
    const answer = await answerInFlight;
    return {answer, stale: false};
  } catch (error) {
    if (staleFallback) return {answer: staleFallback, stale: true, error};
    throw error;
  }
}

/** Reads all cumulative history at one archive-RPC block and returns JSON-safe totals. */
export async function loadTransparencyHistory(
  depsOverride?: TransparencyHistoryDeps,
): Promise<TransparencyHistoryWire> {
  const served = await serveTransparencyHistory(depsOverride);
  return served.answer;
}
