// Q107 V2-E8: run against the checked V2 server, including the HTTPS phone-mode server.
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

// A fresh draft job in the browser's own practice firm, through the app's own commands, with its plan made.
async function draftJob(title) {
  const { capture, workPlan } = workspace;
  const saved = await capture.create({
    contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: randomUUID(),
    fixtureId: "v2-c2-draft-editing",
    source: { kind: "text", text: [`JOB: ${title}`, "ITEM: Decorate the hall | QTY: 1 | UNIT: item | RATE: £95.00"].join("\n") },
  });
  const review = await capture.save(saved.jobId, {
    contractVersion: "proposal_review_command_v1", expectedRevision: 0,
    review: { version: "proposal_review_v1", jobId: saved.jobId, proposalId: saved.proposalId, reviewId: saved.reviewId, revision: 0,
      questions: saved.proposal.questions.map(({ question }) => ({ id: randomUUID(), question: question.value, blocking: true,
        disposition: "answered", answer: "The fictional builder will clear the work area." })),
      lines: saved.proposal.lines.map(line => ({ id: line.id, scopeItemId: line.scopeItemId, origin: "proposal",
        description: line.description.value, room: "Hall", category: "Decorating", quantity: line.quantity.value,
        unit: line.unit.value, unitPricePence: line.unitPricePence.value, disposition: "accepted", dismissalReason: null,
        parentScopeItemIds: [], sourceExcerpt: line.sourceExcerpt })) },
  });
  await capture.confirm(saved.jobId, { contractVersion: "proposal_review_confirm_v1", commandId: randomUUID(),
    expectedRevision: review.review.revision });
  const { scope } = await workspace.quote.get(saved.jobId);
  await workspace.quote.save(saved.jobId, { contractVersion: "quote_draft_command_v1", draftId: randomUUID(), expectedRevision: 0,
    currency: M1_QUOTE_POLICY.currency, taxPolicyVersion: M1_QUOTE_POLICY.taxPolicyVersion,
    lines: [{ ...scope[0], id: randomUUID(), origin: "captured", included: true, exclusionReason: null, discountPercent: "0",
      taxTreatment: M1_QUOTE_POLICY.taxTreatment, rateProvenance: "entered", category: "Decorating", region: null }] });
  await workPlan.read(saved.jobId, { version: "work-plan-query.v1" });
  return saved.jobId;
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
  test(`E8 Crew lists card says who gets tomorrow's list, and sends nothing on its own, at ${width}px`, { timeout: 240_000 }, async () => {
    const jobId = await draftJob(`E8 hall ${width}`);
    const context = await v2Context(browser, storageState, width);
    try {
      const foreign = [], posts = [];
      const page = await context.newPage();
      page.setDefaultNavigationTimeout(60_000); // a cold dev server compiles each page on first use
      page.on("request", request => {
        if (new URL(request.url()).origin !== origin) foreign.push(request.url());
        if (request.url().endsWith("/crew-lists") && request.method() === "POST") posts.push(request.url());
      });
      const card = page.getByRole("main").locator("#crew-lists");
      await page.goto(`${origin}/jobs/${jobId}/work#crew-lists`);
      await expect(card).toContainText("sent to the practice inbox only", { timeout: 30_000 });
      await expect(card).toContainText("No crew has a briefed task tomorrow");
      await expect(card.getByRole("alert")).toHaveCount(0);
      if (process.env.V2_TEST_SCREENSHOTS) {
        await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
        await card.scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, `v2-e8-crew-lists-${width}.png`) });
      }
      assert.deepEqual(posts, [], "opening the page sends nothing");
      assert.ok(await page.locator("#main").evaluate(element => element.scrollWidth <= element.clientWidth));
      assert.deepEqual(foreign, []);
    } finally { await context.close(); }
  });
}

// CW-16: where Crew lists says crew is missing, the builder adds a crew member in place and stays on the job.
test("CW-16 Add a crew member from Crew lists without leaving the job, then tap them On site today, at 360px", { timeout: 240_000 }, async () => {
  const jobId = await draftJob("CW-16 hall 360");
  const context = await v2Context(browser, storageState, 360);
  try {
    const foreign = [];
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(60_000);
    page.on("request", request => { if (new URL(request.url()).origin !== origin) foreign.push(request.url()); });
    await page.goto(`${origin}/jobs/${jobId}/work#crew-lists`);
    const card = page.getByRole("main").locator("#crew-lists");
    await expect(card).toContainText("No crew has a briefed task tomorrow", { timeout: 30_000 });
    const add = card.getByRole("button", { name: "Add a crew member" });
    assert.ok((await add.boundingBox()).height >= 48, "the button is at least 48 px tall");
    await add.click();
    const form = card.getByRole("group", { name: "Add a crew member" });
    const name = `Cara Fictional ${randomUUID().slice(0, 6)}`;
    await form.getByLabel("Name").fill(name);
    await form.getByLabel("Trade").fill("Plasterer");
    await form.getByLabel("Phone (made-up practice number)").fill(`07700 900${String(Math.floor(Math.random() * 1000)).padStart(3, "0")}`);
    await form.getByRole("button", { name: "Add to crew" }).click();
    // next dev compiles the crew route on its first save, so allow for that.
    await expect(card.getByRole("status")).toContainText(`${name} added to your crew. Give them a task on the plan.`, { timeout: 60_000 });
    await expect(add).toBeFocused();
    assert.equal(new URL(page.url()).pathname, `/jobs/${jobId}/work`, "the builder stays where they were");
    if (process.env.V2_TEST_SCREENSHOTS) {
      await mkdir(process.env.V2_TEST_SCREENSHOTS, { recursive: true });
      await card.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(process.env.V2_TEST_SCREENSHOTS, "cw16-crew-lists-added-360.png") });
    }
    // The saved crew member is on the firm's crew, so On site today can tap them.
    await page.goto(`${origin}/jobs/${jobId}/records`);
    const attendance = page.getByTestId("site-attendance");
    await expect(attendance.getByTestId("site-attendance-person").filter({ hasText: name })).toBeVisible({ timeout: 30_000 });
    await expect(attendance.getByRole("button", { name: "Add a crew member" })).toHaveCount(0);
    assert.ok(await page.locator("#main").evaluate(element => element.scrollWidth <= element.clientWidth));
    assert.deepEqual(foreign, []);
  } finally { await context.close(); }
});

