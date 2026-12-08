import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync, rmSync, symlinkSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDatabase } from "../src/db.js";
import { MuninClientsStore, deriveClientSecretWrapKey, rewrapClientSecrets } from "../src/oauth.js";
import { handleOAuthClientsRemove, handleOAuthClientsRewrap, openDb, parseArgs, rejectMisplacedDryRun, removeOAuthClient } from "../src/admin-cli.js";
import { createTestStorage } from "./helpers/test-storage.js";

const STORAGE = createTestStorage("oauth-wrap-rotation");
afterAll(STORAGE.cleanup);

const OLD = deriveClientSecretWrapKey("old-wrap-key-material");
const NEW = deriveClientSecretWrapKey("new-wrap-key-material");

function client(id: string, secret: string) {
  return {
    client_id: id,
    client_secret: secret,
    redirect_uris: [new URL("http://localhost:3000/cb")],
    token_endpoint_auth_method: "client_secret_post",
    grant_types: ["authorization_code"],
    response_types: ["code"],
  };
}

let db: Database.Database;
beforeEach(() => {
  db = initDatabase(STORAGE.path);
  db.exec("DELETE FROM oauth_clients");
});
afterEach(() => {
  db.close();
});

describe("rewrapClientSecrets", () => {
  it("re-encrypts so clients read back under the new key only", async () => {
    await new MuninClientsStore(db, OLD).registerClient(client("a", "secret-a"));
    await new MuninClientsStore(db, OLD).registerClient(client("b", "secret-b"));
    const res = rewrapClientSecrets(db, OLD, NEW);
    expect(res).toMatchObject({ total: 2, rewrapped: 2, alreadyOnNewKey: 0 });
    const store = new MuninClientsStore(db, NEW);
    expect((await store.getClient("a"))?.client_secret).toBe("secret-a");
    expect((await store.getClient("b"))?.client_secret).toBe("secret-b");
    await expect(new MuninClientsStore(db, OLD).getClient("a")).rejects.toThrow();
  });

  it("is idempotent", async () => {
    await new MuninClientsStore(db, OLD).registerClient(client("a", "secret-a"));
    rewrapClientSecrets(db, OLD, NEW);
    const again = rewrapClientSecrets(db, OLD, NEW);
    expect(again).toMatchObject({ rewrapped: 0, alreadyOnNewKey: 1 });
  });

  it("dry run writes nothing", async () => {
    await new MuninClientsStore(db, OLD).registerClient(client("a", "secret-a"));
    const res = rewrapClientSecrets(db, OLD, NEW, { dryRun: true });
    expect(res).toMatchObject({ rewrapped: 1, dryRun: true });
    expect((await new MuninClientsStore(db, OLD).getClient("a"))?.client_secret).toBe("secret-a");
  });

  it("aborts atomically when a row matches neither key", async () => {
    await new MuninClientsStore(db, OLD).registerClient(client("a", "secret-a"));
    const other = deriveClientSecretWrapKey("unrelated");
    await new MuninClientsStore(db, other).registerClient(client("z", "secret-z"));
    expect(() => rewrapClientSecrets(db, OLD, NEW)).toThrow(/Client z/);
    expect((await new MuninClientsStore(db, OLD).getClient("a"))?.client_secret).toBe("secret-a");
  });

  it("refuses identical keys", () => {
    expect(() => rewrapClientSecrets(db, OLD, OLD)).toThrow(/identical/);
  });

  it("does not leak secrets in the abort error", async () => {
    const other = deriveClientSecretWrapKey("unrelated");
    await new MuninClientsStore(db, other).registerClient(client("z", "super-secret-z"));
    try {
      rewrapClientSecrets(db, OLD, NEW);
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain("super-secret-z");
    }
  });

  it("hashes key material exactly as given (runtime parity)", () => {
    expect(deriveClientSecretWrapKey(" k ").equals(deriveClientSecretWrapKey("k"))).toBe(false);
  });

  it("writes the audit row inside the same transaction", async () => {
    await new MuninClientsStore(db, OLD).registerClient(client("a", "secret-a"));
    expect(() =>
      rewrapClientSecrets(db, OLD, NEW, {
        audit: () => {
          throw new Error("audit failed");
        },
      }),
    ).toThrow(/audit failed/);
    // rolled back: still readable under the old key
    expect((await new MuninClientsStore(db, OLD).getClient("a"))?.client_secret).toBe("secret-a");
  });
});

