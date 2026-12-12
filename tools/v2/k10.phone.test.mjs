import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce, v2Origin } from "./test/browser-session.mjs";

// Run against a production build, or with devIndicators:false in the supplied test config.
assert.equal(process.env.V2_TEST_DEV_INDICATORS_OFF, "1", "Confirm production build or devIndicators:false");

test("K10 builder sees persisted costs at 360 and 1280px on the phone origin", { timeout: 120_000 }, async () => {
  const browser = await launchV2Browser();
  const origin = v2Origin();
  let context;
  try {
    const session = await signInOnce(browser);
    const job = { id: session.jobId };
    context = await browser.newContext({ ignoreHTTPSErrors: true, storageState: session.storageState });
    const page = await context.newPage();
    for (const width of [360, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`${origin}/jobs/${job.id}`);
      const expected = await page.evaluate(async id => {
        const response = await fetch(`/api/jobs/${id}/profit-so-far`, { cache: "no-store" });
        if (!response.ok) throw new Error("Profit unavailable");
        return response.json();
      }, job.id);
      const panel = page.locator("#captured-job-workspace").getByRole("region", { name: "Job profit so far" });
      await expect(panel).toContainText(expected.summary, { timeout: 30_000 });
      await expect(panel).toContainText("Costs recorded so far only.");
      await expect(panel).not.toContainText(/forecast|K10 hidden money canary/iu);
      await page.reload();
      await expect(panel).toContainText(expected.summary, { timeout: 30_000 });
      assert.ok(await panel.evaluate(element => element.scrollWidth <= element.clientWidth));
      if (process.env.V2_TEST_SCREENSHOTS) {
        await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, `v2-k10-${width}.png`), fullPage: true });
      }
    }
    const guest = await browser.newContext({ ignoreHTTPSErrors: true });
    try {
      const guestPage = await guest.newPage();
      await guestPage.goto(`${origin}/sign-in`);
      const denied = await guestPage.evaluate(async id => {
        const response = await fetch(`/api/jobs/${id}/profit-so-far`);
        return { status: response.status, body: await response.text() };
      }, job.id);
      assert.equal(denied.status, 401);
      assert.doesNotMatch(denied.body, /quoted|recordedCosts|leftInBudget/u);
    } finally { await guest.close(); }
  } finally { await context?.close(); await browser.close(); }
});
