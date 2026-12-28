import { PublicValidationError } from "./internal/public-errors.js";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { randomUUID, createHash, type Hash } from "node:crypto";
import { mkdirSync, chmodSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { homedir } from "node:os";
import type {
  ClassificationLevel,
  CommitmentStatus,
  Entry,
  AuditAction,
  EntryType,
  TrackedStatusRow,
  TransportType,
  ConsolidationMetadata,
  ConsolidationCandidate,
  CrossReference,
} from "./types.js";
import {
  DEFAULT_TRACKED_PATTERNS,
  trackedPatternsToSqlLike,
  compareHybridResults,
} from "./internal/retrieval-shared.js";
import {
  type BareNamespaceMode,
  type NamespaceSelector,
  buildNamespacePrefixRangeFilter,
  buildNamespaceSelectorFilter,
  matchesNamespaceSelectors,
  resolveNamespaceSelectorScope,
} from "./internal/namespace-filter.js";
import { hasQueryProbeLimit, withQueryProbeLimit } from "./internal/query-probe.js";
import { CANONICAL_TRACKED_NEXT_STEP_FINGERPRINT_PREFIX } from "./commitment-status.js";
import { isAnalyticsExcludedNamespace } from "./analytics-scope.js";
import { runMigrations } from "./migrations.js";
import { resolveKnob } from "./profiles.js";
import { redactSecrets, scanForSecrets, validateWriteNamespace } from "./security.js";
import {
  CLASSIFICATION_LEVELS,
  compareClassificationLevels,
  listNamespaceClassificationFloors as listNamespaceClassificationFloorsFromPolicy,
  normalizeStoredClassification,
  parseExplicitClassification,
  resolveNamespaceClassificationFloor,
  resolveNamespaceClassificationFloorFromRows,
  resolveStoredClassification,
  stripClassificationTags,
  syncClassificationTag,
  validateClassificationPattern,
} from "./librarian.js";

let _vecLoaded = false;

/**
 * True for SQLite lock contention (another connection held the lock for longer
 * than busy_timeout), including extended codes such as SQLITE_BUSY_SNAPSHOT.
 * Background work treats this as "try again later", never as fatal (MUNIN-491).
 */
export function isSqliteBusyError(err: unknown): err is { code: string } {
  if (typeof err !== "object" || err === null) return false;
  const { code } = err as { code?: unknown };
  return typeof code === "string" && (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED"));
}

/**
 * Strictly parse an integer from a raw string value for SQLite PRAGMA settings.
 *
 * Accepts only all-digit strings (optionally prefixed with a sign handled
 * separately by callers). Silently returns `undefined` for junk like "1024junk",
 * exponent notation ("1e9"), negative values, empty strings, or whitespace —
 * and emits a console.warn naming the bad var and value so the operator can fix
 * their config without the server crashing on startup.
 *
 * @param raw   The raw string to parse.
 * @param varName  The env var name, used in the warning message.
 * @param min   The minimum acceptable value (inclusive). Defaults to 0.
 * @returns The parsed integer, or `undefined` if the value is invalid.
 */
export function parsePragmaInt(raw: string, varName: string, { min = 0 }: { min?: number } = {}): number | undefined {
  if (!/^\d+$/.test(raw)) {
    console.warn(`[munin] ${varName}="${raw}" is not a valid integer — ignored, using default`);
    return undefined;
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    console.warn(`[munin] ${varName}="${raw}" exceeds safe integer range — ignored, using default`);
    return undefined;
  }
  if (n < min) {
    console.warn(`[munin] ${varName}="${raw}" is below minimum ${min} — ignored, using default`);
    return undefined;
  }
  return n;
}

export function nowUTC(): string {
  return new Date().toISOString();
}

function nextStateMutationTimestamp(
  existing: { updated_at: string; valid_from: string },
  candidate = nowUTC(),
): string {
  const candidateMs = Date.parse(candidate);
  const floorMs = Math.max(
    Date.parse(existing.updated_at),
    Date.parse(existing.valid_from),
  );

  if (!Number.isFinite(candidateMs) || !Number.isFinite(floorMs) || candidateMs > floorMs) {
    return candidate;
  }

  // In-place state rewrites are not rewindable, so the replacement row must
  // start strictly after the previous row's recorded boundary. Otherwise an
  // as_of read at the prior millisecond can incorrectly return rewritten
  // current content instead of an uncovered miss.
  return new Date(floorMs + 1).toISOString();
}

export function resolveDbPath(configuredPath?: string): string {
  // Precedence: explicit path (e.g. admin CLI --db) > MUNIN_MEMORY_DB_PATH
  // env var > default. The env fallback keeps the admin CLI and the server
  // pointed at the same database; without it, `munin-admin` silently ignored
  // MUNIN_MEMORY_DB_PATH and wrote to the production DB during dry-runs.
  const raw =
    configuredPath ||
    process.env.MUNIN_MEMORY_DB_PATH ||
    "~/.munin-memory/memory.db";
  return raw.replace(/^~/, homedir());
}

export function getDataDir(configuredDbPath?: string): string {
  return dirname(resolveDbPath(configuredDbPath));
}

export function initDatabase(dbPath?: string): Database.Database {
  const resolvedPath = resolveDbPath(dbPath);
  const dir = getDataDir(dbPath);

  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const db = new Database(resolvedPath);

  // Set permissions on the DB file (owner read/write only)
  try {
    chmodSync(resolvedPath, 0o600);
  } catch {
    // May fail if file doesn't exist yet; will be created on first write
  }

  // Pragmas per debate resolution #3
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");

  // Memory-footprint knobs for constrained appliance profiles (zero/zero-plus).
  // Both are opt-in via env; unset preserves better-sqlite3 / SQLite defaults.
  //   MUNIN_SQLITE_CACHE_KIB  — page-cache cap in KiB (maps to negative cache_size).
  //   MUNIN_SQLITE_MMAP_BYTES — mmap_size in bytes; 0 disables mmap so file pages
  //                             are not charged to RSS under a cgroup memory cap.
  // resolveKnob applies precedence: explicit env var > MUNIN_PROFILE default >
  // hard default (undefined here, so unset profile == prior `process.env.X` read).
  const cacheKib = resolveKnob("MUNIN_SQLITE_CACHE_KIB", undefined);
  if (cacheKib !== undefined && cacheKib !== "") {
    const kib = parsePragmaInt(cacheKib, "MUNIN_SQLITE_CACHE_KIB", { min: 1 });
    if (kib !== undefined) db.pragma(`cache_size = -${kib}`);
  }
  const mmapBytes = resolveKnob("MUNIN_SQLITE_MMAP_BYTES", undefined);
  if (mmapBytes !== undefined && mmapBytes !== "") {
    const bytes = parsePragmaInt(mmapBytes, "MUNIN_SQLITE_MMAP_BYTES", { min: 0 });
    if (bytes !== undefined) db.pragma(`mmap_size = ${bytes}`);
  }

  // Load sqlite-vec extension (soft dependency — vec features disabled if unavailable)
  try {
    sqliteVec.load(db);
    _vecLoaded = true;
  } catch {
    _vecLoaded = false;
  }

  runMigrations(db);

  // Create vec0 table idempotently after migrations (not version-gated)
  if (_vecLoaded) {
    ensureVecSchema(db);
  }

  return db;
}

export function vecLoaded(): boolean {
  return _vecLoaded;
}

/**
 * Mark sqlite-vec as loaded externally (e.g. benchmark runner
 * that opens its own DB and calls sqliteVec.load() directly).
 */
export function setVecLoaded(loaded: boolean): void {
  _vecLoaded = loaded;
}

/**
 * Idempotently create the entries_vec vec0 table.
 * Called on every startup when sqlite-vec is available.
 * NOT part of the migration system — vec0 tables can't be created
 * without the extension loaded.
 */
function ensureVecSchema(db: Database.Database): void {
  const hasVec = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='entries_vec'",
    )
    .get();

  if (!hasVec) {
    db.exec(`
      CREATE VIRTUAL TABLE entries_vec USING vec0(
        entry_id TEXT,
        embedding float[384]
      );
    `);
  }
}

// Rebuild FTS index — for maintenance (debate resolution #7).
// NB: a plain FTS5 'rebuild' on this external-content table reads from
// `entries` directly and bypasses the entries_ai/au triggers, which means
// the v17 split-token augmentation (munin_split_tokens) would be silently
// dropped. We instead wipe the index with delete-all and repopulate via
// the same augmented form the live triggers use.
export function rebuildFTS(db: Database.Database): void {
  db.transaction(() => {
    db.prepare("INSERT INTO entries_fts(entries_fts) VALUES('delete-all')").run();
    db.prepare(
      `INSERT INTO entries_fts(rowid, content, namespace, key, tags)
         SELECT
           rowid,
           content || ' ' || munin_split_tokens(content),
           namespace,
           key,
           tags
         FROM entries
        WHERE json_valid(entries.tags)
          AND NOT EXISTS (
            SELECT 1 FROM json_each(entries.tags)
             WHERE type = 'text' AND value = 'code-health:evidence-v1'
          )
          AND NOT EXISTS (
            SELECT 1 FROM code_health_records chr WHERE chr.entry_id = entries.id
          )`,
    ).run();
  })();
}

// --- Tracked status queries ---

export function getTrackedStatuses(
  db: Database.Database,
  patterns: readonly string[] = DEFAULT_TRACKED_PATTERNS,
): TrackedStatusRow[] {
  const { clause, params } = trackedPatternsToSqlLike(patterns, "namespace");
  // `updated_at` ties are common (entries written in the same millisecond,
  // e.g. test fixtures or bulk seeds). SQL does not guarantee a stable order
  // for equal sort keys, so two different connections can return tied rows in
  // different relative order — which leaks into attention-injection order and
  // the computed dashboard, and makes the runner/memory_query parity test
  // (tests/runner-parity.test.ts) flaky under load. `rowid` (insertion order)
  // makes the order total and connection-independent, matching the de-facto
  // tie-break already codified in queryEntriesLexicalScored.
  return db
    .prepare(
      `SELECT id, namespace, key, substr(content, 1, 300) as content_preview, content, tags, agent_id, owner_principal_id, created_at, updated_at, valid_until, classification
       FROM entries
       WHERE entry_type = 'state' AND key = 'status' AND is_current = 1
         AND ${clause}
       ORDER BY updated_at DESC, rowid`,
    )
    .all(...params) as TrackedStatusRow[];
}

// --- State entry operations ---

export interface WriteStateResult {
  status: "created" | "updated" | "conflict";
  id?: string;
  updated_at?: string;
  classification?: ClassificationLevel;
  tags?: string[];
  message?: string;
  current_updated_at?: string;
  conflict_reason?: "already_exists" | "version_mismatch";
}

export type SupersedeEntryResult =
  | {
      status: "superseded";
      id: string;
      updated_at: string;
      valid_from: string;
      classification: ClassificationLevel;
      tags: string[];
      supersedes: string;
    }
  | {
      status: "conflict" | "not_found";
      message: string;
      current_updated_at?: string;
      conflict_reason?: "version_mismatch" | "not_current";
    };

export interface ClassificationWriteOptions {
  classification?: ClassificationLevel;
  classificationOverride?: boolean;
}

export interface ManagedLogOptions {
  /** Fixed, content-free audit detail for bounded managed evidence. */
  auditDetail?: string;
  /** Keep managed evidence out of the embedding queue. */
  skipEmbeddings?: boolean;
}

/**
 * Who sent a state mutation and whether they guarded it, for the overwrite
 * measurement (MUNIN-471). Set by the server, never from tool arguments, except
 * that `callerCas` says whether the caller sent `expected_updated_at`.
 */
export interface MutationProvenance {
  callerCas: boolean;
  clientId?: string;
  sessionId?: string;
}

export interface StateMutationOptions extends ClassificationWriteOptions {
  provenance?: MutationProvenance;
}

export interface WriteStateOptions extends StateMutationOptions {
  createIfAbsent?: boolean;
}

export interface ExpirableEntryLike {
  entry_type: EntryType;
  valid_until?: string | null;
}

export function isEntryExpired(entry: ExpirableEntryLike, now = nowUTC()): boolean {
  return entry.entry_type === "state"
    && typeof entry.valid_until === "string"
    && entry.valid_until <= now;
}

function insertAuditRow(
  db: Database.Database,
  timestamp: string,
  agentId: string,
  action: AuditAction | string,
  namespace: string,
  key: string | null,
  detail: string | null,
  entryId: string | null = null,
  provenance?: MutationProvenance,
): void {
  db.prepare(
    `INSERT INTO audit_log (timestamp, agent_id, action, namespace, key, detail, entry_id, used_cas, client_id, session_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    timestamp, agentId, action, namespace, key, detail, entryId,
    provenance ? Number(provenance.callerCas) : null, provenance?.clientId ?? null, provenance?.sessionId ?? null,
  );
}

/**
 * Record a cross-zone containment block as a security event in the audit log.
 * Used when an aggregate/derived operation (e.g. consolidation cross-references)
 * would otherwise surface a more-sensitive namespace inside a less-sensitive
 * output. `namespace` is the source (output) namespace; `key` is the blocked
 * target namespace.
 */
export function recordCrossZoneBlock(
  db: Database.Database,
  sourceNamespace: string,
  targetNamespace: string,
  detail: string,
  agentId = "consolidation-worker",
): void {
  insertAuditRow(db, nowUTC(), agentId, "cross_zone_block", sourceNamespace, targetNamespace, detail);
}

/**
 * Record an access-denied security event in the audit log. Written from the
 * central tool-gate denial helpers (accessDeniedResponse / accessDeniedReadResponse)
 * whenever a non-owner principal is denied. Best-effort: never throws — a failed
 * write must not break the denied tool's response.
 *
 * Stores only non-secret metadata: the denied principal (agent_id), the action
 * "access_denied", a fixed namespace "security/access", and the tool name as the
 * key. No request content, namespace, or key the caller tried to reach is stored,
 * so a prompt-injection payload cannot smuggle itself into the audit log here.
 */
export function recordAccessDenied(
  db: Database.Database,
  principalId: string,
  toolName: string,
): void {
  try {
    // 60-second dedup: skip if an identical access_denied row (same principal +
    // tool) was already written within the last 60 seconds. Prevents unbounded
    // audit_log growth from a denied principal hammering a single tool.
    // access_denied_7d counts are deduped per (principal, tool, minute).
    const since60s = new Date(Date.now() - 60_000).toISOString();
    const existing = db.prepare(
      "SELECT 1 FROM audit_log WHERE action = 'access_denied' AND agent_id = ? AND key = ? AND timestamp >= ? LIMIT 1",
    ).get(principalId, toolName, since60s);
    if (existing) return;

    insertAuditRow(db, nowUTC(), principalId, "access_denied", "security/access", toolName, null);
  } catch {
    // Fire-and-forget: never fail the denied tool call.
  }
}

function resolveWriteClassification(
  db: Database.Database,
  namespace: string,
  tags: string[],
  options: ClassificationWriteOptions | undefined,
  existingClassification?: string | null,
): {
  classification: ClassificationLevel;
  tags: string[];
  usedOverride: boolean;
} {
  const explicitClassification = parseExplicitClassification({
    classification: options?.classification,
    tags,
  });
  const namespaceFloor = resolveNamespaceClassificationFloor(db, namespace);
  const resolved = resolveStoredClassification({
    namespace,
    namespaceFloor,
    explicitClassification,
    existingClassification,
    allowBelowFloorOverride: options?.classificationOverride === true,
  });
  return {
    classification: resolved.classification,
    tags: syncClassificationTag(tags, resolved.classification),
    usedOverride: resolved.usedOverride,
  };
}

function buildClassificationAuditSuffix(
  resolvedClassification: {
    classification: ClassificationLevel;
    usedOverride: boolean;
  },
): string {
  const suffixes: string[] = [];
  if (resolvedClassification.usedOverride) {
    suffixes.push(`classification_override ${resolvedClassification.classification}`);
  }
  return suffixes.length > 0 ? `; ${suffixes.join("; ")}` : "";
}

export function writeState(
  db: Database.Database,
  namespace: string,
  key: string,
  content: string,
  tags: string[],
  agentId = "default",
  expectedUpdatedAt?: string,
  validUntil?: string | null,
  writeOptions?: WriteStateOptions,
): WriteStateResult {
  const namespaceCheck = validateWriteNamespace(namespace);
  if (!namespaceCheck.valid) {
    throw new PublicValidationError(namespaceCheck.error ?? "Invalid namespace.");
  }

  if (writeOptions?.createIfAbsent === true && expectedUpdatedAt !== undefined) {
    throw new PublicValidationError("createIfAbsent and expectedUpdatedAt are mutually exclusive write preconditions");
  }

  const txn = db.transaction(() => {
    // The existence/version read and the matching write share one IMMEDIATE
    // transaction. In WAL mode this serializes competing writers before either
    // can observe absence, so create-if-absent has one unambiguous winner.
    const existing = db.prepare(
      "SELECT id, content, updated_at, valid_from, valid_until, classification FROM entries WHERE namespace = ? AND key = ? AND entry_type = 'state' AND is_current = 1",
    ).get(namespace, key) as {
      id: string;
      content: string;
      updated_at: string;
      valid_from: string;
      valid_until: string | null;
      classification: string | null;
    } | undefined;

    if (writeOptions?.createIfAbsent === true && existing) {
      return {
        status: "conflict" as const,
        conflict_reason: "already_exists" as const,
        message: `Entry already exists and was updated at ${existing.updated_at}. Read the current version before retrying with normal compare-and-swap.`,
        current_updated_at: existing.updated_at,
      };
    }

    // Compare-and-swap: reject if entry was modified since caller last read it.
    // Historical compatibility is preserved: expectedUpdatedAt on an absent
    // entry still creates it; callers that require absence use createIfAbsent.
    if (expectedUpdatedAt && existing && existing.updated_at !== expectedUpdatedAt) {
      return {
        status: "conflict" as const,
        conflict_reason: "version_mismatch" as const,
        message: `Entry was updated at ${existing.updated_at}, expected ${expectedUpdatedAt}. Read the current version before overwriting.`,
        current_updated_at: existing.updated_at,
      };
    }

    const resolvedClassification = resolveWriteClassification(
      db,
      namespace,
      tags,
      writeOptions,
      existing?.classification,
    );
    const tagsJson = JSON.stringify(resolvedClassification.tags);
    const now = nowUTC();

    if (existing) {
      const nextValidUntil = validUntil === undefined ? existing.valid_until : validUntil;
      const mutationTime = nextStateMutationTimestamp(existing, now);
      db.prepare(
        `UPDATE entries SET content = ?, tags = ?, updated_at = ?, valid_from = ?, valid_until = ?, classification = ?, agent_id = ?,
         embedding_status = 'pending', embedding_model = NULL, embedding_identity = NULL
         WHERE namespace = ? AND key = ? AND entry_type = 'state' AND is_current = 1`,
      ).run(
        content,
        tagsJson,
        mutationTime,
        mutationTime,
        nextValidUntil ?? null,
        resolvedClassification.classification,
        agentId,
        namespace,
        key,
      );

      const classificationSuffix = buildClassificationAuditSuffix(resolvedClassification);
      insertAuditRow(
        db,
        now,
        agentId,
        "update",
        namespace,
        key,
        `updated (${existing.content.length} → ${content.length} chars)${classificationSuffix}`,
        existing.id,
        writeOptions?.provenance,
      );

      return {
        status: "updated" as const,
        id: existing.id,
        updated_at: mutationTime,
        classification: resolvedClassification.classification,
        tags: resolvedClassification.tags,
      };
    } else {
      const id = randomUUID();
      db.prepare(
        `INSERT INTO entries (id, namespace, key, entry_type, content, tags, agent_id, owner_principal_id, created_at, updated_at, valid_from, valid_until, classification)
         VALUES (?, ?, ?, 'state', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        namespace,
        key,
        content,
        tagsJson,
        agentId,
        agentId,
        now,
        now,
        now,
        validUntil ?? null,
        resolvedClassification.classification,
      );

      const writePreview = content.length > 80 ? content.slice(0, 80) + "..." : content;
      const classificationSuffix = buildClassificationAuditSuffix(resolvedClassification);
      insertAuditRow(db, now, agentId, "write", namespace, key, `${writePreview}${classificationSuffix}`, id, writeOptions?.provenance);

      return {
        status: "created" as const,
        id,
        updated_at: now,
        classification: resolvedClassification.classification,
        tags: resolvedClassification.tags,
      };
    }
  });

  return txn.immediate();
}

export interface PatchParams {
  content_append?: string;
  content_prepend?: string;
  tags_add?: string[];
  tags_remove?: string[];
}

export type PatchStateResult =
  | { status: "patched"; id: string; updated_at: string }
  | { status: "not_found" }
  | { status: "conflict"; message: string; current_updated_at: string }
  | { status: "secret_detected"; error: string };

export function patchState(
  db: Database.Database,
  namespace: string,
  key: string,
  patch: PatchParams,
  agentId = "default",
  expectedUpdatedAt?: string,
  classificationOptions?: StateMutationOptions,
): PatchStateResult {
  const namespaceCheck = validateWriteNamespace(namespace);
  if (!namespaceCheck.valid) {
    throw new PublicValidationError(namespaceCheck.error ?? "Invalid namespace.");
  }

  const txn = db.transaction((): PatchStateResult => {
    const existing = db.prepare(
      "SELECT id, content, tags, updated_at, valid_from, classification FROM entries WHERE namespace = ? AND key = ? AND entry_type = 'state' AND is_current = 1",
    ).get(namespace, key) as {
      id: string;
      content: string;
      tags: string;
      updated_at: string;
      valid_from: string;
      classification: string | null;
    } | undefined;

    if (!existing) {
      return { status: "not_found" };
    }

    // Compare-and-swap: reject if entry was modified since caller last read it.
    // The read, CAS decision, and mutation boundary derivation must share one
    // IMMEDIATE transaction so concurrent patches cannot branch from a stale row.
    if (expectedUpdatedAt && existing.updated_at !== expectedUpdatedAt) {
      return {
        status: "conflict",
        message: `Entry was updated at ${existing.updated_at}, expected ${expectedUpdatedAt}. Read the current version before overwriting.`,
        current_updated_at: existing.updated_at,
      };
    }

    let content = existing.content;
    if (patch.content_prepend !== undefined) {
      content = patch.content_prepend + "\n" + content;
    }
    if (patch.content_append !== undefined) {
      content = content + "\n" + patch.content_append;
    }

    let tags: string[] = JSON.parse(existing.tags) as string[];
    // The stored classification tag is server-maintained metadata. When the
    // caller supplies an explicit replacement, remove only the old tag before
    // applying patch additions so the explicit value can be reconciled without
    // a stale parameter/tag conflict. Newly added classification tags remain
    // visible to resolveWriteClassification and still conflict if they differ.
    if (classificationOptions?.classification !== undefined) {
      tags = stripClassificationTags(tags);
    }
    if (patch.tags_add && patch.tags_add.length > 0) {
      const existing_set = new Set(tags);
      for (const t of patch.tags_add) {
        if (!existing_set.has(t)) {
          tags.push(t);
        }
      }
    }
    if (patch.tags_remove && patch.tags_remove.length > 0) {
      const remove_set = new Set(patch.tags_remove);
      tags = tags.filter((t) => !remove_set.has(t));
    }

    const secCheck = scanForSecrets(content);
    if (!secCheck.valid) {
      return { status: "secret_detected", error: secCheck.error! };
    }

    const now = nowUTC();
    const resolvedClassification = resolveWriteClassification(
      db,
      namespace,
      tags,
      classificationOptions,
      existing.classification,
    );
    const tagsJson = JSON.stringify(resolvedClassification.tags);
    const mutationTime = nextStateMutationTimestamp(existing, now);
    db.prepare(
      `UPDATE entries SET content = ?, tags = ?, updated_at = ?, valid_from = ?, classification = ?, agent_id = ?,
       embedding_status = 'pending', embedding_model = NULL, embedding_identity = NULL
       WHERE namespace = ? AND key = ? AND entry_type = 'state' AND is_current = 1`,
    ).run(
      content,
      tagsJson,
      mutationTime,
      mutationTime,
      resolvedClassification.classification,
      agentId,
      namespace,
      key,
    );

    const patchOps: string[] = [];
    if (patch.content_prepend !== undefined) patchOps.push("content_prepend");
    if (patch.content_append !== undefined) patchOps.push("content_append");
    if (patch.tags_add && patch.tags_add.length > 0) patchOps.push("tags_add");
    if (patch.tags_remove && patch.tags_remove.length > 0) patchOps.push("tags_remove");
    if (resolvedClassification.usedOverride) patchOps.push(`classification_override:${resolvedClassification.classification}`);
    const patchDetail = patchOps.length > 0 ? patchOps.join(", ") : "no-op";
    insertAuditRow(db, now, agentId, "patch", namespace, key, patchDetail, existing.id, classificationOptions?.provenance);

    return { status: "patched" as const, id: existing.id, updated_at: mutationTime };
  });

  return txn.immediate();
}

export function readState(
  db: Database.Database,
  namespace: string,
  key: string,
  asOf?: string,
): Entry | null {
  if (asOf) {
    return (
      db.prepare(
        `SELECT e.* FROM entries e
         WHERE e.namespace = ? AND e.key = ? AND e.entry_type = 'state'
           AND e.valid_from <= ?
           AND NOT EXISTS (
             SELECT 1 FROM entry_supersessions s
             WHERE s.predecessor_id = e.id AND s.effective_at <= ?
           )
         ORDER BY e.valid_from DESC, e.rowid DESC
         LIMIT 1`,
      ).get(namespace, key, asOf, asOf) as Entry | undefined
    ) ?? null;
  }
  return (
    db
      .prepare(
        "SELECT * FROM entries WHERE namespace = ? AND key = ? AND entry_type = 'state' AND is_current = 1",
      )
      .get(namespace, key) as Entry | undefined
  ) ?? null;
}

