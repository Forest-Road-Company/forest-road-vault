import {
  createPublicClient,
  decodeEventLog,
  encodeEventTopics,
  getAddress,
  isAddress,
  parseAbi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import {CONTRACTS, IS_MAINNET, PROTOCOL_DEPLOYMENT_BLOCK} from "@/config/contracts";
import {CANONICAL_YN_V5_VAULT_ADDRESS, POINTS_VENUES} from "@/config/pointsLeaderboard";
import {OWNER_STATUS_ABI, POINTS_ABI, POINTS_HISTORY_ABI, VAULT_POINTS_ABI} from "@/lib/abi";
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
import {
  EcvPointsIntegrityError,
  replayEcvVaultPoints,
  type EcvOwnerPoints,
  type EcvTransferEvent,
  type EcvVaultId,
  type RateEpoch,
} from "@/lib/ecvPoints";

export {EcvPointsIntegrityError};

/** A state expected to clear on its own (catching up, vault block not finalized yet). Safe to log. */
export class EcvPointsNotReadyError extends Error {
  override name = "EcvPointsNotReadyError";
}

const IMPLEMENTATION_SLOT: Hex = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const ZERO = "0x0000000000000000000000000000000000000000";
const HEX_UINT_RE = /^0x[0-9a-fA-F]+$/;
const BLOCK_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
export const BLOCK_CHUNK = 9_000n;
export const MAX_CHUNKS_PER_REQUEST = 400;
const HEADER_CONCURRENCY = 8;
const RECONCILE_BATCH = 200;
const RECONCILE_CONCURRENCY = 4;
const RECONCILE_CALLDATA_BYTES = 16_384;
export const REQUEST_BUDGET_MS = 20_000;
const REBUILD_BACKOFF_MS = 60_000;
export const LOG_RESULT_LIMIT = 1_000;
export const MAX_SPLITS_PER_RANGE = 64;
export const MAX_PARTICIPANTS = 20_000;
export const MAX_EVENTS = 200_000;
const ZERO_HELD_GRID_CHUNKS = 10;
const MAX_BLOCK_HEADER_CACHE = 10_000;
const WALLET_CACHE_TTL_MS = 180_000;
const MAX_WALLET_CACHE = 500;

export const ECV_ERC20_ABI = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "function balanceOf(address account) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
]);

export const TRANSFER_TOPIC = encodeEventTopics({abi: ECV_ERC20_ABI, eventName: "Transfer"})[0];
export const RATE_EPOCH_TOPIC = encodeEventTopics({abi: POINTS_HISTORY_ABI, eventName: "RateEpochAppended"})[0];

/** Canonical Ethereum Mainnet Equity-Carry Vaults (`frQQQ` & `frSPY`) and their Discount Hooks. */
export const CANONICAL_ECV_VAULTS: readonly {
  readonly id: EcvVaultId;
  readonly symbol: EcvVaultId;
  readonly address: Address;
  readonly fromBlock: bigint;
  readonly discountHook: Address;
}[] = Object.freeze([
  {
    id: "frQQQ",
    symbol: "frQQQ",
    address: "0x2d77c32144B60Dc816aD8630211a7ed0646F116a",
    fromBlock: 26_669_715n,
    discountHook: "0xD5cefA8ac1EC3E52c001D6E8AE4b7370c7442888",
  },
  {
    id: "frSPY",
    symbol: "frSPY",
    address: "0xFa45Fe8b5461e62EcBA976732C1Fa0de5308465c",
    fromBlock: 26_669_729n,
    discountHook: "0x95151bCc474A2d6E07e5864f71843a001F1ae888",
  },
]);

export const CANONICAL_ECV_DISCOUNT_ROUTER: Address = "0x37C4459636a9AaF4Fa82c44Aa01F661dD09A22ae";

export type EcvVaultPointsSpec = {
  readonly id: EcvVaultId;
  readonly symbol: EcvVaultId;
  readonly address: Address;
  readonly fromBlock: bigint;
};

export type EcvPointsConfig = {
  readonly vaults: readonly EcvVaultPointsSpec[];
  /** Lowercase pooled-venue addresses excluded from individual ECV point attribution (hooks, AMMs, Pendle SYs). */
  readonly excludedVenues: ReadonlySet<string>;
};

/**
 * Fail-closed feature flag for SSR (`PointsPage`) and API loaders (`ecvPointsConfig`).
 * Enabled on mainnet when unset/empty or explicitly set to `"true"`, `"1"`, or `"on"`; any other
 * non-empty value (e.g. `"false"`, `"0"`, `"off"`, `"no"`, or an incident-response typo) disables
 * ECV points cleanly.
 */
export function isEcvPointsEnabled(
  env: Record<string, string | undefined> = process.env,
  mainnet = IS_MAINNET,
): boolean {
  if (!mainnet) return false;
  const raw = env.ECV_POINTS_ENABLED?.trim().toLowerCase() ?? "";
  return raw === "" || raw === "true" || raw === "1" || raw === "on";
}

function parseExcludedAddressList(raw: string | undefined, envName: string): Address[] {
  const trimmedAll = (raw ?? "").trim();
  if (!trimmedAll) return [];
  const out: Address[] = [];
  for (const part of trimmedAll.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || !isAddress(trimmed, {strict: true}) || trimmed.toLowerCase() === ZERO) {
      throw new EcvPointsIntegrityError(`ecv points: ${envName} contains an invalid address`);
    }
    out.push(getAddress(trimmed));
  }
  return out;
}

/**
 * Resolves off-chain Equity-Carry Vault (`frQQQ` & `frSPY`) points configuration.
 * Active on mainnet by default (both vaults are live protocol-exempt on ComplianceRegistry with
 * zero on-chain `PointsModule` custody balances, re-verified on every finalized snapshot).
 * Set `ECV_POINTS_ENABLED=false` (or `0`/`off`) to disable. Set `ECV_POINTS_EXCLUDED_VENUES` to a
 * comma-separated list of additional pooled venues (e.g., future Pendle `SY-frQQQ` / `SY-frSPY`
 * contracts) so Pendle holders are credited exclusively via `pendle-points` without double-counting.
 */
