'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const tls = require('node:tls');
const http = require('node:http');
const net = require('node:net');
const axios = require('axios');
const { generateKeyPairSync } = require('node:crypto');
const { probeUpstream } = require('../src/lib/status-probe');
const { syncMetrics } = require('../src/jobs/upstream-sync');
const { sendStatusWebhook } = require('../src/lib/webhook-signer');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { TLS_OPTIONS, serverTlsOptions } = require('../src/lib/tls-options');

function selfSignedCert(t, subjectAltName = 'DNS:localhost,IP:127.0.0.1') {
  const dir = mkdtempSync(path.join(tmpdir(), 'tls-options-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', `subjectAltName=${subjectAltName}`], { stdio: 'ignore' });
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

// Node 24's getEphemeralKeyInfo() has no name for ML-KEM groups. Read the
// plaintext ServerHello key_share instead; never infer selection from an offer.
async function listenHttps(t, options, handler = (req, res) => { req.resume(); res.end('ok'); }, connections = []) {
  const server = https.createServer(options, handler);
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const sockets = new Set();
  const relay = net.createServer(client => {
    const upstream = net.connect(server.address().port, '127.0.0.1');
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => { client.destroy(); upstream.destroy(); });
    }
    let records = Buffer.alloc(0);
    let messages = Buffer.alloc(0);
    let selected = false;
    upstream.on('data', chunk => {
      if (selected) return;
      records = Buffer.concat([records, chunk]);
      while (records.length >= 5 && records.length >= 5 + records.readUInt16BE(3)) {
        const length = records.readUInt16BE(3);
        if (records[0] === 22) messages = Buffer.concat([messages, records.subarray(5, 5 + length)]);
        records = records.subarray(5 + length);
      }
      while (messages.length >= 4 && messages.length >= 4 + messages.readUIntBE(1, 3)) {
        const type = messages[0];
        const body = messages.subarray(4, 4 + messages.readUIntBE(1, 3));
        messages = messages.subarray(4 + body.length);
        let group;
        let protocol = 'TLSv1.2';
        if (type === 2) {
          let offset = 35 + body[34] + 3; // version, random, session id, cipher, compression
          const end = offset + 2 + body.readUInt16BE(offset);
          offset += 2;
          while (offset < end) {
            const extension = body.readUInt16BE(offset);
            const size = body.readUInt16BE(offset + 2);
            if (extension === 51 && size > 2) group = body.readUInt16BE(offset + 4);
            if (extension === 43 && body.readUInt16BE(offset + 4) === 0x0304) protocol = 'TLSv1.3';
            offset += 4 + size;
          }
        } else if (type === 12 && body[0] === 3) group = body.readUInt16BE(1);
        if (group !== undefined) {
          connections.push({ group, protocol });
          selected = true;
        }
      }
    });
    client.pipe(upstream).pipe(client);
  });
  t.after(() => new Promise(resolve => { relay.close(resolve); for (const socket of sockets) socket.destroy(); }));
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  return `https://127.0.0.1:${relay.address().port}`;
}

function trustFixture(t, cert) {
  const agent = https.globalAgent;
  const saved = { ca: agent.options.ca, maxCachedSessions: agent.maxCachedSessions };
  agent.options.ca = cert;
  agent.maxCachedSessions = 0;
  t.after(() => {
    agent.destroy();
    if (saved.ca === undefined) delete agent.options.ca;
    else agent.options.ca = saved.ca;
    agent.maxCachedSessions = saved.maxCachedSessions;
  });
}

