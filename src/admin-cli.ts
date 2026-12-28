#!/usr/bin/env node

/**
 * munin-admin — CLI for managing principals in the munin-memory MCP server.
 *
 * Usage:
 *   munin-admin principals list
 *   munin-admin principals show <principal-id>
 *   munin-admin principals add <principal-id> --type <type> --rules <json|@file>
 *   munin-admin principals revoke <principal-id>
 *   munin-admin principals update <principal-id> [--rules ...] [--oauth-client-id ...] [--expires-at ...]
 *   munin-admin principals rotate-token <principal-id>
 *   munin-admin principals test <principal-id> <namespace>
 *   munin-admin classification list-floors
 *   munin-admin classification set-floor <namespace-pattern> <classification>
 *   munin-admin classification audit [namespace-prefix]
 *   munin-admin analytics overwrites [--days <n>]
 *   munin-admin doctor run
 *   munin-admin testing purge [namespace] [--confirm]
 *
 * Global flags:
 *   --db <path>     Database path. Precedence: --db > MUNIN_MEMORY_DB_PATH
 *                   env var > ~/.munin-memory/memory.db (default).
 *   --json          Machine-readable JSON output
 *   --init          Allow creating a new DB if it doesn't exist
 *   --help          Show usage
 */

import Database from "better-sqlite3";
import { randomBytes, randomUUID } from "node:crypto";
import { hashTokenForStorage } from "./token-hash.js";
import { existsSync, readFileSync, writeSync } from "node:fs";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { describeDoctorFailure, runDoctorChecks } from "./doctor.js";
import { purgeTestingNamespaces } from "./testing-purge.js";
import { buildOverwriteReport } from "./overwrite-report.js";
import { pathToFileURL } from "node:url";
import { deriveClientSecretWrapKey, rewrapClientSecrets } from "./oauth.js";
import {
  initDatabase,
  listEntriesBelowNamespaceFloor,
  listNamespaceClassificationFloors,
  nowUTC,
  resolveDbPath,
  setNamespaceClassificationFloor,
  writeState,
} from "./db.js";
import {
  validateNamespaceRules,
  canRead,
  canWrite,
  resolveAccessContext,
  namespaceMatchesPattern,
  homePrefixFromRules,
  getDefaultMaxClassificationForPrincipalType,
  type NamespaceRule,
  type PrincipalType,
} from "./access.js";
import {
  getTaxonomyProfile,
  listProfileNames,
  materializeProfile,
} from "./taxonomy-profiles.js";
import {
  CLASSIFICATION_LEVELS,
  isClassificationLevel,
  validateClassificationPattern,
} from "./librarian.js";
import type { ClassificationLevel } from "./types.js";
import { validateWriteNamespace } from "./security.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PrincipalSummary {
  principalId: string;
  principalType: PrincipalType;
  email: string | null;
  rulesCount: number;
  status: "active" | "revoked" | "expired";
  createdAt: string;
}