export function ecvPointsConfig(
  env: Record<string, string | undefined> = process.env,
  mainnet = IS_MAINNET,
): EcvPointsConfig | null {
  if (!isEcvPointsEnabled(env, mainnet)) return null;

  const excludedVenues = new Set<string>();
  for (const v of POINTS_VENUES) excludedVenues.add(v.address.toLowerCase());
  excludedVenues.add(CANONICAL_YN_V5_VAULT_ADDRESS.toLowerCase());
  const configuredYn = ynVaultAddress(env.NEXT_PUBLIC_YN_VAULT_ADDRESS ?? "");
  if (configuredYn) excludedVenues.add(configuredYn.toLowerCase());
  for (const spec of CANONICAL_ECV_VAULTS) {
    excludedVenues.add(spec.address.toLowerCase());
    excludedVenues.add(spec.discountHook.toLowerCase());
  }
  excludedVenues.add(CANONICAL_ECV_DISCOUNT_ROUTER.toLowerCase());

  for (const addr of parseExcludedAddressList(env.POINTS_EXCLUDED_CUSTODY_VENUES, "POINTS_EXCLUDED_CUSTODY_VENUES")) {
    excludedVenues.add(addr.toLowerCase());
  }
  for (const addr of parseExcludedAddressList(env.ECV_POINTS_EXCLUDED_VENUES, "ECV_POINTS_EXCLUDED_VENUES")) {
    excludedVenues.add(addr.toLowerCase());
  }

  return {
    vaults: CANONICAL_ECV_VAULTS.map(({id, symbol, address, fromBlock}) => ({id, symbol, address, fromBlock})),
    excludedVenues,
  };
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

export type EcvPointsDeps = {
  client: PublicClient;
  config: EcvPointsConfig;
  contracts: {
    susdfr: Address;
    points: Address;
    compliance: Address;
  };
  protocolDeploymentBlock: bigint;
  now: () => number;
};

export type EcvVaultWalletPositionWire = {
  id: EcvVaultId;
  symbol: EcvVaultId;
  vaultAddress: Address;
  activeShares: string;
  points: string;
};

export type EcvWalletPointsWire =
  | {ok: true; enabled: false}
  | {
      ok: true;
      enabled: true;
      asOfBlock: string;
      totalPoints: string;
      vaults: EcvVaultWalletPositionWire[];
      excluded?: "protocol-exempt" | "jurisdiction-blocked" | "pooled-venue";
    };

export type EcvLeaderboard =
  | {enabled: false}
  | {
      enabled: true;
      asOfBlock: bigint;
      asOfTimestamp: bigint;
      points: Map<string, bigint>;
      blocked: Set<string>;
    };

type IndexedRateEpoch = RateEpoch & {blockNumber: bigint};

type VaultHistory = {
  spec: EcvVaultPointsSpec;
  events: EcvTransferEvent[];
  /** Live non-zero balances at `scannedTo` for per-chunk completeness reconciliation. */
  balances: Map<string, {owner: Address; shares: bigint}>;
  /** Every non-vault holder address ever observed up to `scannedTo` (for staggered zero-held grid checks). */
  knownHolders: Map<string, Address>;
  lastCursor: {blockNumber: bigint; logIndex: number; timestamp: bigint} | null;
  scannedTo: bigint;
};

type Snapshot = {
  asOfBlock: bigint;
  asOfTimestamp: bigint;
  byVault: Map<EcvVaultId, Map<string, EcvOwnerPoints>>;
  combinedPoints: Map<string, bigint>;
  /** Full D16 jurisdiction-blocked status for `/api/points/ecv` wallet queries. */
  blocked: Set<string>;
  /** Non-exempt, non-venue blocked wallets with raw combined ECV points > 0 for leaderboard counting. */
  leaderboardBlocked: Set<string>;
  exempt: Set<string>;
  history: History;
};

type History = {
  key: string;
  dropped: boolean;
  chainVerified: boolean;
  epochs: IndexedRateEpoch[];
  /** True only when `epochs` was populated by scanning `RateEpochAppended` logs from deployment. */
  epochsFromLogs: boolean;
  epochsScannedTo: bigint;
  vaults: Map<EcvVaultId, VaultHistory>;
  snapshot: Snapshot | null;
};

let history: History | null = null;
let rebuildAfter = 0;
let queue: Promise<unknown> = Promise.resolve();
const inflightMap = new Map<string, Promise<Snapshot>>();
const blockHeaderCache = new Map<bigint, {hash: Hex; timestamp: bigint}>();
const walletAnswerCache = new Map<string, {answer: EcvWalletPointsWire; at: number}>();
const walletAnswerInFlight = new Map<string, Promise<EcvWalletPointsWire>>();

/** Clears the per-instance cache. Tests only. */
export function resetEcvPointsCache(): void {
  history = null;
  rebuildAfter = 0;
  queue = Promise.resolve();
  inflightMap.clear();
  blockHeaderCache.clear();
  walletAnswerCache.clear();
  walletAnswerInFlight.clear();
  resetPointsWiringCache();
}

function dropHistory(deps: EcvPointsDeps, h: History): void {
  h.dropped = true;
  if (history === h) {
    history = null;
    rebuildAfter = deps.now() + REBUILD_BACKOFF_MS;
    blockHeaderCache.clear();
    walletAnswerCache.clear();
    walletAnswerInFlight.clear();
    resetPointsWiringCache();
  }
}

function historyKey(deps: EcvPointsDeps): string {
  const vaultParts = deps.config.vaults
    .map((v) => `${v.id}:${v.address.toLowerCase()}@${v.fromBlock.toString()}`)
    .join(",");
  const venues = [...deps.config.excludedVenues].sort().join(",");
  return `${deps.contracts.susdfr.toLowerCase()}|${deps.contracts.points.toLowerCase()}|${deps.contracts.compliance.toLowerCase()}|${deps.protocolDeploymentBlock.toString()}|${vaultParts}|${venues}`;
}

function hex(n: bigint): Hex {
  return `0x${n.toString(16)}`;
}

function parseHexBigInt(value: unknown, label: string): bigint {
  if (typeof value !== "string" || !HEX_UINT_RE.test(value)) {
    throw new EcvPointsIntegrityError(`ecv points: malformed hex ${label} in RPC response`);
  }
  return BigInt(value);
}

function parseSafeLogIndex(value: unknown): number {
  const raw = parseHexBigInt(value, "logIndex");
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new EcvPointsIntegrityError("ecv points: logIndex out of safe integer range");
  }
  return num;
}

function logMatchesTopic0(log: RawLog, allowedTopics: readonly Hex[]): boolean {
  if (!Array.isArray(log.topics) || log.topics.length === 0 || typeof log.topics[0] !== "string") {
    return false;
  }
  const actual = log.topics[0].toLowerCase();
  return allowedTopics.some((t) => t.toLowerCase() === actual);
}

async function mapConcurrent<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next;
      next += 1;
      out[idx] = await fn(items[idx]);
    }
  };
  await Promise.all(Array.from({length: Math.min(concurrency, items.length)}, worker));
  return out;
}

