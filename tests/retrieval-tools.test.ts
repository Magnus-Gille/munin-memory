import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import Database from "better-sqlite3";
import { unlinkSync, existsSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { AccessContext } from "../src/access.js";
import { initDatabase, writeState } from "../src/db.js";
import { registerTools } from "../src/tools.js";
import { createTestStorage } from "./helpers/test-storage.js";

const TEST_STORAGE = createTestStorage("retrieval-tools");
const TEST_DB_PATH = TEST_STORAGE.path;

function cleanupTestDb() {
  for (const suffix of ["", "-wal", "-shm"]) {
    const path = TEST_DB_PATH + suffix;
    if (existsSync(path)) unlinkSync(path);
  }
}

let db: Database.Database;
let server: Server;

afterAll(TEST_STORAGE.cleanup);

async function callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const handler = (server as unknown as { _requestHandlers: Map<string, Function> })._requestHandlers?.get("tools/call");
  if (handler) {
    return await handler({ method: "tools/call", params: { name, arguments: args } });
  }
  throw new Error("Cannot access tool handler");
}

function parseToolResponse(response: unknown): unknown {
  const resp = response as { content: Array<{ text: string }> };
  return JSON.parse(resp.content[0].text);
}

const SESSION_ID = "test-session-instrumentation";

beforeEach(() => {
  cleanupTestDb();
  db = initDatabase(TEST_DB_PATH);
  server = new Server(
    { name: "test-munin", version: "0.0.1" },
    { capabilities: { tools: {} } },
  );
  registerTools(server, db, SESSION_ID);
});

afterEach(() => {
  db.close();
  cleanupTestDb();
});

describe("memory_query instrumentation", () => {
  it("logs a retrieval event after a query", async () => {
    // Write an entry to search for
    writeState(db, "projects/test", "status", "a test project", ["active"]);

    await callTool("memory_query", { query: "test project" });

    const events = db
      .prepare("SELECT * FROM retrieval_events WHERE session_id = ? AND tool_name = 'memory_query'")
      .all(SESSION_ID) as Array<Record<string, unknown>>;

    expect(events.length).toBeGreaterThan(0);
    const evt = events[0];
    expect(evt.query_text).toBe("test project");
    // result_ids is a JSON array
    const resultIds = JSON.parse(evt.result_ids as string) as string[];
    expect(Array.isArray(resultIds)).toBe(true);
  });

  it("logs continuation pages without marking the prior page query_reformulated", async () => {
    for (let index = 0; index < 15; index += 1) {
      writeState(db, `projects/query-page-${index}`, "status", `paged continuation corpus ${index}`, ["active"]);
    }

    const first = parseToolResponse(await callTool("memory_query", {
      query: "paged continuation corpus",
      search_mode: "lexical",
      limit: 10,
    })) as { next_cursor: string | null; has_more: boolean };
    expect(first.has_more).toBe(true);
    expect(typeof first.next_cursor).toBe("string");

    await callTool("memory_query", { cursor: first.next_cursor! });

    const events = db.prepare(
      `SELECT id, detail
         FROM retrieval_events
        WHERE session_id = ? AND tool_name = 'memory_query'
        ORDER BY rowid ASC`,
    ).all(SESSION_ID) as Array<{ id: string; detail: string | null }>;
    expect(events).toHaveLength(2);

    const reformulations = db.prepare(
      `SELECT COUNT(*) AS count
         FROM retrieval_outcomes
        WHERE retrieval_event_id = ? AND outcome_type = 'query_reformulated'`,
    ).get(events[0].id) as { count: number };
    expect(reformulations.count).toBe(0);
    expect(events[0].detail).toBeNull();
    expect(JSON.parse(events[1].detail ?? "{}")).toMatchObject({ pagination_continuation: true });
  });

  it("logs no event when sessionId is not provided", async () => {
    // Create server without sessionId
    const serverNoSession = new Server(
      { name: "test-munin", version: "0.0.1" },
      { capabilities: { tools: {} } },
    );
    registerTools(serverNoSession, db); // no sessionId

    const handler = (serverNoSession as unknown as { _requestHandlers: Map<string, Function> })._requestHandlers?.get("tools/call");
    await handler!({ method: "tools/call", params: { name: "memory_query", arguments: { query: "anything" } } });

    const count = (
      db.prepare("SELECT COUNT(*) as cnt FROM retrieval_events").get() as { cnt: number }
    ).cnt;
    expect(count).toBe(0);
  });
});

