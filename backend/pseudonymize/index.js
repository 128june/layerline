/* Layerline pseudonymize Lambda — SKELETON, not production-ready.
 *
 * This is the server-side shape of the L1 pseudonymization boundary that
 * engine.js simulates in the browser:
 *
 *   POST { "rows": [ {member_key, name, phone, birth_date, region_detail,
 *                     event_type, amount, event_at}, ... ],
 *          "date": "2026-12-01",
 *          "subjectKeys": [{ "name": "member_key",
 *                            "columns": ["member_key"], "target": "gif" }] }
 * subjectKeys is optional and defaults to the sample schema above. The
 * tokenized key is a policy choice: any identifier column (or column
 * combination) can be a subject key, each in its own crosswalk
 * namespace (namespace is part of the hash input, as in engine.js).
 *   -> 200 { date, conformed: [{gif, age_band, region_coarse, event_type,
 *                               amount, event_date}, ...],
 *            rejects:   [{index, reason}, ...],
 *            stats, meta }
 *
 * co-register (writer): daily_hash = HMAC(salt_D, namespace + subject value). The
 * crosswalk (daily_hash -> gif) is consulted for today and the previous
 * RETURN_WINDOW_DAYS salts; a hit reuses the gif, a miss issues a new
 * random gif. transform (reader): name/phone are deleted, birth_date and
 * region_detail are generalized, subject keys cross only as tokens.
 * Rejects carry only {index, reason} — plaintext rows are never echoed
 * back or logged.
 *
 * Engine reuse: this file requires ../../engine.js (the same file the
 * browser loads — no copy to drift). Packaging must preserve that relative
 * path inside the zip; see backend/README.md. Reused as-is:
 * hmacSha256Hex, parseAmount, parseEventDate, ageBand, regionCoarse,
 * RETURN_WINDOW_DAYS. The stateful parts (salt source, crosswalk store)
 * are re-implemented here behind interfaces because the engine's versions
 * are deterministic/in-memory demo state.
 *
 * What is still a stub (search for TODO):
 *   - Salt source: LAYERLINE_SALT_SECRET_ARN (Secrets Manager) is not wired;
 *     LAYERLINE_MASTER_SECRET env var works for a hackathon deploy, and with
 *     neither set it falls back to the engine's deterministic demo salts.
 *   - Crosswalk: in-memory Map (warm-container only, lost on cold start,
 *     not shared across concurrent containers). Setting CROSSWALK_TABLE
 *     selects the DynamoDB store, which currently throws until implemented.
 *   - Writer/reader are one function here; production splits them so the
 *     reader has no plaintext/salt access (separate IAM roles).
 *
 * Environment:
 *   ALLOWED_ORIGIN            CORS origin (default "*"; restrict in prod)
 *   LAYERLINE_MASTER_SECRET   master secret for daily salt derivation (dev)
 *   LAYERLINE_SALT_SECRET_ARN Secrets Manager ARN for the master secret (prod, TODO)
 *   CROSSWALK_TABLE           DynamoDB table name (TODO: store not implemented)
 *   MAX_ROWS                  per-request row cap (default 5000)
 *
 * No dependencies: Node.js standard library only (Lambda nodejs20.x+).
 * The AWS SDK calls are TODO stubs in comments, not imports, so this file
 * runs and syntax-checks without any AWS account or SDK install.
 */
'use strict';

const crypto = require('crypto');
const engine = require('../../engine.js');

const RETURN_WINDOW_DAYS = engine.RETURN_WINDOW_DAYS; // 7
const DEFAULT_MAX_ROWS = 5000;
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;

/* ---------- Salt source ---------- */

let cachedMasterSecret = null; // warm-container cache; TODO: TTL + rotation

