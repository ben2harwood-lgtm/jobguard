// Q105 V2-F1: run against the checked V2 server, including the HTTPS phone-mode server.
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

// A fresh draft job in the browser's own practice firm, through the app's own commands, with its work plan made.
async function plannedJob(title) {
  const { capture, quote, workPlan } = workspace;
  const saved = await capture.create({
    contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: randomUUID(),
    fixtureId: "v2-c2-draft-editing",
    source: { kind: "text", text: [`JOB: ${title}`, "ITEM: Decorate the hall | QTY: 1 | UNIT: item | RATE: £95.00"].join("\n") },
  });
  const jobId = saved.jobId;
  const review = await capture.save(jobId, {
    contractVersion: "proposal_review_command_v1", expectedRevision: 0,
    review: { version: "proposal_review_v1", jobId, proposalId: saved.proposalId, reviewId: saved.reviewId, revision: 0,
      questions: saved.proposal.questions.map(({ question }) => ({ id: randomUUID(), question: question.value, blocking: true,
        disposition: "answered", answer: "The fictional builder will clear the work area." })),
      lines: saved.proposal.lines.map(line => ({ id: line.id, scopeItemId: line.scopeItemId, origin: "proposal",
        description: line.description.value, room: "Hall", category: "Decorating", quantity: line.quantity.value,
        unit: line.unit.value, unitPricePence: line.unitPricePence.value, disposition: "accepted", dismissalReason: null,
        parentScopeItemIds: [], sourceExcerpt: line.sourceExcerpt })) },
  });
  await capture.confirm(jobId, { contractVersion: "proposal_review_confirm_v1", commandId: randomUUID(),
    expectedRevision: review.review.revision });
  const { scope } = await quote.get(jobId);
  await quote.save(jobId, { contractVersion: "quote_draft_command_v1", draftId: randomUUID(), expectedRevision: 0,
    currency: M1_QUOTE_POLICY.currency, taxPolicyVersion: M1_QUOTE_POLICY.taxPolicyVersion,
    lines: [{ ...scope.find(line => line.description === "Decorate the hall"), id: randomUUID(), origin: "captured", included: true,
      exclusionReason: null, discountPercent: "0", taxTreatment: M1_QUOTE_POLICY.taxTreatment, rateProvenance: "entered",
      category: "Decorating", region: null }] });
  const plan = await workPlan.read(jobId, { version: "work-plan-query.v1" });
  // CH-2: progress is a site fact, so the job is sent, accepted and switched live first (delivery runs in the test's context).
  return { jobId, async goLive(context) {
    const { parties } = workspace;
    const sessionId = storageState.cookies.find(cookie => cookie.name === "jg_session").value;
    const partyView = await parties.view({ sessionId }, jobId);
    await parties.command({ sessionId }, jobId, { version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(),
      expectedJobRevision: partyView.jobRevision, expectedBindingId: null,
      customer: { version: "customer.v1", type: "person", name: "Fictional Progress Customer",
        email: "customer@jobguard-v2.invalid", phone: "+447700900042" }, customerRef: null,
      site: { version: "site.v1", addressLines: ["45 Make-Believe Mews"], town: "Sampleford", postcode: "ZY1 0AA" },
      savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
      payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false });
    const { view } = await quote.preview(jobId, { version: "quote-preview-command.v1", recipient: "customer@jobguard-v2.invalid" });
    await quote.issue(jobId, { version: "quote-send-command.v1", commandId: randomUUID(), documentId: view.documentId,
      contentHash: view.contentHash, recipient: "customer@jobguard-v2.invalid" });
    const delivered = await context.request.post(`${origin}/api/jobs/${jobId}/quotes/delivery/execute`, { headers: { origin },
      data: { version: "quote-execute-command.v1", documentId: view.documentId, mode: "success" } });
    assert.equal(delivered.status(), 200, `delivery runs: ${await delivered.text()}`);
    await quote.accept(jobId, { version: "quote-acceptance-command.v1", commandId: randomUUID(), documentId: view.documentId,
      documentVersion: view.documentVersion, documentHash: view.contentHash, statedCustomerName: "Fictional Progress Customer",
      statedMethod: "verbal", acceptedAt: new Date().toISOString() });
    await quote.activate(jobId, { version: "practice-activation-command.v1", commandId: randomUUID(), scenario: "no_charge" });
  }, prepare: plan.tasks.find(task => task.key === "decorating-prepare"),
    paint: plan.tasks.find(task => task.key === "decorating-paint") };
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
  test(`F1 Progress on site records Done and Blocked with a reason, at ${width}px`, { timeout: 240_000 }, async () => {
    const job = await plannedJob(`F1 hall ${width}`);
    const context = await v2Context(browser, storageState, width);
    try {
      await job.goLive(context);
      const foreign = [];
      const page = await context.newPage();
      page.setDefaultNavigationTimeout(60_000); // a cold dev server compiles each page on first use
      page.on("request", request => { if (new URL(request.url()).origin !== origin) foreign.push(request.url()); });
      const card = page.getByRole("main").locator("#task-progress");
      const rows = card.getByTestId("task-progress-row");
      const saved = () => page.waitForResponse(response => response.url().endsWith(`/jobs/${job.jobId}/task-progress`)
        && response.request().method() === "POST", { timeout: 60_000 }); // the first save compiles the route

      await page.goto(`${origin}/jobs/${job.jobId}/work#task-progress`);
      await expect(rows).toHaveCount(2, { timeout: 30_000 });
      await expect(card).toContainText("never marks proof, completion or payment");
      const prepareRow = rows.filter({ hasText: job.prepare.title });
      const paintRow = rows.filter({ hasText: job.paint.title });

      const [done] = await Promise.all([saved(), card.getByRole("button", { name: `Mark ${job.prepare.title} done` }).click()]);
      assert.equal(done.status(), 200, `Done saves: ${await done.text()}`);
      // The status badge itself, not the permanent Done/Blocked/Changed buttons.
      await expect(prepareRow.getByTestId("task-progress-status")).toHaveText("Done", { timeout: 30_000 });

      await card.getByRole("button", { name: `Mark ${job.paint.title} blocked` }).click();
      await paintRow.getByLabel("What is blocking it?").fill("Fictional paint not delivered");
      const [blocked] = await Promise.all([saved(), paintRow.getByRole("button", { name: "Save" }).click()]);
      assert.equal(blocked.status(), 200, `Blocked saves: ${await blocked.text()}`);
      await expect(paintRow.getByTestId("task-progress-status")).toHaveText("Blocked", { timeout: 30_000 });
      await expect(paintRow).toContainText("Fictional paint not delivered");

      await card.getByRole("button", { name: `Mark ${job.prepare.title} changed` }).click();
      await prepareRow.getByLabel("What changed?").fill("Fictional ceiling added to the prep");
      const [changed] = await Promise.all([saved(), prepareRow.getByRole("button", { name: "Save" }).click()]);
      assert.equal(changed.status(), 200, `Changed saves: ${await changed.text()}`);
      await expect(prepareRow.getByTestId("task-progress-status")).toHaveText("Changed", { timeout: 30_000 });

      // Saved, not just shown: a reload reads the same statuses back.
      await page.reload();
      await expect(rows).toHaveCount(2, { timeout: 30_000 });
      await expect(prepareRow.getByTestId("task-progress-status")).toHaveText("Changed", { timeout: 30_000 });
      await expect(paintRow.getByTestId("task-progress-status")).toHaveText("Blocked");
      await expect(card.getByRole("alert")).toHaveCount(0);
      if (process.env.V2_TEST_SCREENSHOTS) {
        await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
        await card.scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, `v2-f1-progress-${width}.png`) });
      }

      const { progress } = await workspace.taskProgress.read(job.jobId);
      assert.deepEqual(progress.map(row => [row.taskKey, row.version, row.kind, row.note]).sort(), [
        ["decorating-paint", 1, "blocked", "Fictional paint not delivered"], ["decorating-prepare", 1, "done", ""],
        ["decorating-prepare", 2, "changed", "Fictional ceiling added to the prep"]]);
      assert.ok(await page.locator("#main").evaluate(element => element.scrollWidth <= element.clientWidth));
      // Screen only: simulate the lock landing while the card is open, then an invoiced job on reload.
      let closedReason = "locked";
      await page.route(`**/jobs/${job.jobId}/task-progress`, route => route.request().method() === "POST"
        ? route.fulfill({ status: 409, json: { code: "POST_LOCK_WORK_REQUIRES_LINKED_JOB" } })
        : route.fulfill({ json: { version: "v2-task-progress-view.v1", jobId: job.jobId, progress, closedReason } }));
      await card.getByRole("button", { name: `Mark ${job.prepare.title} done` }).click();
      const expectClosed = async () => {
        await expect(card.getByRole("status")).toHaveText("This job has been invoiced. Progress is closed. Start a linked job for new site work.");
        await expect(card.getByRole("button")).toHaveCount(0);
        await expect(card.getByRole("alert")).toHaveCount(0);
        await expect(paintRow.getByTestId("task-progress-status")).toHaveText("Blocked");
      };
      await expectClosed();
      await page.reload();
      await expectClosed();
      closedReason = "invoiced";
      await page.reload();
      await expectClosed();
      assert.deepEqual(foreign, []);
    } finally { await context.close(); }
  });
}
