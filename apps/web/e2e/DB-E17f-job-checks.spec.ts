import { expect, test, type Page } from "@playwright/test";

// DB-E17f Office matches and the records check. Browser transport fixture; the reads are covered by ENT-8a-office-signals and m4-3-bundle-screen.
const job = "10000000-0000-4000-8000-000000000001", id = "10000000-0000-4000-8000-000000000002";

async function check(page: Page, name: string) {
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  for (const width of [360, 390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`), name).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), name).toBe(true);
    if (process.env.DB_E17F_SCREENSHOTS) await page.screenshot({ path: `${process.env.DB_E17F_SCREENSHOTS}/${name}-${width}.png`, fullPage: true });
  }
}

test("office notes that match, then whether an extra's records are all there", async ({ page }) => {
  await page.route(`**/api/contractor/jobs/${job}/office-signals*`, route => route.fulfill({ json: { items: [{ promptId: id, variationId: id, recordedAt: "2026-11-04T10:00:00Z" }], nextCursor: null } }));
  await page.route(`**/api/contractor/jobs/${job}/bundle-check*`, route => route.fulfill({ json: { version: "contractor-bundle-check.v1", reason: null, manifestDigest: "a".repeat(64), report: null,
    sections: [{ name: "approval", state: "present" }, { name: "invoice", state: "absent" }, { name: "origin", state: "present" }, { name: "proof", state: "present" }] } }));
  await page.goto("/admin/contractor");
  await page.getByRole("button", { name: "Start generated contractor practice", exact: true }).click();
  await expect(page.getByTestId("contractor-revision")).toHaveText("0");
  await page.goto(`/office/jobs/${job}/office-matches`);
  await expect(page.getByRole("heading", { level: 1, name: "One office note matches a possible extra." })).toBeVisible();
  await check(page, "matches");
  await page.route("**/api/contractor/extra-work-list", route => route.fulfill({ json: { items: [{ jobId: job, extraId: id, description: "Fictional rotten sill", orderReference: "WO-DEMO-1" }, { jobId: job, extraId: job, description: "Fictional extra socket", orderReference: "WO-DEMO-1" }], unreadable: [] } }));
  await page.route(`**/api/contractor/jobs/${job}/site-extras/${id}/evidence`, route => route.fulfill({ json: { requests: [{ requestId: id, requestRevision: 1 }] } }));
  await page.goto(`/office/jobs/${job}/order-check`);
  await expect(page.getByRole("heading", { name: "Which extra?" })).toBeVisible();
  await check(page, "which");
  await page.getByRole("button", { name: /Fictional rotten sill/ }).click();
  await page.getByRole("button", { name: "Check now" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "One thing missing from the pack." })).toBeVisible();
  await check(page, "records");
});
