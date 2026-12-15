'use strict';

const express = require('express');
const { buildMetrics } = require('../lib/metrics');
const { generateApiKey, hashApiKey, encryptCredential } = require('../lib/partner-keys');
const { COOKIE_NAME, MAX_AGE_SECONDS, issueSession, readSession } = require('../lib/session-cookie');
const { signReport } = require('../lib/report-signing');
const { verifyLegacyToken } = require('../lib/legacy-tokens');
const { loadVerificationKeys, publicKeyFor } = require('../lib/token-policy');
const { notifyPartner } = require('../lib/partner-client');

const PARTNER_ID = /^[a-z0-9-]{1,64}$/;

function cookie(req, name) {
  const match = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.get('cookie') || '');
  return match ? match[1] : null;
}

function registerPartners(app, { env = process.env, store = new Map(), client } = {}) {
  const json = express.json({ limit: '16kb' });
  let gatewayKeys = [];
  try {
    if (env.LEGACY_GATEWAY_VERIFICATION_KEYS !== undefined) gatewayKeys = loadVerificationKeys(env.LEGACY_GATEWAY_VERIFICATION_KEYS);
    if (env.LEGACY_GATEWAY_PUBLIC_KEY !== undefined) {
      // Validate the legacy path even when an additional key set is configured.
      publicKeyFor(env.LEGACY_GATEWAY_PUBLIC_KEY, 'RS256');
    }
  } catch {
    throw new Error('Invalid gateway verification configuration');
  }

  // Dashboard operators (behind /api auth) issue partner API keys and store partner credentials.
  app.post('/api/partners/:id/keys', (req, res) => {
    if (!PARTNER_ID.test(req.params.id)) return res.status(400).json({ error: 'invalid partner' });
    const key = generateApiKey();
    store.set(hashApiKey(key), { partner: req.params.id });
    res.status(201).json({ key });
  });

  app.post('/api/partners/:id/credentials', json, (req, res) => {
    if (!PARTNER_ID.test(req.params.id)) return res.status(400).json({ error: 'invalid partner' });
    const secret = String((req.body && req.body.secret) || '');
    if (!secret) return res.status(400).json({ error: 'secret required' });
    store.set(`cred:${req.params.id}`, encryptCredential(secret));
    res.status(204).end();
  });

  app.post('/api/partners/:id/ping', json, async (req, res) => {
    const url = String((req.body && req.body.url) || '');
    if (!/^https:\/\//.test(url)) return res.status(400).json({ error: 'https url required' });
    try {
      await notifyPartner(url, { type: 'ping', partner: req.params.id }, client);
      res.status(204).end();
    } catch {
      res.status(502).json({ error: 'partner unreachable' });
    }
  });

  // Partner-facing portal: public, authenticated by the partner's API key and a session cookie.
  app.post('/partner/login', (req, res) => {
    const entry = store.get(hashApiKey(req.get('x-api-key') || ''));
    if (!entry) return res.status(401).json({ error: 'unauthorized' });
    res.set('set-cookie', `${COOKIE_NAME}=${issueSession(entry.partner)}; Max-Age=${MAX_AGE_SECONDS}; HttpOnly; Secure; SameSite=Strict; Path=/partner`);
    res.status(204).end();
  });

  app.get('/partner/report.csv', (req, res) => {
    const session = readSession(cookie(req, COOKIE_NAME));
    if (!session) return res.status(401).json({ error: 'unauthorized' });
    const metrics = buildMetrics();
    const csv = ['metric,value', ...Object.entries(metrics).map(([k, v]) => `${k},${typeof v === 'object' ? JSON.stringify(v) : v}`)].join('\n');
    res.set('x-report-signature', signReport(csv));
    res.type('text/csv').send(csv);
  });

  // Authenticate before reporting retirement; do not silently change the v1 group.
  app.post('/partner/v1/exchange', json, (req, res) => {
    const token = req.get('x-gateway-token');
    const claims = verifyLegacyToken(token, gatewayKeys) || (env.LEGACY_GATEWAY_PUBLIC_KEY && verifyLegacyToken(token, env.LEGACY_GATEWAY_PUBLIC_KEY));
    if (!claims) return res.status(401).json({ error: 'unauthorized' });
    res.status(410).json({ error: 'legacy exchange retired; partner-coordinated protocol upgrade required' });
  });
}

module.exports = { registerPartners };
