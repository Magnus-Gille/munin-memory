// Report-only Code Health producer for Heimdall (contract v1, MUNIN-494).
// Writes one snapshot plus its evidence to --output; the workflow uploads that
// directory as the `code-health-v1` artifact. See README.md here.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const run = promisify(execFile);
const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = resolve(HERE, "../..");
const DAY_MS = 86_400_000;
const COMPLEXITY_THRESHOLD = 20;
const CI_WORKFLOW = ".github/workflows/ci.yml";
// Job names as GitHub reports them, matrix values included. Update together with
// ci.yml; a run with a job that is not listed here fails the metric.
export const CI_JOBS = [
  "native-runtime-smoke-arm64 (22)",
  "native-runtime-smoke-arm64 (24)",
  "quickstart-arm64",
  "test (22)",
  "test (24)",
];
const UNITS = {
  complex_functions: "functions",
  unused_candidates: "candidates",
  coverage: "lines",
  ci_first_attempt: "runs",
  confirmed_regressions: "regressions",
};
// "unlisted", "unresolved" and "binaries" are knip findings too, but they are
// missing declarations, not unused code.
const UNUSED_KINDS = ["files", "dependencies", "devDependencies", "exports", "types", "enumMembers"];
// Contract order: the first conclusion any job has decides the whole run.
const CI_PRIORITY = ["failure", "infra_failure", "unknown", "pending", "cancelled", "skipped", "success"];

export const sha256 = (value) =>
  createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
