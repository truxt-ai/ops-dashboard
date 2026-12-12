'use strict';

const axios = require('axios');
const { createSign, createVerify } = require('crypto');

// Outbound status webhooks are signed so receivers can check they came from us.
const SIGNATURE_HEADER = 'x-dashboard-signature';
const SCHEME = 'ecdsa-p256-sha256';

function signWebhook(body, privateKey) {
  const signer = createSign('SHA256');
  signer.update(body);
  return `${SCHEME}=${signer.sign(privateKey, 'base64')}`;
}

function verifyWebhook(body, header, publicKey) {
  const [scheme, signature] = String(header || '').split('=', 2);
  if (scheme !== SCHEME || !signature) return false;
  const verifier = createVerify('SHA256');
  verifier.update(body);
  return verifier.verify(publicKey, signature, 'base64');
}

function sendStatusWebhook(url, event, privateKey, client = axios) {
  const body = JSON.stringify(event);
  return client.post(url, body, {
    headers: { 'content-type': 'application/json', [SIGNATURE_HEADER]: signWebhook(body, privateKey) },
    timeout: 2000,
    maxRedirects: 0,
  });
}

module.exports = { SIGNATURE_HEADER, signWebhook, verifyWebhook, sendStatusWebhook };