export interface StateAsOfCoverage {
  historyAvailable: boolean;
  currentExists: boolean;
}

export function getStateAsOfCoverage(
  db: Database.Database,
  namespace: string,
  key: string,
  asOf: string,
  options: {
    visible?: (row: {
      created_at: string;
      valid_from: string;
      lineage_valid_from: string | null;
      is_current: number;
      classification: ClassificationLevel;
    }) => boolean;
  } = {},
): StateAsOfCoverage {
  const rows = db.prepare(
    `SELECT e.created_at, e.valid_from, e.is_current, e.classification,
            (SELECT MIN(s.effective_at)
               FROM entry_supersessions s
              WHERE s.successor_id = e.id) AS lineage_valid_from
       FROM entries e
      WHERE namespace = ? AND key = ? AND entry_type = 'state'
      ORDER BY valid_from ASC, rowid ASC`,
  ).all(namespace, key) as Array<{
    created_at: string;
    valid_from: string;
    lineage_valid_from: string | null;
    is_current: number;
    classification: ClassificationLevel;
  }>;
  const { visible } = options;
  const visibleRows = visible ? rows.filter((row) => visible(row)) : rows;

  if (visibleRows.length === 0) {
    return {
      historyAvailable: true,
      currentExists: false,
    };
  }

  return {
    historyAvailable: !visibleRows.some((row) => {
      const recordedFrom = row.lineage_valid_from !== null
        && row.lineage_valid_from < row.created_at
        ? row.lineage_valid_from
        : row.created_at;
      return recordedFrom <= asOf && row.valid_from > asOf;
    }),
    currentExists: visibleRows.some((row) => row.is_current === 1),
  };
}

export function isExactCurrentStateBoundaryVisible(
  db: Database.Database,
  namespace: string,
  key: string,
  asOf: string,
  options: {
    visible?: (row: {
      valid_from: string;
      classification: ClassificationLevel;
    }) => boolean;
  } = {},
): boolean {
  const row = db.prepare(
    `SELECT valid_from, classification
       FROM entries
      WHERE namespace = ? AND key = ? AND entry_type = 'state' AND is_current = 1`,
  ).get(namespace, key) as {
    valid_from: string;
    classification: ClassificationLevel;
  } | undefined;
  if (!row || row.valid_from !== asOf) {
    return false;
  }
  const { visible } = options;
  return visible ? visible(row) : true;
}

export function getById(db: Database.Database, id: string): Entry | null {
  return (
    db.prepare("SELECT * FROM entries WHERE id = ?").get(id) as Entry | undefined
  ) ?? null;
}

export function getSupersessionLineage(
  db: Database.Database,
  id: string,
): { supersedes: string | null; superseded_by: string | null; effective_at: string | null } {
  const predecessor = db.prepare(
    "SELECT predecessor_id, effective_at FROM entry_supersessions WHERE successor_id = ?",
  ).get(id) as { predecessor_id: string; effective_at: string } | undefined;
  const successor = db.prepare(
    "SELECT successor_id, effective_at FROM entry_supersessions WHERE predecessor_id = ?",
  ).get(id) as { successor_id: string; effective_at: string } | undefined;
  return {
    supersedes: predecessor?.predecessor_id ?? null,
    superseded_by: successor?.successor_id ?? null,
    effective_at: predecessor?.effective_at ?? successor?.effective_at ?? null,
  };
}

function cancelSupersededCommitments(
  db: Database.Database,
  predecessorId: string,
  now: string,
): void {
  const source = db.prepare(
    "SELECT classification FROM entries WHERE id = ?",
  ).get(predecessorId) as { classification: string | null } | undefined;
  const sourceClassification = normalizeStoredClassification(source?.classification);
  const commitments = db.prepare(
    `SELECT id, source_classification
     FROM commitments
     WHERE source_entry_id = ? AND status = 'open'`,
  ).all(predecessorId) as Array<{ id: string; source_classification: string | null }>;
  const cancel = db.prepare(
    `UPDATE commitments
     SET status = 'cancelled', resolved_at = ?, updated_at = ?, source_classification = ?
     WHERE id = ?`,
  );
  for (const commitment of commitments) {
    cancel.run(
      now,
      now,
      stricterClassification(commitment.source_classification, sourceClassification),
      commitment.id,
    );
  }
}

