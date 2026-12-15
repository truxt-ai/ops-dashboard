'use strict';

const { createPublicKey, createVerify } = require('crypto');

// Partners still on the v1 integration send tokens minted by their own gateway.
// The configured gateway verification key is trusted only for RS256 tokens.
const decodeJson = value => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));

function verifyLegacyToken(token, gatewayPublicKeyPem, now = Date.now()) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts.some(part => !part)) return null;
  const [header, payload, signature] = parts;
  try {
    const { alg } = decodeJson(header);
    if (alg !== 'RS256') return null;
    const key = createPublicKey(gatewayPublicKeyPem);
    if (key.asymmetricKeyType !== 'rsa') return null;
    const data = `${header}.${payload}`;
    const supplied = Buffer.from(signature, 'base64url');
    const verifier = createVerify('RSA-SHA256');
    verifier.update(data);
    if (!verifier.verify(key, supplied)) return null;
    const claims = decodeJson(payload);
    return claims.exp * 1000 > now ? claims : null;
  } catch {
    return null;
  }
}

module.exports = { verifyLegacyToken };