export interface OAuthClientMapping {
  oauthClientId: string;
  mappedAt: string;
  mappedBy: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

export interface PrincipalDetail {
  id: string;
  principalId: string;
  principalType: PrincipalType;
  email: string | null;
  oauthClientId: string | null; // legacy column (pre-v6 compat)
  hasToken: boolean;
  namespaceRules: NamespaceRule[];
  oauthClients: OAuthClientMapping[];
  status: "active" | "revoked" | "expired";
  createdAt: string;
  revokedAt: string | null;
  expiresAt: string | null;
}

export interface AddPrincipalOpts {
  principalId: string;
  principalType: PrincipalType;
  rules: NamespaceRule[];
  email?: string;
  expiresAt?: string;
  /** Optional taxonomy profile to seed the principal's personal conventions +
   *  tracked-pattern config (requires a writable "<prefix>/*" rule). */
  profile?: string;
  force?: boolean;
}

export interface AddPrincipalResult {
  id: string;
  principalId: string;
  principalType: PrincipalType;
  token?: string;
  /** Present when --profile seeded the principal's taxonomy. */
  seeded?: { profile: string; conventions: string; config: string };
}

export interface UpdatePrincipalOpts {
  rules?: NamespaceRule[];
  email?: string | null; // null clears it
  expiresAt?: string | null; // null clears it
}

export interface TestAccessResult {
  principalId: string;
  namespace: string;
  canRead: boolean;
  canWrite: boolean;
  matchingRules: NamespaceRule[];
  status: "active" | "revoked" | "expired";
}

export interface RotateTokenResult {
  principalId: string;
  token: string;
}

export type BearerScope = "owner" | "dpa" | "consumer";

export interface BearerTokenSummary {
  id: string;
  scope: BearerScope;
  status: "active" | "retiring" | "expired" | "revoked";
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface RotateBearerResult {
  id: string;
  token: string;
  scope: BearerScope;
  retiringKeyId: string | null;
  retiringExpiresAt: string | null;
}

export interface ClassificationFloorSummary {
  namespacePattern: string;
  minClassification: ClassificationLevel;
  createdAt: string;
  updatedAt: string;
}

export interface ClassificationAuditItem {
  id: string;
  namespace: string;
  key: string | null;
  entryType: "state" | "log";
  classification: ClassificationLevel;
  namespaceFloor: ClassificationLevel;
  tags: string[];
}

// ---------------------------------------------------------------------------
// Internal row type
// ---------------------------------------------------------------------------

interface PrincipalDbRow {
  id: string;
  principal_id: string;
  principal_type: string;
  email: string | null;
  email_lower: string | null;
  oauth_client_id: string | null;
  token_hash: string | null;
  namespace_rules: string;
  created_at: string;
  revoked_at: string | null;
  expires_at: string | null;
}

interface OAuthClientMappingRow {
  oauth_client_id: string;
  mapped_at: string;
  mapped_by: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function deriveStatus(
  row: { revoked_at: string | null; expires_at: string | null },
): "active" | "revoked" | "expired" {
  if (row.revoked_at !== null) return "revoked";
  if (row.expires_at !== null && row.expires_at < nowUTC()) return "expired";
  return "active";
}

function auditLog(
  db: Database.Database,
  action: string,
  principalId: string,
  detail: string | null,
): void {
  db.prepare(
    "INSERT INTO audit_log (timestamp, agent_id, action, namespace, key, detail, entry_id) VALUES (?, ?, ?, ?, ?, ?, NULL)",
  ).run(nowUTC(), "munin-admin", action, "admin/principals", principalId, detail);
}

function hashToken(token: string): string {
  return hashTokenForStorage(token);
}

export function parseRules(value: string): NamespaceRule[] {
  let json: string;
  if (value.startsWith("@")) {
    const filePath = value.slice(1);
    if (!existsSync(filePath)) {
      throw new Error(`Rules file not found: ${filePath}`);
    }
    json = readFileSync(filePath, "utf-8");
  } else {
    json = value;
  }
  const rules = JSON.parse(json) as NamespaceRule[];
  validateNamespaceRules(rules);
  return rules;
}

const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

export function parseExpiresAt(value: string): string {
  if (!ISO_8601_RE.test(value)) {
    throw new Error(
      `Invalid --expires-at format: "${value}". Must be ISO 8601 (e.g. 2026-12-31T23:59:59Z).`,
    );
  }
  const date = new Date(value);
  if (isNaN(date.getTime())) {
    throw new Error(`Invalid date: "${value}".`);
  }
  return date.toISOString();
}

export function parseClassification(value: string): ClassificationLevel {
  if (!isClassificationLevel(value)) {
    throw new Error(
      `Invalid classification "${value}". Must be one of: ${CLASSIFICATION_LEVELS.join(", ")}.`,
    );
  }
  return value;
}

const VALID_TYPES = new Set<string>(["owner", "family", "agent", "external"]);

// ---------------------------------------------------------------------------
// Core functions (exported, testable)
// ---------------------------------------------------------------------------

export function listPrincipals(db: Database.Database): PrincipalSummary[] {
  const rows = db
    .prepare(
      `SELECT principal_id, principal_type, email, namespace_rules, created_at, revoked_at, expires_at
       FROM principals ORDER BY created_at DESC`,
    )
    .all() as PrincipalDbRow[];

  return rows.map((row) => ({
    principalId: row.principal_id,
    principalType: row.principal_type as PrincipalType,
    email: row.email ?? null,
    rulesCount: (JSON.parse(row.namespace_rules) as NamespaceRule[]).length,
    status: deriveStatus(row),
    createdAt: row.created_at,
  }));
}

export function showPrincipal(
  db: Database.Database,
  principalId: string,
): PrincipalDetail | null {
  const row = db
    .prepare(
      `SELECT id, principal_id, principal_type, email, oauth_client_id, token_hash, namespace_rules, created_at, revoked_at, expires_at
       FROM principals WHERE principal_id = ?`,
    )
    .get(principalId) as PrincipalDbRow | undefined;

  if (!row) return null;

  // Fetch OAuth client mappings (v6+)
  let oauthClients: OAuthClientMapping[] = [];
  try {
    const mappings = db
      .prepare(
        `SELECT oauth_client_id, mapped_at, mapped_by, revoked_at, last_used_at
         FROM principal_oauth_clients WHERE principal_id = ? ORDER BY mapped_at DESC`,
      )
      .all(principalId) as OAuthClientMappingRow[];

    oauthClients = mappings.map((m) => ({
      oauthClientId: m.oauth_client_id,
      mappedAt: m.mapped_at,
      mappedBy: m.mapped_by,
      revokedAt: m.revoked_at,
      lastUsedAt: m.last_used_at,
    }));
  } catch {
    // Table may not exist on pre-v6 databases
  }

  return {
    id: row.id,
    principalId: row.principal_id,
    principalType: row.principal_type as PrincipalType,
    email: row.email ?? null,
    oauthClientId: row.oauth_client_id,
    hasToken: row.token_hash !== null,
    namespaceRules: JSON.parse(row.namespace_rules) as NamespaceRule[],
    oauthClients,
    status: deriveStatus(row),
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
    expiresAt: row.expires_at,
  };
}

/**
 * Returns the principal_id of an OTHER active, non-owner principal whose
 * namespace rules grant read access to `seedNamespace`, or null if none.
 *
 * Used to harden `--profile` seeding: a principal's personal conventions/config
 * are written to `<home>/meta`. If the home prefix was (mis)ordered so that a
 * SHARED rule (e.g. `shared/family/*`) is the first writable prefix, the derived
 * home would seed under a namespace another principal can read — leaking the
 * principal's personal taxonomy. We refuse to seed in that case. Owner is
 * excluded (the owner can read everything by design and is the intended reader
 * of a principal's seeded settings).
 */
/**
 * Checks whether any of `newRules` would grant the principal being added/updated
 * (identified by `excludePrincipalId`) read or rw access to a namespace that
 * holds another non-owner principal's seeded profile conventions or config.
 *
 * Seeded-home namespaces are detected from the entries table: state entries with
 * key "conventions" or "config", namespace ending in "/meta", a "profile:*" tag,
 * and an owner_principal_id that belongs to an active non-owner principal.
 *
 * Returns the first conflict found, or null if the rules are safe.
 */
function findRuleAccessingSeededHome(
  db: Database.Database,
  newRules: NamespaceRule[],
  excludePrincipalId: string,
): { seededNamespace: string; seedOwner: string; conflictingPattern: string } | null {
  const seededRows = db
    .prepare(
      `SELECT DISTINCT e.namespace, e.owner_principal_id
       FROM entries e
       JOIN principals p ON p.principal_id = e.owner_principal_id
       WHERE e.entry_type = 'state'
         AND e.is_current = 1
         AND e.key IN ('conventions', 'config')
         AND e.namespace LIKE '%/meta'
         AND p.principal_type != 'owner'
         AND e.owner_principal_id != ?
         AND p.revoked_at IS NULL
         AND EXISTS (
           SELECT 1 FROM json_each(e.tags) WHERE value LIKE 'profile:%'
         )`,
    )
    .all(excludePrincipalId) as Array<{ namespace: string; owner_principal_id: string }>;

  for (const { namespace: seededNamespace, owner_principal_id: seedOwner } of seededRows) {
    for (const rule of newRules) {
      if (rule.permissions !== "read" && rule.permissions !== "rw") continue;
      if (namespaceMatchesPattern(seededNamespace, rule.pattern)) {
        return { seededNamespace, seedOwner, conflictingPattern: rule.pattern };
      }
    }
  }
  return null;
}

function findPrincipalSharingNamespace(
  db: Database.Database,
  seedNamespace: string,
  excludePrincipalId: string,
): string | null {
  const rows = db
    .prepare(
      `SELECT principal_id, principal_type, namespace_rules, revoked_at, expires_at
       FROM principals`,
    )
    .all() as Array<{
      principal_id: string;
      principal_type: string;
      namespace_rules: string;
      revoked_at: string | null;
      expires_at: string | null;
    }>;

  const now = nowUTC();
  for (const row of rows) {
    if (row.principal_id === excludePrincipalId) continue;
    if (row.principal_type === "owner") continue;
    if (row.revoked_at !== null) continue;
    if (row.expires_at !== null && row.expires_at <= now) continue;

    let rules: NamespaceRule[];
    try {
      rules = JSON.parse(row.namespace_rules) as NamespaceRule[];
    } catch {
      continue;
    }
    for (const rule of rules) {
      if (rule.permissions !== "read" && rule.permissions !== "rw") continue;
      if (namespaceMatchesPattern(seedNamespace, rule.pattern)) {
        return row.principal_id;
      }
    }
  }
  return null;
}

export function addPrincipal(
  db: Database.Database,
  opts: AddPrincipalOpts,
): AddPrincipalResult {
  if (opts.principalId.trim().length === 0) {
    throw new Error("Principal ID must not be blank.");
  }

  if (!VALID_TYPES.has(opts.principalType)) {
    throw new Error(
      `Invalid principal type: "${opts.principalType}". Must be one of: owner, family, agent, external.`,
    );
  }

  if (opts.principalType === "owner" && !opts.force) {
    throw new Error(
      "Creating an owner principal requires --force. Owner principals have unrestricted access to all namespaces.",
    );
  }

  validateNamespaceRules(opts.rules);

  // Seeded-home isolation guard (#164 Codex Finding 2): reject rules that would
  // give this principal access to another non-owner principal's seeded conventions
  // or config. The check runs for all non-owner principals, not just --profile
  // adds, so that a later addPrincipal cannot breach isolation set up earlier.
  if (opts.principalType !== "owner") {
    const conflict = findRuleAccessingSeededHome(db, opts.rules, opts.principalId);
    if (conflict !== null) {
      throw new Error(
        `Cannot add principal "${opts.principalId}": rule "${conflict.conflictingPattern}" ` +
          `would grant access to "${conflict.seededNamespace}", which holds seeded profile ` +
          `conventions owned by "${conflict.seedOwner}". Use a more specific rule that ` +
          `does not overlap a private seeded home.`,
      );
    }
  }

  // Validate --profile up front so we never create a principal we cannot seed.
  let profileHome: string | null = null;
  let profileMetaNamespace: string | null = null;
  if (opts.profile) {
    if (!getTaxonomyProfile(opts.profile)) {
      throw new Error(
        `Unknown profile "${opts.profile}". Valid profiles: ${listProfileNames().join(", ")}.`,
      );
    }
    profileHome = homePrefixFromRules(opts.rules);
    if (profileHome === null) {
      throw new Error(
        `--profile requires a writable "<prefix>/*" rule to seed the principal's namespace; ` +
          `principal "${opts.principalId}" has no such rule.`,
      );
    }

    profileMetaNamespace = `${profileHome}/meta`;
    const metaNamespaceCheck = validateWriteNamespace(profileMetaNamespace);
    if (!metaNamespaceCheck.valid) {
      const homeRule = opts.rules.find(
        (rule) =>
          rule.permissions === "rw" &&
          rule.pattern.endsWith("/*") &&
          rule.pattern.slice(0, -2) === profileHome,
      );
      throw new Error(
        `--profile cannot seed: rule "${homeRule?.pattern ?? "(unknown)"}" derives invalid ` +
          `meta namespace "${profileMetaNamespace}". ${metaNamespaceCheck.error}`,
      );
    }

    // Shared-home guard (#164 part 2): the profile seeds personal conventions +
    // config under "<home>/meta". If that namespace is also readable by another
    // active non-owner principal (e.g. the home derived to a SHARED prefix
    // because a shared rule was ordered before the principal's own
    // "users/<id>/*" rule), seeding would leak the principal's personal taxonomy.
    const sharedWith = findPrincipalSharingNamespace(
      db,
      profileMetaNamespace,
      opts.principalId,
    );
    if (sharedWith !== null) {
      throw new Error(
        `--profile cannot seed: home prefix "${profileHome}" is shared with another ` +
          `principal ("${sharedWith}"); profile seeding needs a private home. ` +
          `List the principal's own "users/${opts.principalId}/*" rule first, or pass an ` +
          `explicit private "<prefix>/*" rule before any shared rule.`,
      );
    }
  }

  if (opts.expiresAt) {
    opts.expiresAt = parseExpiresAt(opts.expiresAt);
  }

  const id = randomUUID();
  let token: string | undefined;
  let tokenHash: string | null = null;

  if (opts.principalType === "agent") {
    token = randomBytes(32).toString("hex");
    tokenHash = hashToken(token);
  }

  const emailLower = opts.email ? opts.email.trim().toLowerCase() : null;

  const txn = db.transaction(() => {
    db.prepare(
      `INSERT INTO principals (id, principal_id, principal_type, token_hash, email, email_lower, namespace_rules, created_at, revoked_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    ).run(
      id,
      opts.principalId,
      opts.principalType,
      tokenHash,
      opts.email ?? null,
      emailLower,
      JSON.stringify(opts.rules),
      nowUTC(),
      opts.expiresAt ?? null,
    );

    auditLog(
      db,
      "principal_add",
      opts.principalId,
      `type=${opts.principalType}, rules=${opts.rules.length}, has_token=${!!token}, email=${opts.email ?? "(none)"}`,
    );
  });

  txn();

  // Seed taxonomy AFTER the principal row is committed: writeState opens its own
  // transaction, which must not be nested inside the addPrincipal transaction.
  let seeded: AddPrincipalResult["seeded"];
  if (opts.profile && profileHome !== null) {
    const profile = getTaxonomyProfile(opts.profile)!;
    const metaNs = profileMetaNamespace!;
    const { conventions, trackedPatterns } = materializeProfile(profile, profileHome);
    // Classification floor vs principal max (#164 part 3): with the Librarian
    // enabled, the home's namespace floor (default "internal") can exceed a
    // low-tier principal's effective max (e.g. an external principal caps at
    // "public"), which would redact the principal's own seeded conventions and
    // make memory_orient(full) fall back to the universal default. Seed at the
    // principal's effective max with an explicit below-floor override so the
    // principal can always read its own conventions + config.
    const seedClassification = getDefaultMaxClassificationForPrincipalType(opts.principalType);
    const seedClassificationOptions = {
      classification: seedClassification,
      classificationOverride: true,
    };
    try {
      writeState(
        db,
        metaNs,
        "conventions",
        conventions,
        ["conventions", `profile:${profile.name}`],
        opts.principalId,
        undefined,
        undefined,
        seedClassificationOptions,
      );
      writeState(
        db,
        metaNs,
        "config",
        JSON.stringify({ tracked_patterns: trackedPatterns }, null, 2),
        ["config", `profile:${profile.name}`],
        opts.principalId,
        undefined,
        undefined,
        seedClassificationOptions,
      );
      auditLog(
        db,
        "principal_profile_seed",
        opts.principalId,
        `profile=${profile.name}, home=${profileHome}`,
      );
      seeded = { profile: profile.name, conventions: metaNs, config: metaNs };
    } catch (err) {
      // Seeding runs outside the principal-insert transaction (writeState opens
      // its own). If any seed write fails, roll back so we never leave a live
      // principal with a missing or half-written profile.
      db.prepare("DELETE FROM entries WHERE owner_principal_id = ? AND namespace = ?").run(opts.principalId, metaNs);
      db.prepare("DELETE FROM principals WHERE id = ?").run(id);
      throw err;
    }
  }

  return { id, principalId: opts.principalId, principalType: opts.principalType, token, seeded };
}

export function revokePrincipal(
  db: Database.Database,
  principalId: string,
): boolean {
  const now = nowUTC();

  const txn = db.transaction(() => {
    const result = db
      .prepare(
        "UPDATE principals SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL",
      )
      .run(now, principalId);

    if (result.changes > 0) {
      auditLog(db, "principal_revoke", principalId, null);
    }

    return result.changes > 0;
  });

  return txn();
}

export function updatePrincipal(
  db: Database.Database,
  principalId: string,
  opts: UpdatePrincipalOpts,
): boolean {
  if (opts.rules) {
    validateNamespaceRules(opts.rules);

    // Seeded-home isolation guard (#164 Codex Finding 2): same invariant as
    // addPrincipal — reject rule updates that would grant this principal access
    // to another non-owner principal's seeded conventions/config. Only skip the
    // check for owner principals (owner has unrestricted access by design).
    const principalRow = db
      .prepare(
        "SELECT principal_type FROM principals WHERE principal_id = ? AND revoked_at IS NULL",
      )
      .get(principalId) as { principal_type: string } | undefined;

    if (principalRow && principalRow.principal_type !== "owner") {
      const conflict = findRuleAccessingSeededHome(db, opts.rules, principalId);
      if (conflict !== null) {
        throw new Error(
          `Cannot update principal "${principalId}": rule "${conflict.conflictingPattern}" ` +
            `would grant access to "${conflict.seededNamespace}", which holds seeded profile ` +
            `conventions owned by "${conflict.seedOwner}". Use a more specific rule that ` +
            `does not overlap a private seeded home.`,
        );
      }
    }
  }

  if (opts.expiresAt !== undefined && opts.expiresAt !== null) {
    opts.expiresAt = parseExpiresAt(opts.expiresAt);
  }

  const setClauses: string[] = [];
  const params: (string | null)[] = [];

  if (opts.rules !== undefined) {
    setClauses.push("namespace_rules = ?");
    params.push(JSON.stringify(opts.rules));
  }

  if (opts.email !== undefined) {
    setClauses.push("email = ?");
    params.push(opts.email);
    setClauses.push("email_lower = ?");
    params.push(opts.email ? opts.email.trim().toLowerCase() : null);
  }

  if (opts.expiresAt !== undefined) {
    setClauses.push("expires_at = ?");
    params.push(opts.expiresAt);
  }

  if (setClauses.length === 0) {
    throw new Error("No fields to update. Provide --rules, --email, or --expires-at.");
  }

  params.push(principalId);

  const txn = db.transaction(() => {
    const result = db
      .prepare(
        `UPDATE principals SET ${setClauses.join(", ")} WHERE principal_id = ? AND revoked_at IS NULL`,
      )
      .run(...params);

    if (result.changes > 0) {
      const fields = setClauses.map((c) => c.split(" = ")[0]).join(", ");
      auditLog(db, "principal_update", principalId, `updated: ${fields}`);
    }

    return result.changes > 0;
  });

  return txn();
}

export function rotateToken(
  db: Database.Database,
  principalId: string,
): RotateTokenResult | null {
  const row = db
    .prepare(
      "SELECT principal_type, token_hash, revoked_at FROM principals WHERE principal_id = ?",
    )
    .get(principalId) as
    | { principal_type: string; token_hash: string | null; revoked_at: string | null }
    | undefined;

  if (!row) return null;

  if (row.revoked_at !== null) {
    throw new Error(`Principal "${principalId}" is revoked. Cannot rotate token.`);
  }

  if (row.principal_type !== "agent") {
    throw new Error(
      `Token rotation is only supported for agent principals. "${principalId}" is type "${row.principal_type}".`,
    );
  }

  const token = randomBytes(32).toString("hex");
  const newHash = hashToken(token);

  const txn = db.transaction(() => {
    db.prepare("UPDATE principals SET token_hash = ? WHERE principal_id = ?").run(
      newHash,
      principalId,
    );

    auditLog(db, "principal_rotate_token", principalId, "token rotated");
  });

  txn();

  return { principalId, token };
}

export function testPrincipalAccess(
  db: Database.Database,
  principalId: string,
  namespace: string,
): TestAccessResult | null {
  const row = db
    .prepare(
      `SELECT principal_id, principal_type, namespace_rules, revoked_at, expires_at
       FROM principals WHERE principal_id = ?`,
    )
    .get(principalId) as PrincipalDbRow | undefined;

  if (!row) return null;

  const status = deriveStatus(row);
  const rules = JSON.parse(row.namespace_rules) as NamespaceRule[];

  // Build an AccessContext to test with
  const ctx = resolveAccessContext(db, `principal:${principalId}`);

  const matchingRules = rules.filter(
    (rule) => namespaceMatchesPattern(namespace, rule.pattern),
  );

  return {
    principalId: row.principal_id,
    namespace,
    canRead: canRead(ctx, namespace),
    canWrite: canWrite(ctx, namespace),
    matchingRules,
    status,
  };
}

export function listClassificationFloors(
  db: Database.Database,
): ClassificationFloorSummary[] {
  return listNamespaceClassificationFloors(db).map((row) => ({
    namespacePattern: row.namespace_pattern,
    minClassification: row.min_classification,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

export function setClassificationFloor(
  db: Database.Database,
  namespacePattern: string,
  classification: ClassificationLevel,
): ClassificationFloorSummary {
  validateClassificationPattern(namespacePattern);
  const row = setNamespaceClassificationFloor(db, namespacePattern, classification);
  return {
    namespacePattern: row.namespace_pattern,
    minClassification: row.min_classification,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function auditClassification(
  db: Database.Database,
  namespace?: string,
): ClassificationAuditItem[] {
  return listEntriesBelowNamespaceFloor(db, namespace).map((row) => ({
    id: row.id,
    namespace: row.namespace,
    key: row.key,
    entryType: row.entry_type,
    classification: row.classification,
    namespaceFloor: row.namespace_floor,
    tags: JSON.parse(row.tags) as string[],
  }));
}

export function rotateBearerToken(
  db: Database.Database,
  scope: BearerScope,
  graceHours: number,
): RotateBearerResult {
  const now = nowUTC();
  const expiresAt = new Date(Date.now() + graceHours * 3600 * 1000).toISOString();

  // Find truly active DB token for this scope (expires_at IS NULL).
  // Tokens that are already retiring (expires_at set but in the future)
  // must NOT be re-extended — that would resurrect a previously retired
  // credential after rotate -> revoke(active) -> rotate.
  const existing = db
    .prepare(
      `SELECT id FROM bearer_tokens
       WHERE scope = ? AND revoked_at IS NULL AND expires_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(scope) as { id: string } | undefined;

  const token = randomBytes(32).toString("hex");
  const newId = randomUUID();

  const run = db.transaction(() => {
    if (existing) {
      db.prepare("UPDATE bearer_tokens SET expires_at = ? WHERE id = ?").run(
        expiresAt,
        existing.id,
      );
    }
    db.prepare(
      "INSERT INTO bearer_tokens (id, token_hash, scope, created_at) VALUES (?, ?, ?, ?)",
    ).run(newId, hashToken(token), scope, now);
    auditLog(
      db,
      "bearer_rotate",
      scope,
      JSON.stringify({ newKeyId: newId, retiringKeyId: existing?.id ?? null, graceHours }),
    );
  });
  run();

  return {
    id: newId,
    token,
    scope,
    retiringKeyId: existing?.id ?? null,
    retiringExpiresAt: existing ? expiresAt : null,
  };
}

export function revokeBearerToken(
  db: Database.Database,
  keyId: string,
): boolean {
  const row = db
    .prepare("SELECT id, scope FROM bearer_tokens WHERE id = ? AND revoked_at IS NULL")
    .get(keyId) as { id: string; scope: string } | undefined;
  if (!row) return false;

  const run = db.transaction(() => {
    db.prepare("UPDATE bearer_tokens SET revoked_at = ? WHERE id = ?").run(nowUTC(), keyId);
    auditLog(db, "bearer_revoke", row.scope, JSON.stringify({ keyId }));
  });
  run();
  return true;
}

export function listBearerTokens(
  db: Database.Database,
  scope?: BearerScope,
): BearerTokenSummary[] {
  const now = nowUTC();
  const rows = (
    scope
      ? db
          .prepare(
            "SELECT id, scope, created_at, expires_at, revoked_at FROM bearer_tokens WHERE scope = ? ORDER BY created_at DESC",
          )
          .all(scope)
      : db
          .prepare(
            "SELECT id, scope, created_at, expires_at, revoked_at FROM bearer_tokens ORDER BY created_at DESC",
          )
          .all()
  ) as Array<{
    id: string;
    scope: string;
    created_at: string;
    expires_at: string | null;
    revoked_at: string | null;
  }>;

  return rows.map((r) => ({
    id: r.id,
    scope: r.scope as BearerScope,
    status:
      r.revoked_at !== null
        ? "revoked"
        : r.expires_at !== null && r.expires_at <= now
          ? "expired"
          : r.expires_at !== null
            ? "retiring"
            : "active",
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
  }));
}

// ---------------------------------------------------------------------------
// CLI output formatting
// ---------------------------------------------------------------------------

function padRight(s: string, len: number): string {
  return s.length >= len ? s : s + " ".repeat(len - s.length);
}

function formatTable(
  headers: string[],
  rows: string[][],
  widths: number[],
): string {
  const headerLine = headers
    .map((h, i) => padRight(h, widths[i]))
    .join("  ");
  const lines = rows.map((row) =>
    row.map((cell, i) => padRight(cell, widths[i])).join("  "),
  );
  return [headerLine, ...lines].join("\n");
}

function formatDetail(detail: PrincipalDetail): string {
  const lines = [
    `Principal ID:    ${detail.principalId}`,
    `Type:            ${detail.principalType}`,
    `Status:          ${detail.status}`,
    `Email:           ${detail.email ?? "(none)"}`,
    `Has Token:       ${detail.hasToken ? "yes" : "no"}`,
    `Created:         ${detail.createdAt}`,
    `Expires:         ${detail.expiresAt ?? "(never)"}`,
    detail.revokedAt ? `Revoked:         ${detail.revokedAt}` : null,
    "",
    "Namespace Rules:",
  ].filter((l) => l !== null);

  if (detail.namespaceRules.length === 0) {
    lines.push("  (none)");
  } else {
    for (let i = 0; i < detail.namespaceRules.length; i++) {
      const r = detail.namespaceRules[i];
      lines.push(`  ${i + 1}. ${r.pattern}  →  ${r.permissions}`);
    }
  }

  if (detail.oauthClients.length > 0) {
    lines.push("");
    lines.push("OAuth Clients:");
    for (const c of detail.oauthClients) {
      const status = c.revokedAt ? " (revoked)" : "";
      lines.push(`  - ${c.oauthClientId}  mapped: ${c.mappedAt}  by: ${c.mappedBy}${status}`);
    }
  }

  return lines.join("\n");
}

function formatTestResult(result: TestAccessResult): string {
  const lines = [
    `Principal:   ${result.principalId}`,
    `Namespace:   ${result.namespace}`,
    `Status:      ${result.status}`,
    `Can Read:    ${result.canRead ? "yes" : "no"}`,
    `Can Write:   ${result.canWrite ? "yes" : "no"}`,
    "",
    "Matching Rules:",
  ];

  if (result.matchingRules.length === 0) {
    lines.push("  (none)");
  } else {
    for (const r of result.matchingRules) {
      lines.push(`  - ${r.pattern}  →  ${r.permissions}`);
    }
  }

  return lines.join("\n");
}

function formatClassificationFloors(floors: ClassificationFloorSummary[]): string {
  const headers = ["PATTERN", "MIN CLASSIFICATION", "UPDATED"];
  const rows = floors.map((floor) => [
    floor.namespacePattern,
    floor.minClassification,
    floor.updatedAt,
  ]);
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => row[index].length)),
  );
  return formatTable(headers, rows, widths);
}

function formatClassificationAudit(items: ClassificationAuditItem[]): string {
  const headers = ["NAMESPACE", "KEY", "TYPE", "CLASSIFICATION", "FLOOR"];
  const rows = items.map((item) => [
    item.namespace,
    item.key ?? "(log)",
    item.entryType,
    item.classification,
    item.namespaceFloor,
  ]);
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => row[index].length)),
  );
  return formatTable(headers, rows, widths);
}

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

