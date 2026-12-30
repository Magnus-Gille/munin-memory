import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ownerContext, type AccessContext } from "../src/access.js";
import { initDatabase, writeState } from "../src/db.js";
import { buildOverwriteReport } from "../src/overwrite-report.js";
import { approveReviewProposal, createReviewProposal } from "../src/review-inbox.js";
import { registerTools } from "../src/tools.js";
import { createTestStorage } from "./helpers/test-storage.js";

const storage = createTestStorage("overwrite-report");
let db: Database.Database;

type Handler = (request: unknown) => Promise<{ content: Array<{ text: string }> }>;

/** A connected agent: its own session, and optionally its own client. */
function agent(sessionId: string, ctx: AccessContext = ownerContext()) {
  const server = new Server({ name: "overwrites", version: "0" }, { capabilities: { tools: {} } });
  registerTools(server, db, sessionId, ctx);
  const handler = (server as unknown as { _requestHandlers: Map<string, Handler> })._requestHandlers.get("tools/call")!;
  return async (name: string, args: Record<string, unknown>) => {
    const response = await handler({ method: "tools/call", params: { name, arguments: args } });
    const body = JSON.parse(response.content[0].text) as { ok: boolean; updated_at: string };
    expect(body.ok, response.content[0].text).toBe(true);
    return body;
  };
}

const report = () => buildOverwriteReport(db, 30).rows;

beforeEach(() => {
  storage.cleanup();
  db = initDatabase(storage.path);
});

afterEach(() => {
  db.close();
  storage.cleanup();
});

