/* Pure validation helpers for the fetch-proxy Lambda.
 *
 * Everything in this file is network-free and unit-tested
 * (fetch-proxy.test.js). The handler in index.js does the actual DNS
 * resolution and HTTP request, but every allow/deny decision is made here
 * so the SSRF policy can be reviewed and tested in isolation.
 */
'use strict';

const net = require('net');

const MAX_URL_LENGTH = 2048;
const MAX_REDIRECTS = 3;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB
const HARD_MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // env override ceiling
const DEFAULT_TIMEOUT_MS = 8000;
const USER_AGENT =
  'Layerline-Fetch-Proxy/1.0 (data-ingestion demo; +https://aws.amazon.com/amplify/)';

class ValidationError extends Error {
  constructor(code, message, statusCode) {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
    this.statusCode = statusCode || 400;
  }
}

/* ---------- URL syntax / scheme policy ---------- */

// Only http/https, only the default port, no embedded credentials, no
// obviously-internal hostnames. IP-literal hosts are additionally checked
// against the blocked ranges here; DNS names are checked after resolution
// in assertPublicAddresses().
function parseAndValidateUrl(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new ValidationError('INVALID_URL', 'url must be a non-empty string');
  }
  if (input.length > MAX_URL_LENGTH) {
    throw new ValidationError('INVALID_URL', 'url is too long');
  }
  let url;
  try {
    url = new URL(input.trim());
  } catch (e) {
    throw new ValidationError('INVALID_URL', 'url could not be parsed');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ValidationError(
      'BLOCKED_SCHEME',
      'only http:// and https:// URLs are allowed (got ' + url.protocol + ')'
    );
  }
  if (url.username || url.password) {
    throw new ValidationError('INVALID_URL', 'URLs with embedded credentials are not allowed');
  }
  // Default ports only: blocks probing internal services on odd ports.
  const defaultPort = url.protocol === 'https:' ? '443' : '80';
  if (url.port && url.port !== defaultPort) {
    throw new ValidationError(
      'BLOCKED_PORT',
      'only the default port (' + defaultPort + ') is allowed'
    );
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) {
    throw new ValidationError('INVALID_URL', 'url has no hostname');
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
  ) {
    throw new ValidationError('BLOCKED_ADDRESS', 'internal hostnames are not allowed', 403);
  }
  // IP literal: Node's URL parser normalizes exotic IPv4 forms
  // (0x7f.0.0.1, 2130706433, 0177.0.0.1) to dotted quad, so a range check
  // on the normalized hostname covers those encodings too.
  const bareHost = host.replace(/^\[(.*)\]$/, '$1');
  if (net.isIP(bareHost) && isBlockedIp(bareHost)) {
    throw new ValidationError(
      'BLOCKED_ADDRESS',
      'IP address ' + bareHost + ' is in a blocked (non-public) range',
      403
    );
  }
  return url;
}

/* ---------- IP range policy ---------- */

function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

// [network, prefixLength] ranges that must never be fetched server-side:
// loopback, RFC1918, link-local (incl. cloud metadata 169.254.169.254),
// CGNAT, documentation/benchmark ranges, multicast and reserved space.
const BLOCKED_IPV4 = [
  ['0.0.0.0', 8], // "this network" / unspecified
  ['10.0.0.0', 8], // RFC1918
  ['100.64.0.0', 10], // CGNAT shared address space
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, incl. 169.254.169.254 metadata
  ['172.16.0.0', 12], // RFC1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay (deprecated)
  ['192.168.0.0', 16], // RFC1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4] // reserved, incl. 255.255.255.255
].map(([network, prefix]) => ({ base: ipv4ToInt(network), prefix }));

function isBlockedIpv4(ip) {
  const value = ipv4ToInt(ip);
  if (value === null) return true; // unparseable => fail closed
  return BLOCKED_IPV4.some(({ base, prefix }) => {
    const shift = 32 - prefix;
    return value >>> shift === base >>> shift;
  });
}

// Expand an IPv6 address to 8 hextets, or null if unparseable.
function expandIpv6(ip) {
  let s = ip.toLowerCase();
  // Embedded IPv4 tail, e.g. ::ffff:127.0.0.1
  const v4Tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Tail) {
    const v4 = ipv4ToInt(v4Tail[1]);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    s = s.slice(0, s.length - v4Tail[1].length) + hi + ':' + lo;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups;
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = left.concat(new Array(missing).fill('0'), right);
  } else {
    groups = left;
  }
  if (groups.length !== 8) return null;
  const out = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return out.some(Number.isNaN) ? null : out;
}

