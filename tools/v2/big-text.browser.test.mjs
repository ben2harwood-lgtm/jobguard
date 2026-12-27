// CW-36a: the key builder screens at 360 px with every text size doubled, as on a phone set to large text. For each
// screen it records sideways scrolling, whether the main button is fully visible and at least 48 px high, and any text
// that is cut off, off the side of the screen or overlapping other text. It is a baseline: it fails only when a screen
// gets worse than tools/v2/big-text-baseline.json. It fixes nothing and never gates a pull request: it runs in the report-only browser
// tests job (tools/v2/browser-shards.mjs). A screen that
// should have a main button fails without one, whatever the baseline says.
//
// The app sets text in px, so doubling the root font size alone would change nothing: every element's computed font
// size (and px line height) is doubled instead.
//
// Run against a started V2 stack: V2_TEST_ORIGIN=http://127.0.0.1:3400 V2_TEST_LOOPBACK=1 node --test tools/v2/big-text.browser.test.mjs
// BIG_TEXT_REPORT=<file> also writes a markdown report. BIG_TEXT_WRITE_BASELINE=1 rewrites the baseline file
// (commit it with the reason; counts should only go down). BIG_TEXT_SCREENSHOTS=<dir> saves a picture of each screen.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { missingButton, onScreen, SCREENS } from "./big-text.mjs";
import { launchV2Browser, signInOnce, v2Context } from "./test/browser-session.mjs";

const baselineFile = new URL("./big-text-baseline.json", import.meta.url);
const writeBaseline = process.env.BIG_TEXT_WRITE_BASELINE === "1";
const baseline = writeBaseline ? {} : JSON.parse(await readFile(baselineFile, "utf8"));
const results = [];

let browser, session, context;
before(async () => {
  browser = await launchV2Browser();
  session = await signInOnce(browser);
  context = await v2Context(browser, session.storageState, 360);
});
after(async () => {
  if (writeBaseline && results.length === SCREENS.length) {
    const counts = Object.fromEntries(results.map(result => [result.name, countByKey(result.problems)]));
    await writeFile(baselineFile, `${JSON.stringify(counts, null, 2)}\n`);
  }
  if (process.env.BIG_TEXT_REPORT && results.length) {
    await mkdir(dirname(process.env.BIG_TEXT_REPORT), { recursive: true });
    await writeFile(process.env.BIG_TEXT_REPORT, report(results));
  }
  await context?.close();
  await browser?.close();
});

function countByKey(problems) {
  const counts = {};
  for (const { key } of problems) counts[key] = (counts[key] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

function report(list) {
  const cell = text => String(text).replace(/\|/gu, "\\|");
  const lines = ["# CW-36a: key screens at 360 px with text doubled", "",
    "Measured on the local seed stack. A row per problem; a screen with none says so.", "",
    "| Screen | Sideways scroll | Main button | Problem | Element |", "|---|---|---|---|---|"];
  for (const { name, sideways, button, problems } of list) {
    const rows = problems.length ? problems : [{ problem: "none", element: "" }];
    for (const { problem, element } of rows)
      lines.push(`| ${name} | ${sideways ? "yes" : "no"} | ${cell(button)} | ${cell(problem)} | ${cell(element)} |`);
  }
  return `${lines.join("\n")}\n`;
}

/** Makes a draft job from a typed note, so there is a check screen to open, and returns its id. */
async function draftJob(page) {
  await page.goto(`${session.origin}/jobs/new`, { timeout: 120_000 });
  await page.getByLabel("Work details").fill("JOB: Big text check\nITEM: Fit a new shelf | £80.00");
  await page.getByRole("button", { name: "Make my draft" }).click({ timeout: 60_000 });
  await page.getByRole("button", { name: "Check and edit my draft" }).click({ timeout: 60_000 });
  await page.waitForURL(url => /^\/jobs\/[0-9a-f-]{36}\/review$/u.test(url.pathname), { timeout: 120_000 });
  return new URL(page.url()).pathname.split("/")[2];
}

/** Waits until the screen stops changing and shows no "Loading…" placeholder. */
async function settle(page, { timeout = 180_000, quiet = 2_000, every = 250 } = {}) {
  const deadline = Date.now() + timeout;
  let last = "", since = Date.now();
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const text = document.querySelector("main")?.innerText ?? "";
      const placeholder = text.match(/This takes a moment\.|\bLoading\b[^\n]{0,60}…/u)?.[0] ?? (document.querySelector("[aria-busy=true]") ? "aria-busy" : "");
      return `${location.pathname}|${placeholder}|${text.length}`;
    }).catch(() => "navigating|navigating|0");
    if (state !== last) { last = state; since = Date.now(); }
    else if (state.split("|")[1] === "" && Date.now() - since >= quiet) return;
    await page.waitForTimeout(every);
  }
  throw new Error(`The screen did not settle within ${timeout / 1000} s (last state ${last})`);
}

