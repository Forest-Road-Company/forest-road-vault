"use client";

/**
 * Hero figure strip.
 *
 * The headline figures are the ones that are structurally true at any scale, * how the book is divided and how many layers of capital sit ahead of a
 * depositor, derived from the same data the rest of the site renders, so they
 * cannot drift from it.
 *
 * Live chain reads follow as a secondary line rather than leading. They remain
 * visible on the page across mainnet, testnet and local-fork builds so the site
 * reconciles directly to live contract state rather than static headline claims.
 *
 * Anything not honestly derivable from chain state (e.g. trailing yield, which
 * needs rate history) is not shown. Live values render ", " until the reads
 * resolve; nothing is simulated.
 */

import { useReadContracts } from "wagmi";
import {
  CONTRACTS,
  IS_LOCAL_FORK,
  IS_MAINNET,
  IS_TESTNET,
  NETWORK_NAME,
} from "@/config/contracts";
import { BRIDGE_ABI, CONTROLLER_ABI, ERC20_ABI, RESERVES_ABI, VAULT_ABI } from "@/lib/abi";
import { fmtAmount } from "@/lib/format";
import { formatAsOfUtcLabel, formatYieldPercent } from "@/lib/liveYield";
import { SECTORS } from "@/lib/verticals";
import { formatPollCadence, PROTOCOL_POLL } from "@/lib/polling";
import { useLiveYield } from "@/components/site/useLiveYield";

const HOME_PROTOCOL_CONTRACTS = [
  { address: CONTRACTS.USDfr!, abi: ERC20_ABI, functionName: "totalSupply" as const },
  { address: CONTRACTS.ReserveManager!, abi: RESERVES_ABI, functionName: "totalBackingValue" as const },
  { address: CONTRACTS.ReserveManager!, abi: RESERVES_ABI, functionName: "idleReserve" as const },
  { address: CONTRACTS.ReserveManager!, abi: RESERVES_ABI, functionName: "deployedPrincipal" as const },
  { address: CONTRACTS.sUSDfr!, abi: VAULT_ABI, functionName: "currentExchangeRate" as const },
  { address: CONTRACTS.ClaimBridge!, abi: BRIDGE_ABI, functionName: "totalOriginated" as const },
  { address: CONTRACTS.ReserveManager!, abi: RESERVES_ABI, functionName: "recognizedBackingValue" as const },
  { address: CONTRACTS.MintRedeemController!, abi: CONTROLLER_ABI, functionName: "totalUSDfr" as const },
] as const;

/**
 * Shared homepage protocol multicall used by both `HeroLiveStats` and `HomeTransparencyPreview`
 * so TanStack Query deduplicates `/` down to a single 8-call `Multicall3` request and fails
 * closed on refetch errors rather than displaying stale figures.
 */
export function useHomeProtocolStats() {
  const { data: rawData, error, failureReason } = useReadContracts({
    allowFailure: true,
    batchSize: 65_536,
    query: PROTOCOL_POLL,
    contracts: HOME_PROTOCOL_CONTRACTS,
  });
  const data = (failureReason ?? error) ? undefined : rawData;
  const value = (index: number) =>
    data?.[index]?.status === "success" ? (data[index].result as bigint) : undefined;
  const totalUsdfrEntry = data?.[7];
  const recognizedEntry = data?.[6];
  // Match MintRedeemController.backingInvariantHolds(): economic supply (totalUSDfr) vs
  // recognizedBackingValue (backing net of physical USDC custody shortfall).
  const supply =
    totalUsdfrEntry?.status === "success"
      ? (totalUsdfrEntry.result as bigint)
      : !IS_MAINNET && totalUsdfrEntry?.status === "failure"
        ? value(0)
        : undefined;
  const backing =
    recognizedEntry?.status === "success"
      ? (recognizedEntry.result as bigint)
      : !IS_MAINNET && recognizedEntry?.status === "failure"
        ? value(1)
        : undefined;
  return {
    supply,
    backing,
    idle: value(2),
    deployed: value(3),
    rate: value(4),
    facilities: value(5),
  };
}

