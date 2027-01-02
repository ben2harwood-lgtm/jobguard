// CW-32a: opens every builder page under apps/web/app/(designed) at 360 x 800 on the local seed stack and writes a table
// of what a script can measure: main buttons, their size and place, smallest text, internal ids on screen, empty and
// error states, and time until the screen is usable. A tool, not a test: it changes nothing and is not part of CI.
//
// Run against a started V2 stack:
//   V2_TEST_ORIGIN=http://127.0.0.1:3400 V2_TEST_LOOPBACK=1 node tools/v2/every-screen.mjs <report.md>
// The main button is what the app styles as primary (.btn.primary, or Today's "Say a new job"). A button styled any
// other way is not counted, so "0" means "none found this way". Every screen is opened twice and only the second load
// is timed, so that next dev's first compile is not counted.
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { launchV2Browser, signInOnce, v2Context } from "./test/browser-session.mjs";

const output = process.argv[2];
if (!output) throw new Error("Give the report file to write: node tools/v2/every-screen.mjs <report.md>");
const appDirectory = fileURLToPath(new URL("../../apps/web/app/(designed)/", import.meta.url));
const HEIGHT = 800, QUIET = 1_500;

const files = (await readdir(appDirectory, { recursive: true })).filter(file => /(^|\/)page\.tsx$/u.test(file));
const routes = files.map(file => `/${file.replace(/\/?page\.tsx$/u, "")}`).sort();

/** Waits until the screen stops changing and shows no "Loading…" placeholder. Returns when it last changed. */
async function settle(page, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  let last = "", since = Date.now();
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const text = document.querySelector("main")?.innerText ?? document.body.innerText;
      const placeholder = text.match(/This takes a moment\.|\bLoading\b[^\n]{0,60}…/u)?.[0] ?? (document.querySelector("[aria-busy=true]") ? "aria-busy" : "");
      return `${location.pathname}|${placeholder}|${text.length}`;
    }).catch(() => "navigating|navigating|0");
    if (state !== last) { last = state; since = Date.now(); }
    else if (state.split("|")[1] === "" && Date.now() - since >= QUIET) return since;
    await page.waitForTimeout(200);
  }
  throw new Error(`still loading after ${timeout / 1000} s`);
}

/** Runs in the page, at the top of the screen, before any scrolling. */
function measure() {
  const shown = element => {
    const box = element.getBoundingClientRect(), style = getComputedStyle(element);
    return box.width > 1 && box.height > 1 && style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
  };
  const primary = [...document.querySelectorAll("main .btn.primary, main .rr-say-new-job")].filter(shown);
  const first = primary[0]?.getBoundingClientRect();
  let smallest = null;
  for (const element of (document.querySelector("main") ?? document.body).querySelectorAll("*")) {
    if (element.closest("script, style, noscript, option, nextjs-portal, details:not([open]) > :not(summary)")) continue;
    if (![...element.childNodes].some(node => node.nodeType === 3 && node.textContent.trim()) || !shown(element)) continue;
    const size = parseFloat(getComputedStyle(element).fontSize);
    if (!smallest || size < smallest.size) smallest = { size, text: element.textContent.replace(/\s+/gu, " ").trim().slice(0, 30) };
  }
  const main = document.querySelector("main") ?? document.body;
  const words = document.body.innerText;
  const ids = words.match(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{16,}\b/giu) ?? [];
  const alerts = [...main.querySelectorAll("[role=alert]")].filter(shown).map(element => element.innerText.replace(/\s+/gu, " ").trim()).filter(Boolean);
  const failed = main.innerText.match(/[^\n.]*(?:could not|couldn’t|did not load|something went wrong|not found)[^\n]*/iu)?.[0];
  const empty = main.innerText.match(/(?:^|\n)(?:No [^\n]{0,60}(?:yet|action|found)[^\n]{0,40}|Nothing in [^\n]{0,60})/u)?.[0];
  return {
    buttons: primary.length,
    height: first ? Math.round(first.height) : null,
    bottomThird: first ? first.top >= innerHeight * 2 / 3 && first.bottom <= innerHeight + 1 : null,
    smallest,
    ids: [...new Set(ids)],
    error: (alerts[0] ?? failed ?? "").trim(),
    empty: (empty ?? "").trim(),
  };
}

const browser = await launchV2Browser();
const rows = [], closed = [];
try {
  const session = await signInOnce(browser);
  const context = await v2Context(browser, session.storageState, 360);
  for (const route of routes) {
    if (/^\/v2-mock/u.test(route)) { closed.push([route, "a design mock-up, not a builder screen"]); continue; }
    const path = route.replaceAll("[id]", session.jobId);
    if (path.includes("[")) { closed.push([route, "needs a value the seed does not give"]); continue; }
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 360, height: HEIGHT });
      const open = async () => {
        const response = await page.goto(`${session.origin}${path}`, { timeout: 240_000 });
        const changed = await settle(page);
        return { response, changed };
      };
      await open();
      const start = Date.now();
      const { response, changed } = await open();
      const landed = new URL(page.url()).pathname;
      if (!response?.ok()) { closed.push([route, `answered ${response?.status()}`]); continue; }
      if (landed.startsWith("/sign-in")) { closed.push([route, "sent to sign-in"]); continue; }
      rows.push({ route, moved: landed === path ? "" : landed.replaceAll(session.jobId, "[id]"), seconds: (changed - start) / 1000, ...await page.evaluate(measure) });
      process.stdout.write(`measured ${route}\n`);
    } catch (error) {
      closed.push([route, String(error.message).split("\n")[0].slice(0, 120)]);
    } finally { await page.close(); }
  }
  await context.close();
} finally { await browser.close(); }

const cell = value => String(value).replace(/\|/gu, "\\|");
const table = [
  "# CW-32a: every builder screen at 360 x 800", "",
  `Local seed stack, fixture builder, seeded accepted job. ${rows.length} screens measured, ${closed.length} not opened. Wanted: one main button, at least 48 px, in the bottom third; text 14 px or larger; no ids. Text is read inside the page only: the shared header and bottom bar are left out. Times are from next dev.`, "",
  "| Screen | Main buttons | Height (px) | In bottom third | Smallest text in the page (px) | Visible ids | Error state | Empty state | Usable after (s) |",
  "|---|---|---|---|---|---|---|---|---|",
  ...rows.map(row => `| ${[
    row.moved ? `${row.route} (moves to ${row.moved})` : row.route, row.buttons, row.height ?? "-",
    row.bottomThird === null ? "-" : row.bottomThird ? "yes" : "no",
    row.smallest ? `${row.smallest.size} ("${row.smallest.text}")` : "-",
    row.ids.length ? `${row.ids.length}: ${row.ids[0].slice(0, 12)}…` : "none",
    row.error.slice(0, 80) || "no", row.empty.slice(0, 60) || "no", row.seconds.toFixed(1),
  ].map(cell).join(" | ")} |`),
  "", "## Not opened", "",
  ...(closed.length ? closed.map(([route, why]) => `- \`${route}\`: ${why}`) : ["- none"]), "",
].join("\n");
await mkdir(dirname(output), { recursive: true });
await writeFile(output, table);
process.stdout.write(`wrote ${output}: ${rows.length} screens, ${closed.length} not opened\n`);
