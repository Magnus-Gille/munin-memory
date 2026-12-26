# Review guide — Munin Memory

## Worst-case failures (always block)

1. **Cross-principal / namespace leak:** any registered tool skips
   `AccessContext`, leaks denied entries or owner-only analytics/health/
   consolidation data through derived fields, or exposes another principal's
   proposals/records.
2. **Migration / data loss:** an existing migration's meaning is altered, a
   migration is not forward-only/idempotent, DB `0600` creation or transaction
   boundaries weaken, or FTS/vector cleanup drifts out of sync.
3. **Auth / OAuth / secret bypass:** OAuth consent TOCTOU checks weaken,
   confidential client secrets are stored unencrypted, secret detection stops
   rejecting tokens/keys, or non-default `MUNIN_LLM_BASE_URL` leaks an
   OpenRouter key.
4. **Untrusted-content escalation:** stored content is executed as instructions
   or can autonomously complete a destructive preview/token/confirm flow.

## Review rules

- Every behavioral claim requires a concrete `file:line` citation and trigger.
- Convert grounded defects into failing-then-passing regression tests where
  practical; explain declined findings.
- Cap minor style/naming nits at 3 per review; focus on correctness, security,
  authorization, and data integrity.
- Don't review lockfile (`package-lock.json`), generated `dist/`, or benchmark
  fixture contents line by line, but always flag lockfile changes without a
  matching `package.json` change, resolved-host or integrity changes, benchmark
  baseline re-blessing, and coverage-floor decreases in `vitest.config.ts`.

## High-risk paths

- `.github/`, `.claude/`
- `scripts/check.sh`
- `vitest.config.ts`, `eslint.config.js`, `benchmark/ci-gate/`
- `src/access.ts`, `src/oauth.ts`, `src/security.ts`
- `src/migrations.ts`, `src/db.ts`, `src/tools.ts`
- `package.json`, `package-lock.json`, `tsconfig.json`