const receivable = SECTORS.filter(
  (v) => v.collateralModel === "receivable",
).length;
const markedToMarket = SECTORS.length - receivable;

const STRUCTURE = [
  { value: SECTORS.length, label: "Sectors" },
  { value: receivable, label: "Receivable-backed" },
  { value: markedToMarket, label: "Marked-to-market" },
];

export function HeroLiveStats() {
  const liveYield = useLiveYield();
  const { supply, backing, facilities } = useHomeProtocolStats();
  const netApyValue =
    liveYield.phase === "ready" ? formatYieldPercent(liveYield.data.netApyBps) : "–";
  const yieldStale = liveYield.phase === "ready" && liveYield.stale;
  const yieldAsOfLabel =
    liveYield.phase === "ready" ? formatAsOfUtcLabel(liveYield.data.asOfIso) : null;
  const yieldBlock = liveYield.phase === "ready" ? liveYield.data.asOfBlock : null;

  const live = [
    {
      label: yieldStale ? "sUSDfr net APY (stale)" : "sUSDfr net APY",
      value: netApyValue,
    },
    {
      label: "supply",
      value: supply !== undefined ? `${fmtAmount(supply, 18, 0)} USDfr` : "–",
    },
    {
      label: "backing",
      value: backing !== undefined ? `$${fmtAmount(backing, 18, 0)}` : "–",
    },
    {
      label: "facilities originated",
      value: facilities !== undefined ? facilities.toString() : "–",
    },
  ];

  return (
    <div className="mt-14">
      <div className="rule-draw h-px w-full bg-on-navy-line" />
      <dl className="mt-6 flex flex-wrap gap-x-12 gap-y-7">
        {/* A div in a dl must hold its dt before its dd, so the term leads in
            the DOM and the figure is ordered above it visually. Emitting the
            value first would announce a figure with no term in front of it. */}
        <div className="flex flex-col">
          <dt className="running-head order-2 mt-2.5">
            {yieldStale ? (
              <span className="text-warn">
                Stale net APY{" "}
                <span className="font-normal opacity-90">
                  ({yieldAsOfLabel ? `as of ${yieldAsOfLabel}` : "refresh failed"})
                </span>
              </span>
            ) : (
              <>
                Current net APY <span className="font-normal opacity-75">(variable)</span>
              </>
            )}
          </dt>
          <dd
            data-figure
            className="display order-1 text-[32px] leading-none text-on-navy md:text-[38px]"
            title={
              yieldStale
                ? `Stale indicative net sUSDfr APY (as of ${yieldAsOfLabel ?? "prior snapshot"}${yieldBlock ? `, block ${yieldBlock}` : ""}; refresh failed or expired).`
                : `Current indicative net sUSDfr APY derived from live performing credit facilities after protocol and vault fees${yieldAsOfLabel ? ` (as of ${yieldAsOfLabel}${yieldBlock ? `, block ${yieldBlock}` : ""})` : ""}; variable, not guaranteed.`
            }
          >
            {netApyValue}
          </dd>
        </div>
        {STRUCTURE.map((s) => (
          <div key={s.label} className="flex flex-col">
            <dt className="running-head order-2 mt-2.5">{s.label}</dt>
            <dd
              data-figure
              className="display order-1 text-[32px] leading-none text-on-navy md:text-[38px]"
            >
              {s.value}
            </dd>
          </div>
        ))}
      </dl>

      <p className="mt-7 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-on-navy-faint">
        <span
          className="h-1.5 w-1.5 flex-none rounded-full bg-on-navy-accent"
          aria-hidden
        />
        <span>
          {IS_LOCAL_FORK ? "Disposable" : "Live"} {NETWORK_NAME}:
        </span>
        {live.map((l) => (
          <span key={l.label}>
            <span data-figure className="text-on-navy-muted">
              {l.value}
            </span>{" "}
            {l.label}
          </span>
        ))}
        <span>
          · refreshed every {formatPollCadence(PROTOCOL_POLL.refetchInterval)}
          {IS_TESTNET ? " · test tokens, no real value" : ""}
        </span>
      </p>
    </div>
  );
}
