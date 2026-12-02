/**
 * Server-only default-OFF switches, Phase-1/Phase-2 deployment loaders, Base read-proxy allowlist,
 * origin guard, Ethereum settlement freeze reader, and Circle Iris V2 attestation client for Base screens.
 * Every switch strictly requires `=== "true"` on Ethereum mainnet (`NEXT_PUBLIC_CHAIN_ID=1`).
 */
import {createPublicClient, decodeFunctionResult, encodeFunctionData, http, type Abi, type Address, type Hex} from "viem";
import {
  BASE_BRIDGE,
  BASE_CANONICAL_ADDRESSES,
  CCTP_MESSAGE_TRANSMITTER_V2_ABI,
  baseAddress,
  baseBuyBuildEnabled,
  baseHash,
  baseMorphoBuildEnabled,
  basePrimaryMintBuildEnabled,
  baseRecipientWord,
  baseRedeemBuildEnabled,
  baseRedeemComposerOverlaps,
  baseUint,
  parseBaseBindings,
  parseBaseCoreBindings,
  type BaseBridgeBindings,
  type BaseCoreBindings,
} from "./baseBridge";
import {
  BASE_MORPHO,
  baseMarketLaunch,
  baseMorphoReadTargets,
  parseBaseMorphoConfig,
  type BaseMarketLaunch,
  type BaseMorphoConfig,
} from "./baseMorphoMarket";
import {BRIDGE_RESPONSE_HEADERS, BridgeUnavailable, bridgeFetch} from "./bscBuy.server";
import type {BridgeReader} from "./bscBuyQuote";
import type {CurvePoolDescriptor} from "./curvePoolQuote";
import {readSettlementFreeze, type SettlementFreeze} from "./bscRedeemFreeze";
import {rpcProxyOriginAllowed} from "./rpcProxy.server";

type Env = Readonly<Record<string, string | undefined>>;

export type BaseRedeemDeployment = {
  composer: Address;
  composerCodeHash: Hex;
  ethereumStartBlock: bigint;
};

export type BaseCoreBaseConfig = {
  bindings: BaseCoreBindings;
  ethereumRpc: string | null;
  baseRpc: string | null;
  irisApiUrl: string;
};

export type BaseBridgeBaseConfig = BaseCoreBaseConfig & {
  bindings: BaseBridgeBindings;
};

export type BaseBuyServerConfig = BaseBridgeBaseConfig & {
  primaryMintEnabled: boolean;
};

export type BaseRedeemServerConfig = BaseCoreBaseConfig & {
  redeem: BaseRedeemDeployment;
};

export type BaseMorphoServerConfig = BaseCoreBaseConfig & {
  market: BaseMorphoConfig;
  launch: BaseMarketLaunch;
};

/** Raised when a single Ethereum tx contains multiple BaseRedeemComposer CCTP burns and the caller omitted `owner` (HTTP 409). */
export class BaseIrisAmbiguousError extends BridgeUnavailable {}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const ALLOWED_DEV_IRIS_ORIGINS = new Set([BASE_BRIDGE.irisApiUrl, "https://iris-api-sandbox.circle.com"]);
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const ZERO_HASH = /^0x0{64}$/;
const HEX_BYTES = /^0x([0-9a-fA-F]{2})+$/;
const IRIS_MAX_RESPONSE_BYTES = 65_536;
const IRIS_TIMEOUT_MS = 8_000;
const BASE_RPC_TIMEOUT_MS = 8_000;
const CCTP_MIN_BURN_MESSAGE_BYTES = 376;
const CCTP_ATTESTATION_SIGNATURE_BYTES = 65;
const CCTP_MIN_ATTESTATION_BYTES = CCTP_ATTESTATION_SIGNATURE_BYTES * 2;
const CCTP_MAX_ATTESTATION_BYTES = 4_096;

/** Server-only origin guard for every `/api/base/*` handler (mirroring `bscRouteGuard.server.ts`, WEB-C01). */
export function baseRouteGuard(request: Request): Response | null {
  if (rpcProxyOriginAllowed(request)) return null;
  return Response.json(
    {ok: false, message: "This endpoint serves this site only."},
    {status: 403, headers: BRIDGE_RESPONSE_HEADERS},
  );
}

/** Rejects private, loopback, link-local, carrier-grade NAT, non-global IPv6, and cloud-metadata hosts for server-side URLs. */
function isPrivateOrMetadataHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    host === "" || host === "localhost" || host.endsWith(".localhost") ||
    host === "metadata.google.internal" || host === "0.0.0.0"
  ) return true;
  if (host.includes(":")) {
    // Allowlist only public global unicast IPv6 literals (2000::/3), rejecting documentation (2001:db8::/32),
    // Teredo (2001::/32), 6to4 (2002::/16), loopback (::1), IPv4-compat/mapped (::/96, ::ffff:), and NAT64 (64:ff9b::).
    if (!/^[23][0-9a-f]{3}:/.test(host)) return true;
    if (/^2001:(0?db8|0{0,4})(:|$)/.test(host) || /^2002:/.test(host)) return true;
    return false;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split(".").map(Number);
    const [a, b] = parts;
    if (parts.some((n) => n > 255)) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b! >= 16 && b! <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b! >= 64 && b! <= 127) return true;
  }
  return false;
}

