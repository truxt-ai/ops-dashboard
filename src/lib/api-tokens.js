'use strict';

const {
  createPrivateKey,
  createPublicKey,
  createSign,
  generateKeyPairSync,
} = require('crypto');
const { validateKey, loadVerificationKeys, verifyJwt } = require('./token-policy');

// Short-lived bearer tokens for partner integrations calling /api.
const TOKEN_TTL_SECONDS = 15 * 60;

function loadSigningKeys(env = process.env) {
  let keys;
  try {
    if (env.API_TOKEN_PRIVATE_KEY !== undefined) {
      const privateKey = createPrivateKey(env.API_TOKEN_PRIVATE_KEY);
      validateKey(privateKey, 'RS256');
      keys = { privateKey, publicKey: createPublicKey(privateKey) };
    } else {
      keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    }
    if (env.API_TOKEN_KEY_ID !== undefined && !/^[a-zA-Z0-9._-]{1,128}$/.test(env.API_TOKEN_KEY_ID)) throw new Error();
    if (env.API_TOKEN_ISSUER !== undefined && (typeof env.API_TOKEN_ISSUER !== 'string' || !env.API_TOKEN_ISSUER.trim())) throw new Error();
  } catch {
    throw new Error('Invalid API token signing key');
  }
  const additional = env.API_TOKEN_VERIFICATION_KEYS === undefined ? [] : loadVerificationKeys(env.API_TOKEN_VERIFICATION_KEYS);
  if (additional.some(entry => entry.kid === env.API_TOKEN_KEY_ID)) throw new Error('Invalid token verification keys');
  return { ...keys, kid: env.API_TOKEN_KEY_ID, issuer: env.API_TOKEN_ISSUER, verificationKeys: [
    { kid: env.API_TOKEN_KEY_ID, alg: 'RS256', issuer: env.API_TOKEN_ISSUER, publicKey: keys.publicKey },
    ...additional,
  ] };
}

const encode = value => Buffer.from(value).toString('base64url');

function issueToken(subject, keys, now = Date.now()) {
  const iat = Math.floor(now / 1000);
  validateKey(keys.privateKey, 'RS256');
  const header = encode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: keys.kid }));
  const payload = encode(JSON.stringify({ sub: subject, iat, exp: iat + TOKEN_TTL_SECONDS, iss: keys.issuer }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${encode(signer.sign(keys.privateKey))}`;
}

function verifyToken(token, keys, now = Date.now()) {
  return verifyJwt(token, keys?.verificationKeys || [{ alg: 'RS256', publicKey: keys?.publicKey }], now);
}

module.exports = { TOKEN_TTL_SECONDS, loadSigningKeys, issueToken, verifyToken };