/** Runs in the page. Sizes are all read first, so a child is not doubled again through its parent. */
function doubleText() {
  const elements = [document.documentElement, ...document.querySelectorAll("body, body *")]
    .filter(element => element instanceof HTMLElement || element instanceof SVGElement);
  const sizes = elements.map(element => {
    const style = getComputedStyle(element);
    return [element, parseFloat(style.fontSize), style.lineHeight.endsWith("px") ? parseFloat(style.lineHeight) : null];
  });
  for (const [element, size, line] of sizes) {
    element.style.setProperty("font-size", `${size * 2}px`, "important");
    if (line !== null) element.style.setProperty("line-height", `${line * 2}px`, "important");
  }
}

/** Runs in the page: cut-off, off-screen and overlapping text. */
function textProblems() {
  const width = document.documentElement.clientWidth;
  // A key without text, so the baseline does not change with dates or names.
  const keyOf = element => {
    const name = node => `${node.tagName.toLowerCase()}${[...node.classList].filter(c => !/__|_[A-Za-z0-9]{5}$/u.test(c)).map(c => `.${c}`).join("")}`;
    return element.parentElement ? `${name(element.parentElement)}>${name(element)}` : name(element);
  };
  const label = element => `${keyOf(element)} "${(element.textContent ?? "").replace(/\s+/gu, " ").trim().slice(0, 40)}"`;
  const pinned = element => {
    for (let node = element; node && node !== document.body; node = node.parentElement)
      if (["fixed", "sticky"].includes(getComputedStyle(node).position)) return true;
    return false;
  };
  const found = [];
  const texts = [];
  for (const element of document.querySelectorAll("body *")) {
    if (element.closest("script, style, noscript, option, nextjs-portal, details:not([open]) > :not(summary)")) continue;
    const nodes = [...element.childNodes].filter(node => node.nodeType === 3 && node.textContent.trim());
    if (!nodes.length) continue;
    const style = getComputedStyle(element);
    if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") continue;
    const rects = nodes.flatMap(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return [...range.getClientRects()];
    }).filter(rect => rect.width > 1 && rect.height > 1);
    // Text kept for screen readers only is clipped to a 1 px box on purpose.
    const box = element.getBoundingClientRect();
    if (!rects.length || (box.width <= 1 && box.height <= 1)) continue;
    let cut = false, scrolls = false;
    for (let node = element; node && node !== document.body; node = node.parentElement) {
      const overflow = getComputedStyle(node);
      if (["auto", "scroll"].includes(overflow.overflowX)) scrolls = true;
      const clipsX = ["hidden", "clip"].includes(overflow.overflowX), clipsY = ["hidden", "clip"].includes(overflow.overflowY);
      if (!clipsX && !clipsY) continue;
      const clip = node.getBoundingClientRect();
      if (rects.some(rect => (clipsX && !scrolls && (rect.right > clip.right + 1 || rect.left < clip.left - 1))
        || (clipsY && (rect.bottom > clip.bottom + 2 || rect.top < clip.top - 2)))) { cut = true; break; }
    }
    if (cut) found.push({ problem: "text cut off", key: `cut ${keyOf(element)}`, element: label(element) });
    else if (!scrolls && rects.some(rect => rect.right > width + 1 || rect.left < -1))
      found.push({ problem: "text off the side of the screen", key: `side ${keyOf(element)}`, element: label(element) });
    texts.push({ element, rects, pinned: pinned(element) });
  }
  for (let i = 0; i < texts.length; i += 1) for (let j = i + 1; j < texts.length; j += 1) {
    const a = texts[i], b = texts[j];
    // Bars pinned over scrolling content cover it by design; content under them can be scrolled into view.
    if (a.pinned !== b.pinned || a.element.contains(b.element) || b.element.contains(a.element)) continue;
    const hit = a.rects.some(r => b.rects.some(s => Math.min(r.right, s.right) - Math.max(r.left, s.left) > 3
      && Math.min(r.bottom, s.bottom) - Math.max(r.top, s.top) > 3));
    if (hit) found.push({ problem: "text overlaps other text", key: `overlap ${keyOf(a.element)} + ${keyOf(b.element)}`, element: `${label(a.element)} and ${label(b.element)}` });
  }
  return found;
}

