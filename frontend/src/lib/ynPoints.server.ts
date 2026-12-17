import {BlobPreconditionFailedError, del as delBlob, get as getBlob, put as putBlob} from "@vercel/blob";
import {
  createPublicClient,
  decodeEventLog,
  encodeEventTopics,
  getAddress,
  isAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import {CONTRACTS, IS_MAINNET, PROTOCOL_DEPLOYMENT_BLOCK} from "@/config/contracts";
import {OWNER_STATUS_ABI, POINTS_ABI, POINTS_HISTORY_ABI, VAULT_POINTS_ABI, YN_POINTS_ABI} from "@/lib/abi";
import {createArchiveRpcTransport, isLogSizeLimitError} from "@/lib/archiveTransport.server";
import {EXPECTED_CHAIN} from "@/lib/chain";
import {isVerifiedPointsModuleImplementation} from "@/lib/morphoPoints.server";
import {
  getVerifiedPointsModuleWiring,
  resetPointsWiringCache,
  setVerifiedPointsModuleWiring,
} from "@/lib/pointsWiringCache.server";
import {archiveRpcUrl} from "@/lib/transparencyHistory.server";
import {ynVaultAddress} from "@/lib/yieldNetworkVault";
import {isYnPointsEnabled} from "@/lib/ynPointsFlag.server";
import {
  YnPointsIntegrityError,
  replayYnVaultPoints,
  type RateEpoch,
  type YnOwnerPoints,
  type YnPositionEvent,
} from "@/lib/ynPoints";

export {YN_POINTS_ABI, YnPointsIntegrityError};

/** A state that is expected to clear on its own (catching up, vault block not finalized yet). Safe to log. */
export class YnPointsNotReadyError extends Error {
  override name = "YnPointsNotReadyError";
}

const IMPLEMENTATION_SLOT: Hex = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
export const BLOCK_CHUNK = 9_000n;
export const MAX_CHUNKS_PER_REQUEST = 400;
const HEADER_CONCURRENCY = 8;
const RECONCILE_BATCH = 200;
const RECONCILE_CONCURRENCY = 4;
const RECONCILE_CALLDATA_BYTES = 16_384;
export const REQUEST_BUDGET_MS = 20_000;
export const ZERO_HELD_GRID_CHUNKS = 16n;
const REBUILD_BACKOFF_MS = 60_000;
export const LOG_RESULT_LIMIT = 1_000;
export const MAX_SPLITS_PER_RANGE = 64;
const MAX_BLOCK_HEADER_CACHE = 5_000;
const WALLET_CACHE_TTL_MS = 180_000;
const MAX_WALLET_CACHE = 500;
const EPOCH_WAVE_CONCURRENCY = 4;
const MAX_FINALITY_SKEW_BLOCKS = 64n;

export const YN_POINTS_TOPICS = {
  Deposited: encodeEventTopics({abi: YN_POINTS_ABI, eventName: "Deposited"})[0],
  WithdrawalRequested: encodeEventTopics({abi: YN_POINTS_ABI, eventName: "WithdrawalRequested"})[0],
  DustWithdrawnAsSUSDfr: encodeEventTopics({abi: YN_POINTS_ABI, eventName: "DustWithdrawnAsSUSDfr"})[0],
} as const;

export const RATE_EPOCH_TOPIC = encodeEventTopics({abi: POINTS_HISTORY_ABI, eventName: "RateEpochAppended"})[0];

export type YnPointsConfig = {
  vault: Address;
  fromBlock: bigint;
  hasExplicitFromBlock: boolean;
};

/**
 * Resolves Yield Network Vault points configuration. Active on mainnet only when
 * `NEXT_PUBLIC_YN_VAULT_ENABLED === "true"`, `YN_POINTS_ENABLED === "true"`, the build is not
 * locked to Phase-1 pre-exemption launch (`YN_PRE_EXEMPTION_BUILD !== "true"`), and
 * `NEXT_PUBLIC_YN_VAULT_ADDRESS` is a valid EIP-55 non-zero address (`CRV-YN5-01`, `CRV-YN5-05`).
 * Optional `YN_VAULT_FROM_BLOCK` pins the deployment block for faster cold scans and creation-block
 * code verification; when omitted, scans safely from `PROTOCOL_DEPLOYMENT_BLOCK`.
 */
export function ynPointsConfig(
  env: Record<string, string | undefined> = process.env,
  mainnet = IS_MAINNET,
  defaultFromBlock: bigint = PROTOCOL_DEPLOYMENT_BLOCK,
): YnPointsConfig | null {
  if (!mainnet) return null;
  // Pass explicit empty strings so absent keys never trigger build-time default-parameter fallback.
  if (!isYnPointsEnabled(env)) return null;
  const vault = ynVaultAddress(env.NEXT_PUBLIC_YN_VAULT_ADDRESS ?? "");
  if (!vault) return null;
  const rawFrom = env.YN_VAULT_FROM_BLOCK?.trim();
  if (!rawFrom) {
    return {vault, fromBlock: defaultFromBlock, hasExplicitFromBlock: false};
  }
  if (!/^[1-9][0-9]*$/.test(rawFrom)) {
    throw new YnPointsIntegrityError("YN_VAULT_FROM_BLOCK is not a block number");
  }
  const fromBlock = BigInt(rawFrom);
  if (fromBlock < defaultFromBlock) {
    throw new YnPointsIntegrityError("YN_VAULT_FROM_BLOCK precedes protocol deployment block");
  }
  return {vault, fromBlock, hasExplicitFromBlock: true};
}

export type RawLog = {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: Hex;
  blockHash: Hex;
  logIndex: Hex;
  transactionHash: Hex;
  removed?: boolean;
};

/** Decodes one raw YieldNetworkVault log into an active-share change, or fails closed. */
export function decodeYnLog(
  log: {topics: readonly Hex[]; data: Hex; blockNumber: bigint | null; logIndex: number | null},
  timestamp: bigint,
): YnPositionEvent {
  if (log.blockNumber === null || log.logIndex === null) {
    throw new YnPointsIntegrityError("yn points: pending log in history");
  }
  let decoded;
  try {
    decoded = decodeEventLog({
      abi: YN_POINTS_ABI,
      topics: log.topics as [Hex, ...Hex[]],
      data: log.data,
      strict: true,
    });
  } catch {
    throw new YnPointsIntegrityError("yn points: the RPC returned a malformed YieldNetworkVault log");
  }
  const base = {blockNumber: log.blockNumber, logIndex: log.logIndex, timestamp};
  switch (decoded.eventName) {
    case "Deposited":
      return {...base, kind: "deposit", owner: decoded.args.depositor, shares: decoded.args.sharesOut};
    case "WithdrawalRequested":
      return {...base, kind: "withdraw", owner: decoded.args.owner, shares: decoded.args.shares};
    case "DustWithdrawnAsSUSDfr":
      return {...base, kind: "dust", owner: decoded.args.owner, shares: decoded.args.sharesOut};
  }
}

export type YnHistorySnapshot = {
  vaultFromBlock?: bigint;
  epochsScannedTo: bigint;
  epochs: RateEpoch[];
  scannedTo: bigint;
  events: YnPositionEvent[];
  owners: string[];
  balances: Array<[string, bigint]>;
};

export type YnSnapshotValidationBounds = {
  finalizedNumber: bigint;
  finalizedTimestamp: bigint;
  maxValidBlock: bigint;
  protocolDeploymentBlock?: bigint;
  minFromBlock?: bigint;
};

export type YnHistorySnapshotStore = {
  load: (expectedKey: string) => Promise<YnHistorySnapshot | null>;
  save: (
    key: string,
    snapshot: YnHistorySnapshot,
    getValidationBounds?: () => Promise<YnSnapshotValidationBounds | null>,
    isCurrent?: () => boolean,
    onBlobOwnership?: (owned: boolean) => void,
  ) => Promise<boolean | "deferred" | void>;
  clear?: () => Promise<void>;
};

export type YnPointsDeps = {
  client: PublicClient;
  config: YnPointsConfig;
  contracts: {
    usdc: Address;
    usdfr: Address;
    susdfr: Address;
    controller: Address;
    queue: Address;
    points: Address;
    compliance: Address;
    reserves: Address;
  };
  protocolDeploymentBlock: bigint;
  now: () => number;
  snapshotStore?: YnHistorySnapshotStore;
};

type Snapshot = {
  asOfBlock: bigint;
  asOfTimestamp: bigint;
  vaultFromBlock: bigint;
  totalActiveShares: bigint;
  owners: Map<string, YnOwnerPoints>;
  /** Frozen event and epoch snapshots at `asOfBlock`, immune to concurrent mutations on `history`. */
  events: readonly YnPositionEvent[];
  epochs: readonly RateEpoch[];
  rateEpochs: number;
  history: History;
};

type History = {
  key: string;
  verified: boolean;
  dropped: boolean;
  vaultFromBlock: bigint;
  hydratedFromStore: boolean;
  skippedHealthyRemoteBlob: boolean;
  needsFullReconcile: boolean;
  events: YnPositionEvent[];
  scannedTo: bigint;
  epochs: RateEpoch[];
  epochsScannedTo: bigint;
  epochsVerifiedTo: bigint;
  owners: Set<string>;
  balances: Map<string, bigint>;
  snapshot: Snapshot | null;
};

const YN_SNAPSHOT_BLOB_PATH = "yn-points/history-v1.json";
const YN_SNAPSHOT_IO_TIMEOUT_MS = 4_000;
const YN_SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;
const YN_SNAPSHOT_MAX_EVENTS = 100_000;
const YN_SNAPSHOT_MAX_EPOCHS = 10_000;
const YN_SNAPSHOT_MAX_OWNERS = 20_000;
const UINT_STR = /^(0|[1-9][0-9]*)$/;
const LOWER_ADDR = /^0x[0-9a-f]{40}$/;

async function readBoundedBlobText(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string | null> {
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
  try {
    return new TextDecoder("utf-8", {fatal: true}).decode(bytes);
  } catch {
    return null;
  }
}

function isBlobConflict(error: unknown): boolean {
  if (error instanceof BlobPreconditionFailedError) return true;
  return error instanceof Error && /already exists|precondition/i.test(error.message);
}

function validateYnSnapshotBody(
  snap: YnHistorySnapshot,
  minFromBlock?: bigint,
  maxTimestamp?: bigint,
): Map<string, bigint> | null {
  if (snap.epochsScannedTo < 0n || snap.scannedTo < 0n) return null;
  if (snap.vaultFromBlock !== undefined && snap.vaultFromBlock < 0n) return null;
  const epochsCountConsistent = snap.epochsScannedTo === 0n ? snap.epochs.length === 0 : snap.epochs.length > 0;
  if (!epochsCountConsistent) return null;
  const snapFromBlock = snap.vaultFromBlock ?? minFromBlock ?? 0n;
  if (minFromBlock !== undefined && snapFromBlock < minFromBlock) return null;
  if (snap.scannedTo !== 0n && snap.scannedTo < snapFromBlock) return null;
  if (snap.scannedTo === 0n && snap.events.length > 0) return null;

  for (let i = 0; i < snap.epochs.length; i += 1) {
    if (snap.epochs[i].start < 0n || snap.epochs[i].ratePerUnitDay < 0n) return null;
    if (maxTimestamp !== undefined && snap.epochs[i].start > maxTimestamp) return null;
    if (i > 0 && snap.epochs[i].start < snap.epochs[i - 1].start) return null;
  }

  const derivedBalances = new Map<string, bigint>();
  let prevEvent: YnPositionEvent | undefined;
  for (const event of snap.events) {
    if (
      event.shares < 0n ||
      event.timestamp < 0n ||
      !Number.isSafeInteger(event.logIndex) ||
      event.logIndex < 0
    ) {
      return null;
    }
    if (event.blockNumber < snapFromBlock || event.blockNumber > snap.scannedTo) return null;
    if (maxTimestamp !== undefined && event.timestamp > maxTimestamp) return null;
    if (
      prevEvent &&
      (event.blockNumber < prevEvent.blockNumber ||
        (event.blockNumber === prevEvent.blockNumber && event.logIndex <= prevEvent.logIndex) ||
        event.timestamp < prevEvent.timestamp)
    ) {
      return null;
    }
    prevEvent = event;
    const owner = event.owner.toLowerCase();
    const current = derivedBalances.get(owner) ?? 0n;
    const next = event.kind === "deposit" ? current + event.shares : current - event.shares;
    if (next < 0n) return null;
    derivedBalances.set(owner, next);
  }

  if (derivedBalances.size !== snap.balances.length) return null;
  const seenBalanceOwners = new Set<string>();
  for (const [owner, bal] of snap.balances) {
    if (bal < 0n || seenBalanceOwners.has(owner) || derivedBalances.get(owner) !== bal) return null;
    seenBalanceOwners.add(owner);
  }

  const ownerSet = new Set(snap.owners);
  if (ownerSet.size !== snap.owners.length || ownerSet.size !== derivedBalances.size) return null;
  for (const owner of derivedBalances.keys()) {
    if (!ownerSet.has(owner)) return null;
  }
  return derivedBalances;
}

const YN_V1_HISTORY_KEY = /^0x[0-9a-f]{40}:(0|[1-9][0-9]*):[01]:0x[0-9a-f]{40}:(0|[1-9][0-9]*)$/;

function parseYnSnapshotRecord(parsed: Record<string, unknown>, expectedKey: string): YnHistorySnapshot | null {
  if (
    parsed.version !== 1 ||
    parsed.key !== expectedKey ||
    typeof parsed.epochsScannedTo !== "string" ||
    !UINT_STR.test(parsed.epochsScannedTo) ||
    typeof parsed.scannedTo !== "string" ||
    !UINT_STR.test(parsed.scannedTo) ||
    !Array.isArray(parsed.epochs) ||
    parsed.epochs.length > YN_SNAPSHOT_MAX_EPOCHS ||
    !Array.isArray(parsed.events) ||
    parsed.events.length > YN_SNAPSHOT_MAX_EVENTS ||
    !Array.isArray(parsed.owners) ||
    parsed.owners.length > YN_SNAPSHOT_MAX_OWNERS ||
    !Array.isArray(parsed.balances) ||
    parsed.balances.length > YN_SNAPSHOT_MAX_OWNERS
  ) {
    return null;
  }
  const epochs: RateEpoch[] = [];
  for (const rawEpoch of parsed.epochs) {
    if (!rawEpoch || typeof rawEpoch !== "object" || Array.isArray(rawEpoch)) return null;
    const e = rawEpoch as Record<string, unknown>;
    if (
      typeof e.start !== "string" ||
      !UINT_STR.test(e.start) ||
      typeof e.ratePerUnitDay !== "string" ||
      !UINT_STR.test(e.ratePerUnitDay)
    ) {
      return null;
    }
    epochs.push({start: BigInt(e.start), ratePerUnitDay: BigInt(e.ratePerUnitDay)});
  }
  const events: YnPositionEvent[] = [];
  for (const rawEvent of parsed.events) {
    if (!rawEvent || typeof rawEvent !== "object" || Array.isArray(rawEvent)) return null;
    const ev = rawEvent as Record<string, unknown>;
    if (
      (ev.kind !== "deposit" && ev.kind !== "withdraw" && ev.kind !== "dust") ||
      typeof ev.blockNumber !== "string" ||
      !UINT_STR.test(ev.blockNumber) ||
      typeof ev.logIndex !== "number" ||
      !Number.isSafeInteger(ev.logIndex) ||
      ev.logIndex < 0 ||
      typeof ev.timestamp !== "string" ||
      !UINT_STR.test(ev.timestamp) ||
      typeof ev.owner !== "string" ||
      !isAddress(ev.owner) ||
      typeof ev.shares !== "string" ||
      !UINT_STR.test(ev.shares)
    ) {
      return null;
    }
    events.push({
      kind: ev.kind,
      blockNumber: BigInt(ev.blockNumber),
      logIndex: ev.logIndex,
      timestamp: BigInt(ev.timestamp),
      owner: getAddress(ev.owner),
      shares: BigInt(ev.shares),
    });
  }
  const owners: string[] = [];
  for (const owner of parsed.owners) {
    if (typeof owner !== "string" || !LOWER_ADDR.test(owner)) return null;
    owners.push(owner);
  }
  const balances: Array<[string, bigint]> = [];
  for (const entry of parsed.balances) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== "string" ||
      !LOWER_ADDR.test(entry[0]) ||
      typeof entry[1] !== "string" ||
      !UINT_STR.test(entry[1])
    ) {
      return null;
    }
    balances.push([entry[0], BigInt(entry[1])]);
  }
  let vaultFromBlock: bigint | undefined;
  if (parsed.vaultFromBlock !== undefined) {
    if (typeof parsed.vaultFromBlock !== "string" || !UINT_STR.test(parsed.vaultFromBlock)) return null;
    vaultFromBlock = BigInt(parsed.vaultFromBlock);
  }
  const snap: YnHistorySnapshot = {
    vaultFromBlock,
    epochsScannedTo: BigInt(parsed.epochsScannedTo),
    epochs,
    scannedTo: BigInt(parsed.scannedTo),
    events,
    owners,
    balances,
  };
  return validateYnSnapshotBody(snap) ? snap : null;
}