interface ParsedArgs {
  dbPath?: string;
  json: boolean;
  tokenStdout: boolean;
  init: boolean;
  help: boolean;
  force: boolean;
  resource: string | undefined;
  command: string | undefined;
  positionals: string[];
  flags: Map<string, string>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2);
  let dbPath: string | undefined;
  let json = false;
  let tokenStdout = false;
  let init = false;
  let help = false;
  let force = false;
  const flags = new Map<string, string>();
  const positionals: string[] = [];

  const flagsWithValues = new Set([
    "--db",
    "--type",
    "--rules",
    "--email",
    "--expires-at",
    "--profile",
    "--principal",
    "--scope",
    "--grace-hours",
    "--old-key-file",
    "--new-key-file",
    "--days",
  ]);

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--token-stdout") {
      tokenStdout = true;
    } else if (arg === "--init") {
      init = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--dry-run") {
      flags.set("--dry-run", "true");
    } else if (arg === "--purge") {
      flags.set("--purge", "true");
    } else if (arg === "--confirm") {
      flags.set("--confirm", "true");
    } else if (flagsWithValues.has(arg)) {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`Missing value for ${arg}`);
      }
      if (arg === "--db") {
        if (next.trim() === "") throw new Error("--db requires a non-empty path");
        dbPath = next;
      } else {
        flags.set(arg, next);
      }
      i++;
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  return {
    dbPath,
    json,
    tokenStdout,
    init,
    help,
    force,
    resource: positionals[0],
    command: positionals[1],
    positionals: positionals.slice(2),
    flags,
  };
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

