/**
 * Contract ↔ frontend synchronization gate.
 *
 * Run after `forge build`: npm run test:sync
 *
 * This deliberately tests structure, not a mocked copy of contract state:
 *  - every function/event used by the frontend must exactly match the compiled ABI;
 *  - every public write must use the shared simulate/sign/receipt/invalidate flow;
 *  - every displayed on-chain dependency must either poll or refresh on events;
 *  - the app, transparency, yield, and points surfaces must keep their complete
 *    dependency sets wired.
 */
import {existsSync, readFileSync, readdirSync} from "node:fs";
import {
  ATTESTATION_ORACLE_ABI,
  BRIDGE_ABI,
  BRIDGE_HISTORY_ABI,
  COMPLIANCE_ABI,
  CONTROLLER_ABI,
  CURATOR_ABI,
  DEFAULT_HISTORY_ABI,
  ERC20_ABI,
  IMPAIRMENT_SOURCE_ABI,
  ORACLE_WIRING_ABI,
  OWNER_STATUS_ABI,
  POINTS_ABI,
  POINTS_HISTORY_ABI,
  QUEUE_ABI,
  REGISTRY_ABI,
  RESERVES_ABI,
  SGROVE_ABI,
  TEST_STABLE_ABI,
  VAULT_ABI,
  VAULT_HISTORY_ABI,
  VAULT_POINTS_ABI,
  WATERFALL_ABI,
  WATERFALL_HISTORY_ABI,
  YN_POINTS_ABI,
} from "./src/lib/abi.ts";

type AbiParameter = {
  type: string;
  components?: readonly AbiParameter[];
  indexed?: boolean;
};
type AbiItem = {
  type: string;
  name?: string;
  stateMutability?: string;
  anonymous?: boolean;
  inputs?: readonly AbiParameter[];
  outputs?: readonly AbiParameter[];
};

/**
 * Every check in this file compares the frontend against the compiled contract artifacts
 * in ../contracts/out and the deployment manifest beside them. The curated public
 * repository ships frontend/ without the contract tier, so there is nothing to compare
 * against and the gate is not applicable rather than failing.
 *
 * Exit cleanly and say so plainly. Reporting this as a pass would assert a comparison that
 * never happened, the precise failure this gate exists to prevent.
 */
if (!existsSync(new URL("../contracts/out/", import.meta.url))) {
  console.log(
    "SKIP contract↔frontend synchronization: ../contracts/out is not present in this\n" +
      "     checkout. In a full checkout run `cd contracts && forge build` first; this gate\n" +
      "     is inapplicable to the frontend-only public repository.",
  );
  process.exit(0);
}

let failures = 0;
let checks = 0;

function check(name: string, condition: boolean, detail?: string) {
  checks++;
  if (condition) {
    console.log(`ok   ${name}`);
    return;
  }
  failures++;
  console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
}

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

function canonicalType(parameter: AbiParameter): string {
  if (!parameter.type.startsWith("tuple")) return parameter.type;
  const suffix = parameter.type.slice("tuple".length);
  return `(${(parameter.components ?? []).map(canonicalType).join(",")})${suffix}`;
}

function selector(item: AbiItem): string {
  return `${item.name ?? ""}(${(item.inputs ?? []).map(canonicalType).join(",")})`;
}

function outputs(item: AbiItem): string {
  return (item.outputs ?? []).map(canonicalType).join(",");
}

function artifactAbi(solidityFile: string, contractName: string): AbiItem[] {
  const raw = source(`../contracts/out/${solidityFile}.sol/${contractName}.json`);
  return JSON.parse(raw).abi as AbiItem[];
}

