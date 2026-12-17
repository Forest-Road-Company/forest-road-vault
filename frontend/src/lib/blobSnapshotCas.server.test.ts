import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {BlobPreconditionFailedError} from "@vercel/blob";

const {getBlobMock, putBlobMock, delBlobMock} = vi.hoisted(() => ({
  getBlobMock: vi.fn(),
  putBlobMock: vi.fn(),
  delBlobMock: vi.fn(),
}));

vi.mock("@vercel/blob", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@vercel/blob")>();
  return {
    ...actual,
    get: getBlobMock,
    put: putBlobMock,
    del: delBlobMock,
  };
});

import {blobMorphoHistoryStore, resetMorphoPointsCache} from "./morphoPoints.server";
import {blobDiscoverySnapshotStore, resetPointsLeaderboardCache} from "./pointsLeaderboard.server";
import {blobTransparencySnapshotStore, resetTransparencyHistoryCacheForTests} from "./transparencyHistory.server";

function blobResponse(payload: unknown, etag: string) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return {
    statusCode: 200,
    stream,
    blob: {etag},
  };
}

describe("Vercel Blob CAS conflict recovery across all three snapshot stores", () => {
  const originalToken = process.env.BLOB_READ_WRITE_TOKEN;

  beforeEach(() => {
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_test_token";
    getBlobMock.mockReset();
    putBlobMock.mockReset();
    delBlobMock.mockReset();
    resetMorphoPointsCache();
    resetPointsLeaderboardCache();
    resetTransparencyHistoryCacheForTests();
  });

  afterEach(() => {
    if (originalToken === undefined) delete process.env.BLOB_READ_WRITE_TOKEN;
    else process.env.BLOB_READ_WRITE_TOKEN = originalToken;
  });

  it("morphoPoints: refreshes ETag on 412 CAS conflict and retries when local cursor is ahead", async () => {
    const store = blobMorphoHistoryStore()!;
    expect(store).toBeDefined();
    const key = "market:100:oracle:pts:100";

    // Cold load observes E1 at block 200.
    getBlobMock.mockResolvedValueOnce(
      blobResponse(
        {
          version: 1,
          key,
          epochsScannedTo: "200",
          epochs: [],
          scannedTo: "200",
          events: [],
          owners: [],
          balances: [],
        },
        "E1",
      ),
    );
    await store.load(key);

    // Another lambda advanced the blob to E2 at block 210. First put with stale E1 hits 412.
    putBlobMock
      .mockRejectedValueOnce(new BlobPreconditionFailedError())
      .mockResolvedValueOnce({etag: "E3"});
    getBlobMock.mockResolvedValueOnce(
      blobResponse(
        {
          version: 1,
          key,
          epochsScannedTo: "210",
          epochs: [],
          scannedTo: "210",
          events: [],
          owners: [],
          balances: [],
        },
        "E2",
      ),
    );

    const saved = await store.save(key, {
      epochsScannedTo: 220n,
      epochs: [],
      scannedTo: 220n,
      events: [],
      owners: [],
      balances: [],
    });
    expect(saved).toBe(true);
    expect(putBlobMock).toHaveBeenCalledTimes(2);
    expect(putBlobMock.mock.calls[0]?.[2]).toMatchObject({allowOverwrite: true, ifMatch: "E1"});
    expect(putBlobMock.mock.calls[1]?.[2]).toMatchObject({allowOverwrite: true, ifMatch: "E2"});

    // Subsequent save uses freshly refreshed E3 without wedging.
    putBlobMock.mockResolvedValueOnce({etag: "E4"});
    const savedNext = await store.save(key, {
      epochsScannedTo: 230n,
      epochs: [],
      scannedTo: 230n,
      events: [],
      owners: [],
      balances: [],
    });
    expect(savedNext).toBe(true);
    expect(putBlobMock.mock.calls[2]?.[2]).toMatchObject({allowOverwrite: true, ifMatch: "E3"});
  });

  it("morphoPoints: adopts remote ETag without overwriting when another lambda is already ahead", async () => {
    const store = blobMorphoHistoryStore()!;
    const key = "market:100:oracle:pts:100";

    // Cold load failed (timeout) leaving observedBlobEtag = null.
    getBlobMock.mockRejectedValueOnce(new Error("timeout"));
    expect(await store.load(key)).toBeNull();

    // Save attempts allowOverwrite: false, hits "already exists", reads remote at block 300 (E2).
    putBlobMock.mockRejectedValueOnce(new Error("This blob already exists"));
    getBlobMock.mockResolvedValueOnce(
      blobResponse(
        {
          version: 1,
          key,
          epochsScannedTo: "300",
          epochs: [],
          scannedTo: "300",
          events: [],
          owners: [],
          balances: [],
        },
        "E2",
      ),
    );

    const saved = await store.save(key, {
      epochsScannedTo: 250n,
      epochs: [],
      scannedTo: 250n,
      events: [],
      owners: [],
      balances: [],
    });
    expect(saved).toBe(true);
    expect(putBlobMock).toHaveBeenCalledTimes(1);
    expect(putBlobMock.mock.calls[0]?.[2]).toMatchObject({allowOverwrite: false});

    // Once local catches up past 300, it uses refreshed E2 with ifMatch cleanly.
    putBlobMock.mockResolvedValueOnce({etag: "E3"});
    const savedLater = await store.save(key, {
      epochsScannedTo: 310n,
      epochs: [],
      scannedTo: 310n,
      events: [],
      owners: [],
      balances: [],
    });
    expect(savedLater).toBe(true);
    expect(putBlobMock.mock.calls[1]?.[2]).toMatchObject({allowOverwrite: true, ifMatch: "E2"});
  });

  it("pointsLeaderboard: recovers from both cold-load failure and post-delete conflict without wedging", async () => {
    const store = blobDiscoverySnapshotStore()!;
    const key = "u:s:p:c:100";

    // Empty-string etag from getBlob must normalize to null (allowOverwrite: false), never unguarded overwrite.
    getBlobMock.mockResolvedValueOnce(
      blobResponse({version: 1, key, scannedTo: "150", wallets: [], curators: []}, ""),
    );
    await store.load(key);

    // Put with allowOverwrite: false conflicts because blob exists; conflict read refreshes real etag E5 and retries.
    putBlobMock
      .mockRejectedValueOnce(new Error("This blob already exists"))
      .mockResolvedValueOnce({etag: "E6"});
    getBlobMock.mockResolvedValueOnce(
      blobResponse({version: 1, key, scannedTo: "150", wallets: [], curators: []}, "E5"),
    );

    const saved = await store.save({version: 1, key, scannedTo: "200", wallets: [], curators: []});
    expect(saved).toBe(true);
    expect(putBlobMock.mock.calls[0]?.[2]).toMatchObject({allowOverwrite: false});
    expect(putBlobMock.mock.calls[1]?.[2]).toMatchObject({allowOverwrite: true, ifMatch: "E5"});

    // Another lambda deleted the blob (clear): our stale E6 hits 412, remote returns null, retries allowOverwrite: false.
    putBlobMock
      .mockRejectedValueOnce(new BlobPreconditionFailedError())
      .mockResolvedValueOnce({etag: "E7"});
    getBlobMock.mockResolvedValueOnce(null);

    const savedAfterDelete = await store.save({version: 1, key, scannedTo: "210", wallets: [], curators: []});
    expect(savedAfterDelete).toBe(true);
    expect(putBlobMock.mock.calls[2]?.[2]).toMatchObject({allowOverwrite: true, ifMatch: "E6"});
    expect(putBlobMock.mock.calls[3]?.[2]).toMatchObject({allowOverwrite: false});
  });

  it("transparencyHistory: recovers from 412 CAS conflict and refuses to downgrade a newer remote finalizedBlock", async () => {
    const store = blobTransparencySnapshotStore();
    if (!store) return; // local fork intentionally disables Blob persistence
    const key = "chain-1:v:r:c:f:w";
    const emptyEvents = {
      originated: [],
      funded: [],
      losses: [],
      originationFees: [],
      distributions: [],
      performanceFees: [],
      managementFees: [],
    };

    // Cold load sees E1 at finalizedBlock 1000.
    getBlobMock.mockResolvedValueOnce(
      blobResponse({version: 1, key, finalizedBlock: "1000", events: emptyEvents}, "E1"),
    );
    await store.load(key);

    // Concurrent instance advanced to 1050 (E2). Local trying to save 1020 hits 412, reads remote 1050, does NOT overwrite.
    putBlobMock.mockRejectedValueOnce(new BlobPreconditionFailedError());
    getBlobMock.mockResolvedValueOnce(
      blobResponse({version: 1, key, finalizedBlock: "1050", events: emptyEvents}, "E2"),
    );
    const adopted = await store.save(key, {finalizedBlock: 1020n, events: emptyEvents});
    expect(adopted).toBe(true);
    expect(putBlobMock).toHaveBeenCalledTimes(1);

    // Later local advances to 1080 and succeeds cleanly using refreshed E2.
    putBlobMock.mockResolvedValueOnce({etag: "E3"});
    const advanced = await store.save(key, {finalizedBlock: 1080n, events: emptyEvents});
    expect(advanced).toBe(true);
    expect(putBlobMock.mock.calls[1]?.[2]).toMatchObject({allowOverwrite: true, ifMatch: "E2"});

    // M-03: v2 schema MUST read/write isolated `...-finalized-v2.json` blob path so v1 and v2 lambdas never collide.
    expect(getBlobMock.mock.calls[0]?.[0]).toMatch(/^transparency-history\/chain-\d+-finalized-v2\.json$/);
    expect(putBlobMock.mock.calls[0]?.[0]).toMatch(/^transparency-history\/chain-\d+-finalized-v2\.json$/);
    expect(putBlobMock.mock.calls[1]?.[0]).toMatch(/^transparency-history\/chain-\d+-finalized-v2\.json$/);
  });

  it("ownership & fail-closed CAS: never adopts ETag on corrupt/stream-error/oversized remote Blob and never deletes sibling-owned Blob on clear()", async () => {
    const morphoStore = blobMorphoHistoryStore()!;
    const leaderboardStore = blobDiscoverySnapshotStore()!;
    const transparencyStore = blobTransparencySnapshotStore();
    const morphoKey = "market:100:oracle:pts:100";
    const lbKey = "u:s:p:c:100";
    const thKey = "chain-1:v:r:c:f:w";
    const emptyEvents = {
      originated: [],
      funded: [],
      losses: [],
      originationFees: [],
      distributions: [],
      performanceFees: [],
      managementFees: [],
    };

    // 1) Corrupt/wrong-key load() must NOT poison ETag or allow clear() to delete the remote Blob.
    getBlobMock.mockResolvedValueOnce(blobResponse({version: 1, key: "other-key", epochsScannedTo: "10", scannedTo: "10"}, "E-WRONG"));
    expect(await morphoStore.load(morphoKey)).toBeNull();
    await morphoStore.clear?.();
    expect(delBlobMock).not.toHaveBeenCalled();

    // 2) On 412 conflict where remote stream errors, fail closed without adopting ETag or overwriting.
    putBlobMock.mockRejectedValueOnce(new BlobPreconditionFailedError());
    const brokenStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("stream timeout"));
      },
    });
    getBlobMock.mockResolvedValueOnce({statusCode: 200, stream: brokenStream, blob: {etag: "E-UNREAD"}});
    expect(
      await morphoStore.save(morphoKey, {
        epochsScannedTo: 250n,
        epochs: [],
        scannedTo: 250n,
        events: [],
        owners: [],
        balances: [],
      }),
    ).toBe(false);
    expect(putBlobMock).toHaveBeenCalledTimes(1);
    await morphoStore.clear?.();
    expect(delBlobMock).not.toHaveBeenCalled();

    // 3) On 412 conflict where remote is unknown schema version (v2), fail closed without overwriting.
    putBlobMock.mockRejectedValueOnce(new BlobPreconditionFailedError());
    getBlobMock.mockResolvedValueOnce(blobResponse({version: 2, key: lbKey, scannedTo: "999", wallets: [], curators: []}, "E-V2"));
    expect(await leaderboardStore.save({version: 1, key: lbKey, scannedTo: "200", wallets: [], curators: []})).toBe(false);
    expect(putBlobMock).toHaveBeenCalledTimes(2);

    // 4) On 412 conflict where sibling is ahead, adopt ETag for later writes ONLY, never for clear().
    putBlobMock.mockRejectedValueOnce(new BlobPreconditionFailedError());
    getBlobMock.mockResolvedValueOnce(
      blobResponse(
        {version: 1, key: morphoKey, epochsScannedTo: "400", epochs: [], scannedTo: "400", events: [], owners: [], balances: []},
        "E-SIBLING",
      ),
    );
    expect(
      await morphoStore.save(morphoKey, {
        epochsScannedTo: 300n,
        epochs: [],
        scannedTo: 300n,
        events: [],
        owners: [],
        balances: [],
      }),
    ).toBe(true);
    await morphoStore.clear?.();
    expect(delBlobMock).not.toHaveBeenCalled();

    // 5) Same sibling clear() protection + different-key v1 upgrade recovery on transparencyHistory.
    if (transparencyStore) {
      putBlobMock.mockRejectedValueOnce(new BlobPreconditionFailedError());
      getBlobMock.mockResolvedValueOnce(blobResponse({version: 1, key: thKey, finalizedBlock: "2000", events: emptyEvents}, "E-TH-SIB"));
      expect(await transparencyStore.save(thKey, {finalizedBlock: 1500n, events: emptyEvents})).toBe(true);
      await transparencyStore.clear?.();
      expect(delBlobMock).not.toHaveBeenCalled();

      // Different v1 deployment key heals cleanly via CAS ifMatch.
      putBlobMock.mockRejectedValueOnce(new BlobPreconditionFailedError()).mockResolvedValueOnce({etag: "E-TH-NEW"});
      getBlobMock.mockResolvedValueOnce(blobResponse({version: 1, key: "old-deployment-key", finalizedBlock: "9999", events: emptyEvents}, "E-TH-OLD"));
      expect(await transparencyStore.save(thKey, {finalizedBlock: 1600n, events: emptyEvents})).toBe(true);
      expect(putBlobMock.mock.calls.at(-1)?.[2]).toMatchObject({allowOverwrite: true, ifMatch: "E-TH-OLD"});
    }
  });

  it("H-1 / M-2 / M-3: clear() resets observedBlobEtag when sibling-owned, rejects corrupt same-key or malformed different-key on 412, and clears stale ETags on failed 412", async () => {
    const morphoStore = blobMorphoHistoryStore()!;
    const morphoKey = "market:100:oracle:pts:100";

    // H-1: Observe sibling-ahead Blob E-SIB (observedBlobEtag = "E-SIB", clearableBlobEtag = null).
    putBlobMock.mockRejectedValueOnce(new BlobPreconditionFailedError());
    getBlobMock.mockResolvedValueOnce(
      blobResponse(
        {version: 1, key: morphoKey, epochsScannedTo: "400", epochs: [], scannedTo: "400", events: [], owners: [], balances: []},
        "E-SIB",
      ),
    );
    expect(
      await morphoStore.save(morphoKey, {epochsScannedTo: 300n, epochs: [], scannedTo: 300n, events: [], owners: [], balances: []}),
    ).toBe(true);
    // Integrity reset invokes clear(): must NOT delete sibling Blob AND MUST drop observedBlobEtag so next save uses allowOverwrite: false!
    await morphoStore.clear?.();
    expect(delBlobMock).not.toHaveBeenCalled();

    putBlobMock.mockRejectedValueOnce(new BlobPreconditionFailedError());
    getBlobMock.mockResolvedValueOnce(
      blobResponse(
        {version: 1, key: morphoKey, epochsScannedTo: "400", epochs: [], scannedTo: "400", events: [], owners: [], balances: []},
        "E-SIB",
      ),
    );
    await morphoStore.save(morphoKey, {epochsScannedTo: 100n, epochs: [], scannedTo: 0n, events: [], owners: [], balances: []});
    // The initial put after clear() MUST use allowOverwrite: false (never ifMatch: "E-SIB").
    expect(putBlobMock.mock.calls[1]?.[2]).toMatchObject({allowOverwrite: false});

    // M-2: Malformed different-key JSON or corrupt same-key v1 body on 412 MUST fail closed without overwriting or adopting ETag.
    resetMorphoPointsCache();
    putBlobMock.mockRejectedValueOnce(new BlobPreconditionFailedError());
    getBlobMock.mockResolvedValueOnce(blobResponse({version: 1, key: "other", scannedTo: "bad"}, "E-BAD-DIFF"));
    expect(
      await morphoStore.save(morphoKey, {epochsScannedTo: 200n, epochs: [], scannedTo: 200n, events: [], owners: [], balances: []}),
    ).toBe(false);
    expect(putBlobMock).toHaveBeenCalledTimes(3);

    putBlobMock.mockRejectedValueOnce(new BlobPreconditionFailedError());
    getBlobMock.mockResolvedValueOnce(
      blobResponse(
        {version: 1, key: morphoKey, epochsScannedTo: "999999", epochs: [], scannedTo: "999999", events: "corrupt", owners: [], balances: []},
        "E-CORRUPT-SAME",
      ),
    );
    expect(
      await morphoStore.save(morphoKey, {epochsScannedTo: 210n, epochs: [], scannedTo: 210n, events: [], owners: [], balances: []}),
    ).toBe(false);

    // M-3: Failed 412 conflict clears previously owned ETag so a subsequent clear() does NOT delete with a dead ETag.
    resetMorphoPointsCache();
    putBlobMock.mockResolvedValueOnce({etag: "E-OWNED"});
    expect(
      await morphoStore.save(morphoKey, {epochsScannedTo: 100n, epochs: [], scannedTo: 100n, events: [], owners: [], balances: []}),
    ).toBe(true);
    putBlobMock.mockRejectedValueOnce(new BlobPreconditionFailedError());
    getBlobMock.mockResolvedValueOnce({statusCode: 500, stream: null, blob: {etag: ""}});
    expect(
      await morphoStore.save(morphoKey, {epochsScannedTo: 120n, epochs: [], scannedTo: 120n, events: [], owners: [], balances: []}),
    ).toBe(false);
    await morphoStore.clear?.();
    expect(delBlobMock).not.toHaveBeenCalled();

    // R2-L2: Non-monotonic epoch start or event timestamp fails closed as invalid on 412 conflict.
    resetMorphoPointsCache();
    putBlobMock.mockRejectedValueOnce(new BlobPreconditionFailedError());
    getBlobMock.mockResolvedValueOnce(
      blobResponse(
        {
          version: 1,
          key: morphoKey,
          epochsScannedTo: "999",
          epochs: [
            {start: "2000", ratePerUnitDay: "1"},
            {start: "1000", ratePerUnitDay: "1"},
          ],
          scannedTo: "999",
          events: [],
          owners: [],
          balances: [],
        },
        "E-BAD-EPOCH-ORDER",
      ),
    );
    expect(
      await morphoStore.save(morphoKey, {epochsScannedTo: 200n, epochs: [], scannedTo: 200n, events: [], owners: [], balances: []}),
    ).toBe(false);
  });
});
