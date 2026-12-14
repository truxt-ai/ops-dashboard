'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, createSign, createVerify } = require('node:crypto');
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

test('webhook signatures retain the legacy header, base64 DER and SHA-256 wire format', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const body = '{"status":"ok"}';
  const legacySignature = createSign('SHA256').update(body).sign(privateKey, 'base64');
  assert.equal(SIGNATURE_HEADER, 'x-dashboard-signature');
  assert.ok(verifyWebhook(body, `ecdsa-p256-sha256=${legacySignature}`, publicKey));

  const header = signWebhook(body, privateKey);
  assert.match(header, /^ecdsa-p256-sha256=[A-Za-z0-9+/]+={0,2}$/);
  const [scheme, signature] = header.split('=', 2);
  assert.equal(scheme, 'ecdsa-p256-sha256');
  assert.ok(createVerify('SHA256').update(body).verify(publicKey, signature, 'base64'));
});

test('webhook signatures preserve PEM and key-option inputs', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
  const body = '{"status":"ok"}';
  for (const key of [privatePem, Buffer.from(privatePem), { key: privatePem, format: 'pem' }, { key: privateKey }]) {
    const header = signWebhook(body, key);
    for (const verificationKey of [publicKey, publicPem, Buffer.from(publicPem), { key: publicPem, format: 'pem' }, { key: publicKey }, privateKey]) {
      assert.ok(verifyWebhook(body, header, verificationKey));
    }
  }
});

for (const [type, options] of [
  ['rsa', { modulusLength: 2048 }],
  ['ec', { namedCurve: 'secp384r1' }],
  ['ec', { namedCurve: 'secp521r1' }],
  ['ec', { namedCurve: 'secp256k1' }],
  ['ed25519', {}],
  ['x25519', {}],
]) {
  test(`webhook signing rejects incompatible ${type} ${options.namedCurve || ''} keys`, () => {
    const { privateKey } = generateKeyPairSync(type, options);
    assert.throws(() => signWebhook('body', privateKey), /incompatible.*key/i);
  });

  test(`webhook verification rejects incompatible ${type} ${options.namedCurve || ''} keys`, () => {
    const { privateKey, publicKey } = generateKeyPairSync(type, options);
    // Use the old signing operation to expose mislabeled RSA and other EC curves.
    const signature = ['rsa', 'ec'].includes(type)
      ? createSign('SHA256').update('body').sign(privateKey, 'base64')
      : Buffer.from('not a signature').toString('base64');
    assert.equal(verifyWebhook('body', `ecdsa-p256-sha256=${signature}`, publicKey), false);
  });
}

test('webhook verification rejects unsupported schemes without falling back', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const header = signWebhook('body', privateKey);
  for (const scheme of ['rsa-sha256', 'ecdsa-p384-sha384', 'ed25519', 'ml-dsa-65', 'ECDSA-P256-SHA256', '__proto__', 'constructor']) {
    assert.equal(verifyWebhook('body', header.replace('ecdsa-p256-sha256', scheme), publicKey), false, scheme);
  }
});

test('webhook verification rejects malformed headers and signatures without throwing', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const header = signWebhook('body', privateKey);
  for (const malformed of [
    undefined, null, 42, {}, [header], '', 'ecdsa-p256-sha256=',
    `${header}!`, `${header}=junk`, `${header},${header}`, ` ${header}`, `${header}\n`,
    header.replace('=', '=='), 'ecdsa-p256-sha256=!!!!',
    'ecdsa-p256-sha256=YWJj', 'ecdsa-p256-sha256=AA==',
  ]) {
    assert.equal(verifyWebhook('body', malformed, publicKey), false, String(malformed));
  }
  for (const key of [undefined, null, {}, 'not a public key', Buffer.from('not a public key')]) {
    assert.equal(verifyWebhook('body', header, key), false);
  }
  const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  assert.equal(verifyWebhook('body', header, other.publicKey), false);
});

test('webhook send rejects an incompatible key before making a request', () => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
  let calls = 0;
  const client = { post: () => { calls += 1; } };
  assert.throws(() => sendStatusWebhook('https://receiver.example/hook', {}, privateKey, client), /incompatible.*key/i);
  assert.equal(calls, 0);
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
