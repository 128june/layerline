/* Layerline dot visualization.
 *
 * One main dot = one raw event row. Each row also carries four small
 * column dots: two direct identifiers that crumble and vanish at the L1
 * boundary, and two quasi-identifiers that collapse into the core as they
 * are generalized. The main dot crosses under its pseudonym, dots sharing
 * a cluster key gather into a shape, and the shapes settle into a mart
 * heatmap whose cells hold exactly as many dots as the conformed rows in
 * that cell. Rejected rows dissolve at the boundary and never cross.
 *
 * Two scenes share this renderer:
 *   - sample (default): the engine's synthetic member events. Satellites
 *     are name/phone (deleted) and birth_date/region (generalized);
 *     clusters are gifs; the mart is age_band x region_coarse. The scene
 *     is cumulative up to the timeline scrubber day (D+0..D+13).
 *   - usgs (live preset): real USGS earthquake rows fetched by app.js.
 *     Satellites are place/url (deleted) and precise coordinates/exact
 *     time (generalized); clusters are reporting networks (net); the mart
 *     is magnitude band x day. Earthquake data is not personal data —
 *     this scene demonstrates the pipeline structure on live open data.
 */
(function () {
  'use strict';
  var E = window.LayerlineEngine;
  var canvas = document.getElementById('dots-canvas');
  if (!E || !canvas || !canvas.getContext) return;
  var ctx = canvas.getContext('2d');
  if (!ctx) return;
  var caption = document.getElementById('dots-caption');
  var toggleBtn = document.getElementById('dots-toggle');
  var range = document.getElementById('day-range');

  function hslToRgb(h, s, l) {
    h = ((h % 360) + 360) % 360 / 360;
    var q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    var p = 2 * l - q;
    function f(t) {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    }
    return [Math.round(f(h + 1 / 3) * 255), Math.round(f(h) * 255), Math.round(f(h - 1 / 3) * 255)];
  }
  // Deterministic pseudo-random per particle so the scene is reproducible.
  function rand(seed) {
    var t = (seed + 0x6D2B79F5) >>> 0;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  /* ---------- Scene construction ---------- */
  // entries: [{reject, day, clusterKey, cellRow, cellCol, cellKey, seed}]
  function buildScene(cfg) {
    var clusterOrder = [];
    var clusterSeen = {};
    cfg.entries.forEach(function (e) {
      if (!e.reject && !clusterSeen[e.clusterKey]) {
        clusterSeen[e.clusterKey] = true;
        clusterOrder.push(e.clusterKey);
      }
    });
    var clusterSlot = {}, cellSlot = {}, cellCounts = {}, maxCell = 0;
    var maxCluster = 0;
    var particles = cfg.entries.map(function (e, i) {
      var gs = 0, cs = 0;
      if (!e.reject) {
        gs = clusterSlot[e.clusterKey] || 0;
        clusterSlot[e.clusterKey] = gs + 1;
        if (gs + 1 > maxCluster) maxCluster = gs + 1;
        cs = cellSlot[e.cellKey] || 0;
        cellSlot[e.cellKey] = cs + 1;
        cellCounts[e.cellKey] = (cellCounts[e.cellKey] || 0) + 1;
        if (cellCounts[e.cellKey] > maxCell) maxCell = cellCounts[e.cellKey];
      }
      var p = {
        reject: !!e.reject, day: e.day || 0,
        gif: e.reject ? null : e.clusterKey,
        hue: e.reject ? 0 : E.gifHue(e.clusterKey),
        cluster: e.reject ? -1 : clusterOrder.indexOf(e.clusterKey),
        clusterSlot: gs,
        cellCol: e.reject ? -1 : e.cellCol,
        cellRow: e.reject ? -1 : e.cellRow,
        cellSlot: cs, cellKey: e.reject ? null : e.cellKey,
        seed: e.seed
      };
      p.r1 = rand(p.seed); p.r2 = rand(p.seed + 1);
      p.r3 = rand(p.seed + 2); p.r4 = rand(p.seed + 3);
      p.delay = cfg.delayFor(e, i, cfg.entries.length, p);
      p.rgb = p.reject ? [173, 181, 189] : hslToRgb(p.hue, 0.62, 0.55);
      return p;
    });
    var cellCols = Math.max(1, Math.ceil(Math.sqrt(maxCell)));
    return {
      mode: cfg.mode,
      particles: particles,
      clusterOrder: clusterOrder,
      clusterCols: cfg.clusterCols ||
        clamp(Math.round(Math.sqrt(clusterOrder.length * 1.6)), 3, 7),
      // Spiral radius factor: big clusters (a USGS network) pack tighter
      // than small ones (a gif) so shapes stay inside their grid cell.
      clusterSpread: clamp(18 / Math.sqrt(Math.max(1, maxCluster)), 0.9, 3.1),
      rowLabels: cfg.rowLabels,
      colLabels: cfg.colLabels,
      colLabelShort: cfg.colLabelShort,
      maxCell: Math.max(1, maxCell),
      cellCols: cellCols,
      cellRows: Math.max(1, Math.ceil(maxCell / cellCols)),
      clusterZoneLabel: cfg.clusterZoneLabel,
      legend: cfg.legend,
      ariaLabel: cfg.ariaLabel,
      captionFor: cfg.captionFor
    };
  }

  /* Sample scene: derived from the real engine run. Reuse app.js's
     pipeline run when present (script order: app, dots); fall back to
     running it here so dots.js also works standalone. Stable gif order
     and mart slots come from the full 14-day run, so a dot keeps its
     place as the scrubber accumulates. */
  var demo = window.LayerlineDemo || null;
  var result = demo ? demo.result : E.runPipeline(E.generateSampleData());
  var layout = E.martLayout(result.conformed);
  var sampleEntries = [];
  result.conformed.forEach(function (r, i) {
    sampleEntries.push({
      reject: false, day: r.day, clusterKey: r.gif,
      cellCol: layout.regions.indexOf(r.region_coarse),
      cellRow: layout.ageBands.indexOf(r.age_band),
      cellKey: r.age_band + '|' + r.region_coarse,
      seed: i * 7 + 11
    });
  });
  result.rejects.forEach(function (r, i) {
    sampleEntries.push({ reject: true, day: r.day, seed: 9000 + i * 13 });
  });

  function sampleCountsForDay(day) {
    var raw = 0, conf = 0, rej = 0, gifs = {};
    sampleScene.particles.forEach(function (p) {
      if (p.day > day) return;
      raw++;
      if (p.reject) rej++;
      else { conf++; gifs[p.gif] = true; }
    });
    return { raw: raw, conformed: conf, rejected: rej, gifs: Object.keys(gifs).length };
  }

  var sampleScene = buildScene({
    mode: 'sample',
    entries: sampleEntries,
    clusterCols: 7,
    rowLabels: layout.ageBands,
    colLabels: layout.regions,
    colLabelShort: layout.regions.map(function (r) { return r.slice(0, 2); }),
    clusterZoneLabel: 'gif 형체',
    legend: {
      raw: 'Raw event row 원본 행',
      id: 'Name · phone — deleted 이름·전화 삭제',
      quasi: 'Birth · region — generalized 범주화',
      gif: 'gif shape 형체',
      mart: 'Mart cell 마트'
    },
    ariaLabel: 'Dot visualization: each dot is one raw event row. Name and phone dots ' +
      'dissolve at the pseudonymization boundary, dots of the same gif gather into ' +
      'shapes, and the shapes settle into the age by region mart heatmap.',
    delayFor: function (e, i, n, p) {
      // Earlier days flow first; a little jitter keeps it organic.
      return (e.day / 14) * 0.20 + p.r4 * 0.07;
    },
    captionFor: function (day) {
      var c = sampleCountsForDay(day);
      return 'D+0–D+' + day + ' · ' + c.raw + ' event dots (1 dot = 1 raw row), each carrying ' +
        'name · phone · birth_date · region dots. ' + c.conformed + ' cross the boundary as ' +
        c.gifs + ' gif shapes and settle into the age × region mart; ' +
        c.rejected + ' rejected rows dissolve at the boundary. ' +
        '점 1개 = 원본 행 1개, 이름·전화는 경계에서 사라지고 형체들이 마트가 됩니다. ' +
        'Move the 14-day scrubber below to regroup.';
    }
  });

  /* USGS scene: conformed rows from app.js (already dot-capped).
     Clusters are reporting networks; mart is magnitude band x day. */
  function buildUsgsScene(displayRows, meta) {
    var days = [];
    var daySeen = {};
    displayRows.forEach(function (r) {
      if (!daySeen[r.event_date]) { daySeen[r.event_date] = true; days.push(r.event_date); }
    });
    days.sort();
    var bands = E.MAG_BANDS.filter(function (b) {
      return displayRows.some(function (r) { return r.mag_band === b; });
    });
    var entries = displayRows.map(function (r, i) {
      return {
        reject: false, day: 0, clusterKey: r.net,
        cellCol: days.indexOf(r.event_date),
        cellRow: bands.indexOf(r.mag_band),
        cellKey: r.mag_band + '|' + r.event_date,
        seed: 50000 + i * 7 + 3
      };
    });
    var sourceLabel = meta.sourceKind === 'snapshot'
      ? 'offline snapshot (feed unreachable)'
      : 'live feed fetched ' + meta.fetchedLabel;
    var capNote = meta.capped
      ? ' Dots show the latest ' + displayRows.length + ' of ' + meta.total +
        ' conformed rows; statistics and the mart table cover all rows.'
      : '';
    return buildScene({
      mode: 'usgs',
      entries: entries,
      rowLabels: bands,
      colLabels: days,
      colLabelShort: days.map(function (d) { return d.slice(5); }),
      clusterZoneLabel: 'net 형체 (관측망)',
      legend: {
        raw: 'Earthquake event row 지진 행',
        id: 'Place · URL — deleted 장소·링크 삭제',
        quasi: 'Coordinates · exact time — generalized 좌표·시각 범주화',
        gif: 'Network shape 관측망 형체',
        mart: 'Mart cell (mag × day) 마트'
      },
      ariaLabel: 'Dot visualization of live USGS earthquake data: each dot is one ' +
        'earthquake event. Place and URL dots dissolve at the boundary, precise ' +
        'coordinates and exact time are generalized, dots gather by reporting ' +
        'network, and settle into a magnitude band by day mart heatmap.',
      delayFor: function (e, i, n, p) {
        return (n > 1 ? (i / n) * 0.20 : 0) + p.r4 * 0.05;
      },
      captionFor: function () {
        return displayRows.length + ' earthquake dots (1 dot = 1 event row, ' +
          sourceLabel + '), each carrying place · url · coordinates · exact-time dots. ' +
          'Place and URL dissolve at the boundary; coordinates fold into a 5° grid and ' +
          'exact time into a day + hour bucket; dots gather by reporting network (net) ' +
          'and settle into the magnitude-band × day mart.' + capNote +
          ' 지진 데이터는 개인정보가 아니며, 파이프라인 구조 시연입니다. ' +
          'Data: U.S. Geological Survey (USGS).';
      }
    });
  }

  /* ---------- Geometry (normalized 0..1, scaled at draw time) ---------- */
  var BOUNDARY_X = 0.305;
  var CLUSTER = { x0: 0.355, x1: 0.625, y0: 0.17, y1: 0.93 };
  var MART = { x0: 0.695, x1: 0.985, y0: 0.21, y1: 0.93 };

  var scene = sampleScene;
  var clusterCenters = [];
  function clusterCenter(idx) {
    if (clusterCenters[idx]) return clusterCenters[idx];
    var cols = scene.clusterCols;
    var rowsN = Math.ceil(scene.clusterOrder.length / cols);
    var col = idx % cols, row = Math.floor(idx / cols);
    clusterCenters[idx] = {
      x: CLUSTER.x0 + (col + 0.5) * (CLUSTER.x1 - CLUSTER.x0) / cols,
      y: CLUSTER.y0 + (row + 0.5) * (CLUSTER.y1 - CLUSTER.y0) / rowsN
    };
    return clusterCenters[idx];
  }
  function clusterPos(p, W, H) {
    var c = clusterCenter(p.cluster);
    // Phyllotaxis spiral: dots of one cluster pack into a round shape.
    var ang = p.clusterSlot * 2.39996 + p.r1 * 0.6;
    var rad = scene.clusterSpread * clamp(W / 760, 0.42, 1) * Math.sqrt(p.clusterSlot + 0.5);
    return { x: c.x * W + Math.cos(ang) * rad, y: c.y * H + Math.sin(ang) * rad * 0.82 };
  }
  function martPos(p, W, H) {
    var cw = (MART.x1 - MART.x0) * W / scene.colLabels.length;
    var ch = (MART.y1 - MART.y0) * H / scene.rowLabels.length;
    var sx = p.cellSlot % scene.cellCols, sy = Math.floor(p.cellSlot / scene.cellCols);
    return {
      x: MART.x0 * W + p.cellCol * cw + (sx + 0.5) * cw / scene.cellCols,
      y: MART.y0 * H + p.cellRow * ch + (sy + 0.5) * ch / scene.cellRows
    };
  }

  function smooth(v) { v = clamp(v, 0, 1); return v * v * (3 - 2 * v); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function mixRgb(a, b, t) {
    return 'rgb(' + Math.round(lerp(a[0], b[0], t)) + ',' +
      Math.round(lerp(a[1], b[1], t)) + ',' + Math.round(lerp(a[2], b[2], t)) + ')';
  }
  var RAW_RGB = [255, 212, 59];       // raw event dot (amber)
  var MART_RGB = [45, 212, 191];      // mart teal
  var ID_RGB = 'rgb(255,107,107)';    // direct identifier satellites
  var QUASI_RGB = 'rgb(255,169,77)';  // quasi-identifier satellites

  /* ---------- Animation state ---------- */
  var CYCLE = 10400, ANIM = 8400, FADE = 700;
  var reduced = typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var playing = !reduced;
  var visible = true;
  var rafId = null;
  var baseElapsed = 0;
  var startStamp = null;
  var currentDay = range ? clamp(Number(range.value) || 0, 0, 13) : 13;
  var active = [];
  var clusterRgb = []; // halo colors, computed once per cluster
  var activeCellCounts = {}; // recomputed on scene/day change, read every frame
  var activeClusterCounts = {};

  function now() {
    return (typeof performance !== 'undefined' && performance.now)
      ? performance.now() : Date.now();
  }
  function elapsed() {
    return baseElapsed + (startStamp === null ? 0 : now() - startStamp);
  }
  function restart() {
    baseElapsed = 0;
    startStamp = (playing && visible) ? now() : null;
  }

  function refreshActive() {
    active = scene.mode === 'sample'
      ? scene.particles.filter(function (p) { return p.day <= currentDay; })
      : scene.particles.slice();
    activeCellCounts = {};
    activeClusterCounts = {};
    active.forEach(function (p) {
      if (p.reject) return;
      activeCellCounts[p.cellKey] = (activeCellCounts[p.cellKey] || 0) + 1;
      activeClusterCounts[p.gif] = (activeClusterCounts[p.gif] || 0) + 1;
    });
    if (caption) caption.textContent = scene.captionFor(currentDay);
  }

  function setLegend() {
    var ids = { raw: 'legend-raw', id: 'legend-id', quasi: 'legend-quasi',
      gif: 'legend-gif', mart: 'legend-mart' };
    Object.keys(ids).forEach(function (k) {
      var el = document.getElementById(ids[k]);
      if (el) el.textContent = scene.legend[k];
    });
    canvas.setAttribute('aria-label', scene.ariaLabel);
  }

  function activate(nextScene) {
    scene = nextScene;
    clusterCenters = [];
    clusterRgb = [];
    setLegend();
    refreshActive();
    restart();
    if (reduced || !playing || !visible) draw(reduced ? ANIM : elapsed());
    else ensureLoop();
  }

  function setDay(day, keepElapsed) {
    day = clamp(Math.round(day), 0, 13);
    currentDay = day;
    // The scrubber belongs to the sample timeline; in USGS mode it does
    // not regroup the scene (switching back restores the sample day).
    if (scene.mode !== 'sample') return;
    refreshActive();
    if (!keepElapsed) restart();
    if (reduced || !playing || !visible) draw(reduced ? ANIM : elapsed());
    else ensureLoop();
  }

  /* ---------- Drawing ---------- */
  var lastDpr = 0;
  var size = null;
  function resize() {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w = canvas.clientWidth || 640;
    var h = canvas.clientHeight || 320;
    // ResizeObserver also fires for the initial size; resetting
    // canvas.width when nothing changed would needlessly clear it.
    if (size && size.W === w && size.H === h && lastDpr === dpr) return size;
    lastDpr = dpr;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { W: w, H: h };
  }
  size = resize();

  function draw(ms) {
    var W = size.W, H = size.H;
    var cycle = ((ms % CYCLE) + CYCLE) % CYCLE;
    var t = clamp(cycle / ANIM, 0, 1);
    var globalAlpha = 1;
    if (!reduced) {
      if (cycle > CYCLE - FADE) globalAlpha = 1 - (cycle - (CYCLE - FADE)) / FADE;
      else if (cycle < 350) globalAlpha = 0.25 + 0.75 * (cycle / 350);
    }
    // Dots shrink as the scene grows (800 USGS dots vs 367 sample rows).
    var dotScale = clamp(Math.sqrt(367 / Math.max(367, active.length)), 0.55, 1);
    var dotR = Math.max(1.1, clamp(W / 340, 1.5, 2.7) * dotScale);
    var satR = dotR * 0.62;
    var orbit = clamp(W / 95, 4.5, 8);

    ctx.clearRect(0, 0, W, H);
    ctx.save();
    ctx.globalAlpha = globalAlpha;

    // Zone labels
    var fs = clamp(W * 0.0135, 10, 13);
    ctx.font = '700 ' + fs + 'px -apple-system, "Segoe UI", sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(255,255,255,.82)';
    ctx.textAlign = 'left';
    ctx.fillText('L0 · Raw 원본', W * 0.02, H * 0.07);
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(255,170,170,.95)';
    ctx.fillText('L1 경계', BOUNDARY_X * W, H * 0.07);
    ctx.fillStyle = 'rgba(255,255,255,.82)';
    ctx.fillText(scene.clusterZoneLabel, (CLUSTER.x0 + CLUSTER.x1) / 2 * W, H * 0.07);
    ctx.fillText('Mart 마트', (MART.x0 + MART.x1) / 2 * W, H * 0.07);

    // Boundary membrane
    var bx = BOUNDARY_X * W;
    var grad = ctx.createLinearGradient(bx - 14, 0, bx + 14, 0);
    grad.addColorStop(0, 'rgba(224,49,49,0)');
    grad.addColorStop(0.5, 'rgba(224,49,49,.20)');
    grad.addColorStop(1, 'rgba(224,49,49,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(bx - 14, H * 0.12, 28, H * 0.84);
    ctx.strokeStyle = 'rgba(255,120,120,.75)';
    ctx.lineWidth = 1.4;
    ctx.setLineDash([5, 5]);
    ctx.beginPath();
    ctx.moveTo(bx, H * 0.12);
    ctx.lineTo(bx, H * 0.96);
    ctx.stroke();
    ctx.setLineDash([]);

    // Mart heatmap cells (fade in as shapes settle)
    var martIn = smooth((t - 0.55) / 0.3);
    if (martIn > 0) {
      var cw = (MART.x1 - MART.x0) * W / scene.colLabels.length;
      var ch = (MART.y1 - MART.y0) * H / scene.rowLabels.length;
      scene.rowLabels.forEach(function (rowLabel, ri) {
        scene.colLabels.forEach(function (colLabel, ci) {
          var n = activeCellCounts[rowLabel + '|' + colLabel] || 0;
          var x = MART.x0 * W + ci * cw, y = MART.y0 * H + ri * ch;
          ctx.fillStyle = 'rgba(45,212,191,' +
            (martIn * (0.04 + 0.30 * n / scene.maxCell)).toFixed(3) + ')';
          ctx.fillRect(x + 0.5, y + 0.5, cw - 1, ch - 1);
          ctx.strokeStyle = 'rgba(255,255,255,' + (martIn * 0.14).toFixed(3) + ')';
          ctx.lineWidth = 1;
          ctx.strokeRect(x + 0.5, y + 0.5, cw - 1, ch - 1);
        });
        ctx.fillStyle = 'rgba(255,255,255,' + (martIn * 0.75).toFixed(3) + ')';
        ctx.font = '600 ' + clamp(fs - 2, 9, 11) + 'px -apple-system, sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(rowLabel, MART.x0 * W - 5, MART.y0 * H + (ri + 0.5) * ch);
      });
      ctx.font = '600 ' + clamp(fs - 2, 9, 11) + 'px -apple-system, sans-serif';
      scene.colLabels.forEach(function (colLabel, ci) {
        ctx.save();
        ctx.translate(MART.x0 * W + (ci + 0.5) * cw, MART.y0 * H - 4);
        ctx.rotate(-Math.PI / 4);
        ctx.textAlign = 'left';
        ctx.fillStyle = 'rgba(255,255,255,' + (martIn * 0.75).toFixed(3) + ')';
        ctx.fillText(scene.colLabelShort[ci], 0, 0);
        ctx.restore();
      });
    }

    // Cluster halos while shapes hold together
    var haloIn = smooth((t - 0.34) / 0.18) * (1 - smooth((t - 0.66) / 0.2));
    if (haloIn > 0) {
      scene.clusterOrder.forEach(function (key, idx) {
        var n = activeClusterCounts[key] || 0;
        if (!n) return;
        var c = clusterCenter(idx);
        var rgb = clusterRgb[idx] ||
          (clusterRgb[idx] = hslToRgb(E.gifHue(key), 0.62, 0.55));
        ctx.beginPath();
        ctx.arc(c.x * W, c.y * H,
          Math.min(30, 4 + 2.4 * Math.sqrt(n) * clamp(W / 760, 0.42, 1)),
          0, Math.PI * 2);
        ctx.fillStyle = 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',' +
          (haloIn * 0.13).toFixed(3) + ')';
        ctx.fill();
      });
    }

    // Particles
    active.forEach(function (p) {
      var u = clamp((t - p.delay) / (1 - p.delay), 0, 1);
      var startX = (-0.03 + p.r1 * 0.07) * W;
      var startY = (0.15 + p.r2 * 0.78) * H;
      var preX = (0.245 + p.r3 * 0.035) * W;
      var preY = (0.15 + p.r2 * 0.78) * H;
      var x, y, cross = 0, martMix = 0, alpha = 1;

      if (p.reject) {
        if (u < 0.3) {
          var a = smooth(u / 0.3);
          x = lerp(startX, preX, a); y = lerp(startY, preY, a);
        } else {
          var b = smooth((u - 0.3) / 0.16);
          x = lerp(preX, bx - 3, b); y = preY + Math.sin(p.r1 * 20) * 4 * b;
          alpha = 1 - b;
          cross = b;
        }
        if (alpha <= 0.01) return;
      } else {
        var cp = clusterPos(p, W, H);
        var mp = martPos(p, W, H);
        if (u < 0.3) {
          var a2 = smooth(u / 0.3);
          x = lerp(startX, preX, a2); y = lerp(startY, preY, a2);
        } else if (u < 0.52) {
          var b2 = smooth((u - 0.3) / 0.22);
          x = lerp(preX, cp.x, b2); y = lerp(preY, cp.y, b2);
          cross = smooth((x / W - (BOUNDARY_X - 0.035)) / 0.07);
        } else if (u < 0.7) {
          // Waggle inside the shape.
          x = cp.x + Math.sin(ms / 420 + p.seed) * 1.4;
          y = cp.y + Math.cos(ms / 380 + p.seed * 1.7) * 1.2;
          cross = 1;
        } else {
          var c2 = smooth((u - 0.7) / 0.24);
          x = lerp(cp.x, mp.x, c2); y = lerp(cp.y, mp.y, c2);
          cross = 1;
          martMix = c2;
        }
      }

      // Column satellite dots (only before / at the boundary)
      if (cross < 1) {
        var rot = ms / 900 + p.r1 * Math.PI * 2;
        for (var s = 0; s < 4; s++) {
          var isId = s < 2;
          var ang = rot + s * Math.PI / 2;
          var ox = Math.cos(ang) * orbit, oy = Math.sin(ang) * orbit * 0.8;
          ctx.fillStyle = isId ? ID_RGB : QUASI_RGB;
          if (isId) {
            // Direct identifiers crumble: drift out, split, fade.
            var d = cross;
            ctx.globalAlpha = globalAlpha * alpha * (1 - d);
            if (d > 0.02) {
              for (var f = 0; f < 3; f++) {
                var fa = ang + (f - 1) * 0.9 + p.r3 * 2;
                var fd = d * (6 + f * 4);
                ctx.beginPath();
                ctx.arc(x + ox + Math.cos(fa) * fd, y + oy + Math.sin(fa) * fd,
                  satR * (1 - d * 0.6), 0, Math.PI * 2);
                ctx.fill();
              }
            } else {
              ctx.beginPath();
              ctx.arc(x + ox, y + oy, satR, 0, Math.PI * 2);
              ctx.fill();
            }
          } else {
            // Quasi-identifiers collapse into the core (generalized).
            var shrink = 1 - cross;
            ctx.globalAlpha = globalAlpha * alpha * (0.35 + 0.65 * shrink);
            ctx.beginPath();
            ctx.arc(x + ox * shrink, y + oy * shrink, satR * (0.4 + 0.6 * shrink), 0, Math.PI * 2);
            ctx.fill();
          }
        }
        ctx.globalAlpha = globalAlpha;
      }

      // Main dot: amber raw -> cluster color at the boundary -> mart teal.
      var col = p.reject
        ? mixRgb(RAW_RGB, p.rgb, 0.75)
        : mixRgb(RAW_RGB, p.rgb, cross);
      if (!p.reject && martMix > 0) {
        var base = [lerp(RAW_RGB[0], p.rgb[0], cross),
                    lerp(RAW_RGB[1], p.rgb[1], cross),
                    lerp(RAW_RGB[2], p.rgb[2], cross)];
        col = mixRgb(base, MART_RGB, martMix * 0.85);
      }
      ctx.globalAlpha = globalAlpha * alpha;
      ctx.fillStyle = col;
      if (martMix > 0.55) {
        var sq = dotR * 1.9;
        ctx.fillRect(x - sq / 2, y - sq / 2, sq, sq);
      } else {
        ctx.beginPath();
        ctx.arc(x, y, dotR, 0, Math.PI * 2);
        ctx.fill();
        if (cross < 1 && !p.reject) {
          // Identifier ring: red before the boundary, cluster color after.
          ctx.strokeStyle = cross < 0.5 ? ID_RGB : col;
          ctx.lineWidth = 1.1;
          ctx.beginPath();
          ctx.arc(x, y, dotR + 1.6, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
      ctx.globalAlpha = globalAlpha;
    });

    ctx.restore();
  }

  /* ---------- Loop / visibility / controls ---------- */
  function frame() {
    rafId = null;
    if (!playing || !visible || reduced) return;
    draw(elapsed());
    rafId = requestAnimationFrame(frame);
  }
  function ensureLoop() {
    if (playing && visible && !reduced && rafId === null &&
        typeof requestAnimationFrame === 'function') {
      if (startStamp === null) startStamp = now();
      rafId = requestAnimationFrame(frame);
    }
  }
  function pauseLoop() {
    baseElapsed = elapsed();
    startStamp = null;
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
  }

  if (toggleBtn) {
    if (reduced) {
      toggleBtn.disabled = true;
      toggleBtn.textContent = '⏸ Reduced motion';
      toggleBtn.setAttribute('aria-pressed', 'false');
    } else {
      toggleBtn.textContent = '⏸ Pause';
      toggleBtn.setAttribute('aria-pressed', 'true');
      toggleBtn.addEventListener('click', function () {
        playing = !playing;
        toggleBtn.textContent = playing ? '⏸ Pause' : '▶ Play';
        toggleBtn.setAttribute('aria-pressed', playing ? 'true' : 'false');
        if (playing) ensureLoop();
        else { pauseLoop(); draw(baseElapsed); }
      });
    }
  }

  if (typeof IntersectionObserver !== 'undefined') {
    new IntersectionObserver(function (entries) {
      var was = visible;
      visible = entries[0].isIntersecting;
      if (!visible && was) pauseLoop();
      else if (visible && !was) {
        if (reduced) draw(ANIM);
        else ensureLoop();
      }
    }, { threshold: 0.05 }).observe(canvas);
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) pauseLoop();
    else if (visible) ensureLoop();
  });

  function onResize() {
    size = resize();
    draw(reduced ? ANIM : elapsed());
  }
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(onResize).observe(canvas);
  } else if (window.addEventListener) {
    window.addEventListener('resize', onResize);
  }

  // Timeline scrubber integration: app.js dispatches layerline:day from
  // renderDay (both manual scrubbing and its Play button). Stepping one day
  // forward keeps the cycle running so new dots join; jumping restarts.
  document.addEventListener('layerline:day', function (ev) {
    var day = ev && ev.detail ? ev.detail.day : currentDay;
    setDay(day, day === currentDay + 1);
  });
  if (range) {
    range.addEventListener('input', function () {
      // Fallback if app.js event is unavailable; setDay is idempotent here
      // because renderDay fires the event first with the same value.
      if (Number(range.value) !== currentDay) setDay(Number(range.value), false);
    });
  }

  setLegend();
  refreshActive();
  restart();
  if (reduced) draw(ANIM);
  ensureLoop();

  // Scene switching for the USGS preset (app.js) + smoke tests.
  window.LayerlineDots = {
    countsForDay: sampleCountsForDay,
    setDay: setDay,
    particleCount: sampleScene.particles.length,
    gifCount: sampleScene.clusterOrder.length,
    mode: function () { return scene.mode; },
    activeCount: function () { return active.length; },
    setUsgsScene: function (displayRows, meta) {
      activate(buildUsgsScene(displayRows, meta || {}));
    },
    setSampleScene: function () {
      activate(sampleScene);
    }
  };
})();
