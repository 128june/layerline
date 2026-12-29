/* Layerline storage adapters.
 *
 * One interface per store, two implementations each:
 *   - InMemory*  : local tests and the no-AWS demo path. State lives in
 *                  the process (warm Lambda container at best).
 *   - Dynamo/S3  : production, AWS SDK v3. The SDK is required lazily
 *                  inside the constructor so this file loads and tests
 *                  run with no SDK installed; the Lambda nodejs20.x+
 *                  runtime bundles SDK v3, so deployment needs no
 *                  node_modules in the zip. Constructors accept injected
 *                  clients for tests.
 *
 * CrosswalkStore — the sensitive asset (daily_hash -> gif per namespace):
 *   get(namespace, dailyHash)            -> {gif, date} | null
 *   put(namespace, dailyHash, entry)     -> existing entry | null
 *        Conditional: never overwrites an issued gif. Returns the
 *        pre-existing entry when a same-day rerun / concurrent writer
 *        got there first, so the caller can adopt that gif.
 *   pruneBefore(dateStr)                 -> number deleted
 *        DynamoDB relies on TTL instead (see below) and returns 0;
 *        window semantics do not depend on deletion timing because
 *        co-register only ever looks back RETURN_WINDOW_DAYS salts.
 *
 * ObjectStore — S3 raw/mart layers:
 *   putImmutable(key, body, contentType, metadata) -> {key, etag?}
 *        body is a Buffer or string and is stored byte-for-byte: the
 *        raw layer keeps the ingested original exactly as received
 *        (no parsing, normalization, or re-encoding); filename,
 *        content type, source URL, received-at and content hash ride
 *        along as metadata only. Fails with code 'ObjectExists' when
 *        the key already exists (S3 IfNoneMatch: '*'), which is what
 *        makes the raw layer append-only at the API level. Bucket
 *        policy / Object Lock can harden this further; see
 *        backend/README.md.
 *   getBytes(key)                        -> Buffer | null
 *   getText(key)                         -> string | null
 *
 * RunStore — ingestion run metadata (no plaintext, no raw rows):
 *   put(run)                             run = {runId, createdAt, ...}
 *   get(runId)                           -> run | null
 *   listRecent(limit)                    -> runs, newest first
 */
'use strict';

/* ---------- In-memory implementations ---------- */

class InMemoryCrosswalkStore {
  constructor() {
    this.kind = 'in-memory';
    this.map = new Map(); // namespace + '\0' + dailyHash -> {gif, date}
  }
  _key(namespace, dailyHash) { return namespace + '\u0000' + dailyHash; }
  async get(namespace, dailyHash) {
    return this.map.get(this._key(namespace, dailyHash)) || null;
  }
  async put(namespace, dailyHash, entry) {
    const key = this._key(namespace, dailyHash);
    const existing = this.map.get(key);
    if (existing) return existing;
    this.map.set(key, entry);
    return null;
  }
  async pruneBefore(dateStr) {
    let pruned = 0;
    for (const [key, entry] of this.map) {
      if (entry.date < dateStr) { this.map.delete(key); pruned++; }
    }
    return pruned;
  }
  get size() { return this.map.size; }
}

class InMemoryObjectStore {
  constructor() {
    this.kind = 'in-memory';
    this.map = new Map(); // key -> {body: Buffer, contentType, metadata}
  }
  async putImmutable(key, body, contentType, metadata) {
    if (this.map.has(key)) {
      const err = new Error('object already exists: ' + key);
      err.code = 'ObjectExists';
      throw err;
    }
    // Copy so later caller mutation cannot rewrite stored raw bytes.
    const buf = Buffer.isBuffer(body) ? Buffer.from(body) : Buffer.from(String(body), 'utf8');
    this.map.set(key, { body: buf, contentType, metadata: metadata || {} });
    return { key };
  }
  async getBytes(key) {
    const entry = this.map.get(key);
    return entry ? Buffer.from(entry.body) : null;
  }
  async getText(key) {
    const buf = await this.getBytes(key);
    return buf ? buf.toString('utf8') : null;
  }
}

