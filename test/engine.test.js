/* Node tests for the Layerline engine. Run: node test/engine.test.js */
'use strict';
const assert = require('assert');
const E = require('../engine.js');

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('ok - ' + name);
}

// Hash primitives against known vectors
check('sha256("abc") matches known vector', () => {
  assert.strictEqual(E.sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
check('hmac-sha256 matches known vector', () => {
  assert.strictEqual(
    E.hmacSha256Hex('key', 'The quick brown fox jumps over the lazy dog'),
    'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8');
});
check('daily hash rotates with salt but is deterministic', () => {
  assert.strictEqual(E.dailyHash(0, 1001), E.dailyHash(0, 1001));
  assert.notStrictEqual(E.dailyHash(0, 1001), E.dailyHash(1, 1001));
  assert.notStrictEqual(E.saltForDay(0), E.saltForDay(1));
});

// Full pipeline over sample data
const rows = E.generateSampleData();
const result = E.runPipeline(rows);

check('sample covers 14 days with raw rows', () => {
  assert.strictEqual(result.days.length, 14);
  assert.ok(result.stats.rawTotal > 200, 'rawTotal=' + result.stats.rawTotal);
});

check('persona A (daily) keeps the same gif all 14 days', () => {
  const gifs = result.days.map(d => d.personas.A.gif);
  assert.ok(gifs.every(g => g && g === gifs[0]), gifs.join(','));
});

check('persona B returns after 3 absent days with the same gif', () => {
  assert.strictEqual(result.days[6].personas.B.present, true);
  assert.strictEqual(result.days[6].personas.B.gif, result.days[0].personas.B.gif);
  assert.strictEqual(result.days[6].personas.B.kind, 'returning');
});

check('persona C returns after 10 absent days with a NEW gif (forgotten)', () => {
  assert.strictEqual(result.days[12].personas.C.present, true);
  assert.notStrictEqual(result.days[12].personas.C.gif, result.days[0].personas.C.gif);
  assert.strictEqual(result.days[12].personas.C.kind, 'new');
  // and the new gif is then stable
  assert.strictEqual(result.days[13].personas.C.gif, result.days[12].personas.C.gif);
});

check('conformed output carries no plaintext identifiers', () => {
  for (const r of result.conformed) {
    assert.ok(!('subject_id' in r) && !('name' in r) && !('phone' in r) &&
              !('birth_date' in r) && !('region_detail' in r), JSON.stringify(r));
    assert.ok(/^gif_[0-9a-f]{8}$/.test(r.gif));
    assert.ok(/^\d0s\+?$/.test(r.age_band) || r.age_band === 'unknown');
  }
});

check('generalization: birth_date -> age band, region_detail -> coarse', () => {
  assert.strictEqual(E.ageBand('1991-03-14'), '30s');
  assert.strictEqual(E.regionCoarse('서울특별시 강남구 역삼동'), '서울');
  assert.strictEqual(E.regionCoarse('경기도 성남시 분당구'), '경기');
});

check('quality rejects include duplicates and format errors with reasons', () => {
  const reasons = Object.keys(result.stats.rejectReasons);
  assert.ok(reasons.some(r => r.includes('duplicate')), reasons.join(';'));
  assert.ok(reasons.some(r => r.includes('missing subject_id')), reasons.join(';'));
  assert.ok(reasons.some(r => r.includes('invalid amount')), reasons.join(';'));
  assert.ok(reasons.some(r => r.includes('invalid timestamp')), reasons.join(';'));
  assert.strictEqual(result.stats.rawTotal,
    result.stats.conformedTotal + result.stats.rejectTotal);
});

check('crosswalk pruning deletes entries older than the window', () => {
  assert.ok(result.stats.prunedTotal > 0, 'prunedTotal=' + result.stats.prunedTotal);
});

// Idempotent rerun of the same day
check('re-running the same day reuses the same gif (idempotent)', () => {
  const state = E.createState();
  const dayRows = rows.filter(r => r.day === 0);
  const first = E.processDay(state, 0, dayRows);
  const sizeAfterFirst = state.crosswalk.size;
  const second = E.processDay(state, 0, dayRows);
  assert.strictEqual(state.crosswalk.size, sizeAfterFirst);
  // every row is now seen as duplicate, and no new gif was issued
  assert.strictEqual(second.conformed.length, 0);
  assert.ok(second.rejects.every(r => r.reason === 'duplicate row'));
  const reg = E.coRegister(state, 0, 1001);
  assert.strictEqual(reg.kind, 'existing');
  assert.strictEqual(reg.gif, first.registrations.subject_id[1001].gif);
});

check('window boundary: return on day+7 keeps gif, day+8 does not', () => {
  const s1 = E.createState();
  const g1 = E.coRegister(s1, 0, 5555).gif;
  assert.strictEqual(E.coRegister(s1, 7, 5555).gif, g1);
  const s2 = E.createState();
  const g2 = E.coRegister(s2, 0, 5555).gif;
  assert.notStrictEqual(E.coRegister(s2, 8, 5555).gif, g2);
});

// Ingestion helpers
check('parseDelimited handles CSV with quotes and TSV', () => {
  const csv = E.parseDelimited('subject_id,name,amount\n1001,"김,민준","₩12,000"\n1002,이서연,3000');
  assert.deepStrictEqual(csv.headers, ['subject_id', 'name', 'amount']);
  assert.strictEqual(csv.rows[0].name, '김,민준');
  const tsv = E.parseDelimited('a\tb\n1\t2');
  assert.strictEqual(tsv.rows[0].b, '2');
});
check('parseJSONTables finds array payload', () => {
  const t = E.parseJSONTables('{"data":[{"id":1,"email":"a@b.c"}]}');
  assert.deepStrictEqual(t.headers, ['id', 'email']);
  assert.strictEqual(t.rows[0].email, 'a@b.c');
});
check('classifyColumn suggests sensitivity by name pattern (EN/KO)', () => {
  assert.strictEqual(E.classifyColumn('phone_number').treatment, 'delete');
  assert.strictEqual(E.classifyColumn('전화번호').concept, 'ContactInfo');
  assert.strictEqual(E.classifyColumn('subject_id').treatment, 'tokenize');
  assert.strictEqual(E.classifyColumn('birth_date').sensitivity, 'quasi');
  assert.strictEqual(E.classifyColumn('amount').concept, 'MonetaryAmount');
  assert.strictEqual(E.classifyColumn('created_at').concept, 'EventTime');
  assert.strictEqual(E.classifyColumn('something_else').treatment, 'review');
});

check('classifyColumn avoids substring false positives', () => {
  assert.strictEqual(E.classifyColumn('message').treatment, 'review');
  assert.strictEqual(E.classifyColumn('hotel').treatment, 'review');
  assert.strictEqual(E.classifyColumn('candidate').treatment, 'review');
  assert.strictEqual(E.classifyColumn('electricity').treatment, 'review');
  assert.strictEqual(E.classifyColumn('username').treatment, 'tokenize');
  assert.strictEqual(E.classifyColumn('age_band').sensitivity, 'quasi');
  assert.strictEqual(E.classifyColumn('event_date').concept, 'EventTime');
});

check('duplicate/empty headers do not overwrite columns', () => {
  const t = E.parseDelimited('a,a,,__proto__\n1,2,3,4');
  assert.deepStrictEqual(t.headers, ['a', 'a_2', 'col_3', '__proto___col']);
  assert.strictEqual(t.rows[0].a, '1');
  assert.strictEqual(t.rows[0].a_2, '2');
});

check('non-finite amounts and implausible ages are rejected/unknown', () => {
  assert.strictEqual(E.parseAmount(NaN), null);
  assert.strictEqual(E.parseAmount(Infinity), null);
  assert.strictEqual(E.ageBand('2099-01-01'), 'unknown');
  assert.strictEqual(E.ageBand('1800-01-01'), 'unknown');
});

check('invalid subject_id types and missing event_type are handled', () => {
  const state = E.createState();
  const res = E.processDay(state, 0, [
    { subject_id: { id: 1 }, event_type: 'login', amount: 0, event_at: '2026-12-01T09:00' },
    { subject_id: 42, amount: 0, event_at: '2026-12-01T09:00' },
    { subject_id: ' 42 ', event_type: ' ', amount: '0', event_at: '2026/12/01 09:00' }
  ]);
  assert.strictEqual(res.rejects.length, 2);
  assert.strictEqual(res.rejects[0].reason, 'invalid subject_id');
  assert.strictEqual(res.rejects[1].reason, 'duplicate row');
  assert.strictEqual(res.conformed[0].event_type, 'unknown');
});

check('gifHue and martLayout are shared and consistent', () => {
  assert.strictEqual(E.gifHue('gif_12345678'), E.gifHue('gif_12345678'));
  assert.ok(E.gifHue('gif_12345678') >= 0 && E.gifHue('gif_12345678') < 360);
  const layout = E.martLayout(result.conformed);
  const mart = E.martAggregates(result.conformed);
  assert.deepStrictEqual(layout.cellTotals, mart.byAgeRegion);
  const cellSum = Object.values(layout.cellTotals).reduce((a, b) => a + b, 0);
  assert.strictEqual(cellSum, result.stats.conformedTotal);
  assert.ok(layout.maxCell > 0);
});

check('parser and classifier edge cases', () => {
  // Mid-field quote is literal, not a quote opener.
  assert.deepStrictEqual(E.parseDelimited('a,b\nx"y,z').rows[0], { a: 'x"y', b: 'z' });
  assert.throws(() => E.parseJSONTables('[1,2,3]'), /no objects/);
  assert.strictEqual(E.classifyColumn('주민등록번호').treatment, 'delete');
  assert.strictEqual(E.classifyColumn('계좌번호').sensitivity, 'identifier');
});

// Subject-key generalization: subject_id is one case, not the design.
check('composite subject key: same combination keeps gif, different part differs', () => {
  const state = E.createState();
  const spec = { name: 'phone+birth', columns: ['phone', 'birth_date'], target: 'gif' };
  const v1 = E.subjectKeyValue({ phone: '010-1', birth_date: '1990-01-01' }, spec).value;
  const v2 = E.subjectKeyValue({ phone: '010-1', birth_date: '1991-01-01' }, spec).value;
  const g1 = E.coRegister(state, 0, v1, spec.name).gif;
  assert.strictEqual(E.coRegister(state, 3, v1, spec.name).gif, g1); // within window
  assert.notStrictEqual(E.coRegister(state, 3, v2, spec.name).gif, g1);
  assert.strictEqual(
    E.subjectKeyValue({ phone: '', birth_date: '1990-01-01' }, spec).error,
    'missing phone');
});

check('namespace separation: same value, two subject keys, different gifs', () => {
  const state = E.createState();
  const a = E.coRegister(state, 0, '1234', 'subject_id');
  const b = E.coRegister(state, 0, '1234', 'bike_id');
  assert.notStrictEqual(a.gif, b.gif);
  assert.notStrictEqual(a.hash, b.hash);
  assert.strictEqual(E.crosswalkFor(state, 'subject_id').size, 1);
  assert.strictEqual(E.crosswalkFor(state, 'bike_id').size, 1);
  // Each namespace still bridges its own window independently.
  assert.strictEqual(E.coRegister(state, 5, '1234', 'bike_id').gif, b.gif);
  assert.notStrictEqual(E.coRegister(state, 20, '1234', 'subject_id').gif, a.gif);
});

check('subject key spec validation rejects duplicate names/targets', () => {
  assert.throws(() => E.normalizeSubjectKeys([
    { columns: ['a'] }, { columns: ['a'] }]), /Duplicate subject key/);
  assert.throws(() => E.normalizeSubjectKeys([
    { name: 'x', columns: ['a'], target: 't' },
    { name: 'y', columns: ['b'], target: 't' }]), /Duplicate subject key target/);
  assert.deepStrictEqual(
    E.normalizeSubjectKeys(['bike_id'])[0],
    { name: 'bike_id', columns: ['bike_id'], target: 'bike_id_token', issueToken: null });
});

check('ingested pipeline: any identifier column can be the subject key', () => {
  const headers = ['bike_id', 'rider_name', 'birth_date', 'region', 'amount', 'rented_at', 'memo'];
  const rowsIn = [
    { bike_id: 'B-1', rider_name: '김민준', birth_date: '1991-03-14', region: '서울특별시 강남구', amount: '₩1,000', rented_at: '2026-12-01 09:00', memo: 'x' },
    { bike_id: 'B-1', rider_name: '김민준', birth_date: '1991-03-14', region: '서울특별시 강남구', amount: '1000', rented_at: '2026-12-04 09:00', memo: 'y' },
    { bike_id: 'B-1', rider_name: '김민준', birth_date: '1991-03-14', region: '서울특별시 강남구', amount: '1000', rented_at: '2026-12-20 09:00', memo: 'z' },
    { bike_id: '', rider_name: '미상', birth_date: '1990-01-01', region: '부산광역시 해운대구', amount: '1000', rented_at: '2026-12-20 10:00', memo: '' }
  ];
  const out = E.runIngestedPipeline(headers, rowsIn, {
    subjectKeys: [{ name: 'bike_id', columns: ['bike_id'], target: 'bike_token' }]
  });
  assert.strictEqual(out.stats.conformedTotal, 3);
  assert.strictEqual(out.stats.rejectTotal, 1);
  assert.ok(out.stats.rejectReasons['missing bike_id']);
  // Returns within 7 days: same token. After 16 days: forgotten, new token.
  assert.strictEqual(out.conformed[0].bike_token, out.conformed[1].bike_token);
  assert.notStrictEqual(out.conformed[2].bike_token, out.conformed[0].bike_token);
  assert.strictEqual(out.stats.subjectKeys[0].distinctTokens, 2);
  assert.strictEqual(out.stats.dateColumn, 'rented_at');
  assert.strictEqual(out.stats.singleBatch, false);
  for (const r of out.conformed) {
    assert.ok(!('bike_id' in r) && !('rider_name' in r) && !('birth_date' in r) &&
              !('memo' in r), JSON.stringify(r)); // delete + review-held
    assert.strictEqual(r.age_band, '30s');
    assert.strictEqual(r.region_coarse, '서울');
    assert.strictEqual(r.amount, 1000);
  }
  assert.deepStrictEqual(out.stats.heldColumns, ['memo']);
});

check('ingested pipeline: default subject keys from tokenize policy, single batch', () => {
  const headers = ['user_id', 'device_id', 'email', 'score'];
  const rowsIn = [
    { user_id: '42', device_id: '42', email: 'a@b.c', score: '7' },
    { user_id: '42', device_id: '42', email: 'a@b.c', score: '9' }
  ];
  const out = E.runIngestedPipeline(headers, rowsIn);
  assert.strictEqual(out.stats.singleBatch, true);
  assert.strictEqual(out.stats.conformedTotal, 2);
  // Same plaintext '42' under two namespaces -> different tokens,
  // stable across rows within the batch.
  assert.notStrictEqual(out.conformed[0].user_id_token, out.conformed[0].device_id_token);
  assert.strictEqual(out.conformed[0].user_id_token, out.conformed[1].user_id_token);
  assert.ok(!('email' in out.conformed[0]));
  assert.deepStrictEqual(out.stats.heldColumns, ['score']);
});

check('ingested pipeline: composite key chosen at run time', () => {
  const headers = ['phone', 'birth_date', 'event_type', 'event_at'];
  const rowsIn = [
    { phone: '010-1', birth_date: '1990-01-01', event_type: 'Login', event_at: '2026-12-01' },
    { phone: '010-1', birth_date: '1990-01-01', event_type: 'view', event_at: '2026-12-03' },
    { phone: '010-1', birth_date: '1992-01-01', event_type: 'view', event_at: '2026-12-03' }
  ];
  const out = E.runIngestedPipeline(headers, rowsIn, {
    subjectKeys: [{ name: 'phone+birth_date', columns: ['phone', 'birth_date'],
      target: 'subject_token' }]
  });
  assert.strictEqual(out.stats.conformedTotal, 3);
  assert.strictEqual(out.conformed[0].subject_token, out.conformed[1].subject_token);
  assert.notStrictEqual(out.conformed[2].subject_token, out.conformed[0].subject_token);
  assert.ok(!('phone' in out.conformed[0]) && !('birth_date' in out.conformed[0]));
  assert.strictEqual(out.conformed[0].event_type, 'login');
});

console.log('\nAll ' + passed + ' checks passed.');
console.log('stats:', JSON.stringify(result.stats));