/**
 * Fetches block headers for `numbers` and returns a local Map guaranteed to contain every requested
 * block (immune to global `blockHeaderCache` FIFO eviction within a large chunk).
 */
async function fetchBlockHeaders(
  client: PublicClient,
  numbers: readonly bigint[],
): Promise<Map<bigint, {hash: Hex; timestamp: bigint}>> {
  const out = new Map<bigint, {hash: Hex; timestamp: bigint}>();
  const missing: bigint[] = [];
  for (const num of new Set(numbers)) {
    const cached = blockHeaderCache.get(num);
    if (cached) out.set(num, cached);
    else missing.push(num);
  }
  await mapConcurrent(missing, HEADER_CONCURRENCY, async (blockNumber) => {
    const block = await client.getBlock({blockNumber});
    if (block.hash === null || block.number === null || block.number !== blockNumber) {
      throw new EcvPointsIntegrityError("ecv points: RPC returned a pending or mismatched block header");
    }
    const entry = {hash: block.hash, timestamp: block.timestamp};
    out.set(blockNumber, entry);
    if (blockHeaderCache.has(blockNumber)) {
      blockHeaderCache.delete(blockNumber);
    } else if (blockHeaderCache.size >= MAX_BLOCK_HEADER_CACHE) {
      const oldest = blockHeaderCache.keys().next().value;
      if (oldest !== undefined) blockHeaderCache.delete(oldest);
    }
    blockHeaderCache.set(blockNumber, entry);
  });
  return out;
}

function validateRawLog(log: unknown, expectedAddress: string, allowedTopics: readonly Hex[], from: bigint, to: bigint): RawLog {
  if (!log || typeof log !== "object" || Array.isArray(log)) {
    throw new EcvPointsIntegrityError("ecv points: RPC returned a malformed log");
  }
  const raw = log as RawLog;
  if (raw.removed) {
    throw new EcvPointsIntegrityError("ecv points: removed log in finalized history");
  }
  if (typeof raw.address !== "string" || raw.address.toLowerCase() !== expectedAddress) {
    throw new EcvPointsIntegrityError("ecv points: RPC returned a log for an unexpected address");
  }
  if (
    !Array.isArray(raw.topics) ||
    raw.topics.some((t) => typeof t !== "string") ||
    !logMatchesTopic0(raw, allowedTopics)
  ) {
    throw new EcvPointsIntegrityError("ecv points: RPC returned a log with unexpected topics");
  }
  if (typeof raw.blockHash !== "string" || !BLOCK_HASH_RE.test(raw.blockHash)) {
    throw new EcvPointsIntegrityError("ecv points: RPC returned a malformed blockHash");
  }
  const bn = parseHexBigInt(raw.blockNumber, "blockNumber");
  parseSafeLogIndex(raw.logIndex);
  if (bn < from || bn > to) {
    throw new EcvPointsIntegrityError("ecv points: RPC returned a log outside the requested range");
  }
  return raw;
}

async function blockLogs(
  client: PublicClient,
  address: Address,
  topics: readonly Hex[],
  block: bigint,
  atLeast: number,
): Promise<RawLog[]> {
  const receipts = (await client.request({method: "eth_getBlockReceipts", params: [hex(block)]} as never)) as
    | {logs?: unknown[]}[]
    | null;
  if (!Array.isArray(receipts)) {
    throw new EcvPointsIntegrityError("ecv points: RPC eth_getBlockReceipts answer is not a list");
  }
  const out: RawLog[] = [];
  const expectedAddr = address.toLowerCase();
  for (const receipt of receipts) {
    if (!receipt || typeof receipt !== "object" || !Array.isArray(receipt.logs)) {
      throw new EcvPointsIntegrityError("ecv points: a receipt carries no log list");
    }
    for (const entry of receipt.logs) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new EcvPointsIntegrityError("ecv points: a receipt carries a malformed log");
      }
      const raw = entry as RawLog;
      if (raw.removed || parseHexBigInt(raw.blockNumber, "blockNumber") !== block) {
        throw new EcvPointsIntegrityError("ecv points: a receipt log is not from the requested block");
      }
      if (typeof raw.address !== "string" || !Array.isArray(raw.topics) || raw.topics.some((t) => typeof t !== "string")) {
        throw new EcvPointsIntegrityError("ecv points: a receipt carries a malformed log");
      }
      if (raw.address.toLowerCase() === expectedAddr && logMatchesTopic0(raw, topics)) {
        out.push(validateRawLog(raw, expectedAddr, topics, block, block));
      }
    }
  }
  if (out.length < atLeast) {
    throw new EcvPointsIntegrityError("ecv points: block receipts held fewer logs than eth_getLogs");
  }
  return out;
}

async function fetchRawLogsRange(
  client: PublicClient,
  address: Address,
  topics: readonly Hex[],
  fromBlock: bigint,
  toBlock: bigint,
  budget: {splits: number} = {splits: MAX_SPLITS_PER_RANGE},
): Promise<RawLog[]> {
  const split = async (): Promise<RawLog[]> => {
    budget.splits -= 2;
    if (budget.splits < 0) {
      throw new EcvPointsIntegrityError("ecv points: eth_getLogs exceeded maximum range split budget");
    }
    const mid = fromBlock + (toBlock - fromBlock) / 2n;
    const left = await fetchRawLogsRange(client, address, topics, fromBlock, mid, budget);
    const right = await fetchRawLogsRange(client, address, topics, mid + 1n, toBlock, budget);
    return [...left, ...right];
  };

  const filter = {
    address,
    topics: [topics.length === 1 ? topics[0] : [...topics]],
    fromBlock: hex(fromBlock),
    toBlock: hex(toBlock),
  };
  let raw: unknown;
  try {
    raw = await client.request({method: "eth_getLogs", params: [filter as never]});
  } catch (err) {
    if (!isLogSizeLimitError(err)) throw err;
    if (fromBlock === toBlock) return blockLogs(client, address, topics, fromBlock, 0);
    return split();
  }
  if (!Array.isArray(raw)) {
    throw new EcvPointsIntegrityError("ecv points: eth_getLogs returned a malformed response");
  }
  const expectedAddr = address.toLowerCase();
  const validated = raw.map((log) => validateRawLog(log, expectedAddr, topics, fromBlock, toBlock));
  if (validated.length < LOG_RESULT_LIMIT) return validated;
  if (fromBlock === toBlock) return blockLogs(client, address, topics, fromBlock, validated.length);
  return split();
}

