import { expect, test, type Page } from "@playwright/test";

// V2-SQ-N: from the designed New job screen, "Check and edit my draft" opens the itemised quote on its own:
// room headings and priced rows on the first screen, no other job sections, a price edit kept after save and
// reload. Runs in the mobile-360 and desktop projects.
test.setTimeout(120_000);
const words = "Three rooms. In the kitchen fit new units £2,000.00. In the bathroom tile the floor £500.00. In the hallway paint the walls £600.00";

async function signIn(page: Page) {
  expect((await page.request.post("/api/session")).ok()).toBe(true);
}

test("the draft opens the itemised quote by room, with nothing else on the screen, and a saved price is kept", async ({ page }) => {
  await signIn(page);
  await page.goto("/jobs/new");
  await page.getByLabel("Work details").fill(words);
  await page.getByRole("button", { name: "Make my draft", exact: true }).click();
  // The draft panel lists the lines under their rooms, in the review screen's order.
  const draft = page.getByTestId("draft-rooms");
  await expect(draft.getByRole("heading", { level: 3 })).toHaveText(["Kitchen", "Bathroom", "Hallway"], { timeout: 30_000 });
  await page.getByRole("button", { name: "Check and edit my draft", exact: true }).click();

  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}\/review$/u, { timeout: 30_000 });
  const heading = page.getByRole("heading", { name: "Check the work items" });
  await expect(heading).toBeVisible({ timeout: 30_000 });
  await expect(page.locator(".room-head h2")).toHaveText(["Kitchen", "Bathroom", "Hallway"]);
  // The itemised quote starts on the first screen, without scrolling past any other section.
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  const top = (await heading.boundingBox())!.y, viewport = page.viewportSize()!.height;
  expect(top).toBeLessThan(viewport);
  for (const other of ["Proof of the work", "Keep the work ready", "Customer and site", "Materials", "Purchase orders"])
    await expect(page.getByRole("heading", { name: other, exact: true })).toHaveCount(0);
  await expect(page.getByTestId("focused-review-total-top")).toContainText("Total so far £3,100.00 · incomplete");
  await expect(page.getByTestId("focused-review-total-top")).toContainText(/\d+ rows to check/u);

  // "Move to…" on an early row opens the app's bottom sheet in view (the review keeps its own styles here).
  await page.getByRole("button", { name: "Move tile the floor", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Move tile the floor" });
  await expect(sheet).toBeInViewport();
  expect(await sheet.evaluate(node => getComputedStyle(node).position)).toBe("fixed");
  await sheet.getByRole("button", { name: "Cancel", exact: true }).click();

  await page.getByLabel("Price tile the floor").fill("550");
  await expect(page.getByTestId("running-total")).toHaveText("Total so far £3,150.00 · complete");
  // Both summaries follow the edit before any save.
  for (const where of ["top", "bottom"]) await expect(page.getByTestId(`focused-review-total-${where}`)).toContainText("Total so far £3,150.00");
  // The phone touch-target rule (as walkButtonsTall): every button, plus this screen's own links and summary.
  const heights = await page.locator("[data-testid=focused-review] button:visible, [data-testid=focused-review-links] a:visible, #focused-review-words > summary").evaluateAll(controls => controls.map(control => [control.textContent?.trim(), control.getBoundingClientRect().height] as const));
  for (const [name, height] of heights) expect(height, `${name} is under 44 px`).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: `test-results/V2-SQ-N-focused-review-${test.info().project.name}.png`, fullPage: true });

  const saved = page.waitForResponse(r => r.url().endsWith("/review") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Save review" }).click();
  expect((await saved).status()).toBe(200);
  await expect(page).toHaveURL(/\/review$/u);
  await page.reload();
  await expect(page.getByLabel("Price tile the floor")).toHaveValue("550.00", { timeout: 30_000 });
  await expect(page.getByTestId("focused-review-total-top")).toContainText("Total so far £3,150.00");
  await expect(page.getByTestId("focused-review-total-bottom")).toContainText("Every row has a price");
  await expect(page.getByRole("link", { name: "Open the full job", exact: true })).toHaveAttribute("href", /\/jobs\/[0-9a-f-]{36}\/work$/u);

  // After Confirm scope, Price the work opens the quote editor with its own totals: the scope summaries go away
  // rather than show the scope review's prices beside a different quote.
  const lines = page.locator(".review-line");
  for (let i = 0; i < await lines.count(); i++) await lines.nth(i).getByRole("button", { name: /^Accept /u }).click();
  const answers = page.getByRole("textbox", { name: /^Answer /u });
  // Every row priced is not enough: the total says "incomplete" until each row is checked and each question answered.
  await expect(page.getByTestId("focused-review-total-top")).toContainText("· incomplete");
  for (let i = 0; i < await answers.count(); i++) await answers.nth(i).fill("Builder removes the waste in this practice job.");
  for (const where of ["top", "bottom"]) {
    await expect(page.getByTestId(`focused-review-total-${where}`)).toContainText("Total so far £3,150.00 · complete");
    await expect(page.getByTestId(`focused-review-total-${where}`)).not.toContainText(/to check|to answer/u);
  }
  await page.getByRole("button", { name: "Save review", exact: true }).click();
  await page.getByRole("button", { name: "Confirm scope", exact: true }).click();
  await page.getByRole("button", { name: "Price the work", exact: true }).click();
  const quote = page.locator(".quote-editor");
  await expect(quote).toHaveAttribute("data-quote-ready", "true", { timeout: 30_000 });
  const rate = quote.getByRole("textbox", { name: /^Unit rate /u }).first();
  await rate.fill("700");
  await expect(page.getByTestId("focused-review-total-top")).toHaveCount(0);
  await expect(page.getByTestId("focused-review-total-bottom")).toHaveCount(0);
  // Pricing keeps the screen focused: no practice tools, prevention checks, proof or final account.
  await expect(page.getByTestId("prevention-panel")).toHaveCount(0);
  for (const other of ["Prevention checks", "Final account", "Proof of the work", "Materials"])
    await expect(page.getByRole("heading", { name: other, exact: true })).toHaveCount(0);
});
