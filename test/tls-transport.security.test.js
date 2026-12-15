'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { once } = require('node:events');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { partnerAgent } = require('../src/lib/partner-client');
const { serverTlsOptions } = require('../src/lib/tls-options');
const { tlsMaterial } = require('./fixtures/tls-material');

const run = promisify(execFile);

function negotiatedGroup(result, trace) {
  // Node 24 returns {} for hybrid getEphemeralKeyInfo(); inspect ServerHello, not ClientHello.
  if (result.protocol === 'TLSv1.3' && !result.group) {
    result.group = trace.match(/ServerHello,[\s\S]*?NamedGroup: (X25519MLKEM768) \(4588\)/)?.[1];
  }
  return result;
}

async function listen(t, options, handler = (req, res) => { req.resume(); res.end('ok'); }) {
  const server = https.createServer(options, handler);
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `https://127.0.0.1:${server.address().port}`;
}

async function callback(url, caFile, operation = 'callback') {
  const env = { ...process.env };
  delete env.PARTNER_CA_FILE;
  delete env.NODE_EXTRA_CA_CERTS;
  delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  if (caFile) env[operation === 'callback' ? 'PARTNER_CA_FILE' : 'NODE_EXTRA_CA_CERTS'] = caFile;
  const { stdout, stderr } = await run(process.execPath, ['--trace-tls', '-e', `
    const { notifyPartner, partnerAgent } = require('./src/lib/partner-client');
    const axios = require('axios');
    const client = axios.create({ proxy: false });
    client.interceptors.request.use(c => { c.url = process.argv[1]; return c; });
    const operation = process.argv[2];
    let request;
    if (operation === 'probe') request = require('./src/lib/status-probe').probeUpstream(client);
    else if (operation === 'sync') request = require('./src/jobs/upstream-sync').syncMetrics({}, { url: process.argv[1], client });
    else if (operation === 'webhook') {
      const key = require('crypto').generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
      request = require('./src/lib/webhook-signer').sendStatusWebhook(process.argv[1], {}, key, client);
    } else request = notifyPartner(process.argv[1], { type: 'ping' }, client);
    request
      .then(r => console.log(JSON.stringify({ status: r.status, protocol: r.request.socket.getProtocol(),
        group: r.request.socket.getEphemeralKeyInfo().name })))
      .catch(e => console.log(JSON.stringify({ code: e.code, message: e.message, status: e.response && e.response.status })))
      .finally(() => partnerAgent.destroy());
  `, url, operation], { env, timeout: 10000 });
  return negotiatedGroup(JSON.parse(stdout), stderr);
}

async function connect(url, ca, options = {}) {
  const { stdout, stderr } = await run(process.execPath, ['--trace-tls', '-e', `
    const tls = require('node:tls');
    const socket = tls.connect(JSON.parse(process.argv[1]));
    socket.once('error', e => console.log(JSON.stringify({ code: e.code, message: e.message })));
    socket.once('secureConnect', () => {
      const result = { protocol: socket.getProtocol(), group: socket.getEphemeralKeyInfo().name };
      socket.end();
      console.log(JSON.stringify(result));
    });
  `, JSON.stringify({ host: '127.0.0.1', port: Number(new URL(url).port),
    ca: ca.toString(), servername: 'localhost', ...options })], { timeout: 10000 });
  const result = JSON.parse(stdout);
  if (result.code) throw Object.assign(new Error(result.message), { code: result.code });
  return negotiatedGroup(result, stderr);
}

test('callback rejects an untrusted self-signed endpoint', async t => {
  const material = tlsMaterial(t);
  const url = await listen(t, material);
  const result = await callback(url);
  assert.equal(result.code, 'DEPTH_ZERO_SELF_SIGNED_CERT');
});

test('callback accepts only its explicit test CA and still checks hostnames', async t => {
  const material = tlsMaterial(t);
  const other = tlsMaterial(t);
  const url = await listen(t, material);
  assert.equal((await callback(url, material.certFile)).status, 200);
  assert.equal((await callback(url, other.certFile)).code, 'DEPTH_ZERO_SELF_SIGNED_CERT');
  // Bind locally but ask native HTTPS to verify a name not present in the SAN.
  const { stdout } = await run(process.execPath, ['-e', `
    const { notifyPartner, partnerAgent } = require('./src/lib/partner-client');
    const axios = require('axios');
    const client = axios.create({ proxy: false });
    partnerAgent.options.servername = 'wrong.example';
    notifyPartner(process.argv[1], {}, client)
      .then(() => console.log('accepted')).catch(e => console.log(e.code))
      .finally(() => partnerAgent.destroy());
  `, url], { env: { ...process.env, PARTNER_CA_FILE: material.certFile }, timeout: 10000 });
  assert.equal(stdout.trim(), 'ERR_TLS_CERT_ALTNAME_INVALID');
});