const USAGE = `munin-admin — Manage principals in the munin-memory MCP server.

Usage:
  munin-admin principals list
  munin-admin principals show <principal-id>
  munin-admin principals add <principal-id> --type <type> --rules <json|@file> [--email <email>] [--profile <name>]
      profiles: freelancer | researcher | household | personal-knowledge (seeds personal conventions + dashboard config)
  munin-admin principals revoke <principal-id>
  munin-admin principals update <principal-id> [--rules ...] [--email ...] [--expires-at ...]
  munin-admin principals rotate-token <principal-id>
  munin-admin principals test <principal-id> <namespace>
  munin-admin classification list-floors
  munin-admin classification set-floor <namespace-pattern> <classification>
  munin-admin classification audit [namespace-prefix]
  munin-admin analytics overwrites [--days <n>]
      How often state entries are replaced without compare-and-swap when another
      writer made the replaced version. Counts per namespace root; default 30 days.
  munin-admin doctor run
      Write, read back and search for a random phrase as every active principal, then
      undo it. Names the first step that fails; exit 1 on failure. Semantic search is
      only covered by the running server's own self-test.
  munin-admin testing purge [testing/<name>] [--confirm]
      Delete state entries and logs below testing/ (or one subtree of it). Without
      --confirm it only lists what would go. Other namespaces are refused.
  munin-admin oauth-clients list [--principal <principal-id>]
  munin-admin oauth-clients remove <oauth-client-id> [--purge]
  munin-admin oauth-clients clear <principal-id>
  munin-admin oauth-clients rewrap-secrets [--dry-run] [--old-key-file <path>] [--new-key-file <path>]
      Re-encrypt stored client secrets under a new wrap key. Keys come from
      MUNIN_OAUTH_WRAP_KEY_OLD / MUNIN_OAUTH_WRAP_KEY_NEW or 0600 key files; never argv.
  munin-admin bearer list [--scope <owner|dpa|consumer>]
  munin-admin bearer rotate [--scope <owner|dpa|consumer>] [--grace-hours <n>]
  (add / rotate-token / bearer rotate) --token-stdout   print ONLY the token on stdout, for piping into a consumer installer; refuses a TTY and --json; exit 3 = token not delivered
  munin-admin bearer revoke <key-id>

Global flags:
  --db <path>     Database path. Precedence: --db > MUNIN_MEMORY_DB_PATH
                  env var > ~/.munin-memory/memory.db (default).
  --json          Machine-readable JSON output
  --init          Allow creating a new DB if it doesn't exist
  --force         Required for --type owner
  --help          Show this help`;

