'use strict';

// Listener only. TLS 1.2 and classical-only peers retain a quantum-vulnerable fallback.
const TLS_OPTIONS = Object.freeze({
  minVersion: 'TLSv1.2',
  // Separate preference tiers force a hybrid retry even with a classical key share.
  ecdhCurve: 'X25519MLKEM768/X25519:P-256',
});

function serverTlsOptions({ key, cert }) {
  return { ...TLS_OPTIONS, key, cert };
}

module.exports = { TLS_OPTIONS, serverTlsOptions };