test('callback agent explicitly rejects protocols below TLS 1.2', () => {
  assert.equal(partnerAgent.options.minVersion, 'TLSv1.2');
  assert.equal(partnerAgent.options.rejectUnauthorized, true);
});

for (const version of ['TLSv1', 'TLSv1.1']) {
  test(`listener and callback reject ${version}`, async t => {
    const material = tlsMaterial(t);
    const listener = await listen(t, serverTlsOptions(material));
    await assert.rejects(connect(listener, material.cert, {
      minVersion: version, maxVersion: version, ciphers: 'DEFAULT:@SECLEVEL=0',
    }), error => /PROTOCOL_VERSION|UNSUPPORTED_PROTOCOL/.test(error.code));
    const legacy = await listen(t, { ...material, minVersion: version, maxVersion: version,
      ciphers: 'DEFAULT:@SECLEVEL=0' });
    const result = await callback(legacy, material.certFile);
    assert.equal(result.code, 'EPROTO');
    assert.match(result.message, /protocol version|unsupported protocol/i);
  });
}

test('hybrid-capable listener prefers X25519MLKEM768 over classical groups', async t => {
  const material = tlsMaterial(t);
  const url = await listen(t, serverTlsOptions(material));
  const result = await connect(url, material.cert, {
    minVersion: 'TLSv1.3', ecdhCurve: 'X25519:P-256:X25519MLKEM768',
  });
  assert.equal(result.protocol, 'TLSv1.3');
  assert.equal(result.group, 'X25519MLKEM768');
});

for (const version of ['TLSv1.2', 'TLSv1.3']) {
  for (const group of ['X25519', 'P-256']) {
    test(`listener retains documented classical fallback: ${version} ${group}`, async t => {
      const material = tlsMaterial(t);
      const url = await listen(t, serverTlsOptions(material));
      const result = await connect(url, material.cert, { minVersion: version, maxVersion: version, ecdhCurve: group });
      assert.equal(result.protocol, version);
      assert.equal(result.group, group === 'P-256' ? 'prime256v1' : group);
    });
  }
}

test('callback retains classical TLS 1.2/1.3 compatibility and never follows redirects', async t => {
  const material = tlsMaterial(t);
  for (const version of ['TLSv1.2', 'TLSv1.3']) {
    const url = await listen(t, { ...material, minVersion: version, maxVersion: version, ecdhCurve: 'X25519' });
    const result = await callback(url, material.certFile);
    assert.equal(result.status, 200);
    assert.equal(result.protocol, version);
    assert.equal(result.group, 'X25519');
  }
  let received = 0;
  const target = await listen(t, material, (req, res) => { received++; req.resume(); res.end('target'); });
  const redirect = await listen(t, material, (req, res) => {
    req.resume(); res.writeHead(307, { Location: target }); res.end();
  });
  assert.equal((await callback(redirect, material.certFile)).status, 307);
  assert.equal(received, 0);
  partnerAgent.destroy();
});

for (const operation of ['callback', 'probe', 'sync', 'webhook']) {
  test(`${operation}: actual outbound transport verifies trust and uses native hybrid defaults`, async t => {
    const material = tlsMaterial(t);
    const url = await listen(t, { ...material, minVersion: 'TLSv1.3', ecdhCurve: 'X25519MLKEM768' });
    assert.equal((await callback(url, undefined, operation)).code, 'DEPTH_ZERO_SELF_SIGNED_CERT');
    const result = await callback(url, material.certFile, operation);
    assert.equal(result.status, 200);
    assert.equal(result.protocol, 'TLSv1.3');
    assert.equal(result.group, 'X25519MLKEM768');
    for (const version of ['TLSv1', 'TLSv1.1']) {
      const legacy = await listen(t, { ...material, minVersion: version, maxVersion: version,
        ciphers: 'DEFAULT:@SECLEVEL=0' });
      const rejected = await callback(legacy, material.certFile, operation);
      assert.equal(rejected.code, 'EPROTO');
      assert.match(rejected.message, /protocol version|unsupported protocol/i);
    }
  });
}

test('report signing requires explicit provisioning, never a repository key', async () => {
  const env = { ...process.env };
  delete env.REPORT_SIGNING_KEY_FILE;
  const { stdout } = await run(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const { loadReportKey } = require('./src/lib/report-signing');
    assert.throws(() => loadReportKey(), /REPORT_SIGNING_KEY_FILE is required/);
    assert.throws(() => loadReportKey('/nonexistent/synthetic-key'), { code: 'ENOENT' });
    console.log('fail closed');
  `], { env });
  assert.equal(stdout.trim(), 'fail closed');
});
