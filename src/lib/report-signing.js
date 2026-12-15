'use strict';

const fs = require('fs');
const { createPrivateKey, createPublicKey, sign, verify } = require('crypto');

// Daily CSV reports carry a detached signature so partners can check them offline.
const ALGORITHMS = new Map([['rsa-sha256', 'RSA-SHA256'], ['rsa-sha512', 'RSA-SHA512']]);
const KEY_ID = /^[A-Za-z0-9._-]{1,128}$/;

function loadReportKey(file = process.env.REPORT_SIGNING_KEY_FILE) {
  if (!file) throw new Error('REPORT_SIGNING_KEY_FILE is required');
  const privateKey = createPrivateKey(fs.readFileSync(file));
  if (privateKey.asymmetricKeyType !== 'rsa') throw new Error('Report signing requires an RSA key');
  return { privateKey, publicKey: createPublicKey(privateKey) };
}

function signatureData(csv, { version, algorithm, keyId }) {
  return Buffer.concat([Buffer.from(JSON.stringify([version, algorithm, keyId]) + '\n'), Buffer.from(csv)]);
}

function signReport(csv, keys = loadReportKey(), { version, algorithm = 'rsa-sha256', keyId } = {}) {
  if (!ALGORITHMS.has(algorithm)) throw new Error('Unsupported report signature algorithm');
  const privateKey = keys.privateKey.asymmetricKeyType ? keys.privateKey : createPrivateKey(keys.privateKey);
  if (privateKey.asymmetricKeyType !== 'rsa') throw new Error('Report signing requires an RSA key');
  if (version === undefined) {
    if (algorithm !== 'rsa-sha256') throw new Error('Bare signatures require the rsa-sha256 algorithm');
    return sign('RSA-SHA256', Buffer.from(csv), privateKey).toString('base64');
  }
  if (version !== 1 || typeof keyId !== 'string' || !KEY_ID.test(keyId)) throw new Error('Invalid report signature version or key id');
  const envelope = { version, algorithm, keyId };
  envelope.signature = sign(ALGORITHMS.get(algorithm), signatureData(csv, envelope), privateKey).toString('base64');
  return JSON.stringify(envelope);
}

function verifyReport(csv, signature, publicKey, policy = {}) {
  try {
    if (typeof signature !== 'string' || !signature) return false;
    const key = publicKey.asymmetricKeyType ? publicKey : createPublicKey(publicKey);
    if (key.asymmetricKeyType !== 'rsa') return false;
    const algorithms = policy.algorithms || ['rsa-sha256'];
    if (!Array.isArray(algorithms)) return false;
    if (signature.startsWith('{')) {
      const envelope = JSON.parse(signature);
      if (envelope.version !== 1 || !ALGORITHMS.has(envelope.algorithm) ||
          typeof envelope.keyId !== 'string' || !KEY_ID.test(envelope.keyId) || envelope.keyId !== policy.keyId ||
          !algorithms.includes(envelope.algorithm)) return false;
      const bytes = Buffer.from(envelope.signature, 'base64');
      if (bytes.toString('base64') !== envelope.signature) return false;
      return verify(ALGORITHMS.get(envelope.algorithm), signatureData(csv, envelope), key, bytes);
    }
    const bytes = Buffer.from(signature, 'base64');
    if (bytes.toString('base64') !== signature) return false;
    if (algorithms.includes('rsa-sha256') && verify('RSA-SHA256', Buffer.from(csv), key, bytes)) return true;
    // Read-only compatibility, enabled only by a security-owner-supplied deadline.
    const deadline = typeof policy.legacySha1Until === 'string' ? Date.parse(policy.legacySha1Until) : NaN;
    return Number.isFinite(deadline) && Date.now() < deadline && verify('RSA-SHA1', Buffer.from(csv), key, bytes);
  } catch {
    return false;
  }
}

module.exports = { get KEY_PATH() { return process.env.REPORT_SIGNING_KEY_FILE; }, loadReportKey, signReport, verifyReport };
