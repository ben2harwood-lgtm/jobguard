import { expect, test, type Page } from "@playwright/test";

// DB-E4 surveyor home. Browser transport fixture only: who may see or price what is decided by the existing
// reads and proved by their database tests.
const wcag = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
async function audit(page: Page, screen: string) {
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  const results = await new AxeBuilder({ page }).withTags(wcag).analyze();
  expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`), `${screen}: WCAG 2.2 AA violations`).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${screen}: no sideways scrolling`).toBe(true);
}
const item = (n: number, description: string, nextAction: string) => ({ jobId: "j", extraId: `e${n}`, description, orderReference: `FICTIONAL-${n}`, rateCode: "FICTIONAL-A", ownerRoles: ["surveyor"], nextAction, state: "x" });
async function fixtures(page: Page, items: object[]) {
  await page.route("**/api/contractor/extra-work-list**", route => route.fulfill({ json: { items, unreadable: [] } }));
  await page.route("**/api/northside/extras", route => route.fulfill({ json: { role: "surveyor", queue: [], extras: [{ extraId: "e2", jobId: "j", note: "Practice note from site", hasPhoto: true,
    residentConfirmed: false, requestId: null, orderLines: [{ code: "FICTIONAL-A", quantity: "1" }], claim: { sorCode: "FICTIONAL-A", claimedQuantity: "2" }, orderChangedSincePrice: false }] } }));
}
async function shot(page: Page, name: string) {
  if (process.env.DB_E4_SHOTS) await page.screenshot({ path: `${process.env.DB_E4_SHOTS}/${test.info().project.name}-${name}.png`, fullPage: true });
}

test("three kinds of work, then one, by keyboard", async ({ page }) => {
  await fixtures(page, [item(1, "Replace rotten sill", "price"), item(2, "Extra panel", "decide_entitlement"), item(3, "Clear gutters", "resolve_duplicate")]);
  await page.goto("/office/surveyor");
  await expect(page.getByRole("heading", { level: 1, name: "3 extras need you." })).toBeVisible();
  await audit(page, "list"); await shot(page, "list");
  const second = page.getByRole("button", { name: /FICTIONAL-2/ });
  await second.focus(); await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 2, name: "Extra panel" })).toBeFocused();
  await expect(page.getByRole("link", { name: "Open to check" })).toHaveAttribute("href", "/approvals/extras#extra-e2");
  await audit(page, "detail"); await shot(page, "detail");
});

test("nothing waiting and failed", async ({ page }) => {
  await fixtures(page, []);
  await page.goto("/office/surveyor");
  await expect(page.getByRole("heading", { level: 1, name: "Nothing is waiting on you." })).toBeVisible();
  await audit(page, "none"); await shot(page, "none");
  await page.route("**/api/contractor/extra-work-list**", route => route.fulfill({ status: 503, json: {} }));
  await page.reload();
  // The frame keeps the menu; the home says its own read failed.
  await expect(page.getByRole("heading", { level: 1, name: "Your work didn't load." })).toBeVisible();
  await audit(page, "failed"); await shot(page, "failed");
});
