/* Node tests for the storage API Lambda. No AWS, no network:
 * in-memory store adapters + env master secret. Covers raw byte
 * identity, crosswalk persistence across runs, window forgetting,
 * reprocess from stored original, mode separation (serve path has
 * no raw access), and input validation.
 * Run: node backend/api/api.test.js
 */
'use strict';
const assert = require('assert');
const crypto = require('crypto');
const { createHandler } = require('./index');
const stores = require('../shared/stores');
const engine = require('../../engine.js');

let passed = 0;
async function checkAsync(name, fn) {
  await fn();
  passed++;
  console.log('ok - ' + name);
}

function makeStores() {
  return {
    crosswalk: new stores.InMemoryCrosswalkStore(),
    rawObjects: new stores.InMemoryObjectStore(),
    martObjects: new stores.InMemoryObjectStore(),
    runs: new stores.InMemoryRunStore(),
    configured: []
  };
}

const ENV = { LAYERLINE_MASTER_SECRET: 'test-master-secret' };

function evt(method, path, body, query) {
  return {
    httpMethod: method,
    rawPath: path,
    queryStringParameters: query || {},
    body: body === undefined ? '' : JSON.stringify(body)
  };
}

// Deliberately awkward original: BOM-less but with CRLF, trailing
// spaces, a quoted comma, Korean text, and no trailing newline.
// Byte identity must survive all of it.
const RAW_CSV =
  'subject_id,name,phone,birth_date,region_detail,event_type,amount,event_at\r\n' +
  '1001,홍길동,010-1111-2222,1991-03-14,"서울특별시 강남구, 역삼동",purchase,12000,2026-12-01T10:00:00+09:00\r\n' +
  '1002,김철수,010-3333-4444,1985-07-02,부산광역시 해운대구,view,0,2026-12-01T11:00:00+09:00';

