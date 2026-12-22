import { expect, test, type Page } from "@playwright/test";

// DB-E17d Materials on one job. Browser transport fixture; the command itself is covered by ENT-8a-prompt-sources.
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

test("add a stores record, then check it against the order", async ({ page }) => {
  const sent: Record<string, string>[] = [];
  await page.route("**/api/contractor/jobs/j/possible-extras/*", route => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ json: route.request().url().endsWith("/evaluate") ? { promptIds: ["p"] } : {} });
  });
  await page.goto("/admin/contractor");
  await page.getByRole("button", { name: "Start generated contractor practice", exact: true }).click();
  await expect(page.getByTestId("contractor-revision")).toHaveText("0");
  await page.goto("/office/jobs/j/materials");
  await expect(page.getByRole("heading", { level: 1, name: "Did stores send more than the order?" })).toBeVisible();
  await check(page, "start");
  await page.getByRole("button", { name: "Add a stores record" }).click();
  for (const [label, value] of [["Work code", "FENCE-01"], ["Unit, as on the order", "m"], ["How many", "12"], ["Stores' own reference", "Note 7"], ["Line on the stores note", "1"], ["Date", "2026-12-20"]]) await page.getByLabel(label!, { exact: true }).fill(value!);
  await check(page, "form");
  await page.getByRole("button", { name: "Save the record" }).click();
  await expect(page.getByRole("status")).toContainText("Saved.");
  expect(sent[0]).toMatchObject({ version: "materials-issue.v1", workIdentity: "FENCE-01", unit: "m", quantity: "12", kind: "issue", sourceId: "Note 7", eventId: "1", occurredAtMicros: String(Date.parse("2026-12-20T00:00:00Z") * 1000) });
  await page.getByRole("button", { name: "Check against the order" }).click();
  await expect(page.getByRole("link", { name: /1 possible extra found/ })).toBeVisible();
  await check(page, "found");
});
