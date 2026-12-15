import {beforeEach, describe, expect, it, vi} from "vitest";

const hoisted = vi.hoisted(() => ({serveLiveVaultYield: vi.fn()}));
vi.mock("@/lib/liveYield.server", () => ({
  serveLiveVaultYield: hoisted.serveLiveVaultYield,
}));

import {DELETE, GET, OPTIONS, PATCH, POST, PUT, maxDuration} from "./route";

const SAMPLE_YIELD = {
  ok: true as const,
  chainId: 1,
  asOfBlock: "26510000",
  asOfIso: "2026-11-29T14:00:00.000Z",
  grossSeniorApyBps: 1044,
  netApyBps: 849,
  protocolFeeBps: 1000,
  managementFeeBps: 100,
  performanceFeeBps: 1000,
  performingFacilityCount: 2,
  totalFacilityCount: 2,
  sharePriceUsd: "1.045000",
  totalVaultAssetsUsd: "1000000.00",
  projectedSeniorIncomeUsd: "104400.00",
  feeAccountingSupported: true,
};

describe("/api/yield", () => {
  beforeEach(() => {
    hoisted.serveLiveVaultYield.mockReset();
  });

  it("configures maxDuration, rejects query params with 400 no-store, and rejects non-GET methods with 405", async () => {
    expect(maxDuration).toBe(30);

    const bad = await GET(new Request("https://forestroadvault.com/api/yield?foo=1"));
    expect(bad.status).toBe(400);
    expect(bad.headers.get("cache-control")).toBe("no-store");
    expect(hoisted.serveLiveVaultYield).not.toHaveBeenCalled();

    for (const handler of [POST, PUT, PATCH, DELETE, OPTIONS]) {
      const res = await handler();
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("returns split browser/CDN cache headers on fresh success, short-caches stale answers, and returns 502 no-store on cold failure", async () => {
    hoisted.serveLiveVaultYield.mockResolvedValueOnce({
      answer: SAMPLE_YIELD,
      stale: false,
    });
    const ok = await GET(new Request("https://forestroadvault.com/api/yield"));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(ok.headers.get("cdn-cache-control")).toBe(
      "public, s-maxage=300, stale-while-revalidate=600, stale-if-error=600",
    );
    expect(ok.headers.get("vercel-cdn-cache-control")).toBe(
      "public, s-maxage=300, stale-while-revalidate=600, stale-if-error=600",
    );
    expect(await ok.json()).toEqual({...SAMPLE_YIELD, stale: false});

    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      hoisted.serveLiveVaultYield.mockResolvedValueOnce({
        answer: SAMPLE_YIELD,
        stale: true,
        error: new Error("upstream failed"),
      });
      const stale = await GET(new Request("https://forestroadvault.com/api/yield"));
      expect(stale.status).toBe(200);
      expect(stale.headers.get("cdn-cache-control")).toBe("public, s-maxage=60");
      expect(await stale.json()).toEqual({...SAMPLE_YIELD, stale: true});
      expect(spy).toHaveBeenCalledWith(
        expect.stringContaining("live.yield failed, serving last whole answer: Error"),
      );

      hoisted.serveLiveVaultYield.mockRejectedValueOnce(new Error("rpc unavailable"));
      const err = await GET(new Request("https://forestroadvault.com/api/yield"));
      expect(err.status).toBe(502);
      expect(err.headers.get("cache-control")).toBe("no-store");
    } finally {
      spy.mockRestore();
    }
  });
});
