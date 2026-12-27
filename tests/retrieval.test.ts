import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import Database from "better-sqlite3";
import { unlinkSync, existsSync } from "node:fs";
import {
  initDatabase,
  writeState,
  logRetrievalEvent,
  logRetrievalOutcome,
  logRetrievalFeedback,
  getRetrievalAggregates,
  getInsightsByEntry,
  pruneRetrievalAnalytics,
  nowUTC,
} from "../src/db.js";
import { createTestStorage } from "./helpers/test-storage.js";

const TEST_STORAGE = createTestStorage("retrieval");
const TEST_DB_PATH = TEST_STORAGE.path;

function cleanupTestDb() {
  for (const suffix of ["", "-wal", "-shm"]) {
    const path = TEST_DB_PATH + suffix;
    if (existsSync(path)) unlinkSync(path);
  }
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

describe("logRetrievalEvent", () => {
  it("inserts a retrieval event and returns an event ID", () => {
    const eventId = logRetrievalEvent(db, {
      sessionId: "session-1",
      toolName: "memory_query",
      queryText: "test query",
      requestedMode: "hybrid",
      actualMode: "hybrid",
      resultIds: ["id-1", "id-2"],
      resultNamespaces: ["projects/foo", "projects/bar"],
      resultRanks: [1, 2],
    });

    expect(eventId).toBeTruthy();

    const row = db
      .prepare("SELECT * FROM retrieval_events WHERE id = ?")
      .get(eventId) as Record<string, unknown>;

    expect(row).toBeTruthy();
    expect(row.session_id).toBe("session-1");
    expect(row.tool_name).toBe("memory_query");
    expect(row.query_text).toBe("test query");
    expect(row.requested_mode).toBe("hybrid");
    expect(row.actual_mode).toBe("hybrid");
    expect(JSON.parse(row.result_ids as string)).toEqual(["id-1", "id-2"]);
    expect(JSON.parse(row.result_namespaces as string)).toEqual(["projects/foo", "projects/bar"]);
    expect(JSON.parse(row.result_ranks as string)).toEqual([1, 2]);
  });

  it("upserts the session cursor after inserting an event", () => {
    const eventId1 = logRetrievalEvent(db, {
      sessionId: "session-2",
      toolName: "memory_orient",
      resultIds: [],
      resultNamespaces: [],
      resultRanks: [],
    });

    const session1 = db
      .prepare("SELECT * FROM retrieval_sessions WHERE session_id = ?")
      .get("session-2") as Record<string, unknown>;

    expect(session1.last_event_id).toBe(eventId1);

    const eventId2 = logRetrievalEvent(db, {
      sessionId: "session-2",
      toolName: "memory_query",
      queryText: "follow-up",
      resultIds: [],
      resultNamespaces: [],
      resultRanks: [],
    });

    const session2 = db
      .prepare("SELECT * FROM retrieval_sessions WHERE session_id = ?")
      .get("session-2") as Record<string, unknown>;

    expect(session2.last_event_id).toBe(eventId2);
  });

  it("records query_reformulated on the prior event when it has no positive outcomes", () => {
    // Insert first event (no outcomes)
    const eventId1 = logRetrievalEvent(db, {
      sessionId: "session-3",
      toolName: "memory_query",
      queryText: "first query",
      resultIds: [],
      resultNamespaces: [],
      resultRanks: [],
    });

    // Insert second event — should trigger query_reformulated on the first
    logRetrievalEvent(db, {
      sessionId: "session-3",
      toolName: "memory_query",
      queryText: "refined query",
      resultIds: [],
      resultNamespaces: [],
      resultRanks: [],
    });

    const outcomes = db
      .prepare(
        "SELECT * FROM retrieval_outcomes WHERE retrieval_event_id = ? AND outcome_type = 'query_reformulated'",
      )
      .all(eventId1) as Record<string, unknown>[];

    expect(outcomes).toHaveLength(1);
  });

  it("does NOT record query_reformulated when the prior event has positive outcomes", () => {
    const eventId1 = logRetrievalEvent(db, {
      sessionId: "session-4",
      toolName: "memory_query",
      queryText: "first query",
      resultIds: ["e1"],
      resultNamespaces: ["projects/foo"],
      resultRanks: [1],
    });

    // Add a positive outcome on the first event
    logRetrievalOutcome(db, "session-4", {
      outcomeType: "opened_result",
      entryId: "e1",
      namespace: "projects/foo",
    });

    // Insert second event — should NOT trigger query_reformulated
    logRetrievalEvent(db, {
      sessionId: "session-4",
      toolName: "memory_query",
      queryText: "different query",
      resultIds: [],
      resultNamespaces: [],
      resultRanks: [],
    });

    const outcomes = db
      .prepare(
        "SELECT * FROM retrieval_outcomes WHERE retrieval_event_id = ? AND outcome_type = 'query_reformulated'",
      )
      .all(eventId1) as Record<string, unknown>[];

    expect(outcomes).toHaveLength(0);
  });

  it("does NOT record query_reformulated for pagination continuations and persists a marker", () => {
    const eventId1 = logRetrievalEvent(db, {
      sessionId: "session-5",
      toolName: "memory_query",
      queryText: "paged query",
      resultIds: ["e1"],
      resultNamespaces: ["projects/foo"],
      resultRanks: [1],
    });

    const eventId2 = logRetrievalEvent(db, {
      sessionId: "session-5",
      toolName: "memory_query",
      queryText: "paged query",
      resultIds: ["e2"],
      resultNamespaces: ["projects/foo"],
      resultRanks: [2],
      isPaginationContinuation: true,
      detail: { query_snapshot_continuation: true },
    });

    const outcomes = db
      .prepare(
        "SELECT * FROM retrieval_outcomes WHERE retrieval_event_id = ? AND outcome_type = 'query_reformulated'",
      )
      .all(eventId1) as Record<string, unknown>[];
    expect(outcomes).toHaveLength(0);

    const detailRow = db.prepare(
      "SELECT detail FROM retrieval_events WHERE id = ?",
    ).get(eventId2) as { detail: string | null };
    expect(JSON.parse(detailRow.detail ?? "{}")).toMatchObject({ pagination_continuation: true });
  });

  it("never throws even with invalid input", () => {
    // Should not throw
    const result = logRetrievalEvent(db, {
      sessionId: "s",
      toolName: "memory_query",
      resultIds: [],
      resultNamespaces: [],
      resultRanks: [],
    });
    expect(result).toBeTruthy();
  });
});

describe("logRetrievalOutcome", () => {
  it("inserts an outcome tied to the most recent event in the session", () => {
    const eventId = logRetrievalEvent(db, {
      sessionId: "session-out-1",
      toolName: "memory_query",
      queryText: "test",
      resultIds: ["entry-abc"],
      resultNamespaces: ["projects/test"],
      resultRanks: [1],
    });

    logRetrievalOutcome(db, "session-out-1", {
      outcomeType: "opened_result",
      entryId: "entry-abc",
      namespace: "projects/test",
    });

    const outcomes = db
      .prepare("SELECT * FROM retrieval_outcomes WHERE retrieval_event_id = ?")
      .all(eventId) as Record<string, unknown>[];

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].outcome_type).toBe("opened_result");
    expect(outcomes[0].entry_id).toBe("entry-abc");
    expect(outcomes[0].namespace).toBe("projects/test");
  });

  it("does not insert an outcome when no session cursor exists", () => {
    logRetrievalOutcome(db, "nonexistent-session", {
      outcomeType: "opened_result",
      entryId: "e1",
    });

    const count = (
      db.prepare("SELECT COUNT(*) as cnt FROM retrieval_outcomes").get() as { cnt: number }
    ).cnt;
    expect(count).toBe(0);
  });

  it("does not insert an outcome outside the 5-minute correlation window", () => {
    // Insert event with a timestamp far in the past
    const pastTimestamp = new Date(Date.now() - 10 * 60 * 1000).toISOString(); // 10 mins ago
    const eventId = "evt-old";
    db.prepare(
      `INSERT INTO retrieval_events
         (id, session_id, timestamp, tool_name, result_ids, result_namespaces, result_ranks)
       VALUES (?, ?, ?, 'memory_query', '[]', '[]', '[]')`,
    ).run(eventId, "session-old", pastTimestamp);

    db.prepare(
      `INSERT INTO retrieval_sessions (session_id, last_event_id, last_event_timestamp, created_at)
       VALUES (?, ?, ?, ?)`,
    ).run("session-old", eventId, pastTimestamp, pastTimestamp);

    logRetrievalOutcome(db, "session-old", {
      outcomeType: "opened_result",
      entryId: "e1",
    });

    const count = (
      db.prepare("SELECT COUNT(*) as cnt FROM retrieval_outcomes").get() as { cnt: number }
    ).cnt;
    expect(count).toBe(0);
  });

  it("never throws even when called with unknown session", () => {
    // Should complete without error
    expect(() => {
      logRetrievalOutcome(db, "ghost-session", {
        outcomeType: "write_in_result_namespace",
        namespace: "projects/test",
      });
    }).not.toThrow();
  });
});

