import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { addPrincipal } from "../src/admin-cli.js";
import { ownerContext, resolveAccessContext, type NamespaceRule } from "../src/access.js";
import { initDatabase, vecLoaded } from "../src/db.js";
import {
  _setLastDoctorReportForTesting,
  getLastDoctorReport,
  resolveDoctorIntervalMinutes,
  runDoctorChecks,
  startDoctor,
  stopDoctor,
  type DoctorReport,
} from "../src/doctor.js";
import { registerTools } from "../src/tools.js";
import { createTestStorage } from "./helpers/test-storage.js";

const storage = createTestStorage("doctor");
let db: Database.Database;

type Handler = (request: unknown) => Promise<{ content: Array<{ text: string }> }>;

async function callTool(name: string, ctx = ownerContext()): Promise<Record<string, any>> {
  const server = new Server({ name: "doctor", version: "0" }, { capabilities: { tools: {} } });
  registerTools(server, db, undefined, ctx);
  const handler = (server as unknown as { _requestHandlers: Map<string, Handler> })._requestHandlers.get("tools/call")!;
  const response = await handler({ method: "tools/call", params: { name, arguments: {} } });
  return JSON.parse(response.content[0].text) as Record<string, any>;
}

const principal = (id: string, rules: NamespaceRule[]) =>
  addPrincipal(db, { principalId: id, principalType: "agent", rules });

const probeOf = (report: DoctorReport, id: string) => report.probes.find((probe) => probe.principal_id === id)!;

