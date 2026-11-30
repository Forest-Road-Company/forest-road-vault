"use client";

import {BASE_BRIDGE, baseBuyBuildEnabled, baseRedeemBuildEnabled} from "@/lib/baseBridge";

/** Base sUSDfr OFT network notice inside YieldPositionPanel's dark surface. Strictly renders null unless Base buy/redeem routes are enabled. */
export function BasePositionPanel() {
  if (!baseBuyBuildEnabled() && !baseRedeemBuildEnabled()) return null;
  return (
    <div className="border-t border-white/10 px-7 py-6 sm:px-8" data-testid="base-position-panel">
      <div className="rounded-card border border-white/15 bg-white/[0.04] px-4 py-3 text-[12px] text-white/80">
        Base network ({BASE_BRIDGE.baseChain}) deployment details are shown in read-only configuration tabs below; Base wallet signing is not enabled yet.
      </div>
    </div>
  );
}
