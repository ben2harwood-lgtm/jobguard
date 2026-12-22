// CW-23: "Suggest days" on the plan, on the checked V2 server (real database), at 360px.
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

// A Tuesday at least a week ahead, so the start is never in the past.
function tuesdayAhead() {
  const day = new Date(Date.now() + 7 * 86_400_000);
  while (day.getUTCDay() !== 2) day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

test("CW-23 Suggest days fills every task's day in one tap at 360px", { timeout: 600_000 }, async () => {
  const context = await v2Context(browser, storageState, 360);
  try {
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(120_000); // next dev compiles each page on first use
    await page.goto(`${origin}/jobs/${jobId}/work`);
    const plan = page.locator("#work-plan");
    await expect(plan.locator("article h3").first()).toBeVisible({ timeout: 120_000 });
    const form = plan.getByTestId("suggest-days");
    // The seeded plan may already have days: clear the first task's day so there is something to suggest.
    if (!(await form.isVisible())) {
      await plan.getByRole("button", { name: /^Edit task /u }).first().click();
      await plan.getByLabel("Day").fill("");
      await plan.getByRole("button", { name: "Save task" }).click();
      await expect(plan.getByRole("status").filter({ hasText: "Task saved." })).toBeVisible({ timeout: 60_000 });
    }
    await expect(form).toBeVisible({ timeout: 30_000 });
    await expect(plan.getByText("Day to set").first()).toBeVisible();
    const button = form.getByRole("button", { name: "Suggest days" });
    assert.ok((await button.boundingBox()).height >= 48, "Suggest days is a 48px tap target");
    const start = tuesdayAhead();
    await form.getByLabel("Start on").fill(start);
    await button.click();
    await expect(plan.getByRole("status").filter({ hasText: /suggested day\. Change any day with Edit task\. Nothing was sent\./u }))
      .toBeVisible({ timeout: 60_000 });
    await expect(form).toBeHidden();
    await expect(plan.getByText("Day to set")).toHaveCount(0);
    assert.ok(await page.locator("#main").evaluate(element => element.scrollWidth <= element.clientWidth), "no sideways scroll at 360px");
    if (process.env.V2_TEST_SCREENSHOTS) {
      await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
      await plan.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, "cw23-plan-360.png") });
    }
    // The days are saved: a fresh read shows no task without a day, and no offer to suggest again.
    await page.reload();
    await expect(plan.locator("article h3").first()).toBeVisible({ timeout: 120_000 });
    await expect(plan.getByText("Day to set")).toHaveCount(0);
    await expect(form).toBeHidden();
  } finally {
    await context.close();
  }
});
