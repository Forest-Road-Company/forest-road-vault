import {createPublicClient, parseAbi} from "viem";
import {
  CONTRACTS,
  IS_MAINNET,
  RPC_PROXY_MODE,
  RPC_URL,
  SUPPORTS_VAULT_FEE_ACCOUNTING,
} from "@/config/contracts";
import {BRIDGE_ABI, RESERVES_ABI, VAULT_ABI, WATERFALL_ABI} from "@/lib/abi";
import {createArchiveRpcTransport} from "@/lib/archiveTransport.server";
import {decodeFacilityEconomics, resolveFacilityPrincipal, type OutstandingLoan} from "@/lib/book";
import {EXPECTED_CHAIN} from "@/lib/chain";
import {computeLiveVaultYield, type LiveVaultYieldWire} from "@/lib/liveYield";
import {isPrivateOrReservedHost} from "@/lib/serverHostGuard.server";

const CACHE_TTL_MS = 300_000;
const STALE_IF_ERROR_MS = 600_000;
const MAX_SERVER_FACILITIES = 1_000;
const LIVE_YIELD_MULTICALL_BATCH_SIZE = 16_384;
const MULTICALL3_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
const MULTICALL3_BLOCK_ABI = parseAbi(["function getBlockNumber() view returns (uint256 blockNumber)"]);
const MAX_VERIFIED_CHAIN_ENTRIES = 64;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const verifiedLiveYieldChainByUrl = new Set<string>();

/**
 * Resolves the server-side RPC URL for `/api/yield` (current-block multicall reads only).
 * Prefers `RPC_PROXY_UPSTREAM_URL`, then `ETHEREUM_ARCHIVE_RPC_URL`, then non-proxy `RPC_URL`
 * on non-mainnet builds. Never reads from `/api/rpc` relative paths and validates HTTPS/host safety.
 */
export function liveYieldRpcUrl(): string {
  const configured =
    process.env.RPC_PROXY_UPSTREAM_URL?.trim() ||
    process.env.ETHEREUM_ARCHIVE_RPC_URL?.trim() ||
    "";
  if (!configured && !IS_MAINNET && RPC_PROXY_MODE) {
    throw new Error("RPC_PROXY_UPSTREAM_URL or ETHEREUM_ARCHIVE_RPC_URL is required in proxy mode");
  }
  const value = configured || (IS_MAINNET ? "" : RPC_URL);
  if (!value) {
    throw new Error("RPC_PROXY_UPSTREAM_URL or ETHEREUM_ARCHIVE_RPC_URL is required on mainnet");
  }
  const url = new URL(value);
  if (url.hostname.endsWith(".")) {
    throw new Error("live yield RPC hostname must not end with a trailing dot");
  }
  const isLoopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  if (IS_MAINNET) {
    if (url.protocol !== "https:") throw new Error("live yield RPC must use HTTPS on mainnet");
    if (isPrivateOrReservedHost(url.hostname)) {
      throw new Error("live yield RPC must not target loopback or private hosts on mainnet");
    }
  } else if (url.protocol === "http:") {
    if (!isLoopback) throw new Error("live yield RPC must use HTTPS or loopback HTTP");
  } else if (url.protocol === "https:") {
    if (!isLoopback && isPrivateOrReservedHost(url.hostname)) {
      throw new Error("live yield RPC must not target private or reserved hosts");
    }
  } else {
    throw new Error("live yield RPC must use HTTPS or loopback HTTP");
  }
  if (url.username || url.password) throw new Error("live yield RPC must not contain URL credentials");
  if (url.hash) throw new Error("live yield RPC must not contain a URL fragment");
  return url.toString();
}

export interface LiveYieldDeps {
  readonly now: () => number;
  readonly readSnapshot: () => Promise<LiveVaultYieldWire>;
}

