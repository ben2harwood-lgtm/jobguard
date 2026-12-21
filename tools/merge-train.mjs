/**
 * Merge-speed fix 3 (Ben, 13 Dec 2026): land 5 to 8 checked PRs as one train, tested once.
 *
 *   node tools/merge-train.mjs check --approvals=<file.json>
 *   node tools/merge-train.mjs build --approvals=<file.json> --name=<yyyymmdd-x>
 *   node tools/merge-train.mjs land  --approvals=<file.json> --name=<yyyymmdd-x> --pr=<train PR number> --confirm
 *
 * The approvals file is written by the merge thread, one entry per piece, for the piece's CURRENT head:
 *   { "base": "v2/main", "pieces": [ { "pr": 1401, "head": "<40-hex sha>", "review": "clean",
 *       "reviewer": "<model and session, e.g. desktop Codex>", "red": false, "benWords": null } ] }
 * A RED piece needs benWords: the id of Ben's own message naming it (his merge words). The tool never decides that a
 * piece is approved; it refuses any piece whose file entry does not say so, and checks the rest against GitHub.
 *
 * check  reads each PR live: open, into the base, same repository, head unchanged since the review, `checks` green
 *        at that head. Prints which pieces may ride.
 * build  makes train/<name> from the base's tip with one plain `git merge --no-ff` per piece, in PR-number order. A piece
 *        that conflicts leaves the train (reported; it lands on its own or rides the next train). It then runs the V2
 *        migration order check on the combined tree, and refuses a train that adds V2 migrations when that check
 *        (tools/v2/migration-order.mjs, #1431) is not in the tree. It does not push: the merge thread pushes the branch and opens a
 *        DRAFT pull request into the base with the full-ci label (the lane lint's train rule needs a draft).
 * land   after the train PR's `checks` is green at its head: refuses unless the base's tip is still an ancestor of the
 *        train head (a fast-forward), every riding piece still passes check's live test (open, not draft, into the base,
 *        head unchanged, checks green), and every RED piece has Ben's words; then moves the
 *        base to the train head with a non-forced ref update. GitHub then shows every piece and the train as merged.
 *        The require-checks ruleset still applies: the base only moves to a commit whose `checks` passed.
 *
 * Faster build plan, fixes 3 and 4 (Ben, 21 Dec 2026 20:55 UTC):
 * - A ROUTINE piece rides on its named quick result (the `quick` check, green when core checks, the DB shards, secrets,
 *   the dependency scan and the builder lines passed): its own `checks` fails on purpose, because the train runs the
 *   browser and seed suites once for everyone. A bare red `checks` without a green `quick` never rides.
 * - A RED piece (by the approvals file, its PR body's Tier line, a [RED] title or its changed files, see
 *   tools/pr-meta.mjs) needs its own green `checks` (its own full run) and Ben's words. A piece with no usable Tier
 *   line also needs its own green `checks`: unknown risk never takes the quick path. The train itself always needs
 *   its own green `checks` (land).
 * - The reviewer's model must differ from the builder's (the PR body's "Builder model:" line). Sonnet never builds RED.
 * - Test-setup changes (.github/**, tools/ci-plan.mjs, tools/merge-train.mjs, tools/pr-meta.mjs) need Ben's words too.
 * - A missing builder or tier line is a warning until 4 Jan 2027, then a refusal.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OTHER_COMPANY, assessMeta, modelFamilies, testSetupFiles } from "./pr-meta.mjs";

export const MIN_PIECES = 2;
export const MAX_PIECES = 8;
const SHA = /^[0-9a-f]{40}$/u;
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const REPO = "ben2harwood-lgtm/jobguard";

/** Pure: validates the approvals file. Returns { pieces, problems }. */
export function readApprovals(json) {
  const problems = [];
  if (!json || typeof json !== "object") return { pieces: [], problems: ["approvals must be a JSON object"] };
  if (json.base !== "v2/main" && json.base !== "main") problems.push(`base must be v2/main or main, not ${JSON.stringify(json.base)}`);
  const pieces = Array.isArray(json.pieces) ? json.pieces : [];
  if (!pieces.length) problems.push("no pieces listed");
  if (pieces.length > MAX_PIECES) problems.push(`a train carries at most ${MAX_PIECES} pieces; ${pieces.length} listed`);
  const seen = new Set();
  for (const piece of pieces) {
    const label = `#${piece?.pr}`;
    if (!Number.isInteger(piece?.pr) || piece.pr <= 0) { problems.push(`a piece has no PR number: ${JSON.stringify(piece)}`); continue; }
    if (seen.has(piece.pr)) problems.push(`${label} is listed twice`);
    seen.add(piece.pr);
    if (!SHA.test(piece.head ?? "")) problems.push(`${label}: head must be the full 40-character sha that was reviewed`);
    if (piece.review !== "clean") problems.push(`${label}: review must be "clean" at that head (independent reviewer, not the builder's model)`);
    if (typeof piece.reviewer !== "string" || !piece.reviewer.trim()) problems.push(`${label}: name the reviewer (model and session)`);
    if (typeof piece.red !== "boolean") problems.push(`${label}: red must be true or false`);
    if (piece.red === true && !(typeof piece.benWords === "string" && piece.benWords.trim())) {
      problems.push(`${label}: RED pieces ride only with Ben's own merge words; put the id of his message in benWords`);
    }
  }
  return { base: json.base, pieces: [...pieces].sort((a, b) => a.pr - b.pr), problems };
}

