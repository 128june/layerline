/* Node tests for the USGS open-data preset. Run: node test/usgs.test.js */
'use strict';
const assert = require('assert');
const E = require('../engine.js');
const snapshot = require('../usgs-snapshot.js');

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('ok - ' + name);
}

check('classifier maps every USGS column to the preset policy', () => {
  const expected = {
    event_id: ['identifier', 'tokenize'],
    place: ['quasi', 'delete'],
    exact_time: ['general', 'normalize'],
    latitude: ['quasi', 'generalize'],
    longitude: ['quasi', 'generalize'],
    depth_km: ['general', 'generalize'],
    mag: ['general', 'generalize'],
    magType: ['general', 'normalize'],
    net: ['general', 'normalize'],
    status: ['general', 'normalize'],
    type: ['general', 'normalize'],
    url: ['identifier', 'delete']
  };
  for (const h of E.USGS_HEADERS) {
    const c = E.classifyColumn(h);
    assert.deepStrictEqual([c.sensitivity, c.treatment], expected[h], h);
  }
  // No new substring false positives from the added rules.
  assert.strictEqual(E.classifyColumn('image').treatment, 'review');
  assert.strictEqual(E.classifyColumn('network').treatment, 'review');
  assert.strictEqual(E.classifyColumn('place_name').treatment, 'delete');
});

const fixture = {
  type: 'FeatureCollection',
  features: [
    { id: 'ak001', properties: { place: '10 km S of Test, AK', time: Date.UTC(2026, 11, 28, 3, 4, 5),
        mag: 2.34, magType: 'ml', net: 'ak', status: 'reviewed', type: 'earthquake',
        url: 'https://earthquake.usgs.gov/earthquakes/eventpage/ak001' },
      geometry: { type: 'Point', coordinates: [-149.8, 61.9, 12.3] } },
    { id: 'ci002', properties: { place: '5 km N of Sample, CA', time: Date.UTC(2026, 11, 28, 23, 59),
        mag: null, magType: null, net: 'ci', status: 'automatic', type: 'earthquake',
        url: 'https://example.invalid/ci002' },
      geometry: { type: 'Point', coordinates: [-117.58, 35.62, -1.2] } },
    { id: 'ak001', properties: { place: 'dup', time: Date.UTC(2026, 11, 28, 4),
        mag: 1.0, magType: 'ml', net: 'ak', status: 'reviewed', type: 'earthquake', url: '' },
      geometry: { type: 'Point', coordinates: [-149.0, 61.0, 5] } },
    { id: '', properties: { place: 'no id', time: Date.UTC(2026, 11, 28),
        mag: 1.0, net: 'us', status: 'reviewed', type: 'earthquake', url: '' },
      geometry: { type: 'Point', coordinates: [0, 0, 0] } },
    { id: 'bad003', properties: { place: 'bad coords', time: Date.UTC(2026, 11, 28),
        mag: 6.1, net: 'us', status: 'reviewed', type: 'earthquake', url: '' },
      geometry: { type: 'Point', coordinates: [999, 999, 0] } }
  ]
};

check('usgsRowsFromGeoJSON converts features to preset rows', () => {
  const parsed = E.usgsRowsFromGeoJSON(fixture);
  assert.deepStrictEqual(parsed.headers, E.USGS_HEADERS);
  assert.strictEqual(parsed.rows.length, 5);
  assert.strictEqual(parsed.rows[0].event_id, 'ak001');
  assert.strictEqual(parsed.rows[0].exact_time, '2026-12-28T03:04:05.000Z');
  assert.strictEqual(parsed.rows[0].latitude, 61.9);
  assert.strictEqual(parsed.rows[0].longitude, -149.8);
  assert.strictEqual(parsed.rows[1].mag, null);
  assert.throws(() => E.usgsRowsFromGeoJSON({}), /features/);
  assert.throws(() => E.usgsRowsFromGeoJSON(null), /features/);
});

