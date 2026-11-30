/** Exact BSC bridge amounts and calldata. No wallet, transport or deployment side effects. */
import {encodeAbiParameters, encodeFunctionData, encodePacked, getAddress, isAddress, keccak256, pad, parseAbi, zeroAddress, type Address, type Hex} from "viem";
import {getBridgeNetwork, TESTNET_ASSETS, type BridgeNetwork} from './bscNetworks';

export const BRIDGE = {
  ethereumChain: 1, bscChain: 56, ethereumEid: 30101, bscEid: 30102,
  ethereumShareDecimals: 24, bscShareDecimals: 18, sharedDecimals: 6,
  sourceDust: 10n ** 12n, shareDust: 10n ** 18n,
  composeGas: 4_000_000n, receiveGas: 300_000n, quoteLifetimeMs: 30_000,
  usdc: getAddress("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"),
  usdt: getAddress("0xdAC17F958D2ee523a2206206994597C13D831ec7"),
  usdfr: getAddress("0xcC07e7c4E5E35AFFD47b351E420A22C667D7f83d"),
  vault: getAddress("0xAF559d1D59B33ca4b950AB2091372Af8a773E234"),
  compliance: getAddress("0x1f9491817a039A0Cc9781994F7B9E507ebAee062"),
  endpoint: getAddress("0x1a44076050125825900e736c501f859c50fE728c"),
  poolManager: getAddress("0x000000000004444c5dc75cB358380D2e3dE08A90"),
  v4Quoter: getAddress("0x52F0E24D1c21C8A0cB1e5a5dD6198556BD9E1203"),
} as const;

/**
 * The live sUSDfr share bridge of 9 November 2026 (Corrovera BP-W2-03, the "now" check): the BNB Chain OFT and the
 * Ethereum lockbox adapter. On the mainnet profile `parseBindings` refuses any other, so a deployment variable naming
 * another bridge closes every BNB Chain route instead of binding the site to it. Kept here rather than imported from
 * `bscMorphoMarket.ts` or `bscRedeem.ts` to avoid an import cycle; a test pins `BSC_MORPHO.collateralToken` and
 * `REDEEM_COMPOSER_BINDINGS.shareAdapter` equal to it, and both to `bsc-bridge/script/MainnetActivePolicy.sol` and, once
 * stream 1 commits it, the reviewed deployment manifest (`bsc-bridge/deployments/bsc-mainnet.json`, phase 1).
 */
export const MAINNET_SHARE_BRIDGE = {
  oft: getAddress("0xde6dDBFEbbEe79B5261A728d227ab3068fb21794"),
  adapter: getAddress("0x9022D706D15273865DbF3deAa34d0DdC465524aB"),
} as const;

export const BSC_ASSETS = {
  USDC: {token: getAddress("0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d"), pool: getAddress("0x962Bd449E630b0d928f308Ce63f1A21F02576057"), ethereumPool: getAddress("0xc026395860Db2d07ee33e05fE50ed7bD583189C7"), ethereumToken: BRIDGE.usdc, decimals: 18},
  USDT: {token: getAddress("0x55d398326f99059fF775485246999027B3197955"), pool: getAddress("0x138EB30f73BC423c6455C53df6D89CB01d9eBc63"), ethereumPool: getAddress("0x933597a323Eb81cAe705C5bC29985172fd5A3973"), ethereumToken: BRIDGE.usdt, decimals: 18},
} as const;
export type BscAsset = keyof typeof BSC_ASSETS;
export type BuyRoute = "direct" | "stake" | "mint";
export type SendParam = {dstEid: number; to: Hex; amountLD: bigint; minAmountLD: bigint; extraOptions: Hex; composeMsg: Hex; oftCmd: Hex};
export const TESTNET_PROTOCOL_ROLES = ['usdfr', 'vault', 'compliance', 'poolManager', 'v4Quoter'] as const;
export type TestnetProtocolRole = typeof TESTNET_PROTOCOL_ROLES[number];
export type TestnetProtocol = Record<TestnetProtocolRole, Address>;
export type BridgeBindings = {
  adapter: Address; oft: Address; buyComposer: Address; depositComposer: Address;
  directRoute: Address; stakeRoute: Address; usdtSwapper: Address; v3Quoter: Address;
  directRouteId: string; stakeRouteId: string;
  ethereumStartBlock: string; bscStartBlock: string;
  codeHashes: Record<"adapter" | "oft" | "buyComposer" | "depositComposer" | "directRoute" | "stakeRoute" | "usdtSwapper" | "v3Quoter", Hex>;
  profile?: 'sepolia-bsc-testnet';
  protocol?: TestnetProtocol;
  protocolCodeHashes?: Record<TestnetProtocolRole, Hex>;
};

