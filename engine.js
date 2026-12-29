/* Layerline prototype engine — pure JS, runs in browser and Node.
   Pseudonymization boundary simulation:
   plaintext member_key enters L1 only; daily_hash = HMAC(salt_D, member_key);
   crosswalk maps daily_hash -> stable gif; salt rotates daily and is retained
   for a 7-day return window, after which a returning member is "forgotten"
   and receives a new gif. Production would hold salts/keys in KMS or
   Secrets Manager and issue random UUID gifs; here everything is
   deterministic so the demo and tests are reproducible. */
(function (global) {
  'use strict';

  /* ---------- SHA-256 (sync, dependency-free) ---------- */
  function firstPrimes(n) {
    var primes = [], c = 2;
    while (primes.length < n) {
      var ok = true;
      for (var i = 0; i < primes.length && primes[i] * primes[i] <= c; i++) {
        if (c % primes[i] === 0) { ok = false; break; }
      }
      if (ok) primes.push(c);
      c++;
    }
    return primes;
  }
  var P64 = firstPrimes(64);
  var K = P64.map(function (p) { return Math.floor((Math.cbrt(p) % 1) * 4294967296) >>> 0; });
  var H_INIT = P64.slice(0, 8).map(function (p) { return Math.floor((Math.sqrt(p) % 1) * 4294967296) >>> 0; });

  function rotr(x, n) { return ((x >>> n) | (x << (32 - n))) >>> 0; }

  function sha256Bytes(input) {
    var bytes = Array.prototype.slice.call(input);
    var bitLen = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    // 64-bit length (demo inputs are small; high word is 0)
    bytes.push(0, 0, 0, 0);
    bytes.push((bitLen >>> 24) & 0xff, (bitLen >>> 16) & 0xff, (bitLen >>> 8) & 0xff, bitLen & 0xff);
    var H = H_INIT.slice();
    var w = new Array(64);
    for (var block = 0; block < bytes.length; block += 64) {
      var t;
      for (t = 0; t < 16; t++) {
        w[t] = ((bytes[block + t * 4] << 24) | (bytes[block + t * 4 + 1] << 16) |
                (bytes[block + t * 4 + 2] << 8) | bytes[block + t * 4 + 3]) >>> 0;
      }
      for (t = 16; t < 64; t++) {
        var s0 = (rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3)) >>> 0;
        var s1 = (rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10)) >>> 0;
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (t = 0; t < 64; t++) {
        var S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
        var ch = ((e & f) ^ (~e & g)) >>> 0;
        var temp1 = (h + S1 + ch + K[t] + w[t]) >>> 0;
        var S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
        var maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
        var temp2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + temp1) >>> 0;
        d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
      }
      H = [(H[0] + a) >>> 0, (H[1] + b) >>> 0, (H[2] + c) >>> 0, (H[3] + d) >>> 0,
           (H[4] + e) >>> 0, (H[5] + f) >>> 0, (H[6] + g) >>> 0, (H[7] + h) >>> 0];
    }
    var out = [];
    H.forEach(function (word) {
      out.push((word >>> 24) & 0xff, (word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff);
    });
    return out;
  }

  function utf8(str) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(str));
    var s = unescape(encodeURIComponent(String(str))), arr = [];
    for (var i = 0; i < s.length; i++) arr.push(s.charCodeAt(i));
    return arr;
  }
  function toHex(bytes) {
    return bytes.map(function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  function sha256Hex(str) { return toHex(sha256Bytes(utf8(str))); }

  function hmacSha256Hex(keyStr, msgStr) {
    var key = Array.prototype.slice.call(utf8(keyStr));
    if (key.length > 64) key = sha256Bytes(key);
    while (key.length < 64) key.push(0);
    var ipad = key.map(function (b) { return b ^ 0x36; });
    var opad = key.map(function (b) { return b ^ 0x5c; });
    var inner = sha256Bytes(ipad.concat(Array.prototype.slice.call(utf8(msgStr))));
    return toHex(sha256Bytes(opad.concat(inner)));
  }

  /* ---------- Deterministic PRNG for sample data ---------- */
  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* ---------- Ontology-lite + governance-lite metadata ---------- */
  var COLUMNS = [
    { name: 'member_key', entity: 'Member', concept: 'MemberIdentifier', sensitivity: 'identifier',
      treatment: 'tokenize', target: 'gif', crossesBoundary: true, retention: 'crosswalk entry: 7 days',
      policy: 'Plaintext stays inside L1. Only the stable pseudonym (gif) crosses.' },
    { name: 'name', entity: 'Member', concept: 'PersonName', sensitivity: 'identifier',
      treatment: 'delete', target: null, crossesBoundary: false, retention: 'not retained past L1',
      policy: 'Direct identifier. Blocked at the boundary.' },
    { name: 'phone', entity: 'Member', concept: 'ContactInfo', sensitivity: 'identifier',
      treatment: 'delete', target: null, crossesBoundary: false, retention: 'not retained past L1',
      policy: 'Direct identifier. Blocked at the boundary.' },
    { name: 'birth_date', entity: 'Member', concept: 'DateOfBirth', sensitivity: 'quasi',
      treatment: 'generalize', target: 'age_band', crossesBoundary: true, retention: 'age band only',
      policy: 'Generalized to a 10-year age band before crossing.' },
    { name: 'region_detail', entity: 'Member', concept: 'Location', sensitivity: 'quasi',
      treatment: 'generalize', target: 'region_coarse', crossesBoundary: true, retention: 'province/city only',
      policy: 'Generalized from district level to province/city level.' },
    { name: 'event_type', entity: 'Event', concept: 'EventType', sensitivity: 'general',
      treatment: 'normalize', target: 'event_type', crossesBoundary: true, retention: 'indefinite (mart)',
      policy: 'Case/whitespace normalized to a controlled vocabulary.' },
    { name: 'amount', entity: 'Event', concept: 'MonetaryAmount', sensitivity: 'general',
      treatment: 'normalize', target: 'amount', crossesBoundary: true, retention: 'indefinite (mart)',
      policy: 'Currency symbols and separators stripped; invalid values rejected.' },
    { name: 'event_at', entity: 'Event', concept: 'EventTime', sensitivity: 'general',
      treatment: 'normalize', target: 'event_date', crossesBoundary: true, retention: 'date only in mart',
      policy: 'Mixed timestamp formats parsed to a date; unparseable rows rejected.' }
  ];

  var ENTITIES = [
    { name: 'Member', description: 'A person. Identified in L0 by member_key, in L2 only by gif.' },
    { name: 'Event', description: 'An activity by a member (login, view, purchase, refund).' }
  ];

  /* ---------- Column classification for ingested tables ---------- */
  var CLASSIFY_RULES = [
    { re: /(e[-_ ]?mail|이메일)/i, concept: 'ContactInfo', sensitivity: 'identifier', treatment: 'delete' },
    { re: /(phone|tel|mobile|전화|휴대|연락처)/i, concept: 'ContactInfo', sensitivity: 'identifier', treatment: 'delete' },
    { re: /(^|_)(name|이름|성명|고객명|회원명)($|_)/i, concept: 'PersonName', sensitivity: 'identifier', treatment: 'delete' },
    { re: /(birth|dob|생년|생일)/i, concept: 'DateOfBirth', sensitivity: 'quasi', treatment: 'generalize' },
    { re: /(address|주소|region|지역|city|도시)/i, concept: 'Location', sensitivity: 'quasi', treatment: 'generalize' },
    { re: /(^|_)(id|key|no|번호|식별|회원번호|고객번호|user|member|customer)($|_)/i, concept: 'Identifier', sensitivity: 'identifier', treatment: 'tokenize' },
    { re: /(date|time|_at$|일시|날짜|시간|일자)/i, concept: 'EventTime', sensitivity: 'general', treatment: 'normalize' },
    { re: /(amount|price|cost|금액|가격|매출|결제)/i, concept: 'MonetaryAmount', sensitivity: 'general', treatment: 'normalize' },
    { re: /(age|나이|연령)/i, concept: 'Age', sensitivity: 'quasi', treatment: 'generalize' },
    { re: /(gender|sex|성별)/i, concept: 'Demographics', sensitivity: 'quasi', treatment: 'generalize' }
  ];
  function classifyColumn(name) {
    for (var i = 0; i < CLASSIFY_RULES.length; i++) {
      if (CLASSIFY_RULES[i].re.test(String(name))) {
        var r = CLASSIFY_RULES[i];
        return { column: name, concept: r.concept, sensitivity: r.sensitivity, treatment: r.treatment };
      }
    }
    return { column: name, concept: 'Unknown', sensitivity: 'general', treatment: 'review' };
  }

  /* ---------- Delimited / JSON parsing for ingestion ---------- */
  function parseDelimited(text) {
    var firstLine = String(text).split(/\r?\n/)[0] || '';
    var delimiter = firstLine.indexOf('\t') >= 0 ? '\t' : ',';
    var rows = [], row = [], field = '', inQuotes = false, s = String(text);
    for (var i = 0; i < s.length; i++) {
      var ch = s[i];
      if (inQuotes) {
        if (ch === '"') {
          if (s[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
        } else field += ch;
      } else if (ch === '"') inQuotes = true;
      else if (ch === delimiter) { row.push(field); field = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && s[i + 1] === '\n') i++;
        row.push(field); field = '';
        if (row.length > 1 || row[0] !== '') rows.push(row);
        row = [];
      } else field += ch;
    }
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
    if (!rows.length) return { headers: [], rows: [] };
    var headers = rows[0].map(function (h) { return h.trim(); });
    var body = rows.slice(1).map(function (r) {
      var obj = {};
      headers.forEach(function (h, idx) { obj[h] = r[idx] !== undefined ? r[idx] : ''; });
      return obj;
    });
    return { headers: headers, rows: body, delimiter: delimiter };
  }

  function parseJSONTables(text) {
    var data = JSON.parse(text);
    var arr = Array.isArray(data) ? data : null;
    if (!arr && data && typeof data === 'object') {
      for (var k in data) if (Array.isArray(data[k])) { arr = data[k]; break; }
    }
    if (!arr) throw new Error('No JSON array found');
    var headers = [];
    arr.forEach(function (item) {
      if (item && typeof item === 'object') Object.keys(item).forEach(function (h) {
        if (headers.indexOf(h) < 0) headers.push(h);
      });
    });
    var rows = arr.map(function (item) {
      var obj = {};
      headers.forEach(function (h) {
        var v = item ? item[h] : '';
        obj[h] = (v === null || v === undefined) ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
      });
      return obj;
    });
    return { headers: headers, rows: rows };
  }

  /* ---------- Sample data: 14 days of member events ---------- */
  var BASE_DATE = '2026-12-01';
  function dateOfDay(day) {
    var d = new Date(Date.UTC(2026, 11, 1 + day));
    return d.toISOString().slice(0, 10);
  }
  var PERSONAS = [
    { id: 'A', label: 'Daily member', member_key: 1001, name: '김민준', phone: '010-1234-1001',
      birth_date: '1991-03-14', region_detail: '서울특별시 강남구 역삼동',
      days: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
      story: 'Appears every day. Salt rotates daily, gif never changes.' },
    { id: 'B', label: 'Returns after 3 days', member_key: 1002, name: '이서연', phone: '010-1234-1002',
      birth_date: '1987-07-02', region_detail: '경기도 성남시 분당구',
      days: [0, 1, 2, 6, 8, 10, 12],
      story: 'Absent 3 days, returns inside the 7-day window: same gif.' },
    { id: 'C', label: 'Returns after 10 days', member_key: 1003, name: '박도현', phone: '010-1234-1003',
      birth_date: '1979-11-25', region_detail: '부산광역시 해운대구 우동',
      days: [0, 1, 12, 13],
      story: 'Absent 10 days, outside the window: forgotten, new gif.' }
  ];

  function generateSampleData() {
    var rnd = mulberry32(20261230);
    var family = ['김', '이', '박', '최', '정', '강', '조', '윤', '장', '임'];
    var given = ['민준', '서연', '도현', '지우', '하은', '준호', '수아', '태양', '예린', '현우', '다은', '승민'];
    var regions = ['서울특별시 마포구 연남동', '서울특별시 송파구 잠실동', '경기도 수원시 영통구',
      '경기도 고양시 일산동구', '인천광역시 연수구 송도동', '부산광역시 부산진구 전포동',
      '대구광역시 수성구 범어동', '대전광역시 유성구 봉명동', '광주광역시 서구 치평동',
      '제주특별자치도 제주시 연동', '강원특별자치도 춘천시 석사동', '충청남도 천안시 서북구'];
    var types = ['login', 'view', 'view', 'purchase', 'purchase', 'refund'];
    var rows = [], seq = 0;

    function fmtTimestamp(day, hour, min, variant) {
      var date = dateOfDay(day);
      var hh = ('0' + hour).slice(-2), mm = ('0' + min).slice(-2);
      if (variant === 0) return date + 'T' + hh + ':' + mm + ':00+09:00';
      if (variant === 1) return date.replace(/-/g, '/') + ' ' + hh + ':' + mm;
      var parts = date.split('-');
      return parts[0] + '년 ' + Number(parts[1]) + '월 ' + Number(parts[2]) + '일 ' + hh + ':' + mm;
    }
    function fmtAmount(amount, variant) {
      if (amount === 0) return 0;
      if (variant === 0) return amount;
      if (variant === 1) return '₩' + amount.toLocaleString('en-US');
      return amount.toLocaleString('en-US') + '원';
    }
    function pushEvent(member, day, forceType) {
      var type = forceType || types[Math.floor(rnd() * types.length)];
      var amount = type === 'purchase' ? (Math.floor(rnd() * 90) + 5) * 1000
        : type === 'refund' ? (Math.floor(rnd() * 30) + 5) * 1000 : 0;
      seq++;
      rows.push({
        day: day,
        member_key: member.member_key,
        name: member.name,
        phone: member.phone,
        birth_date: member.birth_date,
        region_detail: member.region_detail,
        event_type: seq % 17 === 0 ? ' ' + type.toUpperCase() + ' ' : type,
        amount: fmtAmount(amount, seq % 3),
        event_at: fmtTimestamp(day, 8 + Math.floor(rnd() * 13), Math.floor(rnd() * 60), seq % 3)
      });
    }

    PERSONAS.forEach(function (p) {
      p.days.forEach(function (day) { pushEvent(p, day, day % 3 === 0 ? 'purchase' : undefined); });
    });

    var members = [];
    for (var i = 0; i < 36; i++) {
      var birthYear = 1965 + Math.floor(rnd() * 41);
      members.push({
        member_key: 2000 + i,
        name: family[Math.floor(rnd() * family.length)] + given[Math.floor(rnd() * given.length)],
        phone: '010-' + (1000 + Math.floor(rnd() * 9000)) + '-' + (1000 + Math.floor(rnd() * 9000)),
        birth_date: birthYear + '-' + ('0' + (1 + Math.floor(rnd() * 12))).slice(-2) + '-' +
          ('0' + (1 + Math.floor(rnd() * 28))).slice(-2),
        region_detail: regions[Math.floor(rnd() * regions.length)],
        activity: 0.2 + rnd() * 0.55
      });
    }
    for (var day = 0; day < 14; day++) {
      members.forEach(function (m) {
        if (rnd() < m.activity) {
          pushEvent(m, day);
          if (rnd() < 0.3) pushEvent(m, day);
        }
      });
    }

    // Injected quality problems (duplicates / format errors)
    var dupSource = rows.filter(function (r) { return r.member_key === 1001 && r.day === 2; })[0];
    if (dupSource) rows.push(Object.assign({}, dupSource));
    rows.push({ day: 4, member_key: '', name: '미상', phone: '010-0000-0000', birth_date: '1990-01-01',
      region_detail: '서울특별시 중구 명동', event_type: 'purchase', amount: 15000,
      event_at: '2026-12-05T10:00:00+09:00' });
    rows.push({ day: 5, member_key: 2007, name: '오류행', phone: '010-1111-2222', birth_date: '1995-05-05',
      region_detail: '경기도 용인시 수지구', event_type: 'purchase', amount: 'N/A',
      event_at: '2026-12-06T11:00:00+09:00' });
    rows.push({ day: 7, member_key: 2011, name: '시간오류', phone: '010-3333-4444', birth_date: '1988-08-08',
      region_detail: '인천광역시 남동구 구월동', event_type: 'login', amount: 0,
      event_at: '2026-13-45 99:99' });
    var dup2 = rows.filter(function (r) { return r.day === 9 && r.member_key >= 2000; })[0];
    if (dup2) rows.push(Object.assign({}, dup2));

    rows.sort(function (a, b) { return a.day - b.day; });
    return rows;
  }

  /* ---------- Transforms ---------- */
  function ageBand(birthDate, refYear) {
    var year = Number(String(birthDate).slice(0, 4));
    if (!year) return 'unknown';
    var age = (refYear || 2026) - year;
    if (age < 20) return '10s';
    if (age >= 70) return '70s+';
    return Math.floor(age / 10) * 10 + 's';
  }
  function regionCoarse(detail) {
    var head = String(detail || '').split(' ')[0];
    return head.replace(/(특별자치도|특별자치시|특별시|광역시|도)$/, '') || 'unknown';
  }
  function parseAmount(value) {
    if (typeof value === 'number') return value;
    var cleaned = String(value).replace(/[₩,\s원]/g, '');
    if (cleaned === '' || !/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
    return Number(cleaned);
  }
  function parseEventDate(value) {
    var s = String(value || '').trim();
    var m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/) ||
            s.match(/^(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일/);
    if (!m) return null;
    var y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    var dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
    return dt.toISOString().slice(0, 10);
  }

  /* ---------- Pseudonymization engine ---------- */
  var RETURN_WINDOW_DAYS = 7;
  var MASTER_SECRET = 'layerline-demo-master-secret'; // simulation only; production: KMS

  function saltForDay(day) {
    return hmacSha256Hex(MASTER_SECRET, 'salt:' + dateOfDay(day)).slice(0, 32);
  }
  function dailyHash(day, memberKey) {
    return hmacSha256Hex(saltForDay(day), String(memberKey));
  }

  function createState() {
    return { crosswalk: new Map(), gifCounter: 0, prunedTotal: 0, seenSignatures: new Set() };
  }

  function issueGif(state) {
    state.gifCounter++;
    return 'gif_' + sha256Hex('gif:' + state.gifCounter).slice(0, 8);
  }

  /* co-register (writer): the only step that touches plaintext + salt.
     Returns { gif, kind } where kind is 'existing' | 'returning' | 'new'. */
  function coRegister(state, day, memberKey) {
    var today = dailyHash(day, memberKey);
    if (state.crosswalk.has(today)) {
      return { gif: state.crosswalk.get(today).gif, hash: today, kind: 'existing' };
    }
    for (var back = 1; back <= RETURN_WINDOW_DAYS; back++) {
      if (day - back < 0) break;
      var past = dailyHash(day - back, memberKey);
      if (state.crosswalk.has(past)) {
        var gif = state.crosswalk.get(past).gif;
        state.crosswalk.set(today, { gif: gif, day: day });
        return { gif: gif, hash: today, kind: 'returning' };
      }
    }
    var newGif = issueGif(state);
    state.crosswalk.set(today, { gif: newGif, day: day });
    return { gif: newGif, hash: today, kind: 'new' };
  }

  function processDay(state, day, rows) {
    var conformed = [], rejects = [], registrations = {};
    rows.forEach(function (row) {
      function reject(reason) { rejects.push({ day: day, reason: reason, row: row }); }
      if (row.member_key === '' || row.member_key === null || row.member_key === undefined) {
        return reject('missing member_key');
      }
      var signature = [row.member_key, row.event_type, row.amount, row.event_at].join('|');
      if (state.seenSignatures.has(signature)) return reject('duplicate row');
      var amount = parseAmount(row.amount);
      if (amount === null) return reject('invalid amount: ' + row.amount);
      var eventDate = parseEventDate(row.event_at);
      if (!eventDate) return reject('invalid timestamp: ' + row.event_at);
      state.seenSignatures.add(signature);

      var reg = coRegister(state, day, row.member_key);
      if (!registrations[row.member_key]) {
        registrations[row.member_key] = { gif: reg.gif, hash: reg.hash, kind: reg.kind };
      }
      // transform (reader): receives no plaintext identifiers in output
      conformed.push({
        gif: reg.gif,
        age_band: ageBand(row.birth_date),
        region_coarse: regionCoarse(row.region_detail),
        event_type: String(row.event_type).trim().toLowerCase(),
        amount: amount,
        event_date: eventDate,
        day: day
      });
    });
    // Retention: crosswalk entries older than the return window are deleted,
    // so a leak exposes at most the last 7 days of mappings.
    var pruned = 0;
    state.crosswalk.forEach(function (entry, hash) {
      if (entry.day < day - RETURN_WINDOW_DAYS) { state.crosswalk.delete(hash); pruned++; }
    });
    state.prunedTotal += pruned;
    return { conformed: conformed, rejects: rejects, registrations: registrations, pruned: pruned };
  }

  function runPipeline(rows) {
    var state = createState();
    var days = [], allConformed = [], allRejects = [];
    for (var day = 0; day < 14; day++) {
      var dayRows = rows.filter(function (r) { return r.day === day; });
      var result = processDay(state, day, dayRows);
      allConformed = allConformed.concat(result.conformed);
      allRejects = allRejects.concat(result.rejects);
      var personas = {};
      PERSONAS.forEach(function (p) {
        var reg = result.registrations[p.member_key];
        personas[p.id] = reg
          ? { present: true, gif: reg.gif, hash: reg.hash, kind: reg.kind }
          : { present: false };
      });
      var active = {};
      result.conformed.forEach(function (r) { active[r.gif] = true; });
      days.push({
        day: day, date: dateOfDay(day), salt: saltForDay(day),
        rawCount: dayRows.length, conformedCount: result.conformed.length,
        rejectCount: result.rejects.length, activeGifs: Object.keys(active).length,
        crosswalkSize: state.crosswalk.size, pruned: result.pruned, personas: personas
      });
    }
    var rejectReasons = {};
    allRejects.forEach(function (r) { rejectReasons[r.reason] = (rejectReasons[r.reason] || 0) + 1; });
    var distinctGifs = {};
    allConformed.forEach(function (r) { distinctGifs[r.gif] = true; });
    return {
      days: days, conformed: allConformed, rejects: allRejects,
      stats: {
        rawTotal: rows.length, conformedTotal: allConformed.length,
        rejectTotal: allRejects.length, rejectReasons: rejectReasons,
        distinctGifs: Object.keys(distinctGifs).length,
        prunedTotal: state.prunedTotal, finalCrosswalkSize: state.crosswalk.size
      }
    };
  }

  /* ---------- Mart aggregates ---------- */
  function martAggregates(conformed) {
    var byAgeRegion = {}, byEvent = {};
    conformed.forEach(function (r) {
      var key = r.age_band + '|' + r.region_coarse;
      byAgeRegion[key] = (byAgeRegion[key] || 0) + 1;
      if (!byEvent[r.event_type]) byEvent[r.event_type] = { count: 0, amount: 0 };
      byEvent[r.event_type].count++;
      byEvent[r.event_type].amount += r.amount;
    });
    return { byAgeRegion: byAgeRegion, byEvent: byEvent };
  }

  var api = {
    sha256Hex: sha256Hex, hmacSha256Hex: hmacSha256Hex,
    COLUMNS: COLUMNS, ENTITIES: ENTITIES, PERSONAS: PERSONAS,
    classifyColumn: classifyColumn, parseDelimited: parseDelimited, parseJSONTables: parseJSONTables,
    generateSampleData: generateSampleData, dateOfDay: dateOfDay, BASE_DATE: BASE_DATE,
    ageBand: ageBand, regionCoarse: regionCoarse, parseAmount: parseAmount, parseEventDate: parseEventDate,
    RETURN_WINDOW_DAYS: RETURN_WINDOW_DAYS, saltForDay: saltForDay, dailyHash: dailyHash,
    createState: createState, coRegister: coRegister, processDay: processDay,
    runPipeline: runPipeline, martAggregates: martAggregates
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.LayerlineEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