describe("blind overwrite measurement (MUNIN-471)", () => {
  it("separates guarded updates, own updates and updates over another session's version", async () => {
    const a = agent("session-a");
    const b = agent("session-b");
    const entry = { namespace: "documents/shared", key: "page" };
    await a("memory_write", { ...entry, content: "first" });
    await a("memory_write", { ...entry, content: "own overwrite" });
    const last = await b("memory_write", { ...entry, content: "blind overwrite" });
    await a("memory_write", { ...entry, content: "guarded", expected_updated_at: last.updated_at });
    await b("memory_write", { ...entry, patch: { content_append: "blind patch" } });

    expect(report()).toEqual([{
      namespace_root: "documents", status_key: false, updates: 4, without_cas: 3,
      replaced_other_principal: 0, replaced_other_session: 2, previous_writer_unknown: 0,
      median_replaced_age_seconds: expect.any(Number),
    }]);
  });

  it("counts memory_update_status without expected_updated_at as unguarded", async () => {
    const status = { namespace: "projects/shared", lifecycle: "active", phase: "Build", current_work: "x" };
    await agent("session-a")("memory_update_status", status);
    const second = await agent("session-b")("memory_update_status", { ...status, phase: "Test" });
    await agent("session-a")("memory_update_status", { ...status, phase: "Ship", expected_updated_at: second.updated_at });

    expect(report()).toMatchObject([{ namespace_root: "projects", status_key: true, updates: 2, without_cas: 1, replaced_other_session: 1 }]);
  });

  it("reports another principal's version, and does not count a write after a delete", async () => {
    const owner = agent("session-a");
    writeState(db, "documents/p", "k", "by another principal", [], "agent:other");
    await owner("memory_write", { namespace: "documents/p", key: "k", content: "replaced" });
    const preview = await owner("memory_delete", { namespace: "documents/p", key: "k" }) as unknown as { delete_token: string };
    await owner("memory_delete", { namespace: "documents/p", key: "k", delete_token: preview.delete_token });
    await owner("memory_write", { namespace: "documents/p", key: "k", content: "new" });

    expect(report()).toMatchObject([{ updates: 1, without_cas: 1, replaced_other_principal: 1, replaced_other_session: 0 }]);
  });

  it("leaves out older and server-internal writes, and treats an unrecorded predecessor as unknown", async () => {
    const owner = ownerContext().principalId;
    writeState(db, "documents/old", "k", "one", [], owner);
    writeState(db, "documents/old", "k", "two", [], owner);
    expect(report()).toEqual([]);
    await agent("session-a")("memory_write", { namespace: "documents/old", key: "k", content: "three" });
    expect(report()).toMatchObject([{ updates: 1, without_cas: 1, replaced_other_session: 0, previous_writer_unknown: 1, median_replaced_age_seconds: null }]);
  });

  it("counts another client, but calls writers without a session unknown", async () => {
    const http = (clientId: string) => agent("time-bucket", { ...ownerContext(), clientId, writerSessionId: null });
    const entry = { namespace: "documents/http", key: "k" };
    await http("client-a")("memory_write", { ...entry, content: "one" });
    await http("client-a")("memory_write", { ...entry, content: "two" });
    await http("client-b")("memory_write", { ...entry, content: "three" });
    expect(report()).toMatchObject([{ without_cas: 2, replaced_other_session: 1, previous_writer_unknown: 1 }]);
  });

  it("tells stdio from an HTTP client that sends no session", async () => {
    const entry = { namespace: "documents/mixed", key: "k" };
    await agent("stdio-session")("memory_write", { ...entry, content: "one" });
    await agent("time-bucket", { ...ownerContext(), clientId: "client-a", writerSessionId: null })("memory_write", { ...entry, content: "two" });
    await agent("stdio-session")("memory_write", { ...entry, content: "three" });
    expect(report()).toMatchObject([{ without_cas: 2, replaced_other_session: 2, previous_writer_unknown: 0 }]);
  });

  it("records an approved proposal as a write by the approving session", async () => {
    const entry = { namespace: "documents/reviewed", key: "k" };
    await agent("session-a")("memory_write", { ...entry, content: "one" });
    const proposal = createReviewProposal(db, {
      creatorPrincipalId: "owner", operation: { action: "memory_write", ...entry, content: "two", tags: [] }, classification: "internal",
      confidence: 0.9, reasons: [], sourceRefs: [], sourceExcerpt: "two", sourceHash: "sha256:x",
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    // memory_review was removed (MUNIN-488); approve through the review-inbox
    // function directly, applying the proposal as session-b with no CAS.
    const approved = approveReviewProposal(
      db,
      proposal.id,
      "owner",
      (approvedProposal) => {
        const operation = approvedProposal.current_operation;
        if (!operation || operation.action !== "memory_write") {
          return { outcome: "conflict", code: "invalid_operation", detail: "Expected a memory_write proposal." };
        }
        const written = writeState(
          db, operation.namespace, operation.key, operation.content, operation.tags ?? [], "owner",
          undefined, undefined,
          { provenance: { callerCas: false, sessionId: "session-b" } },
        );
        return {
          outcome: "applied",
          entryId: written.id!,
          entryUpdatedAt: written.updated_at!,
          priorEntrySnapshot: null,
        };
      },
      new Date().toISOString(),
    );
    expect(approved.status).toBe("approved");
    await agent("session-a")("memory_write", { ...entry, content: "three" });
    expect(report()).toMatchObject([{ updates: 2, without_cas: 2, replaced_other_session: 2, previous_writer_unknown: 0 }]);
  });

  it("limits the period but still finds a predecessor from before it", async () => {
    const entry = { namespace: "documents/time", key: "k" };
    await agent("session-a")("memory_write", { ...entry, content: "one" });
    await agent("session-b")("memory_write", { ...entry, content: "two" });
    db.prepare("UPDATE audit_log SET timestamp = '2026-01-01T00:00:00.000Z' WHERE action = 'write'").run();
    db.prepare("UPDATE audit_log SET timestamp = '2026-01-11T00:00:00.000Z' WHERE action = 'update'").run();

    const at = (now: string) => buildOverwriteReport(db, 5, now).rows;
    expect(at("2026-01-12T00:00:00.000Z")).toMatchObject([{ replaced_other_session: 1, median_replaced_age_seconds: 10 * 24 * 3600 }]);
    expect(at("2026-01-20T00:00:00.000Z")).toEqual([]);
  });

  it("does not expose the writer's session or client through memory_history", async () => {
    const a = agent("session-secret", { ...ownerContext(), clientId: "client-secret" });
    await a("memory_write", { namespace: "documents/h", key: "k", content: "one" });
    await a("memory_write", { namespace: "documents/h", key: "k", content: "two" });
    const history = JSON.stringify(await a("memory_history", { namespace: "documents/h" }));
    expect(history).toContain("documents/h");
    expect(history).not.toMatch(/session-secret|client-secret|used_cas/);
    expect(db.prepare("SELECT used_cas, client_id, session_id FROM audit_log WHERE action = 'update'").get())
      .toEqual({ used_cas: 0, client_id: "client-secret", session_id: "session-secret" });
  });
});
