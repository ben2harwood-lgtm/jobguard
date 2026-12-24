// CW-26 and CW-26b: the straight-through quote at 360px on the 18 Dec kitchen sentence, from Today to the Send button showing.
// Counts every tap and typed field. One button on the check screen ("Looks right, show me the quote") saves the review,
// confirms the scope, saves the quote and opens its preview; nothing is sent.
// Run against the V2 local stack: V2_TEST_ORIGIN=… node --test tools/v2/straight-quote.browser.test.mjs
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce, v2Origin } from "./test/browser-session.mjs";

const WAIT = { timeout: 120_000 };
// The sentence from the 18 Dec phone walk (complete-works platform grade).
const SENTENCE = "Kitchen job for Mrs Patel at 12 Oak Road. Rip out the old units, about 400 quid. Fit new units 1800. Tile the splashback 350. Skip hire 280. Make good and clean up 150.";
let browser, session;
before(async () => { browser = await launchV2Browser(); session = await signInOnce(browser, { jobTitle: null, localPart: "second-builder" }); });
after(async () => browser?.close());

test("CW-26: the 18 Dec sentence goes from Today to Send in one check-screen button, and nothing is sent", { timeout: 900_000 }, async () => {
  const context = await browser.newContext({ storageState: session.storageState, viewport: { width: 360, height: 780 } });
  try {
    const page = await context.newPage();
    const actions = [];
    const tap = async (locator, what) => { await locator.scrollIntoViewIfNeeded(); await locator.click(); actions.push(`tap: ${what}`); };
    const type = async (locator, value, what) => { await locator.scrollIntoViewIfNeeded(); await locator.fill(value); actions.push(`typed: ${what}`); };
    const sent = [];
    page.on("request", request => { if (request.method() === "POST" && /\/quotes\/(delivery|pilot-send)/u.test(request.url())) sent.push(request.url()); });

    await page.goto(`${v2Origin()}/today`);
    await tap(page.getByTestId("say-new-job"), "Say a new job");
    await page.waitForURL(url => url.pathname === "/jobs/new", WAIT);
    await type(page.locator("textarea").first(), SENTENCE, "the job, as said");
    await tap(page.getByRole("button", { name: "Make my draft" }), "Make my draft");
    await tap(page.getByRole("button", { name: "Check and edit my draft" }), "Check and edit my draft");
    await page.waitForURL(url => url.pathname.endsWith("/review"), WAIT);
    const straight = page.getByTestId("straight-quote");
    await expect(straight).toBeVisible(WAIT);

    // The check screen, as today without CW-01: the trailing figures stay in the descriptions and need typing.
    // "Make good" and "clean up 150" came out as two rows; the builder keeps one at £150 and dismisses the other.
    for (const [row, price] of [["Rip out the old units", "400"], ["Fit new units 1800", "1800"], ["Tile the splashback 350", "350"], ["Skip hire 280", "280"], ["clean up 150", "150"]]) {
      await type(page.getByLabel(`Price ${row}`, { exact: true }), price, `price ${row}`);
    }
    // CW-08 put Dismiss under the row's own More (layout only), so the builder opens it first: one more tap.
    await tap(page.getByText("More for Make good", { exact: true }), "More for Make good");
    await tap(page.getByRole("button", { name: "Dismiss Make good", exact: true }), "Dismiss Make good");
    for (const answer of await page.getByLabel(/^Answer /u).all()) await type(answer, "Yes, included", `answer ${await answer.getAttribute("aria-label")}`);

    // The short customer step: name and address come from the words; only what is missing is typed.
    const details = page.getByTestId("straight-details");
    await expect(details).toBeVisible();
    await expect(details.getByLabel("Customer name")).toHaveValue("Mrs Patel");
    await expect(details.getByLabel("Site address, first line")).toHaveValue("12 Oak Road");
    await type(details.getByLabel("Customer email"), "mrs.patel@example.invalid", "customer email");
    await type(details.getByLabel("Town"), "Leeds", "town");
    await type(details.getByLabel("Postcode"), "LS1 1AA", "postcode");

    // CW-26b: the button also accepts the five priced rows still proposed, and says so above it.
    await expect(page.getByTestId("straight-accepts")).toHaveText("This also accepts the 5 rows above that you haven't accepted yet.");
    // One button, at least 48px, with the nothing-sent line under it and the old buttons under More.
    await expect(page.getByTestId("straight-nothing-sent")).toHaveText("Nothing is sent until you press Send.");
    await expect(page.getByTestId("straight-more")).toContainText("Save review");
    assert.ok((await straight.boundingBox()).height >= 48, "the button is at least 48px high");
    await tap(straight, "Looks right, show me the quote");

    // The Work page saves the quote and opens the preview by itself, then brings Send into view.
    await page.waitForURL(url => url.pathname.endsWith("/work"), WAIT);
    const preview = page.getByLabel("Quote preview");
    await expect(preview).toBeVisible(WAIT);
    const send = page.getByRole("button", { name: "Simulate sending this quote" });
    await expect(send).toBeVisible(WAIT);
    await expect(send).toBeInViewport(WAIT);
    await expect(page.getByLabel("Confirmed recipient")).toHaveValue("mrs.patel@example.invalid");
    assert.deepEqual(sent, [], "nothing was sent");

    const taps = actions.filter(action => action.startsWith("tap")).length, typed = actions.length - taps;
    console.log(`CW-26 count without CW-01: ${taps} taps + ${typed} typed fields = ${actions.length}\n${actions.join("\n")}`);
    // 21 without CW-01: 20 measured 20 Dec (25 before CW-26b's accept), plus CW-08's tap to open the row's More before
    // Dismiss. With CW-01 and CW-02 the four said prices are pre-filled behind one "Yes, all these prices are right" tap
    // and "Make good and clean up 150" stays one row: about 12.
    assert.equal(actions.length, 21, actions.join("\n"));
  } finally { await context.close(); }
});
