import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
// Run every source test once, independent of whether `build` ran first.
// Emitted dist/*.test.js duplicates are artifacts, not additional coverage.
const include = ["src/**/*.{test,spec}.{ts,tsx}"];
// The files that time a read against a fixed limit (speed-tests.json). With every other workspace test running at once
// on a shared CI runner they measured 6x slower than alone and failed unrelated PRs. CI runs them in a step of their own
// with no other test file alongside (JOBGUARD_AI_SPEED_TESTS=only) and leaves them out of the main run (=skip). The
// limits themselves are unchanged. Unset, as locally, everything runs as before.
const speed: string[] = JSON.parse(readFileSync(new URL("./speed-tests.json", import.meta.url), "utf8")).files;
const mode = process.env.JOBGUARD_AI_SPEED_TESTS;
if (mode !== undefined && mode !== "only" && mode !== "skip") throw new Error(`JOBGUARD_AI_SPEED_TESTS must be "only" or "skip", not "${mode}"`);
export default defineConfig({ test: mode === "only" ? { include: speed, fileParallelism: false }
  : mode === "skip" ? { include, exclude: [...speed, "**/node_modules/**"] } : { include } });