test("Q9: a rate draft and its retry survive a same-session check only", async () => {
  const context = await v2Context(browser, storageState, 360);
  try {
    const page = await context.newPage();
    const crew = [{ crewId: randomUUID(), revision: 1, displayName: "Alex Fictional", trade: "Tiler", phone: "07700900123", email: null }];
    await page.route("**/api/v2-backend/crew", route => route.fulfill({ json: { crew } }));
    const saves = [];
    let session = "a", failed = true;
    await page.route("**/crew/cost-rates", route => {
      if (route.request().method() === "POST") {
        saves.push(route.request().postDataJSON());
        return route.abort();
      }
      return failed ? route.abort() : route.fulfill({ json: { rates: [], session } });
    });
    await page.goto(origin + "/crew", { timeout: 60000 });
    const main = page.getByRole("main");
    const retry = main.getByRole("alert").filter({ hasText: "Day rates could not load" }).getByRole("button");
    await expect(retry).toBeVisible({ timeout: 30000 });
    failed = false;
    await retry.click();
    const input = main.getByLabel(/Day rate .*Alex Fictional/);
    await input.fill("123.45");
    const save = main.getByRole("button", { name: "Save rate" });
    await save.click();
    await expect(main).toContainText("couldn't tell whether this rate was saved");
    failed = true;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(main).toContainText("day rates are hidden");
    await expect(input).toHaveCount(0);
    failed = false;
    await main.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(input).toHaveValue("123.45");
    await save.click();
    await expect.poll(() => saves.length).toBe(2);
    assert.deepEqual(saves[1], saves[0]);
    session = "b";
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(main).toContainText("Reload the page to see your own");
    await expect(input).toHaveCount(0);
  } finally { await context.close(); }
});

test("Q9: a replacement file invalidates the preview immediately and an uncertain add retries unchanged", async () => {
  const context = await v2Context(browser, storageState, 360);
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      File.prototype.text = () => new Promise(resolve => { window.finishRead = resolve; });
    });
    const adds = [];
    await page.route("**/crew/import", route => {
      const body = route.request().postDataJSON();
      const confirmed = !!body.commandId;
      if (confirmed) adds.push(body);
      if (adds.length === 1) return route.abort();
      if (adds.length === 2) return route.fulfill({ json: { version: "crew-import-result.v1", confirmed, rows: [] } });
      return route.fulfill({ json: { version: "crew-import-result.v1", confirmed, rows: [
        { line: 1, status: confirmed ? "imported" : "ready", displayName: body.text.split(",")[0], trade: "Tiler", workingDays: null },
      ] } });
    });
    await page.goto(origin + "/crew", { timeout: 60000 });
    const panel = page.getByRole("main").getByRole("group", { name: "Add your crew from a list" });
    await panel.locator("textarea").fill("Alex,Tiler,07700900123");
    const check = panel.getByText("Check the list", { exact: true });
    await check.click();
    await expect(panel).toContainText("1 ready to add");
    await panel.locator("input").setInputFiles({ name: "new.csv", mimeType: "text/csv", buffer: Buffer.from("Sam,Tiler,07700900124") });
    await expect(panel.getByTestId("crew-import-rows")).toHaveCount(0);
    await expect(panel.getByRole("button", { name: /Add .*to crew/ })).toBeDisabled();
    await page.evaluate(() => window.finishRead("Sam,Tiler,07700900124"));
    await check.click();
    const add = panel.getByText("Add 1 to crew", { exact: true });
    await add.click();
    await expect(panel.getByRole("alert")).toContainText("couldn't confirm");
    await add.click();
    await expect.poll(() => adds.length).toBe(2);
    await expect(panel.getByRole("alert")).toContainText("couldn't confirm");
    await add.click();
    await expect(panel).toContainText("Added 1 person");
    assert.equal(adds.length, 3);
    assert.deepEqual(adds[2], adds[0]);
    assert.deepEqual(adds[1], adds[0]);
    assert.equal(adds[0].text, "Sam,Tiler,07700900124");
  } finally { await context.close(); }
});
