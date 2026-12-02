/**
 * Shared server-side SSRF host validator used across Ethereum, Base, BNB Chain, and Solana
 * upstream RPC/API URL loaders.
 *
 * Rejects empty hosts, loopback, `.localhost`, `.local`, `.internal`, cloud metadata hosts,
 * private/CGNAT/link-local/benchmarking/multicast/reserved IPv4 literals, and all non-public-global
 * IPv6 literals (including loopback `::1`, IPv4-mapped `::ffff:*`, ULA `fc00::/7`, link-local
 * `fe80::/10`, documentation `2001:db8::/32`, Teredo `2001::/32`, and 6to4 `2002::/16`).
 */
export function isPrivateOrReservedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    host === "" ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "0.0.0.0"
  ) {
    return true;
  }
  if (host.includes(":")) {
    // Allowlist strictly public global unicast IPv6 (2000::/3), excluding doc (2001:db8::/32, 3fff::/20), Teredo, 6to4, benchmarking, ORCHID.
    if (!/^[23][0-9a-f]{3}:/.test(host)) return true;
    if (/^2001:(0?db8|0{0,4}|0{0,3}2|0{0,2}[12][0-9a-f])(:|$)/.test(host) || /^2002:/.test(host) || /^3fff:/.test(host)) return true;
    return false;
  }
  // Public internet DNS hostnames and IPv4 literals always contain a dot; single-label names target internal DNS search domains.
  if (!host.includes(".")) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split(".").map(Number);
    const [a, b, c] = parts;
    if (parts.some((n) => n > 255)) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b! >= 64 && b! <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b! >= 16 && b! <= 31) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 192 && b === 88 && c === 99) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a! >= 224) return true;
  }
  return false;
}
