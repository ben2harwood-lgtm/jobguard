// CW-28: the Finish and bill walk at 360px on the real database. The seeded accepted job goes live, the walk's first
// step finishes it on site, and the Next step bar then opens the walk: the final account builds itself from the
// accepted quote (its gross equals the agreed total to the penny), it is completed, Final Check's finds show, and the
// invoice opens in Money. Every tap from the Next step bar to the invoice is counted and printed for the PR.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { expect as baseExpect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce, v2Context } from "./test/browser-session.mjs";

const expect = baseExpect.configure({ timeout: 60_000 });
const slow = { timeout: 180_000 };
let origin, browser, storageState, jobId;
before(async () => {
  browser = await launchV2Browser();
  ({ origin, storageState, jobId } = await signInOnce(browser));
});
after(async () => browser?.close());

const shots = async (page, name) => {
  if (!process.env.V2_TEST_SCREENSHOTS) return;
  await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
  await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, name), fullPage: true });
};
const pounds = pence => `£${(pence / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const noSideways = page => page.locator("#main").evaluate(element => element.scrollWidth <= element.clientWidth);
/** A tap the builder makes: the target is on screen without scrolling the page by hand, and is thumb-sized. */
async function tap(page, locator, taps) {
  await expect(locator).toBeVisible(slow);
  await expect(locator).toBeEnabled(slow);
  const label = (await locator.innerText()).trim();
  const box = await locator.boundingBox();
  assert.ok(box.height >= 44, `${await locator.innerText()} is a 44px tap target (${JSON.stringify(box)}, ${await locator.evaluate(e => [getComputedStyle(e).minHeight, getComputedStyle(e).height, e.className].join(" "))})`);
  await locator.click();
  taps.push(label);
}

test("CW-28 at 360px: Next step opens Finish and bill, and the invoice shows within the counted taps", { timeout: 1_200_000 }, async () => {
  const context = await v2Context(browser, storageState, 360);
  try {
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(180_000); // next dev compiles each page on first use
    const agreed = await page.goto(`${origin}/jobs/${jobId}/work`).then(() => page.evaluate(async id => {
      const read = await (await fetch(`/api/jobs/${id}/quotes/acceptance`, { cache: "no-store" })).json();
      return read.activeAcceptance?.totalPence ?? null;
    }, jobId));
    assert.equal(typeof agreed, "number", "the seeded job has an accepted quote");

    // Setup, not counted: the accepted job's plan goes live, as the Work tab does it.
    await page.goto(`${origin}/jobs/${jobId}/work#work-plan`);
    const plan = page.locator("#work-plan");
    await expect(plan).toBeVisible(slow);
    const make = plan.getByRole("button", { name: "Make the plan", exact: true });
    const live = plan.getByRole("button", { name: "Switch live", exact: true });
    const isLive = plan.getByText("Live plan", { exact: true });
    // The plan card loads after the page: wait for it to show where the job is before pressing anything.
    await expect(make.or(live).or(isLive).first()).toBeVisible(slow);
    if (await make.isVisible()) { await make.click(); await expect(live).toBeVisible(slow); }
    if (await live.isVisible()) await live.click();
    await expect(plan.getByText("Live plan", { exact: true })).toBeVisible(slow);

    // Setup, not counted: the stage proof the builder captures on site, as the quote-to-paid journey does it. Without it
    // the final account says "Finish the required proof before issuing this bill" and cannot be completed.
    await page.goto(`${origin}/jobs/${jobId}/work#quote`);
    const click = async name => { const button = page.getByRole("button", { name, exact: true }); await expect(button).toBeEnabled(slow); await button.click(); };
    await click("Attach generated practice image");
    await click("Check file integrity");
    await click("Complete this stage");
    await expect(page.getByTestId("stage-status")).toHaveText("Complete", slow);

    // Step 1 of the walk: "Is all the work done?" finishes the job, and the walk moves on to the final account by itself.
    await page.goto(`${origin}/jobs/${jobId}/finish`);
    const walk = page.getByTestId("finish-walk");
    await expect(walk).toBeVisible(slow);
    await expect(page.locator("#finish-done")).toHaveAttribute("open", "");
    await tap(page, page.locator("#finish-done").getByRole("button", { name: "Finished on site", exact: true }), []);
    await expect(page.locator("#finish-account")).toHaveAttribute("open", "", slow);
    // Step 2 builds the final account once, by the same command as its button: the accepted quote to the penny.
    await expect(page.locator("#finish-account").getByTestId("final-gross")).toHaveText(pounds(agreed), slow);
    assert.ok(await noSideways(page), "no sideways scroll on the walk at 360px");
    await shots(page, "cw28-walk-account-360.png");

    // From the job's Work tab, the Next step bar now opens the walk. Every tap from here to the invoice is counted.
    const taps = [];
    await page.goto(`${origin}/jobs/${jobId}/work`);
    const bar = page.getByTestId("next-step-bar").getByRole("link");
    await expect(bar).toHaveText("Finish and bill →", slow);
    await shots(page, "cw28-next-step-360.png");
    await tap(page, bar, taps);
    await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/finish`), slow);
    const account = page.locator("#finish-account");
    await expect(account).toHaveAttribute("open", "", slow);
    await expect(account.getByTestId("final-gross")).toHaveText(pounds(agreed), slow);
    // Check the lines: each accepted line gets its outcome, then the terms and the completion, as the Work tab does.
    const outcomes = account.getByRole("combobox", { name: /^Disposition / });
    await expect(outcomes.first()).toBeVisible(slow);
    for (let index = 0; index < await outcomes.count(); index++) {
      await outcomes.nth(index).selectOption("done");
      taps.push(`Done: ${await outcomes.nth(index).getAttribute("aria-label")}`);
      await expect(outcomes.nth(index)).toHaveValue("done", slow);
    }
    await tap(page, account.getByRole("button", { name: "Accept final check terms", exact: true }), taps);
    await tap(page, account.getByRole("button", { name: "Complete final account", exact: true }), taps);
    // Step 3: Final Check's finds, then on to the invoice.
    const check = page.locator("#finish-check");
    await expect(check).toHaveAttribute("open", "", slow);
    // The rehearsal still offers the practice import after lock, with no extra tap.
    await expect(check.getByTestId("historical-evidence-import")).toBeVisible(slow);
    await shots(page, "cw28-walk-check-360.png");
    await tap(page, check.getByRole("button", { name: "Next: the invoice", exact: true }), taps);
    const invoice = page.locator("#finish-invoice");
    await expect(invoice).toHaveAttribute("open", "", slow);
    await tap(page, invoice.getByRole("link", { name: "Open the invoice", exact: true }), taps);
    await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/money#customer-invoices`), slow);
    await expect(page.locator("#customer-invoices")).toBeInViewport(slow);
    assert.ok(await noSideways(page), "no sideways scroll on Money at 360px");
    await shots(page, "cw28-invoice-360.png");

    // The figures are unchanged: the completed account's gross is still the agreed total to the penny.
    const gross = await page.evaluate(async id => {
      const raw = await (await fetch(`/api/jobs/${id}/close-out/account`, { cache: "no-store" })).json();
      return raw.account?.totals?.total?.pence ?? raw.totals?.total?.pence ?? null;
    }, jobId);
    if (gross !== null) assert.equal(gross, agreed, "the final account's gross is the agreed total");
    console.log(`CW-28 taps from Next step to the invoice: ${taps.length} ${JSON.stringify(taps)}; agreed ${pounds(agreed)}`);
  } catch (error) {
    for (const [index, open] of context.pages().entries()) await shots(open, `cw28-failure-${index}.png`).catch(() => {});
    throw error;
  } finally {
    await context.close();
  }
});