function isBlockedIpv6(ip) {
  const g = expandIpv6(ip);
  if (!g) return true; // fail closed
  const isAllZero = g.every((x) => x === 0);
  if (isAllZero) return true; // :: unspecified
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1 loopback
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d: judge by the v4 part.
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    const v4 = [g[6] >>> 8, g[6] & 0xff, g[7] >>> 8, g[7] & 0xff].join('.');
    return isBlockedIpv4(v4);
  }
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if (g[0] === 0x2001 && g[1] === 0x0000) return true; // 2001::/32 Teredo (embeds v4)
  if (g[0] === 0x2001 && g[1] === 0x0002) return true; // 2001:2::/48 benchmarking
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0010) return true; // 2001:10::/28 ORCHID
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0020) return true; // 2001:20::/28 ORCHIDv2
  if (g[0] === 0x5f00) return true; // 5f00::/16 SRv6 SIDs
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 documentation
  if (g[0] === 0x0064 && g[1] === 0xff9b) return true; // 64:ff9b::/96 NAT64 (embeds v4)
  if (g[0] === 0x2002) {
    // 6to4 2002::/16 embeds an IPv4 address in the next 32 bits.
    const v4 = [g[1] >>> 8, g[1] & 0xff, g[2] >>> 8, g[2] & 0xff].join('.');
    if (isBlockedIpv4(v4)) return true;
  }
  return false;
}

function isBlockedIp(ip) {
  const version = net.isIP(String(ip));
  if (version === 4) return isBlockedIpv4(ip);
  if (version === 6) return isBlockedIpv6(ip);
  return true; // not an IP at all => fail closed
}

// Every address a hostname resolves to must be public. A mixed answer
// (one public + one private) is a classic rebinding/round-robin trick,
// so any blocked address rejects the whole fetch.
function assertPublicAddresses(addresses, hostname) {
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new ValidationError(
      'DNS_FAILED',
      'could not resolve hostname ' + (hostname || ''),
      502
    );
  }
  for (const entry of addresses) {
    const address = typeof entry === 'string' ? entry : entry && entry.address;
    if (!address || isBlockedIp(address)) {
      throw new ValidationError(
        'BLOCKED_ADDRESS',
        'hostname ' + (hostname || '') + ' resolves to a non-public address',
        403
      );
    }
  }
  return addresses.map((entry) =>
    typeof entry === 'string'
      ? { address: entry, family: net.isIP(entry) }
      : { address: entry.address, family: entry.family || net.isIP(entry.address) }
  );
}

/* ---------- Redirect policy ---------- */

// Resolve a Location header against the current URL and re-run the full
// URL policy. DNS for the new host is re-validated by the handler loop.
function validateRedirect(currentUrl, location, redirectCount) {
  if (redirectCount >= MAX_REDIRECTS) {
    throw new ValidationError(
      'TOO_MANY_REDIRECTS',
      'more than ' + MAX_REDIRECTS + ' redirects',
      502
    );
  }
  if (!location) {
    throw new ValidationError('UPSTREAM_ERROR', 'redirect without a Location header', 502);
  }
  let next;
  try {
    next = new URL(location, currentUrl);
  } catch (e) {
    throw new ValidationError('UPSTREAM_ERROR', 'redirect Location could not be parsed', 502);
  }
  return parseAndValidateUrl(next.toString());
}

/* ---------- Response policy ---------- */

// Ingestion only needs text payloads. Anything else is refused rather
// than proxied as garbled UTF-8. Missing Content-Type is allowed (some
// CSV endpoints omit it) and left for the front end to sniff.
function isAllowedContentType(contentType) {
  if (!contentType) return true;
  const type = String(contentType).split(';')[0].trim().toLowerCase();
  if (type.startsWith('text/')) return true;
  if (type.endsWith('+json') || type.endsWith('+xml')) return true;
  return [
    'application/json',
    'application/csv',
    'application/xml',
    'application/xhtml+xml',
    'application/octet-stream' // some CSV downloads are served this way
  ].includes(type);
}

// Cap a fully-buffered body. The handler also stops streaming at the cap;
// this helper is the pure, testable statement of the rule.
function truncateToBytes(buffer, maxBytes) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), 'utf8');
  if (buf.length <= maxBytes) {
    return { body: buf.toString('utf8'), truncated: false, byteLength: buf.length };
  }
  return {
    body: buf.subarray(0, maxBytes).toString('utf8'),
    truncated: true,
    byteLength: maxBytes
  };
}

function resolveMaxResponseBytes(envValue) {
  const parsed = Number(envValue);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_RESPONSE_BYTES;
  return Math.min(Math.floor(parsed), HARD_MAX_RESPONSE_BYTES);
}

module.exports = {
  MAX_URL_LENGTH,
  MAX_REDIRECTS,
  DEFAULT_MAX_RESPONSE_BYTES,
  HARD_MAX_RESPONSE_BYTES,
  DEFAULT_TIMEOUT_MS,
  USER_AGENT,
  ValidationError,
  parseAndValidateUrl,
  isBlockedIp,
  assertPublicAddresses,
  validateRedirect,
  isAllowedContentType,
  truncateToBytes,
  resolveMaxResponseBytes
};
