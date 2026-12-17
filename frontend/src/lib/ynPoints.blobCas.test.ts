import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {encodeAbiParameters, encodeEventTopics, getAddress, pad, type Address, type Hex, type PublicClient} from "viem";
import {POINTS_HISTORY_ABI} from "@/lib/abi";
import {EXPECTED_CHAIN} from "@/lib/chain";
import {STAGE2_POINTS_MODULE_IMPLEMENTATION} from "@/lib/morphoPoints.server";

const blobMocks = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(),
  del: vi.fn(),
}));

vi.mock("@vercel/blob", () => {
  class BlobPreconditionFailedError extends Error {
    override name = "BlobPreconditionFailedError";
  }
  return {
    BlobPreconditionFailedError,
    get: (...args: unknown[]) => blobMocks.get(...args),
    put: (...args: unknown[]) => blobMocks.put(...args),
    del: (...args: unknown[]) => blobMocks.del(...args),
  };
});

import {BlobPreconditionFailedError} from "@vercel/blob";
import {
  YN_POINTS_ABI,
  YnPointsIntegrityError,
  YnPointsNotReadyError,
  blobYnHistoryStore,
  loadYnVaultPoints,
  resetYnPointsCache,
  type YnHistorySnapshot,
  type YnPointsDeps,
  type YnSnapshotValidationBounds,
} from "@/lib/ynPoints.server";

const ALICE = getAddress("0x1111111111111111111111111111111111111111");
const KEY = "0xfa44cfc6a92794855c8212e3c4f173ca7d39b6d7:26600000:1:0xef80f6b70fd91f162c2f1be533fc1d270cdea9fa:26000000";

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function makeWire(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    key: KEY,
    vaultFromBlock: "26600000",
    epochsScannedTo: "26600050",
    epochs: [{start: "1790000000", ratePerUnitDay: "1000000000000000000"}],
    scannedTo: "26600050",
    events: [
      {
        kind: "deposit",
        blockNumber: "26600010",
        logIndex: 0,
        timestamp: "1790000120",
        owner: ALICE,
        shares: "100",
      },
    ],
    owners: [ALICE.toLowerCase()],
    balances: [[ALICE.toLowerCase(), "100"]],
    ...overrides,
  });
}

function makeSnap(scannedTo = 26_600_050n): YnHistorySnapshot {
  return {
    vaultFromBlock: 26_600_000n,
    epochsScannedTo: scannedTo,
    epochs: [{start: 1_790_000_000n, ratePerUnitDay: 10n ** 18n}],
    scannedTo,
    events: [
      {
        kind: "deposit",
        blockNumber: 26_600_010n,
        logIndex: 0,
        timestamp: 1_790_000_120n,
        owner: ALICE,
        shares: 100n,
      },
    ],
    owners: [ALICE.toLowerCase()],
    balances: [[ALICE.toLowerCase(), 100n]],
  };
}

function makeBounds(finalizedNumber = 26_600_050n): YnSnapshotValidationBounds {
  return {
    finalizedNumber,
    finalizedTimestamp: 1_790_000_000n + (finalizedNumber - 26_000_000n) * 12n,
    maxValidBlock: finalizedNumber + 64n,
    protocolDeploymentBlock: 26_000_000n,
    minFromBlock: 26_600_000n,
  };
}

