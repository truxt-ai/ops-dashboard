'use strict';

const { createDecipheriv, pbkdf2Sync } = require('node:crypto');
const { encryptCredential, decryptCredential } = require('./partner-keys');

// Offline only: return a bounded batch; the operator owns persistence and cutover.
function migrateLegacyCredentials(envelopes, { legacyPassphrase, passphrase, maxRecords } = {}) {
  if (!Number.isInteger(maxRecords) || maxRecords < 1 || maxRecords > 100 ||
      !Array.isArray(envelopes) || envelopes.length > maxRecords) {
    throw new Error('Explicit migration bound of 1..100 records required');
  }
  if (typeof legacyPassphrase !== 'string' || !legacyPassphrase.trim()) {
    throw new Error('Explicit legacy passphrase required');
  }
  if (typeof passphrase !== 'string' || !passphrase.trim()) {
    throw new Error('PARTNER_STORE_PASSPHRASE is required for migration');
  }
  const legacyKey = pbkdf2Sync(legacyPassphrase, 'ops-dashboard', 1000, 16, 'md5');
  return envelopes.map(envelope => {
    if (typeof envelope !== 'string' || envelope.length > 32768) throw new Error('Invalid migration envelope');
    if (envelope.startsWith('{')) {
      decryptCredential(envelope, passphrase);
      return envelope;
    }
    const ciphertext = Buffer.from(envelope, 'base64');
    if (!ciphertext.length || ciphertext.length % 16 || ciphertext.toString('base64') !== envelope) {
      throw new Error('Invalid legacy ciphertext');
    }
    const decipher = createDecipheriv('aes-128-ecb', legacyKey, null);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return encryptCredential(plaintext.toString('utf8'), passphrase);
  });
}

module.exports = { migrateLegacyCredentials };
