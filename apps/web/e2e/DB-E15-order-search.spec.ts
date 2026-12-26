import { expect, test } from "@playwright/test";

// DB-E15: the register's search and pages, over a mocked API holding 120 made-up orders. The database tests prove which orders each member may read.
const uuid = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`;
const all = Array.from({ length: 120 }, (_, i) => ({ id: uuid(i + 1), reference: `WO-${String(120 - i).padStart(4, "0")}`, jobId: uuid(i + 1), jobStatus: "live",
  clientName: i % 2 ? "Fictional Homes" : "Made-up Council", status: "ordered", revision: 1, priority: "routine", issuedOn: "2026-12-01", netTotalPence: 12345 }));

test("finds an order by reference or client and pages back to the oldest", async ({ page }) => {
  await page.route("**/api/contractor/work-order-imports?*", async route => {
    const params = new URL(route.request().url()).searchParams, q = params.get("q")!, at = Number(params.get("page"));
    if (q === "slow") await new Promise(resolve => setTimeout(resolve, 1500));
    const found = all.filter(o => `${o.reference}\n${o.clientName}`.toLowerCase().includes(q.toLowerCase()));
    await route.fulfill({ json: { version: "work-order-overview.v1", environment: "synthetic_demo", realExternalActions: 0, samples: [], batches: [],
      orders: found.slice((at - 1) * 50, at * 50), register: { q, page: at, more: found.length > at * 50 } } });
  });
  await page.goto("/contractor/work-orders");
  const rows = page.getByTestId("orders-table").locator("tbody tr"), search = page.getByRole("searchbox", { name: "Find an order by reference or client" });
  await expect(rows).toHaveCount(50);
  await expect(page.getByRole("button", { name: "Newer orders" })).toBeDisabled();
  await page.getByRole("button", { name: "Older orders" }).click();
  await expect(page.getByTestId("register-page")).toHaveText("Page 2");
  await expect(page.getByRole("heading", { name: "Orders", exact: true })).toBeFocused();
  await page.getByRole("button", { name: "Older orders" }).click();
  await expect(rows).toHaveCount(20); await expect(page.getByTestId("order-WO-0001")).toBeVisible();
  await expect(page.getByRole("button", { name: "Older orders" })).toBeDisabled();
  // A search starts again at its first page, and keeps itself while paging.
  await search.fill("  homes "); await search.press("Enter");
  await expect(page.getByTestId("search-status")).toHaveText("Orders matching “homes”"); await expect(rows).toHaveCount(50);
  await page.getByRole("button", { name: "Older orders" }).click(); await expect(rows).toHaveCount(10);
  await search.fill("nothing like this"); await page.getByRole("button", { name: "Search" }).click();
  await expect(page.getByTestId("search-status")).toHaveText("No orders match “nothing like this”."); await expect(page.getByTestId("orders-table")).toHaveCount(0);
  await expect(page.getByText("Import the starter orders to begin.")).toHaveCount(0);
  // A slow earlier search never replaces a later one.
  await search.fill("slow"); await search.press("Enter"); await search.fill("WO-0007"); await search.press("Enter");
  await expect(rows).toHaveCount(1); await page.waitForTimeout(1800); await expect(page.getByTestId("order-WO-0007")).toBeVisible();
  await page.getByRole("button", { name: "Show all orders" }).click(); await expect(rows).toHaveCount(50); await expect(search).toHaveValue("");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
});
