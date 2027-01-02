// CW-33: real session-owned live job and real diary/update reads; only the browser clock is fixed.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { createWorkspaceApplication } from "../../apps/api/dist/workspace/index.js";
import { DEMO_TENANT_ID } from "../../packages/db/dist/index.js";
import { M1_QUOTE_POLICY } from "../../packages/core/dist/index.js";
import { validateSettings } from "./settings.mjs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { launchV2Browser, signInOnce, v2Context } from "./test/browser-session.mjs";

const { settings } = validateSettings({});
const runtime = new Pool({ connectionString: settings.DATABASE_URL, max: 2 });
let origin, browser, storageState, jobId;

// Same command recipe as seed.integration.test.mjs's draftForPlan and f1GoLive.
// A displayed status override cannot grant diary access to the shared legacy seed.
async function liveJob(sessionId) {
  const { capture, quote, parties } = createWorkspaceApplication({ pool: runtime, sessionId });
  const saved = await capture.create({ contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID,
    captureId: randomUUID(), fixtureId: "v2-c2-draft-editing",
    source: { kind: "text", text: "JOB: CW33 fictional hall\nITEM: Decorate the hall | QTY: 1 | UNIT: item | RATE: £95.00" } });
  const id = saved.jobId;
  const review = await capture.save(id, { contractVersion: "proposal_review_command_v1", expectedRevision: 0,
    review: { version: "proposal_review_v1", jobId: id, proposalId: saved.proposalId, reviewId: saved.reviewId, revision: 0,
      questions: saved.proposal.questions.map(({ question }) => ({ id: randomUUID(), question: question.value,
        blocking: true, disposition: "answered", answer: "The fictional builder will clear the work area." })),
      lines: saved.proposal.lines.map(line => ({ id: line.id, scopeItemId: line.scopeItemId, origin: "proposal",
        description: line.description.value, room: "Hall", category: "Decorating", quantity: line.quantity.value,
        unit: line.unit.value, unitPricePence: line.unitPricePence.value, disposition: "accepted", dismissalReason: null,
        parentScopeItemIds: [], sourceExcerpt: line.sourceExcerpt })) } });
  await capture.confirm(id, { contractVersion: "proposal_review_confirm_v1", commandId: randomUUID(), expectedRevision: review.review.revision });
  const { scope } = await quote.get(id);
  await quote.save(id, { contractVersion: "quote_draft_command_v1", draftId: randomUUID(), expectedRevision: 0,
    currency: M1_QUOTE_POLICY.currency, taxPolicyVersion: M1_QUOTE_POLICY.taxPolicyVersion,
    lines: scope.map(line => ({ ...line, id: randomUUID(), origin: "captured", included: true, exclusionReason: null,
      discountPercent: "0", taxTreatment: M1_QUOTE_POLICY.taxTreatment, rateProvenance: "entered", category: "Decorating", region: null })) });
  const party = await parties.view({ sessionId }, id);
  const customer = { version: "customer.v1", type: "person", name: "Fictional CW33 Customer",
    email: "customer@jobguard-v2.invalid", phone: "+447700900042" };
  await parties.command({ sessionId }, id, { version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(),
    expectedJobRevision: party.jobRevision, expectedBindingId: null, customer, customerRef: null,
    site: { version: "site.v1", addressLines: ["45 Make-Believe Mews"], town: "Sampleford", postcode: "ZY1 0AA" },
    savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
    payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false });
  const { view } = await quote.preview(id, { version: "quote-preview-command.v1", recipient: customer.email });
  await quote.issue(id, { version: "quote-send-command.v1", commandId: randomUUID(),
    documentId: view.documentId, contentHash: view.contentHash, recipient: customer.email });
  await quote.execute(id, { version: "quote-execute-command.v1", documentId: view.documentId, mode: "success" });
  await quote.accept(id, { version: "quote-acceptance-command.v1", commandId: randomUUID(),
    documentId: view.documentId, documentVersion: view.documentVersion, documentHash: view.contentHash,
    statedCustomerName: customer.name, statedMethod: "verbal", acceptedAt: new Date().toISOString() });
  await quote.activate(id, { version: "practice-activation-command.v1", commandId: randomUUID(), scenario: "no_charge" });
  return id;
}
before(async () => {
  process.env.JOBGUARD_LOCAL_V2 = "1";
  process.env.JOBGUARD_ENV = "synthetic_demo";
  browser = await launchV2Browser();
  ({ origin, storageState } = await signInOnce(browser, { localPart: "second-builder", jobTitle: null }));
  const sessionId = storageState.cookies.find(cookie => cookie.name === "jg_session")?.value;
  assert.ok(sessionId);
  jobId = await liveJob(sessionId);
});
after(async () => Promise.all([browser?.close(), runtime.end()]));

// 18 Dec 2026 is a Friday; December is GMT, so London time equals UTC.
const FRIDAY_1530 = new Date("2026-12-18T15:30:00Z");
const NEXT_FRIDAY_1530 = new Date("2026-12-25T15:30:00Z");
const MONDAY_1830 = new Date("2026-12-14T18:30:00Z");
const MONDAY_1200 = new Date("2026-12-14T12:00:00Z");