function checkAbi(label: string, frontendAbi: readonly AbiItem[], compiledAbi: AbiItem[]) {
  for (const item of frontendAbi) {
    if (item.type !== "function" && item.type !== "event") continue;
    const signature = selector(item);
    const compiled = compiledAbi.find(
      (candidate) => candidate.type === item.type && selector(candidate) === signature,
    );
    check(`${label}: ${item.type} ${signature} exists`, compiled !== undefined);
    if (!compiled) continue;
    if (item.type === "function") {
      check(
        `${label}: ${signature} output schema`,
        outputs(item) === outputs(compiled),
        `${outputs(item)} != ${outputs(compiled)}`,
      );
      check(
        `${label}: ${signature} mutability`,
        item.stateMutability === compiled.stateMutability,
        `${item.stateMutability} != ${compiled.stateMutability}`,
      );
    } else {
      const frontendIndexed = (item.inputs ?? []).map((input) => Boolean(input.indexed)).join(",");
      const compiledIndexed = (compiled.inputs ?? [])
        .map((input) => Boolean(input.indexed))
        .join(",");
      check(
        `${label}: ${signature} indexed fields`,
        frontendIndexed === compiledIndexed,
        `${frontendIndexed} != ${compiledIndexed}`,
      );
    }
  }
}

const usdfr = artifactAbi("USDfr", "USDfr");
const vault = artifactAbi("sUSDfr", "SUSDfr");
checkAbi("ERC20/USDfr", ERC20_ABI, usdfr);
checkAbi("ERC20/sUSDfr", ERC20_ABI, vault);
checkAbi("TestStable", TEST_STABLE_ABI, artifactAbi("MockERC20", "MockERC20"));
checkAbi(
  "MintRedeemController",
  CONTROLLER_ABI,
  artifactAbi("MintRedeemController", "MintRedeemController"),
);
checkAbi("sUSDfr", VAULT_ABI, vault);
checkAbi("sUSDfr history", VAULT_HISTORY_ABI, vault);
checkAbi(
  "AssessedImpairmentSource",
  IMPAIRMENT_SOURCE_ABI,
  artifactAbi("AssessedImpairmentSource", "AssessedImpairmentSource"),
);
checkAbi("RedemptionQueue", QUEUE_ABI, artifactAbi("RedemptionQueue", "RedemptionQueue"));
checkAbi(
  "ComplianceRegistry",
  COMPLIANCE_ABI,
  artifactAbi("ComplianceRegistry", "ComplianceRegistry"),
);
checkAbi("ReserveManager", RESERVES_ABI, artifactAbi("ReserveManager", "ReserveManager"));
checkAbi("ClaimBridge", BRIDGE_ABI, artifactAbi("ClaimBridge", "ClaimBridge"));
checkAbi("ClaimBridge history", BRIDGE_HISTORY_ABI, artifactAbi("ClaimBridge", "ClaimBridge"));
checkAbi("WaterfallEngine", WATERFALL_ABI, artifactAbi("WaterfallEngine", "WaterfallEngine"));
checkAbi(
  "WaterfallEngine history",
  WATERFALL_HISTORY_ABI,
  artifactAbi("WaterfallEngine", "WaterfallEngine"),
);
checkAbi(
  "DefaultManager history",
  DEFAULT_HISTORY_ABI,
  artifactAbi("DefaultManager", "DefaultManager"),
);
checkAbi(
  "AttestationOracle",
  ATTESTATION_ORACLE_ABI,
  artifactAbi("AttestationOracle", "AttestationOracle"),
);
checkAbi("CuratorModule", CURATOR_ABI, artifactAbi("CuratorModule", "CuratorModule"));
checkAbi("PointsModule", POINTS_ABI, artifactAbi("PointsModule", "PointsModule"));
checkAbi("PointsModule history", POINTS_HISTORY_ABI, artifactAbi("PointsModule", "PointsModule"));
checkAbi("sUSDfr points hook", VAULT_POINTS_ABI, artifactAbi("sUSDfr", "SUSDfr"));
checkAbi("ComplianceRegistry owner status", OWNER_STATUS_ABI, artifactAbi("ComplianceRegistry", "ComplianceRegistry"));
checkAbi("SUSDfrExitValueOracle wiring", ORACLE_WIRING_ABI, artifactAbi("SUSDfrExitValueOracle", "SUSDfrExitValueOracle"));
checkAbi("SGrove", SGROVE_ABI, artifactAbi("SGrove", "SGrove"));
checkAbi(
  "CollateralRegistry",
  REGISTRY_ABI,
  artifactAbi("CollateralRegistry", "CollateralRegistry"),
);
const ynVaultArtifact = artifactAbi("YieldNetworkVault", "YieldNetworkVault");
checkAbi(
  "YieldNetworkVault points mirror",
  YN_POINTS_ABI,
  ynVaultArtifact,
);
{
  const ynCompiledSigs = new Set(
    ynVaultArtifact
      .filter((item) => item.type === "function" || item.type === "event" || item.type === "error")
      .map((item) => `${item.type}:${selector(item)}`),
  );
  check(
    "YieldNetworkVault v5.0: previewUserFloor(address) exists in compiled ABI",
    ynCompiledSigs.has("function:previewUserFloor(address)"),
  );
  for (const removed of [
    "function:previewUserFixedTerm(address)",
    "function:TREASURY_ROLE()",
    "function:claimSurplusShares(address,uint256)",
    "function:claimableSurplusShares()",
    "function:totalSurplusSharesRetained()",
    "event:SurplusSharesRetained(address,uint256,uint256,uint256)",
    "event:SurplusSharesClaimed(address,uint256)",
    "error:YN_InsufficientSurplusShares(uint256,uint256)",
    "error:YN_VaultNotProtocolExempt()",
  ]) {
    check(`YieldNetworkVault v5.0: removed ${removed} absent from compiled ABI`, !ynCompiledSigs.has(removed));
  }
  const ynLib = source("./src/lib/yieldNetworkVault.ts");
  const ynSurface = source("./src/components/app/YieldNetworkVaultSurface.tsx");
  check(
    "YieldNetworkVault v5.0: frontend lib & surface wired to previewUserFloor (no v4 fixed-term/surplus ABI)",
    ynLib.includes('"previewUserFloor(address)"') &&
      !ynLib.includes("previewUserFixedTerm") &&
      !ynLib.includes("YN_InsufficientSurplusShares") &&
      ynSurface.includes("useWriteFlow") &&
      ynSurface.includes('"previewUserFloor"') &&
      !ynSurface.includes("previewUserFixedTerm") &&
      !ynSurface.includes("pendingSurplusShares"),
  );
}

