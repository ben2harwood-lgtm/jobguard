// CW-18a: an accessibility floor for the builder app. axe runs on the key builder screens at 360 px on the seeded
// practice job. Today's serious and critical issues are recorded in tools/v2/a11y-baseline.json, as a count per rule
// per screen. The check fails when a screen gains a rule or a rule gains nodes (a new unlabelled button, say).
// A screen that drops below its baseline passes and prints a reminder to lower the baseline. Clearing the baseline
// to zero is CW-18 (wave 3).
//
// Run against a started V2 stack: V2_TEST_ORIGIN=http://127.0.0.1:3400 V2_TEST_LOOPBACK=1 node --test tools/v2/a11y.browser.test.mjs
// Rewrite the baseline after a deliberate change: add A11Y_WRITE_BASELINE=1 and commit the file with the reason.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import AxeBuilder from "../../apps/web/node_modules/@axe-core/playwright/dist/index.mjs";
import { launchV2Browser, signInOnce, v2Context } from "./test/browser-session.mjs";

const baselineFile = new URL("./a11y-baseline.json", import.meta.url);
const writeBaseline = process.env.A11Y_WRITE_BASELINE === "1";

/**
 * The key builder screens on the seeded practice job. `part` narrows the scan to one section of a page that holds several.
 * Extras and Final account, the other two of the 12, only show once a job has started on site. The seeded job is accepted
 * but not started, and starting it here would mean walking the whole quote journey (about 10 minutes). They join this
 * list when the seed gives a started job; until then the Q104B journey is where they are walked.
 */
export const SCREENS = [
  { name: "Today", path: () => "/today" },
  { name: "New quote", path: () => "/jobs/new" },
  // On the seeded job (accepted), Check my draft moves on to the saved quote on Work; settle() waits for that.
  { name: "Check my draft", path: job => `/jobs/${job}/review` },
  { name: "Quote", path: job => `/jobs/${job}/work`, part: "#quote" },
  { name: "Job overview", path: job => `/jobs/${job}/overview` },
  { name: "Work", path: job => `/jobs/${job}/work` },
  { name: "Money", path: job => `/jobs/${job}/money` },
  { name: "Friday update", path: job => `/jobs/${job}/friday-update` },
  { name: "Records", path: job => `/jobs/${job}/records` },
  { name: "More", path: () => "/more" },
];

/** Serious and critical issues only, counted per rule. */
export function countIssues(violations) {
  const counts = {};
  for (const violation of violations) {
    if (violation.impact !== "serious" && violation.impact !== "critical") continue;
    counts[violation.id] = (counts[violation.id] ?? 0) + violation.nodes.length;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

/** What is worse than the baseline: a new rule, or more nodes on a known rule. */
export function regressions(found, allowed = {}) {
  return Object.entries(found).filter(([rule, count]) => count > (allowed[rule] ?? 0))
    .map(([rule, count]) => `${rule}: ${count} (baseline ${allowed[rule] ?? 0})`);
}

let browser, session, context;
const results = {};
before(async () => {
  browser = await launchV2Browser();
  session = await signInOnce(browser);
  context = await v2Context(browser, session.storageState, 360);
});
after(async () => {
  if (writeBaseline && Object.keys(results).length === SCREENS.length) {
    await writeFile(baselineFile, `${JSON.stringify(results, null, 2)}\n`);
  }
  await context?.close();
  await browser?.close();
});

const baseline = writeBaseline ? {} : JSON.parse(await readFile(baselineFile, "utf8"));

/**
 * Waits until the screen has finished loading: the address has stopped changing (Check my draft on an accepted job
 * moves on to the quote on Work), no "Loading…"/"This takes a moment." placeholder or busy region is showing, and both
 * have held for two seconds. A fixed wait scanned whichever of the two states a slow runner happened to be in.
 */
export async function settle(page, { timeout = 180_000, quiet = 2_000, every = 250 } = {}) {
  const deadline = Date.now() + timeout;
  let last = "", since = Date.now();
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const main = document.querySelector("main");
      const text = main?.innerText ?? "";
      // Placeholders end in "…" ("Loading job checks…"), so ordinary words like "loading bay" don't count.
      const placeholder = text.match(/This takes a moment\.|\bLoading\b[^\n]{0,60}…/u)?.[0] ?? (document.querySelector("[aria-busy=true]") ? "aria-busy" : "");
      return `${location.pathname}${location.hash}|${placeholder}`;
    }).catch(() => "navigating|navigating");
    if (state !== last) { last = state; since = Date.now(); }
    else if (state.endsWith("|") && Date.now() - since >= quiet) return;
    await page.waitForTimeout(every);
  }
  throw new Error(`The screen did not settle within ${timeout / 1000} s (last state ${last})`);
}

for (const screen of SCREENS) {
  // Up to 3 minutes to settle: on a busy hosted runner the Work page's sections took 50 to 60+ s to load (19 Dec).
  test(`CW-18a ${screen.name} at 360 px has no serious or critical issue beyond the baseline`, { timeout: 300_000 }, async () => {
    const page = await context.newPage();
    try {
      await page.goto(`${session.origin}${screen.path(session.jobId)}`, { timeout: 90_000 });
      // Screens keep polling, so the network never goes quiet: wait for the main landmark, then for the screen to settle.
      await page.getByRole("main").first().waitFor({ timeout: 60_000 });
      await settle(page);
      let axe = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]);
      if (screen.part) {
        // The section must be on the page: a scan of nothing would pass for the wrong reason.
        await page.locator(screen.part).first().waitFor({ state: "attached", timeout: 30_000 });
        axe = axe.include(screen.part);
      }
      const { violations } = await axe.analyze();
      const found = countIssues(violations);
      results[screen.name] = found;
      if (writeBaseline) return;
      assert.ok(Object.hasOwn(baseline, screen.name), `${screen.name} has no baseline entry; run with A11Y_WRITE_BASELINE=1`);
      const worse = regressions(found, baseline[screen.name]);
      const where = violations.filter(violation => worse.some(line => line.startsWith(`${violation.id}:`)))
        .flatMap(violation => violation.nodes.map(node => `  ${violation.id} at ${node.target.join(" ")}: ${node.html.slice(0, 120)}`));
      assert.deepEqual(worse, [], `${screen.name} (${new URL(page.url()).pathname}) has new accessibility issues:\n${worse.join("\n")}\n${where.join("\n")}`);
      const better = Object.entries(baseline[screen.name]).filter(([rule, count]) => (found[rule] ?? 0) < count);
      if (better.length) console.log(`${screen.name}: fewer issues than the baseline (${better.map(([rule]) => rule).join(", ")}); lower it.`);
    } finally {
      await page.close();
    }
  });
}
