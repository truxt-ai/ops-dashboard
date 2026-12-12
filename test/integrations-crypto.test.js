'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const { issueToken, verifyToken, loadSigningKeys, TOKEN_TTL_SECONDS } = require('../src/lib/api-tokens');
const { signWebhook, verifyWebhook, sendStatusWebhook, SIGNATURE_HEADER } = require('../src/lib/webhook-signer');
const { sealForRecipient, openSealed } = require('../src/lib/secure-export');

test('api tokens round-trip, expire and reject tampering', () => {
  const keys = loadSigningKeys({});
  const now = Date.now();
  const token = issueToken('acme', keys, now);
  assert.equal(verifyToken(token, keys, now).sub, 'acme');
  assert.equal(verifyToken(token, keys, now + (TOKEN_TTL_SECONDS + 1) * 1000), null);

  const [header, , signature] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ sub: 'admin', iat: 0, exp: 9e9 })).toString('base64url');
  assert.equal(verifyToken(`${header}.${forged}.${signature}`, keys, now), null);
  assert.equal(verifyToken(token, loadSigningKeys({}), now), null, 'another key must not verify');
  assert.equal(verifyToken('not-a-token', keys, now), null);
});

test('webhook signatures verify and reject a changed body', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const body = JSON.stringify({ service: 'billing', status: 'degraded' });
  const header = signWebhook(body, privateKey);
  assert.ok(verifyWebhook(body, header, publicKey));
  assert.equal(verifyWebhook(body.replace('degraded', 'ok'), header, publicKey), false);
  assert.equal(verifyWebhook(body, 'other=abc', publicKey), false);

  let sent;
  const client = { post: async (url, payload, config) => { sent = { url, payload, config }; return { status: 202 }; } };
  await sendStatusWebhook('https://receiver.example/hook', { status: 'ok' }, privateKey, client);
  assert.equal(sent.config.maxRedirects, 0);
  assert.ok(verifyWebhook(sent.payload, sent.config.headers[SIGNATURE_HEADER], publicKey));
});

test('sealed exports open only with the recipient key', () => {
  const recipient = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const box = sealForRecipient('{"errorRate":0.04}', recipient.publicKey);
  assert.equal(openSealed(box, recipient.privateKey).toString(), '{"errorRate":0.04}');

  const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  assert.throws(() => openSealed(box, other.privateKey));
  const tampered = { ...box, ciphertext: Buffer.from('tampered').toString('base64') };
  assert.throws(() => openSealed(tampered, recipient.privateKey));
});
