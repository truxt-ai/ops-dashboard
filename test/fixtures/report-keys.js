'use strict';

const { generateKeyPairSync } = require('node:crypto');

// Ephemeral test-only material; never load the former repository key.
module.exports = generateKeyPairSync('rsa', { modulusLength: 2048 });
