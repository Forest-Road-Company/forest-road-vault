"use client";

import {useEffect, useState} from "react";
import {formatUnits} from "viem";
import {useAccount} from "wagmi";
import {baseAddress, baseUint} from "@/lib/baseBridge";
import {baseBuyBuildEnabled, baseRedeemBuildEnabled} from "@/lib/multichainFlags";
import {ACCOUNT_POLL} from "@/lib/polling";

type BasePositionState = {
  owner: string;
  balance: bigint;
  value: bigint;
  ethereumBlock: bigint;
  baseBlock: bigint;
};

/** Live Base mainnet sUSDfr OFT position panel inside YieldPositionPanel's dark surface. Strictly renders null unless Base buy or redeem is enabled. */
export function BasePositionPanel() {
  if (!baseBuyBuildEnabled() && !baseRedeemBuildEnabled()) return null;
  return <BasePosition />;
}

function BasePosition() {
  const {address: owner} = useAccount();
  const [state, setState] = useState<BasePositionState | null>(null);
  const [errorOwner, setErrorOwner] = useState<string | null>(null);
  const error = Boolean(owner && errorOwner === owner.toLowerCase());

  useEffect(() => {
    if (!owner) return;
    const controller = new AbortController();
    let running = false;

    const read = async () => {
      if (running) return;
      running = true;
      try {
        const res = await fetch(`/api/base/position?account=${encodeURIComponent(owner)}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const raw = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok || !raw || raw.ok !== true) throw new Error("Base position unavailable");
        if (baseAddress(raw.account, "account").toLowerCase() !== owner.toLowerCase()) {
          throw new Error("Position wallet changed");
        }
        const e = raw.ethereumBlock as Record<string, unknown> | undefined;
        const b = raw.baseBlock as Record<string, unknown> | undefined;
        const next: BasePositionState = {
          owner,
          balance: baseUint(raw.balance, "Base balance"),
          value: baseUint(raw.value, "position value"),
          ethereumBlock: baseUint(e?.number, "Ethereum block", 64),
          baseBlock: baseUint(b?.number, "Base block", 64),
        };
        if (!controller.signal.aborted) {
          setState(next);
          setErrorOwner(null);
        }
      } catch {
        if (!controller.signal.aborted) setErrorOwner(owner.toLowerCase());
      } finally {
        running = false;
      }
    };

    const onVisibility = () => {
      if (!document.hidden) void read();
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    void read();
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void read();
    }, ACCOUNT_POLL.refetchInterval);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [owner]);

  const current = state?.owner.toLowerCase() === owner?.toLowerCase() && !error ? state : null;

  return (
    <div className="border-t border-white/10 px-7 py-6 sm:px-8" data-testid="base-position-panel" aria-label="Base sUSDfr position">
      <div className="flex flex-wrap items-start justify-between gap-5">
        <div className="min-w-0">
          <h3 className="text-[12px] font-semibold uppercase tracking-[0.15em] text-on-navy/60">Base position</h3>
          <p className="mt-2 font-mono text-[clamp(1.3rem,3vw,1.9rem)] leading-tight [overflow-wrap:anywhere]">
            {current
              ? `${formatUnits(current.balance, 18)} sUSDfr`
              : !owner
                ? "Connect to view"
                : error
                  ? "Read unavailable"
                  : "Reading position..."}
          </p>
        </div>
        <div className="min-w-0">
          <p className="text-[12px] text-on-navy/60">Current vault value</p>
          <p className="mt-2 font-mono text-[18px] [overflow-wrap:anywhere]">
            {current ? `${formatUnits(current.value, 18)} USDfr` : "Not available"}
          </p>
        </div>
      </div>
      <p className="mt-3 max-w-2xl text-[12px] leading-relaxed text-on-navy/60">
        Bridged Base sUSDfr is valued at the Ethereum vault&apos;s fee-net exchange rate. Transfers alone do not establish your personal earned income.
      </p>
      {current ? (
        <p className="mt-2 text-[10px] text-on-navy/45">
          Observed at Base block {current.baseBlock.toString()} and Ethereum block {current.ethereumBlock.toString()}.
        </p>
      ) : null}
    </div>
  );
}
