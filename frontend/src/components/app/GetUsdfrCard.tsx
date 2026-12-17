"use client";

/**
 * Get USDfr: the first write card on /app.
 *
 * It always has two tabs so the staging design and the production application share the same
 * information architecture. Buy is the default for every address. On Ethereum mainnet it swaps
 * USDC for USDfr through the third-party Uniswap pool on this page; on a testnet the same tab is
 * an explicit, non-transactional preview because no Sepolia pool exists. Mint 1:1 remains the
 * KYC-gated primary mint and is the usable route on testnet.
 *
 * Both panels stay mounted and the inactive one is hidden, so switching tabs never orphans a
 * write in flight or discards what was typed.
 */

import dynamic from "next/dynamic";
import {useEffect, useId, useRef, useState, type KeyboardEvent} from "react";
import {getBridgeNetwork} from "@/lib/bscNetworks";
import {IS_TESTNET} from "@/config/contracts";
import {BuyUsdfrPanel} from "@/components/app/BuyUsdfrPanel";
import {MintForm} from "@/components/app/MintCard";
import {RemotePanelBoundary, createRetryableDynamic} from "@/components/app/RemotePanelBoundary";
import {NETWORK_TABS_BUSY_HINT} from "@/components/app/useReportBusy";
import {
  createTabSwitchController,
  type EvmSurfaceNetwork,
  type TabSwitchController,
  type TabSwitchRun,
} from "@/lib/walletChainSwitch";
import {
  baseBuyBuildEnabled,
  basePrimaryMintBuildEnabled,
  bscBuyBuildEnabled,
  bscPrimaryMintBuildEnabled,
  solanaBuyBuildEnabled,
  solanaPrimaryMintBuildEnabled,
} from "@/lib/multichainFlags";

// CRV-FC3-08: Distinct retryable dynamic slots per tab (Buy vs Mint 1:1) so retrying a failed
// Mint panel chunk never unmounts or resets a healthy sibling Buy panel (and vice versa).
const {Panel: BscBuyTabPanel, reset: resetBscBuyTabPanel} = createRetryableDynamic(() =>
  dynamic(() => import("@/components/app/BscBuyPanel").then((m) => m.BscBuyPanel), {ssr: false}),
);
const {Panel: BaseBuyTabPanel, reset: resetBaseBuyTabPanel} = createRetryableDynamic(() =>
  dynamic(() => import("@/components/app/BaseBuyPanel").then((m) => m.BaseBuyPanel), {ssr: false}),
);
const {Panel: SolanaBuyTabPanel, reset: resetSolanaBuyTabPanel} = createRetryableDynamic(() =>
  dynamic(() => import("@/components/app/SolanaBuyPanel").then((m) => m.SolanaBuyPanel), {ssr: false}),
);
const {Panel: BscMintTabPanel, reset: resetBscMintTabPanel} = createRetryableDynamic(() =>
  dynamic(() => import("@/components/app/BscBuyPanel").then((m) => m.BscBuyPanel), {ssr: false}),
);
const {Panel: BaseMintTabPanel, reset: resetBaseMintTabPanel} = createRetryableDynamic(() =>
  dynamic(() => import("@/components/app/BaseBuyPanel").then((m) => m.BaseBuyPanel), {ssr: false}),
);
const {Panel: SolanaMintTabPanel, reset: resetSolanaMintTabPanel} = createRetryableDynamic(() =>
  dynamic(() => import("@/components/app/SolanaBuyPanel").then((m) => m.SolanaBuyPanel), {ssr: false}),
);

type GetUsdfrTab = "buy" | "mint";

const TABS: readonly {id: GetUsdfrTab; label: string}[] = [
  {id: "buy", label: "Buy"},
  {id: "mint", label: "Mint 1:1"},
];