describe("getInsightsByEntry", () => {
  it("returns empty array when no retrieval events exist", () => {
    const rows = getInsightsByEntry(db, undefined, 1, 20);
    expect(rows).toHaveLength(0);
  });

  it("computes impressions for memory_query events", () => {
    // Create an entry in the entries table
    writeState(db, "projects/foo", "status", "active project", ["active"]);
    const entry = db
      .prepare("SELECT id FROM entries WHERE namespace = 'projects/foo' AND key = 'status'")
      .get() as { id: string };

    const eventId = logRetrievalEvent(db, {
      sessionId: "session-ins-1",
      toolName: "memory_query",
      queryText: "test",
      resultIds: [entry.id],
      resultNamespaces: ["projects/foo"],
      resultRanks: [1],
    });

    expect(eventId).toBeTruthy();

    // Should show up with 1 impression
    const rows = getInsightsByEntry(db, undefined, 1, 20);
    expect(rows.length).toBeGreaterThan(0);
    const row = rows.find((r) => r.entry_id === entry.id);
    expect(row).toBeTruthy();
    expect(row!.impressions).toBe(1);
    expect(row!.opens).toBe(0);
  });

  it("counts opens when opened_result outcomes exist", () => {
    writeState(db, "projects/bar", "status", "running", ["active"]);
    const entry = db
      .prepare("SELECT id FROM entries WHERE namespace = 'projects/bar' AND key = 'status'")
      .get() as { id: string };

    logRetrievalEvent(db, {
      sessionId: "session-ins-2",
      toolName: "memory_query",
      queryText: "bar",
      resultIds: [entry.id],
      resultNamespaces: ["projects/bar"],
      resultRanks: [1],
    });

    logRetrievalOutcome(db, "session-ins-2", {
      outcomeType: "opened_result",
      entryId: entry.id,
      namespace: "projects/bar",
    });

    const rows = getInsightsByEntry(db, undefined, 1, 20);
    const row = rows.find((r) => r.entry_id === entry.id);
    expect(row).toBeTruthy();
    expect(row!.impressions).toBe(1);
    expect(row!.opens).toBe(1);
  });

  it("filters by namespace prefix", () => {
    writeState(db, "projects/alpha", "status", "alpha", ["active"]);
    writeState(db, "clients/beta", "status", "beta", ["active"]);

    const entryA = db
      .prepare("SELECT id FROM entries WHERE namespace = 'projects/alpha' AND key = 'status'")
      .get() as { id: string };
    const entryB = db
      .prepare("SELECT id FROM entries WHERE namespace = 'clients/beta' AND key = 'status'")
      .get() as { id: string };

    logRetrievalEvent(db, {
      sessionId: "session-ns-1",
      toolName: "memory_query",
      queryText: "multi",
      resultIds: [entryA.id, entryB.id],
      resultNamespaces: ["projects/alpha", "clients/beta"],
      resultRanks: [1, 2],
    });

    const projectsOnly = getInsightsByEntry(db, "projects/", 1, 20);
    const namespaces = projectsOnly.map((r) => r.namespace);
    expect(namespaces.every((ns) => ns.startsWith("projects/"))).toBe(true);
    expect(projectsOnly.some((r) => r.entry_id === entryB.id)).toBe(false);
  });

  it("keeps deleted retrieval results as anonymous rows only when unscoped", () => {
    writeState(db, "projects/deleted-insight", "status", "will be deleted", ["active"]);
    const entry = db
      .prepare("SELECT id FROM entries WHERE namespace = 'projects/deleted-insight' AND key = 'status'")
      .get() as { id: string };

    logRetrievalEvent(db, {
      sessionId: "session-insights-orphan",
      toolName: "memory_query",
      queryText: "deleted",
      resultIds: [entry.id],
      resultNamespaces: ["projects/deleted-insight"],
      resultRanks: [1],
    });
    logRetrievalOutcome(db, "session-insights-orphan", {
      outcomeType: "opened_result",
      entryId: entry.id,
      namespace: "projects/deleted-insight",
    });
    logRetrievalOutcome(db, "session-insights-orphan", {
      outcomeType: "write_in_result_namespace",
      namespace: "projects/deleted-insight",
    });
    db.prepare("DELETE FROM entries WHERE id = ?").run(entry.id);

    const unscoped = getInsightsByEntry(db, undefined, 1, 20);
    const orphan = unscoped.find((row) => row.entry_id === entry.id);
    expect(orphan).toMatchObject({
      entry_id: entry.id,
      namespace: null,
      key: null,
      content_preview: null,
      impressions: 1,
      opens: 1,
      write_outcomes: 1,
      followthrough_events: 1,
    });
    expect(orphan?.updated_at).toBe("");

    // A namespace scope has no surviving entry namespace to match, so the
    // anonymous historical row must not cross that boundary.
    expect(getInsightsByEntry(db, "projects/", 1, 20)).toEqual([]);
  });

  it("scopes entries before expansion and keeps same-event outcomes in their namespace", () => {
    writeState(db, "projects/scoped-insights", "status", "scoped target", ["active"]);
    writeState(db, "clients/unrelated", "status", "unrelated small", ["active"]);

    const target = db
      .prepare("SELECT id FROM entries WHERE namespace = 'projects/scoped-insights' AND key = 'status'")
      .get() as { id: string };
    const unrelated = db
      .prepare("SELECT id FROM entries WHERE namespace = 'clients/unrelated' AND key = 'status'")
      .get() as { id: string };

    // The first event contains results from both namespaces. Its write outcome
    // belongs to the unrelated namespace and must not count for the target.
    logRetrievalEvent(db, {
      sessionId: "session-scoped-insights-cross-namespace",
      toolName: "memory_query",
      queryText: "scoped",
      resultIds: [target.id, unrelated.id],
      resultNamespaces: ["projects/scoped-insights", "clients/unrelated"],
      resultRanks: [1, 2],
    });
    logRetrievalOutcome(db, "session-scoped-insights-cross-namespace", {
      outcomeType: "write_in_result_namespace",
      namespace: "clients/unrelated",
    });

    // A same-namespace outcome on another event should still be associated.
    logRetrievalEvent(db, {
      sessionId: "session-scoped-insights-same-namespace",
      toolName: "memory_query",
      queryText: "scoped",
      resultIds: [target.id],
      resultNamespaces: ["projects/scoped-insights"],
      resultRanks: [1],
    });
    logRetrievalOutcome(db, "session-scoped-insights-same-namespace", {
      outcomeType: "write_in_result_namespace",
      namespace: "projects/scoped-insights",
    });

    // Keep a larger unrelated corpus in the fixture so the namespace-scoped
    // path is exercised against more than one result/event.
    for (let index = 0; index < 64; index += 1) {
      const namespace = `clients/unrelated-${index}`;
      writeState(db, namespace, "status", `unrelated large ${index}`, ["active"]);
      const entry = db
        .prepare("SELECT id FROM entries WHERE namespace = ? AND key = 'status'")
        .get(namespace) as { id: string };
      logRetrievalEvent(db, {
        sessionId: `session-scoped-insights-unrelated-${index}`,
        toolName: "memory_query",
        queryText: "unrelated",
        resultIds: [entry.id],
        resultNamespaces: [namespace],
        resultRanks: [1],
      });
    }

    const prefixRows = getInsightsByEntry(db, "projects/", 1, 1);
    expect(prefixRows).toHaveLength(1);
    expect(prefixRows[0].entry_id).toBe(target.id);
    expect(prefixRows[0].impressions).toBe(2);
    expect(prefixRows[0].write_outcomes).toBe(1);
    expect(prefixRows[0].followthrough_events).toBe(1);

    const exactRows = getInsightsByEntry(db, "projects/scoped-insights", 1, 1);
    expect(exactRows.map((row) => row.entry_id)).toEqual([target.id]);
  });

  it("respects min_impressions threshold", () => {
    writeState(db, "projects/low-impressions", "status", "low", ["active"]);
    const entry = db
      .prepare(
        "SELECT id FROM entries WHERE namespace = 'projects/low-impressions' AND key = 'status'",
      )
      .get() as { id: string };

    // Only 1 impression
    logRetrievalEvent(db, {
      sessionId: "session-min-1",
      toolName: "memory_query",
      queryText: "low",
      resultIds: [entry.id],
      resultNamespaces: ["projects/low-impressions"],
      resultRanks: [1],
    });

    // With min_impressions = 3, should not appear
    const rows = getInsightsByEntry(db, undefined, 3, 20);
    expect(rows.find((r) => r.entry_id === entry.id)).toBeUndefined();

    // With min_impressions = 1, should appear
    const rows2 = getInsightsByEntry(db, undefined, 1, 20);
    expect(rows2.find((r) => r.entry_id === entry.id)).toBeDefined();
  });

  it("does NOT count memory_orient events in impressions", () => {
    writeState(db, "projects/orient-test", "status", "orient", ["active"]);
    const entry = db
      .prepare(
        "SELECT id FROM entries WHERE namespace = 'projects/orient-test' AND key = 'status'",
      )
      .get() as { id: string };

    // Orient event has empty result_ids (as per instrumentation design)
    logRetrievalEvent(db, {
      sessionId: "session-orient",
      toolName: "memory_orient",
      resultIds: [],
      resultNamespaces: [],
      resultRanks: [],
    });

    const rows = getInsightsByEntry(db, undefined, 1, 20);
    expect(rows.find((r) => r.entry_id === entry.id)).toBeUndefined();
  });

  it("followthrough_events is bounded by impressions when multiple outcome types fire per event (fix #9)", () => {
    // Regression test: an entry with opened_result + write_in_result_namespace +
    // log_in_result_namespace all on the same retrieval event used to produce
    // (opens + write_outcomes + log_outcomes) / impressions = 3, exceeding 1.0.
    // The SQL now computes followthrough_events as the count of distinct impression
    // events that had ANY follow-through action, so the ratio is naturally ≤ 1.0.
    writeState(db, "projects/followthrough-test", "status", "ft entry", ["active"]);
    const entry = db
      .prepare(
        "SELECT id FROM entries WHERE namespace = 'projects/followthrough-test' AND key = 'status'",
      )
      .get() as { id: string };

    const now = nowUTC();

    // Two impression events, each with all three outcome types
    const eventIds = ["ft-evt-1", "ft-evt-2"];
    for (const evtId of eventIds) {
      db.prepare(
        `INSERT INTO retrieval_events (id, session_id, timestamp, tool_name, result_ids, result_namespaces, result_ranks)
         VALUES (?, 'session-ft', ?, 'memory_query', json_array(?), '[]', '[]')`,
      ).run(evtId, now, entry.id);
    }

    let idx = 0;
    for (const evtId of eventIds) {
      // opened_result (entry-scoped)
      db.prepare(
        `INSERT INTO retrieval_outcomes (id, retrieval_event_id, timestamp, outcome_type, entry_id)
         VALUES (?, ?, ?, 'opened_result', ?)`,
      ).run(`ft-out-${idx++}`, evtId, now, entry.id);

      // write_in_result_namespace (namespace-scoped, no entry_id)
      db.prepare(
        `INSERT INTO retrieval_outcomes (id, retrieval_event_id, timestamp, outcome_type)
         VALUES (?, ?, ?, 'write_in_result_namespace')`,
      ).run(`ft-out-${idx++}`, evtId, now);

      // log_in_result_namespace (namespace-scoped, no entry_id)
      db.prepare(
        `INSERT INTO retrieval_outcomes (id, retrieval_event_id, timestamp, outcome_type)
         VALUES (?, ?, ?, 'log_in_result_namespace')`,
      ).run(`ft-out-${idx++}`, evtId, now);
    }

    const rows = getInsightsByEntry(db, undefined, 1, 50);
    const row = rows.find((r) => r.entry_id === entry.id);
    expect(row).toBeDefined();
    expect(row!.impressions).toBe(2);
    // followthrough_events must not exceed impressions
    expect(row!.followthrough_events).toBeLessThanOrEqual(row!.impressions);
    expect(row!.followthrough_events).toBe(2); // both events had follow-through
    // Computed rate must be in [0, 1]
    const rate = row!.impressions > 0 ? row!.followthrough_events / row!.impressions : 0;
    expect(rate).toBeGreaterThanOrEqual(0);
    expect(rate).toBeLessThanOrEqual(1.0);
  });
});

