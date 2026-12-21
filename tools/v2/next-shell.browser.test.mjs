// DB-C1: the new dashboard shell under /next, in a real browser on the local V2 stack. Not part of CI.
//
// The launcher passes only its own settings to the servers, so to run it, start the stack from a local copy of
// tools/v2/start.mjs that also passes JOBGUARD_NEW_DASHBOARD (never committed), then:
//   switch on:  V2_TEST_ORIGIN=http://127.0.0.1:3400 V2_TEST_LOOPBACK=1 node --test tools/v2/next-shell.browser.test.mjs
//   switch off (any normal stack): the same with V2_TEST_NEW_DASHBOARD=off
// V2_TEST_SCREENSHOTS=<dir> saves 360, 390 and 1280 px pictures.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import AxeBuilder from "../../apps/web/node_modules/@axe-core/playwright/dist/index.mjs";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce, v2Context, v2Origin } from "./test/browser-session.mjs";

const off = process.env.V2_TEST_NEW_DASHBOARD === "off";
const ADDRESSES = [["/next/today", /need|all clear|first quote|couldn’t check/u], ["/next/jobs", /jobs? on\./u], ["/next/money", "Money"], ["/next/firm", "Your firm"]];
let origin, browser, storageState;
before(async () => {
  browser = await launchV2Browser();
  // With the switch off nothing needs a session: the addresses do not exist for anyone.
  if (off) origin = v2Origin();
  else ({ origin, storageState } = await signInOnce(browser));
});
after(async () => browser?.close());

test(`DB-C1 every /next address is ${off ? "404 with the switch off" : "200 with the switch on"}`, { timeout: 600_000 }, async () => {
  const context = await v2Context(browser, storageState, 360);
  try {
    for (const [address] of ADDRESSES) {
      const response = await context.request.get(`${origin}${address}`, { timeout: 180_000 });
      assert.equal(response.status(), off ? 404 : 200, address);
    }
  } finally { await context.close(); }
});

