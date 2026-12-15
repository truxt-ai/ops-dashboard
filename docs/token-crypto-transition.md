# Token key policy and reader-first transition (AXM-2218)

This change validates RSA keys and adds **verification only** for standard
ML-DSA-65 JWS/JWT (RFC 9964). It does not make RSA post-quantum safe or switch
any issuer. Runtime support is Node >=24.15.0 <25 with OpenSSL >=3.5. CI uses
24.15.0; the runtime regression checks OpenSSL and performs a native ML-DSA-65
operation. Node 20 is no longer supported by this candidate.

## Trusted configuration

- `API_TOKEN_PRIVATE_KEY`: externally provisioned RSA private PEM, at least
  2048 bits. An explicitly supplied empty, invalid, weak or non-RSA key fails
  startup with a fixed error, without including key material. If absent, the
  existing ephemeral RSA-2048 generation behavior remains unchanged.
- `API_TOKEN_KEY_ID`, `API_TOKEN_ISSUER`: optional ID and issuer for the current
  RSA issuer. Without these settings, its JWT header and payload are unchanged.
  IDs use 1–128 ASCII letters, digits, dots, underscores or hyphens.
- `API_TOKEN_VERIFICATION_KEYS`: JSON array of additional **reader** records.
- `LEGACY_GATEWAY_PUBLIC_KEY`: existing RSA public PEM, at least 2048 bits;
  authorized for unkeyed RS256 tokens only. It never authorizes HMAC. An
  invalid supplied key fails startup even when a valid keyed set also exists.
- `LEGACY_GATEWAY_VERIFICATION_KEYS`: JSON array of keyed gateway reader records.

Each additional record has `kid`, `alg`, `issuer` and `publicKey`. `kid` must
be unique within its trust set, and `issuer` must be nonempty. `alg` is exactly
`RS256` or `ML-DSA-65`; the public key type must match. RSA requires >=2048 bits;
ML-DSA requires the 65 parameter set, not 44 or 87. Configuration is provisioned
by an operator, never loaded from JWT `jku`, `jwk`, `x5u` or issuer claims.
Private keys are not accepted in verification records.

Example record shape (replace the public PEM through trusted provisioning):

```json
{
  "kid": "gateway-pq-2026",
  "alg": "ML-DSA-65",
  "issuer": "https://gateway.example",
  "publicKey": "<externally provisioned SPKI public PEM>"
}
```

SPKI PEM is the local key provisioning format, not a new JWT wire format.
No JWKS endpoint or AKP JWK import/export is introduced. RFC 9964 compact JWS
uses `alg: ML-DSA-65`, base64url signature bytes, pure ML-DSA and empty context;
Node's native `crypto.verify(null, ...)` implements that operation. Headers
select a configured ID; they cannot choose an algorithm for a different key or
issuer. Unknown IDs, duplicate configuration IDs, unsupported algorithms,
unsupported critical headers, altered payloads/signatures and expired tokens
are rejected. No HS/RS confusion fallback exists. The unkeyed legacy RSA path
keeps its existing single-gateway trust contract; use keyed issuer-bound records
for migration, and coordinate eventual retirement of unkeyed tokens separately.

## v1 exchange retirement

The 1024-bit modp2 exchange is refused, not silently changed to another group.
Both library entry points reject; `/partner/v1/exchange` still authenticates
gateway tokens, then returns **410 Gone** with an upgrade-required message and
does not derive or store an upload key. Invalid authentication returns 401.
There is no replacement group or raw DH/ML-KEM hybrid in this change. Partner
uploads relying on this route will stop: coordinate the explicit retirement
before rollout. A future replacement needs a separately versioned, agreed
standard protocol. The quantum exchange and custom-format migration work remains
open; a larger classical group would be a stopgap, not a quantum fix.

## Deployment order and rollback (human-owned)

1. Security owner provisions and validates public reader keys and issuer/ID
   bindings through existing secret/configuration delivery. Do not print keys.
2. Engineering owner inventories API token consumers and legacy gateway owners;
   their deployed readers and trust stores are not available in this repository.
   Coordinate v1 retirement explicitly; do not deploy without per-instance approval.
3. Update every reader to Node 24.15+ / OpenSSL 3.5+ and dual verification while
   keeping issuers on RSA. Synthetic tests cover old writer/new reader and a
   frozen RS256-only reader from PR #140 accepting current output and refusing
   ML-DSA tokens. That reader is historical compatibility code, not production use.
4. Only after external-reader agreement may a separate change switch producers.
   ML-DSA-65 signatures are 3309 bytes (4412 base64url characters), versus 256
   bytes for RSA-2048. Our synthetic token is tested locally; real proxy/header,
   storage and partner key-format limits still need validation before switching.
5. Keep old verification keys until the longest accepted token has expired
   (locally issued API tokens: 15 minutes; gateway lifetime: owner must establish).
   Do not retire classical verification in this reader-only change.

Rollback before any producer switch: remove only the new additional reader
records; current RSA issuance still works. After a future producer switch,
revert producers to RSA first, retain dual readers until new tokens expire,
then roll back readers. Do not re-enable modp2 or the HS256 confusion branch.
Do not roll back to an unpatched verifier to restore availability.

The committed report-key removal and report-signature migration belong to the
separate report change. This PR does not open, copy or load that key; partner
tests intercept its loader with freshly generated synthetic RSA material.
The security owner must rotate/revoke the previously committed report material;
removing it from a tree does not revoke it. No history rewrite is authorized.

## Reproduce

```sh
npm ci --ignore-scripts
node --test test/token-policy.test.js test/partners.test.js test/integrations-crypto.test.js
node --test
npm run lint
```

The public test fixture contains only a synthetic ML-DSA public key and JWT,
never its private key. Negative tests reject weak/wrong-type keys, algorithm
substitution and tampering. The frozen classical reader is from PR #140 head
`9544336f466483b300da423a60dd299f1c554df0`; this run does not claim its authorship
or independent QA. Independent QA and external interoperability remain human/
native follow-up work.

## Fundamentals used

- Trust boundaries (system design): trusted records bind ID, issuer, algorithm
  and key because token headers are attacker-controlled. Tradeoff: stricter
  provisioning validation. Learn: a message may select a trusted policy but
  cannot define that policy.
- Dependency ordering (system design): readers change before producers because
  older consumers cannot verify new signatures. Tradeoff: classical exposure
  remains during rollout. Learn: make consumers ready before changing outputs.
- Rejected: custom DH/PQ composition and silent group upgrades; neither is a
  standard, partner-coordinated wire transition.
