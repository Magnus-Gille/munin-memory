import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import Database from "better-sqlite3";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { unlinkSync, existsSync } from "node:fs";
import { initDatabase } from "../src/db.js";
import { MuninOAuthProvider, type ExtendedAuthInfo } from "../src/oauth.js";
import { resolveAccessContext } from "../src/access.js";
import {
  candidateTokenHashPlaceholders,
  candidateTokenHashes,
  hashTokenForStorage,
  isLegacyTokenHash,
  upgradedTokenHash,
} from "../src/token-hash.js";
import { createTestStorage } from "./helpers/test-storage.js";

const TEST_STORAGE = createTestStorage("token-hash");
const TEST_DB_PATH = TEST_STORAGE.path;

function cleanupTestDb() {
  for (const suffix of ["", "-wal", "-shm"]) {
    const path = TEST_DB_PATH + suffix;
    if (existsSync(path)) unlinkSync(path);
  }
}

afterAll(TEST_STORAGE.cleanup);

const bare = (token: string) => createHash("sha256").update(token).digest("hex");

describe("token-hash helpers (MUNIN-459)", () => {
  it("writes the tagged sha256 form", () => {
    const token = randomBytes(32).toString("hex");
    expect(hashTokenForStorage(token)).toBe(`sha256:${bare(token)}`);
  });

  it("looks up both the tagged and the legacy bare spelling", () => {
    const token = randomBytes(32).toString("hex");
    expect(candidateTokenHashes(token)).toEqual([`sha256:${bare(token)}`, bare(token)]);
  });

  it("placeholder count matches the candidate list", () => {
    expect(candidateTokenHashPlaceholders().split(",").length).toBe(candidateTokenHashes("x").length);
  });

  it("recognises only a bare 64-hex digest as legacy", () => {
    const token = "t";
    expect(isLegacyTokenHash(bare(token))).toBe(true);
    expect(isLegacyTokenHash(`sha256:${bare(token)}`)).toBe(false);
    expect(isLegacyTokenHash("sha256:short")).toBe(false);
    expect(isLegacyTokenHash("unknown:" + bare(token))).toBe(false);
    expect(isLegacyTokenHash(null)).toBe(false);
    expect(upgradedTokenHash(bare(token))).toBe(`sha256:${bare(token)}`);
  });
});