export const isoSecond = (date) => date.toISOString().replace(/\.\d{3}Z$/, "Z");
export const jobRef = (name) => `ref:job-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;

/** Every function ESLint scores, with threshold 0 so that none is left out. */
export function summarizeComplexity(results, root) {
  const functions = [];
  for (const { filePath, messages } of results) {
    for (const message of messages) {
      const score = /complexity of (\d+)/.exec(message.message)?.[1];
      if (message.ruleId !== "complexity" || !score) throw new Error(`unexpected ESLint message in ${relative(root, filePath)}`);
      functions.push({ file: relative(root, filePath), line: message.line, complexity: Number(score) });
    }
  }
  const above = functions.filter((fn) => fn.complexity > COMPLEXITY_THRESHOLD).sort((a, b) => b.complexity - a.complexity);
  return {
    payload: {
      algorithm: "cyclomatic-complexity-v1",
      threshold: COMPLEXITY_THRESHOLD,
      eligible_functions: functions.length,
      above_threshold_functions: above.length,
    },
    evidence: { above_threshold: above },
  };
}

export function summarizeUnused(report) {
  const candidates = [];
  for (const issue of report.issues) {
    for (const kind of UNUSED_KINDS) {
      for (const item of issue[kind] ?? []) candidates.push({ kind, file: issue.file, name: item.name ?? null });
    }
  }
  return {
    payload: {
      graph_status: "unqualified",
      candidate_count: candidates.length,
      validated_count: 0,
      false_positive_count: 0,
      uncertain_count: candidates.length,
      owner_validation_refs: [],
      graph_qualification_ref: null,
    },
    evidence: { candidates },
  };
}

export function summarizeCoverage(summary, sourceFiles, root) {
  const { total, ...files } = summary;
  const emitted = Object.keys(files).map((file) => relative(root, file)).sort();
  const missing = sourceFiles.filter((file) => !emitted.includes(file));
  if (missing.length > 0 || emitted.length !== sourceFiles.length) {
    throw new Error(`coverage inventory differs from src/: missing ${missing.join(", ") || "none"}`);
  }
  return {
    payload: {
      profile_refs: ["ref:coverage-profile-vitest-v8"],
      measure: "lines",
      covered: total.lines.covered,
      eligible: total.lines.total,
      emitted_source_files: emitted.length,
      eligible_source_files: sourceFiles.length,
      includes_inline_tests: false,
      clean_profiles: true,
      source_inventory: "complete-declared-inventory",
    },
    evidence: {
      files: Object.fromEntries(emitted.map((file) => {
        const { covered, total: lines } = files[join(root, file)].lines;
        return [file, { covered, lines }];
      })),
    },
  };
}

/** Ignores action version pins, so a Dependabot bump does not start a new series. */
export const workflowDigest = (yaml) => sha256(yaml.replace(/(uses:\s*[^@\s]+)@.*$/gm, "$1"));

function jobConclusion(job, runInfo) {
  if (!job) return runInfo.conclusion === "cancelled" ? "cancelled" : runInfo.status === "completed" ? "unknown" : "pending";
  if (["success", "failure", "cancelled", "skipped"].includes(job.conclusion)) return job.conclusion;
  if (job.conclusion === "timed_out" || job.conclusion === "startup_failure") return "failure";
  return job.conclusion === null ? "pending" : "unknown";
}

/**
 * `runs` carry their first attempt as `first: { status, conclusion, jobs }`, and
 * `digest`, the workflow digest at their commit. Only runs of the current
 * workflow definition count; the others are listed as excluded.
 */
export function summarizeCi({ runs, currentDigest, expectedJobs, start, end }) {
  const expectedRefs = expectedJobs.map(jobRef);
  const included = [];
  const excluded = [];
  for (const item of runs) {
    const ref = `ref:gha-run-${item.id}-attempt-1`;
    if (item.digest !== currentDigest) {
      excluded.push(ref);
      continue;
    }
    const unexpected = item.first.jobs.find((job) => !expectedJobs.includes(job.name));
    if (unexpected) throw new Error(`run ${item.id} has unexpected job ${unexpected.name}`);
    const jobs = expectedJobs.map((name) => ({
      job_ref: jobRef(name),
      conclusion: jobConclusion(item.first.jobs.find((job) => job.name === name), item.first),
    }));
    included.push({
      run_ref: ref,
      commit: item.head_sha,
      created_at: isoSecond(new Date(item.created_at)),
      attempt: 1,
      latest_attempt: item.run_attempt,
      jobs,
      overall_conclusion: CI_PRIORITY.find((conclusion) => jobs.some((job) => job.conclusion === conclusion)),
    });
  }
  return {
    payload: {
      branch: "main",
      event: "push",
      workflow_ref: "ref:workflow-ci-main-push",
      workflow_config_digest: { algorithm: "sha256", value: currentDigest },
      expected_job_refs: expectedRefs,
      window_start: isoSecond(start),
      window_end: isoSecond(end),
      runs: included,
      expected_run_count: included.length,
      run_inventory_ref: "ref:evidence-ci-first-attempt",
    },
    excluded,
    evidence: { workflow: CI_WORKFLOW, excluded_other_definition: excluded.length, runs: included.length },
  };
}

function collectRefs(value, refs = new Set()) {
  if (typeof value === "string") {
    if (value.startsWith("ref:")) refs.add(value);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectRefs(item, refs);
  }
  return refs;
}

/**
 * `measurements` maps a metric to { payload, evidence, tool, config, excluded? }
 * or { error }. A metric that is absent is reported as not collected.
 */
export function buildBundle({ registry, commit, runId, attempt, observedAt, measurements }) {
  const runRef = `ref:github-run-${runId}-attempt-${attempt}`;
  const digest = (value) => ({ algorithm: "sha256", value: sha256(value) });
  const files = {};
  const metrics = {};
  for (const slot of registry.slots) {
    const result = measurements[slot.metric];
    const base = { observed_at: observedAt, unit: UNITS[slot.metric], slot_ref: slot.slot_ref };
    if (!result?.payload) {
      metrics[slot.metric] = {
        ...base, status: result ? "failed" : "unknown", reason: result ? "producer-error" : "not-collected",
        payload: null, source: null, population: null,
      };
      continue;
    }
    files[`evidence/${slot.metric}.json`] = result.evidence;
    metrics[slot.metric] = {
      ...base,
      status: "measured",
      reason: null,
      payload: result.payload,
      source: {
        run_ref: runRef,
        attempt,
        tool: result.tool,
        language: slot.language,
        platform: slot.platform,
        feature_refs: [],
        metric_version: `${slot.metric.replaceAll("_", "-")}-v1`,
        scope_version: slot.scope_version,
        config_digest: digest(result.config),
        scope_digest: digest(slot.scope_version),
      },
      population: { included_refs: [`ref:scope-${slot.metric.replaceAll("_", "-")}`], excluded_refs: result.excluded ?? [] },
    };
  }
  const snapshot = {
    contract_version: registry.contract_version,
    snapshot_id: `ref:objective-${sha256([registry.repository, commit, runId, attempt])}`,
    supersedes_ref: null,
    correction_ref: null,
    repository: registry.repository,
    commit,
    observed_at: observedAt,
    metrics,
  };
  files["evidence/slots.json"] = registry;
  const refs = {};
  for (const [name, metric] of Object.entries(metrics)) {
    for (const ref of collectRefs(metric)) {
      const runMatch = /^ref:(?:github|gha)-run-(\d+)-attempt-(\d+)$/.exec(ref);
      refs[ref] = runMatch
        ? { kind: "github-run", run_id: Number(runMatch[1]), attempt: Number(runMatch[2]) }
        : { kind: "artifact-file", path: ref === metric.slot_ref ? "evidence/slots.json" : `evidence/${name}.json` };
    }
  }
  files["snapshots/repository.json"] = snapshot;
  files["evidence-index.json"] = { version: "1.0", refs };
  files["manifest.json"] = {
    contract_version: registry.contract_version,
    repo_owner: registry.repository.owner,
    repo_name: registry.repository.name,
    commit_sha: commit,
    snapshots: ["snapshots/repository.json"],
    evidence_index: "evidence-index.json",
  };
  return files;
}

// --- Measurements ---------------------------------------------------------

const major = (version) => version.split(".")[0];
const git = async (...args) => (await run("git", args, { cwd: ROOT, maxBuffer: 32 * 1024 * 1024 })).stdout;

async function sourceFiles() {
  return (await git("ls-files", "src")).split("\n").filter((file) => file.endsWith(".ts")).sort();
}

async function measureComplexity() {
  const { ESLint } = await import("eslint");
  const { default: tseslint } = await import("typescript-eslint");
  const eslint = new ESLint({
    cwd: ROOT,
    overrideConfigFile: true,
    allowInlineConfig: false,
    overrideConfig: [{
      files: ["src/**/*.ts"],
      languageOptions: { parser: tseslint.parser },
      rules: { complexity: ["error", 0] },
    }],
  });
  const result = summarizeComplexity(await eslint.lintFiles(await sourceFiles()), ROOT);
  // The tool version is part of Heimdall's series identity. Only the major is
  // reported, so weekly dependency updates do not cut the curve.
  return { ...result, tool: { name: "eslint", version: major(ESLint.version) }, config: { rule: "complexity", variant: "classic" } };
}

async function measureUnused(tooling) {
  const configFile = join(HERE, "knip.json");
  const cli = join(tooling, "node_modules/knip/bin/knip.js");
  const { stdout } = await run(process.execPath, [
    cli, "--config", configFile, "--reporter", "json", "--no-progress", "--no-config-hints", "--no-exit-code",
  ], { cwd: ROOT, maxBuffer: 32 * 1024 * 1024 });
  const { version } = JSON.parse(await readFile(join(tooling, "node_modules/knip/package.json"), "utf8"));
  return {
    ...summarizeUnused(JSON.parse(stdout)),
    tool: { name: "knip", version: major(version) },
    config: await readFile(configFile, "utf8"),
  };
}

async function measureCoverage(directory) {
  const { version } = createRequire(import.meta.url)("vitest/package.json");
  const summary = JSON.parse(await readFile(join(directory, "coverage-summary.json"), "utf8"));
  return {
    ...summarizeCoverage(summary, await sourceFiles(), ROOT),
    tool: { name: "vitest-v8", version: major(version) },
    config: { provider: "v8", include: ["src/**"] },
  };
}

async function githubJson(path) {
  const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/actions/${path}`, {
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${process.env.GITHUB_TOKEN}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`GitHub API returned ${response.status} for ${path}`);
  return response.json();
}

