'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pbkdf2Sync, randomBytes, createCipheriv, createDecipheriv } = require('node:crypto');
const { storeKey, encryptCredential, decryptCredential } = require('../src/lib/partner-keys');
const { migrateLegacyCredentials } = require('../src/lib/partner-credential-migration');

test('K-05: missing or empty storage passphrase fails closed', () => {
  delete process.env.PARTNER_STORE_PASSPHRASE;
  assert.throws(() => storeKey(), /PARTNER_STORE_PASSPHRASE/);
  assert.throws(() => encryptCredential('synthetic'), /PARTNER_STORE_PASSPHRASE/);
  assert.throws(() => decryptCredential('synthetic'), /PARTNER_STORE_PASSPHRASE/);
  assert.throws(() => storeKey('', randomBytes(16)), /PARTNER_STORE_PASSPHRASE/);
});

test('K-06: derivation uses SHA256, 600000 iterations, 32 bytes and caller salt', () => {
  const salt = randomBytes(16);
  const key = storeKey('synthetic-passphrase', salt);
  assert.equal(key.length, 32);
  assert.deepEqual(key, pbkdf2Sync('synthetic-passphrase', salt, 600000, 32, 'sha256'));
  assert.notDeepEqual(key, storeKey('synthetic-passphrase', randomBytes(16)));
  assert.throws(() => storeKey('synthetic-passphrase'), /salt/);
  assert.throws(() => storeKey('synthetic-passphrase', Buffer.alloc(1)), /salt/);
});

test('K-07: equal plaintexts have distinct authenticated v1 envelopes', () => {
  process.env.PARTNER_STORE_PASSPHRASE = 'synthetic-passphrase';
  try {
    const first = encryptCredential('synthetic upstream credential');
    const second = encryptCredential('synthetic upstream credential');
    assert.notEqual(first, second);
    const a = JSON.parse(first);
    const b = JSON.parse(second);
    assert.equal(a.version, 1);
    assert.equal(a.kdf, 'pbkdf2-sha256');
    assert.equal(a.iterations, 600000);
    assert.notEqual(a.salt, b.salt);
    assert.notEqual(a.iv, b.iv);
    assert.equal(Buffer.from(a.salt, 'base64').length, 16);
    assert.equal(Buffer.from(a.iv, 'base64').length, 12);
    assert.equal(Buffer.from(a.tag, 'base64').length, 16);
    assert.equal(decryptCredential(first), 'synthetic upstream credential');
    const { version, kdf, iterations, salt, iv } = a;
    const key = pbkdf2Sync('synthetic-passphrase', Buffer.from(salt, 'base64'), iterations, 32, 'sha256');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    decipher.setAAD(Buffer.from(JSON.stringify({ version, kdf, iterations, salt, iv })));
    decipher.setAuthTag(Buffer.from(a.tag, 'base64'));
    assert.equal(Buffer.concat([decipher.update(Buffer.from(a.ciphertext, 'base64')), decipher.final()]).toString(), 'synthetic upstream credential');
  } finally {
    delete process.env.PARTNER_STORE_PASSPHRASE;
  }
});

test('v1 rejects tampering with every authenticated field and wrong secrets', () => {
  const sealed = encryptCredential('synthetic', 'synthetic-passphrase');
  const box = JSON.parse(sealed);
  for (const field of ['ciphertext', 'tag', 'salt', 'iv']) {
    const bytes = Buffer.from(box[field], 'base64');
    bytes[0] ^= 1;
    assert.throws(() => decryptCredential(JSON.stringify({ ...box, [field]: bytes.toString('base64') }), 'synthetic-passphrase'), /authentication failed/);
  }
  for (const [field, value] of [['version', 0], ['version', 2], ['version', '1'],
    ['kdf', 'pbkdf2-md5'], ['iterations', 1000], ['iterations', 600001],
    ['iterations', 1e12], ['tag', ''], ['iv', 'AA=='], ['salt', 'AA=='], ['ciphertext', '%%%']]) {
    assert.throws(() => decryptCredential(JSON.stringify({ ...box, [field]: value }), 'synthetic-passphrase'), /authentication failed/);
  }
  assert.throws(() => decryptCredential(sealed, 'wrong-synthetic-passphrase'), /authentication failed/);
  for (const invalid of ['not-json', 'null', '[]', '{}', JSON.stringify({ ...box, tag: undefined })]) {
    assert.throws(() => decryptCredential(invalid, 'synthetic-passphrase'), /authentication failed/);
  }
  assert.throws(() => encryptCredential('synthetic', ''), /PARTNER_STORE_PASSPHRASE/);
  assert.throws(() => encryptCredential('synthetic', Buffer.alloc(32)), /PARTNER_STORE_PASSPHRASE/);
  assert.equal(decryptCredential(encryptCredential('', 'synthetic-passphrase'), 'synthetic-passphrase'), '');
});

test('explicit bounded migration converts only synthetic legacy ciphertext to v1', () => {
  const legacyPassphrase = 'synthetic-old-passphrase';
  const passphrase = 'synthetic-new-passphrase';
  const key = pbkdf2Sync(legacyPassphrase, 'ops-dashboard', 1000, 16, 'md5');
  const cipher = createCipheriv('aes-128-ecb', key, null);
  const old = Buffer.concat([cipher.update('synthetic credential'), cipher.final()]).toString('base64');
  assert.throws(() => decryptCredential(old, legacyPassphrase), /authentication failed/);
  const options = { legacyPassphrase, passphrase, maxRecords: 2 };
  const [migrated] = migrateLegacyCredentials([old], options);
  assert.equal(JSON.parse(migrated).version, 1);
  assert.equal(decryptCredential(migrated, passphrase), 'synthetic credential');
  assert.notEqual(migrateLegacyCredentials([old], options)[0], migrated);
  assert.deepEqual(migrateLegacyCredentials([old, migrated], options).slice(1), [migrated]);
  const oldReader = createDecipheriv('aes-128-ecb', key, null);
  assert.throws(() => {
    oldReader.update(Buffer.from(migrated, 'base64'));
    oldReader.final();
  });
  assert.throws(() => migrateLegacyCredentials([old], { ...options, maxRecords: undefined }), /bound/);
  for (const maxRecords of [0, 101, 1.5]) {
    assert.throws(() => migrateLegacyCredentials([old], { ...options, maxRecords }), /bound/);
  }
  assert.throws(() => migrateLegacyCredentials([old, old], { ...options, maxRecords: 1 }), /bound/);
  assert.throws(() => migrateLegacyCredentials([old], { ...options, legacyPassphrase: '' }), /legacy passphrase/);
  assert.throws(() => migrateLegacyCredentials([], { ...options, passphrase: undefined }), /PARTNER_STORE_PASSPHRASE/);
  for (const invalid of ['bad', 'A'.repeat(32769), null, JSON.stringify({ version: 2 })]) {
    assert.throws(() => migrateLegacyCredentials([invalid], options));
  }
  assert.deepEqual(migrateLegacyCredentials([], options), []);
});