async function readLiveVaultYieldFromChain(now: () => number): Promise<LiveVaultYieldWire> {
  if (!CONTRACTS.ClaimBridge || !CONTRACTS.ReserveManager || !CONTRACTS.WaterfallEngine || !CONTRACTS.sUSDfr) {
    throw new Error("Protocol contract addresses are not configured");
  }
  const rpcUrl = liveYieldRpcUrl();
  const client = createPublicClient({
    chain: EXPECTED_CHAIN,
    transport: createArchiveRpcTransport(rpcUrl),
  });
  const chainCacheKey = `${EXPECTED_CHAIN.id}:${rpcUrl}`;
  if (!verifiedLiveYieldChainByUrl.has(chainCacheKey)) {
    const chainId = await client.getChainId();
    if (chainId !== EXPECTED_CHAIN.id) {
      throw new Error(`Live yield RPC chain mismatch: expected ${EXPECTED_CHAIN.id}, got ${chainId}`);
    }
    if (verifiedLiveYieldChainByUrl.size >= MAX_VERIFIED_CHAIN_ENTRIES) {
      verifiedLiveYieldChainByUrl.clear();
    }
    verifiedLiveYieldChainByUrl.add(chainCacheKey);
  }

  // Multicall #1: atomic block number + summary protocol & vault parameters in 1 eth_call
  const summaryContracts = [
    {address: MULTICALL3_ADDRESS, abi: MULTICALL3_BLOCK_ABI, functionName: "getBlockNumber" as const},
    {address: CONTRACTS.ClaimBridge, abi: BRIDGE_ABI, functionName: "totalOriginated" as const},
    {address: CONTRACTS.WaterfallEngine, abi: WATERFALL_ABI, functionName: "protocolFeeBps" as const},
    {address: CONTRACTS.sUSDfr, abi: VAULT_ABI, functionName: "totalAssets" as const},
    {address: CONTRACTS.sUSDfr, abi: VAULT_ABI, functionName: "currentExchangeRate" as const},
    ...(SUPPORTS_VAULT_FEE_ACCOUNTING
      ? [
          {address: CONTRACTS.sUSDfr, abi: VAULT_ABI, functionName: "managementFeeBps" as const},
          {address: CONTRACTS.sUSDfr, abi: VAULT_ABI, functionName: "performanceFeeBps" as const},
        ]
      : []),
  ];

  const summary = await client.multicall({
    allowFailure: true,
    multicallAddress: MULTICALL3_ADDRESS,
    batchSize: LIVE_YIELD_MULTICALL_BATCH_SIZE,
    contracts: summaryContracts,
  });

  const blockNumberEntry = summary[0];
  const totalOriginatedEntry = summary[1];
  const protocolFeeEntry = summary[2];
  const totalAssetsEntry = summary[3];
  const exchangeRateEntry = summary[4];

  if (
    blockNumberEntry?.status !== "success" ||
    typeof blockNumberEntry.result !== "bigint" ||
    totalOriginatedEntry?.status !== "success" ||
    protocolFeeEntry?.status !== "success" ||
    totalAssetsEntry?.status !== "success"
  ) {
    throw new Error("Required protocol yield reads failed");
  }

  const blockNumber = blockNumberEntry.result;
  const totalOriginated = BigInt(totalOriginatedEntry.result as bigint | number);
  const protocolFeeBps = BigInt(protocolFeeEntry.result as bigint | number);
  const totalVaultAssets = BigInt(totalAssetsEntry.result as bigint | number);
  const shareExchangeRate =
    exchangeRateEntry?.status === "success" ? BigInt(exchangeRateEntry.result as bigint | number) : null;

  let managementFeeBps = 0n;
  let performanceFeeBps = 0n;
  if (SUPPORTS_VAULT_FEE_ACCOUNTING) {
    const mgmtEntry = summary[5];
    const perfEntry = summary[6];
    if (mgmtEntry?.status !== "success" || perfEntry?.status !== "success") {
      throw new Error("Vault fee parameter reads failed");
    }
    managementFeeBps = BigInt(mgmtEntry.result as bigint | number);
    performanceFeeBps = BigInt(perfEntry.result as bigint | number);
  }

  const facilityCount = Number(totalOriginated);
  if (!Number.isSafeInteger(facilityCount) || facilityCount < 0 || facilityCount > MAX_SERVER_FACILITIES) {
    throw new Error("Facility count out of supported server bounds");
  }

  // Multicall #2: all active/originated facilities in a single pinned-block multicall
  const loans: OutstandingLoan[] = [];
  if (facilityCount > 0) {
    const perFacilityContracts = Array.from({length: facilityCount}, (_, idx) => {
      const tokenId = BigInt(idx + 1);
      return [
        {
          address: CONTRACTS.ClaimBridge!,
          abi: BRIDGE_ABI,
          functionName: "facility" as const,
          args: [tokenId] as const,
        },
        {
          address: CONTRACTS.ReserveManager!,
          abi: RESERVES_ABI,
          functionName: "deployedTo" as const,
          args: [tokenId] as const,
        },
        {
          address: CONTRACTS.ReserveManager!,
          abi: RESERVES_ABI,
          functionName: "accruedDebt" as const,
          args: [tokenId] as const,
        },
      ];
    }).flat();

    const facilityResults = await client.multicall({
      allowFailure: true,
      multicallAddress: MULTICALL3_ADDRESS,
      batchSize: LIVE_YIELD_MULTICALL_BATCH_SIZE,
      blockNumber,
      contracts: perFacilityContracts,
    });

    for (let i = 0; i < facilityCount; i++) {
      const offset = i * 3;
      const facilityEntry = facilityResults[offset];
      const deployedEntry = facilityResults[offset + 1];
      const accruedEntry = facilityResults[offset + 2];
      if (facilityEntry?.status !== "success" || deployedEntry?.status !== "success") {
        throw new Error("Facility yield read incomplete");
      }
      const economics = decodeFacilityEconomics(facilityEntry.result);
      const deployed = deployedEntry.result as bigint | undefined;
      if (!economics || deployed === undefined) {
        throw new Error("Facility yield decode failed");
      }
      const outstandingPrincipal = resolveFacilityPrincipal({
        deployed,
        accruedEntry,
        isMainnet: IS_MAINNET,
      });
      if (outstandingPrincipal === null) {
        throw new Error("Facility accruedDebt principal unavailable");
      }
      loans.push({
        outstandingPrincipal,
        interestRateBps: economics.interestRateBps,
        state: economics.state,
      });
    }
  }

  return computeLiveVaultYield({
    chainId: EXPECTED_CHAIN.id,
    asOfBlock: blockNumber,
    asOfIso: new Date(now()).toISOString(),
    loans,
    protocolFeeBps,
    totalVaultAssets,
    shareExchangeRate,
    managementFeeBps,
    performanceFeeBps,
    feeAccountingSupported: SUPPORTS_VAULT_FEE_ACCOUNTING,
  });
}

