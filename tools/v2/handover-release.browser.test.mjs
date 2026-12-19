// V2-G3 (Q57): release a handover version and acknowledge it as the customer, at 360px. Run against the
// checked V2 seed, using the launcher's web or HTTPS phone origin.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce } from "./test/browser-session.mjs";

let browser, session;
before(async () => {
  browser = await launchV2Browser();
  session = await signInOnce(browser);
});
after(async () => { await browser?.close(); });

test("V2-G3 at 360px: release v1, the customer acknowledges, release v2, and v1's link says a newer version is available", { timeout: 120000 }, async () => {
  const { origin, jobId, storageState: ownerState } = session;
  const context = await browser.newContext({ viewport: { width: 360, height: 800 }, ignoreHTTPSErrors: true, storageState: ownerState });
  const customer = await browser.newContext({ viewport: { width: 360, height: 800 }, ignoreHTTPSErrors: true });
  try {
    // Use browser fetch so the paired Secure cookies work on the launcher's loopback origin too.
    const page = await context.newPage();
    await page.goto(origin + "/practice-company");
    const job = (path, body) => page.evaluate(async ({ url, body }) => {
      const response = await fetch(url, body ? { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(body) } : {});
      return { status: response.status, result: await response.json() };
    }, { url: `/api/jobs/${jobId}/${path}`, body });
    await job("quotes/activation", { version: "practice-activation-command.v1", commandId: randomUUID(), scenario: "no_charge" });
    const { sources, versions } = (await job("handover")).result;
    if (!sources.photos.length) {
      const { scopeItemId } = (await job("proof")).result;
      const proof = (action, fields) => job("proof", { version: "practice-proof-command.v1", commandId: randomUUID(), action, ...fields });
      const started = await proof("select_generated", { scopeItemId, fixture: "completion-photo" });
      assert.equal(started.status, 200, started.result.code);
      const { id: uploadId, objectVersionId } = started.result.upload;
      const checked = await proof("finalize", { uploadId, objectVersionId });
      assert.equal(checked.status, 200, checked.result.code);
      assert.ok(checked.result.upload.evidenceId);
    }
    const state = (await job("work-state")).result;
    const marker = state.events.filter(event => ["finished_on_site", "finished_cancelled"].includes(event.kind)).at(-1);
    if (marker?.kind !== "finished_on_site") {
      const finished = await job("work-state", { version: "job-work-state-command.v1", commandId: randomUUID(),
        expectedRevision: (state.events.at(-1)?.sequence ?? 0) + state.links.length, action: "finish" });
      assert.equal(finished.status, 201, finished.result.code);
    }
    const v1 = (versions.at(-1)?.version ?? 0) + 1;
    await page.goto(`${origin}/jobs/${jobId}/handover`);
    const screen = page.getByTestId("handover");
    await screen.getByLabel("Photos", { exact: true }).check();
    await screen.getByLabel("Site photo 1", { exact: true }).check();
    await screen.getByRole("button", { name: "Preview as the customer sees it" }).click();
    await screen.getByRole("button", { name: "Save this version" }).click();
    await expect(screen).toContainText(`Version ${v1} saved`);
    const releases = page.getByTestId("handover-releases");
    await expect(releases).toContainText("Release is independent of the financial lock.");
    await releases.getByRole("button", { name: `Release this version · version ${v1}` }).click();
    const first = await releases.getByTestId("handover-link").getAttribute("href");
    await expect(releases).toContainText(`Version ${v1} released to customer@jobguard-v2.invalid`);
    await expect(releases).toContainText("acknowledgement pending");

    const pack = await customer.newPage();
    const outside = [];
    pack.on("request", req => { if (new URL(req.url()).origin !== origin) outside.push(req.resourceType()); });
    await pack.goto(first);
    const view = pack.getByTestId("handover-pack-page");
    await expect(view).toContainText("Receipt only: acknowledging this pack does not agree the account or sign off any snag.");
    const selected = view.getByRole("img", { name: "Site photo 1" });
    await expect(view.getByRole("img")).toHaveCount(1);
    await expect(selected).toBeVisible();
    await expect.poll(() => selected.evaluate(img => img.complete && img.naturalWidth > 0)).toBe(true);
    assert.equal(await selected.evaluate(img => img.src), first + "/photos/1");
    // Measured before the click: acknowledging removes the button.
    const acknowledge = view.getByRole("button", { name: "Acknowledge receipt" });
    await expect(acknowledge).toBeVisible();
    assert.ok((await acknowledge.boundingBox()).height >= 44, "a 44px Acknowledge receipt button");
    await acknowledge.click();
    await expect(view.getByRole("status")).toContainText("Receipt acknowledged");
    assert.ok(await pack.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no sideways scroll at 360px");

    const corrected = await job("handover", { version: "v2-handover-save-command.v1", commandId: randomUUID(), expectedVersion: v1,
      choice: { sections: ["contacts"], lineIds: [], variationIds: [], photoIds: [], snagIds: [], certificates: [] } });
    assert.equal(corrected.status, 200, corrected.result.code);
    const v2 = corrected.result.saved.version;
    await page.reload();
    await page.getByTestId("handover-releases").getByRole("button", { name: `Release this version · version ${v2}` }).click();
    await expect(page.getByTestId("handover-releases")).toContainText("a newer version was released");
    await pack.reload();
    await expect(pack.getByTestId("handover-pack-page")).toContainText("Newer version available");
    await expect(pack.getByTestId("handover-pack-page")).toContainText(`version ${v1}`);
    await expect.poll(() => selected.evaluate(img => img.complete && img.naturalWidth > 0)).toBe(true);
    const second = await releases.getByTestId("handover-link").getAttribute("href");
    assert.notEqual(second, first);
    if (process.env.V2_TEST_SCREENSHOTS) {
      await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
      await pack.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, "g3-handover-pack-360.png"), fullPage: true });
    }
    await pack.setViewportSize({ width: 1280, height: 800 });
    await pack.reload();
    await expect.poll(() => selected.evaluate(img => img.complete && img.naturalWidth > 0)).toBe(true);
    await pack.goto(second);
    await expect(view).toContainText(`version ${v2}`);
    await expect(view.getByRole("img")).toHaveCount(0);
    assert.deepEqual(outside, []);
  } finally { await customer.close(); await context.close(); }
});