test('listener prefers standard hybrid TLS 1.3 and retains classical TLS 1.3/1.2 peers', { timeout: 15000 }, async t => {
  const material = selfSignedCert(t);
  const connections = [];
  const url = new URL(await listenHttps(t, serverTlsOptions(material), undefined, connections));
  for (const [ecdhCurve, version, expected] of [
    ['X25519:P-256:X25519MLKEM768', 'TLSv1.3', 4588],
    ['X25519', 'TLSv1.3', 29],
    ['P-256', 'TLSv1.3', 23],
    ['P-256', 'TLSv1.2', 23],
  ]) {
    const socket = tls.connect({ host: url.hostname, port: url.port, ca: material.cert,
      servername: 'localhost', ecdhCurve, minVersion: version, maxVersion: version });
    try {
      await once(socket, 'secureConnect');
      assert.equal(socket.authorized, true);
      assert.equal(socket.getProtocol(), version);
      assert.deepEqual(connections.at(-1), { group: expected, protocol: version });
    } finally { socket.destroy(); }
  }
  for (const options of [
    { ecdhCurve: 'P-384', minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' },
    { minVersion: 'TLSv1.1', maxVersion: 'TLSv1.1', ciphers: 'DEFAULT:@SECLEVEL=0' },
  ]) {
    const socket = tls.connect({ host: url.hostname, port: url.port, ca: material.cert, servername: 'localhost', ...options });
    try { await assert.rejects(once(socket, 'secureConnect')); }
    finally { socket.destroy(); }
  }
});

test('unknown and unsupported TLS groups fail closed', () => {
  assert.throws(() => tls.createSecureContext({ ...TLS_OPTIONS, ecdhCurve: 'not-a-group' }),
    { code: 'ERR_CRYPTO_OPERATION_FAILED' });
  assert.throws(() => tls.createSecureContext({ ...TLS_OPTIONS, ecdhCurve: 'X25519MLKEM768:not-a-group' }),
    { code: 'ERR_CRYPTO_OPERATION_FAILED' });
  assert.throws(() => tls.createSecureContext({ ...TLS_OPTIONS, ecdhCurve: 'X25519Kyber768Draft00' }),
    { code: 'ERR_CRYPTO_OPERATION_FAILED' });
});

test('native axios TLS defaults cover each real outbound path, redirects and HTTPS proxies', { timeout: 20000 }, async t => {
  const material = selfSignedCert(t);
  trustFixture(t, material.cert);
  const connections = [];
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const client = axios.create({ proxy: false });
  let probeUrl;
  client.interceptors.request.use(config => {
    if (config.url === 'https://example.com') config.url = probeUrl;
    return config;
  });
  const calls = [
    () => probeUpstream(client),
    () => syncMetrics({ status: 'ok' }, { url: probeUrl, client }),
    () => sendStatusWebhook(probeUrl, { status: 'ok' }, privateKey, client),
  ];
  for (const [ecdhCurve, version, expected] of [
    ['X25519MLKEM768:X25519:P-256', 'TLSv1.3', 4588],
    ['X25519', 'TLSv1.3', 29],
    ['P-256', 'TLSv1.3', 23],
    ['P-521', 'TLSv1.3', 25],
    ['P-256', 'TLSv1.2', 23],
  ]) {
    probeUrl = await listenHttps(t, { ...material, ecdhCurve, minVersion: version, maxVersion: version }, undefined, connections);
    for (const call of calls) {
      const start = connections.length;
      const response = await call();
      assert.equal(response.status, 200);
      assert.equal(response.request.socket.authorized, true);
      assert.ok(connections.length > start, 'must measure a fresh handshake');
      assert.deepEqual(connections.at(-1), { group: expected, protocol: version });
      https.globalAgent.destroy();
    }
  }

  const target = await listenHttps(t, { ...material, ecdhCurve: 'X25519MLKEM768:X25519', minVersion: 'TLSv1.3' }, undefined, connections);
  const redirect = await listenHttps(t, { ...material, ecdhCurve: 'X25519' }, (req, res) => {
    req.resume(); res.writeHead(307, { Location: target }); res.end();
  }, connections);
  probeUrl = redirect;
  const start = connections.length;
  assert.equal((await calls[1]()).status, 200);
  assert.deepEqual(connections.slice(start).map(c => c.group), [29, 4588]);
  for (const call of [calls[0], calls[2]]) {
    await assert.rejects(call(), error => error.response.status === 307);
  }
  const loop = await listenHttps(t, { ...material }, (req, res) => {
    req.resume(); res.writeHead(307, { Location: '/loop' }); res.end();
  });
  await assert.rejects(syncMetrics({}, { url: loop, client }), { code: 'ERR_FR_TOO_MANY_REDIRECTS' });

  const proxy = await listenHttps(t, { ...material, ecdhCurve: 'X25519MLKEM768:X25519' }, (req, res) => {
    const upstream = https.request(req.url, { method: req.method, headers: { 'content-type': 'application/json' } }, response => {
      res.writeHead(response.statusCode); response.pipe(res);
    });
    upstream.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(upstream);
  }, connections);
  const proxyUrl = new URL(proxy);
  const proxied = axios.create({ proxy: { protocol: 'https', host: proxyUrl.hostname, port: Number(proxyUrl.port) } });
  proxied.interceptors.request.use(config => {
    if (config.url === 'https://example.com') config.url = target;
    return config;
  });
  for (const call of [
    () => probeUpstream(proxied),
    () => syncMetrics({}, { url: target, client: proxied }),
    () => sendStatusWebhook(target, {}, privateKey, proxied),
  ]) {
    https.globalAgent.destroy();
    const start = connections.length;
    assert.equal((await call()).status, 200);
    assert.equal(connections.length - start, 2, 'measure client-to-proxy and proxy-to-origin TLS separately');
    for (const connection of connections.slice(start)) {
      assert.deepEqual(connection, { group: 4588, protocol: 'TLSv1.3' });
    }
  }

  // An HTTP redirect origin must not prevent native TLS on the next HTTPS hop.
  const plain = http.createServer((req, res) => { req.resume(); res.writeHead(307, { Location: target }); res.end(); });
  t.after(() => new Promise(resolve => { plain.close(resolve); plain.closeAllConnections(); }));
  plain.listen(0, '127.0.0.1');
  await once(plain, 'listening');
  https.globalAgent.destroy();
  const before = connections.length;
  await syncMetrics({}, { url: `http://127.0.0.1:${plain.address().port}`, client });
  assert.equal(connections.length - before, 1);
  assert.equal(connections.at(-1).group, 4588);

  const wrongHost = selfSignedCert(t, 'DNS:wrong.invalid');
  probeUrl = await listenHttps(t, wrongHost);
  https.globalAgent.destroy();
  https.globalAgent.options.ca = wrongHost.cert;
  for (const call of calls) {
    await assert.rejects(call(), error => error.code === 'ERR_TLS_CERT_ALTNAME_INVALID');
  }

  https.globalAgent.destroy();
  delete https.globalAgent.options.ca;
  probeUrl = target;
  for (const call of calls) {
    await assert.rejects(call(), error => error.code === 'DEPTH_ZERO_SELF_SIGNED_CERT');
  }
});
