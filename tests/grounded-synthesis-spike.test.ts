import { describe, expect, it } from "vitest";
import {
  buildGroundedPrompt,
  extractAnchors,
  parseGroundedResponse,
  renderGroundedSynthesis,
  sizeBudget,
  validateGroundedClaims,
} from "../benchmark/grounded-synthesis/grounded.js";
import { copyRatio, measureOutput, unsupportedAnchors } from "../benchmark/grounded-synthesis/metrics.js";
import { runArm, summarize, type Chat } from "../benchmark/grounded-synthesis/run.js";
import { buildJudgePrompt, parseJudgeResponse } from "../benchmark/grounded-synthesis/judge.js";
import type { CorpusCase } from "../benchmark/grounded-synthesis/corpus.js";
import type { Entry } from "../src/types.js";

function log(id: string, created_at: string, content: string): Entry {
  return {
    id, namespace: "projects/kobo", key: null, entry_type: "log", content, tags: "[]", agent_id: "t",
    owner_principal_id: null, created_at, updated_at: created_at, valid_from: created_at, valid_until: null,
    is_current: 1, classification: "internal", embedding_status: "pending", embedding_model: null,
  };
}

// Mirrors the liberate-kobo production case: a fourth log retires the plan the synthesis lists.
const LOGS = [
  log("11111111-aaaa-4aaa-8aaa-111111111111", "2026-10-20T10:00:00Z", "Tried the Wi-Fi exploit path on firmware 4.38.23828. Decision: use the OTA update channel as the attack vector."),
  log("22222222-bbbb-4bbb-8bbb-222222222222", "2026-10-22T10:00:00Z", "OTA channel probe built; needs one physical tap on the device to confirm. Next: ask Magnus for the tap."),
  log("33333333-cccc-4ccc-8ccc-333333333333", "2026-10-24T10:00:00Z", "Blocked on physical access. PR #42 holds the probe."),
  log("44444444-dddd-4ddd-8ddd-444444444444", "2026-10-26T20:50:00Z", "Retired the OTA approach: vendor signs updates since 4.38. Decision: stop the Wi-Fi-only goal."),
];
const STATUS = "Phase: blocked on physical device access. Lifecycle: blocked.";
const CASE: CorpusCase = {
  namespace: "projects/kobo",
  status: { content: STATUS, tags: ["blocked"] },
  previousSynthesis: "## Next Steps\n- Use the OTA channel (planned 2026-10-30).",
  logs: LOGS,
};

describe("extractAnchors", () => {
  it("finds versions, dates, ids, hashes, PRs and backticked code without splitting them", () => {
    const anchors = extractAnchors("Deployed v0.7.3 (a7cde90c) on 2026-11-14 22:51 for MUNIN-465 and #42 via `deploy-rpi.sh`, 37 500 kr");
    expect(anchors).toEqual(expect.arrayContaining(["v0.7.3", "a7cde90c", "2026-11-14", "22:51", "MUNIN-465", "#42", "deploy-rpi.sh", "37 500"]));
    expect(anchors).not.toContain("7");
  });

  it("ignores plain prose and single digits", () => {
    expect(extractAnchors("Three logs were read and 2 claims dropped.")).toEqual([]);
  });
});

describe("validateGroundedClaims", () => {
  const budget = { maxClaims: 3 };

  it("keeps paraphrased claims whose hard tokens and quotes are in a cited source", () => {
    const report = validateGroundedClaims({
      tags: ["blocked"],
      claims: [
        { section: "phase", text: "Work is blocked until someone can touch the device.", source_log_ids: ["status"] },
        { section: "decisions", text: "The OTA route was abandoned because firmware 4.38 updates are signed.", source_log_ids: [LOGS[3].id], quotes: ["Retired the OTA approach"] },
      ],
    }, LOGS, STATUS, budget);
    expect(report.kept).toHaveLength(2);
  });

  it("drops claims with invented tokens, unknown sources, missing decision quotes and over budget", () => {
    const report = validateGroundedClaims({
      tags: ["blocked"],
      claims: [
        { section: "current_work", text: "The probe lives in PR #43.", source_log_ids: [LOGS[2].id] },
        { section: "current_work", text: "Something happened.", source_log_ids: ["not-a-log"] },
        { section: "decisions", text: "They chose the OTA channel.", source_log_ids: [LOGS[0].id] },
        { section: "blockers", text: "Needs physical access.", source_log_ids: [LOGS[2].id] },
        { section: "blockers", text: "Needs a tap on the device.", source_log_ids: [LOGS[1].id] },
        { section: "next_steps", text: "Stop the Wi-Fi-only goal.", source_log_ids: [LOGS[3].id] },
        { section: "phase", text: "Blocked.", source_log_ids: ["status"] },
      ],
    }, LOGS, STATUS, budget);
    expect(report.dropped.map((d) => d.reason)).toEqual([
      "anchor_not_in_cited_source", "unknown_source", "decision_without_quote", "over_claim_budget",
    ]);
    expect(report.kept).toHaveLength(3);
  });

  it("checks an anchor only against the sources the claim cites", () => {
    const report = validateGroundedClaims({
      tags: [],
      claims: [{ section: "current_work", text: "PR #42 holds the probe.", source_log_ids: [LOGS[0].id] }],
    }, LOGS, STATUS, budget);
    expect(report.dropped[0]?.reason).toBe("anchor_not_in_cited_source");
  });
});

