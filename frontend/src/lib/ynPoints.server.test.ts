import {beforeEach, describe, expect, it} from "vitest";
import {
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  keccak256,
  pad,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import {POINTS_HISTORY_ABI} from "@/lib/abi";
import {EXPECTED_CHAIN} from "@/lib/chain";
import {STAGE2_POINTS_MODULE_IMPLEMENTATION} from "@/lib/morphoPoints.server";
import {SHARE_UNIT, WAD} from "@/lib/ynPoints";
import {
  LOG_RESULT_LIMIT,
  RATE_EPOCH_TOPIC,
  YN_POINTS_ABI,
  YN_POINTS_TOPICS,
  YnPointsIntegrityError,
  YnPointsNotReadyError,
  loadYnVaultLeaderboard,
  loadYnVaultPoints,
  resetYnPointsCache,
  ynPointsConfig,
  type RawLog,
  type YnHistorySnapshot,
  type YnHistorySnapshotStore,
  type YnPointsDeps,
} from "@/lib/ynPoints.server";

const YN_VAULT = getAddress("0xfA44Cfc6A92794855c8212E3C4f173cA7d39B6d7");
const ALICE = getAddress("0x1111111111111111111111111111111111111111");
const BOB = getAddress("0x2222222222222222222222222222222222222222");
const BLOCKED = getAddress("0x3333333333333333333333333333333333333333");
const EXEMPT = getAddress("0x4444444444444444444444444444444444444444");

const CONTRACTS_FIXTURE = {
  usdc: getAddress("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"),
  usdfr: getAddress("0xcC07e7c4E5E35AFFD47b351E420A22C667D7f83d"),
  susdfr: getAddress("0xAF559d1D59B33ca4b950AB2091372Af8a773E234"),
  controller: getAddress("0x50aC018eb6400F247ffe0fa7F1D4e0e900CdB47C"),
  queue: getAddress("0xa3a91Cf083B76bCc1a963C81A2977c8F7350d1f8"),
  points: getAddress("0xEf80F6b70Fd91f162C2f1BE533fc1d270Cdea9fA"),
  compliance: getAddress("0x1f9491817a039A0Cc9781994F7B9E507ebAee062"),
  reserves: getAddress("0x8317736611B542DDb4A820fE344b621A904BdD48"),
};

const DEPLOY_BLOCK = 26_000_000n;
const YN_FROM_BLOCK = 26_600_000n;
const BASE_TIME = 1_790_000_000n;
const timeOf = (block: bigint) => BASE_TIME + (block - DEPLOY_BLOCK) * 12n;
const hashOf = (block: bigint) => pad(`0x${block.toString(16)}`, {size: 32});
const hex = (n: bigint) => `0x${n.toString(16)}` as Hex;

function epochLog(block: bigint, index: bigint, ratePerUnitDay: bigint): RawLog {
  const topics = encodeEventTopics({
    abi: POINTS_HISTORY_ABI,
    eventName: "RateEpochAppended",
    args: {index},
  }) as Hex[];
  const data = encodeAbiParameters(
    [{type: "uint256"}, {type: "uint32"}, {type: "uint32"}],
    [ratePerUnitDay, 30_000, 50_000],
  );
  return {
    address: CONTRACTS_FIXTURE.points,
    topics,
    data,
    blockNumber: hex(block),
    blockHash: hashOf(block),
    logIndex: "0x0",
    transactionHash: hashOf(block + 1n),
  };
}

function depositLog(block: bigint, logIndex: number, depositor: Address, sharesOut: bigint): RawLog {
  const topics = encodeEventTopics({
    abi: YN_POINTS_ABI,
    eventName: "Deposited",
    args: {depositor},
  }) as Hex[];
  const data = encodeAbiParameters(
    [{type: "uint256"}, {type: "uint256"}, {type: "uint256"}],
    [1_000_000_000n, 1_000n * WAD, sharesOut],
  );
  return {
    address: YN_VAULT,
    topics,
    data,
    blockNumber: hex(block),
    blockHash: hashOf(block),
    logIndex: hex(BigInt(logIndex)),
    transactionHash: hashOf(block + 2n),
  };
}

function withdrawLog(block: bigint, logIndex: number, owner: Address, shares: bigint, requestId = 1n): RawLog {
  const topics = encodeEventTopics({
    abi: YN_POINTS_ABI,
    eventName: "WithdrawalRequested",
    args: {owner, queueRequestId: requestId},
  }) as Hex[];
  const data = encodeAbiParameters([{type: "uint256"}], [shares]);
  return {
    address: YN_VAULT,
    topics,
    data,
    blockNumber: hex(block),
    blockHash: hashOf(block),
    logIndex: hex(BigInt(logIndex)),
    transactionHash: hashOf(block + 3n),
  };
}

function dustWithdrawLog(block: bigint, logIndex: number, owner: Address, sharesOut: bigint): RawLog {
  const topics = encodeEventTopics({
    abi: YN_POINTS_ABI,
    eventName: "DustWithdrawnAsSUSDfr",
    args: {owner},
  }) as Hex[];
  const data = encodeAbiParameters([{type: "uint256"}], [sharesOut]);
  return {
    address: YN_VAULT,
    topics,
    data,
    blockNumber: hex(block),
    blockHash: hashOf(block),
    logIndex: hex(BigInt(logIndex)),
    transactionHash: hashOf(block + 5n),
  };
}

type MockChain = {
  finalized: bigint;
  epochLogs: RawLog[];
  vaultLogs: RawLog[];
  balancesByBlock: (block: bigint) => Map<string, bigint>;
  totalActiveOverride?: bigint;
  vaultExempt?: boolean;
  vaultTracked?: readonly [bigint, bigint];
  vaultPoints?: bigint;
  pointsImpl?: Address;
  exemptWallets?: Set<string>;
  blockedWallets?: Set<string>;
  vaultDeployedAt?: bigint;
  blockNumberOverride?: (requested: bigint) => bigint;
  onGetCode?: (address: Address, block: bigint) => void;
  overrideGetLogs?: (address: Address, from: bigint, to: bigint) => RawLog[] | Error;
  receiptLogsByBlock?: Map<bigint, RawLog[]>;
};

function makeDeps(chain: MockChain, overrides: Partial<YnPointsDeps> = {}): YnPointsDeps {
  const deployedAt = chain.vaultDeployedAt ?? YN_FROM_BLOCK;
  const readContract = async (req: {
    address: Address;
    functionName: string;
    args?: readonly unknown[];
    blockNumber?: bigint;
  }) => {
    const block = req.blockNumber ?? chain.finalized;
    const addr = req.address.toLowerCase();
    if (addr === YN_VAULT.toLowerCase()) {
      if (block < deployedAt) {
        throw new Error(`ContractFunctionZeroDataError: no YieldNetworkVault bytecode at block ${block}`);
      }
      switch (req.functionName) {
        case "usdc":
          return CONTRACTS_FIXTURE.usdc;
        case "usdfr":
          return CONTRACTS_FIXTURE.usdfr;
        case "susdfr":
          return CONTRACTS_FIXTURE.susdfr;
        case "controller":
          return CONTRACTS_FIXTURE.controller;
        case "queue":
          return CONTRACTS_FIXTURE.queue;
        case "compliance":
          return CONTRACTS_FIXTURE.compliance;
        case "reserves":
          return CONTRACTS_FIXTURE.reserves;
        case "totalActiveShares": {
          if (chain.totalActiveOverride !== undefined) return chain.totalActiveOverride;
          let sum = 0n;
          for (const v of chain.balancesByBlock(block).values()) sum += v;
          return sum;
        }
        case "users": {
          const who = String(req.args?.[0] ?? "").toLowerCase();
          const bal = chain.balancesByBlock(block).get(who) ?? 0n;
          return [bal, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, false] as const;
        }
      }
    }
    if (addr === CONTRACTS_FIXTURE.susdfr.toLowerCase() && req.functionName === "pointsModule") {
      return CONTRACTS_FIXTURE.points;
    }
    if (addr === CONTRACTS_FIXTURE.compliance.toLowerCase()) {
      const who = String(req.args?.[0] ?? "").toLowerCase();
      if (req.functionName === "isProtocolExempt") {
        if (who === YN_VAULT.toLowerCase()) return chain.vaultExempt ?? true;
        return chain.exemptWallets?.has(who) ?? false;
      }
      if (req.functionName === "isJurisdictionBlocked") {
        return chain.blockedWallets?.has(who) ?? false;
      }
    }
    if (addr === CONTRACTS_FIXTURE.points.toLowerCase()) {
      if (req.functionName === "trackedBalances") {
        const who = String(req.args?.[0] ?? "").toLowerCase();
        if (who === YN_VAULT.toLowerCase()) return chain.vaultTracked ?? ([0n, 0n] as const);
        return [0n, 0n] as const;
      }
      if (req.functionName === "pointsOfWallet") {
        const who = String(req.args?.[0] ?? "").toLowerCase();
        if (who === YN_VAULT.toLowerCase()) return chain.vaultPoints ?? 0n;
        return 0n;
      }
      if (req.functionName === "rateEpochCount") {
        return BigInt(chain.epochLogs.filter((l) => BigInt(l.blockNumber) <= block).length);
      }
    }
    throw new Error(`unexpected readContract ${req.address}.${req.functionName}`);
  };

  const client = {
    getChainId: async () => EXPECTED_CHAIN.id,
    getBlock: async ({blockTag, blockNumber}: {blockTag?: string; blockNumber?: bigint}) => {
      const requested = blockTag === "finalized" ? chain.finalized : (blockNumber ?? chain.finalized);
      const reported = blockTag === "finalized" ? requested : (chain.blockNumberOverride?.(requested) ?? requested);
      return {number: reported, hash: hashOf(requested), timestamp: timeOf(requested)};
    },
    getCode: async ({address, blockNumber}: {address: Address; blockNumber?: bigint}) => {
      const b = blockNumber ?? chain.finalized;
      chain.onGetCode?.(address, b);
      if (address.toLowerCase() === YN_VAULT.toLowerCase()) {
        return b >= deployedAt ? ("0x6080604052" as Hex) : ("0x" as Hex);
      }
      return "0x6080" as Hex;
    },
    getStorageAt: async () => pad(chain.pointsImpl ?? STAGE2_POINTS_MODULE_IMPLEMENTATION, {size: 32}),
    readContract,
    multicall: async ({contracts, blockNumber}: {contracts: Array<{address: Address; functionName: string; args?: readonly unknown[]}>; blockNumber?: bigint}) =>
      Promise.all(contracts.map((c) => readContract({...c, blockNumber}))),
    request: async ({method, params}: {method: string; params: unknown[]}) => {
      if (method === "eth_getLogs") {
        const filter = params[0] as {address: Address; topics: unknown[]; fromBlock: Hex; toBlock: Hex};
        const from = BigInt(filter.fromBlock);
        const to = BigInt(filter.toBlock);
        if (chain.overrideGetLogs) {
          const override = chain.overrideGetLogs(filter.address, from, to);
          if (override instanceof Error) throw override;
          return override;
        }
        const pool =
          filter.address.toLowerCase() === CONTRACTS_FIXTURE.points.toLowerCase() ? chain.epochLogs : chain.vaultLogs;
        return pool.filter((l) => {
          const bn = BigInt(l.blockNumber);
          return bn >= from && bn <= to;
        });
      }
      if (method === "eth_getBlockReceipts") {
        const bn = BigInt(params[0] as Hex);
        const logs = chain.receiptLogsByBlock?.get(bn) ?? [];
        return [{logs}];
      }
      throw new Error(`unexpected request ${method}`);
    },
  } as unknown as PublicClient;

  return {
    client,
    config: {vault: YN_VAULT, fromBlock: YN_FROM_BLOCK, hasExplicitFromBlock: true},
    contracts: CONTRACTS_FIXTURE,
    protocolDeploymentBlock: DEPLOY_BLOCK,
    now: () => 1_000_000,
    ...overrides,
  };
}

describe("ynPointsConfig", () => {
  it("stays off unless mainnet + NEXT_PUBLIC_YN_VAULT_ENABLED=true + valid EIP-55 NEXT_PUBLIC_YN_VAULT_ADDRESS", () => {
    expect(ynPointsConfig({}, true, DEPLOY_BLOCK)).toBeNull();
    expect(
      ynPointsConfig({NEXT_PUBLIC_YN_VAULT_ENABLED: "false", NEXT_PUBLIC_YN_VAULT_ADDRESS: YN_VAULT}, true, DEPLOY_BLOCK),
    ).toBeNull();
    expect(
      ynPointsConfig({NEXT_PUBLIC_YN_VAULT_ENABLED: "true", NEXT_PUBLIC_YN_VAULT_ADDRESS: YN_VAULT}, false, DEPLOY_BLOCK),
    ).toBeNull();
    expect(
      ynPointsConfig(
        {NEXT_PUBLIC_YN_VAULT_ENABLED: "true", NEXT_PUBLIC_YN_VAULT_ADDRESS: YN_VAULT.toLowerCase()},
        true,
        DEPLOY_BLOCK,
      ),
    ).toBeNull();
    // CRV-YN5-01: Omitted, empty, "false", or typo'd YN_POINTS_ENABLED MUST fail closed to null at runtime
    // (never default ON and never throw YnPointsIntegrityError that would 502 /api/points/leaderboard).
    expect(
      ynPointsConfig({NEXT_PUBLIC_YN_VAULT_ENABLED: "true", NEXT_PUBLIC_YN_VAULT_ADDRESS: YN_VAULT}, true, DEPLOY_BLOCK),
    ).toBeNull();
    for (const disabledVal of ["", "false", "False", "0", "false ", "yes"]) {
      expect(
        ynPointsConfig(
          {
            NEXT_PUBLIC_YN_VAULT_ENABLED: "true",
            NEXT_PUBLIC_YN_VAULT_ADDRESS: YN_VAULT,
            YN_POINTS_ENABLED: disabledVal,
          },
          true,
          DEPLOY_BLOCK,
        ),
        `YN_POINTS_ENABLED=${JSON.stringify(disabledVal)}`,
      ).toBeNull();
    }
    // CRV-YN5-05: Phase-1 pre-exemption build lock overrides runtime YN_POINTS_ENABLED="true"
    expect(
      ynPointsConfig(
        {
          NEXT_PUBLIC_YN_VAULT_ENABLED: "true",
          NEXT_PUBLIC_YN_VAULT_ADDRESS: YN_VAULT,
          YN_POINTS_ENABLED: "true",
          YN_PRE_EXEMPTION_BUILD: "true",
        },
        true,
        DEPLOY_BLOCK,
      ),
    ).toBeNull();
    // Phase-2 unlocked build with explicit YN_POINTS_ENABLED="true" activates YN points
    expect(
      ynPointsConfig(
        {
          NEXT_PUBLIC_YN_VAULT_ENABLED: "true",
          NEXT_PUBLIC_YN_VAULT_ADDRESS: YN_VAULT,
          YN_POINTS_ENABLED: "true",
        },
        true,
        DEPLOY_BLOCK,
      ),
    ).toEqual({vault: YN_VAULT, fromBlock: DEPLOY_BLOCK, hasExplicitFromBlock: false});
    expect(
      ynPointsConfig(
        {
          NEXT_PUBLIC_YN_VAULT_ENABLED: "true",
          NEXT_PUBLIC_YN_VAULT_ADDRESS: YN_VAULT,
          YN_POINTS_ENABLED: "true",
          YN_VAULT_FROM_BLOCK: String(YN_FROM_BLOCK),
        },
        true,
        DEPLOY_BLOCK,
      ),
    ).toEqual({vault: YN_VAULT, fromBlock: YN_FROM_BLOCK, hasExplicitFromBlock: true});
    expect(() =>
      ynPointsConfig(
        {
          NEXT_PUBLIC_YN_VAULT_ENABLED: "true",
          NEXT_PUBLIC_YN_VAULT_ADDRESS: YN_VAULT,
          YN_POINTS_ENABLED: "true",
          YN_VAULT_FROM_BLOCK: "not-a-block",
        },
        true,
        DEPLOY_BLOCK,
      ),
    ).toThrow(YnPointsIntegrityError);
  });
});

describe("loadYnVaultPoints & loadYnVaultLeaderboard", () => {
  beforeEach(() => {
    resetYnPointsCache();
  });

  it("computes per-wallet and leaderboard points, excluding protocol-exempt and jurisdiction-blocked wallets", async () => {
    const b1 = YN_FROM_BLOCK + 10n;
    const b2 = YN_FROM_BLOCK + 1_010n;
    const finalized = YN_FROM_BLOCK + 2_010n;
    const chain: MockChain = {
      finalized,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [
        depositLog(b1, 0, ALICE, 1_000n * SHARE_UNIT),
        depositLog(b1, 1, BOB, 500n * SHARE_UNIT),
        depositLog(b1, 2, BLOCKED, 500n * SHARE_UNIT),
        depositLog(b1, 3, EXEMPT, 500n * SHARE_UNIT),
        withdrawLog(b2, 0, ALICE, 300n * SHARE_UNIT),
      ],
      balancesByBlock: (block) => {
        const m = new Map<string, bigint>();
        if (block >= b1) {
          m.set(ALICE.toLowerCase(), block >= b2 ? 700n * SHARE_UNIT : 1_000n * SHARE_UNIT);
          m.set(BOB.toLowerCase(), 500n * SHARE_UNIT);
          m.set(BLOCKED.toLowerCase(), 500n * SHARE_UNIT);
          m.set(EXEMPT.toLowerCase(), 500n * SHARE_UNIT);
        }
        return m;
      },
      exemptWallets: new Set([EXEMPT.toLowerCase()]),
      blockedWallets: new Set([BLOCKED.toLowerCase()]),
    };

    const deps = makeDeps(chain);
    const aliceAns = await loadYnVaultPoints(ALICE, deps);
    expect(aliceAns.enabled).toBe(true);
    if (!aliceAns.enabled) throw new Error("expected enabled");
    expect(aliceAns.activeShares).toBe((700n * SHARE_UNIT).toString());
    expect(BigInt(aliceAns.points)).toBeGreaterThan(0n);
    expect(aliceAns.excluded).toBeUndefined();

    const blockedAns = await loadYnVaultPoints(BLOCKED, deps);
    expect(blockedAns).toMatchObject({enabled: true, points: "0", excluded: "jurisdiction-blocked"});

    const exemptAns = await loadYnVaultPoints(EXEMPT, deps);
    expect(exemptAns).toMatchObject({enabled: true, points: "0", excluded: "protocol-exempt"});

    const board = await loadYnVaultLeaderboard(deps);
    expect(board.enabled).toBe(true);
    if (!board.enabled) throw new Error("expected enabled");
    expect(board.points.get(ALICE.toLowerCase())).toBe(BigInt(aliceAns.points));
    expect(board.points.has(BOB.toLowerCase())).toBe(true);
    expect(board.points.has(BLOCKED.toLowerCase())).toBe(false);
    expect(board.points.has(EXEMPT.toLowerCase())).toBe(false);
  });

  it("aligns leaderboard cleanly to an earlier finalized targetBlock when cache already scanned further", async () => {
    const b1 = YN_FROM_BLOCK + 10n;
    const b2 = YN_FROM_BLOCK + 500n;
    const finalized = YN_FROM_BLOCK + 1_000n;
    const chain: MockChain = {
      finalized,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [
        depositLog(b1, 0, ALICE, 1_000n * SHARE_UNIT),
        depositLog(b2, 0, BOB, 500n * SHARE_UNIT),
      ],
      balancesByBlock: (block) => {
        const m = new Map<string, bigint>();
        if (block >= b1) m.set(ALICE.toLowerCase(), 1_000n * SHARE_UNIT);
        if (block >= b2) m.set(BOB.toLowerCase(), 500n * SHARE_UNIT);
        return m;
      },
    };
    const deps = makeDeps(chain);
    // Warm cache to `finalized` (includes BOB at b2)
    await loadYnVaultPoints(ALICE, deps);
    // Now request leaderboard pinned at block before BOB deposited
    const pinnedBlock = b1 + 100n;
    const board = await loadYnVaultLeaderboard(deps, undefined, {number: pinnedBlock, timestamp: timeOf(pinnedBlock)});
    expect(board.enabled).toBe(true);
    if (!board.enabled) throw new Error("expected enabled");
    expect(board.asOfBlock).toBe(pinnedBlock);
    expect(board.points.has(ALICE.toLowerCase())).toBe(true);
    expect(board.points.has(BOB.toLowerCase())).toBe(false);
  });

  it("fails closed if YieldNetworkVault is not protocol-exempt or has non-zero trackedBalances in PointsModule", async () => {
    const baseChain: MockChain = {
      finalized: YN_FROM_BLOCK + 100n,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [],
      balancesByBlock: () => new Map(),
    };
    await expect(loadYnVaultPoints(ALICE, makeDeps({...baseChain, vaultExempt: false}))).rejects.toThrow(
      YnPointsIntegrityError,
    );
    resetYnPointsCache();
    await expect(loadYnVaultPoints(ALICE, makeDeps({...baseChain, vaultTracked: [1n, 0n]}))).rejects.toThrow(
      YnPointsIntegrityError,
    );
  });

  it("fails closed when totalActiveShares disagrees with replayed deposits (catches missed depositor immediately)", async () => {
    const chain: MockChain = {
      finalized: YN_FROM_BLOCK + 100n,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [depositLog(YN_FROM_BLOCK + 10n, 0, ALICE, 1_000n * SHARE_UNIT)],
      balancesByBlock: () => new Map([[ALICE.toLowerCase(), 1_000n * SHARE_UNIT]]),
      totalActiveOverride: 1_500n * SHARE_UNIT,
    };
    let cleared = false;
    const store: YnHistorySnapshotStore = {
      load: async () => null,
      save: async () => true,
      clear: async () => {
        cleared = true;
      },
    };
    await expect(loadYnVaultPoints(ALICE, makeDeps(chain, {snapshotStore: store}))).rejects.toThrow(
      YnPointsIntegrityError,
    );
    expect(cleared).toBe(true);
  });

  it("fails closed on unverified PointsModule implementation or wrong YN_VAULT_FROM_BLOCK", async () => {
    const baseChain: MockChain = {
      finalized: YN_FROM_BLOCK + 100n,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [],
      balancesByBlock: () => new Map(),
    };
    await expect(
      loadYnVaultPoints(ALICE, makeDeps({...baseChain, pointsImpl: getAddress("0x9999999999999999999999999999999999999999")})),
    ).rejects.toThrow(YnPointsIntegrityError);
    resetYnPointsCache();
    await expect(loadYnVaultPoints(ALICE, makeDeps({...baseChain, vaultDeployedAt: YN_FROM_BLOCK - 5n}))).rejects.toThrow(
      YnPointsIntegrityError,
    );
  });

  it("throws YnPointsNotReadyError when finalized block precedes YN_VAULT_FROM_BLOCK", async () => {
    const chain: MockChain = {
      finalized: YN_FROM_BLOCK - 1n,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [],
      balancesByBlock: () => new Map(),
    };
    await expect(loadYnVaultPoints(ALICE, makeDeps(chain))).rejects.toThrow(YnPointsNotReadyError);
  });

  it("falls back to eth_getBlockReceipts when single-block eth_getLogs hits provider result cap", async () => {
    const b1 = YN_FROM_BLOCK + 5n;
    const realLog = depositLog(b1, 0, ALICE, 200n * SHARE_UNIT);
    const capped = Array.from({length: LOG_RESULT_LIMIT}, (_, i) => depositLog(b1, i, ALICE, SHARE_UNIT));
    const chain: MockChain = {
      finalized: b1,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [realLog],
      balancesByBlock: (block) => (block >= b1 ? new Map([[ALICE.toLowerCase(), 200n * SHARE_UNIT]]) : new Map()),
      overrideGetLogs: (address, from, to) => {
        if (address.toLowerCase() === CONTRACTS_FIXTURE.points.toLowerCase()) {
          return from <= DEPLOY_BLOCK && to >= DEPLOY_BLOCK ? [epochLog(DEPLOY_BLOCK, 0n, WAD)] : [];
        }
        if (from === b1 && to === b1) return capped.slice(0, LOG_RESULT_LIMIT);
        return from <= b1 && to >= b1 ? capped : [];
      },
      receiptLogsByBlock: new Map([[b1, Array.from({length: LOG_RESULT_LIMIT}, (_, i) => (i === 0 ? realLog : depositLog(b1, i, BOB, 0n)))]]),
    };
    // Verify receipt fallback filters exact YN topics and reconciles cleanly
    const deps = makeDeps(chain);
    const ans = await loadYnVaultPoints(ALICE, deps);
    expect(ans).toMatchObject({enabled: true, activeShares: (200n * SHARE_UNIT).toString()});
    expect(YN_POINTS_TOPICS.Deposited).toMatch(/^0x[0-9a-f]{64}$/);
    expect(RATE_EPOCH_TOPIC).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("hydrates from a valid Blob snapshot and ignores a corrupt Blob snapshot cleanly", async () => {
    const b1 = YN_FROM_BLOCK + 10n;
    const finalized = YN_FROM_BLOCK + 50n;
    const chain: MockChain = {
      finalized,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [depositLog(b1, 0, ALICE, 400n * SHARE_UNIT)],
      balancesByBlock: (block) => (block >= b1 ? new Map([[ALICE.toLowerCase(), 400n * SHARE_UNIT]]) : new Map()),
    };

    const corruptSnap: YnHistorySnapshot = {
      epochsScannedTo: finalized,
      epochs: [{start: timeOf(DEPLOY_BLOCK), ratePerUnitDay: WAD}],
      scannedTo: finalized,
      events: [{blockNumber: b1, logIndex: 0, timestamp: timeOf(b1), kind: "deposit", owner: ALICE, shares: 999n * SHARE_UNIT}],
      owners: [ALICE.toLowerCase()],
      balances: [[ALICE.toLowerCase(), 1n]], // inconsistent with events!
    };
    let savedSnap: YnHistorySnapshot | null = null;
    const store: YnHistorySnapshotStore = {
      load: async () => corruptSnap,
      save: async (_k, s) => {
        savedSnap = s;
        return true;
      },
    };
    const ans = await loadYnVaultPoints(ALICE, makeDeps(chain, {snapshotStore: store}));
    expect(ans).toMatchObject({enabled: true, activeShares: (400n * SHARE_UNIT).toString()});
    expect(savedSnap).not.toBeNull();
  });

  it("matches exact Solidity YieldNetworkVault.sol v5.0 event topic0 hashes and reconciles dust exits", async () => {
    expect(YN_POINTS_TOPICS.Deposited).toBe(keccak256(toHex("Deposited(address,uint256,uint256,uint256)")));
    expect(YN_POINTS_TOPICS.WithdrawalRequested).toBe(keccak256(toHex("WithdrawalRequested(address,uint256,uint256)")));
    expect(YN_POINTS_TOPICS.DustWithdrawnAsSUSDfr).toBe(keccak256(toHex("DustWithdrawnAsSUSDfr(address,uint256)")));
    expect("SurplusSharesRetained" in YN_POINTS_TOPICS).toBe(false);

    const b1 = YN_FROM_BLOCK + 10n;
    const b2 = YN_FROM_BLOCK + 200n;
    const finalized = YN_FROM_BLOCK + 300n;
    const chain: MockChain = {
      finalized,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [
        depositLog(b1, 0, ALICE, 50n * SHARE_UNIT),
        dustWithdrawLog(b2, 0, ALICE, 50n * SHARE_UNIT),
      ],
      balancesByBlock: (block) =>
        block >= b1 && block < b2 ? new Map([[ALICE.toLowerCase(), 50n * SHARE_UNIT]]) : new Map(),
    };
    const ans = await loadYnVaultPoints(ALICE, makeDeps(chain));
    expect(ans.enabled).toBe(true);
    if (!ans.enabled) throw new Error("expected enabled");
    expect(ans.activeShares).toBe("0");
    expect(BigInt(ans.points)).toBeGreaterThan(0n);
  });

  it("discovers exact vault deployment block when YN_VAULT_FROM_BLOCK is omitted without pre-deployment reads", async () => {
    const b1 = YN_FROM_BLOCK + 15n;
    const finalized = YN_FROM_BLOCK + 50n;
    let getCodeCalls = 0;
    const chain: MockChain = {
      finalized,
      vaultDeployedAt: YN_FROM_BLOCK,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [depositLog(b1, 0, ALICE, 500n * SHARE_UNIT)],
      balancesByBlock: (block) => (block >= b1 ? new Map([[ALICE.toLowerCase(), 500n * SHARE_UNIT]]) : new Map()),
      onGetCode: () => {
        getCodeCalls += 1;
      },
    };
    const saved: {snap: YnHistorySnapshot | null} = {snap: null};
    const store: YnHistorySnapshotStore = {
      load: async () => saved.snap,
      save: async (_k, s) => {
        saved.snap = s;
        return true;
      },
    };
    const implicitConfig = {vault: YN_VAULT, fromBlock: DEPLOY_BLOCK, hasExplicitFromBlock: false};

    // Cold scan: binary search finds YN_FROM_BLOCK; makeDeps throws if vault is ever read before YN_FROM_BLOCK.
    const cold = await loadYnVaultPoints(ALICE, makeDeps(chain, {config: implicitConfig, snapshotStore: store}));
    expect(cold).toMatchObject({enabled: true, activeShares: (500n * SHARE_UNIT).toString()});
    expect(saved.snap?.vaultFromBlock).toBe(YN_FROM_BLOCK);

    // Warm Blob hydration re-verifies saved vaultFromBlock with just 2 eth_getCode calls.
    resetYnPointsCache();
    getCodeCalls = 0;
    const warm = await loadYnVaultPoints(ALICE, makeDeps(chain, {config: implicitConfig, snapshotStore: store}));
    expect(warm).toMatchObject({enabled: true, activeShares: (500n * SHARE_UNIT).toString()});
    expect(getCodeCalls).toBe(2);

    // Historical targetBlock before vault deployment returns NotReady (503) instead of reading undeployed vault.
    await expect(
      loadYnVaultLeaderboard(makeDeps(chain, {config: implicitConfig, snapshotStore: store}), undefined, {
        number: YN_FROM_BLOCK - 10n,
        timestamp: timeOf(YN_FROM_BLOCK - 10n),
      }),
    ).rejects.toThrow(YnPointsNotReadyError);

    // Undeployed vault at finalized block returns NotReady (503).
    resetYnPointsCache();
    const undeployedChain: MockChain = {
      ...chain,
      finalized: YN_FROM_BLOCK - 5n,
      vaultLogs: [],
      balancesByBlock: () => new Map(),
    };
    await expect(
      loadYnVaultPoints(ALICE, makeDeps(undeployedChain, {config: implicitConfig})),
    ).rejects.toThrow(YnPointsNotReadyError);
  });

  it("discards hydrated vault scan state when a Blob claims a false vaultFromBlock and recovers skipped points", async () => {
    const b1 = YN_FROM_BLOCK + 10n;
    const b2 = YN_FROM_BLOCK + 20n;
    const finalized = YN_FROM_BLOCK + 100n;
    const chain: MockChain = {
      finalized,
      vaultDeployedAt: YN_FROM_BLOCK,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [
        depositLog(b1, 0, ALICE, 1_000n * SHARE_UNIT),
        withdrawLog(b2, 0, ALICE, 1_000n * SHARE_UNIT),
      ],
      balancesByBlock: (block) =>
        block >= b1 && block < b2 ? new Map([[ALICE.toLowerCase(), 1_000n * SHARE_UNIT]]) : new Map(),
    };
    // Tampered Blob claims vault was deployed AFTER Alice deposited & exited (so activeShares == 0 at finalized).
    const tamperedSnap: YnHistorySnapshot = {
      vaultFromBlock: YN_FROM_BLOCK + 40n,
      epochsScannedTo: finalized,
      epochs: [{start: timeOf(DEPLOY_BLOCK), ratePerUnitDay: WAD}],
      scannedTo: finalized,
      events: [],
      owners: [],
      balances: [],
    };
    const saved: {snap: YnHistorySnapshot | null} = {snap: null};
    const store: YnHistorySnapshotStore = {
      load: async () => tamperedSnap,
      save: async (_k, s) => {
        saved.snap = s;
        return true;
      },
    };
    const implicitConfig = {vault: YN_VAULT, fromBlock: DEPLOY_BLOCK, hasExplicitFromBlock: false};
    const ans = await loadYnVaultPoints(ALICE, makeDeps(chain, {config: implicitConfig, snapshotStore: store}));
    expect(ans.enabled).toBe(true);
    if (!ans.enabled) throw new Error("expected enabled");
    expect(ans.activeShares).toBe("0");
    expect(BigInt(ans.points)).toBeGreaterThan(0n);
    expect(saved.snap?.vaultFromBlock).toBe(YN_FROM_BLOCK);
    expect(saved.snap?.events).toHaveLength(2);
  });

  it("filters future rate epochs when replaying a historical leaderboard targetBlock from an immutable snapshot", async () => {
    const b1 = YN_FROM_BLOCK + 10n;
    const bEpoch1 = b1 + 500n;
    const finalized = b1 + 1_000n;
    const chain: MockChain = {
      finalized,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD), epochLog(bEpoch1, 1n, 10n * WAD)],
      vaultLogs: [depositLog(b1, 0, ALICE, 1_000n * SHARE_UNIT)],
      balancesByBlock: (block) => (block >= b1 ? new Map([[ALICE.toLowerCase(), 1_000n * SHARE_UNIT]]) : new Map()),
    };
    const deps = makeDeps(chain);
    // Warm cache to `finalized` (which includes the 10x epoch at bEpoch1).
    await loadYnVaultPoints(ALICE, deps);

    // Request historical leaderboard pinned at b1 + 200n (before epoch 1).
    const pinnedBlock = b1 + 200n;
    const board = await loadYnVaultLeaderboard(deps, undefined, {number: pinnedBlock, timestamp: timeOf(pinnedBlock)});
    expect(board.enabled).toBe(true);
    if (!board.enabled) throw new Error("expected enabled");

    // Compare against a fresh single-epoch replay at `pinnedBlock`: must match bit-for-bit.
    resetYnPointsCache();
    const singleEpochChain: MockChain = {
      ...chain,
      finalized: pinnedBlock,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
    };
    const expected = await loadYnVaultLeaderboard(makeDeps(singleEpochChain));
    expect(expected.enabled).toBe(true);
    if (!expected.enabled) throw new Error("expected enabled");
    expect(board.points.get(ALICE.toLowerCase())).toBe(expected.points.get(ALICE.toLowerCase()));
  });

  it("rejects unrelated RPC log topics, malformed ABI payloads, and bad hex numbers as YnPointsIntegrityError", async () => {
    const b1 = YN_FROM_BLOCK + 10n;
    const finalized = YN_FROM_BLOCK + 50n;
    let cleared = 0;
    const store: YnHistorySnapshotStore = {
      load: async () => null,
      save: async () => true,
      clear: async () => {
        cleared += 1;
      },
    };
    const baseChain: MockChain = {
      finalized,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [],
      balancesByBlock: () => new Map(),
    };

    // 1. Unrelated event topic (including removed v4 SurplusSharesRetained & 3-arg DustWithdrawnAsSUSDfr) from same contract
    for (const legacySig of [
      "AllowlistToggled(bool)",
      "SurplusSharesRetained(address,uint256,uint256,uint256)",
      "DustWithdrawnAsSUSDfr(address,uint256,uint256)",
    ]) {
      resetYnPointsCache();
      const foreignLog: RawLog = {
        ...depositLog(b1, 0, ALICE, SHARE_UNIT),
        topics: [keccak256(toHex(legacySig))],
      };
      await expect(
        loadYnVaultPoints(ALICE, makeDeps({...baseChain, vaultLogs: [foreignLog]}, {snapshotStore: store})),
      ).rejects.toThrow(YnPointsIntegrityError);
    }
    expect(cleared).toBe(3);

    // 2. Valid topic0 with truncated ABI data
    resetYnPointsCache();
    const truncatedDataLog: RawLog = {
      ...depositLog(b1, 0, ALICE, SHARE_UNIT),
      data: "0x1234",
    };
    await expect(
      loadYnVaultPoints(ALICE, makeDeps({...baseChain, vaultLogs: [truncatedDataLog]}, {snapshotStore: store})),
    ).rejects.toThrow(YnPointsIntegrityError);
    expect(cleared).toBe(4);

    // 3. Malformed hex blockNumber returned directly by RPC
    resetYnPointsCache();
    const badBlockLog: RawLog = {
      ...depositLog(b1, 0, ALICE, SHARE_UNIT),
      blockNumber: "not-hex" as Hex,
    };
    await expect(
      loadYnVaultPoints(
        ALICE,
        makeDeps(
          {
            ...baseChain,
            overrideGetLogs: (address, from, to) => {
              if (address.toLowerCase() === CONTRACTS_FIXTURE.points.toLowerCase()) {
                return from <= DEPLOY_BLOCK && to >= DEPLOY_BLOCK ? [epochLog(DEPLOY_BLOCK, 0n, WAD)] : [];
              }
              return [badBlockLog];
            },
          },
          {snapshotStore: store},
        ),
      ),
    ).rejects.toThrow(YnPointsIntegrityError);
    expect(cleared).toBe(5);
  });

  it("self-heals on the same request when a Blob snapshot has out-of-order events or epochs", async () => {
    const b1 = YN_FROM_BLOCK + 10n;
    const b2 = YN_FROM_BLOCK + 20n;
    const finalized = YN_FROM_BLOCK + 50n;
    const chain: MockChain = {
      finalized,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [depositLog(b1, 0, ALICE, 200n * SHARE_UNIT), depositLog(b2, 0, ALICE, 300n * SHARE_UNIT)],
      balancesByBlock: (block) => {
        if (block >= b2) return new Map([[ALICE.toLowerCase(), 500n * SHARE_UNIT]]);
        if (block >= b1) return new Map([[ALICE.toLowerCase(), 200n * SHARE_UNIT]]);
        return new Map();
      },
    };

    const outOfOrderEventsSnap: YnHistorySnapshot = {
      vaultFromBlock: YN_FROM_BLOCK,
      epochsScannedTo: finalized,
      epochs: [{start: timeOf(DEPLOY_BLOCK), ratePerUnitDay: WAD}],
      scannedTo: finalized,
      events: [
        {blockNumber: b2, logIndex: 0, timestamp: timeOf(b2), kind: "deposit", owner: ALICE, shares: 300n * SHARE_UNIT},
        {blockNumber: b1, logIndex: 0, timestamp: timeOf(b1), kind: "deposit", owner: ALICE, shares: 200n * SHARE_UNIT},
      ],
      owners: [ALICE.toLowerCase()],
      balances: [[ALICE.toLowerCase(), 500n * SHARE_UNIT]],
    };
    const ans1 = await loadYnVaultPoints(
      ALICE,
      makeDeps(chain, {
        snapshotStore: {load: async () => outOfOrderEventsSnap, save: async () => true},
      }),
    );
    expect(ans1).toMatchObject({enabled: true, activeShares: (500n * SHARE_UNIT).toString()});

    resetYnPointsCache();
    const outOfOrderEpochsSnap: YnHistorySnapshot = {
      vaultFromBlock: YN_FROM_BLOCK,
      epochsScannedTo: finalized,
      epochs: [
        {start: timeOf(b2), ratePerUnitDay: WAD},
        {start: timeOf(DEPLOY_BLOCK), ratePerUnitDay: WAD},
      ],
      scannedTo: finalized,
      events: [
        {blockNumber: b1, logIndex: 0, timestamp: timeOf(b1), kind: "deposit", owner: ALICE, shares: 200n * SHARE_UNIT},
        {blockNumber: b2, logIndex: 0, timestamp: timeOf(b2), kind: "deposit", owner: ALICE, shares: 300n * SHARE_UNIT},
      ],
      owners: [ALICE.toLowerCase()],
      balances: [[ALICE.toLowerCase(), 500n * SHARE_UNIT]],
    };
    const ans2 = await loadYnVaultPoints(
      ALICE,
      makeDeps(chain, {
        snapshotStore: {load: async () => outOfOrderEpochsSnap, save: async () => true},
      }),
    );
    expect(ans2).toMatchObject({enabled: true, activeShares: (500n * SHARE_UNIT).toString()});
  });

  it("ignores ambient process.env defaults when ynPointsConfig(env) is passed an empty env object", () => {
    const prevEnabled = process.env.NEXT_PUBLIC_YN_VAULT_ENABLED;
    const prevAddr = process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS;
    try {
      process.env.NEXT_PUBLIC_YN_VAULT_ENABLED = "true";
      process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS = YN_VAULT;
      expect(ynPointsConfig({}, true, DEPLOY_BLOCK)).toBeNull();
    } finally {
      if (prevEnabled === undefined) delete process.env.NEXT_PUBLIC_YN_VAULT_ENABLED;
      else process.env.NEXT_PUBLIC_YN_VAULT_ENABLED = prevEnabled;
      if (prevAddr === undefined) delete process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS;
      else process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS = prevAddr;
    }
  });

  it("fails closed when YieldNetworkVault has non-zero pointsOfWallet even if exempt and trackedBalances == (0, 0)", async () => {
    const chain: MockChain = {
      finalized: YN_FROM_BLOCK + 50n,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [],
      balancesByBlock: () => new Map(),
      vaultExempt: true,
      vaultTracked: [0n, 0n],
      vaultPoints: 5n * WAD,
    };
    await expect(loadYnVaultPoints(ALICE, makeDeps(chain))).rejects.toThrow(/non-zero pointsOfWallet/);
  });

  it("returns blocked YN depositors with >0 points in loadYnVaultLeaderboard while excluding protocol-exempt", async () => {
    const b1 = YN_FROM_BLOCK + 10n;
    const finalized = YN_FROM_BLOCK + 200n;
    const chain: MockChain = {
      finalized,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [
        depositLog(b1, 0, ALICE, 500n * SHARE_UNIT),
        depositLog(b1, 1, BLOCKED, 500n * SHARE_UNIT),
        depositLog(b1, 2, EXEMPT, 500n * SHARE_UNIT),
      ],
      balancesByBlock: (block) =>
        block >= b1
          ? new Map([
              [ALICE.toLowerCase(), 500n * SHARE_UNIT],
              [BLOCKED.toLowerCase(), 500n * SHARE_UNIT],
              [EXEMPT.toLowerCase(), 500n * SHARE_UNIT],
            ])
          : new Map(),
      blockedWallets: new Set([BLOCKED.toLowerCase()]),
      exemptWallets: new Set([EXEMPT.toLowerCase()]),
    };
    const board = await loadYnVaultLeaderboard(makeDeps(chain));
    expect(board.enabled).toBe(true);
    if (!board.enabled) throw new Error("expected enabled");
    expect(board.points.has(ALICE.toLowerCase())).toBe(true);
    expect(board.points.has(BLOCKED.toLowerCase())).toBe(false);
    expect(board.blocked?.has(BLOCKED.toLowerCase())).toBe(true);
    expect(board.blocked?.has(EXEMPT.toLowerCase())).toBe(false);
  });

  it("serves an older leaderboard targetBlock cleanly after partial catch-up scanned past it, and hydrates ahead-of-target Blobs", async () => {
    const b1 = YN_FROM_BLOCK + 10n;
    const b2 = YN_FROM_BLOCK + 12_000n;
    const finalized = YN_FROM_BLOCK + 30_000n;
    const chain: MockChain = {
      finalized,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [
        depositLog(b1, 0, ALICE, 1_000n * SHARE_UNIT),
        depositLog(b2, 0, BOB, 500n * SHARE_UNIT),
      ],
      balancesByBlock: (block) => {
        const m = new Map<string, bigint>();
        if (block >= b1) m.set(ALICE.toLowerCase(), 1_000n * SHARE_UNIT);
        if (block >= b2) m.set(BOB.toLowerCase(), 500n * SHARE_UNIT);
        return m;
      },
    };

    // Simulate a partial catch-up that commits chunk 1 (up to YN_FROM_BLOCK + 8_999n) + chunk 2 (past b2) and then times out.
    let clock = 1_000_000;
    let cleared = 0;
    let vaultLogFetches = 0;
    const saved: {snap: YnHistorySnapshot | null} = {snap: null};
    const store: YnHistorySnapshotStore = {
      load: async () => saved.snap,
      save: async (_k, s) => {
        saved.snap = s;
        return true;
      },
      clear: async () => {
        cleared += 1;
      },
    };
    const catchingUpDeps = makeDeps(
      {
        ...chain,
        overrideGetLogs: (address, from, to) => {
          if (address.toLowerCase() === CONTRACTS_FIXTURE.points.toLowerCase()) {
            return chain.epochLogs.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to);
          }
          vaultLogFetches += 1;
          if (vaultLogFetches >= 2) clock += 25_000; // exceed REQUEST_BUDGET_MS after committing chunk 2 (past b2)
          return chain.vaultLogs.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to);
        },
      },
      {now: () => clock, snapshotStore: store},
    );
    await expect(loadYnVaultPoints(ALICE, catchingUpDeps, 1_000_000)).rejects.toThrow(YnPointsNotReadyError);
    expect(cleared).toBe(0);
    expect(saved.snap).not.toBeNull();

    // Now request leaderboard pinned BEFORE b2 (while partial catch-up already scanned past b2):
    // must NOT throw YnPointsIntegrityError, wipe history, or clear Blob!
    const pinnedBlock = b1 + 500n;
    const board = await loadYnVaultLeaderboard(makeDeps(chain, {snapshotStore: store}), undefined, {
      number: pinnedBlock,
      timestamp: timeOf(pinnedBlock),
    });
    expect(cleared).toBe(0);
    expect(board.enabled).toBe(true);
    if (!board.enabled) throw new Error("expected enabled");
    expect(board.asOfBlock).toBe(pinnedBlock);
    expect(board.points.has(ALICE.toLowerCase())).toBe(true);
    expect(board.points.has(BOB.toLowerCase())).toBe(false);

    // Cold restart with saved Blob ahead of `pinnedBlock` (and <= finalized): hydrates cleanly without rescanning from YN_FROM_BLOCK!
    resetYnPointsCache();
    let coldVaultScans = 0;
    const warmBoard = await loadYnVaultLeaderboard(
      makeDeps(
        {
          ...chain,
          overrideGetLogs: (address, from, to) => {
            if (address.toLowerCase() === CONTRACTS_FIXTURE.points.toLowerCase()) {
              return chain.epochLogs.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to);
            }
            coldVaultScans += 1;
            return chain.vaultLogs.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to);
          },
        },
        {snapshotStore: store},
      ),
      undefined,
      {number: pinnedBlock, timestamp: timeOf(pinnedBlock)},
    );
    expect(warmBoard.enabled).toBe(true);
    expect(coldVaultScans).toBe(0);
  });

  it("ignores inflated future-cursor Blobs without blocking self-healing, and rejects malformed/duplicate RPC responses", async () => {
    const b1 = YN_FROM_BLOCK + 10n;
    const finalized = YN_FROM_BLOCK + 50n;
    const chain: MockChain = {
      finalized,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [depositLog(b1, 0, ALICE, 300n * SHARE_UNIT)],
      balancesByBlock: (block) => (block >= b1 ? new Map([[ALICE.toLowerCase(), 300n * SHARE_UNIT]]) : new Map()),
    };

    // 1. Inflated future cursors (999_999_999_999n) must NOT poison observedRemote* or prevent saving healed snapshot!
    const inflatedSnap: YnHistorySnapshot = {
      vaultFromBlock: YN_FROM_BLOCK,
      epochsScannedTo: 999_999_999_999n,
      epochs: [{start: timeOf(DEPLOY_BLOCK), ratePerUnitDay: WAD}],
      scannedTo: 999_999_999_999n,
      events: [],
      owners: [],
      balances: [],
    };
    let healedSaves = 0;
    const ans = await loadYnVaultPoints(
      ALICE,
      makeDeps(chain, {
        snapshotStore: {
          load: async () => inflatedSnap,
          save: async () => {
            healedSaves += 1;
            return true;
          },
        },
      }),
    );
    expect(ans).toMatchObject({enabled: true, activeShares: (300n * SHARE_UNIT).toString()});
    expect(healedSaves).toBe(1);

    // 2. Intra-chunk duplicate zero-share DustWithdrawnAsSUSDfr log is rejected before commit
    resetYnPointsCache();
    const dupDust = dustWithdrawLog(b1 + 1n, 0, ALICE, 0n);
    await expect(
      loadYnVaultPoints(
        ALICE,
        makeDeps({
          ...chain,
          vaultLogs: [depositLog(b1, 0, ALICE, 300n * SHARE_UNIT), dupDust, dupDust],
        }),
      ),
    ).rejects.toThrow(YnPointsIntegrityError);

    // 3. Out-of-order RateEpochAppended logs within one chunk are sorted and accepted cleanly
    resetYnPointsCache();
    const e0 = epochLog(DEPLOY_BLOCK, 0n, WAD);
    const e1 = epochLog(DEPLOY_BLOCK + 50n, 1n, 2n * WAD);
    const sortedAns = await loadYnVaultPoints(
      ALICE,
      makeDeps({
        ...chain,
        epochLogs: [e1, e0],
      }),
    );
    expect(sortedAns).toMatchObject({enabled: true, rateEpochs: 2});

    // 4. Null log item and mismatched block.number from RPC throw YnPointsIntegrityError
    resetYnPointsCache();
    await expect(
      loadYnVaultPoints(
        ALICE,
        makeDeps({
          ...chain,
          overrideGetLogs: (address, from, to) => {
            if (address.toLowerCase() === CONTRACTS_FIXTURE.points.toLowerCase()) {
              return from <= DEPLOY_BLOCK && to >= DEPLOY_BLOCK ? [e0] : [];
            }
            return [null as unknown as RawLog];
          },
        }),
      ),
    ).rejects.toThrow(YnPointsIntegrityError);

    resetYnPointsCache();
    await expect(
      loadYnVaultPoints(
        ALICE,
        makeDeps({
          ...chain,
          blockNumberOverride: (req) => req + 1n,
        }),
      ),
    ).rejects.toThrow(YnPointsIntegrityError);
  });

  it("prevents an in-flight buildSnapshot from re-persisting a dropped history and prevents stale failures from clearing a newer Blob", async () => {
    const b1 = YN_FROM_BLOCK + 10n;
    const finalized1 = YN_FROM_BLOCK + 50n;
    const finalized2 = YN_FROM_BLOCK + 60n;
    const chain: MockChain = {
      finalized: finalized1,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [depositLog(b1, 0, ALICE, 200n * SHARE_UNIT)],
      balancesByBlock: (block) => (block >= b1 ? new Map([[ALICE.toLowerCase(), 200n * SHARE_UNIT]]) : new Map()),
    };

    let releaseBuild!: () => void;
    const buildBlocked = new Promise<void>((resolve) => {
      releaseBuild = resolve;
    });
    let buildEntered!: () => void;
    const buildEnteredPromise = new Promise<void>((resolve) => {
      buildEntered = resolve;
    });

    let savesAfterWarm = 0;
    let clearCalls = 0;
    let warmDone = false;
    const store: YnHistorySnapshotStore = {
      load: async () => null,
      save: async () => {
        if (warmDone) savesAfterWarm += 1;
        return true;
      },
      clear: async () => {
        clearCalls += 1;
      },
    };

    const baseDeps = makeDeps(chain, {snapshotStore: store});
    // Warm H1 at finalized1
    await loadYnVaultPoints(ALICE, baseDeps);
    warmDone = true;

    // Start Request B extending H1 to finalized2, pausing inside reconcileAt (readContract totalActiveShares at finalized2)
    let holdOnce = true;
    const origReadContract = baseDeps.client.readContract.bind(baseDeps.client);
    const depsB: YnPointsDeps = {
      ...baseDeps,
      client: {
        ...baseDeps.client,
        getBlock: async ({blockTag, blockNumber}: {blockTag?: string; blockNumber?: bigint}) => {
          const n = blockTag === "finalized" ? finalized2 : (blockNumber ?? finalized2);
          return {number: n, hash: hashOf(n), timestamp: timeOf(n)};
        },
        readContract: async (req: {address: Address; functionName: string; args?: readonly unknown[]; blockNumber?: bigint}) => {
          if (holdOnce && req.functionName === "totalActiveShares" && req.blockNumber === finalized2) {
            holdOnce = false;
            buildEntered();
            await buildBlocked;
          }
          return origReadContract(req as never);
        },
      } as unknown as PublicClient,
    };

    const reqB = loadYnVaultPoints(ALICE, depsB);
    await buildEnteredPromise;

    // While Request B is suspended in buildSnapshot on H1, Request A observes a post-snapshot balance mismatch on H1 -> drops H1 + clears Blob once.
    const origMulticall = baseDeps.client.multicall.bind(baseDeps.client);
    let mismatchOnce = true;
    const depsA: YnPointsDeps = {
      ...baseDeps,
      client: {
        ...baseDeps.client,
        multicall: async (req: {contracts: Array<{functionName: string}>; blockNumber?: bigint}) => {
          const res = (await origMulticall(req as never)) as unknown[];
          if (mismatchOnce && req.blockNumber === finalized1 && req.contracts.length === 4) {
            mismatchOnce = false;
            // Tamper users(ALICE).activeShares so Request A triggers post-snapshot dropHistory(H1)
            return [[999n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, false], res[1], res[2], res[3]];
          }
          return res;
        },
      } as unknown as PublicClient,
    };
    await expect(loadYnVaultPoints(ALICE, depsA)).rejects.toThrow(YnPointsIntegrityError);
    expect(clearCalls).toBe(1);

    // Release Request B: because H1 was dropped, Request B MUST reject with NotReady and NEVER re-persist H1!
    releaseBuild();
    await expect(reqB).rejects.toThrow(YnPointsNotReadyError);
    expect(savesAfterWarm).toBe(0);
    expect(clearCalls).toBe(1);
  });

  it("throws YnPointsNotReadyError (not IntegrityError) when a pre-deployment targetBlock arrives after partial epoch scan", async () => {
    const finalized = YN_FROM_BLOCK + 50n;
    const chain: MockChain = {
      finalized,
      vaultDeployedAt: YN_FROM_BLOCK,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [],
      balancesByBlock: () => new Map(),
    };
    let clock = 1_000_000;
    let cleared = 0;
    let epochFetches = 0;
    const store: YnHistorySnapshotStore = {
      load: async () => null,
      save: async () => true,
      clear: async () => {
        cleared += 1;
      },
    };
    const implicitConfig = {vault: YN_VAULT, fromBlock: DEPLOY_BLOCK, hasExplicitFromBlock: false};
    const partialDeps = makeDeps(
      {
        ...chain,
        overrideGetLogs: (address, from, to) => {
          if (address.toLowerCase() === CONTRACTS_FIXTURE.points.toLowerCase()) {
            epochFetches += 1;
            if (epochFetches >= 2) clock += 25_000; // hit budget mid-epoch scan after verifyVault sets h.verified=true
            return chain.epochLogs.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to);
          }
          return [];
        },
      },
      {config: implicitConfig, now: () => clock, snapshotStore: store},
    );
    await expect(loadYnVaultPoints(ALICE, partialDeps, 1_000_000)).rejects.toThrow(YnPointsNotReadyError);
    expect(cleared).toBe(0);

    // Pre-deployment targetBlock (before YN_FROM_BLOCK) must return 503 NotReady without wiping h or clearing Blob!
    const preDeployBlock = YN_FROM_BLOCK - 10n;
    await expect(
      loadYnVaultLeaderboard(makeDeps(chain, {config: implicitConfig, snapshotStore: store}), undefined, {
        number: preDeployBlock,
        timestamp: timeOf(preDeployBlock),
      }),
    ).rejects.toThrow(YnPointsNotReadyError);
    expect(cleared).toBe(0);
  });

  it("protects a valid Blob within finality skew from lagging-replica rollback while passing fresh ceiling to save()", async () => {
    const b1 = YN_FROM_BLOCK + 10n;
    const finalized = YN_FROM_BLOCK + 50n;
    const aheadBlock = finalized + 32n; // 1 epoch ahead on a healthy sibling lambda
    const chain: MockChain = {
      finalized,
      epochLogs: [epochLog(DEPLOY_BLOCK, 0n, WAD)],
      vaultLogs: [depositLog(b1, 0, ALICE, 250n * SHARE_UNIT)],
      balancesByBlock: (block) => (block >= b1 ? new Map([[ALICE.toLowerCase(), 250n * SHARE_UNIT]]) : new Map()),
    };

    const newerValidSnap: YnHistorySnapshot = {
      vaultFromBlock: YN_FROM_BLOCK,
      epochsScannedTo: aheadBlock,
      epochs: [{start: timeOf(DEPLOY_BLOCK), ratePerUnitDay: WAD}],
      scannedTo: aheadBlock,
      events: [{blockNumber: b1, logIndex: 0, timestamp: timeOf(b1), kind: "deposit", owner: ALICE, shares: 250n * SHARE_UNIT}],
      owners: [ALICE.toLowerCase()],
      balances: [[ALICE.toLowerCase(), 250n * SHARE_UNIT]],
    };
    let overwriteAttempts = 0;
    const laggingStore: YnHistorySnapshotStore = {
      load: async () => newerValidSnap,
      save: async () => {
        overwriteAttempts += 1;
        return true;
      },
    };
    const laggingAns = await loadYnVaultPoints(ALICE, makeDeps(chain, {snapshotStore: laggingStore}));
    expect(laggingAns).toMatchObject({enabled: true, activeShares: (250n * SHARE_UNIT).toString()});
    // Lagging replica must NOT overwrite the healthy +32-block sibling Blob backwards!
    expect(overwriteAttempts).toBe(0);

    // Fresh validation-bounds callback passed to save() includes finality skew buffer (+64n) and isCurrent tracks live history
    resetYnPointsCache();
    let freshCeiling: bigint | null = null;
    let freshFinalized: bigint | null = null;
    let isCurrentDuringSave: boolean | undefined;
    let savedIsCurrentFn: (() => boolean) | undefined;
    await loadYnVaultPoints(
      ALICE,
      makeDeps(chain, {
        snapshotStore: {
          load: async () => null,
          save: async (_k, _s, getValidationBounds, isCurrent) => {
            const bounds = getValidationBounds ? await getValidationBounds() : null;
            freshCeiling = bounds?.maxValidBlock ?? null;
            freshFinalized = bounds?.finalizedNumber ?? null;
            isCurrentDuringSave = isCurrent?.();
            savedIsCurrentFn = isCurrent;
            return true;
          },
        },
      }),
    );
    expect(freshFinalized).toBe(finalized);
    expect(freshCeiling).toBe(finalized + 64n);
    expect(isCurrentDuringSave).toBe(true);
    resetYnPointsCache();
    expect(savedIsCurrentFn?.()).toBe(false);

    // Lagging replica encountering a local RPC integrity error must NOT clear an untouched healthy withinSkew sibling Blob
    let clearedHealthySibling = 0;
    await expect(
      loadYnVaultPoints(
        ALICE,
        makeDeps(
          {
            ...chain,
            totalActiveOverride: 999n * SHARE_UNIT, // local RPC mismatch during cold scan
          },
          {
            snapshotStore: {
              load: async () => newerValidSnap,
              save: async () => true,
              clear: async () => {
                clearedHealthySibling += 1;
              },
            },
          },
        ),
      ),
    ).rejects.toThrow(YnPointsIntegrityError);
    expect(clearedHealthySibling).toBe(0);

    // Negative event shares from a custom snapshot store self-heal on the same request instead of throwing 502
    resetYnPointsCache();
    const negativeSharesSnap: YnHistorySnapshot = {
      vaultFromBlock: YN_FROM_BLOCK,
      epochsScannedTo: finalized,
      epochs: [{start: timeOf(DEPLOY_BLOCK), ratePerUnitDay: WAD}],
      scannedTo: finalized,
      events: [
        {blockNumber: b1, logIndex: 0, timestamp: timeOf(b1), kind: "withdraw", owner: ALICE, shares: -250n * SHARE_UNIT},
      ],
      owners: [ALICE.toLowerCase()],
      balances: [[ALICE.toLowerCase(), 250n * SHARE_UNIT]],
    };
    const healed = await loadYnVaultPoints(
      ALICE,
      makeDeps(chain, {
        snapshotStore: {load: async () => negativeSharesSnap, save: async () => true},
      }),
    );
    expect(healed).toMatchObject({enabled: true, activeShares: (250n * SHARE_UNIT).toString()});
  });
});
