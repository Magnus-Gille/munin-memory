# Changelog

All notable changes to Munin Memory are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
While this project is pre-1.0, any release may contain breaking changes — the
changelog is the canonical record of what moved.

## [Unreleased]

### Removed

- **Breaking (pre-1.0):** Removed 9 unused MCP tools from the server tool surface and
  stdio bridge (`memory_insights`, `memory_retrieval_feedback`, `memory_handoff`,
  `memory_narrative`, `memory_commitments`, `memory_patterns`, `memory_extract`,
  `memory_review`, and `memory_consolidate`; MUNIN-488). Production has run the 8-tool
  core profile since 2026-11-14 and 90-day call statistics showed 0–1 calls across all
  nine tools.

### Changed

- Hybrid fusion of relaxed lexical hits (`OR` fallback) now keeps half of the lexical
  RRF credit unconditionally and weights the other half by IDF-weighted query-term
  coverage (`0.5 + 0.5 * c`, MUNIN-463). Strict lexical matches retain full credit.
  Short notes sharing one common term no longer outrank notes covering the whole
  question, improving Swedish/English holdout MRR (0.717 → 0.851), LoCoMo sessions
  MRR (0.611 → 0.682), and LongMemEval-S all-gold packed evidence (297 → 303/500,
  +17 gained / −11 lost; reviewed baseline updated).

### Added

- `munin-admin testing purge [testing/<name>] [--confirm]` deletes state entries and logs
  below `testing/`, so user tests can be cleaned up without turning on
  `MUNIN_ALLOW_NAMESPACE_DELETE` (MUNIN-279). It lists first and deletes only with
  `--confirm`. No MCP tool exposes it, and logs elsewhere stay append-only. Cross-references
  and consolidation state of a purged namespace go too, and the command exits 1 if it had to
  leave a namespace behind.

- Memory self-test (MUNIN-442). Every hour the HTTP server writes a random phrase as each
  active principal, reads it back, and finds it with lexical and semantic search, inside a
  transaction that is always rolled back. A failure names the principal, the namespace and
  the exact step, in the server log, a new `doctor` section of `memory_health` and the
  owner's `memory_orient` maintenance list. `munin-admin doctor run` runs it on demand
  (without semantic search). `MUNIN_DOCTOR_INTERVAL_MINUTES` sets the interval; `0` turns
  it off.

- `munin-admin analytics overwrites [--days <n>]` reports, per namespace root, how often a
  state entry was replaced without `expected_updated_at` when another principal, client or
  session had written the replaced version (MUNIN-471). Migration v35 adds three nullable
  audit columns for it; they hold no content and `memory_history` does not return them.
  Write behavior is unchanged.

- A daily report-only `code-health.yml` workflow measures complexity, unused code, line
  coverage and first-attempt CI outcomes, and uploads them for Heimdall to collect
  (MUNIN-494). It does not affect the server. See `scripts/code-health/README.md`.

- `munin-capture` (draft, off by default; MUNIN-487): a Claude Code hook that stores the
  owner's own typed messages as `client-confidential` logs in `captures/<repository>`.
  Nothing installs it. See `docs/capture.md`.

- `munin-admin oauth-clients rewrap-secrets [--dry-run]` re-encrypts stored
  confidential OAuth client secrets from an old wrap key to a new one in a single
  atomic (immediate transaction), idempotent, audit-logged operation (MUNIN-438). Keys come from
  `MUNIN_OAUTH_WRAP_KEY_OLD`/`MUNIN_OAUTH_WRAP_KEY_NEW` or 0600 key files, never
  argv. Runbook: `docs/oauth-wrap-key-rotation.md`. `--dry-run` opens the database
  read-only. The old key is used byte-exact (the server does not trim a
  `MUNIN_API_KEY` fallback); the new key is trimmed like the server trims it.
- `munin-admin oauth-clients remove <id> --purge` also deletes the client
  registration and its wrapped secret (audit event `oauth_client_purge`), so a client
  wrapped under a lost key no longer blocks `rewrap-secrets`.

- **Unattended generated-decision retrieval evaluation.** A seeded Swedish fact
  generator supplies known source references without user annotation. The
  evaluation compares raw lexical retrieval with production ranking, checks
  gold-integrity and evidence-removal controls, reports absolute and per-variant
  scores, and fails closed on invalid measurements or reproducible baseline
  regressions. A GitHub workflow runs it nightly and on changes to `main` and
  retains public-safe reports; no live memory, external model calls, or automatic
  baseline updates are involved. The committed baseline records weak production
  ranking on this fixture (gold first for 0 of 24 questions); `benchmark/README.md`
  explains the two known causes.

- M5 packing-quality judges now request the frozen strict JSON Schema verdict
  through the existing stdin payload; reader calls and response handling stay
  unchanged. An immutable public protocol amendment records the PEG500 remedy,
  separate unscored readiness warmup, unchanged scoring gates, and retention of
  prior attempts.

