#!/usr/bin/env node
// Practice-data clean-up of the old rawFinalText key (Ben approved, 30 Nov 2026). Runs only against a practice database.
//   DATABASE_URL=<owner connection> node tools/ops/raw-final-text-cleanup.mjs --mode count
//   DATABASE_URL=<owner connection> node tools/ops/raw-final-text-cleanup.mjs --mode export --out raw-final-text-export.json
//   DATABASE_URL=<owner connection> node tools/ops/raw-final-text-cleanup.mjs --mode delete --confirm delete-practice-raw-final-text
// "export" writes source ids and a SHA-256 of each value, never the words. Build @jobguard/db first.
import { writeFile } from "node:fs/promises";
import pg from "pg";
import { rawFinalTextCleanup } from "../../packages/db/dist/index.js";

const arg = name => { const at = process.argv.indexOf(`--${name}`); return at >= 0 ? process.argv[at + 1] : undefined; };
const mode = arg("mode") ?? "count";
if (!["count", "export", "delete"].includes(mode)) { console.error("--mode must be count, export or delete"); process.exit(2); }
if (!process.env.DATABASE_URL) { console.error("Set DATABASE_URL to the practice database owner connection."); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
try {
  const result = await rawFinalTextCleanup(pool, mode, arg("confirm"));
  if (mode === "export") await writeFile(arg("out") ?? "raw-final-text-export.json", JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
  console.log(JSON.stringify({ mode: result.mode, database: result.database, found: result.found, removed: result.removed }));
} catch (error) {
  console.error(error instanceof Error && "code" in error ? error.code : "FAILED");
  process.exitCode = 1;
} finally {
  await pool.end();
}
