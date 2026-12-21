import {cleanup, fireEvent, render, screen} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {generateMetadata as generateEquityCarryMetadata} from "@/app/equity-carry/page";
import {SiteFooter} from "@/components/site/SiteFooter";
import {SiteNav} from "@/components/site/SiteNav";
import {resetLiveYieldClientCacheForTests} from "@/components/site/useLiveYield";
import {publicSitePaths} from "@/lib/sitePages";

const segmentState = vi.hoisted(() => ({value: null as string | null}));

vi.mock("next/navigation", () => ({
  useSelectedLayoutSegment: () => segmentState.value,
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

const FRQQQ_ADDR = "0x2d77c32144B60Dc816aD8630211a7ed0646F116a";
const FRSPY_ADDR = "0xFa45Fe8b5461e62EcBA976732C1Fa0de5308465c";

describe("SiteNav & SiteFooter Equity Carry tab gating", () => {
  const origEnv = {
    enabled: process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED,
    frqqq: process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS,
    frspy: process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS,
  };

  beforeEach(() => {
    segmentState.value = null;
    resetLiveYieldClientCacheForTests();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ok: false}), {status: 503, headers: {"content-type": "application/json"}}),
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    if (origEnv.enabled === undefined) delete process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED;
    else process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED = origEnv.enabled;
    if (origEnv.frqqq === undefined) delete process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS;
    else process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS = origEnv.frqqq;
    if (origEnv.frspy === undefined) delete process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS;
    else process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS = origEnv.frspy;
  });

  it("hides the Equity Carry tab in nav and footer when disabled (default OFF)", () => {
    delete process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED;
    delete process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS;
    delete process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS;

    render(
      <>
        <SiteNav />
        <SiteFooter />
      </>,
    );

    expect(screen.queryByRole("link", {name: "Equity Carry"})).toBeNull();
    expect(publicSitePaths()).not.toContain("/equity-carry");
  });

  it("renders Equity Carry in desktop nav, mobile drawer, and footer when enabled, marks active, and exposes canonical + sitemap", () => {
    process.env.NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED = "true";
    process.env.NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS = FRQQQ_ADDR;
    process.env.NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS = FRSPY_ADDR;
    segmentState.value = "equity-carry";

    const meta = generateEquityCarryMetadata();
    expect(meta.alternates?.canonical).toBe("/equity-carry");
    expect(meta.robots).toBeUndefined();
    expect(publicSitePaths()).toContain("/equity-carry");

    render(
      <>
        <SiteNav />
        <SiteFooter />
      </>,
    );

    // Desktop nav + footer links
    const initialLinks = screen.getAllByRole("link", {name: "Equity Carry"});
    expect(initialLinks.length).toBe(2);
    expect(initialLinks[0]?.getAttribute("href")).toBe("/equity-carry");
    expect(initialLinks[0]?.getAttribute("aria-current")).toBe("page");
    expect(initialLinks[1]?.getAttribute("href")).toBe("/equity-carry");

    // Open mobile menu drawer -> third Equity Carry link appears with aria-current="page"
    fireEvent.click(screen.getByRole("button", {name: "Open menu"}));
    const withDrawerLinks = screen.getAllByRole("link", {name: "Equity Carry"});
    expect(withDrawerLinks.length).toBe(3);
    expect(withDrawerLinks[1]?.getAttribute("aria-current")).toBe("page");
  });
});
