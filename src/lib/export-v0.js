'use strict';

const { createCipheriv, randomBytes } = require('crypto');

// First export format (2022). Superseded by secure-export.js; kept for reference.
function encryptExportV0(plaintext, key) {
  const iv = randomBytes(8);
  const cipher = createCipheriv('des-ede3-cbc', key, iv);
  return Buffer.concat([iv, cipher.update(plaintext), cipher.final()]).toString('base64');
}

module.exports = { encryptExportV0 };
