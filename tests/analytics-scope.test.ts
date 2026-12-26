import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { isAnalyticsExcludedCall, isAnalyticsExcludedNamespace } from "../src/analytics-scope.js";
import { ownerContext } from "../src/access.js";
import { initDatabase, writeState } from "../src/db.js";
import { registerTools } from "../src/tools.js";
import { createTestStorage } from "./helpers/test-storage.js";

const storage = createTestStorage("analytics-scope");
let db: Database.Database;
let server: Server;

afterAll(storage.cleanup);

async function call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const handlers = (server as unknown as {
    _requestHandlers: Map<string, (request: unknown) => Promise<{ content: Array<{ text: string }> }>>;
  })._requestHandlers;
  const response = await handlers.get("tools/call")!({
    method: "tools/call",
    params: { name, arguments: args },
  });
  return JSON.parse(response.content[0].text) as Record<string, unknown>;
}

const count = (table: string): number =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

beforeEach(() => {
  vi.stubEnv("MUNIN_ANALYTICS_EXCLUDE_NAMESPACES", undefined);
  db = initDatabase(storage.path);
  for (const table of ["retrieval_events", "retrieval_outcomes", "retrieval_sessions", "tool_calls", "entries"]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  server = new Server({ name: "test", version: "0" }, { capabilities: { tools: {} } });
  registerTools(server, db, "analytics-scope-session");
});

afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
});

describe("excluded namespaces", () => {
  it("matches stored namespaces and query filters, but not look-alikes", () => {
    for (const ns of ["tasks", "tasks/", "tasks/a", "tasks/a/b"]) {
      expect(isAnalyticsExcludedNamespace(ns), ns).toBe(true);
    }
    for (const ns of ["tasks-old", "projects/tasks", "", undefined, null]) {
      expect(isAnalyticsExcludedNamespace(ns), String(ns)).toBe(false);
    }
  });

  it("can be configured, and an empty value records everything", () => {
    vi.stubEnv("MUNIN_ANALYTICS_EXCLUDE_NAMESPACES", "queue/*, bots/x");
    expect(isAnalyticsExcludedNamespace("queue/1")).toBe(true);
    expect(isAnalyticsExcludedNamespace("bots/x")).toBe(true);
    expect(isAnalyticsExcludedNamespace("bots/xy")).toBe(false);
    expect(isAnalyticsExcludedNamespace("tasks/1")).toBe(false);
    vi.stubEnv("MUNIN_ANALYTICS_EXCLUDE_NAMESPACES", "");
    expect(isAnalyticsExcludedNamespace("tasks/1")).toBe(false);
  });

  it("excludes a batch only when every item is excluded", () => {
    const read = (namespace: string) => ({ namespace, key: "status" });
    expect(isAnalyticsExcludedCall({ reads: [read("tasks/a"), read("tasks/b")] })).toBe(true);
    expect(isAnalyticsExcludedCall({ reads: [read("tasks/a"), read("projects/b")] })).toBe(false);
    for (const args of [undefined, null, {}, { reads: [] }, { reads: [null] }, { namespace: 3 }]) {
      expect(isAnalyticsExcludedCall(args)).toBe(false);
    }
  });
});

describe("tool calls", () => {
  it("answers queue polling without recording it", async () => {
    writeState(db, "tasks/a", "status", "queued job", ["pending"]);
    const query = await call("memory_query", { namespace: "tasks/", tags: ["pending"] });
    expect(query.total_matched).toBe(1);
    await call("memory_read", { namespace: "tasks/a", key: "status" });
    await call("memory_read_batch", { reads: [{ namespace: "tasks/a", key: "status" }] });
    await call("memory_write", { namespace: "tasks/_heartbeat", key: "status", content: "alive" });
    expect(["retrieval_events", "retrieval_outcomes", "tool_calls"].map(count)).toEqual([0, 0, 0]);
  });

  it("does not let queue reads count as follow-up on an ordinary query", async () => {
    writeState(db, "projects/a", "status", "ordinary project", ["active"]);
    writeState(db, "tasks/a", "status", "queued job", ["pending"]);
    await call("memory_query", { query: "ordinary project" });
    await call("memory_read", { namespace: "tasks/a", key: "status" });
    expect(count("retrieval_outcomes")).toBe(0);
    await call("memory_read", { namespace: "projects/a", key: "status" });
    expect(count("retrieval_outcomes")).toBe(1);
    expect(count("retrieval_events")).toBe(1);
    expect(count("tool_calls")).toBe(2);
  });

  it("stores the authenticated client and the single namespace, not what the caller claims", async () => {
    const ctx = { ...ownerContext(), clientId: "client-a" };
    server = new Server({ name: "test", version: "0" }, { capabilities: { tools: {} } });
    registerTools(server, db, "analytics-scope-session", ctx);
    const read = (namespace: string) => ({ namespace, key: "status" });
    await call("memory_read", { ...read("projects/a"), client_id: "forged", clientId: "forged" });
    await call("memory_read_batch", { reads: [read("projects/b"), read("projects/b")] });
    await call("memory_read_batch", { reads: [read("projects/b"), read("projects/c")] });
    await call("memory_read", read("not a namespace!"));
    const rows = db.prepare("SELECT client_id, namespace FROM tool_calls ORDER BY rowid").all();
    expect(rows).toEqual([
      { client_id: "client-a", namespace: "projects/a" },
      { client_id: "client-a", namespace: "projects/b" },
      { client_id: "client-a", namespace: null },
      { client_id: "client-a", namespace: null },
    ]);
  });

  it("still records failures in excluded namespaces", async () => {
    const result = await call("memory_write", { namespace: "tasks/a", key: "bad key!", content: "x" });
    expect(result.ok).toBe(false);
    expect(count("tool_calls")).toBe(1);
  });
});
