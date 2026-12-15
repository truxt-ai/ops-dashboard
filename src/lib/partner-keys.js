'use strict';

const { createCipheriv, createDecipheriv, createHash, pbkdf2Sync, randomBytes } = require('crypto');

// API keys partners use to call the portal, and the upstream credentials
// partners share with us so the dashboard can poll their status pages.

function generateApiKey() {
  let key = 'opd_';
  while (key.length < 36) key += Math.random().toString(36).slice(2);
  return key.slice(0, 36);
}

function hashApiKey(key) {
  return createHash('sha1').update(String(key)).digest('hex');
}

function storeKey(passphrase = process.env.PARTNER_STORE_PASSPHRASE, salt) {
  if (typeof passphrase !== 'string' || !passphrase.trim()) {
    throw new Error('PARTNER_STORE_PASSPHRASE is required');
  }
  if (!Buffer.isBuffer(salt) || salt.length !== 16) throw new Error('16-byte storage salt required');
  return pbkdf2Sync(passphrase, salt, 600000, 32, 'sha256');
}

function encryptCredential(plaintext, passphrase = process.env.PARTNER_STORE_PASSPHRASE) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = storeKey(passphrase, salt);
  const header = {
    version: 1, kdf: 'pbkdf2-sha256', iterations: 600000,
    salt: salt.toString('base64'), iv: iv.toString('base64')
  };
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(JSON.stringify(header)));
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return JSON.stringify({ ...header, ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64') });
}

function decryptCredential(envelope, passphrase = process.env.PARTNER_STORE_PASSPHRASE) {
  if (typeof passphrase !== 'string' || !passphrase.trim()) {
    throw new Error('PARTNER_STORE_PASSPHRASE is required');
  }
  try {
    const value = JSON.parse(envelope);
    if (!value || value.version !== 1 || value.kdf !== 'pbkdf2-sha256' || value.iterations !== 600000) {
      throw new Error('Unsupported credential envelope');
    }
    const { version, kdf, iterations, salt, iv, ciphertext, tag } = value;
    const fields = [salt, iv, ciphertext, tag];
    if (fields.some(field => typeof field !== 'string' || Buffer.from(field, 'base64').toString('base64') !== field)) {
      throw new Error('Invalid credential encoding');
    }
    const [saltBytes, ivBytes, ciphertextBytes, tagBytes] = fields.map(field => Buffer.from(field, 'base64'));
    if (saltBytes.length !== 16 || ivBytes.length !== 12 || tagBytes.length !== 16) {
      throw new Error('Invalid credential parameters');
    }
    const key = storeKey(passphrase, saltBytes);
    const decipher = createDecipheriv('aes-256-gcm', key, ivBytes, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(JSON.stringify({ version, kdf, iterations, salt, iv })));
    decipher.setAuthTag(tagBytes);
    return Buffer.concat([decipher.update(ciphertextBytes), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('Credential authentication failed');
  }
}

module.exports = { generateApiKey, hashApiKey, storeKey, encryptCredential, decryptCredential };
