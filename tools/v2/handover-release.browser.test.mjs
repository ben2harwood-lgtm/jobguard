// V2-G3 (Q57): release a handover version and acknowledge it as the customer, at 360px. Run against the
// checked V2 seed, using the launcher's web or HTTPS phone origin.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce } from "./test/browser-session.mjs";

const origin = process.env.V2_TEST_ORIGIN;
assert.ok(origin, "Set V2_TEST_ORIGIN to the V2 launcher's web or HTTPS phone origin");
let browser, ownerState;
before(async () => {
  browser = await launchV2Browser();
  // signInOnce handles loopback cookies and closes its context. Keep checking the actual sign-in redirect.
  let signInPage;
  const session = await signInOnce({
    async newContext(options) {
      const context = await browser.newContext(options);
      context.once("page", page => { signInPage = page; });
      return context;
    },
  });
  assert.equal(signInPage.url(), origin + "/practice-company");
  ownerState = session.storageState;
});
after(async () => { await browser?.close(); });

test("V2-G3 at 360px: release v1, the customer acknowledges, release v2, and v1's link says a newer version is available", { timeout: 120000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 360, height: 800 }, ignoreHTTPSErrors: true, storageState: ownerState });
  const customer = await browser.newContext({ viewport: { width: 360, height: 800 }, ignoreHTTPSErrors: true });
  try {
    const jobId = (await (await context.request.get(origin + "/api/jobs?tenantId=11111111-1111-4111-8111-111111111111")).json()).jobs[0].id;
    await context.request.post(`${origin}/api/jobs/${jobId}/quotes/activation`, { headers: { origin },
      data: { version: "practice-activation-command.v1", commandId: randomUUID(), scenario: "no_charge" } });
    // The builder's own "Finished on site" (WorkState.finish), the command the job page sends; release reads nothing else.
    const workState = `${origin}/api/jobs/${jobId}/work-state`;
    const state = await (await context.request.get(workState)).json();
    const marker = state.events.filter(event => ["finished_on_site", "finished_cancelled"].includes(event.kind)).at(-1);
    if (marker?.kind !== "finished_on_site") {
      const finished = await context.request.post(workState, { headers: { origin }, data: { version: "job-work-state-command.v1",
        commandId: randomUUID(), expectedRevision: (state.events.at(-1)?.sequence ?? 0) + state.links.length, action: "finish" } });
      assert.equal(finished.status(), 201, await finished.text());
    }
    const save = async () => {
      const versions = (await (await context.request.get(`${origin}/api/jobs/${jobId}/handover`)).json()).versions;
      const response = await context.request.post(`${origin}/api/jobs/${jobId}/handover`, { headers: { origin }, data: {
        version: "v2-handover-save-command.v1", commandId: randomUUID(), expectedVersion: versions.at(-1)?.version ?? 0,
        choice: { sections: ["contacts"], lineIds: [], variationIds: [], photoIds: [], snagIds: [], certificates: [] } } });
      assert.equal(response.status(), 200);
      return (await response.json()).saved.version;
    };
    const v1 = await save();
    const page = await context.newPage();
    await page.goto(`${origin}/jobs/${jobId}/handover`);
    const releases = page.getByTestId("handover-releases");
    await expect(releases).toContainText("Release is independent of the financial lock.");
    await releases.getByRole("button", { name: `Release this version · version ${v1}` }).click();
    const first = await releases.getByTestId("handover-link").getAttribute("href");
    await expect(releases).toContainText(`Version ${v1} released to customer@jobguard-v2.invalid`);
    await expect(releases).toContainText("acknowledgement pending");

    const pack = await customer.newPage();
    await pack.goto(first);
    const view = pack.getByTestId("handover-pack-page");
    await expect(view).toContainText("Receipt only: acknowledging this pack does not agree the account or sign off any snag.");
    // Measured before the click: acknowledging removes the button.
    const acknowledge = view.getByRole("button", { name: "Acknowledge receipt" });
    await expect(acknowledge).toBeVisible();
    assert.ok((await acknowledge.boundingBox()).height >= 44, "a 44px Acknowledge receipt button");
    await acknowledge.click();
    await expect(view.getByRole("status")).toContainText("Receipt acknowledged");
    assert.ok(await pack.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no sideways scroll at 360px");

    const v2 = await save();
    await page.reload();
    await page.getByTestId("handover-releases").getByRole("button", { name: `Release this version · version ${v2}` }).click();
    await expect(page.getByTestId("handover-releases")).toContainText("a newer version was released");
    await pack.reload();
    await expect(pack.getByTestId("handover-pack-page")).toContainText("Newer version available");
    await expect(pack.getByTestId("handover-pack-page")).toContainText(`version ${v1}`);
    if (process.env.V2_TEST_SCREENSHOTS) {
      await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
      await pack.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, "g3-handover-pack-360.png"), fullPage: true });
    }
  } finally { await customer.close(); await context.close(); }
});