const writeFlow = source("./src/components/app/useWriteFlow.ts");
const contractConfig = source("./src/config/contracts.ts");
const vaultFeeAbiConfig = source("./src/config/vaultFeeAbi.ts");
const stakeCard = source("./src/components/app/StakeCard.tsx");
const transparencyDashboard = source("./src/components/app/TransparencyDashboard.tsx");
const yieldPositionPanel = source("./src/components/app/YieldPositionPanel.tsx");
const sepoliaManifest = JSON.parse(
  source("../contracts/deployments/11155111.json"),
) as Record<string, string | number>;
const sepoliaAddressBindings = [
  ["USDfr", "usdfr"],
  ["sUSDfr", "vault"],
  ["ComplianceRegistry", "compliance"],
  ["USDC", "stable"],
  ["MintRedeemController", "controller"],
  ["ReserveManager", "reserves"],
  ["RedemptionQueue", "queue"],
  ["ClaimBridge", "bridge"],
  ["CollateralRegistry", "registry"],
  ["CuratorModule", "curator"],
  ["WaterfallEngine", "waterfall"],
  ["DefaultManager", "defaultManager"],
  ["AssessedImpairmentSource", "assessedImpairmentSource"],
  ["AttestationOracle", "oracle"],
  ["PointsModule", "points"],
  ["GROVE", "grove"],
  ["sGROVE", "sGrove"],
  ["GroveVotesAggregator", "votesAggregator"],
  ["Governor", "governor"],
  ["Timelock", "timelock"],
] as const;
for (const [frontendName, manifestKey] of sepoliaAddressBindings) {
  check(
    `Sepolia config: ${frontendName} matches canonical manifest`,
    contractConfig.includes(`${frontendName}: "${sepoliaManifest[manifestKey]}"`),
  );
}
const defaultDeploymentBlock = /deploymentBlock \?\? ([0-9_]+)/.exec(contractConfig)?.[1];
check(
  "Sepolia config: deployment block matches canonical manifest",
  Number(defaultDeploymentBlock?.replaceAll("_", "")) ===
    Number(sepoliaManifest.deployedAtBlock),
);
check(
  "Sepolia config: current vault fee ABI is the default",
  vaultFeeAbiConfig.includes('configuredVersion ?? "1"'),
);
const simulateAt = writeFlow.indexOf("simulateContract");
const submitAt = writeFlow.indexOf("await writeContractAsync");
const receiptAt = writeFlow.indexOf("waitForTransactionReceipt");
const invalidateAt = writeFlow.indexOf("await queryClient.invalidateQueries()");
const successAt = writeFlow.indexOf('setCurrentStatus({phase: "success"');
check(
  "write flow ordering: simulate → submit → receipt → invalidate → success",
  simulateAt >= 0 &&
    simulateAt < submitAt &&
    submitAt < receiptAt &&
    receiptAt < invalidateAt &&
    invalidateAt < successAt,
);
check(
  "write flow refreshes after uncertain receipt timeout",
  writeFlow.includes("void queryClient.invalidateQueries()"),
);
check(
  "write flow binds submission to configured chain",
  writeFlow.includes("chainId: EXPECTED_CHAIN.id"),
);
check(
  "write flow reports the mined replacement hash and rejects cancel/different-call replacement",
  writeFlow.includes("onReplaced: (info) =>") &&
    writeFlow.includes("hash: minedHash") &&
    writeFlow.includes('finalReplacementReason === "cancelled"') &&
    writeFlow.includes('finalReplacementReason === "replaced"'),
);
check(
  "write flow suppresses stale results after an account or chain switch",
  writeFlow.includes("flowGeneration.current") &&
    writeFlow.includes("const conn = getConnection(config);") &&
    writeFlow.includes("conn.address?.toLowerCase() !== owner.toLowerCase()") &&
    writeFlow.includes("conn.chainId === undefined || conn.chainId !== startChainId") &&
    writeFlow.includes("if (!isCurrentFlow()) return;"),
);
check(
  "vault fee selectors are version-gated and explicit addresses require explicit versions",
  contractConfig.includes("NEXT_PUBLIC_SUSDFR_FEE_ABI_VERSION") &&
    contractConfig.includes("SUPPORTS_VAULT_FEE_ACCOUNTING") &&
    vaultFeeAbiConfig.includes("required whenever NEXT_PUBLIC_SUSDFR_ADDRESS is set") &&
    vaultFeeAbiConfig.includes("known legacy sUSDfr address"),
);
for (const [label, body] of [
  ["StakeCard", stakeCard],
  ["TransparencyDashboard", transparencyDashboard],
  ["YieldPositionPanel", yieldPositionPanel],
] as const) {
  check(
    `${label}: ADR-0031 reads are disabled for the legacy deployment`,
    body.includes("SUPPORTS_VAULT_FEE_ACCOUNTING") &&
      body.includes("enabled: SUPPORTS_VAULT_FEE_ACCOUNTING"),
  );
}

