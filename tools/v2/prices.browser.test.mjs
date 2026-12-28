// V2-Q92-UI: Your prices, against the checked V2 server (including the HTTPS phone-mode server).
// A rate added on the screen prices a quote line through the same price book rule a quote uses.
// CI runs it in the v2-seed job against the loopback launcher (.github/workflows/ci.yml).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce, v2Context } from "./test/browser-session.mjs";

let origin, browser, storageState, switched;
before(async () => {
  browser = await launchV2Browser();
  ({ origin, storageState } = await signInOnce(browser));
  // A second firm's builder, for an account switch in another tab.
  ({ storageState: switched } = await signInOnce(browser, { localPart: "second-builder", jobTitle: null }));
});
after(async () => browser?.close());

for (const width of [360, 1280]) {
  test(`Q92-UI add a price, see it price a quote line, change it, stop using it at ${width}px`, { timeout: 120_000 }, async () => {
    // A made-up word keeps this run's rate apart from any other rate in the shared practice firm.
    const tag = `zq${randomBytes(5).toString("hex").replace(/[0-9]/gu, digit => "ghijklmnop"[Number(digit)])}`;
    const name = `Socket ${tag}`, line = `Fit socket ${tag}`, material = `Adhesive ${tag}`;
    const context = await v2Context(browser, storageState, width);
    try {
      const page = await context.newPage(), foreign = [], errors = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("request", request => { if (new URL(request.url()).origin !== origin) foreign.push(request.url()); });
      const response = await page.goto(`${origin}/prices`);
      assert.equal(response?.status(), 200);
      const main = page.getByRole("main"), content = main.getByTestId("prices-content");
      // Try again as a builder would. On a loaded runner (next dev after the long seed run) the session check can outlast
      // the screen's 4 s limit; the screen then fails safe ("could not check…", prices hidden) and offers Try again once
      // more. The list read can also take longer than 5 s. A saved price must still come back, or this fails.
      const checking = page.getByTestId("prices-checking");
      // One look, not two: textContent() waits for the notice, so if the check finished just after it was counted, this hung.
      const checkState = async () => {
        const [notice] = await checking.allTextContents();
        return notice === undefined ? "shown" : notice.includes("could not check") ? "failed" : "pending";
      };
      async function tryAgainUntilShown(row) {
        for (let attempt = 1; attempt <= 3; attempt++) {
          await checking.getByRole("button", { name: "Try again", exact: true }).click();
          await expect.poll(checkState, { timeout: 15_000 }).not.toBe("pending");
          if (await checkState() === "shown") break;
        }
        await expect(row).toBeVisible({ timeout: 15_000 });
      }
      await expect(main.getByRole("heading", { name: "Your prices", exact: true }).first()).toBeVisible();
      await expect(content.getByRole("button", { name: "Add a price", exact: true })).toBeVisible();

      async function check(expected, { said = "", text = line } = {}) {
        const checker = content.getByTestId("check-line");
        await checker.getByLabel("Quote line", { exact: true }).fill(text);
        await checker.getByRole("combobox", { name: /^Trade/u }).selectOption("Electrics");
        await checker.getByLabel("Priced by", { exact: true }).fill("each");
        await checker.getByLabel("Price you said for one unit (£, optional)", { exact: true }).fill(said);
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
      await check(`Priced from your prices: ${name}, £65.00 a unit.`);
      await check("You said £75.00 a unit, so your said price is used.", { said: "75" });
      await check("this line names more than one item. Split it", { text: `Fit socket ${tag} and switches` });
      await check(`Priced from your prices: ${name}, £65.00 a unit.`);

      // A material with a fractional markup lists its sell price, survives a reload, and opens for a change unaltered.
      await content.getByRole("button", { name: "Add a price", exact: true }).click();
      const materialForm = content.getByTestId("rate-form");
      await materialForm.getByRole("radio", { name: /^Material/u }).check();
      await materialForm.getByRole("combobox", { name: /^Trade/u }).selectOption("Tiling");
      await materialForm.getByLabel("Name", { exact: true }).fill(material);
      await materialForm.getByLabel("Priced by", { exact: true }).fill("bag");
      await materialForm.getByLabel("Your cost (£)", { exact: true }).fill("18");
      await materialForm.getByLabel("Markup (%)", { exact: true }).fill("12.5");
      await materialForm.getByRole("button", { name: "Add this price", exact: true }).click();
      await expect(content.getByRole("status").first()).toContainText(`Added “${material}”`);
      await expect(content.getByTestId("rate-row").filter({ hasText: material })).toContainText("£18.00 cost + 12.5% = £20.25 per bag");
      await page.reload();
      const materialRow = content.getByTestId("rate-row").filter({ hasText: material });
      await expect(materialRow).toContainText("£20.25 per bag");
      await materialRow.getByRole("button", { name: `Change ${material}`, exact: true }).click();
      await expect(content.getByTestId("rate-form").getByLabel("Markup (%)", { exact: true })).toHaveValue("12.5");
      await content.getByRole("button", { name: "Keep the change", exact: true }).click();
      await expect(content.getByTestId("rate-row").filter({ hasText: material })).toContainText("£20.25 per bag");
      await check(`Priced from your prices: ${name}, £65.00 a unit.`);

      await row.getByRole("button", { name: `Change ${name}`, exact: true }).click();
      await content.getByTestId("rate-form").getByLabel("Price (£)", { exact: true }).fill("70");
      await content.getByRole("button", { name: "Keep the change", exact: true }).click();
      await expect(row).toContainText("£70.00 each");
      // The £65 answer came from the old book, so it is gone rather than shown beside the new price.
      await expect(content.getByTestId("check-result")).toHaveCount(0);
      await page.reload();
      await expect(content.getByTestId("rate-row").filter({ hasText: name })).toContainText("£70.00 each");
      await check(`Priced from your prices: ${name}, £70.00 a unit.`);

      // Another tab saves first: this tab keeps its typed change and is shown the saved price to choose from.
      await content.getByTestId("rate-row").filter({ hasText: name }).getByRole("button", { name: `Change ${name}`, exact: true }).click();
      const other = await context.newPage();
      try {
        await other.goto(`${origin}/prices`);
        const otherContent = other.getByRole("main").getByTestId("prices-content");
        await otherContent.getByTestId("rate-row").filter({ hasText: name }).getByRole("button", { name: `Change ${name}`, exact: true }).click();
        await otherContent.getByTestId("rate-form").getByLabel("Price (£)", { exact: true }).fill("72");
        await otherContent.getByRole("button", { name: "Keep the change", exact: true }).click();
        await expect(otherContent.getByTestId("rate-row").filter({ hasText: name })).toContainText("£72.00 each");
      } finally { await other.close(); }
      const editing = content.getByTestId("rate-form");
      await editing.getByLabel("Price (£)", { exact: true }).fill("75");
      await editing.getByRole("button", { name: "Keep the change", exact: true }).click();
      await expect(content.getByTestId("rate-conflict")).toContainText("£72.00 each");
      await expect(editing.getByLabel("Price (£)", { exact: true })).toHaveValue("75");
      await content.getByTestId("rate-conflict").getByRole("button", { name: "Use the saved price", exact: true }).click();
      await expect(editing.getByLabel("Price (£)", { exact: true })).toHaveValue("72.00");
      await editing.getByRole("button", { name: "Cancel", exact: true }).click();
      await check(`Priced from your prices: ${name}, £72.00 a unit.`);

      // Back in the tab, the session check passes but the list fails: the £72 answer goes, as it may be out of date.
      // Session checks carry ?purpose=session, so only the list reads match this exact URL.
      const bookUrl = `${origin}/api/v2-backend/price-book`;
      await page.route(bookUrl, route => route.abort());
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(content).toContainText("Your prices could not be loaded just now");
      await expect(content.getByTestId("check-result")).toHaveCount(0);
      await page.unroute(bookUrl);
      await content.getByRole("button", { name: "Try again", exact: true }).click();
      await expect(content.getByTestId("rate-row").filter({ hasText: name })).toContainText("£72.00 each");

      // A "Stop using" confirmation opened before someone else changed the price asks again, showing the new price.
      await content.getByTestId("rate-row").filter({ hasText: name }).getByRole("button", { name: `Stop using ${name}`, exact: true }).click();
      const third = await context.newPage();
      try {
        await third.goto(`${origin}/prices`);
        const thirdContent = third.getByRole("main").getByTestId("prices-content");
        await thirdContent.getByTestId("rate-row").filter({ hasText: name }).getByRole("button", { name: `Change ${name}`, exact: true }).click();
        await thirdContent.getByTestId("rate-form").getByLabel("Price (£)", { exact: true }).fill("73");
        await thirdContent.getByRole("button", { name: "Keep the change", exact: true }).click();
        await expect(thirdContent.getByTestId("rate-row").filter({ hasText: name })).toContainText("£73.00 each");
      } finally { await third.close(); }
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const confirmStop = content.getByRole("dialog", { name: `Stop using ${name}` });
      await expect(confirmStop.getByTestId("retire-changed")).toContainText("It is now £73.00 each");
      await expect(confirmStop.getByRole("button", { name: "Stop using it", exact: true })).toHaveCount(0);
      await confirmStop.getByRole("button", { name: "I have checked it", exact: true }).click();
      await expect(confirmStop.getByTestId("retire-changed")).toHaveCount(0);
      await confirmStop.getByRole("button", { name: "Keep it", exact: true }).click();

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
      await content.getByTestId("rate-row").filter({ hasText: material }).getByRole("button", { name: `Stop using ${material}`, exact: true }).click();
      await content.getByRole("dialog", { name: `Stop using ${material}` }).getByRole("button", { name: "Stop using it", exact: true }).click();
      await expect(content.getByTestId("rate-row").filter({ hasText: material })).toHaveCount(0);
      await check("Needs a price: none of your prices fits this line.");

      // Signing in as another firm's builder in another tab replaces this tab's cookies. The open screen must neither
      // price a line from that firm's book nor save into it: it clears itself and asks for a reload.
      async function switchSession() {
        await context.clearCookies();
        await context.addCookies(switched.cookies);
      }
      await page.reload();
      // Wait for this session's list (the Add button comes with it) before the cookies change.
      await expect(content.getByRole("button", { name: "Add a price", exact: true })).toBeVisible();
      await expect(content.getByTestId("rate-row").filter({ hasText: material })).toHaveCount(0);
      await switchSession();
      await content.getByTestId("check-line").getByLabel("Quote line", { exact: true }).fill(line);
      await content.getByTestId("check-line").getByRole("button", { name: "Check this line", exact: true }).click();
      await expect(page.getByTestId("prices-stale")).toContainText("have been cleared");
      await expect(content.getByTestId("check-result")).toHaveCount(0);
      await expect(content.getByTestId("rate-row")).toHaveCount(0);
      // Loaded as the new session, a form opened there is refused once the cookie changes back.
      await page.getByRole("button", { name: "Reload your prices", exact: true }).click();
      await expect(page.getByTestId("prices-stale")).toHaveCount(0);
      await content.getByRole("button", { name: "Add a price", exact: true }).click();
      const late = content.getByTestId("rate-form");
      await late.getByLabel("Name", { exact: true }).fill(`Late ${tag}`);
      await late.getByLabel("Price (£)", { exact: true }).fill("5");
      await context.clearCookies();
      await context.addCookies(storageState.cookies);
      await late.getByRole("button", { name: "Add this price", exact: true }).click();
      await expect(page.getByTestId("prices-stale")).toBeVisible();
      await page.reload();
      await expect(content.getByRole("button", { name: "Add a price", exact: true })).toBeVisible();
      await expect(content.getByTestId("rate-row").filter({ hasText: `Late ${tag}` })).toHaveCount(0);

      // Signing out elsewhere clears a firm's distinctive rate from this tab: on coming back to it, and on a line check.
      const kept = `Signout ${tag}`;
      await content.getByRole("button", { name: "Add a price", exact: true }).click();
      await content.getByTestId("rate-form").getByLabel("Name", { exact: true }).fill(kept);
      await content.getByTestId("rate-form").getByLabel("Price (£)", { exact: true }).fill("9");
      await content.getByRole("button", { name: "Add this price", exact: true }).click();
      await expect(content.getByTestId("rate-row").filter({ hasText: kept })).toBeVisible();

      // Coming back to the tab hides everything until the session answers, and stays hidden when it never does.
      let release;
      const held = new Promise(resolve => { release = resolve; });
      // The session check (focus, the quiet timer and the first bind) as distinct from the list read.
      const book = `${origin}/api/v2-backend/price-book?purpose=session`;
      await page.route(book, async route => { await held; await route.abort(); });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(page.getByTestId("prices-checking")).toContainText("Checking you are still signed in");
      await expect(page.getByText(kept, { exact: true })).toBeHidden();
      release();
      await expect(page.getByTestId("prices-checking")).toContainText("could not check that you are still signed in");
      await expect(page.getByText(kept, { exact: true })).toBeHidden();
      await page.unroute(book);
      await tryAgainUntilShown(content.getByTestId("rate-row").filter({ hasText: kept }));

      // With the Sent panel open, signing out elsewhere clears the panel along with the prices.
      await page.goto(`${origin}/prices?panel=sent`);
      await expect(page.getByRole("heading", { name: "Your messages" })).toBeVisible();
      await expect(content.getByTestId("rate-row").filter({ hasText: kept })).toBeVisible({ timeout: 15_000 });
      // Signed out in a window beside this one: this window never gains focus, and still clears itself.
      await context.clearCookies();
      await expect(page.getByTestId("prices-stale")).toContainText("You are signed out", { timeout: 15_000 });
      await expect(page.getByText(kept)).toHaveCount(0);
      await expect(page.getByText("Your messages")).toHaveCount(0);
      await context.addCookies(storageState.cookies);
      // A failed check with Sent open closes the panel, so Try again is not left behind an inert modal.
      await page.goto(`${origin}/prices?panel=sent`);
      await expect(page.getByRole("heading", { name: "Your messages" })).toBeVisible();
      await page.route(book, route => route.abort());
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(page.getByTestId("prices-checking")).toContainText("could not check that you are still signed in");
      await expect(page.locator("dialog[open]")).toHaveCount(0);
      await page.unroute(book);
      await tryAgainUntilShown(content.getByTestId("rate-row").filter({ hasText: kept }));
      // A quiet check that fails, with Sent open and no focus at all, hides the page and closes the panel.
      await page.goto(`${origin}/prices?panel=sent`);
      await expect(page.getByRole("heading", { name: "Your messages" })).toBeVisible();
      await page.route(book, route => route.abort());
      await expect(page.getByTestId("prices-checking")).toContainText("could not check that you are still signed in", { timeout: 15_000 });
      await expect(page.getByText(kept, { exact: true })).toBeHidden();
      await expect(page.locator("dialog[open]")).toHaveCount(0);
      await page.unroute(book);
      await tryAgainUntilShown(content.getByTestId("rate-row").filter({ hasText: kept }));
      // One order for every check: an older focus check that answers after a newer quiet check failed never shows
      // the prices again. A quiet check has just gone out, so the next is due about three seconds after this focus.
      await page.waitForRequest(request => request.url() === book, { timeout: 15_000 });
      await page.waitForTimeout(2_000);
      let olderFocus, quietFailed;
      const newerFailed = new Promise(resolve => { quietFailed = resolve; });
      await page.route(book, async route => {
        if (!olderFocus) { olderFocus = route; return; }
        await route.abort();
        quietFailed();
      });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(page.getByTestId("prices-checking")).toContainText("Checking you are still signed in");
      await newerFailed;
      await expect(page.getByTestId("prices-checking")).toContainText("could not check that you are still signed in");
      const olderAnswered = page.waitForResponse(response => response.url() === book);
      await olderFocus.continue();
      assert.equal((await olderAnswered).status(), 200);
      await page.waitForTimeout(500);
      await expect(page.getByTestId("prices-checking")).toContainText("could not check that you are still signed in");
      await expect(page.getByText(kept, { exact: true })).toBeHidden();
      await page.unroute(book);
      await tryAgainUntilShown(content.getByTestId("rate-row").filter({ hasText: kept }));
      // A first load that fails shows no account panel at all; a retry after an account switch shows only the new
      // account, so the earlier firm's Sent panel never sits beside the new firm's prices.
      await page.route(book, route => route.abort());
      await page.goto(`${origin}/prices?panel=sent`);
      await expect(page.getByTestId("prices-checking")).toContainText("could not check that you are still signed in");
      await expect(page.getByTestId("prices-page")).toHaveCount(0);
      await expect(page.getByText("Your messages")).toHaveCount(0);
      await page.unroute(book);
      await switchSession();
      await page.getByTestId("prices-checking").getByRole("button", { name: "Try again", exact: true }).click();
      await expect(content.getByRole("button", { name: "Add a price", exact: true })).toBeVisible();
      await expect(content.getByTestId("rate-row").filter({ hasText: kept })).toHaveCount(0);
      await context.clearCookies();
      await context.addCookies(storageState.cookies);
      await page.goto(`${origin}/prices`);
      const keptRow = content.getByTestId("rate-row").filter({ hasText: kept });
      await expect(keptRow).toBeVisible({ timeout: 15_000 });
      await content.getByTestId("check-line").getByLabel("Quote line", { exact: true }).fill(line);
      await context.clearCookies();
      await content.getByTestId("check-line").getByRole("button", { name: "Check this line", exact: true }).click();
      await expect(page.getByTestId("prices-stale")).toContainText("You are signed out");
      await expect(page.getByText(kept)).toHaveCount(0);
      await context.addCookies(storageState.cookies);
      await page.reload();
      await content.getByTestId("rate-row").filter({ hasText: kept }).getByRole("button", { name: `Stop using ${kept}`, exact: true }).click();
      await content.getByRole("dialog", { name: `Stop using ${kept}` }).getByRole("button", { name: "Stop using it", exact: true }).click();
      await expect(content.getByTestId("rate-row").filter({ hasText: kept })).toHaveCount(0);

      assert.deepEqual(foreign, []);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

// Q-06 shares this suite's two signed-in contexts, including the loopback Secure cookies.
for (const width of [360, 1280]) {
  test(`Q-06 edit and remove a practice import at ${width}px`, { timeout: 120_000 }, async () => {
    const context = await v2Context(browser, storageState, width);
    const tag = randomBytes(5).toString("hex").replace(/[0-9]/gu, n => "abcdefghij"[Number(n)]);
    const name = `Fictional ${tag}`, edited = `Changed ${tag}`;
    try {
      const page = await context.newPage(), foreign = [];
      page.on("request", request => { if (new URL(request.url()).origin !== origin) foreign.push(request.url()); });
      await page.goto(`${origin}/customers/import`);
      const main = page.getByRole("main"), form = main.getByTestId("customer-import");
      await form.getByLabel("Your customer list").fill(`Name,Type,Email\n${name},Person,${tag}@example.invalid`);
      await form.getByRole("button", { name: "Show what Complete Works reads" }).click();
      await form.getByRole("button", { name: "Add 1 customer", exact: true }).click();
      const saved = main.getByTestId("unused-customers");
      const row = saved.getByTestId("unused-customer").filter({ hasText: tag });
      await row.getByRole("button", { name: "Edit" }).click();
      await row.getByLabel("Name", { exact: true }).fill(edited);
      await row.getByLabel("Practice email").fill("practice@example.com");
      await row.getByRole("button", { name: "Save changes" }).click();
      await expect(row.getByRole("alert")).toContainText(".invalid");
      await row.getByLabel("Practice email").fill(`${tag}@example.invalid`);
      await row.getByRole("button", { name: "Save changes" }).click();
      await expect(row.getByText(edited, { exact: true })).toBeVisible();
      await page.reload();
      await expect(row).toContainText(edited);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
      await row.getByRole("button", { name: "Remove", exact: true }).click();
      await row.getByRole("button", { name: "Confirm removal" }).click();
      await expect(saved.getByRole("status")).toHaveText("Customer removed.");
      await page.reload();
      await expect(saved).toHaveAttribute("aria-busy", "false");
      await expect(saved.getByRole("alert")).toHaveCount(0);
      await expect(row).toHaveCount(0);
      assert.deepEqual(foreign, []);
    } finally { await context.close(); }
  });
}