check('transform tokenizes, deletes, generalizes; rejects with reasons', () => {
  const parsed = E.usgsRowsFromGeoJSON(fixture);
  const out = E.transformUsgsRows(parsed.rows);
  assert.strictEqual(out.stats.rawTotal, 5);
  assert.strictEqual(out.stats.conformedTotal, 2);
  assert.strictEqual(out.stats.rejectTotal, 3);
  assert.deepStrictEqual(Object.keys(out.stats.rejectReasons).sort(),
    ['duplicate event_id', 'invalid coordinates', 'missing event_id']);
  for (const r of out.conformed) {
    for (const gone of ['event_id', 'place', 'url', 'latitude', 'longitude',
                        'exact_time', 'depth_km', 'mag']) {
      assert.ok(!(gone in r), gone + ' leaked: ' + JSON.stringify(r));
    }
    assert.ok(/^evt_[0-9a-f]{10}$/.test(r.event_token));
  }
  assert.notStrictEqual(out.conformed[0].event_token, out.conformed[1].event_token);
  assert.strictEqual(out.conformed[0].mag_band, '2-3');
  assert.strictEqual(out.conformed[0].coord_grid, '60N 150W');
  assert.strictEqual(out.conformed[0].event_date, '2026-12-28');
  assert.strictEqual(out.conformed[0].event_hour, '03:00');
  assert.strictEqual(out.conformed[0].depth_band, '10-70km');
  assert.strictEqual(out.conformed[1].mag_band, 'unknown');
  assert.strictEqual(out.conformed[1].depth_band, '<10km');
  // Deterministic token for the same event id.
  const again = E.transformUsgsRows([parsed.rows[0]]);
  assert.strictEqual(again.conformed[0].event_token, out.conformed[0].event_token);
});

check('magBand / depthBand / coordGrid boundaries', () => {
  assert.strictEqual(E.magBand(-0.9), '<1');
  assert.strictEqual(E.magBand(0.99), '<1');
  assert.strictEqual(E.magBand(1), '1-2');
  assert.strictEqual(E.magBand(4.99), '4-5');
  assert.strictEqual(E.magBand(5), '5+');
  assert.strictEqual(E.magBand(null), 'unknown');
  assert.strictEqual(E.magBand(''), 'unknown');
  assert.strictEqual(E.magBand('x'), 'unknown');
  assert.strictEqual(E.depthBand(9.9), '<10km');
  assert.strictEqual(E.depthBand(70), '70-300km');
  assert.strictEqual(E.depthBand(300), '300km+');
  assert.strictEqual(E.depthBand(null), 'unknown');
  assert.strictEqual(E.coordGrid(35.62, -117.58), '35N 120W');
  assert.strictEqual(E.coordGrid(-33.4, 151.2), '35S 150E');
  assert.strictEqual(E.coordGrid(0, 0), '0N 0E');
  assert.strictEqual(E.coordGrid(91, 0), null);
  assert.strictEqual(E.coordGrid(0, 181), null);
  assert.strictEqual(E.coordGrid('', ''), null);
});

check('mart aggregates cover every conformed row', () => {
  const parsed = E.usgsRowsFromGeoJSON(fixture);
  const out = E.transformUsgsRows(parsed.rows);
  const cellSum = Object.values(out.mart.cellTotals).reduce((a, b) => a + b, 0);
  assert.strictEqual(cellSum, out.stats.conformedTotal);
  const netSum = out.mart.byNet.reduce((a, n) => a + n.count, 0);
  assert.strictEqual(netSum, out.stats.conformedTotal);
  assert.deepStrictEqual(out.mart.days, ['2026-12-28']);
  assert.ok(out.mart.maxCell >= 1);
});

check('dot cap keeps the most recent rows and reports capping', () => {
  const rows = [];
  for (let i = 0; i < 10; i++) {
    rows.push({ event_date: '2026-12-' + String(20 + i).padStart(2, '0'),
      event_hour: '0' + (i % 10) + ':00', net: 'ak', mag_band: '1-2' });
  }
  const capped = E.capConformedForDots(rows, 3);
  assert.strictEqual(capped.capped, true);
  assert.strictEqual(capped.total, 10);
  assert.strictEqual(capped.display.length, 3);
  assert.strictEqual(capped.display[0].event_date, '2026-12-29');
  const uncapped = E.capConformedForDots(rows.slice(0, 2), 800);
  assert.strictEqual(uncapped.capped, false);
  assert.strictEqual(uncapped.display.length, 2);
});

check('embedded snapshot loads and transforms cleanly (offline fallback)', () => {
  assert.deepStrictEqual(snapshot.headers, E.USGS_HEADERS);
  assert.strictEqual(snapshot.rows.length, 400);
  const rows = snapshot.rows.map(arr => {
    const obj = {};
    snapshot.headers.forEach((h, i) => { obj[h] = arr[i]; });
    return obj;
  });
  const out = E.transformUsgsRows(rows);
  assert.strictEqual(out.stats.rawTotal, 400);
  assert.strictEqual(out.stats.conformedTotal + out.stats.rejectTotal, 400);
  assert.ok(out.stats.conformedTotal >= 390,
    'conformed=' + out.stats.conformedTotal);
  assert.ok(out.mart.days.length >= 5, out.mart.days.join(','));
  assert.ok(out.stats.nets >= 5);
  const cellSum = Object.values(out.mart.cellTotals).reduce((a, b) => a + b, 0);
  assert.strictEqual(cellSum, out.stats.conformedTotal);
});

console.log('\nAll ' + passed + ' checks passed.');
