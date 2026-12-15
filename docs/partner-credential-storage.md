# Partner credential storage transition (AXM-2215)

Credential storage requires an externally provisioned, nonempty
`PARTNER_STORE_PASSPHRASE`. There is no fallback. Provision a high-entropy secret
through the environment or your secret-store integration; never put it in source,
command-line arguments, logs or a migration output report.

`encryptCredential(plaintext, passphrase)` and `decryptCredential(envelope,
passphrase)` now accept a passphrase, not a previously derived key. Omitting it
uses `process.env.PARTNER_STORE_PASSPHRASE`. `storeKey(passphrase, salt)` requires
an explicit 16-byte salt. All in-repository callers are updated.

## Format and runtime

The stored value remains a string, now containing a JSON envelope with `version:
1`, `kdf: "pbkdf2-sha256"`, `iterations: 600000`, and base64 `salt`, `iv`,
`ciphertext` and `tag`. Each encryption generates a fresh 16-byte salt and
12-byte IV. Node's standard `crypto` library derives a 32-byte key and uses
AES-256-GCM with a 16-byte tag. The version, KDF, iterations, salt and IV are
authenticated as a canonical JSON header. Readers reject other versions/KDFs,
noncanonical encodings, altered fields, malformed lengths and authentication
failures without a legacy fallback. Iteration counts are fixed, not input-driven.

No dependency or runtime upgrade is required: this uses standard Node 20 APIs
(the CI runtime); verification also covers Node 24. This is symmetric-storage
hardening, not a post-quantum key-exchange or signature implementation.

## Human-operated rollout

1. Security/integration owners provision the new storage secret and arrange
   revocation/rotation of underlying partner credentials. Treat previously
   exposed material and historical ciphertext/backups as still exposed. No
   history rewriting or key rotation is performed by this PR.
2. Release the compatible reader and migration support first. Keep
   `PARTNER_STORE_WRITE_VERSION` unset. Credential POSTs return 503 and do not
   modify the store; other partner routes are unchanged. The current product
   stores credentials in an injected `Map` and has no product decryption caller.
   Identify any out-of-repository consumers before enabling writes and obtain
   agreement from their owners; an old reader cannot consume v1 envelopes.
3. If old data exists, an operator calls
   `migrateLegacyCredentials(envelopes, {legacyPassphrase, passphrase, maxRecords})`
   from `src/lib/partner-credential-migration.js` in an offline, trusted tool.
   Supply both secrets through secure provisioning, never committed literals.
   Each call requires an explicit bound of 1–100 records and accepts at most
   32768 characters per input. It returns strings without mutating inputs,
   reading files, logging plaintext or persisting anything. The caller must
   retain record IDs, validate the entire returned batch and atomically persist
   it using its storage transaction or compare-and-swap facility. Errors return
   no batch; validated v1 entries pass through unchanged for safe reruns.
4. Legacy decryption exists **only** in that explicitly invoked migration module.
   It is never imported by the HTTP routes or used by the normal reader. The old
   format is unauthenticated: padding success cannot prove authenticity or even
   reliably detect a wrong old passphrase. Independently verify provenance and
   correctness before committing results; prefer replacing partner credentials.
5. Once every reader is confirmed compatible and old records are handled, a
   person enables `PARTNER_STORE_WRITE_VERSION=v1` on each writer. This single
   PR packages reader and writer code behind a fail-closed gate instead of
   requiring separate PRs. No deployment or configuration switch is performed
   here. No setting enables legacy encryption.

Rollback: unset the writer gate first to pause writes. Keep a v1-capable reader
and the new secret while any v1 data exists. Do not roll back to the original
reader after cutover, re-encrypt to the old format, or discard the new secret.
The deployment owner controls recovery from retained, protected snapshots.

PBKDF2 adds 600000 SHA-256 iterations per encryption/decryption; the current
synchronous interface is retained. No timing thresholds are used in tests.
Provisioning, migration, rollout, rollback and any external coordination remain
human-owned; this document is a runbook, not authorization to execute them.

## Verification

`test/partner-credentials.security.test.js` covers missing secrets, independent
KDF/GCM checks, random salt/IVs, field tampering, unsupported parameters,
old-reader rejection and bounded migration using synthetic ciphertext only.
`test/partner-credential-route.test.js` covers the writer gate, injected-secret
configuration and unchanged validation. `test/partners.test.js` retains partner
coverage using a synthetic report key substituted at the default loader boundary;
it never reads the committed signing key.

Fundamentals used
- Trust boundaries (system design): external provisioning controls access to
  storage. Tradeoff: missing configuration fails closed. Learn: an absent secret
  must stop the operation rather than choose a default.
- Dependency ordering (system design): readers precede gated writers. Tradeoff:
  credential writes pause during transition. Learn: consumers must understand a
  format before producers emit it.
- Rejected: a transitional legacy writer — it would create more data to migrate.
