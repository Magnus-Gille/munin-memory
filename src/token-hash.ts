/**
 * Versioned token-hash format (MUNIN-459, docs/crypto-agility-audit.md section 2).
 *
 * Stored form for new rows is `<algorithm>:<hex>` (today `sha256:<hex>`). Rows written before
 * this change hold bare 64-hex SHA-256 digests; they stay valid and are read as `sha256`.
 * Lookups hash the presented token under every accepted spelling and match by exact equality
 * on the indexed column, so no scan and no new comparison path is introduced. A row that
 * matched a legacy spelling is rewritten to the current tagged form on first successful use,
 * which lets old and new formats coexist during a rotation without a migration.
 *
 * The inputs are random 256-bit tokens, not passwords, so SHA-256 stays adequate; this module
 * exists so that changing the algorithm later is an accepted-list change, not a flag day.
 */

import { createHash } from "node:crypto";

export const CURRENT_TOKEN_HASH_ALGORITHM = "sha256";

/** Algorithms accepted when verifying a presented token, newest (write) algorithm first. */
const ACCEPTED_ALGORITHMS = [CURRENT_TOKEN_HASH_ALGORITHM] as const;

const LEGACY_BARE_HEX = /^[0-9a-f]{64}$/;

function digestHex(algorithm: (typeof ACCEPTED_ALGORITHMS)[number], token: string): string {
  return createHash(algorithm).update(token).digest("hex");
}

/** Stored form for a newly written token hash. */
export function hashTokenForStorage(token: string): string {
  return `${CURRENT_TOKEN_HASH_ALGORITHM}:${digestHex(CURRENT_TOKEN_HASH_ALGORITHM, token)}`;
}

/**
 * Every stored spelling that may represent this token: the tagged form for each accepted
 * algorithm, then the legacy bare SHA-256 hex. Bind all of them in a `token_hash IN (...)` lookup.
 */
export function candidateTokenHashes(token: string): string[] {
  const candidates = ACCEPTED_ALGORITHMS.map((alg) => `${alg}:${digestHex(alg, token)}`);
  candidates.push(digestHex("sha256", token));
  return candidates;
}

/** SQL placeholder list matching candidateTokenHashes(), e.g. "?, ?". */
export function candidateTokenHashPlaceholders(): string {
  return new Array(ACCEPTED_ALGORITHMS.length + 1).fill("?").join(", ");
}

/** True when a stored value is a legacy untagged digest that should be upgraded on use. */
export function isLegacyTokenHash(stored: string | null | undefined): boolean {
  return typeof stored === "string" && LEGACY_BARE_HEX.test(stored);
}

/** The current tagged form of a stored hash that matched under a legacy spelling. */
export function upgradedTokenHash(stored: string): string {
  return `${CURRENT_TOKEN_HASH_ALGORITHM}:${stored}`;
}
