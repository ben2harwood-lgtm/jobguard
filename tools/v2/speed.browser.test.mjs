// CW-30: a speed limit for the builder app. Each key screen is opened on a throttled mid-range phone (4G network,
// 4x slower processor, 360 px wide) against the local seed, served by `next start` (JOBGUARD_V2_WEB=production), as
// the pilot host serves it. The check fails when a screen is not usable within 2 seconds, or when the page jumps after
// it first shows (layout shift above 0.1, the "good" line in Google's Core Web Vitals).
//
// "Usable" is the moment the screen's own marker (a part drawn from the job's data) is showing, with no "Loading…" line,
// busy region or address change, and it holds for 1.5 s. It is measured from the start of the navigation, in the page itself.
//
// Screens that are over 2 s today have a temporary allowance in tools/v2/speed-budget.json, at today's number plus a
// margin, and each gets its own fix PR. Allowances only go: once a screen is within 2 s the check fails until its
// allowance is deleted, so it can't slip back.
//
// Run against a launcher started with JOBGUARD_V2_WEB=production:
//   V2_TEST_ORIGIN=http://127.0.0.1:3400 V2_TEST_LOOPBACK=1 node --test tools/v2/speed.browser.test.mjs
// SPEED_REPORT=<file> also writes the measured numbers as JSON.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { launchV2Browser, signInOnce, v2Context } from "./test/browser-session.mjs";

/** The limit from the packet: usable within 2 seconds on a mid-range phone on 4G. */
export const LIMIT_MS = 2_000;
/** Layout shift after the screen first shows. 0.1 is the Core Web Vitals "good" line. */
export const SHIFT_LIMIT = 0.1;

/**
 * A mid-range phone on 4G, as Lighthouse's mobile preset: 150 ms round trip, 1.6 Mbps down, 750 kbps up, and the
 * processor slowed 4x. Applied through the Chrome DevTools Protocol, so it covers every request the page makes.
 */
export const PHONE_4G = { latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8, cpuSlowdown: 4 };

/**
 * Each screen counts as having content only once its own marker is on the page, a part that renders from the job's
 * real data (the frame's words and the job's caption alone don't count). `money: true` also needs a £ figure in it.
 */
export const SCREENS = [
  { name: "Today", path: () => "/today", ready: { selector: '[data-testid="designed-today"]' } },
  { name: "Job overview", path: jobs => `/jobs/${jobs.seeded}/overview`, ready: { selector: ".photo-card" } },
  { name: "Work", path: jobs => `/jobs/${jobs.seeded}/work`, ready: { selector: '#work-plan [data-testid="task-line"]' } },
  { name: "Money", path: jobs => `/jobs/${jobs.seeded}/money`, ready: { selector: 'section[aria-label="Job money position"]' } },
  // The price check ("Check my draft") on a fresh draft made in before(): usable once its running total shows.
  { name: "Check my draft", path: jobs => `/jobs/${jobs.draft}/review`, ready: { selector: '[data-testid="running-total"]', money: true } },
  // The quote, priced and ready to preview, on a second job taken to "Price the work" in before().
  { name: "Quote preview", path: jobs => `/jobs/${jobs.quote}/work#quote`, ready: { selector: '.quote-editor[data-quote-ready="true"] [data-testid="quote-net"]' } },
];

/** Two typed lines, enough for a draft with a running total and a quote with figures. Fictional. */
const TYPED_JOB = ["JOB: CW-30 speed practice", "ITEM: Paint the hall walls | £320.00", "ITEM: Replace the skirting | £180.00"].join("\n");

/** Makes a fresh draft from typed lines, at full speed, and returns its id. */
async function makeDraft(page, origin) {
  await page.goto(`${origin}/jobs/new`, { timeout: 120_000 });
  await page.getByLabel("Work details").fill(TYPED_JOB);
  await page.getByRole("button", { name: "Make my draft", exact: true }).click();
  await page.getByRole("button", { name: "Check and edit my draft", exact: true }).click({ timeout: 120_000 });
  await page.waitForURL(url => /\/jobs\/[0-9a-f-]{36}/u.test(url.pathname), { timeout: 120_000 });
  return new URL(page.url()).pathname.split("/")[2];
}