function parseServerUrl(raw: string | undefined, label: string, env: Env): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) throw new BridgeUnavailable(`${label} is not configured.`);
  let u: URL;
  try { u = new URL(trimmed); } catch { throw new BridgeUnavailable(`${label} is invalid.`); }
  const isLocal = env.NODE_ENV !== "production" && u.protocol === "http:" && LOOPBACK.has(u.hostname);
  if (u.protocol !== "https:" && !isLocal) throw new BridgeUnavailable(`${label} must use https.`);
  if (u.hostname.endsWith(".")) throw new BridgeUnavailable(`${label} is invalid.`);
  if (u.username !== "" || u.password !== "" || u.hash !== "") throw new BridgeUnavailable(`${label} contains disallowed URL parts.`);
  if (!isLocal && isPrivateOrMetadataHost(u.hostname)) {
    throw new BridgeUnavailable(`${label} must not target a private or metadata host.`);
  }
  return trimmed;
}

/**
 * Validates Circle Iris V2 API base URL:
 * - Production (`NODE_ENV === "production"`): strictly pinned to `https://iris-api.circle.com` (zero SSRF).
 * - Non-production: allows Circle mainnet/sandbox origins or loopback `http://127.0.0.1|localhost|[::1]`.
 */
export function parseIrisApiOrigin(raw: string | undefined, env: Env = process.env): string {
  const value = raw?.trim() || BASE_BRIDGE.irisApiUrl;
  let u: URL;
  try { u = new URL(value); } catch { throw new BridgeUnavailable("Circle Iris API URL is invalid."); }
  const isLocal = env.NODE_ENV !== "production" && u.protocol === "http:" && LOOPBACK.has(u.hostname);
  if (u.protocol !== "https:" && !isLocal) throw new BridgeUnavailable("Circle Iris API URL must use https.");
  if (u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "" || u.pathname !== "/") {
    throw new BridgeUnavailable("Circle Iris API URL must be a bare origin.");
  }
  if (env.NODE_ENV === "production") {
    if (u.origin !== BASE_BRIDGE.irisApiUrl) {
      throw new BridgeUnavailable("Circle Iris API URL must be Circle's canonical mainnet origin.");
    }
  } else if (!isLocal && !ALLOWED_DEV_IRIS_ORIGINS.has(u.origin)) {
    throw new BridgeUnavailable("Circle Iris API URL must be a canonical Circle origin or loopback.");
  }
  return u.origin;
}

/**
 * Phase-1 decoupled Base core loader (`WEB-E01`): reads `BASE_CORE_DEPLOYMENT_JSON` (if provided) or
 * `BASE_BUY_DEPLOYMENT_JSON` using `parseBaseCoreBindings`, so Base Redeem & Morpho work cleanly in Phase 1
 * before the Phase-2 Curve pool exists.
 */
export function loadBaseCoreBase(env: Env = process.env): BaseCoreBaseConfig {
  if (env.NEXT_PUBLIC_CHAIN_ID !== String(BASE_BRIDGE.ethereumChain)) {
    throw new BridgeUnavailable("Base features require the Ethereum mainnet build profile.");
  }
  const raw = env.BASE_CORE_DEPLOYMENT_JSON?.trim() || env.BASE_BUY_DEPLOYMENT_JSON?.trim();
  if (!raw || raw.length > 8192) throw new BridgeUnavailable("The Base bridge deployment has not been configured.");
  let bindings: BaseCoreBindings;
  try { bindings = parseBaseCoreBindings(JSON.parse(raw)); }
  catch { throw new BridgeUnavailable("The Base bridge deployment JSON is invalid."); }
  return {
    bindings,
    ethereumRpc: env.BASE_ETHEREUM_RPC_URL?.trim() ? parseServerUrl(env.BASE_ETHEREUM_RPC_URL, "Base Ethereum RPC", env) : null,
    baseRpc: env.BASE_RPC_URL?.trim() ? parseServerUrl(env.BASE_RPC_URL, "Base RPC", env) : null,
    irisApiUrl: parseIrisApiOrigin(env.BASE_IRIS_API_URL, env),
  };
}

