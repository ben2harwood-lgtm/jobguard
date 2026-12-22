import { expect, test, type Page } from "@playwright/test";

// DB-E17g work orders list. Browser transport fixture only: who may read the register is decided by the existing
// read and proved by its database tests.
const wcag = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
async function audit(page: Page, screen: string) {
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  const results = await new AxeBuilder({ page }).withTags(wcag).analyze();
  expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`), `${screen}: WCAG 2.2 AA violations`).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${screen}: no sideways scrolling`).toBe(true);
}
async function shot(page: Page, name: string) {
  if (process.env.DB_E17G_SHOTS) await page.screenshot({ path: `${process.env.DB_E17G_SHOTS}/${test.info().project.name}-${name}.png`, fullPage: true });
}
const id = (n: number) => `01960000-0000-7000-8000-00000000000${n}`;
const order = (n: number, clientName: string, more: object = {}) => ({ id: id(n), jobId: id(n), jobStatus: "live", reference: `FICTIONAL-100${n}`, clientName,
  status: "ordered", revision: 1, priority: "routine", issuedOn: `2026-12-0${n}`, netTotalPence: 8640 * n, ...more });
const orders = [order(1, "Fictional Homes"), order(2, "Fictional Borough Housing Partnership", { priority: "emergency", revision: 3 }), order(3, "Fictional Homes", { status: "cancelled" })];

test("the list, a search with nothing, the next page and a failed read", async ({ page }) => {
  let fail = false;
  await page.route("**/api/contractor/extra-work-list", route => route.fulfill({ json: { items: [], unreadable: [] } })); // the frame asks what this person may see
  await page.route("**/api/contractor/work-order-imports?**", route => {
    if (fail) return route.fulfill({ status: 503, json: { code: "DATABASE_UNAVAILABLE" } });
    const url = new URL(route.request().url()), q = url.searchParams.get("q") ?? "", number = Number(url.searchParams.get("page") ?? "1");
    return route.fulfill({ json: { version: "work-order-overview.v1", environment: "synthetic_demo", realExternalActions: 0, samples: [], batches: [],
      orders: q ? [] : orders, register: { q, page: number, more: number === 1 && !q } } });
  });
  await page.goto("/office/work-orders");
  await expect(page.getByRole("heading", { level: 1, name: "Work orders" })).toBeVisible();
  const first = page.getByRole("link", { name: /FICTIONAL-1001/ });
  await expect(first).toHaveAttribute("href", `/contractor/work-orders/${id(1)}`);
  expect((await first.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(page.getByRole("search")).toHaveCount(1); // the frame's own box steps aside here
  await audit(page, "orders"); await shot(page, "orders");

  await page.getByRole("button", { name: "Older orders" }).click();
  await expect(page.getByText("Page 2", { exact: true })).toBeVisible();
  await page.getByLabel("Find an order by reference or client").fill("nobody");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.getByText("No orders match “nobody”.")).toBeVisible();
  await audit(page, "orders-none"); await shot(page, "none");
  fail = true;
  await page.getByRole("button", { name: "Show all orders" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("Your orders didn't load. Nothing has changed.");
  fail = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(first).toBeVisible();
});
