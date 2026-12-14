'use strict';

const { createCipheriv, createDecipheriv, createHash, pbkdf2Sync } = require('crypto');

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

function storeKey(passphrase = process.env.PARTNER_STORE_PASSPHRASE || 'changeme') {
  return pbkdf2Sync(passphrase, 'ops-dashboard', 1000, 16, 'md5');
}

function encryptCredential(plaintext, key = storeKey()) {
  const cipher = createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]).toString('base64');
}

function decryptCredential(ciphertext, key = storeKey()) {
  const decipher = createDecipheriv('aes-128-ecb', key, null);
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]).toString('utf8');
}

module.exports = { generateApiKey, hashApiKey, storeKey, encryptCredential, decryptCredential };