/** Full Phase-2 Base bridge + Curve deployment loader (required only for Base Buy / Curve / Primary Mint). */
export function loadBaseBridgeBase(env: Env = process.env): BaseBridgeBaseConfig {
  if (env.NEXT_PUBLIC_CHAIN_ID !== String(BASE_BRIDGE.ethereumChain)) {
    throw new BridgeUnavailable("Base features require the Ethereum mainnet build profile.");
  }
  const raw = env.BASE_BUY_DEPLOYMENT_JSON;
  if (!raw || raw.length > 8192) throw new BridgeUnavailable("The Base bridge deployment has not been configured.");
  let bindings: BaseBridgeBindings;
  try { bindings = parseBaseBindings(JSON.parse(raw)); }
  catch { throw new BridgeUnavailable("The Base bridge deployment JSON is invalid."); }
  return {
    bindings,
    ethereumRpc: env.BASE_ETHEREUM_RPC_URL?.trim() ? parseServerUrl(env.BASE_ETHEREUM_RPC_URL, "Base Ethereum RPC", env) : null,
    baseRpc: env.BASE_RPC_URL?.trim() ? parseServerUrl(env.BASE_RPC_URL, "Base RPC", env) : null,
    irisApiUrl: parseIrisApiOrigin(env.BASE_IRIS_API_URL, env),
  };
}

/** Requires both BASE_BUY_ENABLED=true (server) and NEXT_PUBLIC_BASE_BUY=true (build). */
export function loadBaseBuyConfig(env: Env = process.env): BaseBuyServerConfig {
  if (env.BASE_BUY_ENABLED !== "true" || !baseBuyBuildEnabled(env)) {
    throw new BridgeUnavailable("Base purchases are not enabled.");
  }
  const base = loadBaseBridgeBase(env);
  const primaryMintEnabled = env.BASE_PRIMARY_MINT_ENABLED === "true" && basePrimaryMintBuildEnabled(env);
  return {...base, primaryMintEnabled};
}

export function parseBaseRedeemDeployment(
  raw: unknown,
  bindings: BaseCoreBindings,
  extraForbidden: readonly Address[] = [],
): BaseRedeemDeployment {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new BridgeUnavailable("The Base redemption deployment has not been configured.");
  }
  const v = raw as Record<string, unknown>;
  let composer: Address;
  let composerCodeHash: Hex;
  let ethereumStartBlock: bigint;
  try {
    composer = baseAddress(v.composer, "composer");
    composerCodeHash = baseHash(v.composerCodeHash, "composer code hash");
    ethereumStartBlock = baseUint(v.ethereumStartBlock, "Ethereum start block", 64);
  } catch {
    throw new BridgeUnavailable("The Base redemption deployment JSON is invalid.");
  }
  if (ethereumStartBlock === 0n) {
    throw new BridgeUnavailable("The Base redemption start block must be greater than zero.");
  }
  const extraSet = new Set(extraForbidden.map((a) => a.toLowerCase()));
  if (baseRedeemComposerOverlaps(composer, bindings) || extraSet.has(composer.toLowerCase())) {
    throw new BridgeUnavailable("The Base redemption composer overlaps another Base bridge or canonical contract.");
  }
  return {composer, composerCodeHash, ethereumStartBlock};
}

function optionalMorphoAddresses(env: Env): Address[] {
  const raw = env.BASE_MORPHO_MARKET_JSON?.trim();
  if (!raw || raw.length > 4096) return [];
  try {
    const m = parseBaseMorphoConfig(JSON.parse(raw));
    return [m.oracle, m.rateFeed];
  } catch {
    return [];
  }
}

function optionalRedeemComposer(env: Env, bindings: BaseCoreBindings): Address[] {
  const raw = env.BASE_REDEEM_DEPLOYMENT_JSON?.trim();
  if (!raw || raw.length > 4096) return [];
  try {
    return [parseBaseRedeemDeployment(JSON.parse(raw), bindings).composer];
  } catch {
    return [];
  }
}

/**
 * Tracking-only Base redemption loader (`WEB-E03` / W-D4(1)): gated ONLY on `NEXT_PUBLIC_BASE_REDEEM=true`
 * (NOT `BASE_REDEEM_ENABLED`), so pausing new redemptions never bricks in-flight CCTP Iris attestation lookups.
 * Decoupled from Phase-2 Curve pool (`WEB-E01`).
 */
export function loadBaseRedeemTrackingConfig(env: Env = process.env): BaseRedeemServerConfig {
  if (!baseRedeemBuildEnabled(env)) {
    throw new BridgeUnavailable("Base redemption tracking is not enabled.");
  }
  const base = loadBaseCoreBase(env);
  const raw = env.BASE_REDEEM_DEPLOYMENT_JSON;
  if (!raw || raw.length > 4096) throw new BridgeUnavailable("The Base redemption deployment has not been configured.");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new BridgeUnavailable("The Base redemption deployment JSON is invalid."); }
  return {...base, redeem: parseBaseRedeemDeployment(parsed, base.bindings, optionalMorphoAddresses(env))};
}