export function bscBuyBuildEnabled(): boolean {
  // Keep the Ethereum protocol client pinned to its existing chain. BSC uses explicit clients.
  return process.env.NEXT_PUBLIC_CROSS_CHAIN_BUY === "true" && process.env.NEXT_PUBLIC_CHAIN_ID === String(getBridgeNetwork().ethereumChainId);
}
/** BNB Chain redemption UI (build switch, default OFF). Mainnet bridge profile only: no testnet composer exists. */
export function bscRedeemBuildEnabled(): boolean {
  const network = getBridgeNetwork();
  return process.env.NEXT_PUBLIC_BSC_REDEEM === "true" && !network.testnet && process.env.NEXT_PUBLIC_CHAIN_ID === String(network.ethereumChainId);
}
/** BNB Chain Morpho market UI (build switch, default OFF). Mainnet bridge profile only. */
export function bscMorphoBuildEnabled(): boolean {
  const network = getBridgeNetwork();
  return process.env.NEXT_PUBLIC_BSC_MORPHO === "true" && !network.testnet && process.env.NEXT_PUBLIC_CHAIN_ID === String(network.ethereumChainId);
}
/** Any BNB Chain surface is built: the wallet session must then include BNB Chain, and the position panel shows. */
export function bscBridgeBuildEnabled(): boolean {
  return bscBuyBuildEnabled() || bscRedeemBuildEnabled() || bscMorphoBuildEnabled();
}

export function supportedBscAssets(network: BridgeNetwork = getBridgeNetwork()): readonly BscAsset[] {
  return network.testnet ? ['USDT'] : ['USDC', 'USDT'];
}
export function sourceAsset(asset: BscAsset, network: BridgeNetwork = getBridgeNetwork()) {
  if (!supportedBscAssets(network).includes(asset)) throw new Error('Unsupported source asset for this bridge profile.');
  return network.testnet ? TESTNET_ASSETS.USDT : BSC_ASSETS[asset];
}
export function sourceAmountStep(asset: BscAsset, network: BridgeNetwork = getBridgeNetwork()): bigint {
  return 10n ** BigInt(sourceAsset(asset, network).decimals - BRIDGE.sharedDecimals);
}

/** Testnet protocol contracts are explicit deployment inputs, never mainnet address fallbacks. */
export function bridgeContext(b: BridgeBindings, network: BridgeNetwork = getBridgeNetwork()) {
  if (!network.testnet) {
    if (b.profile !== undefined) throw new Error('The bridge deployment belongs to another network profile.');
    return BRIDGE;
  }
  if (b.profile !== network.id || !b.protocol || !b.protocolCodeHashes) throw new Error('Testnet protocol bindings are unavailable.');
  const protocol = Object.fromEntries(TESTNET_PROTOCOL_ROLES.map(k => [k, address(b.protocol![k], k)])) as TestnetProtocol;
  TESTNET_PROTOCOL_ROLES.forEach(k => hash(b.protocolCodeHashes![k]));
  return {...BRIDGE, ...protocol, ethereumChain: network.ethereumChainId, bscChain: network.bscChainId,
    ethereumEid: network.ethereumEid, bscEid: network.bscEid, endpoint: TESTNET_ASSETS.endpoint,
    usdc: TESTNET_ASSETS.usdc, usdt: TESTNET_ASSETS.usdt, sourceDust: 1n};
}

