# Munin Memory

Persistent memory for AI assistants, self-hosted and provider-portable.

Named after Munin, one of Odin's two ravens — the one responsible for memory.
Munin Memory is unrelated to the established Munin network-monitoring project.

## Why

AI assistants forget everything between conversations. The context you build up — project decisions, personal preferences, how your systems work — evaporates when the session ends.

Some providers offer built-in memory features, but that context lives on their servers, in their format, under their control. If you switch providers, or they change their terms, or they shut down — your accumulated context goes with them.

Munin Memory is a different approach: a lightweight [MCP](https://modelcontextprotocol.io/) server that stores your AI's memory in a SQLite database **you own and control**. It runs on a Raspberry Pi, a VPS, or your laptop, and any MCP-compatible client can use the same memory contract.

The underlying principle: **your AI's memory is your data, and it should live on your infrastructure.**

For the full argument, see [Resilient and Sovereign AI](https://gille.ai/en/blog/resilient-and-sovereign-ai/).

## What it does

Munin is more than a key-value store for AI. The features are designed around how an assistant actually needs to think across time, across devices, and across people.

- **Background consolidation (the "sleep" feature)** — an optional worker periodically synthesizes recent log entries into an enriched `synthesis` entry via the configured LLM endpoint, extracting decisions, open threads, and cross-namespace references. The human-maintained `status` entry is treated as ground truth: the synthesizer supplements it, but can never override phase or lifecycle. Ground-truth anchoring is enforced in the prompt, not by trust. Consolidation is limited to `internal` inputs until a provider has explicit approval for higher classifications; a custom endpoint URL alone is not treated as proof of local or approved processing. `client-confidential` and `client-restricted` inputs are skipped before any provider call.
- **Computed lifecycle dashboard** — `memory_orient` returns a single "where is everything" view, computed dynamically from status entries in `projects/*` and `clients/*` and grouped by lifecycle (active, blocked, completed, stopped, maintenance, archived). The default handshake is `detail:"compact"`, which lists only live work: dormant (active but untouched for 60 days), maintenance, stopped, completed and archived groups come back as counts plus any rows that need attention, and `include_parked:true` lists them; `detail:"beginner"` swaps live estate data for the mental model, starter tool index, workflows, and safe write examples. No manual workbench to keep current.
- **Retrospective synthesis tools** — `memory_narrative`, `memory_commitments`, `memory_patterns`, and `memory_handoff` derive reviewable, source-backed signals from logs and audit history: blocker age, decision churn, open commitments, anti-patterns, and handoff packs between environments or agents. `memory_commitments` is deliberately conservative: canonical tracked-status `Next Steps`, dated future clauses in visible tracked-status prose, explicit `memory_log` commitment phrases such as `We agreed to: ...` or `I commit to: ...`, and future-dated `memory_log` phrases can surface here. Generic non-status state fields are not commitment sources. Legacy plain markdown status blobs with ad-hoc `Next Steps:` headings remain readable but are not commitment-eligible until migrated to the canonical structure. Every surfaced signal is tied to an explicit source entry — no hidden policy, no hallucinated summaries.
- **Two memory types** — state entries (mutable, current truth) and log entries (append-only, chronological history). A clean conceptual model that maps to how projects actually evolve.
- **Atomic state-write preconditions** — `memory_update_status` and `memory_write` support compare-and-swap (`expected_updated_at`) so concurrent environments do not blindly overwrite each other. `memory_write` also supports `create_if_absent: true` for ledgers and other first-writer-wins state: exactly one competing writer creates the key, while losers receive a typed conflict and the winner's `current_updated_at`. For sandbox-safe dry runs, `memory_update_status` also accepts `validate_only: true`, which runs the full auth/classification/CAS/validation path and returns the normalized preview without writing.
- **Explicit correction history** — `memory_write` and `memory_log` accept `supersedes` plus a mandatory `expected_updated_at` to create a new revision without destroying the original evidence. Normal retrieval returns only the current revision; `memory_get` can open historical UUIDs and `memory_read(as_of)` rewinds recorded correction lineage. Ordinary overwrites, patches, and legacy backfilled rows do not persist general time-travel history, so uncovered timestamps return `found:false` with `history_available:false` instead of inventing a revision.
- **Advisory intake quality gate** — full `memory_write` and `memory_log` calls return a local quality report for duplicate keys, overlap/consolidation candidates, sparse content, tag drift, and deep namespaces. Read-authorized reports include the visible sample count, cap, and truncation status; write-only reports omit these fields. Tag findings describe the evaluated sample. Analysis is bounded to authorized current entries, persisted internally for measurement, and never blocks the underlying write.
- **Settled write classifications** — write-like responses return the effective stored `classification` that was resolved and persisted before the response and audit row were emitted. Optional background work still remains non-blocking, but there is no synthetic provisional classification state.
- **Hierarchical namespaces** — `projects/website`, `people/alice`, `decisions/tech-stack`, `clients/acme`, and so on. Prefixed tags (`client:acme`, `person:alice`, `topic:ai-education`) cross-reference entries without rigid schemas.
- **Three search modes** — keyword (FTS5), semantic (vector embeddings), and hybrid (fused via Reciprocal Rank Fusion). Semantic modes are optional and profile-dependent.
- **Exact, bounded query pagination** — multi-page `memory_query` results use short-lived opaque cursors backed by server-side snapshots only when more than one page is needed. Cursor validity ends exactly 5 minutes after creation; physical rows are pruned at startup and periodic HTTP/stdio maintenance, at most one maintenance interval after expiry during normal runtime. Snapshots are capped per principal and globally, a caller may evict only its own oldest active snapshots, and resumed pages keep the frozen membership/order and explanation inputs while re-checking current visibility, expiry, and redaction on every page. Cursor integrity uses a per-snapshot HMAC secret, while the legacy `access_fingerprint` column stores an exact versioned canonical access-shape binding rather than a digest. Semantic `total_matched` is exact (unless `retrieval.candidates_truncated`) over currently retrievable candidates indexed with the exact active embedding identity; entries without a compatible embedding are outside that candidate set. Hybrid totals are exact (unless `retrieval.candidates_truncated`) over the union of lexical matches and those currently retrievable semantic candidates, so an entry without an embedding can still match lexically. These are retrieval-candidate rules: server-policy canonical orientation and blocked/needs-attention entries may then be injected before final reranking, become members of the frozen result set, and count in final `total_matched`. A query never fails for matching too many candidates: at most the best 500 are kept and pageable, `retrieval.candidates_truncated: true` with `retrieval.candidate_cap: 500` marks truncation on every page (`total_matched` is then a lower bound), and structural reranking only reorders the 50 best-relevance candidates.
- **Multi-principal access control** — server-enforced namespace isolation. The owner gets full access; family members, agents, and external principals get scoped permissions. OAuth clients auto-map to principals via a trusted proxy email header. A `munin-admin` CLI manages principals, devices, and service tokens.
- **Outcome-aware retrieval** — Munin observes what the assistant does after each retrieval (opened a result? wrote in the namespace? reformulated the query?) and accumulates per-entry signals over time. Inspectable via `memory_insights`; explicit feedback via `memory_retrieval_feedback`.
- **Cursorable change feed + provenance** — `memory_history` distinguishes newest-first browsing (`older_cursor`, `has_older`) from ascending sync (`cursor`, `next_cursor`, `has_newer`). The initial newest-first page emits the forward watermark (`sync_cursor`, or `0` for an empty feed); older pages return `sync_cursor: null`, and sync pages preserve or advance the numeric watermark. Entries and audits carry actor provenance.
- **Content security** — writes are heuristically scanned for common secrets (API keys, tokens, inline passwords) and rejected before storage. Confidential OAuth client secrets are encrypted at rest.
- **Dual auth** — Bearer token (simple) + OAuth 2.1 with dynamic client registration and PKCE (for web and mobile clients).
- **Two transports** — stdio (local) and Streamable HTTP (network).

Twenty-five MCP tools in total. The compact checked inventory is in [AGENTS.md](AGENTS.md#mcp-tools-exposed).

## What it looks like in practice

These features exist to solve specific friction points that appear once you actually use persistent AI memory every day:

- **"What's next?" gives a real answer.** Open any project and ask. `memory_orient` returns the computed dashboard grouped by lifecycle; for a specific project, the synthesis entry provides the consolidated arc — decisions, blockers, and open threads — without you having to paste a summary. Every orient response now includes `generated_at` plus explicit response-budget metadata, so trimmed handshakes say exactly what was omitted or truncated instead of failing silently. The consolidation worker quietly rolls logs into a readable synthesis while you're away.
- **Decisions survive the conversation that made them.** When you decide something, log it once. Six weeks later, `memory_narrative` or `memory_commitments` surfaces it with rationale and timestamp. No searching through chat history.
- **Cross-environment continuity.** Different coding agents, desktop clients, and web or mobile MCP clients can share one Munin instance. A status update from one environment is available to the next, and `memory_update_status(validate_only:true)` lets a caller rehearse the exact normalized status update in a sandbox namespace before touching tracked state. The two-layer model (local detail files + Munin summary state) keeps each environment fast without losing coherence.
- **Cross-namespace awareness.** The consolidator extracts references between namespaces — "this project depends on `people/alice` finishing X". Later, when you update Alice's status, you can see what's blocked on her.
- **Honest retrospection.** `memory_patterns` only surfaces patterns that are backed by actual source entries. `memory_commitments` tracks open, overdue, at-risk, and completed follow-through. Nothing is invented — every signal points back to a source.
- **Shared memory with scoped access.** A family member or a research agent can use the same Munin server without seeing your work namespaces. Principals have namespace rules and the server enforces them on every tool call, with denial semantics that make disallowed namespaces invisible rather than merely refused.
- **Handoff between agents.** When one agent (or one environment) hands work to another, `memory_handoff` assembles a source-backed pack: current state, recent decisions, open loops, recent actors, and recommended next actions. Tuned for multi-agent setups where context transfer matters.
- **Durable review before capture.** `memory_extract persist:true` saves bounded,
  principal-scoped proposals without changing memory truth. `memory_review`
  provides `list`, `get`, exact `preview`, `edit`, `decline`, `approve`, and
  reviewed `prepare_undo`. Successful preview responses are metering-free pure
  reads: they return `preview_wrote_memory:false`, separately report
  `approval_would_write_memory:true|false`, close `approval_status` to
  `would_write | would_conflict | duplicate_noop | not_approvable`, optionally
  include `approval_error { code, message }`, and may include `persisted_status`
  when Munin is surfacing a derived effective status such as `expired` without
  mutating the stored row. Request-level preview errors such as
  `validation_error`, `not_found`, and `payload_expired` omit those effect
  fields because there is no preview payload to describe. Preview no longer
  returns the old ambiguous `writes_memory` field. Approval itself re-runs
  authorization, classification, secret, source-freshness, and CAS gates, and
  it remains the only step that can change memory truth. When approval rejects
  without applying, it returns the same machine-readable code preview
  advertised; for example, an expired proposal rejects with `ok:false`,
  `error/code:"review_expired"`, and `status:"expired"`. Non-terminal
  approve-time precondition rejections also append a durable
  `approval_conflict` event that `memory_review get` exposes.

## Architecture

```
 ┌──────────────┐  ┌──────────────┐  ┌──────────────┐
 │ Coding agent │  │Desktop client│  │  Web client  │
 │  (stdio)     │  │  (Bearer)    │  │  (OAuth)     │
 └──────┬───────┘  └──────┬───────┘  └──────┬───────┘
        │                 │                 │
        └─────────────────┼─────────────────┘
                          │ HTTPS
               ┌──────────┴──────────┐
               │    Reverse proxy    │
               │ (Cloudflare Tunnel, │
               │   nginx, etc.)      │
               └──────────┬──────────┘
                          │
┌─────────────────────────┴───────────────────────────┐
│              Munin Memory MCP Server                │
│  Node.js · TypeScript · Express · HTTP transport    │
├─────────────────────────────────────────────────────┤
│  SQLite + FTS5 (keyword search)                     │
│  Optional: sqlite-vec + embedding backend           │
└─────────────────────────────────────────────────────┘
Also supports stdio transport for any local MCP client.
```

Key technology choices:
- **SQLite** — single-file database, no server process, runs everywhere including ARM64
- **FTS5** — built-in full-text search, no external service needed
- **sqlite-vec** — optional vector similarity search for semantic queries
- **Embedding backend** — local embedding generation is supported today, but it is not assumed for every hardware profile
- **MCP** — open protocol, not locked to any provider

## Hardware Profiles

Munin Memory now has an explicit tiered appliance direction instead of assuming every Raspberry Pi deployment should run the same feature set.

| Profile | Target | Default expectations |
|---------|--------|----------------------|
| `zero-appliance` | Raspberry Pi 3A+ / Zero 2 W (512MB class) | Core memory **plus q8 semantic/hybrid search**. The 2026-06-18 on-hardware RAM-fit sweep refuted the earlier "semantic is out by hardware constraint" assumption: q8 MiniLM holds a peak working set ≈ 74–99 MB and fits even a 128MB cgroup cap. |
| `zero-plus` | Raspberry Pi 5 2GB class hardware | Core memory plus q8 semantic/hybrid search with more headroom (larger embedding batch, bigger page cache). |
| `full-node` | Raspberry Pi 4/5 4GB+, mini PC, VPS, or stronger hardware | Full public-remote deployment, OAuth, and local semantic/hybrid search. |

No full rewrite is recommended as the first move: keep the MCP and SQLite contract stable. The 2026-06-18 RAM-fit sweep validated the constrained profile on real hardware and settled the entry tier — Zero/3A+ stays viable as `zero-appliance` with q8 semantic ON. Select a tier with the `MUNIN_PROFILE` env var. See [docs/appliance-profiles.md](docs/appliance-profiles.md) for the full rationale and the validated findings.

## Getting started

### Prerequisites

- Node.js 22+ (Node 24 LTS preferred)
- npm

### Canonical five-minute path

```bash
git clone https://github.com/Magnus-Gille/munin-memory.git
cd munin-memory
./scripts/quickstart.sh
```

The quick start installs the locked dependencies, builds Munin, preflights the
runtime/SQLite/paths/profile/port/auth posture, generates placeholder-only
configs for Codex, Claude Code, Claude Desktop, and generic Streamable HTTP,
then verifies orient → status/health → write/log → resume → read against a fresh
or existing owner-only database. It defaults to local stdio and lexical search so
first success needs neither a bearer credential nor an embedding-model download.

See [the five-minute quick-start guide](docs/quickstart.md) for client setup,
semantic enablement, measurements, upgrade/rollback, and uninstall behavior.

For developer-only manual setup, run `npm ci && npm run build` and use the
transport commands below.

### Local mode (stdio)

The simplest way to run is to configure your MCP client to launch:

```bash
node /absolute/path/to/munin-memory/dist/index.js
```

An optional Claude Code registration example is
`claude mcp add-json munin-memory '{"command":"node","args":["/absolute/path/to/munin-memory/dist/index.js"]}'`.

### Network mode (HTTP)

For remote access — run as a service, connect from any device:

```bash
# Generate an API key
export MUNIN_API_KEY=$(openssl rand -hex 32)

# Start the server
MUNIN_TRANSPORT=http MUNIN_API_KEY=$MUNIN_API_KEY node dist/index.js

# Verify the unauthenticated health endpoint
curl http://127.0.0.1:3030/health
```

The HTTP bearer token configured as `MUNIN_API_KEY` is a shared owner
credential: requests authenticated with it are intentionally attributed to
`owner`. For tenant or service clients that need distinct attribution, provision
an agent principal and use its one-time service token instead. Grant only the
namespaces that client needs; this example covers both direct state entries in
`traces/codex-tenant` and optional child namespaces below it:

```bash
npx munin-admin principals add codex-cli \
  --type agent \
  --rules '[{"pattern":"traces/codex-tenant","permissions":"rw"},{"pattern":"traces/codex-tenant/*","permissions":"rw"}]'
```

The command prints the raw token once. Configure the client with that token as
`Authorization: Bearer ...`; writes and `memory_history.agent_id` will then use
`codex-cli` rather than `owner`. If the client only writes child namespaces, omit
the exact rule; if it only writes state keys directly in one namespace, omit the
`/*` rule.

### Connect from an OAuth-capable client

When running in HTTP mode, the server exposes OAuth 2.1 endpoints. Configure your MCP client with the server URL and the OAuth flow handles authentication automatically. For public deployments, `/authorize` and `/authorize/approve` require the configured trusted proxy header/value pair. If `MUNIN_OAUTH_IDENTITY_HEADER` is configured, the request must also include an email that resolves to one active principal, including the owner; that identity header never replaces the proxy gate. The gate is a plain header comparison, not a signature check, so use a dedicated header whose value is a long random secret set by the proxy (not an email address), and make sure the server is reachable only through the proxy. When using `MUNIN_OAUTH_IDENTITY_HEADER`, the owner principal's email must be the owner's real address; the initial migration seeds it from `MUNIN_OAUTH_TRUSTED_USER_VALUE`, so correct it with the admin CLI on a fresh database. Loopback owner consent is available only when the issuer URL is local and the request connects directly over loopback.

## Configuration

All configuration is via environment variables. Copy `.env.example` for a starting point.

| Variable | Default | Description |
|----------|---------|-------------|
| `MUNIN_TRANSPORT` | `stdio` | Transport: `stdio` or `http` |
| `MUNIN_HTTP_PORT` | `3030` | HTTP server port |
| `MUNIN_HTTP_HOST` | `127.0.0.1` | HTTP bind address |
| `MUNIN_API_KEY` | — | Bearer token (required for HTTP mode) |
| `MUNIN_RATE_LIMIT_PER_CALLER_MAX` | `60` | Authenticated MCP requests admitted per caller per window |
| `MUNIN_RATE_LIMIT_PER_CREDENTIAL_MAX` | `180` | Aggregate requests admitted per authenticated principal/client credential per window |
| `MUNIN_RATE_LIMIT_GLOBAL_MAX` | `300` | Process-wide MCP admission backstop per window |
| `MUNIN_RATE_LIMIT_WINDOW_MS` | `60000` | Continuous-refill admission window in milliseconds |
| `MUNIN_RATE_LIMIT_MAX_CALLERS` | `1000` | Maximum independently tracked caller buckets; overflow remains capped |
| `MUNIN_ACCESS_LOG_MODE` | `summary` | HTTP request log to stderr: `summary` aggregates successful and rate-limited requests into one `access_summary` line per interval; `verbose` writes one line per request |
| `MUNIN_ACCESS_LOG_INTERVAL_MS` | `60000` | Summary interval in milliseconds (clamped to 1000–3600000) |
| `MUNIN_ACCESS_LOG_SLOW_MS` | `5000` | Requests at or above this duration are logged individually; `0` disables slow-request lines |
| `MUNIN_ACCESS_LOG_MAX_INDIVIDUAL` | `20` | Individual lines (errors other than 429, slow requests) allowed per interval for each source (client id, or the shared unauthenticated source) and class (5xx or other), with a total ceiling of five times this value; overflow is counted as `suppressedIndividual` |
| `MUNIN_MEMORY_DB_PATH` | `~/.munin-memory/memory.db` | Database file location |
| `MUNIN_PROFILE` | — | Optional hardware preset: `zero-appliance`, `zero-plus`, or `full-node` |
| `MUNIN_TOOL_PROFILE` | `full` | `core` exposes only the eight everyday tools; a comma-separated list selects an explicit set. This roughly halves the tool list re-sent with every model request. |
| `MUNIN_RESPONSE_MODE` | `full` | `compact` drops redundant metadata from query, orient and write responses. Content, safety flags and degradation signals are kept. |
| `MUNIN_QUERY_PREVIEW` | `prefix` | `match` shows a same-length `memory_query` preview window around the best literal match of the query instead of the first 500 chars, and adds `content_preview_offset`. Ranking and returned entries are unchanged. |
| `MUNIN_STATUS_LOG_TAIL` | `false` | Experimental. `true` adds `logs_since_status` and up to five short previews of newer logs when a tracked project status is read. |
| `MUNIN_ANALYTICS_EXCLUDE_NAMESPACES` | `tasks/*` | Namespaces whose successful calls are left out of usage analytics. Comma-separated patterns; empty records everything. Failed calls are always recorded. |
| `MUNIN_EMBEDDINGS_ENABLED` | `true` | Enable semantic search |
| `MUNIN_EMBEDDINGS_MODEL` | profile-dependent; otherwise `Xenova/bge-small-en-v1.5` | Local embedding model |
| `MUNIN_EMBEDDINGS_REVISION` | built-in BGE/MiniLM commit pins | Immutable 40-character Hugging Face commit SHA; required for custom models |
| `MUNIN_DOCTOR_INTERVAL_MINUTES` | `60` | HTTP server only: minutes between memory self-tests. Each run writes, reads back and searches for a random phrase as every active principal, then rolls it back. `0` turns it off. Results: server log, `memory_health` and `memory_orient`; on demand with `munin-admin doctor run` |
| `MUNIN_SEMANTIC_ENABLED` | `true` | Allow semantic search requests |
| `MUNIN_HYBRID_ENABLED` | `true` | Enable hybrid search (FTS5 + vector) |
| `MUNIN_OAUTH_ISSUER_URL` | `http://localhost:3030` | OAuth issuer (set to your public URL) |
| `MUNIN_OAUTH_CLIENT_SECRET_KEY` | — | Optional dedicated key for encrypting confidential OAuth client secrets at rest; defaults to `MUNIN_API_KEY` (warns); rotate via `docs/oauth-wrap-key-rotation.md` |
| `MUNIN_OAUTH_TRUSTED_USER_HEADER` | — | Trusted header name required for public OAuth consent |
| `MUNIN_OAUTH_TRUSTED_USER_VALUE` | — | Exact trusted header value required for public OAuth consent; use a long random secret (e.g. `openssl rand -hex 32`), not an email address |
| `MUNIN_OAUTH_IDENTITY_HEADER` | — | Optional trusted-proxy header containing the authenticated user's email; requires the trusted header/value gate and must resolve to one active principal |
| `MUNIN_OAUTH_ALLOW_LOCALHOST_CONSENT` | `true` | Allow consent from direct loopback connections when the issuer URL is local |
| `MUNIN_OWNER_ALIASES` | legacy compatibility alias | Optional comma-separated owner names recognized by orientation and injection checks |
| `MUNIN_OWNER_PROFILE_NAMESPACE` | `people/owner` | Canonical owner-profile namespace; lookup falls back to existing `people/magnus` data |

See `.env.example` for the full list.

Embedding compatibility uses a versioned identity containing the model revision,
effective dtype, dimensions, pooling, normalization, preprocessing, installed
Transformers/ONNX versions, CPU provider, platform and architecture. Changing any
identity field causes the background worker to re-embed entries. Legacy vectors
without an identity are also re-embedded; they are never treated as compatible.
Writes remain independent of this work. Until compatible vectors exist, semantic
search can have no candidates; hybrid search still includes lexical matches.
Invalid custom-model revisions or unavailable runtime metadata disable embeddings
and requests explicitly fall back to lexical search.
Model IDs must be Hugging Face `owner/repository` IDs. Unversioned local model
directories and URLs are unsupported; `MUNIN_EMBEDDINGS_LOCAL_ONLY=true` reloads
only the pinned revision from the filesystem cache.

Before rollout, audit an existing database or snapshot without migrations, model
loads or writes:

```bash
node --import tsx scripts/embedding-compatibility.ts --db /absolute/path/to/snapshot.db
```

Run the preview with the intended model/revision/dtype and runtime installed. Its
counts include compatible vectors, incompatible/unknown vectors and the total
re-embedding backlog. `memory_health` exposes the same identity and compatible
coverage. The preview does not start the worker. See
[embedding compatibility](docs/embedding-compatibility.md) for migration and
recovery details.

## Credential storage (MCP bridge)

The stdio-to-HTTP bridge (`dist/bridge.js`) needs a Bearer token and optionally Cloudflare Access client credentials to talk to a remote Munin server. MCP clients typically pass these via env vars in their config file, which means the secrets end up in plaintext on disk (often `0644`, syncable to dotfile repos, easy to screenshot).

Legacy clients still invoking `scripts/stdio-bridge.mjs` should set
`MUNIN_REMOTE_URL` to the final HTTP(S) MCP endpoint, without URL userinfo. That
standalone script follows at most five 307/308 redirects within the exact same
origin (scheme, hostname and port), preserving the POST or DELETE method and
body. It rejects 301/302/303 redirects, origin changes, URL userinfo and invalid
redirect targets; use the final endpoint instead of a login or redirect URL.
This policy applies to session cleanup as well as message forwarding. To migrate,
run `npm run build` and point the client's command at `dist/bridge.js`; the same
endpoint and credential environment variables are supported.

**Recommended: store secrets in a `chmod 600` JSON file, not in your MCP client config.**

```bash
mkdir -p ~/.config/munin
cat > ~/.config/munin/credentials.json <<'JSON'
{
  "auth_token": "…",
  "cf_client_id": "…",
  "cf_client_secret": "…"
}
JSON
chmod 600 ~/.config/munin/credentials.json
```

Then point the bridge at the file in your MCP client config (example: `~/.codex/config.toml`):

```toml
[mcp_servers.munin-memory.env]
MUNIN_REMOTE_URL = "https://munin.example.com/mcp"
MUNIN_CREDENTIALS_FILE = "/Users/you/.config/munin/credentials.json"
```

Claude Desktop uses the same pattern. Merge this entry into the `mcpServers`
object of `claude_desktop_config.json` (on macOS,
`~/Library/Application Support/Claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "munin-memory": {
      "command": "node",
      "args": ["/absolute/path/to/munin-memory/dist/bridge.js"],
      "env": {
        "MUNIN_REMOTE_URL": "https://munin.example.com/mcp",
        "MUNIN_CREDENTIALS_FILE": "/Users/you/.config/munin/credentials.json"
      }
    }
  }
}
```

> [!WARNING]
> **Do not pass Munin credentials to `mcp-remote` (or any other launcher) with
> `--header`.** A setup such as
> `"args": ["mcp-remote", "https://munin.example.com/mcp", "--header", "Authorization: Bearer <token>"]`
> (or `CF-Access-Client-Secret: <secret>`) places the secret in the process
> argument list. On the same machine, any local process — including a coding
> agent that runs `ps aux`, `pgrep -fa` or reads `/proc/<pid>/cmdline` — can read
> it, and an agent's command output can then land in transcripts and request
> logs. Rotating the credential afterwards does not undo that exposure.
> The same applies whenever a shell or wrapper script expands a variable into the
> header before starting the process (for example
> `mcp-remote … --header "Authorization: Bearer $MUNIN_AUTH_TOKEN"` in a shell):
> the expanded value is what ends up in argv. Use the bundled bridge with `MUNIN_CREDENTIALS_FILE` as shown above,
> so the secret is read from a `0600` file at runtime and never appears on a
> command line. If a client still uses `mcp-remote` with header credentials,
> migrate it and rotate the exposed bearer token and Cloudflare Access service
> token.

The bridge refuses to read a credentials file that is group- or world-accessible — fix perms with `chmod 600`. If both the file and inline env vars are set, the file wins and a stderr warning lists the env vars that were ignored.

All three fields are optional; omit `cf_client_id` / `cf_client_secret` if you don't use Cloudflare Access. Rotate the Bearer token at a cadence that fits your threat model — once a quarter is a reasonable default for a personal deployment.

Each bridge process also sends a generated, non-secret `X-Munin-Client-Id` so
several agents sharing one legacy bearer credential receive independent admission
buckets. Set `MUNIN_BRIDGE_CLIENT_ID` to a stable opaque label when correlation
across bridge restarts is useful. The caller ID is a cooperative partition, not an
authentication boundary: the authenticated principal/client credential retains an
aggregate bucket, and the process retains a global backstop. Separate OAuth clients
or agent service tokens provide the strongest isolation.

The bridge retries only a Munin admission 429 marked
`X-Munin-Rate-Limit: admission-v1`, which is emitted before the request body is
processed and is therefore safe to replay. Unmarked proxy or upstream 429 responses
are returned without replay. Marked responses follow the server's `Retry-After`,
with positive jitter and bounded defaults: two retries, a 10-second total wait
budget, and 250 ms maximum jitter. Override these with
`MUNIN_BRIDGE_RATE_LIMIT_RETRIES`, `MUNIN_BRIDGE_RATE_LIMIT_MAX_WAIT_MS`, and
`MUNIN_BRIDGE_RATE_LIMIT_JITTER_MS`. Authentication failures (401/403) and other
HTTP failures are never retried, except the gateway errors described below.

Thrown network errors are reported with a sanitised cause summary: an error code, an
allowlisted syscall and a fixed description from a constant table (for example
`ECONNREFUSED connect: connection refused`). Cause-message free text is excluded
from that summary; original SDK, HTTP and body error messages can still be retained.
Only read-only requests (non-`tools/call` messages and an allowlist of read tools) are
retried after thrown network failures: up to five times with backoff of about
0.25, 1, 2, 4 and 8 seconds plus up to 250 ms jitter, within a 20-second total
backoff budget and the request timeout. That window lets the bridge's MCP
`initialize` handshake ride out a short connectivity gap, such as a laptop waking
or Wi-Fi reconnecting, instead of leaving the client's server marked failed. Override
with `MUNIN_BRIDGE_NETWORK_RETRIES` (0–10) and `MUNIN_BRIDGE_NETWORK_MAX_WAIT_MS`
(up to 60000). HTTP 502, 503 and 504 answers to read-only requests are retried from
the same budget: that is what a tunnel or reverse proxy returns while the server
restarts. The session-ending `DELETE` is the exception and is not retried. When the
budget is spent the last response is returned, so the usual HTTP status error is
reported; if the request timeout expires first, the timeout error is reported instead.
Time spent on network and gateway retries does not count against the 429 budget above.
Writes are never retried automatically after a
thrown network failure or a gateway error, because neither proves the server did not
apply the request. The server-marked `admission-v1` 429 path above remains retryable because it
rejects before execution. A write that fails reports what is known: when the chain
proves the failure happened while connecting, the error says the request was most
likely not applied; otherwise it says it may or may not have been applied. Either way,
use keyed recovery below when supported, or check with `memory_read` or `memory_history` before repeating it. The same guidance
(and the request id) is added when a write's JSON response body cannot be read or an
HTTP error occurs. Servers advertising write recovery use JSON responses so the bridge also observes response-body failures. Older SSE servers can still report asynchronous stream errors outside this guidance.
The bridge's own timeout is never retried. Each request carries an
`X-Munin-Request-Id` header (reused across retries) that appears in bridge errors
and network retry and failure stderr logs; the server logs it as `requestId` when
well-formed and otherwise ignores it.

### Recovering a write after a lost response

`memory_write`, `memory_log`, and `memory_update_status` accept an optional UUID
`idempotency_key`. Generate it before sending a write and retain the complete
arguments until its outcome is known. If the response is lost, call the same tool
with exactly the same arguments and key. The server either applies an uncommitted
operation once, or returns the original committed outcome metadata with
`idempotency_replayed:true`. A first success includes `idempotency_replayed:false`.

Keys belong to the authenticated principal. Reusing one with another tool,
namespace, or arguments returns `idempotency_conflict`. JSON object property order
and UUID letter case are ignored; array order and omitted versus explicit values
are preserved. A new intentional operation needs a new key. A dry run
(`validate_only:true`) validates normally and never reserves a key.

The write and its receipt commit in one SQLite transaction. Replay skips stale
CAS and correction checks because it retrieves an already committed operation.
It returns original identifiers, status and timestamps. `entry_available` reports
whether the original entry still exists; `entry_changed` also marks superseded
revisions. Classification checks include the successor chain. It does not return cached
content, status sections, intake reports or hints; read current memory separately.
Namespace write access, classification and the caller's current visibility ceiling
are checked again. Revoked access does not grant receipt access.

Receipts retain only principal/key, an argument hash and minimal outcome metadata.
They have no expiry and survive entry deletion, so replay cannot recreate deleted
memory. They are included in database backups. Restoring a backup from before an
operation also loses its receipt; recovery cannot deduplicate operations outside
the restored database history. Receipt metadata persists after content deletion.

A compatible bridge learns support from the authenticated HTTP response header
`X-Munin-Write-Replay: v1`, then adds a UUID to supported writes that lack one.
It preserves explicit keys and excludes read calls, notifications and dry runs.
When a keyed write fails, the error includes the key and same-argument recovery
instructions. If the response no longer confirms support, the error still retains
the key and asks the caller to verify server support before repeating the write.
It never automatically retries writes after network errors. Old
servers without the capability header receive no automatically injected key.
`memory_status.features.idempotent_writes` also exposes server support.

Stateless HTTP requests still use a fresh server and transport per POST. JSON
responses let the bridge surface a lost or unreadable response body as a failed
request. This provides safe outcome recovery; the historical production network
failure's cause has not been established.

## Grimnir ecosystem

Munin is the persistent-memory component in the broader Grimnir ecosystem. Hugin
dispatches work, gille-inference provides an OpenAI-compatible inference gateway,
Mimir serves artifacts, Heimdall observes service health, and the Grimnir repository
documents the system contract. Munin does not require any of them: its supported
boundary is MCP plus SQLite, so it remains useful as a standalone server.

Compared with mem0, Zep/Graphiti, Letta, LangMem, basic-memory, and the MCP reference
memory server, Munin emphasizes an inspectable state-plus-log model, a single-file
self-hosted database, server-enforced namespace isolation, and first-class MCP over
both stdio and HTTP. It does not yet offer a managed cloud, automatic relationship
graphs, or turnkey conversation ingestion. See
[docs/competitive-analysis.md](docs/competitive-analysis.md) for the dated survey.

## Deploying to Linux or Raspberry Pi

The included deployment path is a generic systemd-oriented starting point:

1. **Deploy the code** — `./scripts/deploy-rpi.sh <your-pi-hostname>`
2. **Install the systemd service** — see `munin-memory.service` as a template
3. **Set up a reverse proxy** — Cloudflare Tunnel, Tailscale, WireGuard, nginx, or whatever fits your setup
4. **Configure OAuth** — set `MUNIN_OAUTH_ISSUER_URL` to your public domain and configure `MUNIN_OAUTH_TRUSTED_USER_HEADER` + `MUNIN_OAUTH_TRUSTED_USER_VALUE` as the trusted proxy gate. For multi-principal consent, also set `MUNIN_OAUTH_IDENTITY_HEADER` to the proxy-authenticated user's email header.

The script renders the placeholders in `munin-memory.service`, refuses to deploy
over an existing Git checkout, and does not copy `.env` or database files. It
deploys only from a clean git tree and records the deployed SHA in
`~/munin-memory/.deployed-commit` after the service restarts
(`MUNIN_DEPLOY_ALLOW_DIRTY=1` overrides and marks the value `-dirty`). Review
the service user, paths, reverse-proxy trust boundary, and backup location for your
host before enabling it.

The optional `munin-backup.timer` intentionally has no destination default. It
supports two modes, configured in `~/munin-ops/.env`, and refuses to start if
neither is set rather than writing nowhere:

- **`remote`** — push to another host over ssh/rsync. Set `MUNIN_BACKUP_HOST` and
  `MUNIN_BACKUP_REMOTE_DIR`. The transfer is verified by comparing the
  destination's byte count against the snapshot, since `rsync` exiting `0` does
  not prove the bytes are readable there. Retention only runs after that check
  passes, so a failed transfer never prunes existing snapshots.
- **`local`** — write to a mounted volume. Set `MUNIN_BACKUP_MOUNT` to the
  filesystem root and `MUNIN_BACKUP_DIR` to an absolute child. The mount is
  verified before *and* after each write, symlinked path components are rejected,
  and the written file's filesystem identity is confirmed — so a dropped mount
  cannot silently redirect backups to the system disk.

`scripts/install-ops.sh` refuses to install a script whose destination model
differs from what the host is configured for, because that failure would
otherwise surface only as a missing backup days later.

The NAS backup can optionally publish a fixed, generic pass/fail status to
Heimdall's `nas-backup` panel. Set `HEIMDALL_HUB_URL` and
`HEIMDALL_FLEET_TOKEN` in `~/munin-ops/.env`; status delivery is best effort and
does not change the backup result. The backup service's `OnFailure` alert covers
timeouts and unexpected process kills. Stopping an in-progress oneshot backup
with `systemctl stop` may terminate it with SIGTERM and trigger `OnFailure`.
Current units do not suppress failure reporting for administrative stops. See
[systemd.service `SuccessExitStatus`](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html#SuccessExitStatus=).
`scripts/install-ops.sh` installs the status helper and alert unit with the
backup service.

For the broader appliance direction, the project now distinguishes between `full-node` and `zero-appliance` deployments. A Pi Zero 2 W is being treated as a constrained profile that needs explicit hardware validation rather than assumed feature parity. See [docs/appliance-profiles.md](docs/appliance-profiles.md).

## Design process

Every major feature was designed through structured adversarial debates between Claude (Opus) and Codex (GPT-5.4, earlier rounds used GPT-5.3). One AI proposes, the other critiques, they iterate, and the resolution becomes the implementation spec. Roughly two-thirds of Codex critiques change the plan in a non-trivial way, which is the entire reason the process exists.

The `debate/` directory holds the resolutions and round summaries. Highlights:

- `debate/resolution.md` — v1 core design (schema, queries, tools)
- `debate/expansion-resolution.md` — v2 features (tunnel, semantic search, OAuth)
- `debate/tunnel-security-summary.md` — 5-layer security architecture
- `debate/conventions-summary.md` — memory conventions and session protocol
- `debate/multi-principal-p1-summary.md` — multi-principal access control
- `debate/computed-dashboard-summary.md` — computed lifecycle dashboard
- `debate/admin-cli-summary.md` — `munin-admin` CLI

See [AGENTS.md](AGENTS.md#sources-of-truth) for the concise source-of-truth map; detailed architecture and spec amendments remain in `docs/`, `debate/`, and the implementation itself.

## Opinionated workflow

Munin works best with an explicit operating model — one where you define what goes into state entries versus log entries, which namespaces track project health, and when each environment writes versus just reads. Without that model, memory tends to drift: redundant state, lost history, stale dashboards.

Session conventions can be stored in Munin itself (in `meta/conventions`, surfaced by `memory_orient`). That entry is the instance's runtime contract and can be adapted for any MCP client.

For the underlying concepts — why the two entry types exist, what tracked statuses are for, and how to think about the two data layers — see [docs/usage-model.md](docs/usage-model.md).

## Tests

```bash
npm test              # Run the full Vitest suite
npm run test:watch    # Watch mode
```

## Status

Early-stage open source and intended for technically comfortable self-hosters.

Available today: 25 MCP tools, background consolidation through OpenRouter or a
compatible local endpoint, lifecycle and retrospective views, multi-principal
authorization, OAuth and service tokens, retrieval signals, and encrypted backup
helpers. The constrained profile has been validated under cgroup memory limits on
ARM64; appliance provisioning and user-experience testing on each named board remain
ongoing.

It is not a polished mass-market product or a managed service. Operators remain
responsible for TLS/reverse-proxy configuration, trusted OAuth headers, key custody,
backup restoration tests, upgrades, and review of any model-generated synthesis.

Built by Claude (Opus 4.6) and Magnus Gille, adversarially reviewed by Codex (GPT-5.4).

## Project docs

- [CHANGELOG.md](CHANGELOG.md) — release notes and version history
- [docs/vision.md](docs/vision.md)
- [docs/roadmap.md](docs/roadmap.md)
- [docs/appliance-profiles.md](docs/appliance-profiles.md)
- [docs/usage-model.md](docs/usage-model.md)
- [docs/review-inbox.md](docs/review-inbox.md)
- [docs/competitive-analysis.md](docs/competitive-analysis.md)
- [PUBLICATION.md](PUBLICATION.md) — publication and history-audit boundary
- [CONTRIBUTING.md](CONTRIBUTING.md)
- [SECURITY.md](SECURITY.md)

## License

[MIT](LICENSE)
