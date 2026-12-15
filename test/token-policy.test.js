'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac, generateKeyPairSync, sign } = require('node:crypto');
const { loadSigningKeys, issueToken, verifyToken } = require('../src/lib/api-tokens');
const { verifyLegacyToken } = require('../src/lib/legacy-tokens');
const { startExchange, uploadKey } = require('../src/lib/legacy-exchange');
const pq = require('./fixtures/ml-dsa65-jwt.json');
// Frozen RS256-only reader from the preceding gateway hardening change (PR #140).
const { verifyLegacyToken: classicalReader } = require('./fixtures/classical-jwt-reader');

const now = pq.now;
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const weak = generateKeyPairSync('rsa', { modulusLength: 1024 });
const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pem = key => key.export({ type: key.type === 'private' ? 'pkcs8' : 'spki', format: 'pem' });
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const claims = { sub: 'acme', iss: 'https://gateway.example', exp: now / 1000 + 900 };
function jwt(key, header = { alg: 'RS256' }, payload = claims) {
  const data = `${b64(header)}.${b64(payload)}`;
  return `${data}.${sign('sha256', Buffer.from(data), key).toString('base64url')}`;
}
const pqEntry = { kid: 'pq-2026', alg: 'ML-DSA-65', issuer: claims.iss, publicKey: pq.publicKey };
const rsaEntry = { kid: 'rsa-2026', alg: 'RS256', issuer: claims.iss, publicKey: pem(rsa.publicKey) };
const readers = [rsaEntry, pqEntry];

test('configured API private keys reject undersized RSA and incorrect types without disclosure', () => {
  for (const key of [weak.privateKey, ec.privateKey]) {
    assert.throws(() => loadSigningKeys({ API_TOKEN_PRIVATE_KEY: pem(key) }), { message: 'Invalid API token signing key' });
  }
  assert.throws(() => loadSigningKeys({ API_TOKEN_PRIVATE_KEY: 'synthetic-invalid-key' }), { message: 'Invalid API token signing key' });
});

test('gateway rejects undersized RSA and wrong-type verification keys', () => {
  for (const pair of [weak, ec]) {
    assert.equal(verifyLegacyToken(jwt(pair.privateKey), pem(pair.publicKey), now), null);
  }
  assert.equal(verifyLegacyToken(jwt(rsa.privateKey), rsa.privateKey, now), null);
  assert.equal(verifyLegacyToken(jwt(rsa.privateKey), Buffer.from(pem(rsa.privateKey)), now), null);
});

test('obsolete modp2 exchange is refused even when explicitly selected', () => {
  assert.throws(() => startExchange('modp2'), { code: 'ERR_LEGACY_EXCHANGE_DISABLED' });
  assert.throws(() => uploadKey({}, 'unused'), { code: 'ERR_LEGACY_EXCHANGE_DISABLED' });
});

test('API reader accepts standard ML-DSA-65 JWT alongside authorized RSA without switching its writer', () => {
  const keys = loadSigningKeys({ API_TOKEN_PRIVATE_KEY: pem(rsa.privateKey), API_TOKEN_VERIFICATION_KEYS: JSON.stringify(readers) });
  assert.equal(verifyToken(pq.token, keys, now)?.sub, 'acme');
  assert.equal(verifyToken(jwt(rsa.privateKey, { alg: 'RS256', kid: 'rsa-2026' }), keys, now)?.sub, 'acme');
  const issued = issueToken('acme', keys, now);
  assert.deepEqual(JSON.parse(Buffer.from(issued.split('.')[0], 'base64url')), { alg: 'RS256', typ: 'JWT' });
  assert.equal(classicalReader(issued, pem(rsa.publicKey), now)?.sub, 'acme', 'old RSA-only reader accepts unchanged writer');
  assert.equal(classicalReader(pq.token, pem(rsa.publicKey), now), null, 'old reader refuses new format');
});

test('gateway reader accepts standard ML-DSA-65 JWT and retains trusted issuer/algorithm binding', () => {
  assert.equal(verifyLegacyToken(pq.token, readers, now)?.sub, 'acme');
  assert.equal(verifyLegacyToken(jwt(rsa.privateKey, { alg: 'RS256', kid: 'rsa-2026' }), readers, now)?.sub, 'acme');
  assert.equal(verifyLegacyToken(jwt(rsa.privateKey, { alg: 'RS256', kid: 'rsa-2026' }, { ...claims, iss: 'https://attacker.example' }), readers, now), null);
  assert.equal(verifyLegacyToken(jwt(rsa.privateKey, { alg: 'RS256', kid: 'pq-2026' }), readers, now), null);
});