export function supersedeState(
  db: Database.Database,
  namespace: string,
  key: string,
  predecessorId: string,
  content: string,
  tags: string[],
  agentId: string,
  expectedUpdatedAt: string,
  validFrom: string,
  validUntil: string | null | undefined,
  classificationOptions?: StateMutationOptions,
  allowExistingFutureBoundary = false,
): SupersedeEntryResult {
  const txn = db.transaction((): SupersedeEntryResult => {
    const existing = db.prepare(
      `SELECT * FROM entries
       WHERE id = ? AND namespace = ? AND key = ? AND entry_type = 'state'`,
    ).get(predecessorId, namespace, key) as Entry | undefined;
    if (!existing) {
      return { status: "not_found", message: "No readable current entry matched the correction target." };
    }
    if (existing.is_current !== 1 || db.prepare(
      "SELECT 1 FROM entry_supersessions WHERE predecessor_id = ?",
    ).get(predecessorId)) {
      return {
        status: "conflict",
        conflict_reason: "not_current",
        message: "The correction target is no longer the current revision. Read the current entry before retrying.",
        current_updated_at: readState(db, namespace, key)?.updated_at,
      };
    }
    if (existing.updated_at !== expectedUpdatedAt) {
      return {
        status: "conflict",
        conflict_reason: "version_mismatch",
        message: `Entry was updated at ${existing.updated_at}, expected ${expectedUpdatedAt}. Read the current version before retrying.`,
        current_updated_at: existing.updated_at,
      };
    }
    if (validFrom < existing.valid_from) {
      throw new PublicValidationError("valid_from cannot precede the correction target's valid_from timestamp.");
    }
    if (validFrom > nowUTC() && !(allowExistingFutureBoundary && validFrom === existing.valid_from)) {
      throw new PublicValidationError("valid_from cannot be in the future.");
    }

    const resolved = resolveWriteClassification(
      db,
      namespace,
      tags,
      classificationOptions,
      existing.classification,
    );
    if (compareClassificationLevels(resolved.classification, existing.classification) < 0) {
      throw new PublicValidationError("A correction cannot lower the classification of the entry it supersedes.");
    }

    const now = nowUTC();
    const id = randomUUID();
    const nextValidUntil = validUntil === undefined ? existing.valid_until : validUntil;
    db.prepare("UPDATE entries SET is_current = 0 WHERE id = ? AND is_current = 1").run(predecessorId);
    if (_vecLoaded) {
      db.prepare("DELETE FROM entries_vec WHERE entry_id = ?").run(predecessorId);
    }
    db.prepare(
      `INSERT INTO entries
         (id, namespace, key, entry_type, content, tags, agent_id, owner_principal_id,
          created_at, updated_at, valid_from, valid_until, classification, is_current)
       VALUES (?, ?, ?, 'state', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    ).run(
      id,
      namespace,
      key,
      content,
      JSON.stringify(resolved.tags),
      agentId,
      existing.owner_principal_id,
      now,
      now,
      validFrom,
      nextValidUntil ?? null,
      resolved.classification,
    );
    db.prepare(
      `INSERT INTO entry_supersessions
         (predecessor_id, successor_id, effective_at, actor_principal_id, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(predecessorId, id, validFrom, agentId, now);
    cancelSupersededCommitments(db, predecessorId, now);
    insertAuditRow(
      db,
      now,
      agentId,
      "supersede",
      namespace,
      key,
      `state correction${buildClassificationAuditSuffix(resolved)}`,
      id,
      classificationOptions?.provenance,
    );
    return {
      status: "superseded",
      id,
      updated_at: now,
      valid_from: validFrom,
      classification: resolved.classification,
      tags: resolved.tags,
      supersedes: predecessorId,
    };
  });
  return txn.immediate();
}

// --- Log entry operations ---

export function appendLog(
  db: Database.Database,
  namespace: string,
  content: string,
  tags: string[],
  agentId = "default",
  classificationOptions?: ClassificationWriteOptions,
  managedOptions?: ManagedLogOptions,
): {
  id: string;
  timestamp: string;
  classification: ClassificationLevel;
  tags: string[];
} {
  const now = nowUTC();
  const id = randomUUID();
  const resolvedClassification = resolveWriteClassification(
    db,
    namespace,
    tags,
    classificationOptions,
  );
  const tagsJson = JSON.stringify(resolvedClassification.tags);

  const txn = db.transaction(() => {
    db.prepare(
      `INSERT INTO entries (id, namespace, key, entry_type, content, tags, agent_id, owner_principal_id, created_at, updated_at, valid_from, classification, embedding_status)
       VALUES (?, ?, NULL, 'log', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      namespace,
      content,
      tagsJson,
      agentId,
      agentId,
      now,
      now,
      now,
      resolvedClassification.classification,
      managedOptions?.skipEmbeddings ? "failed" : "pending",
    );

    const logPreview = managedOptions?.auditDetail ?? (content.length > 80 ? content.slice(0, 80) + "..." : content);
    const classificationSuffix = buildClassificationAuditSuffix(resolvedClassification);
    insertAuditRow(db, now, agentId, "log_append", namespace, null, `${logPreview}${classificationSuffix}`, id);
  });

  txn();
  return {
    id,
    timestamp: now,
    classification: resolvedClassification.classification,
    tags: resolvedClassification.tags,
  };
}

export function supersedeLog(
  db: Database.Database,
  namespace: string,
  predecessorId: string,
  content: string,
  tags: string[],
  agentId: string,
  expectedUpdatedAt: string,
  validFrom: string,
  classificationOptions?: ClassificationWriteOptions,
  managedOptions?: ManagedLogOptions,
): SupersedeEntryResult {
  const txn = db.transaction((): SupersedeEntryResult => {
    const existing = db.prepare(
      "SELECT * FROM entries WHERE id = ? AND namespace = ? AND entry_type = 'log'",
    ).get(predecessorId, namespace) as Entry | undefined;
    if (!existing) {
      return { status: "not_found", message: "No readable log entry matched the correction target." };
    }
    if (
      existing.is_current !== 1 ||
      db.prepare("SELECT 1 FROM entry_supersessions WHERE predecessor_id = ?").get(predecessorId)
    ) {
      return {
        status: "conflict",
        conflict_reason: "not_current",
        message: "The correction target already has a successor. Correct the current leaf instead.",
      };
    }
    if (existing.updated_at !== expectedUpdatedAt) {
      return {
        status: "conflict",
        conflict_reason: "version_mismatch",
        message: `Entry was updated at ${existing.updated_at}, expected ${expectedUpdatedAt}.`,
        current_updated_at: existing.updated_at,
      };
    }
    if (validFrom < existing.valid_from) {
      throw new PublicValidationError("valid_from cannot precede the correction target's valid_from timestamp.");
    }
    if (validFrom > nowUTC()) {
      throw new PublicValidationError("valid_from cannot be in the future.");
    }
    const resolved = resolveWriteClassification(
      db,
      namespace,
      tags,
      classificationOptions,
      existing.classification,
    );
    if (compareClassificationLevels(resolved.classification, existing.classification) < 0) {
      throw new PublicValidationError("A correction cannot lower the classification of the entry it supersedes.");
    }

    const now = nowUTC();
    const id = randomUUID();
    db.prepare("UPDATE entries SET is_current = 0 WHERE id = ? AND is_current = 1").run(predecessorId);
    if (_vecLoaded) {
      db.prepare("DELETE FROM entries_vec WHERE entry_id = ?").run(predecessorId);
    }
    db.prepare(
      `INSERT INTO entries
         (id, namespace, key, entry_type, content, tags, agent_id, owner_principal_id,
          created_at, updated_at, valid_from, classification, embedding_status)
       VALUES (?, ?, NULL, 'log', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      namespace,
      content,
      JSON.stringify(resolved.tags),
      agentId,
      existing.owner_principal_id,
      now,
      now,
      validFrom,
      resolved.classification,
      managedOptions?.skipEmbeddings ? "failed" : "pending",
    );
    db.prepare(
      `INSERT INTO entry_supersessions
         (predecessor_id, successor_id, effective_at, actor_principal_id, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(predecessorId, id, validFrom, agentId, now);
    cancelSupersededCommitments(db, predecessorId, now);
    insertAuditRow(
      db,
      now,
      agentId,
      "supersede",
      namespace,
      null,
      `${managedOptions?.auditDetail ?? "log correction"}${buildClassificationAuditSuffix(resolved)}`,
      id,
    );
    return {
      status: "superseded",
      id,
      updated_at: now,
      valid_from: validFrom,
      classification: resolved.classification,
      tags: resolved.tags,
      supersedes: predecessorId,
    };
  });
  return txn.immediate();
}

/**
 * Expire managed code-health logs without touching unrelated memory rows.
 * Correction chains are removed together so the foreign-key lineage and
 * contract references cannot become dangling. A content-free record-id/hash
 * tombstone remains until that record's own expiry boundary.
 */
export function pruneCodeHealthRecords(db: Database.Database, now = nowUTC()): number {
  return db.transaction(() => {
    const expired = db.prepare(`
      WITH RECURSIVE affected(principal_id, record_id) AS (
        SELECT principal_id, record_id FROM code_health_records WHERE expires_at <= ?
        UNION
        SELECT refs.principal_id, refs.record_id
          FROM code_health_record_refs refs JOIN affected a
            ON refs.principal_id = a.principal_id AND refs.referenced_record_id = a.record_id
      )
      SELECT DISTINCT r.entry_id FROM code_health_records r
        JOIN affected a ON a.principal_id = r.principal_id AND a.record_id = r.record_id
       WHERE r.entry_id IS NOT NULL
       ORDER BY r.entry_id
    `).all(now) as Array<{ entry_id: string }>;
    const visited = new Set<string>();
    let deleted = 0;

    for (const { entry_id } of expired) {
      if (visited.has(entry_id)) continue;
      const lineage = db.prepare(`
        WITH RECURSIVE linked(id) AS (
          SELECT ?
          UNION
          SELECT CASE WHEN s.predecessor_id = linked.id THEN s.successor_id ELSE s.predecessor_id END
            FROM entry_supersessions s JOIN linked
              ON s.predecessor_id = linked.id OR s.successor_id = linked.id
        )
        SELECT id FROM linked
      `).all(entry_id) as Array<{ id: string }>;
      const ids = lineage.map(({ id }) => id);
      if (ids.length === 0) continue;
      for (const id of ids) visited.add(id);
      const placeholders = ids.map(() => "?").join(", ");
      const managedCount = (db.prepare(`
        SELECT COUNT(*) AS count FROM code_health_records
         WHERE entry_id IN (${placeholders})
      `).get(...ids) as { count: number }).count;
      // Fail closed if an unexpected mixed lineage could make this scoped
      // retention delete touch ordinary memory.
      if (managedCount !== ids.length) continue;

      if (_vecLoaded) {
        const removeVector = db.prepare("DELETE FROM entries_vec WHERE entry_id = ?");
        for (const id of ids) removeVector.run(id);
      }
      db.prepare(`DELETE FROM commitments WHERE source_entry_id IN (${placeholders})`).run(...ids);
      db.prepare(`DELETE FROM entry_supersessions
                   WHERE predecessor_id IN (${placeholders}) OR successor_id IN (${placeholders})`)
        .run(...ids, ...ids);
      const rows = db.prepare(`SELECT id, namespace FROM entries WHERE id IN (${placeholders})`).all(...ids) as Array<{
        id: string; namespace: string;
      }>;
      const removeEntry = db.prepare("DELETE FROM entries WHERE id = ? AND entry_type = 'log'");
      for (const row of rows) {
        const result = removeEntry.run(row.id);
        deleted += result.changes;
        if (result.changes) {
          insertAuditRow(db, now, "munin:retention", "delete", row.namespace, null,
            "code-health evidence expired", row.id);
        }
      }
    }

    db.prepare(`DELETE FROM code_health_record_refs
                 WHERE EXISTS (SELECT 1 FROM code_health_records r
                                WHERE r.principal_id = code_health_record_refs.principal_id
                                  AND r.record_id = code_health_record_refs.record_id AND r.expires_at <= ?)`)
      .run(now);
    db.prepare(`DELETE FROM write_receipts
                 WHERE tool_name = 'memory_code_health'
                   AND EXISTS (SELECT 1 FROM code_health_records r
                                WHERE r.principal_id = write_receipts.principal_id
                                  AND r.record_id = write_receipts.code_health_record_id
                                  AND r.expires_at <= ?)`).run(now);
    db.prepare("DELETE FROM code_health_records WHERE entry_id IS NULL AND expires_at <= ?").run(now);
    db.prepare("DELETE FROM code_health_export_snapshots WHERE expires_at <= ?").run(now);
    return deleted;
  }).immediate();
}

// --- Query / search operations ---

function escapeFtsQuery(query: string): string {
  // Tokenize the query into (a) balanced quoted phrases, preserved as FTS5
  // phrase tokens, and (b) unquoted whitespace-separated words. Both forms
  // are wrapped in double quotes in the output so special FTS5 characters
  // (hyphens, colons, etc.) are treated as literals, and joined with
  // explicit AND so multi-word queries find entries containing all tokens
  // in any order. Stray or unbalanced quotes in unquoted tokens are
  // removed -- this prevents natural-language questions (e.g. a question
  // that embeds a book title in quotes, or has a dangling opening quote)
  // from producing invalid FTS5 syntax.
  const tokens: string[] = [];
  const tokenizer = /"([^"]+)"|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenizer.exec(query)) !== null) {
    const raw = match[1] !== undefined ? match[1] : (match[2] ?? "");
    const cleaned = raw.replace(/"/g, "").trim();
    if (cleaned.length > 0) {
      tokens.push(`"${cleaned}"`);
    }
  }
  if (tokens.length === 0) {
    // FTS5 rejects empty queries; return a phrase that matches nothing.
    return '""';
  }
  return tokens.join(" AND ");
}

export interface QueryOptions {
  query: string;
  namespace?: string;
  /** Bare namespaces default to subtree matching; trailing-slash filters stay descendant-only. */
  namespaceMode?: BareNamespaceMode;
  /** Internal-only namespace prefilter, already intersected with access rules. */
  namespaceSelectors?: readonly NamespaceSelector[] | null;
  entryType?: EntryType;
  tags?: string[];
  limit?: number;
  includeExpired?: boolean;
  since?: string;
  until?: string;
  /**
   * When true, treat `query` as a pre-formed FTS5 expression and pass it
   * through without tokenization or escaping. Callers that opt in are
   * responsible for producing valid FTS5 syntax (e.g. `buildRelaxedLexicalQuery`).
   */
  rawFts5?: boolean;
}

export interface LexicalQueryResult {
  entry: Entry;
  score: number;
  rank: number;
}

export interface SemanticQueryResult {
  entry: Entry;
  distance: number;
  rank: number;
}

export interface HybridQueryResult {
  entry: Entry;
  score: number;
  lexicalRank?: number;
  lexicalScore?: number;
  semanticRank?: number;
  semanticDistance?: number;
}

export function queryEntries(
  db: Database.Database,
  options: QueryOptions,
): Entry[] {
  return queryEntriesLexicalScored(db, options).map((result) => result.entry);
}

export function queryEntriesLexicalScored(
  db: Database.Database,
  options: QueryOptions,
): LexicalQueryResult[] {
  const statement = buildQueryEntriesLexicalStatement(options);
  const rows = db.prepare(statement.sql).all(...statement.params) as Array<Entry & { lexical_score: number }>;

  return rows.map((row, index) => {
    const { lexical_score, ...entry } = row;
    return {
      entry,
      score: lexical_score,
      rank: index + 1,
    };
  });
}

/**
 * Of the given entry IDs, return the subset that lexically match `query` via
 * FTS5. Unlike `queryEntriesLexicalScored` this is an existence check scoped to
 * a specific ID set with no rank/limit window, so it is safe for
 * `require_lexical_match`: a semantic hit that matches FTS5 is never falsely
 * dropped just because it ranks low lexically. Returns an empty set when `ids`
 * is empty.
 */
export function filterIdsMatchingFts(
  db: Database.Database,
  query: string,
  ids: string[],
): Set<string> {
  if (ids.length === 0) return new Set();
  const placeholders = ids.map(() => "?").join(",");
  const sql = `
    SELECT e.id FROM entries e
    JOIN entries_fts fts ON e.rowid = fts.rowid
    WHERE entries_fts MATCH ? AND e.is_current = 1 AND e.id IN (${placeholders})
      AND NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = e.id)
  `;
  let rows: Array<{ id: string }>;
  try {
    rows = db.prepare(sql).all(escapeFtsQuery(query), ...ids) as Array<{ id: string }>;
  } catch {
    // Malformed FTS expression for the escaped query — treat as no matches
    // rather than throwing inside the query path.
    return new Set();
  }
  return new Set(rows.map((r) => r.id));
}

export interface FilterOptions {
  namespace?: string;
  /** Bare namespaces default to subtree matching; trailing-slash filters stay descendant-only. */
  namespaceMode?: BareNamespaceMode;
  /** Internal-only namespace prefilter, already intersected with access rules. */
  namespaceSelectors?: readonly NamespaceSelector[] | null;
  entryType?: EntryType;
  tags?: string[];
  limit?: number;
  includeExpired?: boolean;
  since?: string;
  until?: string;
}

function appendNamespaceSqlFilter(
  sql: string,
  params: unknown[],
  column: string,
  namespace?: string,
  namespaceMode: BareNamespaceMode = "subtree",
  namespaceSelectors?: readonly NamespaceSelector[] | null,
): string {
  const resolvedSelectors = resolveNamespaceSelectorScope(namespace, namespaceMode, namespaceSelectors);
  if (resolvedSelectors === undefined || resolvedSelectors === null) {
    return sql;
  }
  const filter = buildNamespaceSelectorFilter(column, resolvedSelectors);
  sql += ` AND ${filter.clause}`;
  params.push(...filter.params);
  return sql;
}

export interface BuiltQueryStatement {
  sql: string;
  params: unknown[];
}

export function buildQueryEntriesByFilterStatement(
  options: FilterOptions,
  now: string = nowUTC(),
): BuiltQueryStatement {
  const {
    namespace,
    namespaceMode = "subtree",
    namespaceSelectors,
    entryType,
    tags,
    limit = 10,
    includeExpired = false,
    since,
    until,
  } = options;
  const clampedLimit = clampQueryLimit(limit, options);

  let sql = "SELECT * FROM entries WHERE is_current = 1 AND NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = entries.id)";
  const params: unknown[] = [];

  sql = appendNamespaceSqlFilter(sql, params, "namespace", namespace, namespaceMode, namespaceSelectors);

  if (entryType) {
    sql += " AND entry_type = ?";
    params.push(entryType);
  }

  if (!includeExpired) {
    sql += " AND (entry_type != 'state' OR valid_until IS NULL OR valid_until > ?)";
    params.push(now);
  }

  if (tags && tags.length > 0) {
    for (const tag of tags) {
      sql += " AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)";
      params.push(tag);
    }
  }

  if (since) {
    sql += " AND updated_at >= ?";
    params.push(since);
  }

  if (until) {
    sql += " AND updated_at <= ?";
    params.push(until);
  }

  sql += " ORDER BY updated_at DESC, rowid LIMIT ?";
  params.push(clampedLimit);
  return { sql, params };
}

export function buildQueryEntriesLexicalStatement(
  options: QueryOptions,
  now: string = nowUTC(),
): BuiltQueryStatement {
  const {
    query,
    namespace,
    namespaceMode = "subtree",
    namespaceSelectors,
    entryType,
    tags,
    limit = 10,
    includeExpired = false,
    since,
    until,
    rawFts5 = false,
  } = options;
  const clampedLimit = clampQueryLimit(limit, options);

  let sql = `
    SELECT e.*, bm25(entries_fts) as lexical_score FROM entries e
    JOIN entries_fts fts ON e.rowid = fts.rowid
    WHERE entries_fts MATCH ? AND e.is_current = 1
      AND NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = e.id)
  `;
  const params: unknown[] = [rawFts5 ? query : escapeFtsQuery(query)];

  sql = appendNamespaceSqlFilter(sql, params, "e.namespace", namespace, namespaceMode, namespaceSelectors);

  if (entryType) {
    sql += " AND e.entry_type = ?";
    params.push(entryType);
  }

  if (!includeExpired) {
    sql += " AND (e.entry_type != 'state' OR e.valid_until IS NULL OR e.valid_until > ?)";
    params.push(now);
  }

  if (tags && tags.length > 0) {
    for (const tag of tags) {
      sql += " AND EXISTS (SELECT 1 FROM json_each(e.tags) WHERE value = ?)";
      params.push(tag);
    }
  }

  if (since) {
    sql += " AND e.updated_at >= ?";
    params.push(since);
  }

  if (until) {
    sql += " AND e.updated_at <= ?";
    params.push(until);
  }

  sql += " ORDER BY lexical_score, e.rowid LIMIT ?";
  params.push(clampedLimit);
  return { sql, params };
}

/**
 * Query entries by filters only (no FTS search text). Results ordered by updated_at DESC.
 * Used when memory_query is called without a query string — pure browse-by-filter.
 */
export function queryEntriesByFilter(
  db: Database.Database,
  options: FilterOptions,
): Entry[] {
  const statement = buildQueryEntriesByFilterStatement(options);
  return db.prepare(statement.sql).all(...statement.params) as Entry[];
}

// --- List operations ---

export interface NamespaceCount {
  namespace: string;
  state_count: number;
  log_count: number;
  last_activity_at: string;
}

function getVisibleClassificationLevels(
  maxClassification: ClassificationLevel,
): ClassificationLevel[] {
  return CLASSIFICATION_LEVELS.filter((level) => compareClassificationLevels(level, maxClassification) <= 0);
}

export function listNamespaces(db: Database.Database): NamespaceCount[] {
  return db
    .prepare(
      `SELECT namespace,
              SUM(CASE WHEN entry_type = 'state' THEN 1 ELSE 0 END) as state_count,
              SUM(CASE WHEN entry_type = 'log' THEN 1 ELSE 0 END) as log_count,
              MAX(updated_at) as last_activity_at
       FROM entries
       WHERE is_current = 1
         AND NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = entries.id)
       GROUP BY namespace
       ORDER BY namespace`,
    )
    .all() as NamespaceCount[];
}

export function listNamespacesByClassification(
  db: Database.Database,
  maxClassification: ClassificationLevel,
): NamespaceCount[] {
  const visibleLevels = getVisibleClassificationLevels(maxClassification);
  const placeholders = visibleLevels.map(() => "?").join(", ");

  return db
    .prepare(
      `SELECT namespace,
              SUM(CASE WHEN entry_type = 'state' THEN 1 ELSE 0 END) as state_count,
              SUM(CASE WHEN entry_type = 'log' THEN 1 ELSE 0 END) as log_count,
              MAX(updated_at) as last_activity_at
       FROM entries
       WHERE is_current = 1 AND classification IN (${placeholders})
         AND NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = entries.id)
       GROUP BY namespace
       ORDER BY namespace`,
    )
    .all(...visibleLevels) as NamespaceCount[];
}

export interface ListNamespacesResult {
  namespaces: NamespaceCount[];
  total: number;
  has_more: boolean;
}

export function listNamespacesPaged(
  allNamespaces: NamespaceCount[],
  limit: number,
  offset: number,
): ListNamespacesResult {
  const total = allNamespaces.length;
  const paged = allNamespaces.slice(offset, offset + limit);
  return { namespaces: paged, total, has_more: offset + paged.length < total };
}

export interface StateEntryPreview {
  id: string;
  key: string;
  preview: string;
  tags: string;
  agent_id: string;
  owner_principal_id: string | null;
  updated_at: string;
  classification: ClassificationLevel;
}

export interface LogPreview {
  id: string;
  content_preview: string;
  tags: string;
  agent_id: string;
  owner_principal_id: string | null;
  created_at: string;
  classification: ClassificationLevel;
}

export interface LogSummary {
  log_count: number;
  earliest: string | null;
  latest: string | null;
  recent: LogPreview[];
}

export function summarizeNamespaceLogsByClassification(
  db: Database.Database,
  namespace: string,
  maxClassification: ClassificationLevel,
): Omit<LogSummary, "recent"> {
  const visibleLevels = getVisibleClassificationLevels(maxClassification);
  const placeholders = visibleLevels.map(() => "?").join(", ");

  return (
    db
      .prepare(
        `SELECT COUNT(*) as log_count, MIN(created_at) as earliest, MAX(created_at) as latest
         FROM entries
         WHERE namespace = ?
           AND entry_type = 'log'
           AND is_current = 1
           AND NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = entries.id)
           AND classification IN (${placeholders})`,
      )
      .get(namespace, ...visibleLevels) as Omit<LogSummary, "recent">
  ) ?? { log_count: 0, earliest: null, latest: null };
}

export function listNamespaceContents(
  db: Database.Database,
  namespace: string,
): { stateEntries: StateEntryPreview[]; logSummary: LogSummary } {
  const stateEntries = db
    .prepare(
      `SELECT id, key, substr(content, 1, 100) as preview, tags, agent_id, owner_principal_id, updated_at, classification
       FROM entries WHERE namespace = ? AND entry_type = 'state' AND is_current = 1 ORDER BY key`,
    )
    .all(namespace) as StateEntryPreview[];

  const logStats = (db
    .prepare(
      `SELECT COUNT(*) as log_count, MIN(created_at) as earliest, MAX(created_at) as latest
       FROM entries WHERE namespace = ? AND entry_type = 'log' AND is_current = 1
         AND NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = entries.id)`,
    )
    .get(namespace) as { log_count: number; earliest: string | null; latest: string | null }) ?? { log_count: 0, earliest: null, latest: null };

  const recentLogs = db
    .prepare(
      `SELECT id, substr(content, 1, 200) as content_preview, tags, agent_id, owner_principal_id, created_at, classification
       FROM entries WHERE namespace = ? AND entry_type = 'log' AND is_current = 1
         AND NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = entries.id)
       ORDER BY rowid DESC LIMIT 5`,
    )
    .all(namespace) as LogPreview[];

  const logSummary: LogSummary = {
    ...logStats,
    recent: recentLogs,
  };

  return { stateEntries, logSummary };
}

export interface DerivationEntryOptions {
  namespace?: string;
  namespaceMode?: BareNamespaceMode;
  since?: string;
}

export function listEntriesForDerivation(
  db: Database.Database,
  options: DerivationEntryOptions = {},
): Entry[] {
  const { namespace, namespaceMode = "exact", since } = options;
  let sql = "SELECT * FROM entries WHERE is_current = 1 AND NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = entries.id)";
  const params: unknown[] = [];

  sql = appendNamespaceSqlFilter(sql, params, "namespace", namespace, namespaceMode);

  if (since) {
    sql += " AND updated_at >= ?";
    params.push(since);
  }

  sql += " ORDER BY updated_at DESC";
  return db.prepare(sql).all(...params) as Entry[];
}

/**
 * Maximum results any public/default retrieval helper may return. The storage
 * layer clamps exported helpers to this; `memory_query` warns when a caller
 * asks for more so a truncated page is never mistaken for an exhausted result
 * set. Its private snapshot probe uses a separate internal sentinel cap.
 */
export const MAX_QUERY_LIMIT = 50;
/**
 * Maximum candidates a query snapshot keeps. Broader candidate sets are truncated
 * to the best matches in retrieval order and the response is flagged with
 * `retrieval.candidates_truncated`, so totals are never presented as exact when they are not.
 */
export const MAX_QUERY_SNAPSHOT_MATCHES = 500;
export const MAX_ACTIVE_QUERY_SNAPSHOTS_PER_PRINCIPAL = 3;
export const MAX_ACTIVE_QUERY_SNAPSHOTS_GLOBAL = 8;
export const MAX_QUERY_SNAPSHOT_BYTES_PER_ROW = 256 * 1024;
export const MAX_ACTIVE_QUERY_SNAPSHOT_BYTES_PER_PRINCIPAL = 512 * 1024;
export const MAX_ACTIVE_QUERY_SNAPSHOT_BYTES_GLOBAL = 2 * 1024 * 1024;
/** Internal snapshot probe cap: the exact bound plus one overflow sentinel. */
const MAX_QUERY_PROBE_LIMIT = MAX_QUERY_SNAPSHOT_MATCHES + 1;

function clampQueryLimit(limit: number, options: object): number {
  const maxLimit = hasQueryProbeLimit(options) ? MAX_QUERY_PROBE_LIMIT : MAX_QUERY_LIMIT;
  return Math.min(Math.max(limit, 1), maxLimit);
}
const QUERY_SNAPSHOT_TOOL_NAME = "memory_query";

export class QuerySnapshotCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuerySnapshotCapacityError";
  }
}

export interface DerivedCommitmentInput {
  sourceType: string;
  fingerprint: string;
  text: string;
  dueAt?: string | null;
  confidence: number;
}

/**
 * Treat malformed historical classifications as maximally restricted, then
 * retain the stricter of the cached derivative and live source levels.
 */
function stricterClassification(left: unknown, right: unknown): ClassificationLevel {
  const normalizedLeft = normalizeStoredClassification(left);
  const normalizedRight = normalizeStoredClassification(right);
  return compareClassificationLevels(normalizedLeft, normalizedRight) >= 0
    ? normalizedLeft
    : normalizedRight;
}

/**
 * SQLite cannot use the TypeScript classification rank map. Keep this CASE in
 * lockstep with stricterClassification so the effective level is selected and
 * filtered before LIMIT/OFFSET pagination.
 */
const EFFECTIVE_COMMITMENT_CLASSIFICATION_SQL = `
  CASE
    WHEN COALESCE(c.source_classification, '') NOT IN ('public', 'internal', 'client-confidential', 'client-restricted')
      OR COALESCE(e.classification, '') NOT IN ('public', 'internal', 'client-confidential', 'client-restricted')
      THEN 'client-restricted'
    WHEN c.source_classification = 'client-restricted'
      OR e.classification = 'client-restricted'
      THEN 'client-restricted'
    WHEN c.source_classification = 'client-confidential'
      OR e.classification = 'client-confidential'
      THEN 'client-confidential'
    WHEN c.source_classification = 'internal'
      OR e.classification = 'internal'
      THEN 'internal'
    ELSE 'public'
  END`;

/** Minimum token overlap for two commitment texts to count as the same work. */
const COMMITMENT_REVISION_SIMILARITY = 0.5;
const COMMITMENT_SUBJECT_PREFIX = /^(?:i|we|they|it|this|that)\s+/i;

/** Tokens for similarity comparison: words of 3+ chars, deduplicated. */
function commitmentTokens(text: string): Set<string> {
  return new Set(
    text.toLowerCase().match(/[a-z0-9#][a-z0-9#_-]{2,}/g) ?? [],
  );
}

function normalizeCommitmentComparisonText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function stripTrailingClausePunctuation(text: string): string {
  return text.replace(/[.,;:!?]+$/, "");
}

function legacyWholeSegmentRevisionScore(
  orphan: { source_type: string; text: string; due_at?: string | null },
  commitment: DerivedCommitmentInput,
): number {
  if (orphan.source_type !== "explicit_dated_commitment" || commitment.sourceType !== "explicit_dated_commitment") {
    return 0;
  }
  if (orphan.due_at && commitment.dueAt && orphan.due_at !== commitment.dueAt) {
    return 0;
  }

  const normalizedOrphan = normalizeCommitmentComparisonText(orphan.text);
  const normalizedFresh = stripTrailingClausePunctuation(normalizeCommitmentComparisonText(commitment.text));
  if (normalizedFresh.length >= 12 && normalizedOrphan.includes(normalizedFresh)) return 1;

  const withoutSubject = stripTrailingClausePunctuation(normalizedFresh.replace(COMMITMENT_SUBJECT_PREFIX, ""));
  return withoutSubject.length >= 12 && normalizedOrphan.includes(withoutSubject)
    ? 1
    : 0;
}

function resolvedStatusForMissingCommitment(
  existing: { source_type: string; source_fingerprint: string },
): CommitmentStatus {
  if (existing.source_type !== "tracked_next_step") return "cancelled";
  // v2 fingerprints are written only by the canonical structured-status
  // extractor. Old unversioned rows cannot prove that origin once an in-place
  // status rewrite has removed the source text, so retire them conservatively
  // instead of fabricating a completed commitment.
  return existing.source_fingerprint.startsWith(
    CANONICAL_TRACKED_NEXT_STEP_FINGERPRINT_PREFIX,
  ) ? "done" : "cancelled";
}

/** Issue-style references (`#248`) are a stable identity across rewording. */
function issueReferences(text: string): Set<string> {
  return new Set(text.match(/#\d+/g) ?? []);
}

function equalSets(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((value) => b.has(value));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/**
 * Pair commitments that vanished from a source with newly derived ones that are
 * the *same work item reworded*.
 *
 * A commitment's fingerprint is its normalized text, so editing a next step —
 * fixing a typo, appending an issue number — changes its identity. Without this
 * pairing the old row is resolved `done` (with `resolved_at`) while the reworded
 * successor is inserted `open`, so `memory_commitments` reports one live item as
 * both open and completed in a single response, and a rewording silently reads
 * as delivery. We only carry identity over when the texts have meaningful token
 * overlap. Issue references constrain that match: distinct non-empty reference
 * sets are different work, even if the prose overlaps. Ambiguous candidates are
 * left unpaired rather than guessing, while a step that truly disappears still
 * resolves.
 *
 * Exported for tests.
 */
export function pairRevisedCommitments(
  orphans: Array<{ id: string; source_type: string; text: string; due_at?: string | null }>,
  fresh: DerivedCommitmentInput[],
): Map<string, DerivedCommitmentInput> {
  const pairs = new Map<string, DerivedCommitmentInput>();
  const claimed = new Set<string>();

  const scored: Array<{ score: number; orphanId: string; commitment: DerivedCommitmentInput }> = [];
  for (const orphan of orphans) {
    const orphanTokens = commitmentTokens(orphan.text);
    const orphanIssues = issueReferences(orphan.text);
    for (const commitment of fresh) {
      // Never merge across derivation kinds: a tracked next step and an ad-hoc
      // dated commitment are different objects even when worded alike.
      if (commitment.sourceType !== orphan.source_type) continue;
      if (
        orphan.source_type === "explicit_dated_commitment"
        && orphan.due_at
        && commitment.dueAt
        && orphan.due_at !== commitment.dueAt
      ) continue;
      const freshIssues = issueReferences(commitment.text);
      // An issue reference is useful negative evidence, not a shortcut to
      // identity: multiple sequential tasks can legitimately share one issue.
      // If both sides name issue references, their sets must agree exactly.
      if (orphanIssues.size > 0 && freshIssues.size > 0 && !equalSets(orphanIssues, freshIssues)) continue;
      const score = Math.max(
        jaccard(orphanTokens, commitmentTokens(commitment.text)),
        legacyWholeSegmentRevisionScore(orphan, commitment),
      );
      if (score < COMMITMENT_REVISION_SIMILARITY) continue;
      scored.push({ score, orphanId: orphan.id, commitment });
    }
  }

  // Only carry identity through an unambiguous best match on both sides. A
  // deterministic but arbitrary tie would silently merge distinct next steps.
  const bestByOrphan = new Map<string, { score: number; count: number }>();
  const bestByFresh = new Map<string, { score: number; count: number }>();
  for (const candidate of scored) {
    for (const [key, scores] of [[candidate.orphanId, bestByOrphan], [candidate.commitment.fingerprint, bestByFresh]] as const) {
      const current = scores.get(key);
      if (!current || candidate.score > current.score) {
        scores.set(key, { score: candidate.score, count: 1 });
      } else if (candidate.score === current.score) {
        current.count += 1;
      }
    }
  }

  scored.sort((a, b) => b.score - a.score);
  for (const candidate of scored) {
    const orphanBest = bestByOrphan.get(candidate.orphanId);
    const freshBest = bestByFresh.get(candidate.commitment.fingerprint);
    if (
      !orphanBest || !freshBest
      || orphanBest.score !== candidate.score || orphanBest.count !== 1
      || freshBest.score !== candidate.score || freshBest.count !== 1
    ) continue;
    if (pairs.has(candidate.orphanId)) continue;
    if (claimed.has(candidate.commitment.fingerprint)) continue;
    pairs.set(candidate.orphanId, candidate.commitment);
    claimed.add(candidate.commitment.fingerprint);
  }
  return pairs;
}

export function computeCommitmentConfidence(
  sourceType: string,
  semanticRevisionAt: string,
  hasDueDate: boolean,
  text?: string,
): number {
  // Base score by source type
  // tracked_next_step: from status next-steps sections (most reliable)
  // explicit_commitment: explicit commitment phrases in logs
  // explicit_dated_commitment / forward_looking_dated / unknown: implicit mentions
  const baseByType: Record<string, number> = {
    tracked_next_step: 0.90,
    explicit_commitment: 0.80,
    explicit_dated_commitment: 0.70,
    forward_looking_dated: 0.70,
  };
  const baseScore = baseByType[sourceType] ?? 0.70;

  // Staleness decay multiplier (discrete bands)
  const daysSinceUpdate =
    (Date.now() - new Date(semanticRevisionAt).getTime()) / (1000 * 60 * 60 * 24);
  let decayMultiplier: number;
  if (daysSinceUpdate >= 60) {
    decayMultiplier = 0.5;
  } else if (daysSinceUpdate >= 30) {
    decayMultiplier = 0.7;
  } else {
    decayMultiplier = 1.0;
  }

  // Specificity modifier (additive)
  let specificityModifier = 0;
  if (hasDueDate) {
    specificityModifier += 0.05;
  }
  if (text) {
    // Specific names: detect capitalized proper nouns (not at sentence start)
    const hasSpecificNames = /(?<!\.\s{0,5}|\n)\b[A-Z][a-z]{2,}\b/.test(text);
    if (hasSpecificNames) {
      specificityModifier += 0.03;
    }
    // Vague terms reduce confidence
    const hasVagueTerms = /\b(?:eventually|someday|maybe|perhaps|sometime|at some point|when possible)\b/i.test(text);
    if (hasVagueTerms) {
      specificityModifier -= 0.05;
    }
  }

  const raw = baseScore * decayMultiplier + specificityModifier;
  return Math.min(1.0, Math.max(0.0, raw));
}

export interface CommitmentRow {
  id: string;
  namespace: string;
  source_entry_id: string;
  source_type: string;
  source_fingerprint: string;
  text: string;
  due_at: string | null;
  status: CommitmentStatus;
  confidence: number;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  source_key: string | null;
  source_excerpt: string;
  source_classification: ClassificationLevel;
}

export interface ListCommitmentsOptions {
  namespace?: string;
  namespaceMode?: BareNamespaceMode;
  /** Lower bound on the commitment row's reconciliation/update timestamp. */
  since?: string;
  limit?: number;
  offset?: number;
  /**
   * Legacy status convenience: false selects open rows only; true (the
   * default) leaves all commitment statuses eligible. Prefer `statuses` for
   * new callers that need a precise status set.
   */
  includeResolved?: boolean;
  /** Explicit status allow-list. Takes precedence over includeResolved. */
  statuses?: readonly CommitmentStatus[];
  /**
   * Retain open rows and done rows resolved at or after this cutoff. This is
   * intentionally a done-only time predicate, so cancelled and old done rows
   * cannot enter a recent-completions view.
   */
  recentlyDoneSince?: string;
  /** Optional SQL prefilter; canonical canRead remains authoritative in tools.ts. */
  namespaceSelectors?: readonly NamespaceSelector[] | null;
  /** Resolved tracked namespace patterns for pre-limit filtering. */
  trackedPatterns?: readonly string[];
  /** Effective cached/live source classification ceiling for fail-closed pagination. */
  classificationCeiling?: ClassificationLevel;
  /** Caller-visible terminal namespaces suppressed before pagination. */
  excludeNamespaces?: readonly string[];
}

export function syncCommitmentsForEntry(
  db: Database.Database,
  entryId: string,
  derivedCommitments: DerivedCommitmentInput[],
): void {
  const source = db
    .prepare("SELECT id, namespace, key, entry_type, content, classification, updated_at FROM entries WHERE id = ?")
    .get(entryId) as {
      id: string;
      namespace: string;
      key: string | null;
      entry_type: EntryType;
      content: string;
      classification: string | null;
      updated_at: string;
    } | undefined;

  if (!source) return;
  const sourceClassification = normalizeStoredClassification(source.classification);

  const existingRows = db
    .prepare(
      `SELECT id, source_type, source_fingerprint, text, due_at, status, confidence, updated_at, source_classification
       FROM commitments
       WHERE source_entry_id = ?`,
    )
    .all(entryId) as Array<{
      id: string;
      source_type: string;
      source_fingerprint: string;
      text: string;
      due_at: string | null;
      status: CommitmentStatus;
      confidence: number;
      updated_at: string;
      source_classification: string | null;
    }>;

  const existingByFingerprint = new Map(existingRows.map((row) => [row.source_fingerprint, row]));
  const nextFingerprints = new Set(derivedCommitments.map((commitment) => commitment.fingerprint));
  const now = nowUTC();

  const insertCommitment = db.prepare(
    `INSERT INTO commitments
       (id, namespace, source_entry_id, source_type, source_fingerprint, text, due_at, status, confidence, created_at, updated_at, resolved_at, source_classification)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, NULL, ?)`,
  );
  const updateCommitment = db.prepare(
    `UPDATE commitments
     SET namespace = ?, source_type = ?, text = ?, due_at = ?, confidence = ?, status = 'open', updated_at = ?, resolved_at = NULL, source_classification = ?
     WHERE id = ?`,
  );
  const preserveCommitmentDerivation = db.prepare(
    `UPDATE commitments
     SET namespace = ?, confidence = ?, source_classification = ?
     WHERE id = ?`,
  );
  const resolveCommitment = db.prepare(
    `UPDATE commitments
     SET status = ?, updated_at = ?, resolved_at = COALESCE(resolved_at, ?), source_classification = ?
     WHERE id = ? AND status = 'open'`,
  );
  // A rewording carries the row's identity forward: same id and created_at,
  // new fingerprint/text, and a refreshed semantic-revision timestamp.
  const reviseCommitment = db.prepare(
    `UPDATE commitments
     SET namespace = ?, source_fingerprint = ?, text = ?, due_at = ?, confidence = ?,
         status = 'open', updated_at = ?, resolved_at = NULL, source_classification = ?
     WHERE id = ?`,
  );

  // Pair vanished commitments with newly derived ones that are the same work
  // reworded, so an edit is a revision rather than a completion plus an insert.
  const revisionPairs = pairRevisedCommitments(
    existingRows.filter(
      (row) => !nextFingerprints.has(row.source_fingerprint)
        && (
          row.status === "open"
          || (
            row.status === "cancelled"
            && row.source_type === "tracked_next_step"
            && !row.source_fingerprint.startsWith(
              CANONICAL_TRACKED_NEXT_STEP_FINGERPRINT_PREFIX,
            )
          )
        ),
    ),
    derivedCommitments.filter((commitment) => !existingByFingerprint.has(commitment.fingerprint)),
  );
  const revisedFingerprints = new Set([...revisionPairs.values()].map((c) => c.fingerprint));

  const txn = db.transaction(() => {
    if (sourceClassification === "client-restricted") {
      db.prepare("DELETE FROM commitments WHERE source_entry_id = ?").run(source.id);
      return;
    }

    for (const commitment of derivedCommitments) {
      const existing = existingByFingerprint.get(commitment.fingerprint);
      if (existing) {
        const dueAt = commitment.dueAt ?? null;
        const semanticRevision = existing.source_type !== commitment.sourceType
          || existing.text !== commitment.text
          || existing.due_at !== dueAt;

        // Reconciliation runs on every memory_commitments read. Recompute decay
        // from the commitment's stored semantic-revision timestamp without
        // bumping it; metadata-only source touches (such as valid_until) cannot
        // rejuvenate confidence. A resolved row reappearing is a real
        // reactivation and still follows the refresh path.
        if (!semanticRevision && existing.status === "open") {
          const recomputedConfidence = Number.isFinite(Date.parse(existing.updated_at))
            ? computeCommitmentConfidence(
                existing.source_type,
                existing.updated_at,
                existing.due_at !== null,
                existing.text,
              )
            : existing.confidence;
          // Legacy rows may have inflated bases whose true semantic history is
          // unrecoverable, so deliberately avoid a migration/backfill: min()
          // gives immediate monotonicity and lets valid bases converge as they age.
          const preservedConfidence = Math.min(existing.confidence, recomputedConfidence);
          preserveCommitmentDerivation.run(
            source.namespace,
            preservedConfidence,
            sourceClassification,
            existing.id,
          );
          continue;
        }

        updateCommitment.run(
          source.namespace,
          commitment.sourceType,
          commitment.text,
          dueAt,
          commitment.confidence,
          now,
          sourceClassification,
          existing.id,
        );
        continue;
      }

      // Reworded successors are applied through the revision pass below, which
      // keeps the original row's id and created_at instead of inserting a twin.
      if (revisedFingerprints.has(commitment.fingerprint)) continue;

      insertCommitment.run(
        randomUUID(),
        source.namespace,
        source.id,
        commitment.sourceType,
        commitment.fingerprint,
        commitment.text,
        commitment.dueAt ?? null,
        commitment.confidence,
        now,
        source.updated_at,
        sourceClassification,
      );
    }

    for (const [orphanId, commitment] of revisionPairs) {
      reviseCommitment.run(
        source.namespace,
        commitment.fingerprint,
        commitment.text,
        commitment.dueAt ?? null,
        commitment.confidence,
        now,
        sourceClassification,
        orphanId,
      );
    }

    for (const existing of existingRows) {
      if (nextFingerprints.has(existing.source_fingerprint)) continue;
      if (revisionPairs.has(existing.id)) continue;
      const resolvedStatus = resolvedStatusForMissingCommitment(existing);
      resolveCommitment.run(
        resolvedStatus,
        now,
        now,
        stricterClassification(existing.source_classification, sourceClassification),
        existing.id,
      );
    }
  });

  txn();
}

export function listCommitments(
  db: Database.Database,
  options: ListCommitmentsOptions = {},
): CommitmentRow[] {
  const {
    namespace,
    namespaceMode = "exact",
    since,
    limit = 100,
    offset = 0,
    includeResolved = true,
    statuses,
    recentlyDoneSince,
    namespaceSelectors,
    trackedPatterns,
    classificationCeiling,
    excludeNamespaces,
  } = options;
  const clampedLimit = Math.min(Math.max(limit, 1), 200);
  const clampedOffset = Number.isFinite(offset) ? Math.max(Math.floor(offset), 0) : 0;
  const statusFilter = statuses !== undefined
    ? [...new Set(statuses)]
    : includeResolved
      ? undefined
      : (["open"] as const);

  let sql = `
    SELECT c.*,
           e.key AS source_key,
           substr(e.content, 1, 220) AS source_excerpt,
           ${EFFECTIVE_COMMITMENT_CLASSIFICATION_SQL} AS source_classification
    FROM commitments c
    JOIN entries e ON e.id = c.source_entry_id
    WHERE e.is_current = 1
  `;
  const params: unknown[] = [];

  sql = appendNamespaceSqlFilter(
    sql,
    params,
    "c.namespace",
    namespace,
    namespaceMode,
    namespaceSelectors,
  );

  if (trackedPatterns !== undefined) {
    const trackedFilter = trackedPatternsToSqlLike(trackedPatterns, "c.namespace");
    sql += ` AND ${trackedFilter.clause}`;
    params.push(...trackedFilter.params);
  }

  if (classificationCeiling !== undefined) {
    const allowedClassifications = CLASSIFICATION_LEVELS.filter((classification) =>
      compareClassificationLevels(classification, classificationCeiling) <= 0,
    );
    if (allowedClassifications.length === 0) {
      sql += " AND 0";
    } else {
      sql += ` AND ${EFFECTIVE_COMMITMENT_CLASSIFICATION_SQL} IN (${allowedClassifications.map(() => "?").join(", ")})`;
      params.push(...allowedClassifications);
    }
  }

  const excludedNamespaces = [...new Set(excludeNamespaces ?? [])];
  if (excludedNamespaces.length > 0) {
    sql += ` AND c.namespace NOT IN (${excludedNamespaces.map(() => "?").join(", ")})`;
    params.push(...excludedNamespaces);
  }

  if (since) {
    sql += " AND c.updated_at >= ?";
    params.push(since);
  }

  if (statusFilter !== undefined) {
    if (statusFilter.length === 0) {
      sql += " AND 0";
    } else {
      sql += " AND c.status IN (" + statusFilter.map(() => "?").join(", ") + ")";
      params.push(...statusFilter);
    }
  }

  if (recentlyDoneSince !== undefined) {
    sql += " AND (c.status = 'open' OR (c.status = 'done' AND c.resolved_at >= ?))";
    params.push(recentlyDoneSince);
  }

  sql += " ORDER BY CASE WHEN c.due_at IS NULL THEN 1 ELSE 0 END, c.due_at ASC, c.updated_at DESC, c.id ASC LIMIT ? OFFSET ?";
  params.push(clampedLimit, clampedOffset);

  return db.prepare(sql).all(...params) as CommitmentRow[];
}

export interface ClassificationFloorRow {
  namespace_pattern: string;
  min_classification: ClassificationLevel;
  created_at: string;
  updated_at: string;
}

export interface ClassificationAuditRow {
  id: string;
  namespace: string;
  key: string | null;
  entry_type: EntryType;
  classification: ClassificationLevel;
  namespace_floor: ClassificationLevel;
  tags: string;
}

export interface RedactionLogInput {
  sessionId?: string | null;
  principalId: string;
  transportType: TransportType;
  entryId: string;
  entryNamespace: string;
  entryClassification: ClassificationLevel;
  connectionMaxClassification: ClassificationLevel;
  toolName: string;
}

export function listNamespaceClassificationFloors(
  db: Database.Database,
): ClassificationFloorRow[] {
  return listNamespaceClassificationFloorsFromPolicy(db) as ClassificationFloorRow[];
}

export function setNamespaceClassificationFloor(
  db: Database.Database,
  namespacePattern: string,
  minClassification: ClassificationLevel,
  agentId = "munin-admin",
): ClassificationFloorRow {
  validateClassificationPattern(namespacePattern);
  const now = nowUTC();
  const existing = db.prepare(
    `SELECT namespace_pattern, min_classification, created_at, updated_at
     FROM namespace_classification
     WHERE namespace_pattern = ?`,
  ).get(namespacePattern) as ClassificationFloorRow | undefined;

  const txn = db.transaction(() => {
    if (existing) {
      db.prepare(
        `UPDATE namespace_classification
         SET min_classification = ?, updated_at = ?
         WHERE namespace_pattern = ?`,
      ).run(minClassification, now, namespacePattern);
      insertAuditRow(
        db,
        now,
        agentId,
        "classification_floor_update",
        "admin/classification",
        namespacePattern,
        `min_classification ${existing.min_classification} -> ${minClassification}`,
      );
    } else {
      db.prepare(
        `INSERT INTO namespace_classification (namespace_pattern, min_classification, created_at, updated_at)
         VALUES (?, ?, ?, ?)`,
      ).run(namespacePattern, minClassification, now, now);
      insertAuditRow(
        db,
        now,
        agentId,
        "classification_floor_set",
        "admin/classification",
        namespacePattern,
        `min_classification ${minClassification}`,
      );
    }
  });

  txn();
  return db.prepare(
    `SELECT namespace_pattern, min_classification, created_at, updated_at
     FROM namespace_classification
     WHERE namespace_pattern = ?`,
  ).get(namespacePattern) as ClassificationFloorRow;
}

export function listEntriesBelowNamespaceFloor(
  db: Database.Database,
  namespace?: string,
): ClassificationAuditRow[] {
  const floors = listNamespaceClassificationFloors(db);
  let sql = `
    SELECT id, namespace, key, entry_type, classification, tags
    FROM entries
    WHERE 1=1
  `;
  const params: unknown[] = [];

  sql = appendNamespaceSqlFilter(sql, params, "namespace", namespace, "exact");

  sql += " ORDER BY namespace ASC, key ASC, id ASC";

  const rows = db.prepare(sql).all(...params) as Array<{
    id: string;
    namespace: string;
    key: string | null;
    entry_type: EntryType;
    classification: string | null;
    tags: string;
  }>;

  return rows.flatMap((row) => {
    const namespaceFloor = resolveNamespaceClassificationFloorFromRows(row.namespace, floors);
    const classification = normalizeStoredClassification(row.classification);
    if (compareClassificationLevels(classification, namespaceFloor) >= 0) {
      return [];
    }
    return [{
      id: row.id,
      namespace: row.namespace,
      key: row.key,
      entry_type: row.entry_type,
      classification,
      namespace_floor: namespaceFloor,
      tags: row.tags,
    }];
  });
}

export function insertRedactionLog(
  db: Database.Database,
  input: RedactionLogInput,
): void {
  db.prepare(
    `INSERT INTO redaction_log
       (id, session_id, principal_id, transport_type, entry_id, entry_namespace, entry_classification, connection_max_classification, tool_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    input.sessionId ?? null,
    input.principalId,
    input.transportType,
    input.entryId,
    input.entryNamespace,
    input.entryClassification,
    input.connectionMaxClassification,
    input.toolName,
    nowUTC(),
  );
}

export function pruneRedactionLog(
  db: Database.Database,
  retentionDays: number,
): number {
  const cutoff = new Date(Date.now() - (retentionDays * 24 * 60 * 60 * 1000)).toISOString();
  const result = db.prepare("DELETE FROM redaction_log WHERE created_at < ?").run(cutoff);
  return result.changes;
}

// --- Delete operations ---

export interface DeleteInfo {
  /** Total state revisions the delete will remove, including superseded history. */
  stateCount: number;
  /** Current state entries within stateCount. */
  currentStateCount: number;
  /** Superseded state revisions within stateCount. */
  historicalStateCount: number;
  logCount: number;
  keys: string[];
  /**
   * Digest of the exact rows this preview covers. The delete token is bound to it,
   * so a confirmation whose target moved since the preview is refused instead of
   * destroying a revision the caller never saw (#266). Computed from the same
   * queries that produce the counts above, so the fingerprint and the preview can
   * never describe different row sets.
   */
  fingerprint: string;
}

/**
 * Raised when a delete confirmation's fingerprint no longer matches the rows in
 * scope. Thrown from inside the delete transaction so the check and the DELETE
 * observe one snapshot — a second connection committing between an outside check
 * and the DELETE would otherwise reopen the very window this closes (#266).
 */
export class DeletePreviewStaleError extends Error {
  constructor(readonly current: DeleteInfo) {
    super("Delete target changed since the preview was generated.");
    this.name = "DeletePreviewStaleError";
  }
}

/**
 * Raised before a classified/owner-scoped preview can mint a token when its
 * selection cuts through a correction chain. Confirming such a preview would
 * either fail later or, worse, conceal revisions the caller cannot review.
 */
export class DeletePreviewPartialLineageError extends Error {
  constructor() {
    super("Deletion would remove only part of a correction chain or required code-health context; no preview token was generated.");
    this.name = "DeletePreviewPartialLineageError";
  }
}

type DeleteTargetRow = {
  id: string;
  updated_at: string;
  content: string;
  tags: string | null;
  classification: string | null;
  valid_until: string | null;
};

/** Columns every delete-target query must select so the digest sees the whole row. */
const DELETE_TARGET_COLUMNS = "id, updated_at, content, tags, classification, valid_until";

/**
 * Fold one delete-target row into a digest.
 *
 * Every mutable, caller-visible field is hashed, not just `updated_at`: that
 * column has only millisecond resolution, so a rewrite — including a tags-only
 * or classification-only patch — landing in the same millisecond as the preview
 * would otherwise be invisible and a stale token would delete it (#266).
 */
function hashDeleteRow(hash: Hash, row: DeleteTargetRow): void {
  // Escaped-NUL separators so no field value can forge a record boundary.
  for (const field of [row.id, row.updated_at, row.content, row.tags, row.classification, row.valid_until]) {
    hash.update(field ?? "");
    hash.update("\u0000");
  }
}

function classificationInClause(levels: ClassificationLevel[]): string {
  return levels.map(() => "?").join(", ");
}

// Helpers for executeDelete / executeDeleteByClassification

function cleanVecSingleEntry(db: Database.Database, sql: string, params: unknown[]): void {
  const entry = db.prepare(sql).get(...params) as { id: string } | undefined;
  if (entry) {
    db.prepare("DELETE FROM entries_vec WHERE entry_id = ?").run(entry.id);
  }
}

function cleanVecNamespace(db: Database.Database, sql: string, params: unknown[]): void {
  const ids = db.prepare(sql).all(...params) as Array<{ id: string }>;
  const deleteVec = db.prepare("DELETE FROM entries_vec WHERE entry_id = ?");
  for (const { id } of ids) {
    deleteVec.run(id);
  }
}

function buildOwnerClause(allowGlobal: boolean, agentId: string): { clause: string; params: string[] } {
  if (allowGlobal) return { clause: "", params: [] };
  return { clause: " AND COALESCE(owner_principal_id, agent_id) = ?", params: [agentId] };
}

function assertCompleteLineageSelection(
  db: Database.Database,
  selectionSql: string,
  params: unknown[],
): void {
  const partial = db.prepare(
    `SELECT 1 FROM entry_supersessions
     WHERE (predecessor_id IN (${selectionSql})) != (successor_id IN (${selectionSql}))
     LIMIT 1`,
  ).get(...params, ...params);
  if (partial) {
    throw new DeletePreviewPartialLineageError();
  }
}

function assertCompleteCodeHealthReferenceSelection(
  db: Database.Database,
  selectionSql: string,
  params: unknown[],
): void {
  const partial = db.prepare(`
    WITH selected(id) AS (${selectionSql})
    SELECT 1 FROM code_health_record_refs refs
      JOIN code_health_records source
        ON source.principal_id = refs.principal_id AND source.record_id = refs.record_id
      JOIN code_health_records target
        ON target.principal_id = refs.principal_id AND target.record_id = refs.referenced_record_id
     WHERE source.entry_id IS NOT NULL AND target.entry_id IS NOT NULL
       AND ((source.entry_id IN (SELECT id FROM selected)) != (target.entry_id IN (SELECT id FROM selected)))
     LIMIT 1
  `).get(...params);
  if (partial) throw new DeletePreviewPartialLineageError();
}

function deleteLineageForSelection(
  db: Database.Database,
  selectionSql: string,
  params: unknown[],
): void {
  assertCompleteLineageSelection(db, selectionSql, params);
  assertCompleteCodeHealthReferenceSelection(db, selectionSql, params);
  db.prepare(
    `DELETE FROM entry_supersessions
     WHERE predecessor_id IN (${selectionSql}) OR successor_id IN (${selectionSql})`,
  ).run(...params, ...params);
}

function deleteKeyClassified(
  db: Database.Database,
  now: string,
  namespace: string,
  key: string,
  agentId: string,
  allowGlobal: boolean,
  placeholders: string,
  visibleLevels: ClassificationLevel[],
): number {
  const owner = buildOwnerClause(allowGlobal, agentId);
  const stateCond = `namespace = ? AND key = ? AND entry_type = 'state'${owner.clause} AND classification IN (${placeholders})`;
  const selectParams = [namespace, key, ...owner.params, ...visibleLevels];
  const entry = db.prepare(`SELECT id FROM entries WHERE ${stateCond} AND is_current = 1`).get(...selectParams) as { id: string } | undefined;
  if (!entry) return 0;
  const selectionSql = `SELECT id FROM entries WHERE ${stateCond}`;
  if (_vecLoaded) cleanVecNamespace(db, selectionSql, selectParams);
  deleteLineageForSelection(db, selectionSql, selectParams);
  const result = db.prepare(`DELETE FROM entries WHERE ${stateCond}`).run(...selectParams);
  if (result.changes > 0) {
    insertAuditRow(db, now, agentId, "delete", namespace, key, null, entry?.id ?? null);
  }
  return result.changes > 0 ? 1 : 0;
}

function deleteNamespaceClassified(
  db: Database.Database,
  now: string,
  namespace: string,
  agentId: string,
  allowGlobal: boolean,
  placeholders: string,
  visibleLevels: ClassificationLevel[],
): number {
  const owner = buildOwnerClause(allowGlobal, agentId);
  const nsCond = `namespace = ?${owner.clause} AND classification IN (${placeholders})`;
  const params = [namespace, ...owner.params, ...visibleLevels];
  const selectionSql = `SELECT id FROM entries WHERE ${nsCond}`;
  deleteLineageForSelection(db, selectionSql, params);
  const result = db.prepare(`DELETE FROM entries WHERE ${nsCond}`).run(...params);
  if (result.changes > 0) {
    insertAuditRow(db, now, agentId, "namespace_delete", namespace, null, `deleted ${result.changes} entries (classification-scoped)`);
  }
  return result.changes;
}

function deleteKeySingle(
  db: Database.Database,
  now: string,
  namespace: string,
  key: string,
  agentId: string,
  allowGlobal: boolean,
): number {
  const owner = buildOwnerClause(allowGlobal, agentId);
  const stateCond = `namespace = ? AND key = ? AND entry_type = 'state'${owner.clause}`;
  const params = [namespace, key, ...owner.params];
  const entry = db.prepare(`SELECT id FROM entries WHERE ${stateCond} AND is_current = 1`).get(...params) as { id: string } | undefined;
  if (!entry) return 0;
  const selectionSql = `SELECT id FROM entries WHERE ${stateCond}`;
  if (_vecLoaded) cleanVecNamespace(db, selectionSql, params);
  deleteLineageForSelection(db, selectionSql, params);
  const result = db.prepare(`DELETE FROM entries WHERE ${stateCond}`).run(...params);
  if (result.changes > 0) {
    insertAuditRow(db, now, agentId, "delete", namespace, key, null, entry?.id ?? null);
  }
  return result.changes > 0 ? 1 : 0;
}

function deleteNamespaceSingle(
  db: Database.Database,
  now: string,
  namespace: string,
  agentId: string,
  allowGlobal: boolean,
): number {
  const owner = buildOwnerClause(allowGlobal, agentId);
  const nsCond = `namespace = ?${owner.clause}`;
  const params = [namespace, ...owner.params];
  const selectionSql = `SELECT id FROM entries WHERE ${nsCond}`;
  deleteLineageForSelection(db, selectionSql, params);
  const result = db.prepare(`DELETE FROM entries WHERE ${nsCond}`).run(...params);
  if (result.changes > 0) {
    insertAuditRow(db, now, agentId, "namespace_delete", namespace, null, `deleted ${result.changes} entries`);
  }
  return result.changes;
}

export function previewDelete(
  db: Database.Database,
  namespace: string,
  key?: string,
  agentId = "default",
  allowGlobalNamespaceDelete = false,
): DeleteInfo {
  const hash = createHash("sha256");

  if (key) {
    const sql = allowGlobalNamespaceDelete
      ? `SELECT ${DELETE_TARGET_COLUMNS}, is_current FROM entries WHERE namespace = ? AND key = ? AND entry_type = 'state' ORDER BY id`
      : `SELECT ${DELETE_TARGET_COLUMNS}, is_current FROM entries WHERE namespace = ? AND key = ? AND entry_type = 'state' AND COALESCE(owner_principal_id, agent_id) = ? ORDER BY id`;
    const params = allowGlobalNamespaceDelete ? [namespace, key] : [namespace, key, agentId];
    const selectionSql = allowGlobalNamespaceDelete
      ? "SELECT id FROM entries WHERE namespace = ? AND key = ? AND entry_type = 'state'"
      : "SELECT id FROM entries WHERE namespace = ? AND key = ? AND entry_type = 'state' AND COALESCE(owner_principal_id, agent_id) = ?";
    assertCompleteLineageSelection(db, selectionSql, params);
    let stateCount = 0;
    let currentStateCount = 0;
    for (const entry of db.prepare(sql).iterate(...params) as Iterable<DeleteTargetRow & { is_current: number }>) {
      stateCount += 1;
      currentStateCount += entry.is_current;
      hashDeleteRow(hash, entry);
    }
    return {
      stateCount,
      currentStateCount,
      historicalStateCount: stateCount - currentStateCount,
      logCount: 0,
      keys: currentStateCount > 0 ? [key] : [],
      fingerprint: hash.digest("hex"),
    };
  }

  const stateSql = allowGlobalNamespaceDelete
    ? `SELECT key, ${DELETE_TARGET_COLUMNS}, is_current FROM entries WHERE namespace = ? AND entry_type = 'state' ORDER BY key, id`
    : `SELECT key, ${DELETE_TARGET_COLUMNS}, is_current FROM entries WHERE namespace = ? AND entry_type = 'state' AND COALESCE(owner_principal_id, agent_id) = ? ORDER BY key, id`;
  const stateParams = allowGlobalNamespaceDelete ? [namespace] : [namespace, agentId];

  const logSql = allowGlobalNamespaceDelete
    ? `SELECT ${DELETE_TARGET_COLUMNS} FROM entries WHERE namespace = ? AND entry_type = 'log' ORDER BY id`
    : `SELECT ${DELETE_TARGET_COLUMNS} FROM entries WHERE namespace = ? AND entry_type = 'log' AND COALESCE(owner_principal_id, agent_id) = ? ORDER BY id`;
  const logParams = allowGlobalNamespaceDelete ? [namespace] : [namespace, agentId];

  // Streamed, not materialised: a namespace delete may cover thousands of rows
  // and the digest needs their content, which we never want to hold at once.
  const selectionSql = allowGlobalNamespaceDelete
    ? "SELECT id FROM entries WHERE namespace = ?"
    : "SELECT id FROM entries WHERE namespace = ? AND COALESCE(owner_principal_id, agent_id) = ?";
  assertCompleteLineageSelection(db, selectionSql, stateParams);
  assertCompleteCodeHealthReferenceSelection(db, selectionSql, stateParams);
  const keys: string[] = [];
  let stateCount = 0;
  let currentStateCount = 0;
  for (const row of db.prepare(stateSql).iterate(...stateParams) as Iterable<{ key: string; is_current: number } & DeleteTargetRow>) {
    stateCount += 1;
    currentStateCount += row.is_current;
    if (row.is_current === 1) keys.push(row.key);
    hashDeleteRow(hash, row);
  }
  let logCount = 0;
  for (const row of db.prepare(logSql).iterate(...logParams) as Iterable<DeleteTargetRow>) {
    logCount += 1;
    hashDeleteRow(hash, row);
  }

  return {
    stateCount,
    currentStateCount,
    historicalStateCount: stateCount - currentStateCount,
    logCount,
    keys,
    fingerprint: hash.digest("hex"),
  };
}

export function previewDeleteByClassification(
  db: Database.Database,
  namespace: string,
  maxClassification: ClassificationLevel,
  key?: string,
  agentId = "default",
  allowGlobalNamespaceDelete = false,
): DeleteInfo {
  const visibleLevels = getVisibleClassificationLevels(maxClassification);
  const placeholders = classificationInClause(visibleLevels);
  const hash = createHash("sha256");

  if (key) {
    const sql = allowGlobalNamespaceDelete
      ? `SELECT ${DELETE_TARGET_COLUMNS}, is_current FROM entries
         WHERE namespace = ? AND key = ? AND entry_type = 'state'
           AND classification IN (${placeholders}) ORDER BY id`
      : `SELECT ${DELETE_TARGET_COLUMNS}, is_current FROM entries
         WHERE namespace = ? AND key = ? AND entry_type = 'state'
           AND COALESCE(owner_principal_id, agent_id) = ?
           AND classification IN (${placeholders}) ORDER BY id`;
    const params = allowGlobalNamespaceDelete
      ? [namespace, key, ...visibleLevels]
      : [namespace, key, agentId, ...visibleLevels];
    const selectionSql = allowGlobalNamespaceDelete
      ? `SELECT id FROM entries WHERE namespace = ? AND key = ? AND entry_type = 'state' AND classification IN (${placeholders})`
      : `SELECT id FROM entries WHERE namespace = ? AND key = ? AND entry_type = 'state' AND COALESCE(owner_principal_id, agent_id) = ? AND classification IN (${placeholders})`;
    assertCompleteLineageSelection(db, selectionSql, params);
    let stateCount = 0;
    let currentStateCount = 0;
    for (const entry of db.prepare(sql).iterate(...params) as Iterable<DeleteTargetRow & { is_current: number }>) {
      stateCount += 1;
      currentStateCount += entry.is_current;
      hashDeleteRow(hash, entry);
    }
    return {
      stateCount,
      currentStateCount,
      historicalStateCount: stateCount - currentStateCount,
      logCount: 0,
      keys: currentStateCount > 0 ? [key] : [],
      fingerprint: hash.digest("hex"),
    };
  }

  const stateSql = allowGlobalNamespaceDelete
    ? `SELECT key, ${DELETE_TARGET_COLUMNS}, is_current FROM entries
       WHERE namespace = ? AND entry_type = 'state'
         AND classification IN (${placeholders})
       ORDER BY key, id`
    : `SELECT key, ${DELETE_TARGET_COLUMNS}, is_current FROM entries
       WHERE namespace = ? AND entry_type = 'state'
         AND COALESCE(owner_principal_id, agent_id) = ?
         AND classification IN (${placeholders})
       ORDER BY key, id`;
  const stateParams = allowGlobalNamespaceDelete
    ? [namespace, ...visibleLevels]
    : [namespace, agentId, ...visibleLevels];

  const logSql = allowGlobalNamespaceDelete
    ? `SELECT ${DELETE_TARGET_COLUMNS} FROM entries
       WHERE namespace = ? AND entry_type = 'log'
         AND classification IN (${placeholders})
       ORDER BY id`
    : `SELECT ${DELETE_TARGET_COLUMNS} FROM entries
       WHERE namespace = ? AND entry_type = 'log'
         AND COALESCE(owner_principal_id, agent_id) = ?
         AND classification IN (${placeholders})
       ORDER BY id`;
  const logParams = allowGlobalNamespaceDelete
    ? [namespace, ...visibleLevels]
    : [namespace, agentId, ...visibleLevels];

  const selectionSql = allowGlobalNamespaceDelete
    ? `SELECT id FROM entries WHERE namespace = ? AND classification IN (${placeholders})`
    : `SELECT id FROM entries WHERE namespace = ? AND COALESCE(owner_principal_id, agent_id) = ? AND classification IN (${placeholders})`;
  assertCompleteLineageSelection(db, selectionSql, stateParams);
  assertCompleteCodeHealthReferenceSelection(db, selectionSql, stateParams);
  const keys: string[] = [];
  let stateCount = 0;
  let currentStateCount = 0;
  for (const row of db.prepare(stateSql).iterate(...stateParams) as Iterable<{ key: string; is_current: number } & DeleteTargetRow>) {
    stateCount += 1;
    currentStateCount += row.is_current;
    if (row.is_current === 1) keys.push(row.key);
    hashDeleteRow(hash, row);
  }
  let logCount = 0;
  for (const row of db.prepare(logSql).iterate(...logParams) as Iterable<DeleteTargetRow>) {
    logCount += 1;
    hashDeleteRow(hash, row);
  }

  return {
    stateCount,
    currentStateCount,
    historicalStateCount: stateCount - currentStateCount,
    logCount,
    keys,
    fingerprint: hash.digest("hex"),
  };
}

export function executeDeleteByClassification(
  db: Database.Database,
  namespace: string,
  maxClassification: ClassificationLevel,
  key?: string,
  agentId = "default",
  allowGlobalNamespaceDelete = false,
  expectedFingerprint?: string,
): number {
  const now = nowUTC();
  const visibleLevels = getVisibleClassificationLevels(maxClassification);
  const placeholders = classificationInClause(visibleLevels);

  const txn = db.transaction(() => {
    if (expectedFingerprint !== undefined) {
      const current = previewDeleteByClassification(db, namespace, maxClassification, key, agentId, allowGlobalNamespaceDelete);
      if (current.fingerprint !== expectedFingerprint) throw new DeletePreviewStaleError(current);
    }
    // App-level vec cleanup (no SQL trigger — extension may not be loaded)
    if (_vecLoaded) {
      const owner = buildOwnerClause(allowGlobalNamespaceDelete, agentId);
      if (key) {
        const cond = `namespace = ? AND key = ? AND entry_type = 'state'${owner.clause} AND classification IN (${placeholders})`;
        cleanVecSingleEntry(db, `SELECT id FROM entries WHERE ${cond}`, [namespace, key, ...owner.params, ...visibleLevels]);
      } else {
        const cond = `namespace = ?${owner.clause} AND classification IN (${placeholders})`;
        cleanVecNamespace(db, `SELECT id FROM entries WHERE ${cond}`, [namespace, ...owner.params, ...visibleLevels]);
      }
    }

    if (key) {
      return deleteKeyClassified(db, now, namespace, key, agentId, allowGlobalNamespaceDelete, placeholders, visibleLevels);
    }
    return deleteNamespaceClassified(db, now, namespace, agentId, allowGlobalNamespaceDelete, placeholders, visibleLevels);
  });

  return txn();
}

export function executeDelete(
  db: Database.Database,
  namespace: string,
  key?: string,
  agentId = "default",
  allowGlobalNamespaceDelete = false,
  expectedFingerprint?: string,
): number {
  const now = nowUTC();

  const txn = db.transaction(() => {
    if (expectedFingerprint !== undefined) {
      const current = previewDelete(db, namespace, key, agentId, allowGlobalNamespaceDelete);
      if (current.fingerprint !== expectedFingerprint) throw new DeletePreviewStaleError(current);
    }
    // App-level vec cleanup (no SQL trigger — extension may not be loaded)
    if (_vecLoaded) {
      const owner = buildOwnerClause(allowGlobalNamespaceDelete, agentId);
      if (key) {
        const cond = `namespace = ? AND key = ? AND entry_type = 'state'${owner.clause}`;
        cleanVecSingleEntry(db, `SELECT id FROM entries WHERE ${cond}`, [namespace, key, ...owner.params]);
      } else {
        const cond = `namespace = ?${owner.clause}`;
        cleanVecNamespace(db, `SELECT id FROM entries WHERE ${cond}`, [namespace, ...owner.params]);
      }
    }

    if (key) {
      return deleteKeySingle(db, now, namespace, key, agentId, allowGlobalNamespaceDelete);
    }
    return deleteNamespaceSingle(db, now, namespace, agentId, allowGlobalNamespaceDelete);
  });

  return txn();
}

// --- Semantic search operations ---

export interface SemanticQueryOptions {
  queryEmbedding: Buffer;
  namespace?: string;
  /**
   * Bare namespaces default to subtree matching for the normal production
   * semantic path. The exactNamespaceScan benchmark path preserves its
   * original exact-only bare-namespace semantics unless a caller explicitly
   * opts back into subtree matching here.
   */
  namespaceMode?: BareNamespaceMode;
  /** Internal-only namespace prefilter, already intersected with access rules. */
  namespaceSelectors?: readonly NamespaceSelector[] | null;
  entryType?: EntryType;
  tags?: string[];
  limit?: number;
  includeExpired?: boolean;
  since?: string;
  until?: string;
  /**
   * Optional maximum vec0 distance (L2 over normalized embeddings). When set,
   * candidates whose distance exceeds this cutoff are dropped — this prevents
   * pure-KNN search from returning unrelated "nearest" neighbours when nothing
   * is actually close. Unset (default) preserves the prior unbounded behavior.
   */
  maxDistance?: number;
  /**
   * Benchmark-only: exact namespace-local KNN. When true AND `namespace` is
   * set, distances are computed over ONLY the in-namespace vectors (via
   * vec_distance_L2) instead of the global vec0 KNN window — reproduces true
   * per-namespace KNN with no dependence on vec0's k<=4096 ceiling. Requires
   * `namespace`. Unset preserves the default global-KNN path.
   */
  exactNamespaceScan?: boolean;
  /**
   * The name of the embedding model that generated `queryEmbedding`. When set,
   * only corpus entries whose `embedding_model` equals this value are eligible
   * as candidates — entries from a different model space are dropped BEFORE
   * they enter results. This is the primary mixed-space guard: the query and
   * corpus vectors MUST come from the same model to produce meaningful
   * distances.
   *
   * Production callers (src/tools.ts) pass `getActiveEmbeddingModel()` here.
   * The CI hybrid gate passes the model recorded in the frozen-embeddings
   * fixture (`fixture.model`) so the invariant holds over committed vectors
   * without requiring the fixture to use the currently-active default model.
   *
   * When unset (undefined), no model filter is applied — backward-compatible
   * with callers that do not yet supply a model name.
   */
  queryEmbeddingModel?: string;
  /** Canonical embedding manifest. Exact-match before ranking; NULL legacy vectors are excluded. */
  queryEmbeddingIdentity?: string;
}

export function queryEntriesSemantic(
  db: Database.Database,
  options: SemanticQueryOptions,
): Entry[] {
  return queryEntriesSemanticScored(db, options).map((result) => result.entry);
}

interface SemanticFilterOptions {
  namespaceSelectors?: readonly NamespaceSelector[] | null;
  entryType?: EntryType;
  tags?: string[];
  includeExpired: boolean;
  since?: string;
  until?: string;
  now: string;
}

function passesSemanticFilters(entry: Entry, opts: SemanticFilterOptions): boolean {
  if (entry.is_current !== 1) return false;
  if ((JSON.parse(entry.tags) as string[]).includes("code-health:evidence-v1")) return false;
  if (opts.namespaceSelectors !== undefined && opts.namespaceSelectors !== null) {
    if (!matchesNamespaceSelectors(entry.namespace, opts.namespaceSelectors)) return false;
  }
  if (opts.entryType && entry.entry_type !== opts.entryType) return false;
  if (!opts.includeExpired && isEntryExpired(entry, opts.now)) return false;
  if (opts.tags && opts.tags.length > 0) {
    const entryTags: string[] = JSON.parse(entry.tags);
    if (!opts.tags.every((t) => entryTags.includes(t))) return false;
  }
  if (opts.since && entry.updated_at < opts.since) return false;
  if (opts.until && entry.updated_at > opts.until) return false;
  return true;
}

export function queryEntriesSemanticScored(
  db: Database.Database,
  options: SemanticQueryOptions,
): SemanticQueryResult[] {
  const {
    queryEmbedding,
    namespace,
    namespaceMode,
    namespaceSelectors,
    entryType,
    tags,
    limit = 10,
    includeExpired = false,
    since,
    until,
    maxDistance,
    queryEmbeddingModel,
    queryEmbeddingIdentity,
  } = options;
  const clampedLimit = clampQueryLimit(limit, options);
  const now = nowUTC();
  const effectiveNamespaceMode = namespaceMode ?? (options.exactNamespaceScan === true ? "exact" : "subtree");
  const resolvedNamespaceSelectors = resolveNamespaceSelectorScope(
    namespace,
    effectiveNamespaceMode,
    namespaceSelectors,
  );

  // Exact namespace-local scan (benchmark-only).
  // When exactNamespaceScan is true and a namespace is given, compute distances
  // over ONLY the in-namespace vectors via vec_distance_L2 — no global KNN
  // window, no dependence on vec0's k<=4096 ceiling.  Correct for corpora of
  // any size.  Falls through to the default global-KNN path when namespace is
  // unset (defensive; callers should not set this without a namespace).
  if (options.exactNamespaceScan === true && namespace) {
    let sql = `
      SELECT e.*, vec_distance_L2(v.embedding, ?) AS distance
      FROM entries_vec v
      JOIN entries e ON e.id = v.entry_id
      WHERE e.is_current = 1`;
    const params: unknown[] = [queryEmbedding];
    sql = appendNamespaceSqlFilter(sql, params, "e.namespace", namespace, effectiveNamespaceMode, namespaceSelectors);

    // Mixed-space guard: only consider corpus entries generated by the same
    // model as the query embedding. Skipped when queryEmbeddingModel is unset
    // (backward-compatible).
    if (queryEmbeddingModel !== undefined) {
      sql += " AND e.embedding_model = ?";
      params.push(queryEmbeddingModel);
    }
    if (queryEmbeddingIdentity !== undefined) {
      sql += " AND e.embedding_identity = ?";
      params.push(queryEmbeddingIdentity);
    }

    if (entryType) {
      sql += " AND e.entry_type = ?";
      params.push(entryType);
    }
    if (!includeExpired) {
      sql += " AND (e.entry_type != 'state' OR e.valid_until IS NULL OR e.valid_until > ?)";
      params.push(now);
    }
    if (tags && tags.length > 0) {
      for (const tag of tags) {
        sql += " AND EXISTS (SELECT 1 FROM json_each(e.tags) WHERE value = ?)";
        params.push(tag);
      }
    }
    if (since) {
      sql += " AND e.updated_at >= ?";
      params.push(since);
    }
    if (until) {
      sql += " AND e.updated_at <= ?";
      params.push(until);
    }

    sql += " ORDER BY distance, e.rowid LIMIT ?";
    params.push(clampedLimit);

    const rows = db.prepare(sql).all(...params) as Array<Entry & { distance: number }>;

    const filterOpts: SemanticFilterOptions = {
      namespaceSelectors: resolvedNamespaceSelectors,
      entryType,
      tags,
      includeExpired,
      since,
      until,
      now,
    };
    const results: SemanticQueryResult[] = [];

    for (const row of rows) {
      if (results.length >= clampedLimit) break;
      if (maxDistance !== undefined && row.distance > maxDistance) break;
      const { distance, ...entry } = row;
      if (!passesSemanticFilters(entry as Entry, filterOpts)) continue;
      results.push({ entry: entry as Entry, distance, rank: results.length + 1 });
    }

    return results;
  }

  // With a model or identity filter, the global vec0 KNN window can be
  // starved: if more than knnFetch stale-model vectors rank closer than the
  // active-model candidates, the KNN window fills with entries that are then
  // filtered out — returning empty results even though valid vectors exist.
  //
  // Use an exact vec_distance_L2 scan pre-filtered by model and identity so
  // only compatible vectors are scored. No ANN window, no starvation.
  // This mirrors the exactNamespaceScan path; it is the correct semantics for
  // a model-filtered search and is acceptable in production because:
  //   a) The scan is bounded to the model-matched subset (convergence shrinks
  //      this to ~0 stale rows once the worker finishes re-embedding).
  //   b) Correctness beats latency — returning mixed-space noise is far worse
  //      than a slightly slower scan during the convergence window.
  if (queryEmbeddingModel !== undefined || queryEmbeddingIdentity !== undefined) {
    let sql = `
      SELECT e.*, vec_distance_L2(v.embedding, ?) AS distance
      FROM entries_vec v
      JOIN entries e ON e.id = v.entry_id
      WHERE e.is_current = 1`;
    const params: unknown[] = [queryEmbedding];
    if (queryEmbeddingModel !== undefined) {
      sql += " AND e.embedding_model = ?";
      params.push(queryEmbeddingModel);
    }
    if (queryEmbeddingIdentity !== undefined) {
      sql += " AND e.embedding_identity = ?";
      params.push(queryEmbeddingIdentity);
    }

    sql = appendNamespaceSqlFilter(sql, params, "e.namespace", namespace, effectiveNamespaceMode, namespaceSelectors);

    if (entryType) {
      sql += " AND e.entry_type = ?";
      params.push(entryType);
    }
    if (!includeExpired) {
      sql += " AND (e.entry_type != 'state' OR e.valid_until IS NULL OR e.valid_until > ?)";
      params.push(now);
    }
    if (tags && tags.length > 0) {
      for (const tag of tags) {
        sql += " AND EXISTS (SELECT 1 FROM json_each(e.tags) WHERE value = ?)";
        params.push(tag);
      }
    }
    if (since) {
      sql += " AND e.updated_at >= ?";
      params.push(since);
    }
    if (until) {
      sql += " AND e.updated_at <= ?";
      params.push(until);
    }

    sql += " ORDER BY distance, e.rowid LIMIT ?";
    params.push(clampedLimit);

    const rows = db.prepare(sql).all(...params) as Array<Entry & { distance: number }>;
    const filterOpts: SemanticFilterOptions = {
      namespaceSelectors: resolvedNamespaceSelectors,
      entryType,
      tags,
      includeExpired,
      since,
      until,
      now,
    };
    const results: SemanticQueryResult[] = [];

    for (const row of rows) {
      if (results.length >= clampedLimit) break;
      if (maxDistance !== undefined && row.distance > maxDistance) break;
      const { distance, ...entry } = row;
      if (!passesSemanticFilters(entry as Entry, filterOpts)) continue;
      results.push({ entry: entry as Entry, distance, rank: results.length + 1 });
    }

    return results;
  }

  // Default path: global vec0 KNN then filter.
  // Fetch enough KNN candidates to satisfy clampedLimit after filtering.
  // vec0 KNN queries can't include tag/namespace predicates, so we
  // over-fetch and filter inline, stopping once we have enough matches.
  // Only reached without model/identity filters (backward-compat, or
  // callers that opt out of the model guard explicitly).
  const knnFetch = Math.min(Math.max(clampedLimit * 10, 100), MAX_QUERY_PROBE_LIMIT);

  // KNN query via vec0
  const vecResults = db
    .prepare(
      `SELECT v.entry_id, v.distance
       FROM entries_vec v
       WHERE v.embedding MATCH ? AND k = ?
       ORDER BY v.distance`,
    )
    .all(queryEmbedding, knnFetch) as Array<{ entry_id: string; distance: number }>;

  if (vecResults.length === 0) return [];

  // Fetch full entries and apply ALL filters (namespace, type, tags).
  const getEntry = db.prepare("SELECT * FROM entries WHERE id = ? AND is_current = 1");
  const results: SemanticQueryResult[] = [];
  const filterOpts: SemanticFilterOptions = {
    namespaceSelectors: resolvedNamespaceSelectors,
    entryType,
    tags,
    includeExpired,
    since,
    until,
    now,
  };

  for (const { entry_id, distance } of vecResults) {
    if (results.length >= clampedLimit) break;

    // Distance cutoff: vec0 returns candidates in ascending distance order, so
    // once we exceed the cutoff every remaining candidate is farther — stop.
    if (maxDistance !== undefined && distance > maxDistance) break;

    const entry = getEntry.get(entry_id) as Entry | undefined;
    if (!entry) continue;

    if (!passesSemanticFilters(entry, filterOpts)) continue;

    results.push({
      entry,
      distance,
      rank: results.length + 1,
    });
  }

  return results;
}

export interface HybridQueryOptions {
  ftsOptions: QueryOptions;
  semanticOptions: SemanticQueryOptions;
  /**
   * Optional relaxed FTS query to retry with when the primary FTS query
   * returns zero matches. Lets the hybrid path mirror the lexical-mode
   * relaxed-token fallback: a natural-language question with more words
   * than any single entry contains should still surface lexical signal
   * via an OR-of-content-terms retry before the result collapses to
   * semantic-only.
   */
  ftsFallbackOptions?: QueryOptions;
}

export interface HybridQueryScored {
  results: HybridQueryResult[];
  ftsRelaxed: boolean;
}

export function queryEntriesHybrid(
  db: Database.Database,
  options: HybridQueryOptions,
): Entry[] {
  return queryEntriesHybridScored(db, options).results.map((result) => result.entry);
}

export function queryEntriesHybridScored(
  db: Database.Database,
  options: HybridQueryOptions,
): HybridQueryScored {
  const { ftsOptions, semanticOptions, ftsFallbackOptions } = options;
  const isProbe = hasQueryProbeLimit(ftsOptions)
    || hasQueryProbeLimit(semanticOptions)
    || (ftsFallbackOptions !== undefined && hasQueryProbeLimit(ftsFallbackOptions));
  const maxLimit = isProbe ? MAX_QUERY_PROBE_LIMIT : MAX_QUERY_LIMIT;
  const limit = Math.min(Math.max(ftsOptions.limit ?? 10, 1), maxLimit);

  // Over-fetch from both sources (5x limit per Codex finding)
  const overFetchLimit = Math.min(limit * 5, maxLimit);
  const withFetchLimit = <T extends { limit?: number }>(queryOptions: T): T & { limit: number } => {
    const boundedOptions = { ...queryOptions, limit: overFetchLimit };
    return isProbe ? withQueryProbeLimit(boundedOptions) : boundedOptions;
  };

  let ftsResults = queryEntriesLexicalScored(db, withFetchLimit(ftsOptions));
  let ftsRelaxed = false;
  if (ftsResults.length === 0 && ftsFallbackOptions) {
    const relaxed = queryEntriesLexicalScored(db, withFetchLimit(ftsFallbackOptions));
    if (relaxed.length > 0) {
      ftsResults = relaxed;
      ftsRelaxed = true;
    }
  }
  const vecResults = queryEntriesSemanticScored(db, withFetchLimit(semanticOptions));

  // Build 1-indexed rank maps
  const ftsRanks = new Map<string, number>();
  const ftsScores = new Map<string, number>();
  ftsResults.forEach((result) => {
    ftsRanks.set(result.entry.id, result.rank);
    ftsScores.set(result.entry.id, result.score);
  });

  const vecRanks = new Map<string, number>();
  const vecDistances = new Map<string, number>();
  vecResults.forEach((result) => {
    vecRanks.set(result.entry.id, result.rank);
    vecDistances.set(result.entry.id, result.distance);
  });

  // Collect all unique entry IDs
  const allIds = new Set<string>([...ftsRanks.keys(), ...vecRanks.keys()]);

  // RRF scoring (k = 60)
  const k = 60;
  const scored: HybridQueryResult[] = [];

  // Build entry map for quick lookup
  const entryMap = new Map<string, Entry>();
  for (const result of ftsResults) entryMap.set(result.entry.id, result.entry);
  for (const result of vecResults) entryMap.set(result.entry.id, result.entry);

  for (const id of allIds) {
    const entry = entryMap.get(id)!;
    let score = 0;

    const ftsRank = ftsRanks.get(id);
    const vecRank = vecRanks.get(id);

    // No Infinity sentinel — explicit conditional (Codex finding #6)
    if (ftsRank !== undefined) {
      score += 1 / (k + ftsRank);
    }
    if (vecRank !== undefined) {
      score += 1 / (k + vecRank);
    }

    scored.push({
      entry,
      score,
      lexicalRank: ftsRank,
      lexicalScore: ftsScores.get(id),
      semanticRank: vecRank,
      semanticDistance: vecDistances.get(id),
    });
  }

  // Score descending; ties by lexical rank, semantic rank, then id
  scored.sort(compareHybridResults);

  return { results: scored.slice(0, limit), ftsRelaxed };
}

// --- Vec helpers (used by embeddings.ts) ---

export function storeEmbedding(
  db: Database.Database,
  entryId: string,
  embedding: Buffer,
  model: string,
  identity?: string,
): void {
  db.transaction(() => {
    const current = db.prepare(
      "SELECT 1 FROM entries WHERE id = ? AND is_current = 1",
    ).get(entryId);
    if (!current) {
      db.prepare("DELETE FROM entries_vec WHERE entry_id = ?").run(entryId);
      return;
    }
    // vec0 has no UPSERT. Keep replacement and provenance in one transaction.
    db.prepare("DELETE FROM entries_vec WHERE entry_id = ?").run(entryId);
    db.prepare(
      "INSERT INTO entries_vec (entry_id, embedding) VALUES (?, ?)",
    ).run(entryId, embedding);
    db.prepare(
      `UPDATE entries SET embedding_status = 'generated', embedding_model = ?, embedding_identity = ?,
              embedding_claimed_at = NULL, embedding_claim_token = NULL
        WHERE id = ?`,
    ).run(model, identity ?? null, entryId);
  })();
}

export function removeEmbedding(
  db: Database.Database,
  entryId: string,
): void {
  db.prepare("DELETE FROM entries_vec WHERE entry_id = ?").run(entryId);
}

// --- Task filtering ---

/**
 * Returns the set of `tasks/*` namespaces (excluding `tasks`, `tasks/admin`,
 * `tasks/_heartbeat`) where the `status` state entry has a `completed` or
 * `failed` tag.  Used to suppress finished task-run namespaces from default
 * listings.
 */
export function getCompletedTaskNamespaces(db: Database.Database): Set<string> {
  const rows = db
    .prepare(
      `SELECT e.namespace FROM entries e, json_each(e.tags) t
       WHERE e.namespace LIKE 'tasks/%'
         AND e.namespace NOT IN ('tasks/admin', 'tasks/_heartbeat')
         AND e.entry_type = 'state'
         AND e.is_current = 1
         AND e.key = 'status'
         AND t.value IN ('completed', 'failed')
       GROUP BY e.namespace`,
    )
    .all() as Array<{ namespace: string }>;
  return new Set(rows.map((r) => r.namespace));
}

/**
 * Returns the set of namespaces whose `status` state entry carries a
 * terminal lifecycle tag (`completed`, `archived`, `stopped`, or `failed`).
 *
 * Used by commitment extraction to suppress derivations from entries that
 * live in an already-resolved namespace: task result documents,
 * post-mortems, and archived projects typically contain forward-looking
 * dated language that is historical, not an open commitment.
 */
export function getResolvedNamespaces(db: Database.Database): Set<string> {
  const rows = db
    .prepare(
      `SELECT e.namespace FROM entries e, json_each(e.tags) t
       WHERE e.entry_type = 'state'
         AND e.is_current = 1
         AND e.key = 'status'
         AND t.value IN ('completed', 'archived', 'stopped', 'failed')
       GROUP BY e.namespace`,
    )
    .all() as Array<{ namespace: string }>;
  return new Set(rows.map((r) => r.namespace));
}

// --- Retrieval analytics ---

// Correlation window: 5 minutes
const RETRIEVAL_CORRELATION_WINDOW_MS = 5 * 60 * 1000;

// Retention period for sessions cursor cache: 7 days
const RETRIEVAL_SESSION_RETENTION_DAYS = 7;

export interface RetrievalEventInput {
  sessionId: string;
  toolName: "memory_query" | "memory_orient" | "memory_attention";
  queryText?: string;
  /** Namespace filter of the call; excluded namespaces are not recorded. */
  scopeNamespace?: string | null;
  requestedMode?: string;
  actualMode?: string;
  resultIds: string[];
  resultNamespaces: string[];
  resultRanks: number[];
  /** True when this event is a continuation page from the same frozen query snapshot. */
  isPaginationContinuation?: boolean;
  /** Wall-clock query latency in milliseconds. Recorded for memory_query only,
   *  so the health retrieval section can report p50/p95 latency percentiles. */
  durationMs?: number;
  detail?: Record<string, unknown>;
}

export interface RetrievalOutcomeInput {
  outcomeType:
    | "opened_result"
    | "opened_namespace_context"
    | "write_in_result_namespace"
    | "log_in_result_namespace"
    | "query_reformulated"
    | "no_followup_timeout";
  entryId?: string;
  namespace?: string;
  detail?: Record<string, unknown>;
}

export interface EntryInsightRow {
  entry_id: string;
  namespace: string | null;
  key: string | null;
  entry_type: EntryType | null;
  classification: ClassificationLevel | null;
  content_preview: string | null;
  /** Raw tags string of the source entry (comma-separated), for read-time trust evaluation (#152). */
  tags: string | null;
  impressions: number;
  opens: number;
  write_outcomes: number;
  log_outcomes: number;
  /** Events where any follow-through action occurred (open, write, or log). Always ≤ impressions. */
  followthrough_events: number;
  opened_when_stale_count: number;
  created_at: string | null;
  updated_at: string;
}

/**
 * Log a retrieval event and update the session cursor.
 * Also checks for query_reformulated: if there is a prior event in the same
 * session within the correlation window that has zero positive outcomes, records
 * a query_reformulated outcome on it before inserting the new event.
 * Never throws — all errors are silently swallowed.
 */
export function logRetrievalEvent(
  db: Database.Database,
  input: RetrievalEventInput,
): string | null {
  if (isAnalyticsExcludedNamespace(input.scopeNamespace)) return null;
  try {
    const now = nowUTC();
    const eventId = randomUUID();

    const txn = db.transaction(() => {
      // Look up the prior event via the session cursor (O(1) — no range scan)
      const sessionRow = db
        .prepare(
          "SELECT last_event_id, last_event_timestamp FROM retrieval_sessions WHERE session_id = ?",
        )
        .get(input.sessionId) as
        | { last_event_id: string | null; last_event_timestamp: string }
        | undefined;

      if (sessionRow?.last_event_id) {
        const priorTs = new Date(sessionRow.last_event_timestamp).getTime();
        const nowMs = new Date(now).getTime();
        const withinWindow = nowMs - priorTs <= RETRIEVAL_CORRELATION_WINDOW_MS;

        if (withinWindow && input.isPaginationContinuation !== true) {
          // Check for query_reformulated: prior event has no positive outcomes
          const positiveOutcomeCount = (
            db
              .prepare(
                `SELECT COUNT(*) as cnt FROM retrieval_outcomes
                 WHERE retrieval_event_id = ?
                   AND outcome_type IN (
                     'opened_result','opened_namespace_context',
                     'write_in_result_namespace','log_in_result_namespace'
                   )`,
              )
              .get(sessionRow.last_event_id) as { cnt: number }
          ).cnt;

          if (positiveOutcomeCount === 0) {
            db.prepare(
              `INSERT INTO retrieval_outcomes
                 (id, retrieval_event_id, timestamp, outcome_type, entry_id, namespace, detail)
               VALUES (?, ?, ?, 'query_reformulated', NULL, NULL, NULL)`,
            ).run(randomUUID(), sessionRow.last_event_id, now);
          }
        }
      }

      const detail = input.isPaginationContinuation
        ? { ...(input.detail ?? {}), pagination_continuation: true }
        : input.detail;

      // Insert the new retrieval event
      db.prepare(
        `INSERT INTO retrieval_events
           (id, session_id, timestamp, tool_name, query_text, requested_mode, actual_mode,
            result_ids, result_namespaces, result_ranks, duration_ms, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        eventId,
        input.sessionId,
        now,
        input.toolName,
        // Telemetry must not retain credentials pasted as queries (#409).
        typeof input.queryText === "string" ? redactSecrets(input.queryText) : null,
        input.requestedMode ?? null,
        input.actualMode ?? null,
        JSON.stringify(input.resultIds),
        JSON.stringify(input.resultNamespaces),
        JSON.stringify(input.resultRanks),
        typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
          ? Math.round(input.durationMs)
          : null,
        detail ? JSON.stringify(detail) : null,
      );

      // Upsert the session cursor
      db.prepare(
        `INSERT INTO retrieval_sessions (session_id, last_event_id, last_event_timestamp, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           last_event_id = excluded.last_event_id,
           last_event_timestamp = excluded.last_event_timestamp`,
      ).run(input.sessionId, eventId, now, now);
    });

    txn();
    return eventId;
  } catch {
    return null;
  }
}

/**
 * Log a retrieval outcome tied to the most recent retrieval event in this session
 * within the correlation window.
 * Never throws — all errors are silently swallowed.
 */
export function logRetrievalOutcome(
  db: Database.Database,
  sessionId: string,
  input: RetrievalOutcomeInput,
): void {
  if (isAnalyticsExcludedNamespace(input.namespace)) return;
  try {
    const now = nowUTC();
    const nowMs = new Date(now).getTime();

    // Look up the prior event via the session cursor (O(1))
    const sessionRow = db
      .prepare(
        "SELECT last_event_id, last_event_timestamp FROM retrieval_sessions WHERE session_id = ?",
      )
      .get(sessionId) as
      | { last_event_id: string | null; last_event_timestamp: string }
      | undefined;

    if (!sessionRow?.last_event_id) return;

    const priorTs = new Date(sessionRow.last_event_timestamp).getTime();
    if (nowMs - priorTs > RETRIEVAL_CORRELATION_WINDOW_MS) return;

    db.prepare(
      `INSERT INTO retrieval_outcomes
         (id, retrieval_event_id, timestamp, outcome_type, entry_id, namespace, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      randomUUID(),
      sessionRow.last_event_id,
      now,
      input.outcomeType,
      input.entryId ?? null,
      input.namespace ?? null,
      input.detail ? JSON.stringify(input.detail) : null,
    );
  } catch {
    // Never interrupt tool execution
  }
}

/**
 * Compute per-entry insight aggregates.
 * Impressions counted only from memory_query and memory_attention events
 * (result_ids non-empty). staleness_pressure = fraction of opened_result outcomes
 * where the entry was older than 14 days at the time of opening.
 *
 * @param since Optional ISO 8601 timestamp. When provided, only impression events
 *   at or after this timestamp are counted, bounding results to a rolling window.
 *   Default behavior (undefined) is unbounded.
 * @param restrictToTracked When true, restrict results to entries in tracked/operational
 *   namespaces (projects/* and clients/*) only. Applied at the SQL level before LIMIT,
 *   preventing reference namespaces (meta/*, documents/*, people/*, etc.) from consuming
 *   limit slots or producing false-positive "unused" signals.
 */
export function getInsightsByEntry(
  db: Database.Database,
  namespace?: string,
  minImpressions = 3,
  limit = 20,
  since?: string,
  restrictToTracked?: boolean,
  trackedPatterns: readonly string[] = DEFAULT_TRACKED_PATTERNS,
): EntryInsightRow[] {
  const clampedLimit = Math.min(Math.max(limit, 1), MAX_QUERY_LIMIT);

  // Build namespace filter clause for the scoped entry set. Keeping this filter
  // in its own materialized CTE means the namespace index is consulted before
  // result_ids are expanded. An unscoped, untracked call intentionally keeps a
  // LEFT JOIN below so deleted entries remain visible as anonymous rows.
  let nsFilter = "";
  const nsParams: unknown[] = [];
  if (namespace) {
    if (namespace.endsWith("/")) {
      const filter = buildNamespacePrefixRangeFilter("e.namespace", namespace);
      nsFilter = `AND ${filter.clause}`;
      nsParams.push(...filter.params);
    } else {
      nsFilter = "AND e.namespace = ?";
      nsParams.push(namespace);
    }
  }

  // Restrict to tracked (operational) namespaces — patterns resolved by caller.
  const tracked = restrictToTracked
    ? trackedPatternsToSqlLike(trackedPatterns, "e.namespace")
    : { clause: "", params: [] as string[] };
  const trackedFilter = tracked.clause ? `AND ${tracked.clause}` : "";
  const hasEntryScope = Boolean(namespace || restrictToTracked);

  // result_namespaces is a denormalized event hint, so only use it to discard
  // events that are provably outside the requested scope. Empty metadata is a
  // legacy shape and must remain eligible; the entry-id join below is the
  // authoritative match. This prevents expanding result_ids for unrelated
  // events without changing behavior for older telemetry rows.
  let eventScopeFilter = "";
  const eventScopeParams: unknown[] = [];
  if (hasEntryScope) {
    const eventScopeParts: string[] = [];
    if (namespace) {
      if (namespace.endsWith("/")) {
        const filter = buildNamespacePrefixRangeFilter("rn.value", namespace);
        eventScopeParts.push(filter.clause);
        eventScopeParams.push(...filter.params);
      } else {
        eventScopeParts.push("rn.value = ?");
        eventScopeParams.push(namespace);
      }
    }
    if (restrictToTracked) {
      const eventTracked = trackedPatternsToSqlLike(trackedPatterns, "rn.value");
      eventScopeParts.push(eventTracked.clause);
      eventScopeParams.push(...eventTracked.params);
    }
    const eventScopeClause = eventScopeParts.length > 0
      ? eventScopeParts.length === 1
        ? eventScopeParts[0]
        : `(${eventScopeParts.join(" AND ")})`
      : "1";
    eventScopeFilter = `
        AND (
          json_array_length(rev.result_namespaces) = 0
          OR EXISTS (
            SELECT 1
            FROM json_each(rev.result_namespaces) AS rn
            WHERE ${eventScopeClause}
          )
        )`;
  }

  // Optional rolling-window filter on impression event timestamp
  const sinceFilter = since ? "AND rev.timestamp >= ?" : "";
  const sinceParams: unknown[] = since ? [since] : [];

  const scopedEntriesCte = hasEntryScope ? `
    scoped_entries AS MATERIALIZED (
      SELECT
        e.id,
        e.namespace,
        e.key,
        e.entry_type,
        e.classification,
        e.content,
        e.tags,
        e.created_at,
        e.updated_at
      FROM entries e
      WHERE TRUE
        ${nsFilter}
        ${trackedFilter}
    ),` : "";
  const scopedImpressions = hasEntryScope
    ? `
      SELECT
        se.id AS entry_id,
        ce.event_id
      FROM candidate_events ce
      CROSS JOIN json_each(ce.result_ids) AS e_json
      JOIN scoped_entries se ON se.id = e_json.value`
    : `
      SELECT
        e_json.value AS entry_id,
        ce.event_id
      FROM candidate_events ce
      CROSS JOIN json_each(ce.result_ids) AS e_json`;
  const entryJoin = hasEntryScope
    ? "JOIN scoped_entries e ON e.id = imp.entry_id"
    : "LEFT JOIN entries e ON e.id = imp.entry_id";

  const sql = `
    WITH${scopedEntriesCte}
    candidate_events AS MATERIALIZED (
      -- Apply indexed event/time predicates before JSON expansion. There is no
      -- native SQLite index for array members, so json_each() is unavoidable
      -- for the remaining candidate events.
      SELECT rev.id AS event_id, rev.result_ids
      FROM retrieval_events rev
      WHERE rev.tool_name IN ('memory_query', 'memory_attention')
        AND json_array_length(rev.result_ids) > 0
        ${sinceFilter}
        ${eventScopeFilter}
    ),
    impressions_cte AS (${scopedImpressions}
    )
    SELECT
      imp.entry_id,
      e.namespace,
      e.key,
      e.entry_type,
      e.classification,
      SUBSTR(e.content, 1, 60) AS content_preview,
      e.tags AS tags,
      COUNT(DISTINCT imp.event_id) AS impressions,
      COUNT(DISTINCT ro_open.retrieval_event_id) AS opens,
      COUNT(DISTINCT CASE WHEN ro_w.outcome_type = 'write_in_result_namespace' THEN ro_w.retrieval_event_id END) AS write_outcomes,
      COUNT(DISTINCT CASE WHEN ro_l.outcome_type = 'log_in_result_namespace' THEN ro_l.retrieval_event_id END) AS log_outcomes,
      -- followthrough_events: distinct impression events where ANY follow-through action occurred.
      COUNT(DISTINCT CASE
        WHEN ro_open.retrieval_event_id IS NOT NULL
          OR ro_w.retrieval_event_id IS NOT NULL
          OR ro_l.retrieval_event_id IS NOT NULL
        THEN imp.event_id
      END) AS followthrough_events,
      COUNT(DISTINCT CASE
        WHEN ro_open.retrieval_event_id IS NOT NULL
          AND e.updated_at IS NOT NULL
          AND (julianday(ro_open.timestamp) - julianday(e.updated_at)) > 14
        THEN ro_open.retrieval_event_id
      END) AS opened_when_stale_count,
      e.created_at,
      COALESCE(e.updated_at, '') AS updated_at
    FROM impressions_cte imp
    ${entryJoin}
    -- Direct event-keyed joins keep outcome lookups on
    -- idx_retrieval_outcomes_event; do not materialize a broad outcomes CTE.
    LEFT JOIN retrieval_outcomes ro_open ON ro_open.retrieval_event_id = imp.event_id
      AND ro_open.outcome_type = 'opened_result'
      AND ro_open.entry_id = imp.entry_id
    LEFT JOIN retrieval_outcomes ro_w ON ro_w.retrieval_event_id = imp.event_id
      AND ro_w.outcome_type = 'write_in_result_namespace'
      -- A deleted entry has no namespace, so preserve the historical unscoped
      -- event-level association for its anonymous row.
      AND (e.namespace IS NULL OR ro_w.namespace IS NULL OR ro_w.namespace = e.namespace)
    LEFT JOIN retrieval_outcomes ro_l ON ro_l.retrieval_event_id = imp.event_id
      AND ro_l.outcome_type = 'log_in_result_namespace'
      AND (e.namespace IS NULL OR ro_l.namespace IS NULL OR ro_l.namespace = e.namespace)
    GROUP BY imp.entry_id, e.namespace, e.updated_at
    HAVING COUNT(DISTINCT imp.event_id) >= ?
    ORDER BY impressions DESC
    LIMIT ?
  `;

  return db
    .prepare(sql)
    .all(...nsParams, ...tracked.params, ...sinceParams, ...eventScopeParams, minImpressions, clampedLimit) as EntryInsightRow[];
}

/**
 * Prune old retrieval analytics data.
 * Events/outcomes: delete where timestamp < now - retentionDays.
 * Sessions: delete where last_event_timestamp < now - 7 days.
 * Never throws.
 */
// --- Tool call telemetry ---

export interface ToolCallInput {
  sessionId?: string;
  principalId?: string;
  /** Set by the server from the authenticated request, never from tool arguments. */
  clientId?: string;
  /** Namespace the call named, when it named exactly one. */
  namespace?: string;
  toolName: string;
  success: boolean;
  errorType?: string;
  responseSizeBytes?: number;
  durationMs?: number;
}

export function logToolCall(
  db: Database.Database,
  input: ToolCallInput,
): void {
  try {
    db.prepare(
      `INSERT INTO tool_calls (id, timestamp, session_id, principal_id, tool_name, success, error_type, response_size_bytes, duration_ms, client_id, namespace)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      randomUUID(),
      nowUTC(),
      input.sessionId ?? null,
      input.principalId ?? null,
      input.toolName,
      input.success ? 1 : 0,
      input.errorType ?? null,
      input.responseSizeBytes ?? null,
      input.durationMs ?? null,
      input.clientId ?? null,
      // Telemetry must not retain credentials pasted into arguments (#409).
      input.namespace ? redactSecrets(input.namespace) : null,
    );
  } catch {
    // Fire-and-forget: never fail the tool call
  }
}

export interface ToolCallAggregateRow {
  tool_name: string;
  total_calls: number;
  error_count: number;
  avg_duration_ms: number | null;
  p95_response_size_bytes: number | null;
}

export const TOOL_CALL_TELEMETRY_SAMPLE_LIMIT = 5_000;

export interface ToolCallTelemetrySnapshot {
  telemetry: ToolCallAggregateRow[];
  telemetry_meta: {
    window_days: number;
    sampling: "most_recent";
    sample_limit: number;
    sampled_calls: number;
    truncated: boolean;
  };
}

/**
 * Nearest-rank 95th percentile over an ascending-sorted array of finite
 * numbers. Returns null for an empty array. Index is
 * `ceil(0.95 * n) - 1`, clamped into `[0, n-1]`.
 *
 * Caller is responsible for excluding null/undefined and sorting ascending.
 * Kept as a small total function so it's trivially unit-testable.
 */
function computeP95(sortedAsc: number[]): number | null {
  const n = sortedAsc.length;
  if (n === 0) return null;
  const idx = Math.max(0, Math.min(n - 1, Math.ceil(0.95 * n) - 1));
  return sortedAsc[idx];
}

/**
 * Build owner telemetry from a bounded sample of the most recent calls.
 *
 * Fetching one row beyond the limit makes truncation explicit without an
 * unbounded COUNT/GROUP BY scan. The timestamp index can satisfy the ordered
 * LIMIT, and all aggregation/sorting work is capped by sampleLimit.
 */
export function getToolCallTelemetrySnapshot(
  db: Database.Database,
  days: number = 7,
  sampleLimit: number = TOOL_CALL_TELEMETRY_SAMPLE_LIMIT,
): ToolCallTelemetrySnapshot {
  const normalizedDays = Number.isFinite(days) && days > 0 ? days : 7;
  const normalizedLimit = Math.max(
    1,
    Math.min(
      TOOL_CALL_TELEMETRY_SAMPLE_LIMIT,
      Number.isFinite(sampleLimit) ? Math.floor(sampleLimit) : TOOL_CALL_TELEMETRY_SAMPLE_LIMIT,
    ),
  );
  const cutoff = new Date(
    Date.now() - normalizedDays * 24 * 60 * 60 * 1000,
  ).toISOString();
  const emptySnapshot = (): ToolCallTelemetrySnapshot => ({
    telemetry: [],
    telemetry_meta: {
      window_days: normalizedDays,
      sampling: "most_recent",
      sample_limit: normalizedLimit,
      sampled_calls: 0,
      truncated: false,
    },
  });

  try {
    const fetched = db
      .prepare(
        `SELECT tool_name, success, response_size_bytes, duration_ms
         FROM tool_calls
         WHERE timestamp >= ?
         ORDER BY timestamp DESC
         LIMIT ?`,
      )
      .all(cutoff, normalizedLimit + 1) as Array<{
        tool_name: string;
        success: number;
        response_size_bytes: number | null;
        duration_ms: number | null;
      }>;
    const truncated = fetched.length > normalizedLimit;
    const sampled = truncated ? fetched.slice(0, normalizedLimit) : fetched;
    const aggregates = new Map<string, {
      totalCalls: number;
      errorCount: number;
      durationTotal: number;
      durationCount: number;
      responseSizes: number[];
    }>();

    for (const row of sampled) {
      const aggregate = aggregates.get(row.tool_name) ?? {
        totalCalls: 0,
        errorCount: 0,
        durationTotal: 0,
        durationCount: 0,
        responseSizes: [],
      };
      aggregate.totalCalls += 1;
      if (row.success === 0) aggregate.errorCount += 1;
      if (row.duration_ms !== null) {
        aggregate.durationTotal += row.duration_ms;
        aggregate.durationCount += 1;
      }
      if (row.response_size_bytes !== null) {
        aggregate.responseSizes.push(row.response_size_bytes);
      }
      aggregates.set(row.tool_name, aggregate);
    }

    const telemetry = Array.from(aggregates, ([toolName, aggregate]) => {
      aggregate.responseSizes.sort((a, b) => a - b);
      return {
        tool_name: toolName,
        total_calls: aggregate.totalCalls,
        error_count: aggregate.errorCount,
        avg_duration_ms: aggregate.durationCount > 0
          ? aggregate.durationTotal / aggregate.durationCount
          : null,
        p95_response_size_bytes: computeP95(aggregate.responseSizes),
      };
    }).sort((a, b) => b.total_calls - a.total_calls || a.tool_name.localeCompare(b.tool_name));

    return {
      telemetry,
      telemetry_meta: {
        window_days: normalizedDays,
        sampling: "most_recent",
        sample_limit: normalizedLimit,
        sampled_calls: sampled.length,
        truncated,
      },
    };
  } catch {
    return emptySnapshot();
  }
}

export function getToolCallAggregates(
  db: Database.Database,
  days: number = 7,
): ToolCallAggregateRow[] {
  return getToolCallTelemetrySnapshot(db, days).telemetry;
}

export function pruneRetrievalAnalytics(
  db: Database.Database,
  retentionDays: number,
): void {
  try {
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    const sessionCutoff = new Date(
      Date.now() - RETRIEVAL_SESSION_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();

    const txn = db.transaction(() => {
      // Outcomes are cascade-deleted when their event is deleted
      db.prepare(
        "DELETE FROM retrieval_events WHERE timestamp < ?",
      ).run(cutoff);

      db.prepare(
        "DELETE FROM retrieval_sessions WHERE last_event_timestamp < ?",
      ).run(sessionCutoff);

      // Tool call telemetry shares the same retention window
      db.prepare(
        "DELETE FROM tool_calls WHERE timestamp < ?",
      ).run(cutoff);

      // Explicit feedback keeps its row (type counts and expected_* pointers
      // stay useful) but the free text is blanked after the same window, so
      // anything pasted into it ages out like retrieval_events.query_text.
      db.prepare(
        `UPDATE retrieval_feedback
            SET query_text = NULL, detail = NULL
          WHERE created_at < ?
            AND (query_text IS NOT NULL OR detail IS NOT NULL)`,
      ).run(cutoff);
    });

    txn();
  } catch {
    // Never interrupt startup or cleanup
  }
}

// --- Retrieval feedback ---

export interface RetrievalFeedbackInput {
  sessionId: string;
  feedbackType: "bad_results" | "missing_result" | "wrong_order" | "stale_results" | "good_results";
  queryText?: string;
  expectedNamespace?: string;
  expectedKey?: string;
  expectedEntryId?: string;
  detail?: string;
}

/**
 * Log explicit retrieval quality feedback.
 * Auto-links to the most recent retrieval event in the session (if within correlation window).
 * Never throws.
 */
export function logRetrievalFeedback(
  db: Database.Database,
  input: RetrievalFeedbackInput,
): string | null {
  try {
    const now = nowUTC();
    const id = randomUUID();
    const nowMs = new Date(now).getTime();

    // Try to link to most recent retrieval event in session
    let eventId: string | null = null;
    const sessionRow = db
      .prepare(
        "SELECT last_event_id, last_event_timestamp FROM retrieval_sessions WHERE session_id = ?",
      )
      .get(input.sessionId) as
      | { last_event_id: string | null; last_event_timestamp: string }
      | undefined;

    if (sessionRow?.last_event_id) {
      const priorTs = new Date(sessionRow.last_event_timestamp).getTime();
      if (nowMs - priorTs <= RETRIEVAL_CORRELATION_WINDOW_MS) {
        eventId = sessionRow.last_event_id;
      }
    }

    db.prepare(
      `INSERT INTO retrieval_feedback
         (id, retrieval_event_id, session_id, feedback_type, query_text,
          expected_namespace, expected_key, expected_entry_id, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      eventId,
      input.sessionId,
      input.feedbackType,
      // Same masking as retrieval_events.query_text (#409).
      typeof input.queryText === "string" ? redactSecrets(input.queryText) : null,
      input.expectedNamespace ?? null,
      input.expectedKey ?? null,
      input.expectedEntryId ?? null,
      typeof input.detail === "string" ? redactSecrets(input.detail) : null,
      now,
    );

    return id;
  } catch {
    return null;
  }
}

/**
 * Compute aggregate retrieval health metrics over a time window.
 */
export function getRetrievalAggregates(
  db: Database.Database,
  since?: string,
  until?: string,
): {
  period_start: string;
  period_end: string;
  total_events: number;
  total_outcomes: number;
  reformulation_count: number;
  positive_outcome_count: number;
  feedback_counts: Record<string, number>;
  total_feedback: number;
  total_sessions: number;
  multi_event_sessions: number;
  multi_event_events: number;
} {
  const periodEnd = until ?? nowUTC();
  const periodStart = since ?? new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  const eventCount = (
    db
      .prepare("SELECT COUNT(*) as cnt FROM retrieval_events WHERE timestamp >= ? AND timestamp <= ?")
      .get(periodStart, periodEnd) as { cnt: number }
  ).cnt;

  const outcomeCount = (
    db
      .prepare(
        `SELECT COUNT(*) as cnt FROM retrieval_outcomes ro
         JOIN retrieval_events re ON re.id = ro.retrieval_event_id
         WHERE re.timestamp >= ? AND re.timestamp <= ?`,
      )
      .get(periodStart, periodEnd) as { cnt: number }
  ).cnt;

  const reformulationCount = (
    db
      .prepare(
        `SELECT COUNT(*) as cnt FROM retrieval_outcomes ro
         JOIN retrieval_events re ON re.id = ro.retrieval_event_id
         WHERE ro.outcome_type = 'query_reformulated'
           AND re.timestamp >= ? AND re.timestamp <= ?`,
      )
      .get(periodStart, periodEnd) as { cnt: number }
  ).cnt;

  // Count *events that produced at least one* positive outcome, not raw
  // outcomes: a single query routinely yields several opens, so COUNT(*) over
  // outcomes divided by total_events is not a rate and exceeded 1.0 in
  // production (observed 3.457). DISTINCT keeps positive_outcome_rate a true
  // 0–1 fraction and comparable with reformulation_rate. Raw outcome volume
  // remains available as `total_outcomes`.
  const positiveOutcomeCount = (
    db
      .prepare(
        `SELECT COUNT(DISTINCT ro.retrieval_event_id) as cnt FROM retrieval_outcomes ro
         JOIN retrieval_events re ON re.id = ro.retrieval_event_id
         WHERE ro.outcome_type IN (
           'opened_result', 'opened_namespace_context',
           'write_in_result_namespace', 'log_in_result_namespace'
         )
         AND re.timestamp >= ? AND re.timestamp <= ?`,
      )
      .get(periodStart, periodEnd) as { cnt: number }
  ).cnt;

  // Session segmentation: multi-event sessions (≥2 retrieval events) are
  // the only ones where reformulation can be detected. Single-event sessions
  // (typically HTTP clients with per-request session IDs) inflate the
  // denominator without contributing signal.
  const sessionCounts = db
    .prepare(
      `SELECT
         COUNT(DISTINCT session_id) AS total_sessions,
         COUNT(DISTINCT CASE WHEN cnt >= 2 THEN session_id END) AS multi_event_sessions,
         SUM(CASE WHEN cnt >= 2 THEN cnt ELSE 0 END) AS multi_event_events
       FROM (
         SELECT session_id, COUNT(*) AS cnt
         FROM retrieval_events
         WHERE timestamp >= ? AND timestamp <= ?
         GROUP BY session_id
       )`,
    )
    .get(periodStart, periodEnd) as {
      total_sessions: number;
      multi_event_sessions: number;
      multi_event_events: number;
    };

  // Feedback counts by type
  const feedbackRows = db
    .prepare(
      `SELECT feedback_type, COUNT(*) as cnt FROM retrieval_feedback
       WHERE created_at >= ? AND created_at <= ?
       GROUP BY feedback_type`,
    )
    .all(periodStart, periodEnd) as Array<{ feedback_type: string; cnt: number }>;

  const feedbackCounts: Record<string, number> = {};
  let totalFeedback = 0;
  for (const row of feedbackRows) {
    feedbackCounts[row.feedback_type] = row.cnt;
    totalFeedback += row.cnt;
  }

  return {
    period_start: periodStart,
    period_end: periodEnd,
    total_events: eventCount,
    total_outcomes: outcomeCount,
    reformulation_count: reformulationCount,
    positive_outcome_count: positiveOutcomeCount,
    feedback_counts: feedbackCounts,
    total_feedback: totalFeedback,
    total_sessions: sessionCounts.total_sessions,
    multi_event_sessions: sessionCounts.multi_event_sessions,
    multi_event_events: sessionCounts.multi_event_events,
  };
}

// --- Audit history ---

export interface AuditHistoryOptions {
  namespace?: string;   // bare namespace uses namespaceMode; trailing / stays descendant-only
  namespaceMode?: BareNamespaceMode;
  namespaceSelectors?: readonly NamespaceSelector[] | null;
  since?: string;       // ISO 8601 — filter timestamp >= since
  action?: string;      // filter by action type
  limit?: number;       // default 20, max 100
  cursor?: number;      // exclusive lower bound on audit_log.id for sync
  olderCursor?: number; // exclusive upper bound on audit_log.id for older paging
}

export interface AuditHistoryEntry {
  id: number;
  timestamp: string;
  agent_id: string;
  action: AuditAction;
  namespace: string;
  key: string | null;
  entry_id: string | null;
  detail: string | null;
}

export interface AuditHistoryPage {
  entries: AuditHistoryEntry[];
  hasMore: boolean;
  nextCursor: number | null;
  olderCursor: number | null;
  syncCursor: number | null;
  hasOlder: boolean;
  hasNewer: boolean;
}

function normalizeAuditAction(action: string): AuditAction {
  if (action === "log") return "log_append";
  if (action === "delete_namespace") return "namespace_delete";
  return action as AuditAction;
}

function normalizeAuditActionFilter(action?: string): string | undefined {
  if (!action) return undefined;
  if (action === "log") return "log_append";
  if (action === "delete_namespace") return "namespace_delete";
  return action;
}

export function getAuditHistory(
  db: Database.Database,
  options: AuditHistoryOptions,
): AuditHistoryEntry[] {
  const { namespace, namespaceMode = "subtree", namespaceSelectors, since, action, limit = 20 } = options;

  // Clamp limit to 1–100
  const clampedLimit = Math.min(Math.max(limit, 1), 100);

  // Validate since as ISO 8601 if provided
  if (since !== undefined) {
    const d = new Date(since);
    if (isNaN(d.getTime())) {
      throw new PublicValidationError(`Invalid "since" value: "${since}". Must be a valid ISO 8601 timestamp.`);
    }
  }

  let sql = "SELECT id, timestamp, agent_id, action, namespace, key, detail, entry_id FROM audit_log WHERE 1=1";
  const params: unknown[] = [];

  sql = appendNamespaceSqlFilter(sql, params, "namespace", namespace, namespaceMode, namespaceSelectors);

  if (since !== undefined) {
    sql += " AND timestamp >= ?";
    params.push(since);
  }

  const normalizedAction = normalizeAuditActionFilter(action);
  if (normalizedAction !== undefined) {
    sql += " AND action = ?";
    params.push(normalizedAction);
  }

  sql += " ORDER BY timestamp DESC LIMIT ?";
  params.push(clampedLimit);

  const rows = db.prepare(sql).all(...params) as Array<AuditHistoryEntry & { action: string }>;
  return rows.map((row) => ({
    ...row,
    action: normalizeAuditAction(row.action),
  }));
}

export function getAuditHistoryPage(
  db: Database.Database,
  options: AuditHistoryOptions,
): AuditHistoryPage {
  const {
    namespace,
    namespaceMode = "subtree",
    namespaceSelectors,
    since,
    action,
    limit = 20,
    cursor,
    olderCursor,
  } = options;
  const clampedLimit = Math.min(Math.max(limit, 1), 100);

  if (since !== undefined) {
    const d = new Date(since);
    if (isNaN(d.getTime())) {
      throw new PublicValidationError(`Invalid "since" value: "${since}". Must be a valid ISO 8601 timestamp.`);
    }
  }

  if (cursor !== undefined && (!Number.isInteger(cursor) || cursor < 0)) {
    throw new PublicValidationError(`Invalid "cursor" value: "${cursor}". Must be a non-negative integer.`);
  }
  if (olderCursor !== undefined && (!Number.isInteger(olderCursor) || olderCursor < 0)) {
    throw new PublicValidationError(`Invalid "older_cursor" value: "${olderCursor}". Must be a non-negative integer.`);
  }
  if (cursor !== undefined && olderCursor !== undefined) {
    throw new PublicValidationError(`"cursor" and "older_cursor" are mutually exclusive.`);
  }

  let sql = "SELECT id, timestamp, agent_id, action, namespace, key, detail, entry_id FROM audit_log WHERE 1=1";
  const params: unknown[] = [];

  sql = appendNamespaceSqlFilter(sql, params, "namespace", namespace, namespaceMode, namespaceSelectors);

  if (since !== undefined) {
    sql += " AND timestamp >= ?";
    params.push(since);
  }

  const normalizedAction = normalizeAuditActionFilter(action);
  if (normalizedAction !== undefined) {
    sql += " AND action = ?";
    params.push(normalizedAction);
  }

  const filteredSql = sql;
  const filteredParams = [...params];

  if (cursor !== undefined) {
    sql += " AND id > ?";
    params.push(cursor);
    sql += " ORDER BY id ASC LIMIT ?";
  } else if (olderCursor !== undefined) {
    sql += " AND id < ?";
    params.push(olderCursor);
    sql += " ORDER BY id DESC LIMIT ?";
  } else {
    sql += " ORDER BY id DESC LIMIT ?";
  }
  params.push(clampedLimit + 1);

  const rawRows = db.prepare(sql).all(...params) as Array<AuditHistoryEntry & { action: string }>;
  const hasMore = rawRows.length > clampedLimit;
  const rows = rawRows.slice(0, clampedLimit).map((row) => ({
    ...row,
    action: normalizeAuditAction(row.action),
  }));

  if (cursor !== undefined) {
    const syncCursor = rows.length > 0 ? rows[rows.length - 1].id : cursor;
    return {
      entries: rows,
      hasMore,
      nextCursor: syncCursor,
      olderCursor: null,
      syncCursor,
      hasOlder: false,
      hasNewer: hasMore,
    };
  }

  const hasOlder = hasMore;
  const hasNewer = olderCursor !== undefined && db.prepare(
    `${filteredSql} AND id >= ? LIMIT 1`,
  ).get(...filteredParams, olderCursor) !== undefined;
  const syncCursor = olderCursor !== undefined ? null : (rows.length > 0 ? rows[0].id : 0);

  return {
    entries: rows,
    hasMore,
    nextCursor: null,
    olderCursor: hasOlder && rows.length > 0 ? rows[rows.length - 1].id : null,
    syncCursor,
    hasOlder,
    hasNewer,
  };
}

export interface StoredQuerySnapshot {
  id: string;
  principalId: string;
  /** Exact versioned access-shape JSON stored in the legacy access_fingerprint column. */
  accessFingerprint: string;
  requestFingerprint: string;
  requestShape: string;
  responseMeta: string;
  resultIds: string;
  resultMatchMeta: string;
  cursorSecret: string;
  createdAt: string;
  expiresAt: string;
  totalMatched: number;
}

export interface CreateQuerySnapshotInput {
  id?: string;
  principalId: string;
  /** Exact versioned access-shape JSON stored in the legacy access_fingerprint column. */
  accessFingerprint: string;
  requestFingerprint: string;
  requestShape: string;
  responseMeta: string;
  resultIds: string;
  resultMatchMeta: string;
  cursorSecret: string;
  createdAt?: string;
  expiresAt: string;
  totalMatched: number;
}

interface QuerySnapshotStorageRow {
  id: string;
  principalId: string;
  createdAt: string;
  storedBytes: number;
}

function getStoredQuerySnapshotBytes(input: Pick<
  CreateQuerySnapshotInput,
  | "principalId"
  | "accessFingerprint"
  | "requestFingerprint"
  | "requestShape"
  | "responseMeta"
  | "resultIds"
  | "resultMatchMeta"
  | "cursorSecret"
> & { id: string; createdAt: string; expiresAt: string }): number {
  return [
    input.id,
    QUERY_SNAPSHOT_TOOL_NAME,
    input.principalId,
    input.accessFingerprint,
    input.requestFingerprint,
    input.requestShape,
    input.responseMeta,
    input.resultIds,
    input.resultMatchMeta,
    input.cursorSecret,
    input.createdAt,
    input.expiresAt,
  ].reduce((sum, value) => sum + Buffer.byteLength(value, "utf8"), 0);
}

function listActiveQuerySnapshotStorageRows(
  db: Database.Database,
  now: string,
  principalId?: string,
): QuerySnapshotStorageRow[] {
  const wherePrincipal = principalId !== undefined ? "AND principal_id = ?" : "";
  return db.prepare(
    `SELECT
        id,
        principal_id AS principalId,
        created_at AS createdAt,
        (
          length(CAST(id AS BLOB))
          + length(CAST(tool_name AS BLOB))
          + length(CAST(principal_id AS BLOB))
          + length(CAST(access_fingerprint AS BLOB))
          + length(CAST(request_fingerprint AS BLOB))
          + length(CAST(request_shape AS BLOB))
          + length(CAST(response_meta AS BLOB))
          + length(CAST(result_ids AS BLOB))
          + length(CAST(result_match_meta AS BLOB))
          + length(CAST(cursor_secret AS BLOB))
          + length(CAST(created_at AS BLOB))
          + length(CAST(expires_at AS BLOB))
        ) AS storedBytes
      FROM query_snapshots
      WHERE expires_at > ?
      ${wherePrincipal}
      ORDER BY created_at ASC, id ASC`,
  ).all(
    ...(principalId !== undefined ? [now, principalId] : [now]),
  ) as QuerySnapshotStorageRow[];
}

function evictOldestQuerySnapshotsToFit(
  db: Database.Database,
  principalId: string,
  nextSnapshotBytes: number,
  now: string,
): void {
  if (nextSnapshotBytes > MAX_QUERY_SNAPSHOT_BYTES_PER_ROW) {
    throw new QuerySnapshotCapacityError(
      `Query pagination snapshot exceeded the ${MAX_QUERY_SNAPSHOT_BYTES_PER_ROW}-byte storage cap.`,
    );
  }
  if (nextSnapshotBytes > MAX_ACTIVE_QUERY_SNAPSHOT_BYTES_PER_PRINCIPAL) {
    throw new QuerySnapshotCapacityError(
      "Query pagination snapshot exceeded the per-principal storage cap.",
    );
  }
  if (nextSnapshotBytes > MAX_ACTIVE_QUERY_SNAPSHOT_BYTES_GLOBAL) {
    throw new QuerySnapshotCapacityError(
      "Query pagination snapshot exceeded the global storage cap.",
    );
  }

  const deleteSnapshot = db.prepare("DELETE FROM query_snapshots WHERE id = ?");

  while (true) {
    const rows = listActiveQuerySnapshotStorageRows(db, now, principalId);
    const storedBytes = rows.reduce((sum, row) => sum + row.storedBytes, 0);
    if (
      rows.length < MAX_ACTIVE_QUERY_SNAPSHOTS_PER_PRINCIPAL
      && storedBytes + nextSnapshotBytes <= MAX_ACTIVE_QUERY_SNAPSHOT_BYTES_PER_PRINCIPAL
    ) {
      break;
    }
    if (rows.length === 0) {
      throw new QuerySnapshotCapacityError("Unable to free per-principal query snapshot capacity.");
    }
    deleteSnapshot.run(rows[0].id);
  }

  while (true) {
    const rows = listActiveQuerySnapshotStorageRows(db, now);
    const storedBytes = rows.reduce((sum, row) => sum + row.storedBytes, 0);
    if (
      rows.length < MAX_ACTIVE_QUERY_SNAPSHOTS_GLOBAL
      && storedBytes + nextSnapshotBytes <= MAX_ACTIVE_QUERY_SNAPSHOT_BYTES_GLOBAL
    ) {
      break;
    }
    const principalRows = listActiveQuerySnapshotStorageRows(db, now, principalId);
    if (principalRows.length === 0) {
      throw new QuerySnapshotCapacityError("Query pagination snapshot exceeded the global storage cap.");
    }
    deleteSnapshot.run(principalRows[0].id);
  }
}

export function pruneExpiredQuerySnapshots(db: Database.Database, now = nowUTC()): number {
  const result = db.prepare("DELETE FROM query_snapshots WHERE expires_at <= ?").run(now);
  return result.changes;
}

export function createQuerySnapshot(
  db: Database.Database,
  input: CreateQuerySnapshotInput,
): StoredQuerySnapshot {
  const id = input.id ?? randomUUID();
  const createdAt = input.createdAt ?? nowUTC();
  const storedBytes = getStoredQuerySnapshotBytes({
    id,
    principalId: input.principalId,
    accessFingerprint: input.accessFingerprint,
    requestFingerprint: input.requestFingerprint,
    requestShape: input.requestShape,
    responseMeta: input.responseMeta,
    resultIds: input.resultIds,
    resultMatchMeta: input.resultMatchMeta,
    cursorSecret: input.cursorSecret,
    createdAt,
    expiresAt: input.expiresAt,
  });
  const storedSnapshot: StoredQuerySnapshot = {
    id,
    principalId: input.principalId,
    accessFingerprint: input.accessFingerprint,
    requestFingerprint: input.requestFingerprint,
    requestShape: input.requestShape,
    responseMeta: input.responseMeta,
    resultIds: input.resultIds,
    resultMatchMeta: input.resultMatchMeta,
    cursorSecret: input.cursorSecret,
    createdAt,
    expiresAt: input.expiresAt,
    totalMatched: input.totalMatched,
  };
  const insertSnapshot = db.prepare(
    `INSERT INTO query_snapshots
      (id, tool_name, principal_id, access_fingerprint, request_fingerprint, request_shape, response_meta,
       result_ids, result_match_meta, cursor_secret, created_at, expires_at, total_matched)
     VALUES
      (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const createSnapshot = db.transaction(() => {
    pruneExpiredQuerySnapshots(db, createdAt);
    evictOldestQuerySnapshotsToFit(db, input.principalId, storedBytes, createdAt);
    insertSnapshot.run(
      id,
      QUERY_SNAPSHOT_TOOL_NAME,
      input.principalId,
      input.accessFingerprint,
      input.requestFingerprint,
      input.requestShape,
      input.responseMeta,
      input.resultIds,
      input.resultMatchMeta,
      input.cursorSecret,
      createdAt,
      input.expiresAt,
      input.totalMatched,
    );
  });

  createSnapshot.immediate();
  return storedSnapshot;
}

export function getQuerySnapshot(
  db: Database.Database,
  id: string,
  now = nowUTC(),
): StoredQuerySnapshot | null {
  pruneExpiredQuerySnapshots(db, now);
  const row = db.prepare(
    `SELECT
        id,
        principal_id AS principalId,
        access_fingerprint AS accessFingerprint,
        request_fingerprint AS requestFingerprint,
        request_shape AS requestShape,
        response_meta AS responseMeta,
        result_ids AS resultIds,
        result_match_meta AS resultMatchMeta,
        cursor_secret AS cursorSecret,
        created_at AS createdAt,
        expires_at AS expiresAt,
        total_matched AS totalMatched
      FROM query_snapshots
      WHERE id = ?`,
  ).get(id) as StoredQuerySnapshot | undefined;
  if (!row) return null;
  return row.expiresAt <= now ? null : row;
}

// --- Hint helpers ---

export function getOtherKeysInNamespace(
  db: Database.Database,
  namespace: string,
  excludeKey?: string,
): string[] {
  const rows = db
    .prepare(
      "SELECT key FROM entries WHERE namespace = ? AND entry_type = 'state' AND is_current = 1 AND key != ? ORDER BY key",
    )
    .all(namespace, excludeKey ?? "") as Array<{ key: string }>;
  return rows.map((r) => r.key);
}

export function getOtherKeysInNamespaceByClassification(
  db: Database.Database,
  namespace: string,
  maxClassification: ClassificationLevel,
  excludeKey?: string,
): string[] {
  const visibleLevels = getVisibleClassificationLevels(maxClassification);
  const rows = db
    .prepare(
      `SELECT key FROM entries
       WHERE namespace = ?
         AND entry_type = 'state'
         AND is_current = 1
         AND key != ?
         AND classification IN (${classificationInClause(visibleLevels)})
       ORDER BY key`,
    )
    .all(namespace, excludeKey ?? "", ...visibleLevels) as Array<{ key: string }>;
  return rows.map((r) => r.key);
}

/**
 * Return all state entries in a namespace. Used for tag-based relational linking.
 */
export function getNamespaceStateEntries(
  db: Database.Database,
  namespace: string,
): Entry[] {
  return db
    .prepare(
      "SELECT * FROM entries WHERE namespace = ? AND entry_type = 'state' AND is_current = 1 ORDER BY key",
    )
    .all(namespace) as Entry[];
}

/**
 * Return a bounded set of current, non-expired entries that are visible at the
 * supplied classification ceiling. Intake and other derived analysis must use
 * this instead of computing over hidden rows and filtering afterward.
 */
export interface IntakeEntrySample {
  entries: Entry[];
  truncated: boolean;
}

export interface IntakeEntrySampleOptions {
  exactKey?: string | null;
  excludeEntryIds?: string[];
  limit?: number;
}

export function getNamespaceEntriesForIntake(
  db: Database.Database,
  namespace: string,
  maxClassification: ClassificationLevel,
  options: IntakeEntrySampleOptions = {},
): IntakeEntrySample {
  const visibleLevels = getVisibleClassificationLevels(maxClassification);
  const boundedLimit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 200);
  const maxContentChars = 8_000;
  const now = nowUTC();
  const excludedIds = [...new Set(options.excludeEntryIds ?? [])];
  const excludeSql = excludedIds.length > 0
    ? ` AND entries.id NOT IN (${excludedIds.map(() => "?").join(", ")})`
    : "";
  const baseWhere = `namespace = ?
         AND is_current = 1
         AND NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = entries.id)
         AND (entry_type != 'state' OR valid_until IS NULL OR valid_until > ?)
         AND classification IN (${classificationInClause(visibleLevels)})${excludeSql}`;
  const selectColumns = `SELECT id, namespace, key, entry_type,
              substr(content, 1, ?) AS content,
              tags, agent_id, owner_principal_id, created_at, updated_at,
              valid_from, valid_until, is_current, classification,
              embedding_status, embedding_model
       FROM entries`;
  const rows = db
    .prepare(
      `${selectColumns}
       WHERE ${baseWhere}
       ORDER BY updated_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(
      maxContentChars,
      namespace,
      now,
      ...visibleLevels,
      ...excludedIds,
      boundedLimit + 1,
    ) as Entry[];
  const entries = rows.slice(0, boundedLimit);
  const truncated = rows.length > boundedLimit;

  if (options.exactKey != null && !entries.some((entry) => entry.key === options.exactKey)) {
    const sentinel = rows[boundedLimit];
    let exact = sentinel?.key === options.exactKey ? sentinel : undefined;
    if (!exact) {
      exact = db
        .prepare(
          `${selectColumns}
           WHERE ${baseWhere} AND entry_type = 'state' AND key = ?
           LIMIT 1`,
        )
        .get(
          maxContentChars,
          namespace,
          now,
          ...visibleLevels,
          ...excludedIds,
          options.exactKey,
        ) as Entry | undefined;
    }
    if (exact) {
      entries.unshift(exact);
      entries.length = Math.min(entries.length, boundedLimit);
    }
  }

  return { entries, truncated };
}

/**
 * Return the unique set of tags used across all state entries in a namespace.
 * Used for tag vocabulary / consistency checking.
 */
export function getNamespaceTagVocabulary(
  db: Database.Database,
  namespace: string,
): string[] {
  const rows = db
    .prepare(
      "SELECT DISTINCT value FROM entries, json_each(entries.tags) WHERE namespace = ? AND entry_type = 'state' AND is_current = 1",
    )
    .all(namespace) as Array<{ value: string }>;
  return rows.map((r) => r.value);
}

// --- Consolidation operations ---

// Backlog discovery is polled by health checks and consolidation entry points.
// Remember malformed legacy namespaces for the process lifetime so persistent
// phantom rows remain visible without producing an unbounded stream of warnings.
const warnedMalformedConsolidationNamespaces = new Set<string>();

/**
 * Return namespaces (projects/*, clients/*) that have at least minLogs unincorporated
 * log entries — i.e., logs created after the last consolidation checkpoint.
 */
export function getNamespacesNeedingConsolidation(
  db: Database.Database,
  minLogs: number = 3,
  patterns: readonly string[] = DEFAULT_TRACKED_PATTERNS,
): ConsolidationCandidate[] {
  const { clause: trackedClause, params: trackedParams } = trackedPatternsToSqlLike(patterns, "e.namespace");
  // A namespace is a candidate when it has >= minLogs unincorporated logs, OR
  // it is mid-drain (drain_in_progress = 1) and has any unincorporated logs
  // at all — so a backlog tail below minLogs still gets flushed (#51, finding 1).
  // The unincorporated predicate uses a composite (created_at, id) cursor so a
  // window that stops inside a same-timestamp bucket doesn't strand the rest
  // (#51, finding 2).
  const sql = `
    SELECT
      e.namespace,
      COUNT(*) as unincorporated_log_count,
      cm.last_consolidated_at
    FROM entries e
    LEFT JOIN consolidation_metadata cm ON cm.namespace = e.namespace
    WHERE e.entry_type = 'log'
      AND e.is_current = 1
      AND NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = e.id)
      AND ${trackedClause}
      AND (
        cm.last_log_created_at IS NULL
        OR e.created_at > cm.last_log_created_at
        OR (e.created_at = cm.last_log_created_at
            AND cm.last_log_id IS NOT NULL
            AND e.id > cm.last_log_id)
      )
    GROUP BY e.namespace
    HAVING COUNT(*) >= ?
        OR (COALESCE(cm.drain_in_progress, 0) = 1 AND COUNT(*) >= 1)
    ORDER BY unincorporated_log_count DESC
  `;
  const candidates = db.prepare(sql).all(...trackedParams, minLogs) as ConsolidationCandidate[];
  const validCandidates: ConsolidationCandidate[] = [];
  const newlySkippedNamespaces: string[] = [];
  for (const candidate of candidates) {
    if (validateWriteNamespace(candidate.namespace).valid) {
      validCandidates.push(candidate);
    } else if (!warnedMalformedConsolidationNamespaces.has(candidate.namespace)) {
      warnedMalformedConsolidationNamespaces.add(candidate.namespace);
      newlySkippedNamespaces.push(candidate.namespace);
    }
  }
  if (newlySkippedNamespaces.length > 0) {
    console.warn(
      `consolidation: skipped malformed write-target namespace(s): ${newlySkippedNamespaces
        .map((namespace) => JSON.stringify(namespace))
        .join(", ")}`,
    );
  }
  return validCandidates;
}

/**
 * True if any log entry exists for the namespace strictly after the composite
 * (created_at, id) cursor. Used to decide whether a capped run left more
 * backlog to drain.
 */
export function hasMoreLogsAfter(
  db: Database.Database,
  namespace: string,
  cursorCreatedAt: string,
  cursorId: string,
): boolean {
  const row = db
    .prepare(
      `SELECT 1 FROM entries
         WHERE namespace = ? AND entry_type = 'log'
           AND is_current = 1
           AND NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = entries.id)
           AND (created_at > ? OR (created_at = ? AND id > ?))
         LIMIT 1`,
    )
    .get(namespace, cursorCreatedAt, cursorCreatedAt, cursorId);
  return row !== undefined;
}

/**
 * Fetch log entries for a namespace, optionally filtered to entries created after
 * sinceTimestamp. Returns entries ordered by created_at ASC.
 */
export function getLogsForConsolidation(
  db: Database.Database,
  namespace: string,
  sinceTimestamp?: string | null,
  sinceId?: string | null,
  maxLogs?: number | null,
): Entry[] {
  // Total-order paging on (created_at, id), oldest-first, optionally capped so a
  // large backlog drains incrementally over successive worker ticks instead of
  // producing one oversized synthesis request that truncates and fails to parse
  // (#51, finding driving original fix). The composite cursor means a window
  // that stops inside a same-timestamp bucket resumes correctly instead of
  // skipping the rest of that bucket forever (#51, finding 2).
  const hasLimit = typeof maxLogs === "number" && maxLogs > 0;
  const limitClause = hasLimit ? " LIMIT ?" : "";
  const order = " ORDER BY created_at ASC, id ASC";
  if (sinceTimestamp) {
    // With a known id cursor, page on the total order (created_at, id) so a
    // same-timestamp bucket split across windows resumes correctly. Without an
    // id (legacy/boundary callers), keep strict `created_at >` semantics.
    const hasId = typeof sinceId === "string" && sinceId.length > 0;
    const where = hasId
      ? "AND (created_at > ? OR (created_at = ? AND id > ?))"
      : "AND created_at > ?";
    const stmt = db.prepare(
      `SELECT * FROM entries
         WHERE namespace = ? AND entry_type = 'log'
           AND is_current = 1
           AND NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = entries.id)
           ${where}
         ${order}${limitClause}`,
    );
    const args: unknown[] = hasId
      ? [namespace, sinceTimestamp, sinceTimestamp, sinceId]
      : [namespace, sinceTimestamp];
    if (hasLimit) args.push(maxLogs);
    return stmt.all(...args) as Entry[];
  }
  const stmt = db.prepare(
    `SELECT * FROM entries
       WHERE namespace = ? AND entry_type = 'log'
         AND is_current = 1
         AND NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = entries.id)
       ${order}${limitClause}`,
  );
  return (hasLimit ? stmt.all(namespace, maxLogs) : stmt.all(namespace)) as Entry[];
}

/**
 * Retrieve consolidation metadata for a namespace, or null if not yet consolidated.
 */
export function getConsolidationMetadata(
  db: Database.Database,
  namespace: string,
): ConsolidationMetadata | null {
  return (
    db
      .prepare("SELECT * FROM consolidation_metadata WHERE namespace = ?")
      .get(namespace) as ConsolidationMetadata | undefined
  ) ?? null;
}

/**
 * Most recent successful synthesis timestamp across all namespaces, or null if
 * the worker has never run. Drives `memory_health.consolidation.last_synthesis_at`.
 */
export function getLastSynthesisAt(db: Database.Database, isOwner: boolean): string | null {
  if (!isOwner) throw new Error("memory_health helpers are owner-only");
  const row = db
    .prepare("SELECT MAX(last_consolidated_at) AS ts FROM consolidation_metadata")
    .get() as { ts: string | null };
  return row.ts ?? null;
}

/**
 * Average synthesis run duration (ms) across namespaces that recorded a duration,
 * rounded to the nearest integer, or null when no durations are recorded. Drives
 * `memory_health.consolidation.avg_latency_ms`.
 */
export function getAvgConsolidationLatencyMs(db: Database.Database, isOwner: boolean): number | null {
  if (!isOwner) throw new Error("memory_health helpers are owner-only");
  const row = db
    .prepare(
      "SELECT AVG(run_duration_ms) AS avg_ms FROM consolidation_metadata WHERE run_duration_ms IS NOT NULL",
    )
    .get() as { avg_ms: number | null };
  return row.avg_ms == null ? null : Math.round(row.avg_ms);
}

/**
 * Insert or update consolidation metadata for a namespace.
 * created_at is set on first insert; updated_at is always set to nowUTC().
 */
export function upsertConsolidationMetadata(
  db: Database.Database,
  metadata: Omit<ConsolidationMetadata, "created_at" | "updated_at">,
): void {
  const now = nowUTC();
  db
    .prepare(
      `INSERT INTO consolidation_metadata
         (namespace, last_consolidated_at, last_log_id, last_log_created_at,
          synthesis_model, synthesis_token_count, run_duration_ms,
          drain_in_progress, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(namespace) DO UPDATE SET
         last_consolidated_at = excluded.last_consolidated_at,
         last_log_id = excluded.last_log_id,
         last_log_created_at = excluded.last_log_created_at,
         synthesis_model = excluded.synthesis_model,
         synthesis_token_count = excluded.synthesis_token_count,
         run_duration_ms = excluded.run_duration_ms,
         drain_in_progress = excluded.drain_in_progress,
         updated_at = excluded.updated_at`,
    )
    .run(
      metadata.namespace,
      metadata.last_consolidated_at,
      metadata.last_log_id ?? null,
      metadata.last_log_created_at ?? null,
      metadata.synthesis_model,
      metadata.synthesis_token_count ?? null,
      metadata.run_duration_ms ?? null,
      metadata.drain_in_progress ? 1 : 0,
      now,
      now,
    );
}

/**
 * Replace all cross-references from sourceNamespace with a new set.
 * Runs in a transaction: deletes existing refs then inserts the new ones.
 */
export function replaceCrossReferences(
  db: Database.Database,
  sourceNamespace: string,
  refs: Array<Omit<CrossReference, "id" | "extracted_at" | "source_synthesis_id">>,
  sourceSynthesisId?: string,
): void {
  const txn = db.transaction(() => {
    db.prepare("DELETE FROM cross_references WHERE source_namespace = ?").run(sourceNamespace);

    // Use ON CONFLICT upsert so that duplicate (source, target, reference_type)
    // tuples within the same refs array (e.g. when the LLM emits the same pair
    // twice) are silently coalesced rather than throwing a UNIQUE constraint
    // error. The DELETE above already cleared all rows for this source_namespace,
    // so a conflict can only arise from within-call duplicates — the last one
    // wins (refreshing context/confidence), which is correct.
    const insert = db.prepare(
      `INSERT INTO cross_references
         (id, source_namespace, target_namespace, reference_type, context,
          confidence, extracted_at, source_synthesis_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_namespace, target_namespace, reference_type) DO UPDATE SET
         context = excluded.context,
         confidence = excluded.confidence,
         extracted_at = excluded.extracted_at,
         source_synthesis_id = excluded.source_synthesis_id`,
    );

    const extractedAt = nowUTC();
    for (const ref of refs) {
      insert.run(
        randomUUID(),
        sourceNamespace,        // use the trusted caller argument, not ref.source_namespace,
        ref.target_namespace,   // so a mis-typed ref can't overwrite another namespace's rows
        ref.reference_type,
        ref.context ?? null,
        ref.confidence,
        extractedAt,
        sourceSynthesisId ?? null,
      );
    }
  });

  txn();
}

/**
 * Additively upsert cross-references for a source namespace WITHOUT deleting
 * existing ones. Used while a backlog is draining across multiple runs: a
 * partial window is not an authoritative full ref set, so refs discovered in
 * earlier slices must survive later slices (#51, finding 3). Conflicts on
 * (source, target, reference_type) refresh context/confidence.
 */
export function addCrossReferences(
  db: Database.Database,
  sourceNamespace: string,
  refs: Array<Omit<CrossReference, "id" | "extracted_at" | "source_synthesis_id">>,
  sourceSynthesisId?: string,
): void {
  const txn = db.transaction(() => {
    const upsert = db.prepare(
      `INSERT INTO cross_references
         (id, source_namespace, target_namespace, reference_type, context,
          confidence, extracted_at, source_synthesis_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_namespace, target_namespace, reference_type) DO UPDATE SET
         context = excluded.context,
         confidence = excluded.confidence,
         extracted_at = excluded.extracted_at,
         source_synthesis_id = excluded.source_synthesis_id`,
    );
    const extractedAt = nowUTC();
    for (const ref of refs) {
      upsert.run(
        randomUUID(),
        sourceNamespace,
        ref.target_namespace,
        ref.reference_type,
        ref.context ?? null,
        ref.confidence,
        extractedAt,
        sourceSynthesisId ?? null,
      );
    }
  });

  txn();
}

/**
 * Count log entries in a namespace that were incorporated into synthesis
 * (created_at <= last_log_created_at from consolidation_metadata).
 * Returns null if the namespace has no consolidation metadata.
 */
export function countLogsIncorporated(
  db: Database.Database,
  namespace: string,
): number | null {
  const meta = (
    db
      .prepare("SELECT last_log_created_at FROM consolidation_metadata WHERE namespace = ?")
      .get(namespace) as { last_log_created_at: string | null } | undefined
  );
  if (!meta || !meta.last_log_created_at) return null;
  const row = db
    .prepare(
      `SELECT COUNT(*) as cnt FROM entries
       WHERE namespace = ? AND entry_type = 'log' AND is_current = 1 AND created_at <= ?`,
    )
    .get(namespace, meta.last_log_created_at) as { cnt: number };
  return row.cnt;
}

/**
 * Return all cross-references where namespace is either source or target,
 * ordered by extracted_at DESC.
 */
export function getCrossReferences(
  db: Database.Database,
  namespace: string,
): CrossReference[] {
  return db
    .prepare(
      `SELECT * FROM cross_references
       WHERE source_namespace = ? OR target_namespace = ?
       ORDER BY extracted_at DESC`,
    )
    .all(namespace, namespace) as CrossReference[];
}

// --- memory_health DB helpers (owner-only) ---

/**
 * Counts of entries by embedding_status, plus model-relative counts for the
 * active model. Used by the memory_health tool to surface the embedding queue
 * state, including the "stale model" case that raw status counts hide.
 *
 * `embedding_claimed_at` does not exist in the schema, so "stuck" is defined
 * as model-identity-based only (generated_stale + generated_null), not time-based.
 */
export interface EmbeddingQueueCounts {
  pending: number;
  processing: number;
  generated: number;
  failed: number;
  /** Generated entries matching the active model and, when provided, identity. */
  generated_current: number;
  /** Generated entries with known metadata incompatible with the active space. */
  generated_stale: number;
  /** Generated entries missing model or, in identity-aware mode, identity metadata. */
  generated_null: number;
  /**
   * Incompatible generated entries plus pending work. Identity-aware callers
   * also count failed and processing work until it yields compatible vectors.
   */
  reembedding_backlog: number;
  total: number;
  /**
   * Percentage with compatible embeddings (all generated in legacy mode), or `null`
   * when there are no entries at all (total == 0). `null` (not 0) so consumers
   * can distinguish "nothing to cover" from "0% covered".
   */
  coverage_pct: number | null;
}

export function getEmbeddingQueueCounts(
  db: Database.Database,
  activeModel: string,
  isOwner: boolean,
  activeIdentity?: string,
): EmbeddingQueueCounts {
  if (!isOwner) throw new Error("memory_health helpers are owner-only");
  return countEmbeddingCompatibility(db, activeModel, activeIdentity, true, true);
}

/** Read-only compatibility preview, including databases that predate identity metadata. */
export function previewEmbeddingCompatibility(
  db: Database.Database,
  activeModel: string,
  activeIdentity: string,
  isOwner: boolean,
): EmbeddingQueueCounts {
  if (!isOwner) throw new Error("memory_health helpers are owner-only");
  const columns = db.prepare("PRAGMA table_info(entries)").all() as Array<{ name: string }>;
  const hasIdentity = columns.some(({ name }) => name === "embedding_identity");
  const hasCodeHealth = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'code_health_records'",
  ).get() !== undefined;
  return countEmbeddingCompatibility(db, activeModel, activeIdentity, hasIdentity, hasCodeHealth);
}

function countEmbeddingCompatibility(
  db: Database.Database,
  activeModel: string,
  activeIdentity: string | undefined,
  hasIdentity: boolean,
  hasCodeHealth: boolean,
): EmbeddingQueueCounts {
  const identityAware = activeIdentity !== undefined;
  const identityColumn = hasIdentity ? "embedding_identity" : "NULL";
  const compatible = identityAware
    ? `embedding_model = ? AND ${identityColumn} = ?`
    : "embedding_model = ?";
  const unknown = identityAware
    ? `(embedding_model IS NULL OR ${identityColumn} IS NULL)`
    : "embedding_model IS NULL";
  const stale = identityAware
    ? `embedding_model IS NOT NULL AND ${identityColumn} IS NOT NULL AND (embedding_model != ? OR ${identityColumn} != ?)`
    : "embedding_model IS NOT NULL AND embedding_model != ?";
  const params = identityAware
    ? [activeModel, activeIdentity, activeModel, activeIdentity]
    : [activeModel, activeModel];
  const rows = db.prepare(
    `SELECT
       SUM(CASE WHEN embedding_status = 'pending'    THEN 1 ELSE 0 END) AS pending,
       SUM(CASE WHEN embedding_status = 'processing' THEN 1 ELSE 0 END) AS processing,
       SUM(CASE WHEN embedding_status = 'generated'  THEN 1 ELSE 0 END) AS generated,
       SUM(CASE WHEN embedding_status = 'failed'     THEN 1 ELSE 0 END) AS failed,
       SUM(CASE WHEN embedding_status = 'generated' AND (${compatible}) THEN 1 ELSE 0 END) AS generated_current,
       SUM(CASE WHEN embedding_status = 'generated' AND (${stale}) THEN 1 ELSE 0 END) AS generated_stale,
       SUM(CASE WHEN embedding_status = 'generated' AND ${unknown} THEN 1 ELSE 0 END) AS generated_null,
       COUNT(*) AS total
     FROM entries
     WHERE is_current = 1
       ${hasCodeHealth ? "AND NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = entries.id)" : ""}`,
  ).get(...params) as Record<"pending" | "processing" | "generated" | "failed" | "generated_current" | "generated_stale" | "generated_null" | "total", number | null>;
  const pending = rows.pending ?? 0;
  const processing = rows.processing ?? 0;
  const generated = rows.generated ?? 0;
  const failed = rows.failed ?? 0;
  const generated_current = rows.generated_current ?? 0;
  const generated_stale = rows.generated_stale ?? 0;
  const generated_null = rows.generated_null ?? 0;
  const total = rows.total ?? 0;
  const reembedding_backlog = generated_stale + generated_null + pending
    + (identityAware ? processing + failed : 0);
  const covered = identityAware ? generated_current : generated;
  const coverage_pct = total > 0 ? Math.round((covered / total) * 1000) / 10 : null;
  return {
    pending, processing, generated, failed, generated_current, generated_stale,
    generated_null, reembedding_backlog, total, coverage_pct,
  };
}

/** Total entry counts and namespace count for the memory_health memory_size section. */
export interface MemorySizeCounts {
  total_state_entries: number;
  total_log_entries: number;
  total_entries: number;
  namespace_count: number;
}

export function getMemorySizeCounts(db: Database.Database, isOwner: boolean): MemorySizeCounts {
  if (!isOwner) throw new Error("memory_health helpers are owner-only");
  const row = db.prepare(
    `SELECT
       SUM(CASE WHEN entry_type = 'state' THEN 1 ELSE 0 END) AS state_count,
       SUM(CASE WHEN entry_type = 'log'   THEN 1 ELSE 0 END) AS log_count,
       COUNT(*) AS total,
       COUNT(DISTINCT namespace) AS ns_count
     FROM entries
     WHERE NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = entries.id)`,
  ).get() as {
    state_count: number | null;
    log_count: number | null;
    total: number | null;
    ns_count: number | null;
  };

  return {
    total_state_entries: row.state_count ?? 0,
    total_log_entries: row.log_count ?? 0,
    total_entries: row.total ?? 0,
    namespace_count: row.ns_count ?? 0,
  };
}

/**
 * Bounded retrieval metrics for the memory_health retrieval section.
 * Uses direct SQL aggregates (NOT getInsightsByEntry) to avoid O(N) iteration.
 */
export interface HealthRetrievalMetrics {
  query_volume_7d: number;
  query_volume_30d: number;
  mode_mix_7d: { lexical: number; semantic: number; hybrid: number };
  retrieved_unused_count: number;
}

export function getHealthRetrievalMetrics(db: Database.Database, isOwner: boolean): HealthRetrievalMetrics {
  if (!isOwner) throw new Error("memory_health helpers are owner-only");

  const since7d = new Date(Date.now() - 7 * 86400000).toISOString();
  const since30d = new Date(Date.now() - 30 * 86400000).toISOString();

  const vol7d = (db.prepare(
    "SELECT COUNT(*) AS cnt FROM retrieval_events WHERE tool_name = 'memory_query' AND timestamp >= ?",
  ).get(since7d) as { cnt: number }).cnt;

  const vol30d = (db.prepare(
    "SELECT COUNT(*) AS cnt FROM retrieval_events WHERE tool_name = 'memory_query' AND timestamp >= ?",
  ).get(since30d) as { cnt: number }).cnt;

  const modeRows = db.prepare(
    `SELECT actual_mode, COUNT(*) AS cnt
     FROM retrieval_events
     WHERE tool_name = 'memory_query' AND timestamp >= ? AND actual_mode IS NOT NULL
     GROUP BY actual_mode`,
  ).all(since7d) as Array<{ actual_mode: string; cnt: number }>;

  const modeMix: { lexical: number; semantic: number; hybrid: number } = { lexical: 0, semantic: 0, hybrid: 0 };
  for (const row of modeRows) {
    if (row.actual_mode === "lexical" || row.actual_mode === "semantic" || row.actual_mode === "hybrid") {
      modeMix[row.actual_mode] = row.cnt;
    }
  }

  // retrieved_unused_count: uncapped COUNT(*) over the same event-scoped joins
  // as memory_orient/getInsightsByEntry. Using a dedicated count query (rather than
  // getInsightsByEntry(limit=N).filter(...).length) avoids (a) stale-outcome false
  // suppression (broad entry_id join across all time), (b) LIMIT-inside-CTE capping
  // the COUNT rather than the results, and (c) the result-cap undercount that made the
  // value saturate at the limit once the unused backlog grew past it (#161).
  const UNUSED_MIN_IMPRESSIONS = 5;
  let unusedCount = 0;
  try {
    const hasRecent = !!db.prepare(
      "SELECT 1 FROM retrieval_events WHERE timestamp >= ? LIMIT 1",
    ).get(since30d);
    if (hasRecent) {
      unusedCount = countUnusedSurfaces(db, UNUSED_MIN_IMPRESSIONS, since30d, true, isOwner);
    }
  } catch {
    // retrieval_events may not exist in very old DBs; treat as 0
    unusedCount = 0;
  }

  return {
    query_volume_7d: vol7d,
    query_volume_30d: vol30d,
    mode_mix_7d: modeMix,
    retrieved_unused_count: unusedCount,
  };
}

/**
 * Uncapped COUNT(*) of "unused surfaces": entries surfaced at least
 * `minImpressions` times (within the optional `since` window) with ZERO
 * follow-through (no opened_result / write_in_result_namespace /
 * log_in_result_namespace outcome on the same impression event).
 *
 * Replicates the event-scoped follow-through semantics of getInsightsByEntry
 * (same impression CTE, same per-event outcome joins) but wraps the result in
 * COUNT(*) with NO LIMIT, so the count is accurate even when the unused backlog
 * exceeds any display cap (#161). Used by getHealthRetrievalMetrics.
 */
export function countUnusedSurfaces(
  db: Database.Database,
  minImpressions: number,
  since: string | undefined,
  restrictToTracked: boolean,
  isOwner: boolean,
  trackedPatterns: readonly string[] = DEFAULT_TRACKED_PATTERNS,
): number {
  if (!isOwner) throw new Error("memory_health helpers are owner-only");
  const tracked = restrictToTracked
    ? trackedPatternsToSqlLike(trackedPatterns, "e.namespace")
    : { clause: "", params: [] as string[] };
  const trackedFilter = tracked.clause ? `AND ${tracked.clause}` : "";
  const eventTracked = restrictToTracked
    ? trackedPatternsToSqlLike(trackedPatterns, "rn.value")
    : { clause: "", params: [] as string[] };
  const eventScopeFilter = restrictToTracked
    ? `
        AND (
          json_array_length(rev.result_namespaces) = 0
          OR EXISTS (
            SELECT 1
            FROM json_each(rev.result_namespaces) AS rn
            WHERE ${eventTracked.clause}
          )
        )`
    : "";

  const sinceFilter = since ? "AND rev.timestamp >= ?" : "";
  const sinceParams: unknown[] = since ? [since] : [];

  const sql = `
    WITH scoped_entries AS MATERIALIZED (
      SELECT e.id, e.namespace
      FROM entries e
      WHERE TRUE
        ${trackedFilter}
    ),
    candidate_events AS MATERIALIZED (
      SELECT rev.id AS event_id, rev.result_ids
      FROM retrieval_events rev
      WHERE rev.tool_name IN ('memory_query', 'memory_attention')
        AND json_array_length(rev.result_ids) > 0
        ${sinceFilter}
        ${eventScopeFilter}
    ),
    impressions_cte AS (
      SELECT se.id AS entry_id, ce.event_id
      FROM candidate_events ce
      CROSS JOIN json_each(ce.result_ids) AS e_json
      JOIN scoped_entries se ON se.id = e_json.value
    ),
    per_entry AS (
      SELECT
        imp.entry_id,
        COUNT(DISTINCT imp.event_id) AS impressions,
        COUNT(DISTINCT CASE
          WHEN op.retrieval_event_id IS NOT NULL
            OR ro_w.retrieval_event_id IS NOT NULL
            OR ro_l.retrieval_event_id IS NOT NULL
          THEN imp.event_id
        END) AS followthrough_events
      FROM impressions_cte imp
      JOIN scoped_entries e ON e.id = imp.entry_id
      LEFT JOIN retrieval_outcomes op ON op.retrieval_event_id = imp.event_id
        AND op.outcome_type = 'opened_result'
        AND op.entry_id = imp.entry_id
      LEFT JOIN retrieval_outcomes ro_w ON ro_w.retrieval_event_id = imp.event_id
        AND ro_w.outcome_type = 'write_in_result_namespace'
        AND (e.namespace IS NULL OR ro_w.namespace IS NULL OR ro_w.namespace = e.namespace)
      LEFT JOIN retrieval_outcomes ro_l ON ro_l.retrieval_event_id = imp.event_id
        AND ro_l.outcome_type = 'log_in_result_namespace'
        AND (e.namespace IS NULL OR ro_l.namespace IS NULL OR ro_l.namespace = e.namespace)
      GROUP BY imp.entry_id
    )
    SELECT COUNT(*) AS cnt
    FROM per_entry
    WHERE impressions >= ? AND followthrough_events = 0
  `;

  const row = db
    .prepare(sql)
    .get(...tracked.params, ...sinceParams, ...eventTracked.params, minImpressions) as { cnt: number } | undefined;
  return row?.cnt ?? 0;
}

/** p50/p95 query latency (ms) for the memory_health retrieval section. */
export interface RetrievalLatencyPercentiles {
  p50_ms: number | null;
  p95_ms: number | null;
}

/**
 * Nearest-rank p50/p95 of memory_query wall-clock latency over a 7-day window.
 * SQLite has no PERCENTILE_CONT, so we compute n first, then select the value
 * at OFFSET max(0, min(n-1, ceil(pct*n)-1)) — matching the computeP95 helper
 * used for tool_calls p95 response sizes. The trunc(pct*(n-1)) formula used
 * in the original implementation under-reports p95 at small n (n=2 gives index
 * 0 = minimum rather than index 1 = maximum; n=10 gives index 8 rather than 9).
 * Returns nulls when there are no timed query events in the window.
 * Owner-only (defense-in-depth — mirrors the sibling health helpers).
 */
export function getRetrievalLatencyPercentiles(
  db: Database.Database,
  isOwner: boolean,
): RetrievalLatencyPercentiles {
  if (!isOwner) throw new Error("memory_health helpers are owner-only");
  const since7d = new Date(Date.now() - 7 * 86400000).toISOString();

  const n = (db.prepare(
    "SELECT COUNT(*) AS cnt FROM retrieval_events WHERE tool_name = 'memory_query' AND timestamp >= ? AND duration_ms IS NOT NULL",
  ).get(since7d) as { cnt: number }).cnt;

  if (n === 0) return { p50_ms: null, p95_ms: null };

  const pctStmt = db.prepare(
    `SELECT duration_ms FROM retrieval_events
     WHERE tool_name = 'memory_query' AND timestamp >= ? AND duration_ms IS NOT NULL
     ORDER BY duration_ms ASC
     LIMIT 1 OFFSET ?`,
  );
  const valueAt = (pct: number): number | null => {
    // Nearest-rank: ceil(pct*n)-1, clamped to [0, n-1]. Matches computeP95().
    const offset = Math.max(0, Math.min(n - 1, Math.ceil(pct * n) - 1));
    const row = pctStmt.get(since7d, offset) as { duration_ms: number } | undefined;
    return row?.duration_ms ?? null;
  };

  return { p50_ms: valueAt(0.5), p95_ms: valueAt(0.95) };
}

/** Distribution of all entries by classification level. */
export interface ClassificationDistribution {
  public: number;
  internal: number;
  "client-confidential": number;
  "client-restricted": number;
}

export function getClassificationDistribution(db: Database.Database, isOwner: boolean): ClassificationDistribution {
  if (!isOwner) throw new Error("memory_health helpers are owner-only");
  const rows = db.prepare(
    `SELECT classification, COUNT(*) AS cnt FROM entries
      WHERE NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = entries.id)
      GROUP BY classification`,
  ).all() as Array<{ classification: string; cnt: number }>;

  const dist: ClassificationDistribution = {
    public: 0,
    internal: 0,
    "client-confidential": 0,
    "client-restricted": 0,
  };
  for (const row of rows) {
    if (row.classification === "public" || row.classification === "internal" ||
        row.classification === "client-confidential" || row.classification === "client-restricted") {
      dist[row.classification] = row.cnt;
    }
  }
  return dist;
}

/**
 * Security event counts for the memory_health security_events section.
 * Reads from redaction_log (Librarian redaction events) and audit_log
 * (cross_zone_block containment events). access-denied counts are a separate
 * metric in classification.access_denied_7d (getAccessDeniedCount7d); they
 * are NOT included here because security_events is scoped to content-policy
 * events (redaction + cross-zone containment) while access-denied is an
 * access-control telemetry signal.
 */
export interface SecurityEventCounts {
  redaction_events_7d: number;
  redaction_events_30d: number;
  cross_zone_blocks_7d: number;
  cross_zone_blocks_30d: number;
}

export function getSecurityEventCounts(db: Database.Database, isOwner: boolean): SecurityEventCounts {
  if (!isOwner) throw new Error("memory_health helpers are owner-only");
  const since7d = new Date(Date.now() - 7 * 86400000).toISOString();
  const since30d = new Date(Date.now() - 30 * 86400000).toISOString();

  const red7 = (db.prepare(
    "SELECT COUNT(*) AS cnt FROM redaction_log WHERE created_at >= ?",
  ).get(since7d) as { cnt: number }).cnt;

  const red30 = (db.prepare(
    "SELECT COUNT(*) AS cnt FROM redaction_log WHERE created_at >= ?",
  ).get(since30d) as { cnt: number }).cnt;

  const cross7 = (db.prepare(
    "SELECT COUNT(*) AS cnt FROM audit_log WHERE action = 'cross_zone_block' AND timestamp >= ?",
  ).get(since7d) as { cnt: number }).cnt;

  const cross30 = (db.prepare(
    "SELECT COUNT(*) AS cnt FROM audit_log WHERE action = 'cross_zone_block' AND timestamp >= ?",
  ).get(since30d) as { cnt: number }).cnt;

  return {
    redaction_events_7d: red7,
    redaction_events_30d: red30,
    cross_zone_blocks_7d: cross7,
    cross_zone_blocks_30d: cross30,
  };
}

/**
 * Count access-denied security events (audit_log action = 'access_denied')
 * over the last 7 days. Feeds memory_health classification.access_denied_7d.
 * Owner-only (defense-in-depth — mirrors the sibling health helpers).
 */
export function getAccessDeniedCount7d(db: Database.Database, isOwner: boolean): number {
  if (!isOwner) throw new Error("memory_health helpers are owner-only");
  const since7d = new Date(Date.now() - 7 * 86400000).toISOString();
  return (db.prepare(
    "SELECT COUNT(*) AS cnt FROM audit_log WHERE action = 'access_denied' AND timestamp >= ?",
  ).get(since7d) as { cnt: number }).cnt;
}
