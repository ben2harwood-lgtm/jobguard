import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseCodexState, CODEX_BOT, STATUS_CONTEXT } from "./codex-review-status.mjs";

test("the CLI reads the current comment by id before publishing", () => {
  const src = readFileSync(new URL("./codex-review-status.mjs", import.meta.url), "utf8");
  assert.match(src, /issues\/comments\/\$\{COMMENT_ID\}/);
  assert.doesNotMatch(src, /COMMENT_BODY/);
});

const sha = "930fb22c1ace86b901892b901da913d8603baac3";
const body = (review, security = { commit_sha: null }) =>
  `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify({ code_review: review, security_review: security })} -->\n\n<details>...</details>`;

test("security findings at the same commit are failure even when the code review is clean", () => {
  const clean = { commit_sha: sha, has_any_findings: false, has_unresolved_findings: false, status: "completed" };
  assert.equal(parseCodexState(body(clean, { commit_sha: sha, has_any_findings: true, has_unresolved_findings: true, status: "completed" })).state, "failure");
  assert.equal(parseCodexState(body(clean, { commit_sha: sha, has_any_findings: null, has_unresolved_findings: null, status: "running" })).state, "success");
});

test("clean completed review is success on the reviewed commit", () => {
  assert.deepEqual(parseCodexState(body({ commit_sha: sha, has_any_findings: false, has_unresolved_findings: false, status: "completed" })), {
    sha,
    state: "success",
    description: "Codex review clean at this commit",
  });
});

test("findings, even resolved ones, are failure", () => {
  assert.equal(parseCodexState(body({ commit_sha: sha, has_any_findings: true, has_unresolved_findings: true, status: "completed" })).state, "failure");
  assert.equal(parseCodexState(body({ commit_sha: sha, has_any_findings: true, has_unresolved_findings: false, status: "completed" })).state, "failure");
});

test("missing finding flags are failure, not success", () => {
  assert.equal(parseCodexState(body({ commit_sha: sha, status: "completed" })).state, "failure");
});

test("an unfinished review is pending", () => {
  assert.equal(parseCodexState(body({ commit_sha: sha, has_any_findings: null, has_unresolved_findings: null, status: "in_progress" })).state, "pending");
});

test("HTML-entity encoded state is decoded", () => {
  const encoded = body({ commit_sha: sha, has_any_findings: false, has_unresolved_findings: false, status: "completed" }).replace(/\{/g, "&#123;").replace(/\}/g, "&#125;");
  assert.equal(parseCodexState(encoded).state, "success");
});

test("short, missing or malformed shas and bodies are ignored", () => {
  assert.equal(parseCodexState(body({ commit_sha: "930fb22c1a", has_any_findings: false, has_unresolved_findings: false, status: "completed" })), null);
  assert.equal(parseCodexState(body({ commit_sha: null, status: "completed" })), null);
  assert.equal(parseCodexState("Codex Review: Didn't find any major issues."), null);
  assert.equal(parseCodexState("<!-- codex-review-state:v1 {not json} -->"), null);
  assert.equal(parseCodexState(undefined), null);
});

test("workflow only trusts the Codex bot and runs trusted code from the default branch", () => {
  const wf = readFileSync(new URL("../.github/workflows/codex-review-status.yml", import.meta.url), "utf8");
  assert.match(wf, /^on:\n  issue_comment:\n    types: \[created, edited\]/m);
  assert.ok(wf.includes(`github.event.comment.user.login == '${CODEX_BOT}'`));
  assert.ok(wf.includes("github.event.issue.pull_request"));
  assert.match(wf, /statuses: write/);
  assert.doesNotMatch(wf, /contents: write|pull-requests: write/);
  for (const line of wf.split("\n").filter((l) => /^\s*run:/.test(l))) {
    assert.doesNotMatch(line, /\$\{\{/, "run scripts must not interpolate event data");
  }
  assert.match(wf, /COMMENT_ID: \$\{\{ github\.event\.comment\.id \}\}/);
  assert.doesNotMatch(wf, /comment\.body/, "the job must re-read the current comment, not the event's frozen body");
  assert.doesNotMatch(wf, /ref:/, "checkout must stay on the default branch, never the PR head");
  assert.ok(wf.includes("node tools/codex-review-status.mjs"));
  assert.equal(STATUS_CONTEXT, "codex-review");
});
