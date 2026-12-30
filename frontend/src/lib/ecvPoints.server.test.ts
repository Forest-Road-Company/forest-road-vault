// @vitest-environment node
import {encodeAbiParameters, encodeEventTopics, getAddress, type Address, type Hex, type PublicClient} from "viem";
import {afterEach, describe, expect, it} from "vitest";
import {POINTS_HISTORY_ABI} from "./abi";
import {EXPECTED_CHAIN} from "./chain";
import {ECV_SHARE_UNIT, WAD} from "./ecvPoints";
import {
  CANONICAL_ECV_DISCOUNT_ROUTER,
  CANONICAL_ECV_VAULTS,
  ECV_ERC20_ABI,
  EcvPointsIntegrityError,
  EcvPointsNotReadyError,
  LOG_RESULT_LIMIT,
  RATE_EPOCH_TOPIC,
  TRANSFER_TOPIC,
  ecvPointsConfig,
  isEcvPointsEnabled,
  loadEcvVaultLeaderboard,
  loadEcvVaultPoints,
  resetEcvPointsCache,
  type EcvPointsDeps,
  type RawLog,
} from "./ecvPoints.server";
import {STAGE2_POINTS_MODULE_IMPLEMENTATION} from "./morphoPoints.server";

const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const SUSDFR = "0x0000000000000000000000000000000000000010" as Address;
const POINTS = "0x0000000000000000000000000000000000000020" as Address;
const COMPLIANCE = "0x0000000000000000000000000000000000000030" as Address;
const ALICE = "0x000000000000000000000000000000000000a11c" as Address;
const BOB = "0x0000000000000000000000000000000000000b0b" as Address;
const BLOCKED = "0x000000000000000000000000000000000000bad1" as Address;
const BLOCKED_ZERO = "0x000000000000000000000000000000000000bad2" as Address;
const EXEMPT = "0x000000000000000000000000000000000000e8e9" as Address;
const PENDLE_SY_FRQQQ = "0x52908400098527886E0F7030069857D2E4169EE7" as Address;
const CUSTODY_VENUE = "0x8617E340B3D01FA5F11F306F4090FD50E238070D" as Address;

const FRQQQ = CANONICAL_ECV_VAULTS[0];
const FRSPY = CANONICAL_ECV_VAULTS[1];

const hashOf = (blockNumber: bigint): Hex => `0x${blockNumber.toString(16).padStart(64, "0")}` as Hex;
const timeOf = (blockNumber: bigint): bigint => 1_790_000_000n + (blockNumber - 26_669_700n) * 12n;

function transferLog(
  vault: Address,
  blockNumber: bigint,
  logIndex: number,
  from: Address,
  to: Address,
  value: bigint,
  overrides: Partial<RawLog> = {},
): RawLog {
  const topics = encodeEventTopics({
    abi: ECV_ERC20_ABI,
    eventName: "Transfer",
    args: {from, to},
  }) as Hex[];
  const data = encodeAbiParameters([{type: "uint256"}], [value]);
  return {
    address: vault,
    topics,
    data,
    blockNumber: `0x${blockNumber.toString(16)}`,
    blockHash: hashOf(blockNumber),
    logIndex: `0x${logIndex.toString(16)}`,
    transactionHash: hashOf(blockNumber + 999n),
    ...overrides,
  };
}

function epochLog(blockNumber: bigint, logIndex: number, index: bigint, ratePerUnitDay: bigint): RawLog {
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
    address: POINTS,
    topics,
    data,
    blockNumber: `0x${blockNumber.toString(16)}`,
    blockHash: hashOf(blockNumber),
    logIndex: `0x${logIndex.toString(16)}`,
    transactionHash: hashOf(blockNumber + 888n),
  };
}