describe("memory_orient instrumentation", () => {
  it("logs a retrieval event for orient calls", async () => {
    await callTool("memory_orient");

    const events = db
      .prepare("SELECT * FROM retrieval_events WHERE session_id = ? AND tool_name = 'memory_orient'")
      .all(SESSION_ID) as Array<Record<string, unknown>>;

    expect(events.length).toBeGreaterThan(0);
    // Orient events have empty result_ids
    expect(JSON.parse(events[0].result_ids as string)).toEqual([]);
  });
});

describe("memory_attention instrumentation", () => {
  it("logs a retrieval event for attention calls", async () => {
    // Create a tracked namespace with a status entry
    writeState(db, "projects/blocked-proj", "status", "blocked on something", ["blocked"]);

    await callTool("memory_attention");

    const events = db
      .prepare("SELECT * FROM retrieval_events WHERE session_id = ? AND tool_name = 'memory_attention'")
      .all(SESSION_ID) as Array<Record<string, unknown>>;

    expect(events.length).toBeGreaterThan(0);
  });
});

describe("memory_read outcome logging", () => {
  it("logs opened_result outcome when an entry is found", async () => {
    // First log a query event so there is a session cursor
    writeState(db, "projects/outcome-test", "status", "outcome test", ["active"]);
    await callTool("memory_query", { query: "outcome test" });

    // Now read the entry — should log an opened_result outcome
    await callTool("memory_read", { namespace: "projects/outcome-test", key: "status" });

    const outcomes = db
      .prepare(
        `SELECT ro.* FROM retrieval_outcomes ro
         JOIN retrieval_events re ON re.id = ro.retrieval_event_id
         WHERE re.session_id = ? AND ro.outcome_type = 'opened_result'`,
      )
      .all(SESSION_ID) as Array<Record<string, unknown>>;

    expect(outcomes.length).toBeGreaterThan(0);
  });

  it("does not log outcome when entry is not found", async () => {
    // Establish session cursor
    await callTool("memory_query", { query: "something" });

    await callTool("memory_read", { namespace: "projects/nonexistent", key: "status" });

    const outcomes = db
      .prepare(
        `SELECT ro.* FROM retrieval_outcomes ro
         JOIN retrieval_events re ON re.id = ro.retrieval_event_id
         WHERE re.session_id = ? AND ro.outcome_type = 'opened_result'`,
      )
      .all(SESSION_ID) as Array<Record<string, unknown>>;

    expect(outcomes).toHaveLength(0);
  });
});

describe("memory_get outcome logging", () => {
  it("logs opened_result outcome when an entry is found by ID", async () => {
    writeState(db, "projects/get-test", "status", "get test entry", ["active"]);
    const entry = db
      .prepare("SELECT id FROM entries WHERE namespace = 'projects/get-test' AND key = 'status'")
      .get() as { id: string };

    // Establish session cursor
    await callTool("memory_query", { query: "get test" });

    await callTool("memory_get", { id: entry.id });

    const outcomes = db
      .prepare(
        `SELECT ro.* FROM retrieval_outcomes ro
         JOIN retrieval_events re ON re.id = ro.retrieval_event_id
         WHERE re.session_id = ? AND ro.outcome_type = 'opened_result'`,
      )
      .all(SESSION_ID) as Array<Record<string, unknown>>;

    expect(outcomes.length).toBeGreaterThan(0);
    expect(outcomes.some((o) => o.entry_id === entry.id)).toBe(true);
  });
});

describe("memory_write outcome logging", () => {
  it("logs write_in_result_namespace outcome after a write", async () => {
    // Establish session cursor
    await callTool("memory_query", { query: "write outcome" });

    await callTool("memory_write", {
      namespace: "projects/write-outcome",
      key: "status",
      content: "written after query",
      tags: ["active"],
    });

    const outcomes = db
      .prepare(
        `SELECT ro.* FROM retrieval_outcomes ro
         JOIN retrieval_events re ON re.id = ro.retrieval_event_id
         WHERE re.session_id = ? AND ro.outcome_type = 'write_in_result_namespace'`,
      )
      .all(SESSION_ID) as Array<Record<string, unknown>>;

    expect(outcomes.length).toBeGreaterThan(0);
    expect(outcomes.some((o) => o.namespace === "projects/write-outcome")).toBe(true);
  });
});

