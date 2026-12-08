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
import { createHttpApp, describeErrorForLog, terminalErrorHandler } from "../src/index.js";
import type { NextFunction, Request, Response } from "express";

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

  function makeApp() {
    const { app } = createHttpApp({
      database: db,
      apiKey: "error-handler-test-api-key",
      issuerUrl: "http://localhost:3031",
      httpHost: "127.0.0.1",
      httpPort: 3031,
    });
    app.set("env", "production");
    return app;
  }

  it("answers a body-parser failure on /token without logging the form body", async () => {
    const app = makeApp();
    const params = new URLSearchParams({ grant_type: "refresh_token", client_id: "c", client_secret: SECRET, refresh_token: REFRESH });
    for (let i = 0; i < 1100; i++) params.append(`p${i}`, "x");

    const res = await request(app)
      .post("/token")
      .set("Host", "127.0.0.1:3031")
      .type("form")
      .send(params.toString());

    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: "invalid_request" });
    expect(res.text).not.toContain(SECRET);
    expect(res.text).not.toContain(REFRESH);
    const logged = errors.join("\n");
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain(REFRESH);
    expect(logged).toMatch(/\[http\] request error status=4\d\d .*path=\/token/);
  });

  it("answers malformed JSON on /register with 400 invalid_request and logs no body snippet", async () => {
    const app = makeApp();
    const res = await request(app)
      .post("/register")
      .set("Host", "127.0.0.1:3031")
      .set("Content-Type", "application/json")
      .send(`{"client_secret":"${SECRET}"`);
    expect(res.status).toBe(400);
    expect(res.text).not.toContain(SECRET);
    expect(errors.join("\n")).not.toContain(SECRET);
  });

  it("never passes a late error (headers already sent) to Express's logger", () => {
    const err = Object.assign(new Error("late failure"), { body: `client_secret=${SECRET}` });
    const destroy = vi.fn();
    const next = vi.fn() as unknown as NextFunction;
    const res = { headersSent: true, destroy } as unknown as Response;
    terminalErrorHandler(err, { method: "POST", path: "/token" } as Request, res, next);
    expect(destroy).toHaveBeenCalledOnce();
    expect(next).not.toHaveBeenCalled();
    expect(errors.join("\n")).not.toContain(SECRET);
  });

  it("describes errors from allowlisted fields only", () => {
    const parser = Object.assign(new SyntaxError(`Unexpected token in JSON: "{"client_secret":"${SECRET}`), {
      status: 400, type: "entity.parse.failed", body: `{"client_secret":"${SECRET}"`,
    });
    const line = describeErrorForLog(parser);
    expect(line).toBe("status=400 name=SyntaxError type=entity.parse.failed");
    const mcp = Object.assign(new Error("transport closed\nforged line"), { cause: { token: SECRET } });
    expect(describeErrorForLog(mcp)).toBe('status=500 name=Error message="transport closed forged line"');
  });
});