describe("blobYnHistoryStore CAS & clear invariants", () => {
  const prevToken = process.env.BLOB_READ_WRITE_TOKEN;

  beforeEach(() => {
    process.env.BLOB_READ_WRITE_TOKEN = "test-blob-token";
    resetYnPointsCache();
    blobMocks.get.mockReset();
    blobMocks.put.mockReset();
    blobMocks.del.mockReset();
  });

  afterEach(() => {
    if (prevToken === undefined) delete process.env.BLOB_READ_WRITE_TOKEN;
    else process.env.BLOB_READ_WRITE_TOKEN = prevToken;
  });

  it("fails closed without adopting freshEtag on 412 conflict when getMaxValidBlock throws, so next save still re-enters CAS", async () => {
    const store = blobYnHistoryStore()!;
    blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
    blobMocks.get.mockResolvedValueOnce({
      statusCode: 200,
      blob: {etag: "etag-sibling"},
      stream: streamOf(makeWire({epochsScannedTo: "26600082", scannedTo: "26600082"})),
    });

    const resThrow = await store.save(KEY, makeSnap(26_600_050n), async () => {
      throw new Error("rpc timeout");
    });
    expect(resThrow).toBe(false);
    expect(blobMocks.put).toHaveBeenCalledTimes(1);

    // Next save MUST still send allowOverwrite:false (NOT ifMatch:"etag-sibling"!) so it never clobbers the newer sibling Blob
    blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
    blobMocks.get.mockResolvedValueOnce({
      statusCode: 200,
      blob: {etag: "etag-sibling"},
      stream: streamOf(makeWire({epochsScannedTo: "26600082", scannedTo: "26600082"})),
    });

    const resDeferred = await store.save(KEY, makeSnap(26_600_051n), async () => makeBounds());
    expect(resDeferred).toBe("deferred");
    expect(blobMocks.put).toHaveBeenCalledTimes(2);
    expect(blobMocks.put).toHaveBeenNthCalledWith(
      2,
      "yn-points/history-v1.json",
      expect.any(String),
      expect.objectContaining({allowOverwrite: false}),
    );

    // Deferring to a healthy sibling Blob must NOT mark it clearable: clear() must be a no-op!
    await store.clear!();
    expect(blobMocks.del).not.toHaveBeenCalled();
  });

  it("heals a forged future-cursor Blob on 412 conflict once getValidationBounds succeeds", async () => {
    const store = blobYnHistoryStore()!;
    blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
    blobMocks.get.mockResolvedValueOnce({
      statusCode: 200,
      blob: {etag: "etag-inflated"},
      stream: streamOf(makeWire({epochsScannedTo: "999999999999", scannedTo: "999999999999"})),
    });
    blobMocks.put.mockResolvedValueOnce({etag: "etag-healed"});

    const resHealed = await store.save(KEY, makeSnap(), async () => makeBounds());
    expect(resHealed).toBe(true);
    expect(blobMocks.put).toHaveBeenLastCalledWith(
      "yn-points/history-v1.json",
      expect.any(String),
      expect.objectContaining({allowOverwrite: true, ifMatch: "etag-inflated"}),
    );
  });

  it("fails closed on stream timeout during load() and 412 save() without adopting ETag or clobbering unread Blob", async () => {
    const store = blobYnHistoryStore()!;
    const brokenStream = () =>
      new ReadableStream<Uint8Array>({
        pull() {
          throw new DOMException("timed out", "TimeoutError");
        },
      });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1. Timeout during load() must NOT adopt etag-healthy
      blobMocks.get.mockResolvedValueOnce({
        statusCode: 200,
        blob: {etag: "etag-healthy"},
        stream: brokenStream(),
      });
      expect(await store.load(KEY)).toBeNull();

      // 2. Subsequent save() must send allowOverwrite:false (NOT ifMatch:"etag-healthy"), and a stream timeout on 412 must return false without overwriting!
      blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
      blobMocks.get.mockResolvedValueOnce({
        statusCode: 200,
        blob: {etag: "etag-healthy"},
        stream: brokenStream(),
      });
      expect(await store.save(KEY, makeSnap(), async () => makeBounds())).toBe(false);
      expect(blobMocks.put).toHaveBeenCalledTimes(1);
      expect(blobMocks.put).toHaveBeenNthCalledWith(
        1,
        "yn-points/history-v1.json",
        expect.any(String),
        expect.objectContaining({allowOverwrite: false}),
      );
    } finally {
      errSpy.mockRestore();
    }
  });

  it("aborts 412 conflict retry when isCurrent() turns false so a dropped history never resurrects a deleted Blob", async () => {
    const store = blobYnHistoryStore()!;
    let current = true;
    blobMocks.put.mockImplementationOnce(async () => {
      current = false; // simulate concurrent dropHistory + clear() while initial put was in flight
      throw new BlobPreconditionFailedError();
    });
    blobMocks.get.mockResolvedValueOnce(null);

    const saved = await store.save(KEY, makeSnap(), async () => makeBounds(), () => current);
    expect(saved).toBe(false);
    expect(blobMocks.put).toHaveBeenCalledTimes(1);
    expect(blobMocks.get).not.toHaveBeenCalled();
  });

  it("rejects legacy v4 'surplus' event kind in persisted Blob snapshots during load()", async () => {
    const store = blobYnHistoryStore()!;
    blobMocks.get.mockResolvedValueOnce({
      statusCode: 200,
      blob: {etag: "etag-legacy-surplus"},
      stream: streamOf(
        makeWire({
          events: [
            {
              kind: "deposit",
              blockNumber: "26600010",
              logIndex: 0,
              timestamp: "1790000120",
              owner: ALICE,
              shares: "100",
            },
            {
              kind: "surplus",
              blockNumber: "26600020",
              logIndex: 0,
              timestamp: "1790000240",
              owner: ALICE,
              shares: "10",
            },
          ],
          balances: [[ALICE.toLowerCase(), "90"]],
        }),
      ),
    });
    expect(await store.load(KEY)).toBeNull();
  });

  it("overwrites a remote Blob with valid header cursors but corrupt body on 412 conflict", async () => {
    const store = blobYnHistoryStore()!;
    blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
    blobMocks.get.mockResolvedValueOnce({
      statusCode: 200,
      blob: {etag: "etag-corrupt-body"},
      // Valid header cursors at 26600050, but empty epochs array (inconsistent body)
      stream: streamOf(makeWire({epochs: []})),
    });
    blobMocks.put.mockResolvedValueOnce({etag: "etag-clean"});

    const saved = await store.save(KEY, makeSnap(), async () => makeBounds());
    expect(saved).toBe(true);
    expect(blobMocks.put).toHaveBeenCalledTimes(2);
    expect(blobMocks.put).toHaveBeenLastCalledWith(
      "yn-points/history-v1.json",
      expect.any(String),
      expect.objectContaining({ifMatch: "etag-corrupt-body"}),
    );
  });

  it("never calls unguarded delBlob when ETag is absent and retains ETag on transient clear() failure", async () => {
    const store = blobYnHistoryStore()!;
    // No observed ETag yet -> clear() must be a no-op
    await store.clear!();
    expect(blobMocks.del).not.toHaveBeenCalled();

    // Load observes E1
    blobMocks.get.mockResolvedValueOnce({
      statusCode: 200,
      blob: {etag: "E1"},
      stream: streamOf(makeWire()),
    });
    expect(await store.load(KEY)).not.toBeNull();

    // Transient clear() failure retains E1 so the subsequent clean save overwrites E1 via ifMatch
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      blobMocks.del.mockRejectedValueOnce(new Error("transient 500"));
      await store.clear!();
      expect(blobMocks.del).toHaveBeenCalledWith("yn-points/history-v1.json", expect.objectContaining({ifMatch: "E1"}));

      blobMocks.put.mockResolvedValueOnce({etag: "E2"});
      expect(await store.save(KEY, makeSnap())).toBe(true);
      expect(blobMocks.put).toHaveBeenCalledWith(
        "yn-points/history-v1.json",
        expect.any(String),
        expect.objectContaining({allowOverwrite: true, ifMatch: "E1"}),
      );
    } finally {
      errSpy.mockRestore();
    }
  });

  function makeIntegratedHarness(opts: {corruptTotalAtCall: number; vault?: Address; finalized?: bigint}) {
    const VAULT = opts.vault ?? getAddress("0xfA44Cfc6A92794855c8212E3C4f173cA7d39B6d7");
    const DEPLOY = 26_000_000n;
    const FROM = 26_600_000n;
    const FINALIZED = opts.finalized ?? 26_600_050n;
    const SIBLING_BLOCK = FINALIZED + 32n;
    const CONTRACTS_FIX = {
      usdc: getAddress("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"),
      usdfr: getAddress("0xcC07e7c4E5E35AFFD47b351E420A22C667D7f83d"),
      susdfr: getAddress("0xAF559d1D59B33ca4b950AB2091372Af8a773E234"),
      controller: getAddress("0x50aC018eb6400F247ffe0fa7F1D4e0e900CdB47C"),
      queue: getAddress("0xa3a91Cf083B76bCc1a963C81A2977c8F7350d1f8"),
      points: getAddress("0xEf80F6b70Fd91f162C2f1BE533fc1d270Cdea9fA"),
      compliance: getAddress("0x1f9491817a039A0Cc9781994F7B9E507ebAee062"),
      reserves: getAddress("0x8317736611B542DDb4A820fE344b621A904BdD48"),
    };
    const hex = (n: bigint) => `0x${n.toString(16)}` as Hex;
    const hashOf = (n: bigint) => pad(hex(n), {size: 32});
    const timeOf = (n: bigint) => 1_790_000_000n + (n - DEPLOY) * 12n;

    const epochLog = {
      address: CONTRACTS_FIX.points,
      topics: encodeEventTopics({abi: POINTS_HISTORY_ABI, eventName: "RateEpochAppended", args: {index: 0n}}) as Hex[],
      data: encodeAbiParameters([{type: "uint256"}, {type: "uint32"}, {type: "uint32"}], [10n ** 18n, 30_000, 50_000]),
      blockNumber: hex(DEPLOY),
      blockHash: hashOf(DEPLOY),
      logIndex: "0x0" as Hex,
      transactionHash: hashOf(DEPLOY + 1n),
    };
    const depLog = {
      address: VAULT,
      topics: encodeEventTopics({abi: YN_POINTS_ABI, eventName: "Deposited", args: {depositor: ALICE}}) as Hex[],
      data: encodeAbiParameters([{type: "uint256"}, {type: "uint256"}, {type: "uint256"}], [1n, 1n, 100n]),
      blockNumber: hex(FROM + 10n),
      blockHash: hashOf(FROM + 10n),
      logIndex: "0x0" as Hex,
      transactionHash: hashOf(FROM + 11n),
    };

    let clock = 1_000_000;
    let totalCalls = 0;
    const readContract = async (req: {address: Address; functionName: string; args?: readonly unknown[]; blockNumber?: bigint}) => {
      const addr = req.address.toLowerCase();
      if (addr === VAULT.toLowerCase()) {
        switch (req.functionName) {
          case "usdc": return CONTRACTS_FIX.usdc;
          case "usdfr": return CONTRACTS_FIX.usdfr;
          case "susdfr": return CONTRACTS_FIX.susdfr;
          case "controller": return CONTRACTS_FIX.controller;
          case "queue": return CONTRACTS_FIX.queue;
          case "compliance": return CONTRACTS_FIX.compliance;
          case "reserves": return CONTRACTS_FIX.reserves;
          case "totalActiveShares":
            totalCalls += 1;
            if (totalCalls === opts.corruptTotalAtCall) return 999n;
            return (req.blockNumber ?? FINALIZED) >= FROM + 10n ? 100n : 0n;
          case "users": {
            const who = String(req.args?.[0] ?? "").toLowerCase();
            const bal = who === ALICE.toLowerCase() && (req.blockNumber ?? FINALIZED) >= FROM + 10n ? 100n : 0n;
            return [bal, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, false] as const;
          }
        }
      }
      if (addr === CONTRACTS_FIX.susdfr.toLowerCase()) return CONTRACTS_FIX.points;
      if (addr === CONTRACTS_FIX.compliance.toLowerCase()) {
        const who = String(req.args?.[0] ?? "").toLowerCase();
        if (req.functionName === "isProtocolExempt") return who === VAULT.toLowerCase();
        return false;
      }
      if (addr === CONTRACTS_FIX.points.toLowerCase()) {
        if (req.functionName === "trackedBalances") return [0n, 0n] as const;
        if (req.functionName === "pointsOfWallet") return 0n;
        if (req.functionName === "rateEpochCount") return 1n;
      }
      throw new Error(`unexpected ${req.functionName}`);
    };
    const deps: YnPointsDeps = {
      client: {
        getChainId: async () => EXPECTED_CHAIN.id,
        getBlock: async ({blockTag, blockNumber}: {blockTag?: string; blockNumber?: bigint}) => {
          const n = blockTag === "finalized" ? FINALIZED : (blockNumber ?? FINALIZED);
          return {number: n, hash: hashOf(n), timestamp: timeOf(n)};
        },
        getCode: async ({blockNumber}: {blockNumber?: bigint}) => ((blockNumber ?? FINALIZED) >= FROM ? ("0x6080" as Hex) : ("0x" as Hex)),
        getStorageAt: async () => pad(STAGE2_POINTS_MODULE_IMPLEMENTATION, {size: 32}),
        readContract,
        multicall: async ({contracts, blockNumber}: {contracts: Array<{address: Address; functionName: string; args?: readonly unknown[]}>; blockNumber?: bigint}) =>
          Promise.all(contracts.map((c) => readContract({...c, blockNumber}))),
        request: async ({method, params}: {method: string; params: unknown[]}) => {
          if (method === "eth_getLogs") {
            const f = params[0] as {address: Address; fromBlock: Hex; toBlock: Hex};
            const from = BigInt(f.fromBlock);
            const to = BigInt(f.toBlock);
            const list = f.address.toLowerCase() === CONTRACTS_FIX.points.toLowerCase() ? [epochLog] : [depLog];
            return list.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to);
          }
          throw new Error(`unexpected ${method}`);
        },
      } as unknown as PublicClient,
      config: {vault: VAULT, fromBlock: FROM, hasExplicitFromBlock: true},
      contracts: CONTRACTS_FIX,
      protocolDeploymentBlock: DEPLOY,
      now: () => clock,
      snapshotStore: blobYnHistoryStore()!,
    };
    const siblingWire = makeWire({
      epochsScannedTo: SIBLING_BLOCK.toString(),
      scannedTo: SIBLING_BLOCK.toString(),
      epochs: [{start: timeOf(DEPLOY).toString(), ratePerUnitDay: (10n ** 18n).toString()}],
      events: [{kind: "deposit", blockNumber: (FROM + 10n).toString(), logIndex: 0, timestamp: timeOf(FROM + 10n).toString(), owner: ALICE, shares: "100"}],
    });
    return {
      deps,
      siblingWire,
      advanceClock: (ms: number) => {
        clock += ms;
      },
    };
  }

  it("clears observedBlobEtag on dropHistory when protecting an untouched withinSkew sibling Blob so post-backoff rebuild never clobbers it", async () => {
    const {deps, siblingWire, advanceClock} = makeIntegratedHarness({corruptTotalAtCall: 1});

    // 1. Lagging replica loads healthy withinSkew sibling Blob "E_sibling", then hits local RPC integrity mismatch -> dropHistory, NO delBlob!
    blobMocks.get.mockResolvedValueOnce({statusCode: 200, blob: {etag: "E_sibling"}, stream: streamOf(siblingWire)});
    await expect(loadYnVaultPoints(ALICE, deps)).rejects.toThrow(YnPointsIntegrityError);
    expect(blobMocks.del).not.toHaveBeenCalled();

    // 2. Advance past REBUILD_BACKOFF_MS (60s): rebuild H2 must send allowOverwrite:false (NEVER ifMatch:"E_sibling"), hit 412, and defer cleanly!
    advanceClock(65_000);
    blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
    blobMocks.get.mockResolvedValueOnce({statusCode: 200, blob: {etag: "E_sibling"}, stream: streamOf(siblingWire)});
    const recovered = await loadYnVaultPoints(ALICE, deps);
    expect(recovered).toMatchObject({enabled: true, activeShares: "100"});
    expect(blobMocks.put).toHaveBeenCalledTimes(1);
    expect(blobMocks.put).toHaveBeenCalledWith(
      "yn-points/history-v1.json",
      expect.any(String),
      expect.objectContaining({allowOverwrite: false}),
    );
  });

  it("clears observedBlobEtag on dropHistory after a 412 deferred save so post-backoff rebuild never clobbers the sibling Blob", async () => {
    // Call 1 is reconcileAt inside buildSnapshot (succeeds -> persistHistorySnapshot runs -> 412 deferred);
    // Call 2 is post-snapshot wallet read in loadYnVaultPoints (mismatches -> dropHistory, NO delBlob!).
    const {deps, siblingWire, advanceClock} = makeIntegratedHarness({corruptTotalAtCall: 2});

    // 1. Cold scan finds no Blob -> reconciles -> persistHistorySnapshot hits 412 -> reads newer sibling "E_sibling" -> returns "deferred".
    //    Then post-snapshot wallet read hits local RPC mismatch -> dropHistory() with clearableBlobEtag===null -> MUST clear observedBlobEtag and NOT call delBlob.
    blobMocks.get.mockResolvedValueOnce(null);
    blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
    blobMocks.get.mockResolvedValueOnce({statusCode: 200, blob: {etag: "E_sibling"}, stream: streamOf(siblingWire)});
    await expect(loadYnVaultPoints(ALICE, deps)).rejects.toThrow(YnPointsIntegrityError);
    expect(blobMocks.del).not.toHaveBeenCalled();

    // 2. Advance past REBUILD_BACKOFF_MS (60s): rebuild H2 must send allowOverwrite:false (NEVER ifMatch:"E_sibling"), hit 412, and defer cleanly!
    advanceClock(65_000);
    blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
    blobMocks.get.mockResolvedValueOnce({statusCode: 200, blob: {etag: "E_sibling"}, stream: streamOf(siblingWire)});
    const recovered = await loadYnVaultPoints(ALICE, deps);
    expect(recovered).toMatchObject({enabled: true, activeShares: "100"});
    expect(blobMocks.put).toHaveBeenCalledTimes(2);
    expect(blobMocks.put).toHaveBeenNthCalledWith(
      2,
      "yn-points/history-v1.json",
      expect.any(String),
      expect.objectContaining({allowOverwrite: false}),
    );
  });

  it("deletes a zombie Blob by its returned ETag and does not adopt it if isCurrent() turns false while put is in flight", async () => {
    const store = blobYnHistoryStore()!;
    // 1. Seed initial E1
    blobMocks.put.mockResolvedValueOnce({etag: "E1"});
    expect(await store.save(KEY, makeSnap(26_600_050n), async () => makeBounds(), () => true)).toBe(true);

    // 2. Concurrent dropHistory flips current=false while attemptPut("E1") commits "E_zombie" on the server
    let current = true;
    blobMocks.put.mockImplementationOnce(async () => {
      current = false;
      return {etag: "E_zombie"};
    });
    blobMocks.del.mockResolvedValueOnce(undefined);

    const saved = await store.save(KEY, makeSnap(26_600_055n), async () => makeBounds(), () => current);
    expect(saved).toBe(false);
    expect(blobMocks.del).toHaveBeenCalledTimes(1);
    expect(blobMocks.del).toHaveBeenCalledWith(
      "yn-points/history-v1.json",
      expect.objectContaining({ifMatch: "E_zombie"}),
    );

    // 3. Subsequent clear() must be a no-op (neither E1 nor E_zombie retained) and next save must use allowOverwrite:false
    await store.clear!();
    expect(blobMocks.del).toHaveBeenCalledTimes(1);

    blobMocks.put.mockResolvedValueOnce({etag: "E_fresh"});
    expect(await store.save(KEY, makeSnap(26_600_060n), async () => makeBounds(), () => true)).toBe(true);
    expect(blobMocks.put).toHaveBeenLastCalledWith(
      "yn-points/history-v1.json",
      expect.any(String),
      expect.objectContaining({allowOverwrite: false}),
    );
  });

  it("also deletes a zombie Blob on 412-retry put if isCurrent() turns false while the retry put is in flight", async () => {
    const store = blobYnHistoryStore()!;
    let current = true;
    blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
    blobMocks.get.mockResolvedValueOnce({
      statusCode: 200,
      blob: {etag: "E_corrupt"},
      stream: streamOf(makeWire({epochs: []})),
    });
    blobMocks.put.mockImplementationOnce(async () => {
      current = false;
      return {etag: "E_retry_zombie"};
    });
    blobMocks.del.mockResolvedValueOnce(undefined);

    const saved = await store.save(KEY, makeSnap(26_600_050n), async () => makeBounds(), () => current);
    expect(saved).toBe(false);
    expect(blobMocks.del).toHaveBeenCalledWith(
      "yn-points/history-v1.json",
      expect.objectContaining({ifMatch: "E_retry_zombie"}),
    );
    await store.clear!();
    expect(blobMocks.del).toHaveBeenCalledTimes(1);
  });

  it("retains E_zombie on transient non-412 zombie cleanup failure so rebuild overwrites it, and clears on 412", async () => {
    const store = blobYnHistoryStore()!;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Transient 500 during zombie cleanup retains E_zombie so the clean rebuild overwrites it via ifMatch
      let current = true;
      blobMocks.put.mockImplementationOnce(async () => {
        current = false;
        return {etag: "E_zombie_500"};
      });
      blobMocks.del.mockRejectedValueOnce(new Error("transient 500"));
      expect(await store.save(KEY, makeSnap(26_600_050n), async () => makeBounds(), () => current)).toBe(false);

      blobMocks.put.mockResolvedValueOnce({etag: "E_healed"});
      expect(await store.save(KEY, makeSnap(26_600_050n), async () => makeBounds(), () => true)).toBe(true);
      expect(blobMocks.put).toHaveBeenLastCalledWith(
        "yn-points/history-v1.json",
        expect.any(String),
        expect.objectContaining({allowOverwrite: true, ifMatch: "E_zombie_500"}),
      );

      // 412 during zombie cleanup means a sibling already replaced E_zombie -> do NOT retain E_zombie
      let current2 = true;
      blobMocks.put.mockImplementationOnce(async () => {
        current2 = false;
        return {etag: "E_zombie_412"};
      });
      blobMocks.del.mockRejectedValueOnce(new BlobPreconditionFailedError());
      expect(await store.save(KEY, makeSnap(26_600_055n), async () => makeBounds(), () => current2)).toBe(false);

      blobMocks.put.mockResolvedValueOnce({etag: "E_after_412"});
      expect(await store.save(KEY, makeSnap(26_600_055n), async () => makeBounds(), () => true)).toBe(true);
      expect(blobMocks.put).toHaveBeenLastCalledWith(
        "yn-points/history-v1.json",
        expect.any(String),
        expect.objectContaining({allowOverwrite: false}),
      );
    } finally {
      errSpy.mockRestore();
    }
  });

  it("synchronously updates Blob ownership via onBlobOwnership when commitPut replaces a sibling Blob", async () => {
    const store = blobYnHistoryStore()!;
    const ownershipEvents: boolean[] = [];

    // 1. 412 deferred sets owned=false synchronously
    blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
    blobMocks.get.mockResolvedValueOnce({
      statusCode: 200,
      blob: {etag: "E_sib"},
      stream: streamOf(makeWire({epochsScannedTo: "26600080", scannedTo: "26600080"})),
    });
    expect(
      await store.save(KEY, makeSnap(26_600_050n), async () => makeBounds(26_600_050n), () => true, (owned) => {
        ownershipEvents.push(owned);
      }),
    ).toBe("deferred");
    expect(ownershipEvents).toEqual([false]);

    // 2. Advancing past E_sib and committing E_ours invokes onBlobOwnership(true) synchronously inside commitPut
    let ownedAtPutResolve = false;
    blobMocks.put.mockResolvedValueOnce({etag: "E_ours"});
    const putPromise = store.save(KEY, makeSnap(26_600_090n), async () => makeBounds(26_600_090n), () => true, (owned) => {
      ownershipEvents.push(owned);
      ownedAtPutResolve = owned;
    });
    expect(await putPromise).toBe(true);
    expect(ownedAtPutResolve).toBe(true);
    expect(ownershipEvents).toEqual([false, true]);

    // 3. clear() immediately deletes E_ours via ifMatch
    blobMocks.del.mockResolvedValueOnce(undefined);
    await store.clear!();
    expect(blobMocks.del).toHaveBeenCalledWith("yn-points/history-v1.json", expect.objectContaining({ifMatch: "E_ours"}));
  });

  it("heals Blobs with future timestamps within finalized or sub-floor epochsScannedTo on 412 conflict", async () => {
    const store = blobYnHistoryStore()!;

    // 1. Future epoch timestamp within finalizedNumber -> untrusted -> overwritten via ifMatch
    blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
    blobMocks.get.mockResolvedValueOnce({
      statusCode: 200,
      blob: {etag: "E_future_ts"},
      stream: streamOf(
        makeWire({
          epochsScannedTo: "26600050",
          scannedTo: "26600050",
          epochs: [{start: "9999999999999", ratePerUnitDay: "1000000000000000000"}],
        }),
      ),
    });
    blobMocks.put.mockResolvedValueOnce({etag: "E_healed_ts"});
    expect(await store.save(KEY, makeSnap(26_600_050n), async () => makeBounds(26_600_050n))).toBe(true);
    expect(blobMocks.put).toHaveBeenLastCalledWith(
      "yn-points/history-v1.json",
      expect.any(String),
      expect.objectContaining({allowOverwrite: true, ifMatch: "E_future_ts"}),
    );

    // 2. Sub-floor epochsScannedTo (< protocolDeploymentBlock) even with scannedTo ahead within skew -> untrusted -> overwritten
    blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
    blobMocks.get.mockResolvedValueOnce({
      statusCode: 200,
      blob: {etag: "E_subfloor"},
      stream: streamOf(
        makeWire({
          epochsScannedTo: "1",
          scannedTo: "26600080",
        }),
      ),
    });
    blobMocks.put.mockResolvedValueOnce({etag: "E_healed_subfloor"});
    expect(await store.save(KEY, makeSnap(26_600_050n), async () => makeBounds(26_600_050n))).toBe(true);
    expect(blobMocks.put).toHaveBeenLastCalledWith(
      "yn-points/history-v1.json",
      expect.any(String),
      expect.objectContaining({allowOverwrite: true, ifMatch: "E_subfloor"}),
    );
  });

  it("resets skipHistorySnapshotUntilVerified and uncleared ETags across post-dropHistory key transitions", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1. Key1 saves E_key1, then hits post-snapshot integrity mismatch while clear() fails transiently (leaving E_key1 + skipHistorySnapshotUntilVerified=true + history=null)
      const {deps: deps1, advanceClock: advance1} = makeIntegratedHarness({corruptTotalAtCall: 2, finalized: 26_600_050n});
      blobMocks.get.mockResolvedValueOnce(null);
      blobMocks.put.mockResolvedValueOnce({etag: "E_key1"});
      blobMocks.del.mockRejectedValueOnce(new Error("transient clear 500"));
      await expect(loadYnVaultPoints(ALICE, deps1)).rejects.toThrow(YnPointsIntegrityError);
      expect(blobMocks.del).toHaveBeenCalledWith("yn-points/history-v1.json", expect.objectContaining({ifMatch: "E_key1"}));

      // 2. After 60s backoff, switch to Key2 (history === null!): MUST reset skipHistorySnapshotUntilVerified (calls load!) and MUST NOT leak E_key1
      advance1(65_000);
      const VAULT2 = getAddress("0x4444444444444444444444444444444444444444");
      const {deps: deps2Base} = makeIntegratedHarness({corruptTotalAtCall: 99, vault: VAULT2, finalized: 26_600_050n});
      const deps2: YnPointsDeps = {...deps2Base, now: deps1.now};
      blobMocks.get.mockResolvedValueOnce(null);
      blobMocks.put.mockResolvedValueOnce({etag: "E_key2"});
      const ans = await loadYnVaultPoints(ALICE, deps2);
      expect(ans).toMatchObject({enabled: true, activeShares: "100"});
      // load() was actually called for Key2 (get called twice total: once for Key1, once for Key2)
      expect(blobMocks.get).toHaveBeenCalledTimes(2);
      expect(blobMocks.put).toHaveBeenLastCalledWith(
        "yn-points/history-v1.json",
        expect.any(String),
        expect.objectContaining({allowOverwrite: false}),
      );
    } finally {
      errSpy.mockRestore();
    }
  });

  it("clears walletAnswerInFlight and aborts in-flight wallet reads with YnPointsNotReadyError when history is dropped", async () => {
    const BOB = getAddress("0x5555555555555555555555555555555555555555");
    const {deps: baseDeps} = makeIntegratedHarness({corruptTotalAtCall: 99, finalized: 26_600_050n});

    // Warm snapshot cleanly first
    blobMocks.get.mockResolvedValueOnce(null);
    blobMocks.put.mockResolvedValueOnce({etag: "E_warm"});
    const warm = await loadYnVaultPoints(ALICE, baseDeps, undefined, {useWalletCache: false});
    expect(warm).toMatchObject({enabled: true, activeShares: "100"});

    // Now pause Alice's post-snapshot multicall while Bob's post-snapshot read returns a mismatch and drops history
    let releaseAlice!: () => void;
    const alicePaused = new Promise<void>((r) => {
      releaseAlice = r;
    });
    let aliceInMulticall!: () => void;
    const aliceEntered = new Promise<void>((r) => {
      aliceInMulticall = r;
    });
    const baseMulticall = baseDeps.client.multicall;
    const racingDeps: YnPointsDeps = {
      ...baseDeps,
      client: {
        ...baseDeps.client,
        multicall: async (req: {contracts: Array<{address: Address; functionName: string; args?: readonly unknown[]}>; blockNumber?: bigint}) => {
          const isAlice = req.contracts.some((c) => c.functionName === "users" && String(c.args?.[0] ?? "").toLowerCase() === ALICE.toLowerCase());
          const isBob = req.contracts.some((c) => c.functionName === "users" && String(c.args?.[0] ?? "").toLowerCase() === BOB.toLowerCase());
          if (isAlice) {
            aliceInMulticall();
            await alicePaused;
            return (baseMulticall as (r: unknown) => Promise<unknown>)(req);
          }
          if (isBob) {
            // Return mismatched totalActiveShares (999n) for Bob to trigger dropHistory(deps, H1)
            return [[0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false, false], 999n, false, false];
          }
          return (baseMulticall as (r: unknown) => Promise<unknown>)(req);
        },
      } as unknown as PublicClient,
    };

    // Start Alice (cached in-flight) and wait until she's inside post-snapshot multicall
    const aliceReq = loadYnVaultPoints(ALICE, racingDeps, undefined, {useWalletCache: true});
    await aliceEntered;

    // Bob hits integrity failure -> drops history & clears walletAnswerInFlight
    blobMocks.del.mockResolvedValueOnce(undefined);
    await expect(loadYnVaultPoints(BOB, racingDeps, undefined, {useWalletCache: true})).rejects.toThrow(
      YnPointsIntegrityError,
    );

    // Follow-up Alice request after drop must NOT coalesce onto Alice's stale in-flight promise -> fails immediately with YnPointsNotReadyError
    await expect(loadYnVaultPoints(ALICE, racingDeps, undefined, {useWalletCache: true})).rejects.toThrow(
      YnPointsNotReadyError,
    );

    // Release original Alice multicall -> must ALSO abort with YnPointsNotReadyError instead of returning dropped-history points
    releaseAlice();
    await expect(aliceReq).rejects.toThrow(YnPointsNotReadyError);
  });

  it("resets Blob ETag and remote cursors across historyKey changes and failed load() calls", async () => {
    const {deps: deps1} = makeIntegratedHarness({corruptTotalAtCall: 99, finalized: 26_600_050n});

    // 1. Key1 cold scan writes E_key1 at block 26_600_050n (setting observedRemote*=26_600_050n, ETag="E_key1")
    blobMocks.get.mockResolvedValueOnce(null);
    blobMocks.put.mockResolvedValueOnce({etag: "E_key1"});
    const first = await loadYnVaultPoints(ALICE, deps1);
    expect(first).toMatchObject({enabled: true, activeShares: "100"});
    expect(blobMocks.put).toHaveBeenCalledTimes(1);

    // 2. Switch to Key2 at a LOWER finalized block (26_600_040n < 26_600_050n) without resetYnPointsCache():
    //    observedRemote* must have been reset so Key2 still saves, and ETag must be cleared so put uses allowOverwrite:false (not ifMatch:"E_key1")!
    const VAULT2 = getAddress("0x2222222222222222222222222222222222222222");
    const {deps: deps2} = makeIntegratedHarness({corruptTotalAtCall: 99, vault: VAULT2, finalized: 26_600_040n});
    blobMocks.get.mockResolvedValueOnce({statusCode: 200, blob: {etag: "E_key1"}, stream: streamOf(makeWire())});
    blobMocks.put.mockResolvedValueOnce({etag: "E_key2"});
    const second = await loadYnVaultPoints(ALICE, deps2);
    expect(second).toMatchObject({enabled: true, activeShares: "100"});
    expect(blobMocks.put).toHaveBeenCalledTimes(2);
    expect(blobMocks.put).toHaveBeenNthCalledWith(
      2,
      "yn-points/history-v1.json",
      expect.any(String),
      expect.objectContaining({allowOverwrite: false}),
    );

    // 3. Switch to Key3 whose local RPC mismatches: MUST NOT delete Key2's E_key2!
    const VAULT3 = getAddress("0x3333333333333333333333333333333333333333");
    const {deps: deps3} = makeIntegratedHarness({corruptTotalAtCall: 1, vault: VAULT3, finalized: 26_600_040n});
    blobMocks.get.mockResolvedValueOnce({statusCode: 200, blob: {etag: "E_key2"}, stream: streamOf(makeWire())});
    await expect(loadYnVaultPoints(ALICE, deps3)).rejects.toThrow(YnPointsIntegrityError);
    expect(blobMocks.del).not.toHaveBeenCalled();

    // 4. Direct failed load() clears a previously observed ETag so subsequent save uses allowOverwrite:false
    const store = blobYnHistoryStore()!;
    blobMocks.put.mockResolvedValueOnce({etag: "E_prev"});
    expect(await store.save(KEY, makeSnap())).toBe(true);
    blobMocks.get.mockResolvedValueOnce({statusCode: 200, blob: {etag: "E_other"}, stream: streamOf(makeWire({key: "other-key"}))});
    expect(await store.load(KEY)).toBeNull();
    blobMocks.put.mockResolvedValueOnce({etag: "E_after_failed_load"});
    expect(await store.save(KEY, makeSnap())).toBe(true);
    expect(blobMocks.put).toHaveBeenLastCalledWith(
      "yn-points/history-v1.json",
      expect.any(String),
      expect.objectContaining({allowOverwrite: false}),
    );
  });

  it("fails closed on 412 conflict against oversized, future-version, or corrupt-JSON Blobs without clobbering or retaining stale ETags", async () => {
    const store = blobYnHistoryStore()!;
    // Seed initial owned ETag E_init
    blobMocks.put.mockResolvedValueOnce({etag: "E_init"});
    expect(await store.save(KEY, makeSnap(26_600_050n))).toBe(true);

    // 1. Future schema version: 2 on 412 -> must NOT overwrite and must clear superseded E_init
    blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
    blobMocks.get.mockResolvedValueOnce({
      statusCode: 200,
      blob: {etag: "E_v2"},
      stream: streamOf(makeWire({version: 2})),
    });
    expect(await store.save(KEY, makeSnap(26_600_055n), async () => makeBounds())).toBe(false);
    expect(blobMocks.put).toHaveBeenCalledTimes(2);

    // 2. Oversized (> 4 MiB) unread Blob on 412 -> next put MUST use allowOverwrite:false (not stale E_init) and fail closed
    blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
    blobMocks.get.mockResolvedValueOnce({
      statusCode: 200,
      blob: {etag: "E_huge"},
      stream: streamOf("x".repeat(4 * 1024 * 1024 + 64)),
    });
    expect(await store.save(KEY, makeSnap(26_600_056n), async () => makeBounds())).toBe(false);
    expect(blobMocks.put).toHaveBeenNthCalledWith(
      3,
      "yn-points/history-v1.json",
      expect.any(String),
      expect.objectContaining({allowOverwrite: false}),
    );

    // 3. Unparseable JSON on 412 -> fail closed without overwriting
    blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
    blobMocks.get.mockResolvedValueOnce({
      statusCode: 200,
      blob: {etag: "E_trunc"},
      stream: streamOf("{truncated"),
    });
    expect(await store.save(KEY, makeSnap(26_600_057n), async () => makeBounds())).toBe(false);
    expect(blobMocks.put).toHaveBeenCalledTimes(4);

    // 4. Legacy v4 "surplus" Blob under a prior valid v1 historyKey on 412 -> heals across key transition!
    const PRIOR_KEY =
      "0x1234567890abcdef1234567890abcdef12345678:26500000:1:0xef80f6b70fd91f162c2f1be533fc1d270cdea9fa:26000000";
    blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
    blobMocks.get.mockResolvedValueOnce({
      statusCode: 200,
      blob: {etag: "E_legacy_v4_prior_key"},
      stream: streamOf(
        makeWire({
          key: PRIOR_KEY,
          events: [
            {
              kind: "deposit",
              blockNumber: "26600010",
              logIndex: 0,
              timestamp: "1790000120",
              owner: ALICE,
              shares: "100",
            },
            {
              kind: "surplus",
              blockNumber: "26600020",
              logIndex: 0,
              timestamp: "1790000240",
              owner: ALICE,
              shares: "10",
            },
          ],
          balances: [[ALICE.toLowerCase(), "90"]],
        }),
      ),
    });
    blobMocks.put.mockResolvedValueOnce({etag: "E_v5_healed"});
    expect(await store.save(KEY, makeSnap(26_600_058n), async () => makeBounds())).toBe(true);
    expect(blobMocks.put).toHaveBeenLastCalledWith(
      "yn-points/history-v1.json",
      expect.any(String),
      expect.objectContaining({allowOverwrite: true, ifMatch: "E_legacy_v4_prior_key"}),
    );
  });

  it("resets observedBlobEtag when clear() runs with clearableBlobEtag === null so subsequent saves cannot regress a sibling Blob", async () => {
    const store = blobYnHistoryStore()!;
    // Defer to newer sibling E_sib (sets observedBlobEtag="E_sib", clearableBlobEtag=null)
    blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
    blobMocks.get.mockResolvedValueOnce({
      statusCode: 200,
      blob: {etag: "E_sib"},
      stream: streamOf(makeWire({epochsScannedTo: "26600080", scannedTo: "26600080"})),
    });
    expect(await store.save(KEY, makeSnap(26_600_050n), async () => makeBounds())).toBe("deferred");

    // clear() must NOT delete E_sib, AND must reset observedBlobEtag so the next save uses allowOverwrite:false
    await store.clear!();
    expect(blobMocks.del).not.toHaveBeenCalled();

    blobMocks.put.mockRejectedValueOnce(new BlobPreconditionFailedError());
    blobMocks.get.mockResolvedValueOnce({
      statusCode: 200,
      blob: {etag: "E_sib"},
      stream: streamOf(makeWire({epochsScannedTo: "26600080", scannedTo: "26600080"})),
    });
    expect(await store.save(KEY, makeSnap(26_600_051n), async () => makeBounds())).toBe("deferred");
    expect(blobMocks.put).toHaveBeenLastCalledWith(
      "yn-points/history-v1.json",
      expect.any(String),
      expect.objectContaining({allowOverwrite: false}),
    );
  });

  it("retries Blob hydration after a transient cold-start load() miss + RPC failure, and wraps malformed logs as YnPointsIntegrityError", async () => {
    const {deps} = makeIntegratedHarness({corruptTotalAtCall: 99, finalized: 26_600_050n});
    const baseRequest = deps.client.request;

    // 1. Cold start: load() transiently returns null AND eth_getLogs throws a transient RPC error
    //    before any chunk is scanned -> hydratedFromStore must remain false so the next call retries load()!
    let failFirstLog = true;
    const flakyDeps: YnPointsDeps = {
      ...deps,
      client: {
        ...deps.client,
        request: async (req: {method: string; params: unknown[]}) => {
          if (req.method === "eth_getLogs" && failFirstLog) {
            failFirstLog = false;
            throw new Error("transient rpc timeout");
          }
          return (baseRequest as (r: unknown) => Promise<unknown>)(req);
        },
      } as unknown as PublicClient,
    };
    blobMocks.get.mockResolvedValueOnce(null);
    await expect(loadYnVaultPoints(ALICE, flakyDeps)).rejects.toThrow("transient rpc timeout");

    // 2. Next request retries load(), hydrates cleanly from Blob, and succeeds!
    blobMocks.get.mockResolvedValueOnce({
      statusCode: 200,
      blob: {etag: "E_recovered"},
      stream: streamOf(
        makeWire({
          epochsScannedTo: "26600050",
          scannedTo: "26600050",
          epochs: [{start: "1790000000", ratePerUnitDay: "1000000000000000000"}],
          events: [
            {
              kind: "deposit",
              blockNumber: "26600010",
              logIndex: 0,
              timestamp: String(1_790_000_000 + (26_600_010 - 26_000_000) * 12),
              owner: ALICE,
              shares: "100",
            },
          ],
        }),
      ),
    });
    const recovered = await loadYnVaultPoints(ALICE, flakyDeps);
    expect(recovered).toMatchObject({enabled: true, activeShares: "100"});
    expect(blobMocks.get).toHaveBeenCalledTimes(2);

    // 3. Malformed RPC log entry (non-string address / topic) throws YnPointsIntegrityError, never raw TypeError.
    resetYnPointsCache();
    const badLogDeps: YnPointsDeps = {
      ...deps,
      snapshotStore: undefined,
      client: {
        ...deps.client,
        request: async (req: {method: string}) => {
          if (req.method === "eth_getLogs") {
            return [{address: 12345, topics: [999], blockNumber: "0x195e4c0", data: "0x"}];
          }
          return (baseRequest as (r: unknown) => Promise<unknown>)(req);
        },
      } as unknown as PublicClient,
    };
    await expect(loadYnVaultPoints(ALICE, badLogDeps)).rejects.toThrow(YnPointsIntegrityError);

    // 4. Malformed receipt log (non-string address or non-array topics) inside eth_getBlockReceipts fallback
    //    must fail closed with YnPointsIntegrityError rather than silently skipping the log.
    resetYnPointsCache();
    const badReceiptDeps: YnPointsDeps = {
      ...deps,
      config: {vault: deps.config.vault, fromBlock: deps.config.fromBlock, hasExplicitFromBlock: true},
      protocolDeploymentBlock: 26_600_050n,
      snapshotStore: undefined,
      client: {
        ...deps.client,
        request: async (req: {method: string}) => {
          if (req.method === "eth_getLogs") {
            throw Object.assign(new Error("query returned more than 10000 results"), {
              code: -32005,
              details: "query returned more than 10000 results",
            });
          }
          if (req.method === "eth_getBlockReceipts") {
            return [{logs: [{address: null, topics: ["0xabc"], blockNumber: "0x195e4c2"}]}];
          }
          return (baseRequest as (r: unknown) => Promise<unknown>)(req);
        },
      } as unknown as PublicClient,
    };
    await expect(loadYnVaultPoints(ALICE, badReceiptDeps)).rejects.toThrow(YnPointsIntegrityError);
  });
});
