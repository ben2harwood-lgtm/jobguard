import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { DEMO_TENANT_ID } from "../../packages/db/dist/index.js";
import { chromium, expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { loopbackState } from "./test/browser-session.mjs";

// Run on a fresh HTTPS V2 stack, before the seed suite, with devIndicators:false
// (or a production build). One sign-in is reused at both widths; no new OTP per test.
const origin = process.env.V2_TEST_ORIGIN;
// Plain HTTP only on loopback with V2_TEST_LOOPBACK=1 (the CI browser jobs), as browser-session.mjs allows.
const loopbackOrigin = origin && process.env.V2_TEST_LOOPBACK === "1" && new URL(origin).protocol === "http:" && ["127.0.0.1", "localhost"].includes(new URL(origin).hostname);
assert.ok(origin && (new URL(origin).protocol === "https:" || loopbackOrigin), "V2_TEST_ORIGIN must be the phone-mode HTTPS origin, or plain HTTP on loopback");
// signInOnce copied from V2-BH1 at 3e9fad3b (not merged yet; 01-RULES rule 22).
// Uses this file's HTTPS origin and DEMO_TENANT_ID import; waits for navigation
// after verification before any page.evaluate.
async function signInOnce(browser, { jobTitle = "Occupied-home kitchen splashback and hall decorating" } = {}) {
  let context;
  let step = "create context";
  try {
    context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    step = "open sign-in";
    await page.goto(`${origin}/sign-in`);
    step = "request code";
    await page.getByLabel("Fictional email address").fill("builder@jobguard-v2.invalid");
    await page.getByLabel("What do you want to do?").selectOption("signin");
    await page.getByRole("button", { name: "Request code" }).click();
    const code = page.getByTestId("fixture-code");
    await expect(code).toHaveText(/^[0-9]{8}$/u);
    await page.getByLabel("Eight-digit code").fill(await code.textContent());
    step = "verify code";
    const [verified] = await Promise.all([
      page.waitForResponse(`${origin}/api/auth/verify`),
      page.getByRole("button", { name: "Verify code" }).click(),
    ]);
    assert.equal(verified.status(), 200, "Code verification must succeed");
    const { csrfToken } = await verified.json();
    assert.ok(typeof csrfToken === "string" && csrfToken, "Verification must return a CSRF token");
    step = "finish sign-in navigation";
    await page.waitForURL(url => !url.pathname.startsWith("/sign-in"));
    await page.waitForLoadState("load");
    step = "enter practice";
    await page.evaluate(async token => {
      const response = await fetch("/api/auth/practice", {
        method: "POST", headers: { "content-type": "application/json", "x-csrf-token": token },
        body: JSON.stringify({ version: "linked-practice-company.v1", action: "enter" }),
      });
      if (!response.ok) throw new Error(`practice:${response.status}`);
    }, csrfToken);
    step = "find seeded job";
    const jobs = await page.evaluate(async tenantId => {
      const response = await fetch(`/api/jobs?tenantId=${tenantId}`);
      if (!response.ok) throw new Error(`jobs:${response.status}`);
      return (await response.json()).jobs;
    }, DEMO_TENANT_ID);
    const jobId = jobs.find(job => job.title.includes(jobTitle))?.id;
    assert.ok(jobId, `The seeded job must appear in Jobs: ${jobTitle}`);
    step = "save session";
    return { origin, storageState: loopbackState(await context.storageState()), csrfToken, jobId };
  } catch (cause) {
    const error = new Error(`V2 browser session failed at ${step}`, { cause });
    error.name = "V2BrowserSessionError";
    throw error;
  } finally {
    await context?.close();
  }
}

let browser, storageState, jobId;
// Each command click waits for its own POST to come back.
const saved = (page, click) => Promise.all([
  page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/hires")),
  click(),
]).then(([response]) => assert.equal(response.status(), 200, `hire command: ${response.status()}`));
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.V2_TEST_CHROMIUM });
  ({ storageState, jobId } = await signInOnce(browser));
});
after(async () => browser?.close());
test("V2-K8: off-hire journey persists at 360 and 1280px on the phone origin", { timeout: 240_000 }, async () => {
  for (const width of [360, 1280]) {
    const context = await browser.newContext({ storageState, ignoreHTTPSErrors: true, viewport: { width, height: 800 } });
    try {
      const page = await context.newPage();
      const external = [];
      page.on("request", request => { if (new URL(request.url()).origin !== origin) external.push(request.url()); });
      await page.goto(`${origin}/jobs/${jobId}/work#hire-items`);
      // The work page loads ~25 panels and reflows for several seconds; act only once it is quiet.
      await page.waitForLoadState("networkidle", { timeout: 120_000 });
      const hires = page.getByRole("main").getByTestId("v2-hire-items");
      await expect(hires).toBeVisible();
      await expect(hires.getByText("Practice sandbox — synthetic data; nothing is sent or charged. Builder only.")).toBeVisible();
      const add = hires.getByRole("button", { name: "Add hire item", exact: true });
      await expect(add).toBeEnabled();
      const supplier = `Fictional hire ${width} ${Date.now()}`;
      await hires.getByLabel("Fictional hire supplier").fill(supplier);
      await hires.getByLabel("Booked from", { exact: true }).fill("2026-01-01");
      await hires.getByLabel("Weekly cost (£)", { exact: true }).fill("125.01");
      await hires.getByLabel("Needed until (optional)").fill("2026-01-02");
      await add.focus(); await expect(add).toBeFocused();
      const box = await add.boundingBox();
      assert.ok(box && box.width >= 44 && box.height >= 44);
      await saved(page, () => add.click());
      const item = hires.getByRole("article", { name: `scaffold from ${supplier}` });
      await expect(item.getByText("scaffold not needed after 2026-01-02: off-hire it?", { exact: true })).toBeVisible({ timeout: 30_000 });
      await expect(item.getByText(/About £[0-9]+\.[0-9]{2} so far/u)).toBeVisible();
      if (process.env.V2_TEST_SCREENSHOTS) {
        await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, `v2-k8-reminder-${width}.png`), fullPage: true });
      }
      await page.reload();
      await page.waitForLoadState("networkidle", { timeout: 120_000 });
      await expect(item).toBeVisible();
      await item.getByRole("button", { name: "Edit hire item", exact: true }).click();
      await hires.getByLabel("Weekly cost (£)", { exact: true }).fill("130.02");
      await saved(page, () => hires.getByRole("button", { name: "Save hire changes", exact: true }).click());
      await expect(item.getByText(/£130.02 per week/u)).toBeVisible({ timeout: 30_000 });
      const checkbox = item.getByRole("checkbox").first();
      await expect(checkbox).toBeVisible();
      // The checkbox is controlled and only changes once the link POST and reload finish.
      await saved(page, () => checkbox.click()); await expect(checkbox).toBeChecked({ timeout: 30_000 });
      await saved(page, () => item.getByRole("button", { name: "Mark off-hire requested", exact: true }).click());
      await expect(item.getByText("Off-hire requested — contact the supplier yourself", { exact: true })).toBeVisible({ timeout: 30_000 });
      const date = item.getByLabel("Off-hire date", { exact: true });
      await date.fill("2025-12-31");
      assert.equal(await date.evaluate(input => input.validity.rangeUnderflow), true);
      await date.fill("2026-01-03");
      await saved(page, () => item.getByRole("button", { name: "Mark off hire", exact: true }).click());
      await page.reload();
      await page.waitForLoadState("networkidle", { timeout: 120_000 });
      await expect(item.getByText("Off hire", { exact: true })).toBeVisible({ timeout: 30_000 });
      await expect(item.getByText("Off-hire date: 2026-01-03", { exact: true })).toBeVisible();
      await expect(item.getByText(/About £55\.72 so far/u)).toBeVisible();
      await expect(item.getByText(/off-hire it\?/u)).toHaveCount(0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.deepEqual(external, []);
      const rejected = await page.evaluate(async id => {
        const response = await fetch(`/api/jobs/${id}/hires`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        return response.status;
      }, jobId);
      assert.equal(rejected, 400);
      if (process.env.V2_TEST_SCREENSHOTS) {
        await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, `v2-k8-${width}.png`), fullPage: true });
      }
    } finally { await context.close(); }
  }
});