// ---------------------------------------------------------------------------
// Command handlers
// ---------------------------------------------------------------------------

export function openDb(dbPath: string | undefined, init: boolean, readOnly = false): Database.Database {
  const resolved = resolveDbPath(dbPath);
  if (readOnly) {
    // Dry runs must not migrate, switch journal mode or fix permissions. Like
    // any SQLite reader of a WAL database, the connection may still create or
    // touch the -wal/-shm sidecar files; the database file itself is not written.
    return new Database(resolved, { readonly: true, fileMustExist: true });
  }
  if (!init && !existsSync(resolved)) {
    throw new Error(
      `Database not found: ${resolved}\nUse --init to create a new database, or --db to specify a different path.`,
    );
  }
  return initDatabase(dbPath);
}

function handleList(
  db: Database.Database,
  jsonOutput: boolean,
): void {
  const principals = listPrincipals(db);

  if (jsonOutput) {
    console.log(JSON.stringify(principals, null, 2));
    return;
  }

  if (principals.length === 0) {
    console.log("No principals found.");
    return;
  }

  const headers = ["PRINCIPAL ID", "TYPE", "EMAIL", "RULES", "STATUS", "CREATED"];
  const rows = principals.map((p) => [
    p.principalId,
    p.principalType,
    p.email ?? "",
    `${p.rulesCount} rule${p.rulesCount !== 1 ? "s" : ""}`,
    p.status,
    p.createdAt,
  ]);
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => r[i].length)),
  );
  console.log(formatTable(headers, rows, widths));
}

function handleShow(
  db: Database.Database,
  principalId: string,
  jsonOutput: boolean,
): void {
  const detail = showPrincipal(db, principalId);
  if (!detail) {
    if (jsonOutput) {
      console.log(JSON.stringify({ error: "not_found", principalId }));
    } else {
      console.error(`Principal not found: ${principalId}`);
    }
    process.exit(1);
  }

  if (jsonOutput) {
    console.log(JSON.stringify(detail, null, 2));
  } else {
    console.log(formatDetail(detail));
  }
}

function handleAdd(
  db: Database.Database,
  principalId: string,
  flags: Map<string, string>,
  force: boolean,
  jsonOutput: boolean,
  tokenStdout = false,
): void {
  if (tokenStdout) assertTokenStdoutSafe(jsonOutput, flags.get("--type"));
  const typeStr = flags.get("--type");
  if (!typeStr) {
    throw new Error("Missing required flag: --type");
  }

  const rulesStr = flags.get("--rules");
  if (!rulesStr) {
    throw new Error("Missing required flag: --rules");
  }

  const rules = parseRules(rulesStr);
  const expiresAt = flags.get("--expires-at");
  const email = flags.get("--email");
  const profile = flags.get("--profile");

  const result = addPrincipal(db, {
    principalId,
    principalType: typeStr as PrincipalType,
    rules,
    email,
    expiresAt,
    profile,
    force,
  });

  if (tokenStdout) {
    console.error(`Created principal: ${result.principalId} (type: ${result.principalType})`);
    if (!result.token) {
      throw new Error("No token issued for this principal.");
    }
    writeTokenOnly(
      result.token,
      `The principal exists; recover with: munin-admin principals rotate-token ${result.principalId} --token-stdout`,
    );
    return;
  }

  if (jsonOutput) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Created principal: ${result.principalId} (type: ${result.principalType})`);
    if (result.seeded) {
      console.log(
        `Seeded "${result.seeded.profile}" profile → ${result.seeded.conventions} (conventions + config)`,
      );
    }
    if (result.token) {
      console.error(
        `\nService token (shown once, store securely):\n  ${result.token}\n`,
      );
    }
  }
}

function handleRevoke(
  db: Database.Database,
  principalId: string,
  jsonOutput: boolean,
): void {
  const success = revokePrincipal(db, principalId);

  if (jsonOutput) {
    console.log(JSON.stringify({ principalId, revoked: success }));
  } else if (success) {
    console.log(`Revoked principal: ${principalId}`);
  } else {
    console.error(
      `Could not revoke: ${principalId} (not found or already revoked)`,
    );
    process.exit(1);
  }
}

function handleUpdate(
  db: Database.Database,
  principalId: string,
  flags: Map<string, string>,
  jsonOutput: boolean,
): void {
  const opts: UpdatePrincipalOpts = {};

  const rulesStr = flags.get("--rules");
  if (rulesStr) {
    opts.rules = parseRules(rulesStr);
  }

  const email = flags.get("--email");
  if (email !== undefined) {
    opts.email = email === "" ? null : email;
  }

  const expiresAt = flags.get("--expires-at");
  if (expiresAt !== undefined) {
    opts.expiresAt = expiresAt === "" ? null : expiresAt;
  }

  const success = updatePrincipal(db, principalId, opts);

  if (jsonOutput) {
    console.log(JSON.stringify({ principalId, updated: success }));
  } else if (success) {
    console.log(`Updated principal: ${principalId}`);
  } else {
    console.error(
      `Could not update: ${principalId} (not found or revoked)`,
    );
    process.exit(1);
  }
}

/**
 * --token-stdout: the secret is the ONLY thing written to stdout, so it can be
 * piped straight into a consumer's stdin installer. It must never reach argv,
 * a terminal or scrollback, so the check runs BEFORE any mutation.
 */
export function assertTokenStdoutSafe(jsonOutput: boolean, principalType?: string): void {
  if (principalType !== undefined && principalType !== "agent") {
    throw new Error(
      "--token-stdout with `principals add` requires --type agent (only agent principals receive a token).",
    );
  }
  if (jsonOutput) {
    throw new Error("--token-stdout cannot be combined with --json.");
  }
  if (process.stdout.isTTY) {
    throw new Error(
      "--token-stdout refuses to print to a terminal. Pipe stdout to the consumer's installer (e.g. `| ssh host installer`).",
    );
  }
}

const EXIT_TOKEN_NOT_DELIVERED = 3;

/**
 * Synchronous write so a failed pipe is detected while we still own the exit
 * code. The mutation has already committed: on failure say so loudly and give
 * the recovery path rather than silently losing the printed-once secret.
 */
export function writeTokenOnly(token: string, recovery: string, fd = 1): void {
  try {
    writeSync(fd, `${token}\n`);
  } catch {
    console.error(
      `TOKEN NOT DELIVERED: the credential was changed but could not be written to stdout. ${recovery}`,
    );
    process.exitCode = EXIT_TOKEN_NOT_DELIVERED;
    throw new TokenNotDeliveredError();
  }
}

export class TokenNotDeliveredError extends Error {
  constructor() {
    super("token not delivered");
  }
}

function handleRotateToken(
  db: Database.Database,
  principalId: string,
  jsonOutput: boolean,
  tokenStdout = false,
): void {
  if (tokenStdout) assertTokenStdoutSafe(jsonOutput);
  const result = rotateToken(db, principalId);

  if (!result) {
    if (jsonOutput) {
      console.log(JSON.stringify({ error: "not_found", principalId }));
    } else {
      console.error(`Principal not found: ${principalId}`);
    }
    process.exit(1);
  }

  if (tokenStdout) {
    console.error(`Token rotated for: ${result.principalId}`);
    writeTokenOnly(
      result.token,
      `The old token is already invalid; re-run: munin-admin principals rotate-token ${result.principalId} --token-stdout`,
    );
    return;
  }

  if (jsonOutput) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Token rotated for: ${result.principalId}`);
    console.error(
      `\nNew service token (shown once, store securely):\n  ${result.token}\n`,
    );
  }
}

function handleTest(
  db: Database.Database,
  principalId: string,
  namespace: string,
  jsonOutput: boolean,
): void {
  const result = testPrincipalAccess(db, principalId, namespace);

  if (!result) {
    if (jsonOutput) {
      console.log(JSON.stringify({ error: "not_found", principalId }));
    } else {
      console.error(`Principal not found: ${principalId}`);
    }
    process.exit(1);
  }

  if (jsonOutput) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatTestResult(result));
  }
}

// ---------------------------------------------------------------------------
// OAuth client management functions (exported for testing)
// ---------------------------------------------------------------------------

export function listOAuthClients(
  db: Database.Database,
  principalId?: string,
): OAuthClientMapping[] {
  let rows: OAuthClientMappingRow[];
  if (principalId) {
    rows = db
      .prepare(
        `SELECT oauth_client_id, mapped_at, mapped_by, revoked_at, last_used_at
         FROM principal_oauth_clients WHERE principal_id = ? ORDER BY mapped_at DESC`,
      )
      .all(principalId) as OAuthClientMappingRow[];
  } else {
    rows = db
      .prepare(
        `SELECT poc.oauth_client_id, poc.mapped_at, poc.mapped_by, poc.revoked_at, poc.last_used_at
         FROM principal_oauth_clients poc ORDER BY poc.mapped_at DESC`,
      )
      .all() as OAuthClientMappingRow[];
  }

  return rows.map((m) => ({
    oauthClientId: m.oauth_client_id,
    mappedAt: m.mapped_at,
    mappedBy: m.mapped_by,
    revokedAt: m.revoked_at,
    lastUsedAt: m.last_used_at,
  }));
}

