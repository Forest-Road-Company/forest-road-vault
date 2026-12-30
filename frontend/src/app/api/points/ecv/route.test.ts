// @vitest-environment node
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

const loadEcv = vi.hoisted(() => vi.fn());

vi.mock("@/lib/ecvPoints.server", () => {
  class EcvPointsIntegrityError extends Error {
    override name = "EcvPointsIntegrityError";
  }
  class EcvPointsNotReadyError extends Error {
    override name = "EcvPointsNotReadyError";
  }
  return {
    loadEcvVaultPoints: loadEcv,
    EcvPointsIntegrityError,
    EcvPointsNotReadyError,
  };
});

import {GET, POST} from "./route";
import {EcvPointsIntegrityError, EcvPointsNotReadyError} from "@/lib/ecvPoints.server";

const CANONICAL = "0x7FDe637d685A5486CCb1B0a8eF658Ad1a08e8337";
const LOWER = CANONICAL.toLowerCase();

let logged: string[] = [];
beforeEach(() => {
  loadEcv.mockReset();
  logged = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  });
});
afterEach(() => vi.restoreAllMocks());

describe("GET /api/points/ecv", () => {
  it("rejects missing, malformed, or extra query params with 400 and no-store", async () => {
    for (const q of ["", "?wallet=not-an-address", `?wallet=${CANONICAL}&x=1`]) {
      const res = await GET(new Request(`https://forestroadvault.com/api/points/ecv${q}`));
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(loadEcv).not.toHaveBeenCalled();
  });

  it("redirects lowercase wallet spelling with 308 to canonical EIP-55 URL", async () => {
    const res = await GET(new Request(`https://forestroadvault.com/api/points/ecv?wallet=${LOWER}`));
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe(`/api/points/ecv?wallet=${CANONICAL}`);
    expect(loadEcv).not.toHaveBeenCalled();
  });

  it("returns 200 with CDN cache headers on success", async () => {
    const payload = {
      ok: true,
      enabled: true,
      asOfBlock: "26742800",
      totalPoints: "123000000000000000000",
      vaults: [],
    };
    loadEcv.mockResolvedValue(payload);
    const res = await GET(new Request(`https://forestroadvault.com/api/points/ecv?wallet=${CANONICAL}`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(payload);
    expect(res.headers.get("cdn-cache-control")).toContain("s-maxage=180");
  });

  it("returns 503 with Retry-After on EcvPointsNotReadyError and 502 without leaking RPC URLs", async () => {
    loadEcv.mockRejectedValueOnce(new EcvPointsNotReadyError("ecv points: catching up on frQQQ transfer history"));
    const catchingUp = await GET(new Request(`https://forestroadvault.com/api/points/ecv?wallet=${CANONICAL}`));
    expect(catchingUp.status).toBe(503);
    expect(catchingUp.headers.get("retry-after")).toBe("10");

    loadEcv.mockRejectedValueOnce(new EcvPointsIntegrityError("ecv points: frQQQ totalSupply mismatch"));
    const integrity = await GET(new Request(`https://forestroadvault.com/api/points/ecv?wallet=${CANONICAL}`));
    expect(integrity.status).toBe(502);
    expect(logged.join("\n")).toContain("frQQQ totalSupply mismatch");

    loadEcv.mockRejectedValueOnce(new Error("RPC https://eth-mainnet.example/v2/TOP-SECRET failed"));
    const unknown = await GET(new Request(`https://forestroadvault.com/api/points/ecv?wallet=${CANONICAL}`));
    expect(unknown.status).toBe(502);
    expect(await unknown.text()).not.toContain("TOP-SECRET");
    expect(logged.join("\n")).not.toContain("TOP-SECRET");
  });

  it("refuses POST with 405", async () => {
    const res = await POST();
    expect(res.status).toBe(405);
  });
});
