// V2-G2 (Q56): the Handover screen at 360px. Run against the checked V2 seed, using the launcher's web or HTTPS phone origin.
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

test("V2-G2 handover at 360px: tick, preview, save, then version 1 in the history after reload", { timeout: 300_000 }, async () => {
  const context = await v2Context(browser, ownerState, 360);
  try {
    const page = await context.newPage();
    await page.goto(`${origin}/jobs/${jobId}/records`);
    await pageApi(page, `/api/jobs/${jobId}/quotes/activation`, { method: "POST",
      data: { version: "practice-activation-command.v1", commandId: randomUUID(), scenario: "no_charge" } });
    await page.getByRole("link", { name: "Handover", exact: true }).click();
    const screen = page.getByTestId("handover");
    await expect(screen).toContainText("Choose what goes in. No amounts go in the customer’s pack.");
    const before = (await pageApi(page, `/api/jobs/${jobId}/handover`)).body.versions.length;
    await screen.getByLabel("What was done").check();
    const firstLine = screen.locator("fieldset").first().locator("label").nth(1);
    await firstLine.locator("input").check();
    const line = (await firstLine.textContent()).trim();
    await screen.getByLabel("Manuals and certificates").check();
    await screen.getByRole("button", { name: "Add a manual or certificate" }).click();
    await screen.getByLabel("Manual or certificate").fill("Electrical certificate");
    await screen.getByLabel("Status").selectOption("still_needed");
    await screen.getByRole("button", { name: "Preview as the customer sees it" }).click();
    const preview = screen.getByRole("region", { name: "Customer preview" });
    await expect(preview).toContainText(line);
    await expect(preview).toContainText("Still needed: Electrical certificate. Your builder will supply it separately.");
    assert.doesNotMatch(await preview.innerText(), /£|pence/u);
    await screen.getByRole("button", { name: "Save this version" }).click();
    await expect(screen.getByRole("status")).toContainText(`Version ${before + 1} saved.`);
    await page.reload();
    const history = page.getByTestId("handover");
    await expect(history).toContainText(`Version ${before + 1} · saved`);
    await history.getByRole("button", { name: `Open version ${before + 1}` }).click();
    await expect(history).toContainText("Still needed: Electrical certificate.");
    for (const button of await history.getByRole("button").all()) { const box = await button.boundingBox(); assert.ok(box.height >= 44, `44px buttons: "${(await button.innerText()).trim()}" is ${box.height}px`); }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no sideways scroll at 360px");
    if (process.env.V2_TEST_SCREENSHOTS) {
      await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, "g2-handover-360.png"), fullPage: true });
    }
  } finally { await context.close(); }
});
