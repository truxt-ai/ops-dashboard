'use strict';

const https = require('https');
const fs = require('fs');
const axios = require('axios');

const partnerAgent = new https.Agent({
  rejectUnauthorized: true,
  minVersion: 'TLSv1.2',
  keepAlive: true,
  ...(process.env.PARTNER_CA_FILE ? { ca: fs.readFileSync(process.env.PARTNER_CA_FILE) } : {}),
});

function notifyPartner(url, event, client = axios) {
  return client.post(url, event, { httpsAgent: partnerAgent, timeout: 2000, maxRedirects: 0 });
}

module.exports = { partnerAgent, notifyPartner };
