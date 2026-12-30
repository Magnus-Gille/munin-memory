import type { Entry } from "../types.js";
import type { LexicalQueryResult, SemanticQueryResult, HybridQueryResult } from "../db.js";
import { compareHybridResults } from "./retrieval-shared.js";

/** Lower-case and strip diacritics, as the FTS5 tokenizer does (`remove_diacritics 2`). */
function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
}

/**
 * How much of a relaxed query each lexical hit covers, in [0, 1], with every
 * term weighted by its rarity among the hits (MUNIN-463).
 *
 * A relaxed query matches ANY of its terms, and its hits get the same rank-based
 * credit as a strict match would. A short note sharing one common word could
 * therefore tie with, and beat, the note that holds every word. Terms count when
 * they occur anywhere in an indexed field, so "databas" also counts in "databasen".
 */
function relaxedTermCoverage(hits: LexicalQueryResult[], relaxedQuery: string): Map<string, number> {
  const terms = relaxedQuery.split(" OR ").map((term) => fold(term.replaceAll('"', "")));
  const matched = hits.map(({ entry }) => {
    const text = fold(`${entry.content}\n${entry.namespace}\n${entry.key ?? ""}\n${entry.tags}`);
    return terms.map((term) => text.includes(term));
  });
  const weights = terms.map((_, index) => {
    const frequency = matched.filter((row) => row[index]).length;
    return frequency === 0 ? 0 : Math.log(1 + hits.length / frequency);
  });
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return new Map(hits.map(({ entry }, row) => [
    entry.id,
    total === 0 ? 1 : weights.reduce((sum, weight, index) => sum + (matched[row]![index] ? weight : 0), 0) / total,
  ]));
}

/**
 * Shared fusion of already-bounded retrieval legs for production and benchmarks.
 * Pass `relaxedQuery` (from `buildRelaxedLexicalQuery`) only when the lexical leg
 * came from it; strict matches hold every term and keep full credit.
 *
 * For relaxed hits, half of the lexical RRF credit is kept unconditionally and
 * the other half scales with IDF-weighted term coverage (`0.5 + 0.5 * c`,
 * MUNIN-463).
 */
export function fuseHybridResults(
  ftsResults: LexicalQueryResult[],
  semanticResults: SemanticQueryResult[],
  relaxedQuery?: string | null,
): HybridQueryResult[] {
  const coverage = relaxedQuery ? relaxedTermCoverage(ftsResults, relaxedQuery) : null;
  const lexicalById = new Map(ftsResults.map((result) => [result.entry.id, result] as const));
  const semanticById = new Map(semanticResults.map((result) => [result.entry.id, result] as const));
  const entryMap = new Map<string, Entry>();
  for (const result of ftsResults) entryMap.set(result.entry.id, result.entry);
  for (const result of semanticResults) entryMap.set(result.entry.id, result.entry);

  const allIds = new Set<string>([...lexicalById.keys(), ...semanticById.keys()]);
  const k = 60;
  const scored: HybridQueryResult[] = [];

  for (const id of allIds) {
    const lexical = lexicalById.get(id);
    const semantic = semanticById.get(id);
    let score = 0;
    if (lexical) {
      const lexicalWeight = coverage ? 0.5 + 0.5 * (coverage.get(id) ?? 1) : 1;
      score += lexicalWeight / (k + lexical.rank);
    }
    if (semantic) score += 1 / (k + semantic.rank);
    scored.push({
      entry: entryMap.get(id)!,
      score,
      lexicalRank: lexical?.rank,
      lexicalScore: lexical?.score,
      semanticRank: semantic?.rank,
      semanticDistance: semantic?.distance,
    });
  }

  scored.sort(compareHybridResults);
  return scored;
}
