'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const { registerPartners } = require('../src/routes/partners');
const { decryptCredential } = require('../src/lib/partner-keys');

test('credential route gates writers, requires injected secret and stores only v1', async t => {
  const env = {};
  const store = new Map();
  const app = express();
  registerPartners(app, { env, store });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/api/partners/acme/credentials`;
  const post = (secret = 'synthetic credential') => fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret })
  });
  assert.equal((await post('')).status, 400);
  assert.equal((await post()).status, 503);
  env.PARTNER_STORE_PASSPHRASE = 'synthetic route passphrase';
  for (const version of [undefined, 'v0', 'v2', '']) {
    env.PARTNER_STORE_WRITE_VERSION = version;
    assert.equal((await post()).status, 503);
    assert.equal(store.size, 0);
  }
  env.PARTNER_STORE_WRITE_VERSION = 'v1';
  for (const secret of [undefined, '', ' ', 12]) {
    env.PARTNER_STORE_PASSPHRASE = secret;
    assert.equal((await post()).status, 503);
    assert.equal(store.size, 0);
  }
  env.PARTNER_STORE_PASSPHRASE = 'synthetic route passphrase';
  assert.equal((await post()).status, 204);
  const sealed = store.get('cred:acme');
  assert.equal(JSON.parse(sealed).version, 1);
  assert.equal(decryptCredential(sealed, env.PARTNER_STORE_PASSPHRASE), 'synthetic credential');
  assert.throws(() => decryptCredential(sealed, 'different synthetic passphrase'));
  assert.equal((await post()).status, 204);
  assert.notEqual(store.get('cred:acme'), sealed);
  delete env.PARTNER_STORE_PASSPHRASE;
  assert.equal((await post()).status, 503);
});

test('default route configuration uses the externally provisioned environment', async t => {
  process.env.PARTNER_STORE_PASSPHRASE = 'synthetic default route passphrase';
  process.env.PARTNER_STORE_WRITE_VERSION = 'v1';
  t.after(() => {
    delete process.env.PARTNER_STORE_PASSPHRASE;
    delete process.env.PARTNER_STORE_WRITE_VERSION;
  });
  const app = express();
  const store = new Map();
  registerPartners(app, { store });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/partners/acme/credentials`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret: 'synthetic' })
  });
  assert.equal(response.status, 204);
  assert.equal(decryptCredential(store.get('cred:acme')), 'synthetic');
});
