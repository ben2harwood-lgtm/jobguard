// Q104B: the quote-to-paid browser journey on the V2 local stack, at 360 and 1280 px, through the visible controls only.
// A typed quote, the customer accepting that exact version in a separate browser, the work plan, the deposit draft and
// the job finished on site. Every money figure is checked to the penny; a second firm sees none of the job at each
// step; and the only message, the quote, goes to the local catcher. The rest stops at the named blockers below.
import assert from "node:assert/strict";
import { registerVoiceMethodProof } from "./test/one-voice-method.mjs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { expect as baseExpect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce, v2Context, v2Origin } from "./test/browser-session.mjs";

// The launcher serves next dev, which compiles each route on first use and is slow under the job page's polling.
const expect = baseExpect.configure({ timeout: 60_000 });
const slow = { timeout: 180_000 };
const screenshots = process.env.V2_TEST_SCREENSHOTS;
const catcher = "customer@jobguard-v2.invalid";
/**
 * What the journey cannot reach through the screens on v2/main yet. Named in the PR body and sent to the planner.
 * - Final account and Final Check: the Work page's "Build final account" posts to main's /final-account, which refuses
 *   a V2 practice session with 400 REQUEST_BINDING_REFUSED. V2's own route, /api/jobs/{id}/close-out/account (#1330),
 *   has no screen yet.
 * - Final invoice, receipt and Paid: #1362 (V2 final issue through the VAT gate, per-firm numbers, receipts).
 */
export const BLOCKED_AFTER_FINISHED_ON_SITE = ["close-out screens for /close-out/account (#1330)", "#1362"];

/** Whole pence divided half-even, in integers only. */
const halfEven = (numerator, denominator) => {
  const floor = Math.floor(numerator / denominator), rest = numerator - floor * denominator;
  return rest * 2 < denominator ? floor : rest * 2 > denominator ? floor + 1 : floor + (floor % 2);
};
// The typed quote, in pence, and every figure the journey shows from it. Pence that round make the penny checks bite.
const lines = [["Strip wallpaper", 33333], ["Paint walls", 26667], ["Gloss skirting", 12555]];
const net = lines.reduce((sum, [, pence]) => sum + pence, 0); // 72555
const vat = halfEven(net * 20, 100); // 14511, 20% standard rate
const gross = net + vat; // 87066
// Payment schedule: the form's default 30/40/30. Shares are half-even and the last stage takes the remainder.
const deposit = halfEven(net * 30, 100); // 21766 (217.665 rounds to even)
const stage = halfEven(net * 40, 100); // 29022
const completion = net - deposit - stage; // 21767
const isoDaysAhead = days => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const shownDate = iso => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const pounds = pence => `${Math.floor(pence / 100).toLocaleString("en-GB")}.${String(pence % 100).padStart(2, "0")}`;

let browser, builderSession, firmB;
before(async () => {
  browser = await launchV2Browser();
  builderSession = await signInOnce(browser);
  // A second practice firm, as seed.integration.test.mjs uses it. It has no seeded job.
  firmB = await signInOnce(browser, { localPart: "second-builder", jobTitle: null });
});
after(async () => browser?.close());

async function shot(page, name) {
  if (!screenshots) return;
  await mkdir(screenshots, { recursive: true });
  await page.screenshot({ path: join(screenshots, name), fullPage: true });
}

