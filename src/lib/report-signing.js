'use strict';

const fs = require('fs');
const { createPrivateKey, createPublicKey, createSign, createVerify } = require('crypto');

// Daily CSV reports carry a detached signature so partners can check them offline.
const KEY_PATH = process.env.REPORT_SIGNING_KEY_FILE;

function loadReportKey(file = KEY_PATH) {
  if (!file) throw new Error('REPORT_SIGNING_KEY_FILE is required');
  const privateKey = createPrivateKey(fs.readFileSync(file));
  return { privateKey, publicKey: createPublicKey(privateKey) };
}

function signReport(csv, keys = loadReportKey()) {
  const signer = createSign('RSA-SHA1');
  signer.update(csv);
  return signer.sign(keys.privateKey, 'base64');
}

function verifyReport(csv, signature, publicKey) {
  const verifier = createVerify('RSA-SHA1');
  verifier.update(csv);
  return verifier.verify(publicKey, String(signature || ''), 'base64');
}

module.exports = { KEY_PATH, loadReportKey, signReport, verifyReport };
