'use strict';

const {
  createPrivateKey,
  createPublicKey,
  KeyObject,
  createSign,
  verify,
  generateKeyPairSync,
} = require('crypto');

// Short-lived partner tokens; dashboard bearer authentication is separate.
const TOKEN_TTL_SECONDS = 15 * 60;
const MAX_TOKEN_LENGTH = 8192;
const MAX_HEADER_LENGTH = 1024;
const ALGORITHMS = new Map([
  ['RS256', { keyType: 'rsa', digest: 'RSA-SHA256' }],
  ['ML-DSA-65', { keyType: 'ml-dsa-65', digest: null }],
]);

function rsaSigningKey(keys) {
  const key = keys.privateKey instanceof KeyObject ? keys.privateKey : createPrivateKey(keys.privateKey);
  if ((keys.algorithm !== undefined && keys.algorithm !== 'RS256') || key.asymmetricKeyType !== 'rsa') {
    throw new TypeError('Token issuance requires an RS256 RSA key');
  }
  return key;
}

function loadSigningKeys(env = process.env) {
  if (env.API_TOKEN_PRIVATE_KEY) {
    const privateKey = createPrivateKey(env.API_TOKEN_PRIVATE_KEY);
    rsaSigningKey({ privateKey });
    return { algorithm: 'RS256', privateKey, publicKey: createPublicKey(privateKey) };
  }
  return { algorithm: 'RS256', ...generateKeyPairSync('rsa', { modulusLength: 2048 }) };
}

const encode = value => Buffer.from(value).toString('base64url');
const decodeJson = value => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));

function issueToken(subject, keys, now = Date.now()) {
  const iat = Math.floor(now / 1000);
  const header = encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = encode(JSON.stringify({ sub: subject, iat, exp: iat + TOKEN_TTL_SECONDS }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${encode(signer.sign(rsaSigningKey(keys)))}`;
}

function verifyToken(token, keys, now = Date.now()) {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts;
  if (header.length > MAX_HEADER_LENGTH || parts.some(part =>
    !/^[A-Za-z0-9_-]+$/.test(part) || encode(Buffer.from(part, 'base64url')) !== part)) return null;
  try {
    const protectedHeader = decodeJson(header);
    if (!protectedHeader || typeof protectedHeader !== 'object' || Array.isArray(protectedHeader)) return null;
    const algorithm = ALGORITHMS.get(protectedHeader.alg);
    if (!algorithm || protectedHeader.crit !== undefined || protectedHeader.b64 !== undefined) return null;
    if (protectedHeader.kid !== undefined &&
      (typeof protectedHeader.kid !== 'string' || protectedHeader.kid.length > 128)) return null;
    // Legacy single-key callers stay RS256-only. Key sets require explicit algorithm bindings.
    const readers = Array.isArray(keys) ? keys : [{ algorithm: 'RS256', ...keys }];
    const matches = readers.filter(key => key.algorithm === protectedHeader.alg && key.kid === protectedHeader.kid);
    if (matches.length !== 1) return null;
    const configuredKey = matches[0].publicKey;
    const publicKey = configuredKey instanceof KeyObject ? configuredKey : createPublicKey(configuredKey);
    if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== algorithm.keyType) return null;
    // RFC 9964 uses pure ML-DSA with empty context, not HashML-DSA.
    if (!verify(algorithm.digest, Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url'))) return null;
    const claims = decodeJson(payload);
    return claims && !Array.isArray(claims) && Number.isFinite(claims.exp) && claims.exp * 1000 > now ? claims : null;
  } catch {
    return null;
  }
}

module.exports = { TOKEN_TTL_SECONDS, loadSigningKeys, issueToken, verifyToken };
