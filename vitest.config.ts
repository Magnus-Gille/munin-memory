import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["tests/helpers/no-network.ts"],
    exclude: ["node_modules/**", "dist/**", "tmp/**", ".claude/**"],
    // Several suites build 200–4,096-row fixtures or spawn the quickstart CLI.
    // They finish quickly on an idle machine but exceeded the 5 s default on a
    // loaded developer host (load 26–46 on 10 cores, #415): 5–16 spurious
    // timeouts per full run, none reproducible in isolation. A higher ceiling
    // only changes when a hung test is reported; assertions and tighter
    // per-test timeouts are unchanged.
    testTimeout: 20_000,
    coverage: {
      provider: "v8",
      include: ["src/**"],
      reporter: ["text-summary", "json-summary"],
      // Ratchet floors: recalibrated after MUNIN-488 removed 9 unused MCP tools
      // (~4,877 lines of ~96%-covered dead code in src/tools.ts), which shifted
      // the weighted average without regressing coverage on surviving modules
      // (CI measured 88.87% statements, 84.20% branches, 92.85% functions,
      // 90.38% lines on PR #482; src/tools.ts itself stays at 95.2% lines).
      // Raise with measured improvements; never lower to admit a regression.
      thresholds: {
        statements: 88.8,
        branches: 84.1,
        functions: 92.8,
        lines: 90.3,
      },
    },
  },
});
