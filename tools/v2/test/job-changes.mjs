import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect as baseExpect } from "../../../apps/web/node_modules/@playwright/test/index.mjs";
import { v2Context, v2Origin } from "./browser-session.mjs";

const expect = baseExpect.configure({ timeout: 60_000 });
const slow = { timeout: 180_000 }; // The V2 dev server compiles routes on first use.

// Same practice data as FM-W1, created through the browser's paired session and real routes.
async function cupboardJob(page) {
  await page.goto(`${v2Origin()}/jobs`);
  return page.evaluate(async () => {
    const id = () => crypto.randomUUID();
    async function request(path, body) {
      const response = await fetch(path, body ? {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      } : { cache: "no-store" });
      const result = await response.json();
      if (!response.ok) throw new Error(`${path} returned ${response.status} ${result.code}`);
      return result;
    }
    const title = `Practice kitchen ${id().slice(0, 8)}`;
    const saved = await request("/api/jobs/capture", {
      contractVersion: "job_capture_v1", requested_tenant_id: (await request("/api/session")).tenants[0].id,
      captureId: id(), fixtureId: "v2-c2-draft-editing",
      source: { kind: "text", text: `JOB: ${title}\nITEM: Fit shelves | QTY: 1 | UNIT: item | RATE: £380.00` },
    });
    const { jobId, proposalId, reviewId, proposal } = saved;
    const job = (path, body) => request(`/api/jobs/${jobId}/${path}`, body);
    const { review } = await job("review", {
      contractVersion: "proposal_review_command_v1", expectedRevision: 0,
      review: { version: "proposal_review_v1", jobId, proposalId, reviewId, revision: 0,
        questions: proposal.questions.map(({ question }) => ({ id: id(), question: question.value, blocking: true,
          disposition: "answered", answer: "Builder clears the fictional site" })),
        lines: proposal.lines.map(line => ({ id: line.id, scopeItemId: line.scopeItemId, origin: "proposal",
          description: line.description.value, room: "Kitchen", category: "Joinery", quantity: line.quantity.value,
          unit: line.unit.value, unitPricePence: line.unitPricePence.value, disposition: "accepted",
          dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: line.sourceExcerpt })),
      },
    });
    await job("confirm", { contractVersion: "proposal_review_confirm_v1", commandId: id(), expectedRevision: review.revision });
    const { scope } = await job("quotes");
    await job("quotes", { contractVersion: "quote_draft_command_v1", draftId: id(), expectedRevision: 0,
      currency: "GBP", taxPolicyVersion: "candidate_m1_standard_v1",
      lines: scope.map(line => ({ ...line, id: id(), origin: "captured", included: true, exclusionReason: null,
        discountPercent: "0", taxTreatment: "standard_rate_20", rateProvenance: "entered", category: "Joinery", region: null })) });
    const recipient = "customer@jobguard-v2.invalid", name = "Fictional Kitchen Customer";
    await job("parties", { version: "job-parties-command.v1", action: "save_form", commandId: id(),
      expectedJobRevision: (await job("parties")).jobRevision, expectedBindingId: null,
      customer: { version: "customer.v1", type: "person", name, email: recipient, phone: "+447700900042" }, customerRef: null,
      site: { version: "site.v1", addressLines: ["45 Make-Believe Mews"], town: "Sampleford", postcode: "ZY1 0AA" },
      savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
      payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false });
    const { view } = await job("quotes/preview", { version: "quote-preview-command.v1", recipient });
    const { documentId, documentVersion, contentHash } = view;
    await job("quotes/delivery", { version: "quote-send-command.v1", commandId: id(), documentId, contentHash, recipient });
    const sent = await job("quotes/delivery/execute", { version: "quote-execute-command.v1", documentId, mode: "success" });
    if (sent.status !== "simulated_delivery" || sent.effects.realExternalActions !== 0) throw new Error("Expected catcher delivery");
    await job("quotes/acceptance", { version: "quote-acceptance-command.v1", commandId: id(), documentId,
      documentVersion, documentHash: contentHash, statedCustomerName: name, statedMethod: "verbal", acceptedAt: new Date().toISOString() });
    await job("quotes/activation", { version: "practice-activation-command.v1", commandId: id(), scenario: "no_charge" });

    const vary = command => job("variations", { version: "variation-command.v1", ...command });
    async function propose(description, unitRatePence, spoken) {
      const variationId = id();
      const { variations } = await vary({ action: "propose", proposalId: variationId, scopeItemId: id(),
        existingScopeItemId: null, lineageParentScopeItemId: null, description, captureText: description, spoken,
        price: { quantity: "1", unit: "item", direction: "addition", unitRatePence } });
      return { variationId, revisionId: variations.find(row => row.id === variationId).currentRevisionId };
    }
    const cupboard = await propose("Fit cupboard", 9500, { text: "Private spoken request", acquisition: {
      contractVersion: "browser_local_dictation_v1", language: "en-GB", processLocally: true,
      audioUploaded: false, audioStored: false, humanEdited: false } });
    const approvalId = id();
    await vary({ action: "approve", ...cupboard, approvalId,
      attestation: "Builder-recorded practice acceptance — not an authenticated customer signature" });
    await propose("Paint door", 1234);
    await vary({ action: "reject", ...await propose("Move shelf", 4321), rejectionId: id() });
    await job("close-out/account", { version: "final-account.assemble.v1", commandId: id(), expectedRevision: 0 });
    return { title: proposal.title, jobId, approvalId, ...cupboard };
  });
}

