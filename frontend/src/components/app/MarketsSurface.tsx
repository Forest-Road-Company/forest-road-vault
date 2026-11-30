"use client";

import {useState} from "react";
import {bscMorphoBuildEnabled} from "@/lib/bscBridge";
import {baseMorphoBuildEnabled} from "@/lib/baseBridge";
import {MorphoMarketSurface} from "./MorphoMarketSurface";
import {BscMorphoMarketSurface} from "./BscMorphoMarketSurface";
import {BaseMorphoMarketSurface} from "./BaseMorphoMarketSurface";
import {NETWORK_TABS_BUSY_HINT} from "./useReportBusy";

/**
 * Ethereum's market always; BNB Chain and Base markets only when their respective default-OFF build flags are true.
 * Tabs are disabled while any surface is busy so an in-flight write cannot be orphaned by switching away (BP-W3-02).
 */
export function MarketsSurface() {
  const [network, setNetwork] = useState<"ethereum" | "bsc" | "base">("ethereum");
  const [ethBusy, setEthBusy] = useState(false);
  const [bscBusy, setBscBusy] = useState(false);
  const [baseBusy, setBaseBusy] = useState(false);
  const busy = ethBusy || bscBusy || baseBusy;
  const showBsc = bscMorphoBuildEnabled();
  const showBase = baseMorphoBuildEnabled();
  if (!showBsc && !showBase) return <MorphoMarketSurface />;
  const networks = (["ethereum", ...(showBsc ? ["bsc"] : []), ...(showBase ? ["base"] : [])]) as readonly ("ethereum" | "bsc" | "base")[];
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap gap-2" role="group" aria-label="Market network">
        {networks.map((n) => (
          <button
            key={n}
            type="button"
            aria-pressed={network === n} disabled={busy} onClick={() => setNetwork(n)}
            className={`rounded-pill border px-4 py-2 text-[12.5px] disabled:cursor-not-allowed disabled:opacity-50 ${
              network === n ? "border-accent bg-accent-faint text-accent" : "border-line text-ink-faint"
            }`}
          >
            {n === "ethereum" ? "Ethereum · USDC" : n === "bsc" ? "BNB Chain · USDT" : "Base · USDC"}
          </button>
        ))}
      </div>
      {busy ? <p role="status" className="text-[12px] text-ink-muted">{NETWORK_TABS_BUSY_HINT}</p> : null}
      <div hidden={network !== "ethereum"}><MorphoMarketSurface onBusyChange={setEthBusy} /></div>
      {showBsc && (network === "bsc" || bscBusy) ? <div hidden={network !== "bsc"}><BscMorphoMarketSurface onBusyChange={setBscBusy} /></div> : null}
      {showBase && (network === "base" || baseBusy) ? <div hidden={network !== "base"}><BaseMorphoMarketSurface onBusyChange={setBaseBusy} /></div> : null}
    </div>
  );
}
