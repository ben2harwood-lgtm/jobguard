#!/usr/bin/env node
// Run the Commercial browser tests automatically (Ben, 22 Dec 2026). The v2-browser workflow runs every V2 browser test
// that the CI v2-seed job doesn't, split into four shards, each on its own fresh embedded stack. It runs after a train
// lands on v2/main and never gates a pull request: for its first week it only reports (packet
// run-browser-tests-automatically-2026-12-22). quote-to-paid and prices stay in v2-seed, where they already gate.
//
//   node tools/v2/browser-shards.mjs list <shard>   prints the shard's files, in run order
//   node tools/v2/browser-shards.mjs run <shard>    runs them one by one against V2_TEST_ORIGIN and writes a summary
import { spawn } from "node:child_process";
import { appendFileSync, readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
/** Gated in the CI v2-seed job already, so not run again here. */
export const gatedElsewhere = ["quote-to-paid.browser.test.mjs", "prices.browser.test.mjs", "reading-age.browser.test.mjs"];
/** The Friday update proof is a Playwright spec with its own config, not a node:test file. */
export const fridaySpec = "friday-update";
// Order inside a shard matters, because each shard shares one seeded job:
// - work-stages passes only on a fresh seed, so it goes first;
// - crew-briefs reads the seeded job's plan, before anything changes it;
// - the handover pair finish the seeded job on site, so they go last.
export const shards = {
  1: ["work-stages.browser.test.mjs", "crew-briefs.browser.test.mjs", "afternoon-check.browser.test.mjs",
    "customer-link.browser.test.mjs", "handover.browser.test.mjs", "handover-release.browser.test.mjs"],
  2: ["walk.browser.test.mjs", "straight-quote.browser.test.mjs", "today-say-new-job.browser.test.mjs",
    "feature-menu.browser.test.mjs", "calendar-feed.browser.test.mjs", "suggest-days.browser.test.mjs",
    "money-at-risk.browser.test.mjs"],
  3: ["payment-schedule.browser.test.mjs", "plan-clashes.browser.test.mjs", "task-progress.browser.test.mjs",
    "snag-register.browser.test.mjs", "certificates.browser.test.mjs", "rams.browser.test.mjs", "price-check.browser.test.mjs",
    // Last: it makes a draft job of its own.
    "big-text.browser.test.mjs"],
  4: ["crew-lists.browser.test.mjs", "crew-brief-translation.browser.test.mjs", "fact-replies.browser.test.mjs",
    "hire.browser.test.mjs", "inbound-mail.browser.test.mjs", fridaySpec, "practice-job.browser.test.mjs", "finish-and-bill.browser.test.mjs"],
};
/** Every browser test file in tools/v2, so a new one can't be left out of every shard. */
export function browserTestFiles() {
  return readdirSync(new URL("./", import.meta.url)).filter(name => name.endsWith(".browser.test.mjs")).sort();
}
// Sign-in gives one code per email per 60 seconds, and every file signs in as the same builder.
const signInGapMs = Number(process.env.V2_BROWSER_SIGN_IN_GAP_MS ?? 61_000);
// One file that hangs must not eat the whole job: each gets 20 minutes.
const fileLimitMs = Number(process.env.V2_BROWSER_FILE_LIMIT_MS ?? 20 * 60_000);

function command(file) {
  // Playwright's own CLI from apps/web, not through pnpm, so a cleared environment needs no package manager.
  return file === fridaySpec
    ? [process.execPath, ["node_modules/@playwright/test/cli.js", "test", "--config", "playwright.v2-k3.config.ts", "--trace", "off"], "apps/web"]
    : [process.execPath, ["--test", "--test-reporter=spec", `tools/v2/${file}`]];
}

// A skipped test counts as failed (build rules): a file can exit 0 with a skip, a todo or no test at all, so its own
// report decides too. node:test's spec reporter ends with "ℹ tests N", "ℹ skipped N", "ℹ todo N"; Playwright's list
// reporter prints "N skipped" / "N passed". Returns why the file can't count as passed, or null.
export function reportProblem(file, output) {
  const plain = output.replace(/\u001b\[[0-9;]*m/gu, "");
  if (file === fridaySpec) {
    if (/\b[1-9][0-9]* skipped\b/u.test(plain)) return "a test was skipped";
    if (!/\b[1-9][0-9]* passed\b/u.test(plain)) return "no test ran";
    return null;
  }
  const count = name => [...plain.matchAll(new RegExp(`^ℹ ${name} ([0-9]+)$`, "gmu"))].reduce((sum, match) => sum + Number(match[1]), 0);
  if (!/^ℹ tests [0-9]+$/mu.test(plain) || count("tests") === 0) return "no test ran";
  // A file with no test of its own is reported as one passing test named after the file itself.
  const passedNames = [...plain.matchAll(/^✔ (.+?) \([0-9.]+m?s\)$/gmu)].map(match => match[1]);
  if (count("tests") === 1 && passedNames.length === 1 && passedNames[0].endsWith(file)) return "no test ran";
  // describe.skip and describe.todo groups are not in the counts, only marked on their own line.
  if (count("skipped") > 0 || /# SKIP\b/u.test(plain)) return "a test was skipped";
  if (count("todo") > 0 || /# TODO\b/u.test(plain)) return "a test is only a todo";
  return null;
}

function runOne(file) {
  const [bin, args, directory = "."] = command(file);
  return new Promise(resolve => {
    const started = Date.now();
    const child = spawn(bin, args, { cwd: new URL(`${directory}/`, `file://${root}`), stdio: ["ignore", "pipe", "pipe"], detached: true, env: process.env });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => { output += chunk; process.stdout.write(chunk); });
    child.stderr.on("data", chunk => { process.stderr.write(chunk); });
    const timer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ } }, fileLimitMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const problem = code === 0 ? reportProblem(file, output) : null;
      const ok = code === 0 && problem === null;
      resolve({ file, ok, outcome: ok ? "passed" : problem ? `failed: ${problem}` : signal ? `stopped after ${Math.round(fileLimitMs / 60_000)} min` : "failed",
        minutes: (Date.now() - started) / 60_000 });
    });
  });
}

async function run(shard) {
  const results = [];
  for (const [index, file] of shards[shard].entries()) {
    if (index > 0) await delay(signInGapMs);
    console.log(`\n=== v2-browser shard ${shard}: ${file} (${index + 1} of ${shards[shard].length}) ===`);
    results.push(await runOne(file));
  }
  const lines = [`### Browser tests, shard ${shard}`, "", "| Test | Result | Minutes |", "| --- | --- | --- |",
    ...results.map(result => `| ${result.file.replace(".browser.test.mjs", "")} | ${result.ok ? "passed" : `**${result.outcome}**`} | ${result.minutes.toFixed(1)} |`), ""];
  console.log(`\n${lines.join("\n")}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
  return results.every(result => result.ok) ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [action, shard] = process.argv.slice(2);
  if (!Object.hasOwn(shards, shard ?? "") || !["list", "run"].includes(action)) {
    console.error("Usage: node tools/v2/browser-shards.mjs list|run <1-4>"); process.exit(2);
  }
  if (action === "list") console.log(shards[shard].join("\n"));
  else process.exitCode = await run(shard);
}
