/**
 * Integration tests for multi-principal access enforcement.
 *
 * Verifies that every MCP tool correctly enforces namespace access rules.
 * This is the authorization matrix in test form.
 *
 * All tests seed data as owner first, then verify access as non-owner.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { initDatabase, writeState, replaceCrossReferences, listCommitments, storeEmbedding, vecLoaded } from "../src/db.js";
import { registerTools } from "../src/tools.js";
import type { AccessContext } from "../src/access.js";
import { ownerContext } from "../src/access.js";
import { addPrincipal } from "../src/admin-cli.js";
import {
  _setExtractorForTesting,
  resetCircuitBreaker,
  embeddingToBuffer,
  getActiveEmbeddingModel,
  getActiveEmbeddingIdentity,
} from "../src/embeddings.js";

// ---------------------------------------------------------------------------
// Infrastructure
// ---------------------------------------------------------------------------

function familyContext(): AccessContext {
  return {
    principalId: "alice",
    principalType: "family",
    accessibleNamespaces: [
      { pattern: "users/alice/*", permissions: "rw" },
      { pattern: "shared/family/*", permissions: "rw" },
    ],
  };
}

function agentContext(): AccessContext {
  return {
    principalId: "agent:heimdall",
    principalType: "agent",
    accessibleNamespaces: [
      { pattern: "projects/heimdall/*", permissions: "rw" },
    ],
  };
}

function codeHealthAgentContext(maxClassification: AccessContext["maxClassification"]): AccessContext {
  return {
    principalId: "agent:heimdall",
    principalType: "agent",
    accessibleNamespaces: [
      { pattern: "projects/heimdall/*", permissions: "rw" },
    ],
    maxClassification,
    transportType: "local",
  };
}

const codeHealthRecordTemplate = (() => {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/code-health/agent-positive.json", import.meta.url), "utf8")) as {
    records: Array<Record<string, unknown>>;
  };
  return fixture.records.find((record) => record.record_id === "ref:rec-worker")!;
})();

function codeHealthRecord(recordId: string): Record<string, unknown> {
  const suffix = recordId.replace(/^ref:/, "");
  return {
    ...structuredClone(codeHealthRecordTemplate),
    task_id: `task-${suffix}`,
    record_id: recordId,
    attempt_id: "attempt-access",
    parent_attempt_id: null,
    occurrence_id: `ref:occurrence-${suffix}`,
    observed_at: new Date(Date.now() - 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
}

function zeroAccessContext(): AccessContext {
  return {
    principalId: "anonymous",
    principalType: "external",
    accessibleNamespaces: [],
  };
}

function exactParentReadableConsumerContext(): AccessContext {
  return {
    principalId: "auditor",
    principalType: "family",
    accessibleNamespaces: [
      { pattern: "projects/reports", permissions: "read" },
    ],
    maxClassification: "internal",
    transportType: "consumer",
  };
}

const EMBEDDING_DIM = 384;
const vecProbeDb = initDatabase(":memory:");
const vecAvailable = vecLoaded();
vecProbeDb.close();

function makeEmbedding(seed: number): Float32Array {
  const arr = new Float32Array(EMBEDDING_DIM);
  for (let i = 0; i < EMBEDDING_DIM; i += 1) {
    arr[i] = Math.sin(seed * (i + 1) * 0.1) * 0.1;
  }
  let norm = 0;
  for (let i = 0; i < EMBEDDING_DIM; i += 1) norm += arr[i] * arr[i];
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < EMBEDDING_DIM; i += 1) arr[i] /= norm;
  }
  return arr;
}

function mockExtractor(text: string, _options: { pooling: string; normalize: boolean }) {
  return text.toLowerCase().includes("moonbeam")
    ? Promise.resolve({ data: makeEmbedding(1) })
    : Promise.resolve({ data: makeEmbedding(42) });
}

/**
 * Creates a server+callTool pair bound to the given access context.
 * Uses an in-memory DB passed in from the test.
 */
function makeServer(
  db: Database.Database,
  ctx: AccessContext,
): (name: string, args?: Record<string, unknown>) => Promise<unknown> {
  const server = new Server(
    { name: "test-munin-access", version: "0.0.1" },
    { capabilities: { tools: {} } },
  );
  registerTools(server, db, undefined, ctx);

  return async (name: string, args: Record<string, unknown> = {}) => {
    const handler = (
      server as unknown as { _requestHandlers: Map<string, Function> }
    )._requestHandlers?.get("tools/call");
    if (!handler) throw new Error("Cannot access tool handler");
    return handler({ method: "tools/call", params: { name, arguments: args } });
  };
}

function parse(response: unknown): unknown {
  const resp = response as { content: Array<{ text: string }> };
  return JSON.parse(resp.content[0].text);
}

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

let db: Database.Database;
let ownerCall: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
let familyCall: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
let agentCall: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
let zeroCall: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
let exactParentConsumerCall: (name: string, args?: Record<string, unknown>) => Promise<unknown>;

beforeEach(() => {
  db = initDatabase(":memory:");
  ownerCall = makeServer(db, ownerContext());
  familyCall = makeServer(db, familyContext());
  agentCall = makeServer(db, agentContext());
  zeroCall = makeServer(db, zeroAccessContext());
  exactParentConsumerCall = makeServer(db, exactParentReadableConsumerContext());
});

afterEach(() => {
  _setExtractorForTesting(null);
  resetCircuitBreaker();
  db.close();
});

// ---------------------------------------------------------------------------
// memory_write
// ---------------------------------------------------------------------------

describe("memory_write — access enforcement", () => {
  it("owner writes to projects/foo → succeeds", async () => {
    const raw = await ownerCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "Active",
    });
    const result = parse(raw) as { status: string };
    expect(result.status).toBe("created");
  });

  it("family writes to users/alice/notes → succeeds", async () => {
    const raw = await familyCall("memory_write", {
      namespace: "users/alice/notes",
      key: "today",
      content: "Family note",
    });
    const result = parse(raw) as { status: string };
    expect(result.status).toBe("created");
  });

  it("family writes to projects/foo → denied (found: false)", async () => {
    const raw = await familyCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "Should fail",
    });
    const result = parse(raw) as { found?: boolean; error?: string };
    // family gets found:false (not agent, not owner)
    expect(result.found).toBe(false);
    expect(result.error).toBeUndefined();
  });

  it("agent writes to projects/foo (outside its namespace) → denied (error: access_denied)", async () => {
    const raw = await agentCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "Agent intrusion",
    });
    const result = parse(raw) as { error: string };
    expect(result.error).toBe("access_denied");
  });

  it("agent writes to its own namespace projects/heimdall/data → succeeds", async () => {
    // agentContext has pattern "projects/heimdall/*" — prefix match, requires sub-namespace
    const raw = await agentCall("memory_write", {
      namespace: "projects/heimdall/data",
      key: "status",
      content: "Heimdall active",
    });
    const result = parse(raw) as { status: string };
    expect(result.status).toBe("created");
  });

  it("zero-access writes to any namespace → denied", async () => {
    const raw = await zeroCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "Zero intrusion",
    });
    const result = parse(raw) as { found?: boolean };
    // external type → same as family response (found: false)
    expect(result.found).toBe(false);
  });
});