const publicWriteSurfaces: Array<[string, string, string[]]> = [
  [
    "MintCard",
    "./src/components/app/MintCard.tsx",
    ['functionName: "approve"', 'functionName: "mint"'],
  ],
  [
    "StakeCard",
    "./src/components/app/StakeCard.tsx",
    ['functionName: "approve"', 'functionName: "deposit"'],
  ],
  // The Buy tab: the one-time Permit2 approval and the router's execute, both built in
  // lib/uniswapV4Swap.ts (checked below), go through the shared flow; the execute carries the
  // route's own revert decoder.
  [
    "BuyUsdfrPanel",
    "./src/components/app/BuyUsdfrPanel.tsx",
    ["flow.run(permit2ApprovalRequest())", "...buyRequest(args)", "decodeError: (error) => decodeSwapError(error, signedPermit !== null)"],
  ],
  [
    "RedeemCard",
    "./src/components/app/RedeemCard.tsx",
    [
      'functionName: "redeem"',
      'functionName: "approve"',
      'functionName: "requestRedeem"',
      'functionName: "claim"',
    ],
  ],
];
for (const [label, path, functions] of publicWriteSurfaces) {
  const body = source(path);
  check(`${label}: centralized write flow`, body.includes("useWriteFlow"));
  for (const functionName of functions) {
    check(`${label}: ${functionName}`, body.includes(functionName));
  }
}
// The Buy tab's two writes are built here rather than in the panel.
const buyRoute = source("./src/lib/uniswapV4Swap.ts");
for (const builds of ['functionName: "approve" as const', 'functionName: "execute" as const']) {
  check(`uniswapV4Swap: builds ${builds}`, buyRoute.includes(builds));
}
check(
  "uniswapV4Swap: the one-time Permit2 approval is the maximum",
  buyRoute.includes("export const PERMIT2_APPROVAL_AMOUNT = maxUint256;") &&
    buyRoute.includes("args: [PERMIT2, PERMIT2_APPROVAL_AMOUNT] as const"),
);

