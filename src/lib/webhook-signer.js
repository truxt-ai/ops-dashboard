'use strict';

const axios = require('axios');
const { createSign, createVerify, createPrivateKey, createPublicKey, KeyObject } = require('crypto');

// Outbound status webhooks are signed so receivers can check they came from us.
const SIGNATURE_HEADER = 'x-dashboard-signature';
const SCHEME = 'ecdsa-p256-sha256';
const SCHEMES = new Map([
  [SCHEME, { digest: 'SHA256', keyType: 'ec', namedCurve: 'prime256v1' }],
]);

function compatibleKey(key, scheme, parseKey) {
  const material = key?.key || key;
  const keyObject = material instanceof KeyObject ? material : parseKey(key);
  return keyObject.asymmetricKeyType === scheme.keyType && keyObject.asymmetricKeyDetails?.namedCurve === scheme.namedCurve;
}

function signWebhook(body, privateKey) {
  const scheme = SCHEMES.get(SCHEME);
  if (!compatibleKey(privateKey, scheme, createPrivateKey)) throw new TypeError('Incompatible webhook signature key');
  const signer = createSign(scheme.digest);
  signer.update(body);
  return `${SCHEME}=${signer.sign(privateKey, 'base64')}`;
}

function verifyWebhook(body, header, publicKey) {
  if (typeof header !== 'string') return false;
  const separator = header.indexOf('=');
  const scheme = SCHEMES.get(header.slice(0, separator));
  if (!scheme) return false;
  const encodedSignature = header.slice(separator + 1);
  const signature = Buffer.from(encodedSignature, 'base64');
  if (!signature.length || signature.toString('base64') !== encodedSignature) return false;
  try {
    if (!compatibleKey(publicKey, scheme, createPublicKey)) return false;
    const verifier = createVerify(scheme.digest);
    verifier.update(body);
    return verifier.verify(publicKey, signature);
  } catch {
    return false;
  }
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
