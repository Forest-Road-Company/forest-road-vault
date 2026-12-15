import {beforeEach, describe, expect, it, vi} from "vitest";
import {getAddress} from "viem";

const loader = vi.fn();

vi.mock("@/lib/ynPoints.server", () => {
  class YnPointsNotReadyError extends Error {
    override name = "YnPointsNotReadyError";
  }
  class YnPointsIntegrityError extends Error {
    override name = "YnPointsIntegrityError";
  }
  return {
    loadYnVaultPoints: (...args: unknown[]) => loader(...args),
    YnPointsNotReadyError,
    YnPointsIntegrityError,
  };
});

import {DELETE, GET, maxDuration, OPTIONS, PATCH, POST, PUT} from "@/app/api/points/yn/route";
import {YnPointsIntegrityError, YnPointsNotReadyError} from "@/lib/ynPoints.server";

const MIXED = getAddress("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed");
const LOWER = MIXED.toLowerCase();
const BAD_CHECKSUM = "0x5AaEB6053f3e94c9B9a09F33669435e7eF1bEaED";

const call = (query: string) => GET(new Request(`https://forestroadvault.com/api/points/yn${query}`));

describe("GET /api/points/yn", () => {
  beforeEach(() => {
    loader.mockReset();
  });

  it("refuses missing, malformed, bad-checksum, duplicate, and extra query parameters with 400 no-store", async () => {
    for (const query of ["", "?wallet=", `?wallet=${BAD_CHECKSUM}`, `?wallet=${MIXED}&foo=1`, `?wallet=${MIXED}&wallet=${MIXED}`]) {
      const res = await call(query);
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(loader).not.toHaveBeenCalled();
  });

  it("redirects lowercase wallet spelling with 308 and long CDN cache headers to canonical EIP-55 URL", async () => {
    const res = await call(`?wallet=${LOWER}`);
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe(`/api/points/yn?wallet=${MIXED}`);
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(res.headers.get("cdn-cache-control")).toBe("public, s-maxage=86400");
    expect(res.headers.get("vercel-cdn-cache-control")).toBe("public, s-maxage=86400");
    expect(loader).not.toHaveBeenCalled();
  });

  it("returns 200 with split browser/CDN cache headers, maxDuration=120, and forwards arrivedAt", async () => {
    expect(maxDuration).toBe(120);
    loader.mockResolvedValueOnce({ok: true, enabled: false});
    const before = Date.now();
    const res = await call(`?wallet=${MIXED}`);
    const after = Date.now();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ok: true, enabled: false});
    expect(res.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(res.headers.get("cdn-cache-control")).toContain("s-maxage=180");
    expect(res.headers.get("vercel-cdn-cache-control")).toContain("s-maxage=180");
    expect(loader).toHaveBeenCalledWith(MIXED, undefined, expect.any(Number));
    const arrivedAt = loader.mock.calls[0]?.[2] as number;
    expect(arrivedAt).toBeGreaterThanOrEqual(before);
    expect(arrivedAt).toBeLessThanOrEqual(after);
  });

  it("returns 503 with Retry-After on YnPointsNotReadyError and 502 without leaking RPC URLs on error", async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => logged.push(args.join(" ")));
    try {
      loader.mockRejectedValueOnce(new YnPointsNotReadyError("yn points: catching up"));
      const r503 = await call(`?wallet=${MIXED}`);
      expect(r503.status).toBe(503);
      expect(r503.headers.get("retry-after")).toBe("10");
      expect(r503.headers.get("cache-control")).toBe("no-store");

      loader.mockRejectedValueOnce(new YnPointsIntegrityError("yn points: replayed activeShares disagrees"));
      const r502a = await call(`?wallet=${MIXED}`);
      expect(r502a.status).toBe(502);
      expect(r502a.headers.get("cache-control")).toBe("no-store");

      loader.mockRejectedValueOnce(new Error("https://secret-rpc.example/key-12345 timed out"));
      const r502b = await call(`?wallet=${MIXED}`);
      expect(r502b.status).toBe(502);
      expect(r502b.headers.get("cache-control")).toBe("no-store");
      expect(logged.join("\n")).not.toContain("secret-rpc.example");
      expect(logged.join("\n")).toContain("points.yn failed: Error");
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects non-GET methods with 405 no-store", async () => {
    for (const handler of [POST, PUT, PATCH, DELETE, OPTIONS]) {
      const res = await handler();
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });
});