/** Row counts of every table, including the FTS and vector shadow tables. */
function tableCounts(): Record<string, number> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];
  return Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT count(*) FROM "${table}"`).pluck().get() as number]));
}

function vector(): Buffer {
  const values = new Float32Array(384);
  values[7] = 1;
  return Buffer.from(values.buffer);
}

beforeEach(() => {
  db = initDatabase(storage.path);
});

afterEach(() => {
  stopDoctor();
  _setLastDoctorReportForTesting(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  db.close();
  storage.cleanup();
});

describe("memory self-test", () => {
  it("passes for the owner and a scoped agent, and leaves nothing behind", () => {
    principal("agent-a", [{ pattern: "projects/a/*", permissions: "rw" }, { pattern: "shared", permissions: "rw" }]);
    const before = tableCounts();

    const report = runDoctorChecks(db);

    expect(report).toMatchObject({ status: "pass", semantic: "unavailable", failures: [] });
    expect(probeOf(report, "owner").outcome).toBe("pass");
    expect(probeOf(report, "agent-a")).toMatchObject({ outcome: "pass", namespaces_tested: 2 });
    expect(tableCounts()).toEqual(before);
  });

  it("covers the vector index when a phrase embedding is given", () => {
    expect(vecLoaded()).toBe(true);
    const before = tableCounts();
    const report = runDoctorChecks(db, "doctorprobe1", { buffer: vector(), model: "m", identity: "i" });
    expect(report).toMatchObject({ status: "pass", semantic: "tested" });
    expect(tableCounts()).toEqual(before);
  });

  it("names the vector step when the vector table is broken", () => {
    const report = runDoctorChecks(db, "doctorprobe1", { buffer: Buffer.alloc(12), model: "m", identity: "i" });
    expect(report.failures[0]).toMatchObject({ principal_id: "owner", step: "semantic_index" });
  });

  it("names lexical search when the FTS index misses new entries", () => {
    const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%entries_fts%'").pluck().all() as string[];
    for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger}"`);
    const report = runDoctorChecks(db);
    expect(report.status).toBe("fail");
    expect(report.failures[0]).toMatchObject({ principal_id: "owner", namespace: "doctor-probe", step: "lexical_search" });
  });

  it("names the write step when storage refuses the entry", () => {
    db.exec("CREATE TRIGGER refuse BEFORE INSERT ON entries BEGIN SELECT RAISE(ABORT, 'disk is unhappy'); END");
    expect(runDoctorChecks(db).failures[0]).toMatchObject({ step: "write", detail: "disk is unhappy" });
  });

  it("fails on classification only when no writable namespace is usable", () => {
    vi.stubEnv("MUNIN_LIBRARIAN_ENABLED", "true");
    principal("mixed", [{ pattern: "projects/a/*", permissions: "rw" }, { pattern: "clients/*", permissions: "rw" }]);
    principal("stuck", [{ pattern: "clients/*", permissions: "rw" }]);
    db.prepare("UPDATE principals SET max_classification = 'internal'").run();

    const report = runDoctorChecks(db);

    expect(probeOf(report, "mixed")).toMatchObject({ outcome: "pass", blocked_by_classification: ["clients/doctor-probe"] });
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]).toMatchObject({ principal_id: "stuck", step: "classification" });
    vi.unstubAllEnvs();
  });

  it("accepts read-only and write-only grants, and flags unreadable rules", () => {
    principal("reader", [{ pattern: "projects/*", permissions: "read" }]);
    principal("dropbox", [{ pattern: "inbox/*", permissions: "write" }]);
    principal("broken", [{ pattern: "projects/*", permissions: "rw" }]);
    db.prepare("UPDATE principals SET namespace_rules = '{}' WHERE principal_id = 'broken'").run();

    const report = runDoctorChecks(db);

    expect(probeOf(report, "reader").outcome).toBe("read_only");
    expect(probeOf(report, "dropbox").outcome).toBe("pass");
    expect(report.failures.map((failure) => [failure.principal_id, failure.step])).toEqual([["broken", "access_rules"]]);
  });

  it("probes OAuth and token access separately and ignores revoked principals", () => {
    principal("both", [{ pattern: "projects/*", permissions: "rw" }]);
    principal("gone", [{ pattern: "projects/*", permissions: "rw" }]);
    db.prepare("UPDATE principals SET revoked_at = '2026-01-01T00:00:00.000Z' WHERE principal_id = 'gone'").run();
    db.pragma("foreign_keys = OFF");
    db.prepare("INSERT INTO principal_oauth_clients (oauth_client_id, principal_id, mapped_at, mapped_by) VALUES ('c1', 'both', '2026-01-01T00:00:00.000Z', 'test')").run();

    const report = runDoctorChecks(db);

    expect(report.probes.filter((probe) => probe.principal_id === "both").map((probe) => probe.access)).toEqual(["oauth", "token"]);
    expect(report.probes.some((probe) => probe.principal_id === "gone")).toBe(false);
  });

  it("probes OAuth with the classification ceiling that OAuth tokens really get", () => {
    vi.stubEnv("MUNIN_LIBRARIAN_ENABLED", "true");
    principal("covered", [{ pattern: "clients/*", permissions: "rw" }]);
    db.prepare("UPDATE principals SET transport_type = 'dpa_covered', max_classification = 'client-confidential' WHERE principal_id = 'covered'").run();
    db.pragma("foreign_keys = OFF");
    const map = db.prepare("INSERT INTO principal_oauth_clients (oauth_client_id, principal_id, mapped_at, mapped_by) VALUES (?, ?, '2026-01-01T00:00:00.000Z', 'test')");
    map.run("c1", "covered");
    map.run("c2", "owner");

    const report = runDoctorChecks(db);
    vi.unstubAllEnvs();

    expect(report.failures.map((failure) => [failure.principal_id, failure.access, failure.step])).toEqual([["covered", "oauth", "classification"]]);
    expect(report.probes.filter((probe) => probe.principal_id === "owner").map((probe) => probe.access)).toEqual(["token", "oauth"]);
  });

  it("probes the owner token with the transport of the configured API key", () => {
    vi.stubEnv("MUNIN_LIBRARIAN_ENABLED", "true");
    db.prepare("INSERT INTO namespace_classification (namespace_pattern, min_classification, created_at, updated_at) VALUES ('doctor-probe', 'client-confidential', 'x', 'x')").run();
    expect(runDoctorChecks(db).status).toBe("pass");
    vi.stubEnv("MUNIN_BEARER_TRANSPORT_TYPE", "consumer");
    expect(runDoctorChecks(db).failures).toMatchObject([{ principal_id: "owner", access: "token", step: "classification" }]);
    vi.unstubAllEnvs();
  });

  it("is skipped when even reading the principals meets a lock", () => {
    vi.spyOn(db, "prepare").mockImplementation(() => {
      throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    });
    expect(runDoctorChecks(db)).toMatchObject({ status: "skipped", failures: [] });
    vi.restoreAllMocks();
    expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
  });

  it("reports a busy database as skipped, not failed", () => {
    const other = initDatabase(storage.path);
    try {
      principal("agent-a", [{ pattern: "projects/a/*", permissions: "rw" }]);
      other.exec("BEGIN IMMEDIATE");
      const started = performance.now();
      const report = runDoctorChecks(db);
      expect(report).toMatchObject({ status: "skipped", failures: [], probes: [{ outcome: "skipped" }] });
      // One short wait, not the connection's 5 seconds per probed access.
      expect(performance.now() - started).toBeLessThan(2000);
      expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
      other.exec("ROLLBACK");
    } finally {
      other.close();
    }
  });
});

