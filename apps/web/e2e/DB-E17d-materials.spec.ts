import { expect, test, type Page } from "@playwright/test";

// DB-E17d Materials on one job. Browser transport fixture; the command itself is covered by ENT-8a-prompt-sources.
const id = "11111111-1111-4111-8111-111111111111";
const job = "22222222-2222-4222-8222-222222222222";
const REVISIONS = (line: object) => ({ version: "work-order-revisions.v1", environment: "synthetic_demo", realExternalActions: 0, workOrderId: id, reference: "WO-DEMO-1", jobId: job, jobStatus: "live", currentRevision: 1,
  revisions: [{ id, revision: 1, status: "ordered", issuedOn: "2026-12-01", dueOn: null, priority: "routine", netTotalPence: 1000, batchId: id, rowNumber: 2, createdAt: "2026-12-01T09:00:00Z", team: null, operativeCount: 0, diff: { fields: [], added: [], removed: [], changed: [] }, lines: [line] }] });

async function check(page: Page, name: string) {
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  for (const width of [360, 390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`), name).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), name).toBe(true);
    if (process.env.DB_E17D_SCREENSHOTS) await page.screenshot({ path: `${process.env.DB_E17D_SCREENSHOTS}/${name}-${width}.png`, fullPage: true });
  }
}

test.use({ locale: "en-GB" });

test("add a stores record, then check it against the order", async ({ page }) => {
  const sent: Record<string, string>[] = [], checks = [{ promptIds: [] }, { promptIds: ["old"], quarantinedComparisons: 1 }, { promptIds: ["p"] }];
  const line = { position: 0, scopeItemId: id, clientLineReference: null, sorCode: "FENCE-01", unit: "m", quantity: "10", ratePence: 100, netPence: 1000, origin: "client_instruction" };
  await page.route("**/api/contractor/work-order-imports", route => route.fulfill({ json: { version: "work-order-overview.v1", environment: "synthetic_demo", realExternalActions: 0, samples: [], batches: [],
    orders: [{ id, reference: "WO-DEMO-1", jobId: job, jobStatus: "live", clientName: "Fictional client", status: "ordered", revision: 1, priority: "routine", issuedOn: "2026-12-01", netTotalPence: 1000 }] } }));
  await page.route(`**/api/contractor/work-orders/${id}/revisions`, route => route.fulfill({ json: REVISIONS(line) }));
  await page.route(`**/api/contractor/jobs/${job}/possible-extras/*`, route => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ json: route.request().url().endsWith("/evaluate") ? checks.shift()! : {} });
  });
  await page.goto("/admin/contractor");
  await page.getByRole("button", { name: "Start generated contractor practice", exact: true }).click();
  await expect(page.getByTestId("contractor-revision")).toHaveText("0");
  await page.goto(`/office/jobs/${job}/materials`);
  await expect(page.getByRole("heading", { level: 1, name: "Did stores send more than the order?" })).toBeVisible();
  await check(page, "start");
  await page.getByRole("button", { name: "Add a stores record" }).click();
  await page.getByLabel("Which work?").selectOption({ label: "FENCE-01, 10 m on the order" });
  for (const [label, value] of [["How many", "12"], ["Stores' own reference", "Note 7"], ["Line on the stores note", "1"], ["Date", "2026-12-20"]]) await page.getByLabel(label!, { exact: true }).fill(value!);
  await check(page, "form");
  await page.getByRole("button", { name: "Save the record" }).click();
  await expect(page.getByRole("status")).toContainText("Saved.");
  await expect(page.getByText("Sent to the job: 12 m of FENCE-01")).toBeVisible();
  expect(sent[0]).toMatchObject({ version: "materials-issue.v1", workIdentity: "FENCE-01", unit: "m", quantity: "12", kind: "issue", sourceId: "Note 7", eventId: "1", occurredAtMicros: String(Date.parse("2026-12-20T00:00:00Z") * 1000) });
  await check(page, "added");
  const run = page.getByRole("button", { name: "Check against the order" });
  await run.click();
  await expect(page.getByRole("status")).toContainText("Nothing above the order was found.");
  await check(page, "nothing");
  await run.click();
  await expect(page.getByRole("status")).toContainText("We can");
  await check(page, "hold");
  await run.click();
  await expect(page.getByRole("link", { name: /One possible extra found/ })).toBeVisible();
  await check(page, "found");
});
