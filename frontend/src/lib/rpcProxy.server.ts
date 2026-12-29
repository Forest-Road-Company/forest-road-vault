/**
 * The same-origin JSON-RPC proxy behind `/api/rpc` (owner decision, 6 November 2026).
 *
 * WHY IT EXISTS. Every NEXT_PUBLIC_ value is compiled into the browser bundle, so a provider URL
 * there publishes its key. A domain allowlist at the provider stops a browser on another site, but a
 * script can send any Origin header it likes and spend the account's compute units, and the
 * protocol's keepers draw on the same account. The browser now reads through this route, the
 * provider URL lives only in the server-only RPC_PROXY_UPSTREAM_URL, and the route admits only the
 * request shapes the site itself sends. Volume is limited per IP by a Vercel WAF rule in front of
 * the route, not here.
 *
 * WHAT IT REFUSES, in order:
 *   - a foreign Origin, or `Sec-Fetch-Site: cross-site` (403); a missing Origin is allowed;
 *   - a body that is not JSON (415), or over 256 KiB declared or actual (413);
 *   - anything but one JSON-RPC 2.0 request or a batch of 1 to 20, each with an id and a string
 *     method (400);
 *   - per entry, with a JSON-RPC error in a 200 answer so a batch fails only that entry: a method
 *     off the allowlist (-32601), or an eth_getLogs that names no contract address (-32602).
 *
 * WHAT IT NEVER SAYS. No answer and no log line carries the upstream URL, its key or a raw fetch
 * error: Node's fetch causes, and viem's error messages, embed the URL. Failures use fixed labels.
 * An upstream answer that echoes any part of the upstream URL is replaced by a fixed 502.
 *
 * WHAT PASSES THROUGH. The upstream's own answer to each forwarded entry, result or JSON-RPC error
 * (revert data included), under the client's id, uncached. That includes a 400 whose body answers
 * every entry, which is how Alchemy reports invalid params. Any other non-2xx, a timeout, a network
 * error or a malformed answer is the proxy's fixed failure (429, 502, 504), answered per entry.
 * An answer over 4,000,000 bytes (Vercel refuses a function body over 4.5 MB) loses its largest
 * entries, each to the named -32008 "too big" error, until the rest fits.
 *
 * THE UPSTREAM. Read per request from RPC_PROXY_UPSTREAM_URL and from nothing else: https only, no
 * credentials or fragment, and never a loopback or private address on mainnet or Sepolia. Before the
 * first forward, each instance checks that the upstream's eth_chainId is this build's chain. A
 * mismatch is remembered and refuses everything (503). A failed check is not remembered, in either
 * direction: the next request checks again.
 */

import {
  decodeAbiParameters,
  decodeFunctionData,
  getAddress,
  isAddress,
  multicall3Abi,
  parseAbi,
  parseAbiParameters,
  recoverTypedDataAddress,
  toFunctionSelector,
  type Address,
  type Hex,
} from "viem";
import {CHAIN_ID, CONTRACTS} from "@/config/contracts";
import {MORPHO_MARKET, MORPHO_MARKET_ABI} from "@/lib/morphoMarket";
import {
  RPC_PROXY_CHAIN_PROBE_TIMEOUT_MS,
  RPC_PROXY_MAX_BATCH,
  RPC_PROXY_MAX_BODY_BYTES,
  RPC_PROXY_UPSTREAM_TIMEOUT_MS,
} from "@/lib/rpcProxyShared";
import {isPrivateOrReservedHost} from "@/lib/serverHostGuard.server";
import {
  ECV_BROWSER_WRITE_SIGNATURES,
  ECV_DISCOUNT_ROUTER_WRITE_SIGNATURES,
  INT128_MAX,
  resolveEquityCarryVaults,
} from "@/lib/equityCarryVault";
import {YN_VAULT_READ_SIGNATURES, YN_VAULT_WRITE_SIGNATURES} from "@/lib/yieldNetworkVault";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const MORPHO_BLUE_MAINNET = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";
const MORPHO_ORACLE_MAINNET = "0xa60a8c2824a2696d9d3ff05870cfa3c01bf9c4eb";
const MORPHO_IRM_MAINNET = "0x870ac11d48b15db9a138cf899d20f13f79ba00bc";
const TREASURY_SAFE_MAINNET = "0x0687a13c490b2573d4666fb3a7c21826a621215e";
const SAFE_MULTISEND_CALL_ONLY_MAINNET = "0x40a2accbd92bca938b02010e17a5b8929b49130d";
const MULTICALL3_MAINNET = "0xca11bde05977b3631167028862be2a173976ca11";
const V4_QUOTER_MAINNET = "0x52f0e24d1c21c8a0cb1e5a5dd6198556bd9e1203";
const UNIVERSAL_ROUTER_MAINNET = "0x66a9893cc07d91d95644aedd05d03f95e1dba8af";
const V4_POSITION_MANAGER_MAINNET = "0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e";
const V4_STATE_VIEW_MAINNET = "0x7ffe42c4a5deea5b0fec41c94c136cf115597227";
const PERMIT2_MAINNET = "0x000000000022d473030f116ddee9f6b43ac78ba3";
const V2_FACTORY_MAINNET = "0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f";
const V2_ROUTER_MAINNET = "0x7a250d5630b4cf539739df2c5dacb4c659f2488d";
/** Deterministic CREATE2 Uniswap v2 USDC/sUSDfr pair address for post-mint verification on /liquidity/susdfr-v2. */
const V2_PAIR_USDC_SUSDFR_MAINNET = "0xa3a922ecfa8cb41154aca336462c822f16fefab4";
const TOKEN_MESSENGER_V2_MAINNET = "0x28b5a0e9c621a5badaa536219b3a228c8168cf5d";
const MESSAGE_TRANSMITTER_V2_MAINNET = "0x81d40f21f12a8f0e3252bccb954d722d4c464b64";
const LIQUIDITY_OPERATOR_MAINNET = "0x7fde637d685a5486ccb1b0a8ef658ad1a08e8337";
const ETH_USDC_MAINNET = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const ETH_USDT_MAINNET = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const ETH_USDFR_MAINNET = "0xcc07e7c4e5e35affd47b351e420a22c667d7f83d";
const ETH_SUSDFR_MAINNET = "0xaf559d1d59b33ca4b950ab2091372af8a773e234";
/** LMV Stage 2 ConservativeExitImpairmentSource installed on `sUSDfr.impairmentSource()` at cutover. */
const CONSERVATIVE_EXIT_IMPAIRMENT_SOURCE_MAINNET = "0x43854ee26d293d9f5e4b01045ed4c2013964e8cc";

/** Forest Road's USDC/sUSDfr Morpho Blue market ID; Morpho Blue eth_getLogs must pin topics[1] to this market. */
export const RPC_PROXY_MORPHO_MARKET_ID =
  "0xf25b12a81e96dfcc882038cd53ec32a6d74ac46186c867ade041d1cf34e2e897";
export const RPC_PROXY_MAX_FULL_BLOCKS_PER_BATCH = 1;
export const RPC_PROXY_MAX_MORPHO_LOG_BLOCK_SPAN = 10_000n;
/** CRV-FC-02: reject gas < 21,000 (including "0x0", which Geth/Alchemy treat as uncapped) and cap at 5,000,000. */
export const RPC_PROXY_MIN_CALL_GAS = 21_000n;
export const RPC_PROXY_MAX_CALL_GAS = 5_000_000n;
/**
 * Targeted ceiling strictly for Ethereum mainnet `BscRedeemComposer.completeWithMarketFallback(bytes32)`
 * at depth === 0: par attempt (3M) + market fallback legs require ~5.2M gas (`REDEEM.marketEntryGas = 6_000_000n`).
 * All other contracts and selectors remain strictly capped at `RPC_PROXY_MAX_CALL_GAS` (5,000,000).
 */
export const RPC_PROXY_BSC_REDEEM_MARKET_FALLBACK_MAX_GAS = 6_000_000n;
const BSC_REDEEM_COMPOSER_MAINNET = "0x3bbef9a3dd57861cdae35e1c88254bc5bf91530c";
const COMPLETE_WITH_MARKET_FALLBACK_SELECTOR = toFunctionSelector(
  "completeWithMarketFallback(bytes32)",
).toLowerCase();
export const RPC_PROXY_MAX_CALL_DATA_BYTES = 32_768;
/** Covers up to 36 facilities in useBookFacilities' single atomic aggregate3 read (within 32 KiB calldata cap). */
export const RPC_PROXY_MAX_MULTICALL_CALLS = 160;
const MULTICALL3_AGGREGATE3_SELECTOR = toFunctionSelector("aggregate3((address,bool,bytes)[])").toLowerCase();
const MULTICALL3_GET_CURRENT_BLOCK_TIMESTAMP_SELECTOR = toFunctionSelector("getCurrentBlockTimestamp()").toLowerCase();
const MULTICALL3_GET_BLOCK_NUMBER_SELECTOR = toFunctionSelector("getBlockNumber()").toLowerCase();
const V4_PM_MULTICALL_SELECTOR = toFunctionSelector("multicall(bytes[])").toLowerCase();
const V4_PM_INIT_POOL_SELECTOR = toFunctionSelector(
  "initializePool((address,address,uint24,int24,address),uint160)",
).toLowerCase();
const V4_PM_PERMIT_BATCH_SELECTOR = toFunctionSelector(
  "permitBatch(address,((address,uint160,uint48,uint48)[],address,uint256),bytes)",
).toLowerCase();
const V4_PM_MODIFY_LIQUIDITIES_SELECTOR = toFunctionSelector("modifyLiquidities(bytes,uint256)").toLowerCase();
export const RPC_PROXY_MAINNET_MIN_HISTORY_BLOCK = 25_000_000n;
export const RPC_PROXY_MAX_LOG_ADDRESSES = 8;
export const RPC_PROXY_MAX_TOPIC_ENTRIES = 16;
export const RPC_PROXY_RATE_LIMIT_WINDOW_MS = 60_000;
export const RPC_PROXY_DEFAULT_RATE_LIMIT_MAX = 240;
const RPC_PROXY_RATE_MAX_BUCKETS = 10_000;
const CHAIN_MISMATCH_TTL_MS = 60_000;

/** Canonical Ethereum mainnet bridge adapters & composers used by Base/BSC/Solana Step-2 trackers. */
const MAINNET_BRIDGE_CALL_ADDRESSES: readonly string[] = [
  "0x9022d706d15273865dbf3deaa34d0ddc465524ab",
  "0x98ed35df2cffe56f64ea59cda99d887d2252a66f",
  "0x128f22b3b25d167e6a4712bcaa275d9a62c074f1",
  "0x035297eff0e3512353ce14603ad5d058d6a208c8",
  "0x7756a05d04ff368e8a3fc46d97395db7e5306de1",
  "0xaeb2bb8604315143b86a5a9518655b3a3a0a67e7",
  BSC_REDEEM_COMPOSER_MAINNET,
  "0x47037b3e051f1b2162e79cde52ab83b877ed0347",
  "0xca76b0d8b90e7ea867e41a9921e4dd98f69e74cc",
  "0x4b028316499e4af5a668759183cc652812f9b266",
  "0x3e8119c9f9dce49b6098210a188c51b034867b0f",
];

/** Canonical Ethereum mainnet third-party / bridge contracts (generic dispatchers MultiSendCallOnly, PoolManager, OpsSafe removed per CRV-FC-02). */
const MAINNET_EXTRA_CALL_ADDRESSES: readonly string[] = [
  MULTICALL3_MAINNET,
  MORPHO_BLUE_MAINNET,
  MORPHO_ORACLE_MAINNET,
  MORPHO_IRM_MAINNET,
  TREASURY_SAFE_MAINNET,
  V4_QUOTER_MAINNET,
  UNIVERSAL_ROUTER_MAINNET,
  V4_POSITION_MANAGER_MAINNET,
  V4_STATE_VIEW_MAINNET,
  PERMIT2_MAINNET,
  V2_FACTORY_MAINNET,
  V2_ROUTER_MAINNET,
  V2_PAIR_USDC_SUSDFR_MAINNET,
  TOKEN_MESSENGER_V2_MAINNET,
  MESSAGE_TRANSMITTER_V2_MAINNET,
  CONSERVATIVE_EXIT_IMPAIRMENT_SOURCE_MAINNET,
  ...MAINNET_BRIDGE_CALL_ADDRESSES,
];

function selectorSet(signatures: readonly string[]): ReadonlySet<string> {
  return new Set(signatures.map((sig) => toFunctionSelector(sig).toLowerCase()));
}

const ERC20_SELECTORS = selectorSet([
  "balanceOf(address)",
  "allowance(address,address)",
  "approve(address,uint256)",
  "decimals()",
  "totalSupply()",
  "symbol()",
  "name()",
]);
const SEPOLIA_USDC_SELECTORS = selectorSet([
  "balanceOf(address)",
  "allowance(address,address)",
  "approve(address,uint256)",
  "decimals()",
  "totalSupply()",
  "symbol()",
  "name()",
  "mint(address,uint256)",
]);
const PROTOCOL_CONTRACT_SELECTORS: Readonly<Record<string, ReadonlySet<string>>> = {
  USDfr: ERC20_SELECTORS,
  sUSDfr: selectorSet([
    "balanceOf(address)",
    "allowance(address,address)",
    "approve(address,uint256)",
    "decimals()",
    "totalSupply()",
    "symbol()",
    "name()",
    "deposit(uint256,address)",
    "previewDeposit(uint256)",
    "convertToAssets(uint256)",
    "convertToShares(uint256)",
    "previewRedeem(uint256)",
    "currentExchangeRate()",
    "totalAssets()",
    "unvestedYield()",
    "yieldVestingPeriod()",
    "impairmentSource()",
    "performanceFeeBps()",
    "maxPerformanceFeeBps()",
    "managementFeeBps()",
    "maxManagementFeeBps()",
    "managementFeeYear()",
    "highWaterMark()",
    "feeExchangeRate()",
    "feeRecipient()",
    "lastFeeAccrual()",
    "unresolvedPastDueExposure()",
    "pointsModule()",
    "paused()",
  ]),
  MintRedeemController: selectorSet([
    "mint(uint256)",
    "redeem(uint256)",
    "redeem(uint256,uint256,uint256)",
    "previewRedeem(uint256)",
    "totalUSDfr()",
    "paused()",
  ]),
  ReserveManager: selectorSet([
    "idleReserve()",
    "idleCustodyShortfall()",
    "observeIdleUSDC()",
    "deployedPrincipal()",
    "deployedTo(uint256)",
    "totalBackingValue()",
    "recognizedBackingValue()",
    "reserveLossExitsLocked()",
    "accruedDebt(uint256)",
    "paused()",
  ]),
  RedemptionQueue: selectorSet([
    "requestRedeem(uint256)",
    "claim(uint256)",
    "request(uint256)",
    "totalRequests()",
    "head()",
    "currentEpoch()",
    "epochEndsAt()",
    "isSettling()",
    "settlementBudgetRemaining()",
    "redeemCooldown()",
    "minRedemptionValue()",
    "eligibleToSettleAt(uint256)",
    "availableLiquidity()",
    "totalQueuedShares()",
    "paused()",
  ]),
  ComplianceRegistry: selectorSet([
    "isAllowed(address)",
    "canTransfer(address,address,address)",
    "isProtocolExempt(address)",
    "isJurisdictionBlocked(address)",
  ]),
  ClaimBridge: selectorSet([
    "totalOriginated()",
    "facility(uint256)",
  ]),
  CollateralRegistry: selectorSet([
    "totalBookExposure()",
    "classParams(uint256)",
  ]),
  CuratorModule: selectorSet([
    "poolBalance(uint256)",
    "isApprovedCurator(uint256,address)",
    "postedOf(uint256,address)",
    "firstLossTarget(uint256)",
    "requiredFirstLoss(uint256)",
    "headroom(uint256)",
    "unresolvedDefaults(uint256)",
    "poolRound(uint256)",
    "custodyFreezeActive()",
    "paused()",
    "postFirstLoss(uint256,uint256)",
    "withdrawFirstLoss(uint256,uint256)",
    "claimClosedRound(uint256,address)",
  ]),
  WaterfallEngine: selectorSet([
    "protocolFeeBps()",
    "originationFeeBps(uint256)",
    "feeRecipient()",
  ]),
  AssessedImpairmentSource: selectorSet([
    "pendingSeniorImpairment()",
    "performanceFeeImpairment()",
  ]),
  AttestationOracle: selectorSet([
    "latestValuation(uint256)",
  ]),
  PointsModule: selectorSet([
    "pointsOfWallet(address)",
    "pointsBreakdown(address)",
    "trackedBalances(address)",
    "curatorTracked(address,uint256)",
    "curatorPointsInClass(address,uint256)",
    "curatorFreezeStatus(address,uint256)",
    "ratePerUnitDay()",
    "usdfrMultiplierBps()",
    "curatorMultiplierBps()",
    "rateEpochCount()",
    "reconcile(address)",
  ]),
  sGROVE: selectorSet([
    "coverageCapacity()",
    "coverageReserve()",
  ]),
};

/**
 * CRV-YN-FE-01 / CRV-YN-FE-02: Optional YieldNetworkVault partner wrapper selectors.
 * Least-privilege: exact 22 reads + 7 browser-simulated writes used by `/yn` (NO `checkpoint()`,
 * NO `getUserRequestIds(address)`, NO unused view surface). Active ONLY when
 * `NEXT_PUBLIC_YN_VAULT_ENABLED === "true"` with a strict EIP-55 checksummed, unpadded address.
 */
const YIELD_NETWORK_VAULT_READ_SELECTORS: ReadonlySet<string> = selectorSet(YN_VAULT_READ_SIGNATURES);
const YIELD_NETWORK_VAULT_WRITE_SELECTORS: ReadonlySet<string> = selectorSet(YN_VAULT_WRITE_SIGNATURES);
const YIELD_NETWORK_VAULT_SELECTORS: ReadonlySet<string> = new Set([
  ...YIELD_NETWORK_VAULT_READ_SELECTORS,
  ...YIELD_NETWORK_VAULT_WRITE_SELECTORS,
]);
const YN_RESERVED_NON_VAULT_TARGETS: ReadonlySet<string> = new Set([
  MULTICALL3_MAINNET,
  TREASURY_SAFE_MAINNET,
  MORPHO_BLUE_MAINNET,
  MORPHO_ORACLE_MAINNET,
  MORPHO_IRM_MAINNET,
  V4_QUOTER_MAINNET,
  UNIVERSAL_ROUTER_MAINNET,
  V4_POSITION_MANAGER_MAINNET,
  V4_STATE_VIEW_MAINNET,
  PERMIT2_MAINNET,
  V2_FACTORY_MAINNET,
  V2_ROUTER_MAINNET,
  V2_PAIR_USDC_SUSDFR_MAINNET,
  TOKEN_MESSENGER_V2_MAINNET,
  MESSAGE_TRANSMITTER_V2_MAINNET,
]);