class InMemoryRunStore {
  constructor() {
    this.kind = 'in-memory';
    this.map = new Map(); // runId -> run
  }
  async put(run) { this.map.set(run.runId, run); return run; }
  async get(runId) { return this.map.get(runId) || null; }
  async listRecent(limit) {
    return Array.from(this.map.values())
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, limit || 20);
  }
}

/* ---------- DynamoDB implementations (SDK v3, lazy) ---------- */

function dynamoDocumentClient(injected) {
  if (injected) return injected;
  const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
  return DynamoDBDocumentClient.from(new DynamoDBClient({}), {
    marshallOptions: { removeUndefinedValues: true }
  });
}

function docCommands() {
  return require('@aws-sdk/lib-dynamodb');
}

// Table: pk (S, namespace) + sk (S, daily_hash), attrs gif (S),
// date (S, YYYY-MM-DD), ttl (N, epoch seconds). Enable DynamoDB TTL on
// the ttl attribute: an entry dated D is last reachable by a lookup on
// D + RETURN_WINDOW_DAYS, so ttl = start of D + window + 1 day. TTL
// deletion can lag (up to ~48h per AWS docs); that only affects how
// long expired mappings physically remain, never correctness.
class DynamoCrosswalkStore {
  constructor(tableName, options) {
    options = options || {};
    this.kind = 'dynamodb';
    this.tableName = tableName;
    this.windowDays = options.windowDays || 7;
    this.client = dynamoDocumentClient(options.client);
    this.cmd = options.commands || docCommands();
  }
  _ttlFor(dateStr) {
    const d = Date.parse(dateStr + 'T00:00:00Z');
    return Math.floor((d + (this.windowDays + 1) * 86400000) / 1000);
  }
  async get(namespace, dailyHash) {
    const res = await this.client.send(new this.cmd.GetCommand({
      TableName: this.tableName,
      Key: { pk: namespace, sk: dailyHash },
      ConsistentRead: true
    }));
    if (!res.Item) return null;
    return { gif: res.Item.gif, date: res.Item.date };
  }
  async put(namespace, dailyHash, entry) {
    try {
      await this.client.send(new this.cmd.PutCommand({
        TableName: this.tableName,
        Item: {
          pk: namespace, sk: dailyHash,
          gif: entry.gif, date: entry.date, ttl: this._ttlFor(entry.date)
        },
        ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)'
      }));
      return null;
    } catch (err) {
      if (err && err.name === 'ConditionalCheckFailedException') {
        return this.get(namespace, dailyHash);
      }
      throw err;
    }
  }
  async pruneBefore() {
    // TTL owns expiry in DynamoDB; a Scan-based prune would cost more
    // than it saves at this scale. See class comment.
    return 0;
  }
}

// Table: pk (S, run_id). GSI "by_created": gpk (S, constant 'RUN') +
// gsk (S, created_at ISO). Listing is one Query on the GSI, newest
// first — no Scan. Run items hold metadata + stats only; raw rows and
// conformed rows live in S3, referenced by key.
class DynamoRunStore {
  constructor(tableName, options) {
    options = options || {};
    this.kind = 'dynamodb';
    this.tableName = tableName;
    this.indexName = options.indexName || 'by_created';
    this.client = dynamoDocumentClient(options.client);
    this.cmd = options.commands || docCommands();
  }
  async put(run) {
    await this.client.send(new this.cmd.PutCommand({
      TableName: this.tableName,
      Item: Object.assign({}, run, {
        pk: run.runId, gpk: 'RUN', gsk: run.createdAt
      }),
      ConditionExpression: 'attribute_not_exists(pk)'
    }));
    return run;
  }
  async get(runId) {
    const res = await this.client.send(new this.cmd.GetCommand({
      TableName: this.tableName, Key: { pk: runId }
    }));
    return res.Item ? stripKeys(res.Item) : null;
  }
  async listRecent(limit) {
    const res = await this.client.send(new this.cmd.QueryCommand({
      TableName: this.tableName,
      IndexName: this.indexName,
      KeyConditionExpression: 'gpk = :g',
      ExpressionAttributeValues: { ':g': 'RUN' },
      ScanIndexForward: false,
      Limit: limit || 20
    }));
    return (res.Items || []).map(stripKeys);
  }
}