async function loadMasterSecret() {
  if (cachedMasterSecret) return { secret: cachedMasterSecret, source: 'cache' };
  if (process.env.LAYERLINE_SALT_SECRET_ARN) {
    // TODO(production): read the master secret from Secrets Manager, e.g.
    //   const { SecretsManagerClient, GetSecretValueCommand } =
    //     require('@aws-sdk/client-secrets-manager');
    //   const client = new SecretsManagerClient({});
    //   const res = await client.send(new GetSecretValueCommand({
    //     SecretId: process.env.LAYERLINE_SALT_SECRET_ARN }));
    //   cachedMasterSecret = res.SecretString;
    // The Lambda execution role then needs secretsmanager:GetSecretValue on
    // that one ARN only, and the secret itself should be KMS-encrypted.
    // Daily salts are derived from the master secret (below) rather than
    // stored per-day; destroying/rotating the master secret is what makes
    // old daily_hash values un-reproducible after the window passes.
    throw new Error(
      'LAYERLINE_SALT_SECRET_ARN is set but Secrets Manager integration is a TODO stub'
    );
  }
  if (process.env.LAYERLINE_MASTER_SECRET) {
    cachedMasterSecret = process.env.LAYERLINE_MASTER_SECRET;
    return { secret: cachedMasterSecret, source: 'env' };
  }
  return { secret: null, source: 'demo-engine' };
}

// salt_D = HMAC(masterSecret, "salt:" + date), truncated like the engine.
// With no secret configured, fall back to the engine's deterministic demo
// salt for the equivalent day index so local/demo behavior matches the
// browser simulation exactly. Never use the demo salt for real data: it is
// derived from a secret printed in engine.js.
function saltForDate(dateStr, masterSecret) {
  if (masterSecret) {
    return engine.hmacSha256Hex(masterSecret, 'salt:' + dateStr).slice(0, 32);
  }
  const dayIndex = Math.round(
    (Date.parse(dateStr + 'T00:00:00Z') - Date.parse(engine.BASE_DATE + 'T00:00:00Z')) / 86400000
  );
  return engine.saltForDay(dayIndex);
}

function shiftDate(dateStr, deltaDays) {
  const d = new Date(Date.parse(dateStr + 'T00:00:00Z') + deltaDays * 86400000);
  return d.toISOString().slice(0, 10);
}

/* ---------- Crosswalk store ---------- */

// Interface: get(dailyHash) -> {gif, date} | null
//            put(dailyHash, {gif, date})   (idempotent for same-day rerun)
//            pruneBefore(dateStr) -> number deleted
// The crosswalk is the most sensitive asset in the system: it links daily
// hashes to stable pseudonyms. It holds no plaintext, but it must be
// encrypted at rest (KMS), access-logged, IAM-scoped to this function, and
// pruned past the return window — see backend/README.md.
class InMemoryCrosswalkStore {
  constructor() {
    this.map = new Map();
    this.kind = 'in-memory-stub';
  }
  async get(dailyHash) {
    return this.map.get(dailyHash) || null;
  }
  async put(dailyHash, entry) {
    if (!this.map.has(dailyHash)) this.map.set(dailyHash, entry);
  }
  async pruneBefore(dateStr) {
    let pruned = 0;
    for (const [hash, entry] of this.map) {
      if (entry.date < dateStr) {
        this.map.delete(hash);
        pruned++;
      }
    }
    return pruned;
  }
}

class DynamoCrosswalkStore {
  constructor(tableName) {
    this.tableName = tableName;
    this.kind = 'dynamodb';
  }
  // TODO(production): implement with AWS SDK v3, table keyed by daily_hash
  // (String partition key), attributes gif (S), date (S), ttl (N, epoch
  // seconds = date + window + buffer) with DynamoDB TTL enabled so expired
  // entries delete themselves even if pruneBefore never runs.
  //   const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
  //   const { DynamoDBDocumentClient, GetCommand, PutCommand } =
  //     require('@aws-sdk/lib-dynamodb');
  // put() must be conditional (attribute_not_exists(daily_hash)) so a
  // same-day rerun or concurrent writer cannot overwrite an issued gif.
  // Execution role: dynamodb:GetItem/PutItem on this table only.
  async get() {
    throw new Error('DynamoDB crosswalk store is a TODO stub (table: ' + this.tableName + ')');
  }
  async put() {
    throw new Error('DynamoDB crosswalk store is a TODO stub (table: ' + this.tableName + ')');
  }
  async pruneBefore() {
    throw new Error('DynamoDB crosswalk store is a TODO stub (table: ' + this.tableName + ')');
  }
}

// Module-level so the in-memory stub at least survives warm invocations,
// mirroring how a DynamoDB-backed store would persist across requests.
const crosswalk = process.env.CROSSWALK_TABLE
  ? new DynamoCrosswalkStore(process.env.CROSSWALK_TABLE)
  : new InMemoryCrosswalkStore();

