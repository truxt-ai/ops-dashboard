'use strict';

const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');
const { createSign, generateKeyPairSync, createDiffieHellmanGroup, createHash } = require('node:crypto');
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
const reportFixture = generateKeyPairSync('rsa', { modulusLength: 2048 });
const reportPem = reportFixture.privateKey.export({ type: 'pkcs8', format: 'pem' });
const readFileSync = fs.readFileSync;
// Substitute only this path; never open the committed report key, even on the baseline.
mock.method(fs, 'readFileSync', (file, ...args) => file === KEY_PATH ? reportPem : readFileSync(file, ...args));
after(() => mock.restoreAll());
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
before(async () => {
  const app = express();
  registerPartners(app, { env: { LEGACY_GATEWAY_PUBLIC_KEY: gatewayPem, SESSION_SECRET: 'synthetic-portal-session-secret' }, store, client: { post: async () => ({ status: 202 }) } });
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))));

test('partner api keys are unique, hashed for lookup and never stored in clear', () => {
  const keys = new Set(Array.from({ length: 50 }, generateApiKey));
  assert.equal(keys.size, 50);
  for (const key of keys) assert.match(key, /^opd_[a-f0-9]{64}$/);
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

test('v1 upload key agreement gives both sides the same key', () => {
  const { dh, publicKey } = startExchange();
  const partner = createDiffieHellmanGroup('modp2');
  const partnerPublic = partner.generateKeys('base64');
  const partnerKey = createHash('sha256').update(partner.computeSecret(publicKey, 'base64')).digest();
  assert.deepEqual(uploadKey(dh, partnerPublic), partnerKey);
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

test('v1 exchange needs a valid gateway token', async () => {
  const partner = createDiffieHellmanGroup('modp2');
  const body = JSON.stringify({ publicKey: partner.generateKeys('base64') });
  const headers = { 'content-type': 'application/json' };
  assert.equal((await fetch(`${origin}/partner/v1/exchange`, { method: 'POST', headers, body })).status, 401);
  const token = gatewayToken({ sub: 'legacy-co', exp: Math.floor(Date.now() / 1000) + 60 });
  const res = await fetch(`${origin}/partner/v1/exchange`, { method: 'POST', headers: { ...headers, 'x-gateway-token': token }, body });
  assert.equal(res.status, 200);
  assert.ok((await res.json()).publicKey);
  assert.ok(store.get('upload:legacy-co'));
});

test('fixture ids are stable', () => {
  assert.equal(fixtureId('a'), fixtureId('a'));
  assert.equal(fixtureId('a').length, 8);
});
