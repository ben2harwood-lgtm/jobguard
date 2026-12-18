/**
 * Train guide: only unassigned train names on draft pull requests to main or v2/main use
 * the train rule. The integrator checks approvals under CHECK-LANES section 9.
 * This tool verified only that every commit is a clean merge of main or an exact current branch tip that passes its own lane check; it does not verify that any piece is approved (verdicts live off-branch).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isWhollyGatedV2, mentionsV2Database } from "./v2/migration-gate.mjs";

const SHA = /^[0-9a-f]{40}$/u;
const ZERO_SHA = "0".repeat(40);
const splitPaths = (value) => value.split("\0").filter(Boolean);

export function matches(pattern, file) {
  if (pattern.endsWith("/**")) return file.startsWith(pattern.slice(0, -2));
  return pattern === file;
}

// MERGE-CHURN-1 (founder decision 35): one lane per file in config/lanes/<lane-id>.json, read as the union with the
// legacy register. A lane file holds exactly one lane, named by its file, with exact branches only. Only the branch
// of that lane, or an integration (coordinator) lane, may add, change or remove it; see lanePathAllowed.
export const LEGACY_POLICY_PATH = "config/agent-lane-assignments.json";
export const LANE_DIR = "config/lanes/";
const LANE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const LANE_FILE_KEYS = new Set(["branches", "allow", "receipt", "note", "test"]);
export const laneFilePath = (name) => `${LANE_DIR}${name}.json`;
const isLaneDirPath = (file) => file.startsWith(LANE_DIR);
// A lane file may not grant the lane register itself, by exact path or by a directory scope that contains it.
const grantsRegister = (pattern) => typeof pattern === "string" && (pattern.startsWith(LANE_DIR) || pattern === "config/lanes" ||
  [LEGACY_POLICY_PATH, `${LANE_DIR}x.json`].some((file) => matches(pattern, file)));

export function lanePathAllowed(name, lane, file) {
  if (isLaneDirPath(file)) return lane.integration === true || (name !== undefined && file === laneFilePath(name));
  return lane.allow.some((pattern) => matches(pattern, file));
}

/** entries: [{ path, text }] for every entry under config/lanes/ (text undefined for a non-file entry). */
export function mergeLanePolicy(legacy, entries) {
  if (!entries.length) return legacy;
  if (!legacy || typeof legacy !== "object" || !legacy.lanes || typeof legacy.lanes !== "object") throw new Error("Lane policy must be version 2 with no fallback/default lane.");
  const lanes = { ...legacy.lanes }, added = [];
  for (const { path, text } of [...entries].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const where = `Lane file ${JSON.stringify(path)}`;
    const id = path.slice(LANE_DIR.length, -".json".length);
    if (!path.startsWith(LANE_DIR) || !path.endsWith(".json") || !LANE_ID.test(id) || text === undefined) {
      throw new Error(`${where} refused: only files named config/lanes/<lane-id>.json (lowercase words joined by single hyphens) may live in ${LANE_DIR}.`);
    }
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw new Error(`${where} refused: not valid JSON.`); }
    const keys = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed) : [];
    if (parsed?.version !== 2 || keys.length !== 2 || !keys.includes("lanes") || !parsed.lanes || typeof parsed.lanes !== "object" || Array.isArray(parsed.lanes)) {
      throw new Error(`${where} refused: it must be {"version":2,"lanes":{"${id}":{...}}} with nothing else.`);
    }
    const ids = Object.keys(parsed.lanes);
    if (ids.length !== 1 || ids[0] !== id) throw new Error(`${where} refused: it must hold exactly one lane and that lane's id must equal the file name ${JSON.stringify(id)}; found ${JSON.stringify(ids)}.`);
    const lane = parsed.lanes[id];
    if (!lane || typeof lane !== "object" || Array.isArray(lane)) throw new Error(`${where} refused: the lane must be an object.`);
    const extra = Object.keys(lane).filter((key) => !LANE_FILE_KEYS.has(key));
    if (extra.length) throw new Error(`${where} refused: a lane file may hold only branches, allow, receipt, note and test; found ${extra.map((key) => JSON.stringify(key)).join(", ")} (prefixes, integration and fallback lanes stay in the coordinator's legacy register).`);
    if (!Array.isArray(lane.branches) || !lane.branches.length || lane.branches.some((branch) => typeof branch !== "string" || !branch)) throw new Error(`${where} refused: branches must be a non-empty list of exact branch names.`);
    if (Array.isArray(lane.allow) && lane.allow.some(grantsRegister)) throw new Error(`${where} refused: a lane file cannot grant the lane register (${LEGACY_POLICY_PATH} or ${LANE_DIR}); its own file is always editable by its own branch.`);
    if (Object.hasOwn(lanes, id)) throw new Error(`${where} refused: lane ${JSON.stringify(id)} is already registered in ${LEGACY_POLICY_PATH}; a lane file cannot replace it.`);
    lanes[id] = lane; added.push(id);
  }
  const merged = { ...legacy, lanes };
  for (const id of added) for (const branch of lanes[id].branches) {
    const found = matchingLanes(merged, branch).map(([name]) => name);
    if (found.length !== 1 || found[0] !== id) throw new Error(`Lane file ${JSON.stringify(laneFilePath(id))} refused: branch ${JSON.stringify(branch)} must select only lane ${JSON.stringify(id)}; it matches ${JSON.stringify(found)}.`);
  }
  return merged;
}

