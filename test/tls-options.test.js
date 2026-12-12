'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { TLS_OPTIONS, serverTlsOptions } = require('../src/lib/tls-options');

function selfSignedCert(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tls-options-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

test('TLS options never allow protocols older than TLS 1.2', () => {
  assert.ok(['TLSv1.2', 'TLSv1.3'].includes(TLS_OPTIONS.minVersion));
});

test('a client using the shared options completes a handshake with the HTTPS listener', async t => {
  const material = selfSignedCert(t);
  const server = https.createServer(serverTlsOptions(material), (req, res) => res.end('ok'));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const body = await new Promise((resolve, reject) => {
    const req = https.get({
      host: '127.0.0.1', port: server.address().port, ca: material.cert, servername: 'localhost',
      ...TLS_OPTIONS, agent: false,
    }, res => { let data = ''; res.on('data', c => { data += c; }); res.on('end', () => resolve(data)); });
    req.on('error', reject);
  });
  assert.equal(body, 'ok');
});