function sortRawLogs(logs: readonly RawLog[]): RawLog[] {
  return [...logs].sort((a, b) => {
    const ba = parseHexBigInt(a.blockNumber, "blockNumber");
    const bb = parseHexBigInt(b.blockNumber, "blockNumber");
    if (ba !== bb) return ba < bb ? -1 : 1;
    return parseSafeLogIndex(a.logIndex) - parseSafeLogIndex(b.logIndex);
  });
}

function decodeTransferLog(log: RawLog, header: {hash: Hex; timestamp: bigint}): EcvTransferEvent {
  if (log.removed) {
    throw new EcvPointsIntegrityError("ecv points: removed log in finalized history");
  }
  if (log.blockHash.toLowerCase() !== header.hash.toLowerCase()) {
    throw new EcvPointsIntegrityError("ecv points: log blockHash disagreed with finalized block header");
  }
  const blockNumber = parseHexBigInt(log.blockNumber, "blockNumber");
  const logIndex = parseSafeLogIndex(log.logIndex);
  let decoded;
  try {
    decoded = decodeEventLog({
      abi: ECV_ERC20_ABI,
      topics: log.topics as [Hex, ...Hex[]],
      data: log.data,
      strict: true,
    });
  } catch {
    throw new EcvPointsIntegrityError("ecv points: malformed ERC-20 Transfer log");
  }
  if (decoded.eventName !== "Transfer") {
    throw new EcvPointsIntegrityError("ecv points: unexpected event in Transfer log filter");
  }
  return {
    blockNumber,
    logIndex,
    timestamp: header.timestamp,
    from: getAddress(decoded.args.from),
    to: getAddress(decoded.args.to),
    shares: decoded.args.value,
  };
}

async function checkLedgerWiring(
  deps: EcvPointsDeps,
  block: bigint,
  blockHash?: Hex | null,
): Promise<{epochCount: bigint; ratePerUnitDay: bigint}> {
  const {client, config, contracts} = deps;
  const cachedWiring = getVerifiedPointsModuleWiring(
    EXPECTED_CHAIN.id,
    blockHash,
    contracts.points,
    contracts.susdfr,
  );

  const vaultChecks = config.vaults.flatMap((v) => [
    {address: contracts.compliance, abi: OWNER_STATUS_ABI, functionName: "isProtocolExempt", args: [v.address]},
    {address: contracts.points, abi: POINTS_ABI, functionName: "trackedBalances", args: [v.address]},
    {address: contracts.points, abi: POINTS_ABI, functionName: "pointsOfWallet", args: [v.address]},
  ]);
  const metaChecks = [
    {address: contracts.points, abi: POINTS_ABI, functionName: "rateEpochCount"},
    {address: contracts.points, abi: POINTS_ABI, functionName: "ratePerUnitDay"},
  ];
  const expectedLen = 2 + config.vaults.length * 3;

  let results: unknown[];
  if (cachedWiring) {
    results = (await client.multicall({
      contracts: [...metaChecks, ...vaultChecks] as never,
      blockNumber: block,
      allowFailure: false,
      batchSize: RECONCILE_CALLDATA_BYTES,
    })) as unknown[];
  } else {
    const [slot, reads] = await Promise.all([
      client.getStorageAt({address: contracts.points, slot: IMPLEMENTATION_SLOT, blockNumber: block}),
      client.multicall({
        contracts: [
          {address: contracts.susdfr, abi: VAULT_POINTS_ABI, functionName: "pointsModule"},
          ...metaChecks,
          ...vaultChecks,
        ] as never,
        blockNumber: block,
        allowFailure: false,
        batchSize: RECONCILE_CALLDATA_BYTES,
      }) as Promise<unknown[]>,
    ]);
    if (!Array.isArray(reads) || reads.length !== 1 + expectedLen || typeof reads[0] !== "string") {
      throw new EcvPointsIntegrityError("ecv points: ledger wiring read returned a malformed response");
    }
    const hook = reads[0] as Address;
    const implementation = typeof slot === "string" && slot.length >= 42 ? `0x${slot.slice(-40)}` : "";
    if (!isVerifiedPointsModuleImplementation(implementation)) {
      throw new EcvPointsIntegrityError("ecv points: the PointsModule implementation changed; re-verify the mirror");
    }
    if (hook.toLowerCase() !== contracts.points.toLowerCase()) {
      throw new EcvPointsIntegrityError("ecv points: sUSDfr no longer reports this PointsModule");
    }
    setVerifiedPointsModuleWiring(EXPECTED_CHAIN.id, blockHash, contracts.points, contracts.susdfr, {
      implementation: getAddress(implementation),
    });
    results = reads.slice(1);
  }

  if (!Array.isArray(results) || results.length !== expectedLen) {
    throw new EcvPointsIntegrityError("ecv points: ledger wiring read returned the wrong number of answers");
  }
  const epochCount = results[0] as bigint;
  const ratePerUnitDay = results[1] as bigint;
  if (typeof epochCount !== "bigint" || typeof ratePerUnitDay !== "bigint" || epochCount < 1n) {
    throw new EcvPointsIntegrityError("ecv points: PointsModule reported invalid rate epoch metadata");
  }

  for (let i = 0; i < config.vaults.length; i += 1) {
    const vault = config.vaults[i];
    const base = 2 + i * 3;
    const exempt = results[base] as boolean;
    const tracked = results[base + 1] as readonly [bigint, bigint];
    const pts = results[base + 2] as bigint;
    if (exempt !== true) {
      throw new EcvPointsIntegrityError(`ecv points: ${vault.symbol} is not protocol-exempt on ComplianceRegistry`);
    }
    if (!Array.isArray(tracked) || tracked[0] !== 0n || tracked[1] !== 0n) {
      throw new EcvPointsIntegrityError(`ecv points: ${vault.symbol} has non-zero trackedBalances in PointsModule`);
    }
    if (pts !== 0n) {
      throw new EcvPointsIntegrityError(`ecv points: ${vault.symbol} has non-zero pointsOfWallet in PointsModule`);
    }
  }
  return {epochCount, ratePerUnitDay};
}

