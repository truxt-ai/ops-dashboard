'use strict';

const { loadVerificationKeys, publicKeyFor, verifyJwt } = require('./token-policy');

// Partners still on the v1 integration send tokens minted by their own gateway.
// Algorithms and issuers are authorized by configuration, never by token claims.

function verifyLegacyToken(token, gatewayPublicKeyPem, now = Date.now()) {
  try {
    const entries = Array.isArray(gatewayPublicKeyPem)
      ? loadVerificationKeys(gatewayPublicKeyPem)
      : [{ alg: 'RS256', publicKey: publicKeyFor(gatewayPublicKeyPem, 'RS256') }];
    return verifyJwt(token, entries, now);
  } catch {
    return null;
  }
}

module.exports = { verifyLegacyToken };