function stripKeys(item) {
  const out = Object.assign({}, item);
  delete out.pk; delete out.gpk; delete out.gsk;
  return out;
}

/* ---------- S3 implementation (SDK v3, lazy) ---------- */

class S3ObjectStore {
  constructor(bucket, options) {
    options = options || {};
    this.kind = 's3';
    this.bucket = bucket;
    if (options.client) {
      this.client = options.client;
      this.cmd = options.commands;
    } else {
      const s3 = require('@aws-sdk/client-s3');
      this.client = new s3.S3Client({});
      this.cmd = s3;
    }
  }
  async putImmutable(key, body, contentType, metadata) {
    try {
      const res = await this.client.send(new this.cmd.PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body, // Buffer or string, stored byte-for-byte
        ContentType: contentType || 'application/octet-stream',
        Metadata: metadata || undefined,
        IfNoneMatch: '*', // create-only: raw layer is append-only
        ServerSideEncryption: 'AES256'
      }));
      return { key, etag: res.ETag };
    } catch (err) {
      if (err && (err.name === 'PreconditionFailed' ||
          (err.$metadata && err.$metadata.httpStatusCode === 412))) {
        const exists = new Error('object already exists: ' + key);
        exists.code = 'ObjectExists';
        throw exists;
      }
      throw err;
    }
  }
  async getBytes(key) {
    try {
      const res = await this.client.send(new this.cmd.GetObjectCommand({
        Bucket: this.bucket, Key: key
      }));
      return Buffer.from(await res.Body.transformToByteArray());
    } catch (err) {
      if (err && (err.name === 'NoSuchKey' ||
          (err.$metadata && err.$metadata.httpStatusCode === 404))) {
        return null;
      }
      throw err;
    }
  }
  async getText(key) {
    const buf = await this.getBytes(key);
    return buf ? buf.toString('utf8') : null;
  }
}

/* ---------- Factory from environment ---------- */

// Raw and mart are separate buckets on purpose: the raw bucket holds
// plaintext originals and is reachable only from the ingest path
// (write + reprocess read), while the mart bucket holds conformed
// rows/aggregates that the serve path reads. Separate buckets let
// bucket policies and IAM roles enforce that split; a shared bucket
// with prefixes cannot deny by prefix as cleanly. See
// backend/README.md and backend/iam/ for the policies.
//
// Returns { crosswalk, rawObjects, martObjects, runs, configured }.
// Anything not configured falls back to in-memory so local runs and
// tests work with zero setup; callers surface that in response meta
// instead of pretending.
function storesFromEnv(env, windowDays) {
  env = env || process.env;
  const configured = [];
  let crosswalk, rawObjects, martObjects, runs;
  if (env.CROSSWALK_TABLE) {
    crosswalk = new DynamoCrosswalkStore(env.CROSSWALK_TABLE, { windowDays });
    configured.push('crosswalk');
  } else {
    crosswalk = new InMemoryCrosswalkStore();
  }
  if (env.LAYERLINE_RAW_BUCKET) {
    rawObjects = new S3ObjectStore(env.LAYERLINE_RAW_BUCKET);
    configured.push('rawObjects');
  } else {
    rawObjects = new InMemoryObjectStore();
  }
  if (env.LAYERLINE_MART_BUCKET) {
    martObjects = new S3ObjectStore(env.LAYERLINE_MART_BUCKET);
    configured.push('martObjects');
  } else {
    martObjects = new InMemoryObjectStore();
  }
  if (env.RUNS_TABLE) {
    runs = new DynamoRunStore(env.RUNS_TABLE);
    configured.push('runs');
  } else {
    runs = new InMemoryRunStore();
  }
  return { crosswalk, rawObjects, martObjects, runs, configured };
}

module.exports = {
  InMemoryCrosswalkStore,
  InMemoryObjectStore,
  InMemoryRunStore,
  DynamoCrosswalkStore,
  DynamoRunStore,
  S3ObjectStore,
  storesFromEnv
};
