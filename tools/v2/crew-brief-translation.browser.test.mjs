import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce, v2Context, v2Origin } from "./test/browser-session.mjs";

// V2-C9: reading never makes the plan and the seed makes none, so make it once before looking for brief cards.
// Making is idempotent: a plan left by an earlier run is returned unchanged.
async function makePlanOnce(browser, storageState, jobId) {
  const context = await v2Context(browser, storageState, 1280);
  try {
    const page = await context.newPage();
    await page.goto(`${v2Origin()}/jobs/${jobId}/work`);
    const status = await page.evaluate(async path => (await fetch(path, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: "work-plan-make-command.v1" }),
    })).status, `/api/v2-backend/jobs/${jobId}/work-plan/make`);
    assert.equal(status, 200, "Make the plan must succeed before the brief cards can show a trade");
  } finally {
    await context.close();
  }
}

// Run on the HTTPS phone origin using a production web build (or devIndicators: false).
// Three passes, each with fresh bootstrap + seed and browser, are required evidence.
const origin = v2Origin();
let browser, storageState, jobId;
before(async () => {
  browser = await launchV2Browser();
  ({ storageState, jobId } = await signInOnce(browser));
  await makePlanOnce(browser, storageState, jobId);
  if (process.env.V2_TEST_SCREENSHOTS) {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
  }
});
after(async () => browser?.close());
for (const width of [360, 1280]) {
  test(`D4B Polish, English original, reload, cached language and new version at ${width}px`, { timeout: 120_000 }, async () => {
    const context = await v2Context(browser, storageState, width);
    try {
      const page = await context.newPage();
      const path = `/api/v2-backend/jobs/${jobId}/crew-briefs`;
      const translationPosts = [], foreign = [];
      page.on("request", request => {
        if (new URL(request.url()).origin !== origin) foreign.push(request.url());
        if (request.method() === "POST" && new URL(request.url()).pathname === path + "/translation") {
          translationPosts.push(request.postDataJSON());
        }
      });
      // Two taps from More for the selected job. Opening the picker and choosing Polish take two more.
      await page.goto(`${origin}/more`);
      const main = page.getByRole("main");
      await main.getByLabel("Job features open").selectOption(jobId);
      await main.getByRole("navigation", { name: "Stages of a job" }).getByRole("link", { name: "Plan" }).click();
      await main.getByRole("link", { name: /^Crew briefs/u }).click();
      await page.waitForURL(`${origin}/jobs/${jobId}/work#work-briefs`);
      const section = page.getByRole("main").getByRole("region", { name: "Crew briefs", exact: true });
      const card = section.getByRole("article", { name: "tiler brief", exact: true });
      const access = card.getByLabel("Access window");
      await expect(access).toBeVisible();
      // Precondition, not a page-content leak assertion: a dev overlay invalidates this run.
      assert.equal(await page.locator("nextjs-portal").count(), 0, "Use a production build or disable dev indicators for browser evidence");
      // D4 (#1139) takes the access window only as days and times, so each run varies the start time to make a new version.
      const second = Math.floor(Date.now() / 1000) % 600;
      const start = `${String(6 + Math.floor(second / 60)).padStart(2, "0")}:${String(second % 60).padStart(2, "0")}`;
      const original = `${width === 360 ? "Mondays" : "Fridays"} ${start} to 16:00`;
      await access.fill(original);
      const versionBefore = await card.locator(".tag").innerText();
      const make = card.getByRole("button", { name: versionBefore === "No brief yet" ? "Make brief" : "Make a new version", exact: true });
      assert.ok((await make.boundingBox()).height >= 48);
      await make.click();
      await expect(card.getByRole("status")).toContainText("Brief saved");
      const language = card.getByLabel("Language", { exact: true });
      await language.selectOption("pl");
      await expect(card.getByText(`[pl] ${original}`, { exact: false })).toBeVisible();
      await expect(card.getByRole("button", { name: "Show the English original", exact: true })).toBeVisible();
      await expect(card).toContainText("Practice only. The words stay in English.");
      assert.ok((await language.boundingBox()).height >= 48);
      assert.ok((await card.getByRole("button", { name: "Show the English original" }).boundingBox()).height >= 48);
      assert.equal(translationPosts.length, 1);
      const firstVersion = translationPosts[0].expectedVersion;
      assert.deepEqual(Object.keys(translationPosts[0]).sort(), ["version", "commandId", "trade", "expectedVersion", "lang"].sort());
      await card.getByRole("button", { name: "Show the English original", exact: true }).click();
      await expect(language).toHaveValue("");
      await expect(card).not.toContainText(`[pl] ${original}`);
      await language.selectOption("pl");
      await expect(card).toContainText(`[pl] ${original}`);
      assert.equal(translationPosts.length, 1, "choosing a cached language does not translate again");
      await page.reload();
      await language.selectOption("pl");
      await expect(card).toContainText(`[pl] ${original}`);
      assert.equal(translationPosts.length, 1, "reload reads the saved translation");
      assert.doesNotMatch(await section.innerText(), /£|hidden financial|success fee/iu);
      for (const src of await section.locator("img").evaluateAll(images => images.map(image => image.src))) assert.equal(new URL(src).origin, origin);
      assert.equal(await section.evaluate(element => element.scrollWidth > element.clientWidth), false);
      if (process.env.V2_TEST_SCREENSHOTS) await section.screenshot({ path: `${process.env.V2_TEST_SCREENSHOTS}/v2-d4b-polish-${width}.png` });
      await access.fill(`${original}; Saturdays 09:00 to 12:00`);
      await card.getByRole("button", { name: "Make a new version", exact: true }).click();
      await expect(card.locator(".tag")).toHaveText(`Version ${firstVersion + 1}`);
      await expect(language).toHaveValue("");
      await language.selectOption("pl");
      await expect(card).toContainText(`[pl] ${original}; Saturdays 09:00 to 12:00`);
      assert.equal(translationPosts.length, 2);
      assert.equal(translationPosts[1].expectedVersion, firstVersion + 1);
      assert.deepEqual(foreign, []);
    } finally { await context.close(); }
  });
  test(`D4B hides language on stale briefs and preserves English on translation failure at ${width}px`, async () => {
    const context = await v2Context(browser, storageState, width);
    try {
      const page = await context.newPage();
      const path = `/api/v2-backend/jobs/${jobId}/crew-briefs`;
      await page.goto(`${origin}/more`);
      const data = await page.evaluate(async url => {
        const response = await fetch(url);
        if (response.status !== 200) throw new Error(`briefs:${response.status}`);
        return response.json();
      }, path);
      const source = data.briefs.find(brief => brief.trade === "tiler");
      assert.ok(source);
      let current = false;
      await page.route(`**${path}`, route => route.fulfill({ contentType: "application/json",
        body: JSON.stringify({ ...data, briefs: data.briefs.map(brief => brief.trade === "tiler" ? { ...brief, current } : brief) }) }));
      await page.goto(`${origin}/jobs/${jobId}/work`);
      const card = page.getByRole("main").getByRole("region", { name: "Crew briefs", exact: true }).getByRole("article", { name: "tiler brief", exact: true });
      await expect(card).toContainText("Out of date");
      await expect(card.getByLabel("Language", { exact: true })).toHaveCount(0);
      current = true;
      await page.route(`**${path}/translation*`, route => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "CREW_BRIEF_TRANSLATION_UNAVAILABLE" }) }));
      await page.reload();
      await card.getByLabel("Language", { exact: true }).selectOption("pl");
      await expect(card.getByRole("alert")).toContainText("You can still read the brief in English.");
      await expect(card.getByLabel("Language", { exact: true })).toHaveValue("");
      await expect(card.getByRole("alert")).toContainText("Polish is not saved yet.");
      await expect(card).toContainText(source.content.accessWindow);
      await expect(card.getByRole("button", { name: "Show the English original", exact: true })).toHaveCount(0);
    } finally { await context.close(); }
  });
}
