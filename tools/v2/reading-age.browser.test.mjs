// CW-20: the reading age of the builder app's own words. On the key builder screens of the seeded practice job, at
// 360 px, this reads what the builder sees: headings, buttons and links shown as buttons, and the help lines under
// headings and in cards. It scores them with tools/v2/reading-age.mjs and fails when a screen reads above age 9, or above its
// recorded ceiling in tools/v2/reading-age-baseline.json for the few screens that were already over when this was added.
// Trade and legal terms are left out through tools/v2/reading-age-allow.json (one reason each). The job's own text
// (the customer's name, the builder's spoken notes, quote line descriptions) is the builder's, not the app's, and is
// not scored: only headings, buttons and help lines are.
//
// Run against a started V2 stack: V2_TEST_ORIGIN=http://127.0.0.1:3400 V2_TEST_LOOPBACK=1 node --test tools/v2/reading-age.browser.test.mjs
// READING_AGE_REPORT=1 prints every screen's score and its longest words, pass or fail. READING_AGE_ITEMS=1 also prints
// the lines holding those words. READING_AGE_WRITE_BASELINE=1 rewrites tools/v2/reading-age-baseline.json (commit it
// with the reason; a ceiling may only go down).
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { allowListProblems, nextCeilings, readingAge, READING_AGE_LIMIT } from "./reading-age.mjs";
import { onScreen, SCREENS } from "./reading-age-screens.mjs";
import { launchV2Browser, signInOnce, v2Context } from "./test/browser-session.mjs";

const allowEntries = JSON.parse(await readFile(new URL("./reading-age-allow.json", import.meta.url), "utf8"));
const allow = allowEntries.map(entry => entry.word);
const report = process.env.READING_AGE_REPORT === "1";
const baselineFile = new URL("./reading-age-baseline.json", import.meta.url);
const writeBaseline = process.env.READING_AGE_WRITE_BASELINE === "1";
// Screens already over the limit when the check was added, each with the age it may not go above (today's score,
// rounded up to the next half year). They may only go down; a screen not listed must read at age 9 or under.
const baseline = JSON.parse(await readFile(baselineFile, "utf8"));
const measured = {};

/** The highest age a screen may read at: the limit, or its recorded ceiling if it was already over. */
export function ceilingFor(name, recorded = baseline) {
  return Math.max(READING_AGE_LIMIT, recorded[name] ?? 0);
}

/** Runs in the page: the shown headings, buttons and help lines inside main, each once. */
export function shownWords() {
  const main = document.querySelector("main") ?? document.body;
  const shown = element => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  // The builder's own words are not the app's: quote lines, spoken notes, the customer's details, job titles in lists.
  const theirs = "[data-reading-age=skip], textarea, input, select, option, .work-text strong, .quote-line, blockquote";
  const pick = selector => [...main.querySelectorAll(selector)]
    .filter(element => shown(element) && !element.closest(theirs) && !element.closest("details:not([open])"))
    .map(element => element.innerText.replace(/\s+/gu, " ").trim())
    // Long help paragraphs are scored too: readingAge() splits them into sentences.
    .filter(text => text.length > 0);
  const headings = pick("h1, h2, h3, h4");
  const buttons = pick("button, a.btn, [role=button]");
  const help = pick(".page-head p, .card-head p, .card-body > p, small, label > span, .hint, [role=status]");
  return [...new Set([...headings, ...buttons, ...help])];
}

const JOB_TITLE = "Occupied-home kitchen splashback and hall decorating";
let browser, session, context;
before(async () => {
  browser = await launchV2Browser();
  session = await signInOnce(browser);
  context = await v2Context(browser, session.storageState, 360);
});
after(async () => {
  if (writeBaseline && Object.keys(measured).length === SCREENS.length) {
    await writeFile(baselineFile, `${JSON.stringify(nextCeilings(baseline, measured), null, 2)}\n`);
  }
  await context?.close();
  await browser?.close();
});

