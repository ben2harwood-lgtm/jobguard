import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const guard = new URL("./no-progress-guard.mjs", import.meta.url).pathname;
const run = (minutes, script) => spawnSync(process.execPath, [guard, String(minutes), process.execPath, "-e", script], { encoding: "utf8", timeout: 30_000 });

test("passes the command's output and exit code straight through", () => {
  const result = run(1, "console.log('seed ok'); console.error('note'); process.exit(3)");
  assert.equal(result.status, 3);
  assert.equal(result.stdout, "seed ok\n");
  assert.equal(result.stderr, "note\n");
});

test("stops a command that prints nothing for the limit, with exit 124", () => {
  const started = Date.now();
  // 0.02 minutes = 1.2 s of silence; the command would otherwise run for 20 s.
  const result = run(0.02, "console.log('started'); setTimeout(() => console.log('too late'), 20_000)");
  assert.equal(result.status, 124);
  assert.match(result.stdout, /^started\n$/u);
  assert.match(result.stderr, /No output for 0\.02 minutes: the run looks stuck, so it was stopped\./u);
  assert.ok(Date.now() - started < 15_000, "stopped well before the command would have finished");
});

test("any output resets the clock, so a slow but steady run is left alone", () => {
  // Prints every 0.5 s for 3 s in all: longer than the 1.2 s limit overall, never silent for that long.
  const result = run(0.02, "let n = 0; const t = setInterval(() => { console.log('test', ++n); if (n === 6) { clearInterval(t); process.exit(0); } }, 500)");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim().split("\n").length, 6);
});

test("stops the whole process group, grandchildren included", () => {
  // The child starts a silent grandchild and waits on it; both must be gone when the guard exits.
  const script = "const { spawn } = require('node:child_process'); const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); console.log(g.pid); setInterval(() => {}, 1000)";
  const result = run(0.02, script);
  assert.equal(result.status, 124);
  const grandchild = Number(result.stdout.trim());
  assert.ok(grandchild > 0);
  let alive = true;
  for (let i = 0; i < 50 && alive; i++) {
    try { process.kill(grandchild, 0); spawnSync("sleep", ["0.2"]); } catch { alive = false; }
  }
  assert.equal(alive, false, "grandchild still running");
});

test("refuses a missing or bad limit", () => {
  assert.equal(spawnSync(process.execPath, [guard, "0", "true"]).status, 2);
  assert.equal(spawnSync(process.execPath, [guard, "twenty", "true"]).status, 2);
  assert.equal(spawnSync(process.execPath, [guard, "20"]).status, 2);
});