describe("pruneRetrievalAnalytics", () => {
  it("deletes events older than retention period", () => {
    // Insert an old event (200 days ago)
    const oldTs = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare(
      `INSERT INTO retrieval_events
         (id, session_id, timestamp, tool_name, result_ids, result_namespaces, result_ranks)
       VALUES ('old-event', 'sess', ?, 'memory_query', '[]', '[]', '[]')`,
    ).run(oldTs);

    // Insert a recent event
    logRetrievalEvent(db, {
      sessionId: "sess",
      toolName: "memory_query",
      resultIds: [],
      resultNamespaces: [],
      resultRanks: [],
    });

    const beforeCount = (
      db.prepare("SELECT COUNT(*) as cnt FROM retrieval_events").get() as { cnt: number }
    ).cnt;
    expect(beforeCount).toBe(2);

    pruneRetrievalAnalytics(db, 90);

    const afterCount = (
      db.prepare("SELECT COUNT(*) as cnt FROM retrieval_events").get() as { cnt: number }
    ).cnt;
    expect(afterCount).toBe(1);

    const remaining = db
      .prepare("SELECT id FROM retrieval_events")
      .all() as Array<{ id: string }>;
    expect(remaining[0].id).not.toBe("old-event");
  });

  it("cascade-deletes outcomes when their event is pruned", () => {
    const oldTs = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare(
      `INSERT INTO retrieval_events
         (id, session_id, timestamp, tool_name, result_ids, result_namespaces, result_ranks)
       VALUES ('old-evt-2', 'sess-2', ?, 'memory_query', '[]', '[]', '[]')`,
    ).run(oldTs);

    db.prepare(
      `INSERT INTO retrieval_outcomes
         (id, retrieval_event_id, timestamp, outcome_type)
       VALUES ('old-outcome', 'old-evt-2', ?, 'opened_result')`,
    ).run(oldTs);

    pruneRetrievalAnalytics(db, 90);

    const outcomesCount = (
      db.prepare("SELECT COUNT(*) as cnt FROM retrieval_outcomes").get() as { cnt: number }
    ).cnt;
    expect(outcomesCount).toBe(0);
  });

  it("prunes stale session cursors (older than 7 days)", () => {
    const oldTs = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare(
      `INSERT INTO retrieval_sessions
         (session_id, last_event_id, last_event_timestamp, created_at)
       VALUES ('old-session', NULL, ?, ?)`,
    ).run(oldTs, oldTs);

    // Insert a recent session
    db.prepare(
      `INSERT INTO retrieval_sessions
         (session_id, last_event_id, last_event_timestamp, created_at)
       VALUES ('recent-session', NULL, ?, ?)`,
    ).run(nowUTC(), nowUTC());

    pruneRetrievalAnalytics(db, 90);

    const sessions = db
      .prepare("SELECT session_id FROM retrieval_sessions")
      .all() as Array<{ session_id: string }>;

    expect(sessions.map((s) => s.session_id)).not.toContain("old-session");
    expect(sessions.map((s) => s.session_id)).toContain("recent-session");
  });

  it("blanks free text on old retrieval_feedback rows but keeps the rows (MUNIN-422)", () => {
    const oldTs = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString();
    const insert = db.prepare(
      `INSERT INTO retrieval_feedback
         (id, session_id, feedback_type, query_text, expected_namespace, expected_key, detail, created_at)
       VALUES (?, 'sess', 'bad_results', ?, 'projects/x', 'status', ?, ?)`,
    );
    insert.run("old-fb", "old query text", "old detail", oldTs);
    insert.run("new-fb", "new query text", "new detail", nowUTC());

    pruneRetrievalAnalytics(db, 90);

    const rows = db
      .prepare(
        "SELECT id, feedback_type, query_text, detail, expected_namespace, expected_key FROM retrieval_feedback ORDER BY id",
      )
      .all() as Array<Record<string, string | null>>;
    expect(rows).toHaveLength(2);
    const oldRow = rows.find((r) => r.id === "old-fb")!;
    expect(oldRow.query_text).toBeNull();
    expect(oldRow.detail).toBeNull();
    expect(oldRow.feedback_type).toBe("bad_results");
    expect(oldRow.expected_namespace).toBe("projects/x");
    expect(oldRow.expected_key).toBe("status");
    const newRow = rows.find((r) => r.id === "new-fb")!;
    expect(newRow.query_text).toBe("new query text");
    expect(newRow.detail).toBe("new detail");
  });

  it("never throws", () => {
    expect(() => pruneRetrievalAnalytics(db, 90)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// logRetrievalFeedback
// ---------------------------------------------------------------------------

describe("logRetrievalFeedback", () => {
  it("inserts feedback and returns an ID", () => {
    const id = logRetrievalFeedback(db, {
      sessionId: "session-fb-1",
      feedbackType: "bad_results",
      queryText: "test query",
      detail: "results were irrelevant",
    });

    expect(id).toBeTruthy();

    const row = db
      .prepare("SELECT * FROM retrieval_feedback WHERE id = ?")
      .get(id) as Record<string, unknown>;
    expect(row.feedback_type).toBe("bad_results");
    expect(row.query_text).toBe("test query");
    expect(row.detail).toBe("results were irrelevant");
    expect(row.session_id).toBe("session-fb-1");
    expect(row.retrieval_event_id).toBeNull(); // no prior event
  });

  it("masks secret-shaped values in query_text and detail (MUNIN-422)", () => {
    const token = "ghp_" + "Q".repeat(36);
    const id = logRetrievalFeedback(db, {
      sessionId: "session-fb-redact",
      feedbackType: "bad_results",
      queryText: `lookup ${token}`,
      detail: `I pasted ${token}`,
    });
    const row = db
      .prepare("SELECT query_text, detail FROM retrieval_feedback WHERE id = ?")
      .get(id) as { query_text: string; detail: string };
    expect(row.query_text).not.toContain(token);
    expect(row.detail).not.toContain(token);
  });

  it("auto-links to most recent retrieval event in session within window", () => {
    const eventId = logRetrievalEvent(db, {
      sessionId: "session-fb-2",
      toolName: "memory_query",
      queryText: "find something",
      resultIds: ["id-1"],
      resultNamespaces: ["projects/foo"],
      resultRanks: [1],
    });

    const fbId = logRetrievalFeedback(db, {
      sessionId: "session-fb-2",
      feedbackType: "missing_result",
      expectedNamespace: "projects/bar",
      expectedKey: "status",
    });

    expect(fbId).toBeTruthy();
    const row = db
      .prepare("SELECT * FROM retrieval_feedback WHERE id = ?")
      .get(fbId) as Record<string, unknown>;
    expect(row.retrieval_event_id).toBe(eventId);
    expect(row.expected_namespace).toBe("projects/bar");
    expect(row.expected_key).toBe("status");
  });

  it("does not link to event outside correlation window", () => {
    // Insert an event with a timestamp far in the past
    const oldTimestamp = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    db.prepare(
      `INSERT INTO retrieval_events
         (id, session_id, timestamp, tool_name, result_ids, result_namespaces, result_ranks)
       VALUES ('old-event', 'session-fb-3', ?, 'memory_query', '[]', '[]', '[]')`,
    ).run(oldTimestamp);
    db.prepare(
      `INSERT INTO retrieval_sessions (session_id, last_event_id, last_event_timestamp, created_at)
       VALUES ('session-fb-3', 'old-event', ?, ?)`,
    ).run(oldTimestamp, oldTimestamp);

    const fbId = logRetrievalFeedback(db, {
      sessionId: "session-fb-3",
      feedbackType: "stale_results",
    });

    const row = db
      .prepare("SELECT * FROM retrieval_feedback WHERE id = ?")
      .get(fbId) as Record<string, unknown>;
    expect(row.retrieval_event_id).toBeNull();
  });

  it("stores all optional fields", () => {
    const id = logRetrievalFeedback(db, {
      sessionId: "session-fb-4",
      feedbackType: "missing_result",
      queryText: "find the project",
      expectedNamespace: "projects/hugin",
      expectedKey: "status",
      expectedEntryId: "uuid-123",
      detail: "should have found hugin status",
    });

    const row = db
      .prepare("SELECT * FROM retrieval_feedback WHERE id = ?")
      .get(id) as Record<string, unknown>;
    expect(row.expected_namespace).toBe("projects/hugin");
    expect(row.expected_key).toBe("status");
    expect(row.expected_entry_id).toBe("uuid-123");
    expect(row.detail).toBe("should have found hugin status");
  });

  it("records good_results feedback", () => {
    const id = logRetrievalFeedback(db, {
      sessionId: "session-fb-5",
      feedbackType: "good_results",
      detail: "exactly what I needed",
    });

    const row = db
      .prepare("SELECT * FROM retrieval_feedback WHERE id = ?")
      .get(id) as Record<string, unknown>;
    expect(row.feedback_type).toBe("good_results");
  });
});

// ---------------------------------------------------------------------------
// getRetrievalAggregates
// ---------------------------------------------------------------------------

describe("getRetrievalAggregates", () => {
  it("returns zero counts on empty DB", () => {
    const agg = getRetrievalAggregates(db);
    expect(agg.total_events).toBe(0);
    expect(agg.total_outcomes).toBe(0);
    expect(agg.reformulation_count).toBe(0);
    expect(agg.positive_outcome_count).toBe(0);
    expect(agg.total_feedback).toBe(0);
    expect(agg.feedback_counts).toEqual({});
  });

  it("counts events and outcomes correctly", () => {
    const eventId = logRetrievalEvent(db, {
      sessionId: "agg-session",
      toolName: "memory_query",
      queryText: "test",
      resultIds: ["id-1"],
      resultNamespaces: ["projects/foo"],
      resultRanks: [1],
    });

    logRetrievalOutcome(db, "agg-session", {
      outcomeType: "opened_result",
      entryId: "id-1",
      namespace: "projects/foo",
    });

    const agg = getRetrievalAggregates(db);
    expect(agg.total_events).toBe(1);
    expect(agg.total_outcomes).toBe(1);
    expect(agg.positive_outcome_count).toBe(1);
    expect(agg.reformulation_count).toBe(0);
  });

  it("counts reformulations", () => {
    // First query — no outcomes
    logRetrievalEvent(db, {
      sessionId: "reform-session",
      toolName: "memory_query",
      queryText: "bad query",
      resultIds: ["id-1"],
      resultNamespaces: ["projects/foo"],
      resultRanks: [1],
    });

    // Second query in same session — triggers reformulation detection
    logRetrievalEvent(db, {
      sessionId: "reform-session",
      toolName: "memory_query",
      queryText: "better query",
      resultIds: ["id-2"],
      resultNamespaces: ["projects/bar"],
      resultRanks: [1],
    });

    const agg = getRetrievalAggregates(db);
    expect(agg.reformulation_count).toBe(1);
  });

  it("counts feedback by type", () => {
    logRetrievalFeedback(db, {
      sessionId: "fb-agg-1",
      feedbackType: "bad_results",
    });
    logRetrievalFeedback(db, {
      sessionId: "fb-agg-2",
      feedbackType: "bad_results",
    });
    logRetrievalFeedback(db, {
      sessionId: "fb-agg-3",
      feedbackType: "good_results",
    });

    const agg = getRetrievalAggregates(db);
    expect(agg.total_feedback).toBe(3);
    expect(agg.feedback_counts.bad_results).toBe(2);
    expect(agg.feedback_counts.good_results).toBe(1);
  });

  it("respects time window filters", () => {
    logRetrievalFeedback(db, {
      sessionId: "window-1",
      feedbackType: "good_results",
    });

    const futureDate = new Date(Date.now() + 86400000).toISOString();
    const agg = getRetrievalAggregates(db, futureDate);
    expect(agg.total_feedback).toBe(0);
  });
});
