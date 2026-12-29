/* Layerline fetch-proxy Lambda.
 *
 * Why this exists: the ingestion panel needs HTML/CSV/JSON from a
 * user-entered URL, but browsers block most cross-origin reads (CORS).
 * This Lambda fetches server-side, where CORS does not apply.
 *
 * API (API Gateway HTTP API or Lambda Function URL):
 *   POST { "url": "https://example.com/data.csv" }
 *   -> 200 { status, finalUrl, contentType, body, truncated }
 *   -> 4xx/5xx { error, code }   (validation / SSRF block / upstream)
 * The upstream HTTP status is reported in `status` instead of failing the
 * request, so the front end can show "HTTP 404 from target" itself.
 *
 * SSRF defenses (policy in validate.js, enforcement here):
 *   - http/https only, default port only, no embedded credentials
 *   - hostname resolved first; EVERY resolved address must be public
 *     (loopback / RFC1918 / link-local incl. 169.254.169.254 metadata /
 *     CGNAT / multicast / reserved are blocked, IPv4 and IPv6)
 *   - the TCP connection is pinned to the validated addresses via a custom
 *     DNS lookup, so a rebinding answer between check and connect cannot
 *     swap in a private address (TLS SNI/cert checks still use the hostname)
 *   - redirects (max 3) are followed manually and each hop is re-validated
 *     and re-resolved from scratch
 *   - response capped at 2 MiB (truncated flag), 8s overall timeout,
 *     text-ish Content-Types only, explicit User-Agent
 *
 * Environment:
 *   ALLOWED_ORIGIN     CORS origin for the Amplify site (default
 *                      https://layerline.amplify.app — note CORS is
 *                      not authentication, see backend/README.md)
 *   FETCH_MAX_BYTES    response cap override (clamped to 5 MiB)
 *
 * No dependencies: Node.js standard library only (Lambda nodejs20.x+).
 */
'use strict';

const http = require('http');
const https = require('https');
const dns = require('dns').promises;
const net = require('net');

const {
  DEFAULT_TIMEOUT_MS,
  USER_AGENT,
  ValidationError,
  parseAndValidateUrl,
  assertPublicAddresses,
  validateRedirect,
  isAllowedContentType,
  truncateToBytes,
  resolveMaxResponseBytes
} = require('./validate');

const MAX_REQUEST_BYTES = 16 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': process.env.ALLOWED_ORIGIN || 'https://layerline.amplify.app',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  };
}

function jsonResponse(statusCode, payload) {
  return { statusCode, headers: corsHeaders(), body: JSON.stringify(payload) };
}

function requestMethod(event) {
  return (
    (event.requestContext && event.requestContext.http && event.requestContext.http.method) ||
    event.httpMethod ||
    (event.body || event.url ? 'POST' : 'GET')
  ).toUpperCase();
}

function parseRequestBody(event) {
  if (event && typeof event.url === 'string' && !event.body) return event; // direct invoke
  let raw = event.body || '';
  if (event.isBase64Encoded) raw = Buffer.from(raw, 'base64').toString('utf8');
  if (Buffer.byteLength(raw, 'utf8') > MAX_REQUEST_BYTES) {
    throw new ValidationError('PAYLOAD_TOO_LARGE', 'request body too large', 413);
  }
  try {
    return JSON.parse(raw || '{}');
  } catch (e) {
    throw new ValidationError('INVALID_JSON', 'request body must be JSON: {"url": "..."}');
  }
}

// Resolve + validate, returning the pinned address list for the connect.
async function resolvePublicAddresses(url, deadline) {
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (net.isIP(host)) {
    return assertPublicAddresses([{ address: host, family: net.isIP(host) }], host);
  }
  // DNS counts against the same overall deadline as the HTTP fetch;
  // a hanging resolver must not hold the Lambda past its budget.
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new ValidationError('TIMEOUT', 'fetch timed out', 504);
  let timer = null;
  let addresses;
  try {
    addresses = await Promise.race([
      dns.lookup(host, { all: true, verbatim: true }),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new ValidationError('TIMEOUT', 'DNS lookup timed out', 504)),
          remaining
        );
        if (timer.unref) timer.unref();
      })
    ]);
  } catch (e) {
    if (e instanceof ValidationError) throw e;
    throw new ValidationError('DNS_FAILED', 'could not resolve hostname ' + host, 502);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return assertPublicAddresses(addresses, host);
}

