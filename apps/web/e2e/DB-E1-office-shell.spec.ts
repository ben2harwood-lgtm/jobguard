import { expect, test, type Page } from "@playwright/test";

// DB-E1 office shell, against the real server and database: no transport fixtures.
const wcag = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
async function audit(page: Page, screen: string) {
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  const results = await new AxeBuilder({ page }).withTags(wcag).analyze();
  expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`), `${screen}: WCAG 2.2 AA violations`).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${screen}: no sideways scrolling`).toBe(true);
}
// The generated practice session is the owner, who may not read the extras list today, so has no Extras in the menu.
const places = ["Home", "Reports", "Setup"] as const;

test("without a contractor session the office shows no menu and no links", async ({ page }) => {
  for (const path of ["/office", "/office/extras", "/office/reports", "/office/setup"]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1, name: "You're signed out." })).toBeVisible();
    await expect(page.getByRole("link", { name: "Sign in", exact: true })).toHaveAttribute("href", "/admin/contractor");
    await expect(page.getByRole("navigation", { name: "Office" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /Work orders/ })).toHaveCount(0);
  }
  await audit(page, "office-signed-out");
  if (process.env.DB_E1_SHOTS) await page.screenshot({ path: `${process.env.DB_E1_SHOTS}/${test.info().project.name}-signed-out.png`, fullPage: true });
});

// Transport fixture: a forbidding mode can't be produced by the demo server itself.
test("a forbidden mode says no access, with nothing to press", async ({ page }) => {
  await page.route("**/api/contractor/extra-work-list", route => route.fulfill({ status: 403, json: { code: "MODE_FORBIDDEN" } }));
  await page.goto("/office");
  await expect(page.getByRole("heading", { level: 1, name: "You don't have access to this." })).toBeVisible();
  await expect(page.getByRole("main").getByRole("link")).toHaveCount(0);
  await audit(page, "office-no-access");
  if (process.env.DB_E1_SHOTS) await page.screenshot({ path: `${process.env.DB_E1_SHOTS}/${test.info().project.name}-no-access.png`, fullPage: true });
});

test("a signed-in contractor session reaches its places", async ({ page }) => {
  await page.goto("/admin/contractor");
  await page.getByRole("button", { name: "Start generated contractor practice", exact: true }).click();
  await expect(page.getByTestId("contractor-revision")).toHaveText("0");

  await page.goto("/office");
  const menu = page.getByRole("navigation", { name: "Office" });
  await expect(menu.getByRole("link", { name: "Reports", exact: true })).toBeVisible();
  await expect(menu.getByRole("link", { name: "Extras", exact: true })).toHaveCount(0);
  for (const place of places) {
    await menu.getByRole("link", { name: place, exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: place, exact: true })).toBeVisible();
    await expect(menu.getByRole("link", { name: place, exact: true })).toHaveAttribute("aria-current", "page");
    await audit(page, `office-${place}`);
    if (process.env.DB_E1_SHOTS) await page.screenshot({ path: `${process.env.DB_E1_SHOTS}/${test.info().project.name}-${place}.png`, fullPage: true });
  }
});
