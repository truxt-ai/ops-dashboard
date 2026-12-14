'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign, verify } = require('node:crypto');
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

function signedToken(header, claims, privateKey, digest = null) {
  const input = [header, claims].map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
  return `${input}.${sign(digest, Buffer.from(input), privateKey).toString('base64url')}`;
}

test('ML-DSA-65 readers coexist with legacy RS256 without switching issuance', () => {
  const rsa = loadSigningKeys({});
  const pq = generateKeyPairSync('ml-dsa-65');
  const readers = [
    { algorithm: 'RS256', publicKey: rsa.publicKey },
    { algorithm: 'ML-DSA-65', kid: 'pq-reader', publicKey: pq.publicKey },
  ];
  const now = 1700000000000;
  const claims = { sub: 'acme', iat: now / 1000, exp: now / 1000 + TOKEN_TTL_SECONDS };
  // RFC 9964: JWS signing input, native ML-DSA (no prehash), empty context.
  const token = signedToken({ alg: 'ML-DSA-65', typ: 'JWT', kid: 'pq-reader' }, claims, pq.privateKey);
  const [header, payload, signature] = token.split('.');
  assert.equal(Buffer.from(signature, 'base64url').length, 3309);
  assert.equal(verify(null, Buffer.from(`${header}.${payload}`), pq.publicKey, Buffer.from(signature, 'base64url')), true);
  assert.deepEqual(verifyToken(token, readers, now), claims);
  assert.deepEqual(verifyToken(token, [readers[0], {
    ...readers[1], publicKey: pq.publicKey.export({ type: 'spki', format: 'pem' }),
  }], now), claims);
  assert.equal(verifyToken(token, rsa, now), null, 'classical-only reader rejects new algorithm');
  assert.equal(verifyToken(token, readers, now + TOKEN_TTL_SECONDS * 1000), null);
  const changedSignature = Buffer.from(signature, 'base64url');
  changedSignature[0] ^= 1;
  assert.equal(verifyToken(`${header}.${payload}.${changedSignature.toString('base64url')}`, readers, now), null);
  assert.equal(verifyToken(`${header}.${payload}.${signature.slice(4)}`, readers, now), null);
  const changedPayload = Buffer.from(JSON.stringify({ ...claims, sub: 'admin' })).toString('base64url');
  assert.equal(verifyToken(`${header}.${changedPayload}.${signature}`, readers, now), null);
  assert.equal(verifyToken(token, [readers[0], { ...readers[1], publicKey: generateKeyPairSync('ml-dsa-65').publicKey }], now), null);
  const legacy = issueToken('acme', rsa, now);
  assert.deepEqual(JSON.parse(Buffer.from(legacy.split('.')[0], 'base64url')), { alg: 'RS256', typ: 'JWT' });
  assert.deepEqual(verifyToken(legacy, readers, now), claims);
  assert.deepEqual(verifyToken(legacy, { publicKey: rsa.publicKey }, now), claims);
  assert.throws(() => issueToken('acme', { ...pq, algorithm: 'ML-DSA-65' }, now));
});

test('token algorithm allowlist and key identifiers cannot be confused', () => {
  const rsa = loadSigningKeys({});
  const pq = generateKeyPairSync('ml-dsa-65');
  const claims = { sub: 'acme', exp: 9e9 };
  for (const alg of ['none', 'HS256', 'PS256', 'ES256', 'ML-DSA-44', 'ML-DSA-87', 'toString', '__proto__']) {
    const token = signedToken({ alg }, claims, rsa.privateKey, 'sha256');
    assert.equal(verifyToken(token, { ...rsa, algorithm: alg }), null, alg);
  }
  const mislabeledRsa = signedToken({ alg: 'ML-DSA-65' }, claims, rsa.privateKey, 'sha256');
  const mislabeledPq = signedToken({ alg: 'RS256' }, claims, pq.privateKey);
  assert.equal(verifyToken(mislabeledRsa, { ...rsa, algorithm: 'ML-DSA-65' }), null);
  assert.equal(verifyToken(mislabeledPq, { ...pq, algorithm: 'RS256' }), null);
  const pqToken = signedToken({ alg: 'ML-DSA-65', kid: 'pq' }, claims, pq.privateKey);
  const reader = { algorithm: 'ML-DSA-65', kid: 'pq', publicKey: pq.publicKey };
  assert.ok(verifyToken(pqToken, [reader]));
  assert.equal(verifyToken(pqToken, [{ ...reader, algorithm: 'RS256' }]), null);
  assert.equal(verifyToken(pqToken, [{ ...reader, algorithm: undefined }]), null);
  assert.equal(verifyToken(pqToken, [{ ...reader, kid: 'unknown' }]), null);
  assert.equal(verifyToken(pqToken, [reader, reader]), null, 'ambiguous key identifiers fail closed');
  for (const type of ['ml-dsa-44', 'ml-dsa-87']) {
    const keys = generateKeyPairSync(type);
    assert.equal(verifyToken(signedToken({ alg: 'ML-DSA-65' }, claims, keys.privateKey), {
      algorithm: 'ML-DSA-65', publicKey: keys.publicKey,
    }), null, type);
  }
  for (const type of ['ec', 'rsa-pss']) {
    const keys = generateKeyPairSync(type, type === 'ec' ? { namedCurve: 'prime256v1' } : { modulusLength: 2048 });
    assert.equal(verifyToken(signedToken({ alg: 'RS256' }, claims, keys.privateKey, 'sha256'), keys), null, type);
    assert.throws(() => issueToken('acme', keys));
    assert.throws(() => loadSigningKeys({ API_TOKEN_PRIVATE_KEY: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }) }));
  }
});

