/**
 * Deterministic, model-free metrics for the MUNIN-465 spike. They apply to
 * every arm, so the free-form baseline is held to the same hard-token check
 * that the grounded arm enforces per claim.
 */

import { countWords, extractAnchors } from "./grounded.js";

const LIFECYCLE_TAGS = ["active", "blocked", "completed", "stopped", "maintenance", "archived"] as const;

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").toLowerCase();
}

/** Hard tokens in `output` that appear in none of `sources`. */
export function unsupportedAnchors(output: string, sources: string[]): { total: number; unsupported: string[] } {
  // Strip server-rendered source suffixes ("[a1b2c3d4, status]") so ids we add are not counted.
  const body = output.replace(/\[[0-9a-f]{8}(?:, (?:[0-9a-f]{8}|status))*\]|\[status(?:, [0-9a-f]{8})*\]/g, "");
  const haystack = sources.map(normalize);
  const anchors = extractAnchors(body);
  const unsupported = anchors.filter((anchor) => !haystack.some((source) => source.includes(normalize(anchor))));
  return { total: anchors.length, unsupported };
}

function shingles(text: string, n: number): string[] {
  const words = normalize(text).replace(/[^\p{L}\p{N}\s.-]/gu, " ").split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i + n <= words.length; i++) out.push(words.slice(i, i + n).join(" "));
  return out;
}

/**
 * Share of the output's 8-word shingles that also occur in the sources. A
 * value near 1 means the output is mostly pasted source text ("a list of
 * quotes"); free paraphrase sits near 0.
 */
export function copyRatio(output: string, sources: string[], n = 8): number {
  const out = shingles(output, n);
  if (out.length === 0) return 0;
  const sourceSet = new Set(sources.flatMap((source) => shingles(source, n)));
  return out.filter((s) => sourceSet.has(s)).length / out.length;
}

export function lifecycleTag(tags: string[]): string | null {
  return tags.find((tag) => (LIFECYCLE_TAGS as readonly string[]).includes(tag)) ?? null;
}

export interface OutputMetrics {
  words: number;
  compression: number;
  anchors_total: number;
  anchors_unsupported: string[];
  /** Same check, but the previous synthesis also counts as a source (what the baseline is allowed to carry forward). */
  anchors_unsupported_incl_prior: string[];
  copy_ratio: number;
  lifecycle_matches_status: boolean | null;
}

export function measureOutput(
  output: string,
  outputTags: string[],
  sources: { logs: string[]; status: string | null; statusTags: string[]; previousSynthesis: string | null },
  sourceWords: number,
): OutputMetrics {
  const all = [...sources.logs, ...(sources.status ? [sources.status] : [])];
  const unsupported = unsupportedAnchors(output, all);
  const inclPrior = sources.previousSynthesis
    ? unsupportedAnchors(output, [...all, sources.previousSynthesis]).unsupported
    : unsupported.unsupported;
  const statusLifecycle = lifecycleTag(sources.statusTags);
  const outLifecycle = lifecycleTag(outputTags);
  return {
    words: countWords(output),
    compression: sourceWords === 0 ? 0 : countWords(output) / sourceWords,
    anchors_total: unsupported.total,
    anchors_unsupported: unsupported.unsupported,
    anchors_unsupported_incl_prior: inclPrior,
    copy_ratio: copyRatio(output, all),
    lifecycle_matches_status: statusLifecycle === null ? null : statusLifecycle === outLifecycle,
  };
}