describe("memory_log outcome logging", () => {
  it("logs log_in_result_namespace outcome after a log entry", async () => {
    // Establish session cursor
    await callTool("memory_query", { query: "log outcome" });

    await callTool("memory_log", {
      namespace: "projects/log-outcome",
      content: "a log entry",
    });

    const outcomes = db
      .prepare(
        `SELECT ro.* FROM retrieval_outcomes ro
         JOIN retrieval_events re ON re.id = ro.retrieval_event_id
         WHERE re.session_id = ? AND ro.outcome_type = 'log_in_result_namespace'`,
      )
      .all(SESSION_ID) as Array<Record<string, unknown>>;

    expect(outcomes.length).toBeGreaterThan(0);
    expect(outcomes.some((o) => o.namespace === "projects/log-outcome")).toBe(true);
  });
});


// -----------------------------------------------------------------------
// Helper: create a callTool bound to a given AccessContext
// -----------------------------------------------------------------------
function makeCallTool(
  db: Database.Database,
  ctx: AccessContext,
  sid = "test-session-owner",
): (name: string, args?: Record<string, unknown>) => Promise<unknown> {
  const s = new Server(
    { name: "test-munin-unused", version: "0.0.1" },
    { capabilities: { tools: {} } },
  );
  registerTools(s, db, sid, ctx);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const handler = (
      s as unknown as { _requestHandlers: Map<string, Function> }
    )._requestHandlers?.get("tools/call");
    if (!handler) throw new Error("no handler");
    return handler({ method: "tools/call", params: { name, arguments: args } });
  };
}

function ownerCtx(): AccessContext {
  return { principalId: "owner", principalType: "owner", accessibleNamespaces: [] };
}

function agentCtx(): AccessContext {
  return {
    principalId: "agent:test",
    principalType: "agent",
    accessibleNamespaces: [{ pattern: "projects/*", permissions: "rw" }],
  };
}

/**
 * Seed `count` impression events (memory_query, no outcomes) for `entryId`.
 * Returns a fresh-enough ISO timestamp so the rolling window covers them.
 */
function seedImpressions(
  db: Database.Database,
  entryId: string,
  count: number,
  prefix: string,
): void {
  const now = new Date().toISOString();
  for (let i = 0; i < count; i++) {
    db.prepare(
      `INSERT INTO retrieval_events (id, session_id, timestamp, tool_name, result_ids, result_namespaces, result_ranks)
       VALUES (?, ?, ?, 'memory_query', json_array(?), '[]', '[]')`,
    ).run(`evt-${prefix}-${i}`, `sess-${prefix}`, now, entryId);
  }
}



// -----------------------------------------------------------------------
// memory_orient — retrieved_unused maintenance signal
// -----------------------------------------------------------------------
describe("memory_orient — retrieved_unused maintenance signal", () => {
  it("includes retrieved_unused in maintenance_needed when >=3 entries qualify (owner)", async () => {
    const call = makeCallTool(db, ownerCtx());

    for (const label of ["a", "b", "c"]) {
      writeState(db, `projects/orient-unused-${label}`, "status", `orient unused ${label}`, ["active"]);
      const id = (db.prepare(`SELECT id FROM entries WHERE namespace = 'projects/orient-unused-${label}' AND key = 'status'`).get() as { id: string }).id;
      seedImpressions(db, id, 5, `oru-${label}`);
    }

    const raw = await call("memory_orient", {});
    const result = parseToolResponse(raw) as { maintenance_needed?: Array<{ issue: string }> };
    const item = (result.maintenance_needed ?? []).find((m) => m.issue === "retrieved_unused");
    expect(item).toBeDefined();
  });

  it("does NOT include retrieved_unused when exactly 2 entries qualify (below orient threshold)", async () => {
    const call = makeCallTool(db, ownerCtx());

    for (const label of ["x", "y"]) {
      writeState(db, `projects/orient-two-${label}`, "status", `orient two ${label}`, ["active"]);
      const id = (db.prepare(`SELECT id FROM entries WHERE namespace = 'projects/orient-two-${label}' AND key = 'status'`).get() as { id: string }).id;
      seedImpressions(db, id, 5, `ot2-${label}`);
    }

    const raw = await call("memory_orient", {});
    const result = parseToolResponse(raw) as { maintenance_needed?: Array<{ issue: string }> };
    const item = (result.maintenance_needed ?? []).find((m) => m.issue === "retrieved_unused");
    expect(item).toBeUndefined();
  });

  it("does NOT include retrieved_unused for non-owner context", async () => {
    const call = makeCallTool(db, agentCtx());

    for (const label of ["p", "q", "r"]) {
      writeState(db, `projects/orient-agent-${label}`, "status", `orient agent ${label}`, ["active"]);
      const id = (db.prepare(`SELECT id FROM entries WHERE namespace = 'projects/orient-agent-${label}' AND key = 'status'`).get() as { id: string }).id;
      seedImpressions(db, id, 5, `oag-${label}`);
    }

    const raw = await call("memory_orient", {});
    const result = parseToolResponse(raw) as { maintenance_needed?: Array<{ issue: string }> };
    const item = (result.maintenance_needed ?? []).find((m) => m.issue === "retrieved_unused");
    expect(item).toBeUndefined();
  });

  it("does NOT include meta/* entries in orient retrieved_unused signal", async () => {
    const call = makeCallTool(db, ownerCtx());

    // Only meta/ entries qualify — should not trigger
    for (const label of ["d", "e", "f"]) {
      writeState(db, `meta/orient-meta-${label}`, "notes", `orient meta ${label}`, []);
      const id = (db.prepare(`SELECT id FROM entries WHERE namespace = 'meta/orient-meta-${label}' AND key = 'notes'`).get() as { id: string }).id;
      seedImpressions(db, id, 5, `ometa-${label}`);
    }

    const raw = await call("memory_orient", {});
    const result = parseToolResponse(raw) as { maintenance_needed?: Array<{ issue: string }> };
    const item = (result.maintenance_needed ?? []).find((m) => m.issue === "retrieved_unused");
    expect(item).toBeUndefined();
  });
});


