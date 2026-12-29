/* Node tests for the fetch-proxy SSRF policy. No network access:
 * every case is decided by validate.js, or by handler paths that reject
 * before any DNS/HTTP happens.
 * Run: node backend/fetch-proxy/fetch-proxy.test.js
 */
'use strict';
const assert = require('assert');
const V = require('./validate');
const { handler } = require('./index');

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('ok - ' + name);
}
async function checkAsync(name, fn) {
  await fn();
  passed++;
  console.log('ok - ' + name);
}
function throwsCode(fn, code) {
  assert.throws(fn, (err) => err instanceof V.ValidationError && err.code === code);
}

check('public http/https URLs are accepted', () => {
  assert.strictEqual(V.parseAndValidateUrl('https://example.com/data.csv').hostname, 'example.com');
  // Explicit default port is accepted (URL parser normalizes it away).
  assert.strictEqual(V.parseAndValidateUrl('http://example.com:80/a?b=1').hostname, 'example.com');
  assert.strictEqual(V.parseAndValidateUrl('https://8.8.8.8/data.json').hostname, '8.8.8.8');
});

check('non-http(s) schemes are blocked', () => {
  for (const u of ['file:///etc/passwd', 'ftp://example.com/x', 'gopher://example.com/', 'javascript:alert(1)']) {
    throwsCode(() => V.parseAndValidateUrl(u), 'BLOCKED_SCHEME');
  }
});

check('embedded credentials and non-default ports are blocked', () => {
  throwsCode(() => V.parseAndValidateUrl('https://user:pass@example.com/'), 'INVALID_URL');
  throwsCode(() => V.parseAndValidateUrl('http://example.com:8080/'), 'BLOCKED_PORT');
  throwsCode(() => V.parseAndValidateUrl('https://example.com:8443/'), 'BLOCKED_PORT');
  throwsCode(() => V.parseAndValidateUrl('not a url'), 'INVALID_URL');
  throwsCode(() => V.parseAndValidateUrl(''), 'INVALID_URL');
  throwsCode(() => V.parseAndValidateUrl(undefined), 'INVALID_URL');
});

check('internal hostnames are blocked', () => {
  for (const u of ['http://localhost/admin', 'http://foo.localhost/', 'http://printer.local/',
                   'http://db.internal/', 'http://router.home.arpa/']) {
    throwsCode(() => V.parseAndValidateUrl(u), 'BLOCKED_ADDRESS');
  }
});

check('private / loopback / metadata IP literals are blocked', () => {
  const blocked = [
    '127.0.0.1', '127.1.2.3', '10.0.0.5', '172.16.0.1', '172.31.255.255',
    '192.168.1.1', '169.254.169.254', '169.254.1.1', '0.0.0.0', '0.1.2.3',
    '100.64.0.1', '100.127.255.255', '198.18.0.1', '192.0.2.1',
    '198.51.100.1', '203.0.113.1', '224.0.0.1', '255.255.255.255'
  ];
  for (const ip of blocked) {
    assert.strictEqual(V.isBlockedIp(ip), true, ip);
    throwsCode(() => V.parseAndValidateUrl('http://' + ip + '/'), 'BLOCKED_ADDRESS');
  }
  // Exotic IPv4 encodings are normalized by the URL parser, then blocked.
  throwsCode(() => V.parseAndValidateUrl('http://0x7f.0.0.1/'), 'BLOCKED_ADDRESS');
  throwsCode(() => V.parseAndValidateUrl('http://2130706433/'), 'BLOCKED_ADDRESS');
});

check('public IPv4 addresses are allowed, range boundaries respected', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1',
                    '100.63.255.255', '100.128.0.1', '192.169.0.1', '11.0.0.1']) {
    assert.strictEqual(V.isBlockedIp(ip), false, ip);
  }
});

check('IPv6 loopback / link-local / unique-local / mapped-v4 are blocked', () => {
  const blocked = ['::1', '::', 'fe80::1', 'febf::1', 'fc00::1', 'fd12:3456::1',
                   'ff02::1', '2001:db8::1', 'fec0::1', '2001::1', '2001:2::1', '2001:20::1', '5f00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1',
                   '::ffff:169.254.169.254', '64:ff9b::a9fe:a9fe', '2002:7f00:1::1'];
  for (const ip of blocked) assert.strictEqual(V.isBlockedIp(ip), true, ip);
  throwsCode(() => V.parseAndValidateUrl('http://[::1]/'), 'BLOCKED_ADDRESS');
  for (const ip of ['2606:4700:4700::1111', '::ffff:8.8.8.8', '2001:4860:4860::8888']) {
    assert.strictEqual(V.isBlockedIp(ip), false, ip);
  }
  assert.strictEqual(V.isBlockedIp('not-an-ip'), true); // fail closed
});

