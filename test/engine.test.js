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
    assert.ok(!('member_key' in r) && !('name' in r) && !('phone' in r) &&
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
  assert.ok(reasons.some(r => r.includes('missing member_key')), reasons.join(';'));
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
  assert.strictEqual(reg.gif, first.registrations[1001].gif);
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
  const csv = E.parseDelimited('member_key,name,amount\n1001,"김,민준","₩12,000"\n1002,이서연,3000');
  assert.deepStrictEqual(csv.headers, ['member_key', 'name', 'amount']);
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
  assert.strictEqual(E.classifyColumn('member_key').treatment, 'tokenize');
  assert.strictEqual(E.classifyColumn('birth_date').sensitivity, 'quasi');
  assert.strictEqual(E.classifyColumn('amount').concept, 'MonetaryAmount');
  assert.strictEqual(E.classifyColumn('created_at').concept, 'EventTime');
  assert.strictEqual(E.classifyColumn('something_else').treatment, 'review');
});

console.log('\nAll ' + passed + ' checks passed.');
console.log('stats:', JSON.stringify(result.stats));
