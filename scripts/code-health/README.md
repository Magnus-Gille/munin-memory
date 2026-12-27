# Code Health producer

Daily, report-only measurements of this repository for
[Heimdall](https://github.com/Magnus-Gille/heimdall/blob/main/docs/repo-onboarding.md).
`.github/workflows/code-health.yml` runs `collect.mjs` on `main` and uploads a
`code-health-v1` artifact (contract v1). Heimdall downloads it; nothing is pushed
and no other job depends on it. This is separate from the `memory_code_health`
tool, which stores agents' own observations.

| Metric | What is measured |
|---|---|
| `complex_functions` | Functions in `src/` with cyclomatic complexity above 20 (ESLint, inline disables ignored). |
| `unused_candidates` | Unused files, dependencies, exports and types from knip. The graph is `unqualified`: every candidate is a hint, not permission to delete. |
| `coverage` | Line coverage of all of `src/`, from the normal `test:coverage` run. |
| `ci_first_attempt` | First-attempt outcome of push runs of `ci.yml` on `main` in the last 28 days. Only runs of the current workflow definition count; action version pins are ignored in that comparison. |
| `confirmed_regressions` | Reported as `unknown`: it needs a release survey reviewed by the owner. |

A metric that cannot be measured is sent as `failed`, and the others are still sent.
Heimdall raises a warning when it has admitted nothing for 48 hours.

## Changing something

- **A metric's definition:** bump its `scope_version` in `slots.json`. Heimdall keeps
  a hash-pinned copy of that file, so update and deploy Heimdall **before** merging
  here. Any other edit to `slots.json` also needs a new pin there.
- **Jobs in `ci.yml`:** update `CI_JOBS` in `collect.mjs`; a test compares the two.
- **knip:** pinned in `tooling/`, outside the server's own dependencies.

## Running it locally

```bash
npm run test:coverage
mkdir -p /tmp/ch-tooling && cp scripts/code-health/tooling/package*.json /tmp/ch-tooling/
npm ci --ignore-scripts --prefix /tmp/ch-tooling
GITHUB_RUN_ID=1 GITHUB_RUN_ATTEMPT=1 GITHUB_REPOSITORY=Magnus-Gille/munin-memory \
  GITHUB_TOKEN=$(gh auth token) node scripts/code-health/collect.mjs \
  --output /tmp/code-health-v1 --tooling /tmp/ch-tooling --coverage coverage
```

Install the tooling outside the repository: Vitest would otherwise pick up test files
from its `node_modules`.