check('DNS answers: all-public passes, any private address rejects all', () => {
  const ok = V.assertPublicAddresses(
    [{ address: '93.184.216.34', family: 4 }, { address: '2606:2800:21f:cb07::1', family: 6 }],
    'example.com'
  );
  assert.strictEqual(ok.length, 2);
  throwsCode(
    () => V.assertPublicAddresses(
      [{ address: '93.184.216.34', family: 4 }, { address: '169.254.169.254', family: 4 }],
      'rebind.example.com'
    ),
    'BLOCKED_ADDRESS'
  );
  throwsCode(() => V.assertPublicAddresses([], 'nope.example.com'), 'DNS_FAILED');
  throwsCode(() => V.assertPublicAddresses([{ address: '10.0.0.1', family: 4 }], 'x'), 'BLOCKED_ADDRESS');
});

check('redirects are re-validated and capped at 3', () => {
  const from = new URL('https://example.com/start');
  assert.strictEqual(V.validateRedirect(from, '/next.csv', 0).pathname, '/next.csv');
  assert.strictEqual(
    V.validateRedirect(from, 'https://cdn.example.com/final.csv', 2).hostname,
    'cdn.example.com'
  );
  throwsCode(() => V.validateRedirect(from, 'http://169.254.169.254/latest/meta-data/', 0), 'BLOCKED_ADDRESS');
  throwsCode(() => V.validateRedirect(from, 'file:///etc/passwd', 0), 'BLOCKED_SCHEME');
  throwsCode(() => V.validateRedirect(from, 'https://example.com/loop', 3), 'TOO_MANY_REDIRECTS');
  throwsCode(() => V.validateRedirect(from, '', 0), 'UPSTREAM_ERROR');
});

check('response size cap truncates and flags', () => {
  const small = V.truncateToBytes(Buffer.from('a,b\n1,2'), 1024);
  assert.strictEqual(small.truncated, false);
  assert.strictEqual(small.body, 'a,b\n1,2');
  const big = V.truncateToBytes(Buffer.alloc(3 * 1024 * 1024, 'x'), V.DEFAULT_MAX_RESPONSE_BYTES);
  assert.strictEqual(big.truncated, true);
  assert.strictEqual(big.byteLength, V.DEFAULT_MAX_RESPONSE_BYTES);
  assert.strictEqual(Buffer.byteLength(big.body), V.DEFAULT_MAX_RESPONSE_BYTES);
});

check('FETCH_MAX_BYTES override is clamped to the hard ceiling', () => {
  assert.strictEqual(V.resolveMaxResponseBytes(undefined), V.DEFAULT_MAX_RESPONSE_BYTES);
  assert.strictEqual(V.resolveMaxResponseBytes('not-a-number'), V.DEFAULT_MAX_RESPONSE_BYTES);
  assert.strictEqual(V.resolveMaxResponseBytes('1024'), 1024);
  assert.strictEqual(V.resolveMaxResponseBytes(String(100 * 1024 * 1024)), V.HARD_MAX_RESPONSE_BYTES);
});

check('only text-ish content types are proxied', () => {
  for (const t of ['text/html; charset=utf-8', 'text/csv', 'application/json',
                   'application/vnd.api+json', 'application/octet-stream', '', undefined]) {
    assert.strictEqual(V.isAllowedContentType(t), true, String(t));
  }
  for (const t of ['image/png', 'application/pdf', 'video/mp4', 'application/zip']) {
    assert.strictEqual(V.isAllowedContentType(t), false, t);
  }
});

(async () => {
  await checkAsync('handler rejects metadata IP without any network call', async () => {
    const res = await handler({
      requestContext: { http: { method: 'POST' } },
      body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/' })
    });
    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(JSON.parse(res.body).code, 'BLOCKED_ADDRESS');
  });

  await checkAsync('handler tolerates a null event', async () => {
    const res = await handler(null);
    assert.strictEqual(res.statusCode, 405);
  });

  await checkAsync('handler rejects bad scheme / bad JSON / wrong method', async () => {
    const scheme = await handler({ httpMethod: 'POST', body: JSON.stringify({ url: 'file:///etc/passwd' }) });
    assert.strictEqual(scheme.statusCode, 400);
    assert.strictEqual(JSON.parse(scheme.body).code, 'BLOCKED_SCHEME');

    const badJson = await handler({ httpMethod: 'POST', body: '{oops' });
    assert.strictEqual(badJson.statusCode, 400);
    assert.strictEqual(JSON.parse(badJson.body).code, 'INVALID_JSON');

    const get = await handler({ httpMethod: 'GET' });
    assert.strictEqual(get.statusCode, 405);

    const options = await handler({ httpMethod: 'OPTIONS' });
    assert.strictEqual(options.statusCode, 204);
    assert.ok(options.headers['Access-Control-Allow-Origin']);
  });

  console.log('\nAll ' + passed + ' checks passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
