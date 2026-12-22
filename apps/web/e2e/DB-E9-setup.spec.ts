import { expect, test, type Page } from "@playwright/test";

// DB-E9 Setup. Browser transport fixture only; each linked screen keeps its own check.
async function audit(page: Page, name: string) {
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`), name).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), name).toBe(true);
  if (process.env.DB_E9_SHOTS) await page.screenshot({ path: `${process.env.DB_E9_SHOTS}/${test.info().project.name}-${name}.png`, fullPage: true });
}

test("Setup, then the checks on one job", async ({ page }) => {
  await page.route("**/api/contractor/extra-work-list", route => route.fulfill({ json: { items: [], unreadable: [] } }));
  await page.route("**/api/contractor/work-order-imports", route => route.fulfill({ json: { orders: [{ id: "o", jobId: "j", reference: "FICTIONAL-1", clientName: "Fictional client" }] } }));
  await page.goto("/office/setup");
  await expect(page.getByRole("heading", { level: 1, name: "Setup", exact: true })).toBeVisible();
  await audit(page, "setup");
  await page.getByRole("link", { name: /Choose a job to check/ }).click();
  await page.getByLabel("Which job?").selectOption("j");
  await expect(page.getByRole("link", { name: /Office signals/ })).toHaveAttribute("href", "/contractor/jobs/j/office-signals");
  await audit(page, "checks");
});