export const STARGATE_ABI = parseAbi([
  "function token() view returns (address)", "function approvalRequired() view returns (bool)",
  "function sharedDecimals() view returns (uint8)",
  "function quoteOFT((uint32 dstEid, bytes32 to, uint256 amountLD, uint256 minAmountLD, bytes extraOptions, bytes composeMsg, bytes oftCmd) p) view returns ((uint256 minAmountLD, uint256 maxAmountLD) limit, (int256 feeAmountLD, string description)[] fees, (uint256 amountSentLD, uint256 amountReceivedLD) receipt)",
  "function quoteSend((uint32 dstEid, bytes32 to, uint256 amountLD, uint256 minAmountLD, bytes extraOptions, bytes composeMsg, bytes oftCmd) p, bool payInLzToken) view returns ((uint256 nativeFee, uint256 lzTokenFee) fee)",
  "function send((uint32 dstEid, bytes32 to, uint256 amountLD, uint256 minAmountLD, bytes extraOptions, bytes composeMsg, bytes oftCmd) p, (uint256 nativeFee, uint256 lzTokenFee) fee, address refundAddress) payable returns ((bytes32 guid, uint64 nonce, (uint256 nativeFee, uint256 lzTokenFee) fee) message, (uint256 amountSentLD, uint256 amountReceivedLD) receipt)",
  "event OFTSent(bytes32 indexed guid, uint32 dstEid, address indexed fromAddress, uint256 amountSentLD, uint256 amountReceivedLD)",
  "event OFTReceived(bytes32 indexed guid, uint32 srcEid, address indexed toAddress, uint256 amountReceivedLD)",
]);
export const BRIDGE_VIEW_ABI = parseAbi([
  "function paused() view returns (bool)", "function endpoint() view returns (address)",
  "function token() view returns (address)", "function decimals() view returns (uint8)",
  "function sharedDecimals() view returns (uint8)", "function peers(uint32 eid) view returns (bytes32)",
  "function inboundCapacity(uint32 eid) view returns (uint256 inFlightSD, uint256 availableSD)",
  "function isBlocked(address account) view returns (bool)",
  "function sourceAllowed(uint32 eid) view returns (bool)",
  "function routes(uint256 id) view returns (address target, bool enabled, uint16 minNavBps)",
  "function assets(address pool) view returns (address token, uint8 decimals, bool enabled, address swapper, uint16 minOutBps)",
  "function isAllowed(address account) view returns (bool)", "function isJurisdictionBlocked(address account) view returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function convertToShares(uint256 assets) view returns (uint256)",
  "function convertToAssets(uint256 shares) view returns (uint256)",
  "function previewDeposit(uint256 assets) view returns (uint256)",
  "function poolKey() view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks))",
  "function poolManager() view returns (address)", "function vault() view returns (address)",
  "function usdc() view returns (address)", "function tokenOut() view returns (address)",
  "function stake() view returns (bool)",
  "function fee() view returns (uint24)",
]);
export const COMPOSER_EVENTS = parseAbi([
  "event Subscribed(bytes32 indexed guid, uint256 usdcIn, uint256 usdfrMinted, uint256 sharesMinted)",
  "event SharesDelivered(bytes32 indexed guid, uint32 dstEid, bytes32 indexed recipient, uint256 usdcIn, uint256 sharesSent, uint256 dustRetained, bytes32 returnGuid, uint256 nativeFee)",
  "event Refunded(bytes32 indexed guid, uint32 srcEid, bytes32 indexed composeFrom, address token, uint256 amountLD, bytes32 refundGuid, bytes reason)",
  "event Frozen(bytes32 indexed guid, uint32 srcEid, bytes32 indexed composeFrom, bytes32 recipient, address token, uint256 amount)",
  "event FrozenResolved(bytes32 indexed guid, address indexed to, address token, uint256 amount)",
]);

