import {base, bsc} from "viem/chains";
import {custom, http, type Chain, type Transport} from "viem";
import type {CreateConnectorFn} from "wagmi";

/** The same-origin BNB Chain read route a WalletConnect session uses (owner decision W-D6 (a)). */
export const BSC_WALLET_RPC_PATH = "/api/bsc/rpc";
/** The same-origin Base read route a WalletConnect session uses (WEB-A01, zero CSP violation). */
export const BASE_WALLET_RPC_PATH = "/api/base/rpc";

function sameOriginWalletReadTransport(path: string, label: string, key: string, origin: string | null): Transport {
  if (origin === null) {
    return custom({async request({method}: {method: string}) {throw new Error(`The ${label} wallet read route is browser-only (method ${method}).`);}},
      {key, name: `${label} wallet read route (server render refusal)`, retryCount: 0});
  }
  const baseUrl = new URL(origin);
  if (baseUrl.protocol !== "https:" && baseUrl.protocol !== "http:") throw new Error(`The ${label} wallet read route needs an http(s) page origin, not ${baseUrl.protocol}`);
  return http(new URL(path, baseUrl.origin).toString(), {retryCount: 0});
}

/**
 * The BNB Chain read transport handed to a WalletConnect session (Corrovera BP-W3-01). Always an explicit absolute URL
 * on this site, resolved from the page origin as the Ethereum proxy's is (`appRpc.ts`), so wagmi never falls back to
 * viem's default endpoint for chain 56 and the universal provider (which refuses anything but an http(s) URL) accepts
 * it. On the server there is no origin, so it refuses every request with a fixed error instead of guessing a host.
 * For a WalletConnect session the alignment probe's wallet side then reaches this site's own provider: the check
 * compares the site with itself and proves nothing about the wallet's node (AE-W-13).
 */
export function bscWalletReadTransport(origin: string | null = typeof window === "undefined" ? null : window.location.origin): Transport {
  return sameOriginWalletReadTransport(BSC_WALLET_RPC_PATH, "BNB Chain", "bsc-wallet-rpc-server-refusal", origin);
}

/** Same-origin Base read transport for WalletConnect sessions (`/api/base/rpc`), avoiding blocked public Base RPC endpoints under strict CSP. */
export function baseWalletReadTransport(origin: string | null = typeof window === "undefined" ? null : window.location.origin): Transport {
  return sameOriginWalletReadTransport(BASE_WALLET_RPC_PATH, "Base", "base-wallet-rpc-server-refusal", origin);
}

/**
 * Extend WalletConnect's requested session networks while leaving protocol Wagmi clients single-chain. With BNB Chain
 * added, the session also needs that chain's read transport: wagmi builds the provider's `rpcMap` from
 * `config.transports`, and a chain without one throws before WalletConnect can start. `readTransport` is called only
 * when `enabled`, so the default build constructs nothing new (AE-W-27).
 */
export function withBscWalletSession(factory: CreateConnectorFn, enabled: boolean, chain: Chain = bsc, readTransport: () => Transport = bscWalletReadTransport): CreateConnectorFn {
  if (!enabled) return factory;
  return config => factory({...config, chains: config.chains.some(c => c.id === chain.id) ? config.chains : [...config.chains, chain],
    transports: {...config.transports, [chain.id]: readTransport()}});
}

/** Same-origin Base namespace attachment for WalletConnect sessions; active only when a Base build switch is ON. */
export function withBaseWalletSession(factory: CreateConnectorFn, enabled: boolean, chain: Chain = base, readTransport: () => Transport = baseWalletReadTransport): CreateConnectorFn {
  return withBscWalletSession(factory, enabled, chain, readTransport);
}