export function GetUsdfrCard({
  writesEnabled,
  chainOk,
  chainBlockReason,
  buyChainBlockReason,
  onRecheckRpc,
  onSwitchToEthereum,
  switchingToEthereum = false,
  switchToEthereumError,
  onSwitchNetwork,
  walletChainId,
  walletConnected,
}: {
  writesEnabled: boolean;
  chainOk: boolean;
  chainBlockReason?: string | null;
  buyChainBlockReason?: string | null;
  onRecheckRpc?: () => void;
  onSwitchToEthereum?: () => void;
  switchingToEthereum?: boolean;
  switchToEthereumError?: string | null;
  onSwitchNetwork?: TabSwitchRun;
  walletChainId?: number;
  walletConnected?: boolean;
}) {
  return (
    <GetUsdfrTabs
      writesEnabled={writesEnabled}
      chainOk={chainOk}
      chainBlockReason={chainBlockReason}
      buyChainBlockReason={buyChainBlockReason}
      onRecheckRpc={onRecheckRpc}
      onSwitchToEthereum={onSwitchToEthereum}
      switchingToEthereum={switchingToEthereum}
      switchToEthereumError={switchToEthereumError}
      onSwitchNetwork={onSwitchNetwork}
      walletChainId={walletChainId}
      walletConnected={walletConnected}
    />
  );
}

function TestnetBuyPreview({onShowMint, busy = false}: {onShowMint: () => void; busy?: boolean}) {
  return (
    <>
      <p className="mt-3 text-[13px] leading-relaxed text-ink-muted">
        Buy USDfr with USDC through the USDfr/USDC Uniswap v4 pool. Open to any eligible address;
        KYC is not required for the secondary-market route.
      </p>

      <div
        role="img"
        className="action-card-route action-card-route--buy mt-5"
        aria-label="USDC routes through the Uniswap v4 pool and returns USDfr"
      >
        <span aria-hidden="true"><b>USDC</b><small>you pay</small></span>
        <i aria-hidden="true"><em /></i>
        <span aria-hidden="true" className="action-card-route__core"><b>v4</b><small>Uniswap pool</small></span>
        <i aria-hidden="true"><em /></i>
        <span aria-hidden="true"><b>USDfr</b><small>you receive</small></span>
      </div>

      <div className="op-field mt-5 px-4 py-3" data-disabled="true">
        <div className="flex items-center justify-between gap-3">
          <span className="font-mono text-[15px] text-ink-faint">0.00</span>
          <span className="text-[12.5px] font-semibold text-ink-faint">USDC</span>
        </div>
      </div>
      <dl className="mt-3 space-y-2 border-y border-line py-3 text-[11.5px] text-ink-faint">
        <div className="flex items-center justify-between gap-4">
          <dt>Live pool quote</dt><dd className="font-mono text-ink-muted">Ethereum mainnet</dd>
        </div>
        <div className="flex items-center justify-between gap-4">
          <dt>Route</dt><dd className="font-mono text-ink-muted">USDC → USDfr</dd>
        </div>
        <div className="flex items-center justify-between gap-4">
          <dt>Execution</dt><dd className="font-mono text-ink-muted">Uniswap v4</dd>
        </div>
      </dl>

      <button type="button" disabled className="op-action mt-4 w-full px-5 py-2.5 text-[13.5px]">
        Buy available on Ethereum mainnet
      </button>
      <p className="mt-3 text-[13px] leading-relaxed text-ink-faint">
        This design-staging build reads Sepolia, where the production pool does not exist. It never
        redirects a testnet transaction to mainnet or presents an illustrative quote as live.
      </p>
      <button type="button" disabled={busy} onClick={onShowMint} className="u-link mt-auto min-h-10 pt-4 text-left text-[12px] text-ink disabled:cursor-not-allowed disabled:opacity-50">
        Use the Sepolia Mint 1:1 flow instead →
      </button>
    </>
  );
}

