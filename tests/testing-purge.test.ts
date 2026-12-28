import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { parseArgs, rejectMisplacedDryRun } from "../src/admin-cli.js";
import { appendLog, initDatabase, nowUTC, readState, storeEmbedding, supersedeState, writeState } from "../src/db.js";
import { purgeTestingNamespaces } from "../src/testing-purge.js";
import { createTestStorage } from "./helpers/test-storage.js";

const storage = createTestStorage("testing-purge");
let db: Database.Database;

const count = (sql: string) => db.prepare(sql).pluck().get() as number;

beforeEach(() => {
  db = initDatabase(storage.path);
  for (const namespace of ["testing", "testing/a", "testing/a/deep", "testing/b", "testing_x/a", "testingground", "projects/testing/a"]) {
    writeState(db, namespace, "note", `state in ${namespace}`, [], "someone");
    appendLog(db, namespace, `log in ${namespace}`, []);
  }
});

afterEach(() => {
  db.close();
  storage.cleanup();
});

describe("testing purge", () => {
  it("only reports until it is confirmed", () => {
    const result = purgeTestingNamespaces(db);
    expect(result.deleted).toBe(false);
    expect(result.namespaces).toEqual(["testing", "testing/a", "testing/a/deep", "testing/b"].map((namespace) => ({ namespace, state_entries: 1, logs: 1 })));
    expect(count("SELECT count(*) FROM entries")).toBe(14);
  });

  it("removes states, logs, search rows and vectors below testing/ and nothing else", () => {
    const vector = Buffer.from(new Float32Array(384).fill(0.1).buffer);
    storeEmbedding(db, readState(db, "testing/a", "note")!.id, vector, "m", "i");
    storeEmbedding(db, readState(db, "projects/testing/a", "note")!.id, vector, "m", "i");

    expect(purgeTestingNamespaces(db, undefined, true)).toMatchObject({ deleted: true, skipped: [] });

    expect(db.prepare("SELECT DISTINCT namespace FROM entries ORDER BY 1").pluck().all()).toEqual(["projects/testing/a", "testing_x/a", "testingground"]);
    expect(count("SELECT count(*) FROM entries_fts WHERE entries_fts MATCH 'state OR log'")).toBe(6);
    expect(count("SELECT count(*) FROM entries_vec")).toBe(1);
    expect(count("SELECT count(*) FROM audit_log WHERE action = 'namespace_delete'")).toBe(4);
  });

  it("removes corrected entries together with their history", () => {
    const first = writeState(db, "testing/b", "fact", "old", []) as { id: string; updated_at: string };
    const corrected = supersedeState(db, "testing/b", "fact", first.id, "new", [], "default", first.updated_at, nowUTC(), null);
    expect(corrected.status).toBe("superseded");
    expect(count("SELECT count(*) FROM entries WHERE namespace = 'testing/b' AND key = 'fact'")).toBe(2);
    purgeTestingNamespaces(db, "testing/b", true);
    expect(count("SELECT count(*) FROM entries WHERE namespace = 'testing/b'")).toBe(0);
  });

  it("removes consolidation state and references to and from the namespace, but no others", () => {
    const edge = db.prepare("INSERT INTO cross_references (id, source_namespace, target_namespace, reference_type, extracted_at) VALUES (?, ?, ?, 'related_to', 'x')");
    edge.run("in", "projects/testing/a", "testing/a");
    edge.run("out", "testing/a", "projects/testing/a");
    edge.run("keep", "projects/testing/a", "testing_x/a");
    const meta = db.prepare("INSERT INTO consolidation_metadata (namespace, last_consolidated_at, synthesis_model, created_at, updated_at) VALUES (?, 'x', 'm', 'x', 'x')");
    meta.run("testing/a");
    meta.run("projects/testing/a");
    purgeTestingNamespaces(db, "testing/a", true);
    expect(db.prepare("SELECT id FROM cross_references").pluck().all()).toEqual(["keep"]);
    expect(db.prepare("SELECT namespace FROM consolidation_metadata").pluck().all()).toEqual(["projects/testing/a"]);
  });

  it("stops on a storage error instead of reporting it as skipped", () => {
    db.exec("CREATE TRIGGER refuse BEFORE DELETE ON entries BEGIN SELECT RAISE(ABORT, 'disk is unhappy'); END");
    expect(() => purgeTestingNamespaces(db, "testing/a", true)).toThrow(/disk is unhappy/);
  });

  it("limits itself to the given subtree", () => {
    expect(purgeTestingNamespaces(db, "testing/a/", true).namespaces.map((row) => row.namespace)).toEqual(["testing/a", "testing/a/deep"]);
    expect(readState(db, "testing/b", "note")).not.toBeNull();
  });

  it.each(["projects/a", "testing_x", "testingground", "", "*"])("refuses %j", (target) => {
    expect(() => purgeTestingNamespaces(db, target, true)).toThrow(/Only namespaces below/);
    expect(count("SELECT count(*) FROM entries")).toBe(14);
  });

  it("accepts --confirm only on this command", () => {
    const parse = (...args: string[]) => parseArgs(["node", "munin-admin", ...args]);
    expect(parse("testing", "purge", "--confirm").flags.has("--confirm")).toBe(true);
    expect(() => rejectMisplacedDryRun(parse("principals", "revoke", "a", "--confirm"))).toThrow(/--confirm/);
  });
});
