# Crypto-agility audit (MUNIN-459)

Status: audit and proposal (2026-12-13). Section 2 is implemented (MUNIN-459, `src/token-hash.ts`): new `bearer_tokens`/`principals` hashes are written as `sha256:<hex>`, lookups accept both spellings, and a legacy row is upgraded on first successful use. The optional normalising migration (step 4) was not added; a bare and a tagged duplicate in `bearer_tokens` is therefore possible only through manual SQL or a merged restore. `principals.token_hash` is indexed but not UNIQUE (pre-existing).

## 1. Inventory

| Item | Where | Primitive | Tagged today? |
|---|---|---|---|
| Confidential OAuth client secrets | `oauth_clients.client_secret` (`src/oauth.ts`) | AES-256-GCM, wrap key = SHA-256(raw key material) | **Yes**: `enc:v1:<iv>:<tag>:<ct>`; decrypt rejects any other version |
| DB bearer tokens | `bearer_tokens.token_hash` (`src/oauth.ts`) | SHA-256 hex of a high-entropy random token | Yes since MUNIN-459 (`sha256:<hex>`; legacy bare hex still read) |
| Principal service tokens | `principals.token_hash` (`src/access.ts`, `src/admin-cli.ts`) | SHA-256 hex | Yes since MUNIN-459 (as above) |
| Onboarding/claim secrets | `src/onboarding/state.ts` `hashSecret`, `claim-routes.ts` | SHA-256 | No |
| PKCE | MCP SDK | S256 (protocol-fixed) | n/a |

The token hashes protect random 256-bit-class tokens, not passwords, so SHA-256 is adequate against both classical and quantum attackers (Grover halves the exponent; the input space stays infeasible). The agility gap is therefore operational (can we change format without a flag day), not a present weakness.

## 2. Proposal: tag the hashes without a destructive migration

1. Define the stored form `sha256:<hex>` for new rows; keep reading bare 64-hex rows as `sha256` (legacy).
2. Lookup by exact match of the *candidate* strings: compute the hash under every accepted algorithm (`sha256:<hex>` and bare `<hex>`) and query `WHERE token_hash IN (?, ?)`. Both columns are already indexed/UNIQUE, so no scan.
3. A later algorithm (e.g. `sha3-256:`) is added to the accepted list; verification-on-use upgrades a row in place (write the new tag when a token authenticates), so old and new coexist during a rotation and no schema change is needed.
4. Migration is forward-only and idempotent (append a migration that rewrites bare hex to `sha256:` in one transaction), but is optional: step 2 works without it.

Risks: constant-time comparison is unaffected (lookup is by index, as today); the `UNIQUE` constraint must hold across both spellings of one hash, so the migration (or write path) must normalise before insert. This is a security/data-integrity change and needs the cross-model review and focused regression tests required by AGENTS.md before implementation.

## 3. Rotation re-wraps under a new algorithm?

`rewrapClientSecrets` (`src/oauth.ts`) re-wraps from an old **key** to a new **key**, in one transaction, idempotently, with round-trip verification. It always writes `enc:v1`. To change the *algorithm* it needs: (a) `enc:v2` encrypt/decrypt branches selected by the parsed version, (b) `rewrapClientSecrets` taking a target version and treating "decrypts under old key at version N" as rewrappable to version M. The current `decryptClientSecret` throws on any version other than `v1`, which is correct fail-closed behaviour and the single place to extend. Not implemented here; add a test that a v1 row rewrapped to v2 round-trips and that an unknown version still fails closed.

## 4. Offsite backup key protection

`docs/offsite-backup.md`: backups use an rclone **crypt** remote. rclone crypt is symmetric (XSalsa20-Poly1305 for contents, EME for names) keyed by a password and salt that the operator stores outside Munin and outside the backed-up machine. No GPG/age/RSA/ECC wrapping appears in the documented flow. **Not verified from the repo:** how the operator stores that password and salt (password manager, paper). If it is wrapped by an asymmetric scheme (for example an age or GPG file encrypted to an RSA/ECC key), that wrapper is the quantum-exposed link and should be recorded here by the owner.

**Owner confirmation (2026-12-27):** the password and salt are stored together in the owner's platform password manager (Apple Passwords). No asymmetric file wrapper is used. The platform's cross-device sync uses elliptic-curve keys (P-384, P-256 on older devices) and names no post-quantum scheme ([Apple Platform Security: Secure keychain syncing](https://support.apple.com/guide/security/secure-keychain-syncing-sec0a319b35f/web)), so that sync path is quantum-exposed in the long term, but it is the platform's and nothing in Munin can change it.

## 5. Suggested follow-ups

- ~~Implement section 2~~ done (MUNIN-459); onboarding claim hashes and `oauth_tokens` remain untagged and out of scope.
- Implement `enc:v2` (section 3) only when a concrete algorithm change is wanted.
- Owner: record how the crypt password/salt is stored (section 4).