export async function checkJobChanges(browser, builder, other) {
  const phone = await v2Context(browser, builder.storageState, 360);
  const desktop = await v2Context(browser, builder.storageState, 1280);
  const outsider = await v2Context(browser, other.storageState, 360);
  try {
    const setup = await phone.newPage();
    const fixture = await cupboardJob(setup);
    await setup.close();
    const path = `/api/v2-backend/jobs/${fixture.jobId}/changes`;
    for (const context of [phone, desktop]) {
      const page = await context.newPage();
      const main = page.getByRole("main"), card = main.locator("#what-changed");
      const reads = [], offOrigin = [];
      page.on("request", request => { if (new URL(request.url()).origin !== v2Origin()) offOrigin.push(request.url()); });
      page.on("request", request => { if (new URL(request.url()).pathname === path) reads.push(request.headers()["x-job-changes-view"]); });
      await page.goto(`${v2Origin()}/jobs`);
      const job = main.getByRole("article").filter({ hasText: fixture.title });
      await job.getByRole("button", { name: /Open job/u }).click(slow);
      const [first] = await Promise.all([
        page.waitForResponse(`${v2Origin()}${path}`, slow),
        main.getByRole("navigation", { name: "Job sections" }).getByRole("button", { name: "Money" }).click(slow),
      ]);
      const summary = await first.json();
      assert.equal(summary.version, "job-changes-summary.v1");
      assert.doesNotMatch(JSON.stringify(summary), /approvalId|evidence|requestedBy|payments|credits|revisionId/u);
      await expect(main).toContainText("Practice workspace");
      await expect(card.getByRole("heading", { name: "What changed?" })).toBeVisible();
      await expect(card).toContainText(/Accepted quote\s*£380\.00.*Latest bill · draft\s*£475\.00.*Difference\s*\+£95\.00/su);
      const cupboard = card.getByRole("button", { name: /Fit cupboard/u });
      await expect(cupboard).toContainText("In this bill");
      assert.ok((await cupboard.boundingBox()).height >= 48, "change rows have a 48px tap target");
      assert.ok(reads.length && reads.every(view => view === "summary"));
      const [full] = await Promise.all([
        page.waitForResponse(response => response.url() === `${v2Origin()}${path}` && !response.request().headers()["x-job-changes-view"], slow),
        cupboard.click(), // Third tap from Jobs.
      ]);
      const approval = (await full.json()).differences.find(row => row.variationId === fixture.variationId);
      assert.equal(approval.evidence.captureIds.length, 1);
      for (const text of ["Approved version", fixture.revisionId, fixture.approvalId, "Saved capture", approval.evidence.captureIds[0]]) {
        await expect(card).toContainText(text);
      }
      await expect(card).not.toContainText("Private spoken request");
      assert.ok(await main.evaluate(element => element.scrollWidth <= element.clientWidth));
      for (const [description, status] of [["Paint door", "Pending"], ["Move shelf", "Declined"]]) {
        const row = card.getByRole("button", { name: new RegExp(description, "u") });
        await expect(row).toContainText("Outside this bill");
        await row.click();
        await expect(card).toContainText(`Approval · ${status}`);
        await expect(card).not.toContainText(fixture.approvalId);
      }
      await page.reload();
      await expect(cupboard).toHaveAttribute("aria-expanded", "false");
      await cupboard.press("Enter");
      await expect(card).toContainText(fixture.approvalId);
      // More → Change → What changed? → cupboard is also three taps to the saved approval and evidence.
      await page.goto(`${v2Origin()}/more`);
      await page.getByLabel("Job features open").selectOption(fixture.jobId);
      await main.getByRole("navigation", { name: "Stages of a job" }).getByRole("link", { name: "Change", exact: true }).click();
      await main.getByRole("link", { name: /^What changed\?/u }).click();
      await page.waitForURL(`${v2Origin()}/jobs/${fixture.jobId}/money#what-changed`);
      await cupboard.click();
      await expect(card).toContainText(fixture.approvalId);
      await expect(card).toContainText(approval.evidence.captureIds[0]);
      if (process.env.V2_TEST_SCREENSHOTS) {
        await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
        const width = page.viewportSize().width;
        await card.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, `fm-w2-approval-${width}.png`) });
      }
      assert.deepEqual(offOrigin, [], "FM-W2 stays on the practice origin");
      // From the job, Money → cupboard → Work also opens the actual source record.
      await card.getByRole("link", { name: "View change history in Work" }).click();
      const record = main.getByTestId(`variation-${fixture.variationId}`);
      await expect(record).toBeVisible();
      await expect(record).toContainText("Private spoken request");
      await expect(record).toContainText("Approved and saved");
    }
    const denied = await outsider.newPage();
    await denied.goto(`${v2Origin()}/jobs/${fixture.jobId}/money`);
    const status = await denied.evaluate(async url => (await fetch(url, { headers: { "X-Job-Changes-View": "summary" } })).status, path);
    assert.equal(status, 404);
    await expect(denied.getByRole("main")).toContainText("You cannot open this job");
    await expect(denied.getByRole("main")).not.toContainText("Fit cupboard");
  } finally {
    await Promise.all([phone.close(), desktop.close(), outsider.close()]);
  }
}
