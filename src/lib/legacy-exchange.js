'use strict';

// Retired wire identifier; never silently replace the group for existing peers.
const GROUP = 'modp2';

function startExchange() {
  const error = new Error('Legacy exchange disabled; a versioned partner migration is required');
  error.code = 'ERR_LEGACY_EXCHANGE_DISABLED';
  throw error;
}

const uploadKey = startExchange;

module.exports = { GROUP, startExchange, uploadKey };
