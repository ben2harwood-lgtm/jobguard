// CW-08: the designed check screen ("Check the work items") for a 6-line typed quote on a 360px phone. Each row shows
// what, how many, price and a tick; Trade, room, unit, wording, Merge, Split and Dismiss sit under the row's More, and
// every one of them is still there. Run against the V2 local stack:
// V2_TEST_ORIGIN=http://127.0.0.1:3400 V2_TEST_LOOPBACK=1 node --test tools/v2/price-check.browser.test.mjs
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce, v2Origin } from "./test/browser-session.mjs";

const PHONE = { width: 360, height: 740 };
const rows = [["Protect floors and furniture", "120.00"], ["Strip old wallpaper", "340.00"], ["Fill and sand walls", "180.00"],
  ["Paint walls two coats", "520.00"], ["Gloss skirting and doors", "260.00"], ["Clean up and remove waste", "90.00"]];
const slow = { timeout: 120_000 };

let browser, session;
before(async () => { browser = await launchV2Browser(); session = await signInOnce(browser, { jobTitle: null }); });
after(async () => browser?.close());

/** The visible controls on the check screen, and those inside the row cards. */
const controls = page => page.evaluate(() => {
  const root = document.querySelector("section.review");
  const shown = el => el.checkVisibility({ visibilityProperty: true });
  const all = [...root.querySelectorAll("button, input:not([type=hidden]), select, textarea, summary, a[href]")].filter(shown);
  const cards = [...root.querySelectorAll("article.review-line")];
  return { total: all.length, perRow: cards.map(card => all.filter(el => card.contains(el)).length),
    rowsHeight: cards.reduce((sum, card) => sum + card.getBoundingClientRect().height, 0), page: root.getBoundingClientRect().height,
    sideScroll: document.documentElement.scrollWidth > window.innerWidth };
});

test("CW-08: a 6-line quote's rows fit in two phone screens with four controls each, and every old action is under More", async () => {
  const context = await browser.newContext({ storageState: session.storageState, viewport: PHONE });
  try {
    const page = await context.newPage();
    await page.goto(`${v2Origin()}/jobs/new`);
    await page.getByLabel("Work details").fill(["JOB: CW-08 price check", ...rows.map(([what, price]) => `ITEM: ${what} | £${price}`)].join("\n"), slow);
    await page.getByRole("button", { name: "Make my draft", exact: true }).click(slow);
    await page.getByRole("button", { name: "Check and edit my draft", exact: true }).click(slow);
    await page.waitForURL(url => /\/jobs\/[0-9a-f-]{36}\/review$/u.test(url.pathname), slow);
    await expect(page.getByRole("heading", { name: "Check the work items", exact: true })).toBeVisible(slow);
    await expect(page.locator("article.review-line")).toHaveCount(rows.length, slow);

    const before = await controls(page);
    // What, how many, price, tick: the row's name is text; How many, Price, Accept and More are its four controls.
    assert.deepEqual(before.perRow, rows.map(() => 4), JSON.stringify(before));
    for (const [what, price] of rows) {
      const card = page.locator("article.review-line").filter({ has: page.getByRole("heading", { name: what, exact: true }) });
      await expect(card.getByRole("textbox", { name: `Quantity ${what}`, exact: true })).toBeVisible();
      await expect(card.getByRole("textbox", { name: `Price ${what}`, exact: true })).toHaveValue(price);
      await expect(card.getByRole("button", { name: `Accept ${what}`, exact: true })).toBeVisible();
      await expect(card.getByRole("button", { name: `Split ${what}`, exact: true })).toBeHidden();
    }
    // The six rows take two phone screens or fewer (the packet's 3 screens is for the whole page; see the PR).
    assert.ok(before.rowsHeight <= 2 * PHONE.height, `rows ${before.rowsHeight}px > ${2 * PHONE.height}px`);
    assert.equal(before.sideScroll, false);
    console.log(`CW-08 measure: ${before.total} controls on the page, rows ${Math.round(before.rowsHeight)}px, page ${Math.round(before.page)}px (${(before.page / PHONE.height).toFixed(2)} screens)`);

    // Nothing is removed: every old action and field is one tap away under each row's More.
    for (const [what] of rows) {
      const card = page.locator("article.review-line").filter({ has: page.getByRole("heading", { name: what, exact: true }) });
      await card.locator("details.line-more > summary").click();
      for (const name of [`Description ${what}`, `Unit ${what}`]) await expect(card.getByRole("textbox", { name, exact: true })).toBeVisible();
      await expect(card.getByRole("combobox", { name: `Trade ${what}`, exact: true })).toBeVisible();
      await expect(card.getByRole("checkbox", { name: `Select ${what} for merge`, exact: true })).toBeVisible();
      for (const name of [`Move ${what}`, `Split ${what}`, `Dismiss ${what}`]) await expect(card.getByRole("button", { name, exact: true })).toBeVisible();
    }
    assert.equal((await controls(page)).sideScroll, false);

    // The tick, and Dismiss from More, behave as before.
    const [first] = rows[0], [last] = rows.at(-1);
    await page.getByRole("button", { name: `Accept ${first}`, exact: true }).click();
    await expect(page.getByRole("button", { name: `Accept ${first}`, exact: true })).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: `Dismiss ${last}`, exact: true }).click();
    await expect(page.getByLabel(`Dismissal reason ${last}`, { exact: true })).toBeVisible();
    // Merge: ticking two rows opens "Add or combine rows" with Merge selected (2).
    await page.getByRole("checkbox", { name: `Select ${rows[1][0]} for merge`, exact: true }).check();
    await page.getByRole("checkbox", { name: `Select ${rows[2][0]} for merge`, exact: true }).check();
    await expect(page.getByRole("button", { name: "Merge selected (2)", exact: true })).toBeVisible();
    await page.screenshot({ path: process.env.CW08_SHOT ?? "/tmp/cw08-price-check.png", fullPage: true });
  } finally {
    await context.close();
  }
});
