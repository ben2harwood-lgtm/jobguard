import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { chromium, expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { signInOnce, v2Origin } from "./test/browser-session.mjs";

const origin = v2Origin();
let browser, storageState, jobId, templateKey;

const labelsByTemplate = {
  "trades.v1": {
    electrical: "Electrical Installation Certificate or Minor Works Certificate (BS 7671)",
    dataSheet: "Manufacturer's product data sheets and warranties",
  },
  "splashback-decorating.v1": {
    electrical: "Minor Electrical Installation Works Certificate (BS 7671)",
    dataSheet: "Manufacturer's tile adhesive and grout data sheets",
  },
};

before(async () => {
  browser = await chromium.launch({ executablePath: process.env.V2_TEST_CHROMIUM });
  ({ storageState, jobId } = await signInOnce(browser));
  const context = await browser.newContext({ storageState, ignoreHTTPSErrors: true });
  try {
    // V2-C9 / CE-01: reading never makes the plan, and certificates follow the job's own plan template.
    const made = await context.request.post(`${origin}/api/v2-backend/jobs/${jobId}/work-plan/make`, {
      headers: { origin },
      data: { version: "work-plan-make-command.v1" },
    });
    assert.equal(made.status(), 200, "Make the plan must succeed before loading its certificates checklist");
    templateKey = (await made.json()).templateKey;
    assert.ok(Object.hasOwn(labelsByTemplate, templateKey), `Unexpected plan templateKey: ${templateKey}`);
    if (process.env.V2_TEST_SCREENSHOTS) await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
  } finally { await context.close(); }
});
after(async () => browser?.close());

for (const width of [360, 1280]) {
  test(`Q30 certificates keep valid device drafts after reload at ${width}px`, { timeout: 120_000 }, async () => {
    const context = await browser.newContext({ storageState, ignoreHTTPSErrors: true, viewport: { width, height: 800 } });
    try {
      const page = await context.newPage();
      const foreign = [], writes = [];
      page.on("request", request => {
        if (new URL(request.url()).origin !== origin) foreign.push(request.url());
        if (request.method() === "POST") writes.push(request.url());
      });
      const read = page.waitForResponse(`${origin}/api/jobs/${jobId}/proof`);
      await page.goto(`${origin}/jobs/${jobId}/records`);
      const response = await read;
      assert.equal(response.status(), 200);
      const answer = (await response.json()).statement?.includesElectricalWork;
      // Fail setup on a dev overlay; never count its content as part of this screen.
      await expect(page.locator("nextjs-portal")).toHaveCount(0);
      const main = page.getByRole("main");
      const panel = main.getByRole("region", { name: "Certificates and product records" });
      await expect(panel).toContainText(`Electrical work: ${answer === undefined ? "Not answered yet" : answer ? "Yes" : "No"}`);
      await expect(panel.getByText(/Saved on this device only/)).toHaveCount(0);
      const labels = labelsByTemplate[templateKey];
      await expect(panel.getByRole("group", { name: labels.electrical })).toHaveCount(0);
      // The remaining local records still validate reasons and persist independently.
      const gas = panel.getByRole("group", { name: "Gas Safe check" });
      const select = gas.getByLabel("Your record", { exact: true });
      await expect(select).toBeEnabled();
      await select.selectOption("not_needed");
      await expect(gas.getByRole("alert")).toContainText("Add a reason");
      await page.reload();
      await expect(select).toBeEnabled();
      await expect(select).toHaveValue("still_needed");
      await select.selectOption("not_needed");
      const reason = gas.getByLabel("Why is it not needed? (up to 200 characters)");
      await expect(reason).toHaveAttribute("maxlength", "200");
      await reason.fill("No gas work on this job.");
      await expect(gas.getByRole("alert")).toHaveCount(0);
      const dataSheet = panel.getByRole("group", { name: labels.dataSheet });
      await dataSheet.getByLabel("Your record", { exact: true }).selectOption("got_it");
      await page.reload();
      await expect(select).toBeEnabled();
      await expect(select).toHaveValue("not_needed");
      await expect(reason).toHaveValue("No gas work on this job.");
      await expect(dataSheet.getByLabel("Your record", { exact: true })).toHaveValue("got_it");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      assert.deepEqual(foreign, []);
      assert.deepEqual(writes, [], "Certificate ticks must not write business state");
      if (process.env.V2_TEST_SCREENSHOTS) await page.screenshot({
        path: join(process.env.V2_TEST_SCREENSHOTS, `v2-g0-certificates-${width}.png`), fullPage: true,
      });
    } finally { await context.close(); }
  });

  test(`D4 shows an old tick once and reaches proof in one tap at ${width}px`, { timeout: 120_000 }, async () => {
    const context = await browser.newContext({ storageState, ignoreHTTPSErrors: true, viewport: { width, height: 800 } });
    try {
      const page = await context.newPage();
      const key = `jobguard:v2-certificates:${jobId}:${templateKey}`;
      await page.goto(`${origin}/jobs/${jobId}/records`);
      await page.evaluate(key => localStorage.setItem(key, JSON.stringify({
        version: "v2-certificates.v1", ticks: {
          electrical: { status: "not_needed", reason: "No sockets moved" },
          gas: { status: "got_it", reason: "" },
        },
      })), key);
      // Control the conflicting answer without changing a shared job.
      await page.route(`${origin}/api/jobs/${jobId}/proof`, route => route.fulfill({ json: {
        version: "practice-proof-view.v1", jobId, statement: { includesElectricalWork: true },
        requiredEvidenceType: "electrical_certificate", upload: null, completion: null,
      } }));
      await page.reload();
      const panel = page.getByRole("main").getByRole("region", { name: "Certificates and product records" });
      const reminder = panel.getByText(/Your old tick/);
      await expect(reminder).toContainText("Not needed. No sockets moved");
      await expect(reminder).toContainText("Please add your proof on the job.");
      await reminder.scrollIntoViewIfNeeded();
      await expect.poll(() => page.evaluate(key => JSON.parse(localStorage.getItem(key)).ticks, key))
        .toEqual({ gas: { status: "got_it", reason: "" } });
      await page.reload();
      await expect(panel).toHaveAttribute("aria-busy", "false");
      await expect(panel).toContainText("Electrical work: Yes");
      await expect(reminder).toHaveCount(0);
      await expect(panel.getByRole("group", { name: "Gas Safe check" }).getByLabel("Your record")).toHaveValue("got_it");
      const link = panel.getByRole("link", { name: "Go to proof" });
      assert.ok((await link.boundingBox()).height >= 48);
      await page.unrouteAll();
      await link.click();
      await expect(page).toHaveURL(`${origin}/jobs/${jobId}/work#work-proof`);
      await expect(page.getByRole("main").getByText("Does this job include electrical work?").first()).toBeVisible();
    } finally { await context.close(); }
  });

  test(`Q30 a fresh device and unavailable storage stay honest at ${width}px`, { timeout: 120_000 }, async () => {
    const context = await browser.newContext({ storageState, ignoreHTTPSErrors: true, viewport: { width, height: 800 } });
    try {
      const page = await context.newPage();
      await page.goto(`${origin}/jobs/${jobId}/records`);
      const panel = page.getByRole("main").getByRole("region", { name: "Certificates and product records" });
      const selects = panel.getByLabel("Your record", { exact: true });
      await expect(selects.first()).toBeEnabled();
      for (const select of await selects.all()) await expect(select).toHaveValue("still_needed");
      await page.addInitScript(() => {
        const getItem = Storage.prototype.getItem, setItem = Storage.prototype.setItem;
        Storage.prototype.getItem = function (key) {
          if (key.startsWith("jobguard:v2-certificates:")) throw new Error("Storage blocked for this proof");
          return getItem.call(this, key);
        };
        Storage.prototype.setItem = function (key, value) {
          if (key.startsWith("jobguard:v2-certificates:")) throw new Error("Storage blocked for this proof");
          return setItem.call(this, key, value);
        };
      });
      await page.reload();
      await expect(panel.getByRole("alert")).toContainText("could not be read");
      await selects.first().selectOption("got_it");
      await expect(panel.getByRole("alert")).toContainText("still can't be read, so this change isn't saved");
    } finally { await context.close(); }
  });
}
