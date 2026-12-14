'use strict';

const express = require('express');
const { createHash } = require('crypto');
const { buildMetrics } = require('../lib/metrics');
const { generateApiKey, hashApiKey, encryptCredential } = require('../lib/partner-keys');
const { COOKIE_NAME, MAX_AGE_SECONDS, issueSession, readSession } = require('../lib/session-cookie');
const { signReport } = require('../lib/report-signing');
const { verifyLegacyToken } = require('../lib/legacy-tokens');
const { startExchange, uploadKey } = require('../lib/legacy-exchange');
const { notifyPartner } = require('../lib/partner-client');

const PARTNER_ID = /^[a-z0-9-]{1,64}$/;

function cookie(req, name) {
  const match = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.get('cookie') || '');
  return match ? match[1] : null;
}

function registerPartners(app, { env = process.env, store = new Map(), client } = {}) {
  const json = express.json({ limit: '16kb' });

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
    if (!env.SESSION_SECRET) return res.status(503).json({ error: 'session auth not configured' });
    const key = req.get('x-api-key') || '';
    let entry = store.get(hashApiKey(key));
    if (!entry) {
      // Read-only compatibility: predictable legacy keys still require rotation, not rehashing.
      const legacyHash = createHash('sha1').update(key).digest('hex');
      entry = store.get(`sha1:${legacyHash}`) || store.get(legacyHash);
    }
    if (!entry) return res.status(401).json({ error: 'unauthorized' });
    res.set('set-cookie', `${COOKIE_NAME}=${issueSession(entry.partner, Date.now(), env.SESSION_SECRET)}; Max-Age=${MAX_AGE_SECONDS}; HttpOnly; Secure; SameSite=Strict; Path=/partner`);
    res.status(204).end();
  });

  app.get('/partner/report.csv', (req, res) => {
    const session = readSession(cookie(req, COOKIE_NAME), Date.now(), env.SESSION_SECRET || '');
    if (!session) return res.status(401).json({ error: 'unauthorized' });
    const metrics = buildMetrics();
    const csv = ['metric,value', ...Object.entries(metrics).map(([k, v]) => `${k},${typeof v === 'object' ? JSON.stringify(v) : v}`)].join('\n');
    res.set('x-report-signature', signReport(csv));
    res.type('text/csv').send(csv);
  });

  // v1 integration: gateway tokens and a Diffie-Hellman upload key.
  app.post('/partner/v1/exchange', json, (req, res) => {
    const claims = env.LEGACY_GATEWAY_PUBLIC_KEY && verifyLegacyToken(req.get('x-gateway-token'), env.LEGACY_GATEWAY_PUBLIC_KEY);
    if (!claims) return res.status(401).json({ error: 'unauthorized' });
    const peer = String((req.body && req.body.publicKey) || '');
    if (!peer) return res.status(400).json({ error: 'publicKey required' });
    const { dh, publicKey } = startExchange();
    store.set(`upload:${claims.sub}`, uploadKey(dh, peer));
    res.json({ publicKey });
  });
}

module.exports = { registerPartners };
