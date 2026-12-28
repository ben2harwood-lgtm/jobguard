// Merge-speed fix 3 (Ben, 13 Dec 2026): the merge-train tool's refusals.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MAX_PIECES, addedV2Migrations, checksAt, landRefusals, migrationCheckRefusal, pieceProblems, preflight, preflightChecks, readApprovals } from "./merge-train.mjs";

const sha = (c) => c.repeat(40);
const piece = (pr, extra = {}) => ({ pr, head: sha("a"), review: "clean", reviewer: "desktop Codex", red: false, benWords: null, ...extra });

test("approvals: a clean routine piece rides; pieces come back in PR-number order", () => {
  const { pieces, problems } = readApprovals({ base: "v2/main", pieces: [piece(1402), piece(1401)] });
  assert.deepEqual(problems, []);
  assert.deepEqual(pieces.map((p) => p.pr), [1401, 1402]);
});

test("approvals: RED needs Ben's own words; a review must be clean and named; heads must be full shas", () => {
  const problems = readApprovals({ base: "v2/main", pieces: [
    piece(1, { red: true }), piece(2, { review: "p1" }), piece(3, { reviewer: "" }), piece(4, { head: "abc123" }), piece(5, { red: "yes" }),
  ] }).problems.join("\n");
  assert.match(problems, /#1: RED pieces ride only with Ben's own merge words/u);
  assert.match(problems, /#2: review must be "clean"/u);
  assert.match(problems, /#3: name the reviewer/u);
  assert.match(problems, /#4: head must be the full 40-character sha/u);
  assert.match(problems, /#5: red must be true or false/u);
  assert.deepEqual(readApprovals({ base: "v2/main", pieces: [piece(1, { red: true, benWords: "cmsg_x" })] }).problems, []);
});

test("approvals: at most eight pieces, no repeats, a known base", () => {
  const many = Array.from({ length: MAX_PIECES + 1 }, (_, i) => piece(100 + i));
  assert.match(readApprovals({ base: "v2/main", pieces: many }).problems.join(), /at most 8/u);
  assert.match(readApprovals({ base: "v2/main", pieces: [piece(1), piece(1)] }).problems.join(), /listed twice/u);
  assert.match(readApprovals({ base: "release", pieces: [piece(1)] }).problems.join(), /base must be/u);
  assert.match(readApprovals({ base: "v2/main", pieces: [] }).problems.join(), /no pieces/u);
});

test("live check: open, into the base, same repo, not draft, unchanged head, green checks", () => {
  const ok = { state: "open", merged: false, draft: false, baseRef: "v2/main", sameRepo: true, head: sha("a"), checks: "success" };
  assert.deepEqual(pieceProblems(piece(7), ok, "v2/main"), []);
  const bad = (change, pattern) => assert.match(pieceProblems(piece(7), { ...ok, ...change }, "v2/main").join(), pattern);
  bad({ state: "closed" }, /not open/u);
  bad({ merged: true }, /not open/u);
  bad({ baseRef: "main" }, /targets main/u);
  bad({ sameRepo: false }, /fork/u);
  bad({ draft: true }, /draft/u);
  bad({ head: sha("b") }, /moved since its review/u);
  bad({ checks: "failure" }, /checks is failure/u);
  bad({ checks: undefined }, /checks is missing/u);
});

test("checksAt reads the newest `checks` run and reports a run still going", () => {
  const api = (runs) => () => ({ check_runs: runs });
  assert.equal(checksAt(sha("a"), api([])), undefined);
  assert.equal(checksAt(sha("a"), api([
    { started_at: "2026-12-13T10:00:00Z", status: "completed", conclusion: "failure" },
    { started_at: "2026-12-13T11:00:00Z", status: "completed", conclusion: "success" },
  ])), "success");
  assert.equal(checksAt(sha("a"), api([{ started_at: "2026-12-13T11:00:00Z", status: "in_progress", conclusion: null }])), "in_progress");
});

test("landing refuses a rider withdrawn while the train ran: closed, merged, draft, retargeted, moved or no longer green", () => {
  const ok = { state: "open", merged: false, draft: false, baseRef: "v2/main", sameRepo: true, head: sha("a"), checks: "success" };
  const pieces = [piece(7), piece(8, { head: sha("b") })];
  const inTrain = new Set([sha("a"), sha("b")]);
  const refuse = (change) => landRefusals({ base: "v2/main", pieces, inTrain,
    liveOf: (pr) => (pr === 7 ? { ...ok, ...change } : { ...ok, head: sha("b") }) }).join("\n");
  assert.equal(refuse({}), "");
  assert.match(refuse({ state: "closed" }), /#7 is not open; it can't land/u);
  assert.match(refuse({ merged: true }), /#7 is not open/u);
  assert.match(refuse({ draft: true }), /#7 is a draft/u);
  assert.match(refuse({ baseRef: "main" }), /#7 targets main/u);
  assert.match(refuse({ head: sha("c") }), /#7 moved since its review/u);
  assert.match(refuse({ checks: "failure" }), /#7: checks is failure/u);
});

test("landing ignores a piece dropped at build, and refuses a merge that isn't in the approvals file", () => {
  const ok = { state: "closed", merged: false, draft: true, baseRef: "main", sameRepo: true, head: sha("a"), checks: "failure" };
  assert.deepEqual(landRefusals({ base: "v2/main", pieces: [piece(7)], inTrain: new Set(), liveOf: () => ok }), []);
  assert.match(landRefusals({ base: "v2/main", pieces: [], inTrain: new Set([sha("d")]), liveOf: () => ok }).join(), /dddddddd, which is not in the approvals file/u);
});

test("a train that adds V2 migrations needs the order check in its tree", () => {
  const added = addedV2Migrations(["packages/db/migrations/2310_v2_x.sql", "packages/db/migrations/0806_main.sql",
    "tools/v2/migrations/v2_y.sql", "tools/v2/seed.integration.test.mjs", "packages/db/migrations/2311_v2_z.ts"]);
  assert.deepEqual(added, ["packages/db/migrations/2310_v2_x.sql", "tools/v2/migrations/v2_y.sql"]);
  assert.match(migrationCheckRefusal(added, false), /2310_v2_x\.sql.*can't be checked/u);
  assert.equal(migrationCheckRefusal(added, true), null);
  assert.equal(migrationCheckRefusal([], false), null);
});

test("build's quick checks: every one runs and every failure is named, with the event CI's train rule needs", () => {
  const train = { name: "20261223-a", base: "v2/main", baseSha: sha("b"), head: sha("c") };
  const seen = [];
  const failed = preflight(train, ({ script }, env) => {
    seen.push({ script, env, event: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) });
    if (!["tools/commercial-integrity-current-source-guard.mjs", "deploy/pilot/next-api-routes.sh"].includes(script)) throw new Error("refused");
  });
  assert.deepEqual(seen.map((s) => s.script), preflightChecks.map((c) => c.script));
  assert.deepEqual(failed, preflightChecks.slice(0, 2).map((c) => c.name));
  for (const { env, event } of seen) {
    assert.equal(env.GITHUB_EVENT_NAME, "pull_request");
    assert.equal(env.GITHUB_HEAD_REF, "train/20261223-a");
    assert.equal("AGENT_LANE" in env, false);
    assert.deepEqual(event.pull_request, { draft: true, base: { ref: "v2/main", sha: sha("b") }, head: { ref: "train/20261223-a", sha: sha("c") } });
    assert.equal(existsSync(env.GITHUB_EVENT_PATH), false, "the event file is removed afterwards");
  }
  assert.deepEqual(preflight(train, () => {}), []);
});

test("build's quick checks name scripts that exist", () => {
  for (const { script } of preflightChecks) assert.ok(existsSync(new URL(`../${script}`, import.meta.url)), script);
});

test("the pilot route list check refuses a stale list, accepts a fresh one and never writes the file", () => {
  const root = mkdtempSync(join(tmpdir(), "route-list-"));
  try {
    const script = join(root, "deploy/pilot/next-api-routes.sh"), list = join(root, "deploy/pilot/next-routes.caddy");
    const addRoute = (path) => { const file = join(root, "apps/web/app/api/v2-backend", path, "route.ts"); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, ""); };
    const check = () => spawnSync("bash", [script, "--check"], { encoding: "utf8" });
    mkdirSync(dirname(script), { recursive: true });
    copyFileSync(new URL("../deploy/pilot/next-api-routes.sh", import.meta.url), script);
    for (const path of ["jobs/[id]/files", "Zone", "alpha", "docs/[...rest]"]) addRoute(path);
    execFileSync("bash", [script]);
    const written = readFileSync(list, "utf8");
    assert.ok(written.includes("(?:Zone|alpha|docs/.+|jobs/[^/]+/files)$\n"), written);
    assert.equal(check().status, 0);
    addRoute("crew/clashes");
    const stale = check();
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /out of date/u);
    assert.equal(readFileSync(list, "utf8"), written, "--check must not write");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
