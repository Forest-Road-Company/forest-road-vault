"use client";

import dynamic from "next/dynamic";
import {useEffect, useRef, useState} from "react";
import {useAccount} from "wagmi";
import {
  baseMorphoBuildEnabled,
  bscMorphoBuildEnabled,
  solanaMarketsBuildEnabled,
} from "@/lib/multichainFlags";
import {
  createTabSwitchController,
  requestWalletNetworkSwitch,
  type TabSwitchController,
  type TabSwitchRun,
} from "@/lib/walletChainSwitch";
import {ConnectControl} from "./ConnectControl";
import {MorphoMarketSurface} from "./MorphoMarketSurface";
import {RemotePanelBoundary, createRetryableDynamic} from "./RemotePanelBoundary";
import {NETWORK_TABS_BUSY_HINT} from "./useReportBusy";

const {Panel: BscMorphoMarketSurface, reset: resetBscMorphoMarketSurface} = createRetryableDynamic(() =>
  dynamic(() => import("./BscMorphoMarketSurface").then((m) => m.BscMorphoMarketSurface), {ssr: false}),
);
const {Panel: BaseMorphoMarketSurface, reset: resetBaseMorphoMarketSurface} = createRetryableDynamic(() =>
  dynamic(() => import("./BaseMorphoMarketSurface").then((m) => m.BaseMorphoMarketSurface), {ssr: false}),
);
const {Panel: SolanaMarketsSurface, reset: resetSolanaMarketsSurface} = createRetryableDynamic(() =>
  dynamic(() => import("./SolanaMarketsSurface").then((m) => m.SolanaMarketsSurface), {ssr: false}),
);

/**
 * Ethereum's market always; BNB Chain, Base, and Solana markets only when their respective default-OFF build flags are true.
 * Tabs are disabled while any surface is busy so an in-flight write cannot be orphaned by switching away (BP-W3-02).
 */
