// Merge-speed fix 3 (Ben, 13 Dec 2026): the merge-train tool's refusals.
import test from "node:test";
import assert from "node:assert/strict";
import { MAX_PIECES, addedV2Migrations, checksAt, landRefusals, migrationCheckRefusal, pieceProblems, pieceWarnings, prFiles, readApprovals } from "./merge-train.mjs";

const sha = (c) => c.repeat(40);
// What GitHub says about a routine piece built by Sonnet, now.
const meta = { title: "Words round", body: "Builder model: Sonnet 5.6\nTier: routine", files: ["apps/web/app/(designed)/more/feature-menu.ts"] };
const piece = (pr, extra = {}) => ({ pr, head: sha("a"), review: "clean", reviewer: "Claude Opus 5.5 review thread", red: false, benWords: null, ...extra });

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
  const ok = { state: "open", merged: false, draft: false, baseRef: "v2/main", sameRepo: true, head: sha("a"), checks: "success", ...meta };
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
  const ok = { state: "open", merged: false, draft: false, baseRef: "v2/main", sameRepo: true, head: sha("a"), checks: "success", ...meta };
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
  const ok = { state: "closed", merged: false, draft: true, baseRef: "main", sameRepo: true, head: sha("a"), checks: "failure", ...meta };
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

const live = { state: "open", merged: false, draft: false, baseRef: "v2/main", sameRepo: true, head: sha("a"), ...meta };
const BEFORE = new Date("2026-12-22T00:00:00Z"), AFTER = new Date("2027-01-04T00:00:00Z");

test("A: a routine piece rides on its named quick result; a bare red checks never rides", () => {
  assert.deepEqual(pieceProblems(piece(7), { ...live, checks: "failure", quick: "success" }, "v2/main", BEFORE), []);
  assert.deepEqual(pieceProblems(piece(7), { ...live, checks: "success", quick: undefined }, "v2/main", BEFORE), []);
  for (const quick of ["failure", "in_progress", undefined]) {
    assert.match(pieceProblems(piece(7), { ...live, checks: "failure", quick }, "v2/main", BEFORE).join(), /a routine piece needs a green quick or checks/u);
  }
});

test("B: a RED piece needs its own full run, whatever its quick result", () => {
  const red = piece(7, { red: true, benWords: "cmsg_x", reviewer: "Sonnet 5.6 + desktop Codex" });
  const body = "Builder model: Opus 5.5\nTier: RED";
  assert.deepEqual(pieceProblems(red, { ...live, body, checks: "success" }, "v2/main", BEFORE), []);
  assert.match(pieceProblems(red, { ...live, body, checks: "failure", quick: "success" }, "v2/main", BEFORE).join(), /needs its own full run/u);
});

test("E: RED is worked out from the files and title too, so a wrong label can't skip Ben's words or the full run", () => {
  const sneaky = { ...live, files: ["packages/db/migrations/2399_x.sql"], checks: "failure", quick: "success" };
  const found = pieceProblems(piece(7), sneaky, "v2/main", BEFORE).join("\n");
  assert.match(found, /RED by its files \(packages\/db\/migrations\/2399_x\.sql\)/u);
  assert.match(found, /needs its own full run/u);
  assert.match(pieceProblems(piece(7), { ...live, title: "[RED] money", checks: "success" }, "v2/main", BEFORE).join(), /RED by its tier or title/u);
});

test("E: Sonnet never builds RED; Opus on routine work is a warning", () => {
  const red = piece(7, { red: true, benWords: "cmsg_x" });
  assert.match(pieceProblems(red, { ...live, body: "Builder model: Sonnet 5.6\nTier: RED", checks: "success" }, "v2/main", BEFORE).join(), /never Sonnet/u);
  const opus = { ...live, body: "Builder model: Opus 5.5\nTier: routine", checks: "success" };
  assert.deepEqual(pieceProblems(piece(7, { reviewer: "Sonnet 5.6 review thread" }), opus, "v2/main", BEFORE), []);
  assert.match(pieceWarnings(piece(7), opus, BEFORE).join(), /routine work built by Opus/u);
});