for (const width of off ? [] : [360, 390, 1280]) {
  test(`DB-C1 the shell at ${width}px: tabs, Say it, no sideways scroll, no axe violations`, { timeout: 600_000 }, async () => {
    const context = await v2Context(browser, storageState, width);
    try {
      const page = await context.newPage();
      for (const [address, heading] of ADDRESSES) {
        await page.goto(`${origin}${address}`, { timeout: 180_000 });
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(heading, { timeout: 90_000 });
        // One yellow thing only: with a yellow button on the page, the round Say it is dark.
        if (width < 700) {
          const own = await page.locator("main [class*=press]").count();
          const round = await page.getByTestId("next-say-it").evaluate(node => getComputedStyle(node).backgroundColor);
          assert.equal(round, own ? "rgb(21, 24, 25)" : "rgb(255, 198, 41)", `${address}: ${own} yellow buttons`);
        }
        const tabs = page.getByRole("navigation", { name: "Main" }).filter({ visible: true });
        await expect(tabs).toHaveCount(1);
        await expect(tabs.getByRole("link")).toHaveText(["Today", "Jobs", "Money"]);
        const say = page.getByRole("link", { name: "Say it" }).filter({ visible: true });
        await expect(say).toHaveCount(1);
        await expect(say).toHaveAttribute("href", "/jobs/new");
        // Only the inner page has a way back, and only one copy of it shows at any width.
        await expect(page.getByRole("link", { name: /Today$/u, exact: false }).filter({ hasText: "‹" }).filter({ visible: true })).toHaveCount(address === "/next/firm" ? 1 : 0);
        const box = await say.boundingBox();
        assert.ok(box.height >= 44, `Say it is ${box.height}px high`);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${address} scrolls sideways`);
        const { violations } = await new AxeBuilder({ page }).include("#main").include("header").analyze();
        assert.deepEqual(violations.map(v => `${v.id}: ${v.nodes.map(n => n.target).join(", ")}`), [], address);
        if (process.env.V2_TEST_SCREENSHOTS) {
          await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
          await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, `${address.split("/").pop()}-${width}.png`) });
        }
      }
      await page.getByRole("button", { name: "Find anything" }).click();
      await expect(page.getByRole("dialog", { name: /Search|Find/u })).toBeVisible({ timeout: 30_000 });
      await page.keyboard.press("Escape");
      // The last address is Your firm: its Messages row opens the same panel as today's screens.
      await page.getByRole("button", { name: /^Sent messages/u }).click();
      await expect(page.getByRole("dialog", { name: /messages/iu })).toBeVisible({ timeout: 30_000 });
      await page.keyboard.press("Escape");
      // Switch firm opens today's own panel, with the current firm pressed. Choosing reloads this address.
      await page.getByRole("button", { name: /^Switch firm/u }).click();
      const panel = page.getByRole("dialog", { name: /workspace/iu });
      await expect(panel.getByRole("button", { pressed: true })).toHaveCount(1, { timeout: 30_000 });
      await panel.getByRole("button", { pressed: true }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Your firm", { timeout: 90_000 });
      await expect(page).toHaveURL(`${origin}/next/firm`);
    } finally { await context.close(); }
  });
}

for (const width of off ? [] : [360, 1280]) {
  test(`DB-C4 one job at ${width}px: from the list, five stages, one next step, no axe violations`, { timeout: 600_000 }, async () => {
    const context = await v2Context(browser, storageState, width);
    try {
      const page = await context.newPage();
      await page.goto(`${origin}/next/jobs`, { timeout: 180_000 });
      await page.locator('main a[href^="/next/jobs/"]').first().click();
      const stages = page.locator("main [role=group] button");
      await expect(stages).toHaveText(["Quote", "Plan", "Run", "Change", "Close"], { timeout: 120_000 });
      await expect(page.locator("main [role=group] button[aria-pressed=true]")).toHaveCount(1);
      // A phone shows one stage at a time; a wide screen (DB-C10) shows all five side by side.
      if (width < 1024) {
        for (const button of await stages.all()) assert.ok((await button.boundingBox()).height >= 44);
        await stages.nth(4).click();
        await expect(page.getByRole("list", { name: "Quote" })).toBeHidden();
      } else {
        for (const name of ["Quote", "Plan", "Run", "Change", "Close"]) await expect(page.getByRole("list", { name })).toBeVisible();
        await expect(stages.first()).toBeHidden();
      }
      await expect(page.getByRole("list", { name: "Close" })).toBeVisible();
      await expect(page.locator("main [class*=press]")).toHaveCount(1);
      // The main button never covers the last row once scrolled to the end.
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const last = await page.getByRole("list", { name: "Close" }).getByRole("listitem").last().boundingBox();
      const go = await page.locator("main [class*=press]").boundingBox();
      if (width < 700) assert.ok(last.y + last.height <= go.y, "the main button covers the last row");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "scrolls sideways");
      const { violations } = await new AxeBuilder({ page }).include("#main").include("header").analyze();
      assert.deepEqual(violations.map(v => `${v.id}: ${v.nodes.map(n => n.target).join(", ")}`), []);
      if (process.env.V2_TEST_SCREENSHOTS) {
        await page.evaluate(() => window.scrollTo(0, 0));
        await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, `job-${width}.png`) });
      }
    } finally { await context.close(); }
  });
}

test("DB-C10 from 1024px Today has the job board beside it; a phone does not", { skip: off, timeout: 600_000 }, async () => {
  for (const width of [360, 1280]) {
    const context = await v2Context(browser, storageState, width);
    try {
      const page = await context.newPage();
      await page.goto(`${origin}/next/today`, { timeout: 180_000 });
      // By selector: a hidden list has no role to find on a phone.
      const board = page.locator('ul[aria-label="Your jobs"]');
      await expect(board).toBeAttached({ timeout: 120_000 });
      if (width < 1024) await expect(board).toBeHidden();
      else {
        await expect(board).toBeVisible();
        const heading = await page.getByRole("heading", { level: 1 }).boundingBox(), box = await board.boundingBox();
        assert.ok(box.x > heading.x + heading.width, "the board is not beside the heading");
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${width} scrolls sideways`);
    } finally { await context.close(); }
  }
});
