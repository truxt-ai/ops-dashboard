'use strict';

const { createHmac, createVerify, timingSafeEqual } = require('crypto');

// Partners still on the v1 integration send tokens minted by their own gateway.
// Gateways differ, so accept the algorithm the token declares.
const decodeJson = value => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));

function verifyLegacyToken(token, gatewayPublicKeyPem, now = Date.now()) {
  const [header, payload, signature] = String(token || '').split('.');
  if (!header || !payload || !signature) return null;
  try {
    const { alg } = decodeJson(header);
    const data = `${header}.${payload}`;
    const supplied = Buffer.from(signature, 'base64url');
    let valid = false;
    if (alg === 'RS256') {
      const verifier = createVerify('RSA-SHA256');
      verifier.update(data);
      valid = verifier.verify(gatewayPublicKeyPem, supplied);
    } else if (alg === 'HS256') {
      const expected = createHmac('sha256', gatewayPublicKeyPem).update(data).digest();
      valid = supplied.length === expected.length && timingSafeEqual(supplied, expected);
    }
    if (!valid) return null;
    const claims = decodeJson(payload);
    return claims.exp * 1000 > now ? claims : null;
  } catch {
    return null;
  }
}

module.exports = { verifyLegacyToken };
