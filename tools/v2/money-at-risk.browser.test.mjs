// CW-13 and CW-40d: money at risk on the job and Today, and Job profit so far on Money, at 360px on the real database.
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

const shots = async (page, name) => {
  if (!process.env.V2_TEST_SCREENSHOTS) return;
  await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
  await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, name), fullPage: true });
};
const noSideways = page => page.locator("#main").evaluate(element => element.scrollWidth <= element.clientWidth);

test("CW-13 and CW-40d at 360px: plain money lines, each a link, and profit so far on Money", { timeout: 600_000 }, async () => {
  const context = await v2Context(browser, storageState, 360);
  try {
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(120_000); // next dev compiles each page on first use
    await page.goto(`${origin}/jobs/${jobId}/money`);
    const profit = page.getByTestId("job-profit-money");
    await expect(profit).toBeVisible({ timeout: 120_000 });
    await expect(profit).toContainText(/^Quoted £[\d,]+\.\d{2}, extras £[\d,]+\.\d{2}, spent £[\d,]+\.\d{2} so far\./u);
    await expect(profit).toContainText("All figures are before VAT.");
    // The job header's lines, if this job has any: each is a link a thumb can hit, in plain words.
    await page.waitForTimeout(5_000);
    const jobLines = page.getByTestId("money-at-risk").getByRole("link");
    const texts = await jobLines.allTextContents();
    for (const [index, text] of texts.entries()) {
      assert.match(text, /not on any invoice yet|Final account not done|not invoiced yet/u);
      assert.ok((await jobLines.nth(index).boundingBox()).height >= 44, `${text} is a 44px tap target`);
    }
    assert.ok(await noSideways(page), "no sideways scroll on Money at 360px");
    await shots(page, "cw13-money-360.png");
    // Today shows the same lines under the job's name, or nothing when there are none.
    await page.goto(`${origin}/`);
    await expect(page.getByTestId("designed-today")).toBeVisible({ timeout: 120_000 });
    await page.waitForTimeout(5_000);
    const today = page.getByTestId(`money-at-risk-${jobId}`).getByRole("link");
    assert.deepEqual(await today.allTextContents(), texts, "Today shows the job's own lines");
    if (!texts.length) await expect(page.getByTestId("money-at-risk-today")).toHaveCount(0);
    assert.ok(await noSideways(page), "no sideways scroll on Today at 360px");
    await shots(page, "cw13-today-360.png");
    console.log(`money-at-risk lines on the seeded job: ${JSON.stringify(texts)}`);
  } finally {
    await context.close();
  }
});