async function extendEpochs(
  deps: EcvPointsDeps,
  h: History,
  toBlock: bigint,
  expectedEpochCount: bigint,
  currentRatePerUnitDay: bigint,
  deadline: number,
): Promise<RateEpoch[]> {
  // Fast path: when only genesis epoch 0 exists on PointsModule at `toBlock`, reuse its verified rate directly.
  if (expectedEpochCount === 1n) {
    if (!h.epochsFromLogs && toBlock >= h.epochsScannedTo) {
      h.epochs = [{blockNumber: 0n, start: 0n, ratePerUnitDay: currentRatePerUnitDay}];
      h.epochsScannedTo = toBlock;
    }
    return [{start: 0n, ratePerUnitDay: currentRatePerUnitDay}];
  }

  // Multi-epoch path: scan RateEpochAppended from protocolDeploymentBlock and prove exact count + latest rate match.
  if (!h.epochsFromLogs) {
    h.epochs = [];
    h.epochsScannedTo = 0n;
    h.epochsFromLogs = true;
  }

  if (toBlock > h.epochsScannedTo) {
    let from = h.epochsScannedTo === 0n ? deps.protocolDeploymentBlock : h.epochsScannedTo + 1n;
    for (let chunks = 0; from <= toBlock; chunks += 1) {
      if (chunks >= MAX_CHUNKS_PER_REQUEST || (chunks > 0 && deps.now() > deadline)) {
        throw new EcvPointsNotReadyError("ecv points: catching up on PointsModule rate epochs");
      }
      const to = from + BLOCK_CHUNK - 1n < toBlock ? from + BLOCK_CHUNK - 1n : toBlock;
      const rawLogs = sortRawLogs(
        await fetchRawLogsRange(deps.client, deps.contracts.points, [RATE_EPOCH_TOPIC], from, to),
      );
      const uniqueBlocks = rawLogs.map((l) => parseHexBigInt(l.blockNumber, "blockNumber"));
      const headerMap = await fetchBlockHeaders(deps.client, uniqueBlocks);

      // Stage all decoded epochs for this chunk before mutating `h.epochs` atomically.
      const staged: IndexedRateEpoch[] = [];
      let prevStart = h.epochs.at(-1)?.start;
      for (const log of rawLogs) {
        let decoded;
        try {
          decoded = decodeEventLog({
            abi: POINTS_HISTORY_ABI,
            topics: log.topics as [Hex, ...Hex[]],
            data: log.data,
            strict: true,
          });
        } catch {
          throw new EcvPointsIntegrityError("ecv points: malformed RateEpochAppended log");
        }
        const bn = parseHexBigInt(log.blockNumber, "blockNumber");
        const header = headerMap.get(bn);
        if (!header || log.blockHash.toLowerCase() !== header.hash.toLowerCase()) {
          throw new EcvPointsIntegrityError("ecv points: RateEpochAppended blockHash disagreed with block header");
        }
        const expectedIdx = BigInt(h.epochs.length + staged.length);
        if (decoded.args.index !== expectedIdx) {
          throw new EcvPointsIntegrityError(
            `ecv points: expected RateEpochAppended index ${expectedIdx}, got ${decoded.args.index}`,
          );
        }
        if (prevStart !== undefined && header.timestamp < prevStart) {
          throw new EcvPointsIntegrityError("ecv points: rate epochs out of order");
        }
        prevStart = header.timestamp;
        staged.push({
          blockNumber: bn,
          start: header.timestamp,
          ratePerUnitDay: decoded.args.ratePerUnitDay,
        });
      }

      // Atomic commit of the chunk.
      for (const ep of staged) h.epochs.push(ep);
      h.epochsScannedTo = to;
      from = to + 1n;
    }
  }

  const applicable = h.epochs.filter((e) => e.blockNumber <= toBlock);
  if (BigInt(applicable.length) !== expectedEpochCount) {
    throw new EcvPointsIntegrityError(
      `ecv points: scanned ${applicable.length} rate epochs at block ${toBlock} but PointsModule reports ${expectedEpochCount}`,
    );
  }
  const latest = applicable.at(-1);
  if (!latest || latest.ratePerUnitDay !== currentRatePerUnitDay) {
    throw new EcvPointsIntegrityError("ecv points: latest scanned rate epoch disagreed with PointsModule ratePerUnitDay");
  }
  return applicable.map(({start, ratePerUnitDay}) => ({start, ratePerUnitDay}));
}

async function reconcileBalanceChecks(
  deps: EcvPointsDeps,
  spec: EcvVaultPointsSpec,
  expectedSum: bigint,
  holdersToCheck: readonly {owner: Address; expected: bigint}[],
  blockNumber: bigint,
): Promise<void> {
  const supplyReads = (await deps.client.multicall({
    contracts: [
      {address: spec.address, abi: ECV_ERC20_ABI, functionName: "totalSupply"},
      {address: spec.address, abi: ECV_ERC20_ABI, functionName: "balanceOf", args: [spec.address]},
    ] as never,
    blockNumber,
    allowFailure: false,
    batchSize: RECONCILE_CALLDATA_BYTES,
  })) as unknown;

  if (
    !Array.isArray(supplyReads) ||
    supplyReads.length !== 2 ||
    typeof supplyReads[0] !== "bigint" ||
    typeof supplyReads[1] !== "bigint"
  ) {
    throw new EcvPointsIntegrityError(`ecv points: ${spec.symbol} totalSupply reconciliation returned malformed data`);
  }
  const [totalSupply, vaultSelfBalance] = supplyReads as [bigint, bigint];

  if (expectedSum + vaultSelfBalance !== totalSupply) {
    throw new EcvPointsIntegrityError(
      `ecv points: ${spec.symbol} replayed balances + vault custody do not match totalSupply at block ${blockNumber}`,
    );
  }

  if (holdersToCheck.length === 0) return;

  const batches: {owner: Address; expected: bigint}[][] = [];
  for (let i = 0; i < holdersToCheck.length; i += RECONCILE_BATCH) {
    batches.push(holdersToCheck.slice(i, i + RECONCILE_BATCH));
  }
  await mapConcurrent(batches, RECONCILE_CONCURRENCY, async (batch) => {
    const liveBalances = (await deps.client.multicall({
      contracts: batch.map((h) => ({
        address: spec.address,
        abi: ECV_ERC20_ABI,
        functionName: "balanceOf",
        args: [h.owner],
      })) as never,
      blockNumber,
      allowFailure: false,
      batchSize: RECONCILE_CALLDATA_BYTES,
    })) as unknown;
    if (!Array.isArray(liveBalances) || liveBalances.length !== batch.length) {
      throw new EcvPointsIntegrityError(`ecv points: ${spec.symbol} balanceOf reconciliation length mismatch`);
    }
    for (let i = 0; i < batch.length; i += 1) {
      if (typeof liveBalances[i] !== "bigint" || liveBalances[i] !== batch[i].expected) {
        throw new EcvPointsIntegrityError(
          `ecv points: ${spec.symbol} holder balance mismatch at block ${blockNumber}`,
        );
      }
    }
  });
}

