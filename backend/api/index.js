/* Layerline storage API Lambda.
 *
 * One codebase, two deployments with different IAM roles — that split
 * is the access-control story for the raw layer:
 *
 *   LAYERLINE_MODE=ingest  POST /ingest, POST /pseudonymize,
 *                          POST /runs/{id}/reprocess
 *                          Role may: write/read the RAW bucket (originals
 *                          + parsed snapshots), write the mart bucket,
 *                          read/write crosswalk + runs tables, read the
 *                          salt secret.
 *   LAYERLINE_MODE=serve   GET /runs, GET /runs/{id}
 *                          Role may: read the MART bucket and runs
 *                          table only. No raw bucket access, no
 *                          crosswalk, no salt secret — the serving
 *                          path cannot return originals because it
 *                          cannot read them. Routes outside the mode
 *                          answer 403.
 *   LAYERLINE_MODE=all     local/dev only (default when unset).
 *
 * Raw preservation rule: POST /ingest stores the received original
 * bytes exactly as sent (rawText as UTF-8, or rawBase64 decoded) in
 * the raw bucket before any parsing result is persisted. No
 * normalization, re-encoding, or reformatting touches that object;
 * filename/content-type/source URL/received-at/SHA-256 are metadata.
 * Parsing and the boundary transform derive conformed rows +
 * aggregates into the mart bucket; run metadata (no plaintext) goes
 * to the runs table. POST /runs/{id}/reprocess re-derives a new run
 * from the stored original (hash-verified), so policy changes never
 * need the uploader to resend data.
 *
 * Environment:
 *   LAYERLINE_MODE            ingest | serve | all (default all)
 *   ALLOWED_ORIGIN            CORS origin (default
 *                             https://layerline.amplify.app). Override
 *                             for preview/local origins; never "*" in
 *                             production.
 *   LAYERLINE_RAW_BUCKET      S3 bucket for originals (plaintext)
 *   LAYERLINE_MART_BUCKET     S3 bucket for conformed + aggregates
 *   CROSSWALK_TABLE           DynamoDB crosswalk table
 *   RUNS_TABLE                DynamoDB runs table (+ by_created GSI)
 *   LAYERLINE_SALT_SECRET_ARN Secrets Manager master secret (preferred)
 *   LAYERLINE_MASTER_SECRET   env master secret (dev/hackathon)
 *   LAYERLINE_ALLOW_DEMO_SALT "1" allows the deterministic demo salt
 *                             when no secret is configured (never for
 *                             real data; flagged in response meta)
 *   MAX_ROWS                  per-request row cap (default 5000)
 *   RATE_LIMIT_WRITE_MAX      write requests per IP per window (10)
 *   RATE_LIMIT_READ_MAX       read requests per IP per window (60)
 *   RATE_LIMIT_WINDOW_MS      rate-limit window in ms (60000)
 *   MAX_CONCURRENT_WRITES     in-flight writes per container (2)
 *
 * Abuse guard: the Function URLs are public demo endpoints (no auth),
 * so the handler applies a per-IP fixed-window rate limit and an
 * in-flight write cap before doing any work, answering 429 with
 * Retry-After. This is a demo-grade brake, not authentication:
 * production must put real auth + throttling (API Gateway / WAF)
 * in front. Never submit real personal data to the public demo.
 *
 * Unconfigured stores fall back to in-memory (local/tests); response
 * meta.storage lists what is actually AWS-backed.
 */
'use strict';

const crypto = require('crypto');
const engine = require('../../engine.js');
const boundary = require('../shared/boundary');
const { storesFromEnv } = require('../shared/stores');

const MAX_REQUEST_BYTES = 6 * 1024 * 1024; // rawBase64 inflates ~4/3
const MAX_RAW_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_ROWS = 5000;
const TREATMENTS = ['delete', 'generalize', 'normalize', 'keep', 'review', 'tokenize'];

/* Per-IP fixed-window rate limiter (in-memory, per container).
 * Deliberately simple: it caps casual abuse of the public demo
 * endpoints and bounds cost; it is not a substitute for
 * authentication or edge throttling in production. */
