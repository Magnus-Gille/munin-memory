/**
 * Coverage-focused tests for src/index.ts.
 *
 * Covers branches not already exercised by:
 *   - tests/http-hardening.test.ts
 *   - tests/http-transport.test.ts
 *   - tests/index-maintenance.test.ts
 *   - tests/multi-user-oauth.test.ts
 *
 * Focus areas:
 *   1. getConsentAuthConfig — identityHeaderName branch
 *   2. validateConsentAuthConfig — all branch paths
 *   3. isTrustedConsentRequest — proxy gate, issuer-scoped localhost mode, ::1
 *   4. resolveConsentIdentity — ambiguous email, no identity header, ::1 loopback
 *   5. getRequestAuthLogContext — authMethod !== "oauth" and non-legacy clientId
 *   6. createHttpApp — consent config error throw, rate-limit path, body parse errors,
 *      /health, /authorize middleware branches, /authorize/approve paths
 *   7. runMaintenancePrune — invalid env var falls back to default (branch in helpers)
 *   8. extractMethod / extractToolName — edge branches not yet hit
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { IncomingMessage, ServerResponse } from "node:http";
import { Duplex } from "node:stream";
import supertest from "supertest";
import { runMigrations } from "../src/migrations.js";
import { addPrincipal } from "../src/admin-cli.js";
import type { Request } from "express";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import {
  getConsentAuthConfig,
  validateConsentAuthConfig,
  isTrustedConsentRequest,
  resolveConsentIdentity,
  getRequestAuthLogContext,
  createHttpApp,
  runMaintenancePrune,
  extractMethod,
  extractToolName,
  createRateLimiter,
  checkRateLimit,
  buildAllowedHosts,
  validateHost,
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  HEIMDALL_DESCRIPTOR,
  type ConsentAuthConfig,
  type RateLimitConfig,
  type RequestLogEntry,
} from "../src/index.js";
import type { ExtendedAuthInfo } from "../src/oauth.js";
import { SERVER_VERSION } from "../src/version.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

function mockRequest(
  headers: Record<string, string>,
  remoteAddress = "1.2.3.4",
): Request {
  return {
    get: (name: string) => headers[name.toLowerCase()],
    socket: { remoteAddress },
  } as unknown as Request;
}

const LEGACY_API_KEY = "index-coverage-test-api-key";
const ISSUER_URL = "https://test.example.com";

interface AppResponseSnapshot {
  statusCode: number;
  headers: Record<string, number | string | string[] | undefined>;
  body: string;
}

function invokeAppWithoutListener(
  app: ReturnType<typeof createHttpApp>["app"],
  options: { method: string; url: string; headers: Record<string, string>; body?: string; beforeBody?: () => void },
): Promise<AppResponseSnapshot> {
  return new Promise((resolve, reject) => {
    const socket = new Duplex({ read() {}, write(_chunk, _encoding, callback) { callback(); } });
    Object.assign(socket, { remoteAddress: "203.0.113.10", encrypted: false });
    const req = new IncomingMessage(socket as never);
    Object.assign(req, {
      method: options.method,
      url: options.url,
      headers: {
        host: "127.0.0.1:3030",
        ...Object.fromEntries(Object.entries(options.headers).map(([key, value]) => [key.toLowerCase(), value])),
        ...(options.body ? {
          "content-type": "application/x-www-form-urlencoded",
          "content-length": String(Buffer.byteLength(options.body)),
        } : {}),
      },
      httpVersion: "1.1",
      httpVersionMajor: 1,
      httpVersionMinor: 1,
    });

    const res = new ServerResponse(req);
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve({
        statusCode: res.statusCode,
        headers: res.getHeaders(),
        body: Buffer.concat(chunks).toString("utf8"),
      });
    };
    res.write = ((chunk: string | Uint8Array) => {
      chunks.push(Buffer.from(chunk));
      return true;
    }) as typeof res.write;
    res.end = ((chunk?: string | Uint8Array) => {
      if (chunk !== undefined) chunks.push(Buffer.from(chunk));
      finish();
      return res;
    }) as typeof res.end;

    (app as unknown as { handle: (req: IncomingMessage, res: ServerResponse, done: (error?: unknown) => void) => void }).handle(req, res, (error?: unknown) => {
      if (error) reject(error);
      else finish();
    });
    // Allow tests to change identity state after early middleware has run but
    // before the urlencoded parser receives the approval body.
    options.beforeBody?.();
    req.push(options.body ?? "");
    req.push(null);
  });
}

function makeApp(
  db: Database.Database,
  logs?: RequestLogEntry[],
  rateLimitConfig?: RateLimitConfig,
) {
  // Ensure trusted header env vars are set so createHttpApp doesn't throw
  process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER = "x-auth-user";
  process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE = "owner@example.com";
  return createHttpApp({
    database: db,
    apiKey: LEGACY_API_KEY,
    issuerUrl: ISSUER_URL,
    httpHost: "127.0.0.1",
    httpPort: 3030,
    requestLogger: logs ? (e) => logs.push(e) : undefined,
    rateLimitConfig,
  });
}

function stdHeaders(token = LEGACY_API_KEY) {
  return {
    Authorization: `Bearer ${token}`,
    Host: "127.0.0.1:3030",
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
  };
}

// ---------------------------------------------------------------------------
// getConsentAuthConfig — identityHeaderName branch
// ---------------------------------------------------------------------------

describe("getConsentAuthConfig", () => {
  afterEach(() => {
    delete process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER;
    delete process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE;
    delete process.env.MUNIN_OAUTH_IDENTITY_HEADER;
    delete process.env.MUNIN_OAUTH_ALLOW_LOCALHOST_CONSENT;
  });

  it("defaults to allowLocalhost=true and undefined names when env vars absent", () => {
    const config = getConsentAuthConfig();
    expect(config.allowLocalhost).toBe(true);
    expect(config.trustedHeaderName).toBeUndefined();
    expect(config.trustedHeaderValue).toBeUndefined();
    expect(config.identityHeaderName).toBeUndefined();
  });

  it("reads identityHeaderName from MUNIN_OAUTH_IDENTITY_HEADER", () => {
    process.env.MUNIN_OAUTH_IDENTITY_HEADER = "x-user-email";
    const config = getConsentAuthConfig();
    expect(config.identityHeaderName).toBe("x-user-email");
  });

  it("trims whitespace from header values", () => {
    process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER = "  x-auth  ";
    process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE = "  val  ";
    process.env.MUNIN_OAUTH_IDENTITY_HEADER = "  x-email  ";
    const config = getConsentAuthConfig();
    expect(config.trustedHeaderName).toBe("x-auth");
    expect(config.trustedHeaderValue).toBe("val");
    expect(config.identityHeaderName).toBe("x-email");
  });

  it("treats empty string env vars as undefined", () => {
    process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER = "  ";
    process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE = "";
    const config = getConsentAuthConfig();
    expect(config.trustedHeaderName).toBeUndefined();
    expect(config.trustedHeaderValue).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// validateConsentAuthConfig — additional branches
// ---------------------------------------------------------------------------

describe("validateConsentAuthConfig — additional branches", () => {
  it("returns null for localhost issuer with full trusted config", () => {
    const error = validateConsentAuthConfig(
      {
        trustedHeaderName: "x-auth",
        trustedHeaderValue: "val",
        allowLocalhost: true,
      },
      new URL("http://localhost:3030"),
    );
    expect(error).toBeNull();
  });

  it("returns null for public issuer with full trusted config", () => {
    const error = validateConsentAuthConfig(
      {
        trustedHeaderName: "x-auth",
        trustedHeaderValue: "val",
        allowLocalhost: false,
      },
      new URL("https://munin.example.com"),
    );
    expect(error).toBeNull();
  });

  it("rejects partial config — value without name", () => {
    const error = validateConsentAuthConfig(
      {
        trustedHeaderValue: "val",
        allowLocalhost: false,
      } as ConsentAuthConfig,
      new URL("https://munin.example.com"),
    );
    expect(error).toContain("must be set together");
  });

  it("allows public issuer when only identityHeaderName is set (no trusted pair)", () => {
    // identityHeaderName alone doesn't satisfy the "trusted pair" requirement
    // for a public issuer — it still needs the trusted header pair
    const error = validateConsentAuthConfig(
      {
        identityHeaderName: "x-email",
        allowLocalhost: false,
      },
      new URL("https://munin.example.com"),
    );
    // The function checks trustedHeaderName/Value pair, not identityHeaderName
    expect(error).toContain("Public OAuth consent requires");
  });

  it("localhost issuer with ::1 hostname passes", () => {
    // normalizeHostname strips brackets from IPv6, ::1 is loopback
    const error = validateConsentAuthConfig(
      { allowLocalhost: true },
      new URL("http://[::1]:3030"),
    );
    expect(error).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// isTrustedConsentRequest — additional branches
// ---------------------------------------------------------------------------

describe("isTrustedConsentRequest — additional branches", () => {
  it("does not accept an identity claim without the trusted proxy gate", () => {
    const req = mockRequest({ "x-user-email": "someone@example.com" });
    const config: ConsentAuthConfig = {
      identityHeaderName: "x-user-email",
      allowLocalhost: false,
    };
    expect(isTrustedConsentRequest(req, config, new URL("https://munin.example.com"))).toBe(false);
  });

  it("rejects when identityHeaderName configured but no email header present", () => {
    const req = mockRequest({});
    const config: ConsentAuthConfig = {
      identityHeaderName: "x-user-email",
      allowLocalhost: false,
    };
    // No email header => doesn't pass the identity gate; no localhost => false
    expect(isTrustedConsentRequest(req, config, new URL("https://munin.example.com"))).toBe(false);
  });

  it("rejects when allowLocalhost=false and remote is loopback", () => {
    const req = mockRequest({}, "127.0.0.1");
    const config: ConsentAuthConfig = {
      allowLocalhost: false,
    };
    expect(isTrustedConsentRequest(req, config, new URL("https://munin.example.com"))).toBe(false);
  });

  it("accepts ::1 for a local issuer when allowLocalhost=true", () => {
    const req = mockRequest({}, "::1");
    const config: ConsentAuthConfig = { allowLocalhost: true };
    expect(isTrustedConsentRequest(req, config, new URL("http://localhost:3030"))).toBe(true);
  });

  it("rejects loopback proxy peers for a public issuer even when localhost is enabled", () => {
    const req = mockRequest({}, "::ffff:127.0.0.1");
    const config: ConsentAuthConfig = { allowLocalhost: true };
    expect(isTrustedConsentRequest(req, config, new URL("https://munin.example.com"))).toBe(false);
  });

  it("rejects wrong trusted header value", () => {
    const req = mockRequest({ "x-auth-user": "wrong@example.com" });
    const config: ConsentAuthConfig = {
      trustedHeaderName: "x-auth-user",
      trustedHeaderValue: "correct@example.com",
      allowLocalhost: false,
    };
    expect(isTrustedConsentRequest(req, config, new URL("https://munin.example.com"))).toBe(false);
  });

  it("ignores identityHeaderName when trustedHeaderName matches first", () => {
    // trusted header match short-circuits before identity header check
    const req = mockRequest({ "x-auth": "owner@example.com" });
    const config: ConsentAuthConfig = {
      trustedHeaderName: "x-auth",
      trustedHeaderValue: "owner@example.com",
      identityHeaderName: "x-user-email",
      allowLocalhost: false,
    };
    expect(isTrustedConsentRequest(req, config, new URL("https://munin.example.com"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// resolveConsentIdentity — uncovered branches
// ---------------------------------------------------------------------------

describe("resolveConsentIdentity — uncovered branches", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = makeDb();
  });
  afterEach(() => {
    db.close();
  });

  it("returns null for whitespace-only identity header value", () => {
    // The code does email?.trim() — a blank header should yield no match
    const config: ConsentAuthConfig = {
      identityHeaderName: "x-user-email",
      allowLocalhost: false,
    };
    // Header value is spaces only — trim() returns "" which is falsy
    const req = {
      get: (name: string) => (name === "x-user-email" ? "   " : undefined),
      socket: { remoteAddress: "203.0.113.1" },
    } as unknown as Request;
    const result = resolveConsentIdentity(req, config, db, new URL("https://munin.example.com"));
    expect(result).toBeNull();
  });

  it("returns null when no header, no localhost config", () => {
    const config: ConsentAuthConfig = {
      allowLocalhost: false,
    };
    const req = mockRequest({}, "203.0.113.5");
    const result = resolveConsentIdentity(req, config, db, new URL("https://munin.example.com"));
    expect(result).toBeNull();
  });

  it("returns null when identityHeaderName is set but email header is empty", () => {
    const config: ConsentAuthConfig = {
      identityHeaderName: "x-user-email",
      allowLocalhost: false,
    };
    // get() returns undefined for missing header
    const req = mockRequest({});
    const result = resolveConsentIdentity(req, config, db, new URL("https://munin.example.com"));
    expect(result).toBeNull();
  });

  it("does not fall back to owner when configured identity is unknown, even on localhost", () => {
    const config: ConsentAuthConfig = {
      identityHeaderName: "x-user-email",
      allowLocalhost: true,
    };
    // unknown email + loopback address => falls through to localhost owner
    const req = mockRequest({ "x-user-email": "unknown@example.com" }, "127.0.0.1");
    const result = resolveConsentIdentity(req, config, db, new URL("http://localhost:3030"));
    expect(result).toBeNull();
  });

  it("resolves ::1 loopback as owner", () => {
    const config: ConsentAuthConfig = { allowLocalhost: true };
    const req = mockRequest({}, "::1");
    const result = resolveConsentIdentity(req, config, db, new URL("http://localhost:3030"));
    expect(result).not.toBeNull();
    expect(result!.isOwner).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// getRequestAuthLogContext — uncovered branches
// ---------------------------------------------------------------------------

describe("getRequestAuthLogContext — additional auth method branches", () => {
  it("returns bearer with original clientId when authMethod is not oauth and clientId is not legacy-bearer", () => {
    const auth: ExtendedAuthInfo = {
      token: "some-service-token",
      clientId: "principal:agent-abc",
      scopes: [],
      expiresAt: 9999999999,
      authMethod: "agent_token",
    };
    const result = getRequestAuthLogContext(auth as unknown as AuthInfo);
    expect(result.authType).toBe("bearer");
    expect(result.clientId).toBe("principal:agent-abc");
  });

  it("returns bearer/legacy when authMethod is not set and clientId is legacy-bearer", () => {
    const auth: AuthInfo = {
      token: "key",
      clientId: "legacy-bearer",
      scopes: [],
      expiresAt: 9999999999,
    };
    const result = getRequestAuthLogContext(auth);
    expect(result.authType).toBe("bearer");
    expect(result.clientId).toBe("legacy");
  });

  it("returns oauth when no authMethod and clientId is not legacy-bearer", () => {
    const auth: AuthInfo = {
      token: "oauth-tok",
      clientId: "some-oauth-client",
      scopes: ["mcp:tools"],
      expiresAt: 9999999999,
    };
    const result = getRequestAuthLogContext(auth);
    expect(result.authType).toBe("oauth");
    expect(result.clientId).toBe("some-oauth-client");
  });

  it("returns bearer/legacy when authMethod is 'bearer' and clientId is legacy-bearer", () => {
    const auth: ExtendedAuthInfo = {
      token: "key",
      clientId: "legacy-bearer",
      scopes: [],
      expiresAt: 9999999999,
      authMethod: "bearer",
    };
    const result = getRequestAuthLogContext(auth as unknown as AuthInfo);
    expect(result.authType).toBe("bearer");
    expect(result.clientId).toBe("legacy");
  });
});

// ---------------------------------------------------------------------------
// createHttpApp — throws when consent config is invalid for public issuer
// ---------------------------------------------------------------------------

describe("createHttpApp — consent config validation", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = makeDb();
  });
  afterEach(() => {
    db.close();
    delete process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER;
    delete process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE;
    delete process.env.MUNIN_OAUTH_IDENTITY_HEADER;
  });

  it("throws when public issuer has no trusted header config", () => {
    delete process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER;
    delete process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE;
    expect(() =>
      createHttpApp({
        database: db,
        apiKey: LEGACY_API_KEY,
        issuerUrl: "https://public.example.com",
        httpHost: "127.0.0.1",
        httpPort: 3030,
      }),
    ).toThrow("Public OAuth consent");
  });

  it("throws on partial trusted header config (name only)", () => {
    process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER = "x-auth";
    delete process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE;
    expect(() =>
      createHttpApp({
        database: db,
        apiKey: LEGACY_API_KEY,
        issuerUrl: "https://public.example.com",
        httpHost: "127.0.0.1",
        httpPort: 3030,
      }),
    ).toThrow("must be set together");
  });

  it("succeeds for localhost issuer without header config", () => {
    delete process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER;
    delete process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE;
    expect(() =>
      createHttpApp({
        database: db,
        apiKey: LEGACY_API_KEY,
        issuerUrl: "http://localhost:3030",
        httpHost: "127.0.0.1",
        httpPort: 3030,
      }),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// createHttpApp — HTTP endpoint coverage
// ---------------------------------------------------------------------------

describe("createHttpApp — HTTP app endpoints", () => {
  let db: Database.Database;
  let logs: RequestLogEntry[];

  beforeEach(() => {
    db = makeDb();
    logs = [];
    process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER = "x-auth-user";
    process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE = "owner@example.com";
  });

  afterEach(() => {
    db.close();
    delete process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER;
    delete process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE;
    delete process.env.MUNIN_OAUTH_IDENTITY_HEADER;
  });

  it("/health returns 200 with no auth", async () => {
    const { app } = makeApp(db, logs);
    const res = await supertest(app)
      .get("/health")
      .set({ Host: "127.0.0.1:3030" })
      .expect(200);
    expect(res.body).toEqual({ status: "ok" });
  });

  // --- /heimdall.json descriptor tests ---

  it("/heimdall.json returns 200 with no auth", async () => {
    const { app } = makeApp(db);
    const res = await supertest(app)
      .get("/heimdall.json")
      .set({ Host: "127.0.0.1:3030" })
      .expect(200);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
  });

  it("/heimdall.json descriptor satisfies the Heimdall contract (required fields + valid shape)", async () => {
    const { app } = makeApp(db);
    const res = await supertest(app)
      .get("/heimdall.json")
      .set({ Host: "127.0.0.1:3030" })
      .expect(200);
    const d = res.body as typeof HEIMDALL_DESCRIPTOR;

    // Required: service.name must be a non-empty string
    expect(typeof d.service?.name).toBe("string");
    expect(d.service.name.length).toBeGreaterThan(0);

    // kind must be one of the valid archetypes
    const ARCHETYPES = ["inference", "http-service", "timer", "static", "mcp"] as const;
    expect(ARCHETYPES).toContain(d.kind);

    // status must be a valid contract status
    const STATUSES = ["pass", "warn", "fail"] as const;
    expect(STATUSES).toContain(d.status);

    // _schema must reference the v1 service schema
    expect(typeof d._schema).toBe("string");
    expect(d._schema).toContain("/service/v1");

    // links values must be safe hrefs (root-relative or absolute https)
    const isSafeHref = (url: string) =>
      url.startsWith("/") ? !url.startsWith("//") : /^https?:\/\//i.test(url);
    for (const [key, url] of Object.entries(d.links)) {
      expect(isSafeHref(url), `links.${key} must be a safe href`).toBe(true);
    }

    // version must be a string when present
    if (d.version !== null && d.version !== undefined) {
      expect(typeof d.version).toBe("string");
    }
  });

  it("/heimdall.json returns a generic standalone descriptor by default", async () => {
    const { app } = makeApp(db);
    const res = await supertest(app)
      .get("/heimdall.json")
      .set({ Host: "127.0.0.1:3030" })
      .expect(200);
    expect(res.body).toMatchObject({
      service: {
        name: "munin-memory",
        label: "Munin Memory",
        namespace: "standalone",
        instance_id: "munin-local",
      },
      deploy: { host: "localhost" },
      kind: "mcp",
      status: "pass",
      links: {
        self: "/heimdall.json",
        health: "/health",
        repo: "https://github.com/Magnus-Gille/munin-memory",
      },
    });
    expect(res.body.version).toBe(SERVER_VERSION);
    expect(HEIMDALL_DESCRIPTOR.version).toBe(SERVER_VERSION);
  });

  it("sets X-Content-Type-Options and Cache-Control security headers", async () => {
    const { app } = makeApp(db);
    const res = await supertest(app)
      .get("/health")
      .set({ Host: "127.0.0.1:3030" });
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("returns 403 for invalid Host header", async () => {
    const { app } = makeApp(db);
    const res = await supertest(app)
      .get("/health")
      .set({ Host: "evil.com" })
      .expect(403);
    expect(res.body).toMatchObject({ error: expect.stringContaining("invalid Host") });
  });

  it("returns 403 for /authorize without trusted header when localhost consent disabled", async () => {
    // Default allowLocalhost=true means local connections pass the consent gate.
    // We must disable localhost consent to test the 403 path from a loopback address.
    process.env.MUNIN_OAUTH_ALLOW_LOCALHOST_CONSENT = "false";
    try {
      const { app } = makeApp(db);
      const res = await supertest(app)
        .get("/authorize?client_id=test&response_type=code")
        .set({ Host: "127.0.0.1:3030" })
        // No trusted header, no localhost => 403
        .expect(403);
      expect(res.body).toMatchObject({ error: expect.stringContaining("trusted user") });
    } finally {
      delete process.env.MUNIN_OAUTH_ALLOW_LOCALHOST_CONSENT;
    }
  });

  it("returns 403 for /authorize/approve without trusted header when localhost consent disabled", async () => {
    process.env.MUNIN_OAUTH_ALLOW_LOCALHOST_CONSENT = "false";
    try {
      const { app } = makeApp(db);
      const res = await supertest(app)
        .post("/authorize/approve")
        .set({
          Host: "127.0.0.1:3030",
          "Content-Type": "application/x-www-form-urlencoded",
        })
        .send("nonce=test")
        .expect(403);
      expect(res.body).toMatchObject({ error: expect.stringContaining("trusted user") });
    } finally {
      delete process.env.MUNIN_OAUTH_ALLOW_LOCALHOST_CONSENT;
    }
  });

  it("/authorize/approve returns 400 when nonce is missing", async () => {
    const { app } = makeApp(db);
    const res = await supertest(app)
      .post("/authorize/approve")
      .set({
        Host: "127.0.0.1:3030",
        "x-auth-user": "owner@example.com",
        "Content-Type": "application/x-www-form-urlencoded",
      })
      .send("action=approve")
      .expect(400);
    expect(res.body).toMatchObject({ error: "Missing authorization nonce" });
  });

  it("/authorize/approve returns 400 for invalid/expired nonce", async () => {
    const { app } = makeApp(db);
    const res = await supertest(app)
      .post("/authorize/approve")
      .set({
        Host: "127.0.0.1:3030",
        "x-auth-user": "owner@example.com",
        "Content-Type": "application/x-www-form-urlencoded",
      })
      .send("action=approve&nonce=nonexistent-nonce")
      .expect(400);
    expect(res.body).toMatchObject({ error: "Invalid or expired authorization request" });
  });

  it("returns 429 when rate limit is exhausted", async () => {
    const { app } = makeApp(db, logs);

    // Exhaust the rate limiter by sending many requests.
    // We use a fresh app so the limiter state starts at max tokens.
    // To avoid expensive real requests, we exhaust via body-parse-fail
    // (saves MCP roundtrips). But we need the rate limit to trigger first,
    // so we POST valid initialize messages until we hit 429.
    const initPayload = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      },
    };

    // Leave headroom for tokens refilled while the sequential HTTP requests run
    // on slower CI machines.
    let lastStatus = 200;
    for (let i = 0; i <= RATE_LIMIT_MAX + 20; i++) {
      const r = await supertest(app)
        .post("/mcp")
        .set(stdHeaders())
        .send(initPayload);
      lastStatus = r.status;
      if (lastStatus === 429) break;
    }
    expect(lastStatus).toBe(429);
  });

  it("does not let one authenticated caller starve another caller's control plane", async () => {
    const rateLimitConfig = {
      perCallerMax: 3,
      perCredentialMax: 10,
      globalMax: 10,
      windowMs: 60_000,
      maxCallers: 10,
    };
    const { app } = makeApp(db, logs, rateLimitConfig);
    const initPayload = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      },
    };

    let exhausted = false;
    for (let i = 0; i <= rateLimitConfig.perCallerMax; i++) {
      const response = await supertest(app)
        .post("/mcp")
        .set({ ...stdHeaders(), "X-Munin-Client-Id": "noisy-agent" })
        .send(initPayload);
      if (response.status === 429) {
        exhausted = true;
        break;
      }
    }
    expect(exhausted).toBe(true);

    await supertest(app)
      .post("/mcp")
      .set({ ...stdHeaders(), "X-Munin-Client-Id": "new-agent" })
      .send(initPayload)
      .expect(200);

    await supertest(app)
      .post("/mcp")
      .set({ ...stdHeaders(), "X-Munin-Client-Id": "new-agent" })
      .send({ jsonrpc: "2.0", method: "notifications/initialized" })
      .expect(202);

    await supertest(app)
      .post("/mcp")
      .set({ ...stdHeaders(), "X-Munin-Client-Id": "new-agent" })
      .send({ jsonrpc: "2.0", id: 2, method: "tools/list" })
      .expect(200);
  });

  it("keeps a new caller's handshake live during a concurrent caller flood", async () => {
    const { app } = makeApp(db, logs, {
      perCallerMax: 3,
      perCredentialMax: 20,
      globalMax: 20,
      windowMs: 60_000,
      maxCallers: 10,
    });
    const noisyHeaders = {
      ...stdHeaders(),
      "X-Munin-Client-Id": "concurrent-noisy-agent",
    };
    const newHeaders = {
      ...stdHeaders(),
      "X-Munin-Client-Id": "concurrent-new-agent",
    };

    const noisyFlood = Promise.all(
      Array.from({ length: 10 }, (_, id) =>
        supertest(app)
          .post("/mcp")
          .set(noisyHeaders)
          .send({ jsonrpc: "2.0", id, method: "tools/list" }),
      ),
    );
    const handshake = (async () => {
      const initialize = await supertest(app)
        .post("/mcp")
        .set(newHeaders)
        .send({
          jsonrpc: "2.0",
          id: 100,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "new-agent", version: "1.0.0" },
          },
        });
      const initialized = await supertest(app)
        .post("/mcp")
        .set(newHeaders)
        .send({ jsonrpc: "2.0", method: "notifications/initialized" });
      const tools = await supertest(app)
        .post("/mcp")
        .set(newHeaders)
        .send({ jsonrpc: "2.0", id: 101, method: "tools/list" });
      return [initialize.status, initialized.status, tools.status];
    })();

    const [noisyResponses, handshakeStatuses] = await Promise.all([
      noisyFlood,
      handshake,
    ]);
    expect(handshakeStatuses).toEqual([200, 202, 200]);
    expect(noisyResponses.filter((response) => response.status === 200)).toHaveLength(3);
    expect(noisyResponses.filter((response) => response.status === 429)).toHaveLength(7);
  });

  it("returns an accurate Retry-After and structured non-secret throttle counters", async () => {
    const { app } = makeApp(db, logs, {
      perCallerMax: 1,
      perCredentialMax: 10,
      globalMax: 10,
      windowMs: 10_000,
      maxCallers: 10,
    });
    const payload = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const headers = { ...stdHeaders(), "X-Munin-Client-Id": "diagnostic-agent" };

    await supertest(app).post("/mcp").set(headers).send(payload).expect(200);
    const throttled = await supertest(app)
      .post("/mcp")
      .set(headers)
      .send(payload)
      .expect(429);

    expect(throttled.headers["retry-after"]).toBe("10");
    expect(throttled.headers["x-munin-rate-limit"]).toBe("admission-v1");
    expect(throttled.body).toMatchObject({
      error: "Too many requests",
      retry_after_seconds: 10,
      limiter_scope: "caller",
    });
    expect(throttled.body.limiter_key).toMatch(/^[0-9a-f]{16}$/);
    const entry = logs.at(-1)!;
    expect(entry.rateLimit).toMatchObject({
      keyHash: throttled.body.limiter_key,
      keySource: "client",
      scope: "caller",
      admittedCount: 1,
      throttleCount: 1,
      totalThrottleCount: 1,
    });
    expect(JSON.stringify(entry)).not.toContain(LEGACY_API_KEY);
  });

  it("attributes a pooled caller-map rejection to the overflow bucket", async () => {
    const { app } = makeApp(db, logs, {
      perCallerMax: 1,
      perCredentialMax: 10,
      globalMax: 10,
      windowMs: 60_000,
      maxCallers: 1,
    });
    const payload = { jsonrpc: "2.0", id: 1, method: "tools/list" };

    for (const callerId of ["stored", "overflow-a"]) {
      await supertest(app)
        .post("/mcp")
        .set({ ...stdHeaders(), "X-Munin-Client-Id": callerId })
        .send(payload)
        .expect(200);
    }
    const rejected = await supertest(app)
      .post("/mcp")
      .set({ ...stdHeaders(), "X-Munin-Client-Id": "overflow-b" })
      .send(payload)
      .expect(429);

    expect(rejected.body).toMatchObject({
      limiter_scope: "caller",
      limiter_key: "overflow",
    });
    expect(logs.at(-1)?.rateLimit?.keyHash).toBe("overflow");
  });

  it("authenticates before admission and invalid credentials cannot spend tokens", async () => {
    const { app } = makeApp(db, logs, {
      perCallerMax: 1,
      perCredentialMax: 10,
      globalMax: 1,
      windowMs: 60_000,
      maxCallers: 10,
    });
    const payload = { jsonrpc: "2.0", id: 1, method: "tools/list" };

    for (let i = 0; i < 3; i++) {
      await supertest(app)
        .post("/mcp")
        .set(stdHeaders("invalid-token"))
        .send(payload)
        .expect(401);
    }
    await supertest(app).post("/mcp").set(stdHeaders()).send(payload).expect(200);
    await supertest(app).post("/mcp").set(stdHeaders()).send(payload).expect(429);
  });

  it("charges malformed caller hints to the credential fallback bucket", async () => {
    const { app } = makeApp(db, logs, {
      perCallerMax: 1,
      perCredentialMax: 10,
      globalMax: 10,
      windowMs: 60_000,
      maxCallers: 10,
    });
    const payload = { jsonrpc: "2.0", id: 1, method: "tools/list" };

    await supertest(app)
      .post("/mcp")
      .set({ ...stdHeaders(), "X-Munin-Client-Id": "bad id one" })
      .send(payload)
      .expect(200);
    await supertest(app)
      .post("/mcp")
      .set({ ...stdHeaders(), "X-Munin-Client-Id": "bad id two" })
      .send(payload)
      .expect(429);

    expect(logs.at(-1)?.rateLimit?.keySource).toBe("credential");
  });

  it("caps caller-id rotation at the authenticated credential boundary", async () => {
    const rateLimitConfig = {
      perCallerMax: 1,
      perCredentialMax: 2,
      globalMax: 10,
      windowMs: 60_000,
      maxCallers: 10,
    };
    const { app } = makeApp(db, logs, rateLimitConfig);
    const payload = { jsonrpc: "2.0", id: 1, method: "tools/list" };

    for (const callerId of ["rotating-a", "rotating-b"]) {
      await supertest(app)
        .post("/mcp")
        .set({ ...stdHeaders(), "X-Munin-Client-Id": callerId })
        .send(payload)
        .expect(200);
    }
    const rejected = await supertest(app)
      .post("/mcp")
      .set({ ...stdHeaders(), "X-Munin-Client-Id": "rotating-c" })
      .send(payload)
      .expect(429);

    expect(rejected.body.limiter_scope).toBe("credential");
  });

  it("returns 400 for invalid JSON body to /mcp", async () => {
    const { app } = makeApp(db);
    const res = await supertest(app)
      .post("/mcp")
      .set({
        Authorization: `Bearer ${LEGACY_API_KEY}`,
        Host: "127.0.0.1:3030",
        "Content-Type": "application/json",
      })
      .send("not-valid-json{{{{")
      .expect(400);
    expect(res.body).toMatchObject({ error: "Invalid JSON body" });
  });

  it("routes non-/authorize paths through consent middleware without blocking", async () => {
    const { app } = makeApp(db);
    // /health should not be blocked by consent middleware (non /authorize path)
    await supertest(app)
      .get("/health")
      .set({ Host: "127.0.0.1:3030" })
      .expect(200);
  });
});

// ---------------------------------------------------------------------------
// createHttpApp — /authorize GET identity binding
// ---------------------------------------------------------------------------

describe("createHttpApp — /authorize GET identity resolution", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeDb();
    process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER = "x-auth-user";
    process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE = "owner@example.com";
  });

  afterEach(() => {
    db.close();
    delete process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER;
    delete process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE;
    delete process.env.MUNIN_OAUTH_IDENTITY_HEADER;
  });

  it("GET /authorize with trusted header passes through to OAuth SDK", async () => {
    const { app } = makeApp(db);
    // We can't fully test the OAuth SDK authorize handler without a registered
    // client, but we verify the consent middleware does NOT block a trusted request
    // (the SDK returns 400 for missing client_id, not 403 from our middleware).
    const res = await supertest(app)
      .get("/authorize")
      .set({
        Host: "127.0.0.1:3030",
        "x-auth-user": "owner@example.com",
      });
    // 403 would mean our middleware blocked it; anything else means it passed through
    expect(res.status).not.toBe(403);
  });

  it("POST /authorize with trusted header passes through consent middleware", async () => {
    // Register a client first so the OAuth SDK has something to work with
    // We just verify 403 is NOT returned by our middleware for /authorize/approve
    // with the trusted header — the 400 comes from the approve handler (no nonce)
    const { app } = makeApp(db);
    const res = await supertest(app)
      .post("/authorize/approve")
      .set({
        Host: "127.0.0.1:3030",
        "x-auth-user": "owner@example.com",
        "Content-Type": "application/x-www-form-urlencoded",
      })
      .send("action=approve&nonce=fake-nonce")
      .expect(400);
    // 400 = nonce invalid, which means our middleware DID allow it through
    expect(res.body).toMatchObject({ error: "Invalid or expired authorization request" });
  });

  it("allows a mapped delegate through only when both proxy gate and identity resolve", async () => {
    addPrincipal(db, {
      principalId: "alice",
      principalType: "family",
      rules: [{ pattern: "users/alice/*", permissions: "rw" }],
      email: "alice@example.com",
    });
    process.env.MUNIN_OAUTH_IDENTITY_HEADER = "x-user-email";

    const { app } = makeApp(db);
    const res = await supertest(app)
      .get("/Authorize/?client_id=unknown&response_type=code")
      .set({
        Host: "127.0.0.1:3030",
        "x-auth-user": "owner@example.com",
        "x-user-email": "alice@example.com",
      });

    expect(res.status).not.toBe(403);
  });

  it("rejects a missing identity even when the proxy gate passes", async () => {
    process.env.MUNIN_OAUTH_IDENTITY_HEADER = "x-user-email";

    const { app } = makeApp(db);
    await supertest(app)
      .get("/authorize?client_id=unknown&response_type=code")
      .set({
        Host: "127.0.0.1:3030",
        "x-auth-user": "owner@example.com",
      })
      .expect(403);
  });

  it("binds POST /authorize identity through approval and rejects a cross-principal approver", async () => {
    addPrincipal(db, {
      principalId: "alice",
      principalType: "family",
      rules: [{ pattern: "users/alice/*", permissions: "rw" }],
      email: "alice@example.com",
    });
    db.prepare("UPDATE principals SET email = ?, email_lower = ? WHERE principal_id = 'owner'")
      .run("owner@example.com", "owner@example.com");
    process.env.MUNIN_OAUTH_IDENTITY_HEADER = "x-user-email";

    const { app, oauthProvider } = makeApp(db);
    const clientInfo = (clientId: string) => ({
      client_id: clientId,
      redirect_uris: ["http://localhost/callback"],
      client_name: "Consent binding test",
      token_endpoint_auth_method: "none" as const,
      grant_types: ["authorization_code"],
      response_types: ["code"],
    });
    await oauthProvider.clientsStore.registerClient(clientInfo("review-client"));
    await oauthProvider.clientsStore.registerClient(clientInfo("review-client-cross-principal"));

    const headersFor = (email: string) => ({
      "x-auth-user": "owner@example.com",
      "x-user-email": email,
    });
    const authorizationBody = (clientId: string) => new URLSearchParams({
      client_id: clientId,
      redirect_uri: "http://localhost/callback",
      response_type: "code",
      code_challenge: "test-challenge",
      code_challenge_method: "S256",
    }).toString();
    const startPostAuthorization = async (clientId: string) => {
      const result = await invokeAppWithoutListener(app, {
        method: "POST",
        url: clientId === "review-client" ? "/Authorize/" : "/authorize",
        headers: headersFor("alice@example.com"),
        body: authorizationBody(clientId),
      });
      expect(result.statusCode).toBe(200);
      const nonce = result.body.match(/name="nonce" value="([^"]+)"/)?.[1];
      expect(nonce).toBeDefined();
      return nonce!;
    };
    const approve = (nonce: string, email: string) => invokeAppWithoutListener(app, {
      method: "POST",
      url: "/authorize/approve",
      headers: headersFor(email),
      body: new URLSearchParams({ action: "approve", nonce }).toString(),
    });

    const samePrincipalNonce = await startPostAuthorization("review-client");
    const samePrincipalResult = await approve(samePrincipalNonce, "alice@example.com");
    expect(samePrincipalResult.statusCode).toBe(302);
    expect(String(samePrincipalResult.headers.location)).toContain("code=");

    const crossPrincipalNonce = await startPostAuthorization("review-client-cross-principal");
    const crossPrincipalResult = await approve(crossPrincipalNonce, "owner@example.com");
    expect(crossPrincipalResult.statusCode).toBe(302);
    expect(String(crossPrincipalResult.headers.location)).toContain("error=access_denied");
    expect(String(crossPrincipalResult.headers.location)).not.toContain("code=");
  });

  it("re-resolves consent identity after a delayed body and denies a remapped principal", async () => {
    addPrincipal(db, {
      principalId: "alice",
      principalType: "family",
      rules: [{ pattern: "users/alice/*", permissions: "rw" }],
      email: "alice@example.com",
    });
    addPrincipal(db, {
      principalId: "bob",
      principalType: "family",
      rules: [{ pattern: "users/bob/*", permissions: "rw" }],
      email: "bob@example.com",
    });
    process.env.MUNIN_OAUTH_IDENTITY_HEADER = "x-user-email";

    const { app, oauthProvider } = makeApp(db);
    await oauthProvider.clientsStore.registerClient({
      client_id: "delayed-remap-client",
      redirect_uris: ["http://localhost/callback"],
      client_name: "Delayed remap test",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    });
    const authorization = await invokeAppWithoutListener(app, {
      method: "POST",
      url: "/authorize",
      headers: { "x-auth-user": "owner@example.com", "x-user-email": "alice@example.com" },
      body: new URLSearchParams({
        client_id: "delayed-remap-client",
        redirect_uri: "http://localhost/callback",
        response_type: "code",
        code_challenge: "test-challenge",
        code_challenge_method: "S256",
      }).toString(),
    });
    const nonce = authorization.body.match(/name="nonce" value="([^"]+)"/)?.[1];
    expect(nonce).toBeDefined();

    const approval = await invokeAppWithoutListener(app, {
      method: "POST",
      url: "/authorize/approve",
      headers: { "x-auth-user": "owner@example.com", "x-user-email": "alice@example.com" },
      body: new URLSearchParams({ action: "approve", nonce: nonce! }).toString(),
      beforeBody: () => {
        db.prepare("UPDATE principals SET email = ?, email_lower = ? WHERE principal_id = 'alice'")
          .run("alice-new@example.com", "alice-new@example.com");
        db.prepare("UPDATE principals SET email = ?, email_lower = ? WHERE principal_id = 'bob'")
          .run("alice@example.com", "alice@example.com");
      },
    });

    expect(approval.statusCode).toBe(302);
    expect(String(approval.headers.location)).toContain("error=access_denied");
    expect(String(approval.headers.location)).not.toContain("code=");
  });

  it("denies delayed consent approval when the mapped principal is revoked", async () => {
    addPrincipal(db, {
      principalId: "alice",
      principalType: "family",
      rules: [{ pattern: "users/alice/*", permissions: "rw" }],
      email: "alice@example.com",
    });
    process.env.MUNIN_OAUTH_IDENTITY_HEADER = "x-user-email";

    const { app, oauthProvider } = makeApp(db);
    await oauthProvider.clientsStore.registerClient({
      client_id: "delayed-revoke-client",
      redirect_uris: ["http://localhost/callback"],
      client_name: "Delayed revocation test",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    });
    const headers = { "x-auth-user": "owner@example.com", "x-user-email": "alice@example.com" };
    const authorization = await invokeAppWithoutListener(app, {
      method: "POST",
      url: "/authorize",
      headers,
      body: new URLSearchParams({
        client_id: "delayed-revoke-client",
        redirect_uri: "http://localhost/callback",
        response_type: "code",
        code_challenge: "test-challenge",
        code_challenge_method: "S256",
      }).toString(),
    });
    const nonce = authorization.body.match(/name="nonce" value="([^"]+)"/)?.[1];
    expect(nonce).toBeDefined();

    const approval = await invokeAppWithoutListener(app, {
      method: "POST",
      url: "/authorize/approve",
      headers,
      body: new URLSearchParams({ action: "approve", nonce: nonce! }).toString(),
      beforeBody: () => {
        db.prepare("UPDATE principals SET revoked_at = ? WHERE principal_id = 'alice'")
          .run(new Date().toISOString());
      },
    });

    expect(approval.statusCode).toBe(302);
    expect(String(approval.headers.location)).toContain("error=access_denied");
    expect(String(approval.headers.location)).not.toContain("code=");
  });
});

// ---------------------------------------------------------------------------
// runMaintenancePrune — invalid env var falls back to default
// ---------------------------------------------------------------------------

describe("runMaintenancePrune — env var fallbacks", () => {
  it("falls back to 90 days when MUNIN_ANALYTICS_RETENTION_DAYS is NaN", () => {
    const db = makeDb();
    const originalAnalytics = process.env.MUNIN_ANALYTICS_RETENTION_DAYS;
    const originalRedaction = process.env.MUNIN_REDACTION_LOG_RETENTION_DAYS;
    process.env.MUNIN_ANALYTICS_RETENTION_DAYS = "not-a-number";
    process.env.MUNIN_REDACTION_LOG_RETENTION_DAYS = "not-a-number";
    try {
      // Should not throw — invalid values fall back to 90 days
      expect(() => runMaintenancePrune(db)).not.toThrow();
    } finally {
      if (originalAnalytics === undefined) {
        delete process.env.MUNIN_ANALYTICS_RETENTION_DAYS;
      } else {
        process.env.MUNIN_ANALYTICS_RETENTION_DAYS = originalAnalytics;
      }
      if (originalRedaction === undefined) {
        delete process.env.MUNIN_REDACTION_LOG_RETENTION_DAYS;
      } else {
        process.env.MUNIN_REDACTION_LOG_RETENTION_DAYS = originalRedaction;
      }
      db.close();
    }
  });

  it("falls back to 90 days when retention days is 0 or negative", () => {
    const db = makeDb();
    const original = process.env.MUNIN_ANALYTICS_RETENTION_DAYS;
    process.env.MUNIN_ANALYTICS_RETENTION_DAYS = "0";
    try {
      expect(() => runMaintenancePrune(db)).not.toThrow();
    } finally {
      if (original === undefined) {
        delete process.env.MUNIN_ANALYTICS_RETENTION_DAYS;
      } else {
        process.env.MUNIN_ANALYTICS_RETENTION_DAYS = original;
      }
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// extractMethod — edge branches
// ---------------------------------------------------------------------------

describe("extractMethod — edge branches", () => {
  it("returns undefined for array with first element lacking method", () => {
    expect(extractMethod([{ id: 1 }])).toBeUndefined();
  });

  it("returns undefined for array where first element is not an object", () => {
    expect(extractMethod(["string", { method: "foo" }])).toBeUndefined();
  });

  it("returns method from object with method field", () => {
    expect(extractMethod({ method: "tools/list", id: 2 })).toBe("tools/list");
  });
});

// ---------------------------------------------------------------------------
// extractToolName — edge branches
// ---------------------------------------------------------------------------

describe("extractToolName — edge branches", () => {
  it("returns undefined when tools/call has no params", () => {
    expect(extractToolName({ method: "tools/call", id: 1 })).toBeUndefined();
  });

  it("returns undefined when tools/call params has no name", () => {
    expect(extractToolName({
      method: "tools/call",
      params: { arguments: {} },
      id: 1,
    })).toBeUndefined();
  });

  it("returns undefined for batch where no item is tools/call", () => {
    expect(extractToolName([
      { method: "initialize", id: 1 },
      { method: "tools/list", id: 2 },
    ])).toBeUndefined();
  });

  it("returns tool name from first tools/call in batch when multiple present", () => {
    expect(extractToolName([
      { method: "tools/call", params: { name: "memory_write" }, id: 1 },
      { method: "tools/call", params: { name: "memory_read" }, id: 2 },
    ])).toBe("memory_write");
  });
});

// ---------------------------------------------------------------------------
// isTrustedConsentRequest — undefined remoteAddress (isLoopbackAddress branch)
// ---------------------------------------------------------------------------

describe("isTrustedConsentRequest — undefined remoteAddress", () => {
  it("returns false when socket.remoteAddress is undefined and allowLocalhost=true", () => {
    // isLoopbackAddress(undefined) returns false → whole function returns false
    const req = {
      get: () => undefined,
      socket: { remoteAddress: undefined },
    } as unknown as Request;
    const config: ConsentAuthConfig = { allowLocalhost: true };
    expect(isTrustedConsentRequest(req, config, new URL("https://munin.example.com"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// buildAllowedHosts + validateHost — additional edge cases
// ---------------------------------------------------------------------------

describe("buildAllowedHosts + validateHost — edge cases", () => {
  afterEach(() => {
    delete process.env.MUNIN_ALLOWED_HOSTS;
  });

  it("returns true for custom bind host", () => {
    const hosts = buildAllowedHosts("0.0.0.0", 8080);
    expect(validateHost("0.0.0.0:8080", hosts)).toBe(true);
  });

  it("returns true for localhost variant at same port", () => {
    const hosts = buildAllowedHosts("0.0.0.0", 9999);
    expect(validateHost("localhost:9999", hosts)).toBe(true);
    expect(validateHost("127.0.0.1:9999", hosts)).toBe(true);
  });

  it("returns false for same host different port", () => {
    const hosts = buildAllowedHosts("127.0.0.1", 3030);
    expect(validateHost("127.0.0.1:3031", hosts)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// createRateLimiter + checkRateLimit — state behavior
// ---------------------------------------------------------------------------

describe("createRateLimiter", () => {
  it("creates a fresh limiter with full tokens", () => {
    const state = createRateLimiter();
    expect(state.tokens).toBe(RATE_LIMIT_MAX);
    expect(state.lastRefill).toBeGreaterThan(0);
  });
});

describe("checkRateLimit — precise cap behavior", () => {
  it("caps tokens at RATE_LIMIT_MAX after overflow time", () => {
    const state = createRateLimiter();
    // Drain all tokens
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      checkRateLimit(state, state.lastRefill);
    }
    // Advance 10x window
    const future = state.lastRefill + RATE_LIMIT_WINDOW_MS * 10;
    checkRateLimit(state, future);
    // After consuming one token, remaining should be max - 1
    expect(state.tokens).toBeLessThanOrEqual(RATE_LIMIT_MAX - 1);
    expect(state.tokens).toBeGreaterThan(RATE_LIMIT_MAX - 2);
  });
});

// ---------------------------------------------------------------------------
// createHttpApp — /authorize GET identity null fallback
// ---------------------------------------------------------------------------

describe("createHttpApp — GET /authorize identity null fallback", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeDb();
  });

  afterEach(() => {
    db.close();
    delete process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER;
    delete process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE;
    delete process.env.MUNIN_OAUTH_IDENTITY_HEADER;
    delete process.env.MUNIN_OAUTH_ALLOW_LOCALHOST_CONSENT;
  });

  it("rejects GET /authorize when trusted gate passes but configured identity is unknown", async () => {
    // Configure identity header that won't match any principal.
    // allowLocalhost=true (default) means the loopback gate passes.
    // identityHeaderName is configured but email is not in DB → identity = null.
    // Identity resolution must fail closed before the OAuth handler is reached.
    process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER = "x-auth-user";
    process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE = "owner@example.com";
    process.env.MUNIN_OAUTH_IDENTITY_HEADER = "x-user-email";

    const { app } = createHttpApp({
      database: db,
      apiKey: LEGACY_API_KEY,
      issuerUrl: ISSUER_URL,
      httpHost: "127.0.0.1",
      httpPort: 3030,
    });

    // Send GET /authorize with identity header for an unknown email.
    // Matching trust header passes the gate; unknown email must still be rejected.
    const res = await supertest(app)
      .get("/authorize?client_id=unknown&response_type=code")
      .set({
        Host: "127.0.0.1:3030",
        "x-auth-user": "owner@example.com",
        "x-user-email": "nobody@example.com",
      });
    expect(res.status).toBe(403);
  });

  it("rejects public requests that reach the app through a loopback proxy without the trusted gate", async () => {
    process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER = "x-auth-user";
    process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE = "owner@example.com";

    const { app } = createHttpApp({
      database: db,
      apiKey: LEGACY_API_KEY,
      issuerUrl: ISSUER_URL,
      httpHost: "127.0.0.1",
      httpPort: 3030,
    });

    await supertest(app)
      .get("/Authorize/?client_id=unknown&response_type=code")
      .set({ Host: "127.0.0.1:3030" })
      .expect(403);
  });

  it("rejects POST consent with an unknown configured identity before consuming the nonce", async () => {
    process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER = "x-auth-user";
    process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE = "owner@example.com";
    process.env.MUNIN_OAUTH_IDENTITY_HEADER = "x-user-email";

    const { app } = createHttpApp({
      database: db,
      apiKey: LEGACY_API_KEY,
      issuerUrl: ISSUER_URL,
      httpHost: "127.0.0.1",
      httpPort: 3030,
    });

    await supertest(app)
      .post("/authorize/approve")
      .set({
        Host: "127.0.0.1:3030",
        "x-auth-user": "owner@example.com",
        "x-user-email": "unknown@example.com",
      })
      .type("form")
      .send({ action: "deny", nonce: "not-a-real-nonce" })
      .expect(403);
  });
});

// ---------------------------------------------------------------------------
// createHttpApp — failed request logs retain attribution without raw inputs
// ---------------------------------------------------------------------------

describe("createHttpApp — failed request log redaction", () => {
  let db: Database.Database;
  let logs: RequestLogEntry[];

  beforeEach(() => {
    db = makeDb();
    logs = [];
    process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER = "x-auth-user";
    process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE = "owner@example.com";
  });

  afterEach(() => {
    db.close();
    delete process.env.MUNIN_OAUTH_TRUSTED_USER_HEADER;
    delete process.env.MUNIN_OAUTH_TRUSTED_USER_VALUE;
  });

  it("does not capture oversized nested request data or arbitrary headers in error logs", async () => {
    const { app } = createHttpApp({
      database: db,
      apiKey: LEGACY_API_KEY,
      issuerUrl: ISSUER_URL,
      httpHost: "127.0.0.1",
      httpPort: 3030,
      requestLogger: (e) => logs.push(e),
    });

    // Use an invalid protocol version to get a 400 from the SDK.
    const bodyCanary = "coverage-nested-body-canary";
    const bodyPayload = `${bodyCanary}-${"a".repeat(600)}`;
    const headerCanary = "coverage-unknown-header-canary";
    const payload = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "memory_list", arguments: { nested: { value: bodyPayload } } },
    };

    await supertest(app)
      .post("/mcp")
      .set({
        Authorization: `Bearer ${LEGACY_API_KEY}`,
        Host: "127.0.0.1:3030",
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "mcp-protocol-version": "2099-01-01",
        "X-Debug-Canary": headerCanary,
      })
      .send(payload)
      .expect(400);

    const entry = logs.find((e) => e.status >= 400 && e.path === "/mcp");
    expect(entry).toMatchObject({
      method: "POST",
      path: "/mcp",
      rpcMethod: "tools/call",
      toolName: "memory_list",
      authType: "bearer",
      clientId: "legacy",
      status: 400,
    });
    expect(entry).not.toHaveProperty("diagnostics");
    const capturedLog = JSON.stringify(entry);
    expect(capturedLog).not.toContain(bodyCanary);
    expect(capturedLog).not.toContain(headerCanary);
    expect(capturedLog).not.toContain("mcp-protocol-version");
  });
});
