"use client";

import {useEffect, useState} from "react";
import {parseLiveVaultYieldWire, type LiveVaultYieldWire} from "@/lib/liveYield";

export type LiveYieldState =
  | {readonly phase: "loading"; readonly data: null}
  | {readonly phase: "ready"; readonly data: LiveVaultYieldWire}
  | {readonly phase: "unavailable"; readonly data: null};

const FRESH_TTL_MS = 60_000;
const REFRESH_INTERVAL_MS = 120_000;

let sharedData: LiveVaultYieldWire | null = null;
let sharedFetchedAtMs = 0;
let sharedInflight: Promise<LiveVaultYieldWire | null> | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

export function resetLiveYieldClientCacheForTests(): void {
  sharedData = null;
  sharedFetchedAtMs = 0;
  sharedInflight = null;
}

async function fetchLiveYieldOnce(force = false): Promise<LiveVaultYieldWire | null> {
  const now = Date.now();
  if (!force && sharedData && now - sharedFetchedAtMs < FRESH_TTL_MS) {
    return sharedData;
  }
  if (sharedInflight) return sharedInflight;

  sharedInflight = (async () => {
    try {
      const response = await fetch("/api/yield", {
        method: "GET",
        headers: {accept: "application/json"},
      });
      if (!response.ok) return null;
      const parsed = parseLiveVaultYieldWire(await response.json());
      if (!parsed) return null;
      sharedData = parsed;
      sharedFetchedAtMs = Date.now();
      notifyListeners();
      return parsed;
    } catch {
      return null;
    } finally {
      sharedInflight = null;
    }
  })();

  return sharedInflight;
}

/**
 * Shared client hook for `/api/yield` (CDN-cached server multicall — ZERO browser RPC calls).
 * Deduplicates across SiteNav, HeroLiveStats, and YieldPositionPanel so every page load issues
 * at most 1 lightweight `/api/yield` request, and pauses background refreshes when tab is hidden.
 */
export function useLiveYield(): LiveYieldState {
  const [state, setState] = useState<LiveYieldState>(() =>
    sharedData ? {phase: "ready", data: sharedData} : {phase: "loading", data: null},
  );

  useEffect(() => {
    let mounted = true;
    const sync = () => {
      if (!mounted) return;
      if (sharedData) {
        setState({phase: "ready", data: sharedData});
      }
    };
    listeners.add(sync);

    const runRefresh = (force = false) => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void fetchLiveYieldOnce(force).then((result) => {
        if (!mounted) return;
        if (result) {
          setState({phase: "ready", data: result});
        } else if (!sharedData) {
          setState({phase: "unavailable", data: null});
        }
      });
    };

    runRefresh(false);

    const timer = window.setInterval(() => runRefresh(true), REFRESH_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        runRefresh(false);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      mounted = false;
      listeners.delete(sync);
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  return state;
}
