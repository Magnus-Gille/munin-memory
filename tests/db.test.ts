import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import Database from "better-sqlite3";
import { spawn } from "node:child_process";
import { unlinkSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  initDatabase,
  parsePragmaInt,
  logRetrievalEvent,
  logRetrievalOutcome,
  getRetrievalAggregates,
  writeState,
  patchState,
  readState,
  getById,
  appendLog,
  computeCommitmentConfidence,
  syncCommitmentsForEntry,
  buildQueryEntriesByFilterStatement,
  buildQueryEntriesLexicalStatement,
  listCommitments,
  pairRevisedCommitments,
  listEntriesForDerivation,
  queryEntries,
  queryEntriesLexicalScored,
  queryEntriesByFilter,
  filterIdsMatchingFts,
  listNamespaces,
  listNamespaceContents,
  previewDelete,
  DeletePreviewStaleError,
  executeDelete,
  supersedeState,
  getOtherKeysInNamespace,
  getNamespaceStateEntries,
  getNamespaceTagVocabulary,
  getCompletedTaskNamespaces,
  getTrackedStatuses,
  getAuditHistoryPage,
  createQuerySnapshot,
  rebuildFTS,
  pruneCodeHealthRecords,
  logToolCall,
  getToolCallAggregates,
  getToolCallTelemetrySnapshot,
  queryEntriesSemanticScored,
  storeEmbedding,
  vecLoaded,
  getEmbeddingQueueCounts,
  getMemorySizeCounts,
  getHealthRetrievalMetrics,
  getRetrievalLatencyPercentiles,
  getClassificationDistribution,
  getSecurityEventCounts,
  recordAccessDenied,
  getAccessDeniedCount7d,
  getLastSynthesisAt,
  getAvgConsolidationLatencyMs,
  upsertConsolidationMetadata,
  countUnusedSurfaces,
  MAX_ACTIVE_QUERY_SNAPSHOTS_GLOBAL,
  MAX_ACTIVE_QUERY_SNAPSHOTS_PER_PRINCIPAL,
  QuerySnapshotCapacityError,
} from "../src/db.js";
import { CANONICAL_TRACKED_NEXT_STEP_FINGERPRINT_PREFIX } from "../src/commitment-status.js";
import { embeddingToBuffer } from "../src/embeddings.js";
import { namespacePrefixSuccessor } from "../src/internal/namespace-filter.js";
import { createTestStorage } from "./helpers/test-storage.js";

const TEST_STORAGE = createTestStorage("db");
const TEST_DIR = TEST_STORAGE.dir;
const TEST_DB_PATH = TEST_STORAGE.path;
const testDbPath = (filename: string): string => join(TEST_DIR, filename);
const VEC_PROBE_PATH = testDbPath("vec-probe.db");

function cleanupTestDb() {
  for (const suffix of ["", "-wal", "-shm"]) {
    const path = TEST_DB_PATH + suffix;
    if (existsSync(path)) unlinkSync(path);
  }
}

// Probe vec availability at collection time (before any tests run) so that
// .skipIf(!vecAvailableForDbTest) evaluates correctly.
const _vecProbeDb = initDatabase(VEC_PROBE_PATH);
const vecAvailableForDbTest = vecLoaded();
_vecProbeDb.close();
for (const suffix of ["", "-wal", "-shm"]) {
  const p = VEC_PROBE_PATH + suffix;
  if (existsSync(p)) unlinkSync(p);
}

let db: Database.Database;

beforeEach(() => {
  cleanupTestDb();
  db = initDatabase(TEST_DB_PATH);
});

afterEach(() => {
  db.close();
  cleanupTestDb();
});

afterAll(TEST_STORAGE.cleanup);

describe("namespacePrefixSuccessor", () => {
  it("advances supplementary-plane code points without using U+FFFF sentinels", () => {
    expect(namespacePrefixSuccessor("projects/emoji/😀")).toBe("projects/emoji/😁");
  });

  it("returns null when every code point is already maximal", () => {
    const max = String.fromCodePoint(0x10FFFF);
    expect(namespacePrefixSuccessor(max.repeat(2))).toBeNull();
  });
});

describe("initDatabase", () => {
  it("creates tables and indexes", () => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as Array<{ name: string }>;
    const tableNames = tables.map((t) => t.name);
    expect(tableNames).toContain("entries");
    expect(tableNames).toContain("audit_log");
    expect(tableNames).toContain("entries_fts");
  });

  it("sets WAL journal mode", () => {
    const mode = db.pragma("journal_mode", { simple: true });
    expect(mode).toBe("wal");
  });
});

describe("state write-target namespace backstop", () => {
  it("writeState rejects a malformed namespace", () => {
    expect(() =>
      writeState(db, "maintenance/", "status", "must not be stored", []),
    ).toThrow(/write target/i);
  });

  it("patchState rejects a malformed namespace before reading a legacy row", () => {
    const timestamp = "2026-07-21T12:00:00.000Z";
    db.prepare(
      `INSERT INTO entries
         (id, namespace, key, entry_type, content, tags, agent_id, owner_principal_id, created_at, updated_at, classification)
       VALUES (?, ?, ?, 'state', ?, '[]', 'owner', 'owner', ?, ?, 'internal')`,
    ).run(
      "db-legacy-trailing-slash-state",
      "security/",
      "status",
      "legacy content",
      timestamp,
      timestamp,
    );

    expect(() =>
      patchState(db, "security/", "status", { content_append: "must not be appended" }),
    ).toThrow(/write target/i);
    const row = db.prepare("SELECT content FROM entries WHERE id = ?")
      .get("db-legacy-trailing-slash-state") as { content: string };
    expect(row.content).toBe("legacy content");
  });
});

describe("parsePragmaInt", () => {
  it("accepts a valid all-digit string and returns the number", () => {
    expect(parsePragmaInt("1024", "TEST_VAR")).toBe(1024);
    expect(parsePragmaInt("0", "TEST_VAR")).toBe(0);
  });

  it("rejects trailing junk (e.g. '1024junk') and returns undefined", () => {
    expect(parsePragmaInt("1024junk", "TEST_VAR")).toBeUndefined();
  });

  it("rejects exponent notation ('1e9') and returns undefined", () => {
    expect(parsePragmaInt("1e9", "TEST_VAR")).toBeUndefined();
  });

  it("rejects negative values when min=0 and returns undefined", () => {
    expect(parsePragmaInt("-1", "TEST_VAR")).toBeUndefined();
  });

  it("rejects empty string and returns undefined", () => {
    expect(parsePragmaInt("", "TEST_VAR")).toBeUndefined();
  });

  it("rejects whitespace-only value and returns undefined", () => {
    expect(parsePragmaInt("  ", "TEST_VAR")).toBeUndefined();
  });

  it("rejects values below explicit min and returns undefined", () => {
    expect(parsePragmaInt("0", "TEST_VAR", { min: 1 })).toBeUndefined();
    expect(parsePragmaInt("1", "TEST_VAR", { min: 1 })).toBe(1);
  });

  it("rejects all-digit strings that exceed Number.MAX_SAFE_INTEGER and returns undefined", () => {
    // "99999999999999999999" passes /^\d+$/ but Number("99999999999999999999") is not a safe integer.
    // This exercises the !Number.isSafeInteger(n) branch, which no other case reaches.
    expect(parsePragmaInt("99999999999999999999", "TEST_VAR")).toBeUndefined();
  });

  it("valid cache_size value applies the PRAGMA; junk value does NOT", () => {
    const goodDb = initDatabase(testDbPath("pragma-good.db"));
    try {
      // pragma was set via valid "1024" input (zero-appliance profile or direct env)
      // We test the pure helper, then check that a junk value would not be applied.
      const good = parsePragmaInt("2048", "MUNIN_SQLITE_CACHE_KIB", { min: 1 });
      expect(good).toBe(2048);
      goodDb.pragma(`cache_size = -${good}`);
      expect(goodDb.pragma("cache_size", { simple: true })).toBe(-2048);

      const bad = parsePragmaInt("2048junk", "MUNIN_SQLITE_CACHE_KIB", { min: 1 });
      expect(bad).toBeUndefined();
      // cache_size unchanged (still -2048, not altered by bad value)
      expect(goodDb.pragma("cache_size", { simple: true })).toBe(-2048);
    } finally {
      goodDb.close();
      for (const suffix of ["", "-wal", "-shm"]) {
        const p = testDbPath("pragma-good.db") + suffix;
        if (existsSync(p)) unlinkSync(p);
      }
    }
  });
});

describe("getTrackedStatuses ordering (#74)", () => {
  it("returns a total, connection-independent order when updated_at ties", () => {
    // Seed several tracked statuses, then force identical updated_at to
    // simulate same-millisecond bulk writes (test fixtures, seeds). Without a
    // total-order tie-break, two connections can return tied rows in different
    // order — the root cause of the runner-parity flake (#74).
    writeState(db, "projects/alpha", "status", "Active alpha.", ["active"]);
    writeState(db, "projects/bravo", "status", "Blocked bravo.", ["blocked"]);
    writeState(db, "clients/delta", "status", "Active delta.", ["active"]);
    writeState(db, "projects/charlie", "status", "Active charlie.", ["active"]);
    db.prepare(
      "UPDATE entries SET updated_at = '2026-01-01T00:00:00.000Z' WHERE key = 'status'",
    ).run();

    // Insertion order (rowid) is the documented tie-break.
    const expected = ["projects/alpha", "projects/bravo", "clients/delta", "projects/charlie"];

    // Stable across repeated calls AND across a fresh connection to the same DB.
    const first = getTrackedStatuses(db).map((r) => r.namespace);
    const second = getTrackedStatuses(db).map((r) => r.namespace);
    const other = initDatabase(TEST_DB_PATH);
    const third = getTrackedStatuses(other).map((r) => r.namespace);
    other.close();

    expect(first).toEqual(expected);
    expect(second).toEqual(expected);
    expect(third).toEqual(expected);
  });

  it("matches tracked namespace prefixes case-sensitively", () => {
    writeState(db, "Projects/MixedCase", "status", "Upper-case project root.", ["active"]);

    const namespaces = getTrackedStatuses(db).map((row) => row.namespace);

    expect(namespaces).not.toContain("Projects/MixedCase");
  });
});

describe("namespacePrefixSuccessor", () => {
  it("steps from U+D7FF to U+E000 without entering the surrogate block", () => {
    const boundary = `projects/boundary/${String.fromCodePoint(0xD7FF)}`;

    expect(namespacePrefixSuccessor(boundary)).toBe(`projects/boundary/${String.fromCodePoint(0xE000)}`);
  });
});

