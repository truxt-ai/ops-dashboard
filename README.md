# axiom-demo-dashboard

A small Express + EJS service-health dashboard. It exists to demonstrate the
**Truxt Axiom** vulnerability-remediation autopilot end to end.

The dependencies are intentionally pinned to old, vulnerable versions so that
`npm audit` reliably reports known critical and high advisories. The Axiom
autopilot picks up those findings, proposes fixes, and opens a pull request.

## Run it

```bash
npm install
npm start          # http://localhost:3000
```

Requires Node 24.15.0 or newer in the Node 24 line, with OpenSSL 3.5 or newer.
Node 20 is no longer a supported server runtime. Local transport checks were
run on Node 24.15.0 / OpenSSL 3.5.5; older classical clients remain interoperable.

### Transport and key provisioning

- Set both `TLS_KEY_FILE` and `TLS_CERT_FILE` to enable the optional HTTPS
  listener. Its TLS 1.3 preference is `X25519MLKEM768`, followed by `X25519`
  and `P-256`. OpenSSL's `/` group-tier separator ensures hybrid preference
  even when a capable client initially sends only a classical key share.
  This can require one extra handshake round trip. Hybrid key shares are
  larger; validate partner networks and middleboxes before rollout.
- TLS below 1.2 is rejected. TLS 1.2 and classical-only TLS 1.3 peers remain
  accepted during the staged transition. **Residual risk:** those connections
  are not post-quantum protected; this change does not make all traffic
  quantum-safe or change certificate signature algorithms. Peer authorization
  remains at the application layer, not in the TLS group list.
  Native TLS 1.2 cipher defaults can still negotiate AES-128-GCM. An AES-256-only
  policy is **not enforced** by this bounded change; the owner must resolve
  that policy/compatibility gap before rollout.
- Partner callbacks verify the certificate chain and hostname, require at
  least TLS 1.2, and never follow redirects. Prefer the runtime trust store;
  if a partner requires a private CA, set `PARTNER_CA_FILE` to an operator-
  provisioned PEM CA bundle before startup. This replaces the callback agent's
  default CA list, so include every required trust anchor. Invalid/unreadable
  configuration fails closed. Do not disable certificate verification.
- Listener settings are not shared with clients. Callbacks, readiness probes,
  metric sync and status webhooks were checked separately using their actual
  Axios adapters. Their native Node 24 TLS defaults already offer the hybrid;
  no listener group list is imposed on them. Sync's existing redirect behavior
  is unchanged; callbacks, probes and status webhooks keep redirects disabled.
- Signed reports require `REPORT_SIGNING_KEY_FILE` pointing to an externally
  provisioned private key; there is no repository-key fallback. Missing keys
  prevent report signing. Tests generate disposable synthetic keys only.
  An owner must rotate/revoke previously committed material; removing a file
  from the current tree does not remove it from history. Report signature
  algorithm migration is separate work.

Roll out the Node runtime, valid certificates/CA bundle and report-key
provisioning before enabling the updated listener/callback code. Have a person
coordinate partner compatibility checks and agree the classical-fallback
retirement schedule. Rollback uses the previous application/runtime version
with externally provisioned keys; never restore permissive trust or committed
keys as a workaround. Deployments, rotation and partner communication remain
human-owned.

- `/` renders the dashboard with a few fake service metrics.
- `/health/live` is the process liveness check: it returns HTTP 200 with
  `{"status":"ok"}` without calling any dependencies. Use it for process checks
  so an upstream outage does not trigger service restarts.
- `/health/ready` checks dependency readiness by probing `https://example.com`
  with a 2000 ms timeout. It returns HTTP 200 with `{"upstream":"ok"}` on
  success, or HTTP 503 with `{"upstream":"unreachable"}` on an upstream HTTP
  failure, connection error, or timeout. Use it to decide whether the service
  can receive traffic; subsequent successful probes restore readiness.
- `/health/upstream` runs a trivial upstream health probe via axios.

## Develop

```bash
npm run lint       # eslint
npm test           # node --test
```

## CI

- `ci.yml` runs lint + tests on every push and pull request (Node 24.15.0).
- `axiom-audit-on-merge.yml` notifies the Axiom autopilot webhook when a PR
  merges, so the autopilot can scan the merged state.

> Note: this is a demo fixture. Do not deploy it; the vulnerable dependencies
> are deliberate.
