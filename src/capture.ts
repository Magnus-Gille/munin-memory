/**
 * Automatic capture of the owner's own messages (MUNIN-487, draft).
 *
 * Pure decision logic for a Claude Code `UserPromptSubmit` hook. Everything is
 * off unless `MUNIN_CAPTURE=on`, and every uncertain case is skipped rather
 * than stored. The network call lives in `capture-cli.ts`.
 */
import { createHash } from "node:crypto";
import * as path from "node:path";

import { scanForSecrets } from "./security.js";

/** Shorter answers such as "ja" mean nothing without the question they answer. */
export const MIN_CAPTURE_CHARS = 15;
export const MAX_CAPTURE_CHARS = 2_000;

/**
 * Entry points where a person types. Everything else (SDK runs, `claude -p`,
 * cloud sessions, and names we do not know yet) is skipped.
 */
const INTERACTIVE_ENTRYPOINTS = new Set(["cli", "claude-desktop", "claude-vscode"]);

const STRIPPED_BLOCKS = ["pasted_content", "system-reminder", "ide_selection", "ide_opened_file"];

export interface CaptureEntry {
  namespace: string;
  content: string;
  tags: string[];
  classification: "client-confidential";
  idempotency_key: string;
}

export type CaptureDecision =
  | { capture: true; entry: CaptureEntry }
  | { capture: false; reason: string };

export interface CaptureContext {
  env: NodeJS.ProcessEnv;
  /** Returns the `origin` remote URL for a directory, or undefined. */
  remoteUrl: (cwd: string) => string | undefined;
}

const skip = (reason: string): CaptureDecision => ({ capture: false, reason });

function stripNonOwnerText(prompt: string): string {
  let text = prompt;
  for (const tag of STRIPPED_BLOCKS) {
    // An unclosed block swallows the rest of the prompt: losing the owner's
    // words is better than storing text that somebody else wrote.
    text = text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?(?:</${tag}\\b[^>]*>|$)`, "gi"), " ");
  }
  text = text.replace(/```[\s\S]*?(?:```|$)/g, " ");
  return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** The repository name decides the namespace. The agent and the user never do. */
export function captureNamespace(remoteUrl: string | undefined): string {
  const name = remoteUrl?.trim().replace(/\/+$/, "").replace(/\.git$/i, "").split(/[/:]/).pop() ?? "";
  const slug = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|-+$/g, "");
  return `captures/${slug || "general"}`;
}

function isExcludedDir(cwd: string, env: NodeJS.ProcessEnv): boolean {
  const dirs = (env.MUNIN_CAPTURE_EXCLUDE_DIRS ?? "").split(path.delimiter).map((d) => d.trim()).filter(Boolean);
  const home = env.HOME ?? "";
  return dirs.some((dir) => {
    const root = path.resolve(dir === "~" || dir.startsWith("~/") ? path.join(home, dir.slice(1)) : dir);
    const relative = path.relative(root, path.resolve(cwd));
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  });
}

/** Same message in the same session gives the same key, so resume and /loop never duplicate. */
function idempotencyKey(sessionId: string, content: string): string {
  const hex = createHash("sha256").update(`munin-capture\0${sessionId}\0${content}`).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), `8${hex.slice(13, 16)}`, `a${hex.slice(17, 20)}`, hex.slice(20, 32)].join("-");
}

function sessionSkipReason(input: Record<string, unknown>, env: NodeJS.ProcessEnv): string | undefined {
  if (env.MUNIN_CAPTURE !== "on") return "disabled";
  if (input.hook_event_name !== "UserPromptSubmit") return "wrong_event";
  if (env.CLAUDE_CODE_REMOTE === "true") return "cloud_session";
  // A Remote Control session is often driven by another agent.
  if (env.CLAUDE_CODE_BRIDGE_SESSION_ID) return "remote_control";
  if (!INTERACTIVE_ENTRYPOINTS.has(env.CLAUDE_CODE_ENTRYPOINT ?? "")) return "not_interactive";
  if (input.agent_id !== undefined) return "subagent";
  return undefined;
}

export function decideCapture(input: unknown, ctx: CaptureContext): CaptureDecision {
  if (input === null || typeof input !== "object") return skip("invalid_input");
  const hook = input as Record<string, unknown>;
  const reason = sessionSkipReason(hook, ctx.env);
  if (reason) return skip(reason);

  const { prompt, session_id: sessionId, cwd } = hook;
  if (typeof prompt !== "string" || typeof sessionId !== "string" || !sessionId || typeof cwd !== "string" || !cwd) {
    return skip("invalid_input");
  }
  if (isExcludedDir(cwd, ctx.env)) return skip("excluded_dir");

  // Scan before trimming anything away, so a key in a paste stops the message.
  if (!scanForSecrets(prompt).valid) return skip("secret");

  const text = stripNonOwnerText(prompt);
  if (text.startsWith("/")) return skip("command");
  // Task notifications, messages from other sessions and similar arrive in tags.
  if (/^<[a-z]/i.test(text)) return skip("machine_text");
  if (text.length < MIN_CAPTURE_CHARS) return skip("too_short");

  const content = text.length > MAX_CAPTURE_CHARS ? `${text.slice(0, MAX_CAPTURE_CHARS)}\n[truncated]` : text;
  return {
    capture: true,
    entry: {
      namespace: captureNamespace(ctx.remoteUrl(cwd)),
      content,
      tags: ["source:capture", "client:claude-code"],
      classification: "client-confidential",
      idempotency_key: idempotencyKey(sessionId, content),
    },
  };
}