/**
 * Optional Equity-Carry Vault (`frQQQ` / `frSPY`) browser preflight-simulation & gas-estimation selectors.
 * Least-privilege: exact 7 write/simulation selectors strictly at depth === 0 (never inside Multicall3).
 * Active ONLY when `NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED === "true"` with strict EIP-55 addresses.
 */
const ECV_VAULT_WRITE_SELECTORS: ReadonlySet<string> = selectorSet(ECV_BROWSER_WRITE_SIGNATURES);
const ECV_DISCOUNT_ROUTER_WRITE_SELECTORS: ReadonlySet<string> = selectorSet(
  ECV_DISCOUNT_ROUTER_WRITE_SIGNATURES,
);
const ECV_DISCOUNT_SWAP_EXACT_IN_SELECTOR = toFunctionSelector(
  "swapExactIn(address,bool,uint256,uint256,address,uint256)",
).toLowerCase();
const ECV_DEPLOY_TARGET_TRANCHE_SELECTOR = toFunctionSelector(
  "deployTargetTranche(uint256,uint256,(uint256,uint256,uint256,bytes)[],bytes[])",
).toLowerCase();

/**
 * Enforces canonical 196-byte fixed-ABI encoding on `EquityCarryDiscountRouter.swapExactIn` simulations
 * (4-byte selector + 6 fixed 32-byte words) and pins `hook` strictly to an enabled ECV Discount Hook bound
 * to that router, preventing arbitrary hook contract calls through `/api/rpc`.
 */
function isCanonicalEcvDiscountSwapExactIn(
  hexData: string,
  allowedHooks: ReadonlySet<string> | undefined,
): boolean {
  if (!allowedHooks || allowedHooks.size === 0) return false;
  if (hexData.length !== 2 + 196 * 2) return false;
  const hookTop12 = hexData.slice(10, 34);
  if (hookTop12 !== "000000000000000000000000") return false;
  const hookAddr = `0x${hexData.slice(34, 74).toLowerCase()}`;
  if (hookAddr === ZERO_ADDRESS || !allowedHooks.has(hookAddr)) return false;
  const isUserSellWord = hexData.slice(74, 138);
  if (
    isUserSellWord !== "0000000000000000000000000000000000000000000000000000000000000000" &&
    isUserSellWord !== "0000000000000000000000000000000000000000000000000000000000000001"
  ) {
    return false;
  }
  const amountIn = BigInt(`0x${hexData.slice(138, 202)}`);
  if (amountIn === 0n || amountIn > INT128_MAX) return false;
  const receiverTop12 = hexData.slice(266, 290);
  if (receiverTop12 !== "000000000000000000000000") return false;
  const receiverAddr = `0x${hexData.slice(290, 330).toLowerCase()}`;
  if (receiverAddr === ZERO_ADDRESS) return false;
  return true;
}

/**
 * Enforces canonical empty dynamic arrays (`[], []`) on browser `deployTargetTranche` simulations:
 * exact 196 bytes (4-byte selector + borrowUsdc + minTargetOut + offset 0x80 + offset 0xa0 + len 0 + len 0),
 * preventing unauthenticated callers from feeding arbitrary nested split-leg bytes into `/api/rpc`.
 */
function isCanonicalEmptyDeployTargetTranche(hexData: string): boolean {
  if (hexData.length !== 2 + 196 * 2) return false;
  const word2 = hexData.slice(10 + 64 * 2, 10 + 64 * 3).toLowerCase();
  const word3 = hexData.slice(10 + 64 * 3, 10 + 64 * 4).toLowerCase();
  const word4 = hexData.slice(10 + 64 * 4, 10 + 64 * 5).toLowerCase();
  const word5 = hexData.slice(10 + 64 * 5, 10 + 64 * 6).toLowerCase();
  return (
    word2 === "0000000000000000000000000000000000000000000000000000000000000080" &&
    word3 === "00000000000000000000000000000000000000000000000000000000000000a0" &&
    word4 === "0000000000000000000000000000000000000000000000000000000000000000" &&
    word5 === "0000000000000000000000000000000000000000000000000000000000000000"
  );
}

const ECV_PROXY_BINDINGS_CACHE_MAX = 8;
const ecvProxyBindingsCache = new Map<
  string,
  {readonly vaults: readonly string[]; readonly routerHooks: ReadonlyMap<string, ReadonlySet<string>>}
>();

function ecvBindingsEnvKey(chainId: number, env: Readonly<Record<string, string | undefined>>): string {
  return [
    String(chainId),
    env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED ?? "",
    env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS ?? "",
    env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS ?? "",
    env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS ?? "",
    env.NEXT_PUBLIC_EQUITY_CARRY_DISCOUNT_HOOK_ENABLED ?? "",
    env.NEXT_PUBLIC_EQUITY_CARRY_DISCOUNT_ROUTER_ADDRESS ?? "",
    env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_DISCOUNT_HOOK_ADDRESS ?? "",
    env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_DISCOUNT_HOOK_ADDRESS ?? "",
  ].join("\u001f");
}

function resolveEcvProxyBindings(
  chainId: number,
  env: Readonly<Record<string, string | undefined>> = process.env,
): {readonly vaults: readonly string[]; readonly routerHooks: ReadonlyMap<string, ReadonlySet<string>>} {
  const useCache = env === process.env;
  const cacheKey = useCache ? ecvBindingsEnvKey(chainId, env) : "";
  if (useCache) {
    const cached = ecvProxyBindingsCache.get(cacheKey);
    if (cached) return cached;
  }

  const configured = resolveEquityCarryVaults(env, chainId);
  const vaults: string[] = [];
  const vaultSet = new Set<string>();
  const acceptedVaults: typeof configured = [];
  for (const v of configured) {
    const lower = v.address.toLowerCase();
    if (lower !== ZERO_ADDRESS && !YN_RESERVED_NON_VAULT_TARGETS.has(lower)) {
      vaults.push(lower);
      vaultSet.add(lower);
      acceptedVaults.push(v);
    }
  }
  const routerHooks = new Map<string, Set<string>>();
  for (const v of acceptedVaults) {
    const routerLower = v.discountRouterAddress?.toLowerCase();
    const hookLower = v.discountHookAddress?.toLowerCase();
    if (
      !routerLower ||
      !hookLower ||
      routerLower === ZERO_ADDRESS ||
      hookLower === ZERO_ADDRESS ||
      hookLower === routerLower ||
      YN_RESERVED_NON_VAULT_TARGETS.has(routerLower) ||
      YN_RESERVED_NON_VAULT_TARGETS.has(hookLower) ||
      vaultSet.has(routerLower) ||
      vaultSet.has(hookLower)
    ) {
      continue;
    }
    let hooks = routerHooks.get(routerLower);
    if (!hooks) {
      hooks = new Set<string>();
      routerHooks.set(routerLower, hooks);
    }
    hooks.add(hookLower);
  }
  const result = {vaults, routerHooks};
  if (useCache) {
    if (ecvProxyBindingsCache.size >= ECV_PROXY_BINDINGS_CACHE_MAX) {
      ecvProxyBindingsCache.clear();
    }
    ecvProxyBindingsCache.set(cacheKey, result);
  }
  return result;
}

function enabledYnVaultAddress(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  if (env.NEXT_PUBLIC_YN_VAULT_ENABLED !== "true") return null;
  const raw = env.NEXT_PUBLIC_YN_VAULT_ADDRESS;
  if (!raw || raw !== raw.trim()) return null;
  if (!isAddress(raw, {strict: true}) || getAddress(raw) !== raw) return null;
  const lower = raw.toLowerCase();
  if (lower === ZERO_ADDRESS || YN_RESERVED_NON_VAULT_TARGETS.has(lower)) return null;
  return lower;
}

const MORPHO_BLUE_READ_SELECTORS = selectorSet([
  "idToMarketParams(bytes32)",
  "market(bytes32)",
  "position(bytes32,address)",
]);
const MORPHO_BLUE_ACTION_SELECTORS = selectorSet([
  "supply((address,address,address,address,uint256),uint256,uint256,address,bytes)",
  "withdraw((address,address,address,address,uint256),uint256,uint256,address,address)",
  "supplyCollateral((address,address,address,address,uint256),uint256,address,bytes)",
  "withdrawCollateral((address,address,address,address,uint256),uint256,address,address)",
  "borrow((address,address,address,address,uint256),uint256,uint256,address,address)",
  "repay((address,address,address,address,uint256),uint256,uint256,address,bytes)",
]);
const MORPHO_ORACLE_SELECTORS = selectorSet([
  "price()",
  "vault()",
  "controller()",
  "reserves()",
  "loanToken()",
  "ONE_SHARE()",
]);
const MORPHO_IRM_SELECTORS = selectorSet([
  "borrowRateView((address,address,address,address,uint256),(uint128,uint128,uint128,uint128,uint128,uint128))",
]);
const SAFE_VIEW_SELECTORS = selectorSet([
  "nonce()",
  "getOwners()",
  "getThreshold()",
]);
const SAFE_SIMULATE_AND_REVERT_SELECTOR = toFunctionSelector("simulateAndRevert(address,bytes)").toLowerCase();
const MULTISEND_SELECTOR = toFunctionSelector("multiSend(bytes)").toLowerCase();
const PERMIT2_SELECTORS = selectorSet([
  "allowance(address,address,address)",
  "DOMAIN_SEPARATOR()",
]);
const V4_STATE_VIEW_SELECTORS = selectorSet([
  "getSlot0(bytes32)",
  "getLiquidity(bytes32)",
  "poolManager()",
]);
const V4_QUOTER_POOL_MANAGER_SELECTOR = toFunctionSelector("poolManager()").toLowerCase();
const V4_QUOTER_QUOTE_SELECTOR = toFunctionSelector(
  "quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes))",
).toLowerCase();
const UNIVERSAL_ROUTER_EXECUTE_SELECTOR = toFunctionSelector("execute(bytes,bytes[],uint256)").toLowerCase();
const V4_PM_READ_SELECTORS = selectorSet([
  "getPositionLiquidity(uint256)",
  "ownerOf(uint256)",
]);
const V2_FACTORY_SELECTORS = selectorSet(["getPair(address,address)"]);
const V2_PAIR_SELECTORS = selectorSet(["token0()", "token1()", "balanceOf(address)"]);
const V2_ROUTER_FACTORY_SELECTOR = toFunctionSelector("factory()").toLowerCase();
const V2_ROUTER_ADD_LIQ_SELECTOR = toFunctionSelector(
  "addLiquidity(address,address,uint256,uint256,uint256,uint256,address,uint256)",
).toLowerCase();
const TOKEN_MESSENGER_SELECTORS = selectorSet(["localMessageTransmitter()"]);
const MESSAGE_TRANSMITTER_SELECTORS = selectorSet(["usedNonces(bytes32)", "localDomain()"]);
const BRIDGE_COMPOSER_WRITE_OR_SIM_SELECTORS = selectorSet([
  "execute(bytes,bytes)",
  "refundToBase(bytes,bytes)",
  "recoverViaCctp(bytes,bytes)",
  "quoteSend((uint32,bytes32,uint256,uint256,bytes,bytes,bytes),bool)",
  "quoteOFT((uint32,bytes32,uint256,uint256,bytes,bytes,bytes))",
  "complete(bytes32)",
  "completeFunded(bytes32)",
  "completeWithMarketFallback(bytes32)",
  "noteSettled(bytes32)",
  "retryQueue(bytes32)",
  "fundRequest(bytes32)",
  "refundNative(bytes32)",
  "recoverHeldShares(bytes32)",
  "recoverSettledUsdfr(bytes32)",
  "quoteParOnBsc(bytes32)",
]);
const BRIDGE_COMPOSER_READ_SELECTORS = selectorSet([
  "enforcedOptions(uint32,uint16)",
  // CRV-FC2-01: SUSDfrOFTAdapter.send (0xc7c7f5b3) removed — browser never submits OFT.send on Ethereum,
  // and LayerZero excess-ETH refund to arbitrary _refundAddress enables arbitrary contract execution.
  "paused()",
  "senderAllowed(address)",
  "routes(uint256)",
  "requests(bytes32)",
  "soldAtMarket(bytes32)",
  "settledSeenAt(bytes32)",
  "lastUnpausedAt()",
  "floorUsdt(uint256,uint256)",
  "executorMarketBlock()",
  "owner()",
  "endpoint()",
  "peers(uint32)",
]);
const BRIDGE_COMPOSER_SELECTORS: ReadonlySet<string> = new Set([
  ...BRIDGE_COMPOSER_READ_SELECTORS,
  ...BRIDGE_COMPOSER_WRITE_OR_SIM_SELECTORS,
]);
/**
 * CRV-FC5-04: Selectors that mutate state or run heavy non-view swap/bridge simulations.
 * Permitted at top-level (`depth === 0`) for pre-wallet simulation / `eth_estimateGas`,
 * strictly refused at `depth > 0` inside `Multicall3.aggregate3`.
 */
const DEPTH_ZERO_ONLY_SELECTORS: ReadonlySet<string> = new Set([
  ...selectorSet([
    "approve(address,uint256)",
    "mint(address,uint256)",
    "deposit(uint256,address)",
    "mint(uint256)",
    "redeem(uint256)",
    "redeem(uint256,uint256,uint256)",
    "requestRedeem(uint256)",
    "claim(uint256)",
    "postFirstLoss(uint256,uint256)",
    "withdrawFirstLoss(uint256,uint256)",
    "claimClosedRound(uint256,address)",
    "reconcile(address)",
  ]),
  ...BRIDGE_COMPOSER_WRITE_OR_SIM_SELECTORS,
  // CRV-YN-FE-01: all 7 YieldNetworkVault write selectors are permitted strictly at depth === 0
  // (top-level pre-wallet simulation / eth_estimateGas) and FORBIDDEN inside Multicall3.aggregate3.
  ...YIELD_NETWORK_VAULT_WRITE_SELECTORS,
  // Equity-Carry Vault (`frQQQ` / `frSPY`) & Track 1 Discount Router write selectors: depth === 0 only.
  ...ECV_VAULT_WRITE_SELECTORS,
  ...ECV_DISCOUNT_ROUTER_WRITE_SELECTORS,
]);

const SAFE_SIM_ABI = parseAbi([
  "function simulateAndRevert(address targetContract, bytes calldataPayload)",
  "function multiSend(bytes transactions)",
]);
const V4_QUOTER_DECODE_ABI = parseAbi([
  "function quoteExactInputSingle(((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData) params)",
]);
const UNIVERSAL_ROUTER_DECODE_ABI = parseAbi([
  "function execute(bytes commands, bytes[] inputs, uint256 deadline)",
]);
const V4_PM_DECODE_ABI = parseAbi([
  "function multicall(bytes[] data)",
  "function initializePool((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint160 sqrtPriceX96)",
  "function permitBatch(address owner, ((address token, uint160 amount, uint48 expiration, uint48 nonce)[] details, address spender, uint256 sigDeadline) permitBatch, bytes signature)",
  "function modifyLiquidities(bytes unlockData, uint256 deadline)",
]);
const V2_ROUTER_DECODE_ABI = parseAbi([
  "function addLiquidity(address tokenA, address tokenB, uint256 amountADesired, uint256 amountBDesired, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline)",
]);
const V4_ACTION_PAYLOAD_PARAMS = parseAbiParameters("bytes actions, bytes[] params");
const V4_SWAP_EXACT_IN_SINGLE_PARAMS = parseAbiParameters(
  "((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 amountIn, uint128 amountOutMinimum, bytes hookData) params",
);
const V4_MINT_POSITION_PARAMS = parseAbiParameters(
  "(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, int24 tickLower, int24 tickUpper, uint256 liquidity, uint128 amount0Max, uint128 amount1Max, address recipient, bytes hookData",
);
const PERMIT2_PERMIT_SINGLE_PARAMS = parseAbiParameters(
  "((address token, uint160 amount, uint48 expiration, uint48 nonce) details, address spender, uint256 sigDeadline) permitSingle, bytes signature",
);
const ALLOWED_POOL_TOKENS = new Set([ETH_USDC_MAINNET, ETH_USDFR_MAINNET, ETH_SUSDFR_MAINNET]);
const ALLOWED_QUOTE_TOKENS = new Set([ETH_USDC_MAINNET, ETH_USDFR_MAINNET, ETH_SUSDFR_MAINNET, ETH_USDT_MAINNET]);
const TREASURY_SAFE_INNER_TARGETS = new Set([ETH_USDC_MAINNET, ETH_SUSDFR_MAINNET, MORPHO_BLUE_MAINNET]);
const APPROVE_SELECTOR = toFunctionSelector("approve(address,uint256)").toLowerCase();

export {RPC_PROXY_CHAIN_PROBE_TIMEOUT_MS, RPC_PROXY_UPSTREAM_TIMEOUT_MS};
export const RPC_PROXY_UPSTREAM_ENV = "RPC_PROXY_UPSTREAM_URL";
export const RPC_PROXY_FALLBACK_ENV = "RPC_PROXY_FALLBACK_URL";
export const RPC_PROXY_PRIMARY_COOLDOWN_MS = 30_000;

/**
 * The largest answer body the route returns. A Vercel Function refuses to return a (non-streamed)
 * body over 4.5 MB and the browser would see an opaque platform 500, which viem retries three times.
 * Answers over this budget lose their largest entries instead, each replaced by the named
 * {@link RPC_PROXY_RESPONSE_TOO_BIG} error, until the rest fits.
 *
 * What can reach it: a recent mainnet block with full transactions (waitForTransactionReceipt reads
 * one per new block while a sent transaction is pending) measured 417 KB median and 827 KB at most
 * over 60 blocks on 6 November 2026; a block stuffed with calldata could in principle pass 4.5 MB.
 * An eth_getLogs that a script aims at a busy contract can (Alchemy returns up to 10,000 logs). The
 * site's own log reads are scoped to its contracts and are kilobytes.
 */
export const RPC_PROXY_MAX_RESPONSE_BYTES = 4_000_000;

/** The most the route reads of one upstream answer; past it every forwarded entry is too big. */
export const RPC_PROXY_MAX_UPSTREAM_BYTES = 16 * 1024 * 1024;

/**
 * The named per-entry error for an answer the proxy will not return because of its size. The code
 * and wording follow the "Response is too big" refusal some providers already give (-32008), which
 * viem does not retry, so a client is not sent the same oversized read three more times.
 */
export const RPC_PROXY_RESPONSE_TOO_BIG = {
  code: -32008,
  message: "Response is too big for the RPC proxy: narrow the request",
} as const;