describe("prompt, parse and render", () => {
  it("reuses the worker's fenced inputs and swaps only the task", () => {
    const prompt = buildGroundedPrompt(CASE.namespace, STATUS, CASE.previousSynthesis, LOGS, ["blocked"]);
    expect(prompt).toContain("<<<BEGIN UNTRUSTED LOG DATA>>>");
    expect(prompt).toContain(`Log ID: ${LOGS[3].id}`);
    expect(prompt).not.toContain("200-800 words");
    expect(prompt).toContain('"source_log_ids"');
  });

  it("scales the size budget with the window", () => {
    const small = sizeBudget(LOGS);
    expect(small.belowFloor).toBe(true);
    const big = sizeBudget([log("x", "2026-01-01T00:00:00Z", "word ".repeat(2000))]);
    expect(big.targetWords).toBe(450);
    expect(big.maxClaims).toBe(18);
  });

  it("parses fenced JSON and renders server-side markdown with short source ids", () => {
    const parsed = parseGroundedResponse("```json\n" + JSON.stringify({
      claims: [{ section: "decisions", text: "OTA dropped.", source_log_ids: [LOGS[3].id], quotes: ["Retired the OTA approach"] }],
      tags: ["blocked"],
    }) + "\n```");
    expect(renderGroundedSynthesis(parsed.claims)).toBe('## Key Decisions\n- OTA dropped. ("Retired the OTA approach") [44444444]');
    expect(() => parseGroundedResponse('{"claims":[{"text":1}]}')).toThrow();
  });
});

describe("metrics", () => {
  it("flags hard tokens absent from every source, ignoring rendered source ids", () => {
    const result = unsupportedAnchors("Planned for 2026-10-30 in PR #42 [44444444, status]", [LOGS[2].content]);
    expect(result.unsupported).toEqual(["2026-10-30"]);
  });

  it("separates copying from paraphrase", () => {
    expect(copyRatio(LOGS[0].content, [LOGS[0].content])).toBe(1);
    expect(copyRatio("The team gave up on wireless rooting after the vendor began signing firmware updates.", [LOGS[3].content])).toBe(0);
  });

  it("credits the previous synthesis separately and compares lifecycle", () => {
    const m = measureOutput("Use the OTA channel (planned 2026-10-30).", ["active"], {
      logs: LOGS.map((l) => l.content), status: STATUS, statusTags: ["blocked"], previousSynthesis: CASE.previousSynthesis,
    }, 100);
    expect(m.anchors_unsupported).toEqual(["2026-10-30"]);
    expect(m.anchors_unsupported_incl_prior).toEqual([]);
    expect(m.lifecycle_matches_status).toBe(false);
  });
});

describe("runArm with a fake model", () => {
  const usage = { prompt_tokens: 1000, completion_tokens: 200, cost: 0.002 };
  const fake = (text: string): Chat => async () => ({ choices: [{ message: { content: text } }], usage });

  it("baseline keeps free text and exposes its stale, ungrounded tokens", async () => {
    const out = await runArm(CASE, "baseline", fake(JSON.stringify({
      status_content: "## Phase\nActive.\n## Next Steps\n- Use the OTA channel (planned 2026-10-30).",
      tags: ["active"], cross_references: [],
    })), "m");
    expect(out.ok).toBe(true);
    expect(out.metrics?.anchors_unsupported).toEqual(["2026-10-30"]);
    expect(out.metrics?.lifecycle_matches_status).toBe(false);
    expect(out.cost_usd).toBeCloseTo(0.002);
  });

  it("strict rejects a run with one paraphrased claim but counts the verbatim ones", async () => {
    const out = await runArm(CASE, "strict", fake(JSON.stringify({
      status_content: "x", tags: ["blocked"], cross_references: [],
      claims: [
        { text: "Blocked on physical access.", source_log_ids: [LOGS[2].id] },
        { text: "OTA was retired.", source_log_ids: [LOGS[3].id] },
      ],
    })), "m");
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/^grounding_rejected/);
    expect(out.strict_verbatim_claims).toBe(1);
  });

  it("grounded drops bad claims, keeps the rest and retries unparseable output", async () => {
    let calls = 0;
    const chat: Chat = async () => {
      calls++;
      const content = calls === 1 ? "not json" : JSON.stringify({
        tags: ["blocked"],
        claims: [
          { section: "phase", text: "Blocked on device access.", source_log_ids: ["status"] },
          { section: "next_steps", text: "Ship by 2026-12-01.", source_log_ids: [LOGS[3].id] },
        ],
      });
      return { choices: [{ message: { content } }], usage };
    };
    const out = await runArm(CASE, "grounded", chat, "m");
    expect(out.attempts).toBe(2);
    expect(out.claims_kept).toBe(1);
    expect(out.drop_reasons).toEqual({ anchor_not_in_cited_source: 1 });
    expect(out.output).toBe("## Phase\n- Blocked on device access. [status]");
    expect(out.prompt_tokens).toBe(2000);
  });

  it("summarizes per arm without generated text", async () => {
    const out = await runArm(CASE, "baseline", fake(JSON.stringify({ status_content: "Blocked.", tags: ["blocked"], cross_references: [] })), "m");
    const summary = summarize([out], ["baseline"], { model: "m" });
    expect(summary).toContain("| Runs | 1 |");
    expect(summary).not.toContain("Blocked.");
  });
});

describe("judge", () => {
  it("builds a blind prompt and clamps scores", () => {
    const prompt = buildJudgePrompt("projects/kobo", STATUS, LOGS, "candidate text");
    expect(prompt).toContain("candidate text");
    expect(prompt).not.toMatch(/baseline|grounded|strict/);
    const verdict = parseJudgeResponse('{"unsupported_statements":["a"],"contradicts_status":true,"stale_against_latest_log":false,"usefulness":9,"reads_as_quote_list":"2","notes":"n"}');
    expect(verdict).toMatchObject({ usefulness: 5, reads_as_quote_list: 2, contradicts_status: true });
  });
});
