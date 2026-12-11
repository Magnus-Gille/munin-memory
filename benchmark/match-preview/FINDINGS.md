# MUNIN-447 match-preview holdout — findings

Run: GitHub Actions run 48801533963 (2026-12-11), commit f1050df, Node 24, ubuntu-24.04,
embedding model `Xenova/bge-small-en-v1.5` (fp32, CPU), 7 interleaved repeats per case and
preview mode. Reproduce with `npm run benchmark:match-preview -- --require-embeddings`.

## Summary

- **Lexical and hybrid literal hits:** the match-near window shows the evidence wherever the
  target is returned. Hybrid, all 48 cases: evidence visible 14 → 35, follow-up reads 25 → 4.
  Lexical: 12 → 36 of 48, follow-up reads 24 → 0.
- **Semantic paraphrases** (no literal query term in the note): identical to prefix by design
  (2/12 visible in both). The 4 remaining hybrid follow-up reads are all of this kind.
- **No regressions:** result ids and order identical to the prefix run in 48/48 cases in every
  search mode; 0 false anchors (window moved but evidence still hidden); start-position evidence
  stays visible.
- **Cost:** +16 to +22 chars mean response size; p50 latency unchanged within noise (hybrid
  9.33 → 9.40 ms), p95 within run-to-run variation.
- **Not measured:** final-answer quality (no reader test). Not a claim that answers improve.
- **Side observation, out of scope for this ticket:** pure semantic mode with this English
  model misses 27/48 targets in this synthetic corpus, and hybrid ranks the target first in only
  4/12 multiword cases because short distractors sharing one term outrank it. Ranking is
  unchanged by the preview mode.

## Full table

| search | kind | preview | first | evidence visible | follow-up reads | misses | false anchors | ids = prefix | chars | p50 ms | p95 ms |
|---|---|---|---|---|---|---|---|---|---|---|---|
| lexical | single | prefix | 12/12 | 4/12 | 8 | 0 | 0 | 12/12 | 1460 | 1.19 | 1.67 |
| lexical | single | match | 12/12 | 12/12 | 0 | 0 | 0 | 12/12 | 1479 | 1.19 | 1.65 |
| lexical | multiword | prefix | 12/12 | 4/12 | 8 | 0 | 0 | 12/12 | 2010 | 1.33 | 1.55 |
| lexical | multiword | match | 12/12 | 12/12 | 0 | 0 | 0 | 12/12 | 2030 | 1.33 | 1.65 |
| lexical | multi_occurrence | prefix | 12/12 | 4/12 | 8 | 0 | 0 | 12/12 | 3104 | 1.75 | 2.51 |
| lexical | multi_occurrence | match | 12/12 | 12/12 | 0 | 0 | 0 | 12/12 | 3151 | 1.78 | 2.18 |
| lexical | semantic | prefix | 0/12 | 0/12 | 0 | 12 | 0 | 12/12 | 503 | 0.88 | 1.37 |
| lexical | semantic | match | 0/12 | 0/12 | 0 | 12 | 0 | 12/12 | 505 | 0.87 | 3.32 |
| lexical | all | prefix | 36/48 | 12/48 | 24 | 12 | 0 | 48/48 | 1769 | 1.31 | 2.05 |
| lexical | all | match | 36/48 | 36/48 | 0 | 12 | 0 | 48/48 | 1791 | 1.31 | 2.13 |
| semantic | single | prefix | 3/12 | 4/12 | 0 | 8 | 0 | 12/12 | 3226 | 8.27 | 12.33 |
| semantic | single | match | 3/12 | 4/12 | 0 | 8 | 0 | 12/12 | 3226 | 8.23 | 12.21 |
| semantic | multiword | prefix | 3/12 | 4/12 | 1 | 7 | 0 | 12/12 | 2996 | 9.42 | 13.05 |
| semantic | multiword | match | 3/12 | 5/12 | 0 | 7 | 0 | 12/12 | 2999 | 9.43 | 13.76 |
| semantic | multi_occurrence | prefix | 4/12 | 4/12 | 2 | 6 | 0 | 12/12 | 3221 | 8.74 | 12.32 |
| semantic | multi_occurrence | match | 4/12 | 6/12 | 0 | 6 | 0 | 12/12 | 3237 | 8.96 | 12.6 |
| semantic | semantic | prefix | 5/12 | 2/12 | 4 | 6 | 0 | 12/12 | 3160 | 8.09 | 11.01 |
| semantic | semantic | match | 5/12 | 2/12 | 4 | 6 | 0 | 12/12 | 3160 | 8.13 | 11.08 |
| semantic | all | prefix | 15/48 | 14/48 | 7 | 27 | 0 | 48/48 | 3151 | 8.74 | 12.38 |
| semantic | all | match | 15/48 | 17/48 | 4 | 27 | 0 | 48/48 | 3156 | 8.75 | 12.32 |
| hybrid | single | prefix | 12/12 | 4/12 | 8 | 0 | 0 | 12/12 | 3526 | 8.85 | 10.18 |
| hybrid | single | match | 12/12 | 12/12 | 0 | 0 | 0 | 12/12 | 3545 | 8.87 | 12.79 |
| hybrid | multiword | prefix | 4/12 | 4/12 | 8 | 0 | 0 | 12/12 | 3053 | 10.08 | 12.15 |
| hybrid | multiword | match | 4/12 | 12/12 | 0 | 0 | 0 | 12/12 | 3073 | 10.14 | 13.26 |
| hybrid | multi_occurrence | prefix | 8/12 | 4/12 | 5 | 3 | 0 | 12/12 | 3416 | 9.58 | 12.55 |
| hybrid | multi_occurrence | match | 8/12 | 9/12 | 0 | 3 | 0 | 12/12 | 3441 | 9.54 | 13.17 |
| hybrid | semantic | prefix | 4/12 | 2/12 | 4 | 6 | 0 | 12/12 | 3453 | 8.6 | 11.32 |
| hybrid | semantic | match | 4/12 | 2/12 | 4 | 6 | 0 | 12/12 | 3455 | 8.58 | 11.9 |
| hybrid | all | prefix | 28/48 | 14/48 | 25 | 9 | 0 | 48/48 | 3362 | 9.33 | 11.96 |
| hybrid | all | match | 28/48 | 35/48 | 4 | 9 | 0 | 48/48 | 3378 | 9.4 | 13 |
