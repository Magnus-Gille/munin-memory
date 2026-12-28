import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import Database from "better-sqlite3";
import { unlinkSync, existsSync } from "node:fs";
import * as sqliteVec from "sqlite-vec";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ownerContext } from "../src/access.js";
import {
  runMigrations,
  getSchemaVersion,
  migrations,
  registerMuninUDFs,
  splitCamelCaseTokens,
} from "../src/migrations.js";
import { initDatabase, writeState, readState, queryEntries } from "../src/db.js";
import { registerTools } from "../src/tools.js";
import {
  createReviewProposal,
  pruneReviewProposals,
} from "../src/review-inbox.js";
import { createTestStorage } from "./helpers/test-storage.js";

const TEST_STORAGE = createTestStorage("migrations");
const TEST_DB_PATH = TEST_STORAGE.path;

function cleanupTestDb() {
  for (const suffix of ["", "-wal", "-shm"]) {
    const path = TEST_DB_PATH + suffix;
    if (existsSync(path)) unlinkSync(path);
  }
}

function openRawDb(): Database.Database {
  const db = new Database(TEST_DB_PATH);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  return db;
}

function applyMigrationsThrough(db: Database.Database, maximumVersion: number): void {
  registerMuninUDFs(db);
  db.exec(`CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`);
  for (const migration of migrations.filter(({ version }) => version <= maximumVersion)) {
    db.transaction(() => {
      migration.up(db);
      db.prepare("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)")
        .run(migration.version, "2026-10-10T00:00:00.000Z");
    })();
  }
}

function insertLegacyReceipt(
  db: Database.Database,
  values: {
    principal: string;
    key: string;
    tool: string;
    namespace: string;
    entryId: string;
    classification?: string;
  },
): void {
  db.prepare(`INSERT INTO write_receipts (
    principal_id, idempotency_key, tool_name, namespace, request_hash, entry_id,
    entry_key, entry_updated_at, classification, result_status, valid_from, supersedes
  ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 'stored', NULL, NULL)`).run(
    values.principal, values.key, values.tool, values.namespace, "hash",
    values.entryId, "2026-10-10T00:00:00.000Z", values.classification ?? "internal",
  );
}

function makeReviewCall(db: Database.Database) {
  const server = new Server(
    { name: "migration-review-test", version: "0.0.1" },
    { capabilities: { tools: {} } },
  );
  registerTools(server, db, undefined, ownerContext());
  return async (name: string, args: Record<string, unknown> = {}) => {
    const handler = (
      server as unknown as { _requestHandlers: Map<string, Function> }
    )._requestHandlers.get("tools/call");
    const response = await handler!({
      method: "tools/call",
      params: {
        name,
        arguments: name === "memory_review" && args.scope === undefined
          ? { ...args, scope: "principal" }
          : args,
      },
    });
    return JSON.parse((response as { content: Array<{ text: string }> }).content[0].text) as Record<string, unknown>;
  };
}

beforeEach(() => {
  cleanupTestDb();
});

afterEach(() => {
  cleanupTestDb();
});

afterAll(TEST_STORAGE.cleanup);

