/* Layerline L1 boundary, server side.
 *
 * Shared by backend/pseudonymize (sample-schema API) and backend/api
 * (generic ingest + storage + runs). Reuses ../../engine.js for the
 * hash, parsers, classification and generalization helpers so browser
 * simulation and server boundary cannot drift on those rules; the
 * stateful parts differ on purpose:
 *   - salt derives from a real master secret (Secrets Manager or env),
 *     never from the demo secret printed in engine.js, unless the
 *     caller explicitly allows the demo fallback;
 *   - the crosswalk is a persistent store (DynamoDB in production),
 *     keyed by namespace + daily_hash with TTL expiry;
 *   - issued tokens are random UUIDs, not the engine's deterministic
 *     demo gifs.
 *
 * co-register (writer) is the only step that touches plaintext + salt.
 * transform (reader) deletes/generalizes per column policy; subject
 * keys cross only as tokens. Rejects carry {index, reason} only —
 * plaintext rows are never returned or logged.
 */
'use strict';

const crypto = require('crypto');
const engine = require('../../engine.js');

const RETURN_WINDOW_DAYS = engine.RETURN_WINDOW_DAYS; // 7

/* ---------- Salt source ---------- */

let cachedSecret = null; // {secret, source, expiresAt}
const SECRET_CACHE_MS = 5 * 60 * 1000;

// Resolution order: Secrets Manager (LAYERLINE_SALT_SECRET_ARN) ->
// env var (LAYERLINE_MASTER_SECRET, dev/hackathon) -> demo fallback
// (only when allowDemo; source reported as 'demo-engine' so callers
// can flag it in response meta and refuse to store real data).
// options: {env, allowDemo, secretsClient, secretsCommand} for tests.
async function loadMasterSecret(options) {
  options = options || {};
  const env = options.env || process.env;
  if (cachedSecret && cachedSecret.expiresAt > Date.now() &&
      !options.env && !options.secretsClient) {
    return { secret: cachedSecret.secret, source: cachedSecret.source };
  }
  let secret = null;
  let source = null;
  if (env.LAYERLINE_SALT_SECRET_ARN) {
    let client = options.secretsClient;
    let GetSecretValueCommand = options.secretsCommand;
    if (!client) {
      const sm = require('@aws-sdk/client-secrets-manager');
      client = new sm.SecretsManagerClient({});
      GetSecretValueCommand = sm.GetSecretValueCommand;
    }
    const res = await client.send(new GetSecretValueCommand({
      SecretId: env.LAYERLINE_SALT_SECRET_ARN
    }));
    secret = res.SecretString ||
      (res.SecretBinary ? Buffer.from(res.SecretBinary).toString('utf8') : null);
    if (!secret) throw new Error('Secrets Manager secret is empty');
    // Accept a JSON secret {"masterSecret": "..."} as well as raw text.
    try {
      const parsed = JSON.parse(secret);
      if (parsed && typeof parsed.masterSecret === 'string') {
        secret = parsed.masterSecret;
      }
    } catch (e) { /* raw string secret */ }
    source = 'secrets-manager';
  } else if (env.LAYERLINE_MASTER_SECRET) {
    secret = env.LAYERLINE_MASTER_SECRET;
    source = 'env';
  } else if (options.allowDemo) {
    return { secret: null, source: 'demo-engine' };
  } else {
    const err = new Error(
      'no master secret configured: set LAYERLINE_SALT_SECRET_ARN ' +
      '(Secrets Manager) or LAYERLINE_MASTER_SECRET (env)');
    err.code = 'SECRET_NOT_CONFIGURED';
    throw err;
  }
  if (!options.env && !options.secretsClient) {
    cachedSecret = { secret, source, expiresAt: Date.now() + SECRET_CACHE_MS };
  }
  return { secret, source };
}

// salt_D = HMAC(masterSecret, "salt:" + date). Daily salts are derived,
// not stored; destroying/rotating the master secret is what makes old
// daily_hash values un-reproducible once the window passes. With no
// secret (demo fallback) this matches the browser simulation exactly.
function saltForDate(dateStr, masterSecret) {
  if (masterSecret) {
    return engine.hmacSha256Hex(masterSecret, 'salt:' + dateStr).slice(0, 32);
  }
  return engine.saltForDate(dateStr);
}

function shiftDate(dateStr, deltaDays) {
  const d = new Date(Date.parse(dateStr + 'T00:00:00Z') + deltaDays * 86400000);
  return d.toISOString().slice(0, 10);
}