async function extendVaultTransfers(
  deps: EcvPointsDeps,
  vh: VaultHistory,
  toBlock: bigint,
  deadline: number,
): Promise<void> {
  if (toBlock < vh.spec.fromBlock) {
    throw new EcvPointsNotReadyError(`ecv points: ${vh.spec.symbol} deployment block is not finalized yet`);
  }
  if (toBlock <= vh.scannedTo) return;

  const vaultLower = vh.spec.address.toLowerCase();
  let from = vh.scannedTo === 0n ? vh.spec.fromBlock : vh.scannedTo + 1n;

  for (let chunks = 0; from <= toBlock; chunks += 1) {
    if (chunks >= MAX_CHUNKS_PER_REQUEST || (chunks > 0 && deps.now() > deadline)) {
      throw new EcvPointsNotReadyError(`ecv points: catching up on ${vh.spec.symbol} transfer history`);
    }
    // Align chunk ends to fixed BLOCK_CHUNK grids anchored at `fromBlock`.
    const chunkIndex = (from - vh.spec.fromBlock) / BLOCK_CHUNK + 1n;
    const alignedEnd = vh.spec.fromBlock + chunkIndex * BLOCK_CHUNK - 1n;
    const to = alignedEnd < toBlock ? alignedEnd : toBlock;
    const rawLogs = sortRawLogs(await fetchRawLogsRange(deps.client, vh.spec.address, [TRANSFER_TOPIC], from, to));
    const uniqueBlocks = rawLogs.map((l) => parseHexBigInt(l.blockNumber, "blockNumber"));
    const headerMap = await fetchBlockHeaders(deps.client, uniqueBlocks);

    // Stage decoded events, cursor, and incremental balances locally so transient errors never corrupt `vh`.
    const stagedEvents: EcvTransferEvent[] = [];
    const nextBalances = new Map(vh.balances);
    const nextKnownHolders = new Map(vh.knownHolders);
    const touched = new Map<string, Address>();
    let cursor = vh.lastCursor;

    for (const log of rawLogs) {
      const bn = parseHexBigInt(log.blockNumber, "blockNumber");
      const header = headerMap.get(bn);
      if (!header) {
        throw new EcvPointsIntegrityError("ecv points: missing block header for transfer log");
      }
      const ev = decodeTransferLog(log, header);
      if (
        cursor &&
        (ev.blockNumber < cursor.blockNumber ||
          (ev.blockNumber === cursor.blockNumber && ev.logIndex <= cursor.logIndex) ||
          ev.timestamp < cursor.timestamp)
      ) {
        throw new EcvPointsIntegrityError("ecv points: vault transfer logs out of order");
      }
      cursor = {blockNumber: ev.blockNumber, logIndex: ev.logIndex, timestamp: ev.timestamp};

      if (ev.shares === 0n) continue;
      const fromLower = ev.from.toLowerCase();
      const toLower = ev.to.toLowerCase();
      if (fromLower === toLower) continue;

      if (vh.events.length + stagedEvents.length + 1 > MAX_EVENTS) {
        throw new EcvPointsIntegrityError(`ecv points: ${vh.spec.symbol} exceeded MAX_EVENTS cap`);
      }
      stagedEvents.push(ev);

      if (fromLower !== ZERO && fromLower !== vaultLower) {
        const prev = nextBalances.get(fromLower);
        if (!prev || ev.shares > prev.shares) {
          throw new EcvPointsIntegrityError(`ecv points: ${vh.spec.symbol} transfer exceeded tracked holder balance`);
        }
        const remaining = prev.shares - ev.shares;
        if (remaining === 0n) nextBalances.delete(fromLower);
        else nextBalances.set(fromLower, {owner: prev.owner, shares: remaining});
        touched.set(fromLower, prev.owner);
      }

      if (toLower !== ZERO && toLower !== vaultLower) {
        const prev = nextBalances.get(toLower);
        nextBalances.set(toLower, {owner: ev.to, shares: (prev?.shares ?? 0n) + ev.shares});
        nextKnownHolders.set(toLower, ev.to);
        if (nextKnownHolders.size > MAX_PARTICIPANTS) {
          throw new EcvPointsIntegrityError(`ecv points: ${vh.spec.symbol} exceeded MAX_PARTICIPANTS cap`);
        }
        touched.set(toLower, ev.to);
      }
    }

    // Per-chunk completeness proof: always reconcile ALL active non-zero holders + all touched
    // holders (catching dropped peer-to-peer transfers that leave totalSupply unchanged), plus a
    // staggered 1/ZERO_HELD_GRID_CHUNKS slice of exited zero-balance holders.
    let expectedSum = 0n;
    const holdersToCheck = new Map<string, {owner: Address; expected: bigint}>();
    for (const [lower, entry] of nextBalances) {
      expectedSum += entry.shares;
      holdersToCheck.set(lower, {owner: entry.owner, expected: entry.shares});
    }
    for (const [lower, owner] of touched) {
      if (!holdersToCheck.has(lower)) {
        holdersToCheck.set(lower, {owner, expected: 0n});
      }
    }
    const phase = Number(chunkIndex % BigInt(ZERO_HELD_GRID_CHUNKS));
    let holderIdx = 0;
    for (const [lower, owner] of nextKnownHolders) {
      if (!holdersToCheck.has(lower) && holderIdx % ZERO_HELD_GRID_CHUNKS === phase) {
        holdersToCheck.set(lower, {owner, expected: 0n});
      }
      holderIdx += 1;
    }

    await reconcileBalanceChecks(deps, vh.spec, expectedSum, [...holdersToCheck.values()], to);

    // Atomic commit of the reconciled chunk.
    for (const ev of stagedEvents) vh.events.push(ev);
    vh.balances = nextBalances;
    vh.knownHolders = nextKnownHolders;
    vh.lastCursor = cursor;
    vh.scannedTo = to;
    from = to + 1n;
  }
}

async function verifyVaultCompleteness(
  deps: EcvPointsDeps,
  spec: EcvVaultPointsSpec,
  replayed: Map<string, EcvOwnerPoints>,
  blockNumber: bigint,
): Promise<void> {
  let replayedSum = 0n;
  const checks: {owner: Address; expected: bigint}[] = [];
  for (const entry of replayed.values()) {
    replayedSum += entry.activeShares;
    // Verify BOTH active holders and exited (0-share) holders at `blockNumber`.
    checks.push({owner: entry.owner, expected: entry.activeShares});
  }
  await reconcileBalanceChecks(deps, spec, replayedSum, checks, blockNumber);
}