/** Makes a draft job from a typed note, so there is a check screen to open, and returns its id. */
async function draftJob(page) {
  await page.goto(`${session.origin}/jobs/new`, { timeout: 90_000 });
  await page.getByLabel("Work details").fill("JOB: Reading age check\nITEM: Fit a new shelf | £80.00");
  await page.getByRole("button", { name: "Make my draft" }).click({ timeout: 60_000 });
  await page.getByRole("button", { name: "Check and edit my draft" }).click({ timeout: 60_000 });
  await page.waitForURL(url => /^\/jobs\/[0-9a-f-]{36}\/review$/u.test(url.pathname), { timeout: 90_000 });
  return new URL(page.url()).pathname.split("/")[2];
}

/** Waits until the screen stops changing and shows no "Loading…" placeholder (as CW-18a's settle does). */
async function settle(page, { timeout = 180_000, quiet = 2_000, every = 250 } = {}) {
  const deadline = Date.now() + timeout;
  let last = "", since = Date.now();
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const text = document.querySelector("main")?.innerText ?? "";
      const placeholder = text.match(/This takes a moment\.|\bLoading\b[^\n]{0,60}…/u)?.[0] ?? (document.querySelector("[aria-busy=true]") ? "aria-busy" : "");
      return `${location.pathname}${location.hash}|${placeholder}|${text.length}`;
    }).catch(() => "navigating|navigating|0");
    if (state !== last) { last = state; since = Date.now(); }
    else if (state.split("|")[1] === "" && Date.now() - since >= quiet) return;
    await page.waitForTimeout(every);
  }
  throw new Error(`The screen did not settle within ${timeout / 1000} s (last state ${last})`);
}

test("CW-20 every allow-listed word has a reason", () => {
  assert.deepEqual(allowListProblems(allowEntries), []);
});

for (const screen of SCREENS) {
  test(`CW-20 ${screen.name} reads at age ${READING_AGE_LIMIT} or under`, { timeout: 300_000 }, async () => {
    const page = await context.newPage();
    try {
      const job = screen.draft ? await draftJob(page) : session.jobId;
      await page.goto(`${session.origin}${screen.path(job)}`, { timeout: 90_000 });
      await page.getByRole("main").first().waitFor({ timeout: 60_000 });
      await settle(page);
      // A sign-in page or an error screen would read easily and pass for the wrong reason: be on the screen asked for.
      const pathname = new URL(page.url()).pathname;
      assert.ok(onScreen(screen, job, pathname), `${screen.name} ended on ${pathname}, not ${screen.path(job)}`);
      // A whole-screen error (no page heading) is not the screen. A section that failed to load is left to the other
      // checks: its words are still scored.
      assert.ok(await page.locator("main .page-head h2, main h1").first().isVisible(), `${screen.name} shows no page heading`);
      // The seeded job's title is the builder's words, wherever the app shows it.
      const items = (await page.evaluate(shownWords)).map(item => item.split(session.jobTitle ?? JOB_TITLE).join(" ").trim()).filter(Boolean);
      assert.ok(items.length >= 3, `${screen.name} showed only ${items.length} headings, buttons or help lines: the scan read the wrong page`);
      const score = readingAge(items, allow);
      if (process.env.READING_AGE_ITEMS === "1") console.log(items.filter(item => score.hardWords.some(word => item.toLowerCase().includes(word))).map(item => `    - ${item}`).join("\n"));
      if (report) console.log(`${screen.name}: age ${score.age} (${score.words} words, ${score.sentences} lines); long words: ${score.hardWords.slice(0, 15).join(", ")}`);
      measured[screen.name] = score.age;
      if (writeBaseline) return;
      const ceiling = ceilingFor(screen.name);
      assert.ok(score.age <= ceiling, `${screen.name} (${new URL(page.url()).pathname}) reads at age ${score.age}, over ${ceiling}. ` +
        `Longest words: ${score.hardWords.slice(0, 12).join(", ")}. Use shorter words, or add a trade or legal term to tools/v2/reading-age-allow.json with a reason.`);
      if (Object.hasOwn(baseline, screen.name) && score.age <= ceiling - 0.5) console.log(`${screen.name} now reads at age ${score.age}: lower its ceiling in tools/v2/reading-age-baseline.json.`);
    } finally {
      await page.close();
    }
  });
}