/**
 * The JSON-RPC methods the site's browser code sends, and nothing else. Derived from the viem and
 * Wagmi actions the client components call, and checked against what those actions actually send by
 * `rpcProxy.census.test.ts`, which fails on a missing entry and on an unused one.
 *
 * Deliberately absent, because no browser path sends them through this transport:
 *   eth_getBlockByHash  no getBlock({blockHash}) anywhere in browser code.
 *   eth_getBalance, eth_getTransactionCount, eth_gasPrice, eth_maxPriorityFeePerGas,
 *   eth_feeHistory      viem fills nonce and fees only for local accounts; this site signs with
 *                       wallets (json-rpc accounts), whose eth_sendTransaction goes to the wallet,
 *                       and WalletConnect routes it to the wallet session, not to this RPC.
 *   net_version         nothing calls it.
 *   eth_newFilter, eth_getFilterChanges, eth_uninstallFilter
 *                       viem's contract-event watcher tries a filter first, and on refusal falls
 *                       back to eth_blockNumber plus eth_getLogs (pinned by the census test).
 * Everything else, signing, raw transactions, debug_, trace_, admin_ and provider extensions
 * (alchemy_*), subscriptions and filters, is -32601.
 */
export const RPC_PROXY_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  // rpcAlignment's app-side probe; getChainId in morphoSafe.ts and morphoMarketReader.ts.
  "eth_chainId",
  // getBlockNumber, useBlockNumber, the receipt and event watchers' polling, rpcAlignment's tip
  // probe (also the wallet side when WalletConnect routes reads to this RPC).
  "eth_blockNumber",
  // getBlock and useBlock, rpcAlignment's header comparison, and waitForTransactionReceipt's
  // replacement check (the block with its transactions).
  "eth_getBlockByNumber",
  // readContract, multicall (useReadContract(s) through Multicall3), simulateContract, and call
  // (the Uniswap quoter, the Safe execution probe).
  "eth_call",
  // estimateContractGas in useWriteFlow, which sizes each transaction with headroom.
  "eth_estimateGas",
  // getCode: the Morpho surfaces' wallet and oracle checks, the Safe MultiSend probe.
  "eth_getCode",
  // getContractEvents (yield history), getLogs (Morpho treasury history) and the redemption-queue
  // event watcher's fallback. Always with a contract address; see the eth_getLogs rule below.
  "eth_getLogs",
  // getTransactionReceipt and waitForTransactionReceipt.
  "eth_getTransactionReceipt",
  // waitForTransactionReceipt reads the sent transaction to detect a replacement (speed-up/cancel).
  "eth_getTransactionByHash",
  // useStorageAt in useVaultExitFreeze (audit JO-04, owner KF-01): only the configured vault's ERC-1967 implementation slot
  // at "latest", to tell the pre-release vault from the released one; see the shape rule below. The
  // server-side archive reads (points) call it at pinned blocks directly, never through this proxy.
  "eth_getStorageAt",
]);

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const MAX_ID_LENGTH = 128;
const MAX_METHOD_LENGTH = 64;

type JsonRpcId = string | number;
type JsonRpcRequest = {jsonrpc: "2.0"; id: JsonRpcId; method: string; params?: unknown[]};
type JsonRpcError = {code: number; message: string; data?: unknown};
type JsonRpcResponse =
  | {jsonrpc: "2.0"; id: JsonRpcId | null; result: unknown}
  | {jsonrpc: "2.0"; id: JsonRpcId | null; error: JsonRpcError};

/** Every refusal and failure the route can give, with its fixed status and text. */
const FAILURES = {
  methodNotAllowed: {status: 405, code: -32600, message: "Only POST is accepted"},
  foreignOrigin: {status: 403, code: -32600, message: "Cross-origin requests are refused"},
  notJson: {status: 415, code: -32600, message: "Content-Type must be application/json"},
  tooLarge: {status: 413, code: -32600, message: "Request body too large"},
  parseError: {status: 400, code: -32700, message: "Parse error"},
  invalidRequest: {status: 400, code: -32600, message: "Invalid JSON-RPC request"},
  batchTooLarge: {status: 400, code: -32600, message: "Batch too large"},
  tooManyFullBlocks: {status: 400, code: -32602, message: "Too many full-transaction block reads in one batch"},
  unconfigured: {status: 503, code: -32603, message: "RPC proxy is not configured"},
  wrongChain: {status: 503, code: -32603, message: "RPC proxy upstream serves another chain"},
  upstreamUnavailable: {status: 502, code: -32603, message: "Upstream RPC unavailable"},
  upstreamTimeout: {status: 504, code: -32603, message: "Upstream RPC timed out"},
  clientGone: {status: 499, code: -32603, message: "Request cancelled by the client"},
  upstreamRateLimited: {status: 429, code: -32005, message: "Upstream RPC rate limited"},
  proxyRateLimited: {status: 429, code: -32005, message: "RPC proxy rate limited"},
  upstreamInvalid: {status: 502, code: -32603, message: "Upstream RPC returned an invalid response"},
} as const;

type FailureName = keyof typeof FAILURES;

/**
 * The widest eth_getLogs block span the proxy forwards. The site's own reads are 9,000-block history
 * chunks, 1,000-block Morpho treasury chunks, and the redemption-queue watcher's catch-up from its
 * last poll; 10,000 blocks matches Alchemy PAYG's eth_getLogs block-range ceiling while covering
 * ~33 hours of Ethereum mainnet history in one read. Tags are refused because "earliest" to
 * "latest" has no bound at all.
 */
export const RPC_PROXY_MAX_LOG_BLOCK_SPAN = 10_000n;

const ENTRY_REFUSALS = {
  methodNotFound: {code: -32601, message: "Method not available through this proxy"},
  logsWithoutAddress: {
    code: -32602,
    message: "eth_getLogs through this proxy must name a contract address",
  },
  logsDisallowedAddress: {
    code: -32602,
    message: "eth_getLogs through this proxy only serves protocol contract addresses",
  },
  logsRange: {
    code: -32602,
    message:
      "eth_getLogs through this proxy needs numeric fromBlock and toBlock at most 10,000 blocks apart, or a blockHash",
  },
  logsTopics: {
    code: -32602,
    message: "eth_getLogs topics through this proxy must be at most 4 valid 32-byte topic filters",
  },
  logsMorphoScope: {
    code: -32602,
    message: "Morpho Blue eth_getLogs through this proxy must pin Forest Road's market ID and at most 10,000 blocks",
  },
  callShape: {
    code: -32602,
    message: "eth_call and eth_estimateGas through this proxy take [transaction] or [transaction, block] with a contract address",
  },
  callDisallowedTarget: {
    code: -32602,
    message: "eth_call and eth_estimateGas through this proxy only serve protocol contract addresses",
  },
  storageShape: {
    code: -32602,
    message: "eth_getStorageAt through this proxy reads only the sUSDfr vault's ERC-1967 implementation slot at latest",
  },
  paramsShape: {
    code: -32602,
    message: "Invalid parameters for this method through this proxy",
  },
} as const;

function respond(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {"content-type": "application/json", "cache-control": "no-store", ...extra},
  });
}

/**
 * A refusal or failure. Before the body is understood it is one error object with a null id. Once
 * the entries are known it answers each entry under its own id, and a batch with an array: viem's
 * batch scheduler indexes into the answer, so a lone error object for a batch would surface in the
 * browser as a TypeError instead of an HTTP error it can retry. Entries the policy refused keep
 * their own refusal.
 */
function failure(
  name: FailureName,
  known?: {entries: JsonRpcRequest[]; refusals: (JsonRpcError | null)[]; asBatch: boolean},
  retryAfterSeconds?: number,
): Response {
  const {status, code, message} = FAILURES[name];
  const extra: Record<string, string> = {};
  if (name === "methodNotAllowed") extra.allow = "POST";
  if (name === "upstreamRateLimited" || name === "proxyRateLimited") {
    extra["retry-after"] = String(retryAfterSeconds ?? 2);
  }
  if (!known) return respond({jsonrpc: "2.0", id: null, error: {code, message}}, status, extra);
  const answers = known.entries.map((entry, index) => ({
    jsonrpc: "2.0",
    id: entry.id,
    error: known.refusals[index] ?? {code, message},
  }));
  return respond(known.asBatch ? answers : answers[0], status, extra);
}

/** Logs a fixed label only. Never an error object, a URL, or upstream text. */
function logFailure(label: string): void {
  console.error(`rpc.proxy ${label}`);
}

/** 405 for every method but POST, with no CORS headers. */
export function rpcProxyMethodNotAllowed(): Response {
  return failure("methodNotAllowed");
}

// ── origin ───────────────────────────────────────────────────────────────────

function isLoopbackHostWithOptionalPort(host: string): boolean {
  const lower = host.toLowerCase();
  if (lower.startsWith("[::1]")) return lower === "[::1]" || /^\[::1\]:\d+$/.test(lower);
  const withoutPort = lower.split(":")[0] ?? "";
  return withoutPort === "localhost" || withoutPort === "127.0.0.1";
}

function trustsProxyHeaders(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.VERCEL === "1" || env.TRUST_PROXY_HEADERS === "true";
}

