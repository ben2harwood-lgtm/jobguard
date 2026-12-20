// CW-33: Today's one gentle prompt at 360px, on the checked V2 server. The browser's clock is fixed to the moments the
// prompts are for (Friday 15:30 and a weekday 18:30, London time). The signed-in practice job is shown to Today as a job
// on site (its status in the jobs list is the only thing changed); the Friday update and diary reads are the server's own.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce, v2Context } from "./test/browser-session.mjs";

let origin, browser, storageState, jobId;
before(async () => {
  browser = await launchV2Browser();
  ({ origin, storageState, jobId } = await signInOnce(browser));
});
after(async () => browser?.close());

// 18 Dec 2026 is a Friday; December is GMT, so London time equals UTC.
const FRIDAY_1530 = new Date("2026-12-18T15:30:00Z");
const MONDAY_1830 = new Date("2026-12-14T18:30:00Z");
const MONDAY_1200 = new Date("2026-12-14T12:00:00Z");

async function todayAt(context, at) {
  const page = await context.newPage();
  page.setDefaultNavigationTimeout(120_000); // next dev compiles each page on first use
  await page.clock.setFixedTime(at);
  await page.route(url => url.pathname === "/api/jobs", async route => {
    const response = await route.fetch();
    const body = await response.json();
    body.jobs = body.jobs.map(job => job.id === jobId ? { ...job, status: "live" } : job);
    await route.fulfill({ response, json: body });
  });
  const reads = [];
  page.on("request", request => { if (request.url().includes("/friday-update")) reads.push(new URL(request.url()).pathname); });
  await page.goto(`${origin}/`);
  await expect(page.getByTestId("designed-today")).toBeVisible({ timeout: 120_000 });
  return { page, reads };
}

test("CW-33 at 360px: Friday prompt opens the update in one tap, Not today hides it, the switch turns it off", { timeout: 600_000 }, async () => {
  const context = await v2Context(browser, storageState, 360);
  try {
    let { page, reads } = await todayAt(context, FRIDAY_1530);
    const card = page.getByTestId("nudge-card");
    await expect(card).toBeVisible({ timeout: 60_000 });
    await expect(card).toHaveAttribute("data-kind", "friday");
    await expect(card).toContainText("This week's update is ready to check");
    await expect(card).toContainText("Nothing goes until you press Send.");
    assert.doesNotMatch(await card.innerText(), /JobGuard|[0-9a-f]{8}-[0-9a-f]{4}/u, "no product code name or ids on screen");
    assert.ok(reads.some(path => path === `/api/jobs/${jobId}/friday-update`), "the prompt reads the job's real Friday update");
    const open = page.getByTestId("nudge-open");
    const box = await open.boundingBox();
    assert.ok(box.height >= 48, `the main button is at least 48px (${box.height})`);
    assert.ok(await page.locator("#main").evaluate(element => element.scrollWidth <= element.clientWidth), "no sideways scroll");
    if (process.env.V2_TEST_SCREENSHOTS) {
      await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
      await card.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, "cw33-friday-360.png") });
    }
    // One tap from Today to this week's update.
    await open.click();
    await page.waitForURL(`${origin}/jobs/${jobId}/friday-update`);
    // Not today hides it, and it stays hidden for the rest of the day.
    await page.goto(`${origin}/`);
    await expect(card).toBeVisible({ timeout: 60_000 });
    await page.getByTestId("nudge-dismiss").click();
    await expect(card).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId("designed-today")).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(3_000);
    await expect(card).toHaveCount(0);
    await page.close();

    // The next working day at 18:30: the end-of-day check, which opens the job to add something.
    ({ page } = await todayAt(context, MONDAY_1830));
    const daily = page.getByTestId("nudge-card");
    await expect(daily).toBeVisible({ timeout: 60_000 });
    await expect(daily).toHaveAttribute("data-kind", "daily");
    await expect(daily).toContainText("Anything to add for today?");
    await expect(daily).toContainText("Nothing is sent to the customer.");
    await expect(page.getByTestId("nudge-open")).toHaveAttribute("href", `/jobs/${jobId}/work`);
    if (process.env.V2_TEST_SCREENSHOTS) {
      await daily.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, "cw33-daily-360.png") });
    }
    // Turned off in Reminders (two taps from the card), it no longer shows.
    await page.getByRole("link", { name: "Reminder settings" }).click();
    await page.waitForURL(`${origin}/reminders`);
    const toggle = page.getByRole("switch", { name: "End-of-day check" });
    await expect(toggle).toBeChecked({ timeout: 60_000 });
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await page.goto(`${origin}/`);
    await expect(page.getByTestId("designed-today")).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(3_000);
    await expect(daily).toHaveCount(0);
    await page.close();

    // Midday: no prompt at all.
    ({ page } = await todayAt(context, MONDAY_1200));
    await page.waitForTimeout(3_000);
    await expect(page.getByTestId("nudge-card")).toHaveCount(0);
  } finally { await context.close(); }
});
