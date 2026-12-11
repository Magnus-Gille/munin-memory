# Security Policy

## Supported versions

Security fixes are expected on the current `main` branch.

## Reporting a vulnerability

Please do not open a public GitHub issue for vulnerabilities involving:

- authentication or authorization
- token or secret handling
- OAuth flows
- data disclosure
- remote code execution or privilege escalation

Prefer private disclosure to the maintainer first. If GitHub private vulnerability reporting is enabled for the repository, use that. Otherwise, contact the maintainer through a private channel before public disclosure.

Include:

- affected version or commit
- impact summary
- reproduction steps
- any required configuration assumptions

## Scope notes

Munin Memory is primarily designed for self-hosted, single-user deployments. Public internet exposure requires correct reverse-proxy configuration, trusted-header setup for OAuth consent, and standard operational hardening such as HTTPS and restricted host headers.

## Cryptographic posture (post-quantum readiness)

Last reviewed: 2026-12-06. Detail and the per-hop table: [`docs/transport-flows.md`](docs/transport-flows.md).

**What Munin itself uses.** Only symmetric and hash-based primitives: AES-256-GCM (confidential OAuth client secrets at rest), HMAC-SHA256, SHA-256 (token and PKCE S256 hashing). These are not broken by a quantum computer at current key sizes, provided the configured secret is high-entropy: the client-secret wrap key is a plain SHA-256 of `MUNIN_OAUTH_CLIENT_SECRET_KEY` (falling back to `MUNIN_API_KEY`), so use a long random value. Munin has no public-key primitives of its own, but it is a TLS client on two paths: the opt-in consolidation call to `MUNIN_LLM_BASE_URL` (default OpenRouter, carries memory log text) and the one-time embedding model download.

**What depends on your deployment.** Confidentiality of memory content in inbound transit comes from the layer in front of Munin. Long-lived memory content is a harvest-now, decrypt-later target, so any hop that relies only on a classical key exchange (plain TLS or SSH without a hybrid group, WireGuard/Tailscale X25519) is the weak point, not Munin's own code.

**Recommended settings.**
- Keep the default loopback bind (`MUNIN_HTTP_HOST=127.0.0.1`) and put a TLS-terminating edge in front. Prefer an edge that negotiates a hybrid group such as `X25519MLKEM768`.
- Do not carry memory content over plain HTTP on a mesh or LAN address.
- Treat bearer tokens like memory content: do not send them over plain HTTP, prefer a hybrid channel, and rotate tokens if a classical-only path was used. The stdio bridge permits `http:` URLs, and Munin Zero is a documented plain-HTTP LAN exception; keep both off untrusted networks.
- For the consolidation path, use a hybrid-capable Node/OpenSSL build, or point `MUNIN_LLM_BASE_URL` at a local endpoint (which may be plain HTTP on loopback only).
- Use an SSH build and configuration with a hybrid key exchange for backup and migration (`rsync`/`scp`) paths.
- Keep offsite backups client-side encrypted (symmetric); see `docs/offsite-backup.md`.

**Checking a deployment.** `node scripts/check-tls-posture.mjs --host <public-host> [--expect-leaf-key ec-prime256v1]` prints one JSON line. It fails (exit 2) if any CA in the verified chain has an ECDSA P-256 key (Chrome distrusts those from 2027-03-15). It warns (exit 1) if the server refuses a TLS 1.3 handshake restricted to `X25519MLKEM768`, or if the leaf key type differs from the expectation. It needs Node built with OpenSSL 3.5 or later; run it from a timer or monitoring probe off the checked host. This repository runs it daily against the public endpoint in `.github/workflows/tls-posture.yml`.

The wider Grimnir estate keeps its own inventory in [`docs/pqc-crypto-inventory.md`](https://github.com/Magnus-Gille/grimnir/blob/main/docs/pqc-crypto-inventory.md). Re-review this section whenever a transport or consumer is added.
