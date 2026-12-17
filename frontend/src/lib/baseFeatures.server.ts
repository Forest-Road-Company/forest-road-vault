/**
 * Server-only default-OFF switches, Phase-1/Phase-2 deployment loaders, Base read-proxy allowlist,
 * origin guard, Ethereum settlement freeze reader, and Circle Iris V2 attestation client for Base screens.
 * Every switch strictly requires `=== "true"` on Ethereum mainnet (`NEXT_PUBLIC_CHAIN_ID=1`).
 */
import {createPublicClient, decodeFunctionResult, encodeFunctionData, http, type Abi, type Address, type Hex} from "viem";
import {
  BASE_BRIDGE,
  BASE_CANONICAL_ADDRESSES,
  BASE_MAINNET_PIN,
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
import {BASE_READ_SELECTORS} from "./baseWalletRpc.server";
import {rpcProxyOriginAllowed} from "./rpcProxy.server";
import {isPrivateOrReservedHost} from "./serverHostGuard.server";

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

/** Dedicated 405 Method Not Allowed for GET-only `/api/base/*` endpoints (`Allow: GET, HEAD`). */
export function baseGetMethodNotAllowed(): Response {
  return Response.json(
    {ok: false, message: "Only GET is accepted."},
    {status: 405, headers: {...BRIDGE_RESPONSE_HEADERS, Allow: "GET, HEAD"}},
  );
}

/** Dedicated 405 Method Not Allowed for POST-only `/api/base/*` endpoints (`Allow: POST`). */
export function basePostMethodNotAllowed(): Response {
  return Response.json(
    {ok: false, message: "Only POST is accepted."},
    {status: 405, headers: {...BRIDGE_RESPONSE_HEADERS, Allow: "POST"}},
  );
}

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
  return isPrivateOrReservedHost(hostname);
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
function assertBaseCoreBuyAgreement(env: Env): void {
  const rawCore = env.BASE_CORE_DEPLOYMENT_JSON?.trim();
  const rawBuy = env.BASE_BUY_DEPLOYMENT_JSON?.trim();
  if (!rawCore || !rawBuy) return;
  if (rawCore.length > 8192 || rawBuy.length > 8192) {
    throw new BridgeUnavailable("The Base bridge deployment JSON exceeds size limits.");
  }
  let core: BaseCoreBindings;
  let buy: BaseBridgeBindings;
  try {
    core = parseBaseCoreBindings(JSON.parse(rawCore));
    buy = parseBaseBindings(JSON.parse(rawBuy));
  } catch {
    throw new BridgeUnavailable("The Base bridge deployment JSON is invalid.");
  }
  if (
    core.oft.toLowerCase() !== buy.oft.toLowerCase() ||
    core.codeHashes.oft !== buy.codeHashes.oft ||
    core.codeHashes.adapter !== buy.codeHashes.adapter ||
    core.ethereumStartBlock !== buy.ethereumStartBlock ||
    core.baseStartBlock !== buy.baseStartBlock ||
    (core.buyComposer && core.buyComposer.toLowerCase() !== buy.buyComposer.toLowerCase()) ||
    (core.depositComposer && core.depositComposer.toLowerCase() !== buy.depositComposer.toLowerCase()) ||
    (core.curvePool && core.curvePool.toLowerCase() !== buy.curvePool.toLowerCase()) ||
    (core.curveAdapter && core.curveAdapter.toLowerCase() !== buy.curveAdapter.toLowerCase())
  ) {
    throw new BridgeUnavailable("BASE_CORE_DEPLOYMENT_JSON disagrees with BASE_BUY_DEPLOYMENT_JSON.");
  }
}

export function loadBaseCoreBase(env: Env = process.env): BaseCoreBaseConfig {
  if (env.NEXT_PUBLIC_CHAIN_ID !== String(BASE_BRIDGE.ethereumChain)) {
    throw new BridgeUnavailable("Base features require the Ethereum mainnet build profile.");
  }
  assertBaseCoreBuyAgreement(env);
  // Prefer BASE_BUY_DEPLOYMENT_JSON when both are configured (already cross-validated above) so downstream
  // overlap checks (redeem composer, Morpho oracle/rateFeed) always see Phase-2 buy/Curve addresses too.
  const raw = env.BASE_BUY_DEPLOYMENT_JSON?.trim() || env.BASE_CORE_DEPLOYMENT_JSON?.trim();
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
  assertBaseCoreBuyAgreement(env);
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

/**
 * Tracking-only Base buy/mint loader (W-D4(1)): gated ONLY on `NEXT_PUBLIC_BASE_BUY=true`
 * (NOT `BASE_BUY_ENABLED`), so pausing new Base purchases never bricks Step-2 Ethereum execution
 * or permissionless `recoverViaCctp` recovery for in-flight Base CCTP burns.
 */
export function loadBaseBuyTrackingConfig(env: Env = process.env): BaseBridgeBaseConfig {
  if (!baseBuyBuildEnabled(env)) {
    throw new BridgeUnavailable("Base purchase tracking is not enabled.");
  }
  return loadBaseBridgeBase(env);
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
  if (
    composer.toLowerCase() !== BASE_MAINNET_PIN.redeemComposer.toLowerCase() ||
    composerCodeHash !== BASE_MAINNET_PIN.codeHashes.redeemComposer ||
    ethereumStartBlock !== BigInt(BASE_MAINNET_PIN.ethereumStartBlock)
  ) {
    throw new BridgeUnavailable("The Base redemption deployment does not match the pinned Base mainnet manifest.");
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

/** Allowlisted Base read targets & per-target selector allowlists for enabled Base features only (`CRV-WEB-06`). */
export function loadBaseReadTargets(env: Env = process.env): {
  config: BaseCoreBaseConfig;
  targets: Address[];
  selectorsByTarget: ReadonlyMap<string, ReadonlySet<string>>;
} {
  const targets = new Set<Address>();
  const selectorsByTarget = new Map<string, Set<string>>();
  const addTarget = (addr: Address, selectors: ReadonlySet<string>) => {
    targets.add(addr);
    const key = addr.toLowerCase();
    const existing = selectorsByTarget.get(key) ?? new Set<string>();
    for (const s of selectors) existing.add(s);
    selectorsByTarget.set(key, existing);
  };
  let config: BaseCoreBaseConfig | null = null;
  try {
    const buy = loadBaseBuyTrackingConfig(env);
    config ??= buy;
    addTarget(BASE_BRIDGE.baseUsdc, BASE_READ_SELECTORS.usdc);
    addTarget(BASE_BRIDGE.tokenMessengerV2, BASE_READ_SELECTORS.tokenMessengerV2);
    addTarget(BASE_BRIDGE.messageTransmitterV2, BASE_READ_SELECTORS.messageTransmitterV2);
    addTarget(buy.bindings.oft, BASE_READ_SELECTORS.oft);
  } catch { /* Off or unconfigured. */ }
  try {
    const redeem = loadBaseRedeemTrackingConfig(env);
    config ??= redeem;
    addTarget(BASE_BRIDGE.baseUsdc, BASE_READ_SELECTORS.usdc);
    addTarget(BASE_BRIDGE.messageTransmitterV2, BASE_READ_SELECTORS.messageTransmitterV2);
    addTarget(redeem.bindings.oft, BASE_READ_SELECTORS.oft);
  } catch { /* Off or unconfigured. */ }
  try {
    const morpho = loadBaseMorphoConfig(env);
    config ??= morpho;
    for (const addr of baseMorphoReadTargets(morpho.market)) {
      const lower = addr.toLowerCase();
      if (lower === BASE_BRIDGE.baseUsdc.toLowerCase()) addTarget(addr, BASE_READ_SELECTORS.usdc);
      else if (lower === BASE_BRIDGE.morphoBlue.toLowerCase()) addTarget(addr, BASE_READ_SELECTORS.morphoBlue);
      else if (lower === BASE_BRIDGE.baseAdaptiveCurveIrm.toLowerCase()) addTarget(addr, BASE_READ_SELECTORS.irm);
      else if (lower === morpho.market.susdfr.toLowerCase()) addTarget(addr, BASE_READ_SELECTORS.oft);
      else addTarget(addr, BASE_READ_SELECTORS.oracle);
    }
  } catch { /* Off or unconfigured. */ }
  if (!config) throw new BridgeUnavailable("Base reads are unavailable.");
  // Include optional Phase-2 Base Curve pool & adapter whenever any Base feature is active
  // (e.g. redeem-only deployments serving instant Curve sells via optionalBaseCurveDescriptor).
  const curve = optionalBaseCurveDescriptor(env);
  if (curve) {
    addTarget(curve.pool, BASE_READ_SELECTORS.curvePool);
    addTarget(curve.adapter, BASE_READ_SELECTORS.curveAdapter);
  }
  return {config, targets: [...targets], selectorsByTarget};
}

/** Access gate for `/api/base/rpc` and `/api/base/read` (`WEB-A01`): active only when a Base feature is enabled and `BASE_RPC_URL` is configured. */
export function loadBaseReadAccess(env: Env = process.env): {
  config: BaseCoreBaseConfig;
  baseRpc: string;
  targets: Address[];
  selectorsByTarget: ReadonlyMap<string, ReadonlySet<string>>;
} {
  const {config, targets, selectorsByTarget} = loadBaseReadTargets(env);
  if (!config.baseRpc) throw new BridgeUnavailable("Base reads are unavailable.");
  return {config, baseRpc: config.baseRpc, targets, selectorsByTarget};
}

const verifiedBaseChainByUrl = new Set<string>();
const pendingBaseChainChecks = new Map<string, Promise<void>>();

/** Verifies and caches upstream `eth_chainId` once per URL so mispointed RPCs fail closed. */
export async function ensureBaseRpcChainId(
  rpcUrl: string,
  expectedChainId: number = BASE_BRIDGE.baseChain,
  signal?: AbortSignal,
): Promise<void> {
  const cacheKey = `${expectedChainId}:${rpcUrl}`;
  if (verifiedBaseChainByUrl.has(cacheKey)) return;
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
  let pending = pendingBaseChainChecks.get(cacheKey);
  if (!pending) {
    // Decouple shared chain-ID probe from any single caller's AbortSignal so one disconnect cannot poison siblings.
    pending = (async () => {
      const actual = await createBaseRpcClient(rpcUrl, AbortSignal.timeout(BASE_RPC_TIMEOUT_MS)).getChainId();
      if (actual !== expectedChainId) {
        throw new BridgeUnavailable("Base RPC provider returned an unexpected chain ID.");
      }
      verifiedBaseChainByUrl.add(cacheKey);
    })().finally(() => {
      pendingBaseChainChecks.delete(cacheKey);
    });
    pending.catch(() => {});
    pendingBaseChainChecks.set(cacheKey, pending);
  }
  if (!signal) {
    await pending;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("aborted"));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, {once: true});
    pending!.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function makeBoundedTransport(rpcUrl: string, signal?: AbortSignal) {
  return http(rpcUrl, {
    timeout: BASE_RPC_TIMEOUT_MS,
    retryCount: 0,
    fetchFn: (input, init) =>
      bridgeFetch(input, {
        ...init,
        signal: signal ? AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])]) : init?.signal,
      }),
  });
}