/** The main button is the screen's primary button: visible, whole after scrolling to it, not covered, 48 px or more. */
async function mainButton(page, screen) {
  const buttons = page.locator("main .btn.primary:visible, main .rr-say-new-job:visible");
  // A screen that should have a main button fails outright without one: no baseline can record it away.
  const count = await buttons.count();
  const missing = missingButton(screen, count);
  assert.equal(missing, null, missing ?? "");
  if (!count) return { text: "no primary button", problems: [] };
  const button = buttons.first();
  await button.evaluate(element => element.scrollIntoView({ block: "center", inline: "nearest" }));
  const state = await button.evaluate(element => {
    const box = element.getBoundingClientRect();
    const inside = box.left >= -1 && box.right <= document.documentElement.clientWidth + 1 && box.top >= -1 && box.bottom <= innerHeight + 1;
    const points = [[box.left + 3, box.top + box.height / 2], [box.left + box.width / 2, box.top + 3],
      [box.right - 3, box.top + box.height / 2], [box.left + box.width / 2, box.bottom - 3]];
    const clear = points.every(([x, y]) => { const top = document.elementFromPoint(x, y); return top && (element === top || element.contains(top)); });
    return { whole: inside && clear && element.scrollWidth <= element.clientWidth + 1, height: Math.round(box.height), text: element.textContent.trim().slice(0, 40) };
  });
  const problems = [];
  if (!state.whole) problems.push({ problem: "main button not fully visible", key: "button hidden", element: `"${state.text}"` });
  if (state.height < 48) problems.push({ problem: `main button ${state.height} px high`, key: "button small", element: `"${state.text}"` });
  return { text: `${state.whole ? "fully visible" : "not fully visible"}, ${state.height} px`, problems };
}

for (const screen of SCREENS) {
  test(`CW-36a ${screen.name} is no worse with text doubled`, { timeout: 300_000 }, async () => {
    const page = await context.newPage();
    try {
      const job = screen.draft ? await draftJob(page) : session.jobId;
      const path = screen.path(job);
      await page.goto(`${session.origin}${path}`, { timeout: 120_000 });
      await page.getByRole("main").first().waitFor({ timeout: 60_000 });
      await settle(page);
      const pathname = new URL(page.url()).pathname;
      // A sign-in page or another screen could pass for the wrong reason.
      assert.ok(onScreen(screen, job, pathname), `on ${pathname}, not ${path}`);
      const heading = () => page.locator("h1").first().evaluate(element => parseFloat(getComputedStyle(element).fontSize));
      const size = await heading();
      await page.evaluate(doubleText);
      assert.equal(await heading(), size * 2, "the text was doubled");
      await page.waitForTimeout(500);
      const sideways = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) > innerWidth
        || [...document.querySelectorAll("main, main > *")].some(element => element.getBoundingClientRect().right > innerWidth + 1));
      const problems = await page.evaluate(textProblems);
      if (sideways) problems.unshift({ problem: "the page scrolls sideways", key: "sideways scroll", element: "page" });
      if (process.env.BIG_TEXT_SCREENSHOTS) {
        await mkdir(process.env.BIG_TEXT_SCREENSHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.BIG_TEXT_SCREENSHOTS, `${screen.name.toLowerCase().replace(/\s+/gu, "-")}.png`), fullPage: true });
      }
      const button = await mainButton(page, screen);
      problems.push(...button.problems);
      results.push({ name: screen.name, sideways, button: button.text, problems });
      if (writeBaseline) return;
      assert.ok(baseline[screen.name], `${screen.name} has no baseline`);
      const worse = Object.entries(countByKey(problems)).filter(([key, count]) => count > (baseline[screen.name][key] ?? 0));
      assert.deepEqual(worse.map(([key, count]) => `${key}: ${count}, was ${baseline[screen.name][key] ?? 0}`), [],
        problems.map(p => `${p.problem}: ${p.element}`).join("\n"));
    } finally { await page.close(); }
  });
}
