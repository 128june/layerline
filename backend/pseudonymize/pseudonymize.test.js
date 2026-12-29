/* Node tests for the pseudonymize Lambda skeleton. No AWS, no network:
 * the in-memory crosswalk and demo salt path are exercised directly.
 * Run: node backend/pseudonymize/pseudonymize.test.js
 */
'use strict';
const assert = require('assert');
const { handler, _internals } = require('./index');

let passed = 0;
async function checkAsync(name, fn) {
  await fn();
  passed++;
  console.log('ok - ' + name);
}

function row(memberKey, eventAt) {
  return {
    member_key: memberKey, name: '홍길동', phone: '010-0000-0000',
    birth_date: '1991-03-14', region_detail: '서울특별시 강남구 역삼동',
    event_type: 'purchase', amount: 12000, event_at: eventAt
  };
}

(async () => {
  await checkAsync('conformed output carries no plaintext; rejects carry no row', async () => {
    const store = new _internals.InMemoryCrosswalkStore();
    const res = await _internals.processRows(
      [row(1001, '2026-12-01T10:00:00+09:00'),
       row('', '2026-12-01T10:00:00+09:00'),
       row({ nested: true }, '2026-12-01T10:00:00+09:00')],
      '2026-12-01', null, store);
    assert.strictEqual(res.conformed.length, 1);
    const out = res.conformed[0];
    assert.ok(!('member_key' in out) && !('name' in out) && !('phone' in out));
    assert.strictEqual(out.age_band, '30s');
    assert.strictEqual(out.region_coarse, '서울');
    assert.deepStrictEqual(res.rejects, [
      { index: 1, reason: 'missing member_key' },
      { index: 2, reason: 'invalid member_key' }
    ]);
  });

  await checkAsync('return inside window reuses gif; outside window is forgotten', async () => {
    const store = new _internals.InMemoryCrosswalkStore();
    const d0 = await _internals.processRows(
      [row(1001, '2026-12-01T10:00:00+09:00')], '2026-12-01', null, store);
    const d7 = await _internals.processRows(
      [row(1001, '2026-12-08T10:00:00+09:00')], '2026-12-08', null, store);
    assert.strictEqual(d7.conformed[0].gif, d0.conformed[0].gif);
    assert.strictEqual(d7.stats.registrations.returning, 1);

    const store2 = new _internals.InMemoryCrosswalkStore();
    const first = await _internals.processRows(
      [row(1001, '2026-12-01T10:00:00+09:00')], '2026-12-01', null, store2);
    const d8 = await _internals.processRows(
      [row(1001, '2026-12-09T10:00:00+09:00')], '2026-12-09', null, store2);
    assert.notStrictEqual(d8.conformed[0].gif, first.conformed[0].gif);
    assert.strictEqual(d8.stats.registrations.new, 1);
  });

  await checkAsync('same-day rerun is existing; formatting variants are duplicates', async () => {
    const store = new _internals.InMemoryCrosswalkStore();
    const a = row(1001, '2026-12-01T10:00:00+09:00');
    const b = Object.assign({}, a, { event_type: ' PURCHASE ', amount: '₩12,000' });
    const res = await _internals.processRows([a, b], '2026-12-01', null, store);
    assert.strictEqual(res.conformed.length, 1);
    assert.deepStrictEqual(res.rejects, [{ index: 1, reason: 'duplicate row' }]);
    const rerun = await _internals.processRows([a], '2026-12-01', null, store);
    assert.strictEqual(rerun.conformed[0].gif, res.conformed[0].gif);
    assert.strictEqual(rerun.stats.registrations.existing, 1);
  });

  await checkAsync('handler validates method, rows, date; OPTIONS ok', async () => {
    const get = await handler({ httpMethod: 'GET' });
    assert.strictEqual(get.statusCode, 405);
    const options = await handler({ httpMethod: 'OPTIONS' });
    assert.strictEqual(options.statusCode, 204);
    const badRows = await handler({
      httpMethod: 'POST', body: JSON.stringify({ rows: 'nope', date: '2026-12-01' })
    });
    assert.strictEqual(badRows.statusCode, 400);
    const badDate = await handler({
      httpMethod: 'POST', body: JSON.stringify({ rows: [], date: '2026-02-30' })
    });
    assert.strictEqual(badDate.statusCode, 400);
    const ok = await handler({
      httpMethod: 'POST',
      body: JSON.stringify({ rows: [row(7, '2026-12-01T09:00:00+09:00')], date: '2026-12-01' })
    });
    assert.strictEqual(ok.statusCode, 200);
    const body = JSON.parse(ok.body);
    assert.strictEqual(body.conformed.length, 1);
    assert.ok(!JSON.stringify(body).includes('홍길동'));
  });

  await checkAsync('subject key is a policy choice: bike_id, own namespace', async () => {
    const store = new _internals.InMemoryCrosswalkStore();
    const bikeRow = Object.assign(row(1001, '2026-12-01T10:00:00+09:00'),
      { bike_id: '1001' });
    const asMember = await _internals.processRows(
      [bikeRow], '2026-12-01', null, store);
    const asBike = await _internals.processRows(
      [bikeRow], '2026-12-01', null, store,
      [{ name: 'bike_id', columns: ['bike_id'], target: 'bike_token' }]);
    // Same plaintext value, different namespace -> different token.
    assert.ok(asBike.conformed[0].bike_token);
    assert.notStrictEqual(asBike.conformed[0].bike_token, asMember.conformed[0].gif);
    assert.ok(!('bike_id' in asBike.conformed[0]));
    assert.deepStrictEqual(asBike.stats.subjectKeys, ['bike_id']);
    const bad = await handler({
      httpMethod: 'POST',
      body: JSON.stringify({ rows: [], date: '2026-12-01',
        subjectKeys: [{ columns: [] }] })
    });
    assert.strictEqual(bad.statusCode, 400);
  });

  console.log('\nAll ' + passed + ' checks passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
