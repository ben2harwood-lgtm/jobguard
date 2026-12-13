/**
 * MERGE-CHURN-1 (founder decision 35): number a piece's own new migrations at merge time.
 *
 *   node tools/migration-renumber.mjs [--base=origin/main] [--write]
 *
 * Run on the piece's branch after catching up with main. It finds the migrations this branch added (against the merge
 * base with --base) and, only if one is not numbered above the highest migration on --base or two share a number,
 * renames them to the next free numbers in their current order. SQL bytes never change (filesystem moves). Every reference to an
 * old file stem (for example 0156_quote_fix) in files this branch added or changed is rewritten, and files whose name
 * carries the stem (a migration note) are renamed. Merged files are never touched. Without --write it only reports and
 * exits 1 when a renumber is needed. With --write it stages the result for the caller to review and commit.
 *
 * Merge-speed fix 1 (13 Dec 2026): V2 migrations (2xxx with the V2 gate; tools/v2/migration-order.mjs) are left alone
 * unless the base or another added file has their number, or they depend on a renumbered file. Their numbers are
 * reserved while the others are renumbered, and "-- v2-after:" header lines follow a renamed migration.
 */
import { execFileSync } from "node:child_process";
import fs, { readFileSync, writeFileSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MIGRATION_PATH, isV2MigrationText } from "./agent-lane-boundary-lint.mjs";
import { declaredAfter } from "./v2/migration-order.mjs";

const MIGRATIONS = "packages/db/migrations/";
const split = (value) => value.split("\0").filter(Boolean);
const stemOf = (file) => file.slice(MIGRATIONS.length, -".sql".length);
const numberOf = (file) => Number(MIGRATION_PATH.exec(file)[1]);
const pad = (n) => String(n).padStart(4, "0");

/**
 * Pure plan: baseFiles are paths on the base, added are this branch's added paths that must sit above the base, and
 * reserved are numbers the branch keeps elsewhere (its retained V2 migrations). Moved files are numbered above both the
 * base's highest and every reserved number. Returns [{ from, to }].
 */
export function planRenumber(baseFiles, added, reserved = []) {
  const own = added.filter((file) => MIGRATION_PATH.test(file)).sort();
  const base = baseFiles.filter((file) => MIGRATION_PATH.test(file));
  const highest = base.length ? Math.max(...base.map(numberOf)) : -1;
  const kept = new Set(reserved);
  // A moved file may depend (v2-after) on a kept V2 file, so moved files go above every kept number too: that keeps
  // every dependency below its dependent without reading headers here.
  const floor = Math.max(highest, ...kept);
  const numbers = own.map(numberOf);
  const ok = numbers.every((n, i) => n > highest && !kept.has(n) && (i === 0 || n > numbers[i - 1]));
  if (ok) return [];
  const free = [];
  for (let n = floor + 1; free.length < own.length; n += 1) {
    if (n > 9999) throw new Error("No free four-digit migration numbers remain.");
    if (!kept.has(n)) free.push(n);
  }
  return own.map((from, i) => ({ from, to: `${MIGRATIONS}${pad(free[i])}${stemOf(from).slice(4)}.sql` }))
    .filter(({ from, to }) => from !== to);
}

/**
 * Pure: which added V2 migrations keep their number. A V2 file keeps it only if no base file and no other added file
 * uses it, and it doesn't say v2-after a file that is being renumbered (that could flip their order). textOf(file)
 * gives the file's SQL; isV2(file, text) is the lint's classifier.
 */
export function retainedV2(baseFiles, allAdded, textOf, isV2 = isV2MigrationText) {
  const baseNumbers = new Set(baseFiles.filter((file) => MIGRATION_PATH.test(file)).map(numberOf));
  const migrations = allAdded.filter((file) => MIGRATION_PATH.test(file));
  const count = new Map();
  for (const file of migrations) count.set(numberOf(file), (count.get(numberOf(file)) ?? 0) + 1);
  const kept = new Set(migrations.filter((file) => !baseNumbers.has(numberOf(file)) && count.get(numberOf(file)) === 1
    && isV2(file, textOf(file)) === true));
  for (let changed = true; changed;) {
    changed = false;
    const moving = new Set(migrations.filter((file) => !kept.has(file)).map(stemOf));
    for (const file of [...kept]) {
      if (declaredAfter(textOf(file)).some((stem) => moving.has(stem))) { kept.delete(file); changed = true; }
    }
  }
  return kept;
}

