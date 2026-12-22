import { expect, test, type Page } from "@playwright/test";
import { installContractorAgreementFixture } from "./contractor-agreement-fixture.js";

// DB-E17c "Bring in a file", against the real practice company.
test.beforeEach(async ({ page }) => { await installContractorAgreementFixture(page); });

async function check(page: Page, name: string) {
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  for (const width of [360, 390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`), name).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), name).toBe(true);
    if (process.env.DB_E17C_SCREENSHOTS) await page.screenshot({ path: `${process.env.DB_E17C_SCREENSHOTS}/${name}-${width}.png`, fullPage: true });
  }
}

test("the office brings in a file, sees why rows were refused, and can't add it twice", async ({ page }) => {
  await page.goto("/admin/contractor");
  await page.getByRole("button", { name: "Start generated contractor practice", exact: true }).click();
  await expect(page.getByTestId("contractor-revision")).toHaveText("0");
  await page.goto("/office/setup");
  await page.getByRole("link", { name: /Bring in a file/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Bring in a file" })).toBeVisible();
  await page.getByLabel(/Orders with problems/).check();
  await check(page, "choose");
  await page.getByRole("button", { name: "Bring it in", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "2 orders brought in, 5 rows to look at." })).toBeFocused();
  await check(page, "refused");
  // A file with refused rows can be tried again; a clean file brought in twice adds nothing.
  for (let time = 0; time < 2; time++) {
    await page.getByRole("button", { name: "Bring in another" }).click();
    await page.getByLabel(/Starter orders/).check();
    await page.getByRole("button", { name: "Bring it in", exact: true }).click();
    await expect(page.getByRole("button", { name: "Bring in another" })).toBeVisible();
  }
  await expect(page.getByRole("heading", { level: 1, name: "This file was already brought in." })).toBeVisible();
  await check(page, "again");
});