// -----------------------------------------------------------------------
// memory_orient — untracked_namespace_cluster maintenance signal
// -----------------------------------------------------------------------
describe("memory_orient — untracked_namespace_cluster maintenance signal", () => {
  function seedClusters(labels: string[]) {
    for (const label of labels) {
      writeState(db, `${label}/a`, "k1", "x", []);
      writeState(db, `${label}/b`, "k2", "x", []);
      writeState(db, `${label}/c`, "k3", "x", []);
    }
  }

  it("fires when >=3 untracked clusters exist (owner)", async () => {
    const call = makeCallTool(db, ownerCtx());
    seedClusters(["recipes", "hobby", "garden"]);

    const raw = await call("memory_orient", {});
    const result = parseToolResponse(raw) as { maintenance_needed?: Array<{ issue: string }> };
    const item = (result.maintenance_needed ?? []).find((m) => m.issue === "untracked_namespace_cluster");
    expect(item).toBeDefined();
  });

  it("does NOT fire below the cluster threshold (2 clusters)", async () => {
    const call = makeCallTool(db, ownerCtx());
    seedClusters(["recipes", "hobby"]);

    const raw = await call("memory_orient", {});
    const result = parseToolResponse(raw) as { maintenance_needed?: Array<{ issue: string }> };
    const item = (result.maintenance_needed ?? []).find((m) => m.issue === "untracked_namespace_cluster");
    expect(item).toBeUndefined();
  });

  it("does NOT fire for a non-owner principal", async () => {
    const call = makeCallTool(db, agentCtx());
    seedClusters(["recipes", "hobby", "garden"]);

    const raw = await call("memory_orient", {});
    const result = parseToolResponse(raw) as { maintenance_needed?: Array<{ issue: string }> };
    const item = (result.maintenance_needed ?? []).find((m) => m.issue === "untracked_namespace_cluster");
    expect(item).toBeUndefined();
  });
});

// -----------------------------------------------------------------------
// Codex review fix — issue 1, orient half (#163 followup)
// -----------------------------------------------------------------------

describe("fix #1 — non-owner home prefixes excluded from owner untracked proposal", () => {
  it("orient does NOT fire untracked_namespace_cluster for a non-owner home prefix", async () => {
    const call = makeCallTool(db, ownerCtx());

    for (const pid of ["alice", "bob", "cat"]) {
      db.prepare(
        `INSERT INTO principals (id, principal_id, principal_type, namespace_rules, created_at)
         VALUES (?, ?, 'family', ?, ?)`,
      ).run(`pid-${pid}`, pid, JSON.stringify([{ pattern: `family/${pid}/*`, permissions: "rw" }]), new Date().toISOString());
      writeState(db, `family/${pid}/a`, "k1", "x", []);
      writeState(db, `family/${pid}/b`, "k2", "x", []);
      writeState(db, `family/${pid}/c`, "k3", "x", []);
    }

    const raw = await call("memory_orient", {});
    const result = parseToolResponse(raw) as { maintenance_needed?: Array<{ issue: string; suggestion: string }> };
    const item = (result.maintenance_needed ?? []).find(
      (m) => m.issue === "untracked_namespace_cluster" && m.suggestion.includes("family"),
    );
    expect(item).toBeUndefined();
  });
});
