import "@testing-library/jest-dom/vitest";
import {afterAll, afterEach} from "vitest";
import {installWalletConnectGuard, takeWalletConnectGuardHits} from "./walletConnectGuard";

// Node 25+ exposes a broken global `localStorage` stub when `--localstorage-file` is unset, shadowing jsdom's Storage.
if (typeof window !== "undefined" && typeof globalThis.localStorage?.clear !== "function") {
  const store = new Map<string, string>();
  const memoryStorage: Storage = {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(k: string) { return store.has(k) ? store.get(k)! : null; },
    key(i: number) { return [...store.keys()][i] ?? null; },
    removeItem(k: string) { store.delete(k); },
    setItem(k: string, v: string) { store.set(String(k), String(v)); },
  };
  Object.defineProperty(globalThis, "localStorage", {configurable: true, writable: true, value: memoryStorage});
  Object.defineProperty(window, "localStorage", {configurable: true, writable: true, value: memoryStorage});
}

// No test may reach a real WalletConnect provider (see walletConnectGuard.ts). The guard is a plain assignment, which
// vi.restoreAllMocks() cannot undo; a test that reached it fails here even if its caller swallowed the refusal.
installWalletConnectGuard();
function failOnWalletConnect(when: string) {
  const hits = takeWalletConnectGuardHits();
  if (hits.length) throw new Error(`${hits.length} real WalletConnect provider init call(s) ${when}: ${JSON.stringify(hits)}. Stub EthereumProvider.init with vi.spyOn.`);
}
afterEach(() => failOnWalletConnect("in this test"));
afterAll(() => failOnWalletConnect("after this file's last test"));