export function MarketsSurface() {
  const {isConnected, chainId, connector} = useAccount();
  const [network, setNetwork] = useState<"ethereum" | "bsc" | "base" | "solana">("ethereum");
  const [visited, setVisited] = useState<{bsc?: boolean; base?: boolean; solana?: boolean}>({});
  const [tabSwitchError, setTabSwitchError] = useState<string | null>(null);
  const [lastChainId, setLastChainId] = useState(chainId);
  const [lastConnected, setLastConnected] = useState(isConnected);
  if (lastChainId !== chainId || lastConnected !== isConnected) {
    setLastChainId(chainId);
    setLastConnected(isConnected);
    if (tabSwitchError !== null) setTabSwitchError(null);
  }
  const tabSwitchControllerRef = useRef<TabSwitchController | null>(null);
  const getTabSwitchController = () => {
    if (!tabSwitchControllerRef.current) {
      tabSwitchControllerRef.current = createTabSwitchController();
    }
    return tabSwitchControllerRef.current;
  };
  const runSwitchRef = useRef<TabSwitchRun | null>(null);
  const [ethBusy, setEthBusy] = useState(false);
  const [bscBusy, setBscBusy] = useState(false);
  const [baseBusy, setBaseBusy] = useState(false);
  const [solanaBusy, setSolanaBusy] = useState(false);
  const [ethSafeContext, setEthSafeContext] = useState(false);
  if (network !== "ethereum" && !visited[network]) {
    setVisited((prev) => ({...prev, [network]: true}));
  }
  const busy = ethBusy || bscBusy || baseBusy || solanaBusy;
  const runCurrentSwitch: TabSwitchRun | null =
    busy || ethSafeContext
      ? null
      : (target, options) =>
          requestWalletNetworkSwitch({
            target,
            isConnected,
            currentChainId: chainId,
            forceSwitch: Boolean(options?.forceSwitch),
            connector,
          });
  useEffect(() => {
    runSwitchRef.current = runCurrentSwitch;
  });
  useEffect(() => {
    if (!isConnected || ethSafeContext) {
      tabSwitchControllerRef.current?.cancel();
    }
  }, [isConnected, ethSafeContext]);
  useEffect(() => {
    tabSwitchControllerRef.current?.notifyChainObserved(chainId);
  }, [chainId]);
  useEffect(() => {
    const controller = getTabSwitchController();
    controller.activate();
    return () => {
      controller.dispose();
    };
  }, []);
  const showBsc = bscMorphoBuildEnabled();
  const showBase = baseMorphoBuildEnabled();
  const showSolana = solanaMarketsBuildEnabled();
  if (!showBsc && !showBase && !showSolana) return <MorphoMarketSurface />;
  const networks = (["ethereum", ...(showBsc ? ["bsc"] : []), ...(showBase ? ["base"] : []), ...(showSolana ? ["solana"] : [])]) as readonly ("ethereum" | "bsc" | "base" | "solana")[];
  const showToolbarConnect = network !== "solana" && !(network === "ethereum" && ethSafeContext);
  const selectNetwork = (next: "ethereum" | "bsc" | "base" | "solana") => {
    setNetwork(next);
    setTabSwitchError(null);
    // Base Morpho market is read-only (no Base wallet writes wired yet), so only auto-switch on
    // write-enabled EVM tabs (Ethereum and BNB Chain), and cancel any pending switch when moving
    // to Solana or Base read-only tabs so stale errors never leak across tabs.
    if (busy || ethSafeContext || next === "solana" || next === "base") {
      tabSwitchControllerRef.current?.cancel();
      return;
    }
    getTabSwitchController().request(
      next,
      () => runSwitchRef.current,
      (message) => setTabSwitchError(message),
      runCurrentSwitch,
    );
  };
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Market network">
          {networks.map((n) => (
            <button
              key={n}
              type="button"
              aria-pressed={network === n} disabled={busy} onClick={() => selectNetwork(n)}
              className={`rounded-pill border px-4 py-2 text-[12.5px] disabled:cursor-not-allowed disabled:opacity-50 ${
                network === n ? "border-accent bg-accent-faint text-accent" : "border-line text-ink-faint"
              }`}
            >
              {n === "ethereum" ? "Ethereum · USDC" : n === "bsc" ? "BNB Chain · USDT" : n === "base" ? "Base · USDC" : "Solana · USDC"}
            </button>
          ))}
        </div>
        {showToolbarConnect ? <ConnectControl /> : null}
      </div>
      {tabSwitchError ? <p role="status" className="text-[12px] leading-snug text-danger">{tabSwitchError}</p> : null}
      {busy ? <p role="status" className="text-[12px] text-ink-muted">{NETWORK_TABS_BUSY_HINT}</p> : null}
      <div hidden={network !== "ethereum"}>
        <MorphoMarketSurface
          onBusyChange={setEthBusy}
          active={network === "ethereum"}
          hideConnectControl
          onSafeContextChange={setEthSafeContext}
        />
      </div>
      {showBsc && (visited.bsc || network === "bsc" || bscBusy) ? (
        <div hidden={network !== "bsc"}>
          <RemotePanelBoundary label="BNB Chain market panel" onError={() => setBscBusy(false)} onRetry={resetBscMorphoMarketSurface}>
            <BscMorphoMarketSurface onBusyChange={setBscBusy} active={network === "bsc"} />
          </RemotePanelBoundary>
        </div>
      ) : null}
      {showBase && (visited.base || network === "base" || baseBusy) ? (
        <div hidden={network !== "base"}>
          <RemotePanelBoundary label="Base market panel" onError={() => setBaseBusy(false)} onRetry={resetBaseMorphoMarketSurface}>
            <BaseMorphoMarketSurface onBusyChange={setBaseBusy} active={network === "base"} />
          </RemotePanelBoundary>
        </div>
      ) : null}
      {showSolana && (visited.solana || network === "solana" || solanaBusy) ? (
        <div hidden={network !== "solana"}>
          <RemotePanelBoundary label="Solana market panel" onError={() => setSolanaBusy(false)} onRetry={resetSolanaMarketsSurface}>
            <SolanaMarketsSurface onBusyChange={setSolanaBusy} active={network === "solana"} />
          </RemotePanelBoundary>
        </div>
      ) : null}
    </div>
  );
}
