'use strict';

// HTTPS listener only; outbound axios clients use the Node runtime defaults.
// TLS 1.2 and classical fallback remain transition exposure, not PQ protection.
const TLS_OPTIONS = Object.freeze({
  minVersion: 'TLSv1.2',
  // Separate preference tiers force a hybrid retry even for a classical first key share.
  ecdhCurve: 'X25519MLKEM768/X25519:P-256',
});

function serverTlsOptions({ key, cert }) {
  return { ...TLS_OPTIONS, key, cert };
}

module.exports = { TLS_OPTIONS, serverTlsOptions };