function rightmostHeaderValue(header: string | null): string | undefined {
  if (!header) return undefined;
  const parts = header.split(",");
  for (let i = parts.length - 1; i >= 0; i--) {
    const trimmed = parts[i]?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

/** The host this request was addressed to. Trusts rightmost x-forwarded-host only on Vercel or with TRUST_PROXY_HEADERS=true (`CRV-WEB-07`, `CRV-FC-06`). */
function ownHost(request: Request, env: Readonly<Record<string, string | undefined>> = process.env): string {
  const forwarded = trustsProxyHeaders(env)
    ? rightmostHeaderValue(request.headers.get("x-forwarded-host"))
    : undefined;
  const host = forwarded || request.headers.get("host")?.trim() || new URL(request.url).host;
  return host.toLowerCase();
}

/**
 * Same-origin enforcement shared across `/api/rpc`, `/api/base/*`, `/api/bsc/*`, and `/api/solana/*` (`CRV-WEB-07`, `CRV-FC-06`).
 * - Rejects `Sec-Fetch-Site` outside `{"same-origin", "none"}` when present (blocks both `cross-site` and `same-site` subdomains).
 * - Requires canonical `Origin` (`parsed.origin === origin.trim()`), rejecting userinfo, paths, queries, fragments, and trailing slashes.
 * - Enforces `https:` for non-loopback hosts in production (or on https URLs) even when `x-forwarded-proto` is absent.
 * - Trusts rightmost `x-forwarded-host` / `x-forwarded-proto` only on Vercel (`VERCEL === "1"`) or with `TRUST_PROXY_HEADERS === "true"`.
 */
export function rpcProxyOriginAllowed(
  request: Request,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  const trimmedOrigin = origin.trim();
  let originHost: string;
  let originProtocol: string;
  try {
    const parsed = new URL(trimmedOrigin);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (parsed.origin !== trimmedOrigin) return false;
    originHost = parsed.host.toLowerCase();
    originProtocol = parsed.protocol;
  } catch {
    // Includes the opaque origin "null" (sandboxed frames, file: pages).
    return false;
  }
  const targetHost = ownHost(request, env);
  if (originHost !== targetHost) return false;
  const forwardedProto = trustsProxyHeaders(env)
    ? rightmostHeaderValue(request.headers.get("x-forwarded-proto"))?.toLowerCase()
    : undefined;
  if (forwardedProto === "https" || forwardedProto === "http") {
    return originProtocol === `${forwardedProto}:`;
  }
  if (!isLoopbackHostWithOptionalPort(targetHost)) {
    let requestProtocol: string | null = null;
    try {
      requestProtocol = new URL(request.url).protocol;
    } catch {
      requestProtocol = null;
    }
    if (env.NODE_ENV === "production" || env.VERCEL === "1" || requestProtocol === "https:") {
      if (originProtocol !== "https:") return false;
    }
  }
  return true;
}

// ── body ─────────────────────────────────────────────────────────────────────

/**
 * Reads at most `limit` bytes of a request or upstream body; null when it is larger, in which case
 * reading stops there and the rest is cancelled. Throws on invalid UTF-8.
 */
async function readCapped(body: ReadableStream<Uint8Array> | null, limit: number): Promise<string | null> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", {fatal: true}).decode(bytes);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One request entry, canonicalized to the four JSON-RPC fields; null when malformed. */
function parseEntry(value: unknown): JsonRpcRequest | null {
  if (!isPlainObject(value)) return null;
  const {jsonrpc, id, method, params} = value;
  if (jsonrpc !== "2.0") return null;
  const validId =
    (typeof id === "string" && id.length <= MAX_ID_LENGTH) ||
    (typeof id === "number" && Number.isFinite(id));
  if (!validId) return null;
  if (typeof method !== "string" || method.length === 0 || method.length > MAX_METHOD_LENGTH) {
    return null;
  }
  if (params !== undefined && !Array.isArray(params)) return null;
  return params === undefined ? {jsonrpc, id, method} : {jsonrpc, id, method, params};
}

/** eth_getLogs must be scoped to one or more contract addresses (at most 8), never a chain-wide scan. */
function logsFilterAddresses(params: unknown[] | undefined): string[] | null {
  const filter = params?.[0];
  if (!isPlainObject(filter)) return null;
  const {address} = filter;
  if (typeof address === "string") return ADDRESS.test(address) ? [address.toLowerCase()] : null;
  if (
    Array.isArray(address) &&
    address.length > 0 &&
    address.length <= RPC_PROXY_MAX_LOG_ADDRESSES &&
    address.every((entry) => typeof entry === "string" && ADDRESS.test(entry))
  ) {
    return address.map((entry) => entry.toLowerCase());
  }
  return null;
}

const QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/;
const BLOCK_HASH = /^0x[0-9a-fA-F]{64}$/;
const BLOCK_TAG = /^(latest|pending|safe|finalized)$/;
const LOG_FILTER_KEYS = new Set(["address", "topics", "fromBlock", "toBlock", "blockHash"]);
const CALL_TX_KEYS = new Set([
  "from",
  "to",
  "data",
  "input",
  "value",
  "gas",
  "gasPrice",
  "maxFeePerGas",
  "maxPriorityFeePerGas",
  "type",
  "chainId",
  "nonce",
]);

function isBlockSpec(value: unknown, chainId?: number): boolean {
  if (typeof value !== "string") return false;
  if (BLOCK_TAG.test(value)) return true;
  if (!QUANTITY.test(value)) return false;
  if (chainId === 1 && BigInt(value) < RPC_PROXY_MAINNET_MIN_HISTORY_BLOCK) return false;
  return true;
}

function logsTopicsAllowed(topics: unknown): boolean {
  if (topics === undefined) return true;
  if (!Array.isArray(topics) || topics.length > 4) return false;
  for (const item of topics) {
    if (item === null) continue;
    if (typeof item === "string") {
      if (!BLOCK_HASH.test(item)) return false;
      continue;
    }
    if (
      Array.isArray(item) &&
      item.length <= RPC_PROXY_MAX_TOPIC_ENTRIES &&
      item.every((entry) => typeof entry === "string" && BLOCK_HASH.test(entry))
    ) {
      continue;
    }
    return false;
  }
  return true;
}

/**
 * The block range of an eth_getLogs filter: one block by hash, or both numeric bounds, in order, no
 * more than {@link RPC_PROXY_MAX_LOG_BLOCK_SPAN} apart. Tags and missing bounds (which default to
 * "latest") are refused: the site always sends numbers, and a tag range has no bound to check.
 */
function logsRangeAllowed(filter: Record<string, unknown>, chainId?: number, maxSpan = RPC_PROXY_MAX_LOG_BLOCK_SPAN): boolean {
  if (Object.keys(filter).some((key) => !LOG_FILTER_KEYS.has(key))) return false;
  const {fromBlock, toBlock, blockHash} = filter;
  if (blockHash !== undefined) {
    return typeof blockHash === "string" && BLOCK_HASH.test(blockHash) && fromBlock === undefined && toBlock === undefined;
  }
  if (typeof fromBlock !== "string" || typeof toBlock !== "string") return false;
  if (!QUANTITY.test(fromBlock) || !QUANTITY.test(toBlock)) return false;
  const from = BigInt(fromBlock);
  const to = BigInt(toBlock);
  if (chainId === 1 && from < RPC_PROXY_MAINNET_MIN_HISTORY_BLOCK) return false;
  return to >= from && to - from + 1n <= maxSpan;
}

/**
 * eth_call and eth_estimateGas exactly as the site sends them: a transaction object to a contract,
 * and at most a block number or tag. A third parameter (state or block overrides) is refused: it lets
 * a 200-byte request make the upstream build and return megabytes.
 * On Ethereum mainnet (`chainId === 1`), targets are restricted to the protocol allowlist (including
 * decoding Multicall3 inner targets) and calldata size / gas are bounded (`CRV-WEB-05`).
 */
function callDataHex(transaction: Record<string, unknown>): string | null {
  const raw = transaction.data !== undefined ? transaction.data : transaction.input;
  if (raw === undefined) return "0x";
  if (typeof raw !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(raw)) return null;
  if ((raw.length - 2) / 2 > RPC_PROXY_MAX_CALL_DATA_BYTES) return null;
  return raw;
}

function isMorphoMarketParamsPinned(p: {
  loanToken: string;
  collateralToken: string;
  oracle: string;
  irm: string;
  lltv: bigint;
}): boolean {
  return (
    p.loanToken.toLowerCase() === MORPHO_MARKET.params.loanToken.toLowerCase() &&
    p.collateralToken.toLowerCase() === MORPHO_MARKET.params.collateralToken.toLowerCase() &&
    p.oracle.toLowerCase() === MORPHO_MARKET.params.oracle.toLowerCase() &&
    p.irm.toLowerCase() === MORPHO_MARKET.params.irm.toLowerCase() &&
    p.lltv === MORPHO_MARKET.params.lltv
  );
}

function isHooklessAllowedPoolKey(
  key: {currency0: string; currency1: string; hooks: string},
  tokens: ReadonlySet<string>,
): boolean {
  return (
    key.hooks.toLowerCase() === ZERO_ADDRESS &&
    tokens.has(key.currency0.toLowerCase()) &&
    tokens.has(key.currency1.toLowerCase())
  );
}

const ZERO_56 = "0".repeat(56);

/**
 * CRV-FC5-02 / CRV-FC5-04: O(1)-memory raw-hex ABI word reader and canonical non-overlapping
 * pre-validators executed BEFORE calling viem `decodeFunctionData` / `decodeAbiParameters`,
 * preventing pre-validation ABI offset-aliasing CPU/memory zip-bombs (~1,015x amplification)
 * and post-validation zero-padding amplification.
 */
function readAbiUintWord(hexNo0x: string, byteOffset: number, totalBytes: number): number | null {
  if (byteOffset < 0 || byteOffset + 32 > totalBytes) return null;
  const start = byteOffset * 2;
  if (hexNo0x.slice(start, start + 56) !== ZERO_56) return null;
  const val = Number.parseInt(hexNo0x.slice(start + 56, start + 64), 16);
  return Number.isSafeInteger(val) && val >= 0 ? val : null;
}

function abiPad32(byteLen: number): number {
  return Math.ceil(byteLen / 32) * 32;
}

function isCanonicalBytesArray(
  bodyHexNo0x: string,
  arrStartByte: number,
  bodyBytes: number,
  minItems: number,
  maxItems: number,
  maxTotalBytes: number,
  minItemBytes = 0,
): {ok: true; endByte: number} | {ok: false} {
  const n = readAbiUintWord(bodyHexNo0x, arrStartByte, bodyBytes);
  if (n === null || n < minItems || n > maxItems) return {ok: false};
  const arrDataBase = arrStartByte + 32;
  if (arrDataBase + n * 32 > bodyBytes) return {ok: false};
  let expectedRelOff = n * 32;
  let totalItemBytes = 0;
  for (let i = 0; i < n; i += 1) {
    const relOff = readAbiUintWord(bodyHexNo0x, arrDataBase + i * 32, bodyBytes);
    if (relOff !== expectedRelOff) return {ok: false};
    const itemStart = arrDataBase + relOff;
    const itemLen = readAbiUintWord(bodyHexNo0x, itemStart, bodyBytes);
    if (itemLen === null || itemLen < minItemBytes || itemLen > maxTotalBytes) return {ok: false};
    const itemPadded = abiPad32(itemLen);
    if (itemStart + 32 + itemPadded > bodyBytes) return {ok: false};
    totalItemBytes += itemLen;
    if (totalItemBytes > maxTotalBytes) return {ok: false};
    expectedRelOff += 32 + itemPadded;
  }
  return {ok: true, endByte: arrDataBase + expectedRelOff};
}

function isCanonicalMulticall3Aggregate3(hexData: Hex): boolean {
  if (hexData.length < 10 || hexData.slice(0, 10).toLowerCase() !== MULTICALL3_AGGREGATE3_SELECTOR) {
    return false;
  }
  const bodyHex = hexData.slice(10);
  const bodyBytes = bodyHex.length / 2;
  if (bodyBytes < 64 || bodyBytes % 32 !== 0) return false;
  if (readAbiUintWord(bodyHex, 0, bodyBytes) !== 32) return false;
  const n = readAbiUintWord(bodyHex, 32, bodyBytes);
  if (n === null || n < 1 || n > RPC_PROXY_MAX_MULTICALL_CALLS) return false;
  const arrBase = 64;
  if (arrBase + n * 32 > bodyBytes) return false;
  let expectedTupleRelOff = n * 32;
  let totalInnerBytes = 0;
  for (let i = 0; i < n; i += 1) {
    const relOff = readAbiUintWord(bodyHex, arrBase + i * 32, bodyBytes);
    if (relOff !== expectedTupleRelOff) return false;
    const tStart = arrBase + relOff;
    if (tStart + 128 > bodyBytes) return false;
    if (readAbiUintWord(bodyHex, tStart + 64, bodyBytes) !== 96) return false;
    const cdLen = readAbiUintWord(bodyHex, tStart + 96, bodyBytes);
    if (cdLen === null || cdLen < 4 || cdLen > RPC_PROXY_MAX_CALL_DATA_BYTES) return false;
    const cdPadded = abiPad32(cdLen);
    if (tStart + 128 + cdPadded > bodyBytes) return false;
    totalInnerBytes += cdLen;
    if (totalInnerBytes > RPC_PROXY_MAX_CALL_DATA_BYTES) return false;
    expectedTupleRelOff += 128 + cdPadded;
  }
  return arrBase + expectedTupleRelOff === bodyBytes;
}

function isCanonicalV4PmMulticall(hexData: Hex): boolean {
  if (hexData.length < 10 || hexData.slice(0, 10).toLowerCase() !== V4_PM_MULTICALL_SELECTOR) return false;
  const bodyHex = hexData.slice(10);
  const bodyBytes = bodyHex.length / 2;
  if (bodyBytes < 64 || bodyBytes % 32 !== 0) return false;
  if (readAbiUintWord(bodyHex, 0, bodyBytes) !== 32) return false;
  const res = isCanonicalBytesArray(bodyHex, 32, bodyBytes, 1, 4, RPC_PROXY_MAX_CALL_DATA_BYTES, 4);
  return res.ok && res.endByte === bodyBytes;
}

function isCanonicalUniversalRouterExecute(hexData: Hex): boolean {
  if (hexData.length < 10 || hexData.slice(0, 10).toLowerCase() !== UNIVERSAL_ROUTER_EXECUTE_SELECTOR) return false;
  const bodyHex = hexData.slice(10);
  const bodyBytes = bodyHex.length / 2;
  if (bodyBytes < 128 || bodyBytes % 32 !== 0) return false;
  if (readAbiUintWord(bodyHex, 0, bodyBytes) !== 96) return false;
  const inputsOff = readAbiUintWord(bodyHex, 32, bodyBytes);
  const cmdLen = readAbiUintWord(bodyHex, 96, bodyBytes);
  if (cmdLen === null || cmdLen < 1 || cmdLen > 2) return false;
  const expectedInputsOff = 96 + 32 + abiPad32(cmdLen);
  if (inputsOff !== expectedInputsOff) return false;
  const res = isCanonicalBytesArray(bodyHex, inputsOff, bodyBytes, 1, 2, RPC_PROXY_MAX_CALL_DATA_BYTES, 0);
  return res.ok && res.endByte === bodyBytes;
}

function isCanonicalV4ActionPayload(hexData: Hex, maxParams: number): boolean {
  const bodyHex = hexData.slice(2);
  const bodyBytes = bodyHex.length / 2;
  if (bodyBytes < 96 || bodyBytes % 32 !== 0) return false;
  if (readAbiUintWord(bodyHex, 0, bodyBytes) !== 64) return false;
  const actionsLen = readAbiUintWord(bodyHex, 64, bodyBytes);
  if (actionsLen === null || actionsLen < 1 || actionsLen > 4) return false;
  const paramsOff = readAbiUintWord(bodyHex, 32, bodyBytes);
  const expectedParamsOff = 64 + 32 + abiPad32(actionsLen);
  if (paramsOff !== expectedParamsOff) return false;
  const res = isCanonicalBytesArray(bodyHex, paramsOff, bodyBytes, 1, maxParams, RPC_PROXY_MAX_CALL_DATA_BYTES, 0);
  return res.ok && res.endByte === bodyBytes;
}

function isCanonicalV4PmPermitBatch(hexData: Hex): boolean {
  if (hexData.length < 10 || hexData.slice(0, 10).toLowerCase() !== V4_PM_PERMIT_BATCH_SELECTOR) return false;
  const bodyHex = hexData.slice(10);
  const bodyBytes = bodyHex.length / 2;
  if (bodyBytes < 256 || bodyBytes % 32 !== 0) return false;
  if (readAbiUintWord(bodyHex, 32, bodyBytes) !== 96) return false;
  const sigOff = readAbiUintWord(bodyHex, 64, bodyBytes);
  if (readAbiUintWord(bodyHex, 96, bodyBytes) !== 96) return false;
  const detailsLen = readAbiUintWord(bodyHex, 192, bodyBytes);
  if (detailsLen === null || detailsLen < 1 || detailsLen > 2) return false;
  const expectedSigOff = 192 + 32 + detailsLen * 128;
  if (sigOff !== expectedSigOff) return false;
  const sigLen = readAbiUintWord(bodyHex, sigOff, bodyBytes);
  if (sigLen === null || sigLen > 128) return false;
  return sigOff + 32 + abiPad32(sigLen) === bodyBytes;
}

function isCanonicalV4PmModifyLiquidities(hexData: Hex): boolean {
  if (hexData.length < 10 || hexData.slice(0, 10).toLowerCase() !== V4_PM_MODIFY_LIQUIDITIES_SELECTOR) return false;
  const bodyHex = hexData.slice(10);
  const bodyBytes = bodyHex.length / 2;
  if (bodyBytes < 96 || bodyBytes % 32 !== 0) return false;
  if (readAbiUintWord(bodyHex, 0, bodyBytes) !== 64) return false;
  const unlockLen = readAbiUintWord(bodyHex, 64, bodyBytes);
  if (unlockLen === null || unlockLen < 96 || unlockLen > RPC_PROXY_MAX_CALL_DATA_BYTES) return false;
  return 64 + 32 + abiPad32(unlockLen) === bodyBytes;
}

function isCanonicalSafeSimulateAndRevert(hexData: Hex): boolean {
  if (hexData.length < 10 || hexData.slice(0, 10).toLowerCase() !== SAFE_SIMULATE_AND_REVERT_SELECTOR) return false;
  const bodyHex = hexData.slice(10);
  const bodyBytes = bodyHex.length / 2;
  if (bodyBytes < 96 || bodyBytes % 32 !== 0) return false;
  if (readAbiUintWord(bodyHex, 32, bodyBytes) !== 64) return false;
  const payLen = readAbiUintWord(bodyHex, 64, bodyBytes);
  if (payLen === null || payLen < 4 || payLen > RPC_PROXY_MAX_CALL_DATA_BYTES) return false;
  return 64 + 32 + abiPad32(payLen) === bodyBytes;
}

function isCanonicalMultiSend(hexData: Hex): boolean {
  if (hexData.length < 10 || hexData.slice(0, 10).toLowerCase() !== MULTISEND_SELECTOR) return false;
  const bodyHex = hexData.slice(10);
  const bodyBytes = bodyHex.length / 2;
  if (bodyBytes < 64 || bodyBytes % 32 !== 0) return false;
  if (readAbiUintWord(bodyHex, 0, bodyBytes) !== 32) return false;
  const txLen = readAbiUintWord(bodyHex, 32, bodyBytes);
  if (txLen === null || txLen < 1 || txLen > RPC_PROXY_MAX_CALL_DATA_BYTES) return false;
  return 32 + 32 + abiPad32(txLen) === bodyBytes;
}

function isCanonicalV4QuoteSingle(hexData: Hex): boolean {
  if (hexData.length < 10 || hexData.slice(0, 10).toLowerCase() !== V4_QUOTER_QUOTE_SELECTOR) return false;
  const bodyHex = hexData.slice(10);
  const bodyBytes = bodyHex.length / 2;
  if (bodyBytes < 320 || bodyBytes % 32 !== 0) return false;
  if (readAbiUintWord(bodyHex, 0, bodyBytes) !== 32) return false;
  if (readAbiUintWord(bodyHex, 32 + 224, bodyBytes) !== 256) return false;
  const hookLen = readAbiUintWord(bodyHex, 32 + 256, bodyBytes);
  if (hookLen === null || hookLen > RPC_PROXY_MAX_CALL_DATA_BYTES) return false;
  return 32 + 256 + 32 + abiPad32(hookLen) === bodyBytes;
}

function decodePackedMultiSend(txHex: Hex): Array<{operation: number; to: string; value: bigint; data: Hex}> | null {
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(txHex)) return null;
  const raw = txHex.slice(2);
  let pos = 0;
  const out: Array<{operation: number; to: string; value: bigint; data: Hex}> = [];
  while (pos < raw.length) {
    // 1 byte op (2 hex) + 20 bytes to (40 hex) + 32 bytes value (64 hex) + 32 bytes dataLen (64 hex) = 170 hex chars.
    if (pos + 170 > raw.length) return null;
    const operation = Number.parseInt(raw.slice(pos, pos + 2), 16);
    const to = `0x${raw.slice(pos + 2, pos + 42)}`.toLowerCase();
    const value = BigInt(`0x${raw.slice(pos + 42, pos + 106)}`);
    const dataLenBig = BigInt(`0x${raw.slice(pos + 106, pos + 170)}`);
    if (dataLenBig > BigInt(RPC_PROXY_MAX_CALL_DATA_BYTES)) return null;
    const dataHexLen = Number(dataLenBig) * 2;
    pos += 170;
    if (pos + dataHexLen > raw.length) return null;
    const data = `0x${raw.slice(pos, pos + dataHexLen)}` as Hex;
    pos += dataHexLen;
    out.push({operation, to, value, data});
    if (out.length > 8) return null;
  }
  return out.length > 0 && pos === raw.length ? out : null;
}

function morphoBlueCallAllowed(data: Hex, selector: string, depth = 0): boolean {
  if (MORPHO_BLUE_READ_SELECTORS.has(selector)) return true;
  // CRV-FC4-07: state-changing Morpho Blue action selectors are permitted only at top-level (depth === 0),
  // never nested inside Multicall3.aggregate3 (depth >= 1).
  if (depth > 0) return false;
  if (!MORPHO_BLUE_ACTION_SELECTORS.has(selector)) return false;
  if ((data.length - 2) / 2 > 512) return false;
  try {
    const decoded = decodeFunctionData({abi: MORPHO_MARKET_ABI, data});
    switch (decoded.functionName) {
      case "supply":
      case "repay": {
        const [marketParams, , , , callbackData] = decoded.args;
        return isMorphoMarketParamsPinned(marketParams) && callbackData === "0x";
      }
      case "supplyCollateral": {
        const [marketParams, , , callbackData] = decoded.args;
        return isMorphoMarketParamsPinned(marketParams) && callbackData === "0x";
      }
      case "withdraw":
      case "withdrawCollateral":
      case "borrow": {
        const [marketParams] = decoded.args;
        return isMorphoMarketParamsPinned(marketParams);
      }
      default:
        return false;
    }
  } catch {
    return false;
  }
}

function morphoIrmCallAllowed(data: Hex, selector: string): boolean {
  if (!MORPHO_IRM_SELECTORS.has(selector)) return false;
  try {
    const decoded = decodeFunctionData({abi: MORPHO_MARKET_ABI, data});
    return decoded.functionName === "borrowRateView" && isMorphoMarketParamsPinned(decoded.args[0]);
  } catch {
    return false;
  }
}

function treasurySafeCallAllowed(data: Hex, selector: string, depth: number): boolean {
  if (SAFE_VIEW_SELECTORS.has(selector)) return true;
  if (depth > 0 || selector !== SAFE_SIMULATE_AND_REVERT_SELECTOR) return false;
  if (!isCanonicalSafeSimulateAndRevert(data)) return false;
  try {
    const sim = decodeFunctionData({abi: SAFE_SIM_ABI, data});
    if (sim.functionName !== "simulateAndRevert") return false;
    const [targetContract, payload] = sim.args;
    if (targetContract.toLowerCase() !== SAFE_MULTISEND_CALL_ONLY_MAINNET) return false;
    if (!isCanonicalMultiSend(payload)) return false;
    const ms = decodeFunctionData({abi: SAFE_SIM_ABI, data: payload});
    if (ms.functionName !== "multiSend") return false;
    const packed = decodePackedMultiSend(ms.args[0]);
    if (!packed) return false;
    return packed.every((tx) => {
      if (tx.operation !== 0 || tx.value !== 0n || tx.data.length < 10) return false;
      if (!TREASURY_SAFE_INNER_TARGETS.has(tx.to)) return false;
      const innerSel = tx.data.slice(0, 10).toLowerCase();
      if (tx.to === MORPHO_BLUE_MAINNET) return morphoBlueCallAllowed(tx.data, innerSel);
      return innerSel === APPROVE_SELECTOR;
    });
  } catch {
    return false;
  }
}

function v4QuoterCallAllowed(data: Hex, selector: string, depth = 0): boolean {
  if (selector === V4_QUOTER_POOL_MANAGER_SELECTOR) return true;
  // CRV-FC5-04: non-view swap simulation `quoteExactInputSingle` is allowed only at depth === 0.
  if (depth > 0 || selector !== V4_QUOTER_QUOTE_SELECTOR) return false;
  if (!isCanonicalV4QuoteSingle(data)) return false;
  try {
    const decoded = decodeFunctionData({abi: V4_QUOTER_DECODE_ABI, data});
    if (decoded.functionName !== "quoteExactInputSingle") return false;
    const params = decoded.args[0];
    return isHooklessAllowedPoolKey(params.poolKey, ALLOWED_QUOTE_TOKENS);
  } catch {
    return false;
  }
}

const SECP256K1_HALF_N =
  0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const PERMIT2_EIP712_DOMAIN = {
  name: "Permit2",
  chainId: 1,
  verifyingContract: PERMIT2_MAINNET as Address,
} as const;
const PERMIT2_SINGLE_EIP712_TYPES = {
  PermitDetails: [
    {name: "token", type: "address"},
    {name: "amount", type: "uint160"},
    {name: "expiration", type: "uint48"},
    {name: "nonce", type: "uint48"},
  ],
  PermitSingle: [
    {name: "details", type: "PermitDetails"},
    {name: "spender", type: "address"},
    {name: "sigDeadline", type: "uint256"},
  ],
} as const;

function isCanonical65ByteEcdsaSignature(sig: Hex): boolean {
  if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) return false;
  const r = BigInt(`0x${sig.slice(2, 66)}`);
  const s = BigInt(`0x${sig.slice(66, 130)}`);
  const v = Number.parseInt(sig.slice(130, 132), 16);
  return r > 0n && s > 0n && s <= SECP256K1_HALF_N && (v === 27 || v === 28 || v === 0 || v === 1);
}

type DecodedUniversalRouterPermit2 = {
  from: Address;
  blockTag: string;
  permitSingle: {
    details: {token: Address; amount: bigint; expiration: number; nonce: number};
    spender: Address;
    sigDeadline: bigint;
  };
  signature: Hex;
};

function extractUniversalRouterPermit2(
  entry: JsonRpcRequest,
  chainId: number,
): DecodedUniversalRouterPermit2 | null {
  if (chainId !== 1) return null;
  if (entry.method !== "eth_call" && entry.method !== "eth_estimateGas") return null;
  const tx = entry.params?.[0];
  if (!isPlainObject(tx) || typeof tx.to !== "string" || tx.to.toLowerCase() !== UNIVERSAL_ROUTER_MAINNET) {
    return null;
  }
  const hexData = callDataHex(tx);
  if (!hexData || hexData.length < 10) return null;
  if (!isCanonicalUniversalRouterExecute(hexData as Hex)) return null;
  try {
    const decoded = decodeFunctionData({abi: UNIVERSAL_ROUTER_DECODE_ABI, data: hexData as Hex});
    if (decoded.functionName !== "execute") return null;
    const [commands, inputs] = decoded.args;
    if (commands.toLowerCase() !== "0x8a10" || inputs.length !== 2) return null;
    if (typeof tx.from !== "string" || !ADDRESS.test(tx.from) || tx.from.toLowerCase() === ZERO_ADDRESS) {
      return null;
    }
    const [permitSingle, signature] = decodeAbiParameters(PERMIT2_PERMIT_SINGLE_PARAMS, inputs[0]!);
    const rawBlock = entry.params?.[1];
    const blockTag = typeof rawBlock === "string" && isBlockSpec(rawBlock, chainId) ? rawBlock : "latest";
    return {
      from: tx.from as Address,
      blockTag,
      permitSingle: {
        details: {
          token: permitSingle.details.token,
          amount: permitSingle.details.amount,
          expiration: Number(permitSingle.details.expiration),
          nonce: Number(permitSingle.details.nonce),
        },
        spender: permitSingle.spender,
        sigDeadline: permitSingle.sigDeadline,
      },
      signature,
    };
  } catch {
    return null;
  }
}

