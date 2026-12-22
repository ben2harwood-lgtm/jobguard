import { expect, test, type Page } from "@playwright/test";

// DB-E7 Extras list and record. Browser transport fixture only: what may be read is decided by the existing
// reads and proved by their database tests.
const wcag = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
async function audit(page: Page, screen: string) {
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  const results = await new AxeBuilder({ page }).withTags(wcag).analyze();
  expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`), `${screen}: WCAG 2.2 AA violations`).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${screen}: no sideways scrolling`).toBe(true);
}
async function shot(page: Page, name: string) {
  if (process.env.DB_E7_SHOTS) await page.screenshot({ path: `${process.env.DB_E7_SHOTS}/${test.info().project.name}-${name}.png`, fullPage: true });
}
const item = (n: number, description: string, state: string, nextAction: string) => ({ jobId: "j", extraId: `e${n}`, description, orderReference: `FICTIONAL-${n}`,
  raisedAt: `2026-12-0${n}T09:00:00Z`, state, nextAction, ownerRoles: ["surveyor"], balance: null });
const record = { jobId: "j", extraId: "e1", order: { currentRevision: { reference: "FICTIONAL-1", lines: [{ rateCode: "FICTIONAL-A", quantity: "1", unit: "panel" }] } },
  origin: { description: "Replace rotten sill", raisedAt: "2026-12-01T09:00:00Z", photoEvidenceId: "p", residentConfirmationEvidenceId: "r" },
  pricing: [{ netPence: 8640, recordedAt: "2026-12-02T09:00:00Z" }], entitlement: { current: { validDecision: { outcome: "additional", decidedAt: "2026-12-02T10:00:00Z" } } },
  requests: [{ status: "pending", netPence: 8640, openedAt: "2026-12-03T09:00:00Z", outcome: null }], billing: { exportLine: null, invoiceLines: [] },
  history: [{ at: "2026-12-01T09:00:00Z", kind: "raised", detail: {} }] };
async function fixtures(page: Page) {
  await page.route("**/api/contractor/extra-work-list", route => route.fulfill({ json: { items: [item(1, "Replace rotten sill", "waiting_for_contractor_approval", "approve_or_reject"),
    item(2, "Extra panel", "waiting_for_pricing", "price")], unreadable: [] } }));
  await page.route("**/api/contractor/extra-claim-search**", route => route.fulfill({ json: { items: [], unreadable: [], truncated: false } }));
  await page.route("**/api/contractor/jobs/j/site-extras/e1/claim-record", route => route.fulfill({ json: record }));
}

test("stages, the list, one record and a search", async ({ page }) => {
  await fixtures(page);
  await page.goto("/office/extras");
  await expect(page.getByRole("link", { name: /FICTIONAL-1/ })).toBeVisible();
  await audit(page, "list"); await shot(page, "list");
  const price = page.getByRole("button", { name: /Price 1 waiting/ });
  await price.click();
  await expect(price).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("link", { name: /FICTIONAL-1/ })).toHaveCount(0);
  await price.click();

  await page.getByRole("link", { name: /FICTIONAL-1/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: "FICTIONAL-1" })).toBeVisible();
  await expect(page.getByText("Waiting for approval.")).toBeVisible();
  await page.getByText("Everything recorded").click();
  await audit(page, "record"); await shot(page, "record");

  await page.getByRole("searchbox", { name: "Find a work order or code" }).fill("NONE");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Nothing matches. Try a work order number.")).toBeVisible();
  await audit(page, "search"); await shot(page, "search");
});

test("someone who may not read the list has no Extras in the menu and no search", async ({ page }) => {
  await page.route("**/api/contractor/extra-work-list", route => route.fulfill({ status: 403, json: { code: "PERMISSION_DENIED" } }));
  await page.goto("/office");
  const menu = page.getByRole("navigation", { name: "Office" });
  await expect(menu.getByRole("link", { name: "Reports" })).toBeVisible();
  await expect(menu.getByRole("link", { name: "Extras" })).toHaveCount(0);
  await expect(page.getByRole("searchbox")).toHaveCount(0);
});
