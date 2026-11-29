/**
 * CI plan (workflow change 4, Ben 29 Nov 2026): decide which heavy CI jobs a run needs.
 *
 * - quick: a draft pull request. Only core-checks (typecheck, lint, unit tests) and secrets run.
 *   The aggregate gates fail on purpose, so a draft never shows a green `checks`.
 * - full: pushes, pull requests into main, merge trains (title or branch says "train", or the
 *   `full-ci` label), and any change outside apps/ and packages/ that is not documentation.
 * - affected: every other ready pull request. The DB shards run when a package the DB tests
 *   build or import changed; the browser shards and the V2 seed run for any app or package
 *   change except a mobile-only one. Documentation-only changes run neither.
 *
 * The plan only ever skips work; the gates still fail closed on any unexpected result.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The DB tests build @jobguard/api... and import built API/AI output (see ci.yml core-db).
const DB_INPUTS = ["packages/db/", "packages/core/", "packages/storage/", "packages/ai/", "packages/config/", "apps/api/"];
const DOC_PREFIXES = ["docs/", "reports/", "research_notes/", "sales/", "archive/", "coordinator/", "reviews/", "config/lanes/"];

export const isDoc = (file) => file.endsWith(".md") || DOC_PREFIXES.some((prefix) => file.startsWith(prefix));
const inWorkspace = (file) => file.startsWith("apps/") || file.startsWith("packages/");
const TRAIN = /(^|[^a-z])train([^a-z]|$)/iu;

/** @returns {{ mode: "quick" | "full" | "affected", runDb: boolean, runWeb: boolean, runSeed: boolean, reason: string }} */
export function planCi({ event, draft, baseRef = "", headRef = "", title = "", labels = [], files }) {
  const all = (mode, reason) => ({ mode, runDb: true, runWeb: true, runSeed: true, reason });
  if (event !== "pull_request") return all("full", `${event} event`);
  if (draft === true) return { mode: "quick", runDb: false, runWeb: false, runSeed: false, reason: "draft pull request" };
  if (draft !== false) return all("full", "draft state unknown");
  if (baseRef === "main") return all("full", "pull request into main");
  if (labels.includes("full-ci")) return all("full", "full-ci label");
  if (TRAIN.test(title) || TRAIN.test(headRef)) return all("full", "merge train");
  if (!Array.isArray(files) || files.length === 0) return all("full", "changed files unknown");
  const code = files.filter((file) => !isDoc(file));
  const outside = code.filter((file) => !inWorkspace(file));
  if (outside.length > 0) return all("full", `change outside apps/ and packages/: ${outside[0]}`);
  const runDb = code.some((file) => DB_INPUTS.some((prefix) => file.startsWith(prefix)));
  const runWeb = code.some((file) => !file.startsWith("apps/mobile/"));
  return { mode: "affected", runDb, runWeb, runSeed: runWeb, reason: code.length === 0 ? "documentation only" : "affected packages only" };
}

function changedFiles() {
  // pull_request runs check out the merge commit: its first parent is the base tip.
  const out = execFileSync("git", ["diff", "--name-only", "-z", "HEAD^1", "HEAD"], { encoding: "utf8" });
  return out.split("\0").filter(Boolean);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const event = process.env.EVENT_NAME ?? "";
  const pr = event === "pull_request";
  let files;
  try { files = pr ? changedFiles() : []; } catch { files = undefined; }
  const draftText = process.env.PR_DRAFT;
  const plan = planCi({
    event,
    draft: draftText === "true" ? true : draftText === "false" ? false : undefined,
    baseRef: process.env.BASE_REF ?? "",
    headRef: process.env.HEAD_REF ?? "",
    title: process.env.PR_TITLE ?? "",
    labels: JSON.parse(process.env.PR_LABELS || "[]") ?? [],
    files,
  });
  console.log(`CI plan: ${plan.mode} (${plan.reason}); db=${plan.runDb} web=${plan.runWeb} seed=${plan.runSeed}`);
  const output = process.env.GITHUB_OUTPUT;
  if (output) appendFileSync(output, `mode=${plan.mode}\nrun_db=${plan.runDb}\nrun_web=${plan.runWeb}\nrun_seed=${plan.runSeed}\n`);
}
