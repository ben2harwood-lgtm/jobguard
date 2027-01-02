// CW-09: the Work tab folds to the job's stage, on the checked V2 server (real database).
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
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

const openStages = page => page.locator("details.work-stage[open][id^='stage-']").evaluateAll(stages => stages.map(stage => stage.id));

test("CW-09 Work at 360px: one stage open, the rest one-line headers, every section a link away", { timeout: 600_000 }, async () => {
  const context = await v2Context(browser, storageState, 360);
  try {
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(120_000); // next dev compiles each page on first use
    await page.goto(`${origin}/jobs/${jobId}/work`);
    // The seeded job is accepted, with a work plan: Plan and crew opens.
    await expect(page.locator("#work-plan")).toBeVisible({ timeout: 90_000 });
    await expect(page.locator("#crew-lists")).toBeVisible({ timeout: 60_000 });
    assert.deepEqual(await openStages(page), ["stage-plan"]);
    for (const name of ["Quote, extras and final account", "On site", "More for this job"]) {
      const header = page.locator("summary").filter({ hasText: name });
      await expect(header).toBeVisible();
      assert.ok((await header.boundingBox()).height >= 48, `${name} header is a 48px tap target`);
    }
    // Closed stages show nothing but their header; the demo-only practice tools stay folded inside the job's stage too.
    await expect(page.locator("#task-progress")).toBeHidden();
    await page.waitForTimeout(3_000);
    const screens = await page.evaluate(() => document.documentElement.scrollHeight / window.innerHeight);
    if (process.env.V2_TEST_SCREENSHOTS) {
      await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, "cw09-work-360.png"), fullPage: true });
    }
    assert.ok(screens <= 3.5, `the Work tab is ${screens.toFixed(1)} screens at 360 x 900 (was 22 unfolded)`);
    assert.ok(await page.locator("#main").evaluate(element => element.scrollWidth <= element.clientWidth));
    // Folding the open stage away and pressing the Next step button opens it again at its section.
    await page.locator("summary").filter({ hasText: "Plan and crew" }).click();
    await expect(page.locator("#work-plan")).toBeHidden();
    await page.getByRole("navigation", { name: "Next step" }).getByRole("link", { name: /Plan the work/u }).click();
    await expect(page.locator("#work-plan")).toBeVisible({ timeout: 30_000 });
    // Pressing it again, with the address already at the plan, still opens the fold.
    await page.locator("summary").filter({ hasText: "Plan and crew" }).click();
    await page.getByRole("navigation", { name: "Next step" }).getByRole("link", { name: /Plan the work/u }).click();
    await expect(page.locator("#work-plan")).toBeVisible({ timeout: 30_000 });
    // A tap on a header opens that stage.
    await page.locator("summary").filter({ hasText: "On site" }).click();
    await expect(page.locator("#task-progress")).toBeVisible({ timeout: 60_000 });
    // A link to any section opens the stage around it.
    for (const [anchor, stage] of [["#calendar-link", "stage-more"], ["#quote", "stage-job"], ["#hire-items", "stage-more"]]) {
      await page.goto(`${origin}/jobs/${jobId}/work${anchor}`);
      await expect(page.locator(anchor)).toBeVisible({ timeout: 90_000 }).catch(async error => {
        throw new Error(`${anchor}: open ${await openStages(page)} ${await page.evaluate(() => location.href)}`, { cause: error });
      });
      assert.ok((await openStages(page)).includes(stage), `${anchor} opens ${stage}`);
    }
    await page.goto(`${origin}/jobs/${jobId}/work#practice-tools`);
    await expect(page.locator("#practice-tools")).toBeVisible({ timeout: 90_000 });
  } finally { await context.close(); }
});

test("a draft Work page loads saved progress without reading Final Check", { timeout: 600_000 }, async () => {
  const context = await v2Context(browser, storageState, 360);
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(120_000);
    await page.goto(`${origin}/jobs/new`);
    await page.getByLabel("Work details").fill("JOB: Early read practice\nITEM: Paint the hall | £250");
    await page.getByRole("button", { name: "Make my draft", exact: true }).click();
    await page.getByRole("button", { name: "Check and edit my draft", exact: true }).click();
    await page.waitForURL(url => /\/jobs\/[0-9a-f-]{36}\/review$/u.test(url.pathname));
    const draft = new URL(page.url()).pathname.split("/")[2];
    const checks = [];
    page.on("request", request => {
      if (new URL(request.url()).pathname === `/api/jobs/${draft}/final-check`) checks.push(request.method());
    });
    await page.goto(`${origin}/jobs/${draft}/work`);
    await expect(page.locator("main#captured-job-workspace").getByTestId("uiwire15-continue")).toBeAttached({ timeout: 120_000 });
    assert.deepEqual(checks, []);
  } finally { await context.close(); }
});