function universalRouterCallAllowed(data: Hex, selector: string, from: string | undefined, depth: number): boolean {
  if (depth > 0) return false;
  if (selector !== UNIVERSAL_ROUTER_EXECUTE_SELECTOR) return false;
  // CRV-FC5-02: Validate canonical non-overlapping ABI offsets BEFORE invoking viem decodeFunctionData.
  if (!isCanonicalUniversalRouterExecute(data)) return false;
  try {
    const decoded = decodeFunctionData({abi: UNIVERSAL_ROUTER_DECODE_ABI, data});
    if (decoded.functionName !== "execute") return false;
    const [commands, inputs] = decoded.args;
    const cmdLower = commands.toLowerCase();
    if (cmdLower !== "0x10" && cmdLower !== "0x8a10") return false;
    let swapInput: Hex;
    if (cmdLower === "0x10") {
      if (inputs.length !== 1) return false;
      swapInput = inputs[0]!;
    } else {
      // CRV-FC2-01: Permit2 PERMIT2_PERMIT (`0x8a10`) requires a non-zero EOA `from` and a canonical
      // 65-byte ECDSA signature (plus async EIP-712 signer recovery and `eth_getCode(from) == "0x"` check
      // in `handleRpcProxyRequest` before upstream forwarding so Permit2 can never invoke IERC1271).
      if (inputs.length !== 2) return false;
      if (typeof from !== "string" || !ADDRESS.test(from) || from.toLowerCase() === ZERO_ADDRESS) {
        return false;
      }
      if ((inputs[0]!.length - 2) / 2 > 512) return false;
      const [permitSingle, signature] = decodeAbiParameters(PERMIT2_PERMIT_SINGLE_PARAMS, inputs[0]!);
      if (
        permitSingle.details.token.toLowerCase() !== ETH_USDC_MAINNET ||
        permitSingle.spender.toLowerCase() !== UNIVERSAL_ROUTER_MAINNET ||
        permitSingle.details.amount <= 0n ||
        !isCanonical65ByteEcdsaSignature(signature)
      ) {
        return false;
      }
      swapInput = inputs[1]!;
    }
    if (!isCanonicalV4ActionPayload(swapInput, 3)) return false;
    const [actions, params] = decodeAbiParameters(V4_ACTION_PAYLOAD_PARAMS, swapInput);
    if (actions.toLowerCase() !== "0x060c0f" || params.length !== 3) return false;
    const [swapParams] = decodeAbiParameters(V4_SWAP_EXACT_IN_SINGLE_PARAMS, params[0]!);
    return isHooklessAllowedPoolKey(swapParams.poolKey, ALLOWED_POOL_TOKENS);
  } catch {
    return false;
  }
}

function v4PositionManagerSingleCallAllowed(data: Hex): boolean {
  if (data.length < 10) return false;
  const sel = data.slice(0, 10).toLowerCase();
  // CRV-FC5-02: Pre-check selector and canonical ABI layout BEFORE invoking viem decodeFunctionData.
  if (sel === V4_PM_INIT_POOL_SELECTOR) {
    if ((data.length - 2) / 2 !== 4 + 6 * 32) return false;
  } else if (sel === V4_PM_PERMIT_BATCH_SELECTOR) {
    if (!isCanonicalV4PmPermitBatch(data)) return false;
  } else if (sel === V4_PM_MODIFY_LIQUIDITIES_SELECTOR) {
    if (!isCanonicalV4PmModifyLiquidities(data)) return false;
  } else {
    return false;
  }
  try {
    const decoded = decodeFunctionData({abi: V4_PM_DECODE_ABI, data});
    if (decoded.functionName === "initializePool") {
      return isHooklessAllowedPoolKey(decoded.args[0], ALLOWED_POOL_TOKENS);
    }
    if (decoded.functionName === "permitBatch") {
      const [owner, permitBatch] = decoded.args;
      return (
        owner.toLowerCase() === LIQUIDITY_OPERATOR_MAINNET &&
        permitBatch.spender.toLowerCase() === V4_POSITION_MANAGER_MAINNET &&
        permitBatch.details.length > 0 &&
        permitBatch.details.length <= 2 &&
        permitBatch.details.every((d) => ALLOWED_POOL_TOKENS.has(d.token.toLowerCase()))
      );
    }
    if (decoded.functionName === "modifyLiquidities") {
      if (!isCanonicalV4ActionPayload(decoded.args[0], 2)) return false;
      const [actions, params] = decodeAbiParameters(V4_ACTION_PAYLOAD_PARAMS, decoded.args[0]);
      if (actions.toLowerCase() !== "0x020d" || params.length !== 2) return false;
      const [mintPoolKey] = decodeAbiParameters(V4_MINT_POSITION_PARAMS, params[0]!);
      return isHooklessAllowedPoolKey(mintPoolKey, ALLOWED_POOL_TOKENS);
    }
    return false;
  } catch {
    return false;
  }
}

function v4PositionManagerCallAllowed(data: Hex, selector: string, depth: number): boolean {
  if (V4_PM_READ_SELECTORS.has(selector)) return true;
  // CRV-FC4-07: restrict Multicall3 depth >= 1 inner V4 PositionManager calls strictly to read selectors.
  if (depth > 0) return false;
  // CRV-FC5-02 / CRV-FC5-04: Pre-check selector and canonical non-overlapping ABI intervals BEFORE
  // invoking viem decodeFunctionData (blocks >33 MB ~1,015x self-overlapping V4 multicall zip-bombs).
  if (selector === V4_PM_MULTICALL_SELECTOR) {
    if (!isCanonicalV4PmMulticall(data)) return false;
    try {
      const decoded = decodeFunctionData({abi: V4_PM_DECODE_ABI, data});
      if (decoded.functionName !== "multicall") return false;
      const items = decoded.args[0];
      return items.length > 0 && items.length <= 4 && items.every(v4PositionManagerSingleCallAllowed);
    } catch {
      return false;
    }
  }
  return v4PositionManagerSingleCallAllowed(data);
}

function v2RouterCallAllowed(data: Hex, selector: string): boolean {
  if (selector === V2_ROUTER_FACTORY_SELECTOR) return true;
  if (selector !== V2_ROUTER_ADD_LIQ_SELECTOR) return false;
  try {
    const decoded = decodeFunctionData({abi: V2_ROUTER_DECODE_ABI, data});
    if (decoded.functionName !== "addLiquidity") return false;
    const [tokenA, tokenB] = decoded.args;
    return (
      ALLOWED_POOL_TOKENS.has(tokenA.toLowerCase()) &&
      ALLOWED_POOL_TOKENS.has(tokenB.toLowerCase())
    );
  } catch {
    return false;
  }
}

function buildProtocolSelectorMap(
  chainId: number,
  env: Readonly<Record<string, string | undefined>> = process.env,
  precomputedEcvBindings?: {readonly vaults: readonly string[]; readonly routerHooks: ReadonlyMap<string, ReadonlySet<string>>},
): Map<string, ReadonlySet<string>> {
  const map = new Map<string, ReadonlySet<string>>();
  for (const [name, selectors] of Object.entries(PROTOCOL_CONTRACT_SELECTORS)) {
    const addr = CONTRACTS[name as keyof typeof CONTRACTS];
    if (typeof addr === "string" && ADDRESS.test(addr)) {
      map.set(addr.toLowerCase(), selectors);
    }
  }
  const usdcAddr = CONTRACTS.USDC;
  if (typeof usdcAddr === "string" && ADDRESS.test(usdcAddr)) {
    map.set(usdcAddr.toLowerCase(), chainId === 11155111 ? SEPOLIA_USDC_SELECTORS : ERC20_SELECTORS);
  }
  if (chainId === 1) {
    map.set(ETH_USDC_MAINNET, ERC20_SELECTORS);
    map.set(MORPHO_ORACLE_MAINNET, MORPHO_ORACLE_SELECTORS);
    map.set(PERMIT2_MAINNET, PERMIT2_SELECTORS);
    map.set(V4_STATE_VIEW_MAINNET, V4_STATE_VIEW_SELECTORS);
    map.set(V2_FACTORY_MAINNET, V2_FACTORY_SELECTORS);
    map.set(V2_PAIR_USDC_SUSDFR_MAINNET, V2_PAIR_SELECTORS);
    map.set(TOKEN_MESSENGER_V2_MAINNET, TOKEN_MESSENGER_SELECTORS);
    map.set(MESSAGE_TRANSMITTER_V2_MAINNET, MESSAGE_TRANSMITTER_SELECTORS);
    map.set(CONSERVATIVE_EXIT_IMPAIRMENT_SOURCE_MAINNET, PROTOCOL_CONTRACT_SELECTORS.AssessedImpairmentSource);
    const bridgeAddrs = new Set<string>(MAINNET_BRIDGE_CALL_ADDRESSES);
    addJsonAddresses(bridgeAddrs, env.BASE_BUY_DEPLOYMENT_JSON, ["adapter", "buyComposer", "depositComposer"]);
    addJsonAddresses(bridgeAddrs, env.BASE_CORE_DEPLOYMENT_JSON, ["adapter", "buyComposer", "depositComposer"]);
    addJsonAddresses(bridgeAddrs, env.BASE_REDEEM_DEPLOYMENT_JSON, ["composer"]);
    addJsonAddresses(bridgeAddrs, env.BSC_REDEEM_DEPLOYMENT_JSON, ["composer"]);
    addJsonAddresses(bridgeAddrs, env.SOLANA_BRIDGE_BINDINGS_JSON, [
      "ethereumShareAdapter",
      "ethereumBuyComposer",
      "ethereumRedeemComposer",
    ]);
    for (const addr of bridgeAddrs) map.set(addr, BRIDGE_COMPOSER_SELECTORS);
  }
  const ynAddr = enabledYnVaultAddress(env);
  if (ynAddr && !map.has(ynAddr)) {
    map.set(ynAddr, YIELD_NETWORK_VAULT_SELECTORS);
  }
  const ecvBindings = precomputedEcvBindings ?? resolveEcvProxyBindings(chainId, env);
  for (const ecvAddr of ecvBindings.vaults) {
    if (!map.has(ecvAddr)) {
      map.set(ecvAddr, ECV_VAULT_WRITE_SELECTORS);
    }
  }
  for (const discountRouterAddr of ecvBindings.routerHooks.keys()) {
    if (!map.has(discountRouterAddr)) {
      map.set(discountRouterAddr, ECV_DISCOUNT_ROUTER_WRITE_SELECTORS);
    }
  }
  return map;
}

function targetCallDataAllowed(
  target: string,
  data: string,
  chainId: number | undefined,
  allowedCallAddresses: ReadonlySet<string>,
  selectorMap: ReadonlyMap<string, ReadonlySet<string>>,
  depth = 0,
  from?: string,
  method: "eth_call" | "eth_estimateGas" = "eth_call",
  env: Readonly<Record<string, string | undefined>> = process.env,
  precomputedDiscountRouterHooks?: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (!allowedCallAddresses.has(target)) return false;
  if (data.length < 10) return false;
  const selector = data.slice(0, 10).toLowerCase();
  const hexData = data as Hex;
  if (target === MULTICALL3_MAINNET) {
    // CRV-FC4-07 / CRV-FC5-02 / CRV-FC5-04: allow Multicall3.aggregate3 strictly on eth_call
    // (never eth_estimateGas), never nested, and ONLY after O(N) canonical non-overlapping ABI
    // pre-validation passes (zero aliasing, zero trailing bytes, <=160 calls, <=32 KiB inner bytes)
    // BEFORE invoking viem `decodeFunctionData`.
    if (depth > 0 || method !== "eth_call") return false;
    if (!isCanonicalMulticall3Aggregate3(hexData)) return false;
    try {
      const decoded = decodeFunctionData({abi: multicall3Abi, data: hexData});
      if (decoded.functionName !== "aggregate3") return false;
      const calls = decoded.args[0];
      if (!Array.isArray(calls) || calls.length === 0 || calls.length > RPC_PROXY_MAX_MULTICALL_CALLS) return false;
      const outerBytes = (hexData.length - 2) / 2;
      let totalInnerBytes = 0;
      return calls.every((c) => {
        const innerTarget = c?.target?.toLowerCase();
        const innerData = c?.callData;
        if (
          !innerTarget ||
          innerTarget === TREASURY_SAFE_MAINNET ||
          typeof innerData !== "string" ||
          !/^0x(?:[0-9a-fA-F]{2})*$/.test(innerData)
        ) {
          return false;
        }
        totalInnerBytes += (innerData.length - 2) / 2;
        if (totalInnerBytes > outerBytes || totalInnerBytes > RPC_PROXY_MAX_CALL_DATA_BYTES) {
          return false;
        }
        // Permit only the non-recursive 4-byte Multicall3 metadata leaves used by
        // useBookFacilities (getCurrentBlockTimestamp) and TransparencyDashboard (getBlockNumber).
        if (innerTarget === MULTICALL3_MAINNET) {
          const innerLower = innerData.toLowerCase();
          return (
            innerLower === MULTICALL3_GET_CURRENT_BLOCK_TIMESTAMP_SELECTOR ||
            innerLower === MULTICALL3_GET_BLOCK_NUMBER_SELECTOR
          );
        }
        return targetCallDataAllowed(innerTarget, innerData, chainId, allowedCallAddresses, selectorMap, depth + 1, undefined, method, env, precomputedDiscountRouterHooks);
      });
    } catch {
      return false;
    }
  }
  if (chainId === 1) {
    if (target === TREASURY_SAFE_MAINNET) return treasurySafeCallAllowed(hexData, selector, depth);
    if (target === MORPHO_BLUE_MAINNET) return morphoBlueCallAllowed(hexData, selector, depth);
    if (target === MORPHO_IRM_MAINNET) return morphoIrmCallAllowed(hexData, selector);
    if (target === V4_QUOTER_MAINNET) return v4QuoterCallAllowed(hexData, selector, depth);
    if (target === UNIVERSAL_ROUTER_MAINNET) return universalRouterCallAllowed(hexData, selector, from, depth);
    if (target === V4_POSITION_MANAGER_MAINNET) return v4PositionManagerCallAllowed(hexData, selector, depth);
    if (target === V2_ROUTER_MAINNET) return depth === 0 && v2RouterCallAllowed(hexData, selector);
  }
  const allowedSelectors = selectorMap.get(target);
  if (!allowedSelectors || !allowedSelectors.has(selector)) return false;
  if (depth > 0 && DEPTH_ZERO_ONLY_SELECTORS.has(selector)) return false;
  if (selector === ECV_DEPLOY_TARGET_TRANCHE_SELECTOR && !isCanonicalEmptyDeployTargetTranche(hexData)) {
    return false;
  }
  if (
    selector === ECV_DISCOUNT_SWAP_EXACT_IN_SELECTOR &&
    !isCanonicalEcvDiscountSwapExactIn(
      hexData,
      (precomputedDiscountRouterHooks ?? resolveEcvProxyBindings(chainId ?? CHAIN_ID, env).routerHooks).get(target),
    )
  ) {
    return false;
  }
  return true;
}

function maxCallGasForTransaction(
  chainId: number | undefined,
  target: string,
  hexData: string,
): bigint {
  if (
    (chainId ?? CHAIN_ID) === 1 &&
    target.toLowerCase() === BSC_REDEEM_COMPOSER_MAINNET &&
    hexData.length === 74 &&
    hexData.slice(0, 10).toLowerCase() === COMPLETE_WITH_MARKET_FALLBACK_SELECTOR
  ) {
    return RPC_PROXY_BSC_REDEEM_MARKET_FALLBACK_MAX_GAS;
  }
  return RPC_PROXY_MAX_CALL_GAS;
}

function callShapeRefusal(
  method: "eth_call" | "eth_estimateGas",
  params: unknown[] | undefined,
  chainId?: number,
  allowedCallAddresses?: ReadonlySet<string> | null,
  customCallAllowlist = false,
  env: Readonly<Record<string, string | undefined>> = process.env,
  precomputedSelectorMap?: ReadonlyMap<string, ReadonlySet<string>>,
  precomputedDiscountRouterHooks?: ReadonlyMap<string, ReadonlySet<string>>,
): JsonRpcError | null {
  if (!params || params.length < 1 || params.length > 2) return {...ENTRY_REFUSALS.callShape};
  const [transaction, block] = params;
  if (!isPlainObject(transaction)) return {...ENTRY_REFUSALS.callShape};
  if (Object.keys(transaction).some((key) => !CALL_TX_KEYS.has(key))) return {...ENTRY_REFUSALS.callShape};
  if (typeof transaction.to !== "string" || !ADDRESS.test(transaction.to)) return {...ENTRY_REFUSALS.callShape};
  if (transaction.data !== undefined && transaction.input !== undefined) return {...ENTRY_REFUSALS.callShape};
  const hexData = callDataHex(transaction);
  if (hexData === null) return {...ENTRY_REFUSALS.callShape};
  if (transaction.gas !== undefined) {
    if (typeof transaction.gas !== "string" || !QUANTITY.test(transaction.gas)) return {...ENTRY_REFUSALS.callShape};
    const gas = BigInt(transaction.gas);
    const maxCallGas = maxCallGasForTransaction(chainId, transaction.to, hexData);
    // CRV-FC-02: reject gas < 21_000n (including "0x0") and gas > maxCallGas (5M globally; 6M strictly for BscRedeemComposer.completeWithMarketFallback).
    if (gas < RPC_PROXY_MIN_CALL_GAS || gas > maxCallGas) return {...ENTRY_REFUSALS.callShape};
  }
  if (params.length === 2 && !isBlockSpec(block, chainId)) {
    return {...ENTRY_REFUSALS.callShape};
  }
  if (allowedCallAddresses) {
    const target = transaction.to.toLowerCase();
    if (!allowedCallAddresses.has(target)) {
      return {...ENTRY_REFUSALS.callDisallowedTarget};
    }
    const ecvBindings =
      precomputedSelectorMap && precomputedDiscountRouterHooks
        ? undefined
        : resolveEcvProxyBindings(chainId ?? CHAIN_ID, env);
    const selectorMap = precomputedSelectorMap ?? buildProtocolSelectorMap(chainId ?? CHAIN_ID, env, ecvBindings);
    const discountRouterHooks = precomputedDiscountRouterHooks ?? ecvBindings?.routerHooks;
    // For custom caller-provided test allowlists with unknown synthetic addresses, enforce selector rules
    // whenever the target is a known protocol/third-party contract; for default public chains, fail closed.
    const from = typeof transaction.from === "string" ? transaction.from : undefined;
    if (!customCallAllowlist || selectorMap.has(target) || target === MULTICALL3_MAINNET || target === TREASURY_SAFE_MAINNET || target === MORPHO_BLUE_MAINNET) {
      if (
        !targetCallDataAllowed(
          target,
          hexData,
          chainId,
          allowedCallAddresses,
          selectorMap,
          0,
          from,
          method,
          env,
          discountRouterHooks,
        )
      ) {
        return {...ENTRY_REFUSALS.callDisallowedTarget};
      }
    }
  }
  return null;
}

