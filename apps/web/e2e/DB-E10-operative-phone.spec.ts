import { expect, test, type Page } from "@playwright/test";

// DB-E10 operative's phone: layout and accessibility. The reads are transport fixtures; this is not evidence of
// database authorisation (ENT-3 and ENT-C4 cover that for the same two reads).
const wcag = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const id = "01960000-0000-7000-8000-000000000001";
const head = { environment: "synthetic_demo", realExternalActions: 0, truncated: false };
async function audit(page: Page, screen: string) {
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  const results = await new AxeBuilder({ page }).withTags(wcag).analyze();
  expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`), `${screen}: WCAG 2.2 AA violations`).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${screen}: no sideways scrolling`).toBe(true);
}
async function shot(page: Page, name: string) {
  if (process.env.DB_E10_SHOTS) await page.screenshot({ path: `${process.env.DB_E10_SHOTS}/${test.info().project.name}-${name}.png` });
}

test("signed out, the phone offers the operative sign-in", async ({ page }) => {
  await page.goto("/office/phone");
  await expect(page.getByRole("heading", { level: 1, name: "You're signed out." })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in", exact: true })).toHaveAttribute("href", "/sign-in/operative");
  await expect(page.getByRole("navigation", { name: "Office" })).toHaveCount(0);
  await audit(page, "phone-signed-out");
});

test("home, my extras and today's capture at phone sizes", async ({ page }) => {
  await page.route("**/api/contractor/site/jobs", route => route.fulfill({ json: { version: "site-assigned-jobs.v2", ...head, jobs: [
    { jobId: id, workOrderId: id, reference: "WO-10482", priority: "urgent", issuedOn: "2026-12-18", dueOn: "2026-12-23", openVisitId: null,
      place: { lines: ["12 Fictional Road"], town: "Practice Town", postcode: "ZZ1 1ZZ" }, orderedWork: [{ description: "Renew a window sill", quantity: "1", unit: "each" }], orderedWorkCount: 1 },
    { jobId: id.replace(/1$/u, "2"), workOrderId: id, reference: "WO-10491", priority: "routine", issuedOn: "2026-12-19", dueOn: null, openVisitId: null, place: null, orderedWork: [], orderedWorkCount: 0 }] } }));
  await page.route("**/api/contractor/site/extras", route => route.fulfill({ json: { version: "site-my-extras.v1", ...head, canRecordProceed: true, extras: [
    { extraId: id, jobId: id, orderReference: "WO-10482", description: "Replace a cracked window sill", state: "awaiting_approval", hasPhoto: true, residentConfirmed: true, quotedPence: 8600, outcome: null },
    { extraId: id.replace(/1$/u, "3"), jobId: id, orderReference: "WO-10491", description: "Second coat to the hall ceiling", state: "approved", hasPhoto: true, residentConfirmed: true, quotedPence: 4200, outcome: "approved" },
    { extraId: id.replace(/1$/u, "4"), jobId: id, orderReference: "WO-10455", description: "New trickle vent", state: "rejected", hasPhoto: true, residentConfirmed: true, quotedPence: null, outcome: "rejected" }] } }));

  await page.goto("/office/phone");
  await expect(page.getByRole("heading", { level: 1, name: "Your jobs" })).toBeVisible();
  const log = page.getByRole("link", { name: "Log an extra", exact: true });
  await expect(log).toHaveAttribute("href", "/site/extra");
  expect((await log.boundingBox())!.height).toBeGreaterThanOrEqual(56);
  await audit(page, "phone-home"); await shot(page, "home");

  await page.getByRole("link", { name: "My extras", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "My extras" })).toBeVisible();
  await expect(page.getByText("Go ahead", { exact: true })).toBeVisible();
  await expect(page.getByRole("main")).not.toContainText("£");
  await audit(page, "phone-extras"); await shot(page, "extras");

  await page.route("**/api/northside/extras", route => route.fulfill({ json: { extras: [] } }));
  await page.goto("/site/extra");
  await expect(page.getByRole("heading", { level: 1, name: "What extra did they ask for?" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "What extra did they ask for?" })).toBeVisible();
  const back = page.getByRole("link", { name: "‹ WO-10482" });
  await expect(back).toHaveAttribute("href", "/office/phone");
  const attach = page.getByRole("button", { name: "Add a photo" });
  await expect(attach).toBeVisible();
  expect((await attach.boundingBox())!.height).toBeGreaterThanOrEqual(56);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await shot(page, "capture");
});