describe("token-hash coexistence in the database", () => {
  let db: Database.Database;
  let provider: MuninOAuthProvider;

  beforeEach(() => {
    cleanupTestDb();
    db = initDatabase(TEST_DB_PATH);
    provider = new MuninOAuthProvider(db, "test-legacy-api-key-12345");
  });
  afterEach(() => {
    db.close();
    cleanupTestDb();
  });

  function insertBearer(hash: string, scope = "owner", extra: { revoked_at?: string | null } = {}) {
    const id = randomUUID();
    db.prepare(
      "INSERT INTO bearer_tokens (id, token_hash, scope, created_at, revoked_at) VALUES (?, ?, ?, ?, ?)",
    ).run(id, hash, scope, new Date().toISOString(), extra.revoked_at ?? null);
    return id;
  }

  function insertAgent(principalId: string, hash: string, revokedAt: string | null = null) {
    db.prepare(
      `INSERT INTO principals (id, principal_id, principal_type, token_hash, namespace_rules, created_at, revoked_at)
       VALUES (?, ?, 'agent', ?, '[]', ?, ?)`,
    ).run(randomUUID(), principalId, hash, new Date().toISOString(), revokedAt);
  }

  const storedBearer = (id: string) =>
    (db.prepare("SELECT token_hash FROM bearer_tokens WHERE id = ?").get(id) as { token_hash: string }).token_hash;
  const storedAgent = (principalId: string) =>
    (db.prepare("SELECT token_hash FROM principals WHERE principal_id = ?").get(principalId) as { token_hash: string })
      .token_hash;

  it("authenticates a tagged bearer token and leaves it unchanged", async () => {
    const token = randomBytes(32).toString("hex");
    const id = insertBearer(hashTokenForStorage(token));
    const info = (await provider.verifyAccessToken(token)) as ExtendedAuthInfo;
    expect(info.clientId).toBe("legacy-bearer");
    expect(storedBearer(id)).toBe(`sha256:${bare(token)}`);
  });

  it("authenticates a legacy bare bearer token and upgrades the row on use", async () => {
    const token = randomBytes(32).toString("hex");
    const id = insertBearer(bare(token));
    const info = (await provider.verifyAccessToken(token)) as ExtendedAuthInfo;
    expect(info.clientId).toBe("legacy-bearer");
    expect(storedBearer(id)).toBe(`sha256:${bare(token)}`);
    // Still authenticates after the upgrade.
    await expect(provider.verifyAccessToken(token)).resolves.toBeDefined();
  });

  it("authenticates tagged and legacy agent service tokens; legacy upgrades on use", async () => {
    const tagged = randomBytes(32).toString("hex");
    const legacy = randomBytes(32).toString("hex");
    insertAgent("agent-tagged", hashTokenForStorage(tagged));
    insertAgent("agent-legacy", bare(legacy));

    const a = (await provider.verifyAccessToken(tagged)) as ExtendedAuthInfo;
    const b = (await provider.verifyAccessToken(legacy)) as ExtendedAuthInfo;
    expect(a.principalId).toBe("agent-tagged");
    expect(b.principalId).toBe("agent-legacy");
    expect(storedAgent("agent-tagged")).toBe(`sha256:${bare(tagged)}`);
    expect(storedAgent("agent-legacy")).toBe(`sha256:${bare(legacy)}`);
  });

  it("does not upgrade or authenticate a revoked agent token", async () => {
    const token = randomBytes(32).toString("hex");
    insertAgent("agent-revoked", bare(token), new Date().toISOString());
    await expect(provider.verifyAccessToken(token)).rejects.toThrow(/revoked/);
    expect(storedAgent("agent-revoked")).toBe(bare(token));
  });

  it("does not upgrade or authenticate an expired legacy agent token", async () => {
    const token = randomBytes(32).toString("hex");
    insertAgent("agent-expired", bare(token));
    db.prepare("UPDATE principals SET expires_at = ? WHERE principal_id = ?").run(
      new Date(Date.now() - 1000).toISOString(),
      "agent-expired",
    );
    await expect(provider.verifyAccessToken(token)).rejects.toThrow(/expired/);
    expect(storedAgent("agent-expired")).toBe(bare(token));
  });

  it("authenticates a legacy bearer that is still inside its retirement window and upgrades it; rejects it after expiry", async () => {
    const live = randomBytes(32).toString("hex");
    const dead = randomBytes(32).toString("hex");
    const liveId = insertBearer(bare(live));
    const deadId = insertBearer(bare(dead));
    db.prepare("UPDATE bearer_tokens SET expires_at = ? WHERE id = ?").run(new Date(Date.now() + 3600_000).toISOString(), liveId);
    db.prepare("UPDATE bearer_tokens SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), deadId);
    await expect(provider.verifyAccessToken(live)).resolves.toBeDefined();
    expect(storedBearer(liveId)).toBe(`sha256:${bare(live)}`);
    await expect(provider.verifyAccessToken(dead)).rejects.toThrow();
    expect(storedBearer(deadId)).toBe(bare(dead));
  });

  it("a legacy bearer is rejected once its upgraded row is revoked", async () => {
    const token = randomBytes(32).toString("hex");
    const id = insertBearer(bare(token));
    await provider.verifyAccessToken(token);
    db.prepare("UPDATE bearer_tokens SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    await expect(provider.verifyAccessToken(token)).rejects.toThrow();
  });

  it("the upgrade never overwrites a hash that changed since it was read", () => {
    const token = randomBytes(32).toString("hex");
    insertAgent("agent-race", bare(token));
    // Simulate a rotation landing between SELECT and UPDATE: the guarded UPDATE must be a no-op.
    db.prepare("UPDATE principals SET token_hash = ? WHERE principal_id = ?").run("sha256:" + "a".repeat(64), "agent-race");
    const r = db
      .prepare("UPDATE principals SET token_hash = ? WHERE principal_id = ? AND token_hash = ?")
      .run(upgradedTokenHash(bare(token)), "agent-race", bare(token));
    expect(r.changes).toBe(0);
    expect(storedAgent("agent-race")).toBe("sha256:" + "a".repeat(64));
  });

  it("tokens issued by the admin CLI authenticate end to end", async () => {
    const { addPrincipal, rotateToken } = await import("../src/admin-cli.js");
    const added = addPrincipal(db, { principalId: "svc-cli", principalType: "agent", rules: [] });
    const info = (await provider.verifyAccessToken(added.token!)) as ExtendedAuthInfo;
    expect(info.principalId).toBe("svc-cli");
    const rotated = rotateToken(db, "svc-cli");
    await expect(provider.verifyAccessToken(added.token!)).rejects.toThrow();
    await expect(provider.verifyAccessToken(rotated!.token)).resolves.toBeDefined();
  });

  it("rejects a revoked bearer in either spelling", async () => {
    const t1 = randomBytes(32).toString("hex");
    const t2 = randomBytes(32).toString("hex");
    insertBearer(bare(t1), "owner", { revoked_at: new Date().toISOString() });
    insertBearer(hashTokenForStorage(t2), "owner", { revoked_at: new Date().toISOString() });
    await expect(provider.verifyAccessToken(t1)).rejects.toThrow();
    await expect(provider.verifyAccessToken(t2)).rejects.toThrow();
  });

  it("fails closed for an unknown algorithm tag or a wrong token", async () => {
    const token = randomBytes(32).toString("hex");
    insertBearer(`sha3-256:${bare(token)}`);
    insertBearer(`sha256:${bare("some other token")}`);
    await expect(provider.verifyAccessToken(token)).rejects.toThrow();
  });

  it("does not let a failed upgrade (UNIQUE clash) block authentication", async () => {
    const token = randomBytes(32).toString("hex");
    const legacyId = insertBearer(bare(token));
    // A tagged duplicate that is revoked (so the legacy row is the one that matches).
    insertBearer(hashTokenForStorage(token), "owner", { revoked_at: new Date().toISOString() });
    const info = (await provider.verifyAccessToken(token)) as ExtendedAuthInfo;
    expect(info.clientId).toBe("legacy-bearer");
    expect(storedBearer(legacyId)).toBe(bare(token));
  });

  it("resolveAccessContext finds a principal by tagged or legacy token hash", () => {
    const tagged = randomBytes(32).toString("hex");
    const legacy = randomBytes(32).toString("hex");
    insertAgent("svc-tagged", hashTokenForStorage(tagged));
    insertAgent("svc-legacy", bare(legacy));
    expect(resolveAccessContext(db, "unknown-client", tagged).principalId).toBe("svc-tagged");
    expect(resolveAccessContext(db, "unknown-client", legacy).principalId).toBe("svc-legacy");
    // Read path only: no upgrade here.
    expect(storedAgent("svc-legacy")).toBe(bare(legacy));
  });
});
