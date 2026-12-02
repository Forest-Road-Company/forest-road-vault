"use client";

/** Wrong-network banner for the chain selected at build time. */

import {useAccount, useSwitchChain} from "wagmi";
import {NETWORK_NAME} from "@/config/contracts";
import {EXPECTED_CHAIN} from "@/lib/wagmi";
import {getBridgeNetwork} from "@/lib/bscNetworks";
import {bscBuyBuildEnabled, bscRedeemBuildEnabled} from "@/lib/bscBridge";
import {primaryMintBuildEnabled} from "@/lib/bscPrimaryPolicy";
import {BASE_BRIDGE, baseBuyBuildEnabled, basePrimaryMintBuildEnabled, baseRedeemBuildEnabled} from "@/lib/baseBridge";

export function NetworkBanner({
  walletChainId,
  onSwitched,
  bscBuyContext = false,
}: {
  /** The chain the RPC alignment probe got from the wallet itself, when it proved a wrong one. */
  walletChainId?: bigint;
  /** Called once the wallet accepts the switch, so the caller can re-check straight away. */
  onSwitched?: () => void;
  /** Only /app embeds the optional BSC purchase/redemption cards; other Ethereum surfaces retain their network guard. */
  bscBuyContext?: boolean;
}) {
  const {isConnected, chainId} = useAccount();
  const {switchChain, isPending, error} = useSwitchChain();

  // wagmi learns the chain from the connector's events. The alignment probe asks the wallet
  // directly, so it can prove a wrong chain wagmi was never told about, and when it has, its
  // answer is the fresher one. Either is enough to offer the switch.
  const network = getBridgeNetwork();
  const bscFlows = bscBuyBuildEnabled() || bscRedeemBuildEnabled();
  const bscFlowNames = [
    bscBuyBuildEnabled() ? (primaryMintBuildEnabled() ? "Buy or Mint 1:1 flow" : "purchase route") : null,
    bscRedeemBuildEnabled() ? "redemption" : null,
  ].filter(Boolean).join(" and ");
  const baseFlows = baseBuyBuildEnabled() || baseRedeemBuildEnabled();
  const baseFlowNames = [
    baseBuyBuildEnabled() ? (basePrimaryMintBuildEnabled() ? "Buy or Mint 1:1 flow" : "purchase route") : null,
    baseRedeemBuildEnabled() ? "redemption" : null,
  ].filter(Boolean).join(" and ");
  const reportedChain = walletChainId ?? (chainId === undefined ? undefined : BigInt(chainId));
  if (!isConnected || reportedChain === undefined || reportedChain === BigInt(EXPECTED_CHAIN.id)) {
    return null;
  }

  const isBscContext = bscBuyContext && bscFlows && reportedChain === BigInt(network.bscChainId);
  const isBaseContext = bscBuyContext && baseFlows && reportedChain === BigInt(BASE_BRIDGE.baseChain);

  return (
    <div className="mt-6 rounded-card border border-warn/40 bg-warn/10 px-5 py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-[13.5px] text-ink">
          <span className="font-medium">
            {isBscContext ? `${network.bscLabel} connected.` : isBaseContext ? "Base connected." : "Wrong network."}
          </span>{" "}
          <span className="text-ink-muted">
            {isBscContext
              ? `Use the ${network.bscLabel} ${bscFlowNames} below. ${network.ethereumLabel} minting, staking and redemption need ${network.testnet ? "a Sepolia" : "an Ethereum"} wallet connection.`
              : isBaseContext
                ? `Use the Base ${baseFlowNames} below. Ethereum minting, staking and redemption need an Ethereum wallet connection.`
                : <>This build runs on {NETWORK_NAME}. Your wallet is on chain {reportedChain.toString()}.</>}
          </span>
        </p>
        <button
          type="button"
          onClick={() => switchChain({chainId: EXPECTED_CHAIN.id}, {onSuccess: () => onSwitched?.()})}
          disabled={isPending}
          className="rounded-pill bg-warn px-4 py-1.5 text-[12.5px] font-medium text-raised transition-transform hover:scale-[1.02] disabled:opacity-60"
        >
          {isPending ? "Switching…" : `Switch to ${NETWORK_NAME}`}
        </button>
      </div>
      {!isPending && error ? (
        <p className="mt-2 text-[13px] text-danger">
          Switch failed: {error.message.split("\n")[0]}. Switch to {NETWORK_NAME} manually in your wallet.
        </p>
      ) : null}
    </div>
  );
}
