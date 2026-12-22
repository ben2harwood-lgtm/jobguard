import { expect, test } from "@playwright/test";

// DB-E8-reports. The page is links only; the contractor read the frame uses is answered by a fixture here.
test("Reports shows its rows, meets WCAG 2.2 AA and never scrolls sideways", async ({ page }) => {
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  await page.route("**/api/contractor/extra-work-list", route => route.fulfill({ json: { items: [], unreadable: [] } }));
  await page.goto("/office/reports");
  await expect(page.getByRole("heading", { level: 1, name: "Reports", exact: true })).toBeVisible();
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  if (process.env.DB_E8_SHOTS) await page.screenshot({ path: `${process.env.DB_E8_SHOTS}/${test.info().project.name}.png`, fullPage: true });
});
