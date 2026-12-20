// V2-G3 (Q57): release a handover version and acknowledge it as the customer, at 360px. Run against the
// checked V2 seed, using the launcher's web or HTTPS phone origin.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { expect as baseExpect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, pageApi, signInOnce, v2Context, v2Origin } from "./test/browser-session.mjs";

// QJ-01..03 (20 Dec): on next dev a job page fires dozens of reads at once, so a screen can take 20-30 s to load.
// The checks are unchanged; each one waits for a loaded server rather than 5 s.
const expect = baseExpect.configure({ timeout: 45_000 });

const origin = v2Origin();
let browser, ownerState, jobId;
before(async () => {
  browser = await launchV2Browser();
  ({ storageState: ownerState, jobId } = await signInOnce(browser));
});
after(async () => { await browser?.close(); });

test("V2-G3 at 360px: release v1, the customer acknowledges, release v2, and v1's link says a newer version is available", { timeout: 300_000 }, async () => {
  const context = await v2Context(browser, ownerState, 360);
  const customer = await browser.newContext({ viewport: { width: 360, height: 800 }, ignoreHTTPSErrors: true });
  try {
    // The builder's page makes every API call, so the session cookie goes with it on the loopback origin too.
    const page = await context.newPage();
    await page.goto(`${origin}/jobs/${jobId}/records`);
    await pageApi(page, `/api/jobs/${jobId}/quotes/activation`, { method: "POST",
      data: { version: "practice-activation-command.v1", commandId: randomUUID(), scenario: "no_charge" } });
    // The builder's own "Finished on site" (WorkState.finish), the command the job page sends; release reads nothing else.
    const workState = `/api/jobs/${jobId}/work-state`;
    const state = (await pageApi(page, workState)).body;
    const marker = state.events.filter(event => ["finished_on_site", "finished_cancelled"].includes(event.kind)).at(-1);
    if (marker?.kind !== "finished_on_site") {
      const finished = await pageApi(page, workState, { method: "POST", data: { version: "job-work-state-command.v1",
        commandId: randomUUID(), expectedRevision: (state.events.at(-1)?.sequence ?? 0) + state.links.length, action: "finish" } });
      assert.equal(finished.status, 201, JSON.stringify(finished.body));
    }
    const save = async () => {
      const versions = (await pageApi(page, `/api/jobs/${jobId}/handover`)).body.versions;
      const response = await pageApi(page, `/api/jobs/${jobId}/handover`, { method: "POST", data: {
        version: "v2-handover-save-command.v1", commandId: randomUUID(), expectedVersion: versions.at(-1)?.version ?? 0,
        choice: { sections: ["contacts"], lineIds: [], variationIds: [], photoIds: [], snagIds: [], certificates: [] } } });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body.saved.version;
    };
    const v1 = await save();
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
    assert.ok((await acknowledge.boundingBox()).height >= 44, `a 44px Acknowledge receipt button, not ${(await acknowledge.boundingBox()).height}px`);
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
