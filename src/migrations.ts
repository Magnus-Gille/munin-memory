import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { nowUTC } from "./db.js";
import {
  DEFAULT_NAMESPACE_CLASSIFICATION_FLOORS,
  FALLBACK_RESTRICTED_CLASSIFICATION,
  parseExplicitClassification,
  resolveNamespaceClassificationFloorFromRows,
  syncClassificationTag,
} from "./librarian.js";

export interface Migration {
  version: number;
  description: string;
  up: (db: Database.Database) => void;
}

export const migrations: Migration[] = [
  {
    version: 1,
    description: "Initial schema — entries, audit_log, FTS5",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS entries (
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

        CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_ns_key
          ON entries(namespace, key) WHERE entry_type = 'state';

        CREATE INDEX IF NOT EXISTS idx_entries_ns_type_key
          ON entries(namespace, entry_type, key);

        CREATE INDEX IF NOT EXISTS idx_entries_ns_type_created
          ON entries(namespace, entry_type, created_at DESC);

        CREATE INDEX IF NOT EXISTS idx_entries_created
          ON entries(created_at);

        CREATE TABLE IF NOT EXISTS audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          timestamp TEXT NOT NULL,
          agent_id TEXT NOT NULL DEFAULT 'default',
          action TEXT NOT NULL,
          namespace TEXT NOT NULL,
          key TEXT,
          detail TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp);
      `);

      // FTS5 virtual table — CREATE VIRTUAL TABLE doesn't support IF NOT EXISTS,
      // so check existence first
      const hasFts = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='entries_fts'",
        )
        .get();

      if (!hasFts) {
        db.exec(`
          CREATE VIRTUAL TABLE entries_fts USING fts5(
            content,
            namespace,
            key,
            tags,
            content='entries',
            content_rowid='rowid'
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
      }
    },
  },
  {
    version: 2,
    description: "Add embedding columns for semantic search",
    up: (db) => {
      db.exec(`
        ALTER TABLE entries ADD COLUMN embedding_status TEXT NOT NULL DEFAULT 'pending'
          CHECK(embedding_status IN ('pending', 'processing', 'generated', 'failed'));
        ALTER TABLE entries ADD COLUMN embedding_model TEXT;
        CREATE INDEX idx_entries_embedding_status ON entries(embedding_status, created_at ASC);
      `);
    },
  },
  {
    version: 3,
    description: "Add OAuth tables for client registration, auth codes, and tokens",
    up: (db) => {
      db.exec(`
        CREATE TABLE oauth_clients (
          client_id TEXT PRIMARY KEY,
          client_secret TEXT,
          client_id_issued_at INTEGER,
          client_secret_expires_at INTEGER,
          redirect_uris TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(redirect_uris)),
          client_name TEXT,
          client_uri TEXT,
          logo_uri TEXT,
          scope TEXT,
          token_endpoint_auth_method TEXT,
          grant_types TEXT DEFAULT '[]' CHECK(json_valid(grant_types)),
          response_types TEXT DEFAULT '[]' CHECK(json_valid(response_types)),
          metadata TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(metadata)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE oauth_auth_codes (
          code TEXT PRIMARY KEY,
          client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
          code_challenge TEXT NOT NULL,
          redirect_uri TEXT NOT NULL,
          scopes TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(scopes)),
          resource TEXT,
          state TEXT,
          expires_at INTEGER NOT NULL,
          used INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );

        CREATE INDEX idx_oauth_auth_codes_expires ON oauth_auth_codes(expires_at);

        CREATE TABLE oauth_tokens (
          token TEXT PRIMARY KEY,
          token_type TEXT NOT NULL CHECK(token_type IN ('access', 'refresh')),
          client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
          scopes TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(scopes)),
          resource TEXT,
          expires_at INTEGER NOT NULL,
          revoked INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          refresh_token_ref TEXT
        );

        CREATE INDEX idx_oauth_tokens_client ON oauth_tokens(client_id);
        CREATE INDEX idx_oauth_tokens_expires ON oauth_tokens(expires_at);
        CREATE INDEX idx_oauth_tokens_refresh_ref ON oauth_tokens(refresh_token_ref);
      `);
    },
  },
  {
    version: 4,
    description: "Add retrieval analytics tables (events, outcomes, sessions)",
    up: (db) => {
      db.exec(`
        CREATE TABLE retrieval_events (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          tool_name TEXT NOT NULL CHECK(tool_name IN ('memory_query', 'memory_orient', 'memory_attention')),
          query_text TEXT,
          requested_mode TEXT,
          actual_mode TEXT,
          result_ids TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(result_ids)),
          result_namespaces TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(result_namespaces)),
          result_ranks TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(result_ranks)),
          detail TEXT CHECK(detail IS NULL OR json_valid(detail))
        );

        CREATE INDEX idx_retrieval_events_session ON retrieval_events(session_id, timestamp);
        CREATE INDEX idx_retrieval_events_timestamp ON retrieval_events(timestamp);

        CREATE TABLE retrieval_outcomes (
          id TEXT PRIMARY KEY,
          retrieval_event_id TEXT NOT NULL REFERENCES retrieval_events(id) ON DELETE CASCADE,
          timestamp TEXT NOT NULL,
          outcome_type TEXT NOT NULL CHECK(outcome_type IN (
            'opened_result','opened_namespace_context','write_in_result_namespace',
            'log_in_result_namespace','query_reformulated','no_followup_timeout'
          )),
          entry_id TEXT,
          namespace TEXT,
          detail TEXT CHECK(detail IS NULL OR json_valid(detail))
        );

        CREATE INDEX idx_retrieval_outcomes_event ON retrieval_outcomes(retrieval_event_id);
        CREATE INDEX idx_retrieval_outcomes_entry ON retrieval_outcomes(entry_id)
          WHERE entry_id IS NOT NULL;
        CREATE INDEX idx_retrieval_outcomes_timestamp ON retrieval_outcomes(timestamp);

        CREATE TABLE retrieval_sessions (
          session_id TEXT PRIMARY KEY,
          last_event_id TEXT,
          last_event_timestamp TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE INDEX idx_retrieval_sessions_timestamp
          ON retrieval_sessions(last_event_timestamp);
      `);
    },
  },
  {
    version: 5,
    description: "Add principals table for multi-principal access control",
    up: (db) => {
      db.exec(`
        CREATE TABLE principals (
          id              TEXT PRIMARY KEY,
          principal_id    TEXT NOT NULL UNIQUE,
          principal_type  TEXT NOT NULL CHECK(principal_type IN ('owner','family','agent','external')),
          oauth_client_id TEXT UNIQUE,
          token_hash      TEXT,
          namespace_rules TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(namespace_rules)),
          created_at      TEXT NOT NULL,
          revoked_at      TEXT,
          expires_at      TEXT
        );
        CREATE INDEX idx_principals_oauth_client ON principals(oauth_client_id) WHERE oauth_client_id IS NOT NULL;
        CREATE INDEX idx_principals_token_hash ON principals(token_hash) WHERE token_hash IS NOT NULL;
      `);
    },
  },
  {
    version: 6,
    description: "Multi-user OAuth: email on principals, principal_oauth_clients mapping table, principal_id on tokens",
    up: (db) => {
      // 1. Add identity columns to principals
      db.exec(`
        ALTER TABLE principals ADD COLUMN email TEXT;
        ALTER TABLE principals ADD COLUMN email_lower TEXT;
        CREATE UNIQUE INDEX idx_principals_email_lower ON principals(email_lower) WHERE email_lower IS NOT NULL;
      `);

      // 2. Insert owner row if not already present.
      // The owner's email comes from MUNIN_OAUTH_TRUSTED_USER_VALUE env var (may be unset in dev).
      const ownerEmail = process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE?.trim() || null;
      const existingOwner = db
        .prepare("SELECT id FROM principals WHERE principal_id = 'owner'")
        .get();

      if (!existingOwner) {
        db.prepare(
          `INSERT INTO principals (id, principal_id, principal_type, email, email_lower, namespace_rules, created_at)
           VALUES (?, 'owner', 'owner', ?, ?, '[]', ?)`,
        ).run(
          randomUUID(),
          ownerEmail,
          ownerEmail ? ownerEmail.trim().toLowerCase() : null,
          nowUTC(),
        );
      }

      // 3. Create mapping table (device inventory)
      db.exec(`
        CREATE TABLE principal_oauth_clients (
          oauth_client_id TEXT PRIMARY KEY REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
          principal_id    TEXT NOT NULL,
          mapped_at       TEXT NOT NULL,
          mapped_by       TEXT NOT NULL DEFAULT 'consent',
          revoked_at      TEXT,
          last_used_at    TEXT
        );
        CREATE INDEX idx_poc_principal ON principal_oauth_clients(principal_id);
      `);

      // 4. Backfill from existing oauth_client_id data
      db.exec(`
        INSERT INTO principal_oauth_clients (oauth_client_id, principal_id, mapped_at, mapped_by)
          SELECT oauth_client_id, principal_id, created_at, 'migration'
          FROM principals WHERE oauth_client_id IS NOT NULL;
      `);

      // 5. Add principal_id to token tables (THE KEY CHANGE from Codex debate)
      db.exec(`
        ALTER TABLE oauth_auth_codes ADD COLUMN principal_id TEXT;
        ALTER TABLE oauth_tokens ADD COLUMN principal_id TEXT;
      `);

      // 6. Leave principals.oauth_client_id in place (removed in future v7)
    },
  },
  {
    version: 7,
    description: "Harden audit/history contract: canonical actions, audit entry_id, and backfill missing entry IDs",
    up: (db) => {
      db.exec(`
        ALTER TABLE audit_log ADD COLUMN entry_id TEXT;
        CREATE INDEX idx_audit_entry_id ON audit_log(entry_id) WHERE entry_id IS NOT NULL;
      `);

      const missingIds = db
        .prepare("SELECT rowid FROM entries WHERE id IS NULL OR TRIM(id) = ''")
        .all() as Array<{ rowid: number }>;
      const updateEntryId = db.prepare("UPDATE entries SET id = ? WHERE rowid = ?");
      for (const row of missingIds) {
        updateEntryId.run(randomUUID(), row.rowid);
      }

      const hasVecTable = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entries_vec'")
        .get();
      if (hasVecTable) {
        db.prepare("DELETE FROM entries_vec WHERE entry_id IS NULL").run();
      }

      db.exec(`
        UPDATE audit_log SET action = 'log_append' WHERE action = 'log';
        UPDATE audit_log SET action = 'namespace_delete' WHERE action = 'delete_namespace';

        UPDATE audit_log
        SET entry_id = (
          SELECT e.id
          FROM entries e
          WHERE e.namespace = audit_log.namespace
            AND e.key = audit_log.key
            AND e.entry_type = 'state'
        )
        WHERE entry_id IS NULL
          AND action IN ('write', 'update')
          AND key IS NOT NULL;

        UPDATE audit_log
        SET entry_id = (
          SELECT e.id
          FROM entries e
          WHERE e.namespace = audit_log.namespace
            AND e.entry_type = 'log'
            AND e.created_at = audit_log.timestamp
          ORDER BY e.rowid DESC
          LIMIT 1
        )
        WHERE entry_id IS NULL
          AND action = 'log_append';
      `);
    },
  },
  {
    version: 8,
    description: "Add valid_until to state entries for soft expiry",
    up: (db) => {
      db.exec(`
        ALTER TABLE entries ADD COLUMN valid_until TEXT;
        CREATE INDEX idx_entries_state_valid_until
          ON entries(valid_until)
          WHERE entry_type = 'state' AND valid_until IS NOT NULL;
      `);
    },
  },
  {
    version: 9,
    description: "Add derived commitments table for explicit follow-through signals",
    up: (db) => {
      db.exec(`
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
        CREATE INDEX idx_commitments_namespace_status_due
          ON commitments(namespace, status, due_at);
        CREATE INDEX idx_commitments_source_entry
          ON commitments(source_entry_id);
        CREATE INDEX idx_commitments_updated_at
          ON commitments(updated_at DESC);
      `);
    },
  },
  {
    version: 10,
    description: "Add immutable owner_principal_id to entries",
    up: (db) => {
      db.exec(`
        ALTER TABLE entries ADD COLUMN owner_principal_id TEXT;
        UPDATE entries
        SET owner_principal_id = COALESCE(NULLIF(TRIM(agent_id), ''), 'default')
        WHERE owner_principal_id IS NULL;
        CREATE INDEX idx_entries_ns_owner
          ON entries(namespace, owner_principal_id)
          WHERE owner_principal_id IS NOT NULL;
      `);
    },
  },
  {
    version: 11,
    description: "Add Librarian classification schema and backfill entry + commitment classifications",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS namespace_classification (
          namespace_pattern TEXT PRIMARY KEY,
          min_classification TEXT NOT NULL
            CHECK(min_classification IN ('public', 'internal', 'client-confidential', 'client-restricted')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        ALTER TABLE entries ADD COLUMN classification TEXT NOT NULL DEFAULT 'internal'
          CHECK(classification IN ('public', 'internal', 'client-confidential', 'client-restricted'));

        CREATE INDEX idx_entries_classification ON entries(classification);
        CREATE INDEX idx_entries_ns_classification ON entries(namespace, classification);

        CREATE TABLE IF NOT EXISTS redaction_log (
          id TEXT PRIMARY KEY,
          session_id TEXT,
          principal_id TEXT NOT NULL,
          transport_type TEXT NOT NULL,
          entry_id TEXT NOT NULL,
          entry_namespace TEXT NOT NULL,
          entry_classification TEXT NOT NULL,
          connection_max_classification TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE INDEX idx_redaction_log_created ON redaction_log(created_at DESC);
        CREATE INDEX idx_redaction_log_entry ON redaction_log(entry_id);
      `);

      const hasPrincipals = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'principals'")
        .get();
      if (hasPrincipals) {
        db.exec(`
          ALTER TABLE principals ADD COLUMN max_classification TEXT DEFAULT NULL
            CHECK(max_classification IN ('public', 'internal', 'client-confidential', 'client-restricted'));

          ALTER TABLE principals ADD COLUMN transport_type TEXT DEFAULT NULL
            CHECK(transport_type IN ('local', 'dpa_covered', 'consumer'));
        `);
      }

      const hasCommitments = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'commitments'")
        .get();
      if (hasCommitments) {
        db.exec(`
          ALTER TABLE commitments ADD COLUMN source_classification TEXT DEFAULT 'internal'
            CHECK(source_classification IN ('public', 'internal', 'client-confidential', 'client-restricted'));
        `);
      }

      const now = nowUTC();
      const insertFloor = db.prepare(
        `INSERT OR IGNORE INTO namespace_classification
           (namespace_pattern, min_classification, created_at, updated_at)
         VALUES (?, ?, ?, ?)`,
      );
      for (const floor of DEFAULT_NAMESPACE_CLASSIFICATION_FLOORS) {
        insertFloor.run(floor.pattern, floor.minClassification, now, now);
      }

      const floorRows = db.prepare(
        `SELECT namespace_pattern, min_classification
         FROM namespace_classification
         ORDER BY LENGTH(namespace_pattern) DESC, namespace_pattern ASC`,
      ).all() as Array<{ namespace_pattern: string; min_classification: "public" | "internal" | "client-confidential" | "client-restricted" }>;

      const entries = db.prepare(
        "SELECT id, namespace, tags FROM entries",
      ).all() as Array<{ id: string; namespace: string; tags: string }>;
      const updateEntry = db.prepare(
        "UPDATE entries SET classification = ?, tags = ? WHERE id = ?",
      );

      for (const entry of entries) {
        let parsedTags: string[] = [];
        try {
          const raw = JSON.parse(entry.tags) as unknown;
          if (Array.isArray(raw)) {
            parsedTags = raw.filter((tag): tag is string => typeof tag === "string");
          }
        } catch {
          parsedTags = [];
        }

        let classification = resolveNamespaceClassificationFloorFromRows(entry.namespace, floorRows);
        try {
          const explicitClassification = parseExplicitClassification({ tags: parsedTags });
          if (explicitClassification) {
            classification = explicitClassification;
          }
        } catch {
          classification = FALLBACK_RESTRICTED_CLASSIFICATION;
        }

        const syncedTags = syncClassificationTag(parsedTags, classification);
        updateEntry.run(classification, JSON.stringify(syncedTags), entry.id);
      }

      if (hasCommitments) {
        db.exec(`
          UPDATE commitments
          SET source_classification = COALESCE(
            (SELECT classification FROM entries WHERE entries.id = commitments.source_entry_id),
            source_classification
          );

          DELETE FROM commitments
          WHERE source_entry_id IN (
            SELECT id FROM entries WHERE classification = 'client-restricted'
          );
        `);
      }
    },
  },
  {
    version: 12,
    description: "Add consolidation_metadata and cross_references tables",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS consolidation_metadata (
          namespace TEXT PRIMARY KEY,
          last_consolidated_at TEXT NOT NULL,
          last_log_id TEXT,
          last_log_created_at TEXT,
          synthesis_model TEXT NOT NULL,
          synthesis_token_count INTEGER,
          run_duration_ms INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS cross_references (
          id TEXT PRIMARY KEY,
          source_namespace TEXT NOT NULL,
          target_namespace TEXT NOT NULL,
          reference_type TEXT NOT NULL CHECK(reference_type IN (
            'depends_on', 'blocks', 'related_to', 'supersedes', 'feeds_into'
          )),
          context TEXT,
          confidence REAL NOT NULL DEFAULT 1.0,
          extracted_at TEXT NOT NULL,
          source_synthesis_id TEXT,
          UNIQUE(source_namespace, target_namespace, reference_type)
        );

        CREATE INDEX IF NOT EXISTS idx_cross_refs_source ON cross_references(source_namespace);
        CREATE INDEX IF NOT EXISTS idx_cross_refs_target ON cross_references(target_namespace);
      `);
    },
  },
  {
    version: 13,
    description: "Add retrieval_feedback table for explicit quality feedback",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS retrieval_feedback (
          id TEXT PRIMARY KEY,
          retrieval_event_id TEXT REFERENCES retrieval_events(id) ON DELETE SET NULL,
          session_id TEXT NOT NULL,
          feedback_type TEXT NOT NULL CHECK(feedback_type IN (
            'bad_results', 'missing_result', 'wrong_order', 'stale_results', 'good_results'
          )),
          query_text TEXT,
          expected_namespace TEXT,
          expected_key TEXT,
          expected_entry_id TEXT,
          detail TEXT,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_retrieval_feedback_event
          ON retrieval_feedback(retrieval_event_id) WHERE retrieval_event_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_retrieval_feedback_session
          ON retrieval_feedback(session_id);
        CREATE INDEX IF NOT EXISTS idx_retrieval_feedback_created
          ON retrieval_feedback(created_at);
        CREATE INDEX IF NOT EXISTS idx_retrieval_feedback_type
          ON retrieval_feedback(feedback_type);
      `);
    },
  },
  {
    version: 14,
    description: "Add tool_calls telemetry table (Layer 1)",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS tool_calls (
          id TEXT PRIMARY KEY,
          timestamp TEXT NOT NULL,
          session_id TEXT,
          principal_id TEXT,
          tool_name TEXT NOT NULL,
          success INTEGER NOT NULL DEFAULT 1,
          error_type TEXT,
          response_size_bytes INTEGER,
          duration_ms REAL
        );

        CREATE INDEX IF NOT EXISTS idx_tool_calls_timestamp
          ON tool_calls(timestamp);
        CREATE INDEX IF NOT EXISTS idx_tool_calls_tool_timestamp
          ON tool_calls(tool_name, timestamp);
      `);
    },
  },
  {
    version: 15,
    description: "Recreate entries_fts with unicode61 remove_diacritics=2 for accent-insensitive lexical search",
    up: (db) => {
      db.exec(`
        DROP TRIGGER IF EXISTS entries_ai;
        DROP TRIGGER IF EXISTS entries_ad;
        DROP TRIGGER IF EXISTS entries_au;
        DROP TABLE IF EXISTS entries_fts;

        CREATE VIRTUAL TABLE entries_fts USING fts5(
          content,
          namespace,
          key,
          tags,
          content='entries',
          content_rowid='rowid',
          tokenize='unicode61 remove_diacritics 2'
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

        INSERT INTO entries_fts(entries_fts) VALUES('rebuild');
      `);
    },
  },
  {
    version: 16,
    description: "bearer_tokens table for DB-managed bearer token rotation",
    up: (db) => {
      db.exec(`
        CREATE TABLE bearer_tokens (
          id TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL UNIQUE,
          scope TEXT NOT NULL CHECK(scope IN ('owner', 'dpa', 'consumer')),
          created_at TEXT NOT NULL,
          expires_at TEXT,
          revoked_at TEXT
        );
        CREATE INDEX IF NOT EXISTS bearer_tokens_scope ON bearer_tokens(scope);
      `);
    },
  },
  {
    version: 17,
    description:
      "Augment FTS index with camelCase/PascalCase splits via munin_split_tokens UDF",
    up: (db) => {
      db.exec(`
        DROP TRIGGER IF EXISTS entries_ai;
        DROP TRIGGER IF EXISTS entries_ad;
        DROP TRIGGER IF EXISTS entries_au;

        CREATE TRIGGER entries_ai AFTER INSERT ON entries BEGIN
          INSERT INTO entries_fts(rowid, content, namespace, key, tags)
          VALUES (
            new.rowid,
            new.content || ' ' || munin_split_tokens(new.content),
            new.namespace,
            new.key,
            new.tags
          );
        END;

        CREATE TRIGGER entries_ad AFTER DELETE ON entries BEGIN
          INSERT INTO entries_fts(entries_fts, rowid, content, namespace, key, tags)
          VALUES(
            'delete',
            old.rowid,
            old.content || ' ' || munin_split_tokens(old.content),
            old.namespace,
            old.key,
            old.tags
          );
        END;

        CREATE TRIGGER entries_au AFTER UPDATE ON entries BEGIN
          INSERT INTO entries_fts(entries_fts, rowid, content, namespace, key, tags)
          VALUES(
            'delete',
            old.rowid,
            old.content || ' ' || munin_split_tokens(old.content),
            old.namespace,
            old.key,
            old.tags
          );
          INSERT INTO entries_fts(rowid, content, namespace, key, tags)
          VALUES (
            new.rowid,
            new.content || ' ' || munin_split_tokens(new.content),
            new.namespace,
            new.key,
            new.tags
          );
        END;
      `);

      // Manual rebuild — the 'rebuild' command on a contentless-ish
      // external-content FTS5 table re-reads from the entries table directly
      // and does NOT invoke our triggers, so the augmented form would not be
      // picked up. Instead we wipe the index and re-emit each row through
      // the new trigger logic by deleting + re-inserting via the FTS
      // contentless interface.
      db.exec("INSERT INTO entries_fts(entries_fts) VALUES('delete-all');");

      const rows = db
        .prepare(
          "SELECT rowid, content, namespace, key, tags FROM entries",
        )
        .all() as Array<{
          rowid: number;
          content: string;
          namespace: string;
          key: string | null;
          tags: string;
        }>;

      const insert = db.prepare(
        `INSERT INTO entries_fts(rowid, content, namespace, key, tags)
         VALUES (?, ? || ' ' || munin_split_tokens(?), ?, ?, ?)`,
      );
      for (const row of rows) {
        insert.run(row.rowid, row.content, row.content, row.namespace, row.key, row.tags);
      }
    },
  },
  {
    version: 18,
    description:
      "Add consolidation_metadata.drain_in_progress so a capped backlog fully drains (#51)",
    up: (db) => {
      db.prepare(
        "ALTER TABLE consolidation_metadata ADD COLUMN drain_in_progress INTEGER NOT NULL DEFAULT 0",
      ).run();
    },
  },
  {
    version: 19,
    description:
      "Add retrieval_events.duration_ms for memory_query latency percentiles (#161)",
    up: (db) => {
      // Additive + nullable so it is safe on the live, row-populated table:
      // existing rows get NULL and are excluded from percentile computation.
      // Guard on table existence + column absence so the migration is idempotent
      // and tolerant of synthetic upgrade baselines that mark v4 applied without
      // materializing retrieval_events.
      const tableExists = db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'retrieval_events'",
        )
        .get();
      if (!tableExists) return;
      const hasColumn = (
        db.prepare("PRAGMA table_info(retrieval_events)").all() as Array<{ name: string }>
      ).some((c) => c.name === "duration_ms");
      if (hasColumn) return;
      db.prepare(
        "ALTER TABLE retrieval_events ADD COLUMN duration_ms INTEGER",
      ).run();
    },
  },
  {
    version: 20,
    description: "Add temporal validity and immutable correction lineage (#192)",
    up: (db) => {
      const entriesTableExists = db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entries'",
      ).get();
      if (!entriesTableExists) return;
      const columns = db.prepare("PRAGMA table_info(entries)").all() as Array<{ name: string }>;
      if (!columns.some((column) => column.name === "valid_from")) {
        db.prepare("ALTER TABLE entries ADD COLUMN valid_from TEXT").run();
      }
      if (!columns.some((column) => column.name === "is_current")) {
        db.prepare(
          "ALTER TABLE entries ADD COLUMN is_current INTEGER NOT NULL DEFAULT 1 CHECK(is_current IN (0, 1))",
        ).run();
      }

      // Existing mutable state only proves its current wording as of its last
      // update. Immutable logs have been valid since creation.
      db.prepare(
        `UPDATE entries
         SET valid_from = CASE WHEN entry_type = 'state' THEN updated_at ELSE created_at END
         WHERE valid_from IS NULL`,
      ).run();

      db.exec(`
        DROP INDEX IF EXISTS idx_entries_ns_key;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_ns_key
          ON entries(namespace, key)
          WHERE entry_type = 'state' AND is_current = 1;
        CREATE INDEX IF NOT EXISTS idx_entries_temporal
          ON entries(namespace, entry_type, is_current, valid_from);

        CREATE TABLE IF NOT EXISTS entry_supersessions (
          predecessor_id TEXT PRIMARY KEY
            REFERENCES entries(id) ON DELETE RESTRICT,
          successor_id TEXT NOT NULL UNIQUE
            REFERENCES entries(id) ON DELETE RESTRICT,
          effective_at TEXT NOT NULL,
          actor_principal_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          CHECK(predecessor_id <> successor_id)
        );
        CREATE INDEX IF NOT EXISTS idx_entry_supersessions_effective
          ON entry_supersessions(effective_at);
      `);
    },
  },
  {
    version: 21,
    description: "Persist bounded advisory intake evaluations (#181)",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS entry_intake (
          entry_id TEXT PRIMARY KEY
            REFERENCES entries(id) ON DELETE CASCADE,
          status TEXT NOT NULL
            CHECK(status IN ('accepted', 'flagged')),
          flags TEXT NOT NULL DEFAULT '[]'
            CHECK(json_valid(flags) AND json_type(flags) = 'array'),
          score REAL NOT NULL
            CHECK(score >= 0.0 AND score <= 1.0),
          related_keys TEXT NOT NULL DEFAULT '[]'
            CHECK(json_valid(related_keys) AND json_type(related_keys) = 'array'),
          redundancy_flag TEXT
            CHECK(redundancy_flag IS NULL OR json_valid(redundancy_flag)),
          evaluated_at TEXT NOT NULL,
          evaluator_version INTEGER NOT NULL DEFAULT 1
            CHECK(evaluator_version >= 1)
        );
        CREATE INDEX IF NOT EXISTS idx_entry_intake_status_evaluated
          ON entry_intake(status, evaluated_at DESC);
      `);
    },
  },
  {
    version: 22,
    description: "Add durable principal-scoped review proposals and append-only lifecycle events (#223)",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS review_proposals (
          id TEXT PRIMARY KEY,
          creator_principal_id TEXT NOT NULL,
          operation_type TEXT NOT NULL
            CHECK(operation_type IN ('memory_write', 'memory_log', 'memory_update_status')),
          target_namespace TEXT NOT NULL,
          target_key TEXT,
          classification TEXT NOT NULL
            CHECK(classification IN ('public', 'internal', 'client-confidential', 'client-restricted')),
          confidence REAL NOT NULL
            CHECK(confidence >= 0.0 AND confidence <= 1.0),
          reasons TEXT NOT NULL DEFAULT '[]'
            CHECK(json_valid(reasons) AND json_type(reasons) = 'array'),
          source_refs TEXT NOT NULL DEFAULT '[]'
            CHECK(json_valid(source_refs) AND json_type(source_refs) = 'array'),
          source_excerpt TEXT,
          source_hash TEXT,
          source_untrusted INTEGER NOT NULL DEFAULT 0
            CHECK(source_untrusted IN (0, 1)),
          injection_flags TEXT NOT NULL DEFAULT '[]'
            CHECK(json_valid(injection_flags) AND json_type(injection_flags) = 'array'),
          original_operation TEXT
            CHECK(original_operation IS NULL OR json_valid(original_operation)),
          current_operation TEXT
            CHECK(current_operation IS NULL OR json_valid(current_operation)),
          status TEXT NOT NULL
            CHECK(status IN ('pending', 'approved', 'declined', 'edited', 'superseded', 'expired', 'failed')),
          applied_entry_id TEXT,
          applied_entry_updated_at TEXT,
          prior_entry_snapshot TEXT
            CHECK(prior_entry_snapshot IS NULL OR json_valid(prior_entry_snapshot)),
          undo_of_proposal_id TEXT
            REFERENCES review_proposals(id) ON DELETE RESTRICT,
          terminal_code TEXT,
          terminal_detail TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          terminal_at TEXT,
          payload_purged_at TEXT,
          CHECK(
            (operation_type = 'memory_log' AND target_key IS NULL) OR
            (operation_type = 'memory_update_status' AND target_key = 'status') OR
            (operation_type = 'memory_write' AND target_key IS NOT NULL)
          )
        );

        CREATE INDEX IF NOT EXISTS idx_review_proposals_creator_status_updated
          ON review_proposals(creator_principal_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_review_proposals_expiry
          ON review_proposals(status, expires_at);
        CREATE INDEX IF NOT EXISTS idx_review_proposals_undo_of
          ON review_proposals(undo_of_proposal_id);

        CREATE TABLE IF NOT EXISTS review_proposal_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          proposal_id TEXT NOT NULL
            REFERENCES review_proposals(id) ON DELETE RESTRICT,
          actor_principal_id TEXT NOT NULL,
          event_type TEXT NOT NULL
            CHECK(event_type IN (
              'created', 'edited', 'approved', 'declined', 'expired',
              'failed', 'superseded', 'undo_created', 'payload_purged',
              'approval_conflict'
            )),
          from_status TEXT
            CHECK(from_status IS NULL OR from_status IN (
              'pending', 'approved', 'declined', 'edited',
              'superseded', 'expired', 'failed'
            )),
          to_status TEXT NOT NULL
            CHECK(to_status IN (
              'pending', 'approved', 'declined', 'edited',
              'superseded', 'expired', 'failed'
            )),
          detail TEXT NOT NULL DEFAULT '{}'
            CHECK(json_valid(detail) AND json_type(detail) = 'object'),
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_review_proposal_events_proposal_created
          ON review_proposal_events(proposal_id, created_at, id);

        CREATE TRIGGER IF NOT EXISTS review_proposal_events_no_update
        BEFORE UPDATE ON review_proposal_events
        BEGIN
          SELECT RAISE(ABORT, 'review proposal events are append-only');
        END;

        CREATE TRIGGER IF NOT EXISTS review_proposal_events_no_delete
        BEFORE DELETE ON review_proposal_events
        BEGIN
          SELECT RAISE(ABORT, 'review proposal events are append-only');
        END;
      `);
    },
  },
  {
    version: 23,
    description: "Add key-aligned state-history index for as-of reads (#273)",
    up: (db) => {
      const entriesTableExists = db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entries'",
      ).get();
      if (!entriesTableExists) return;

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_entries_state_history
          ON entries(namespace, key, valid_from)
          WHERE entry_type = 'state';
      `);
    },
  },
  {
    version: 24,
    description: "Index review retention, backfill timeout terminals, and reconcile state-history indexes (#300)",
    up: (db) => {
      const entriesTableExists = db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entries'",
      ).get();
      if (entriesTableExists) {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_entries_state_history
            ON entries(namespace, key, valid_from)
            WHERE entry_type = 'state';
        `);
      }

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_review_proposals_terminal_retention
          ON review_proposals(status, payload_purged_at, terminal_at, id);

        -- Old-main timeout handling recorded the observation time as terminal_at.
        -- Timeout retention is effective from expires_at, but leave every other
        -- terminal cause, timestamp, and append-only event untouched.
        UPDATE review_proposals
        SET terminal_at = expires_at
        WHERE status = 'expired'
          AND terminal_code = 'review_expired'
          AND (terminal_at IS NULL OR terminal_at <> expires_at);
      `);
    },
  },
  {
    version: 25,
    description: "Persist bounded memory_query snapshots for opaque pagination cursors (#268)",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS query_snapshots (
          id TEXT PRIMARY KEY,
          tool_name TEXT NOT NULL CHECK(tool_name = 'memory_query'),
          principal_id TEXT NOT NULL,
          access_fingerprint TEXT NOT NULL,
          request_fingerprint TEXT NOT NULL,
          request_shape TEXT NOT NULL CHECK(json_valid(request_shape) AND json_type(request_shape) = 'object'),
          response_meta TEXT NOT NULL CHECK(json_valid(response_meta) AND json_type(response_meta) = 'object'),
          result_ids TEXT NOT NULL CHECK(json_valid(result_ids) AND json_type(result_ids) = 'array'),
          result_match_meta TEXT NOT NULL CHECK(json_valid(result_match_meta) AND json_type(result_match_meta) = 'object'),
          cursor_secret TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          total_matched INTEGER NOT NULL CHECK(total_matched >= 0)
        );

        CREATE INDEX IF NOT EXISTS idx_query_snapshots_expires_at
          ON query_snapshots(expires_at);

        CREATE INDEX IF NOT EXISTS idx_query_snapshots_principal_created
          ON query_snapshots(principal_id, created_at, id);

        CREATE INDEX IF NOT EXISTS idx_query_snapshots_created
          ON query_snapshots(created_at, id);
      `);
    },
  },
  {
    version: 26,
    description: "Isolate durable review proposals by server-derived creator session (#271)",
    up: (db) => {
      const columns = db.prepare("PRAGMA table_info(review_proposals)").all() as Array<{
        name: string;
      }>;
      if (!columns.some(({ name }) => name === "creator_session_id")) {
        db.exec("ALTER TABLE review_proposals ADD COLUMN creator_session_id TEXT");
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_review_proposals_creator_session_status_updated
          ON review_proposals(
            creator_principal_id,
            creator_session_id,
            status,
            target_namespace,
            operation_type,
            updated_at DESC,
            id
          );
      `);
    },
  },
  {
    version: 27,
    description: "Durable principal-scoped write recovery receipts (#321)",
    up: (db) => {
      // No FK to entries: deleting an entry must not permit a delayed replay
      // to recreate it. Receipts retain metadata only, never memory content.
      db.exec(`
        CREATE TABLE IF NOT EXISTS write_receipts (
          principal_id TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          namespace TEXT NOT NULL,
          request_hash TEXT NOT NULL,
          entry_id TEXT NOT NULL,
          entry_key TEXT,
          entry_updated_at TEXT NOT NULL,
          classification TEXT NOT NULL,
          result_status TEXT NOT NULL,
          valid_from TEXT,
          supersedes TEXT,
          PRIMARY KEY (principal_id, idempotency_key)
        ) WITHOUT ROWID;
      `);
    },
  },
  {
    version: 28,
    description: "Add bounded code-health evidence ledger and export snapshots (#358)",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS code_health_records (
          principal_id TEXT NOT NULL,
          record_id TEXT NOT NULL,
          namespace TEXT,
          entry_id TEXT UNIQUE,
          payload_hash TEXT NOT NULL,
          record_kind TEXT CHECK(record_kind IS NULL OR record_kind IN ('observation', 'assessment')),
          repo_owner TEXT,
          repo_name TEXT,
          task_id TEXT,
          attempt_id TEXT,
          observed_at TEXT,
          collected_at TEXT,
          expires_at TEXT NOT NULL,
          model TEXT,
          rubric_version TEXT,
          classification TEXT,
          supersedes_record_id TEXT,
          correction_ref TEXT,
          idempotency_key TEXT,
          PRIMARY KEY (principal_id, record_id)
        ) WITHOUT ROWID;

        CREATE INDEX IF NOT EXISTS idx_code_health_scope
          ON code_health_records(principal_id, namespace, repo_owner, repo_name, task_id, observed_at, record_id);
        CREATE INDEX IF NOT EXISTS idx_code_health_retention
          ON code_health_records(expires_at, entry_id);
        CREATE INDEX IF NOT EXISTS idx_code_health_entry
          ON code_health_records(entry_id);
        CREATE INDEX IF NOT EXISTS idx_code_health_idempotency
          ON code_health_records(principal_id, idempotency_key);

        CREATE TABLE IF NOT EXISTS code_health_record_refs (
          principal_id TEXT NOT NULL,
          namespace TEXT NOT NULL,
          record_id TEXT NOT NULL,
          referenced_record_id TEXT NOT NULL,
          PRIMARY KEY (principal_id, record_id, referenced_record_id)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_code_health_refs_target
          ON code_health_record_refs(principal_id, referenced_record_id);

        CREATE TABLE IF NOT EXISTS code_health_export_snapshots (
          id TEXT PRIMARY KEY,
          caller_principal_id TEXT NOT NULL,
          producer_principal_id TEXT NOT NULL,
          namespace TEXT NOT NULL,
          filter_hash TEXT NOT NULL,
          auth_hash TEXT NOT NULL,
          generated_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          total_records INTEGER NOT NULL CHECK(total_records >= 0),
          invalidated INTEGER NOT NULL DEFAULT 0 CHECK(invalidated IN (0, 1))
        );
        CREATE INDEX IF NOT EXISTS idx_code_health_export_expiry
          ON code_health_export_snapshots(expires_at);

        CREATE TABLE IF NOT EXISTS code_health_export_items (
          snapshot_id TEXT NOT NULL REFERENCES code_health_export_snapshots(id) ON DELETE CASCADE,
          position INTEGER NOT NULL CHECK(position >= 0),
          principal_id TEXT NOT NULL,
          record_id TEXT NOT NULL,
          entry_id TEXT NOT NULL,
          PRIMARY KEY (snapshot_id, position),
          UNIQUE (snapshot_id, principal_id, record_id)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_code_health_export_entry
          ON code_health_export_items(entry_id, snapshot_id);

        CREATE TRIGGER IF NOT EXISTS code_health_entry_deleted
        AFTER DELETE ON entries
        BEGIN
          UPDATE code_health_export_snapshots
             SET invalidated = 1
           WHERE EXISTS (
             SELECT 1 FROM code_health_records r
              WHERE r.entry_id = old.id
                AND r.namespace = code_health_export_snapshots.namespace
                AND r.principal_id = code_health_export_snapshots.producer_principal_id
           );
          DELETE FROM code_health_export_items
           WHERE snapshot_id IN (SELECT id FROM code_health_export_snapshots WHERE invalidated = 1);
          UPDATE code_health_records
             SET entry_id = NULL, namespace = NULL, record_kind = NULL,
                 repo_owner = NULL, repo_name = NULL, task_id = NULL, attempt_id = NULL,
                 observed_at = NULL, collected_at = NULL, model = NULL, rubric_version = NULL,
                 classification = NULL, supersedes_record_id = NULL, correction_ref = NULL
           WHERE entry_id = old.id;
          DELETE FROM code_health_record_refs
           WHERE EXISTS (
             SELECT 1 FROM code_health_records r
              WHERE r.entry_id IS NULL
                AND r.principal_id = code_health_record_refs.principal_id
                AND r.record_id = code_health_record_refs.record_id
           ) OR EXISTS (
             SELECT 1 FROM code_health_records r
              WHERE r.entry_id IS NULL
                AND r.principal_id = code_health_record_refs.principal_id
                AND r.record_id = code_health_record_refs.referenced_record_id
           );
          UPDATE write_receipts
             SET namespace = '', entry_id = '', entry_updated_at = '', classification = 'public',
                 entry_key = NULL, valid_from = NULL, supersedes = NULL
           WHERE tool_name = 'memory_code_health'
             AND EXISTS (
               SELECT 1 FROM code_health_records r
                WHERE r.entry_id IS NULL
                  AND r.principal_id = write_receipts.principal_id
                  AND r.idempotency_key = write_receipts.idempotency_key
             );
        END;
      `);

      // Managed code-health payloads remain in immutable-log storage, but their
      // text must never enter the generic full-text cache. Keep ordinary rows
      // on the existing FTS path and rebuild once to establish that boundary.
      db.exec(`
        DROP TRIGGER IF EXISTS entries_ai;
        DROP TRIGGER IF EXISTS entries_ad;
        DROP TRIGGER IF EXISTS entries_au;

        CREATE TRIGGER entries_ai AFTER INSERT ON entries
        WHEN json_valid(new.tags)
          AND NOT EXISTS (
            SELECT 1 FROM json_each(new.tags)
             WHERE type = 'text' AND value = 'code-health:evidence-v1'
          )
        BEGIN
          INSERT INTO entries_fts(rowid, content, namespace, key, tags)
          VALUES (new.rowid, new.content || ' ' || munin_split_tokens(new.content), new.namespace, new.key, new.tags);
        END;

        CREATE TRIGGER entries_ad AFTER DELETE ON entries
        WHEN json_valid(old.tags)
          AND NOT EXISTS (
            SELECT 1 FROM json_each(old.tags)
             WHERE type = 'text' AND value = 'code-health:evidence-v1'
          )
        BEGIN
          INSERT INTO entries_fts(entries_fts, rowid, content, namespace, key, tags)
          VALUES ('delete', old.rowid, old.content || ' ' || munin_split_tokens(old.content), old.namespace, old.key, old.tags);
        END;

        CREATE TRIGGER entries_au AFTER UPDATE ON entries
        BEGIN
          INSERT INTO entries_fts(entries_fts, rowid, content, namespace, key, tags)
          SELECT 'delete', old.rowid, old.content || ' ' || munin_split_tokens(old.content), old.namespace, old.key, old.tags
          WHERE json_valid(old.tags)
            AND NOT EXISTS (
              SELECT 1 FROM json_each(old.tags)
               WHERE type = 'text' AND value = 'code-health:evidence-v1'
            );
          INSERT INTO entries_fts(rowid, content, namespace, key, tags)
          SELECT new.rowid, new.content || ' ' || munin_split_tokens(new.content), new.namespace, new.key, new.tags
          WHERE json_valid(new.tags)
            AND NOT EXISTS (
              SELECT 1 FROM json_each(new.tags)
               WHERE type = 'text' AND value = 'code-health:evidence-v1'
            );
        END;

        INSERT INTO entries_fts(entries_fts) VALUES('delete-all');
      `);
      const ordinaryRows = db.prepare(`SELECT rowid, content, namespace, key, tags FROM entries
        WHERE json_valid(entries.tags)
          AND NOT EXISTS (
            SELECT 1 FROM json_each(entries.tags)
             WHERE type = 'text' AND value = 'code-health:evidence-v1'
          )
          AND NOT EXISTS (SELECT 1 FROM code_health_records chr WHERE chr.entry_id = entries.id)`).all() as Array<{
        rowid: number; content: string; namespace: string; key: string | null; tags: string;
      }>;
      const indexOrdinary = db.prepare(`INSERT INTO entries_fts(rowid, content, namespace, key, tags)
        VALUES (?, ? || ' ' || munin_split_tokens(?), ?, ?, ?)`);
      for (const row of ordinaryRows) {
        indexOrdinary.run(row.rowid, row.content, row.content, row.namespace, row.key, row.tags);
      }
    },
  },
  {
    version: 29,
    description: "Bind code-health write receipts to principal-scoped retained records (#358)",
    up: (db) => {
      const receiptColumns = db.prepare("PRAGMA table_info(write_receipts)").all() as Array<{ name: string }>;
      if (!receiptColumns.some(({ name }) => name === "code_health_record_id")) {
        db.exec("ALTER TABLE write_receipts ADD COLUMN code_health_record_id TEXT");
      }

      const ambiguous = db.prepare(`
        SELECT COUNT(*) AS count FROM write_receipts wr
         WHERE wr.tool_name = 'memory_code_health'
           AND wr.code_health_record_id IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM code_health_records r
              WHERE r.principal_id = wr.principal_id
                AND r.namespace = wr.namespace
                AND r.entry_id = wr.entry_id
                AND r.entry_id IS NOT NULL
           )
           AND (SELECT COUNT(*) FROM code_health_records r
                 WHERE r.principal_id = wr.principal_id
                   AND r.idempotency_key = wr.idempotency_key
                   AND r.entry_id IS NULL) > 1
      `).get() as { count: number };
      if (ambiguous.count > 0) {
        throw new Error("Migration 29 cannot safely bind ambiguous deleted memory_code_health receipts; restore the pre-migration database and resolve receipt lineage before retrying.");
      }

      db.exec(`
        UPDATE write_receipts AS wr
           SET code_health_record_id = (
             SELECT r.record_id FROM code_health_records r
              WHERE r.principal_id = wr.principal_id
                AND r.namespace = wr.namespace
                AND r.entry_id = wr.entry_id
                AND r.entry_id IS NOT NULL
           )
         WHERE wr.tool_name = 'memory_code_health'
           AND wr.code_health_record_id IS NULL
           AND EXISTS (
             SELECT 1 FROM code_health_records r
              WHERE r.principal_id = wr.principal_id
                AND r.namespace = wr.namespace
                AND r.entry_id = wr.entry_id
                AND r.entry_id IS NOT NULL
           );

        UPDATE write_receipts AS wr
           SET code_health_record_id = (
             SELECT r.record_id FROM code_health_records r
              WHERE r.principal_id = wr.principal_id
                AND r.idempotency_key = wr.idempotency_key
                AND r.entry_id IS NULL
           )
         WHERE wr.tool_name = 'memory_code_health'
           AND wr.code_health_record_id IS NULL
           AND EXISTS (
             SELECT 1 FROM code_health_records r
              WHERE r.principal_id = wr.principal_id
                AND r.idempotency_key = wr.idempotency_key
                AND r.entry_id IS NULL
           );
      `);

      const unbound = db.prepare(`SELECT COUNT(*) AS count FROM write_receipts
        WHERE tool_name = 'memory_code_health' AND code_health_record_id IS NULL`).get() as { count: number };
      if (unbound.count > 0) {
        throw new Error("Migration 29 cannot safely bind unbound memory_code_health write receipts; a deleted alias has no recoverable record lineage, so restore the pre-migration database and resolve it before retrying.");
      }

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_write_receipts_code_health_record
          ON write_receipts(principal_id, code_health_record_id)
          WHERE tool_name = 'memory_code_health';

        CREATE TRIGGER IF NOT EXISTS code_health_receipts_before_entry_deleted
        BEFORE DELETE ON entries
        BEGIN
          UPDATE write_receipts
             SET namespace = '', entry_id = '', entry_updated_at = '', classification = 'public',
                 entry_key = NULL, valid_from = NULL, supersedes = NULL
           WHERE tool_name = 'memory_code_health'
             AND EXISTS (
               SELECT 1 FROM code_health_records r
                WHERE r.principal_id = write_receipts.principal_id
                  AND r.record_id = write_receipts.code_health_record_id
                  AND r.namespace = write_receipts.namespace
                  AND r.entry_id = old.id
             );
        END;
      `);
    },
  },
  {
    version: 30,
    description: "Repair managed-row FTS exclusion and remove stale indexed payloads (#358)",
    up: (db) => {
      // A prior rebuildFTS implementation could repopulate managed evidence,
      // including rows since deleted whose terms survive in the external FTS
      // index. Clear the derived index first, then restore only ordinary rows
      // with the same exact-tag + ledger exclusion and split-token expansion
      // established by migration 28.
      db.exec("INSERT INTO entries_fts(entries_fts) VALUES('delete-all')");
      const ordinaryRows = db.prepare(`SELECT rowid, content, namespace, key, tags FROM entries
        WHERE json_valid(entries.tags)
          AND NOT EXISTS (
            SELECT 1 FROM json_each(entries.tags)
             WHERE type = 'text' AND value = 'code-health:evidence-v1'
          )
          AND NOT EXISTS (
            SELECT 1 FROM code_health_records chr WHERE chr.entry_id = entries.id
          )`).all() as Array<{
        rowid: number; content: string; namespace: string; key: string | null; tags: string;
      }>;
      const indexOrdinary = db.prepare(`INSERT INTO entries_fts(rowid, content, namespace, key, tags)
        VALUES (?, ? || ' ' || munin_split_tokens(?), ?, ?, ?)`);
      for (const row of ordinaryRows) {
        indexOrdinary.run(row.rowid, row.content, row.content, row.namespace, row.key, row.tags);
      }
    },
  },
  {
    version: 31,
    description: "Record embedding-space identity without trusting legacy vectors",
    up: (db) => {
      db.exec("ALTER TABLE entries ADD COLUMN embedding_identity TEXT");
    },
  },
  {
    version: 32,
    description: "Restrict entries_au FTS maintenance to indexed columns (#412)",
    up: (db) => {
      // entries_au (v28) had no OF list, so every UPDATE — notably the embedding
      // worker's embedding_status writes — deleted and re-inserted the FTS row
      // and re-ran munin_split_tokens() over the full content. Restrict it to
      // the columns the entries_fts table indexes (content, namespace, key,
      // tags; the code-health WHEN logic reads only tags) plus rowid, which
      // keys the external-content FTS rows. Body and exclusion logic are
      // unchanged from v28, and the FTS index stays valid, so no rebuild is
      // needed. DROP IF EXISTS + CREATE keeps this idempotent.
      db.exec(`
        DROP TRIGGER IF EXISTS entries_au;

        CREATE TRIGGER entries_au AFTER UPDATE OF content, namespace, key, tags, rowid ON entries
        BEGIN
          INSERT INTO entries_fts(entries_fts, rowid, content, namespace, key, tags)
          SELECT 'delete', old.rowid, old.content || ' ' || munin_split_tokens(old.content), old.namespace, old.key, old.tags
          WHERE json_valid(old.tags)
            AND NOT EXISTS (
              SELECT 1 FROM json_each(old.tags)
               WHERE type = 'text' AND value = 'code-health:evidence-v1'
            );
          INSERT INTO entries_fts(rowid, content, namespace, key, tags)
          SELECT new.rowid, new.content || ' ' || munin_split_tokens(new.content), new.namespace, new.key, new.tags
          WHERE json_valid(new.tags)
            AND NOT EXISTS (
              SELECT 1 FROM json_each(new.tags)
               WHERE type = 'text' AND value = 'code-health:evidence-v1'
            );
        END;
      `);
    },
  },
  {
    version: 33,
    description: "Explicit embedding claim ownership: claimed_at + claim token (MUNIN-170)",
    up: (db) => {
      // Lets the embedding worker reset only claims older than a timeout and
      // guard finalization by claim token, instead of treating every
      // 'processing' row as an orphan. Existing 'processing' rows keep NULL
      // claim fields and are reset as legacy orphans on the next sweep.
      const columns = new Set(
        (db.prepare("PRAGMA table_info(entries)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (!columns.has("embedding_claimed_at")) {
        db.exec("ALTER TABLE entries ADD COLUMN embedding_claimed_at TEXT");
      }
      if (!columns.has("embedding_claim_token")) {
        db.exec("ALTER TABLE entries ADD COLUMN embedding_claim_token TEXT");
      }
    },
  },
  {
    version: 34,
    description: "Record verified client and namespace in tool_calls (MUNIN-484)",
    up: (db) => {
      db.exec(`
        ALTER TABLE tool_calls ADD COLUMN client_id TEXT;
        ALTER TABLE tool_calls ADD COLUMN namespace TEXT;
      `);
    },
  },
  {
    version: 35,
    description: "Record write preconditions and writer session on state mutations (MUNIN-471)",
    up: (db) => {
      // NULL means not recorded: older rows, server-internal writes and other actions.
      const columns = new Set(
        (db.prepare("PRAGMA table_info(audit_log)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      for (const [name, type] of [["used_cas", "INTEGER"], ["client_id", "TEXT"], ["session_id", "TEXT"]]) {
        if (!columns.has(name)) db.exec(`ALTER TABLE audit_log ADD COLUMN ${name} ${type}`);
      }
    },
  },
];

/**
 * Split identifiers like `webFetch`, `WebFetch`, `XMLParser` on case
 * transitions so FTS5 (which treats them as single tokens via unicode61)
 * can also match the underlying word forms.
 *
 * Used by migration v17's FTS triggers as a SQL UDF to augment indexed
 * content. Idempotent and deterministic. Returns the empty string for
 * non-string inputs so the SQL trigger never throws on NULL/numeric content.
 */
export function splitCamelCaseTokens(text: unknown): string {
  if (typeof text !== "string" || text.length === 0) return "";
  // Use zero-width lookbehind/lookahead to avoid catastrophic backtracking
  // on long runs of a single case (e.g. "AAAA…"). The acronym-boundary rule
  // requires 2+ uppercase letters in the lookbehind so identifiers like
  // `OAuthToken` and `IPv6Address` keep their leading single-capital prefix
  // attached (→ `OAuth Token`, `IPv6 Address`) instead of being split off
  // (→ `O Auth Token`, `I Pv6 Address`) and missing FTS hits.
  return text
    .replace(/(?<=[\p{Ll}\p{Nd}])(?=\p{Lu})/gu, " ")
    .replace(/(?<=\p{Lu}\p{Lu})(?=\p{Lu}\p{Ll})/gu, " ");
}

export function registerMuninUDFs(db: Database.Database): void {
  db.function(
    "munin_split_tokens",
    { deterministic: true, varargs: false },
    (text: unknown) => splitCamelCaseTokens(text),
  );
}

export function runMigrations(db: Database.Database): void {
  // Register UDFs needed by triggers BEFORE running any migrations.
  // Migration v17 wires the FTS triggers to call munin_split_tokens(),
  // and any future writes via the existing triggers also need it.
  registerMuninUDFs(db);

  // Create the schema_version table (the migration framework's own table)
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  // Get already-applied versions
  const applied = new Set(
    (
      db.prepare("SELECT version FROM schema_version").all() as Array<{
        version: number;
      }>
    ).map((r) => r.version),
  );

  // Run pending migrations in order
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  for (const migration of sorted) {
    if (applied.has(migration.version)) continue;

    const run = db.transaction(() => {
      migration.up(db);
      db.prepare(
        "INSERT INTO schema_version (version, applied_at) VALUES (?, ?)",
      ).run(migration.version, nowUTC());
    });
    run();
  }
}

export function getSchemaVersion(db: Database.Database): number {
  const row = db
    .prepare(
      "SELECT MAX(version) as version FROM schema_version",
    )
    .get() as { version: number | null } | undefined;
  return row?.version ?? 0;
}