/** Bounded Base/Ethereum server RPC clients routed through `bridgeFetch` (no redirects, 1 MiB body cap). */
export function createBaseRpcClient(baseRpcUrl: string, signal?: AbortSignal) {
  return createPublicClient({
    transport: makeBoundedTransport(baseRpcUrl, signal),
  });
}

export function createBaseEthRpcClient(ethRpcUrl: string, signal?: AbortSignal) {
  return createPublicClient({
    transport: makeBoundedTransport(ethRpcUrl, signal),
  });
}

const MAX_BASE_CODE_CACHE = 256;
const BASE_CODE_CACHE_TTL_MS = 5 * 60_000;
const cachedBaseContractCode = new Map<string, {code: Hex; expiresAt: number}>();

function getBoundedBaseCode(key: string, now = Date.now()): Hex | undefined {
  const entry = cachedBaseContractCode.get(key);
  if (!entry) return undefined;
  if (now >= entry.expiresAt) {
    cachedBaseContractCode.delete(key);
    return undefined;
  }
  return entry.code;
}

function setBoundedBaseCode(key: string, code: Hex, now = Date.now()): void {
  cachedBaseContractCode.delete(key);
  if (cachedBaseContractCode.size >= MAX_BASE_CODE_CACHE) {
    const oldest = cachedBaseContractCode.keys().next().value;
    if (oldest !== undefined) cachedBaseContractCode.delete(oldest);
  }
  cachedBaseContractCode.set(key, {code, expiresAt: now + BASE_CODE_CACHE_TTL_MS});
}