/** Requires both BASE_REDEEM_ENABLED=true (server) and NEXT_PUBLIC_BASE_REDEEM=true (build). Decoupled from Phase-2 Curve pool (`WEB-E01`). */
export function loadBaseRedeemConfig(env: Env = process.env): BaseRedeemServerConfig {
  if (env.BASE_REDEEM_ENABLED !== "true" || !baseRedeemBuildEnabled(env)) {
    throw new BridgeUnavailable("Base redemption is not enabled.");
  }
  return loadBaseRedeemTrackingConfig(env);
}

/** Requires NEXT_PUBLIC_BASE_MORPHO=true (build) and validated BASE_MORPHO_MARKET_JSON. Entry switches default OFF. Decoupled from Phase-2 Curve pool (`WEB-E01`). */
export function loadBaseMorphoConfig(env: Env = process.env): BaseMorphoServerConfig {
  if (!baseMorphoBuildEnabled(env)) throw new BridgeUnavailable("The Base Morpho market is not enabled.");
  const base = loadBaseCoreBase(env);
  const raw = env.BASE_MORPHO_MARKET_JSON;
  if (!raw || raw.length > 4096) throw new BridgeUnavailable("The Base Morpho market has not been configured.");
  let market: BaseMorphoConfig;
  try { market = parseBaseMorphoConfig(JSON.parse(raw)); }
  catch { throw new BridgeUnavailable("The Base Morpho market configuration is invalid."); }
  if (market.susdfr.toLowerCase() !== base.bindings.oft.toLowerCase()) {
    throw new BridgeUnavailable("The Base Morpho collateral token does not match the configured Base sUSDfr OFT.");
  }
  const forbidden = new Set([
    ...BASE_CANONICAL_ADDRESSES,
    base.bindings.adapter,
    base.bindings.oft,
    ...(base.bindings.buyComposer ? [base.bindings.buyComposer] : []),
    ...(base.bindings.depositComposer ? [base.bindings.depositComposer] : []),
    ...(base.bindings.curvePool ? [base.bindings.curvePool] : []),
    ...(base.bindings.curveAdapter ? [base.bindings.curveAdapter] : []),
    ...optionalRedeemComposer(env, base.bindings),
  ].map((a) => a.toLowerCase()));
  if (forbidden.has(market.oracle.toLowerCase()) || forbidden.has(market.rateFeed.toLowerCase())) {
    throw new BridgeUnavailable("The Base Morpho oracle or rate feed overlaps another Base bridge or canonical contract.");
  }
  return {...base, market, launch: baseMarketLaunch(env)};
}

/** Allowlisted Base read targets for enabled Base features only (never an arbitrary Base RPC proxy). */
export function loadBaseReadTargets(env: Env = process.env): {config: BaseCoreBaseConfig; targets: Address[]} {
  const targets = new Set<Address>();
  let config: BaseCoreBaseConfig | null = null;
  try {
    const buy = loadBaseBuyConfig(env);
    config ??= buy;
    for (const addr of [BASE_BRIDGE.baseUsdc, BASE_BRIDGE.tokenMessengerV2, buy.bindings.oft, buy.bindings.curvePool, buy.bindings.curveAdapter]) {
      targets.add(addr);
    }
  } catch { /* Off or unconfigured. */ }
  try {
    const redeem = loadBaseRedeemTrackingConfig(env);
    config ??= redeem;
    for (const addr of [BASE_BRIDGE.baseUsdc, BASE_BRIDGE.messageTransmitterV2, redeem.bindings.oft]) {
      targets.add(addr);
    }
  } catch { /* Off or unconfigured. */ }
  try {
    const morpho = loadBaseMorphoConfig(env);
    config ??= morpho;
    for (const addr of baseMorphoReadTargets(morpho.market)) targets.add(addr);
  } catch { /* Off or unconfigured. */ }
  if (!config) throw new BridgeUnavailable("Base reads are unavailable.");
  return {config, targets: [...targets]};
}

/** Access gate for `/api/base/rpc` (`WEB-A01`): active only when a Base feature is enabled and `BASE_RPC_URL` is configured. */
export function loadBaseReadAccess(env: Env = process.env): {config: BaseCoreBaseConfig; baseRpc: string} {
  const {config} = loadBaseReadTargets(env);
  if (!config.baseRpc) throw new BridgeUnavailable("Base reads are unavailable.");
  return {config, baseRpc: config.baseRpc};
}

/** Bounded Base/Ethereum server RPC clients for `/api/base/rpc` and `/api/base/redeem/status`. */
export function createBaseRpcClient(baseRpcUrl: string) {
  return createPublicClient({
    transport: http(baseRpcUrl, {timeout: BASE_RPC_TIMEOUT_MS, retryCount: 0}),
  });
}

export function createBaseEthRpcClient(ethRpcUrl: string) {
  return createPublicClient({
    transport: http(ethRpcUrl, {timeout: BASE_RPC_TIMEOUT_MS, retryCount: 0}),
  });
}