describe("runMigrations", () => {
  it("creates schema_version table", () => {
    const db = openRawDb();
    runMigrations(db);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'")
      .all() as Array<{ name: string }>;
    expect(tables).toHaveLength(1);
    db.close();
  });

  it("applies all migrations and records them", () => {
    const db = openRawDb();
    runMigrations(db);

    const version = getSchemaVersion(db);
    expect(version).toBe(migrations.length);

    const records = db
      .prepare("SELECT * FROM schema_version ORDER BY version")
      .all() as Array<{ version: number; applied_at: string }>;
    expect(records.length).toBe(migrations.length);
    expect(records[0].version).toBe(1);
    expect(records[0].applied_at).toBeTruthy();
    db.close();
  });

  it("creates all expected tables", () => {
    const db = openRawDb();
    runMigrations(db);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = tables.map((t) => t.name);
    expect(names).toContain("entries");
    expect(names).toContain("audit_log");
    expect(names).toContain("entries_fts");
    expect(names).toContain("entry_intake");
    expect(names).toContain("query_snapshots");
    expect(names).toContain("review_proposals");
    expect(names).toContain("review_proposal_events");
    expect(names).toContain("schema_version");
    db.close();
  });

  it("creates expected indexes", () => {
    const db = openRawDb();
    runMigrations(db);

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = indexes.map((i) => i.name);
    expect(names).toContain("idx_entries_ns_key");
    expect(names).toContain("idx_entries_ns_type_key");
    expect(names).toContain("idx_entries_ns_type_created");
    expect(names).toContain("idx_entries_state_history");
    expect(names).toContain("idx_entries_created");
    expect(names).toContain("idx_entries_state_valid_until");
    expect(names).toContain("idx_commitments_namespace_status_due");
    expect(names).toContain("idx_commitments_source_entry");
    expect(names).toContain("idx_entries_ns_owner");
    expect(names).toContain("idx_audit_timestamp");
    expect(names).toContain("idx_audit_entry_id");
    expect(names).toContain("idx_query_snapshots_expires_at");
    expect(names).toContain("idx_query_snapshots_principal_created");
    expect(names).toContain("idx_query_snapshots_created");
    expect(names).toContain("idx_review_proposals_creator_status_updated");
    expect(names).toContain("idx_review_proposals_creator_session_status_updated");
    expect(names).toContain("idx_review_proposals_expiry");
    expect(names).toContain("idx_review_proposals_terminal_retention");
    expect(names).toContain("idx_review_proposal_events_proposal_created");
    db.close();
  });

  it("creates FTS5 triggers", () => {
    const db = openRawDb();
    runMigrations(db);

    const triggers = db
      .prepare("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = triggers.map((t) => t.name);
    expect(names).toContain("entries_ai");
    expect(names).toContain("entries_ad");
    expect(names).toContain("entries_au");
    db.close();
  });

  it("is idempotent — running twice does not error or duplicate", () => {
    const db = openRawDb();
    runMigrations(db);
    runMigrations(db);

    const version = getSchemaVersion(db);
    expect(version).toBe(migrations.length);

    const records = db
      .prepare("SELECT * FROM schema_version")
      .all() as Array<{ version: number }>;
    expect(records).toHaveLength(migrations.length);
    db.close();
  });

  it("reconciles the pre-merge v23 histories without losing either index", () => {
    const db = openRawDb();
    registerMuninUDFs(db);
    db.exec(`
      CREATE TABLE schema_version (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);
    for (const migration of migrations.filter(({ version }) => version <= 22)) {
      migration.up(db);
      db.prepare("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)")
        .run(migration.version, new Date().toISOString());
    }

    // The pre-merge #300 branch used v23 for this index before #299 occupied
    // v23 on main. Mark that history as applied, then let v24 repair the
    // state-history index while remaining idempotent for the review index.
    db.exec(`
      CREATE INDEX idx_review_proposals_terminal_retention
        ON review_proposals(status, payload_purged_at, terminal_at, id);
    `);
    db.prepare("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)")
      .run(23, new Date().toISOString());

    runMigrations(db);

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all() as Array<{ name: string }>;
    const names = indexes.map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining([
      "idx_entries_state_history",
      "idx_review_proposals_terminal_retention",
    ]));
    expect(getSchemaVersion(db)).toBe(migrations[migrations.length - 1].version);
    db.close();
  });

  it("backfills old-main timeout terminals before expiry-based review retention", async () => {
    const db = openRawDb();
    registerMuninUDFs(db);
    db.exec(`
      CREATE TABLE schema_version (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);
    for (const migration of migrations.filter(({ version }) => version <= 23)) {
      migration.up(db);
      db.prepare("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)")
        .run(migration.version, new Date().toISOString());
    }

    const expiresAt = "2026-06-02T10:00:00.000Z";
    const lateTerminalAt = "2026-07-31T12:00:00.000Z";
    const operationContent = "Legacy timeout operation that must be purged";
    const sourceExcerpt = "Legacy timeout source excerpt that must be purged";
    const createLegacyTerminal = (
      status: "approved" | "declined" | "expired" | "failed" | "superseded",
      terminalCode: string,
    ) => {
      const created = createReviewProposal(db, {
        creatorPrincipalId: "owner",
        operation: {
          action: "memory_log",
          namespace: `projects/legacy-upgrade/${status}`,
          content: `${operationContent} (${status})`,
        },
        classification: "internal",
        confidence: 1,
        reasons: [`legacy ${status} proposal`],
        sourceRefs: [],
        sourceExcerpt: `${sourceExcerpt} (${status})`,
        sourceHash: `legacy-${status}-hash`,
        createdAt: "2026-06-01T10:00:00.000Z",
        expiresAt,
      });
      db.prepare(
        `UPDATE review_proposals
         SET status = ?, terminal_code = ?, terminal_detail = ?,
             updated_at = ?, terminal_at = ?
         WHERE id = ?`,
      ).run(status, terminalCode, `legacy ${status} terminal`, lateTerminalAt, lateTerminalAt, created.id);
      return created.id;
    };

    const timeoutId = createLegacyTerminal("expired", "review_expired");
    db.prepare(
      `INSERT INTO review_proposal_events
         (proposal_id, actor_principal_id, event_type, from_status, to_status, detail, created_at)
       VALUES (?, ?, 'expired', 'pending', 'expired', ?, ?)`,
    ).run(
      timeoutId,
      "system:maintenance",
      JSON.stringify({ reason: "legacy maintenance observed timeout" }),
      lateTerminalAt,
    );
    const protectedIds = [
      createLegacyTerminal("declined", "review_declined"),
      createLegacyTerminal("failed", "application_error"),
      createLegacyTerminal("approved", "review_approved"),
      createLegacyTerminal("superseded", "review_superseded"),
      createLegacyTerminal("expired", "manual_expired"),
    ];
    const beforeEvents = db.prepare(
      `SELECT id, proposal_id, actor_principal_id, event_type, from_status,
              to_status, detail, created_at
       FROM review_proposal_events
       WHERE proposal_id = ? ORDER BY id`,
    ).all(timeoutId);
    const beforeProtected = protectedIds.map((id) => db.prepare(
      `SELECT id, status, terminal_code, terminal_at, updated_at
       FROM review_proposals WHERE id = ?`,
    ).get(id));

    runMigrations(db);

    const normalized = db.prepare(
      `SELECT status, terminal_code, terminal_at, updated_at,
              expires_at, current_operation, source_excerpt, payload_purged_at
       FROM review_proposals WHERE id = ?`,
    ).get(timeoutId) as {
      status: string;
      terminal_code: string;
      terminal_at: string;
      updated_at: string;
      expires_at: string;
      current_operation: string | null;
      source_excerpt: string | null;
      payload_purged_at: string | null;
    };
    expect(normalized).toMatchObject({
      status: "expired",
      terminal_code: "review_expired",
      terminal_at: expiresAt,
      updated_at: lateTerminalAt,
      expires_at: expiresAt,
      current_operation: expect.stringContaining(operationContent),
      source_excerpt: `${sourceExcerpt} (expired)`,
      payload_purged_at: null,
    });
    expect(db.prepare(
      `SELECT id, proposal_id, actor_principal_id, event_type, from_status,
              to_status, detail, created_at
       FROM review_proposal_events
       WHERE proposal_id = ? ORDER BY id`,
    ).all(timeoutId)).toEqual(beforeEvents);
    expect(protectedIds.map((id) => db.prepare(
      `SELECT id, status, terminal_code, terminal_at, updated_at
       FROM review_proposals WHERE id = ?`,
    ).get(id))).toEqual(beforeProtected);

    const migration24 = migrations.find(({ version }) => version === 24);
    expect(migration24).toBeDefined();
    const beforeIdempotent = db.prepare(
      `SELECT status, terminal_code, terminal_at, updated_at,
              current_operation, source_excerpt, payload_purged_at
       FROM review_proposals WHERE id = ?`,
    ).get(timeoutId);
    migration24!.up(db);
    expect(db.prepare(
      `SELECT status, terminal_code, terminal_at, updated_at,
              current_operation, source_excerpt, payload_purged_at
       FROM review_proposals WHERE id = ?`,
    ).get(timeoutId)).toEqual(beforeIdempotent);
    expect(db.prepare(
      `SELECT id, proposal_id, actor_principal_id, event_type, from_status,
              to_status, detail, created_at
       FROM review_proposal_events
       WHERE proposal_id = ? ORDER BY id`,
    ).all(timeoutId)).toEqual(beforeEvents);

    const pruned = pruneReviewProposals(db, "2026-08-01T12:00:00.000Z");
    expect(pruned).toEqual({
      expired: 0,
      payloads_purged: 1,
      undo_snapshots_purged: 0,
    });
    expect(db.prepare(
      `SELECT terminal_at, current_operation, source_excerpt, payload_purged_at
       FROM review_proposals WHERE id = ?`,
    ).get(timeoutId)).toEqual({
      terminal_at: expiresAt,
      current_operation: null,
      source_excerpt: null,
      payload_purged_at: expect.any(String),
    });

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-01T12:00:00.000Z"));
    try {
      const call = makeReviewCall(db);
      const listed = await call("memory_review", { action: "list" }) as {
        proposals: Array<Record<string, unknown>>;
      };
      const listedTimeout = listed.proposals.find(({ id }) => id === timeoutId);
      expect(listedTimeout).toMatchObject({
        id: timeoutId,
        status: "expired",
        current_operation: null,
        source_excerpt: null,
      });
      expect(JSON.stringify(listedTimeout)).not.toContain(operationContent);
      expect(JSON.stringify(listedTimeout)).not.toContain(sourceExcerpt);

      const inspected = await call("memory_review", {
        action: "get",
        proposal_id: timeoutId,
      });
      expect(inspected).toMatchObject({
        id: timeoutId,
        status: "expired",
        current_operation: null,
        source_excerpt: null,
      });
      expect(JSON.stringify(inspected)).not.toContain(operationContent);
      expect(JSON.stringify(inspected)).not.toContain(sourceExcerpt);

      const beforePreview = db.prepare(
        `SELECT status, terminal_at, updated_at, payload_purged_at,
                current_operation, source_excerpt
         FROM review_proposals WHERE id = ?`,
      ).get(timeoutId);
      const preview = await call("memory_review", {
        action: "preview",
        proposal_id: timeoutId,
      });
      expect(preview).toMatchObject({
        proposal_id: timeoutId,
        status: "expired",
        preview_wrote_memory: false,
        approval_would_write_memory: false,
      });
      expect(preview).not.toHaveProperty("exact_operation");
      expect(JSON.stringify(preview)).not.toContain(operationContent);
      expect(JSON.stringify(preview)).not.toContain(sourceExcerpt);
      expect(db.prepare(
        `SELECT status, terminal_at, updated_at, payload_purged_at,
                current_operation, source_excerpt
         FROM review_proposals WHERE id = ?`,
      ).get(timeoutId)).toEqual(beforePreview);
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it("skips already-applied migrations", () => {
    const db = openRawDb();
    runMigrations(db);

    // Manually insert a row to prove migration 1 didn't re-run
    db.prepare(
      "INSERT INTO entries (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at) VALUES (?, ?, ?, 'state', ?, '[]', 'test', ?, ?)",
    ).run("test-id", "test/ns", "marker", "survives re-migration", "2025-01-01T00:00:00.000Z", "2025-01-01T00:00:00.000Z");

    // Run again — should not drop/recreate tables
    runMigrations(db);

    const entry = db
      .prepare("SELECT content FROM entries WHERE id = 'test-id'")
      .get() as { content: string } | undefined;
    expect(entry?.content).toBe("survives re-migration");
    db.close();
  });
});

describe("migration v29 — bind code-health receipts to retained records", () => {
  it("adds the nullable binding on fresh databases", () => {
    const db = openRawDb();
    runMigrations(db);
    const columns = db.prepare("PRAGMA table_info(write_receipts)").all() as Array<{ name: string; notnull: number }>;
    expect(columns.find(({ name }) => name === "code_health_record_id")).toMatchObject({ notnull: 0 });
    expect(getSchemaVersion(db)).toBe(35);
    db.close();
  });

  it("backfills live aliases by same-principal entry and deleted originals by idempotency key", () => {
    const db = openRawDb();
    applyMigrationsThrough(db, 28);
    const liveEntryId = "code-health-live-entry";
    const now = "2026-10-10T00:00:00.000Z";
    db.prepare(`INSERT INTO entries
      (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at)
      VALUES (?, 'projects/code-health', NULL, 'log', '{}', '["code-health:evidence-v1"]', 'agent:a', ?, ?)`)
      .run(liveEntryId, now, now);
    db.prepare(`INSERT INTO code_health_records
      (principal_id, record_id, namespace, entry_id, payload_hash, expires_at, idempotency_key)
      VALUES ('agent:a', 'ref:live', 'projects/code-health', ?, 'hash-live', '2027-04-10T00:00:00.000Z', 'key-original')`)
      .run(liveEntryId);
    db.prepare(`INSERT INTO code_health_records
      (principal_id, record_id, namespace, entry_id, payload_hash, expires_at, idempotency_key)
      VALUES ('agent:a', 'ref:deleted', NULL, NULL, 'hash-deleted', '2027-04-10T00:00:00.000Z', 'key-deleted')`).run();
    insertLegacyReceipt(db, { principal: "agent:a", key: "key-original", tool: "memory_code_health", namespace: "projects/code-health", entryId: liveEntryId });
    insertLegacyReceipt(db, { principal: "agent:a", key: "key-alias", tool: "memory_code_health", namespace: "projects/code-health", entryId: liveEntryId });
    insertLegacyReceipt(db, { principal: "agent:a", key: "key-deleted", tool: "memory_code_health", namespace: "", entryId: "", classification: "public" });
    insertLegacyReceipt(db, { principal: "agent:a", key: "key-unrelated", tool: "memory_write", namespace: "projects/code-health", entryId: liveEntryId });

    runMigrations(db);
    const bindings = db.prepare(`SELECT idempotency_key, code_health_record_id FROM write_receipts
      WHERE principal_id = 'agent:a' ORDER BY idempotency_key`).all();
    expect(bindings).toEqual([
      { idempotency_key: "key-alias", code_health_record_id: "ref:live" },
      { idempotency_key: "key-deleted", code_health_record_id: "ref:deleted" },
      { idempotency_key: "key-original", code_health_record_id: "ref:live" },
      { idempotency_key: "key-unrelated", code_health_record_id: null },
    ]);
    db.close();
  });

  it("fails closed when a deleted alias cannot be mapped without guessing", () => {
    const db = openRawDb();
    applyMigrationsThrough(db, 28);
    db.prepare(`INSERT INTO code_health_records
      (principal_id, record_id, namespace, entry_id, payload_hash, expires_at, idempotency_key)
      VALUES ('agent:a', 'ref:deleted', NULL, NULL, 'hash-deleted', '2027-04-10T00:00:00.000Z', 'key-original')`).run();
    insertLegacyReceipt(db, { principal: "agent:a", key: "key-original", tool: "memory_code_health", namespace: "", entryId: "", classification: "public" });
    insertLegacyReceipt(db, { principal: "agent:a", key: "key-alias", tool: "memory_code_health", namespace: "projects/code-health", entryId: "deleted-entry" });

    expect(() => runMigrations(db)).toThrow(/unbound memory_code_health write receipts/);
    expect(getSchemaVersion(db)).toBe(28);
    expect((db.prepare("PRAGMA table_info(write_receipts)").all() as Array<{ name: string }>).some(({ name }) => name === "code_health_record_id")).toBe(false);
    db.close();
  });
});

describe("migration v30 — repair managed-row FTS exclusion", () => {
  it("purges live and orphaned managed terms while preserving ordinary augmented search", () => {
    const db = openRawDb();
    applyMigrationsThrough(db, 29);
    const now = "2026-10-10T00:00:00.000Z";
    db.prepare(`INSERT INTO entries
      (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at)
      VALUES ('ordinary-row', 'projects/ordinarytarget', 'note', 'state', 'OrdinaryWebFetch migrordinarytoken', '[]', 'agent:a', ?, ?)`)
      .run(now, now);
    const insertManaged = db.prepare(`INSERT INTO entries
      (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at)
      VALUES (?, 'projects/managedtarget', NULL, 'log', ?, '["code-health:evidence-v1"]', 'agent:a', ?, ?)`);
    const liveId = "live-managed-row";
    const deletedId = "deleted-managed-row";
    insertManaged.run(liveId, "livecodehealthmigrationtoken", now, now);
    insertManaged.run(deletedId, "orphanedcodehealthmigrationtoken", now, now);
    db.prepare(`INSERT INTO code_health_records
      (principal_id, record_id, namespace, entry_id, payload_hash, expires_at)
      VALUES ('agent:a', 'ref:live-managed', 'projects/managedtarget', ?, 'live-hash', '2099-01-01T00:00:00.000Z'),
             ('agent:a', 'ref:deleted-managed', 'projects/managedtarget', ?, 'deleted-hash', '2099-01-01T00:00:00.000Z')`)
      .run(liveId, deletedId);

    // Reproduce contamination from a prior faulty rebuild; the deleted row's
    // FTS terms become orphaned because migration 28 intentionally skips its
    // managed-row delete trigger.
    const injectStale = db.prepare(`INSERT INTO entries_fts(rowid, content, namespace, key, tags)
      SELECT rowid, content, namespace, key, tags FROM entries WHERE id = ?`);
    injectStale.run(liveId);
    injectStale.run(deletedId);
    db.prepare("DELETE FROM entries WHERE id = ?").run(deletedId);
    const find = (term: string) => db.prepare(
      "SELECT rowid FROM entries_fts WHERE entries_fts MATCH ?",
    ).all(`\"${term}\"`);
    expect(find("livecodehealthmigrationtoken")).toHaveLength(1);
    expect(find("orphanedcodehealthmigrationtoken")).toHaveLength(1);

    runMigrations(db);

    expect(getSchemaVersion(db)).toBe(35);
    expect(find("livecodehealthmigrationtoken")).toHaveLength(0);
    expect(find("orphanedcodehealthmigrationtoken")).toHaveLength(0);
    expect(find("ordinarywebfetch")).toHaveLength(1);
    expect(find("web fetch")).toHaveLength(1);
    db.close();
  });
});

describe("migration v22 — durable review inbox", () => {
  it("does not let review audit metadata prevent later entry deletion", () => {
    const db = openRawDb();
    runMigrations(db);
    const foreignKeys = db.prepare(
      "PRAGMA foreign_key_list(review_proposals)",
    ).all() as Array<{ table: string }>;

    expect(foreignKeys.some((foreignKey) => foreignKey.table === "entries")).toBe(false);
    db.close();
  });

  it("enforces proposal lifecycle values and append-only review events", () => {
    const db = openRawDb();
    runMigrations(db);
    const now = "2026-07-23T10:00:00.000Z";

    db.prepare(
      `INSERT INTO review_proposals
         (id, creator_principal_id, operation_type, target_namespace, target_key,
          classification, confidence, reasons, source_refs, source_excerpt,
          source_hash, original_operation, current_operation, status,
          created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "proposal-1",
      "owner",
      "memory_write",
      "projects/test",
      "status",
      "internal",
      0.9,
      '["explicit current state"]',
      "[]",
      "bounded source",
      "source-hash",
      '{"action":"memory_write"}',
      '{"action":"memory_write"}',
      "pending",
      now,
      now,
      "2026-08-22T10:00:00.000Z",
    );

    db.prepare(
      `INSERT INTO review_proposal_events
         (proposal_id, actor_principal_id, event_type, from_status, to_status, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("proposal-1", "owner", "created", null, "pending", "{}", now);

    expect(() => db.prepare(
      "UPDATE review_proposal_events SET detail = '{}' WHERE proposal_id = ?",
    ).run("proposal-1")).toThrow(/append-only/i);
    expect(() => db.prepare(
      "DELETE FROM review_proposal_events WHERE proposal_id = ?",
    ).run("proposal-1")).toThrow(/append-only/i);
    expect(() => db.prepare(
      "UPDATE review_proposals SET status = 'unknown' WHERE id = ?",
    ).run("proposal-1")).toThrow();
    db.close();
  });
});

describe("getSchemaVersion", () => {
  it("returns 0 for empty schema_version table", () => {
    const db = openRawDb();
    db.exec("CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    expect(getSchemaVersion(db)).toBe(0);
    db.close();
  });

  it("returns highest applied version", () => {
    const db = openRawDb();
    runMigrations(db);
    expect(getSchemaVersion(db)).toBe(migrations[migrations.length - 1].version);
    db.close();
  });
});

describe("migration upgrades existing databases", () => {
  it("handles pre-migration database (schema exists, no schema_version)", () => {
    // Simulate a pre-migration database by creating the schema directly
    const db = openRawDb();
    db.exec(`
      CREATE TABLE entries (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        key TEXT,
        entry_type TEXT NOT NULL CHECK(entry_type IN ('state', 'log')),
        content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(tags) AND json_type(tags) = 'array'),
        agent_id TEXT DEFAULT 'default',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK(
          (entry_type = 'state' AND key IS NOT NULL) OR
          (entry_type = 'log' AND key IS NULL)
        )
      );
      CREATE UNIQUE INDEX idx_entries_ns_key ON entries(namespace, key) WHERE entry_type = 'state';
      CREATE INDEX idx_entries_ns_type_key ON entries(namespace, entry_type, key);
      CREATE INDEX idx_entries_ns_type_created ON entries(namespace, entry_type, created_at DESC);
      CREATE INDEX idx_entries_created ON entries(created_at);
      CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        agent_id TEXT NOT NULL DEFAULT 'default',
        action TEXT NOT NULL,
        namespace TEXT NOT NULL,
        key TEXT,
        detail TEXT
      );
      CREATE INDEX idx_audit_timestamp ON audit_log(timestamp);
    `);
    db.exec(`
      CREATE VIRTUAL TABLE entries_fts USING fts5(
        content, namespace, key, tags,
        content='entries', content_rowid='rowid'
      );
      CREATE TRIGGER entries_ai AFTER INSERT ON entries BEGIN
        INSERT INTO entries_fts(rowid, content, namespace, key, tags)
        VALUES (new.rowid, new.content, new.namespace, new.key, new.tags);
      END;
      CREATE TRIGGER entries_ad AFTER DELETE ON entries BEGIN
        INSERT INTO entries_fts(entries_fts, rowid, content, namespace, key, tags)
        VALUES('delete', old.rowid, old.content, old.namespace, old.key, old.tags);
      END;
      CREATE TRIGGER entries_au AFTER UPDATE ON entries BEGIN
        INSERT INTO entries_fts(entries_fts, rowid, content, namespace, key, tags)
        VALUES('delete', old.rowid, old.content, old.namespace, old.key, old.tags);
        INSERT INTO entries_fts(rowid, content, namespace, key, tags)
        VALUES (new.rowid, new.content, new.namespace, new.key, new.tags);
      END;
    `);

    // Insert some data that should survive the migration
    db.prepare(
      "INSERT INTO entries (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at) VALUES (?, ?, ?, 'state', ?, '[]', 'default', ?, ?)",
    ).run("existing-id", "projects/old", "status", "pre-migration data", "2025-01-01T00:00:00.000Z", "2025-01-01T00:00:00.000Z");

    // Now run migrations — should not fail and should preserve data
    runMigrations(db);

    expect(getSchemaVersion(db)).toBe(migrations.length);

    const entry = db
      .prepare("SELECT content FROM entries WHERE id = 'existing-id'")
      .get() as { content: string };
    expect(entry.content).toBe("pre-migration data");
    db.close();
  });
});

describe("migration v2 — embedding columns", () => {
  it("adds embedding_status and embedding_model columns", () => {
    const db = openRawDb();
    runMigrations(db);

    expect(getSchemaVersion(db)).toBeGreaterThanOrEqual(2);

    // Verify columns exist
    const cols = db
      .prepare("PRAGMA table_info(entries)")
      .all() as Array<{ name: string }>;
    const colNames = cols.map((c) => c.name);
    expect(colNames).toContain("embedding_status");
    expect(colNames).toContain("embedding_model");
    db.close();
  });

  it("adds embedding_status index", () => {
    const db = openRawDb();
    runMigrations(db);

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name = 'idx_entries_embedding_status'")
      .all() as Array<{ name: string }>;
    expect(indexes).toHaveLength(1);
    db.close();
  });

  it("CHECK constraint rejects invalid embedding_status", () => {
    const db = openRawDb();
    runMigrations(db);

    expect(() => {
      db.prepare(
        `INSERT INTO entries (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at, embedding_status)
         VALUES ('test-id', 'ns', 'k', 'state', 'content', '[]', 'default', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z', 'invalid')`,
      ).run();
    }).toThrow();
    db.close();
  });

  it("defaults embedding_status to 'pending' for new rows", () => {
    const db = openRawDb();
    runMigrations(db);

    db.prepare(
      `INSERT INTO entries (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at)
       VALUES ('test-id', 'ns', 'k', 'state', 'content', '[]', 'default', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
    ).run();

    const row = db
      .prepare("SELECT embedding_status, embedding_model FROM entries WHERE id = 'test-id'")
      .get() as { embedding_status: string; embedding_model: string | null };
    expect(row.embedding_status).toBe("pending");
    expect(row.embedding_model).toBeNull();
    db.close();
  });
});

describe("initDatabase uses migrations", () => {
  it("creates a fully functional database via migration framework", () => {
    const db = initDatabase(TEST_DB_PATH);

    // schema_version exists and has latest version
    expect(getSchemaVersion(db)).toBe(migrations[migrations.length - 1].version);

    // Full CRUD works
    const result = writeState(db, "test/ns", "key1", "hello from migrations", ["test"]);
    expect(result.status).toBe("created");

    const entry = readState(db, "test/ns", "key1");
    expect(entry?.content).toBe("hello from migrations");

    // FTS works
    const results = queryEntries(db, { query: "migrations" });
    expect(results.length).toBe(1);

    db.close();
  });
});

describe("migration v7 — contract hardening", () => {
  it("adds audit_log.entry_id and canonicalizes legacy actions", () => {
    const db = openRawDb();
    runMigrations(db);

    const cols = db
      .prepare("PRAGMA table_info(audit_log)")
      .all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toContain("entry_id");

    writeState(db, "projects/v7", "status", "hello", []);
    db.prepare(
      `INSERT INTO audit_log (timestamp, agent_id, action, namespace, key, detail, entry_id)
       VALUES ('2026-04-01T00:00:00.000Z', 'default', 'log_append', 'projects/v7', NULL, NULL, NULL)`,
    ).run();

    const actions = db
      .prepare("SELECT action FROM audit_log ORDER BY id")
      .all() as Array<{ action: string }>;
    expect(actions.some((row) => row.action === "write")).toBe(true);
    expect(actions.some((row) => row.action === "log_append")).toBe(true);
    db.close();
  });

  it("backfills missing entry IDs during migration", () => {
    const db = openRawDb();
    db.exec(`
      CREATE TABLE entries (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        key TEXT,
        entry_type TEXT NOT NULL CHECK(entry_type IN ('state', 'log')),
        content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(tags) AND json_type(tags) = 'array'),
        agent_id TEXT DEFAULT 'default',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        embedding_status TEXT NOT NULL DEFAULT 'pending',
        embedding_model TEXT,
        CHECK(
          (entry_type = 'state' AND key IS NOT NULL) OR
          (entry_type = 'log' AND key IS NULL)
        )
      );
      CREATE UNIQUE INDEX idx_entries_ns_key ON entries(namespace, key) WHERE entry_type = 'state';
      CREATE INDEX idx_entries_ns_type_key ON entries(namespace, entry_type, key);
      CREATE INDEX idx_entries_ns_type_created ON entries(namespace, entry_type, created_at DESC);
      CREATE INDEX idx_entries_created ON entries(created_at);
      CREATE INDEX idx_entries_embedding_status ON entries(embedding_status, created_at ASC);
      CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        agent_id TEXT NOT NULL DEFAULT 'default',
        action TEXT NOT NULL,
        namespace TEXT NOT NULL,
        key TEXT,
        detail TEXT
      );
      CREATE INDEX idx_audit_timestamp ON audit_log(timestamp);
      CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    `);
    for (let version = 1; version <= 6; version++) {
      db.prepare("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)")
        .run(version, "2026-04-01T00:00:00.000Z");
    }

    db.prepare(
      `INSERT INTO entries (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at, embedding_status, embedding_model)
       VALUES (NULL, 'projects/legacy', 'status', 'state', 'legacy status', '[]', 'default', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z', 'pending', NULL)`,
    ).run();
    db.prepare(
      `INSERT INTO audit_log (timestamp, agent_id, action, namespace, key, detail)
       VALUES ('2026-04-01T00:00:00.000Z', 'default', 'write', 'projects/legacy', 'status', NULL)`,
    ).run();

    runMigrations(db);

    const entry = db
      .prepare("SELECT id FROM entries WHERE namespace = 'projects/legacy' AND key = 'status'")
      .get() as { id: string };
    const audit = db
      .prepare("SELECT action, entry_id FROM audit_log WHERE namespace = 'projects/legacy'")
      .get() as { action: string; entry_id: string | null };

    expect(entry.id).toBeTruthy();
    expect(audit.action).toBe("write");
    expect(audit.entry_id).toBe(entry.id);
    db.close();
  });
});

describe("migration v8 — valid_until", () => {
  it("adds valid_until column to entries", () => {
    const db = openRawDb();
    runMigrations(db);

    const cols = db
      .prepare("PRAGMA table_info(entries)")
      .all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toContain("valid_until");
    db.close();
  });

  it("adds partial index for expiring state entries", () => {
    const db = openRawDb();
    runMigrations(db);

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name = 'idx_entries_state_valid_until'")
      .all() as Array<{ name: string }>;
    expect(indexes).toHaveLength(1);
    db.close();
  });
});

describe("migration v9 — commitments", () => {
  it("creates the commitments table and indexes", () => {
    const db = openRawDb();
    runMigrations(db);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = 'commitments'")
      .all() as Array<{ name: string }>;
    expect(tables).toHaveLength(1);

    const cols = db
      .prepare("PRAGMA table_info(commitments)")
      .all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toEqual(expect.arrayContaining([
      "source_entry_id",
      "source_type",
      "source_fingerprint",
      "status",
      "resolved_at",
    ]));
    db.close();
  });
});

describe("migration v10 — owner_principal_id", () => {
  it("adds owner_principal_id to entries", () => {
    const db = openRawDb();
    runMigrations(db);

    const cols = db
      .prepare("PRAGMA table_info(entries)")
      .all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toContain("owner_principal_id");
    db.close();
  });

  it("backfills owner_principal_id from agent_id on upgrade", () => {
    const db = openRawDb();
    db.exec(`
      CREATE TABLE entries (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        key TEXT,
        entry_type TEXT NOT NULL CHECK(entry_type IN ('state', 'log')),
        content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(tags) AND json_type(tags) = 'array'),
        agent_id TEXT DEFAULT 'default',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        embedding_status TEXT NOT NULL DEFAULT 'pending',
        embedding_model TEXT,
        valid_until TEXT,
        CHECK(
          (entry_type = 'state' AND key IS NOT NULL) OR
          (entry_type = 'log' AND key IS NULL)
        )
      );
      CREATE UNIQUE INDEX idx_entries_ns_key ON entries(namespace, key) WHERE entry_type = 'state';
      CREATE INDEX idx_entries_ns_type_key ON entries(namespace, entry_type, key);
      CREATE INDEX idx_entries_ns_type_created ON entries(namespace, entry_type, created_at DESC);
      CREATE INDEX idx_entries_created ON entries(created_at);
      CREATE INDEX idx_entries_embedding_status ON entries(embedding_status, created_at ASC);
      CREATE INDEX idx_entries_state_valid_until ON entries(valid_until) WHERE entry_type = 'state' AND valid_until IS NOT NULL;
      CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        agent_id TEXT NOT NULL DEFAULT 'default',
        action TEXT NOT NULL,
        namespace TEXT NOT NULL,
        key TEXT,
        detail TEXT,
        entry_id TEXT
      );
      CREATE INDEX idx_audit_timestamp ON audit_log(timestamp);
      CREATE INDEX idx_audit_entry_id ON audit_log(entry_id) WHERE entry_id IS NOT NULL;
      CREATE TABLE commitments (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        source_entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
        source_type TEXT NOT NULL,
        source_fingerprint TEXT NOT NULL,
        text TEXT NOT NULL,
        due_at TEXT,
        status TEXT NOT NULL CHECK(status IN ('open', 'done', 'cancelled')),
        confidence REAL NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        resolved_at TEXT,
        UNIQUE(source_entry_id, source_fingerprint)
      );
      CREATE INDEX idx_commitments_namespace_status_due ON commitments(namespace, status, due_at);
      CREATE INDEX idx_commitments_source_entry ON commitments(source_entry_id);
      CREATE INDEX idx_commitments_updated_at ON commitments(updated_at DESC);
      CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    `);
    for (let version = 1; version <= 9; version++) {
      db.prepare("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)")
        .run(version, "2026-04-01T00:00:00.000Z");
    }

    db.prepare(
      `INSERT INTO entries (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at, embedding_status, embedding_model, valid_until)
       VALUES ('owned-entry', 'shared/family/board', 'note', 'state', 'hello', '[]', 'alice', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z', 'pending', NULL, NULL)`,
    ).run();

    runMigrations(db);

    const row = db
      .prepare("SELECT owner_principal_id FROM entries WHERE id = 'owned-entry'")
      .get() as { owner_principal_id: string | null };
    expect(row.owner_principal_id).toBe("alice");
    db.close();
  });
});

describe("migration v11 — librarian classification", () => {
  it("adds classification metadata tables and columns", () => {
    const db = openRawDb();
    runMigrations(db);

    const entryCols = db
      .prepare("PRAGMA table_info(entries)")
      .all() as Array<{ name: string }>;
    expect(entryCols.map((col) => col.name)).toContain("classification");

    const principalCols = db
      .prepare("PRAGMA table_info(principals)")
      .all() as Array<{ name: string }>;
    expect(principalCols.map((col) => col.name)).toEqual(expect.arrayContaining([
      "max_classification",
      "transport_type",
    ]));

    const commitmentCols = db
      .prepare("PRAGMA table_info(commitments)")
      .all() as Array<{ name: string }>;
    expect(commitmentCols.map((col) => col.name)).toContain("source_classification");

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = tables.map((row) => row.name);
    expect(names).toContain("namespace_classification");
    expect(names).toContain("redaction_log");

    db.close();
  });

  it("backfills entry classification and synced tag from namespace defaults", () => {
    const db = openRawDb();
    runMigrations(db);

    writeState(db, "clients/acme", "status", "active", ["active"]);
    const entry = readState(db, "clients/acme", "status");
    expect(entry?.classification).toBe("client-confidential");
    expect(JSON.parse(entry!.tags)).toContain("classification:client-confidential");

    db.close();
  });
});

describe("migration v5 — principals table", () => {
  it("creates the principals table", () => {
    const db = openRawDb();
    runMigrations(db);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='principals'")
      .all() as Array<{ name: string }>;
    expect(tables).toHaveLength(1);
    db.close();
  });

  it("creates the expected indexes on principals", () => {
    const db = openRawDb();
    runMigrations(db);

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_principals_%' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = indexes.map((i) => i.name);
    expect(names).toContain("idx_principals_oauth_client");
    expect(names).toContain("idx_principals_token_hash");
    db.close();
  });

  it("enforces principal_type CHECK constraint", () => {
    const db = openRawDb();
    runMigrations(db);

    expect(() => {
      db.prepare(
        `INSERT INTO principals (id, principal_id, principal_type, namespace_rules, created_at)
         VALUES ('p1', 'alice', 'invalid', '[]', '2025-01-01T00:00:00.000Z')`,
      ).run();
    }).toThrow();
    db.close();
  });

  it("enforces UNIQUE constraint on principal_id", () => {
    const db = openRawDb();
    runMigrations(db);

    db.prepare(
      `INSERT INTO principals (id, principal_id, principal_type, namespace_rules, created_at)
       VALUES ('p1', 'alice', 'owner', '[]', '2025-01-01T00:00:00.000Z')`,
    ).run();

    expect(() => {
      db.prepare(
        `INSERT INTO principals (id, principal_id, principal_type, namespace_rules, created_at)
         VALUES ('p2', 'alice', 'family', '[]', '2025-01-01T00:00:00.000Z')`,
      ).run();
    }).toThrow();
    db.close();
  });

  it("enforces UNIQUE constraint on oauth_client_id", () => {
    const db = openRawDb();
    runMigrations(db);

    db.prepare(
      `INSERT INTO principals (id, principal_id, principal_type, oauth_client_id, namespace_rules, created_at)
       VALUES ('p1', 'alice', 'owner', 'client-abc', '[]', '2025-01-01T00:00:00.000Z')`,
    ).run();

    expect(() => {
      db.prepare(
        `INSERT INTO principals (id, principal_id, principal_type, oauth_client_id, namespace_rules, created_at)
         VALUES ('p2', 'bob', 'external', 'client-abc', '[]', '2025-01-01T00:00:00.000Z')`,
      ).run();
    }).toThrow();
    db.close();
  });

  it("accepts all valid principal_type values", () => {
    const db = openRawDb();
    runMigrations(db);

    // Migration v6 auto-inserts an owner row, so skip 'owner' in our inserts
    const types = ["family", "agent", "external"];
    for (let i = 0; i < types.length; i++) {
      db.prepare(
        `INSERT INTO principals (id, principal_id, principal_type, namespace_rules, created_at)
         VALUES (?, ?, ?, '[]', '2025-01-01T00:00:00.000Z')`,
      ).run(`p${i}`, `principal-${i}`, types[i]);
    }

    const rows = db.prepare("SELECT principal_type FROM principals ORDER BY id").all() as Array<{ principal_type: string }>;
    // Auto-inserted owner + family + agent + external
    expect(rows.map((r) => r.principal_type)).toEqual(["owner", "family", "agent", "external"]);
    db.close();
  });

  it("defaults namespace_rules to empty JSON array", () => {
    const db = openRawDb();
    runMigrations(db);

    db.prepare(
      `INSERT INTO principals (id, principal_id, principal_type, created_at)
       VALUES ('p1', 'alice', 'owner', '2025-01-01T00:00:00.000Z')`,
    ).run();

    const row = db
      .prepare("SELECT namespace_rules FROM principals WHERE id = 'p1'")
      .get() as { namespace_rules: string };
    expect(row.namespace_rules).toBe("[]");
    db.close();
  });
});

describe("splitCamelCaseTokens (#42)", () => {
  it("splits camelCase on lowercase→uppercase boundary", () => {
    expect(splitCamelCaseTokens("webFetch")).toBe("web Fetch");
    expect(splitCamelCaseTokens("userIdField")).toBe("user Id Field");
  });

  it("splits PascalCase identifiers", () => {
    expect(splitCamelCaseTokens("WebFetch")).toBe("Web Fetch");
    expect(splitCamelCaseTokens("HelloWorld")).toBe("Hello World");
  });

  it("splits acronym→Pascal boundary", () => {
    expect(splitCamelCaseTokens("XMLParser")).toBe("XML Parser");
    expect(splitCamelCaseTokens("IOError")).toBe("IO Error");
    expect(splitCamelCaseTokens("parseXMLResponse")).toBe("parse XML Response");
  });

  it("preserves single-capital prefix on Pascal identifiers", () => {
    // Acronym rule needs 2+ uppers in lookbehind, so a single leading capital
    // followed by a Pascal-cased word is treated as one PascalCase token.
    expect(splitCamelCaseTokens("OAuthToken")).toBe("OAuth Token");
    expect(splitCamelCaseTokens("IPv6Address")).toBe("IPv6 Address");
    expect(splitCamelCaseTokens("UFooBar")).toBe("UFoo Bar");
  });

  it("splits digit→uppercase boundary", () => {
    expect(splitCamelCaseTokens("foo2Bar")).toBe("foo2 Bar");
  });

  it("leaves snake_case and kebab-case unchanged", () => {
    expect(splitCamelCaseTokens("snake_case")).toBe("snake_case");
    expect(splitCamelCaseTokens("kebab-case")).toBe("kebab-case");
  });

  it("leaves all-lower and all-upper runs unchanged", () => {
    expect(splitCamelCaseTokens("hello")).toBe("hello");
    expect(splitCamelCaseTokens("XML")).toBe("XML");
  });

  it("handles non-strings and empty values", () => {
    expect(splitCamelCaseTokens(null)).toBe("");
    expect(splitCamelCaseTokens(undefined)).toBe("");
    expect(splitCamelCaseTokens(42)).toBe("");
    expect(splitCamelCaseTokens("")).toBe("");
  });

  it("does not catastrophically backtrack on long single-case runs", () => {
    const longUpper = "A".repeat(50000);
    const start = Date.now();
    const result = splitCamelCaseTokens(longUpper);
    const elapsed = Date.now() - start;
    expect(result).toBe(longUpper);
    expect(elapsed).toBeLessThan(500);
  });
});

describe("migration v17 — augmented FTS index", () => {
  it("rebuilds FTS index so existing rows match split-token queries", () => {
    // Simulate a pre-v17 DB: stop migrations at v16, insert a row, then upgrade.
    const db = openRawDb();
    const v16only = migrations.filter((m) => m.version <= 16);
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);
    // Manually run migrations up to v16 (mirror runMigrations logic)
    for (const m of v16only) {
      m.up(db);
      db.prepare(
        "INSERT INTO schema_version (version, applied_at) VALUES (?, ?)",
      ).run(m.version, new Date().toISOString());
    }

    db.prepare(
      `INSERT INTO entries (id, namespace, key, entry_type, content, tags, created_at, updated_at)
       VALUES ('e1', 'projects/test', 'note', 'state', 'Used the WebFetch tool', '[]', ?, ?)`,
    ).run(new Date().toISOString(), new Date().toISOString());

    // Pre-v17: 'web fetch' should not match the camelCased content
    const preHits = db
      .prepare("SELECT rowid FROM entries_fts WHERE entries_fts MATCH ?")
      .all("web fetch") as Array<{ rowid: number }>;
    expect(preHits).toHaveLength(0);

    // Now run the full migration set (v17 included). runMigrations registers the UDF.
    runMigrations(db);

    const postHits = db
      .prepare("SELECT rowid FROM entries_fts WHERE entries_fts MATCH ?")
      .all("web fetch") as Array<{ rowid: number }>;
    expect(postHits.length).toBeGreaterThanOrEqual(1);

    db.close();
  });
});

describe("migration v19 — retrieval_events.duration_ms", () => {
  it("adds a nullable duration_ms column to retrieval_events", () => {
    const db = openRawDb();
    runMigrations(db);

    const cols = db
      .prepare("PRAGMA table_info(retrieval_events)")
      .all() as Array<{ name: string; type: string; notnull: number }>;
    const durationCol = cols.find((c) => c.name === "duration_ms");
    expect(durationCol).toBeDefined();
    expect(durationCol!.type).toBe("INTEGER");
    // Additive + nullable: must not be NOT NULL (safe on the live row-populated table).
    expect(durationCol!.notnull).toBe(0);
    db.close();
  });

  it("upgrades a pre-v19 DB carrying retrieval_events rows without data loss", () => {
    const db = openRawDb();
    // v17's FTS rebuild calls the munin_split_tokens UDF; register it before
    // hand-running the migration chain (runMigrations does this internally).
    registerMuninUDFs(db);
    const preV19 = migrations.filter((m) => m.version <= 18);
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);
    for (const m of preV19) {
      m.up(db);
      db.prepare(
        "INSERT INTO schema_version (version, applied_at) VALUES (?, ?)",
      ).run(m.version, new Date().toISOString());
    }
    db.prepare(
      `INSERT INTO retrieval_events (id, session_id, timestamp, tool_name, result_ids, result_namespaces, result_ranks)
       VALUES ('ev1', 's1', ?, 'memory_query', '[]', '[]', '[]')`,
    ).run(new Date().toISOString());

    runMigrations(db);

    const row = db
      .prepare("SELECT id, duration_ms FROM retrieval_events WHERE id = 'ev1'")
      .get() as { id: string; duration_ms: number | null };
    expect(row.id).toBe("ev1");
    expect(row.duration_ms).toBeNull();
    db.close();
  });

  it("(6a) idempotent: running runMigrations twice does not throw and column is still present", () => {
    const db = openRawDb();
    runMigrations(db); // first run
    runMigrations(db); // second run — must not throw on ALTER TABLE if column already exists

    const cols = db
      .prepare("PRAGMA table_info(retrieval_events)")
      .all() as Array<{ name: string }>;
    expect(cols.some((c) => c.name === "duration_ms")).toBe(true);
    db.close();
  });

  it("(6b) synthetic baseline: v19 skips ALTER TABLE when retrieval_events is absent", () => {
    // Simulate a DB where migrations are marked applied (incl. v4 which created
    // retrieval_events in normal flow) but the table was never materialised —
    // the guard should return early and not throw.
    const db = openRawDb();
    db.exec(`
      CREATE TABLE schema_version (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);
    // Exercise v19 itself. Continuing through later migrations would create an
    // invalid synthetic baseline for migrations that require the real entries
    // schema (including the code-health deletion trigger).
    const migration19 = migrations.find(({ version }) => version === 19);
    expect(migration19).toBeDefined();
    expect(() => migration19!.up(db)).not.toThrow();
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'retrieval_events'").get())
      .toBeUndefined();
    db.close();
  });
});

describe("migration v7 — entries_vec cleanup branch", () => {
  it("deletes NULL entry_id rows from entries_vec when table exists before v7", () => {
    // Build a pre-v7 schema manually (mirrors the v1-v6 baseline used in other v7 tests)
    const db = openRawDb();
    db.exec(`
      CREATE TABLE entries (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        key TEXT,
        entry_type TEXT NOT NULL CHECK(entry_type IN ('state', 'log')),
        content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        agent_id TEXT DEFAULT 'default',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        embedding_status TEXT NOT NULL DEFAULT 'pending',
        embedding_model TEXT,
        CHECK(
          (entry_type = 'state' AND key IS NOT NULL) OR
          (entry_type = 'log' AND key IS NULL)
        )
      );
      CREATE UNIQUE INDEX idx_entries_ns_key ON entries(namespace, key) WHERE entry_type = 'state';
      CREATE INDEX idx_entries_ns_type_key ON entries(namespace, entry_type, key);
      CREATE INDEX idx_entries_ns_type_created ON entries(namespace, entry_type, created_at DESC);
      CREATE INDEX idx_entries_created ON entries(created_at);
      CREATE INDEX idx_entries_embedding_status ON entries(embedding_status, created_at ASC);
      CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        agent_id TEXT NOT NULL DEFAULT 'default',
        action TEXT NOT NULL,
        namespace TEXT NOT NULL,
        key TEXT,
        detail TEXT
      );
      CREATE INDEX idx_audit_timestamp ON audit_log(timestamp);
      CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    `);
    for (let version = 1; version <= 6; version++) {
      db.prepare("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)")
        .run(version, "2026-04-01T00:00:00.000Z");
    }

    // Load sqlite-vec and create the entries_vec virtual table (simulates a DB where
    // initDatabase already ran before v7 existed — the vec table pre-dates the migration).
    sqliteVec.load(db);
    db.exec("CREATE VIRTUAL TABLE entries_vec USING vec0(entry_id TEXT, embedding float[384])");

    // Verify the vec table is visible to the migration check
    const vecTableExists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entries_vec'")
      .get();
    expect(vecTableExists).toBeTruthy();

    // Run remaining migrations — v7's hasVecTable branch executes line 325
    runMigrations(db);

    // Migration should complete successfully
    const version = getSchemaVersion(db);
    expect(version).toBeGreaterThanOrEqual(7);

    db.close();
  });
});

describe("migration v11 — backfill edge cases", () => {
  /** Run migrations v1 through maxVersion on db, marking each applied. */
  function runMigrationsUpTo(db: Database.Database, maxVersion: number): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);
    const sorted = [...migrations].sort((a, b) => a.version - b.version);
    for (const m of sorted) {
      if (m.version > maxVersion) break;
      m.up(db);
      db.prepare("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)")
        .run(m.version, new Date().toISOString());
    }
  }

  it("falls back to empty tags when entry has invalid JSON tags (line 505)", () => {
    const db = openRawDb();
    runMigrationsUpTo(db, 10);

    // Bypass the json_valid CHECK constraint to insert an entry with malformed tags.
    // Keep ignore_check_constraints ON through the migration — SQLite's ALTER TABLE ADD COLUMN
    // re-validates all existing-row constraints, so the bad-JSON row would fail otherwise.
    db.pragma("ignore_check_constraints = ON");
    db.prepare(
      `INSERT INTO entries (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at, owner_principal_id)
       VALUES ('bad-json-entry', 'projects/test', 'broken', 'state', 'content', 'NOT_VALID_JSON', 'default', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL)`,
    ).run();

    // Running v11 should not throw — the catch at line 504-506 handles invalid JSON
    expect(() => runMigrations(db)).not.toThrow();
    db.pragma("ignore_check_constraints = OFF");

    // The entry should have been assigned a classification (the bad tags are replaced with valid JSON)
    const entry = db
      .prepare("SELECT classification, tags FROM entries WHERE id = 'bad-json-entry'")
      .get() as { classification: string; tags: string };
    expect(entry.classification).toBeTruthy();
    // After migration the tags column must be valid JSON again
    expect(() => JSON.parse(entry.tags)).not.toThrow();

    db.close();
  });

  it("applies explicit classification from tag when entry has classification: tag (line 512)", () => {
    const db = openRawDb();
    runMigrationsUpTo(db, 10);

    // Insert an entry in a namespace with a default floor of 'internal',
    // but with an explicit tag 'classification:client-restricted' — the explicit tag wins
    db.prepare(
      `INSERT INTO entries (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at, owner_principal_id)
       VALUES ('explicit-class-entry', 'projects/myproject', 'status', 'state', 'content',
               '["active","classification:client-restricted"]', 'default',
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL)`,
    ).run();

    expect(() => runMigrations(db)).not.toThrow();

    const entry = db
      .prepare("SELECT classification FROM entries WHERE id = 'explicit-class-entry'")
      .get() as { classification: string };
    // Explicit tag 'classification:client-restricted' should override the namespace floor
    expect(entry.classification).toBe("client-restricted");

    db.close();
  });

  it("falls back to client-restricted when entry has conflicting classification tags (lines 514-515)", () => {
    const db = openRawDb();
    runMigrationsUpTo(db, 10);

    // Two distinct classification tags — parseExplicitClassification throws, line 515 runs
    db.prepare(
      `INSERT INTO entries (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at, owner_principal_id)
       VALUES ('conflict-class-entry', 'projects/myproject', 'conflict', 'state', 'content',
               '["classification:internal","classification:public"]', 'default',
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL)`,
    ).run();

    expect(() => runMigrations(db)).not.toThrow();

    const entry = db
      .prepare("SELECT classification FROM entries WHERE id = 'conflict-class-entry'")
      .get() as { classification: string };
    // Conflict → FALLBACK_RESTRICTED_CLASSIFICATION = "client-restricted"
    expect(entry.classification).toBe("client-restricted");

    db.close();
  });
});

describe("migration v20 — correction lineage", () => {
  it("adds temporal metadata, immutable supersession links, and a current-state uniqueness guard", () => {
    const db = openRawDb();
    registerMuninUDFs(db);
    const before = "2026-07-20T10:00:00.000Z";
    const after = "2026-07-21T10:00:00.000Z";

    for (const migration of migrations.filter((candidate) => candidate.version < 20)) {
      if (migration.version === 1) {
        db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`);
      }
      migration.up(db);
      db.prepare("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)")
        .run(migration.version, after);
    }

    db.prepare(
      `INSERT INTO entries
         (id, namespace, key, entry_type, content, tags, agent_id, owner_principal_id,
          created_at, updated_at, valid_until, classification, embedding_status)
       VALUES ('state-old', 'projects/history', 'status', 'state', 'current wording', '[]',
               'owner', 'owner', ?, ?, NULL, 'internal', 'pending')`,
    ).run(before, after);
    db.prepare(
      `INSERT INTO entries
         (id, namespace, key, entry_type, content, tags, agent_id, owner_principal_id,
          created_at, updated_at, valid_until, classification, embedding_status)
       VALUES ('log-old', 'projects/history', NULL, 'log', 'historical event', '[]',
               'owner', 'owner', ?, ?, NULL, 'internal', 'pending')`,
    ).run(before, after);

    runMigrations(db);

    const columns = db.prepare("PRAGMA table_info(entries)").all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toEqual(
      expect.arrayContaining(["valid_from", "is_current"]),
    );
    expect(
      db.prepare("SELECT valid_from, is_current FROM entries WHERE id = 'state-old'").get(),
    ).toEqual({ valid_from: after, is_current: 1 });
    expect(
      db.prepare("SELECT valid_from, is_current FROM entries WHERE id = 'log-old'").get(),
    ).toEqual({ valid_from: before, is_current: 1 });

    const relationTable = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'entry_supersessions'",
    ).get();
    expect(relationTable).toBeTruthy();

    expect(() => {
      db.prepare(
        `INSERT INTO entries
           (id, namespace, key, entry_type, content, tags, agent_id, owner_principal_id,
            created_at, updated_at, valid_until, classification, embedding_status, valid_from, is_current)
         VALUES ('state-duplicate', 'projects/history', 'status', 'state', 'duplicate', '[]',
                 'owner', 'owner', ?, ?, NULL, 'internal', 'pending', ?, 1)`,
      ).run(after, after, after);
    }).toThrow(/UNIQUE constraint failed/);

    db.close();
  });
});

describe("migration v32 — entries_au fires only for indexed columns (#412)", () => {
  const NOW = "2026-10-20T00:00:00.000Z";

  function insertEntry(
    db: Database.Database,
    id: string,
    namespace: string,
    key: string,
    content: string,
    tags = "[]",
  ): number {
    db.prepare(
      `INSERT INTO entries (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at)
       VALUES (?, ?, ?, 'state', ?, ?, 'agent:a', ?, ?)`,
    ).run(id, namespace, key, content, tags, NOW, NOW);
    return (db.prepare("SELECT rowid FROM entries WHERE id = ?").get(id) as { rowid: number }).rowid;
  }

  function matchIds(db: Database.Database, query: string): string[] {
    return (
      db.prepare(
        `SELECT e.id FROM entries_fts f JOIN entries e ON e.rowid = f.rowid
          WHERE entries_fts MATCH ? ORDER BY e.id`,
      ).all(query) as Array<{ id: string }>
    ).map((row) => row.id);
  }

  function triggerSql(db: Database.Database): string {
    return (
      db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'entries_au'").get() as { sql: string }
    ).sql;
  }

  /** Replace the tokenizer UDF with a counting wrapper to observe FTS rewrites. */
  function countTokenizerCalls(db: Database.Database): { calls: () => number; reset: () => void } {
    let calls = 0;
    db.function("munin_split_tokens", { deterministic: true, varargs: false }, (text: unknown) => {
      calls += 1;
      return splitCamelCaseTokens(text);
    });
    return { calls: () => calls, reset: () => { calls = 0; } };
  }

  it("declares the indexed column list in sqlite_master on fresh and upgraded databases", () => {
    const fresh = openRawDb();
    runMigrations(fresh);
    expect(getSchemaVersion(fresh)).toBe(35);
    expect(triggerSql(fresh)).toMatch(/AFTER UPDATE OF content, namespace, key, tags, rowid ON entries\b/);
    fresh.close();
    cleanupTestDb();

    const upgraded = openRawDb();
    applyMigrationsThrough(upgraded, 31);
    expect(triggerSql(upgraded)).not.toMatch(/UPDATE OF/);
    runMigrations(upgraded);
    expect(triggerSql(upgraded)).toMatch(/AFTER UPDATE OF content, namespace, key, tags, rowid ON entries\b/);
    upgraded.close();
  });

  it("keeps the trigger body and code-health WHEN logic identical to v28", () => {
    const db = openRawDb();
    applyMigrationsThrough(db, 31);
    const before = triggerSql(db);
    runMigrations(db);
    const after = triggerSql(db);
    expect(before).toContain("code-health:evidence-v1");
    expect(after.replace(" OF content, namespace, key, tags, rowid", "")).toBe(before);
    db.close();
  });

  it("does not rewrite the FTS row for updates that touch no indexed column", () => {
    const db = openRawDb();
    runMigrations(db);
    insertEntry(db, "e1", "projects/fts412", "note", "BigPayload body text", '["alpha"]');
    const counter = countTokenizerCalls(db);

    counter.reset();
    db.prepare("UPDATE entries SET embedding_status = 'generated' WHERE id = 'e1'").run();
    db.prepare("UPDATE entries SET embedding_model = 'm', embedding_identity = 'i', updated_at = ? WHERE id = 'e1'").run("2026-10-21T00:00:00.000Z");
    db.prepare("UPDATE entries SET classification = 'client-restricted' WHERE id = 'e1'").run();
    expect(counter.calls()).toBe(0);
    expect(matchIds(db, "bigpayload")).toEqual(["e1"]);

    // Control: an indexed column update rewrites the row (delete + insert).
    counter.reset();
    db.prepare("UPDATE entries SET content = 'BigPayload body text two' WHERE id = 'e1'").run();
    expect(counter.calls()).toBe(2);
    db.close();
  });

  it("does not rewrite a deliberately desynced FTS row on a status-only update", () => {
    const db = openRawDb();
    runMigrations(db);
    const rowid = insertEntry(db, "e1", "projects/fts412", "note", "originalterm");
    // Drop the real FTS row so only a trigger-driven rewrite could restore it.
    db.prepare(
      "INSERT INTO entries_fts(entries_fts, rowid, content, namespace, key, tags) VALUES ('delete', ?, ?, ?, ?, ?)",
    ).run(rowid, "originalterm ", "projects/fts412", "note", "[]");
    expect(matchIds(db, "originalterm")).toEqual([]);

    db.prepare("UPDATE entries SET embedding_status = 'generated' WHERE id = 'e1'").run();
    expect(matchIds(db, "originalterm")).toEqual([]);
    db.close();
  });

  it("still syncs FTS when content, namespace, key or tags change", () => {
    const db = openRawDb();
    runMigrations(db);
    insertEntry(db, "e1", "projects/oldspace", "oldkey", "oldcontent", '["oldtag"]');

    db.prepare("UPDATE entries SET content = 'newcontent' WHERE id = 'e1'").run();
    expect(matchIds(db, "oldcontent")).toEqual([]);
    expect(matchIds(db, "newcontent")).toEqual(["e1"]);

    db.prepare("UPDATE entries SET namespace = 'projects/newspace' WHERE id = 'e1'").run();
    expect(matchIds(db, "namespace:oldspace")).toEqual([]);
    expect(matchIds(db, "namespace:newspace")).toEqual(["e1"]);

    db.prepare("UPDATE entries SET key = 'newkey' WHERE id = 'e1'").run();
    expect(matchIds(db, "key:oldkey")).toEqual([]);
    expect(matchIds(db, "key:newkey")).toEqual(["e1"]);

    db.prepare("UPDATE entries SET tags = '[\"newtag\"]' WHERE id = 'e1'").run();
    expect(matchIds(db, "tags:oldtag")).toEqual([]);
    expect(matchIds(db, "tags:newtag")).toEqual(["e1"]);

    // Managed code-health evidence must still leave and re-enter the index via tags.
    db.prepare("UPDATE entries SET tags = '[\"code-health:evidence-v1\"]' WHERE id = 'e1'").run();
    expect(matchIds(db, "newcontent")).toEqual([]);
    db.prepare("UPDATE entries SET tags = '[]' WHERE id = 'e1'").run();
    expect(matchIds(db, "newcontent")).toEqual(["e1"]);

    expect(() => db.exec("INSERT INTO entries_fts(entries_fts) VALUES('integrity-check')")).not.toThrow();
    db.close();
  });

  it("keeps FTS bound to the row when entries.rowid itself changes", () => {
    const db = openRawDb();
    runMigrations(db);
    const oldRowid = insertEntry(db, "e1", "projects/fts412", "note", "rowidterm");
    const newRowid = oldRowid + 1000;
    expect(matchIds(db, "rowidterm")).toEqual(["e1"]);

    db.prepare("UPDATE entries SET rowid = ? WHERE id = 'e1'").run(newRowid);

    expect(matchIds(db, "rowidterm")).toEqual(["e1"]);
    expect(
      db.prepare("SELECT rowid FROM entries_fts WHERE entries_fts MATCH 'rowidterm'").all(),
    ).toEqual([{ rowid: newRowid }]);
    expect(() => db.exec("INSERT INTO entries_fts(entries_fts) VALUES('integrity-check')")).not.toThrow();
    db.close();
  });

  it("leaves existing FTS rows consistent and is idempotent", () => {
    const db = openRawDb();
    applyMigrationsThrough(db, 31);
    insertEntry(db, "e1", "projects/fts412", "note", "UpgradeWebFetch marker");
    insertEntry(db, "e2", "projects/fts412", "other", "hidden", '["code-health:evidence-v1"]');
    const ftsBefore = db.prepare("SELECT rowid FROM entries_fts WHERE entries_fts MATCH 'marker'").all();

    runMigrations(db);
    runMigrations(db);
    const v32 = migrations.find(({ version }) => version === 32)!;
    db.transaction(() => v32.up(db))();

    expect(getSchemaVersion(db)).toBe(35);
    expect(db.prepare("SELECT rowid FROM entries_fts WHERE entries_fts MATCH 'marker'").all()).toEqual(ftsBefore);
    expect(matchIds(db, "web fetch")).toEqual(["e1"]);
    expect(matchIds(db, "hidden")).toEqual([]);
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name = 'entries_au'").get(),
    ).toEqual({ n: 1 });
    expect(() => db.exec("INSERT INTO entries_fts(entries_fts) VALUES('integrity-check')")).not.toThrow();
    db.close();
  });
});