/** The ERC-1967 implementation slot: keccak256("eip1967.proxy.implementation") - 1. */
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/**
 * eth_getStorageAt exactly as useVaultExitFreeze sends it: [address, implementation slot, "latest"].
 * Any other slot, a block number or hash (archive reads) or a missing tag is refused, so the method
 * cannot become a general storage reader or an archive scan through the site's key.
 */
function storageShapeAllowed(params: unknown[] | undefined): boolean {
  if (!params || params.length !== 3) return false;
  const [address, slot, block] = params;
  const vault = CONTRACTS.sUSDfr;
  return typeof vault === "string" && typeof address === "string" && ADDRESS.test(address) &&
    address.toLowerCase() === vault.toLowerCase() &&
    typeof slot === "string" && slot.toLowerCase() === IMPLEMENTATION_SLOT && block === "latest";
}

function defaultAllowedLogAddresses(chainId: number): ReadonlySet<string> | null {
  if (!PUBLIC_CHAINS.has(chainId)) return null;
  const addresses = new Set<string>(chainId === 1 ? [MORPHO_BLUE_MAINNET] : []);
  for (const key of [
    "sUSDfr",
    "WaterfallEngine",
    "RedemptionQueue",
    "CuratorModule",
    "USDfr",
    "PointsModule",
  ] as const) {
    const addr = CONTRACTS[key];
    if (addr) addresses.add(addr.toLowerCase());
  }
  return addresses;
}

function addJsonAddresses(out: Set<string>, raw: string | undefined, keys: readonly string[]): void {
  if (!raw?.trim()) return;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!isPlainObject(parsed)) return;
    for (const k of keys) {
      const v = parsed[k];
      if (typeof v === "string" && ADDRESS.test(v)) out.add(v.toLowerCase());
    }
  } catch {
    // Ignore malformed optional deployment JSON here; route loaders enforce strict validation.
  }
}

/** Public Ethereum (mainnet & Sepolia) contract allowlist for eth_call / eth_estimateGas (`CRV-WEB-05`, `CRV-FC-02`). */
export function defaultAllowedCallAddresses(
  chainId: number,
  env: Readonly<Record<string, string | undefined>> = process.env,
  precomputedEcvBindings?: {readonly vaults: readonly string[]; readonly routerHooks: ReadonlyMap<string, ReadonlySet<string>>},
): ReadonlySet<string> | null {
  if (!PUBLIC_CHAINS.has(chainId)) return null;
  const addresses = new Set<string>(chainId === 1 ? MAINNET_EXTRA_CALL_ADDRESSES : [MULTICALL3_MAINNET]);
  for (const name of [...Object.keys(PROTOCOL_CONTRACT_SELECTORS), "USDC"] as const) {
    const addr = CONTRACTS[name as keyof typeof CONTRACTS];
    if (typeof addr === "string" && ADDRESS.test(addr)) addresses.add(addr.toLowerCase());
  }
  if (chainId === 1) {
    addresses.add(ETH_USDC_MAINNET);
    addJsonAddresses(addresses, env.BASE_BUY_DEPLOYMENT_JSON, ["adapter", "buyComposer", "depositComposer"]);
    addJsonAddresses(addresses, env.BASE_CORE_DEPLOYMENT_JSON, ["adapter", "buyComposer", "depositComposer"]);
    addJsonAddresses(addresses, env.BASE_REDEEM_DEPLOYMENT_JSON, ["composer"]);
    addJsonAddresses(addresses, env.BSC_REDEEM_DEPLOYMENT_JSON, ["composer"]);
    addJsonAddresses(addresses, env.SOLANA_BRIDGE_BINDINGS_JSON, [
      "ethereumShareAdapter",
      "ethereumBuyComposer",
      "ethereumRedeemComposer",
    ]);
  }
  const ynAddr = enabledYnVaultAddress(env);
  if (ynAddr) addresses.add(ynAddr);
  const ecvBindings = precomputedEcvBindings ?? resolveEcvProxyBindings(chainId, env);
  for (const ecvAddr of ecvBindings.vaults) {
    addresses.add(ecvAddr);
  }
  for (const discountRouterAddr of ecvBindings.routerHooks.keys()) {
    addresses.add(discountRouterAddr);
  }
  return addresses;
}

/** Null when the entry may be forwarded, otherwise its JSON-RPC refusal. Exported for the census. */
export function rpcProxyEntryRefusal(
  entry: {method: string; params?: unknown[]},
  options?: {
    allowedLogAddresses?: ReadonlySet<string> | null;
    allowedCallAddresses?: ReadonlySet<string> | null;
    customCallAllowlist?: boolean;
    precomputedSelectorMap?: ReadonlyMap<string, ReadonlySet<string>>;
    precomputedDiscountRouterHooks?: ReadonlyMap<string, ReadonlySet<string>>;
    chainId?: number;
    env?: Readonly<Record<string, string | undefined>>;
  },
): JsonRpcError | null {
  const chainId = options?.chainId;
  const env = options?.env ?? process.env;
  if (!RPC_PROXY_ALLOWED_METHODS.has(entry.method)) return {...ENTRY_REFUSALS.methodNotFound};
  if (entry.method === "eth_getLogs") {
    const addresses = logsFilterAddresses(entry.params);
    if (!addresses) return {...ENTRY_REFUSALS.logsWithoutAddress};
    const filter = entry.params![0] as Record<string, unknown>;
    if (entry.params!.length !== 1 || !logsRangeAllowed(filter, chainId)) {
      return {...ENTRY_REFUSALS.logsRange};
    }
    if (!logsTopicsAllowed(filter.topics)) return {...ENTRY_REFUSALS.logsTopics};
    if (
      options?.allowedLogAddresses &&
      addresses.some((address) => !options.allowedLogAddresses!.has(address))
    ) {
      return {...ENTRY_REFUSALS.logsDisallowedAddress};
    }
    if (chainId === 1 && addresses.includes(MORPHO_BLUE_MAINNET)) {
      const topics = Array.isArray(filter.topics) ? filter.topics : null;
      const marketTopic = typeof topics?.[1] === "string" ? topics[1].toLowerCase() : null;
      if (
        addresses.length !== 1 ||
        marketTopic !== RPC_PROXY_MORPHO_MARKET_ID ||
        !logsRangeAllowed(filter, chainId, RPC_PROXY_MAX_MORPHO_LOG_BLOCK_SPAN)
      ) {
        return {...ENTRY_REFUSALS.logsMorphoScope};
      }
    }
    return null;
  }
  if (entry.method === "eth_call" || entry.method === "eth_estimateGas") {
    const customAllowlist = options?.customCallAllowlist ?? options?.allowedCallAddresses !== undefined;
    const allowedCalls =
      options?.allowedCallAddresses !== undefined
        ? options.allowedCallAddresses
        : chainId !== undefined
          ? defaultAllowedCallAddresses(chainId, env)
          : null;
    return callShapeRefusal(
      entry.method,
      entry.params,
      chainId,
      allowedCalls,
      customAllowlist,
      env,
      options?.precomputedSelectorMap,
      options?.precomputedDiscountRouterHooks,
    );
  }
  if (entry.method === "eth_getStorageAt" && !storageShapeAllowed(entry.params)) {
    return {...ENTRY_REFUSALS.storageShape};
  }
  if (entry.method === "eth_getBlockByNumber") {
    const params = entry.params;
    if (!params || params.length !== 2 || !isBlockSpec(params[0], chainId) || typeof params[1] !== "boolean") {
      return {...ENTRY_REFUSALS.paramsShape};
    }
    return null;
  }
  if (entry.method === "eth_getCode") {
    const params = entry.params;
    if (
      !params ||
      params.length < 1 ||
      params.length > 2 ||
      typeof params[0] !== "string" ||
      !ADDRESS.test(params[0]) ||
      (params.length === 2 && !isBlockSpec(params[1], chainId))
    ) {
      return {...ENTRY_REFUSALS.paramsShape};
    }
    return null;
  }
  if (entry.method === "eth_getTransactionReceipt" || entry.method === "eth_getTransactionByHash") {
    const params = entry.params;
    if (!params || params.length !== 1 || typeof params[0] !== "string" || !BLOCK_HASH.test(params[0])) {
      return {...ENTRY_REFUSALS.paramsShape};
    }
    return null;
  }
  if (entry.method === "eth_blockNumber" || entry.method === "eth_chainId") {
    if (entry.params !== undefined && entry.params.length !== 0) {
      return {...ENTRY_REFUSALS.paramsShape};
    }
    return null;
  }
  return null;
}

// ── upstream ─────────────────────────────────────────────────────────────────

const PUBLIC_CHAINS = new Set([1, 11155111]);

function isLoopbackOrPrivateHost(hostname: string): boolean {
  return isPrivateOrReservedHost(hostname);
}

/** The validated upstream URL, or null. Never logs or returns why in terms of its value. */
export function rpcProxyUpstream(
  raw: string | undefined,
  chainId: number,
): {url: string; secrets: string[]} | null {
  const value = raw?.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.hostname.endsWith(".")) return null;
  if (url.username || url.password || url.hash) return null;
  if (PUBLIC_CHAINS.has(chainId) && isLoopbackOrPrivateHost(url.hostname)) return null;
  return {url: url.toString(), secrets: urlSecrets(url)};
}

/**
 * Fragments of the upstream URL that must never appear in an answer: the whole URL, its host and
 * path, every long path segment or query value, QuickNode subdomain tokens, and percent-encoded /
 * JSON-escaped (`\/`) variants (`CRV-WEB-27`).
 */