const componentFiles = [
  "./src/components/app/AppSurface.tsx",
  "./src/components/app/GetUsdfrCard.tsx",
  "./src/components/app/BuyUsdfrPanel.tsx",
  "./src/components/app/MintCard.tsx",
  "./src/components/app/StakeCard.tsx",
  "./src/components/app/RedeemCard.tsx",
  "./src/components/app/PointsDashboard.tsx",
  "./src/components/app/TransparencyDashboard.tsx",
  "./src/components/app/YieldPositionPanel.tsx",
  "./src/components/app/useBookFacilities.ts",
  "./src/components/app/useBookEconomics.ts",
  "./src/components/app/useCollateralValue.ts",
];
for (const path of componentFiles) {
  const body = source(path);
  if (path.endsWith("useWriteFlow.ts")) continue;
  check(
    `${path}: no direct wallet submission bypass`,
    !body.includes("writeContractAsync") && !body.includes("simulateContract"),
  );
}

const readSurfaces: Array<[string, string, string[], string]> = [
  [
    "app KYC",
    "./src/components/app/AppSurface.tsx",
    ["isAllowed"],
    "const POLL = ACCOUNT_POLL;",
  ],
  [
    "mint state",
    "./src/components/app/MintCard.tsx",
    ["balanceOf", "allowance"],
    "const POLL = ACCOUNT_POLL;",
  ],
  [
    "buy state",
    "./src/components/app/BuyUsdfrPanel.tsx",
    ["balanceOf", "allowance", "getSlot0", "canTransfer"],
    "const POLL = ACCOUNT_POLL;",
  ],
  [
    "buy quote",
    "./src/components/app/BuyUsdfrPanel.tsx",
    [],
    "refetchInterval: QUOTE_REFRESH_MS",
  ],
  [
    "stake state",
    "./src/components/app/StakeCard.tsx",
    [
      "balanceOf",
      "allowance",
      "currentExchangeRate",
      "previewDeposit",
      "previewRedeem",
      "impairmentSource",
      "pendingSeniorImpairment",
      "performanceFeeBps",
      "highWaterMark",
      "feeExchangeRate",
      "maxPerformanceFeeBps",
      "managementFeeBps",
      "maxManagementFeeBps",
    ],
    "const POLL = ACCOUNT_POLL;",
  ],
  [
    "redeem and queue state",
    "./src/components/app/RedeemCard.tsx",
    [
      "balanceOf",
      "allowance",
      "epochEndsAt",
      "isSettling",
      "totalRequests",
      "redeemCooldown",
      "previewRedeem",
      "convertToAssets",
      "request",
    ],
    "<RestartingEventWatcher",
  ],
  [
    "transparency headline",
    "./src/components/app/TransparencyDashboard.tsx",
    [
      "totalSupply",
      "totalBackingValue",
      "idleReserve",
      "deployedPrincipal",
      "totalAssets",
      "currentExchangeRate",
      "totalBookExposure",
      "totalOriginated",
      "coverageCapacity",
      "coverageReserve",
      "currentEpoch",
      "epochEndsAt",
      "totalQueuedShares",
      "availableLiquidity",
      "totalRequests",
      "head",
      "eligibleToSettleAt",
      "protocolFeeBps",
      "originationFeeBps",
      "feeRecipient",
      "poolBalance",
      "performanceFeeBps",
      "maxPerformanceFeeBps",
      "managementFeeBps",
      "maxManagementFeeBps",
      "managementFeeYear",
      "highWaterMark",
      "feeExchangeRate",
      "lastFeeAccrual",
    ],
    "const POLL = PROTOCOL_POLL;",
  ],
  [
    "book facilities",
    "./src/components/app/useBookFacilities.ts",
    ["totalOriginated", "facility", "deployedTo", "accruedDebt", "latestValuation"],
    "const POLL = PROTOCOL_POLL;",
  ],
  [
    "book economics",
    "./src/components/app/useBookEconomics.ts",
    ["protocolFeeBps"],
    "useBookFacilities",
  ],
  [
    "collateral valuation",
    "./src/components/app/useCollateralValue.ts",
    ["classParams"],
    "useBookFacilities",
  ],
  [
    "yield position",
    "./src/components/app/YieldPositionPanel.tsx",
    [
      "totalAssets",
      "totalSupply",
      "unvestedYield",
      "balanceOf",
      "previewRedeem",
      "performanceFeeBps",
      "maxPerformanceFeeBps",
      "managementFeeBps",
      "maxManagementFeeBps",
    ],
    "const POLL = ACCOUNT_POLL;",
  ],
  [
    "points",
    "./src/components/app/PointsDashboard.tsx",
    [
      "pointsOfWallet",
      "pointsBreakdown",
      "trackedBalances",
      "ratePerUnitDay",
      "usdfrMultiplierBps",
      "curatorMultiplierBps",
      "rateEpochCount",
      "curatorTracked",
      "curatorPointsInClass",
      "curatorFreezeStatus",
    ],
    "const POLL = ACCOUNT_POLL;",
  ],
];

