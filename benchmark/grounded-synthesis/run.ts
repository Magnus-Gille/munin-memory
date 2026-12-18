/**
 * MUNIN-465 spike runner: compare the background worker's free-form synthesis
 * with the strict extractive contract (MUNIN-270) and a grounded abstractive
 * contract (grounded.ts) on real consolidation inputs.
 *
 *   OPENROUTER_API_KEY=... npx tsx benchmark/grounded-synthesis/run.ts \
 *     --db benchmark/fixtures/memory-snapshot-YYYY-MM-DD.db \
 *     [--limit 20] [--max-logs 15] [--arms baseline,strict,grounded] \
 *     [--model anthropic/claude-haiku-4-5-20251001] [--judge-model <id>|none] \
 *     [--concurrency 4] [--out benchmark/grounded-synthesis/out] [--dry-run]
 *
 * `results.json` holds generated text derived from the snapshot and stays in
 * the git-ignored output directory. `summary.md` holds aggregate numbers only.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildSynthesisPrompt,
  parseSynthesisResponse,
  validateStrictGrounding,
} from "../../src/consolidation.js";
import { callOpenRouter, getOpenRouterApiKey, type ChatCompletionResponse } from "../../src/internal/openrouter.js";
import type { Entry } from "../../src/types.js";
import { loadCorpus, type CorpusCase } from "./corpus.js";
import {
  buildGroundedPrompt,
  parseGroundedResponse,
  renderGroundedSynthesis,
  sizeBudget,
  validateGroundedClaims,
  type DropReason,
} from "./grounded.js";
import { buildJudgePrompt, parseJudgeResponse, type JudgeVerdict } from "./judge.js";
import { measureOutput, type OutputMetrics } from "./metrics.js";

export const ARMS = ["baseline", "strict", "grounded"] as const;
export type Arm = (typeof ARMS)[number];

export const PRODUCTION_MODEL = "anthropic/claude-haiku-4-5-20251001";

export type Chat = (prompt: string, model: string) => Promise<ChatCompletionResponse>;

export interface ArmOutcome {
  namespace: string;
  arm: Arm;
  ok: boolean;
  error?: string;
  output: string;
  tags: string[];
  attempts: number;
  prompt_tokens: number;
  completion_tokens: number;
  cost_usd: number | null;
  latency_ms: number;
  metrics?: OutputMetrics;
  claims_proposed?: number;
  claims_kept?: number;
  drop_reasons?: Partial<Record<DropReason, number>>;
  dropped_examples?: Array<{ reason: DropReason; detail?: string; text: string }>;
  strict_verbatim_claims?: number;
  judge?: JudgeVerdict;
  judge_error?: string;
}

function asEntries(c: CorpusCase): Entry[] {
  return c.logs;
}

function renderStrict(claims: NonNullable<ReturnType<typeof parseSynthesisResponse>["claims"]>): string {
  return claims.map((claim) => `- "${claim.text.trim()}" [${claim.source_log_ids.map((id) => id.slice(0, 8)).join(", ")}]`).join("\n");
}

/** Count strict claims that individually pass, to see how close the extractive contract gets. */
function countVerbatimClaims(claims: { text: string; source_log_ids: string[] }[] | undefined, logs: Entry[]): number {
  if (!claims) return 0;
  const byId = new Map(logs.map((log) => [log.id, log.content]));
  return claims.filter((claim) =>
    claim.source_log_ids.length > 0 && claim.source_log_ids.every((id) => byId.get(id)?.includes(claim.text) === true),
  ).length;
}