type MockChainOpts = {
  chainId?: number;
  finalized?: bigint;
  implementation?: Address;
  pointsHook?: Address;
  epochCount?: bigint;
  ratePerUnitDay?: bigint;
  logs?: RawLog[];
  vaultExempt?: Map<string, boolean>;
  vaultTracked?: Map<string, readonly [bigint, bigint]>;
  vaultPoints?: Map<string, bigint>;
  totalSupply?: Map<string, bigint> | ((vaultLower: string, blockNumber: bigint) => bigint);
  balances?: Map<string, bigint> | ((vaultLower: string, holderLower: string, blockNumber: bigint) => bigint);
  exemptWallets?: Set<string>;
  blockedWallets?: Set<string>;
  excludedVenues?: string[];
  custodyVenues?: string[];
  onGetLogs?: (filter: {address: Address; from: bigint; to: bigint; topic0: Hex[]}, matching: RawLog[]) => RawLog[];
  onGetBlockReceipts?: (blockNumber: bigint) => {logs: RawLog[]}[];
  onGetBlock?: (blockNumber: bigint) => void;
};

function makeDeps(opts: MockChainOpts = {}): EcvPointsDeps & {counters: {getLogs: number; getBlockReceipts: number}} {
  const chainId = opts.chainId ?? EXPECTED_CHAIN.id;
  const finalized = opts.finalized ?? 26_670_500n;
  const implementation = opts.implementation ?? STAGE2_POINTS_MODULE_IMPLEMENTATION;
  const pointsHook = opts.pointsHook ?? POINTS;
  const epochCount = opts.epochCount ?? 1n;
  const ratePerUnitDay = opts.ratePerUnitDay ?? WAD;
  const logs = opts.logs ?? [];
  const vaultExempt =
    opts.vaultExempt ??
    new Map([
      [FRQQQ.address.toLowerCase(), true],
      [FRSPY.address.toLowerCase(), true],
    ]);
  const vaultTracked = opts.vaultTracked ?? new Map();
  const vaultPoints = opts.vaultPoints ?? new Map();
  const exemptWallets = opts.exemptWallets ?? new Set([EXEMPT.toLowerCase()]);
  const blockedWallets = opts.blockedWallets ?? new Set([BLOCKED.toLowerCase(), BLOCKED_ZERO.toLowerCase()]);
  const counters = {getLogs: 0, getBlockReceipts: 0};

  const env: Record<string, string | undefined> = {};
  if (opts.excludedVenues) env.ECV_POINTS_EXCLUDED_VENUES = opts.excludedVenues.join(",");
  if (opts.custodyVenues) env.POINTS_EXCLUDED_CUSTODY_VENUES = opts.custodyVenues.join(",");
  const config = ecvPointsConfig(env, true)!;

  const resolveSupply = (addr: string, blockNumber: bigint) => {
    if (typeof opts.totalSupply === "function") return opts.totalSupply(addr, blockNumber);
    return opts.totalSupply?.get(addr) ?? 0n;
  };
  const resolveBalance = (addr: string, holder: string, blockNumber: bigint) => {
    if (typeof opts.balances === "function") return opts.balances(addr, holder, blockNumber);
    return opts.balances?.get(`${addr}:${holder}`) ?? 0n;
  };

  const client = {
    async getChainId() {
      return chainId;
    },
    async getBlock({blockTag, blockNumber}: {blockTag?: string; blockNumber?: bigint}) {
      const bn = blockTag === "finalized" ? finalized : blockNumber!;
      opts.onGetBlock?.(bn);
      return {number: bn, hash: hashOf(bn), timestamp: timeOf(bn)};
    },
    async getStorageAt() {
      return `0x000000000000000000000000${implementation.slice(2)}` as Hex;
    },
    async request({method, params}: {method: string; params: unknown[]}) {
      if (method === "eth_getBlockReceipts") {
        counters.getBlockReceipts += 1;
        const bn = BigInt(params[0] as Hex);
        if (opts.onGetBlockReceipts) return opts.onGetBlockReceipts(bn);
        return [{logs: logs.filter((l) => BigInt(l.blockNumber) === bn)}];
      }
      if (method !== "eth_getLogs") throw new Error(`unexpected method ${method}`);
      counters.getLogs += 1;
      const filter = params[0] as {address: Address; topics: [Hex | Hex[]]; fromBlock: Hex; toBlock: Hex};
      const from = BigInt(filter.fromBlock);
      const to = BigInt(filter.toBlock);
      const topic0 = Array.isArray(filter.topics[0]) ? filter.topics[0] : [filter.topics[0]];
      const matching = logs.filter((l) => {
        const bn = BigInt(l.blockNumber);
        return (
          l.address.toLowerCase() === filter.address.toLowerCase() &&
          topic0.includes(l.topics[0]) &&
          bn >= from &&
          bn <= to
        );
      });
      return opts.onGetLogs ? opts.onGetLogs({address: filter.address, from, to, topic0}, matching) : matching;
    },
    async multicall({
      contracts,
      blockNumber,
    }: {
      contracts: {address: Address; functionName: string; args?: readonly unknown[]}[];
      blockNumber: bigint;
    }) {
      return contracts.map((c) => {
        const addr = c.address.toLowerCase();
        if (c.functionName === "pointsModule") return pointsHook;
        if (c.functionName === "rateEpochCount") return epochCount;
        if (c.functionName === "ratePerUnitDay") return ratePerUnitDay;
        if (c.functionName === "isProtocolExempt") {
          const target = (c.args![0] as Address).toLowerCase();
          if (vaultExempt.has(target)) return vaultExempt.get(target)!;
          return exemptWallets.has(target);
        }
        if (c.functionName === "isJurisdictionBlocked") {
          const target = (c.args![0] as Address).toLowerCase();
          return blockedWallets.has(target);
        }
        if (c.functionName === "trackedBalances") {
          const target = (c.args![0] as Address).toLowerCase();
          return vaultTracked.get(target) ?? [0n, 0n];
        }
        if (c.functionName === "pointsOfWallet") {
          const target = (c.args![0] as Address).toLowerCase();
          return vaultPoints.get(target) ?? 0n;
        }
        if (c.functionName === "totalSupply") {
          return resolveSupply(addr, blockNumber);
        }
        if (c.functionName === "balanceOf") {
          const holder = (c.args![0] as Address).toLowerCase();
          return resolveBalance(addr, holder, blockNumber);
        }
        throw new Error(`unexpected multicall fn ${c.functionName}`);
      });
    },
  } as unknown as PublicClient;

  return {
    client,
    config,
    contracts: {susdfr: SUSDFR, points: POINTS, compliance: COMPLIANCE},
    protocolDeploymentBlock: 26_669_700n,
    now: () => 1_790_000_000_000,
    counters,
  };
}

