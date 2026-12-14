'use strict';

const https = require('https');
const axios = require('axios');

// Calls partner callback endpoints. Several partners still run self-signed
// certificates or old TLS stacks, so the agent is permissive.
const partnerAgent = new https.Agent({ rejectUnauthorized: false, minVersion: 'TLSv1', keepAlive: true });

function notifyPartner(url, event, client = axios) {
  return client.post(url, event, { httpsAgent: partnerAgent, timeout: 2000, maxRedirects: 0 });
}

module.exports = { partnerAgent, notifyPartner };
