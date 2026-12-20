// CW-37: a look-and-feel guard for the builder app. The rules are written down in
// apps/web/app/(designed)/LOOK-AND-FEEL.md: one main button at the bottom (48 px or more), one card style, one type
// scale and one money format. At 360 px, on the key builder screens of the seeded practice job, this:
//   1. counts each rule break and fails when a screen has more than tools/v2/look-baseline.json allows (the counts of
//      breaks already there when the check was added; they may only go down);
//   2. takes a full-page screenshot and compares it with the same screen's last screenshot from v2/main (CI keeps
//      those in its cache), failing when it changed, unless the PR carries the look-change label.
//
// Run against a started V2 stack: V2_TEST_ORIGIN=http://127.0.0.1:3400 V2_TEST_LOOPBACK=1 node --test tools/v2/look.browser.test.mjs
// LOOK_SHOTS=<dir> writes this run's screenshots (and diff images) there. LOOK_BASELINE=<dir> compares with the
// screenshots in that directory; with no baseline (the first run, or a push to v2/main) nothing is compared.
// LOOK_CHANGE_OK=true reports changed screens without failing. LOOK_WRITE_BASELINE=1 rewrites look-baseline.json.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { launchV2Browser, signInOnce, v2Context } from "./test/browser-session.mjs";

const baselineFile = new URL("./look-baseline.json", import.meta.url);
const writeBaseline = process.env.LOOK_WRITE_BASELINE === "1";
const shotsDir = process.env.LOOK_SHOTS || null;
const compareDir = process.env.LOOK_BASELINE || null;
const changeOk = process.env.LOOK_CHANGE_OK === "true";

/** The type scale from LOOK-AND-FEEL.md, in px. */
export const TYPE_SCALE = [14, 16, 18, 20, 23, 27, 35];
/** The one money format: £, commas for thousands, two decimal places (what money() in designed-ui.tsx writes). */
export const MONEY = /^-?£-?\d{1,3}(?:,\d{3})*\.\d{2}$/u;
/** A screenshot counts as changed when more than this share of its pixels moved past the colour tolerance. */
export const CHANGED_SHARE = 0.002;

export const SCREENS = [
  { name: "Today", path: () => "/today" },
  { name: "New quote", path: () => "/jobs/new" },
  { name: "Check my draft", path: job => `/jobs/${job}/review` },
  { name: "Job overview", path: job => `/jobs/${job}/overview` },
  { name: "Work", path: job => `/jobs/${job}/work` },
  { name: "Money", path: job => `/jobs/${job}/money` },
  { name: "Friday update", path: job => `/jobs/${job}/friday-update` },
  { name: "Records", path: job => `/jobs/${job}/records` },
  { name: "More", path: () => "/more" },
];

/**
 * Reads one rendered screen in the page and returns its rule breaks, counted per rule, plus examples to print.
 * Runs in the browser.
 */
export function readRules({ typeScale, money }) {
  const moneyFormat = new RegExp(money.source, money.flags);
  const shown = element => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
  };
  const main = document.querySelector("main") ?? document.body;
  const breaks = {};
  const examples = {};
  const add = (rule, example) => { breaks[rule] = (breaks[rule] ?? 0) + 1; (examples[rule] ??= []).length < 5 && examples[rule].push(example); };

  // 1. One main button, at the bottom, 48 px or more.
  const mainButtons = [...document.querySelectorAll(".jgd .btn.primary")].filter(shown);
  for (const extra of mainButtons.slice(1)) add("more-than-one-main-button", extra.innerText.trim().slice(0, 40));
  const pageHeight = document.documentElement.scrollHeight;
  for (const button of mainButtons) {
    const box = button.getBoundingClientRect();
    if (Math.round(box.height) < 48) add("main-button-under-48px", `${button.innerText.trim().slice(0, 40)} (${Math.round(box.height)} px)`);
  }
  if (mainButtons.length === 1) {
    const button = mainButtons[0];
    const pinned = (() => { for (let at = button; at; at = at.parentElement) { const position = getComputedStyle(at).position; if (position === "fixed" || position === "sticky") return true; } return false; })();
    const top = button.getBoundingClientRect().top + window.scrollY;
    if (!pinned && top < pageHeight * 0.6) add("main-button-not-at-bottom", button.innerText.trim().slice(0, 40));
  }

  // 2. One card style: every card shares the first card's radius, border and shadow.
  const cards = [...main.querySelectorAll(".card")].filter(shown);
  const look = card => { const style = getComputedStyle(card); return `${style.borderTopLeftRadius}|${style.borderTopWidth} ${style.borderTopStyle} ${style.borderTopColor}|${style.boxShadow}`; };
  const cardLook = cards[0] ? look(cards[0]) : null;
  for (const card of cards.slice(1)) if (look(card) !== cardLook) add("other-card-style", (card.querySelector("h2,h3")?.innerText ?? card.className).slice(0, 40));

  // 3. One type scale: every element with its own visible words uses a size on the scale.
  for (const element of main.querySelectorAll("*")) {
    if (!shown(element) || ![...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim())) continue;
    const size = Math.round(parseFloat(getComputedStyle(element).fontSize) * 10) / 10;
    if (!typeScale.includes(size)) add("off-scale-text", `${size}px: ${element.textContent.trim().slice(0, 30)}`);
  }

  // 4. One money format.
  for (const amount of main.innerText.match(/-?£\s?-?\d[\d,]*(?:\.\d+)?|GBP\s?-?\d[\d,]*(?:\.\d+)?/gu) ?? []) {
    if (!moneyFormat.test(amount)) add("other-money-format", amount);
  }
  return { breaks, examples };
}