// One HTTP(S) GET to an already-validated URL. The custom `lookup` returns
// only the pre-validated addresses, closing the DNS-rebinding TOCTOU gap.
function fetchOnce(url, addresses, deadline, maxBytes) {
  return new Promise((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      reject(new ValidationError('TIMEOUT', 'fetch timed out', 504));
      return;
    }
    const transport = url.protocol === 'https:' ? https : http;
    const options = {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html, text/csv, application/json, text/plain, */*;q=0.8',
        // Identity encoding: the byte cap then applies to the decoded body
        // too (no gzip-bomb expansion after the cap).
        'Accept-Encoding': 'identity',
        Connection: 'close'
      },
      lookup: (hostname, lookupOptions, callback) => {
        if (lookupOptions && lookupOptions.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      }
    };
    if (url.protocol === 'https:' && !net.isIP(url.hostname)) {
      options.servername = url.hostname; // SNI + cert validation vs hostname
    }
    const req = transport.request(url, options, (res) => {
      if (REDIRECT_STATUSES.has(res.statusCode)) {
        // Redirect bodies are never used; don't download them.
        res.destroy();
        resolve({ status: res.statusCode, headers: res.headers,
                  buffer: Buffer.alloc(0), truncated: false });
        return;
      }
      const chunks = [];
      let received = 0;
      let truncated = false;
      res.on('data', (chunk) => {
        if (truncated) return;
        received += chunk.length;
        if (received > maxBytes) {
          chunks.push(chunk.subarray(0, chunk.length - (received - maxBytes)));
          truncated = true;
          res.destroy(); // stop downloading; we already have the cap
          resolve({
            status: res.statusCode,
            headers: res.headers,
            buffer: Buffer.concat(chunks),
            truncated: true
          });
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          buffer: Buffer.concat(chunks),
          truncated
        });
      });
      res.on('error', (err) => {
        if (!truncated) {
          reject(new ValidationError('UPSTREAM_ERROR', 'upstream read failed: ' + err.message, 502));
        }
      });
    });
    req.setTimeout(remaining, () => {
      req.destroy(new ValidationError('TIMEOUT', 'fetch timed out after ' + DEFAULT_TIMEOUT_MS + 'ms', 504));
    });
    req.on('error', (err) => {
      if (err instanceof ValidationError) reject(err);
      else reject(new ValidationError('UPSTREAM_ERROR', 'upstream request failed: ' + err.message, 502));
    });
    req.end();
  });
}

async function fetchWithRedirects(initialUrl, maxBytes) {
  const deadline = Date.now() + DEFAULT_TIMEOUT_MS;
  let url = initialUrl;
  for (let redirectCount = 0; ; redirectCount++) {
    const addresses = await resolvePublicAddresses(url, deadline);
    const result = await fetchOnce(url, addresses, deadline, maxBytes);
    if (REDIRECT_STATUSES.has(result.status)) {
      // Full re-validation (scheme/port/host) here, DNS re-check next loop.
      url = validateRedirect(url, result.headers.location, redirectCount);
      continue;
    }
    const contentType = result.headers['content-type'] || '';
    if (!isAllowedContentType(contentType)) {
      throw new ValidationError(
        'UNSUPPORTED_CONTENT_TYPE',
        'refusing non-text Content-Type: ' + contentType,
        415
      );
    }
    const capped = truncateToBytes(result.buffer, maxBytes);
    return {
      status: result.status,
      finalUrl: url.toString(),
      contentType,
      body: capped.body,
      truncated: result.truncated || capped.truncated
    };
  }
}

exports.handler = async (event) => {
  const method = requestMethod(event || {});
  if (method === 'OPTIONS') return { statusCode: 204, headers: corsHeaders(), body: '' };
  if (method !== 'POST') {
    return jsonResponse(405, { error: 'method not allowed; use POST', code: 'METHOD_NOT_ALLOWED' });
  }
  try {
    const payload = parseRequestBody(event || {});
    const url = parseAndValidateUrl(payload && payload.url);
    const maxBytes = resolveMaxResponseBytes(process.env.FETCH_MAX_BYTES);
    // Log hostname only: full URLs may carry tokens in the query string.
    console.log('fetch-proxy: fetching host=' + url.hostname);
    const result = await fetchWithRedirects(url, maxBytes);
    return jsonResponse(200, result);
  } catch (err) {
    if (err instanceof ValidationError) {
      return jsonResponse(err.statusCode, { error: err.message, code: err.code });
    }
    console.error('fetch-proxy: unexpected error', err);
    return jsonResponse(500, { error: 'internal error', code: 'INTERNAL' });
  }
};