test('configured RSA keys and PEM public keys preserve default issuance and TTL', () => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keys = loadSigningKeys({ API_TOKEN_PRIVATE_KEY: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  assert.equal(keys.algorithm, 'RS256');
  const token = issueToken('acme', keys, 1700000000000);
  const claims = verifyToken(token, { algorithm: 'RS256', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }) }, 1700000000000);
  assert.equal(claims.exp - claims.iat, 900);
  assert.throws(() => issueToken('acme', { ...keys, algorithm: 'PS256' }));
});

test('token reader rejects malformed compact JWS and unsupported critical headers', () => {
  const keys = loadSigningKeys({});
  const claims = { sub: 'acme', exp: 9e9 };
  const token = issueToken('acme', keys);
  const [header, payload, signature] = token.split('.');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const noncanonicalSignature = signature.slice(0, -1) + alphabet[alphabet.indexOf(signature.at(-1)) + 1];
  assert.deepEqual(Buffer.from(noncanonicalSignature, 'base64url'), Buffer.from(signature, 'base64url'));
  assert.equal(verifyToken(`${header}.${payload}.${noncanonicalSignature}`, keys), null);
  for (const value of [null, {}, 123, '', 'a.b', 'a.b.c.d', `.${payload}.${signature}`, `${header}..${signature}`,
    `${header}.${payload}.`, `${header}.${payload}.${signature}=`, `${header}.${payload}.${signature}!`,
    `${header}.${payload}.A`, `eA.${payload}.${signature}`, `${header}.eA.${signature}`,
    `${header}=.${payload}.${signature}`, `${header}.${payload}=.${signature}`]) {
    assert.equal(verifyToken(value, keys), null);
  }
  for (const value of [null, [], {}, { alg: 'RS256', crit: ['unknown'] }, { alg: 'RS256', b64: false },
    { alg: 'RS256', kid: {} }, { alg: 'RS256', kid: 'x'.repeat(129) }]) {
    assert.equal(verifyToken(signedToken(value, claims, keys.privateKey, 'sha256'), keys), null);
  }
  for (const value of [null, [], {}, { exp: '9000000000' }, { exp: null }, { exp: -1 }]) {
    assert.equal(verifyToken(signedToken({ alg: 'RS256' }, value, keys.privateKey, 'sha256'), keys), null);
  }
});

test('token and protected header limits allow ML-DSA-65 but reject oversized input', () => {
  const pq = generateKeyPairSync('ml-dsa-65');
  const reader = { algorithm: 'ML-DSA-65', publicKey: pq.publicKey };
  const header = { alg: 'ML-DSA-65', typ: 'JWT' };
  const claims = { sub: 'acme', exp: 9e9 };
  const token = signedToken(header, claims, pq.privateKey);
  assert.ok(token.length > 4400 && token.length < 8192);
  assert.ok(verifyToken(token, reader));
  const maxHeader = { ...header, pad: 'x'.repeat(728) };
  const atHeaderLimit = signedToken(maxHeader, claims, pq.privateKey);
  assert.equal(atHeaderLimit.split('.')[0].length, 1024);
  assert.ok(verifyToken(atHeaderLimit, reader));
  assert.equal(verifyToken(signedToken({ ...maxHeader, pad: maxHeader.pad + 'x' }, claims, pq.privateKey), reader), null);
  const largeClaims = { ...claims, pad: 'x'.repeat(2762) };
  const atTokenLimit = signedToken(header, largeClaims, pq.privateKey);
  assert.equal(atTokenLimit.length, 8192);
  assert.ok(verifyToken(atTokenLimit, reader));
  assert.equal(verifyToken(signedToken(header, { ...largeClaims, pad: largeClaims.pad + 'x' }, pq.privateKey), reader), null);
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