/* ---------- Boundary logic ---------- */

function issueGif() {
  // Production gifs are random UUIDs, not derived from the identifier
  // (the engine's deterministic gif_N is a demo reproducibility device).
  return 'gif_' + crypto.randomUUID();
}

// co-register (writer): the only step that touches plaintext + salt.
async function coRegister(store, dateStr, value, masterSecret, namespace) {
  const ns = namespace || 'member_key';
  const hashInput = ns + '\u0000' + String(value);
  const todayHash = engine.hmacSha256Hex(saltForDate(dateStr, masterSecret), hashInput);
  const existing = await store.get(todayHash);
  if (existing) return { gif: existing.gif, kind: 'existing' };
  for (let back = 1; back <= RETURN_WINDOW_DAYS; back++) {
    const pastDate = shiftDate(dateStr, -back);
    const pastHash = engine.hmacSha256Hex(saltForDate(pastDate, masterSecret), hashInput);
    const found = await store.get(pastHash);
    if (found) {
      await store.put(todayHash, { gif: found.gif, date: dateStr });
      return { gif: found.gif, kind: 'returning' };
    }
  }
  const gif = issueGif();
  await store.put(todayHash, { gif, date: dateStr });
  return { gif, kind: 'new' };
}

async function processRows(rows, dateStr, masterSecret, store, subjectKeys) {
  const specs = engine.normalizeSubjectKeys(subjectKeys);
  const conformed = [];
  const rejects = [];
  const seenSignatures = new Set(); // per-request duplicate guard
  // TODO(production): cross-request idempotency (same file re-uploaded)
  // needs a persisted signature store or an idempotency key from the caller.
  const kinds = { new: 0, returning: 0, existing: 0 };
  // Same subject repeated in one request: the crosswalk already holds
  // today's hash after the first row, so repeats are 'existing' without
  // re-running the 8-hash lookup per row. Cache is per namespace.
  const gifCache = new Map();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] || {};
    const reject = (reason) => rejects.push({ index: i, reason });
    const values = {};
    let subjectError = null;
    for (const spec of specs) {
      const extracted = engine.subjectKeyValue(row, spec);
      if (extracted.error) { subjectError = extracted.error; break; }
      values[spec.name] = extracted.value;
    }
    if (subjectError) {
      reject(subjectError);
      continue;
    }
    const amount = engine.parseAmount(row.amount);
    if (amount === null) {
      reject('invalid amount');
      continue;
    }
    const eventDate = engine.parseEventDate(row.event_at);
    if (!eventDate) {
      reject('invalid timestamp');
      continue;
    }
    const eventType = String(row.event_type || '').trim().toLowerCase() || 'unknown';
    const timeMatch = String(row.event_at || '').match(/(\d{1,2}):(\d{2})/);
    const timeKey = timeMatch
      ? ('0' + timeMatch[1]).slice(-2) + ':' + timeMatch[2]
      : String(row.event_at || '');
    const signature = JSON.stringify(specs.map((spec) => values[spec.name])
      .concat([eventType, amount, eventDate, timeKey]));
    if (seenSignatures.has(signature)) {
      reject('duplicate row');
      continue;
    }
    seenSignatures.add(signature);

    // transform (reader): name/phone deleted, quasi-identifiers
    // generalized, subject keys present only as token pseudonyms.
    // TODO(production): split into a separate Lambda/IAM role that receives
    // daily_hash payloads and never sees plaintext or salts.
    const out = {};
    for (const spec of specs) {
      const cacheKey = spec.name + '\u0000' + values[spec.name];
      let reg;
      if (gifCache.has(cacheKey)) {
        reg = { gif: gifCache.get(cacheKey), kind: 'existing' };
      } else {
        reg = await coRegister(store, dateStr, values[spec.name],
          masterSecret, spec.name);
        gifCache.set(cacheKey, reg.gif);
      }
      kinds[reg.kind]++;
      out[spec.target] = reg.gif;
    }
    conformed.push(Object.assign(out, {
      age_band: engine.ageBand(row.birth_date),
      region_coarse: engine.regionCoarse(row.region_detail),
      event_type: eventType,
      amount,
      event_date: eventDate
    }));
  }

  // Retention: entries older than the return window are deleted so a leak
  // exposes at most the last RETURN_WINDOW_DAYS of mappings.
  const pruned = await store.pruneBefore(shiftDate(dateStr, -RETURN_WINDOW_DAYS));

  return {
    conformed,
    rejects,
    stats: {
      rawTotal: rows.length,
      conformedTotal: conformed.length,
      rejectTotal: rejects.length,
      registrations: kinds,
      subjectKeys: specs.map((spec) => spec.name),
      crosswalkPruned: pruned
    }
  };
}