describe("admin rewrap-secrets keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "wrapkey-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("rejects group/other-readable key files", () => {
    const f = join(dir, "old");
    writeFileSync(f, "old-wrap-key-material");
    chmodSync(f, 0o644);
    const g = join(dir, "new");
    writeFileSync(g, "new-wrap-key-material");
    chmodSync(g, 0o600);
    expect(() =>
      handleOAuthClientsRewrap(db, new Map([["--old-key-file", f], ["--new-key-file", g]]), true),
    ).toThrow(/chmod 600/);
  });

  it("rewraps using 0600 key files", async () => {
    await new MuninClientsStore(db, OLD).registerClient(client("a", "secret-a"));
    const f = join(dir, "old2");
    const g = join(dir, "new2");
    writeFileSync(f, "old-wrap-key-material\n", { mode: 0o600 });
    writeFileSync(g, "new-wrap-key-material\n", { mode: 0o600 });
    handleOAuthClientsRewrap(db, new Map([["--old-key-file", f], ["--new-key-file", g]]), true);
    expect((await new MuninClientsStore(db, NEW).getClient("a"))?.client_secret).toBe("secret-a");
  });

  it("accepts keys from environment variables and writes an audit row", async () => {
    await new MuninClientsStore(db, OLD).registerClient(client("a", "secret-a"));
    process.env.MUNIN_OAUTH_WRAP_KEY_OLD = "old-wrap-key-material";
    process.env.MUNIN_OAUTH_WRAP_KEY_NEW = "new-wrap-key-material";
    try {
      handleOAuthClientsRewrap(db, new Map(), true);
    } finally {
      delete process.env.MUNIN_OAUTH_WRAP_KEY_OLD;
      delete process.env.MUNIN_OAUTH_WRAP_KEY_NEW;
    }
    expect((await new MuninClientsStore(db, NEW).getClient("a"))?.client_secret).toBe("secret-a");
    const row = db.prepare("SELECT detail FROM audit_log WHERE action = 'oauth_wrap_key_rewrap'").get() as { detail: string };
    expect(JSON.parse(row.detail).rewrapped).toBe(1);
  });

  it("errors when no key source is given", () => {
    delete process.env.MUNIN_OAUTH_WRAP_KEY_OLD;
    delete process.env.MUNIN_OAUTH_WRAP_KEY_NEW;
    expect(() => handleOAuthClientsRewrap(db, new Map(), true)).toThrow(/Missing key/);
  });
});

