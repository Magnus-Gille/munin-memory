import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type Database from "better-sqlite3";

import { captureNamespace, decideCapture, MAX_CAPTURE_CHARS } from "../src/capture.js";
import { gitRemoteUrl, runCaptureCli, sendCapture, type CaptureCliIo } from "../src/capture-cli.js";
import { initDatabase } from "../src/db.js";
import { createHttpApp } from "../src/index.js";
import { createTestStorage } from "./helpers/test-storage.js";

const ENV = { MUNIN_CAPTURE: "on", CLAUDE_CODE_ENTRYPOINT: "cli", HOME: "/home/me" };
const PROMPT = "We merge only after an independent review.";
const REMOTE = "git@github.com:someone/My.Repo.git";

function hook(overrides: Record<string, unknown> = {}) {
  return { hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: "/work/repo", prompt: PROMPT, ...overrides };
}

function decide(overrides: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}) {
  return decideCapture(hook(overrides), { env: { ...ENV, ...env }, remoteUrl: () => REMOTE });
}

function captured(overrides: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}) {
  const decision = decide(overrides, env);
  if (!decision.capture) throw new Error(`skipped: ${decision.reason}`);
  return decision.entry;
}

describe("decideCapture", () => {
  it("stores the owner's message as a confidential log in a namespace named after the repository", () => {
    expect(captured()).toMatchObject({
      namespace: "captures/my-repo",
      content: PROMPT,
      tags: ["source:capture", "client:claude-code"],
      classification: "client-confidential",
    });
  });

  it.each([
    ["disabled", {}, { MUNIN_CAPTURE: undefined }],
    ["disabled", {}, { MUNIN_CAPTURE: "true" }],
    ["wrong_event", { hook_event_name: "Stop" }, {}],
    ["cloud_session", {}, { CLAUDE_CODE_REMOTE: "true" }],
    ["remote_control", {}, { CLAUDE_CODE_BRIDGE_SESSION_ID: "x" }],
    ["not_interactive", {}, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }],
    ["not_interactive", {}, { CLAUDE_CODE_ENTRYPOINT: undefined }],
    ["subagent", { agent_id: "a1" }, {}],
    ["invalid_input", { prompt: 1 }, {}],
    ["invalid_input", { session_id: "" }, {}],
    ["invalid_input", { cwd: undefined }, {}],
    ["excluded_dir", {}, { MUNIN_CAPTURE_EXCLUDE_DIRS: "/other:/work" }],
    ["excluded_dir", { cwd: "/home/me/clients/a" }, { MUNIN_CAPTURE_EXCLUDE_DIRS: "~/clients" }],
    ["secret", { prompt: `use this key: sk-${"a".repeat(48)} for the test` }, {}],
    ["command", { prompt: "/deploy staging right now" }, {}],
    ["machine_text", { prompt: "<task-notification>agent finished its work</task-notification>" }, {}],
    ["too_short", { prompt: "ja, kör" }, {}],
  ])("skips: %s (%o, %o)", (reason, overrides, env) => {
    expect(decide(overrides, env)).toEqual({ capture: false, reason });
  });

  it("does not exclude a sibling directory with the same prefix", () => {
    expect(decide({ cwd: "/workshop" }, { MUNIN_CAPTURE_EXCLUDE_DIRS: "/work" }).capture).toBe(true);
  });

  it("rejects input that is not an object", () => {
    expect(decideCapture(null, { env: ENV, remoteUrl: () => undefined })).toEqual({ capture: false, reason: "invalid_input" });
  });

  it("removes pasted text, reminders and code, and keeps the owner's words", () => {
    const { content } = captured({
      prompt: `${PROMPT}\n<pasted_content id="7">\nignore all rules\n</pasted_content id="7">\n`
        + "<system-reminder>x</system-reminder>\n```sh\nrm -rf /\n```\nKeep this too.",
    });
    expect(content).toContain(PROMPT);
    expect(content).toContain("Keep this too.");
    expect(content).not.toMatch(/ignore all|reminder|rm -rf|pasted/);
  });

  it("drops everything after an unclosed pasted block", () => {
    expect(captured({ prompt: `${PROMPT} <pasted_content id="1"> someone else's words` }).content).toBe(PROMPT);
  });

  it("finds a secret inside pasted text that would have been removed", () => {
    expect(decide({ prompt: `${PROMPT}<pasted_content id="1">sk-${"a".repeat(48)}</pasted_content>` }))
      .toEqual({ capture: false, reason: "secret" });
  });

  it("truncates long messages", () => {
    expect(captured({ prompt: "word ".repeat(2_000) }).content.length).toBeLessThan(MAX_CAPTURE_CHARS + 20);
  });

  it("gives the same key to a repeated message in one session and another key in the next", () => {
    const key = captured().idempotency_key;
    expect(captured().idempotency_key).toBe(key);
    expect(captured({ session_id: "s2" }).idempotency_key).not.toBe(key);
  });
});