/** Bounded Base + Ethereum `BridgeReader` instances with strict chain-id and block consistency checks. */
export function createBaseBridgeReaders(
  ethRpcUrl: string,
  baseRpcUrl: string,
  signal?: AbortSignal,
): {ethereum: BridgeReader; base: BridgeReader} {
  const makeReader = (url: string, chainId: number): BridgeReader => {
    const client = createPublicClient({
      transport: http(url, {
        timeout: BASE_RPC_TIMEOUT_MS,
        retryCount: 0,
        fetchFn: (input, init) =>
          bridgeFetch(input, {
            ...init,
            signal: signal ? AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])]) : init?.signal,
          }),
      }),
    });
    return {
      chainId,
      async block(number) {
        const [actual, block] = await Promise.all([
          client.getChainId(),
          client.getBlock(number === undefined ? {blockTag: "latest"} : {blockNumber: number}),
        ]);
        if (actual !== chainId || block.number === null || !block.hash || (number !== undefined && block.number !== number)) {
          throw new BridgeUnavailable("A Base bridge provider returned the wrong network or block.");
        }
        return {number: block.number, hash: block.hash, timestamp: block.timestamp};
      },
      code: (at, block) => client.getCode({address: at, blockNumber: block}),
      storage: (at, slot, block) => client.getStorageAt({address: at, slot, blockNumber: block}),
      async read<T>(at: Address, abi: Abi, name: string, args: readonly unknown[], block: bigint): Promise<T> {
        const result = await client.call({to: at, data: encodeFunctionData({abi, functionName: name, args}), blockNumber: block});
        const fn = abi.find((item) => item.type === "function" && item.name === name);
        if ((!result.data || result.data === "0x") && !(fn?.type === "function" && fn.outputs.length === 0)) {
          throw new BridgeUnavailable("A Base bridge contract returned no data.");
        }
        return decodeFunctionResult({abi, functionName: name, data: result.data ?? "0x"}) as T;
      },
    };
  };
  return {
    ethereum: makeReader(ethRpcUrl, BASE_BRIDGE.ethereumChain),
    base: makeReader(baseRpcUrl, BASE_BRIDGE.baseChain),
  };
}

/** Builds a shared `CurvePoolDescriptor` from validated Phase-2 Base bridge bindings. */
export function baseCurveDescriptorFromBindings(bindings: BaseBridgeBindings): CurvePoolDescriptor {
  return {
    chainId: BASE_BRIDGE.baseChain,
    pool: bindings.curvePool,
    poolCodeHash: bindings.codeHashes.curvePool,
    adapter: bindings.curveAdapter,
    adapterCodeHash: bindings.codeHashes.curveAdapter,
    stableToken: BASE_BRIDGE.baseUsdc,
    stableDecimals: BASE_BRIDGE.usdcDecimals,
    stableSymbol: "USDC",
    susdfrToken: bindings.oft,
    susdfrDecimals: 18,
    stableIndex: bindings.usdcIndex,
    susdfrIndex: bindings.susdfrIndex,
  };
}

/** Optional Phase-2 Base Curve pool descriptor for `/api/base/redeem/quote` (null in Phase 1). */
export function optionalBaseCurveDescriptor(env: Env = process.env): CurvePoolDescriptor | null {
  try {
    const full = loadBaseBridgeBase(env);
    return baseCurveDescriptorFromBindings(full.bindings);
  } catch {
    return null;
  }
}

/** Reads Ethereum head block number (best-effort helper for CCTP V2 Fast-attestation `expirationBlock` check). */
export async function readBaseEthBlockNumber(ethRpcUrl: string): Promise<bigint> {
  return createBaseEthRpcClient(ethRpcUrl).getBlockNumber();
}

/** Reads Base `MessageTransmitterV2.usedNonces(bytes32)` (`0x81D40F21F12A8F0E3252Bccb954D722d4c464B64`) to report `baseMinted`. */
export async function readBaseCctpNonceUsed(baseRpcUrl: string, nonce: Hex): Promise<boolean> {
  const used = await createBaseRpcClient(baseRpcUrl).readContract({
    address: BASE_BRIDGE.messageTransmitterV2,
    abi: CCTP_MESSAGE_TRANSMITTER_V2_ABI,
    functionName: "usedNonces",
    args: [nonce],
  });
  return used !== 0n;
}

