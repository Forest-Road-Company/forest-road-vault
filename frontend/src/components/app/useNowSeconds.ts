"use client";

/**
 * Wall-clock seconds as React state: null until mounted (so SSR/hydration render
 * a stable ", "), then ticking on an interval. Exists because calling Date.now()
 * during render is impure (react-hooks/purity) and can mismatch hydration.
 */

import {useEffect, useState} from "react";

export function useNowSeconds(intervalMs = 30_000, enabled = true): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const update = () => setNow(Math.floor(Date.now() / 1000));
    update();
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      update();
    }, intervalMs);
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && !document.hidden) update();
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      clearInterval(id);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [intervalMs, enabled]);
  return now;
}