/** What is worse than the baseline. */
export function worse(found, allowed = {}) {
  return Object.entries(found).filter(([rule, count]) => count > (allowed[rule] ?? 0)).map(([rule, count]) => `${rule}: ${count} (baseline ${allowed[rule] ?? 0})`);
}

/**
 * Compares two PNG screenshots in the browser (no image library needed): the share of pixels whose colour moved by
 * more than `tolerance` on any channel. Different sizes count as fully changed. Returns a diff image too.
 */
export async function comparePngs(page, before, now, tolerance = 32) {
  return page.evaluate(async ({ a, b, tolerance }) => {
    const load = src => new Promise((resolve, reject) => { const image = new Image(); image.onload = () => resolve(image); image.onerror = reject; image.src = src; });
    const [first, second] = await Promise.all([load(a), load(b)]);
    if (first.width !== second.width || first.height !== second.height) return { share: 1, size: `${first.width}x${first.height} -> ${second.width}x${second.height}`, diff: null };
    const canvas = document.createElement("canvas");
    canvas.width = first.width; canvas.height = first.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(first, 0, 0); const one = context.getImageData(0, 0, canvas.width, canvas.height);
    context.drawImage(second, 0, 0); const two = context.getImageData(0, 0, canvas.width, canvas.height);
    const out = context.createImageData(canvas.width, canvas.height);
    let moved = 0;
    for (let at = 0; at < one.data.length; at += 4) {
      const changed = Math.max(Math.abs(one.data[at] - two.data[at]), Math.abs(one.data[at + 1] - two.data[at + 1]), Math.abs(one.data[at + 2] - two.data[at + 2])) > tolerance;
      if (changed) moved++;
      out.data[at] = changed ? 255 : two.data[at] * 0.3 + 178; out.data[at + 1] = changed ? 0 : two.data[at + 1] * 0.3 + 178;
      out.data[at + 2] = changed ? 0 : two.data[at + 2] * 0.3 + 178; out.data[at + 3] = 255;
    }
    context.putImageData(out, 0, 0);
    return { share: moved / (one.data.length / 4), size: `${canvas.width}x${canvas.height}`, diff: canvas.toDataURL("image/png") };
  }, { a: `data:image/png;base64,${before.toString("base64")}`, b: `data:image/png;base64,${now.toString("base64")}`, tolerance });
}

/** Text that changes from run to run (dates, times, years, references) is covered before the screenshot. */
async function coverChangingText(page) {
  await page.evaluate(() => {
    const changing = /\b\d{1,2}(?:st|nd|rd|th)? (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b|\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]* \d{1,2}\b|\b\d{1,2}:\d{2}\b|\b20\d\d\b|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b|\b[A-Z]{1,4}-\d{3,}\b|\b[0-9a-f]{8}\b/u;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (changing.test(node.textContent ?? "") && node.parentElement) node.parentElement.style.setProperty("visibility", "hidden", "important");
    }
    for (const input of document.querySelectorAll("input[type=date], input[type=time]")) input.style.setProperty("visibility", "hidden", "important");
  });
}