/**
 * Pure: checks one piece against what GitHub says now.
 * live = { state, merged, draft, baseRef, sameRepo, head, checks, quick, title, body, files }.
 */
export function pieceProblems(piece, live, base, now = new Date()) {
  const problems = [];
  const label = `#${piece.pr}`;
  if (live.state !== "open" || live.merged) problems.push(`${label} is not open`);
  if (live.baseRef !== base) problems.push(`${label} targets ${live.baseRef}, not ${base}`);
  if (!live.sameRepo) problems.push(`${label} comes from a fork; its branch can't ride a train`);
  if (live.draft) problems.push(`${label} is a draft`);
  if (live.head !== piece.head) problems.push(`${label} moved since its review (${piece.head.slice(0, 8)} -> ${String(live.head).slice(0, 8)}); review the new head first`);
  if (!Array.isArray(live.files)) {
    problems.push(`${label}: its changed files could not be read, so its risk can't be checked`);
    return problems;
  }
  const meta = assessMeta({ body: live.body, title: live.title, files: live.files, now });
  const red = piece.red === true || meta.red;
  if (meta.red && piece.red !== true) problems.push(`${label} is RED by ${meta.redFiles.length ? `its files (${meta.redFiles.slice(0, 3).join(", ")})` : "its tier or title"}: mark it red and give Ben's words`);
  for (const refusal of meta.refusals) problems.push(`${label}: ${refusal}`);
  // RED, or a risk level that is missing or unknown: its own full run. Stated routine: its full run, or its named quick
  // result; never a bare red checks.
  if (red || meta.unknownTier) {
    if (live.checks !== "success") problems.push(`${label}: checks is ${live.checks ?? "missing"} at its head, not success (${red ? "a RED piece" : "a piece with no Tier line counts as RED here and"} needs its own full run)`);
  } else if (live.checks !== "success" && live.quick !== "success") {
    problems.push(`${label}: checks is ${live.checks ?? "missing"} and quick is ${live.quick ?? "missing"} at its head; a routine piece needs a green quick or checks`);
  }
  // Ben's table (21 Dec): Opus reviews what Sonnet builds; Sonnet reviews routine Opus work; RED gets two reviews, one
  // from another company's model (an earlier CLEAN from desktop Codex, Gemini or Dot that still holds counts).
  const reviewers = modelFamilies(piece.reviewer);
  if (meta.family && reviewers.length && reviewers.every((family) => family === meta.family)) {
    problems.push(`${label}: reviewed only by the builder's own model (${meta.family}); it needs a review from a different model`);
  }
  if (red && !reviewers.some((family) => OTHER_COMPANY.includes(family))) {
    problems.push(`${label}: a RED piece needs one of its reviews from another company's model (desktop Codex, Gemini or Dot); name it in reviewer`);
  }
  const setup = testSetupFiles(live.files);
  if (setup.length && !(typeof piece.benWords === "string" && piece.benWords.trim())) {
    problems.push(`${label} changes test setup (${setup.slice(0, 3).join(", ")}): it rides only with Ben's own words in benWords`);
  }
  return problems;
}

/** Pure: what a rider should know but that doesn't stop it (missing lines before 4 Jan, Opus on routine work). */
export function pieceWarnings(piece, live, now = new Date()) {
  if (!Array.isArray(live.files)) return [];
  return assessMeta({ body: live.body, title: live.title, files: live.files, now }).warnings.map((warning) => `#${piece.pr}: ${warning}`);
}

