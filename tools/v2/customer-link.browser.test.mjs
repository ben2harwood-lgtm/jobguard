// Q99 V2-CUST-LINK: on the V2 rehearsal, the builder gets a practice customer link for a two-room job, a separate
// customer browser signs in with it, reads that quote and accepts it, and the builder sees the acceptance.
// Run on a fresh HTTPS V2 stack (phone mode), before the seed suite. One builder sign-in is reused at both widths.
// Rooms: the issued quote carries room sections, and the customer page shows them, only once #1132 (V2-SQ-E) is on
// v2/main. Until then this test proves the link and does not claim the room layout; the room-heading checks
// (identical wording under two rooms) are added when #1132 lands (desktop review P1 #2 on #1153).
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
import { launchV2Browser, pageApi, signInOnce, v2Context, v2Origin } from "./test/browser-session.mjs";

// QJ-01 (20 Dec): on next dev a job page fires dozens of reads at once, so a read or save can take 20-30 s.
// The checks are unchanged; each one waits for a loaded server rather than 5 s.
const expect = baseExpect.configure({ timeout: 45_000 });

const { settings } = validateSettings({});
const runtime = new Pool({ connectionString: settings.DATABASE_URL, max: 2 });
const screenshots = process.env.V2_TEST_SCREENSHOTS;
const customer = { version: "customer.v1", type: "person", name: "Fictional Room Customer",
  email: "customer@jobguard-v2.invalid", phone: "+447700900042" };
let browser, session, sessionId;

before(async () => {
  browser = await launchV2Browser();
  session = await signInOnce(browser);
  sessionId = session.storageState.cookies.find(cookie => cookie.name === "jg_session")?.value;
  assert.ok(sessionId, "the builder must hold a practice session");
});
after(async () => { await browser?.close(); await runtime.end(); });

// A typed job with two rooms, reviewed, confirmed and priced, with a fictional customer. The builder previews it in the page.
async function roomJob(width) {
  const { capture, quote, parties } = createWorkspaceApplication({ pool: runtime, sessionId });
  const items = [["Tile the bathroom floor", "Bathroom", "Tiling"], ["Paint the kitchen walls", "Kitchen", "Decorating"]];
  const saved = await capture.create({
    contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: randomUUID(), fixtureId: "v2-c2-draft-editing",
    source: { kind: "text", text: [`JOB: Fictional two-room refresh ${width}`,
      ...items.map(([description]) => `ITEM: ${description} | QTY: 1 | UNIT: item | RATE: £120.00`)].join("\n") },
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
  await quote.save(job, {
    contractVersion: "quote_draft_command_v1", draftId: randomUUID(), expectedRevision: 0,
    currency: M1_QUOTE_POLICY.currency, taxPolicyVersion: M1_QUOTE_POLICY.taxPolicyVersion,
    lines: scope.map(line => ({ ...line, id: randomUUID(), origin: "captured", included: true, exclusionReason: null,
      discountPercent: "0", taxTreatment: M1_QUOTE_POLICY.taxTreatment, rateProvenance: "entered",
      category: items.find(([description]) => description === line.description)?.[2] ?? null, region: null })),
  });
  const view = await parties.view({ sessionId }, job);
  await parties.command({ sessionId }, job, {
    version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(), expectedJobRevision: view.jobRevision,
    expectedBindingId: null, customer, customerRef: null,
    site: { version: "site.v1", addressLines: ["9 Make-Believe Row"], town: "Sampleford", postcode: "ZY1 0AA" },
    savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
    payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
  });
  return { job, items };
}

async function shot(page, name) {
  if (!screenshots) return;
  await mkdir(screenshots, { recursive: true });
  await page.screenshot({ path: join(screenshots, name), fullPage: true });
}

for (const width of [1280, 360]) {
  test(`Q99: a V2 room quote goes to a separate customer browser by practice link and comes back accepted (${width})`, async () => {
    const { job, items } = await roomJob(width);
    const builder = await v2Context(browser, session.storageState, width);
    // baseURL lets the customer's own request() reach the builder route below (desktop review P2 #3).
    const visitor = await browser.newContext({ viewport: { width, height: 900 }, ignoreHTTPSErrors: true, baseURL: v2Origin() });
    // The same dev-server wait for page actions, such as waiting for the link's response.
    for (const context of [builder, visitor]) context.setDefaultTimeout(60_000);
    try {
      const page = await builder.newPage();
      await page.goto(`${v2Origin()}/jobs/${job}#quote`);
      // The editor loads its saved draft first; Preview stays disabled until then. On next dev the job page fires about
      // fifty reads at once and the editor reads its quote, activation, delivery and acceptance one after another, so
      // the first load can take 30-40 s (QJ-01, 20 Dec): wait for it rather than for a cold server.
      await expect(page.getByRole("button", { name: "Preview this quote", exact: true })).toBeEnabled({ timeout: 90_000 });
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
      await separate.goto(new URL(link, v2Origin()).href);
      await separate.getByRole("button", { name: "Sign in", exact: true }).click();
      await separate.getByRole("link", { name: "Review your quote", exact: true }).click();
      for (const [description] of items) await expect(separate.getByText(description).first()).toBeVisible();
      await expect(separate.getByText(/Total £288\.00/u)).toBeVisible();
      // From the signed-in customer page, so the customer's Secure cookie goes with it on the loopback origin too
      // (request() would drop it and prove only that an anonymous call is refused).
      const customerRoute = await pageApi(separate, "/api/customer-portal/quote", { method: "POST", data: { version: "customer-quote-read.v1", jobId: job } });
      assert.equal(customerRoute.status, 200, "the same page call carries the customer's session to the customer's own route");
      const builderRoute = await pageApi(separate, `/api/jobs/${job}/quotes`);
      assert.deepEqual([builderRoute.status, builderRoute.body], [401, { code: "UNAUTHENTICATED" }],
        "the customer cookie never opens the builder's quote route");
      await shot(separate, `q99-customer-quote-${width}.png`);
      await separate.getByRole("button", { name: "Accept this quote", exact: true }).click();
      await expect(separate.getByText("You accepted this quote.", { exact: true })).toBeVisible();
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
