"use client";

import {useEffect, useState} from "react";
import {parseLiveVaultYieldWire, type LiveVaultYieldWire} from "@/lib/liveYield";

export type LiveYieldState =
  | {readonly phase: "loading"; readonly data: null; readonly stale: false; readonly lastErrorAt: null}
  | {
      readonly phase: "ready";
      readonly data: LiveVaultYieldWire;
      readonly stale: boolean;
      readonly lastErrorAt: number | null;
    }
  | {readonly phase: "unavailable"; readonly data: null; readonly stale: false; readonly lastErrorAt: number | null};

const FRESH_TTL_MS = 120_000;
const REFRESH_INTERVAL_MS = 180_000;
const STALE_CLIENT_TTL_MS = 420_000;
const PRE_STALE_REFRESH_LEAD_MS = 30_000;
const MIN_REFRESH_DELAY_MS = 15_000;

let sharedData: LiveVaultYieldWire | null = null;
let sharedFetchedAtMs: number | null = null;
let sharedResponseStale = false;
let sharedLastErrorAt: number | null = null;
let sharedInflight: Promise<LiveVaultYieldWire | null> | null = null;
let sharedRefreshTimer: number | null = null;
let sharedVisibilityHandler: (() => void) | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

function nextRefreshDelayMs(now = Date.now()): number {
  if (sharedFetchedAtMs === null) return REFRESH_INTERVAL_MS;
  const elapsedMs = Math.max(0, now - sharedFetchedAtMs);
  const untilPreStale = STALE_CLIENT_TTL_MS - elapsedMs - PRE_STALE_REFRESH_LEAD_MS;
  if (untilPreStale < REFRESH_INTERVAL_MS) {
    return Math.max(MIN_REFRESH_DELAY_MS, untilPreStale);
  }
  return REFRESH_INTERVAL_MS;
}

function scheduleNextRefresh(delayMs = nextRefreshDelayMs()): void {
  if (typeof window === "undefined" || listeners.size === 0) return;
  if (sharedRefreshTimer !== null) {
    window.clearTimeout(sharedRefreshTimer);
    sharedRefreshTimer = null;
  }
  sharedRefreshTimer = window.setTimeout(() => {
    sharedRefreshTimer = null;
    if (listeners.size === 0) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      scheduleNextRefresh(REFRESH_INTERVAL_MS);
      return;
    }
    void fetchLiveYieldOnce(true).finally(() => {
      scheduleNextRefresh();
    });
  }, delayMs);
}

function startSharedPolling(): void {
  if (typeof window === "undefined") return;
  if (sharedRefreshTimer === null) {
    scheduleNextRefresh();
  }
  if (sharedVisibilityHandler === null && typeof document !== "undefined") {
    sharedVisibilityHandler = () => {
      if (document.visibilityState === "visible") {
        void fetchLiveYieldOnce(false).finally(() => {
          scheduleNextRefresh();
        });
      }
    };
    document.addEventListener("visibilitychange", sharedVisibilityHandler);
  }
}

function stopSharedPollingIfIdle(): void {
  if (listeners.size > 0) return;
  if (sharedRefreshTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(sharedRefreshTimer);
    sharedRefreshTimer = null;
  }
  if (sharedVisibilityHandler !== null && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", sharedVisibilityHandler);
    sharedVisibilityHandler = null;
  }
}

function buildSharedState(now = Date.now()): LiveYieldState {
  if (sharedData) {
    const stale =
      sharedData.stale === true ||
      sharedResponseStale ||
      sharedLastErrorAt !== null ||
      (sharedFetchedAtMs !== null && now - sharedFetchedAtMs >= STALE_CLIENT_TTL_MS);
    return {
      phase: "ready",
      data: sharedData,
      stale,
      lastErrorAt: sharedLastErrorAt,
    };
  }
  if (sharedLastErrorAt !== null) {
    return {phase: "unavailable", data: null, stale: false, lastErrorAt: sharedLastErrorAt};
  }
  return {phase: "loading", data: null, stale: false, lastErrorAt: null};
}

export function resetLiveYieldClientCacheForTests(): void {
  sharedData = null;
  sharedFetchedAtMs = null;
  sharedResponseStale = false;
  sharedLastErrorAt = null;
  sharedInflight = null;
  if (sharedRefreshTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(sharedRefreshTimer);
    sharedRefreshTimer = null;
  }
  if (sharedVisibilityHandler !== null && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", sharedVisibilityHandler);
    sharedVisibilityHandler = null;
  }
  listeners.clear();
}

async function fetchLiveYieldOnce(force = false): Promise<LiveVaultYieldWire | null> {
  const now = Date.now();
  if (
    !force &&
    sharedData &&
    sharedFetchedAtMs !== null &&
    now - sharedFetchedAtMs < FRESH_TTL_MS &&
    sharedLastErrorAt === null
  ) {
    return sharedData;
  }
  if (sharedInflight) return sharedInflight;

  sharedInflight = (async () => {
    try {
      const response = await fetch("/api/yield", {
        method: "GET",
        headers: {accept: "application/json"},
      });
      if (!response.ok) {
        sharedLastErrorAt = Date.now();
        notifyListeners();
        return null;
      }
      const parsed = parseLiveVaultYieldWire(await response.json());
      if (!parsed) {
        sharedLastErrorAt = Date.now();
        notifyListeners();
        return null;
      }
      // M-02 / WEB-02: Read RFC 9111 `Age` header (immune to client clock skew) so Vercel CDN
      // `stale-if-error=600` responses with JSON `stale: false` still trigger stale UI once aged.
      const receivedAtMs = Date.now();
      const rawAge = response.headers.get("age");
      const ageSec = rawAge !== null && rawAge.trim() !== "" ? Number(rawAge) : Number.NaN;
      const ageMs = Number.isFinite(ageSec) && ageSec > 0 ? ageSec * 1_000 : 0;
      sharedData = parsed;
      sharedFetchedAtMs = receivedAtMs - ageMs;
      sharedResponseStale = parsed.stale === true || ageMs >= STALE_CLIENT_TTL_MS;
      sharedLastErrorAt = null;
      scheduleNextRefresh(nextRefreshDelayMs(receivedAtMs));
      notifyListeners();
      return parsed;
    } catch {
      sharedLastErrorAt = Date.now();
      notifyListeners();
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
 * at most 1 lightweight `/api/yield` request, pauses background refreshes when tab is hidden,
 * and surfaces explicit stale state (`stale: true`, `lastErrorAt`) whenever the server returns a
 * stale fallback, a client refresh fails, or the local snapshot exceeds its freshness TTL (WEB-02).
 */
export function useLiveYield(): LiveYieldState {
  const [state, setState] = useState<LiveYieldState>(() => buildSharedState());

  useEffect(() => {
    let mounted = true;
    const sync = () => {
      if (!mounted) return;
      if (sharedData) {
        setState(buildSharedState());
      } else if (sharedLastErrorAt !== null) {
        setState({phase: "unavailable", data: null, stale: false, lastErrorAt: sharedLastErrorAt});
      }
    };
    listeners.add(sync);

    const runRefresh = (force = false) => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void fetchLiveYieldOnce(force).then((result) => {
        if (!mounted) return;
        if (result || sharedData) {
          setState(buildSharedState());
        } else {
          setState({phase: "unavailable", data: null, stale: false, lastErrorAt: sharedLastErrorAt});
        }
      });
    };

    runRefresh(false);
    startSharedPolling();

    return () => {
      mounted = false;
      listeners.delete(sync);
      stopSharedPollingIfIdle();
    };
  }, []);

  return state;
}
