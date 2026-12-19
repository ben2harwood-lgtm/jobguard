#!/usr/bin/env node
// Runs a command and stops it when it prints nothing for too long, so a hung V2 seed run frees its CI runner
// in minutes instead of holding it until the job's 300-minute timeout (19 Dec 2026: hung seed jobs held hosted
// runners for 3 to 5 hours). Healthy runs print a line as each test finishes (about 1 to 2 minutes apart), so
// only a stall trips it; slow but healthy runs (140 to 220 minutes on busy runners) are left alone.
//
//   node tools/no-progress-guard.mjs <minutes> <command> [args...]
//
// Output passes straight through. The exit code is the command's own, or 124 after a stall (like timeout(1)).
// The command runs in its own process group, and a stall or a TERM/INT to this guard stops the whole group.
import { spawn } from "node:child_process";

const [limit, command, ...args] = process.argv.slice(2);
const minutes = Number(limit);
if (!command || !Number.isFinite(minutes) || minutes <= 0) {
  console.error("usage: node tools/no-progress-guard.mjs <minutes> <command> [args...]");
  process.exit(2);
}

const child = spawn(command, args, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
let stalled = false;
let timer;
const stopGroup = (signal) => { try { process.kill(-child.pid, signal); } catch { /* already gone */ } };
const arm = () => {
  clearTimeout(timer);
  timer = setTimeout(() => {
    stalled = true;
    console.error(`\nNo output for ${minutes} minutes: the run looks stuck, so it was stopped.`);
    stopGroup("SIGTERM");
    setTimeout(() => stopGroup("SIGKILL"), 10_000).unref();
  }, minutes * 60_000);
};
child.stdout.on("data", (chunk) => { process.stdout.write(chunk); arm(); });
child.stderr.on("data", (chunk) => { process.stderr.write(chunk); arm(); });
child.on("error", (error) => { clearTimeout(timer); console.error(error.message); process.exit(127); });
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => { stopGroup(signal); });
arm();
child.on("close", (code, signal) => {
  clearTimeout(timer);
  process.exit(stalled ? 124 : code ?? (signal ? 128 : 1));
});
