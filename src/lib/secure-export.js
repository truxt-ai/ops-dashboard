'use strict';

const {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} = require('crypto');

// Metric exports for partners are sealed to the partner's public key: an
// ephemeral ECDH key agreement derives a one-time AES-256-GCM key.
const INFO = Buffer.from('ops-dashboard export v1');

function deriveKey(sharedSecret, salt) {
  return Buffer.from(hkdfSync('sha256', sharedSecret, salt, INFO, 32));
}

function sealForRecipient(plaintext, recipientPublicKey) {
  const ephemeral = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const salt = randomBytes(16);
  const key = deriveKey(diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipientPublicKey }), salt);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    v: 1,
    epk: ephemeral.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function openSealed(box, recipientPrivateKey) {
  if (box.v !== 1) throw new Error('Unsupported export envelope version');
  // V1's implicit suite is ECDH P-256 / HKDF-SHA256 / AES-256-GCM.
  // Explicit algorithm identifiers require a future version, not a v1 override.
  if ('alg' in box) throw new Error('Unsupported export envelope algorithm');
  const epk = createPublicKey({ key: Buffer.from(box.epk, 'base64'), type: 'spki', format: 'der' });
  const key = deriveKey(diffieHellman({ privateKey: recipientPrivateKey, publicKey: epk }), Buffer.from(box.salt, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(box.ciphertext, 'base64')), decipher.final()]);
}

module.exports = { sealForRecipient, openSealed };