describe("writeState + readState", () => {
  it("creates a new state entry", () => {
    const result = writeState(db, "projects/test", "status", "All systems go", ["active"]);
    expect(result.status).toBe("created");
    expect(result.id).toBeTruthy();

    const entry = readState(db, "projects/test", "status");
    expect(entry).not.toBeNull();
    expect(entry!.content).toBe("All systems go");
    expect(JSON.parse(entry!.tags)).toEqual(["active", "classification:internal"]);
    expect(entry!.classification).toBe("internal");
    expect(entry!.entry_type).toBe("state");
  });

  it("updates an existing state entry (preserves id and created_at)", () => {
    const first = writeState(db, "projects/test", "status", "Version 1", []);
    expect(first.status).toBe("created");

    const second = writeState(db, "projects/test", "status", "Version 2", ["updated"]);
    expect(second.status).toBe("updated");
    expect(second.id).toBe(first.id);

    const entry = readState(db, "projects/test", "status");
    expect(entry!.content).toBe("Version 2");
    expect(JSON.parse(entry!.tags)).toEqual(["updated", "classification:internal"]);
    expect(entry!.classification).toBe("internal");
    expect(entry!.id).toBe(first.id);
  });

  it("advances the current-row validity boundary on same-millisecond overwrites", () => {
    const boundary = "2026-07-20T10:00:00.000Z";
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(boundary));
      writeState(db, "projects/test", "status", "Version 1", []);

      vi.setSystemTime(new Date(boundary));
      const updated = writeState(db, "projects/test", "status", "Version 2", []);
      expect(updated.status).toBe("updated");
      expect(updated.updated_at).toBe("2026-07-20T10:00:00.001Z");

      expect(readState(db, "projects/test", "status", boundary)).toBeNull();
      const current = readState(db, "projects/test", "status", "2026-07-20T10:00:00.001Z");
      expect(current?.content).toBe("Version 2");
      expect(current?.valid_from).toBe("2026-07-20T10:00:00.001Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("advances the current-row validity boundary on same-millisecond patches", () => {
    const boundary = "2026-07-20T10:00:00.000Z";
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(boundary));
      writeState(db, "projects/test", "notes", "line one", []);

      vi.setSystemTime(new Date(boundary));
      const patched = patchState(db, "projects/test", "notes", { content_append: "line two" });
      expect(patched.status).toBe("patched");

      expect(readState(db, "projects/test", "notes", boundary)).toBeNull();
      const current = readState(db, "projects/test", "notes", "2026-07-20T10:00:00.001Z");
      expect(current?.content).toContain("line two");
      expect(current?.updated_at).toBe("2026-07-20T10:00:00.001Z");
      expect(current?.valid_from).toBe("2026-07-20T10:00:00.001Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("serializes concurrent patches so boundaries strictly advance without dropping either append", async () => {
    const gateDir = mkdtempSync(join(tmpdir(), "munin-patch-race-"));
    const goPath = join(gateDir, "go");
    const readyPaths = [
      join(gateDir, "ready-a"),
      join(gateDir, "ready-b"),
    ];
    const fixturePath = fileURLToPath(
      new URL("fixtures/patch-state-writer.ts", import.meta.url),
    );
    const futureFloor = "2099-01-01T00:00:00.000Z";
    const expectedBoundary = "2099-01-01T00:00:00.002Z";

    writeState(db, "projects/patch-race", "notes", "line one", []);
    db.prepare(
      "UPDATE entries SET created_at = ?, updated_at = ?, valid_from = ? WHERE namespace = ? AND key = ?",
    ).run(futureFloor, futureFloor, futureFloor, "projects/patch-race", "notes");

    const runWriter = (appendText: string, readyPath: string) =>
      new Promise<ReturnType<typeof patchState>>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            "--import",
            "tsx",
            fixturePath,
            TEST_DB_PATH,
            goPath,
            readyPath,
            "projects/patch-race",
            "notes",
            appendText,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.once("error", reject);
        child.once("exit", (code) => {
          if (code !== 0) {
            reject(new Error(`patch writer ${appendText} exited ${code}: ${stderr}`));
            return;
          }
          resolve(JSON.parse(stdout.trim()) as ReturnType<typeof patchState>);
        });
      });

    try {
      const writers = readyPaths.map((readyPath, index) =>
        runWriter(index === 0 ? "writer-a" : "writer-b", readyPath),
      );
      for (let attempt = 0; attempt < 1_000; attempt++) {
        if (readyPaths.every((path) => existsSync(path))) break;
        await delay(10);
      }
      const allWritersReady = readyPaths.every((path) => existsSync(path));
      writeFileSync(goPath, "go", { mode: 0o600 });

      const results = await Promise.all(writers);
      expect(allWritersReady).toBe(true);
      expect(results).toEqual([
        expect.objectContaining({ status: "patched" }),
        expect.objectContaining({ status: "patched" }),
      ]);

      expect(readState(db, "projects/patch-race", "notes", "2099-01-01T00:00:00.001Z")).toBeNull();

      const current = readState(db, "projects/patch-race", "notes");
      expect(current?.updated_at).toBe(expectedBoundary);
      expect(current?.valid_from).toBe(expectedBoundary);

      const lines = current?.content.split("\n") ?? [];
      expect(lines[0]).toBe("line one");
      expect(lines.slice(1).sort()).toEqual(["writer-a", "writer-b"]);
    } finally {
      rmSync(gateDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("rejects a concurrent patch whose expected_updated_at went stale before it entered the transaction", async () => {
    const gateDir = mkdtempSync(join(tmpdir(), "munin-patch-cas-race-"));
    const goPath = join(gateDir, "go");
    const readyPaths = [
      join(gateDir, "ready-a"),
      join(gateDir, "ready-b"),
    ];
    const fixturePath = fileURLToPath(
      new URL("fixtures/patch-state-writer.ts", import.meta.url),
    );
    const futureFloor = "2099-02-01T00:00:00.000Z";
    const winnerBoundary = "2099-02-01T00:00:00.001Z";

    writeState(db, "projects/patch-race", "notes", "line one", []);
    db.prepare(
      "UPDATE entries SET created_at = ?, updated_at = ?, valid_from = ? WHERE namespace = ? AND key = ?",
    ).run(futureFloor, futureFloor, futureFloor, "projects/patch-race", "notes");

    const runWriter = (appendText: string, readyPath: string) =>
      new Promise<ReturnType<typeof patchState>>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            "--import",
            "tsx",
            fixturePath,
            TEST_DB_PATH,
            goPath,
            readyPath,
            "projects/patch-race",
            "notes",
            appendText,
            futureFloor,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.once("error", reject);
        child.once("exit", (code) => {
          if (code !== 0) {
            reject(new Error(`patch writer ${appendText} exited ${code}: ${stderr}`));
            return;
          }
          resolve(JSON.parse(stdout.trim()) as ReturnType<typeof patchState>);
        });
      });

    try {
      const writers = readyPaths.map((readyPath, index) =>
        runWriter(index === 0 ? "writer-a" : "writer-b", readyPath),
      );
      for (let attempt = 0; attempt < 1_000; attempt++) {
        if (readyPaths.every((path) => existsSync(path))) break;
        await delay(10);
      }
      const allWritersReady = readyPaths.every((path) => existsSync(path));
      writeFileSync(goPath, "go", { mode: 0o600 });

      const results = await Promise.all(writers);
      expect(allWritersReady).toBe(true);
      expect(results.map((result) => result.status).sort()).toEqual([
        "conflict",
        "patched",
      ]);

      const conflict = results.find((result) => result.status === "conflict");
      expect(conflict).toMatchObject({
        status: "conflict",
        current_updated_at: winnerBoundary,
      });

      const current = readState(db, "projects/patch-race", "notes");
      expect(current?.updated_at).toBe(winnerBoundary);
      expect(current?.valid_from).toBe(winnerBoundary);
      expect(current?.content.split("\n")).toHaveLength(2);
    } finally {
      rmSync(gateDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("creates only once when two independent writers race with create-if-absent", async () => {
    const gateDir = mkdtempSync(join(tmpdir(), "munin-create-if-absent-"));
    const goPath = join(gateDir, "go");
    const readyPaths = [
      join(gateDir, "ready-a"),
      join(gateDir, "ready-b"),
    ];

    const fixturePath = fileURLToPath(
      new URL("fixtures/create-if-absent-writer.ts", import.meta.url),
    );
    const runWriter = (label: string, readyPath: string) =>
      new Promise<ReturnType<typeof writeState>>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            "--import",
            "tsx",
            fixturePath,
            TEST_DB_PATH,
            goPath,
            readyPath,
            label,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.once("error", reject);
        child.once("exit", (code) => {
          if (code !== 0) {
            reject(new Error(`writer ${label} exited ${code}: ${stderr}`));
            return;
          }
          resolve(JSON.parse(stdout.trim()) as ReturnType<typeof writeState>);
        });
      });

    try {
      const writers = readyPaths.map((readyPath, index) =>
        runWriter(index === 0 ? "writer-a" : "writer-b", readyPath),
      );
      for (let attempt = 0; attempt < 1_000; attempt++) {
        if (readyPaths.every((path) => existsSync(path))) break;
        await delay(10);
      }
      const allWritersReady = readyPaths.every((path) => existsSync(path));
      // Release any writer that did become ready even when setup failed, so a
      // failed assertion cannot leave a child waiting and hang the test run.
      writeFileSync(goPath, "go", { mode: 0o600 });
      const results = await Promise.all(writers);
      expect(allWritersReady).toBe(true);
      expect(results.map((result) => result.status).sort()).toEqual([
        "conflict",
        "created",
      ]);
      const conflict = results.find((result) => result.status === "conflict");
      const created = results.find((result) => result.status === "created");
      expect(conflict).toMatchObject({
        status: "conflict",
        conflict_reason: "already_exists",
        current_updated_at: created?.updated_at,
      });

      const winner = readState(db, "feedback/tasks/race", "receipt-ledger");
      expect(winner?.content).toMatch(/^writer-[ab]$/);

      const retry = writeState(
        db,
        "feedback/tasks/race",
        "receipt-ledger",
        `${winner!.content}-plus-retry`,
        ["quality:receipt-v1"],
        "retry-writer",
        winner!.updated_at,
      );
      expect(retry.status).toBe("updated");
      expect(readState(db, "feedback/tasks/race", "receipt-ledger")?.content)
        .toBe(`${winner!.content}-plus-retry`);
    } finally {
      rmSync(gateDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("rejects combining DB create-if-absent with an expected version", () => {
    expect(() =>
      writeState(
        db,
        "feedback/tasks/ambiguous-db-call",
        "receipt-ledger",
        "receipt",
        [],
        "writer",
        "2026-07-19T12:00:00.000Z",
        undefined,
        { createIfAbsent: true },
      )
    ).toThrow(/mutually exclusive/);
    expect(readState(db, "feedback/tasks/ambiguous-db-call", "receipt-ledger"))
      .toBeNull();
  });

  it("returns null for non-existent entry", () => {
    const entry = readState(db, "projects/missing", "nope");
    expect(entry).toBeNull();
  });

  it("stores multiple entries in same namespace", () => {
    writeState(db, "projects/test", "status", "active", []);
    writeState(db, "projects/test", "architecture", "SQLite + FTS5", []);

    const status = readState(db, "projects/test", "status");
    const arch = readState(db, "projects/test", "architecture");
    expect(status!.content).toBe("active");
    expect(arch!.content).toBe("SQLite + FTS5");
  });

  it("writes audit log on create and update", () => {
    writeState(db, "projects/test", "status", "v1", []);
    writeState(db, "projects/test", "status", "v2", []);

    const audits = db
      .prepare("SELECT * FROM audit_log ORDER BY id")
      .all() as Array<{ action: string; detail: string | null }>;
    expect(audits).toHaveLength(2);
    expect(audits[0].action).toBe("write");
    expect(audits[1].action).toBe("update");
    expect(audits[1].detail).toMatch(/^updated \(\d+ → \d+ chars\)$/);
  });

  it("supports explicit classification above the namespace floor", () => {
    writeState(
      db,
      "projects/test",
      "status",
      "sensitive",
      ["active"],
      "default",
      undefined,
      undefined,
      { classification: "client-confidential" },
    );

    const entry = readState(db, "projects/test", "status");
    expect(entry?.classification).toBe("client-confidential");
    expect(JSON.parse(entry!.tags)).toContain("classification:client-confidential");
  });

  it("returns the settled stored classification without a provisional audit suffix (#263)", () => {
    const previousLibrarian = process.env.MUNIN_LIBRARIAN_ENABLED;
    process.env.MUNIN_LIBRARIAN_ENABLED = "true";
    try {
      const result = writeState(
        db,
        "projects/test",
        "status",
        "Settled classification",
        ["active"],
      ) as {
        status: string;
        id?: string;
        classification?: string;
      };

      expect(result).toMatchObject({
        status: "created",
        classification: "internal",
      });
      expect(result).not.toHaveProperty("classification_provisional");

      const stored = readState(db, "projects/test", "status");
      expect(stored?.classification).toBe("internal");

      const audit = db.prepare(
        "SELECT detail FROM audit_log WHERE entry_id = ?",
      ).get(result.id) as { detail: string };
      expect(audit.detail).not.toContain("classification_provisional");
    } finally {
      if (previousLibrarian === undefined) {
        delete process.env.MUNIN_LIBRARIAN_ENABLED;
      } else {
        process.env.MUNIN_LIBRARIAN_ENABLED = previousLibrarian;
      }
    }
  });

  it("defaults client namespaces to client-confidential", () => {
    writeState(db, "clients/acme", "notes", "hello", []);
    const entry = readState(db, "clients/acme", "notes");
    expect(entry?.classification).toBe("client-confidential");
    expect(JSON.parse(entry!.tags)).toContain("classification:client-confidential");
  });
});

describe("getById", () => {
  it("retrieves state entry by ID", () => {
    const { id } = writeState(db, "projects/test", "status", "content", []);
    const entry = getById(db, id!);
    expect(entry).not.toBeNull();
    expect(entry!.id).toBe(id);
    expect(entry!.content).toBe("content");
  });

  it("retrieves log entry by ID", () => {
    const { id } = appendLog(db, "projects/test", "something happened", []);
    const entry = getById(db, id);
    expect(entry).not.toBeNull();
    expect(entry!.id).toBe(id);
    expect(entry!.entry_type).toBe("log");
  });

  it("returns null for unknown ID", () => {
    expect(getById(db, "nonexistent-uuid")).toBeNull();
  });
});

describe("appendLog", () => {
  it("creates a log entry", () => {
    const result = appendLog(db, "projects/test", "Started the project", ["milestone"]);
    expect(result.id).toBeTruthy();
    expect(result.timestamp).toBeTruthy();

    const entry = getById(db, result.id);
    expect(entry!.entry_type).toBe("log");
    expect(entry!.key).toBeNull();
    expect(entry!.content).toBe("Started the project");
  });

  it("appends multiple log entries in order", () => {
    appendLog(db, "projects/test", "Event 1", []);
    appendLog(db, "projects/test", "Event 2", []);
    appendLog(db, "projects/test", "Event 3", []);

    const entries = db
      .prepare(
        "SELECT content FROM entries WHERE namespace = ? AND entry_type = 'log' ORDER BY rowid",
      )
      .all("projects/test") as Array<{ content: string }>;
    expect(entries.map((e) => e.content)).toEqual(["Event 1", "Event 2", "Event 3"]);
  });

  it("defaults log classification from the namespace floor", () => {
    const result = appendLog(db, "clients/acme", "Started the project", []);
    const entry = getById(db, result.id);
    expect(entry?.classification).toBe("client-confidential");
    expect(JSON.parse(entry!.tags)).toContain("classification:client-confidential");
  });
});

describe("commitment revision identity (#253)", () => {
  const trackedStep = (text: string) => ({
    sourceType: "tracked_next_step",
    fingerprint: `${CANONICAL_TRACKED_NEXT_STEP_FINGERPRINT_PREFIX}${text.toLowerCase()}`,
    text,
    dueAt: null,
    confidence: 0.8,
  });

  it("treats a reworded next step as the same commitment, not a completion plus a twin", () => {
    const { id } = writeState(db, "projects/test", "status", "## Next Steps\n- placeholder", ["active"]);

    syncCommitmentsForEntry(db, id!, [
      trackedStep("Produce the privacy-safe dogfood/TCO case study (#222)"),
    ]);
    const before = listCommitments(db, { namespace: "projects/test" });
    expect(before).toHaveLength(1);
    const originalId = before[0].id;

    // Same work item, reworded — exactly what happens when a status is edited.
    syncCommitmentsForEntry(db, id!, [
      trackedStep("Produce the privacy-safe dogfood and TCO case study (#222), including restore evidence"),
    ]);

    const after = listCommitments(db, { namespace: "projects/test" });
    expect(after).toHaveLength(1);
    expect(after[0].id).toBe(originalId);
    expect(after[0].status).toBe("open");
    expect(after[0].resolved_at).toBeNull();
    expect(after[0].text).toContain("restore evidence");
    // The bug this guards: live work reported as delivered.
    expect(after.some((row) => row.status === "done")).toBe(false);
  });

  it("does not reopen a completed canonical step when similar work appears later", () => {
    const { id } = writeState(db, "projects/test", "status", "## Next Steps\n- placeholder", ["active"]);

    syncCommitmentsForEntry(db, id!, [trackedStep("Publish the restore report (#222)")]);
    const originalId = listCommitments(db, { namespace: "projects/test" })[0].id;

    syncCommitmentsForEntry(db, id!, []);
    expect(listCommitments(db, { namespace: "projects/test" }))
      .toContainEqual(expect.objectContaining({ id: originalId, status: "done" }));

    syncCommitmentsForEntry(db, id!, [trackedStep("Publish the revised restore report (#222)")]);
    const after = listCommitments(db, { namespace: "projects/test" });
    expect(after).toHaveLength(2);
    expect(after).toContainEqual(expect.objectContaining({ id: originalId, status: "done" }));
    expect(after).toContainEqual(expect.objectContaining({
      status: "open",
      text: "Publish the revised restore report (#222)",
    }));
  });

  it("still resolves a next step that genuinely disappears", () => {
    const { id } = writeState(db, "projects/gone", "status", "## Next Steps\n- placeholder", ["active"]);

    syncCommitmentsForEntry(db, id!, [trackedStep("Ship the release notes")]);
    syncCommitmentsForEntry(db, id!, [trackedStep("Investigate an entirely unrelated telemetry regression")]);

    const rows = listCommitments(db, { namespace: "projects/gone" });
    const shipped = rows.find((row) => row.text === "Ship the release notes");
    expect(shipped?.status).toBe("done");
    expect(shipped?.resolved_at).not.toBeNull();
    expect(rows.filter((row) => row.status === "open")).toHaveLength(1);
  });

  it("never reports one commitment as both open and recently resolved", () => {
    const { id } = writeState(db, "projects/dual", "status", "## Next Steps\n- placeholder", ["active"]);

    syncCommitmentsForEntry(db, id!, [trackedStep("Run the second-principal household onboarding pilot (#5)")]);
    syncCommitmentsForEntry(db, id!, [trackedStep("Run the real second-principal household pilot (#5)")]);

    const rows = listCommitments(db, { namespace: "projects/dual" });
    const open = rows.filter((row) => row.status === "open");
    const done = rows.filter((row) => row.status === "done");
    expect(open).toHaveLength(1);
    expect(done).toHaveLength(0);
  });

  it("does not conflate distinct sequential steps that share an issue reference", () => {
    const { id } = writeState(db, "projects/shared-issue", "status", "## Next Steps\n- placeholder", ["active"]);
    syncCommitmentsForEntry(db, id!, [trackedStep("Write the incident recovery runbook for #222")]);
    syncCommitmentsForEntry(db, id!, [trackedStep("Run the production restore exercise for #222")]);

    const rows = listCommitments(db, { namespace: "projects/shared-issue" });
    expect(rows.find((row) => row.text.includes("recovery runbook"))?.status).toBe("done");
    expect(rows.find((row) => row.text.includes("production restore exercise"))?.status).toBe("open");
    expect(rows).toHaveLength(2);
  });

  it("leaves ambiguous multiple rewording candidates unpaired instead of guessing", () => {
    const { id } = writeState(db, "projects/ambiguous", "status", "## Next Steps\n- placeholder", ["active"]);
    syncCommitmentsForEntry(db, id!, [
      trackedStep("Draft the migration plan for the platform"),
      trackedStep("Draft the migration plan for the database"),
    ]);
    syncCommitmentsForEntry(db, id!, [trackedStep("Draft the migration plan for the service")]);

    const rows = listCommitments(db, { namespace: "projects/ambiguous" });
    expect(rows.filter((row) => row.status === "done")).toHaveLength(2);
    expect(rows.filter((row) => row.status === "open")).toHaveLength(1);
    expect(rows.find((row) => row.status === "open")?.text).toContain("service");
  });

  it("does not pair steps with different nonempty issue-reference sets", () => {
    const { id } = writeState(db, "projects/different-issues", "status", "## Next Steps\n- placeholder", ["active"]);
    syncCommitmentsForEntry(db, id!, [trackedStep("Draft the recovery plan for #222")]);
    syncCommitmentsForEntry(db, id!, [trackedStep("Draft the recovery plan for #223")]);

    const rows = listCommitments(db, { namespace: "projects/different-issues" });
    expect(rows.filter((row) => row.status === "done")).toHaveLength(1);
    expect(rows.filter((row) => row.status === "open")).toHaveLength(1);
  });

  it("does not pair explicit dated revisions when the orphan and fresh due dates conflict", () => {
    const pairs = pairRevisedCommitments(
      [{
        id: "orphan",
        source_type: "explicit_dated_commitment",
        text: "We will publish the follow-up memo by 2026-09-20.",
        due_at: "2026-09-20T23:59:59.000Z",
      }],
      [{
        sourceType: "explicit_dated_commitment",
        fingerprint: "explicit_dated_commitment:publish-follow-up-memo",
        text: "We will publish the follow-up memo by 2026-09-21.",
        dueAt: "2026-09-21T23:59:59.000Z",
        confidence: 0.7,
      }],
    );

    expect(pairs.size).toBe(0);
  });

  it("uses the orphan due date to disambiguate contained future clauses in a legacy whole-segment row", () => {
    const publishDue = "2026-09-20T23:59:59.000Z";
    const closureDue = "2026-09-21T23:59:59.000Z";
    const orphanText =
      "Yesterday we verified the backup restore on 2026-08-01, and will publish the follow-up memo by 2026-09-20, then we will file the closure summary by 2026-09-21.";
    const pairs = pairRevisedCommitments(
      [{
        id: "orphan",
        source_type: "explicit_dated_commitment",
        text: orphanText,
        due_at: publishDue,
      }],
      [
        {
          sourceType: "explicit_dated_commitment",
          fingerprint: "explicit_dated_commitment:publish-follow-up-memo",
          text: "We will publish the follow-up memo by 2026-09-20.",
          dueAt: publishDue,
          confidence: 0.7,
        },
        {
          sourceType: "explicit_dated_commitment",
          fingerprint: "explicit_dated_commitment:file-closure-summary",
          text: "We will file the closure summary by 2026-09-21.",
          dueAt: closureDue,
          confidence: 0.7,
        },
      ],
    );

    expect(pairs.get("orphan")?.text).toBe("We will publish the follow-up memo by 2026-09-20.");
  });
});

describe("commitment classification lifecycle", () => {
  it("applies explicit statuses and the recent-done cutoff before pagination", () => {
    const namespace = "projects/commitment-status-predicate";
    const insert = db.prepare(
      `INSERT INTO commitments
         (id, namespace, source_entry_id, source_type, source_fingerprint, text, due_at, status, confidence, created_at, updated_at, resolved_at)
       VALUES (?, ?, ?, 'explicit_commitment', ?, ?, ?, ?, 0.9, ?, ?, ?)`,
    );
    const seed = (
      id: string,
      status: "open" | "done" | "cancelled",
      dueAt: string | null,
      resolvedAt: string | null,
    ) => {
      const source = appendLog(db, namespace, `Source for ${id}`, []);
      insert.run(
        id,
        namespace,
        source.id,
        `seeded:${id}`,
        id,
        dueAt,
        status,
        source.timestamp,
        source.timestamp,
        resolvedAt,
      );
    };

    seed("cancelled", "cancelled", "2026-01-01T23:59:59.000Z", "2026-07-31T12:00:00.000Z");
    seed("old-done", "done", "2026-01-02T23:59:59.000Z", "2026-06-01T12:00:00.000Z");
    seed("open", "open", "2099-12-31T23:59:59.000Z", null);
    seed("recent-done", "done", null, "2026-07-31T12:00:00.000Z");

    const recentView = listCommitments(db, {
      namespace,
      statuses: ["open", "done"],
      recentlyDoneSince: "2026-07-18T00:00:00.000Z",
      limit: 2,
    });
    expect(recentView.map((row) => row.id)).toEqual(["open", "recent-done"]);

    expect(listCommitments(db, {
      namespace,
      includeResolved: false,
      statuses: ["done"],
    }).map((row) => row.id)).toEqual(["old-done", "recent-done"]);
  });

  it("propagates source classification and scrubs client-restricted derivatives", () => {
    const { id } = appendLog(
      db,
      "projects/test",
      "Need to send update by 2026-04-10.",
      [],
      "default",
      { classification: "client-confidential" },
    );

    syncCommitmentsForEntry(db, id, [{
      sourceType: "explicit_dated_commitment",
      fingerprint: "due:2026-04-10",
      text: "Need to send update by 2026-04-10.",
      dueAt: "2026-04-10T23:59:59.000Z",
      confidence: 0.9,
    }]);

    let rows = listCommitments(db, { namespace: "projects/test" });
    expect(rows).toHaveLength(1);
    expect(rows[0].source_classification).toBe("client-confidential");

    writeState(
      db,
      "projects/test",
      "notes",
      "restricted source",
      [],
      "default",
      undefined,
      undefined,
      { classification: "client-restricted" },
    );

    const source = readState(db, "projects/test", "notes");
    syncCommitmentsForEntry(db, source!.id, [{
      sourceType: "explicit_dated_commitment",
      fingerprint: "restricted",
      text: "Restricted commitment",
      dueAt: "2026-04-11T23:59:59.000Z",
      confidence: 0.8,
    }]);

    rows = listCommitments(db, { namespace: "projects/test" });
    expect(rows).toHaveLength(1);
    expect(rows[0].source_entry_id).toBe(id);
  });

  it("scrubs existing derivatives when their current source becomes client-restricted", () => {
    const { id } = appendLog(
      db,
      "projects/reclassified-restricted-commitment",
      "Will remove the restricted derivative by 2099-06-04.",
      [],
      "default",
      { classification: "client-confidential" },
    );
    syncCommitmentsForEntry(db, id, [{
      sourceType: "explicit_dated_commitment",
      fingerprint: "reclassified-restricted",
      text: "Will remove the restricted derivative by 2099-06-04.",
      dueAt: "2099-06-04T23:59:59.000Z",
      confidence: 0.8,
    }]);

    db.prepare("UPDATE entries SET classification = ? WHERE id = ?")
      .run("client-restricted", id);
    syncCommitmentsForEntry(db, id, []);

    expect(db.prepare(
      "SELECT COUNT(*) AS count FROM commitments WHERE source_entry_id = ?",
    ).get(id)).toEqual({ count: 0 });
  });

  it("uses live source classification when a cached derivative is stale", () => {
    const { id } = appendLog(
      db,
      "projects/live-classification",
      "We will publish the report by 2099-06-01.",
      [],
      "default",
      { classification: "internal" },
    );
    syncCommitmentsForEntry(db, id, [{
      sourceType: "explicit_dated_commitment",
      fingerprint: "live-classification-report",
      text: "We will publish the report by 2099-06-01.",
      dueAt: "2099-06-01T23:59:59.000Z",
      confidence: 0.9,
    }]);

    db.prepare("UPDATE entries SET classification = ? WHERE id = ?")
      .run("client-confidential", id);

    expect(listCommitments(db, { namespace: "projects/live-classification" })).toContainEqual(
      expect.objectContaining({ source_classification: "client-confidential" }),
    );
  });

  it("preserves the stricter cached classification when a tracked step disappears", () => {
    const namespace = "projects/missing-confidential-commitment";
    const text = "Send the confidential client brief by 2099-06-01.";
    const source = appendLog(
      db,
      namespace,
      `Current work with ${text}`,
      [],
      "default",
      { classification: "client-confidential" },
    );
    syncCommitmentsForEntry(db, source.id, [{
      sourceType: "tracked_next_step",
      fingerprint: `${CANONICAL_TRACKED_NEXT_STEP_FINGERPRINT_PREFIX}confidential-brief`,
      text,
      dueAt: "2099-06-01T23:59:59.000Z",
      confidence: 0.9,
    }]);

    db.prepare("UPDATE entries SET classification = ? WHERE id = ?")
      .run("internal", source.id);
    syncCommitmentsForEntry(db, source.id, []);

    const stored = db.prepare(
      "SELECT status, source_classification FROM commitments WHERE source_entry_id = ?",
    ).get(source.id) as { status: string; source_classification: string };
    expect(stored).toEqual({ status: "done", source_classification: "client-confidential" });
    expect(listCommitments(db, { namespace })).toContainEqual(expect.objectContaining({
      text,
      source_classification: "client-confidential",
    }));
    expect(listCommitments(db, {
      namespace,
      classificationCeiling: "internal",
    })).toHaveLength(0);
  });

  it("lowers cached classification only after same-fingerprint rederivation", () => {
    const namespace = "projects/same-fingerprint-rederivation";
    const source = appendLog(
      db,
      namespace,
      "Will publish the report by 2099-06-02.",
      [],
      "default",
      { classification: "client-confidential" },
    );
    const derived = {
      sourceType: "explicit_dated_commitment",
      fingerprint: "same-fingerprint-report",
      text: "Will publish the report by 2099-06-02.",
      dueAt: "2099-06-02T23:59:59.000Z",
      confidence: 0.9,
    };
    syncCommitmentsForEntry(db, source.id, [derived]);

    db.prepare("UPDATE entries SET classification = ? WHERE id = ?")
      .run("internal", source.id);
    syncCommitmentsForEntry(db, source.id, [derived]);

    expect(listCommitments(db, { namespace })).toContainEqual(expect.objectContaining({
      text: derived.text,
      status: "open",
      source_classification: "internal",
    }));
  });

  it("lowers semantic updates and reactivations only when their text is rederived", () => {
    const semanticNamespace = "projects/semantic-commitment-rederivation";
    const semanticSource = appendLog(
      db,
      semanticNamespace,
      "Original obligation",
      [],
      "default",
      { classification: "client-confidential" },
    );
    syncCommitmentsForEntry(db, semanticSource.id, [{
      sourceType: "explicit_commitment",
      fingerprint: "semantic-obligation",
      text: "Original obligation",
      dueAt: null,
      confidence: 0.8,
    }]);
    db.prepare("UPDATE entries SET classification = ? WHERE id = ?")
      .run("internal", semanticSource.id);
    syncCommitmentsForEntry(db, semanticSource.id, [{
      sourceType: "explicit_commitment",
      fingerprint: "semantic-obligation",
      text: "Updated obligation",
      dueAt: null,
      confidence: 0.8,
    }]);
    expect(listCommitments(db, { namespace: semanticNamespace })).toContainEqual(expect.objectContaining({
      text: "Updated obligation",
      status: "open",
      source_classification: "internal",
    }));

    const reactivationNamespace = "projects/reactivated-commitment";
    const reactivationSource = appendLog(
      db,
      reactivationNamespace,
      "Will reopen the obligation by 2099-06-03.",
      [],
      "default",
      { classification: "client-confidential" },
    );
    const reactivated = {
      sourceType: "explicit_dated_commitment",
      fingerprint: "reactivated-obligation",
      text: "Will reopen the obligation by 2099-06-03.",
      dueAt: "2099-06-03T23:59:59.000Z",
      confidence: 0.8,
    };
    syncCommitmentsForEntry(db, reactivationSource.id, [reactivated]);
    db.prepare("UPDATE entries SET classification = ? WHERE id = ?")
      .run("internal", reactivationSource.id);
    syncCommitmentsForEntry(db, reactivationSource.id, []);
    expect(listCommitments(db, { namespace: reactivationNamespace })).toContainEqual(expect.objectContaining({
      status: "cancelled",
      source_classification: "client-confidential",
    }));

    syncCommitmentsForEntry(db, reactivationSource.id, [reactivated]);
    expect(listCommitments(db, { namespace: reactivationNamespace })).toContainEqual(expect.objectContaining({
      text: reactivated.text,
      status: "open",
      source_classification: "internal",
    }));
  });

  it("lowers a paired revision classification only for the rederived successor", () => {
    const namespace = "projects/revision-classification";
    const source = appendLog(
      db,
      namespace,
      "Original privacy review next step",
      [],
      "default",
      { classification: "client-confidential" },
    );
    const original = {
      sourceType: "tracked_next_step",
      fingerprint: `${CANONICAL_TRACKED_NEXT_STEP_FINGERPRINT_PREFIX}original-privacy-review-274`,
      text: "Publish the privacy review for #274",
      dueAt: null,
      confidence: 0.8,
    };
    const revision = {
      sourceType: "tracked_next_step",
      fingerprint: `${CANONICAL_TRACKED_NEXT_STEP_FINGERPRINT_PREFIX}revised-privacy-review-274`,
      text: "Publish the privacy review report for #274",
      dueAt: null,
      confidence: 0.8,
    };
    syncCommitmentsForEntry(db, source.id, [original]);
    const originalId = listCommitments(db, { namespace })[0].id;

    db.prepare("UPDATE entries SET classification = ? WHERE id = ?")
      .run("internal", source.id);
    syncCommitmentsForEntry(db, source.id, [revision]);

    expect(listCommitments(db, { namespace })).toEqual([
      expect.objectContaining({
        id: originalId,
        text: revision.text,
        status: "open",
        source_classification: "internal",
      }),
    ]);
  });

  it("preserves cached classification when supersession cancels a commitment", () => {
    const namespace = "projects/supersession-classification";
    const source = writeState(
      db,
      namespace,
      "status",
      "Original status",
      [],
      "default",
      undefined,
      undefined,
      { classification: "client-confidential" },
    );
    syncCommitmentsForEntry(db, source.id!, [{
      sourceType: "explicit_commitment",
      fingerprint: "superseded-commitment",
      text: "Original confidential obligation",
      dueAt: null,
      confidence: 0.8,
    }]);

    db.prepare("UPDATE entries SET classification = ? WHERE id = ?")
      .run("internal", source.id);
    const current = getById(db, source.id!)!;
    expect(supersedeState(
      db,
      namespace,
      "status",
      source.id!,
      "Replacement status",
      [],
      "default",
      current.updated_at,
      current.valid_from,
      undefined,
      { classification: "internal" },
    ).status).toBe("superseded");

    expect(db.prepare(
      "SELECT status, source_classification FROM commitments WHERE source_entry_id = ?",
    ).get(source.id)).toEqual({
      status: "cancelled",
      source_classification: "client-confidential",
    });
  });

  it("fails closed for null and invalid legacy classifications", () => {
    const namespace = "projects/legacy-commitment-classification";
    const source = appendLog(db, namespace, "Legacy commitment source", []);
    syncCommitmentsForEntry(db, source.id, [{
      sourceType: "explicit_commitment",
      fingerprint: "legacy-classification",
      text: "Legacy commitment",
      dueAt: null,
      confidence: 0.8,
    }]);

    db.prepare("UPDATE commitments SET source_classification = NULL WHERE source_entry_id = ?")
      .run(source.id);
    expect(listCommitments(db, { namespace })).toContainEqual(expect.objectContaining({
      source_classification: "client-restricted",
    }));
    expect(listCommitments(db, {
      namespace,
      classificationCeiling: "client-confidential",
    })).toHaveLength(0);

    db.exec("PRAGMA ignore_check_constraints = ON");
    db.prepare("UPDATE commitments SET source_classification = ? WHERE source_entry_id = ?")
      .run("legacy-invalid", source.id);
    db.exec("PRAGMA ignore_check_constraints = OFF");
    expect(listCommitments(db, { namespace })).toContainEqual(expect.objectContaining({
      source_classification: "client-restricted",
    }));
    expect(listCommitments(db, {
      namespace,
      classificationCeiling: "client-confidential",
    })).toHaveLength(0);

    db.prepare("UPDATE commitments SET source_classification = 'public' WHERE source_entry_id = ?")
      .run(source.id);
    db.exec("PRAGMA ignore_check_constraints = ON");
    db.prepare("UPDATE entries SET classification = ? WHERE id = ?")
      .run("legacy-invalid-source", source.id);
    db.exec("PRAGMA ignore_check_constraints = OFF");
    expect(listCommitments(db, { namespace })).toContainEqual(expect.objectContaining({
      source_classification: "client-restricted",
    }));
    expect(listCommitments(db, {
      namespace,
      classificationCeiling: "client-confidential",
    })).toHaveLength(0);
  });

  it("applies the effective stricter classification before the page limit", () => {
    const namespace = "projects/effective-classification-page-cap";
    const hidden = appendLog(
      db,
      namespace,
      "Hidden historical commitment source",
      [],
      "default",
      { classification: "client-confidential" },
    );
    syncCommitmentsForEntry(db, hidden.id, [{
      sourceType: "explicit_dated_commitment",
      fingerprint: "hidden-historical",
      text: "Hidden historical commitment",
      dueAt: "2099-01-01T23:59:59.000Z",
      confidence: 0.8,
    }]);
    db.prepare("UPDATE entries SET classification = ? WHERE id = ?")
      .run("internal", hidden.id);

    const visible = appendLog(
      db,
      namespace,
      "Visible current commitment source",
      [],
      "default",
      { classification: "public", classificationOverride: true },
    );
    syncCommitmentsForEntry(db, visible.id, [{
      sourceType: "explicit_dated_commitment",
      fingerprint: "visible-current",
      text: "Visible current commitment",
      dueAt: "2099-02-01T23:59:59.000Z",
      confidence: 0.8,
    }]);

    expect(listCommitments(db, {
      namespace,
      classificationCeiling: "internal",
      limit: 1,
    })).toEqual([
      expect.objectContaining({
        text: "Visible current commitment",
        source_classification: "public",
      }),
    ]);
  });

  it("preserves exact, prefix, and subtree namespace semantics for commitment pages", () => {
    const parent = appendLog(db, "projects/commitment-scope", "Parent commitment source", []);
    syncCommitmentsForEntry(db, parent.id, [{
      sourceType: "explicit_commitment",
      fingerprint: "commitment-scope-parent",
      text: "Parent commitment",
      dueAt: null,
      confidence: 0.8,
    }]);
    const child = appendLog(db, "projects/commitment-scope/child", "Child commitment source", []);
    syncCommitmentsForEntry(db, child.id, [{
      sourceType: "explicit_commitment",
      fingerprint: "commitment-scope-child",
      text: "Child commitment",
      dueAt: null,
      confidence: 0.8,
    }]);

    expect(listCommitments(db, { namespace: "projects/commitment-scope" }).map((row) => row.text))
      .toEqual(["Parent commitment"]);
    expect(listCommitments(db, { namespace: "projects/commitment-scope/" }).map((row) => row.text))
      .toEqual(["Child commitment"]);
    expect(listCommitments(db, {
      namespace: "projects/commitment-scope",
      namespaceMode: "subtree",
    }).map((row) => row.text).sort()).toEqual(["Child commitment", "Parent commitment"]);
  });

  it("keeps a first stale-source derivation from gaining confidence on unchanged reconciliation", () => {
    const { id } = appendLog(
      db,
      "projects/stale-first-derivation",
      "Will draft the Summary notes by 2099-06-01.",
      [],
    );
    const semanticRevision = new Date(Date.now() - 70 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare("UPDATE entries SET created_at = ?, updated_at = ? WHERE id = ?")
      .run(semanticRevision, semanticRevision, id);
    const derived = {
      sourceType: "explicit_dated_commitment",
      fingerprint: "explicit_dated_commitment:summary-notes",
      text: "Will draft the Summary notes by 2099-06-01.",
      dueAt: "2099-06-01T23:59:59.000Z",
      confidence: computeCommitmentConfidence(
        "explicit_dated_commitment",
        semanticRevision,
        true,
        "Will draft the Summary notes by 2099-06-01.",
      ),
    };

    syncCommitmentsForEntry(db, id, [derived]);
    const first = listCommitments(db, { namespace: "projects/stale-first-derivation" })[0];
    expect(first.confidence).toBeCloseTo(0.43, 5);
    expect(first.updated_at).toBe(semanticRevision);

    syncCommitmentsForEntry(db, id, [derived]);
    const second = listCommitments(db, { namespace: "projects/stale-first-derivation" })[0];
    expect(second.confidence).toBe(first.confidence);
  });

  it("does not raise legacy low confidence from a recently bumped semantic basis", () => {
    const { id } = appendLog(
      db,
      "projects/legacy-inflated-basis",
      "Will draft the Summary notes by 2099-06-01.",
      [],
    );
    const derived = {
      sourceType: "explicit_dated_commitment",
      fingerprint: "explicit_dated_commitment:legacy-summary-notes",
      text: "Will draft the Summary notes by 2099-06-01.",
      dueAt: "2099-06-01T23:59:59.000Z",
      confidence: 0.78,
    };
    syncCommitmentsForEntry(db, id, [derived]);
    db.prepare("UPDATE commitments SET confidence = ?, updated_at = ? WHERE source_entry_id = ?")
      .run(0.43, new Date().toISOString(), id);

    syncCommitmentsForEntry(db, id, [derived]);

    const preserved = listCommitments(db, { namespace: "projects/legacy-inflated-basis" })[0];
    expect(preserved.confidence).toBe(0.43);
  });

  it("leaves confidence unchanged when the stored semantic basis is malformed", () => {
    const { id } = appendLog(
      db,
      "projects/malformed-commitment-basis",
      "Will draft the Summary notes by 2099-06-01.",
      [],
    );
    const derived = {
      sourceType: "explicit_dated_commitment",
      fingerprint: "explicit_dated_commitment:malformed-summary-notes",
      text: "Will draft the Summary notes by 2099-06-01.",
      dueAt: "2099-06-01T23:59:59.000Z",
      confidence: 0.78,
    };
    syncCommitmentsForEntry(db, id, [derived]);
    db.prepare("UPDATE commitments SET confidence = ?, updated_at = ? WHERE source_entry_id = ?")
      .run(0.43, "not-a-timestamp", id);

    expect(() => syncCommitmentsForEntry(db, id, [derived])).not.toThrow();

    const preserved = listCommitments(db, { namespace: "projects/malformed-commitment-basis" })[0];
    expect(preserved.confidence).toBe(0.43);
  });
});

describe("queryEntries (FTS5)", () => {
  beforeEach(() => {
    writeState(db, "projects/hugin-munin", "architecture", "SQLite with FTS5 for full-text search", ["architecture", "decision"]);
    writeState(db, "projects/hugin-munin", "status", "In development, targeting Raspberry Pi 5", ["active"]);
    writeState(db, "projects/gille-website", "tech-stack", "Astro and Tailwind CSS", ["decision"]);
    appendLog(db, "projects/hugin-munin", "Decided on SQLite over alternatives", ["decision"]);
  });

  it("finds entries by content keyword", () => {
    const results = queryEntries(db, { query: "SQLite" });
    expect(results.length).toBeGreaterThanOrEqual(2);
  });

  it("filters by namespace", () => {
    const results = queryEntries(db, { query: "SQLite", namespace: "projects/hugin-munin" });
    expect(results.every((r) => r.namespace === "projects/hugin-munin")).toBe(true);
  });

  it("treats a bare namespace as a subtree filter", () => {
    writeState(db, "projects/hugin-munin/sub", "child-note", "Child namespace decision", ["decision"]);

    const results = queryEntries(db, { query: "Child", namespace: "projects/hugin-munin" });

    expect(results.map((r) => r.namespace)).toContain("projects/hugin-munin/sub");
    expect(results.every((r) => r.namespace === "projects/hugin-munin" || r.namespace.startsWith("projects/hugin-munin/"))).toBe(true);
  });

  it("finds emoji descendants under a bare subtree namespace filter", () => {
    writeState(db, "projects/emoji", "status", "emoji search parent", ["active"]);
    writeState(db, "projects/emoji-child-temp", "status", "emoji search child", ["active"]);
    writeState(db, "projects/emoji-grandchild-temp", "status", "emoji search grandchild", ["active"]);
    db.prepare("UPDATE entries SET namespace = ? WHERE namespace = ? AND key = ?").run(
      "projects/emoji/😀",
      "projects/emoji-child-temp",
      "status",
    );
    db.prepare("UPDATE entries SET namespace = ? WHERE namespace = ? AND key = ?").run(
      "projects/emoji/😀/deep",
      "projects/emoji-grandchild-temp",
      "status",
    );

    const results = queryEntries(db, { query: "emoji", namespace: "projects/emoji" });

    expect(results.map((r) => r.namespace).sort()).toEqual([
      "projects/emoji",
      "projects/emoji/😀",
      "projects/emoji/😀/deep",
    ]);
  });

  it("filters by namespace prefix", () => {
    const results = queryEntries(db, { query: "decision", namespace: "projects/" });
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.every((r) => r.namespace.startsWith("projects/"))).toBe(true);
  });

  it("filters by entry type", () => {
    const results = queryEntries(db, { query: "SQLite", entryType: "log" });
    expect(results.every((r) => r.entry_type === "log")).toBe(true);
  });

  it("filters by tags", () => {
    const results = queryEntries(db, { query: "SQLite OR Astro", tags: ["decision"] });
    for (const r of results) {
      const tags = JSON.parse(r.tags) as string[];
      expect(tags).toContain("decision");
    }
  });

  it("respects limit", () => {
    const results = queryEntries(db, { query: "SQLite OR Raspberry OR Astro", limit: 2 });
    expect(results.length).toBeLessThanOrEqual(2);
  });

  it("caps the exported lexical helper at the public 50-result contract", () => {
    for (let index = 0; index < 51; index += 1) {
      writeState(
        db,
        `projects/public-lexical-cap-${index}`,
        "status",
        "public lexical cap fixture",
        [],
      );
    }

    const results = queryEntriesLexicalScored(db, {
      query: "public lexical cap fixture",
      limit: 1_000,
      includeExpired: true,
    });

    expect(results).toHaveLength(50);
  });

  it("handles hyphenated terms without FTS5 syntax errors (#1)", () => {
    writeState(db, "projects/hugin-munin", "tools", "Uses better-sqlite3 and nano-banana", ["tools"]);
    const results = queryEntries(db, { query: "nano-banana" });
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results[0].content).toContain("nano-banana");
  });

  it("handles colons in query terms without FTS5 column filter errors", () => {
    writeState(db, "projects/test", "note", "Check localhost:3000 for dev server", []);
    const results = queryEntries(db, { query: "localhost:3000" });
    expect(results.length).toBeGreaterThanOrEqual(1);
  });

  it("passes through explicitly quoted FTS5 phrases", () => {
    const results = queryEntries(db, { query: '"full-text search"' });
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results[0].content).toContain("full-text search");
  });

  it("matches accented tokens against unaccented queries and vice versa (#40)", () => {
    writeState(db, "decisions/jarvis-architecture", "overview", "Mímir is the wise councillor in Norse mythology.", ["decision"]);
    writeState(db, "decisions/jarvis-architecture", "plain", "Mimir appears in many sagas.", ["decision"]);

    const accentedHits = queryEntries(db, { query: "Mimir" });
    const accentedContents = accentedHits.map((r) => r.content);
    expect(accentedContents.some((c) => c.includes("Mímir"))).toBe(true);
    expect(accentedContents.some((c) => c.includes("Mimir"))).toBe(true);

    const plainHits = queryEntries(db, { query: "Mímir" });
    const plainContents = plainHits.map((r) => r.content);
    expect(plainContents.some((c) => c.includes("Mímir"))).toBe(true);
    expect(plainContents.some((c) => c.includes("Mimir"))).toBe(true);
  });

  it("matches camelCase tokens against separated-word queries (#42)", () => {
    writeState(
      db,
      "projects/test",
      "tools",
      "Used the WebFetch tool to scrape the page",
      ["tools"],
    );

    const camelHits = queryEntries(db, { query: "WebFetch" });
    expect(camelHits.some((r) => r.content.includes("WebFetch"))).toBe(true);

    const separatedHits = queryEntries(db, { query: "web fetch" });
    expect(separatedHits.some((r) => r.content.includes("WebFetch"))).toBe(true);

    const lowerHits = queryEntries(db, { query: "fetch" });
    expect(lowerHits.some((r) => r.content.includes("WebFetch"))).toBe(true);
  });

  it("matches slash- and digit-separated tokens like 90/10 (#42)", () => {
    // Regression guard: unicode61 tokenizes both the indexed content and the
    // query phrase identically (`90/10` -> adjacent tokens `90`, `10`), so the
    // ratio survives as a searchable phrase. No query-side expansion needed —
    // this locks in that the slash case keeps working. The camelCase half is
    // covered by the tests above (migration v17 / munin_split_tokens).
    writeState(
      db,
      "projects/test",
      "ratios",
      "The split was 90/10 in favor of recall; a separate 80/20 rule applies",
      ["notes"],
    );

    // Bare, quoted-phrase, and space-separated forms all find the 90/10 entry.
    for (const q of ["90/10", '"90/10"', "90 10"]) {
      expect(
        queryEntries(db, { query: q }).some((r) => r.content.includes("90/10")),
        `query ${JSON.stringify(q)} should match content containing 90/10`,
      ).toBe(true);
    }

    // A different ratio in the same entry is independently findable.
    expect(
      queryEntries(db, { query: "80/20" }).some((r) => r.content.includes("80/20")),
    ).toBe(true);

    // And an absent ratio does not match (no over-eager false positive).
    expect(
      queryEntries(db, { query: "90/11" }).some((r) => r.content.includes("90/10")),
    ).toBe(false);
  });

  it("matches PascalCase identifiers and acronym boundaries (#42)", () => {
    writeState(
      db,
      "projects/test",
      "patterns",
      "XMLParser handles parseXML and IOError events",
      ["code"],
    );

    expect(
      queryEntries(db, { query: "XML parser" }).some((r) =>
        r.content.includes("XMLParser"),
      ),
    ).toBe(true);

    expect(
      queryEntries(db, { query: "parse XML" }).some((r) =>
        r.content.includes("parseXML"),
      ),
    ).toBe(true);

    expect(
      queryEntries(db, { query: "io error" }).some((r) =>
        r.content.includes("IOError"),
      ),
    ).toBe(true);
  });
});

describe("listNamespaces", () => {
  it("returns empty array when no entries", () => {
    expect(listNamespaces(db)).toEqual([]);
  });

  it("returns namespace counts", () => {
    writeState(db, "projects/a", "status", "active", []);
    writeState(db, "projects/a", "arch", "monolith", []);
    appendLog(db, "projects/a", "started", []);
    writeState(db, "people/owner", "prefs", "vim", []);

    const ns = listNamespaces(db);
    expect(ns).toHaveLength(2);

    const projA = ns.find((n) => n.namespace === "projects/a");
    expect(projA!.state_count).toBe(2);
    expect(projA!.log_count).toBe(1);

    const people = ns.find((n) => n.namespace === "people/owner");
    expect(people!.state_count).toBe(1);
    expect(people!.log_count).toBe(0);
  });

  it("returns last_activity_at per namespace", () => {
    writeState(db, "projects/a", "status", "active", []);
    writeState(db, "projects/b", "status", "active", []);

    const ns = listNamespaces(db);
    const projA = ns.find((n) => n.namespace === "projects/a");
    const projB = ns.find((n) => n.namespace === "projects/b");

    expect(projA!.last_activity_at).toBeDefined();
    expect(projB!.last_activity_at).toBeDefined();
    // Timestamps are ISO 8601
    expect(projA!.last_activity_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("last_activity_at reflects most recent write", () => {
    writeState(db, "projects/a", "status", "v1", []);
    const ns1 = listNamespaces(db);
    const t1 = ns1.find((n) => n.namespace === "projects/a")!.last_activity_at;

    // Update the entry — last_activity_at should advance
    writeState(db, "projects/a", "status", "v2", []);
    const ns2 = listNamespaces(db);
    const t2 = ns2.find((n) => n.namespace === "projects/a")!.last_activity_at;

    expect(t2 >= t1).toBe(true);
  });

  it("last_activity_at includes log entries", () => {
    writeState(db, "projects/a", "status", "active", []);
    const ns1 = listNamespaces(db);
    const t1 = ns1.find((n) => n.namespace === "projects/a")!.last_activity_at;

    appendLog(db, "projects/a", "something happened", []);
    const ns2 = listNamespaces(db);
    const t2 = ns2.find((n) => n.namespace === "projects/a")!.last_activity_at;

    expect(t2 >= t1).toBe(true);
  });
});

describe("getCompletedTaskNamespaces", () => {
  it("returns empty set when no tasks exist", () => {
    expect(getCompletedTaskNamespaces(db).size).toBe(0);
  });

  it("returns completed task namespaces", () => {
    writeState(db, "tasks/20260327-test-a", "status", "done", ["completed"]);
    writeState(db, "tasks/20260327-test-b", "status", "done", ["failed"]);
    writeState(db, "tasks/20260327-test-c", "status", "running", ["pending"]);

    const completed = getCompletedTaskNamespaces(db);
    expect(completed.has("tasks/20260327-test-a")).toBe(true);
    expect(completed.has("tasks/20260327-test-b")).toBe(true);
    expect(completed.has("tasks/20260327-test-c")).toBe(false);
  });

  it("excludes tasks/admin and tasks/_heartbeat", () => {
    writeState(db, "tasks/admin", "status", "index", ["completed"]);
    writeState(db, "tasks/_heartbeat", "last", "ok", ["completed"]);
    writeState(db, "tasks/20260327-real", "status", "done", ["completed"]);

    const completed = getCompletedTaskNamespaces(db);
    expect(completed.has("tasks/admin")).toBe(false);
    expect(completed.has("tasks/_heartbeat")).toBe(false);
    expect(completed.has("tasks/20260327-real")).toBe(true);
  });

  it("does not match non-tasks namespaces", () => {
    writeState(db, "projects/foo", "status", "done", ["completed"]);
    writeState(db, "tasks/20260327-bar", "status", "done", ["completed"]);

    const completed = getCompletedTaskNamespaces(db);
    expect(completed.has("projects/foo")).toBe(false);
    expect(completed.has("tasks/20260327-bar")).toBe(true);
  });

  it("only matches status key", () => {
    writeState(db, "tasks/20260327-x", "result", "DONE", ["completed"]);
    // No status key with completed tag
    const completed = getCompletedTaskNamespaces(db);
    expect(completed.has("tasks/20260327-x")).toBe(false);

    // Now add the status key
    writeState(db, "tasks/20260327-x", "status", "done", ["completed"]);
    const completed2 = getCompletedTaskNamespaces(db);
    expect(completed2.has("tasks/20260327-x")).toBe(true);
  });
});

describe("listNamespaceContents", () => {
  it("returns state entries and log summary", () => {
    writeState(db, "projects/test", "status", "active", ["active"]);
    writeState(db, "projects/test", "architecture", "microservices", []);
    appendLog(db, "projects/test", "Day 1", []);
    appendLog(db, "projects/test", "Day 2", []);

    const { stateEntries, logSummary } = listNamespaceContents(db, "projects/test");
    expect(stateEntries).toHaveLength(2);
    expect(stateEntries.map((e) => e.key).sort()).toEqual(["architecture", "status"]);
    expect(logSummary.log_count).toBe(2);
    expect(logSummary.earliest).toBeTruthy();
    expect(logSummary.latest).toBeTruthy();
  });

  it("handles empty namespace", () => {
    const { stateEntries, logSummary } = listNamespaceContents(db, "empty/ns");
    expect(stateEntries).toEqual([]);
    expect(logSummary.log_count).toBe(0);
    expect(logSummary.recent).toEqual([]);
  });

  it("includes recent log previews ordered by newest first", () => {
    appendLog(db, "projects/test", "First log", ["milestone"]);
    appendLog(db, "projects/test", "Second log", []);
    appendLog(db, "projects/test", "Third log", ["decision"]);

    const { logSummary } = listNamespaceContents(db, "projects/test");
    expect(logSummary.log_count).toBe(3);
    expect(logSummary.recent).toHaveLength(3);
    expect(logSummary.recent[0].content_preview).toBe("Third log");
    expect(logSummary.recent[1].content_preview).toBe("Second log");
    expect(logSummary.recent[2].content_preview).toBe("First log");
    expect(logSummary.recent[0].id).toBeTruthy();
    expect(logSummary.recent[0].created_at).toBeTruthy();
  });

  it("limits recent log previews to 5", () => {
    for (let i = 0; i < 8; i++) {
      appendLog(db, "projects/test", `Event ${i}`, []);
    }

    const { logSummary } = listNamespaceContents(db, "projects/test");
    expect(logSummary.log_count).toBe(8);
    expect(logSummary.recent).toHaveLength(5);
  });

  it("truncates long log content in preview", () => {
    const longContent = "A".repeat(500);
    appendLog(db, "projects/test", longContent, []);

    const { logSummary } = listNamespaceContents(db, "projects/test");
    expect(logSummary.recent[0].content_preview.length).toBe(200);
  });
});

describe("previewDelete + executeDelete", () => {
  it("previews single key deletion", () => {
    writeState(db, "projects/test", "status", "active", []);
    const preview = previewDelete(db, "projects/test", "status");
    expect(preview.stateCount).toBe(1);
    expect(preview.logCount).toBe(0);
    expect(preview.keys).toEqual(["status"]);
  });

  it("previews namespace deletion", () => {
    writeState(db, "projects/test", "status", "active", []);
    writeState(db, "projects/test", "arch", "mono", []);
    appendLog(db, "projects/test", "event 1", []);

    const preview = previewDelete(db, "projects/test");
    expect(preview.stateCount).toBe(2);
    expect(preview.logCount).toBe(1);
  });

  it("counts and fingerprints every correction revision a key delete removes (#281)", () => {
    writeState(db, "projects/fp", "corrected", "original", []);
    const original = readState(db, "projects/fp", "corrected")!;
    const corrected = supersedeState(
      db, "projects/fp", "corrected", original.id, "corrected", [], "default",
      original.updated_at, original.valid_from, undefined,
    );
    expect(corrected.status).toBe("superseded");

    const preview = previewDelete(db, "projects/fp", "corrected");
    expect(preview).toMatchObject({ stateCount: 2, currentStateCount: 1, historicalStateCount: 1 });

    // The historical row is just as destructive a target as current truth.
    // Hold its timestamp fixed to prove the full-row digest, not the clock,
    // blocks a confirmation that no longer matches the preview.
    db.prepare("UPDATE entries SET tags = '[\"changed-history\"]' WHERE id = ?").run(original.id);
    expect(() => executeDelete(db, "projects/fp", "corrected", "default", false, preview.fingerprint))
      .toThrow(DeletePreviewStaleError);
    expect(readState(db, "projects/fp", "corrected")?.content).toBe("corrected");
  });

  // The delete-token fingerprint must notice any caller-visible mutation, not
  // only a content rewrite. updated_at has millisecond resolution, so these
  // tests mutate a single column directly and hold updated_at fixed — the exact
  // situation a same-millisecond patch produces in production (#266).
  describe("fingerprint covers every mutable field (#266)", () => {
    const mutations: Array<[string, string]> = [
      ["tags", "UPDATE entries SET tags = '[\"decision\"]' WHERE namespace = ? AND key = ?"],
      ["content", "UPDATE entries SET content = 'rewritten' WHERE namespace = ? AND key = ?"],
      ["classification", "UPDATE entries SET classification = 'client-confidential' WHERE namespace = ? AND key = ?"],
      ["valid_until", "UPDATE entries SET valid_until = '2030-01-01T00:00:00.000Z' WHERE namespace = ? AND key = ?"],
    ];

    for (const [field, sql] of mutations) {
      it(`changes when ${field} changes with updated_at held fixed`, () => {
        writeState(db, "projects/fp", "target", "original", ["research"]);
        const before = previewDelete(db, "projects/fp", "target");
        const beforeUpdatedAt = readState(db, "projects/fp", "target")!.updated_at;

        db.prepare(sql).run("projects/fp", "target");
        // Prove the clock cannot be doing the work for us.
        expect(readState(db, "projects/fp", "target")!.updated_at).toBe(beforeUpdatedAt);

        const after = previewDelete(db, "projects/fp", "target");
        expect(after.fingerprint).not.toBe(before.fingerprint);
      });
    }

    it("is stable when nothing changes", () => {
      writeState(db, "projects/fp", "target", "original", ["research"]);
      expect(previewDelete(db, "projects/fp", "target").fingerprint).toBe(
        previewDelete(db, "projects/fp", "target").fingerprint,
      );
    });

    it("refuses the delete inside the transaction when the fingerprint is stale", () => {
      writeState(db, "projects/fp", "target", "original", []);
      const stale = previewDelete(db, "projects/fp", "target").fingerprint;
      db.prepare("UPDATE entries SET content = 'rewritten' WHERE namespace = ? AND key = ?").run("projects/fp", "target");

      expect(() =>
        executeDelete(db, "projects/fp", "target", "default", false, stale),
      ).toThrow(DeletePreviewStaleError);
      // Nothing was deleted: the guard runs inside the delete transaction.
      expect(readState(db, "projects/fp", "target")).not.toBeNull();
    });

    it("proceeds when the fingerprint still matches", () => {
      writeState(db, "projects/fp", "target", "original", []);
      const fresh = previewDelete(db, "projects/fp", "target").fingerprint;
      expect(executeDelete(db, "projects/fp", "target", "default", false, fresh)).toBe(1);
      expect(readState(db, "projects/fp", "target")).toBeNull();
    });
  });

  it("executes single key deletion", () => {
    writeState(db, "projects/test", "status", "active", []);
    writeState(db, "projects/test", "arch", "mono", []);

    const count = executeDelete(db, "projects/test", "status");
    expect(count).toBe(1);

    expect(readState(db, "projects/test", "status")).toBeNull();
    expect(readState(db, "projects/test", "arch")).not.toBeNull();
  });

  it("executes namespace deletion", () => {
    writeState(db, "projects/test", "status", "active", []);
    appendLog(db, "projects/test", "event", []);

    const count = executeDelete(db, "projects/test");
    expect(count).toBe(2);

    const ns = listNamespaces(db);
    expect(ns.find((n) => n.namespace === "projects/test")).toBeUndefined();
  });

  it("writes audit log on delete", () => {
    writeState(db, "projects/test", "status", "active", []);
    executeDelete(db, "projects/test", "status");

    const audits = db
      .prepare("SELECT action FROM audit_log ORDER BY id")
      .all() as Array<{ action: string }>;
    expect(audits.at(-1)!.action).toBe("delete");
  });
});

describe("getOtherKeysInNamespace", () => {
  it("returns other keys excluding specified one", () => {
    writeState(db, "projects/test", "status", "a", []);
    writeState(db, "projects/test", "arch", "b", []);
    writeState(db, "projects/test", "config", "c", []);

    const keys = getOtherKeysInNamespace(db, "projects/test", "status");
    expect(keys).toEqual(["arch", "config"]);
  });

  it("returns all keys when no exclusion", () => {
    writeState(db, "projects/test", "status", "a", []);
    writeState(db, "projects/test", "arch", "b", []);

    const keys = getOtherKeysInNamespace(db, "projects/test");
    expect(keys).toEqual(["arch", "status"]);
  });
});

describe("rebuildFTS", () => {
  it("rebuilds FTS index without error", () => {
    writeState(db, "projects/test", "status", "searchable content", []);
    expect(() => rebuildFTS(db)).not.toThrow();

    // Verify search still works after rebuild
    const results = queryEntries(db, { query: "searchable" });
    expect(results.length).toBe(1);
  });

  it("preserves split-token (camelCase) matches across rebuild (#42)", () => {
    writeState(
      db,
      "projects/test",
      "tools",
      "Used the WebFetch tool to scrape",
      ["tools"],
    );
    expect(
      queryEntries(db, { query: "web fetch" }).some((r) =>
        r.content.includes("WebFetch"),
      ),
    ).toBe(true);

    rebuildFTS(db);

    expect(
      queryEntries(db, { query: "web fetch" }).some((r) =>
        r.content.includes("WebFetch"),
      ),
    ).toBe(true);
  });

  it("excludes ledger-backed managed payloads while preserving ordinary split-token rows", () => {
    const now = new Date().toISOString();
    writeState(db, "projects/fts-rebuild", "ordinary", "OrdinaryWebFetch target remains searchable", []);
    const managed = appendLog(db, "projects/fts-rebuild", "managedrebuildsentinel", [], "agent:producer");
    db.prepare("UPDATE entries SET tags = ? WHERE id = ?")
      .run(JSON.stringify(["code-health:evidence-v1"]), managed.id);
    db.prepare(`INSERT INTO code_health_records
      (principal_id, record_id, namespace, entry_id, payload_hash, expires_at)
      VALUES ('agent:producer', ?, 'projects/fts-rebuild', ?, 'payload-hash', '2099-01-01T00:00:00.000Z')`)
      .run("ref:managed-ft-rebuild", managed.id);

    rebuildFTS(db);
    const find = (term: string) => db.prepare(
      "SELECT rowid FROM entries_fts WHERE entries_fts MATCH ?",
    ).all(`"${term}"`);
    expect(find("managedrebuildsentinel")).toHaveLength(0);
    expect(find("web fetch")).toHaveLength(1);

    db.prepare("DELETE FROM entries WHERE id = ?").run(managed.id);
    expect(find("managedrebuildsentinel")).toHaveLength(0);
    // The index repair is content-only; it does not rewrite ordinary rows.
    expect(find("web fetch")).toHaveLength(1);

    // Simulate an older index containing a managed term, then verify expiry
    // cleanup remains safe after a rebuild has established the new boundary.
    const expiring = appendLog(db, "projects/fts-rebuild", "managedexpiry sentinel", [], "agent:producer");
    db.prepare("UPDATE entries SET tags = ? WHERE id = ?")
      .run(JSON.stringify(["code-health:evidence-v1"]), expiring.id);
    db.prepare(`INSERT INTO code_health_records
      (principal_id, record_id, namespace, entry_id, payload_hash, expires_at)
      VALUES ('agent:producer', ?, 'projects/fts-rebuild', ?, 'payload-hash-2', ?)`)
      .run("ref:managed-ft-expiry", expiring.id, now);
    rebuildFTS(db);
    expect(find("managedexpiry")).toHaveLength(0);
    expect(pruneCodeHealthRecords(db, new Date(Date.now() + 1000).toISOString())).toBe(1);
    expect(find("managedexpiry")).toHaveLength(0);
    expect(find("web fetch")).toHaveLength(1);
  });
});

describe("embedding_status on entries", () => {
  it("new entries get embedding_status = 'pending'", () => {
    const { id } = writeState(db, "projects/test", "status", "test content", []);
    const entry = db
      .prepare("SELECT embedding_status, embedding_model FROM entries WHERE id = ?")
      .get(id) as { embedding_status: string; embedding_model: string | null };
    expect(entry.embedding_status).toBe("pending");
    expect(entry.embedding_model).toBeNull();
  });

  it("updates reset embedding_status to pending", () => {
    const { id } = writeState(db, "projects/test", "status", "v1", []);
    db.prepare("UPDATE entries SET embedding_status = 'generated', embedding_model = 'test' WHERE id = ?").run(id);

    writeState(db, "projects/test", "status", "v2", []);

    const entry = db
      .prepare("SELECT embedding_status, embedding_model FROM entries WHERE id = ?")
      .get(id) as { embedding_status: string; embedding_model: string | null };
    expect(entry.embedding_status).toBe("pending");
    expect(entry.embedding_model).toBeNull();
  });

  it("log entries get embedding_status = 'pending'", () => {
    const { id } = appendLog(db, "projects/test", "some event", []);
    const entry = db
      .prepare("SELECT embedding_status FROM entries WHERE id = ?")
      .get(id) as { embedding_status: string };
    expect(entry.embedding_status).toBe("pending");
  });
});

describe("edge cases", () => {
  it("handles unicode content", () => {
    writeState(db, "projects/test", "status", "Projektet är aktivt och fungerar bra 🚀", []);
    const entry = readState(db, "projects/test", "status");
    expect(entry!.content).toBe("Projektet är aktivt och fungerar bra 🚀");
  });

  it("handles very long content", () => {
    const longContent = "A".repeat(50000);
    writeState(db, "projects/test", "big-entry", longContent, []);
    const entry = readState(db, "projects/test", "big-entry");
    expect(entry!.content.length).toBe(50000);
  });

  it("CHECK constraint rejects state entry without key", () => {
    expect(() => {
      db.prepare(
        `INSERT INTO entries (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at)
         VALUES ('test-id', 'ns', NULL, 'state', 'content', '[]', 'default', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
      ).run();
    }).toThrow();
  });

  it("CHECK constraint rejects log entry with key", () => {
    expect(() => {
      db.prepare(
        `INSERT INTO entries (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at)
         VALUES ('test-id', 'ns', 'somekey', 'log', 'content', '[]', 'default', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
      ).run();
    }).toThrow();
  });

  it("CHECK constraint rejects invalid tags JSON", () => {
    expect(() => {
      db.prepare(
        `INSERT INTO entries (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at)
         VALUES ('test-id', 'ns', 'k', 'state', 'content', 'not-json', 'default', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
      ).run();
    }).toThrow();
  });

  it("CHECK constraint rejects non-array JSON tags", () => {
    expect(() => {
      db.prepare(
        `INSERT INTO entries (id, namespace, key, entry_type, content, tags, agent_id, created_at, updated_at)
         VALUES ('test-id', 'ns', 'k', 'state', 'content', '{"a":1}', 'default', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
      ).run();
    }).toThrow();
  });
});

describe("getToolCallAggregates p95_response_size_bytes", () => {
  function insertOldRow(toolName: string, sizeBytes: number | null, daysAgo: number) {
    // logToolCall hardcodes nowUTC(); for cutoff tests we need backdated rows,
    // so write directly through the same prepared statement shape.
    const ts = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
    db.prepare(
      `INSERT INTO tool_calls (id, timestamp, session_id, principal_id, tool_name, success, error_type, response_size_bytes, duration_ms)
       VALUES (?, ?, NULL, NULL, ?, 1, NULL, ?, NULL)`,
    ).run(`old-${Math.random()}`, ts, toolName, sizeBytes);
  }

  it("returns no rows when no tool calls exist", () => {
    expect(getToolCallAggregates(db, 7)).toEqual([]);
  });

  it("single row: p95 equals that row's size", () => {
    logToolCall(db, { toolName: "memory_read", success: true, responseSizeBytes: 42 });
    const row = getToolCallAggregates(db, 7).find((r) => r.tool_name === "memory_read")!;
    expect(row).toBeDefined();
    expect(row.total_calls).toBe(1);
    expect(row.p95_response_size_bytes).toBe(42);
  });

  it("two rows: p95 is the larger (ceil(0.95*2)-1 = 1)", () => {
    logToolCall(db, { toolName: "memory_read", success: true, responseSizeBytes: 10 });
    logToolCall(db, { toolName: "memory_read", success: true, responseSizeBytes: 90 });
    const row = getToolCallAggregates(db, 7).find((r) => r.tool_name === "memory_read")!;
    expect(row.p95_response_size_bytes).toBe(90);
  });

  it("1..100 shuffled: p95 is exactly 95 (distinguishes p95 from max)", () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    // Fisher–Yates with deterministic seed-ish shuffle isn't necessary; insert order
    // doesn't matter because the function sorts. But shuffle anyway to be defensive.
    for (let i = values.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [values[i], values[j]] = [values[j], values[i]];
    }
    for (const v of values) {
      logToolCall(db, { toolName: "memory_query", success: true, responseSizeBytes: v });
    }
    const row = getToolCallAggregates(db, 7).find((r) => r.tool_name === "memory_query")!;
    expect(row.total_calls).toBe(100);
    expect(row.p95_response_size_bytes).toBe(95);
  });

  it("null sizes are excluded; p95 computed over non-null subset", () => {
    logToolCall(db, { toolName: "memory_write", success: true, responseSizeBytes: 10 });
    logToolCall(db, { toolName: "memory_write", success: true, responseSizeBytes: 20 });
    logToolCall(db, { toolName: "memory_write", success: true }); // null size
    logToolCall(db, { toolName: "memory_write", success: true }); // null size
    logToolCall(db, { toolName: "memory_write", success: true, responseSizeBytes: 30 });
    const row = getToolCallAggregates(db, 7).find((r) => r.tool_name === "memory_write")!;
    expect(row.total_calls).toBe(5);
    // sorted non-null: [10,20,30]; p95 idx = ceil(0.95*3)-1 = 2 → 30
    expect(row.p95_response_size_bytes).toBe(30);
  });

  it("all-null group: row present, p95 is null", () => {
    logToolCall(db, { toolName: "memory_list", success: true }); // no size
    logToolCall(db, { toolName: "memory_list", success: true });
    const row = getToolCallAggregates(db, 7).find((r) => r.tool_name === "memory_list")!;
    expect(row).toBeDefined();
    expect(row.total_calls).toBe(2);
    expect(row.p95_response_size_bytes).toBeNull();
  });

  it("multi-tool: p95 isolated per tool", () => {
    for (let i = 1; i <= 100; i++) {
      logToolCall(db, { toolName: "tool_a", success: true, responseSizeBytes: i });
    }
    logToolCall(db, { toolName: "tool_b", success: true, responseSizeBytes: 500 });
    logToolCall(db, { toolName: "tool_b", success: true, responseSizeBytes: 600 });
    const rows = getToolCallAggregates(db, 7);
    const a = rows.find((r) => r.tool_name === "tool_a")!;
    const b = rows.find((r) => r.tool_name === "tool_b")!;
    expect(a.p95_response_size_bytes).toBe(95);
    expect(b.p95_response_size_bytes).toBe(600);
  });

  it("cutoff parity: old rows outside the window affect neither p95 nor total_calls", () => {
    // Recent: small distribution
    logToolCall(db, { toolName: "memory_read", success: true, responseSizeBytes: 10 });
    logToolCall(db, { toolName: "memory_read", success: true, responseSizeBytes: 20 });
    logToolCall(db, { toolName: "memory_read", success: true, responseSizeBytes: 30 });
    // Old (40 days ago): one huge value that would dominate p95 if not filtered
    insertOldRow("memory_read", 999_999_999, 40);

    const row = getToolCallAggregates(db, 7).find((r) => r.tool_name === "memory_read")!;
    expect(row.total_calls).toBe(3);
    // sorted recent: [10,20,30]; p95 idx = 2 → 30
    expect(row.p95_response_size_bytes).toBe(30);
  });

  it("shape regression: row has exact expected keys", () => {
    logToolCall(db, { toolName: "memory_read", success: true, responseSizeBytes: 1 });
    const row = getToolCallAggregates(db, 7)[0];
    expect(Object.keys(row).sort()).toEqual([
      "avg_duration_ms",
      "error_count",
      "p95_response_size_bytes",
      "tool_name",
      "total_calls",
    ]);
  });

  it("bounds telemetry to the deterministic most-recent sample and reports truncation (#242)", () => {
    const insertAt = (
      id: string,
      timestamp: string,
      toolName: string,
      success: boolean,
      sizeBytes: number,
      durationMs: number,
    ) => {
      db.prepare(
        `INSERT INTO tool_calls (
           id, timestamp, session_id, principal_id, tool_name, success,
           error_type, response_size_bytes, duration_ms
         ) VALUES (?, ?, NULL, NULL, ?, ?, NULL, ?, ?)`,
      ).run(id, timestamp, toolName, success ? 1 : 0, sizeBytes, durationMs);
    };

    const now = Date.now();
    insertAt("oldest", new Date(now - 4_000).toISOString(), "excluded_tool", true, 999, 999);
    insertAt("recent-1", new Date(now - 3_000).toISOString(), "memory_read", true, 10, 10);
    insertAt("recent-2", new Date(now - 2_000).toISOString(), "memory_read", false, 20, 20);
    insertAt("newest", new Date(now - 1_000).toISOString(), "memory_write", true, 30, 30);

    const snapshot = getToolCallTelemetrySnapshot(db, 7, 3);

    expect(snapshot.telemetry_meta).toEqual({
      window_days: 7,
      sampling: "most_recent",
      sample_limit: 3,
      sampled_calls: 3,
      truncated: true,
    });
    expect(snapshot.telemetry.map((row) => row.tool_name)).toEqual([
      "memory_read",
      "memory_write",
    ]);
    expect(snapshot.telemetry.find((row) => row.tool_name === "excluded_tool")).toBeUndefined();
    expect(snapshot.telemetry.find((row) => row.tool_name === "memory_read")).toMatchObject({
      total_calls: 2,
      error_count: 1,
      avg_duration_ms: 15,
      p95_response_size_bytes: 20,
    });
  });
});

describe("queryEntriesByFilter (no FTS)", () => {
  function rewriteNamespace(oldNamespace: string, key: string, nextNamespace: string) {
    db.prepare("UPDATE entries SET namespace = ? WHERE namespace = ? AND key = ?").run(nextNamespace, oldNamespace, key);
  }

  beforeEach(() => {
    writeState(db, "projects/a", "status", "active project alpha", ["active"]);
    writeState(db, "projects/a", "notes", "some notes", ["decision"]);
    writeState(db, "projects/b", "status", "blocked beta", ["blocked"]);
    appendLog(db, "projects/a", "log entry one", ["milestone"]);
    writeState(db, "clients/acme", "status", "client status", ["active"]);
  });

  it("returns all entries when no filters given", () => {
    const results = queryEntriesByFilter(db, {});
    expect(results.length).toBeGreaterThanOrEqual(5);
  });

  it("filters by exact namespace", () => {
    const results = queryEntriesByFilter(db, { namespace: "projects/a" });
    expect(results.every((r) => r.namespace === "projects/a")).toBe(true);
    expect(results.length).toBe(3); // status, notes, log
  });

  it("treats a bare namespace as a subtree filter", () => {
    writeState(db, "projects/a/sub", "status", "nested child", ["active"]);

    const results = queryEntriesByFilter(db, { namespace: "projects/a" });

    expect(results.map((r) => r.namespace)).toContain("projects/a/sub");
    expect(results.every((r) => r.namespace === "projects/a" || r.namespace.startsWith("projects/a/"))).toBe(true);
  });

  it("filters by namespace prefix (trailing slash)", () => {
    const results = queryEntriesByFilter(db, { namespace: "projects/" });
    expect(results.every((r) => r.namespace.startsWith("projects/"))).toBe(true);
    expect(results.length).toBe(4); // projects/a and projects/b entries
  });

  it("treats a trailing slash as descendant-only, excluding the exact namespace", () => {
    writeState(db, "projects/a/sub", "status", "nested child", ["active"]);

    const results = queryEntriesByFilter(db, { namespace: "projects/a/" });

    expect(results.map((r) => r.namespace)).toEqual(["projects/a/sub"]);
  });

  it("matches bare subtree filters case-sensitively", () => {
    writeState(db, "Projects/Case", "status", "mixed case parent", ["active"]);
    writeState(db, "Projects/Case/Sub", "status", "mixed case child", ["active"]);
    writeState(db, "projects/case/sub", "status", "lower case child", ["active"]);

    const results = queryEntriesByFilter(db, { namespace: "Projects/Case" });

    expect(results.map((r) => r.namespace).sort()).toEqual(["Projects/Case", "Projects/Case/Sub"]);
  });

  it("treats an empty namespace filter as no filter", () => {
    const unfiltered = queryEntriesByFilter(db, {});
    const empty = queryEntriesByFilter(db, { namespace: "" });

    expect(empty.map((r) => r.id).sort()).toEqual(unfiltered.map((r) => r.id).sort());
  });

  it("supports explicit exact bare-namespace filters", () => {
    writeState(db, "projects/a/sub", "status", "nested child", ["active"]);

    const results = queryEntriesByFilter(db, {
      namespace: "projects/a",
      namespaceMode: "exact",
    });

    expect(results.every((r) => r.namespace === "projects/a")).toBe(true);
    expect(results.map((r) => r.namespace)).not.toContain("projects/a/sub");
  });

  it("keeps supplementary-plane descendants inside a bare subtree filter", () => {
    writeState(db, "projects/emoji", "status", "emoji parent", ["active"]);
    writeState(db, "projects/emoji-child-temp", "status", "emoji child", ["active"]);
    writeState(db, "projects/emoji-grandchild-temp", "status", "emoji grandchild", ["active"]);
    writeState(db, "projects/emoji-sibling-temp", "status", "other emoji sibling", ["active"]);
    writeState(db, "projects/emoji-outside-temp", "status", "outside subtree", ["active"]);
    rewriteNamespace("projects/emoji-child-temp", "status", "projects/emoji/😀");
    rewriteNamespace("projects/emoji-grandchild-temp", "status", "projects/emoji/😀/deep");
    rewriteNamespace("projects/emoji-sibling-temp", "status", "projects/emoji/😁");
    rewriteNamespace("projects/emoji-outside-temp", "status", "projects/emojiish/😀");

    const results = queryEntriesByFilter(db, { namespace: "projects/emoji" });

    expect(results.map((r) => r.namespace).sort()).toEqual([
      "projects/emoji",
      "projects/emoji/😀",
      "projects/emoji/😀/deep",
      "projects/emoji/😁",
    ]);
  });

  it("keeps supplementary-plane descendants inside a trailing-slash prefix filter", () => {
    writeState(db, "projects/emoji-child-temp", "status", "emoji child", ["active"]);
    writeState(db, "projects/emoji-grandchild-temp", "status", "emoji grandchild", ["active"]);
    writeState(db, "projects/emoji-outside-temp", "status", "outside subtree", ["active"]);
    rewriteNamespace("projects/emoji-child-temp", "status", "projects/emoji/😀");
    rewriteNamespace("projects/emoji-grandchild-temp", "status", "projects/emoji/😀/deep");
    rewriteNamespace("projects/emoji-outside-temp", "status", "projects/emojiish/😀");

    const results = queryEntriesByFilter(db, { namespace: "projects/emoji/" });

    expect(results.map((r) => r.namespace).sort()).toEqual([
      "projects/emoji/😀",
      "projects/emoji/😀/deep",
    ]);
  });

  it("does not widen a U+D7FF subtree range when SQLite replaces a lone surrogate", () => {
    const boundary = `projects/boundary/${String.fromCodePoint(0xD7FF)}`;
    const afterBoundary = `projects/boundary/${String.fromCodePoint(0xE000)}`;
    const loneSurrogateChild = `projects/boundary/${String.fromCharCode(0xD800)}/deep`;
    writeState(db, "projects/boundary-parent-temp", "status", "boundary parent", ["active"]);
    writeState(db, "projects/boundary-child-temp", "status", "boundary child", ["active"]);
    writeState(db, "projects/boundary-after-temp", "status", "after boundary", ["active"]);
    writeState(db, "projects/boundary-surrogate-temp", "surrogate", "surrogate child", ["active"]);
    rewriteNamespace("projects/boundary-parent-temp", "status", boundary);
    rewriteNamespace("projects/boundary-child-temp", "status", `${boundary}/deep`);
    rewriteNamespace("projects/boundary-after-temp", "status", `${afterBoundary}/deep`);
    rewriteNamespace("projects/boundary-surrogate-temp", "surrogate", loneSurrogateChild);

    const storedSurrogate = db
      .prepare("SELECT namespace FROM entries WHERE key = 'surrogate'")
      .get() as { namespace: string };
    const results = queryEntriesByFilter(db, { namespace: boundary });

    expect(storedSurrogate.namespace).toMatch(/^projects\/boundary\/\uFFFD+\/deep$/u);
    expect(results.map((r) => r.namespace).sort()).toEqual([
      boundary,
      `${boundary}/deep`,
    ]);
  });

  it("treats slash-root-like namespace filters literally", () => {
    writeState(db, "legacy/rooted", "status", "legacy rooted row", ["active"]);
    rewriteNamespace("legacy/rooted", "status", "/legacy/rooted");

    const results = queryEntriesByFilter(db, { namespace: "/" });

    expect(results.map((r) => r.namespace)).toEqual(["/legacy/rooted"]);
  });

  it("treats percent and underscore literally in the shared SQL helper for already-stored rows", () => {
    writeState(db, "legacy/pct-temp", "status", "legacy percent parent", ["active"]);
    writeState(db, "legacy/pct-temp/sub", "status", "legacy percent child", ["active"]);
    writeState(db, "legacy/us-temp", "status", "legacy underscore parent", ["active"]);
    writeState(db, "legacy/us-temp/sub", "status", "legacy underscore child", ["active"]);
    writeState(db, "legacy/pctXtemp/sub", "status", "wrong percent sibling", ["active"]);
    writeState(db, "legacy/usXtemp/sub", "status", "wrong underscore sibling", ["active"]);
    rewriteNamespace("legacy/pct-temp", "status", "legacy/p%ct");
    rewriteNamespace("legacy/pct-temp/sub", "status", "legacy/p%ct/sub");
    rewriteNamespace("legacy/us-temp", "status", "legacy/u_score");
    rewriteNamespace("legacy/us-temp/sub", "status", "legacy/u_score/sub");
    rewriteNamespace("legacy/pctXtemp/sub", "status", "legacy/pXct/sub");
    rewriteNamespace("legacy/usXtemp/sub", "status", "legacy/uXscore/sub");

    const percentResults = queryEntriesByFilter(db, { namespace: "legacy/p%ct" });
    const underscoreResults = queryEntriesByFilter(db, { namespace: "legacy/u_score" });

    expect(percentResults.map((r) => r.namespace).sort()).toEqual(["legacy/p%ct", "legacy/p%ct/sub"]);
    expect(underscoreResults.map((r) => r.namespace).sort()).toEqual(["legacy/u_score", "legacy/u_score/sub"]);
  });

  it("uses namespace equality-plus-range predicates for bare-subtree browse queries", () => {
    const statement = buildQueryEntriesByFilterStatement({ namespace: "projects/a" });
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`)
      .all(...statement.params) as Array<{ detail: string }>;

    // Additive columns can change which equivalent namespace-leading index
    // SQLite selects; preserve the equality-plus-range SEARCH contract.
    const namespaceSearches = plan.map(({ detail }) => detail.replace(
      /idx_entries_(?:temporal|ns_classification)/,
      "namespace_index",
    ));
    expect(namespaceSearches).toEqual(expect.arrayContaining([
      "SEARCH entries USING INDEX namespace_index (namespace=?)",
      "SEARCH entries USING INDEX namespace_index (namespace>? AND namespace<?)",
    ]));
  });

  it("keeps lexical subtree queries on the FTS-plus-rowid plan", () => {
    const statement = buildQueryEntriesLexicalStatement({
      query: "project",
      namespace: "projects/a",
    });
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`)
      .all(...statement.params) as Array<{ detail: string }>;

    expect(plan.map((row) => row.detail)).toEqual(expect.arrayContaining([
      expect.stringContaining("SCAN fts VIRTUAL TABLE INDEX"),
      "SEARCH e USING INTEGER PRIMARY KEY (rowid=?)",
    ]));
  });

  it("filters by entry type", () => {
    const results = queryEntriesByFilter(db, { entryType: "log" });
    expect(results.every((r) => r.entry_type === "log")).toBe(true);
    expect(results.length).toBe(1);
  });

  it("filters by tag", () => {
    const results = queryEntriesByFilter(db, { tags: ["active"] });
    for (const r of results) {
      const tags = JSON.parse(r.tags) as string[];
      expect(tags).toContain("active");
    }
    expect(results.length).toBeGreaterThanOrEqual(2);
  });

  it("respects limit", () => {
    const results = queryEntriesByFilter(db, { limit: 2 });
    expect(results.length).toBeLessThanOrEqual(2);
  });

  it("clamps limit to minimum 1 and maximum 50", () => {
    const zeroLimit = queryEntriesByFilter(db, { limit: 0 });
    expect(zeroLimit.length).toBeGreaterThanOrEqual(1);
    const bigLimit = queryEntriesByFilter(db, { limit: 1000 });
    expect(bigLimit.length).toBeLessThanOrEqual(50);
  });

  it("caps the exported filter helper at the public 50-result contract with a real larger fixture", () => {
    for (let index = 0; index < 51; index += 1) {
      writeState(
        db,
        `projects/public-filter-cap-${index}`,
        "status",
        `public filter cap fixture ${index}`,
        ["public-filter-cap"],
      );
    }

    const results = queryEntriesByFilter(db, {
      tags: ["public-filter-cap"],
      limit: 1_000,
      includeExpired: true,
    });

    expect(results).toHaveLength(50);
  });

  it("filters by since and until timestamps", () => {
    const before = new Date(Date.now() - 1000).toISOString();
    const after = new Date(Date.now() + 1000).toISOString();
    const results = queryEntriesByFilter(db, { since: before, until: after });
    expect(results.length).toBeGreaterThan(0);
  });

  it("returns expired state entries when includeExpired is true", () => {
    const past = new Date(Date.now() - 5000).toISOString();
    writeState(db, "projects/a", "expiring", "will expire", [], "default", undefined, past);
    const withExpired = queryEntriesByFilter(db, { includeExpired: true, namespace: "projects/a" });
    const withoutExpired = queryEntriesByFilter(db, { includeExpired: false, namespace: "projects/a" });
    expect(withExpired.length).toBeGreaterThan(withoutExpired.length);
  });

  it("combines namespace prefix with entry type", () => {
    const results = queryEntriesByFilter(db, { namespace: "projects/", entryType: "state" });
    expect(results.every((r) => r.namespace.startsWith("projects/") && r.entry_type === "state")).toBe(true);
  });
});

describe("filterIdsMatchingFts", () => {
  beforeEach(() => {
    writeState(db, "projects/alpha", "status", "SQLite full-text search", ["active"]);
    writeState(db, "projects/beta", "status", "Raspberry Pi deployment target", ["active"]);
  });

  it("returns matching IDs from the given set", () => {
    const alphaId = (db.prepare("SELECT id FROM entries WHERE namespace='projects/alpha'").get() as { id: string }).id;
    const betaId = (db.prepare("SELECT id FROM entries WHERE namespace='projects/beta'").get() as { id: string }).id;

    const matched = filterIdsMatchingFts(db, "SQLite", [alphaId, betaId]);
    expect(matched.has(alphaId)).toBe(true);
    expect(matched.has(betaId)).toBe(false);
  });

  it("returns empty set when ids array is empty", () => {
    const result = filterIdsMatchingFts(db, "SQLite", []);
    expect(result.size).toBe(0);
  });

  it("returns empty set when no ids match", () => {
    const alphaId = (db.prepare("SELECT id FROM entries WHERE namespace='projects/alpha'").get() as { id: string }).id;
    const result = filterIdsMatchingFts(db, "nonexistent-term-xyz", [alphaId]);
    expect(result.size).toBe(0);
  });
});

describe("getAuditHistoryPage", () => {
  beforeEach(() => {
    writeState(db, "projects/test", "status", "v1", []);
    writeState(db, "projects/test", "status", "v2", []);
    appendLog(db, "projects/other", "event", []);
  });

  it("returns entries without filters", () => {
    const page = getAuditHistoryPage(db, {});
    expect(page.entries.length).toBeGreaterThan(0);
    expect(page.hasMore).toBe(false);
  });

  it("filters by exact namespace and includes child namespaces", () => {
    writeState(db, "projects/test/sub", "notes", "subproject notes", []);
    const page = getAuditHistoryPage(db, { namespace: "projects/test" });
    // Should include projects/test AND projects/test/sub entries
    expect(page.entries.every((e) =>
      e.namespace === "projects/test" || e.namespace.startsWith("projects/test/"),
    )).toBe(true);
    expect(page.entries.length).toBeGreaterThan(0);
  });

  it("filters by namespace prefix (trailing slash) — covers the endsWith('/') branch", () => {
    const page = getAuditHistoryPage(db, { namespace: "projects/" });
    expect(page.entries.every((e) => e.namespace.startsWith("projects/"))).toBe(true);
    expect(page.entries.length).toBeGreaterThan(0);
  });

  it("supports explicit exact namespace mode without widening to child namespaces", () => {
    writeState(db, "projects/test/sub", "notes", "subproject notes", []);
    const page = getAuditHistoryPage(db, {
      namespace: "projects/test",
      namespaceMode: "exact",
    });

    expect(page.entries.every((e) => e.namespace === "projects/test")).toBe(true);
  });

  it("filters by since timestamp", () => {
    const since = new Date(Date.now() - 1000).toISOString();
    const page = getAuditHistoryPage(db, { since });
    expect(page.entries.length).toBeGreaterThan(0);
  });

  it("filters by action type", () => {
    const page = getAuditHistoryPage(db, { action: "write" });
    expect(page.entries.every((e) => e.action === "write")).toBe(true);
  });

  it("throws on invalid since timestamp", () => {
    expect(() => getAuditHistoryPage(db, { since: "not-a-date" })).toThrow(/Invalid "since"/);
  });

  it("throws on non-integer cursor", () => {
    expect(() => getAuditHistoryPage(db, { cursor: 1.5 })).toThrow(/Invalid "cursor"/);
  });

  it("throws on negative cursor", () => {
    expect(() => getAuditHistoryPage(db, { cursor: -1 })).toThrow(/Invalid "cursor"/);
  });

  it("supports ascending cursor pagination", () => {
    // Insert enough entries to span multiple pages
    for (let i = 0; i < 5; i++) {
      writeState(db, "projects/paginate", `key-${i}`, `content-${i}`, []);
    }
    const first = getAuditHistoryPage(db, { limit: 3, cursor: 0 });
    expect(first.entries.length).toBe(3);
    // With cursor: ascending order, nextCursor advances
    const second = getAuditHistoryPage(db, { limit: 3, cursor: first.nextCursor! });
    expect(second.entries.length).toBeGreaterThanOrEqual(1);
    expect(first.syncCursor).toBe(first.nextCursor);
    expect(second.syncCursor).toBe(second.nextCursor);
    // IDs must be strictly increasing (ascending order)
    const allIds = [...first.entries, ...second.entries].map((e) => e.id);
    for (let i = 1; i < allIds.length; i++) {
      expect(allIds[i]).toBeGreaterThan(allIds[i - 1]);
    }
  });

  it("supports descending older pagination from the newest-first view", () => {
    for (let i = 0; i < 5; i++) {
      writeState(db, "projects/paginate-older", `key-${i}`, `content-${i}`, []);
    }

    const first = getAuditHistoryPage(db, { limit: 2 });
    expect(first.entries.length).toBe(2);
    expect(first.entries[0].id).toBeGreaterThan(first.entries[1].id);
    expect(first.nextCursor).toBeNull();
    expect(first.syncCursor).toBe(first.entries[0].id);
    expect(first.olderCursor).toBe(first.entries[1].id);
    expect(first.hasOlder).toBe(true);
    expect(first.hasNewer).toBe(false);

    const second = getAuditHistoryPage(db, { limit: 2, olderCursor: first.olderCursor! });
    expect(second.entries.length).toBe(2);
    expect(second.entries[0].id).toBeLessThan(first.entries[1].id);
    expect(second.entries[0].id).toBeGreaterThan(second.entries[1].id);
    expect(second.nextCursor).toBeNull();
    expect(second.syncCursor).toBeNull();
    expect(second.olderCursor).toBe(second.entries[1].id);
    expect(second.hasOlder).toBe(true);
    expect(second.hasNewer).toBe(true);
  });

  it.each([
    ["namespace", { namespace: "projects/no-visible-history" }],
    ["since", { since: "2099-01-01T00:00:00.000Z" }],
    ["action", { action: "delete" }],
  ])("does not report newer rows for an arbitrary older cursor after the %s filter removes them", (_label, filters) => {
    const page = getAuditHistoryPage(db, {
      ...filters,
      olderCursor: 999_999,
      limit: 2,
    });

    expect(page.entries).toEqual([]);
    expect(page.hasNewer).toBe(false);
    expect(page.hasOlder).toBe(false);
  });

  it("throws when cursor directions are mixed", () => {
    expect(() => getAuditHistoryPage(db, { cursor: 1, olderCursor: 2 })).toThrow(/mutually exclusive/);
  });

  it("hasMore is true when more entries exist beyond limit", () => {
    for (let i = 0; i < 5; i++) {
      writeState(db, "projects/paginate", `k${i}`, `v${i}`, []);
    }
    const page = getAuditHistoryPage(db, { limit: 2 });
    expect(page.hasMore).toBe(true);
  });

  it("preserves the input sync cursor on an empty ascending sync page", () => {
    const cursor = 9_999;
    const page = getAuditHistoryPage(db, { cursor, limit: 2 });

    expect(page.entries).toEqual([]);
    expect(page.nextCursor).toBe(cursor);
    expect(page.syncCursor).toBe(cursor);
    expect(page.hasNewer).toBe(false);
    expect(page.olderCursor).toBeNull();
  });
});

describe("query snapshot retention", () => {
  function makeSnapshot(index: number, principalId = "owner"): string {
    const id = `000000000000000000000000000000${index.toString(16)}`.slice(-32);
    createQuerySnapshot(db, {
      id,
      principalId,
      accessFingerprint: "a".repeat(64),
      requestFingerprint: "b".repeat(64),
      requestShape: JSON.stringify({ query: `query-${index}` }),
      responseMeta: JSON.stringify({ search_mode: "filter", retrieval: { serialization: "linear" } }),
      resultIds: JSON.stringify([`result-${index}`]),
      resultMatchMeta: "{}",
      cursorSecret: `secret-${index}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      expiresAt: "2026-12-31T00:00:00.000Z",
      totalMatched: 1,
    });
    return id;
  }

  it("uses the expires_at index for snapshot expiry cleanup", () => {
    const plan = db.prepare("EXPLAIN QUERY PLAN DELETE FROM query_snapshots WHERE expires_at <= ?")
      .all("2026-08-03T00:00:00.000Z") as Array<{ detail: string }>;

    expect(plan.some((row) => row.detail.includes("idx_query_snapshots_expires_at"))).toBe(true);
  });

  it("evicts the oldest snapshots first when a principal exceeds the active cap", () => {
    const createdIds = Array.from({ length: MAX_ACTIVE_QUERY_SNAPSHOTS_PER_PRINCIPAL + 2 }, (_, index) => makeSnapshot(index));
    const rows = db.prepare("SELECT id FROM query_snapshots ORDER BY created_at ASC, id ASC")
      .all() as Array<{ id: string }>;

    expect(rows).toHaveLength(MAX_ACTIVE_QUERY_SNAPSHOTS_PER_PRINCIPAL);
    expect(rows.map((row) => row.id)).toEqual(createdIds.slice(-MAX_ACTIVE_QUERY_SNAPSHOTS_PER_PRINCIPAL));
  });

  it("rolls back caller-owned evictions when the replacement insert fails", () => {
    const createdIds = Array.from(
      { length: MAX_ACTIVE_QUERY_SNAPSHOTS_PER_PRINCIPAL },
      (_, index) => makeSnapshot(index),
    );
    const duplicateId = createdIds[createdIds.length - 1];

    expect(() => createQuerySnapshot(db, {
      id: duplicateId,
      principalId: "owner",
      accessFingerprint: "c".repeat(64),
      requestFingerprint: "d".repeat(64),
      requestShape: JSON.stringify({ query: "replacement-that-must-fail" }),
      responseMeta: JSON.stringify({ search_mode: "filter", retrieval: { serialization: "linear" } }),
      resultIds: JSON.stringify(["replacement-result"]),
      resultMatchMeta: "{}",
      cursorSecret: "replacement-secret",
      createdAt: "2026-01-01T00:01:00.000Z",
      expiresAt: "2026-12-31T00:00:00.000Z",
      totalMatched: 1,
    })).toThrow(/UNIQUE constraint failed/);

    const rows = db.prepare("SELECT id FROM query_snapshots ORDER BY created_at ASC, id ASC")
      .all() as Array<{ id: string }>;
    expect(rows).toHaveLength(MAX_ACTIVE_QUERY_SNAPSHOTS_PER_PRINCIPAL);
    expect(rows.map((row) => row.id)).toEqual(createdIds);
  });

  it("fails once the global active cap is full instead of evicting another principal", () => {
    const createdIds: string[] = [];
    for (let index = 0; index < MAX_ACTIVE_QUERY_SNAPSHOTS_GLOBAL; index++) {
      createdIds.push(makeSnapshot(index, `principal-${index}`));
    }
    expect(() => makeSnapshot(MAX_ACTIVE_QUERY_SNAPSHOTS_GLOBAL, "principal-overflow")).toThrow(QuerySnapshotCapacityError);

    const rows = db.prepare("SELECT id FROM query_snapshots ORDER BY created_at ASC, id ASC")
      .all() as Array<{ id: string }>;

    expect(rows).toHaveLength(MAX_ACTIVE_QUERY_SNAPSHOTS_GLOBAL);
    expect(rows.map((row) => row.id)).toEqual(createdIds);
  });

  it("keeps legacy empty-ID snapshot eviction scoped to that exact principal", () => {
    const protectedId = makeSnapshot(0, "protected-principal");
    const emptyPrincipalIds = Array.from(
      { length: MAX_ACTIVE_QUERY_SNAPSHOTS_PER_PRINCIPAL + 1 },
      (_, index) => makeSnapshot(index + 1, ""),
    );

    const protectedRow = db.prepare("SELECT id FROM query_snapshots WHERE id = ?")
      .get(protectedId) as { id: string } | undefined;
    const emptyRows = db.prepare(
      "SELECT id FROM query_snapshots WHERE principal_id = '' ORDER BY created_at ASC, id ASC",
    ).all() as Array<{ id: string }>;

    expect(protectedRow).toEqual({ id: protectedId });
    expect(emptyRows).toHaveLength(MAX_ACTIVE_QUERY_SNAPSHOTS_PER_PRINCIPAL);
    expect(emptyRows.map((row) => row.id)).toEqual(
      emptyPrincipalIds.slice(-MAX_ACTIVE_QUERY_SNAPSHOTS_PER_PRINCIPAL),
    );
  });

  it("counts multibyte snapshot text with the same byte length in SQL and Node", () => {
    const createdAt = "2026-01-01T00:00:00.000Z";
    const expiresAt = "2026-12-31T00:00:00.000Z";
    const requestShape = JSON.stringify({ query: "emoji 😺", namespace: "projects/åäö" });
    const responseMeta = JSON.stringify({ warning: "snowman ☃", retrieval: { serialization: "linear" } });
    const resultIds = JSON.stringify(["résumé-😺"]);
    const resultMatchMeta = JSON.stringify({ "résumé-😺": { lexical_score: 1 } });
    const cursorSecret = "sekret-🔐";
    createQuerySnapshot(db, {
      id: "0123456789abcdef0123456789abcdef",
      principalId: "principal-ü",
      accessFingerprint: "a".repeat(64),
      requestFingerprint: "b".repeat(64),
      requestShape,
      responseMeta,
      resultIds,
      resultMatchMeta,
      cursorSecret,
      createdAt,
      expiresAt,
      totalMatched: 1,
    });

    const row = db.prepare(`
      SELECT (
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
      WHERE id = ?
    `).get("0123456789abcdef0123456789abcdef") as { storedBytes: number };

    const expected = [
      "0123456789abcdef0123456789abcdef",
      "memory_query",
      "principal-ü",
      "a".repeat(64),
      "b".repeat(64),
      requestShape,
      responseMeta,
      resultIds,
      resultMatchMeta,
      cursorSecret,
      createdAt,
      expiresAt,
    ].reduce((sum, value) => sum + Buffer.byteLength(value, "utf8"), 0);

    expect(row.storedBytes).toBe(expected);
  });
});

describe("listEntriesForDerivation", () => {
  it("treats a bare namespace as exact by default", () => {
    writeState(db, "projects/derive", "status", "root", []);
    writeState(db, "projects/derive/sub", "status", "child", []);

    const entries = listEntriesForDerivation(db, { namespace: "projects/derive" });

    expect(entries.every((entry) => entry.namespace === "projects/derive")).toBe(true);
  });
});

describe("getNamespaceStateEntries", () => {
  it("returns all state entries in a namespace ordered by key", () => {
    writeState(db, "projects/ns-test", "status", "active", ["active"]);
    writeState(db, "projects/ns-test", "arch", "microservices", []);
    appendLog(db, "projects/ns-test", "some log", []);

    const entries = getNamespaceStateEntries(db, "projects/ns-test");
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.key)).toEqual(["arch", "status"]);
    expect(entries.every((e) => e.entry_type === "state")).toBe(true);
  });

  it("excludes log entries", () => {
    appendLog(db, "projects/log-only", "log1", []);
    const entries = getNamespaceStateEntries(db, "projects/log-only");
    expect(entries).toHaveLength(0);
  });

  it("returns empty array for nonexistent namespace", () => {
    expect(getNamespaceStateEntries(db, "nonexistent/ns")).toEqual([]);
  });
});

describe("getNamespaceTagVocabulary", () => {
  it("returns unique tags from all state entries in namespace", () => {
    writeState(db, "projects/vocab", "status", "active", ["active", "decision"]);
    writeState(db, "projects/vocab", "arch", "notes", ["decision", "architecture"]);
    appendLog(db, "projects/vocab", "log with tag", ["log-tag"]); // should be excluded

    const vocab = getNamespaceTagVocabulary(db, "projects/vocab");
    // Should include tags from state entries; the full set includes auto-added classification tags
    expect(vocab).toContain("active");
    expect(vocab).toContain("decision");
    expect(vocab).toContain("architecture");
    // log-tag from log entry should NOT appear
    expect(vocab).not.toContain("log-tag");
    // Should be unique (no duplicates for "decision")
    expect(vocab.filter((t) => t === "decision")).toHaveLength(1);
  });

  it("returns empty array for nonexistent namespace", () => {
    expect(getNamespaceTagVocabulary(db, "nonexistent/ns")).toEqual([]);
  });
});

// ─── queryEntriesSemanticScored — queryEmbeddingModel filter ─────────────────

/**
 * Make a deterministic 384-dim Float32Array from a seed (mirrors embeddings.test.ts).
 */
function makeTestEmbedding(seed: number): Float32Array {
  const arr = new Float32Array(384);
  for (let i = 0; i < 384; i++) {
    arr[i] = Math.sin(seed * (i + 1) * 0.1) * 0.1;
  }
  let norm = 0;
  for (let i = 0; i < 384; i++) norm += arr[i] * arr[i];
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < 384; i++) arr[i] /= norm;
  }
  return arr;
}

describe.skipIf(!vecAvailableForDbTest)(
  "queryEntriesSemanticScored — queryEmbeddingModel filter (mixed-space guard)",
  () => {
    it("drops entries whose embedding_model != queryEmbeddingModel", () => {
      // Insert two entries with modelA vectors and two with modelB vectors.
      const { id: aId1 } = writeState(db, "test/mixed", "a1", "entry from model A first", []);
      const { id: aId2 } = writeState(db, "test/mixed", "a2", "entry from model A second", []);
      const { id: bId1 } = writeState(db, "test/mixed", "b1", "entry from model B first", []);
      const { id: bId2 } = writeState(db, "test/mixed", "b2", "entry from model B second", []);

      storeEmbedding(db, aId1!, embeddingToBuffer(makeTestEmbedding(1)), "modelA");
      storeEmbedding(db, aId2!, embeddingToBuffer(makeTestEmbedding(2)), "modelA");
      storeEmbedding(db, bId1!, embeddingToBuffer(makeTestEmbedding(3)), "modelB");
      storeEmbedding(db, bId2!, embeddingToBuffer(makeTestEmbedding(4)), "modelB");

      // Query "in modelB space" with queryEmbeddingModel='modelB'.
      // Only modelB entries must be returned; modelA entries MUST be dropped.
      const queryEmb = embeddingToBuffer(makeTestEmbedding(3)); // same space as bId1
      const results = queryEntriesSemanticScored(db, {
        queryEmbedding: queryEmb,
        queryEmbeddingModel: "modelB",
        limit: 10,
        includeExpired: true,
      });

      const returnedIds = results.map((r) => r.entry.id);
      // modelB entries must appear
      expect(returnedIds).toContain(bId1);
      expect(returnedIds).toContain(bId2);
      // modelA entries must NOT appear (different embedding space)
      expect(returnedIds).not.toContain(aId1);
      expect(returnedIds).not.toContain(aId2);
    });

    it("treats a bare namespace as a subtree filter when queryEmbeddingModel is set", () => {
      const { id: childId } = writeState(db, "test/tree/sub", "child", "subtree child", []);
      const { id: otherId } = writeState(db, "test/elsewhere", "other", "other branch", []);

      storeEmbedding(db, childId!, embeddingToBuffer(makeTestEmbedding(7)), "activeModel");
      storeEmbedding(db, otherId!, embeddingToBuffer(makeTestEmbedding(8)), "activeModel");

      const results = queryEntriesSemanticScored(db, {
        queryEmbedding: embeddingToBuffer(makeTestEmbedding(7)),
        queryEmbeddingModel: "activeModel",
        namespace: "test/tree",
        limit: 10,
        includeExpired: true,
      });

      expect(results.map((r) => r.entry.namespace)).toContain("test/tree/sub");
      expect(results.every((r) => r.entry.namespace === "test/tree" || r.entry.namespace.startsWith("test/tree/"))).toBe(true);
    });

    it("returns all entries when queryEmbeddingModel is not provided (backward compat)", () => {
      const { id: aId } = writeState(db, "test/compat", "a", "entry from model A", []);
      const { id: bId } = writeState(db, "test/compat", "b", "entry from model B", []);

      storeEmbedding(db, aId!, embeddingToBuffer(makeTestEmbedding(1)), "modelA");
      storeEmbedding(db, bId!, embeddingToBuffer(makeTestEmbedding(2)), "modelB");

      const queryEmb = embeddingToBuffer(makeTestEmbedding(1));
      const results = queryEntriesSemanticScored(db, {
        queryEmbedding: queryEmb,
        limit: 10,
        includeExpired: true,
      });

      const returnedIds = results.map((r) => r.entry.id);
      // Without queryEmbeddingModel, both entries returned (no filter)
      expect(returnedIds).toContain(aId);
      expect(returnedIds).toContain(bId);
    });

    // Finding 1 (query side): NULL embedding_model must not escape the guard.
    // An entry with embedding_status='generated' but embedding_model=NULL is
    // invisible in results (model space unknown) — correct. The convergence fix
    // is on the worker side; here we assert the query-side invariant holds.
    it("drops entries with NULL embedding_model when queryEmbeddingModel is set", () => {
      const { id } = writeState(db, "test/null-model", "x", "null model entry", []);
      // Manually force generated+NULL (simulates a legacy row or partial write)
      db.prepare("UPDATE entries SET embedding_status = 'generated', embedding_model = NULL WHERE id = ?").run(id);
      db.prepare("INSERT INTO entries_vec (entry_id, embedding) VALUES (?, ?)").run(
        id,
        embeddingToBuffer(makeTestEmbedding(7)),
      );

      const queryEmb = embeddingToBuffer(makeTestEmbedding(7)); // same vector — nearest possible
      const results = queryEntriesSemanticScored(db, {
        queryEmbedding: queryEmb,
        queryEmbeddingModel: "activeModel",
        limit: 10,
        includeExpired: true,
      });
      // NULL model must NOT appear — unknown space is not safe to serve
      expect(results.map((r) => r.entry.id)).not.toContain(id);
    });

    // Finding 3: window starvation — when MORE than knnFetch stale-model vectors
    // rank ahead of an active-model vector in the ANN window, the active-model
    // vector is never fetched and the result is empty even though a valid match
    // exists.
    //
    // knnFetch = Math.min(Math.max(limit*10, 100), 500). For limit=1: knnFetch=100.
    // We insert 101 stale-model entries all closer than the 1 active-model entry.
    it("returns active-model entry even when MORE than knnFetch stale-model vectors rank ahead", () => {
      const STALE_COUNT = 101; // > knnFetch(limit=1) = 100

      const queryEmb = embeddingToBuffer(makeTestEmbedding(1));
      // Stale entries: all same embedding as query = distance ~0 = they rank first in KNN
      const closeEmb = embeddingToBuffer(makeTestEmbedding(1));
      // Active entry: far from query embedding
      const farEmb = embeddingToBuffer(makeTestEmbedding(99));

      const insertEntry = db.prepare(
        `INSERT INTO entries
           (id, namespace, key, entry_type, content, tags, agent_id, owner_principal_id,
            created_at, updated_at, valid_until, classification, embedding_status)
         VALUES (?, ?, ?, 'state', ?, '[]', NULL, NULL, ?, ?, NULL, 'internal', 'generated')`,
      );
      const insertVec = db.prepare("INSERT INTO entries_vec (entry_id, embedding) VALUES (?, ?)");
      const now = new Date().toISOString();

      const staleIds: string[] = [];
      const batchInsert = db.transaction(() => {
        for (let i = 0; i < STALE_COUNT; i++) {
          const id = `stale-window-${i}`;
          staleIds.push(id);
          insertEntry.run(id, "test/window", `s${i}`, `stale entry ${i}`, now, now);
          // Manually set stale model
          db.prepare("UPDATE entries SET embedding_model = 'stale-model' WHERE id = ?").run(id);
          insertVec.run(id, closeEmb);
        }
      });
      batchInsert();

      // Insert 1 active-model entry with FAR embedding (ranked 102nd in global KNN)
      const activeId = "active-window-entry";
      insertEntry.run(activeId, "test/window", "active", "active model entry", now, now);
      db.prepare("UPDATE entries SET embedding_model = 'activeModel' WHERE id = ?").run(activeId);
      insertVec.run(activeId, farEmb);

      // Without the fix: global KNN fetches top 100 (all stale), filters to 0, returns empty.
      // With fix: exact model-filtered scan finds the active entry.
      const results = queryEntriesSemanticScored(db, {
        queryEmbedding: queryEmb,
        queryEmbeddingModel: "activeModel",
        limit: 1,
        includeExpired: true,
      });
      expect(results.map((r) => r.entry.id)).toContain(activeId);
      // Stale entries must NOT appear
      for (const sid of staleIds) {
        expect(results.map((r) => r.entry.id)).not.toContain(sid);
      }
    });
  },
);

// --- memory_health DB helpers ---

describe("getEmbeddingQueueCounts", () => {
  let db: Database.Database;

  beforeEach(() => {
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("health-embed.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
    db = initDatabase(testDbPath("health-embed.db"));
  });

  afterEach(() => {
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("health-embed.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
  });

  it("returns zeroes on empty database", () => {
    const counts = getEmbeddingQueueCounts(db, "model-a", true);
    expect(counts.pending).toBe(0);
    expect(counts.processing).toBe(0);
    expect(counts.generated).toBe(0);
    expect(counts.failed).toBe(0);
    expect(counts.generated_current).toBe(0);
    expect(counts.generated_stale).toBe(0);
    expect(counts.generated_null).toBe(0);
    expect(counts.reembedding_backlog).toBe(0);
    expect(counts.total).toBe(0);
    // coverage_pct is null (not 0) when there are no entries — 0% would falsely
    // imply "0% covered" when the true answer is "undefined / nothing to cover".
    expect(counts.coverage_pct).toBeNull();
  });

  it("counts pending, failed, and generated correctly", () => {
    writeState(db, "projects/a", "status", "pending entry", ["active"]);
    writeState(db, "projects/b", "status", "another pending", ["active"]);
    appendLog(db, "projects/c", "a log entry", []);

    // Force one to failed, one to processing
    db.prepare("UPDATE entries SET embedding_status = 'failed' LIMIT 1").run();
    db.prepare("UPDATE entries SET embedding_status = 'processing' WHERE embedding_status = 'pending' LIMIT 1").run();

    const counts = getEmbeddingQueueCounts(db, "model-a", true);
    expect(counts.total).toBe(3);
    expect(counts.failed).toBe(1);
    expect(counts.processing).toBe(1);
    expect(counts.pending).toBe(1);
    expect(counts.generated).toBe(0);
    expect(counts.coverage_pct).toBe(0);
  });

  it("separates generated_current, generated_stale, generated_null", () => {
    writeState(db, "projects/a", "status", "current model entry", ["active"]);
    writeState(db, "projects/b", "status", "stale model entry", ["active"]);
    writeState(db, "projects/c", "status", "null model entry", ["active"]);
    writeState(db, "projects/d", "status", "pending entry", ["active"]);

    // Set statuses and models
    const rows = db.prepare("SELECT id FROM entries ORDER BY created_at ASC").all() as Array<{ id: string }>;
    const [aId, bId, cId] = rows.map(r => r.id);
    db.prepare("UPDATE entries SET embedding_status = 'generated', embedding_model = 'model-a' WHERE id = ?").run(aId);
    db.prepare("UPDATE entries SET embedding_status = 'generated', embedding_model = 'model-old' WHERE id = ?").run(bId);
    db.prepare("UPDATE entries SET embedding_status = 'generated', embedding_model = NULL WHERE id = ?").run(cId);
    // dId stays pending

    const counts = getEmbeddingQueueCounts(db, "model-a", true);
    expect(counts.generated).toBe(3);
    expect(counts.generated_current).toBe(1);  // model-a
    expect(counts.generated_stale).toBe(1);     // model-old
    expect(counts.generated_null).toBe(1);       // null model
    expect(counts.pending).toBe(1);
    // reembedding_backlog = stale + null + pending = 1+1+1 = 3
    expect(counts.reembedding_backlog).toBe(3);
    expect(counts.total).toBe(4);
    // coverage_pct = 3/4 * 100 = 75
    expect(counts.coverage_pct).toBeCloseTo(75, 1);
  });

  it("throws when called with isOwner=false (owner-only defense-in-depth)", () => {
    expect(() => getEmbeddingQueueCounts(db, "model-a", false)).toThrow("memory_health helpers are owner-only");
  });
});

describe("getMemorySizeCounts", () => {
  let db: Database.Database;

  beforeEach(() => {
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("health-size.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
    db = initDatabase(testDbPath("health-size.db"));
  });

  afterEach(() => {
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("health-size.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
  });

  it("returns zeroes on empty database", () => {
    const counts = getMemorySizeCounts(db, true);
    expect(counts.total_state_entries).toBe(0);
    expect(counts.total_log_entries).toBe(0);
    expect(counts.total_entries).toBe(0);
    expect(counts.namespace_count).toBe(0);
  });

  it("counts state, log, and namespaces correctly", () => {
    writeState(db, "projects/a", "status", "state entry 1", ["active"]);
    writeState(db, "projects/b", "status", "state entry 2", ["active"]);
    appendLog(db, "projects/a", "log entry 1", []);
    appendLog(db, "projects/a", "log entry 2", []);

    const counts = getMemorySizeCounts(db, true);
    expect(counts.total_state_entries).toBe(2);
    expect(counts.total_log_entries).toBe(2);
    expect(counts.total_entries).toBe(4);
    expect(counts.namespace_count).toBe(2); // projects/a and projects/b
  });

  it("throws when called with isOwner=false (owner-only defense-in-depth)", () => {
    expect(() => getMemorySizeCounts(db, false)).toThrow("memory_health helpers are owner-only");
  });
});

describe("getHealthRetrievalMetrics", () => {
  let db: Database.Database;

  beforeEach(() => {
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("health-retrieval.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
    db = initDatabase(testDbPath("health-retrieval.db"));
  });

  afterEach(() => {
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("health-retrieval.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
  });

  it("returns zeroes on empty database", () => {
    const agg = getHealthRetrievalMetrics(db, true);
    expect(agg.query_volume_7d).toBe(0);
    expect(agg.query_volume_30d).toBe(0);
    expect(agg.mode_mix_7d).toEqual({ lexical: 0, semantic: 0, hybrid: 0 });
    expect(agg.retrieved_unused_count).toBe(0);
  });

  it("counts query volume and mode mix correctly", () => {
    const now = new Date().toISOString();
    const recent = new Date(Date.now() - 3 * 86400000).toISOString(); // 3 days ago
    const old = new Date(Date.now() - 20 * 86400000).toISOString();  // 20 days ago

    db.prepare(
      "INSERT INTO retrieval_events (id, session_id, timestamp, tool_name, query_text, actual_mode, result_ids, result_namespaces, result_ranks) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("ev1", "s1", recent, "memory_query", "query1", "lexical", "[]", "[]", "[]");
    db.prepare(
      "INSERT INTO retrieval_events (id, session_id, timestamp, tool_name, query_text, actual_mode, result_ids, result_namespaces, result_ranks) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("ev2", "s1", recent, "memory_query", "query2", "semantic", "[]", "[]", "[]");
    db.prepare(
      "INSERT INTO retrieval_events (id, session_id, timestamp, tool_name, query_text, actual_mode, result_ids, result_namespaces, result_ranks) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("ev3", "s1", old, "memory_query", "query3", "lexical", "[]", "[]", "[]");
    void now;

    const agg = getHealthRetrievalMetrics(db, true);
    expect(agg.query_volume_7d).toBe(2);   // only recent ones
    expect(agg.query_volume_30d).toBe(3);  // all three
    expect(agg.mode_mix_7d.lexical).toBe(1);
    expect(agg.mode_mix_7d.semantic).toBe(1);
    expect(agg.mode_mix_7d.hybrid).toBe(0);
  });

  it("throws when called with isOwner=false (owner-only defense-in-depth)", () => {
    expect(() => getHealthRetrievalMetrics(db, false)).toThrow("memory_health helpers are owner-only");
  });

  it("retrieved_unused_count uses event-scoped joins (not broad entry_id join)", () => {
    // Seed an entry in a tracked namespace
    writeState(db, "projects/unused-test", "status", "active project", ["active"]);
    const entry = db.prepare("SELECT id FROM entries WHERE namespace='projects/unused-test' LIMIT 1").get() as { id: string };

    // Insert 5 retrieval events that returned this entry (≥5 impressions)
    const since30d = new Date(Date.now() - 30 * 86400000).toISOString();
    const recent = new Date(Date.now() - 2 * 86400000).toISOString();
    for (let i = 0; i < 5; i++) {
      db.prepare(
        "INSERT INTO retrieval_events (id, session_id, timestamp, tool_name, query_text, actual_mode, result_ids, result_namespaces, result_ranks) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(`ev-unused-${i}`, "s1", recent, "memory_query", "query", "lexical", JSON.stringify([entry.id]), '["projects/unused-test"]', "[0]");
    }

    // No outcomes → followthrough_events = 0 → should be counted as unused
    const agg = getHealthRetrievalMetrics(db, true);
    expect(agg.retrieved_unused_count).toBe(1);
    void since30d;
  });

  it("retrieved_unused_count is uncapped — reports >10 qualifying unused entries (#161)", () => {
    // Regression: the prior implementation reused getInsightsByEntry(limit=10),
    // so the count saturated at 10 even with a larger unused backlog. With 15
    // qualifying entries the full count must be reported.
    const recent = new Date(Date.now() - 2 * 86400000).toISOString();
    for (let e = 0; e < 15; e++) {
      const ns = `projects/unused-many-${e}`;
      writeState(db, ns, "status", `unused entry ${e}`, ["active"]);
      const entry = db.prepare("SELECT id FROM entries WHERE namespace=? LIMIT 1").get(ns) as { id: string };
      // 5 impressions, zero follow-through → qualifies as unused
      for (let i = 0; i < 5; i++) {
        db.prepare(
          "INSERT INTO retrieval_events (id, session_id, timestamp, tool_name, query_text, actual_mode, result_ids, result_namespaces, result_ranks) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(`ev-many-${e}-${i}`, "s1", recent, "memory_query", "query", "lexical", JSON.stringify([entry.id]), JSON.stringify([ns]), "[0]");
      }
    }

    const agg = getHealthRetrievalMetrics(db, true);
    expect(agg.retrieved_unused_count).toBe(15);
  });
});

describe("getRetrievalLatencyPercentiles", () => {
  let db: Database.Database;

  beforeEach(() => {
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("health-latency.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
    db = initDatabase(testDbPath("health-latency.db"));
  });

  afterEach(() => {
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("health-latency.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
  });

  function insertEvent(id: string, ts: string, durationMs: number | null): void {
    db.prepare(
      "INSERT INTO retrieval_events (id, session_id, timestamp, tool_name, query_text, actual_mode, result_ids, result_namespaces, result_ranks, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, "s1", ts, "memory_query", "q", "lexical", "[]", "[]", "[]", durationMs);
  }

  it("returns null percentiles when there are no timed query events", () => {
    const pct = getRetrievalLatencyPercentiles(db, true);
    expect(pct.p50_ms).toBeNull();
    expect(pct.p95_ms).toBeNull();
  });

  it("returns null when all in-window events have null duration_ms", () => {
    const recent = new Date(Date.now() - 1 * 86400000).toISOString();
    insertEvent("e1", recent, null);
    insertEvent("e2", recent, null);
    const pct = getRetrievalLatencyPercentiles(db, true);
    expect(pct.p50_ms).toBeNull();
    expect(pct.p95_ms).toBeNull();
  });

  it("computes nearest-rank p50/p95 via ceil(pct*n)-1 offsets over a 7-day window", () => {
    const recent = new Date(Date.now() - 1 * 86400000).toISOString();
    // durations 10..100 (n=10), inserted out of order to verify ORDER BY
    const durations = [50, 10, 100, 30, 70, 20, 90, 40, 60, 80];
    durations.forEach((d, i) => insertEvent(`e${i}`, recent, d));
    // p50: max(0, min(9, ceil(0.5*10)-1)) = max(0, min(9, 4)) = 4 → sorted[4] = 50
    // p95: max(0, min(9, ceil(0.95*10)-1)) = max(0, min(9, 9)) = 9 → sorted[9] = 100
    const pct = getRetrievalLatencyPercentiles(db, true);
    expect(pct.p50_ms).toBe(50);
    expect(pct.p95_ms).toBe(100);
  });

  it("computes correct p95 for small n (n=1, n=2, n=3)", () => {
    const recent = new Date(Date.now() - 1 * 86400000).toISOString();

    // n=1: only value is 42, p95 → sorted[0] = 42
    insertEvent("n1a", recent, 42);
    const pct1 = getRetrievalLatencyPercentiles(db, true);
    expect(pct1.p95_ms).toBe(42);

    // n=2: [42, 99] sorted. p95: max(0, min(1, ceil(0.95*2)-1)) = max(0, min(1, 2-1)) = 1 → 99
    insertEvent("n2a", recent, 99);
    const pct2 = getRetrievalLatencyPercentiles(db, true);
    expect(pct2.p95_ms).toBe(99);

    // n=3: [42, 77, 99]. p95: max(0, min(2, ceil(0.95*3)-1)) = max(0, min(2, 3-1)) = 2 → 99
    insertEvent("n3a", recent, 77);
    const pct3 = getRetrievalLatencyPercentiles(db, true);
    expect(pct3.p95_ms).toBe(99);
  });

  it("excludes events older than 7 days and non-query tools", () => {
    const recent = new Date(Date.now() - 1 * 86400000).toISOString();
    const old = new Date(Date.now() - 20 * 86400000).toISOString();
    insertEvent("recent", recent, 42);
    insertEvent("old", old, 9999);
    // a non-query tool event with a duration must be ignored
    db.prepare(
      "INSERT INTO retrieval_events (id, session_id, timestamp, tool_name, query_text, actual_mode, result_ids, result_namespaces, result_ranks, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("attn", "s1", recent, "memory_attention", "q", "lexical", "[]", "[]", "[]", 7777);
    const pct = getRetrievalLatencyPercentiles(db, true);
    expect(pct.p50_ms).toBe(42);
    expect(pct.p95_ms).toBe(42);
  });

  it("throws when called with isOwner=false (owner-only defense-in-depth)", () => {
    expect(() => getRetrievalLatencyPercentiles(db, false)).toThrow("memory_health helpers are owner-only");
  });
});

describe("recordAccessDenied + getAccessDeniedCount7d", () => {
  let db: Database.Database;

  beforeEach(() => {
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("access-denied.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
    db = initDatabase(testDbPath("access-denied.db"));
  });

  afterEach(() => {
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("access-denied.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
  });

  it("records a secret-free access_denied audit row and counts it within 7d", () => {
    recordAccessDenied(db, "agent:skuld", "memory_read");
    recordAccessDenied(db, "family:alice", "memory_write");

    const rows = db
      .prepare("SELECT agent_id, action, namespace, key, detail FROM audit_log WHERE action = 'access_denied' ORDER BY id")
      .all() as Array<{ agent_id: string; action: string; namespace: string; key: string | null; detail: string | null }>;
    expect(rows).toHaveLength(2);
    expect(rows[0].action).toBe("access_denied");
    expect(rows[0].namespace).toBe("security/access");
    expect(rows[0].agent_id).toBe("agent:skuld");
    expect(rows[0].key).toBe("memory_read");
    // No secrets / payloads stored in detail.
    expect(rows[0].detail).toBeNull();

    expect(getAccessDeniedCount7d(db, true)).toBe(2);
  });

  it("excludes access_denied events older than 7 days", () => {
    const old = new Date(Date.now() - 10 * 86400000).toISOString();
    db.prepare(
      "INSERT INTO audit_log (timestamp, agent_id, action, namespace, key, detail) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(old, "agent:old", "access_denied", "security/access", "memory_read", null);
    recordAccessDenied(db, "agent:new", "memory_get");
    expect(getAccessDeniedCount7d(db, true)).toBe(1);
  });

  it("does not count other audit actions", () => {
    recordAccessDenied(db, "agent:a", "memory_read");
    db.prepare(
      "INSERT INTO audit_log (timestamp, agent_id, action, namespace, key, detail) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(new Date().toISOString(), "owner", "write", "projects/a", "status", null);
    expect(getAccessDeniedCount7d(db, true)).toBe(1);
  });

  it("throws when getAccessDeniedCount7d called with isOwner=false", () => {
    expect(() => getAccessDeniedCount7d(db, false)).toThrow("memory_health helpers are owner-only");
  });

  it("deduplicates rapid denials: two calls for same principal+tool within 60s create only ONE row (#161)", () => {
    recordAccessDenied(db, "agent:rapid", "memory_read");
    recordAccessDenied(db, "agent:rapid", "memory_read"); // same principal + tool, within 60s → dedup
    const rows = db
      .prepare("SELECT COUNT(*) AS cnt FROM audit_log WHERE action = 'access_denied' AND agent_id = 'agent:rapid'")
      .get() as { cnt: number };
    expect(rows.cnt).toBe(1);
  });

  it("does NOT dedup denials for different principals or different tools", () => {
    recordAccessDenied(db, "agent:x", "memory_read");
    recordAccessDenied(db, "agent:y", "memory_read"); // different principal
    recordAccessDenied(db, "agent:x", "memory_write"); // different tool
    const rows = db
      .prepare("SELECT COUNT(*) AS cnt FROM audit_log WHERE action = 'access_denied'")
      .get() as { cnt: number };
    expect(rows.cnt).toBe(3);
  });
});

describe("countUnusedSurfaces — owner gate", () => {
  let db: Database.Database;

  beforeEach(() => {
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("unused-gate.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
    db = initDatabase(testDbPath("unused-gate.db"));
  });

  afterEach(() => {
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("unused-gate.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
  });

  it("throws when called with isOwner=false", () => {
    expect(() => countUnusedSurfaces(db, 5, undefined, false, false)).toThrow("memory_health helpers are owner-only");
  });

  it("returns a count when called with isOwner=true", () => {
    const count = countUnusedSurfaces(db, 5, undefined, false, true);
    expect(typeof count).toBe("number");
  });
});

describe("getClassificationDistribution", () => {
  let db: Database.Database;

  beforeEach(() => {
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("health-class.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
    db = initDatabase(testDbPath("health-class.db"));
  });

  afterEach(() => {
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("health-class.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
  });

  it("returns zeroes on empty database", () => {
    const dist = getClassificationDistribution(db, true);
    expect(dist.public).toBe(0);
    expect(dist.internal).toBe(0);
    expect(dist["client-confidential"]).toBe(0);
    expect(dist["client-restricted"]).toBe(0);
  });

  it("counts entries by classification level", () => {
    writeState(db, "projects/a", "status", "internal entry 1", ["active"]);
    writeState(db, "projects/b", "status", "internal entry 2", ["active"]);
    appendLog(db, "projects/a", "internal log", []);

    const dist = getClassificationDistribution(db, true);
    // Default classification is 'internal'
    expect(dist.internal).toBe(3);
    expect(dist.public).toBe(0);
    expect(dist["client-confidential"]).toBe(0);
    expect(dist["client-restricted"]).toBe(0);
  });

  it("throws when called with isOwner=false (owner-only defense-in-depth)", () => {
    expect(() => getClassificationDistribution(db, false)).toThrow("memory_health helpers are owner-only");
  });
});

describe("getSecurityEventCounts", () => {
  let db: Database.Database;

  beforeEach(() => {
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("health-security.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
    db = initDatabase(testDbPath("health-security.db"));
  });

  afterEach(() => {
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("health-security.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
  });

  it("returns zeroes on empty database", () => {
    const counts = getSecurityEventCounts(db, true);
    expect(counts.redaction_events_7d).toBe(0);
    expect(counts.redaction_events_30d).toBe(0);
    expect(counts.cross_zone_blocks_7d).toBe(0);
    expect(counts.cross_zone_blocks_30d).toBe(0);
  });

  it("counts redaction log entries by time window", () => {
    const recent = new Date(Date.now() - 3 * 86400000).toISOString();
    const old = new Date(Date.now() - 20 * 86400000).toISOString();

    // Insert redaction log entries
    const uuid = () => Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    db.prepare(
      "INSERT INTO redaction_log (id, session_id, principal_id, transport_type, entry_id, entry_namespace, entry_classification, connection_max_classification, tool_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(uuid(), "s1", "owner", "stdio", "entry1", "clients/secret", "client-restricted", "internal", "memory_query", recent);
    db.prepare(
      "INSERT INTO redaction_log (id, session_id, principal_id, transport_type, entry_id, entry_namespace, entry_classification, connection_max_classification, tool_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(uuid(), "s1", "owner", "stdio", "entry2", "clients/secret", "client-restricted", "internal", "memory_orient", old);

    const counts = getSecurityEventCounts(db, true);
    expect(counts.redaction_events_7d).toBe(1);
    expect(counts.redaction_events_30d).toBe(2);
    expect(counts.cross_zone_blocks_7d).toBe(0);
    expect(counts.cross_zone_blocks_30d).toBe(0);
  });

  it("counts cross_zone_block audit events by time window", () => {
    const recent = new Date(Date.now() - 2 * 86400000).toISOString();
    const old = new Date(Date.now() - 25 * 86400000).toISOString();

    db.prepare(
      "INSERT INTO audit_log (timestamp, agent_id, action, namespace, key, detail) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(recent, "consolidation-worker", "cross_zone_block", "projects/a", "clients/secret", "blocked");
    db.prepare(
      "INSERT INTO audit_log (timestamp, agent_id, action, namespace, key, detail) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(old, "consolidation-worker", "cross_zone_block", "projects/b", "clients/other", "blocked");

    const counts = getSecurityEventCounts(db, true);
    expect(counts.cross_zone_blocks_7d).toBe(1);
    expect(counts.cross_zone_blocks_30d).toBe(2);
  });

  it("throws when called with isOwner=false (owner-only defense-in-depth)", () => {
    expect(() => getSecurityEventCounts(db, false)).toThrow("memory_health helpers are owner-only");
  });
});

describe("getLastSynthesisAt / getAvgConsolidationLatencyMs", () => {
  let db: Database.Database;

  beforeEach(() => {
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("health-consol.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
    db = initDatabase(testDbPath("health-consol.db"));
  });

  afterEach(() => {
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = testDbPath("health-consol.db") + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
  });

  it("returns null on an empty consolidation_metadata table", () => {
    expect(getLastSynthesisAt(db, true)).toBeNull();
    expect(getAvgConsolidationLatencyMs(db, true)).toBeNull();
  });

  it("getLastSynthesisAt returns MAX(last_consolidated_at)", () => {
    upsertConsolidationMetadata(db, {
      namespace: "projects/a",
      last_consolidated_at: "2026-06-01T10:00:00.000Z",
      last_log_id: null,
      last_log_created_at: null,
      synthesis_model: "m",
      synthesis_token_count: null,
      run_duration_ms: 100,
      drain_in_progress: 0,
    });
    upsertConsolidationMetadata(db, {
      namespace: "projects/b",
      last_consolidated_at: "2026-06-03T10:00:00.000Z",
      last_log_id: null,
      last_log_created_at: null,
      synthesis_model: "m",
      synthesis_token_count: null,
      run_duration_ms: 300,
      drain_in_progress: 0,
    });
    expect(getLastSynthesisAt(db, true)).toBe("2026-06-03T10:00:00.000Z");
  });

  it("getAvgConsolidationLatencyMs averages non-null run_duration_ms (rounded)", () => {
    upsertConsolidationMetadata(db, {
      namespace: "projects/a",
      last_consolidated_at: "2026-06-01T10:00:00.000Z",
      last_log_id: null,
      last_log_created_at: null,
      synthesis_model: "m",
      synthesis_token_count: null,
      run_duration_ms: 100,
      drain_in_progress: 0,
    });
    upsertConsolidationMetadata(db, {
      namespace: "projects/b",
      last_consolidated_at: "2026-06-02T10:00:00.000Z",
      last_log_id: null,
      last_log_created_at: null,
      synthesis_model: "m",
      synthesis_token_count: null,
      run_duration_ms: 201,
      drain_in_progress: 0,
    });
    // null run_duration_ms must be excluded from the average
    upsertConsolidationMetadata(db, {
      namespace: "projects/c",
      last_consolidated_at: "2026-06-03T10:00:00.000Z",
      last_log_id: null,
      last_log_created_at: null,
      synthesis_model: "m",
      synthesis_token_count: null,
      run_duration_ms: null,
      drain_in_progress: 0,
    });
    expect(getAvgConsolidationLatencyMs(db, true)).toBe(151); // round((100+201)/2) = round(150.5)
  });

  it("throws for a non-owner caller (owner-only defense-in-depth)", () => {
    expect(() => getLastSynthesisAt(db, false)).toThrow(/owner-only/);
    expect(() => getAvgConsolidationLatencyMs(db, false)).toThrow(/owner-only/);
  });
});

describe("retrieval aggregates (#255)", () => {
  it("reports positive_outcome_rate as a 0-1 fraction of events, not outcomes per event", () => {
    const { id: a } = writeState(db, "projects/rate", "alpha", "Alpha entry", []);
    const { id: b } = writeState(db, "projects/rate", "beta", "Beta entry", []);
    const { id: c } = writeState(db, "projects/rate", "gamma", "Gamma entry", []);

    // One query that the caller followed up on three times — the ordinary case
    // of opening several results from a single search.
    logRetrievalEvent(db, {
      sessionId: "s-rate",
      toolName: "memory_query",
      queryText: "rate probe",
      resultIds: [a!, b!, c!],
      resultNamespaces: ["projects/rate", "projects/rate", "projects/rate"],
      resultRanks: [1, 2, 3],
    });
    for (const entryId of [a, b, c]) {
      logRetrievalOutcome(db, "s-rate", {
        outcomeType: "opened_result",
        entryId,
        namespace: "projects/rate",
      });
    }

    const agg = getRetrievalAggregates(db);
    const rate = agg.positive_outcome_count / agg.total_events;
    // Pre-fix this was 3 outcomes / 1 event = 3.0 — a "rate" above 1.
    expect(rate).toBeLessThanOrEqual(1);
    expect(agg.positive_outcome_count).toBe(1);
    expect(agg.total_outcomes).toBeGreaterThanOrEqual(3);
  });
});
