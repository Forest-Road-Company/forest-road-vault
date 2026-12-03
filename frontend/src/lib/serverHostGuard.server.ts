/**
 * Typed server-only wrapper re-exporting the canonical SSRF host guard (`serverHostGuard.mjs`)
 * so runtime routes, `next.config.ts`, and `tools/frontend-env-from-manifest.mjs` never drift (`CRV-FC-12`).
 */
import {isPrivateOrReservedHost as sharedIsPrivateOrReservedHost} from "./serverHostGuard.mjs";

export function isPrivateOrReservedHost(
  hostname: string,
  options?: {blockExample?: boolean; blockInvalid?: boolean},
): boolean {
  return sharedIsPrivateOrReservedHost(hostname, options);
}
