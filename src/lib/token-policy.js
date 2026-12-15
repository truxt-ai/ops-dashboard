'use strict';

const { createPublicKey, verify } = require('crypto');

function validateKey(key, algorithm) {
  if (algorithm === 'RS256' && key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails.modulusLength >= 2048) return;
  if (algorithm === 'ML-DSA-65' && key.asymmetricKeyType === 'ml-dsa-65') return;
  throw new Error('Invalid token key');
}

function publicKeyFor(value, algorithm) {
  // createPublicKey also accepts private PEMs; verification configuration must not.
  if (Buffer.isBuffer(value)) value = value.toString('utf8');
  if (typeof value === 'string' && !/^-----BEGIN (RSA )?PUBLIC KEY-----/.test(value.trim())) throw new Error('Invalid token key');
  if (typeof value !== 'string' && (!value || value.type !== 'public')) throw new Error('Invalid token key');
  const key = value && value.type === 'public' ? value : createPublicKey(value);
  if (key.type !== 'public') throw new Error('Invalid token key');
  validateKey(key, algorithm);
  return key;
}

function loadVerificationKeys(value) {
  try {
    const entries = typeof value === 'string' ? JSON.parse(value) : value;
    if (!Array.isArray(entries)) throw new Error();
    const ids = new Set();
    return entries.map(entry => {
      if (!entry || typeof entry.kid !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(entry.kid) || ids.has(entry.kid)) throw new Error();
      if (typeof entry.issuer !== 'string' || !entry.issuer.trim()) throw new Error();
      ids.add(entry.kid);
      return { kid: entry.kid, alg: entry.alg, issuer: entry.issuer, publicKey: publicKeyFor(entry.publicKey, entry.alg) };
    });
  } catch {
    throw new Error('Invalid token verification keys');
  }
}

function verifyJwt(token, entries, now) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) return null;
    const [header, payload, signature] = parts;
    const metadata = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || metadata.crit !== undefined || metadata.b64 !== undefined) return null;
    const entry = entries.find(key => key.kid === metadata.kid);
    if (!entry || metadata.alg !== entry.alg) return null;
    const key = publicKeyFor(entry.publicKey, entry.alg);
    // RFC 9964 uses pure ML-DSA with an empty context, not a pre-hash variant.
    if (!verify(entry.alg === 'ML-DSA-65' ? null : 'sha256', Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, 'base64url'))) return null;
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!claims || typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp * 1000 <= now) return null;
    if (entry.issuer !== undefined && claims.iss !== entry.issuer) return null;
    return claims;
  } catch {
    return null;
  }
}

module.exports = { validateKey, publicKeyFor, loadVerificationKeys, verifyJwt };