/** Test helper: clears module-level verified chainId and immutable contract code caches. */
export function resetBaseReaderCacheForTests(): void {
  verifiedBaseChainByUrl.clear();
  pendingBaseChainChecks.clear();
  cachedBaseContractCode.clear();
}

/** Bounded Base + Ethereum `BridgeReader` instances with cross-request verified chain-id and immutable code caching. */
export function createBaseBridgeReaders(
  ethRpcUrl: string,
  baseRpcUrl: string,
  signal?: AbortSignal,
): {ethereum: BridgeReader; base: BridgeReader} {
  const makeReader = (url: string, chainId: number): BridgeReader => {
    const client = createPublicClient({
      transport: makeBoundedTransport(url, signal),
    });
    const chainCacheKey = `${chainId}:${url}`;
    let chainCheck: Promise<number> | null = null;
    const verifiedChain = (): Promise<number> => {
      if (verifiedBaseChainByUrl.has(chainCacheKey)) return Promise.resolve(chainId);
      chainCheck ??= client
        .getChainId()
        .then((actual) => {
          if (actual === chainId) verifiedBaseChainByUrl.add(chainCacheKey);
          return actual;
        })
        .catch((err) => {
          chainCheck = null;
          throw err;
        });
      return chainCheck;
    };
    return {
      chainId,
      async block(number) {
        const [actual, block] = await Promise.all([
          verifiedChain(),
          client.getBlock(number === undefined ? {blockTag: "latest"} : {blockNumber: number}),
        ]);
        if (actual !== chainId || block.number === null || !block.hash || (number !== undefined && block.number !== number)) {
          throw new BridgeUnavailable("A Base bridge provider returned the wrong network or block.");
        }
        return {number: block.number, hash: block.hash, timestamp: block.timestamp};
      },
      async code(at, block, options) {
        const codeKey = `${chainId}:${url}:${at.toLowerCase()}`;
        if (!options?.skipCache) {
          const cached = getBoundedBaseCode(codeKey);
          if (cached !== undefined) return cached;
        }
        const result = await client.getCode({address: at, blockNumber: block});
        // Only cache non-empty deployed contract runtime code with a bounded TTL; never cache
        // user account probes (skipCache), "0x" EOAs, or revocable EIP-7702 delegation designators.
        if (!options?.skipCache && result && result !== "0x" && !/^0xef0100/i.test(result)) {
          setBoundedBaseCode(codeKey, result);
        }
        return result;
      },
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

/** Optional Phase-2 Base Curve pool descriptor for `/api/base/redeem/quote` (strictly opt-in: `BASE_CURVE_ENABLED === "true"`). */
export function optionalBaseCurveDescriptor(env: Env = process.env): CurvePoolDescriptor | null {
  if (env.BASE_CURVE_ENABLED !== "true") return null;
  try {
    const full = loadBaseBridgeBase(env);
    return baseCurveDescriptorFromBindings(full.bindings);
  } catch {
    return null;
  }
}

/** Reads Ethereum head block number (destination chain for Base -> Ethereum CCTP V2 Fast-attestation `expirationBlock`). */
export async function readBaseEthBlockNumber(ethRpcUrl: string, signal?: AbortSignal): Promise<bigint> {
  await ensureBaseRpcChainId(ethRpcUrl, BASE_BRIDGE.ethereumChain, signal);
  return createBaseEthRpcClient(ethRpcUrl, signal).getBlockNumber();
}

/** Reads Base head block number (destination chain for Ethereum -> Base CCTP V2 Fast-attestation `expirationBlock`). */
export async function readBaseBlockNumber(baseRpcUrl: string, signal?: AbortSignal): Promise<bigint> {
  await ensureBaseRpcChainId(baseRpcUrl, BASE_BRIDGE.baseChain, signal);
  return createBaseRpcClient(baseRpcUrl, signal).getBlockNumber();
}

/** Reads Base `MessageTransmitterV2.usedNonces(bytes32)` (`0x81D40F21F12A8F0E3252Bccb954D722d4c464B64`) to report `baseMinted` (pinned to `blockNumber` when supplied per CRV-FC2-07). */
export async function readBaseCctpNonceUsed(
  baseRpcUrl: string,
  nonce: Hex,
  signal?: AbortSignal,
  blockNumber?: bigint,
): Promise<boolean> {
  await ensureBaseRpcChainId(baseRpcUrl, BASE_BRIDGE.baseChain, signal);
  const used = await createBaseRpcClient(baseRpcUrl, signal).readContract({
    address: BASE_BRIDGE.messageTransmitterV2,
    abi: CCTP_MESSAGE_TRANSMITTER_V2_ABI,
    functionName: "usedNonces",
    args: [nonce],
    ...(blockNumber !== undefined ? {blockNumber} : {}),
  });
  return used !== 0n;
}

/** Reads Ethereum `MessageTransmitterV2.usedNonces(bytes32)` to report whether a Base -> Ethereum CCTP burn was executed/recovered (pinned to `blockNumber` when supplied per CRV-FC2-07). */
export async function readEthCctpNonceUsed(
  ethRpcUrl: string,
  nonce: Hex,
  signal?: AbortSignal,
  blockNumber?: bigint,
): Promise<boolean> {
  await ensureBaseRpcChainId(ethRpcUrl, BASE_BRIDGE.ethereumChain, signal);
  const used = await createBaseEthRpcClient(ethRpcUrl, signal).readContract({
    address: BASE_BRIDGE.messageTransmitterV2,
    abi: CCTP_MESSAGE_TRANSMITTER_V2_ABI,
    functionName: "usedNonces",
    args: [nonce],
    ...(blockNumber !== undefined ? {blockNumber} : {}),
  });
  return used !== 0n;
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
    ethereumExecuted?: boolean;
    composer?: Address;
    hookData?: Hex;
    amountUsdc?: string;
    returnNativeFeeWei?: string;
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
  destinationCaller: string;
  amount: bigint;
  hookData: Hex;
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
  const amount = BigInt(wordAt(messageHex, 216));
  const destinationCaller = wordAt(messageHex, 108);
  const hookData = (byteLen > CCTP_MIN_BURN_MESSAGE_BYTES
    ? `0x${messageHex.slice(2 + CCTP_MIN_BURN_MESSAGE_BYTES * 2).toLowerCase()}`
    : "0x") as Hex;
  const minFin = u32At(messageHex, 140);
  const maxFee = BigInt(wordAt(messageHex, 280));
  const feeExecuted = BigInt(wordAt(messageHex, 312));
  if (
    u32At(messageHex, 0) !== 1 ||
    u32At(messageHex, 4) !== sourceDomain ||
    u32At(messageHex, 8) !== expectedDstDomain ||
    u32At(messageHex, 148) !== 1 ||
    ZERO_HASH.test(nonce) ||
    wordAt(messageHex, 44) !== messengerWord ||
    wordAt(messageHex, 76) !== messengerWord ||
    (sourceDomain === 0 && !ZERO_HASH.test(destinationCaller)) ||
    wordAt(messageHex, 152) !== burnTokenWord ||
    amount === 0n ||
    maxFee >= amount ||
    feeExecuted > maxFee
  ) {
    throw new BridgeUnavailable("Circle Iris V2 message header did not match expected CCTP V2 domains.");
  }
  if (requireRedeemShape) {
    if (byteLen !== CCTP_MIN_BURN_MESSAGE_BYTES) {
      throw new BridgeUnavailable("Circle Iris V2 redeem message carried unexpected hookData.");
    }
    if (
      ZERO_HASH.test(wordAt(messageHex, 184)) ||
      (minFin !== BASE_BRIDGE.cctpFastFinality && minFin !== BASE_BRIDGE.cctpStandardFinality) ||
      (finalityThresholdExecuted !== BASE_BRIDGE.cctpFastFinality && finalityThresholdExecuted !== BASE_BRIDGE.cctpStandardFinality) ||
      finalityThresholdExecuted < minFin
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
    destinationCaller,
    amount,
    hookData,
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
 * Per-client rate-limit key (`WEB-E04`, `CRV-WEB-24`):
 * - On Vercel (`VERCEL === "1"`): prefers `x-vercel-forwarded-for`, falling back to `x-real-ip` and then
 *   rightmost `x-forwarded-for` so a missing `x-vercel-forwarded-for` header cannot collapse unrelated callers
 *   into a single global `"unknown"` bucket.
 * - Off Vercel: only trusts `x-forwarded-for` / `x-real-ip` when `TRUST_PROXY_HEADERS === "true"`; otherwise
 *   returns `"local"` so untrusted callers cannot spoof arbitrary rate-limit buckets.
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
  if (env.TRUST_PROXY_HEADERS === "true") {
    return normalizeClientKey(
      rightmostHeaderValue(request.headers.get("x-forwarded-for"))
        ?? rightmostHeaderValue(request.headers.get("x-real-ip"))
        ?? "",
    ) || "local";
  }
  return "local";
}

export function checkBaseRedeemStatusRateLimit(
  clientKey: string,
  now = Date.now(),
  maxPerMinute = BASE_STATUS_RATE_MAX,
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
  if (history.length >= maxPerMinute) {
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

/** Shared per-IP sliding-window rate-limit guard for Base, BSC & Solana quote/read/RPC routes. */
export function checkBridgeRouteRateLimit(
  request: Request,
  bucket: string,
  maxPerMinute = 60,
  now = Date.now(),
  env: Env = process.env,
): Response | null {
  const key = `${bucket}:${baseStatusClientKey(request, env)}`;
  const limit = checkBaseRedeemStatusRateLimit(key, now, maxPerMinute);
  if (limit.allowed) return null;
  return Response.json(
    {ok: false, message: "Too many requests; slow down and retry shortly."},
    {status: 429, headers: {...BRIDGE_RESPONSE_HEADERS, "retry-after": String(limit.retryAfterSec)}},
  );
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
  filter?: {
    composer?: Address;
    allowedComposers?: readonly Address[];
    owner?: Address;
    /** Destination-chain head block number (`expirationBlock` is enforced against destination `block.number` per Circle CCTP V2). */
    currentDestinationBlock?: bigint;
    signal?: AbortSignal;
  },
): Promise<BaseIrisStatus> {
  if (!TX_HASH.test(txHash) || ZERO_HASH.test(txHash)) throw new Error("Invalid transaction hash.");
  const url = `${irisOrigin}/v2/messages/${sourceDomain}?transactionHash=${txHash.toLowerCase()}`;
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "GET",
      headers: {accept: "application/json"},
      redirect: "error",
      ...(filter?.signal ? {signal: filter.signal} : {}),
    });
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
        sourceDomain === 0 && Boolean(filter?.composer || filter?.allowedComposers?.length),
      );
      complete.push({message: item.message as Hex, attestation: item.attestation as Hex, ...parsed});
    } catch (err) {
      if ((filter?.composer || filter?.allowedComposers?.length) && err instanceof BridgeUnavailable) {
        // Ignore non-Base or non-matching sibling CCTP burns in multi-burn transactions.
        continue;
      }
      throw err;
    }
  }
  if (complete.length === 0) {
    if ((filter?.composer || filter?.allowedComposers?.length) && !sawPending && body.messages.length > 0) {
      throw new BridgeUnavailable("Circle Iris V2 response did not contain a message matching the configured Base composer.");
    }
    return {status: "pending"};
  }

  let selected: (ValidatedIrisMessage & {message: Hex; attestation: Hex});
  let matchedComposer: Address | undefined;
  if (sourceDomain === 0 && (filter?.composer || filter?.allowedComposers?.length)) {
    const list = filter.composer ? [filter.composer] : filter.allowedComposers!;
    const byWord = new Map(list.map((c) => [baseRecipientWord(c).toLowerCase(), c]));
    const ownerWord = filter.owner ? baseRecipientWord(filter.owner).toLowerCase() : null;
    const matches = complete.filter(
      (entry) => byWord.has(entry.messageSender) && (ownerWord === null || entry.mintRecipient === ownerWord),
    );
    if (matches.length === 1) {
      selected = matches[0]!;
      matchedComposer = byWord.get(selected.messageSender);
    } else if (matches.length > 1) {
      throw new BaseIrisAmbiguousError("Circle Iris V2 returned multiple Base burns for this transaction; specify owner to disambiguate.");
    } else if (sawPending) {
      return {status: "pending"};
    } else {
      throw new BridgeUnavailable("Circle Iris V2 response did not contain a matching message from the configured Base composer.");
    }
  } else if (sourceDomain === 6 && filter?.allowedComposers?.length) {
    // Base -> Ethereum CCTP V2 buy/mint burns pin BOTH mintRecipient and destinationCaller to the Ethereum composer.
    const byWord = new Map(filter.allowedComposers.map((c) => [baseRecipientWord(c).toLowerCase(), c]));
    const ownerWord = filter.owner ? baseRecipientWord(filter.owner).toLowerCase() : null;
    const matches = complete.filter((entry) => {
      if (!byWord.has(entry.mintRecipient)) return false;
      if (entry.destinationCaller !== entry.mintRecipient) return false;
      const hookBytes = (entry.hookData.length - 2) / 2;
      if (hookBytes !== 96 && hookBytes !== 128) return false;
      if (ownerWord !== null) {
        // 96-byte deposit hookData: [recipient(0..32), minShares(32..64), deadline(64..96)]
        // 128-byte buy hookData:    [routeId(0..32), recipient(32..64), minShares(64..96), deadline(96..128)]
        const recipientOffset = hookBytes === 96 ? 0 : 32;
        const recipientWord = `0x${entry.hookData.slice(2 + recipientOffset * 2, 2 + (recipientOffset + 32) * 2).toLowerCase()}`;
        if (recipientWord !== ownerWord && entry.messageSender !== ownerWord) return false;
      }
      return true;
    });
    if (matches.length === 1) {
      selected = matches[0]!;
      matchedComposer = byWord.get(selected.mintRecipient);
    } else if (matches.length > 1) {
      throw new BaseIrisAmbiguousError("Circle Iris V2 returned multiple Base purchase burns for this transaction.");
    } else if (sawPending) {
      return {status: "pending"};
    } else {
      throw new BridgeUnavailable("Circle Iris V2 response did not contain a burn targeting a configured Base composer.");
    }
  } else if (complete.length > 1) {
    throw new BaseIrisAmbiguousError("Circle Iris V2 returned multiple complete CCTP burns for this transaction.");
  } else {
    selected = complete[0]!;
  }

  // WEB-E04: Fast Transfer attestations carry a destination-chain `expirationBlock`; once reached on the
  // destination chain, MessageTransmitterV2 rejects them until re-attested at Standard finality (2000).
  if (
    selected.finalityThresholdExecuted < BASE_BRIDGE.cctpStandardFinality &&
    selected.expirationBlock > 0n &&
    filter?.currentDestinationBlock !== undefined &&
    filter.currentDestinationBlock >= selected.expirationBlock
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
    ...(matchedComposer ? {composer: matchedComposer} : {}),
    ...(sourceDomain === 6 ? {hookData: selected.hookData, amountUsdc: selected.amount.toString()} : {}),
  };
}

export {BASE_BRIDGE, BASE_MORPHO, BRIDGE_RESPONSE_HEADERS, BridgeUnavailable};
