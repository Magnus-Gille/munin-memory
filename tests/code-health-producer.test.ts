import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildBundle,
  CI_JOBS,
  jobRef,
  summarizeCi,
  summarizeComplexity,
  summarizeCoverage,
  summarizeUnused,
  workflowDigest,
} from "../scripts/code-health/collect.mjs";

const root = join(import.meta.dirname, "..");
const registry = JSON.parse(readFileSync(join(root, "scripts/code-health/slots.json"), "utf8"));
const start = new Date("2026-12-01T00:00:00Z");
const end = new Date("2026-12-29T00:00:00Z");
const sha = "a".repeat(40);

interface Job { name: string; conclusion: string | null }
function ciRun(id: number, jobs: Job[], overrides: Record<string, unknown> = {}) {
  return {
    id, digest: "current", head_sha: sha, created_at: "2026-12-10T10:00:00Z", run_attempt: 1,
    first: { status: "completed", conclusion: "success", jobs }, ...overrides,
  };
}
const allJobs = (conclusion: string) => CI_JOBS.map((name: string) => ({ name, conclusion }));
const ci = (runs: unknown[]) => summarizeCi({ runs, currentDigest: "current", expectedJobs: CI_JOBS, start, end });

describe("code health producer", () => {
  it("lists exactly the jobs that ci.yml defines", () => {
    const yaml = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
    const jobs = [...yaml.slice(yaml.indexOf("\njobs:")).matchAll(/^ {2}([a-z0-9-]+):\n([\s\S]*?)(?=^ {2}[a-z0-9-]+:\n|(?![\s\S]))/gm)]
      .flatMap(([, id, body]) => {
        const matrix = /node-version: \[([^\]]+)\]/.exec(body)?.[1];
        return matrix ? matrix.split(",").map((value) => `${id} (${value.trim()})`) : [id];
      });
    expect([...CI_JOBS].sort()).toEqual(jobs.sort());
  });

  it("counts every scored function and lists those above the threshold", () => {
    const message = (line: number, score: number) => ({ ruleId: "complexity", line, message: `Function 'f' has a complexity of ${score}. Maximum allowed is 0.` });
    const { payload, evidence } = summarizeComplexity([{ filePath: "/r/src/a.ts", messages: [message(1, 20), message(9, 21)] }], "/r");
    expect(payload).toMatchObject({ eligible_functions: 2, above_threshold_functions: 1 });
    expect(evidence.above_threshold).toEqual([{ file: "src/a.ts", line: 9, complexity: 21 }]);
    expect(() => summarizeComplexity([{ filePath: "/r/src/a.ts", messages: [{ ruleId: null, message: "Parsing error" }] }], "/r")).toThrow();
  });

  it("reports unused code only, all of it uncertain", () => {
    const { payload } = summarizeUnused({ issues: [{ file: "src/a.ts", exports: [{ name: "x" }], types: [{ name: "T" }], unlisted: [{ name: "qs" }] }] });
    expect(payload).toMatchObject({ graph_status: "unqualified", candidate_count: 2, uncertain_count: 2, validated_count: 0 });
  });

  it("refuses a coverage summary that misses a source file", () => {
    const lines = { covered: 3, total: 4 };
    const summary = { total: { lines }, "/r/src/a.ts": { lines } };
    expect(summarizeCoverage(summary, ["src/a.ts"], "/r").payload).toMatchObject({ covered: 3, eligible: 4, eligible_source_files: 1 });
    expect(() => summarizeCoverage(summary, ["src/a.ts", "src/b.ts"], "/r")).toThrow("src/b.ts");
  });

  it("derives CI outcomes and excludes other workflow definitions", () => {
    const oneFailed = allJobs("success");
    oneFailed[0].conclusion = "failure";
    const { payload, excluded } = ci([
      ciRun(1, allJobs("success")),
      ciRun(2, oneFailed, { run_attempt: 2 }),
      ciRun(3, [], { first: { status: "completed", conclusion: "cancelled", jobs: [] } }),
      ciRun(4, allJobs("success"), { digest: "older" }),
    ]);
    expect(payload.runs.map((run) => run.overall_conclusion)).toEqual(["success", "failure", "cancelled"]);
    expect(payload.expected_run_count).toBe(3);
    expect(excluded).toEqual(["ref:gha-run-4-attempt-1"]);
    expect(() => ci([ciRun(5, [...allJobs("success"), { name: "new-job", conclusion: "success" }])])).toThrow("new-job");
  });

  it("ignores action pins, but not other changes, in the workflow digest", () => {
    const yaml = "steps:\n  - uses: actions/checkout@abc # v7\n  - run: npm ci\n";
    expect(workflowDigest(yaml.replace("abc # v7", "def # v8"))).toBe(workflowDigest(yaml));
    expect(workflowDigest(yaml.replace("npm ci", "npm i"))).not.toBe(workflowDigest(yaml));
  });

  it("declares every file and resolves every reference, also when a metric fails", () => {
    const tool = { name: "t", version: "1" };
    const files = buildBundle({
      registry, commit: sha, runId: 7, attempt: 2, observedAt: "2026-12-29T00:00:05Z",
      measurements: {
        ci_first_attempt: { ...ci([ciRun(1, allJobs("success"))]), tool, config: {} },
        unused_candidates: { ...summarizeUnused({ issues: [] }), tool, config: {} },
        coverage: { error: new Error("no summary") },
      },
    });
    const bundle = files as Record<string, any>;
    const { metrics } = bundle["snapshots/repository.json"];
    expect(metrics.coverage).toMatchObject({ status: "failed", reason: "producer-error", payload: null });
    expect(metrics.confirmed_regressions).toMatchObject({ status: "unknown", reason: "not-collected" });
    expect(metrics.ci_first_attempt.source).toMatchObject({ run_ref: "ref:github-run-7-attempt-2", attempt: 2 });

    const refs: Record<string, { kind: string; path?: string }> = bundle["evidence-index.json"].refs;
    const used = JSON.stringify(metrics).match(/ref:[a-z0-9-]+/g) ?? [];
    expect(used).toContain(jobRef("test (22)"));
    expect(new Set(used)).toEqual(new Set(Object.keys(refs)));
    const declared = Object.values(refs).flatMap((ref) => ref.path ?? []);
    const evidence = Object.keys(files).filter((path) => path.startsWith("evidence/"));
    expect(new Set(declared)).toEqual(new Set(evidence));
  });
});
