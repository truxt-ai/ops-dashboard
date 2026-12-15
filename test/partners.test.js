'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const { createSign, generateKeyPairSync, createHmac, sign } = require('node:crypto');
const express = require('express');
const { registerPartners } = require('../src/routes/partners');
const { generateApiKey, hashApiKey, encryptCredential, decryptCredential, storeKey } = require('../src/lib/partner-keys');
const { issueSession, readSession, MAX_AGE_SECONDS } = require('../src/lib/session-cookie');
const { KEY_PATH, loadReportKey, signReport, verifyReport } = require('../src/lib/report-signing');
const { verifyLegacyToken } = require('../src/lib/legacy-tokens');
const { startExchange, uploadKey } = require('../src/lib/legacy-exchange');
const { notifyPartner } = require('../src/lib/partner-client');
const { fixtureId } = require('./fixtures/checksums');

const gateway = generateKeyPairSync('rsa', { modulusLength: 2048 });
const gatewayPem = gateway.publicKey.export({ type: 'spki', format: 'pem' });
const reportKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const reportPem = reportKeys.privateKey.export({ type: 'pkcs8', format: 'pem' });
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function gatewayToken(claims) {
  const data = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}`;
  const signer = createSign('RSA-SHA256');
  signer.update(data);
  return `${data}.${signer.sign(gateway.privateKey).toString('base64url')}`;
}

let server;
let origin;
const store = new Map();
before(async t => {
  const readFileSync = fs.readFileSync;
  // Never open the committed key, including when testing the unchanged product.
  t.mock.method(fs, 'readFileSync', (file, ...args) => file === KEY_PATH ? Buffer.from(reportPem) : readFileSync(file, ...args));
  const app = express();
  registerPartners(app, { env: { LEGACY_GATEWAY_PUBLIC_KEY: gatewayPem }, store, client: { post: async () => ({ status: 202 }) } });
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))));

test('partner api keys are unique, hashed for lookup and never stored in clear', () => {
  const keys = new Set(Array.from({ length: 50 }, generateApiKey));
  assert.equal(keys.size, 50);
  for (const key of keys) assert.match(key, /^opd_[a-z0-9]{32}$/);
  const [key] = keys;
  assert.equal(hashApiKey(key), hashApiKey(key));
  assert.notEqual(hashApiKey(key), key);
});

test('partner credentials round-trip through the encrypted store', () => {
  const key = storeKey('test-passphrase');
  const sealed = encryptCredential('upstream-password', key);
  assert.notEqual(sealed, 'upstream-password');
  assert.equal(decryptCredential(sealed, key), 'upstream-password');
  assert.throws(() => decryptCredential(sealed, storeKey('other-passphrase')));
});

test('sessions expire and reject tampering', () => {
  const now = Date.now();
  const cookie = issueSession('acme', now, 'test-secret');
  assert.equal(readSession(cookie, now, 'test-secret').partner, 'acme');
  assert.equal(readSession(cookie, now + (MAX_AGE_SECONDS + 1) * 1000, 'test-secret'), null);
  assert.equal(readSession(cookie.replace(/^./, 'x'), now, 'test-secret'), null);
  assert.equal(readSession(cookie, now, 'other-secret'), null);
});

test('daily reports carry a signature partners can verify', () => {
  const keys = loadReportKey();
  const signature = signReport('metric,value\nerrors,3', keys);
  assert.ok(verifyReport('metric,value\nerrors,3', signature, keys.publicKey));
  assert.equal(verifyReport('metric,value\nerrors,4', signature, keys.publicKey), false);
});

test('v1 gateway tokens verify and expire', () => {
  const now = Date.now();
  const token = gatewayToken({ sub: 'legacy-co', exp: Math.floor(now / 1000) + 60 });
  assert.equal(verifyLegacyToken(token, gatewayPem, now).sub, 'legacy-co');
  assert.equal(verifyLegacyToken(token, gatewayPem, now + 120000), null);
  assert.equal(verifyLegacyToken('a.b', gatewayPem, now), null);
});

test('retired v1 exchange refuses key generation and derivation', () => {
  assert.throws(() => startExchange(), { code: 'ERR_LEGACY_EXCHANGE_DISABLED' });
  assert.throws(() => uploadKey({}, 'unused'), { code: 'ERR_LEGACY_EXCHANGE_DISABLED' });
});

test('partner callbacks are posted without redirects', async () => {
  let sent;
  await notifyPartner('https://partner.example/hook', { type: 'ping' }, { post: async (url, body, config) => { sent = { url, body, config }; } });
  assert.equal(sent.config.maxRedirects, 0);
  assert.ok(sent.config.httpsAgent);
});

test('partner portal: issue key, log in, download a signed report', async () => {
  const issued = await fetch(`${origin}/api/partners/acme/keys`, { method: 'POST' });
  assert.equal(issued.status, 201);
  const { key } = await issued.json();

  assert.equal((await fetch(`${origin}/partner/login`, { method: 'POST', headers: { 'x-api-key': 'opd_wrong' } })).status, 401);
  const login = await fetch(`${origin}/partner/login`, { method: 'POST', headers: { 'x-api-key': key } });
  assert.equal(login.status, 204);
  const session = login.headers.get('set-cookie').split(';')[0];

  assert.equal((await fetch(`${origin}/partner/report.csv`)).status, 401);
  const report = await fetch(`${origin}/partner/report.csv`, { headers: { cookie: session } });
  assert.equal(report.status, 200);
  const csv = await report.text();
  assert.ok(verifyReport(csv, report.headers.get('x-report-signature'), loadReportKey().publicKey));
});

test('v1 exchange authenticates then reports retirement without deriving or storing a key', async () => {
  const body = JSON.stringify({ publicKey: 'obsolete-modp2-peer' });
  const headers = { 'content-type': 'application/json' };
  assert.equal((await fetch(`${origin}/partner/v1/exchange`, { method: 'POST', headers, body })).status, 401);
  const token = gatewayToken({ sub: 'legacy-co', exp: Math.floor(Date.now() / 1000) + 60 });
  const res = await fetch(`${origin}/partner/v1/exchange`, { method: 'POST', headers: { ...headers, 'x-gateway-token': token }, body });
  assert.equal(res.status, 410);
  assert.match((await res.json()).error, /protocol upgrade required/);
  assert.equal(store.has('upload:legacy-co'), false);
});

test('gateway configuration fails closed on both legacy and keyed paths without disclosing keys', () => {
  const weak = generateKeyPairSync('rsa', { modulusLength: 1024 });
  const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const good = { kid: 'rsa-current', alg: 'RS256', issuer: 'gateway', publicKey: gatewayPem };
  for (const pair of [weak, ec]) {
    const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' });
    for (const env of [
      { LEGACY_GATEWAY_PUBLIC_KEY: publicKey },
      { LEGACY_GATEWAY_VERIFICATION_KEYS: JSON.stringify([{ ...good, publicKey }]) },
      { LEGACY_GATEWAY_PUBLIC_KEY: publicKey, LEGACY_GATEWAY_VERIFICATION_KEYS: JSON.stringify([good]) },
    ]) assert.throws(() => registerPartners(express(), { env }), { message: 'Invalid gateway verification configuration' });
  }
  for (const env of [{ LEGACY_GATEWAY_PUBLIC_KEY: '' }, { LEGACY_GATEWAY_VERIFICATION_KEYS: '' }]) {
    assert.throws(() => registerPartners(express(), { env }), { message: 'Invalid gateway verification configuration' });
  }
});

test('gateway route rejects HS/RS confusion, weak keys and malformed or unsupported tokens', async () => {
  const claims = { sub: 'forged', exp: Math.floor(Date.now() / 1000) + 60 };
  const data = `${b64({ alg: 'HS256' })}.${b64(claims)}`;
  const confused = `${data}.${createHmac('sha256', gatewayPem).update(data).digest('base64url')}`;
  const valid = gatewayToken(claims);
  for (const token of [confused, `${valid}.extra`, valid.split('.').slice(0, 2).join('.'), `${b64({ alg: 'none' })}.${b64(claims)}.unused`, gatewayToken({ ...claims, exp: 1 })]) {
    const response = await fetch(`${origin}/partner/v1/exchange`, { method: 'POST', headers: { 'x-gateway-token': token } });
    assert.equal(response.status, 401);
  }
  assert.equal(store.has('upload:forged'), false);
});

test('gateway route reads ML-DSA-65 and keyed RSA while enforcing issuer binding', async t => {
  const pq = generateKeyPairSync('ml-dsa-65');
  const issuer = 'https://gateway.example';
  const entries = [
    { kid: 'pq', alg: 'ML-DSA-65', issuer, publicKey: pq.publicKey.export({ type: 'spki', format: 'pem' }) },
    { kid: 'rsa', alg: 'RS256', issuer, publicKey: gatewayPem },
  ];
  const app = express();
  const isolatedStore = new Map();
  registerPartners(app, { env: { LEGACY_GATEWAY_PUBLIC_KEY: gatewayPem, LEGACY_GATEWAY_VERIFICATION_KEYS: JSON.stringify(entries) }, store: isolatedStore });
  const listener = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => listener.close(resolve)));
  await once(listener, 'listening');
  for (const [kid, alg, privateKey] of [['pq', 'ML-DSA-65', pq.privateKey], ['rsa', 'RS256', gateway.privateKey]]) {
    for (const iss of [issuer, 'https://wrong.example']) {
      const data = `${b64({ alg, kid })}.${b64({ iss, sub: 'acme', exp: Math.floor(Date.now() / 1000) + 60 })}`;
      const token = `${data}.${sign(alg === 'RS256' ? 'sha256' : null, Buffer.from(data), privateKey).toString('base64url')}`;
      const response = await fetch(`http://127.0.0.1:${listener.address().port}/partner/v1/exchange`, { method: 'POST', headers: { 'x-gateway-token': token } });
      assert.equal(response.status, iss === issuer ? 410 : 401);
    }
  }
  assert.equal(isolatedStore.size, 0);
});

test('fixture ids are stable', () => {
  assert.equal(fixtureId('a'), fixtureId('a'));
  assert.equal(fixtureId('a').length, 8);
});
