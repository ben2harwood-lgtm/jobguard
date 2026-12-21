import { test } from "node:test";
import assert from "node:assert/strict";
import { assess, BOT, findAlarm, lastLanding, MARKER, nextAction, run, summary } from "./stall-alarm.mjs";

const now = Date.parse("2026-12-21T12:00:00Z");
const ago = (hours) => new Date(now - hours * 3_600_000).toISOString();
const pull = (number, { created = 48, updated = 1, draft = false } = {}) => ({ number, draft, created_at: ago(created), updated_at: ago(updated) });
const alarmIssue = (updated) => ({ number: 9, user: { login: BOT }, body: `${MARKER}\nstalled`, updated_at: ago(updated) });
const state = (landed, openPulls) => assess({ now, openPulls, lastLandedAt: ago(landed) });

test("stalled only at 6 hours without a landing while finished work waits", () => {
  assert.equal(state(5.9, [pull(1)]).stalled, false);
  assert.equal(state(6, [pull(1)]).stalled, true);
  assert.equal(state(20, []).stalled, false);
  assert.equal(state(20, [pull(1, { draft: true })]).stalled, false);
});

test("work that only just became available is not a stall", () => {
  assert.equal(state(20, [pull(1, { created: 2 })]).stalled, false);
});

test("the last landing is the newest merge, and unknown is an error rather than quiet", () => {
  assert.equal(lastLanding([{ merged_at: null }, { merged_at: ago(9) }, { merged_at: ago(3) }]), ago(3));
  assert.throws(() => lastLanding([{ merged_at: null }]), /unknown/);
});

test("one alarm per stall, a reminder every 6 hours, then closed on landing", () => {
  const stalled = state(8, [pull(1)]);
  assert.equal(nextAction(stalled, null, now), "open");
  assert.equal(nextAction(stalled, alarmIssue(5), now), "none");
  assert.equal(nextAction(stalled, alarmIssue(6), now), "remind");
  assert.equal(nextAction(state(1, [pull(1)]), alarmIssue(5), now), "close");
  assert.equal(nextAction(state(1, [pull(1)]), null, now), "none");
});

test("an issue someone else opened with the marker is not our alarm", () => {
  assert.equal(findAlarm([{ ...alarmIssue(1), user: { login: "someone" } }]), null);
  assert.equal(findAlarm([{ ...alarmIssue(1), body: "other" }]), null);
  assert.equal(findAlarm([alarmIssue(1)]).number, 9);
});

test("the message counts open work and lists what has been untouched for 7 days", () => {
  const open = Array.from({ length: 26 }, (_, index) => pull(index + 1, { updated: index === 4 ? 168 : 1 }));
  const text = summary(state(8, open));
  assert.match(text, /Nothing has landed for 8 hours/);
  assert.match(text, /the limit is 25/);
  assert.match(text, /closing: #5\./);
});

function fakeApi({ open, landed, issues = [] }) {
  const writes = [];
  const api = async (method, path, body) => {
    if (method !== "GET") { writes.push({ method, path, body }); return {}; }
    if (path.startsWith("pulls?state=open")) return Number(/&page=(\d+)/.exec(path)[1]) === 1 ? open.slice(0, 100) : open.slice(100);
    if (path.startsWith("pulls?state=closed")) return [{ merged_at: ago(landed) }];
    if (path.startsWith("issues?")) { assert.doesNotMatch(path, /creator=/); return issues; }
    throw new Error(`unexpected ${path}`);
  };
  return { api, writes };
}

test("opening the alarm assigns the owner, because that is what sends the alert", async () => {
  const { api, writes } = fakeApi({ open: Array.from({ length: 118 }, (_, index) => pull(index + 1)), landed: 8 });
  const result = await run({ api, owner: "owner", now });
  assert.equal(result.state.open, 118);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].body.assignees, ["owner"]);
  assert.ok(writes[0].body.body.includes(MARKER));
});

test("closing comments first, and a dry run writes nothing", async () => {
  const moving = { open: [pull(1)], landed: 1, issues: [alarmIssue(2)] };
  const live = fakeApi(moving);
  await run({ api: live.api, owner: "owner", now });
  assert.deepEqual(live.writes.map(({ method, path }) => `${method} ${path}`), ["POST issues/9/comments", "PATCH issues/9"]);
  const dry = fakeApi(moving);
  assert.equal((await run({ api: dry.api, owner: "owner", now, dryRun: true })).action, "close");
  assert.equal(dry.writes.length, 0);
});

test("an alarm already open is found, so a continuing stall never opens a second one", async () => {
  const { api, writes } = fakeApi({ open: [pull(1)], landed: 8, issues: [{ ...alarmIssue(1), number: 3, user: { login: "someone" } }, alarmIssue(2)] });
  assert.equal((await run({ api, owner: "owner", now })).action, "none");
  assert.equal(writes.length, 0);
});