let cachedAnswer: LiveVaultYieldWire | null = null;
let cachedAtMs = 0;
let inflight: Promise<LiveVaultYieldWire> | null = null;

export function resetLiveYieldCacheForTests(): void {
  cachedAnswer = null;
  cachedAtMs = 0;
  inflight = null;
  verifiedLiveYieldChainByUrl.clear();
}

export async function serveLiveVaultYield(
  customDeps?: Partial<LiveYieldDeps>,
): Promise<{answer: LiveVaultYieldWire; stale: boolean; error?: unknown}> {
  const now = customDeps?.now ?? (() => Date.now());
  const readSnapshot = customDeps?.readSnapshot ?? (() => readLiveVaultYieldFromChain(now));
  const t = now();

  if (cachedAnswer && t < cachedAtMs) {
    // Wall clock jumped backwards: invalidate cached timestamp so a stale snapshot can never be
    // resurrected as fresh once wall time catches back up to the old future timestamp.
    cachedAnswer = null;
    cachedAtMs = 0;
  }

  if (cachedAnswer && t - cachedAtMs < CACHE_TTL_MS) {
    return {answer: cachedAnswer, stale: false};
  }

  try {
    if (!inflight) {
      const pending = readSnapshot()
        .then((fresh) => {
          if (inflight === pending) {
            cachedAnswer = fresh;
            cachedAtMs = now();
          }
          return fresh;
        })
        .finally(() => {
          if (inflight === pending) {
            inflight = null;
          }
        });
      inflight = pending;
    }
    const fresh = await inflight;
    return {answer: fresh, stale: false};
  } catch (error) {
    const errNow = now();
    if (cachedAnswer && errNow < cachedAtMs) {
      cachedAnswer = null;
      cachedAtMs = 0;
    }
    if (cachedAnswer && errNow - cachedAtMs < STALE_IF_ERROR_MS) {
      return {answer: cachedAnswer, stale: true, error};
    }
    throw error;
  }
}
