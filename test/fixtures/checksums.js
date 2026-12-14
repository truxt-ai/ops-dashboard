'use strict';

const { createHash } = require('crypto');

// Stable short ids for fixture files, so snapshot names do not change between runs.
const fixtureId = content => createHash('md5').update(content).digest('hex').slice(0, 8);

module.exports = { fixtureId };
