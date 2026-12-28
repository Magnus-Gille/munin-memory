/**
 * MUNIN-447 holdout: does `MUNIN_QUERY_PREVIEW=match` show the evidence that
 * the prefix preview hides, on cases the unit fixture never saw?
 *
 * Paired, same database, same queries; only the preview mode differs. Cases:
 *   single           one invented term, once, in the decision sentence
 *   multiword        two invented terms, both in the decision sentence, query in
 *                    natural language with stop words
 *   multi_occurrence term A mentioned alone elsewhere, and again with term B in
 *                    the decision sentence (does the scorer pick the right spot?)
 *   semantic         paraphrased query that shares no literal term with the note
 * Each kind: 12 notes, Swedish/English alternating, 4 per evidence position
 * (start / middle ~1,300 chars / end ~2,600 chars), plus 12 short distractors.
 *
 * Search modes: lexical always; semantic and hybrid when the embedding model
 * loads (`--require-embeddings` makes a missing model an error).
 *
 * Reported per search mode x preview mode x kind: target ranked first, evidence
 * marker fully visible in the target's preview, follow-up reads needed (target
 * returned but marker not visible), misses (target not returned), false anchors
 * (window moved but marker still not visible), response size, p50/p95 handler
 * latency over interleaved repeats, and whether ids/order matched the prefix run.
 *
 *   npx tsx benchmark/match-preview/holdout.ts [--repeats 7] [--output report.json]
 *        [--require-embeddings]
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { initDatabase, storeEmbedding, vecLoaded, writeState } from "../../src/db.js";
import {
  embeddingToBuffer,
  generateEmbedding,
  getActiveEmbeddingIdentity,
  getActiveEmbeddingModel,
  initEmbeddings,
} from "../../src/embeddings.js";
import { extractQueryTerms } from "../../src/match-preview.js";
import { registerTools } from "../../src/tools.js";
import { distractors, lexicalCases, semanticCases, type Case, type Kind } from "./corpus.js";

type SearchMode = "lexical" | "semantic" | "hybrid";
type PreviewMode = "prefix" | "match";

const NAMESPACE = "benchmark/match-preview-holdout";

/** Query terms that occur literally in the note, using matchPreview's own term rules. */
function literalOverlap(c: Case): string[] {
  const hay = c.content.toLowerCase();
  return extractQueryTerms(c.query.toLowerCase()).filter((t) => hay.includes(t));
}

interface Hit { key: string; id: string; preview: string; offset?: number }
interface Observation { ids: string[]; hits: Hit[]; chars: number; ms: number; actualMode?: string }

type Handler = (req: unknown) => Promise<{ content: Array<{ text: string }> }>;

async function runQuery(handler: Handler, query: string, mode: SearchMode, preview: PreviewMode): Promise<Observation> {
  process.env.MUNIN_QUERY_PREVIEW = preview;
  const t0 = performance.now();
  const resp = await handler({
    method: "tools/call",
    params: { name: "memory_query", arguments: { query, search_mode: mode, namespace: NAMESPACE, limit: 3 } },
  });
  const ms = performance.now() - t0;
  const text = resp.content[0].text;
  const body = JSON.parse(text) as {
    results?: Array<{ id: string; key: string; content_preview: string; content_preview_offset?: number }>;
    search_mode_actual?: string;
  };
  const hits = (body.results ?? []).map((r) => ({ key: r.key, id: r.id, preview: r.content_preview, offset: r.content_preview_offset }));
  return { ids: hits.map((h) => h.id), hits, chars: text.length, ms, actualMode: body.search_mode_actual };
}

function quantile(values: number[], q: number): number {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1));
  return Math.round(s[idx] * 100) / 100;
}

interface CellStats {
  cases: number;
  target_first: number;
  evidence_visible: number;
  follow_up_reads: number;
  misses: number;
  false_anchors: number;
  windows_moved: number;
  ids_match_prefix: number;
  response_chars_mean: number;
  latency_ms_p50: number;
  latency_ms_p95: number;
}