export interface RemoveOAuthClientResult {
  /** True when a mapping, token, or authorization code was actually affected. */
  removed: boolean;
  mappingsRemoved: number;
  tokensRevoked: number;
  codesInvalidated: number;
  /** With `purge`: the stored client registration (and its wrapped secret) was deleted. */
  clientRowDeleted?: boolean;
}

export function removeOAuthClient(
  db: Database.Database,
  oauthClientId: string,
  options: { purge?: boolean } = {},
): RemoveOAuthClientResult {
  const txn = db.transaction((): RemoveOAuthClientResult => {
    // Revoke all tokens for this client
    const tokens = db
      .prepare(
        "UPDATE oauth_tokens SET revoked = 1 WHERE client_id = ? AND revoked = 0",
      )
      .run(oauthClientId);

    // Invalidate approved-but-unredeemed authorization codes so they cannot
    // be exchanged for fresh tokens after the client is removed.
    const codes = db
      .prepare(
        "UPDATE oauth_auth_codes SET used = 1 WHERE client_id = ? AND used = 0",
      )
      .run(oauthClientId);

    const mappings = db
      .prepare("DELETE FROM principal_oauth_clients WHERE oauth_client_id = ?")
      .run(oauthClientId);

    // --purge: delete the registration itself, so a client whose secret is
    // wrapped under a lost key no longer blocks `rewrap-secrets`. Tokens and
    // codes cascade with it (they were revoked/invalidated above for the audit).
    let clientRowDeleted = false;
    if (options.purge) {
      clientRowDeleted = db.prepare("DELETE FROM oauth_clients WHERE client_id = ?").run(oauthClientId).changes > 0;
    }

    const removed = mappings.changes > 0 || tokens.changes > 0 || codes.changes > 0 || clientRowDeleted;
    if (removed) {
      auditLog(
        db,
        options.purge ? "oauth_client_purge" : "oauth_client_remove",
        oauthClientId,
        `${mappings.changes} mapping(s) removed, ${tokens.changes} token(s) revoked, ${codes.changes} authorization code(s) invalidated` +
          (options.purge ? `, client registration ${clientRowDeleted ? "deleted" : "not found"}` : ""),
      );
    }

    return {
      removed,
      mappingsRemoved: mappings.changes,
      tokensRevoked: tokens.changes,
      codesInvalidated: codes.changes,
      ...(options.purge ? { clientRowDeleted } : {}),
    };
  });

  // IMMEDIATE: serialize with in-flight token exchanges from the server process.
  return txn.immediate();
}

export interface ClearOAuthClientsResult {
  mappingsRemoved: number;
  tokensRevoked: number;
  codesInvalidated: number;
}

export function clearOAuthClients(
  db: Database.Database,
  principalId: string,
): ClearOAuthClientsResult {
  const txn = db.transaction((): ClearOAuthClientsResult => {
    // Revoke every token bound to this principal, whether or not a
    // principal<->client mapping exists (a client already mapped to another
    // principal still issues tokens bound to later approvers). Legacy tokens
    // without a bound principal are attributed through the mapping instead.
    const tokens = db
      .prepare(
        `UPDATE oauth_tokens SET revoked = 1
         WHERE revoked = 0
           AND (principal_id = ?
                OR (principal_id IS NULL AND client_id IN (
                      SELECT oauth_client_id FROM principal_oauth_clients WHERE principal_id = ?)))`,
      )
      .run(principalId, principalId);

    // Invalidate this principal's approved-but-unredeemed authorization codes.
    const codes = db
      .prepare(
        `UPDATE oauth_auth_codes SET used = 1
         WHERE used = 0
           AND (principal_id = ?
                OR (principal_id IS NULL AND client_id IN (
                      SELECT oauth_client_id FROM principal_oauth_clients WHERE principal_id = ?)))`,
      )
      .run(principalId, principalId);

    const mappings = db
      .prepare("DELETE FROM principal_oauth_clients WHERE principal_id = ?")
      .run(principalId);

    if (mappings.changes > 0 || tokens.changes > 0 || codes.changes > 0) {
      auditLog(
        db,
        "oauth_clients_clear",
        principalId,
        `${mappings.changes} mapping(s) removed, ${tokens.changes} token(s) revoked, ${codes.changes} authorization code(s) invalidated`,
      );
    }

    return {
      mappingsRemoved: mappings.changes,
      tokensRevoked: tokens.changes,
      codesInvalidated: codes.changes,
    };
  });

  // IMMEDIATE: serialize with in-flight token exchanges from the server process.
  return txn.immediate();
}

function handleOAuthClientsList(
  db: Database.Database,
  flags: Map<string, string>,
  jsonOutput: boolean,
): void {
  const principalId = flags.get("--principal");
  const clients = listOAuthClients(db, principalId);

  if (jsonOutput) {
    console.log(JSON.stringify(clients, null, 2));
    return;
  }

  if (clients.length === 0) {
    console.log("No OAuth client mappings found.");
    return;
  }

  const headers = ["OAUTH CLIENT ID", "MAPPED AT", "MAPPED BY", "STATUS"];
  const rows = clients.map((c) => [
    c.oauthClientId,
    c.mappedAt,
    c.mappedBy,
    c.revokedAt ? "revoked" : "active",
  ]);
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => r[i].length)),
  );
  console.log(formatTable(headers, rows, widths));
}

export function handleOAuthClientsRemove(
  db: Database.Database,
  oauthClientId: string,
  jsonOutput: boolean,
  purge = false,
): void {
  const result = removeOAuthClient(db, oauthClientId, { purge });

  if (jsonOutput) {
    console.log(
      JSON.stringify({
        oauthClientId,
        removed: result.removed,
        mappingsRemoved: result.mappingsRemoved,
        tokensRevoked: result.tokensRevoked,
        codesInvalidated: result.codesInvalidated,
        ...(purge ? { clientRowDeleted: result.clientRowDeleted } : {}),
      }),
    );
  } else if (result.removed) {
    console.log(
      `Removed OAuth client ${oauthClientId}: ${result.mappingsRemoved} mapping(s) removed, ` +
        `${result.tokensRevoked} token(s) revoked, ${result.codesInvalidated} authorization code(s) invalidated` +
        (purge ? `, registration ${result.clientRowDeleted ? "deleted" : "not found"}` : ""),
    );
  } else {
    console.error(`OAuth client has no mappings, tokens, or authorization codes: ${oauthClientId}`);
    process.exit(1);
  }
}

/**
 * Read wrap-key material without changing its bytes beyond what the server does.
 * The server trims MUNIN_OAUTH_CLIENT_SECRET_KEY but uses a MUNIN_API_KEY
 * fallback exactly as given, so the OLD key (often that fallback) is used
 * byte-exact; only a single trailing newline from a key file is dropped. The
 * NEW key becomes MUNIN_OAUTH_CLIENT_SECRET_KEY, so it is trimmed like the
 * server will trim it.
 */
function readWrapKeyMaterial(filePath: string | undefined, envName: string, mode: "exact" | "trim"): string {
  let value: string | undefined;
  if (filePath) {
    // Open first, then fstat the descriptor, so the checks and the read refer to
    // the same file (no check-then-use race). O_NOFOLLOW rejects symlinks.
    const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error(`Key file is not a regular file: ${filePath}`);
      if ((st.mode & 0o077) !== 0) {
        throw new Error(`Key file must not be group/other accessible (chmod 600): ${filePath}`);
      }
      value = readFileSync(fd, "utf-8");
    } finally {
      closeSync(fd);
    }
  } else {
    value = process.env[envName];
  }
  if (value !== undefined && filePath) value = value.replace(/\r?\n$/, "");
  if (value !== undefined && mode === "trim") value = value.trim();
  // Exact mode mirrors the server, which accepts any non-empty legacy key
  // (even whitespace-only); trim mode has already trimmed.
  if (!value) {
    throw new Error(`Missing key: set ${envName} or pass the matching --*-key-file option.`);
  }
  return value;
}

