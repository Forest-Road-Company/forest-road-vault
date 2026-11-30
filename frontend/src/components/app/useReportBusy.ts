"use client";

import {useEffect, useRef} from "react";

/** Shown under the network tabs while the surface below has a transaction in flight (Corrovera BP-W3-02). */
export const NETWORK_TABS_BUSY_HINT = "Finish or wait for the pending transaction before switching networks.";

/** Reports `busy` to an optional parent callback from an effect, and `false` on unmount (Corrovera BP-W3-02). With no
 *  callback it does nothing, so the default-build surfaces, which pass none, behave exactly as before. */
export function useReportBusy(busy: boolean, onBusyChange?: (busy: boolean) => void) {
  const callback = useRef(onBusyChange);
  useEffect(() => {callback.current = onBusyChange;}, [onBusyChange]);
  useEffect(() => {callback.current?.(busy);}, [busy]);
  useEffect(() => () => {callback.current?.(false);}, []);
}
