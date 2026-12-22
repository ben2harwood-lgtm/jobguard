// Q101 V2-E4: run against the checked V2 server, including the HTTPS phone-mode server.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { createWorkspaceApplication } from "../../apps/api/dist/workspace/index.js";
import { M1_QUOTE_POLICY } from "../../packages/core/dist/index.js";
import { DEMO_TENANT_ID } from "../../packages/db/dist/index.js";
import { expect } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { validateSettings } from "./settings.mjs";
import { launchV2Browser, signInOnce, v2Context } from "./test/browser-session.mjs";

const { settings } = validateSettings({});
const runtime = new Pool({ connectionString: settings.DATABASE_URL, max: 2 });
let origin, browser, storageState, workspace;

const addDays = (date, days) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

// A fresh draft job in the browser's own practice firm, through the app's own commands: the hall's preparation
// is planned for tomorrow and waits on a delivery date; a shelf task for the same crew is planned a week later.
async function tomorrowJob(title) {
  const { capture, quote, workPlan, crewContacts, openFacts, afternoonCheck } = workspace;
  const categories = ["Decorating", "Joinery"], descriptions = ["Decorate the hall", "Fit a shelf"];
  const saved = await capture.create({
    contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: randomUUID(),
    fixtureId: "v2-c2-draft-editing",
    source: { kind: "text", text: [`JOB: ${title}`, ...descriptions.map(d => `ITEM: ${d} | QTY: 1 | UNIT: item | RATE: £95.00`)].join("\n") },
  });
  const jobId = saved.jobId;
  const review = await capture.save(jobId, {
    contractVersion: "proposal_review_command_v1", expectedRevision: 0,
    review: { version: "proposal_review_v1", jobId, proposalId: saved.proposalId, reviewId: saved.reviewId, revision: 0,
      questions: saved.proposal.questions.map(({ question }) => ({ id: randomUUID(), question: question.value, blocking: true,
        disposition: "answered", answer: "The fictional builder will clear the work area." })),
      lines: saved.proposal.lines.map((line, index) => ({ id: line.id, scopeItemId: line.scopeItemId, origin: "proposal",
        description: line.description.value, room: "Hall", category: categories[index], quantity: line.quantity.value,
        unit: line.unit.value, unitPricePence: line.unitPricePence.value, disposition: "accepted", dismissalReason: null,
        parentScopeItemIds: [], sourceExcerpt: line.sourceExcerpt })) },
  });
  await capture.confirm(jobId, { contractVersion: "proposal_review_confirm_v1", commandId: randomUUID(),
    expectedRevision: review.review.revision });
  const { scope } = await quote.get(jobId);
  await quote.save(jobId, { contractVersion: "quote_draft_command_v1", draftId: randomUUID(), expectedRevision: 0,
    currency: M1_QUOTE_POLICY.currency, taxPolicyVersion: M1_QUOTE_POLICY.taxPolicyVersion,
    lines: descriptions.map((description, index) => ({ ...scope.find(line => line.description === description), id: randomUUID(),
      origin: "captured", included: true, exclusionReason: null, discountPercent: "0",
      taxTreatment: M1_QUOTE_POLICY.taxTreatment, rateProvenance: "entered", category: categories[index], region: null })) });
  const read = () => workPlan.read(jobId, { version: "work-plan-query.v1" });
  const edit = async (task, changes) => { const plan = await read(); return workPlan.edit(jobId, { version: "work-plan-edit.v1",
    commandId: randomUUID(), quoteRevisionId: plan.quoteRevisionId, expectedVersion: plan.version,
    scopeItemId: task.scopeItemId, taskKey: task.key, changes }); };
  const plan0 = await read();
  const hall = plan0.tasks.find(task => task.key === "decorating-prepare");
  const shelfItem = scope.find(line => line.description === "Fit a shelf").scopeItemId;
  await edit({ scopeItemId: shelfItem, key: "custom-scope-item" }, { position: 5, trade: "joiner", durationMinutes: 120 });
  const shelf = (await read()).tasks.find(task => task.scopeItemId === shelfItem);
  const crew = await crewContacts.record({ version: "crew-contact.v1", commandId: randomUUID(), crewId: randomUUID(),
    expectedRevision: 0, displayName: "Tia Fictional", trade: "decorator", phone: "07700 900321", email: null });
  // Tomorrow is whatever the check calls the next workday right now, so the test runs on any day.
  const { workday } = await afternoonCheck.read(jobId);
  const later = addDays(workday, 7);
  for (const task of [hall, shelf]) await edit(task, { assigneeRef: crew.crewId });
  await edit(hall, { scheduledDate: workday });
  await edit(shelf, { scheduledDate: later });
  await openFacts.command(jobId, { version: "v2-open-fact-command.v1", commandId: randomUUID(), action: "log",
    scopeItemId: hall.scopeItemId, planTask: { quoteRevisionId: plan0.quoteRevisionId, taskKey: "decorating-prepare" },
    owner: { kind: "merchant", name: "Fictional Paint Merchant" }, neededBy: workday,
    detail: { kind: "merchant_delivery_date", item: "Fictional hall paint" } });
  return { jobId, hall, shelf, workday, later, read };
}

before(async () => {
  process.env.JOBGUARD_LOCAL_V2 = "1";
  browser = await launchV2Browser();
  ({ origin, storageState } = await signInOnce(browser));
  const sessionId = storageState.cookies.find(cookie => cookie.name === "jg_session")?.value;
  assert.ok(sessionId, "the browser's practice session is required");
  workspace = createWorkspaceApplication({ pool: runtime, sessionId });
});
after(async () => Promise.all([browser?.close(), runtime.end()]));

