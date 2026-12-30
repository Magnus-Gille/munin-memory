import { describe, expect, it } from "vitest";
import type { LexicalQueryResult, SemanticQueryResult } from "../src/db.js";
import { fuseHybridResults } from "../src/internal/hybrid-fusion.js";
import { buildRelaxedLexicalQuery } from "../src/internal/reranker.js";
import type { Entry } from "../src/types.js";

const entry = (id: string, content: string, extra: Partial<Entry> = {}): Entry =>
  ({ id, namespace: "notes", key: id, content, tags: "[]", ...extra }) as Entry;
const lexical = (...entries: Entry[]): LexicalQueryResult[] => entries.map((e, i) => ({ entry: e, score: -1, rank: i + 1 }));
const semantic = (...entries: Entry[]): SemanticQueryResult[] =>
  entries.map((e, i) => ({ entry: e, distance: i / 10, rank: i + 1 }) as SemanticQueryResult);

const query = "Vilken leverantör valde vi för larmet i Malmö?";
const relaxed = buildRelaxedLexicalQuery(query)!;
const full = entry("full", "Efter lång utvärdering: leverantör för larmet i Malmö blev Securitas, som vi valde i mars.");
const shorts = [1, 2, 3].map((n) => entry(`short${n}`, `Malmö möte ${n}.`));

describe("hybrid fusion of relaxed lexical hits (MUNIN-463)", () => {
  // The long note wins the lexical leg, but short notes win the semantic leg.
  const legs = [lexical(full, ...shorts), semantic(...shorts, full)] as const;
  const order = (relaxedQuery?: string | null) => fuseHybridResults(...legs, relaxedQuery).map((r) => r.entry.id);

  it("ranks the note that covers the question above notes sharing one word", () => {
    expect(order()[0]).toBe("short1");
    expect(order(relaxed)[0]).toBe("full");
  });

  it("keeps full credit for strict matches", () => {
    expect(fuseHybridResults(lexical(full), [])[0]!.score).toBeCloseTo(1 / 61);
  });

  it("keeps half lexical credit and weights the other half by IDF-weighted term coverage", () => {
    const rare = entry("rare", "larmet");
    const common = entry("common", "Malmö");
    const scores = new Map(fuseHybridResults(lexical(full, rare, common, ...shorts), [], relaxed)
      .map((r) => [r.entry.id, r.score * (60 + r.lexicalRank!)]));
    expect(scores.get("full")).toBeCloseTo(1);
    expect(scores.get("rare")!).toBeGreaterThan(scores.get("common")!);
    expect(scores.get("common")!).toBeGreaterThan(0.5);
    expect(scores.get("rare")!).toBeLessThan(1);
  });

  it("keeps at least half credit even when a relaxed hit covers zero visible terms alongside matched hits", () => {
    const zero = entry("zero", "unrelated");
    const scores = new Map(fuseHybridResults(lexical(full, zero), [], relaxed)
      .map((r) => [r.entry.id, r.score * (60 + r.lexicalRank!)]));
    expect(scores.get("full")).toBeCloseTo(1);
    expect(scores.get("zero")).toBeCloseTo(0.5);
  });

  it("counts terms in any indexed field and ignores diacritics, as FTS5 does", () => {
    const byFields = entry("fields", "Leverantor", { namespace: "projects/larmet", tags: '["malmo"]' });
    const covered = fuseHybridResults(lexical(byFields), [], '"leverantör" OR "larmet" OR "malmö"')[0]!;
    expect(covered.score).toBeCloseTo(1 / 61);
  });

  it("never drops a hit whose terms it cannot see in the text", () => {
    const result = fuseHybridResults(lexical(entry("odd", "x")), [], '"abc" OR "def"');
    expect(result.map((r) => [r.entry.id, r.score])).toEqual([["odd", 1 / 61]]);
  });
});