function GetUsdfrTabs({
  writesEnabled,
  chainOk,
  chainBlockReason,
  buyChainBlockReason,
  onRecheckRpc,
  onSwitchToEthereum,
  switchingToEthereum = false,
  switchToEthereumError,
  onSwitchNetwork,
  walletChainId,
  walletConnected,
}: {
  writesEnabled: boolean;
  chainOk: boolean;
  chainBlockReason?: string | null;
  buyChainBlockReason?: string | null;
  onRecheckRpc?: () => void;
  onSwitchToEthereum?: () => void;
  switchingToEthereum?: boolean;
  switchToEthereumError?: string | null;
  onSwitchNetwork?: TabSwitchRun;
  walletChainId?: number;
  walletConnected?: boolean;
}) {
  // Buy is selected on load for everyone. Most visitors are not KYC-verified, and nothing about
  // the connected wallet changes the default.
  const isConnected = walletConnected ?? walletChainId !== undefined;
  const [tab, setTab] = useState<GetUsdfrTab>("buy");
  const [origin, setOrigin] = useState<"ethereum" | "bsc" | "base" | "solana">("ethereum");
  const [visitedBuy, setVisitedBuy] = useState<{bsc?: boolean; base?: boolean; solana?: boolean}>({});
  const [visitedMint, setVisitedMint] = useState<{bsc?: boolean; base?: boolean; solana?: boolean}>({});
  const [tabSwitchErrorState, setTabSwitchErrorState] = useState<{
    message: string;
    target: EvmSurfaceNetwork;
  } | null>(null);
  const tabSwitchError = tabSwitchErrorState?.message ?? null;
  const [lastChainId, setLastChainId] = useState(walletChainId);
  const [lastConnected, setLastConnected] = useState(isConnected);
  const [lastChainOk, setLastChainOk] = useState(chainOk);
  if (
    lastChainId !== walletChainId ||
    lastConnected !== isConnected ||
    lastChainOk !== chainOk
  ) {
    const chainChanged = lastChainId !== walletChainId;
    const disconnected = lastConnected && !isConnected;
    setLastChainId(walletChainId);
    setLastConnected(isConnected);
    setLastChainOk(chainOk);
    if (
      tabSwitchErrorState !== null &&
      (chainChanged ||
        disconnected ||
        (chainOk && tabSwitchErrorState.target === "ethereum"))
    ) {
      setTabSwitchErrorState(null);
    }
  }
  const tabSwitchControllerRef = useRef<TabSwitchController | null>(null);
  const getTabSwitchController = () => {
    if (!tabSwitchControllerRef.current) {
      tabSwitchControllerRef.current = createTabSwitchController();
    }
    return tabSwitchControllerRef.current;
  };
  const runSwitchRef = useRef<TabSwitchRun | null>(null);
  const [ethBuyBusy, setEthBuyBusy] = useState(false);
  const [ethMintBusy, setEthMintBusy] = useState(false);
  const [bscBuyBusy, setBscBuyBusy] = useState(false);
  const [bscMintBusy, setBscMintBusy] = useState(false);
  const [baseBuyBusy, setBaseBuyBusy] = useState(false);
  const [baseMintBusy, setBaseMintBusy] = useState(false);
  const [solanaBuyBusy, setSolanaBuyBusy] = useState(false);
  const [solanaMintBusy, setSolanaMintBusy] = useState(false);
  const busy =
    ethBuyBusy ||
    ethMintBusy ||
    bscBuyBusy ||
    bscMintBusy ||
    baseBuyBusy ||
    baseMintBusy ||
    solanaBuyBusy ||
    solanaMintBusy;
  const bscEnabled = bscBuyBuildEnabled();
  const baseEnabled = baseBuyBuildEnabled();
  const solanaEnabled = solanaBuyBuildEnabled();
  const anyBuyOrigin = bscEnabled || baseEnabled || solanaEnabled;
  const primaryEnabled = bscEnabled && bscPrimaryMintBuildEnabled();
  const basePrimaryEnabled = basePrimaryMintBuildEnabled();
  const solanaPrimaryEnabled = solanaPrimaryMintBuildEnabled();
  const anyMintOrigin = primaryEnabled || basePrimaryEnabled || solanaPrimaryEnabled;
  const [mintOrigin, setMintOrigin] = useState<"ethereum" | "bsc" | "base" | "solana">("ethereum");
  const network = getBridgeNetwork();
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const tabId = (id: GetUsdfrTab) => `${baseId}-tab-${id}`;
  const panelId = (id: GetUsdfrTab) => `${baseId}-panel-${id}`;
  const tabButtons = useRef<Partial<Record<GetUsdfrTab, HTMLButtonElement | null>>>({});

  useEffect(() => {
    runSwitchRef.current = !busy && onSwitchNetwork ? onSwitchNetwork : null;
  }, [busy, onSwitchNetwork]);

  useEffect(() => {
    if (!isConnected) {
      tabSwitchControllerRef.current?.cancel();
    }
  }, [isConnected]);

  useEffect(() => {
    tabSwitchControllerRef.current?.notifyChainObserved(walletChainId);
  }, [walletChainId]);

  useEffect(() => {
    if (chainOk) {
      tabSwitchControllerRef.current?.notifyEthereumAligned();
    }
  }, [chainOk]);

  useEffect(() => {
    const controller = getTabSwitchController();
    controller.activate();
    return () => {
      controller.dispose();
    };
  }, []);

  const handleCardSwitchToEthereum = onSwitchToEthereum
    ? () => {
        setTabSwitchErrorState(null);
        tabSwitchControllerRef.current?.cancel();
        onSwitchToEthereum();
      }
    : undefined;

  const promptNetworkSwitch = (target: EvmSurfaceNetwork) => {
    setTabSwitchErrorState(null);
    if (busy || !onSwitchNetwork) {
      tabSwitchControllerRef.current?.cancel();
      return;
    }
    getTabSwitchController().request(
      target,
      () => runSwitchRef.current,
      (message, errTarget) => setTabSwitchErrorState({message, target: errTarget}),
      onSwitchNetwork,
    );
  };

  const select = (id: GetUsdfrTab, moveFocus = false) => {
    if (busy) return;
    setTab(id);
    setTabSwitchErrorState(null);
    if (moveFocus) tabButtons.current[id]?.focus();
    const targetOrigin = id === "buy" ? origin : mintOrigin;
    if (targetOrigin === "solana") {
      tabSwitchControllerRef.current?.cancel();
      return;
    }
    promptNetworkSwitch(targetOrigin);
  };

  // WAI-ARIA tabs with automatic activation: arrows move between tabs and select them, Home
  // and End jump to the ends; Tab leaves the tab list for the open panel.
  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (busy) return;
    const index = TABS.findIndex((candidate) => candidate.id === tab);
    let next: number | null = null;
    if (event.key === "ArrowRight") next = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = TABS.length - 1;
    if (next === null) return;
    event.preventDefault();
    select(TABS[next].id, true);
  };

  const selectBuyOrigin = (next: "ethereum" | "bsc" | "base" | "solana") => {
    setOrigin(next);
    if (next !== "ethereum") setVisitedBuy((v) => (v[next] ? v : {...v, [next]: true}));
    if (next === "solana") {
      setTabSwitchErrorState(null);
      tabSwitchControllerRef.current?.cancel();
      return;
    }
    promptNetworkSwitch(next);
  };

  const selectMintOrigin = (next: "ethereum" | "bsc" | "base" | "solana") => {
    setMintOrigin(next);
    if (next !== "ethereum") setVisitedMint((v) => (v[next] ? v : {...v, [next]: true}));
    if (next === "solana") {
      setTabSwitchErrorState(null);
      tabSwitchControllerRef.current?.cancel();
      return;
    }
    promptNetworkSwitch(next);
  };

  const ethereumPanel = IS_TESTNET ? (
    <TestnetBuyPreview onShowMint={() => select("mint")} busy={busy} />
  ) : (
    <BuyUsdfrPanel
      chainOk={chainOk}
      chainBlockReason={buyChainBlockReason}
      onRecheckRpc={onRecheckRpc}
      onSwitchToEthereum={handleCardSwitchToEthereum}
      switchingToEthereum={switchingToEthereum}
      switchToEthereumError={switchToEthereumError}
      active={tab === "buy" && (!anyBuyOrigin || origin === "ethereum")}
      onShowMint={() => select("mint")}
      onBusyChange={setEthBuyBusy}
      tabBusy={busy}
    />
  );

  return (
    <div id="get-usdfr-card" className="panel app-action-card app-action-card--mint flex scroll-mt-24 flex-col p-6" data-viewport-replay="">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h3 id={titleId} className="font-display text-[16px] font-semibold tracking-tight">
          {(((bscEnabled && origin === "bsc") || (baseEnabled && origin === "base") || (solanaEnabled && origin === "solana")) && tab === "buy") ||
          (((primaryEnabled && mintOrigin === "bsc") || (basePrimaryEnabled && mintOrigin === "base") || (solanaPrimaryEnabled && mintOrigin === "solana")) && tab === "mint")
            ? "Get sUSDfr"
            : "Get USDfr"}
        </h3>
        <div role="tablist" aria-labelledby={titleId} className="flex gap-1 rounded-pill border border-line bg-surface p-0.5">
          {TABS.map((candidate) => {
            const selected = tab === candidate.id;
            return (
              <button
                key={candidate.id}
                ref={(node) => {
                  tabButtons.current[candidate.id] = node;
                }}
                id={tabId(candidate.id)}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={panelId(candidate.id)}
                disabled={busy}
                tabIndex={selected ? 0 : -1}
                onClick={() => select(candidate.id)}
                onKeyDown={onTabKeyDown}
                className={`min-h-9 rounded-pill px-3.5 py-2 text-[12px] font-semibold tracking-[0.02em] transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                  selected ? "bg-accent text-raised" : "text-ink-faint hover:text-ink-muted"
                }`}
              >
                {candidate.label}
              </button>
            );
          })}
        </div>
      </div>
      {busy ? <p role="status" className="mt-2 text-[12px] text-ink-muted">{NETWORK_TABS_BUSY_HINT}</p> : null}

      <div
        role="tabpanel"
        id={panelId("buy")}
        aria-labelledby={tabId("buy")}
        hidden={tab !== "buy"}
        className={tab === "buy" ? "flex flex-1 flex-col" : undefined}
      >
        {anyBuyOrigin ? (
          <>
            <div className="mt-4 flex flex-wrap gap-2" role="group" aria-label="Purchase network">
              <button type="button" aria-pressed={origin === "ethereum"} disabled={busy} onClick={() => selectBuyOrigin("ethereum")} className={`min-h-9 rounded-pill border px-3 py-2 text-[12px] disabled:cursor-not-allowed disabled:opacity-50 ${origin === "ethereum" ? "border-accent bg-accent-faint text-accent" : "border-line text-ink-faint"}`}>{network.ethereumLabel}</button>
              {bscEnabled ? <button type="button" aria-pressed={origin === "bsc"} disabled={busy} onClick={() => selectBuyOrigin("bsc")} className={`min-h-9 rounded-pill border px-3 py-2 text-[12px] disabled:cursor-not-allowed disabled:opacity-50 ${origin === "bsc" ? "border-accent bg-accent-faint text-accent" : "border-line text-ink-faint"}`}>{network.bscLabel}</button> : null}
              {baseEnabled ? <button type="button" aria-pressed={origin === "base"} disabled={busy} onClick={() => selectBuyOrigin("base")} className={`min-h-9 rounded-pill border px-3 py-2 text-[12px] disabled:cursor-not-allowed disabled:opacity-50 ${origin === "base" ? "border-accent bg-accent-faint text-accent" : "border-line text-ink-faint"}`}>Base</button> : null}
              {solanaEnabled ? <button type="button" aria-pressed={origin === "solana"} disabled={busy} onClick={() => selectBuyOrigin("solana")} className={`min-h-9 rounded-pill border px-3 py-2 text-[12px] disabled:cursor-not-allowed disabled:opacity-50 ${origin === "solana" ? "border-accent bg-accent-faint text-accent" : "border-line text-ink-faint"}`}>Solana</button> : null}
            </div>
            {tabSwitchError ? <p role="status" className="mt-2 text-[12px] leading-snug text-danger">{tabSwitchError}</p> : null}
            <div hidden={origin !== "ethereum"} className={origin === "ethereum" ? "flex flex-1 flex-col" : undefined}>{ethereumPanel}</div>
            {bscEnabled && (visitedBuy.bsc || (tab === "buy" && origin === "bsc") || bscBuyBusy) ? <div hidden={origin !== "bsc"} className={origin === "bsc" ? "flex flex-1 flex-col" : undefined}><RemotePanelBoundary label={`${network.bscLabel} purchase panel`} onError={() => setBscBuyBusy(false)} onRetry={resetBscBuyTabPanel}><BscBuyTabPanel active={tab === "buy" && origin === "bsc"} onBusyChange={setBscBuyBusy} /></RemotePanelBoundary></div> : null}
            {baseEnabled && (visitedBuy.base || (tab === "buy" && origin === "base") || baseBuyBusy) ? <div hidden={origin !== "base"} className={origin === "base" ? "flex flex-1 flex-col" : undefined}><RemotePanelBoundary label="Base purchase panel" onError={() => setBaseBuyBusy(false)} onRetry={resetBaseBuyTabPanel}><BaseBuyTabPanel active={tab === "buy" && origin === "base"} onBusyChange={setBaseBuyBusy} /></RemotePanelBoundary></div> : null}
            {solanaEnabled && (visitedBuy.solana || (tab === "buy" && origin === "solana") || solanaBuyBusy) ? <div hidden={origin !== "solana"} className={origin === "solana" ? "flex flex-1 flex-col" : undefined}><RemotePanelBoundary label="Solana purchase panel" onError={() => setSolanaBuyBusy(false)} onRetry={resetSolanaBuyTabPanel}><SolanaBuyTabPanel active={tab === "buy" && origin === "solana"} onBusyChange={setSolanaBuyBusy} /></RemotePanelBoundary></div> : null}
          </>
        ) : (
          <>
            {tabSwitchError ? <p role="status" className="mt-2 text-[12px] leading-snug text-danger">{tabSwitchError}</p> : null}
            {ethereumPanel}
          </>
        )}
      </div>
      <div
        role="tabpanel"
        id={panelId("mint")}
        aria-labelledby={tabId("mint")}
        hidden={tab !== "mint"}
        className={tab === "mint" ? "flex flex-1 flex-col" : undefined}
      >
        {anyMintOrigin ? (
          <>
            <div className="mt-4 flex flex-wrap gap-2" role="group" aria-label="Mint deposit network">
              <button type="button" aria-pressed={mintOrigin === "ethereum"} disabled={busy} onClick={() => selectMintOrigin("ethereum")} className={`min-h-9 rounded-pill border px-3 py-2 text-[12px] disabled:cursor-not-allowed disabled:opacity-50 ${mintOrigin === "ethereum" ? "border-accent bg-accent-faint text-accent" : "border-line text-ink-faint"}`}>{network.ethereumLabel}</button>
              {primaryEnabled ? <button type="button" aria-pressed={mintOrigin === "bsc"} disabled={busy} onClick={() => selectMintOrigin("bsc")} className={`min-h-9 rounded-pill border px-3 py-2 text-[12px] disabled:cursor-not-allowed disabled:opacity-50 ${mintOrigin === "bsc" ? "border-accent bg-accent-faint text-accent" : "border-line text-ink-faint"}`}>{network.bscLabel}</button> : null}
              {basePrimaryEnabled ? <button type="button" aria-pressed={mintOrigin === "base"} disabled={busy} onClick={() => selectMintOrigin("base")} className={`min-h-9 rounded-pill border px-3 py-2 text-[12px] disabled:cursor-not-allowed disabled:opacity-50 ${mintOrigin === "base" ? "border-accent bg-accent-faint text-accent" : "border-line text-ink-faint"}`}>Base</button> : null}
              {solanaPrimaryEnabled ? <button type="button" aria-pressed={mintOrigin === "solana"} disabled={busy} onClick={() => selectMintOrigin("solana")} className={`min-h-9 rounded-pill border px-3 py-2 text-[12px] disabled:cursor-not-allowed disabled:opacity-50 ${mintOrigin === "solana" ? "border-accent bg-accent-faint text-accent" : "border-line text-ink-faint"}`}>Solana</button> : null}
            </div>
            {tabSwitchError ? <p role="status" className="mt-2 text-[12px] leading-snug text-danger">{tabSwitchError}</p> : null}
            <div hidden={mintOrigin !== "ethereum"} className={mintOrigin === "ethereum" ? "flex flex-1 flex-col" : undefined}>
              <MintForm
                writesEnabled={writesEnabled}
                chainOk={chainOk}
                chainBlockReason={chainBlockReason}
                onRecheckRpc={onRecheckRpc}
                onSwitchToEthereum={handleCardSwitchToEthereum}
                switchingToEthereum={switchingToEthereum}
                switchToEthereumError={switchToEthereumError}
                onShowBuy={() => select("buy")}
                onBusyChange={setEthMintBusy}
                active={tab === "mint" && mintOrigin === "ethereum"}
                tabBusy={busy}
              />
            </div>
            {primaryEnabled && (visitedMint.bsc || (tab === "mint" && mintOrigin === "bsc") || bscMintBusy) ? <div hidden={mintOrigin !== "bsc"} className={mintOrigin === "bsc" ? "flex flex-1 flex-col" : undefined}><RemotePanelBoundary label={`${network.bscLabel} Mint 1:1 panel`} onError={() => setBscMintBusy(false)} onRetry={resetBscMintTabPanel}><BscMintTabPanel mode="mint" active={tab === "mint" && mintOrigin === "bsc"} onBusyChange={setBscMintBusy} /></RemotePanelBoundary></div> : null}
            {basePrimaryEnabled && (visitedMint.base || (tab === "mint" && mintOrigin === "base") || baseMintBusy) ? <div hidden={mintOrigin !== "base"} className={mintOrigin === "base" ? "flex flex-1 flex-col" : undefined}><RemotePanelBoundary label="Base Mint 1:1 panel" onError={() => setBaseMintBusy(false)} onRetry={resetBaseMintTabPanel}><BaseMintTabPanel mode="mint" active={tab === "mint" && mintOrigin === "base"} onBusyChange={setBaseMintBusy} /></RemotePanelBoundary></div> : null}
            {solanaPrimaryEnabled && (visitedMint.solana || (tab === "mint" && mintOrigin === "solana") || solanaMintBusy) ? <div hidden={mintOrigin !== "solana"} className={mintOrigin === "solana" ? "flex flex-1 flex-col" : undefined}><RemotePanelBoundary label="Solana Mint 1:1 panel" onError={() => setSolanaMintBusy(false)} onRetry={resetSolanaMintTabPanel}><SolanaMintTabPanel mode="mint" active={tab === "mint" && mintOrigin === "solana"} onBusyChange={setSolanaMintBusy} /></RemotePanelBoundary></div> : null}
          </>
        ) : (
          <>
            {tabSwitchError ? <p role="status" className="mt-2 text-[12px] leading-snug text-danger">{tabSwitchError}</p> : null}
            <MintForm
              writesEnabled={writesEnabled}
              chainOk={chainOk}
              chainBlockReason={chainBlockReason}
              onRecheckRpc={onRecheckRpc}
              onSwitchToEthereum={handleCardSwitchToEthereum}
              switchingToEthereum={switchingToEthereum}
              switchToEthereumError={switchToEthereumError}
              onShowBuy={() => select("buy")}
              onBusyChange={setEthMintBusy}
              active={tab === "mint"}
              tabBusy={busy}
            />
          </>
        )}
      </div>
    </div>
  );
}
