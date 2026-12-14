'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const crypto = require('node:crypto');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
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

test('sealed exports reject unsupported versions before reading key material', () => {
  for (const v of [undefined, null, 0, 2, -1, '1', '2']) {
    const box = { v, get epk() { return assert.fail('must validate version before parsing keys'); } };
    assert.throws(() => openSealed(box, null), /^Error: Unsupported export envelope version$/);
  }
});

test('v1 sealed exports reject explicit algorithm identifiers before reading key material', () => {
  // V1 defines its suite implicitly; no explicit alg value is part of that format.
  for (const alg of ['unknown', 'none', 'aes-128-gcm', 'aes-256-gcm', 'ECDH', 'X25519', 'ML-KEM-768', '', null, undefined]) {
    const box = { v: 1, alg, get epk() { return assert.fail('must validate algorithm before parsing keys'); } };
    assert.throws(() => openSealed(box, null), /^Error: Unsupported export envelope algorithm$/);
  }
});

test('v1 writer bytes and old/new reader interoperability remain unchanged', () => {
  const recipient = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ephemeral = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const salt = Buffer.alloc(16, 0x12);
  const iv = Buffer.alloc(12, 0x34);
  const plaintext = Buffer.from('{"errorRate":0.04}');
  const info = Buffer.from('ops-dashboard export v1');

  // Frozen v1 writer operations from 381e8bb, with controlled ephemeral key/salt/IV.
  const key = Buffer.from(crypto.hkdfSync('sha256', crypto.diffieHellman({
    privateKey: ephemeral.privateKey, publicKey: recipient.publicKey,
  }), salt, info, 32));
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const legacyBox = {
    v: 1,
    epk: ephemeral.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
  assert.deepEqual(openSealed(legacyBox, recipient.privateKey), plaintext, 'old writer / new reader');

  const source = readFileSync(require.resolve('../src/lib/secure-export'), 'utf8');
  const module = { exports: {} };
  let randomCalls = 0;
  runInNewContext(source, {
    Buffer, module,
    require(name) {
      assert.equal(name, 'crypto');
      return {
        ...crypto,
        generateKeyPairSync(type, options) {
          assert.equal(type, 'ec');
          assert.equal(options.namedCurve, 'prime256v1');
          return ephemeral;
        },
        randomBytes(size) {
          const bytes = [salt, iv][randomCalls++];
          assert.equal(size, bytes.length);
          return bytes;
        },
      };
    },
  });
  const box = module.exports.sealForRecipient(plaintext, recipient.publicKey);
  assert.equal(randomCalls, 2);
  assert.equal(JSON.stringify(box), JSON.stringify(legacyBox), 'unchanged serialized v1 writer bytes');
  assert.deepEqual(openSealed(box, recipient.privateKey), plaintext, 'new writer / new reader');

  // Frozen v1 reader operations from 381e8bb; no version/algorithm validation.
  const epk = crypto.createPublicKey({ key: Buffer.from(box.epk, 'base64'), type: 'spki', format: 'der' });
  const legacyKey = Buffer.from(crypto.hkdfSync('sha256', crypto.diffieHellman({
    privateKey: recipient.privateKey, publicKey: epk,
  }), Buffer.from(box.salt, 'base64'), info, 32));
  const decipher = crypto.createDecipheriv('aes-256-gcm', legacyKey, Buffer.from(box.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  const opened = Buffer.concat([decipher.update(Buffer.from(box.ciphertext, 'base64')), decipher.final()]);
  assert.deepEqual(opened, plaintext, 'new writer / old reader');
});