async function measureCi(end) {
  const start = new Date(end.getTime() - 28 * DAY_MS);
  const query = new URLSearchParams({ branch: "main", event: "push", created: `${isoSecond(start)}..${isoSecond(end)}`, per_page: "100" });
  const runs = [];
  for (let page = 1, total = Infinity; runs.length < total; page += 1) {
    const body = await githubJson(`workflows/ci.yml/runs?${query}&page=${page}`);
    total = body.total_count;
    if (total > 1000 || (body.workflow_runs.length === 0 && runs.length < total)) throw new Error("CI run inventory is incomplete");
    runs.push(...body.workflow_runs);
  }
  // `created` is inclusive at both ends; the contract window is half-open.
  const inWindow = [...new Map(runs.map((item) => [item.id, item])).values()]
    .filter((item) => Date.parse(item.created_at) >= start.getTime() && Date.parse(item.created_at) < end.getTime())
    .sort((a, b) => a.id - b.id);
  const currentDigest = workflowDigest(await readFile(join(ROOT, CI_WORKFLOW), "utf8"));
  const queue = [...inWindow];
  await Promise.all(Array.from({ length: 5 }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      item.digest = await git("show", `${item.head_sha}:${CI_WORKFLOW}`).then(workflowDigest, () => null);
      if (item.digest !== currentDigest) continue;
      const first = item.run_attempt === 1 ? item : await githubJson(`runs/${item.id}/attempts/1`);
      const { jobs } = await githubJson(`runs/${item.id}/attempts/1/jobs?per_page=100`);
      item.first = { status: first.status, conclusion: first.conclusion, jobs };
    }
  }));
  return {
    ...summarizeCi({ runs: inWindow, currentDigest, expectedJobs: CI_JOBS, start, end }),
    tool: { name: "github-actions-api", version: "2022-11-28" },
    config: { workflow: CI_WORKFLOW, window_days: 28 },
  };
}

