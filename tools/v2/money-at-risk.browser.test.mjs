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
// The app counts days in London, so the test's dates do too.
const londonDay = offset => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" })
  .format(new Date(Date.now() + offset * 86_400_000));
const noSideways = page => page.locator("#main").evaluate(element => element.scrollWidth <= element.clientWidth);

test("CW-13 and CW-40d at 360px: plain money lines, each a link, and profit so far on Money", { timeout: 600_000 }, async () => {
  const context = await v2Context(browser, storageState, 360);
  try {
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(120_000); // next dev compiles each page on first use
    // A schedule with a deposit due on acceptance and a stage dated 4 days ago, so the job has money to sort out.
    // Saved from inside the page, as the schedule card saves it.
    await page.goto(`${origin}/jobs/${jobId}/money`);
    const created = await page.evaluate(async ({ jobId, day, later }) => {
      const path = `/api/jobs/${jobId}/payment-schedule`;
      const read = await (await fetch(path, { cache: "no-store" })).json();
      if (read.schedule) return false;
      const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        version: "payment-schedule-set.v1", commandId: crypto.randomUUID(), jobId, quoteRevisionId: read.quoteRevisionId, expectedVersion: 0,
        stages: [
          { label: "Deposit", split: { kind: "percentage", value: "30" }, trigger: { kind: "acceptance" } },
          { label: "Stage 2", split: { kind: "percentage", value: "40" }, trigger: { kind: "date", date: day } },
          { label: "Completion", split: { kind: "percentage", value: "30" }, trigger: { kind: "date", date: later } },
        ] }) });
      if (!response.ok) throw new Error(`schedule:${response.status}:${await response.text()}`);
      return true;
    }, { jobId, day: londonDay(-4), later: londonDay(300) });
    await page.reload();
    await page.goto(`${origin}/jobs/${jobId}/money`);
    const profit = page.getByTestId("job-profit-money");
    await expect(profit).toBeVisible({ timeout: 120_000 });
    await expect(profit).toContainText(/^Quoted £[\d,]+\.\d{2}, extras £[\d,]+\.\d{2}, spent £[\d,]+\.\d{2} so far\./u);
    await expect(profit).toContainText("All figures are before VAT.");
    // The job header's lines: each is a link a thumb can hit, in plain words. With the schedule this test made, the
    // deposit and the stage dated 4 days ago are due and not invoiced.
    const jobLines = page.getByTestId("money-at-risk").getByRole("link");
    if (created) await expect(jobLines.filter({ hasText: "Stage 2" })).toBeVisible({ timeout: 60_000 });
    else await page.waitForTimeout(10_000);
    const texts = await jobLines.allTextContents();
    for (const [index, text] of texts.entries()) {
      assert.match(text, /not on any invoice yet|Final account not done|not invoiced yet/u);
      assert.ok((await jobLines.nth(index).boundingBox()).height >= 44, `${text} is a 44px tap target`);
    }
    if (created) assert.ok(texts.some(text => /^Deposit \(£[\d,]+\.\d{2} ex-VAT\) is due, not invoiced yet$/u.test(text)), JSON.stringify(texts));
    if (created) assert.ok(texts.some(text => /^Stage 2 \(£[\d,]+\.\d{2} ex-VAT\) due 4 days ago, not invoiced yet$/u.test(text)), JSON.stringify(texts));
    // Each stage line's amount is the payment schedule's own figure on this Money tab, to the penny.
    const schedule = await page.locator("#payment-schedule-heading").locator("..").innerText();
    for (const text of texts.filter(line => line.includes("not invoiced yet"))) {
      const [, label, amount] = /^(.+) \(£([\d,]+\.\d{2}) ex-VAT\)/u.exec(text);
      assert.ok(schedule.includes(`${label} — £${amount.replaceAll(",", "")} ex-VAT`), `${label} £${amount} matches the schedule`);
    }
    assert.ok(await noSideways(page), "no sideways scroll on Money at 360px");
    await shots(page, "cw13-money-360.png");
    // Today shows the same lines under the job's name, or nothing when there are none.
    await page.goto(`${origin}/`);
    await expect(page.getByTestId("designed-today")).toBeVisible({ timeout: 120_000 });
    const today = page.getByTestId(`money-at-risk-${jobId}`).getByRole("link");
    await expect.poll(() => today.allTextContents(), { timeout: 60_000 }).toEqual(texts);
    if (!texts.length) await expect(page.getByTestId("money-at-risk-today")).toHaveCount(0);
    assert.ok(await noSideways(page), "no sideways scroll on Today at 360px");
    await shots(page, "cw13-today-360.png");
    console.log(`money-at-risk lines on the seeded job: ${JSON.stringify(texts)}`);
  } finally {
    await context.close();
  }
});
