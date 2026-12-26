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
npm run test:coverage

echo "==> benchmark:ci-gate"
npm run benchmark:ci-gate

echo "==> benchmark:ci-gate:hybrid --require-vec"
npm run benchmark:ci-gate:hybrid -- --require-vec

echo "==> git diff --check"
git diff --check

echo "==> all checks passed"