/** Reads Ethereum LMV & reserve-loss exit freeze state for Base panels (`SIM-ORACLE-LMV-01` / `WEB-D02`). */
export async function readBaseEthereumSettlementFreeze(ethRpcUrl: string): Promise<SettlementFreeze> {
  const client = createBaseEthRpcClient(ethRpcUrl);
  const block = await client.getBlockNumber();
  const reader: BridgeReader = {
    chainId: BASE_BRIDGE.ethereumChain,
    block: async (blockNumber?: bigint) => {
      const b = await client.getBlock(blockNumber !== undefined ? {blockNumber} : {});
      return {number: b.number, hash: b.hash, timestamp: b.timestamp};
    },
    read: <T,>(address: Address, abi: Parameters<BridgeReader["read"]>[1], functionName: string, args: readonly unknown[], blockNumber: bigint) =>
      client.readContract({address, abi, functionName, args, blockNumber} as never) as Promise<T>,
    code: (address, blockNumber) => client.getCode({address, blockNumber}),
    storage: (address, slot, blockNumber) => client.getStorageAt({address, slot, blockNumber}),
  };
  return readSettlementFreeze(reader, block);
}

export type BaseIrisStatus =
  | {status: "pending"}
  | {status: "expired"; expirationBlock: string}
  | {
    status: "complete";
    message: Hex;
    attestation: Hex;
    nonce: Hex;
    finalityThresholdExecuted: number;
    expirationBlock: string;
    baseMinted?: boolean;
  };