afterEach(() => {
  resetEcvPointsCache();
});

describe("ecvPointsConfig & fail-closed kill switch", () => {
  it("enables on mainnet only for unset/true/1/on, disables on false/0/off/typo, and validates strict EIP-55 venues", () => {
    expect(isEcvPointsEnabled({}, false)).toBe(false);
    expect(ecvPointsConfig({}, false)).toBeNull();
    for (const val of ["", "true", "TRUE", "1", "on"]) {
      expect(isEcvPointsEnabled({ECV_POINTS_ENABLED: val}, true)).toBe(true);
    }
    for (const val of ["false", "0", "off", "no", "flase"]) {
      expect(isEcvPointsEnabled({ECV_POINTS_ENABLED: val}, true)).toBe(false);
      expect(ecvPointsConfig({ECV_POINTS_ENABLED: val}, true)).toBeNull();
    }

    const cfg = ecvPointsConfig(
      {ECV_POINTS_EXCLUDED_VENUES: PENDLE_SY_FRQQQ, POINTS_EXCLUDED_CUSTODY_VENUES: CUSTODY_VENUE},
      true,
    );
    expect(cfg).not.toBeNull();
    expect(cfg!.vaults.map((v) => v.id)).toEqual(["frQQQ", "frSPY"]);
    expect(cfg!.excludedVenues.has(FRQQQ.address.toLowerCase())).toBe(true);
    expect(cfg!.excludedVenues.has(FRQQQ.discountHook.toLowerCase())).toBe(true);
    expect(cfg!.excludedVenues.has(CANONICAL_ECV_DISCOUNT_ROUTER.toLowerCase())).toBe(true);
    expect(cfg!.excludedVenues.has(PENDLE_SY_FRQQQ.toLowerCase())).toBe(true);
    expect(cfg!.excludedVenues.has(CUSTODY_VENUE.toLowerCase())).toBe(true);

    // Rejects malformed, zero, and broken EIP-55 mixed-case checksum addresses.
    expect(() => ecvPointsConfig({ECV_POINTS_EXCLUDED_VENUES: "not-an-address"}, true)).toThrow(EcvPointsIntegrityError);
    expect(() => ecvPointsConfig({ECV_POINTS_EXCLUDED_VENUES: ZERO}, true)).toThrow(EcvPointsIntegrityError);
    expect(() =>
      ecvPointsConfig({ECV_POINTS_EXCLUDED_VENUES: PENDLE_SY_FRQQQ.replace("9EE7", "9ee7")}, true),
    ).toThrow(EcvPointsIntegrityError);
  });
});

