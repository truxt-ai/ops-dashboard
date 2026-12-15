'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sign, verify, generateKeyPairSync } = require('node:crypto');
const { loadReportKey, signReport, verifyReport } = require('../src/lib/report-signing');
const keys = require('./fixtures/report-keys');
const csv = 'metric,value\nerrors,3';

test('no report private-key file remains tracked or on disk', () => {
  const tracked = execFileSync('git', ['ls-files', '--', 'config/keys'], { encoding: 'utf8' });
  assert.equal(tracked, '');
  assert.equal(fs.existsSync(path.join(__dirname, '../config/keys/report-signing.pem')), false);
});

test('absent signing configuration rejects instead of falling back', () => {
  const previous = process.env.REPORT_SIGNING_KEY_FILE;
  delete process.env.REPORT_SIGNING_KEY_FILE;
  try {
    assert.throws(() => loadReportKey(), /REPORT_SIGNING_KEY_FILE/);
    assert.throws(() => signReport(csv), /REPORT_SIGNING_KEY_FILE/);
  } finally {
    if (previous === undefined) delete process.env.REPORT_SIGNING_KEY_FILE;
    else process.env.REPORT_SIGNING_KEY_FILE = previous;
  }
});

test('external loading accepts only explicitly provisioned valid RSA material', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-test-'));
  const file = path.join(dir, 'synthetic.pem');
  const previous = process.env.REPORT_SIGNING_KEY_FILE;
  try {
    fs.writeFileSync(file, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    process.env.REPORT_SIGNING_KEY_FILE = file;
    assert.equal(loadReportKey().privateKey.asymmetricKeyType, 'rsa');
    assert.ok(verifyReport(csv, signReport(csv), keys.publicKey));
    assert.ok(verifyReport(csv, signReport(csv, { privateKey: fs.readFileSync(file) }), keys.publicKey.export({ type: 'spki', format: 'pem' })));
    assert.equal(loadReportKey(file).publicKey.export({ type: 'spki', format: 'pem' }), keys.publicKey.export({ type: 'spki', format: 'pem' }));
    assert.throws(() => loadReportKey(path.join(dir, 'absent.pem')));
    fs.writeFileSync(file, 'invalid synthetic key');
    assert.throws(() => loadReportKey(file));
    fs.writeFileSync(file, generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
    assert.throws(() => loadReportKey(file), /RSA/);
  } finally {
    if (previous === undefined) delete process.env.REPORT_SIGNING_KEY_FILE;
    else process.env.REPORT_SIGNING_KEY_FILE = previous;
    fs.rmSync(dir, { recursive: true });
  }
});

test('new bare signatures use SHA256, never SHA1', () => {
  const signature = signReport(csv, keys);
  assert.equal(verify('RSA-SHA256', Buffer.from(csv), keys.publicKey, Buffer.from(signature, 'base64')), true);
  assert.equal(verify('RSA-SHA1', Buffer.from(csv), keys.publicKey, Buffer.from(signature, 'base64')), false);
  for (const algorithm of ['rsa-sha1', 'RSA-SHA1', 'sha1', 'none', 'ml-dsa-65']) {
    assert.throws(() => signReport(csv, keys, { algorithm }), /algorithm/);
  }
});

test('versioned signatures bind authorized algorithm, key id and version', () => {
  for (const algorithm of ['rsa-sha256', 'rsa-sha512']) {
    const options = { version: 1, algorithm, keyId: 'synthetic-2026' };
    const policy = { keyId: options.keyId, algorithms: [algorithm] };
    const signature = signReport(csv, keys, options);
    assert.doesNotThrow(() => JSON.parse(signature), 'versioned signing must emit a JSON envelope, not legacy base64');
    const envelope = JSON.parse(signature);
    assert.deepEqual(Object.keys(envelope).sort(), ['algorithm', 'keyId', 'signature', 'version']);
    assert.equal(verifyReport(csv, signature, keys.publicKey, policy), true);
    assert.equal(verifyReport(csv + 'tampered', signature, keys.publicKey, policy), false);
    assert.equal(verifyReport(csv, signature, keys.publicKey, { ...policy, keyId: 'other' }), false);
    assert.equal(verifyReport(csv, signature, keys.publicKey, { ...policy, algorithms: ['none'] }), false);
    assert.equal(verifyReport(csv, JSON.stringify({ ...envelope, keyId: 'renamed' }), keys.publicKey, { ...policy, keyId: 'renamed' }), false, 'key id is signed, not just compared');
    assert.equal(verifyReport(csv, JSON.stringify({ ...envelope, algorithm: algorithm === 'rsa-sha256' ? 'rsa-sha512' : 'rsa-sha256' }), keys.publicKey, { ...policy, algorithms: ['rsa-sha256', 'rsa-sha512'] }), false, 'algorithm is signed, not just allowlisted');
    assert.equal(verifyReport(csv, signature, generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey, policy), false);
    for (const changes of [{ algorithm: 'rsa-sha1' }, { algorithm: algorithm === 'rsa-sha256' ? 'rsa-sha512' : 'rsa-sha256' }, { version: 2 }, { keyId: 'other' }, { signature: 'AA==' }]) {
      assert.equal(verifyReport(csv, JSON.stringify({ ...envelope, ...changes }), keys.publicKey, policy), false);
    }
  }
});

test('reader-first transition and rollback have an explicit SHA1 deadline', () => {
  const oldSignature = sign('RSA-SHA1', Buffer.from(csv), keys.privateKey).toString('base64');
  const grace = { legacySha1Until: '2030-01-01T00:00:00Z' };
  assert.equal(verifyReport(csv, oldSignature, keys.publicKey), false);
  assert.equal(verifyReport(csv, oldSignature, keys.publicKey, grace), true);
  assert.equal(verifyReport(csv + 'tampered', oldSignature, keys.publicKey, grace), false);
  for (const legacySha1Until of ['2000-01-01T00:00:00Z', 'invalid', Infinity]) {
    assert.equal(verifyReport(csv, oldSignature, keys.publicKey, { legacySha1Until }), false);
  }
  const bare = signReport(csv, keys);
  assert.equal(verifyReport(csv, bare, keys.publicKey), true);
  assert.equal(verifyReport(csv, bare, keys.publicKey, { algorithms: ['rsa-sha512'] }), false, 'bare signatures cannot bypass authorization');
  assert.equal(verifyReport(csv, bare, keys.publicKey, { algorithms: 'rsa-sha256' }), false);
  assert.equal(verify('RSA-SHA1', Buffer.from(csv), keys.publicKey, Buffer.from(bare, 'base64')), false, 'old readers cannot accept new writers');
  const v1 = signReport(csv, keys, { version: 1, keyId: 'next' });
  assert.equal(verifyReport(csv, v1, keys.publicKey, { keyId: 'next' }), true);
  assert.equal(verifyReport(csv, v1, keys.publicKey), false, 'no untrusted key-id discovery');
  assert.equal(verify('RSA-SHA1', Buffer.from(csv), keys.publicKey, Buffer.from(v1, 'base64')), false);
  assert.equal(verifyReport(csv, bare, keys.publicKey, grace), true, 'rollback to bare SHA256 still works');
  for (const signature of ['', 'not base64', '{}', '{', null, 'AAAA=garbage']) {
    assert.equal(verifyReport(csv, signature, keys.publicKey, grace), false);
  }
});