function parseYnSnapshot(text: string, expectedKey: string): YnHistorySnapshot | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parseYnSnapshotRecord(parsed as Record<string, unknown>, expectedKey);
  } catch {
    return null;
  }
}

type RemoteYnBlobInspection =
  | {kind: "unreadable-or-future"}
  | {kind: "different-key"}
  | {kind: "corrupt-v1"}
  | {kind: "match"; snapshot: YnHistorySnapshot};

function inspectRemoteYnBlob(text: string, expectedKey: string): RemoteYnBlobInspection {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {kind: "unreadable-or-future"};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {kind: "unreadable-or-future"};
  }
  const record = parsed as Record<string, unknown>;
  // Fail closed on unknown/future schema versions (e.g. version: 2 during a rolling deploy) or
  // objects without a valid string key so an older lambda never clobbers a newer format.
  if (record.version !== 1 || typeof record.key !== "string" || record.key.length === 0) {
    return {kind: "unreadable-or-future"};
  }
  if (record.key !== expectedKey) {
    if (parseYnSnapshotRecord(record, record.key)) return {kind: "different-key"};
    // Allow v5 / config cutovers to heal corrupt or legacy v4 ("surplus") v1 Blobs under a valid
    // prior v1 historyKey while still failing closed on unrelated JSON payloads.
    return YN_V1_HISTORY_KEY.test(record.key) ? {kind: "corrupt-v1"} : {kind: "unreadable-or-future"};
  }
  const snap = parseYnSnapshotRecord(record, expectedKey);
  return snap ? {kind: "match", snapshot: snap} : {kind: "corrupt-v1"};
}