async function readComplianceStatuses(
  deps: EcvPointsDeps,
  wallets: readonly Address[],
  blockNumber: bigint,
): Promise<{exempt: Set<string>; blocked: Set<string>}> {
  const exempt = new Set<string>();
  const blocked = new Set<string>();
  if (wallets.length === 0) return {exempt, blocked};

  const batches: Address[][] = [];
  for (let i = 0; i < wallets.length; i += RECONCILE_BATCH) {
    batches.push(wallets.slice(i, i + RECONCILE_BATCH));
  }
  await mapConcurrent(batches, RECONCILE_CONCURRENCY, async (batch) => {
    const reads = (await deps.client.multicall({
      contracts: batch.flatMap((w) => [
        {address: deps.contracts.compliance, abi: OWNER_STATUS_ABI, functionName: "isProtocolExempt", args: [w]},
        {address: deps.contracts.compliance, abi: OWNER_STATUS_ABI, functionName: "isJurisdictionBlocked", args: [w]},
      ]) as never,
      blockNumber,
      allowFailure: false,
      batchSize: RECONCILE_CALLDATA_BYTES,
    })) as unknown;
    if (!Array.isArray(reads) || reads.length !== batch.length * 2) {
      throw new EcvPointsIntegrityError("ecv points: compliance status multicall length mismatch");
    }
    for (let i = 0; i < batch.length; i += 1) {
      const isExempt = reads[i * 2];
      const isBlocked = reads[i * 2 + 1];
      if (typeof isExempt !== "boolean" || typeof isBlocked !== "boolean") {
        throw new EcvPointsIntegrityError("ecv points: compliance status multicall returned non-boolean value");
      }
      const lower = batch[i].toLowerCase();
      if (isExempt) exempt.add(lower);
      if (isBlocked) blocked.add(lower);
    }
  });
  return {exempt, blocked};
}

async function buildSnapshot(
  deps: EcvPointsDeps,
  targetBlock: {number: bigint; timestamp: bigint; hash?: Hex | null} | undefined,
  arrivedAt: number,
): Promise<Snapshot> {
  const key = historyKey(deps);
  const nowMs = deps.now();
  if (history === null && nowMs < rebuildAfter) {
    throw new EcvPointsNotReadyError("ecv points: waiting before rebuilding history after integrity reset");
  }

  let asOf: {number: bigint; timestamp: bigint; hash?: Hex | null};
  if (targetBlock) {
    asOf = targetBlock;
  } else {
    const finalized = await deps.client.getBlock({blockTag: "finalized"});
    if (finalized.number === null || finalized.hash === null) {
      throw new EcvPointsNotReadyError("ecv points: no finalized block available");
    }
    asOf = {number: finalized.number, timestamp: finalized.timestamp, hash: finalized.hash};
  }

  for (const spec of deps.config.vaults) {
    if (asOf.number < spec.fromBlock) {
      throw new EcvPointsNotReadyError(`ecv points: ${spec.symbol} deployment block is not finalized yet`);
    }
  }

  if (
    history &&
    history.key === key &&
    history.snapshot &&
    (targetBlock
      ? history.snapshot.asOfBlock === asOf.number && history.snapshot.asOfTimestamp === asOf.timestamp
      : history.snapshot.asOfBlock >= asOf.number)
  ) {
    return history.snapshot;
  }

  // Strictly monotonic forward history: only initialize when missing or config `key` changed.
  // Earlier `targetBlock` requests reuse cached monotonic history via `blockNumber <= asOf.number` slicing.
  if (!history || history.key !== key) {
    history = {
      key,
      dropped: false,
      chainVerified: false,
      epochs: [],
      epochsFromLogs: false,
      epochsScannedTo: 0n,
      vaults: new Map(
        deps.config.vaults.map((spec) => [
          spec.id,
          {
            spec,
            events: [],
            balances: new Map(),
            knownHolders: new Map(),
            lastCursor: null,
            scannedTo: 0n,
          },
        ]),
      ),
      snapshot: null,
    };
  }

  const h = history;
  const deadline = arrivedAt + REQUEST_BUDGET_MS;

  try {
    if (!h.chainVerified) {
      const chainId = await deps.client.getChainId();
      if (chainId !== EXPECTED_CHAIN.id) {
        throw new EcvPointsIntegrityError(`ecv points: RPC chainId ${chainId} does not match expected ${EXPECTED_CHAIN.id}`);
      }
      h.chainVerified = true;
    }

    const {epochCount, ratePerUnitDay} = await checkLedgerWiring(deps, asOf.number, asOf.hash);
    const epochs = await extendEpochs(deps, h, asOf.number, epochCount, ratePerUnitDay, deadline);
    for (const spec of deps.config.vaults) {
      const vh = h.vaults.get(spec.id)!;
      await extendVaultTransfers(deps, vh, asOf.number, deadline);
    }

    const byVault = new Map<EcvVaultId, Map<string, EcvOwnerPoints>>();
    const allOwnerAddresses = new Map<string, Address>();
    for (const spec of deps.config.vaults) {
      const vh = h.vaults.get(spec.id)!;
      const eventsAtBlock =
        asOf.number < vh.scannedTo ? vh.events.filter((ev) => ev.blockNumber <= asOf.number) : vh.events;
      const replayed = replayEcvVaultPoints(spec.address, eventsAtBlock, epochs, asOf.timestamp);
      await verifyVaultCompleteness(deps, spec, replayed, asOf.number);
      byVault.set(spec.id, replayed);
      for (const [lower, entry] of replayed) {
        allOwnerAddresses.set(lower, entry.owner);
      }
    }

    if (allOwnerAddresses.size > MAX_PARTICIPANTS) {
      throw new EcvPointsIntegrityError("ecv points: combined holder count exceeded MAX_PARTICIPANTS cap");
    }

    const {exempt, blocked} = await readComplianceStatuses(deps, [...allOwnerAddresses.values()], asOf.number);
    const rawCombined = new Map<string, bigint>();
    for (const replayed of byVault.values()) {
      for (const [lower, entry] of replayed) {
        if (entry.points === 0n) continue;
        rawCombined.set(lower, (rawCombined.get(lower) ?? 0n) + entry.points);
      }
    }

    const combinedPoints = new Map<string, bigint>();
    const leaderboardBlocked = new Set<string>();
    for (const [lower, pts] of rawCombined) {
      if (exempt.has(lower) || deps.config.excludedVenues.has(lower)) continue;
      if (blocked.has(lower)) {
        leaderboardBlocked.add(lower);
        continue;
      }
      combinedPoints.set(lower, pts);
    }

    const snap: Snapshot = {
      asOfBlock: asOf.number,
      asOfTimestamp: asOf.timestamp,
      byVault,
      combinedPoints,
      blocked,
      leaderboardBlocked,
      exempt,
      history: h,
    };
    // Preserve the newest finalized snapshot if this was an earlier historical targetBlock read.
    if (history === h && (!h.snapshot || asOf.number >= h.snapshot.asOfBlock)) {
      h.snapshot = snap;
    }
    return snap;
  } catch (err) {
    if (err instanceof EcvPointsIntegrityError) {
      dropHistory(deps, h);
    }
    throw err;
  }
}

