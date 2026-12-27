#!/usr/bin/env node
/**
 * munin-capture: Claude Code `UserPromptSubmit` hook (MUNIN-487, draft).
 *
 * Reads the hook JSON on stdin and stores the owner's message as a Munin log.
 * It never blocks or alters a session: it always exits 0 and prints nothing on
 * stdout, because Claude Code would add stdout to the conversation. Only
 * `--dry-run` prints, for trying it by hand.
 */
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { loadBridgeCredentials } from "./bridge-credentials.js";
import { decideCapture, type CaptureEntry } from "./capture.js";
import { SERVER_VERSION } from "./version.js";

const REQUEST_TIMEOUT_MS = 10_000;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Carries a fixed code that is safe to print, unlike other error messages. */
class CaptureError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export interface CaptureCliIo {
  stdin: () => Promise<string>;
  out: (line: string) => void;
  err: (line: string) => void;
  env: NodeJS.ProcessEnv;
  remoteUrl: (cwd: string) => string | undefined;
  send: (entry: CaptureEntry, env: NodeJS.ProcessEnv) => Promise<void>;
}

export function gitRemoteUrl(cwd: string): string | undefined {
  try {
    return execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], {
      encoding: "utf-8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

export async function sendCapture(entry: CaptureEntry, env: NodeJS.ProcessEnv): Promise<void> {
  if (!env.MUNIN_REMOTE_URL) throw new CaptureError("missing_url");
  const url = new URL(env.MUNIN_REMOTE_URL);
  if (url.protocol !== "https:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new CaptureError("insecure_url");
  }
  const { authToken, cfClientId, cfClientSecret } = loadBridgeCredentials({ env, log: () => undefined });
  const headers: Record<string, string> = {};
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  if (cfClientId) headers["CF-Access-Client-Id"] = cfClientId;
  if (cfClientSecret) headers["CF-Access-Client-Secret"] = cfClientSecret;

  const client = new Client({ name: "munin-capture", version: SERVER_VERSION });
  try {
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }), { timeout: REQUEST_TIMEOUT_MS });
    const result = await client.callTool({ name: "memory_log", arguments: { ...entry } }, undefined, { timeout: REQUEST_TIMEOUT_MS });
    const text = (result.content as Array<{ text?: string }> | undefined)?.[0]?.text ?? "{}";
    if (result.isError || (JSON.parse(text) as { ok?: boolean }).ok !== true) throw new CaptureError("rejected_by_server");
  } finally {
    await client.close().catch(() => undefined);
  }
}

export async function runCaptureCli(argv: string[], io: CaptureCliIo): Promise<void> {
  try {
    const decision = decideCapture(JSON.parse(await io.stdin()) as unknown, { env: io.env, remoteUrl: io.remoteUrl });
    if (argv.includes("--dry-run")) {
      io.out(JSON.stringify(decision, null, 2));
      return;
    }
    if (decision.capture) await io.send(decision.entry, io.env);
  } catch (error) {
    // Never print other messages: JSON.parse and the server can quote the prompt.
    io.err(`[munin-capture] not stored (${error instanceof CaptureError ? error.code : "request_failed"})`);
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf-8");
}

const isMainModule =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;

if (isMainModule) {
  void runCaptureCli(process.argv.slice(2), {
    stdin: readStdin,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    env: process.env,
    remoteUrl: gitRemoteUrl,
    send: sendCapture,
  });
}
