import {afterEach, describe, expect, it, vi} from "vitest";

const hoisted = vi.hoisted(() => ({isMainnet: false}));
vi.mock("@/config/contracts", () => ({
  get IS_MAINNET() {
    return hoisted.isMainnet;
  },
}));

import {GET, POST, maxDuration} from "./route";
import {resetLiveLeaderboardCache} from "@/lib/liveLeaderboard.server";

const WALLET = "0x1111111111111111111111111111111111111111";

function validPayload(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    enabled: true,
    asOfBlock: "26486000",
    asOfTimestamp: "1795536000",
    pendle: {enabled: true, asOfBlock: "26486000", asOfTimestamp: 1795536000},
    morpho: {enabled: true, withheld: 0},
    ranked: 1,
    rankedPoints: "100",
    truncated: false,
    rows: [{rank: 1, wallet: WALLET, points: "100", onchain: "60", pendle: "20", morpho: "20"}],
    forestRoad: {wallets: 0, points: "0"},
    venues: [
      {
        key: "morpho-blue",
        label: "Morpho Blue",
        address: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
        points: "0",
        note: "Pooled venue",
      },
    ],
    notRanked: {jurisdictionBlocked: 0, belowOnePoint: 0},
    ...overrides,
  };
}

describe("/api/points/live-leaderboard", () => {
  afterEach(() => {
    hoisted.isMainnet = false;
    resetLiveLeaderboardCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns 404 on mainnet and 405 on POST", async () => {
    expect(maxDuration).toBe(15);
    hoisted.isMainnet = true;
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const res = await GET(new Request("https://forestroadvault.com/api/points/live-leaderboard"));
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(fetchSpy).not.toHaveBeenCalled();

    const post = await POST();
    expect(post.status).toBe(405);
    expect(post.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects query parameters with 400 on non-mainnet", async () => {
    const res = await GET(new Request("https://staging.test/api/points/live-leaderboard?x=1"));
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("validates payload, strips unknown fields, sets split CDN cache headers, and coalesces/caches upstream reads", async () => {
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({...validPayload(), unexpectedExtraField: "drop-me"}), {
        status: 200,
        headers: {"content-type": "application/json"},
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const [res1, res2] = await Promise.all([
      GET(new Request("https://staging.test/api/points/live-leaderboard")),
      GET(new Request("https://staging.test/api/points/live-leaderboard")),
    ]);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(res1.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(res1.headers.get("cdn-cache-control")).toBe(
      "public, s-maxage=300, stale-while-revalidate=600, stale-if-error=600",
    );
    expect(res1.headers.get("vercel-cdn-cache-control")).toBe(
      "public, s-maxage=300, stale-while-revalidate=600, stale-if-error=600",
    );
    const json = (await res1.json()) as Record<string, unknown>;
    expect(json.unexpectedExtraField).toBeUndefined();
    expect(json.ranked).toBe(1);
    expect(json.pendle).toEqual({enabled: true, asOfBlock: "26486000", asOfTimestamp: 1795536000});
    expect(json.morpho).toEqual({enabled: true, withheld: 0});
    expect(json.forestRoad).toEqual({wallets: 0, points: "0"});
    expect(json.notRanked).toEqual({jurisdictionBlocked: 0, belowOnePoint: 0});
    expect(json.rows).toHaveLength(1);
    // Subsequent request within 60s hits the in-memory instance cache.
    const res3 = await GET(new Request("https://staging.test/api/points/live-leaderboard"));
    expect(res3.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("recovers after a transient upstream failure and refreshes after the 60s instance cache expires", async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchSpy = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient network error"))
      .mockResolvedValueOnce(
        new Response(JSON.stringify(validPayload({asOfBlock: "26486001"})), {
          status: 200,
          headers: {"content-type": "application/json"},
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(validPayload({asOfBlock: "26486099"})), {
          status: 200,
          headers: {"content-type": "application/json"},
        }),
      );
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const failed = await GET(new Request("https://staging.test/api/points/live-leaderboard"));
      expect(failed.status).toBe(502);

      // Must NOT wedge on the rejected promise; the next request retries upstream and succeeds.
      const recovered = await GET(new Request("https://staging.test/api/points/live-leaderboard"));
      expect(recovered.status).toBe(200);
      expect(((await recovered.json()) as {asOfBlock: string}).asOfBlock).toBe("26486001");

      // After 60s TTL expires, must NOT return the old resolved promise forever; must fetch fresh data.
      now += 61_000;
      const refreshed = await GET(new Request("https://staging.test/api/points/live-leaderboard"));
      expect(refreshed.status).toBe(200);
      expect(((await refreshed.json()) as {asOfBlock: string}).asOfBlock).toBe("26486099");
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    } finally {
      errSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it.each([
    ["first rank not 1", validPayload({rows: [{rank: 2, wallet: WALLET, points: "100", onchain: "100", pendle: "0", morpho: "0"}]})],
    ["truncated rankedPoints less than row sum", validPayload({ranked: 2, truncated: true, rankedPoints: "50"})],
    ["truncated true when ranked equals rows length", validPayload({ranked: 1, truncated: true})],
    ["ranked exceeds rows when truncated is false", validPayload({ranked: 5, truncated: false})],
    ["invalid venue address", validPayload({venues: [{key: "bad", label: "Bad", address: "not-an-address", points: "0", note: ""}]})],
    ["mismatched yn row sum", validPayload({yn: {enabled: true}, rows: [{rank: 1, wallet: WALLET, points: "100", onchain: "60", pendle: "20", morpho: "20", yn: "5"}]})],
    ["non-zero yn when yn disabled", validPayload({yn: {enabled: false}, rows: [{rank: 1, wallet: WALLET, points: "100", onchain: "55", pendle: "20", morpho: "20", yn: "5"}]})],
    ["mismatched ecv row sum", validPayload({ecv: {enabled: true}, rows: [{rank: 1, wallet: WALLET, points: "100", onchain: "60", pendle: "20", morpho: "20", ecv: "5"}]})],
    ["non-zero ecv when ecv disabled", validPayload({ecv: {enabled: false}, rows: [{rank: 1, wallet: WALLET, points: "100", onchain: "55", pendle: "20", morpho: "20", ecv: "5"}]})],
    ["non-zero morpho when morpho disabled", validPayload({morpho: {enabled: false, withheld: 0}, rows: [{rank: 1, wallet: WALLET, points: "100", onchain: "60", pendle: "20", morpho: "20"}]})],
    ["non-zero pendle when pendle disabled", validPayload({pendle: {enabled: false}, rows: [{rank: 1, wallet: WALLET, points: "100", onchain: "60", pendle: "20", morpho: "20"}]})],
  ])("rejects invalid upstream payload (%s) with 502", async (_label, payload) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(payload), {status: 200})));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await GET(new Request("https://staging.test/api/points/live-leaderboard"));
      expect(res.status).toBe(502);
      expect(res.headers.get("cache-control")).toBe("no-store");
    } finally {
      errSpy.mockRestore();
    }
  });
});