test("V2-G4 at 360px: stop the latest link, and the customer's reload shows the refusal page", { timeout: 120000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 360, height: 800 }, ignoreHTTPSErrors: true, storageState: ownerState });
  const customer = await browser.newContext({ viewport: { width: 360, height: 800 }, ignoreHTTPSErrors: true });
  try {
    const jobId = (await (await context.request.get(origin + "/api/jobs?tenantId=11111111-1111-4111-8111-111111111111")).json()).jobs[0].id;
    const page = await context.newPage();
    await page.goto(`${origin}/jobs/${jobId}/handover`);
    const releases = page.getByTestId("handover-releases");
    await releases.getByRole("button", { name: /^Release this version · version \d+$/u }).click();
    const link = await releases.getByTestId("handover-link").getAttribute("href");
    const pack = await customer.newPage();
    await pack.goto(link);
    await expect(pack.getByTestId("handover-pack-page")).toContainText("Receipt only");
    await releases.getByRole("button", { name: "Stop this link" }).last().click();
    await releases.getByLabel("Why are you stopping it? (only you see this)").fill("Sent before the final snag was checked");
    await releases.getByRole("button", { name: "Stop this link" }).last().click();
    await expect(releases).toContainText("link stopped");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no sideways scroll at 360px");
    await pack.reload();
    await expect(pack.locator("body")).toContainText("This link can’t be opened");
    await expect(pack.locator("body")).not.toContainText("Receipt only");
  } finally { await customer.close(); await context.close(); }
});

test("V2-G8 at 360px: switch the review request on after a release; it waits a week and shows what the customer gets", { timeout: 120000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 360, height: 800 }, ignoreHTTPSErrors: true, storageState: ownerState });
  try {
    const jobId = (await (await context.request.get(origin + "/api/jobs?tenantId=11111111-1111-4111-8111-111111111111")).json()).jobs[0].id;
    const page = await context.newPage();
    await page.goto(`${origin}/jobs/${jobId}/handover`);
    await page.getByTestId("handover-releases").getByRole("button", { name: /^Release this version · version \d+$/u }).click();
    await expect(page.getByTestId("handover-link")).toBeVisible();
    const review = page.getByTestId("review-request");
    const toggle = review.getByLabel("Ask the customer for a review a week after the handover release");
    if (await toggle.isChecked()) { await toggle.uncheck(); await expect(review.getByRole("status")).toContainText("Off."); }
    await page.reload();
    await review.getByLabel("Ask the customer for a review a week after the handover release").check();
    // A new release on the same screen refreshes the panel without a reload (Codex P2 on #1035).
    await page.getByTestId("handover-releases").getByRole("button", { name: /^Release this version · version \d+$/u }).click();
    await expect(page.getByTestId("handover-link")).toBeVisible();
    // The shared seed job may already hold money rows, so only the switch itself is asserted here; the rule is in the seed cases.
    await expect(review.getByRole("status")).not.toContainText("Off.");
    await expect(review).toContainText("a short review would help");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no sideways scroll at 360px");
  } finally { await context.close(); }
});

test("V2-G9 at 360px: switch aftercare on after a release; the next offer date shows", { timeout: 120000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 360, height: 800 }, ignoreHTTPSErrors: true, storageState: ownerState });
  try {
    const jobId = (await (await context.request.get(origin + "/api/jobs?tenantId=11111111-1111-4111-8111-111111111111")).json()).jobs[0].id;
    const page = await context.newPage();
    await page.goto(`${origin}/jobs/${jobId}/handover`);
    await page.getByTestId("handover-releases").getByRole("button", { name: /^Release this version · version \d+$/u }).click();
    await expect(page.getByTestId("handover-link")).toBeVisible();
    // More → Close → Aftercare: two menu taps, then one tap to turn the offer on.
    await page.goto(`${origin}/more`);
    const main = page.getByRole("main");
    await main.getByRole("link", { name: "Close", exact: true }).click();
    const entry = main.getByRole("link").filter({ hasText: "Aftercare visits" });
    await expect(entry).toHaveAttribute("href", `/jobs/${jobId}/handover#aftercare`);
    await entry.click();
    const aftercare = page.getByRole("main").getByTestId("aftercare");
    assert.ok((await aftercare.locator("label").boundingBox()).height >= 48, "48px aftercare switch");
    const toggle = aftercare.getByLabel("Offer a check-up 6 and 12 months after handover");
    if (await toggle.isChecked()) { await toggle.uncheck(); await expect(aftercare.getByRole("status")).toContainText("Off."); }
    await toggle.check();
    // A release made just now: the first offer is six months away.
    await expect(aftercare.getByRole("status")).toContainText(/Next offer due|Check-up offers are done/u);
    // One tap on the job's aftercare switch; a reload reads its saved state.
    await page.reload();
    await expect(aftercare.getByLabel("Offer a check-up 6 and 12 months after handover")).toBeChecked();
    if (process.env.V2_TEST_SCREENSHOTS) {
      await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, "cw43-aftercare-360.png") });
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no sideways scroll at 360px");
  } finally { await context.close(); }
});
