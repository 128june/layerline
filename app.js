/* Layerline prototype UI. All computation lives in engine.js. */
(function () {
  'use strict';
  var E = window.LayerlineEngine;
  var CONFIG = window.LAYERLINE_CONFIG || {};
  var tSample0 = performance.now();
  var rows = E.generateSampleData();
  var tSample1 = performance.now();
  var result = E.runPipeline(rows);
  var tSample2 = performance.now();
  var mart = E.martAggregates(result.conformed);
  var tSample3 = performance.now();
  // Shared with dots.js so the sample pipeline runs once per page load.
  window.LayerlineDemo = { rows: rows, result: result, mart: mart };

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function $(id) { return document.getElementById(id); }
  function gifColor(gif) {
    return 'hsl(' + E.gifHue(gif) + ', 62%, 42%)';
  }
  function badge(sensitivity) {
    return '<span class="badge badge-' + esc(sensitivity) + '">' + esc(sensitivity) + '</span>';
  }

  /* ---------- Run info panel (실행 정보) ----------
     How the current data was ingested and how long each stage took.
     Timings are measured in this browser with performance.now(). */
  var runInfo = null;
  function fmtMs(ms) {
    if (ms === null || ms === undefined) return '—';
    return (ms < 10 ? ms.toFixed(1) : Math.round(ms)) + ' ms';
  }
  function fmtBytes(n) {
    if (n === null || n === undefined) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KiB (' + n + ' B)';
    return (n / (1024 * 1024)).toFixed(2) + ' MiB (' + n + ' B)';
  }
  function utf8Bytes(text) {
    return typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(text).length : text.length;
  }
  function renderRunInfo() {
    var box = $('run-info');
    if (!box || !runInfo) return;
    var r = runInfo;
    var stages = [
      ['fetch 입수', r.tFetch], ['parse 파싱', r.tParse],
      ['classify 분류', r.tClassify], ['pseudonymize 가명처리', r.tPseudonymize],
      ['mart 마트 집계', r.tMart]
    ].filter(function (x) { return x[1] !== null && x[1] !== undefined; })
      .map(function (x) { return esc(x[0]) + ' <b>' + fmtMs(x[1]) + '</b>'; }).join(' · ');
    var total = [r.tFetch, r.tParse, r.tClassify, r.tPseudonymize, r.tMart]
      .reduce(function (a, b) { return a + (b || 0); }, 0);
    function row(k, v) {
      return '<tr><th>' + esc(k) + '</th><td>' + v + '</td></tr>';
    }
    box.innerHTML = '<div class="run-info"><h3>실행 정보 · Run info</h3>' +
      '<div class="table-scroll"><table class="plain run-info-table">' +
      row('출처 Source', esc(r.source || '—') +
        (r.sourceUrl ? '<br><code>' + esc(r.sourceUrl) + '</code>' : '')) +
      row('입수 시각 Ingested at', esc(r.ingestedAt || '—')) +
      row('원본 크기 Original size', fmtBytes(r.rawBytes)) +
      row('행 × 열 Rows × columns',
        (r.rowCount === undefined ? '—' : r.rowCount) + ' × ' +
        (r.colCount === undefined ? '—' : r.colCount)) +
      row('단계별 소요 Stage timings', stages +
        (stages ? '<br>합계 Total <b>' + fmtMs(total) + '</b>' : '—')) +
      row('입력 → conformed → 거부',
        r.conformed === undefined ? '아직 실행 전 (분류 단계)' :
          r.rowCount + ' → <b>' + r.conformed + '</b> → ' + r.rejected) +
      row('Distinct gif / tokens',
        r.distinctTokens === undefined ? '—' : '<b>' + r.distinctTokens + '</b>') +
      row('원본 SHA-256', r.sha256 ? '<code>' + esc(r.sha256) + '</code>' : '—') +
      row('저장 상태 Storage', esc(r.storage || '브라우저 모드 (저장 안 됨)')) +
      '</table></div></div>';
  }
  function setRunInfo(patch) {
    runInfo = Object.assign({}, runInfo || {}, patch);
    renderRunInfo();
  }
  // Baseline: the built-in 14-day sample run, measured at page load.
  (function () {
    var sampleJson = JSON.stringify(rows);
    setRunInfo({
      source: '내장 샘플 (14일 회원 이벤트, 기준선 실행)',
      ingestedAt: new Date().toLocaleString('ko-KR'),
      rawBytes: utf8Bytes(sampleJson),
      rowCount: result.stats.rawTotal,
      colCount: E.COLUMNS.length,
      tFetch: null, tParse: tSample1 - tSample0, tClassify: null,
      tPseudonymize: tSample2 - tSample1, tMart: tSample3 - tSample2,
      conformed: result.stats.conformedTotal,
      rejected: result.stats.rejectTotal,
      distinctTokens: result.stats.distinctGifs,
      sha256: E.sha256Hex(sampleJson),
      storage: '브라우저 모드 (내장 샘플, 저장 안 됨)'
    });
  })();

  /* ---------- Hero stat chips ---------- */
  var s = result.stats;
  $('stat-chips').innerHTML = [
    ['Raw rows (14 days)', s.rawTotal],
    ['Conformed rows served', s.conformedTotal],
    ['Rejected with reason', s.rejectTotal],
    ['Distinct pseudonyms (gif)', s.distinctGifs],
    ['Return window', E.RETURN_WINDOW_DAYS + ' days'],
    ['Plaintext identifier columns in mart', 0]
  ].map(function (c) {
    return '<span class="chip">' + esc(c[0]) + ' <b>' + esc(c[1]) + '</b></span>';
  }).join('');

  /* ---------- Lineage graph + policy panel ---------- */
  var SENS_FILL = { identifier: '#ffe3e3', quasi: '#fff0db', general: '#e2f5e6' };
  var SENS_STROKE = { identifier: '#c92a2a', quasi: '#e67700', general: '#2b8a3e' };
  var TARGETS = [
    { name: 'gif', from: 'subject_id', label: 'pseudonymize' },
    { name: 'age_band', from: 'birth_date', label: 'generalize' },
    { name: 'region_coarse', from: 'region_detail', label: 'generalize' },
    { name: 'event_type', from: 'event_type', label: 'normalize' },
    { name: 'amount', from: 'amount', label: 'normalize' },
    { name: 'event_date', from: 'event_at', label: 'normalize' }
  ];
  var RAW_X = 16, RAW_W = 176, TGT_X = 748, TGT_W = 176, NODE_H = 38;
  function rawY(i) { return 64 + i * 56; }
  function tgtY(i) { return 92 + i * 64; }
  function colByName(name) {
    return E.COLUMNS.filter(function (c) { return c.name === name; })[0];
  }

  function renderLineage(selected) {
    var parts = [];
    parts.push('<svg viewBox="0 0 940 540" xmlns="http://www.w3.org/2000/svg">');
    // boundary zone
    parts.push('<rect x="320" y="36" width="280" height="472" rx="14" fill="#fff1f1" ' +
      'stroke="#e03131" stroke-dasharray="6 5" stroke-width="1.5"/>');
    parts.push('<text x="460" y="60" text-anchor="middle" font-size="14" font-weight="700" fill="#c92a2a">' +
      'L1 · Pseudonymization boundary</text>');
    parts.push('<text x="460" y="79" text-anchor="middle" font-size="12" fill="#c92a2a">' +
      '가명처리 경계 — plaintext lives only here</text>');
    parts.push('<text x="' + RAW_X + '" y="44" font-size="14" font-weight="700">L0 · Raw 원본 (immutable)</text>');
    parts.push('<text x="' + TGT_X + '" y="44" font-size="14" font-weight="700">L2 · Conformed → Mart</text>');
    parts.push('<text x="460" y="492" text-anchor="middle" font-size="11.5" fill="#8a4b4b">' +
      'co-register (writer) · transform (reader)</text>');
    parts.push('<text x="460" y="508" text-anchor="middle" font-size="11.5" fill="#8a4b4b">' +
      'raw + crosswalk encrypted at rest (KMS)</text>');

    // edges
    E.COLUMNS.forEach(function (col, i) {
      var y1 = rawY(i) + NODE_H / 2;
      var isSel = col.name === selected;
      var stroke = isSel ? '#16202b' : '#9fb3c4';
      var width = isSel ? 2.6 : 1.4;
      if (!col.crossesBoundary) {
        parts.push('<path d="M' + (RAW_X + RAW_W) + ' ' + y1 + ' C 300 ' + y1 + ', 380 ' + y1 + ', 448 ' + y1 +
          '" fill="none" stroke="#e03131" stroke-width="' + width + '" stroke-dasharray="5 4"/>');
        parts.push('<circle cx="460" cy="' + y1 + '" r="11" fill="#fff" stroke="#e03131" stroke-width="1.8"/>');
        parts.push('<text x="460" y="' + (y1 + 4.5) + '" text-anchor="middle" font-size="13" ' +
          'font-weight="700" fill="#e03131">✕</text>');
        parts.push('<text x="482" y="' + (y1 + 4) + '" font-size="12" fill="#c92a2a">deleted · 차단</text>');
      } else {
        var ti = TARGETS.findIndex(function (t) { return t.from === col.name; });
        var y2 = tgtY(ti) + NODE_H / 2;
        parts.push('<path d="M' + (RAW_X + RAW_W) + ' ' + y1 + ' C 420 ' + y1 + ', 520 ' + y2 + ', ' +
          TGT_X + ' ' + y2 + '" fill="none" stroke="' + stroke + '" stroke-width="' + width + '"/>');
        parts.push('<text x="460" y="' + ((y1 + y2) / 2 - 6) + '" text-anchor="middle" font-size="12" ' +
          'fill="#5b6b7a">' + esc(TARGETS[ti].label) + '</text>');
      }
    });

    // raw nodes
    E.COLUMNS.forEach(function (col, i) {
      parts.push('<g class="node' + (col.name === selected ? ' selected' : '') +
        '" data-col="' + esc(col.name) + '" tabindex="0" role="button" aria-label="Inspect column ' +
        esc(col.name) + '">');
      parts.push('<rect x="' + RAW_X + '" y="' + rawY(i) + '" width="' + RAW_W + '" height="' + NODE_H +
        '" rx="8" fill="' + SENS_FILL[col.sensitivity] + '" stroke="' + SENS_STROKE[col.sensitivity] + '"/>');
      parts.push('<text x="' + (RAW_X + 14) + '" y="' + (rawY(i) + 24) + '">' + esc(col.name) + '</text>');
      parts.push('</g>');
    });
    // target nodes
    TARGETS.forEach(function (t, i) {
      var src = colByName(t.from);
      parts.push('<g class="node' + (t.from === selected ? ' selected' : '') +
        '" data-col="' + esc(t.from) + '" tabindex="0" role="button" aria-label="Inspect column ' +
        esc(t.from) + '">');
      parts.push('<rect x="' + TGT_X + '" y="' + tgtY(i) + '" width="' + TGT_W + '" height="' + NODE_H +
        '" rx="8" fill="#eef6f8" stroke="' + SENS_STROKE[src.sensitivity] + '"/>');
      parts.push('<text x="' + (TGT_X + 14) + '" y="' + (tgtY(i) + 24) + '">' + esc(t.name) + '</text>');
      parts.push('</g>');
    });
    parts.push('</svg>');
    $('lineage-graph').innerHTML = parts.join('');
    Array.prototype.forEach.call(document.querySelectorAll('#lineage-graph .node'), function (node) {
      function pick(refocus) {
        var name = node.getAttribute('data-col');
        selectColumn(name);
        if (refocus) {
          // renderLineage replaced the node; restore keyboard focus to
          // the equivalent node instead of dropping it to <body>.
          var next = document.querySelector(
            '#lineage-graph .node[data-col="' + name + '"]');
          if (next && next.focus) next.focus();
        }
      }
      node.addEventListener('click', function () { pick(false); });
      node.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); pick(true); }
      });
    });
  }

  function selectColumn(name) {
    renderLineage(name);
    var col = colByName(name);
    $('policy-panel').innerHTML =
      '<h3>' + esc(col.name) + '</h3>' +
      badge(col.sensitivity) + ' <span class="badge badge-treatment">' + esc(col.treatment) + '</span>' +
      '<dl>' +
      '<dt>Ontology concept</dt><dd>' + esc(col.entity) + ' · ' + esc(col.concept) + '</dd>' +
      '<dt>Crosses boundary as</dt><dd>' + (col.target
        ? '<code>' + esc(col.target) + '</code>'
        : '— blocked, deleted inside L1') + '</dd>' +
      '<dt>Retention</dt><dd>' + esc(col.retention) + '</dd>' +
      '<dt>Policy</dt><dd>' + esc(col.policy) + '</dd>' +
      '</dl>';
  }
  selectColumn('subject_id');

  $('ontology-cards').innerHTML = E.ENTITIES.map(function (e) {
    var cols = E.COLUMNS.filter(function (c) { return c.entity === e.name; })
      .map(function (c) { return '<code>' + esc(c.name) + '</code>'; }).join(' ');
    return '<div class="ontology-card"><b>Entity · ' + esc(e.name) + '</b>' +
      '<span>' + esc(e.description) + '</span><div style="margin-top:6px">' + cols + '</div></div>';
  }).join('') +
    '<div class="ontology-card"><b>Relation</b><span>Member —performs→ Event. ' +
    'In L2 the join key is the gif pseudonym; the plaintext subject key never leaves L1. ' +
    'The subject key is a matter of key composition — policy can assign that role to any ' +
    'identifier column or combination of columns.</span></div>';

  /* ---------- Timeline ---------- */
  var KIND_LABEL = {
    'new': 'New gif issued',
    'returning': 'Returning within window — same gif',
    'existing': 'Continuing — same gif'
  };
  function lastSeenBefore(persona, day) {
    var past = persona.days.filter(function (d) { return d < day; });
    return past.length ? past[past.length - 1] : null;
  }
  function renderDay(day) {
    var d = result.days[day];
    $('day-label').textContent = 'D+' + day + ' · ' + d.date;
    $('day-stats').innerHTML = [
      ['Salt fingerprint', d.salt.slice(0, 12) + '…'],
      ['Raw rows', d.rawCount], ['Conformed', d.conformedCount],
      ['Rejected', d.rejectCount], ['Active gifs', d.activeGifs],
      ['Crosswalk entries', d.crosswalkSize],
      ['Pruned today', d.pruned]
    ].map(function (x) {
      return '<span class="day-stat">' + esc(x[0]) + ' <b>' + esc(x[1]) + '</b></span>';
    }).join('');

    $('persona-cards').innerHTML = E.PERSONAS.map(function (p) {
      var info = d.personas[p.id];
      if (!info.present) {
        var last = lastSeenBefore(p, day);
        return '<div class="persona-card absent"><h3>' + esc(p.id) + ' · ' + esc(p.label) + '</h3>' +
          '<p class="story">' + esc(p.story) + '</p>' +
          '<div class="kv">absent today' +
          (last !== null ? ' · last seen D+' + last + ' (' + (day - last) + ' days ago)' : '') +
          '</div></div>';
      }
      return '<div class="persona-card"><h3>' + esc(p.id) + ' · ' + esc(p.label) + '</h3>' +
        '<p class="story">' + esc(p.story) + '</p>' +
        '<div class="kv">daily_hash ' + esc(info.hash.slice(0, 16)) + '…</div>' +
        '<div class="status"><span class="gif-chip" style="background:' + gifColor(info.gif) + '">' +
        esc(info.gif) + '</span> <span class="badge badge-treatment">' +
        esc(KIND_LABEL[info.kind] || info.kind) + '</span></div></div>';
    }).join('');

    var head = '<tr><th></th>' + result.days.map(function (x) {
      return '<th class="' + (x.day === day ? 'current' : '') + '">D+' + x.day + '</th>';
    }).join('') + '</tr>';
    var body = E.PERSONAS.map(function (p) {
      var cells = result.days.map(function (x) {
        var info = x.personas[p.id];
        var cls = x.day === day ? ' class="current"' : '';
        if (!info.present) return '<td class="absent' + (x.day === day ? ' current' : '') + '">·</td>';
        return '<td' + cls + ' title="' + esc(info.gif) + '"><span class="cell-gif" style="background:' +
          gifColor(info.gif) + '"></span></td>';
      }).join('');
      return '<tr><th>' + esc(p.id) + '</th>' + cells + '</tr>';
    }).join('');
    $('persona-grid').innerHTML = '<table>' + head + body + '</table>' +
      '<p class="hint">Same color = same gif. Persona C changes color at D+12: ' +
      'the 7-day window expired and the member was forgotten.</p>';
    // Let the hero dot visualization regroup up to this day (dots.js).
    if (document.dispatchEvent && typeof CustomEvent !== 'undefined') {
      document.dispatchEvent(new CustomEvent('layerline:day', { detail: { day: day } }));
    }
  }
  var range = $('day-range');
  range.addEventListener('input', function () { renderDay(Number(range.value)); });
  renderDay(13);

  var playTimer = null;
  $('play-btn').addEventListener('click', function () {
    if (playTimer) {
      clearInterval(playTimer); playTimer = null;
      this.textContent = '▶ Play';
      this.setAttribute('aria-pressed', 'false');
      return;
    }
    this.textContent = '⏸ Pause';
    this.setAttribute('aria-pressed', 'true');
    var btn = this;
    if (Number(range.value) >= 13) { range.value = 0; renderDay(0); }
    playTimer = setInterval(function () {
      var next = Number(range.value) + 1;
      if (next > 13) {
        clearInterval(playTimer); playTimer = null;
        btn.textContent = '▶ Play';
        btn.setAttribute('aria-pressed', 'false');
        return;
      }
      range.value = next;
      renderDay(next);
    }, 900);
  });

  /* ---------- Mart charts ---------- */
  var maxActive = Math.max.apply(null, result.days.map(function (d) { return d.activeGifs; }));
  $('chart-daily').innerHTML = '<div class="bar-row">' + result.days.map(function (d) {
    return '<div class="bar-col"><div class="bar-val">' + d.activeGifs + '</div>' +
      '<div class="bar" style="height:' + Math.round(d.activeGifs / maxActive * 88) + '%"></div>' +
      '<div class="bar-lab">D+' + d.day + '</div></div>';
  }).join('') + '</div>';

  var eventTypes = Object.keys(mart.byEvent).sort(function (a, b) {
    return mart.byEvent[b].count - mart.byEvent[a].count;
  });
  var maxCount = Math.max.apply(null, eventTypes.map(function (t) { return mart.byEvent[t].count; }));
  $('chart-events').innerHTML = eventTypes.map(function (t) {
    var e = mart.byEvent[t];
    return '<div class="hbar"><span>' + esc(t) + '</span>' +
      '<span class="track"><span class="fill" style="display:block;width:' +
      Math.round(e.count / maxCount * 100) + '%"></span></span>' +
      '<span class="num">' + e.count + ' events' +
      (e.amount ? ' · ₩' + e.amount.toLocaleString('en-US') : '') + '</span></div>';
  }).join('');

  var layout = E.martLayout(result.conformed);
  var ageBands = layout.ageBands;
  var regions = layout.regions;
  var maxCell = layout.maxCell;
  $('chart-heatmap').innerHTML = '<table class="heat"><tr><th>age \\ region</th>' +
    regions.map(function (r) { return '<th>' + esc(r) + '</th>'; }).join('') + '</tr>' +
    ageBands.map(function (a) {
      return '<tr><th>' + esc(a) + '</th>' + regions.map(function (r) {
        var v = mart.byAgeRegion[a + '|' + r] || 0;
        var alpha = v ? (0.12 + 0.75 * v / maxCell).toFixed(2) : 0;
        return '<td style="background:rgba(11,114,133,' + alpha + ')' +
          (v / maxCell > 0.55 ? ';color:#fff' : '') + '">' + (v || '') + '</td>';
      }).join('') + '</tr>';
    }).join('') + '</table>';

  /* ---------- Quality & policy report ---------- */
  var reasonRows = Object.keys(s.rejectReasons).map(function (reason) {
    var example = result.rejects.filter(function (r) { return r.reason === reason; })[0];
    return '<tr><td>' + esc(reason) + '</td><td>' + s.rejectReasons[reason] +
      '</td><td>D+' + example.day + ' · ' + esc(example.row.event_type) + '</td></tr>';
  }).join('');
  $('quality-body').innerHTML =
    '<div class="quality-grid">' +
    '<div><h3>Rejected rows, with reasons</h3>' +
    '<table class="plain"><tr><th>Reason</th><th>Rows</th><th>Example</th></tr>' +
    reasonRows + '</table>' +
    '<p class="hint">' + s.rawTotal + ' raw rows → ' + s.conformedTotal + ' conformed + ' +
    s.rejectTotal + ' rejected. Nothing is silently dropped.</p></div>' +
    '<div><h3>Policy checks</h3><ul class="check-list">' +
    '<li class="blocked"><code>name</code>, <code>phone</code> blocked at the boundary (deleted in L1)</li>' +
    '<li>The designated subject key crosses only as <code>gif</code> pseudonym ' +
    '(any identifier column, or combination, can be designated)</li>' +
    '<li><code>birth_date</code> → age band, <code>region_detail</code> → province/city</li>' +
    '<li>Crosswalk retention enforced: ' + s.prunedTotal +
    ' expired entries pruned over 14 days</li>' +
    '<li>Same-day rerun is idempotent (no duplicate gif issuance)</li>' +
    '<li>Mart contains 0 plaintext identifier columns</li>' +
    '</ul></div>' +
    '<div><h3>Blast radius, before → after</h3>' +
    '<table class="plain">' +
    '<tr><th>Surface</th><th>Plaintext?</th></tr>' +
    '<tr><td>L0 raw + L1 boundary</td><td>Yes — small, encrypted at rest (KMS)</td></tr>' +
    '<tr><td>Crosswalk</td><td>No plaintext; hashes only, 7-day retention</td></tr>' +
    '<tr><td>L2 conformed + mart</td><td>No — pseudonyms and generalized fields</td></tr>' +
    '</table>' +
    '<p class="hint">Pseudonymized data is still personal data; the win is that the ' +
    'system you must defend like a vault shrinks to the boundary.</p></div>' +
    '</div>';

  /* ---------- Data ingestion ---------- */
  var statusBox = $('ingest-status');
  var candidatesBox = $('ingest-candidates');
  var resultBox = $('ingest-result');

  function setStatus(html) { statusBox.innerHTML = html; }

  function showTable(headers, tableRows, sourceLabel, opts) {
    opts = opts || {};
    candidatesBox.innerHTML = '';
    var tClassify0 = performance.now();
    var classification = headers.map(function (h) { return E.classifyColumn(h); });
    var tClassify = performance.now() - tClassify0;
    setRunInfo({
      source: (opts.raw && opts.raw.source) || sourceLabel,
      sourceUrl: (opts.raw && opts.raw.sourceUrl) || '',
      ingestedAt: new Date().toLocaleString('ko-KR'),
      rawBytes: opts.raw && typeof opts.raw.text === 'string'
        ? utf8Bytes(opts.raw.text) : undefined,
      rowCount: tableRows.length, colCount: headers.length,
      tFetch: opts.tFetch !== undefined ? opts.tFetch : null,
      tParse: opts.tParse !== undefined ? opts.tParse : null,
      tClassify: tClassify, tPseudonymize: null, tMart: null,
      conformed: undefined, rejected: undefined, distinctTokens: undefined,
      sha256: opts.raw && typeof opts.raw.text === 'string'
        ? E.sha256Hex(opts.raw.text) : '',
      storage: CONFIG.apiEndpoint
        ? '백엔드 저장 대기 (실행 후 저장)' : '브라우저 모드 (저장 안 됨)'
    });
    var classRows = classification.map(function (c) {
      // Any column can be chosen as (part of) the subject key; columns
      // whose policy is tokenize start checked.
      var check = opts.hideRun ? '' :
        '<td><input type="checkbox" class="subject-check" data-col="' + esc(c.column) +
        '"' + (c.treatment === 'tokenize' ? ' checked' : '') +
        ' aria-label="Use ' + esc(c.column) + ' as subject key"></td>';
      return '<tr><td><code>' + esc(c.column) + '</code></td><td>' + esc(c.concept) +
        '</td><td>' + badge(c.sensitivity) +
        '</td><td><span class="badge badge-treatment">' + esc(c.treatment) + '</span></td>' +
        check + '</tr>';
    }).join('');
    var preview = tableRows.slice(0, 8);
    var previewHtml = '<table class="preview"><tr>' +
      headers.map(function (h) { return '<th>' + esc(h) + '</th>'; }).join('') + '</tr>' +
      preview.map(function (r) {
        return '<tr>' + headers.map(function (h) {
          return '<td>' + esc(r[h]) + '</td>';
        }).join('') + '</tr>';
      }).join('') + '</table>';
    var runControls = opts.hideRun ? '' :
      '<div class="run-controls">' +
      '<label class="composite-label"><input type="checkbox" id="ingest-composite"> ' +
      'Combine checked columns into one composite subject key</label>' +
      '<button type="button" id="ingest-run">Run through the boundary 실행</button>' +
      '<p class="hint">Checked columns become subject keys (each with its own crosswalk ' +
      'namespace), whatever their proposed policy was. Unchecked columns follow their ' +
      'policy: delete drops, generalize bands, normalize/keep passes cleaned, ' +
      '<b>review is held</b> — never silently passed through. A date column drives ' +
      'daily salt rotation and the 7-day return window; without one, rows run as a ' +
      'single batch.</p></div><div id="ingest-run-result"></div>';
    resultBox.innerHTML =
      '<h3 style="margin-top:18px">' + esc(sourceLabel) + ' — ' + tableRows.length +
      ' rows × ' + headers.length + ' columns</h3>' +
      '<div class="quality-grid"><div><h3>Proposed classification (ontology · governance)</h3>' +
      '<div class="table-scroll"><table class="plain classify"><tr><th>Column</th><th>Concept</th><th>Sensitivity</th><th>Policy</th>' +
      (opts.hideRun ? '' : '<th>Subject key</th>') + '</tr>' +
      classRows + '</table></div>' +
      '<p class="hint">Name-pattern proposal only — a human confirms before policies attach. ' +
      'Unknown columns default to <b>review</b>, never to silent pass-through. ' +
      'The subject key is a policy choice, not a fixed column: any identifier ' +
      '(event_id in the USGS preset, a bike id, a building name) ' +
      'can play that role.</p>' + runControls + '</div>' +
      '<div><h3>Preview (first ' + preview.length + ' rows)</h3>' +
      '<div class="preview-scroll">' + previewHtml + '</div></div></div>';

    if (!opts.hideRun) {
      $('ingest-run').addEventListener('click', function () {
        runIngested(headers, tableRows, opts.raw || null);
      });
    }
  }

  function runIngested(headers, tableRows, raw) {
    var out = $('ingest-run-result');
    var checked = Array.prototype.slice
      .call(resultBox.querySelectorAll('.subject-check'))
      .filter(function (box) { return box.checked; })
      .map(function (box) { return box.getAttribute('data-col'); });
    var composite = $('ingest-composite') && $('ingest-composite').checked;
    var subjectKeys;
    if (!checked.length) {
      subjectKeys = []; // no tokenization: delete/generalize/hold only
    } else if (composite && checked.length > 1) {
      subjectKeys = [{ name: checked.join('+'), columns: checked,
        target: 'subject_token' }];
    } else {
      subjectKeys = checked.map(function (col) {
        return { name: col, columns: [col], target: col + '_token' };
      });
    }
    var run;
    var policies;
    var tRun0 = performance.now();
    try {
      if (checked.length) {
        run = E.runIngestedPipeline(headers, tableRows,
          { subjectKeys: subjectKeys });
      } else {
        // No subject key selected: tokenize-policy columns are held
        // for review instead of crossing in plaintext.
        policies = {};
        headers.forEach(function (h) {
          if (E.classifyColumn(h).treatment === 'tokenize') {
            policies[h] = { treatment: 'review' };
          }
        });
        run = E.runIngestedPipeline(headers, tableRows,
          { subjectKeys: [], columnPolicies: policies });
      }
    } catch (err) {
      out.innerHTML = '<div class="err"><b>Run failed:</b> ' + esc(err.message) + '</div>';
      return;
    }
    var tPseudonymize = performance.now() - tRun0;
    var tMart0 = performance.now();
    var martGroups = {};
    run.conformed.forEach(function (r) {
      var k = Object.keys(r).slice(0, 2).map(function (h) { return r[h]; }).join('|');
      martGroups[k] = (martGroups[k] || 0) + 1;
    });
    var tMart = performance.now() - tMart0;
    var st = run.stats;
    setRunInfo({
      tPseudonymize: tPseudonymize, tMart: tMart,
      conformed: st.conformedTotal, rejected: st.rejectTotal,
      distinctTokens: st.subjectKeys.reduce(function (a, k) {
        return a + k.distinctTokens;
      }, 0)
    });
    var tokenStats = st.subjectKeys.map(function (k) {
      return '<span class="day-stat">' + esc(k.name) + ' → <code>' + esc(k.target) +
        '</code> <b>' + k.distinctTokens + ' tokens</b></span>';
    }).join('');
    var rejectNote = st.rejectTotal
      ? 'Rejected ' + st.rejectTotal + ' (' + Object.keys(st.rejectReasons).map(
          function (r) { return esc(r) + ' ×' + st.rejectReasons[r]; }).join(', ') + ').'
      : 'No rejected rows.';
    var modeNote = st.singleBatch
      ? 'No date column found: ran as a single batch (one salt, no window).'
      : 'Daily processing by <code>' + esc(st.dateColumn) + '</code>: ' +
        st.dayCount + ' day(s), ' + esc(st.firstDate) + ' → ' + esc(st.lastDate) +
        ', 7-day return window, ' + st.prunedTotal + ' crosswalk entries pruned.';
    var heldNote = st.heldColumns.length
      ? ' Held for review (dropped): ' +
        st.heldColumns.map(function (c) { return '<code>' + esc(c) + '</code>'; }).join(', ') + '.'
      : '';
    var conformedHeaders = run.conformed.length
      ? Object.keys(run.conformed[0]) : [];
    var conformedPreview = run.conformed.slice(0, 8).map(function (r) {
      return '<tr>' + conformedHeaders.map(function (h) {
        return '<td>' + esc(r[h]) + '</td>';
      }).join('') + '</tr>';
    }).join('');
    out.innerHTML =
      '<h3 style="margin-top:16px">Boundary result — conformed output</h3>' +
      '<div class="usgs-stats">' +
      '<span class="day-stat">Raw rows <b>' + st.rawTotal + '</b></span>' +
      '<span class="day-stat">Conformed <b>' + st.conformedTotal + '</b></span>' +
      '<span class="day-stat">Rejected <b>' + st.rejectTotal + '</b></span>' +
      tokenStats + '</div>' +
      '<p class="hint">' + modeNote + ' ' + rejectNote + heldNote + '</p>' +
      (run.conformed.length
        ? '<div class="preview-scroll"><table class="preview"><tr>' +
          conformedHeaders.map(function (h) { return '<th>' + esc(h) + '</th>'; }).join('') +
          '</tr>' + conformedPreview + '</table></div>' +
          '<p class="hint">First ' + Math.min(8, run.conformed.length) +
          ' conformed rows. Plaintext subject-key values never appear here — ' +
          'only tokens.</p>'
        : '<p class="hint">No conformed rows.</p>') +
      '<p class="step-next run-next"><a href="#process">Next: Step 2 · Process — ' +
      'see how the boundary, lineage and crosswalk work →</a></p>' +
      '<div id="ingest-save-result"></div>';
    saveRunToBackend(raw, headers, tableRows, subjectKeys,
      checked.length ? undefined : policies);
  }

  /* Storage API (backend/api). When config.js sets apiEndpoint, the
     untouched original text plus the parse is POSTed to /ingest: the
     server stores the original byte-for-byte in the raw bucket and
     derives conformed/mart output there. Without an endpoint the
     run stays in this browser tab only — the UI says which. */
  function saveRunToBackend(raw, headers, tableRows, subjectKeys, columnPolicies) {
    var box = $('ingest-save-result');
    if (!box) return;
    /* Amplify Gen 2 path: when the backend is deployed, boundary
       writes go through the authenticated ingestRun mutation.
       Anonymous visitors keep the browser demo; storing a run
       requires sign-in. The legacy public endpoint below is only
       a fallback until the Gen 2 backend ships. */
    var amp = window.LayerlineAmplify;
    if (amp && amp.configured) {
      if (!raw || typeof raw.text !== 'string') {
        box.innerHTML = '<p class="hint">No captured original to store ' +
          'byte-for-byte, so nothing was saved.</p>';
        return;
      }
      setRunInfo({ storage: 'Amplify 인증 입수 중…' });
      box.innerHTML = '<p class="hint">Saving via authenticated ' +
        'Amplify ingest…</p>';
      amp.ingest({
        rawText: raw.text,
        filename: raw.filename || undefined,
        contentType: raw.contentType || undefined,
        sourceUrl: raw.sourceUrl || undefined,
        source: raw.source || 'web-ingest',
        headers: headers,
        rows: tableRows,
        subjectKeys: subjectKeys,
        columnPolicies: columnPolicies
      }).then(function (data) {
        var run = data.run || {};
        setRunInfo({ storage: 'Amplify 저장 완료 · run ' + run.runId,
          sha256: run.rawSha256 || (runInfo && runInfo.sha256) });
        box.innerHTML = '<div class="ok">Stored via Amplify. Run <code>' +
          esc(run.runId) + '</code> — original preserved byte-for-byte. ' +
          'See it under <a href="#serve">Step 3 · Serve — stored runs</a>.</div>';
      }).catch(function (err) {
        setRunInfo({ storage: '저장 안 됨 (브라우저 결과만 유지)' });
        box.innerHTML = '<div class="err"><b>Not stored:</b> ' +
          esc(err.message) + '</div>';
      });
      return;
    }
    var endpoint = String(CONFIG.apiEndpoint || '').trim().replace(/\/$/, '');
    if (!endpoint) {
      setRunInfo({ storage: '브라우저 모드 (저장 안 됨, 새로고침 시 소멸)' });
      box.innerHTML = '<p class="hint">Browser mode: no storage API is ' +
        'configured in config.js, so this run was not stored anywhere — ' +
        'it disappears on refresh.</p>';
      return;
    }
    if (!raw || typeof raw.text !== 'string') {
      box.innerHTML = '<p class="hint">Storage API is configured, but ' +
        'this table has no captured original to store byte-for-byte, ' +
        'so nothing was saved.</p>';
      return;
    }
    setRunInfo({ storage: '백엔드에 저장 중…' });
    box.innerHTML = '<p class="hint">Saving original + run to the ' +
      'storage API…</p>';
    fetch(endpoint + '/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rawText: raw.text,
        filename: raw.filename || undefined,
        contentType: raw.contentType || undefined,
        sourceUrl: raw.sourceUrl || undefined,
        source: raw.source || 'web-ingest',
        headers: headers,
        rows: tableRows,
        subjectKeys: subjectKeys,
        columnPolicies: columnPolicies
      })
    }).then(function (res) {
      return res.json().catch(function () { return null; })
        .then(function (data) {
          if (!res.ok || !data || !data.run) {
            throw new Error((data && data.error) || ('HTTP ' + res.status));
          }
          return data;
        });
    }).then(function (data) {
      setRunInfo({ storage: '백엔드 저장 완료 · run ' + data.run.runId,
        sha256: data.run.rawSha256 || (runInfo && runInfo.sha256) });
      box.innerHTML = '<div class="ok">Stored. Run <code>' +
        esc(data.run.runId) + '</code> — original preserved byte-for-byte ' +
        '(' + esc(data.run.rawBytes) + ' bytes, SHA-256 <code>' +
        esc(String(data.run.rawSha256 || '').slice(0, 12)) + '…</code>), ' +
        'conformed output derived server-side. See it under ' +
        '<a href="#serve">Step 3 · Serve — stored runs</a>.</div>';
    }).catch(function (err) {
      setRunInfo({ storage: '백엔드 저장 실패 (브라우저 결과만 유지)' });
      box.innerHTML = '<div class="err"><b>Storage failed:</b> ' +
        esc(err.message) + ' The browser result above still stands; ' +
        'nothing was stored.</div>';
    });
  }

  var MAX_INGEST_CHARS = 2 * 1024 * 1024; // matches fetch-proxy cap
  function parseTextPayload(text, sourceLabel, rawMeta) {
    var raw = Object.assign({ text: String(text), source: sourceLabel },
      rawMeta || {});
    if (String(text).length > MAX_INGEST_CHARS) {
      throw new Error('Input too large (over 2 MiB). Trim the table and retry.');
    }
    var trimmed = String(text).trim();
    if (!trimmed) throw new Error('Empty input');
    var tParse0 = performance.now();
    if (trimmed[0] === '{' || trimmed[0] === '[') {
      var json = E.parseJSONTables(trimmed);
      showTable(json.headers, json.rows, sourceLabel + ' (JSON)',
        { raw: Object.assign({}, raw, { contentType: raw.contentType || 'application/json' }),
          tParse: performance.now() - tParse0,
          tFetch: rawMeta && rawMeta.tFetch });
    } else {
      var delimited = E.parseDelimited(trimmed);
      if (!delimited.headers.length) throw new Error('Could not parse delimited text');
      showTable(delimited.headers, delimited.rows,
        sourceLabel + ' (' + (delimited.delimiter === '\t' ? 'TSV' : 'CSV') + ')',
        { raw: Object.assign({}, raw, {
            contentType: raw.contentType ||
              (delimited.delimiter === '\t' ? 'text/tab-separated-values' : 'text/csv')
          }),
          tParse: performance.now() - tParse0,
          tFetch: rawMeta && rawMeta.tFetch });
    }
  }

  function extractHtmlTables(html) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var tables = Array.prototype.slice.call(doc.querySelectorAll('table'));
    return tables.map(function (table, idx) {
      var trs = Array.prototype.slice.call(table.querySelectorAll('tr'));
      var grid = trs.map(function (tr) {
        return Array.prototype.slice.call(tr.querySelectorAll('th,td'))
          .map(function (cell) { return cell.textContent.trim(); });
      }).filter(function (r) { return r.length; });
      if (!grid.length) return null;
      var headers = E.dedupeHeaders(grid[0]);
      var body = grid.slice(1).map(function (r) {
        var obj = {};
        headers.forEach(function (h, i) { obj[h] = r[i] !== undefined ? r[i] : ''; });
        return obj;
      });
      return { index: idx, headers: headers, rows: body };
    }).filter(Boolean);
  }

  // Fetch route: if config.js sets fetchProxyEndpoint, the Lambda in
  // backend/fetch-proxy fetches server-side (no CORS); otherwise the
  // browser fetches directly and cross-origin sites may block it.
  function fetchUrlPayload(url, proxyEndpoint) {
    if (proxyEndpoint) {
      return fetch(proxyEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url })
      }).then(function (res) {
        return res.json().catch(function () { return null; }).then(function (data) {
          if (!res.ok || !data) {
            throw new Error((data && data.error) || ('fetch proxy HTTP ' + res.status));
          }
          if (data.status && (data.status < 200 || data.status >= 300)) {
            throw new Error('HTTP ' + data.status + ' from target');
          }
          return {
            text: data.body || '',
            type: (data.contentType || '').toLowerCase(),
            truncated: !!data.truncated
          };
        });
      });
    }
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = controller
      ? setTimeout(function () { controller.abort(); }, 8000) : null;
    return fetch(url, controller ? { signal: controller.signal } : undefined)
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + res.statusText);
        var type = (res.headers.get('content-type') || '').toLowerCase();
        return res.text().then(function (text) {
          return { text: text, type: type, truncated: false };
        });
      })
      .then(function (payload) {
        if (timer) clearTimeout(timer);
        return payload;
      }, function (err) {
        if (timer) clearTimeout(timer);
        if (err && err.name === 'AbortError') {
          throw new Error('Fetch timed out after 8s');
        }
        throw err;
      });
  }

  $('ingest-fetch').addEventListener('click', function () {
    var url = $('ingest-url').value.trim();
    if (!url) { setStatus('<div class="err">Enter a URL first.</div>'); return; }
    var proxyEndpoint = String(CONFIG.fetchProxyEndpoint || '').trim();
    var viaProxy = !!proxyEndpoint;
    var routeLabel = viaProxy
      ? 'server-side fetch proxy (Lambda)'
      : 'direct browser fetch';
    var fetchBtn = $('ingest-fetch');
    fetchBtn.disabled = true;
    fetchBtn.textContent = 'Fetching…';
    function restoreFetchBtn() {
      fetchBtn.disabled = false;
      fetchBtn.textContent = 'Fetch';
    }
    function showEmptyState() {
      resultBox.innerHTML = '<div class="empty-state"><b>No table ingested yet</b>' +
        'Fetch a URL, paste CSV/TSV/JSON, upload a file, or load the sample CSV — ' +
        'the preview and proposed column classification will appear here.</div>';
    }
    setStatus('<div class="ok">Fetching ' + esc(url) + ' via ' + routeLabel + ' …</div>');
    resultBox.innerHTML = ''; candidatesBox.innerHTML = '';
    var tFetch0 = performance.now();
    fetchUrlPayload(url, proxyEndpoint).then(function (payload) {
      var tFetch = performance.now() - tFetch0;
      restoreFetchBtn();
      var trimmed = payload.text.trim();
      var looksHtml = payload.type.indexOf('html') >= 0 || /^<!doctype|^<html/i.test(trimmed);
      var truncatedNote = payload.truncated
        ? ' <b>Note:</b> response was truncated at the proxy size limit.'
        : '';
      if (looksHtml) {
        var tables = extractHtmlTables(payload.text);
        if (!tables.length) {
          setStatus('<div class="err">Fetched the page via ' + routeLabel +
            ', but it contains no &lt;table&gt; elements.' + truncatedNote + '</div>');
          showEmptyState();
          return;
        }
        setStatus('<div class="ok">Found ' + tables.length + ' table(s) on the page (via ' +
          routeLabel + '). Pick a candidate:' + truncatedNote + '</div>');
        candidatesBox.innerHTML = tables.map(function (t, i) {
          return '<button type="button" class="candidate ghost" data-idx="' + i + '">Table ' +
            (t.index + 1) + ' — ' + t.rows.length + ' rows × ' + t.headers.length + ' cols (' +
            esc(t.headers.slice(0, 3).join(', ')) + (t.headers.length > 3 ? ', …' : '') + ')</button>';
        }).join('');
        Array.prototype.forEach.call(candidatesBox.querySelectorAll('.candidate'), function (btn) {
          btn.addEventListener('click', function () {
            var t = tables[Number(btn.getAttribute('data-idx'))];
            setStatus('<div class="ok">Table ' + (t.index + 1) + ' selected from ' + esc(url) +
              ' (via ' + routeLabel + ').</div>');
            showTable(t.headers, t.rows, 'HTML table ' + (t.index + 1), {
              raw: { text: payload.text, contentType: payload.type || 'text/html',
                sourceUrl: url, source: 'URL (HTML table ' + (t.index + 1) + ')' },
              tFetch: tFetch, tParse: null
            });
          });
        });
        return;
      }
      setStatus('<div class="ok">Fetched ' + esc(url) + ' via ' + routeLabel + '.' +
        truncatedNote + '</div>');
      parseTextPayload(payload.text, 'URL',
        { contentType: payload.type || undefined, sourceUrl: url, tFetch: tFetch });
    }).catch(function (err) {
      restoreFetchBtn();
      showEmptyState();
      var cors = !viaProxy && err instanceof TypeError;
      setStatus('<div class="err"><b>Fetch failed</b> (via ' + routeLabel + '): ' +
        esc(err.message) +
        (cors
          ? '<br>This is almost certainly a <b>CORS</b> block: the browser refuses to read a ' +
            'cross-origin response that does not opt in. No fetch-proxy endpoint is configured ' +
            'in config.js, so this attempt went direct. With the <b>server-side fetch proxy ' +
            '(Lambda)</b> configured, CORS does not apply — the same URL would be readable ' +
            'there, subject to the source site\'s terms.'
          : viaProxy
            ? '<br>The fetch proxy refused or could not complete this fetch (SSRF guard, ' +
              'size/time limit, or upstream error). Check that the URL is a public ' +
              'http(s) address on the default port.'
            : '') +
        '<br>Meanwhile, paste the content or upload the file below — preview and classification work the same.</div>');
    });
  });

  $('ingest-parse').addEventListener('click', function () {
    try {
      parseTextPayload($('ingest-paste').value, 'Pasted input');
      setStatus('<div class="ok">Parsed pasted input.</div>');
    } catch (err) {
      setStatus('<div class="err"><b>Parse failed:</b> ' + esc(err.message) + '</div>');
    }
  });

  $('ingest-sample').addEventListener('click', function () {
    var headers = ['subject_id', 'name', 'phone', 'birth_date', 'region_detail',
      'event_type', 'amount', 'event_at'];
    var lines = [headers.join(',')].concat(rows.slice(0, 24).map(function (r) {
      return headers.map(function (h) {
        var v = String(r[h]);
        return /[",]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
      }).join(',');
    }));
    $('ingest-paste').value = lines.join('\n');
    try {
      parseTextPayload($('ingest-paste').value, 'Built-in sample');
      setStatus('<div class="ok">Loaded the built-in sample schema as CSV.</div>');
    } catch (err) {
      setStatus('<div class="err"><b>Parse failed:</b> ' + esc(err.message) + '</div>');
    }
  });

  /* ---------- Live open-data preset: USGS earthquake feed ----------
     Real rows, fetched in the browser (the feed sends CORS * and needs
     no key). Earthquake data is not personal data: this preset shows the
     pipeline structure — ingest, classify, boundary, mart — on live open
     data. If the fetch fails, an embedded snapshot keeps the demo alive
     and is badged as such. */
  var USGS_FEED_URL =
    'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_week.geojson';
  var USGS_DOT_CAP = 800;

  function usgsStatsHtml(transformed, sourceKind, fetchedLabel) {
    var st = transformed.stats;
    var mart = transformed.mart;
    var heat = '<table class="heat"><tr><th>mag \\ day</th>' +
      mart.days.map(function (d) { return '<th>' + esc(d.slice(5)) + '</th>'; }).join('') +
      '</tr>' + mart.bands.map(function (band) {
        return '<tr><th>' + esc(band) + '</th>' + mart.days.map(function (d) {
          var v = mart.cellTotals[band + '|' + d] || 0;
          var alpha = v ? (0.12 + 0.75 * v / mart.maxCell).toFixed(2) : 0;
          return '<td style="background:rgba(11,114,133,' + alpha + ')' +
            (mart.maxCell && v / mart.maxCell > 0.55 ? ';color:#fff' : '') + '">' +
            (v || '') + '</td>';
        }).join('') + '</tr>';
      }).join('') + '</table>';
    var netRows = mart.byNet.slice(0, 8).map(function (n) {
      return '<tr><td><code>' + esc(n.net) + '</code></td><td>' + n.count + '</td></tr>';
    }).join('');
    var conformedPreview = transformed.conformed.slice(0, 5).map(function (r) {
      return '<tr><td><code>' + esc(r.event_token) + '</code></td><td>' + esc(r.net) +
        '</td><td>' + esc(r.mag_band) + '</td><td>' + esc(r.coord_grid) +
        '</td><td>' + esc(r.event_date) + ' ' + esc(r.event_hour) + '</td></tr>';
    }).join('');
    var rejectNote = st.rejectTotal
      ? ' Rejected ' + st.rejectTotal + ' (' + Object.keys(st.rejectReasons).map(
          function (r) { return esc(r) + ' ×' + st.rejectReasons[r]; }).join(', ') + ').'
      : ' No rejected rows.';
    return '<div class="quality-grid" style="margin-top:18px">' +
      '<div><h3>Boundary result ' +
      (sourceKind === 'snapshot'
        ? '<span class="badge badge-snapshot">오프라인 스냅샷</span>'
        : '<span class="badge badge-live">실시간 피드</span>') + '</h3>' +
      '<div class="usgs-stats">' +
      '<span class="day-stat">Raw rows <b>' + st.rawTotal + '</b></span>' +
      '<span class="day-stat">Conformed <b>' + st.conformedTotal + '</b></span>' +
      '<span class="day-stat">Rejected <b>' + st.rejectTotal + '</b></span>' +
      '<span class="day-stat">5° grid cells <b>' + st.coordGrids + '</b></span>' +
      '<span class="day-stat">Networks (net) <b>' + st.nets + '</b></span></div>' +
      '<p class="hint"><code>event_id</code> is this preset\'s subject key, tokenized ' +
      'through the same generic pipeline; <code>place</code> · <code>url</code> ' +
      'deleted at the boundary, coordinates generalized to a 5° grid, exact time to ' +
      'day + hour, <code>mag</code> to a band.' + rejectNote + '</p>' +
      '<p class="hint">지진 데이터는 개인정보가 아닙니다. 이 프리셋은 실제 오픈데이터로 ' +
      '파이프라인 구조를 시연합니다. Source: U.S. Geological Survey (USGS), ' +
      'US public domain · ' + esc(fetchedLabel) + '</p></div>' +
      '<div><h3>Mart: magnitude band × day (all conformed rows)</h3>' +
      '<div class="preview-scroll">' + heat + '</div></div>' +
      '<div><h3>Conformed preview (no place / url / precise coords)</h3>' +
      '<div class="preview-scroll"><table class="preview">' +
      '<tr><th>event_token</th><th>net</th><th>mag_band</th><th>coord_grid</th><th>day + hour</th></tr>' +
      conformedPreview + '</table></div>' +
      '<h3 style="margin-top:14px">Rows by reporting network (top 8)</h3>' +
      '<table class="plain"><tr><th>net</th><th>Rows</th></tr>' + netRows + '</table></div>' +
      '</div>';
  }

  function renderUsgsRows(rows, sourceKind, fetchedLabel, timings) {
    timings = timings || {};
    showTable(E.USGS_HEADERS, rows,
      sourceKind === 'snapshot' ? 'USGS snapshot (offline fallback)' : 'USGS live feed',
      { hideRun: true, tFetch: timings.tFetch, tParse: timings.tParse,
        raw: { text: timings.rawText || JSON.stringify(rows),
          source: sourceKind === 'snapshot'
            ? '프리셋 USGS (오프라인 스냅샷)' : '프리셋 USGS 실시간 피드',
          sourceUrl: USGS_FEED_URL } });
    var tTransform0 = performance.now();
    var transformed = E.transformUsgsRows(rows);
    var tTransform = performance.now() - tTransform0;
    var tokenSet = {};
    transformed.conformed.forEach(function (r) { tokenSet[r.event_token] = 1; });
    setRunInfo({
      tPseudonymize: tTransform, tMart: null,
      conformed: transformed.stats.conformedTotal,
      rejected: transformed.stats.rejectTotal,
      distinctTokens: Object.keys(tokenSet).length,
      storage: '브라우저 모드 (프리셋 실행, 저장 안 됨)'
    });
    resultBox.insertAdjacentHTML('beforeend',
      usgsStatsHtml(transformed, sourceKind, fetchedLabel));
    var capped = E.capConformedForDots(transformed.conformed, USGS_DOT_CAP);
    if (window.LayerlineDots && window.LayerlineDots.setUsgsScene) {
      window.LayerlineDots.setUsgsScene(capped.display, {
        sourceKind: sourceKind,
        fetchedLabel: fetchedLabel,
        capped: capped.capped,
        total: capped.total
      });
    }
    $('ingest-restore-sample').hidden = false;
    return transformed;
  }

  function snapshotRows() {
    var snap = window.LAYERLINE_USGS_SNAPSHOT;
    if (!snap || !Array.isArray(snap.rows) || !snap.rows.length) return null;
    return {
      fetchedUtc: snap.fetchedUtc || '',
      rows: snap.rows.map(function (arr) {
        var obj = {};
        snap.headers.forEach(function (h, i) { obj[h] = arr[i]; });
        return obj;
      })
    };
  }

  $('ingest-usgs').addEventListener('click', function () {
    var btn = $('ingest-usgs');
    btn.disabled = true;
    btn.textContent = '입수 중… Fetching…';
    function restoreBtn() {
      btn.disabled = false;
      btn.textContent = '지금 입수: USGS 지진 피드';
    }
    setStatus('<div class="ok">Fetching the live USGS feed (last 7 days) …</div>');
    var tUsgsFetch0 = performance.now();
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = controller
      ? setTimeout(function () { controller.abort(); }, 12000) : null;
    fetch(USGS_FEED_URL, controller ? { signal: controller.signal } : undefined)
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + res.statusText);
        return res.json();
      })
      .then(function (data) {
        if (timer) clearTimeout(timer);
        var tUsgsFetch = performance.now() - tUsgsFetch0;
        var tUsgsParse0 = performance.now();
        var parsed = E.usgsRowsFromGeoJSON(data);
        var tUsgsParse = performance.now() - tUsgsParse0;
        if (!parsed.rows.length) throw new Error('Feed returned no events');
        var fetchedLabel = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
        var transformed = renderUsgsRows(parsed.rows, 'live', fetchedLabel,
          { tFetch: tUsgsFetch, tParse: tUsgsParse,
            rawText: JSON.stringify(data) });
        setStatus('<div class="ok"><span class="badge badge-live">실시간 피드</span> ' +
          'Ingested ' + transformed.stats.rawTotal + ' live USGS rows (' +
          esc(fetchedLabel) + '). The dot scene in ' +
          '<a href="#process">Step 2 · Process</a> now runs on this data — ' +
          'watch place · url dissolve at the boundary.</div>');
        restoreBtn();
      })
      .catch(function (err) {
        if (timer) clearTimeout(timer);
        var snap = snapshotRows();
        if (snap) {
          var label = 'snapshot fetched ' +
            String(snap.fetchedUtc).slice(0, 16).replace('T', ' ') + ' UTC';
          var transformed = renderUsgsRows(snap.rows, 'snapshot', label,
            { tFetch: performance.now() - tUsgsFetch0, tParse: null });
          setStatus('<div class="err"><b>Live fetch failed</b> (' + esc(err.message) +
            '). Showing the embedded <span class="badge badge-snapshot">오프라인 스냅샷</span> ' +
            'instead: ' + transformed.stats.rawTotal + ' rows, ' + esc(label) +
            '. Press the preset button again to retry the live feed.</div>');
        } else {
          setStatus('<div class="err"><b>USGS fetch failed:</b> ' + esc(err.message) +
            '<br>No offline snapshot is available in this build. Check the network ' +
            'and press the preset button again to retry.</div>');
        }
        restoreBtn();
      });
  });

  $('ingest-restore-sample').addEventListener('click', function () {
    if (window.LayerlineDots && window.LayerlineDots.setSampleScene) {
      window.LayerlineDots.setSampleScene();
    }
    this.hidden = true;
    setStatus('<div class="ok">Dot scene restored to the built-in sample ' +
      '(14-day member events). The USGS classification and mart below remain ' +
      'as the last ingestion result.</div>');
  });

  $('ingest-file').addEventListener('change', function () {
    var file = this.files && this.files[0];
    if (!file) return;
    if (file.size > MAX_INGEST_CHARS) {
      setStatus('<div class="err"><b>File too large:</b> over 2 MiB. ' +
        'Trim the table and retry.</div>');
      return;
    }
    var tFile0 = performance.now();
    file.text().then(function (text) {
      parseTextPayload(text, 'File ' + file.name,
        { filename: file.name, contentType: file.type || undefined,
          tFetch: performance.now() - tFile0 });
      setStatus('<div class="ok">Parsed file ' + esc(file.name) + '.</div>');
    }).catch(function (err) {
      setStatus('<div class="err"><b>File parse failed:</b> ' + esc(err.message) + '</div>');
    });
  });


  /* ---------- Stored runs (Step 3, serve API) ---------- */
  function serveEndpoint() {
    return String(CONFIG.serveApiEndpoint || CONFIG.apiEndpoint || '')
      .trim().replace(/\/$/, '');
  }
  function loadRuns() {
    var listBox = $('runs-list');
    var detailBox = $('runs-detail');
    if (!listBox) return;
    /* Amplify Gen 2 read model: guest-readable Run metadata via
       defineData. Falls through to the legacy serve endpoint only
       when the backend is not deployed yet. */
    var amp = window.LayerlineAmplify;
    if (amp && amp.configured) {
      listBox.innerHTML = '<p class="hint">Loading stored runs…</p>';
      amp.listRuns(20).then(function (runs) {
        if (!runs.length) {
          listBox.innerHTML = '<p class="hint">No stored runs yet. ' +
            'Sign in, ingest a table in Step 1 and run it through ' +
            'the boundary.</p>';
          return;
        }
        listBox.innerHTML = '<table class="plain"><tr><th>Created</th>' +
          '<th>Source</th><th>Raw → conformed</th><th>Original</th></tr>' +
          runs.map(function (r) {
            var stats = typeof r.stats === 'string'
              ? JSON.parse(r.stats || '{}') : (r.stats || {});
            return '<tr><td>' + esc(String(r.createdAt || '').slice(0, 16)
                .replace('T', ' ')) + '</td><td>' + esc(r.source || '') +
              (r.filename ? ' · ' + esc(r.filename) : '') + '</td><td>' +
              esc(stats.rawTotal != null ? stats.rawTotal : '?') + ' → ' +
              esc(stats.conformedTotal != null ? stats.conformedTotal : '?') +
              '</td><td>' + esc(r.rawBytes || '?') + ' B · <code>' +
              esc(String(r.rawSha256 || '').slice(0, 12)) +
              '…</code></td></tr>';
          }).join('') + '</table>' +
          '<p class="hint">Run metadata served by Amplify Data ' +
          '(guest read); originals stay in the raw layer, unreachable ' +
          'from this page.</p>';
      }).catch(function (err) {
        listBox.innerHTML = '<div class="err"><b>Could not load runs:</b> ' +
          esc(err.message) + '</div>';
      });
      if (detailBox) detailBox.innerHTML = '';
      return;
    }
    var endpoint = serveEndpoint();
    if (!endpoint) {
      listBox.innerHTML = '<p class="hint">Browser mode: no storage API ' +
        'endpoint is configured in config.js, so there are no stored ' +
        'runs to list. Deploy backend/api and set apiEndpoint to ' +
        'activate raw/mart storage.</p>';
      return;
    }
    listBox.innerHTML = '<p class="hint">Loading stored runs…</p>';
    fetch(endpoint + '/runs?limit=20').then(function (res) {
      return res.json().catch(function () { return null; })
        .then(function (data) {
          if (!res.ok || !data) {
            throw new Error((data && data.error) || ('HTTP ' + res.status));
          }
          return data;
        });
    }).then(function (data) {
      if (!data.runs.length) {
        listBox.innerHTML = '<p class="hint">No stored runs yet. Ingest ' +
          'a table in Step 1 and run it through the boundary.</p>';
        return;
      }
      listBox.innerHTML = '<table class="plain"><tr><th>Created</th>' +
        '<th>Source</th><th>Raw → conformed</th><th>Original</th><th></th></tr>' +
        data.runs.map(function (r) {
          return '<tr><td>' + esc(String(r.createdAt || '').slice(0, 16)
              .replace('T', ' ')) + '</td><td>' + esc(r.source || '') +
            (r.filename ? ' · ' + esc(r.filename) : '') + '</td><td>' +
            esc(r.stats ? r.stats.rawTotal : '?') + ' → ' +
            esc(r.stats ? r.stats.conformedTotal : '?') + '</td><td>' +
            esc(r.rawBytes || '?') + ' B · <code>' +
            esc(String(r.rawSha256 || '').slice(0, 12)) + '…</code></td>' +
            '<td><button type="button" class="ghost run-detail-btn" ' +
            'data-run="' + esc(r.runId) + '">Detail</button></td></tr>';
        }).join('') + '</table>';
      Array.prototype.forEach.call(
        listBox.querySelectorAll('.run-detail-btn'), function (btn) {
          btn.addEventListener('click', function () {
            loadRunDetail(btn.getAttribute('data-run'));
          });
        });
    }).catch(function (err) {
      listBox.innerHTML = '<div class="err"><b>Could not load runs:</b> ' +
        esc(err.message) + '</div>';
    });
    if (detailBox) detailBox.innerHTML = '';
  }
  function loadRunDetail(runId) {
    var detailBox = $('runs-detail');
    var endpoint = serveEndpoint();
    if (!detailBox || !endpoint) return;
    detailBox.innerHTML = '<p class="hint">Loading run detail…</p>';
    fetch(endpoint + '/runs/' + encodeURIComponent(runId))
      .then(function (res) {
        return res.json().catch(function () { return null; })
          .then(function (data) {
            if (!res.ok || !data) {
              throw new Error((data && data.error) || ('HTTP ' + res.status));
            }
            return data;
          });
      }).then(function (data) {
        var r = data.run;
        var preview = data.conformedPreview || [];
        var headers = preview.length ? Object.keys(preview[0]) : [];
        detailBox.innerHTML =
          '<h3 style="margin-top:16px">Run <code>' + esc(r.runId) +
          '</code></h3><p class="hint">Original preserved byte-for-byte ' +
          'in the raw layer (' + esc(r.rawBytes) + ' bytes, SHA-256 ' +
          '<code>' + esc(r.rawSha256 || '') + '</code>); this view is ' +
          'served from the mart layer only.</p>' +
          (preview.length
            ? '<div class="preview-scroll"><table class="preview"><tr>' +
              headers.map(function (h) {
                return '<th>' + esc(h) + '</th>';
              }).join('') + '</tr>' +
              preview.map(function (row) {
                return '<tr>' + headers.map(function (h) {
                  return '<td>' + esc(row[h]) + '</td>';
                }).join('') + '</tr>';
              }).join('') + '</table></div>'
            : '<p class="hint">No conformed rows in this run.</p>');
      }).catch(function (err) {
        detailBox.innerHTML = '<div class="err"><b>Detail failed:</b> ' +
          esc(err.message) + '</div>';
      });
  }
  if ($('runs-load')) {
    $('runs-load').addEventListener('click', loadRuns);
  }

  /* ---------- Hash routing: Overview / 1 Ingest / 2 Process / 3 Serve ----
     One static page, four views. State (ingestion result, scrubber day,
     USGS scene) lives in the DOM and survives page switches because
     views are only hidden, never re-rendered. Legacy section hashes
     (#lineage, #timeline, #mart, #quality) still resolve: they open the
     owning page and scroll to the section. */
  var ROUTES = { overview: 'Overview', ingest: 'Step 1 · Ingest',
    process: 'Step 2 · Process', serve: 'Step 3 · Serve' };
  var SECTION_PAGE = { lineage: 'process', timeline: 'process', dots: 'process',
    mart: 'serve', quality: 'serve', ingest: 'ingest' };
  var currentRoute = null;

  function routeFromHash() {
    var h = String(window.location.hash || '').replace(/^#/, '');
    if (ROUTES[h]) return { page: h, section: null };
    if (SECTION_PAGE[h]) return { page: SECTION_PAGE[h], section: h };
    return { page: 'overview', section: null };
  }

  function applyRoute(scroll) {
    var route = routeFromHash();
    currentRoute = route.page;
    Array.prototype.forEach.call(document.querySelectorAll('.page'), function (el) {
      el.hidden = el.getAttribute('data-page') !== route.page;
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-nav]'), function (a) {
      var active = a.getAttribute('data-nav') === route.page;
      if (active) { a.classList.add('active'); a.setAttribute('aria-current', 'page'); }
      else { a.classList.remove('active'); a.removeAttribute('aria-current'); }
    });
    if (document.body) document.body.setAttribute('data-route', route.page);
    document.title = route.page === 'overview'
      ? 'Layerline — Seal the personal data. Serve the mart.'
      : ROUTES[route.page] + ' · Layerline';
    if (scroll) {
      var target = route.section && document.getElementById(route.section);
      if (target && target.scrollIntoView) target.scrollIntoView();
      else if (window.scrollTo) window.scrollTo(0, 0);
    }
    return route.page;
  }

  if (window.addEventListener) {
    window.addEventListener('hashchange', function () { applyRoute(true); });
  }
  applyRoute(false);
  // Deep link to a section: scroll once layout exists.
  if (routeFromHash().section) applyRoute(true);

  /* ---------- Amplify auth box (nav) ----------
     Visible only when the Gen 2 backend is deployed. Sign-in gates
     boundary writes; the demo itself never requires an account. */
  (function initAuthBox() {
    var box = $('auth-box');
    var amp = window.LayerlineAmplify;
    if (!box || !amp || !amp.configured) return;
    function render(user) {
      if (user) {
        box.innerHTML = '<span class="auth-user">' + esc(user.username) +
          '</span> <button type="button" class="ghost" id="auth-out">' +
          'Sign out</button>';
        $('auth-out').addEventListener('click', function () {
          amp.signOut().then(function () { render(null); });
        });
      } else {
        box.innerHTML =
          '<form id="auth-form" class="auth-form">' +
          '<input type="email" id="auth-email" placeholder="Email" ' +
          'autocomplete="username" required>' +
          '<input type="password" id="auth-password" ' +
          'placeholder="Password" autocomplete="current-password" required>' +
          '<button type="submit" class="ghost">Sign in to store runs</button>' +
          '<button type="button" class="ghost" id="auth-register">' +
          'Register</button>' +
          '<input type="text" id="auth-code" placeholder="Email code" ' +
          'inputmode="numeric" autocomplete="one-time-code" hidden>' +
          '<button type="button" class="ghost" id="auth-confirm" hidden>' +
          'Confirm</button>' +
          '<span class="auth-msg" id="auth-msg" role="status"></span></form>';
        var msg = function (t) { $('auth-msg').textContent = t; };
        $('auth-form').addEventListener('submit', function (ev) {
          ev.preventDefault();
          msg('Signing in…');
          amp.signIn($('auth-email').value, $('auth-password').value)
            .then(function () { return amp.currentUser(); })
            .then(render)
            .catch(function (err) { msg(err.message); });
        });
        $('auth-register').addEventListener('click', function () {
          var email = $('auth-email').value;
          var password = $('auth-password').value;
          if (!email || !password) { msg('Enter email and password first.'); return; }
          msg('Registering…');
          amp.signUp(email, password)
            .then(function () {
              $('auth-code').hidden = false;
              $('auth-confirm').hidden = false;
              msg('Enter the confirmation code from email, then Confirm.');
            })
            .catch(function (err) { msg(err.message); });
        });
        $('auth-confirm').addEventListener('click', function () {
          var email = $('auth-email').value;
          var password = $('auth-password').value;
          msg('Confirming…');
          amp.confirmSignUp(email, $('auth-code').value)
            .then(function () { return amp.signIn(email, password); })
            .then(function () { return amp.currentUser(); })
            .then(render)
            .catch(function (err) { msg(err.message); });
        });
      }
    }
    amp.currentUser().then(render);
  })();

  window.LayerlineRouter = {
    current: function () { return currentRoute; },
    apply: applyRoute
  };
})();
