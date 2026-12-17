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
const ERROR_BACKOFF_BASE_MS = 30_000;
const STALE_BACKOFF_BASE_MS = 60_000;

let sharedData: LiveVaultYieldWire | null = null;
let sharedFetchedAtMs: number | null = null;
let sharedResponseStale = false;
let sharedLastErrorAt: number | null = null;
let sharedConsecutiveErrors = 0;
let sharedConsecutiveStaleResponses = 0;
let sharedInflight: Promise<LiveVaultYieldWire | null> | null = null;
let sharedRefreshTimer: number | null = null;
let sharedStaleTransitionTimer: number | null = null;
let sharedVisibilityHandler: (() => void) | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

function clearStaleTransitionTimer(): void {
  if (sharedStaleTransitionTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(sharedStaleTransitionTimer);
    sharedStaleTransitionTimer = null;
  }
}

/**
 * Schedules a UI-only listener notification at the exact `STALE_CLIENT_TTL_MS` boundary
 * (zero network traffic) so a CDN `stale-if-error` hit (Age 390..419) transitions cleanly
 * from green to amber at 420s even while network refresh retries are backed off.
 */
function scheduleStaleTransition(now = Date.now()): void {
  clearStaleTransitionTimer();
  if (typeof window === "undefined" || listeners.size === 0) return;
  if (!sharedData || sharedFetchedAtMs === null) return;
  if (sharedData.stale === true || sharedResponseStale || sharedLastErrorAt !== null) return;
  const remainingMs = STALE_CLIENT_TTL_MS - Math.max(0, now - sharedFetchedAtMs);
  if (remainingMs <= 0) return;
  sharedStaleTransitionTimer = window.setTimeout(() => {
    sharedStaleTransitionTimer = null;
    if (listeners.size === 0) return;
    const firedAt = Date.now();
    if (sharedFetchedAtMs !== null && firedAt - sharedFetchedAtMs < STALE_CLIENT_TTL_MS) {
      scheduleStaleTransition(firedAt);
      return;
    }
    notifyListeners();
  }, remainingMs);
}

function nextRefreshDelayMs(now = Date.now()): number {
  if (sharedLastErrorAt !== null) {
    const step = Math.max(0, Math.min(sharedConsecutiveErrors - 1, 3));
    return Math.min(REFRESH_INTERVAL_MS, ERROR_BACKOFF_BASE_MS * 2 ** step);
  }
  if (sharedFetchedAtMs === null) return REFRESH_INTERVAL_MS;
  const elapsedMs = Math.max(0, now - sharedFetchedAtMs);
  const untilPreStale = STALE_CLIENT_TTL_MS - elapsedMs - PRE_STALE_REFRESH_LEAD_MS;
  if (sharedResponseStale || untilPreStale <= 0) {
    const step = Math.max(0, Math.min(sharedConsecutiveStaleResponses - 1, 2));
    return Math.min(REFRESH_INTERVAL_MS, STALE_BACKOFF_BASE_MS * 2 ** step);
  }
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
  if (sharedStaleTransitionTimer === null) {
    scheduleStaleTransition();
  }
  if (sharedVisibilityHandler === null && typeof document !== "undefined") {
    sharedVisibilityHandler = () => {
      if (document.visibilityState === "visible") {
        if (buildSharedState().stale) {
          notifyListeners();
        }
        void fetchLiveYieldOnce(false).finally(() => {
          if (sharedRefreshTimer === null) {
            scheduleNextRefresh();
          }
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
  clearStaleTransitionTimer();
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
  sharedConsecutiveErrors = 0;
  sharedConsecutiveStaleResponses = 0;
  sharedInflight = null;
  if (sharedRefreshTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(sharedRefreshTimer);
    sharedRefreshTimer = null;
  }
  clearStaleTransitionTimer();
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
    sharedLastErrorAt === null &&
    !sharedResponseStale &&
    sharedData.stale !== true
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
        sharedConsecutiveErrors += 1;
        clearStaleTransitionTimer();
        scheduleNextRefresh();
        notifyListeners();
        return null;
      }
      const parsed = parseLiveVaultYieldWire(await response.json());
      if (!parsed) {
        sharedLastErrorAt = Date.now();
        sharedConsecutiveErrors += 1;
        clearStaleTransitionTimer();
        scheduleNextRefresh();
        notifyListeners();
        return null;
      }
      // M-02 / WEB-02: Read RFC 9111 `Age` header (immune to client clock skew) so Vercel CDN
      // `stale-if-error=600` responses with JSON `stale: false` still trigger stale UI once aged.
      const receivedAtMs = Date.now();
      const rawAge = response.headers.get("age");
      const ageSec = rawAge !== null && rawAge.trim() !== "" ? Number(rawAge) : Number.NaN;
      const ageMs = Number.isFinite(ageSec) && ageSec > 0 ? ageSec * 1_000 : 0;
      const responseAlreadyAged =
        parsed.stale === true || ageMs >= STALE_CLIENT_TTL_MS - PRE_STALE_REFRESH_LEAD_MS;
      sharedData = parsed;
      sharedFetchedAtMs = receivedAtMs - ageMs;
      sharedResponseStale = parsed.stale === true || ageMs >= STALE_CLIENT_TTL_MS;
      sharedLastErrorAt = null;
      sharedConsecutiveErrors = 0;
      sharedConsecutiveStaleResponses = responseAlreadyAged ? sharedConsecutiveStaleResponses + 1 : 0;
      scheduleNextRefresh(nextRefreshDelayMs(receivedAtMs));
      scheduleStaleTransition(receivedAtMs);
      notifyListeners();
      return parsed;
    } catch {
      sharedLastErrorAt = Date.now();
      sharedConsecutiveErrors += 1;
      clearStaleTransitionTimer();
      scheduleNextRefresh();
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
