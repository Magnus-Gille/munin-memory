# Grounded background synthesis spike (MUNIN-465)

Question: can the background consolidation worker's model write a synthesis
whose claims are tied to source logs, with hard facts copied word for word,
without the output collapsing into a list of quotes like the strict manual
`memory_consolidate` contract (MUNIN-270)?

Three arms run on the same inputs (status, previous synthesis, last N logs),
built by the production `buildSynthesisPrompt` so fencing and truncation match:

| Arm | Contract |
|---|---|
| `baseline` | Today's worker prompt: free-form markdown, 200–800 words. |
| `strict` | MUNIN-270: every claim is a verbatim excerpt; one bad claim rejects the run. |
| `grounded` | `grounded.ts`: paraphrased claims per section with `source_log_ids`; every hard token (date, time, version, number, hash, ticket/PR id, UUID, path, backticked text) must appear in a cited source; decisions carry a verbatim quote; failing claims are dropped; size is relative to the window; the server renders the markdown. |

Metrics (`metrics.ts`) are deterministic and apply to every arm: hard tokens
not found in the window logs or status (and, separately, not in the previous
synthesis either), 8-gram copy ratio, output/source words, and whether the
lifecycle tag matches the status. An optional blind LLM judge (`judge.ts`)
counts unsupported statements and scores usefulness and "reads as a quote
list".

```bash
OPENROUTER_API_KEY=... npx tsx benchmark/grounded-synthesis/run.ts \
  --db benchmark/fixtures/memory-snapshot-YYYY-MM-DD.db \
  --limit 20 --judge-model <openrouter model id>
```

The snapshot holds personal memory. The runner only reads `public` and
`internal` entries, matching the worker's classification ceiling, and writes
generated text only to the git-ignored `out/` directory; `summary.md` holds
aggregates only. Nothing here changes production behavior.