async function todayAt(context, at) {
  const page = await context.newPage();
  page.setDefaultNavigationTimeout(120_000); // next dev compiles each page on first use
  await page.clock.setFixedTime(at);
  // Keep the real reads and commands, but select this run's job even when the stack retains older live jobs.
  await page.route("**/api/jobs?*", async route => {
    const url = new URL(route.request().url());
    url.searchParams.set("jobId", jobId);
    await route.continue({ url: url.href });
  });
  const reads = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname.includes("/friday-update"))
      assert.equal(request.method(), "GET", "a reminder must never prepare or send an update");
  });
  page.on("request", request => { if (request.url().includes("/friday-update")) reads.push(new URL(request.url()).pathname); });
  const diary = at === MONDAY_1830 ? page.waitForResponse(response =>
    new URL(response.url()).pathname === `/api/jobs/${jobId}/friday-update/diary`) : null;
  await page.goto(`${origin}/`);
  if (diary) {
    const response = await diary;
    assert.equal(response.status(), 200, "daily reminder must read the session-owned job's diary");
    assert.deepEqual((await response.json()).entries, [], "the new live job has no diary notes");
  }
  await expect(page.getByTestId("designed-today")).toBeVisible({ timeout: 120_000 });
  return { page, reads };
}

for (const width of [360, 1280]) {
test(`CW-33 at ${width}px: Friday prompt opens the update in one tap, Not today hides it, the switch turns it off`, { timeout: 600_000 }, async t => {
  const context = await v2Context(browser, storageState, width);
  try {
    let { page, reads } = await todayAt(context, FRIDAY_1530);
    const card = page.getByTestId("nudge-card");
    await expect(card).toBeVisible({ timeout: 60_000 });
    await expect(card).toHaveAttribute("data-kind", "friday");
    await expect(card).toContainText("This week's update is ready to check");
    await expect(card).toContainText("Nothing goes until you press Send.");
    assert.doesNotMatch(await card.innerText(), /JobGuard|[0-9a-f]{8}-[0-9a-f]{4}/u, "no product code name or ids on screen");
    assert.ok(reads.some(path => path === `/api/jobs/${jobId}/friday-update`), "the prompt reads the job's real Friday update");
    const open = page.getByTestId("nudge-open");
    const box = await open.boundingBox();
    const secondary = await page.getByRole("link", { name: "Reminder settings" }).boundingBox();
    assert.ok(box.y >= secondary.y + secondary.height, "the main action is below the secondary controls");
    assert.ok(box.height >= 48, `the main button is at least 48px (${box.height})`);
    assert.ok(await page.locator("#main").evaluate(element => element.scrollWidth <= element.clientWidth), "no sideways scroll");
    if (process.env.V2_TEST_SCREENSHOTS) {
      await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
      await card.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, `cw33-friday-${width}.png`) });
    }
    t.diagnostic("Tap count: Today to Friday update = 1; Today to add a note/photo = 1; turn off either prompt = 2.");
    // One tap from Today to this week's update.
    await open.click();
    await page.waitForURL(`${origin}/jobs/${jobId}/friday-update`);
    // Not today hides it, and it stays hidden for the rest of the day.
    await page.goto(`${origin}/`);
    await expect(card).toBeVisible({ timeout: 60_000 });
    await page.getByTestId("nudge-dismiss").click();
    await expect(card).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId("designed-today")).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(3_000);
    await expect(card).toHaveCount(0);
    await page.close();

    // A Monday at 18:30: the end-of-day check, which opens the job to add something.
    ({ page } = await todayAt(context, MONDAY_1830));
    const daily = page.getByTestId("nudge-card");
    await expect(daily).toBeVisible({ timeout: 60_000 });
    await expect(daily).toHaveAttribute("data-kind", "daily");
    await expect(daily).toContainText("Anything to add for today?");
    await expect(daily).toContainText("Nothing is sent to the customer.");
    await expect(page.getByTestId("nudge-open")).toHaveAttribute("href", `/jobs/${jobId}/work`);
    assert.ok((await page.getByTestId("nudge-open").boundingBox()).height >= 48);
    assert.ok(await page.getByRole("main").evaluate(element => element.scrollWidth <= element.clientWidth));
    if (process.env.V2_TEST_SCREENSHOTS) {
      await daily.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, `cw33-daily-${width}.png`) });
    }
    // One tap from Today to add a note or photo, with no automatic send.
    await page.getByTestId("nudge-open").click();
    await page.waitForURL(`${origin}/jobs/${jobId}/work`);
    await page.goto(`${origin}/`);
    await expect(daily).toBeVisible({ timeout: 60_000 });
    // Turned off in Reminders (two taps from the card), it no longer shows.
    await page.getByRole("link", { name: "Reminder settings" }).click();
    await page.waitForURL(`${origin}/reminders`);
    const toggle = page.getByRole("switch", { name: "End-of-day check" });
    await expect(toggle).toBeChecked({ timeout: 60_000 });
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await page.reload();
    await expect(toggle).not.toBeChecked({ timeout: 60_000 });
    const fridayToggle = page.getByRole("switch", { name: "Friday update reminder" });
    await fridayToggle.click();
    await expect(fridayToggle).not.toBeChecked();
    await page.goto(`${origin}/`);
    await expect(page.getByTestId("designed-today")).toBeVisible({ timeout: 60_000 });
    await page.waitForLoadState("networkidle");
    await expect(daily).toHaveCount(0);
    await page.close();

    // A different Friday avoids confusing the switch with the earlier Not today dismissal.
    ({ page } = await todayAt(context, NEXT_FRIDAY_1530));
    await page.waitForLoadState("networkidle");
    await expect(page.getByTestId("nudge-card")).toHaveCount(0);
    await page.close();

    // Midday in a fresh phone context, with both switches on: the time gate keeps the prompt away.
    const midday = await v2Context(browser, storageState, width);
    try {
      ({ page } = await todayAt(midday, MONDAY_1200));
      await page.waitForLoadState("networkidle");
      await expect(page.getByTestId("nudge-card")).toHaveCount(0);
    } finally { await midday.close(); }
  } finally { await context.close(); }
});
}