/** Firm B, signed in to its own practice firm, gets nothing back for firm A's job: no page, no figures, no records. */
async function firmBSeesNothing(context, jobId, step) {
  const page = await context.newPage();
  try {
    await page.goto(`${v2Origin()}/jobs/${jobId}/work`);
    const routes = [`/api/jobs/${jobId}`, `/api/jobs/${jobId}/proposal`, `/api/jobs/${jobId}/parties`, `/api/jobs/${jobId}/quotes`,
      `/api/jobs/${jobId}/quotes/acceptance`, `/api/jobs/${jobId}/payment-schedule`, `/api/v2-backend/jobs/${jobId}/work-plan`,
      `/api/jobs/${jobId}/final-account`, `/api/jobs/${jobId}/final-check`, `/api/jobs/${jobId}/customer-invoices`];
    const answers = await page.evaluate(async paths => Promise.all(paths.map(async path => {
      const response = await fetch(path, { cache: "no-store" });
      return [path, response.status, await response.text()];
    })), routes);
    for (const [path, status, body] of answers) {
      assert.ok([403, 404].includes(status), `${step}: firm B read ${path} with ${status}`);
      for (const secret of ["Q104B", "Strip wallpaper", "725.55", "72555", "870.66", "217.66"]) {
        assert.ok(!body.includes(secret), `${step}: firm B's ${path} answer shows ${secret}`);
      }
    }
    const text = await page.locator("body").innerText();
    for (const secret of ["Q104B", "Strip wallpaper", "£725.55", "£870.66"]) assert.ok(!text.includes(secret), `${step}: firm B's page shows ${secret}`);
  } finally { await page.close(); }
}