function gh(args) { return JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })); }
const git = (args, options = {}) => execFileSync("git", args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024, ...options }).trim();

export function checksAt(sha, api = gh, name = "checks") {
  const runs = api([`repos/${REPO}/commits/${sha}/check-runs?check_name=${name}&per_page=100`]).check_runs ?? [];
  if (!runs.length) return undefined;
  const latest = [...runs].sort((a, b) => (a.started_at < b.started_at ? 1 : -1))[0];
  return latest.status === "completed" ? latest.conclusion : latest.status;
}

/** Every changed file of a pull request (pages of 100; GitHub lists at most 3,000). */
export function prFiles(pr, api = gh) {
  const files = [];
  for (let page = 1; page <= 30; page += 1) {
    const batch = api([`repos/${REPO}/pulls/${pr}/files?per_page=100&page=${page}`]);
    files.push(...batch.map((file) => file.filename), ...batch.filter((file) => file.previous_filename).map((file) => file.previous_filename));
    if (batch.length < 100) return files;
  }
  return undefined; // more than GitHub lists: unknown
}

export function livePiece(pr, api = gh) {
  const p = api([`repos/${REPO}/pulls/${pr}`]);
  let files;
  try { files = prFiles(pr, api); } catch { files = undefined; }
  return { state: p.state, merged: p.merged, draft: p.draft, baseRef: p.base.ref, sameRepo: p.head.repo?.full_name === REPO,
    head: p.head.sha, branch: p.head.ref, checks: checksAt(p.head.sha, api), quick: checksAt(p.head.sha, api, "quick"),
    title: p.title, body: p.body, files };
}

function load(argv) {
  const arg = (key) => argv.find((a) => a.startsWith(`--${key}=`))?.slice(key.length + 3);
  const file = arg("approvals");
  if (!file) throw new Error("--approvals=<file.json> is required");
  const parsed = readApprovals(JSON.parse(readFileSync(resolve(file), "utf8")));
  return { ...parsed, arg, flag: (key) => argv.includes(`--${key}`) };
}

/** Pure: the V2 migrations a train adds, as paths, from `git diff --name-only <base> <train>`. */
export const V2_MIGRATION_PATH = /^(?:packages\/db\/migrations\/2\d{3}_[a-z0-9_]+\.sql|tools\/v2\/migrations\/[^/]+\.sql)$/u;
export function addedV2Migrations(changedPaths) { return changedPaths.filter((path) => V2_MIGRATION_PATH.test(path)); }

/** Pure: refuses a train that adds V2 migrations when the order validator (#1431) isn't in its tree. */
export function migrationCheckRefusal(added, hasValidator) {
  if (!added.length || hasValidator) return null;
  return `The train adds V2 migrations (${added.join(", ")}) but tools/v2/migration-order.mjs is not in its tree, so their combined order can't be checked. Land those pieces on their own until #1431 is on the base.`;
}

/** Pure: why a train may not land. inTrain = piece heads the train merges; liveOf(pr) = what GitHub says now. */
export function landRefusals({ base, pieces, inTrain, liveOf }) {
  const refusals = [];
  for (const piece of pieces) {
    if (!inTrain.has(piece.head)) continue; // dropped at build: it does not ride
    // The same live check as at build: a rider closed, merged, made draft or retargeted while the train ran is withdrawn.
    for (const problem of pieceProblems(piece, liveOf(piece.pr), base)) refusals.push(`${problem}; it can't land with this train`);
  }
  for (const sha of inTrain) if (!pieces.some((p) => p.head === sha)) refusals.push(`the train merges ${sha.slice(0, 8)}, which is not in the approvals file`);
  return refusals;
}

function check(argv, api = gh, approvals = load(argv)) {
  const { base, pieces, problems } = approvals;
  if (problems.length) throw new Error(`Approvals refused:\n${problems.join("\n")}`);
  const riders = [], left = [], warnings = [];
  for (const piece of pieces) {
    const live = livePiece(piece.pr, api);
    const found = pieceProblems(piece, live, base);
    warnings.push(...pieceWarnings(piece, live));
    if (found.length) left.push(...found); else riders.push({ ...piece, branch: live.branch });
  }
  return { base, riders, left, warnings };
}