/* ---------- HTTP plumbing ---------- */

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': process.env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  };
}

function jsonResponse(statusCode, payload) {
  return { statusCode, headers: corsHeaders(), body: JSON.stringify(payload) };
}

function isValidDateStr(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

exports.handler = async (event) => {
  const method = (
    (event && event.requestContext && event.requestContext.http &&
      event.requestContext.http.method) ||
    (event && event.httpMethod) ||
    'POST'
  ).toUpperCase();
  if (method === 'OPTIONS') return { statusCode: 204, headers: corsHeaders(), body: '' };
  if (method !== 'POST') {
    return jsonResponse(405, { error: 'method not allowed; use POST', code: 'METHOD_NOT_ALLOWED' });
  }

  let payload;
  try {
    let raw = (event && event.body) || '';
    if (event && event.isBase64Encoded) raw = Buffer.from(raw, 'base64').toString('utf8');
    if (Buffer.byteLength(raw, 'utf8') > MAX_REQUEST_BYTES) {
      return jsonResponse(413, { error: 'request body too large', code: 'PAYLOAD_TOO_LARGE' });
    }
    payload = raw ? JSON.parse(raw) : event; // direct invoke: {rows, date}
  } catch (e) {
    return jsonResponse(400, { error: 'request body must be JSON: {"rows": [...], "date": "YYYY-MM-DD"}', code: 'INVALID_JSON' });
  }

  const rows = payload && payload.rows;
  const date = (payload && payload.date) || new Date().toISOString().slice(0, 10);
  const maxRows = Number(process.env.MAX_ROWS) > 0 ? Number(process.env.MAX_ROWS) : DEFAULT_MAX_ROWS;
  if (!Array.isArray(rows)) {
    return jsonResponse(400, { error: 'rows must be an array', code: 'INVALID_ROWS' });
  }
  if (rows.length > maxRows) {
    return jsonResponse(413, { error: 'rows exceeds MAX_ROWS (' + maxRows + ')', code: 'TOO_MANY_ROWS' });
  }
  if (!isValidDateStr(date)) {
    return jsonResponse(400, { error: 'date must be YYYY-MM-DD', code: 'INVALID_DATE' });
  }
  let subjectKeys;
  if (payload && payload.subjectKeys !== undefined) {
    try {
      subjectKeys = engine.normalizeSubjectKeys(payload.subjectKeys);
    } catch (e) {
      return jsonResponse(400, {
        error: 'invalid subjectKeys: ' + e.message, code: 'INVALID_SUBJECT_KEYS'
      });
    }
  }

  try {
    const { secret, source } = await loadMasterSecret();
    const result = await processRows(rows, date, secret, crosswalk, subjectKeys);
    // Counts only — never log rows, subject-key values, hashes, or gifs.
    console.log(
      'pseudonymize: date=' + date +
      ' conformed=' + result.stats.conformedTotal +
      ' rejects=' + result.stats.rejectTotal +
      ' crosswalk=' + crosswalk.kind + ' saltSource=' + source
    );
    return jsonResponse(200, {
      date,
      conformed: result.conformed,
      rejects: result.rejects,
      stats: result.stats,
      meta: {
        returnWindowDays: RETURN_WINDOW_DAYS,
        crosswalk: crosswalk.kind,
        saltSource: source,
        skeleton: crosswalk.kind !== 'dynamodb' || source === 'demo-engine'
      }
    });
  } catch (err) {
    // TODO stubs land here (Secrets Manager / DynamoDB not implemented).
    console.error('pseudonymize: failed:', err.message);
    return jsonResponse(501, { error: err.message, code: 'NOT_IMPLEMENTED' });
  }
};

// Exported for local smoke tests; Lambda only uses exports.handler.
exports._internals = {
  processRows,
  coRegister,
  saltForDate,
  shiftDate,
  isValidDateStr,
  InMemoryCrosswalkStore,
  DynamoCrosswalkStore
};
