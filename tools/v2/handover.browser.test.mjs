// H1 B7: the Handover save step against the checked V2 seed, using the launcher's HTTPS phone origin.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce, v2Context } from "./test/browser-session.mjs";

let browser, session;
before(async () => {
  browser = await launchV2Browser();
  session = await signInOnce(browser);
});
after(async () => browser?.close());

async function checkHandover(width) {
  const { origin, jobId, storageState } = session;
  const context = await v2Context(browser, storageState, width);
  try {
    const page = await context.newPage();
    await page.goto(`${origin}/jobs/${jobId}/records`);
    await page.getByRole("link", { name: "Handover", exact: true }).click();
    const screen = page.getByTestId("handover");
    await expect(screen).toContainText("Choose what goes in. No amounts go in the customer’s pack.");
    const view = await context.request.get(`${origin}/api/jobs/${jobId}/handover`);
    assert.equal(view.status(), 200);
    const { sources, versions } = await view.json();
    const before = versions.length;
    const work = sources.lines.map(row => row.description);
    assert.ok(work.length > 1, "The seeded quote must have multiple lines");
    assert.deepEqual(sources.snags, [], "The seeded job must have no outstanding snags");
    await screen.getByLabel("Contacts", { exact: true }).uncheck();
    await expect(screen.getByRole("button", { name: "Preview as the customer sees it" })).toBeDisabled();
    await expect(screen.getByRole("button", { name: "Save this version" })).toBeDisabled();
    await screen.getByLabel("Contacts", { exact: true }).check();
    await screen.getByLabel("What was done").check();
    await expect(screen.locator("fieldset").first().getByRole("checkbox", { checked: true })).toHaveCount(work.length + 1);
    const firstLine = screen.locator("fieldset").first().locator("label").nth(1);
    await expect(firstLine.locator("input")).toBeChecked();
    const line = (await firstLine.textContent()).trim();
    await screen.getByLabel("Outstanding snags").check();
    await screen.getByLabel("Manuals and certificates").check();
    await screen.getByRole("button", { name: "Add a manual or certificate" }).click();
    await screen.getByLabel("Manual or certificate").fill("Electrical certificate");
    await screen.getByLabel("Status").selectOption("still_needed");
    await screen.getByRole("button", { name: "Preview as the customer sees it" }).click();
    const preview = screen.getByRole("region", { name: "Customer preview" });
    await expect(preview).toContainText(line);
    await expect(preview.getByRole("region", { name: "What was done" }).locator("p")).toHaveText(work);
    await expect(preview.getByRole("region", { name: "Outstanding snags" })).toContainText("None outstanding");
    await expect(preview).toContainText("Still needed: Electrical certificate. Your builder will supply it separately.");
    assert.doesNotMatch(await preview.innerText(), /£|pence/u);
    await screen.getByRole("button", { name: "Save this version" }).click();
    await expect(screen.getByRole("status")).toContainText(`Version ${before + 1} saved.`);
    await page.reload();
    const history = page.getByTestId("handover");
    await expect(history).toContainText(`Version ${before + 1} · saved`);
    await history.getByRole("button", { name: `Open version ${before + 1}` }).click();
    await expect(history.getByRole("region", { name: "What was done" }).locator("p")).toHaveText(work);
    await expect(history.getByRole("region", { name: "Outstanding snags" })).toContainText("None outstanding");
    await expect(history).toContainText("Still needed: Electrical certificate.");
    for (const button of await history.getByRole("button").all()) assert.ok((await button.boundingBox()).height >= 44, "44px buttons");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no sideways scroll at ${width}px`);
    if (process.env.V2_TEST_SCREENSHOTS) {
      await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, `g2-handover-${width}.png`), fullPage: true });
    }
  } finally { await context.close(); }
}

for (const width of [360, 1280]) {
  test(`H1 B7 at ${width}px: tick the handover headers, preview, save and reopen`, { timeout: 120_000 }, () => checkHandover(width));
}