function build(argv) {
  const approvals = load(argv);
  const { base, riders, left } = check(argv, gh, approvals);
  const name = approvals.arg("name");
  if (!NAME.test(name ?? "") || `train/${name}`.length > 64) throw new Error("--name must be lowercase words joined by hyphens, e.g. 20261213-a");
  if (git(["status", "--porcelain"])) throw new Error("The worktree must be clean.");
  git(["fetch", "--quiet", "origin", base, ...riders.map((r) => r.branch)]);
  git(["switch", "--quiet", "--create", `train/${name}`, `origin/${base}`]);
  const merged = [], dropped = [...left];
  for (const rider of riders) {
    try {
      git(["merge", "--no-ff", "--no-edit", "-m", `Train ${name}: merge #${rider.pr} (${rider.branch}) at ${rider.head.slice(0, 8)}`, rider.head]);
      merged.push(rider);
    } catch {
      try { git(["merge", "--abort"]); } catch {}
      dropped.push(`#${rider.pr} conflicts with the pieces before it; it leaves this train`);
    }
  }
  if (merged.length < MIN_PIECES) throw new Error(`Only ${merged.length} piece(s) merged cleanly; land them on their own.\n${dropped.join("\n")}`);
  const added = addedV2Migrations(git(["diff", "--name-only", `origin/${base}`, "HEAD"]).split("\n").filter(Boolean));
  const hasValidator = Boolean(git(["ls-tree", "--name-only", "HEAD", "tools/v2/migration-order.mjs"]));
  const refusal = migrationCheckRefusal(added, hasValidator);
  if (refusal) throw new Error(refusal);
  if (hasValidator) {
    // Throws (non-zero exit) on any order problem in the combined tree: a shared number, a bad v2-after, or two pieces
    // redefining the same function, view, trigger or policy without saying which runs last.
    execFileSync(process.execPath, ["--input-type=module", "-e", "await (await import('./tools/v2/migration-order.mjs')).lateV2Migrations()"], { stdio: "inherit" });
  }
  return { name, base, merged, dropped, head: git(["rev-parse", "HEAD"]) };
}

function land(argv, api = gh) {
  const { base, pieces, problems, arg, flag } = load(argv);
  if (problems.length) throw new Error(`Approvals refused:\n${problems.join("\n")}`);
  const name = arg("name"), pr = Number(arg("pr"));
  if (!NAME.test(name ?? "") || !Number.isInteger(pr)) throw new Error("--name and --pr are required");
  const train = api([`repos/${REPO}/pulls/${pr}`]);
  const refusals = [];
  if (train.head.ref !== `train/${name}`) refusals.push(`#${pr} is ${train.head.ref}, not train/${name}`);
  if (train.base.ref !== base) refusals.push(`#${pr} targets ${train.base.ref}, not ${base}`);
  if (train.state !== "open") refusals.push(`#${pr} is not open`);
  const head = train.head.sha;
  const status = checksAt(head, api);
  if (status !== "success") refusals.push(`checks is ${status ?? "missing"} at the train head ${head.slice(0, 8)}`);
  git(["fetch", "--quiet", "origin", base, `train/${name}`]);
  const tip = git(["rev-parse", `origin/${base}`]);
  try { git(["merge-base", "--is-ancestor", tip, head]); }
  catch { refusals.push(`${base} moved to ${tip.slice(0, 8)} since the train was built; rebuild as a new train (train/${name}-b)`); }
  const inTrain = new Set(git(["rev-list", "--first-parent", "--parents", `${tip}..${head}`]).split("\n").filter(Boolean).map((line) => line.split(" ")[2]).filter(Boolean));
  refusals.push(...landRefusals({ base, pieces, inTrain, liveOf: (n) => livePiece(n, api) }));
  if (refusals.length) throw new Error(`Landing refused:\n${refusals.join("\n")}`);
  if (!flag("confirm")) return { dryRun: true, base, head, pieces: [...inTrain] };
  api(["-X", "PATCH", `repos/${REPO}/git/refs/heads/${base}`, "-f", `sha=${head}`, "-F", "force=false"]);
  return { landed: true, base, head, pieces: [...inTrain] };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...argv] = process.argv.slice(2);
  try {
    const run = { check, build, land }[command];
    if (!run) throw new Error("Usage: node tools/merge-train.mjs check|build|land --approvals=<file.json> [--name=<x>] [--pr=<n>] [--confirm]");
    console.log(JSON.stringify(run(argv), null, 2));
  } catch (error) {
    console.error(`Merge train FAILED: ${error.message}`);
    process.exit(1);
  }
}
