// Merge-speed fix 3 (Ben, 13 Dec 2026): the merge-train tool's refusals.
import test from "node:test";
import assert from "node:assert/strict";
import { MAX_PIECES, checksAt, pieceProblems, readApprovals } from "./merge-train.mjs";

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