function createRateLimiter(opts) {
  opts = opts || {};
  const windowMs = opts.windowMs > 0 ? opts.windowMs : 60000;
  const now = opts.now || Date.now;
  const buckets = new Map(); // key -> {windowStart, count}
  return function check(key, max) {
    if (!(max > 0)) return { allowed: true, retryAfterSec: 0 };
    const t = now();
    let b = buckets.get(key);
    if (!b || t - b.windowStart >= windowMs) {
      b = { windowStart: t, count: 0 };
      buckets.set(key, b);
      // Opportunistic prune so the map cannot grow unbounded.
      if (buckets.size > 10000) {
        for (const [k, v] of buckets) {
          if (t - v.windowStart >= windowMs) buckets.delete(k);
        }
      }
    }
    b.count++;
    if (b.count > max) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1,
          Math.ceil((b.windowStart + windowMs - t) / 1000))
      };
    }
    return { allowed: true, retryAfterSec: 0 };
  };
}

function clientIp(event) {
  const rc = (event && event.requestContext) || {};
  if (rc.http && rc.http.sourceIp) return rc.http.sourceIp;
  if (rc.identity && rc.identity.sourceIp) return rc.identity.sourceIp;
  const headers = (event && event.headers) || {};
  const xff = headers['x-forwarded-for'] || headers['X-Forwarded-For'];
  if (xff) return String(xff).split(',')[0].trim();
  return 'unknown';
}

function corsHeaders(env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || 'https://layerline.amplify.app',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  };
}

