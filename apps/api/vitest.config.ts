import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Whole-source scan tests (they read every apps/packages source file, e.g. auth.test.ts sessionless contexts,
  // watchdog-registry CH-2) outran Vitest's 5 s default on loaded CI runners. One suite-wide budget, the same pattern as
  // packages/db (120 s), so the pinned scanner files (context-boundary.test.ts, fingerprinted in extra-origin S9) stay
  // byte-for-byte unchanged.
  test: {
    testTimeout: 60_000,
    setupFiles: [fileURLToPath(new URL("../web/test/setup-worker-role.ts", import.meta.url))],
  },
});