for (const width of [360, 1280]) {
  test(`AC-01 Tomorrow shows the new pack shortfall as soon as a measurement is saved at ${width}px`, { timeout: 240_000 }, async () => {
    const { jobId, hall } = await tomorrowJob(`AC-01 hall ${width}`);
    await workspace.materialsEnquiry.saveLine(jobId, {
      version: "v2-material-line-command.v1", commandId: randomUUID(), scopeItemId: hall.scopeItemId,
      lineKey: "hall-filler", expectedVersion: 0,
      changes: { product: "Fictional filler", packSize: { quantity: "1", unit: "m²" }, wastageMultiplier: "1" },
    });
    const context = await v2Context(browser, storageState, width);
    try {
      const page = await context.newPage();
      const main = page.getByRole("main");
      const task = main.getByTestId("afternoon-check-task").filter({ hasText: hall.title });
      const measurements = main.locator("#work-measurements");
      await page.goto(`${origin}/jobs/${jobId}/work`, { timeout: 60_000 });
      await expect(task).toContainText("Pack count not worked out yet for Fictional filler", { timeout: 30_000 });
      await measurements.getByRole("button", { name: "Confirm measurement Decorate the hall", exact: true }).click();
      await measurements.getByLabel("Measured quantity").fill("6");
      await measurements.getByLabel("Unit", { exact: true }).fill("m²");
      await measurements.getByRole("button", { name: "Confirm measurement", exact: true }).click();
      await expect(measurements).toContainText("Measurement saved for Decorate the hall.", { timeout: 30_000 });
      const shortage = "6 packs of Fictional filler still needed";
      await expect(task).toContainText(shortage, { timeout: 30_000 });
      await expect(task).toContainText("Blocked");
      await expect(task).not.toContainText("Pack count not worked out yet");
      await page.reload();
      await expect(task).toContainText(shortage, { timeout: 30_000 });
    } finally { await context.close(); }
  });

  test(`E4 Tomorrow card shows waiting with its reason, and Swap moves both tasks and asks about access, at ${width}px`, { timeout: 240_000 }, async () => {
    const job = await tomorrowJob(`E4 hall ${width}`);
    const context = await v2Context(browser, storageState, width);
    try {
      const foreign = [];
      const page = await context.newPage();
      page.setDefaultNavigationTimeout(60_000); // a cold dev server compiles each page on first use
      page.on("request", request => { if (new URL(request.url()).origin !== origin) foreign.push(request.url()); });
      const card = page.getByRole("main").locator("#afternoon-check");
      const rows = card.getByTestId("afternoon-check-task");

      await page.goto(`${origin}/jobs/${job.jobId}/work#afternoon-check`);
      await expect(rows).toHaveCount(1, { timeout: 30_000 });
      await expect(rows.first()).toContainText(job.hall.title);
      await expect(rows.first()).toContainText("Waiting");
      await expect(rows.first()).toContainText("Waiting for a delivery date: Fictional hall paint");
      await expect(card).toContainText("England and Wales calendar");
      await expect(rows.first()).toContainText("No crew clash"); // V2-E5: the crew isn't booked on another job tomorrow
      await expect(rows.first()).toContainText(`Proposed: not changed until you tap Swap. Bring forward ${job.shelf.title}`);
      assert.doesNotMatch(await card.innerText(), /Tia|07700|£|pence/u, "the card names tasks, never crew details or money");
      // Nothing moved just by looking.
      const before = await job.read();
      assert.equal(before.tasks.find(task => task.key === job.hall.key && task.scopeItemId === job.hall.scopeItemId).scheduledDate, job.workday);
      if (process.env.V2_TEST_SCREENSHOTS) {
        await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
        await card.scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, `v2-e4-tomorrow-${width}.png`) });
      }

      const swap = card.getByRole("button", { name: `Swap ${job.hall.title} with the task planned for` , exact: false });
      const [saved] = await Promise.all([
        page.waitForResponse(response => response.url().endsWith(`/jobs/${job.jobId}/swap-tell`) && response.request().method() === "POST",
          { timeout: 60_000 }), // the first swap compiles the route on a cold dev server
        swap.click(),
      ]);
      assert.equal(saved.status(), 200, `the swap saves: ${await saved.text()}`);
      // V2-E6: the card says what the swap told, then reads the check again: the shelf is now tomorrow's task, waiting
      // only on the customer's access answer the swap just asked for, and the hall has moved on.
      await expect(card.getByTestId("swap-told")).toContainText("Swapped.");
      await expect(card.getByTestId("swap-told")).toContainText("access");
      // The reply link the swap made is shown once, on the first apply, when the customer has a practice email.
      const told = await saved.json();
      const shownLink = card.getByTestId("swap-told-link");
      if (told.outcome.access.asked) {
        await expect(shownLink).toHaveAttribute("href", told.replyPath);
        assert.match(told.replyPath, /^\/reply\/[A-Za-z0-9_-]{43}$/u);
      } else await expect(shownLink).toHaveCount(0);
      await expect(rows).toHaveCount(1, { timeout: 30_000 });
      await expect(rows.first()).toContainText(job.shelf.title);
      await expect(rows.first()).toContainText(`Waiting to confirm access: We now plan ${job.shelf.title}`);
      await expect(card.getByRole("alert")).toHaveCount(0);
      const moved = await job.read();
      const dateOf = task => moved.tasks.find(item => item.key === task.key && item.scopeItemId === task.scopeItemId).scheduledDate;
      assert.equal(dateOf(job.shelf), job.workday);
      assert.equal(dateOf(job.hall), job.later);
      assert.equal(moved.version, before.version + 2, "exactly two plan edits");
      assert.ok(await page.locator("#main").evaluate(element => element.scrollWidth <= element.clientWidth));
      assert.deepEqual(foreign, []);
    } finally { await context.close(); }
  });
}
