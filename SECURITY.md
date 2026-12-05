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

## Cryptographic posture

Last reviewed: 2026-12-05. Open follow-ups listed at the end; this section is updated when they close.

### What Munin itself uses

Munin has no asymmetric cryptography of its own. Everything it computes is symmetric or hash-based,
from Node's built-in `crypto` module (OpenSSL):

| Purpose | Primitive |
|---|---|
| Confidential OAuth client secrets at rest | AES-256-GCM, random 96-bit IV, format tag `enc:v1`. The wrap key is SHA-256 of `MUNIN_OAUTH_CLIENT_SECRET_KEY` (falls back to `MUNIN_API_KEY` when unset). |
| Bearer tokens, OAuth access/refresh tokens, service tokens, onboarding claims | Stored only as SHA-256 hashes of high-entropy random values and looked up by hash; direct secret comparisons use `timingSafeEqual`. |
| PKCE | S256 only. |
| Query cursors, code-health export cursors, review-run handles, rate-limit keys | HMAC-SHA256 with server-side secrets. |
| Identifiers and tokens | `randomBytes` / `randomUUID` (CSPRNG). |
| Content fingerprints, idempotency digests | SHA-256 (integrity, not secrecy). |

Large quantum computers are not expected to break these: Grover's algorithm at most halves the
effective strength of AES-256 and SHA-256, which leaves a wide margin. Stored tokens are hashes of
random values, so a database copy does not reveal usable credentials.

### What depends on the deployment

Transport confidentiality is the job of whatever sits in front of Munin. Munin binds `127.0.0.1` by
default and does not terminate TLS. The hops that carry memory content and what protects each are
listed in [docs/transport-flows.md](docs/transport-flows.md). The ones that matter for
"harvest now, decrypt later":

- **Public edge (TLS).** Prefer an edge that negotiates the hybrid post-quantum group
  `X25519MLKEM768` with clients, and the same on the edge-to-origin leg (for Cloudflare Tunnel,
  current `cloudflared` offers it first).
- **Certificate chain.** Avoid a CA chain with ECDSA P-256 intermediates or roots: Chrome stops
  trusting such chains for public TLS from 2027-03-15.
- **Mesh-only hops.** Do not bind Munin to a Tailscale/WireGuard or LAN address without TLS on top.
  WireGuard's key exchange is classical X25519 today.
- **SSH (deploy, near-site backup).** Use an OpenSSH version and configuration that negotiates a
  hybrid PQ key exchange (`mlkem768x25519-sha256` or `sntrup761x25519-sha512`).
- **Offsite backup.** The database is encrypted client-side with rclone `crypt` (symmetric:
  XSalsa20-Poly1305, scrypt-derived keys), so the transport leg only ever carries ciphertext. Keep
  the crypt password and salt outside Munin and outside the backed-up host
  ([docs/offsite-backup.md](docs/offsite-backup.md)).
- **Consolidation LLM calls** (only when enabled) carry log text to `MUNIN_LLM_BASE_URL` over the
  host's Node/OpenSSL TLS stack. Hybrid groups need OpenSSL 3.5 or later.

### Checking a deployment

`node scripts/check-tls-posture.mjs --host <public-host> [--expect-leaf-key ec-prime256v1]` checks the
live endpoint and prints one JSON line: it fails (exit 2) if any CA in the verified chain has a
P-256 key, and warns (exit 1) if the server refuses a handshake restricted to `X25519MLKEM768` or the
leaf key type differs from the expectation. It needs Node built with OpenSSL 3.5 or later. Run it
from a timer or a monitoring probe outside the host being checked.

### Open follow-ups (December 2026 review)

- Verify the served public chain has no P-256 CA before 2027-03-15, and alert on regression
  (served chain, leaf key type, negotiated group).
- Version-tag every stored hash format and confirm the wrap-key rotation path can also change the
  algorithm, not only the key.
- Confirm the Node/OpenSSL version on production hosts negotiates hybrid groups for outbound TLS.
