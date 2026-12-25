import assert from "node:assert/strict";
import { test } from "node:test";
import { watchStall } from "./v2/test/stall-dump.mjs";

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test("a slow request dumps once, names its route, and still returns its own answer", async () => {
  const dumps = [];
  const answer = await watchStall(async () => { await wait(80); return "answer"; },
    { method: "GET", path: "/api/jobs", connectionString: "unused", afterMs: 20, dump: async (_url, label) => { dumps.push(label); } });
  assert.equal(answer, "answer");
  assert.equal(dumps.length, 1);
  assert.match(dumps[0], /^GET \/api\/jobs has had no answer for \d+ s$/u);
});

test("a quick request dumps nothing", async () => {
  const dumps = [];
  assert.equal(await watchStall(async () => "fast",
    { method: "POST", path: "/api/jobs/capture", connectionString: "unused", afterMs: 50, dump: async () => { dumps.push(1); } }), "fast");
  await wait(80);
  assert.equal(dumps.length, 0);
});

test("a failing request keeps its own error after the dump", async () => {
  const dumps = [];
  await assert.rejects(watchStall(async () => { await wait(60); throw new TypeError("fetch failed"); },
    { method: "GET", path: "/api/session", connectionString: "unused", afterMs: 10, dump: async () => { dumps.push(1); } }),
    { name: "TypeError", message: "fetch failed" });
  assert.equal(dumps.length, 1);
});

test("a dump that cannot reach the database never throws into the request", async () => {
  const { dumpDatabaseActivity } = await import("./v2/test/stall-dump.mjs");
  const lines = [];
  await dumpDatabaseActivity("postgres://nobody@127.0.0.1:1/none", "GET /x", line => lines.push(line));
  assert.match(lines.join("\n"), /could not read database activity/u);
});

test("the answer never waits for a slow dump", async () => {
  let dumpDone = false;
  const started = Date.now();
  const answer = await watchStall(async () => { await wait(40); return "answer"; },
    { method: "GET", path: "/api/jobs", connectionString: "unused", afterMs: 10,
      dump: async () => { await wait(300); dumpDone = true; } });
  assert.equal(answer, "answer");
  assert.ok(Date.now() - started < 250, "returned before the dump finished");
  assert.equal(dumpDone, false);
  await wait(320);
  assert.equal(dumpDone, true);
});