/** Dedicated bounded fetch for Circle Iris V2 that returns HTTP 404 directly (unlike `bridgeFetch`, which throws on 404). */
export async function irisFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> {
  const timeout = AbortSignal.timeout(IRIS_TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return fetch(input, {
    ...init,
    redirect: "error",
    signal,
  });
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new BridgeUnavailable("Circle Iris V2 response exceeded size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function u32At(hex: string, byteOffset: number): number {
  const start = 2 + byteOffset * 2;
  return Number.parseInt(hex.slice(start, start + 8), 16);
}

function wordAt(hex: string, byteOffset: number): Hex {
  const start = 2 + byteOffset * 2;
  return `0x${hex.slice(start, start + 64).toLowerCase()}` as Hex;
}

type ValidatedIrisMessage = {
  nonce: Hex;
  finalityThresholdExecuted: number;
  expirationBlock: bigint;
  messageSender: string;
  mintRecipient: string;
};

function validateIrisMessageEntry(
  messageHex: string,
  attestationHex: string,
  sourceDomain: 0 | 6,
  requireRedeemShape = false,
): ValidatedIrisMessage {
  const byteLen = (messageHex.length - 2) / 2;
  if (!HEX_BYTES.test(messageHex) || byteLen < CCTP_MIN_BURN_MESSAGE_BYTES) {
    throw new BridgeUnavailable("Circle Iris V2 returned malformed message bytes.");
  }
  if (!HEX_BYTES.test(attestationHex)) {
    throw new BridgeUnavailable("Circle Iris V2 returned malformed attestation bytes.");
  }
  const attLen = (attestationHex.length - 2) / 2;
  if (
    attLen < CCTP_MIN_ATTESTATION_BYTES ||
    attLen > CCTP_MAX_ATTESTATION_BYTES ||
    attLen % CCTP_ATTESTATION_SIGNATURE_BYTES !== 0
  ) {
    throw new BridgeUnavailable("Circle Iris V2 returned invalid attestation length.");
  }
  const expectedDstDomain = sourceDomain === 0 ? BASE_BRIDGE.baseCctpDomain : BASE_BRIDGE.ethereumCctpDomain;
  const messengerWord = baseRecipientWord(BASE_BRIDGE.tokenMessengerV2).toLowerCase();
  const burnTokenWord = baseRecipientWord(sourceDomain === 0 ? BASE_BRIDGE.ethereumUsdc : BASE_BRIDGE.baseUsdc).toLowerCase();
  const nonce = wordAt(messageHex, 12);
  const finalityThresholdExecuted = u32At(messageHex, 144);
  const expirationBlock = BigInt(wordAt(messageHex, 344));
  if (
    u32At(messageHex, 0) !== 1 ||
    u32At(messageHex, 4) !== sourceDomain ||
    u32At(messageHex, 8) !== expectedDstDomain ||
    u32At(messageHex, 148) !== 1 ||
    ZERO_HASH.test(nonce) ||
    wordAt(messageHex, 44) !== messengerWord ||
    wordAt(messageHex, 76) !== messengerWord ||
    (sourceDomain === 0 && !ZERO_HASH.test(wordAt(messageHex, 108))) ||
    wordAt(messageHex, 152) !== burnTokenWord ||
    BigInt(wordAt(messageHex, 216)) === 0n
  ) {
    throw new BridgeUnavailable("Circle Iris V2 message header did not match expected CCTP V2 domains.");
  }
  if (requireRedeemShape) {
    if (byteLen !== CCTP_MIN_BURN_MESSAGE_BYTES) {
      throw new BridgeUnavailable("Circle Iris V2 redeem message carried unexpected hookData.");
    }
    const minFin = u32At(messageHex, 140);
    const amount = BigInt(wordAt(messageHex, 216));
    const maxFee = BigInt(wordAt(messageHex, 280));
    const feeExecuted = BigInt(wordAt(messageHex, 312));
    if (
      ZERO_HASH.test(wordAt(messageHex, 184)) ||
      (minFin !== BASE_BRIDGE.cctpFastFinality && minFin !== BASE_BRIDGE.cctpStandardFinality) ||
      (finalityThresholdExecuted !== BASE_BRIDGE.cctpFastFinality && finalityThresholdExecuted !== BASE_BRIDGE.cctpStandardFinality) ||
      finalityThresholdExecuted < minFin ||
      maxFee >= amount ||
      feeExecuted > maxFee
    ) {
      throw new BridgeUnavailable("Circle Iris V2 redeem message burn bounds failed validation.");
    }
  }
  return {
    nonce,
    finalityThresholdExecuted,
    expirationBlock,
    messageSender: wordAt(messageHex, 248),
    mintRecipient: wordAt(messageHex, 184),
  };
}

const BASE_STATUS_RATE_WINDOW_MS = 60_000;
const BASE_STATUS_RATE_MAX = 30;
const BASE_STATUS_RATE_MAX_BUCKETS = 10_000;
const baseStatusRateBuckets = new Map<string, number[]>();

function rightmostHeaderValue(value: string | null): string | undefined {
  if (!value) return undefined;
  const parts = value.split(",");
  for (let i = parts.length - 1; i >= 0; i--) {
    const trimmed = parts[i]?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function normalizeClientKey(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 128);
}

/**
 * Per-client rate-limit key (`WEB-E04`):
 * - On Vercel (`VERCEL === "1"`): prefers `x-vercel-forwarded-for`, falling back to `x-real-ip` and then
 *   rightmost `x-forwarded-for` so a missing `x-vercel-forwarded-for` header cannot collapse unrelated callers
 *   into a single global `"unknown"` bucket.
 * - Off Vercel: uses rightmost `x-forwarded-for` or `x-real-ip`, falling back to `"local"`.
 */
export function baseStatusClientKey(
  request: Request,
  env: Record<string, string | undefined> = process.env,
): string {
  if (env.VERCEL === "1") {
    return normalizeClientKey(
      rightmostHeaderValue(request.headers.get("x-vercel-forwarded-for"))
        ?? rightmostHeaderValue(request.headers.get("x-real-ip"))
        ?? rightmostHeaderValue(request.headers.get("x-forwarded-for"))
        ?? "",
    ) || "unknown";
  }
  return normalizeClientKey(
    rightmostHeaderValue(request.headers.get("x-forwarded-for"))
      ?? rightmostHeaderValue(request.headers.get("x-real-ip"))
      ?? "",
  ) || "local";
}

export function checkBaseRedeemStatusRateLimit(
  clientKey: string,
  now = Date.now(),
): {allowed: boolean; retryAfterSec: number} {
  const cutoff = now - BASE_STATUS_RATE_WINDOW_MS;
  if (!baseStatusRateBuckets.has(clientKey) && baseStatusRateBuckets.size >= BASE_STATUS_RATE_MAX_BUCKETS) {
    let swept = 0;
    for (const [key, timestamps] of baseStatusRateBuckets) {
      if (swept++ >= 64) break;
      if (timestamps.length === 0 || timestamps[timestamps.length - 1]! <= cutoff) {
        baseStatusRateBuckets.delete(key);
      } else {
        break;
      }
    }
    if (baseStatusRateBuckets.size >= BASE_STATUS_RATE_MAX_BUCKETS) {
      const oldestKey = baseStatusRateBuckets.keys().next().value;
      if (oldestKey !== undefined) baseStatusRateBuckets.delete(oldestKey);
    }
  }
  const history = (baseStatusRateBuckets.get(clientKey) ?? []).filter((ts) => ts > cutoff);
  baseStatusRateBuckets.delete(clientKey);
  if (history.length >= BASE_STATUS_RATE_MAX) {
    baseStatusRateBuckets.set(clientKey, history);
    const oldest = history[0]!;
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((oldest + BASE_STATUS_RATE_WINDOW_MS - now) / 1000)),
    };
  }
  history.push(now);
  baseStatusRateBuckets.set(clientKey, history);
  return {allowed: true, retryAfterSec: 0};
}

export function resetBaseRedeemStatusRateLimits(): void {
  baseStatusRateBuckets.clear();
}

/**
 * Strict server-side Circle Iris V2 lookup (domain 0 Ethereum or domain 6 Base, validated non-zero tx hash,
 * 64 KiB body cap, 8s timeout, HTTP 404 -> pending, MessageV2 header & attestation bounds, Fast-attestation
 * `expirationBlock` check, and multi-message owner disambiguation via `BaseIrisAmbiguousError`).
 */
export async function fetchBaseIrisStatus(
  irisOrigin: string,
  sourceDomain: 0 | 6,
  txHash: string,
  fetchFn: typeof fetch = irisFetch,
  filter?: {composer?: Address; owner?: Address; currentSourceBlock?: bigint},
): Promise<BaseIrisStatus> {
  if (!TX_HASH.test(txHash) || ZERO_HASH.test(txHash)) throw new Error("Invalid transaction hash.");
  const url = `${irisOrigin}/v2/messages/${sourceDomain}?transactionHash=${txHash.toLowerCase()}`;
  let response: Response;
  try {
    response = await fetchFn(url, {method: "GET", headers: {accept: "application/json"}, redirect: "error"});
  } catch (err) {
    if (err instanceof BridgeUnavailable) throw err;
    throw new BridgeUnavailable("Circle Iris V2 attestation service is unavailable.");
  }
  if (response.status === 404) {
    await response.body?.cancel();
    return {status: "pending"};
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new BridgeUnavailable("Circle Iris V2 attestation service returned an error.");
  }
  let text: string;
  try {
    text = await readBoundedText(response, IRIS_MAX_RESPONSE_BYTES);
  } catch (err) {
    if (err instanceof BridgeUnavailable) throw err;
    throw new BridgeUnavailable("Circle Iris V2 response stream interrupted.");
  }
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new BridgeUnavailable("Circle Iris V2 returned invalid JSON."); }
  if (!isPlainRecord(body) || !Array.isArray(body.messages)) {
    throw new BridgeUnavailable("Circle Iris V2 returned an invalid payload.");
  }
  if (body.messages.length === 0) return {status: "pending"};

  let sawPending = false;
  const complete: (ValidatedIrisMessage & {message: Hex; attestation: Hex})[] = [];
  for (const item of body.messages) {
    if (!isPlainRecord(item)) throw new BridgeUnavailable("Circle Iris V2 returned a malformed message entry.");
    if (item.status !== "complete") {
      sawPending = true;
      continue;
    }
    if (typeof item.message !== "string" || typeof item.attestation !== "string") {
      throw new BridgeUnavailable("Circle Iris V2 returned malformed message bytes.");
    }
    try {
      const parsed = validateIrisMessageEntry(
        item.message,
        item.attestation,
        sourceDomain,
        sourceDomain === 0 && Boolean(filter?.composer),
      );
      complete.push({message: item.message as Hex, attestation: item.attestation as Hex, ...parsed});
    } catch (err) {
      if (filter?.composer && err instanceof BridgeUnavailable) {
        // Ignore non-Base or non-matching sibling CCTP burns in multi-burn Ethereum transactions.
        continue;
      }
      throw err;
    }
  }
  if (complete.length === 0) {
    if (filter?.composer && !sawPending && body.messages.length > 0) {
      throw new BridgeUnavailable("Circle Iris V2 response did not contain a message from the configured BaseRedeemComposer.");
    }
    return {status: "pending"};
  }

  let selected: (ValidatedIrisMessage & {message: Hex; attestation: Hex});
  if (filter?.composer) {
    const composerWord = baseRecipientWord(filter.composer).toLowerCase();
    const ownerWord = filter.owner ? baseRecipientWord(filter.owner).toLowerCase() : null;
    const matches = complete.filter(
      (entry) => entry.messageSender === composerWord && (ownerWord === null || entry.mintRecipient === ownerWord),
    );
    if (matches.length === 1) {
      selected = matches[0]!;
    } else if (matches.length > 1) {
      throw new BaseIrisAmbiguousError("Circle Iris V2 returned multiple Base redemption burns for this transaction; specify owner to disambiguate.");
    } else if (sawPending) {
      return {status: "pending"};
    } else {
      throw new BridgeUnavailable("Circle Iris V2 response did not contain a matching message from the configured BaseRedeemComposer.");
    }
  } else if (complete.length > 1) {
    throw new BaseIrisAmbiguousError("Circle Iris V2 returned multiple complete CCTP burns for this transaction.");
  } else {
    selected = complete[0]!;
  }

  // WEB-E04: Fast Transfer attestations carry an `expirationBlock`; once reached, MessageTransmitterV2 rejects them
  // until Circle re-attests at Standard finality (2000). Never report an expired Fast attestation as `"complete"`.
  if (
    selected.finalityThresholdExecuted < BASE_BRIDGE.cctpStandardFinality &&
    selected.expirationBlock > 0n &&
    filter?.currentSourceBlock !== undefined &&
    filter.currentSourceBlock >= selected.expirationBlock
  ) {
    return {status: "expired", expirationBlock: selected.expirationBlock.toString()};
  }

  return {
    status: "complete",
    message: selected.message,
    attestation: selected.attestation,
    nonce: selected.nonce,
    finalityThresholdExecuted: selected.finalityThresholdExecuted,
    expirationBlock: selected.expirationBlock.toString(),
  };
}

export {BASE_BRIDGE, BASE_MORPHO, BRIDGE_RESPONSE_HEADERS, BridgeUnavailable};