test('both JWT readers reject tampering, unknown keys, algorithm substitution and malformed parts', () => {
  const keys = loadSigningKeys({ API_TOKEN_VERIFICATION_KEYS: JSON.stringify(readers) });
  const [header, payload, signature] = pq.token.split('.');
  const badTokens = [
    `${header}.${b64({ ...claims, sub: 'admin' })}.${signature}`,
    `${header}.${payload}.${Buffer.alloc(3309).toString('base64url')}`,
    `${b64({ alg: 'ML-DSA-65', kid: 'unknown' })}.${payload}.${signature}`,
    `${b64({ alg: 'ML-DSA-44', kid: 'pq-2026' })}.${payload}.${signature}`,
    `${b64({ alg: 'none', kid: 'pq-2026' })}.${payload}.${signature}`,
    `${b64({ alg: 'ML-DSA-65', kid: 'pq-2026', crit: ['unrecognized'] })}.${payload}.${signature}`,
    `${b64({ alg: 'ML-DSA-65', kid: 'pq-2026', b64: false })}.${payload}.${signature}`,
    `${pq.token}.extra`, `${header}.${payload}.`, `!.${payload}.${signature}`,
    jwt(rsa.privateKey, { alg: 'RS256', kid: 'rsa-2026' }, { ...claims, iss: 'wrong' }),
  ];
  const data = `${b64({ alg: 'HS256', kid: 'rsa-2026' })}.${payload}`;
  badTokens.push(`${data}.${createHmac('sha256', pem(rsa.publicKey)).update(data).digest('base64url')}`);
  for (const token of badTokens) {
    assert.equal(verifyToken(token, keys, now), null);
    assert.equal(verifyLegacyToken(token, readers, now), null);
  }
  assert.equal(verifyToken(pq.token, keys, now + 900000), null);
  assert.equal(verifyLegacyToken(pq.token, readers, now + 900000), null);
});

test('supported runtime implements pure ML-DSA-65 with standard signature size', () => {
  assert.equal(Number(process.versions.node.split('.')[0]), 24);
  const [major, minor] = process.versions.openssl.split('.').map(Number);
  assert.ok(major > 3 || (major === 3 && minor >= 5));
  const { publicKey, privateKey } = generateKeyPairSync('ml-dsa-65');
  const data = Buffer.from('runtime capability probe');
  const signature = sign(null, data, privateKey);
  assert.equal(publicKey.asymmetricKeyType, 'ml-dsa-65');
  assert.equal(signature.length, 3309);
});

test('configured verification records reject weak, wrong-type, unsupported and ambiguous keys', () => {
  for (const entries of [
    [{ ...rsaEntry, publicKey: pem(weak.publicKey) }],
    [{ ...rsaEntry, publicKey: pem(ec.publicKey) }],
    [{ ...rsaEntry, alg: 'HS256' }],
    [{ ...rsaEntry, alg: 'ML-DSA-65' }],
    [{ ...pqEntry, alg: 'RS256' }],
    [{ ...rsaEntry, publicKey: pem(rsa.privateKey) }],
    [{ ...rsaEntry, issuer: '' }],
    [{ ...rsaEntry, kid: '' }],
    [rsaEntry, rsaEntry],
  ]) {
    assert.throws(() => loadSigningKeys({ API_TOKEN_VERIFICATION_KEYS: JSON.stringify(entries) }), { message: 'Invalid token verification keys' });
    assert.equal(verifyLegacyToken(jwt(rsa.privateKey, { alg: 'RS256', kid: 'rsa-2026' }), entries, now), null);
  }
});

test('RSA-2048 generated and imported baseline remains authorized, with optional key IDs', () => {
  const generated = loadSigningKeys({});
  assert.equal(generated.publicKey.asymmetricKeyDetails.modulusLength, 2048);
  assert.equal(verifyToken(issueToken('acme', generated, now), generated, now)?.sub, 'acme');
  const imported = loadSigningKeys({ API_TOKEN_PRIVATE_KEY: pem(rsa.privateKey), API_TOKEN_KEY_ID: 'local-rsa', API_TOKEN_ISSUER: claims.iss });
  const token = issueToken('acme', imported, now);
  assert.equal(JSON.parse(Buffer.from(token.split('.')[0], 'base64url')).kid, 'local-rsa');
  assert.equal(verifyToken(token, imported, now)?.iss, claims.iss);
});