async function main() {
  const { values } = parseArgs({
    options: { output: { type: "string" }, tooling: { type: "string" }, coverage: { type: "string" } },
  });
  if (!values.output || !values.tooling || !values.coverage) throw new Error("--output, --tooling and --coverage are required");
  const runId = Number(process.env.GITHUB_RUN_ID);
  const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
  if (!Number.isSafeInteger(runId) || !Number.isSafeInteger(attempt)) throw new Error("GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT are required");
  const windowEnd = new Date(Math.floor(Date.now() / 1000) * 1000);
  const tasks = {
    complex_functions: measureComplexity,
    unused_candidates: () => measureUnused(resolve(values.tooling)),
    coverage: () => measureCoverage(resolve(values.coverage)),
    ci_first_attempt: () => measureCi(windowEnd),
    // confirmed_regressions needs an owner-reviewed release survey; none exists.
  };
  const measurements = {};
  for (const [metric, measure] of Object.entries(tasks)) {
    try {
      measurements[metric] = await measure();
    } catch (error) {
      measurements[metric] = { error };
      console.log(`::warning::${metric} failed: ${error.message.split("\n")[0]}`);
    }
  }
  const files = buildBundle({
    registry: JSON.parse(await readFile(join(HERE, "slots.json"), "utf8")),
    commit: (await git("rev-parse", "HEAD")).trim(),
    runId,
    attempt,
    observedAt: isoSecond(new Date()),
    measurements,
  });
  for (const [path, content] of Object.entries(files)) {
    const target = join(values.output, path);
    await mkdir(resolve(target, ".."), { recursive: true });
    await writeFile(target, `${JSON.stringify(content, null, 2)}\n`);
  }
  for (const [metric, { payload }] of Object.entries(measurements)) {
    console.log(metric, payload ? JSON.stringify({ ...payload, runs: payload.runs?.length }) : "failed");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
