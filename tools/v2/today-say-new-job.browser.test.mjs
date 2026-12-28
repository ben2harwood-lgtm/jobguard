// CW-07: on a 360px phone, "Say a new job" is in Today's first screen and opens the new-job voice screen in one tap.
// Run against the V2 local stack: V2_TEST_ORIGIN=… node --test tools/v2/today-say-new-job.browser.test.mjs
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce, v2Origin } from "./test/browser-session.mjs";

let browser, session;
before(async () => { browser = await launchV2Browser(); session = await signInOnce(browser, { jobTitle: null }); });
after(async () => browser?.close());

test("CW-07: Say a new job is the first thing on Today at 360px and opens the voice screen in one tap", async () => {
  const context = await browser.newContext({ storageState: session.storageState, viewport: { width: 360, height: 780 } });
  try {
    const page = await context.newPage();
    await page.goto(`${v2Origin()}/today`);
    const say = page.getByTestId("say-new-job");
    await expect(say).toBeVisible({ timeout: 120_000 });
    await expect(say).toHaveText("Say a new job");
    // In the first screen, at least 48px high, and above the rest of the dashboard.
    const box = await say.boundingBox();
    assert.ok(box && box.y >= 0 && box.y + box.height <= 780, `in the first screen: ${JSON.stringify(box)}`);
    assert.ok(box.height >= 48, `at least 48px high: ${box.height}`);
    const first = await page.getByTestId("designed-today").evaluate(section => section.querySelector("button")?.dataset.testid);
    assert.equal(first, "say-new-job");
    await say.click();
    await page.waitForURL(url => url.pathname === "/jobs/new", { timeout: 120_000 });
    await expect(page.getByRole("heading", { name: "Say the job out loud", exact: true })).toBeVisible({ timeout: 120_000 });
  } finally {
    await context.close();
  }
});
