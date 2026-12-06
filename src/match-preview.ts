/**
 * Match-near previews for `memory_query` (MUNIN-447).
 *
 * The default preview is the first 500 UTF-16 units of an entry. When the
 * query term sits deeper in the entry, the caller sees the right entry ranked
 * first but not the text that matched. This module picks a window of the same
 * length around the best exact occurrence of the query terms instead.
 *
 * Opt-in only (`MUNIN_QUERY_PREVIEW=match`). It never changes which entries are
 * returned, their order, or how much content is shown: only where the window
 * starts. When no query term occurs literally (stemmed lexical hits, semantic
 * hits) or the match already fits in the prefix, it returns null and the caller
 * keeps the prefix preview.
 */

export const DEFAULT_PREVIEW_CHARS = 500;
/** How far before the anchor the window starts, so the sentence lead-in is kept. */
const LEAD_IN = 220;
/** Span after an anchor in which other query terms count toward its score. */
const SCORE_SPAN = 280;
const MIN_TERM_LENGTH = 3;
const MAX_TERMS = 16;
const MAX_OCCURRENCES_PER_TERM = 64;

// Very common short words in the two languages Munin is used in. Matching them
// would anchor the window on noise rather than on what the caller searched for.
const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "what", "when",
  "which", "who", "how", "why", "not", "but", "has", "have", "had", "its", "our", "you", "your",
  "och", "att", "det", "som", "för", "med", "den", "till", "inte", "har", "var", "vad", "när",
  "hur", "vem", "ska", "kan", "från", "eller", "men", "ett", "en", "om", "vid", "efter",
]);

export function queryPreviewMode(): "prefix" | "match" {
  return process.env.MUNIN_QUERY_PREVIEW?.trim().toLowerCase() === "match" ? "match" : "prefix";
}

/** Distinct, lowercased query terms worth anchoring on, longest first. */
export function extractQueryTerms(queryLower: string): string[] {
  const terms = new Set<string>();
  for (const raw of queryLower.split(/[^\p{L}\p{N}_-]+/u)) {
    const term = raw.replace(/^[-_]+|[-_]+$/g, "");
    if (term.length < MIN_TERM_LENGTH || STOP_WORDS.has(term)) continue;
    terms.add(term);
    if (terms.size >= MAX_TERMS) break;
  }
  return [...terms].sort((a, b) => b.length - a.length);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Move `start` forward off a low surrogate and to the next word start when one is near. */
function alignStart(content: string, start: number, anchor: number): number {
  if (start <= 0) return 0;
  let s = start;
  if (isLowSurrogate(content.charCodeAt(s))) s += 1;
  // Prefer a clean word boundary, but never move past the anchor.
  const limit = Math.min(anchor, s + 24);
  for (let i = s; i < limit; i++) {
    if (/\s/.test(content[i])) return i + 1;
  }
  return s;
}

/** Keep `end` from splitting a surrogate pair. */
function alignEnd(content: string, end: number): number {
  if (end >= content.length) return content.length;
  return isHighSurrogate(content.charCodeAt(end - 1)) ? end - 1 : end;
}

export interface MatchPreview {
  text: string;
  /** UTF-16 offset in the stored content where the shown window starts. */
  offset: number;
}

/**
 * A preview window around the best literal match of the query, or null when
 * the prefix preview should be used (no literal match, short content, or the
 * match already sits comfortably inside the prefix).
 */
export function matchPreview(
  content: string,
  queryLower: string,
  maxLen: number = DEFAULT_PREVIEW_CHARS,
): MatchPreview | null {
  if (content.length <= maxLen) return null;
  const terms = extractQueryTerms(queryLower);
  if (terms.length === 0) return null;

  const haystack = content.toLowerCase();
  // toLowerCase can change length for a few code points (e.g. "İ"); offsets
  // would then drift, so fall back to the prefix rather than mis-cut.
  if (haystack.length !== content.length) return null;

  const occurrences: Array<{ pos: number; term: string }> = [];
  for (const term of terms) {
    let from = 0;
    let found = 0;
    while (found < MAX_OCCURRENCES_PER_TERM) {
      const pos = haystack.indexOf(term, from);
      if (pos === -1) break;
      occurrences.push({ pos, term });
      found += 1;
      from = pos + term.length;
    }
  }
  if (occurrences.length === 0) return null;
  occurrences.sort((a, b) => a.pos - b.pos);

  // Score each occurrence by the total length of distinct terms that start
  // within SCORE_SPAN of it. Longer (rarer) terms weigh more; ties go to the
  // earliest occurrence.
  let best = occurrences[0];
  let bestScore = -1;
  for (let i = 0; i < occurrences.length; i++) {
    const anchor = occurrences[i];
    const seen = new Set<string>();
    let score = 0;
    for (let j = i; j < occurrences.length && occurrences[j].pos <= anchor.pos + SCORE_SPAN; j++) {
      const t = occurrences[j].term;
      if (seen.has(t)) continue;
      seen.add(t);
      score += t.length;
    }
    if (score > bestScore) {
      bestScore = score;
      best = anchor;
    }
  }

  // The prefix already shows the whole match with room after it: keep it.
  const termLen = best.term.length;
  if (best.pos + Math.max(SCORE_SPAN, termLen) <= maxLen) return null;

  // Reserve room for the whole matched term (plus one unit so end alignment
  // can't clip it) before adding lead-in. A term longer than the budget is
  // shown from its start and cut at the budget.
  const leadIn = Math.max(0, Math.min(LEAD_IN, maxLen - termLen - 1));
  let start = Math.max(0, best.pos - leadIn);
  if (start + maxLen > content.length) start = Math.max(0, content.length - maxLen);
  start = alignStart(content, start, best.pos);
  if (start === 0) return null;
  const end = alignEnd(content, Math.min(content.length, start + maxLen));
  const body = content.slice(start, end);
  return {
    text: `...${body}${end < content.length ? "..." : ""}`,
    offset: start,
  };
}
