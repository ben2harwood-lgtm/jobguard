// CW-30: a speed limit for the builder app. Each key screen is opened on a throttled mid-range phone (4G network,
// 4x slower processor, 360 px wide) against the local seed, served by `next start` (JOBGUARD_V2_WEB=production), as
// the pilot host serves it. The check fails when a screen is not usable within 2 seconds, or when the page jumps after
// it first shows (layout shift above 0.1, the "good" line in Google's Core Web Vitals).
//
// "Usable" is the moment the screen's main area has its content and no "Loading…" line, busy region or address change
// follows for 1.5 s. It is measured from the start of the navigation, in the page itself.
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

export const SCREENS = [
  { name: "Today", path: () => "/today" },
  { name: "Job overview", path: job => `/jobs/${job}/overview` },
  { name: "Work", path: job => `/jobs/${job}/work` },
  { name: "Money", path: job => `/jobs/${job}/money` },
  // The price check ("Check my draft"). On the seeded job (accepted) it moves on to the saved quote on Work.
  { name: "Check my draft", path: job => `/jobs/${job}/review` },
  // The quote preview, on Work. Usable once the quote section has shown.
  { name: "Quote preview", path: job => `/jobs/${job}/work`, part: "#quote" },
];

/**
 * Runs in the page from its first moment: watches whether the screen is ready (main area with words, no placeholder,
 * no busy region, the same address) and records when it last became ready, and every layout shift after first paint.
 */
export function watchScript(part) {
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
    const placeholder = /This takes a moment\.|\bLoading\b[^\n]{0,60}…|Checking you are still signed in…/u.test(text)
      || document.querySelector("[aria-busy=true]") !== null;
    const ready = !!main && text.trim().length > 0 && !placeholder && (!part || document.querySelector(part) !== null);
    const state = `${location.pathname}|${ready}`;
    if (state !== window.__cw30.state) {
      window.__cw30.state = state;
      window.__cw30.readySince = ready ? performance.now() : null;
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
let browser, session, context;
before(async () => {
  browser = await launchV2Browser();
  session = await signInOnce(browser);
  context = await v2Context(browser, session.storageState, 360);
  // Warm the server once per screen, unthrottled, so the first measured screen doesn't pay a cold database or cache.
  const warm = await context.newPage();
  for (const screen of SCREENS) await warm.goto(`${session.origin}${screen.path(session.jobId)}`, { timeout: 120_000 }).catch(() => undefined);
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
    await page.addInitScript(watchScript, screen.part ?? null);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: PHONE_4G.latency,
      downloadThroughput: PHONE_4G.downloadThroughput, uploadThroughput: PHONE_4G.uploadThroughput });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: PHONE_4G.cpuSlowdown });
    await page.goto(`${session.origin}${screen.path(session.jobId)}`, { waitUntil: "commit", timeout: 90_000 });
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
    const measured = first.usableMs <= LIMIT_MS && first.shift <= SHIFT_LIMIT ? first : await measure(screen);
    const best = { usableMs: Math.min(first.usableMs, measured.usableMs), shift: Math.min(first.shift, measured.shift) };
    results[screen.name] = best;
    const allowance = budget.allowances[screen.name];
    assert.deepEqual(judge(screen.name, best, allowance), []);
    assert.deepEqual(staleAllowance(screen.name, best, allowance), []);
  });
}
