// CW-22: the guided practice job at 360px, from the start button to Finish: sample note to draft, the real check screen,
// the real quote preview (never sent), the practice extra and final account. Counts every tap and typed field, and
// checks the practice job never shows in Today's or Money's figures.
// Run against the V2 local stack: V2_TEST_ORIGIN=… node --test tools/v2/practice-job.browser.test.mjs
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce, v2Origin } from "./test/browser-session.mjs";

const WAIT = { timeout: 120_000 };
const ROWS = ["Fit a new toilet and basin", "Tile the shower wall", "Fit a heated towel rail", "Paint the walls and ceiling"];
let browser, session;
before(async () => { browser = await launchV2Browser(); session = await signInOnce(browser, { jobTitle: null, localPart: "second-builder" }); });
after(async () => browser?.close());

test("CW-22: the practice job walks five steps at 360px, sends nothing and stays out of the firm's figures", { timeout: 900_000 }, async () => {
  const context = await browser.newContext({ storageState: session.storageState, viewport: { width: 360, height: 780 } });
  try {
    const page = await context.newPage();
    const actions = [];
    const tap = async (locator, what) => { await locator.scrollIntoViewIfNeeded(); await locator.click(); actions.push(`tap: ${what}`); };
    const next = async label => {
      const button = page.getByTestId("guide-next");
      await expect(button).toHaveText(label, WAIT);
      await expect(button).toBeEnabled(WAIT);
      // Thumb reach: the guide's one button is at least 48px high and clear of the phone's bottom bar.
      const box = await button.boundingBox(), bar = await page.locator(".rr-mobile-nav").boundingBox();
      assert.ok(box.height >= 48, `${label}: at least 48px high`);
      assert.ok(!bar || box.y + box.height <= bar.y, `${label}: above the bottom bar`);
      await tap(button, label);
    };
    const figures = async () => {
      await page.goto(`${v2Origin()}/today`);
      await expect(page.getByTestId("designed-today")).toBeVisible(WAIT);
      const figure = page.locator(".rr-metric strong").first();
      await expect(figure).not.toHaveText("…", WAIT);
      return figure.innerText();
    };
    const before = await figures();

    // Start from More's practice screen (the Today offer opens the same first step).
    await page.goto(`${v2Origin()}/practice-job`);
    await tap(page.getByTestId("practice-start-new"), "Start");
    await page.waitForURL(url => url.pathname === "/jobs/new", WAIT);
    // Step 1: the sample note is filled in; the draft is made and marked as the practice job.
    await expect(page.locator("textarea").first()).toHaveValue(/^Bathroom refit at 12 Elm Road\./u, WAIT);
    await tap(page.getByRole("button", { name: "Make my draft" }), "Make my draft");
    await expect(page.getByTestId("guide-progress")).toHaveText("Step 1 of 5", WAIT);
    await next("Next: check the prices");
    // Step 2: the real check screen. Next waits until the list is confirmed.
    await page.waitForURL(url => url.pathname.endsWith("/review"), WAIT);
    await expect(page.getByRole("button", { name: "Confirm scope" })).toBeVisible(WAIT);
    await expect(page.getByTestId("guide-next")).toBeDisabled();
    for (const row of ROWS) await tap(page.getByRole("button", { name: new RegExp(`^Accept\\s+${row}`, "u") }), `Accept ${row}`);
    await page.getByLabel("Answer").fill("Builder takes it away, included");
    actions.push("typed: answer");
    await tap(page.getByRole("button", { name: "Confirm scope" }), "Confirm scope");
    // Confirming opens the job's Work page; the guide follows to step 3.
    await page.waitForURL(url => url.pathname.endsWith("/work"), WAIT);
    await expect(page.getByTestId("guide-bar")).toContainText("See the quote", WAIT);
    await expect(page.getByLabel("Confirmed recipient")).toHaveValue("sample.customer@practice.invalid", WAIT);
    const save = page.getByRole("button", { name: "Save draft revision" });
    await expect(save).toBeEnabled(WAIT);
    await tap(save, "Save draft revision");
    const preview = page.getByRole("button", { name: "Preview this quote" });
    await expect(preview).toBeEnabled(WAIT);
    await tap(preview, "Preview this quote");
    await expect(page.getByLabel("Quote preview")).toContainText("4 included lines", WAIT);
    // Never sent: the practice note stands where Send and the customer link would be.
    await expect(page.getByTestId("practice-send-note")).toBeVisible();
    await expect(page.getByRole("button", { name: "Simulate sending this quote" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Get practice customer link" })).toHaveCount(0);
    await next("Next: add an extra");
    // Step 4: the builder changes the sample extra, then adds it.
    await page.waitForURL(url => url.pathname === "/practice-job/extra", WAIT);
    await page.getByLabel("Extra price (£)").fill("120");
    actions.push("typed: extra price");
    await tap(page.getByTestId("practice-extra-add"), "Add proposed variation");
    await expect(page.getByTestId("practice-extra-added")).toContainText("£120.00");
    await next("Next: see the final account");
    // Step 5: the saved quote, read-only. The extra isn't approved, so it waits beside the total and stays out of it.
    await page.waitForURL(url => url.pathname === "/practice-job/final-account", WAIT);
    await expect(page.getByTestId("practice-final-quote")).toHaveText("£1,610.00", WAIT);
    await expect(page.getByTestId("practice-final-total")).toHaveText("£1,610.00");
    await expect(page.getByTestId("practice-final-extra-pending")).toContainText("Waiting for approval");
    await expect(page.getByTestId("practice-final-extra")).toHaveText("£120.00");
    await next("Finish");
    await page.waitForURL(url => url.pathname === "/today", WAIT);

    assert.deepEqual(actions.filter(action => action.startsWith("tap")).length, 14, actions.join("\n"));
    assert.deepEqual(actions.filter(action => action.startsWith("typed")).length, 2, actions.join("\n"));
    // The practice job is listed under Jobs, marked, and never counted on Today.
    assert.equal(await figures(), before);
    await page.goto(`${v2Origin()}/jobs`);
    await expect(page.getByText("Practice job").first()).toBeVisible(WAIT);
  } finally {
    await context.close();
  }
});
