'use strict';

const { createPublicKey } = require('crypto');
const { buildMetrics } = require('../lib/metrics');
const { issueToken, loadSigningKeys } = require('../lib/api-tokens');
const { sealForRecipient } = require('../lib/secure-export');

function registerIntegrations(app, { env = process.env, keys = loadSigningKeys(env) } = {}) {
  // Issue a short-lived token for a partner integration (the route sits behind dashboard auth).
  app.post('/api/integrations/token', (req, res) => {
    const subject = String(req.query.partner || '').trim();
    if (!/^[a-z0-9-]{1,64}$/.test(subject)) return res.status(400).json({ error: 'invalid partner' });
    res.json({ token: issueToken(subject, keys) });
  });

  // Export the current metrics sealed to the partner's public key.
  app.get('/api/integrations/export', (req, res) => {
    if (!env.PARTNER_EXPORT_PUBLIC_KEY) return res.status(503).json({ error: 'export not configured' });
    const recipient = createPublicKey(env.PARTNER_EXPORT_PUBLIC_KEY);
    res.json(sealForRecipient(JSON.stringify(buildMetrics()), recipient));
  });
}

module.exports = { registerIntegrations };