export function renumber({ cwd = process.cwd(), base = "origin/main", write = false } = {}) {
  const git = (args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
  const baseSha = git(["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`]).trim();
  const fork = git(["merge-base", baseSha, "HEAD"]).trim();
  if (write && git(["status", "--porcelain"]).trim()) throw new Error("The worktree must be clean before renumbering.");
  const baseFiles = split(git(["ls-tree", "-r", "--name-only", "-z", baseSha, "--", MIGRATIONS]));
  const allAdded = split(git(["diff", "--no-renames", "--diff-filter=A", "--name-only", "-z", `${fork}`, "HEAD", "--", MIGRATIONS]));
  // Merge-speed fix 1: a V2 migration keeps its register number unless the base or another added file already uses
  // it, or it depends (v2-after) on a file being renumbered. Kept numbers are reserved, never handed out again.
  const kept = retainedV2(baseFiles, allAdded, (file) => git(["show", `HEAD:${file}`]));
  const added = allAdded.filter((file) => !kept.has(file));
  const plan = planRenumber(baseFiles, added, [...kept].map(numberOf));
  if (!write || !plan.length) return { plan, rewritten: [], renamed: [] };
  const stems = plan.map(({ from, to }) => [stemOf(from), stemOf(to)]);
  const touched = split(git(["diff", "--no-renames", "--diff-filter=AM", "--name-only", "-z", fork, "HEAD", "--"]))
    .filter((file) => !MIGRATION_PATH.test(file));
  const replaceStems = (input) => {
    let text = input;
    // Placeholders prevent a chain such as 0002_fix -> 0003_fix -> 0004_fix from double-rewriting.
    stems.forEach(([oldStem], i) => { text = text.replace(new RegExp(`(?<![0-9a-z_])${oldStem}(?![0-9a-z_])`, "gu"), `\u0000${i}\u0000`); });
    stems.forEach(([, newStem], i) => { text = text.split(`\u0000${i}\u0000`).join(newStem); });
    return text;
  };
  const files = touched.map((from) => ({ from, to: join(dirname(from), replaceStems(basename(from))) }));
  const renamed = [...plan, ...files.filter(({ from, to }) => from !== to)].map(({ from, to }) => [from, to]);
  const sources = new Set(renamed.map(([from]) => from));
  const destinations = new Set();
  const moves = renamed.map(([from, to]) => {
    if (destinations.has(to) || (existsSync(resolve(cwd, to)) && !sources.has(to))) {
      throw new Error(`Renumber destination exists: ${to}`);
    }
    destinations.add(to);
    let temporary;
    do { temporary = join(dirname(from), `.migration-renumber-${randomUUID()}.tmp`); }
    while (existsSync(resolve(cwd, temporary)));
    return { from, to, temporary, location: from };
  });
  const move = (entry, to) => {
    fs.renameSync(resolve(cwd, entry.location), resolve(cwd, to));
    entry.location = to;
  };
  try {
    // Vacate every source before placing any final file, including migration notes.
    for (const entry of moves) move(entry, entry.temporary);
    for (const entry of moves) move(entry, entry.to);
  } catch (error) {
    // Vacate completed destinations before restoring sources that overlap them.
    for (const entry of moves) if (entry.location === entry.to) move(entry, entry.temporary);
    for (const entry of moves) if (entry.location === entry.temporary) move(entry, entry.from);
    throw error;
  }
  const rewritten = [];
  // A renamed migration's dependents name it in "-- v2-after:" header lines. Rewrite only those lines in the branch's
  // own migrations (after the moves); every other SQL byte stays the same.
  for (const file of allAdded.filter((path) => MIGRATION_PATH.test(path)).map((path) => plan.find((p) => p.from === path)?.to ?? path)) {
    const path = resolve(cwd, file);
    if (!existsSync(path)) continue;
    const before = readFileSync(path, "utf8");
    const text = before.replace(/^(--\s*v2-after:)(.*)$/gmu, (_, head, list) => head + replaceStems(list));
    if (text !== before) { writeFileSync(path, text); rewritten.push(file); }
  }
  for (const { to: file } of files) {
    const path = resolve(cwd, file);
    if (!existsSync(path)) continue;
    const bytes = readFileSync(path);
    if (bytes.includes(0)) continue; // binary
    const before = bytes.toString("utf8");
    const text = replaceStems(before);
    if (text !== before) { writeFileSync(path, text); rewritten.push(file); }
  }
  git(["add", "-A", "--", ...new Set([...renamed.flat(), ...rewritten])]);
  return { plan, rewritten, renamed };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => arg !== "--write" && !arg.startsWith("--base="));
  if (unknown.length) { console.error("Usage: node tools/migration-renumber.mjs [--base=origin/main] [--write]"); process.exit(2); }
  try {
    const base = args.find((arg) => arg.startsWith("--base="))?.slice(7) || "origin/main";
    const write = args.includes("--write");
    const { plan, rewritten, renamed } = renumber({ base, write });
    if (!plan.length) { console.log("Migration numbers are already above the base; nothing to renumber."); process.exit(0); }
    for (const { from, to } of plan) console.log(`${write ? "renamed" : "needs"} ${from} -> ${to}`);
    if (!write) { console.log("Run again with --write to apply (SQL bytes unchanged)."); process.exit(1); }
    for (const [from, to] of renamed.filter(([from]) => !MIGRATION_PATH.test(from))) console.log(`renamed ${from} -> ${to}`);
    for (const file of rewritten) console.log(`rewrote references in ${file}`);
    console.log("Staged. Review the diff, then commit it as the piece's renumber.");
  } catch (error) {
    console.error(`Migration renumber FAILED: ${error.message}`);
    process.exit(1);
  }
}
