/**
 * MUNIN-463: why do short notes with one query term outrank the long note that
 * holds them all in hybrid mode, and does a fix hold on a second corpus?
 *
 * Retrieves both legs once per query exactly as memory_query does (500-row legs,
 * strict lexical first, then the relaxed OR query), then replays fusion variants
 * over the same candidates and applies the production rerank. Two corpora:
 *   holdout  the synthetic Swedish/English MUNIN-447 notes (long notes, short distractors)
 *   locomo   LoCoMo questions over sessions or dialog turns (English, human-written)
 *
 * Variants change one thing each:
 *   rrf          current behaviour: 1/(60+lexical rank) + 1/(60+semantic rank)
 *   lex2, lex3   lexical leg weighted 2x or 3x
 *   coverage     lexical leg scaled by the share of relaxed query terms in the entry
 *   coverage-idf as coverage, each term weighted by its rarity among the candidates
 *   token-idf    as coverage-idf, but a term counts only as a whole word, as in FTS5
 *   damp-idf, damp-token-idf  as above, but every hit keeps half of its credit
 * each with the plain query embedding and with BGE's documented query instruction.
 *
 *   npx tsx benchmark/fusion-probe/probe.ts [--locomo locomo10.json]
 *        [--granularity session|dialog] [--output report.json]
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import {
  initDatabase,
  queryEntriesLexicalScored,
  queryEntriesSemanticScored,
  vecLoaded,
  writeState,
  type HybridQueryResult,
  type LexicalQueryResult,
  type SemanticQueryResult,
} from "../../src/db.js";
import {
  embeddingToBuffer,
  generateEmbedding,
  getActiveEmbeddingIdentity,
  getActiveEmbeddingModel,
  initEmbeddings,
} from "../../src/embeddings.js";
import { withQueryProbeLimit } from "../../src/internal/query-probe.js";
import { buildRelaxedLexicalQuery } from "../../src/internal/reranker.js";
import { compareHybridResults } from "../../src/internal/retrieval-shared.js";
import { populateCorpusEmbeddings } from "../adapters/shared.js";
import { buildLocomoArtifacts, type LocomoGranularity } from "../adapters/locomo/build.js";
import { distractors, lexicalCases, semanticCases } from "../match-preview/corpus.js";
import { applyProductionReranker, loadQueries } from "../runner.js";
import { scoreQuery } from "../scorer.js";

const LEG_LIMIT = 500;
const RRF_K = 60;
const HOLDOUT_NAMESPACE = "benchmark/match-preview-holdout";
const BGE_QUERY_INSTRUCTION = "Represent this sentence for searching relevant passages: ";

interface ProbeQuery { id: string; group: string; query: string; expected: string[]; namespace: string }
interface Legs { lexical: LexicalQueryResult[]; semantic: SemanticQueryResult[]; relaxedTerms: string[] | null }
type LexicalWeight = (legs: Legs) => (entryId: string) => number;

const constant = (weight: number): LexicalWeight => () => () => weight;

const words = (text: string): string[] => text.normalize("NFD").replace(/\p{M}+/gu, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);

function coverage(idf: boolean, wholeWords = false, floor = 0): LexicalWeight {
  return ({ lexical, relaxedTerms }) => {
    // A strict match holds every term already, so its weight is 1.
    if (!relaxedTerms) return () => 1;
    const contents = new Map(lexical.map((r) => {
      const content = r.entry.content.toLowerCase();
      const present = wholeWords ? new Set(words(content)) : null;
      return [r.entry.id, (term: string) => present ? words(term).every((word) => present.has(word)) : content.includes(term)];
    }));
    const weights = new Map(relaxedTerms.map((term) => {
      const df = [...contents.values()].filter((has) => has(term)).length;
      return [term, df === 0 ? 0 : idf ? Math.log(1 + contents.size / df) : 1];
    }));
    const total = [...weights.values()].reduce((a, b) => a + b, 0) || 1;
    return (id) => {
      const has = contents.get(id)!;
      return floor + (1 - floor) * [...weights].reduce((sum, [term, w]) => sum + (has(term) ? w : 0), 0) / total;
    };
  };
}

const VARIANTS: Record<string, LexicalWeight> = {
  rrf: constant(1),
  lex2: constant(2),
  lex3: constant(3),
  coverage: coverage(false),
  "coverage-idf": coverage(true),
  "token-idf": coverage(true, true),
  "damp-idf": coverage(true, false, 0.5),
  "damp-token-idf": coverage(true, true, 0.5),
};

function fuse(legs: Legs, weightFor: LexicalWeight): HybridQueryResult[] {
  const weight = weightFor(legs);
  const byId = new Map<string, HybridQueryResult>();
  for (const r of legs.lexical) {
    byId.set(r.entry.id, { entry: r.entry, score: weight(r.entry.id) / (RRF_K + r.rank), lexicalRank: r.rank });
  }
  for (const r of legs.semantic) {
    const existing = byId.get(r.entry.id) ?? { entry: r.entry, score: 0 };
    byId.set(r.entry.id, { ...existing, score: existing.score + 1 / (RRF_K + r.rank), semanticRank: r.rank });
  }
  return [...byId.values()].sort(compareHybridResults).slice(0, LEG_LIMIT);
}

async function fetchLegs(db: Database.Database, q: ProbeQuery, instruction: string): Promise<Legs> {
  const base = { namespace: q.namespace, limit: LEG_LIMIT + 1 };
  let lexical = queryEntriesLexicalScored(db, withQueryProbeLimit({ ...base, query: q.query }));
  let relaxedTerms: string[] | null = null;
  const relaxed = buildRelaxedLexicalQuery(q.query);
  if (lexical.length === 0 && relaxed) {
    lexical = queryEntriesLexicalScored(db, withQueryProbeLimit({ ...base, query: relaxed, rawFts5: true }));
    relaxedTerms = relaxed.split(" OR ").map((term) => term.slice(1, -1).toLowerCase());
  }
  const embedding = await generateEmbedding(instruction + q.query);
  if (!embedding) throw new Error(`query embedding failed for ${q.id}`);
  const semantic = queryEntriesSemanticScored(db, withQueryProbeLimit({
    ...base,
    queryEmbedding: embeddingToBuffer(embedding),
    queryEmbeddingModel: getActiveEmbeddingModel(),
    queryEmbeddingIdentity: getActiveEmbeddingIdentity() ?? "unavailable",
  }));
  return { lexical: lexical.slice(0, LEG_LIMIT), semantic: semantic.slice(0, LEG_LIMIT), relaxedTerms };
}

async function buildHoldout(path: string): Promise<ProbeQuery[]> {
  const db = initDatabase(path);
  const ids = new Map<string, string>();
  const cases = [...lexicalCases(), ...semanticCases()];
  for (const row of [...cases, ...distractors()]) {
    ids.set(row.key, writeState(db, HOLDOUT_NAMESPACE, row.key, row.content, []).id!);
  }
  db.close();
  return cases.map((c) => ({ id: c.key, group: c.kind, query: c.query, expected: [ids.get(c.key)!], namespace: HOLDOUT_NAMESPACE }));
}

function buildLocomo(dir: string, inputPath: string, granularity: LocomoGranularity): ProbeQuery[] {
  const queryPath = join(dir, "locomo.jsonl");
  buildLocomoArtifacts({
    granularity, searchMode: "hybrid", inputPath, dbPath: join(dir, "locomo.db"), queryPath,
    provenancePath: join(dir, "locomo.provenance.json"),
  });
  const namespace = `benchmarks/locomo/${granularity}s`;
  return loadQueries(queryPath).map((q) => ({ id: q.id, group: q.category, query: q.query, expected: q.expected_ids ?? [], namespace }));
}

interface Row { id: string; group: string; metrics: Record<string, { r1: number; r5: number; mrr: number; ndcg5: number }>; legs: Record<string, unknown> }

async function probe(name: string, dbPath: string, queries: ProbeQuery[]): Promise<Row[]> {
  await populateCorpusEmbeddings(dbPath);
  const db = initDatabase(dbPath);
  const rows: Row[] = [];
  for (const q of queries) {
    const row: Row = { id: q.id, group: q.group, metrics: {}, legs: {} };
    for (const [embedding, instruction] of [["plain", ""], ["instr", BGE_QUERY_INSTRUCTION]] as const) {
      const legs = await fetchLegs(db, q, instruction);
      const first = (leg: Array<{ entry: { id: string }; rank: number }>) => leg.find((r) => q.expected.includes(r.entry.id))?.rank ?? null;
      row.legs[embedding] = {
        relaxed: legs.relaxedTerms !== null, gold_lexical_rank: first(legs.lexical), gold_semantic_rank: first(legs.semantic),
        top_semantic_chars: legs.semantic[0]?.entry.content.length ?? null,
      };
      for (const [variant, weight] of Object.entries(VARIANTS)) {
        const ranked = applyProductionReranker(db, fuse(legs, weight).map((r) => r.entry), { query: q.query, namespace: q.namespace }, 20).map((e) => e.id);
        const s = scoreQuery({ resultIds: ranked, expectedIds: q.expected });
        row.metrics[`${embedding}/${variant}`] = { r1: s.recallAt1, r5: s.recallAt5, mrr: s.mrr, ndcg5: s.ndcgAt5 };
      }
    }
    rows.push(row);
  }
  db.close();

  const mean = (subset: Row[], key: string, metric: "r1" | "r5" | "mrr" | "ndcg5") =>
    (subset.reduce((sum, r) => sum + r.metrics[key][metric], 0) / subset.length).toFixed(4);
  const keys = Object.keys(rows[0].metrics);
  console.log(`\n### ${name} (${rows.length} queries; MRR won/lost is per query against plain/rrf)\n`);
  console.log("| variant | R@1 | R@5 | MRR | NDCG@5 | won | lost |\n|---|---|---|---|---|---|---|");
  for (const key of keys) {
    const won = rows.filter((r) => r.metrics[key].mrr > r.metrics["plain/rrf"].mrr).length;
    const lost = rows.filter((r) => r.metrics[key].mrr < r.metrics["plain/rrf"].mrr).length;
    console.log(`| ${key} | ${mean(rows, key, "r1")} | ${mean(rows, key, "r5")} | ${mean(rows, key, "mrr")} | ${mean(rows, key, "ndcg5")} | ${won} | ${lost} |`);
  }
  const groups = [...new Set(rows.map((r) => r.group))].sort();
  console.log(`\n| MRR by group | ${groups.join(" | ")} |\n|---|${groups.map(() => "---|").join("")}`);
  for (const key of keys) console.log(`| ${key} | ${groups.map((g) => mean(rows.filter((r) => r.group === g), key, "mrr")).join(" | ")} |`);
  return rows;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const arg = (name: string) => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };
  const granularity = (arg("--granularity") ?? "session") as LocomoGranularity;
  if (granularity !== "session" && granularity !== "dialog") throw new Error("--granularity must be session or dialog");
  const dir = mkdtempSync(join(tmpdir(), "munin-fusion-probe-"));
  try {
    const holdoutPath = join(dir, "holdout.db");
    const holdout = await buildHoldout(holdoutPath);
    if (!vecLoaded() || !(await initEmbeddings())) throw new Error("the embedding model is unavailable");
    const report: Record<string, unknown> = {
      ticket: "MUNIN-463", generated_at: new Date().toISOString(), model: getActiveEmbeddingModel(), identity: getActiveEmbeddingIdentity(),
      holdout: await probe("holdout", holdoutPath, holdout),
    };
    const locomoPath = arg("--locomo");
    if (locomoPath) {
      const queries = buildLocomo(dir, locomoPath, granularity);
      report[`locomo_${granularity}`] = await probe(`LoCoMo ${granularity}`, join(dir, "locomo.db"), queries);
    }
    const output = arg("--output");
    if (output) writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
