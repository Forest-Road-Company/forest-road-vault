import {appendFileSync} from "node:fs";
import {expect} from "vitest";
import {EthereumProvider} from "@walletconnect/ethereum-provider";
import {UniversalProvider} from "@walletconnect/universal-provider";

/**
 * No test may start a real WalletConnect provider: a real `init` opens a relay connection with whatever project id the
 * test supplied. `setup.ts` installs this guard for every test file. Both providers' `init` are replaced by plain
 * assignment, so `vi.restoreAllMocks()` returns to the guard, never to the real function. A test that needs `init`
 * stubs it with `vi.spyOn`. A call that reaches the guard is refused and recorded, and `setup.ts` fails the test that
 * made it, even where the caller swallows the error (wagmi's connector `setup()` does).
 *
 * When FRV_WALLETCONNECT_GUARD_LOG names a file, each refused call is also appended to it with the running test's name,
 * so a run can show its count and which tests made the calls (the guard's own tests call it on purpose).
 */
export const WALLETCONNECT_GUARD_MESSAGE = "A test reached a real WalletConnect provider init; stub it with vi.spyOn.";
export type WalletConnectGuardHit = {provider: "EthereumProvider" | "UniversalProvider"; projectIdLength: number; chains: string};

const REAL = Symbol.for("frv.walletConnectGuard.real");
const HITS = Symbol.for("frv.walletConnectGuard.hits");
type Guarded = ((options?: unknown) => Promise<never>) & {[REAL]: unknown};

/** Shared by every copy of this module in a worker, so a hit is never lost to a module reset. */
function hits(): WalletConnectGuardHit[] {
  const store = globalThis as unknown as Record<symbol, WalletConnectGuardHit[] | undefined>;
  return (store[HITS] ??= []);
}

function guard(provider: WalletConnectGuardHit["provider"], real: unknown): Guarded {
  const refuse = async (options?: unknown): Promise<never> => {
    const o = (options ?? {}) as {projectId?: unknown; optionalChains?: unknown; rpcMap?: unknown};
    const chains = Array.isArray(o.optionalChains) ? o.optionalChains.join(",")
      : o.rpcMap && typeof o.rpcMap === "object" ? Object.keys(o.rpcMap).join(",") : "";
    const hit: WalletConnectGuardHit = {provider, projectIdLength: typeof o.projectId === "string" ? o.projectId.length : 0, chains};
    hits().push(hit);
    const log = process.env.FRV_WALLETCONNECT_GUARD_LOG;
    if (log) appendFileSync(log, `${JSON.stringify({...hit, test: expect.getState().currentTestName ?? null})}\n`);
    throw new Error(WALLETCONNECT_GUARD_MESSAGE);
  };
  return Object.assign(refuse, {[REAL]: real}) as Guarded;
}

export function isWalletConnectGuard(f: unknown): boolean {
  return typeof f === "function" && REAL in f;
}

/** Replaces both `init` functions, once; a second call keeps the first guard and the real function it holds. */
export function installWalletConnectGuard(): void {
  if (!isWalletConnectGuard(EthereumProvider.init)) {
    EthereumProvider.init = guard("EthereumProvider", EthereumProvider.init) as unknown as typeof EthereumProvider.init;
  }
  if (!isWalletConnectGuard(UniversalProvider.init)) {
    UniversalProvider.init = guard("UniversalProvider", UniversalProvider.init) as unknown as typeof UniversalProvider.init;
  }
}

/** The calls refused since the last take, which it clears. */
export function takeWalletConnectGuardHits(): WalletConnectGuardHit[] {
  return hits().splice(0);
}

/**
 * The real `EthereumProvider.init`, for the one test that checks the installed provider passes its storage prefix on to
 * a stubbed `UniversalProvider.init`. Call it only while `UniversalProvider.init` is stubbed.
 */
export function realEthereumProviderInit(): typeof EthereumProvider.init {
  const current = EthereumProvider.init as unknown as Partial<Guarded>;
  if (!isWalletConnectGuard(current)) throw new Error("The WalletConnect guard is not installed, or EthereumProvider.init is stubbed.");
  return current[REAL] as typeof EthereumProvider.init;
}