export function loadLanePolicy(cwd) {
  const legacy = JSON.parse(readFileSync(resolve(cwd, LEGACY_POLICY_PATH), "utf8"));
  let dirents;
  try { dirents = readdirSync(resolve(cwd, LANE_DIR), { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return legacy; throw error; }
  return mergeLanePolicy(legacy, dirents.map((entry) => ({ path: `${LANE_DIR}${entry.name}`,
    text: entry.isFile() ? readFileSync(resolve(cwd, LANE_DIR, entry.name), "utf8") : undefined })));
}

// MERGE-CHURN-1: a migration added by a change must be numbered above every migration already on its base, with no
// two added migrations sharing a number. This keeps the run order identical on fresh and upgraded databases.
export const MIGRATION_PATH = /^packages\/db\/migrations\/(\d{4})_[^/]+\.sql$/u;
// Merge-speed fix 1 (13 Dec 2026): a V2 migration (2xxx carrying the V2 gate, see tools/v2/migration-order.mjs) runs
// in the bootstrap's order and is a no-op in the shared runner, so it needs only a number no other migration has.
// isV2Late(file) says whether an added file is one; it never needs to be above the base's highest.
// Only a file that is WHOLLY gated counts (tools/v2/migration-gate.mjs): gate text in a comment, or SQL outside the
// gated block, would do real work in the shared runner out of number order. A 2xxx file that names the V2 database
// but isn't wholly gated is refused outright ("malformed"), so a mistyped gate is loud instead of silently skipped.
export const isV2MigrationText = (file, text) => {
  if (!/^packages\/db\/migrations\/2\d{3}_[^/]+\.sql$/u.test(file) || typeof text !== "string") return false;
  if (isWhollyGatedV2(text)) return true;
  return mentionsV2Database(text) ? "malformed" : false;
};
export function migrationOrderViolations(baseFiles, addedFiles, isV2Late = () => false) {
  const number = (file) => Number(MIGRATION_PATH.exec(file)[1]);
  const base = baseFiles.filter((file) => MIGRATION_PATH.test(file));
  const highest = base.length ? Math.max(...base.map(number)) : -1;
  const baseNumbers = new Map(base.map((file) => [number(file), file]));
  const seen = new Map(), violations = [];
  for (const file of addedFiles.filter((path) => MIGRATION_PATH.test(path)).sort()) {
    const n = number(file);
    const v2 = isV2Late(file);
    if (v2 === "malformed") {
      violations.push(`${JSON.stringify(file)} names the V2 database but is not wholly gated: a V2 migration must be only DO blocks that each start with IF current_database() <> 'jobguard_v2_local' ... THEN RETURN; (see tools/v2/migration-gate.mjs)`);
    } else if (v2) {
      if (baseNumbers.has(n)) violations.push(`${JSON.stringify(file)} shares number ${String(n).padStart(4, "0")} with ${JSON.stringify(baseNumbers.get(n))} on the base; take the next free number from the register`);
    } else if (n <= highest) violations.push(`${JSON.stringify(file)} must be numbered above ${String(highest).padStart(4, "0")}, the highest migration already on the base`);
    if (seen.has(n)) violations.push(`${JSON.stringify(file)} shares number ${String(n).padStart(4, "0")} with ${JSON.stringify(seen.get(n))}`);
    seen.set(n, file);
  }
  return violations;
}
const readFileSafe = (cwd, file) => { try { return readFileSync(resolve(cwd, file), "utf8"); } catch { return undefined; } };
const migrationFailure = (violations) => new Error(`Migration order FAILED:\n${violations.join("\n")}\nRun node tools/migration-renumber.mjs --write after catching up with main (SQL bytes stay unchanged).`);

const matchingLanes = (config, branch) => Object.entries(config.lanes).filter(([, lane]) =>
    lane.branches?.includes(branch) || lane.branchPrefixes?.some((prefix) =>
      prefix && (branch === prefix || branch.startsWith(`${prefix}-`))));

const hasNoLane = (policy, branch) => {
  try { return matchingLanes(policy, branch).length === 0; }
  catch { return false; } // Malformed policies keep selectLane's original error.
};

export function selectLane(config, branch, requested, eventName) {
  if (config.version !== 2 || Object.hasOwn(config, "defaultLane")) {
    throw new Error("Lane policy must be version 2 with no fallback/default lane.");
  }
  const found = matchingLanes(config, branch);
  if (found.length !== 1) throw new Error(`Branch ${JSON.stringify(branch)} must match exactly one registered lane; found ${found.length}. Register the task before building.`);
  const [name, lane] = found[0];
  if (requested && requested !== name) throw new Error(`Lane override ${requested} does not match registered branch lane ${name}.`);
  if (lane.integration && eventName === "pull_request") throw new Error("Integration lanes cannot be used by a pull request; use a registered task branch.");
  if (!Array.isArray(lane.allow) || !lane.allow.length || lane.allow.some((path) =>
    typeof path !== "string" || !path || path === "**" || path.startsWith("/") || path.split("/").includes("..") ||
    (path.includes("*") && !/^[^*]+\/\*\*$/u.test(path)))) {
    throw new Error(`Lane ${name} requires explicit file paths or directory/** scopes; blanket or malformed grants are forbidden.`);
  }
  return { name, lane };
}

export const TRAIN_NOTICE = "This tool verified only that every commit is a clean merge of main or an exact current branch tip that passes its own lane check; it does not verify that any piece is approved (verdicts live off-branch).";

// V2 trains integrate into v2/main the same way main trains do (Ben approved 27 Nov 2026).
const TRAIN_BASES = new Set(["main", "v2/main"]);
const isTrainName = (branch) => typeof branch === "string" && branch.length <= 64 &&
  /^train\/[a-z0-9]+(?:-[a-z0-9]+)*$(?![\s\S])/u.test(branch);

export function trainPathViolations(files, lanes, names = []) {
  return files.filter((file) => !lanes.some((lane, index) => lanePathAllowed(names[index], lane, file)));
}

// L1: Approved cannot be seen: verdicts live off-branch. The integrator checks
// approvals (CHECK-LANES section 9 step 1); the lint checks registration, exact
// current tips and each piece's own lane. The run exposes only the same code.
// L2: Offline branch tips cannot prove a pull request exists; a registered
// pushed branch without a pull request also counts as a registered head.
// L3: Draft is the event-time flag; an old run replays its old event. GitHub's
// draft restriction, the ready_for_review trigger and people keep it unmerged.
// L4: The tick covers only printed heads; a later piece move does not re-run it.
// The integrator compares main's tree to the train (section 9 step 3).
// L5: The lane file remains self-service; reviewers read each registration.
function inspectTrain({ cwd, event, branch, base, target, comparison, eventName, policy }) {
  let scratch;
  const prefix = `Train branch ${JSON.stringify(branch)} refused: `;
  try {
    if (event.pull_request.draft !== true) throw new Error("the event must declare draft as the boolean true.");
    if (!TRAIN_BASES.has(event.pull_request.base.ref)) throw new Error("the base branch must be main or v2/main.");
    // Preserve the policy-version and no-fallback invariants on this path too.
    try { selectLane(policy, branch, undefined, eventName); }
    catch (error) {
      if (error.message !== `Branch ${JSON.stringify(branch)} must match exactly one registered lane; found 0. Register the task before building.`) throw error;
    }
    const options = { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 };
    const git = (args) => execFileSync("git", ["--no-replace-objects", ...args], options);
    if (git(["rev-parse", "--is-shallow-repository"]).trim() !== "false") throw new Error("full history is required; the repository is shallow or its history state is invalid.");
    const objects = git(["rev-parse", "--path-format=absolute", "--git-path", "objects"]).trim();
    if (!objects || !objects.startsWith("/")) throw new Error("invalid repository object directory.");
    scratch = mkdtempSync(join(tmpdir(), "jobguard-train-objects-"));
    const scratchObjects = join(scratch, "objects"); mkdirSync(scratchObjects);
    options.env = { ...process.env, GIT_OBJECT_DIRECTORY: scratchObjects, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects) };
    const plainMerge = (a, b, label) => {
      let output;
      try {
        output = git(["-c", "merge.renames=true", "-c", "merge.directoryRenames=conflict", "merge-tree", "--write-tree", "--end-of-options", a, b]).trim();
      } catch (error) {
        if (error.status === 1) throw new Error(`${label}: plain merge conflicts; the piece leaves the train (CHECK-LANES section 9 step 1).`);
        throw new Error(`${label}: git merge-tree --write-tree is unavailable or refused (status ${error.status ?? "unknown"}).`);
      }
      if (!SHA.test(output)) throw new Error(`${label}: unexpected merge-tree output.`);
      return output;
    };
    plainMerge(base, base, "merge-tree availability");
    const isMainSide = (sha) => {
      try { git(["merge-base", "--is-ancestor", "--end-of-options", sha, base]); return true; }
      catch (error) { if (error.status === 1) return false; throw error; }
    };
    const paths = (a, b, range = false) => splitPaths(git(["diff", "--no-renames", "--name-only", "-z", "--end-of-options", ...(range ? [`${a}...${b}`] : [a, b]), "--"]));
    const refs = git(["for-each-ref", "--format=%(refname) %(objectname)", "--end-of-options", "refs/remotes/origin/"]).trim();
    const tips = new Map();
    for (const line of refs ? refs.split("\n") : []) {
      const match = /^(refs\/remotes\/origin\/(.+)) ([0-9a-f]{40})$/u.exec(line);
      if (!match) throw new Error("unexpected origin branch tip output.");
      if (match[2] === "HEAD") continue;
      const branches = tips.get(match[3]) ?? []; branches.push(match[2]); tips.set(match[3], branches);
    }
    const registered = (sha, trainCommit) => {
      const branches = tips.get(sha);
      if (!branches?.length) throw new Error(`commit ${trainCommit}, second parent ${sha}: no branch tip points exactly at this parent.`);
      const tree = plainMerge(base, sha, `commit ${trainCommit}, second parent ${sha}`);
      let policy;
      try {
        const legacy = JSON.parse(git(["show", "--end-of-options", `${tree}:${LEGACY_POLICY_PATH}`]));
        const listing = git(["ls-tree", "-z", "--end-of-options", tree, LANE_DIR]).split("\0").filter(Boolean);
        policy = mergeLanePolicy(legacy, listing.map((line) => {
          const match = /^(\d+) (\w+) ([0-9a-f]{40})\t(.+)$/su.exec(line);
          if (!match) throw new Error("unexpected lane directory listing.");
          return { path: match[4], text: match[2] === "blob" && match[1] !== "120000" ? git(["cat-file", "blob", match[3]]) : undefined };
        }));
      } catch (error) { throw new Error(`commit ${trainCommit}, second parent ${sha}: invalid or unavailable piece lane policy${error.message.startsWith("Lane file") ? ` (${error.message})` : ""}.`); }
      const selected = [], reasons = [];
      for (const branch of branches) {
        try { selected.push({ branch, ...selectLane(policy, branch, undefined, "pull_request") }); }
        catch (error) { reasons.push(`${branch}: ${error.message}`); }
      }
      if (!selected.length) throw new Error(`commit ${trainCommit}, second parent ${sha}: not registered; ${reasons.join("; ")}`);
      if (new Set(selected.map((entry) => entry.name)).size !== 1) throw new Error(`commit ${trainCommit}, second parent ${sha}: exact branch tips select different lanes: ${selected.map((entry) => `${entry.branch} (${entry.name})`).join(", ")}.`);
      const { branch, name, lane } = selected[0];
      const violations = trainPathViolations(paths(base, sha, true), [lane], [name]);
      if (violations.length) throw new Error(`commit ${trainCommit}, second parent ${sha}, piece ${branch}, lane ${name} cannot edit: ${violations.map((file) => JSON.stringify(file)).join(", ")}`);
      return { piece: { branch, lane: name, head: sha }, lane, name };
    };
    const commits = [], entries = [];
    let current = target;
    while (!isMainSide(current)) {
      const raw = git(["cat-file", "-p", "--end-of-options", current]);
      const header = raw.split("\n\n", 1)[0].split("\n");
      const parents = header.filter((line) => line.startsWith("parent ")).map((line) => line.slice(7));
      if (parents.length !== 2) throw new Error(`commit ${current} has ${parents.length} parents; exactly two are required.`);
      if (parents.some((parent) => !SHA.test(parent))) throw new Error(`commit ${current} has invalid parents.`);
      commits.push(current);
      if (!isMainSide(parents[1])) entries.push(registered(parents[1], current));
      const tree = plainMerge(parents[0], parents[1], `commit ${current}`);
      const actualTree = git(["rev-parse", "--verify", "--end-of-options", `${current}^{tree}`]).trim();
      if (!SHA.test(actualTree)) throw new Error(`commit ${current} has an invalid tree.`);
      if (tree !== actualTree) throw new Error(`commit ${current} has a hand-edited merge tree; differing paths: ${paths(tree, actualTree).map((file) => JSON.stringify(file)).join(", ")}`);
      current = parents[0];
    }
    if (!commits.length) throw new Error("at least one train commit is required.");
    if (!entries.length) throw new Error("at least one registered head must be a second parent.");
    const files = paths(base, target, true).sort();
    const violations = trainPathViolations(files, entries.map((entry) => entry.lane), entries.map((entry) => entry.name));
    if (violations.length) throw new Error(`paths outside every piece lane: ${violations.map((file) => JSON.stringify(file)).join(", ")}`);
    const order = migrationOrderViolations(splitPaths(git(["ls-tree", "-r", "--name-only", "-z", "--end-of-options", base, "--", "packages/db/migrations/"])),
      splitPaths(git(["diff", "--no-renames", "--diff-filter=A", "--name-only", "-z", "--end-of-options", `${base}...${target}`, "--", "packages/db/migrations/"])),
      (file) => isV2MigrationText(file, git(["show", `${target}:${file}`])));
    if (order.length) throw migrationFailure(order);
    return { lane: null, branch, event: eventName, base, head: target, comparison, files,
      train: { pieces: entries.reverse().map((entry) => entry.piece), commits } };
  } catch (error) {
    throw new Error(`${prefix}${error.message}`);
  } finally {
    if (scratch) {
      try { rmSync(scratch, { recursive: true, force: true }); }
      catch (error) { throw new Error(`${prefix}scratch cleanup was refused: ${error.message}`); }
    }
  }
}

/** A path's full tree entry at a commit (mode, type and object id), or null when the path is absent there. */
function entryAt(git, revision, file) {
  const listing = git(["ls-tree", "-z", "--end-of-options", revision, "--", file]).split("\0").filter(Boolean);
  const match = listing.length === 1 ? /^(\d+ \w+ [0-9a-f]{40})\t/su.exec(listing[0]) : null;
  return match ? match[1] : null;
}

/**
 * The newest main commit this head merged that its base does not have yet, and the main commit the base
 * already had (prior), or null. Null for main itself, when origin/main is unavailable, or when the head
 * brings no new main commits.
 */
function mergedMainSide(git, branch, base, target) {
  if (branch === "main" || !base) return null;
  let main;
  try { main = git(["rev-parse", "--verify", "-q", "--end-of-options", "refs/remotes/origin/main^{commit}"]).trim(); } catch { return null; }
  // --all: a commit merged into both main and the base after the sync gives main and the head two best common
  // ancestors (criss-cross). Only one that the base doesn't already hold can be the merged main side; any ambiguity
  // means nothing is exempt.
  const mergeBases = (a, b) => { try { return git(["merge-base", "--all", "--end-of-options", a, b]).split("\n").filter(Boolean); } catch { return []; } };
  const inFork = (commit, fork) => {
    try { git(["merge-base", "--is-ancestor", "--end-of-options", commit, fork]); return true; }
    catch (error) { if (error.status !== 1) throw error; return false; }
  };
  const forks = mergeBases(base, target);
  if (forks.length !== 1) return null;
  const [fork] = forks;
  const sides = mergeBases(main, target).filter((commit) => !inFork(commit, fork));
  if (sides.length !== 1) return null;
  const [side] = sides, priors = mergeBases(side, fork);
  return priors.length === 1 ? { side, prior: priors[0] } : null;
}

export function inspectLane({ cwd = process.cwd(), env = process.env, argv = [], config } = {}) {
  const git = (args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
  const commit = (ref) => {
    if (typeof ref !== "string" || !ref || ref.endsWith("/") || /[\r\n\0]/u.test(ref)) throw new Error(`Invalid comparison ref: ${JSON.stringify(ref)}`);
    try { return git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim(); }
    catch { throw new Error(`Comparison commit ${JSON.stringify(ref)} is unavailable. Fetch full history; refusing to check an empty substitute range.`); }
  };
  const eventSha = (value, label) => {
    if (typeof value !== "string" || !SHA.test(value) || value === ZERO_SHA) throw new Error(`Missing or invalid ${label} commit SHA.`);
    return commit(value);
  };
  const eventName = env.GITHUB_EVENT_NAME || "local";
  let event = {};
  if (eventName !== "local") {
    if (!env.GITHUB_EVENT_PATH) throw new Error("CI event payload is required; refusing a local-mode fallback.");
    event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  } else if (env.GITHUB_ACTIONS === "true") throw new Error("GITHUB_EVENT_NAME is required in GitHub Actions.");
  const head = commit("HEAD");
  let branch, base, target = head, comparison;
  if (eventName === "pull_request") {
    branch = event.pull_request?.head?.ref;
    base = eventSha(event.pull_request?.base?.sha, "pull-request base");
    target = eventSha(event.pull_request?.head?.sha, "pull-request head");
    if (env.GITHUB_HEAD_REF && env.GITHUB_HEAD_REF !== branch) throw new Error("Pull-request branch disagrees with the runner context.");
    try { git(["merge-base", "--is-ancestor", target, head]); }
    catch { throw new Error("Checked-out code does not contain the pull-request head."); }
    comparison = "merge-base";
  } else if (eventName === "push") {
    if (event.deleted || !event.ref?.startsWith("refs/heads/")) throw new Error("Lane checking requires a non-deleted branch push.");
    branch = event.ref.slice("refs/heads/".length);
    target = eventSha(event.after, "push after");
    if (target !== head) throw new Error("Checked-out HEAD is not the pushed commit.");
    if (event.before === ZERO_SHA) { base = null; comparison = "initial-tree"; }
    else {
      base = eventSha(event.before, "push before");
      try { git(["merge-base", "--is-ancestor", base, target]); }
      catch { throw new Error("Non-fast-forward push requires separate review; refusing an incomplete range."); }
      comparison = "two-endpoint";
    }
  } else if (eventName === "local") {
    branch = git(["branch", "--show-current"]).trim();
    if (!branch) throw new Error("Detached local HEAD has no task lane; check out the registered branch.");
    if (env.LANE_BASE_REF) base = commit(env.LANE_BASE_REF);
    else {
      const candidates = branch === "main" ? ["HEAD^"] : ["refs/remotes/origin/main", "refs/heads/main"];
      for (const candidate of candidates) { try { base = commit(candidate); break; } catch {} }
      if (!base) throw new Error("No local comparison base is available. Set LANE_BASE_REF to the task's base commit.");
    }
    comparison = "merge-base";
  } else throw new Error(`Unsupported CI event ${eventName}; no permissive fallback.`);
  if (!branch || (base && base === target)) throw new Error("Missing branch or self-comparison range; refusing a misleading pass.");
  const args = argv.filter((value) => value.startsWith("--lane="));
  if (args.length > 1 || argv.some((value) => !value.startsWith("--lane="))) throw new Error("Usage: node tools/agent-lane-boundary-lint.mjs [--lane=registered-name]");
  if (args[0] === "--lane=") throw new Error("An explicit lane cannot be empty.");
  const policy = config ?? loadLanePolicy(cwd);
  const requested = args[0]?.slice(7) || env.AGENT_LANE;
  if (args.length && env.AGENT_LANE && requested !== env.AGENT_LANE) throw new Error("Conflicting explicit lane assignments.");
  if (eventName === "pull_request" && isTrainName(branch) && !args.length && env.AGENT_LANE === undefined && hasNoLane(policy, branch)) {
    return inspectTrain({ cwd, event, branch, base, target, comparison, eventName, policy });
  }
  const { name, lane } = selectLane(policy, branch, requested, eventName);
  // --no-renames checks both the deleted path and the new path; -z preserves unusual filenames.
  const files = new Set(splitPaths(comparison === "initial-tree"
    ? git(["ls-tree", "-r", "--name-only", "-z", target])
    : git(["diff", "--no-renames", "--name-only", "-z", ...(comparison === "merge-base" ? [`${base}...${target}`] : [base, target]), "--"])));
  const uncommitted = new Set();
  if (eventName === "local") {
    for (const args of [["diff", "--no-renames", "--name-only", "-z", "--cached", "HEAD", "--"], ["diff", "--no-renames", "--name-only", "-z", "--"], ["ls-files", "--others", "--exclude-standard", "-z"]]) {
      for (const file of splitPaths(git(args))) { files.add(file); uncommitted.add(file); }
    }
  }
  // V2-SYNC-0: a merge of main into a long-lived base (v2/main) brings main's own files. A committed path whose
  // blob at the head is exactly main's blob at the merged main commit is main's change, not this lane's.
  const mainSide = comparison === "merge-base" ? mergedMainSide(git, branch, base, target) : null;
  // Exempt only when main itself changed the path in the newly merged range (prior -> side), and the head holds
  // exactly main's entry: same mode, type and object, or the same deletion. Merging an unrelated main commit
  // never exempts reverting, deleting or re-moding a base-only change.
  const fromMain = (file) => {
    if (mainSide === null || uncommitted.has(file)) return false;
    const theirs = entryAt(git, mainSide.side, file);
    return theirs !== entryAt(git, mainSide.prior, file) && entryAt(git, target, file) === theirs;
  };
  const mergeMainFiles = [...files].filter((file) => !lanePathAllowed(name, lane, file) && fromMain(file));
  const violations = [...files].filter((file) => !lanePathAllowed(name, lane, file) && !mergeMainFiles.includes(file));
  if (violations.length) throw new Error(`Lane ${name} cannot edit:\n${violations.map((file) => JSON.stringify(file)).join("\n")}`);
  if (comparison !== "initial-tree" && [...files].some((file) => MIGRATION_PATH.test(file))) {
    const scope = ["--", "packages/db/migrations/"];
    const added = new Set(splitPaths(git(["diff", "--no-renames", "--diff-filter=A", "--name-only", "-z", ...(comparison === "merge-base" ? [`${base}...${target}`] : [base, target]), ...scope])));
    if (eventName === "local") {
      for (const file of splitPaths(git(["diff", "--no-renames", "--diff-filter=A", "--name-only", "-z", "--cached", "HEAD", ...scope]))) added.add(file);
      for (const file of splitPaths(git(["ls-files", "--others", "--exclude-standard", "-z", ...scope]))) added.add(file);
    }
    // Migrations main already has, byte for byte, keep main's numbers; only this lane's own migrations are ordered,
    // and none of them may share a number with an imported main migration.
    const imported = [...added].filter((file) => fromMain(file)), own = [...added].filter((file) => !fromMain(file));
    const baseMigrations = splitPaths(git(["ls-tree", "-r", "--name-only", "-z", base, ...scope])).filter((file) => MIGRATION_PATH.test(file));
    const textAt = (file) => {
      try { return git(["show", `${target}:${file}`]); }
      catch { try { return readFileSync(resolve(cwd, file), "utf8"); } catch { return undefined; } }
    };
    const order = migrationOrderViolations(baseMigrations, own, (file) => isV2MigrationText(file, eventName === "local" ? (readFileSafe(cwd, file) ?? textAt(file)) : textAt(file)));
    // Imported numbers must also be unique against the base's and the lane's own (the runner refuses repeats).
    const claimed = new Map([...baseMigrations, ...own].filter((file) => MIGRATION_PATH.test(file)).map((file) => [MIGRATION_PATH.exec(file)[1], file]));
    const seenImported = new Map();
    for (const file of imported.filter((path) => MIGRATION_PATH.test(path)).sort()) {
      const n = MIGRATION_PATH.exec(file)[1], clash = claimed.get(n) ?? seenImported.get(n);
      if (clash && clash !== file) order.push(`${JSON.stringify(clash)} shares number ${n} with ${JSON.stringify(file)} from main`);
      seenImported.set(n, file);
    }
    if (order.length) throw migrationFailure(order);
  }
  return { lane: name, branch, event: eventName, base, head: target, comparison, files: [...files].sort(),
    ...(mainSide !== null && { mergeMain: { mainSide: mainSide.side, files: mergeMainFiles.sort() } }) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = inspectLane({ argv: process.argv.slice(2) });
    console.log(`Lane boundary passed: ${JSON.stringify(result)}`);
    if (result.train) console.log(TRAIN_NOTICE);
  } catch (error) {
    console.error(`Lane boundary FAILED: ${error.message}`);
    process.exitCode = 1;
  }
}
