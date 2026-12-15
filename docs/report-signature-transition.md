# Report-signature transition

This change is **classical cryptographic hygiene and agility**, not post-quantum
protection. RSA remains quantum-vulnerable. The custom CSV header has no established
ML-DSA profile in this application; ML-DSA-65 production and verification wait for
an agreed standard detached format, maintained implementation, and partner
interoperability checks. No runtime upgrade is required for this classical step;
CI remains on Node 20. Node 24 alone would not make this header a standard format.

## Provisioning and fail-closed behavior

A person must provision replacement RSA private material outside the repository,
with service-only filesystem access, and distribute its public key to partners.
Set `REPORT_SIGNING_KEY_FILE` to the mounted secret's absolute path. The loader has
no repository-key default and never generates a production key. Missing, unreadable,
invalid, or non-RSA material rejects signing. Do not put private material in source,
images, logs, or this document. The security owner must revoke/rotate the former
key and assess repository exposure; history has not been rewritten.

The authenticated report endpoint returns HTTP 503 without a signature or CSV
unless both the external key and `REPORT_SIGNING_ALGORITHM=rsa-sha256` are
configured. The algorithm setting is an **activation gate**, not evidence of partner
approval: set it only after a person obtains agreement from every affected partner.
There is no SHA-1 writer, including rollback paths. Unauthenticated requests remain
401. Other partner operations are unchanged.

## Readers before writers

1. Identify all partner offline readers, stored reports, pinned keys, and any old
   deployments. Distribute replacement public keys through an authenticated channel.
2. Deploy compatible readers first. `verifyReport(csv, signature, publicKey, policy)`
   accepts bare base64 RSA-SHA256 by default. Existing three-argument calls still
   work for that form. New signatures cannot choose SHA-1.
3. Legacy bare RSA-SHA1 signatures are accepted **only** with a trusted
   `policy.legacySha1Until` date string, and only before that instant. The security
   owner must choose a bounded retirement deadline based on stored-report retention
   and partner readiness. There is no default deadline or perpetual opt-in. Never
   take this policy from the report itself. A compromised former key is not made
   trustworthy by a deadline; the owner must decide how historical reports are
   validated after revocation. Five-year report retention is not an automatic
   authorization to trust SHA-1 for five more years.
4. After explicit partner agreement, a person provisions the new key and activates
   the endpoint. `x-report-signature` remains a single bare base64 string, signed
   over the exact CSV bytes, but the algorithm becomes RSA-SHA256. An old SHA-1
   reader **cannot** verify it. Do not activate merely because the header shape is
   unchanged. RSA-SHA256 is a classical stopgap, not a PQ resolution.
5. A future, separately agreed producer change can use the versioned envelope.
   The current endpoint does not emit it. Never switch partners to it implicitly.

## Versioned detached signatures

`signReport(csv, keys, { version: 1, algorithm: 'rsa-sha256', keyId })` returns a JSON
string with `version`, `algorithm`, `keyId`, and base64 `signature`. RSA-SHA512 is
also supported for this envelope; bare signatures allow only RSA-SHA256. Key IDs
are 1–128 ASCII letters, digits, dots, underscores, or hyphens. Verification requires
a separately trusted public key and matching `policy.keyId`. The default authorized
algorithm is `rsa-sha256`; explicitly authorize `rsa-sha512` using
`policy.algorithms` when required. Unknown versions and algorithms fail closed;
they do not fall back to legacy verification.

The signed bytes are UTF-8 `JSON.stringify([version, algorithm, keyId])`, a newline,
and the exact CSV bytes. This binds metadata as well as content; it is a local
agility envelope, **not** a standardized PQ format or hybrid construction. RSA
signature byte length is unchanged by the envelope; JSON, metadata, and base64 add
overhead. The live header remains unchanged in shape and does not acquire envelope
overhead in this step. Tests use synthetic 2048-bit RSA keys (256-byte signatures,
344 base64 characters); actual provisioned key size and partner limits must be
checked by the owner before activation.

## Rollback and verification

Before activation, roll back by leaving report production disabled. After activation,
unset `REPORT_SIGNING_ALGORITHM` to fail closed if a partner rejects the output.
Retain the new readers and replacement public keys. Versioned callers may roll back
to bare RSA-SHA256 while readers accept both. Do not restore the repository key,
re-enable SHA-1 production, or revert to code that loads it. Once the owner-selected
legacy deadline expires, remove the legacy reader in a separate agreed change.

Run `npm ci --ignore-scripts`, `node --test`, and `npm run lint`. Focused checks:
`node --test test/report-signing.security.test.js test/partners.test.js test/integrations-crypto.test.js`.
All fixtures are ephemeral generated keys. No test needs the former key or network
access to a partner. Tests exercise absence of configuration, wrong algorithms and
key IDs, tampering, bounded legacy reading, old/new incompatibility and rollback.
