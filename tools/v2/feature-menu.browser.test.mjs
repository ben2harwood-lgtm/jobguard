// CW-27: More lists everything Complete Works does, in job order, on the checked V2 server (real database).
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce, v2Context } from "./test/browser-session.mjs";

let origin, browser, storageState, jobId;
before(async () => {
  browser = await launchV2Browser();
  ({ origin, storageState, jobId } = await signInOnce(browser));
});
after(async () => browser?.close());

test("CW-27 More at 360px: the five stages on the first screen, every entry opens a real screen, two taps to a job section", { timeout: 600_000 }, async () => {
  const context = await v2Context(browser, storageState, 360);
  try {
    const foreign = [];
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(120_000); // next dev compiles each page on first use
    page.on("request", request => { if (new URL(request.url()).origin !== origin) foreign.push(request.url()); });
    await page.goto(`${origin}/more`);
    const stages = page.getByRole("navigation", { name: "Stages of a job" });
    await expect(stages.getByRole("link")).toHaveText(["Quote", "Plan", "Run", "Change", "Close"], { timeout: 60_000 });
    for (const link of await stages.getByRole("link").all()) {
      const box = await link.boundingBox();
      assert.ok(box.y + box.height <= 900, "every stage heading is on the first screen");
    }
    for (const gone of ["Contractor dashboard", "Contractor work orders", "Plans", "Practice bank"])
      await expect(page.getByRole("link", { name: gone, exact: true })).toHaveCount(0);
    // Every entry's screen exists on this server (no 404), job entries on the signed-in builder's job.
    await page.getByLabel("Job features open").selectOption(jobId);
    if (process.env.V2_TEST_SCREENSHOTS) {
      await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, "cw27-more-360.png") });
    }
    const hrefs = [...new Set(await page.locator("main ul a").evaluateAll(links => links.map(link => link.getAttribute("href"))))];
    assert.ok(hrefs.length >= 30, `${hrefs.length} entries`);
    for (const href of new Set(hrefs.map(href => href.split("#")[0]))) {
      const response = await page.request.get(`${origin}${href}`, { timeout: 300_000 });
      assert.notEqual(response.status(), 404, href);
    }
    // Two taps from More to a section of the job: the stage, then the entry.
    await stages.getByRole("link", { name: "Plan" }).click();
    await page.getByRole("link", { name: /Work plan from the quote/u }).click();
    await page.waitForURL(`${origin}/jobs/${jobId}/work#work-plan`);
    await expect(page.locator("#work-plan")).toBeAttached({ timeout: 60_000 });
    assert.ok(await page.locator("#main").evaluate(element => element.scrollWidth <= element.clientWidth));
    // "Don't forget prompts" opens the job's quote editor (where the prompts live), not the confirmed-scope step.
    await page.goto(`${origin}/more`);
    await page.getByLabel("Job features open").selectOption(jobId);
    await stages.getByRole("link", { name: "Quote" }).click();
    await page.getByRole("link", { name: /Don't forget prompts/u }).click();
    await page.waitForURL(`${origin}/jobs/${jobId}/work#quote-prompts-title`);
    await expect(page.locator(".quote-editor")).toBeAttached({ timeout: 60_000 });
    if (await page.locator("#quote-prompts-title").count()) await expect(page.locator("#quote-prompts-title")).toBeFocused({ timeout: 30_000 });
    assert.deepEqual(foreign, []);
  } finally { await context.close(); }
});

test("D2 at 360px: three taps from More to the printable job summary", { timeout: 180_000 }, async () => {
  const context = await v2Context(browser, storageState, 360);
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    await page.goto(`${origin}/more`);
    await page.getByLabel("Job features open").selectOption(jobId);
    await page.getByRole("navigation", { name: "Stages of a job" }).getByRole("link", { name: "Close" }).click();
    const main = page.getByRole("main");
    await main.getByRole("link", { name: /Records kept properly/u }).click();
    const summary = main.getByRole("link", { name: "Download a job summary to print" });
    await expect(summary).toBeVisible();
    await expect(main.getByRole("link", { name: "Download everything held about this job" }))
      .toHaveAttribute("href", `/api/jobs/${jobId}/data-export`);
    await summary.scrollIntoViewIfNeeded();
    const box = await summary.boundingBox();
    assert.ok(box.height >= 48 && box.x >= 0 && box.x + box.width <= 360);
    const [file] = await Promise.all([page.waitForEvent("download"), summary.click()]);
    assert.equal(file.suggestedFilename(), `job-${jobId}-summary.html`);
    await page.setContent(await readFile(await file.path(), "utf8"));
    await expect(main.getByRole("heading", { level: 2 })).toHaveText(
      ["Job", "Customer", "Quote", "Extras", "Invoices", "Payments", "Snags", "Proof"]);
    await expect(main).toContainText("Occupied-home kitchen splashback");
    await expect(main).toContainText("Fictional Pippa Patchwork");
    assert.ok(await main.evaluate(element => element.scrollWidth <= element.clientWidth));
    if (process.env.V2_TEST_SCREENSHOTS) {
      await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, "d2-summary-360.png"), fullPage: true });
    }
  } finally { await context.close(); }
});