(async () => {
  await checkAsync('ingest stores original byte-for-byte; mart has no plaintext', async () => {
    const st = makeStores();
    const handler = createHandler({ stores: st, env: ENV, mode: 'all' });
    const res = await handler(evt('POST', '/ingest', {
      rawText: RAW_CSV, filename: 'members.csv',
      contentType: 'text/csv', source: 'test-upload',
      subjectKeys: [{ name: 'subject_id', columns: ['subject_id'], target: 'gif' }]
    }));
    assert.strictEqual(res.statusCode, 201, res.body);
    const body = JSON.parse(res.body);
    assert.strictEqual(body.run.stats.conformedTotal, 2);
    assert.strictEqual(body.run.filename, 'members.csv');
    assert.ok(!('rawKey' in body.run), 'serve view must not expose raw key');
    const expectedHash = crypto.createHash('sha256')
      .update(Buffer.from(RAW_CSV, 'utf8')).digest('hex');
    assert.strictEqual(body.run.rawSha256, expectedHash);
    assert.strictEqual(body.run.rawBytes, Buffer.byteLength(RAW_CSV, 'utf8'));

    // Stored original is byte-identical to what was sent.
    const rawKeys = Array.from(st.rawObjects.map.keys())
      .filter((k) => k.startsWith('raw/'));
    assert.strictEqual(rawKeys.length, 1);
    const stored = await st.rawObjects.getBytes(rawKeys[0]);
    assert.ok(stored.equals(Buffer.from(RAW_CSV, 'utf8')),
      'raw object bytes differ from submitted original');

    // Conformed/mart layer: tokens only, no plaintext identifiers.
    const conformedText = await st.martObjects.getText(body.run.conformedKey);
    assert.ok(!conformedText.includes('홍길동'));
    assert.ok(!conformedText.includes('010-1111'));
    assert.ok(!conformedText.includes('"1001"'));
    const conformed = JSON.parse(conformedText);
    assert.ok(conformed[0].gif.startsWith('gif_'));
    assert.strictEqual(conformed[0].age_band, '30s');

    // Immutability: same key cannot be overwritten.
    await assert.rejects(
      st.rawObjects.putImmutable(rawKeys[0], 'tampered'),
      (err) => err.code === 'ObjectExists');
    const after = await st.rawObjects.getBytes(rawKeys[0]);
    assert.ok(after.equals(Buffer.from(RAW_CSV, 'utf8')));
  });

  await checkAsync('rawBase64 preserves non-UTF8 bytes exactly', async () => {
    const st = makeStores();
    const handler = createHandler({ stores: st, env: ENV, mode: 'all' });
    // EUC-KR-ish bytes + invalid UTF-8 sequences around a CSV payload
    // supplied as parsed rows (original preserved regardless).
    const original = Buffer.concat([
      Buffer.from([0xC7, 0xD1, 0xB1, 0xB9, 0x00, 0xFF, 0xFE]),
      Buffer.from('\nsubject_id,event_at\n7,2026-12-01\n', 'utf8')
    ]);
    const res = await handler(evt('POST', '/ingest', {
      rawBase64: original.toString('base64'),
      filename: 'legacy.bin', contentType: 'application/octet-stream',
      headers: ['subject_id', 'event_at'],
      rows: [{ subject_id: '7', event_at: '2026-12-01' }],
      subjectKeys: [{ name: 'subject_id', columns: ['subject_id'], target: 'gif' }]
    }));
    assert.strictEqual(res.statusCode, 201, res.body);
    const rawKey = Array.from(st.rawObjects.map.keys())
      .find((k) => k.startsWith('raw/'));
    const stored = await st.rawObjects.getBytes(rawKey);
    assert.ok(stored.equals(original), 'binary original not preserved');
  });

  await checkAsync('crosswalk persists across runs; window expiry forgets', async () => {
    const st = makeStores();
    const handler = createHandler({ stores: st, env: ENV, mode: 'all' });
    const csvFor = (date) =>
      'subject_id,name,event_type,amount,event_at\n' +
      '1001,홍길동,purchase,100,' + date + 'T10:00:00+09:00\n';
    const ingest = async (date) => {
      const res = await handler(evt('POST', '/ingest', {
        rawText: csvFor(date), contentType: 'text/csv',
        subjectKeys: [{ name: 'subject_id', columns: ['subject_id'], target: 'gif' }]
      }));
      assert.strictEqual(res.statusCode, 201, res.body);
      return JSON.parse(res.body);
    };
    const d0 = await ingest('2026-12-01');
    const gif0 = d0.conformedPreview[0].gif;
    // A brand-new handler instance (cold start) sharing the store:
    // persistence comes from the store, not process memory of tokens.
    const handler2 = createHandler({ stores: st, env: ENV, mode: 'all' });
    const res7 = await handler2(evt('POST', '/ingest', {
      rawText: csvFor('2026-12-08'), contentType: 'text/csv',
      subjectKeys: [{ name: 'subject_id', columns: ['subject_id'], target: 'gif' }]
    }));
    const d7 = JSON.parse(res7.body);
    assert.strictEqual(d7.conformedPreview[0].gif, gif0,
      'return on day +7 must reuse the token');
    assert.strictEqual(d7.run.stats.registrations.returning, 1);

    // Fresh store: day +8 is outside the window -> new token.
    const st2 = makeStores();
    const h2 = createHandler({ stores: st2, env: ENV, mode: 'all' });
    const first = JSON.parse((await h2(evt('POST', '/ingest', {
      rawText: csvFor('2026-12-01'), contentType: 'text/csv',
      subjectKeys: [{ name: 'subject_id', columns: ['subject_id'], target: 'gif' }]
    }))).body);
    const d8 = JSON.parse((await h2(evt('POST', '/ingest', {
      rawText: csvFor('2026-12-09'), contentType: 'text/csv',
      subjectKeys: [{ name: 'subject_id', columns: ['subject_id'], target: 'gif' }]
    }))).body);
    assert.notStrictEqual(d8.conformedPreview[0].gif,
      first.conformedPreview[0].gif);
    assert.strictEqual(d8.run.stats.registrations.new, 1);
  });

  await checkAsync('runs list/detail serve mart only; reprocess re-derives', async () => {
    const st = makeStores();
    const handler = createHandler({ stores: st, env: ENV, mode: 'all' });
    const created = JSON.parse((await handler(evt('POST', '/ingest', {
      rawText: RAW_CSV, filename: 'members.csv', contentType: 'text/csv',
      subjectKeys: [{ name: 'subject_id', columns: ['subject_id'], target: 'gif' }]
    }))).body);
    const runId = created.run.runId;

    const list = JSON.parse((await handler(evt('GET', '/runs'))).body);
    assert.strictEqual(list.runs.length, 1);
    assert.strictEqual(list.runs[0].runId, runId);

    const detailRes = await handler(evt('GET', '/runs/' + runId));
    assert.strictEqual(detailRes.statusCode, 200);
    assert.ok(!detailRes.body.includes('홍길동'), 'detail leaked plaintext');
    assert.ok(!detailRes.body.includes('010-1111'));
    const detail = JSON.parse(detailRes.body);
    assert.strictEqual(detail.aggregate.stats.conformedTotal, 2);
    assert.strictEqual(detail.conformedPreview.length, 2);

    // Reprocess with a different policy: same original, new run,
    // parent linked, raw object count unchanged.
    const rawCountBefore = Array.from(st.rawObjects.map.keys())
      .filter((k) => k.startsWith('raw/')).length;
    const reRes = await handler(evt('POST', '/runs/' + runId + '/reprocess', {
      columnPolicies: { region_detail: { treatment: 'delete' } }
    }));
    assert.strictEqual(reRes.statusCode, 201, reRes.body);
    const re = JSON.parse(reRes.body);
    assert.strictEqual(re.run.parentRunId, runId);
    assert.notStrictEqual(re.run.runId, runId);
    assert.strictEqual(re.run.rawSha256, created.run.rawSha256);
    assert.ok(!('region_coarse' in re.conformedPreview[0]));
    const rawCountAfter = Array.from(st.rawObjects.map.keys())
      .filter((k) => k.startsWith('raw/')).length;
    assert.strictEqual(rawCountAfter, rawCountBefore,
      'reprocess must not rewrite the original');

    const missing = await handler(evt('GET', '/runs/nope'));
    assert.strictEqual(missing.statusCode, 404);
  });

  await checkAsync('mode separation: serve cannot ingest or touch raw', async () => {
    const st = makeStores();
    const ingest = createHandler({ stores: st, env: ENV, mode: 'ingest' });
    const created = JSON.parse((await ingest(evt('POST', '/ingest', {
      rawText: RAW_CSV, contentType: 'text/csv',
      subjectKeys: [{ name: 'subject_id', columns: ['subject_id'], target: 'gif' }]
    }))).body);

    // Spy: serve handler must never read the raw store.
    let rawReads = 0;
    const origGetBytes = st.rawObjects.getBytes.bind(st.rawObjects);
    const origGetText = st.rawObjects.getText.bind(st.rawObjects);
    st.rawObjects.getBytes = async (...a) => { rawReads++; return origGetBytes(...a); };
    st.rawObjects.getText = async (...a) => { rawReads++; return origGetText(...a); };

    const serve = createHandler({ stores: st, env: ENV, mode: 'serve' });
    const detail = await serve(evt('GET', '/runs/' + created.run.runId));
    assert.strictEqual(detail.statusCode, 200);
    assert.ok(!detail.body.includes('홍길동'));
    assert.strictEqual(rawReads, 0, 'serve path read the raw store');

    const post = await serve(evt('POST', '/ingest', { rawText: RAW_CSV }));
    assert.strictEqual(post.statusCode, 403);
    const repro = await serve(evt('POST',
      '/runs/' + created.run.runId + '/reprocess', {}));
    assert.strictEqual(repro.statusCode, 403);
    assert.strictEqual(rawReads, 0);

    const getOnIngest = await ingest(evt('GET', '/runs'));
    assert.strictEqual(getOnIngest.statusCode, 403);
  });

  await checkAsync('validation: missing raw, bad policies, no secret', async () => {
    const st = makeStores();
    const handler = createHandler({ stores: st, env: ENV, mode: 'all' });
    const noRaw = await handler(evt('POST', '/ingest', {
      headers: ['a'], rows: [{ a: '1' }]
    }));
    assert.strictEqual(noRaw.statusCode, 400);
    assert.strictEqual(JSON.parse(noRaw.body).code, 'MISSING_RAW');

    const badPolicy = await handler(evt('POST', '/ingest', {
      rawText: 'a,b\n1,2\n',
      columnPolicies: { a: { treatment: 'exec', transform: 'x' } }
    }));
    assert.strictEqual(badPolicy.statusCode, 400);

    const badKeys = await handler(evt('POST', '/ingest', {
      rawText: 'a,b\n1,2\n', subjectKeys: [{ columns: [] }]
    }));
    assert.strictEqual(badKeys.statusCode, 400);

    // No master secret and demo salt not allowed: refuse to store.
    const noSecret = createHandler({ stores: makeStores(), env: {}, mode: 'all' });
    const refused = await noSecret(evt('POST', '/ingest', {
      rawText: RAW_CSV, contentType: 'text/csv'
    }));
    assert.strictEqual(refused.statusCode, 503);
    assert.strictEqual(JSON.parse(refused.body).code, 'SECRET_NOT_CONFIGURED');

    const unknown = await handler(evt('DELETE', '/runs'));
    assert.strictEqual(unknown.statusCode, 404);
    const options = await handler(evt('OPTIONS', '/ingest'));
    assert.strictEqual(options.statusCode, 204);
    assert.strictEqual(options.headers['Access-Control-Allow-Origin'],
      'https://layerline.amplify.app');
  });

  await checkAsync('generic ingest matches engine stats on same table', async () => {
    // Server pipeline vs browser engine: same conformed/reject counts
    // and held columns (token values differ by design).
    const headers = ['subject_id', 'name', 'phone', 'birth_date',
      'region_detail', 'event_type', 'amount', 'event_at', 'memo'];
    const rows = [
      { subject_id: '1', name: '가', phone: '010', birth_date: '1990-01-01',
        region_detail: '서울특별시 강남구', event_type: 'Purchase',
        amount: '₩12,000', event_at: '2026-12-01T10:00:00+09:00', memo: 'x' },
      { subject_id: '1', name: '가', phone: '010', birth_date: '1990-01-01',
        region_detail: '서울특별시 강남구', event_type: 'Purchase',
        amount: '₩12,000', event_at: '2026-12-01T10:00:00+09:00', memo: 'x' },
      { subject_id: '', name: '나', phone: '010', birth_date: '1990-01-01',
        region_detail: '서울특별시 강남구', event_type: 'view',
        amount: '0', event_at: '2026-12-01T10:00:00+09:00', memo: 'y' }
    ];
    const browser = engine.runIngestedPipeline(headers, rows, {
      subjectKeys: [{ name: 'subject_id', columns: ['subject_id'], target: 'gif' }]
    });
    const st = makeStores();
    const handler = createHandler({ stores: st, env: ENV, mode: 'all' });
    const res = await handler(evt('POST', '/ingest', {
      rawText: 'placeholder-original', headers, rows,
      subjectKeys: [{ name: 'subject_id', columns: ['subject_id'], target: 'gif' }]
    }));
    assert.strictEqual(res.statusCode, 201, res.body);
    const body = JSON.parse(res.body);
    assert.strictEqual(body.run.stats.conformedTotal, browser.stats.conformedTotal);
    assert.strictEqual(body.run.stats.rejectTotal, browser.stats.rejectTotal);
    assert.deepStrictEqual(body.run.stats.heldColumns, browser.stats.heldColumns);
    assert.deepStrictEqual(body.rejects.map((r) => r.reason),
      browser.rejects.map((r) => r.reason));
    assert.ok(!JSON.stringify(body).includes('"memo"') ||
      body.run.stats.heldColumns.includes('memo'));
  });

  await checkAsync('dynamo/s3 adapters: conditional put, TTL, IfNoneMatch', async () => {
    // Fake SDK clients capture commands; no AWS involved.
    const sent = [];
    const items = new Map();
    class Cmd { constructor(input) { this.input = input; } }
    const commands = {
      GetCommand: class extends Cmd {},
      PutCommand: class extends Cmd {},
      QueryCommand: class extends Cmd {}
    };
    const client = {
      async send(cmd) {
        sent.push(cmd);
        if (cmd instanceof commands.GetCommand) {
          const item = items.get(cmd.input.Key.pk + '|' + cmd.input.Key.sk);
          return item ? { Item: item } : {};
        }
        if (cmd instanceof commands.PutCommand) {
          const key = cmd.input.Item.pk + '|' + cmd.input.Item.sk;
          if (items.has(key)) {
            const err = new Error('conditional failed');
            err.name = 'ConditionalCheckFailedException';
            throw err;
          }
          items.set(key, cmd.input.Item);
          return {};
        }
        return {};
      }
    };
    const crosswalk = new stores.DynamoCrosswalkStore('layerline-crosswalk', {
      client, commands, windowDays: 7
    });
    assert.strictEqual(await crosswalk.put('subject_id', 'hash1',
      { gif: 'gif_a', date: '2026-12-01' }), null);
    const raced = await crosswalk.put('subject_id', 'hash1',
      { gif: 'gif_b', date: '2026-12-01' });
    assert.strictEqual(raced.gif, 'gif_a', 'conditional put must not overwrite');
    const putCmd = sent.find((c) => c instanceof commands.PutCommand);
    assert.ok(putCmd.input.ConditionExpression.includes('attribute_not_exists'));
    // TTL = start of date + window + 1 day.
    assert.strictEqual(putCmd.input.Item.ttl,
      Math.floor(Date.parse('2026-12-09T00:00:00Z') / 1000));
    assert.deepStrictEqual(await crosswalk.get('subject_id', 'hash1'),
      { gif: 'gif_a', date: '2026-12-01' });
    assert.strictEqual(await crosswalk.get('bike_id', 'hash1'), null,
      'namespaces are separate partitions');

    const s3Sent = [];
    class S3Cmd { constructor(input) { this.input = input; } }
    const s3 = new stores.S3ObjectStore('layerline-raw', {
      client: {
        async send(cmd) {
          s3Sent.push(cmd);
          if (cmd.input.Key === 'raw/exists') {
            const err = new Error('precondition');
            err.name = 'PreconditionFailed';
            err.$metadata = { httpStatusCode: 412 };
            throw err;
          }
          return { ETag: '"abc"' };
        }
      },
      commands: { PutObjectCommand: S3Cmd, GetObjectCommand: S3Cmd }
    });
    await s3.putImmutable('raw/new', Buffer.from('bytes'),
      'text/csv', { sha256: 'x' });
    assert.strictEqual(s3Sent[0].input.IfNoneMatch, '*');
    assert.strictEqual(s3Sent[0].input.ServerSideEncryption, 'AES256');
    await assert.rejects(s3.putImmutable('raw/exists', 'x'),
      (err) => err.code === 'ObjectExists');
  });

  await checkAsync('rate limit: writes capped per IP, 429 + Retry-After', async () => {
    const env = Object.assign({}, ENV, {
      RATE_LIMIT_WRITE_MAX: '2', RATE_LIMIT_READ_MAX: '3',
      RATE_LIMIT_WINDOW_MS: '60000'
    });
    const handler = createHandler({ stores: makeStores(), env, mode: 'all' });
    const from = (ip) => ({
      httpMethod: 'POST', rawPath: '/ingest', queryStringParameters: {},
      requestContext: { http: { method: 'POST', sourceIp: ip } },
      body: JSON.stringify({ rawText: 'a,b\n1,2\n', contentType: 'text/csv' })
    });
    assert.strictEqual((await handler(from('1.2.3.4'))).statusCode, 201);
    assert.strictEqual((await handler(from('1.2.3.4'))).statusCode, 201);
    const blocked = await handler(from('1.2.3.4'));
    assert.strictEqual(blocked.statusCode, 429, blocked.body);
    assert.strictEqual(JSON.parse(blocked.body).code, 'RATE_LIMITED');
    assert.ok(Number(blocked.headers['Retry-After']) >= 1);
    // A different IP is unaffected; reads have their own budget.
    assert.strictEqual((await handler(from('5.6.7.8'))).statusCode, 201);
    const read = {
      httpMethod: 'GET', rawPath: '/runs', queryStringParameters: {},
      requestContext: { http: { method: 'GET', sourceIp: '1.2.3.4' } },
      body: ''
    };
    assert.strictEqual((await handler(read)).statusCode, 200);
  });

  await checkAsync('rate limit: window resets after expiry', async () => {
    let t = 1000000;
    const env = Object.assign({}, ENV, {
      RATE_LIMIT_WRITE_MAX: '1', RATE_LIMIT_WINDOW_MS: '1000'
    });
    const handler = createHandler({
      stores: makeStores(), env, mode: 'all', now: () => t
    });
    const post = () => handler({
      httpMethod: 'POST', rawPath: '/ingest', queryStringParameters: {},
      requestContext: { http: { method: 'POST', sourceIp: '9.9.9.9' } },
      body: JSON.stringify({ rawText: 'a,b\n1,2\n', contentType: 'text/csv' })
    });
    assert.strictEqual((await post()).statusCode, 201);
    assert.strictEqual((await post()).statusCode, 429);
    t += 1001;
    assert.strictEqual((await post()).statusCode, 201);
  });

  console.log('\nAll ' + passed + ' checks passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