describe("rewrap edge cases", () => {
  it("handles mixed state and plaintext rows", async () => {
    await new MuninClientsStore(db, OLD).registerClient(client("a", "secret-a"));
    await new MuninClientsStore(db, NEW).registerClient(client("b", "secret-b"));
    await new MuninClientsStore(db, OLD).registerClient(client("c", "secret-c"));
    // set plaintext last: constructing a store would otherwise upgrade it
    db.prepare("UPDATE oauth_clients SET client_secret = 'plain' WHERE client_id = 'a'").run();
    const res = rewrapClientSecrets(db, OLD, NEW);
    expect(res).toMatchObject({ total: 3, rewrapped: 1, alreadyOnNewKey: 1, plaintextSkipped: 1 });
    expect((db.prepare("SELECT client_secret s FROM oauth_clients WHERE client_id='a'").get() as { s: string }).s).toBe("plain");
  });

  it("swapped keys report everything as already on new key and write nothing", async () => {
    await new MuninClientsStore(db, OLD).registerClient(client("a", "secret-a"));
    const res = rewrapClientSecrets(db, NEW, OLD);
    expect(res).toMatchObject({ rewrapped: 0, alreadyOnNewKey: 1 });
  });

  it("dry run writes no audit row", async () => {
    await new MuninClientsStore(db, OLD).registerClient(client("a", "secret-a"));
    let called = false;
    rewrapClientSecrets(db, OLD, NEW, { dryRun: true, audit: () => { called = true; } });
    expect(called).toBe(false);
  });

  it("parseArgs rejects an empty --db and accepts --dry-run as a flag", () => {
    expect(() => parseArgs(["node", "x", "--db", " ", "principals", "list"])).toThrow(/non-empty/);
    expect(parseArgs(["node", "x", "oauth-clients", "rewrap-secrets", "--dry-run"]).flags.get("--dry-run")).toBe("true");
  });

  it("rejects symlinked and empty key files", () => {
    const d = mkdtempSync(join(tmpdir(), "wrapkey2-"));
    try {
      const real = join(d, "real");
      writeFileSync(real, "k", { mode: 0o600 });
      symlinkSync(real, join(d, "link"));
      writeFileSync(join(d, "empty"), "\n", { mode: 0o600 });
      const ok = join(d, "ok");
      writeFileSync(ok, "k2", { mode: 0o600 });
      expect(() => handleOAuthClientsRewrap(db, new Map([["--old-key-file", join(d, "link")], ["--new-key-file", ok]]), true)).toThrow();
      expect(() => handleOAuthClientsRewrap(db, new Map([["--old-key-file", join(d, "empty")], ["--new-key-file", ok]]), true)).toThrow(/Missing key/);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("Codex review of #444", () => {
  it("rotates a legacy MUNIN_API_KEY fallback with surrounding whitespace byte-exact", async () => {
    // The server uses the MUNIN_API_KEY fallback without trimming it.
    const legacy = deriveClientSecretWrapKey("  legacy-bearer-with-spaces \t");
    await new MuninClientsStore(db, legacy).registerClient(client("a", "secret-a"));
    process.env.MUNIN_OAUTH_WRAP_KEY_OLD = "  legacy-bearer-with-spaces \t";
    process.env.MUNIN_OAUTH_WRAP_KEY_NEW = "  new-wrap-key-material  ";
    try {
      handleOAuthClientsRewrap(db, new Map(), true);
    } finally {
      delete process.env.MUNIN_OAUTH_WRAP_KEY_OLD;
      delete process.env.MUNIN_OAUTH_WRAP_KEY_NEW;
    }
    // The new key is trimmed, as the server trims MUNIN_OAUTH_CLIENT_SECRET_KEY.
    expect((await new MuninClientsStore(db, NEW).getClient("a"))?.client_secret).toBe("secret-a");
  });

  it("remove --purge deletes the stale registration so rewrap can proceed", async () => {
    const lost = deriveClientSecretWrapKey("lost-key");
    await new MuninClientsStore(db, OLD).registerClient(client("good", "secret-good"));
    await new MuninClientsStore(db, lost).registerClient(client("stale", "secret-stale"));
    expect(() => rewrapClientSecrets(db, OLD, NEW)).toThrow(/stale.*neither/);

    // Plain remove leaves the row (and its ciphertext): rewrap still aborts.
    removeOAuthClient(db, "stale");
    expect(() => rewrapClientSecrets(db, OLD, NEW)).toThrow(/neither/);

    const res = removeOAuthClient(db, "stale", { purge: true });
    expect(res.clientRowDeleted).toBe(true);
    expect(db.prepare("SELECT 1 FROM oauth_clients WHERE client_id = 'stale'").get()).toBeUndefined();
    expect(db.prepare("SELECT action FROM audit_log WHERE action = 'oauth_client_purge'").get()).toBeDefined();
    expect(rewrapClientSecrets(db, OLD, NEW)).toMatchObject({ total: 1, rewrapped: 1 });
    expect(parseArgs(["node", "x", "oauth-clients", "remove", "stale", "--purge"]).flags.get("--purge")).toBe("true");
  });

  function seedDependents(id: string) {
    const now = new Date().toISOString();
    const exp = Date.now() + 3_600_000;
    db.prepare("INSERT INTO oauth_tokens (token, token_type, client_id, expires_at, created_at) VALUES (?, 'access', ?, ?, ?)").run(`at-${id}`, id, exp, now);
    db.prepare("INSERT INTO oauth_tokens (token, token_type, client_id, expires_at, created_at) VALUES (?, 'refresh', ?, ?, ?)").run(`rt-${id}`, id, exp, now);
    db.prepare("INSERT INTO oauth_auth_codes (code, client_id, code_challenge, redirect_uri, expires_at, created_at) VALUES (?, ?, 'c', 'http://localhost:3000/cb', ?, ?)").run(`code-${id}`, id, exp, now);
    db.prepare("INSERT INTO principal_oauth_clients (oauth_client_id, principal_id, mapped_at) VALUES (?, 'p-1', ?)").run(id, now);
  }
  const countFor = (id: string) => ({
    clients: (db.prepare("SELECT COUNT(*) AS n FROM oauth_clients WHERE client_id = ?").get(id) as { n: number }).n,
    tokens: (db.prepare("SELECT COUNT(*) AS n FROM oauth_tokens WHERE client_id = ?").get(id) as { n: number }).n,
    liveTokens: (db.prepare("SELECT COUNT(*) AS n FROM oauth_tokens WHERE client_id = ? AND revoked = 0").get(id) as { n: number }).n,
    codes: (db.prepare("SELECT COUNT(*) AS n FROM oauth_auth_codes WHERE client_id = ?").get(id) as { n: number }).n,
    mappings: (db.prepare("SELECT COUNT(*) AS n FROM principal_oauth_clients WHERE oauth_client_id = ?").get(id) as { n: number }).n,
  });

  it("purge removes the client's tokens, codes and mapping and leaves other clients alone", async () => {
    db.exec("DELETE FROM oauth_tokens; DELETE FROM oauth_auth_codes; DELETE FROM principal_oauth_clients");
    await new MuninClientsStore(db, OLD).registerClient(client("stale", "secret-stale"));
    await new MuninClientsStore(db, OLD).registerClient(client("other", "secret-other"));
    seedDependents("stale");
    seedDependents("other");

    const res = removeOAuthClient(db, "stale", { purge: true });
    expect(res).toMatchObject({ removed: true, clientRowDeleted: true, mappingsRemoved: 1, tokensRevoked: 2, codesInvalidated: 1 });
    expect(countFor("stale")).toEqual({ clients: 0, tokens: 0, liveTokens: 0, codes: 0, mappings: 0 });
    expect(countFor("other")).toEqual({ clients: 1, tokens: 2, liveTokens: 2, codes: 1, mappings: 1 });
    const detail = (db.prepare("SELECT detail FROM audit_log WHERE action = 'oauth_client_purge' ORDER BY id DESC").get() as { detail: string }).detail;
    expect(detail).toContain("client registration deleted");

    // Purging an unknown client changes nothing and reports it.
    expect(removeOAuthClient(db, "missing", { purge: true })).toMatchObject({ removed: false, clientRowDeleted: false });
  });

  it("purge rolls back everything when the audit write fails", async () => {
    db.exec("DELETE FROM oauth_tokens; DELETE FROM oauth_auth_codes; DELETE FROM principal_oauth_clients");
    await new MuninClientsStore(db, OLD).registerClient(client("stale", "secret-stale"));
    seedDependents("stale");
    db.exec(`CREATE TEMP TRIGGER fail_audit BEFORE INSERT ON audit_log
      WHEN NEW.action = 'oauth_client_purge' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
    try {
      expect(() => removeOAuthClient(db, "stale", { purge: true })).toThrow(/audit unavailable/);
    } finally {
      db.exec("DROP TRIGGER fail_audit");
    }
    expect(countFor("stale")).toEqual({ clients: 1, tokens: 2, liveTokens: 2, codes: 1, mappings: 1 });
  });
});

describe("rewrap-secrets --dry-run via the CLI", () => {
  it("opens the database read-only: no migration, no data change", async () => {
    const d = mkdtempSync(join(tmpdir(), "wrapdry-"));
    try {
      const path = join(d, "m.db");
      const setup = initDatabase(path);
      await new MuninClientsStore(setup, OLD).registerClient(client("a", "secret-a"));
      const latest = (setup.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number }).v;
      // Pretend the latest migration has not run yet; a non-read-only open would re-apply it.
      setup.prepare("DELETE FROM schema_version WHERE version = ?").run(latest);
      setup.pragma("wal_checkpoint(TRUNCATE)");
      const before = setup.prepare("SELECT client_secret FROM oauth_clients WHERE client_id = 'a'").get();
      setup.close();
      const fileHash = () => createHash("sha256").update(readFileSync(path)).digest("hex");
      const hashBefore = fileHash();
      const modeBefore = statSync(path).mode;

      const r = spawnSync("npx", ["tsx", "src/admin-cli.ts", "--db", path, "oauth-clients", "rewrap-secrets", "--dry-run", "--json"], {
        encoding: "utf8",
        env: { ...process.env, MUNIN_OAUTH_WRAP_KEY_OLD: "old-wrap-key-material", MUNIN_OAUTH_WRAP_KEY_NEW: "new-wrap-key-material" },
      });
      expect(r.status, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout.trim().split("\n").pop()!)).toMatchObject({ dryRun: true, rewrapped: 1 });
      // The main database file itself is byte-identical and keeps its mode.
      expect(fileHash()).toBe(hashBefore);
      expect(statSync(path).mode).toBe(modeBefore);

      const after = new Database(path, { readonly: true });
      try {
        expect(after.prepare("SELECT 1 FROM schema_version WHERE version = ?").get(latest)).toBeUndefined();
        expect(after.prepare("SELECT client_secret FROM oauth_clients WHERE client_id = 'a'").get()).toEqual(before);
        expect(after.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'oauth_wrap_key_rewrap'").get()).toEqual({ n: 0 });
      } finally {
        after.close();
      }
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("rewrap and remove CLI output", () => {
  function capture() {
    const out: string[] = [];
    const err: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    const error = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
    return { out, err, restore: () => { log.mockRestore(); error.mockRestore(); } };
  }
  function withKeys<T>(oldKey: string, newKey: string, fn: () => T): T {
    process.env.MUNIN_OAUTH_WRAP_KEY_OLD = oldKey;
    process.env.MUNIN_OAUTH_WRAP_KEY_NEW = newKey;
    try {
      return fn();
    } finally {
      delete process.env.MUNIN_OAUTH_WRAP_KEY_OLD;
      delete process.env.MUNIN_OAUTH_WRAP_KEY_NEW;
    }
  }

  it("prints a dry-run summary and warns when there is nothing to rewrap", () => {
    const c = capture();
    try {
      withKeys("old-wrap-key-material", "new-wrap-key-material", () =>
        handleOAuthClientsRewrap(db, new Map([["--dry-run", "true"]]), false),
      );
    } finally {
      c.restore();
    }
    expect(c.out.join("\n")).toMatch(/^\[dry-run\] Client secrets: 0 total, 0 would be re-wrapped/);
    expect(c.err.join("\n")).toMatch(/0 confidential client secrets found/);
  });

  it("warns that the keys look swapped when everything is already on the new key", async () => {
    await new MuninClientsStore(db, NEW).registerClient(client("a", "secret-a"));
    const c = capture();
    try {
      withKeys("old-wrap-key-material", "new-wrap-key-material", () => handleOAuthClientsRewrap(db, new Map(), false));
    } finally {
      c.restore();
    }
    expect(c.out.join("\n")).toMatch(/^Client secrets: 1 total, 0 re-wrapped, 1 already on new key/);
    expect(c.err.join("\n")).toMatch(/probably swapped/);
  });

  it("rejects a key path that is not a regular file", () => {
    const d = mkdtempSync(join(tmpdir(), "wrapdir-"));
    try {
      expect(() =>
        withKeys("x", "new-wrap-key-material", () => handleOAuthClientsRewrap(db, new Map([["--old-key-file", d]]), true)),
      ).toThrow(/not a regular file/);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("reports a purge in JSON and text", async () => {
    await new MuninClientsStore(db, OLD).registerClient(client("p1", "s1"));
    await new MuninClientsStore(db, OLD).registerClient(client("p2", "s2"));
    const c = capture();
    try {
      handleOAuthClientsRemove(db, "p1", true, true);
      handleOAuthClientsRemove(db, "p2", false, true);
    } finally {
      c.restore();
    }
    expect(JSON.parse(c.out[0])).toMatchObject({ oauthClientId: "p1", removed: true, clientRowDeleted: true });
    expect(c.out[1]).toMatch(/^Removed OAuth client p2: .*registration deleted$/);
  });
});

describe("admin CLI guards for rewrap and purge", () => {
  it("allows --dry-run and --purge only on their own commands", () => {
    const parse = (...a: string[]) => parseArgs(["node", "x", ...a]);
    expect(() => rejectMisplacedDryRun(parse("oauth-clients", "rewrap-secrets", "--dry-run"))).not.toThrow();
    expect(() => rejectMisplacedDryRun(parse("oauth-clients", "remove", "c", "--purge"))).not.toThrow();
    expect(() => rejectMisplacedDryRun(parse("oauth-clients", "remove", "c", "--dry-run"))).toThrow(/--dry-run is only supported/);
    expect(() => rejectMisplacedDryRun(parse("oauth-clients", "list", "--purge"))).toThrow(/--purge is only supported/);
  });

  it("opens read-only without creating or migrating a database", () => {
    const d = mkdtempSync(join(tmpdir(), "wrapro-"));
    try {
      expect(() => openDb(join(d, "missing.db"), false, true)).toThrow();
      const path = join(d, "m.db");
      initDatabase(path).close();
      const ro = openDb(path, false, true);
      try {
        expect(ro.readonly).toBe(true);
        expect(() => ro.prepare("DELETE FROM oauth_clients").run()).toThrow(/readonly/);
      } finally {
        ro.close();
      }
      expect(() => openDb(join(d, "absent.db"), false)).toThrow(/Database not found/);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