export function handleOAuthClientsRewrap(
  db: Database.Database,
  flags: Map<string, string>,
  jsonOutput: boolean,
): void {
  const oldFile = flags.get("--old-key-file");
  const newFile = flags.get("--new-key-file");
  const dryRun = flags.get("--dry-run") === "true";
  const oldKey = deriveClientSecretWrapKey(readWrapKeyMaterial(oldFile, "MUNIN_OAUTH_WRAP_KEY_OLD", "exact"));
  const newKey = deriveClientSecretWrapKey(readWrapKeyMaterial(newFile, "MUNIN_OAUTH_WRAP_KEY_NEW", "trim"));
  const result = rewrapClientSecrets(db, oldKey, newKey, {
    dryRun,
    audit: (r) =>
      auditLog(db, "oauth_wrap_key_rewrap", "oauth-clients", JSON.stringify({
        total: r.total,
        rewrapped: r.rewrapped,
        already_on_new_key: r.alreadyOnNewKey,
      })),
  });
  if (result.rewrapped === 0 && result.alreadyOnNewKey > 0) {
    console.error(
      "Warning: every secret already decrypts under the NEW key and none under the old one. " +
        "If this is the first run, the old/new key files are probably swapped; do NOT switch the service key.",
    );
  }
  if (result.total === 0) {
    console.error(
      "Warning: 0 confidential client secrets found. If you expected some, you are probably pointing at the wrong database (use --db <path>).",
    );
  }
  if (jsonOutput) {
    console.log(JSON.stringify(result));
  } else {
    console.log(
      `${dryRun ? "[dry-run] " : ""}Client secrets: ${result.total} total, ${result.rewrapped} ` +
        `${dryRun ? "would be " : ""}re-wrapped, ${result.alreadyOnNewKey} already on new key, ` +
        `${result.plaintextSkipped} plaintext skipped.`,
    );
  }
}

export function handleOAuthClientsClear(
  db: Database.Database,
  principalId: string,
  jsonOutput: boolean,
): void {
  const result = clearOAuthClients(db, principalId);

  if (jsonOutput) {
    console.log(
      JSON.stringify({
        principalId,
        removed: result.mappingsRemoved,
        tokensRevoked: result.tokensRevoked,
        codesInvalidated: result.codesInvalidated,
      }),
    );
  } else if (
    result.mappingsRemoved > 0 ||
    result.tokensRevoked > 0 ||
    result.codesInvalidated > 0
  ) {
    console.log(
      `Cleared ${result.mappingsRemoved} OAuth client mapping(s) for ${principalId}: ` +
        `${result.tokensRevoked} token(s) revoked, ${result.codesInvalidated} authorization code(s) invalidated`,
    );
  } else {
    console.log(`No OAuth client mappings, tokens, or authorization codes found for ${principalId}`);
  }
}

function handleClassificationListFloors(
  db: Database.Database,
  jsonOutput: boolean,
): void {
  const floors = listClassificationFloors(db);
  if (jsonOutput) {
    console.log(JSON.stringify(floors, null, 2));
    return;
  }
  if (floors.length === 0) {
    console.log("No classification floors found.");
    return;
  }
  console.log(formatClassificationFloors(floors));
}

