/* Layerline pseudonymize Lambda — sample-schema boundary API.
 *
 * POST { "rows": [ {subject_id, name, phone, birth_date, region_detail,
 *                    event_type, amount, event_at}, ... ],
 *        "date": "2026-12-01",
 *        "subjectKeys": [{ "name": "subject_id",
 *                          "columns": ["subject_id"], "target": "gif" }] }
 * subjectKeys is optional and defaults to the sample schema. The
 * tokenized key is a policy choice: any identifier column (or column
 * combination) can be a subject key, each in its own crosswalk
 * namespace (namespace is part of the hash input, as in engine.js).
 *   -> 200 { date, conformed, rejects: [{index, reason}], stats, meta }
 *
 * Implementation lives in ../shared/boundary.js + ../shared/stores.js,
 * shared with backend/api (generic ingest + storage). Salt comes from
 * Secrets Manager (LAYERLINE_SALT_SECRET_ARN) or env
 * (LAYERLINE_MASTER_SECRET); with neither set this demo endpoint falls
 * back to the engine's deterministic demo salt and says so in meta
 * (saltSource: "demo-engine") — never use that for real data.
 * Crosswalk persists in DynamoDB when CROSSWALK_TABLE is set
 * (namespace + daily_hash key, TTL expiry, conditional puts);
 * otherwise in-memory (warm container only).
 *
 * Packaging: zip from app/ root so relative requires resolve:
 *   zip -r /tmp/layerline-pseudonymize.zip \
 *     backend/pseudonymize/index.js backend/shared engine.js
 * Handler: backend/pseudonymize/index.handler. SDK v3 is bundled in
 * the Lambda nodejs20.x+ runtime and required lazily, so no
 * node_modules are needed. See backend/README.md for IAM/deployment.
 *
 * Environment: ALLOWED_ORIGIN (default https://layerline.amplify.app),
 * CROSSWALK_TABLE, LAYERLINE_SALT_SECRET_ARN,
 * LAYERLINE_MASTER_SECRET, MAX_ROWS (default 5000).
 */
'use strict';

const engine = require('../../engine.js');
const boundary = require('../shared/boundary');
const stores = require('../shared/stores');

const DEFAULT_MAX_ROWS = 5000;
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;

let crosswalk = null;
function getCrosswalk() {
  if (!crosswalk) {
    crosswalk = process.env.CROSSWALK_TABLE
      ? new stores.DynamoCrosswalkStore(process.env.CROSSWALK_TABLE,
          { windowDays: boundary.RETURN_WINDOW_DAYS })
      : new stores.InMemoryCrosswalkStore();
  }
  return crosswalk;
}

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
  if (!boundary.isValidDateStr(date)) {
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
    const { secret, source } = await boundary.loadMasterSecret({ allowDemo: true });
    const store = getCrosswalk();
    const result = await boundary.processSampleRows(
      rows, date, secret, store, subjectKeys);
    // Counts only — never log rows, subject-key values, hashes, or gifs.
    console.log(
      'pseudonymize: date=' + date +
      ' conformed=' + result.stats.conformedTotal +
      ' rejects=' + result.stats.rejectTotal +
      ' crosswalk=' + store.kind + ' saltSource=' + source
    );
    return jsonResponse(200, {
      date,
      conformed: result.conformed,
      rejects: result.rejects,
      stats: result.stats,
      meta: {
        returnWindowDays: boundary.RETURN_WINDOW_DAYS,
        crosswalk: store.kind,
        saltSource: source,
        demoSalt: source === 'demo-engine' || undefined
      }
    });
  } catch (err) {
    console.error('pseudonymize: failed:', err.message);
    return jsonResponse(500, { error: 'internal error', code: 'INTERNAL' });
  }
};

// Exported for local tests; Lambda only uses exports.handler.
exports._internals = {
  processRows: boundary.processSampleRows,
  coRegister: boundary.coRegister,
  saltForDate: boundary.saltForDate,
  shiftDate: boundary.shiftDate,
  isValidDateStr: boundary.isValidDateStr,
  InMemoryCrosswalkStore: stores.InMemoryCrosswalkStore,
  DynamoCrosswalkStore: stores.DynamoCrosswalkStore
};
