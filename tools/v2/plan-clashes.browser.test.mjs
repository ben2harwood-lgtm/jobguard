// Q02 V2-E5A part 2: run against the checked V2 server, including the HTTPS phone-mode server.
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

// A fresh draft job with one planned task booked to a crew record, through the app's own commands,
// in the browser's own practice firm. Fresh jobs keep the shared seeded job untouched.
async function bookedJob(title, crewId, day) {
  const { capture, quote, workPlan } = workspace;
  const descriptions = ["Tile the kitchen"];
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
      lines: saved.proposal.lines.map(line => ({ id: line.id, scopeItemId: line.scopeItemId, origin: "proposal",
        description: line.description.value, room: "Kitchen", category: "Tiling", quantity: line.quantity.value,
        unit: line.unit.value, unitPricePence: line.unitPricePence.value, disposition: "accepted", dismissalReason: null,
        parentScopeItemIds: [], sourceExcerpt: line.sourceExcerpt })) },
  });
  await capture.confirm(jobId, { contractVersion: "proposal_review_confirm_v1", commandId: randomUUID(),
    expectedRevision: review.review.revision });
  const { scope } = await quote.get(jobId);
  await quote.save(jobId, { contractVersion: "quote_draft_command_v1", draftId: randomUUID(), expectedRevision: 0,
    currency: M1_QUOTE_POLICY.currency, taxPolicyVersion: M1_QUOTE_POLICY.taxPolicyVersion,
    lines: descriptions.map(description => ({ ...scope.find(line => line.description === description), id: randomUUID(),
      origin: "captured", included: true, exclusionReason: null, discountPercent: "0",
      taxTreatment: M1_QUOTE_POLICY.taxTreatment, rateProvenance: "entered", category: "Tiling", region: null })) });
  const read = () => workPlan.read(jobId, { version: "work-plan-query.v1" });
  const edit = async (task, changes) => { const plan = await read(); return workPlan.edit(jobId, { version: "work-plan-edit.v1",
    commandId: randomUUID(), quoteRevisionId: plan.quoteRevisionId, expectedVersion: plan.version,
    scopeItemId: task.scopeItemId, taskKey: task.key, changes }); };
  const [task] = (await read()).tasks;
  await edit(task, { assigneeRef: crewId });
  await edit(task, { scheduledDate: day });
  return { jobId, task, move: scheduledDate => edit(task, { scheduledDate }) };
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

for (const [width, day, moved] of [[360, "2027-04-06", "2027-04-07"], [1280, "2027-04-13", "2027-04-14"]]) {
  test(`E5A double-booking warning on the Plan card at ${width}px`, { timeout: 360_000 }, async () => {
    const crew = await workspace.crewContacts.record({ version: "crew-contact.v1", commandId: randomUUID(), crewId: randomUUID(),
      expectedRevision: 0, displayName: "Tia Fictional", trade: "tiler", phone: "07700 900321", email: null });
    const kitchen = await bookedJob(`E5A kitchen ${width}`, crew.crewId, day);
    const bathroom = await bookedJob(`E5A bathroom ${width}`, crew.crewId, day);
    const context = await v2Context(browser, storageState, width);
    try {
      const foreign = [];
      const open = async () => {
        const tab = await context.newPage();
        tab.setDefaultNavigationTimeout(60_000); // a cold dev server compiles each page on first use
        tab.on("request", request => { if (new URL(request.url()).origin !== origin) foreign.push(request.url()); });
        const card = tab.getByRole("main").locator("#work-plan");
        return { tab, card, notes: card.getByTestId("plan-clash-warning") };
      };
      const { tab: page, card: plan, notes: warning } = await open();

      await page.goto(`${origin}/jobs/${kitchen.jobId}/work#work-plan`);
      // The dev server may compile the route on first use.
      await expect(warning).toHaveCount(1, { timeout: 30_000 });
      await expect(warning).toContainText(`Also booked that day on E5A bathroom ${width}`);
      await expect(warning).toContainText("you can still save this plan");
      assert.doesNotMatch(await warning.innerText(), /Tia|07700|£|pence/u, "the warning names the other job only");
      if (process.env.V2_TEST_SCREENSHOTS) {
        await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
        await warning.scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, `v2-e5a-warning-${width}.png`) });
      }

      // The warning never blocks the edit: move the bathroom day from its own Plan card, in a second tab,
      // while the kitchen stays open in the first.
      const other = await open();
      await other.tab.goto(`${origin}/jobs/${bathroom.jobId}/work#work-plan`);
      await expect(other.notes).toContainText(`Also booked that day on E5A kitchen ${width}`, { timeout: 30_000 });
      await other.card.getByRole("button", { name: /^Edit task /u }).first().click();
      await other.card.getByLabel("Day", { exact: true }).fill(moved);
      const [saved] = await Promise.all([
        other.tab.waitForResponse(response => response.url().endsWith(`/jobs/${bathroom.jobId}/work-plan`) && response.request().method() === "POST",
          { timeout: 60_000 }), // the first save compiles the route on a cold dev server
        other.card.getByRole("button", { name: "Save task", exact: true }).click(),
      ]);
      assert.equal(saved.status(), 200, `the edit saves despite the warning: ${await saved.text()}`);
      await expect(other.card.getByText("Task saved.", { exact: true })).toBeVisible({ timeout: 30_000 });
      // The card re-reads the plan and then the check; the dev server can be slow to answer both.
      await expect(other.notes).toHaveCount(0, { timeout: 30_000 });

      // Back on the kitchen tab, which was open all along: coming back into view reads the check again,
      // so the warning clears, and appears again when the bathroom is moved back onto the day.
      const returnToKitchen = async () => { await page.bringToFront(); await page.evaluate(() => window.dispatchEvent(new Event("focus"))); };
      await returnToKitchen();
      await expect(warning).toHaveCount(0, { timeout: 30_000 });
      await bathroom.move(day);
      await returnToKitchen();
      await expect(warning).toContainText(`Also booked that day on E5A bathroom ${width}`, { timeout: 30_000 });
      await bathroom.move(moved);
      await returnToKitchen();
      await expect(warning).toHaveCount(0, { timeout: 30_000 });

      // The kitchen's own task moves elsewhere onto the bathroom's day. Coming back re-reads the kitchen's
      // plan too, so the card shows the new day, and the warning (bound to the day shown) appears beside it.
      await kitchen.move(moved);
      await returnToKitchen();
      await expect(warning).toContainText(`Also booked that day on E5A bathroom ${width}`, { timeout: 30_000 });
      await kitchen.move(day);

      // After a reload the kitchen's own check reads no clash, and its card shows no warning.
      const kitchenCheck = page.waitForResponse(response => response.url().endsWith(`/jobs/${kitchen.jobId}/plan-clashes`),
        { timeout: 60_000 });
      // reload(), not goto(): the page is already at this exact address, and goto to the same #section loads nothing.
      await page.reload();
      assert.deepEqual((await (await kitchenCheck).json()).tasks, []);
      await expect(plan.getByRole("heading", { level: 3 }).first()).toBeVisible({ timeout: 30_000 });
      await expect(warning).toHaveCount(0);
      assert.ok(await page.locator("#main").evaluate(element => element.scrollWidth <= element.clientWidth));
      assert.deepEqual(foreign, []);
    } finally { await context.close(); }
  });
}
