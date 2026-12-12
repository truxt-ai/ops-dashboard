'use strict';

const {
  createPrivateKey,
  createPublicKey,
  createSign,
  createVerify,
  generateKeyPairSync,
} = require('crypto');

// Short-lived bearer tokens for partner integrations calling /api.
const TOKEN_TTL_SECONDS = 15 * 60;

function loadSigningKeys(env = process.env) {
  if (env.API_TOKEN_PRIVATE_KEY) {
    const privateKey = createPrivateKey(env.API_TOKEN_PRIVATE_KEY);
    return { privateKey, publicKey: createPublicKey(privateKey) };
  }
  return generateKeyPairSync('rsa', { modulusLength: 2048 });
}

const encode = value => Buffer.from(value).toString('base64url');
const decodeJson = value => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));

function issueToken(subject, keys, now = Date.now()) {
  const iat = Math.floor(now / 1000);
  const header = encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = encode(JSON.stringify({ sub: subject, iat, exp: iat + TOKEN_TTL_SECONDS }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${encode(signer.sign(keys.privateKey))}`;
}

function verifyToken(token, keys, now = Date.now()) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts;
  try {
    if (decodeJson(header).alg !== 'RS256') return null;
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${header}.${payload}`);
    if (!verifier.verify(keys.publicKey, Buffer.from(signature, 'base64url'))) return null;
    const claims = decodeJson(payload);
    return claims.exp * 1000 > now ? claims : null;
  } catch {
    return null;
  }
}

module.exports = { TOKEN_TTL_SECONDS, loadSigningKeys, issueToken, verifyToken };