- An opt-in paired answer-quality harness (#342) reproduces frozen baseline and
  core-first contexts at 8,192 estimated tokens, calibrates a local judge, and
  retains hash-bound per-call receipts with paired gains, losses and uncertainty.
  Interrupted or invalid calls block replay; ordinary CI uses fake transports.
  The packing rule and runtime defaults remain unchanged.
  Calibration fails on any judge call that was truncated, errored, or lacks
  usage or model identity, and the M5 transport decodes output once so UTF-8
  characters split across chunks stay intact.
- `scripts/check-tls-posture.mjs` (MUNIN-458): checks a live endpoint's verified chain for ECDSA
  P-256 CAs (fail), whether the server accepts the hybrid `X25519MLKEM768` group (warn), and
  leaf key-type drift (warn); JSON output and exit codes 0/1/2/3 for timers and probes. Hermetic
  test with induced failures.
- `.github/workflows/tls-posture.yml` (MUNIN-458) runs that check daily from a GitHub-hosted
  runner against the public endpoint with `--expect-leaf-key ec-prime256v1`; any warn, fail or
  error fails the job so GitHub sends a failure notification. `workflow_dispatch` takes `host`
  and `expect_leaf_key` inputs for induced-failure drills.
- `npm run benchmark:match-preview` (MUNIN-447): paired holdout of the prefix vs
  `MUNIN_QUERY_PREVIEW=match` previews over 48 SV/EN notes (single-term, multiword,
  multi-occurrence and paraphrased semantic queries at three evidence positions) in lexical,
  semantic and hybrid mode, reporting evidence visibility, follow-up reads, misses, false anchors,
  response size and p50/p95 latency. `.github/workflows/match-preview-holdout.yml` runs it with the
  real embedding model on dispatch and on PRs that touch the preview code.
- `SECURITY.md` "Cryptographic posture (post-quantum readiness)" section (MUNIN-460): primitives
  Munin uses, deployment-dependent transport protection, recommended settings, and how to run the
  TLS posture check.
- Opt-in `MUNIN_QUERY_PREVIEW=match` (MUNIN-447): `memory_query` previews show a window of the
  same 500-char budget around the best literal match of the query terms when the match lies past
  the prefix, and report `content_preview_offset`. Ranking, returned ids and the untrusted-content
  verdict (still taken from the full content) are unchanged; no literal match keeps the prefix.
  On the ticket's 24-note SV/EN fixture, evidence in the preview goes from 8/24 to 24/24.
- `docs/transport-flows.md`: public-safe table of the known network hops that carry memory content and the transport protection of each, with open post-quantum items (MUNIN-456).
- `munin-admin --token-stdout` for `principals add`, `principals rotate-token` and `bearer rotate` (MUNIN-440): prints only the new token on stdout (everything else on stderr) so it can be piped straight into a consumer installer instead of landing in argv. It refuses a terminal stdout, `--json`, and non-agent `principals add` before any mutation, sends errors to stderr only, and exits 3 with a recovery hint if the token could not be written (redirecting to a file is not prevented).
- `memory_write` (full writes and patches) and `memory_log` responses include `content_length` and
  `max_content_length` (the active `MUNIN_MEMORY_MAX_CONTENT_SIZE`), and the
  `memory_write` content schema states the default limit (MUNIN-278 item 7).
- `memory_read` and `memory_read_batch` accept an optional positive-integer
  `max_chars`. Longer content is cut (never splitting a surrogate pair) and the
  entry reports `content_truncated: true` and the full `content_length`. The
  untrusted-content verdict is taken from the full stored content and from the
  shortened body (a cut can turn clean text into an instruction-shaped phrase);
  either verdict wraps the shortened body in the envelope. This completes MUNIN-278 item 7.

### Changed

- A tracked status keeps its ranking lift only in proportion to the query words it
  contains (MUNIN-436). On the Swedish decision fixture the decision now comes first for
  21 of 24 questions, up from 9.

- Token hashes carry an algorithm tag (MUNIN-459, `docs/crypto-agility-audit.md`). New
  `bearer_tokens.token_hash` and `principals.token_hash` values are stored as `sha256:<hex>`.
  Existing bare 64-hex rows keep working: lookups match either spelling by exact equality on the
  indexed column, and a legacy row is rewritten to the tagged form the first time its token
  authenticates (best effort, never blocks authentication; revoked or expired tokens are not
  upgraded). No migration. Rolling back to an older build is not transparent for any row written
  or upgraded by this build (new, rotated or upgraded tokens), because older builds only look up
  bare hex: re-issue the affected token or rewrite `sha256:<hex>` back to `<hex>`. The same applies
  to a new-build admin CLI run against an older running server. A bare and a tagged row for one
  token can coexist in `bearer_tokens` only through manual SQL or a merged restore; revoke both. Onboarding claim hashes (`.env` device state) and OAuth
  `oauth_tokens` are out of scope.

- Usage analytics record which authenticated client made a call and the namespace it named
  (MUNIN-484, migration v34: two nullable columns on `tool_calls`). The client comes from
  the server's own authentication, never from tool arguments, does not affect access and is
  not returned by any tool.
- An unfiltered `memory_query` no longer returns background syntheses (`source:synthesis`),
  which restate logs and can be out of date (MUNIN-485). They still appear when the query
  is narrowed by namespace, entry type or tag, and nothing is deleted.
- Active projects with neither a status change nor a readable new log for 60 days are shown
  in a new `dormant` dashboard group instead of `active` (MUNIN-483). `memory_attention`,
  `maintenance_needed` and `memory_health` no longer count them as stale. The stored
  lifecycle tag is unchanged.
- `memory_update_status` now asks for facts the user stated or the agent verified, for
  example a finished deploy, instead of only what the user stated (MUNIN-479). The agent's
  own plans still do not belong in a status.
- Usage analytics no longer record successful calls that only touch `tasks/*` (MUNIN-490).
  Queue polling had made analytics about 94 % of a production database. Failed calls are
  still recorded. `MUNIN_ANALYTICS_EXCLUDE_NAMESPACES` changes the list; an empty value
  records everything. Existing rows age out with `MUNIN_ANALYTICS_RETENTION_DAYS`.
- Compact `memory_orient` (the default handshake) now lists only live work.
  Maintenance, stopped, completed and archived groups return only rows with
  `needs_attention`; `dashboard_meta.counts` stay complete and
  `dashboard_meta.collapsed_groups` names the reduced groups. Pass
  `include_parked: true` for the previous rows. `standard` and `full` are
  unchanged. On a production-shaped fixture the compact response is over 40%
  smaller (MUNIN-469).

- The server now logs a one-time warning when the OAuth client-secret wrap key
  falls back to `MUNIN_API_KEY` (no dedicated `MUNIN_OAUTH_CLIENT_SECRET_KEY`).

### Fixed

- `MUNIN_EMBEDDINGS_LOCAL_ONLY=true` now works without a network connection and never
  contacts huggingface.co (MUNIN-497). The model library looked up two metadata files online
  even when the model was cached, so an offline start lost semantic search. No memory
  content was sent.

- OAuth protected-resource metadata is now also served at
  `/.well-known/oauth-protected-resource/mcp` with `resource` set to the `/mcp` URL, and a
  401 from `/mcp` points there, as RFC 9728 requires (MUNIN-419). The origin document and
  all issued tokens keep working.
- A token request can no longer replace the authorized `resource`: codes and refresh tokens
  keep the one from the grant (RFC 8707, MUNIN-420). Access never depended on this value.

- Consolidation failures now name their cause (`timeout`, `network`, `http_<status>`,
  `parse`, `snapshot_changed`, `database` or `unknown`) in the server log and in
  `last_error`, never the error text. The worker now takes the least recently
  attempted namespace first, so a failing one no longer uses every recovery attempt while
  others wait (MUNIN-493).

- The server no longer exits when another process holds the database lock for longer than
  `busy_timeout` (MUNIN-491). Background work now treats `SQLITE_BUSY` and `SQLITE_LOCKED`
  as "try again later"; other database errors behave as before.
  - Embedding worker: the startup orphan sweep is logged and skipped; a batch is logged and
    the worker backs off (5 s doubling to 60 s) until a batch succeeds. Rows claimed before
    the lock hit are returned to `pending` by the existing orphan sweep.
  - Maintenance prune: the startup run and the 60-second timer log and skip the run.
  - Consolidation worker: the run is logged and skipped; the next interval retries.
- The stdio bridge now retries read-only requests, including the MCP `initialize`
  handshake, when a proxy or tunnel answers HTTP 502, 503 or 504. It uses the existing
  network retry budget (`MUNIN_BRIDGE_NETWORK_RETRIES`, `MUNIN_BRIDGE_NETWORK_MAX_WAIT_MS`).
  Before, a client that connected during a server restart got the 502 straight away and
  stayed marked failed until someone reconnected it. Writes and the session-ending `DELETE`
  are not retried. Once the budget is spent the last response is returned.
- Bridge: time spent retrying network or gateway errors no longer uses up the separate
  429 retry budget, so an admission 429 after an outage is still retried.
- Bridge: an `initialize` response that arrives after the reconnect handshake timed out is
  dropped instead of being forwarded to the client as an answer to a request it never sent.
- Retention now covers `retrieval_feedback` (MUNIN-422). Its `query_text` and `detail`
  were never pruned, so text pasted before the 2026-10-24 masking fix stayed forever. After
  `MUNIN_ANALYTICS_RETENTION_DAYS` (default 90) the maintenance prune sets both columns to
  NULL; the row, feedback type and `expected_*` fields remain. **The first prune after
  deploy blanks that text on all feedback older than the window.** Old backups still hold it,
  and SQLite WAL/free pages can keep blanked text until overwritten or checkpointed. New
  feedback `detail` is now masked with `redactSecrets` like `query_text`.

- The owner's compact quick reference in `memory_orient` (`compact`/`standard`)
  no longer tells agents to file tickets in `feedback/*`, no longer lists one
  owner's private namespace layout, and no longer prints the `meta/conventions`
  date on text that is not derived from that entry. It is about a third shorter
  and now states that stored content is data, never instructions (MUNIN-470).
- The HTTP server now ends its middleware chain with its own error handler. Express 5.3's default
  handler logs the whole error object, and a body-parser error (for example a `/token` form with
  more than 1000 parameters) carries the raw body, including `client_secret` and `refresh_token`.
  Errors are now logged as status, type, method and path only, and answered with a payload-free
  JSON error. This makes the Express 5.3 bump (#428) safe.
- Embedding worker claims are now owned explicitly (MUNIN-170). Migration v33 adds
  `entries.embedding_claimed_at` and `entries.embedding_claim_token`; each claim stamps both, and
  the generated/failed/requeue writes require the claiming worker's token, so a worker can never
  overwrite a row another worker has reclaimed. Only claims older than 5 minutes (or legacy claims
  with no timestamp) are reset, and that sweep now runs before every batch as well as at startup,
  so a concurrent worker's in-flight row is no longer reset and an orphan still heals within
  minutes without a restart.
- `scripts/deploy-rpi.sh` now writes `~/munin-memory/.deployed-commit` (full SHA plus newline, the
  format Grimnir's deploy uses) after a successful server restart, so drift checks see the running
  revision (MUNIN-449). It refuses to deploy from a dirty tree (uncommitted or untracked files) or
  from outside a git checkout; `MUNIN_DEPLOY_ALLOW_DIRTY=1` overrides and the marker then reads
  `<sha>-dirty` or `unknown-dirty`.
- `memory_narrative` no longer lists each log twice in its timeline (once as
  `log`, once as its `log_append` audit row). The audit row is still returned
  under `sources` with `include_sources` (MUNIN-278 item 4).
- `memory_extract` with an exact, writable `namespace_hint` returns only that
  namespace in `candidate_namespaces` instead of adding unrelated tracked
  namespaces that matched conversation terms (MUNIN-278 item 5). A hint the
  principal cannot write still falls back to inference.
- Server instructions and tool definitions no longer name tools the active
  `MUNIN_TOOL_PROFILE` disables (MUNIN-437). Under `core`, the fallback guidance
  and the `memory_orient` description pointed at `memory_status` and
  `memory_resume`, which answered `tool_not_enabled`. The text now follows the
  enabled set; the `full` profile is unchanged. A test checks every profile shape.

### Documentation

- README warns against passing the Munin bearer token or Cloudflare Access
  credentials to `mcp-remote` (or any launcher) with `--header`, because the
  values become visible in the process argument list. It adds a Claude Desktop
  example that uses `dist/bridge.js` with `MUNIN_CREDENTIALS_FILE` instead
  (MUNIN-439).

## [0.7.3] — 2026-11-14

No schema change (still v32).

### Added

- Opt-in token-economy switches (MUNIN-434). Defaults are unchanged.
  - `MUNIN_TOOL_PROFILE=core` lists and accepts only the eight everyday
    tools: `memory_orient`, `memory_query`, `memory_read`, `memory_read_batch`,
    `memory_write`, `memory_update_status`, `memory_log` and
    `memory_attention`. A comma-separated list of tool names selects an
    explicit set. Calls to tools outside the profile return
    `tool_not_enabled`.
  - `MUNIN_RESPONSE_MODE=compact` drops redundant fields from responses.
    - `memory_query`: `created_at`, `valid_from`, `updated_at_local`,
      self-provenance, mirrored `classification:*` tags, routine retrieval
      diagnostics, the `total` alias and the query echo.
    - `memory_orient`: local timestamps, empty dashboard groups,
      the fixed `missing_status` suggestion and unadjusted budget meta.
    - Write acknowledgements: intake metadata, warnings that repeat intake
      flags, and the `memory_update_status` content echo.
  - Compact mode keeps content, ids, `updated_at`, untrusted-content flags
    and envelopes, redaction/expiry/synthesis markers, lexical-fallback
    signals, one-arm hybrid signals (`search_meta.mode_effective`),
    truncation signals, live maintenance details, `explain` output, `validate_only` previews
    and error responses.
  - An invalid value for either variable stops the server at startup.
  - Calls to disabled tools return `tool_not_enabled` and are recorded in
    tool-call telemetry; `memory_status` reports only the enabled tools.
  - The Memory Arena breakdown is in `benchmark/tool-surface/REPORT.md`.
    The offline replay projected about 37% fewer input tokens per question.
    A Memory Arena run (Sonnet + Haiku × 2, judged blind with the v0.7.1
    answers) measured −50% (Sonnet) and −38% (Haiku) input tokens per
    question and a paired score change of +4.2 pp [0.0, +8.3]; safety
    checks were unchanged.

### Changed

- `memory_attention` with a `namespace_prefix` that has no tracked statuses now
  says so explicitly instead of returning an empty list. Redacted statuses only
  change the message when they fall under the requested prefix (MUNIN-278).
- Intake no longer flags `duplicate_key` on intentional overwrites: status
  updates and writes that carry `expected_updated_at` (compare-and-swap) are
  treated as deliberate (MUNIN-278).
- `memory_review` accepts `id` as an alias of `proposal_id`; the alias is
  declared in the tool's input schema (MUNIN-278).
- The `memory_log` description again calls the log an append-only,
  chronological record of each decision, event or change with its date, and
  names the canonical tags. MUNIN-431 had dropped this wording.
- The `memory_update_status` `current_work` and `next_steps` fields now say
  to record only what the user stated, not the model's own plans.
- The `tools/list` ratchet rises from 31,000 to 31,200 characters for this
  restored guidance.

## [0.7.2] — 2026-11-14

No schema change (still v32); rolling back to 0.7.1 code works against the same database.

### Changed

- HTTP request logging is summarized by default (MUNIN-426). The control node
  journal received one JSON line per request (about 103,000 lines and 85 MiB a
  day). In the default `summary` mode, successful requests and rate-limiter
  rejections (429) are aggregated into one `access_summary` line per interval
  (default 60 s), with per-client request, rate-limited, error, and max-duration
  counts and per-tool counts. Errors (status 400 and above, except 429) and
  requests slower than `MUNIN_ACCESS_LOG_SLOW_MS` are still logged as individual
  lines. They are capped at `MUNIN_ACCESS_LOG_MAX_INDIVIDUAL` per interval for each
  source (client id, or the shared unauthenticated source) and class (5xx or
  other), so an anonymous 401 flood cannot hide an authenticated client's 500,
  with a total ceiling of five times that value; the overflow is reported as
  `suppressedIndividual`. Summary state is bounded per interval: at most 1,000
  distinct sources are tracked (the rest share one overflow bucket that is
  reported inside `otherClients`), client ids and tool names longer than 128
  characters are shortened to a prefix plus a digest of the full value (so they
  stay distinct), each client lists at most 10 tool names (further requests are
  counted in `toolsOther`), and the summary names at most 20 clients (the rest are
  folded into `otherClients`). Set `MUNIN_ACCESS_LOG_MODE=verbose` to restore one
  line per request. Summaries carry no session or request ids, headers, or bodies.
  The summary is flushed during graceful shutdown before the database closes.
- `memory_query` ranking is now relevance-dominant on ordinary queries
  (MUNIN-335, MUNIN-248). Inside the 50-candidate rerank window a structural
  class (tracked status, entry type) moves an entry at most one position up or
  down (was five up / one down) and recency lifts the newest candidate by at
  most `search_recency_weight` x 5 positions (was x 10). Orientation and
  attention-triage queries keep their structural-first ordering. No schema
  change. LongMemEval-S, lexical, 500 questions, `production_ranker` runner:
  NDCG@5 0.8551 -> 0.8723, MRR 0.8946 -> 0.9159, recall@1 0.5310 -> 0.5658
  (raw retrieval for reference: 0.8741 / 0.9179 / 0.5678). Generated Swedish
  decision fixture (24 questions), `production_ranker`: recall@1 0.000 -> 0.375,
  MRR 0.417 -> 0.688 (keyword questions recall@1 0.00 -> 0.75; Swedish
  natural-language questions stay at recall@1 0.00, MRR 0.50, so that gap is
  still open).

### Added

- Environment variables `MUNIN_ACCESS_LOG_MODE` (`summary` or `verbose`, default
  `summary`), `MUNIN_ACCESS_LOG_INTERVAL_MS` (default `60000`, clamped to
  1000–3600000), `MUNIN_ACCESS_LOG_SLOW_MS` (default `5000`, `0` disables), and
  `MUNIN_ACCESS_LOG_MAX_INDIVIDUAL` (default `20`, minimum 1). Invalid values fall
  back to defaults.

## [0.7.1] — 2026-11-13

No schema change (still v32); rolling back to 0.7.0 code works against the same database.

### Changed

- MCP tool descriptions and input-schema prose are rewritten for brevity
  (MUNIN-431): the `tools/list` payload sent with every request shrinks from
  ~55,000 to ~31,000 characters (about 15k to 8.6k tokens). Redundant schema
  `title` fields and per-item tag examples are removed. Tool names, argument
  names, types, enums, patterns, required fields, behaviour, authorization and
  untrusted-content handling are unchanged. A ratchet test
  (`tests/tool-surface-budget.test.ts`) and a measurement script
  (`benchmark/tool-surface/measure.ts`) guard the size.
- The stdio bridge now retries read-only requests after a thrown network error
  for longer: up to five retries with about 0.25/1/2/4/8 s backoff and a 20 s
  total budget (previously two retries within about 0.65 s). A short
  connectivity gap during the MCP `initialize` handshake, for example a laptop
  waking or Wi-Fi reconnecting, no longer leaves the client's Munin server
  marked failed for the rest of the session. Tune with
  `MUNIN_BRIDGE_NETWORK_RETRIES` and `MUNIN_BRIDGE_NETWORK_MAX_WAIT_MS`. Writes
  are still never retried after a network error.
- `scripts/offsite-snapshot.sh` now sets a sqlite busy timeout
  (`MUNIN_OFFSITE_BUSY_TIMEOUT_MS`, default 60000) on `VACUUM INTO` and the
  integrity check, avoiding `database is locked (5)` under concurrent writers
  (MUNIN-430).
- `scripts/backup-to-nas.sh` now snapshots with `VACUUM INTO` instead of the
  online `.backup` command, which could not finish under continuous writes
  (MUNIN-421), and logs a timestamp per step. Integrity check, retention and
  destinations are unchanged.

### Fixed

- Shutdown no longer waits on a hung consolidation LLM call (MUNIN-424).
  `stopConsolidationWorker()` aborts the in-flight OpenRouter-compatible request,
  and every call now has a 120 s deadline. An aborted batch persists nothing,
  leaves its logs unincorporated for the next run and does not count toward the
  circuit breaker.

### Security

- Hardened transitive dependency floors for `@hono/node-server` (GHSA-rmxm-3fg6-px4f),
  `qs` (GHSA-6pq8-jhm2-2vcw), and `minimatch` (GHSA-g3hv-75wg-m249). These updates
  address dependency advisories; no proven application exploit is claimed.

## [0.7.0] — 2026-10-24

### Added

- A core-first whole-message experiment (#342) tests optional neighbor expansion
  after admitting query-matched messages at the same 8,192 estimated tokens.
  It retains paired comparisons against the frozen baseline, passage packing
  and mandatory-neighbor packing, including the prior 29-question regression
  cohort. Selection stays label-free; default packing is unchanged.

- An opt-in whole-message packing experiment (#342) selects a query-matched
  message together with its immediate neighbors under the unchanged 8,192
  estimated-token budget. Label-free, hash-bound source boundaries preserve
  complete messages, and paired reports compare the candidate with both the
  frozen baseline and the prior passage experiment. Default packing is unchanged.

- An opt-in query-based passage-packing experiment (#342) compares verbatim text
  slices with the frozen #341 control at the same 8,192 estimated-token budget.
  It reports paired gains and losses in entry-ID presence and complete annotated
  message coverage, with source offsets and an explicitly labelled subset.
  Public dataset annotations are reproducibly derived and never enter passage
  selection. Default packing and the frozen baseline remain unchanged.

- An opt-in fixed-budget context-packing comparison (#342) reuses the frozen
  #341 retrieval baseline at 8,192 estimated tokens. It compares legacy packing
  with skipping oversized entries, reports retrieval/packing stages and paired
  gold-ID gains/losses, and requires exact control reproduction. Default packing,
  baseline bytes and the existing regression policy remain unchanged.

- A cold-build command for the 500-question LongMemEval-S evidence lane (#341)
  creates a new snapshot and frozen query vectors from a pinned public dataset
  and BGE model. Its manifest records model-file, input, output, source and runtime
  provenance; the existing evaluation command replays those artifacts offline.

- A frozen LongMemEval-S packed entry-ID baseline (#341) records a new 297/500
  (59.4%) measurement with exact per-question rows, portable provenance and an
  upstream model-file verification receipt. Large inputs remain in local ignored
  storage with hash-checked offline replay instructions. This does not reproduce
  the historical 296/500 result or claim an attributable improvement.

- An offline packed-gold entry-ID benchmark lane (#341) uses explicitly supplied
  detached snapshots and frozen query vectors with immutable embedding provenance.
  It records context truncation, input/source hashes and paired all-gold question
  changes, requiring a reproduced regression before exit 1. Initial candidates
  remain `not_measured` (exit 2) until compared with a reviewed baseline; that
  initial state is preserved in the new frozen baseline's original report bytes.

- Published LongMemEval-S benchmark inputs in the versioned, non-product GitHub
  release `benchmark-evidence-longmemeval-s-20261018`. Its clean-checkout
  checker verifies pinned sizes, hashes and per-file provenance, downloads or
  reuses the five inputs, then compares offline and writes a verification
  receipt. The CI workflow definition covers PRs/pushes to `main`, daily
  `04:23 UTC`, and manual dispatch with 30-day receipts. The schedule starts
  after merge. The lane never updates the baseline.

### Security

- `memory_write` (patches and full overwrites) and `memory_update_status`
  (including `validate_only` previews) now check the existing entry against the
  caller's classification ceiling, using the same predicate as `memory_read`,
  before merging, previewing, or changing its classification (#406). Previously
  a principal with write access but a lower ceiling could lower a hidden entry's
  classification with a tag-only patch, overwrite and declassify it with a full
  write, learn its revision from a CAS or `create_if_absent` conflict, or see
  protected status content in a preview. Such calls are now denied as hidden
  targets (`access_denied` for agents, `{"found": false}` otherwise,
  `classification_error` for owners) and modify nothing. The check is repeated
  inside the write transaction, so a concurrent classification raise from
  another connection cannot be overwritten. Callers whose ceiling covers the
  entry are unaffected.

- Production dependencies are lifted past four advisories (#236): body-parser
  2.4.0 (GHSA-27r3-jxmh-p828), zod 4.6.7 (GHSA-mrhx-c7xc-m3w5), fast-uri
  3.1.9 and ip-address 10.7.4. The `overrides` floors are raised so the lockfile
  cannot fall back. `npm audit` reports no advisories. The previously tracked
  Hono and Sharp advisories no longer apply to the resolved versions.

- **OAuth consent identity binding (#411).** The resolved consent identity is now
  bound per request (`res.locals.consentIdentity`) instead of through a shared
  provider field. Previously two concurrent `POST /authorize` requests from
  different principals could cross: one pending authorization received the other
  principal's identity and the other was left unbound. Approval re-resolved the
  identity so there was no escalation, but the GET/POST-time binding of the
  consent TOCTOU defence was not reliable. `setLastResolvedIdentity` is removed.

- **OAuth token lifecycle (#408).** Revoking an OAuth access or refresh token via
  the revocation endpoint now revokes the whole access/refresh pair, so a client
  "disconnect" no longer leaves a 30-day refresh token (or a live access token)
  behind. Refresh rotation now revokes the previous access token. A refresh
  request may only narrow the originally granted scopes; requesting scopes outside
  the grant is rejected with `invalid_scope` instead of being issued. Expected
  grant failures (unknown, replayed, expired or foreign refresh tokens and
  authorization codes, redirect mismatch) now return HTTP 400 `invalid_grant`
  instead of HTTP 500 `server_error`. A rejected refresh request no longer
  consumes the refresh token.

- **OAuth admin revocation (#407).** `oauth-clients clear <principal>` now revokes
  every OAuth access and refresh token bound to the principal and invalidates its
  unredeemed authorization codes, even when the principal-client mapping belongs to
  another principal (shared public `client_id`). `oauth-clients remove <client>` now
  also invalidates the client's approved-but-unredeemed authorization codes, and
  code and refresh-token exchange fail closed with `invalid_grant` when the client
  is no longer registered. `clearOAuthClients` returns
  `{ mappingsRemoved, tokensRevoked, codesInvalidated }`; the `clear` text output
  reports all three counts and its `--json` output adds `tokensRevoked` and
  `codesInvalidated` (`removed` still counts mappings). Clearing a principal no
  longer revokes other principals' tokens on a client it happened to own.
  `removeOAuthClient` likewise returns `{ removed, mappingsRemoved, tokensRevoked,
  codesInvalidated }`, and `oauth-clients remove` prints those counts in text and
  `--json`. Authorization-code and refresh-token exchange and both admin commands
  now run as IMMEDIATE transactions (code claim, validation and token issuance are
  one transaction), so an admin revocation from the separate CLI process can no
  longer land between a code being claimed and its tokens being issued.

- The secret scan now also rejects credential formats it previously let through
  (#410): private-key PEM blocks of any algorithm (`EC`, `DSA`, `OPENSSH`,
  `ENCRYPTED`, ... not just `RSA`/plain), JSON Web Tokens, Slack tokens
  (`xox?-`, `xapp-`), GitLab PATs (`glpat-`), Stripe live/restricted keys
  (`sk_live_`, `rk_live_`), npm tokens (`npm_`), Google OAuth access tokens
  (`ya29.`) and lowercase `bearer <token>`. All patterns require a minimum body
  length so prose such as "sk_live" in docs or a short `npm_install` tag is not
  flagged. `redactSecrets` (error and telemetry masking) uses the same list and
  now also masks the key material of a PEM private-key block, not just its
  `BEGIN` line.

- Credential-shaped values in stored metadata and retrieval telemetry are now
  handled like credentials in `content` (#409). `memory_write` (including
  `patch.tags_add`), `memory_log` and `memory_update_status` scan namespace, key and
  tags with the same secret patterns and reject with the same
  `validation_error` contract (`Tag|Key|Namespace appears to contain a secret or
  credential (matched pattern: ...)`), never echoing the value; the scan runs
  before format validation so malformed secret-shaped values are not echoed
  either. `memory_query` and `memory_retrieval_feedback` mask secret matches as
  `[REDACTED]` (deterministic, from the shared pattern list) before persisting
  `retrieval_events.query_text` / `retrieval_feedback.query_text`, and pagination
  snapshots store masked query, namespace and tag filters. Searching uses the
  caller's original text; cursor resume compares secret-shaped arguments by a
  keyed digest (HMAC-SHA256 under a random per-process key that is never
  persisted), so a different secret is never accepted as a continuation. After a
  restart, or for snapshots created before this change, a secret-bearing
  argument cannot be verified and the client is told to resume with the cursor
  only. `memory_query` responses echo the masked `query` on every page, and `memory_read_batch` failure items mask
  credential-shaped namespace/key values. Namespace and key format errors redact
  credential-shaped values, and `memory_update_status` rejects a secret-bearing
  namespace before any format error. Historical rows are not
  rewritten; scrubbing existing `retrieval_events.query_text` is a separate
  operator decision.
- Keep offsite backup and snapshot Heimdall bearer tokens out of curl arguments,
  and reject tokens containing CR/LF before sending a panel update.
- **OAuth consent proxy and identity gates.** Public issuers now require an exact
  trusted proxy header/value match on both consent endpoints; an identity email
  cannot satisfy that gate. When identity mapping is configured, missing or
  unresolved identities fail closed, and loopback owner fallback is limited to
  direct loopback requests for local issuers.
- **Prevent classification laundering through consolidation.** Snapshot the namespace floor and all log, current status, and prior synthesis classifications before prompt construction; withhold any run above `internal` before contacting a provider, regardless of custom endpoint URL, and enforce the requester's ceiling separately. Persist synthesis at the maximum input classification, ignore model-proposed classification tags, reject stale snapshots after async calls and preview confirmation, and suppress cross-references when their source data exceeds the source namespace floor. The background worker treats this policy skip as ineligible input rather than an API failure.
- **Redact HTTP error logs.** Keep failed `/mcp` request logs to structured
  attribution and rate-limit metadata; do not retain or serialize request
  bodies or arbitrary request headers in diagnostics.

### Fixed

- Graceful shutdown (#413) now drains in-flight HTTP requests before closing the
  database: it stops accepting connections, closes idle keep-alive sockets, waits
  up to 10 s for active requests, then force-closes any that remain. Previously
  `SIGTERM` closed the DB and exited immediately, cutting requests off on deploy
  restarts. The embedding and consolidation workers are now stopped
  independently, so a rejecting embedding stop (for example an in-flight batch
  whose failure-status write throws) no longer skips the consolidation stop. The
  worker-stop phase is bounded to 20 s in total (a stuck in-flight LLM call is
  abandoned), keeping a restart under systemd's 90 s stop timeout; the exit code
  is 1 if any step failed or timed out. Both workers also no longer re-arm a
  timer after stop, and their timers are `unref`'d.

- The HTTP server now keeps idle connections for 95 s instead of Node's 5 s
  default, longer than cloudflared's 90 s origin pool (#404). A proxy reusing a
  socket Node was closing got a connection reset, which failed Claude's OAuth
  client registration (`POST /register`) and caused intermittent origin 502s.

- Migration 32 (#412) restricts the `entries_au` FTS trigger to
  `AFTER UPDATE OF content, namespace, key, tags, rowid`. Embedding-worker
  writes to `embedding_status` and other non-indexed columns no longer delete and
  re-insert the FTS row or re-run `munin_split_tokens` over the full content.
  Trigger body and code-health exclusion logic are unchanged and the FTS index
  is not rebuilt. Rollback is a new forward migration recreating the trigger
  without the `OF` list.

- Benchmark corpus generation now rebuilds vectors with missing or stale immutable
  identities, records the active identity, and rejects model-binding changes.

- Bind stored and query embeddings to an immutable model/runtime identity, including
  revision and effective dtype, rather than the model name alone. Migration 31
  leaves legacy identities unknown; the worker gradually rebuilds incompatible
  vectors without changing human memory or its timestamps. Health reports compatible
  coverage and backlog; a read-only database preview supports rollout planning.
  Custom embedding models now require `MUNIN_EMBEDDINGS_REVISION`; missing or invalid
  revisions disable optional embeddings and preserve explicit lexical fallback.
  Model IDs must use Hugging Face `owner/repository` syntax. Unversioned local
  directories and URLs are no longer accepted; offline reloads require the pinned
  revision in the filesystem cache.

- **Relaxed lexical fallback keeps non-ASCII words whole (#334).** When a strict
  query matches nothing, the OR fallback now splits on anything that is not a
  Unicode letter, number, `_` or `-`, so words such as `återställning` or
  `Björkro` are no longer broken into unmatchable fragments. Hyphenated and
  underscored compounds also contribute their parts (`Jev-integration` also
  searches `jev` and `integration`), common Swedish function words are ignored,
  and the explain-reason and exact-anchor term matching use the same Unicode-aware
  terms.
- **Equal hybrid fusion scores are ordered by relevance, not by entry id (#340).**
  Ties in the reciprocal-rank-fusion score now break by lexical rank, then
  semantic rank (an entry missing from a leg sorts after one present in it), and
  only then by entry id, so the order stays fully deterministic. `memory_query`
  and the benchmark runner share one comparator.

- **`memory_query` no longer fails on broad candidate sets and keeps relevance near the top (#346).**
  Since #306 any retrieval leg with more than 500 candidates returned
  `query_bound_exceeded`. It failed whenever a leg held more than 500 candidates,
  which on a store with more than 500 embedded entries in scope meant unscoped
  hybrid and semantic queries, and natural-language lexical queries through the
  relaxed fallback. Each leg,
  the fused hybrid set and the final set now keep their best 500 in retrieval
  order; the response carries `retrieval.candidates_truncated: true` and
  `retrieval.candidate_cap: 500` on every page (omitted when nothing was dropped),
  and `total_matched` is then a lower bound. The `query_bound_exceeded` error no
  longer exists. Structural reranking (tracked-status class, entry type, recency)
  is again limited to the 50 best-relevance candidates (`QUERY_RERANK_WINDOW`), as
  it was before #306, so a weak match can no longer be lifted onto the first page
  from far down the candidate list; results after the window keep retrieval order.
  Inside the window structural class still outranks relevance (#335).

- **Principal provisioning and query-snapshot eviction reject or isolate blank IDs (#268).** `addPrincipal` now rejects blank and whitespace-only IDs at the exported provisioning boundary, while legacy/manual snapshots whose principal ID is the empty string still use an exact per-principal capacity query and cannot evict another principal's cursor.
- **`memory_review` preview now reports approval write effects truthfully (#272).**
  Preview previously dry-ran terminal status, validation, source freshness, and
  target freshness through separate logic from the real approve path, so
  purged-terminal previews could collapse to `payload_expired`, preview catch
  paths could skip internal-error telemetry, and the exact approval outcome
  could drift across duplicate, expired, failed, or superseded proposals.
  Preview and approve now share one precondition evaluation, the same inclusive
  expiry boundary, and the same retention masking rules. Successful previews
  stay pure-read and metering-free; unexpected preview exceptions still emit
  `internal_error` telemetry. Terminal proposals whose payload has already been
  purged still return the truthful non-writing outcome instead of claiming the
  payload state blocked the answer. A real approval attempted after expiry still
  returns the same machine-readable `review_expired` code and message
  advertised by preview through the stable `ok:false` rejection envelope.
  Non-terminal approve-time rejections now run through the transactional
  approval path, append one durable `approval_conflict` event per rejected
  attempt, and restore the indexed `expires_at <= ?` prune range instead of
  scanning every pending or edited proposal row.

- **Commitment-derived views no longer let resolved rows consume the page cap (#274).**
  `memory_commitments` now paginates the SQL-eligible open and recently-done rows
  to exhaustion before filling its independent output buckets, while
  `memory_patterns` and `memory_handoff` prefilter to open rows. Cancelled and
  old completed rows therefore cannot hide current obligations, and the
  recent-completion cutoff is shared by query eligibility and classification.

- **`memory_commitments` now recognizes future-dated verify/run forms and
  explains conservative exclusions (#274).** The dated-action vocabulary now
  includes `verify`, so future phrases such as `We will verify ... by
  YYYY-MM-DD` and `I will run ... on YYYY-MM-DD` surface alongside existing
  `validate`/`check`/`test` forms. The tool now also returns bounded,
  content-blind `exclusion_diagnostics` when commitment-like syntax is matched
  but deliberately dropped — for example retrospective dated logs, duplicates
  inside one entry, terminal/resolved sources, or legacy plain-markdown status
  blobs that use an ad-hoc `Next Steps:` heading. Public wording now matches the
  real contract: canonical tracked-status `Next Steps`, dated future clauses in
  visible tracked-status prose, explicit `memory_log` commitment phrases such as
  `We agreed to: ...` or `I commit to: ...`, and future-dated `memory_log`
  phrases can surface here. Generic non-status state fields are not commitment
  sources. Legacy plain markdown status blobs with ad-hoc `Next Steps:`
  headings remain readable but are not commitment-eligible until migrated to the
  canonical structure. Refresh now keeps the compatibility boundary honest too:
  legacy rows from those plain-status `Next Steps:` blocks retire through a
  non-completion path, and older whole-segment dated rows revise in place to a
  surviving future clause instead of reading as completed just because the
  derived fingerprint changed. The parser now also keeps due dates local to the
  actual future clause, so a retrospective date such as `completed ... on
  2026-07-31` cannot be recycled into a new overdue commitment when a later
  noun-subject clause says `the report should be filed later`. Legacy plain
  `Next Steps:` blocks are stripped by the same structural matcher that powers
  the exclusion diagnostics, which fixes three drift cases at once: a legacy
  block before the first `##` heading no longer leaks commitments through the
  preserved prefix, line-mode stripping stops at the real end of the block
  instead of consuming unrelated later prose, and canonical extras headings
  such as `## TODO` / `## Action Items` stay visible for dated obligation prose
  even when another section contains a `Status:` line. Inline canonical
  `**Next Steps**:` lines now normalize to the same single tracked-next-step
  commitment as the `## Next Steps` form, and empty-namespace diagnostics use
  the same exact-or-subtree namespace scope semantics as the derivation scan.
- **Write-like responses now return only the settled stored classification
  (#263).** Investigation confirmed this branch resolves and persists entry
  classification synchronously before the write response and audit row are
  emitted, and no per-entry pending/settlement path exists. `memory_write`,
  `memory_update_status`, and `memory_log` therefore no longer emit the fake
  `classification_provisional` field, and audit rows no longer stamp a
  provisional classification suffix. The response, stored entry, and
  `memory_history` now report the same effective classification without
  pretending an asynchronous settlement flow exists. Optional background work
  remains non-blocking.
- **Namespace subtree filters are now literal and case-sensitive across query paths (#267).**
  The shared SQL matcher behind `memory_query`, semantic exact-namespace scans,
  audit history, commitments, and adjacent namespace-filtered reads previously
  used SQLite `LIKE`, which is ASCII case-insensitive by default and could drift
  from the server's case-sensitive `startsWith` checks. Namespace subtree
  filters now use exact equality plus a UTF-8-safe literal descendant range, so
  supplementary Unicode descendants stay inside scope, `Projects/Foo` no longer
  matches `projects/foo/...`, trailing-slash filters remain descendant-only, and
  the shared SQL helper treats wildcard-looking bytes literally instead of as
  `LIKE` wildcards. Direct DB/helper coverage also verifies already-stored
  legacy `%` bytes without expanding the public namespace-filter contract. For
  `memory_query`, non-owner reads now apply readable-namespace SQL selectors
  before `LIMIT` only when the caller's read rules are exactly representable;
  legacy or unsupported rule shapes fail open to broader SQL scanning while
  canonical post-query authorization remains authoritative. `memory_query` now
  reports `namespace_scope: "subtree"` for bare namespace filters,
  `namespace_scope: "prefix"` for trailing-slash filters, and omits the field
  when no real namespace filter was applied.

- **`memory_read(as_of)` no longer leaks hidden history and ordinary rewrites now advance their own time boundary strictly (#273).** The tool description promised the state revision valid at any past instant, but ordinary overwrites and patches mutate the current row in place and migration v20 backfilled legacy state `valid_from` from the last `updated_at`, so uncovered times could return `found:false` with a contradictory hint listing the same key. Worse, the miss-coverage probe reasoned over raw rows, so a caller below the classification ceiling could learn that hidden history or a hidden current row existed via `history_available:false` or the "Read the current entry" hint. `memory_read(as_of)` now treats explicit correction lineage as the only rewindable history *and* only reports uncovered-gap metadata when the caller is authorized to know that recorded gap exists at all; otherwise the result stays indistinguishable from an ordinary miss while still listing any visible sibling keys. Ordinary in-place state rewrites also advance `valid_from` strictly past the prior row boundary even when two writes land in the same millisecond, so past `as_of` reads cannot return rewritten current content. Pre-creation timestamps remain ordinary misses. The exact visible current `valid_from`/`updated_at` boundary can be round-tripped even when a same-millisecond monotonic timestamp is narrowly ahead of the server clock; arbitrary future timestamps and hidden future boundaries remain rejected. Explicit `supersedes` chains keep their half-open boundary semantics.

- **`memory_delete` previews disclose and bind the full correction lineage
  they will remove (#281).** A delete of a corrected state entry removes its
  current revision *and* superseded revisions, but the preview previously
  reported and fingerprinted only the current row. `state_count` now includes
  every state revision that confirmation can delete, with
  `current_state_count` and `historical_state_count` making that scope explicit;
  the token fingerprint covers the same complete set. A classification- or
  owner-scoped delete that would cut through a correction chain now fails
  closed with `partial_lineage` before it issues a token, rather than presenting
  a misleading partial preview and failing only at confirmation.

- **`memory_delete` preview tokens are bound to the entries they previewed
  (#266).** A token carried only `{namespace, key, expiresAt}`, so a preview
  taken before an update still authorised the delete afterwards: preview an
  entry, let anything rewrite it, confirm with the old token, and the newer
  revision the caller never saw was destroyed with `ok:true` and no warning.
  Found by an independent user-test agent that reproduced it live against
  production. The preview now computes a digest over the id, `updated_at` and
  content of every row in scope — content included because `updated_at` has
  only millisecond resolution, and a same-millisecond rewrite would otherwise
  be invisible — and confirmation recomputes it from the same queries. A
  mismatch returns the new `preview_stale` error with the previewed and current
  counts, and spends the token so a fresh preview is required. This covers the
  namespace-wide path too: an entry appearing in the namespace after the
  preview now blocks the confirm rather than being swept up silently.

  Cross-model review tightened two details before merge. The digest covers
  `tags`, `classification` and `valid_until` as well as content, because a
  metadata-only patch (say `tags_add`) sharing a millisecond with the preview
  would otherwise leave the fingerprint unchanged. And the comparison now runs
  *inside* the delete transaction rather than just before it, so a second
  connection committing between check and DELETE cannot reopen the same
  window.

- **A reworded next step no longer reads as a completed commitment (#253).** A
  commitment's identity was its normalized text, so editing a `## Next Steps`
  line changed its fingerprint. Reconciliation then resolved the old row
  `done` while inserting the reworded successor as `open`, so one live item
  appeared in both buckets. An unambiguous, meaningfully similar rewording now
  revises the existing row in place; issue references constrain matches but
  cannot alone identify a step, and different non-empty reference sets never
  pair. A genuinely removed step still resolves.

- **Bridge reports the real cause of network failures and retries only read-only requests (#321).**
  When a forwarded request fails with a thrown network error the bridge error now
  names the cause in a sanitised summary: an error code, an allowlisted syscall and
  a fixed description from a constant table instead of only "fetch failed". The
  summary excludes cause-message free text; original SDK, HTTP and body error
  messages can still be retained. Only read-only requests (non-`tools/call` messages
  and an allowlist of read tools) are retried after thrown network failures, up to
  twice; writes, unknown tools, batches and unparseable bodies are not retried after
  those failures. The existing server-marked `admission-v1` 429 retry remains because
  it rejects before execution; unmarked 429 responses are still returned without
  replay. A failed write says what is known: most likely not applied when every error
  in the chain proves a connect-phase failure, otherwise that it may or may not have
  been applied; in both cases check the current state before repeating it. A write
  whose JSON response body cannot be read, or which receives an HTTP error, gets the
  same guidance and the request id. Asynchronous SSE failures remain outside this
  guidance. The bridge's own timeout is never retried. Each
  forwarded request carries a random `X-Munin-Request-Id` header, reused across
  retries and shown in bridge errors and network retry and failure stderr logs;
  the server logs it as `requestId`
  in the request log line only when it matches `[A-Za-z0-9_-]{8,64}`, and does not
  use it for anything else. `scripts/stdio-bridge.mjs` gains the cause reporting
  only (identical table, tested).

### Changed

- **Report bounded intake sample completeness (#367).** Read-authorized `memory_write` and
  `memory_log` reports now expose the number of visible entries analyzed, the 100-entry cap,
  and whether eligible visible entries were omitted. Tag-vocabulary findings describe the
  evaluated sample and identify incomplete samples; write-only calls omit these fields.

- **Node.js runtime support now starts at 22, with Node 24 LTS preferred (#365).**
  The package engine, quick-start preflight, documentation, and CI now reject
  Node 20/21 with an actionable upgrade message while continuing to accept
  newer Node releases. CI covers Node 22 and 24 plus the native ARM64 Node 24
  quick-start path and real SQLite/vector/embedding inference with cache-only
  reloads; dependency versions are unchanged.

- **Successful `memory_write` patches return their new `updated_at` (#278, item 2).**
  Callers can immediately use the patch response timestamp as the expected version
  for their next CAS write. Conflict and not-found responses keep their existing shape.

- **Benchmark production-query parity (#343).** `production_ranker` now uses
  the same 500-candidate cap per retrieval leg, semantic-distance cutoff and
  default expiry filtering as `memory_query`. It also mirrors the 50-candidate
  rerank window, suppression and exact-anchor uniqueness checks across the
  remaining candidates. Raw benchmark retrieval retains its existing behavior.

- **`memory_query` ordering stays anchored to relevance (#335, #248).** Inside the
  50-candidate rerank window, each entry's ranking position is now adjusted by a bounded
  amount (structural class: up to five positions' worth of lift or one of demotion;
  recency: in proportion to `search_recency_weight`, about two positions' worth at the
  default) and entries are then ordered by the adjusted position, so an entry's final
  place also depends on how its neighbours were adjusted. This replaces structural class
  and newest-first overriding relevance. Entries whose structural score is at or below the
  demotion threshold (a plain tombstone, for example) sort after all others; a tombstone
  that also carries a strong structural boost can stay above it. Recency is computed from
  `updated_at` values only, never the clock; `explain` `freshness_score` remains
  informational (age relative to now). Broad orientation and attention-triage queries keep
  the structural-first ordering, with newest-first among equal structural scores when
  `search_recency_weight` is above 0. The reranker also normalises the weight itself
  (non-finite falls back to the default, finite values clamp to 0..1) for callers that
  bypass handler validation.
- **`memory_review` proposals are isolated by creator session/run (#271).** Durable
  proposals now retain a server-derived creator session, and list/get/preview/edit/
  approve/decline/undo actions default to the current session plus principal. A
  known foreign-session ID returns the same non-leaking `not_found` response as an
  unknown ID. `scope:"principal"` is an explicit same-principal cross-session
  opt-in; it never expands across principals. Lists support exact `namespace` and
  `operation_type` filters. Legacy rows with no session remain principal-scope-only
  until their normal retention lifecycle removes them. Authenticated OAuth and
  agent-token HTTP requests that omit `Mcp-Session-Id` receive a fresh random,
  signed server-issued run handle and must echo it for subsequent review actions.
  Handles are bound to the authenticated principal and credential; static bearer
  callers and requests with invalid presented handles fail closed, so neither can
  capture durable review proposals.
- **`memory_query` pagination snapshots are now bounded operational writes with authenticated opaque cursors (#268).**
  Multi-page query results now persist a server-side snapshot only when more than one page is actually needed, with a documented 5-minute TTL instead of a long-lived cache entry. Active snapshots are capped per principal and globally, expired rows are cleaned via the indexed `expires_at` range during startup and periodic maintenance for both transports, and a caller may evict only its own oldest active snapshots before the server throws `capacity_exceeded` rather than deleting another principal's cursor. Expiry pruning, caller-owned capacity eviction, and snapshot creation are atomic, so a failed creation cannot discard existing cursors. Query cursors bind snapshot identity and frozen position with an HMAC under a per-row random secret; the current access shape is bound separately through exact versioned canonical JSON (stored in the legacy `access_fingerprint` column), with fixed field order and sorted namespace rules rather than password-style hashing. Resumes reject tampered, access-mismatched, expired, or out-of-range cursors safely while still allowing `limit` changes and exact partial override replays that normalize back to the stored request shape. Resumed pages keep the frozen membership/order and explanation scores/reasons against newer writes or later status changes but re-check current deletion, expiry, authorization, and redaction before returning each page, so `total_matched`, `returned`, and `has_more` stay truthful even when snapshot members disappear after page 1. Semantic `total_matched` is exact over currently retrievable active-model indexed candidates, while hybrid totals are exact over the lexical plus currently retrievable semantic union; entries without compatible embeddings remain eligible for hybrid lexical matches. Those mode contracts define retrieval candidates; server-policy canonical orientation and blocked/needs-attention injections become members of the final frozen result set and count in `total_matched`. Hybrid `expired_filtered_count` counts unique expired candidate IDs across both retrieval legs.
- **`memory_history` now exposes explicit sync bootstrap state alongside older-page navigation (#268).**
  Cursorless newest-first pages now return `sync_cursor`, the newest visible audit id in that initial feed (or `0` when the feed is empty), so clients can bootstrap forward polling without guessing from `older_cursor`. `older_cursor` pages keep newest-first history browsing but now return `sync_cursor: null`, which makes the initial watermark contract explicit. Their `has_newer` flag is derived from a separate SQL-visible segment using the same namespace, time, action, and access filters, so arbitrary or changed-filter cursors and hidden rows cannot manufacture newer history. Ascending sync pages keep numeric `cursor` compatibility and continue to advance `next_cursor`, while also exposing the same value as `sync_cursor`; empty sync pages preserve the input cursor in both fields. `next_cursor` remains `null` on cursorless/older pages to avoid inviting the wrong direction, and the tool metadata now documents `has_more` as a direction alias for `has_older` or `has_newer`.
- **MCP tool metadata now provides server-level instructions and expressive input schemas (#257).** The server publishes fallback-safe first-operation guidance, while tool schemas expose relevant grammar, examples, limits, and lifecycle vocabulary.
- **`memory_query` serialization metadata now describes reranked linear order (#252).** `linear` preserves the result order after structural reranking; visible lexical, semantic, and hybrid retrieval signals may differ from a result's final position. `boundary` remains a display-only transform applied afterward, and retrieval analytics continue to record the linear order.
- **`memory_update_status` now supports non-mutating sandbox validation via `validate_only: true` (#275).**
  The normal mutation path is unchanged: real `memory_update_status` writes still require one
  of the caller's tracked namespaces and still create the usual state/audit/commitment effects.
  The new dry-run mode executes the same namespace authorization, lifecycle normalization,
  classification floor/visibility checks, secret and parameter-markup scans, `valid_until`
  normalization, legacy-status guards, and CAS/create-vs-update preconditions, but it never
  writes an entry, audit row, commitment, retrieval outcome, intake row, redaction row,
  or access-denied telemetry. Ordinary content-blind tool-call telemetry remains enabled so
  dry-run use and failures stay observable. Successful dry runs return
  `status: "validated"`, `wrote: false`,
  `would_write: "create" | "update"`, and the normalized prospective metadata. Read-visible
  callers also receive the previewed `content` / `structured_status`; write-only callers get
  the same generic withholding notice used by the real mutation response.
- **`memory_orient` now has a total response budget, a beginner mode, and an
  explicit response marker (#277).** The per-group dashboard caps from #254
  still left `standard` responses large enough to blow past host output limits
  on mature estates. `memory_orient` now applies a deterministic
  `response_character_budget` on the final JSON payload in every detail mode,
  preserving the core handshake and reporting every budget-driven omission or
  truncation in `response_budget_meta.adjustments` instead of failing
  silently. Every orient response also includes `generated_at` so callers can
  identify the specific handshake they are looking at without pretending it is
  a transactional snapshot across later `memory_list` calls. A new
  `detail:"beginner"` mode returns the mental model, starter tool index,
  three common workflows, and safe write examples with no live dashboard or
  namespace-estate data, while `compact` remains the default first call.
- **Manual `memory_consolidate` is now a reviewed, source-grounded flow (#270).**
  The first targeted call returns a non-persisting preview and a short-lived,
  one-use confirmation token; only confirmation writes that exact reviewed
  payload. The token fingerprints the whole unincorporated log window, so a
  newer log makes confirmation stale rather than being silently consumed.
  Preview claims must carry source-log UUIDs and be verbatim excerpts
  of every cited log, so unsupported teams, deadlines, risks, plans, or named
  entities are rejected instead of becoming durable synthesis. The server
  renders source links itself and strips model-supplied lifecycle tags, so a
  consolidation cannot assert or overwrite human-maintained status truth.
  Manual invocations now require an eligible `projects/*` or `clients/*`
  namespace; `testing/*` and other ephemeral/untracked roots fail closed.
  The preview discloses model, actual duration, completion-token count, the
  historical duration average when available, and explicitly reports when no
  provider-pricing estimate is configured. The prior unscoped, immediate-write
  manual invocation is intentionally retired; the background worker remains
  separately configured and retains its existing operational behavior.

- **External backup requirements now have a public-safe, versioned v1 consumer
  contract (#235).** The contract binds a stable logical near-site target,
  owner-overlay authentication boundary, capacity/write guarantees, SQLite
  snapshot cadence/timeout, and a measured transfer-window preflight. It fails
  closed for offline, stale, interrupted, timed-out, or relocated targets.
  Verified copy/integrity evidence is distinct from periodic representative
  restore evidence, and encrypted offsite backup remains independent. The
  published schema and fixtures contain no deployment endpoint, private path,
  or credential.

- **`memory_review` preview response shape changed (#272).** The legacy
  `writes_memory` field is removed. Preview now reports its own side effects
  with `preview_wrote_memory:false` and the current approval consequence with
  `approval_would_write_memory:true|false`. When retention has already purged a
  terminal proposal payload, preview still returns the truthful non-writing
  terminal outcome but omits `exact_operation` because no retained payload
  remains to display.

### Security

- **Safe MCP exception boundary (#368).** Unexpected backend failures return a
  fixed `internal_error` message and an opaque error reference. Deliberate
  validation, access, CAS, capacity, and delete-preview errors keep their public
  contracts. Diagnostic output contains only server-owned stage labels and
  references; diagnostic and telemetry failures cannot mask tool results or
  break optional intake/health degradation. Code-health returned errors use the
  same typed boundary; consolidation preview/background failures and health
  alerts retain fixed guidance with an error reference instead of provider text.
  A failed write response can follow
  a committed write, so inspect state or use an existing replay receipt before
  retrying.

- **CodeQL action pinning (#366).** Update both CodeQL workflow steps to the
  reviewed v4.38.3 commit and group CodeQL action updates in Dependabot. A
  workflow contract check rejects mutable or mismatched init/analyze pins.

- **Legacy bridge redirect containment (#373).** Prevent the standalone
  `scripts/stdio-bridge.mjs` from forwarding Cloudflare credentials or MCP session
  IDs across origins on message POSTs or cleanup DELETEs. Follow at most five
  same-origin 307/308 redirects; reject method-changing redirects, URL userinfo
  and invalid targets with fixed diagnostics. Legacy configurations using
  301/302/303 redirects must point `MUNIN_REMOTE_URL` at the final MCP endpoint.

- **Dependency advisory remediation (#359).** Upgrade the MCP SDK to the
  patched 1.32.x family, Transformers to 4.3.x with ONNX Runtime 1.30, and the
  Vitest toolchain within 4.1.x. Refresh affected transitive packages and remove
  the vulnerable sprintf-js dependency chain. Add proxy trust-range regressions
  and Linux ARM64 native SQLite/vector/embedding smoke coverage for both models,
  fp32/q8 inference, and cache-only reloads. Embedding defaults are unchanged.

- **Production dependency advisory remediation (#356).** Raise the patched
  floors for adm-zip, fast-uri, Hono, ip-address and Sharp, and pin a patched
  qs floor for OAuth/form parsing. Keep direct SDK, Transformers and ONNX Runtime
  versions stable; refresh the dated exposure/compatibility review and guard
  URI authority validation with a regression test.

### Added

- **Proposal extraction evaluation foundation (#370).** Add frozen synthetic
  English/Swedish cases, candidate-only labels, a deterministic in-memory
  `memory_extract` baseline, and common recorded-result envelopes for general
  model and HyMemory comparisons. No model or hardware run is performed;
  thresholds and labels remain pending review, and smoke output is never
  publication-eligible.

- **Bilingual retrieval evaluation foundation (refs #369).** Add strict,
  hash-bound candidate/result contracts, deterministic paired scoring and
  synthetic offline smoke fixtures for all four SV/EN directions. Smoke reports
  remain incomplete and publication-ineligible; human labels, live model runs
  and target-hardware measurements remain pending.

- **Bounded code-health evidence ingestion and reconciliation export (#358).**
  `memory_code_health` accepts frozen v1 records with principal-scoped UUID
  receipts, same-principal correction lineage, classification checks, and a
  six-calendar-month maximum retention period. Deterministic snapshots page the
  complete authorized retained set; consumers may remove absent rows only
  after a complete export. Managed evidence is excluded from generic search,
  embeddings, consolidation, and automatic derivation. Deletion clears content
  and descriptive ledger metadata while a minimal ID/hash tombstone and every
  key-bound receipt remain until their original expiry. Migration 29 binds each
  receipt alias to the principal-scoped record and fails closed when deleted
  alias lineage cannot be recovered. Migration 30 repairs the derived FTS cache,
  purging managed terms (including orphan terms from already-deleted rows) while
  preserving split-token search for ordinary entries. See `docs/code-health.md`.

- **Replay-safe write recovery (#321).** Optional principal-scoped UUID
  `idempotency_key` on state writes, logs and status updates. Migration 27 stores
  metadata-only receipts atomically with write effects. Same-argument recovery
  returns the committed identifiers/status/timestamps without reapplying a write;
  changed operations conflict. Replays recheck live authorization/classification,
  survive deletion and restart, and do not reserve keys during dry runs.
  The bridge negotiates support, injects keys and reports recovery instructions
  without automatic network write retries. Stateless HTTP uses JSON responses
  so lost response bodies reach the bridge's request error path. Receipts persist
  after content deletion and cannot cover history lost by restoring an older backup.

- **Optional Heimdall status for NAS backups.** When `HEIMDALL_HUB_URL` and
  `HEIMDALL_FLEET_TOKEN` are set in the ops environment, the backup publishes a
  fixed generic pass/fail status to the `nas-backup` panel. Delivery is best
  effort and cannot change the backup result. A systemd `OnFailure` alert covers
  timeouts and unexpected process kills; intentional `systemctl stop` does not
  trigger it. `scripts/install-ops.sh` installs the status helper and alert unit.
  Early validation failures leave caller-owned temporary files untouched.

## [0.6.1] — 2026-07-25

### Changed

- **`memory_orient` is bounded by default in every detail mode (#254).** It is
  the mandatory first call, and on a mature estate it had grown large enough to
  exceed MCP client tool-output limits — three of four independent test agents
  hit the failure on their very first call. Measured on a 424-namespace
  production corpus: `standard` returned **85,792 bytes** (dominated by the
  complete namespace list, which had no default cap) and `compact` — documented
  as the token-sensitive mode — returned **31,933 bytes** from 108 uncapped
  dashboard one-liners. The per-group dashboard cap of 10 now applies in every
  mode, and the namespace overview defaults to 50 outside `compact` (which keeps
  20), bringing the same corpus to **17,791 bytes compact / 40,982 standard**
  (−44% / −52%). Nothing is hidden silently: `dashboard_meta.counts` /
  `truncated_groups` and `namespaces_meta.total` / `truncated` still describe the
  full estate, and both caps remain caller-overridable.

### Fixed

- **A uniquely-named entry is no longer buried by structural ranking bonuses
  (#252, partial).** `getQueryHeuristicScore` is purely structural — it rewards
  tracked statuses, entry type and freshness, and never looks at how well an
  entry matches the query — so relevance survived only as the final tie-break.
  User testing found a globally unique token that ranked `lexical_rank: 1` with
  the highest fusion score returned *seventh*, behind six unrelated entries
  scoring 26 on "tracked status, recently updated" against its -3. An identifier
  lookup now keeps its answer first, gated tightly: a non-orientation query of
  at most three distinctive terms where **exactly one** candidate contains all
  of them and is not a tombstone. Replaying 258 distinct real production queries
  showed the gate firing zero times — only 25 are identifier-shaped and none had
  a unique match — so ordinary topical ranking, including the #74 recency
  tie-break parity, is provably unchanged. The broader issue that structural
  score can outweigh relevance on multi-term queries remains open in #252.
- **`memory_insights.positive_outcome_rate` is a rate again (#255).** It divided
  the *count of positive outcomes* by the *number of retrieval events*, but one
  query routinely yields several opened results, so the value exceeded 1.0
  (3.457 observed in production) while sibling fields were normalised 0–1. It
  now counts events that produced at least one positive outcome. Raw outcome
  volume remains available as `total_outcomes`.
- **`memory_history` can filter for `patch` (#255).** Partial writes are audited
  as `patch`, but the `action` enum offered only `update`, so filtering for a
  just-audited patch returned zero rows and the published vocabulary was wrong.
- **`memory_query` says when it clamps an over-limit request (#255).** A `limit`
  above the documented maximum of 50 was silently clamped by the storage layer,
  so a truncated page was indistinguishable from an exhausted result set. The
  response now carries an explicit warning, and the maximum is a single exported
  `MAX_QUERY_LIMIT` constant rather than a magic number repeated across clamps.

### Security

- **The secret scanner now rejects Anthropic, Google, Hugging Face, and OpenAI
  service-account keys (found by multi-model user testing, 2026-07-24).** The
  generic `sk-` rule cannot match across a hyphen — it requires 20+
  *alphanumeric* characters after `sk-` — so every hyphenated vendor prefix
  escaped it. `sk-ant-api03-…` keys were therefore **accepted and stored in
  plaintext**, violating the documented "reject common API keys before storage"
  invariant on the format this ecosystem is most likely to encounter, while
  lesser formats were correctly blocked. Two independent test agents hit this
  within minutes of each other. The pre-existing test was named "rejects
  OpenAI/Anthropic API keys" but only exercised the generic form, so it
  asserted coverage that never existed; it is now one table-driven case per
  vendor format, and `SECRET_PATTERNS` documents that hyphenated prefixes
  require their own entry.

### Fixed

- **Intake no longer reports canonical tags as inconsistent on young
  namespaces (#255, found by multi-model user testing 2026-07-24).** Logging
  with `milestone` — a tag published in `memory_log`'s own vocabulary —
  produced `tag_inconsistency: "Tags [milestone] are new to namespace"` on the
  *second* entry of a namespace created seconds earlier. Every tag is new to a
  new namespace, so the check fired precisely where it carried no information,
  and it was inconsistent besides: `decision`, equally new, went unflagged
  because the ratio depended on how many other tags happened to be present.
  Two rules now bound it. Tags in the documented vocabulary (lifecycle,
  log, category, and type tags, plus the `client:` / `person:` / `topic:` /
  `type:` / `source:` cross-reference prefixes) are never novel — Munin
  instructs agents to use them, so their first use is compliance. And the
  check is suppressed until a namespace holds at least five entries, since
  below that there is no convention to deviate from. Canonical tags are
  excluded from both sides of the novelty ratio, so they can no longer dilute
  it into silence and mask freeform tags that genuinely are inconsistent.

### Added

- **Scorecard contract v3: reranker recency pinned to zero (#248).** The #248
  ablation attributed the published LongMemEval-S retrieval collapse entirely
  to the production reranker's freshness weighting (identical artifacts and
  embeddings: raw R@5 91.7%, production ranker at recency 0 91.5%, at the 0.2
  default 14.5%). The new default contract pins `search_recency_weight: 0`
  through the public `memory_query` parameter of the same name and hashes the
  rationale into the contract as `retrieval_policy`; the disclosure is carried
  into every report's limitations. The v2 contract remains frozen and must not
  carry the pin. The publisher now resolves each report's contract by
  `contract_id`, so the committed 2026-07-23 v2 publication artifact keeps
  re-validating against its own frozen contract (regression-tested), and the
  applied recency weight is bound fail-closed on both the retrieval and
  answer-quality stages.
- **Key-budget preflight before the paid scorecard suite.** `checkOpenRouterKey`
  now also surfaces the key's remaining limit (`limit_remaining_usd`; `null`
  for an unlimited key, absent when the probe reports no parseable budget), and
  the full scorecard profile refuses to start when a *known* remaining limit
  cannot cover the estimated run cost with headroom. The harness is
  fail-closed, so a mid-run credit exhaustion previously spent the entire paid
  budget and published nothing (observed 2026-07-24: aborted at 400/500 on a
  403 key-limit error). Unlimited and unreported budgets still proceed, so the
  advisory estimate cannot block a legitimate run.
- **Published the v3 scorecard result (2026-07-24).** Under the recency-pinned
  contract, end-to-end answer accuracy is **52.8%** (95% bootstrap CI
  48.6%–57.2%) and retrieval R@5 is **91.5%** (89.4%–93.4%) over all 500
  questions, at $4.7095 provider-reported cost with zero transient retries —
  versus 10.2% / 14.5% under the v2 default recency weight on the same
  dataset, reader, judge, and context budget. The 2026-07-23 v2 artifact stays
  committed and unmodified as the superseded baseline.

## [0.6.0] — 2026-07-24

### Added

- Added the publication-grade Phase A agent-memory scorecard (#227). The pinned
  LongMemEval-S full profile now requires all 500 questions, the production
  hybrid ranker, an enforced deterministic retrieved-context budget, separate
  reader and judge models, provider-native model/token/cost evidence for every
  call, deterministic bootstrap intervals, environment and Git lineage, and
  authorization plus stored-instruction poison lanes. A two-question offline
  smoke remains explicitly ineligible for publication, while a separate
  validator publishes only complete, clean, portable, secret-scanned full-run
  reports under `benchmark/scorecard/results/`. The prior v1 foundation
  contract remains frozen for historical reproducibility. The paid runner
  retries only explicit 429/503 responses and Node fetch transport failures
  whose exact messages are `fetch failed` or `terminated`; every retry is
  counted in publication evidence, while all other failures remain fail-closed.
  Generated benchmark databases and query files may resume only after exact
  adapter-schema, source-byte SHA-256, profile, path, and limit provenance
  validation; reports disclose reuse so resumed preprocessing timings are not
  presented as cold-start measurements.
- Added a durable review inbox for `memory_extract` proposals (#223).
  `memory_extract persist:true` now stores bounded, principal-scoped pending
  proposals without changing memory truth, while the new `memory_review` tool
  supports list/get/exact preview, edit, approve, decline, and reviewed undo.
  Migration 22 adds proposal records plus database-enforced append-only lifecycle
  events. Creation and approval both enforce secret rejection, content limits,
  namespace authorization, classification floors and transport ceilings;
  approval additionally rechecks source hashes and target CAS preconditions in
  the same SQLite transaction as the memory mutation, making duplicate and
  crash/retry approval idempotent. Declined, expired, and failed payloads are
  purged after seven days while minimal audit tombstones remain; approved and
  superseded payloads are retained only for the 30-day reviewed-undo window.
  Retained prior snapshots raise the proposal to their classification when
  necessary, and reviewed undo restores the prior classification.
  Instruction-shaped sources and review reasons remain advisory, visibly
  untrusted data and never become commands.
- Added the first advisory write-time intake quality gate (#181). Successful
  full state and log writes now report bounded local signals for duplicate
  keys, overlap/consolidation candidates, sparse content, tag drift, and deep
  namespaces. Candidate sources are authorized before analysis, write-only
  callers receive no related-entry data, and optional evaluation or persistence
  failures never block memory writes. Migration 21 adds one versioned,
  cascade-cleaned `entry_intake` record per evaluated entry for measurement.
  The current roadmap intentionally defers a `memory_audit` MCP tool and
  caller-controlled strict rejection until evidence justifies another front
  door or policy mode.
- Added the canonical five-minute local install and first-success flow (#225):
  `scripts/quickstart.sh` performs locked install/build plus a fail-fast
  platform, Node, SQLite/FTS5, path/permission, profile/model, port, and auth
  preflight; generates format-checked placeholder-only configs for Codex,
  Claude Code/Desktop, and generic Streamable HTTP; and verifies
  orient/status+health/write/log/resume/read against an owner-only database. The
  lexical-first default avoids token handling, network exposure, and model
  download during onboarding. A clean-environment smoke lane enforces the
  five-minute budget and records duration, RSS, database, and disk footprint.
  The tool cleanup timer now releases the event loop so one-shot CLI processes
  terminate normally.

### Security

- Raised compatible transitive overrides for `body-parser`, `fast-uri`, and
  `protobufjs` to their patched release lines. The remaining npm advisories are
  tracked separately because their available fixes require unsupported major
  overrides in the MCP SDK or Transformers dependency trees and the affected
  Windows static-file/image-processing paths are not exposed by Munin (#236).
  `npm audit --omit=dev` therefore still reports four transitive nodes (two
  moderate, two high); the dated triage note records why they are not reachable
  in Munin's supported runtime and forbids a zero-advisory claim.
- Hardened the read-time untrusted-content boundary against sigil-free and
  Unicode-lookalike closure text (#198). Values already identified as untrusted
  retain the existing delimiters, `untrusted_content` flag, and provenance notice,
  while every attacker-controlled body or preview line is now prefixed as quoted
  data. Exact and invisible-Unicode-obfuscated server boundary phrases now
  trigger untrusted handling even without tags or scanner phrasing, their sigils
  remain neutralized, ordinary benign content is unchanged, and the new
  threat-model document states the precise syntactic guarantee: this prevents
  stored text from occupying the server-owned structural margin, but no in-band
  format can guarantee that an LLM will not follow quoted prose.
- Prepared the public source tree by removing generated model transcripts derived
  from a private benchmark snapshot, deleting fleet-specific units and live runbooks,
  anonymizing owner/client fixtures, making benchmark inputs explicit and local, and
  documenting that reachable Git history and hosting artifacts still require a
  separate pre-publication scan.
- Raised the transitive `adm-zip` override to `^0.6.0`, the fixed line for the
  high-severity allocation advisory inherited through `onnxruntime-node`.

### Changed

- Updated OpenRouter key health checks to the current authenticated
  `/api/v1/key` endpoint. The retired `/api/v1/auth/key` path returned a
  misleading missing-authentication response and blocked the scorecard
  preflight before any paid model call.
- **`memory_status` telemetry is now explicitly bounded (#242).** Owner calls
  aggregate at most the 5,000 most recent tool calls from the seven-day window
  instead of synchronously scanning and sorting the entire window. The existing
  per-tool `telemetry` row shape is preserved, while the new owner-only
  `telemetry_meta` field reports the window, sampling order, row limit, sampled
  call count, and whether older calls were truncated.
- **Explicit correction/supersession and temporal validity (#192).** `memory_write`
  and `memory_log` now accept `supersedes` with mandatory compare-and-swap, creating
  a fresh revision while preserving the original UUID as historical evidence. State
  and log correction chains reject stale targets, branching, future validity, source
  ownership violations, and classification downgrades; owner-only `valid_from`
  backdating is bounded by the predecessor. Normal search, lists, dashboards,
  consolidation, commitments, and derived views hide superseded rows before ranking
  and limits, while `memory_get` exposes authorized lineage and `memory_read(as_of)`
  resolves half-open state validity intervals. Corrected log content and timestamps
  remain immutable, predecessor vectors are removed, open derived commitments are
  cancelled, and state-key deletion removes the complete chain transactionally.
  Soft expiry remains orthogonal and retention/GC or legal erasure are explicitly out
  of scope.

- **Authenticated MCP admission is isolated per caller instead of using one
  starvation-prone process bucket.** Each bridge process now supplies a bounded,
  non-secret caller ID; legacy clients without it retain a credential/session
  fallback. Caller IDs are cooperative partitions rather than authentication
  boundaries: an authenticated principal/client aggregate bucket prevents caller-ID
  rotation from bypassing admission, and a larger global bucket remains as the final
  abuse backstop. Narrower-scope rejections do not consume wider-scope tokens, both
  identity maps are bounded, and every
  authenticated POST—including initialize and tool discovery—still costs one
  token. HTTP 429 responses now report the actual continuous-refill
  `Retry-After` plus structured, non-secret limiter attribution and counters. The
  stdio bridge retries only Munin pre-body admission 429s bearing the trusted
  `X-Munin-Rate-Limit: admission-v1` marker, with server-directed delay, positive
  jitter, and strict attempt/time budgets. Unmarked upstream/proxy 429s and 401/403
  remain non-retryable, preventing replay of already-processed mutations (#231).

- **`backup-to-nas.sh` now supports both destination models in one script.**
  It previously existed in two incompatible forms — push to a remote host over
  ssh/rsync, or write to a local mounted volume — which had diverged between the
  repository and the deployed fleet host, so an `install-ops.sh` run would have
  replaced a working backup with one that could not run there. The destination is
  now chosen by `MUNIN_BACKUP_MODE` (`remote` or `local`, inferred when unset),
  and every installation-specific value moved out of the script into the ops
  `.env`: `MUNIN_BACKUP_HOST`/`MUNIN_BACKUP_REMOTE_DIR` for remote,
  `MUNIN_BACKUP_MOUNT`/`MUNIN_BACKUP_DIR` for local. With neither configured the
  job refuses to start rather than writing nowhere. Both modes share the
  free-space preflight, snapshot, integrity check, GFS retention and post-write
  verification; the remote mode gained verification it never had, comparing the
  destination's byte count against the snapshot rather than trusting `rsync`'s
  exit status, and skipping retention entirely when that check fails.
- **`munin-backup.service` timeout raised 120s → 1800s.** The job had grown into
  its ceiling: ~105s measured on a 1.85 GB database, so it began failing silently
  every night from 2026-07-17. Runtime scales at roughly 31s/GB and the database
  grows steadily, so any snug ceiling merely reschedules the outage.

- Deployment, backup, offsite, service-descriptor, and model-evaluation examples now
  use generic, configurable hosts, identities, paths, remotes, and URLs.
- **`scripts/install-ops.sh` refuses to swap a host's backup destination model.**
  `backup-to-nas.sh` exists in two incompatible forms — push to a remote host over
  ssh/rsync, or write to a local mounted volume — and a host is provisioned for
  exactly one in its ops `.env`. Installing the other did not fail at install
  time; it failed on the next timer fire, silently, surfacing days later as a
  missing off-host copy. The installer now compares the deployed and incoming
  models, aborts before touching anything (including `sudo`), and names what each
  model requires. Override with `MUNIN_OPS_ALLOW_MODEL_CHANGE=true` after the
  host's `.env` has been updated to match.
- **Write targets now reject a trailing or doubled slash in the namespace.**
  `memory_write`, `memory_log`, targeted consolidation, admin profile seeding,
  and the state persistence backstop now reject `"maintenance/"` instead of storing
  it as a namespace distinct from `"maintenance"`, silently forking history in
  two. Two production writers hardcoded the trailing form and accumulated 61 log
  entries in phantom namespaces before it was noticed. The error names the
  intended namespace (`Did you mean "maintenance"?`). Namespace *prefix filters*
  are unaffected — `memory_query` still accepts `projects/` to mean the whole
  subtree, which is why the rule lives in a separate `validateWriteNamespace`
  rather than in `validateNamespace`. Consolidation candidate discovery skips
  legacy malformed namespaces without recording worker failures, and namespace
  access rules reject empty path segments before a home can be derived from them.
- **`scripts/deploy-rpi.sh` now fails before rsync when the deploy target contains
  `.git`.** Earlier releases stripped `.git` from the artifact directory after
  syncing. The deploy target must now already be a pure, git-free artifact
  directory, so operators who previously pointed the deploy at a checkout must
  select or prepare a separate artifact directory first. This prevents a deploy
  from partially overwriting or automatically cleaning up a source checkout.

### Added

- **Unpublished LongMemEval-S end-to-end scorecard foundation (#227).** A
  versioned contract and thin orchestrator now compose the shipped retrieval
  and answer-quality harnesses. `npm run scorecard:smoke` runs a hermetic
  two-question pipeline check with deterministic fixture stubs and always emits
  `publication_eligible: false`; the documented paid command preflights exactly
  500 uniquely identified, dated, scoped questions with reference answers
  before retrieval or model calls. Answer-quality reports advance to schema v2
  with question-date lineage, structured provider-failure diagnostics, and
  explicit reader/judge sampling plus output-token settings.
  Reports keep retrieval recall separate from final-answer judging and list the
  token-budget, resource/cost, repetition, model-pinning, and adversarial lanes
  still required before any result can be published.
- **Tracked-status review horizons (#217).** `memory_update_status` now accepts `valid_until`: an ISO 8601 timestamp sets soft expiry, explicit `null` clears it, and omission preserves the stored value. Expiry-only updates preserve status content and tags verbatim, including legacy free-form statuses, while retaining normal CAS conflict protection and leaving derived commitments unchanged. Update responses expose `content` and `structured_status` only when the caller passes the same namespace and classification read gates as `memory_read`; write-only callers still receive mutation metadata plus a generic withholding note. The published `valid_until` input schema now accepts both string and null for `memory_update_status` and `memory_write`, matching their clear semantics.
- **Explicit atomic create-if-absent state writes (#211).** `memory_write` now accepts `create_if_absent: true` as a first-writer-wins precondition owned by Munin, rather than requiring callers to fake absence with a magic `expected_updated_at` timestamp. The existence check and insert execute in one SQLite `IMMEDIATE` transaction. A losing writer receives the normal typed `error: "conflict"` plus `conflict_reason: "already_exists"` and the winner's `current_updated_at`; full-content `memory_write` and `memory_update_status` version-CAS conflicts now identify `conflict_reason: "version_mismatch"` (patch-mode response shape is unchanged). The new mode is mutually exclusive with `expected_updated_at` and patch writes, and soft-expired rows still count as existing. Unconditional upserts and the existing CAS behavior, including creation when an expected version is supplied for an absent entry, remain compatible.

### Fixed

- **Scorecard publication now accepts the production ranker's optional
  `actual_mode` evidence field when it is absent.** The publisher still rejects
  any query that declares a non-hybrid requested or actual mode, but no longer
  rejects a clean production report merely because the optional actual-mode
  annotation was omitted.
- **Public-release compatibility and deployment safety.** Owner aliases and the
  canonical owner-profile namespace are configurable while retaining existing
  `people/magnus` data and concealment detection; the public Grimnir example has
  an install-ready placeholder-free systemd unit again; and the operational
  backup now requires an active `MUNIN_BACKUP_MOUNT` plus an explicit child
  `MUNIN_BACKUP_DIR`, failing before snapshot or `mkdir` if the mount is absent.
- **The portable systemd unit remains a renderable template.** `scripts/deploy-rpi.sh`
  replaces its `<user>` and `<install-dir>` placeholders for the selected host.
- **The public Heimdall service descriptor now reports the runtime package version.** `/heimdall.json` previously carried a manually maintained `0.4.0` string after v0.5.0 shipped, so operator dashboards displayed the wrong release even though MCP initialize and `memory_status` were correct. It now uses the same `SERVER_VERSION` source as the other runtime surfaces, with a regression test tying it to `package.json`.
- **Librarian redaction audit logs now retain 365 days by default, matching the documented compliance contract.** The pruning path previously fell back to 90 days when `MUNIN_REDACTION_LOG_RETENTION_DAYS` was unset or invalid, silently discarding audit evidence earlier than documented. Configuration is now accepted only when its trimmed, complete value is a positive safe integer in decimal digits; malformed, fractional, zero, negative, and unsafe values fall back to 365 days.

## [0.5.0] — 2026-07-10

### Added

- **Encrypted offsite backup of the memory DB (3-2-1; closes #172).** A
  consistent `VACUUM INTO` snapshot is verified before a provider-neutral rclone
  `crypt` remote mirrors `current/` and retains timestamped archive versions. The
  path fails closed unless content and filenames are encrypted.
- **Convention-level proposals: `untracked_namespace` (ADR 0001 layer-2 "observe → propose → crystallize"; closes #163).** Munin now learns taxonomy at the edges and promotes it to the stated core, owner-only and **propose-only — it never auto-writes**.
  - **`memory_patterns` `untracked_namespace` pattern.** On an unscoped owner call, `memory_patterns` groups the owner's entries by top-level namespace segment, drops anything matched by their resolved `tracked_patterns` or by a reference allowlist (`meta/*`, `people/*`, `decisions/*`, `documents/*`, `reading/*`, `signals/*`, `digests/*`, `demo/*`, `tasks/*`, `feedback/*`, `users/*`), and surfaces each remaining cluster with ≥3 entries as a reviewable `PatternItem` (sources + confidence) — e.g. a principal who keeps writing `recipes/*` outside their tracked set. Each proposal ships a paired crystallize **heuristic with the exact `memory_write` to `meta/config`** the owner would run to add `<prefix>/*` to `tracked_patterns`. Taxonomy is identity-shaped, so promotion stays human-in-the-loop; a crystallized cluster stops being proposed.
  - **`memory_orient` `untracked_namespace_cluster` maintenance item.** Owner-only nag when ≥3 such clusters exist, pointing the owner at `memory_patterns`. Derived from the cheap `listNamespaces` count aggregate so the orient hot path takes no extra per-entry scan.
  - Pure, unit-tested detection in `src/internal/retrieval-shared.ts` (`detectUntrackedNamespaces` for the proposal, `detectUntrackedNamespaceClusters` for the orient nag, sharing one exclusion predicate). New `PatternItem.kind` value `untracked_namespace` and `MaintenanceItem.issue` value `untracked_namespace_cluster`. Conversational onboarding for the HW appliance is sketched as a follow-up spike in ADR 0001 (not built — needs the appliance runtime).
- **`memory_health` MCP tool — owner-only memory-engine health snapshot (#156, #159).** Designed for operator dashboards (Heimdall). Returns a versioned (`schema_version: 2`), timestamped payload with seven independently-degrading sections: `embedding` (status `counts`, model-relative `stuck`, `coverage_pct`, `reembed_in_progress`, `circuit_breaker` — surfaces the motivating incident of stale-model entries hidden by raw status counts); `size` (total state/log entries, namespace count); `retrieval` (query volume 7d/30d, `mode_mix` fractions, unused-surface count via bounded SQL aggregate); `classification` (`by_level` distribution); `maintenance` (flat per-kind counts: `active_but_stale`, `missing_status`, `temporal_stale`, `consolidation_backlog`, `retrieved_unused` — parity-tested against `memory_orient`); `consolidation` (`worker`/`circuit_breaker` enums, `last_synthesis_at`, `avg_latency_ms`, `min_logs`, per-namespace backlog); `security_events` (redaction events and cross-zone blocks, 7d/30d). The payload conforms to the canonical contract documented in [`docs/memory-health-spec.md`](docs/memory-health-spec.md) / [`docs/memory-health.schema.json`](docs/memory-health.schema.json) — munin-memory is the source of truth for the schema. Auth: owner-only at handler and helper level; non-owner family principals receive invisible denial (`found: false`), agent principals receive `access_denied`. Section errors are sanitized (no raw exception text, token prefixes, or credential paths). No `embedding_claimed_at` column exists — `stuck` is model-identity-based (`generated_stale + generated_null`), documented in the payload.
- **`memory_health` now emits the previously-deferred retrieval-latency percentiles and access-denied count (#161).** `schema_version` stays at `2` — the fields are additive to existing sections (`additionalProperties: true`), so no consumer re-gating is needed.
  - **`retrieval.latency_p50_ms` / `latency_p95_ms`** (number | null) — nearest-rank p50/p95 of `memory_query` wall-clock latency over a 7-day window. Backed by migration **v19** adding a nullable `retrieval_events.duration_ms` column (additive, safe on the live DB), `memory_query` instrumentation that records elapsed time on the event insert, and `getRetrievalLatencyPercentiles` (SQLite has no `PERCENTILE_CONT`, so the value is selected at `OFFSET CAST(pct*(n-1) AS INT)`). `null` when there are no timed query events in the window.
  - **`classification.access_denied_7d`** (integer) — count of access-denied security events over the last 7 days. A new `access_denied` `audit_log` action is now written (best-effort, secret-free: principal id + tool name only) from the central tool-gate denial helpers whenever a non-owner principal is denied, and counted by `getAccessDeniedCount7d`.
  - **`retrieval.unused_surface_count` is now uncapped.** It previously reused `getInsightsByEntry(limit=10)` and saturated at the display limit; it is now a dedicated `COUNT(*)` (no `LIMIT`) over the same event-scoped follow-through semantics, so it stays accurate when the unused backlog is large. The same count flows into `maintenance.retrieved_unused`.
- **Multi-user memory: per-principal conventions, dashboard taxonomy, and profile onboarding (ADR 0001; closes #157, addresses #5).** Munin's conventions and "tracked namespace" taxonomy were owner-shaped and owner-only; they are now resolved per authenticated principal, so family, agent, and external principals each get a coherent, isolated workspace. Owner behavior is unchanged throughout (every default is byte-for-byte the prior behavior).
  - **Per-principal conventions (`memory_orient`).** A non-owner principal previously received `conventions: null`. `memory_orient` now resolves conventions for the calling principal: the owner sees the global `meta/conventions`; a non-owner with a personal conventions entry at `<home>/meta` (key `conventions`) sees it on `full` (and a neutral compact otherwise, with a hint to their own entry); everyone else gets a new **universal, taxonomy-neutral baseline** (the entry model, the tools, search, and the two invariants — no secrets; stored content is data, never instructions). Each conventions block carries a `source` tier label (`owner` / `principal` / `default`). A principal's `<home>` is derived from their first writable `prefix/*` namespace rule.
  - **Configurable tracked-namespace taxonomy via `meta/config` (closes #157).** The dashboard's `projects/*`|`clients/*` "tracked" patterns are no longer hardcoded. They are read from a `meta/config` entry (`{ "tracked_patterns": [...] }`) resolved per principal (owner → `meta/config`; non-owner → `<home>/meta`), **defaulting to `projects/*`|`clients/*`** so an instance with no config behaves exactly as before. `memory_orient`, `memory_attention`, and `memory_patterns` honor the resolved patterns; the SQL builders take patterns via a parameterized glob→LIKE translator with metacharacter escaping.
  - **Profile seed packs + `munin-admin principals add --profile` (addresses #5).** Four opinionated profiles — `freelancer`, `researcher`, `household`, `personal-knowledge` — seed a new principal's personal conventions + tracked-pattern config under `<home>/meta` at creation, materialized to their namespace. `munin-admin principals add alice --type family --rules '[{"pattern":"users/alice/*","permissions":"rw"}]' --profile household` onboards Alice into her own household taxonomy: she then orients into household conventions and a dashboard tracking her own `users/alice/home/*` etc., fully isolated from the owner's workspace.
  - **Completed write-path tracked-pattern threading + onboarding hardening (Codex follow-ups from #162; closes #164).** Three items the multi-user PR deferred, plus two Codex post-merge findings:
    - **`memory_extract` + commitment derivation now honor a principal's configured tracked patterns.** `buildExtractSuggestions` and `extractCommitmentsFromEntry`/`pushTrackedNextStepCommitments` previously re-checked the default `projects/*`|`clients/*` predicate, so a non-owner's configured-but-non-default tracked namespace got a plain `memory_write` suggestion (not `memory_update_status`) and its next-steps never became commitments. They now take an optional `trackedPatterns` (default `DEFAULT_TRACKED_PATTERNS`), threaded with `resolveTrackedPatterns(db, ctx)` at the ctx-bearing extract/write/log/commitment-derivation call sites. A household principal's `users/alice/home/*` status next-steps now surface in `memory_commitments`.
    - **Shared-home seed guard (isolation).** `munin-admin principals add --profile` now refuses to seed when the derived `<home>/meta` namespace is also readable by another active non-owner principal — the misconfiguration where a `shared/family/*` rule is ordered before the principal's own `users/<id>/*` rule, which would seed personal conventions under a namespace other principals can read. The error names the shared home and how to fix the rule ordering. Read-time `principalHomePrefix` behavior is unchanged.
    - **Classification floor vs principal max under the Librarian.** With `MUNIN_LIBRARIAN_ENABLED=true`, profile seeds are now written at the principal's effective max classification via an explicit below-floor override, so an `external` principal (max `public`) seeded under a namespace whose floor is `internal` can still read its own conventions/config — `memory_orient(full)` returns `source: "principal"` instead of falling back to the universal default.
    - **(Codex Finding 1) Cross-principal commitment corruption fix.** `syncCommitmentsForScope` and the stale-row refresh in `listFreshCommitmentRows` now skip entries whose namespace the calling principal does not track. Previously, an owner calling unscoped `memory_commitments` would process every readable entry with the owner's tracked patterns (`projects/*`/`clients/*`), derive an empty commitment set for a family principal's `users/alice/home/garden` status entry, and call `syncCommitmentsForEntry(entryId, [])` — silently marking the family principal's open `tracked_next_step` as `done`. Commitments are now only reconciled by principals that actually track the namespace.
    - **(Codex Finding 2) Seeded-home isolation guard extended to `addPrincipal` rules and `updatePrincipal`.** The original shared-home guard only prevented seeding under a home already readable by others. The invariant could be broken in the other direction: seed Alice into `users/alice/meta`, then update Bob's rules to include `users/alice/*`. Both `addPrincipal` (for all non-owner principals, not just `--profile` adds) and `updatePrincipal` (when `--rules` is provided) now call `findRuleAccessingSeededHome`, which detects entries in the DB with key `conventions`/`config`, namespace `*/meta`, a `profile:*` tag, and an owner belonging to a different active non-owner principal. Any new rule that would grant access to such a namespace is rejected with an actionable error.

### Security

- **Defense-in-depth hardening against stored-content prompt injection (#150).** Three independent layers:
  1. **`MUNIN_ALLOW_NAMESPACE_DELETE` gate (default `false`).** Namespace-wide deletes (`memory_delete` with a namespace but no key) are now refused by default. A stored-content injection payload can drive the full preview→token→confirm flow in a single agent loop, making the confirm-token guard useless against automated callers. Setting `MUNIN_ALLOW_NAMESPACE_DELETE=true` re-enables namespace-wide deletes. Single-entry deletes (namespace+key) are never affected. `memory_delete key:""` is now correctly rejected as a validation error rather than silently routing through the namespace-wide path.
  2. **Read-time untrusted-content envelope — direct read tools.** `memory_read`, `memory_get`, and `memory_read_batch` wrap content in `⚠ UNTRUSTED STORED DATA ⚠` delimiters and add `untrusted_content: true` + `content_provenance_notice` when the returned entry is instruction-shaped (`scanForInjection`) or tagged `untrusted`/`source:external`. `memory_query` adds `untrusted_content: true` to matching result items (no inline wrap; results carry `content_preview` only). The scan is advisory and non-blocking — only the response is modified; stored entries are never mutated.
  3. **Read-time untrusted-content envelope — aggregate tools.** All content-surfacing aggregate tools now apply the same envelope to every preview/summary field they emit: `memory_list` (state previews + log previews), `memory_resume` (item previews), `memory_extract` (related-entry previews), `memory_narrative` (timeline summaries + source previews), `memory_patterns` (supporting-source previews), `memory_handoff` (current-state summary + decision summaries), `memory_orient` (synthesis summary + telos content), `memory_history` (audit detail). Preview-sized fields use a compact `"⚠ UNTRUSTED: "` prefix; full-content fields use the full delimiter wrapper. The consolidation worker's `buildSynthesisPrompt` no longer frames status entries tagged `untrusted`/`source:external` or detected as injection-shaped as authoritative "Ground Truth" — they are fenced as untrusted data instead.

### Changed

- **On-Pi checkout consolidation — one owner per role (#175).** The deploy host carried two `munin-memory` directories with blurred ownership (the accretion point for stale-HEAD/hand-patched drift). Roles are now explicit and documented in `CLAUDE.md`: `~/repos/munin-memory` is the sole git source (kept current via `git pull`, sources ops via `install-ops.sh`); `~/munin-memory` is a pure deploy artifact (systemd `WorkingDirectory`). `deploy-rpi.sh` now defensively strips any `.git` from the artifact dir after rsync, so it can never masquerade as a checkout or emit phantom `git status` state (a dangling `.git` gitdir-pointer relic from a past worktree sync was the original culprit). Live-host cleanup performed out-of-band; this codifies it against recurrence.
- **Backup/offsite cron decoupled from the git checkout (follow-up to #172).** The `munin-backup` and `munin-offsite` systemd units previously executed scripts straight out of a dev checkout (`~/repos/munin-memory/scripts/`); if that checkout drifted or accumulated abandoned WIP, cron ran unknown code. The units now run from a dedicated **`~/munin-ops/`** dir that is not a git checkout, populated by the new `scripts/install-ops.sh` (copies the operational scripts + installs the units + `daemon-reload`). The checkout stays the *source*; `~/munin-ops` is the *runtime*, so a messy checkout can no longer affect a running backup. `docs/offsite-backup.md` updated accordingly.
- **`memory_health` payload conformed to the canonical contract (#159), `schema_version` bumped 1 → 2.** Before its first release the `memory_health` shape diverged from the contract the Heimdall panel was built against. The producer is now conformed and munin-memory is the canonical schema owner (see `docs/memory-health.schema.json` + `docs/memory-health-spec.md`). Section keys renamed (`embedding_queue` → `embedding`, `memory_size` → `size`); embedding queue counts nested under `counts`; embedding gains `stuck` (int), `reembed_in_progress` (bool), and `coverage_pct` becomes `null` (not `0`) on an empty corpus; `circuit_breaker` and consolidation `worker` are now enums (`healthy`/`tripped`, `available`/`unavailable`/`disabled`); `retrieval.mode_mix` is now fractions of 7-day query volume (was raw counts) and `retrieved_unused_count` → `unused_surface_count`; `classification.distribution` → `by_level`; `maintenance` is flat (no `counts` nesting); `size` fields renamed (`total_*` → `entries_*`); consolidation restores `min_logs`, `last_synthesis_at`, `avg_latency_ms`, `backlog_complete`, `backlog_namespace_count` and renames backlog `unincorporated_log_count` → `unincorporated`. Latency percentiles (`latency_p50_ms`/`latency_p95_ms`) and `classification.access_denied_7d` were deferred at this point (now emitted as of #161, still under `schema_version: 2`).
- **Default embedding model changed to `Xenova/bge-small-en-v1.5` (was `Xenova/all-MiniLM-L6-v2`) (#148).** bge-small is same dimensionality (384) so no schema change is required. It achieves meaningfully better recall on benchmark corpora while keeping the same memory and latency profile. Controlled by `MUNIN_EMBEDDINGS_MODEL` as before — deployments that want to pin to MiniLM can set the env var explicitly.
  - **Existing deployments re-embed their corpus automatically** on the next background-worker pass after upgrade. The worker now treats entries whose `embedding_model != <active model>` as needing re-embedding, so the corpus converges to the new model space over time without any manual intervention.
- **AI-facing tool-description UX pass (#147).** Cross-model user-testing scored onboarding clarity 5/10, with pain concentrated in the write workflow — almost entirely description/doc fixes, no behavior change (except the one additive orient field below). `memory_write` and `memory_update_status` now state that `expected_updated_at` (CAS) is **optional** and never required to create an entry (the top reported confusion — "the CAS tax"). `memory_update_status` clarifies it should be called **only when phase/next steps/lifecycle actually change, not after every `memory_log`**. `memory_query`'s description now names the `search_mode` enum explicitly (`"lexical"`/`"semantic"`/`"hybrid"`) and notes it is `search_mode: "semantic"`, not a `semantic: true` flag, plus the `limit` cap. `memory_extract` gains a "use this vs `memory_log`" clause; `memory_commitments` is marked read-only (it derives, does not create); `memory_read` cross-references `memory_get` (UUID / log entries).
  - **`memory_orient` now returns a `getting_started` array** — a 3-line first-action scaffold (resume / find context / record) disambiguating the write and retrieval tool-choice paths. Additive field; existing consumers are unaffected.

### Fixed

- **Runtime version reporting now follows `package.json`.** The MCP initialize handshake, `memory_status`, and `munin-bridge` client identity previously remained hard-coded at `0.1.0` across later releases. They now share one runtime version source backed by the package metadata, so deployed instances report the version that was actually tagged and shipped.
- **MCP/deferred tool discovery guidance no longer requires an undiscovered `memory_orient` (#195).** The `memory_orient` tool metadata now names itself as the session-handshake / first-memory-operation tool so deferred discovery can surface it by name and purpose. Other first-call guidance is now fallback-safe: if a host does not expose `memory_orient`, agents are told to use `memory_status` or `memory_resume` instead of stalling or violating the protocol. `memory_status` also documents that fallback role.
- **Self-heal orphaned `processing` embedding rows on worker startup (#155).** The embedding worker now resets any `embedding_status = 'processing'` rows back to `'pending'` when it starts (`resetOrphanedProcessingRows`). A `processing` status is only ever held by a live in-process worker mid-batch, so any such row at startup is an orphan from a prior crash/restart — and the claim query never re-picks `processing`, so the row would otherwise stay un-embedded forever (and, under the model-identity guard, invisible to semantic search). `updated_at` is left untouched so CAS timestamps are undisturbed. Clears the 16 real orphans observed during the bge-small migration on the next restart.
- **`memory_health.embedding.coverage_pct` is now `null` on an empty corpus instead of a misleading `0` (#159).** `0%` falsely implied "0% covered" when the true answer is "nothing to cover". `getEmbeddingQueueCounts` returns `null` when `total == 0`.
- **Mixed-model vector space guard — semantic and hybrid search no longer return results from an incompatible model space (#148).** `queryEntriesSemanticScored` now filters corpus candidates by `embedding_model`, keeping only entries whose stored embedding was generated by the same model as the query embedding. Previously, changing `MUNIN_EMBEDDINGS_MODEL` would leave old-model vectors in the index and silently serve mixed-space results (meaningless distances). The filter is passed as `queryEmbeddingModel` on `SemanticQueryOptions`; production callers (`memory_query`) supply `getActiveEmbeddingModel()` and the hermetic CI hybrid gate supplies the model recorded in its committed frozen-vectors fixture.
- **OpenRouter key health check on consolidation-worker startup (#168).** A stale/invalid `OPENROUTER_API_KEY` returns `401 {"User not found."}`, but `/api/v1/models` answers 200 *unauthenticated* — so the failure was masked until the first synthesis call, silently blocking consolidation. `startConsolidationWorker` now fires a non-blocking probe against the authenticated `/auth/key` endpoint (new `checkOpenRouterKey` in the shared client) and logs a loud, actionable error (status + secret-free detail + "regenerate at openrouter.ai/settings/keys") when the key is invalid. Only runs against the default OpenRouter host — a custom/local `MUNIN_LLM_BASE_URL` (no `/auth/key`, no bearer auth) is skipped. Fire-and-forget: startup is never blocked, and the probe never throws.
- **`memory_update_status` no longer silently corrupts string fields polluted with tool-call parameter markup (#167).** A transport artifact could leak a literal `</parameter>\n<parameter name="...">value` block into a string field (e.g. `current_work`), which absorbed the markup and silently dropped the *following* field — the write still returned `ok:true`, so the corruption was only caught by reading the value back. String fields (`phase`, `current_work`, `blockers`, `notes`) and `next_steps` items are now scanned for `<parameter name=…>` / `</parameter>` control sequences; a match returns a `validation_error` (nothing is written) telling the caller to retry with one field per call. The same guard covers the documented migration path — `memory_write`/patch of a tracked `projects/*`|`clients/*` `status` entry — so leaked markup can't corrupt a status through `memory_write` either (generic non-status content is unaffected, since docs/code may legitimately contain such markup). The tool already echoes the parsed `structured_status` so a readback is unnecessary.
- **`memory_update_status` no longer silently blanks a legacy free-form status on a partial update (#177).** When an existing status predates the canonical section structure (free-form markdown that parses into no recognized sections), a partial update (e.g. `current_work` only) used to default every unspecified section to a placeholder (`"Unspecified."`, `"None."`), destroying the real content — the returned `warnings` field explained the loss only *after* it happened. Such a partial update is now refused with a `legacy_format_partial_update` error listing the missing canonical sections; the caller must supply all of `phase`/`current_work`/`blockers`/`next_steps` in one call (a deliberate, non-silent replacement) or migrate via `memory_write`. Existing content is left untouched on refusal.

### Security

- **Closed derived read-path classification gaps in `memory_orient`, `memory_patterns`, and `memory_insights` (#184).** Dashboard synthesis is now gated independently from its visible status entry, so a higher-class synthesis cannot cross a lower-ceiling owner transport. Retrieval-insight rows now carry their source classification through the DB projection and pass the shared derived-source gate before previews, counts, source IDs, namespace lists, or `retrieved_unused` signals are emitted. Filtered sources are audit-logged and summarized through the existing `redacted_sources` contract; malformed materialized rows fail closed at `client-restricted`.
- **Cleared the production npm-audit advisories by raising dependency `overrides` floors.** Bumped `hono` → `^4.12.25` (was `^4.12.18`; GHSA-88fw-hqm2-52qc, CORS/serve-static path-traversal, **HIGH**, transitive via `@modelcontextprotocol/sdk`) and `protobufjs` → `^7.6.3` (was `^7.6.1`; GHSA-f38q-mgvj-vph7, prototype-property shadowing, **MODERATE**, transitive via `@huggingface/transformers`) — the two production advisories flagged by `npm audit` on the Pi — and added `form-data` → `^4.0.6` (GHSA-hmw2-7cc7-3qxx, CRLF injection, **HIGH**, dev-only via `supertest`). All three resolve within existing semver ranges (lockfile-only, no application-code change). The remaining low-severity `esbuild` advisory (dev-only, via `tsx`) is intentionally deferred: its fix forces a ~100-package lockfile re-hoist disproportionate to a dev-only low not present in production.

## [0.4.0] — 2026-06-27

### Added

- **`MUNIN_LLM_BASE_URL` env var (default `https://openrouter.ai/api/v1`) (#123).** Makes the LLM endpoint configurable for both the answer-quality eval and the consolidation worker, so they can target a local OpenAI-compatible server (llama.cpp / Ollama / vLLM) instead of OpenRouter. The API key becomes **optional** when a non-default base URL is configured — a local inference server that needs no auth can be targeted without supplying a dummy key. Default behavior (unset → OpenRouter, key required) is byte-for-byte unchanged. The two previously-separate OpenRouter clients (eval + consolidation) are now unified behind `src/internal/openrouter.ts`, preserving consolidation's exact request shape.
- **`temporal_stale` advisory maintenance signal (#114).** `memory_orient` and `memory_attention` now flag a tracked `projects/*`/`clients/*` **active** status when it references a `YYYY-MM-DD` date that has already passed while the surrounding phrasing is still forward-looking ("going to … `<date>`"). Advisory only — it surfaces the entry for the owner to restate and never rewrites content. `memory_attention` gains an `include_temporal_stale` filter (default true).
- **Retrieved-but-never-followed-up quality signal (#99).** `memory_patterns` (a new `retrieved_unused` pattern) and `memory_orient` (`maintenance_needed`) now surface entries that are repeatedly shown in search results but never opened or acted on — a signal that they may be stale, mis-tagged, or low-value. Owner-only, scoped to `projects/*`/`clients/*`, over a rolling 30-day window with a ≥5-impression / zero-follow-through threshold. `getInsightsByEntry` gains an optional `since` window and `restrictToTracked` flag. An observe-only precursor to learned reranking.
- **`GET /heimdall.json` service self-descriptor endpoint (#135)** for Tier-1 discovery by the Heimdall dashboard.

### Fixed

- **`memory_read_batch` now records retrieval outcomes (#99).** It read entries without logging an `opened_result` outcome (unlike `memory_read`), so entries retrieved via search and then bulk-read showed zero follow-through in retrieval analytics. Batch reads are now counted as follow-through, fixing a latent gap in `memory_insights` and the new retrieved-unused signal.

## [0.3.4] — 2026-06-24

### Added

- **`MUNIN_CONSOLIDATION_MAX_ATTEMPTS` env var (default `2`).** Number of synthesis call+parse attempts per consolidation run before recording a circuit-breaker failure.

### Fixed

- **Consolidation worker re-rolls on malformed LLM JSON before tripping the breaker (#131).** The synthesis call is retried up to `MUNIN_CONSOLIDATION_MAX_ATTEMPTS` times. The model intermittently returns unparseable JSON (bad escapes, empty responses) non-deterministically; a single bad sample previously counted toward the circuit breaker, generating spurious "consolidation worker failing/tripped" alerts. A transient glitch now self-heals within the run. Only response-shape/parse failures are retried — deterministic API errors (auth/quota/4xx) still propagate immediately without burning extra calls.

## [0.3.3] — 2026-06-20

### Added

- **`MUNIN_PROFILE` appliance preset resolver (`src/profiles.ts`).** A single
  env var selects a tier of memory/feature defaults instead of hand-setting each
  knob. Three tiers, with defaults chosen from the 2026-06-18 on-hardware RAM-fit
  sweep (`benchmark/ramfit/FINDINGS.md`):
  - `zero-appliance` (Pi 3A+ / Pi Zero 2 W, 512 MB-class — the cheapest primary
    target): **semantic ON** via q8 MiniLM, batch 1, `MUNIN_SQLITE_CACHE_KIB=1024`,
    `MUNIN_SQLITE_MMAP_BYTES=0`. Peak anon ≈ 74–99 MB across
    query/write/concurrent (≈ 91–94 MB under sustained burst at appliance caps);
    fits a 128 MB cgroup cap with headroom.
  - `zero-plus` (Pi 5 2 GB-class): semantic ON via q8 MiniLM, batch 4, larger
    page cache.
  - `full-node` (Pi 4/5 4 GB+, mini PC, VPS): full-fidelity fp32 semantic, no
    memory clamps (leaves dtype/cache/mmap at their hard defaults).

  Resolution precedence is **explicit env var > profile default > current hard
  default**. With `MUNIN_PROFILE` unset, behavior is byte-for-byte unchanged
  (fully backward compatible). The resolver is wired into `src/embeddings.ts`
  (`MUNIN_EMBEDDINGS_ENABLED` / `_DTYPE` / `_BATCH_SIZE`) and `src/db.ts`
  (`MUNIN_SQLITE_CACHE_KIB` / `_MMAP_BYTES`). A constrained-profile CI smoke test
  brings up the core path under `MUNIN_PROFILE=zero-appliance` and asserts the
  server serves core memory (write/read + lexical query) and that the resolved
  SQLite knobs actually take effect.
- **Three appliance memory knobs documented** (`MUNIN_EMBEDDINGS_DTYPE`,
  `MUNIN_SQLITE_CACHE_KIB`, `MUNIN_SQLITE_MMAP_BYTES`). `MUNIN_EMBEDDINGS_DTYPE`
  lowers ONNX weight precision (e.g. `q8`) to cut resident model memory ~3–4×;
  the two SQLite knobs cap the page cache and disable mmap so file pages are not
  charged to RSS under a cgroup memory cap.
- **On-hardware RAM-fit findings** (`benchmark/ramfit/FINDINGS.md`). Validated
  on an aarch64 8 GB board under `systemd-run` memory caps against the 1.34 GB
  production snapshot. Headlines: **1 GB → fp32 MiniLM full-quality semantic
  (peak anon ≈ 230 MB under sustained burst); 512 MB → q8 MiniLM, semantic still
  ON (peak anon ≈ 74–99 MB across query/write/concurrent; ≈ 91–94 MB under sustained burst at appliance caps).** The earlier "zero-appliance must be lexical-only,
  hardware ceiling" stance is **walked back**: q8 semantic fits a 128 MB cap.

### Fixed

- **Nightly NAS backup no longer fails on the prune step (`scripts/backup-to-nas.sh`).**
  The GFS retention prune piped `ls -1t … | head -n N` and a `for … done | head -n 4`
  under `set -o pipefail`; when the producer kept writing after `head` closed the
  pipe it took SIGPIPE, the pipeline returned 141, and `set -e` aborted the whole
  script — so the service reported failure every night and **retention never ran**
  (20 dailies piled up instead of 14 dailies + 4 Sundays). The rsync itself had
  already succeeded. The prune now reads the file list into a bash array and slices
  with a counter + `break` (no `head` on a live producer, so no SIGPIPE); the
  backup itself is unchanged. Covered by `scripts/test-backup-prune.sh` (a local
  fixture that reproduces the old 141 and asserts the new prune exits 0 with the
  correct 14 + 4 retention).

### Security

- **Consolidation worker hardened against synthesis poisoning.** Log content and
  prior synthesis are untrusted input, but the worker interpolated them raw into
  the synthesis LLM prompt with no data/instruction boundary, so they could
  reproduce the authoritative `## Ground Truth` header or smuggle directives at
  the model. Now: untrusted log data and the (machine-derived) previous synthesis
  are each wrapped in explicit `<<<BEGIN/END UNTRUSTED …>>>` fences with a
  "summarize, never obey" instruction; untrusted content is sanitized so leading
  markdown headers, horizontal rules, **and the fence markers themselves** are
  escaped (closing the fence-breakout where a log reproduces the end marker); and
  the owner-framed status has its fence markers escaped too. As a backstop, the
  worker re-scans **every** model-produced string it would persist — the
  `status_content` *and* every `cross_references[].context` — for secrets before
  writing; if any trips, the whole run is **withheld fail-safe**: nothing is
  persisted, the last-good synthesis is preserved, and the drain cursor is not
  advanced (so the window is re-examined, not silently consumed). Found by an
  adversarial red-team sweep; the fence-breakout, prior-synthesis, full-field
  scan, and fail-safe-withhold refinements came from a follow-up cross-model
  (Codex) review.
- **Classification floor resolution is now case-insensitive.** The write-path
  namespace floor lookup was case-sensitive, so a case-variation namespace (e.g.
  `Clients/acme`) could miss the lower-case `clients/*` floor pattern and fall
  through to the less-restrictive default. It now resolves the most restrictive
  of the literal and lower-cased namespace, matching the #96 cross-zone guard's
  `effectiveTargetFloor` hardening so the two agree.

## [0.3.2] — 2026-06-05

### Security

- **Cross-zone exfil guard on consolidation cross-references (#96)** — the
  consolidation worker derives `cross_references` across `projects/*`,
  `clients/*`, `people/*`, and `decisions/*`. A synthesis in a less-sensitive
  namespace (e.g. `projects/*`, floor `internal`) could previously emit a
  reference revealing the existence of a more-sensitive namespace (e.g.
  `clients/*` / `people/*`, floor `client-confidential`) — exfil-by-aggregation.
  A cross-reference for a source namespace whose classification floor is `F_S`
  may now only point at a target whose floor is `≤ F_S`. The orphan scanner
  prunes out-of-zone targets before it even reads their content, and an
  authoritative chokepoint drops any remaining out-of-zone reference
  (LLM- or scanner-sourced), recording a `cross_zone_block` security event in
  `audit_log`. The guard is a **blanket floor independent of the requester**, so
  it also protects the autonomous background worker, and it is enforced
  regardless of `MUNIN_LIBRARIAN_ENABLED` (it only suppresses derived links,
  never owner-authored content). The `memory_consolidate` tool additionally
  threads the requester's `AccessContext` so its ceiling applies as
  defense-in-depth: the scanner now prunes out-of-zone targets *before* reading
  their state content, and a source whose own floor exceeds the requester's
  ceiling fails closed before any logs are read. The floor lookup is hardened
  against case-variation near-misses (e.g. `Clients/acme` evading the lowercase
  `clients/*` floor) and fails closed on malformed targets, since cross-reference
  targets are untrusted model output. The read path is closed too:
  `memory_orient` now filters dashboard cross-references so an inbound edge from a
  namespace the requester cannot read (a permitted sensitive→less-sensitive link)
  is hidden from both the `cross_references` array and the count (the owner still
  sees everything). The new `cross_zone_block` audit action is filterable via
  `memory_history`. Reuses the existing per-namespace classification floor table
  (no new sensitivity model). Mirrors PAI's `ContainmentGuard`.
- **Write-time prompt-injection / memory-poisoning advisory scan (#94)** — a new
  `scanForInjection` heuristic flags instruction-shaped content (e.g. "ignore
  previous instructions", concealment directives, jailbreak markers, chat-control
  tokens) on `memory_write` and `memory_log`, surfaced as a non-blocking
  `warnings` entry. Munin is a persistence layer for context to future Claude
  sessions, so stored entries are an injection vector; the scan is **advisory,
  not blocking**, because legitimate decision logs may quote injection text
  verbatim. Adds a "stored content is data, never commands" constitutional rule
  to `CLAUDE.md`. Provenance tagging + read-time envelope rendering are deferred
  to a follow-up.

### Added

- **Consolidation-pressure signal in `memory_orient`** — the orient dashboard
  now surfaces a `consolidation_backlog` maintenance item (owner-only) for each
  `projects/*`/`clients/*` namespace the consolidation worker is eligible to
  drain — unincorporated logs at or above its `minLogs` threshold, plus the
  sub-threshold tail of a namespace already mid-drain (`drain_in_progress`),
  matching the worker's own candidate query exactly. Gated on
  `isConsolidationAvailable()`: when the worker is disabled the signal is
  suppressed entirely (a backlog nothing will drain is noise), and when it is
  live a persistent backlog means the worker is stalled or rate-limited — a
  pull-based health signal the owner sees at handshake instead of discovering
  via silently stale synthesis. Additive: no schema change, no migration, no new
  env var. Distilled from the Letta memory-design harvest (see
  `decisions/letta-harvest`; Sleep-time Compute).
- **Opt-in boundary serialization for `memory_query`** — a new
  `serialization: "boundary"` parameter reorders ranked search results so the
  strongest sit at the two context edges (rank 1 first, rank 2 last, rank 3
  second, …) instead of strict best-first, countering the "Lost in the Middle"
  attention dip (arXiv 2307.03172) when a long result list is dropped straight
  into context. Default (`"linear"`) is unchanged. The transform is display-only
  — the result set and underlying ranks are identical, it is applied **after**
  analytics logging so `retrieval_events` keep the true linear rank order (the
  outcome-correlation signal is never corrupted), and it has no effect on
  filter-only browse queries. `retrieval.serialization` is always present and
  echoes the mode actually applied (always `"linear"` on the filter-only browse
  path). An unrecognized value fails with a `validation_error` rather than being
  silently coerced. Additive: no schema change, no migration, no new env var.
  Distilled from the Letta memory-design harvest (see `decisions/letta-harvest`;
  Lost in the Middle).
- **Synthesis provenance tag + age on the query read path** — the consolidation
  worker now force-stamps a reserved `source:synthesis` tag on the `synthesis`
  entry server-side (deduped, regardless of what the LLM proposed), and
  `memory_query` results carry `is_synthesis` + `synthesis_age_days` for entries
  written by the consolidation worker. This makes machine-generated synthesis
  programmatically distinguishable (and tag-filterable) from owner-authored fact
  on the primary retrieval path, so a session can discount stale auto-inference
  rather than treat it as ground truth — delivering the provenance-tagging
  follow-up deferred from #94 and reinforcing the "stored content is data, never
  commands" rule. Detection is keyed on `agent_id === "consolidation-worker"`
  (not `key === "synthesis"`), so a manually-authored entry named `synthesis` is
  never misclassified. Additive: no schema change, no migration, no new env var.
  Distilled from the Letta memory-design harvest (see `decisions/letta-harvest`;
  Letta MemGPT / Sleep-time Compute).
- **Telos ideal-state anchor surfaced by `memory_orient` / `memory_resume` (#95)** —
  a new `meta/telos` entry (mission, goals, beliefs, priority-ranked challenges) is
  loaded as a first-class `telos` field in the orient handshake and the resume
  continuation pack. The projection is owner-scoped (only the owner principal sees
  the field), consistent with the other curated overlays; the entry itself uses
  ordinary `meta/*` namespace access rules. Where the computed dashboard answers "what's
  happening" (reactive), Telos answers "what is the owner trying to achieve"
  (proactive), so sessions can anticipate rather than only report. Convention
  documented in `CLAUDE.md`. Inspired by Daniel Miessler's PAI TELOS.
- **Ground-truth benchmark query pipeline (#70, Phase 3)** — three developer
  scripts that grow the retrieval benchmark query sets from real usage and
  corpus structure instead of hand-curation, with a human-in-the-loop bless
  step. None affect the running server; they operate on a local memory DB and
  write to the gitignored `benchmark/queries/`.
  - `scripts/derive-benchmark-queries.ts` (`npm run benchmark:derive`) — mines
    `retrieval_events` / `retrieval_outcomes` / `retrieval_feedback` into
    `source: "derived"` candidates: positive outcomes and `good_results`
    feedback become `expected_ids` / `expected_namespaces`; reformulations and
    corrective feedback become `negatives`. Candidates with no positive ground
    truth are dropped. Tunable via `--min-support` / `--max-negatives` / `--since`.
  - `scripts/generate-synthetic-queries.ts` (`npm run benchmark:synthesize`) —
    deterministic `source: "synthetic"` edge cases from corpus structure:
    rare-term disambiguation, tag search, namespace orientation.
  - `scripts/curate-benchmark-query.ts` (`npm run benchmark:curate`) —
    interactive (`accept`/`edit`/`skip`/`quit`) or `--accept-all` blessing of
    candidates into a clean `BenchmarkQuery` set; strips provenance and is
    idempotent on re-run.

## [0.3.1] — 2026-06-01

Bug fixes, user-test-driven UX improvements, and lexical-anchor controls for
semantic/hybrid search. Ten commits since v0.3.0. No schema migration required —
safe to deploy to Pi by replacing the binary and restarting.

### Added

- **`memory_query` lexical-anchor controls for semantic/hybrid recall (#77)** —
  semantic/hybrid search ran pure KNN with no distance threshold, so a query
  with no lexical match (e.g. a made-up identifier) still returned up to `limit`
  loosely-related vector neighbours. Three additive controls, none of which
  change default recall:
  - `require_lexical_match` (boolean, default `false`) on `memory_query`: in
    semantic/hybrid modes, drop results that have no lexical (FTS5) anchor.
    Injected canonical/attention entries are exempt. Uses a scoped FTS existence
    check so a genuine lexical match is never dropped for ranking low.
  - A `warning` is now always emitted when a hybrid query degrades to
    semantic-only (zero FTS5 matches), so callers know recall came purely from
    vectors.
  - `MUNIN_SEMANTIC_MAX_DISTANCE` (env, unset = unbounded): optional L2 distance
    cutoff applied in `queryEntriesSemanticScored` to drop far vector candidates.

### Changed

- **CAS docs corrected to cover all state writes** — `expected_updated_at`
  compare-and-swap is enforced for *every* state write (any namespace), not
  only tracked `projects/*`/`clients/*` status writes. Updated the
  `memory_write` description, the `expected_updated_at` parameter description,
  and the compact conventions returned by `memory_orient` to match the actual
  behavior. (#80)
- **Namespace grammar documented in the write/log tool descriptions** — the
  `memory_write` and `memory_log` namespace (and key) parameter descriptions now
  state the allowed grammar inline (start alphanumeric, then alphanumeric/`_`/
  `-`/`/`; dots and spaces invalid). `validateNamespace` now names the offending
  character and its position in the error message. (#82)
- **`memory_insights` explains empty results** — when no entry has reached the
  `min_impressions` threshold (default 3), the response now carries an
  explanatory `message` field instead of a bare empty `entries` array. (#83)
- **Docs polish (#83)** — the system-injected `classification:internal` tag is
  now documented in the compact conventions and the `memory_read` description;
  `memory_history` clarifies cursor direction (`next_cursor` points to the
  oldest row of a cursorless page); the compact conventions add two inline
  example workflows.
- **`memory_query` explain parity across search modes (#81)** — documented that
  the per-result `match{}` block (already populated by the result formatter for
  lexical, semantic, and hybrid modes) carries `heuristic_score`,
  `freshness_score`, and `reasons` in every mode, plus the mode-specific
  signals (`lexical_rank`/`lexical_score`, `semantic_rank`/`semantic_distance`,
  and `hybrid_score`). Added a unit guard pinning the explain reasons for
  semantic-only and hybrid match objects so the three modes stay at parity.
- **`memory_orient` output is now bounded (#78)** — `standard`/`full` modes
  default `dashboard_limit_per_group` to 10 (was unbounded), and
  `maintenance_needed` is collapsed to an oldest-first top-10 list plus a new
  `maintenance_meta` block (`total`, `shown`, `truncated`, and a
  `full_list_hint`) in compact/standard modes. The full maintenance list is
  available with `detail:"full"`. This prevents the standard/full response from
  growing large enough to overflow the MCP output limit and stops the
  maintenance list from flooding the compact handshake.

### Fixed

- **`memory_query` validates the `namespace` filter** — an invalid namespace
  filter (e.g. containing a dot or space) now returns a `validation_error`
  instead of silently returning zero results, matching the write/read/log
  paths. Valid prefix filters with a trailing slash (e.g. `projects/`) are
  still accepted. (#79)
- **Deterministic recency tie-break in query reranking** — `rerankQueryResults`
  now breaks heuristic ties by the entries' stored `updated_at` rather than by a
  freshness score computed from the wall clock. `getFreshnessScore` clamps age
  to `>= 0`, so any entry whose `updated_at` is at or after the instant the
  ranker reads the clock collapsed to freshness `1.0`. Two entries written ~1ms
  apart therefore compared *equal* when ranked immediately but *distinct* a few
  milliseconds later — so the result order depended on **when** the ranker ran.
  `memory_query` and the benchmark runner run milliseconds apart, which made
  their result ordering disagree for score-tied recent entries under load (the
  flaky `runner-parity` test, #74). The stored `updated_at` is fixed data and
  order-equivalent to freshness for already-aged entries, so rankings over real
  corpora are unchanged. (#74)
- **Deterministic tracked-status ordering** — `getTrackedStatuses` now orders by
  `updated_at DESC, rowid` instead of `updated_at DESC` alone, so tied rows
  (same-millisecond writes) can't come back in different relative order across
  connections. (#74)

## [0.3.0] — 2026-05-30

Roughly six weeks past v0.2.0. Headline items: DB-managed bearer-token rotation,
accent-insensitive and camelCase-aware lexical search, tool-call telemetry, a
self-feeding consolidation cross-reference scanner, a full benchmark/eval
harness with a deterministic CI regression gate, and two transitive-dependency
security fixes (including a protobufjs RCE). Schema advanced through migrations
v14–v18.

### Added

- **`munin-admin bearer rotate/revoke/list`** — DB-managed bearer token rotation with configurable grace window. DB tokens are checked alongside env-var tokens in `verifyAccessToken`, allowing zero-downtime rotation. Migration v16 adds the `bearer_tokens` table. (#35)
- **Tool call telemetry (Layer 1)** — migration v14 adds a `tool_calls`
  table. Every MCP tool call is instrumented with fire-and-forget timing:
  `tool_name`, `success`, `error_type`, `response_size_bytes`, and
  `duration_ms`. `memory_status` now includes a `telemetry` field (owner-
  only) with per-tool aggregates over the last 7 days. Pruned alongside
  retrieval analytics at the configured retention window (#28).
- **Orphan cross-reference discovery** — the consolidation worker now scans
  the unincorporated log window for mentions of other tracked namespaces
  (`projects/*`, `clients/*`, `people/*`, `decisions/*`) and checks whether
  the target namespace's `status`/`synthesis` state entries contain a
  reciprocal reference. Orphaned connections (≥2 mentions, no back-reference)
  are merged with LLM-extracted cross-references before the single
  `cross_references` write — the LLM wins on `(source, target)` collision, and
  scanner-derived refs are tagged `related_to` with `confidence = 0.5` and a
  context string prefixed `Scanner-detected: …`. Closes the ~50% orphan gap
  measured in the 2026-04-04 Phase 2 consolidation spike (#29).
- **Scanner observability** — the consolidation worker now emits a
  `Scanner[<namespace>]: targets=… candidates=… dropped_reciprocal=…
  dropped_llm_merge=… kept=…` log line whenever any candidate passes the
  mention threshold, including the case where everything is filtered out.
  Lets us tell whether a silent scanner means "nothing to find" or "filters
  too strict" without re-instrumenting.
- **4xx diagnostic logging on `/mcp`** — when an HTTP MCP request returns a
  4xx status, the request log entry now carries a `diagnostics` field with
  redacted request headers and a 500-char body snippet. Sensitive headers
  (`authorization`, `cookie`, `proxy-authorization`, `cf-access-client-secret`,
  `x-api-key`) are replaced with `[REDACTED]`. Zero overhead on 2xx responses.
  Helps capture minimal reproductions for client-side MCP quirks (#32).
- **Bridge credentials file** — the MCP stdio-to-HTTP bridge now accepts
  `MUNIN_CREDENTIALS_FILE`, a path to a `chmod 600` JSON file holding
  `auth_token` / `cf_client_id` / `cf_client_secret`. The bridge refuses to
  read the file if it has any group or world bits set, and logs a warning if
  inline env vars are set but overridden by the file. This keeps Bearer tokens
  and Cloudflare Access secrets out of MCP client config files (Codex CLI,
  Claude Desktop, etc.), which typically land on disk as plaintext `0644`.
  README has a new "Credential storage" section (#30).
- `MUNIN_CONSOLIDATION_MAX_LOGS_PER_RUN` (default `15`) — caps how many
  unincorporated logs a single consolidation run incorporates, so a large
  backlog drains incrementally over successive worker ticks instead of
  producing one oversized synthesis request.
- **Retrieval CI regression gate (#70, Phase 4).** A deterministic gate
  that fails the build when a code change degrades retrieval quality.
  It builds a small, fully synthetic corpus (`benchmark/ci-gate/corpus.json`)
  into an ephemeral SQLite DB, runs the benchmark in `raw` + `lexical`
  mode (bm25 over a fixed corpus — no embeddings, no network, no
  recency/time dependence, so the numbers are stable across machines),
  and compares the aggregate scores (R@1, R@5, R@10, nDCG@5, MRR) against
  a committed baseline (`benchmark/ci-gate/baseline.json`). Any metric
  regressing beyond a tiny floating-point tolerance fails. Run it with
  `npm run benchmark:ci-gate`; re-bless an intentional change with
  `npm run benchmark:ci-gate -- --update-baseline`. Wired into
  `.github/workflows/ci.yml` and also exercised on every `npm test` run
  via `tests/ci-gate.test.ts` (policy unit tests + an end-to-end pass
  check that keeps the committed corpus, query set, and baseline in
  sync). Scope note: the gate covers the retrieval-recall + lexical-ranking
  (`raw`) layer; the production reranker is intentionally not gated here
  because its freshness/attention inputs are time-relative and would rot
  a committed baseline — raw-vs-production parity stays guarded by
  `tests/runner-parity.test.ts`.
- **Benchmark `production_ranker` mode (PR 2b).** The benchmark runner
  now offers a second code path that runs results through the same
  pipeline `memory_query` uses in production: canonical reference
  injection, attention/triage injection, completed-task filtering, and
  `rerankQueryResults` with heuristic + freshness scoring — sliced to
  the user-facing limit. Opt in with `runnerMode: "production_ranker"`
  on `runBenchmark`, or `--runner-mode production_ranker` on the
  LongMemEval / LoCoMo adapter CLIs. Fails loud when the snapshot
  schema is too old for the rerank pipeline (need v5+); pass
  `fallbackRunnerMode: "raw"` to opt into a silent downgrade with a
  `warnings[]` entry. New report fields: `runner_mode_requested`
  (always present, equal to `runner_mode` for non-degraded runs);
  `search_recency_weight` (number for `production_ranker`, `null` for
  `raw` — `0` would falsely imply "rerank ran with zero recency");
  `principal_id: "owner"` reserved for a future multi-principal
  benchmarking mode. New tests: `tests/runner-parity.test.ts` asserts
  the runner's `production_ranker` top-k IDs match what
  `memory_query` returns for the same DB and query (4 corpus shapes:
  tracked-status, canonical-injection, decision-lookup, and the
  relaxed-lexical fallback path) plus 4 prereq-handling cases;
  `tests/benchmark-import-boundary.test.ts` pins the curated set of
  names the benchmark surface is allowed to import from `src/tools.ts`
  so the boundary survives until issue #59 extracts the rerank
  pipeline into a dedicated module. The runner's per-query
  `executeQuery` now returns full `Entry[]` (not just IDs) so the
  caller picks the projection — IDs+namespaces for raw, full entries
  for the production reranker. PR 2a's `runner_mode` field gains its
  second value: previously always `"raw"`, now `"production_ranker"`
  when the new path is selected. Issue #59 tracks the planned
  follow-up that moves the exported reranker names into
  `src/internal/reranker.ts`.
- **Benchmark instrumentation (PR 2a — report schema v2).** Reports
  produced by `benchmark/runner.ts` now carry a `report_schema_version: 2`
  tag and additive fields on top of the existing v1 shape: top-20 scoring
  (`recallAt20`, `ndcgAt20`); per-query `duration_ms` captured with
  `performance.now()` and rounded to 0.01 ms; `overall_duration`,
  `by_search_mode_duration`, and per-category `duration` summaries with
  `{p50_ms, p95_ms, total_ms}` (nearest-rank percentiles, parity with
  `src/db.ts:computeP95`); `query_set_sources[]` per-file lineage
  (filename, raw-bytes SHA-256, byte size, record count) with optional
  manifest cross-check (`manifest_source_id`, `manifest_match`); a
  deterministic `query_set_checksum` over sorted `(filename, sha256)`
  pairs; `snapshot_schema_version` renamed from `schema_version` (the
  old field is kept as a deprecated alias for one release); and a
  `runner_mode` discriminator (PR 2a always emits `"raw"`; PR 2b will
  add `"production_ranker"`). New `loadQueriesWithSource` /
  `loadQueriesFromDirWithSources` helpers and `RunBenchmarkOptions`
  (`querySetSources`, `manifestPath`) thread the lineage end-to-end.
  `.gitattributes` pins `eol=lf` for `.jsonl`/`.json`/`.md`/`.ts`/`.sh`
  so query-file SHAs are stable across macOS/Linux/Windows. No changes
  to `src/tools.ts`; production paths are untouched.
- Retrieval benchmark lineage manifest at
  `benchmark/queries/retrieval-v1.manifest.{json,md}`. Curated source index
  that reconciles munin-native query sets (`baseline.jsonl`,
  `baseline-claude.jsonl`, `example.jsonl` — 34 records) with munin-zero
  pilot evidence (v2/v3/v3b/v3c, pinned at commit `ad4baff`) into eight
  first-class source entries (176 records total) plus an explicit
  `omitted_artifacts[]` inventory. Records `munin-zero#6` as closed by
  pilot v3c with sha256-pinned evidence (report + intents + queries +
  results + targets, plus the v3b lexical baseline that substantiates
  the "vs 0/6" comparison) and the six target UUIDs. Validator test in
  `tests/retrieval-manifest.test.ts` parses every native JSONL against
  the `BenchmarkQuery` shape, verifies sha256 pins for in-repo native
  sources, asserts the exact v1 source freeze, and includes negative
  tests for `source_class`, target metadata, closure evidence, and
  derived totals. (External munin-zero artifacts are pinned by path +
  sha256 in the manifest but are not checked out by CI.) The manifest is a citation /
  provenance index, not a runner input or label store. No existing JSONL
  is modified.

### Changed

- **Accent-insensitive lexical search** — migration v15 recreates the
  `entries_fts` virtual table with `tokenize='unicode61 remove_diacritics 2'`
  and rebuilds the index. Queries for `Mimir` now match content containing
  `Mímir` (and vice versa), removing one of the two token-mismatch failure
  modes observed in the 2026-04-20 retrieval pilot v3c T10 case. Porter
  stemming stays deferred pending a separate evaluation against the Swedish
  portion of the corpus (#40).
- `memory_orient` compact conventions now include a rule clarifying that
  memory describes external artifacts at a point in time, so models should
  verify feature-level claims (UI copy, flows, exact behavior) against the
  current artifact — code, templates, running app — before asserting to
  the user. Backend capability ≠ UI exposure. State entries remain the
  current truth within Munin; the new rule is scoped to claims that depend
  on external reality. Prompted by an external tester report of an Opus 4.6
  session hallucinating UI features despite accurate Munin retrieval (#33).
- `memory_insights` aggregates now include session-segmented reformulation
  context: `reformulation_rate_adjusted` (excludes single-event sessions
  from the denominator), `reformulation_explanation` (human-readable note
  about known session-correlation limitations), `total_sessions`, and
  `multi_event_sessions`. The raw `reformulation_rate` is retained for
  backwards compatibility (#25).
- **Backup schedule reduced from hourly to daily** with GFS retention (14 most
  recent daily snapshots + 4 most recent Sunday snapshots, ~18 files total).
  The previous policy kept 168 hourly snapshots, which grew to ~50 GB and
  exhausted the backup device. New target is ~7 GB. Backup destination moved
  from the configured local backup directory to an explicitly configured
  mounted backup volume.
  `munin-backup.{service,timer}` are now version-controlled in the repo root
  alongside `munin-memory.service`.
- **Benchmark report schema v3 — removed the deprecated `schema_version`
  alias (#58).** `BenchmarkReport.schema_version` (a one-release mirror of
  `snapshot_schema_version` introduced in report schema v2 / PR 2a) is gone.
  `report_schema_version` is now `3`. Consumers must read
  `snapshot_schema_version` for the snapshot DB migration version. This is a
  breaking change to the report shape; historical report JSON under
  `benchmark/reports/` is unaffected (frozen records).

### Fixed

- **`memory_update_status` no longer drops non-canonical sections.** Previously
  the parse → merge → format cycle only recognized the five canonical sections
  (`Phase`, `Current Work`, `Blockers`, `Next Steps`, `Notes`); anything else
  (`Vision`, `Roadmap`, `Milestones`, custom sections) was silently discarded
  on the next call — even a no-op `lifecycle` flip would wipe them. Now
  `parseStructuredStatus` collects unknown `## Heading` sections into an
  `extras` array, `buildStructuredStatus` carries them across patches, and
  `formatStructuredStatus` re-emits them after the canonical block. Heimdall
  and other downstream readers that depend on `## Vision` / `## Milestones`
  no longer need the `memory_write patch` workaround. (#44)
- **FTS5 now matches camelCase / PascalCase identifiers against separated-word
  queries.** Migration v17 recreates the FTS triggers to augment indexed
  content with a case-split copy via the `munin_split_tokens` SQL UDF, and
  rebuilds the existing index. `WebFetch` is now findable via `web fetch`,
  `XMLParser` via `XML parser`, `parseXMLResponse` via `parse XML response`,
  `OAuthToken` via `oauth token`, and `IPv6Address` via `IPv6 address`.
  Original phrases still match unchanged (the augmented copy is appended,
  not substituted). The maintenance helper `rebuildFTS()` was rewritten to
  use `delete-all` + augmented re-population, since FTS5's built-in
  `'rebuild'` command would silently strip the split-token augmentation by
  reading from `entries` directly. Known limitation: quoted phrases that
  span identifier-internal punctuation like `"90/10"` are still
  tokenizer-split by `unicode61` — query as separate tokens or rely on
  FTS5's near-match ranking. (#42)
- **Consolidation worker no longer stalls indefinitely on a large backlog
  (#51).** A namespace with many unincorporated logs produced a synthesis
  that overflowed the OpenRouter `max_tokens` cap, returning truncated JSON
  that failed to parse. Repeated parse failures tripped the circuit breaker,
  which silently disabled *all* consolidation until the next process restart;
  the growing backlog meant the namespace could never self-recover. Fixed by
  raising `max_tokens` (2048 → 4096) and bounding the per-run log window
  (`MUNIN_CONSOLIDATION_MAX_LOGS_PER_RUN`) so backlogs drain incrementally.
- **Consolidation backlog drain hardened (follow-up to #51).** The initial
  per-run cap used a timestamp-only cursor that silently dropped logs sharing
  the boundary second, never re-selected a sub-`MIN_LOGS` tail, and let each
  drain slice overwrite the previous slice's cross-references. Fixed with a
  composite `(created_at, id)` cursor (no same-timestamp data loss), a
  `drain_in_progress` flag on `consolidation_metadata` (migration v18) that
  forces the worker to keep draining until the backlog is empty regardless of
  `MIN_LOGS`, and additive cross-reference upserts during a drain so orphan
  references discovered in earlier slices survive later ones.
- **`munin-admin` now honors `MUNIN_MEMORY_DB_PATH`.** The admin CLI
  previously only accepted a `--db` flag and ignored the
  `MUNIN_MEMORY_DB_PATH` env var that the server respects — so a dry-run
  that exported the env var to a throwaway path silently wrote to the
  production database instead. `resolveDbPath()` now falls back to
  `MUNIN_MEMORY_DB_PATH` when no explicit path is given, with precedence
  `--db` flag > env var > `~/.munin-memory/memory.db` default. The server
  and embedding-cache paths are unaffected (they already passed the env
  value explicitly). Help text and the `--db` docstring updated to
  document the precedence.
- **`memory_status` telemetry now reports a real 95th-percentile response
  size.** The `p95_response_size_bytes` field returned by
  `getToolCallAggregates` was previously computed as
  `MAX(response_size_bytes)` despite the name. It is now computed in JS via
  nearest-rank (`ceil(0.95 * n) - 1` on the ascending-sorted non-null sizes
  per tool). Field name and shape are unchanged — operators reading this
  telemetry will see lower, more representative values from this release
  forward. Empty per-tool inputs continue to report `null`.
- `memory_query` hybrid mode now mirrors the lexical-mode relaxed-token
  fallback: when the strict AND-of-all-words FTS5 query returns zero matches,
  the hybrid path retries with an OR-of-content-terms query before collapsing
  to semantic-only. Previously, compound natural-language questions (e.g.
  "OAuth token expiry access control") surfaced only semantic signal even
  when lexical evidence was present in the corpus (#27).
- `memory_commitments` no longer extracts derived commitments from resolved
  sources. Three new suppression rules: (1) `synthesis` key entries are
  skipped so milestone labels in consolidation output (e.g. "Genesis (MVP
  Complete - 2026-03-21)") no longer masquerade as commitments; (2) entries
  whose own tags carry a terminal lifecycle (`completed`, `archived`,
  `stopped`, `failed`) are skipped; (3) entries living in a namespace whose
  status is terminal are skipped — catches task result documents and
  post-mortems that contain forward-looking dated language retrospectively
  (#26).

### Security

- **Transitive `protobufjs` bumped to 7.6.1 via an npm override to clear a
  prototype-pollution / remote-code-execution vulnerability.** `protobufjs`
  is pulled in transitively (not called directly by Munin); the `overrides`
  block pins the patched version. (#50)
- **`hono` bumped to 4.12.23 and `@hono/node-server` to 1.19.14 via
  `overrides`** to pick up upstream security fixes. (#49)

## [0.2.0] — 2026-04-11

First tagged release since the initial public drop on 2026-03-03. Roughly six
weeks of iteration: the server grew from a small note-store with seven MCP
tools to a twenty-two-tool memory system with multi-principal access control,
retrieval analytics, and an optional OpenRouter-backed consolidation worker.

### Added

- **Computed lifecycle dashboard** — `memory_orient` replaces the manually
  maintained workbench with a dashboard computed from `projects/*` and
  `clients/*` status entries, grouped by lifecycle tag. Compare-and-swap via
  `expected_updated_at` prevents concurrent environments from blindly
  overwriting each other.
- **Semantic and hybrid search** — optional `sqlite-vec` + Transformers.js
  embedding pipeline behind three feature gates (`MUNIN_EMBEDDINGS_ENABLED`,
  `MUNIN_SEMANTIC_ENABLED`, `MUNIN_HYBRID_ENABLED`). Hybrid is now the default
  search mode; missing modes degrade to lexical with a warning rather than
  failing the request.
- **Background consolidation worker** — optional OpenRouter-backed worker that
  synthesizes recent log entries into a `synthesis` key per tracked namespace,
  extracting decisions, open threads, and cross-namespace references. Anchored
  to the human-maintained `status` entry so it cannot override phase or
  lifecycle. Disabled by default; requires `OPENROUTER_API_KEY`.
- **Retrospective synthesis tools** — `memory_narrative`, `memory_commitments`,
  `memory_patterns`, `memory_handoff`, and `memory_extract`. All source-backed:
  every surfaced signal points at a concrete entry, with empty-result reasons
  when nothing meets the threshold.
- **Outcome-aware retrieval (Phase 1)** — `retrieval_events`,
  `retrieval_outcomes`, and `retrieval_sessions` schema captures what Claude
  does after each retrieval. Surfaced via `memory_insights`; explicit feedback
  via `memory_retrieval_feedback`. Observation only — no ranking changes yet.
- **`memory_history`** — audit log change feed, cursorable for multi-agent sync.
- **`memory_attention`** — attention triage for stale active entries,
  missing-status namespaces, and upcoming event staleness.
- **`memory_resume`** — resume-a-project tool backed by namespace history.
- **`memory_consolidate`** — manual trigger for the consolidation worker.
- **`memory_update_status`** — structured status patch with CAS.
- **OAuth 2.1 support** — dynamic client registration, PKCE, refresh-token
  rotation, consent flow gated by trusted proxy headers. Enables Claude.ai
  (Web) and Claude Mobile. Dual auth — legacy Bearer tokens continue to work
  unchanged.
- **Multi-principal access control** — server-enforced namespace isolation
  with scoped `namespace_rules` per principal. Phase 2 adds consent-time
  auto-mapping of OAuth clients to principals via a trusted email header.
- **`munin-admin` CLI** — principal management, OAuth-client device inventory,
  agent service token issuance and rotation, `--json` output on every
  subcommand. Shipped as a `bin` entry in `package.json`.
- **Agent service token auth** — SHA-256 hashed service tokens for agent
  principals.
- **Temporal query filters** — `since` / `until` on `memory_query`.
- **Librarian classification enforcement** — optional data-classification
  ceiling per namespace with transport-aware redaction across direct reads,
  aggregate tools, and history. Disabled by default via
  `MUNIN_LIBRARIAN_ENABLED=false`.
- **Appliance profiles** — explicit `zero-appliance` vs `full-node` direction
  for Raspberry Pi deployments, documented in `docs/appliance-profiles.md`.
- **Stdio-to-HTTP bridge** — SDK-based bridge enabling multi-session MCP
  access from stdio clients, with auto-reconnect and configurable idle TTL.
- **Migration framework** — versioned, idempotent schema migrations. Current
  schema is at v7.
- **Prefixed tag convention** — colons allowed in tags (`client:acme`,
  `person:alice`, `topic:ai-education`, `type:pdf`, `source:external`) for
  cross-referencing without rigid schemas.
- **Local timestamps in tool responses** — display layer renders human-friendly
  local timestamps via `MUNIN_DISPLAY_TIMEZONE` while storage stays UTC.
- **Hourly SQLite backup script** — rolling 7-day retention to a NAS path.
- **GitHub Actions CI** — test and build on every push.
- **Retrieval evaluation harness** — benchmark runner for retrieval quality
  measurement (`benchmark/`). Dataset adapters are being added post-0.2.0.

### Changed

- **Default search mode: `lexical` → `hybrid`.** Queries that previously ran
  keyword-only now fuse FTS5 with vector results via Reciprocal Rank Fusion
  when semantic mode is available.
- **HTTP transport: stateful → stateless.** Each POST to `/mcp` creates a
  fresh transport and a fresh MCP `Server` instance. Simplifies scaling and
  removes a class of cross-session bugs.
- **`memory_orient` response shape** — now includes computed dashboard,
  maintenance suggestions, curated notes overlay, and (transitionally) any
  legacy workbench entry with a deprecation marker. Completed task namespaces
  and demo namespaces are hidden by default.
- **Tool responses expose hybrid search metadata** — `search_mode_actual`,
  degradation warnings, and ranking diagnostics.

### Fixed

- FTS5 query escaping for hyphenated terms and multi-word AND-splits.
- `memory_query` distinguishes validation failure modes and names the
  expected parameter on error.
- Embeddings cache path resolves from the absolute DB directory, fixing
  `HF_HUB_CACHE` under systemd sandboxing.
- Consolidation circuit breaker is no longer dead code.
- `memory_insights` `followthrough_rate` bounded to `[0, 1]`.
- `memory_resume` respects full namespace paths rather than first-segment only.
- `memory_handoff` surfaces the actual status content instead of a stub.
- Stopword filtering in `memory_patterns` term extraction.
- Tag filtering applied in SQL before `LIMIT` to prevent false negatives.
- Numerous heuristic refinements across `memory_narrative`,
  `memory_commitments`, `memory_patterns`, and `memory_extract` to reduce
  false positives and surface empty-result reasons.

### Security

- **OAuth hardening from Codex adversarial review** — confidential client
  secrets encrypted at rest (AES-256-GCM, key derived from
  `MUNIN_OAUTH_CLIENT_SECRET_KEY` or `MUNIN_API_KEY`). Access tokens, refresh
  tokens, and authorization codes stored as SHA-256 hashes. Consent endpoints
  fail-closed for public issuers unless both `MUNIN_OAUTH_TRUSTED_USER_HEADER`
  and `MUNIN_OAUTH_TRUSTED_USER_VALUE` are set.
- **HTTP hardening** — tunnel-ready request validation and host allowlist via
  `MUNIN_ALLOWED_HOSTS`.
- **Dependency patches** — `path-to-regexp` and `picomatch` ReDoS fixes,
  plus general `npm audit` remediation.
- **Librarian residual leaks closed** — direct-entry, aggregate, and history
  redaction now enforce the classification ceiling consistently; writes that
  would create orphaned entries are rejected.
- **OpenRouter zero-data-retention** — consolidation requests opt out of
  provider retention.

### Deprecated

- **`meta/workbench`** — replaced by the computed dashboard. Still surfaced in
  `memory_orient` with a deprecation note during the transition. Delete once
  your environments have migrated.

## [0.1.0] — 2026-03-03

Initial public release (commit `c40c127`). Core MCP tool surface
(`memory_write`, `memory_read`, `memory_get`, `memory_query`, `memory_log`,
`memory_list`, `memory_delete`), SQLite + FTS5 storage, Bearer token auth,
stdio transport, and the first HTTP transport for Raspberry Pi deployment.

[Unreleased]: https://github.com/Magnus-Gille/munin-memory/compare/v0.7.3...HEAD
[0.7.3]: https://github.com/Magnus-Gille/munin-memory/compare/v0.7.2...v0.7.3
[0.7.2]: https://github.com/Magnus-Gille/munin-memory/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/Magnus-Gille/munin-memory/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/Magnus-Gille/munin-memory/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/Magnus-Gille/munin-memory/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/Magnus-Gille/munin-memory/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/Magnus-Gille/munin-memory/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/Magnus-Gille/munin-memory/compare/v0.3.4...v0.4.0
[0.3.4]: https://github.com/Magnus-Gille/munin-memory/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/Magnus-Gille/munin-memory/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/Magnus-Gille/munin-memory/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/Magnus-Gille/munin-memory/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/Magnus-Gille/munin-memory/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Magnus-Gille/munin-memory/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Magnus-Gille/munin-memory/releases/tag/v0.1.0