export function uint(value: unknown, name: string, bits = 256): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(value)) throw new Error(`Invalid ${name}.`);
  const n = BigInt(value);
  if (n >= 1n << BigInt(bits)) throw new Error(`Invalid ${name}.`);
  return n;
}
export function address(value: unknown, name = "address"): Address {
  if (typeof value !== "string" || !isAddress(value) || value.toLowerCase() === zeroAddress) throw new Error(`Invalid ${name}.`);
  return getAddress(value);
}
export function hash(value: unknown): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value) || /^0x0{64}$/.test(value)) throw new Error("Invalid hash.");
  return value.toLowerCase() as Hex;
}
export function recipientWord(value: Address): Hex { return pad(address(value), {size: 32}); }
export function roundedShares(shares: bigint): bigint {
  if (shares <= 0n) throw new Error("No shares were quoted.");
  return shares / BRIDGE.shareDust * BRIDGE.shareDust;
}
export function minimumShares(shares: bigint, slippageBps: bigint): bigint {
  if (slippageBps < 5n || slippageBps > 300n) throw new Error("Slippage must be between 0.05% and 3%.");
  const numerator = roundedShares(shares) * (10_000n - slippageBps);
  const minimum = (numerator + 10_000n * BRIDGE.shareDust - 1n) / (10_000n * BRIDGE.shareDust) * BRIDGE.shareDust;
  if (minimum === 0n) throw new Error("Amount is below bridge precision.");
  return minimum;
}
export function bscShares(ethereumShares: bigint): bigint {
  if (ethereumShares < 0n || ethereumShares % BRIDGE.shareDust !== 0n) throw new Error("Shares contain unbridgeable dust.");
  return ethereumShares / 10n ** 6n;
}
export function buyPayload(routeId: bigint, recipient: Address, minShares: bigint): Hex {
  if (routeId < 0n || routeId >= 1n << 256n || minShares <= 0n || minShares >= 1n << 256n) throw new Error("Invalid buy bounds.");
  return encodeAbiParameters([{type: "uint256"}, {type: "bytes32"}, {type: "uint256"}], [routeId, recipientWord(recipient), minShares]);
}
export function depositPayload(recipient: Address, minShares: bigint, minUsdcOut: bigint): Hex {
  if (minShares <= 0n || minShares >= 1n << 256n || minUsdcOut < 0n || minUsdcOut >= 1n << 256n) throw new Error("Invalid deposit bounds.");
  return encodeAbiParameters([{type: "bytes32"}, {type: "uint256"}, {type: "uint256"}], [recipientWord(recipient), minShares, minUsdcOut]);
}
export function executorOptions(nativeValue: bigint, composeGas: bigint = BRIDGE.composeGas): Hex {
  if (nativeValue <= 0n || nativeValue >= 1n << 128n) throw new Error("Invalid Ethereum compose funding.");
  if (composeGas <= 0n || composeGas >= 1n << 128n) throw new Error("Invalid Ethereum compose gas.");
  // Type3; executor worker1; receive option1 (17 bytes); compose option3 (35 bytes, index0).
  return encodePacked(["uint16", "uint8", "uint16", "uint8", "uint128", "uint8", "uint16", "uint8", "uint16", "uint128", "uint128"],
    [3, 1, 17, 1, BRIDGE.receiveGas, 1, 35, 3, 0, composeGas, nativeValue]);
}
export function plainSend(dstEid: number, recipient: Address, amountLD: bigint, minAmountLD = 0n): SendParam {
  return {dstEid, to: recipientWord(recipient), amountLD, minAmountLD, extraOptions: "0x", composeMsg: "0x", oftCmd: "0x"};
}
export function sendCalldata(p: SendParam, nativeFee: bigint, refundAddress: Address): Hex {
  if (nativeFee <= 0n) throw new Error("No native fee was quoted.");
  return encodeFunctionData({abi: STARGATE_ABI, functionName: "send", args: [p, {nativeFee, lzTokenFee: 0n}, address(refundAddress)]});
}
export function bindingId(bindings: BridgeBindings): Hex {
  return keccak256(new TextEncoder().encode(JSON.stringify(bindings)));
}

