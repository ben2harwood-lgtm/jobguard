import { expect, test, type Page } from "@playwright/test";
import { openFullJobIfFocused } from "./helpers/focused-review";

// CW-04: every job shows one "Next step" button above the bottom tabs. On a phone (360 px) it is visible with the
// bottom tabs still uncovered, it takes the builder to the step's section in one tap, and it hides while typing.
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

test("CW-04 one next step on a new job: visible, one tap to its section, hidden while typing", async ({ page }, info) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(String(error)));
  const jobId = await newDraftJob(page);
  const bar = page.getByRole("navigation", { name: "Next step" });
  // A new draft has no customer or site yet, so that is the next step.
  const next = bar.getByRole("link", { name: "Add customer and site →" });
  await expect(next).toBeVisible({ timeout: 30_000 });
  const box = (await next.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(48);
  if (info.project.name === "mobile-360") {
    // The bottom tabs stay fully visible: the bar sits above them, not over them.
    const tabs = await page.getByRole("navigation", { name: "Mobile navigation" }).boundingBox();
    expect(tabs).not.toBeNull();
    expect(box.y + box.height).toBeLessThanOrEqual(tabs!.y);
    expect(tabs!.y + tabs!.height).toBeLessThanOrEqual(page.viewportSize()!.height + 1);
  }
  await next.click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/work#parties-${jobId}$`, "u"));
  await expect(page.locator(`[id="parties-${jobId}"]`)).toBeInViewport();
  // Typing in any field hides the bar so it never covers the input; leaving the field brings it back.
  const field = page.locator("#captured-job-workspace input:visible, #captured-job-workspace textarea:visible").first();
  await field.focus();
  await expect(bar).toBeHidden();
  await field.blur();
  await expect(bar).toBeVisible();
  // Money shows the same step, and following it opens Work at that section.
  await page.goto(`/jobs/${jobId}/money`);
  await bar.getByRole("link", { name: "Add customer and site →" }).click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/work#parties-${jobId}$`, "u"), { timeout: 30_000 });
  await expect(page.locator(`[id="parties-${jobId}"]`)).toBeInViewport({ timeout: 30_000 });
  // Overview keeps its own "Next action" card and has no bar.
  await page.goto(`/jobs/${jobId}/overview`);
  await expect(page.getByTestId("designed-job-overview")).toBeVisible({ timeout: 30_000 });
  await expect(bar).toHaveCount(0);
  expect(errors).toEqual([]);
});