/** Takes a draft to a priced quote (customer and site, lines accepted, scope confirmed, Price the work). */
async function makeQuote(page, origin) {
  const jobId = await makeDraft(page, origin);
  const slow = { timeout: 120_000 };
  const click = async name => { const button = page.getByRole("button", { name, exact: true }); await button.waitFor(slow); await button.click(slow); };
  await page.goto(`${origin}/jobs/${jobId}/work`, slow);
  await page.getByLabel("Customer name", { exact: true }).fill("CW-30 Practice Customer", slow);
  await page.getByLabel("Premises address", { exact: true }).fill("14 Fictional Lane");
  await page.getByLabel("Town", { exact: true }).fill("Sampleford");
  await page.getByLabel("UK postcode", { exact: true }).fill("ZY1 0AA");
  await click("Save customer and site");
  await page.getByTestId("party-customer").waitFor(slow);
  for (const line of ["Paint the hall walls", "Replace the skirting"]) await click(`Accept ${line}`);
  const disposal = page.getByLabel(/Answer Confirm disposal/u);
  if (await disposal.count()) await disposal.fill("Builder removes fictional waste");
  await click("Confirm scope");
  await click("Price the work");
  await page.locator('.quote-editor[data-quote-ready="true"]').waitFor(slow);
  return jobId;
}

/**
 * Runs in the page from its first moment: watches whether the screen is ready (main area with words, no placeholder,
 * no busy region, the same address) and records when it last became ready, and every layout shift after first paint.
 */
export function watchScript(ready) {
  // Layout shift is scored as Core Web Vitals does: shifts less than 1 s apart, within 5 s, form one window, and the
  // score is the worst window. Only shifts after the first paint count (what the builder sees jump).
  window.__cw30 = { readySince: null, shift: 0, window: { start: 0, last: 0, value: 0 }, firstPaint: null, state: "" };
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      if (entry.name === "first-contentful-paint") window.__cw30.firstPaint = entry.startTime;
    }
  }).observe({ type: "paint", buffered: true });
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      if (entry.hadRecentInput || window.__cw30.firstPaint === null || entry.startTime < window.__cw30.firstPaint) continue;
      const open = window.__cw30.window;
      if (open.value > 0 && entry.startTime - open.last < 1_000 && entry.startTime - open.start < 5_000) {
        open.value += entry.value;
        open.last = entry.startTime;
      } else window.__cw30.window = { start: entry.startTime, last: entry.startTime, value: entry.value };
      window.__cw30.shift = Math.max(window.__cw30.shift, window.__cw30.window.value);
    }
  }).observe({ type: "layout-shift", buffered: true });
  const check = () => {
    const main = document.querySelector("main");
    const text = main?.innerText ?? "";
    const placeholder = /This takes a moment\.|\bLoading\b[^\n]{0,60}…|Getting your jobs ready|Checking[^\n]{0,60}…/u.test(text)
      || document.querySelector("[aria-busy=true]") !== null;
    const marker = main?.querySelector(ready.selector);
    const content = !!marker && (marker.innerText ?? "").trim().length > 0 && (!ready.money || /£\s?\d/u.test(marker.innerText));
    // An error screen ("Your jobs did not load") is not usable, however fast it shows.
    const failed = !!main?.querySelector('[role="alert"]') && /did not load|could not (load|open)|couldn.t (load|open)/iu.test(text);
    const ready_ = content && !placeholder && !failed;
    const state = `${location.pathname}|${ready_}`;
    if (state !== window.__cw30.state) {
      window.__cw30.state = state;
      window.__cw30.readySince = ready_ ? performance.now() : null;
    }
  };
  const loop = () => { check(); setTimeout(loop, 25); };
  loop();
}

/**
 * A measured screen against its limits: the problems to report, empty when it passes. `allowance` is the screen's
 * temporary line from speed-budget.json ({ ms, shift }), which can only raise a limit, never lower it.
 */
