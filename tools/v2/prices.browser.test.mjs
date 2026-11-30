// V2-Q92-UI: Your prices, against the checked V2 server (including the HTTPS phone-mode server).
// A rate added on the screen prices a quote line through the same price book rule a quote uses.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce, v2Context } from "./test/browser-session.mjs";

let origin, browser, storageState;
before(async () => {
  browser = await launchV2Browser();
  ({ origin, storageState } = await signInOnce(browser));
});
after(async () => browser?.close());

for (const width of [360, 1280]) {
  test(`Q92-UI add a price, see it price a quote line, change it, stop using it at ${width}px`, { timeout: 120_000 }, async () => {
    // A made-up word keeps this run's rate apart from any other rate in the shared practice firm.
    const tag = `zq${randomBytes(3).toString("hex").replace(/[0-9]/gu, "x")}`;
    const name = `Socket ${tag}`, line = `Fit six socket ${tag} in the kitchen`;
    const context = await v2Context(browser, storageState, width);
    try {
      const page = await context.newPage(), foreign = [], errors = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("request", request => { if (new URL(request.url()).origin !== origin) foreign.push(request.url()); });
      const response = await page.goto(`${origin}/prices`);
      assert.equal(response?.status(), 200);
      const main = page.getByRole("main"), content = main.getByTestId("prices-content");
      await expect(main.getByRole("heading", { name: "Your prices", exact: true }).first()).toBeVisible();
      await expect(content.getByRole("button", { name: "Add a price", exact: true })).toBeVisible();

      async function check(expected) {
        const checker = content.getByTestId("check-line");
        await checker.getByLabel("Quote line", { exact: true }).fill(line);
        await checker.getByRole("combobox", { name: /^Trade/u }).selectOption("Electrics");
        await checker.getByLabel("Priced by", { exact: true }).fill("each");
        await checker.getByRole("button", { name: "Check this line", exact: true }).click();
        await expect(checker.getByTestId("check-result")).toContainText(expected);
      }

      await check("Needs a price: none of your prices fits this line.");

      await content.getByRole("button", { name: "Add a price", exact: true }).click();
      const form = content.getByTestId("rate-form");
      await form.getByRole("button", { name: "Add this price", exact: true }).click();
      await expect(form.getByRole("alert")).toContainText("Give the price a name");
      await form.getByRole("combobox", { name: /^Trade/u }).selectOption("Electrics");
      await form.getByLabel("Name", { exact: true }).fill(name);
      await form.getByLabel("Price (£)", { exact: true }).fill("65");
      await form.getByRole("button", { name: "Add this price", exact: true }).click();
      await expect(content.getByRole("status").first()).toContainText(`Added “${name}”`);
      const row = content.getByTestId("rate-row").filter({ hasText: name });
      await expect(row).toContainText("£65.00 each");
      await check(`Priced from your prices: ${name}, £65.00.`);

      await row.getByRole("button", { name: `Change ${name}`, exact: true }).click();
      await content.getByTestId("rate-form").getByLabel("Price (£)", { exact: true }).fill("70");
      await content.getByRole("button", { name: "Keep the change", exact: true }).click();
      await expect(row).toContainText("£70.00 each");
      await page.reload();
      await expect(content.getByTestId("rate-row").filter({ hasText: name })).toContainText("£70.00 each");
      await check(`Priced from your prices: ${name}, £70.00.`);

      for (const button of await content.getByRole("button").all()) {
        const bounds = await button.boundingBox();
        assert.ok(bounds && bounds.height >= 44 && bounds.width >= 44, `Tap target too small: ${await button.innerText()}`);
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
      if (process.env.V2_TEST_SCREENSHOTS) {
        await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, `v2-q92-ui-prices-${width}.png`), fullPage: true });
      }

      await content.getByTestId("rate-row").filter({ hasText: name }).getByRole("button", { name: `Stop using ${name}`, exact: true }).click();
      await content.getByRole("dialog", { name: `Stop using ${name}` }).getByRole("button", { name: "Stop using it", exact: true }).click();
      await expect(content.getByRole("status").first()).toContainText(`Stopped using “${name}”`);
      await expect(content.getByTestId("rate-row").filter({ hasText: name })).toHaveCount(0);
      await check("Needs a price: none of your prices fits this line.");

      assert.deepEqual(foreign, []);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}
