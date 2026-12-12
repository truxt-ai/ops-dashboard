'use strict';

const fs = require('fs');
const https = require('https');
const { app } = require('./app');
const { resolvePort } = require('./lib/cli-options');
const { buildMetrics } = require('./lib/metrics');
const { applyPromoCode, getActivePromoCodes } = require('./lib/promo-codes');
const { serverTlsOptions } = require('./lib/tls-options');

const PORT = resolvePort(process.argv.slice(2));

if (require.main === module) {
  const { TLS_KEY_FILE, TLS_CERT_FILE } = process.env;
  if (TLS_KEY_FILE && TLS_CERT_FILE) {
    const tls = serverTlsOptions({ key: fs.readFileSync(TLS_KEY_FILE), cert: fs.readFileSync(TLS_CERT_FILE) });
    https.createServer(tls, app).listen(PORT, () => {
      // eslint-disable-next-line no-console
      console.log(`axiom-demo-dashboard listening on https://localhost:${PORT}`);
    });
  } else {
    app.listen(PORT, () => {
      // eslint-disable-next-line no-console
      console.log(`axiom-demo-dashboard listening on http://localhost:${PORT}`);
    });
  }
}

module.exports = { app, buildMetrics, applyPromoCode, getActivePromoCodes };