export async function runArm(c: CorpusCase, arm: Arm, chat: Chat, model: string, maxAttempts = 2): Promise<ArmOutcome> {
  const logs = asEntries(c);
  const status = c.status?.content ?? null;
  const statusTags = c.status?.tags;
  const prompt = arm === "grounded"
    ? buildGroundedPrompt(c.namespace, status, c.previousSynthesis, logs, statusTags)
    : buildSynthesisPrompt(c.namespace, status, c.previousSynthesis, logs, statusTags, arm === "strict");
  const outcome: ArmOutcome = {
    namespace: c.namespace, arm, ok: false, output: "", tags: [], attempts: 0,
    prompt_tokens: 0, completion_tokens: 0, cost_usd: null, latency_ms: 0,
  };
  const started = Date.now();
  let lastError = "no attempt";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    outcome.attempts = attempt;
    let response: ChatCompletionResponse;
    try {
      response = await chat(prompt, model);
    } catch (err) {
      lastError = `call_failed: ${err instanceof Error ? err.message : String(err)}`;
      continue;
    }
    outcome.prompt_tokens += response.usage?.prompt_tokens ?? 0;
    outcome.completion_tokens += response.usage?.completion_tokens ?? 0;
    if (typeof response.usage?.cost === "number") outcome.cost_usd = (outcome.cost_usd ?? 0) + response.usage.cost;
    const text = response.choices[0]?.message?.content ?? "";
    try {
      if (arm === "grounded") {
        const parsed = parseGroundedResponse(text);
        const report = validateGroundedClaims(parsed, logs, status, sizeBudget(logs));
        outcome.claims_proposed = parsed.claims.length;
        outcome.claims_kept = report.kept.length;
        outcome.drop_reasons = {};
        for (const dropped of report.dropped) {
          const reason = dropped.reason!;
          outcome.drop_reasons[reason] = (outcome.drop_reasons[reason] ?? 0) + 1;
        }
        outcome.dropped_examples = report.dropped.slice(0, 5).map((d) => ({ reason: d.reason!, detail: d.detail, text: d.claim.text }));
        outcome.output = renderGroundedSynthesis(report.kept);
        outcome.tags = parsed.tags;
        outcome.ok = report.kept.length > 0;
        if (!outcome.ok) lastError = "grounded: every claim was dropped";
      } else {
        const parsed = parseSynthesisResponse(text);
        outcome.tags = parsed.tags;
        if (arm === "strict") {
          outcome.claims_proposed = parsed.claims?.length ?? 0;
          outcome.strict_verbatim_claims = countVerbatimClaims(parsed.claims, logs);
          const error = validateStrictGrounding(parsed, logs);
          if (error) {
            lastError = `grounding_rejected: ${error}`;
            outcome.ok = false;
          } else {
            outcome.output = renderStrict(parsed.claims!);
            outcome.ok = true;
          }
        } else {
          outcome.output = parsed.status_content;
          outcome.ok = true;
        }
      }
      break;
    } catch (err) {
      lastError = `parse_failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  outcome.latency_ms = Date.now() - started;
  if (!outcome.ok) outcome.error = lastError;
  if (outcome.output) {
    outcome.metrics = measureOutput(outcome.output, outcome.tags, {
      logs: logs.map((log) => log.content),
      status,
      statusTags: statusTags ?? [],
      previousSynthesis: c.previousSynthesis,
    }, sizeBudget(logs).sourceWords);
  }
  return outcome;
}

export async function judgeOutcome(c: CorpusCase, outcome: ArmOutcome, chat: Chat, judgeModel: string): Promise<void> {
  if (!outcome.output) return;
  try {
    const response = await chat(buildJudgePrompt(c.namespace, c.status?.content ?? null, c.logs, outcome.output), judgeModel);
    outcome.judge = parseJudgeResponse(response.choices[0]?.message?.content ?? "");
  } catch (err) {
    outcome.judge_error = err instanceof Error ? err.message : String(err);
  }
}

async function pool<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await worker(item);
    }
  }));
}

// --- Aggregation ---

function mean(values: number[]): number | null {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
}

function fmt(value: number | null, digits = 2): string {
  return value === null ? "–" : value.toFixed(digits);
}

export function summarize(outcomes: ArmOutcome[], arms: readonly Arm[], meta: Record<string, string | number>): string {
  const lines: string[] = ["# MUNIN-465 grounded synthesis spike — summary", ""];
  for (const [k, v] of Object.entries(meta)) lines.push(`- ${k}: ${v}`);
  lines.push("", "| Metric | " + arms.join(" | ") + " |", "|---|" + arms.map(() => "---:").join("|") + "|");
  const rows: Array<[string, (o: ArmOutcome[]) => string]> = [
    ["Runs", (o) => String(o.length)],
    ["Runs that produced a synthesis", (o) => String(o.filter((x) => x.ok).length)],
    ["Mean words", (o) => fmt(mean(o.filter((x) => x.metrics).map((x) => x.metrics!.words)), 0)],
    ["Mean output/source words", (o) => fmt(mean(o.filter((x) => x.metrics).map((x) => x.metrics!.compression)))],
    ["Hard tokens emitted", (o) => String(o.reduce((s, x) => s + (x.metrics?.anchors_total ?? 0), 0))],
    ["Hard tokens not in window logs or status", (o) => String(o.reduce((s, x) => s + (x.metrics?.anchors_unsupported.length ?? 0), 0))],
    ["…also not in previous synthesis", (o) => String(o.reduce((s, x) => s + (x.metrics?.anchors_unsupported_incl_prior.length ?? 0), 0))],
    ["Mean 8-gram copy ratio", (o) => fmt(mean(o.filter((x) => x.metrics).map((x) => x.metrics!.copy_ratio)))],
    ["Lifecycle tag matches status", (o) => {
      const m = o.filter((x) => x.metrics && x.metrics.lifecycle_matches_status !== null);
      return `${m.filter((x) => x.metrics!.lifecycle_matches_status).length}/${m.length}`;
    }],
    ["Claims proposed / kept", (o) => {
      const proposed = o.reduce((s, x) => s + (x.claims_proposed ?? 0), 0);
      const kept = o.reduce((s, x) => s + (x.claims_kept ?? x.strict_verbatim_claims ?? 0), 0);
      return proposed === 0 ? "–" : `${proposed} / ${kept}`;
    }],
    ["Judge: unsupported statements (total)", (o) => String(o.reduce((s, x) => s + (x.judge?.unsupported_statements.length ?? 0), 0))],
    ["Judge: contradicts status", (o) => String(o.filter((x) => x.judge?.contradicts_status).length)],
    ["Judge: stale vs latest log", (o) => String(o.filter((x) => x.judge?.stale_against_latest_log).length)],
    ["Judge: usefulness (1-5)", (o) => fmt(mean(o.filter((x) => x.judge).map((x) => x.judge!.usefulness)))],
    ["Judge: reads as quote list (1-5)", (o) => fmt(mean(o.filter((x) => x.judge).map((x) => x.judge!.reads_as_quote_list)))],
    ["Prompt tokens (mean)", (o) => fmt(mean(o.map((x) => x.prompt_tokens)), 0)],
    ["Completion tokens (mean)", (o) => fmt(mean(o.map((x) => x.completion_tokens)), 0)],
    ["Attempts (mean)", (o) => fmt(mean(o.map((x) => x.attempts)))],
    ["Provider cost USD (total)", (o) => fmt(o.some((x) => x.cost_usd !== null) ? o.reduce((s, x) => s + (x.cost_usd ?? 0), 0) : null, 4)],
    ["Latency ms (mean)", (o) => fmt(mean(o.map((x) => x.latency_ms)), 0)],
  ];
  for (const [label, fn] of rows) {
    lines.push(`| ${label} | ${arms.map((arm) => fn(outcomes.filter((x) => x.arm === arm))).join(" | ")} |`);
  }
  const reasons: Record<string, number> = {};
  for (const o of outcomes) for (const [r, n] of Object.entries(o.drop_reasons ?? {})) reasons[r] = (reasons[r] ?? 0) + n;
  if (Object.keys(reasons).length > 0) {
    lines.push("", "Grounded drop reasons: " + Object.entries(reasons).map(([r, n]) => `${r} ${n}`).join(", "));
  }
  const errors: Record<string, number> = {};
  for (const o of outcomes) if (o.error) {
    const key = `${o.arm}: ${o.error.split(":")[0]}`;
    errors[key] = (errors[key] ?? 0) + 1;
  }
  if (Object.keys(errors).length > 0) lines.push("", "Failures: " + Object.entries(errors).map(([r, n]) => `${r} ${n}`).join(", "));
  return lines.join("\n") + "\n";
}

// --- CLI ---

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main(argv: string[]): Promise<void> {
  const dbPath = arg(argv, "db");
  if (!dbPath) throw new Error("--db <snapshot.db> is required");
  const outDir = arg(argv, "out") ?? join("benchmark", "grounded-synthesis", "out");
  const model = arg(argv, "model") ?? process.env.MUNIN_CONSOLIDATION_MODEL ?? PRODUCTION_MODEL;
  const judgeModel = arg(argv, "judge-model") ?? "none";
  const arms = (arg(argv, "arms") ?? ARMS.join(",")).split(",").map((a) => a.trim()) as Arm[];
  for (const arm of arms) if (!ARMS.includes(arm)) throw new Error(`unknown arm ${arm}`);
  const cases = loadCorpus(dbPath, {
    limit: Number(arg(argv, "limit") ?? 20),
    maxLogs: Number(arg(argv, "max-logs") ?? 15),
    minLogs: Number(arg(argv, "min-logs") ?? 3),
    namespaces: arg(argv, "namespaces")?.split(","),
  });
  const concurrency = Number(arg(argv, "concurrency") ?? 4);
  mkdirSync(outDir, { recursive: true });

  if (argv.includes("--dry-run")) {
    for (const c of cases) {
      const b = sizeBudget(c.logs);
      console.log(`${c.namespace}: ${c.logs.length} logs, ${b.sourceWords} words, budget ${b.targetWords}w/${b.maxClaims} claims${b.belowFloor ? " (below floor)" : ""}`);
    }
    return;
  }

  const apiKey = getOpenRouterApiKey();
  const chat: Chat = (prompt, m) => callOpenRouter({
    model: m,
    messages: [{ role: "user", content: prompt }],
    apiKey,
    maxTokens: 4096,
    title: "Munin Memory Consolidation (MUNIN-465 spike)",
  });

  const jobs = cases.flatMap((c) => arms.map((arm) => ({ c, arm })));
  const outcomes: ArmOutcome[] = [];
  await pool(jobs, concurrency, async ({ c, arm }) => {
    const outcome = await runArm(c, arm, chat, model);
    if (judgeModel !== "none") await judgeOutcome(c, outcome, chat, judgeModel);
    outcomes.push(outcome);
    console.log(`${c.namespace} ${arm}: ${outcome.ok ? "ok" : outcome.error} (${outcome.latency_ms} ms)`);
  });
  outcomes.sort((a, b) => a.namespace.localeCompare(b.namespace) || ARMS.indexOf(a.arm) - ARMS.indexOf(b.arm));

  const belowFloor = cases.filter((c) => sizeBudget(c.logs).belowFloor).length;
  const meta = {
    model,
    judge_model: judgeModel,
    namespaces: cases.length,
    below_size_floor: belowFloor,
    max_logs: Number(arg(argv, "max-logs") ?? 15),
    generated_at: new Date().toISOString(),
  };
  writeFileSync(join(outDir, "results.json"), JSON.stringify({ meta, outcomes }, null, 2));
  const summary = summarize(outcomes, arms, meta);
  writeFileSync(join(outDir, "summary.md"), summary);
  console.log("\n" + summary);
}

if (process.argv[1]?.endsWith("run.ts")) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