function addSecretVariants(out: Set<string>, raw: string): void {
  const lower = raw.toLowerCase();
  if (!lower) return;
  out.add(lower);
  const jsonEscaped = lower.replace(/\//g, "\\/");
  if (jsonEscaped !== lower) out.add(jsonEscaped);
  try {
    const encoded = encodeURIComponent(raw).toLowerCase();
    if (encoded && encoded !== lower) out.add(encoded);
  } catch { /* Ignore invalid surrogate sequences. */ }
  // CRV-FC2-11: also register percent-decoded credential variants so pre-encoded path credentials
  // echoed back in decoded form cannot slip past secret redaction.
  if (raw.includes("%")) {
    try {
      const decoded = decodeURIComponent(raw).toLowerCase();
      if (decoded.length >= 6 && decoded !== lower && !/^\/+$/.test(decoded)) {
        out.add(decoded);
        const decodedJsonEscaped = decoded.replace(/\//g, "\\/");
        if (decodedJsonEscaped !== decoded) out.add(decodedJsonEscaped);
      }
    } catch { /* Ignore malformed percent sequences. */ }
  }
}

function urlSecrets(url: URL): string[] {
  const secrets = new Set<string>();
  addSecretVariants(secrets, url.toString());
  addSecretVariants(secrets, `${url.host}${url.pathname}`);
  if (url.hostname.length >= 12) addSecretVariants(secrets, url.hostname);
  const firstLabel = url.hostname.split(".")[0] ?? "";
  if (
    firstLabel.length >= 12 ||
    url.hostname.toLowerCase().endsWith(".quiknode.pro") ||
    url.hostname.toLowerCase().endsWith(".quicknode.com")
  ) {
    if (firstLabel.length >= 6) addSecretVariants(secrets, firstLabel);
  }
  if (url.pathname.length >= 12) addSecretVariants(secrets, url.pathname);
  for (const segment of url.pathname.split("/")) {
    if (segment.length >= 12) addSecretVariants(secrets, segment);
  }
  for (const value of url.searchParams.values()) {
    if (value.length >= 12) addSecretVariants(secrets, value);
  }
  if (url.search.length > 1) {
    for (const pair of url.search.slice(1).split("&")) {
      const eq = pair.indexOf("=");
      const rawVal = eq >= 0 ? pair.slice(eq + 1) : pair;
      if (rawVal.length >= 12) addSecretVariants(secrets, rawVal);
    }
  }
  return [...secrets];
}

type UpstreamAnswer =
  | {ok: true; body: unknown; text: string}
  | {ok: false; failure: "upstreamRateLimited"; retryAfter: number}
  | {ok: false; failure: "upstreamUnavailable" | "upstreamTimeout" | "upstreamInvalid" | "clientGone"}
  | {ok: false; failure: "tooBig"};

function parseClampedRetryAfterSeconds(header: string | null): number {
  if (!header) return 2;
  const trimmed = header.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(5, Math.max(1, Math.ceil(seconds)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const deltaSeconds = Math.ceil((dateMs - Date.now()) / 1_000);
    if (deltaSeconds > 0) return Math.min(5, Math.max(1, deltaSeconds));
  }
  return 2;
}

/**
 * One POST to the upstream. It is abandoned after `timeoutMs`, and also as soon as `clientSignal`
 * aborts (the browser went away), so a request nobody will read stops costing upstream work. Every
 * failure is reported by a fixed label, never by the error's text.
 */
async function postUpstream(
  upstream: string,
  payload: unknown,
  timeoutMs: number,
  clientSignal?: AbortSignal,
): Promise<UpstreamAnswer> {
  const timeout = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetch(upstream, {
      method: "POST",
      headers: {"content-type": "application/json", accept: "application/json"},
      body: JSON.stringify(payload),
      // A redirect could carry the request, and the key in its URL, to another host.
      redirect: "error",
      cache: "no-store",
      signal: clientSignal ? AbortSignal.any([clientSignal, timeout]) : timeout,
    });
  } catch {
    if (clientSignal?.aborted) {
      logFailure("upstream_cancelled_client_gone");
      return {ok: false, failure: "clientGone"};
    }
    if (timeout.aborted) {
      logFailure("upstream_timeout");
      return {ok: false, failure: "upstreamTimeout"};
    }
    logFailure("upstream_network_error");
    return {ok: false, failure: "upstreamUnavailable"};
  }
  if (response.status === 429) {
    const retryAfter = parseClampedRetryAfterSeconds(response.headers.get("retry-after"));
    await response.body?.cancel().catch(() => undefined);
    logFailure("upstream_http_429");
    return {ok: false, failure: "upstreamRateLimited", retryAfter};
  }
  // Alchemy answers a request it judges invalid (bad params, -32602) with HTTP 400 and a JSON-RPC
  // error per entry. That is the provider's answer to the caller, so it passes through, as a 200
  // with the per-entry errors, exactly as the browser saw it when it called the provider directly;
  // forward() still requires a well-formed answer for every entry, and anything else is a fixed
  // 502. Every other non-2xx status (401/403 key or capacity problems, 5xx) is the proxy's own
  // failure and never passes through.
  if (!response.ok && response.status !== 400) {
    await response.body?.cancel().catch(() => undefined);
    logFailure(`upstream_http_${response.status}`);
    return {ok: false, failure: "upstreamUnavailable"};
  }
  if (response.status === 400) logFailure("upstream_http_400_passed_through");
  let text: string | null;
  try {
    text = await readCapped(response.body, RPC_PROXY_MAX_UPSTREAM_BYTES);
  } catch {
    if (clientSignal?.aborted) {
      logFailure("upstream_cancelled_client_gone");
      return {ok: false, failure: "clientGone"};
    }
    if (timeout.aborted) {
      logFailure("upstream_timeout");
      return {ok: false, failure: "upstreamTimeout"};
    }
    logFailure("upstream_body_error");
    return {ok: false, failure: "upstreamUnavailable"};
  }
  if (text === null) {
    logFailure("upstream_answer_over_read_cap");
    return {ok: false, failure: "tooBig"};
  }
  try {
    return {ok: true, body: JSON.parse(text) as unknown, text};
  } catch {
    logFailure("upstream_non_json");
    return {ok: false, failure: "upstreamUnavailable"};
  }
}

// ── the chain check ──────────────────────────────────────────────────────────

type ChainVerdict =
  | {status: "verified"}
  | {status: "mismatch"}
  | {status: "unavailable"}
  | {status: "rateLimited"; retryAfter: number};

const settledChains = new Map<string, {verdict: "verified" | "mismatch"; at: number}>();
const pendingChains = new Map<string, Promise<ChainVerdict>>();
const primaryCooldownUntil = new Map<string, number>();
const rpcProxyRateBuckets = new Map<string, number[]>();

function rightmostIp(header: string | null): string | undefined {
  if (!header) return undefined;
  const parts = header.split(",");
  for (let i = parts.length - 1; i >= 0; i--) {
    const trimmed = parts[i]?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function rpcProxyClientKey(request: Request, env: Readonly<Record<string, string | undefined>> = process.env): string {
  const clean = (v: string) => v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 128);
  if (env.VERCEL === "1") {
    return (
      clean(
        rightmostIp(request.headers.get("x-vercel-forwarded-for")) ??
          rightmostIp(request.headers.get("x-real-ip")) ??
          rightmostIp(request.headers.get("x-forwarded-for")) ??
          "",
      ) || "unknown"
    );
  }
  if (env.TRUST_PROXY_HEADERS === "true") {
    return (
      clean(
        rightmostIp(request.headers.get("x-forwarded-for")) ??
          rightmostIp(request.headers.get("x-real-ip")) ??
          "",
      ) || "local"
    );
  }
  return "local";
}

export function checkRpcProxyRateLimit(
  request: Request,
  maxPerMinute: number,
  now = Date.now(),
  env: Readonly<Record<string, string | undefined>> = process.env,
  weight = 1,
): {allowed: boolean; retryAfterSec: number} {
  const cost = Math.max(1, Math.min(RPC_PROXY_MAX_BATCH, Math.trunc(weight)));
  const clientKey = rpcProxyClientKey(request, env);
  const cutoff = now - RPC_PROXY_RATE_LIMIT_WINDOW_MS;
  if (!rpcProxyRateBuckets.has(clientKey) && rpcProxyRateBuckets.size >= RPC_PROXY_RATE_MAX_BUCKETS) {
    let swept = 0;
    for (const [k, ts] of rpcProxyRateBuckets) {
      if (swept++ >= 64) break;
      if (ts.length === 0 || ts[ts.length - 1]! <= cutoff) rpcProxyRateBuckets.delete(k);
      else break;
    }
    if (rpcProxyRateBuckets.size >= RPC_PROXY_RATE_MAX_BUCKETS) {
      const oldestKey = rpcProxyRateBuckets.keys().next().value;
      if (oldestKey !== undefined) rpcProxyRateBuckets.delete(oldestKey);
    }
  }
  const history = (rpcProxyRateBuckets.get(clientKey) ?? []).filter((ts) => ts > cutoff);
  rpcProxyRateBuckets.delete(clientKey);
  if (history.length + cost > maxPerMinute) {
    rpcProxyRateBuckets.set(clientKey, history);
    // CRV-FC2-11: wait until enough oldest slots expire to admit the full weighted `cost`.
    const slotsToFree = Math.max(1, history.length + cost - maxPerMinute);
    const releaseIndex = Math.min(history.length - 1, slotsToFree - 1);
    const releaseAt = history[releaseIndex] ?? now;
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((releaseAt + RPC_PROXY_RATE_LIMIT_WINDOW_MS - now) / 1000)),
    };
  }
  for (let i = 0; i < cost; i++) history.push(now);
  rpcProxyRateBuckets.set(clientKey, history);
  return {allowed: true, retryAfterSec: 0};
}

type TimedCacheEntry = {value: unknown; expiresAt: number};

export const RPC_PROXY_CHAIN_ID_CACHE_TTL_MS = 60_000;
export const RPC_PROXY_BLOCK_NUMBER_CACHE_TTL_MS = 6_000;
export const RPC_PROXY_CODE_CACHE_TTL_MS = 10 * 60_000;
export const RPC_PROXY_HISTORICAL_BLOCK_CACHE_TTL_MS = 10 * 60_000;
export const RPC_PROXY_HISTORICAL_BLOCK_MIN_DEPTH = 64n;
const RPC_PROXY_READ_CACHE_MAX_ENTRIES = 128;

const MICRO_CACHE_HEX_QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/;
const MICRO_CACHE_NON_EMPTY_BYTECODE = /^0x(?:[0-9a-fA-F]{2})+$/;
const MICRO_CACHE_BLOCK_HASH = /^0x[0-9a-fA-F]{64}$/;

const chainIdMicroCache = new Map<string, TimedCacheEntry>();
const blockNumberMicroCache = new Map<string, TimedCacheEntry>();
const historicalBlockMicroCache = new Map<string, TimedCacheEntry>();
const codeMicroCache = new Map<string, TimedCacheEntry>();
const latestObservedTip = new Map<string, bigint>();

function readTimedLru(
  cache: Map<string, TimedCacheEntry>,
  key: string,
  now: number,
): {hit: true; value: unknown} | {hit: false} {
  const entry = cache.get(key);
  if (!entry) return {hit: false};
  if (now >= entry.expiresAt) {
    cache.delete(key);
    return {hit: false};
  }
  cache.delete(key);
  cache.set(key, entry);
  return {hit: true, value: entry.value};
}

function writeTimedLru(
  cache: Map<string, TimedCacheEntry>,
  key: string,
  value: unknown,
  expiresAt: number,
  maxEntries: number,
): void {
  cache.delete(key);
  if (cache.size >= maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, {value, expiresAt});
}

function evictStaleCachedBlockNumber(baseKey: string, observedBlock: bigint): void {
  const cached = blockNumberMicroCache.get(baseKey);
  if (
    cached &&
    typeof cached.value === "string" &&
    MICRO_CACHE_HEX_QUANTITY.test(cached.value) &&
    BigInt(cached.value) < observedBlock
  ) {
    blockNumberMicroCache.delete(baseKey);
  }
}

function noteObservedTip(tipKey: string, blockNum: bigint): void {
  const prev = latestObservedTip.get(tipKey);
  if (prev === undefined || blockNum > prev) {
    if (!latestObservedTip.has(tipKey) && latestObservedTip.size >= RPC_PROXY_READ_CACHE_MAX_ENTRIES) {
      const oldest = latestObservedTip.keys().next().value;
      if (oldest !== undefined) latestObservedTip.delete(oldest);
    }
    latestObservedTip.set(tipKey, blockNum);
  }
}

function readRpcMicroCache(
  upstreamUrl: string,
  chainId: number,
  entry: JsonRpcRequest,
  now: number,
): {hit: true; value: unknown} | {hit: false} {
  const baseKey = `${chainId}:${upstreamUrl}`;
  const params = entry.params ?? [];
  if (entry.method === "eth_chainId" && params.length === 0) {
    return readTimedLru(chainIdMicroCache, baseKey, now);
  }
  if (entry.method === "eth_blockNumber" && params.length === 0) {
    return readTimedLru(blockNumberMicroCache, baseKey, now);
  }
  if (
    entry.method === "eth_getBlockByNumber" &&
    params.length === 2 &&
    typeof params[0] === "string" &&
    MICRO_CACHE_HEX_QUANTITY.test(params[0]) &&
    params[1] === false
  ) {
    const tip = latestObservedTip.get(baseKey);
    const blockNum = BigInt(params[0]);
    if (tip !== undefined && blockNum + RPC_PROXY_HISTORICAL_BLOCK_MIN_DEPTH <= tip) {
      return readTimedLru(historicalBlockMicroCache, `${baseKey}:${blockNum.toString(16)}`, now);
    }
    return {hit: false};
  }
  if (
    entry.method === "eth_getCode" &&
    params.length === 2 &&
    typeof params[0] === "string" &&
    ADDRESS.test(params[0]) &&
    params[1] === "latest"
  ) {
    return readTimedLru(codeMicroCache, `${baseKey}:${params[0].toLowerCase()}:latest`, now);
  }
  return {hit: false};
}

function writeRpcMicroCache(
  upstreamUrl: string,
  chainId: number,
  entry: JsonRpcRequest,
  result: unknown,
  now: number,
): void {
  const baseKey = `${chainId}:${upstreamUrl}`;
  const params = entry.params ?? [];
  if (entry.method === "eth_chainId" && params.length === 0) {
    if (
      typeof result === "string" &&
      MICRO_CACHE_HEX_QUANTITY.test(result) &&
      BigInt(result) === BigInt(chainId)
    ) {
      writeTimedLru(
        chainIdMicroCache,
        baseKey,
        result,
        now + RPC_PROXY_CHAIN_ID_CACHE_TTL_MS,
        RPC_PROXY_READ_CACHE_MAX_ENTRIES,
      );
    }
    return;
  }
  if (entry.method === "eth_blockNumber" && params.length === 0) {
    if (typeof result === "string" && MICRO_CACHE_HEX_QUANTITY.test(result)) {
      const observed = BigInt(result);
      const priorTip = latestObservedTip.get(baseKey);
      noteObservedTip(baseKey, observed);
      // Do not pin a lagging replica's older block number into the 6s micro-cache after a higher
      // tip was already observed (e.g. from eth_getTransactionReceipt or latest block header).
      if (priorTip === undefined || observed >= priorTip) {
        writeTimedLru(
          blockNumberMicroCache,
          baseKey,
          result,
          now + RPC_PROXY_BLOCK_NUMBER_CACHE_TTL_MS,
          RPC_PROXY_READ_CACHE_MAX_ENTRIES,
        );
      }
    }
    return;
  }
  if (entry.method === "eth_getBlockByNumber" && params.length === 2) {
    if (
      params[0] === "latest" &&
      isPlainObject(result) &&
      typeof result.number === "string" &&
      MICRO_CACHE_HEX_QUANTITY.test(result.number)
    ) {
      // Never cache "latest" blocks; record the observed tip and evict any older cached eth_blockNumber.
      const observed = BigInt(result.number);
      noteObservedTip(baseKey, observed);
      evictStaleCachedBlockNumber(baseKey, observed);
      return;
    }
    if (
      typeof params[0] === "string" &&
      MICRO_CACHE_HEX_QUANTITY.test(params[0]) &&
      params[1] === false &&
      isPlainObject(result) &&
      typeof result.number === "string" &&
      MICRO_CACHE_HEX_QUANTITY.test(result.number) &&
      typeof result.hash === "string" &&
      MICRO_CACHE_BLOCK_HASH.test(result.hash)
    ) {
      const blockNum = BigInt(params[0]);
      const tip = latestObservedTip.get(baseKey);
      if (
        BigInt(result.number) === blockNum &&
        tip !== undefined &&
        blockNum + RPC_PROXY_HISTORICAL_BLOCK_MIN_DEPTH <= tip
      ) {
        writeTimedLru(
          historicalBlockMicroCache,
          `${baseKey}:${blockNum.toString(16)}`,
          result,
          now + RPC_PROXY_HISTORICAL_BLOCK_CACHE_TTL_MS,
          RPC_PROXY_READ_CACHE_MAX_ENTRIES,
        );
      }
    }
    return;
  }
  if (
    entry.method === "eth_getTransactionReceipt" &&
    isPlainObject(result) &&
    typeof result.blockNumber === "string" &&
    MICRO_CACHE_HEX_QUANTITY.test(result.blockNumber)
  ) {
    // Evict any older cached eth_blockNumber so post-receipt blockAtOrAfterReceipt never sees a stale head.
    const receiptBlock = BigInt(result.blockNumber);
    noteObservedTip(baseKey, receiptBlock);
    evictStaleCachedBlockNumber(baseKey, receiptBlock);
    return;
  }
  if (
    entry.method === "eth_getCode" &&
    params.length === 2 &&
    typeof params[0] === "string" &&
    ADDRESS.test(params[0]) &&
    params[1] === "latest" &&
    typeof result === "string" &&
    MICRO_CACHE_NON_EMPTY_BYTECODE.test(result) &&
    !/^0xef0100/i.test(result)
  ) {
    // Only cache non-empty deployed contract runtime bytecode; never cache "0x" EOAs or EIP-7702 delegations.
    writeTimedLru(
      codeMicroCache,
      `${baseKey}:${params[0].toLowerCase()}:latest`,
      result,
      now + RPC_PROXY_CODE_CACHE_TTL_MS,
      RPC_PROXY_READ_CACHE_MAX_ENTRIES,
    );
  }
}

/** Clears the per-instance chain-check, primary cooldown, fallback rate-limit, and read micro-cache memory. Tests only. */
export function resetRpcProxyStateForTests(): void {
  settledChains.clear();
  pendingChains.clear();
  primaryCooldownUntil.clear();
  rpcProxyRateBuckets.clear();
  chainIdMicroCache.clear();
  blockNumberMicroCache.clear();
  historicalBlockMicroCache.clear();
  codeMicroCache.clear();
  latestObservedTip.clear();
}

function resolveFallbackUpstream(
  raw: string | undefined,
  primaryUrl: string,
  chainId: number,
): {url: string; secrets: string[]} | null {
  const value = raw?.trim();
  if (!value) return null;
  const parsed = rpcProxyUpstream(value, chainId);
  if (!parsed) {
    logFailure("fallback_upstream_invalid");
    return null;
  }
  if (new URL(parsed.url).origin === new URL(primaryUrl).origin) {
    logFailure("fallback_upstream_same_origin");
    return null;
  }
  return parsed;
}

function isFailoverEligibleFailure(name: FailureName): boolean {
  return name === "upstreamUnavailable" || name === "upstreamTimeout" || name === "upstreamRateLimited";
}

async function probeChain(upstream: string, chainId: number, timeoutMs: number): Promise<ChainVerdict> {
  // Its own short timeout, and never tied to one client's request: concurrent requests share it.
  const answer = await postUpstream(upstream, {jsonrpc: "2.0", id: 1, method: "eth_chainId", params: []}, timeoutMs);
  if (!answer.ok) {
    if (answer.failure === "upstreamRateLimited") {
      return {status: "rateLimited", retryAfter: answer.retryAfter};
    }
    return {status: "unavailable"};
  }
  const body = answer.body;
  if (!isPlainObject(body) || body.id !== 1 || typeof body.result !== "string" || !/^0x[0-9a-fA-F]{1,16}$/.test(body.result)) {
    logFailure("chain_check_invalid_answer");
    return {status: "unavailable"};
  }
  if (BigInt(body.result) !== BigInt(chainId)) {
    logFailure(`chain_mismatch expected=${chainId} reported=${BigInt(body.result).toString()}`);
    return {status: "mismatch"};
  }
  return {status: "verified"};
}

/**
 * Once per instance, chainId and upstream: a verified chain is remembered for the instance; a
 * mismatch is remembered for 60s so a corrected upstream recovers without a redeploy; an
 * unavailable or rate-limited check is not remembered. Concurrent first requests share one probe.
 */
async function checkChain(upstream: string, chainId: number, timeoutMs: number): Promise<ChainVerdict> {
  const key = `${chainId}:${upstream}`;
  const settled = settledChains.get(key);
  if (settled) {
    if (settled.verdict === "verified" || Date.now() - settled.at < CHAIN_MISMATCH_TTL_MS) {
      return {status: settled.verdict};
    }
    settledChains.delete(key);
  }
  let pending = pendingChains.get(key);
  if (!pending) {
    pending = probeChain(upstream, chainId, timeoutMs)
      .then((verdict) => {
        if (verdict.status === "verified" || verdict.status === "mismatch") {
          settledChains.set(key, {verdict: verdict.status, at: Date.now()});
        }
        return verdict;
      })
      .finally(() => pendingChains.delete(key));
    pendingChains.set(key, pending);
  }
  return pending;
}

// ── forwarding ───────────────────────────────────────────────────────────────

/** An upstream answer entry for one of our ids, rebuilt with only the JSON-RPC fields. */
function upstreamEntry(value: unknown): {id: number; outcome: {result: unknown} | {error: JsonRpcError}} | null {
  if (!isPlainObject(value) || value.jsonrpc !== "2.0" || typeof value.id !== "number" || !Number.isInteger(value.id)) {
    return null;
  }
  if ("error" in value && value.error !== undefined && value.error !== null) {
    const error = value.error;
    if (!isPlainObject(error) || typeof error.code !== "number" || typeof error.message !== "string") {
      return null;
    }
    const rebuilt: JsonRpcError = {code: error.code, message: error.message};
    if ("data" in error) rebuilt.data = error.data;
    return {id: value.id, outcome: {error: rebuilt}};
  }
  if (!("result" in value)) return null;
  return {id: value.id, outcome: {result: value.result}};
}

const MAX_SECRET_SCAN_DEPTH = 32;
const MAX_SECRET_SCAN_NODES = 50_000;

/**
 * CRV-FC-12 / CRV-FC2-11: recursively inspect decoded JSON string values/keys so `\u00xx`-escaped
 * secret echoes cannot slip past raw text checks. Fails CLOSED (treats as secret echo) if nesting
 * depth or visited node budget is exceeded so deeply nested responses cannot bypass scanning.
 */
function decodedJsonContainsSecret(
  value: unknown,
  secrets: readonly string[],
  depth = 0,
  budget: {nodes: number} = {nodes: 0},
): boolean {
  if (depth > MAX_SECRET_SCAN_DEPTH) return true;
  if (value === null || value === undefined) return false;
  budget.nodes += 1;
  if (budget.nodes > MAX_SECRET_SCAN_NODES) return true;
  if (typeof value === "string") {
    const lower = value.toLowerCase();
    return secrets.some((secret) => lower.includes(secret));
  }
  if (Array.isArray(value)) {
    return value.some((item) => decodedJsonContainsSecret(item, secrets, depth + 1, budget));
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const keyLower = k.toLowerCase();
      if (secrets.some((secret) => keyLower.includes(secret))) return true;
      if (decodedJsonContainsSecret(v, secrets, depth + 1, budget)) return true;
    }
  }
  return false;
}

/**
 * Forwards the admitted entries under the proxy's own ids (1..n), so a client's ids, duplicates
 * included, never decide how answers are matched, then restores the client's ids.
 */
async function forward(
  upstream: {url: string; secrets: string[]},
  entries: JsonRpcRequest[],
  asBatch: boolean,
  timeoutMs: number,
  clientSignal: AbortSignal,
): Promise<
  | {ok: true; outcomes: Map<number, {result: unknown} | {error: JsonRpcError}>}
  | {ok: false; failure: FailureName; retryAfter?: number}
> {
  const outbound = entries.map((entry, index) => ({...entry, id: index + 1}));
  const answer = await postUpstream(upstream.url, asBatch ? outbound : outbound[0], timeoutMs, clientSignal);
  if (!answer.ok && answer.failure === "tooBig") {
    // Too large to read, so too large to return: every forwarded entry gets the named error.
    return {ok: true, outcomes: new Map(outbound.map(({id}) => [id, {error: {...RPC_PROXY_RESPONSE_TOO_BIG}}]))};
  }
  if (!answer.ok) return answer;
  const answerLower = answer.text.toLowerCase();
  if (
    upstream.secrets.some((secret) => answerLower.includes(secret)) ||
    decodedJsonContainsSecret(answer.body, upstream.secrets)
  ) {
    logFailure("upstream_echoed_its_url");
    return {ok: false, failure: "upstreamInvalid"};
  }
  const raw = asBatch ? answer.body : [answer.body];
  if (!Array.isArray(raw) || raw.length !== outbound.length) {
    logFailure("upstream_malformed");
    return {ok: false, failure: "upstreamInvalid"};
  }
  const outcomes = new Map<number, {result: unknown} | {error: JsonRpcError}>();
  for (const value of raw) {
    const parsed = upstreamEntry(value);
    if (!parsed || parsed.id < 1 || parsed.id > outbound.length || outcomes.has(parsed.id)) {
      logFailure("upstream_malformed");
      return {ok: false, failure: "upstreamInvalid"};
    }
    outcomes.set(parsed.id, parsed.outcome);
  }
  return {ok: true, outcomes};
}

// ── the handler ──────────────────────────────────────────────────────────────

export type RpcProxyOptions = {
  /** Defaults to process.env.RPC_PROXY_UPSTREAM_URL, read per request. */
  upstreamUrl?: string;
  /** Optional distinct-origin secondary upstream; defaults to process.env.RPC_PROXY_FALLBACK_URL. */
  fallbackUpstreamUrl?: string;
  /** Defaults to this build's NEXT_PUBLIC_CHAIN_ID. */
  chainId?: number;
  /** Defaults to RPC_PROXY_UPSTREAM_TIMEOUT_MS. */
  upstreamTimeoutMs?: number;
  /** Defaults to RPC_PROXY_CHAIN_PROBE_TIMEOUT_MS. */
  probeTimeoutMs?: number;
  /** Contract allowlist for eth_getLogs (defaults to protocol contracts + Morpho Blue on mainnet). */
  allowedLogAddresses?: ReadonlySet<string> | null;
  /** Contract allowlist for eth_call / eth_estimateGas (defaults to protocol + DEX + Morpho + bridge contracts on mainnet). */
  allowedCallAddresses?: ReadonlySet<string> | null;
  /** In-process per-IP fallback rate limit per minute (defaults to RPC_PROXY_DEFAULT_RATE_LIMIT_MAX). */
  rateLimitMaxPerMinute?: number;
  /** Optional environment map override (defaults to process.env) for hermetic testing. */
  env?: Readonly<Record<string, string | undefined>>;
};