test("E: Ben's review table: a different model reviews; Opus and Sonnet count as different; RED needs another company", () => {
  const ok = { ...live, checks: "success" };
  const opusBuilt = { ...ok, body: "Builder model: Opus 5.5\nTier: routine" };
  // Opus reviews what Sonnet builds; Sonnet reviews routine Opus work.
  assert.deepEqual(pieceProblems(piece(7, { reviewer: "Claude Opus 5.5 pre-review" }), ok, "v2/main", BEFORE), []);
  assert.deepEqual(pieceProblems(piece(7, { reviewer: "Sonnet 5.6 review thread" }), opusBuilt, "v2/main", BEFORE), []);
  // Only the builder's own model: refused.
  assert.match(pieceProblems(piece(7, { reviewer: "Sonnet 5.6 review thread" }), ok, "v2/main", BEFORE).join(), /only by the builder's own model \(sonnet\)/u);
  assert.match(pieceProblems(piece(7, { reviewer: "Opus 5.5 pre-review" }), opusBuilt, "v2/main", BEFORE).join(), /only by the builder's own model \(opus\)/u);
  // RED: two Claude reviews aren't enough; one must come from another company (an earlier Codex CLEAN that still holds counts).
  const red = { ...ok, body: "Builder model: Opus 5.5\nTier: RED" };
  assert.match(pieceProblems(piece(7, { red: true, benWords: "b", reviewer: "Sonnet 5.6 x2" }), red, "v2/main", BEFORE).join(), /another company's model/u);
  for (const reviewer of ["Sonnet 5.6 + desktop Codex", "Sonnet 5.6 + Gemini (Ben)", "Sonnet 5.6 + Dot (Ben)"]) {
    assert.deepEqual(pieceProblems(piece(7, { red: true, benWords: "b", reviewer }), red, "v2/main", BEFORE), [], reviewer);
  }
});

test("E: a missing builder or tier line warns until 4 Jan 2027, then refuses", () => {
  const bare = { ...live, body: "No lines here.", checks: "success" };
  assert.deepEqual(pieceProblems(piece(7), bare, "v2/main", BEFORE), []);
  assert.match(pieceWarnings(piece(7), bare, BEFORE).join(), /no "Builder model:" line \(refused from 2027-01-04\)/u);
  const after = pieceProblems(piece(7), bare, "v2/main", AFTER).join("\n");
  assert.match(after, /no "Builder model:" line/u);
  assert.match(after, /no "Tier:" line/u);
});

test("F: test-setup changes ride only with Ben's own words", () => {
  for (const file of [".github/workflows/ci.yml", "tools/ci-plan.mjs", "tools/merge-train.mjs", "tools/pr-meta.mjs"]) {
    const setup = { ...live, files: [file], checks: "success" };
    assert.match(pieceProblems(piece(7), setup, "v2/main", BEFORE).join(), /changes test setup/u, file);
    assert.deepEqual(pieceProblems(piece(7, { benWords: "cmsg_ben" }), setup, "v2/main", BEFORE), [], file);
  }
  assert.match(pieceProblems(piece(7), { ...live, files: undefined, checks: "success" }, "v2/main", BEFORE).join(), /changed files could not be read/u);
});

test("prFiles pages through every changed file, renamed ones by both names", () => {
  const page = (n, count) => Array.from({ length: count }, (_, i) => ({ filename: `f${n}-${i}` }));
  const pages = [page(1, 100), [...page(2, 1), { filename: "new.ts", previous_filename: "old.ts" }]];
  const asked = [];
  const files = prFiles(5, (args) => { asked.push(args[0]); return pages[asked.length - 1]; });
  assert.equal(asked.length, 2);
  assert.match(asked[1], /pulls\/5\/files\?per_page=100&page=2$/u);
  assert.equal(files.length, 103);
  assert.ok(files.includes("old.ts") && files.includes("new.ts"));
});

test("coordinator's gate cases: routine on quick; RED and unknown risk need their own checks", () => {
  // Stated routine: green quick at its exact head is enough.
  assert.deepEqual(pieceProblems(piece(7), { ...live, checks: "failure", quick: "success" }, "v2/main", BEFORE), []);
  // RED with only quick green: refused.
  const red = piece(7, { red: true, benWords: "b", reviewer: "Sonnet 5.6 + desktop Codex" });
  assert.match(pieceProblems(red, { ...live, body: "Builder model: Opus 5.5\nTier: RED", checks: "failure", quick: "success" }, "v2/main", BEFORE).join(),
    /a RED piece needs its own full run/u);
  // Missing or unknown Tier with only quick green: refused (counts as RED here), even before 4 Jan.
  for (const body of ["Builder model: Sonnet 5.6", "Builder model: Sonnet 5.6\nTier: maybe", ""]) {
    assert.match(pieceProblems(piece(7), { ...live, body, checks: "failure", quick: "success" }, "v2/main", BEFORE).join(),
      /no Tier line counts as RED here and needs its own full run/u, JSON.stringify(body));
    assert.deepEqual(pieceProblems(piece(7), { ...live, body, checks: "success" }, "v2/main", BEFORE), [], JSON.stringify(body));
  }
  // The train itself: land refuses a moved or unchecked rider, and land() checks the train's own `checks` (see land()).
});