function parseArgs(argv: string[]) {
  const opts = { repeats: 7, output: undefined as string | undefined, requireEmbeddings: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--repeats") opts.repeats = Math.max(1, Number(argv[++i]) || 7);
    else if (argv[i] === "--output") opts.output = argv[++i];
    else if (argv[i] === "--require-embeddings") opts.requireEmbeddings = true;
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return opts;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const dir = mkdtempSync(join(tmpdir(), "munin-match-holdout-"));
  try {
    const db = initDatabase(join(dir, "holdout.db"));
    const embeddings = vecLoaded() && (await initEmbeddings());
    if (!embeddings && opts.requireEmbeddings) throw new Error("embedding model unavailable and --require-embeddings was set");

    const cases = [...lexicalCases(), ...semanticCases()];
    const rows = [...cases.map((c) => ({ key: c.key, content: c.content })), ...distractors()];
    for (const r of rows) {
      const res = writeState(db, NAMESPACE, r.key, r.content, []);
      if (embeddings && res.id) {
        const vec = await generateEmbedding(r.content);
        if (!vec) throw new Error(`embedding failed for ${r.key}`);
        storeEmbedding(db, res.id, embeddingToBuffer(vec), getActiveEmbeddingModel(), getActiveEmbeddingIdentity() ?? undefined);
      }
    }

    const server = new Server({ name: "holdout", version: "0" }, { capabilities: { tools: {} } });
    registerTools(server, db, "match-preview-holdout");
    const handler = (server as unknown as { _requestHandlers: Map<string, Handler> })._requestHandlers.get("tools/call")!;

    const modes: SearchMode[] = embeddings ? ["lexical", "semantic", "hybrid"] : ["lexical"];
    const previews: PreviewMode[] = ["prefix", "match"];
    // Warm up caches and the query-embedding path once per mode.
    for (const m of modes) await runQuery(handler, cases[0].query, m, "prefix");

    const obs = new Map<string, { first: Observation; ms: number[]; chars: number[] }>();
    for (const c of cases) {
      for (const m of modes) {
        for (let r = 0; r < opts.repeats; r++) {
          // Alternate which preview mode goes first so neither always runs warm.
          const order = r % 2 === 0 ? previews : [...previews].reverse();
          for (const p of order) {
            const o = await runQuery(handler, c.query, m, p);
            const k = `${c.key}|${m}|${p}`;
            const cur = obs.get(k);
            if (cur) { cur.ms.push(o.ms); cur.chars.push(o.chars); }
            else obs.set(k, { first: o, ms: [o.ms], chars: [o.chars] });
          }
        }
      }
    }

    const kinds: Kind[] = ["single", "multiword", "multi_occurrence", "semantic"];
    const cells: Record<string, Record<string, Record<string, CellStats>>> = {};
    const perCase: Array<Record<string, unknown>> = [];
    for (const m of modes) {
      cells[m] = {};
      for (const p of previews) {
        cells[m][p] = {};
        for (const kind of [...kinds, "all" as const]) {
          const subset = cases.filter((c) => kind === "all" || c.kind === kind);
          const s: CellStats = {
            cases: subset.length, target_first: 0, evidence_visible: 0, follow_up_reads: 0, misses: 0,
            false_anchors: 0, windows_moved: 0, ids_match_prefix: 0, response_chars_mean: 0,
            latency_ms_p50: 0, latency_ms_p95: 0,
          };
          const ms: number[] = [];
          let chars = 0;
          for (const c of subset) {
            const o = obs.get(`${c.key}|${m}|${p}`)!;
            const ctl = obs.get(`${c.key}|${m}|prefix`)!;
            const hit = o.first.hits.find((h) => h.key === c.key);
            if (o.first.hits[0]?.key === c.key) s.target_first++;
            if (!hit) s.misses++;
            else if (hit.preview.includes(c.marker)) s.evidence_visible++;
            else s.follow_up_reads++;
            if (hit?.offset !== undefined) {
              s.windows_moved++;
              if (!hit.preview.includes(c.marker)) s.false_anchors++;
            }
            if (JSON.stringify(o.first.ids) === JSON.stringify(ctl.first.ids)) s.ids_match_prefix++;
            ms.push(...o.ms);
            chars += o.chars.reduce((a, b) => a + b, 0) / o.chars.length;
            if (kind === "all") {
              perCase.push({
                key: c.key, kind: c.kind, lang: c.lang, position: c.position, search_mode: m, preview: p,
                actual_mode: o.first.actualMode, rank: hit ? o.first.hits.indexOf(hit) + 1 : null,
                evidence_visible: hit ? hit.preview.includes(c.marker) : false, offset: hit?.offset ?? null,
              });
            }
          }
          s.response_chars_mean = Math.round(chars / Math.max(1, subset.length));
          s.latency_ms_p50 = quantile(ms, 0.5);
          s.latency_ms_p95 = quantile(ms, 0.95);
          cells[m][p][kind] = s;
        }
      }
    }

    const semanticOverlap = semanticCases().map((c) => ({ key: c.key, overlap: literalOverlap(c) })).filter((x) => x.overlap.length > 0);
    const report = {
      ticket: "MUNIN-447",
      generated_at: new Date().toISOString(),
      node: process.version,
      embeddings: embeddings ? { model: getActiveEmbeddingModel(), identity: getActiveEmbeddingIdentity() } : null,
      repeats: opts.repeats,
      search_modes: modes,
      semantic_literal_overlap: semanticOverlap,
      cells,
      per_case: perCase,
    };

    console.log(`MUNIN-447 match-preview holdout (repeats=${opts.repeats}, embeddings=${embeddings ? getActiveEmbeddingModel() : "unavailable"})`);
    if (semanticOverlap.length > 0) console.log(`semantic cases with literal overlap: ${JSON.stringify(semanticOverlap)}`);
    console.log("| search | kind | preview | first | evidence visible | follow-up reads | misses | false anchors | ids = prefix | chars | p50 ms | p95 ms |");
    console.log("|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const m of modes) {
      for (const kind of [...kinds, "all"]) {
        for (const p of previews) {
          const s = cells[m][p][kind];
          console.log(`| ${m} | ${kind} | ${p} | ${s.target_first}/${s.cases} | ${s.evidence_visible}/${s.cases} | ${s.follow_up_reads} | ${s.misses} | ${s.false_anchors} | ${s.ids_match_prefix}/${s.cases} | ${s.response_chars_mean} | ${s.latency_ms_p50} | ${s.latency_ms_p95} |`);
        }
      }
    }
    if (opts.output) writeFileSync(opts.output, `${JSON.stringify(report, null, 2)}\n`);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
