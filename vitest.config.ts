import { tmpdir } from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Servers built without an explicit budget must not write to (or be blocked by) ./data/budget.json.
    // Same for the call limiter counters: memory only, so servers in one test file do not share them.
    env: {
      BUDGET_FILE: path.join(tmpdir(), `second-ear-test-budget-${process.pid}-${Date.now()}.json`),
      LIMITS_FILE: "off",
    },
  },
});