function handleClassificationSetFloor(
  db: Database.Database,
  namespacePattern: string,
  classification: string,
  jsonOutput: boolean,
): void {
  const result = setClassificationFloor(db, namespacePattern, parseClassification(classification));
  if (jsonOutput) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Set ${result.namespacePattern} -> ${result.minClassification}`);
}

function handleClassificationAudit(
  db: Database.Database,
  namespace: string | undefined,
  jsonOutput: boolean,
): void {
  const items = auditClassification(db, namespace);
  if (jsonOutput) {
    console.log(JSON.stringify(items, null, 2));
    return;
  }
  if (items.length === 0) {
    console.log("No entries below their namespace floor.");
    return;
  }
  console.log(formatClassificationAudit(items));
}

function handleOverwriteReport(db: Database.Database, days: number, jsonOutput: boolean): void {
  const report = buildOverwriteReport(db, days);
  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`State updates from ${report.since} to ${report.until}`);
  if (report.rows.length === 0) {
    console.log("No updates with recorded write preconditions in this period.");
    return;
  }
  const headers = ["NAMESPACE", "KEY", "UPDATES", "WITHOUT CAS", "OTHER PRINCIPAL", "OTHER SESSION", "PREVIOUS UNKNOWN", "MEDIAN AGE (S)"];
  const rows = report.rows.map((row) => [
    `${row.namespace_root}/*`,
    row.status_key ? "status" : "other",
    ...[
      row.updates, row.without_cas, row.replaced_other_principal, row.replaced_other_session,
      row.previous_writer_unknown, row.median_replaced_age_seconds ?? "-",
    ].map(String),
  ]);
  console.log(formatTable(headers, rows, headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)))));
}

function handleBearerList(
  db: Database.Database,
  flags: Map<string, string>,
  json: boolean,
): void {
  const scope = flags.get("--scope") as BearerScope | undefined;
  const tokens = listBearerTokens(db, scope);
  if (json) {
    console.log(JSON.stringify(tokens, null, 2));
    return;
  }
  if (tokens.length === 0) {
    console.log("No DB-managed bearer tokens found.");
    return;
  }
  for (const t of tokens) {
    const expiry = t.expiresAt ? ` expires=${t.expiresAt}` : "";
    const revoked = t.revokedAt ? ` revoked=${t.revokedAt}` : "";
    console.log(`${t.id}  scope=${t.scope}  status=${t.status}  created=${t.createdAt}${expiry}${revoked}`);
  }
}

function handleBearerRotate(
  db: Database.Database,
  flags: Map<string, string>,
  json: boolean,
  tokenStdout = false,
): void {
  if (tokenStdout) assertTokenStdoutSafe(json);
  const scope = (flags.get("--scope") ?? "owner") as BearerScope;
  if (!["owner", "dpa", "consumer"].includes(scope)) {
    throw new Error(`Invalid scope "${scope}". Must be: owner, dpa, consumer`);
  }
  const graceHoursStr = flags.get("--grace-hours");
  const graceHours = graceHoursStr !== undefined ? parseInt(graceHoursStr, 10) : 24;
  if (isNaN(graceHours) || graceHours < 0) {
    throw new Error("--grace-hours must be a non-negative integer");
  }

  const result = rotateBearerToken(db, scope, graceHours);

  if (tokenStdout) {
    console.error(
      `Rotated bearer (scope=${result.scope}, id=${result.id}); retiring key ${result.retiringKeyId ?? "none"} valid until ${result.retiringExpiresAt ?? "n/a"}.`,
    );
    writeTokenOnly(
      result.token,
      `The new bearer ${result.id} exists but its value was lost; revoke it (munin-admin bearer revoke ${result.id}) and rotate again. The retiring key stays valid until the grace window ends.`,
    );
    return;
  }

  if (json) {
    console.log(
      JSON.stringify({
        id: result.id,
        token: result.token,
        scope: result.scope,
        retiringKeyId: result.retiringKeyId,
        retiringExpiresAt: result.retiringExpiresAt,
      }),
    );
    return;
  }

  console.log(`New bearer token (scope=${result.scope}):`);
  console.log(`  ID:    ${result.id}`);
  console.log(`  Token: ${result.token}`);
  console.log("");
  console.log("Store this token in your credentials file or MCP client config.");
  console.log("It will NOT be shown again.");
  if (result.retiringKeyId) {
    console.log("");
    console.log(`Previous token (${result.retiringKeyId}) is now retiring.`);
    console.log(`It will stop working after: ${result.retiringExpiresAt}`);
  }
}

function handleBearerRevoke(
  db: Database.Database,
  keyId: string,
  json: boolean,
): void {
  const ok = revokeBearerToken(db, keyId);
  if (json) {
    console.log(JSON.stringify({ revoked: ok, keyId }));
    return;
  }
  if (!ok) {
    throw new Error(`Bearer token not found or already revoked: ${keyId}`);
  }
  console.log(`Revoked: ${keyId}`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const VALID_RESOURCES = new Set(["principals", "oauth-clients", "classification", "bearer", "analytics", "doctor", "testing"]);

const RESOURCE_COMMANDS: Record<string, string> = {
  "oauth-clients": "list, remove, clear, rewrap-secrets",
  "classification": "list-floors, set-floor, audit",
  "bearer": "list, rotate, revoke",
  "analytics": "overwrites",
  "doctor": "run",
  "testing": "purge",
  "principals": "list, show, add, revoke, update, rotate-token, test",
};

function validateResourceAndCommand(parsed: ParsedArgs): void {
  if (!VALID_RESOURCES.has(parsed.resource ?? "")) {
    if (!parsed.resource) {
      console.error("Missing resource. Expected: munin-admin principals|classification|oauth-clients|bearer|analytics|doctor|testing <command>");
    } else {
      console.error(`Unknown resource: ${parsed.resource}. Expected: principals, classification, oauth-clients, bearer, analytics, doctor, or testing`);
    }
    console.error("\nRun 'munin-admin --help' for usage.");
    process.exit(1);
  }

  if (!parsed.command) {
    const cmds = RESOURCE_COMMANDS[parsed.resource!];
    console.error(`Missing command. Expected: ${cmds}`);
    console.error("\nRun 'munin-admin --help' for usage.");
    process.exit(1);
  }
}

function dispatchOAuthClients(
  db: Database.Database,
  parsed: ParsedArgs,
): void {
  const pid = parsed.positionals[0];
  switch (parsed.command) {
    case "list":
      handleOAuthClientsList(db, parsed.flags, parsed.json);
      break;
    case "remove":
      if (!pid) throw new Error("Missing <oauth-client-id> argument.");
      handleOAuthClientsRemove(db, pid, parsed.json, parsed.flags.get("--purge") === "true");
      break;
    case "clear":
      if (!pid) throw new Error("Missing <principal-id> argument.");
      handleOAuthClientsClear(db, pid, parsed.json);
      break;
    case "rewrap-secrets":
      handleOAuthClientsRewrap(db, parsed.flags, parsed.json);
      break;
    default:
      console.error(`Unknown oauth-clients command: ${parsed.command}`);
      console.error("\nRun 'munin-admin --help' for usage.");
      process.exit(1);
  }
}

function dispatchBearer(
  db: Database.Database,
  parsed: ParsedArgs,
): void {
  switch (parsed.command) {
    case "list":
      handleBearerList(db, parsed.flags, parsed.json);
      break;
    case "rotate":
      handleBearerRotate(db, parsed.flags, parsed.json, parsed.tokenStdout);
      break;
    case "revoke": {
      const keyId = parsed.positionals[0];
      if (!keyId) throw new Error("Missing <key-id> argument.");
      handleBearerRevoke(db, keyId, parsed.json);
      break;
    }
    default:
      console.error(`Unknown bearer command: ${parsed.command}`);
      console.error("\nRun 'munin-admin --help' for usage.");
      process.exit(1);
  }
}

function dispatchClassification(
  db: Database.Database,
  parsed: ParsedArgs,
): void {
  const arg1 = parsed.positionals[0];
  const arg2 = parsed.positionals[1];
  switch (parsed.command) {
    case "list-floors":
      handleClassificationListFloors(db, parsed.json);
      break;
    case "set-floor":
      if (!arg1) throw new Error("Missing <namespace-pattern> argument.");
      if (!arg2) throw new Error("Missing <classification> argument.");
      handleClassificationSetFloor(db, arg1, arg2, parsed.json);
      break;
    case "audit":
      handleClassificationAudit(db, arg1, parsed.json);
      break;
    default:
      console.error(`Unknown classification command: ${parsed.command}`);
      console.error("\nRun 'munin-admin --help' for usage.");
      process.exit(1);
  }
}

function dispatchAnalytics(
  db: Database.Database,
  parsed: ParsedArgs,
): void {
  if (parsed.command !== "overwrites") {
    console.error(`Unknown analytics command: ${parsed.command}`);
    console.error("\nRun 'munin-admin --help' for usage.");
    process.exit(1);
  }
  const days = Number(parsed.flags.get("--days") ?? "30");
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error("--days must be a whole number from 1 to 3650.");
  handleOverwriteReport(db, days, parsed.json);
}

function dispatchDoctor(db: Database.Database, parsed: ParsedArgs): void {
  if (parsed.command !== "run") {
    console.error(`Unknown doctor command: ${parsed.command}`);
    console.error("\nRun 'munin-admin --help' for usage.");
    process.exit(1);
  }
  const report = runDoctorChecks(db);
  if (parsed.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const probe of report.probes) {
      const blocked = probe.blocked_by_classification.length > 0
        ? `; blocked by classification: ${probe.blocked_by_classification.join(", ")}`
        : "";
      console.log(`${probe.outcome.toUpperCase()}  ${probe.principal_id} (${probe.access}), ${probe.namespaces_tested} namespace(s) tested${blocked}`);
    }
    for (const failure of report.failures) console.log(`\n${describeDoctorFailure(failure)}`);
  }
  // Not process.exit: the caller still closes the database.
  if (report.status !== "pass") process.exitCode = 1;
}

function dispatchTesting(db: Database.Database, parsed: ParsedArgs): void {
  if (parsed.command !== "purge") {
    console.error(`Unknown testing command: ${parsed.command}`);
    console.error("\nRun 'munin-admin --help' for usage.");
    process.exit(1);
  }
  if (parsed.positionals.length > 1) throw new Error("testing purge takes at most one namespace.");
  const result = purgeTestingNamespaces(db, parsed.positionals[0], parsed.flags.has("--confirm"));
  // Not process.exit: the caller still closes the database.
  if (result.deleted && result.skipped.length > 0) process.exitCode = 1;
  if (parsed.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  for (const row of result.namespaces) {
    console.log(`${result.deleted ? "Deleted" : "Would delete"} ${row.namespace}: ${row.state_entries} state, ${row.logs} log`);
  }
  for (const row of result.skipped) console.log(`Skipped ${row.namespace}: ${row.reason}`);
  if (result.namespaces.length === 0 && result.skipped.length === 0) console.log("Nothing to delete.");
  else if (!result.deleted) console.log("\nNothing was deleted. Repeat with --confirm to delete.");
}

function dispatchPrincipals(
  db: Database.Database,
  parsed: ParsedArgs,
): void {
  const pid = parsed.positionals[0];
  switch (parsed.command) {
    case "list":
      handleList(db, parsed.json);
      break;

    case "show":
      if (!pid) throw new Error("Missing <principal-id> argument.");
      handleShow(db, pid, parsed.json);
      break;

    case "add":
      if (!pid) throw new Error("Missing <principal-id> argument.");
      handleAdd(db, pid, parsed.flags, parsed.force, parsed.json, parsed.tokenStdout);
      break;

    case "revoke":
      if (!pid) throw new Error("Missing <principal-id> argument.");
      handleRevoke(db, pid, parsed.json);
      break;

    case "update":
      if (!pid) throw new Error("Missing <principal-id> argument.");
      handleUpdate(db, pid, parsed.flags, parsed.json);
      break;

    case "rotate-token":
      if (!pid) throw new Error("Missing <principal-id> argument.");
      handleRotateToken(db, pid, parsed.json, parsed.tokenStdout);
      break;

    case "test": {
      if (!pid) throw new Error("Missing <principal-id> argument.");
      const ns = parsed.positionals[1];
      if (!ns) throw new Error("Missing <namespace> argument.");
      handleTest(db, pid, ns, parsed.json);
      break;
    }

    default:
      console.error(`Unknown command: ${parsed.command}`);
      console.error("\nRun 'munin-admin --help' for usage.");
      process.exit(1);
  }
}

export function rejectMisplacedDryRun(parsed: ParsedArgs): void {
  if (parsed.flags.has("--confirm") && parsed.resource !== "testing") {
    throw new Error("--confirm is only supported by 'testing purge'.");
  }
  if (parsed.flags.has("--dry-run") && !(parsed.resource === "oauth-clients" && parsed.command === "rewrap-secrets")) {
    throw new Error("--dry-run is only supported by 'oauth-clients rewrap-secrets'.");
  }
  if (parsed.flags.has("--purge") && !(parsed.resource === "oauth-clients" && parsed.command === "remove")) {
    throw new Error("--purge is only supported by 'oauth-clients remove'.");
  }
}

function main(): void {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(process.argv);
  } catch (err: unknown) {
    console.error((err as Error).message);
    console.error("\nRun 'munin-admin --help' for usage.");
    process.exit(1);
  }

  if (parsed.help) {
    console.log(USAGE);
    process.exit(0);
  }

  validateResourceAndCommand(parsed);
  try {
    rejectMisplacedDryRun(parsed);
  } catch (err: unknown) {
    console.error((err as Error).message);
    process.exit(1);
  }

  const tokenStdoutCommands = new Set(["principals add", "principals rotate-token", "bearer rotate"]);
  if (parsed.tokenStdout && !tokenStdoutCommands.has(`${parsed.resource} ${parsed.command}`)) {
    console.error("--token-stdout is only valid with: principals add, principals rotate-token, bearer rotate.");
    process.exit(1);
  }

  let db: Database.Database;
  try {
    const readOnlyDryRun =
      parsed.resource === "oauth-clients" && parsed.command === "rewrap-secrets" && parsed.flags.get("--dry-run") === "true";
    db = openDb(parsed.dbPath, parsed.init, readOnlyDryRun);
  } catch (err: unknown) {
    console.error((err as Error).message);
    process.exit(1);
  }

  try {
    if (parsed.resource === "oauth-clients") {
      dispatchOAuthClients(db, parsed);
    } else if (parsed.resource === "bearer") {
      dispatchBearer(db, parsed);
    } else if (parsed.resource === "classification") {
      dispatchClassification(db, parsed);
    } else if (parsed.resource === "analytics") {
      dispatchAnalytics(db, parsed);
    } else if (parsed.resource === "doctor") {
      dispatchDoctor(db, parsed);
    } else if (parsed.resource === "testing") {
      dispatchTesting(db, parsed);
    } else {
      dispatchPrincipals(db, parsed);
    }
  } catch (err: unknown) {
    if (err instanceof TokenNotDeliveredError) {
      // already reported on stderr; exit code set to EXIT_TOKEN_NOT_DELIVERED
      db.close();
      process.exit(EXIT_TOKEN_NOT_DELIVERED);
    }
    if (parsed.tokenStdout) {
      // stdout is reserved for the token; never write error JSON into a pipe
      console.error(`Error: ${(err as Error).message}`);
    } else if (parsed.json) {
      console.log(JSON.stringify({ error: (err as Error).message }));
    } else {
      console.error(`Error: ${(err as Error).message}`);
    }
    process.exit(1);
  } finally {
    db.close();
  }
}

// ESM main guard — only run main() when invoked as a script, not when imported
const isMain =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  main();
}