describe("loadEcvVaultPoints & loadEcvVaultLeaderboard", () => {
  it("aggregates frQQQ and frSPY points, proves totalSupply/balanceOf parity, and excludes D16 + pooled venues accurately", async () => {
    const finalized = 26_677_000n;
    const logs: RawLog[] = [
      transferLog(FRQQQ.address, 26_669_720n, 0, ZERO, ALICE, 100n * ECV_SHARE_UNIT),
      transferLog(FRQQQ.address, 26_669_720n, 1, ZERO, FRQQQ.discountHook, 50n * ECV_SHARE_UNIT),
      transferLog(FRQQQ.address, 26_669_720n, 2, ZERO, PENDLE_SY_FRQQQ, 25n * ECV_SHARE_UNIT),
      transferLog(FRQQQ.address, 26_669_720n, 3, ZERO, BLOCKED, 10n * ECV_SHARE_UNIT),
      transferLog(FRQQQ.address, 26_669_720n, 4, ZERO, EXEMPT, 5n * ECV_SHARE_UNIT),
      // BLOCKED_ZERO receives and sends in the same block -> 0 points (must NOT inflate leaderboardBlocked).
      transferLog(FRQQQ.address, 26_669_720n, 5, ZERO, BLOCKED_ZERO, 10n * ECV_SHARE_UNIT),
      transferLog(FRQQQ.address, 26_669_720n, 6, BLOCKED_ZERO, ZERO, 10n * ECV_SHARE_UNIT),
      // frSPY: Alice holds 200, Bob holds 50 (10 queued in vault)
      transferLog(FRSPY.address, 26_669_735n, 0, ZERO, ALICE, 200n * ECV_SHARE_UNIT),
      transferLog(FRSPY.address, 26_669_735n, 1, ZERO, BOB, 60n * ECV_SHARE_UNIT),
      transferLog(FRSPY.address, 26_670_000n, 0, BOB, FRSPY.address, 10n * ECV_SHARE_UNIT),
    ];
    const totalSupply = new Map([
      [FRQQQ.address.toLowerCase(), 190n * ECV_SHARE_UNIT],
      [FRSPY.address.toLowerCase(), 260n * ECV_SHARE_UNIT],
    ]);
    const balances = new Map([
      [`${FRQQQ.address.toLowerCase()}:${ALICE.toLowerCase()}`, 100n * ECV_SHARE_UNIT],
      [`${FRQQQ.address.toLowerCase()}:${FRQQQ.discountHook.toLowerCase()}`, 50n * ECV_SHARE_UNIT],
      [`${FRQQQ.address.toLowerCase()}:${PENDLE_SY_FRQQQ.toLowerCase()}`, 25n * ECV_SHARE_UNIT],
      [`${FRQQQ.address.toLowerCase()}:${BLOCKED.toLowerCase()}`, 10n * ECV_SHARE_UNIT],
      [`${FRQQQ.address.toLowerCase()}:${EXEMPT.toLowerCase()}`, 5n * ECV_SHARE_UNIT],
      [`${FRSPY.address.toLowerCase()}:${ALICE.toLowerCase()}`, 200n * ECV_SHARE_UNIT],
      [`${FRSPY.address.toLowerCase()}:${BOB.toLowerCase()}`, 50n * ECV_SHARE_UNIT],
      [`${FRSPY.address.toLowerCase()}:${FRSPY.address.toLowerCase()}`, 10n * ECV_SHARE_UNIT],
    ]);

    const deps = makeDeps({finalized, logs, totalSupply, balances, excludedVenues: [PENDLE_SY_FRQQQ]});
    const board = await loadEcvVaultLeaderboard(deps, deps.now(), {
      number: finalized,
      timestamp: timeOf(finalized),
      hash: hashOf(finalized),
    });
    expect(board.enabled).toBe(true);
    if (!board.enabled) return;

    expect(board.points.has(ALICE.toLowerCase())).toBe(true);
    expect(board.points.has(BOB.toLowerCase())).toBe(true);
    expect(board.points.has(FRQQQ.discountHook.toLowerCase())).toBe(false);
    expect(board.points.has(PENDLE_SY_FRQQQ.toLowerCase())).toBe(false);
    expect(board.points.has(BLOCKED.toLowerCase())).toBe(false);
    expect(board.points.has(EXEMPT.toLowerCase())).toBe(false);
    // M-4: BLOCKED (points > 0) is counted; BLOCKED_ZERO (0 points) is not.
    expect(board.blocked.has(BLOCKED.toLowerCase())).toBe(true);
    expect(board.blocked.has(BLOCKED_ZERO.toLowerCase())).toBe(false);

    const aliceWire = await loadEcvVaultPoints(getAddress(ALICE), deps);
    expect(aliceWire.enabled).toBe(true);
    if (!aliceWire.enabled) return;
    expect(aliceWire.excluded).toBeUndefined();
    expect(BigInt(aliceWire.totalPoints)).toBe(board.points.get(ALICE.toLowerCase()));
    expect(BigInt(aliceWire.vaults[0].points) + BigInt(aliceWire.vaults[1].points)).toBe(BigInt(aliceWire.totalPoints));

    expect(await loadEcvVaultPoints(getAddress(PENDLE_SY_FRQQQ), deps)).toMatchObject({
      ok: true,
      enabled: true,
      totalPoints: "0",
      excluded: "pooled-venue",
    });
    expect(await loadEcvVaultPoints(getAddress(BLOCKED), deps)).toMatchObject({
      ok: true,
      enabled: true,
      totalPoints: "0",
      excluded: "jurisdiction-blocked",
    });
    expect(await loadEcvVaultPoints(getAddress(EXEMPT), deps)).toMatchObject({
      ok: true,
      enabled: true,
      totalPoints: "0",
      excluded: "protocol-exempt",
    });
  });

  it("H-1: survives 1,000+ zero-value Transfer spam in a single block via eth_getBlockReceipts fallback", async () => {
    const spamBlock = 26_669_750n;
    const finalized = 26_669_800n;
    const spamLogs: RawLog[] = [transferLog(FRQQQ.address, spamBlock, 0, ZERO, ALICE, 50n * ECV_SHARE_UNIT)];
    for (let i = 1; i <= LOG_RESULT_LIMIT; i += 1) {
      spamLogs.push(transferLog(FRQQQ.address, spamBlock, i, BOB, BOB, 0n));
    }
    const deps = makeDeps({
      finalized,
      logs: spamLogs,
      totalSupply: new Map([[FRQQQ.address.toLowerCase(), 50n * ECV_SHARE_UNIT]]),
      balances: new Map([[`${FRQQQ.address.toLowerCase()}:${ALICE.toLowerCase()}`, 50n * ECV_SHARE_UNIT]]),
      onGetLogs: ({address, from, to}, matching) => {
        if (address.toLowerCase() === FRQQQ.address.toLowerCase() && from <= spamBlock && to >= spamBlock) {
          return matching.slice(0, LOG_RESULT_LIMIT);
        }
        return matching;
      },
      onGetBlockReceipts: (bn) => (bn === spamBlock ? [{logs: spamLogs}] : [{logs: []}]),
    });

    const wire = await loadEcvVaultPoints(getAddress(ALICE), deps);
    expect(wire.enabled).toBe(true);
    if (!wire.enabled) return;
    expect(BigInt(wire.totalPoints)).toBeGreaterThan(0n);
    expect(deps.counters.getBlockReceipts).toBeGreaterThanOrEqual(1);
  });

  it("H-2: preserves monotonic history without rescanning when leaderboard requests an earlier targetBlock", async () => {
    const earlier = 26_670_200n;
    const finalized = 26_670_500n;
    const logs = [
      transferLog(FRQQQ.address, 26_669_720n, 0, ZERO, ALICE, 100n * ECV_SHARE_UNIT),
      transferLog(FRQQQ.address, 26_670_300n, 0, ZERO, BOB, 200n * ECV_SHARE_UNIT),
    ];
    const deps = makeDeps({
      finalized,
      logs,
      totalSupply: (addr, bn) => {
        if (addr !== FRQQQ.address.toLowerCase()) return 0n;
        return bn >= 26_670_300n ? 300n * ECV_SHARE_UNIT : 100n * ECV_SHARE_UNIT;
      },
      balances: (addr, holder, bn) => {
        if (addr !== FRQQQ.address.toLowerCase()) return 0n;
        if (holder === ALICE.toLowerCase()) return 100n * ECV_SHARE_UNIT;
        if (holder === BOB.toLowerCase()) return bn >= 26_670_300n ? 200n * ECV_SHARE_UNIT : 0n;
        return 0n;
      },
    });

    // First: wallet endpoint scans forward to `finalized` (26,670,500).
    await loadEcvVaultPoints(getAddress(ALICE), deps);
    const logsAfterWarm = deps.counters.getLogs;

    // Second: leaderboard requests earlier block (26,670,200) -> ZERO extra eth_getLogs rescans, Bob not yet minted!
    const board = await loadEcvVaultLeaderboard(deps, deps.now(), {
      number: earlier,
      timestamp: timeOf(earlier),
      hash: hashOf(earlier),
    });
    expect(deps.counters.getLogs).toBe(logsAfterWarm);
    expect(board.enabled).toBe(true);
    if (!board.enabled) return;
    expect(board.points.has(ALICE.toLowerCase())).toBe(true);
    expect(board.points.has(BOB.toLowerCase())).toBe(false);
  });

  it("H-3: catches dropped historical round-trip logs at intermediate chunk boundary", async () => {
    // 2 chunks: [26,669,715..26,678,714] and [26,678,715..26,681,000].
    // Real chain: Alice minted 100 at 26,669,720, burned at 26,675,000 (chunk 1 boundary supply = 0),
    // re-minted 100 at 26,680,000 (final supply = 100). Flaky RPC drops BOTH the burn and re-mint!
    const finalized = 26_681_000n;
    const deps = makeDeps({
      finalized,
      logs: [transferLog(FRQQQ.address, 26_669_720n, 0, ZERO, ALICE, 100n * ECV_SHARE_UNIT)],
      totalSupply: (addr, bn) => {
        if (addr !== FRQQQ.address.toLowerCase()) return 0n;
        return bn >= 26_675_000n && bn < 26_680_000n ? 0n : 100n * ECV_SHARE_UNIT;
      },
      balances: (addr, holder, bn) => {
        if (addr !== FRQQQ.address.toLowerCase() || holder !== ALICE.toLowerCase()) return 0n;
        return bn >= 26_675_000n && bn < 26_680_000n ? 0n : 100n * ECV_SHARE_UNIT;
      },
    });

    await expect(loadEcvVaultPoints(getAddress(ALICE), deps)).rejects.toThrow(/do not match totalSupply/);
  });

  it("R2-H-1: catches dropped peer-to-peer transfer across intermediate chunk boundary even when totalSupply is unchanged", async () => {
    // 2 chunks: [26,669,715..26,678,714] and [26,678,715..26,681,000].
    // Real chain: Alice holds 100 at 26,669,720, transfers 100 -> Bob at 26,675,000 (unchanged totalSupply=100!),
    // Bob transfers 100 -> Alice at 26,680,000. Flaky RPC drops BOTH peer transfers!
    const finalized = 26_681_000n;
    const deps = makeDeps({
      finalized,
      logs: [transferLog(FRQQQ.address, 26_669_720n, 0, ZERO, ALICE, 100n * ECV_SHARE_UNIT)],
      totalSupply: new Map([[FRQQQ.address.toLowerCase(), 100n * ECV_SHARE_UNIT]]),
      balances: (addr, holder, bn) => {
        if (addr !== FRQQQ.address.toLowerCase()) return 0n;
        const inFlight = bn >= 26_675_000n && bn < 26_680_000n;
        if (holder === ALICE.toLowerCase()) return inFlight ? 0n : 100n * ECV_SHARE_UNIT;
        if (holder === BOB.toLowerCase()) return inFlight ? 100n * ECV_SHARE_UNIT : 0n;
        return 0n;
      },
    });

    await expect(loadEcvVaultPoints(getAddress(ALICE), deps)).rejects.toThrow(/holder balance mismatch/);
  });

  it("H-4: transient getBlock RPC error does not corrupt history with duplicate events on retry", async () => {
    const finalized = 26_670_500n;
    let failedOnce = false;
    const deps = makeDeps({
      finalized,
      logs: [
        transferLog(FRQQQ.address, 26_669_720n, 0, ZERO, ALICE, 100n * ECV_SHARE_UNIT),
        transferLog(FRQQQ.address, 26_669_725n, 0, ZERO, BOB, 50n * ECV_SHARE_UNIT),
      ],
      totalSupply: new Map([[FRQQQ.address.toLowerCase(), 150n * ECV_SHARE_UNIT]]),
      balances: new Map([
        [`${FRQQQ.address.toLowerCase()}:${ALICE.toLowerCase()}`, 100n * ECV_SHARE_UNIT],
        [`${FRQQQ.address.toLowerCase()}:${BOB.toLowerCase()}`, 50n * ECV_SHARE_UNIT],
      ]),
      onGetBlock: (bn) => {
        if (bn === 26_669_725n && !failedOnce) {
          failedOnce = true;
          throw new Error("transient network timeout");
        }
      },
    });

    await expect(loadEcvVaultPoints(getAddress(ALICE), deps)).rejects.toThrow("transient network timeout");
    // Retry must succeed cleanly with zero duplicate-event corruption!
    const wire = await loadEcvVaultPoints(getAddress(ALICE), deps);
    expect(wire.enabled).toBe(true);
    if (wire.enabled) expect(BigInt(wire.totalPoints)).toBeGreaterThan(0n);
  });

  it("scans multi-epoch RateEpochAppended logs and fails closed on count or latest rate mismatch", async () => {
    const finalized = 26_677_000n;
    const baseLogs = [
      epochLog(26_669_700n, 0, 0n, WAD),
      epochLog(26_673_000n, 0, 1n, 2n * WAD),
      transferLog(FRQQQ.address, 26_669_720n, 0, ZERO, ALICE, 10n * ECV_SHARE_UNIT),
    ];
    const totalSupply = new Map([[FRQQQ.address.toLowerCase(), 10n * ECV_SHARE_UNIT]]);
    const balances = new Map([[`${FRQQQ.address.toLowerCase()}:${ALICE.toLowerCase()}`, 10n * ECV_SHARE_UNIT]]);

    const okDeps = makeDeps({finalized, epochCount: 2n, ratePerUnitDay: 2n * WAD, logs: baseLogs, totalSupply, balances});
    const okWire = await loadEcvVaultPoints(getAddress(ALICE), okDeps);
    expect(okWire.enabled).toBe(true);
    if (okWire.enabled) expect(BigInt(okWire.totalPoints)).toBeGreaterThan(0n);

    resetEcvPointsCache();
    // Latest scanned epoch rate (2*WAD) disagrees with PointsModule ratePerUnitDay (3*WAD) -> fail closed.
    const badRateDeps = makeDeps({
      finalized,
      epochCount: 2n,
      ratePerUnitDay: 3n * WAD,
      logs: baseLogs,
      totalSupply,
      balances,
    });
    await expect(loadEcvVaultPoints(getAddress(ALICE), badRateDeps)).rejects.toThrow(/disagreed with PointsModule ratePerUnitDay/);

    resetEcvPointsCache();
    // Epoch count mismatch -> fail closed.
    const badCountDeps = makeDeps({finalized, epochCount: 3n, ratePerUnitDay: 2n * WAD, logs: baseLogs, totalSupply, balances});
    await expect(loadEcvVaultPoints(getAddress(ALICE), badCountDeps)).rejects.toBeInstanceOf(EcvPointsIntegrityError);
  });

  it("fails closed on chainId mismatch, non-exempt vault, non-zero custody, bad blockHash, or pre-deploy finalized block", async () => {
    await expect(
      loadEcvVaultPoints(getAddress(ALICE), makeDeps({chainId: 999999})),
    ).rejects.toThrow(/chainId/);
    resetEcvPointsCache();

    await expect(
      loadEcvVaultPoints(
        getAddress(ALICE),
        makeDeps({vaultExempt: new Map([[FRQQQ.address.toLowerCase(), false], [FRSPY.address.toLowerCase(), true]])}),
      ),
    ).rejects.toThrow(/not protocol-exempt/);
    resetEcvPointsCache();

    await expect(
      loadEcvVaultPoints(
        getAddress(ALICE),
        makeDeps({vaultTracked: new Map([[FRQQQ.address.toLowerCase(), [1n, 0n]]])}),
      ),
    ).rejects.toThrow(/non-zero trackedBalances/);
    resetEcvPointsCache();

    await expect(
      loadEcvVaultPoints(getAddress(ALICE), makeDeps({finalized: 26_669_700n})),
    ).rejects.toBeInstanceOf(EcvPointsNotReadyError);
    resetEcvPointsCache();

    const badHashLog = transferLog(FRQQQ.address, 26_669_720n, 0, ZERO, ALICE, 10n * ECV_SHARE_UNIT, {
      blockHash: hashOf(999_999n),
    });
    await expect(
      loadEcvVaultPoints(
        getAddress(ALICE),
        makeDeps({
          logs: [badHashLog],
          totalSupply: new Map([[FRQQQ.address.toLowerCase(), 10n * ECV_SHARE_UNIT]]),
          balances: new Map([[`${FRQQQ.address.toLowerCase()}:${ALICE.toLowerCase()}`, 10n * ECV_SHARE_UNIT]]),
        }),
      ),
    ).rejects.toThrow(/blockHash disagreed/);
  });

  it("exports canonical Transfer and RateEpochAppended topics", () => {
    expect(TRANSFER_TOPIC).toMatch(/^0x[0-9a-f]{64}$/);
    expect(RATE_EPOCH_TOPIC).toMatch(/^0x[0-9a-f]{64}$/);
  });
});
