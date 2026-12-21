/**
 * CI plan: decide which heavy CI jobs a run needs (workflow change 4, Ben 29 Nov 2026; faster build plan fixes 3 and 4,
 * Ben 21 Dec 2026 20:55 UTC, building on Codex's #1413).
 *
 * - quick: a draft pull request without the "full-ci" label. Only core-checks and secrets run. Every gate fails on
 *   purpose, so a draft never shows a green `checks` or `quick`.
 * - ready-quick: a ready ROUTINE pull request without "full-ci". Core checks and the DB shards run; the browser and V2
 *   seed suites wait for its batch (a train/* PR), which runs everything once. The `quick` gate goes green, so the batch
 *   tool can take it, but `checks` fails on purpose: a routine piece can't merge on quick checks alone.
 * - docs: a ready pull request that changes only plain documentation or lane files. The DB, browser and seed suites are
 *   skipped; core-checks (which runs lane lint) still runs.
 * - proven: a push whose exact commit already has a successful FULL run (the `full-proof` check, written only by a full
 *   run whose gates all passed). That is a landed train: the push repeats nothing heavy. If it can't be proved (no
 *   proof, a docs-only or cancelled run, the API unreachable), the push runs everything.
 * - full: everything else: pushes without proof, train/* batches, RED pull requests (by tier, title or changed files,
 *   see tools/pr-meta.mjs), pull requests with no usable Tier line (unknown risk counts as RED), labelled pull
 *   requests, and any pull request whose state or diff is unknown.
 *
 * The DB suite reads web and mobile handlers, contracts and fixtures under docs/, and Markdown under packages/, so no
 * code or contract change can skip it. The plan only ever skips work; the gates still fail closed on any unexpected result.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assessMeta } from "./pr-meta.mjs";

// Paths whose files (Markdown included) are read by tests, so they are never documentation-only.
const EXECUTABLE_PREFIXES = ["apps/", "packages/", "tools/", "docs/contracts/", "docs/fixtures/"];

export const isPlainDoc = (file) => file.startsWith("config/lanes/") ||
  (file.endsWith(".md") && !EXECUTABLE_PREFIXES.some((prefix) => file.startsWith(prefix)));

/** @returns {{ mode: "quick" | "ready-quick" | "docs" | "proven" | "full", runDb: boolean, runWeb: boolean, runSeed: boolean, reason: string }} */
export function planCi({ event, draft, files, fullCi = false, headRef = "", red = false, provenFull = false }) {
  const all = (reason) => ({ mode: "full", runDb: true, runWeb: true, runSeed: true, reason });
  const none = (mode, reason) => ({ mode, runDb: false, runWeb: false, runSeed: false, reason });
  if (event === "push" && provenFull === true) return none("proven", "this exact commit already passed a full run");
  if (event !== "pull_request") return all(`${event} event`);
  if (draft === true && fullCi !== true && !String(headRef).startsWith("train/")) return none("quick", "draft pull request");
  if (draft !== true && draft !== false) return all("draft state unknown");
  if (!Array.isArray(files) || files.length === 0) return all("changed files unknown");
  const code = files.find((file) => !isPlainDoc(file));
  if (code === undefined) return none("docs", "documentation only");
  if (String(headRef).startsWith("train/")) return all("batch (train) pull request");
  if (red === true) return all("RED pull request");
  if (fullCi === true) return all(`full-ci label; code or contract change: ${code}`);
  return { mode: "ready-quick", runDb: true, runWeb: false, runSeed: false, reason: "routine pull request: quick checks now, full run in its batch" };
}

/**
 * Whether `sha` already has a successful full run: a completed, successful `full-proof` check run from GitHub Actions on
 * that exact commit. fetchJson(path) returns the parsed API answer. Any error or doubt answers false (run everything).
 */
export async function provenFullRun(sha, fetchJson) {
  if (!/^[0-9a-f]{40}$/u.test(sha ?? "")) return false;
  try {
    const answer = await fetchJson(`commits/${sha}/check-runs?check_name=full-proof&per_page=100`);
    return (answer?.check_runs ?? []).some((run) => run.head_sha === sha && run.name === "full-proof" &&
      run.status === "completed" && run.conclusion === "success" && run.app?.slug === "github-actions");
  } catch {
    return false;
  }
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
  const fullCi = process.env.PR_FULL_CI === "true";
  // RED by tier, title or files. Unknown files already plan a full run.
  // A missing or unknown Tier line counts as RED here: only a stated routine piece takes the quick path.
  const red = event === "pull_request" && assessMeta({ body: process.env.PR_BODY, title: process.env.PR_TITLE, files: files ?? [] }).fullRun;
  let provenFull = false;
  if (event === "push" && process.env.GITHUB_TOKEN && process.env.GITHUB_REPOSITORY) {
    const fetchJson = async (path) => {
      const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/${path}`, {
        headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json" } });
      if (!response.ok) throw new Error(`GitHub API ${response.status}`);
      return response.json();
    };
    provenFull = await provenFullRun(process.env.GITHUB_SHA, fetchJson);
  }
  const plan = planCi({ event, draft: draftText === "true" ? true : draftText === "false" ? false : undefined, files, fullCi,
    headRef: process.env.PR_HEAD_REF ?? "", red, provenFull });
  console.log(`CI plan: ${plan.mode} (${plan.reason}); db=${plan.runDb} web=${plan.runWeb} seed=${plan.runSeed}`);
  const output = process.env.GITHUB_OUTPUT;
  if (output) appendFileSync(output, `mode=${plan.mode}\nrun_db=${plan.runDb}\nrun_web=${plan.runWeb}\nrun_seed=${plan.runSeed}\n`);
}
