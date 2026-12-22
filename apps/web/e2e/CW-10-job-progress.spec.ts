import { expect, test, type Page } from "@playwright/test";
import { openFullJobIfFocused } from "./helpers/focused-review";

// CW-10: every job screen shows where the job is (Quote, Agreed, Work, Final account, Paid) and names the next step.
// A new job already has its first step under way, so the bar is never empty, and the five steps fit a 360 px phone.
async function newDraftJob(page: Page) {
  expect((await page.request.post("/api/session")).ok()).toBe(true);
  await page.goto("/jobs/new");
  await page.getByLabel("Work details").fill("Practice decorating. Protect room £200.00. Prepare walls £200.00. Paint walls £200.00.");
  await page.getByRole("button", { name: "Make my draft", exact: true }).click();
  await page.getByRole("button", { name: "Check and edit my draft", exact: true }).click();
  await openFullJobIfFocused(page);
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}\/work$/u, { timeout: 30_000 });
  return page.url().match(/\/jobs\/([0-9a-f-]{36})\/work$/u)![1]!;
}

test("CW-10 a new job shows its progress on every job screen, part-filled, with the next step named", async ({ page }, info) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(String(error)));
  const jobId = await newDraftJob(page);
  for (const tab of ["work", "overview", "money", "records"] as const) {
    if (tab !== "work") await page.goto(`/jobs/${jobId}/${tab}`);
    const progress = page.getByRole("region", { name: "Job progress" });
    await expect(progress).toBeVisible({ timeout: 30_000 });
    await expect(progress.getByRole("listitem")).toHaveCount(5);
    await expect(progress.locator('[aria-current="step"]')).toContainText("Quote");
    await expect(progress).toContainText("Next: finish the quote");
    await expect(progress).not.toContainText(/\d+\s+of\s+\d+/u);
    // Part-filled from the start: the fill runs past the first step.
    const fill = await progress.locator("ol").evaluate(element => {
      const after = getComputedStyle(element, "::after");
      return parseFloat(after.width) / element.getBoundingClientRect().width;
    });
    expect(fill).toBeGreaterThan(0.1);
    if (info.project.name === "mobile-360") {
      // All five steps fit on the phone, none cut off and no sideways scrolling.
      for (const item of await progress.getByRole("listitem").all()) {
        const box = (await item.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(360);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    }
  }
  if (info.project.name === "mobile-360") {
    await page.goto(`/jobs/${jobId}/overview`);
    await page.getByRole("region", { name: "Job progress" }).scrollIntoViewIfNeeded({ timeout: 30_000 });
    await page.screenshot({ path: info.outputPath("cw10-overview-360.png") });
  }
  expect(errors).toEqual([]);
});
