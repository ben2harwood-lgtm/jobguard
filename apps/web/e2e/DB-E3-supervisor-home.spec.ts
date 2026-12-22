import { expect, test, type Page } from "@playwright/test";

// DB-E3 supervisor home. Browser transport fixture only: who may see or approve what is decided by the existing
// reads and proved by their database tests.
const wcag = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
async function audit(page: Page, screen: string) {
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  const results = await new AxeBuilder({ page }).withTags(wcag).analyze();
  expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`), `${screen}: WCAG 2.2 AA violations`).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${screen}: no sideways scrolling`).toBe(true);
}
const extra = (n: number, description: string, pence: number) => ({ extraId: `e${n}`, jobId: "j", orderReference: `FICTIONAL-${n}`, description, note: "Practice note from site", state: "awaiting_approval",
  hasPhoto: true, residentConfirmed: n === 1, quotedPence: pence, netPence: pence, requestId: `r${n}`, nextStepIndex: 0, nextStepRole: "supervisor", linkIssued: false, outcome: null,
  orderLines: [{ code: "FICTIONAL-A", quantity: "1" }], claim: { sorCode: "FICTIONAL-A", claimedQuantity: "2" }, orderChangedSincePrice: false });
const queued = (n: number) => ({ variation_id: `e${n}`, request_id: `r${n}`, step_index: 0, overdue: n === 2, escalated: n === 2 });
async function fixtures(page: Page, count: number) {
  const all = [extra(1, "Replace rotten sill", 8640), extra(2, "Extra panel", 23560)].slice(0, count);
  await page.route("**/api/contractor/extra-work-list**", route => route.fulfill({ json: { items: [], unreadable: [] } }));
  await page.route("**/api/northside/extras", route => route.fulfill({ json: { role: "supervisor", extras: all, queue: all.map((_, i) => queued(i + 1)) } }));
}
async function shot(page: Page, name: string) {
  if (process.env.DB_E3_SHOTS) await page.screenshot({ path: `${process.env.DB_E3_SHOTS}/${test.info().project.name}-${name}.png`, fullPage: true });
}

test("the list, then one extra, by keyboard", async ({ page }) => {
  await fixtures(page, 2);
  await page.goto("/office/supervisor");
  await expect(page.getByRole("heading", { level: 1, name: "2 extras need your decision." })).toBeVisible();
  await expect(page.getByText("Worth £322.00 together.")).toBeVisible();
  const phone = page.viewportSize()!.width < 760;
  await expect(page.getByRole("heading", { level: 2, name: "Replace rotten sill" })).toBeVisible({ visible: !phone });
  await audit(page, "list"); await shot(page, "list");

  const second = page.getByRole("button", { name: /FICTIONAL-2/ });
  await second.focus(); await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 2, name: "Extra panel" })).toBeFocused();
  await expect(page.getByText("Late. The backup can decide too.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Open to approve or reject" })).toHaveAttribute("href", "/approvals/extras#extra-e2");
  await audit(page, "detail"); await shot(page, "detail");
  if (phone) {
    await page.getByRole("button", { name: "‹ 2 to decide" }).click();
    await expect(second).toBeVisible();
  }
});

test("one, none, loading and failed", async ({ page }) => {
  await fixtures(page, 1);
  await page.goto("/office/supervisor");
  await expect(page.getByRole("heading", { level: 1, name: "One extra needs your decision." })).toBeVisible();
  await shot(page, "one");
  await page.unrouteAll();

  await fixtures(page, 0);
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "Nothing is waiting on you." })).toBeVisible();
  await audit(page, "none"); await shot(page, "none");

  await page.route("**/api/northside/extras", route => route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } }));
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "Your work didn't load." })).toBeVisible();
  await audit(page, "failed"); await shot(page, "failed");

  await page.unrouteAll();
  await page.route("**/api/contractor/extra-work-list**", route => route.fulfill({ json: { items: [], unreadable: [] } }));
  await page.route("**/api/northside/extras", () => {});
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "Getting your work…" })).toBeVisible();
  await shot(page, "loading");
});

test("part loaded never says nothing is waiting", async ({ page }) => {
  await fixtures(page, 0);
  await page.route("**/api/contractor/extra-work-list?**", route => route.fulfill({ status: 503, json: {} }));
  await page.goto("/office/supervisor");
  await expect(page.getByText("Some extras couldn't be loaded, so there may be more.")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "We couldn't check everything." })).toBeVisible();
  await expect(page.getByText("Nothing is waiting on you.")).toHaveCount(0);
  await audit(page, "part"); await shot(page, "part");
});
