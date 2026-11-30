import {createPublicClient} from "viem";
import {
  CONTRACTS,
  IS_MAINNET,
  RPC_PROXY_MODE,
  RPC_URL,
  SUPPORTS_VAULT_FEE_ACCOUNTING,
} from "@/config/contracts";
import {BRIDGE_ABI, RESERVES_ABI, VAULT_ABI, WATERFALL_ABI} from "@/lib/abi";
import {createArchiveRpcTransport} from "@/lib/archiveTransport.server";
import {decodeFacilityEconomics, type OutstandingLoan} from "@/lib/book";
import {EXPECTED_CHAIN} from "@/lib/chain";
import {computeLiveVaultYield, type LiveVaultYieldWire} from "@/lib/liveYield";

const CACHE_TTL_MS = 60_000;
const STALE_IF_ERROR_MS = 600_000;
const MAX_SERVER_FACILITIES = 1_000;

function isLoopbackOrPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    host === "localhost" ||
    host === "::1" ||
    host === "::" ||
    host === "0.0.0.0" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (
    host.includes(":") &&
    (host.startsWith("::ffff:") || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host))
  ) {
    return true;
  }
  return false;
}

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
  if (IS_MAINNET) {
    if (url.protocol !== "https:") throw new Error("live yield RPC must use HTTPS on mainnet");
    if (isLoopbackOrPrivateHost(url.hostname)) {
      throw new Error("live yield RPC must not target loopback or private hosts on mainnet");
    }
  } else if (url.protocol !== "https:" && !(url.hostname === "127.0.0.1" || url.hostname === "localhost")) {
    throw new Error("live yield RPC must use HTTPS or loopback HTTP");
  }
  if (url.username || url.password) throw new Error("live yield RPC must not contain URL credentials");
  if (url.hash) throw new Error("live yield RPC must not contain a URL fragment");
  return url.toString();
}

function decodeAccruedDebtPrincipal(result: unknown): bigint | null {
  if (!result || typeof result !== "object") return null;
  const named = result as {principal?: bigint | number; known?: boolean};
  const positional = result as readonly unknown[];
  const known = named.known ?? (Array.isArray(result) ? positional[8] : undefined);
  if (known !== true) return null;
  const principal = named.principal ?? (Array.isArray(result) ? positional[0] : undefined);
  if (typeof principal !== "bigint" && typeof principal !== "number") return null;
  return BigInt(principal);
}

export interface LiveYieldDeps {
  readonly now: () => number;
  readonly readSnapshot: () => Promise<LiveVaultYieldWire>;
}

async function readLiveVaultYieldFromChain(now: () => number): Promise<LiveVaultYieldWire> {
  if (!CONTRACTS.ClaimBridge || !CONTRACTS.ReserveManager || !CONTRACTS.WaterfallEngine || !CONTRACTS.sUSDfr) {
    throw new Error("Protocol contract addresses are not configured");
  }
  const client = createPublicClient({
    chain: EXPECTED_CHAIN,
    transport: createArchiveRpcTransport(liveYieldRpcUrl()),
  });

  const blockNumber = await client.getBlockNumber();

  // Multicall #1: summary protocol & vault parameters (4 or 6 reads in 1 eth_call)
  const summaryContracts = [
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
    blockNumber,
    contracts: summaryContracts,
  });

  const totalOriginatedEntry = summary[0];
  const protocolFeeEntry = summary[1];
  const totalAssetsEntry = summary[2];
  const exchangeRateEntry = summary[3];

  if (
    totalOriginatedEntry?.status !== "success" ||
    protocolFeeEntry?.status !== "success" ||
    totalAssetsEntry?.status !== "success"
  ) {
    throw new Error("Required protocol yield reads failed");
  }

  const totalOriginated = BigInt(totalOriginatedEntry.result as bigint | number);
  const protocolFeeBps = BigInt(protocolFeeEntry.result as bigint | number);
  const totalVaultAssets = BigInt(totalAssetsEntry.result as bigint | number);
  const shareExchangeRate =
    exchangeRateEntry?.status === "success" ? BigInt(exchangeRateEntry.result as bigint | number) : null;

  let managementFeeBps = 0n;
  let performanceFeeBps = 0n;
  if (SUPPORTS_VAULT_FEE_ACCOUNTING) {
    const mgmtEntry = summary[4];
    const perfEntry = summary[5];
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
      const accruedPrincipal =
        accruedEntry?.status === "success" ? decodeAccruedDebtPrincipal(accruedEntry.result) : null;
      loans.push({
        outstandingPrincipal: accruedPrincipal !== null ? accruedPrincipal : deployed,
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
}

export async function serveLiveVaultYield(
  customDeps?: Partial<LiveYieldDeps>,
): Promise<{answer: LiveVaultYieldWire; stale: boolean; error?: unknown}> {
  const now = customDeps?.now ?? (() => Date.now());
  const readSnapshot = customDeps?.readSnapshot ?? (() => readLiveVaultYieldFromChain(now));
  const t = now();

  if (cachedAnswer && t - cachedAtMs < CACHE_TTL_MS) {
    return {answer: cachedAnswer, stale: false};
  }

  try {
    if (!inflight) {
      inflight = readSnapshot().finally(() => {
        inflight = null;
      });
    }
    const fresh = await inflight;
    cachedAnswer = fresh;
    cachedAtMs = now();
    return {answer: fresh, stale: false};
  } catch (error) {
    if (cachedAnswer && t - cachedAtMs < STALE_IF_ERROR_MS) {
      return {answer: cachedAnswer, stale: true, error};
    }
    throw error;
  }
}