function isValidDateStr(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/* ---------- co-register (writer) ---------- */

function issueToken() {
  // Random UUID tokens: never derived from the identifier.
  return 'gif_' + crypto.randomUUID();
}

// Resolve one subject value on one date to a stable token.
// store: CrosswalkStore (see stores.js). A hit today is 'existing', a
// hit within the return window is 'returning' (same token, today's
// hash registered), a miss issues a new token ('new') — a subject
// absent longer than the window is forgotten and reissued.
async function coRegister(store, dateStr, value, masterSecret, namespace) {
  const ns = namespace || 'subject_id';
  const hashInput = ns + '\u0000' + String(value);
  const hashFor = (d) =>
    engine.hmacSha256Hex(saltForDate(d, masterSecret), hashInput);

  const todayHash = hashFor(dateStr);
  const existing = await store.get(ns, todayHash);
  if (existing) return { gif: existing.gif, kind: 'existing' };

  for (let back = 1; back <= RETURN_WINDOW_DAYS; back++) {
    const found = await store.get(ns, hashFor(shiftDate(dateStr, -back)));
    if (found) {
      const raced = await store.put(ns, todayHash,
        { gif: found.gif, date: dateStr });
      return { gif: raced ? raced.gif : found.gif, kind: 'returning' };
    }
  }
  const gif = issueToken();
  const raced = await store.put(ns, todayHash, { gif, date: dateStr });
  return raced
    ? { gif: raced.gif, kind: 'existing' }
    : { gif, kind: 'new' };
}

/* ---------- Sample-schema transform (pseudonymize API) ---------- */

// rows: ev_member-shaped objects. Mirrors the browser sample pipeline:
// name/phone deleted, birth_date -> age_band, region_detail ->
// region_coarse, subject keys tokenized. See engine.processDay for
// the deterministic demo twin.
async function processSampleRows(rows, dateStr, masterSecret, store, subjectKeys) {
  const specs = engine.normalizeSubjectKeys(subjectKeys);
  const conformed = [];
  const rejects = [];
  const seenSignatures = new Set();
  const kinds = { new: 0, returning: 0, existing: 0 };
  const gifCache = new Map();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] || {};
    const values = {};
    let subjectError = null;
    for (const spec of specs) {
      const extracted = engine.subjectKeyValue(row, spec);
      if (extracted.error) { subjectError = extracted.error; break; }
      values[spec.name] = extracted.value;
    }
    if (subjectError) { rejects.push({ index: i, reason: subjectError }); continue; }
    const amount = engine.parseAmount(row.amount);
    if (amount === null) { rejects.push({ index: i, reason: 'invalid amount' }); continue; }
    const eventDate = engine.parseEventDate(row.event_at);
    if (!eventDate) { rejects.push({ index: i, reason: 'invalid timestamp' }); continue; }
    const eventType = String(row.event_type || '').trim().toLowerCase() || 'unknown';
    const timeMatch = String(row.event_at || '').match(/(\d{1,2}):(\d{2})/);
    const timeKey = timeMatch
      ? ('0' + timeMatch[1]).slice(-2) + ':' + timeMatch[2]
      : String(row.event_at || '');
    const signature = JSON.stringify(specs.map((spec) => values[spec.name])
      .concat([eventType, amount, eventDate, timeKey]));
    if (seenSignatures.has(signature)) {
      rejects.push({ index: i, reason: 'duplicate row' });
      continue;
    }
    seenSignatures.add(signature);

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

/* ---------- Generic ingested-table pipeline (ingest API) ---------- */

// Server twin of engine.runIngestedPipeline: same classification and
// policy semantics (delete drops, generalize bands, normalize cleans,
// review is HELD — dropped and reported, never passed through), but
// tokens come from the persistent crosswalk with real salts and
// random UUIDs. options: {subjectKeys, columnPolicies, dateColumn,
// today} — subjectKeys [] means no tokenization (tokenize-policy
// columns are then held, matching the front-end behavior).
// columnPolicies values are {treatment, target} only; transform
// functions cannot cross the API and are rejected by the caller.
async function runGenericIngest(headers, rows, options, masterSecret, store) {
  options = options || {};
  const classification = {};
  headers.forEach((h) => { classification[h] = engine.classifyColumn(h); });
  const overrides = options.columnPolicies || {};
  const treatmentOf = (h) =>
    (overrides[h] && overrides[h].treatment) || classification[h].treatment;

  let specs;
  if (options.subjectKeys) {
    specs = engine.normalizeSubjectKeys(options.subjectKeys, true);
  } else {
    const tokenizeCols = headers.filter((h) => treatmentOf(h) === 'tokenize');
    specs = tokenizeCols.length
      ? engine.normalizeSubjectKeys(tokenizeCols.map((h) => ({
          name: h, columns: [h],
          target: (overrides[h] && overrides[h].target) || h + '_token'
        })))
      : [];
  }
  const subjectColumns = {};
  specs.forEach((spec) => {
    spec.columns.forEach((c) => { subjectColumns[c] = spec; });
  });

  let dateColumn = options.dateColumn || null;
  if (!dateColumn) {
    for (const h of headers) {
      if (classification[h].concept !== 'EventTime' || subjectColumns[h]) continue;
      if (rows.some((r) => engine.parseEventDate(r[h]))) { dateColumn = h; break; }
    }
  }

  let latCol = null, lonCol = null;
  headers.forEach((col) => {
    if (classification[col].concept !== 'PreciseCoordinates') return;
    if (/lat|위도/i.test(col)) latCol = col;
    if (/lon|lng|경도/i.test(col)) lonCol = col;
  });
  const coordPair = (latCol && lonCol && !subjectColumns[latCol] &&
    !subjectColumns[lonCol]) ? { lat: latCol, lon: lonCol } : null;

  const heldColumns = headers.filter((col) =>
    !subjectColumns[col] && treatmentOf(col) === 'review');

  const singleBatch = !dateColumn;
  const batchDate = options.today || new Date().toISOString().slice(0, 10);
  const ordered = rows.map((row, idx) => ({
    row, idx,
    dateStr: dateColumn ? engine.parseEventDate(row[dateColumn]) : batchDate
  }));
  const queue = singleBatch
    ? ordered
    : ordered.filter((o) => o.dateStr)
        .sort((a, b) => (a.dateStr < b.dateStr ? -1
          : a.dateStr > b.dateStr ? 1 : a.idx - b.idx))
        .concat(ordered.filter((o) => !o.dateStr));

  const conformed = [];
  const rejects = [];
  const seenSignatures = new Set();
  const tokenCache = new Map(); // namespace + date + value -> gif
  const kinds = { new: 0, returning: 0, existing: 0 };
  const daysSeen = new Set();
  let prunedTotal = 0;
  let currentDate = null;

  for (const item of queue) {
    const row = item.row || {};
    const reject = (reason) => rejects.push({ index: item.idx, reason });
    if (!singleBatch && !item.dateStr) { reject('invalid ' + dateColumn); continue; }
    const dateStr = item.dateStr;
    if (dateStr !== currentDate) {
      if (currentDate !== null) {
        prunedTotal += await store.pruneBefore(
          shiftDate(currentDate, -RETURN_WINDOW_DAYS));
      }
      currentDate = dateStr;
      daysSeen.add(dateStr);
    }

    const values = {};
    let subjectError = null;
    for (const spec of specs) {
      const extracted = engine.subjectKeyValue(row, spec);
      if (extracted.error) { subjectError = extracted.error; break; }
      values[spec.name] = extracted.value;
    }
    if (subjectError) { reject(subjectError); continue; }

    const signature = JSON.stringify(headers.map((col) =>
      row[col] === null || row[col] === undefined ? '' : String(row[col])));
    if (seenSignatures.has(signature)) { reject('duplicate row'); continue; }

    // Transform non-subject columns first; a reject here must not
    // register subject keys in the crosswalk.
    const out = {};
    let rejectReason = null;
    for (const col of headers) {
      if (subjectColumns[col]) continue;
      if (coordPair && col === coordPair.lon) continue;
      const policy = overrides[col] || {};
      const treatment = policy.treatment || classification[col].treatment;
      const concept = classification[col].concept;
      const value = row[col];
      if (treatment === 'delete' || treatment === 'review') continue;
      if (coordPair && col === coordPair.lat) {
        const grid = engine.coordGrid(row[coordPair.lat], row[coordPair.lon]);
        if (!grid) { rejectReason = 'invalid coordinates'; break; }
        out[policy.target || 'coord_grid'] = grid;
        continue;
      }
      if (treatment === 'generalize') {
        out[policy.target || generalizeTarget(col, concept)] =
          defaultGeneralize(concept, value);
      } else if (treatment === 'normalize' && concept === 'EventTime') {
        const d = engine.parseEventDate(value);
        if (!d) { rejectReason = 'invalid ' + col; break; }
        const tm = String(value).match(/(\d{1,2}):(\d{2})/);
        out[policy.target || col + '_date'] = d;
        out[col + '_hour'] = tm ? ('0' + tm[1]).slice(-2) + ':00' : 'unknown';
      } else if (treatment === 'normalize' && concept === 'MonetaryAmount') {
        const amt = engine.parseAmount(value);
        if (amt === null) { rejectReason = 'invalid ' + col; break; }
        out[policy.target || col] = amt;
      } else { // normalize / keep
        let v = value === null || value === undefined ? '' : String(value).trim();
        if (concept === 'Category') v = v.toLowerCase() || 'unknown';
        out[policy.target || col] = v;
      }
    }
    if (rejectReason) { reject(rejectReason); continue; }
    seenSignatures.add(signature);

    const finalRow = {};
    for (const spec of specs) {
      const cacheKey = spec.name + '\u0000' + dateStr + '\u0000' + values[spec.name];
      let gif = tokenCache.get(cacheKey);
      if (!gif) {
        const reg = await coRegister(store, dateStr, values[spec.name],
          masterSecret, spec.name);
        gif = reg.gif;
        kinds[reg.kind]++;
        tokenCache.set(cacheKey, gif);
      }
      finalRow[spec.target] = gif;
    }
    Object.assign(finalRow, out);
    conformed.push(finalRow);
  }
  if (currentDate !== null) {
    prunedTotal += await store.pruneBefore(
      shiftDate(currentDate, -RETURN_WINDOW_DAYS));
  }

  const rejectReasons = {};
  rejects.forEach((r) => {
    rejectReasons[r.reason] = (rejectReasons[r.reason] || 0) + 1;
  });
  const dayList = Array.from(daysSeen).sort();
  return {
    conformed,
    rejects,
    subjectKeys: specs.map((spec) => ({
      name: spec.name, columns: spec.columns.slice(), target: spec.target
    })),
    stats: {
      rawTotal: rows.length,
      conformedTotal: conformed.length,
      rejectTotal: rejects.length,
      rejectReasons,
      registrations: kinds,
      subjectKeys: specs.map((spec) => ({
        name: spec.name, columns: spec.columns.slice(), target: spec.target,
        distinctTokens: new Set(conformed.map((r) => r[spec.target])).size
      })),
      heldColumns,
      dateColumn,
      singleBatch,
      dayCount: singleBatch ? 1 : dayList.length,
      firstDate: dayList.length ? dayList[0] : null,
      lastDate: dayList.length ? dayList[dayList.length - 1] : null,
      prunedTotal
    }
  };
}

// Mirrors engine's unexported helpers (same rules; engine tests pin
// the browser side, api tests pin this side against it).
function generalizeTarget(col, concept) {
  if (concept === 'DateOfBirth') {
    return col.replace(/birth_date|birth|dob/i, 'age') + '_band';
  }
  if (concept === 'Location') return col + '_coarse';
  return col + '_band';
}

function defaultGeneralize(concept, value) {
  if (value === '' || value === null || value === undefined) return 'unknown';
  switch (concept) {
    case 'DateOfBirth': return engine.ageBand(value);
    case 'Location': return engine.regionCoarse(value);
    case 'Magnitude': return engine.magBand(value);
    case 'Depth': return engine.depthBand(value);
    case 'Age': {
      const age = Number(value);
      if (!isFinite(age) || age < 0 || age > 130) return 'unknown';
      return age < 20 ? '10s' : age >= 70 ? '70s+'
        : Math.floor(age / 10) * 10 + 's';
    }
    case 'Demographics': return String(value).trim().toLowerCase() || 'unknown';
    default: {
      const n = Number(value);
      if (isFinite(n) && String(value).trim() !== '') {
        const lo = Math.floor(n / 10) * 10;
        return lo + '-' + (lo + 9);
      }
      return '*';
    }
  }
}

/* ---------- Mart aggregate ---------- */

// Small, plaintext-free summary stored next to the conformed rows and
// returned by GET /runs/{id}: counts, token cardinality, reject
// reasons, and per-day conformed counts. No subject values, ever.
function martAggregate(runResult, meta) {
  const byDate = {};
  runResult.conformed.forEach((r) => {
    const d = r.event_date || r.date || null;
    if (d) byDate[d] = (byDate[d] || 0) + 1;
  });
  return {
    runId: meta.runId,
    createdAt: meta.createdAt,
    source: meta.source,
    stats: runResult.stats,
    conformedByDate: byDate,
    conformedColumns: runResult.conformed.length
      ? Object.keys(runResult.conformed[0]) : []
  };
}

module.exports = {
  RETURN_WINDOW_DAYS,
  loadMasterSecret,
  saltForDate,
  shiftDate,
  isValidDateStr,
  coRegister,
  processSampleRows,
  runGenericIngest,
  martAggregate
};
