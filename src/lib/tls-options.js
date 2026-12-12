'use strict';

// TLS settings shared by the HTTPS listener and outbound calls to upstreams.
const TLS_OPTIONS = Object.freeze({
  minVersion: 'TLSv1.2',
  ecdhCurve: 'P-256:X25519',
});

function serverTlsOptions({ key, cert }) {
  return { ...TLS_OPTIONS, key, cert };
}

module.exports = { TLS_OPTIONS, serverTlsOptions };