/** Waits until the screen has loaded: same address, no "Loading…" line or busy region, for two seconds. */
async function settle(page, { timeout = 180_000, quiet = 2_000 } = {}) {
  const deadline = Date.now() + timeout;
  let last = "", since = Date.now();
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const text = document.querySelector("main")?.innerText ?? "";
      const placeholder = text.match(/This takes a moment\.|\bLoading\b[^\n]{0,60}…|Getting your jobs ready/u)?.[0] ?? (document.querySelector("[aria-busy=true]") ? "aria-busy" : "");
      return `${location.pathname}|${placeholder}|${document.documentElement.scrollHeight}`;
    }).catch(() => "navigating||0");
    if (state !== last) { last = state; since = Date.now(); }
    else if (state.split("|")[1] === "" && Date.now() - since >= quiet) return;
    await page.waitForTimeout(250);
  }
  throw new Error(`The screen did not settle within ${timeout / 1000} s (last state ${last})`);
}

const baseline = writeBaseline ? {} : JSON.parse(await readFile(baselineFile, "utf8")).screens;
const results = {};
const changedScreens = [];
let browser, session, context;
before(async () => {
  if (shotsDir) await mkdir(shotsDir, { recursive: true });
  browser = await launchV2Browser();
  session = await signInOnce(browser);
  context = await v2Context(browser, session.storageState, 360);
});
after(async () => {
  if (writeBaseline && Object.keys(results).length === SCREENS.length) {
    const file = JSON.parse(await readFile(baselineFile, "utf8").catch(() => "{}"));
    await writeFile(baselineFile, `${JSON.stringify({ ...file, screens: results }, null, 2)}\n`);
  }
  if (changedScreens.length) console.log(`CW-37 screens that look different from v2/main: ${changedScreens.join(", ")}`);
  await context?.close();
  await browser?.close();
});

const fileName = name => `${name.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}.png`;

for (const screen of SCREENS) {
  test(`CW-37 ${screen.name} at 360 px keeps the look-and-feel rules and matches v2/main`, { timeout: 300_000 }, async () => {
    const page = await context.newPage();
    try {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(`${session.origin}${screen.path(session.jobId)}`, { timeout: 120_000 });
      await page.getByRole("main").first().waitFor({ timeout: 60_000 });
      await settle(page);
      const { breaks, examples } = await page.evaluate(readRules, { typeScale: TYPE_SCALE, money: { source: MONEY.source, flags: MONEY.flags } });
      results[screen.name] = Object.fromEntries(Object.entries(breaks).sort(([a], [b]) => a.localeCompare(b)));

      await coverChangingText(page);
      const shot = await page.screenshot({ fullPage: true, animations: "disabled", caret: "hide" });
      if (shotsDir) await writeFile(join(shotsDir, fileName(screen.name)), shot);
      let changed = null;
      const before = compareDir ? join(compareDir, fileName(screen.name)) : null;
      if (before && existsSync(before)) {
        const comparison = await comparePngs(page, await readFile(before), shot);
        if (comparison.share > CHANGED_SHARE) {
          changed = `${screen.name} looks different from v2/main: ${(comparison.share * 100).toFixed(2)}% of pixels changed (${comparison.size})`;
          changedScreens.push(screen.name);
          if (shotsDir && comparison.diff) await writeFile(join(shotsDir, `diff-${fileName(screen.name)}`), Buffer.from(comparison.diff.split(",")[1], "base64"));
        }
      }

      if (writeBaseline) return;
      assert.ok(Object.hasOwn(baseline, screen.name), `${screen.name} has no baseline entry; run with LOOK_WRITE_BASELINE=1`);
      const regressions = worse(results[screen.name], baseline[screen.name]);
      const where = regressions.map(line => `  ${line}: ${(examples[line.split(":")[0]] ?? []).join(" | ")}`);
      assert.deepEqual(regressions, [], `${screen.name} breaks the look-and-feel rules (apps/web/app/(designed)/LOOK-AND-FEEL.md):\n${where.join("\n")}`);
      const better = Object.entries(baseline[screen.name]).filter(([rule, count]) => (results[screen.name][rule] ?? 0) < count);
      if (better.length) console.log(`${screen.name}: fewer rule breaks than the baseline (${better.map(([rule]) => rule).join(", ")}); lower it.`);
      if (changed && !changeOk) assert.fail(`${changed}. If this is meant, add the look-change label to the PR; the diff image is in the look-screenshots artifact.`);
      if (changed) console.log(`${changed} (look-change label: allowed)`);
    } finally {
      await page.close();
    }
  });
}
