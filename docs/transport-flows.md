# Transport flows that carry memory content

Status: 2026-12-04, v1 (MUNIN-456). Source and documentation review plus one live check at the
edge. No hostnames, addresses, or keys are recorded. Hops marked "untested" were not observed live.

## Why this exists

Munin's own cryptography is symmetric or hash-based (AES-256-GCM, HMAC-SHA256, SHA-256, PKCE S256). Transport
confidentiality is provided by the layer in front of it. Memory content is long-lived, so any hop
that relies only on a classical key exchange (for example Tailscale/WireGuard X25519, or TLS/SSH without a hybrid group) is a harvest-now,
decrypt-later candidate. This table records which hops exist and what protects them.

## Defaults

- Munin binds `127.0.0.1` unless `MUNIN_HTTP_HOST` is changed.
- Embeddings run in-process: no memory content leaves the host for embedding generation. The model itself may be downloaded once from the model hub unless `MUNIN_EMBEDDINGS_LOCAL_ONLY=true`.
- Consumers in the wider system (Hugin, Heimdall, Brokkr scripts, Skuld writes) default to a loopback URL
  (`http://127.0.0.1:3030` or `http://localhost:3030`) in their own repositories; when co-located and
  configured that way the traffic never leaves the host. Skuld reads the SQLite file directly. That
  configuration lives in those repositories and is not verified here.

## Flow table

| Hop | Memory content? | Transport | Protection and gap |
|---|---|---|---|
| MCP clients (hosted assistants, desktop clients, CLIs) to Munin | yes | Public edge proxy, then tunnel to loopback | Client to edge: TLS 1.3 with hybrid `X25519MLKEM768` observed 2026-12-03 from one test client; other clients may negotiate classical X25519. Edge to origin (tunnel): `cloudflared` logged `X25519MLKEM768` as its first curve preference on 2026-12-04 (QUIC); not packet-verified. |
| Co-located consumers to Munin (when configured with a loopback URL) | yes | Plain HTTP on loopback | No network exposure. |
| `scripts/stdio-bridge.mjs` to a remote Munin | yes | `http:` or `https:` URL as configured | Plain `http:` is permitted by the bridge; use `https:` or a loopback/tunnel target. Untested. |
| Near-site backup (`scripts/backup-to-nas.sh`, remote mode) | yes (plaintext DB snapshot) | rsync over SSH to the configured host | Confidentiality is the SSH transport only; PQ-hybrid KEX not verified for this pair (BROKKR-179). Untested. |
| Database migration (`scripts/migrate-db.sh`) | yes | `scp` of `memory.db` | One-time operation; same SSH transport caveat. |
| Off-host callers configured with a mesh URL | yes | Plain HTTP over the Tailscale mesh | **WireGuard X25519 only**; no PQ handshake today. Not the default; requires binding Munin to a mesh address. |
| Munin Zero appliance clients | yes | Plain HTTP on the LAN (the appliance repository sets a non-loopback bind) | **Explicit exception to rule 1**: LAN-only appliance, risk accepted in that repository's docs. Not configured here. |
| Consolidation LLM calls (opt-in) | yes (log text) | HTTPS to `MUNIN_LLM_BASE_URL` (default OpenRouter), or whatever URL is configured | Vendor TLS; hybrid depends on the Node/OpenSSL build on the host and on the endpoint. A local base URL may be plain HTTP: check it. |
| Offsite backup | yes (ciphertext) | rclone to the storage provider | Content is client-side encrypted (rclone `crypt`, symmetric); see `offsite-backup.md`. |
| Health and status pushes to a monitoring hub (`scripts/nas-backup-status.sh`) | no (status only) | Whatever `HEIMDALL_HUB_URL` is set to; deployment-specific | Not memory content. |

## Rules that follow

1. Do not bind Munin to a mesh or LAN address for a flow that carries memory content without TLS
   in front of it (the Munin Zero appliance is the documented exception). Keep the loopback default.
2. Bearer auth is authentication, not confidentiality, and a token sent over plain HTTP is exposed
   to the same harvest risk as the content. Keep encrypted backups, and treat the mesh as never the
   only confidentiality layer.
3. Re-check this table when a transport, consumer, or LLM endpoint is added.

## Open items

- Packet-verify the negotiated group on the tunnel leg (the log shows the offer, not the result).
- Record the Node/OpenSSL version on the production host and whether consolidation calls can
  negotiate a hybrid group.
- Ratatoskr's access path to Munin is not covered here; review it in its own repository.