describe("migration v33 — embedding claim ownership (MUNIN-170)", () => {
  it("adds nullable claim columns, keeps legacy 'processing' rows resettable, and is idempotent", () => {
    const db = openRawDb();
    applyMigrationsThrough(db, 32);
    db.prepare(
      `INSERT INTO entries (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at, embedding_status)
       VALUES ('e1', 'projects/m33', 'k', 'state', 'c', '[]', 'agent:a', ?, ?, 'processing')`,
    ).run("2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z");

    runMigrations(db);
    runMigrations(db);
    const v33 = migrations.find(({ version }) => version === 33)!;
    db.transaction(() => v33.up(db))();

    expect(getSchemaVersion(db)).toBe(35);
    const cols = (db.prepare("PRAGMA table_info(entries)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["embedding_claimed_at", "embedding_claim_token"]));
    expect(
      db.prepare("SELECT embedding_status, embedding_claimed_at, embedding_claim_token FROM entries WHERE id = 'e1'").get(),
    ).toEqual({ embedding_status: "processing", embedding_claimed_at: null, embedding_claim_token: null });
    db.close();
  });
});

describe("migration v35 — write provenance (MUNIN-471)", () => {
  it("adds nullable columns, keeps older rows unrecorded, and is idempotent", () => {
    const db = openRawDb();
    applyMigrationsThrough(db, 34);
    db.prepare("INSERT INTO audit_log (timestamp, agent_id, action, namespace, key) VALUES ('2026-12-01T00:00:00.000Z', 'owner', 'write', 'projects/m35', 'k')").run();

    runMigrations(db);
    const v35 = migrations.find(({ version }) => version === 35)!;
    db.transaction(() => v35.up(db))();

    expect(getSchemaVersion(db)).toBe(35);
    expect(db.prepare("SELECT used_cas, client_id, session_id FROM audit_log").all()).toEqual([{ used_cas: null, client_id: null, session_id: null }]);
    db.close();
  });
});