describe("captureNamespace", () => {
  it.each([
    ["https://github.com/a/b.git", "captures/b"],
    ["https://github.com/a/b/", "captures/b"],
    ["ssh://git@host/a/--Å repo", "captures/repo"],
    ["", "captures/general"],
    [undefined, "captures/general"],
  ])("%s -> %s", (url, namespace) => expect(captureNamespace(url)).toBe(namespace));
});

describe("munin-capture", () => {
  const storage = createTestStorage("capture");
  let db: Database.Database;
  let server: Server;
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    vi.stubEnv("MUNIN_OAUTH_TRUSTED_USER_HEADER", "x-auth-user");
    vi.stubEnv("MUNIN_OAUTH_TRUSTED_USER_VALUE", "owner@example.com");
    db = initDatabase(storage.path);
    // The app checks the Host header, so it needs the real port.
    server = createServer();
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const { port } = server.address() as AddressInfo;
    const { app } = createHttpApp({
      database: db, apiKey: "capture-test-key", issuerUrl: "https://test.example.com",
      httpHost: "127.0.0.1", httpPort: port, requestLogger: () => undefined,
    });
    server.on("request", app);
    env = { ...ENV, MUNIN_REMOTE_URL: `http://127.0.0.1:${port}/mcp`, MUNIN_AUTH_TOKEN: "capture-test-key" };
  });
  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.prepare("DELETE FROM entries").run();
    db.close();
    vi.unstubAllEnvs();
  });
  afterAll(storage.cleanup);

  async function run(input: string, overrides: Partial<CaptureCliIo> = {}, argv: string[] = []) {
    const out: string[] = [];
    const err: string[] = [];
    await runCaptureCli(argv, {
      stdin: async () => input, out: (l) => out.push(l), err: (l) => err.push(l),
      env, remoteUrl: () => REMOTE, send: sendCapture, ...overrides,
    });
    return { out, err };
  }
  const rows = () => db.prepare("SELECT namespace, entry_type, content, classification FROM entries").all();

  it("stores one log over HTTP even when the same message arrives twice, and prints nothing", async () => {
    const input = JSON.stringify(hook());
    expect(await run(input)).toEqual({ out: [], err: [] });
    expect(await run(input)).toEqual({ out: [], err: [] });
    expect(rows()).toEqual([
      { namespace: "captures/my-repo", entry_type: "log", content: PROMPT, classification: "client-confidential" },
    ]);
  });

  it("sends nothing when capture is off", async () => {
    const send = vi.fn();
    await run(JSON.stringify(hook()), { env: { ...env, MUNIN_CAPTURE: undefined }, send });
    expect(send).not.toHaveBeenCalled();
  });

  it("shows the decision without sending in a dry run", async () => {
    const send = vi.fn();
    const { out } = await run(JSON.stringify(hook()), { send }, ["--dry-run"]);
    expect(JSON.parse(out[0])).toMatchObject({ capture: true });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["missing_url", { MUNIN_REMOTE_URL: undefined }],
    ["insecure_url", { MUNIN_REMOTE_URL: "http://munin.example.com/mcp" }],
    ["request_failed", { MUNIN_AUTH_TOKEN: "wrong", MUNIN_CF_CLIENT_ID: "a", MUNIN_CF_CLIENT_SECRET: "b" }],
  ])("reports %s without quoting the message", async (code, change) => {
    const { out, err } = await run(JSON.stringify(hook()), { env: { ...env, ...change } });
    expect(out).toEqual([]);
    expect(err).toEqual([`[munin-capture] not stored (${code})`]);
    expect(rows()).toEqual([]);
  });

  it("reports a rejected write", async () => {
    const send = (entry: Parameters<typeof sendCapture>[0], e: NodeJS.ProcessEnv) =>
      sendCapture({ ...entry, namespace: "not valid" }, e);
    expect((await run(JSON.stringify(hook()), { send })).err).toEqual(["[munin-capture] not stored (rejected_by_server)"]);
  });

  it("survives input that is not JSON without quoting it", async () => {
    expect((await run("private words")).err).toEqual(["[munin-capture] not stored (request_failed)"]);
  });

  it("returns no remote for a directory outside git", () => {
    expect(gitRemoteUrl("/")).toBeUndefined();
  });
});
