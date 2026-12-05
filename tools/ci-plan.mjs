/**
 * CI plan (workflow change 4, Ben 29 Nov 2026): decide which heavy CI jobs a run needs.
 *
 * - quick: a draft pull request. Only core-checks (typecheck, lint, tools and unit tests) and
 *   secrets run. The aggregate gates fail on purpose, so a draft never shows a green `checks`.
 * - docs: a ready pull request that changes only plain documentation or lane files. The DB,
 *   browser and V2 seed suites are skipped; core-checks (which runs lane lint) still runs.
 * - quick (no label): a ready pull request with code changes but without the full-ci label (cost rule, 5 Dec 2026).
 *   The gates fail on purpose; add the label, as the last label, to run the full suites before merge.
 * - full: everything else, including pushes and any pull request whose state or diff is unknown.
 *
 * The DB suite reads web and mobile handlers, contracts and fixtures under docs/, and Markdown
 * under packages/, so no code or contract change can skip it. The plan only ever skips work;
 * the gates still fail closed on any unexpected result.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Paths whose files (Markdown included) are read by tests, so they are never documentation-only.
const EXECUTABLE_PREFIXES = ["apps/", "packages/", "tools/", "docs/contracts/", "docs/fixtures/"];

export const isPlainDoc = (file) => file.startsWith("config/lanes/") ||
  (file.endsWith(".md") && !EXECUTABLE_PREFIXES.some((prefix) => file.startsWith(prefix)));

/** @returns {{ mode: "quick" | "docs" | "full", runDb: boolean, runWeb: boolean, runSeed: boolean, reason: string }} */
export function planCi({ event, draft, files, fullCi }) {
  const all = (reason) => ({ mode: "full", runDb: true, runWeb: true, runSeed: true, reason });
  const none = (mode, reason) => ({ mode, runDb: false, runWeb: false, runSeed: false, reason });
  if (event !== "pull_request") return all(`${event} event`);
  if (draft === true) return none("quick", "draft pull request");
  if (draft !== false) return all("draft state unknown");
  if (!Array.isArray(files) || files.length === 0) return all("changed files unknown");
  const code = files.find((file) => !isPlainDoc(file));
  if (code === undefined) return none("docs", "documentation only");
  // Only an explicit "no label" skips the heavy suites; an unknown label state runs them.
  if (fullCi === false) return none("quick", `code or contract change (${code}) waits for the full-ci label`);
  return all(`code or contract change: ${code}`);
}

// pull_request runs check out the merge commit: its first parent is the base tip. Rename
// detection is off, so a moved file lists both its old and new path and both are classified.
export const DIFF_ARGS = Object.freeze(["diff", "--no-renames", "--name-only", "-z", "HEAD^1", "HEAD"]);

function changedFiles() {
  const out = execFileSync("git", DIFF_ARGS, { encoding: "utf8" });
  return out.split("\0").filter(Boolean);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const event = process.env.EVENT_NAME ?? "";
  let files;
  try { files = event === "pull_request" ? changedFiles() : []; } catch { files = undefined; }
  const draftText = process.env.PR_DRAFT;
  const labelText = process.env.PR_FULL_CI;
  const plan = planCi({ event, draft: draftText === "true" ? true : draftText === "false" ? false : undefined, files,
    fullCi: labelText === "true" ? true : labelText === "false" ? false : undefined });
  console.log(`CI plan: ${plan.mode} (${plan.reason}); db=${plan.runDb} web=${plan.runWeb} seed=${plan.runSeed}`);
  const output = process.env.GITHUB_OUTPUT;
  if (output) appendFileSync(output, `mode=${plan.mode}\nrun_db=${plan.runDb}\nrun_web=${plan.runWeb}\nrun_seed=${plan.runSeed}\n`);
}