export async function handleRpcProxyRequest(request: Request, options: RpcProxyOptions = {}): Promise<Response> {
  if (request.method !== "POST") return failure("methodNotAllowed");
  const env = options.env ?? process.env;
  if (!rpcProxyOriginAllowed(request, env)) return failure("foreignOrigin");
  const maxPerMinute = options.rateLimitMaxPerMinute ?? RPC_PROXY_DEFAULT_RATE_LIMIT_MAX;
  const rateLimit = checkRpcProxyRateLimit(request, maxPerMinute, Date.now(), env, 1);
  if (!rateLimit.allowed) return failure("proxyRateLimited", undefined, rateLimit.retryAfterSec);

  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") return failure("notJson");
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const trimmed = declared.trim();
    if (!/^\d+$/.test(trimmed)) return failure("invalidRequest");
    if (Number(trimmed) > RPC_PROXY_MAX_BODY_BYTES) return failure("tooLarge");
  }

  let text: string | null;
  try {
    text = await readCapped(request.body, RPC_PROXY_MAX_BODY_BYTES);
  } catch {
    return failure("parseError");
  }
  if (text === null) return failure("tooLarge");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return failure("parseError");
  }

  const asBatch = Array.isArray(parsed);
  const rawEntries = asBatch ? (parsed as unknown[]) : [parsed];
  if (asBatch && rawEntries.length === 0) return failure("invalidRequest");
  if (rawEntries.length > RPC_PROXY_MAX_BATCH) return failure("batchTooLarge");
  const entries: JsonRpcRequest[] = [];
  for (const raw of rawEntries) {
    const entry = parseEntry(raw);
    if (!entry) return failure("invalidRequest");
    entries.push(entry);
  }
  // CRV-FC-14: charge fallback rate limit proportional to batch entry count (entry #1 was charged above).
  if (entries.length > 1) {
    const batchLimit = checkRpcProxyRateLimit(request, maxPerMinute, Date.now(), env, entries.length - 1);
    if (!batchLimit.allowed) return failure("proxyRateLimited", undefined, batchLimit.retryAfterSec);
  }

  const chainId = options.chainId ?? CHAIN_ID;
  const allowedLogAddresses =
    options.allowedLogAddresses !== undefined
      ? options.allowedLogAddresses
      : defaultAllowedLogAddresses(chainId);
  const customCallAllowlist = options.allowedCallAddresses !== undefined;
  const hasCallEntry = entries.some((entry) => entry.method === "eth_call" || entry.method === "eth_estimateGas");
  const ecvBindings = hasCallEntry ? resolveEcvProxyBindings(chainId, env) : undefined;
  const allowedCallAddresses = customCallAllowlist
    ? options.allowedCallAddresses
    : hasCallEntry
      ? defaultAllowedCallAddresses(chainId, env, ecvBindings)
      : undefined;
  const precomputedSelectorMap =
    hasCallEntry && allowedCallAddresses ? buildProtocolSelectorMap(chainId, env, ecvBindings) : undefined;
  const precomputedDiscountRouterHooks = ecvBindings?.routerHooks;
  let fullBlockCount = 0;
  const refusals = entries.map((entry) => {
    const refusal = rpcProxyEntryRefusal(entry, {
      allowedLogAddresses,
      allowedCallAddresses,
      customCallAllowlist,
      precomputedSelectorMap,
      precomputedDiscountRouterHooks,
      chainId,
      env,
    });
    if (refusal) return refusal;
    if (entry.method === "eth_getBlockByNumber" && entry.params?.[1] === true) {
      fullBlockCount += 1;
    }
    return null;
  });
  if (fullBlockCount > RPC_PROXY_MAX_FULL_BLOCKS_PER_BATCH) {
    return failure("tooManyFullBlocks", {entries, refusals, asBatch});
  }
  // CRV-FC2-01: Cryptographically verify EIP-712 signer === call.from for UniversalRouter `0x8a10`
  // BEFORE contacting upstream, then confirm `eth_getCode(from, blockTag) === "0x"` (pure EOA,
  // excluding both smart contracts and EIP-7702 delegated EOAs) so Permit2 never executes IERC1271.
  const permit2Checks = new Map<number, DecodedUniversalRouterPermit2>();
  for (let index = 0; index < entries.length; index += 1) {
    if (refusals[index] !== null) continue;
    const p2 = extractUniversalRouterPermit2(entries[index]!, chainId);
    if (!p2) continue;
    try {
      const signer = await recoverTypedDataAddress({
        domain: PERMIT2_EIP712_DOMAIN,
        types: PERMIT2_SINGLE_EIP712_TYPES,
        primaryType: "PermitSingle",
        message: p2.permitSingle,
        signature: p2.signature,
      });
      if (signer.toLowerCase() !== p2.from.toLowerCase()) {
        refusals[index] = {...ENTRY_REFUSALS.callDisallowedTarget};
      } else {
        permit2Checks.set(index, p2);
      }
    } catch {
      refusals[index] = {...ENTRY_REFUSALS.callDisallowedTarget};
    }
  }

  const admitted = entries
    .filter((_, index) => refusals[index] === null)
    .map((entry) => {
      if (
        PUBLIC_CHAINS.has(chainId) &&
        (entry.method === "eth_call" || entry.method === "eth_estimateGas") &&
        entry.params &&
        isPlainObject(entry.params[0]) &&
        entry.params[0].gas === undefined
      ) {
        const target = typeof entry.params[0].to === "string" ? entry.params[0].to : "";
        const hexData = callDataHex(entry.params[0]) ?? "";
        const defaultGas = `0x${maxCallGasForTransaction(chainId, target, hexData).toString(16)}`;
        const nextParams = [{...entry.params[0], gas: defaultGas}, ...entry.params.slice(1)];
        return {...entry, params: nextParams};
      }
      return entry;
    });
  let outcomes = new Map<number, {result: unknown} | {error: JsonRpcError}>();

  if (admitted.length > 0) {
    const known = {entries, refusals, asBatch};
    const primary = rpcProxyUpstream(
      options.upstreamUrl ?? env[RPC_PROXY_UPSTREAM_ENV],
      chainId,
    );
    if (!primary) {
      logFailure("upstream_unconfigured_or_invalid");
      return failure("unconfigured", known);
    }
    const fallback = resolveFallbackUpstream(
      options.fallbackUpstreamUrl ?? env[RPC_PROXY_FALLBACK_ENV],
      primary.url,
      chainId,
    );
    const combinedSecrets = fallback ? [...primary.secrets, ...fallback.secrets] : primary.secrets;
    const cooldownKey = `${chainId}:${primary.url}`;
    const now = Date.now();
    const inPrimaryCooldown = fallback !== null && (primaryCooldownUntil.get(cooldownKey) ?? 0) > now;
    const candidates =
      fallback === null
        ? [{upstream: primary, role: "primary" as const}]
        : inPrimaryCooldown
          ? [
              {upstream: fallback, role: "fallback" as const},
              {upstream: primary, role: "primary" as const},
            ]
          : [
              {upstream: primary, role: "primary" as const},
              {upstream: fallback, role: "fallback" as const},
            ];
    const probeTimeoutMs = options.probeTimeoutMs ?? RPC_PROXY_CHAIN_PROBE_TIMEOUT_MS;
    const baseTimeoutMs = options.upstreamTimeoutMs ?? RPC_PROXY_UPSTREAM_TIMEOUT_MS;
    const startedAt = Date.now();

    const executeOnCandidate = async (
      candidate: {url: string; secrets: string[]},
      role: "primary" | "fallback",
      attemptTimeoutMs: number,
    ): Promise<
      | {ok: true; refusals: (JsonRpcError | null)[]; outcomes: Map<number, {result: unknown} | {error: JsonRpcError}>}
      | {ok: false; failure: FailureName; retryAfter?: number; failClosed?: boolean}
    > => {
      const verdict = await checkChain(candidate.url, chainId, probeTimeoutMs);
      if (verdict.status === "mismatch") {
        // Primary chain mismatch fails closed immediately; fallback chain mismatch rejects only fallback.
        return {ok: false, failure: "wrongChain", failClosed: role === "primary"};
      }
      if (verdict.status === "rateLimited") {
        return {ok: false, failure: "upstreamRateLimited", retryAfter: verdict.retryAfter};
      }
      if (verdict.status === "unavailable") {
        return {ok: false, failure: "upstreamUnavailable"};
      }
      const nextRefusals = [...refusals];
      let candidateAdmitted = admitted;
      if (permit2Checks.size > 0) {
        // CRV-FC5-11: Deduplicate and batch `eth_getCode` checks for 0x8a10 Permit2 entries into one upstream call.
        const codeCache = new Map<string, boolean>();
        const uniqueTargets: Array<{cacheKey: string; from: Address; blockTag: string}> = [];
        const seenKeys = new Set<string>();
        for (const p2 of permit2Checks.values()) {
          const cacheKey = `${p2.from.toLowerCase()}@${p2.blockTag}`;
          if (!seenKeys.has(cacheKey)) {
            seenKeys.add(cacheKey);
            uniqueTargets.push({cacheKey, from: p2.from, blockTag: p2.blockTag});
          }
        }
        const rpcPayload =
          uniqueTargets.length === 1
            ? {jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [uniqueTargets[0]!.from, uniqueTargets[0]!.blockTag]}
            : uniqueTargets.map((t, idx) => ({
                jsonrpc: "2.0",
                id: idx + 1,
                method: "eth_getCode",
                params: [t.from, t.blockTag],
              }));
        const codeRes = await postUpstream(candidate.url, rpcPayload, attemptTimeoutMs, request.signal);
        if (!codeRes.ok) {
          if (codeRes.failure === "tooBig") {
            for (const t of uniqueTargets) codeCache.set(t.cacheKey, false);
          } else if (codeRes.failure === "upstreamRateLimited") {
            return {ok: false, failure: "upstreamRateLimited", retryAfter: codeRes.retryAfter};
          } else {
            return {ok: false, failure: codeRes.failure};
          }
        } else if (uniqueTargets.length === 1) {
          // CRV-FC6-10: Strict JSON-RPC 2.0 envelope check matching `upstreamEntry` (rejects non-"2.0",
          // wrong id, and malformed objects containing both `error` and `result`).
          const parsed = upstreamEntry(codeRes.body);
          const hasBoth =
            isPlainObject(codeRes.body) &&
            "error" in codeRes.body &&
            codeRes.body.error !== undefined &&
            codeRes.body.error !== null &&
            "result" in codeRes.body;
          const isEoa =
            !hasBoth &&
            parsed !== null &&
            parsed.id === 1 &&
            "result" in parsed.outcome &&
            typeof parsed.outcome.result === "string" &&
            parsed.outcome.result.toLowerCase() === "0x";
          codeCache.set(uniqueTargets[0]!.cacheKey, isEoa);
        } else {
          // CRV-FC6-10: Strict batch JSON-RPC 2.0 validation — exact length, unique integer IDs
          // 1..uniqueTargets.length, mutually exclusive `result`/`error`, fail-closed on anomalies.
          const rows = Array.isArray(codeRes.body) ? codeRes.body : null;
          const byId = new Map<number, unknown>();
          let envelopeValid = rows !== null && rows.length === uniqueTargets.length;
          if (envelopeValid && rows) {
            for (const row of rows) {
              const parsed = upstreamEntry(row);
              const hasBoth =
                isPlainObject(row) &&
                "error" in row &&
                row.error !== undefined &&
                row.error !== null &&
                "result" in row;
              if (
                hasBoth ||
                parsed === null ||
                parsed.id < 1 ||
                parsed.id > uniqueTargets.length ||
                byId.has(parsed.id)
              ) {
                envelopeValid = false;
                break;
              }
              byId.set(parsed.id, "result" in parsed.outcome ? parsed.outcome.result : undefined);
            }
          }
          for (let idx = 0; idx < uniqueTargets.length; idx += 1) {
            const resVal = envelopeValid ? byId.get(idx + 1) : undefined;
            codeCache.set(uniqueTargets[idx]!.cacheKey, typeof resVal === "string" && resVal.toLowerCase() === "0x");
          }
        }
        for (const [index, p2] of permit2Checks) {
          const cacheKey = `${p2.from.toLowerCase()}@${p2.blockTag}`;
          if (!codeCache.get(cacheKey)) {
            nextRefusals[index] = {...ENTRY_REFUSALS.callDisallowedTarget};
          }
        }
        candidateAdmitted = entries
          .filter((_, index) => nextRefusals[index] === null)
          .map((entry) => {
            if (
              PUBLIC_CHAINS.has(chainId) &&
              (entry.method === "eth_call" || entry.method === "eth_estimateGas") &&
              entry.params &&
              isPlainObject(entry.params[0]) &&
              entry.params[0].gas === undefined
            ) {
              const target = typeof entry.params[0].to === "string" ? entry.params[0].to : "";
              const hexData = callDataHex(entry.params[0]) ?? "";
              const defaultGas = `0x${maxCallGasForTransaction(chainId, target, hexData).toString(16)}`;
              const nextParams = [{...entry.params[0], gas: defaultGas}, ...entry.params.slice(1)];
              return {...entry, params: nextParams};
            }
            return entry;
          });
      }
      if (candidateAdmitted.length === 0) {
        return {ok: true, refusals: nextRefusals, outcomes: new Map()};
      }
      const cacheNow = Date.now();
      const mergedOutcomes = new Map<number, {result: unknown} | {error: JsonRpcError}>();
      const toForward: JsonRpcRequest[] = [];
      const toForwardSlots: number[] = [];
      for (let i = 0; i < candidateAdmitted.length; i += 1) {
        const entry = candidateAdmitted[i]!;
        const cached = readRpcMicroCache(candidate.url, chainId, entry, cacheNow);
        if (cached.hit) {
          mergedOutcomes.set(i + 1, {result: cached.value});
        } else {
          toForward.push(entry);
          toForwardSlots.push(i + 1);
        }
      }
      if (toForward.length === 0) {
        return {ok: true, refusals: nextRefusals, outcomes: mergedOutcomes};
      }
      const forwarded = await forward(
        {url: candidate.url, secrets: combinedSecrets},
        toForward,
        asBatch,
        attemptTimeoutMs,
        request.signal,
      );
      if (!forwarded.ok) {
        return {ok: false, failure: forwarded.failure, retryAfter: forwarded.retryAfter};
      }
      const writeNow = Date.now();
      for (let i = 0; i < toForward.length; i += 1) {
        const slot = toForwardSlots[i]!;
        const outcome = forwarded.outcomes.get(i + 1)!;
        mergedOutcomes.set(slot, outcome);
        if ("result" in outcome) {
          writeRpcMicroCache(candidate.url, chainId, toForward[i]!, outcome.result, writeNow);
        }
      }
      return {ok: true, refusals: nextRefusals, outcomes: mergedOutcomes};
    };

    let lastFailure: {failure: FailureName; retryAfter?: number} = {failure: "upstreamUnavailable"};
    let succeeded = false;
    for (let idx = 0; idx < candidates.length; idx += 1) {
      const {upstream: candidate, role} = candidates[idx]!;
      const elapsed = Date.now() - startedAt;
      const attemptTimeoutMs =
        idx === 0
          ? baseTimeoutMs
          : baseTimeoutMs < 5_000
            ? baseTimeoutMs
            : Math.max(1_000, Math.min(baseTimeoutMs, 26_000 - elapsed));
      const res = await executeOnCandidate(candidate, role, attemptTimeoutMs);
      if (res.ok) {
        if (role === "primary") primaryCooldownUntil.delete(cooldownKey);
        for (let i = 0; i < res.refusals.length; i += 1) refusals[i] = res.refusals[i]!;
        outcomes = res.outcomes;
        succeeded = true;
        break;
      }
      lastFailure = {failure: res.failure, retryAfter: res.retryAfter};
      if (res.failClosed || !isFailoverEligibleFailure(res.failure) || request.signal.aborted) {
        return failure(res.failure, known, res.retryAfter);
      }
      if (idx + 1 < candidates.length) {
        if (role === "primary") {
          primaryCooldownUntil.set(cooldownKey, Date.now() + RPC_PROXY_PRIMARY_COOLDOWN_MS);
          logFailure("upstream_failover_to_fallback");
        } else {
          logFailure("fallback_failed_retrying_primary");
        }
      }
    }
    if (!succeeded) {
      return failure(lastFailure.failure, known, lastFailure.retryAfter);
    }
  }

  let forwardedIndex = 0;
  const answers: JsonRpcResponse[] = entries.map((entry, index) => {
    const refusal = refusals[index];
    if (refusal) return {jsonrpc: "2.0", id: entry.id, error: refusal};
    forwardedIndex += 1;
    const outcome = outcomes.get(forwardedIndex)!;
    return {jsonrpc: "2.0", id: entry.id, ...outcome};
  });
  const fitted = fitResponseBudget(answers);
  return respond(asBatch ? fitted : fitted[0], 200);
}

/**
 * Keeps the answer under {@link RPC_PROXY_MAX_RESPONSE_BYTES}: while it is over, the largest entry
 * is replaced by the named too-big error. Small entries in the same batch still answer.
 */
function fitResponseBudget(answers: JsonRpcResponse[]): JsonRpcResponse[] {
  const sizes = answers.map((answer) => Buffer.byteLength(JSON.stringify(answer)));
  // An array adds its brackets and one comma between entries.
  let total = sizes.reduce((sum, size) => sum + size, 0) + answers.length + 1;
  if (total <= RPC_PROXY_MAX_RESPONSE_BYTES) return answers;
  const fitted = [...answers];
  let replaced = 0;
  while (total > RPC_PROXY_MAX_RESPONSE_BYTES) {
    let largest = 0;
    for (let index = 1; index < sizes.length; index += 1) if (sizes[index] > sizes[largest]) largest = index;
    const tooBig: JsonRpcResponse = {jsonrpc: "2.0", id: fitted[largest].id, error: {...RPC_PROXY_RESPONSE_TOO_BIG}};
    const size = Buffer.byteLength(JSON.stringify(tooBig));
    if (size >= sizes[largest]) break; // nothing left to shrink; cannot happen with a 4 MB budget
    total -= sizes[largest] - size;
    sizes[largest] = size;
    fitted[largest] = tooBig;
    replaced += 1;
  }
  logFailure(`response_over_budget entries_replaced=${replaced}`);
  return fitted;
}