describe("scheduled self-test", () => {
  it("logs the failing step, keeps running, and says when it recovers", async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    db.exec("CREATE TRIGGER refuse BEFORE INSERT ON entries BEGIN SELECT RAISE(ABORT, 'disk is unhappy'); END");
    startDoctor(db, 1, 10);
    expect(getLastDoctorReport()).toBeNull();

    await vi.advanceTimersByTimeAsync(10);
    expect(getLastDoctorReport()?.status).toBe("fail");
    expect(log.mock.calls.flat().join("\n")).toContain("owner (token) fails at write");

    db.exec("DROP TRIGGER refuse");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getLastDoctorReport()?.status).toBe("pass");
    expect(log.mock.calls.flat().join("\n")).toContain("passes again");
  });

  it("does not run after it is stopped or when the interval is 0", async () => {
    vi.useFakeTimers();
    startDoctor(db, 1, 10);
    stopDoctor();
    startDoctor(db, 0, 10);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(getLastDoctorReport()).toBeNull();
  });

  it("parses the interval and falls back on malformed values", () => {
    expect(["15", "0", undefined, "", "-5", "1.5", "soon", "99999999"].map((raw) => resolveDoctorIntervalMinutes(raw)))
      .toEqual([15, 0, 60, 60, 60, 60, 60, 10080]);
  });
});

describe("where a failure shows up", () => {
  const failing = (): void => {
    db.exec("CREATE TRIGGER refuse BEFORE INSERT ON entries BEGIN SELECT RAISE(ABORT, 'disk is unhappy'); END");
    _setLastDoctorReportForTesting(runDoctorChecks(db));
    db.exec("DROP TRIGGER refuse");
  };

  it("is in memory_health and the owner's orient list, but not in another principal's", async () => {
    principal("agent-a", [{ pattern: "projects/a/*", permissions: "rw" }]);
    expect((await callTool("memory_health")).sections.doctor).toMatchObject({ ok: true, status: "not_run" });

    failing();

    expect((await callTool("memory_health")).sections.doctor).toMatchObject({ ok: true, status: "fail" });
    const items = (await callTool("memory_orient")).maintenance_needed as Array<{ issue: string; suggestion: string }>;
    const item = items.find((candidate) => candidate.issue === "memory_self_test_failed");
    expect(item?.suggestion).toContain("fails at write");
    expect(item?.suggestion).toContain("1 more in memory_health");

    const agentView = JSON.stringify(await callTool("memory_orient", resolveAccessContext(db, "principal:agent-a")));
    expect(agentView).not.toContain("memory_self_test_failed");
  });
});