/** No addresses are invented when a bridge has not been commissioned. */
export function parseBindings(value: unknown, network: BridgeNetwork = getBridgeNetwork()): BridgeBindings {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Bridge deployment bindings are unavailable.");
  const v = value as Record<string, unknown>;
  const names = ["adapter", "oft", "buyComposer", "depositComposer", "directRoute", "stakeRoute", "usdtSwapper", "v3Quoter"] as const;
  const addresses = Object.fromEntries(names.map(k => [k, address(v[k], k)])) as Pick<BridgeBindings, typeof names[number]>;
  if (new Set(Object.values(addresses).map(x => x.toLowerCase())).size !== names.length) throw new Error("Bridge deployment addresses overlap.");
  if (!v.codeHashes || typeof v.codeHashes !== "object") throw new Error("Runtime code bindings are missing.");
  const codeHashes = Object.fromEntries(names.map(k => [k, hash((v.codeHashes as Record<string, unknown>)[k])])) as BridgeBindings["codeHashes"];
  const directRouteId = uint(v.directRouteId, "direct route").toString();
  const stakeRouteId = uint(v.stakeRouteId, "stake route").toString();
  if (directRouteId === stakeRouteId) throw new Error("Route identifiers overlap.");
  const ethereumStartBlock = uint(v.ethereumStartBlock, "Ethereum start block", 64).toString();
  const bscStartBlock = uint(v.bscStartBlock, "BSC start block", 64).toString();
  const base = {...addresses, codeHashes, directRouteId, stakeRouteId, ethereumStartBlock, bscStartBlock};
  if (!network.testnet) {
    if (v.profile !== undefined && v.profile !== network.id) throw new Error('The bridge deployment belongs to another network profile.');
    if (addresses.oft.toLowerCase() !== MAINNET_SHARE_BRIDGE.oft.toLowerCase()) throw new Error("The configured BNB Chain OFT is not the live sUSDfr OFT.");
    if (addresses.adapter.toLowerCase() !== MAINNET_SHARE_BRIDGE.adapter.toLowerCase()) throw new Error("The configured share bridge adapter is not the live lockbox.");
    return base;
  }
  if (v.profile !== network.id || !v.protocol || typeof v.protocol !== 'object' || !v.protocolCodeHashes || typeof v.protocolCodeHashes !== 'object') throw new Error('Testnet protocol bindings are unavailable.');
  const protocol = Object.fromEntries(TESTNET_PROTOCOL_ROLES.map(k => [k, address((v.protocol as Record<string, unknown>)[k], k)])) as TestnetProtocol;
  const protocolCodeHashes = Object.fromEntries(TESTNET_PROTOCOL_ROLES.map(k => [k, hash((v.protocolCodeHashes as Record<string, unknown>)[k])])) as Record<TestnetProtocolRole, Hex>;
  const all = [...Object.values(addresses), ...Object.values(protocol)].map(v => v.toLowerCase());
  if (new Set(all).size !== all.length) throw new Error('Testnet deployment addresses overlap.');
  if (Object.values(protocol).some(v => [BRIDGE.usdfr, BRIDGE.vault, BRIDGE.compliance, BRIDGE.poolManager, BRIDGE.v4Quoter].some(old => old.toLowerCase() === v.toLowerCase()))) throw new Error('Testnet protocol bindings reuse a mainnet contract.');
  return {...base, profile: 'sepolia-bsc-testnet', protocol, protocolCodeHashes};
}
