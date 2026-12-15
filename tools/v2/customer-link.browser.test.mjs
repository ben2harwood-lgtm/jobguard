// Q99 V2-CUST-LINK: on the V2 rehearsal, the builder gets a practice customer link for a two-room job, a separate
// customer browser signs in with it, reads that quote and accepts it, and the builder sees the acceptance.
// Use the V2 journey stack, separate from the seed suite. One builder sign-in is reused at both widths.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { createWorkspaceApplication } from "../../apps/api/dist/workspace/index.js";
import { M1_QUOTE_POLICY } from "../../packages/core/dist/index.js";
import { DEMO_TENANT_ID } from "../../packages/db/dist/index.js";
import { expect as baseExpect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { validateSettings } from "./settings.mjs";
import { launchV2Browser, signInOnce, v2Context, v2Origin } from "./test/browser-session.mjs";

const { settings } = validateSettings({});
const expect = baseExpect.configure({ timeout: 60_000 });
const runtime = new Pool({ connectionString: settings.DATABASE_URL, max: 2 });
const screenshots = process.env.V2_TEST_SCREENSHOTS;
const customer = { version: "customer.v1", type: "person", name: "Fictional Room Customer",
  email: "customer@jobguard-v2.invalid", phone: "+447700900042" };
let browser, session, sessionId;

before(async () => {
  // The in-process draft save needs the same room layout support as the V2 web server.
  process.env.JOBGUARD_LOCAL_V2 = "1";
  browser = await launchV2Browser();
  session = await signInOnce(browser);
  sessionId = session.storageState.cookies.find(cookie => cookie.name === "jg_session")?.value;
  assert.ok(sessionId, "the builder must hold a practice session");
});
after(async () => { await browser?.close(); await runtime.end(); });

// A typed job with two rooms, reviewed, confirmed and priced, with a fictional customer. The builder previews it in the page.
async function roomJob(width) {
  const { capture, quote, parties } = createWorkspaceApplication({ pool: runtime, sessionId });
  const items = [
    ["Tile the bathroom floor", "Bathroom", "Tiling", "£90.00"],
    ["Clean the bathroom", "Bathroom", "Other", "£20.00"],
    ["Paint the kitchen walls", "Kitchen", "Decorating", "£100.00"],
    ["Clean the kitchen", "Kitchen", "Other", "£30.00"],
  ];
  const saved = await capture.create({
    contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: randomUUID(), fixtureId: "v2-c2-draft-editing",
    source: { kind: "text", text: [`JOB: Fictional two-room refresh ${width}`,
      ...items.map(([description, , , rate]) => `ITEM: ${description} | QTY: 1 | UNIT: item | RATE: ${rate}`)].join("\n") },
  });
  const job = saved.jobId;
  const review = await capture.save(job, {
    contractVersion: "proposal_review_command_v1", expectedRevision: 0,
    review: {
      version: "proposal_review_v1", jobId: job, proposalId: saved.proposalId, reviewId: saved.reviewId, revision: 0,
      questions: saved.proposal.questions.map(({ question }) => ({ id: randomUUID(), question: question.value, blocking: true,
        disposition: "answered", answer: "The fictional builder will clear both rooms." })),
      lines: saved.proposal.lines.map(line => {
        const [, room, category] = items.find(([description]) => description === line.description.value);
        return { id: line.id, scopeItemId: line.scopeItemId, origin: "proposal", description: line.description.value, room, category,
          quantity: line.quantity.value, unit: line.unit.value, unitPricePence: line.unitPricePence.value, disposition: "accepted",
          dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: line.sourceExcerpt };
      }),
    },
  });
  await capture.confirm(job, { contractVersion: "proposal_review_confirm_v1", commandId: randomUUID(), expectedRevision: review.review.revision });
  const { scope } = await quote.get(job);
  // Same customer wording, distinct scope identities. Keep fixture order independent of the database's row order.
  const lines = items.map(([description, , category]) => ({
    ...scope.find(line => line.description === description), id: randomUUID(), origin: "captured",
    description: description.startsWith("Clean ") ? "Clean up" : description,
    included: true, exclusionReason: null, discountPercent: "0", taxTreatment: M1_QUOTE_POLICY.taxTreatment,
    rateProvenance: "entered", category, region: null,
  }));
  await quote.save(job, {
    contractVersion: "quote_draft_command_v1", draftId: randomUUID(), expectedRevision: 0,
    currency: M1_QUOTE_POLICY.currency, taxPolicyVersion: M1_QUOTE_POLICY.taxPolicyVersion,
    lines, sections: ["Bathroom", "Kitchen"].map(name => ({
      name, mode: name === "Bathroom" ? "room_total" : "itemised",
      scopeItemIds: lines.filter((_, index) => items[index][1] === name).map(line => line.scopeItemId),
    })),
  });
  const view = await parties.view({ sessionId }, job);
  await parties.command({ sessionId }, job, {
    version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(), expectedJobRevision: view.jobRevision,
    expectedBindingId: null, customer, customerRef: null,
    site: { version: "site.v1", addressLines: ["9 Make-Believe Row"], town: "Sampleford", postcode: "ZY1 0AA" },
    savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
    payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
  });
  return job;
}

async function shot(page, name) {
  if (!screenshots) return;
  await mkdir(screenshots, { recursive: true });
  await page.screenshot({ path: join(screenshots, name), fullPage: true });
}

for (const width of [1280, 360]) {
  test(`Q99: a V2 room quote goes to a separate customer browser by practice link and comes back accepted (${width})`, async () => {
    const job = await roomJob(width);
    const builder = await v2Context(browser, session.storageState, width);
    const visitor = await browser.newContext({ viewport: { width, height: 900 }, ignoreHTTPSErrors: true });
    try {
      const page = await builder.newPage();
      page.setDefaultTimeout(180_000);
      await page.goto(`${v2Origin()}/jobs/${job}#quote`);
      // The editor loads its saved draft first; Preview stays disabled until then.
      await expect(page.getByRole("button", { name: "Preview this quote", exact: true })).toBeEnabled({ timeout: 180_000 });
      const click = async name => {
        const button = page.getByRole("button", { name, exact: true });
        await expect(button).toBeEnabled();
        await button.click();
      };
      await click("Preview this quote");
      const issued = page.waitForResponse(response => response.url().endsWith("/shadow-demo/customer-link"));
      await click("Get practice customer link");
      assert.equal((await issued).status(), 200, "the V2 rehearsal issues the practice customer link");
      const link = await page.getByLabel("Practice customer link — nothing emailed or texted").inputValue();
      assert.match(link, /\/customer\/sign-in#/u);
      await shot(page, `q99-builder-link-${width}.png`);

      // The customer has its own browser: no builder cookie, nothing shared.
      const separate = await visitor.newPage();
      separate.setDefaultTimeout(180_000);
      await separate.goto(new URL(link, v2Origin()).href);
      await separate.getByRole("button", { name: "Sign in", exact: true }).click();
      await separate.getByRole("link", { name: "Review your quote", exact: true }).click();
      const quote = separate.getByRole("main");
      const rooms = quote.getByTestId("quote-room");
      await expect(rooms.getByRole("heading")).toHaveText(["Bathroom", "Kitchen"]);
      const bathroom = quote.getByRole("region", { name: "Bathroom", exact: true });
      const kitchen = quote.getByRole("region", { name: "Kitchen", exact: true });
      await expect(bathroom.getByRole("heading", { name: "Bathroom", exact: true })).toBeVisible();
      await expect(kitchen.getByRole("heading", { name: "Kitchen", exact: true })).toBeVisible();
      await expect(bathroom.getByText(/Tile the bathroom floor/u)).toBeVisible();
      await expect(kitchen.getByText(/Paint the kitchen walls/u)).toBeVisible();
      await expect(bathroom.getByRole("listitem")).toHaveText(["Tile the bathroom floor: 1 item", "Clean up: 1 item"]);
      await expect(bathroom.getByText("Room total £110.00", { exact: true })).toBeVisible();
      await expect(kitchen.getByRole("listitem")).toHaveText(["Paint the kitchen walls: 1 item — £100.00", "Clean up: 1 item — £30.00"]);
      await expect(quote.getByText(/Total £288\.00/u)).toBeVisible();
      // Chromium sends the Secure customer cookie on CI loopback. APIRequestContext may omit it.
      const builderRoute = await separate.evaluate(async id => {
        const response = await fetch(`/api/jobs/${id}/quotes`, { cache: "no-store" });
        return [response.status, await response.json()];
      }, job);
      assert.deepEqual(builderRoute, [401, { code: "UNAUTHENTICATED" }],
        "the customer cookie never opens the builder's quote route");
      await shot(separate, `q99-customer-quote-${width}.png`);
      await separate.getByRole("button", { name: "Accept this quote", exact: true }).click();
      await expect(separate.getByText("You accepted this quote.", { exact: true })).toBeVisible();
      await separate.reload();
      await expect(quote.getByText("This quote is accepted.", { exact: true })).toBeVisible();
      await expect(rooms.getByRole("heading")).toHaveText(["Bathroom", "Kitchen"]);
      await shot(separate, `q99-customer-accepted-${width}.png`);

      await page.bringToFront();
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(page.getByText("Customer accepted: authenticated customer", { exact: true })).toBeVisible();
      await shot(page, `q99-builder-accepted-${width}.png`);
    } catch (error) {
      for (const [index, open] of [...builder.pages(), ...visitor.pages()].entries()) await shot(open, `q99-failure-${width}-${index}.png`);
      throw error;
    } finally {
      await builder.close();
      await visitor.close();
    }
  });
}
