'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { once } = require('node:events');
const express = require('express');

test('K-01: missing or empty SESSION_SECRET refuses issuance and validation', async t => {
  const previous = process.env.SESSION_SECRET;
  delete process.env.SESSION_SECRET;
  delete require.cache[require.resolve('../src/lib/session-cookie')];
  const { issueSession, readSession } = require('../src/lib/session-cookie');
  t.after(() => {
    if (previous === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = previous;
    delete require.cache[require.resolve('../src/lib/session-cookie')];
  });
  const token = issueSession('synthetic-partner', Date.now(), 'synthetic-session-secret');
  await t.test('issuance', () => {
    assert.throws(() => issueSession('synthetic-partner'), /SESSION_SECRET/);
    process.env.SESSION_SECRET = '';
    assert.throws(() => issueSession('synthetic-partner'), /SESSION_SECRET/);
    assert.throws(() => issueSession('synthetic-partner', Date.now(), ''), /SESSION_SECRET/);
    delete process.env.SESSION_SECRET;
  });
  await t.test('validation', () => {
    assert.equal(readSession(token), null);
    process.env.SESSION_SECRET = '';
    assert.equal(readSession(token), null);
    assert.equal(readSession(token, Date.now(), ''), null);
    // This token is valid under the configured secret, which must not survive its removal.
    process.env.SESSION_SECRET = 'synthetic-session-secret';
    assert.equal(readSession(token).partner, 'synthetic-partner');
    delete process.env.SESSION_SECRET;
    assert.equal(readSession(token), null);
  });
});

test('K-02: MAC verification uses timingSafeEqual only with checked lengths', t => {
  const compare = t.mock.method(crypto, 'timingSafeEqual');
  delete require.cache[require.resolve('../src/lib/session-cookie')];
  const { issueSession, readSession } = require('../src/lib/session-cookie');
  t.after(() => delete require.cache[require.resolve('../src/lib/session-cookie')]);
  const secret = 'synthetic-comparison-secret';
  const now = Date.now();
  const token = issueSession('synthetic-partner', now, secret);
  const [payload, signature] = token.split('.');
  assert.equal(readSession(token, now, secret).partner, 'synthetic-partner');
  const wrong = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);
  assert.equal(readSession(`${payload}.${wrong}`, now, secret), null);
  assert.equal(compare.mock.callCount(), 2, 'both valid and invalid full-length MACs use timingSafeEqual');
  for (const malformed of ['', 'A', signature.slice(1), signature + 'A', '!'.repeat(signature.length), 'é'.repeat(signature.length)]) {
    assert.equal(readSession(`${payload}.${malformed}`, now, secret), null);
  }
  assert.equal(readSession(`${token}.extra`, now, secret), null);
  assert.equal(compare.mock.callCount(), 2, 'malformed MACs never reach a length-mismatched comparison');
  for (const call of compare.mock.calls) {
    const [actual, expected] = call.arguments;
    assert.ok(Buffer.isBuffer(actual) && Buffer.isBuffer(expected));
    assert.equal(actual.length, expected.length);
  }
});

test('K-03: bearer keys consume 32 randomBytes and never Math.random', t => {
  const random = t.mock.method(crypto, 'randomBytes', size => Buffer.alloc(size, 0xab));
  t.mock.method(Math, 'random', () => { throw new Error('Math.random must not generate bearer keys'); });
  delete require.cache[require.resolve('../src/lib/partner-keys')];
  const { generateApiKey } = require('../src/lib/partner-keys');
  t.after(() => delete require.cache[require.resolve('../src/lib/partner-keys')]);
  assert.equal(generateApiKey(), `opd_${'ab'.repeat(32)}`);
  assert.equal(random.mock.callCount(), 1);
  assert.deepEqual(random.mock.calls[0].arguments, [32]);
});

test('K-04: new lookup writes are versioned SHA-256; legacy entries remain read-only', async t => {
  const legacyKey = 'synthetic-old-bearer-key';
  const legacyHash = crypto.createHash('sha1').update(legacyKey).digest('hex');
  const taggedKey = 'synthetic-tagged-old-key';
  const taggedHash = crypto.createHash('sha1').update(taggedKey).digest('hex');
  const store = new Map([[legacyHash, { partner: 'old-partner' }], [`sha1:${taggedHash}`, { partner: 'tagged-partner' }]]);
  const writes = t.mock.method(store, 'set');
  const hashes = t.mock.method(crypto, 'createHash');
  delete require.cache[require.resolve('../src/lib/partner-keys')];
  delete require.cache[require.resolve('../src/routes/partners')];
  const { hashApiKey } = require('../src/lib/partner-keys');
  const { registerPartners } = require('../src/routes/partners');
  assert.match(hashApiKey('synthetic-key'), /^sha256:[a-f0-9]{64}$/);
  assert.equal(hashes.mock.calls.some(call => call.arguments[0] === 'sha1'), false, 'new lookup hashing never uses SHA-1');
  const env = { SESSION_SECRET: 'synthetic-route-session-secret' };
  const app = express();
  registerPartners(app, { env, store });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const issued = await fetch(`${origin}/api/partners/new-partner/keys`, { method: 'POST' });
  assert.equal(issued.status, 201);
  const { key } = await issued.json();
  assert.deepEqual(store.get(hashApiKey(key)), { partner: 'new-partner' });
  assert.equal(writes.mock.callCount(), 1);
  assert.match(writes.mock.calls[0].arguments[0], /^sha256:[a-f0-9]{64}$/, 'no new SHA-1 lookup writes');
  let session;
  for (const bearer of [key, legacyKey, taggedKey]) {
    const login = await fetch(`${origin}/partner/login`, { method: 'POST', headers: { 'x-api-key': bearer } });
    assert.equal(login.status, 204);
    assert.ok(login.headers.get('set-cookie'));
    session = login.headers.get('set-cookie').split(';')[0];
  }
  assert.equal(writes.mock.callCount(), 1, 'legacy reads do not rehash or silently upgrade predictable keys');
  assert.equal((await fetch(`${origin}/partner/login`, { method: 'POST', headers: { 'x-api-key': 'unknown' } })).status, 401);
  store.set(`sha512:${hashApiKey('unsupported').split(':')[1]}`, { partner: 'unsupported' });
  assert.equal((await fetch(`${origin}/partner/login`, { method: 'POST', headers: { 'x-api-key': 'unsupported' } })).status, 401);
  delete env.SESSION_SECRET;
  const unconfigured = await fetch(`${origin}/partner/login`, { method: 'POST', headers: { 'x-api-key': key } });
  assert.equal(unconfigured.status, 503);
  assert.equal(unconfigured.headers.get('set-cookie'), null);
  assert.equal((await fetch(`${origin}/partner/report.csv`, { headers: { cookie: session } })).status, 401);
});
