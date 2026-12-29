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
    { re: /(주민등록|여권번호|계좌번호|카드번호|신용카드|ssn|passport)/i, concept: 'GovernmentOrFinancialId', sensitivity: 'identifier', treatment: 'delete' },
    { re: /(e[-_ ]?mail|이메일)/i, concept: 'ContactInfo', sensitivity: 'identifier', treatment: 'delete' },
    { re: /(phone|mobile|전화|휴대|연락처|(^|_)tel($|_))/i, concept: 'ContactInfo', sensitivity: 'identifier', treatment: 'delete' },
    { re: /(^|_)(username|user_name|login_id)($|_)/i, concept: 'Identifier', sensitivity: 'identifier', treatment: 'tokenize' },
    { re: /(^|_)(name|이름|성명|고객명|회원명)($|_)/i, concept: 'PersonName', sensitivity: 'identifier', treatment: 'delete' },
    { re: /(birth|dob|생년|생일)/i, concept: 'DateOfBirth', sensitivity: 'quasi', treatment: 'generalize' },
    { re: /(^|_)(url|link|링크)($|_)/i, concept: 'SourceLink', sensitivity: 'identifier', treatment: 'delete' },
    { re: /(^|_)(place|장소)($|_)/i, concept: 'LocationDetail', sensitivity: 'quasi', treatment: 'delete' },
    { re: /(^|_)(lat|latitude|lon|lng|longitude)($|_)|위도|경도|좌표/i, concept: 'PreciseCoordinates', sensitivity: 'quasi', treatment: 'generalize' },
    { re: /(address|주소|region|지역|도시|(^|_)city($|_))/i, concept: 'Location', sensitivity: 'quasi', treatment: 'generalize' },
    { re: /(^|_)(mag|magnitude|규모)($|_)/i, concept: 'Magnitude', sensitivity: 'general', treatment: 'generalize' },
    { re: /(^|_)(depth|깊이)($|_)|_km$/i, concept: 'Depth', sensitivity: 'general', treatment: 'generalize' },
    { re: /(^|_)(status|type|net|magtype|category|종류|상태)($|_)/i, concept: 'Category', sensitivity: 'general', treatment: 'normalize' },
    { re: /(^|_)(id|key|no|번호|식별|회원번호|고객번호|user|member|customer)($|_)/i, concept: 'Identifier', sensitivity: 'identifier', treatment: 'tokenize' },
    { re: /(^|_)(date|time|datetime|timestamp)($|_)|_at$|일시|날짜|시간|일자/i, concept: 'EventTime', sensitivity: 'general', treatment: 'normalize' },
    { re: /(amount|price|cost|금액|가격|매출|결제)/i, concept: 'MonetaryAmount', sensitivity: 'general', treatment: 'normalize' },
    { re: /(^|_)(age|나이|연령)($|_)|연령대/i, concept: 'Age', sensitivity: 'quasi', treatment: 'generalize' },
    { re: /(gender|성별|(^|_)sex($|_))/i, concept: 'Demographics', sensitivity: 'quasi', treatment: 'generalize' }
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
  // Duplicate or empty headers would silently overwrite earlier columns
  // when rows become objects, so make them unique (a, a_2, col_3, ...).
  // '__proto__' is renamed too: assigning it on a plain object does not
  // create a normal property.
  function dedupeHeaders(headers) {
    var seen = {};
    return headers.map(function (h, i) {
      var name = String(h === null || h === undefined ? '' : h).trim() || ('col_' + (i + 1));
      if (name === '__proto__') name = '__proto___col';
      if (seen[name]) { var n = ++seen[name]; name = name + '_' + n; }
      else seen[name] = 1;
      return name;
    });
  }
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
      } else if (ch === '"' && field === '') inQuotes = true;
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
    var headers = dedupeHeaders(rows[0]);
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
    if (!arr.some(function (item) { return item && typeof item === 'object' && !Array.isArray(item); })) {
      throw new Error('JSON array contains no objects to use as table rows');
    }
    var headers = [];
    arr.forEach(function (item) {
      if (item && typeof item === 'object') Object.keys(item).forEach(function (h) {
        if (headers.indexOf(h) < 0) headers.push(h);
      });
    });
    var rawHeaders = headers;
    headers = dedupeHeaders(headers);
    var rows = arr.map(function (item) {
      var obj = {};
      headers.forEach(function (h, idx) {
        var v = item ? item[rawHeaders[idx]] : '';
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
    if (age < 0 || age > 130) return 'unknown';
    if (age < 20) return '10s';
    if (age >= 70) return '70s+';
    return Math.floor(age / 10) * 10 + 's';
  }
  function regionCoarse(detail) {
    var head = String(detail || '').split(' ')[0];
    return head.replace(/(특별자치도|특별자치시|특별시|광역시|도)$/, '') || 'unknown';
  }
  function parseAmount(value) {
    if (typeof value === 'number') return isFinite(value) ? value : null;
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
      var memberKey = row.member_key;
      if (typeof memberKey === 'string') memberKey = memberKey.trim();
      if (memberKey === '' || memberKey === null || memberKey === undefined) {
        return reject('missing member_key');
      }
      // Objects/arrays would all stringify to the same hash input and
      // collapse distinct members into one gif.
      if ((typeof memberKey !== 'string' && typeof memberKey !== 'number') ||
          (typeof memberKey === 'number' && !isFinite(memberKey))) {
        return reject('invalid member_key');
      }
      var amount = parseAmount(row.amount);
      if (amount === null) return reject('invalid amount: ' + row.amount);
      var eventDate = parseEventDate(row.event_at);
      if (!eventDate) return reject('invalid timestamp: ' + row.event_at);
      var eventType = String(row.event_type || '').trim().toLowerCase() || 'unknown';
      // Signature over normalized values, so ' PURCHASE '/'₩12,000' and
      // 'purchase'/12000 are the same event for duplicate detection.
      // Include time-of-day: same member/type/amount on one day at
      // different times are distinct events, not duplicates.
      var timeMatch = String(row.event_at || '').match(/(\d{1,2}):(\d{2})/);
      var timeKey = timeMatch
        ? ('0' + timeMatch[1]).slice(-2) + ':' + timeMatch[2]
        : String(row.event_at || '');
      var signature = JSON.stringify([String(memberKey), eventType, amount, eventDate, timeKey]);
      if (state.seenSignatures.has(signature)) return reject('duplicate row');
      state.seenSignatures.add(signature);

      var reg = coRegister(state, day, memberKey);
      if (!registrations[memberKey]) {
        registrations[memberKey] = { gif: reg.gif, hash: reg.hash, kind: reg.kind };
      }
      // transform (reader): receives no plaintext identifiers in output
      conformed.push({
        gif: reg.gif,
        age_band: ageBand(row.birth_date),
        region_coarse: regionCoarse(row.region_detail),
        event_type: eventType,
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

  /* ---------- USGS open-data preset ----------
     Live preset: USGS earthquake feed (all_week.geojson, no key, CORS *).
     Earthquake locations are NOT personal data; this preset demonstrates
     the pipeline structure (ingest -> classify -> boundary -> mart) on
     real, minute-fresh open data. Column policy, per open-data research:
       event_id          -> tokenize (event_token)
       place, url        -> delete at the boundary
       latitude/longitude-> generalize to a 5-degree grid cell
       exact_time        -> generalize to event_date + hour bucket
       mag               -> generalize to a magnitude band
       depth_km          -> generalize to a depth band
       net/status/type/magType -> keep (normalized category)
     Source: U.S. Geological Survey (US public domain, credit USGS). */
  var USGS_HEADERS = ['event_id', 'place', 'exact_time', 'latitude', 'longitude',
    'depth_km', 'mag', 'magType', 'net', 'status', 'type', 'url'];
  var MAG_BANDS = ['<1', '1-2', '2-3', '3-4', '4-5', '5+', 'unknown'];

  function usgsRowsFromGeoJSON(data) {
    if (!data || !Array.isArray(data.features)) {
      throw new Error('USGS feed is not GeoJSON with a features array');
    }
    var rows = data.features.map(function (f) {
      var p = (f && f.properties) || {};
      var coords = (f && f.geometry && Array.isArray(f.geometry.coordinates))
        ? f.geometry.coordinates : [];
      var t = Number(p.time);
      return {
        event_id: f && f.id !== undefined && f.id !== null ? String(f.id) : '',
        place: p.place === null || p.place === undefined ? '' : String(p.place),
        exact_time: isFinite(t) && t > 0 ? new Date(t).toISOString() : '',
        latitude: coords.length > 1 ? coords[1] : '',
        longitude: coords.length > 0 ? coords[0] : '',
        depth_km: coords.length > 2 ? coords[2] : '',
        mag: p.mag === undefined ? null : p.mag,
        magType: p.magType || '',
        net: p.net || '',
        status: p.status || '',
        type: p.type || '',
        url: p.url || ''
      };
    });
    return { headers: USGS_HEADERS.slice(), rows: rows };
  }

  function magBand(mag) {
    if (mag === null || mag === undefined || mag === '') return 'unknown';
    var m = Number(mag);
    if (!isFinite(m)) return 'unknown';
    if (m < 1) return '<1';
    if (m < 2) return '1-2';
    if (m < 3) return '2-3';
    if (m < 4) return '3-4';
    if (m < 5) return '4-5';
    return '5+';
  }
  function depthBand(depthKm) {
    if (depthKm === null || depthKm === undefined || depthKm === '') return 'unknown';
    var d = Number(depthKm);
    if (!isFinite(d)) return 'unknown';
    if (d < 10) return '<10km';
    if (d < 70) return '10-70km';
    if (d < 300) return '70-300km';
    return '300km+';
  }
  // 5-degree grid cell, named by its south-west corner (e.g. "35N 120W").
  function coordGrid(lat, lon) {
    if (lat === null || lat === undefined || lat === '' ||
        lon === null || lon === undefined || lon === '') return null;
    var la = Number(lat), lo = Number(lon);
    if (!isFinite(la) || !isFinite(lo) || la < -90 || la > 90 || lo < -180 || lo > 180) {
      return null;
    }
    var latCell = Math.floor(la / 5) * 5;
    var lonCell = Math.floor(lo / 5) * 5;
    return (latCell >= 0 ? latCell + 'N' : (-latCell) + 'S') + ' ' +
           (lonCell >= 0 ? lonCell + 'E' : (-lonCell) + 'W');
  }
  function usgsEventToken(eventId) {
    return 'evt_' + sha256Hex('usgs-event:' + eventId).slice(0, 10);
  }

  function transformUsgsRows(rows) {
    var conformed = [], rejects = [], seenIds = {};
    rows.forEach(function (row) {
      function reject(reason) { rejects.push({ reason: reason, row: row }); }
      var eventId = String(row.event_id === null || row.event_id === undefined
        ? '' : row.event_id).trim();
      if (!eventId) return reject('missing event_id');
      if (seenIds[eventId]) return reject('duplicate event_id');
      var when = new Date(row.exact_time);
      if (isNaN(when.getTime())) return reject('invalid exact_time');
      var grid = coordGrid(row.latitude, row.longitude);
      if (!grid) return reject('invalid coordinates');
      seenIds[eventId] = true;
      var iso = when.toISOString();
      // Boundary output: no place, url, precise coordinates, or exact time.
      conformed.push({
        event_token: usgsEventToken(eventId),
        net: String(row.net || 'unknown').trim().toLowerCase() || 'unknown',
        status: String(row.status || 'unknown').trim().toLowerCase() || 'unknown',
        mag_type: String(row.magType || 'unknown').trim().toLowerCase() || 'unknown',
        type: String(row.type || 'unknown').trim().toLowerCase() || 'unknown',
        mag_band: magBand(row.mag),
        depth_band: depthBand(row.depth_km),
        coord_grid: grid,
        event_date: iso.slice(0, 10),
        event_hour: iso.slice(11, 13) + ':00'
      });
    });

    var cellTotals = {}, byNet = {}, grids = {}, daysSeen = {}, maxCell = 0;
    conformed.forEach(function (r) {
      var key = r.mag_band + '|' + r.event_date;
      cellTotals[key] = (cellTotals[key] || 0) + 1;
      if (cellTotals[key] > maxCell) maxCell = cellTotals[key];
      byNet[r.net] = (byNet[r.net] || 0) + 1;
      grids[r.coord_grid] = true;
      daysSeen[r.event_date] = true;
    });
    var rejectReasons = {};
    rejects.forEach(function (r) {
      rejectReasons[r.reason] = (rejectReasons[r.reason] || 0) + 1;
    });
    return {
      conformed: conformed,
      rejects: rejects,
      stats: {
        rawTotal: rows.length,
        conformedTotal: conformed.length,
        rejectTotal: rejects.length,
        rejectReasons: rejectReasons,
        distinctTokens: conformed.length,
        coordGrids: Object.keys(grids).length,
        nets: Object.keys(byNet).length
      },
      mart: {
        days: Object.keys(daysSeen).sort(),
        bands: MAG_BANDS.filter(function (b) {
          return conformed.some(function (r) { return r.mag_band === b; });
        }),
        cellTotals: cellTotals,
        maxCell: maxCell,
        byNet: Object.keys(byNet).sort(function (a, b) {
          return byNet[b] - byNet[a];
        }).map(function (net) { return { net: net, count: byNet[net] }; })
      }
    };
  }

  // Dot rendering cap: keep the most recent rows (by date + hour bucket)
  // so a 1,900-row feed stays at a readable, performant dot count.
  // Statistics and the mart table always cover every conformed row.
  function capConformedForDots(conformed, cap) {
    if (!cap || conformed.length <= cap) {
      return { display: conformed.slice(), capped: false, total: conformed.length };
    }
    var sorted = conformed.slice().sort(function (a, b) {
      var ka = a.event_date + 'T' + a.event_hour;
      var kb = b.event_date + 'T' + b.event_hour;
      return ka < kb ? 1 : (ka > kb ? -1 : 0);
    });
    return { display: sorted.slice(0, cap), capped: true, total: conformed.length };
  }

  /* ---------- Shared presentation helpers ---------- */
  // One hue per gif, shared by app.js chips and dots.js shapes so the
  // same pseudonym is the same color everywhere on the page.
  function gifHue(gif) {
    var h = 0;
    var s = String(gif);
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
    return h;
  }
  var AGE_BANDS = ['10s', '20s', '30s', '40s', '50s', '60s', '70s+'];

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

  // Heatmap layout shared by the mart chart (app.js) and the dot
  // visualization's mart cells (dots.js): same age order, same region
  // order (by volume), same cell totals.
  function martLayout(conformed) {
    var cellTotals = {}, regionTotals = {}, maxCell = 0;
    conformed.forEach(function (r) {
      var key = r.age_band + '|' + r.region_coarse;
      cellTotals[key] = (cellTotals[key] || 0) + 1;
      if (cellTotals[key] > maxCell) maxCell = cellTotals[key];
      regionTotals[r.region_coarse] = (regionTotals[r.region_coarse] || 0) + 1;
    });
    return {
      ageBands: AGE_BANDS.filter(function (a) {
        return conformed.some(function (r) { return r.age_band === a; });
      }),
      regions: Object.keys(regionTotals).sort(function (a, b) {
        return regionTotals[b] - regionTotals[a];
      }),
      cellTotals: cellTotals,
      maxCell: maxCell
    };
  }

  var api = {
    sha256Hex: sha256Hex, hmacSha256Hex: hmacSha256Hex,
    COLUMNS: COLUMNS, ENTITIES: ENTITIES, PERSONAS: PERSONAS,
    classifyColumn: classifyColumn, dedupeHeaders: dedupeHeaders,
    parseDelimited: parseDelimited, parseJSONTables: parseJSONTables,
    generateSampleData: generateSampleData, dateOfDay: dateOfDay, BASE_DATE: BASE_DATE,
    ageBand: ageBand, regionCoarse: regionCoarse, parseAmount: parseAmount, parseEventDate: parseEventDate,
    RETURN_WINDOW_DAYS: RETURN_WINDOW_DAYS, saltForDay: saltForDay, dailyHash: dailyHash,
    createState: createState, coRegister: coRegister, processDay: processDay,
    runPipeline: runPipeline, martAggregates: martAggregates,
    gifHue: gifHue, AGE_BANDS: AGE_BANDS, martLayout: martLayout,
    USGS_HEADERS: USGS_HEADERS, MAG_BANDS: MAG_BANDS,
    usgsRowsFromGeoJSON: usgsRowsFromGeoJSON, magBand: magBand,
    depthBand: depthBand, coordGrid: coordGrid,
    transformUsgsRows: transformUsgsRows, capConformedForDots: capConformedForDots
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.LayerlineEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