describe("memory_code_health — access enforcement", () => {
  it("denies export from a namespace outside the principal's access", async () => {
    const result = parse(await familyCall("memory_code_health", {
      action: "export",
      namespace: "projects/foo",
    })) as { error?: string };
    expect(result).toMatchObject({ found: false });
  });

  it("does not export records above the principal's classification ceiling", async () => {
    const highClassificationCall = makeServer(db, codeHealthAgentContext("client-confidential"));
    const limitedClassificationCall = makeServer(db, codeHealthAgentContext("internal"));
    const record = codeHealthRecord("ref:classification-boundary");
    const append = parse(await highClassificationCall("memory_code_health", {
      action: "append",
      namespace: "projects/heimdall/code-health",
      idempotency_key: randomUUID(),
      record,
      classification: "client-confidential",
    })) as { ok?: boolean; error?: string; record_id?: string };
    expect(append.ok, JSON.stringify(append)).toBe(true);
    expect(append.record_id).toBe("ref:classification-boundary");

    const exported = parse(await limitedClassificationCall("memory_code_health", {
      action: "export",
      namespace: "projects/heimdall/code-health",
    })) as { error?: string; total_records?: number; records?: unknown[] };
    expect(exported).toMatchObject({ total_records: 0, records: [] });
    expect(exported.error).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// memory_update_status
// ---------------------------------------------------------------------------

describe("memory_update_status — access enforcement", () => {
  it("owner updates tracked status in projects/foo → succeeds", async () => {
    const raw = await ownerCall("memory_update_status", {
      namespace: "projects/foo",
      phase: "Active",
      current_work: "Owner-managed status update",
      blockers: "None.",
      next_steps: ["Keep going"],
      lifecycle: "active",
    });
    const result = parse(raw) as { status: string; key: string };
    expect(result.status).toBe("created");
    expect(result.key).toBe("status");
  });

  it("family updates users/alice/notes → validation error because namespace is not tracked", async () => {
    const raw = await familyCall("memory_update_status", {
      namespace: "users/alice/notes",
      current_work: "Should fail before write path",
    });
    const result = parse(raw) as { error: string };
    expect(result.error).toBe("validation_error");
  });

  it("family updates projects/foo → denied", async () => {
    const raw = await familyCall("memory_update_status", {
      namespace: "projects/foo",
      current_work: "Unauthorized project update",
    });
    const result = parse(raw) as { found?: boolean; error?: string };
    expect(result.found).toBe(false);
    expect(result.error).toBeUndefined();
  });

  it("agent updates unauthorized tracked namespace → access_denied", async () => {
    const raw = await agentCall("memory_update_status", {
      namespace: "projects/foo",
      current_work: "Unauthorized agent update",
    });
    const result = parse(raw) as { error: string };
    expect(result.error).toBe("access_denied");
  });

  it("write-only principal can update only valid_until without receiving stored content", async () => {
    await ownerCall("memory_update_status", {
      namespace: "projects/write-only-expiry",
      phase: "Active",
      current_work: "Owner-only implementation detail",
      blockers: "None.",
      next_steps: ["Review on the next checkpoint"],
      lifecycle: "active",
    });
    const writeOnlyCall = makeServer(db, {
      principalId: "writer:expiry",
      principalType: "external",
      accessibleNamespaces: [
        { pattern: "projects/write-only-expiry", permissions: "write" },
      ],
    });

    const result = parse(await writeOnlyCall("memory_update_status", {
      namespace: "projects/write-only-expiry",
      valid_until: "2027-08-01T00:00:00Z",
    })) as Record<string, unknown>;

    expect(result.status).toBe("updated");
    expect(result.valid_until).toBe("2027-08-01T00:00:00.000Z");
    expect(result.content).toBeUndefined();
    expect(result.structured_status).toBeUndefined();
    expect(result.message).toMatch(/content was withheld.*read authorization/i);

    const ownerRead = parse(await ownerCall("memory_read", {
      namespace: "projects/write-only-expiry",
      key: "status",
    })) as { content: string; valid_until: string };
    expect(ownerRead.content).toContain("Owner-only implementation detail");
    expect(ownerRead.valid_until).toBe("2027-08-01T00:00:00.000Z");
  });

  it("write-only principal can partially update status without receiving the merged content", async () => {
    await ownerCall("memory_update_status", {
      namespace: "projects/write-only-partial",
      phase: "Active",
      current_work: "Owner-only implementation detail",
      blockers: "Private blocker",
      next_steps: ["Private next step"],
      lifecycle: "active",
    });
    const writeOnlyCall = makeServer(db, {
      principalId: "writer:partial",
      principalType: "external",
      accessibleNamespaces: [
        { pattern: "projects/write-only-partial", permissions: "write" },
      ],
    });

    const result = parse(await writeOnlyCall("memory_update_status", {
      namespace: "projects/write-only-partial",
      current_work: "Writer-supplied replacement",
    })) as Record<string, unknown>;

    expect(result.status).toBe("updated");
    expect(result.content).toBeUndefined();
    expect(result.structured_status).toBeUndefined();
    expect(result.message).toMatch(/content was withheld.*read authorization/i);

    const ownerRead = parse(await ownerCall("memory_read", {
      namespace: "projects/write-only-partial",
      key: "status",
    })) as { content: string };
    expect(ownerRead.content).toContain("Writer-supplied replacement");
    expect(ownerRead.content).toContain("Private blocker");
    expect(ownerRead.content).toContain("Private next step");
  });

  it("rw principal receives updated status content", async () => {
    const readWriteCall = makeServer(db, {
      principalId: "editor:rw",
      principalType: "external",
      accessibleNamespaces: [
        { pattern: "projects/read-write-status", permissions: "rw" },
      ],
    });

    const result = parse(await readWriteCall("memory_update_status", {
      namespace: "projects/read-write-status",
      phase: "Active",
      current_work: "Visible to the editor",
      lifecycle: "active",
    })) as Record<string, unknown>;

    expect(result.status).toBe("created");
    expect(result.content).toContain("Visible to the editor");
    expect(result.structured_status).toMatchObject({
      current_work: "Visible to the editor",
    });
    expect(result.message).toBeUndefined();
  });

  it("rw principal below the entry classification ceiling does not receive updated content", async () => {
    const previousLibrarian = process.env.MUNIN_LIBRARIAN_ENABLED;
    process.env.MUNIN_LIBRARIAN_ENABLED = "true";
    try {
      await ownerCall("memory_update_status", {
        namespace: "clients/classified-status",
        phase: "Active",
        current_work: "Confidential implementation detail",
        lifecycle: "active",
        classification: "client-confidential",
      });

      // The existing-entry ceiling checks (#406: the early one and the one
      // inside the write transaction) and the orphan-prevention gate
      // deliberately refuse a mutation that is already above the connection
      // ceiling. Let those three pre-write reads see the previously
      // authorized ceiling, then lower the effective ceiling at the response
      // boundary to isolate the response's unified read gate.
      let maxClassificationChecks = 0;
      const classifiedEditor: AccessContext = {
        principalId: "editor:classified",
        principalType: "external",
        accessibleNamespaces: [
          { pattern: "clients/classified-status", permissions: "rw" },
        ],
        transportType: "dpa_covered",
        get maxClassification() {
          maxClassificationChecks += 1;
          return maxClassificationChecks <= 3 ? "client-confidential" : "internal";
        },
      };
      const classifiedCall = makeServer(db, classifiedEditor);

      const result = parse(await classifiedCall("memory_update_status", {
        namespace: "clients/classified-status",
        current_work: "Updated without response disclosure",
      })) as Record<string, unknown>;

      expect(result.status).toBe("updated");
      expect(result.classification).toBe("client-confidential");
      expect(result.content).toBeUndefined();
      expect(result.structured_status).toBeUndefined();
      expect(result.message).toMatch(/content was withheld.*read authorization/i);
    } finally {
      if (previousLibrarian === undefined) delete process.env.MUNIN_LIBRARIAN_ENABLED;
      else process.env.MUNIN_LIBRARIAN_ENABLED = previousLibrarian;
    }
  });
});

// ---------------------------------------------------------------------------
// memory_read
// ---------------------------------------------------------------------------

describe("memory_read — access enforcement", () => {
  beforeEach(async () => {
    // Seed as owner
    await ownerCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "Owner-only data",
    });
    await ownerCall("memory_write", {
      namespace: "users/alice/notes",
      key: "today",
      content: "Alice's note",
    });
  });

  it("owner reads from projects/foo → succeeds with content", async () => {
    const raw = await ownerCall("memory_read", {
      namespace: "projects/foo",
      key: "status",
    });
    const result = parse(raw) as { found: boolean; content: string };
    expect(result.found).toBe(true);
    expect(result.content).toBe("Owner-only data");
  });

  it("family reads from users/alice/notes → succeeds", async () => {
    const raw = await familyCall("memory_read", {
      namespace: "users/alice/notes",
      key: "today",
    });
    const result = parse(raw) as { found: boolean; content: string };
    expect(result.found).toBe(true);
    expect(result.content).toBe("Alice's note");
  });

  it("family reads from projects/foo → { found: false } with NO hint about sibling keys", async () => {
    const raw = await familyCall("memory_read", {
      namespace: "projects/foo",
      key: "status",
    });
    const result = parse(raw) as { found: boolean; hint?: string; message?: string };
    expect(result.found).toBe(false);
    // accessDeniedReadResponse must not leak sibling keys
    expect(result.hint).toBeUndefined();
  });

  it("family as-of reads from projects/foo remain invisible denials", async () => {
    const raw = await familyCall("memory_read", {
      namespace: "projects/foo",
      key: "status",
      as_of: "2026-07-20T10:00:00.000Z",
    });
    const result = parse(raw) as { found: boolean; hint?: string; history_available?: boolean };
    expect(result.found).toBe(false);
    expect(result.hint).toBeUndefined();
    expect(result.history_available).toBeUndefined();
  });

  it("classification-hidden as-of gaps stay indistinguishable while visible sibling hints remain useful", async () => {
    const previousLibrarian = process.env.MUNIN_LIBRARIAN_ENABLED;
    process.env.MUNIN_LIBRARIAN_ENABLED = "true";
    try {
      await ownerCall("memory_write", {
        namespace: "projects/classified-gap",
        key: "status",
        content: "Confidential current wording",
        classification: "client-confidential",
      });
      await ownerCall("memory_write", {
        namespace: "projects/classified-gap",
        key: "notes",
        content: "Visible sibling note",
      });
      db.prepare(
        "UPDATE entries SET created_at = ?, updated_at = ?, valid_from = ? WHERE namespace = ? AND key = 'status'",
      ).run(
        "2026-07-20T10:00:00.000Z",
        "2026-07-21T10:00:00.000Z",
        "2026-07-21T10:00:00.000Z",
        "projects/classified-gap",
      );

      const downgradedOwnerCall = makeServer(db, {
        ...ownerContext(),
        transportType: "consumer",
        maxClassification: "internal",
      });

      const raw = await downgradedOwnerCall("memory_read", {
        namespace: "projects/classified-gap",
        key: "status",
        as_of: "2026-07-20T12:00:00.000Z",
      });
      const result = parse(raw) as {
        found: boolean;
        hint?: string;
        history_available?: boolean;
        message?: string;
      };

      expect(result.found).toBe(false);
      expect(result.history_available).toBeUndefined();
      expect(result.hint).toContain("notes");
      expect(result.hint).not.toContain("status");
      expect(result.message).toContain("No state entry found");
      expect(result.message).not.toContain("No recorded state revision");
    } finally {
      if (previousLibrarian === undefined) delete process.env.MUNIN_LIBRARIAN_ENABLED;
      else process.env.MUNIN_LIBRARIAN_ENABLED = previousLibrarian;
    }
  });

  it("agent reads from unauthorized namespace → { found: false }", async () => {
    const raw = await agentCall("memory_read", {
      namespace: "projects/foo",
      key: "status",
    });
    const result = parse(raw) as { found: boolean };
    expect(result.found).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// memory_read_batch
// ---------------------------------------------------------------------------

describe("memory_read_batch — access enforcement", () => {
  beforeEach(async () => {
    await ownerCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "Owner data",
    });

    await ownerCall("memory_write", {
      namespace: "users/alice/notes",
      key: "today",
      content: "Alice data",
    });
  });

  it("mixed batch: accessible items return data, inaccessible return { found: false }", async () => {
    const raw = await familyCall("memory_read_batch", {
      reads: [
        { namespace: "users/alice/notes", key: "today" },
        { namespace: "projects/foo", key: "status" },
      ],
    });
    const result = parse(raw) as { results: Array<{ found: boolean; content?: string }> };
    expect(result.results).toHaveLength(2);

    const accessible = result.results[0];
    expect(accessible.found).toBe(true);
    expect(accessible.content).toBe("Alice data");

    const inaccessible = result.results[1];
    expect(inaccessible.found).toBe(false);
    expect(inaccessible.content).toBeUndefined();
  });

  it("owner batch: all items return data", async () => {
    const raw = await ownerCall("memory_read_batch", {
      reads: [
        { namespace: "users/alice/notes", key: "today" },
        { namespace: "projects/foo", key: "status" },
      ],
    });
    const result = parse(raw) as { results: Array<{ found: boolean }> };
    expect(result.results.every((r) => r.found)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// memory_get
// ---------------------------------------------------------------------------

describe("memory_get — access enforcement", () => {
  let ownerEntryId: string;
  let restrictedEntryId: string;

  beforeEach(async () => {
    const ownerRaw = await ownerCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "Owner-only",
    });
    restrictedEntryId = (parse(ownerRaw) as { id: string }).id;

    const aliceRaw = await ownerCall("memory_write", {
      namespace: "users/alice/notes",
      key: "today",
      content: "Alice's own entry",
    });
    ownerEntryId = (parse(aliceRaw) as { id: string }).id;
  });

  it("owner gets by ID from any namespace → succeeds", async () => {
    const raw = await ownerCall("memory_get", { id: restrictedEntryId });
    const result = parse(raw) as { found: boolean; content: string };
    expect(result.found).toBe(true);
    expect(result.content).toBe("Owner-only");
  });

  it("family gets ID of entry in users/alice/notes → succeeds", async () => {
    const raw = await familyCall("memory_get", { id: ownerEntryId });
    const result = parse(raw) as { found: boolean; content: string };
    expect(result.found).toBe(true);
    expect(result.content).toBe("Alice's own entry");
  });

  it("family gets ID of entry in projects/foo (inaccessible) → { found: false }", async () => {
    const raw = await familyCall("memory_get", { id: restrictedEntryId });
    const result = parse(raw) as { found: boolean };
    expect(result.found).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// memory_query
// ---------------------------------------------------------------------------

describe("memory_query — access enforcement", () => {
  beforeEach(async () => {
    await ownerCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "Project moonbeam active development",
      tags: ["active"],
    });
    await ownerCall("memory_write", {
      namespace: "users/alice/notes",
      key: "today",
      content: "Project moonbeam family note",
      tags: ["note"],
    });
    await ownerCall("memory_write", {
      namespace: "shared/family/calendar",
      key: "events",
      content: "Project moonbeam family calendar",
      tags: ["calendar"],
    });
  });

  it("family queries without namespace filter → only results from accessible namespaces", async () => {
    const raw = await familyCall("memory_query", { query: "moonbeam" });
    const result = parse(raw) as { results: Array<{ namespace: string }> };
    const namespaces = result.results.map((r) => r.namespace);
    expect(namespaces).not.toContain("projects/foo");
    // Should contain alice's accessible namespaces
    for (const ns of namespaces) {
      expect(
        ns.startsWith("users/alice/") || ns.startsWith("shared/family/")
      ).toBe(true);
    }
  });

  it("family search fills limit from accessible results even when top reranked hit is inaccessible", async () => {
    const raw = await familyCall("memory_query", {
      query: "moonbeam",
      search_mode: "lexical",
      limit: 1,
    });
    const result = parse(raw) as {
      total: number;
      total_matched: number;
      returned: number;
      has_more: boolean;
      next_cursor: unknown;
      results: Array<{ namespace: string }>;
    };

    expect(result.total).toBe(2);
    expect(result.total_matched).toBe(2);
    expect(result.returned).toBe(1);
    expect(result.results).toHaveLength(1);
    expect(result.has_more).toBe(true);
    expect(typeof result.next_cursor).toBe("string");
    expect(result.results[0].namespace).not.toBe("projects/foo");
    expect(
      result.results[0].namespace.startsWith("users/alice/") ||
        result.results[0].namespace.startsWith("shared/family/"),
    ).toBe(true);
  });

  it("family filter-only browse fills limit from accessible results when newest entry is inaccessible", async () => {
    db.prepare("UPDATE entries SET updated_at = ? WHERE namespace = 'projects/foo'").run("2026-03-03T00:00:00.000Z");
    db.prepare("UPDATE entries SET updated_at = ? WHERE namespace = 'users/alice/notes'").run("2026-03-02T00:00:00.000Z");
    db.prepare("UPDATE entries SET updated_at = ? WHERE namespace = 'shared/family/calendar'").run("2026-03-01T00:00:00.000Z");

    const raw = await familyCall("memory_query", {
      entry_type: "state",
      limit: 1,
    });
    const result = parse(raw) as {
      total: number;
      total_matched: number;
      returned: number;
      has_more: boolean;
      next_cursor: unknown;
      results: Array<{ namespace: string }>;
    };

    expect(result.total).toBe(2);
    expect(result.total_matched).toBe(2);
    expect(result.returned).toBe(1);
    expect(result.results).toHaveLength(1);
    expect(result.has_more).toBe(true);
    expect(typeof result.next_cursor).toBe("string");
    expect(result.results[0].namespace).not.toBe("projects/foo");
    expect(
      result.results[0].namespace.startsWith("users/alice/") ||
        result.results[0].namespace.startsWith("shared/family/"),
    ).toBe(true);
  });

  it("fills lexical results from an exact readable parent even when unreadable subtree hits exceed the internal window", async () => {
    for (let index = 0; index < 6; index += 1) {
      await ownerCall("memory_write", {
        namespace: `projects/reports/private-${index}`,
        key: "status",
        content: "Quarterly exact-parent lexical regression",
      });
    }
    await ownerCall("memory_write", {
      namespace: "projects/reports",
      key: "status",
      content: "Quarterly exact-parent lexical regression",
    });

    const raw = await exactParentConsumerCall("memory_query", {
      query: "Quarterly",
      namespace: "projects/reports",
      search_mode: "lexical",
      limit: 1,
    });
    const result = parse(raw) as { total: number; results: Array<{ namespace: string }> };

    expect(result.total).toBe(1);
    expect(result.results).toHaveLength(1);
    expect(result.results[0].namespace).toBe("projects/reports");
  });

  it("fills filter-only results from an exact readable parent even when unreadable descendants exceed the internal window", async () => {
    await ownerCall("memory_write", {
      namespace: "projects/reports",
      key: "status",
      content: "Exact parent browse regression",
    });
    db.prepare("UPDATE entries SET updated_at = ? WHERE namespace = 'projects/reports'").run("2026-03-01T00:00:00.000Z");

    for (let index = 0; index < 6; index += 1) {
      await ownerCall("memory_write", {
        namespace: `projects/reports/private-${index}`,
        key: "status",
        content: `Unreadable browse child ${index}`,
      });
      db.prepare("UPDATE entries SET updated_at = ? WHERE namespace = ?").run(
        `2026-03-${String(index + 10).padStart(2, "0")}T00:00:00.000Z`,
        `projects/reports/private-${index}`,
      );
    }

    const raw = await exactParentConsumerCall("memory_query", {
      namespace: "projects/reports",
      entry_type: "state",
      limit: 1,
    });
    const result = parse(raw) as { total: number; results: Array<{ namespace: string }> };

    expect(result.total).toBe(1);
    expect(result.results).toHaveLength(1);
    expect(result.results[0].namespace).toBe("projects/reports");
  });

  it("owner queries → sees all results including restricted namespaces", async () => {
    const raw = await ownerCall("memory_query", { query: "moonbeam" });
    const result = parse(raw) as { results: Array<{ namespace: string }> };
    const namespaces = result.results.map((r) => r.namespace);
    expect(namespaces).toContain("projects/foo");
  });

  it("does not leak unreadable children when a caller can read only the exact parent namespace", async () => {
    const previousLibrarian = process.env.MUNIN_LIBRARIAN_ENABLED;
    process.env.MUNIN_LIBRARIAN_ENABLED = "true";
    try {
      await ownerCall("memory_write", {
        namespace: "projects/reports",
        key: "status",
        content: "Quarterly rollup marker for exact parent",
        classification: "client-confidential",
      });
      await ownerCall("memory_write", {
        namespace: "projects/reports/private",
        key: "status",
        content: "Quarterly rollup marker for unreadable child",
        classification: "client-confidential",
      });

      const raw = await exactParentConsumerCall("memory_query", {
        query: "Quarterly rollup marker",
        namespace: "projects/reports",
        search_mode: "lexical",
      });
      const result = parse(raw) as {
        total: number;
        redacted_count: number;
        namespace_scope?: string;
        results: Array<{ namespace: string; redacted?: boolean }>;
      };

      expect(result.namespace_scope).toBe("subtree");
      expect(result.total).toBe(1);
      expect(result.redacted_count).toBe(1);
      expect(result.results).toHaveLength(1);
      expect(result.results[0].namespace).toBe("projects/reports");
      expect(result.results[0].redacted).toBe(true);
    } finally {
      if (previousLibrarian === undefined) delete process.env.MUNIN_LIBRARIAN_ENABLED;
      else process.env.MUNIN_LIBRARIAN_ENABLED = previousLibrarian;
    }
  });
});

describe.skipIf(!vecAvailable)("memory_query — access enforcement semantic/hybrid namespace prefilter", () => {
  it("derives semantic and hybrid results from authorized rows only", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    _setExtractorForTesting(mockExtractor as any);
    resetCircuitBreaker();
    const activeIdentity = getActiveEmbeddingIdentity();
    if (activeIdentity === null) throw new Error("Test extractor must have an active embedding identity");

    for (let index = 0; index < 6; index += 1) {
      await ownerCall("memory_write", {
        namespace: `projects/reports/private-${index}`,
        key: "status",
        content: "Moonbeam exact-parent vector regression",
      });
      const childId = (
        db.prepare("SELECT id FROM entries WHERE namespace = ? AND key = 'status' AND is_current = 1")
          .get(`projects/reports/private-${index}`) as { id: string }
      ).id;
      storeEmbedding(db, childId, embeddingToBuffer(makeEmbedding(1)), getActiveEmbeddingModel(), activeIdentity);
    }

    await ownerCall("memory_write", {
      namespace: "projects/reports",
      key: "status",
      content: "Moonbeam exact-parent vector regression",
    });
    const parentId = (
      db.prepare("SELECT id FROM entries WHERE namespace = 'projects/reports' AND key = 'status' AND is_current = 1")
        .get() as { id: string }
    ).id;
    storeEmbedding(db, parentId, embeddingToBuffer(makeEmbedding(1)), getActiveEmbeddingModel(), activeIdentity);

    const semanticRaw = await exactParentConsumerCall("memory_query", {
      query: "moonbeam",
      namespace: "projects/reports",
      search_mode: "semantic",
      limit: 1,
      explain: true,
    });
    const semantic = parse(semanticRaw) as {
      total: number;
      results: Array<{ namespace: string; match?: { semantic_rank?: number } }>;
    };
    expect(semantic.total).toBe(1);
    expect(semantic.results[0].namespace).toBe("projects/reports");
    expect(semantic.results[0].match?.semantic_rank).toBe(1);

    const hybridRaw = await exactParentConsumerCall("memory_query", {
      query: "moonbeam",
      namespace: "projects/reports",
      search_mode: "hybrid",
      limit: 1,
      explain: true,
    });
    const hybrid = parse(hybridRaw) as {
      total: number;
      search_meta?: {
        fts5_matches: number;
        semantic_matches: number;
        both_matches: number;
      };
      results: Array<{ namespace: string; match?: { lexical_rank?: number; semantic_rank?: number } }>;
    };
    expect(hybrid.total).toBe(1);
    expect(hybrid.results[0].namespace).toBe("projects/reports");
    expect(hybrid.results[0].match?.lexical_rank).toBe(1);
    expect(hybrid.results[0].match?.semantic_rank).toBe(1);
    expect(hybrid.search_meta).toEqual({
      fts5_matches: 1,
      semantic_matches: 1,
      both_matches: 1,
      mode_effective: "hybrid",
    });
  });
});

// ---------------------------------------------------------------------------
// memory_log
// ---------------------------------------------------------------------------

describe("memory_log — access enforcement", () => {
  it("owner logs to projects/foo → succeeds", async () => {
    const raw = await ownerCall("memory_log", {
      namespace: "projects/foo",
      content: "Owner log entry",
    });
    const result = parse(raw) as { status: string };
    expect(result.status).toBe("logged");
  });

  it("family logs to users/alice/notes → succeeds", async () => {
    const raw = await familyCall("memory_log", {
      namespace: "users/alice/notes",
      content: "Alice log entry",
    });
    const result = parse(raw) as { status: string };
    expect(result.status).toBe("logged");
  });

  it("family logs to projects/foo → denied (found: false)", async () => {
    const raw = await familyCall("memory_log", {
      namespace: "projects/foo",
      content: "Intrusion log",
    });
    const result = parse(raw) as { found?: boolean; error?: string };
    expect(result.found).toBe(false);
    expect(result.error).toBeUndefined();
  });

  it("agent logs to its authorized namespace → succeeds", async () => {
    // agentContext has pattern "projects/heimdall/*" — prefix match, requires sub-namespace
    const raw = await agentCall("memory_log", {
      namespace: "projects/heimdall/events",
      content: "Agent log",
    });
    const result = parse(raw) as { status: string };
    expect(result.status).toBe("logged");
  });

  it("agent logs to unauthorized namespace → access_denied", async () => {
    const raw = await agentCall("memory_log", {
      namespace: "projects/foo",
      content: "Agent intrusion log",
    });
    const result = parse(raw) as { error: string };
    expect(result.error).toBe("access_denied");
  });
});

// ---------------------------------------------------------------------------
// memory_list
// ---------------------------------------------------------------------------

describe("memory_list — access enforcement", () => {
  beforeEach(async () => {
    await ownerCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "Owner project",
    });
    await ownerCall("memory_write", {
      namespace: "users/alice/notes",
      key: "today",
      content: "Alice notes",
    });
  });

  it("family lists without namespace → only accessible namespaces returned", async () => {
    const raw = await familyCall("memory_list");
    const result = parse(raw) as { namespaces: Array<{ namespace: string }> };
    const nsList = result.namespaces.map((n) => n.namespace);
    expect(nsList).not.toContain("projects/foo");
    expect(nsList).toContain("users/alice/notes");
  });

  it("owner lists without namespace → all namespaces returned", async () => {
    const raw = await ownerCall("memory_list");
    const result = parse(raw) as { namespaces: Array<{ namespace: string }> };
    const nsList = result.namespaces.map((n) => n.namespace);
    expect(nsList).toContain("projects/foo");
    expect(nsList).toContain("users/alice/notes");
  });

  it("family lists with namespace projects/foo → empty state/log structure (no error, no data)", async () => {
    const raw = await familyCall("memory_list", { namespace: "projects/foo" });
    const result = parse(raw) as {
      namespace: string;
      state_entries: unknown[];
      log_summary: { log_count: number };
    };
    expect(result.namespace).toBe("projects/foo");
    expect(result.state_entries).toHaveLength(0);
    expect(result.log_summary.log_count).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// memory_orient
// ---------------------------------------------------------------------------

describe("memory_orient — access enforcement", () => {
  beforeEach(async () => {
    // Write conventions as owner
    await ownerCall("memory_write", {
      namespace: "meta/conventions",
      key: "conventions",
      content: "Owner conventions",
    });
    // Write a tracked project status
    await ownerCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "Foo project active",
      tags: ["active"],
    });
    await ownerCall("memory_write", {
      namespace: "users/alice/notes",
      key: "status",
      content: "Alice namespace active",
      tags: ["active"],
    });
  });

  it("family orient → universal physics-default conventions, dashboard filtered to accessible namespaces", async () => {
    const raw = await familyCall("memory_orient");
    const result = parse(raw) as {
      conventions: { content: string; source?: string; compact?: boolean } | null;
      dashboard: Record<string, Array<{ namespace: string }>>;
    };
    // Non-owner principals now receive the universal physics-only baseline
    // (not null), with NO owner-specific consultant taxonomy leaking through.
    expect(result.conventions).not.toBeNull();
    expect(result.conventions!.source).toBe("default");
    expect(result.conventions!.content).toContain("State entries");
    expect(result.conventions!.content).not.toContain("clients/");
    expect(result.conventions!.content).not.toContain("Owner conventions");

    // Dashboard should not contain projects/foo
    const allDashboardNamespaces = Object.values(result.dashboard).flat().map((e) => e.namespace);
    expect(allDashboardNamespaces).not.toContain("projects/foo");
  });

  it("family with personal conventions → full reveals them; compact stays neutral with a hint", async () => {
    // Owner seeds Alice's personal conventions in her own meta namespace.
    await ownerCall("memory_write", {
      namespace: "users/alice/meta",
      key: "conventions",
      content: "# Alice's world\nGroceries live in shared/family/shopping.",
    });

    const full = parse(await familyCall("memory_orient", { include_full_conventions: true })) as {
      conventions: { content: string; source?: string };
    };
    expect(full.conventions.source).toBe("principal");
    expect(full.conventions.content).toContain("Alice's world");

    const compact = parse(await familyCall("memory_orient")) as {
      conventions: { content: string; compact?: boolean; source?: string; full_conventions_hint?: string };
    };
    expect(compact.conventions.compact).toBe(true);
    expect(compact.conventions.source).toBe("principal");
    expect(compact.conventions.full_conventions_hint).toContain("users/alice/meta");
    // Compact stays the neutral baseline — personal detail only surfaces on `full`.
    expect(compact.conventions.content).not.toContain("Alice's world");
  });

  it("family can write its own conventions and see them on full orient", async () => {
    await familyCall("memory_write", {
      namespace: "users/alice/meta",
      key: "conventions",
      content: "# My rules\nKeep it tidy.",
    });
    const full = parse(await familyCall("memory_orient", { include_full_conventions: true })) as {
      conventions: { content: string; source?: string };
    };
    expect(full.conventions.source).toBe("principal");
    expect(full.conventions.content).toContain("My rules");
  });

  it("owner orient → conventions present, full dashboard", async () => {
    const raw = await ownerCall("memory_orient");
    const result = parse(raw) as {
      conventions: { content: string } | null;
      dashboard: Record<string, Array<{ namespace: string }>>;
    };
    // Owner should see conventions (either full or compact)
    expect(result.conventions).not.toBeNull();

    // projects/foo appears in dashboard
    const allDashboardNamespaces = Object.values(result.dashboard).flat().map((e) => e.namespace);
    expect(allDashboardNamespaces).toContain("projects/foo");
  });
});

// ---------------------------------------------------------------------------
// memory_orient — cross-zone cross-reference leak (#96)
// ---------------------------------------------------------------------------

describe("memory_orient — cross-zone cross-reference exposure", () => {
  function seedCrossZoneRef() {
    // A project the requester may read, with a synthesis so orient enriches it.
    writeState(db, "projects/shared", "status", "## Phase: Active\nShared work", ["active"]);
    writeState(db, "projects/shared", "synthesis", "## Phase: Active\nSynthesis", ["active"]);
    // A sensitive client namespace the agent cannot read.
    writeState(db, "clients/secret", "status", "## Phase\nSensitive", ["active"]);
    // A down-reference clients/secret -> projects/shared (allowed at generation
    // time) surfaces as an INBOUND edge on projects/shared.
    replaceCrossReferences(db, "clients/secret", [
      { source_namespace: "clients/secret", target_namespace: "projects/shared", reference_type: "related_to", context: "x", confidence: 0.9 },
    ]);
  }

  function sharedReaderContext(): AccessContext {
    return {
      principalId: "agent:shared",
      principalType: "agent",
      accessibleNamespaces: [{ pattern: "projects/shared", permissions: "rw" }],
      maxClassification: "internal",
    };
  }

  function findRow(result: unknown, namespace: string): { synthesis?: { cross_references?: Array<{ target_namespace: string }>; cross_reference_count?: number } } | undefined {
    const dashboard = (result as { dashboard: Record<string, Array<{ namespace: string }>> }).dashboard ?? {};
    return Object.values(dashboard).flat().find((e) => e.namespace === namespace) as never;
  }

  it("does not surface a sensitive inbound source to a requester who cannot read it (full)", async () => {
    seedCrossZoneRef();
    const call = makeServer(db, sharedReaderContext());
    const result = parse(await call("memory_orient", { detail: "full" }));

    const shared = findRow(result, "projects/shared");
    expect(shared).toBeDefined();
    const names = (shared!.synthesis?.cross_references ?? []).map((r) => r.target_namespace);
    expect(names).not.toContain("clients/secret");
  });

  it("does not leak a sensitive inbound source via the count (standard)", async () => {
    seedCrossZoneRef();
    const call = makeServer(db, sharedReaderContext());
    const result = parse(await call("memory_orient", { detail: "standard" }));

    const shared = findRow(result, "projects/shared");
    expect(shared).toBeDefined();
    expect(shared!.synthesis?.cross_reference_count).toBe(0);
  });

  it("owner still sees the cross-reference (no over-redaction)", async () => {
    seedCrossZoneRef();
    const result = parse(await ownerCall("memory_orient", { detail: "full" }));

    const shared = findRow(result, "projects/shared");
    expect(shared).toBeDefined();
    const names = (shared!.synthesis?.cross_references ?? []).map((r) => r.target_namespace);
    expect(names).toContain("clients/secret");
  });
});

// ---------------------------------------------------------------------------
// memory_history — cross_zone_block filter (#96)
// ---------------------------------------------------------------------------

describe("memory_history — cross_zone_block action filter", () => {
  it("accepts the cross_zone_block action without a validation error", async () => {
    const result = parse(await ownerCall("memory_history", { action: "cross_zone_block" })) as { error?: string };
    expect(result.error).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// memory_resume
// ---------------------------------------------------------------------------

describe("memory_resume — access enforcement", () => {
  beforeEach(async () => {
    await ownerCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "## Phase\nActive\n\n## Current Work\nOwner-only project.\n\n## Blockers\nNone.\n\n## Next Steps\n- Keep going",
      tags: ["active"],
    });
    await ownerCall("memory_log", {
      namespace: "projects/foo",
      content: "Decided on the owner-only project direction.",
      tags: ["decision"],
    });
    await ownerCall("memory_log", {
      namespace: "users/alice/notes",
      content: "Decided on Alice's own family note.",
      tags: ["decision"],
    });
  });

  it("family memory_resume → only returns items from accessible namespaces", async () => {
    const raw = await familyCall("memory_resume", { opener: "decided" });
    const result = parse(raw) as { items: Array<{ namespace: string }> };
    const namespaces = result.items.map((item) => item.namespace);

    expect(namespaces).not.toContain("projects/foo");
    for (const namespace of namespaces) {
      expect(
        namespace.startsWith("users/alice/") || namespace.startsWith("shared/family/"),
      ).toBe(true);
    }
  });

  it("owner memory_resume → can see project-scoped tracked status", async () => {
    const raw = await ownerCall("memory_resume", { project: "foo" });
    const result = parse(raw) as { items: Array<{ namespace: string; key?: string | null }> };

    expect(result.items).toContainEqual(expect.objectContaining({
      namespace: "projects/foo",
      key: "status",
    }));
  });
});

// ---------------------------------------------------------------------------
// memory_extract
// ---------------------------------------------------------------------------

describe("memory_extract — access enforcement", () => {
  beforeEach(async () => {
    await ownerCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "## Phase\nActive\n\n## Current Work\nRestricted project.\n\n## Blockers\nNone.\n\n## Next Steps\n- Keep going",
      tags: ["active"],
    });
    await ownerCall("memory_write", {
      namespace: "users/alice/notes",
      key: "profile",
      content: "Alice family notes.",
    });
  });

  it("family memory_extract does not leak restricted related entries or target namespaces", async () => {
    const raw = await familyCall("memory_extract", {
      conversation_text: "We decided to keep working on the restricted project.",
      namespace_hint: "projects/foo",
    });
    const result = parse(raw) as {
      suggestions: Array<{ namespace: string }>;
      candidate_namespaces: string[];
      related_entries: Array<{ namespace: string }>;
    };

    expect(result.candidate_namespaces).not.toContain("projects/foo");
    expect(result.related_entries).toHaveLength(0);
    expect(result.suggestions).toHaveLength(0);
  });

  it("owner memory_extract can target the hinted tracked namespace", async () => {
    const raw = await ownerCall("memory_extract", {
      conversation_text: "We decided to keep working on the restricted project.",
      namespace_hint: "projects/foo",
    });
    const result = parse(raw) as {
      candidate_namespaces: string[];
      related_entries: Array<{ namespace: string }>;
    };

    expect(result.candidate_namespaces).toContain("projects/foo");
    expect(result.related_entries).toContainEqual(expect.objectContaining({
      namespace: "projects/foo",
    }));
  });
});

// ---------------------------------------------------------------------------
// memory_review
// ---------------------------------------------------------------------------

describe("memory_review — access enforcement", () => {
  it("does not reveal an owner proposal to another principal who knows its ID", async () => {
    const extracted = parse(await ownerCall("memory_extract", {
      conversation_text: "We decided to keep this owner proposal private.",
      namespace_hint: "projects/foo",
      persist: true,
    })) as { proposals: Array<{ id: string }> };

    const result = parse(await familyCall("memory_review", {
      action: "get",
      proposal_id: extracted.proposals[0].id,
    })) as Record<string, unknown>;

    expect(result).toMatchObject({ error: "not_found" });
    expect(JSON.stringify(result)).not.toContain("projects/foo");
  });

  it("lets a principal review only proposals created in its own writable scope", async () => {
    const extracted = parse(await familyCall("memory_extract", {
      conversation_text: "We decided to keep this Alice note.",
      namespace_hint: "users/alice/notes",
      persist: true,
    })) as { proposals: Array<{ id: string }> };

    const result = parse(await familyCall("memory_review", {
      action: "get",
      proposal_id: extracted.proposals[0].id,
    })) as { creator_principal_id: string; target_namespace: string };

    expect(result).toMatchObject({
      creator_principal_id: "alice",
      target_namespace: "users/alice/notes",
    });
  });
});

// ---------------------------------------------------------------------------
// memory_narrative
// ---------------------------------------------------------------------------

describe("memory_narrative — access enforcement", () => {
  beforeEach(async () => {
    await ownerCall("memory_update_status", {
      namespace: "projects/foo",
      phase: "Active",
      current_work: "Restricted project",
      blockers: "None.",
      next_steps: ["Keep going"],
      lifecycle: "active",
    });
    await ownerCall("memory_log", {
      namespace: "projects/foo",
      content: "Decided to keep this project private.",
      tags: ["decision"],
    });
  });

  it("family memory_narrative on inaccessible namespace → empty narrative view", async () => {
    const raw = await familyCall("memory_narrative", {
      namespace: "projects/foo",
      include_sources: true,
    });
    const result = parse(raw) as {
      namespace: string;
      summary: string;
      signals: unknown[];
      timeline: unknown[];
      sources: unknown[];
    };

    expect(result.namespace).toBe("projects/foo");
    expect(result.summary).toContain("No narrative context found");
    expect(result.signals).toHaveLength(0);
    expect(result.timeline).toHaveLength(0);
    expect(result.sources).toHaveLength(0);
  });

  it("owner memory_narrative on accessible namespace → returns signal-bearing view", async () => {
    const raw = await ownerCall("memory_narrative", {
      namespace: "projects/foo",
    });
    const result = parse(raw) as {
      namespace: string;
      timeline: Array<{ category: string }>;
    };

    expect(result.namespace).toBe("projects/foo");
    expect(result.timeline.some((item) => item.category === "status" || item.category === "log")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// memory_commitments
// ---------------------------------------------------------------------------

describe("memory_commitments — access enforcement", () => {
  beforeEach(async () => {
    await ownerCall("memory_update_status", {
      namespace: "projects/foo",
      phase: "Active",
      current_work: "Restricted follow-through",
      blockers: "None.",
      next_steps: ["Ship the private patch by 2027-04-05"],
      lifecycle: "active",
    });
  });

  it("family memory_commitments on inaccessible namespace → empty commitment buckets", async () => {
    const raw = await familyCall("memory_commitments", {
      namespace: "projects/foo",
    });
    const result = parse(raw) as {
      open: unknown[];
      at_risk: unknown[];
      overdue: unknown[];
      completed_recently: unknown[];
    };

    expect(result.open).toHaveLength(0);
    expect(result.at_risk).toHaveLength(0);
    expect(result.overdue).toHaveLength(0);
    expect(result.completed_recently).toHaveLength(0);
  });

  it("owner memory_commitments on accessible namespace → returns source-backed commitments", async () => {
    const raw = await ownerCall("memory_commitments", {
      namespace: "projects/foo",
    });
    const result = parse(raw) as {
      open: Array<{ source_entry_id: string }>;
    };

    expect(result.open.length).toBeGreaterThan(0);
    expect(result.open[0].source_entry_id).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// memory_patterns
// ---------------------------------------------------------------------------

describe("memory_patterns — access enforcement", () => {
  beforeEach(async () => {
    await ownerCall("memory_log", {
      namespace: "projects/foo",
      content: "Decision: ARM64 support is still blocked by maintainer risk.",
      tags: ["decision"],
    });
    await ownerCall("memory_log", {
      namespace: "projects/foo",
      content: "Decided to wait again because ARM64 support and maintainer risk remain unresolved.",
      tags: ["decision"],
    });
    await ownerCall("memory_log", {
      namespace: "projects/foo",
      content: "Decision review: ARM64 uncertainty and maintainer risk are still the blocking concerns.",
      tags: ["decision"],
    });
  });

  it("family memory_patterns on inaccessible namespace → empty pattern view", async () => {
    const raw = await familyCall("memory_patterns", {
      namespace: "projects/foo",
    });
    const result = parse(raw) as {
      patterns: unknown[];
      heuristics: unknown[];
      supporting_sources: unknown[];
    };

    expect(result.patterns).toHaveLength(0);
    expect(result.heuristics).toHaveLength(0);
    expect(result.supporting_sources).toHaveLength(0);
  });

  it("owner memory_patterns on accessible namespace → returns pattern-backed summary", async () => {
    const raw = await ownerCall("memory_patterns", {
      namespace: "projects/foo",
    });
    const result = parse(raw) as {
      patterns: Array<{ source_entry_ids: string[] }>;
    };

    expect(result.patterns.length).toBeGreaterThan(0);
    expect(result.patterns[0].source_entry_ids.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// memory_handoff
// ---------------------------------------------------------------------------

describe("memory_handoff — access enforcement", () => {
  beforeEach(async () => {
    await ownerCall("memory_update_status", {
      namespace: "projects/foo",
      phase: "Blocked",
      current_work: "Restricted handoff",
      blockers: "Waiting on auth.",
      next_steps: ["Retry tomorrow"],
      lifecycle: "blocked",
    });
    await ownerCall("memory_log", {
      namespace: "projects/foo",
      content: "Decision: keep the restricted handoff inside the owner workspace.",
      tags: ["decision"],
    });
  });

  it("family memory_handoff on inaccessible namespace → found false with empty pack", async () => {
    const raw = await familyCall("memory_handoff", {
      namespace: "projects/foo",
    });
    const result = parse(raw) as {
      found: boolean;
      current_state: unknown;
      recent_decisions: unknown[];
      open_loops: unknown[];
      recent_actors: unknown[];
      recommended_next_actions: unknown[];
    };

    expect(result.found).toBe(false);
    expect(result.current_state).toBeNull();
    expect(result.recent_decisions).toHaveLength(0);
    expect(result.open_loops).toHaveLength(0);
    expect(result.recent_actors).toHaveLength(0);
    expect(result.recommended_next_actions).toHaveLength(0);
  });

  it("owner memory_handoff on accessible namespace → returns populated pack", async () => {
    const raw = await ownerCall("memory_handoff", {
      namespace: "projects/foo",
    });
    const result = parse(raw) as {
      found: boolean;
      recent_decisions: unknown[];
      recent_actors: unknown[];
    };

    expect(result.found).toBe(true);
    expect(result.recent_decisions.length).toBeGreaterThan(0);
    expect(result.recent_actors.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// memory_attention
// ---------------------------------------------------------------------------

describe("memory_attention — access enforcement", () => {
  beforeEach(async () => {
    await ownerCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "Blocked on vendor",
      tags: ["blocked"],
    });
    await ownerCall("memory_write", {
      namespace: "users/alice/notes",
      key: "status",
      content: "Alice notes blocked",
      tags: ["blocked"],
    });
  });

  it("family memory_attention → only items from accessible namespaces", async () => {
    const raw = await familyCall("memory_attention");
    const result = parse(raw) as { items: Array<{ namespace: string }> };
    const namespaces = result.items.map((i) => i.namespace);
    expect(namespaces).not.toContain("projects/foo");
  });

  it("owner memory_attention → items from all namespaces", async () => {
    const raw = await ownerCall("memory_attention");
    const result = parse(raw) as { items: Array<{ namespace: string }> };
    const namespaces = result.items.map((i) => i.namespace);
    expect(namespaces).toContain("projects/foo");
  });
});

// ---------------------------------------------------------------------------
// memory_delete
// ---------------------------------------------------------------------------

describe("memory_delete — access enforcement", () => {
  beforeEach(async () => {
    await ownerCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "To be deleted",
    });
    await familyCall("memory_write", {
      namespace: "users/alice/notes",
      key: "today",
      content: "Alice's deletable note",
    });
    await ownerCall("memory_write", {
      namespace: "shared/family/board",
      key: "owner-note",
      content: "Owner family note",
    });
    await familyCall("memory_write", {
      namespace: "shared/family/board",
      key: "alice-note",
      content: "Alice family note",
    });
    await ownerCall("memory_log", {
      namespace: "shared/family/board",
      content: "Owner log entry",
    });
    await familyCall("memory_log", {
      namespace: "shared/family/board",
      content: "Alice log entry",
    });
  });

  it("owner deletes from projects/foo → preview then delete succeeds", async () => {
    const previewRaw = await ownerCall("memory_delete", {
      namespace: "projects/foo",
      key: "status",
    });
    const preview = parse(previewRaw) as { action: string; phase: string; delete_token: string };
    expect(preview.phase).toBe("preview");

    const deleteRaw = await ownerCall("memory_delete", {
      namespace: "projects/foo",
      key: "status",
      delete_token: preview.delete_token,
    });
    const del = parse(deleteRaw) as { action: string; phase: string; deleted_count: number };
    expect(del.phase).toBe("confirmed");
    expect(del.deleted_count).toBe(1);
  });

  it("family deletes from users/alice/notes → preview then delete succeeds", async () => {
    const previewRaw = await familyCall("memory_delete", {
      namespace: "users/alice/notes",
      key: "today",
    });
    const preview = parse(previewRaw) as { action: string; phase: string; delete_token: string };
    expect(preview.phase).toBe("preview");

    const deleteRaw = await familyCall("memory_delete", {
      namespace: "users/alice/notes",
      key: "today",
      delete_token: preview.delete_token,
    });
    const del = parse(deleteRaw) as { action: string; phase: string; deleted_count: number };
    expect(del.phase).toBe("confirmed");
    expect(del.deleted_count).toBe(1);
  });

  it("family deletes from projects/foo → denied (found: false)", async () => {
    const raw = await familyCall("memory_delete", {
      namespace: "projects/foo",
      key: "status",
    });
    const result = parse(raw) as { found?: boolean; error?: string };
    expect(result.found).toBe(false);
    expect(result.error).toBeUndefined();
  });

  it("family namespace-wide delete on shared/family/board → previews only caller-owned entries", async () => {
    process.env.MUNIN_ALLOW_NAMESPACE_DELETE = "true";
    const previewRaw = await familyCall("memory_delete", {
      namespace: "shared/family/board",
    });
    const preview = parse(previewRaw) as {
      phase: string;
      delete_token: string;
      will_delete: { state_count: number; log_count: number; keys?: string[] };
    };

    expect(preview.phase).toBe("preview");
    expect(preview.will_delete.state_count).toBe(1);
    expect(preview.will_delete.log_count).toBe(1);
    expect(preview.will_delete.keys).toEqual(["alice-note"]);

    const deleteRaw = await familyCall("memory_delete", {
      namespace: "shared/family/board",
      delete_token: preview.delete_token,
    });
    const del = parse(deleteRaw) as { deleted_count: number };
    expect(del.deleted_count).toBe(2);

    const ownerStillThereRaw = await ownerCall("memory_read", {
      namespace: "shared/family/board",
      key: "owner-note",
    });
    const ownerStillThere = parse(ownerStillThereRaw) as { found: boolean };
    expect(ownerStillThere.found).toBe(true);

    const aliceGoneRaw = await familyCall("memory_read", {
      namespace: "shared/family/board",
      key: "alice-note",
    });
    const aliceGone = parse(aliceGoneRaw) as { found: boolean };
    expect(aliceGone.found).toBe(false);
    delete process.env.MUNIN_ALLOW_NAMESPACE_DELETE;
  });

  it("owner namespace-wide delete on shared/family/board → deletes all owners' entries", async () => {
    process.env.MUNIN_ALLOW_NAMESPACE_DELETE = "true";
    const previewRaw = await ownerCall("memory_delete", {
      namespace: "shared/family/board",
    });
    const preview = parse(previewRaw) as {
      phase: string;
      delete_token: string;
      will_delete: { state_count: number; log_count: number };
    };

    expect(preview.phase).toBe("preview");
    expect(preview.will_delete.state_count).toBe(2);
    expect(preview.will_delete.log_count).toBe(2);

    const deleteRaw = await ownerCall("memory_delete", {
      namespace: "shared/family/board",
      delete_token: preview.delete_token,
    });
    const del = parse(deleteRaw) as { deleted_count: number };
    expect(del.deleted_count).toBe(4);

    const ownerGoneRaw = await ownerCall("memory_read", {
      namespace: "shared/family/board",
      key: "owner-note",
    });
    const ownerGone = parse(ownerGoneRaw) as { found: boolean };
    expect(ownerGone.found).toBe(false);

    const aliceGoneRaw = await familyCall("memory_read", {
      namespace: "shared/family/board",
      key: "alice-note",
    });
    const aliceGone = parse(aliceGoneRaw) as { found: boolean };
    expect(aliceGone.found).toBe(false);
    delete process.env.MUNIN_ALLOW_NAMESPACE_DELETE;
  });

  it("family specific delete on owner-owned shared entry → previews zero deletions", async () => {
    const raw = await familyCall("memory_delete", {
      namespace: "shared/family/board",
      key: "owner-note",
    });
    const result = parse(raw) as {
      phase: string;
      will_delete: { state_count: number };
    };
    expect(result.phase).toBe("preview");
    expect(result.will_delete.state_count).toBe(0);
  });

  it("agent deletes from unauthorized namespace → access_denied", async () => {
    const raw = await agentCall("memory_delete", {
      namespace: "projects/foo",
      key: "status",
    });
    const result = parse(raw) as { error: string };
    expect(result.error).toBe("access_denied");
  });
});

// ---------------------------------------------------------------------------
// memory_insights
// ---------------------------------------------------------------------------

describe("memory_insights — access enforcement", () => {
  it("owner memory_insights → returns (possibly empty) entries array", async () => {
    const raw = await ownerCall("memory_insights");
    const result = parse(raw) as { entries: unknown[]; total: number };
    expect(Array.isArray(result.entries)).toBe(true);
    expect(typeof result.total).toBe("number");
  });

  it("non-owner memory_insights → empty result set regardless of data", async () => {
    // Seed some data first
    await ownerCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "Data that should not appear in insights for non-owner",
    });

    const familyRaw = await familyCall("memory_insights");
    const familyResult = parse(familyRaw) as { entries: unknown[]; total: number };
    expect(familyResult.entries).toHaveLength(0);
    expect(familyResult.total).toBe(0);

    const agentRaw = await agentCall("memory_insights");
    const agentResult = parse(agentRaw) as { entries: unknown[]; total: number };
    expect(agentResult.entries).toHaveLength(0);
    expect(agentResult.total).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// memory_history
// ---------------------------------------------------------------------------

describe("memory_history — access enforcement", () => {
  beforeEach(async () => {
    await ownerCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "History test entry",
    });
    await ownerCall("memory_write", {
      namespace: "users/alice/notes",
      key: "today",
      content: "Alice history entry",
    });
  });

  it("family with namespace projects/foo → empty history (namespace filtered)", async () => {
    const raw = await familyCall("memory_history", {
      namespace: "projects/foo",
    });
    const result = parse(raw) as { count: number; entries: unknown[] };
    expect(result.count).toBe(0);
    expect(result.entries).toHaveLength(0);
  });

  it("family without namespace filter → only entries from accessible namespaces", async () => {
    const raw = await familyCall("memory_history");
    const result = parse(raw) as { entries: Array<{ namespace: string }> };
    const namespaces = result.entries.map((e) => e.namespace);
    expect(namespaces).not.toContain("projects/foo");
    // All returned entries must be in alice-accessible namespaces
    for (const ns of namespaces) {
      expect(
        ns.startsWith("users/alice/") || ns.startsWith("shared/family/")
      ).toBe(true);
    }
  });

  it("owner without namespace → sees all history entries", async () => {
    const raw = await ownerCall("memory_history");
    const result = parse(raw) as { entries: Array<{ namespace: string }> };
    const namespaces = result.entries.map((e) => e.namespace);
    expect(namespaces).toContain("projects/foo");
  });
});

// ---------------------------------------------------------------------------
// Meta-test: every registered tool has at least one test in this file
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// memory_consolidate
// ---------------------------------------------------------------------------

describe("memory_consolidate — access enforcement", () => {
  it("owner memory_consolidate → returns unavailable (consolidation disabled in test env)", async () => {
    const raw = await ownerCall("memory_consolidate");
    const result = parse(raw) as { found?: boolean; error?: string };
    // Consolidation is not enabled in test env — expect unavailable error
    expect(result.error).toBe("unavailable");
  });

  it("family memory_consolidate → denied (invisible)", async () => {
    const raw = await familyCall("memory_consolidate");
    const result = parse(raw) as { found?: boolean; error?: string };
    expect(result.found).toBe(false);
  });

  it("agent memory_consolidate → denied", async () => {
    const raw = await agentCall("memory_consolidate");
    const result = parse(raw) as { found?: boolean; error?: string };
    expect(result.error).toBe("access_denied");
  });
});

// memory_retrieval_feedback
// ---------------------------------------------------------------------------

describe("memory_retrieval_feedback — access enforcement", () => {
  it("owner memory_retrieval_feedback → succeeds", async () => {
    const raw = await ownerCall("memory_retrieval_feedback", {
      feedback_type: "good_results",
      detail: "test feedback",
    });
    const result = parse(raw) as { ok: boolean; feedback_type: string; id: string };
    expect(result.ok).toBe(true);
    expect(result.feedback_type).toBe("good_results");
    expect(result.id).toBeDefined();
  });

  it("family memory_retrieval_feedback → denied (invisible)", async () => {
    const raw = await familyCall("memory_retrieval_feedback", {
      feedback_type: "bad_results",
    });
    const result = parse(raw) as { found: boolean };
    expect(result.found).toBe(false);
  });

  it("agent memory_retrieval_feedback → denied", async () => {
    const raw = await agentCall("memory_retrieval_feedback", {
      feedback_type: "bad_results",
    });
    const result = parse(raw) as { error: string };
    expect(result.error).toBe("access_denied");
  });
});

// memory_health
// ---------------------------------------------------------------------------

describe("memory_health — access enforcement", () => {
  it("owner memory_health → returns full payload with sections", async () => {
    const raw = await ownerCall("memory_health");
    const result = parse(raw) as { ok: boolean; schema_version: number; sections: Record<string, unknown> };
    expect(result.ok).toBe(true);
    expect(result.schema_version).toBe(2);
    expect(result.sections).toBeDefined();
    expect(result.sections.size).toBeDefined();
  });

  it("family memory_health → denied (invisible, found: false)", async () => {
    const raw = await familyCall("memory_health");
    const result = parse(raw) as { ok: boolean; found: boolean };
    expect(result.ok).toBe(true);
    expect(result.found).toBe(false);
  });

  it("agent memory_health → denied (access_denied error)", async () => {
    const raw = await agentCall("memory_health");
    const result = parse(raw) as { error: string };
    expect(result.error).toBe("access_denied");
  });
});

describe("meta: all registered tools are covered", () => {
  it("every tool returned by ListTools has at least one access enforcement test", async () => {
    const server = new Server(
      { name: "test-munin-meta", version: "0.0.1" },
      { capabilities: { tools: {} } },
    );
    registerTools(server, db, undefined, ownerContext());

    const handler = (
      server as unknown as { _requestHandlers: Map<string, Function> }
    )._requestHandlers?.get("tools/list");
    expect(handler).toBeDefined();

    const listResult = await handler!({ method: "tools/list", params: {} });
    const registeredTools = (listResult as { tools: Array<{ name: string }> }).tools.map(
      (t) => t.name,
    );

    // Tools tested in this file
    const testedTools = new Set([
      "memory_write",
      "memory_update_status",
      "memory_read",
      "memory_read_batch",
      "memory_get",
      "memory_query",
      "memory_log",
      "memory_list",
      "memory_orient",
      "memory_resume",
      "memory_extract",
      "memory_review",
      "memory_narrative",
      "memory_commitments",
      "memory_patterns",
      "memory_handoff",
      "memory_attention",
      "memory_delete",
      "memory_insights",
      "memory_history",
      "memory_consolidate",
      "memory_retrieval_feedback",
      "memory_status",
      "memory_health",
      "memory_code_health",
    ]);

    const untestedTools = registeredTools.filter((name) => !testedTools.has(name));
    expect(
      untestedTools,
      `These tools have no access enforcement tests: ${untestedTools.join(", ")}`,
    ).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Configurable + per-principal tracked-namespace patterns (#157 / ADR 0001)
// ---------------------------------------------------------------------------

describe("memory_orient — configurable tracked patterns (#157)", () => {
  function dashboardNamespaces(result: unknown): string[] {
    const r = result as { dashboard: Record<string, Array<{ namespace: string }>> };
    return Object.values(r.dashboard).flat().map((e) => e.namespace);
  }

  it("owner with no meta/config still tracks projects/* and clients/* (unchanged)", async () => {
    await ownerCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "Foo",
      tags: ["active"],
    });
    const ns = dashboardNamespaces(parse(await ownerCall("memory_orient")));
    expect(ns).toContain("projects/foo");
  });

  it("owner meta/config overrides which namespaces are tracked", async () => {
    await ownerCall("memory_write", {
      namespace: "meta/config",
      key: "config",
      content: JSON.stringify({ tracked_patterns: ["papers/*"] }),
    });
    await ownerCall("memory_write", {
      namespace: "papers/p1",
      key: "status",
      content: "A paper",
      tags: ["active"],
    });
    await ownerCall("memory_write", {
      namespace: "projects/foo",
      key: "status",
      content: "A project",
      tags: ["active"],
    });
    const ns = dashboardNamespaces(parse(await ownerCall("memory_orient")));
    expect(ns).toContain("papers/p1");
    expect(ns).not.toContain("projects/foo");
  });

  it("owner tracked-pattern matching is ASCII case-sensitive like namespace queries", async () => {
    await ownerCall("memory_write", {
      namespace: "meta/config",
      key: "config",
      content: JSON.stringify({ tracked_patterns: ["Projects/*"] }),
    });
    await ownerCall("memory_write", {
      namespace: "Projects/Case",
      key: "status",
      content: "Uppercase project",
      tags: ["active"],
    });
    await ownerCall("memory_write", {
      namespace: "projects/case",
      key: "status",
      content: "Lowercase project",
      tags: ["active"],
    });

    const ns = dashboardNamespaces(parse(await ownerCall("memory_orient")));
    expect(ns).toContain("Projects/Case");
    expect(ns).not.toContain("projects/case");
  });

  it("family with personal config sees their own tracked namespaces in the dashboard", async () => {
    await ownerCall("memory_write", {
      namespace: "users/alice/meta",
      key: "config",
      content: JSON.stringify({ tracked_patterns: ["users/alice/projects/*"] }),
    });
    await ownerCall("memory_write", {
      namespace: "users/alice/projects/garden",
      key: "status",
      content: "Garden redesign",
      tags: ["active"],
    });
    const ns = dashboardNamespaces(parse(await familyCall("memory_orient")));
    expect(ns).toContain("users/alice/projects/garden");
    // Owner's projects/foo (from beforeEach) is not Alice's and not readable by her.
    expect(ns).not.toContain("projects/foo");
  });

  it("family without personal config does not auto-track its own sub-namespaces (must opt in)", async () => {
    // No users/alice/meta config written. The default patterns (projects/*, clients/*)
    // do NOT match users/alice/projects/*, so Alice's own project is not tracked until
    // she (or a profile) seeds a config selecting it.
    await ownerCall("memory_write", {
      namespace: "users/alice/projects/garden",
      key: "status",
      content: "Garden",
      tags: ["active"],
    });
    const ns = dashboardNamespaces(parse(await familyCall("memory_orient")));
    expect(ns).not.toContain("users/alice/projects/garden");
  });
});

// ---------------------------------------------------------------------------
// End-to-end: profile onboarding → per-principal orient (Phase 1 + 2 + 3)
// ---------------------------------------------------------------------------

describe("end-to-end: profile onboarding → per-principal orient", () => {
  it("a household-profile onboarding gives the principal their own conventions + dashboard", async () => {
    // Onboard Alice with the household profile — seeds users/alice/meta conventions + config.
    addPrincipal(db, {
      principalId: "alice",
      principalType: "family",
      rules: [{ pattern: "users/alice/*", permissions: "rw" }],
      profile: "household",
    });
    // She records a tracked item within her seeded taxonomy.
    await ownerCall("memory_write", {
      namespace: "users/alice/home/garden",
      key: "status",
      content: "Replant the back beds",
      tags: ["active"],
    });

    // Full orient → her personal household conventions, not the owner's.
    const full = parse(await familyCall("memory_orient", { include_full_conventions: true })) as {
      conventions: { content: string; source?: string };
    };
    expect(full.conventions.source).toBe("principal");
    expect(full.conventions.content).toContain("Household");
    expect(full.conventions.content).toContain("users/alice/home");

    // Dashboard tracks her seeded namespace (config-driven, canRead-filtered).
    const ns = Object.values(
      (parse(await familyCall("memory_orient")) as {
        dashboard: Record<string, Array<{ namespace: string }>>;
      }).dashboard,
    )
      .flat()
      .map((e) => e.namespace);
    expect(ns).toContain("users/alice/home/garden");
  });

  it("a household principal can memory_update_status its own configured tracked namespace", async () => {
    addPrincipal(db, {
      principalId: "alice",
      principalType: "family",
      rules: [{ pattern: "users/alice/*", permissions: "rw" }],
      profile: "household",
    });
    // users/alice/home/* is tracked by Alice's seeded config, so the write-side
    // guard must accept update_status here (it used to hard-reject anything
    // outside projects/*|clients/*).
    const ok = parse(
      await familyCall("memory_update_status", {
        namespace: "users/alice/home/cleanup",
        phase: "Active",
        current_work: "Declutter the garage",
        next_steps: ["Sort tools"],
        lifecycle: "active",
      }),
    ) as { status?: string; error?: string };
    expect(ok.error).toBeUndefined();
    expect(ok.status).toBe("created");

    // A namespace NOT in her tracked patterns is still rejected.
    const rejected = parse(
      await familyCall("memory_update_status", {
        namespace: "users/alice/notes/random",
        current_work: "x",
      }),
    ) as { error?: string };
    expect(rejected.error).toBe("validation_error");
  });
});

// ---------------------------------------------------------------------------
// Part 1 (#164): per-principal tracked patterns on the remaining write paths
// (memory_extract suggestions + commitment derivation).
// ---------------------------------------------------------------------------

describe("per-principal tracked patterns — extract + commitments (#164)", () => {
  function onboardAliceHousehold(): void {
    addPrincipal(db, {
      principalId: "alice",
      principalType: "family",
      rules: [{ pattern: "users/alice/*", permissions: "rw" }],
      profile: "household",
    });
  }

  it("memory_extract suggests memory_update_status for a household tracked namespace", async () => {
    onboardAliceHousehold();

    const result = parse(
      await familyCall("memory_extract", {
        conversation_text: [
          "Current work: repaint the fence.",
          "Next steps:",
          "- Buy paint",
          "- Sand the boards",
        ].join("\n"),
        namespace_hint: "users/alice/home/fence",
      }),
    ) as {
      suggestions: Array<{ action: string; namespace: string; status_patch?: { next_steps?: string[] } }>;
    };

    // users/alice/home/* is tracked by Alice's household config, so the suggestion
    // must be a status update, not a plain memory_write.
    expect(result.suggestions).toContainEqual(
      expect.objectContaining({
        action: "memory_update_status",
        namespace: "users/alice/home/fence",
      }),
    );
    expect(
      result.suggestions.some(
        (s) => s.action === "memory_write" && s.namespace === "users/alice/home/fence",
      ),
    ).toBe(false);
  });

  it("a household next-step becomes a commitment surfaced by memory_commitments", async () => {
    onboardAliceHousehold();

    await familyCall("memory_update_status", {
      namespace: "users/alice/home/garden",
      phase: "Active",
      current_work: "Replant the back beds",
      next_steps: ["Buy compost"],
      lifecycle: "active",
    });

    const commitments = parse(await familyCall("memory_commitments")) as {
      open?: Array<{ text: string; namespace: string }>;
    };

    const openTexts = (commitments.open ?? []).map((c) => c.text);
    expect(openTexts).toContain("Buy compost");
    expect(
      (commitments.open ?? []).some((c) => c.namespace === "users/alice/home/garden"),
    ).toBe(true);
  });

  it("owner calling memory_commitments does not close a family principal's tracked_next_step (#164 Finding 1)", async () => {
    // Onboard Alice with household profile so users/alice/home/* is tracked for her.
    onboardAliceHousehold();

    // Alice writes a status with a next step → creates an open tracked_next_step commitment.
    await familyCall("memory_update_status", {
      namespace: "users/alice/home/garden",
      phase: "Active",
      current_work: "Plant herbs",
      next_steps: ["Buy seedlings"],
      lifecycle: "active",
    });

    // Confirm Alice's commitment is open in the DB before owner reads.
    const dbBefore = listCommitments(db, { includeResolved: true, limit: 10 });
    expect(dbBefore.some((r) => r.text === "Buy seedlings" && r.status === "open")).toBe(true);

    // Owner calls unscoped memory_commitments. Owner's tracked patterns are
    // projects/* and clients/* — does NOT include users/alice/home/*.
    // This must NOT close Alice's open commitment in the DB.
    await ownerCall("memory_commitments", {});

    // Check the DB DIRECTLY — before Alice's next sync could re-open the commitment.
    // If the bug is present, Alice's tracked_next_step will be "done" here.
    const dbAfter = listCommitments(db, { includeResolved: true, limit: 10 });
    expect(
      dbAfter.some((r) => r.text === "Buy seedlings" && r.status === "open"),
      "Alice's commitment must remain open in the DB after owner calls memory_commitments",
    ).toBe(true);
  });
});

describe("dormant projects reveal nothing about hidden logs (MUNIN-483)", () => {
  it("ignores recent logs in a sub-namespace the principal cannot read", async () => {
    const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    await ownerCall("memory_write", { namespace: "projects/reports", key: "status", content: "## Phase\nReports", tags: ["active"] });
    db.prepare("UPDATE entries SET updated_at = ? WHERE namespace = 'projects/reports'").run(old);
    await ownerCall("memory_log", { namespace: "projects/reports/hidden", content: "Recent hidden work" });

    type Orient = { dashboard_meta: { counts: Record<string, number> } };
    const owner = parse(await ownerCall("memory_orient")) as Orient;
    const reader = parse(await exactParentConsumerCall("memory_orient")) as Orient;
    expect(owner.dashboard_meta.counts).toMatchObject({ active: 1, dormant: 0 });
    expect(reader.dashboard_meta.counts).toMatchObject({ active: 0, dormant: 1 });
  });
});
