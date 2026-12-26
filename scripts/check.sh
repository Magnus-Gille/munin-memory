#!/usr/bin/env bash
# Single check entry point for Munin Memory (local and CI).
# Note: quickstart:smoke runs separately in CI because full-install smoke takes >2 min.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

echo "==> lint"
npm run lint

echo "==> typecheck"
npm run typecheck

echo "==> typecheck:tools"
npm run typecheck:tools

echo "==> build"
npm run build

echo "==> test:coverage"
# Enforces the V8 coverage ratchet floors in vitest.config.ts. Raise floors
# when coverage improves; never lower them to admit a regression.
npm run test:coverage

echo "==> benchmark:ci-gate"
# Deterministic lexical retrieval gate over a committed synthetic corpus.
# Re-bless intentional changes with: npm run benchmark:ci-gate -- --update-baseline
npm run benchmark:ci-gate

echo "==> benchmark:ci-gate:hybrid --require-vec"
# Hermetic FTS5 + vector KNN gate over committed frozen embeddings.
# --require-vec makes a missing sqlite-vec a hard failure so the gate cannot
# silently no-op. Re-bless with:
#   npm run benchmark:ci-gate -- --hybrid --update-baseline
npm run benchmark:ci-gate:hybrid -- --require-vec

echo "==> git diff --check"
if [ -n "${CHECK_DIFF_BASE:-}" ]; then
  git diff --check "${CHECK_DIFF_BASE}...HEAD"
else
  git diff --check
fi

echo "==> all checks passed"