for (const width of [360, 1280]) {
  test(`Q104B: typed quote to finished on site on one practice job at ${width}px, penny-exact, firm B sees nothing`, async () => {
    const builder = await v2Context(browser, builderSession.storageState, width);
    const other = await v2Context(browser, firmB.storageState, width);
    const page = await builder.newPage();
    const offOrigin = [];
    builder.on("request", request => { if (new URL(request.url()).origin !== v2Origin()) offOrigin.push(request.url()); });
    // On failure, CI prints the builder's last refused API writes and the page's alerts (no bodies, no secrets).
    const refusedWrites = [];
    builder.on("response", response => {
      const request = response.request();
      if (request.method() !== "GET" && response.status() >= 400 && new URL(response.url()).pathname.startsWith("/api/")) refusedWrites.push(`${request.method()} ${new URL(response.url()).pathname} ${response.status()}`);
    });
    const click = async (name, scope = page) => {
      const button = scope.getByRole("button", { name, exact: true });
      await expect(button).toBeEnabled();
      await button.click();
    };
    let jobId = "";
    try {
      // 1. Typed quote.
      await page.goto(`${v2Origin()}/jobs/new`);
      await page.getByLabel("Work details").fill([`JOB: Q104B practice refresh ${width}`,
        ...lines.map(([description, pence]) => `ITEM: ${description} | £${pounds(pence)}`)].join("\n"));
      await click("Make my draft");
      await click("Check and edit my draft");
      await page.waitForURL(url => /\/jobs\/[0-9a-f-]{36}/u.test(url.pathname), slow);
      if (new URL(page.url()).pathname.endsWith("/review")) {
        await page.getByRole("link", { name: "Open the full job", exact: true }).click();
        await page.waitForURL(url => url.pathname.endsWith("/work"), slow);
      }
      jobId = new URL(page.url()).pathname.split("/")[2];
      await expect(page.getByText("Details needed — add a customer and site before previewing a quote or switching live.")).toBeVisible(slow);
      await page.getByLabel("Customer name", { exact: true }).fill("Q104B Practice Customer");
      // The catcher's own customer address: V2 refuses any other recipient.
      await page.getByLabel("Customer email (fictional, optional)").fill(catcher);
      await page.getByLabel("Premises address", { exact: true }).fill("14 Fictional Lane");
      await page.getByLabel("Town", { exact: true }).fill("Sampleford");
      await page.getByLabel("UK postcode", { exact: true }).fill("ZY1 0AA");
      await click("Save customer and site");
      await expect(page.getByTestId("party-customer")).toHaveText("Q104B Practice Customer", slow);
      for (const [description] of lines) await click(`Accept ${description}`);
      const disposal = page.getByLabel(/Answer Confirm disposal/u);
      if (await disposal.count()) await disposal.fill("Builder removes fictional waste");
      await click("Confirm scope");
      // Under next dev the first /confirm compiles its route (about 30 s here, longer on a busy runner), so the
      // 60 s default wait for "Price the work" was flaky (20 and 22 Dec). Give it the slow wait.
      await expect(page.getByRole("button", { name: "Price the work", exact: true })).toBeEnabled(slow);
      await click("Price the work");
      await expect(page.locator(".quote-editor")).toHaveAttribute("data-quote-ready", "true", slow);
      await expect(page.getByTestId("quote-net")).toHaveText(`£${pounds(net)}`);
      await click("Save draft revision");
      await expect(page.getByTestId("quote-revision")).toHaveText("1", slow);
      const previewed = page.waitForResponse(response => response.url().endsWith(`/api/jobs/${jobId}/quotes/preview`), slow);
      await click("Preview this quote");
      const preview = (await (await previewed).json()).view;
      // Catcher only: the quote document is bound to the catcher's address (V2's outbox refuses any other, v2-local-catcher.ts).
      assert.equal(preview.recipient, catcher);
      await firmBSeesNothing(other, jobId, "typed quote");

      // 2. The customer accepts that exact version, in a separate browser, through the practice link.
      const linked = page.waitForResponse(response => response.url().endsWith(`/api/jobs/${jobId}/shadow-demo/customer-link`), slow);
      const sent = page.waitForResponse(response => response.url().endsWith(`/api/jobs/${jobId}/quotes/delivery/execute`), slow);
      await click("Get practice customer link");
      const delivery = await (await sent).json();
      assert.deepEqual([delivery.recipient, delivery.status, delivery.effects.realExternalActions], [catcher, "simulated_delivery", 0]);
      const issued = await (await linked).json();
      assert.deepEqual([issued.delivery, issued.realExternalActions], ["simulated_delivery", 0]);
      const link = await page.getByLabel("Practice customer link — nothing emailed or texted").inputValue();
      const visitor = await browser.newContext({ viewport: { width, height: 900 }, ignoreHTTPSErrors: true });
      try {
        const customer = await visitor.newPage();
        visitor.on("request", request => { if (new URL(request.url()).origin !== v2Origin()) offOrigin.push(request.url()); });
        await customer.goto(new URL(link, v2Origin()).href);
        await customer.getByRole("button", { name: "Sign in", exact: true }).click();
        await customer.getByRole("link", { name: "Review your quote", exact: true }).click();
        const quote = customer.getByRole("main");
        await expect(quote.getByText(`${preview.reference} · revision 1`, { exact: true })).toBeVisible(slow);
        for (const [description, pence] of lines) await expect(quote.getByText(`${description}: 1 item — £${pounds(pence)}`, { exact: true })).toBeVisible();
        await expect(quote.getByText(`Net £${pounds(net)} · VAT £${pounds(vat)} · Total £${pounds(gross)}`, { exact: true })).toBeVisible();
        await shot(customer, `q104b-customer-quote-${width}.png`);
        await click("Accept this quote", customer);
        await expect(customer.getByText("You accepted this quote.", { exact: true })).toBeVisible();
      } finally { await visitor.close(); }
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(page.getByText("Customer accepted: authenticated customer", { exact: true })).toBeVisible(slow);
      const acceptance = await page.evaluate(async path => (await fetch(path, { cache: "no-store" })).json(), `/api/jobs/${jobId}/quotes/acceptance`);
      // The acceptance binds the exact document the customer saw: its id, version, hash and pence.
      assert.deepEqual(
        [acceptance.activeAcceptance.documentId, acceptance.activeAcceptance.documentVersion, acceptance.activeAcceptance.documentHash,
          acceptance.activeAcceptance.netPence, acceptance.activeAcceptance.totalPence, acceptance.activeAcceptance.method],
        [preview.documentId, 1, preview.contentHash, net, gross, "customer_portal"]);
      await shot(page, `q104b-accepted-${width}.png`);
      await firmBSeesNothing(other, jobId, "customer accepted");

      // 3. Work plan, from the accepted quote's scope, then switched live.
      await page.goto(`${v2Origin()}/jobs/${jobId}/work#work-plan`);
      const plan = page.locator("#work-plan");
      await click("Make the plan");
      await expect(plan.getByText("Accepted plan", { exact: true })).toBeVisible(slow);
      await expect(plan.getByRole("heading", { level: 3 })).not.toHaveCount(0);
      await click("Switch live", plan);
      await expect(plan.getByText("Live plan", { exact: true })).toBeVisible(slow);
      await shot(page, `q104b-plan-${width}.png`);
      await firmBSeesNothing(other, jobId, "work plan");

      // 4. Deposit draft: 30% on acceptance, due at once. A draft is never an invoice and never sent.
      await page.goto(`${v2Origin()}/jobs/${jobId}/money`);
      const schedule = page.getByRole("main").getByRole("region", { name: "Payment schedule" });
      await expect(schedule.getByText(`Accepted quote total: £${pounds(net)} ex-VAT`, { exact: true })).toBeVisible(slow);
      const fields = schedule.locator("fieldset");
      // Stage dates one year out (never far-future dates: the app refuses dates over three years ahead).
      const stageIso = isoDaysAhead(365), completionIso = isoDaysAhead(396);
      await fields.nth(1).getByLabel("Date", { exact: true }).fill(stageIso);
      await fields.nth(2).getByLabel("Date", { exact: true }).fill(completionIso);
      await click("Set payment schedule", schedule);
      await expect(schedule.getByText(`Deposit — £${pounds(deposit)} ex-VAT`, { exact: true })).toBeVisible(slow);
      await expect(schedule.getByText(`Stage — £${pounds(stage)} ex-VAT · due from ${shownDate(stageIso)}; amount fixed once it is due`, { exact: true })).toBeVisible();
      await expect(schedule.getByText(`Completion — £${pounds(completion)} ex-VAT · due from ${shownDate(completionIso)}; amount fixed once it is due`, { exact: true })).toBeVisible();
      await click("Make draft invoice", schedule);
      const draft = schedule.getByTestId("stage-draft");
      await expect(draft).toBeVisible(slow);
      assert.deepEqual((await draft.locator("p").allInnerTexts()).slice(0, 3),
        ["Draft · this is not a VAT invoice · not sent", "Deposit · draft 1", `£${pounds(deposit)} net`]);
      const invoicesAfterDraft = await page.evaluate(async path => (await fetch(path, { cache: "no-store" })).json(), `/api/jobs/${jobId}/customer-invoices`);
      assert.deepEqual(invoicesAfterDraft.invoices, [], "a deposit draft issues no invoice");
      await shot(page, `q104b-deposit-draft-${width}.png`);
      await firmBSeesNothing(other, jobId, "deposit draft");

      // 5. Proof, then finished on site: the last step the screens reach on v2/main.
      await page.goto(`${v2Origin()}/jobs/${jobId}/work#quote`);
      await expect(page.getByRole("heading", { name: "Job started · agreed quote saved", exact: true })).toBeVisible(slow);
      await expect(page.getByTestId("accepted-net")).toHaveText(`£${pounds(net)}`);
      await click("Attach generated practice image");
      await click("Check file integrity");
      await click("Complete this stage");
      await expect(page.getByTestId("stage-status")).toHaveText("Complete", slow);
      await click("Finished on site");
      await expect(page.getByTestId("work-state")).toHaveText("Finished on site", slow);
      await shot(page, `q104b-finished-${width}.png`);
      await firmBSeesNothing(other, jobId, "finished on site");
      // Steps 5 to 9 stop here on v2/main: see BLOCKED_AFTER_FINISHED_ON_SITE at the top of this file.
    } catch (error) {
      for (const [index, open] of [...builder.pages(), ...other.pages()].entries()) await shot(open, `q104b-failure-${width}-${index}.png`);
      const alerts = await page.getByRole("alert").allInnerTexts().catch(() => []);
      console.error(`Q104B failure at ${width}px: refused writes ${JSON.stringify(refusedWrites.slice(-10))}; alerts ${JSON.stringify(alerts.map(text => text.slice(0, 200)))}`);
      throw error;
    } finally {
      await builder.close();
      await other.close();
    }
    assert.deepEqual(offOrigin, [], "every request stays on the practice origin");
  });

  test(`C10 QE-01: Retry after a lost response keeps one line, two deliberate adds keep two at ${width}px`, async () => {
    const builder = await v2Context(browser, builderSession.storageState, width);
    try {
      const page = await builder.newPage();
      const main = page.getByRole("main");
      await page.goto(`${v2Origin()}/jobs/new`);
      await main.getByLabel("Work details").fill(`JOB: Fictional QE-01 room ${width}\nITEM: Paint walls | £200.00`);
      const capture = page.waitForResponse(`${v2Origin()}/api/jobs/capture`, slow);
      await main.getByRole("button", { name: "Make my draft" }).click();
      const captured = await capture;
      assert.equal(captured.status(), 201);
      const { jobId } = await captured.json();
      await page.goto(`${v2Origin()}/jobs/${jobId}/work`);
      await main.getByRole("button", { name: "Accept Paint walls", exact: true }).click(slow);
      await main.getByLabel(/Answer Confirm disposal/u).fill("Builder removes fictional waste");
      await main.getByRole("button", { name: "Confirm scope", exact: true }).click();
      // The Quote link keeps #quote in the URL so a reload reopens this editor.
      await main.getByRole("navigation", { name: "Saved job sections" }).getByRole("link", { name: "Quote" }).click(slow);

      const url = `${v2Origin()}/api/v2-backend/jobs/${jobId}/quotes/lines`;
      const box = main.getByTestId("v2-quote-add-line");
      const pending = box.getByTestId("add-line-unsettled");
      const rows = description => main.getByLabel(`Quantity ${description}`, { exact: true });
      const add = async description => {
        await box.getByLabel("Describe the line to add").fill(description);
        await box.getByRole("button", { name: "Add this line" }).click(slow);
      };

      // Forward the first POST once in Chromium so Secure practice cookies work on CI's HTTP loopback.
      // Lose only its reply, after the real server has committed the line.
      await page.route(url, async route => {
        await page.evaluate(async ({ url, body }) => {
          await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
        }, { url, body: route.request().postData() });
        await route.abort("failed");
      }, { times: 1 });
      const created = page.waitForResponse(url, slow);
      await add("Move the cupboard");
      const first = await created;
      assert.equal(first.status(), 201);
      const receipt = await first.json();
      assert.equal(receipt.replayed, false);
      await expect(pending).toBeVisible();

      const attempts = [];
      page.on("request", request => {
        if (request.url() === url) attempts.push(request.postDataJSON());
      });
      await page.reload();
      await expect(pending).toContainText("An added line may not have saved. Check the list below.", slow);
      await expect(rows("Move the cupboard")).toHaveCount(1);
      assert.equal(attempts.length, 0, "reload must not resend the add");
      const replay = page.waitForResponse(url, slow);
      await pending.getByRole("button", { name: "Retry “Move the cupboard”", exact: true }).click();
      const retried = await replay;
      assert.equal(retried.status(), 200);
      assert.deepEqual(attempts, [first.request().postDataJSON()]);
      assert.deepEqual(await retried.json(), { ...receipt, replayed: true });
      await expect(pending).toHaveCount(0);
      await expect(box.getByRole("status")).toContainText("Move the cupboard added without a price.");
      await expect(rows("Move the cupboard")).toHaveCount(1);

      for (const count of [1, 2]) {
        await add("Fit a shelf");
        await expect(rows("Fit a shelf")).toHaveCount(count);
      }
      assert.equal(attempts.length, 3);
      assert.equal(new Set(attempts.map(command => command.commandId)).size, 3);
      await page.reload();
      await expect(rows("Move the cupboard")).toHaveCount(1, slow);
      await expect(rows("Fit a shelf")).toHaveCount(2);
      await expect(pending).toHaveCount(0);
    } finally {
      await builder.close();
    }
  });
}

registerVoiceMethodProof(() => ({ browser, session: builderSession }));
