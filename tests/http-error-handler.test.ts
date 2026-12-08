/**
 * Express 5.3's default error handler logs the whole error object, and a
 * body-parser error carries the raw request body. On /token that body holds
 * client_secret and refresh_token. Munin installs its own terminal error
 * handler so such errors never reach stderr with their payload.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import request from "supertest";
import { runMigrations } from "../src/migrations.js";
import { createHttpApp } from "../src/index.js";

const SECRET = "s3cr3t-client-secret-value-should-never-be-logged";
const REFRESH = "refresh-token-value-should-never-be-logged";

describe("terminal HTTP error handler", () => {
  let db: Database.Database;
  let errors: string[];

  beforeEach(() => {
    db = new Database(":memory:");
    runMigrations(db);
    errors = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map((a) => (a instanceof Error ? `${a.stack} ${JSON.stringify(a)}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  it("answers a body-parser failure on /token without logging the form body", async () => {
    const { app } = createHttpApp({
      database: db,
      apiKey: "error-handler-test-api-key",
      issuerUrl: "http://localhost:3031",
      httpHost: "127.0.0.1",
      httpPort: 3031,
    });
    app.set("env", "production");
    const params = new URLSearchParams({ grant_type: "refresh_token", client_id: "c", client_secret: SECRET, refresh_token: REFRESH });
    for (let i = 0; i < 1100; i++) params.append(`p${i}`, "x");

    const res = await request(app)
      .post("/token")
      .set("Host", "127.0.0.1:3031")
      .type("form")
      .send(params.toString());

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(res.text).not.toContain(SECRET);
    expect(res.text).not.toContain(REFRESH);
    const logged = errors.join("\n");
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain(REFRESH);
    expect(logged).toMatch(/\[http\] request error status=4\d\d .*path=\/token/);
  });
});
