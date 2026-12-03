/**
 * Single canonical server-side SSRF host validator shared across runtime API routes
 * (`serverHostGuard.server.ts`), Next.js build gates (`next.config.ts`), and release
 * manifest verification (`tools/frontend-env-from-manifest.mjs`) (`CRV-WEB-27`, `CRV-FC-12`).
 *
 * Rejects empty hosts, loopback, `.localhost`, `localhost.localdomain`, `.local`, `.internal`,
 * `metadata.goog`, `.arpa`, `.lan`/`.home`/`.corp`/`.intranet`, non-canonical octal/hex/short IPv4
 * literals, private/CGNAT/link-local/benchmarking/multicast/reserved IPv4 literals, and all
 * non-public-global IPv6 literals (including loopback `::1`, IPv4-mapped `::ffff:*`, ULA `fc00::/7`,
 * link-local `fe80::/10`, documentation `2001:db8::/32`, Teredo `2001::/32`, and 6to4 `2002::/16`).
 *
 * @param {string} hostname
 * @param {{blockExample?: boolean; blockInvalid?: boolean}} [options]
 * @returns {boolean}
 */
export function isPrivateOrReservedHost(hostname, options = {}) {
  const host = String(hostname ?? "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    host === "" ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "localhost.localdomain" ||
    host.endsWith(".localhost.localdomain") ||
    host === "metadata.goog" ||
    host.endsWith(".metadata.goog") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".arpa") ||
    host.endsWith(".lan") ||
    host.endsWith(".home") ||
    host.endsWith(".corp") ||
    host.endsWith(".intranet") ||
    host === "0.0.0.0" ||
    (options.blockExample && (host === "example.com" || host.endsWith(".example.com") || host.endsWith(".example"))) ||
    (options.blockInvalid && host.endsWith(".invalid"))
  ) {
    return true;
  }
  if (host.includes(":")) {
    // Allowlist strictly public global unicast IPv6 (2000::/3), excluding doc (2001:db8::/32, 3fff::/20), Teredo, 6to4, benchmarking, ORCHID.
    if (!/^[23][0-9a-f]{3}:/.test(host)) return true;
    if (/^2001:(0?db8|0{0,4}|0{0,3}2|0{0,2}[12][0-9a-f])(:|$)/.test(host) || /^2002:/.test(host)) return true;
    // RFC 9637 documentation prefix 3fff::/20 (3fff:0000:: through 3fff:0fff:ffff:...)
    if (/^3fff:(?:$|:|0?[0-9a-f]{1,3}(?::|$))/.test(host)) return true;
    return false;
  }
  // Public internet DNS hostnames and IPv4 literals always contain a dot; single-label names target internal DNS search domains.
  if (!host.includes(".")) return true;
  const labels = host.split(".");
  // Reject non-canonical IPv4 encodings (octal leading zeros like 0177.0.0.1, hex 0x7f.0.0.1, or short 2/3-part numeric forms like 127.1).
  if (labels.every((label) => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/.test(label))) {
    if (labels.length !== 4 || labels.some((label) => !/^(?:0|[1-9]\d{0,2})$/.test(label))) {
      return true;
    }
    const parts = labels.map(Number);
    const [a, b, c] = parts;
    if (parts.some((n) => n > 255)) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 192 && b === 88 && c === 99) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a >= 224) return true;
  }
  return false;
}