function createHandler(deps) {
  deps = deps || {};
  const env = deps.env || process.env;
  const mode = deps.mode || env.LAYERLINE_MODE || 'all';
  let stores = deps.stores || null;
  const getStores = () => {
    if (!stores) stores = storesFromEnv(env, boundary.RETURN_WINDOW_DAYS);
    return stores;
  };
  const loadSecret = deps.loadSecret || (() => boundary.loadMasterSecret({
    env,
    allowDemo: env.LAYERLINE_ALLOW_DEMO_SALT === '1'
  }));

  const respond = (statusCode, payload, extraHeaders) => ({
    statusCode,
    headers: Object.assign(corsHeaders(env), extraHeaders || {}),
    body: JSON.stringify(payload)
  });
  const fail = (statusCode, code, message) =>
    respond(statusCode, { error: message, code });

  const rateLimit = deps.rateLimiter || createRateLimiter({
    windowMs: Number(env.RATE_LIMIT_WINDOW_MS) > 0
      ? Number(env.RATE_LIMIT_WINDOW_MS) : 60000,
    now: deps.now
  });
  const writeMax = Number(env.RATE_LIMIT_WRITE_MAX) > 0
    ? Number(env.RATE_LIMIT_WRITE_MAX) : 10;
  const readMax = Number(env.RATE_LIMIT_READ_MAX) > 0
    ? Number(env.RATE_LIMIT_READ_MAX) : 60;
  const maxConcurrentWrites = Number(env.MAX_CONCURRENT_WRITES) > 0
    ? Number(env.MAX_CONCURRENT_WRITES) : 2;
  let inFlightWrites = 0;

  function meta(st, saltSource) {
    return {
      mode,
      storage: {
        crosswalk: st.crosswalk.kind,
        rawObjects: st.rawObjects.kind,
        martObjects: st.martObjects.kind,
        runs: st.runs.kind,
        awsBacked: st.configured || []
      },
      saltSource: saltSource || undefined,
      corsWildcard: env.ALLOWED_ORIGIN === '*' || undefined
    };
  }

  /* ---------- validation helpers ---------- */

  function parseBody(event) {
    let raw = (event && event.body) || '';
    if (event && event.isBase64Encoded) {
      raw = Buffer.from(raw, 'base64').toString('utf8');
    }
    if (Buffer.byteLength(raw, 'utf8') > MAX_REQUEST_BYTES) {
      const err = new Error('request body too large');
      err.statusCode = 413; err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch (e) {
      const err = new Error('request body must be JSON');
      err.statusCode = 400; err.code = 'INVALID_JSON';
      throw err;
    }
  }

  function validatePolicies(columnPolicies) {
    if (columnPolicies === undefined) return undefined;
    if (!columnPolicies || typeof columnPolicies !== 'object' ||
        Array.isArray(columnPolicies)) {
      throw badRequest('columnPolicies must be an object', 'INVALID_POLICIES');
    }
    const out = {};
    for (const [col, policy] of Object.entries(columnPolicies)) {
      if (!policy || typeof policy !== 'object' ||
          !TREATMENTS.includes(policy.treatment)) {
        throw badRequest(
          'columnPolicies.' + col + '.treatment must be one of ' +
          TREATMENTS.join('/'), 'INVALID_POLICIES');
      }
      if (policy.target !== undefined &&
          !/^[A-Za-z0-9_]{1,64}$/.test(policy.target)) {
        throw badRequest('columnPolicies.' + col + '.target is invalid',
          'INVALID_POLICIES');
      }
      // Only treatment/target cross the API; transform functions and
      // any other keys are dropped, never executed.
      out[col] = { treatment: policy.treatment, target: policy.target };
    }
    return out;
  }

  function badRequest(message, code) {
    const err = new Error(message);
    err.statusCode = 400; err.code = code;
    return err;
  }

  function validateTable(headers, rows) {
    const maxRows = Number(env.MAX_ROWS) > 0
      ? Number(env.MAX_ROWS) : DEFAULT_MAX_ROWS;
    if (!Array.isArray(headers) || !headers.length || headers.length > 100 ||
        headers.some((h) => typeof h !== 'string' || !h || h.length > 200)) {
      throw badRequest('headers must be 1-100 non-empty strings', 'INVALID_HEADERS');
    }
    if (new Set(headers).size !== headers.length) {
      throw badRequest('headers must be unique', 'INVALID_HEADERS');
    }
    if (!Array.isArray(rows)) throw badRequest('rows must be an array', 'INVALID_ROWS');
    if (rows.length > maxRows) {
      const err = new Error('rows exceeds MAX_ROWS (' + maxRows + ')');
      err.statusCode = 413; err.code = 'TOO_MANY_ROWS';
      throw err;
    }
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw badRequest('each row must be an object', 'INVALID_ROWS');
      }
    }
  }

  // Derive headers/rows from the original bytes when the client did
  // not supply a parse (CSV/TSV/JSON). HTML tables are extracted in
  // the browser (DOMParser) and arrive as headers/rows alongside the
  // untouched HTML original.
  function parseRaw(rawBytes, contentType) {
    const text = rawBytes.toString('utf8');
    const trimmed = text.trim();
    if (!trimmed) throw badRequest('raw payload is empty', 'EMPTY_RAW');
    if (trimmed[0] === '{' || trimmed[0] === '[') {
      const json = engine.parseJSONTables(trimmed);
      if (!json.headers.length) {
        throw badRequest('could not parse JSON table from raw payload',
          'UNPARSEABLE_RAW');
      }
      return json;
    }
    if (/html/i.test(contentType || '') || /^<!doctype|^<html/i.test(trimmed)) {
      throw badRequest(
        'HTML originals need client-extracted headers/rows alongside rawText',
        'UNPARSEABLE_RAW');
    }
    const delimited = engine.parseDelimited(trimmed);
    if (!delimited.headers.length) {
      throw badRequest('could not parse delimited table from raw payload',
        'UNPARSEABLE_RAW');
    }
    return delimited;
  }

  function rawBytesFrom(payload) {
    if (typeof payload.rawBase64 === 'string' && payload.rawBase64) {
      return Buffer.from(payload.rawBase64, 'base64');
    }
    if (typeof payload.rawText === 'string' && payload.rawText) {
      return Buffer.from(payload.rawText, 'utf8');
    }
    return null;
  }

  function shortMetaString(v, max) {
    return typeof v === 'string' && v ? v.slice(0, max || 300) : undefined;
  }

  /* ---------- ingest core (shared by /ingest and reprocess) ---------- */

  async function executeRun(input) {
    // input: {rawBytes|null, rawKey|null, rawMeta, headers, rows,
    //         subjectKeys, columnPolicies, dateColumn, source,
    //         parentRunId}
    const st = getStores();
    const { secret, source: saltSource } = await loadSecret();
    const runId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const day = createdAt.slice(0, 10).replace(/-/g, '/');

    let rawKey = input.rawKey || null;
    let rawHash = input.rawMeta.sha256;
    if (input.rawBytes) {
      rawHash = crypto.createHash('sha256').update(input.rawBytes).digest('hex');
      rawKey = 'raw/' + day + '/' + runId;
      // Original first, byte-for-byte, create-only. Metadata only in
      // object metadata + run record; the bytes are never rewritten.
      await st.rawObjects.putImmutable(
        rawKey, input.rawBytes,
        input.rawMeta.contentType || 'application/octet-stream',
        {
          sha256: rawHash,
          filename: input.rawMeta.filename || '',
          source: input.source || '',
          receivedAt: createdAt
        });
      // Parsed snapshot stays on the boundary side (raw bucket): it
      // still contains plaintext, so the serve role must not read it.
      // It exists so reprocess works for HTML originals too.
      await st.rawObjects.putImmutable(
        'parsed/' + runId + '.json',
        JSON.stringify({ headers: input.headers, rows: input.rows }),
        'application/json; charset=utf-8',
        { sha256: rawHash });
    }

    const result = await boundary.runGenericIngest(
      input.headers, input.rows,
      {
        subjectKeys: input.subjectKeys,
        columnPolicies: input.columnPolicies,
        dateColumn: input.dateColumn
      },
      secret, st.crosswalk);

    const aggregate = boundary.martAggregate(result,
      { runId, createdAt, source: input.source });
    const conformedKey = 'mart/' + runId + '/conformed.json';
    const aggregateKey = 'mart/' + runId + '/aggregate.json';
    await st.martObjects.putImmutable(conformedKey,
      JSON.stringify(result.conformed), 'application/json; charset=utf-8');
    await st.martObjects.putImmutable(aggregateKey,
      JSON.stringify(aggregate), 'application/json; charset=utf-8');

    const run = {
      runId,
      createdAt,
      source: input.source || 'api',
      parentRunId: input.parentRunId || undefined,
      filename: input.rawMeta.filename,
      contentType: input.rawMeta.contentType,
      sourceUrl: input.rawMeta.sourceUrl,
      rawBytes: input.rawMeta.bytes,
      rawSha256: rawHash,
      rawKey, // boundary-side reference; stripped from serve responses
      conformedKey,
      aggregateKey,
      headers: input.headers,
      subjectKeys: result.subjectKeys,
      stats: result.stats,
      saltSource
    };
    await st.runs.put(run);
    // Counts only in logs — never rows, values, hashes of subjects.
    console.log('ingest run=' + runId + ' raw=' + result.stats.rawTotal +
      ' conformed=' + result.stats.conformedTotal +
      ' rejects=' + result.stats.rejectTotal + ' saltSource=' + saltSource);
    return { run, result, aggregate, saltSource, st };
  }

  function publicRun(run) {
    // Serve-side view: no raw key, nothing that reaches originals.
    const out = Object.assign({}, run);
    delete out.rawKey;
    return out;
  }

  /* ---------- routes ---------- */

  async function postIngest(payload) {
    const rawBytes = rawBytesFrom(payload);
    if (!rawBytes) {
      throw badRequest(
        'rawText or rawBase64 is required: the original is stored ' +
        'byte-for-byte before anything is derived from it', 'MISSING_RAW');
    }
    if (rawBytes.length > MAX_RAW_BYTES) {
      const err = new Error('raw payload too large (max 4 MiB)');
      err.statusCode = 413; err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    const contentType = shortMetaString(payload.contentType, 200);
    let headers = payload.headers;
    let rows = payload.rows;
    if (!headers || !rows) {
      const parsed = parseRaw(rawBytes, contentType);
      headers = parsed.headers;
      rows = parsed.rows;
    }
    validateTable(headers, rows);
    let subjectKeys;
    if (payload.subjectKeys !== undefined) {
      try {
        subjectKeys = engine.normalizeSubjectKeys(payload.subjectKeys, true);
      } catch (e) {
        throw badRequest('invalid subjectKeys: ' + e.message,
          'INVALID_SUBJECT_KEYS');
      }
    }
    const columnPolicies = validatePolicies(payload.columnPolicies);
    const { run, result, saltSource, st } = await executeRun({
      rawBytes,
      rawMeta: {
        filename: shortMetaString(payload.filename, 300),
        contentType,
        sourceUrl: shortMetaString(payload.sourceUrl, 1000),
        bytes: rawBytes.length
      },
      headers, rows, subjectKeys, columnPolicies,
      dateColumn: shortMetaString(payload.dateColumn, 200),
      source: shortMetaString(payload.source, 200) || 'api'
    });
    return respond(201, {
      run: publicRun(run),
      rejects: result.rejects,
      conformedPreview: result.conformed.slice(0, 20),
      meta: meta(st, saltSource)
    });
  }

  async function postPseudonymize(payload) {
    const st = getStores();
    const rows = payload.rows;
    const date = payload.date || new Date().toISOString().slice(0, 10);
    const maxRows = Number(env.MAX_ROWS) > 0
      ? Number(env.MAX_ROWS) : DEFAULT_MAX_ROWS;
    if (!Array.isArray(rows)) throw badRequest('rows must be an array', 'INVALID_ROWS');
    if (rows.length > maxRows) {
      const err = new Error('rows exceeds MAX_ROWS (' + maxRows + ')');
      err.statusCode = 413; err.code = 'TOO_MANY_ROWS';
      throw err;
    }
    if (!boundary.isValidDateStr(date)) {
      throw badRequest('date must be YYYY-MM-DD', 'INVALID_DATE');
    }
    let subjectKeys;
    if (payload.subjectKeys !== undefined) {
      try {
        subjectKeys = engine.normalizeSubjectKeys(payload.subjectKeys);
      } catch (e) {
        throw badRequest('invalid subjectKeys: ' + e.message,
          'INVALID_SUBJECT_KEYS');
      }
    }
    const { secret, source: saltSource } = await loadSecret();
    const result = await boundary.processSampleRows(
      rows, date, secret, st.crosswalk, subjectKeys);
    return respond(200, {
      date,
      conformed: result.conformed,
      rejects: result.rejects,
      stats: result.stats,
      meta: Object.assign(meta(st, saltSource), {
        returnWindowDays: boundary.RETURN_WINDOW_DAYS
      })
    });
  }

  async function postReprocess(runId, payload) {
    const st = getStores();
    const parent = await st.runs.get(runId);
    if (!parent) return fail(404, 'RUN_NOT_FOUND', 'no such run: ' + runId);
    if (!parent.rawKey) {
      return fail(409, 'NO_RAW', 'run has no stored original to reprocess');
    }
    const rawBytes = await st.rawObjects.getBytes(parent.rawKey);
    if (!rawBytes) {
      return fail(409, 'RAW_MISSING', 'stored original is missing');
    }
    const hash = crypto.createHash('sha256').update(rawBytes).digest('hex');
    if (parent.rawSha256 && hash !== parent.rawSha256) {
      return fail(409, 'RAW_HASH_MISMATCH',
        'stored original does not match its recorded SHA-256; refusing');
    }
    // Re-derive the parse from the original bytes; fall back to the
    // boundary-side parsed snapshot (HTML originals).
    let headers, rows;
    try {
      const parsed = parseRaw(rawBytes, parent.contentType);
      headers = parsed.headers; rows = parsed.rows;
    } catch (e) {
      const snapshot = await st.rawObjects.getText('parsed/' + runId + '.json');
      if (!snapshot) throw e;
      const parsed = JSON.parse(snapshot);
      headers = parsed.headers; rows = parsed.rows;
    }
    validateTable(headers, rows);
    let subjectKeys = parent.subjectKeys;
    if (payload.subjectKeys !== undefined) {
      try {
        subjectKeys = engine.normalizeSubjectKeys(payload.subjectKeys, true);
      } catch (e) {
        throw badRequest('invalid subjectKeys: ' + e.message,
          'INVALID_SUBJECT_KEYS');
      }
    }
    const columnPolicies = validatePolicies(payload.columnPolicies);
    const { run, result, saltSource } = await executeRun({
      rawBytes: null, // original already stored; never rewritten
      rawKey: parent.rawKey,
      rawMeta: {
        filename: parent.filename,
        contentType: parent.contentType,
        sourceUrl: parent.sourceUrl,
        bytes: parent.rawBytes,
        sha256: parent.rawSha256
      },
      headers, rows, subjectKeys, columnPolicies,
      source: 'reprocess',
      parentRunId: runId
    });
    return respond(201, {
      run: publicRun(run),
      rejects: result.rejects,
      conformedPreview: result.conformed.slice(0, 20),
      meta: meta(st, saltSource)
    });
  }

  async function getRuns(query) {
    const st = getStores();
    const limit = Math.min(100, Math.max(1,
      parseInt(query.limit, 10) || 20));
    const runs = await st.runs.listRecent(limit);
    return respond(200, { runs: runs.map(publicRun), meta: meta(st) });
  }

  async function getRun(runId) {
    const st = getStores();
    const run = await st.runs.get(runId);
    if (!run) return fail(404, 'RUN_NOT_FOUND', 'no such run: ' + runId);
    // Mart bucket only: aggregate + conformed preview. This handler
    // has no raw-bucket code path at all.
    let aggregate = null;
    let conformedPreview = [];
    if (run.aggregateKey) {
      const text = await st.martObjects.getText(run.aggregateKey);
      if (text) aggregate = JSON.parse(text);
    }
    if (run.conformedKey) {
      const text = await st.martObjects.getText(run.conformedKey);
      if (text) conformedPreview = JSON.parse(text).slice(0, 20);
    }
    return respond(200, {
      run: publicRun(run), aggregate, conformedPreview, meta: meta(st)
    });
  }

  /* ---------- dispatch ---------- */

  const INGEST_ROUTES = ['POST /ingest', 'POST /pseudonymize'];
  const SERVE_ROUTES = ['GET /runs'];

  return async function handler(event) {
    const method = (
      (event && event.requestContext && event.requestContext.http &&
        event.requestContext.http.method) ||
      (event && event.httpMethod) || 'GET'
    ).toUpperCase();
    let path = (event && (event.rawPath ||
      (event.requestContext && event.requestContext.http &&
        event.requestContext.http.path) || event.path)) || '/';
    // Function URLs / API Gateway stages may prefix the path; route on
    // the known suffixes.
    const known = ['/ingest', '/pseudonymize', '/runs'];
    const hit = known.find((k) => path === k || path.startsWith(k + '/') ||
      path.endsWith(k) || path.includes(k + '/'));
    if (hit) path = path.slice(path.indexOf(hit));
    const query = (event && event.queryStringParameters) || {};

    if (method === 'OPTIONS') {
      return { statusCode: 204, headers: corsHeaders(env), body: '' };
    }

    const reprocessMatch = path.match(/^\/runs\/([^/]+)\/reprocess$/);
    const runMatch = path.match(/^\/runs\/([^/]+)$/);
    const routeKey = method + ' ' + (reprocessMatch ? '/runs/{id}/reprocess'
      : runMatch ? '/runs/{id}' : path);
    const isIngestRoute = INGEST_ROUTES.includes(routeKey) ||
      routeKey === 'POST /runs/{id}/reprocess';
    const isServeRoute = SERVE_ROUTES.includes(routeKey) ||
      routeKey === 'GET /runs/{id}';

    if (!isIngestRoute && !isServeRoute) {
      return fail(404, 'NOT_FOUND', 'unknown route: ' + routeKey);
    }
    if (mode === 'ingest' && !isIngestRoute) {
      return fail(403, 'MODE_FORBIDDEN',
        'this deployment is ingest-only; serving routes are separate');
    }
    if (mode === 'serve' && !isServeRoute) {
      return fail(403, 'MODE_FORBIDDEN',
        'this deployment is serve-only and has no raw-layer access');
    }

    // Public demo endpoints: brake abuse before parsing or storing.
    const verdict = rateLimit(
      (isIngestRoute ? 'w:' : 'r:') + clientIp(event),
      isIngestRoute ? writeMax : readMax);
    if (!verdict.allowed) {
      return respond(429, {
        error: 'rate limit exceeded: this is a public demo endpoint; ' +
          'slow down and retry later',
        code: 'RATE_LIMITED'
      }, { 'Retry-After': String(verdict.retryAfterSec) });
    }
    if (isIngestRoute && inFlightWrites >= maxConcurrentWrites) {
      return respond(429, {
        error: 'too many concurrent writes on this demo endpoint; retry shortly',
        code: 'RATE_LIMITED'
      }, { 'Retry-After': '5' });
    }

    try {
      if (isIngestRoute) inFlightWrites++;
      if (routeKey === 'POST /ingest') return await postIngest(parseBody(event));
      if (routeKey === 'POST /pseudonymize') {
        return await postPseudonymize(parseBody(event));
      }
      if (routeKey === 'POST /runs/{id}/reprocess') {
        return await postReprocess(
          decodeURIComponent(reprocessMatch[1]), parseBody(event));
      }
      if (routeKey === 'GET /runs') return await getRuns(query);
      if (routeKey === 'GET /runs/{id}') {
        return await getRun(decodeURIComponent(runMatch[1]));
      }
      return fail(404, 'NOT_FOUND', 'unknown route: ' + routeKey);
    } catch (err) {
      if (err.statusCode) return fail(err.statusCode, err.code, err.message);
      if (err.code === 'SECRET_NOT_CONFIGURED') {
        return fail(503, err.code, err.message);
      }
      console.error('api: failed:', err.message);
      return fail(500, 'INTERNAL', 'internal error');
    } finally {
      if (isIngestRoute && inFlightWrites > 0) inFlightWrites--;
    }
  };
}

let defaultHandler = null;
exports.handler = async (event) => {
  if (!defaultHandler) defaultHandler = createHandler();
  return defaultHandler(event);
};
exports.createHandler = createHandler;
exports.createRateLimiter = createRateLimiter;