for (const [label, path, dependencies, refreshEvidence] of readSurfaces) {
  const body = source(path);
  for (const dependency of dependencies) {
    check(`${label}: reads ${dependency}`, body.includes(`"${dependency}"`));
  }
  check(`${label}: external-state refresh policy`, body.includes(refreshEvidence));
}

const transparency = source("./src/components/app/TransparencyDashboard.tsx");
const transparencyHistory = source("./src/lib/transparencyHistory.server.ts");
for (const historyEvent of [
  "Originated",
  "Funded",
  "OriginationFeeCharged",
  "Distributed",
  "PerformanceFeeAccrued",
  "ManagementFeeAccrued",
  "LossRealized",
]) {
  check(
    `transparency history: ${historyEvent}`,
    transparencyHistory.includes(`eventName: "${historyEvent}"`) ||
      transparencyHistory.includes(`log.eventName === "${historyEvent}"`),
  );
}
check(
  "transparency history is block-triggered",
  transparency.includes("blockNumber") &&
    transparency.includes("useEffect") &&
    transparency.includes('fetch("/api/transparency/history"'),
);

// The polling policy (lib/polling.ts): every open tab reads through the site's one public RPC key, whose provider
// budget the protocol's own services share. Its values are pinned here, and no component may set its own numeric
// refetchInterval except the Morpho market, whose snapshot must be under 30 s old to act on.
const polling = source("./src/lib/polling.ts");
for (const [name, value] of [
  ["export const READ_STALE_MS = 60_000;", "stale time"],
  ["export const ACCOUNT_POLL = {refetchInterval: 120_000} as const;", "account reads"],
  ["export const QUEUE_POLL = {refetchInterval: 120_000} as const;", "queue reads"],
  ["export const PROTOCOL_POLL = {refetchInterval: 300_000} as const;", "protocol-wide reads"],
  ["export const POINTS_API_POLL = {refetchInterval: 300_000} as const;", "points API"],
  ["export const EVENT_WATCH_POLL_MS = 60_000;", "event watcher"],
  ["export const RPC_ALIGNMENT_POLL_MS = 60_000;", "RPC alignment"],
  ["export const MARKET_POLL_CONNECTED = {refetchInterval: 30_000} as const;", "Ethereum Morpho market (connected)"],
  ["export const MARKET_POLL_IDLE = {refetchInterval: 60_000} as const;", "Ethereum Morpho market (idle)"],
  ["export const BSC_MARKET_POLL = {refetchInterval: 30_000} as const;", "BNB Chain market (server read proxy)"],
  ["export const BSC_MARKET_POLL_IDLE = {refetchInterval: 60_000} as const;", "BNB Chain market (idle)"],
  ["export const BSC_REDEEM_STATUS_POLL = {refetchInterval: 60_000} as const;", "BNB Chain redemption status (server route)"],
] as const) {
  check(`polling policy: ${value}`, polling.includes(name));
}
check("polling policy: the query client's stale time", source("./src/components/app/Providers.tsx").includes("staleTime: READ_STALE_MS,"));
check("polling policy: the queue event watcher's interval", source("./src/components/app/RedeemCard.tsx").includes("pollingInterval={EVENT_WATCH_POLL_MS}"));
check("polling policy: the queue reads", source("./src/components/app/RedeemCard.tsx").includes("...QUEUE_POLL"));
check("polling policy: the wallet RPC alignment check", source("./src/components/app/AppSurface.tsx").includes("}, RPC_ALIGNMENT_POLL_MS);"));
check("polling policy: the buy quote keeps its own block-length freshness", source("./src/components/app/BuyUsdfrPanel.tsx").includes("refetchInterval: QUOTE_REFRESH_MS,\n    // Its own freshness, not the site-wide default (lib/polling.ts): a quote is never served from cache past a block.\n    staleTime: QUOTE_REFRESH_MS,"));
check("polling policy: the hero stats", source("./src/components/site/HeroLiveStats.tsx").includes("query: PROTOCOL_POLL,"));
for (const path of ["./src/components/app/PointsDashboard.tsx", "./src/components/app/PendlePointsCard.tsx"]) {
  check(`polling policy: ${path} points API`, source(path).includes("...POINTS_API_POLL,"));
}
{
  const fastPollAllowed = new Set(["./src/components/app/MorphoMarketSurface.tsx"]);
  const pending = ["./src/components", "./src/app"];
  const offenders: string[] = [];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) pending.push(path);
      else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && !fastPollAllowed.has(path)
        && /refetchInterval:\s*\d|pollingInterval:\s*\d/.test(readFileSync(path, "utf8"))) {
        offenders.push(path);
      }
    }
  }
  check("polling policy: no component sets its own numeric polling interval", offenders.length === 0, offenders.join(", "));
}

if (failures > 0) {
  console.error(`\n${failures}/${checks} contract↔frontend synchronization checks failed.`);
  process.exit(1);
}
console.log(`\n${checks}/${checks} contract↔frontend synchronization checks passed.`);
