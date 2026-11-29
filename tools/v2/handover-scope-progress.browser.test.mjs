// C5 B8. Run on a fresh local V2 seed in HTTPS phone mode, with the Next dev indicator off.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce, v2Context } from "./test/browser-session.mjs";

let browser, builder;
before(async () => {
  browser = await launchV2Browser();
  builder = await signInOnce(browser);
});
after(async () => { await browser?.close(); });

test("C5 B8: record every scope item's completion, release the pack and acknowledge it", { timeout: 180_000 }, async () => {
  const { origin, jobId, storageState, csrfToken } = builder;
  const phone = await v2Context(browser, storageState, 360);
  const desktop = await v2Context(browser, storageState, 1280);
  const customer = await v2Context(browser, undefined, 360);
  const handoverUrl = `${origin}/jobs/${jobId}/handover`;
  try {
    const activation = await phone.request.post(`${origin}/api/jobs/${jobId}/quotes/activation`, {
      headers: { origin, "x-csrf-token": csrfToken },
      data: { version: "practice-activation-command.v1", commandId: randomUUID(), scenario: "no_charge" },
    });
    assert.equal(activation.status(), 200);

    const page = await phone.newPage();
    await page.goto(handoverUrl);
    const handover = page.getByTestId("handover");
    await handover.getByRole("button", { name: "Preview as the customer sees it" }).click();
    await handover.getByRole("button", { name: "Save this version" }).click();
    const releases = handover.getByTestId("handover-releases");
    const release = releases.getByRole("button", { name: /Release this version/u });
    const siteWork = releases.getByRole("region", { name: "Site work" });
    await expect(release).toBeDisabled();
    await expect(siteWork.getByRole("listitem")).toHaveCount(2);
    await expect(siteWork.getByRole("link", { name: "Open proof of the work" })).toBeVisible();

    const wide = await desktop.newPage();
    await wide.goto(handoverUrl);
    const wideReleases = wide.getByTestId("handover-releases");
    const wideWork = wideReleases.getByRole("region", { name: "Site work" });
    for (const [width, region] of [[360, siteWork], [1280, wideWork]]) {
      const markDone = region.getByRole("button", { name: /^Mark done:/u });
      await expect(markDone).toHaveCount(1);
      await expect(markDone).toBeEnabled();
      assert.ok((await markDone.boundingBox()).height >= 44, `44px button at ${width}px`);
      assert.ok(await region.evaluate(element => element.scrollWidth <= element.clientWidth), `no checklist overflow at ${width}px`);
      if (process.env.V2_TEST_SCREENSHOTS) {
        await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
        await region.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, `c5-site-work-${width}.png`) });
      }
    }
    await siteWork.getByRole("link", { name: "Open proof of the work" }).click();
    const proof = page.locator("#work-proof");
    await expect(proof.getByRole("heading", { name: "Proof of the work" })).toBeVisible({ timeout: 60_000 });
    await proof.getByRole("button", { name: "Attach generated practice image" }).click();
    await proof.getByRole("button", { name: "Check file integrity" }).click();
    await proof.getByRole("button", { name: "Complete this stage" }).click();
    await expect(proof.getByTestId("stage-status")).toHaveText("Complete");

    await wide.reload();
    await expect(wideWork.getByText("Done", { exact: true })).toBeVisible();
    const wideRelease = wideReleases.getByRole("button", { name: /Release this version/u });
    await expect(wideRelease).toBeDisabled();
    await wideWork.getByRole("button", { name: /^Mark done:/u }).click();
    await expect(wideRelease).toBeEnabled();

    await page.goto(handoverUrl);
    await expect(release).toBeEnabled();
    await release.click();
    const link = releases.getByTestId("handover-link");
    await expect(link).toBeVisible();
    const pack = await customer.newPage();
    await pack.goto(await link.getAttribute("href"));
    const packContent = pack.getByTestId("handover-pack-page");
    await packContent.getByRole("button", { name: "Acknowledge receipt" }).click();
    await expect(packContent.getByRole("status")).toContainText("Receipt acknowledged");
  } finally {
    await Promise.all([phone.close(), desktop.close(), customer.close()]);
  }
});