export function judge(name, measured, allowance = {}) {
  const limit = Math.max(LIMIT_MS, allowance.ms ?? 0), shiftLimit = Math.max(SHIFT_LIMIT, allowance.shift ?? 0);
  const problems = [];
  if (measured.usableMs > limit) problems.push(`${name}: usable after ${measured.usableMs} ms (limit ${limit} ms)`);
  if (measured.shift > shiftLimit) problems.push(`${name}: the page jumps after it shows (layout shift ${measured.shift.toFixed(3)}, limit ${shiftLimit})`);
  return problems;
}

/** An allowance that is no longer needed must go, so a fixed screen can't slip back. */
export function staleAllowance(name, measured, allowance = {}) {
  const stale = [];
  if (allowance.ms !== undefined && measured.usableMs <= LIMIT_MS) stale.push(`${name}: now usable in ${measured.usableMs} ms; delete its "ms" allowance from speed-budget.json`);
  if (allowance.shift !== undefined && measured.shift <= SHIFT_LIMIT) stale.push(`${name}: layout shift is now ${measured.shift}; delete its "shift" allowance from speed-budget.json`);
  return stale;
}

const budget = JSON.parse(await readFile(new URL("./speed-budget.json", import.meta.url), "utf8"));
const results = {};
let browser, session, context, jobs;
before(async () => {
  browser = await launchV2Browser();
  session = await signInOnce(browser);
  context = await v2Context(browser, session.storageState, 360);
  // Unthrottled set-up: a fresh draft for the price check and a priced quote, beside the seeded (accepted) job.
  const warm = await context.newPage();
  jobs = { seeded: session.jobId, draft: await makeDraft(warm, session.origin), quote: await makeQuote(warm, session.origin) };
  // Warm the server once per screen, so the first measured screen doesn't pay a cold database or cache.
  for (const screen of SCREENS) await warm.goto(`${session.origin}${screen.path(jobs)}`, { timeout: 120_000 }).catch(() => undefined);
  await warm.close();
});
after(async () => {
  if (process.env.SPEED_REPORT) await writeFile(process.env.SPEED_REPORT, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`CW-30 speed (ms usable, layout shift): ${JSON.stringify(results)}`);
  await context?.close();
  await browser?.close();
});

/** Opens one screen on the throttled phone and returns when it became usable and how much it jumped. */
async function measure(screen) {
  const page = await context.newPage();
  try {
    await page.addInitScript(watchScript, screen.ready);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: PHONE_4G.latency,
      downloadThroughput: PHONE_4G.downloadThroughput, uploadThroughput: PHONE_4G.uploadThroughput });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: PHONE_4G.cpuSlowdown });
    await page.goto(`${session.origin}${screen.path(jobs)}`, { waitUntil: "commit", timeout: 90_000 });
    const deadline = Date.now() + 120_000;
    for (;;) {
      const state = await page.evaluate(() => window.__cw30 && { readySince: window.__cw30.readySince, now: performance.now(), shift: window.__cw30.shift })
        .catch(() => null);
      if (state?.readySince !== null && state?.readySince !== undefined && state.now - state.readySince >= 1_500) {
        return { usableMs: Math.round(state.readySince), shift: Math.round(state.shift * 1000) / 1000 };
      }
      assert.ok(Date.now() < deadline, `${screen.name} was not usable within 2 minutes`);
      await page.waitForTimeout(100);
    }
  } finally {
    await page.close();
  }
}

for (const screen of SCREENS) {
  test(`CW-30 ${screen.name} is usable within ${LIMIT_MS / 1000} s on a 4G mid-range phone, without jumping`, { timeout: 300_000 }, async () => {
    // The best of two loads: one slow load on a shared CI runner is noise, two are a real problem.
    const first = await measure(screen);
    // Both figures come from the same load: the first if it passes, else the better of the two (faster to usable).
    const second = first.usableMs <= LIMIT_MS && first.shift <= SHIFT_LIMIT ? null : await measure(screen);
    const best = second && second.usableMs < first.usableMs ? second : first;
    results[screen.name] = best;
    const allowance = budget.allowances[screen.name];
    assert.deepEqual(judge(screen.name, best, allowance), []);
    assert.deepEqual(staleAllowance(screen.name, best, allowance), []);
  });
}
