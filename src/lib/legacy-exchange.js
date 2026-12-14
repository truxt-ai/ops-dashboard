'use strict';

const { createDiffieHellmanGroup, createHash } = require('crypto');

// v1 partners agree an upload key with classic Diffie-Hellman (Oakley group 2)
// before sending a batch of status events.
const GROUP = 'modp2';

function startExchange() {
  const dh = createDiffieHellmanGroup(GROUP);
  return { dh, publicKey: dh.generateKeys('base64') };
}

function uploadKey(dh, peerPublicKey) {
  return createHash('sha256').update(dh.computeSecret(peerPublicKey, 'base64')).digest();
}

module.exports = { GROUP, startExchange, uploadKey };