async function getSnapshot(
  deps: EcvPointsDeps,
  targetBlock: {number: bigint; timestamp: bigint; hash?: Hex | null} | undefined,
  arrivedAt: number,
): Promise<Snapshot> {
  const key = historyKey(deps);
  const targetKey = `${key}:${targetBlock ? targetBlock.number.toString() : "finalized"}`;
  const existing = inflightMap.get(targetKey);
  if (existing) return existing;

  const run = queue.then(() => buildSnapshot(deps, targetBlock, arrivedAt));
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  inflightMap.set(targetKey, run);
  try {
    return await run;
  } finally {
    if (inflightMap.get(targetKey) === run) inflightMap.delete(targetKey);
  }
}

function defaultDeps(): EcvPointsDeps | null {
  const config = ecvPointsConfig();
  if (!config) return null;
  const {sUSDfr, PointsModule, ComplianceRegistry} = CONTRACTS;
  if (!sUSDfr || !PointsModule || !ComplianceRegistry) {
    throw new EcvPointsIntegrityError("ecv points: protocol addresses are not configured");
  }
  const client = createPublicClient({
    chain: EXPECTED_CHAIN,
    transport: createArchiveRpcTransport(archiveRpcUrl()),
  }) as PublicClient;
  return {
    client,
    config,
    contracts: {
      susdfr: sUSDfr,
      points: PointsModule,
      compliance: ComplianceRegistry,
    },
    protocolDeploymentBlock: PROTOCOL_DEPLOYMENT_BLOCK,
    now: () => Date.now(),
  };
}

/** One wallet's `frQQQ` & `frSPY` active shares and Forest Road Points earned on them. */
export async function loadEcvVaultPoints(
  wallet: Address,
  injected?: EcvPointsDeps,
  arrivedAt?: number,
): Promise<EcvWalletPointsWire> {
  const deps = injected ?? defaultDeps();
  if (!deps) return {ok: true, enabled: false};

  const normalized = getAddress(wallet);
  const lower = normalized.toLowerCase();
  const started = arrivedAt ?? deps.now();
  const cacheKey = `${historyKey(deps)}:${lower}`;

  if (!injected) {
    const cached = walletAnswerCache.get(cacheKey);
    if (cached && deps.now() - cached.at < WALLET_CACHE_TTL_MS) {
      return cached.answer;
    }
    const existing = walletAnswerInFlight.get(cacheKey);
    if (existing) return existing;
  }

  const compute = async (): Promise<EcvWalletPointsWire> => {
    const snap = await getSnapshot(deps, undefined, started);
    const isVenue = deps.config.excludedVenues.has(lower);
    let isExempt = snap.exempt.has(lower);
    let isBlocked = snap.blocked.has(lower);
    // If the queried wallet has never appeared in ECV transfer logs, still read its live D16 status.
    if (!isVenue && !isExempt && !isBlocked) {
      const seenInLogs = deps.config.vaults.some((v) => snap.byVault.get(v.id)?.has(lower));
      if (!seenInLogs) {
        const status = await readComplianceStatuses(deps, [normalized], snap.asOfBlock);
        isExempt = status.exempt.has(lower);
        isBlocked = status.blocked.has(lower);
      }
    }

    if (snap.history.dropped) {
      throw new EcvPointsNotReadyError("ecv points: history was reset during wallet read");
    }

    const excluded: "protocol-exempt" | "jurisdiction-blocked" | "pooled-venue" | undefined = isVenue
      ? "pooled-venue"
      : isExempt
        ? "protocol-exempt"
        : isBlocked
          ? "jurisdiction-blocked"
          : undefined;

    const vaults: EcvVaultWalletPositionWire[] = deps.config.vaults.map((spec) => {
      const pos = snap.byVault.get(spec.id)?.get(lower);
      return {
        id: spec.id,
        symbol: spec.symbol,
        vaultAddress: spec.address,
        activeShares: excluded ? "0" : (pos?.activeShares ?? 0n).toString(),
        points: excluded ? "0" : (pos?.points ?? 0n).toString(),
      };
    });

    const totalPoints = excluded ? 0n : (snap.combinedPoints.get(lower) ?? 0n);
    const answer: EcvWalletPointsWire = {
      ok: true,
      enabled: true,
      asOfBlock: snap.asOfBlock.toString(),
      totalPoints: totalPoints.toString(),
      vaults,
      ...(excluded ? {excluded} : {}),
    };

    if (!injected && history === snap.history) {
      walletAnswerCache.delete(cacheKey);
      if (walletAnswerCache.size >= MAX_WALLET_CACHE) {
        const oldest = walletAnswerCache.keys().next().value;
        if (oldest !== undefined) walletAnswerCache.delete(oldest);
      }
      walletAnswerCache.set(cacheKey, {answer, at: deps.now()});
    }
    return answer;
  };

  if (injected) return compute();
  const pending = compute();
  walletAnswerInFlight.set(cacheKey, pending);
  try {
    return await pending;
  } finally {
    if (walletAnswerInFlight.get(cacheKey) === pending) walletAnswerInFlight.delete(cacheKey);
  }
}

/** Combined `frQQQ` & `frSPY` off-chain points map for the public leaderboard at `targetBlock`. */
export async function loadEcvVaultLeaderboard(
  injected?: EcvPointsDeps,
  arrivedAt?: number,
  targetBlock?: {number: bigint; timestamp: bigint; hash?: Hex | null},
): Promise<EcvLeaderboard> {
  const deps = injected ?? defaultDeps();
  if (!deps) return {enabled: false};
  const started = arrivedAt ?? deps.now();
  const snap = await getSnapshot(deps, targetBlock, started);
  return {
    enabled: true,
    asOfBlock: snap.asOfBlock,
    asOfTimestamp: snap.asOfTimestamp,
    points: new Map(snap.combinedPoints),
    blocked: new Set(snap.leaderboardBlocked),
  };
}