/** Private Vercel Blob store for Yield Network Vault points snapshots; exported for CAS tests. */
export function blobYnHistoryStore(): YnHistorySnapshotStore | undefined {
  if (!process.env.BLOB_READ_WRITE_TOKEN) return undefined;
  return {
    async load(expectedKey: string): Promise<YnHistorySnapshot | null> {
      observedBlobEtag = null;
      clearableBlobEtag = null;
      try {
        const result = await getBlob(YN_SNAPSHOT_BLOB_PATH, {
          access: "private",
          useCache: false,
          abortSignal: AbortSignal.timeout(YN_SNAPSHOT_IO_TIMEOUT_MS),
        });
        if (!result) return null;
        if (result.statusCode !== 200 || !result.stream) return null;
        const text = await readBoundedBlobText(result.stream, YN_SNAPSHOT_MAX_BYTES);
        if (text === null) return null;
        const parsed = parseYnSnapshot(text, expectedKey);
        if (!parsed) return null;
        const etag = result.blob.etag || null;
        observedBlobEtag = etag;
        clearableBlobEtag = etag;
        return parsed;
      } catch (error) {
        const name = error instanceof Error ? error.name : "UnknownError";
        console.error(`yn.snapshot load failed: ${name}`);
        return null;
      }
    },
    async save(
      key: string,
      snapshot: YnHistorySnapshot,
      getValidationBounds?: () => Promise<YnSnapshotValidationBounds | null>,
      isCurrent?: () => boolean,
      onBlobOwnership?: (owned: boolean) => void,
    ): Promise<boolean | "deferred"> {
      if (
        snapshot.epochs.length > YN_SNAPSHOT_MAX_EPOCHS ||
        snapshot.events.length > YN_SNAPSHOT_MAX_EVENTS ||
        snapshot.owners.length > YN_SNAPSHOT_MAX_OWNERS ||
        snapshot.balances.length > YN_SNAPSHOT_MAX_OWNERS
      ) {
        console.error("yn.snapshot save skipped: entry count exceeds cap");
        return false;
      }
      const payload = JSON.stringify({
        version: 1,
        key,
        ...(snapshot.vaultFromBlock !== undefined ? {vaultFromBlock: snapshot.vaultFromBlock.toString()} : {}),
        epochsScannedTo: snapshot.epochsScannedTo.toString(),
        epochs: snapshot.epochs.map((e) => ({
          start: e.start.toString(),
          ratePerUnitDay: e.ratePerUnitDay.toString(),
        })),
        scannedTo: snapshot.scannedTo.toString(),
        events: snapshot.events.map((ev) => ({
          kind: ev.kind,
          blockNumber: ev.blockNumber.toString(),
          logIndex: ev.logIndex,
          timestamp: ev.timestamp.toString(),
          owner: ev.owner,
          shares: ev.shares.toString(),
        })),
        owners: snapshot.owners,
        balances: snapshot.balances.map(([owner, bal]) => [owner, bal.toString()]),
      });
      if (Buffer.byteLength(payload, "utf8") > YN_SNAPSHOT_MAX_BYTES) {
        console.error("yn.snapshot save skipped: payload exceeds size cap");
        return false;
      }
      const attemptPut = async (etag: string | null) =>
        putBlob(
          YN_SNAPSHOT_BLOB_PATH,
          payload,
          etag
            ? {
                access: "private",
                contentType: "application/json",
                addRandomSuffix: false,
                allowOverwrite: true,
                ifMatch: etag,
                abortSignal: AbortSignal.timeout(YN_SNAPSHOT_IO_TIMEOUT_MS),
              }
            : {
                access: "private",
                contentType: "application/json",
                addRandomSuffix: false,
                allowOverwrite: false,
                abortSignal: AbortSignal.timeout(YN_SNAPSHOT_IO_TIMEOUT_MS),
              },
        );
      const commitPut = async (etag: string | null): Promise<boolean> => {
        const saved = await attemptPut(etag);
        const newEtag = saved.etag || null;
        if (isCurrent && !isCurrent()) {
          if (etag && clearableBlobEtag === etag) clearableBlobEtag = null;
          if (etag && observedBlobEtag === etag) observedBlobEtag = null;
          if (newEtag) {
            try {
              await delBlob(YN_SNAPSHOT_BLOB_PATH, {
                ifMatch: newEtag,
                abortSignal: AbortSignal.timeout(YN_SNAPSHOT_IO_TIMEOUT_MS),
              });
            } catch (delError) {
              if (!isBlobConflict(delError)) {
                if (history === null && (lastHistoryKey === "" || lastHistoryKey === key)) {
                  observedBlobEtag = newEtag;
                  clearableBlobEtag = newEtag;
                }
                const name = delError instanceof Error ? delError.name : "UnknownError";
                console.error(`yn.snapshot zombie cleanup failed: ${name}`);
              }
            }
          }
          return false;
        }
        observedBlobEtag = newEtag;
        clearableBlobEtag = newEtag;
        onBlobOwnership?.(true);
        return true;
      };
      try {
        if (isCurrent && !isCurrent()) return false;
        return await commitPut(observedBlobEtag);
      } catch (error) {
        if (!isBlobConflict(error)) throw error;
        if (isCurrent && !isCurrent()) return false;
        // Clear superseded ETags immediately so any failed conflict branch leaves no stale ETag.
        observedBlobEtag = null;
        clearableBlobEtag = null;
        let emittedUnowned = false;
        const markUnowned = () => {
          if (!emittedUnowned) {
            emittedUnowned = true;
            onBlobOwnership?.(false);
          }
        };
        markUnowned();
        const remote = await getBlob(YN_SNAPSHOT_BLOB_PATH, {
          access: "private",
          useCache: false,
          abortSignal: AbortSignal.timeout(YN_SNAPSHOT_IO_TIMEOUT_MS),
        });
        if (isCurrent && !isCurrent()) return false;
        if (!remote) {
          try {
            return await commitPut(null);
          } catch (retryError) {
            if (isBlobConflict(retryError)) return false;
            throw retryError;
          }
        }
        if (remote.statusCode !== 200 || !remote.stream) return false;
        const freshEtag = remote.blob.etag || null;
        let text: string | null;
        try {
          text = await readBoundedBlobText(remote.stream, YN_SNAPSHOT_MAX_BYTES);
        } catch {
          // Stream timeout or transport error while inspecting the remote Blob: fail closed without
          // adopting freshEtag or overwriting an unread remote Blob.
          return false;
        }
        // Oversized (> 4 MiB) unread remote Blob: fail closed without overwriting.
        if (text === null) return false;
        const inspected = inspectRemoteYnBlob(text, key);
        // Unparseable JSON, missing key, or unknown/future schema version: fail closed.
        if (inspected.kind === "unreadable-or-future") return false;
        const remoteSnap = inspected.kind === "match" ? inspected.snapshot : null;
        let bounds: YnSnapshotValidationBounds | null = null;
        if (remoteSnap && getValidationBounds) {
          try {
            bounds = await getValidationBounds();
          } catch {
            return false;
          }
          if (bounds === null) return false;
        }
        if (isCurrent && !isCurrent()) return false;
        const remoteTrusted =
          remoteSnap !== null &&
          remoteSnap.vaultFromBlock === snapshot.vaultFromBlock &&
          (bounds === null ||
            (remoteSnap.epochsScannedTo <= bounds.maxValidBlock &&
              remoteSnap.scannedTo <= bounds.maxValidBlock &&
              (bounds.protocolDeploymentBlock === undefined ||
                remoteSnap.epochsScannedTo === 0n ||
                remoteSnap.epochsScannedTo >= bounds.protocolDeploymentBlock) &&
              validateYnSnapshotBody(
                remoteSnap,
                bounds.minFromBlock ?? snapshot.vaultFromBlock,
                remoteSnap.epochsScannedTo <= bounds.finalizedNumber && remoteSnap.scannedTo <= bounds.finalizedNumber
                  ? bounds.finalizedTimestamp
                  : undefined,
              ) !== null));
        if (remoteTrusted && remoteSnap) {
          if (remoteSnap.epochsScannedTo > observedRemoteEpochsTo) {
            observedRemoteEpochsTo = remoteSnap.epochsScannedTo;
          }
          if (remoteSnap.scannedTo > observedRemoteScannedTo) {
            observedRemoteScannedTo = remoteSnap.scannedTo;
          }
          if (
            remoteSnap.epochsScannedTo >= snapshot.epochsScannedTo &&
            remoteSnap.scannedTo >= snapshot.scannedTo
          ) {
            observedBlobEtag = freshEtag;
            clearableBlobEtag = null;
            markUnowned();
            return "deferred";
          }
          if (
            snapshot.epochsScannedTo < remoteSnap.epochsScannedTo ||
            snapshot.scannedTo < remoteSnap.scannedTo
          ) {
            observedBlobEtag = freshEtag;
            clearableBlobEtag = null;
            markUnowned();
            return false;
          }
        }
        if (!freshEtag || (isCurrent && !isCurrent())) return false;
        try {
          return await commitPut(freshEtag);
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
        await delBlob(YN_SNAPSHOT_BLOB_PATH, {
          ifMatch: etag,
          abortSignal: AbortSignal.timeout(YN_SNAPSHOT_IO_TIMEOUT_MS),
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
        console.error(`yn.snapshot clear failed: ${name}`);
      }
    },
  };
}

let history: History | null = null;
let lastHistoryKey = "";
let rebuildAfter = 0;
let skipHistorySnapshotUntilVerified = false;
let lastSavedHistoryCursor = "";
let observedBlobEtag: string | null = null;
let clearableBlobEtag: string | null = null;
let observedRemoteEpochsTo = 0n;
let observedRemoteScannedTo = 0n;
let queue: Promise<unknown> = Promise.resolve();
let inflight: {key: string; target: bigint; promise: Promise<Snapshot>} | null = null;
const blockHeaderCache = new Map<bigint, {hash: Hex; timestamp: bigint}>();
const walletAnswerCache = new Map<string, {answer: YnPointsWire; at: number}>();
const walletAnswerInFlight = new Map<string, Promise<YnPointsWire>>();

/** Clears the per-instance cache. Tests only. */
export function resetYnPointsCache(): void {
  history = null;
  lastHistoryKey = "";
  rebuildAfter = 0;
  skipHistorySnapshotUntilVerified = false;
  lastSavedHistoryCursor = "";
  observedBlobEtag = null;
  clearableBlobEtag = null;
  observedRemoteEpochsTo = 0n;
  observedRemoteScannedTo = 0n;
  queue = Promise.resolve();
  inflight = null;
  blockHeaderCache.clear();
  walletAnswerCache.clear();
  walletAnswerInFlight.clear();
  resetPointsWiringCache();
}

function historyCursorKey(h: History): string {
  return `${h.key}:${h.vaultFromBlock}:${h.epochsScannedTo}:${h.scannedTo}`;
}

async function persistHistorySnapshot(deps: YnPointsDeps, h: History): Promise<void> {
  if (!deps.snapshotStore || history !== h || (h.epochsScannedTo === 0n && h.scannedTo === 0n)) return;
  if (h.epochsScannedTo < observedRemoteEpochsTo || h.scannedTo < observedRemoteScannedTo) return;
  const cursor = historyCursorKey(h);
  if (cursor === lastSavedHistoryCursor) return;
  try {
    if (h.epochsScannedTo > 0n && h.epochsVerifiedTo < h.epochsScannedTo) {
      const count = await deps.client.readContract({
        address: deps.contracts.points,
        abi: POINTS_ABI,
        functionName: "rateEpochCount",
        blockNumber: h.epochsScannedTo,
      });
      if (count !== BigInt(h.epochs.length)) return;
      h.epochsVerifiedTo = h.epochsScannedTo;
    }
    if (history !== h) return;
    const getValidationBounds = async (): Promise<YnSnapshotValidationBounds | null> => {
      const finalized = await deps.client.getBlock({blockTag: "finalized"});
      if (finalized.number === null) return null;
      return {
        finalizedNumber: finalized.number,
        finalizedTimestamp: finalized.timestamp,
        maxValidBlock: finalized.number + MAX_FINALITY_SKEW_BLOCKS,
        protocolDeploymentBlock: deps.protocolDeploymentBlock,
        minFromBlock: deps.config.fromBlock,
      };
    };
    const saved = await deps.snapshotStore.save(
      h.key,
      {
        ...(h.vaultFromBlock > 0n ? {vaultFromBlock: h.vaultFromBlock} : {}),
        epochsScannedTo: h.epochsScannedTo,
        epochs: [...h.epochs],
        scannedTo: h.scannedTo,
        events: [...h.events],
        owners: [...h.owners],
        balances: [...h.balances.entries()],
      },
      getValidationBounds,
      () => history === h,
      (owned) => {
        h.skippedHealthyRemoteBlob = !owned;
      },
    );
    if (saved === false) return;
    if (history !== h) {
      if (saved === true && h.dropped && h.skippedHealthyRemoteBlob) {
        h.skippedHealthyRemoteBlob = false;
        await deps.snapshotStore.clear?.().catch(() => undefined);
      }
      return;
    }
    h.skippedHealthyRemoteBlob = saved === "deferred";
    lastSavedHistoryCursor = cursor;
    if (h.epochsScannedTo > observedRemoteEpochsTo) observedRemoteEpochsTo = h.epochsScannedTo;
    if (h.scannedTo > observedRemoteScannedTo) observedRemoteScannedTo = h.scannedTo;
  } catch (error) {
    const name = error instanceof Error ? error.name : "UnknownError";
    console.error(`yn.snapshot save failed: ${name}`);
  }
}

function dropHistory(deps: YnPointsDeps, h: History): boolean {
  if (history !== h) return false;
  h.dropped = true;
  history = null;
  skipHistorySnapshotUntilVerified = true;
  lastSavedHistoryCursor = "";
  observedRemoteEpochsTo = 0n;
  observedRemoteScannedTo = 0n;
  if (!clearableBlobEtag) {
    observedBlobEtag = null;
  }
  blockHeaderCache.clear();
  walletAnswerCache.clear();
  walletAnswerInFlight.clear();
  rebuildAfter = deps.now() + REBUILD_BACKOFF_MS;
  return true;
}

function historyKey(deps: YnPointsDeps): string {
  return [
    deps.config.vault.toLowerCase(),
    deps.config.fromBlock.toString(),
    deps.config.hasExplicitFromBlock ? "1" : "0",
    deps.contracts.points.toLowerCase(),
    deps.protocolDeploymentBlock.toString(),
  ].join(":");
}

function historyFor(deps: YnPointsDeps): History {
  const key = historyKey(deps);
  if (history && history.key === key) return history;
  if (deps.now() < rebuildAfter) {
    throw new YnPointsNotReadyError("yn points: rebuilding history after an integrity failure");
  }
  if (lastHistoryKey !== "" && lastHistoryKey !== key) {
    skipHistorySnapshotUntilVerified = false;
    lastSavedHistoryCursor = "";
    observedBlobEtag = null;
    clearableBlobEtag = null;
    observedRemoteEpochsTo = 0n;
    observedRemoteScannedTo = 0n;
  }
  lastHistoryKey = key;
  history = {
    key,
    verified: false,
    dropped: false,
    vaultFromBlock: deps.config.hasExplicitFromBlock ? deps.config.fromBlock : 0n,
    hydratedFromStore: false,
    skippedHealthyRemoteBlob: false,
    needsFullReconcile: false,
    events: [],
    scannedTo: 0n,
    epochs: [],
    epochsScannedTo: 0n,
    epochsVerifiedTo: 0n,
    owners: new Set(),
    balances: new Map(),
    snapshot: null,
  };
  return history;
}

function hex(n: bigint): Hex {
  return `0x${n.toString(16)}`;
}

const HEX_UINT = /^0x[0-9a-fA-F]+$/;

function parseHexBigInt(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !HEX_UINT.test(value)) {
    throw new YnPointsIntegrityError(`yn points: the RPC returned a malformed log ${field}`);
  }
  return BigInt(value);
}

function logMatchesTopics(log: RawLog, topics: (Hex | Hex[] | null)[]): boolean {
  if (!Array.isArray(log.topics)) return false;
  for (let i = 0; i < topics.length; i += 1) {
    const expected = topics[i];
    if (expected === null || expected === undefined) continue;
    const rawTopic = log.topics[i];
    if (typeof rawTopic !== "string") return false;
    const actual = rawTopic.toLowerCase();
    if (!actual) return false;
    if (Array.isArray(expected)) {
      if (!expected.some((candidate) => candidate.toLowerCase() === actual)) return false;
    } else if (expected.toLowerCase() !== actual) {
      return false;
    }
  }
  return true;
}

async function blockLogs(
  deps: YnPointsDeps,
  address: Address,
  topics: (Hex | Hex[] | null)[],
  block: bigint,
  atLeast: number,
): Promise<RawLog[]> {
  const receipts = (await deps.client.request({method: "eth_getBlockReceipts", params: [hex(block)]} as never)) as
    | {logs?: RawLog[]}[]
    | null;
  if (!Array.isArray(receipts)) {
    throw new YnPointsIntegrityError("yn points: the RPC's receipts answer is not a list");
  }
  const out: RawLog[] = [];
  const targetAddress = address.toLowerCase();
  for (const receipt of receipts) {
    if (!Array.isArray(receipt?.logs)) {
      throw new YnPointsIntegrityError("yn points: a receipt carries no log list");
    }
    for (const log of receipt.logs) {
      if (!log || typeof log !== "object") {
        throw new YnPointsIntegrityError("yn points: a receipt carries a malformed log");
      }
      if (log.removed || parseHexBigInt(log.blockNumber, "blockNumber") !== block) {
        throw new YnPointsIntegrityError("yn points: a receipt log is not from the requested block");
      }
      if (
        typeof log.address !== "string" ||
        !Array.isArray(log.topics) ||
        log.topics.some((topic) => typeof topic !== "string")
      ) {
        throw new YnPointsIntegrityError("yn points: a receipt carries a malformed log");
      }
      if (log.address.toLowerCase() === targetAddress && logMatchesTopics(log, topics)) {
        out.push(log);
      }
    }
  }
  if (out.length < atLeast) {
    throw new YnPointsIntegrityError("yn points: a block's receipts hold fewer logs than its log answer");
  }
  return out;
}

async function getLogs(
  deps: YnPointsDeps,
  address: Address,
  topics: (Hex | Hex[] | null)[],
  from: bigint,
  to: bigint,
  budget: {splits: number} = {splits: MAX_SPLITS_PER_RANGE},
): Promise<RawLog[]> {
  const split = async (): Promise<RawLog[]> => {
    budget.splits -= 2;
    if (budget.splits < 0) {
      throw new YnPointsIntegrityError(
        "yn points: the RPC refused or capped too many log ranges to prove the answer complete",
      );
    }
    const middle = from + (to - from) / 2n;
    const first = await getLogs(deps, address, topics, from, middle, budget);
    const second = await getLogs(deps, address, topics, middle + 1n, to, budget);
    return [...first, ...second];
  };
  let logs: RawLog[];
  try {
    logs = (await deps.client.request({
      method: "eth_getLogs",
      params: [{address, topics, fromBlock: hex(from), toBlock: hex(to)}],
    } as never)) as RawLog[];
  } catch (error) {
    if (!isLogSizeLimitError(error)) throw error;
    if (from === to) return blockLogs(deps, address, topics, from, 0);
    return split();
  }
  if (!Array.isArray(logs)) {
    throw new YnPointsIntegrityError("yn points: the RPC's log answer is not a list");
  }
  for (const log of logs) {
    if (!log || typeof log !== "object") {
      throw new YnPointsIntegrityError("yn points: the RPC returned a malformed log");
    }
    const n = parseHexBigInt(log.blockNumber, "blockNumber");
    if (
      log.removed ||
      n < from ||
      n > to ||
      typeof log.address !== "string" ||
      log.address.toLowerCase() !== address.toLowerCase() ||
      !logMatchesTopics(log, topics)
    ) {
      throw new YnPointsIntegrityError("yn points: the RPC returned a log outside the requested filter");
    }
  }
  if (logs.length < LOG_RESULT_LIMIT) return logs;
  if (from === to) return blockLogs(deps, address, topics, from, logs.length);
  return split();
}

async function headers(
  deps: YnPointsDeps,
  numbers: bigint[],
  useCache = true,
): Promise<Map<bigint, {hash: Hex; timestamp: bigint}>> {
  const out = new Map<bigint, {hash: Hex; timestamp: bigint}>();
  const missing: bigint[] = [];
  for (const num of new Set(numbers)) {
    const cached = useCache ? blockHeaderCache.get(num) : undefined;
    if (cached) out.set(num, cached);
    else missing.push(num);
  }
  for (let i = 0; i < missing.length; i += HEADER_CONCURRENCY) {
    const slice = missing.slice(i, i + HEADER_CONCURRENCY);
    const blocks = await Promise.all(slice.map((blockNumber) => deps.client.getBlock({blockNumber})));
    blocks.forEach((block, j) => {
      if (block.hash === null || block.number !== slice[j]) {
        throw new YnPointsIntegrityError("yn points: a pending or mismatched block in history");
      }
      const entry = {hash: block.hash, timestamp: block.timestamp};
      out.set(slice[j], entry);
      if (useCache) {
        if (blockHeaderCache.size >= MAX_BLOCK_HEADER_CACHE) {
          const oldest = blockHeaderCache.keys().next().value;
          if (oldest !== undefined) blockHeaderCache.delete(oldest);
        }
        blockHeaderCache.set(slice[j], entry);
      }
    });
  }
  return out;
}

function headerFor(map: Map<bigint, {hash: Hex; timestamp: bigint}>, log: RawLog): bigint {
  const header = map.get(parseHexBigInt(log.blockNumber, "blockNumber"));
  if (!header || typeof log.blockHash !== "string" || header.hash.toLowerCase() !== log.blockHash.toLowerCase()) {
    throw new YnPointsIntegrityError("yn points: a log's block is not the canonical block the RPC reports");
  }
  return header.timestamp;
}

function hasBytecode(code: Hex | undefined): boolean {
  return typeof code === "string" && code.length > 2;
}

/**
 * Finds the exact deployment block of `vault` in `[minBlock, maxBlock]` via binary search on
 * `eth_getCode`, proving `getCode(deployBlock - 1) == empty` and `getCode(deployBlock) != empty`.
 */
async function findVaultDeploymentBlock(
  deps: YnPointsDeps,
  minBlock: bigint,
  maxBlock: bigint,
): Promise<bigint> {
  const codeAtMax = await deps.client.getCode({address: deps.config.vault, blockNumber: maxBlock});
  if (!hasBytecode(codeAtMax)) {
    throw new YnPointsNotReadyError("yn points: the vault's deployment block is not finalized yet");
  }
  let lo = minBlock;
  let hi = maxBlock;
  while (lo < hi) {
    const mid = lo + (hi - lo) / 2n;
    const code = await deps.client.getCode({address: deps.config.vault, blockNumber: mid});
    if (hasBytecode(code)) hi = mid;
    else lo = mid + 1n;
  }
  if (lo > 0n) {
    const before = await deps.client.getCode({address: deps.config.vault, blockNumber: lo - 1n});
    if (hasBytecode(before)) {
      throw new YnPointsIntegrityError("yn points: vault was deployed before protocolDeploymentBlock");
    }
  }
  return lo;
}

async function verifyVault(deps: YnPointsDeps, h: History, block: bigint): Promise<void> {
  const {client, config, contracts} = deps;
  if ((await client.getChainId()) !== EXPECTED_CHAIN.id) {
    throw new YnPointsIntegrityError("yn points: the archive RPC serves another chain");
  }
  if (config.hasExplicitFromBlock) {
    const [before, at] = await Promise.all([
      client.getCode({address: config.vault, blockNumber: config.fromBlock - 1n}),
      client.getCode({address: config.vault, blockNumber: config.fromBlock}),
    ]);
    if (hasBytecode(before) || !hasBytecode(at)) {
      throw new YnPointsIntegrityError("yn points: YN_VAULT_FROM_BLOCK is not the vault's deployment block");
    }
    h.vaultFromBlock = config.fromBlock;
  } else {
    const hydratedFromBlock = h.vaultFromBlock;
    let resolved = 0n;
    if (hydratedFromBlock > 0n && hydratedFromBlock >= config.fromBlock && hydratedFromBlock <= block) {
      const [before, at] = await Promise.all([
        client.getCode({address: config.vault, blockNumber: hydratedFromBlock - 1n}),
        client.getCode({address: config.vault, blockNumber: hydratedFromBlock}),
      ]);
      if (!hasBytecode(before) && hasBytecode(at)) {
        resolved = hydratedFromBlock;
      }
    }
    if (resolved === 0n) {
      resolved = await findVaultDeploymentBlock(deps, config.fromBlock, block);
      if (resolved !== hydratedFromBlock && (h.scannedTo > 0n || h.epochsScannedTo > 0n)) {
        // Hydrated Blob claimed a false deployment block: discard all hydrated vault and epoch state and rebuild cleanly.
        h.events.length = 0;
        h.owners.clear();
        h.balances.clear();
        h.scannedTo = 0n;
        h.epochs.length = 0;
        h.epochsScannedTo = 0n;
        h.epochsVerifiedTo = 0n;
        h.needsFullReconcile = false;
        lastSavedHistoryCursor = "";
        observedRemoteScannedTo = 0n;
        observedRemoteEpochsTo = 0n;
      }
    }
    h.vaultFromBlock = resolved;
  }
  const bindingReads = (await client.multicall({
    contracts: (["usdc", "usdfr", "susdfr", "controller", "queue", "compliance", "reserves"] as const).map(
      (functionName) => ({address: config.vault, abi: YN_POINTS_ABI, functionName}),
    ) as never,
    blockNumber: block,
    allowFailure: false,
    batchSize: RECONCILE_CALLDATA_BYTES,
  })) as unknown[];
  if (bindingReads.length !== 7) {
    throw new YnPointsIntegrityError("yn points: vault binding read returned the wrong number of answers");
  }
  const [usdc, usdfr, susdfr, controller, queueAddr, compliance, reserves] = bindingReads as [
    Address,
    Address,
    Address,
    Address,
    Address,
    Address,
    Address,
  ];
  if (
    usdc.toLowerCase() !== contracts.usdc.toLowerCase() ||
    usdfr.toLowerCase() !== contracts.usdfr.toLowerCase() ||
    susdfr.toLowerCase() !== contracts.susdfr.toLowerCase() ||
    controller.toLowerCase() !== contracts.controller.toLowerCase() ||
    queueAddr.toLowerCase() !== contracts.queue.toLowerCase() ||
    compliance.toLowerCase() !== contracts.compliance.toLowerCase() ||
    reserves.toLowerCase() !== contracts.reserves.toLowerCase()
  ) {
    throw new YnPointsIntegrityError("yn points: configured YieldNetworkVault bindings do not match canonical protocol");
  }
}

async function checkLedgerWiring(deps: YnPointsDeps, block: bigint, blockHash?: Hex | null): Promise<void> {
  const {client, config, contracts} = deps;
  const cachedWiring = getVerifiedPointsModuleWiring(
    EXPECTED_CHAIN.id,
    blockHash,
    contracts.points,
    contracts.susdfr,
  );
  const vaultChecks = [
    {address: contracts.compliance, abi: OWNER_STATUS_ABI, functionName: "isProtocolExempt", args: [config.vault]},
    {address: contracts.points, abi: POINTS_ABI, functionName: "trackedBalances", args: [config.vault]},
    {address: contracts.points, abi: POINTS_ABI, functionName: "pointsOfWallet", args: [config.vault]},
  ];
  let vaultExempt: boolean;
  let vaultTracked: readonly [bigint, bigint];
  let vaultPoints: bigint;
  if (cachedWiring) {
    const reads = (await client.multicall({
      contracts: vaultChecks as never,
      blockNumber: block,
      allowFailure: false,
      batchSize: RECONCILE_CALLDATA_BYTES,
    })) as unknown[];
    if (reads.length !== 3) {
      throw new YnPointsIntegrityError("yn points: ledger wiring read returned the wrong number of answers");
    }
    [vaultExempt, vaultTracked, vaultPoints] = reads as [boolean, readonly [bigint, bigint], bigint];
  } else {
    const [slot, reads] = await Promise.all([
      client.getStorageAt({address: contracts.points, slot: IMPLEMENTATION_SLOT, blockNumber: block}),
      client.multicall({
        contracts: [
          {address: contracts.susdfr, abi: VAULT_POINTS_ABI, functionName: "pointsModule"},
          ...vaultChecks,
        ] as never,
        blockNumber: block,
        allowFailure: false,
        batchSize: RECONCILE_CALLDATA_BYTES,
      }) as Promise<unknown[]>,
    ]);
    if (reads.length !== 4) {
      throw new YnPointsIntegrityError("yn points: ledger wiring read returned the wrong number of answers");
    }
    const [hook, exempt, tracked, points] = reads as [
      Address,
      boolean,
      readonly [bigint, bigint],
      bigint,
    ];
    const implementation = slot ? `0x${slot.slice(-40)}` : "";
    if (!isVerifiedPointsModuleImplementation(implementation)) {
      throw new YnPointsIntegrityError("yn points: the PointsModule implementation changed; re-verify the mirror");
    }
    if (hook.toLowerCase() !== contracts.points.toLowerCase()) {
      throw new YnPointsIntegrityError("yn points: sUSDfr no longer reports this PointsModule");
    }
    setVerifiedPointsModuleWiring(EXPECTED_CHAIN.id, blockHash, contracts.points, contracts.susdfr, {
      implementation: getAddress(implementation),
    });
    vaultExempt = exempt;
    vaultTracked = tracked;
    vaultPoints = points;
  }
  if (!vaultExempt) {
    throw new YnPointsIntegrityError("yn points: YieldNetworkVault is not protocol-exempt on ComplianceRegistry");
  }
  if (vaultTracked[0] !== 0n || vaultTracked[1] !== 0n) {
    throw new YnPointsIntegrityError("yn points: YieldNetworkVault has non-zero trackedBalances in PointsModule");
  }
  if (vaultPoints !== 0n) {
    throw new YnPointsIntegrityError("yn points: YieldNetworkVault has non-zero pointsOfWallet in PointsModule");
  }
}

async function extendEpochs(deps: YnPointsDeps, h: History, toBlock: bigint, deadline: number): Promise<void> {
  let from = h.epochsScannedTo === 0n ? deps.protocolDeploymentBlock : h.epochsScannedTo + 1n;
  for (let chunks = 0; from <= toBlock; ) {
    const pastDeadline = deps.now() > deadline;
    if (chunks >= MAX_CHUNKS_PER_REQUEST || (chunks > 0 && pastDeadline)) {
      throw new YnPointsNotReadyError("yn points: catching up on rate history");
    }
    const remainingChunks = (toBlock - from) / BLOCK_CHUNK + 1n;
    const maxAllowed = MAX_CHUNKS_PER_REQUEST - chunks;
    const remainingMs = Math.max(0, deadline - deps.now());
    const budgetWave = Math.max(1, Math.floor(remainingMs / 1_000));
    const waveSize =
      !pastDeadline && remainingChunks > 4n
        ? Math.min(EPOCH_WAVE_CONCURRENCY, maxAllowed, budgetWave)
        : 1;
    const waveRanges: Array<{from: bigint; to: bigint}> = [];
    for (let i = 0; i < waveSize && from <= toBlock; i += 1) {
      const to = from + BLOCK_CHUNK - 1n < toBlock ? from + BLOCK_CHUNK - 1n : toBlock;
      waveRanges.push({from, to});
      from = to + 1n;
    }
    const waveLogs = await Promise.all(
      waveRanges.map((range) => getLogs(deps, deps.contracts.points, [RATE_EPOCH_TOPIC], range.from, range.to)),
    );
    for (let i = 0; i < waveLogs.length; i += 1) {
      const logs = waveLogs[i]
        .map((log) => ({
          log,
          blockNumber: parseHexBigInt(log.blockNumber, "blockNumber"),
          logIndex: parseHexBigInt(log.logIndex, "logIndex"),
        }))
        .sort((a, b) =>
          a.blockNumber === b.blockNumber
            ? a.logIndex < b.logIndex
              ? -1
              : a.logIndex > b.logIndex
                ? 1
                : 0
            : a.blockNumber < b.blockNumber
              ? -1
              : 1,
        );
      const map = await headers(
        deps,
        logs.map((entry) => entry.blockNumber),
      );
      const added: RateEpoch[] = [];
      let prevStart = h.epochs.at(-1)?.start;
      for (const {log} of logs) {
        let decoded;
        try {
          decoded = decodeEventLog({
            abi: POINTS_HISTORY_ABI,
            topics: log.topics as [Hex, ...Hex[]],
            data: log.data,
            strict: true,
          });
        } catch {
          throw new YnPointsIntegrityError("yn points: the RPC returned a malformed RateEpochAppended log");
        }
        if (decoded.args.index !== BigInt(h.epochs.length + added.length)) {
          throw new YnPointsIntegrityError("yn points: rate epochs are not contiguous");
        }
        const start = headerFor(map, log);
        if (prevStart !== undefined && start < prevStart) {
          throw new YnPointsIntegrityError("yn points: rate epochs out of order");
        }
        prevStart = start;
        added.push({start, ratePerUnitDay: decoded.args.ratePerUnitDay});
      }
      for (const epoch of added) h.epochs.push(epoch);
      h.epochsScannedTo = waveRanges[i].to;
      chunks += 1;
    }
  }
  if (h.epochsVerifiedTo < h.epochsScannedTo) {
    const count = await deps.client.readContract({
      address: deps.contracts.points,
      abi: POINTS_ABI,
      functionName: "rateEpochCount",
      blockNumber: h.epochsScannedTo,
    });
    if (count !== BigInt(h.epochs.length)) {
      throw new YnPointsIntegrityError("yn points: rate epoch history does not match rateEpochCount");
    }
    h.epochsVerifiedTo = h.epochsScannedTo;
  }
}

async function reconcileAt(
  deps: YnPointsDeps,
  owners: readonly string[],
  expected: (owner: string) => bigint,
  expectedTotalActiveShares: bigint,
  block: bigint,
): Promise<void> {
  // Always verify global totalActiveShares() at `block` so any completely omitted depositor fails closed.
  const totalActive = (await deps.client.readContract({
    address: deps.config.vault,
    abi: YN_POINTS_ABI,
    functionName: "totalActiveShares",
    blockNumber: block,
  })) as bigint;
  if (totalActive !== expectedTotalActiveShares) {
    throw new YnPointsIntegrityError("yn points: replayed totalActiveShares disagrees with YieldNetworkVault");
  }
  const batches: string[][] = [];
  for (let i = 0; i < owners.length; i += RECONCILE_BATCH) batches.push(owners.slice(i, i + RECONCILE_BATCH));
  for (let i = 0; i < batches.length; i += RECONCILE_CONCURRENCY) {
    await Promise.all(
      batches.slice(i, i + RECONCILE_CONCURRENCY).map(async (batch) => {
        const accounts = (await deps.client.multicall({
          contracts: batch.map((owner) => ({
            address: deps.config.vault,
            abi: YN_POINTS_ABI,
            functionName: "users" as const,
            args: [owner as Address] as const,
          })),
          blockNumber: block,
          allowFailure: false,
          batchSize: RECONCILE_CALLDATA_BYTES,
        })) as (readonly [bigint, ...unknown[]])[];
        if (accounts.length !== batch.length) {
          throw new YnPointsIntegrityError("yn points: reconcile read returned the wrong number of answers");
        }
        accounts.forEach((account, j) => {
          if (account[0] !== expected(batch[j])) {
            throw new YnPointsIntegrityError("yn points: replayed activeShares disagrees with YieldNetworkVault");
          }
        });
      }),
    );
  }
}

async function extendVaultEvents(
  deps: YnPointsDeps,
  h: History,
  toBlock: bigint,
  deadline: number,
): Promise<bigint | null> {
  const {config} = deps;
  const startBlock = h.vaultFromBlock || config.fromBlock;
  const topics = [
    YN_POINTS_TOPICS.Deposited,
    YN_POINTS_TOPICS.WithdrawalRequested,
    YN_POINTS_TOPICS.DustWithdrawnAsSUSDfr,
  ] as Hex[];
  let from = h.scannedTo === 0n ? startBlock : h.scannedTo + 1n;
  let reconciledAt: bigint | null = null;
  for (let chunks = 0; from <= toBlock; chunks += 1) {
    if (chunks >= MAX_CHUNKS_PER_REQUEST || (chunks > 0 && deps.now() > deadline)) {
      throw new YnPointsNotReadyError("yn points: catching up on vault history");
    }
    const chunk = (from - startBlock) / BLOCK_CHUNK + 1n;
    const end = startBlock + chunk * BLOCK_CHUNK - 1n;
    const to = end < toBlock ? end : toBlock;
    const logs = await getLogs(deps, config.vault, [topics], from, to);
    const map = await headers(
      deps,
      logs.map((log) => BigInt(log.blockNumber)),
    );
    const decoded = logs.map((log) => {
      const logIndexBig = parseHexBigInt(log.logIndex, "logIndex");
      const logIndex = Number(logIndexBig);
      if (!Number.isSafeInteger(logIndex)) {
        throw new YnPointsIntegrityError("yn points: the RPC returned a malformed log logIndex");
      }
      return decodeYnLog(
        {
          topics: log.topics,
          data: log.data,
          blockNumber: parseHexBigInt(log.blockNumber, "blockNumber"),
          logIndex,
        },
        headerFor(map, log),
      );
    });
    decoded.sort((a, b) =>
      a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1,
    );
    let previous = h.events.at(-1);
    for (const event of decoded) {
      if (
        previous &&
        (event.blockNumber < previous.blockNumber ||
          (event.blockNumber === previous.blockNumber && event.logIndex <= previous.logIndex) ||
          event.timestamp < previous.timestamp)
      ) {
        throw new YnPointsIntegrityError("yn points: vault history overlaps or violates chain order");
      }
      previous = event;
    }
    const balances = new Map(h.balances);
    const owners = new Set(h.owners);
    const touched = new Set<string>();
    for (const event of decoded) {
      const owner = event.owner.toLowerCase();
      const before = balances.get(owner) ?? 0n;
      const after = event.kind === "deposit" ? before + event.shares : before - event.shares;
      if (after < 0n) {
        throw new YnPointsIntegrityError("yn points: shares removed that the replay never saw deposited");
      }
      balances.set(owner, after);
      owners.add(owner);
      touched.add(owner);
    }
    let totalExpected = 0n;
    for (const bal of balances.values()) totalExpected += bal;
    const every = Number(ZERO_HELD_GRID_CHUNKS);
    const phase = Number(chunk % ZERO_HELD_GRID_CHUNKS);
    const due = [...owners].filter(
      (owner, i) => touched.has(owner) || (balances.get(owner) ?? 0n) !== 0n || i % every === phase,
    );
    await reconcileAt(deps, due, (owner) => balances.get(owner) ?? 0n, totalExpected, to);
    for (const event of decoded) h.events.push(event);
    h.owners = owners;
    h.balances = balances;
    h.scannedTo = to;
    reconciledAt = to;
    from = to + 1n;
  }
  return reconciledAt;
}

async function buildSnapshot(
  deps: YnPointsDeps,
  asOf: {number: bigint; timestamp: bigint; hash?: Hex | null},
  deadline: number,
): Promise<Snapshot> {
  const h = historyFor(deps);
  if (h.snapshot && h.snapshot.asOfBlock >= asOf.number) return h.snapshot;
  try {
    if (
      h.scannedTo === 0n &&
      h.epochsScannedTo === 0n &&
      !h.hydratedFromStore &&
      !skipHistorySnapshotUntilVerified &&
      deps.snapshotStore
    ) {
      const snap = await deps.snapshotStore.load(h.key);
      if (snap && history === h) {
        let maxAllowedTimestamp = asOf.timestamp;
        let withinFinalized = true;
        let withinSkew = true;
        if (snap.epochsScannedTo > asOf.number || snap.scannedTo > asOf.number) {
          let finalized: {number: bigint | null; timestamp: bigint};
          try {
            finalized = await deps.client.getBlock({blockTag: "finalized"});
          } catch (error) {
            observedBlobEtag = null;
            clearableBlobEtag = null;
            throw error;
          }
          if (finalized.number === null) {
            observedBlobEtag = null;
            clearableBlobEtag = null;
            throw new YnPointsNotReadyError("yn points: no finalized block");
          }
          maxAllowedTimestamp = finalized.timestamp;
          withinFinalized = snap.epochsScannedTo <= finalized.number && snap.scannedTo <= finalized.number;
          withinSkew =
            snap.epochsScannedTo <= finalized.number + MAX_FINALITY_SKEW_BLOCKS &&
            snap.scannedTo <= finalized.number + MAX_FINALITY_SKEW_BLOCKS;
        }
        const vaultFromBlockAllowed = deps.config.hasExplicitFromBlock
          ? snap.vaultFromBlock === undefined || snap.vaultFromBlock === deps.config.fromBlock
          : snap.scannedTo === 0n || snap.vaultFromBlock !== undefined;
        const epochsFloorOk = snap.epochsScannedTo === 0n || snap.epochsScannedTo >= deps.protocolDeploymentBlock;
        const derivedBalances =
          vaultFromBlockAllowed && epochsFloorOk
            ? validateYnSnapshotBody(snap, deps.config.fromBlock, withinFinalized ? maxAllowedTimestamp : undefined)
            : null;
        if (derivedBalances && history === h) {
          if (withinFinalized) {
            h.hydratedFromStore = true;
            if (snap.epochsScannedTo > observedRemoteEpochsTo) observedRemoteEpochsTo = snap.epochsScannedTo;
            if (snap.scannedTo > observedRemoteScannedTo) observedRemoteScannedTo = snap.scannedTo;
            if (!deps.config.hasExplicitFromBlock && snap.vaultFromBlock !== undefined) {
              h.vaultFromBlock = snap.vaultFromBlock;
            }
            for (const epoch of snap.epochs) h.epochs.push(epoch);
            h.epochsScannedTo = snap.epochsScannedTo;
            h.epochsVerifiedTo = 0n;
            for (const event of snap.events) h.events.push(event);
            for (const owner of snap.owners) h.owners.add(owner);
            for (const [owner, bal] of derivedBalances) h.balances.set(owner, bal);
            h.scannedTo = snap.scannedTo;
            h.needsFullReconcile = true;
            lastSavedHistoryCursor = historyCursorKey(h);
          } else if (withinSkew) {
            // Valid newer Blob from a sibling lambda within normal finality skew: do not hydrate past
            // our replica's finalized head, record its cursors so we never clobber it backwards, and
            // never clear this untouched sibling Blob if our local cold scan hits an RPC error.
            h.hydratedFromStore = true;
            h.skippedHealthyRemoteBlob = true;
            clearableBlobEtag = null;
            if (snap.epochsScannedTo > observedRemoteEpochsTo) observedRemoteEpochsTo = snap.epochsScannedTo;
            if (snap.scannedTo > observedRemoteScannedTo) observedRemoteScannedTo = snap.scannedTo;
          } else {
            h.hydratedFromStore = true;
            observedBlobEtag = null;
            clearableBlobEtag = null;
          }
        } else {
          h.hydratedFromStore = true;
          observedBlobEtag = null;
          clearableBlobEtag = null;
        }
      }
    }
    let target = asOf;
    const maxScanned = h.scannedTo > h.epochsScannedTo ? h.scannedTo : h.epochsScannedTo;
    if (maxScanned > target.number) {
      const targetHeaders = await headers(deps, [maxScanned]);
      const header = targetHeaders.get(maxScanned);
      if (!header) throw new YnPointsIntegrityError("yn points: missing canonical block header");
      target = {number: maxScanned, timestamp: header.timestamp, hash: header.hash};
    }
    if (h.verified && h.vaultFromBlock > 0n && target.number < h.vaultFromBlock) {
      throw new YnPointsNotReadyError("yn points: the vault's deployment block is not finalized yet");
    }
    if (!h.verified) {
      await verifyVault(deps, h, target.number);
      h.verified = true;
    }
    await checkLedgerWiring(deps, target.number, target.hash);
    await extendEpochs(deps, h, target.number, deadline);
    if (h.epochsScannedTo > 0n) h.hydratedFromStore = true;
    const reconciledAt = await extendVaultEvents(deps, h, target.number, deadline);
    if (h.scannedTo > 0n) h.hydratedFromStore = true;
    const owners = replayYnVaultPoints(h.events, h.epochs, target.timestamp);
    let totalActiveShares = 0n;
    for (const entry of owners.values()) totalActiveShares += entry.activeShares;
    if (h.needsFullReconcile || reconciledAt !== target.number) {
      await reconcileAt(deps, [...h.owners], (owner) => owners.get(owner)?.activeShares ?? 0n, totalActiveShares, target.number);
      h.needsFullReconcile = false;
    }
    if (history !== h) {
      throw new YnPointsNotReadyError("yn points: history was reset during snapshot build");
    }
    skipHistorySnapshotUntilVerified = false;
    await persistHistorySnapshot(deps, h);
    if (history !== h) {
      throw new YnPointsNotReadyError("yn points: history was reset during snapshot build");
    }
    h.snapshot = {
      asOfBlock: target.number,
      asOfTimestamp: target.timestamp,
      vaultFromBlock: h.vaultFromBlock,
      totalActiveShares,
      owners,
      events: [...h.events],
      epochs: [...h.epochs],
      rateEpochs: h.epochs.length,
      history: h,
    };
    return h.snapshot;
  } catch (error) {
    if (error instanceof YnPointsNotReadyError && history === h) {
      await persistHistorySnapshot(deps, h);
    } else if (error instanceof YnPointsIntegrityError) {
      if (dropHistory(deps, h) && !h.skippedHealthyRemoteBlob) {
        await deps.snapshotStore?.clear?.().catch(() => undefined);
      }
    }
    throw error;
  }
}

function snapshotAt(
  deps: YnPointsDeps,
  asOf: {number: bigint; timestamp: bigint; hash?: Hex | null},
  deadline: number,
): Promise<Snapshot> {
  const key = historyKey(deps);
  const current = history && history.key === key ? history.snapshot : null;
  if (current && current.asOfBlock >= asOf.number) return Promise.resolve(current);
  if (inflight && inflight.key === key && inflight.target >= asOf.number) return inflight.promise;
  const run = () => buildSnapshot(deps, asOf, deadline);
  const promise = queue.then(run, run);
  queue = promise.catch(() => undefined);
  const entry = {key, target: asOf.number, promise};
  inflight = entry;
  void promise
    .catch(() => undefined)
    .finally(() => {
      if (inflight === entry) inflight = null;
    });
  return promise;
}

function defaultDeps(): YnPointsDeps | null {
  const config = ynPointsConfig();
  if (!config) return null;
  const {USDC, USDfr, sUSDfr, MintRedeemController, RedemptionQueue, PointsModule, ComplianceRegistry, ReserveManager} =
    CONTRACTS;
  if (
    !USDC ||
    !USDfr ||
    !sUSDfr ||
    !MintRedeemController ||
    !RedemptionQueue ||
    !PointsModule ||
    !ComplianceRegistry ||
    !ReserveManager
  ) {
    throw new YnPointsIntegrityError("yn points: protocol addresses are not configured");
  }
  const client = createPublicClient({
    chain: EXPECTED_CHAIN,
    transport: createArchiveRpcTransport(archiveRpcUrl()),
  }) as PublicClient;
  return {
    client,
    config,
    contracts: {
      usdc: USDC,
      usdfr: USDfr,
      susdfr: sUSDfr,
      controller: MintRedeemController,
      queue: RedemptionQueue,
      points: PointsModule,
      compliance: ComplianceRegistry,
      reserves: ReserveManager,
    },
    protocolDeploymentBlock: PROTOCOL_DEPLOYMENT_BLOCK,
    now: () => Date.now(),
    snapshotStore: blobYnHistoryStore(),
  };
}

export type YnPointsWire =
  | {ok: true; enabled: false}
  | {
      ok: true;
      enabled: true;
      vault: Address;
      asOfBlock: string;
      asOfTimestamp: string;
      wallet: Address;
      activeShares: string;
      rateEpochs: number;
      points: string;
      excluded?: "protocol-exempt" | "jurisdiction-blocked";
    };

/**
 * One wallet's active sUSDfr shares in YieldNetworkVault and the participation points earned on
 * them under the canonical PointsModule share formula, verified at the newest finalized block.
 */
export async function loadYnVaultPoints(
  wallet: Address,
  injected?: YnPointsDeps,
  arrivedAt?: number,
  options?: {useWalletCache?: boolean},
): Promise<YnPointsWire> {
  const deps = injected ?? defaultDeps();
  if (!deps) return {ok: true, enabled: false};
  const deadline = (arrivedAt ?? deps.now()) + REQUEST_BUDGET_MS;
  const useWalletCache = options?.useWalletCache ?? injected === undefined;
  const cacheKey = `${historyKey(deps)}:${wallet.toLowerCase()}`;
  if (useWalletCache) {
    const cached = walletAnswerCache.get(cacheKey);
    if (cached && deps.now() - cached.at < WALLET_CACHE_TTL_MS) return cached.answer;
    const pending = walletAnswerInFlight.get(cacheKey);
    if (pending) return pending;
  }

  let snapshotHistory: History | null = null;
  const compute = async (): Promise<YnPointsWire> => {
    const finalized = await deps.client.getBlock({blockTag: "finalized"});
    if (finalized.number === null) throw new YnPointsNotReadyError("yn points: no finalized block");
    if (finalized.number < deps.config.fromBlock) {
      throw new YnPointsNotReadyError("yn points: the vault's deployment block is not finalized yet");
    }
    const snapshot = await snapshotAt(
      deps,
      {number: finalized.number, timestamp: finalized.timestamp, hash: finalized.hash},
      deadline,
    );
    snapshotHistory = snapshot.history;
    const block = snapshot.asOfBlock;
    const owner = wallet.toLowerCase();
    const reads = (await deps.client.multicall({
      contracts: [
        {address: deps.config.vault, abi: YN_POINTS_ABI, functionName: "users", args: [wallet]},
        {address: deps.config.vault, abi: YN_POINTS_ABI, functionName: "totalActiveShares"},
        {address: deps.contracts.compliance, abi: OWNER_STATUS_ABI, functionName: "isProtocolExempt", args: [wallet]},
        {address: deps.contracts.compliance, abi: OWNER_STATUS_ABI, functionName: "isJurisdictionBlocked", args: [wallet]},
      ] as never,
      blockNumber: block,
      allowFailure: false,
      batchSize: RECONCILE_CALLDATA_BYTES,
    })) as unknown[];
    if (reads.length !== 4) {
      throw new YnPointsIntegrityError("yn points: wallet read returned the wrong number of answers");
    }
    const [account, totalActive, exempt, blocked] = reads as [
      readonly [bigint, ...unknown[]],
      bigint,
      boolean,
      boolean,
    ];
    const mine = snapshot.owners.get(owner);
    const activeShares = mine?.activeShares ?? 0n;
    if (account[0] !== activeShares || totalActive !== snapshot.totalActiveShares) {
      if (dropHistory(deps, snapshot.history) && !snapshot.history.skippedHealthyRemoteBlob) {
        await deps.snapshotStore?.clear?.().catch(() => undefined);
      }
      throw new YnPointsIntegrityError("yn points: replayed activeShares disagrees with YieldNetworkVault");
    }
    if (snapshot.history.dropped) {
      throw new YnPointsNotReadyError("yn points: history was reset during wallet read");
    }
    const base = {
      ok: true as const,
      enabled: true as const,
      vault: deps.config.vault,
      asOfBlock: block.toString(),
      asOfTimestamp: snapshot.asOfTimestamp.toString(),
      wallet,
      activeShares: activeShares.toString(),
      rateEpochs: snapshot.rateEpochs,
    };
    if (exempt) return {...base, points: "0", excluded: "protocol-exempt"};
    if (blocked) return {...base, points: "0", excluded: "jurisdiction-blocked"};
    return {...base, points: (mine?.points ?? 0n).toString()};
  };

  if (!useWalletCache) return compute();
  const promise = compute()
    .then((answer) => {
      if (snapshotHistory !== null && history === snapshotHistory) {
        walletAnswerCache.delete(cacheKey);
        if (walletAnswerCache.size >= MAX_WALLET_CACHE) {
          const oldest = walletAnswerCache.keys().next().value;
          if (oldest !== undefined) walletAnswerCache.delete(oldest);
        }
        walletAnswerCache.set(cacheKey, {answer, at: deps.now()});
      }
      return answer;
    })
    .finally(() => {
      if (walletAnswerInFlight.get(cacheKey) === promise) walletAnswerInFlight.delete(cacheKey);
    });
  walletAnswerInFlight.set(cacheKey, promise);
  return promise;
}

/** Every credited depositor's Yield Network Vault points at one finalized block, for the leaderboard. */
export type YnLeaderboard =
  | {enabled: false}
  | {
      enabled: true;
      asOfBlock: bigint;
      asOfTimestamp: bigint;
      /** Lowercase depositors credited with more than zero points. */
      points: Map<string, bigint>;
      /** Lowercase non-exempt jurisdiction-blocked depositors who otherwise accrued >0 YN points. */
      blocked?: Set<string>;
    };

const OWNER_READS = 3;

/**
 * Every Yield Network Vault depositor's participation points at one finalized block.
 * When `targetBlock` is supplied (by the main leaderboard, so on-chain, Morpho, and YN align on
 * one block), replays events up to `targetBlock.number` and verifies `users(owner).activeShares`
 * and `totalActiveShares()` directly at `targetBlock.number`.
 */
export async function loadYnVaultLeaderboard(
  injected?: YnPointsDeps,
  arrivedAt?: number,
  targetBlock?: {number: bigint; timestamp: bigint; hash?: Hex | null},
): Promise<YnLeaderboard> {
  const deps = injected ?? defaultDeps();
  if (!deps) return {enabled: false};
  const deadline = (arrivedAt ?? deps.now()) + REQUEST_BUDGET_MS;
  let asOf: {number: bigint; timestamp: bigint; hash?: Hex | null};
  if (targetBlock) {
    asOf = targetBlock;
  } else {
    const finalized = await deps.client.getBlock({blockTag: "finalized"});
    if (finalized.number === null) throw new YnPointsNotReadyError("yn points: no finalized block");
    asOf = {number: finalized.number, timestamp: finalized.timestamp, hash: finalized.hash};
  }
  if (asOf.number < deps.config.fromBlock) {
    throw new YnPointsNotReadyError("yn points: the vault's deployment block is not finalized yet");
  }
  const snapshot = await snapshotAt(deps, asOf, deadline);
  const block = targetBlock ? asOf.number : snapshot.asOfBlock;
  const timestamp = targetBlock ? asOf.timestamp : snapshot.asOfTimestamp;
  if (block < snapshot.vaultFromBlock) {
    throw new YnPointsNotReadyError("yn points: the vault's deployment block is not finalized yet");
  }

  let ownersMap: Map<string, YnOwnerPoints>;
  if (snapshot.asOfBlock === block) {
    ownersMap = snapshot.owners;
  } else {
    // History already scanned past `targetBlock.number`; slice immutable snapshot arrays cleanly to `block`.
    const eventsUpTo = snapshot.events.filter((ev) => ev.blockNumber <= block);
    const epochsUpTo = snapshot.epochs.filter((ep) => ep.start <= timestamp);
    ownersMap = replayYnVaultPoints(eventsUpTo, epochsUpTo, timestamp);
    await checkLedgerWiring(deps, block, asOf.hash);
  }

  const owners = [...ownersMap.values()];
  let totalExpected = 0n;
  for (const entry of owners) totalExpected += entry.activeShares;
  const totalActive = (await deps.client.readContract({
    address: deps.config.vault,
    abi: YN_POINTS_ABI,
    functionName: "totalActiveShares",
    blockNumber: block,
  })) as bigint;
  if (totalActive !== totalExpected) {
    if (dropHistory(deps, snapshot.history) && !snapshot.history.skippedHealthyRemoteBlob) {
      await deps.snapshotStore?.clear?.().catch(() => undefined);
    }
    throw new YnPointsIntegrityError("yn points: replayed totalActiveShares disagrees with YieldNetworkVault");
  }

  const points = new Map<string, bigint>();
  const blockedWallets = new Set<string>();
  const batches: YnOwnerPoints[][] = [];
  for (let i = 0; i < owners.length; i += RECONCILE_BATCH) {
    batches.push(owners.slice(i, i + RECONCILE_BATCH));
  }
  for (let i = 0; i < batches.length; i += RECONCILE_CONCURRENCY) {
    const wave = batches.slice(i, i + RECONCILE_CONCURRENCY);
    const waveResults = await Promise.all(
      wave.map(async (batch) => {
        const calls = batch.flatMap((entry) => {
          const owner = entry.owner as Address;
          return [
            {address: deps.config.vault, abi: YN_POINTS_ABI, functionName: "users", args: [owner]},
            {address: deps.contracts.compliance, abi: OWNER_STATUS_ABI, functionName: "isProtocolExempt", args: [owner]},
            {address: deps.contracts.compliance, abi: OWNER_STATUS_ABI, functionName: "isJurisdictionBlocked", args: [owner]},
          ];
        });
        const reads = (await deps.client.multicall({
          contracts: calls as never,
          blockNumber: block,
          allowFailure: false,
          batchSize: RECONCILE_CALLDATA_BYTES,
        })) as unknown[];
        if (reads.length !== batch.length * OWNER_READS) {
          throw new YnPointsIntegrityError("yn points: a leaderboard read returned the wrong number of answers");
        }
        return {batch, reads};
      }),
    );
    for (const {batch, reads} of waveResults) {
      for (let j = 0; j < batch.length; j += 1) {
        const entry = batch[j]!;
        const [account, exempt, blocked] = reads.slice(j * OWNER_READS, (j + 1) * OWNER_READS) as [
          readonly [bigint, ...unknown[]],
          boolean,
          boolean,
        ];
        if (account[0] !== entry.activeShares) {
          if (dropHistory(deps, snapshot.history) && !snapshot.history.skippedHealthyRemoteBlob) {
            await deps.snapshotStore?.clear?.().catch(() => undefined);
          }
          throw new YnPointsIntegrityError("yn points: replayed activeShares disagrees with YieldNetworkVault");
        }
        if (exempt) continue;
        if (blocked) {
          if (entry.points > 0n) blockedWallets.add(entry.owner.toLowerCase());
          continue;
        }
        if (entry.points > 0n) points.set(entry.owner.toLowerCase(), entry.points);
      }
    }
  }
  if (snapshot.history.dropped) {
    throw new YnPointsNotReadyError("yn points: history was reset during leaderboard read");
  }
  return {enabled: true, asOfBlock: block, asOfTimestamp: timestamp, points, blocked: blockedWallets};
}
