import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { createIdentityApplication } from "../../apps/api/dist/auth/index.js";
import { SwapTellApplication, createWorkspaceApplication } from "../../apps/api/dist/workspace/index.js";
import { M1_QUOTE_POLICY, quoteDocumentV1, renderQuotePdf, sameCustomerProposals, statesPrice } from "../../packages/core/dist/index.js";
import { CrewBriefRepository, DEMO_TENANT_ID, MaterialsEnquiryRepository, MeasurementRepository, WorkPlanRepository, appendAuditBatch, authenticatePracticeSession, verifyAuditChain, withTenant, workPlanTemplates } from "../../packages/db/dist/index.js";
import { FactReplyRepository, openFactAnswerFor, openFactCommandV1 } from "../../packages/db/dist/index.js";
// V2-C3C
import { CrewContactRepository } from "../../packages/db/dist/index.js";
// V2-DF-11
import { AccountsExportRepository } from "../../packages/db/dist/index.js";
// V2-F8
import { SiteAttendanceRepository } from "../../packages/db/dist/index.js";
// V2-SQ-E
import { FirmProfileRepository, QuoteDeliveryRepository, QuoteDocumentRepository } from "../../packages/db/dist/index.js";
// V2-DF-12
import { SPOKEN_NOTES_LINE, quotePdfText } from "../../packages/core/dist/index.js";
// V2-E7 reminders.
import { FactReminderRepository } from "../../packages/db/dist/index.js";
import { daysBefore, londonEight } from "../../packages/db/dist/v2-fact-reminder-policy.js";
import { FactReminderApplication } from "../../apps/api/dist/workspace/index.js";
// V2-G1
import { SnagRepository, practiceMaterialPool } from "../../packages/db/dist/index.js";
import { embeddedSystemId, storageData, verifyDatabaseTarget } from "./local-targets.mjs";
import { migrationUrl, validateSettings } from "./settings.mjs";

import { joineryTemplate } from "./fixtures/joinery-template.mjs";
// V2-PX
import { uploadPracticePhoto } from "./test/practice-photo.mjs";
// Q99 V2-CUST-LINK
import { ShadowDemoGuideRepository } from "../../packages/db/dist/index.js";
import { customerLinkRoutines, expectedIssuerBody, expectedV2Body, issuerRoutine, mainDefinition, v2Definition } from "./test/main-routines.mjs";
// V2-FL
import { readdirSync } from "node:fs";
import { auditSubjects, codeAuditSubjects, firmLockCatalog, firmLockFailures, lockProblems, pendingTables, practiceCatalogClasses, practiceCatalogProblems, runtimeReadable, unresolvedAuditEvents } from "./firm-lock/guard.mjs";

const { settings } = validateSettings({});
const origin = settings.AUTH_ALLOWED_ORIGIN;
const backend = process.env.JOBGUARD_V2_BACKEND ?? "docker";
const embedded = backend === "embedded";
const systemId = embedded ? embeddedSystemId() : process.env.JOBGUARD_V2_TEST_SYSTEM_ID;
const authSecret = readFileSync(new URL("../../.jobguard/v2-auth-secret", import.meta.url), "utf8");
const admin = new Pool({ connectionString: migrationUrl, max: 1 });
const runtime = new Pool({ connectionString: settings.DATABASE_URL, max: 3 });
const identity = createIdentityApplication({ ...settings, AUTH_CODE_SECRET: authSecret });

async function request(path, { body, cookies, csrf } = {}) {
  return fetch(origin + path, {
    headers: { origin, "content-type": "application/json", ...(cookies && { cookie: cookies }),
      ...(csrf && { "x-csrf-token": csrf }) },
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
}

async function json(response, status = 200) {
  const body = await response.json();
  assert.equal(response.status, status, body.code ?? response.statusText);
  return body;
}

// Reuse the signed-in sessions across this suite to stay within the real OTP limit.
const sessions = new Map();
function signIn(localPart) {
  if (!sessions.has(localPart)) sessions.set(localPart, openSession(localPart));
  return sessions.get(localPart);
}

async function openSession(localPart, purpose = "signin") {
  const input = { email: localPart + "@jobguard-v2.invalid", purpose };
  const { fixtureCode } = await json(await request("/api/auth/request", {
    body: { version: "identity-request.v1", ...input },
  }));
  const response = await request("/api/auth/verify", {
    body: { version: "identity-verify.v1", ...input, code: fixtureCode },
  });
  const { csrfToken } = await json(response);
  const signedIn = response.headers.getSetCookie()[0].split(";", 1)[0];
  const { memberships } = await json(await request("/api/auth/session", { cookies: signedIn }));
  assert.equal(memberships.length, 1);
  assert.equal(memberships[0].role, "owner");
  return {
    ...await enterPractice(signedIn, csrfToken), signedIn, csrfToken, membershipId: memberships[0].id,
    realContext: await identity.context({ sessionToken: signedIn.slice("jobguard_session=".length),
      requestedTenantId: memberships[0].tenantId, csrfToken, origin }),
  };
}

async function enterPractice(signedIn, csrfToken) {
  const practice = await request("/api/auth/practice", {
    cookies: signedIn, csrf: csrfToken, body: { version: "linked-practice-company.v1", action: "enter" },
  });
  await json(practice);
  const sessionCookie = practice.headers.getSetCookie().find(cookie => cookie.startsWith("jg_session="));
  return {
    cookies: [signedIn, ...practice.headers.getSetCookie().map(cookie => cookie.split(";", 1)[0])].join("; "),
    sessionId: sessionCookie.split(";", 1)[0].slice("jg_session=".length),
  };
}

const jobsPath = "/api/jobs?tenantId=" + DEMO_TENANT_ID;
const counts = async () => (await admin.query(`SELECT
  (SELECT count(*)::int FROM identity.user_email) AS identities,
  (SELECT count(*)::int FROM control_plane.identity_practice_company) AS firms,
  (SELECT count(*)::int FROM app.job) AS jobs,
  (SELECT count(*)::int FROM app.customer) AS customers,
  (SELECT count(*)::int FROM app.merchant) AS merchants,
  (SELECT count(*)::int FROM app.job_party_binding) AS bindings,
  (SELECT count(*)::int FROM app.material_requirement) AS materials,
  (SELECT count(*)::int FROM app.quote_revision) AS revisions,
  (SELECT count(*)::int FROM app.quote_document_version) AS documents,
  (SELECT count(*)::int FROM app.quote_acceptance) AS acceptances,
  (SELECT count(*)::int FROM app.action_outbox) AS sends`)).rows[0];

let jobId, firstSession, secondSession;
before(async () => {
  await verifyDatabaseTarget(admin, systemId, embedded);
  process.env.JOBGUARD_LOCAL_V2 = "1";
  const proposals = await admin.query(`SELECT job_id, model FROM app.job_record_proposal`);
  assert.equal(proposals.rowCount, 1);
  assert.equal(proposals.rows[0].model, "fixture-capture-v1");
  jobId = proposals.rows[0].job_id;
  await installEnqueueLog();
});
after(async () => Promise.all([admin.end(), runtime.end(), identity.provider.repository.pool.end()]));

// V2-SX revision 5: fixed GET boundaries, using this suite's existing cache.
// Pilot gate: these tests do not prove main's MON-5/MON-8 real-role refusals.
import { assertBuilderPositive, assertBuilderRouteRefuses, assertSignedOutBuilderRefuses,
  bindBuilderRoutes, guardCachedSignIn } from "./test/refusals.mjs";
const sxCachedSignIn = signIn;
signIn = guardCachedSignIn(sxCachedSignIn);
let sxRoutes;
async function sxRequest(path, { transport, method, body, cookies, csrf, tenantId } = {}) {
  const target = transport === "api" ? settings.NEXT_PUBLIC_API_URL : origin;
  return fetch(target + path, {
    method: method ?? (body === undefined ? "GET" : "POST"), redirect: "manual",
    headers: { origin, "content-type": "application/json", ...(cookies && { cookie: cookies }),
      ...(csrf && { "x-csrf-token": csrf }), ...(tenantId && { "x-tenant-id": tenantId }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}
test("SX fixed GET list has working positive controls before checking refusals", async t => {
  const routes = bindBuilderRoutes({ jobId, tenantId: DEMO_TENANT_ID });
  sxRoutes = [];
  // Finish ALL mandatory positives first. In particular 2, 6 and 9 must not
  // be mistaken for refusals if this seed cannot read them (planner stop).
  for (const route of routes) {
    if (await assertBuilderPositive({ request: sxRequest, signIn, route })) sxRoutes.push(route);
    else t.diagnostic(`SX dropped optional route 10: ${route.path}; no 200 illustration source`);
  }
  const second = await signIn("second-builder");
  assert.notEqual(second.realContext.tenantId, DEMO_TENANT_ID);
  const { context: practice } = await authenticatePracticeSession(runtime, second.sessionId);
  assert.equal(practice.tenantId, DEMO_TENANT_ID);
  for (const context of [second.realContext, practice]) {
    await withTenant(runtime, context, async db => {
      assert.equal((await db.$client.query("SELECT id FROM app.job WHERE id=$1", [jobId])).rowCount, 0);
    });
  }
  for (const route of sxRoutes) {
    const observed = await assertBuilderRouteRefuses({ request: sxRequest, signIn, route });
    for (const result of observed) t.diagnostic(`SX ${route.transport ?? "web"} ${route.path} ${result.case}: ${result.status} ${result.code}`);
  }
});
// End V2-SX positive and refusal block.

test("a fresh owner session reloads the fictional job, both work areas and the exact acceptance", async () => {
  firstSession = await signIn("builder");
  const { cookies } = firstSession;
  const first = await json(await request(jobsPath, { cookies }));
  const second = await json(await request(jobsPath, { cookies }));
  assert.deepEqual(second, first);
  assert.equal(first.jobs.length, 1);
  assert.equal(first.jobs[0].id, jobId);
  assert.match(first.jobs[0].title, /Occupied-home kitchen splashback and hall decorating/u);

  const path = `/api/jobs/${jobId}`;
  const capture = await json(await request(path + "/proposal", { cookies }));
  assert.deepEqual(capture.review.lines.map(line => line.room).sort(), ["Hall decorating", "Kitchen splashback"]);
  assert.match(capture.source.text, /tiler@jobguard-v2\.invalid/u);
  assert.match(capture.source.text, /decorator@jobguard-v2\.invalid/u);
  const parties = await json(await request(path + "/parties", { cookies }));
  assert.equal(parties.current.customer.email, "customer@jobguard-v2.invalid");
  const material = await json(await request(path + "/materials", { cookies }));
  assert.equal(material.materials[0].merchant, "Fictional Teacup Tile Merchant");
  const delivery = await json(await request(path + "/quotes/delivery", { cookies }));
  assert.equal(delivery.status, "simulated_delivery");
  assert.equal(delivery.effects.realExternalActions, 0);
  const accepted = await json(await request(path + "/quotes/acceptance", { cookies }));
  assert.deepEqual(await json(await request(path + "/quotes/acceptance", { cookies })), accepted);
  assert.equal(accepted.jobStatus, "accepted");
  assert.equal(accepted.activeAcceptance.documentId, accepted.currentDocument.id);
  assert.equal(accepted.activeAcceptance.documentVersion, accepted.currentDocument.version);
  assert.equal(accepted.activeAcceptance.documentHash, accepted.currentDocument.hash);
  assert.equal(accepted.activeAcceptance.totalPence, accepted.currentDocument.totalPence);
  assert.deepEqual(accepted.effects, { platformObligations: 0, settlements: 0, recoveryFees: 0 });
  assert.equal((await request(`/jobs/${jobId}/work`, { cookies })).status, 200);
});

test("the checked bootstrap reruns without duplicating or delivering anything", async () => {
  const before = await counts();
  assert.deepEqual(before, { identities: 2, firms: 2, jobs: 1, customers: 1, merchants: 1,
    bindings: 1, materials: 1, revisions: 1, documents: 1, acceptances: 1, sends: 1 });
  const targets = Object.fromEntries(Object.entries(settings).filter(([key]) =>
    key !== "MIGRATION_DATABASE_URL" && !(embedded && key.startsWith("S3_"))));
  const result = spawnSync(process.execPath, ["tools/v2/bootstrap.mjs", systemId, backend], {
    env: { PATH: process.env.PATH, ...targets, JOBGUARD_LOCAL_V2: "1", JOBGUARD_V2_BACKEND: backend,
      ...(embedded && { JOBGUARD_V2_STORAGE_DIR: storageData }),
      NODE_OPTIONS: "--import=./tools/v2/network.mjs" },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`${origin}/jobs/${jobId}/work#quote`));
  assert.doesNotMatch(result.stdout, /v2\.delivery\.captured/u);
  assert.deepEqual(await counts(), before);
});

test("the second firm's fresh session cannot list or open the job, and forced RLS hides its rows", async () => {
  secondSession = await signIn("second-builder");
  const { cookies, realContext, sessionId } = secondSession;
  assert.deepEqual((await json(await request(jobsPath, { cookies }))).jobs, []);
  for (const suffix of ["proposal", "quotes", "quotes/acceptance"]) {
    assert.deepEqual(await json(await request(`/api/jobs/${jobId}/${suffix}`, { cookies }), 404),
      { code: "NOT_FOUND" });
  }
  assert.notEqual(realContext.tenantId, DEMO_TENANT_ID);
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const { rows: [runtimeRole] } = await runtime.query(
    "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user",
  );
  assert.deepEqual(runtimeRole, { rolsuper: false, rolbypassrls: false });
  for (const scope of [realContext, context]) {
    await withTenant(runtime, scope, async db => {
      const tables = ["app.job", "app.quote_acceptance", "app.quote_document_version", "app.job_record_proposal", "app.capture_source"];
      const { rows } = await db.$client.query(`SELECT relrowsecurity AND relforcerowsecurity AS forced
        FROM pg_class WHERE oid=ANY($1::regclass[])`, [tables]);
      assert.equal(rows.length, tables.length);
      assert.ok(rows.every(row => row.forced));
      for (const [table, column, value] of [
        ["app.job", "id", jobId],
        ["app.quote_acceptance", "job_id", jobId],
        ["app.quote_document_version", "job_id", jobId],
        ["app.job_record_proposal", "job_id", jobId],
        ["app.capture_source", "id", "e2020000-0000-4000-8000-000000000001"],
      ]) {
        assert.equal((await db.$client.query(`SELECT id FROM ${table} WHERE ${column}=$1`, [value])).rowCount, 0, table);
      }
      const permission = await db.$client.query("SELECT has_column_privilege(current_user,'app.job','title','UPDATE') allowed");
      if (permission.rows[0].allowed) {
        assert.equal((await db.$client.query("UPDATE app.job SET title=title WHERE id=$1", [jobId])).rowCount, 0);
      }
    });
  }
});

const planSource = (jobId, quoteRevisionId) => ({ version: "work-plan-source.v1", jobId, quoteRevisionId });
const planTables = ["app.v2_work_plan", "app.v2_work_plan_task"];
const planCounts = async quoteRevisionId => (await Promise.all(planTables.map(async table =>
  (await admin.query(`SELECT count(*)::int AS count FROM ${table} WHERE quote_revision_id=$1`, [quoteRevisionId]))
    .rows[0].count)));

async function acceptedPlanSource() {
  const { rows: [quote] } = await admin.query(`SELECT d.quote_revision_id FROM app.quote_acceptance a
    JOIN app.quote_document_version d ON (d.tenant_id,d.job_id,d.id)=(a.tenant_id,a.job_id,a.document_id)
    WHERE a.job_id=$1`, [jobId]);
  return planSource(jobId, quote.quote_revision_id);
}

test("the V2 accepted quote produces one plan after concurrent generation, reopening and retrying", async () => {
  const { sessionId } = await signIn("builder");
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const source = await acceptedPlanSource();
  const before = await counts();
  const plans = new WorkPlanRepository(runtime);
  assert.equal(await plans.read(context, source), null);
  const [first, second] = await Promise.all([plans.generate(context, source), plans.generate(context, source)]);
  assert.deepEqual(second, first);
  const reopened = new Pool({ connectionString: settings.DATABASE_URL, max: 1 });
  try {
    const { context: reopenedContext } = await authenticatePracticeSession(reopened, sessionId);
    assert.deepEqual(await new WorkPlanRepository(reopened).read(reopenedContext, source), first);
  } finally {
    await reopened.end();
  }
  assert.deepEqual(await plans.generate(context, source), first);
  assert.deepEqual(await planCounts(source.quoteRevisionId), [1, 4]);

  const { rows: scope } = await admin.query(
    "SELECT scope_item_id, category FROM app.quote_line WHERE quote_revision_id=$1", [source.quoteRevisionId],
  );
  const tilingId = scope.find(line => line.category === "Tiling").scope_item_id;
  const decoratingId = scope.find(line => line.category === "Decorating").scope_item_id;
  assert.deepEqual(first.tasks.map(task => task.position), [1, 2, 3, 4]);
  assert.deepEqual(first.tasks.filter(task => task.trade === "tiler").map(task => task.scopeItemId), [tilingId, tilingId]);
  const hall = first.tasks.filter(task => task.trade === "decorator");
  assert.deepEqual(hall.map(task => task.scopeItemId), [decoratingId, decoratingId]);
  assert.deepEqual(hall.map(task => task.dependsOn), [
    [], [{ scopeItemId: decoratingId, templateTaskKey: "decorating-prepare" }],
  ]);
  assert.deepEqual(await counts(), before);
});

test("a draft from typed capture produces one plan using a second template data file", async () => {
  const { sessionId } = await signIn("builder");
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const { capture, quote } = createWorkspaceApplication({ pool: runtime, sessionId });
  const saved = await capture.create({
    contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: randomUUID(),
    fixtureId: "v2-c1-typed-joinery",
    source: { kind: "text", text: "JOB: Fit a shelf\nITEM: Fit a timber shelf | QTY: 1 | UNIT: item | RATE: £95.00" },
  });
  const review = await capture.save(saved.jobId, {
    contractVersion: "proposal_review_command_v1", expectedRevision: 0,
    review: {
      version: "proposal_review_v1", jobId: saved.jobId, proposalId: saved.proposalId, reviewId: saved.reviewId,
      revision: 0,
      questions: saved.proposal.questions.map(({ question }) => ({
        id: randomUUID(), question: question.value, blocking: true, disposition: "answered",
        answer: "Builder will supply the shelf and clear the work area.",
      })),
      lines: saved.proposal.lines.map(line => ({
        id: line.id, scopeItemId: line.scopeItemId, origin: "proposal", description: line.description.value,
        room: "Utility", category: "Joinery", quantity: line.quantity.value, unit: line.unit.value,
        unitPricePence: line.unitPricePence.value, disposition: "accepted",
        dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: line.sourceExcerpt,
      })),
    },
  });
  await capture.confirm(saved.jobId, {
    contractVersion: "proposal_review_confirm_v1", commandId: randomUUID(), expectedRevision: review.review.revision,
  });
  const workspace = await quote.get(saved.jobId);
  const draft = await quote.save(saved.jobId, {
    contractVersion: "quote_draft_command_v1", draftId: randomUUID(), expectedRevision: 0,
    currency: M1_QUOTE_POLICY.currency, taxPolicyVersion: M1_QUOTE_POLICY.taxPolicyVersion,
    lines: workspace.scope.map(line => ({
      ...line, id: randomUUID(), origin: "captured", included: true, exclusionReason: null,
      discountPercent: "0", taxTreatment: M1_QUOTE_POLICY.taxTreatment, rateProvenance: "entered",
      category: "Joinery", region: null,
    })),
  });
  const source = planSource(saved.jobId, draft.draft.currentRevisionId);
  const before = await counts();
  const plans = new WorkPlanRepository(runtime, joineryTemplate);
  const generated = await plans.generate(context, source);
  assert.equal(generated.templateKey, joineryTemplate.key);
  assert.deepEqual(generated.tasks, [{
    key: "fit-shelf", title: "Fit the shelf", trade: "joiner", durationMinutes: 45, dependsOn: [],
    materialNeeds: ["Shelf", "Brackets"], proofPoints: ["Photo of fitted shelf"], customerChoices: ["Shelf finish"],
    position: 1, scopeItemId: saved.proposal.lines[0].scopeItemId,
  }]);
  assert.deepEqual(await plans.generate(context, source), generated);
  assert.deepEqual(await planCounts(source.quoteRevisionId), [1, 1]);
  assert.deepEqual(await counts(), before);
  const { rows: [{ paid }] } = await admin.query(`SELECT count(*)::int AS paid
    FROM app.job_record_proposal WHERE model IS DISTINCT FROM 'fixture-capture-v1'`);
  assert.equal(paid, 0);
});

test("forced work plan policies isolate the second firm's real and shared practice sessions", async () => {
  const { sessionId, realContext } = await signIn("second-builder");
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  assert.equal(context.tenantId, DEMO_TENANT_ID);
  assert.notEqual(realContext.tenantId, context.tenantId);
  const source = await acceptedPlanSource();
  const { rows: [task] } = await admin.query(`SELECT scope_item_id, template_task_key
    FROM app.v2_work_plan_task WHERE quote_revision_id=$1 ORDER BY position LIMIT 1`, [source.quoteRevisionId]);
  const { rows } = await admin.query(`SELECT
    relrowsecurity AND relforcerowsecurity AS forced, relowner::regrole::text AS owner,
    has_table_privilege('jobguard_runtime',oid,'SELECT') AS can_read,
    has_table_privilege('jobguard_runtime',oid,'INSERT') AS can_insert,
    has_table_privilege('jobguard_runtime',oid,'UPDATE,DELETE,TRUNCATE') AS can_mutate,
    has_table_privilege('jobguard_identity',oid,'SELECT,INSERT,UPDATE,DELETE') AS identity_access,
    has_table_privilege('jobguard_worker',oid,'SELECT,INSERT,UPDATE,DELETE') AS worker_access,
    has_table_privilege('jobguard_infrastructure',oid,'SELECT,INSERT,UPDATE,DELETE') AS infra_access
    FROM pg_class WHERE oid=ANY($1::regclass[])`, [planTables]);
  assert.deepEqual(rows, planTables.map(() => ({
    forced: true, owner: "jobguard_migration", can_read: true, can_insert: true, can_mutate: false,
    identity_access: false, worker_access: false, infra_access: false,
  })));

  const plans = new WorkPlanRepository(runtime);
  for (const outsider of [realContext, context]) {
    assert.equal(await plans.read(outsider, source), null);
    await assert.rejects(plans.generate(outsider, source), { code: "QUOTE_REVISION_NOT_FOUND" });
    const key = [DEMO_TENANT_ID, jobId, source.quoteRevisionId];
    for (const [table, column, insert, values] of [
      [planTables[0], "template_key", "(tenant_id,job_id,quote_revision_id,template_key) VALUES($1,$2,$3,$4)",
        [...key, "splashback-decorating.v1"]],
      [planTables[1], "position", "(tenant_id,job_id,quote_revision_id,scope_item_id,template_task_key,position) VALUES($1,$2,$3,$4,$5,1)",
        [...key, task.scope_item_id, task.template_task_key]],
    ]) {
      const query = (sql, params) => withTenant(runtime, outsider, db => db.$client.query(sql, params));
      const where = "WHERE (tenant_id,job_id,quote_revision_id)=($1,$2,$3)";
      assert.equal((await query(`SELECT * FROM ${table} ${where}`, key)).rowCount, 0);
      await assert.rejects(query(`INSERT INTO ${table} ${insert}`, values),
        { code: "42501", message: /row-level security policy/u });
      await assert.rejects(query(`UPDATE ${table} SET ${column}=${column} ${where}`, key), { code: "42501" });
      await assert.rejects(query(`DELETE FROM ${table} ${where}`, key), { code: "42501" });
    }
  }
  assert.deepEqual(await planCounts(source.quoteRevisionId), [1, 4]);
});

const planQuery = { version: "work-plan-query.v1" };
const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
const customTaskKey = "custom-scope-item";

async function draftForPlan(categories = ["Tiling", "Decorating", "Joinery", "Metalwork"],
  descriptions = ["Tile the kitchen", "Decorate the hall", "Fit a shelf", "Repair a rail"], localPart = "builder", spoken = false) {
  const { sessionId, realContext } = await signIn(localPart);
  const { capture, quote, workPlan } = createWorkspaceApplication({ pool: runtime, sessionId });
  const saved = await capture.create({
    contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: randomUUID(),
    fixtureId: "v2-c2-draft-editing",
    // V2-DF-12: spoken, the same words arrive as an on-device transcript.
    source: { kind: spoken ? "browser_local_transcript" : "text", text: ["JOB: Plan a fictional renovation",
      ...descriptions.map(description => `ITEM: ${description} | QTY: 1 | UNIT: item | RATE: £95.00`)].join("\n"),
      ...(spoken ? { acquisition: { contractVersion: "browser_local_dictation_v1", language: "en-GB", processLocally: true,
        audioUploaded: false, audioStored: false, humanEdited: false } } : {}) },
  });
  const draftJob = saved.jobId;
  const review = await capture.save(draftJob, {
    contractVersion: "proposal_review_command_v1", expectedRevision: 0,
    review: {
      version: "proposal_review_v1", jobId: draftJob, proposalId: saved.proposalId, reviewId: saved.reviewId,
      revision: 0,
      questions: saved.proposal.questions.map(({ question }) => ({
        id: randomUUID(), question: question.value, blocking: true, disposition: "answered",
        answer: "The fictional builder will clear the work area.",
      })),
      lines: saved.proposal.lines.map((line, index) => ({
        id: line.id, scopeItemId: line.scopeItemId, origin: "proposal", description: line.description.value,
        room: "Hall", category: categories[index], quantity: line.quantity.value, unit: line.unit.value,
        unitPricePence: line.unitPricePence.value, disposition: "accepted",
        dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: line.sourceExcerpt,
      })),
    },
  });
  await capture.confirm(draftJob, {
    contractVersion: "proposal_review_confirm_v1", commandId: randomUUID(), expectedRevision: review.review.revision,
  });
  const { scope } = await quote.get(draftJob);
  const lines = descriptions.map((description, index) => ({
    ...scope.find(line => line.description === description), id: randomUUID(), origin: "captured",
    included: true, exclusionReason: null, discountPercent: "0", taxTreatment: M1_QUOTE_POLICY.taxTreatment,
    rateProvenance: "entered", category: categories[index], region: null,
  }));
  const draftId = randomUUID();
  const save = (expectedRevision, nextLines = lines) => quote.save(draftJob, {
    contractVersion: "quote_draft_command_v1", draftId, expectedRevision, lines: nextLines,
    currency: M1_QUOTE_POLICY.currency, taxPolicyVersion: M1_QUOTE_POLICY.taxPolicyVersion,
  });
  await save(0);
  const read = () => workPlan.read(draftJob, planQuery);
  const edit = command => workPlan.edit(draftJob, command);
  return { draftJob, realContext, sessionId, lines, save, read, edit };
}

// V2-C9: reading the plan (GET) never makes it; "Make the plan" (POST make) does, once.
test("C9 the work-plan read never makes the plan; Make the plan makes it once, even pressed twice at once", async () => {
  const { draftJob } = await draftForPlan();
  const { cookies } = await signIn("builder");
  const path = `/api/v2-backend/jobs/${draftJob}/work-plan`;
  const plans = async () => (await admin.query("SELECT count(*)::int AS n FROM app.v2_work_plan WHERE job_id = $1", [draftJob])).rows[0].n;
  for (let read = 0; read < 2; read++) {
    const response = await request(path, { cookies });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { planMade: false });
  }
  assert.equal(await plans(), 0, "reading made no plan");
  const make = { version: "work-plan-make-command.v1" };
  assert.equal((await request(`${path}/make`, { cookies, body: { version: "work-plan-make-command.v0" } })).status, 400);
  assert.equal(await plans(), 0, "a wrong command makes nothing");
  const [first, second] = await Promise.all([request(`${path}/make`, { cookies, body: make }),
    request(`${path}/make`, { cookies, body: make })].map(async response => json(await response)));
  assert.equal(first.planMade, true);
  assert.equal(first.state, "draft");
  assert.ok(first.tasks.length > 0, "the made plan has the quote's tasks");
  assert.deepEqual(second, first, "two presses at once give one plan and the same answer");
  assert.equal(await plans(), 1);
  assert.deepEqual(await planCounts(first.quoteRevisionId), [1, first.tasks.length]);
  assert.deepEqual(await json(await request(path, { cookies })), first, "the read now returns the made plan");
  assert.deepEqual(await json(await request(`${path}/make`, { cookies, body: make })), first, "pressing again changes nothing");
  assert.deepEqual(await planCounts(first.quoteRevisionId), [1, first.tasks.length]);
});

// V2-SQ-F: new plans use trades.v1; a stored plan keeps its own template on read and on refresh.
test("SQ-F a spoken bathroom job plans in stage order with no splashback or hall task; Other stays unplanned", async () => {
  const categories = ["Tiling", "Decorating", "Plumbing", "Electrics", "Plastering", "Other"];
  const { lines, read, edit, save } = await draftForPlan(categories,
    ["Tile the walls", "Paint the ceiling", "Fit the new suite", "Move two sockets", "Skim the walls", "Fit a mirror"]);
  const [tiling, decorating, plumbing, electrics, plastering, other] = lines.map(line => line.scopeItemId);
  const plan = await read();
  assert.equal(plan.templateKey, "trades.v1");
  assert.deepEqual(plan.tasks.map(task => [task.key, task.scopeItemId, task.position]), [
    ["plumbing-first-fix", plumbing, 1], ["electrics-first-fix", electrics, 2],
    ["plastering-plaster", plastering, 3], ["plastering-dry", plastering, 4],
    ["plumbing-second-fix", plumbing, 5], ["electrics-second-fix", electrics, 6],
    ["tiling-prepare", tiling, 7], ["tiling-tile", tiling, 8],
    ["decorating-prepare", decorating, 9], ["decorating-paint", decorating, 10],
  ]);
  assert.equal(plan.tasks.some(task => /splashback|hall/iu.test(`${task.key} ${task.title}`)), false);
  assert.deepEqual(plan.tasks.find(task => task.key === "plumbing-second-fix").dependsOn,
    [{ scopeItemId: plumbing, templateTaskKey: "plumbing-first-fix" }]);
  assert.deepEqual(plan.unplanned.map(item => item.scopeItemId), [other]);
  assert.equal("stage" in plan.tasks[0], false, "stage orders the stored rows and is not part of a task");
  // An Other line takes a custom task, an edit replays, and a quote save refreshes the plan under trades.v1.
  const custom = planEdit(plan, { scopeItemId: other, key: customTaskKey }, { position: 11, trade: "joiner", durationMinutes: 60 });
  const receipt = await edit(custom);
  assert.deepEqual(await edit(custom), receipt);
  const edited = await read();
  assert.deepEqual(edited.tasks.at(-1).scopeItemId, other);
  await save(1);
  const refreshed = await read();
  assert.equal(refreshed.templateKey, "trades.v1");
  assert.notEqual(refreshed.quoteRevisionId, plan.quoteRevisionId);
  assert.deepEqual(refreshed.tasks.slice(0, 10).map(task => task.key), plan.tasks.map(task => task.key));
  assert.equal(refreshed.tasks.at(-1).scopeItemId, other, "the custom task follows the refresh");
});

test("third desktop review P2-8: captured tiling and decorating keep their trade and get trades.v1 tasks", async () => {
  const { sessionId } = await signIn("builder");
  const { capture } = createWorkspaceApplication({ pool: runtime, sessionId });
  const saved = await capture.create({ contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: randomUUID(),
    fixtureId: "v2-p2-8-trades", source: { kind: "text", text: "In the bathroom tile the floor for four hundred pounds and in the bedroom paint the walls for three hundred pounds" } });
  const categories = saved.proposal.lines.map(line => line.category);
  assert.ok(categories.includes("Tiling"), JSON.stringify(categories));
  assert.ok(categories.includes("Decorating"), JSON.stringify(categories));
  const { read } = await draftForPlan(categories, saved.proposal.lines.map(line => line.description.value));
  const plan = await read();
  assert.equal(plan.templateKey, "trades.v1");
  assert.ok(plan.tasks.some(task => task.key === "tiling-tile") && plan.tasks.some(task => task.key === "decorating-paint"));
});
test("SQ-F a plan stored under the splashback template reads back identically and its refresh stays on it", async () => {
  const { draftJob, sessionId, save, read } = await draftForPlan();
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const splashback = workPlanTemplates.get("splashback-decorating.v1");
  const { rows: [{ current_revision_id: revision }] } = await admin.query(
    "SELECT current_revision_id FROM app.quote_draft WHERE job_id=$1", [draftJob]);
  const stored = await new WorkPlanRepository(runtime, splashback).generate(context, planSource(draftJob, revision));
  assert.equal(stored.templateKey, "splashback-decorating.v1");
  assert.deepEqual(stored.tasks.map(task => task.key), ["prepare-splashback", "tile-splashback", "prepare-hall", "paint-hall"]);
  assert.deepEqual(await new WorkPlanRepository(runtime).read(context, planSource(draftJob, revision)), stored);
  assert.deepEqual(await read(), stored);
  await save(1);
  const refreshed = await read();
  assert.equal(refreshed.templateKey, "splashback-decorating.v1");
  assert.notEqual(refreshed.quoteRevisionId, revision);
  assert.deepEqual(refreshed.tasks.map(task => task.key), stored.tasks.map(task => task.key));
  const { rows } = await admin.query("SELECT template_key FROM app.v2_work_plan WHERE job_id=$1 ORDER BY created_at", [draftJob]);
  assert.deepEqual(rows.map(row => row.template_key), ["splashback-decorating.v1", "splashback-decorating.v1"]);
});

function planEdit(plan, task, changes) {
  return { version: "work-plan-edit.v1", commandId: randomUUID(), quoteRevisionId: plan.quoteRevisionId,
    expectedVersion: plan.version, scopeItemId: task.scopeItemId, taskKey: task.key, changes };
}

test("a custom task is ordered and edited tasks survive a fresh signed-in session", async () => {
  const { draftJob, realContext, lines, read, edit } = await draftForPlan();
  const [,, shelf, rail] = lines;
  const plan = await read();
  assert.equal(plan.version, 0);
  assert.deepEqual(plan.unplanned, [shelf, rail].map(line => ({
    scopeItemId: line.scopeItemId, title: line.description, status: "Unplanned",
  })));
  const task = plan.tasks[2];
  const command = planEdit(plan, task, { position: 1, trade: "painter", durationMinutes: 77 });
  const receipt = await edit(command);
  const { rows: [actor] } = await admin.query(`
    SELECT id FROM app.membership WHERE tenant_id = $1 AND role = 'owner'
  `, [realContext.tenantId]);
  assert.equal(receipt.actorMembershipId, actor.id);
  assert.equal(receipt.commandId, command.commandId);
  assert.equal(receipt.version, 1);
  assert.ok(receipt.recordedAt instanceof Date);
  const custom = planEdit(await read(), { scopeItemId: shelf.scopeItemId, key: customTaskKey },
    { position: 2, trade: "joiner", durationMinutes: 45 });
  await assert.rejects(edit({ ...custom, changes: { trade: "joiner" } }), { code: "WORK_PLAN_INVALID_EDIT" });
  await edit(custom);
  const current = await read();
  assert.deepEqual(current.tasks.slice(0, 2).map(({ key, position, trade, durationMinutes }) =>
    ({ key, position, trade, durationMinutes })), [
    { key: task.key, position: 1, trade: "painter", durationMinutes: 77 },
    { key: customTaskKey, position: 2, trade: "joiner", durationMinutes: 45 },
  ]);
  assert.deepEqual(current.unplanned.map(item => [item.scopeItemId, item.status]), [[rail.scopeItemId, "Unplanned"]]);

  const owner = await signIn("builder");
  const fresh = await enterPractice(owner.signedIn, owner.csrfToken);
  assert.notEqual(fresh.sessionId, owner.sessionId);
  const reopened = new Pool({ connectionString: settings.DATABASE_URL, max: 1 });
  try {
    const { workPlan } = createWorkspaceApplication({ pool: reopened, sessionId: fresh.sessionId });
    assert.deepEqual(await workPlan.read(draftJob, planQuery), current);
    assert.deepEqual(await workPlan.edit(draftJob, command), receipt);
  } finally {
    await reopened.end();
  }
});

test("a draft quote save refreshes the plan, records all task changes and keeps clashing edits for review", async () => {
  const { draftJob, lines, save, read, edit } = await draftForPlan();
  const [tile, hall, shelf, rail] = lines;
  const plan = await read();
  const tilingTask = plan.tasks.find(task => task.scopeItemId === tile.scopeItemId);
  const hallTask = plan.tasks.find(task => task.scopeItemId === hall.scopeItemId);
  const tilingEdit = planEdit(plan, tilingTask, { durationMinutes: 77, trade: "specialist tiler" });
  const receipt = await edit(tilingEdit);
  await edit(planEdit(await read(), hallTask, { durationMinutes: 51 }));
  await edit(planEdit(await read(), { scopeItemId: shelf.scopeItemId, key: customTaskKey },
    { position: 2, trade: "joiner", durationMinutes: 40 }));
  const beforeSave = await counts();
  const quoteLines = [{ ...tile, description: "Tile the kitchen and upstand", quantity: "2" },
    { ...hall, included: false, exclusionReason: "Builder removed this work" }, shelf, { ...rail, category: "Decorating" }];
  const revision = await save(1, quoteLines);
  const nextId = revision.draft.currentRevisionId;
  assert.deepEqual(await planCounts(nextId), [1, 4], "the quote save persisted the refresh before a plan read");
  const refreshed = await read();
  assert.equal(refreshed.jobId, draftJob);
  assert.equal(refreshed.quoteRevisionId, nextId);
  assert.equal(refreshed.version, 0);
  assert.deepEqual(refreshed.changes.added.map(task => task.scopeItemId), [rail.scopeItemId, rail.scopeItemId]);
  assert.deepEqual(refreshed.changes.removed.map(task => task.scopeItemId), [hall.scopeItemId, hall.scopeItemId]);
  assert.equal(refreshed.changes.removed.find(task => task.key === hallTask.key).needsReview, true);
  const changed = refreshed.changes.changed.find(change => change.after.key === tilingTask.key);
  assert.equal(changed.beforeScope.description, tile.description);
  assert.equal(changed.afterScope.description, quoteLines[0].description);
  const carried = refreshed.tasks.find(task => task.key === tilingTask.key);
  assert.equal(carried.durationMinutes, 77);
  assert.equal(carried.trade, "specialist tiler");
  assert.equal(carried.needsReview, true);
  assert.deepEqual(refreshed.tasks.find(task => task.key === customTaskKey), {
    key: customTaskKey, scopeItemId: shelf.scopeItemId, title: shelf.description, position: 2,
    trade: "joiner", durationMinutes: 40, dependsOn: [], materialNeeds: [], proofPoints: [], customerChoices: [],
  });
  assert.deepEqual(await edit(tilingEdit), receipt, "a replay after regeneration returns the original receipt");
  await assert.rejects(edit({ ...tilingEdit, commandId: randomUUID() }), { code: "WORK_PLAN_VERSION_CONFLICT" });
  assert.deepEqual(await read(), refreshed);
  assert.equal((await counts()).sends, beforeSave.sends);
  const { rows: [{ paid }] } = await admin.query(`SELECT count(*)::int AS paid
    FROM app.job_record_proposal WHERE model IS DISTINCT FROM 'fixture-capture-v1'`);
  assert.equal(paid, 0);
});

test("concurrent edits refuse stale versions and exact retries have one effect", async () => {
  const { read, edit } = await draftForPlan();
  const plan = await read();
  const command = planEdit(plan, plan.tasks[0], { durationMinutes: 77 });
  const conflict = planEdit(plan, plan.tasks[0], { durationMinutes: 88 });
  const [recorded, replayed] = await Promise.all([edit(command), edit(command)]);
  assert.deepEqual(recorded, replayed);
  await assert.rejects(edit(conflict), { code: "WORK_PLAN_VERSION_CONFLICT" });
  await assert.rejects(edit({ ...command, changes: conflict.changes }), { code: "WORK_PLAN_COMMAND_CONFLICT" });
  const subsequentRace = await read();
  const outcomes = await Promise.allSettled([
    edit(planEdit(subsequentRace, plan.tasks[0], { durationMinutes: 99 })),
    edit(planEdit(subsequentRace, plan.tasks[0], { durationMinutes: 111 })),
  ]);
  assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(outcomes.find(result => result.status === "rejected").reason.code, "WORK_PLAN_VERSION_CONFLICT");
  const current = await read();
  assert.equal(current.version, 2);
  const { rows: [{ count }] } = await admin.query(
    "SELECT count(*)::int AS count FROM app.v2_work_plan_edit WHERE quote_revision_id = $1", [plan.quoteRevisionId],
  );
  assert.equal(count, 2);
});

test("forced draft edit policies hide receipts and reject writes from the second firm", async () => {
  const { draftJob, read, edit } = await draftForPlan();
  const plan = await read();
  const command = planEdit(plan, plan.tasks[0], { durationMinutes: 77 });
  const receipt = await edit(command);
  const outsider = await signIn("second-builder");
  const { workPlan } = createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId });
  await assert.rejects(workPlan.read(draftJob, planQuery), { code: "NOT_FOUND" });
  await assert.rejects(workPlan.edit(draftJob, command), { code: "NOT_FOUND" });
  const { context } = await authenticatePracticeSession(runtime, outsider.sessionId);
  const { rows: [acl] } = await admin.query(`SELECT
    relrowsecurity AND relforcerowsecurity AS forced, relowner::regrole::text AS owner,
    has_table_privilege('jobguard_runtime',oid,'SELECT') AS can_read,
    has_table_privilege('jobguard_runtime',oid,'INSERT') AS can_insert,
    has_table_privilege('jobguard_runtime',oid,'UPDATE,DELETE,TRUNCATE') AS can_mutate,
    has_table_privilege('jobguard_identity',oid,'SELECT,INSERT,UPDATE,DELETE') AS identity_access,
    has_table_privilege('jobguard_worker',oid,'SELECT,INSERT,UPDATE,DELETE') AS worker_access,
    has_table_privilege('jobguard_infrastructure',oid,'SELECT,INSERT,UPDATE,DELETE') AS infra_access
    FROM pg_class WHERE oid='app.v2_work_plan_edit'::regclass`);
  assert.deepEqual(acl, { forced: true, owner: "jobguard_migration", can_read: true, can_insert: true, can_mutate: false,
    identity_access: false, worker_access: false, infra_access: false });
  for (const scope of [outsider.realContext, context]) {
    const query = (sql, params) => withTenant(runtime, scope, db => db.$client.query(sql, params));
    const key = [DEMO_TENANT_ID, draftJob, plan.quoteRevisionId];
    const filter = "WHERE (tenant_id,job_id,quote_revision_id)=($1,$2,$3)";
    assert.equal((await query(`SELECT * FROM app.v2_work_plan_edit ${filter}`, key)).rowCount, 0);
    await assert.rejects(query(`INSERT INTO app.v2_work_plan_edit
      (tenant_id,job_id,quote_revision_id,command_id,scope_item_id,template_task_key,expected_version,changes,actor_membership_id)
      VALUES ($1,$2,$3,$4,$5,$6,1,'{"durationMinutes":88}',$7)`,
    [...key, randomUUID(), command.scopeItemId, command.taskKey, receipt.actorMembershipId]),
    { code: "42501", message: /row-level security policy/u });
    await assert.rejects(query(`UPDATE app.v2_work_plan_edit SET expected_version=2 ${filter}`, key), { code: "42501" });
    await assert.rejects(query(`DELETE FROM app.v2_work_plan_edit ${filter}`, key), { code: "42501" });
  }
  assert.equal((await runtime.query("SELECT * FROM app.v2_work_plan_edit")).rowCount, 0);
  const owner = await signIn("builder");
  const accepted = createWorkspaceApplication({ pool: runtime, sessionId: owner.sessionId }).workPlan;
  assert.equal((await accepted.read(jobId, planQuery)).state, "accepted");
  const source = await acceptedPlanSource();
  await assert.rejects(accepted.edit(jobId, { ...command, quoteRevisionId: source.quoteRevisionId }),
    { code: "WORK_PLAN_INVALID_EDIT" });
});

const switchLive = () => ({ version: "practice-activation-command.v1", commandId: randomUUID(), scenario: "no_charge" });

// V2-C7: the worker drains graphile jobs while a test runs, so counting the rows left in _private_jobs could
// miss a job (19 -> 0) or catch one still draining (0 -> 2). Instead a test-setup-only trigger logs every insert
// into _private_jobs with the database role that made it, so an enqueue counts even after the worker has
// removed it. Two kinds are logged but not compared, because they happen on the minute whatever the test does:
// the worker's own crontab ticks (graphile marks their payload _cron; the 0 -> 4 and 0 -> 5 failures), and the
// jobs the worker's own roles enqueue from those ticks (discover_outbox re-enqueues execute_outbox for every
// pending outbox row each minute). A step's own outbox rows and signals are still counted directly below, and
// any job an app or test role enqueues counts, drained or not. The C7 guard test below checks this.
const ENQUEUED = "graphile_worker jobs enqueued by the app";
const WORKER_ROLES = ["jobguard_v2_queue", "jobguard_v2_actions", "jobguard_v2_shadow"];
async function installEnqueueLog() {
  // Each suite run starts a fresh log, even on a reused database.
  await admin.query(`DROP TRIGGER IF EXISTS v2_seed_log_enqueue ON graphile_worker._private_jobs;
    DROP TABLE IF EXISTS graphile_worker.v2_seed_enqueue_log;
    CREATE TABLE graphile_worker.v2_seed_enqueue_log (
      id bigserial PRIMARY KEY, task_id integer NOT NULL, cron boolean NOT NULL, enqueued_by name NOT NULL,
      logged_at timestamptz NOT NULL DEFAULT clock_timestamp());
    CREATE OR REPLACE FUNCTION graphile_worker.v2_seed_log_enqueue() RETURNS trigger LANGUAGE plpgsql
      SECURITY DEFINER SET search_path = pg_catalog AS $$
      BEGIN
        -- session_user is the connecting role; SECURITY DEFINER changes only current_user.
        INSERT INTO graphile_worker.v2_seed_enqueue_log (task_id, cron, enqueued_by)
        VALUES (NEW.task_id, NEW.payload::jsonb ? '_cron', session_user);
        RETURN NEW;
      END $$;
    REVOKE ALL ON FUNCTION graphile_worker.v2_seed_log_enqueue() FROM PUBLIC;
    CREATE TRIGGER v2_seed_log_enqueue AFTER INSERT ON graphile_worker._private_jobs
      FOR EACH ROW EXECUTE FUNCTION graphile_worker.v2_seed_log_enqueue();`);
}
// Wait until no job is locked or due, so a job a previous step enqueued late is not counted in the next window.
// The wait is bounded and FAILS the test if the queue does not settle.
async function settleQueue(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await admin.query(`SELECT t.identifier, count(*)::int AS n FROM graphile_worker._private_jobs j
      JOIN graphile_worker._private_tasks t ON t.id = j.task_id
      WHERE j.locked_at IS NOT NULL OR (j.attempts < j.max_attempts AND j.run_at <= now()) GROUP BY t.identifier`);
    if (!rows.length) return;
    if (Date.now() > deadline) assert.fail(`graphile queue did not settle in ${timeoutMs}ms: ${JSON.stringify(rows)}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
async function effectCounts() {
  await settleQueue();
  const tables = ["app.scheduled_readiness_plan", "app.practice_exposure_schedule",
    "app.action_outbox", "infrastructure.outbox_signal", "app.job_assignment", "app.site_visit",
    "app.purchase_order_draft", "app.purchase_order_revision", "app.purchase_order_placement",
    "app.synthetic_obligation", "app.recovery_fee_derivation", "app.recovery_fee_journal", "app.success_fee_derivation",
    "app.success_fee_journal", "app.platform_fee_statement", "app.payment_fee_statement",
    "app.job_activation", "app.job_activation_terms", "app.cap_snapshot"];
  const { rows: [counts] } = await admin.query(`SELECT
    (SELECT count(*)::int FROM graphile_worker.v2_seed_enqueue_log WHERE NOT cron AND enqueued_by <> ALL($1::name[])) AS "${ENQUEUED}",
    ${tables.map(table => `(SELECT count(*)::int FROM ${table}) AS "${table}"`).join(", ")}`, [WORKER_ROLES]);
  return counts;
}

test("C7 effectCounts counts every app enqueue, even one already drained, and leaves out only the worker's own minute work", async () => {
  const before = await effectCounts();
  const probe = "v2_seed_c7_probe";
  const { rows: [{ id }] } = await admin.query("SELECT (graphile_worker.add_job($1, '{}'::json)).id", [probe]);
  // Drain it the way the worker would: the row is gone, the enqueue must still count.
  await admin.query("DELETE FROM graphile_worker._private_jobs WHERE id = $1", [id]);
  const drained = await effectCounts();
  assert.equal(drained[ENQUEUED], before[ENQUEUED] + 1, "a drained enqueue still counts");
  assert.deepEqual({ ...drained, [ENQUEUED]: before[ENQUEUED] }, before, "nothing else moved");
  // A crontab tick is logged but does not count.
  const { rows: [{ id: tick }] } = await admin.query(
    `SELECT (graphile_worker.add_job($1, json_build_object('_cron', json_build_object('ts', now(), 'backfilled', false)))).id`, [probe]);
  await admin.query("DELETE FROM graphile_worker._private_jobs WHERE id = $1", [tick]);
  assert.deepEqual(await effectCounts(), drained, "a crontab tick does not count");
  const { rows } = await admin.query(`SELECT cron FROM graphile_worker.v2_seed_enqueue_log l
    JOIN graphile_worker._private_tasks t ON t.id = l.task_id WHERE t.identifier = $1 ORDER BY l.id`, [probe]);
  assert.deepEqual(rows.map(row => row.cron), [false, true], "both enqueues were logged");
  // Every job the app enqueues in this suite so far is app work: none carries the crontab marker.
  const { rows: [{ n }] } = await admin.query(`SELECT count(*)::int AS n FROM graphile_worker.v2_seed_enqueue_log l
    JOIN graphile_worker._private_tasks t ON t.id = l.task_id
    WHERE l.cron AND t.identifier NOT IN (SELECT identifier FROM graphile_worker._private_known_crontabs) AND t.identifier <> $1`, [probe]);
  assert.equal(n, 0, "only the worker's own crontab tasks carry _cron");
  // The roles left out are exactly the worker's, and they exist; the app's runtime role is never left out.
  const { rows: roles } = await admin.query("SELECT rolname FROM pg_roles WHERE rolname = ANY($1::name[]) ORDER BY rolname", [WORKER_ROLES]);
  assert.deepEqual(roles.map(row => row.rolname), [...WORKER_ROLES].sort());
  assert.ok(!WORKER_ROLES.includes("jobguard_runtime") && !WORKER_ROLES.includes("jobguard_v2_admin"));
  const { rows: [{ by }] } = await admin.query(`SELECT enqueued_by AS by FROM graphile_worker.v2_seed_enqueue_log l
    JOIN graphile_worker._private_tasks t ON t.id = l.task_id WHERE t.identifier = $1 ORDER BY l.id LIMIT 1`, [probe]);
  assert.equal(by, "jobguard_v2_admin", "the log names the role that enqueued");
  // Each worker role, through its own login (not SET ROLE): a job it enqueues is logged under that
  // login and is not counted. A worker login without access to the queue schema can't enqueue directly.
  const logins = { jobguard_v2_queue: settings.GRAPHILE_DATABASE_URL, jobguard_v2_actions: settings.WORKER_DATABASE_URL,
    jobguard_v2_shadow: settings.SHADOW_DATABASE_URL };
  assert.deepEqual(Object.keys(logins).sort(), [...WORKER_ROLES].sort());
  const enqueuedBy = [];
  for (const [role, connectionString] of Object.entries(logins)) {
    const worker = new Pool({ connectionString, max: 1 });
    try {
      assert.equal((await worker.query("SELECT session_user::text AS who")).rows[0].who, role, `${role} logs in as itself`);
      const added = await worker.query("SELECT (graphile_worker.add_job($1, '{}'::json)).id", [probe]).then(result => result.rows[0].id,
        error => { assert.equal(error.code, "42501", `${role} is refused only for lack of privilege`); return null; });
      if (added === null) continue;
      enqueuedBy.push(role);
      await admin.query("DELETE FROM graphile_worker._private_jobs WHERE id = $1", [added]);
    } finally { await worker.end(); }
  }
  assert.ok(enqueuedBy.includes("jobguard_v2_queue"), "the queue login, which runs the crontab, can enqueue");
  const { rows: logged } = await admin.query(`SELECT enqueued_by::text AS by FROM graphile_worker.v2_seed_enqueue_log l
    JOIN graphile_worker._private_tasks t ON t.id = l.task_id WHERE t.identifier = $1 AND NOT l.cron ORDER BY l.id`, [probe]);
  assert.deepEqual(logged.map(row => row.by), ["jobguard_v2_admin", ...enqueuedBy], "each worker enqueue is logged under its own login");
  assert.deepEqual(await effectCounts(), drained, "worker enqueues do not count");
});

test("exact acceptance freezes the issued revision without scheduling, sending, booking, ordering or charging", async () => {
  const { draftJob, lines, save, read, edit } = await draftForPlan();
  const { sessionId, realContext, cookies } = await signIn("builder");
  const { parties, quote, workPlan, crewBriefs } = createWorkspaceApplication({ pool: runtime, sessionId });
  const partyView = await parties.view({ sessionId }, draftJob);
  const customer = { version: "customer.v1", type: "person", name: "Fictional V2 Customer",
    email: "customer@jobguard-v2.invalid", phone: "+447700900042" };
  await parties.command({ sessionId }, draftJob, {
    version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(),
    expectedJobRevision: partyView.jobRevision, expectedBindingId: null, customer, customerRef: null,
    site: { version: "site.v1", addressLines: ["43 Make-Believe Mews"], town: "Sampleford", postcode: "ZY1 0AA" },
    savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
    payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
  });
  const draft = await read();
  assert.equal(draft.state, "draft");
  assert.equal(draft.agreement, null);
  await assert.rejects(quote.activate(draftJob, switchLive()), { message: "ACCEPTED_PRICED_QUOTE_REQUIRED" });
  const { view: { documentId, documentVersion, contentHash } } = await quote.preview(draftJob, {
    version: "quote-preview-command.v1", recipient: customer.email,
  });
  await quote.issue(draftJob, { version: "quote-send-command.v1", commandId: randomUUID(),
    documentId, contentHash, recipient: customer.email });
  const delivered = await json(await request(`/api/jobs/${draftJob}/quotes/delivery/execute`, {
    cookies, body: { version: "quote-execute-command.v1", documentId, mode: "success" },
  }));
  assert.equal(delivered.status, "simulated_delivery");
  const target = { documentId, documentVersion, documentHash: contentHash };
  const accept = () => quote.accept(draftJob, { ...target, version: "quote-acceptance-command.v1", commandId: randomUUID(),
    statedCustomerName: customer.name, statedMethod: "verbal", acceptedAt: new Date().toISOString() });
  const effectsBeforeAcceptance = await effectCounts();
  const acceptance = await accept();
  assert.equal(acceptance.activeAcceptance.documentId, documentId);
  const accepted = await read();
  assert.deepEqual(accepted, { ...draft, state: "accepted", agreement: {
    documentId, netPence: acceptance.activeAcceptance.netPence, approvedVariations: [],
  } });
  assert.deepEqual(await effectCounts(), effectsBeforeAcceptance);

  const dates = planEdit(accepted, accepted.tasks[0], { scheduledDate: "2026-12-07" });
  await assert.rejects(edit({ ...dates, changes: { scheduledDate: "2026-02-30" } }), { code: "WORK_PLAN_INVALID_EDIT" });
  const dateReceipt = await edit(dates);
  const dated = await read();
  const assignment = planEdit(dated, dated.tasks[0], { assignee: "Fictional Tess Tile" });
  const assignmentReceipt = await edit(assignment);
  assert.deepEqual(await edit(assignment), assignmentReceipt);
  const { rows: [actor] } = await admin.query("SELECT id FROM app.membership WHERE tenant_id=$1 AND role='owner'", [realContext.tenantId]);
  for (const receipt of [dateReceipt, assignmentReceipt]) {
    assert.equal(receipt.actorMembershipId, actor.id);
    assert.ok(receipt.recordedAt instanceof Date);
  }
  const edited = await read();
  assert.equal(edited.tasks[0].scheduledDate, "2026-12-07");
  assert.equal(edited.tasks[0].assignee, "Fictional Tess Tile");
  assert.deepEqual(edited.agreement, accepted.agreement);
  assert.deepEqual(JSON.parse(await workPlan.exportInternal(draftJob, planQuery)), {
    version: "work-plan-export.v1", environment: "synthetic_demo",
    notice: "Practice sandbox — synthetic data; nothing is sent or charged", plan: edited,
  });
  const outsider = await signIn("second-builder");
  const otherPlan = createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId }).workPlan;
  await assert.rejects(otherPlan.exportInternal(draftJob, planQuery), { code: "NOT_FOUND" });

  // D4 (desktop review P2 on 097eff78): a crew brief made while accepted is kept after cancellation, but reads
  // as out of date and can't be exported or made again until the job is accepted again.
  const briefTrade = edited.tasks[0].trade;
  const briefCommand = expectedVersion => ({ version: "v2-crew-brief-command.v1", commandId: randomUUID(), trade: briefTrade,
    expectedVersion, accessWindow: "Weekdays 08:30 to 16:00", photoIds: [] });
  const briefBefore = await crewBriefs.generate(draftJob, briefCommand(0));
  const briefNow = async () => (await crewBriefs.read(draftJob, { version: "v2-crew-brief-query.v1", trade: briefTrade }))[0];
  assert.equal((await briefNow()).current, true);
  await crewBriefs.exportInternal(draftJob, briefTrade);

  const cancel = await quote.disposition(draftJob, { ...target, version: "quote-disposition-command.v1",
    commandId: randomUUID(), kind: "acceptance_cancelled", occurredAt: new Date().toISOString() });
  assert.equal(cancel.jobStatus, "quoting");
  const keptBrief = await briefNow();
  assert.deepEqual({ ...keptBrief, current: true }, { ...briefBefore, current: true }, "the brief itself is kept");
  assert.equal(keptBrief.current, false, "a brief after cancellation is out of date");
  await assert.rejects(crewBriefs.exportInternal(draftJob, briefTrade), { code: "CREW_BRIEF_OUT_OF_DATE" });
  await assert.rejects(crewBriefs.generate(draftJob, briefCommand(briefBefore.version)), { code: "CREW_BRIEF_ACCEPTED_PLAN_REQUIRED" });
  assert.equal(cancel.activeAcceptance, null);
  assert.equal(cancel.events.at(-1).kind, "acceptance_cancelled");
  const { rows: [retained] } = await admin.query("SELECT document_id, document_hash FROM app.quote_acceptance WHERE id=$1",
    [acceptance.activeAcceptance.id]);
  assert.deepEqual(retained, { document_id: documentId, document_hash: contentHash });
  const later = await save(1, lines.map((line, i) => i ? line : { ...line, description: "Unaccepted replacement scope",
    quantity: "3", unitRatePence: 30000 }));
  const laterRevisionId = later.draft.currentRevisionId;
  assert.notEqual(laterRevisionId, accepted.quoteRevisionId);
  assert.deepEqual(await planCounts(laterRevisionId), [0, 0]);
  assert.deepEqual(await read(), edited);
  const plans = new WorkPlanRepository(runtime);
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const laterSource = planSource(draftJob, laterRevisionId);
  for (const action of ["read", "generate"]) {
    await assert.rejects(plans[action](context, laterSource), { code: "WORK_PLAN_VERSION_CONFLICT" });
  }
  await assert.rejects(edit({ ...dates, commandId: randomUUID(), quoteRevisionId: laterRevisionId }), { code: "WORK_PLAN_VERSION_CONFLICT" });
  await assert.rejects(quote.activate(draftJob, switchLive()), { message: "ACCEPTED_PRICED_QUOTE_REQUIRED" });
  assert.deepEqual(await effectCounts(), effectsBeforeAcceptance);
});

const editEvents = async jobRef => (await admin.query(`SELECT tenant_id, actor_ref, payload FROM app.audit_event
  WHERE subject_type = 'job' AND subject_ref = $1 AND event_type = 'v2_work_plan.edited' ORDER BY sequence`, [jobRef])).rows;

async function verifyTenantChain(tenantId) {
  const { rows } = await admin.query(`SELECT id, tenant_id AS "tenantId", sequence::int, version, actor_ref AS "actorRef",
    event_type AS "eventType", subject_type AS "subjectType", subject_ref AS "subjectRef", occurred_at AS "occurredAt", payload,
    trim(payload_hash) AS "payloadHash", trim(previous_hash) AS "previousHash", trim(event_hash) AS "eventHash"
    FROM app.audit_event WHERE tenant_id = $1 ORDER BY sequence`, [tenantId]);
  assert.ok(rows.length > 0);
  assert.doesNotThrow(() => verifyAuditChain(rows));
}

// Generates a crew brief and rolls it back, so a test can check the brief mid-way and leave nothing stored.
async function previewBrief(sessionId, trade) {
  const rollingBack = { async connect() {
    const client = await runtime.connect();
    const query = client.query.bind(client);
    client.query = (sql, ...rest) => query(sql === "COMMIT" ? "ROLLBACK" : sql, ...rest);
    const release = client.release.bind(client);
    client.release = (...args) => { client.query = query; return release(...args); };
    return client;
  } };
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  return new CrewBriefRepository(rollingBack).generate(context, jobId, sessionId, { version: "v2-crew-brief-command.v1",
    commandId: randomUUID(), trade, expectedVersion: 0, accessWindow: "Any weekday", photoIds: [] });
}

test("existing Switch live activates a plan once and only approved variation revisions regenerate money scope", async () => {
  const { cookies, sessionId, csrfToken } = await signIn("builder");
  const { workPlan, variation, workState } = createWorkspaceApplication({ pool: runtime, sessionId });
  const accepted = await workPlan.read(jobId, planQuery);
  assert.equal(accepted.state, "accepted");
  const path = `/api/jobs/${jobId}/quotes/activation`;
  const command = switchLive();
  const before = await effectCounts();
  const activate = body => request(path, { body, cookies, csrf: csrfToken }).then(response => json(response));
  const result = await activate(command);
  assert.equal(result.activation.acceptedDocumentId, accepted.agreement.documentId);
  assert.equal(result.terms.baselineQuoteVersionId, accepted.agreement.documentId);
  const live = await workPlan.read(jobId, planQuery);
  assert.deepEqual(live, { ...accepted, state: "live", activationId: result.activation.id });
  const afterSwitch = await effectCounts();
  for (const table of ["app.job_activation", "app.job_activation_terms"]) assert.equal(afterSwitch[table], before[table] + 1);
  assert.deepEqual(await activate(command), result);
  assert.deepEqual(await activate(switchLive()), result);
  assert.deepEqual(await effectCounts(), afterSwitch);

  const proposalId = randomUUID();
  const scopeItemId = randomUUID();
  const price = { quantity: "1", unit: "item", unitRatePence: 12500, direction: "addition" };
  const vary = (action, fields) => variation.command(jobId, { version: "variation-command.v1", action, ...fields });
  const proposed = await vary("propose", { proposalId, scopeItemId, existingScopeItemId: null, lineageParentScopeItemId: null,
    description: "Add trim", captureText: "Customer asks about trim", price });
  assert.deepEqual(await workPlan.read(jobId, planQuery), live, "a pending extra adds nothing to the plan");
  const revisionId = proposed.variations.find(item => item.id === proposalId).currentRevisionId;
  const approvalId = randomUUID();
  const approve = { variationId: proposalId, revisionId, approvalId,
    attestation: "Builder-recorded practice acceptance — not an authenticated customer signature" };
  const beforeApproval = await effectCounts();
  await vary("approve", approve);
  assert.deepEqual(await effectCounts(), beforeApproval, "approval schedules, sends, books, orders and charges nothing");
  const expected = { ...live.agreement, approvedVariations: [{ scopeItemId, revisionId, approvalId,
    description: "Add trim", quantity: "1", unit: "item", signedDeltaPence: 12500 }] };
  const extraItem = { scopeItemId, title: "Add trim", status: "Unplanned" };
  const withExtra = { ...live, agreement: expected, unplanned: [...live.unplanned, extraItem],
    scopeItems: [...live.scopeItems, { scopeItemId, description: "Add trim", category: null, quantity: "1", unit: "item",
      variationRevisionId: revisionId }] };
  assert.deepEqual(await workPlan.read(jobId, planQuery), withExtra, "the approved extra joins the plan as Unplanned");
  await vary("approve", approve).catch(() => undefined);
  assert.deepEqual(await workPlan.read(jobId, planQuery), withExtra, "replaying the approval adds no second item");

  const declinedId = randomUUID();
  const declined = await vary("propose", { proposalId: declinedId, scopeItemId: randomUUID(), existingScopeItemId: null,
    lineageParentScopeItemId: null, description: "Declined extra shelf", captureText: "Customer asks about a shelf", price });
  await vary("reject", { variationId: declinedId, revisionId: declined.variations.find(item => item.id === declinedId).currentRevisionId,
    rejectionId: randomUUID() });
  assert.deepEqual(await workPlan.read(jobId, planQuery), withExtra, "a declined extra adds nothing");
  const pendingId = randomUUID();
  await vary("revise", { variationId: proposalId, expectedRevisionId: revisionId, revisionId: pendingId,
    description: "Unapproved replacement trim", price: { ...price, unitRatePence: 35000 } });
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const regenerated = await new WorkPlanRepository(runtime).generate(context, planSource(jobId, live.quoteRevisionId));
  assert.deepEqual(regenerated, withExtra, "an unapproved later revision changes neither the plan nor the money");
  const liveEdit = planEdit(regenerated, regenerated.tasks[0], { scheduledDate: "2026-12-09", assignee: "Fictional Tiler" });
  const receipt = await workPlan.edit(jobId, liveEdit);
  assert.equal(receipt.version, 1);

  // The builder gives the extra a trade, duration and place, then a date and an assignee.
  const placed = { ...planEdit(await workPlan.read(jobId, planQuery), { scopeItemId, key: customTaskKey },
    { position: 2, trade: "joiner", durationMinutes: 45 }), variationRevisionId: revisionId };
  await assert.rejects(workPlan.edit(jobId, { ...placed, changes: { trade: "joiner" } }), { code: "WORK_PLAN_INVALID_EDIT" });
  const { variationRevisionId: _named, ...unnamed } = placed;
  await assert.rejects(workPlan.edit(jobId, unnamed), { code: "WORK_PLAN_INVALID_EDIT" }, "an extra's edit names its revision");
  await assert.rejects(workPlan.edit(jobId, { ...placed, variationRevisionId: pendingId }), { code: "WORK_PLAN_VERSION_CONFLICT" },
    "an edit naming another revision of the extra is refused");
  await assert.rejects(workPlan.edit(jobId, { ...planEdit(await workPlan.read(jobId, planQuery), regenerated.tasks[0],
    { durationMinutes: 61 }), variationRevisionId: revisionId }), { code: "WORK_PLAN_INVALID_EDIT" }, "a quote line names no revision");
  const placedReceipt = await workPlan.edit(jobId, placed);
  assert.deepEqual(await workPlan.edit(jobId, placed), placedReceipt);
  const dated = { ...planEdit(await workPlan.read(jobId, planQuery), { scopeItemId, key: customTaskKey },
    { scheduledDate: "2026-12-10", assignee: "Fictional Jo Joiner" }), variationRevisionId: revisionId };
  await workPlan.edit(jobId, dated);
  const updated = await workPlan.read(jobId, planQuery);
  assert.equal(updated.version, 3);
  assert.equal(updated.tasks[0].scheduledDate, "2026-12-09");
  assert.equal(updated.tasks[0].assignee, "Fictional Tiler");
  assert.deepEqual(updated.tasks[1], { key: customTaskKey, scopeItemId, title: "Add trim", position: 2, trade: "joiner",
    durationMinutes: 45, dependsOn: [], materialNeeds: [], proofPoints: [], customerChoices: [],
    scheduledDate: "2026-12-10", assignee: "Fictional Jo Joiner" });
  assert.deepEqual(updated.unplanned, live.unplanned);
  assert.deepEqual(updated.agreement, expected);
  // The joiner's crew brief carries the planned extra with its edits, and still no money. A custom task's title is
  // the extra's own wording, so the brief gives it a fixed name and no description (D4 scope cut); an assignee typed
  // on the plan is unverified text, so it is left out too (desktop P1 on 9bcbfc14).
  const joinerBrief = await previewBrief(sessionId, "joiner");
  assert.deepEqual(joinerBrief.content.tasks.map(task => [task.scopeItemId, task.taskKey, task.title, task.scope, task.visit,
    task.owner]), [[scopeItemId, customTaskKey, "Planned task", { quantity: "1", unit: "item" },
    "2026-12-10", null]]);
  // "joiner" was typed on the plan, not a template trade, so the crew sees the fixed trade name.
  assert.equal(joinerBrief.content.trade, "Trade on the plan");
  assert.doesNotMatch(JSON.stringify(joinerBrief.content), /Add trim/u);
  assert.doesNotMatch(JSON.stringify(joinerBrief.content).replace(uuidPattern, "<id>"), /12500|pence|price/iu);
  const { rows: saved } = await admin.query(`SELECT variation_revision_id FROM app.v2_work_plan_edit
    WHERE (job_id, scope_item_id) = ($1, $2)`, [jobId, scopeItemId]);
  assert.deepEqual(saved, [{ variation_revision_id: revisionId }, { variation_revision_id: revisionId }]);
  const [extraEvent] = (await editEvents(jobId)).filter(event => event.payload.references.commandId === placed.commandId);
  assert.equal(extraEvent.payload.references.variationRevisionId, revisionId);
  assert.equal(extraEvent.payload.references.scopeItemId, scopeItemId);
  assert.equal("version" in extraEvent.payload.references, false);
  await verifyTenantChain(context.tenantId);
  assert.deepEqual(await effectCounts(), beforeApproval, "planning the extra schedules, sends, books, orders and charges nothing");

  // K8: hire offers the extra's planned task, so a hire links to it although it is not a quote line.
  const { hires } = createWorkspaceApplication({ pool: runtime, sessionId });
  const extraHire = randomUUID();
  const hire = (action, expectedVersion, fields) => hires.command(jobId, { version: "hire-command.v1",
    commandId: randomUUID(), hireId: extraHire, expectedVersion, action, ...fields });
  assert.ok((await hires.list(jobId)).tasks.some(task => task.scopeItemId === scopeItemId && task.templateTaskKey === customTaskKey));
  await hire("add", 0, { details: { kind: "scaffold", supplier: "Fictional trim scaffold", bookedFrom: "2026-12-01",
    weeklyCost: "40.00", neededUntil: null } });
  await hire("link", 1, { tasks: [{ quoteRevisionId: updated.quoteRevisionId, scopeItemId, templateTaskKey: customTaskKey }] });
  const [linked] = (await hires.list(jobId)).items.filter(item => item.hireId === extraHire);
  assert.deepEqual(linked.tasks, [{ quoteRevisionId: updated.quoteRevisionId, scopeItemId, templateTaskKey: customTaskKey }]);
  // A link kept from an earlier quote revision still matches by scope item and task key, and moves to this revision.
  await hire("link", 2, { tasks: [{ quoteRevisionId: randomUUID(), scopeItemId, templateTaskKey: customTaskKey }] });
  const [relinked] = (await hires.list(jobId)).items.filter(item => item.hireId === extraHire);
  assert.deepEqual(relinked.tasks, linked.tasks);

  // The database refuses an extra's edit that names no approved revision of its scope item.
  const { rows: [actor] } = await admin.query("SELECT actor_membership_id AS id FROM app.v2_work_plan_edit WHERE command_id = $1",
    [placed.commandId]);
  const rawEdit = (variationRevisionId, scope) => withTenant(runtime, context, db => db.$client.query(`INSERT INTO app.v2_work_plan_edit
    (tenant_id,job_id,quote_revision_id,command_id,scope_item_id,template_task_key,expected_version,changes,actor_membership_id,variation_revision_id)
    VALUES ($1,$2,$3,$4,$5,$6,99,'{"durationMinutes":88}',$7,$8)`,
  [context.tenantId, jobId, live.quoteRevisionId, randomUUID(), scope, customTaskKey, actor.id, variationRevisionId]));
  await assert.rejects(rawEdit(pendingId, scopeItemId), { code: "23503" });
  await assert.rejects(rawEdit(null, scopeItemId), { code: "23503" });

  // A fresh signed-in session reads the same planned extra; the second firm sees and changes nothing.
  const owner = await signIn("builder");
  const fresh = await enterPractice(owner.signedIn, owner.csrfToken);
  const reopened = new Pool({ connectionString: settings.DATABASE_URL, max: 1 });
  try {
    assert.deepEqual(await createWorkspaceApplication({ pool: reopened, sessionId: fresh.sessionId }).workPlan
      .read(jobId, planQuery), updated);
  } finally {
    await reopened.end();
  }
  const outsider = await signIn("second-builder");
  const otherPlan = createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId }).workPlan;
  await assert.rejects(otherPlan.read(jobId, planQuery), { code: "NOT_FOUND" });
  await assert.rejects(otherPlan.edit(jobId, { ...dated, commandId: randomUUID(), expectedVersion: 3 }), { code: "NOT_FOUND" });
  assert.deepEqual(await workPlan.read(jobId, planQuery), updated);

  // A later approved revision of the extra keeps the builder's planning and flags it for review.
  await vary("approve", { ...approve, revisionId: pendingId, approvalId: randomUUID() });
  const revised = await workPlan.read(jobId, planQuery);
  assert.deepEqual(revised.agreement.approvedVariations.map(item => [item.scopeItemId, item.revisionId, item.signedDeltaPence]),
    [[scopeItemId, pendingId, 35000]]);
  assert.deepEqual(revised.tasks[1], { ...updated.tasks[1], title: "Unapproved replacement trim", needsReview: true });
  assert.equal((await previewBrief(sessionId, "joiner")).content.tasks[0].needsReview, true,
    "the crew brief keeps the plan's review flag");
  assert.deepEqual(revised.unplanned, live.unplanned);
  assert.equal(revised.scopeItems.find(item => item.scopeItemId === scopeItemId).variationRevisionId, pendingId);
  await assert.rejects(workPlan.edit(jobId, { ...planEdit(revised, revised.tasks[1], { durationMinutes: 60 }),
    variationRevisionId: revisionId }), { code: "WORK_PLAN_VERSION_CONFLICT" }, "an edit planned against the old revision is stale");
  await workPlan.edit(jobId, { ...planEdit(revised, revised.tasks[1], { durationMinutes: 60 }), variationRevisionId: pendingId });
  const { rows: [latest] } = await admin.query(`SELECT variation_revision_id FROM app.v2_work_plan_edit
    WHERE (job_id, scope_item_id) = ($1, $2) ORDER BY expected_version DESC LIMIT 1`, [jobId, scopeItemId]);
  assert.equal(latest.variation_revision_id, pendingId);
  const replanned = await workPlan.read(jobId, planQuery);
  assert.equal(replanned.tasks[1].durationMinutes, 60);
  assert.equal(replanned.tasks[1].needsReview, undefined, "an edit against the approved revision clears the review flag");
  assert.equal("needsReview" in (await previewBrief(sessionId, "joiner")).content.tasks[0], false);

  // An approved omission is removed work: its money stays in the agreement, but it never becomes a task,
  // even under a tiling parent whose template tasks would otherwise match.
  const tiling = live.scopeItems.find(item => item.category === "Tiling");
  const omissionId = randomUUID();
  const omittedScope = randomUUID();
  const omission = await vary("propose", { proposalId: omissionId, scopeItemId: omittedScope, existingScopeItemId: null,
    lineageParentScopeItemId: tiling.scopeItemId, description: "Omit the upstand tiling", captureText: "Customer drops the upstand",
    price: { ...price, unitRatePence: 18000, direction: "omission" } });
  const omissionRevision = omission.variations.find(item => item.id === omissionId).currentRevisionId;
  await vary("approve", { ...approve, variationId: omissionId, revisionId: omissionRevision, approvalId: randomUUID() });
  // A zero-value extra stores no direction, so it is not assumed to be work.
  const freeId = randomUUID();
  const freeScope = randomUUID();
  const free = await vary("propose", { proposalId: freeId, scopeItemId: freeScope, existingScopeItemId: null,
    lineageParentScopeItemId: null, description: "No-charge extra", captureText: "Builder adds a no-charge extra",
    price: { ...price, unitRatePence: 0 } });
  const freeRevision = free.variations.find(item => item.id === freeId).currentRevisionId;
  await vary("approve", { ...approve, variationId: freeId, revisionId: freeRevision, approvalId: randomUUID() });
  const removed = await workPlan.read(jobId, planQuery);
  assert.deepEqual(removed.tasks, replanned.tasks, "an approved omission adds no task");
  assert.deepEqual(removed.unplanned, replanned.unplanned, "an approved omission is not Unplanned work");
  assert.deepEqual(removed.extrasNotPlanned, [
    { scopeItemId: omittedScope, title: "Omit the upstand tiling", reason: "omission", planningDropped: false },
    { scopeItemId: freeScope, title: "No-charge extra", reason: "direction_unknown", planningDropped: false },
  ]);
  const money = Object.fromEntries(removed.agreement.approvedVariations.map(item => [item.scopeItemId, item.signedDeltaPence]));
  assert.deepEqual(money, { [scopeItemId]: 35000, [omittedScope]: -18000, [freeScope]: 0 }, "the agreement keeps every approved revision's money");
  for (const [scope, revision] of [[omittedScope, omissionRevision], [freeScope, freeRevision]]) {
    const command = planEdit(removed, { scopeItemId: scope, key: customTaskKey }, { position: 1, trade: "tiler", durationMinutes: 30 });
    await assert.rejects(workPlan.edit(jobId, command), { code: "WORK_PLAN_INVALID_EDIT" });
    await assert.rejects(workPlan.edit(jobId, { ...command, variationRevisionId: revision }), { code: "WORK_PLAN_INVALID_EDIT" });
    await assert.rejects(rawEdit(revision, scope), { code: "23503" }, "the database refuses planning a non-addition");
  }

  // A planned extra whose later approved revision is an omission leaves the plan, and the builder is told.
  const flipId = randomUUID();
  await vary("revise", { variationId: proposalId, expectedRevisionId: pendingId, revisionId: flipId,
    description: "Trim no longer needed", price: { ...price, direction: "omission" } });
  await vary("approve", { ...approve, revisionId: flipId, approvalId: randomUUID() });
  const flipped = await workPlan.read(jobId, planQuery);
  assert.equal(flipped.tasks.some(task => task.scopeItemId === scopeItemId), false);
  assert.equal(flipped.unplanned.some(item => item.scopeItemId === scopeItemId), false);
  assert.equal(flipped.scopeItems.some(item => item.scopeItemId === scopeItemId), false);
  assert.deepEqual(flipped.extrasNotPlanned[0],
    { scopeItemId, title: "Trim no longer needed", reason: "omission", planningDropped: true });
  assert.equal(flipped.agreement.approvedVariations.find(item => item.scopeItemId === scopeItemId).signedDeltaPence, -12500);
  assert.equal(flipped.version, replanned.version, "removal by approval records no plan edit");
  // A form still open on the extra's earlier approved revision is stale, so the builder is told to reload;
  // naming the omission revision itself is still an invalid edit.
  const flippedEdit = planEdit(flipped, { scopeItemId, key: customTaskKey }, { durationMinutes: 50 });
  await assert.rejects(workPlan.edit(jobId, { ...flippedEdit, variationRevisionId: pendingId }), { code: "WORK_PLAN_VERSION_CONFLICT" },
    "an edit from a form opened before the extra became an omission asks for a reload");
  await assert.rejects(workPlan.edit(jobId, { ...flippedEdit, variationRevisionId: flipId }), { code: "WORK_PLAN_INVALID_EDIT" });
  await assert.rejects(workPlan.edit(jobId, { ...flippedEdit, variationRevisionId: omissionRevision }), { code: "WORK_PLAN_INVALID_EDIT" },
    "another scope item's revision is not a stale form");
  assert.equal((await workPlan.read(jobId, planQuery)).version, flipped.version, "refused edits record nothing");
  // Omitted and no-charge extras are not crew work either.
  await assert.rejects(previewBrief(sessionId, "joiner"), { code: "CREW_BRIEF_TRADE_NOT_FOUND" });
  assert.deepEqual((await previewBrief(sessionId, "tiler")).content.tasks.map(task => task.scopeItemId),
    flipped.tasks.filter(task => task.trade === "tiler").map(task => task.scopeItemId));
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_crew_brief WHERE job_id = $1", [jobId])).rows[0].n, 0,
    "previews leave no brief behind");
  assert.deepEqual(await effectCounts(), beforeApproval, "omissions schedule, send, book, order and charge nothing");
  // Neon LATER (#1217): only an approved earlier revision of a held-back extra is a stale form. A revision
  // that was never approved is an invalid edit, not a reload.
  const unapprovedId = randomUUID();
  await vary("revise", { variationId: proposalId, expectedRevisionId: flipId, revisionId: unapprovedId,
    description: "Trim back in after all", price });
  await assert.rejects(workPlan.edit(jobId, { ...flippedEdit, variationRevisionId: unapprovedId }), { code: "WORK_PLAN_INVALID_EDIT" },
    "a revision that was never approved does not ask for a reload");

  assert.deepEqual(await workPlan.read(jobId, planQuery), flipped);
});

// DV1 runs after Switch live (new diary notes need a live job) and before the test below closes the practice job:
// a practice job cannot be reopened (capacity admission is for real companies only).
// V2-DV1 (Q54) · diary notes the builder marked "Customer can see this" are offered in that week's Friday update.
// Diary receive times are server-owned and FK-chained to evidence, so these tests use the real receive week;
// the exact Sunday 23:30 and Monday 00:10 London edges (BST and GMT) are proven in packages/db/test/v2-diary-share.test.ts.
const diaryWeekOf = instant => {
  const day = new Date(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(instant)) + "T00:00:00Z");
  day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7);
  return day.toISOString().slice(0, 10);
};
const diaryShareEvents = async commandId => (await admin.query(`SELECT payload FROM app.audit_event
  WHERE event_type='v2.diary_share.set' AND payload->'references'->>'commandId'=$1`, [commandId])).rows;
const shareBody = (diaryEntryId, shared, commandId = randomUUID()) => ({ version: "v2-diary-share-command.v1", commandId, diaryEntryId, shared });
// The practice job is live and still open here (the close test runs next), so notes are written directly.
async function diaryNote(sessionId, text) {
  const { jobSources } = createWorkspaceApplication({ pool: runtime, sessionId });
  return (await jobSources.intake(jobId, "diary", { version: "job-diary-input.v1", commandId: randomUUID(), entryMode: "typed", onSite: true, text })).record;
}

test("DV1 a marked diary note reaches the Friday draft; an amount is refused; an unmarked note never appears", async () => {
  const { cookies, sessionId, csrfToken } = await signIn("builder");
  const { FridayUpdateRepository, fridayContentFromPlan } = await import("../../packages/db/dist/index.js");
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const tiles = await diaryNote(sessionId, "Tiles delivered and stacked in the hall");
  const socket = await diaryNote(sessionId, "Extra socket quoted at 85.00");
  const unmarked = await diaryNote(sessionId, "Private note never marked");
  const week = diaryWeekOf(tiles.evidence.serverReceivedAt);
  const diaryPath = `/api/jobs/${jobId}/friday-update/diary`;
  const path = `/api/jobs/${jobId}/friday-update`;
  const share = body => request(diaryPath, { cookies, csrf: csrfToken, body }).then(response => json(response));
  for (const entry of [tiles, socket]) assert.equal((await share(shareBody(entry.id, true))).share.shared, true);
  const listed = (await json(await request(diaryPath + `?week=${week}`, { cookies }))).entries;
  const byId = new Map(listed.map(entry => [entry.id, entry]));
  assert.deepEqual([byId.get(tiles.id).shared, byId.get(tiles.id).refused], [true, null]);
  assert.deepEqual([byId.get(socket.id).shared, byId.get(socket.id).refused], [true, "amount"]);
  assert.deepEqual([byId.get(unmarked.id).shared, byId.get(unmarked.id).refused], [false, null]);
  assert.equal((await json(await request(diaryPath + `?week=${diaryWeekOf(new Date(Date.parse(week + "T12:00:00Z") - 7 * 86400000).toISOString())}`, { cookies }))).entries
    .some(entry => [tiles.id, socket.id, unmarked.id].includes(entry.id)), false, "the previous week offers none of these notes");
  const updates = new FridayUpdateRepository(runtime);
  const planTasks = (await createWorkspaceApplication({ pool: runtime, sessionId }).workPlan.read(jobId, planQuery)).tasks;
  const planLines = fridayContentFromPlan(week, planTasks).thisWeek;
  const prepare = async () => {
    const prior = await updates.read(context, jobId, week);
    return (await json(await request(path, { cookies, csrf: csrfToken, body: fridayCommand("prepare", prior?.sequence ?? 0, { week }) }))).snapshot;
  };
  const marked = await prepare();
  assert.deepEqual(marked.content.thisWeek, [...planLines, "Tiles delivered and stacked in the hall"].slice(0, 30));
  assert.doesNotMatch(JSON.stringify(marked.content), /socket|85\.00|Private note/u);
  await share(shareBody(tiles.id, false));
  const unmarkedDraft = await prepare();
  assert.deepEqual(unmarkedDraft.content.thisWeek, planLines);
  // Pre-review P1: tick, Prepare, untick, then Send is refused (also after an edit, which does not re-read the marks)
  // and nothing reaches the catcher; Prepare again drops the note.
  await share(shareBody(tiles.id, true));
  const ticked = await prepare();
  assert.ok(ticked.content.thisWeek.includes("Tiles delivered and stacked in the hall"));
  await share(shareBody(tiles.id, false));
  const sends = async () => (await admin.query("SELECT count(*)::int n FROM app.v2_friday_update WHERE job_id=$1 AND week=$2 AND action='send'",
    [jobId, week])).rows[0].n;
  const sentBefore = await sends();
  const refused = await request(path, { cookies, csrf: csrfToken, body: fridayCommand("send", ticked.sequence, { week, contentHash: ticked.contentHash }) });
  assert.equal((await json(refused, 409)).code, "FRIDAY_MARKS_CHANGED");
  const edited = (await json(await request(path, { cookies, csrf: csrfToken,
    body: fridayCommand("edit", ticked.sequence, { week, content: ticked.content }) }))).snapshot;
  const refusedAfterEdit = await request(path, { cookies, csrf: csrfToken, body: fridayCommand("send", edited.sequence, { week, contentHash: edited.contentHash }) });
  assert.equal((await json(refusedAfterEdit, 409)).code, "FRIDAY_MARKS_CHANGED");
  assert.equal(await sends(), sentBefore, "nothing reached the catcher");
  assert.deepEqual((await prepare()).content.thisWeek, planLines);
  await share(shareBody(tiles.id, true));
  const draft = await prepare();
  const sent = (await json(await request(path, { cookies, csrf: csrfToken,
    body: fridayCommand("send", draft.sequence, { week, contentHash: draft.contentHash }) }))).snapshot;
  const { rows: inbox } = await admin.query(`SELECT content,catcher_message FROM app.v2_friday_update
    WHERE job_id=$1 AND week=$2 AND action='send' AND command_id=$3`, [jobId, week, sent.commandId]);
  assert.equal(inbox.length, 1);
  assert.deepEqual(inbox[0].content, draft.content, "the sent message is the reviewed draft");
  assert.equal(inbox[0].catcher_message.match(/Tiles delivered and stacked in the hall/gu).length, 1);
  assert.doesNotMatch(inbox[0].catcher_message, /socket|85\.00|Private note|£/u);
});

test("DV1 share replay, conflict, foreign entry, second firm and append-only; the audit holds no diary text", async () => {
  const { cookies, sessionId, csrfToken } = await signIn("builder");
  const { DiaryShareRepository } = await import("../../packages/db/dist/index.js");
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const note = await diaryNote(sessionId, "Skirting primed behind the radiator");
  const shares = new DiaryShareRepository(runtime);
  const body = shareBody(note.id, true);
  const first = await shares.set(context, jobId, sessionId, body);
  assert.deepEqual(await shares.set(context, jobId, sessionId, body), first);
  assert.equal((await diaryShareEvents(body.commandId)).length, 1);
  await assert.rejects(shares.set(context, jobId, sessionId, { ...body, shared: false }), { code: "DIARY_SHARE_COMMAND_CONFLICT" });
  await json(await request(`/api/jobs/${jobId}/friday-update/diary`, { cookies, csrf: csrfToken, body: { ...body, shared: false } }), 409);
  // Another job's note, or no note at all: the composite FK refuses it.
  const { draftJob } = await draftForPlan();
  await assert.rejects(shares.set(context, draftJob, sessionId, shareBody(note.id, true)), { code: "NOT_FOUND" });
  await assert.rejects(shares.set(context, jobId, sessionId, shareBody(randomUUID(), true)), { code: "NOT_FOUND" });
  const [event] = await diaryShareEvents(body.commandId);
  assert.equal(event.payload.references.diaryEntryId, note.id);
  assert.doesNotMatch(JSON.stringify(event.payload), /Skirting|primed|radiator/u);
  // Rule 29 / rule 30: no session, a bad session and the second firm all see nothing.
  const diaryPath = `/api/jobs/${jobId}/friday-update/diary?week=${diaryWeekOf(note.evidence.serverReceivedAt)}`;
  await json(await request(diaryPath), 404);
  await json(await request(diaryPath, { cookies: "jg_session=" + "x".repeat(43) }), 404);
  const second = await signIn("second-builder");
  await json(await request(diaryPath, { cookies: second.cookies }), 404);
  await json(await request(`/api/jobs/${jobId}/friday-update/diary`, { cookies: second.cookies, csrf: second.csrfToken, body: shareBody(note.id, false) }), 404);
  const { context: secondContext } = await authenticatePracticeSession(runtime, second.sessionId);
  // Positive control: firm A reads its own marks, so firm B's zero below is the firm rule, not an empty table.
  await withTenant(runtime, context, async db => assert.ok((await db.$client.query("SELECT 1 FROM app.v2_diary_share WHERE job_id=$1", [jobId])).rowCount > 0));
  for (const scope of [second.realContext, secondContext]) await withTenant(runtime, scope, async db => {
    assert.equal((await db.$client.query("SELECT 1 FROM app.v2_diary_share WHERE job_id=$1", [jobId])).rowCount, 0);
  });
  for (const sql of ["UPDATE app.v2_diary_share SET shared=NOT shared WHERE job_id=$1", "DELETE FROM app.v2_diary_share WHERE job_id=$1"])
    await assert.rejects(withTenant(runtime, context, db => db.$client.query(sql, [jobId])), { code: "42501" });
  const { rows: [catalog] } = await admin.query(`SELECT c.relrowsecurity,c.relforcerowsecurity FROM pg_class c WHERE c.oid='app.v2_diary_share'::regclass`);
  assert.deepEqual(catalog, { relrowsecurity: true, relforcerowsecurity: true });
  await verifyTenantChain(context.tenantId);
});

test("DV1 leaves main's diary routines and tables unchanged, and a second 2185 run changes nothing", async () => {
  const catalog = async () => (await admin.query(`SELECT
    (SELECT string_agg(pg_get_functiondef(p.oid), E'\\n' ORDER BY p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='app' AND p.proname IN ('read_job_sources','sv7a_intake_job_source')) AS routines,
    (SELECT string_agg(attname||':'||format_type(atttypid,atttypmod), ',' ORDER BY attnum) FROM pg_attribute
      WHERE attrelid='app.job_diary_entry'::regclass AND attnum>0 AND NOT attisdropped) AS diary,
    (SELECT string_agg(polname, ',' ORDER BY polname) FROM pg_policy WHERE polrelid='app.v2_diary_share'::regclass) AS policies,
    (SELECT string_agg(tgname, ',' ORDER BY tgname) FROM pg_trigger WHERE tgrelid='app.v2_diary_share'::regclass AND NOT tgisinternal) AS triggers,
    (SELECT count(*)::int FROM app.v2_diary_share) AS rows`)).rows[0];
  const before = await catalog();
  assert.ok(before.routines.includes("read_job_sources"));
  await admin.query(readFileSync(new URL("../../packages/db/migrations/2185_v2_diary_share.sql", import.meta.url), "utf8"));
  assert.deepEqual(await catalog(), before);
});

test("closing the practice job leaves its plan unchanged", async () => {
  const { sessionId } = await signIn("builder");
  const { workPlan, workState } = createWorkspaceApplication({ pool: runtime, sessionId });
  const before = await workPlan.read(jobId, planQuery);
  const state = await workState.get(jobId);
  const expectedRevision = (state.events.at(-1)?.sequence ?? 0) + state.links.length;
  const closed = await workState.command(jobId, { version: "job-work-state-command.v1", commandId: randomUUID(),
    expectedRevision, action: "close", reason: "cancelled_by_customer", note: "Fictional customer cancelled the work" });
  assert.equal(closed.events.at(-1).kind, "closed");
  assert.deepEqual(await workPlan.read(jobId, planQuery), before);
});

const measurementQuery = { version: "v2-measurement-query.v1" };
const packInputs = {
  wastageMultiplier: "1.10",
  product: { packSize: { quantity: "1.2", unit: "m²" } },
  confirmedUsablePacksSetAside: 0n,
};

async function seededMeasurement(category = "Tiling") {
  const owner = await signIn("builder");
  const { measurements } = createWorkspaceApplication({ pool: runtime, sessionId: owner.sessionId });
  const { quoteRevisionId } = await acceptedPlanSource();
  const { rows: [scope] } = await admin.query(`
    SELECT scope_item_id FROM app.quote_line
    WHERE (tenant_id, job_id, quote_revision_id) = ($1, $2, $3) AND included AND category = $4
  `, [DEMO_TENANT_ID, jobId, quoteRevisionId, category]);
  const scopeItemId = scope.scope_item_id;
  return { measurements, owner, scopeItemId, command: {
    version: "v2-measurement-command.v1", scopeItemId, commandId: randomUUID(),
    expectedVersion: 0, quantity: "6.000000", unit: "m²", confirmed: false,
  } };
}

test("the seeded scope asks for missing and unconfirmed measurements and calculates from a confirmed revision", async () => {
  const { measurements, owner, scopeItemId, command } = await seededMeasurement();
  const before = await effectCounts();
  const query = { ...measurementQuery, scopeItemId };
  const question = { scopeItemId, status: "needs_input", reason: "measurement" };
  const [missing] = await measurements.read(jobId, query);
  assert.deepEqual(missing, { scopeItemId, version: 0, measurement: null });
  assert.deepEqual(await measurements.calculatePacks(jobId, scopeItemId, packInputs), question);
  for (const quantity of ["six", "0.000000", "6.0000001", "06", "6\n", 6]) {
    await assert.rejects(measurements.save(jobId, { ...command, quantity }), { code: "MEASUREMENT_INVALID_COMMAND" });
  }
  await assert.rejects(measurements.save(jobId, { ...command, scopeItemId: randomUUID() }), { code: "NOT_FOUND" });

  const [draft, replay] = await Promise.all([measurements.save(jobId, command), measurements.save(jobId, command)]);
  assert.deepEqual(replay, draft);
  assert.equal(draft.version, 1);
  assert.equal(draft.source, "builder_typed");
  assert.equal(draft.confirmedAt, null);
  assert.equal(draft.confirmedByMembershipId, null);
  assert.deepEqual(await measurements.calculatePacks(jobId, scopeItemId, packInputs), question);

  const confirm = { ...command, commandId: randomUUID(), expectedVersion: 1, confirmed: true };
  const revisions = await Promise.allSettled([
    measurements.save(jobId, confirm),
    measurements.save(jobId, { ...confirm, commandId: randomUUID() }),
  ]);
  assert.equal(revisions.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(revisions.find(result => result.status === "rejected").reason.code, "MEASUREMENT_VERSION_CONFLICT");
  const confirmed = revisions.find(result => result.status === "fulfilled").value;
  assert.equal(confirmed.version, 2);
  assert.equal(confirmed.quantity, "6.000000");
  assert.equal(confirmed.confirmedByMembershipId, owner.membershipId);
  assert.deepEqual(confirmed.confirmedAt, confirmed.recordedAt);
  assert.deepEqual(await measurements.calculatePacks(jobId, scopeItemId, packInputs), {
    scopeItemId, status: "calculated", grossPacks: 6n, setAsidePacksUsed: 0n, neededPacks: 6n,
  });

  const fresh = await enterPractice(owner.signedIn, owner.csrfToken);
  assert.notEqual(fresh.sessionId, owner.sessionId);
  const { measurements: reopened } = createWorkspaceApplication({ pool: runtime, sessionId: fresh.sessionId });
  assert.deepEqual(await reopened.save(jobId, command), draft);
  await assert.rejects(reopened.save(jobId, { ...command, quantity: "7" }), { code: "MEASUREMENT_COMMAND_CONFLICT" });
  assert.deepEqual(await reopened.read(jobId, query), [{ scopeItemId, version: 2, measurement: confirmed }]);
  const listed = await reopened.read(jobId, measurementQuery);
  assert.deepEqual(listed.find(item => item.scopeItemId === scopeItemId), { scopeItemId, version: 2, measurement: confirmed });
  const { scopeItemId: decoratingId } = await seededMeasurement("Decorating");
  assert.deepEqual(listed.find(item => item.scopeItemId === decoratingId), {
    scopeItemId: decoratingId, version: 0, measurement: null,
  });
  const { rows: [stored] } = await admin.query(`
    SELECT count(*)::int AS revisions FROM app.v2_measurement WHERE job_id = $1
  `, [jobId]);
  assert.equal(stored.revisions, 2);
  assert.deepEqual(await effectCounts(), before);
  const { rows: [{ paid }] } = await admin.query(`SELECT count(*)::int AS paid
    FROM app.job_record_proposal WHERE model IS DISTINCT FROM 'fixture-capture-v1'`);
  assert.equal(paid, 0);
});

test("forced measurement policies hide revisions and reject changes from the second firm", async () => {
  const { command, scopeItemId, owner, measurements: builder } = await seededMeasurement("Decorating");
  await builder.save(jobId, { ...command, quantity: "2", unit: "litre", confirmed: true });
  const outsider = await signIn("second-builder");
  const { measurements } = createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId });
  await assert.rejects(measurements.read(jobId, measurementQuery), { code: "NOT_FOUND" });
  await assert.rejects(measurements.save(jobId, command), { code: "NOT_FOUND" });
  await assert.rejects(measurements.calculatePacks(jobId, scopeItemId, packInputs), { code: "NOT_FOUND" });

  const { context } = await authenticatePracticeSession(runtime, outsider.sessionId);
  const { rows: [acl] } = await admin.query(`SELECT
    relrowsecurity AND relforcerowsecurity AS forced, relowner::regrole::text AS owner,
    has_table_privilege('jobguard_runtime', oid, 'SELECT') AS can_read,
    has_table_privilege('jobguard_runtime', oid, 'INSERT') AS can_insert,
    has_table_privilege('jobguard_runtime', oid, 'UPDATE,DELETE,TRUNCATE') AS can_mutate,
    has_table_privilege('jobguard_identity', oid, 'SELECT,INSERT,UPDATE,DELETE') AS identity_access,
    has_table_privilege('jobguard_worker', oid, 'SELECT,INSERT,UPDATE,DELETE') AS worker_access,
    has_table_privilege('jobguard_infrastructure', oid, 'SELECT,INSERT,UPDATE,DELETE') AS infra_access
    FROM pg_class WHERE oid = 'app.v2_measurement'::regclass`);
  assert.deepEqual(acl, { forced: true, owner: "jobguard_migration", can_read: true, can_insert: true, can_mutate: false,
    identity_access: false, worker_access: false, infra_access: false });
  const key = [DEMO_TENANT_ID, jobId, scopeItemId];
  const filter = "WHERE (tenant_id, job_id, scope_item_id) = ($1, $2, $3)";
  const select = `SELECT * FROM app.v2_measurement ${filter}`;
  const { context: ownerContext } = await authenticatePracticeSession(runtime, owner.sessionId);
  const query = (scope, sql, params) => withTenant(runtime, scope, db => db.$client.query(sql, params));
  assert.equal((await query(ownerContext, select, key)).rowCount, 1);
  for (const scope of [outsider.realContext, context]) {
    assert.equal((await query(scope, select, key)).rowCount, 0);
    await assert.rejects(query(scope, `INSERT INTO app.v2_measurement
      (tenant_id, job_id, scope_item_id, expected_version, command_id, quantity, unit, source, confirmed, actor_membership_id)
      VALUES ($1,$2,$3,2,$4,'7','m²','builder_typed',true,$5)`,
    [...key, randomUUID(), owner.membershipId]), { code: "42501", message: /row-level security policy/u });
    await assert.rejects(query(scope, `UPDATE app.v2_measurement SET quantity = '7' ${filter}`, key), { code: "42501" });
    await assert.rejects(query(scope, `DELETE FROM app.v2_measurement ${filter}`, key), { code: "42501" });
  }
  assert.equal((await runtime.query(select, key)).rowCount, 0);
});

// The test above closes the seeded job's work, and the demo practice cannot reopen it.
// Later pieces that need open work on an accepted quote make their own job here.
async function acceptedPracticeJob() {
  const { draftJob, lines, save } = await draftForPlan();
  const { sessionId, cookies } = await signIn("builder");
  const app = createWorkspaceApplication({ pool: runtime, sessionId });
  await save(1, lines);
  const party = await app.parties.view({ sessionId }, draftJob);
  await app.parties.command({ sessionId }, draftJob, {
    version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(),
    expectedJobRevision: party.jobRevision, expectedBindingId: null,
    customer: { version: "customer.v1", type: "person", name: "Fictional Accepted Customer",
      email: "customer@jobguard-v2.invalid", phone: "+447700900043" }, customerRef: null,
    site: { version: "site.v1", addressLines: ["12 Fictional Lane"], town: "Sampleford", postcode: "ZY1 0AA" },
    savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
    payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
  });
  const { view: { documentId, documentVersion, contentHash } } = await app.quote.preview(draftJob, {
    version: "quote-preview-command.v1", recipient: "customer@jobguard-v2.invalid",
  });
  await app.quote.issue(draftJob, { version: "quote-send-command.v1", commandId: randomUUID(),
    documentId, contentHash, recipient: "customer@jobguard-v2.invalid" });
  await json(await request(`/api/jobs/${draftJob}/quotes/delivery/execute`, {
    cookies, body: { version: "quote-execute-command.v1", documentId, mode: "success" },
  }));
  await app.quote.accept(draftJob, { version: "quote-acceptance-command.v1", commandId: randomUUID(),
    documentId, documentVersion, documentHash: contentHash,
    statedCustomerName: "Fictional Accepted Customer", statedMethod: "verbal", acceptedAt: new Date().toISOString() });
  return draftJob;
}

test("each recorded plan edit appends one audit event in its transaction, and a replay appends none", async () => {
  const { draftJob, sessionId, read, edit } = await draftForPlan();
  const { context: practice } = await authenticatePracticeSession(runtime, sessionId);
  const plan = await read();
  const task = plan.tasks[0];
  const command = planEdit(plan, task, { trade: "specialist tiler", durationMinutes: 77 });
  const receipt = await edit(command);
  const [event, ...extra] = await editEvents(draftJob);
  assert.equal(extra.length, 0);
  assert.equal(event.tenant_id, practice.tenantId);
  assert.equal(event.actor_ref, `membership:${receipt.actorMembershipId}`);
  assert.deepEqual(event.payload.references, {
    ...event.payload.references, commandId: command.commandId, quoteRevisionId: plan.quoteRevisionId,
    scopeItemId: task.scopeItemId, taskKey: task.key, expectedVersion: "0", planVersion: "1",
    changedFields: "durationMinutes/trade",
  });
  assert.equal("version" in event.payload.references, false);
  assert.match(event.payload.hashes.changes, /^[a-f0-9]{64}$/u);
  assert.doesNotMatch(JSON.stringify(event.payload), /specialist tiler/u, "free-text trade stays out of the audit payload");

  assert.deepEqual(await edit(command), receipt);
  await Promise.all([edit(command), edit(command)]);
  assert.equal((await editEvents(draftJob)).length, 1, "replays append nothing");

  // Fail the audit append after the edit insert: the transaction must keep neither.
  const failing = {
    async connect() {
      const client = await runtime.connect();
      const query = client.query.bind(client);
      client.query = (sql, ...rest) => typeof sql === "string" && sql.includes("app.append_audit(")
        ? Promise.reject(Object.assign(new Error("forced audit failure"), { code: "FORCED" })) : query(sql, ...rest);
      const release = client.release.bind(client);
      client.release = (...args) => { client.query = query; return release(...args); };
      return client;
    },
  };
  const next = planEdit(await read(), task, { durationMinutes: 90 });
  await assert.rejects(new WorkPlanRepository(failing).edit(practice, draftJob, sessionId, next), { code: "FORCED" });
  const { rows: [{ count }] } = await admin.query(
    "SELECT count(*)::int AS count FROM app.v2_work_plan_edit WHERE command_id = $1", [next.commandId]);
  assert.equal(count, 0, "the edit rolled back with its audit event");
  assert.equal((await editEvents(draftJob)).length, 1);
  assert.equal((await read()).version, 1);

  await edit(next);
  assert.equal((await editEvents(draftJob)).length, 2);
  await verifyTenantChain(practice.tenantId);

  // The audit chain is tenant-scoped (0001_audit.sql), so the second firm's own tenant sees none of these events.
  // Shared practice sessions share one practice tenant, as for every other practice audit event.
  const outsider = await signIn("second-builder");
  assert.notEqual(outsider.realContext.tenantId, practice.tenantId);
  const { rowCount } = await withTenant(runtime, outsider.realContext, db => db.$client.query(
    "SELECT 1 FROM app.audit_event WHERE subject_ref = $1", [draftJob]));
  assert.equal(rowCount, 0, "the second firm cannot see the edit events");
});

// Q06 V2-K9 RAMS: own block, using the suite's shared sign-in and real V2 database.
import { RamsApplication } from "../../apps/api/dist/workspace/index.js";
import { RamsRepository } from "../../packages/db/dist/index.js";

async function ramsFixture() {
  const fixture = await draftForPlan();
  const app = new RamsApplication(runtime, fixture.sessionId);
  const { context } = await authenticatePracticeSession(runtime, fixture.sessionId);
  const run = async (action, extra = {}) => {
    const view = await app.read(fixture.draftJob);
    return app.command(fixture.draftJob, { version: "rams-command.v1", commandId: randomUUID(), action,
      expectedVersion: view.drafts.at(-1)?.revision ?? 0, quoteRevisionId: view.plan.quoteRevisionId,
      expectedPlanVersion: view.plan.planVersion, ...extra });
  };
  return { ...fixture, app, context, run };
}
const ramsEvents = async job => (await admin.query(`SELECT event_type,actor_ref,payload FROM app.audit_event
  WHERE subject_ref=$1 AND event_type LIKE 'v2.rams_draft.%' ORDER BY sequence`, [job])).rows;
const ramsRows = async job => (await admin.query("SELECT snapshot FROM app.v2_rams_draft WHERE job_id=$1 ORDER BY revision", [job])).rows;

test("Q06 RAMS: hazards, completion, signing, persistence and plan regeneration retain the signed version", async () => {
  const f = await ramsFixture();
  let draft = await f.run("generate");
  assert.match(JSON.stringify(draft.sections), /Tile-cutting dust/u);
  assert.match(JSON.stringify(draft.sections), /Occupied home/u);
  assert.doesNotMatch(JSON.stringify(draft), /pence|£|signedDeltaPence|shadow/u);
  await assert.rejects(f.run("sign", { checkedAllSections: true, signerName: "Fictional Builder" }), { code: "RAMS_INCOMPLETE" });
  const hazard = draft.sections.find(section => section.key.includes(":tiling-tile"));
  draft = await f.run("edit", { sectionKey: hazard.key, text: "Fictional builder checked the protected cutting area." });
  for (const section of draft.sections.filter(section => section.required)) {
    draft = await f.run("edit", { sectionKey: section.key, text: "Fictional site-specific details checked by the builder." });
  }
  const signed = await f.run("sign", { checkedAllSections: true, signerName: "Fictional Builder" });
  assert.equal(signed.status, "signed"); assert.ok(signed.signedBy); assert.ok(signed.signedAt);
  for (const sql of ["UPDATE app.v2_rams_draft SET revision=revision WHERE job_id=$1 AND snapshot->>'status'='signed'",
    "DELETE FROM app.v2_rams_draft WHERE job_id=$1 AND snapshot->>'status'='signed'"]) {
    await assert.rejects(withTenant(runtime, f.context, db => db.$client.query(sql, [f.draftJob])), { code: "42501" });
  }
  const frozen = JSON.stringify(signed);
  assert.deepEqual((await new RamsApplication(runtime, f.sessionId).read(f.draftJob)).drafts.at(-1), signed);
  await assert.rejects(f.run("sign", { checkedAllSections: true, signerName: "Fictional Builder" }), { code: "RAMS_DRAFT_REQUIRED" });
  const plan = await f.read();
  await f.edit(planEdit(plan, plan.tasks.find(task => task.key === "tiling-tile"), { durationMinutes: 300 }));
  await assert.rejects(f.run("sign", { checkedAllSections: true, signerName: "Fictional Builder" }), { code: "RAMS_PLAN_CHANGED" });
  const regenerated = await f.run("generate");
  assert.equal(regenerated.status, "draft"); assert.equal(regenerated.documentVersion, 2);
  assert.equal(regenerated.planVersion, 1);
  assert.equal(regenerated.sections.find(section => section.key === hazard.key).text, "Fictional builder checked the protected cutting area.");
  assert.equal(regenerated.sections.find(section => section.key === hazard.key).needsReview, true);
  assert.equal(JSON.stringify((await f.app.read(f.draftJob)).drafts.find(row => row.revision === signed.revision)), frozen);
  await assert.rejects(f.run("sign", { checkedAllSections: true, signerName: "Fictional Builder" }), { code: "RAMS_INCOMPLETE" });
  const editedAfterSign = await f.run("edit", { sectionKey: hazard.key, text: "Fictional controls checked against the changed task." });
  assert.equal(editedAfterSign.signedBy, null);
  await verifyTenantChain(f.context.tenantId);
});

test("Q06 RAMS: a signed version keeps the site address it was signed with after a later correction", async () => {
  const f = await ramsFixture();
  const { parties } = createWorkspaceApplication({ pool: runtime, sessionId: f.sessionId });
  const customer = { version: "customer.v1", type: "person", name: "Fictional RAMS Customer",
    email: "rams-customer@jobguard-v2.invalid", phone: "+447700900043" };
  const saveSite = async line => {
    const view = await parties.view({ sessionId: f.sessionId }, f.draftJob);
    await parties.command({ sessionId: f.sessionId }, f.draftJob, {
      version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(),
      expectedJobRevision: view.jobRevision, expectedBindingId: view.currentIds?.bindingId ?? null, customer, customerRef: null,
      site: { version: "site.v1", addressLines: [line], town: "Sampleford", postcode: "ZY1 0AA" },
      savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
      payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
    });
  };
  await saveSite("44 Make-Believe Mews");
  let draft = await f.run("generate");
  assert.equal(draft.job.address, "44 Make-Believe Mews, Sampleford, ZY1 0AA");
  for (const section of draft.sections.filter(section => section.required)) {
    draft = await f.run("edit", { sectionKey: section.key, text: "Fictional site-specific details checked by the builder." });
  }
  // A correction between drafting and signing does not slip into the version the builder checked.
  await saveSite("46 Make-Believe Mews");
  const signed = await f.run("sign", { checkedAllSections: true, signerName: "Fictional Builder" });
  assert.deepEqual(signed.job, draft.job, "signing keeps the details shown on the checked draft");
  await saveSite("45 Make-Believe Mews");
  const view = await f.app.read(f.draftJob);
  assert.equal(view.job.address, "45 Make-Believe Mews, Sampleford, ZY1 0AA", "the screen shows the corrected job details");
  assert.deepEqual(view.drafts.find(row => row.revision === signed.revision), signed, "the signed version is unchanged");
  assert.equal(view.drafts.find(row => row.revision === signed.revision).job.address, "44 Make-Believe Mews, Sampleford, ZY1 0AA");
  const fresh = await f.run("generate");
  assert.equal(fresh.job.address, "45 Make-Believe Mews, Sampleford, ZY1 0AA", "a new draft takes the corrected details");
});

test("Q06 RAMS: an extra approved without a plan edit blocks signing, even mid-command, until regenerated", async () => {
  // A real live practice job with a real approved extra (no plan edit, so the plan version stays the same).
  const { jobId: liveJob, sessionId } = await pxLiveJob();
  const app = new RamsApplication(runtime, sessionId);
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const { variation } = createWorkspaceApplication({ pool: runtime, sessionId });
  const run = async (action, extra = {}) => {
    const view = await app.read(liveJob);
    return app.command(liveJob, { version: "rams-command.v1", commandId: randomUUID(), action,
      expectedVersion: view.drafts.at(-1)?.revision ?? 0, quoteRevisionId: view.plan.quoteRevisionId,
      expectedPlanVersion: view.plan.planVersion, ...extra });
  };
  let draft = await run("generate");
  assert.match(draft.planHash, /^[a-f0-9]{64}$/u);
  for (const section of draft.sections.filter(section => section.required)) {
    draft = await run("edit", { sectionKey: section.key, text: "Fictional site-specific details checked by the builder." });
  }
  const view = await app.read(liveJob);
  assert.equal(view.canSign, true);
  // The caller's plan is read before the command takes the lock (as RamsApplication does).
  const plans = new WorkPlanRepository(runtime);
  const stale = await plans.open(context, liveJob);
  const proposalId = randomUUID(), scopeItemId = randomUUID();
  const vary = (action, fields) => variation.command(liveJob, { version: "variation-command.v1", action, ...fields });
  const proposed = await vary("propose", { proposalId, scopeItemId, existingScopeItemId: null, lineageParentScopeItemId: null,
    description: "Add trim", captureText: "Customer asks about trim",
    price: { quantity: "1", unit: "item", unitRatePence: 12500, direction: "addition" } });
  await vary("approve", { variationId: proposalId, revisionId: proposed.variations.find(item => item.id === proposalId).currentRevisionId,
    approvalId: randomUUID(), attestation: "Builder-recorded practice acceptance — not an authenticated customer signature" });
  const fresh = await plans.open(context, liveJob);
  assert.equal(fresh.version, stale.version, "the approval is not a plan edit");
  assert.ok(fresh.unplanned.some(item => item.scopeItemId === scopeItemId));
  const sign = { version: "rams-command.v1", commandId: randomUUID(), action: "sign", expectedVersion: view.drafts.at(-1).revision,
    quoteRevisionId: stale.quoteRevisionId, expectedPlanVersion: stale.version, checkedAllSections: true, signerName: "Fictional Builder" };
  const before = (await ramsRows(liveJob)).length;
  // The approval landed between the caller's read and the lock: the sign re-reads the work under the lock.
  await assert.rejects(new RamsRepository(runtime).command(context, liveJob, sessionId, sign, stale, view.job),
    { code: "RAMS_PLAN_CHANGED" });
  // With the current plan too, the draft no longer matches the work.
  assert.equal((await app.read(liveJob)).canSign, false);
  await assert.rejects(run("sign", { checkedAllSections: true, signerName: "Fictional Builder" }), { code: "RAMS_PLAN_CHANGED" });
  assert.equal((await ramsRows(liveJob)).length, before, "nothing is signed");
  const regenerated = await run("generate");
  assert.ok(regenerated.sections.some(section => section.key === `hazards:${scopeItemId}:unplanned` && section.required),
    "the regenerated draft lists the new work for the builder's own hazards");
});


test("Q06 RAMS: each generate/edit/sign audits once; replay, stale input and forced audit failures", async () => {
  const f = await ramsFixture();
  const failing = { async connect() {
    const client = await runtime.connect();
    const query = client.query.bind(client), release = client.release.bind(client);
    client.query = (sql, ...rest) => typeof sql === "string" && sql.includes("app.append_audit(")
      ? Promise.reject(Object.assign(new Error("forced RAMS audit failure"), { code: "FORCED" })) : query(sql, ...rest);
    client.release = (...args) => { client.query = query; return release(...args); };
    return client;
  } };
  const exercise = async (action, extra = {}) => {
    const view = await f.app.read(f.draftJob), plan = await f.read();
    const command = { version: "rams-command.v1", commandId: randomUUID(), action,
      expectedVersion: view.drafts.at(-1)?.revision ?? 0, quoteRevisionId: plan.quoteRevisionId,
      expectedPlanVersion: plan.version, ...extra };
    const before = (await ramsEvents(f.draftJob)).length;
    const rowCount = (await ramsRows(f.draftJob)).length;
    await assert.rejects(new RamsRepository(failing).command(f.context, f.draftJob, f.sessionId, command, plan, view.job), { code: "FORCED" });
    assert.equal((await ramsRows(f.draftJob)).length, rowCount, `${action} snapshot rolls back`);
    assert.equal((await ramsEvents(f.draftJob)).length, before, `${action} audit rolls back`);
    const saved = await f.app.command(f.draftJob, command);
    const replays = await Promise.all([f.app.command(f.draftJob, command), f.app.command(f.draftJob, command)]);
    for (const replay of replays) assert.deepEqual(replay, saved);
    assert.equal((await ramsEvents(f.draftJob)).length, before + 1);
    const event = (await ramsEvents(f.draftJob)).at(-1);
    assert.equal(event.actor_ref, `membership:${saved.actorMembershipId}`);
    assert.equal(event.payload.references.commandId, command.commandId);
    assert.equal("version" in event.payload.references, false);
    assert.match(event.payload.hashes.snapshot, /^[a-f0-9]{64}$/u);
    assert.doesNotMatch(JSON.stringify(event.payload), /Fictional|@|To complete|Tile-cutting/u);
    if (action === "edit") await assert.rejects(f.app.command(f.draftJob, { ...command, text: command.text + " Changed" }), { code: "RAMS_COMMAND_CONFLICT" });
    if (action === "sign") await assert.rejects(f.app.command(f.draftJob, { ...command, signerName: "Another fictional person" }), { code: "RAMS_COMMAND_CONFLICT" });
    await assert.rejects(f.app.command(f.draftJob, { ...command, expectedVersion: command.expectedVersion + 1 }), { code: "RAMS_COMMAND_CONFLICT" });
    await assert.rejects(f.app.command(f.draftJob, { ...command, commandId: randomUUID() }), { code: "RAMS_VERSION_CONFLICT" });
    return saved;
  };
  let draft = await exercise("generate");
  for (const section of draft.sections.filter(section => section.required)) {
    draft = await exercise("edit", { sectionKey: section.key, text: "Fictional site details checked." });
  }
  const signed = await exercise("sign", { checkedAllSections: true, signerName: "Fictional Builder" });
  assert.equal(signed.status, "signed");
  assert.deepEqual(new Set((await ramsEvents(f.draftJob)).map(event => event.event_type)),
    new Set(["v2.rams_draft.generated", "v2.rams_draft.section_edited", "v2.rams_draft.signed"]));
  // Editing a signed document appends a new draft, and cannot overwrite its signature.
  const next = await f.run("edit", { sectionKey: "site-rules", text: "Fictional new site rules." });
  assert.equal(next.documentVersion, 2); assert.equal(next.status, "draft"); assert.equal(next.signedAt, null);
  assert.deepEqual((await ramsRows(f.draftJob)).find(row => row.snapshot.revision === signed.revision).snapshot, signed);
  const old = await f.read();
  await f.edit(planEdit(old, old.tasks[0], { durationMinutes: 91 }));
  await assert.rejects(f.app.command(f.draftJob, { version: "rams-command.v1", commandId: randomUUID(), action: "generate",
    expectedVersion: next.revision, quoteRevisionId: old.quoteRevisionId, expectedPlanVersion: old.version }), { code: "RAMS_PLAN_CHANGED" });
  await verifyTenantChain(f.context.tenantId);
});

test("Q06 RAMS: forced RLS, append-only grants, second firm and wrong-job FK; migration reapplies without rewriting", async () => {
  const f = await ramsFixture(), draft = await f.run("generate");
  const outsider = await signIn("second-builder");
  const { context: otherPractice } = await authenticatePracticeSession(runtime, outsider.sessionId);
  const { rows: [acl] } = await admin.query(`SELECT relforcerowsecurity AND relrowsecurity AS forced,
    pg_get_userbyid(relowner) AS owner,
    has_table_privilege('jobguard_runtime',oid,'SELECT') AS can_read,
    has_table_privilege('jobguard_runtime',oid,'INSERT') AS can_insert,
    has_table_privilege('jobguard_runtime',oid,'UPDATE,DELETE,TRUNCATE') AS can_mutate,
    has_table_privilege('jobguard_worker',oid,'SELECT,INSERT,UPDATE,DELETE') AS worker_access
    FROM pg_class WHERE oid='app.v2_rams_draft'::regclass`);
  assert.deepEqual(acl, { forced: true, owner: "jobguard_migration", can_read: true, can_insert: true, can_mutate: false, worker_access: false });
  const insert = `INSERT INTO app.v2_rams_draft
    (tenant_id,job_id,command_id,revision,quote_revision_id,plan_version,request_hash,snapshot,actor_membership_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`;
  const values = [f.context.tenantId, f.draftJob, randomUUID(), 2, draft.quoteRevisionId, draft.planVersion,
    "a".repeat(64), JSON.stringify({ ...draft, revision: 2 }), draft.actorMembershipId];
  for (const context of [outsider.realContext, otherPractice]) {
    const query = (sql, args) => withTenant(runtime, context, db => db.$client.query(sql, args));
    assert.equal((await query("SELECT * FROM app.v2_rams_draft WHERE job_id=$1", [f.draftJob])).rowCount, 0);
    await assert.rejects(query(insert, values), { code: "42501" });
    await assert.rejects(query("UPDATE app.v2_rams_draft SET revision=revision WHERE job_id=$1", [f.draftJob]), { code: "42501" });
    await assert.rejects(query("DELETE FROM app.v2_rams_draft WHERE job_id=$1", [f.draftJob]), { code: "42501" });
  }
  assert.equal((await runtime.query("SELECT * FROM app.v2_rams_draft")).rowCount, 0);
  const ownQuery = (sql, args) => withTenant(runtime, f.context, db => db.$client.query(sql, args));
  await assert.rejects(ownQuery("UPDATE app.v2_rams_draft SET revision=revision WHERE job_id=$1", [f.draftJob]), { code: "42501" });
  await assert.rejects(ownQuery("DELETE FROM app.v2_rams_draft WHERE job_id=$1", [f.draftJob]), { code: "42501" });
  const otherJob = await draftForPlan();
  const wrong = [...values]; wrong[1] = otherJob.draftJob;
  wrong[7] = JSON.stringify({ ...draft, jobId: otherJob.draftJob, revision: 2 });
  await assert.rejects(ownQuery(insert, wrong), { code: "23503" });
  const before = await ramsRows(f.draftJob);
  await admin.query(readFileSync(new URL("../../packages/db/migrations/2068_v2_rams_draft.sql", import.meta.url), "utf8"));
  assert.deepEqual(await ramsRows(f.draftJob), before);
  await assert.rejects(new RamsApplication(runtime, outsider.sessionId).read(f.draftJob), { code: "NOT_FOUND" });
});

test("Q06 RAMS: V2 off and non-synthetic modes refuse before reading or writing", async () => {
  const { sessionId } = await signIn("builder");
  const app = new RamsApplication(runtime, sessionId), original = process.env.JOBGUARD_LOCAL_V2;
  try {
    process.env.JOBGUARD_LOCAL_V2 = "0";
    await assert.rejects(app.read(jobId), { code: "SYNTHETIC_MODE_REQUIRED" });
    await assert.rejects(app.command(jobId, {}), { code: "SYNTHETIC_MODE_REQUIRED" });
    process.env.JOBGUARD_LOCAL_V2 = "1";
    for (const mode of ["pilot_no_charge", "production_billing"]) {
      const saved = process.env.JOBGUARD_ENV; process.env.JOBGUARD_ENV = mode;
      try { await assert.rejects(app.read(jobId), { code: "SYNTHETIC_MODE_REQUIRED" }); }
      finally { process.env.JOBGUARD_ENV = saved; }
    }
  } finally { process.env.JOBGUARD_LOCAL_V2 = original; }
});

const generatedEvents = async quoteRevisionId => (await admin.query(`SELECT tenant_id, actor_ref, subject_ref, payload
  FROM app.audit_event WHERE event_type = 'v2_work_plan.generated' AND payload->'references'->>'quoteRevisionId' = $1
  ORDER BY sequence`, [quoteRevisionId])).rows;

// Fails the audit append inside the repository's own transaction, after the plan and task inserts.
const failingAuditPool = pool => ({
  async connect() {
    const client = await pool.connect();
    const query = client.query.bind(client);
    client.query = (sql, ...rest) => typeof sql === "string" && sql.includes("app.append_audit(")
      ? Promise.reject(Object.assign(new Error("forced audit failure"), { code: "FORCED" })) : query(sql, ...rest);
    const release = client.release.bind(client);
    client.release = (...args) => { client.query = query; return release(...args); };
    return client;
  },
});

test("creating a plan appends one audit event in its transaction, and a replay appends none", async () => {
  const { sessionId, realContext } = await signIn("builder");
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const { capture, quote } = createWorkspaceApplication({ pool: runtime, sessionId });
  const saved = await capture.create({
    contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: randomUUID(),
    fixtureId: "v2-c1-plan-audit",
    source: { kind: "text", text: "JOB: Fit a shelf\nITEM: Fit a timber shelf | QTY: 1 | UNIT: item | RATE: £95.00" },
  });
  const review = await capture.save(saved.jobId, {
    contractVersion: "proposal_review_command_v1", expectedRevision: 0,
    review: {
      version: "proposal_review_v1", jobId: saved.jobId, proposalId: saved.proposalId, reviewId: saved.reviewId,
      revision: 0,
      questions: saved.proposal.questions.map(({ question }) => ({
        id: randomUUID(), question: question.value, blocking: true, disposition: "answered",
        answer: "Builder will supply the shelf and clear the work area.",
      })),
      lines: saved.proposal.lines.map(line => ({
        id: line.id, scopeItemId: line.scopeItemId, origin: "proposal", description: line.description.value,
        room: "Utility", category: "Joinery", quantity: line.quantity.value, unit: line.unit.value,
        unitPricePence: line.unitPricePence.value, disposition: "accepted",
        dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: line.sourceExcerpt,
      })),
    },
  });
  await capture.confirm(saved.jobId, {
    contractVersion: "proposal_review_confirm_v1", commandId: randomUUID(), expectedRevision: review.review.revision,
  });
  const workspace = await quote.get(saved.jobId);
  const draft = await quote.save(saved.jobId, {
    contractVersion: "quote_draft_command_v1", draftId: randomUUID(), expectedRevision: 0,
    currency: M1_QUOTE_POLICY.currency, taxPolicyVersion: M1_QUOTE_POLICY.taxPolicyVersion,
    lines: workspace.scope.map(line => ({
      ...line, id: randomUUID(), origin: "captured", included: true, exclusionReason: null,
      discountPercent: "0", taxTreatment: M1_QUOTE_POLICY.taxTreatment, rateProvenance: "entered",
      category: "Joinery", region: null,
    })),
  });
  const source = planSource(saved.jobId, draft.draft.currentRevisionId);

  // A forced audit failure after the inserts leaves neither the plan, its tasks nor an event.
  await assert.rejects(new WorkPlanRepository(failingAuditPool(runtime), joineryTemplate).generate(context, source),
    { code: "FORCED" });
  assert.deepEqual(await planCounts(source.quoteRevisionId), [0, 0]);
  assert.equal((await generatedEvents(source.quoteRevisionId)).length, 0);

  const plans = new WorkPlanRepository(runtime, joineryTemplate);
  const [first, second] = await Promise.all([plans.generate(context, source), plans.generate(context, source)]);
  assert.deepEqual(second, first);
  assert.deepEqual(await plans.generate(context, source), first);
  const [event, ...extra] = await generatedEvents(source.quoteRevisionId);
  assert.equal(extra.length, 0, "concurrent and repeated generation append one event");
  assert.equal(event.tenant_id, context.tenantId);
  assert.equal(event.actor_ref, "system:v2-work-plan");
  assert.equal(event.subject_ref, saved.jobId);
  assert.deepEqual(event.payload.references, {
    ...event.payload.references, quoteRevisionId: source.quoteRevisionId, templateKey: joineryTemplate.key, taskCount: "1",
  });
  assert.equal("version" in event.payload.references, false);
  assert.match(event.payload.hashes.tasks, /^[a-f0-9]{64}$/u);
  assert.doesNotMatch(JSON.stringify(event.payload), /shelf/iu, "no free text in the audit payload");

  const { rows: chain } = await admin.query(`SELECT id, tenant_id AS "tenantId", sequence::int, version, actor_ref AS "actorRef",
    event_type AS "eventType", subject_type AS "subjectType", subject_ref AS "subjectRef", occurred_at AS "occurredAt", payload,
    trim(payload_hash) AS "payloadHash", trim(previous_hash) AS "previousHash", trim(event_hash) AS "eventHash"
    FROM app.audit_event WHERE tenant_id = $1 ORDER BY sequence`, [context.tenantId]);
  assert.doesNotThrow(() => verifyAuditChain(chain));

  // The audit chain is tenant-scoped, so the second firm's own tenant sees none of it.
  const outsider = await signIn("second-builder");
  assert.notEqual(outsider.realContext.tenantId, context.tenantId);
  assert.notEqual(realContext.tenantId, outsider.realContext.tenantId);
  const { rowCount } = await withTenant(runtime, outsider.realContext, db => db.$client.query(
    "SELECT 1 FROM app.audit_event WHERE subject_ref = $1", [saved.jobId]));
  assert.equal(rowCount, 0);
});

test("opening the plan screen creates the plan with one audit event; a quote-save refresh adds none", async () => {
  const { draftJob, lines, save, read, edit } = await draftForPlan();
  const plan = await read();
  const [opened, ...extra] = await generatedEvents(plan.quoteRevisionId);
  assert.equal(extra.length, 0);
  assert.equal(opened.actor_ref, "system:v2-work-plan");
  assert.equal(opened.subject_ref, draftJob);
  assert.equal(opened.payload.references.taskCount, String(plan.tasks.length));
  await Promise.all([read(), read()]);
  await edit(planEdit(await read(), plan.tasks[0], { durationMinutes: 61 }));
  assert.equal((await generatedEvents(plan.quoteRevisionId)).length, 1, "reopening and editing append no second creation event");

  const revision = await save(1, lines.map((line, index) => index === 0 ? { ...line, quantity: "2" } : line));
  const nextId = revision.draft.currentRevisionId;
  assert.deepEqual(await planCounts(nextId), [1, 4], "the quote save created the refreshed plan");
  assert.equal((await generatedEvents(nextId)).length, 0, "the refresh is covered by the quote save event");
  const { rows: saves } = await admin.query(`SELECT 1 FROM app.audit_event WHERE event_type = 'quote.draft.saved'
    AND subject_ref = $1 AND payload->'references'->>'jobId' = $2`, [nextId, draftJob]);
  assert.equal(saves.length, 1, "the quote save appended its own event for the refreshed revision");
  await read();
  assert.equal((await generatedEvents(nextId)).length, 0);
});

// V2-D1R1: measurement audit append, replay, rollback and tenant-chain proof.
for (const confirmed of [false, true]) {
  test(`a measurement ${confirmed ? "confirmation" : "save"} appends once, rolls back atomically and stays tenant-scoped`, async () => {
    const { measurements, owner, scopeItemId, command: initial } = await seededMeasurement();
    const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
    const [current] = await measurements.read(jobId, { ...measurementQuery, scopeItemId });
    const command = { ...initial, expectedVersion: current.version, confirmed };
    const events = async () => (await admin.query(`SELECT tenant_id, actor_ref, event_type, payload
      FROM app.audit_event WHERE subject_type = 'scope_item' AND subject_ref = $1
      AND event_type IN ('v2.measurement.saved', 'v2.measurement.confirmed') ORDER BY sequence`, [scopeItemId])).rows;
    const before = await events();
    const receipt = await measurements.save(jobId, command);
    const recorded = await events();
    assert.equal(recorded.length, before.length + 1);
    const event = recorded.at(-1);
    assert.equal(event.tenant_id, context.tenantId);
    assert.equal(event.actor_ref, `membership:${owner.membershipId}`);
    assert.equal(event.event_type, confirmed ? "v2.measurement.confirmed" : "v2.measurement.saved");
    assert.deepEqual(event.payload.references, { ...event.payload.references,
      commandId: command.commandId, jobId, scopeItemId, expectedVersion: String(current.version),
      measurementVersion: String(receipt.version), quantity: receipt.quantity,
      source: "builder_typed", confirmed: String(confirmed) });
    assert.equal("version" in event.payload.references, false);
    assert.equal(event.payload.hashes.unit, createHash("sha256").update(command.unit).digest("hex"));

    assert.deepEqual(await measurements.save(jobId, command), receipt);
    const replays = await Promise.all([measurements.save(jobId, command), measurements.save(jobId, command)]);
    assert.deepEqual(replays, [receipt, receipt]);
    await assert.rejects(measurements.save(jobId, { ...command, quantity: "7" }), { code: "MEASUREMENT_COMMAND_CONFLICT" });
    assert.deepEqual(await events(), recorded, "replays and conflicts append nothing");

    const failing = {
      async connect() {
        const client = await runtime.connect();
        const query = client.query.bind(client);
        client.query = (sql, ...rest) => typeof sql === "string" && sql.includes("app.append_audit(")
          ? Promise.reject(Object.assign(new Error("forced audit failure"), { code: "FORCED" })) : query(sql, ...rest);
        const release = client.release.bind(client);
        client.release = (...args) => { client.query = query; return release(...args); };
        return client;
      },
    };
    const next = { ...command, commandId: randomUUID(), expectedVersion: receipt.version, quantity: "8" };
    await assert.rejects(new MeasurementRepository(failing).save(context, jobId, owner.sessionId, next), { code: "FORCED" });
    const { rows: [{ count }] } = await admin.query(
      "SELECT count(*)::int AS count FROM app.v2_measurement WHERE command_id = $1", [next.commandId]);
    assert.equal(count, 0, "the measurement insert rolls back when audit append fails");
    assert.deepEqual(await events(), recorded);
    assert.deepEqual(await measurements.read(jobId, { ...measurementQuery, scopeItemId }),
      [{ scopeItemId, version: receipt.version, measurement: receipt }]);

    await measurements.save(jobId, next);
    assert.equal((await events()).length, recorded.length + 1);
    await verifyTenantChain(context.tenantId);
    const outsider = await signIn("second-builder");
    assert.notEqual(outsider.realContext.tenantId, context.tenantId);
    const { rowCount } = await withTenant(runtime, outsider.realContext, db => db.$client.query(
      "SELECT 1 FROM app.audit_event WHERE subject_type = 'scope_item' AND subject_ref = $1", [scopeItemId]));
    assert.equal(rowCount, 0, "the second firm's real tenant cannot see measurement audit events");
  });
}

test("measurement commands remain disabled outside local V2", async () => {
  const previous = process.env.JOBGUARD_LOCAL_V2;
  delete process.env.JOBGUARD_LOCAL_V2;
  try {
    const { measurements } = createWorkspaceApplication({ pool: runtime });
    await assert.rejects(measurements.save(jobId, {
      version: "v2-measurement-command.v1", scopeItemId: randomUUID(), commandId: randomUUID(),
      expectedVersion: 0, quantity: "1", unit: "m²", confirmed: true,
    }), { code: "SYNTHETIC_MODE_REQUIRED" });
  } finally {
    if (previous === undefined) delete process.env.JOBGUARD_LOCAL_V2;
    else process.env.JOBGUARD_LOCAL_V2 = previous;
  }
});

const briefQuery = { version: "v2-crew-brief-query.v1" };

async function plantPhoto(targetJobId, scopeItemId, contentType = "image/jpeg", evidenceType = "site_photo") {
  const uploadId = randomUUID();
  const evidenceId = randomUUID();
  const sha = randomUUID().replaceAll("-", "").repeat(2);
  const objectKey = `v2-brief-test/${evidenceId}`;
  // Stands in for photos verified on site while the job was live. An earlier test
  // has since closed the seeded job, so skip the site-work triggers for this fixture only.
  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query(`INSERT INTO app.evidence_upload (id, tenant_id, job_id, scope_item_id, object_key, expected_sha256,
      expected_content_type, maximum_bytes, retention_class, state, object_version_id, server_verified_at, expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,1024,'standard_evidence','verified','v1',now(),now() + interval '1 day')`,
    [uploadId, DEMO_TENANT_ID, targetJobId, scopeItemId, objectKey, sha, contentType]);
    await admin.query(`INSERT INTO app.evidence_object (id, tenant_id, upload_id, job_id, scope_item_id, kind, evidence_type,
      object_key, object_version_id, sha256, byte_length, content_type, retention_class, server_received_at, server_verified_at)
      VALUES ($1,$2,$3,$4,$5,'original',$9,$6,'v1',$7,512,$8,'standard_evidence',now(),now())`,
    [evidenceId, DEMO_TENANT_ID, uploadId, targetJobId, scopeItemId, objectKey, sha, contentType, evidenceType]);
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
  return evidenceId;
}

// The latest closed or reopened event on a job, as the crew brief reads it.
const lastCloseEvent = async targetJobId => (await admin.query(`SELECT id, kind FROM app.job_work_state_event
  WHERE job_id = $1 AND kind IN ('closed', 'reopened') ORDER BY sequence DESC LIMIT 1`, [targetJobId])).rows[0];

// Stands in for a close or a reopen. Reopening needs capacity admission, which the practice sandbox does not have
// (see E5A), so this fixture writes the event with its receipt checks skipped.
async function plantWorkEvent(targetJobId, kind, predecessorId = null) {
  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query(`INSERT INTO app.job_work_state_event (tenant_id, job_id, id, sequence, kind, fact_at,
      actor_membership_id, command_id, predecessor_id, close_reason, close_note, request_hash, audit_event_id)
      SELECT j.tenant_id, j.id, $2, COALESCE((SELECT max(w.sequence) FROM app.job_work_state_event w
        WHERE (w.tenant_id, w.job_id) = (j.tenant_id, j.id)), 0) + 1, $3, now(),
        (SELECT m.id FROM app.membership m WHERE m.tenant_id = j.tenant_id ORDER BY m.id LIMIT 1), $4, $5,
        CASE WHEN $3 = 'closed' THEN 'cancelled_by_customer' END, CASE WHEN $3 = 'closed' THEN 'Fictional close' END,
        repeat('a', 64), $6
      FROM app.job j WHERE j.id = $1`, [targetJobId, randomUUID(), kind, randomUUID(), predecessorId, randomUUID()]);
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
}

async function briefSetup() {
  // An earlier case closed the seeded job, and a closed job briefs no crew: these cases brief it as reopened.
  const last = await lastCloseEvent(jobId);
  if (last?.kind === "closed") await plantWorkEvent(jobId, "reopened", last.id);
  const owner = await signIn("builder");
  const { crewBriefs, workPlan } = createWorkspaceApplication({ pool: runtime, sessionId: owner.sessionId });
  const { quoteRevisionId } = await acceptedPlanSource();
  const { rows: scope } = await admin.query(`SELECT scope_item_id, category FROM app.quote_line
    WHERE (tenant_id, job_id, quote_revision_id) = ($1, $2, $3) AND included`, [DEMO_TENANT_ID, jobId, quoteRevisionId]);
  const tilingId = scope.find(line => line.category === "Tiling").scope_item_id;
  const decoratingId = scope.find(line => line.category === "Decorating").scope_item_id;
  const command = (trade, fields = {}) => ({ version: "v2-crew-brief-command.v1", commandId: randomUUID(), trade,
    expectedVersion: 0, accessWindow: "Weekdays 08:30 to 16:00", photoIds: [], ...fields });
  return { owner, crewBriefs, workPlan, quoteRevisionId, tilingId, decoratingId, command };
}

const briefEvents = async () => (await admin.query(`SELECT tenant_id, actor_ref, payload FROM app.audit_event
  WHERE subject_type = 'job' AND subject_ref = $1 AND event_type = 'v2_crew_brief.generated' ORDER BY sequence`, [jobId])).rows;

const briefRows = async () => (await admin.query(`SELECT
  (SELECT count(*)::int FROM app.v2_crew_brief WHERE job_id = $1) AS briefs,
  (SELECT count(*)::int FROM app.v2_crew_brief_photo WHERE job_id = $1) AS photos,
  (SELECT count(*)::int FROM app.v2_crew_brief_command WHERE job_id = $1) AS receipts`, [jobId])).rows[0];

test("each trade's unpriced brief has only its own tasks and picked photos, and generating twice keeps one current brief", async () => {
  const { owner, crewBriefs, workPlan, quoteRevisionId, tilingId, decoratingId, command } = await briefSetup();
  const before = await effectCounts();
  assert.deepEqual(await crewBriefs.read(jobId, briefQuery), []);
  const tilerPhoto = await plantPhoto(jobId, tilingId);
  const hallPhoto = await plantPhoto(jobId, decoratingId);
  const pdf = await plantPhoto(jobId, tilingId, "application/pdf");
  const { rows: [other] } = await admin.query("SELECT id FROM app.job WHERE tenant_id = $1 AND id <> $2 LIMIT 1",
    [DEMO_TENANT_ID, jobId]);
  const elsewhere = await plantPhoto(other.id, null);
  for (const photoIds of [[pdf], [elsewhere], [randomUUID()]]) {
    await assert.rejects(crewBriefs.generate(jobId, command("tiler", { photoIds })), { code: "CREW_BRIEF_PHOTO_NOT_FOUND" });
  }
  await assert.rejects(crewBriefs.generate(jobId, command("plumber")), { code: "CREW_BRIEF_TRADE_NOT_FOUND" });
  for (const bad of [{ photoIds: [tilerPhoto, tilerPhoto] }, { accessWindow: " " }, { trade: "" }, { price: 1 }]) {
    await assert.rejects(crewBriefs.generate(jobId, command("tiler", bad)), { code: "CREW_BRIEF_INVALID_COMMAND" });
  }

  const tiler = command("tiler", { photoIds: [tilerPhoto] });
  const [first, replay] = await Promise.all([crewBriefs.generate(jobId, tiler), crewBriefs.generate(jobId, tiler)]);
  assert.deepEqual(replay, first);
  assert.equal(first.version, 1);
  assert.equal(first.actorMembershipId, owner.membershipId);
  // Visit comes from the plan; the Switch live test edited whichever task the seed put first. An owner is shown only
  // from a crew record, so a name typed on the plan is left out (desktop P1 on 9bcbfc14).
  const livePlan = await workPlan.read(jobId, planQuery);
  const planned = key => livePlan.tasks.find(task => task.key === key);
  const visit = key => planned(key).scheduledDate ?? null;
  assert.deepEqual(first.content, {
    version: "v2-crew-brief.v4", trade: "tiler", quoteRevisionId,
    accessWindow: "Weekdays 08:30 to 16:00",
    tasks: [
      { position: 1, scopeItemId: tilingId, taskKey: "tiling-prepare", title: "Prepare the surface",
        scope: { quantity: "6", unit: "m2" },
        durationMinutes: 60, visit: visit("tiling-prepare"), owner: null,
        proofNeeded: ["Photo of the prepared surface"] },
      { position: 2, scopeItemId: tilingId, taskKey: "tiling-tile", title: "Tile and grout",
        scope: { quantity: "6", unit: "m2" },
        durationMinutes: 240, visit: visit("tiling-tile"), owner: null,
        proofNeeded: ["Photo of the finished tiling"] },
    ],
    photos: [{ evidenceId: tilerPhoto, scopeItemId: tilingId, contentType: "image/jpeg" }],
    proofNeeded: ["Photo of the prepared surface", "Photo of the finished tiling"],
  });
  const decorator = await crewBriefs.generate(jobId, command("decorator", { photoIds: [hallPhoto] }));
  assert.deepEqual(decorator.content.tasks.map(task => task.title),
    ["Protect and prepare", "Paint and finish"]);
  assert.deepEqual(decorator.content.photos.map(photo => photo.evidenceId), [hallPhoto]);
  assert.deepEqual(decorator.content.tasks.map(task => task.scopeItemId), [decoratingId, decoratingId]);
  // Each brief task carries the plan task's key, so progress can name the exact task.
  assert.deepEqual(decorator.content.tasks.map(task => task.taskKey),
    decorator.content.tasks.map(task => livePlan.tasks.find(item => item.title === task.title).key));
  assert.ok(livePlan.tasks.some(task => task.assignee === "Fictional Tiler"), "the plan keeps its typed assignee");
  assert.deepEqual([...first.content.tasks, ...decorator.content.tasks].filter(task => task.owner), [],
    "a name typed on the plan reaches no brief");
  const { rows: rates } = await admin.query("SELECT unit_rate_pence::text AS rate FROM app.quote_line WHERE quote_revision_id = $1",
    [quoteRevisionId]);
  for (const brief of [first, decorator]) {
    // Random ids can hold "fee" or a rate's digits (e.g. "…45bfeeed…"), so blank ids before the money checks.
    const text = JSON.stringify(brief.content)
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, "<id>");
    assert.doesNotMatch(text, /pence|price|rate|total|£|cost|fee/iu);
    for (const { rate } of rates) assert.ok(!text.includes(rate), rate);
  }

  // Same inputs again: still one current brief. Stale or altered commands are refused.
  const repeat = command("tiler", { expectedVersion: 1, photoIds: [tilerPhoto] });
  assert.deepEqual(await crewBriefs.generate(jobId, repeat), first);
  assert.deepEqual(await briefRows(), { briefs: 2, photos: 2, receipts: 3 });
  // One audit event per recorded command, in its transaction; the concurrent replay appended nothing.
  const events = await briefEvents();
  assert.equal(events.length, 3);
  const { context: practice } = await authenticatePracticeSession(runtime, owner.sessionId);
  for (const event of events) {
    assert.equal(event.tenant_id, practice.tenantId);
    assert.equal(event.actor_ref, `membership:${owner.membershipId}`);
    assert.equal("version" in event.payload.references, false);
    assert.doesNotMatch(JSON.stringify(event.payload), /tiler|decorator|fictional neighbour|splashback/iu,
      "free text stays out of the audit payload");
    for (const value of Object.values(event.payload.hashes)) assert.match(value, /^[a-f0-9]{64}$/u);
  }
  assert.deepEqual(events.map(({ payload: { references: { auditActorKind, auditActorRef, auditTrust, ...own } } }) => own), [
    { commandId: tiler.commandId, quoteRevisionId, expectedVersion: "0", briefVersion: "1", outcome: "created",
      taskCount: "2", photoCount: "1" },
    { commandId: events[1].payload.references.commandId, quoteRevisionId, expectedVersion: "0", briefVersion: "1",
      outcome: "created", taskCount: "2", photoCount: "1" },
    { commandId: repeat.commandId, quoteRevisionId, expectedVersion: "1", briefVersion: "1", outcome: "unchanged",
      taskCount: "2", photoCount: "1" },
  ]);
  // The unchanged generation keeps its own receipt: a changed replay is refused, not applied.
  await assert.rejects(crewBriefs.generate(jobId, { ...repeat, accessWindow: "Weekends" }), { code: "CREW_BRIEF_COMMAND_CONFLICT" });
  await assert.rejects(crewBriefs.generate(jobId, { ...tiler, accessWindow: "Weekends" }), { code: "CREW_BRIEF_COMMAND_CONFLICT" });
  await assert.rejects(crewBriefs.generate(jobId, command("tiler", { photoIds: [] })), { code: "CREW_BRIEF_VERSION_CONFLICT" });
  const revised = await crewBriefs.generate(jobId, command("tiler", { expectedVersion: 1, photoIds: [], accessWindow: "Mornings only" }));
  assert.equal(revised.version, 2);
  assert.deepEqual(revised.content.photos, []);
  assert.equal(revised.content.accessWindow, "Mornings only");

  const fresh = await enterPractice(owner.signedIn, owner.csrfToken);
  const { crewBriefs: reopened } = createWorkspaceApplication({ pool: runtime, sessionId: fresh.sessionId });
  assert.deepEqual(await reopened.read(jobId, briefQuery), [
    { ...decorator, current: true }, { ...revised, current: true },
  ]);
  assert.deepEqual(await reopened.generate(jobId, tiler), first);

  // A plan change leaves the stored brief intact but no longer current.
  const plan = await workPlan.read(jobId, planQuery);
  const task = plan.tasks.find(item => item.trade === "tiler" && item.key === "tiling-tile");
  await workPlan.edit(jobId, planEdit(plan, task, { scheduledDate: "2026-12-10" }));
  const [stale] = await reopened.read(jobId, { ...briefQuery, trade: "tiler" });
  assert.deepEqual(stale, { ...revised, current: false });
  const refreshed = await reopened.generate(jobId, command("tiler", { expectedVersion: 2, accessWindow: "Mornings only" }));
  assert.equal(refreshed.version, 3);
  assert.equal(refreshed.content.tasks[1].visit, "2026-12-10");
  // Exact replays after the plan change still return their original results, and append nothing.
  assert.deepEqual(await reopened.generate(jobId, repeat), first);
  assert.deepEqual(await reopened.generate(jobId, tiler), first);
  assert.equal((await briefEvents()).length, 5);

  // Fail the audit append after the brief and receipt inserts: the transaction must keep none of them.
  const failing = {
    async connect() {
      const client = await runtime.connect();
      const query = client.query.bind(client);
      client.query = (sql, ...rest) => typeof sql === "string" && sql.includes("app.append_audit(")
        ? Promise.reject(Object.assign(new Error("forced audit failure"), { code: "FORCED" })) : query(sql, ...rest);
      const release = client.release.bind(client);
      client.release = (...args) => { client.query = query; return release(...args); };
      return client;
    },
  };
  const rowsBefore = await briefRows();
  await assert.rejects(new CrewBriefRepository(failing).generate(practice, jobId, owner.sessionId,
    command("tiler", { expectedVersion: 3, accessWindow: "Afternoons" })), { code: "FORCED" });
  assert.deepEqual(await briefRows(), rowsBefore, "the brief and receipt rolled back with the audit event");
  assert.equal((await briefEvents()).length, 5);
  await verifyTenantChain(practice.tenantId);

  assert.deepEqual(await effectCounts(), before, "briefs queue, schedule, send, book, order and charge nothing");
  const { rows: [{ paid }] } = await admin.query(`SELECT count(*)::int AS paid
    FROM app.job_record_proposal WHERE model IS DISTINCT FROM 'fixture-capture-v1'`);
  assert.equal(paid, 0);
});

test("a planted hidden financial finding leaves the exported briefs byte-identical", async () => {
  const { crewBriefs, command } = await briefSetup();
  const [decorator, tiler] = await crewBriefs.read(jobId, briefQuery);
  const exports = () => Promise.all(["decorator", "tiler"].map(trade => crewBriefs.exportInternal(jobId, trade)));
  const rebuild = () => Promise.all([decorator, tiler].map(brief => crewBriefs.generate(jobId, command(brief.trade, {
    expectedVersion: brief.version, accessWindow: brief.content.accessWindow,
    photoIds: brief.content.photos.map(photo => photo.evidenceId) }))));
  const cleanRebuild = await rebuild();
  const clean = await exports();
  const rows = await briefRows();
  rows.receipts += 2;
  const eventCount = (await briefEvents()).length + 2;
  const findings = await admin.query(`SELECT
    (SELECT count(*)::int FROM app.commercial_integrity_value_fact) AS values,
    (SELECT count(*)::int FROM app.commercial_integrity_activity_fact) AS activities`);

  // The hidden finding: a final value far below the accepted value, plus an outside-app settlement.
  await admin.query(`INSERT INTO app.commercial_integrity_value_fact
    (id, tenant_id, job_id, value_kind, net_value_pence, currency, source_ref, occurred_at, synthetic)
    VALUES ($1, $2, $3, 'final', 1, 'GBP', $4, now(), true)`, [randomUUID(), DEMO_TENANT_ID, jobId, randomUUID()]);
  await admin.query(`INSERT INTO app.commercial_integrity_activity_fact (id, tenant_id, job_id, activity_kind, occurred_at, synthetic)
    VALUES ($1, $2, $3, 'outside_app_settlement', now(), true)`, [randomUUID(), DEMO_TENANT_ID, jobId]);
  const planted = await admin.query(`SELECT
    (SELECT count(*)::int FROM app.commercial_integrity_value_fact) AS values,
    (SELECT count(*)::int FROM app.commercial_integrity_activity_fact) AS activities`);
  assert.deepEqual(planted.rows[0], { values: findings.rows[0].values + 1, activities: findings.rows[0].activities + 1 });

  assert.deepEqual(await exports(), clean);
  assert.deepEqual(await rebuild(), cleanRebuild);
  assert.deepEqual(await crewBriefs.read(jobId, briefQuery), [decorator, tiler]);
  assert.deepEqual(await briefRows(), rows);
  // Each rebuild appended one "unchanged" event, with the same content hash with or without the finding.
  const events = await briefEvents();
  assert.equal(events.length, eventCount);
  // The two rebuilds run concurrently, so compare each pair as a set.
  const hashes = events.slice(-4).map(event => event.payload.hashes.content);
  assert.deepEqual(hashes.slice(2).sort(), hashes.slice(0, 2).sort());
  assert.deepEqual(events.slice(-4).map(event => event.payload.references.outcome), Array(4).fill("unchanged"));
  const exported = JSON.parse(clean[1]);
  assert.deepEqual(exported, { version: "v2-crew-brief-export.v1", environment: "synthetic_demo",
    notice: "Practice sandbox — synthetic data; nothing is sent or charged", brief: tiler.content });
});

test("forced crew brief policies hide briefs and photos and reject changes from the second firm", async () => {
  const { owner, command } = await briefSetup();
  const outsider = await signIn("second-builder");
  const { crewBriefs } = createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId });
  await assert.rejects(crewBriefs.read(jobId, briefQuery), { code: "NOT_FOUND" });
  await assert.rejects(crewBriefs.generate(jobId, command("tiler", { expectedVersion: 3 })), { code: "NOT_FOUND" });
  await assert.rejects(crewBriefs.exportInternal(jobId, "tiler"), { code: "NOT_FOUND" });

  const { context } = await authenticatePracticeSession(runtime, outsider.sessionId);
  const { context: ownerContext } = await authenticatePracticeSession(runtime, owner.sessionId);
  const query = (scope, sql, params) => withTenant(runtime, scope, db => db.$client.query(sql, params));
  const { rows: [photo] } = await admin.query("SELECT * FROM app.v2_crew_brief_photo WHERE job_id = $1 LIMIT 1", [jobId]);
  for (const table of ["app.v2_crew_brief", "app.v2_crew_brief_photo", "app.v2_crew_brief_command"]) {
    const { rows: [acl] } = await admin.query(`SELECT
      relrowsecurity AND relforcerowsecurity AS forced, relowner::regrole::text AS owner,
      has_table_privilege('jobguard_runtime', oid, 'SELECT') AS can_read,
      has_table_privilege('jobguard_runtime', oid, 'INSERT') AS can_insert,
      has_table_privilege('jobguard_runtime', oid, 'UPDATE,DELETE,TRUNCATE') AS can_mutate,
      has_table_privilege('jobguard_identity', oid, 'SELECT,INSERT,UPDATE,DELETE') AS identity_access,
      has_table_privilege('jobguard_worker', oid, 'SELECT,INSERT,UPDATE,DELETE') AS worker_access,
      has_table_privilege('jobguard_infrastructure', oid, 'SELECT,INSERT,UPDATE,DELETE') AS infra_access
      FROM pg_class WHERE oid = $1::regclass`, [table]);
    assert.deepEqual(acl, { forced: true, owner: "jobguard_migration", can_read: true, can_insert: true, can_mutate: false,
      identity_access: false, worker_access: false, infra_access: false });
    const select = `SELECT * FROM ${table} WHERE (tenant_id, job_id) = ($1, $2)`;
    assert.ok((await query(ownerContext, select, [DEMO_TENANT_ID, jobId])).rowCount > 0);
    for (const scope of [outsider.realContext, context]) {
      assert.equal((await query(scope, select, [DEMO_TENANT_ID, jobId])).rowCount, 0);
      await assert.rejects(query(scope, `UPDATE ${table} SET trade = 'tiler' WHERE job_id = $1`, [jobId]), { code: "42501" });
      await assert.rejects(query(scope, `DELETE FROM ${table} WHERE job_id = $1`, [jobId]), { code: "42501" });
    }
    assert.equal((await runtime.query(select, [DEMO_TENANT_ID, jobId])).rowCount, 0);
  }
  for (const scope of [outsider.realContext, context]) {
    await assert.rejects(query(scope, `INSERT INTO app.v2_crew_brief (tenant_id, job_id, trade, expected_version, command_id,
      quote_revision_id, access_window, content, actor_membership_id)
      VALUES ($1, $2, 'tiler', 99, $3, $5, 'Any time', '{}', $4)`,
    [DEMO_TENANT_ID, jobId, randomUUID(), owner.membershipId, (await acceptedPlanSource()).quoteRevisionId]),
    { code: "42501", message: /row-level security policy/u });
    await assert.rejects(query(scope, `INSERT INTO app.v2_crew_brief_photo
      (tenant_id, job_id, trade, expected_version, position, evidence_id) VALUES ($1, $2, $3, $4, 20, $5)`,
    [DEMO_TENANT_ID, jobId, photo.trade, photo.expected_version, photo.evidence_id]),
    { code: "42501", message: /row-level security policy/u });
    await assert.rejects(query(scope, `INSERT INTO app.v2_crew_brief_command (tenant_id, job_id, command_id, trade,
      expected_version, access_window, photo_ids, brief_version, actor_membership_id)
      VALUES ($1, $2, $3, $4, $5, 'Any time', '{}', $5, $6)`,
    [DEMO_TENANT_ID, jobId, randomUUID(), photo.trade, photo.expected_version, owner.membershipId]),
    { code: "42501", message: /row-level security policy/u });
  }
});

const materialsQuery = { version: "v2-materials-query.v1" };
const tilesLine = { product: "Fictional white metro tile", packSize: { quantity: "1.2", unit: "m²" },
  wastageMultiplier: "1.10", setAsidePacks: "0", supplier: "Fictional Merchant", neededBy: "2026-12-07" };

async function materialsSetup() {
  const owner = await signIn("builder");
  const { materialsEnquiry: materials, measurements } = createWorkspaceApplication({ pool: runtime, sessionId: owner.sessionId });
  const { quoteRevisionId } = await acceptedPlanSource();
  const { rows } = await admin.query(`SELECT scope_item_id, category FROM app.quote_line
    WHERE (tenant_id, job_id, quote_revision_id) = ($1, $2, $3) AND included`, [DEMO_TENANT_ID, jobId, quoteRevisionId]);
  const tilingId = rows.find(row => row.category === "Tiling").scope_item_id;
  const decoratingId = rows.find(row => row.category === "Decorating").scope_item_id;
  const measure = async (scopeItemId, quantity, unit, confirmed = true) => {
    const [{ version }] = await measurements.read(jobId, { ...measurementQuery, scopeItemId });
    return measurements.save(jobId, { version: "v2-measurement-command.v1", scopeItemId, commandId: randomUUID(),
      expectedVersion: version, quantity, unit, confirmed });
  };
  const line = async (scopeItemId, lineKey, changes) => {
    const view = await materials.read(jobId, materialsQuery);
    const current = view.lines.find(entry => entry.scopeItemId === scopeItemId && entry.lineKey === lineKey);
    return materials.saveLine(jobId, { version: "v2-material-line-command.v1", commandId: randomUUID(),
      scopeItemId, lineKey, expectedVersion: current?.version ?? 0, changes });
  };
  const generate = async (commandId = randomUUID()) => {
    const { enquiry } = await materials.read(jobId, materialsQuery);
    return materials.generate(jobId, { version: "v2-material-enquiry-generate.v1", commandId,
      expectedVersion: enquiry?.version ?? 0 });
  };
  return { owner, materials, tilingId, decoratingId, measure, line, generate };
}

const pick = (object, keys) => Object.fromEntries(keys.map(key => [key, object[key]]));
const auditEvents = async eventType => (await admin.query(`SELECT actor_ref AS "actorRef", payload
  FROM app.audit_event WHERE subject_type = 'job' AND subject_ref = $1 AND event_type = $2 ORDER BY sequence`,
[jobId, eventType])).rows;

const enquiryLine = (view, lineKey) => view.enquiry.groups.flatMap(group => group.lines)
  .find(entry => entry.lineKey === lineKey);

async function capturedDeliveries(work) {
  const original = console.info;
  const captured = [];
  console.info = (...args) => { if (String(args[0]).includes("v2.delivery.captured")) captured.push(args); else original(...args); };
  try { return { result: await work(), captured }; } finally { console.info = original; }
}

test("the materials enquiry groups by supplier and needed-by date, leaves out customer-supplied items and generates once", async () => {
  const { owner, materials, tilingId, decoratingId, measure, line, generate } = await materialsSetup();
  await measure(tilingId, "6", "m²");
  await measure(decoratingId, "12", "m²");
  await line(tilingId, "tiles", tilesLine);
  await line(tilingId, "adhesive", { product: "Fictional tile adhesive", packSize: { quantity: "3", unit: "m²" },
    wastageMultiplier: "1.10", supplier: "Fictional Merchant", neededBy: "2026-12-07" });
  await line(tilingId, "grout", { product: "The customer's chosen grout", suppliedBy: "customer", neededBy: "2026-12-07" });
  await line(decoratingId, "wall-paint", { product: "Fictional trade emulsion", packSize: { quantity: "25", unit: "m²" },
    wastageMultiplier: "1.00", supplier: "Fictional Paint Supplier", neededBy: "2026-12-09", notes: "Matt finish" });
  await line(decoratingId, "filler", { supplier: "Fictional Paint Supplier", neededBy: "2026-12-09" });
  const before = await materials.read(jobId, materialsQuery);
  assert.equal(before.enquiry, null);
  assert.equal(before.lines.length, 5);

  const effects = await effectCounts();
  const generated = () => auditEvents("v2_materials.enquiry_generated");
  assert.equal((await generated()).length, 0);
  const attempt = { version: "v2-material-enquiry-generate.v1", commandId: randomUUID(), expectedVersion: 0 };
  const rival = { ...attempt, commandId: randomUUID() };
  // An exact retry shares the outcome; a different command racing from the same version is refused.
  const { result: results, captured } = await capturedDeliveries(() => Promise.allSettled([
    materials.generate(jobId, attempt), materials.generate(jobId, attempt), materials.generate(jobId, rival),
  ]));
  const won = results.filter(result => result.status === "fulfilled").map(result => result.value);
  const lost = results.filter(result => result.status === "rejected").map(result => result.reason.code);
  assert.deepEqual(new Set(lost), new Set(["MATERIALS_VERSION_CONFLICT"]));
  assert.equal(new Set(won.map(view => view.enquiry.commandId)).size, 1);
  const [first] = won;
  for (const view of won) assert.deepEqual(view.enquiry, first.enquiry);
  const command = first.enquiry.commandId === attempt.commandId ? attempt : rival;
  assert.equal(won.length, command === attempt ? 2 : 1);
  assert.equal(first.enquiry.version, 1);
  assert.equal(first.enquiry.current, true);
  assert.deepEqual(first.enquiry.outOfDate, []);
  assert.equal(first.enquiry.generatedByMembershipId, owner.membershipId);
  assert.deepEqual(first.enquiry.groups.map(({ supplier, neededBy, lines }) => ({ supplier, neededBy,
    lines: lines.map(entry => [entry.lineKey, entry.neededPacks]).sort() })), [
    { supplier: "Fictional Merchant", neededBy: "2026-12-07", lines: [["adhesive", "3"], ["tiles", "6"]] },
    { supplier: "Fictional Paint Supplier", neededBy: "2026-12-09", lines: [["wall-paint", "1"]] },
  ]);
  assert.equal(enquiryLine(first, "wall-paint").notes, "Matt finish");
  assert.deepEqual(first.enquiry.questions, [{ scopeItemId: decoratingId, lineKey: "filler", product: null, reason: "product" }]);
  assert.deepEqual(first.enquiry.customerSupplied, [{ scopeItemId: tilingId, lineKey: "grout",
    product: "The customer's chosen grout", neededBy: "2026-12-07", notes: null }]);
  assert.ok(!JSON.stringify(first.enquiry.groups).includes("grout"));
  assert.ok(!first.enquiry.questions.some(question => question.lineKey === "grout"));

  const [event] = await generated();
  assert.equal(event.actorRef, `membership:${owner.membershipId}`);
  assert.equal(event.payload.references.auditActorKind, "bound_member");
  assert.deepEqual(pick(event.payload.references, ["commandId", "expectedVersion", "enquiryVersion", "created"]), { commandId: command.commandId, expectedVersion: "0", enquiryVersion: "1",
    created: "true" });
  assert.deepEqual((await materials.generate(jobId, command)).enquiry, first.enquiry);
  assert.equal((await generated()).length, 1);
  await assert.rejects(materials.generate(jobId, { ...command, expectedVersion: 1 }), { code: "MATERIALS_COMMAND_CONFLICT" });
  for (const expectedVersion of [0, 2]) {
    await assert.rejects(materials.generate(jobId, { ...command, commandId: randomUUID(), expectedVersion }),
      { code: "MATERIALS_VERSION_CONFLICT" }, String(expectedVersion));
  }
  const unchanged = { ...command, commandId: randomUUID(), expectedVersion: 1 };
  const again = await materials.generate(jobId, unchanged);
  assert.deepEqual(again.enquiry, first.enquiry);
  assert.deepEqual(pick((await generated()).at(-1).payload.references, ["commandId", "expectedVersion", "enquiryVersion",
    "created"]), { commandId: unchanged.commandId, expectedVersion: "1",
    enquiryVersion: "1", created: "false" });
  const { rows: [{ enquiries }] } = await admin.query(
    "SELECT count(*)::int AS enquiries FROM app.v2_material_enquiry WHERE job_id = $1", [jobId]);
  assert.equal(enquiries, 1);
  assert.deepEqual(captured, []);
  assert.deepEqual(await effectCounts(), effects);
  const { rows: [{ paid }] } = await admin.query(`SELECT count(*)::int AS paid
    FROM app.job_record_proposal WHERE model IS DISTINCT FROM 'fixture-capture-v1'`);
  assert.equal(paid, 0);

  const fresh = await enterPractice(owner.signedIn, owner.csrfToken);
  const { materialsEnquiry: reopened } = createWorkspaceApplication({ pool: runtime, sessionId: fresh.sessionId });
  assert.deepEqual(await reopened.read(jobId, materialsQuery), first);

  // A command that returned the already-current enquiry replays that result after the inputs change.
  await line(decoratingId, "filler", { notes: "Two-part filler" });
  const replayed = await materials.generate(jobId, unchanged);
  assert.equal(replayed.enquiry.version, 1);
  assert.equal(replayed.enquiry.current, false);
  await assert.rejects(materials.generate(jobId, { ...unchanged, expectedVersion: 0 }), { code: "MATERIALS_COMMAND_CONFLICT" });
  const { rows: [{ total }] } = await admin.query(
    "SELECT count(*)::int AS total FROM app.v2_material_enquiry WHERE job_id = $1", [jobId]);
  assert.equal(total, 1);
  assert.equal((await generated()).length, 2);
  assert.equal((await generate()).enquiry.version, 2);
  assert.equal((await generated()).length, 3);
});

test("each sum input takes current off the enquiry and regenerating gives the corrected quantities once", async () => {
  const { materials, tilingId, measure, line, generate } = await materialsSetup();
  const effects = await effectCounts();
  // Saving the same values again bumps revisions but changes no input, so the enquiry stays current.
  const { enquiry: settled } = await materials.read(jobId, materialsQuery);
  await measure(tilingId, "6", "m²");
  await line(tilingId, "tiles", { product: tilesLine.product, supplier: tilesLine.supplier });
  const resaved = await materials.read(jobId, materialsQuery);
  assert.equal(resaved.enquiry.current, true);
  assert.deepEqual(resaved.enquiry.outOfDate, []);
  assert.equal((await generate()).enquiry.version, settled.version);
  const steps = [
    ["measurement", () => measure(tilingId, "7", "m²"), "7"],
    ["confirmation", () => measure(tilingId, "7", "m²", false), null],
    ["confirmation", () => measure(tilingId, "7", "m²"), "7"],
    ["product", () => line(tilingId, "tiles", { product: "Fictional grey metro tile" }), "7"],
    ["pack_size", () => line(tilingId, "tiles", { packSize: { quantity: "1", unit: "m²" } }), "8"],
    ["wastage_multiplier", () => line(tilingId, "tiles", { wastageMultiplier: "1.20" }), "9"],
    ["set_aside_packs", () => line(tilingId, "tiles", { setAsidePacks: "2" }), "7"],
  ];
  for (const [input, change, packs] of steps) {
    const { enquiry: old } = await materials.read(jobId, materialsQuery);
    assert.equal(old.current, true, input);
    await change();
    const stale = await materials.read(jobId, materialsQuery);
    assert.equal(stale.enquiry.version, old.version, input);
    assert.equal(stale.enquiry.current, false, input);
    const tiles = stale.enquiry.outOfDate.find(entry => entry.lineKey === "tiles");
    assert.ok(tiles.changed.includes(input), `${input}: ${JSON.stringify(tiles)}`);
    assert.equal(tiles.quantities, true, input);

    // One command sent twice at once. Each generate() reads the version first, so under load the second read could
    // land after the first commit and send a different expected version: a changed replay, refused as a conflict.
    const retry = { version: "v2-material-enquiry-generate.v1", commandId: randomUUID(), expectedVersion: old.version };
    const [regenerated, retried] = await Promise.all([materials.generate(jobId, retry), materials.generate(jobId, retry)]);
    assert.equal(regenerated.enquiry.version, old.version + 1, input);
    assert.deepEqual(retried.enquiry, regenerated.enquiry);
    assert.equal(regenerated.enquiry.current, true, input);
    assert.deepEqual(regenerated.enquiry.outOfDate, [], input);
    if (packs === null) {
      assert.equal(enquiryLine(regenerated, "tiles"), undefined);
      assert.ok(regenerated.enquiry.questions.some(entry => entry.lineKey === "tiles" && entry.reason === "measurement"));
    } else {
      assert.equal(enquiryLine(regenerated, "tiles").neededPacks, packs, input);
    }
    assert.deepEqual((await generate()).enquiry, regenerated.enquiry);
  }
  assert.equal(enquiryLine(await materials.read(jobId, materialsQuery), "tiles").product, "Fictional grey metro tile");
  assert.deepEqual(await effectCounts(), effects);
});

test("regenerating keeps the builder's edits where they still fit and flags a pack count that clashes", async () => {
  const { materials, tilingId, measure, line, generate } = await materialsSetup();
  const read = () => materials.read(jobId, materialsQuery);
  assert.equal(enquiryLine(await read(), "tiles").calculatedPacks, "7");

  await line(tilingId, "tiles", { packsOverride: "10" });
  let view = await generate();
  assert.deepEqual(Object.fromEntries(["neededPacks", "calculatedPacks", "builderPacks", "packsClash"]
    .map(key => [key, enquiryLine(view, "tiles")[key]])), { neededPacks: "10", calculatedPacks: "7", builderPacks: "10", packsClash: false });

  await line(tilingId, "tiles", { supplier: "Fictional Second Merchant", notes: "Ask about lead time" });
  const stale = await read();
  assert.equal(stale.enquiry.current, false);
  assert.deepEqual(stale.enquiry.outOfDate, [{ scopeItemId: tilingId, lineKey: "tiles",
    changed: ["supplier", "notes"], quantities: false }]);
  view = await generate();
  assert.equal(enquiryLine(view, "tiles").neededPacks, "10");
  assert.equal(enquiryLine(view, "tiles").notes, "Ask about lead time");
  assert.equal(view.enquiry.groups.find(group => group.lines.some(entry => entry.lineKey === "tiles")).supplier,
    "Fictional Second Merchant");

  await measure(tilingId, "8", "m²");
  view = await generate();
  assert.deepEqual(Object.fromEntries(["neededPacks", "calculatedPacks", "builderPacks", "packsClash"]
    .map(key => [key, enquiryLine(view, "tiles")[key]])), { neededPacks: "8", calculatedPacks: "8", builderPacks: "10", packsClash: true });

  // Reconfirming the same count against the new sum changes the quantity, so the enquiry is out of date.
  await line(tilingId, "tiles", { packsOverride: "10" });
  const reconfirmed = await read();
  assert.equal(reconfirmed.enquiry.current, false);
  assert.deepEqual(reconfirmed.enquiry.outOfDate, [{ scopeItemId: tilingId, lineKey: "tiles",
    changed: ["packs_override"], quantities: true }]);
  view = await generate();
  assert.equal(view.enquiry.version, reconfirmed.enquiry.version + 1);
  assert.deepEqual(Object.fromEntries(["neededPacks", "calculatedPacks", "builderPacks", "packsClash"]
    .map(key => [key, enquiryLine(view, "tiles")[key]])), { neededPacks: "10", calculatedPacks: "8", builderPacks: "10", packsClash: false });
  await line(tilingId, "tiles", { packsOverride: "10" });
  assert.equal((await read()).enquiry.current, true, "the same count against the same sum stays current");

  await line(tilingId, "tiles", { packsOverride: "9" });
  view = await generate();
  assert.equal(enquiryLine(view, "tiles").neededPacks, "9");
  assert.equal(enquiryLine(view, "tiles").packsClash, false);
  await line(tilingId, "tiles", { packsOverride: null, neededBy: "2026-12-08" });
  view = await generate();
  assert.equal(enquiryLine(view, "tiles").neededPacks, "8");
  assert.equal(enquiryLine(view, "tiles").builderPacks, null);
  assert.ok(view.enquiry.groups.some(group => group.neededBy === "2026-12-08"));

  await line(tilingId, "tiles", { suppliedBy: "customer" });
  view = await generate();
  assert.equal(enquiryLine(view, "tiles"), undefined);
  assert.ok(view.enquiry.customerSupplied.some(entry => entry.lineKey === "tiles"));
  await line(tilingId, "tiles", { suppliedBy: "builder" });
  await line(tilingId, "adhesive", { removed: true });
  view = await generate();
  assert.equal(enquiryLine(view, "tiles").neededPacks, "8");
  assert.equal(enquiryLine(view, "adhesive"), undefined);

  const tiles = view.lines.find(entry => entry.lineKey === "tiles");
  const command = { version: "v2-material-line-command.v1", commandId: randomUUID(), scopeItemId: tilingId,
    lineKey: "tiles", expectedVersion: tiles.version, changes: { notes: "Confirm colour batch" } };
  const savedEvents = (await auditEvents("v2_materials.line_saved")).length;
  const [saved, replay] = await Promise.all([materials.saveLine(jobId, command), materials.saveLine(jobId, command)]);
  assert.deepEqual(replay, saved);
  const lineEvents = await auditEvents("v2_materials.line_saved");
  assert.equal(lineEvents.length, savedEvents + 1);
  assert.deepEqual(pick(lineEvents.at(-1).payload.references, ["commandId", "scopeItemId", "lineKey", "lineVersion"]), { commandId: command.commandId, scopeItemId: tilingId,
    lineKey: "tiles", lineVersion: String(saved.version) });
  assert.ok(!JSON.stringify(lineEvents.at(-1)).includes("colour"));
  assert.equal(saved.version, tiles.version + 1);
  await assert.rejects(materials.saveLine(jobId, { ...command, changes: { notes: "Other" } }), { code: "MATERIALS_COMMAND_CONFLICT" });
  await assert.rejects(materials.saveLine(jobId, { ...command, commandId: randomUUID() }), { code: "MATERIALS_VERSION_CONFLICT" });
  for (const changes of [{}, { packsOverride: "0" }, { setAsidePacks: "-1" }, { wastageMultiplier: "0" },
    { neededBy: "2026-02-30" }, { suppliedBy: "merchant" }, { packSize: { quantity: "1.2" } }, { price: 100 }]) {
    await assert.rejects(materials.saveLine(jobId, { ...command, commandId: randomUUID(), changes }),
      { code: "MATERIALS_INVALID_COMMAND" }, JSON.stringify(changes));
  }
  await assert.rejects(materials.saveLine(jobId, { ...command, commandId: randomUUID(), scopeItemId: randomUUID(),
    expectedVersion: 0 }), { code: "NOT_FOUND" });
  await assert.rejects(materials.generate(jobId, { version: "v2-material-enquiry-generate.v1", commandId: randomUUID(),
    expectedVersion: view.enquiry.version - 1 }), { code: "MATERIALS_VERSION_CONFLICT" });
});

test("forced materials policies hide lines and enquiries and reject changes from the second firm", async () => {
  const { owner, tilingId } = await materialsSetup();
  const outsider = await signIn("second-builder");
  const { materialsEnquiry: materials } = createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId });
  await assert.rejects(materials.read(jobId, materialsQuery), { code: "NOT_FOUND" });
  await assert.rejects(materials.saveLine(jobId, { version: "v2-material-line-command.v1", commandId: randomUUID(),
    scopeItemId: tilingId, lineKey: "tiles", expectedVersion: 0, changes: { notes: "x" } }), { code: "NOT_FOUND" });
  await assert.rejects(materials.generate(jobId, { version: "v2-material-enquiry-generate.v1", commandId: randomUUID(),
    expectedVersion: 0 }), { code: "NOT_FOUND" });

  const { context } = await authenticatePracticeSession(runtime, outsider.sessionId);
  const { context: ownerContext } = await authenticatePracticeSession(runtime, owner.sessionId);
  const query = (scope, sql, params) => withTenant(runtime, scope, db => db.$client.query(sql, params));
  const tables = {
    "app.v2_material_line": {
      insert: `INSERT INTO app.v2_material_line (tenant_id, job_id, scope_item_id, line_key, expected_version, command_id,
        changes, actor_membership_id) VALUES ($1,$2,$3,'tiles',999,$4,'{"notes":"x"}',$5)`,
      params: () => [DEMO_TENANT_ID, jobId, tilingId, randomUUID(), owner.membershipId],
      set: "changes = '{\"notes\":\"y\"}'" },
    "app.v2_material_enquiry": {
      insert: `INSERT INTO app.v2_material_enquiry (tenant_id, job_id, version, command_id, basis_digest, basis, content,
        actor_membership_id) VALUES ($1,$2,999,$3,repeat('0', 64),'[]','{}',$4)`,
      params: () => [DEMO_TENANT_ID, jobId, randomUUID(), owner.membershipId],
      set: "content = '{}'" },
    "app.v2_material_enquiry_command": {
      insert: `INSERT INTO app.v2_material_enquiry_command (tenant_id, job_id, command_id, expected_version,
        enquiry_version, actor_membership_id) VALUES ($1,$2,$3,0,1,$4)`,
      params: () => [DEMO_TENANT_ID, jobId, randomUUID(), owner.membershipId],
      set: "expected_version = 5" },
  };
  for (const [table, { insert, params, set }] of Object.entries(tables)) {
    const { rows: [acl] } = await admin.query(`SELECT
      relrowsecurity AND relforcerowsecurity AS forced, relowner::regrole::text AS owner,
      has_table_privilege('jobguard_runtime', oid, 'SELECT') AS can_read,
      has_table_privilege('jobguard_runtime', oid, 'INSERT') AS can_insert,
      has_table_privilege('jobguard_runtime', oid, 'UPDATE,DELETE,TRUNCATE') AS can_mutate,
      has_table_privilege('jobguard_identity', oid, 'SELECT,INSERT,UPDATE,DELETE') AS identity_access,
      has_table_privilege('jobguard_worker', oid, 'SELECT,INSERT,UPDATE,DELETE') AS worker_access,
      has_table_privilege('jobguard_infrastructure', oid, 'SELECT,INSERT,UPDATE,DELETE') AS infra_access
      FROM pg_class WHERE oid = $1::regclass`, [table]);
    assert.deepEqual(acl, { forced: true, owner: "jobguard_migration", can_read: true, can_insert: true, can_mutate: false,
      identity_access: false, worker_access: false, infra_access: false }, table);
    const select = `SELECT * FROM ${table} WHERE (tenant_id, job_id) = ($1, $2)`;
    assert.ok((await query(ownerContext, select, [DEMO_TENANT_ID, jobId])).rowCount > 0, table);
    for (const scope of [outsider.realContext, context]) {
      assert.equal((await query(scope, select, [DEMO_TENANT_ID, jobId])).rowCount, 0, table);
      await assert.rejects(query(scope, insert, params()), { code: "42501", message: /row-level security policy/u }, table);
      await assert.rejects(query(scope, `UPDATE ${table} SET ${set} WHERE job_id = $1`, [jobId]), { code: "42501" }, table);
      await assert.rejects(query(scope, `DELETE FROM ${table} WHERE job_id = $1`, [jobId]), { code: "42501" }, table);
    }
    assert.equal((await runtime.query(select, [DEMO_TENANT_ID, jobId])).rowCount, 0, table);
  }
});

// Audit-chain evidence for the two materials commands (V2-CI2 guard): one event per accepted command,
// exact replays append nothing, and a failed audit append rolls back the command's own writes.

test("audit-chain: packages/db/src/v2-materials-enquiry-repository.ts#MaterialsEnquiryRepository.saveLine", async () => {
  const { owner, materials, tilingId } = await materialsSetup();
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  const lineKey = "audit-chain-sealant";
  const changes = { product: "Fictional silicone sealant", supplier: "Fictional Merchant", neededBy: "2026-12-07" };
  const command = { version: "v2-material-line-command.v1", commandId: randomUUID(), scopeItemId: tilingId, lineKey,
    expectedVersion: 0, changes };
  const before = await auditEvents("v2_materials.line_saved");

  const saved = await materials.saveLine(jobId, command);
  const recorded = await auditEvents("v2_materials.line_saved");
  assert.equal(recorded.length, before.length + 1, "audit-chain: event");
  assert.equal(recorded.at(-1).actorRef, `membership:${owner.membershipId}`);
  assert.deepEqual(pick(recorded.at(-1).payload.references, ["commandId", "scopeItemId", "lineKey", "lineVersion"]),
    { commandId: command.commandId, scopeItemId: tilingId, lineKey, lineVersion: String(saved.version) });
  assert.equal(recorded.at(-1).payload.hashes.changes, createHash("sha256").update(JSON.stringify(
    Object.fromEntries(Object.entries(changes).sort(([a], [b]) => a.localeCompare(b))))).digest("hex"));
  assert.doesNotMatch(JSON.stringify(recorded.at(-1).payload), /silicone sealant/u, "free text stays out of the audit payload");

  // Exact retries, including concurrent ones, return the same receipt and append nothing.
  const replays = await Promise.all([materials.saveLine(jobId, command), materials.saveLine(jobId, command)]);
  assert.deepEqual(replays, [saved, saved]);
  await assert.rejects(materials.saveLine(jobId, { ...command, changes: { notes: "different" } }),
    { code: "MATERIALS_COMMAND_CONFLICT" });
  assert.deepEqual(await auditEvents("v2_materials.line_saved"), recorded, "audit-chain: replay");

  // Fail the audit append after the line insert: the transaction keeps neither.
  const next = { ...command, commandId: randomUUID(), expectedVersion: saved.version, changes: { notes: "Clear finish" } };
  await assert.rejects(new MaterialsEnquiryRepository(failingAuditPool(runtime)).saveLine(context, jobId, owner.sessionId, next),
    { code: "FORCED" });
  const { rows: [{ count }] } = await admin.query(
    "SELECT count(*)::int AS count FROM app.v2_material_line WHERE command_id = $1", [next.commandId]);
  assert.equal(count, 0, "audit-chain: rollback");
  assert.deepEqual(await auditEvents("v2_materials.line_saved"), recorded);
  const view = await materials.read(jobId, materialsQuery);
  assert.equal(view.lines.find(entry => entry.scopeItemId === tilingId && entry.lineKey === lineKey).version, saved.version);

  await materials.saveLine(jobId, next);
  assert.equal((await auditEvents("v2_materials.line_saved")).length, recorded.length + 1);
  await verifyTenantChain(context.tenantId);
});

test("audit-chain: packages/db/src/v2-materials-enquiry-repository.ts#MaterialsEnquiryRepository.generate", async () => {
  const { owner, materials, tilingId, line } = await materialsSetup();
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  // Change an input so the next generate creates a new enquiry version.
  await line(tilingId, "audit-chain-spacers", { product: "Fictional tile spacers", supplier: "Fictional Merchant",
    neededBy: "2026-12-07" });
  const start = await materials.read(jobId, materialsQuery);
  const expectedVersion = start.enquiry?.version ?? 0;
  const command = { version: "v2-material-enquiry-generate.v1", commandId: randomUUID(), expectedVersion };
  const before = await auditEvents("v2_materials.enquiry_generated");

  const generated = await materials.generate(jobId, command);
  const recorded = await auditEvents("v2_materials.enquiry_generated");
  assert.equal(recorded.length, before.length + 1, "audit-chain: event");
  assert.equal(recorded.at(-1).actorRef, `membership:${owner.membershipId}`);
  assert.deepEqual(pick(recorded.at(-1).payload.references, ["commandId", "expectedVersion", "enquiryVersion", "created"]),
    { commandId: command.commandId, expectedVersion: String(expectedVersion),
      enquiryVersion: String(expectedVersion + 1), created: "true" });
  assert.match(recorded.at(-1).payload.hashes.basis, /^[0-9a-f]{64}$/u);
  assert.equal(generated.enquiry.version, expectedVersion + 1);

  // Exact retries return the same enquiry and append nothing.
  const replays = await Promise.all([materials.generate(jobId, command), materials.generate(jobId, command)]);
  for (const replay of replays) assert.deepEqual(replay.enquiry, generated.enquiry);
  assert.deepEqual(await auditEvents("v2_materials.enquiry_generated"), recorded, "audit-chain: replay");

  // Fail the audit append after the enquiry and command inserts: the transaction keeps neither.
  await line(tilingId, "audit-chain-spacers", { notes: "3 mm" });
  const next = { ...command, commandId: randomUUID(), expectedVersion: expectedVersion + 1 };
  await assert.rejects(new MaterialsEnquiryRepository(failingAuditPool(runtime)).generate(context, jobId, owner.sessionId, next),
    { code: "FORCED" });
  const { rows: [kept] } = await admin.query(`SELECT
      (SELECT count(*)::int FROM app.v2_material_enquiry WHERE command_id = $1 OR (job_id = $2 AND version = $3)) AS enquiries,
      (SELECT count(*)::int FROM app.v2_material_enquiry_command WHERE command_id = $1) AS commands`,
  [next.commandId, jobId, expectedVersion + 2]);
  assert.deepEqual(kept, { enquiries: 0, commands: 0 }, "audit-chain: rollback");
  assert.deepEqual(await auditEvents("v2_materials.enquiry_generated"), recorded);
  const stale = await materials.read(jobId, materialsQuery);
  assert.equal(stale.enquiry.version, expectedVersion + 1);
  assert.equal(stale.enquiry.current, false);

  const regenerated = await materials.generate(jobId, next);
  assert.equal(regenerated.enquiry.version, expectedVersion + 2);
  assert.equal((await auditEvents("v2_materials.enquiry_generated")).length, recorded.length + 1);
  await verifyTenantChain(context.tenantId);
});


// V2-E3: stock commands, forecasts vs receipts, audit atomicity and firm boundary.
const stockQuery = { version: "v2-stock-query.v1" };
async function stockSetup() {
  const setup = await materialsSetup();
  const lineKey = "stock-" + randomUUID();
  await setup.measure(setup.tilingId, "6", "m²");
  await setup.line(setup.tilingId, lineKey, { ...tilesLine, packSize: { quantity: "1", unit: "m²" },
    wastageMultiplier: "1", setAsidePacks: "1" });
  const { stock } = createWorkspaceApplication({ pool: runtime, sessionId: setup.owner.sessionId });
  // A forecast names the D3 line version the builder is looking at (1 when the line is unknown).
  const forecast = async (changes = {}) => {
    const key = changes.lineKey ?? lineKey;
    const { lines } = await setup.materials.read(jobId, materialsQuery);
    const shown = lines.find(item => item.scopeItemId === setup.tilingId && item.lineKey === key);
    return { version: "v2-stock-command.v1", action: "add_forecast", commandId: randomUUID(),
      deliveryId: randomUUID(), scopeItemId: setup.tilingId, lineKey, expectedVersion: 0,
      supplier: "Fictional Stock Merchant", packsExpected: "5", forecastDate: "2026-12-07",
      materialLineVersion: shown?.version ?? 1, ...changes };
  };
  return { ...setup, stock, lineKey, forecast };
}
const stockEvents = async commandId => (await admin.query(`SELECT version,actor_ref AS "actorRef",event_type AS "eventType",payload
  FROM app.audit_event WHERE subject_type='job' AND subject_ref=$1 AND payload->'references'->>'commandId'=$2`,
[jobId, commandId])).rows;

async function stockAuditProof(stock, command, owner, expectedType) {
  const saved = await stock.execute(jobId, command);
  const [event] = await stockEvents(command.commandId);
  assert.equal((await stockEvents(command.commandId)).length, 1);
  assert.equal(event.actorRef, `membership:${owner.membershipId}`);
  assert.equal(event.eventType, expectedType);
  assert.equal("version" in event.payload.references, false);
  assert.equal(event.payload.references.commandId, command.commandId);
  assert.equal(event.payload.references.deliveryId, command.deliveryId);
  assert.equal(event.payload.references.deliveryVersion, String(saved.version));
  assert.doesNotMatch(JSON.stringify(event.payload), /Fictional Stock Merchant|packsExpected|forecastDate|hidden|financial/u);
  assert.deepEqual(await stock.execute(jobId, command), saved);
  assert.deepEqual(await Promise.all([stock.execute(jobId, command), stock.execute(jobId, command)]), [saved, saved]);
  assert.equal((await stockEvents(command.commandId)).length, 1, "exact replays append nothing");
  return saved;
}

test("V2-E3 forecasts and confirmed dates add no stock; three of five received plus one set aside gives four of six", async () => {
  const { stock, owner, lineKey, forecast } = await stockSetup();
  const effects = await effectCounts();
  const add = await forecast();
  const added = await stockAuditProof(stock, add, owner, "v2.stock.forecast_added");
  assert.equal(added.status, "forecast");
  assert.equal(added.packsReceived, "0");
  const position = async () => (await stock.read(jobId, stockQuery)).lines.find(line => line.lineKey === lineKey);
  assert.deepEqual(pick(await position(), ["availablePacks", "requiredPacks", "shortPacks"]), {
    availablePacks: "1", requiredPacks: "6", shortPacks: "5" });
  const confirm = { version: add.version, action: "confirm_date", commandId: randomUUID(), deliveryId: add.deliveryId,
    expectedVersion: 1, confirmedDate: "2026-12-08" };
  const dated = await stockAuditProof(stock, confirm, owner, "v2.stock.date_confirmed");
  assert.equal(dated.status, "date_confirmed");
  assert.equal(dated.confirmedDate, "2026-12-08");
  assert.equal((await position()).availablePacks, "1");
  const receive = { version: add.version, action: "record_receipt", commandId: randomUUID(), deliveryId: add.deliveryId,
    expectedVersion: 2, packsReceived: "3" };
  const received = await stockAuditProof(stock, receive, owner, "v2.stock.receipt_recorded");
  assert.equal(received.packsReceived, "3");
  assert.equal(received.receivedByMembershipId, owner.membershipId);
  assert.ok(received.receivedAt instanceof Date);
  assert.deepEqual(pick(await position(), ["receivedPacks", "availablePacks", "requiredPacks", "shortPacks"]), {
    receivedPacks: "3", availablePacks: "4", requiredPacks: "6", shortPacks: "2" });
  // Read API is the same application path; reload and a fresh application retain the persisted quantities.
  const path = `/api/jobs/${jobId}/stock`;
  const httpRead = await json(await request(path, { cookies: owner.cookies }));
  assert.deepEqual(await json(await request(path, { cookies: owner.cookies })), httpRead);
  assert.deepEqual(httpRead.lines.find(line => line.lineKey === lineKey), await position());
  assert.deepEqual((await createWorkspaceApplication({ pool: runtime, sessionId: owner.sessionId }).stock.read(jobId, stockQuery)),
    await stock.read(jobId, stockQuery));
  const rest = { ...receive, commandId: randomUUID(), expectedVersion: 3, packsReceived: "2" };
  await json(await request(path, { cookies: owner.cookies, csrf: owner.csrfToken, body: rest }));
  assert.deepEqual(pick(await position(), ["availablePacks", "shortPacks"]), { availablePacks: "6", shortPacks: "0" });
  // Even after subsequent receipts, replay returns the exact earlier partial receipt.
  assert.deepEqual(await stock.execute(jobId, receive), received);
  const other = await forecast({ supplier: "Fictional Second Merchant", packsExpected: "2" });
  await stock.execute(jobId, other);
  assert.equal((await position()).availablePacks, "6", "another forecast does not inflate stock");
  await stock.execute(jobId, { ...receive, commandId: randomUUID(), deliveryId: other.deliveryId, expectedVersion: 1, packsReceived: "1" });
  assert.equal((await position()).availablePacks, "7", "actual receipts from two suppliers sum once");
  assert.deepEqual(await effectCounts(), effects, "no orders, messages, schedules or money effects");
  await verifyTenantChain(DEMO_TENANT_ID);
});

test("V2-E3 refuses stale, changed replay, over-receipt and invalid transitions; races have one winner", async () => {
  const { stock, owner, forecast } = await stockSetup();
  const add = await forecast();
  await stock.execute(jobId, add);
  await assert.rejects(stock.execute(jobId, { ...add, supplier: "Another" }), { code: "STOCK_COMMAND_CONFLICT" });
  await assert.rejects(stock.execute(jobId, { ...add, commandId: randomUUID() }), { code: "STOCK_VERSION_CONFLICT" });
  await assert.rejects(stock.execute(jobId, { ...add, commandId: randomUUID(), expectedVersion: 1 }), { code: "STOCK_INVALID_TRANSITION" });
  const receipt = { version: add.version, action: "record_receipt", commandId: randomUUID(), deliveryId: add.deliveryId,
    expectedVersion: 1, packsReceived: "3" };
  const race = await Promise.allSettled([stock.execute(jobId, receipt), stock.execute(jobId, { ...receipt, commandId: randomUUID() })]);
  assert.equal(race.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(race.find(result => result.status === "rejected").reason.code, "STOCK_VERSION_CONFLICT");
  const over = { ...receipt, commandId: randomUUID(), expectedVersion: 2, packsReceived: "3" };
  await assert.rejects(stock.execute(jobId, over), { code: "STOCK_RECEIPT_EXCEEDS_EXPECTED" });
  assert.equal((await stockEvents(over.commandId)).length, 0);
  await assert.rejects(stock.execute(jobId, { version: add.version, action: "confirm_date", commandId: randomUUID(),
    deliveryId: add.deliveryId, expectedVersion: 2, confirmedDate: "2026-12-08" }), { code: "STOCK_INVALID_TRANSITION" });
  await assert.rejects(stock.execute(jobId, await forecast({ lineKey: "not-a-material-line" })), { code: "NOT_FOUND" });
  const anonymous = createWorkspaceApplication({ pool: runtime }).stock;
  await assert.rejects(anonymous.read(jobId, stockQuery), { code: "UNAUTHENTICATED" });
  await assert.rejects(anonymous.execute(jobId, await forecast()), { code: "UNAUTHENTICATED" });
  await assert.rejects(stock.read(jobId, { version: "wrong-query" }), { code: "STOCK_INVALID_QUERY" });

  await assert.rejects(stock.execute(jobId, { ...receipt, commandId: randomUUID(), expectedVersion: 2, packsReceived: "0" }),
    { code: "STOCK_INVALID_COMMAND" });
  await json(await request(`/api/jobs/${jobId}/stock`, { cookies: owner.cookies, csrf: owner.csrfToken, body: over }), 400);
  assert.equal((await request(`/api/jobs/${jobId}/stock`)).status, 401);
});

test("V2-E3 each command rolls its inserted delivery back if audit append fails", async () => {
  const { stock, owner, forecast } = await stockSetup();
  const failing = {
    async connect() {
      const client = await runtime.connect();
      const query = client.query.bind(client);
      client.query = (sql, ...rest) => typeof sql === "string" && sql.includes("app.append_audit(")
        ? Promise.reject(Object.assign(new Error("forced E3 audit failure"), { code: "FORCED" })) : query(sql, ...rest);
      const release = client.release.bind(client);
      client.release = (...args) => { client.query = query; return release(...args); };
      return client;
    },
  };
  const add = await forecast();
  const commands = [add,
    { version: add.version, action: "confirm_date", commandId: randomUUID(), deliveryId: add.deliveryId,
      expectedVersion: 1, confirmedDate: "2026-12-08" },
    { version: add.version, action: "record_receipt", commandId: randomUUID(), deliveryId: add.deliveryId,
      expectedVersion: 2, packsReceived: "3" }];
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  const { StockRepository } = await import("../../packages/db/dist/index.js");
  // Bypass the access facade only for fault injection; authority is still checked by the repository transaction.
  const brokenRepository = new StockRepository(failing);
  for (const command of commands) {
    await assert.rejects(brokenRepository.execute(context, jobId, owner.sessionId, command), { code: "FORCED" });
    assert.equal((await admin.query("SELECT 1 FROM app.v2_stock_delivery WHERE command_id=$1", [command.commandId])).rowCount, 0);
    assert.equal((await stockEvents(command.commandId)).length, 0, "row and audit roll back together");
    await stock.execute(jobId, command);
    assert.equal((await stockEvents(command.commandId)).length, 1);
  }
  await verifyTenantChain(context.tenantId);
});

test("V2-E3 FORCE RLS and runtime privileges deny second-firm select, insert, update and delete", async () => {
  const { stock, owner, forecast } = await stockSetup();
  const add = await forecast();
  await stock.execute(jobId, add);
  const outsider = await signIn("second-builder");
  const other = createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId }).stock;
  await assert.rejects(other.read(jobId, stockQuery), { code: "NOT_FOUND" });
  await assert.rejects(other.execute(jobId, await forecast()), { code: "NOT_FOUND" });
  await json(await request(`/api/jobs/${jobId}/stock`, { cookies: outsider.cookies }), 404);
  await json(await request(`/api/jobs/${jobId}/stock`, { cookies: outsider.cookies, csrf: outsider.csrfToken, body: await forecast() }), 404);
  const { rows: [acl] } = await admin.query(`SELECT relrowsecurity AND relforcerowsecurity AS forced,
    relowner::regrole::text AS owner, has_table_privilege('jobguard_runtime',oid,'SELECT') AS can_read,
    has_table_privilege('jobguard_runtime',oid,'INSERT') AS can_insert,
    has_table_privilege('jobguard_runtime',oid,'UPDATE,DELETE,TRUNCATE') AS can_mutate,
    has_table_privilege('jobguard_identity',oid,'SELECT,INSERT,UPDATE,DELETE') AS identity_access,
    has_table_privilege('jobguard_worker',oid,'SELECT,INSERT,UPDATE,DELETE') AS worker_access,
    has_table_privilege('jobguard_infrastructure',oid,'SELECT,INSERT,UPDATE,DELETE') AS infra_access
    FROM pg_class WHERE oid='app.v2_stock_delivery'::regclass`);
  assert.deepEqual(acl, { forced: true, owner: "jobguard_migration", can_read: true, can_insert: true, can_mutate: false,
    identity_access: false, worker_access: false, infra_access: false });
  const { context } = await authenticatePracticeSession(runtime, outsider.sessionId);
  const { context: own } = await authenticatePracticeSession(runtime, owner.sessionId);
  const { StockRepository } = await import("../../packages/db/dist/index.js");
  await assert.rejects(new StockRepository(runtime).execute(own, jobId, outsider.sessionId, await forecast()),
    { code: "STOCK_EDITOR_REQUIRED" });
  const query = (scope, sql, params) => withTenant(runtime, scope, db => db.$client.query(sql, params));
  const select = "SELECT * FROM app.v2_stock_delivery WHERE (tenant_id,job_id)=($1,$2)";
  assert.ok((await query(own, select, [DEMO_TENANT_ID, jobId])).rowCount > 0);
  const row = (await admin.query("SELECT * FROM app.v2_stock_delivery WHERE command_id=$1", [add.commandId])).rows[0];
  const fields = Object.keys(row);
  const insert = `INSERT INTO app.v2_stock_delivery (${fields.join(',')}) VALUES (${fields.map((_, index) => '$' + (index + 1)).join(',')})`;
  const params = fields.map(field => field === "delivery_id" || field === "command_id" ? randomUUID() : row[field]);
  for (const scope of [outsider.realContext, context]) {
    assert.equal((await query(scope, select, [DEMO_TENANT_ID, jobId])).rowCount, 0);
    await assert.rejects(query(scope, insert, params), { code: "42501", message: /row-level security policy/u });
    await assert.rejects(query(scope, "UPDATE app.v2_stock_delivery SET packs_received=1 WHERE job_id=$1", [jobId]), { code: "42501" });
    await assert.rejects(query(scope, "DELETE FROM app.v2_stock_delivery WHERE job_id=$1", [jobId]), { code: "42501" });
  }
  await assert.rejects(query(own, "UPDATE app.v2_stock_delivery SET supplier='Changed' WHERE job_id=$1", [jobId]), { code: "42501" });
  await assert.rejects(query(own, "DELETE FROM app.v2_stock_delivery WHERE job_id=$1", [jobId]), { code: "42501" });
  assert.equal((await runtime.query(select, [DEMO_TENANT_ID, jobId])).rowCount, 0);
});

test("V2-E3 retains actual receipts through note edits, never counts delivered tiles as replacement flooring, and refuses forecasts made against a replaced product or pack", async () => {
  const { stock, owner, line, tilingId, lineKey, forecast } = await stockSetup();
  await line(tilingId, lineKey, { setAsidePacks: "0" });
  const add = await forecast();
  await stock.execute(jobId, add);
  await stock.execute(jobId, { version: add.version, action: "record_receipt",
    commandId: randomUUID(), deliveryId: add.deliveryId, expectedVersion: 1, packsReceived: "4" });
  const read = () => stock.read(jobId, stockQuery);
  const position = view => view.lines.find(item => item.scopeItemId === tilingId && item.lineKey === lineKey);
  await line(tilingId, lineKey, { notes: "Fictional rear entrance" });
  assert.deepEqual(pick(position(await read()), ["receivedPacks", "availablePacks", "shortPacks"]), {
    receivedPacks: "4", availablePacks: "4", shortPacks: "2" });
  await line(tilingId, lineKey, { packSize: { quantity: "1.00", unit: "m²" }, supplier: "Fictional yard" });
  assert.equal(position(await read()).availablePacks, "4", "equivalent packs still count");
  await line(tilingId, lineKey, { setAsidePacks: "2" });
  assert.equal(position(await read()).availablePacks, "6");
  const tileView = await forecast();
  await line(tilingId, lineKey, { product: "Fictional engineered oak flooring", setAsidePacks: "2" });
  // A screen still showing tiles cannot forecast against the oak line that replaced them.
  await assert.rejects(stock.execute(jobId, tileView), { code: "STOCK_VERSION_CONFLICT" });
  assert.equal((await stockEvents(tileView.commandId)).length, 0);
  const after = await read();
  assert.equal(after.deliveries.some(item => item.deliveryId === tileView.deliveryId), false);
  assert.equal(after.deliveries.find(item => item.deliveryId === add.deliveryId).packsReceived, "4");
  assert.deepEqual(pick(position(after), ["product", "receivedPacks", "availablePacks", "shortPacks"]), {
    product: "Fictional engineered oak flooring", receivedPacks: "0", availablePacks: "0", shortPacks: "6" });
  await line(tilingId, lineKey, { product: "Fictional engineered oak flooring", notes: "Fictional note", setAsidePacks: "2" });
  assert.equal(position(await read()).setAsidePacks, "0", "a full-form echo cannot reclaim tile stock");
  await line(tilingId, lineKey, { setAsidePacks: "2" });
  assert.equal(position(await read()).availablePacks, "2", "explicit fresh confirmation for oak");
  const oak = await forecast();
  await stock.execute(jobId, oak);
  await stock.execute(jobId, { version: oak.version, action: "record_receipt", commandId: randomUUID(),
    deliveryId: oak.deliveryId, expectedVersion: 1, packsReceived: "3" });
  assert.equal(position(await read()).availablePacks, "5", "only the oak receipt and confirmed oak packs count");
  const onePackView = await forecast();
  await line(tilingId, lineKey, { packSize: { quantity: "2", unit: "m²" } });
  await assert.rejects(stock.execute(jobId, onePackView), { code: "STOCK_VERSION_CONFLICT" }, "a replaced pack size refuses a stale forecast");
  assert.equal((await stockEvents(onePackView.commandId)).length, 0);
  const newPack = await read();
  assert.equal(newPack.deliveries.some(item => item.deliveryId === onePackView.deliveryId), false);
  assert.equal(newPack.deliveries.find(item => item.deliveryId === oak.deliveryId).packsReceived, "3");
  assert.deepEqual(pick(position(newPack), ["setAsidePacks", "receivedPacks", "requiredPacks", "shortPacks"]), {
    setAsidePacks: "0", receivedPacks: "0", requiredPacks: "3", shortPacks: "3" });
  const reloaded = await json(await request(`/api/jobs/${jobId}/stock`, { cookies: owner.cookies }));
  assert.deepEqual(position(reloaded), position(newPack));
});

test("V2-E3 counts the declared set-aside after completing an initially partial material line", async () => {
  const { stock, line, tilingId } = await stockSetup();
  const key = "partial-" + randomUUID();
  const position = async () => (await stock.read(jobId, stockQuery)).lines.find(item => item.lineKey === key);
  await line(tilingId, key, { product: "Fictional tile", setAsidePacks: "4", wastageMultiplier: "1" });
  assert.equal((await position()).requiredPacks, null);
  await line(tilingId, key, { packSize: { quantity: "1", unit: "m²" } });
  assert.deepEqual(pick(await position(), ["setAsidePacks", "receivedPacks", "availablePacks", "shortPacks"]), {
    setAsidePacks: "4", receivedPacks: "0", availablePacks: "4", shortPacks: "2" });
});

test("V2-E3 retains early receipts through first completion but never across a partial substitution", async () => {
  const { stock, line, tilingId, forecast } = await stockSetup();
  const lineKey = "early-receipt-" + randomUUID();
  const edit = changes => line(tilingId, lineKey, changes);
  async function receive(count) {
    const add = await forecast({ lineKey, packsExpected: count });
    await stock.execute(jobId, add);
    await stock.execute(jobId, { version: add.version, action: "record_receipt", commandId: randomUUID(),
      deliveryId: add.deliveryId, expectedVersion: 1, packsReceived: count });
    return add.deliveryId;
  }
  const read = () => stock.read(jobId, stockQuery);
  const position = async () => (await read()).lines.find(item => item.lineKey === lineKey);
  await edit({ notes: "Awaiting product" });
  const unknown = await receive("1");
  await edit({ product: "Fictional tile", wastageMultiplier: "1", setAsidePacks: "0" });
  const tiles = await receive("4");
  assert.equal((await position()).receivedPacks, "0");
  const packSize = { quantity: "1", unit: "m²" };
  await edit({ packSize });
  assert.equal((await position()).receivedPacks, "4", "only the named tile receipt counts after completion");
  await edit({ packSize: null });
  const provisional = await receive("2");
  await edit({ product: "Fictional oak" });
  const oak = await receive("3");
  await edit({ packSize });
  const final = await read();
  assert.equal(final.lines.find(item => item.lineKey === lineKey).receivedPacks, "3");
  for (const [id, count] of [[unknown, "1"], [tiles, "4"], [provisional, "2"], [oak, "3"]]) {
    assert.equal(final.deliveries.find(item => item.deliveryId === id).packsReceived, count);
  }
});

// Q115 D5B-M: the Materials screen's own route shows D3's lines with E3's one stock position (#925 + #946).
test("D5B-M Materials screen: D3 lines with E3 stock, a replaced product clears set-aside, an explicit reconfirm counts, second firm refused", async () => {
  const { stock, owner, lineKey, tilingId, forecast } = await stockSetup();
  const path = `/api/v2-backend/jobs/${jobId}/materials`;
  const stockKeys = ["setAsidePacks", "receivedPacks", "availablePacks", "requiredPacks", "shortPacks"];
  const shown = async () => {
    const view = await json(await request(path, { cookies: owner.cookies }));
    const mine = item => item.scopeItemId === tilingId && item.lineKey === lineKey;
    return { view, line: view.lines.find(mine), position: view.stock.find(mine) };
  };
  const e3 = async () => pick((await stock.read(jobId, stockQuery)).lines.find(item => item.lineKey === lineKey), stockKeys);
  let { view, line, position } = await shown();
  assert.ok(view.scope.some(item => item.scopeItemId === tilingId), "the picker offers the job's scope");
  assert.equal(line.product, tilesLine.product);
  assert.deepEqual(pick(position, stockKeys), await e3(), "the screen shows E3's position, not its own sum");
  assert.deepEqual(pick(position, ["setAsidePacks", "availablePacks", "requiredPacks", "shortPacks"]),
    { setAsidePacks: "1", availablePacks: "1", requiredPacks: "6", shortPacks: "5" });
  assert.doesNotMatch(JSON.stringify(view.stock), /Fictional Stock Merchant|deliveryId/u, "no delivery or supplier detail");
  const add = await forecast();
  await stock.execute(jobId, add);
  await stock.execute(jobId, { version: add.version, action: "record_receipt", commandId: randomUUID(),
    deliveryId: add.deliveryId, expectedVersion: 1, packsReceived: "2" });
  ({ position } = await shown());
  assert.deepEqual(pick(position, ["receivedPacks", "availablePacks", "shortPacks"]), { receivedPacks: "2", availablePacks: "3", shortPacks: "3" });
  const save = async (changes, who = owner, status = 200) => {
    const current = (await shown()).line;
    return json(await request(path, { cookies: who.cookies, csrf: who.csrfToken, body: { version: "v2-material-line-command.v1",
      commandId: randomUUID(), scopeItemId: tilingId, lineKey, expectedVersion: current.version, changes } }), status);
  };
  // #946: changing the product sends set-aside 0 with it; the old product's stock and receipts never carry over.
  await save({ product: "Fictional replacement tile", setAsidePacks: "0" });
  ({ line, position } = await shown());
  assert.equal(line.product, "Fictional replacement tile");
  assert.deepEqual(pick(position, stockKeys), await e3());
  assert.deepEqual(pick(position, ["setAsidePacks", "receivedPacks", "availablePacks"]), { setAsidePacks: "0", receivedPacks: "0", availablePacks: "0" });
  assert.equal(line.calculation.status === "calculated" ? line.calculation.setAsidePacksUsed : "0", "0", "D3 agrees nothing is set aside");
  // The builder's explicit stock-only confirmation is the only way packs count again.
  await save({ setAsidePacks: "2" });
  ({ position } = await shown());
  assert.deepEqual(pick(position, ["setAsidePacks", "availablePacks", "shortPacks"]), { setAsidePacks: "2", availablePacks: "2", shortPacks: "4" });
  assert.deepEqual(pick(position, stockKeys), await e3());
  // Second firm and no session: refused, no-store, nothing about the line; a second-firm save changes nothing.
  const outsider = await signIn("second-builder");
  for (const [name, cookies] of [["second firm", outsider.cookies], ["no session", undefined], ["invalid session", `jg_session=${randomUUID()}`]]) {
    const response = await request(path, { cookies });
    assert.ok([401, 403, 404].includes(response.status), `${name}: ${response.status}`);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/u, name);
    assert.doesNotMatch(await response.text(), /Fictional|setAsidePacks|availablePacks|lines/u, name);
  }
  const before = (await shown()).line;
  const refused = await request(path, { cookies: outsider.cookies, csrf: outsider.csrfToken, body: {
    version: "v2-material-line-command.v1", commandId: randomUUID(), scopeItemId: tilingId, lineKey,
    expectedVersion: before.version, changes: { setAsidePacks: "9" } } });
  assert.ok([401, 403, 404].includes(refused.status), `second-firm save: ${refused.status}`);
  assert.deepEqual((await shown()).line, before);
});

test("a copy of a generate command that loses the receipt race to an unchanged-input copy leaves no extra enquiry", async () => {
  const { owner, materials, tilingId, line, generate } = await materialsSetup();
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  await generate();
  const { enquiry: current } = await materials.read(jobId, materialsQuery);
  assert.equal(current.current, true);
  const command = { version: "v2-material-enquiry-generate.v1", commandId: randomUUID(), expectedVersion: current.version };

  // Copy A records its receipt for the current enquiry, then pauses before its audit append and commit.
  let paused, resume;
  const reachedAudit = new Promise(resolve => { paused = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  const pausing = {
    async connect() {
      const client = await runtime.connect();
      const query = client.query.bind(client);
      client.query = async (sql, ...rest) => {
        if (typeof sql === "string" && sql.includes("app.append_audit(")) { paused(); await gate; }
        return query(sql, ...rest);
      };
      const release = client.release.bind(client);
      client.release = (...args) => { client.query = query; return release(...args); };
      return client;
    },
  };
  const first = new MaterialsEnquiryRepository(pausing).generate(context, jobId, owner.sessionId, command);
  await reachedAudit;

  // The inputs change, and copy B creates a new version before waiting on A's receipt.
  await line(tilingId, "audit-chain-spacers", { notes: "2 mm" });
  const events = (await auditEvents("v2_materials.enquiry_generated")).length;
  const second = materials.generate(jobId, command);
  for (let waited = 0; ; waited += 25) {
    const { rowCount } = await admin.query(`SELECT 1 FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND query LIKE '%v2_material_enquiry_command%'`);
    if (rowCount) break;
    assert.ok(waited < 10000, "copy B waits on copy A's receipt");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  resume();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.enquiry.version, current.version);
  assert.equal(a.enquiry.current, true);
  assert.deepEqual([b.enquiry.version, b.enquiry.commandId, b.enquiry.generatedAt],
    [a.enquiry.version, a.enquiry.commandId, a.enquiry.generatedAt], "both copies share the first copy's outcome");
  assert.equal(b.enquiry.current, false, "the second copy reports that the shared enquiry is now out of date");

  const { rows: [{ latest }] } = await admin.query(
    "SELECT max(version)::int AS latest FROM app.v2_material_enquiry WHERE job_id = $1", [jobId]);
  assert.equal(latest, current.version, "the losing copy's new version rolled back");
  assert.equal((await auditEvents("v2_materials.enquiry_generated")).length, events + 1);
  const after = await materials.read(jobId, materialsQuery);
  assert.equal(after.enquiry.version, current.version);
  assert.equal(after.enquiry.current, false);
  await verifyTenantChain(context.tenantId);
});

// V2-C3C (Q28, migration 2027): firm-owned crew records and assigneeRef on work-plan-edit.v1.
const crewTable = "app.v2_crew_contact";
const crewCommand = (changes = {}) => ({ version: "crew-contact.v1", commandId: randomUUID(), crewId: randomUUID(),
  expectedRevision: 0, displayName: "Sam Fictional", trade: "tiler", phone: "07700 900123",
  email: "sam@crew.jobguard-v2.invalid", ...changes });
const crewApp = sessionId => createWorkspaceApplication({ pool: runtime, sessionId }).crewContacts;
const crewEvents = async crewId => (await admin.query(`SELECT tenant_id, actor_ref, event_type, payload FROM app.audit_event
  WHERE subject_type = 'crew_contact' AND subject_ref = $1 ORDER BY sequence`, [crewId])).rows;
const assignedEvents = async jobRef => (await admin.query(`SELECT payload FROM app.audit_event
  WHERE subject_type = 'job' AND subject_ref = $1 AND event_type = 'v2.work_plan.task_assigned' ORDER BY sequence`, [jobRef])).rows;

test("C3C: crew records are forced to their own firm in the shared practice tenant and the second firm's real tenant", async () => {
  const owner = await signIn("builder");
  const outsider = await signIn("second-builder");
  const mine = await crewApp(owner.sessionId).record(crewCommand());
  const { rows: [acl] } = await admin.query(`SELECT
    relrowsecurity AND relforcerowsecurity AS forced, relowner::regrole::text AS owner,
    has_table_privilege('jobguard_runtime',oid,'SELECT') AS can_read,
    has_table_privilege('jobguard_runtime',oid,'INSERT') AS can_insert,
    has_table_privilege('jobguard_runtime',oid,'UPDATE,DELETE,TRUNCATE') AS can_mutate,
    has_table_privilege('jobguard_identity',oid,'SELECT,INSERT,UPDATE,DELETE') AS identity_access,
    has_table_privilege('jobguard_worker',oid,'SELECT,INSERT,UPDATE,DELETE') AS worker_access,
    has_table_privilege('jobguard_infrastructure',oid,'SELECT,INSERT,UPDATE,DELETE') AS infra_access
    FROM pg_class WHERE oid=$1::regclass`, [crewTable]);
  assert.deepEqual(acl, { forced: true, owner: "jobguard_migration", can_read: true, can_insert: true, can_mutate: false,
    identity_access: false, worker_access: false, infra_access: false });

  const { context: shared } = await authenticatePracticeSession(runtime, outsider.sessionId);
  assert.equal(shared.tenantId, DEMO_TENANT_ID, "both firms' practice sessions share one backing tenant");
  const { rows: [row] } = await admin.query(`SELECT tenant_id, firm_key FROM ${crewTable} WHERE crew_id = $1`, [mine.crewId]);
  assert.equal(row.tenant_id, DEMO_TENANT_ID);
  assert.ok(!(await crewApp(outsider.sessionId).list({ version: "crew-contact-query.v1" }))
    .some(contact => contact.crewId === mine.crewId));
  for (const scope of [shared, outsider.realContext]) {
    const query = (sql, params) => withTenant(runtime, scope, db => db.$client.query(sql, params));
    assert.equal((await query(`SELECT * FROM ${crewTable} WHERE crew_id = $1`, [mine.crewId])).rowCount, 0);
    assert.equal((await query(`SELECT * FROM ${crewTable}`)).rows.filter(r => r.firm_key === row.firm_key).length, 0);
    await assert.rejects(query(`INSERT INTO ${crewTable} (tenant_id, firm_key, crew_id, revision, command_id, display_name,
      trade, phone, actor_membership_id) VALUES ($1, $2, $3, 1, $4, 'Copy', 'tiler', '07700900124', $5)`,
    [row.tenant_id, row.firm_key, randomUUID(), randomUUID(), mine.actorMembershipId]),
    { code: "42501", message: /row-level security policy/u });
    await assert.rejects(query(`UPDATE ${crewTable} SET trade = 'x' WHERE crew_id = $1`, [mine.crewId]), { code: "42501" });
    await assert.rejects(query(`DELETE FROM ${crewTable} WHERE crew_id = $1`, [mine.crewId]), { code: "42501" });
  }
  // Nor can a raw insert give another firm's crewId a later revision: it must name a predecessor in its own firm.
  for (const previous of [null, 1]) {
    await assert.rejects(withTenant(runtime, shared, async db => {
      const { rows: [{ key }] } = await db.$client.query("SELECT app.current_firm_profile_key() AS key");
      return db.$client.query(`INSERT INTO ${crewTable} (tenant_id, firm_key, crew_id, revision, previous_revision, command_id,
        display_name, trade, phone, actor_membership_id) VALUES ($1, $2, $3, 2, $4, $5, 'Copy', 'tiler', '07700900124', $6)`,
      [DEMO_TENANT_ID, key, mine.crewId, previous, randomUUID(), mine.actorMembershipId]);
    }), { code: previous === null ? "23514" : "23503" });
  }
  // The second firm cannot take over the crewId either: it is refused as stale, never revealed.
  await assert.rejects(crewApp(outsider.sessionId).record(crewCommand({ crewId: mine.crewId })),
    { code: "CREW_CONTACT_VERSION_CONFLICT" });
  await assert.rejects(crewApp(outsider.sessionId).record(crewCommand({ crewId: mine.crewId, expectedRevision: 1 })),
    { code: "CREW_CONTACT_VERSION_CONFLICT" });
  // The owner's own firm context sees its row; the runtime cannot change it.
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  const own = (sql, params) => withTenant(runtime, context, db => db.$client.query(sql, params));
  assert.equal((await own(`SELECT * FROM ${crewTable} WHERE crew_id = $1`, [mine.crewId])).rowCount, 1);
  await assert.rejects(own(`UPDATE ${crewTable} SET trade = 'x' WHERE crew_id = $1`, [mine.crewId]), { code: "42501" });
  await assert.rejects(own(`DELETE FROM ${crewTable} WHERE crew_id = $1`, [mine.crewId]), { code: "42501" });
});

test("C3C: contacts hold practice data only, and a correction is a new revision", async () => {
  const owner = await signIn("builder");
  const crew = crewApp(owner.sessionId);
  for (const bad of [{ phone: "07911 123456" }, { phone: "020 7946 1234" }, { email: "sam@example.com" }, { displayName: " " }]) {
    await assert.rejects(crew.record(crewCommand(bad)), { code: "CREW_CONTACT_INVALID" });
  }
  const first = await crew.record(crewCommand({ email: null }));
  // The database refuses real-looking contact data even when the app check is bypassed.
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  const { rows: [{ firm_key: firmKey }] } = await admin.query(`SELECT firm_key FROM ${crewTable} WHERE crew_id = $1`, [first.crewId]);
  for (const [phone, email] of [["07911123456", null], ["07700900125", "sam@example.com"]]) {
    await assert.rejects(withTenant(runtime, context, db => db.$client.query(`INSERT INTO ${crewTable}
      (tenant_id, firm_key, crew_id, revision, command_id, display_name, trade, phone, email, actor_membership_id)
      VALUES ($1, $2, $3, 1, $4, 'Raw', 'tiler', $5, $6, $7)`,
    [DEMO_TENANT_ID, firmKey, randomUUID(), randomUUID(), phone, email, first.actorMembershipId])), { code: "23514" });
  }
  const correction = await crew.record(crewCommand({ crewId: first.crewId, expectedRevision: 1, phone: "01632 960001" }));
  assert.equal(correction.revision, 2);
  assert.equal(correction.phone, "01632960001");
  const { rows } = await admin.query(`SELECT revision, previous_revision, phone FROM ${crewTable} WHERE crew_id = $1
    ORDER BY revision`, [first.crewId]);
  assert.deepEqual(rows, [{ revision: 1, previous_revision: null, phone: "07700900123" },
    { revision: 2, previous_revision: 1, phone: "01632960001" }], "the first revision is kept unchanged");
  const listed = (await crew.list({ version: "crew-contact-query.v1" })).filter(contact => contact.crewId === first.crewId);
  assert.deepEqual(listed.map(contact => contact.revision), [2]);
  await assert.rejects(crew.record(crewCommand({ crewId: first.crewId, expectedRevision: 1 })),
    { code: "CREW_CONTACT_VERSION_CONFLICT" });
});

test("audit-chain: packages/db/src/v2-crew-contact-repository.ts#CrewContactRepository.record", async () => {
  const owner = await signIn("builder");
  const crew = crewApp(owner.sessionId);
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  const command = crewCommand();
  const contact = await crew.record(command);
  const [event, ...extra] = await crewEvents(command.crewId);
  assert.equal(extra.length, 0, "audit-chain: event");
  assert.equal(event.event_type, "v2.crew_contact.recorded");
  assert.equal(event.tenant_id, DEMO_TENANT_ID);
  assert.equal(event.actor_ref, `membership:${contact.actorMembershipId}`);
  assert.deepEqual(event.payload.references, { ...event.payload.references, commandId: command.commandId, crewId: command.crewId,
    expectedRevision: "0", revision: "1" });
  assert.match(event.payload.hashes.contact, /^[a-f0-9]{64}$/u);
  assert.doesNotMatch(JSON.stringify(event.payload), /Sam|07700|900123|invalid|tiler/u, "no contact data in the payload");

  assert.deepEqual(await crew.record(command), contact);
  await Promise.all([crew.record(command), crew.record(command)]);
  assert.equal((await crewEvents(command.crewId)).length, 1, "audit-chain: replay");
  await assert.rejects(crew.record({ ...command, displayName: "Someone else" }), { code: "CREW_CONTACT_COMMAND_CONFLICT" });

  const next = crewCommand({ crewId: command.crewId, expectedRevision: 1, trade: "plasterer" });
  await assert.rejects(new CrewContactRepository(failingAuditPool(runtime)).record(context, owner.sessionId, next),
    { code: "FORCED" });
  const { rows: [{ count }] } = await admin.query(`SELECT count(*)::int AS count FROM ${crewTable} WHERE command_id = $1`,
    [next.commandId]);
  assert.equal(count, 0, "audit-chain: rollback");
  assert.equal((await crewEvents(command.crewId)).length, 1, "audit-chain: rollback");
  assert.equal((await crew.record(next)).revision, 2);
  assert.equal((await crewEvents(command.crewId)).length, 2);
  await verifyTenantChain(DEMO_TENANT_ID);
});

test("C3C: two crew records with the same name get separate assignments, and old free text still displays", async () => {
  const { draftJob, sessionId, read, edit } = await draftForPlan();
  const crew = crewApp(sessionId);
  const [samA, samB] = [await crew.record(crewCommand()), await crew.record(crewCommand({ phone: "07700900456" }))];
  assert.equal(samA.displayName, samB.displayName);
  const plan = await read();
  const [first, second, third] = plan.tasks;
  await edit(planEdit(plan, first, { assigneeRef: samA.crewId }));
  await edit(planEdit(await read(), second, { assigneeRef: samB.crewId }));
  await edit(planEdit(await read(), third, { assignee: "Typed name" }));
  const current = await read();
  const byKey = id => current.tasks.find(task => task.scopeItemId === id.scopeItemId && task.key === id.key);
  assert.equal(byKey(first).assigneeRef, samA.crewId);
  assert.equal(byKey(second).assigneeRef, samB.crewId);
  assert.notEqual(byKey(first).assigneeRef, byKey(second).assigneeRef);
  assert.equal(byKey(third).assignee, "Typed name", "an old free-text assignee still displays");
  assert.equal(byKey(third).assigneeRef, undefined, "free text is never resolved to a crew record");
  const tasksFor = crewId => current.tasks.filter(task => task.assigneeRef === crewId).map(task => task.key + task.scopeItemId);
  assert.deepEqual(tasksFor(samA.crewId), [first.key + first.scopeItemId]);
  assert.deepEqual(tasksFor(samB.crewId), [second.key + second.scopeItemId]);
  // Unassign clears the record.
  await edit(planEdit(current, first, { assigneeRef: null }));
  assert.equal((await read()).tasks.find(task => task.key === first.key &&
    task.scopeItemId === first.scopeItemId).assigneeRef, null);
  assert.equal((await assignedEvents(draftJob)).length, 3);
});

// D4 (#1139, v4): a task on a crew record names no one in the brief. It says "Assigned crew member" and carries the
// record id, so a reassignment makes the brief out of date and a name correction does not.
test("D5B-B with C3C: a brief names the assigned crew record only by id, and goes out of date on reassignment", async () => {
  const { crewBriefs, workPlan, command } = await briefSetup();
  const latest = async () => (await crewBriefs.read(jobId, { ...briefQuery, trade: "tiler" }))[0];
  const crew = crewApp((await signIn("builder")).sessionId);
  const sam = await crew.record(crewCommand());
  const alex = await crew.record(crewCommand({ displayName: "Alex Fictional", phone: "07700900789" }));
  const assign = async assigneeRef => {
    const plan = await workPlan.read(jobId, planQuery);
    await workPlan.edit(jobId, planEdit(plan, plan.tasks.find(task => task.key === "tiling-tile"), { assigneeRef }));
  };
  const owner = brief => { const task = brief.content.tasks.find(task => task.taskKey === "tiling-tile");
    return [task.owner, task.ownerRef]; };
  await assign(sam.crewId);
  const forSam = await crewBriefs.generate(jobId, command("tiler", { expectedVersion: (await latest())?.version ?? 0 }));
  assert.deepEqual(owner(forSam), ["Assigned crew member", sam.crewId]);
  assert.doesNotMatch(JSON.stringify(forSam.content), /Fictional|07700|@crew/u, "no crew name or contact reaches the brief");
  assert.equal((await latest()).current, true);
  await assign(alex.crewId);
  assert.equal((await latest()).current, false, "a reassignment marks the brief out of date");
  const forAlex = await crewBriefs.generate(jobId, command("tiler", { expectedVersion: forSam.version }));
  assert.equal(forAlex.version, forSam.version + 1);
  assert.deepEqual(owner(forAlex), ["Assigned crew member", alex.crewId]);
  await crew.record(crewCommand({ crewId: alex.crewId, expectedRevision: 1, displayName: "Alex Corrected",
    phone: "07700900789" }));
  assert.equal((await latest()).current, true, "a name correction leaves the brief current, since it names no one");
  assert.doesNotMatch(JSON.stringify((await latest()).content), /Alex/u);
});

// Rule 29 for D5B-B's crew-briefs GET. It reads the plan (and opens it on first read), so it runs here, after the
// plan tests, not in SX's early fixed list; joining sxRoutes puts it in the final signed-out case (c) too.
test("D5B-B rule 29: the crew-briefs GET has a working positive control, then refuses cases a, b and d", async t => {
  const route = { path: `/api/v2-backend/jobs/${jobId}/crew-briefs`, tenantId: DEMO_TENANT_ID,
    expect: body => { assert.ok(Array.isArray(body.trades) && body.trades.length); assert.ok(Array.isArray(body.briefs)); } };
  const observed = await assertBuilderRouteRefuses({ request: sxRequest, signIn, route });
  for (const result of observed) t.diagnostic(`SX web ${route.path} ${result.case}: ${result.status} ${result.code}`);
  sxRoutes.push(route);
});

test("C3C: a task can never be assigned to another firm's crew record, even past the app check", async () => {
  const { draftJob, sessionId, read, edit } = await draftForPlan();
  const outsider = await signIn("second-builder");
  const theirs = await crewApp(outsider.sessionId).record(crewCommand({ displayName: "Their crew" }));
  const plan = await read();
  const task = plan.tasks[0];
  await assert.rejects(edit(planEdit(plan, task, { assigneeRef: theirs.crewId })), { code: "WORK_PLAN_INVALID_EDIT" });
  await assert.rejects(edit(planEdit(plan, task, { assigneeRef: randomUUID() })), { code: "WORK_PLAN_INVALID_EDIT" });
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const { rows: [{ actor }] } = await admin.query(`SELECT actor_membership_id AS actor FROM ${crewTable} WHERE crew_id = $1`,
    [theirs.crewId]);
  const rawEdit = (pool, scope) => withTenant(pool, scope, db => db.$client.query(`INSERT INTO app.v2_work_plan_edit
    (tenant_id, job_id, quote_revision_id, command_id, scope_item_id, template_task_key, expected_version, changes, actor_membership_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [DEMO_TENANT_ID, draftJob, plan.quoteRevisionId, randomUUID(), task.scopeItemId,
    task.key, plan.version, JSON.stringify({ assigneeRef: theirs.crewId }), actor]));
  await assert.rejects(rawEdit(runtime, context), { code: "23503", message: /CREW_CONTACT_UNAVAILABLE/u });
  // Even the migration owner, which row security does not filter, cannot bind the job to the other firm's record.
  await assert.rejects(admin.query(`INSERT INTO app.v2_work_plan_edit
    (tenant_id, job_id, quote_revision_id, command_id, scope_item_id, template_task_key, expected_version, changes, actor_membership_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [DEMO_TENANT_ID, draftJob, plan.quoteRevisionId, randomUUID(), task.scopeItemId,
    task.key, plan.version, JSON.stringify({ assigneeRef: theirs.crewId }), actor]), { code: "23503" });
  assert.equal((await read()).version, plan.version, "nothing was recorded");
});

// Covers the assigneeRef path of the edit command (V2-C3C).
test("audit-chain: packages/db/src/v2-work-plan-repository.ts#WorkPlanRepository.edit", async () => {
  const { draftJob, sessionId, read, edit } = await draftForPlan();
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const sam = await crewApp(sessionId).record(crewCommand());
  const plan = await read();
  const command = planEdit(plan, plan.tasks[0], { assigneeRef: sam.crewId });
  const receipt = await edit(command);
  const [event, ...extra] = await assignedEvents(draftJob);
  assert.equal(extra.length, 0, "audit-chain: event");
  assert.equal(event.payload.references.changedFields, "assigneeRef");
  assert.equal("version" in event.payload.references, false);
  assert.equal((await editEvents(draftJob)).length, 0, "one event per edit, under the assignment name");
  assert.deepEqual(await edit(command), receipt);
  await Promise.all([edit(command), edit(command)]);
  assert.equal((await assignedEvents(draftJob)).length, 1, "audit-chain: replay");
  await assert.rejects(edit({ ...command, changes: { assigneeRef: null } }), { code: "WORK_PLAN_COMMAND_CONFLICT" });
  const next = planEdit(await read(), plan.tasks[1], { assigneeRef: sam.crewId });
  await assert.rejects(new WorkPlanRepository(failingAuditPool(runtime)).edit(context, draftJob, sessionId, next),
    { code: "FORCED" });
  const { rows: [{ count }] } = await admin.query(
    "SELECT count(*)::int AS count FROM app.v2_work_plan_edit WHERE command_id = $1", [next.commandId]);
  assert.equal(count, 0, "audit-chain: rollback");
  assert.equal((await assignedEvents(draftJob)).length, 1, "audit-chain: rollback");
});

test("C3C: an old free-text edit keeps its saved changes, audit hash and replay", async () => {
  const { draftJob, read, edit } = await draftForPlan();
  const plan = await read();
  const changes = { durationMinutes: 70, assignee: "Sam (typed)" };
  const command = planEdit(plan, plan.tasks[0], changes);
  const receipt = await edit(command);
  const { rows: [saved] } = await admin.query("SELECT changes::text AS changes FROM app.v2_work_plan_edit WHERE command_id = $1",
    [command.commandId]);
  assert.deepEqual(JSON.parse(saved.changes), changes);
  assert.equal("assigneeRef" in JSON.parse(saved.changes), false);
  const [event] = await editEvents(draftJob);
  const sorted = Object.fromEntries(Object.entries(changes).sort(([a], [b]) => a < b ? -1 : 1));
  assert.equal(event.payload.hashes.changes,
    createHash("sha256").update(JSON.stringify(sorted)).digest("hex"));
  assert.equal(event.payload.references.changedFields, "assignee/durationMinutes");
  assert.deepEqual(await edit(command), receipt, "the old command still replays");
});

// V2-PX (Q27, migration 2025): Ben's photo lock, and the shared real-upload photo helper.
const photoTables = ["app.evidence_upload", "app.evidence_object", "app.synthetic_evidence_original", "app.evidence_link",
  "app.job_photo_purpose", "app.evidence_pack", "app.evidence_pack_revision", "app.evidence_pack_attachment_approval",
  "app.extra_evidence_pack", "app.signed_evidence_export", "app.customer_invoice_evidence", "app.final_account_proof",
  "app.proof_application_response"];
const photoTablesByLink = { "app.evidence_invalidation": "evidence_id", "app.synthetic_evidence_chunk": "upload_id" };

// A fresh live practice job of the builder's firm (the shared seeded job is closed by an earlier case).
// FL-2 also uses the accepted, not yet live, job on its own.
async function pxAcceptedJob(...plan) {
  const { draftJob, lines, save } = await draftForPlan(...plan);
  const { sessionId, cookies, csrfToken } = await signIn(plan[2] ?? "builder");
  const app = createWorkspaceApplication({ pool: runtime, sessionId });
  await save(1, lines);
  const party = await app.parties.view({ sessionId }, draftJob);
  await app.parties.command({ sessionId }, draftJob, {
    version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(),
    expectedJobRevision: party.jobRevision, expectedBindingId: null,
    customer: { version: "customer.v1", type: "person", name: "Fictional Photo Customer",
      email: "customer@jobguard-v2.invalid", phone: "+447700900044" }, customerRef: null,
    site: { version: "site.v1", addressLines: ["14 Fictional Lane"], town: "Sampleford", postcode: "ZY1 0AA" },
    savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
    payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
  });
  const { view: { documentId, documentVersion, contentHash } } = await app.quote.preview(draftJob, {
    version: "quote-preview-command.v1", recipient: "customer@jobguard-v2.invalid",
  });
  await app.quote.issue(draftJob, { version: "quote-send-command.v1", commandId: randomUUID(),
    documentId, contentHash, recipient: "customer@jobguard-v2.invalid" });
  await json(await request(`/api/jobs/${draftJob}/quotes/delivery/execute`, {
    cookies, body: { version: "quote-execute-command.v1", documentId, mode: "success" },
  }));
  await app.quote.accept(draftJob, { version: "quote-acceptance-command.v1", commandId: randomUUID(),
    documentId, documentVersion, documentHash: contentHash,
    statedCustomerName: "Fictional Photo Customer", statedMethod: "verbal", acceptedAt: new Date().toISOString() });
  return { draftJob, lines, sessionId, cookies, csrfToken };
}

async function pxLiveJob(...plan) {
  const { draftJob, lines, sessionId, cookies, csrfToken } = await pxAcceptedJob(...plan);
  await json(await request(`/api/jobs/${draftJob}/quotes/activation`, { cookies, csrf: csrfToken, body: switchLive() }));
  const { rows: [scope] } = await admin.query("SELECT id FROM app.scope_identity WHERE job_id = $1 ORDER BY id LIMIT 1", [draftJob]);
  return { jobId: draftJob, scopeItemId: scope.id, sessionId, lines };
}

test("C3C-UI: the crew route lists and records the signed-in firm's crew, and a picked crew member is assigned over HTTP", async () => {
  const { draftJob, read } = await draftForPlan();
  const { cookies } = await signIn("builder");
  const outsider = await signIn("second-builder");
  const path = "/api/v2-backend/crew";
  const before = await json(await request(path, { cookies }));
  assert.ok(Array.isArray(before.crew));
  assert.equal((await json(await request(path), 401)).code, "UNAUTHENTICATED");

  const command = crewCommand({ displayName: "Jordan Fictional", trade: "Electrician", email: "jordan@crew.jobguard-v2.invalid" });
  const saved = await json(await request(path, { cookies, body: command }), 201);
  assert.equal(saved.crewId, command.crewId);
  assert.equal(saved.revision, 1);
  // A replayed commandId returns the same contact and adds no row or event.
  assert.deepEqual(await json(await request(path, { cookies, body: command }), 201), saved);
  assert.equal((await crewEvents(command.crewId)).length, 1);
  assert.equal((await json(await request(path, { cookies, body: { ...command, trade: "Plumber" } }), 409)).code,
    "CREW_CONTACT_COMMAND_CONFLICT");
  assert.ok((await json(await request(path, { cookies }))).crew.some(contact => contact.crewId === command.crewId));

  // A real-looking phone or email is refused with the crew-contact code, and nothing is written.
  for (const bad of [{ phone: "07911 123456" }, { email: "jordan@gmail.com" }, { surname: "x" }]) {
    const refused = crewCommand(bad);
    assert.equal((await json(await request(path, { cookies, body: refused }), 400)).code, "CREW_CONTACT_INVALID");
    assert.equal((await admin.query(`SELECT FROM ${crewTable} WHERE crew_id = $1`, [refused.crewId])).rowCount, 0);
  }

  // The other firm never sees this firm's crew, and cannot take the record over.
  assert.ok(!(await json(await request(path, { cookies: outsider.cookies }))).crew.some(contact => contact.crewId === command.crewId));
  for (const expectedRevision of [0, 1]) {
    assert.equal((await json(await request(path, { cookies: outsider.cookies,
      body: crewCommand({ crewId: command.crewId, expectedRevision }) }), 409)).code, "CREW_CONTACT_VERSION_CONFLICT");
  }
  const { rows } = await admin.query(`SELECT revision, trade FROM ${crewTable} WHERE crew_id = $1`, [command.crewId]);
  assert.deepEqual(rows, [{ revision: 1, trade: "Electrician" }]);

  // The picker's edit: the plan's task is assigned to Jordan by assigneeRef, over the work-plan route.
  const plan = await read();
  const task = plan.tasks[0];
  await json(await request(`/api/v2-backend/jobs/${draftJob}/work-plan`, { cookies,
    body: planEdit(plan, task, { assigneeRef: command.crewId }) }));
  const after = await json(await request(`/api/v2-backend/jobs/${draftJob}/work-plan`, { cookies }));
  assert.equal(after.tasks.find(row => row.key === task.key && row.scopeItemId === task.scopeItemId).assigneeRef, command.crewId);
  // A crew page and the More link exist only on the V2 stack, and render for the builder.
  assert.equal((await request("/crew", { cookies })).status, 200);
});

test("PX: a real practice photo is locked to its own firm on every evidence and photo table", async () => {
  const { jobId: photoJob, scopeItemId, sessionId } = await pxLiveJob();
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const photo = await uploadPracticePhoto(runtime, context, { jobId: photoJob, scopeItemId });
  const second = await uploadPracticePhoto(runtime, context, { jobId: photoJob, scopeItemId, fixture: "j3-drainage-photo" });
  assert.notEqual(second.sha256, photo.sha256);

  const { rows: policies } = await admin.query(`SELECT polrelid::regclass::text AS relation FROM pg_policy
    WHERE polname = 'v2_practice_firm' AND NOT polpermissive AND polcmd = '*'
      AND polroles = ARRAY['jobguard_runtime'::regrole::oid] AND polrelid = ANY($1::regclass[])`,
  [[...photoTables, ...Object.keys(photoTablesByLink)]]);
  assert.deepEqual(policies.map(row => row.relation).sort(), [...photoTables, ...Object.keys(photoTablesByLink)].sort());

  // The builder still reads its own photo rows and the exact bytes.
  const own = (sql, params) => withTenant(runtime, context, db => db.$client.query(sql, params));
  const { rows: [object] } = await own(`SELECT o.sha256, o.content_type, s.bytes FROM app.evidence_object o
    JOIN app.synthetic_evidence_original s ON (s.tenant_id, s.upload_id) = (o.tenant_id, o.upload_id)
    WHERE o.job_id = $1 AND o.id = $2`, [photoJob, photo.evidenceId]);
  assert.equal(object.sha256.trim(), photo.sha256);
  assert.equal(object.content_type, "image/png");
  assert.equal(createHash("sha256").update(object.bytes).digest("hex"), photo.sha256);
  const { rows: [upload] } = await own("SELECT state FROM app.evidence_upload WHERE id = $1", [photo.uploadId]);
  assert.equal(upload.state, "verified", "verified by the evidence service itself, not by a fixture");

  const counts = async () => Object.fromEntries(await Promise.all([...photoTables, ...Object.keys(photoTablesByLink)]
    .map(async table => [table, (await admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n])));
  const before = await counts();
  const outsider = await signIn("second-builder");
  const { context: shared } = await authenticatePracticeSession(runtime, outsider.sessionId);
  assert.equal(shared.tenantId, context.tenantId, "both firms' practice sessions share one backing tenant");
  for (const scope of [shared, outsider.realContext]) {
    const query = (sql, params) => withTenant(runtime, scope, db => db.$client.query(sql, params));
    for (const table of photoTables) {
      assert.equal((await query(`SELECT 1 FROM ${table} WHERE job_id = $1`, [photoJob])).rowCount, 0, `${table} hidden`);
    }
    assert.equal((await query("SELECT 1 FROM app.evidence_invalidation WHERE evidence_id = ANY($1::uuid[])",
      [[photo.evidenceId, second.evidenceId]])).rowCount, 0);
    assert.equal((await query("SELECT 1 FROM app.synthetic_evidence_chunk WHERE upload_id = ANY($1::uuid[])",
      [[photo.uploadId, second.uploadId]])).rowCount, 0);
    // Writes aimed at the builder's job are refused or touch nothing.
    await assert.rejects(query(`INSERT INTO app.synthetic_evidence_original
      (tenant_id, upload_id, job_id, scope_item_id, object_key, object_version_id, environment, content_type, bytes)
      VALUES ($1, $2, $3, $4, $5, 'copy', 'synthetic_demo', 'image/png', $6)`,
    [context.tenantId, photo.uploadId, photoJob, scopeItemId, `copy/${randomUUID()}`, photo.bytes]), { code: "42501" });
    for (const table of ["app.evidence_upload", "app.evidence_object"]) {
      for (const sql of [`UPDATE ${table} SET retention_class = retention_class WHERE job_id = $1`, `DELETE FROM ${table} WHERE job_id = $1`]) {
        const result = await query(sql, [photoJob]).catch(error => error);
        assert.ok(result.code === "42501" || result.rowCount === 0, `${sql} must not reach the builder's rows`);
      }
    }
  }
  assert.deepEqual(await counts(), before, "the second firm changed nothing");
});

test("PX: main's demo-only proof command still refuses on the V2 database (42501)", async () => {
  const { jobId: photoJob, scopeItemId, sessionId } = await pxLiveJob();
  const { proof } = createWorkspaceApplication({ pool: runtime, sessionId });
  await assert.rejects(proof.command(photoJob, { version: "practice-proof-command.v1", action: "select_generated",
    commandId: randomUUID(), scopeItemId, fixture: "completion-photo" }),
  error => error.code === "42501" && /REQUEST_BINDING_REFUSED/u.test(error.message) &&
    /app\.lp6_session_authority/u.test(error.where ?? ""));
});

test("PX: the photo lock migration is safe to run twice", async () => {
  const policyCount = async () => (await admin.query(
    "SELECT count(*)::int AS n FROM pg_policy WHERE polname = 'v2_practice_firm'")).rows[0].n;
  const before = await policyCount();
  await admin.query(readFileSync(new URL("./migrations/2025_v2_evidence_firm_lock.sql", import.meta.url), "utf8"));
  assert.equal(await policyCount(), before);
});

test("D4: a task assigned to a crew record shows a fixed label and the record's id, never its typed name", async () => {
  const { owner, crewBriefs, workPlan, command } = await briefSetup();
  const crew = await crewApp(owner.sessionId).record(crewCommand({ displayName: "Dee two hundred pounds a day",
    trade: "decorator" }));
  const plan = await workPlan.read(jobId, planQuery);
  const task = plan.tasks.find(item => item.trade === "decorator");
  await workPlan.edit(jobId, planEdit(plan, task, { assigneeRef: crew.crewId }));
  const latest = async () => (await crewBriefs.read(jobId, { ...briefQuery, trade: "decorator" }))[0];
  assert.equal((await latest()).current, false, "a new crew assignment makes the brief out of date");
  await assert.rejects(crewBriefs.exportInternal(jobId, "decorator"), { code: "CREW_BRIEF_OUT_OF_DATE" },
    "an out-of-date brief is not exported");
  const generate = async () => crewBriefs.generate(jobId, command("decorator", { expectedVersion: (await latest()).version }));
  const assigned = (await generate()).content.tasks.find(item => item.taskKey === task.key);
  assert.equal(JSON.parse(await crewBriefs.exportInternal(jobId, "decorator")).brief.tasks
    .find(item => item.taskKey === task.key).ownerRef, crew.crewId, "the regenerated brief exports");
  assert.deepEqual([assigned.owner, assigned.ownerRef], ["Assigned crew member", crew.crewId]);
  // A crew record's display name is typed text, so a rate written out in it never reaches the brief or its export
  // (desktop P1 on 56f57715).
  for (const text of [JSON.stringify(await latest()), await crewBriefs.exportInternal(jobId, "decorator")]) {
    assert.doesNotMatch(text.replace(uuidPattern, "<id>"), /07700|jobguard-v2\.invalid|hundred|pounds|Dee/u,
      "the brief keeps no crew name or contact details");
  }

  await crewApp(owner.sessionId).record(crewCommand({ crewId: crew.crewId, expectedRevision: 1, displayName: "Dee Renamed",
    trade: "decorator" }));
  assert.equal((await latest()).current, true, "renaming the crew record leaves the brief as it is");
  const reassigned = await workPlan.read(jobId, planQuery);
  await workPlan.edit(jobId, planEdit(reassigned, reassigned.tasks.find(item => item.key === task.key), { assigneeRef: null }));
  assert.equal((await latest()).current, false, "taking the assignment off makes the brief out of date");
  const unassigned = (await generate()).content.tasks.find(item => item.taskKey === task.key);
  assert.deepEqual([unassigned.owner, unassigned.ownerRef], [null, undefined]);
});

test("D4: a closed job briefs no crew, and its brief counts again once the job is reopened", async () => {
  const { crewBriefs, command } = await briefSetup();
  const latest = async () => (await crewBriefs.read(jobId, { ...briefQuery, trade: "tiler" }))[0];
  const brief = await crewBriefs.generate(jobId, command("tiler", { expectedVersion: (await latest())?.version ?? 0 }));
  assert.equal((await latest()).current, true, "a brief made while the job is open is current");
  await plantWorkEvent(jobId, "closed");
  try {
    assert.equal((await latest()).current, false, "closing the job makes the brief out of date");
    await assert.rejects(crewBriefs.exportInternal(jobId, "tiler"), { code: "CREW_BRIEF_OUT_OF_DATE" });
    await assert.rejects(crewBriefs.generate(jobId, command("tiler", { expectedVersion: brief.version })),
      { code: "CREW_BRIEF_ACCEPTED_PLAN_REQUIRED" }, "a closed job can't be briefed");
  } finally {
    await plantWorkEvent(jobId, "reopened", (await lastCloseEvent(jobId)).id);
  }
  assert.equal((await latest()).current, true, "after reopening the brief is current again");
  assert.equal(JSON.parse(await crewBriefs.exportInternal(jobId, "tiler")).brief.trade, "tiler");
});

// Desktop Codex P1 on 0148f108: a command id is claimed once in the tenant. Retrying it against another job conflicts,
// and the database refuses a second receipt for it on any job, so two jobs racing with one id can't both brief.
test("a crew brief command retried against another job conflicts and briefs nothing there", async () => {
  const { crewBriefs, command } = await briefSetup();
  const { draftJob } = await draftForPlan(["Tiling"], ["Tile the porch"]);
  const latest = async () => (await crewBriefs.read(jobId, { ...briefQuery, trade: "tiler" }))[0];
  const first = command("tiler", { expectedVersion: (await latest())?.version ?? 0 });
  // Desktop P3 on b6568469: an uppercase job id still files the event under the job's own id.
  await crewBriefs.generate(jobId.toUpperCase(), first);
  const { rows: events } = await admin.query(`SELECT subject_ref FROM app.audit_event
    WHERE event_type = 'v2_crew_brief.generated' AND payload->'references'->>'commandId' = $1`, [first.commandId]);
  assert.deepEqual(events.map(event => event.subject_ref), [jobId.toLowerCase()]);
  await assert.rejects(crewBriefs.generate(draftJob, first), { code: "CREW_BRIEF_COMMAND_CONFLICT" });
  const { rows: [other] } = await admin.query(`SELECT
    (SELECT count(*)::int FROM app.v2_crew_brief WHERE job_id = $1) AS briefs,
    (SELECT count(*)::int FROM app.v2_crew_brief_command WHERE job_id = $1) AS receipts`, [draftJob]);
  assert.deepEqual(other, { briefs: 0, receipts: 0 });
  // The same claim holds in the database for a writer that skips the lookup (the concurrent case).
  const { rows: [receipt] } = await admin.query("SELECT * FROM app.v2_crew_brief_command WHERE command_id = $1", [first.commandId]);
  await assert.rejects(admin.query(`INSERT INTO app.v2_crew_brief_command (tenant_id, job_id, command_id, trade,
    expected_version, access_window, photo_ids, brief_version, actor_membership_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [receipt.tenant_id, draftJob, first.commandId, receipt.trade,
    receipt.expected_version, receipt.access_window, receipt.photo_ids, receipt.brief_version, receipt.actor_membership_id]),
    error => error.code === "23505" && error.constraint === "v2_crew_brief_command_once");
  // Desktop P1 on b6568469: a database made before the claim existed gets it when 2107 runs again.
  const claim = async () => (await admin.query(`SELECT count(*)::int AS n FROM pg_constraint
    WHERE conrelid = 'app.v2_crew_brief_command'::regclass AND conname = 'v2_crew_brief_command_once'`)).rows[0].n;
  await admin.query("ALTER TABLE app.v2_crew_brief_command DROP CONSTRAINT v2_crew_brief_command_once");
  assert.equal(await claim(), 0);
  await admin.query(readFileSync(new URL("../../packages/db/migrations/2107_v2_crew_brief.sql", import.meta.url), "utf8"));
  assert.equal(await claim(), 1);
  await assert.rejects(crewBriefs.generate(draftJob, first), { code: "CREW_BRIEF_COMMAND_CONFLICT" });
  // Desktop P1s on d6945276 and 1893d481: a brief whose own command has no receipt (the first D4 schema wrote none)
  // stops the upgrade, even when a later unchanged command left a receipt for the same revision.
  const current = await latest();
  const later = command("tiler", { expectedVersion: current.version });
  await crewBriefs.generate(jobId, later);
  const { rows: [made] } = await admin.query(`SELECT command_id FROM app.v2_crew_brief
    WHERE (job_id, trade, expected_version) = ($1, 'tiler', $2)`, [jobId, current.version - 1]);
  assert.notEqual(made.command_id, later.commandId);
  const { rows: [laterReceipt] } = await admin.query(`SELECT brief_version FROM app.v2_crew_brief_command
    WHERE (job_id, command_id) = ($1, $2)`, [jobId, later.commandId]);
  // A read brief's version is its stored expected_version plus one.
  assert.equal(laterReceipt.brief_version, current.version - 1, "the later command's receipt points at the same revision");
  const { rows: kept } = await admin.query("SELECT * FROM app.v2_crew_brief_command WHERE (job_id, command_id) = ($1, $2)",
    [jobId, made.command_id]);
  assert.equal(kept.length, 1);
  await admin.query("DELETE FROM app.v2_crew_brief_command WHERE (job_id, command_id) = ($1, $2)", [jobId, made.command_id]);
  try {
    await assert.rejects(admin.query(readFileSync(new URL("../../packages/db/migrations/2107_v2_crew_brief.sql", import.meta.url), "utf8")),
      /a brief has no command receipt/u);
    await admin.query("ROLLBACK");
  } finally {
    for (const row of kept) {
      const columns = Object.keys(row);
      await admin.query(`INSERT INTO app.v2_crew_brief_command (${columns.join(", ")})
        VALUES (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, columns.map(column => row[column]));
    }
  }
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_crew_brief_command WHERE (job_id, command_id) = ($1, $2)",
    [jobId, made.command_id])).rows[0].n, 1);
});

test("D4: a revoked or wrong-subject photo can't be picked, and a brief holding one reads as out of date", async () => {
  const { crewBriefs, tilingId, command } = await briefSetup();
  const latest = async () => (await crewBriefs.read(jobId, { ...briefQuery, trade: "tiler" }))[0];
  // As plantPhoto does, skip the site-work triggers: the seeded job is closed by now.
  const invalidate = async (evidenceId, reason) => {
    await admin.query("BEGIN");
    try {
      await admin.query("SET LOCAL session_replication_role = replica");
      const { rowCount } = await admin.query(`INSERT INTO app.evidence_invalidation (id, tenant_id, evidence_id, actor_membership_id, reason_code)
        SELECT $1, o.tenant_id, o.id, (SELECT m.id FROM app.membership m WHERE m.tenant_id = o.tenant_id ORDER BY m.id LIMIT 1), $3
        FROM app.evidence_object o WHERE o.id = $2`, [randomUUID(), evidenceId, reason]);
      assert.equal(rowCount, 1);
      await admin.query("COMMIT");
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
  };
  const revoked = await plantPhoto(jobId, tilingId);
  await invalidate(revoked, "object_revoked");
  await assert.rejects(crewBriefs.generate(jobId, command("tiler", { expectedVersion: (await latest()).version,
    photoIds: [revoked] })), { code: "CREW_BRIEF_PHOTO_NOT_FOUND" }, "a revoked photo can't be picked");

  const kept = await plantPhoto(jobId, tilingId);
  const brief = await crewBriefs.generate(jobId, command("tiler", { expectedVersion: (await latest()).version, photoIds: [kept] }));
  assert.equal((await latest()).current, true);
  await invalidate(kept, "wrong_subject");
  assert.equal((await latest()).current, false, "a brief holding a photo marked wrong subject is out of date");
  await assert.rejects(crewBriefs.exportInternal(jobId, "tiler"), { code: "CREW_BRIEF_OUT_OF_DATE" });
  await assert.rejects(crewBriefs.generate(jobId, command("tiler", { expectedVersion: brief.version, photoIds: [kept] })),
    { code: "CREW_BRIEF_PHOTO_NOT_FOUND" }, "rebuilding with the invalidated photo is refused");
  await crewBriefs.generate(jobId, command("tiler", { expectedVersion: brief.version, photoIds: [] }));
  assert.equal((await latest()).current, true, "a brief without the photo is current again");
});

// Desktop review P1s on 097eff78 through 921a45e6 (seven rounds): prices kept turning up in scope wording copied into
// the brief. Scope cut: the brief carries structured fields only, so no quote-line wording reaches it at all.
// P2 on 097eff78: a certificate stored as an image is not a site photo.
test("D4: no quote-line wording reaches the brief or its export, and only a site photo can be picked", async () => {
  const { crewBriefs, workPlan, quoteRevisionId, tilingId, command } = await briefSetup();
  const latest = async () => (await crewBriefs.read(jobId, { ...briefQuery, trade: "tiler" }))[0];
  const lineKey = [DEMO_TENANT_ID, jobId, quoteRevisionId, tilingId];
  const { rows: [line] } = await admin.query(`SELECT description, unit, quantity_decimal::text AS quantity FROM app.quote_line
    WHERE (tenant_id, job_id, quote_revision_id, scope_item_id) = ($1, $2, $3, $4)`, lineKey);
  // The accepted wording is frozen; as plantPhoto does, skip its triggers to stand in for wording saved with a price.
  const setWording = async (description, unit = line.unit, quantity = line.quantity) => {
    await admin.query("BEGIN");
    try {
      await admin.query("SET LOCAL session_replication_role = replica");
      const { rowCount } = await admin.query(`UPDATE app.quote_line SET description = $5, unit = $6, quantity_decimal = $7::numeric
        WHERE (tenant_id, job_id, quote_revision_id, scope_item_id) = ($1, $2, $3, $4)`, [...lineKey, description, unit, quantity]);
      assert.equal(rowCount, 1);
      await admin.query("COMMIT");
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
  };
  // Every phrasing the reviews found, each one a price the old pattern list missed or a near miss it broke.
  const phrasings = ["Fit tiles at £65–70/m² along the 2.40 m splashback", "250 quid of adhesive", "GBP 40/m² grout",
    "labour at 250/day", "40 EUR/m² sealer", "deliveries via Pound Lane", "skip 30 a day", "primer 40€/m²",
    "drop at 20 Pound Lane", "fit 6, £40 each", "a 3P isolator", "50p a tile", "side gate on 20 Dollar Road",
    "skip hire 250 + VAT", "parking between 40 and 50 pounds", "supply 12 tiles @ 4.50 each", "skip 250 + 20% VAT",
    "parking between 40 and £50", "dry between 2 and 3 days", "fix battens @ 400 mm centres",
    "supply 12 tiles @ 4.50–5.00 each", "parking passes, 4.50 each", "Leave twenty pounds for parking"];
  // A description holds at most 500 characters, so the phrasings go in over a few saves.
  const wordings = [];
  for (const phrasing of phrasings) {
    const next = wordings.length ? `${wordings.at(-1)}, ${phrasing}` : "";
    if (wordings.length && next.length <= 500) wordings[wordings.length - 1] = next;
    else wordings.push(`Zanzibar marker: ${phrasing}`);
  }
  await setWording(wordings[0], "m² @ £5");
  // Desktop P1 on 5a6e9fc4: the builder's own assignee text reaches the crew too.
  const plan = await workPlan.read(jobId, planQuery);
  const tiling = plan.tasks.find(task => task.scopeItemId === tilingId);
  const assigneeBefore = tiling.assignee ?? null;
  // Desktop P1 on 9bcbfc14: a rate written out in letters passes any character check, so typed names are left out.
  await workPlan.edit(jobId, planEdit(plan, tiling, { assignee: "Tess - two hundred pounds a day" }));
  try {
    assert.equal((await latest()).current, false, "the plan changed, so the old brief is out of date");
    // The access window takes days and times in a fixed form; free wording, priced or not, is refused.
    for (const accessWindow of ["Key under the mat, £20 deposit", "Key deposit GBP20", "Labour 250/day if late",
      "Leave twenty pounds for parking", "Skip hire 250 + 20% VAT", "Parking passes, 4.50 each",
      "Supply tiles @ 4.50–5.00 each", "Weekdays 08:30 to 16:00, key from the fictional neighbour", "Weekdays 8:30 to 4"]) {
      await assert.rejects(crewBriefs.generate(jobId, command("tiler", { expectedVersion: (await latest()).version, accessWindow })),
        { code: "CREW_BRIEF_INVALID_COMMAND" }, `free wording in the access window: ${accessWindow}`);
    }
    // A brief is made for a trade on the plan, named exactly as stored; a trade the plan doesn't have is not found.
    await assert.rejects(crewBriefs.generate(jobId, command("tiler £250", { expectedVersion: 0 })),
      { code: "CREW_BRIEF_TRADE_NOT_FOUND" });
    await assert.rejects(crewBriefs.generate(jobId, command("til\0er", { expectedVersion: (await latest()).version })),
      { code: "CREW_BRIEF_INVALID_COMMAND" });
    const accessWindow = "Mondays to Fridays 08:30 to 16:00; Saturdays mornings only";
    let brief;
    for (const wording of wordings) {
      await setWording(wording, "m² @ £5");
      brief = await crewBriefs.generate(jobId, command("tiler", { expectedVersion: (await latest()).version, accessWindow }));
      // Exactly what the crew receives: the exported brief and the read brief's content (desktop P3 on 9bcbfc14: the
      // read's own recordedAt can hold "250").
      const exported = JSON.parse(await crewBriefs.exportInternal(jobId, "tiler")).brief;
      for (const text of [JSON.stringify(exported), JSON.stringify((await latest()).content)]) {
        const plain = text.replace(uuidPattern, "<id>");
        assert.ok(!plain.includes(wording) && !/zanzibar/iu.test(plain), "the quote line's wording is left out whole");
        for (const phrasing of phrasings) assert.ok(!plain.includes(phrasing), `left out: ${phrasing}`);
        assert.doesNotMatch(plain, /£|€|quid|GBP|EUR|VAT|pounds|hundred|4\.50|250|Tess/iu);
      }
    }
    assert.equal((await latest()).current, true);
    assert.equal(brief.content.version, "v2-crew-brief.v4");
    assert.equal(brief.content.accessWindow, accessWindow);
    for (const task of brief.content.tasks) {
      assert.deepEqual(Object.keys(task.scope).sort(), ["quantity", "unit"], "the scope carries no description");
      assert.equal(task.title, ({ "tiling-prepare": "Prepare the surface", "tiling-tile": "Tile and grout" })[task.taskKey],
        "the template's own task name");
    }
    const briefTask = brief.content.tasks.find(task => task.scopeItemId === tilingId);
    assert.deepEqual(briefTask.scope, { quantity: null, unit: null }, "a unit outside the known units leaves both out");
    assert.equal(briefTask.owner, null, "an assignee typed on the plan is left out");

    // Desktop P2 on 9bcbfc14: a trade saved on the plan with "&" makes its brief, selected by the stored trade; the
    // crew sees the fixed trade name, never the typed one.
    const typedTrade = "Painter & Decorator";
    const before = await workPlan.read(jobId, planQuery);
    const decorating = before.tasks.filter(task => task.trade === "decorator");
    let current = before;
    for (const task of decorating) {
      await workPlan.edit(jobId, planEdit(current, task, { trade: typedTrade }));
      current = await workPlan.read(jobId, planQuery);
    }
    try {
      const typed = await crewBriefs.generate(jobId, command(typedTrade, { expectedVersion: 0, photoIds: [] }));
      assert.equal(typed.trade, typedTrade, "the brief is kept under the plan's own trade");
      assert.equal(typed.content.trade, "Trade on the plan");
      assert.deepEqual(typed.content.tasks.map(task => task.taskKey), decorating.map(task => task.key));
      const sent = JSON.parse(await crewBriefs.exportInternal(jobId, typedTrade)).brief;
      assert.deepEqual(sent, typed.content);
      assert.doesNotMatch(JSON.stringify(sent), /&|Painter/u);
    } finally {
      for (const task of decorating) {
        const now = await workPlan.read(jobId, planQuery);
        await workPlan.edit(jobId, planEdit(now, now.tasks.find(item => item.key === task.key && item.scopeItemId === task.scopeItemId),
          { trade: "decorator" }));
      }
    }
    // Desktop P2 on 3d9e9467: export names one trade; without one it is refused rather than sending the first brief.
    for (const trade of [undefined, "", "  ", "til\0er"]) {
      await assert.rejects(crewBriefs.exportInternal(jobId, trade), { code: "CREW_BRIEF_INVALID_QUERY" }, `trade ${JSON.stringify(trade)}`);
    }

    const certificate = await plantPhoto(jobId, tilingId, "image/png", "electrical_certificate");
    await assert.rejects(crewBriefs.generate(jobId, command("tiler", { expectedVersion: brief.version, photoIds: [certificate] })),
      { code: "CREW_BRIEF_PHOTO_NOT_FOUND" }, "a certificate stored as a PNG is not a site photo");
    const completion = await plantPhoto(jobId, tilingId, "image/jpeg", "completion_photo");
    const photoCommand = command("tiler", { expectedVersion: brief.version, photoIds: [completion] });
    const withPhoto = await crewBriefs.generate(jobId, photoCommand);
    assert.deepEqual(withPhoto.content.photos.map(photo => photo.evidenceId), [completion]);

    // Desktop P1 on 3d9e9467: an access window saved before the fixed form (an earlier head accepted "Key deposit
    // GBP20"). As setWording does, a test administrator skips triggers to stand in for that stored brief. It is kept,
    // reads stale and is refused on export.
    const stored = "Key deposit GBP20";
    await admin.query("BEGIN");
    try {
      await admin.query("SET LOCAL session_replication_role = replica");
      const { rowCount } = await admin.query(`UPDATE app.v2_crew_brief SET access_window = $5::text,
          content = jsonb_set(content, '{accessWindow}', to_jsonb($5::text))
        WHERE (tenant_id, job_id, trade, expected_version) = ($1, $2, $3, $4)`,
        [DEMO_TENANT_ID, jobId, "tiler", withPhoto.version - 1, stored]);
      assert.equal(rowCount, 1);
      await admin.query("COMMIT");
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
    // Desktop P2 on 9bcbfc14: its content fails the current contract, so a read or an exact replay hands back the
    // revision with no content, marked to be made again. The stored row is kept as it was.
    const upgraded = await latest();
    assert.deepEqual([upgraded.version, upgraded.content, upgraded.regenerationRequired, upgraded.current],
      [withPhoto.version, null, true, false], "the stored brief is kept, shown without content, and reads stale");
    const replayed = await crewBriefs.generate(jobId, photoCommand);
    assert.deepEqual([replayed.version, replayed.content, replayed.regenerationRequired], [withPhoto.version, null, true]);
    assert.doesNotMatch(JSON.stringify([upgraded, replayed]), /GBP20|Key deposit/u);
    // Desktop P2 on 56f57715: a command saved with that window replays exactly. Its receipt is found before the
    // window's form is checked, so it hands back the same withheld revision; a new command with it is refused.
    await admin.query("BEGIN");
    try {
      await admin.query("SET LOCAL session_replication_role = replica");
      const { rowCount } = await admin.query(`UPDATE app.v2_crew_brief_command SET access_window = $4::text
        WHERE (tenant_id, job_id, command_id) = ($1, $2, $3)`, [DEMO_TENANT_ID, jobId, photoCommand.commandId, stored]);
      assert.equal(rowCount, 1);
      await admin.query("COMMIT");
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
    const legacy = await crewBriefs.generate(jobId, { ...photoCommand, accessWindow: stored });
    assert.deepEqual([legacy.version, legacy.content, legacy.regenerationRequired], [withPhoto.version, null, true],
      "an exact legacy replay returns its withheld revision");
    assert.doesNotMatch(JSON.stringify(legacy), /GBP20|Key deposit/u);
    await assert.rejects(crewBriefs.generate(jobId, command("tiler", { expectedVersion: withPhoto.version, accessWindow: stored })),
      { code: "CREW_BRIEF_INVALID_COMMAND" }, "a new command with that window is refused");
    const { rows: [kept] } = await admin.query(`SELECT content->>'accessWindow' AS window FROM app.v2_crew_brief
      WHERE (tenant_id, job_id, trade, expected_version) = ($1, $2, $3, $4)`, [DEMO_TENANT_ID, jobId, "tiler", withPhoto.version - 1]);
    assert.equal(kept.window, stored);
    await assert.rejects(crewBriefs.exportInternal(jobId, "tiler"), { code: "CREW_BRIEF_OUT_OF_DATE" });

    // Desktop P1s on 04131ae8 and 2ef7efb3: a cash allowance kept as quantity and unit ("500 pounds", "GBP", "£") is
    // left out whole; a known unit ("500 mm") keeps its quantity.
    const left = [null, null];
    // Desktop P2 on 56f57715: a unit spelled as the rate baseline spells it ("metre", "sq m") reads as its canonical
    // unit, so "6 metre" and "6 m" reach the crew the same way.
    const sentFor = new Map();
    for (const [quantity, unit, expected] of [["500", "pounds", left], ["500", "GBP", left], ["500", "£", left], ["500", "mm", ["500", "mm"]],
      ["6", "metre", ["6", "m"]], ["6", "m", ["6", "m"]], ["6", "sq m", ["6", "m2"]]]) {
      await setWording("Tiling allowance", unit, quantity);
      const allowance = await crewBriefs.generate(jobId, command("tiler", { expectedVersion: (await latest()).version, photoIds: [] }));
      const scope = allowance.content.tasks.find(task => task.scopeItemId === tilingId).scope;
      assert.deepEqual([scope.quantity === null ? null : String(scope.quantity).replace(/\.0+$/u, ""), scope.unit], expected, `${quantity} ${unit}`);
      const sent = await crewBriefs.exportInternal(jobId, "tiler");
      assert.doesNotMatch(sent, /Tiling allowance/u);
      if (expected === left) assert.doesNotMatch(sent, new RegExp(`\\b500\\b|${unit}`, "u"), `the ${unit} allowance amount and its currency are left out`);
      else assert.match(sent, new RegExp(`\\b${quantity}\\b`, "u"));
      sentFor.set(unit, JSON.parse(sent).brief.tasks.find(task => task.scopeItemId === tilingId).scope);
    }
    assert.deepEqual(sentFor.get("metre"), sentFor.get("m"), "6 metre and 6 m export the same");
  } finally {
    await setWording(line.description, line.unit, line.quantity);
    const now = await workPlan.read(jobId, planQuery);
    await workPlan.edit(jobId, planEdit(now, now.tasks.find(task => task.scopeItemId === tilingId), { assignee: assigneeBefore }));
  }
});

// V2-F8 (Q10, migration 2061): who was on site today. The builder taps each person; no location is stored.
const attendanceTable = "app.v2_site_attendance";
const attendanceApp = sessionId => createWorkspaceApplication({ pool: runtime, sessionId }).siteAttendance;
const attendanceQuery = { version: "v2-site-attendance-query.v1" };
const londonToday = async () => (await admin.query(
  "SELECT (clock_timestamp() AT TIME ZONE 'Europe/London')::date::text AS today")).rows[0].today;
const tapCommand = (day, changes = {}) => ({ version: "v2-site-attendance-command.v1", commandId: randomUUID(), day,
  person: { kind: "builder" }, expectedVersion: 0, onSite: true, note: null, ...changes });
const attendanceEvents = async jobRef => (await admin.query(`SELECT tenant_id, actor_ref, subject_type, payload FROM app.audit_event
  WHERE subject_type = 'job' AND subject_ref = $1 AND event_type = 'v2.site_attendance.recorded' ORDER BY sequence`, [jobRef])).rows;

test("F8: the attendance table stores no location, IP, device or user agent, and the runtime can only read and insert", async () => {
  const { rows } = await admin.query(`SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'app' AND table_name = 'v2_site_attendance' ORDER BY ordinal_position`);
  const names = rows.map(row => row.column_name);
  assert.deepEqual(names, ["tenant_id", "job_id", "day", "person_kind", "crew_id", "builder_membership_id", "person_ref",
    "revision", "expected_version", "previous_revision", "command_id", "on_site", "note", "tapped_by_membership_id", "recorded_at"]);
  assert.equal(names.flatMap(name => name.split("_"))
    .filter(part => /^(lat|latitude|lon|lng|longitude|geo|location|coords?|ip|address|device|agent|gps|position)$/u.test(part)).length, 0);
  const { rows: [acl] } = await admin.query(`SELECT relrowsecurity AND relforcerowsecurity AS forced, relowner::regrole::text AS owner,
    has_table_privilege('jobguard_runtime',oid,'SELECT') AS can_read, has_table_privilege('jobguard_runtime',oid,'INSERT') AS can_insert,
    has_table_privilege('jobguard_runtime',oid,'UPDATE,DELETE,TRUNCATE') AS can_mutate,
    has_table_privilege('jobguard_identity',oid,'SELECT,INSERT,UPDATE,DELETE') AS identity_access,
    has_table_privilege('jobguard_worker',oid,'SELECT,INSERT,UPDATE,DELETE') AS worker_access,
    has_table_privilege('jobguard_infrastructure',oid,'SELECT,INSERT,UPDATE,DELETE') AS infra_access
    FROM pg_class WHERE oid=$1::regclass`, [attendanceTable]);
  assert.deepEqual(acl, { forced: true, owner: "jobguard_migration", can_read: true, can_insert: true, can_mutate: false,
    identity_access: false, worker_access: false, infra_access: false });
  // A request that carries a location (or any other extra field) is refused before anything is read or written.
  const { sessionId } = await signIn("builder");
  const today = await londonToday();
  for (const extra of [{ latitude: 51.5 }, { location: { lat: 51.5, lon: -0.1 } }, { userAgent: "phone" }, { ip: "192.0.2.1" }]) {
    await assert.rejects(attendanceApp(sessionId).record(jobId, tapCommand(today, extra)), { code: "SITE_ATTENDANCE_INVALID" });
  }
  await assert.rejects(attendanceApp(sessionId).record(jobId, tapCommand(today, { person: { kind: "builder", lat: 1 } })),
    { code: "SITE_ATTENDANCE_INVALID" });
});

test("F8: a replayed tap counts once, an edit is the next revision, and the day window is today and six days back", async () => {
  const { sessionId } = await signIn("builder");
  const attendance = attendanceApp(sessionId);
  const sam = await crewApp(sessionId).record(crewCommand({ displayName: "Sam Attendance" }));
  const today = await londonToday();
  const first = tapCommand(today, { person: { kind: "crew", crewId: sam.crewId } });
  const saved = await attendance.record(jobId, first);
  assert.equal(saved.revision, 1);
  assert.deepEqual(await attendance.record(jobId, first), saved, "an exact replay returns the first receipt");
  await Promise.all([attendance.record(jobId, first), attendance.record(jobId, first)]);
  const count = async () => (await admin.query(`SELECT count(*)::int AS count FROM ${attendanceTable}
    WHERE job_id = $1 AND crew_id = $2 AND day = $3::date`, [jobId, sam.crewId, today])).rows[0].count;
  assert.equal(await count(), 1, "a replayed tap counts once");
  await assert.rejects(attendance.record(jobId, { ...first, onSite: false }), { code: "SITE_ATTENDANCE_COMMAND_CONFLICT" });
  // One command id names one tap: reused on another of the firm's jobs, even concurrently, only one saves.
  const { draftJob } = await draftForPlan();
  await assert.rejects(attendance.record(draftJob, first), { code: "SITE_ATTENDANCE_COMMAND_CONFLICT" });
  const shared = tapCommand(today);
  const raced = await Promise.allSettled([attendance.record(jobId, shared), attendance.record(draftJob, shared),
    attendance.record(draftJob, { ...shared, note: "Changed" })]);
  assert.equal(raced.filter(result => result.status === "fulfilled").length, 1);
  for (const result of raced.filter(result => result.status === "rejected")) {
    assert.equal(result.reason.code, "SITE_ATTENDANCE_COMMAND_CONFLICT");
  }
  assert.equal((await admin.query(`SELECT count(*)::int AS count FROM ${attendanceTable} WHERE command_id = $1`,
    [shared.commandId])).rows[0].count, 1);
  const savedOn = raced.find(result => result.status === "fulfilled").value;
  // A second, different tap at the same version is stale; an edit names the current revision.
  await assert.rejects(attendance.record(jobId, tapCommand(today, { person: first.person })),
    { code: "SITE_ATTENDANCE_VERSION_CONFLICT" });
  const undo = await attendance.record(jobId, tapCommand(today, { person: first.person, expectedVersion: 1, onSite: false,
    note: "Went to another job" }));
  assert.equal(undo.revision, 2);
  assert.equal(await count(), 2, "the first revision is kept unchanged");
  const me = (await attendance.list(jobId, attendanceQuery)).records.some(entry => entry.personKind === "builder" &&
    entry.day === today) ? savedOn : await attendance.record(jobId, tapCommand(today));
  const view = await attendance.list(jobId, attendanceQuery);
  assert.equal(view.today, today);
  assert.equal(view.days.length, 7);
  assert.equal(view.days[0], today);
  const mine = view.records.filter(entry => entry.day === today);
  // Astra's conditions: one row per person per job and London day, from the latest revision, which keeps the undo.
  assert.equal(mine.filter(entry => entry.crewId === sam.crewId).length, 1);
  assert.deepEqual(mine.find(entry => entry.crewId === sam.crewId), { ...undo, recordedAt: undo.recordedAt });
  assert.equal(mine.find(entry => entry.crewId === sam.crewId).onSite, false);
  assert.equal(mine.find(entry => entry.personKind === "builder").personRef, view.me);
  assert.equal(me.personRef, view.me);
  assert.ok(view.crew.some(crew => crew.crewId === sam.crewId && crew.displayName === "Sam Attendance"));
  assert.equal(JSON.stringify(view.crew).includes("07700"), false, "crew phone numbers stay off the screen");
  // Six days back is allowed; a week back, tomorrow and a non-date are refused, also past the app check.
  const back = (await admin.query("SELECT ($1::date - 6)::text AS d, ($1::date - 7)::text AS w, ($1::date + 1)::text AS t",
    [today])).rows[0];
  assert.equal((await attendance.record(jobId, tapCommand(back.d))).revision, 1);
  for (const day of [back.w, back.t]) {
    await assert.rejects(attendance.record(jobId, tapCommand(day)), { code: "SITE_ATTENDANCE_DAY_OUT_OF_RANGE" });
  }
  await assert.rejects(attendance.record(jobId, tapCommand("2026-02-30")), { code: "SITE_ATTENDANCE_INVALID" });
});

test("F8: the second firm sees none of the builder's taps and can't tap on the job, and another firm's crew id is refused", async () => {
  const owner = await signIn("builder");
  const outsider = await signIn("second-builder");
  const today = await londonToday();
  await attendanceApp(owner.sessionId).record(jobId, tapCommand(today, { expectedVersion:
    (await attendanceApp(owner.sessionId).list(jobId, attendanceQuery)).records
      .find(entry => entry.personKind === "builder" && entry.day === today)?.revision ?? 0 }));
  const { rows: [row] } = await admin.query(`SELECT * FROM ${attendanceTable} WHERE job_id = $1 ORDER BY recorded_at DESC LIMIT 1`, [jobId]);
  // Firm A/B read check (rule 30) in the shared practice tenant and the second firm's real tenant.
  const { context: shared } = await authenticatePracticeSession(runtime, outsider.sessionId);
  assert.equal(shared.tenantId, DEMO_TENANT_ID);
  for (const scope of [shared, outsider.realContext]) {
    const query = (sql, params) => withTenant(runtime, scope, db => db.$client.query(sql, params));
    assert.equal((await query(`SELECT * FROM ${attendanceTable} WHERE job_id = $1`, [jobId])).rowCount, 0);
    assert.equal((await query(`SELECT * FROM ${attendanceTable}`)).rows.filter(r => r.job_id === jobId).length, 0);
    await assert.rejects(query(`INSERT INTO ${attendanceTable} (tenant_id, job_id, day, person_kind, builder_membership_id,
      revision, expected_version, command_id, on_site, tapped_by_membership_id) VALUES ($1, $2, $3::date, 'builder', $4, 1, 0, $5, true, $4)`,
    [row.tenant_id, jobId, today, randomUUID(), randomUUID()]), { code: "42501" });
    await assert.rejects(query(`UPDATE ${attendanceTable} SET note = 'x' WHERE job_id = $1`, [jobId]), { code: "42501" });
    await assert.rejects(query(`DELETE FROM ${attendanceTable} WHERE job_id = $1`, [jobId]), { code: "42501" });
  }
  await assert.rejects(attendanceApp(outsider.sessionId).list(jobId, attendanceQuery), { code: "NOT_FOUND" });
  await assert.rejects(attendanceApp(outsider.sessionId).record(jobId, tapCommand(today)), { code: "NOT_FOUND" });
  // The owner's own firm cannot change a saved row either.
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  await assert.rejects(withTenant(runtime, context, db => db.$client.query(
    `UPDATE ${attendanceTable} SET on_site = false WHERE job_id = $1`, [jobId])), { code: "42501" });

  // Another firm's crew record, or an unknown id, can't be tapped on this job, even past the app check.
  const theirs = await crewApp(outsider.sessionId).record(crewCommand({ displayName: "Their crew" }));
  for (const crewId of [theirs.crewId, randomUUID()]) {
    await assert.rejects(attendanceApp(owner.sessionId).record(jobId, tapCommand(today, { person: { kind: "crew", crewId } })),
      { code: "CREW_CONTACT_UNAVAILABLE" });
  }
  await assert.rejects(admin.query(`INSERT INTO ${attendanceTable} (tenant_id, job_id, day, person_kind, crew_id, revision,
    expected_version, command_id, on_site, tapped_by_membership_id) VALUES ($1, $2, $3::date, 'crew', $4, 1, 0, $5, true, $6)`,
  [row.tenant_id, jobId, today, theirs.crewId, randomUUID(), row.tapped_by_membership_id]),
  { code: "23503", message: /CREW_CONTACT_UNAVAILABLE/u });
  // "Me" is always the person who tapped it.
  await assert.rejects(admin.query(`INSERT INTO ${attendanceTable} (tenant_id, job_id, day, person_kind, builder_membership_id,
    revision, expected_version, command_id, on_site, tapped_by_membership_id) VALUES ($1, $2, $3::date, 'builder', $4, 1, 0, $5, true, $6)`,
  [row.tenant_id, jobId, today, randomUUID(), randomUUID(), row.tapped_by_membership_id]), { code: "23514" });
});

test("audit-chain: packages/db/src/v2-site-attendance-repository.ts#SiteAttendanceRepository.record", async () => {
  const { sessionId } = await signIn("builder");
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const attendance = attendanceApp(sessionId);
  const sam = await crewApp(sessionId).record(crewCommand({ displayName: "Sam Audit" }));
  const today = await londonToday();
  const before = (await attendanceEvents(jobId)).length;
  const command = tapCommand(today, { person: { kind: "crew", crewId: sam.crewId }, note: "Tiling the splashback" });
  const saved = await attendance.record(jobId, command);
  const events = (await attendanceEvents(jobId)).slice(before);
  assert.equal(events.length, 1, "audit-chain: event");
  const [event] = events;
  assert.equal(event.tenant_id, DEMO_TENANT_ID);
  assert.equal(event.actor_ref, `membership:${saved.tappedByMembershipId}`);
  assert.deepEqual(event.payload.references, { ...event.payload.references, commandId: command.commandId, jobId, day: today, personKind: "crew",
    personRef: sam.crewId, expectedVersion: "0", revision: "1", onSite: "true" });
  assert.equal("version" in event.payload.references, false);
  assert.match(event.payload.hashes.note, /^[a-f0-9]{64}$/u);
  assert.doesNotMatch(JSON.stringify(event.payload), /Tiling|Sam|07700/u, "references only: no note or crew details");

  assert.deepEqual(await attendance.record(jobId, command), saved);
  await Promise.all([attendance.record(jobId, command), attendance.record(jobId, command)]);
  assert.equal((await attendanceEvents(jobId)).length, before + 1, "audit-chain: replay");

  const next = tapCommand(today, { person: command.person, expectedVersion: 1, onSite: false });
  await assert.rejects(new SiteAttendanceRepository(failingAuditPool(runtime)).record(context, jobId, sessionId, next),
    { code: "FORCED" });
  const { rows: [{ count }] } = await admin.query(`SELECT count(*)::int AS count FROM ${attendanceTable} WHERE command_id = $1`,
    [next.commandId]);
  assert.equal(count, 0, "audit-chain: rollback");
  assert.equal((await attendanceEvents(jobId)).length, before + 1, "audit-chain: rollback");
  assert.equal((await attendance.record(jobId, next)).revision, 2);
  assert.equal((await attendanceEvents(jobId)).length, before + 2);
  await verifyTenantChain(DEMO_TENANT_ID);
});

test("F8: the attendance route answers the signed-in builder and refuses typed codes to everyone else", async () => {
  const { cookies } = await signIn("builder");
  const path = `/api/v2-backend/jobs/${jobId}/attendance`;
  const view = await json(await request(path, { cookies }));
  assert.equal(view.version, "v2-site-attendance.v1");
  assert.equal(view.days.length, 7);
  assert.equal((await json(await request(path), 401)).code, "UNAUTHENTICATED");
  for (const fake of ["not-a-session", randomUUID()]) {
    const response = await request(path, { cookies: `jg_session=${fake}` });
    assert.ok([401, 403].includes(response.status));
    assert.ok(["UNAUTHENTICATED", "FORBIDDEN", "TENANT_FORBIDDEN"].includes((await response.json()).code));
  }
  const outsider = await signIn("second-builder");
  assert.equal((await json(await request(path, { cookies: outsider.cookies }), 404)).code, "NOT_FOUND");
  const posted = await json(await request(path, { cookies, body: tapCommand(view.today, {
    expectedVersion: view.records.find(entry => entry.personKind === "builder" && entry.day === view.today)?.revision ?? 0 }) }), 201);
  assert.equal(posted.personKind, "builder");
  assert.equal((await json(await request(path, { cookies, body: { ...tapCommand(view.today), latitude: 51.5 } }), 400)).code,
    "SITE_ATTENDANCE_INVALID");
  assert.equal((await json(await request(path, { cookies: outsider.cookies, body: tapCommand(view.today) }), 404)).code,
    "NOT_FOUND");
  assert.equal((await request(`/jobs/${jobId}/records`, { cookies })).status, 200);
});

// V2-C6 (Q70): the builder adds a line to a priced quote before it is sent. The line is a new confirmed
// scope item with no price; it reaches the quote at the next draft save, so totals change only by its price.
const addLine = (description = "Skip or waste removal", changes = {}) => ({ version: "v2-quote-add-line.v1", commandId: randomUUID(),
  description, promptId: "waste", ...changes });
const addedScope = async jobRef => (await admin.query(`SELECT count(*)::int AS n FROM app.scope_identity WHERE job_id=$1`, [jobRef])).rows[0].n;
const lineAddedEvents = async jobRef => (await admin.query(`SELECT tenant_id, actor_ref, payload FROM app.audit_event
  WHERE subject_type='job' AND subject_ref=$1 AND event_type='v2.quote.line_added' ORDER BY sequence`, [jobRef])).rows;
async function c6Quote() {
  const plan = await draftForPlan();
  const { quote, quoteLines, parties } = createWorkspaceApplication({ pool: runtime, sessionId: plan.sessionId });
  const partyView = await parties.view({ sessionId: plan.sessionId }, plan.draftJob);
  await parties.command({ sessionId: plan.sessionId }, plan.draftJob, {
    version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(),
    expectedJobRevision: partyView.jobRevision, expectedBindingId: null,
    customer: { version: "customer.v1", type: "person", name: "Fictional C6 Customer", email: "customer@jobguard-v2.invalid", phone: "+447700900043" },
    customerRef: null, site: { version: "site.v1", addressLines: ["6 Pretend Parade"], town: "Sampleford", postcode: "ZY1 0AA" },
    savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
    payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
  });
  const latest = async () => (await quote.get(plan.draftJob)).revisions.at(-1);
  const preview = () => quote.preview(plan.draftJob, { version: "quote-preview-command.v1", recipient: "customer@jobguard-v2.invalid" });
  return { ...plan, quote, quoteLines, latest, preview };
}
const pricedLine = (receipt, changes = {}) => ({ id: randomUUID(), scopeItemId: receipt.scopeItemId, scopeRevisionId: receipt.scopeRevisionId,
  description: receipt.description, origin: "human", included: true, exclusionReason: null, quantity: "1", unit: "item",
  unitRatePence: null, discountPercent: "0", taxTreatment: M1_QUOTE_POLICY.taxTreatment, rateProvenance: null, category: null, region: null,
  ...changes });

test("C6 done when: a line added from a prompt is unpriced, blocks preview until priced, and adds exactly £240, £48 and £288", async () => {
  const { draftJob, lines, save, quoteLines, latest, preview, quote } = await c6Quote();
  const first = await latest();
  const receipt = await quoteLines.add(draftJob, addLine());
  assert.equal(receipt.replayed, false);
  const { scope } = await quote.get(draftJob);
  assert.deepEqual(scope.find(item => item.scopeItemId === receipt.scopeItemId),
    { ...scope.find(item => item.scopeItemId === receipt.scopeItemId), scopeRevisionId: receipt.scopeRevisionId,
      description: "Skip or waste removal" });
  assert.deepEqual((await latest()).id, first.id, "adding a line writes no quote revision");
  // The saved revision does not cover the new item, so nothing can be previewed from it.
  await assert.rejects(preview(), error => error.code === "QUOTE_NOT_ISSUABLE"
    && error.blockers.some(blocker => blocker.code === "missing_scope" && blocker.scopeItemId === receipt.scopeItemId));
  await save(1, [...lines, pricedLine(receipt)]);
  const unpriced = await latest();
  assert.equal(unpriced.revision, 2);
  assert.equal(unpriced.issuable, false, "an unpriced included line blocks issue");
  assert.equal(unpriced.lines.at(-1).origin, "human");
  // Plan check: the line reaches the editor unpriced. The scope row stores 0 only because scope revisions need a
  // number; the saved quote line keeps null, never that 0, and preview stays refused until it is priced or excluded.
  assert.equal((await quote.get(draftJob)).scope.find(item => item.scopeItemId === receipt.scopeItemId).unitRatePence, 0);
  assert.equal(unpriced.lines.at(-1).unitRatePence, null, "the added line is saved unpriced, not at the scope's 0");
  assert.equal(unpriced.lines.at(-1).rateProvenance, null);
  await assert.rejects(preview(), error => error.code === "QUOTE_NOT_ISSUABLE");
  await save(2, [...lines, pricedLine(receipt, { unitRatePence: 24000, rateProvenance: "entered" })]);
  const priced = await latest();
  assert.equal(priced.issuable, true);
  assert.deepEqual([priced.netPence - first.netPence, priced.taxPence - first.taxPence, priced.totalPence - first.totalPence],
    [24000, 4800, 28800]);
  const strip = line => ({ ...line, id: undefined });
  assert.deepEqual(priced.lines.slice(0, lines.length).map(strip), first.lines.map(strip), "every other line is unchanged");
  assert.ok((await preview()).view.documentId);
  const events = await lineAddedEvents(draftJob);
  assert.equal(events.length, 1);
  // 0758 (main's audit attribution) adds auditActorKind, auditActorRef and auditTrust to every audit's references.
  const { auditActorKind, auditActorRef, auditTrust, ...references } = events[0].payload.references;
  assert.deepEqual(references, { commandId: references.commandId, jobId: draftJob,
    scopeItemId: receipt.scopeItemId, scopeRevisionId: receipt.scopeRevisionId, promptId: "waste" });
  assert.deepEqual([auditActorKind, auditTrust], ["bound_member", "lower_trust"]);
  assert.match(auditActorRef, /^membership:[0-9a-f-]{36}$/u);
  assert.doesNotMatch(JSON.stringify(events), /Skip|waste removal/iu, "no description text in the audit");
  await verifyTenantChain(DEMO_TENANT_ID);
});

// A preview made before the add no longer covers every confirmed scope item, so the server refuses to send it
// (missing_scope, the check main already runs at preview, document and send). Saving and previewing again sends.
const sentRows = async jobRef => (await admin.query(`SELECT count(*)::int AS n FROM app.quote_send WHERE job_id=$1`, [jobRef])).rows[0].n;
const sendCommand = view => ({ version: "quote-send-command.v1", commandId: randomUUID(), documentId: view.documentId,
  contentHash: view.contentHash, recipient: "customer@jobguard-v2.invalid" });
test("C6 a preview made before the add cannot be sent; revision 2 previews and sends with the new line", async () => {
  const { draftJob, lines, save, quoteLines, preview, quote } = await c6Quote();
  const before = await preview();
  const receipt = await quoteLines.add(draftJob, addLine("Parking permit", { promptId: "parking" }));
  await assert.rejects(quote.issue(draftJob, sendCommand(before.view)), error => error.code === "QUOTE_NOT_ISSUABLE"
    && error.blockers.some(blocker => blocker.code === "missing_scope" && blocker.scopeItemId === receipt.scopeItemId));
  assert.equal(await sentRows(draftJob), 0, "the refused send wrote nothing");
  await save(1, [...lines, pricedLine(receipt, { unitRatePence: 4500, rateProvenance: "entered" })]);
  const after = await preview();
  assert.notEqual(after.view.documentId, before.view.documentId);
  assert.doesNotMatch(JSON.stringify(before.document), /Parking permit/u);
  assert.match(JSON.stringify(after.document), /Parking permit/u);
  await quote.issue(draftJob, sendCommand(after.view));
  assert.equal(await sentRows(draftJob), 1);
});

test("C6 an add racing a send: either the send goes without the line and the add refuses, or the add lands and the send refuses", async () => {
  const { draftJob, quoteLines, preview, quote } = await c6Quote();
  const { view } = await preview();
  const [sent, added] = await Promise.allSettled([quote.issue(draftJob, sendCommand(view)), quoteLines.add(draftJob, addLine())]);
  if (sent.status === "fulfilled") {
    assert.equal(added.status, "rejected");
    assert.equal(added.reason.code, "QUOTE_NOT_EDITABLE");
    assert.equal(await sentRows(draftJob), 1);
  } else {
    assert.equal(added.status, "fulfilled");
    assert.equal(sent.reason.code, "QUOTE_NOT_ISSUABLE");
    assert.equal(await sentRows(draftJob), 0);
  }
});

// Q97: a draft save read confirmed scope before it took the quote scope lock, so a save racing a line add could miss the
// new item and record issuable=true. The save now takes the lock first and sees the committed add.
// Holds the first transaction that runs `marker` at its COMMIT until released.
function q97HeldCommitPool(marker) {
  let gate = null;
  const pool = { query: (...args) => runtime.query(...args), async connect() {
    const client = await runtime.connect(), query = client.query.bind(client), release = client.release.bind(client);
    let approves = false;
    client.query = async (sql, ...rest) => {
      const text = typeof sql === "string" ? sql : sql?.text ?? "";
      if (marker.test(text)) approves = true;
      if (text === "COMMIT" && approves && gate) { const held = gate; gate = null; held.reached(); await held.open; }
      if (text === "COMMIT" || text === "ROLLBACK") approves = false;
      return query(sql, ...rest);
    };
    client.release = (...args) => { client.query = query; return release(...args); };
    return client;
  } };
  return { pool, hold() {
    let reached, release;
    const atCommit = new Promise(resolve => { reached = resolve; });
    const open = new Promise(resolve => { release = resolve; });
    gate = { reached, open };
    return { atCommit, release };
  } };
}
test("Q97 a quote save racing a line add waits for it, and is not issuable without the new line", async () => {
  const { draftJob, lines, save, latest, sessionId } = await c6Quote();
  assert.equal((await latest()).issuable, true);
  const held = q97HeldCommitPool(/INSERT\s+INTO\s+app\.scope_identity\b/iu);
  const gate = held.hold();
  // A: the add has confirmed its scope item and waits at COMMIT, holding the quote scope lock.
  const added = createWorkspaceApplication({ pool: held.pool, sessionId }).quoteLines.add(draftJob, addLine("Race skip"));
  let saved;
  try {
    await gate.atCommit;
    // B: a save of the old lines waits for A rather than reading the confirmed scope without A's item. Released only
    // once PostgreSQL shows B blocked on an advisory lock, so a slow start can't let B read after A commits.
    saved = save(1, lines).then(() => "saved", error => error.code);
    let blocked = false;
    for (let tries = 0; tries < 100 && !blocked; tries++) {
      blocked = (await admin.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted")).rowCount > 0;
      if (!blocked) await Promise.race([saved, new Promise(resolve => setTimeout(resolve, 100))]);
    }
    assert.ok(blocked, "the save waits on the quote scope lock the open line add holds");
  } finally {
    gate.release();
    await Promise.allSettled([added, saved]);
  }
  const receipt = await added;
  assert.equal(await saved, "saved");
  const after = await latest();
  assert.equal(after.revision, 2);
  assert.equal(after.issuable, false, "the save sees the committed add, so the new line blocks issue");
  assert.ok(after.blockers.some(blocker => blocker.code === "missing_scope" && blocker.scopeItemId === receipt.scopeItemId));
});

test("C6 after the quote is sent or accepted, add refuses QUOTE_NOT_EDITABLE and writes nothing", async () => {
  const { draftJob, quoteLines, preview, quote } = await c6Quote();
  await quote.issue(draftJob, sendCommand((await preview()).view));
  const before = [await addedScope(draftJob), (await lineAddedEvents(draftJob)).length];
  await assert.rejects(quoteLines.add(draftJob, addLine()), { code: "QUOTE_NOT_EDITABLE" });
  const { cookies } = await signIn("builder");
  assert.equal((await json(await request(`/api/v2-backend/jobs/${draftJob}/quotes/lines`, { cookies, body: addLine() }), 409)).code,
    "QUOTE_NOT_EDITABLE");
  assert.deepEqual([await addedScope(draftJob), (await lineAddedEvents(draftJob)).length], before);
});

test("C6 replay returns the same item, a changed body under the same command id conflicts, and a race adds one", async () => {
  const { draftJob, quoteLines } = await c6Quote();
  const command = addLine("Making good", { promptId: "making-good" });
  const [one, two] = await Promise.all([quoteLines.add(draftJob, command), quoteLines.add(draftJob, command)]);
  assert.deepEqual([one.scopeItemId, one.scopeRevisionId], [two.scopeItemId, two.scopeRevisionId]);
  assert.deepEqual([one.replayed, two.replayed].sort(), [false, true]);
  const replay = await quoteLines.add(draftJob, command);
  assert.deepEqual({ ...replay, replayed: false }, one.replayed ? { ...two, replayed: false } : one);
  await assert.rejects(quoteLines.add(draftJob, { ...command, description: "Making good twice" }), { code: "QUOTE_COMMAND_CONFLICT" });
  await assert.rejects(quoteLines.add(draftJob, { ...command, promptId: "parking" }), { code: "QUOTE_COMMAND_CONFLICT" });
  await assert.rejects(quoteLines.add(draftJob, { ...command, description: " " }), { code: "QUOTE_ADD_LINE_INVALID" });
  await assert.rejects(quoteLines.add(draftJob, { ...command, unitRatePence: 100 }), { code: "QUOTE_ADD_LINE_INVALID" });
  assert.equal((await lineAddedEvents(draftJob)).length, 1, "one event for one effect");
});

test("C6 an added line excluded with a reason lets the quote issue unpriced, and shows under exclusions", async () => {
  const { draftJob, lines, save, quoteLines, latest, preview } = await c6Quote();
  const receipt = await quoteLines.add(draftJob, addLine("Contingency", { promptId: "contingency" }));
  const first = await latest();
  await save(1, [...lines, pricedLine(receipt, { included: false, exclusionReason: "Customer will cover this" })]);
  const excluded = await latest();
  assert.equal(excluded.issuable, true);
  assert.equal(excluded.netPence, first.netPence, "an excluded line adds nothing");
  const { document } = await preview();
  assert.ok(document.exclusions.includes("Contingency: Customer will cover this"), "the reason reaches the document's exclusions");
  // A long description and reason are wrapped at word boundaries into entries that fit a PDF row, never cut.
  const long = await quoteLines.add(draftJob, addLine("Long ".repeat(100).trim(), { promptId: "contingency" }));
  await save(2, [...lines, pricedLine(receipt, { included: false, exclusionReason: "Customer will cover this" }),
    pricedLine(long, { included: false, exclusionReason: "Not part of this job" })]);
  const split = (await preview()).document.exclusions;
  const start = split.findIndex(entry => entry.startsWith("Long Long"));
  const entries = split.slice(start, split.findIndex((entry, index) => index >= start && entry.endsWith("this job")) + 1);
  assert.equal(entries.join(" "), `${long.description}: Not part of this job`);
  assert.ok(entries.every(entry => entry.length <= 84));
});

test("C6 the second firm gets 404 and sees none of the added rows; off local V2 the add refuses", async () => {
  const { draftJob, quoteLines } = await c6Quote();
  const receipt = await quoteLines.add(draftJob, addLine("Protection and cleaning", { promptId: "protection" }));
  const outsider = await signIn("second-builder");
  assert.equal((await json(await request(`/api/v2-backend/jobs/${draftJob}/quotes/lines`,
    { cookies: outsider.cookies, body: addLine() }), 404)).code, "NOT_FOUND");
  const outsiderLines = createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId }).quoteLines;
  await assert.rejects(outsiderLines.add(draftJob, addLine()), { code: "NOT_FOUND" });
  const { context } = await authenticatePracticeSession(runtime, outsider.sessionId);
  for (const scope of [outsider.realContext, context]) {
    const { rows } = await withTenant(runtime, scope, db => db.$client.query(`SELECT 1 FROM app.job j JOIN app.scope_identity s
      ON (s.tenant_id,s.job_id)=(j.tenant_id,j.id) WHERE s.id=$1`, [receipt.scopeItemId]));
    assert.equal(rows.length, 0, "rule 30: firm B reads none of firm A's added line");
  }
  const local = process.env.JOBGUARD_LOCAL_V2;
  delete process.env.JOBGUARD_LOCAL_V2;
  try { await assert.rejects(quoteLines.add(draftJob, addLine()), { code: "SYNTHETIC_MODE_REQUIRED" }); }
  finally { if (local !== undefined) process.env.JOBGUARD_LOCAL_V2 = local; }
});

// Q89 V2-FL-JOB (migration 2106): an imported job is the importing firm's own on app.job and on every table
// locked through a visible job. Firm A's draft becomes an imported copy of another of A's jobs (main's import
// shape: provenance 'imported', no session digest, a job_import_v3 row naming the source), written as admin
// because main's import definer refuses on the V2 database. A second copy has no import row and no owner.
async function flJobFixture() {
  const { draftJob: sourceJob, sessionId } = await draftForPlan();
  const { draftJob: importedJob } = await draftForPlan();
  const { draftJob: orphanJob } = await draftForPlan();
  const { rows: [{ digest }] } = await admin.query("SELECT practice_session_digest AS digest FROM app.job WHERE id = $1", [sourceJob]);
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(`UPDATE app.job SET provenance = 'imported', practice_session_digest = NULL, practice_scenario = NULL
      WHERE id = ANY($1::uuid[])`, [[importedJob, orphanJob]]);
    await client.query(`INSERT INTO app.job_import_v3 (tenant_id, id, job_id, source_job_id, session_digest, command_id,
      public_request_hash, fixture_id, snapshot, result, meter_exclusion_id, meter_reason, adopted_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'fictional-extension-v3', '{"lifecyclePoint":"live"}', $8, $9, 'ordinary_start_rule', now())`,
    [DEMO_TENANT_ID, randomUUID(), importedJob, sourceJob, digest, randomUUID(), "a".repeat(64),
      { jobId: importedJob, sourceJobId: sourceJob }, randomUUID()]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return { sourceJob, importedJob, orphanJob, sessionId };
}

test("Q89 V2-FL-JOB: an imported job and its rows are hidden from every other firm, on app.job and every job-locked table", async () => {
  const catalog = (await firmLockCatalog(admin)).filter(row => row.firm_policy && row.runtime_access);
  const direct = catalog.filter(row => row.kind === "direct").map(row => row.relation);
  const indirect = catalog.filter(row => row.kind === "indirect").map(row => row.relation);
  const outsider = await signIn("second-builder");
  const { context: other } = await authenticatePracticeSession(runtime, outsider.sessionId);
  const wholeCounts = async scope => Object.fromEntries(await Promise.all(["app.job", ...direct, ...indirect].map(async table =>
    [table, (await withTenant(runtime, scope, db => db.$client.query(`SELECT count(*)::int AS n FROM ${table}`))).rows[0].n])));
  const otherBefore = await wholeCounts(other);

  const { sourceJob, importedJob, orphanJob, sessionId } = await flJobFixture();
  const { context: owner } = await authenticatePracticeSession(runtime, sessionId);
  assert.equal(other.tenantId, owner.tenantId, "both firms' practice sessions share one backing tenant");
  const rowsOf = async (scope, table, job) => (await withTenant(runtime, scope, db =>
    db.$client.query(`SELECT count(*)::int AS n FROM ${table} WHERE job_id = $1`, [job]))).rows[0].n;
  const adminRows = async (table, job) => (await admin.query(`SELECT count(*)::int AS n FROM ${table} WHERE job_id = $1`, [job])).rows[0].n;
  const jobRow = async (scope, job) => (await withTenant(runtime, scope, db =>
    db.$client.query("SELECT 1 FROM app.job WHERE id = $1", [job]))).rowCount;

  // The fixture is real: the imported copy carries rows on several locked tables.
  const populated = (await Promise.all(direct.map(async table => [table, await adminRows(table, importedJob)])))
    .filter(([, n]) => n > 0).map(([table]) => table);
  assert.ok(populated.length >= 5, `imported job rows on ${populated.join(", ")}`);

  // The other firm sees nothing of the imported job, nor of the ownerless one.
  const leaks = [];
  for (const job of [importedJob, orphanJob]) {
    if (await jobRow(other, job)) leaks.push(`app.job:${job === importedJob ? "imported" : "orphan"}`);
    for (const table of direct) if (await rowsOf(other, table, job)) leaks.push(`${table}:${job === importedJob ? "imported" : "orphan"}`);
  }
  assert.deepEqual(leaks, [], "rows the second firm can read");
  assert.deepEqual(await wholeCounts(other), otherBefore, "the second firm sees no new row on any locked table, direct or indirect");
  // Writes (desktop Codex P2 on bd1160808): runtime has no UPDATE or DELETE on app.job, so a write is proved
  // through a child table runtime may INSERT into, locked through app.job. The owner's write lands; the other
  // firm's, and a write to the ownerless job, are refused by row-level security itself, not by a missing grant.
  const today = await londonToday();
  const tap = (scope, job) => withTenant(runtime, scope, db => db.$client.query(`INSERT INTO app.v2_site_attendance
    (tenant_id, job_id, day, person_kind, builder_membership_id, revision, expected_version, command_id, on_site, tapped_by_membership_id)
    VALUES ($1, $2, $3, 'builder', $4, 1, 0, $5, true, $4)`, [scope.tenantId, job, today, randomUUID(), randomUUID()]));
  const rlsRefused = error => error.code === "42501" && /row-level security/u.test(error.message);
  assert.equal((await admin.query("SELECT has_table_privilege('jobguard_runtime', 'app.v2_site_attendance', 'INSERT') AS ok")).rows[0].ok, true);
  assert.equal((await tap(owner, importedJob)).rowCount, 1, "the owner writes to its imported job");
  await assert.rejects(tap(other, importedJob), rlsRefused, "the other firm's write to the imported job");
  await assert.rejects(tap(owner, orphanJob), rlsRefused, "a write to the ownerless job");

  // The owning firm still reads its imported job and every row of it; its session job is unchanged.
  assert.equal(await jobRow(owner, importedJob), 1);
  assert.equal(await jobRow(owner, sourceJob), 1);
  for (const table of populated) {
    assert.equal(await rowsOf(owner, table, importedJob), await adminRows(table, importedJob), `${table} owner rows`);
    assert.equal(await rowsOf(owner, table, sourceJob), await adminRows(table, sourceJob), `${table} session rows`);
    assert.equal(await rowsOf(other, table, sourceJob), 0, `${table} session rows hidden`);
  }
  // Desktop P1 on aee9200f: the imported job's original capture text. The proposal points at the source, so the
  // catalog's job-bound walk doesn't reach app.capture_source; check the fixture's own source ids under both firms.
  const sourceIds = async job => (await admin.query("SELECT source_id FROM app.job_record_proposal WHERE job_id = $1", [job]))
    .rows.map(row => row.source_id);
  const sourcesSeen = async (scope, ids) => (await withTenant(runtime, scope, db =>
    db.$client.query("SELECT count(*)::int AS n FROM app.capture_source WHERE id = ANY($1::uuid[])", [ids]))).rows[0].n;
  const importedSources = await sourceIds(importedJob), orphanSources = await sourceIds(orphanJob);
  assert.ok(importedSources.length > 0 && orphanSources.length > 0, "both imported jobs have capture sources");
  assert.equal(await sourcesSeen(owner, importedSources), importedSources.length, "the owner reads its imported job's source");
  assert.equal(await sourcesSeen(other, importedSources), 0, "the other firm can't read the imported job's source");
  assert.equal(await sourcesSeen(owner, orphanSources), 0, "nobody reads the ownerless job's source");
  assert.equal(await sourcesSeen(other, await sourceIds(sourceJob)), 0, "nor another firm's session job's source");
  // Desktop P1 on db6a7cf6: the other firm can't claim the imported job's source with a proposal on its own job.
  const { capture: otherCapture } = createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId });
  const { jobId: otherJob } = await otherCapture.create({
    contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: randomUUID(),
    fixtureId: "v2-c2-draft-editing", source: { kind: "text", text: "JOB: The other firm's own job\nITEM: Paint a wall | QTY: 1 | UNIT: item | RATE: £95.00" },
  });
  const { rows: [claimed] } = await admin.query(`SELECT source_id, source_version, source_sha256, prompt_version, schema_version, model, proposal
    FROM app.job_record_proposal WHERE job_id = $1 LIMIT 1`, [importedJob]);
  await assert.rejects(withTenant(runtime, other, db => db.$client.query(`INSERT INTO app.job_record_proposal
      (id, tenant_id, capture_id, job_id, source_id, source_version, source_sha256, prompt_version, schema_version, model, proposal)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`, [randomUUID(), other.tenantId, randomUUID(), otherJob, claimed.source_id,
      claimed.source_version, claimed.source_sha256, claimed.prompt_version, claimed.schema_version, claimed.model, claimed.proposal])),
    error => error.code === "42501" && /V2_CAPTURE_SOURCE_CLAIMED/u.test(error.message), "a second firm's claim on the source");
  assert.equal(await sourcesSeen(other, [claimed.source_id]), 0, "the source stays hidden from the other firm");
  // Desktop P1 on db6a7cf6: a v3 import receipt names the imported job and its amounts; only the owner reads it.
  const receiptKey = `import-v3:${randomUUID()}`;
  await admin.query(`INSERT INTO app.command_receipt (command_id, tenant_id, command_type, semantic_key, request_hash, status,
    result, actor_membership_id, completed_at) SELECT $1, $2, 'job.adopt_in_flight', $3, $4, 'succeeded', $5, id, now()
    FROM app.membership WHERE tenant_id = $2 LIMIT 1`, [randomUUID(), DEMO_TENANT_ID, receiptKey, "d".repeat(64),
    { jobId: importedJob, sourceJobId: sourceJob, lines: [{ netPence: 19000 }] }]);
  const receipts = async scope => (await withTenant(runtime, scope, db => db.$client.query(
    "SELECT count(*)::int AS n FROM app.command_receipt WHERE semantic_key = $1", [receiptKey]))).rows[0].n;
  assert.deepEqual([await receipts(owner), await receipts(other)], [1, 0], "the v3 import receipt is the owner's only");
  // Desktop P1s on 20f02a35. As setWording and plantPhoto do, a test administrator writes these rows with triggers
  // skipped, in the shapes the real writers leave: a diary entry's receipt (keyed by its command id, holding the job id
  // and the note), and an import's decision, resolution and authorization (naming the job and its accepted net value).
  const asAdmin = async (sql, params) => {
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      const result = await client.query(sql, params);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };
  const { rows: [{ id: actorId }] } = await admin.query("SELECT id FROM app.membership WHERE tenant_id = $1 LIMIT 1", [DEMO_TENANT_ID]);
  const diaryCommand = randomUUID();
  await asAdmin(`INSERT INTO app.command_receipt (command_id, tenant_id, command_type, semantic_key, request_hash, status,
    result, actor_membership_id, completed_at) VALUES ($1, $2, 'job_source.diary', $6, $3, 'succeeded', $4, $5, now())`,
  [diaryCommand, DEMO_TENANT_ID, "e".repeat(64), { version: "job-source-intake-receipt.v1", jobId: importedJob, sourceKind: "diary",
    record: { text: "Fictional diary note on the imported job" } }, actorId, diaryCommand]);
  const diaryReceipts = async scope => (await withTenant(runtime, scope, db => db.$client.query(
    "SELECT count(*)::int AS n FROM app.command_receipt WHERE command_id = $1", [diaryCommand]))).rows[0].n;
  assert.deepEqual([await diaryReceipts(owner), await diaryReceipts(other)], [1, 0], "a diary entry's receipt is the owner's only");
  const [decisionId, resolutionId, authorizationId] = [randomUUID(), randomUUID(), randomUUID()];
  await asAdmin(`WITH d AS (INSERT INTO app.decision (id, tenant_id, subject_type, subject_ref, action_type)
      VALUES ($1, $4, 'job', $5, 'job.adopt_in_flight_v3') RETURNING id),
    r AS (INSERT INTO app.decision_resolution (id, tenant_id, decision_id, resolution, actor_membership_id)
      VALUES ($2, $4, $1, 'approved', $6) RETURNING id)
    INSERT INTO app.action_authorization (id, tenant_id, decision_id, resolution_id, actor_membership_id, action_type, content_hash,
      aggregate_revision, amount_pence, currency, policy_version, expires_at)
    VALUES ($3, $4, $1, $2, $6, 'job.adopt_in_flight_v3', $7, 0, 19000, 'GBP', 'synthetic_demo_import.v3', now() + interval '1 minute')`,
  [decisionId, resolutionId, authorizationId, DEMO_TENANT_ID, importedJob, actorId, "f".repeat(64)]);
  const companions = async scope => withTenant(runtime, scope, async db => {
    const count = async (table, id) => (await db.$client.query(`SELECT count(*)::int AS n FROM ${table} WHERE id = $1`, [id])).rows[0].n;
    return [await count("app.decision", decisionId), await count("app.decision_resolution", resolutionId),
      await count("app.action_authorization", authorizationId)];
  });
  assert.deepEqual(await companions(owner), [1, 1, 1], "the owner reads the import's decision, resolution and authorization");
  assert.deepEqual(await companions(other), [0, 0, 0], "the other firm reads none of them");
  // Desktop P1s on cc545ade. A finding evaluation's receipt names the job only in its semantic key and holds the
  // findings in its result; a quote send's and acceptance's decision names the quote document, not the job.
  const evaluateCommand = randomUUID();
  await asAdmin(`INSERT INTO app.command_receipt (command_id, tenant_id, command_type, semantic_key, request_hash, status,
    result, actor_membership_id, completed_at) VALUES ($1, $2, 'finding.evaluate', $3, $4, 'succeeded', $5, $6, now())`,
  [evaluateCommand, DEMO_TENANT_ID, `finding-evaluate:${importedJob}:${evaluateCommand}`, "d".repeat(64),
    { decisions: [{ jobLabel: "Fictional imported job", title: "Required proof missing" }] }, actorId]);
  const evaluateReceipts = async scope => (await withTenant(runtime, scope, db => db.$client.query(
    "SELECT count(*)::int AS n FROM app.command_receipt WHERE command_id = $1", [evaluateCommand]))).rows[0].n;
  assert.deepEqual([await evaluateReceipts(owner), await evaluateReceipts(other)], [1, 0],
    "a finding evaluation's receipt is the owner's only");
  const docsSeen = async scope => (await withTenant(runtime, scope, db => db.$client.query(
    "SELECT id FROM app.quote_document_version"))).rows.map(row => row.id);
  const otherDocs = new Set(await docsSeen(other));
  const ownDoc = (await docsSeen(owner)).find(id => !otherDocs.has(id));
  assert.ok(ownDoc, "the owner has a quote document the other firm can't see");
  for (const [action, amount] of [["quote.send", null], ["quote.accept", 120000]]) {
    const [quoteDecision, quoteResolution, quoteAuthorization] = [randomUUID(), randomUUID(), randomUUID()];
    await asAdmin(`WITH d AS (INSERT INTO app.decision (id, tenant_id, subject_type, subject_ref, action_type)
        VALUES ($1, $4, 'quote_document', $5, $7) RETURNING id),
      r AS (INSERT INTO app.decision_resolution (id, tenant_id, decision_id, resolution, actor_membership_id)
        VALUES ($2, $4, $1, 'approved', $6) RETURNING id)
      INSERT INTO app.action_authorization (id, tenant_id, decision_id, resolution_id, actor_membership_id, action_type, content_hash,
        aggregate_revision, amount_pence, currency, policy_version, expires_at)
      VALUES ($3, $4, $1, $2, $6, $7, $8, 0, $9, CASE WHEN $9::bigint IS NULL THEN NULL ELSE 'GBP' END, 'synthetic_demo.v1',
        now() + interval '1 minute')`,
    [quoteDecision, quoteResolution, quoteAuthorization, DEMO_TENANT_ID, ownDoc, actorId, action, "c".repeat(64), amount]);
    const quoteRows = async scope => withTenant(runtime, scope, async db => {
      const count = async (table, id) => (await db.$client.query(`SELECT count(*)::int AS n FROM ${table} WHERE id = $1`, [id])).rows[0].n;
      return [await count("app.decision", quoteDecision), await count("app.decision_resolution", quoteResolution),
        await count("app.action_authorization", quoteAuthorization)];
    });
    assert.deepEqual(await quoteRows(owner), [1, 1, 1], `the owner reads its ${action} decision, resolution and authorization`);
    assert.deepEqual(await quoteRows(other), [0, 0, 0], `the other firm reads none of the ${action} rows`);
    if (action !== "quote.send") continue;
    // Desktop P1 on bb463056: the send's outbox row holds the recipient and the rendered document, and has its own read
    // grant. Planted in the shape a quote send leaves, with one attempt.
    const [outboxId, attemptId] = [randomUUID(), randomUUID()];
    await asAdmin(`WITH o AS (INSERT INTO app.action_outbox (id, tenant_id, authorization_id, adapter, provider_effect_key,
        action_type, recipient, content_hash, immutable_content, aggregate_revision, policy_version, authorization_expires_at,
        status) VALUES ($1, $3, $4, 'fake_email', $5, 'quote.send', 'customer@jobguard-v2.invalid', $6,
        'Fictional rendered quote for the owner firm', 0, 'synthetic_demo.v1', now() + interval '1 minute', 'succeeded')
        RETURNING id)
      INSERT INTO app.action_attempt (id, tenant_id, action_id, attempt_number, outcome, provider_reference)
      VALUES ($2, $3, $1, 1, 'succeeded', 'fake-provider-reference')`,
    [outboxId, attemptId, DEMO_TENANT_ID, quoteAuthorization, `quote-send:${outboxId}`, "a".repeat(64)]);
    const sendRows = async scope => withTenant(runtime, scope, async db => {
      const count = async (table, id) => (await db.$client.query(`SELECT count(*)::int AS n FROM ${table} WHERE id = $1`, [id])).rows[0].n;
      return [await count("app.action_outbox", outboxId), await count("app.action_attempt", attemptId)];
    });
    assert.deepEqual(await sendRows(owner), [1, 1], "the owner reads its quote send's outbox row and attempt");
    assert.deepEqual(await sendRows(other), [0, 0], "the other firm reads neither");
  }
  // Desktop P1 on bb463056: a finding dismissal's receipt is keyed by the fingerprint and names only the decision.
  const [findingDecision, findingId] = [randomUUID(), randomUUID()];
  // Its own fingerprint: Q96 later copies the imported job's findings, and a fingerprint is unique in the tenant.
  const fingerprint = createHash("sha256").update(findingId).digest("hex");
  await asAdmin(`WITH d AS (INSERT INTO app.decision (id, tenant_id, subject_type, subject_ref, action_type)
      VALUES ($1, $3, 'job_finding', $2::text, 'finding.resolve') RETURNING id)
    INSERT INTO app.job_finding (id, tenant_id, job_id, decision_id, fingerprint, kind, classification, title, detail,
      subject_ref, action_type, snapshot_revision) VALUES ($2::uuid, $3, $4::uuid, $1, $5, 'required_proof', 'mandatory',
      'Required proof missing', 'Fictional finding on the imported job', $4::text, 'finding.resolve', 0)`,
  [findingDecision, findingId, DEMO_TENANT_ID, importedJob, fingerprint]);
  const dismissCommand = randomUUID();
  await asAdmin(`INSERT INTO app.command_receipt (command_id, tenant_id, command_type, semantic_key, request_hash, status,
    result, actor_membership_id, completed_at) VALUES ($1, $2, 'finding.resolve', $3, $4, 'succeeded', $5, $6, now())`,
  [dismissCommand, DEMO_TENANT_ID, `dismiss:${fingerprint}`, "8".repeat(64),
    { decisionId: findingDecision, resolution: "dismissed", authorizedAction: false }, actorId]);
  const dismissReceipts = async scope => (await withTenant(runtime, scope, db => db.$client.query(
    "SELECT count(*)::int AS n FROM app.command_receipt WHERE command_id = $1", [dismissCommand]))).rows[0].n;
  assert.deepEqual([await dismissReceipts(owner), await dismissReceipts(other)], [1, 0],
    "a finding dismissal's receipt is the owner's only");
  // The planted finding goes again, so Q96 (which copies one row of each table onto its own imported job) never meets
  // a fingerprint it can't copy: a finding's fingerprint is unique in the tenant.
  await asAdmin("DELETE FROM app.job_finding WHERE id = $1", [findingId]);
  // Desktop P1 on bb463056: a merchant order's and a recovery message's approval name the order revision or the message,
  // not the job. Planted on the imported job, with the approval's decision, resolution and authorization.
  const [orderDraft, orderRevision, recoveryMessage] = [randomUUID(), randomUUID(), randomUUID()];
  await asAdmin(`WITH d AS (INSERT INTO app.purchase_order_draft (id, tenant_id, job_id, requirement_id)
      VALUES ($1, $3, $4, $5) RETURNING id)
    INSERT INTO app.purchase_order_revision (id, tenant_id, job_id, draft_id, revision, quantity_decimal, unit_price_pence,
      order_net_pence, agreed_net_pence, recipient, required_date, authority_hash)
    VALUES ($2, $3, $4, $1, 1, '12', 450, 5400, 5400, 'merchant@jobguard-v2.invalid', current_date + 7, $6)`,
  [orderDraft, orderRevision, DEMO_TENANT_ID, importedJob, randomUUID(), "7".repeat(64)]);
  const { rows: [message] } = await admin.query("SELECT * FROM app.recovery_message LIMIT 1");
  for (const [subjectType, subjectRef] of [["purchase_order", orderRevision], ...(message ? [["recovery_message", recoveryMessage]] : [])]) {
    if (subjectType === "recovery_message") {
      await asAdmin(`INSERT INTO app.recovery_message SELECT (jsonb_populate_record(m, jsonb_build_object('id', $1::uuid,
        'job_id', $2::uuid, 'command_id', $5::uuid, 'case_id', $6::uuid))).* FROM app.recovery_message m WHERE m.tenant_id = $3 AND m.id = $4`,
      [recoveryMessage, importedJob, message.tenant_id, message.id, randomUUID(), randomUUID()]);
    }
    const [d, r, a] = [randomUUID(), randomUUID(), randomUUID()];
    await asAdmin(`WITH d AS (INSERT INTO app.decision (id, tenant_id, subject_type, subject_ref, action_type)
        VALUES ($1, $4, $5::text, $6::text, $5::text || '.approve') RETURNING id),
      r AS (INSERT INTO app.decision_resolution (id, tenant_id, decision_id, resolution, actor_membership_id)
        VALUES ($2, $4, $1, 'approved', $7) RETURNING id)
      INSERT INTO app.action_authorization (id, tenant_id, decision_id, resolution_id, actor_membership_id, action_type, content_hash,
        aggregate_revision, amount_pence, currency, policy_version, expires_at)
      VALUES ($3, $4, $1, $2, $7, $5::text || '.approve', $8, 0, 5400, 'GBP', 'synthetic_demo.v1', now() + interval '1 minute')`,
    [d, r, a, DEMO_TENANT_ID, subjectType, subjectRef, actorId, "6".repeat(64)]);
    const rows = async scope => withTenant(runtime, scope, async db => {
      const count = async (table, id) => (await db.$client.query(`SELECT count(*)::int AS n FROM ${table} WHERE id = $1`, [id])).rows[0].n;
      return [await count("app.decision", d), await count("app.decision_resolution", r), await count("app.action_authorization", a)];
    });
    assert.deepEqual(await rows(owner), [1, 1, 1], `the owner reads its ${subjectType} approval`);
    assert.deepEqual(await rows(other), [0, 0, 0], `the other firm reads none of the ${subjectType} approval rows`);
  }
  const sendCommand = randomUUID();
  await asAdmin(`INSERT INTO app.command_receipt (command_id, tenant_id, command_type, semantic_key, request_hash, status,
    result, actor_membership_id, completed_at) VALUES ($1, $2, 'quote.send', $3, $4, 'succeeded', $5, $6, now())`,
  [sendCommand, DEMO_TENANT_ID, `quote-send:${ownDoc}:fl-job`, "b".repeat(64), { documentId: ownDoc,
    recipient: "customer@jobguard-v2.invalid" }, actorId]);
  const sendReceipts = async scope => (await withTenant(runtime, scope, db => db.$client.query(
    "SELECT count(*)::int AS n FROM app.command_receipt WHERE command_id = $1", [sendCommand]))).rows[0].n;
  assert.deepEqual([await sendReceipts(owner), await sendReceipts(other)], [1, 0], "a quote send's receipt is the owner's only");
  // A claim made before 2106's one-firm trigger: the other firm's proposal already names the imported job's source.
  // Both firms then lose the source (it fails closed) and nothing is deleted; with the claim gone, the owner reads it again.
  const ownerSees = await sourcesSeen(owner, [claimed.source_id]);
  assert.equal(ownerSees, 1, "the owner reads its own job's source");
  const planted = randomUUID();
  await asAdmin(`INSERT INTO app.job_record_proposal (id, tenant_id, capture_id, job_id, source_id, source_version, source_sha256,
      prompt_version, schema_version, model, proposal) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
  [planted, DEMO_TENANT_ID, randomUUID(), otherJob, claimed.source_id, claimed.source_version, claimed.source_sha256,
    claimed.prompt_version, claimed.schema_version, claimed.model, claimed.proposal]);
  try {
    assert.deepEqual([await sourcesSeen(owner, [claimed.source_id]), await sourcesSeen(other, [claimed.source_id])], [0, 0],
      "a source two firms' jobs claim is hidden from both");
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.capture_source WHERE id = $1", [claimed.source_id])).rows[0].n, 1,
      "the source is kept for reconciliation");
  } finally {
    await asAdmin("DELETE FROM app.job_record_proposal WHERE id = $1", [planted]);
  }
  assert.equal(await sourcesSeen(owner, [claimed.source_id]), 1);
  // Desktop P1 #4 on bb463056 (Q100, folded here): the import's audit event names the imported job and its source.
  // Written through the real append path as the owner, in the v3 writer's shape, with an event that names only the
  // import's decision beside it.
  const [importEvent, decisionEvent] = await withTenant(runtime, owner, db => appendAuditBatch(db, [
    { id: randomUUID(), version: "audit.v1", actorRef: `membership:${actorId}`, eventType: "job.imported_baseline_attested",
      subjectType: "job", subjectRef: importedJob, payload: { references: { sourceJobId: sourceJob, baselineId: randomUUID() },
        hashes: { baselineHash: "c".repeat(64) }, classifications: { action: "commercial" } } },
    { id: randomUUID(), version: "audit.v1", actorRef: `membership:${actorId}`, eventType: "decision.recorded",
      subjectType: "decision", subjectRef: decisionId, payload: { references: { authorization: authorizationId } } },
  ]));
  const eventsOn = async (scope, ids) => (await withTenant(runtime, scope, db => db.$client.query(
    "SELECT count(*)::int AS n FROM app.audit_event WHERE id = ANY($1::uuid[])", [ids]))).rows[0].n;
  assert.deepEqual([await eventsOn(owner, [importEvent.id, decisionEvent.id]), await eventsOn(other, [importEvent.id, decisionEvent.id])],
    [2, 0], "the import's audit events are the owner's only");
  const jobEvents = async scope => (await withTenant(runtime, scope, db => db.$client.query(
    "SELECT count(*)::int AS n FROM app.audit_event WHERE subject_ref = $1", [importedJob]))).rows[0].n;
  const allJobEvents = (await admin.query("SELECT count(*)::int AS n FROM app.audit_event WHERE subject_ref = $1", [importedJob])).rows[0].n;
  assert.ok(allJobEvents > 1, "the imported job has its own history too");
  assert.deepEqual([await jobEvents(owner), await jobEvents(other)], [allJobEvents, 0], "every event on the imported job is the owner's only");
  // The export still verifies the whole chain: the other firm's read cuts the owner's events to stubs, and the chain holds.
  const chainFor = scope => withTenant(runtime, scope, async db => (await db.$client.query(`SELECT id, version, actor_ref AS "actorRef",
      event_type AS "eventType", subject_type AS "subjectType", subject_ref AS "subjectRef", payload, tenant_id AS "tenantId",
      sequence::int, occurred_at AS "occurredAt", payload_hash AS "payloadHash", previous_hash AS "previousHash", event_hash AS "eventHash", redacted
    FROM app.v2_audit_chain($1)`, [scope.tenantId])).rows);
  const { rows: [{ n: tenantEvents }] } = await admin.query("SELECT count(*)::int AS n FROM app.audit_event WHERE tenant_id = $1", [DEMO_TENANT_ID]);
  const asChain = rows => rows.map(({ redacted, ...event }) => redacted
    ? { redacted: true, tenantId: event.tenantId, sequence: event.sequence, previousHash: event.previousHash, eventHash: event.eventHash } : event);
  for (const [scope, label] of [[other, "other firm"], [owner, "owner"]]) {
    const rows = await chainFor(scope);
    assert.ok(rows.length >= tenantEvents, `${label}: the chain is whole`);
    const stub = rows.find(row => row.sequence === importEvent.sequence);
    if (scope === other) {
      assert.deepEqual(Object.entries(stub).filter(([, value]) => value !== null).map(([key]) => key).sort(),
        ["eventHash", "previousHash", "redacted", "sequence", "tenantId"], "the other firm's copy of the import event is hashes only");
    } else assert.equal(stub.redacted, false, "the owner reads its own import event in full");
    verifyAuditChain(asChain(rows));
  }
  await assert.rejects(withTenant(runtime, other, db => db.$client.query("SELECT * FROM app.v2_audit_chain($1)", [randomUUID()])),
    error => error.code === "42501", "the chain is only the bound tenant's");
  // Q98's catalog: a customer revision holds the name and contact details and a site revision the address. The imported
  // job's party revisions are the owner's only.
  let { rows: [binding] } = await admin.query("SELECT customer_revision_id, site_revision_id FROM app.job_party_binding WHERE job_id = $1 LIMIT 1", [importedJob]);
  if (!binding) {
    const [c, cr, st, sr, b] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await asAdmin(`WITH c AS (INSERT INTO app.customer (tenant_id, id) VALUES ($1, $2) RETURNING id),
        cr AS (INSERT INTO app.customer_revision (tenant_id, id, customer_id, revision, payload) VALUES ($1, $3, $2, 1,
          '{"version":"customer.v1","name":"Fictional Imported Customer","type":"person","email":"imported-customer@jobguard-v2.invalid"}') RETURNING id),
        s AS (INSERT INTO app.site (tenant_id, id) VALUES ($1, $4) RETURNING id),
        sr AS (INSERT INTO app.site_revision (tenant_id, id, site_id, revision, payload, match_key) VALUES ($1, $5, $4, 1,
          '{"version":"site.v1","addressLines":["9 Fictional Imported Road"],"town":"London","postcode":"SW1A 1AA"}', '[]') RETURNING id)
      INSERT INTO app.job_party_binding (tenant_id, id, job_id, revision, customer_id, customer_revision_id, paying_party_id,
        paying_party_revision_id, site_id, site_revision_id, provenance)
      SELECT $1, $6, j.id, j.revision, $2, $3, $2, $3, $4, $5, 'backfilled_synthetic_fixture' FROM app.job j WHERE j.tenant_id = $1 AND j.id = $7`,
    [DEMO_TENANT_ID, c, cr, st, sr, b, importedJob]);
    binding = { customer_revision_id: cr, site_revision_id: sr };
  }
  const partyRows = async scope => withTenant(runtime, scope, async db => [
    (await db.$client.query("SELECT count(*)::int AS n FROM app.customer_revision WHERE id = $1", [binding.customer_revision_id])).rows[0].n,
    (await db.$client.query("SELECT count(*)::int AS n FROM app.site_revision WHERE id = $1", [binding.site_revision_id])).rows[0].n]);
  assert.deepEqual(await partyRows(owner), [1, 1], "the owner reads its imported job's customer and site");
  assert.deepEqual(await partyRows(other), [0, 0], "the other firm reads neither");
  // Pre-review P1 on 582c31f6: creating, revising and binding are separate commands, so a party can stay unbound. A
  // customer created on the imported job, then revised, and a site created there, none of them bound: each is the
  // owner's through the job.parties event that names the job, and the other firm reads none. A party nothing links to a
  // job is nobody's.
  const [loneCustomer, loneSite, strayCustomer] = [randomUUID(), randomUUID(), randomUUID()];
  const [firstRevision, secondRevision, siteRevision, strayRevision] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await asAdmin(`WITH c AS (INSERT INTO app.customer (tenant_id, id) VALUES ($1, $2), ($1, $6) RETURNING id),
      cr AS (INSERT INTO app.customer_revision (tenant_id, id, customer_id, revision, payload) VALUES
        ($1, $3, $2, 1, '{"version":"customer.v1","name":"Fictional Unbound Customer","type":"person","email":"unbound@jobguard-v2.invalid"}'),
        ($1, $4, $2, 2, '{"version":"customer.v1","name":"Fictional Unbound Customer","type":"person","email":"revised@jobguard-v2.invalid"}'),
        ($1, $7, $6, 1, '{"version":"customer.v1","name":"Fictional Stray Customer","type":"person","email":"stray@jobguard-v2.invalid"}') RETURNING id),
      s AS (INSERT INTO app.site (tenant_id, id) VALUES ($1, $5) RETURNING id)
    INSERT INTO app.site_revision (tenant_id, id, site_id, revision, payload, match_key) VALUES ($1, $8, $5, 1,
      '{"version":"site.v1","addressLines":["3 Fictional Unbound Lane"],"town":"London","postcode":"SW1A 1AA"}', '[]')`,
  [DEMO_TENANT_ID, loneCustomer, firstRevision, secondRevision, loneSite, strayCustomer, strayRevision, siteRevision]);
  const partyEvent = (action, identityId) => ({ id: randomUUID(), version: "audit.v1", actorRef: `membership:${actorId}`,
    eventType: `job.parties.${action}`, subjectType: "job", subjectRef: importedJob,
    payload: { references: { commandId: randomUUID(), identityId }, hashes: { request: "b".repeat(64) }, classifications: { action: "operational" } } });
  await withTenant(runtime, owner, db => appendAuditBatch(db, [partyEvent("create_customer", loneCustomer),
    partyEvent("revise_customer", loneCustomer), partyEvent("create_site", loneSite)]));
  const unbound = async scope => withTenant(runtime, scope, async db => [
    (await db.$client.query("SELECT count(*)::int AS n FROM app.customer_revision WHERE customer_id = $1", [loneCustomer])).rows[0].n,
    (await db.$client.query("SELECT count(*)::int AS n FROM app.site_revision WHERE site_id = $1", [loneSite])).rows[0].n,
    (await db.$client.query("SELECT count(*)::int AS n FROM app.customer_revision WHERE customer_id = $1", [strayCustomer])).rows[0].n]);
  assert.deepEqual(await unbound(owner), [2, 1, 0], "the owner reads its unbound customer's two revisions and its unbound site; nobody reads the stray");
  assert.deepEqual(await unbound(other), [0, 0, 0], "the other firm reads none of them");
  // Desktop P1 on 7068b0f7: a due recovery follow-up's reminder approval. Its decision names "<follow-up>:<period>",
  // its authorization the recipient and amount, its outbox row the message, and its receipt is keyed by the message.
  // A second decision is reached only through recovery_follow_up_due, a job table that names it.
  const [followUp, dueDecision, approval, approvalResolution, approvalAuthorization, approvalOutbox, approvalCommand] =
    Array.from({ length: 7 }, () => randomUUID());
  await asAdmin(`INSERT INTO app.recovery_follow_up (id, tenant_id, job_id, case_id, run_id, source_message_id, source_message_sequence,
      case_revision, case_event_sequence, created_tick, due_tick, due_after_ticks, fixture_version, command_id, request_hash,
      actor_membership_id, environment) VALUES ($1, $2, $3, $4, $5, $6, 1, 1, 1, 0, 1, 1, 'recovery-follow-up-fixture.v1', $7, $8, $9, 'synthetic_demo')`,
  [followUp, DEMO_TENANT_ID, importedJob, randomUUID(), randomUUID(), randomUUID(), randomUUID(), "5".repeat(64), actorId]);
  await asAdmin(`WITH d AS (INSERT INTO app.decision (id, tenant_id, subject_type, subject_ref, action_type) VALUES
        ($1, $3, 'recovery_follow_up', $4::text, 'recovery.follow_up.approve_reminder'),
        ($2, $3, 'recovery_follow_up', $5::text, 'recovery.follow_up.approve_reminder') RETURNING id)
    INSERT INTO app.recovery_follow_up_due (tenant_id, job_id, case_id, follow_up_id, period, decision_id, due_tick, clock_tick, environment)
    VALUES ($3, $6::uuid, $7, $8, 1, $2, 1, 1, 'synthetic_demo')`,
  [approval, dueDecision, DEMO_TENANT_ID, `${followUp}:1`, `${randomUUID()}:1`, importedJob, randomUUID(), randomUUID()]);
  await asAdmin(`WITH r AS (INSERT INTO app.decision_resolution (id, tenant_id, decision_id, resolution, actor_membership_id)
        VALUES ($1, $3, $4, 'approved', $5) RETURNING id),
      a AS (INSERT INTO app.action_authorization (id, tenant_id, decision_id, resolution_id, actor_membership_id, action_type, recipient,
        content_hash, aggregate_revision, amount_pence, currency, policy_version, expires_at)
        VALUES ($2, $3, $4, $1, $5, 'recovery.follow_up.approve_reminder', 'payer@jobguard-v2.invalid', $6, 1, 4200, 'GBP',
          'synthetic_demo.v1', now() + interval '1 minute') RETURNING id)
    INSERT INTO app.action_outbox (id, tenant_id, authorization_id, adapter, provider_effect_key, action_type, recipient, content_hash,
      immutable_content, aggregate_revision, amount_pence, currency, policy_version, authorization_expires_at, status)
    VALUES ($7, $3, $2, 'fake_email', $8, 'recovery.follow_up.approve_reminder', 'payer@jobguard-v2.invalid', $6,
      'Fictional reminder for the owner firm', 1, 4200, 'GBP', 'synthetic_demo.v1', now() + interval '1 minute', 'succeeded')`,
  [approvalResolution, approvalAuthorization, DEMO_TENANT_ID, approval, actorId, "4".repeat(64), approvalOutbox, `reminder:${approvalOutbox}`]);
  await asAdmin(`INSERT INTO app.command_receipt (command_id, tenant_id, command_type, semantic_key, request_hash, status, result,
    actor_membership_id, completed_at) VALUES ($1, $2, 'recovery.follow_up.approve_reminder', $3, $4, 'succeeded', $5, $6, now())`,
  [approvalCommand, DEMO_TENANT_ID, `recovery-follow-up-approve:${randomUUID()}`, "3".repeat(64),
    { outboxActionId: approvalOutbox, authorizationId: approvalAuthorization }, actorId]);
  const reminderRows = async scope => withTenant(runtime, scope, async db => {
    const count = async (sql, id) => (await db.$client.query(sql, [id])).rows[0].n;
    return [await count("SELECT count(*)::int AS n FROM app.decision WHERE id = $1", approval),
      await count("SELECT count(*)::int AS n FROM app.decision WHERE id = $1", dueDecision),
      await count("SELECT count(*)::int AS n FROM app.action_authorization WHERE id = $1", approvalAuthorization),
      await count("SELECT count(*)::int AS n FROM app.action_outbox WHERE id = $1", approvalOutbox),
      await count("SELECT count(*)::int AS n FROM app.command_receipt WHERE command_id = $1", approvalCommand)];
  });
  assert.deepEqual(await reminderRows(owner), [1, 1, 1, 1, 1], "the owner reads its reminder approval, its due decision, authorization, outbox row and receipt");
  assert.deepEqual(await reminderRows(other), [0, 0, 0, 0, 0], "the other firm reads none of them");
  // The planted follow-up and its due row go again, as the finding did, so Q96 copies the job tables it always has.
  await asAdmin("DELETE FROM app.recovery_follow_up_due WHERE follow_up_id = $1 OR decision_id = $2", [followUp, dueDecision]);
  await asAdmin("DELETE FROM app.recovery_follow_up WHERE id = $1", [followUp]);
  // Desktop P1 on 7068b0f7: a capture source no proposal claims is nobody's in the practice tenant.
  const unclaimedSource = randomUUID();
  const sourceText = "Fictional capture text no proposal claims";
  await asAdmin(`INSERT INTO app.capture_source (id, tenant_id, kind, content_bytes, content_text, sha256, audio_byte_length)
    VALUES ($1, $2, 'text', $3, $4, $5, 0)`, [unclaimedSource, DEMO_TENANT_ID, Buffer.from(sourceText),
    sourceText, createHash("sha256").update(sourceText).digest("hex")]);
  assert.deepEqual([await sourcesSeen(owner, [unclaimedSource]), await sourcesSeen(other, [unclaimedSource])], [0, 0],
    "an unclaimed source is hidden from both firms");
  // Desktop P1 on cb445907: a saved audit export is the firm that saved it's only; one saved with no firm is nobody's.
  const savedExport = async (scope, id) => withTenant(runtime, scope, async db => {
    await appendAuditBatch(db, [{ id, version: "audit.v1", actorRef: `membership:${actorId}`, eventType: "audit.export.created",
      subjectType: "audit-export", subjectRef: id, payload: { references: { environment: "synthetic_demo" }, classifications: { action: "security" } } }]);
    await db.$client.query(`INSERT INTO app.audit_export (tenant_id, id, actor_membership_id, created_at, entry_count, head_hash, file)
      VALUES ($1, $2, $3, now(), 1, $4, '{"version":"audit-export-file.v1","entries":["Fictional hidden event"]}')`,
    [DEMO_TENANT_ID, id, actorId, "6".repeat(64)]);
  });
  const ownerExport = randomUUID();
  await savedExport(owner, ownerExport);
  // A firmless export, as one saved before 2106 would be, on an existing event (the chain is left as it is).
  const { rows: [{ id: legacyExport }] } = await asAdmin(`INSERT INTO app.audit_export (tenant_id, id, actor_membership_id,
      created_at, entry_count, head_hash, file, v2_firm_key)
    SELECT e.tenant_id, e.id, $2, now(), 1, $3, '{"version":"audit-export-file.v1"}', NULL FROM app.audit_event e
    WHERE e.tenant_id = $1 AND NOT EXISTS (SELECT FROM app.audit_export x WHERE (x.tenant_id, x.id) = (e.tenant_id, e.id))
    ORDER BY e.sequence LIMIT 1 RETURNING id`, [DEMO_TENANT_ID, actorId, "7".repeat(64)]);
  const exportsSeen = async scope => withTenant(runtime, scope, async db => [
    (await db.$client.query("SELECT count(*)::int AS n FROM app.audit_export WHERE id = $1", [ownerExport])).rows[0].n,
    (await db.$client.query("SELECT count(*)::int AS n FROM app.audit_export WHERE id = $1", [legacyExport])).rows[0].n]);
  assert.deepEqual(await exportsSeen(owner), [1, 0], "the owner reads its own saved export; a firmless one is nobody's");
  assert.deepEqual(await exportsSeen(other), [0, 0], "the other firm reads neither");
  // Desktop P1 on 9f03281f: a discrepancy review names its finding and a supplier supersession its fact revision, not
  // the job; the job row each writes records the event. Both events are the owner's only, in reads and in the chain.
  const [reviewEvent, supersedeEvent, reviewRow, supersedeRow] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await withTenant(runtime, owner, db => appendAuditBatch(db, [
    { id: reviewEvent, version: "audit.v1", actorRef: "system:q89-fixture", eventType: "discrepancy.dismissed",
      subjectType: "discrepancy_finding", subjectRef: randomUUID(), payload: { hashes: { payloadHash: "8".repeat(64) }, classifications: { action: "operational" } } },
    { id: supersedeEvent, version: "audit.v1", actorRef: "system:q89-fixture", eventType: "supplier_bill.superseded",
      subjectType: "supplier_fact", subjectRef: randomUUID(), payload: { hashes: { payloadHash: "9".repeat(64) }, classifications: { action: "operational" } } }]));
  await asAdmin(`INSERT INTO app.discrepancy_review_outcome (id, tenant_id, job_id, finding_id, command_id, revision, outcome, reason,
      actor_ref, subject_ref, payload_hash, audit_event_id, created_at)
    SELECT $1, $2, $3, subject_ref::uuid, $4, 1, 'dismissed', 'Fictional reason', 'member:synthetic-builder', subject_ref::uuid, $5, id, now()
    FROM app.audit_event WHERE tenant_id = $2 AND id = $6`, [reviewRow, DEMO_TENANT_ID, importedJob, randomUUID(), "8".repeat(64), reviewEvent]);
  await asAdmin(`INSERT INTO app.supplier_bill_supersession (id, tenant_id, job_id, command_id, revision, original_fact_revision_id,
      replacement_fact_revision_id, confirmed_reduction_pence, actor_ref, subject_ref, payload_hash, audit_event_id, created_at)
    SELECT $1, $2, $3, $4, 1, subject_ref::uuid, $5, 100, 'member:synthetic-builder', subject_ref::uuid, $6, id, now()
    FROM app.audit_event WHERE tenant_id = $2 AND id = $7`, [supersedeRow, DEMO_TENANT_ID, importedJob, randomUUID(), randomUUID(), "9".repeat(64), supersedeEvent]);
  const rowEvents = async scope => withTenant(runtime, scope, async db => [
    (await db.$client.query("SELECT count(*)::int AS n FROM app.audit_event WHERE id = ANY ($1::uuid[])", [[reviewEvent, supersedeEvent]])).rows[0].n,
    (await db.$client.query("SELECT count(*)::int AS n FROM app.v2_audit_chain($1) c WHERE c.id = ANY ($2::uuid[])",
      [DEMO_TENANT_ID, [reviewEvent, supersedeEvent]])).rows[0].n]);
  assert.deepEqual(await rowEvents(owner), [2, 2], "the owner reads both events, whole in its chain");
  assert.deepEqual(await rowEvents(other), [0, 0], "the other firm reads neither, and its chain cuts both to stubs");
  // Desktop P1 on 868ec337: supplier fact confirmation names the supplier document (and its proposal), and writes no row
  // recorded with the event. The document is a row of the job, so the event resolves to the job through its subject.
  const [supplierDocument, confirmEvent] = [randomUUID(), randomUUID()];
  await asAdmin(`INSERT INTO app.supplier_document (id, tenant_id, job_id, supplier_context, document_type, content_hash, status)
    VALUES ($1, $2, $3, 'Fictional Supplier Ltd', 'invoice', $4, 'ready')`, [supplierDocument, DEMO_TENANT_ID, importedJob, "a".repeat(64)]);
  await withTenant(runtime, owner, db => appendAuditBatch(db, [{ id: confirmEvent, version: "audit.v1", actorRef: "system:q89-fixture",
    eventType: "supplier_facts.confirmed", subjectType: "supplier_document", subjectRef: supplierDocument,
    payload: { references: { proposalId: randomUUID() }, hashes: { payloadHash: "a".repeat(64) }, classifications: { action: "operational" } } }]));
  const confirmSeen = async scope => withTenant(runtime, scope, async db => [
    (await db.$client.query("SELECT count(*)::int AS n FROM app.audit_event WHERE id = $1", [confirmEvent])).rows[0].n,
    (await db.$client.query("SELECT count(*)::int AS n FROM app.v2_audit_chain($1) c WHERE c.id = $2", [DEMO_TENANT_ID, confirmEvent])).rows[0].n]);
  assert.deepEqual(await confirmSeen(owner), [1, 1], "the owner reads its supplier confirmation, whole in its chain");
  assert.deepEqual(await confirmSeen(other), [0, 0], "the other firm reads none of it");
  // The planted rows go again, as the finding did, so Q96 copies the job tables it always has.
  await asAdmin("DELETE FROM app.supplier_document WHERE id = $1", [supplierDocument]);
  await asAdmin("DELETE FROM app.discrepancy_review_outcome WHERE id = $1", [reviewRow]);
  await asAdmin("DELETE FROM app.supplier_bill_supersession WHERE id = $1", [supersedeRow]);
  // An imported job no firm imported is visible to no practice firm, its "importer" included.
  assert.equal(await jobRow(owner, orphanJob), 0);
  for (const table of populated) assert.equal(await rowsOf(owner, table, orphanJob), 0, `${table} orphan rows`);

  const { rows: grants } = await admin.query(`SELECT r.rolname FROM pg_roles r
    WHERE has_function_privilege(r.oid, 'app.v2_firm_owns_imported_job(uuid, uuid)', 'EXECUTE')
      AND r.rolname IN ('jobguard_runtime', 'jobguard_worker', 'jobguard_shadow') ORDER BY 1`);
  assert.deepEqual(grants.map(row => row.rolname), ["jobguard_runtime"]);
});

// Desktop Codex P1 at 25f7a553: the firm key also checks the bound session is still in date, so it must be checked per
// row. A read that starts before the session expires returns nothing more once it has. (Expiry, not revocation: the
// binding holds the session row FOR SHARE, so a revocation waits for the read's transaction to end.)
test("2135 review: a firm's job read that outlives its session's expiry returns no more rows", async () => {
  await draftForPlan(); await draftForPlan(); await draftForPlan();
  const { sessionId } = await signIn("builder");
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const digest = createHash("sha256").update(sessionId).digest("hex");
  // No ORDER BY: a sort would read (and check) every row on the first fetch; a plain scan checks each row as it is fetched.
  const jobs = "SELECT id FROM app.job WHERE practice_session_digest IS NOT NULL";
  const visible = (await withTenant(runtime, context, db => db.$client.query(jobs))).rowCount;
  assert.ok(visible >= 2, "the control: the builder's firm reads at least two of its jobs");
  // Test administrator fixture: the session expires three seconds from now, while the read below is open.
  const { rows: [{ expires }] } = await admin.query("SELECT expires_at AS expires FROM control_plane.practice_session WHERE token_digest = $1", [digest]);
  await admin.query("UPDATE control_plane.practice_session SET expires_at = clock_timestamp() + interval '3 seconds' WHERE token_digest = $1", [digest]);
  try {
    const rest = await withTenant(runtime, context, async db => {
      await db.$client.query(`DECLARE v2_expiry_read NO SCROLL CURSOR FOR ${jobs}`);
      assert.equal((await db.$client.query("FETCH 1 FROM v2_expiry_read")).rowCount, 1, "the read starts while the session is in date");
      await new Promise(resolve => setTimeout(resolve, 4000));
      return db.$client.query("FETCH ALL FROM v2_expiry_read").then(result => result.rowCount,
        error => { if (error.code === "42501") return 0; throw error; });
    }).catch(error => { if (error.code === "42501" || error.code === "FORBIDDEN") return 0; throw error; });
    assert.equal(rest, 0, "no job row is read after the session expires");
  } finally {
    await admin.query("UPDATE control_plane.practice_session SET expires_at = $2 WHERE token_digest = $1", [digest, expires]);
  }
});

const q74bSql = readFileSync(new URL("../../packages/db/migrations/2229_v2_final_check_photo_namespace.sql", import.meta.url), "utf8");
test("Q89 V2-FL-JOB: migration 2106 is safe to run twice", async () => {
  const policy = async () => (await admin.query(`SELECT pg_get_expr(polqual, polrelid) AS q, pg_get_expr(polwithcheck, polrelid) AS c
    FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'`)).rows;
  const before = await policy();
  assert.equal(before.length, 1);
  assert.match(before[0].q, /v2_firm_owns_imported_job/u);
  const firmResolver = async () => (await admin.query(
    "SELECT prosrc FROM pg_proc WHERE oid = 'app.v2_audit_event_firm(uuid, text, text)'::regprocedure")).rows[0].prosrc;
  const resolver = await firmResolver();
  const hiddenRule = async () => (await admin.query(
    "SELECT prosrc FROM pg_proc WHERE oid = 'app.v2_audit_event_hidden(uuid, text, text, jsonb, uuid)'::regprocedure")).rows[0].prosrc;
  const hidden = await hiddenRule();
  // The stack runs 2135 straight after 2106, so a rerun of both leaves the policy as it was.
  await admin.query(readFileSync(new URL("../../packages/db/migrations/2106_v2_job_firm_owned_import.sql", import.meta.url), "utf8"));
  await admin.query(readFileSync(new URL("../../packages/db/migrations/2135_v2_firm_policy_speed.sql", import.meta.url), "utf8"));
  // B2's 2229 widens the practice arm of USING for main's observation scope; the bootstrap runs it after 2135, so a
  // rerun of 2106 and 2135 takes the arm back out until 2229 runs again, as it does here.
  await admin.query(q74bSql);
  assert.deepEqual(await policy(), before);
  // K6A's 2184 adds inbound_mail to 2106's audit firm resolver, so a rerun of 2106 alone takes it back out;
  // the bootstrap always runs 2184 after 2106. Rerun it here as the bootstrap would, and the resolver is unchanged.
  await admin.query(readFileSync(new URL("./migrations/2184_v2_inbound_mail.sql", import.meta.url), "utf8"));
  assert.equal(await firmResolver(), resolver);
  // Q74 B1's 2223 adds the terms-acceptance arm to 2106's v2_audit_event_hidden, so a rerun of 2106 alone takes it
  // back out (every firm then loses its own Final Check terms events); rerun it as the bootstrap would.
  await admin.query(readFileSync(new URL("../../packages/db/migrations/2223_v2_terms_event_firm.sql", import.meta.url), "utf8"));
  assert.equal(await hiddenRule(), hidden);
  assert.doesNotMatch(before[0].q, /SELECT app\.current_firm_profile_key\(\)/u, "2135 review: the firm key is a live call per row, not cached");
  await admin.query(readFileSync(new URL("../../packages/db/migrations/2135_v2_firm_policy_speed.sql", import.meta.url), "utf8"));
  await admin.query(q74bSql);
  assert.deepEqual(await policy(), before, "2135 then 2229 rerun without change");
});

test("V2-PAIR-1: a linked session without its exact browser pairing is refused on every V2 route, and nothing is written", async () => {
  const { draftJob, read } = await draftForPlan();
  const { cookies } = await signIn("builder");
  const outsider = await signIn("second-builder");
  const jar = value => Object.fromEntries(value.split("; ").map(pair => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
  const mine = jar(cookies);
  const theirs = jar(outsider.cookies);
  assert.ok(mine.jobguard_session && mine.jg_session && mine.jg_practice_pair, "the builder is a linked practice session");
  const join = entries => Object.entries(entries).filter(([, value]) => value !== undefined).map(([name, value]) => `${name}=${value}`).join("; ");
  const tampered = mine.jg_practice_pair.slice(0, -1) + (mine.jg_practice_pair.endsWith("0") ? "1" : "0");
  const unpaired = {
    "session only": join({ jg_session: mine.jg_session }),
    "no pairing receipt": join({ ...mine, jg_practice_pair: undefined }),
    "no identity sign-in": join({ ...mine, jobguard_session: undefined }),
    "another firm's receipt": join({ ...mine, jg_practice_pair: theirs.jg_practice_pair }),
    "another firm's identity": join({ ...mine, jobguard_session: theirs.jobguard_session }),
    "a stale or altered receipt": join({ ...mine, jg_practice_pair: tampered }),
    // Next reads the last copy of a cookie and decodes it, so the gate must check that same value.
    "a copied session behind a decoy copy": `jg_session=invalid; ${join({ jg_session: mine.jg_session })}`,
    "a percent-encoded copied session": join({ jg_session: `%${mine.jg_session.charCodeAt(0).toString(16)}${mine.jg_session.slice(1)}` }),
  };
  const reads = [`/api/v2-backend/jobs/${draftJob}/work-plan`, `/api/v2-backend/jobs/${draftJob}/attendance`,
    `/api/v2-backend/jobs/${draftJob}/quote-prompts`, "/api/practice-sent", `/api/jobs/${draftJob}/final-account/lock`];
  // On a phone, Next forwards the rest of /api/v2-backend/* to the API, so the API's own guard checks the pairing
  // too. This suite calls the API directly, which is the same guard and also covers a caller that skips Next.
  const api = (path, { body, cookies: cookie } = {}) => fetch(`${settings.NEXT_PUBLIC_API_URL}${path}`, {
    headers: { origin, "content-type": "application/json", cookie }, ...(body && { method: "POST", body: JSON.stringify(body) }) });
  const apiReads = [`/jobs/${draftJob}/quotes`, `/jobs/${draftJob}/quotes/acceptance`, `/jobs/${draftJob}/quotes/activation`];
  for (const path of apiReads) assert.notEqual((await api(path, { cookies })).status, 401, `api ${path}`);
  // Positive control: the paired builder reads each of them.
  for (const path of reads) assert.notEqual((await request(path, { cookies })).status, 401, path);
  // Sent also needs the page's own session binding and workspace: a paired builder sending both reads it (200).
  const sessionView = await json(await request("/api/session", { cookies }));
  const sent = await fetch(`${origin}/api/practice-sent?tenantId=${sessionView.tenants[0].id}`,
    { headers: { origin, cookie: cookies, "x-jobguard-page-session": sessionView.pageSession } });
  assert.equal(sent.status, 200, "paired Sent read");
  assert.ok(Array.isArray((await sent.json()).items), "paired Sent items");
  const plan = await read();
  const day = await londonToday();
  const edits = async () => (await admin.query("SELECT count(*)::int AS n FROM app.v2_work_plan_edit WHERE job_id = $1", [draftJob])).rows[0].n;
  const before = { edits: await edits(), effects: await effectCounts() };
  for (const [label, bad] of Object.entries(unpaired)) {
    for (const path of reads) {
      const response = await request(path, { cookies: bad });
      assert.equal(response.status, 401, `${label}: ${path}`);
      assert.equal((await response.json()).code, "UNAUTHENTICATED", `${label}: ${path}`);
    }
    const edit = await request(`/api/v2-backend/jobs/${draftJob}/work-plan`, { cookies: bad,
      body: planEdit(plan, plan.tasks[0], { durationMinutes: 45 }) });
    assert.equal(edit.status, 401, `${label}: work-plan edit`);
    const makePlan = await request(`/api/v2-backend/jobs/${draftJob}/work-plan/make`, { cookies: bad,
      body: { version: "work-plan-make-command.v1" } });
    assert.equal(makePlan.status, 401, `${label}: make the plan`);
    const tap = await request(`/api/v2-backend/jobs/${draftJob}/attendance`, { cookies: bad, body: tapCommand(day) });
    assert.equal(tap.status, 401, `${label}: attendance tap`);
    const live = await request(`/api/v2-backend/jobs/${draftJob}/quotes/activation`, { cookies: bad,
      body: { version: "practice-activation-command.v1", commandId: randomUUID(), scenario: "no_charge" } });
    assert.equal(live.status, 401, `${label}: switch live`);
    const original = await request(`/api/jobs/${draftJob}/quotes/activation`, { cookies: bad,
      body: { version: "practice-activation-command.v1", commandId: randomUUID(), scenario: "no_charge" } });
    assert.equal(original.status, 401, `${label}: switch live on the original URL`);
    for (const path of apiReads) {
      const response = await api(path, { cookies: bad });
      assert.equal(response.status, 401, `${label}: api ${path}`);
      assert.equal((await response.json()).code, "UNAUTHENTICATED", `${label}: api ${path}`);
    }
    const save = await api(`/jobs/${draftJob}/quotes`, { cookies: bad, body: {} });
    assert.equal(save.status, 401, `${label}: api quote save`);
    // Routes that build their application directly, not through the workspace helper, are behind the same gate.
    for (const path of [`/api/jobs/${draftJob}/supplier-lines`, `/api/jobs/${draftJob}/commercial-integrity`]) {
      const response = await request(path, { cookies: bad });
      assert.equal(response.status, 401, `${label}: ${path}`);
    }
    const discard = await request(`/api/jobs/${draftJob}/discard`, { cookies: bad, body: { version: "draft_discard_v1", revision: 1 } });
    assert.equal(discard.status, 401, `${label}: discard`);
    const apiLive = await api(`/jobs/${draftJob}/quotes/activation`, { cookies: bad,
      body: { version: "practice-activation-command.v1", commandId: randomUUID(), scenario: "no_charge" } });
    assert.equal(apiLive.status, 401, `${label}: api switch live`);
  }
  // Every V2 save also needs a configured origin (rule 21); a foreign or missing origin writes nothing.
  const posts = [[`/api/v2-backend/jobs/${draftJob}/work-plan`, planEdit(plan, plan.tasks[0], { durationMinutes: 45 })],
    [`/api/v2-backend/jobs/${draftJob}/work-plan/make`, { version: "work-plan-make-command.v1" }],
    [`/api/v2-backend/jobs/${draftJob}/attendance`, tapCommand(day)],
    [`/api/v2-backend/jobs/${draftJob}/quotes/activation`, { version: "practice-activation-command.v1", commandId: randomUUID(), scenario: "no_charge" }],
    [`/api/jobs/${draftJob}/quotes/activation`, { version: "practice-activation-command.v1", commandId: randomUUID(), scenario: "no_charge" }]];
  // Quote saves too, on the original web route and on the API directly.
  posts.push([`/api/jobs/${draftJob}/quotes`, {}]);
  for (const headers of [{ origin: "https://other.example.invalid" }, {}]) {
    const response = await fetch(`${settings.NEXT_PUBLIC_API_URL}/jobs/${draftJob}/quotes`, { method: "POST",
      headers: { "content-type": "application/json", cookie: cookies, ...headers }, body: "{}" });
    assert.equal(response.status, 403, "api quote save");
    assert.equal((await response.json()).code, "ORIGIN_FORBIDDEN", "api quote save");
  }
  // An unconfigured loopback name for the same server is foreign too: no development fallback on V2.
  const loopback = origin.includes("://127.0.0.1:") ? [{ origin: origin.replace("://127.0.0.1:", "://localhost:") }] : [];
  for (const [path, body] of posts) {
    for (const headers of [{ origin: "https://other.example.invalid" }, {}, ...loopback]) {
      const response = await fetch(`${origin}${path}`, { method: "POST",
        headers: { "content-type": "application/json", cookie: cookies, ...headers }, body: JSON.stringify(body) });
      assert.equal(response.status, 403, path);
      assert.equal((await response.json()).code, "ORIGIN_FORBIDDEN", path);
    }
  }
  assert.deepEqual({ edits: await edits(), effects: await effectCounts() }, before, "nothing written");
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_site_attendance WHERE job_id = $1", [draftJob])).rows[0].n, 0,
    "no attendance tap");
  assert.notEqual((await admin.query("SELECT status FROM app.job WHERE id = $1", [draftJob])).rows[0].status, "live", "not switched live");
  // And the paired builder's own save still goes through.
  await json(await request(`/api/v2-backend/jobs/${draftJob}/work-plan`, { cookies, body: planEdit(plan, plan.tasks[0], { durationMinutes: 45 }) }));
  assert.equal(await edits(), before.edits + 1);
});

// V2-E1 open facts. Added as its own block; earlier pieces' tests stay as they are.
const factQuery = { version: "v2-open-fact-query.v1" };
const factCommand = fields => ({ version: "v2-open-fact-command.v1", commandId: randomUUID(), ...fields });
const logFact = fields => factCommand({ action: "log", scopeItemId: null, planTask: null, ...fields });
// Every row a fact answer must leave untouched: plan, stock, scope, price, variation, order and outbox.
const untouchedTables = ["app.job", "app.v2_work_plan", "app.v2_work_plan_task", "app.v2_work_plan_edit",
  "app.v2_measurement", "app.material_requirement", "app.material_pack_conversion", "app.scope_identity",
  "app.scope_revision", "app.scope_lineage", "app.scope_progress", "app.quote_revision", "app.quote_line",
  "app.quote_document_version", "app.quote_acceptance", "app.job_activation", "app.job_activation_terms",
  "app.variation", "app.variation_revision", "app.variation_approval", "app.customer_variation_approval",
  "app.purchase_order_draft", "app.purchase_order_revision", "app.purchase_order_placement", "app.work_order",
  "app.work_order_revision", "app.work_order_line", "app.action_outbox", "app.scheduled_readiness_plan",
  "app.site_visit", "app.job_assignment"];

async function rowContents() {
  const snapshot = {};
  for (const table of untouchedTables) {
    const { rows: [{ rows }] } = await admin.query(`SELECT coalesce(array_agg(to_jsonb(t)::text
      ORDER BY to_jsonb(t)::text), '{}') AS rows FROM ${table} t`);
    snapshot[table] = rows;
  }
  return snapshot;
}

async function seededFacts() {
  const owner = await signIn("builder");
  const { openFacts } = createWorkspaceApplication({ pool: runtime, sessionId: owner.sessionId });
  const source = await acceptedPlanSource();
  const { quoteRevisionId } = source;
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  // Earlier tests generate this plan; generating again is an exact no-op.
  if ((await planCounts(quoteRevisionId))[1] === 0) await new WorkPlanRepository(runtime).generate(context, source);
  const { rows: tasks } = await admin.query(`
    SELECT t.scope_item_id, t.template_task_key, l.category FROM app.v2_work_plan_task t
    JOIN app.quote_line l ON (l.tenant_id, l.quote_revision_id, l.scope_item_id) = (t.tenant_id, t.quote_revision_id, t.scope_item_id)
    WHERE (t.tenant_id, t.job_id, t.quote_revision_id) = ($1, $2, $3) ORDER BY t.position
  `, [DEMO_TENANT_ID, jobId, quoteRevisionId]);
  const tiling = tasks.find(task => task.category === "Tiling");
  const decorating = tasks.find(task => task.category === "Decorating");
  assert.ok(tiling && decorating);
  return { owner, openFacts, quoteRevisionId, tiling, decorating };
}

test("the builder logs each kind of open fact, answers and cancels them, and they survive a fresh session", async () => {
  const { owner, openFacts, quoteRevisionId, tiling, decorating } = await seededFacts();
  const before = await effectCounts();
  const choice = logFact({ scopeItemId: tiling.scope_item_id, owner: { kind: "customer" }, neededBy: "2026-12-01",
    detail: { kind: "customer_choice", question: "Which grout colour for the splashback?", mayChangePrice: true } });
  const delivery = logFact({ scopeItemId: tiling.scope_item_id,
    planTask: { quoteRevisionId, taskKey: tiling.template_task_key },
    owner: { kind: "merchant", name: "Fictional Teacup Tile Merchant" }, neededBy: "2026-12-03",
    detail: { kind: "merchant_delivery_date", item: "Splashback tiles, 6 packs" } });
  const crew = logFact({ scopeItemId: decorating.scope_item_id,
    planTask: { quoteRevisionId, taskKey: decorating.template_task_key },
    owner: { kind: "crew_member", name: "Fictional Decorator" }, neededBy: "2026-12-05",
    detail: { kind: "crew_availability", need: "Two days to prepare and paint the hall" } });
  const access = logFact({ owner: { kind: "customer" }, neededBy: "2026-12-02",
    detail: { kind: "access", need: "Who lets the crew in on the first morning?" } });

  // The four kinds stay apart, and bad shapes never reach the database.
  for (const bad of [
    { ...choice, detail: { ...choice.detail, item: "mixed" } },
    { ...delivery, detail: { kind: "merchant_delivery_date", item: "Tiles", question: "mixed" } },
    { ...delivery, owner: { kind: "merchant" } },
    { ...access, owner: { kind: "customer", name: "Not allowed" } },
    { ...choice, neededBy: "2026-02-30" },
    { ...choice, scopeItemId: null, planTask: delivery.planTask },
    { ...access, detail: { kind: "access", need: " " } },
  ]) await assert.rejects(openFacts.command(jobId, bad), { code: "OPEN_FACT_INVALID_COMMAND" });

  const [logged, replayed] = await Promise.all([openFacts.command(jobId, choice), openFacts.command(jobId, choice)]);
  assert.deepEqual(replayed, logged);
  assert.deepEqual({ ...logged, recordedAt: undefined }, { factId: choice.commandId, commandId: choice.commandId,
    action: "log", version: 1, status: "open", actorMembershipId: owner.membershipId, recordedAt: undefined });
  await assert.rejects(openFacts.command(jobId, { ...choice, neededBy: "2026-12-09" }), { code: "OPEN_FACT_COMMAND_CONFLICT" });
  await assert.rejects(openFacts.command(jobId, { ...choice, detail: { ...choice.detail, mayChangePrice: false } }),
    { code: "OPEN_FACT_COMMAND_CONFLICT" });
  for (const command of [delivery, crew, access]) assert.equal((await openFacts.command(jobId, command)).version, 1);

  // Answering the customer choice is a stored answer and a flag for chunk F, nothing else.
  const contents = await rowContents();
  const answer = factCommand({ action: "answer", factId: choice.commandId, expectedVersion: 1,
    answer: { kind: "customer_choice", choice: "Charcoal grout", mayChangePrice: true } });
  await assert.rejects(openFacts.command(jobId, { ...answer, answer: { kind: "access", arrangement: "Keys" } }),
    { code: "OPEN_FACT_KIND_MISMATCH" });
  await assert.rejects(openFacts.command(jobId, { ...answer, expectedVersion: 0 }), { code: "OPEN_FACT_VERSION_CONFLICT" });
  const racing = await Promise.allSettled([
    openFacts.command(jobId, answer),
    openFacts.command(jobId, { ...answer, commandId: randomUUID(), answer: { ...answer.answer, choice: "White grout" } }),
  ]);
  assert.equal(racing.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(racing.find(result => result.status === "rejected").reason.code, "OPEN_FACT_VERSION_CONFLICT");
  const winner = racing.find(result => result.status === "fulfilled").value;
  const answered = winner.commandId === answer.commandId ? answer
    : { ...answer, commandId: winner.commandId, answer: { ...answer.answer, choice: "White grout" } };
  assert.deepEqual(await openFacts.command(jobId, answered), winner);
  await assert.rejects(openFacts.command(jobId, { ...answered, answer: { ...answered.answer, choice: "Grey grout" } }),
    { code: "OPEN_FACT_COMMAND_CONFLICT" });
  await assert.rejects(openFacts.command(jobId, { ...answered, commandId: randomUUID(), expectedVersion: 2 }),
    { code: "OPEN_FACT_CLOSED" });
  assert.deepEqual(await rowContents(), contents);
  assert.deepEqual(await effectCounts(), before);

  // Identical concurrent retries share one receipt, even when one commits between the other's checks.
  const cancel = factCommand({ action: "cancel", factId: access.commandId, expectedVersion: 1 });
  const cancels = await Promise.all(Array.from({ length: 4 }, () => openFacts.command(jobId, cancel)));
  for (const receipt of cancels) assert.deepEqual(receipt, cancels[0]);
  const [cancelled] = cancels;
  assert.equal(cancelled.status, "cancelled");
  await assert.rejects(openFacts.command(jobId, factCommand({ action: "answer", factId: access.commandId, expectedVersion: 2,
    answer: { kind: "access", arrangement: "Customer is home" } })), { code: "OPEN_FACT_CLOSED" });
  const late = await openFacts.command(jobId, factCommand({ action: "mark_out_of_date", factId: delivery.commandId, expectedVersion: 1 }));
  assert.equal(late.status, "out_of_date");
  const deliveryAnswer = await openFacts.command(jobId, factCommand({ action: "answer", factId: delivery.commandId,
    expectedVersion: 2, answer: { kind: "merchant_delivery_date", deliveryDate: "2026-12-04" } }));
  assert.equal(deliveryAnswer.version, 3);

  const facts = await openFacts.read(jobId, factQuery);
  assert.deepEqual(facts.map(fact => [fact.kind, fact.status, fact.neededBy]), [
    ["customer_choice", "answered", "2026-12-01"], ["access", "cancelled", "2026-12-02"],
    ["merchant_delivery_date", "answered", "2026-12-03"], ["crew_availability", "open", "2026-12-05"],
  ]);
  const [choiceFact, accessFact, deliveryFact, crewFact] = facts;
  assert.deepEqual(choiceFact.detail, choice.detail);
  assert.deepEqual(choiceFact.answer, answered.answer);
  assert.equal(choiceFact.mayChangePrice, true);
  assert.equal(choiceFact.scopeItemId, tiling.scope_item_id);
  assert.equal(choiceFact.planTask, null);
  assert.equal(choiceFact.source, "builder_logged");
  assert.deepEqual(choiceFact.history.map(change => [change.version, change.action, change.status, change.actorMembershipId]), [
    [1, "log", "open", owner.membershipId], [2, "answer", "answered", owner.membershipId],
  ]);
  assert.equal(accessFact.answer, null);
  assert.deepEqual(accessFact.owner, { kind: "customer" });
  assert.equal(accessFact.mayChangePrice, false);
  assert.deepEqual(deliveryFact.planTask, delivery.planTask);
  assert.deepEqual(deliveryFact.owner, delivery.owner);
  assert.deepEqual(deliveryFact.answer, { kind: "merchant_delivery_date", deliveryDate: "2026-12-04" });
  assert.deepEqual(deliveryFact.history.map(change => change.status), ["open", "out_of_date", "answered"]);
  assert.deepEqual(crewFact.owner, crew.owner);
  assert.deepEqual(crewFact.detail, crew.detail);
  assert.deepEqual(crewFact.history.length, 1);

  const fresh = await enterPractice(owner.signedIn, owner.csrfToken);
  assert.notEqual(fresh.sessionId, owner.sessionId);
  const { openFacts: reopened } = createWorkspaceApplication({ pool: runtime, sessionId: fresh.sessionId });
  assert.deepEqual(await reopened.read(jobId, factQuery), facts);
  assert.deepEqual(await reopened.read(jobId, { ...factQuery, factId: crew.commandId }), [crewFact]);
  assert.deepEqual(await reopened.command(jobId, choice), logged);
  assert.deepEqual(await reopened.command(jobId, answered), winner);
  await assert.rejects(reopened.read(jobId, { ...factQuery, factId: randomUUID() }), { code: "NOT_FOUND" });
  const { rows: [stored] } = await admin.query(`SELECT
    (SELECT count(*)::int FROM app.v2_open_fact WHERE job_id = $1) AS facts,
    (SELECT count(*)::int FROM app.v2_open_fact_change WHERE job_id = $1) AS changes`, [jobId]);
  assert.deepEqual(stored, { facts: 4, changes: 8 });
  // Each new change appends one audit event in its own transaction; replays and refusals append none.
  const { rows: events } = await admin.query(`SELECT event_type AS "eventType", actor_ref AS "actorRef", payload
    FROM app.audit_event WHERE subject_type = 'job' AND subject_ref = $1 AND event_type LIKE 'v2_open_fact.%'
    ORDER BY sequence`, [jobId]);
  assert.deepEqual(events.map(event => event.eventType), ["log", "log", "log", "log", "answer", "cancel",
    "mark_out_of_date", "answer"].map(action => `v2_open_fact.${action}`));
  assert.ok(events.every(event => event.actorRef === `membership:${owner.membershipId}`));
  const { rows: changeRows } = await admin.query(`SELECT command_id, fact_id, expected_version, status, request_digest
    FROM app.v2_open_fact_change WHERE job_id = $1`, [jobId]);
  for (const event of events) {
    const row = changeRows.find(change => change.command_id === event.payload.references.commandId);
    assert.ok(row, event.payload.references.commandId);
    assert.deepEqual([event.payload.references.factId, event.payload.references.factVersion, event.payload.references.status,
      event.payload.hashes.request], [row.fact_id, String(row.expected_version + 1), row.status, row.request_digest]);
  }
  assert.deepEqual(events.filter(event => event.eventType === "v2_open_fact.log").map(event => event.payload.references.kind),
    ["customer_choice", "merchant_delivery_date", "crew_availability", "access"]);
  for (const words of ["grout", "Teacup", "Decorator", "crew in", "Splashback"]) assert.ok(!JSON.stringify(events).includes(words), words);
  assert.deepEqual(await effectCounts(), before);
  const { rows: [{ paid }] } = await admin.query(`SELECT count(*)::int AS paid
    FROM app.job_record_proposal WHERE model IS DISTINCT FROM 'fixture-capture-v1'`);
  assert.equal(paid, 0);
});

test("an open fact refuses a scope item or plan task from another job in the same firm", async () => {
  const { owner, openFacts, quoteRevisionId, tiling } = await seededFacts();
  const { draftJob, read } = await draftForPlan();
  const otherPlan = await read();
  const otherTask = otherPlan.tasks.find(task => task.key !== customTaskKey);
  assert.ok(otherTask);
  const { rows: [otherRow] } = await admin.query(`SELECT count(*)::int AS count FROM app.v2_work_plan_task
    WHERE (job_id, quote_revision_id, scope_item_id, template_task_key) = ($1, $2, $3, $4)`,
  [draftJob, otherPlan.quoteRevisionId, otherTask.scopeItemId, otherTask.key]);
  assert.equal(otherRow.count, 1);
  const before = await admin.query("SELECT count(*)::int AS count FROM app.v2_open_fact");
  const base = { owner: { kind: "builder" }, neededBy: "2026-12-07",
    detail: { kind: "access", need: "Parking permit for the van" } };
  for (const reference of [
    { scopeItemId: otherTask.scopeItemId },
    { scopeItemId: otherTask.scopeItemId, planTask: { quoteRevisionId: otherPlan.quoteRevisionId, taskKey: otherTask.key } },
    { scopeItemId: tiling.scope_item_id, planTask: { quoteRevisionId: otherPlan.quoteRevisionId, taskKey: otherTask.key } },
    { scopeItemId: otherTask.scopeItemId, planTask: { quoteRevisionId, taskKey: tiling.template_task_key } },
    { scopeItemId: tiling.scope_item_id, planTask: { quoteRevisionId, taskKey: customTaskKey } },
    { scopeItemId: randomUUID() },
  ]) await assert.rejects(openFacts.command(jobId, logFact({ ...base, ...reference })), { code: "OPEN_FACT_REFERENCE_INVALID" });

  // The composite foreign keys refuse the same thing below the repository.
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  const insert = (scopeItemId, planRevision, taskKey) => withTenant(runtime, context, db => db.$client.query(`
    INSERT INTO app.v2_open_fact (tenant_id, job_id, id, kind, scope_item_id, plan_quote_revision_id, plan_task_key,
      owner_kind, needed_by, source, access_need)
    VALUES ($1,$2,$3,'access',$4,$5,$6,'builder','2026-12-07','builder_logged','Parking')`,
  [DEMO_TENANT_ID, jobId, randomUUID(), scopeItemId, planRevision, taskKey]));
  await assert.rejects(insert(otherTask.scopeItemId, null, null), { code: "23503" });
  await assert.rejects(insert(otherTask.scopeItemId, otherPlan.quoteRevisionId, otherTask.key), { code: "23503" });
  await assert.rejects(insert(tiling.scope_item_id, otherPlan.quoteRevisionId, otherTask.key), { code: "23503" });
  assert.deepEqual(await admin.query("SELECT count(*)::int AS count FROM app.v2_open_fact").then(r => r.rows[0]), before.rows[0]);

  // A fact on one job cannot be read or changed through another job.
  const [fact] = await openFacts.read(jobId, factQuery);
  await assert.rejects(openFacts.read(draftJob, { ...factQuery, factId: fact.id }), { code: "NOT_FOUND" });
  await assert.rejects(openFacts.command(draftJob, factCommand({ action: "cancel", factId: fact.id,
    expectedVersion: fact.version })), { code: "NOT_FOUND" });
});

test("forced open fact policies hide facts and reject changes from the second firm", async () => {
  const { owner, openFacts } = await seededFacts();
  const command = logFact({ owner: { kind: "builder" }, neededBy: "2026-12-08",
    detail: { kind: "access", need: "Skip permit for the drive" } });
  await openFacts.command(jobId, command);
  const outsider = await signIn("second-builder");
  const { openFacts: theirs } = createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId });
  await assert.rejects(theirs.read(jobId, factQuery), { code: "NOT_FOUND" });
  await assert.rejects(theirs.command(jobId, { ...command, commandId: randomUUID() }), { code: "NOT_FOUND" });
  await assert.rejects(theirs.command(jobId, factCommand({ action: "cancel", factId: command.commandId, expectedVersion: 1 })),
    { code: "NOT_FOUND" });

  const { context } = await authenticatePracticeSession(runtime, outsider.sessionId);
  const { context: ownerContext } = await authenticatePracticeSession(runtime, owner.sessionId);
  const query = (scope, sql, params) => withTenant(runtime, scope, db => db.$client.query(sql, params));
  for (const table of ["app.v2_open_fact", "app.v2_open_fact_change"]) {
    const { rows: [acl] } = await admin.query(`SELECT
      relrowsecurity AND relforcerowsecurity AS forced, relowner::regrole::text AS owner,
      has_table_privilege('jobguard_runtime', oid, 'SELECT') AS can_read,
      has_table_privilege('jobguard_runtime', oid, 'INSERT') AS can_insert,
      has_table_privilege('jobguard_runtime', oid, 'UPDATE,DELETE,TRUNCATE') AS can_mutate,
      has_table_privilege('jobguard_identity', oid, 'SELECT,INSERT,UPDATE,DELETE') AS identity_access,
      has_table_privilege('jobguard_worker', oid, 'SELECT,INSERT,UPDATE,DELETE') AS worker_access,
      has_table_privilege('jobguard_infrastructure', oid, 'SELECT,INSERT,UPDATE,DELETE') AS infra_access
      FROM pg_class WHERE oid = $1::regclass`, [table]);
    assert.deepEqual(acl, { forced: true, owner: "jobguard_migration", can_read: true, can_insert: true, can_mutate: false,
      identity_access: false, worker_access: false, infra_access: false }, table);
    const idColumn = table === "app.v2_open_fact" ? "id" : "fact_id";
    const filter = `WHERE (tenant_id, job_id, ${idColumn}) = ($1, $2, $3)`;
    const key = [DEMO_TENANT_ID, jobId, command.commandId];
    assert.equal((await query(ownerContext, `SELECT * FROM ${table} ${filter}`, key)).rowCount, 1, table);
    for (const scope of [outsider.realContext, context]) {
      assert.equal((await query(scope, `SELECT * FROM ${table} ${filter}`, key)).rowCount, 0, table);
      await assert.rejects(query(scope, `UPDATE ${table} SET tenant_id = tenant_id ${filter}`, key), { code: "42501" });
      await assert.rejects(query(scope, `DELETE FROM ${table} ${filter}`, key), { code: "42501" });
    }
    assert.equal((await runtime.query(`SELECT * FROM ${table} ${filter}`, key)).rowCount, 0, table);
  }
  for (const scope of [outsider.realContext, context]) {
    await assert.rejects(query(scope, `INSERT INTO app.v2_open_fact (tenant_id, job_id, id, kind, owner_kind, needed_by,
      source, access_need) VALUES ($1,$2,$3,'access','builder','2026-12-08','builder_logged','Skip')`,
    [DEMO_TENANT_ID, jobId, randomUUID()]), { code: "42501", message: /row-level security policy/u });
    await assert.rejects(query(scope, `INSERT INTO app.v2_open_fact_change (tenant_id, job_id, fact_id, expected_version,
      command_id, request_digest, action, status, actor_membership_id)
      VALUES ($1,$2,$3,1,$4,$5,'cancel','cancelled',$6)`,
    [DEMO_TENANT_ID, jobId, command.commandId, randomUUID(), "0".repeat(64), owner.membershipId]),
    { code: "42501", message: /row-level security policy/u });
  }
});

// V2-E1 follow-up: a fact can name any task on the effective plan, not only a stored template task.
test("an open fact can name a custom task or an approved extra's task on the effective plan", async () => {
  const base = { owner: { kind: "builder" }, neededBy: "2026-12-08",
    detail: { kind: "access", need: "Keys for the side gate" } };
  const plannedTask = (scopeItemId, plan) => ({ scopeItemId, planTask: { quoteRevisionId: plan.quoteRevisionId, taskKey: customTaskKey } });

  // A custom task added through a plan edit on a draft has no v2_work_plan_task row.
  const { draftJob, sessionId, lines, read, edit, save } = await draftForPlan();
  const [,, shelf, rail] = lines;
  await assert.rejects(createWorkspaceApplication({ pool: runtime, sessionId }).openFacts.command(draftJob,
    logFact({ ...base, ...plannedTask(shelf.scopeItemId, await read()) })), { code: "OPEN_FACT_REFERENCE_INVALID" },
  "an unplanned item has no custom task yet");
  await edit(planEdit(await read(), { scopeItemId: shelf.scopeItemId, key: customTaskKey },
    { position: 1, trade: "joiner", durationMinutes: 45 }));
  const draftPlan = await read();
  assert.ok(draftPlan.tasks.some(task => task.scopeItemId === shelf.scopeItemId && task.key === customTaskKey));
  const { rows: [stored] } = await admin.query(`SELECT count(*)::int AS count FROM app.v2_work_plan_task
    WHERE (job_id, scope_item_id) = ($1, $2)`, [draftJob, shelf.scopeItemId]);
  assert.equal(stored.count, 0, "the custom task lives only in the plan edits");
  const { openFacts: draftFacts } = createWorkspaceApplication({ pool: runtime, sessionId });
  const onCustom = logFact({ ...base, ...plannedTask(shelf.scopeItemId, draftPlan) });
  const customReceipt = await draftFacts.command(draftJob, onCustom);
  assert.deepEqual(await draftFacts.command(draftJob, onCustom), customReceipt, "an exact retry replays");
  const [customFact] = await draftFacts.read(draftJob, { ...factQuery, factId: customReceipt.factId });
  assert.deepEqual([customFact.scopeItemId, customFact.planTask], [shelf.scopeItemId, onCustom.planTask]);
  // Still refused: an unplanned item, a made-up key, and this job's custom task named through another job.
  for (const reference of [
    plannedTask(rail.scopeItemId, draftPlan),
    { scopeItemId: shelf.scopeItemId, planTask: { quoteRevisionId: draftPlan.quoteRevisionId, taskKey: "no-such-task" } },
  ]) await assert.rejects(draftFacts.command(draftJob, logFact({ ...base, ...reference })), { code: "OPEN_FACT_REFERENCE_INVALID" });
  const { openFacts } = await seededFacts();
  await assert.rejects(openFacts.command(jobId, logFact({ ...base, ...plannedTask(shelf.scopeItemId, draftPlan) })),
    { code: "OPEN_FACT_REFERENCE_INVALID" });
  // Pre-review P2-1: once a quote save supersedes the revision, its plan's tasks can no longer be named.
  await save(1);
  const nextPlan = await read();
  assert.notEqual(nextPlan.quoteRevisionId, draftPlan.quoteRevisionId, "the save made a new revision");
  await assert.rejects(draftFacts.command(draftJob, logFact({ ...base, ...plannedTask(shelf.scopeItemId, draftPlan) })),
    { code: "OPEN_FACT_REFERENCE_INVALID" }, "a superseded revision's task is refused");
  const [current] = nextPlan.tasks;
  assert.ok(current, "the new revision's plan has tasks");
  await draftFacts.command(draftJob, logFact({ ...base, scopeItemId: current.scopeItemId,
    planTask: { quoteRevisionId: nextPlan.quoteRevisionId, taskKey: current.key } }));

  // An approved extra's task comes from approvedScope(), not from v2_work_plan_task. On a live job, an
  // extra under the tiling line takes the tiling category, so the template gives it its own tasks.
  const live = await pxLiveJob();
  const { workPlan, variation, openFacts: liveFacts } = createWorkspaceApplication({ pool: runtime, sessionId: live.sessionId });
  const { rows: [tilingLine] } = await admin.query(`SELECT l.scope_item_id, l.quote_revision_id FROM app.quote_line l
    WHERE l.job_id = $1 AND l.category = 'Tiling' ORDER BY l.quote_revision_id DESC LIMIT 1`, [live.jobId]);
  const vary = (action, fields) => variation.command(live.jobId, { version: "variation-command.v1", action, ...fields });
  const proposalId = randomUUID();
  const extraScope = randomUUID();
  const proposed = await vary("propose", { proposalId, scopeItemId: extraScope, existingScopeItemId: null,
    lineageParentScopeItemId: tilingLine.scope_item_id, description: "Tile the window reveal",
    captureText: "Customer asks to tile the window reveal",
    price: { quantity: "1", unit: "item", unitRatePence: 9000, direction: "addition" } });
  await vary("approve", { variationId: proposalId, approvalId: randomUUID(),
    revisionId: proposed.variations.find(item => item.id === proposalId).currentRevisionId,
    attestation: "Builder-recorded practice acceptance — not an authenticated customer signature" });
  const livePlan = await workPlan.read(live.jobId, planQuery);
  const extraTask = livePlan.tasks.find(task => task.scopeItemId === extraScope);
  assert.ok(extraTask, "the approved extra has a template task on the effective plan");
  const { rows: [extraStored] } = await admin.query(`SELECT count(*)::int AS count FROM app.v2_work_plan_task
    WHERE (job_id, scope_item_id) = ($1, $2)`, [live.jobId, extraScope]);
  assert.equal(extraStored.count, 0);
  const onExtra = logFact({ ...base, scopeItemId: extraScope,
    planTask: { quoteRevisionId: livePlan.quoteRevisionId, taskKey: extraTask.key } });
  const extraReceipt = await liveFacts.command(live.jobId, onExtra);
  const [extraFact] = await liveFacts.read(live.jobId, { ...factQuery, factId: extraReceipt.factId });
  assert.deepEqual([extraFact.scopeItemId, extraFact.planTask], [extraScope, onExtra.planTask]);
  await assert.rejects(draftFacts.command(draftJob, logFact({ ...base, scopeItemId: extraScope,
    planTask: onExtra.planTask })), { code: "OPEN_FACT_REFERENCE_INVALID" }, "another job's extra task is refused");
  await assert.rejects(liveFacts.command(live.jobId, logFact({ ...base, scopeItemId: extraScope,
    planTask: { quoteRevisionId: livePlan.quoteRevisionId, taskKey: customTaskKey } })), { code: "OPEN_FACT_REFERENCE_INVALID" },
  "an extra with template tasks has no custom task");
});

// V2-E8 (Q107): tomorrow's crew lists, sent from 6pm London to the local catcher only, once per crew per job per day.
// Before the FL block, so FL-E8 has a firm A row to prove. Thursday 10 Dec 2026, so tomorrow is Friday 11 Dec.
const e8Afternoon = new Date("2026-12-10T15:00:00Z"), e8Evening = new Date("2026-12-10T18:05:00Z");
const e8Writes = async jobRef => (await admin.query(`SELECT
  (SELECT count(*)::int FROM app.v2_crew_day_list WHERE job_id = $1) AS lists,
  (SELECT count(*)::int FROM app.audit_event WHERE subject_ref = $1::text AND event_type = 'v2_crew_day_list.sent_to_catcher') AS events`,
[jobRef])).rows[0];
async function e8Fixture() {
  const live = await pxLiveJob();
  const apps = createWorkspaceApplication({ pool: runtime, sessionId: live.sessionId });
  const record = displayName => fields => apps.crewContacts.record(crewCommand({ displayName, ...fields }));
  const tia = await record("Tia Fictional E8")({ email: "tiler@jobguard-v2.invalid" });
  const dee = await record("Dee Fictional E8")({ email: "decorator@jobguard-v2.invalid", trade: "decorator" });
  const sam = await record("Sam Fictional E8")({}); // sam@crew.jobguard-v2.invalid is not a practice catcher address
  const read = () => apps.workPlan.read(live.jobId, planQuery);
  const edit = async (key, changes) => { const plan = await read();
    return apps.workPlan.edit(live.jobId, planEdit(plan, plan.tasks.find(task => task.key === key), changes)); };
  for (const [key, crew] of [["tiling-prepare", tia], ["tiling-tile", sam], ["decorating-prepare", dee]]) {
    await edit(key, { assigneeRef: crew.crewId });
    await edit(key, { scheduledDate: "2026-12-11" });
  }
  const brief = async trade => { const [prior] = await apps.crewBriefs.read(live.jobId, { ...briefQuery, trade });
    return apps.crewBriefs.generate(live.jobId, { version: "v2-crew-brief-command.v1", commandId: randomUUID(), trade,
      expectedVersion: prior?.version ?? 0, accessWindow: "Weekdays 08:30 to 16:00", photoIds: [] }); };
  await brief("tiler");
  await brief("decorator");
  return { ...live, apps, tia, dee, sam, read, edit, brief };
}

test("E8: from 6pm each crew's list goes once to the catcher, built from its current brief; a stale brief or no practice address holds it", async () => {
  const fixture = await e8Fixture();
  const { apps, jobId: liveJob, tia, dee, sam } = fixture;
  // The decorating task moves after its brief: the decorator's brief is out of date until it is made again.
  await fixture.edit("decorating-prepare", { durationMinutes: 150 });
  const states = view => Object.fromEntries(view.crews.map(crew => [crew.displayName, [crew.taskCount, crew.state]]));
  const before = await e8Writes(liveJob);
  const early = await apps.crewDayLists.read(liveJob, e8Afternoon);
  assert.equal(early.workday, "2026-12-11");
  assert.equal(early.due, false);
  assert.deepEqual(states(early), { [tia.displayName]: [1, "ready"], [sam.displayName]: [1, "no_practice_address"],
    [dee.displayName]: [1, "brief_out_of_date"] });
  await assert.rejects(apps.crewDayLists.send(liveJob, e8Afternoon), { code: "CREW_LIST_TOO_EARLY" });
  assert.deepEqual(await e8Writes(liveJob), before, "nothing goes before 6pm, and reading writes nothing");

  const evening = await apps.crewDayLists.send(liveJob, e8Evening);
  assert.deepEqual(states(evening), { [tia.displayName]: [1, "sent"], [sam.displayName]: [1, "no_practice_address"],
    [dee.displayName]: [1, "brief_out_of_date"] });
  assert.deepEqual(await e8Writes(liveJob), { lists: 1, events: 1 });
  const { rows: [sent] } = await admin.query(`SELECT crew_id::text AS crew, workday::text, recipient, message
    FROM app.v2_crew_day_list WHERE job_id = $1`, [liveJob]);
  assert.deepEqual([sent.crew, sent.workday, sent.recipient], [tia.crewId, "2026-12-11", "tiler@jobguard-v2.invalid"]);
  assert.match(sent.message, /^Practice sandbox — synthetic data; nothing is sent or charged\nYour list for Friday 11 December 2026\n1\. /u);
  assert.match(sent.message, /Access: Weekdays 08:30 to 16:00/u);
  assert.doesNotMatch(sent.message, /£|pence|\b\d+\.\d{2}\b|Fictional Photo Customer|Fictional Lane|07700|Sam Fictional/u,
    "no price, customer, address, phone or other crew");
  const { rows: [event] } = await admin.query(`SELECT payload FROM app.audit_event WHERE subject_ref = $1
    AND event_type = 'v2_crew_day_list.sent_to_catcher'`, [liveJob]);
  assert.deepEqual([event.payload.references.crewId, event.payload.references.workday], [tia.crewId, "2026-12-11"]);
  assert.doesNotMatch(JSON.stringify(event.payload), /Weekdays|tiler@/u, "the audit chain holds hashes, not the message");

  // A re-run sends nothing twice; making the decorator's brief again lets that list go, once.
  await apps.crewDayLists.send(liveJob, e8Evening);
  assert.deepEqual(await e8Writes(liveJob), { lists: 1, events: 1 });
  await fixture.brief("decorator");
  const again = await apps.crewDayLists.send(liveJob, e8Evening);
  assert.equal(states(again)[dee.displayName][1], "sent");
  await Promise.all([apps.crewDayLists.send(liveJob, e8Evening), apps.crewDayLists.send(liveJob, e8Evening)]);
  assert.deepEqual(await e8Writes(liveJob), { lists: 2, events: 2 }, "two racing re-runs send nothing more");
});

test("E8: the second firm can't read or send the first firm's crew lists, and over HTTP a send needs a trusted origin", async () => {
  const fixture = await e8Fixture();
  const outsider = await signIn("second-builder");
  const theirs = createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId });
  await assert.rejects(theirs.crewDayLists.read(fixture.jobId, e8Evening), { code: "NOT_FOUND" });
  await assert.rejects(theirs.crewDayLists.send(fixture.jobId, e8Evening), { code: "NOT_FOUND" });
  assert.deepEqual(await e8Writes(fixture.jobId), { lists: 0, events: 0 });
  await json(await request(`/api/v2-backend/jobs/${fixture.jobId}/crew-lists`, { cookies: outsider.cookies }), 404);
  const { cookies, csrfToken } = await signIn("builder");
  const view = await json(await request(`/api/v2-backend/jobs/${fixture.jobId}/crew-lists`, { cookies }));
  assert.equal(view.version, "v2-crew-day-lists.v1");
  assert.equal(view.jobId, fixture.jobId);
  await json(await request(`/api/v2-backend/jobs/${fixture.jobId}/crew-lists`, { cookies, csrf: csrfToken,
    body: { version: "v2-crew-day-lists-send.v1", recipient: "someone@example.com" } }), 400);
  assert.deepEqual(await e8Writes(fixture.jobId), { lists: 0, events: 0 });
});

// V2-K8: hire persistence, audit, replay, failure and firm boundary proofs.
const hireCommand = (action, hireId, expectedVersion, extra = {}) => ({
  version: "hire-command.v1", commandId: randomUUID(), hireId, expectedVersion, action, ...extra,
});
const hireEvents = async job => (await admin.query(`SELECT actor_ref,payload,event_type FROM app.audit_event
  WHERE subject_ref=$1 AND event_type LIKE 'v2.hire.%' ORDER BY sequence`, [job])).rows;
const hireDetails = { kind: "scaffold", supplier: "Fictional scaffold hire", bookedFrom: "2026-01-01",
  weeklyCost: "125.01", neededUntil: null };

test("V2-K8: every hire command persists one audit event, replays nothing, and refuses stale or changed requests", async t => {
  const catcher = t.mock.method(console, "info");
  const { draftJob, sessionId, read, edit } = await draftForPlan();
  let plan = await read();
  const task = plan.tasks[0];
  await edit(planEdit(plan, task, { scheduledDate: "2026-01-02" }));
  plan = await read();
  const app = createWorkspaceApplication({ pool: runtime, sessionId }).hires;
  const before = await counts();
  const id = randomUUID();
  const link = { quoteRevisionId: plan.quoteRevisionId, scopeItemId: task.scopeItemId, templateTaskKey: task.key };
  const commands = [hireCommand("add", id, 0, { details: hireDetails }),
    hireCommand("edit", id, 1, { details: { ...hireDetails, weeklyCost: "130.02" } }),
    hireCommand("link", id, 2, { tasks: [link] }), hireCommand("request_off_hire", id, 3), hireCommand("off_hire", id, 4)];
  for (const [index, command] of commands.entries()) {
    const receipt = await app.command(draftJob, command);
    assert.equal(receipt.itemVersion, index + 1);
    assert.deepEqual(await app.command(draftJob, command), receipt);
    await Promise.all([app.command(draftJob, command), app.command(draftJob, command)]);
    const events = await hireEvents(draftJob);
    assert.equal(events.length, index + 1);
    const event = events.at(-1);
    assert.equal(event.actor_ref, `membership:${receipt.actorMembershipId}`);
    assert.equal(event.event_type, `v2.hire.${command.action}`);
    assert.equal(event.payload.references.commandId, command.commandId);
    assert.equal("version" in event.payload.references, false);
    assert.doesNotMatch(JSON.stringify(event.payload), /Fictional scaffold|125.01|130.02/u);
    await assert.rejects(app.command(draftJob, { ...command, ...(command.details
      ? { details: { ...command.details, supplier: "Changed fictional supplier" } } : { expectedVersion: 99 }) }), { code: "HIRE_COMMAND_CONFLICT" });
    if (index === 2) {
      const view = await app.list(draftJob);
      assert.equal(view.items[0].reminder, true);
      assert.equal(view.items[0].neededAfter, "2026-01-02");
      assert.equal(view.items[0].weeklyCost, "130.02");
      assert.deepEqual((await createWorkspaceApplication({ pool: runtime, sessionId }).hires.list(draftJob)).items, view.items);
    }
  }
  const view = await app.list(draftJob);
  assert.equal(view.items[0].status, "off_hire");
  assert.equal(view.items[0].reminder, false);
  await assert.rejects(app.command(draftJob, hireCommand("edit", id, 1, { details: hireDetails })), { code: "HIRE_VERSION_CONFLICT" });
  await assert.rejects(app.command(draftJob, hireCommand("edit", id, 5, { details: hireDetails })), { code: "HIRE_INVALID" });
  assert.equal((await counts()).sends, before.sends, "no local catcher action is created");
  assert.equal(catcher.mock.calls.filter(call => call.arguments.some(value => typeof value === "string" && value.includes("v2.delivery.captured"))).length, 0);
  await verifyTenantChain(DEMO_TENANT_ID);
});

// #1279 pre-review P2: the hire GET only reads the plan (C9), so a job with no plan yet can still record hire.
test("V2-K8: listing hire never makes a work plan, and a job with no plan can still record hire", async () => {
  const { draftJob, sessionId } = await draftForPlan();
  const plans = async () => Number((await admin.query("SELECT count(*) FROM app.v2_work_plan WHERE job_id=$1", [draftJob])).rows[0].count);
  assert.equal(await plans(), 0);
  const app = createWorkspaceApplication({ pool: runtime, sessionId }).hires;
  const empty = await app.list(draftJob);
  assert.deepEqual(empty.tasks, []);
  assert.deepEqual(empty.items, []);
  const id = randomUUID();
  await app.command(draftJob, hireCommand("add", id, 0, { details: { ...hireDetails, neededUntil: "2026-01-03" } }));
  await assert.rejects(app.command(draftJob, hireCommand("link", id, 1, { tasks: [{ quoteRevisionId: randomUUID(),
    scopeItemId: randomUUID(), templateTaskKey: "tiling" }] })), { code: "HIRE_TASK_NOT_FOUND" });
  const [item] = (await app.list(draftJob)).items;
  assert.equal(item.hireId, id);
  assert.equal(item.neededAfter, "2026-01-03");
  assert.equal(await plans(), 0, "neither the list nor a hire command makes the plan");
});

test("V2-K8: a linked task's date comes from the current plan after a new quote revision", async () => {
  const { draftJob, sessionId, lines, save, read, edit } = await draftForPlan();
  let plan = await read();
  const task = plan.tasks[0];
  await edit(planEdit(plan, task, { scheduledDate: "2026-01-02" }));
  plan = await read();
  const app = createWorkspaceApplication({ pool: runtime, sessionId }).hires;
  const id = randomUUID();
  await app.command(draftJob, hireCommand("add", id, 0, { details: hireDetails }));
  await app.command(draftJob, hireCommand("link", id, 1, { tasks: [{ quoteRevisionId: plan.quoteRevisionId,
    scopeItemId: task.scopeItemId, templateTaskKey: task.key }] }));
  const reminderOf = async () => (await app.list(draftJob)).items.find(item => item.hireId === id);
  assert.equal((await reminderOf()).neededAfter, "2026-01-02");
  // A new draft revision refreshes the plan; the builder then moves the same task later.
  await save(1, lines);
  let refreshed = await read();
  assert.notEqual(refreshed.quoteRevisionId, plan.quoteRevisionId);
  const moved = refreshed.tasks.find(next => next.scopeItemId === task.scopeItemId && next.key === task.key);
  assert.ok(moved, "the linked task survives the refresh");
  await edit(planEdit(refreshed, moved, { scheduledDate: "2099-01-04" }));
  const later = await reminderOf();
  assert.equal(later.reminder, false, "the old revision's date must not trigger an off-hire reminder");
  assert.equal(later.neededAfter, null);
  refreshed = await read();
  await edit(planEdit(refreshed, moved, { scheduledDate: "2026-01-03" }));
  assert.equal((await reminderOf()).neededAfter, "2026-01-03", "the current plan's date drives the reminder");
});

test("V2-K8: audit failure rolls back add, edit, link and both status commands", async () => {
  const { HireRepository } = await import("../../packages/db/dist/index.js");
  const { draftJob, sessionId, read } = await draftForPlan();
  const plan = await read();
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const hires = createWorkspaceApplication({ pool: runtime, sessionId }).hires;
  const failing = { async connect() {
    const client = await runtime.connect();
    const query = client.query.bind(client), release = client.release.bind(client);
    client.query = (sql, ...rest) => typeof sql === "string" && sql.includes("app.append_audit(")
      ? Promise.reject(Object.assign(new Error("forced audit failure"), { code: "FORCED" })) : query(sql, ...rest);
    client.release = (...args) => { client.query = query; return release(...args); };
    return client;
  } };
  const id = randomUUID();
  const commands = [hireCommand("add", id, 0, { details: hireDetails }),
    hireCommand("edit", id, 1, { details: { ...hireDetails, supplier: "Fictional replacement" } }),
    hireCommand("link", id, 2, { tasks: [{ quoteRevisionId: plan.quoteRevisionId,
      scopeItemId: plan.tasks[0].scopeItemId, templateTaskKey: plan.tasks[0].key }] }),
    hireCommand("request_off_hire", id, 3), hireCommand("off_hire", id, 4)];
  for (const [index, command] of commands.entries()) {
    await assert.rejects(new HireRepository(failing).command(context, draftJob, sessionId, command), { code: "FORCED" });
    assert.equal((await admin.query("SELECT 1 FROM app.v2_hire_revision WHERE command_id=$1", [command.commandId])).rowCount, 0);
    assert.equal((await hireEvents(draftJob)).length, index);
    await hires.command(draftJob, command);
  }
});

test("V2-K8: forced RLS, least privilege, second firm, wrong-job links and V2-only access", async () => {
  const { draftJob, sessionId, read } = await draftForPlan();
  const plan = await read();
  const outsider = await signIn("second-builder");
  const { context } = await authenticatePracticeSession(runtime, outsider.sessionId);
  const app = createWorkspaceApplication({ pool: runtime, sessionId }).hires;
  const command = hireCommand("add", randomUUID(), 0, { details: hireDetails });
  await app.command(draftJob, command);
  const { rows: [acl] } = await admin.query(`SELECT relforcerowsecurity AS forced,relrowsecurity AS enabled,
    pg_get_userbyid(relowner) AS owner,has_table_privilege('jobguard_runtime',oid,'SELECT') AS read,
    has_table_privilege('jobguard_runtime',oid,'INSERT') AS insert,
    has_table_privilege('jobguard_runtime',oid,'UPDATE,DELETE,TRUNCATE') AS mutate
    FROM pg_class WHERE oid='app.v2_hire_revision'::regclass`);
  assert.deepEqual(acl, { forced: true, enabled: true, owner: "jobguard_migration", read: true, insert: true, mutate: false });
  for (const scope of [context, outsider.realContext]) {
    const query = (sql, values) => withTenant(runtime, scope, db => db.$client.query(sql, values));
    assert.equal((await query("SELECT * FROM app.v2_hire_revision WHERE job_id=$1", [draftJob])).rowCount, 0);
    await assert.rejects(query(`INSERT INTO app.v2_hire_revision
      (tenant_id,job_id,hire_id,item_version,command_id,request,state,actor_membership_id)
      SELECT $1,$2,$3,1,$4,$5,$6,$7`, [DEMO_TENANT_ID, draftJob, randomUUID(), randomUUID(),
      JSON.stringify(command), JSON.stringify({ ...hireDetails, tasks: [], status: "on_hire", offHireDate: null }), randomUUID()]), { code: "42501" });
    for (const sql of ["UPDATE app.v2_hire_revision SET item_version=9", "DELETE FROM app.v2_hire_revision"]) {
      await assert.rejects(query(sql), { code: "42501" });
    }
  }
  assert.equal((await runtime.query("SELECT * FROM app.v2_hire_revision")).rowCount, 0);
  await assert.rejects(createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId }).hires.list(draftJob), { code: "NOT_FOUND" });
  const other = await draftForPlan(); const otherPlan = await other.read();
  await assert.rejects(app.command(draftJob, hireCommand("link", command.hireId, 1, { tasks: [{
    quoteRevisionId: otherPlan.quoteRevisionId, scopeItemId: otherPlan.tasks[0].scopeItemId,
    templateTaskKey: otherPlan.tasks[0].key }] })), { code: "HIRE_TASK_NOT_FOUND" });
  assert.equal((await hireEvents(draftJob)).length, 1);
  for (const [local, mode] of [["0", "synthetic_demo"], ["1", "pilot_no_charge"], ["1", "production_billing"]]) {
    process.env.JOBGUARD_LOCAL_V2 = local; process.env.JOBGUARD_ENV = mode;
    try { await assert.rejects(app.list(draftJob), { code: "SYNTHETIC_MODE_REQUIRED" });
      await assert.rejects(app.command(draftJob, command), { code: "SYNTHETIC_MODE_REQUIRED" });
    } finally { process.env.JOBGUARD_LOCAL_V2 = "1"; process.env.JOBGUARD_ENV = "synthetic_demo"; }
  }
  assert.ok(plan.tasks.length);
});

// V2-E2 replies. Added as its own block; earlier pieces' tests stay as they are.
const replyCommand = fields => ({ version: "v2-fact-reply-command.v1", ...fields });
const linkAnswer = (answer, commandId = randomUUID()) => ({ version: "v2-fact-reply-link.v1", commandId, answer });
// The sealer adds its own audit actor fields; compare only the command's references.
const ownReferences = event => Object.fromEntries(Object.entries(event.payload.references).filter(([key]) => !key.startsWith("audit")));
const tokenOf = receipt => receipt.replyPath.slice("/reply/".length);

async function replySetup() {
  const owner = await signIn("builder");
  const { openFacts, factReplies } = createWorkspaceApplication({ pool: runtime, sessionId: owner.sessionId });
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  const fact = async (fields) => {
    const command = logFact({ neededBy: "2026-12-10", ...fields });
    await openFacts.command(jobId, command);
    return command.commandId;
  };
  const request = (factId, fields = {}) => factReplies.command(jobId, replyCommand({ action: "request", commandId: randomUUID(),
    factId, expectedFactVersion: 1, recipient: { kind: "customer" }, options: null, allowOther: false, expiresInDays: 14, ...fields }));
  return { owner, context, openFacts, factReplies, fact, request };
}

async function replyEvents(type) {
  return (await admin.query(`SELECT event_type AS "eventType", actor_ref AS "actorRef", payload FROM app.audit_event
    WHERE subject_type = 'job' AND subject_ref = $1 AND event_type = $2 ORDER BY sequence`, [jobId, type])).rows;
}

async function replyChain(tenantId) {
  const { rows } = await admin.query(`SELECT id, version, tenant_id AS "tenantId", sequence::int, actor_ref AS "actorRef",
    event_type AS "eventType", subject_type AS "subjectType", subject_ref AS "subjectRef", occurred_at AS "occurredAt",
    payload, payload_hash AS "payloadHash", previous_hash AS "previousHash", event_hash AS "eventHash"
    FROM app.audit_event WHERE tenant_id = $1 ORDER BY sequence`, [tenantId]);
  verifyAuditChain(rows);
}

// Counts the local catcher's metadata lines while a call runs.
async function caught(run) {
  const lines = [];
  const info = console.info;
  console.info = (line, ...rest) => {
    if (typeof line === "string" && line.includes("v2.delivery.captured")) lines.push(JSON.parse(line));
    else info(line, ...rest);
  };
  try { return { result: await run(), lines }; }
  finally { console.info = info; }
}

// Fails the first query that matches, inside whatever transaction is open.
function failingPool(match) {
  return {
    async connect() {
      const client = await runtime.connect();
      const query = client.query.bind(client);
      client.query = (sql, ...rest) => typeof sql === "string" && match(sql)
        ? Promise.reject(Object.assign(new Error("forced failure"), { code: "FORCED" })) : query(sql, ...rest);
      const release = client.release.bind(client);
      client.release = (...args) => { client.query = query; return release(...args); };
      return client;
    },
  };
}
const auditFails = sql => sql.includes("app.append_audit(");

test("V2-E2: a customer request uses the party record, the link records one answer and the builder applies it once", async () => {
  const { owner, context, openFacts, factReplies, fact, request } = await replySetup();
  const before = await effectCounts();
  const factId = await fact({ owner: { kind: "customer" },
    detail: { kind: "customer_choice", question: "Which grout colour for the hall floor?", mayChangePrice: true } });
  // Options belong to a customer choice only; a non-choice gets none.
  await assert.rejects(request(factId), { code: "REPLY_OPTIONS_INVALID" });
  await assert.rejects(request(factId, { options: ["Same", "Same"] }), { code: "REPLY_INVALID_COMMAND" });
  await assert.rejects(request(factId, { options: ["Grey"] }), { code: "REPLY_INVALID_COMMAND" });
  await assert.rejects(request(factId, { options: ["Charcoal grout", "White grout"], expectedFactVersion: 2 }),
    { code: "REPLY_FACT_VERSION_CONFLICT" });

  const command = replyCommand({ action: "request", commandId: randomUUID(), factId, expectedFactVersion: 1,
    recipient: { kind: "customer" }, options: ["Charcoal grout", "White grout"], allowOther: false, expiresInDays: 14 });
  const { result: made, lines } = await caught(() => factReplies.command(jobId, command));
  assert.deepEqual(lines, [{ event: "v2.delivery.captured", kind: "v2_fact_reply_request" }]);
  assert.match(made.replyPath, /^\/reply\/[A-Za-z0-9_-]{43}$/u);
  const token = tokenOf(made);
  const { result: again, lines: none } = await caught(() => factReplies.command(jobId, command));
  assert.deepEqual([again, none], [{ action: "request", id: command.commandId, replayed: true }, []]);
  await assert.rejects(factReplies.command(jobId, { ...command, allowOther: true }), { code: "REPLY_COMMAND_CONFLICT" });

  // The request binds the job's current party record and the email of that customer revision.
  const { rows: [stored] } = await admin.query(`SELECT r.contact_email, r.party_binding_id, r.customer_revision_id, r.token_hash,
      p.binding_id AS current_binding, b.customer_revision_id AS current_revision
    FROM app.v2_fact_reply_request r JOIN app.job_party_current p ON (p.tenant_id, p.job_id) = (r.tenant_id, r.job_id)
    JOIN app.job_party_binding b ON (b.tenant_id, b.id) = (p.tenant_id, p.binding_id) WHERE r.id = $1`, [command.commandId]);
  assert.equal(stored.contact_email, "customer@jobguard-v2.invalid");
  assert.equal(stored.party_binding_id, stored.current_binding);
  assert.equal(stored.customer_revision_id, stored.current_revision);
  assert.equal(stored.token_hash, createHash("sha256").update(token).digest("hex"));

  // The page shows the one question and its stored options, nothing about the job or firm.
  const view = await factReplies.open(token);
  assert.deepEqual(Object.keys(view).sort(), ["allowOther", "answer", "answeredAt", "current", "expiresAt", "kind", "options",
    "question", "recipient", "status"]);
  assert.deepEqual([view.status, view.kind, view.question, view.options, view.allowOther, view.current, view.answer],
    ["open", "customer_choice", "Which grout colour for the hall floor?", ["Charcoal grout", "White grout"], false, true, null]);
  for (const words of [jobId, DEMO_TENANT_ID, "customer@", "Patchwork"]) assert.ok(!JSON.stringify(view).includes(words), words);

  // An option not in the stored list, or "something else" when not allowed, is refused.
  await assert.rejects(factReplies.receive(token, linkAnswer({ choice: "Black grout" })), { code: "REPLY_ANSWER_INVALID" });
  await assert.rejects(factReplies.receive(token, linkAnswer({ other: "Black grout" })), { code: "REPLY_ANSWER_INVALID" });
  await assert.rejects(factReplies.receive(token, linkAnswer({ deliveryDate: "2026-12-01" })), { code: "REPLY_ANSWER_INVALID" });

  const answer = linkAnswer({ choice: "White grout" });
  const both = await Promise.all([factReplies.receive(token, answer), factReplies.receive(token, answer)]);
  assert.deepEqual(both.map(entry => entry.replayed).sort(), [false, true]);
  assert.ok(both.every(entry => entry.id === answer.commandId && entry.current === true));
  await assert.rejects(factReplies.receive(token, linkAnswer({ choice: "Charcoal grout" })), { code: "REPLY_ALREADY_ANSWERED" });
  await assert.rejects(factReplies.receive(token, { ...answer, answer: { choice: "Charcoal grout" } }), { code: "REPLY_ALREADY_ANSWERED" });
  assert.equal((await factReplies.open(token)).status, "answered");
  assert.deepEqual((await factReplies.open(token)).answer, { choice: "White grout", other: false });

  // Recorded, not applied: the fact is still open until the builder presses apply.
  let replies = await factReplies.read(jobId);
  const reply = replies.replies.find(entry => entry.id === answer.commandId);
  assert.deepEqual([reply.status, reply.source, reply.answer], ["ready", "reply_link", { choice: "White grout" }]);
  assert.equal(replies.requests.find(entry => entry.id === command.commandId).status, "answered");
  assert.equal((await openFacts.read(jobId, { ...factQuery, factId }))[0].status, "open");

  const apply = replyCommand({ action: "apply", replyId: answer.commandId, expectedFactVersion: 1 });
  await assert.rejects(factReplies.command(jobId, { ...apply, expectedFactVersion: 2 }), { code: "REPLY_OUT_OF_DATE" });
  const applied = await Promise.allSettled([factReplies.command(jobId, apply), factReplies.command(jobId, apply)]);
  assert.ok(applied.every(entry => entry.status === "fulfilled"), JSON.stringify(applied.map(entry => entry.reason?.code)));
  assert.deepEqual(applied.map(entry => entry.value.replayed).sort(), [false, true]);
  assert.deepEqual(await factReplies.command(jobId, apply), { action: "apply", id: answer.commandId, replayed: true, factVersion: 2 });
  const [answered] = await openFacts.read(jobId, { ...factQuery, factId });
  assert.deepEqual([answered.status, answered.version, answered.answer], ["answered", 2,
    { kind: "customer_choice", choice: "White grout", mayChangePrice: true }]);
  assert.deepEqual(answered.history.map(change => [change.action, change.commandId, change.actorMembershipId]),
    [["log", factId, owner.membershipId], ["answer", answer.commandId, owner.membershipId]]);
  replies = await factReplies.read(jobId);
  assert.equal(replies.replies.find(entry => entry.id === answer.commandId).status, "applied");

  // One event each, references and hashes only: no email, option, question or token.
  const requested = (await replyEvents("v2.fact_reply.requested")).filter(event => event.payload.references.requestId === command.commandId);
  const received = (await replyEvents("v2.fact_reply.received")).filter(event => event.payload.references.replyId === answer.commandId);
  const appliedEvents = (await replyEvents("v2.fact_reply.applied_by_builder")).filter(event => event.payload.references.replyId === answer.commandId);
  assert.deepEqual([requested.length, received.length, appliedEvents.length], [1, 1, 1]);
  assert.equal(requested[0].actorRef, `membership:${owner.membershipId}`);
  assert.deepEqual(ownReferences(requested[0]), { commandId: command.commandId, requestId: command.commandId, factId,
    factVersion: "1", recipientKind: "customer", partyBindingId: stored.party_binding_id, customerRevisionId: stored.customer_revision_id });
  assert.equal(received[0].actorRef, `reply_link:${command.commandId}`);
  assert.deepEqual(ownReferences(received[0]), { commandId: answer.commandId, replyId: answer.commandId,
    requestId: command.commandId, factId, factVersion: "1", source: "reply_link", current: "true" });
  assert.equal(appliedEvents[0].actorRef, `membership:${owner.membershipId}`);
  assert.equal(appliedEvents[0].payload.references.factVersion, "2");
  const payloads = JSON.stringify([requested, received, appliedEvents]);
  for (const words of ["customer@", "grout", "Charcoal", token, stored.token_hash]) assert.ok(!payloads.includes(words), words);
  assert.ok(!JSON.stringify(await replyEvents("v2_open_fact.answer")).includes("White"));
  await replyChain(context.tenantId);
  assert.deepEqual(await effectCounts(), before);
});

// Desktop P1 on #1241: a customer who opened their quote keeps the customer cookie, and a builder may answer from a
// signed-in browser. Neither cookie may block the link's token-only write.
test("V2-E2: the reply link answers through the web route with a customer or builder cookie in the browser", async () => {
  const { owner, factReplies, fact, request: ask } = await replySetup();
  const post = (token, answer, cookies) => fetch(`${origin}/api/v2/replies`, { method: "POST",
    headers: { origin, "content-type": "application/json", ...(cookies && { cookie: cookies }) },
    body: JSON.stringify({ token, ...answer }) });
  for (const cookies of ["jobguard_customer=fictional-earlier-quote-session", owner.cookies]) {
    const factId = await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Side gate code" } });
    const token = tokenOf(await ask(factId));
    const answer = linkAnswer({ arrangement: "Code 4321, left of the bins" });
    const body = await json(await post(token, answer, cookies));
    assert.deepEqual([body.action, body.id, body.replayed], ["receive", answer.commandId, false]);
    assert.equal((await factReplies.open(token)).status, "answered");
    // A foreign origin is still refused, cookie or not.
    const foreign = await fetch(`${origin}/api/v2/replies`, { method: "POST", headers: { origin: "https://attacker.invalid",
      "content-type": "application/json", cookie: cookies }, body: JSON.stringify({ token, ...answer }) });
    assert.equal(foreign.status, 404);
  }
});

test("V2-E2: replies to a changed question, options or customer are kept as out of date and never applied", async () => {
  const { openFacts, factReplies, fact, request } = await replySetup();
  const options = { options: ["Keep the radiator", "Take it off"], allowOther: true };

  // The fact moves on after the link went out: the reply is kept, marked not current, and refused at apply.
  const moved = await fact({ owner: { kind: "customer" },
    detail: { kind: "customer_choice", question: "Paint behind the hall radiator?", mayChangePrice: false } });
  const first = await request(moved, options);
  await openFacts.command(jobId, factCommand({ action: "mark_out_of_date", factId: moved, expectedVersion: 1 }));
  assert.equal((await factReplies.open(tokenOf(first))).current, false);
  const late = linkAnswer({ other: "Only if it is easy" });
  assert.equal((await factReplies.receive(tokenOf(first), late)).current, false);
  let view = await factReplies.read(jobId);
  assert.equal(view.replies.find(entry => entry.id === late.commandId).status, "out_of_date");
  await assert.rejects(factReplies.command(jobId, replyCommand({ action: "apply", replyId: late.commandId, expectedFactVersion: 1 })),
    { code: "REPLY_OUT_OF_DATE" });
  await assert.rejects(factReplies.command(jobId, replyCommand({ action: "apply", replyId: late.commandId, expectedFactVersion: 2 })),
    { code: "REPLY_OUT_OF_DATE" });
  assert.equal((await openFacts.read(jobId, { ...factQuery, factId: moved }))[0].status, "out_of_date");

  // Changing the options makes a new request; the old token's reply is out of date, the new one applies.
  const choice = await fact({ owner: { kind: "customer" },
    detail: { kind: "customer_choice", question: "Gloss or satin for the hall skirting?", mayChangePrice: false } });
  const old = await request(choice, { options: ["Gloss", "Satin"], allowOther: false });
  const fresh = await request(choice, { options: ["Gloss", "Satin", "Eggshell"], allowOther: false });
  assert.equal((await factReplies.open(tokenOf(old))).current, false);
  const oldReply = linkAnswer({ choice: "Gloss" });
  assert.equal((await factReplies.receive(tokenOf(old), oldReply)).current, false);
  await assert.rejects(factReplies.command(jobId, replyCommand({ action: "apply", replyId: oldReply.commandId, expectedFactVersion: 1 })),
    { code: "REPLY_OUT_OF_DATE" });
  const newReply = linkAnswer({ choice: "Eggshell" });
  assert.equal((await factReplies.receive(tokenOf(fresh), newReply)).current, true);
  assert.equal((await factReplies.command(jobId, replyCommand({ action: "apply", replyId: newReply.commandId,
    expectedFactVersion: 1 }))).factVersion, 2);

  // A new customer revision on the job makes an open customer request out of date.
  const access = await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Where should the skip go?" } });
  const pending = await request(access);
  const answered = await request(await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Key safe code?" } }));
  const answeredReply = linkAnswer({ arrangement: "Under the mat" });
  await factReplies.receive(tokenOf(answered), answeredReply);
  const { rows: [party] } = await admin.query(`SELECT b.*, r.customer_id AS rev_customer, r.revision AS rev_number, r.payload
    FROM app.job_party_current p JOIN app.job_party_binding b ON (b.tenant_id, b.id) = (p.tenant_id, p.binding_id)
    JOIN app.customer_revision r ON (r.tenant_id, r.id) = (b.tenant_id, b.customer_revision_id) WHERE p.job_id = $1`, [jobId]);
  const revisionId = randomUUID();
  const bindingId = randomUUID();
  await admin.query(`INSERT INTO app.customer_revision (tenant_id, id, customer_id, revision, payload) VALUES ($1,$2,$3,$4,$5)`,
    [party.tenant_id, revisionId, party.customer_id, (await admin.query(`SELECT max(revision)::int + 1 AS n FROM app.customer_revision
      WHERE customer_id = $1`, [party.customer_id])).rows[0].n, { ...party.payload, phone: "+447700900042" }]);
  await admin.query(`INSERT INTO app.job_party_binding (tenant_id, id, job_id, revision, customer_id, customer_revision_id,
    paying_party_id, paying_party_revision_id, site_id, site_revision_id, provenance)
    SELECT tenant_id, $2, job_id, revision + 1, customer_id, $3, paying_party_id, paying_party_revision_id, site_id,
      site_revision_id, 'entered' FROM app.job_party_binding WHERE id = $1`, [party.id, bindingId, revisionId]);
  await admin.query("UPDATE app.job_party_current SET binding_id = $1 WHERE job_id = $2", [bindingId, jobId]);
  assert.equal((await factReplies.open(tokenOf(pending))).current, false);
  view = await factReplies.read(jobId);
  assert.equal(view.requests.find(entry => entry.id === pending.id).current, false);
  assert.equal(view.replies.find(entry => entry.id === answeredReply.commandId).status, "out_of_date");
  await assert.rejects(factReplies.command(jobId, replyCommand({ action: "apply", replyId: answeredReply.commandId,
    expectedFactVersion: 1 })), { code: "REPLY_OUT_OF_DATE" });
  // A new request binds the new revision and applies.
  const rebound = await request(access);
  const { rows: [bound] } = await admin.query("SELECT party_binding_id, customer_revision_id FROM app.v2_fact_reply_request WHERE id = $1",
    [rebound.id]);
  assert.deepEqual(bound, { party_binding_id: bindingId, customer_revision_id: revisionId });
  const reboundReply = linkAnswer({ arrangement: "On the drive" });
  assert.equal((await factReplies.receive(tokenOf(rebound), reboundReply)).current, true);
  assert.equal((await factReplies.command(jobId, replyCommand({ action: "apply", replyId: reboundReply.commandId,
    expectedFactVersion: 1 }))).factVersion, 2);
});

test("V2-E2: merchant and crew replies go only to the recorded recipient named on the fact", async () => {
  const { context, owner, openFacts, factReplies, fact, request } = await replySetup();
  const { rows: [merchant] } = await admin.query("SELECT id, name FROM app.merchant WHERE tenant_id = $1", [DEMO_TENANT_ID]);
  const delivery = await fact({ owner: { kind: "merchant", name: merchant.name },
    detail: { kind: "merchant_delivery_date", item: "Hall floor tiles, 4 packs" } });
  const crew = await fact({ owner: { kind: "crew_member", name: "Fictional Tiler" },
    detail: { kind: "crew_availability", need: "Grout the hall on Thursday" } });
  const record = fields => factReplies.command(jobId, replyCommand({ action: "record_recipient", commandId: randomUUID(),
    merchantId: null, displayName: null, correctsId: null, ...fields }));

  // Practice addresses only, both in the contract and in the database.
  for (const contactEmail of ["orders@teacup.example", "Merchant@jobguard-v2.invalid", "merchant@jobguard-v2.invalid.com"]) {
    await assert.rejects(record({ role: "merchant", merchantId: merchant.id, contactEmail }), { code: "REPLY_INVALID_COMMAND" });
  }
  await assert.rejects(record({ role: "merchant", merchantId: merchant.id, displayName: merchant.name, contactEmail: "nobody@jobguard-v2.invalid" }),
    { code: "REPLY_RECIPIENT_INVALID" });
  await assert.rejects(record({ role: "crew_member", merchantId: merchant.id, contactEmail: "tiler@jobguard-v2.invalid" }),
    { code: "REPLY_INVALID_COMMAND" });
  const insert = (fields) => withTenant(runtime, context, db => db.$client.query(`INSERT INTO app.v2_reply_recipient
    (tenant_id, job_id, id, role, display_name, merchant_id, contact_email, request_digest, recorded_by)
    VALUES ($1,$2,$3,'merchant',$4,$5,$6,$7,$8)`, [DEMO_TENANT_ID, jobId, randomUUID(), fields.name, fields.merchantId ?? null,
    fields.email ?? "merchant@jobguard-v2.invalid", "0".repeat(64), owner.membershipId]));
  await assert.rejects(insert({ name: merchant.name, email: "orders@teacup.example" }), { code: "23514" });
  // A known merchant's name must be the merchant record's name.
  await assert.rejects(insert({ name: "Another Merchant", merchantId: merchant.id }), { code: "23503" });

  await assert.rejects(record({ role: "merchant", merchantId: merchant.id, displayName: "Another Merchant",
    contactEmail: "merchant@jobguard-v2.invalid" }), { code: "REPLY_RECIPIENT_INVALID" });
  const merchantRow = await record({ role: "merchant", merchantId: merchant.id, displayName: merchant.name,
    contactEmail: "merchant@jobguard-v2.invalid" });
  const wrongName = await record({ role: "merchant", displayName: "Fictional Other Merchant", contactEmail: "merchant@jobguard-v2.invalid" });
  const tiler = await record({ role: "crew_member", displayName: "Fictional Tiler", contactEmail: "tiler@jobguard-v2.invalid" });
  const { rows: [copied] } = await admin.query("SELECT display_name, merchant_id FROM app.v2_reply_recipient WHERE id = $1", [merchantRow.id]);
  assert.deepEqual(copied, { display_name: merchant.name, merchant_id: merchant.id });
  const recorded = (await replyEvents("v2.reply_recipient.recorded")).find(event => event.payload.references.recipientId === merchantRow.id);
  assert.deepEqual(ownReferences(recorded), { commandId: merchantRow.id, recipientId: merchantRow.id, role: "merchant",
    merchantId: merchant.id });
  assert.equal(recorded.payload.hashes.contact, createHash("sha256").update("merchant@jobguard-v2.invalid").digest("hex"));
  assert.ok(!JSON.stringify(recorded).includes("merchant@"));

  // The recipient must match the fact's owner role and name, and a customer only answers customer facts.
  const to = recipientId => ({ recipient: { kind: "recorded", recipientId } });
  await assert.rejects(request(delivery, to(wrongName.id)), { code: "REPLY_RECIPIENT_MISMATCH" });
  await assert.rejects(request(delivery, to(tiler.id)), { code: "REPLY_RECIPIENT_MISMATCH" });
  await assert.rejects(request(crew, to(merchantRow.id)), { code: "REPLY_RECIPIENT_MISMATCH" });
  await assert.rejects(request(crew), { code: "REPLY_RECIPIENT_MISMATCH" });
  await assert.rejects(request(delivery), { code: "REPLY_RECIPIENT_MISMATCH" });
  const choice = await fact({ owner: { kind: "merchant", name: merchant.name },
    detail: { kind: "customer_choice", question: "Which tile finish?", mayChangePrice: false } });
  await assert.rejects(request(choice, { ...to(merchantRow.id), options: ["Gloss", "Matt"] }), { code: "REPLY_RECIPIENT_MISMATCH" });

  const { result: sent, lines } = await caught(() => request(delivery, to(merchantRow.id)));
  assert.deepEqual(lines, [{ event: "v2.delivery.captured", kind: "v2_fact_reply_request" }]);
  const { rows: [pinned] } = await admin.query("SELECT recipient_kind, recipient_id, contact_email FROM app.v2_fact_reply_request WHERE id = $1",
    [sent.id]);
  assert.deepEqual(pinned, { recipient_kind: "merchant", recipient_id: merchantRow.id, contact_email: "merchant@jobguard-v2.invalid" });
  const date = linkAnswer({ deliveryDate: "2026-12-04" });
  await assert.rejects(factReplies.receive(tokenOf(sent), linkAnswer({ deliveryDate: "2026-02-30" })), { code: "REPLY_ANSWER_INVALID" });
  await factReplies.receive(tokenOf(sent), date);
  await factReplies.command(jobId, replyCommand({ action: "apply", replyId: date.commandId, expectedFactVersion: 1 }));
  assert.deepEqual((await openFacts.read(jobId, { ...factQuery, factId: delivery }))[0].answer,
    { kind: "merchant_delivery_date", deliveryDate: "2026-12-04" });

  // A corrected recipient never re-points an open request: the old one goes out of date, a new one is needed.
  const crewRequest = await request(crew, to(tiler.id));
  await assert.rejects(record({ role: "merchant", displayName: "Fictional Tiler", contactEmail: "decorator@jobguard-v2.invalid",
    correctsId: tiler.id }), { code: "REPLY_RECIPIENT_INVALID" });
  const corrected = await record({ role: "crew_member", displayName: "Fictional Tiler", contactEmail: "decorator@jobguard-v2.invalid",
    correctsId: tiler.id });
  await assert.rejects(record({ role: "crew_member", displayName: "Fictional Tiler", contactEmail: "tiler@jobguard-v2.invalid",
    correctsId: tiler.id }), { code: "REPLY_RECIPIENT_INVALID" });
  await assert.rejects(request(crew, to(tiler.id)), { code: "REPLY_RECIPIENT_INVALID" });
  const stale = linkAnswer({ available: true });
  assert.equal((await factReplies.receive(tokenOf(crewRequest), stale)).current, false);
  await assert.rejects(factReplies.command(jobId, replyCommand({ action: "apply", replyId: stale.commandId, expectedFactVersion: 1 })),
    { code: "REPLY_OUT_OF_DATE" });
  const view = await factReplies.read(jobId);
  assert.deepEqual(view.recipients.filter(entry => [tiler.id, corrected.id].includes(entry.id)).map(entry => [entry.id, entry.current]),
    [[tiler.id, false], [corrected.id, true]]);
  const correctedRequest = await request(crew, to(corrected.id));
  const yes = linkAnswer({ available: false });
  assert.equal((await factReplies.receive(tokenOf(correctedRequest), yes)).current, true);
  await factReplies.command(jobId, replyCommand({ action: "apply", replyId: yes.commandId, expectedFactVersion: 1 }));
  assert.deepEqual((await openFacts.read(jobId, { ...factQuery, factId: crew }))[0].answer, { kind: "crew_availability", available: false });
});

test("V2-E2: a reply pasted from a call answers the fact on screen, and each kind maps to E1's own answer", async () => {
  const { owner, openFacts, factReplies, fact } = await replySetup();
  const access = await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Can we park on the drive?" } });
  const paste = fields => replyCommand({ action: "paste", commandId: randomUUID(), expectedFactVersion: 1, ...fields });
  await assert.rejects(factReplies.command(jobId, paste({ factId: access, answer: { available: true } })), { code: "REPLY_ANSWER_INVALID" });
  await assert.rejects(factReplies.command(jobId, paste({ factId: access, answer: { choice: "Yes" } })), { code: "REPLY_INVALID_COMMAND" });
  const pasted = paste({ factId: access, answer: { arrangement: "Yes, after 9am" } });
  await assert.rejects(factReplies.command(jobId, { ...pasted, expectedFactVersion: 2 }), { code: "REPLY_FACT_VERSION_CONFLICT" });
  assert.deepEqual(await factReplies.command(jobId, pasted), { action: "paste", id: pasted.commandId, replayed: false });
  assert.deepEqual(await factReplies.command(jobId, pasted), { action: "paste", id: pasted.commandId, replayed: true });
  await assert.rejects(factReplies.command(jobId, { ...pasted, answer: { arrangement: "No" } }), { code: "REPLY_COMMAND_CONFLICT" });
  const event = (await replyEvents("v2.fact_reply.received")).find(entry => entry.payload.references.replyId === pasted.commandId);
  assert.equal(event.actorRef, `membership:${owner.membershipId}`);
  assert.equal(event.payload.references.source, "pasted_by_builder");
  assert.ok(!JSON.stringify(event).includes("9am"));
  await factReplies.command(jobId, replyCommand({ action: "apply", replyId: pasted.commandId, expectedFactVersion: 1 }));
  assert.deepEqual((await openFacts.read(jobId, { ...factQuery, factId: access }))[0].answer,
    { kind: "access", arrangement: "Yes, after 9am" });
  // Applying a closed fact again is refused, and a pasted reply to an answered fact is refused.
  await assert.rejects(factReplies.command(jobId, paste({ factId: access, expectedFactVersion: 2, answer: { arrangement: "No" } })),
    { code: "REPLY_FACT_CLOSED" });

  // Every kind's reply becomes an answer E1's own parser accepts.
  const facts = { customer_choice: { question: "Q", mayChangePrice: true }, merchant_delivery_date: { item: "I" },
    crew_availability: { need: "N" }, access: { need: "N" } };
  const answers = { customer_choice: [{ choice: "A" }, { other: "B" }], merchant_delivery_date: [{ deliveryDate: "2026-12-04" }],
    crew_availability: [{ available: true }], access: [{ arrangement: "Keys" }] };
  for (const kind of Object.keys(facts)) {
    for (const reply of answers[kind]) {
      const mapped = openFactAnswerFor({ kind, mayChangePrice: kind === "customer_choice" ? facts[kind].mayChangePrice : null }, reply);
      openFactCommandV1.parse({ version: "v2-open-fact-command.v1", action: "answer", commandId: randomUUID(), factId: randomUUID(),
        expectedVersion: 1, answer: mapped });
      if (kind === "customer_choice") assert.deepEqual(mapped, { kind, choice: reply.choice ?? reply.other, mayChangePrice: true });
    }
  }
});

test("V2-E2: applying waits on the same fact lock as a new request, so no newer request slips in between", async () => {
  const { factReplies, fact } = await replySetup();
  const factId = await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Key under the mat?" } });
  const pasted = replyCommand({ action: "paste", commandId: randomUUID(), factId, expectedFactVersion: 1, answer: { arrangement: "Yes" } });
  await factReplies.command(jobId, pasted);
  const holder = await admin.connect();
  let settled = false;
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 2013))", [`${DEMO_TENANT_ID}:fact:${factId}`]);
    const applying = factReplies.command(jobId, replyCommand({ action: "apply", replyId: pasted.commandId, expectedFactVersion: 1 }))
      .finally(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(settled, false, "apply must wait for the fact lock that request() holds");
    await holder.query("COMMIT");
    assert.equal((await applying).factVersion, 2);
  } finally { holder.release(); }
});

test("V2-E2: applying also waits on the recipient correction lock, so no correction slips in between", async () => {
  const { factReplies, fact } = await replySetup();
  const factId = await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Bins out on the day?" } });
  const pasted = replyCommand({ action: "paste", commandId: randomUUID(), factId, expectedFactVersion: 1, answer: { arrangement: "Yes" } });
  await factReplies.command(jobId, pasted);
  const holder = await admin.connect();
  let settled = false;
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 2013))", [`${DEMO_TENANT_ID}:recipient:${jobId}`]);
    const applying = factReplies.command(jobId, replyCommand({ action: "apply", replyId: pasted.commandId, expectedFactVersion: 1 }))
      .finally(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(settled, false, "apply must wait for the lock that recordRecipient() holds");
    await holder.query("COMMIT");
    assert.equal((await applying).factVersion, 2);
  } finally { holder.release(); }
});

test("V2-E2: applying also waits on a customer rebinding, which holds the job row", async () => {
  const { factReplies, fact } = await replySetup();
  const factId = await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Alarm code needed?" } });
  const pasted = replyCommand({ action: "paste", commandId: randomUUID(), factId, expectedFactVersion: 1, answer: { arrangement: "No" } });
  await factReplies.command(jobId, pasted);
  const holder = await admin.connect();
  let settled = false;
  try {
    await holder.query("BEGIN");
    // app.bind_job_parties() takes this row lock first.
    await holder.query("SELECT 1 FROM app.job WHERE (tenant_id, id) = ($1, $2) FOR UPDATE", [DEMO_TENANT_ID, jobId]);
    const applying = factReplies.command(jobId, replyCommand({ action: "apply", replyId: pasted.commandId, expectedFactVersion: 1 }))
      .finally(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(settled, false, "apply must wait for the job row a rebinding holds");
    // A rebinding then appends its audit batch. Apply must not hold the audit head while it
    // waits for the job row, or the two would deadlock.
    await holder.query("SET LOCAL lock_timeout = '5s'");
    await holder.query("SELECT 1 FROM audit_control.audit_head WHERE tenant_id = $1 FOR UPDATE", [DEMO_TENANT_ID]);
    await holder.query("COMMIT");
    assert.equal((await applying).factVersion, 2);
  } finally { holder.release(); }
});

test("V2-E2: a customer rebinding that commits while apply waits leaves the reply out of date", async () => {
  const { factReplies, fact, request } = await replySetup();
  const sent = await request(await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Water off at the stopcock?" } }));
  const answer = linkAnswer({ arrangement: "Yes, under the sink" });
  assert.equal((await factReplies.receive(tokenOf(sent), answer)).current, true);
  const holder = await admin.connect();
  let settled = false;
  try {
    await holder.query("BEGIN");
    await holder.query("SET LOCAL lock_timeout = '5s'");
    // app.bind_job_parties() order: the job row, the binding change, then the audit head.
    await holder.query("SELECT 1 FROM app.job WHERE (tenant_id, id) = ($1, $2) FOR UPDATE", [DEMO_TENANT_ID, jobId]);
    const applying = factReplies.command(jobId, replyCommand({ action: "apply", replyId: answer.commandId, expectedFactVersion: 1 }))
      .finally(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(settled, false, "apply must wait for the job row a rebinding holds");
    const { rows: [party] } = await holder.query(`SELECT b.*, r.revision AS rev_number, r.payload
      FROM app.job_party_current p JOIN app.job_party_binding b ON (b.tenant_id, b.id) = (p.tenant_id, p.binding_id)
      JOIN app.customer_revision r ON (r.tenant_id, r.id) = (b.tenant_id, b.customer_revision_id) WHERE p.job_id = $1`, [jobId]);
    const revisionId = randomUUID();
    const bindingId = randomUUID();
    await holder.query(`INSERT INTO app.customer_revision (tenant_id, id, customer_id, revision, payload) VALUES ($1,$2,$3,$4,$5)`,
      [party.tenant_id, revisionId, party.customer_id, (await holder.query(`SELECT max(revision)::int + 1 AS n FROM app.customer_revision
        WHERE customer_id = $1`, [party.customer_id])).rows[0].n, { ...party.payload, phone: "+447700900043" }]);
    await holder.query(`INSERT INTO app.job_party_binding (tenant_id, id, job_id, revision, customer_id, customer_revision_id,
      paying_party_id, paying_party_revision_id, site_id, site_revision_id, provenance)
      SELECT tenant_id, $2, job_id, revision + 1, customer_id, $3, paying_party_id, paying_party_revision_id, site_id,
        site_revision_id, 'entered' FROM app.job_party_binding WHERE id = $1`, [party.id, bindingId, revisionId]);
    await holder.query("UPDATE app.job_party_current SET binding_id = $1 WHERE job_id = $2", [bindingId, jobId]);
    await holder.query("SELECT 1 FROM audit_control.audit_head WHERE tenant_id = $1 FOR UPDATE", [DEMO_TENANT_ID]);
    await holder.query("COMMIT");
    await assert.rejects(applying, { code: "REPLY_OUT_OF_DATE" });
  } finally { holder.release(); }
  const view = await factReplies.read(jobId);
  assert.equal(view.replies.find(entry => entry.id === answer.commandId).status, "out_of_date");
});

test("V2-E2: a link transaction may seal exactly one received event, carrying the stored reply's own content", async () => {
  const { fact, request } = await replySetup();
  const sent = await request(await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Parking on the drive?" } }));
  const hash = createHash("sha256").update(tokenOf(sent)).digest("hex");
  const replyId = randomUUID();
  const digest = "a".repeat(64);
  const client = await runtime.connect();
  try {
    await client.query("BEGIN");
    const { rows: [{ saved }] } = await client.query("SELECT app.v2_fact_reply_receive($1, $2, $3, $4::jsonb) AS saved",
      [hash, replyId, digest, JSON.stringify({ arrangement: "Yes, on the left" })]);
    assert.equal(saved.status, "recorded");
    const event = (hashes, extra = {}) => JSON.stringify([{ id: randomUUID(), version: "audit.v1", actorRef: `reply_link:${saved.requestId}`,
      eventType: "v2.fact_reply.received", subjectType: "job", subjectRef: saved.jobId, payload: { references: {
        commandId: replyId, replyId, requestId: saved.requestId, factId: saved.factId, factVersion: String(saved.factVersion),
        source: "reply_link", current: String(saved.current), ...extra }, hashes, classifications: { action: "operational" } } }]);
    const append = async body => {
      await client.query("SAVEPOINT attempt");
      try { await client.query("SELECT id FROM app.append_audit($1::jsonb)", [body]); await client.query("RELEASE SAVEPOINT attempt"); return true; }
      catch (error) { await client.query("ROLLBACK TO SAVEPOINT attempt"); assert.equal(error.code, "42501", error.message); return false; }
    };
    // Other content for the same reply is refused, then the true event seals once and only once.
    assert.equal(await append(event({ request: "b".repeat(64) })), false);
    assert.equal(await append(event({ request: digest }, { factVersion: "9" })), false);
    assert.equal(await append(event({ request: digest })), true);
    assert.equal(await append(event({ request: digest })), false);
    await client.query("SELECT app.v2_fact_reply_close()");
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
  const sealed = (await replyEvents("v2.fact_reply.received")).filter(entry => entry.payload.references.replyId === replyId);
  assert.equal(sealed.length, 1);
  await replyChain(DEMO_TENANT_ID);
});

test("V2-E2: expired and cancelled links are refused plainly, and failed token attempts are limited", async () => {
  const { factReplies, fact, request } = await replySetup();
  const factId = await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Is the side gate unlocked?" } });
  const cancelled = await request(factId);
  const cancel = replyCommand({ action: "cancel", commandId: randomUUID(), requestId: cancelled.id });
  assert.deepEqual(await factReplies.command(jobId, cancel), { action: "cancel", id: cancelled.id, replayed: false });
  assert.deepEqual(await factReplies.command(jobId, cancel), { action: "cancel", id: cancelled.id, replayed: true });
  await assert.rejects(factReplies.command(jobId, { ...cancel, commandId: randomUUID() }), { code: "REPLY_CLOSED" });
  await assert.rejects(factReplies.open(tokenOf(cancelled)), { code: "REPLY_LINK_REFUSED" });
  // The token never appears in an error: the refusal carries the code only.
  const refusal = await factReplies.open(tokenOf(cancelled)).catch(error => error);
  for (const text of [refusal.message, refusal.stack ?? "", JSON.stringify(refusal)]) assert.ok(!text.includes(tokenOf(cancelled)));
  await assert.rejects(factReplies.receive(tokenOf(cancelled), linkAnswer({ arrangement: "Yes" })), { code: "REPLY_LINK_REFUSED" });

  const expired = await request(factId);
  await admin.query(`UPDATE app.v2_fact_reply_request SET requested_at = now() - interval '20 days',
    expires_at = now() - interval '1 day' WHERE id = $1`, [expired.id]);
  await assert.rejects(factReplies.open(tokenOf(expired)), { code: "REPLY_LINK_REFUSED" });
  await assert.rejects(factReplies.receive(tokenOf(expired), linkAnswer({ arrangement: "Yes" })), { code: "REPLY_LINK_REFUSED" });
  await assert.rejects(factReplies.open("A".repeat(43)), { code: "REPLY_LINK_REFUSED" });
  await assert.rejects(factReplies.open("not-a-token"), { code: "REPLY_LINK_REFUSED" });
  const { rows: [{ replies }] } = await admin.query("SELECT count(*)::int AS replies FROM app.v2_fact_reply WHERE request_id = ANY($1)",
    [[cancelled.id, expired.id]]);
  assert.equal(replies, 0);
  const view = await factReplies.read(jobId);
  assert.deepEqual([cancelled.id, expired.id].map(id => view.requests.find(entry => entry.id === id).status), ["cancelled", "expired"]);

  // After 20 failed attempts in ten minutes, even a good token is refused until the window passes.
  const good = await request(factId);
  assert.equal((await factReplies.open(tokenOf(good))).status, "open");
  const { rows: [{ failures }] } = await admin.query(`SELECT count(*)::int AS failures FROM control_plane.v2_fact_reply_failure
    WHERE failed_at > clock_timestamp() - interval '10 minutes'`);
  assert.ok(failures >= 4, String(failures));
  await admin.query(`INSERT INTO control_plane.v2_fact_reply_failure SELECT clock_timestamp() FROM generate_series(1, 20)`);
  try {
    await assert.rejects(factReplies.open(tokenOf(good)), { code: "REPLY_LINK_REFUSED" });
    await assert.rejects(factReplies.receive(tokenOf(good), linkAnswer({ arrangement: "Yes" })), { code: "REPLY_LINK_REFUSED" });
  } finally {
    await admin.query("DELETE FROM control_plane.v2_fact_reply_failure");
  }
  assert.equal((await factReplies.open(tokenOf(good))).status, "open");
  // The scope table never keeps a row after a transaction.
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM control_plane.v2_fact_reply_scope")).rows[0].n, 0);
});

test("V2-E2: forced reply policies hide every row from the second firm, and recorded rows are immutable", async () => {
  const { owner, context, factReplies, fact, request } = await replySetup();
  const factId = await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Bin day for the skip?" } });
  const sent = await request(factId);
  const reply = linkAnswer({ arrangement: "Tuesday" });
  await factReplies.receive(tokenOf(sent), reply);
  const cancelledRequest = await request(factId);
  await factReplies.command(jobId, replyCommand({ action: "cancel", commandId: randomUUID(), requestId: cancelledRequest.id }));
  const recipient = await factReplies.command(jobId, replyCommand({ action: "record_recipient", commandId: randomUUID(),
    role: "crew_member", merchantId: null, displayName: "Fictional Decorator", contactEmail: "decorator@jobguard-v2.invalid", correctsId: null }));
  const applyFact = await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Alarm code?" } });
  const pasted = replyCommand({ action: "paste", commandId: randomUUID(), factId: applyFact, expectedFactVersion: 1,
    answer: { arrangement: "Customer will be in" } });
  await factReplies.command(jobId, pasted);
  await factReplies.command(jobId, replyCommand({ action: "apply", replyId: pasted.commandId, expectedFactVersion: 1 }));

  const outsider = await signIn("second-builder");
  const { factReplies: theirs } = createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId });
  await assert.rejects(theirs.read(jobId), { code: "NOT_FOUND" });
  await assert.rejects(theirs.command(jobId, replyCommand({ action: "request", commandId: randomUUID(), factId, expectedFactVersion: 1,
    recipient: { kind: "customer" }, options: null, allowOther: false, expiresInDays: 14 })), { code: "NOT_FOUND" });
  await assert.rejects(theirs.command(jobId, replyCommand({ action: "apply", replyId: reply.commandId, expectedFactVersion: 1 })),
    { code: "NOT_FOUND" });

  const { context: theirContext } = await authenticatePracticeSession(runtime, outsider.sessionId);
  const query = (scope, sql, params) => withTenant(runtime, scope, db => db.$client.query(sql, params));
  const rows = { "app.v2_reply_recipient": ["id", recipient.id], "app.v2_fact_reply_request": ["id", sent.id],
    "app.v2_fact_reply_cancel": ["request_id", cancelledRequest.id], "app.v2_fact_reply": ["id", reply.commandId],
    "app.v2_fact_reply_applied": ["reply_id", pasted.commandId] };
  for (const [table, [column, id]] of Object.entries(rows)) {
    const { rows: [acl] } = await admin.query(`SELECT relrowsecurity AND relforcerowsecurity AS forced, relowner::regrole::text AS owner,
      has_table_privilege('jobguard_runtime', oid, 'SELECT') AS can_read, has_table_privilege('jobguard_runtime', oid, 'INSERT') AS can_insert,
      has_table_privilege('jobguard_runtime', oid, 'UPDATE,DELETE,TRUNCATE') AS can_mutate,
      has_table_privilege('jobguard_identity', oid, 'SELECT,INSERT,UPDATE,DELETE') AS identity_access,
      has_table_privilege('jobguard_worker', oid, 'SELECT,INSERT,UPDATE,DELETE') AS worker_access
      FROM pg_class WHERE oid = $1::regclass`, [table]);
    assert.deepEqual(acl, { forced: true, owner: "jobguard_migration", can_read: true, can_insert: true, can_mutate: false,
      identity_access: false, worker_access: false }, table);
    const filter = `WHERE (tenant_id, job_id, ${column}) = ($1, $2, $3)`;
    const key = [DEMO_TENANT_ID, jobId, id];
    assert.equal((await query(context, `SELECT * FROM ${table} ${filter}`, key)).rowCount, 1, table);
    // Immutable to the app role, even in its own firm.
    await assert.rejects(query(context, `UPDATE ${table} SET tenant_id = tenant_id ${filter}`, key), { code: "42501" }, table);
    await assert.rejects(query(context, `DELETE FROM ${table} ${filter}`, key), { code: "42501" }, table);
    for (const scope of [outsider.realContext, theirContext]) {
      assert.equal((await query(scope, `SELECT * FROM ${table} ${filter}`, key)).rowCount, 0, table);
      await assert.rejects(query(scope, `UPDATE ${table} SET tenant_id = tenant_id ${filter}`, key), { code: "42501" });
      await assert.rejects(query(scope, `DELETE FROM ${table} ${filter}`, key), { code: "42501" });
    }
    assert.equal((await runtime.query(`SELECT * FROM ${table} ${filter}`, key)).rowCount, 0, table);
  }
  for (const scope of [outsider.realContext, theirContext]) {
    await assert.rejects(query(scope, `INSERT INTO app.v2_reply_recipient (tenant_id, job_id, id, role, display_name, contact_email,
      request_digest, recorded_by) VALUES ($1,$2,$3,'crew_member','X','tiler@jobguard-v2.invalid',$4,$5)`,
    [DEMO_TENANT_ID, jobId, randomUUID(), "0".repeat(64), owner.membershipId]), { code: "42501", message: /row-level security policy/u });
    await assert.rejects(query(scope, `INSERT INTO app.v2_fact_reply (tenant_id, job_id, id, fact_id, fact_version, source,
      arrangement, request_digest, recorded_by) VALUES ($1,$2,$3,$4,1,'pasted_by_builder','X',$5,$6)`,
    [DEMO_TENANT_ID, jobId, randomUUID(), factId, "0".repeat(64), owner.membershipId]), { code: "42501", message: /row-level security policy/u });
  }
  // Runtime cannot call the link's private helpers or open its scope directly.
  for (const sql of ["SELECT app.v2_fact_reply_scope_open($1)", "SELECT app.v2_fact_reply_scoped($1::uuid, $1::uuid)"]) {
    await assert.rejects(runtime.query(sql, [randomUUID()]), { code: "42501" });
  }
  await assert.rejects(runtime.query("SELECT * FROM control_plane.v2_fact_reply_scope"), { code: "42501" });
});

test("V2-E2: replies stay disabled outside local V2", async () => {
  const { factReplies, fact, request } = await replySetup();
  const sent = await request(await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Doorbell works?" } }));
  const previous = process.env.JOBGUARD_LOCAL_V2;
  delete process.env.JOBGUARD_LOCAL_V2;
  try {
    await assert.rejects(factReplies.read(jobId), { code: "SYNTHETIC_MODE_REQUIRED" });
    await assert.rejects(factReplies.open(tokenOf(sent)), { code: "SYNTHETIC_MODE_REQUIRED" });
    await assert.rejects(factReplies.receive(tokenOf(sent), linkAnswer({ arrangement: "Yes" })), { code: "SYNTHETIC_MODE_REQUIRED" });
  } finally { process.env.JOBGUARD_LOCAL_V2 = previous; }
});

// Audit-chain evidence, one case per command (V2-CI2 guard): one event, an exact replay adds none,
// and a forced failure rolls back the command's rows and event together.
test("audit-chain: packages/db/src/v2-fact-reply-repository.ts#FactReplyRepository.recordRecipient", async () => {
  const { owner, context, factReplies } = await replySetup();
  const command = replyCommand({ action: "record_recipient", commandId: randomUUID(), role: "crew_member", merchantId: null,
    displayName: "Fictional Plasterer", contactEmail: "decorator@jobguard-v2.invalid", correctsId: null });
  const before = await replyEvents("v2.reply_recipient.recorded");
  await assert.rejects(new FactReplyRepository(failingPool(auditFails)).command(context, jobId, owner.sessionId, command), { code: "FORCED" });
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_reply_recipient WHERE id = $1", [command.commandId])).rows[0].n, 0,
    "audit-chain: rollback");
  assert.deepEqual(await replyEvents("v2.reply_recipient.recorded"), before);
  await factReplies.command(jobId, command);
  const recorded = await replyEvents("v2.reply_recipient.recorded");
  assert.equal(recorded.length, before.length + 1, "audit-chain: event");
  assert.equal(recorded.at(-1).payload.references.commandId, command.commandId);
  await factReplies.command(jobId, command);
  assert.deepEqual(await replyEvents("v2.reply_recipient.recorded"), recorded, "audit-chain: replay");
  await replyChain(context.tenantId);
});

test("audit-chain: packages/db/src/v2-fact-reply-repository.ts#FactReplyRepository.request", async () => {
  const { owner, context, factReplies, fact } = await replySetup();
  const factId = await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Water stopcock location?" } });
  const command = replyCommand({ action: "request", commandId: randomUUID(), factId, expectedFactVersion: 1,
    recipient: { kind: "customer" }, options: null, allowOther: false, expiresInDays: 7 });
  const before = await replyEvents("v2.fact_reply.requested");
  const { lines } = await caught(() => assert.rejects(new FactReplyRepository(failingPool(auditFails)).command(context, jobId,
    owner.sessionId, command), { code: "FORCED" }));
  assert.deepEqual(lines, [], "nothing reaches the catcher when the request rolls back");
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_fact_reply_request WHERE id = $1", [command.commandId])).rows[0].n,
    0, "audit-chain: rollback");
  assert.deepEqual(await replyEvents("v2.fact_reply.requested"), before);
  await factReplies.command(jobId, command);
  const recorded = await replyEvents("v2.fact_reply.requested");
  assert.equal(recorded.length, before.length + 1, "audit-chain: event");
  await factReplies.command(jobId, command);
  assert.deepEqual(await replyEvents("v2.fact_reply.requested"), recorded, "audit-chain: replay");
  await replyChain(context.tenantId);
});

test("audit-chain: packages/db/src/v2-fact-reply-repository.ts#FactReplyRepository.cancel", async () => {
  const { owner, context, factReplies, fact, request } = await replySetup();
  const sent = await request(await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Dog in the garden?" } }));
  const command = replyCommand({ action: "cancel", commandId: randomUUID(), requestId: sent.id });
  const before = await replyEvents("v2.fact_reply.cancelled");
  await assert.rejects(new FactReplyRepository(failingPool(auditFails)).command(context, jobId, owner.sessionId, command), { code: "FORCED" });
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_fact_reply_cancel WHERE request_id = $1", [sent.id])).rows[0].n, 0,
    "audit-chain: rollback");
  assert.equal((await factReplies.open(tokenOf(sent))).status, "open");
  await factReplies.command(jobId, command);
  const recorded = await replyEvents("v2.fact_reply.cancelled");
  assert.equal(recorded.length, before.length + 1, "audit-chain: event");
  await factReplies.command(jobId, command);
  assert.deepEqual(await replyEvents("v2.fact_reply.cancelled"), recorded, "audit-chain: replay");
  await replyChain(context.tenantId);
});

test("audit-chain: packages/db/src/v2-fact-reply-repository.ts#FactReplyRepository.receive", async () => {
  const { context, factReplies, fact, request } = await replySetup();
  const sent = await request(await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Wi-Fi for the crew?" } }));
  const answer = linkAnswer({ arrangement: "No, use your own" });
  const before = await replyEvents("v2.fact_reply.received");
  await assert.rejects(new FactReplyRepository(failingPool(auditFails)).receive(tokenOf(sent), answer), { code: "FORCED" });
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_fact_reply WHERE id = $1", [answer.commandId])).rows[0].n, 0,
    "audit-chain: rollback");
  assert.deepEqual(await replyEvents("v2.fact_reply.received"), before);
  assert.equal((await factReplies.open(tokenOf(sent))).status, "open");
  await factReplies.receive(tokenOf(sent), answer);
  const recorded = await replyEvents("v2.fact_reply.received");
  assert.equal(recorded.length, before.length + 1, "audit-chain: event");
  assert.equal(recorded.at(-1).payload.references.commandId, answer.commandId);
  assert.equal((await factReplies.receive(tokenOf(sent), answer)).replayed, true);
  assert.deepEqual(await replyEvents("v2.fact_reply.received"), recorded, "audit-chain: replay");
  await replyChain(context.tenantId);
});

test("audit-chain: packages/db/src/v2-fact-reply-repository.ts#FactReplyRepository.paste", async () => {
  const { owner, context, factReplies, fact } = await replySetup();
  const factId = await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Shoes off indoors?" } });
  const command = replyCommand({ action: "paste", commandId: randomUUID(), factId, expectedFactVersion: 1, answer: { arrangement: "Yes" } });
  const before = await replyEvents("v2.fact_reply.received");
  await assert.rejects(new FactReplyRepository(failingPool(auditFails)).command(context, jobId, owner.sessionId, command), { code: "FORCED" });
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_fact_reply WHERE id = $1", [command.commandId])).rows[0].n, 0,
    "audit-chain: rollback");
  await factReplies.command(jobId, command);
  const recorded = await replyEvents("v2.fact_reply.received");
  assert.equal(recorded.length, before.length + 1, "audit-chain: event");
  await factReplies.command(jobId, command);
  assert.deepEqual(await replyEvents("v2.fact_reply.received"), recorded, "audit-chain: replay");
  await replyChain(context.tenantId);
});

test("audit-chain: packages/db/src/v2-fact-reply-repository.ts#FactReplyRepository.apply", async () => {
  const { owner, context, openFacts, factReplies, fact, request } = await replySetup();
  const factId = await fact({ owner: { kind: "customer" }, detail: { kind: "access", need: "Which loo can the crew use?" } });
  const sent = await request(factId);
  const answer = linkAnswer({ arrangement: "Downstairs" });
  await factReplies.receive(tokenOf(sent), answer);
  const apply = replyCommand({ action: "apply", replyId: answer.commandId, expectedFactVersion: 1 });
  const before = { applied: await replyEvents("v2.fact_reply.applied_by_builder"), answers: await replyEvents("v2_open_fact.answer") };
  const unchanged = async () => {
    const [current] = await openFacts.read(jobId, { ...factQuery, factId });
    assert.deepEqual([current.status, current.version], ["open", 1]);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_fact_reply_applied WHERE reply_id = $1",
      [answer.commandId])).rows[0].n, 0, "audit-chain: rollback");
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_open_fact_change WHERE command_id = $1",
      [answer.commandId])).rows[0].n, 0);
    assert.deepEqual(await replyEvents("v2.fact_reply.applied_by_builder"), before.applied);
    assert.deepEqual(await replyEvents("v2_open_fact.answer"), before.answers);
  };
  // After E1's answer and before E2's record: both roll back together.
  await assert.rejects(new FactReplyRepository(failingPool(sql => sql.includes("INSERT INTO app.v2_fact_reply_applied")))
    .command(context, jobId, owner.sessionId, apply), { code: "FORCED" });
  await unchanged();
  // The applied event's append fails: E1's answer and its event roll back too.
  let appends = 0;
  await assert.rejects(new FactReplyRepository(failingPool(sql => auditFails(sql) && ++appends === 2))
    .command(context, jobId, owner.sessionId, apply), { code: "FORCED" });
  assert.equal(appends, 2);
  await unchanged();
  // A stale fact version refuses both writes.
  await assert.rejects(factReplies.command(jobId, { ...apply, expectedFactVersion: 2 }), { code: "REPLY_OUT_OF_DATE" });
  await unchanged();

  await factReplies.command(jobId, apply);
  const recorded = await replyEvents("v2.fact_reply.applied_by_builder");
  assert.equal(recorded.length, before.applied.length + 1, "audit-chain: event");
  assert.equal((await replyEvents("v2_open_fact.answer")).length, before.answers.length + 1);
  await factReplies.command(jobId, apply);
  assert.deepEqual(await replyEvents("v2.fact_reply.applied_by_builder"), recorded, "audit-chain: replay");
  assert.equal((await replyEvents("v2_open_fact.answer")).length, before.answers.length + 1);
  await replyChain(context.tenantId);
});

// V2-E7 reminders. Added as its own block; earlier pieces' tests stay as they are.
const HOUR = 3_600_000;
// The suite's HTTP helper; inside these tests `request` is E2's reply request from replySetup().
const httpRequest = request;
// The packet's Thursday 3 Dec 2026, moved on by whole weeks until a request made now is made by
// Monday noon London, so the same dates hold on a later run. 10 Dec is skipped: E2's tests ask for then.
function reminderWeek() {
  let thursday = "2026-12-03";
  while (Date.now() > londonEight(daysBefore(thursday, 3)) + 4 * HOUR || thursday === "2026-12-10") thursday = daysBefore(thursday, -7);
  // London wall-clock hour on a day relative to the Thursday (clocks change at 01:00 UTC, never between 08:00 and 23:00).
  return { thursday, at: (days, hour) => londonEight(daysBefore(thursday, -days)) + (hour - 8) * HOUR };
}
const reminderCommand = (commandId = randomUUID()) => ({ version: "v2-fact-reminder-command.v1", commandId });
const reminderCaptures = lines => lines.filter(line => line.kind === "v2_fact_reminder");

async function reminderSetup() {
  const base = await replySetup();
  const week = reminderWeek();
  const runAt = (clock, command = reminderCommand(), pool = runtime) =>
    caught(() => new FactReminderRepository(pool, () => clock).run(base.context, jobId, base.owner.sessionId, command));
  const rowsFor = async requestId => (await new FactReminderRepository(runtime).read(base.context, jobId)).reminders
    .filter(row => row.requestId === requestId).map(row => ({ kind: row.kind, reason: row.reason, dueAt: row.dueAt.getTime(),
      recordedAt: row.recordedAt.getTime() }));
  const requestedAt = async requestId => (await admin.query("SELECT requested_at FROM app.v2_fact_reply_request WHERE id = $1",
    [requestId])).rows[0].requested_at.getTime();
  return { ...base, week, runAt, rowsFor, requestedAt };
}

test("V2-E7: a delivery due Thursday with no reply gets one reminder on Tuesday and is unconfirmed from Wednesday 08:00", async () => {
  const { context, owner, factReplies, fact, request, week, runAt, rowsFor, requestedAt } = await reminderSetup();
  const before = await effectCounts();
  const { rows: [merchant] } = await admin.query("SELECT id, name FROM app.merchant WHERE tenant_id = $1", [DEMO_TENANT_ID]);
  const factId = await fact({ neededBy: week.thursday, owner: { kind: "merchant", name: merchant.name },
    detail: { kind: "merchant_delivery_date", item: "Bathroom floor tiles, 5 packs" } });
  const recipient = await factReplies.command(jobId, replyCommand({ action: "record_recipient", commandId: randomUUID(), role: "merchant",
    merchantId: merchant.id, displayName: merchant.name, contactEmail: "merchant@jobguard-v2.invalid", correctsId: null }));
  const { result: sent, lines: asked } = await caught(() => request(factId, { recipient: { kind: "recorded", recipientId: recipient.id } }));
  assert.deepEqual(asked, [{ event: "v2.delivery.captured", kind: "v2_fact_reply_request" }]);

  // Tuesday 12:00 London: one reminder row and one capture.
  const tuesday = await runAt(week.at(-2, 12));
  assert.deepEqual(tuesday.result.reminded, [sent.id]);
  assert.ok(!tuesday.result.unconfirmed.includes(sent.id));
  assert.deepEqual(reminderCaptures(tuesday.lines), [{ event: "v2.delivery.captured", kind: "v2_fact_reminder" }]);
  // Tuesday 13:00, a new press: no new row and nothing captured.
  const again = await runAt(week.at(-2, 13));
  assert.deepEqual([again.result.reminded, reminderCaptures(again.lines)], [[], []]);
  assert.ok(!again.result.unconfirmed.includes(sent.id));
  // Wednesday 08:00 London: stored as unconfirmed, reason no_reply, and no second reminder.
  const wednesday = await runAt(week.at(-1, 8));
  assert.ok(wednesday.result.unconfirmed.includes(sent.id));
  assert.deepEqual([wednesday.result.reminded, reminderCaptures(wednesday.lines)], [[], []]);
  const thursday = await runAt(week.at(0, 9));
  assert.ok(!thursday.result.unconfirmed.includes(sent.id));

  const dueAt = Math.max(week.at(-2, 8), await requestedAt(sent.id) + 24 * HOUR);
  assert.deepEqual(await rowsFor(sent.id), [
    { kind: "reminder", reason: null, dueAt, recordedAt: week.at(-2, 12) },
    { kind: "unconfirmed", reason: "no_reply", dueAt: week.at(-1, 8), recordedAt: week.at(-1, 8) }]);
  // The reminder names the request's own contact; the flag names no one.
  const { rows: stored } = await admin.query(`SELECT m.kind, m.recipient, r.contact_email FROM app.v2_fact_reminder m
    JOIN app.v2_fact_reply_request r ON (r.tenant_id, r.job_id, r.id) = (m.tenant_id, m.job_id, m.request_id)
    WHERE m.request_id = $1 ORDER BY m.kind`, [sent.id]);
  assert.deepEqual(stored, [{ kind: "reminder", recipient: "merchant@jobguard-v2.invalid", contact_email: "merchant@jobguard-v2.invalid" },
    { kind: "unconfirmed", recipient: null, contact_email: "merchant@jobguard-v2.invalid" }]);

  // The builder sees both after a reload, through the screen's own route.
  const { cookies } = owner;
  const shown = (await json(await httpRequest(`/api/jobs/${jobId}/fact-reminders`, { cookies }))).reminders
    .filter(row => row.requestId === sent.id).map(row => [row.kind, row.reason]);
  assert.deepEqual(shown, [["reminder", null], ["unconfirmed", "no_reply"]]);

  // One event per row, references only: no address, item or question text.
  const ofRequest = async type => (await replyEvents(type)).filter(event => event.payload.references.requestId === sent.id);
  const [reminded, flagged] = [await ofRequest("v2.fact_reminder.sent"), await ofRequest("v2.fact_reminder.unconfirmed")];
  assert.deepEqual([reminded.length, flagged.length], [1, 1]);
  assert.equal(reminded[0].actorRef, `membership:${owner.membershipId}`);
  assert.deepEqual(ownReferences(reminded[0]), { commandId: tuesday.result.id, runId: tuesday.result.id, requestId: sent.id, factId,
    factVersion: "1" });
  assert.deepEqual(ownReferences(flagged[0]), { commandId: wednesday.result.id, runId: wednesday.result.id, requestId: sent.id, factId,
    factVersion: "1", reason: "no_reply" });
  const payloads = JSON.stringify([reminded, flagged]);
  for (const words of ["merchant@", "Bathroom", merchant.name]) assert.ok(!payloads.includes(words), words);
  await replyChain(context.tenantId);
  assert.deepEqual(await effectCounts(), before);
});

test("V2-E7: a reply, a cancel or a changed question or recipient stops the reminder and the flag", async () => {
  const { openFacts, factReplies, fact, request, week, runAt, rowsFor } = await reminderSetup();
  const access = need => fact({ neededBy: week.thursday, owner: { kind: "customer" }, detail: { kind: "access", need } });
  const e1 = (factId, action, fields = {}) => openFacts.command(jobId, factCommand({ action, factId, expectedVersion: 1, ...fields }));
  const stopped = [];

  // A link reply before Tuesday.
  const linked = await request(await access("Parking permit for the van?"));
  await factReplies.receive(tokenOf(linked), linkAnswer({ arrangement: "Permit in the porch" }));
  stopped.push(linked.id);
  // A reply pasted from a call, for the same fact version.
  const pastedFact = await access("Which door for deliveries?");
  stopped.push((await request(pastedFact)).id);
  await factReplies.command(jobId, replyCommand({ action: "paste", commandId: randomUUID(), factId: pastedFact, expectedFactVersion: 1,
    answer: { arrangement: "Side door" } }));
  // A cancelled link.
  const cancelled = await request(await access("Is the loft hatch clear?"));
  await factReplies.command(jobId, replyCommand({ action: "cancel", commandId: randomUUID(), requestId: cancelled.id }));
  stopped.push(cancelled.id);
  // The fact answered, cancelled or marked out of date in E1 (a changed question).
  for (const [action, fields] of [["answer", { answer: { kind: "access", arrangement: "Neighbour has a key" } }], ["cancel", {}],
    ["mark_out_of_date", {}]]) {
    const factId = await access(`Spare key arrangement (${action})?`);
    stopped.push((await request(factId)).id);
    await e1(factId, action, fields);
  }
  // A newer request for the same fact: the old one is not current. The newer one is cancelled so it is quiet too.
  const twice = await access("Can the skip go on the drive?");
  stopped.push((await request(twice)).id);
  const newer = await request(twice);
  await factReplies.command(jobId, replyCommand({ action: "cancel", commandId: randomUUID(), requestId: newer.id }));
  stopped.push(newer.id);
  // A corrected recipient.
  const crew = await fact({ neededBy: week.thursday, owner: { kind: "crew_member", name: "Fictional Tiler" },
    detail: { kind: "crew_availability", need: "Grout the bathroom on Thursday" } });
  const record = fields => factReplies.command(jobId, replyCommand({ action: "record_recipient", commandId: randomUUID(),
    role: "crew_member", merchantId: null, displayName: "Fictional Tiler", contactEmail: "tiler@jobguard-v2.invalid", ...fields }));
  const tiler = await record({ correctsId: null });
  stopped.push((await request(crew, { recipient: { kind: "recorded", recipientId: tiler.id } })).id);
  await record({ correctsId: tiler.id });

  for (const clock of [week.at(-2, 12), week.at(-1, 8), week.at(0, 9)]) {
    const { result, lines } = await runAt(clock);
    assert.deepEqual(reminderCaptures(lines), [], String(new Date(clock)));
    for (const id of stopped) assert.ok(!result.reminded.includes(id) && !result.unconfirmed.includes(id), id);
  }
  for (const id of stopped) assert.deepEqual(await rowsFor(id), [], id);
});

test("V2-E7: an expired link gets no reminder and is unconfirmed because the link expired", async () => {
  const { fact, request, week, runAt, rowsFor } = await reminderSetup();
  const sent = await request(await fact({ neededBy: week.thursday, owner: { kind: "customer" },
    detail: { kind: "access", need: "Can the crew use the side gate?" } }), { expiresInDays: 1 });
  const tuesday = await runAt(week.at(-2, 12));
  assert.ok(!tuesday.result.reminded.includes(sent.id));
  assert.deepEqual(reminderCaptures(tuesday.lines), []);
  const wednesday = await runAt(week.at(-1, 8));
  assert.ok(wednesday.result.unconfirmed.includes(sent.id));
  assert.deepEqual(await rowsFor(sent.id), [{ kind: "unconfirmed", reason: "link_expired", dueAt: week.at(-1, 8), recordedAt: week.at(-1, 8) }]);
});

test("V2-E7: a run replays by its command id, and the same id with another actor or content is refused", async () => {
  const { owner, context, fact, request, week, runAt, rowsFor } = await reminderSetup();
  const sent = await request(await fact({ neededBy: week.thursday, owner: { kind: "customer" },
    detail: { kind: "access", need: "Where can the crew wash brushes?" } }));
  const command = reminderCommand();
  const { result: both, lines } = await caught(() => Promise.all([0, 1].map(() =>
    new FactReminderRepository(runtime, () => week.at(-2, 12)).run(context, jobId, owner.sessionId, command))));
  assert.deepEqual(both.map(entry => entry.replayed).sort(), [false, true]);
  assert.ok(both.every(entry => entry.reminded.includes(sent.id)));
  assert.equal(reminderCaptures(lines).length, 1);
  // Replayed on Wednesday: the stored Tuesday result, nothing captured and no flag written.
  const replay = await runAt(week.at(-1, 8), command);
  assert.deepEqual(replay.result, { ...both.find(entry => !entry.replayed), replayed: true });
  assert.deepEqual(reminderCaptures(replay.lines), []);
  assert.deepEqual((await rowsFor(sent.id)).map(row => row.kind), ["reminder"]);

  const digestOf = commandId => createHash("sha256").update(JSON.stringify({ jobId,
    input: { commandId, version: "v2-fact-reminder-command.v1" } })).digest("hex");
  const stored = (commandId, digest, actor) => admin.query(`INSERT INTO app.v2_fact_reminder_run (tenant_id, job_id, id, request_digest,
    result, actor_membership_id, recorded_at) VALUES ($1,$2,$3,$4,'{"reminded":[],"unconfirmed":[]}',$5,now())`,
  [DEMO_TENANT_ID, jobId, commandId, digest, actor]);
  const otherActor = reminderCommand();
  await stored(otherActor.commandId, digestOf(otherActor.commandId), randomUUID());
  await assert.rejects(runAt(week.at(-1, 8), otherActor), { code: "REMINDER_COMMAND_CONFLICT" });
  const otherContent = reminderCommand();
  await stored(otherContent.commandId, "0".repeat(64), owner.membershipId);
  await assert.rejects(runAt(week.at(-1, 8), otherContent), { code: "REMINDER_COMMAND_CONFLICT" });
  for (const bad of [{ version: "v2-fact-reminder-command.v1" }, { ...reminderCommand(), extra: true }, { ...reminderCommand(), version: "v1" }]) {
    await assert.rejects(runAt(week.at(-1, 8), bad), { code: "REMINDER_INVALID_COMMAND" });
  }
  assert.deepEqual((await rowsFor(sent.id)).map(row => row.kind), ["reminder"]);
});

test("V2-E7: a run waits on the request lock that E2's link reply and cancel take", async () => {
  const { context, fact, request, week, owner } = await reminderSetup();
  const sent = await request(await fact({ neededBy: week.thursday, owner: { kind: "customer" },
    detail: { kind: "access", need: "Is there a parking bay outside?" } }));
  const holder = await runtime.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 2013))", [`${context.tenantId}:${sent.id}`]);
    let settled = false;
    const running = caught(() => new FactReminderRepository(runtime, () => week.at(-2, 12)).run(context, jobId, owner.sessionId,
      reminderCommand())).finally(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(settled, false, "the run waits while the request is locked");
    await holder.query("ROLLBACK");
    const { result, lines } = await running;
    assert.deepEqual([result.reminded, reminderCaptures(lines).length], [[sent.id], 1]);
  } finally { holder.release(); }
});

test("V2-E7: a direct E1 answer waits on the fact lock a reminder run holds", async () => {
  const { context, openFacts, fact, request, week, runAt } = await reminderSetup();
  const factId = await fact({ neededBy: week.thursday, owner: { kind: "customer" },
    detail: { kind: "access", need: "Is the back gate code still 1234?" } });
  const sent = await request(factId);
  const holder = await runtime.connect();
  try {
    // Stand in for a run between its re-read and its commit: it holds fact:<id>.
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 2013))", [`${context.tenantId}:fact:${factId}`]);
    let settled = false;
    const answering = openFacts.command(jobId, factCommand({ action: "answer", factId, expectedVersion: 1,
      answer: { kind: "access", arrangement: "New code by text" } })).finally(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(settled, false, "the E1 change waits while the fact is locked");
    await holder.query("ROLLBACK");
    await answering;
  } finally { holder.release(); }
  // Once the answer is in, a run in the reminder window and on the flag day records nothing for it.
  for (const clock of [week.at(-2, 12), week.at(-1, 12)]) {
    const { result } = await runAt(clock);
    assert.ok(!result.reminded.includes(sent.id) && !result.unconfirmed.includes(sent.id));
  }
});

// #1298 pre-review P2: the run takes E2 apply's order (fact, recipient, request), so an apply holding a fact and
// waiting on the recipient lock never waits behind a run that holds the recipient and waits on that fact.
test("V2-E7: a run waiting on a fact lock holds no recipient lock, as E2 apply takes fact then recipient", async () => {
  const { context, owner, fact, request, week } = await reminderSetup();
  const factId = await fact({ neededBy: week.thursday, owner: { kind: "customer" },
    detail: { kind: "access", need: "Can the van park on the drive?" } });
  const sent = await request(factId);
  const [applyStandIn, other] = [await runtime.connect(), await runtime.connect()];
  try {
    // Stand in for E2 apply after its first lock: it holds fact:<id> and will next want recipient:<job>.
    await applyStandIn.query("BEGIN");
    await applyStandIn.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 2013))", [`${context.tenantId}:fact:${factId}`]);
    let settled = false;
    const running = caught(() => new FactReminderRepository(runtime, () => week.at(-2, 12)).run(context, jobId,
      owner.sessionId, reminderCommand())).finally(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(settled, false, "the run waits on the fact lock");
    // The recipient lock is still free while the run waits, so apply's next step can't deadlock with it.
    await other.query("BEGIN");
    assert.equal((await other.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 2013)) AS got",
      [`${context.tenantId}:recipient:${jobId}`])).rows[0].got, true, "the waiting run holds no recipient lock");
    await other.query("ROLLBACK");
    await applyStandIn.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 2013))", [`${context.tenantId}:recipient:${jobId}`]);
    await applyStandIn.query("ROLLBACK");
    const { result } = await running;
    assert.ok(result.reminded.includes(sent.id));
  } finally { applyStandIn.release(); other.release(); }
});

test("V2-E7: a run waits on the job row a customer correction holds", async () => {
  const { context, owner, fact, request, week } = await reminderSetup();
  const sent = await request(await fact({ neededBy: week.thursday, owner: { kind: "customer" },
    detail: { kind: "access", need: "Is the drive clear for the skip lorry?" } }));
  const holder = await admin.connect();
  try {
    // Stand in for app.bind_job_parties, which takes the job row FOR UPDATE before it changes the binding.
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM app.job WHERE id = $1 FOR UPDATE", [jobId]);
    let settled = false;
    const running = caught(() => new FactReminderRepository(runtime, () => week.at(-2, 12)).run(context, jobId,
      owner.sessionId, reminderCommand())).finally(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(settled, false, "the run waits while the job row is locked");
    await holder.query("ROLLBACK");
    const { result } = await running;
    assert.ok(result.reminded.includes(sent.id));
  } finally { holder.release(); }
});

test("V2-E7: the database keeps one reminder per request, ties reason and recipient to the kind, and never changes a row", async () => {
  const { context, fact, request, week, runAt } = await reminderSetup();
  const sent = await request(await fact({ neededBy: week.thursday, owner: { kind: "customer" },
    detail: { kind: "access", need: "Can the crew use the downstairs loo?" } }));
  const { result: run } = await runAt(week.at(-2, 12));
  assert.ok(run.reminded.includes(sent.id));
  const insert = fields => withTenant(runtime, context, db => db.$client.query(`INSERT INTO app.v2_fact_reminder (tenant_id, job_id,
    request_id, kind, reason, due_at, recorded_at, recipient, run_id, actor_membership_id) VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9)`,
  [DEMO_TENANT_ID, jobId, fields.requestId ?? sent.id, fields.kind, fields.reason ?? null, new Date(week.at(-2, 12)),
    fields.recipient ?? null, run.id, randomUUID()]));
  await assert.rejects(insert({ kind: "reminder", recipient: "customer@jobguard-v2.invalid" }), { code: "23505" });
  const other = await request(await fact({ neededBy: week.thursday, owner: { kind: "customer" },
    detail: { kind: "access", need: "Can the crew park on the drive?" } }));
  await assert.rejects(insert({ requestId: other.id, kind: "reminder", reason: "no_reply", recipient: "customer@jobguard-v2.invalid" }),
    { code: "23514" });
  await assert.rejects(insert({ requestId: other.id, kind: "reminder" }), { code: "23514" });
  await assert.rejects(insert({ requestId: other.id, kind: "unconfirmed" }), { code: "23514" });
  await assert.rejects(insert({ requestId: other.id, kind: "unconfirmed", reason: "no_reply", recipient: "customer@jobguard-v2.invalid" }),
    { code: "23514" });
  await assert.rejects(insert({ requestId: other.id, kind: "reminder", recipient: "orders@teacup.example" }), { code: "23514" });
  for (const [table, column, id] of [["app.v2_fact_reminder", "request_id", sent.id], ["app.v2_fact_reminder_run", "id", run.id]]) {
    const filter = `WHERE (tenant_id, job_id, ${column}) = ($1, $2, $3)`;
    const key = [DEMO_TENANT_ID, jobId, id];
    await assert.rejects(withTenant(runtime, context, db => db.$client.query(`UPDATE ${table} SET recorded_at = recorded_at ${filter}`, key)),
      { code: "42501" }, table);
    await assert.rejects(withTenant(runtime, context, db => db.$client.query(`DELETE FROM ${table} ${filter}`, key)), { code: "42501" }, table);
    // Even the owner cannot change or remove a recorded row.
    await assert.rejects(admin.query(`UPDATE ${table} SET recorded_at = recorded_at ${filter}`, key), { code: "55000" }, table);
    await assert.rejects(admin.query(`DELETE FROM ${table} ${filter}`, key), { code: "55000" }, table);
  }
});

test("V2-E7: forced reminder policies hide every row from the second firm (rule 30 firm A/B read check)", async () => {
  const { owner, context, fact, request, week, runAt } = await reminderSetup();
  const sent = await request(await fact({ neededBy: week.thursday, owner: { kind: "customer" },
    detail: { kind: "access", need: "Is the garage open for storage?" } }));
  const { result: run } = await runAt(week.at(-2, 12));
  assert.ok(run.reminded.includes(sent.id));
  const outsider = await signIn("second-builder");
  const theirs = new FactReminderApplication(runtime, outsider.sessionId);
  await assert.rejects(theirs.read(jobId), { code: "NOT_FOUND" });
  await assert.rejects(theirs.run(jobId, reminderCommand()), { code: "NOT_FOUND" });
  const { context: theirContext } = await authenticatePracticeSession(runtime, outsider.sessionId);
  const query = (scope, sql, params) => withTenant(runtime, scope, db => db.$client.query(sql, params));
  for (const [table, column, id] of [["app.v2_fact_reminder", "request_id", sent.id], ["app.v2_fact_reminder_run", "id", run.id]]) {
    const { rows: [acl] } = await admin.query(`SELECT relrowsecurity AND relforcerowsecurity AS forced, relowner::regrole::text AS owner,
      has_table_privilege('jobguard_runtime', oid, 'SELECT') AS can_read, has_table_privilege('jobguard_runtime', oid, 'INSERT') AS can_insert,
      has_table_privilege('jobguard_runtime', oid, 'UPDATE,DELETE,TRUNCATE') AS can_mutate,
      has_table_privilege('jobguard_identity', oid, 'SELECT,INSERT,UPDATE,DELETE') AS identity_access,
      has_table_privilege('jobguard_worker', oid, 'SELECT,INSERT,UPDATE,DELETE') AS worker_access
      FROM pg_class WHERE oid = $1::regclass`, [table]);
    assert.deepEqual(acl, { forced: true, owner: "jobguard_migration", can_read: true, can_insert: true, can_mutate: false,
      identity_access: false, worker_access: false }, table);
    const filter = `WHERE (tenant_id, job_id, ${column}) = ($1, $2, $3)`;
    const key = [DEMO_TENANT_ID, jobId, id];
    assert.ok((await query(context, `SELECT * FROM ${table} ${filter}`, key)).rowCount >= 1, table);
    for (const scope of [outsider.realContext, theirContext]) {
      assert.equal((await query(scope, `SELECT * FROM ${table} ${filter}`, key)).rowCount, 0, table);
      assert.equal((await query(scope, `SELECT * FROM ${table}`)).rowCount, 0, table);
      await assert.rejects(query(scope, `UPDATE ${table} SET recorded_at = recorded_at ${filter}`, key), { code: "42501" });
      await assert.rejects(query(scope, `DELETE FROM ${table} ${filter}`, key), { code: "42501" });
    }
    assert.equal((await runtime.query(`SELECT * FROM ${table} ${filter}`, key)).rowCount, 0, table);
  }
  for (const scope of [outsider.realContext, theirContext]) {
    await assert.rejects(query(scope, `INSERT INTO app.v2_fact_reminder_run (tenant_id, job_id, id, request_digest, result,
      actor_membership_id, recorded_at) VALUES ($1,$2,$3,$4,'{}',$5,now())`, [DEMO_TENANT_ID, jobId, randomUUID(), "0".repeat(64),
      owner.membershipId]), { code: "42501", message: /row-level security policy/u });
  }
});

test("V2-E7: the reminders route refuses no session, an invalid session and the second firm (E7's own check; rule 29's SX refusals are in builderGetRoutes)", async () => {
  const path = `/api/jobs/${jobId}/fact-reminders`;
  // Positive control first: the builder reads the rows.
  const { cookies } = await signIn("builder");
  assert.ok(Array.isArray((await json(await httpRequest(path, { cookies }))).reminders));
  assert.deepEqual(await json(await httpRequest(path), 401), { code: "UNAUTHENTICATED" });
  for (const session of ["made-up-session", randomUUID()]) {
    assert.deepEqual(await json(await httpRequest(path, { cookies: `jg_session=${session}` }), 401), { code: "UNAUTHENTICATED" }, session);
  }
  const outsider = await signIn("second-builder");
  assert.deepEqual(await json(await httpRequest(path, { cookies: outsider.cookies }), 404), { code: "NOT_FOUND" });
  // POST without the configured origin is refused before anything runs. The web proxy refuses it first
  // (ORIGIN_FORBIDDEN); the route's own ORIGIN_REFUSED check stays behind it and is covered by its route test.
  const refused = await fetch(origin + path, { method: "POST", headers: { origin: "https://elsewhere.invalid",
    "content-type": "application/json", cookie: cookies }, body: JSON.stringify(reminderCommand()) });
  assert.deepEqual([refused.status, await refused.json()], [403, { code: "ORIGIN_FORBIDDEN" }]);
});

test("V2-E7: reminders stay disabled outside local V2", async () => {
  const { owner } = await reminderSetup();
  const reminders = new FactReminderApplication(runtime, owner.sessionId);
  const previous = process.env.JOBGUARD_LOCAL_V2;
  delete process.env.JOBGUARD_LOCAL_V2;
  try {
    await assert.rejects(reminders.read(jobId), { code: "SYNTHETIC_MODE_REQUIRED" });
    await assert.rejects(reminders.run(jobId, reminderCommand()), { code: "SYNTHETIC_MODE_REQUIRED" });
  } finally { process.env.JOBGUARD_LOCAL_V2 = previous; }
});

test("audit-chain: packages/db/src/v2-fact-reminder-repository.ts#FactReminderRepository.run", async () => {
  const { context, fact, request, week, runAt, rowsFor } = await reminderSetup();
  const sent = await request(await fact({ neededBy: week.thursday, owner: { kind: "customer" },
    detail: { kind: "access", need: "Can the crew leave tools overnight?" } }));
  const command = reminderCommand();
  const before = await replyEvents("v2.fact_reminder.sent");
  const { lines } = await caught(() => assert.rejects(runAt(week.at(-2, 12), command, failingPool(auditFails)), { code: "FORCED" }));
  assert.deepEqual(lines, [], "nothing reaches the catcher when the run rolls back");
  assert.deepEqual(await rowsFor(sent.id), [], "audit-chain: rollback");
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_fact_reminder_run WHERE id = $1", [command.commandId])).rows[0].n, 0);
  assert.deepEqual(await replyEvents("v2.fact_reminder.sent"), before);
  const { result } = await runAt(week.at(-2, 12), command);
  assert.ok(result.reminded.includes(sent.id));
  const recorded = await replyEvents("v2.fact_reminder.sent");
  assert.equal(recorded.length, before.length + result.reminded.length, "audit-chain: event");
  assert.ok(recorded.some(event => event.payload.references.requestId === sent.id && event.payload.references.commandId === command.commandId));
  await runAt(week.at(-2, 12), command);
  assert.deepEqual(await replyEvents("v2.fact_reminder.sent"), recorded, "audit-chain: replay");
  await replyChain(context.tenantId);
});

// V2-DF-7 (Q138, migration 2212): questions from a confirmed spoken quote are offered as draft open facts.
// The builder confirms each one (an E1 log with a source) or sets it aside; nothing is created by itself.
const df7Said = "Fit six doors for £600 including handles. Paint the hall for £300.";
async function df7Job() {
  const owner = await signIn("builder");
  const app = createWorkspaceApplication({ pool: runtime, sessionId: owner.sessionId });
  const captureId = randomUUID();
  const saved = await app.capture.create({ contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId,
    fixtureId: "v2-df7-spoken-questions", source: { kind: "text", text: df7Said } });
  const questions = saved.proposal.questions.map(({ question }, index) => ({ id: randomUUID(), question: question.value,
    blocking: true, disposition: "answered", answer: index === 0 ? "Skip on the drive, customer to confirm" : "Checked on site" }));
  const review = await app.capture.save(saved.jobId, { contractVersion: "proposal_review_command_v1", expectedRevision: 0,
    review: { version: "proposal_review_v1", jobId: saved.jobId, proposalId: saved.proposalId, reviewId: saved.reviewId, revision: 0,
      questions, lines: saved.proposal.lines.map(line => ({ id: line.id, scopeItemId: line.scopeItemId, origin: "proposal",
        description: line.description.value, room: "Hall", category: /door/iu.test(line.description.value) ? "Joinery" : "Decorating",
        quantity: line.quantity.value, unit: line.unit.value, unitPricePence: line.unitPricePence.value, disposition: "accepted",
        dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: line.sourceExcerpt })) } });
  return { owner, app, captureId, saved, confirm: () => app.capture.confirm(saved.jobId, {
    contractVersion: "proposal_review_confirm_v1", commandId: randomUUID(), expectedRevision: review.review.revision }) };
}
const df7Confirm = (proposalId, questionIndex, fields = {}) => logFact({ owner: { kind: "customer" }, neededBy: "2026-12-18",
  detail: { kind: "customer_choice", question: "Which door handles?", mayChangePrice: true },
  source: { kind: "spoken_quote", proposalId, questionIndex }, ...fields });
const df7Dismiss = (proposalId, questionIndex, commandId = randomUUID()) =>
  ({ version: "v2-spoken-question-command.v1", action: "dismiss", commandId, proposalId, questionIndex });
const df7Events = async (job, type) => (await admin.query(`SELECT actor_ref AS "actorRef", payload FROM app.audit_event
  WHERE subject_type = 'job' AND subject_ref = $1 AND event_type = $2 ORDER BY sequence`, [job, type])).rows;
let df7Fixture;

test("V2-DF-7: a confirmed spoken quote's questions are offered, and only the builder's press adds or sets one aside", async () => {
  const { owner, app, captureId, saved, confirm } = await df7Job();
  const job = saved.jobId, proposalId = saved.proposalId;
  const factCount = async () => (await admin.query("SELECT count(*)::int AS n FROM app.v2_open_fact WHERE job_id = $1", [job])).rows[0].n;
  // Nothing is offered before the review is confirmed, and confirming it creates no fact.
  assert.deepEqual(await app.openFacts.spokenOffers(job), []);
  await confirm();
  assert.equal(await factCount(), 0);
  const offers = await app.openFacts.spokenOffers(job);
  assert.deepEqual(offers.map(offer => [offer.proposalId, offer.captureId, offer.questionIndex, offer.question]),
    saved.proposal.questions.map(({ question }, index) => [proposalId, captureId, index, question.value]));
  assert.equal(offers.length, 3);
  assert.equal(offers[0].reviewAnswer, "Skip on the drive, customer to confirm");
  assert.equal(offers[0].said, null);
  assert.deepEqual(offers[2].said, { start: 0, end: 13, text: "Fit six doors" });
  assert.equal(df7Said.slice(offers[2].said.start, offers[2].said.end), "Fit six doors");
  assert.equal(await factCount(), 0);

  // Confirm: an exact retry, even at the same moment, is one fact with one audit event.
  const add = df7Confirm(proposalId, 2);
  const [first, again] = await Promise.all([app.openFacts.command(job, add), app.openFacts.command(job, add)]);
  assert.deepEqual(again, first);
  assert.deepEqual(await app.openFacts.command(job, add), first);
  await assert.rejects(app.openFacts.command(job, { ...add, neededBy: "2026-12-19" }), { code: "OPEN_FACT_COMMAND_CONFLICT" });
  await assert.rejects(app.openFacts.command(job, df7Confirm(proposalId, 2)), { code: "OPEN_FACT_OFFER_CLOSED" });
  await assert.rejects(app.openFacts.dismissSpoken(job, df7Dismiss(proposalId, 2)), { code: "OPEN_FACT_OFFER_CLOSED" });
  const [fact] = await app.openFacts.read(job, { ...factQuery, factId: add.commandId });
  assert.equal(fact.source, "spoken_quote");
  assert.deepEqual(fact.spokenSource, { proposalId, captureId, questionIndex: 2, span: { start: 0, end: 13 } });
  assert.deepEqual(fact.detail, add.detail);
  assert.deepEqual([fact.owner, fact.neededBy, fact.status, fact.version], [{ kind: "customer" }, "2026-12-18", "open", 1]);
  // It is an ordinary open question: the replies card can ask for it.
  assert.ok((await app.factReplies.read(job)).facts.some(entry => entry.id === add.commandId));

  // Refused: not a customer choice, a question that isn't there, or another job's proposal.
  await assert.rejects(app.openFacts.command(job, df7Confirm(proposalId, 0, { detail: { kind: "access", need: "Side gate" } })),
    { code: "OPEN_FACT_INVALID_COMMAND" });
  await assert.rejects(app.openFacts.command(job, df7Confirm(proposalId, 3)), { code: "OPEN_FACT_REFERENCE_INVALID" });
  const { rows: [elsewhere] } = await admin.query("SELECT id FROM app.job_record_proposal WHERE job_id = $1 LIMIT 1", [jobId]);
  await assert.rejects(app.openFacts.command(job, df7Confirm(elsewhere.id, 0)), { code: "OPEN_FACT_REFERENCE_INVALID" });
  await assert.rejects(app.openFacts.dismissSpoken(job, df7Dismiss(elsewhere.id, 0)), { code: "OPEN_FACT_REFERENCE_INVALID" });
  await assert.rejects(app.openFacts.dismissSpoken(job, { ...df7Dismiss(proposalId, 1), questionIndex: 200 }), { code: "OPEN_FACT_INVALID_COMMAND" });

  // Set aside: exact retries are one row; a changed retry conflicts; the question can't then be added.
  const aside = df7Dismiss(proposalId, 1);
  const [put, putAgain] = await Promise.all([app.openFacts.dismissSpoken(job, aside), app.openFacts.dismissSpoken(job, aside)]);
  assert.deepEqual(putAgain, put);
  assert.deepEqual([put.proposalId, put.questionIndex, put.commandId], [proposalId, 1, aside.commandId]);
  await assert.rejects(app.openFacts.dismissSpoken(job, { ...aside, questionIndex: 0 }), { code: "OPEN_FACT_COMMAND_CONFLICT" });
  await assert.rejects(app.openFacts.dismissSpoken(job, df7Dismiss(proposalId, 1)), { code: "OPEN_FACT_OFFER_CLOSED" });
  await assert.rejects(app.openFacts.command(job, df7Confirm(proposalId, 1)), { code: "OPEN_FACT_OFFER_CLOSED" });
  assert.deepEqual((await app.openFacts.spokenOffers(job)).map(offer => offer.questionIndex), [0]);
  assert.equal(await factCount(), 1);

  // Pre-review P2s: at the same moment, two different confirms, or a confirm and a set-aside, for one question:
  // the question's lock lets exactly one through and the other is told the offer is closed.
  const raceJob = await df7Job();
  await raceJob.confirm();
  const raceProposal = raceJob.saved.proposalId;
  const settle = async runs => (await Promise.allSettled(runs)).map(result => result.status === "fulfilled" ? "ok" : result.reason.code).sort();
  assert.deepEqual(await settle([raceJob.app.openFacts.command(raceJob.saved.jobId, df7Confirm(raceProposal, 0)),
    raceJob.app.openFacts.command(raceJob.saved.jobId, df7Confirm(raceProposal, 0))]), ["OPEN_FACT_OFFER_CLOSED", "ok"]);
  assert.deepEqual(await settle([raceJob.app.openFacts.command(raceJob.saved.jobId, df7Confirm(raceProposal, 1)),
    raceJob.app.openFacts.dismissSpoken(raceJob.saved.jobId, df7Dismiss(raceProposal, 1))]), ["OPEN_FACT_OFFER_CLOSED", "ok"]);
  const raced = (await admin.query(`SELECT (SELECT count(*)::int FROM app.v2_open_fact WHERE job_id = $1) AS facts,
    (SELECT count(*)::int FROM app.v2_spoken_question_dismissal WHERE job_id = $1) AS dismissals`, [raceJob.saved.jobId])).rows[0];
  assert.equal(raced.facts + raced.dismissals, 2);
  assert.deepEqual((await raceJob.app.openFacts.spokenOffers(raceJob.saved.jobId)).map(offer => offer.questionIndex), [2]);

  // The chain names references only: never the question or the words said.
  const logged = await df7Events(job, "v2_open_fact.log");
  assert.equal(logged.length, 1);
  assert.equal(logged[0].actorRef, `membership:${owner.membershipId}`);
  assert.deepEqual(ownReferences(logged[0]), { commandId: add.commandId, factId: add.commandId, factVersion: "1", status: "open",
    kind: "customer_choice", source: "spoken_quote", proposalId, questionIndex: "2" });
  const set = await df7Events(job, "v2_spoken_question.dismiss");
  assert.equal(set.length, 1);
  assert.deepEqual(ownReferences(set[0]), { commandId: aside.commandId, proposalId, questionIndex: "1" });
  for (const event of [...logged, ...set]) assert.doesNotMatch(JSON.stringify(event.payload), /door|handle|hall|Fit six/iu);
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  await verifyTenantChain(context.tenantId);
  df7Fixture = { owner, job, proposalId };
});

test("V2-DF-7: the Work-tab route offers and confirms for the builder, and the second firm can't read or change them", async () => {
  const { owner, job, proposalId } = df7Fixture;
  const listed = await json(await request(`/api/jobs/${job}/spoken-questions`, { cookies: owner.cookies }));
  assert.equal(listed.version, "v2-spoken-questions.v1");
  assert.deepEqual(listed.offers.map(offer => offer.questionIndex), [0]);
  // Only a spoken-question confirm or set-aside comes through this route.
  const plain = await json(await request(`/api/jobs/${job}/spoken-questions`, { cookies: owner.cookies,
    body: logFact({ owner: { kind: "customer" }, neededBy: "2026-12-18", detail: { kind: "customer_choice", question: "Any?", mayChangePrice: false } }) }), 400);
  assert.equal(plain.code, "OPEN_FACT_INVALID_COMMAND");
  const outsider = await signIn("second-builder");
  const other = createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId });
  await assert.rejects(other.openFacts.spokenOffers(job), { code: "NOT_FOUND" });
  await assert.rejects(other.openFacts.command(job, df7Confirm(proposalId, 0)), { code: "NOT_FOUND" });
  await assert.rejects(other.openFacts.dismissSpoken(job, df7Dismiss(proposalId, 0)), { code: "NOT_FOUND" });
  const foreign = await request(`/api/jobs/${job}/spoken-questions`, { cookies: outsider.cookies });
  assert.equal(foreign.status, 404);
  const added = await json(await request(`/api/jobs/${job}/spoken-questions`, { cookies: owner.cookies,
    body: df7Confirm(proposalId, 0, { detail: { kind: "customer_choice", question: "Where does the skip go?", mayChangePrice: false } }) }));
  assert.equal(added.status, "open");
  assert.deepEqual((await json(await request(`/api/jobs/${job}/spoken-questions`, { cookies: owner.cookies }))).offers, []);
});

// V2-E6 (Q108): apply the afternoon check's swap and tell the people it affects. Before the FL block, so FL-E6 has a
// firm A row to prove. Fixed at 3pm London on Thursday 10 Dec 2026, as E4's cases are.
const e6Now = new Date("2026-12-10T15:00:00Z");
const e6Counts = async jobId => (await admin.query(`SELECT
  (SELECT count(*)::int FROM app.v2_swap_tell WHERE job_id = $1) AS swaps,
  (SELECT count(*)::int FROM app.v2_crew_brief WHERE job_id = $1) AS briefs,
  (SELECT count(*)::int FROM app.v2_open_fact WHERE job_id = $1) AS facts,
  (SELECT count(*)::int FROM app.v2_fact_reply_request WHERE job_id = $1) AS requests,
  (SELECT count(*)::int FROM app.v2_work_plan_edit WHERE job_id = $1) AS edits,
  (SELECT count(*)::int FROM app.audit_event WHERE subject_ref = $1::text) AS events`, [jobId])).rows[0];
async function e6Fixture() {
  const live = await pxLiveJob();
  const apps = createWorkspaceApplication({ pool: runtime, sessionId: live.sessionId });
  const tia = await apps.crewContacts.record(crewCommand({ displayName: "Tia Fictional E6" }));
  const read = () => apps.workPlan.read(live.jobId, planQuery);
  const edit = async (task, changes) => apps.workPlan.edit(live.jobId, planEdit(await read(), task, changes));
  const shelf = live.lines[2];
  // A later, ready task for the same crew: a custom joinery task with no predecessor (as E4's fixture has).
  await edit({ scopeItemId: shelf.scopeItemId, key: customTaskKey }, { position: 5, trade: "joiner", durationMinutes: 120 });
  const planned = await read();
  const prepare = planned.tasks.find(task => task.key === "tiling-prepare");
  const shelfTask = planned.tasks.find(task => task.scopeItemId === shelf.scopeItemId);
  for (const task of [prepare, shelfTask]) await edit(task, { assigneeRef: tia.crewId });
  await edit(prepare, { scheduledDate: "2026-12-11" });
  await edit(shelfTask, { scheduledDate: "2026-12-14" });
  const brief = async trade => apps.crewBriefs.generate(live.jobId, { version: "v2-crew-brief-command.v1", commandId: randomUUID(),
    trade, expectedVersion: 0, accessWindow: "Weekdays 08:30 to 16:00", photoIds: [] });
  await brief("tiler");
  await brief("joiner");
  const check = await apps.afternoonCheck.read(live.jobId, e6Now);
  const row = check.tasks.find(entry => entry.taskKey === "tiling-prepare");
  const command = { version: "v2-swap-tell.v1", commandId: randomUUID(), scopeItemId: prepare.scopeItemId, taskKey: "tiling-prepare",
    withScopeItemId: row.swap.withScopeItemId, withTaskKey: row.swap.withTaskKey, quoteRevisionId: check.quoteRevisionId,
    planVersion: check.planVersion };
  return { ...live, apps, tia, read, prepare, shelfTask, row, command };
}

test("E6: apply and tell moves both tasks, makes each affected brief again once and asks the customer once; a replay does nothing more", async () => {
  const fixture = await e6Fixture();
  const { apps, jobId, prepare, shelfTask, row, command } = fixture;
  assert.deepEqual([row.swap.withScopeItemId, row.swap.withTaskKey, row.swap.fromDate, row.swap.toDate],
    [shelfTask.scopeItemId, customTaskKey, "2026-12-14", "2026-12-11"]);
  const before = await e6Counts(jobId);
  const told = await apps.swapTell.apply(jobId, command, e6Now);
  assert.equal(told.replayed, false);
  assert.equal(told.workday, "2026-12-11");
  assert.deepEqual(told.outcome.briefs, [{ trade: "tiler", version: 2 }, { trade: "joiner", version: 2 }]);
  assert.equal(told.outcome.briefsLeft, 0);
  assert.equal(told.outcome.edits.length, 2);
  assert.equal(told.outcome.access.asked, true);
  assert.match(told.replyPath, /^\/reply\/[A-Za-z0-9_-]{43}$/u);
  assert.deepEqual(await e6Counts(jobId), { swaps: before.swaps + 1, briefs: before.briefs + 2, facts: before.facts + 1,
    requests: before.requests + 1, edits: before.edits + 2, events: before.events + 7 },
  "2 plan edits, 2 briefs, 1 fact, 1 request and the swap record, one audit event each");

  // The plan moved, both briefs read current with the new days, and the customer's link asks about the new day.
  const moved = await fixture.read();
  const dateOf = task => moved.tasks.find(item => item.scopeItemId === task.scopeItemId && item.key === task.key).scheduledDate;
  assert.deepEqual([dateOf(shelfTask), dateOf(prepare)], ["2026-12-11", "2026-12-14"]);
  const briefs = await apps.crewBriefs.read(jobId, briefQuery);
  assert.deepEqual(briefs.map(brief => [brief.trade, brief.version, brief.current]).sort(), [["joiner", 2, true], ["tiler", 2, true]]);
  assert.equal(briefs.find(brief => brief.trade === "joiner").content.tasks[0].visit, "2026-12-11");
  assert.equal(briefs.find(brief => brief.trade === "joiner").content.accessWindow, "Weekdays 08:30 to 16:00", "the brief keeps its access window");
  const [fact] = await apps.openFacts.read(jobId, { version: "v2-open-fact-query.v1", factId: told.outcome.access.factId });
  assert.deepEqual({ kind: fact.kind, owner: fact.owner, neededBy: fact.neededBy, status: fact.status, planTask: fact.planTask },
    { kind: "access", owner: { kind: "customer" }, neededBy: "2026-12-11", status: "open",
      planTask: { quoteRevisionId: command.quoteRevisionId, taskKey: customTaskKey } });
  const link = await apps.factReplies.open(told.replyPath.slice("/reply/".length));
  assert.deepEqual([link.kind, link.recipient, link.status], ["access", "customer", "open"]);
  assert.equal(link.question, `We now plan ${shelfTask.title} on Friday 11 December 2026. How can we get in that day?`);
  const { rows: [asked] } = await admin.query(`SELECT contact_email, recipient_kind FROM app.v2_fact_reply_request
    WHERE job_id = $1 AND id = $2`, [jobId, told.outcome.access.requestId]);
  assert.deepEqual([asked.contact_email, asked.recipient_kind], ["customer@jobguard-v2.invalid", "customer"]);
  // Ids and counts only on the swap's own event and record: no question, title, trade or address.
  const { rows: [event] } = await admin.query(`SELECT payload FROM app.audit_event WHERE subject_ref = $1
    AND event_type = 'v2_swap_tell.applied'`, [jobId]);
  const { rows: [record] } = await admin.query("SELECT outcome FROM app.v2_swap_tell WHERE job_id = $1", [jobId]);
  assert.equal(event.payload.references.commandId, command.commandId);
  assert.equal(event.payload.references.briefCount, "2");
  assert.doesNotMatch(JSON.stringify([event.payload, record.outcome.access, record.outcome.edits]), /How can we|invalid|Weekdays|Tia/u);

  // A retry with the same command returns the first outcome, with no second brief, question or send.
  const replay = await apps.swapTell.apply(jobId, command, e6Now);
  assert.deepEqual(replay, { commandId: command.commandId, replayed: true, workday: "2026-12-11", outcome: told.outcome });
  assert.deepEqual(await e6Counts(jobId), { swaps: before.swaps + 1, briefs: before.briefs + 2, facts: before.facts + 1,
    requests: before.requests + 1, edits: before.edits + 2, events: before.events + 7 });
  // The same id with any other command, or on another job, conflicts; a fresh id against the moved plan is the plan's conflict.
  await assert.rejects(apps.swapTell.apply(jobId, { ...command, planVersion: command.planVersion + 2 }, e6Now),
    { code: "SWAP_TELL_COMMAND_CONFLICT" });
  const other = await e6Fixture();
  await assert.rejects(other.apps.swapTell.apply(other.jobId, { ...other.command, commandId: command.commandId }, e6Now),
    { code: "SWAP_TELL_COMMAND_CONFLICT" });
  await assert.rejects(apps.swapTell.apply(jobId, { ...command, commandId: randomUUID() }, e6Now), { code: "WORK_PLAN_VERSION_CONFLICT" });
  assert.deepEqual((await e6Counts(jobId)).swaps, before.swaps + 1);

  // Over HTTP: a trusted origin only, the same replay, and a typed refusal for a bad body.
  const { cookies, csrfToken } = await signIn("builder");
  await json(await fetch(`${origin}/api/v2-backend/jobs/${jobId}/swap-tell`, { method: "POST", body: JSON.stringify(command),
    headers: { origin: "https://evil.example", "content-type": "application/json", cookie: cookies, "x-csrf-token": csrfToken } }), 403);
  await json(await request(`/api/v2-backend/jobs/${jobId}/swap-tell`, { cookies, csrf: csrfToken,
    body: { ...command, extra: 1 } }), 400);
  const http = await json(await request(`/api/v2-backend/jobs/${jobId}/swap-tell`, { cookies, csrf: csrfToken, body: command }));
  assert.deepEqual([http.replayed, http.outcome.access.factId], [true, told.outcome.access.factId]);
});

test("E6: a failure anywhere rolls back the swap, the briefs and the question together", async () => {
  const fixture = await e6Fixture();
  const { apps, jobId, prepare, shelfTask, command } = fixture;
  const before = await e6Counts(jobId);
  const recordFails = failingPool(sql => sql.includes("INSERT INTO app.v2_swap_tell"));
  const swapTell = new SwapTellApplication({ ...recordFails, query: runtime.query.bind(runtime) }, apps.afternoonCheck, fixture.sessionId);
  await assert.rejects(swapTell.apply(jobId, command, e6Now), { code: "FORCED" });
  assert.deepEqual(await e6Counts(jobId), before);
  const plan = await fixture.read();
  const dateOf = task => plan.tasks.find(item => item.scopeItemId === task.scopeItemId && item.key === task.key).scheduledDate;
  assert.deepEqual([dateOf(prepare), dateOf(shelfTask)], ["2026-12-11", "2026-12-14"]);
  // The same command then applies once, as if the failed attempt never happened.
  assert.equal((await apps.swapTell.apply(jobId, command, e6Now)).replayed, false);
});

test("E6: every part's audit event is appended once, last, after all the swap's domain writes and locks", async () => {
  // Audit-last (desktop Codex P1, #1297): the plan edits, briefs, fact and request each audit; held until the record
  // is written, so the tenant's audit head row is the last lock and a job-row FK lock never waits behind it.
  const fixture = await e6Fixture();
  const statements = [];
  const recording = { async connect() {
    const client = await runtime.connect();
    const query = client.query.bind(client);
    client.query = (sql, ...rest) => { statements.push(typeof sql === "string" ? sql : sql?.text ?? ""); return query(sql, ...rest); };
    const release = client.release.bind(client);
    client.release = (...args) => { client.query = query; return release(...args); };
    return client;
  }, query: runtime.query.bind(runtime) };
  const swapTell = new SwapTellApplication(recording, fixture.apps.afternoonCheck, fixture.sessionId);
  const receipt = await swapTell.apply(fixture.jobId, fixture.command, e6Now);
  assert.equal(receipt.outcome.access.asked, true);
  const swap = statements.lastIndexOf(statements.find(sql => sql.includes("INSERT INTO app.v2_swap_tell")));
  const audits = statements.map((sql, index) => sql.includes("app.append_audit(") ? index : -1).filter(index => index >= 0);
  const last = audits.at(-1);
  assert.ok(swap >= 0 && last > swap, "the one audit append comes after the swap record");
  const tellAudits = audits.filter(index => index > statements.findIndex(sql => sql.includes("pg_advisory_xact_lock(hashtextextended($1, 2177))")));
  assert.deepEqual(tellAudits, [last], "the swap's transaction appends audit exactly once");
  const after = statements.slice(last + 1).filter(sql => !/^\s*(COMMIT|RESET|DISCARD|SELECT set_config)/iu.test(sql));
  assert.deepEqual(after, [], "nothing but the commit follows the audit append");
  const types = (await admin.query("SELECT event_type FROM app.audit_event WHERE lower(subject_ref) = $1",
    [fixture.jobId.toLowerCase()])).rows.map(row => row.event_type);
  for (const type of ["v2_swap_tell.applied", "v2.fact_reply.requested", "v2_open_fact.log"]) assert.ok(types.includes(type), type);
});

test("E6: another firm can't apply or replay a swap on this firm's job", async () => {
  const ours = await e6Fixture();
  const outsider = await signIn("second-builder");
  const theirApps = createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId });
  const before = await e6Counts(ours.jobId);
  await assert.rejects(theirApps.swapTell.apply(ours.jobId, ours.command, e6Now), { code: "NOT_FOUND" });
  await ours.apps.swapTell.apply(ours.jobId, ours.command, e6Now);
  await assert.rejects(theirApps.swapTell.apply(ours.jobId, ours.command, e6Now), { code: "NOT_FOUND" });
  assert.equal((await e6Counts(ours.jobId)).swaps, before.swaps + 1);
});

// V2-DF-12 (Q143, migration 2238): a job's records and saved spoken words are kept 6 years after it ends, 12 for a
// deed. The builder answers the deed question, can download everything held about the job, and can erase the saved
// words only once that time is over. A quote made from spoken notes says the recording isn't kept.
async function df12Preview(draftJob, sessionId) {
  const app = createWorkspaceApplication({ pool: runtime, sessionId });
  const party = await app.parties.view({ sessionId }, draftJob);
  await app.parties.command({ sessionId }, draftJob, {
    version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(),
    expectedJobRevision: party.jobRevision, expectedBindingId: null,
    customer: { version: "customer.v1", type: "person", name: "Fictional Keeping Customer",
      email: "customer@jobguard-v2.invalid", phone: "+447700900044" }, customerRef: null,
    site: { version: "site.v1", addressLines: ["14 Fictional Lane"], town: "Sampleford", postcode: "ZY1 0AA" },
    savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
    payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
  });
  const { view: { documentId } } = await app.quote.preview(draftJob, {
    version: "quote-preview-command.v1", recipient: "customer@jobguard-v2.invalid" });
  return quoteDocumentV1.parse((await admin.query("SELECT snapshot FROM app.quote_document_version WHERE id = $1", [documentId])).rows[0].snapshot);
}
const df12Command = (action, fields = {}) => ({ version: "v2-data-keeping-command.v1", action, commandId: randomUUID(), ...fields });
const df12Events = async (job, type) => (await admin.query(`SELECT payload FROM app.audit_event
  WHERE subject_type = 'job' AND subject_ref = $1 AND event_type = $2 ORDER BY sequence`, [job, type])).rows;
// Moves the job's work events back by the given interval, as if the job had ended that long ago.
async function df12Backdate(job, interval) {
  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query(`UPDATE app.job_work_state_event SET recorded_at = recorded_at - $2::interval, fact_at = fact_at - $2::interval
      WHERE job_id = $1`, [job, interval]);
    await admin.query("COMMIT");
  } catch (error) { await admin.query("ROLLBACK"); throw error; }
}

test("V2-DF-12: a quote made from spoken notes says the recording isn't kept; a typed one doesn't", async () => {
  const spoken = await draftForPlan(undefined, undefined, "builder", true);
  const document = await df12Preview(spoken.draftJob, spoken.sessionId);
  assert.equal(document.spokenNotes, true);
  assert.ok(quotePdfText(document).includes(SPOKEN_NOTES_LINE));
  const typed = await draftForPlan();
  const plain = await df12Preview(typed.draftJob, typed.sessionId);
  assert.equal(plain.spokenNotes, undefined);
  assert.ok(!quotePdfText(plain).includes(SPOKEN_NOTES_LINE));
});

test("V2-DF-12: the deed answer sets the keep period, and saved words are erased only once it is over", async () => {
  const { draftJob: job } = await draftForPlan(undefined, undefined, "builder", true);
  const owner = await signIn("builder");
  const { dataKeeping } = createWorkspaceApplication({ pool: runtime, sessionId: owner.sessionId });
  const said = (await admin.query(`SELECT s.id, s.content_text, s.sha256 FROM app.job_record_proposal p
    JOIN app.capture_source s ON (s.tenant_id, s.id) = (p.tenant_id, p.source_id) WHERE p.job_id = $1`, [job])).rows[0];
  assert.match(said.content_text, /Tile the kitchen/u);
  const first = await dataKeeping.status(job);
  assert.equal(first.version, "v2-data-keeping.v1");
  assert.deepEqual([first.contractForm, first.contractFormChosen, first.endedOn, first.keepUntil, first.periodOver],
    ["simple", false, null, null, false]);
  assert.deepEqual(first.savedWords, { sources: 1, erased: 0, erasedAt: null });
  assert.equal(first.backupKeepDays, 35);
  assert.deepEqual(first.subProcessors.filter(item => item.inUse).map(item => item.name), ["Cloudflare"]);

  // The deed answer: an exact retry replays; the same id with another answer is a conflict.
  const deed = df12Command("set_contract_form", { contractForm: "deed" });
  const saved = await dataKeeping.command(job, deed);
  assert.equal(saved.contractForm, "deed");
  assert.deepEqual(await dataKeeping.command(job, deed), saved);
  await assert.rejects(dataKeeping.command(job, { ...deed, contractForm: "simple" }), { code: "KEEPING_COMMAND_CONFLICT" });
  await assert.rejects(dataKeeping.command(job, { ...deed, action: "erase_saved_words", contractForm: undefined }), error =>
    ["KEEPING_COMMAND_CONFLICT", "KEEPING_INVALID_COMMAND"].includes(error.code));
  assert.deepEqual([(await dataKeeping.status(job)).contractForm, (await dataKeeping.status(job)).contractFormChosen], ["deed", true]);

  // Nothing can be erased while the job is open. A normal finish on site ends it (no close needed); resuming
  // the work makes it open again.
  await assert.rejects(dataKeeping.command(job, df12Command("erase_saved_words")), { code: "KEEPING_JOB_NOT_ENDED" });
  await plantWorkEvent(job, "finished_on_site");
  assert.ok((await dataKeeping.status(job)).endedOn);
  await plantWorkEvent(job, "resumed");
  assert.equal((await dataKeeping.status(job)).endedOn, null);
  // A cancelled finish (new site work after finishing) restarts the job too.
  await plantWorkEvent(job, "finished_on_site");
  const finished = (await admin.query(`SELECT id FROM app.job_work_state_event WHERE job_id = $1 AND kind = 'finished_on_site'
    ORDER BY sequence DESC LIMIT 1`, [job])).rows[0].id;
  await plantWorkEvent(job, "finished_cancelled", finished);
  assert.equal((await dataKeeping.status(job)).endedOn, null);
  await assert.rejects(dataKeeping.command(job, df12Command("erase_saved_words")), { code: "KEEPING_JOB_NOT_ENDED" });
  await plantWorkEvent(job, "finished_on_site");
  const ended = await dataKeeping.status(job);
  const today = (await admin.query("SELECT ((clock_timestamp() AT TIME ZONE 'Europe/London')::date)::text AS d")).rows[0].d;
  assert.equal(ended.endedOn, today);
  assert.equal(ended.keepUntil, `${Number(today.slice(0, 4)) + 12}${today.slice(4)}`.replace(/-02-29$/u, "-02-28"));
  assert.equal(ended.periodOver, false);
  await assert.rejects(dataKeeping.command(job, df12Command("erase_saved_words")), { code: "KEEPING_PERIOD_NOT_OVER" });
  // Once the job has ended a deed can't be shortened: the app refuses, and a "simple" row written straight to the
  // database is outweighed by the deed answer.
  await assert.rejects(dataKeeping.command(job, df12Command("set_contract_form", { contractForm: "simple" })), { code: "KEEPING_DEED_LOCKED" });
  await admin.query(`INSERT INTO app.v2_job_keeping (tenant_id, job_id, command_id, request_digest, contract_form, actor_membership_id)
    SELECT tenant_id, id, $2, repeat('b', 64), 'simple', $2 FROM app.job WHERE id = $1`, [job, randomUUID()]);
  assert.equal((await dataKeeping.status(job)).contractForm, "deed");
  // Nor through a reopen: resume, answer "simple", finish again, and the deed still counts.
  await plantWorkEvent(job, "resumed");
  await assert.rejects(dataKeeping.command(job, df12Command("set_contract_form", { contractForm: "simple" })), { code: "KEEPING_DEED_LOCKED" });
  await admin.query(`INSERT INTO app.v2_job_keeping (tenant_id, job_id, command_id, request_digest, contract_form, actor_membership_id)
    SELECT tenant_id, id, $2, repeat('c', 64), 'simple', $2 FROM app.job WHERE id = $1`, [job, randomUUID()]);
  await plantWorkEvent(job, "finished_on_site");
  assert.equal((await dataKeeping.status(job)).contractForm, "deed");
  // The database refuses too, whatever the caller writes for the dates, and capture_source stays immutable.
  await assert.rejects(admin.query(`INSERT INTO app.v2_saved_words_erasure (tenant_id, job_id, source_id, command_id, request_digest,
    actor_membership_id, job_ended_at, contract_form, keep_until)
    SELECT tenant_id, id, $2, $3, repeat('a', 64), $3, 'epoch', 'simple', 'epoch' FROM app.job WHERE id = $1`,
    [job, said.id, randomUUID()]), /KEEPING_PERIOD_NOT_OVER/u);
  await assert.rejects(admin.query("UPDATE app.capture_source SET content_text = '', content_bytes = ''::bytea WHERE id = $1", [said.id]),
    /immutable/u);
  // Naming the source in the erase setting is not enough: only the erase routine's own role may blank it.
  await admin.query("BEGIN");
  try {
    await admin.query("SELECT set_config('app.v2_erasing_source', tenant_id::text || ':' || id::text, true) FROM app.capture_source WHERE id = $1",
      [said.id]);
    await assert.rejects(admin.query("UPDATE app.capture_source SET content_text = '', content_bytes = ''::bytea WHERE id = $1", [said.id]),
      /immutable/u);
  } finally { await admin.query("ROLLBACK"); }

  // Six years and a day on, the deed job is still kept; twelve years and two days on, it is due.
  await df12Backdate(job, "6 years 1 day");
  assert.equal((await dataKeeping.status(job)).periodOver, false);
  await assert.rejects(dataKeeping.command(job, df12Command("erase_saved_words")), { code: "KEEPING_PERIOD_NOT_OVER" });
  await df12Backdate(job, "6 years 1 day");
  assert.equal((await dataKeeping.status(job)).periodOver, true);

  // The export holds the saved words before they are erased, and every job-bound table the firm can read.
  const exported = await request(`/api/jobs/${job}/data-export`, { cookies: owner.cookies });
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get("content-disposition"), /attachment; filename="job-[0-9a-f-]+-records\.json"/u);
  const before = await exported.json();
  assert.equal(before.version, "v2-job-data-export.v1");
  assert.equal(before.records.job[0].id, job);
  assert.ok(before.records.job_record_proposal?.length === 1);
  assert.ok(before.records.v2_job_keeping?.length === 3);
  assert.deepEqual(before.notIncluded, []);
  assert.deepEqual(before.savedWords.map(word => [word.sourceId, word.text, word.erasedAt]), [[said.id, said.content_text, null]]);
  const keys = Object.values(before.records).flat().flatMap(row => Object.keys(row));
  assert.deepEqual(keys.filter(key => /token|secret|credential|session|password|cookie/iu.test(key)), []);
  assert.equal((await df12Events(job, "v2_job_data.export")).length, 1);

  // A source another firm's job also quotes from (only possible before 2106) is never erased.
  const { draftJob: firmBJob } = await draftForPlan(undefined, undefined, "second-builder");
  const sharedId = randomUUID();
  const shareSource = async sql => { await admin.query("BEGIN"); try {
    await admin.query("SET LOCAL session_replication_role = replica"); await admin.query(sql, [sharedId, firmBJob, said.id]);
    await admin.query("COMMIT"); } catch (error) { await admin.query("ROLLBACK"); throw error; } };
  await shareSource(`INSERT INTO app.job_record_proposal (id, tenant_id, capture_id, job_id, source_id, source_version, source_sha256,
      prompt_version, schema_version, model, proposal)
    SELECT $1, tenant_id, $1, $2, source_id, source_version, source_sha256, prompt_version, schema_version, model, proposal
    FROM app.job_record_proposal WHERE source_id = $3 LIMIT 1`);
  await assert.rejects(dataKeeping.command(job, df12Command("erase_saved_words")), { code: "KEEPING_SOURCE_SHARED" });
  await shareSource("DELETE FROM app.job_record_proposal WHERE id = $1 AND job_id = $2 AND source_id = $3");

  // The erase: once, with a replay, and the words are gone but their hash stays.
  const erase = df12Command("erase_saved_words");
  const erased = await dataKeeping.command(job, erase);
  assert.equal(erased.erased, 1);
  assert.deepEqual(await dataKeeping.command(job, erase), erased);
  await assert.rejects(dataKeeping.command(job, df12Command("erase_saved_words")), { code: "KEEPING_NOTHING_TO_ERASE" });
  const after = (await admin.query("SELECT content_text, length(content_bytes)::int AS bytes, sha256 FROM app.capture_source WHERE id = $1",
    [said.id])).rows[0];
  assert.deepEqual(after, { content_text: "", bytes: 0, sha256: said.sha256 });
  const record = (await admin.query("SELECT contract_form, keep_until::text AS until FROM app.v2_saved_words_erasure WHERE source_id = $1",
    [said.id])).rows[0];
  assert.equal(record.contract_form, "deed");
  assert.ok(record.until <= today);
  const status = await dataKeeping.status(job);
  assert.equal(status.savedWords.erased, 1);
  const events = await df12Events(job, "v2_saved_words.erase");
  assert.equal(events.length, 1);
  assert.ok(!JSON.stringify(events).includes("Tile the kitchen"), "audit: references only");
  const later = await json(await request(`/api/jobs/${job}/data-export`, { cookies: owner.cookies }));
  assert.equal(later.savedWords[0].text, null);
  assert.ok(later.savedWords[0].erasedAt);

  // The Work-tab route reads for the builder; the second firm can't read, change or export the job.
  const read = await json(await request(`/api/jobs/${job}/data-keeping`, { cookies: owner.cookies }));
  assert.equal(read.jobId, job);
  const outsider = await signIn("second-builder");
  const other = createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId });
  await assert.rejects(other.dataKeeping.status(job), { code: "NOT_FOUND" });
  await assert.rejects(other.dataKeeping.command(job, df12Command("set_contract_form", { contractForm: "deed" })), { code: "NOT_FOUND" });
  await assert.rejects(other.dataKeeping.exportJob(job), { code: "NOT_FOUND" });
  assert.equal((await request(`/api/jobs/${job}/data-keeping`, { cookies: outsider.cookies })).status, 404);
  assert.equal((await request(`/api/jobs/${job}/data-export`, { cookies: outsider.cookies })).status, 404);
});

// V2-FL (Q35 to Q39): the firm-lock guard, then every slice's firm A/B checks in name order.

test("FL guard: every job-bound table runtime can touch is firm-locked or named in a pending slice", async () => {
  const failures = await firmLockFailures(admin);
  assert.deepEqual(failures, [], "not firm-locked:\n" +
    failures.map(row => `  ${row.relation} (${row.kind}): ${row.problems.join("; ")}`).join("\n"));
});

test("FL guard: every pending table is still in the catalog and still unlocked", async () => {
  const catalog = new Map((await firmLockCatalog(admin)).map(row => [row.relation, row]));
  const stale = [...pendingTables()].filter(([table]) => !catalog.has(table) || catalog.get(table).firm_policy)
    .map(([table, slice]) => `${slice}: ${table}`);
  assert.deepEqual(stale, [], "a slice locked its tables but kept its pending file, or a table left the catalog");
});

test("FL guard: a lock must be mandatory joins on every job-bound parent's full key", async () => {
  const catalog = await firmLockCatalog(admin);
  const locked = new Set(catalog.filter(row => row.firm_policy).map(row => row.relation));
  const jobBound = new Set(catalog.map(row => row.relation));
  const check = (relation, using) => {
    const row = catalog.find(entry => entry.relation === relation);
    return lockProblems(using ? { ...row, firm_policy: { ...row.firm_policy, using } } : row, locked, jobBound);
  };
  assert.deepEqual(check("app.finding_suppression"), [], "the real 2047 policy passes");
  assert.deepEqual(check("app.job_link"), [], "the real 2047 policy passes");
  // Codex r1: a tenant-only EXISTS on the real parent.
  assert.match(check("app.finding_suppression", "(EXISTS ( SELECT\n   FROM app.job_finding f\n  WHERE (f.tenant_id = finding_suppression.tenant_id)))")
    .join(), /app\.job_finding\(tenant_id, finding_id\)/u);
  // Codex r3: a job link must check both bindings; drop each in turn.
  const binding = side => `(EXISTS ( SELECT\n   FROM app.job_party_binding b\n  WHERE ((b.tenant_id = job_link.tenant_id) AND (b.job_id = job_link.${side}_job_id) AND (b.id = job_link.${side}_binding_id))))`;
  assert.match(check("app.job_link", binding("predecessor")).join(), /successor_job_id, successor_binding_id/u);
  assert.match(check("app.job_link", binding("successor")).join(), /predecessor_job_id, predecessor_binding_id/u);
  // Codex r4: an OR alternative makes the join optional, so it doesn't lock anything.
  const optional = "v2_practice_firm is not only mandatory EXISTS joins on column equalities (an OR or extra condition)";
  const diary = check("app.job_diary_entry").length === 0 && catalog.find(entry => entry.relation === "app.job_diary_entry").firm_policy.using;
  assert.ok(diary, "the real 2047 direct policy passes");
  assert.ok(check("app.job_diary_entry", `(${diary} OR true)`).includes(optional));
  assert.ok(check("app.job_link", `(${binding("predecessor")} OR ${binding("successor")})`).includes(optional));
  assert.ok(check("app.job_diary_entry", diary.replace("(j.id = job_diary_entry.job_id)", "((j.id = job_diary_entry.job_id) OR true)")).includes(optional));
  // Codex r5: a repeated equality in place of the job key must fail.
  assert.ok(check("app.job_diary_entry", diary.replace("(j.id = job_diary_entry.job_id)", "(j.tenant_id = job_diary_entry.tenant_id)"))
    .includes("v2_practice_firm does not join app.job on (tenant_id, job_id)"));
  assert.ok(check("app.finding_suppression", "(EXISTS ( SELECT\n   FROM app.job_finding f\n  WHERE ((f.tenant_id = finding_suppression.tenant_id) AND (f.tenant_id = finding_suppression.tenant_id))))")
    .join().includes("app.job_finding(tenant_id, finding_id)"));
  assert.notDeepEqual(lockProblems(catalog.find(entry => entry.relation === "app.finding_suppression"), new Set(), jobBound), [],
    "a parent without its own firm lock doesn't count");
});

test("FL guard: K6 inbox locks its own firm_key, with a separate nullable job check", async () => {
  const catalog = await firmLockCatalog(admin);
  const row = catalog.find(entry => entry.relation === "app.v2_inbound_item");
  assert.deepEqual(lockProblems(row, new Set(), new Set()), [], "the real 2184 policies pass");
  assert.deepEqual(row.not_null, { firm_key: true, job_id: false });
  const job = row.job_policy.using;
  const fails = (change, reason) => assert.ok(lockProblems({ ...row, ...change }).some(text => text.includes(reason)), reason);
  // The firm-key form is only for a nullable job_id; a NOT NULL job_id must still join app.job.
  fails({ not_null: { firm_key: true, job_id: true } }, "not only mandatory EXISTS joins");
  fails({ not_null: { firm_key: false, job_id: false } }, "needs a NOT NULL firm_key");
  fails({ job_policy: null }, "needs a separate v2_practice_job policy");
  fails({ job_policy: { ...row.job_policy, restrictive: false } }, "v2_practice_job is permissive");
  fails({ job_policy: { ...row.job_policy, using: `(${job} OR true)`, check: null } }, "v2_practice_job is not job_id IS NULL OR");
  fails({ job_policy: { ...row.job_policy, using: job.replace("(j.id = v2_inbound_item.job_id)", "(j.tenant_id = v2_inbound_item.tenant_id)"), check: null } },
    "v2_practice_job is not job_id IS NULL OR");
  fails({ firm_policy: { ...row.firm_policy, using: `(${row.firm_policy.using} OR true)`, check: null } }, "not only mandatory EXISTS joins");
});

let firmContexts;
const firmLockHelpers = {
  test, assert, admin, runtime, withTenant,
  // An accepted, not yet live, job with its own saved parties: firm A's by default, or the second builder's.
  acceptedJob: async (localPart = "builder") => (await pxAcceptedJob(undefined, undefined, localPart)).draftJob,
  contexts: () => firmContexts ??= (async () => {
    await pxLiveJob(); // a fresh live job for firm A, so quote, party and activation rows exist
    const builder = await signIn("builder");
    const outsider = await signIn("second-builder");
    return {
      firmA: (await authenticatePracticeSession(runtime, builder.sessionId)).context,
      firmB: (await authenticatePracticeSession(runtime, outsider.sessionId)).context,
      firmBReal: outsider.realContext,
    };
  })(),
};

test("FL-1: the core firm lock migration is safe to run twice", async () => {
  const policies = async () => (await admin.query(
    "SELECT polrelid::regclass::text AS t, pg_get_expr(polqual, polrelid) AS q FROM pg_policy WHERE polname = 'v2_practice_firm' ORDER BY 1")).rows;
  const before = await policies();
  await admin.query(readFileSync(new URL("./migrations/2047_v2_firm_lock_core.sql", import.meta.url), "utf8"));
  assert.deepEqual(await policies(), before);
});

// V2-AUTH-1 (Q81, migration 2136): a linked builder reads job proof and adds a progress photo and site complete.
// Main's ProofApplication, 0734's job_proof_requirement and lp6 are unchanged (the PX case above still pins that).
const auth1Digest = sessionId => createHash("sha256").update(sessionId).digest("hex");
const auth1Command = (action, fields = {}) => ({ version: "practice-proof-command.v1", action, commandId: randomUUID(), ...fields });
const auth1Post = (jobId, session, body) => request(`/api/jobs/${jobId}/proof`, { cookies: session.cookies, body });
const auth1V2Read = (session, context, jobId, digest = auth1Digest(session.sessionId)) => withTenant(runtime, context,
  async db => (await db.$client.query("SELECT app.v2_job_proof_requirement($1,$2,NULL) AS r", [digest, jobId])).rows[0].r);
// Main's own requirement body for the same job, taken from the live catalog: 0734's job_proof_requirement and
// read_job_proof_statement, with only their authority lines removed (a test administrator can't hold a home
// practice binding on the V2 database). If main's source changes, the replace checks below fail first.
async function auth1MainRead(jobId) {
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    const source = async name => (await client.query("SELECT prosrc FROM pg_proc WHERE oid = $1::regprocedure", [name])).rows[0].prosrc;
    const strip = (text, line, replacement = "") => { assert.ok(text.includes(line), `main's source still has: ${line}`); return text.replace(line, replacement); };
    const read = strip(await source("app.read_job_proof_statement(uuid,uuid)"), "PERFORM app.job_proof_authority(j,false);");
    const requirement = strip(strip(await source("app.job_proof_requirement(uuid,uuid)"),
      "IF app.job_proof_practice_bound() THEN PERFORM app.job_proof_authority(j,false); END IF;"),
    "RETURN app.read_job_proof_statement(j,r);", "RETURN pg_temp.auth1_main_read(j,r);");
    await client.query(`CREATE FUNCTION pg_temp.auth1_main_read(j uuid, r uuid) RETURNS jsonb LANGUAGE plpgsql SET timezone='UTC' AS $body$${read}$body$`);
    await client.query(`CREATE FUNCTION pg_temp.auth1_main_requirement(j uuid, r uuid) RETURNS jsonb LANGUAGE plpgsql AS $body$${requirement}$body$`);
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_TENANT_ID]);
    return (await client.query("SELECT pg_temp.auth1_main_requirement($1, NULL) AS r", [jobId])).rows[0].r;
  } finally { await client.query("ROLLBACK"); client.release(); }
}
// Test administrator fixtures only (replica role skips triggers): a recorded statement, as main's demo-only writer
// would leave it, and a final-account lock row, as if main's lock had run.
async function auth1Fixture(sql, params) {
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(sql, params);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
}
const auth1Statement = (jobId, revision, includes) => auth1Fixture(`INSERT INTO app.job_proof_statement
  (tenant_id, job_id, id, revision, includes_electrical_work, membership_id) VALUES ($1, $2, gen_random_uuid(), $3, $4, $5)`,
[DEMO_TENANT_ID, jobId, revision, includes, "d1500000-0000-4000-8000-000000000003"]);
const auth1Lock = jobId => auth1Fixture(`INSERT INTO app.final_account_lock (tenant_id,job_id,id,final_account_revision_id,baseline_quote_version_id,
    capture_register_hash,line_set_hash,scope_disposition_hash,snapshot_digest,snapshot,declaration,declaration_version,
    onboarding_terms_version,locking_membership_id,locked_at,command_id,audit_event_id)
  SELECT tenant_id,id,gen_random_uuid(),gen_random_uuid(),coalesce(baseline_quote_version_id,accepted_quote_version_id),
    repeat('a',64),repeat('b',64),repeat('c',64),repeat('d',64),'{}','I''ve reviewed the work and extras on this job and this is my complete final account.','final_account_declaration.v1',
    'synthetic_final_check_terms.v1',gen_random_uuid(),clock_timestamp(),gen_random_uuid(),gen_random_uuid()
  FROM app.job WHERE id=$1`, [jobId]);
const auth1Proof = async (jobId, session, body) => json(await auth1Post(jobId, session, body));

test("AUTH-1 parity: the V2 read gives main's requirement in every state, and main's own read still refuses the linked builder", async () => {
  const { jobId, scopeItemId } = await pxLiveJob();
  const builder = await signIn("builder");
  const { context } = await authenticatePracticeSession(runtime, builder.sessionId);
  const states = [];
  const check = async name => {
    const [v2, main] = [await auth1V2Read(builder, context, jobId), await auth1MainRead(jobId)];
    assert.deepEqual(v2, main, `${name}: the V2 read matches main's`);
    states.push([name, v2.requiredEvidenceType, v2.canChange, v2.statement?.includesElectricalWork ?? null]);
  };
  await check("no statement");
  const started = await auth1Proof(jobId, builder, auth1Command("select_generated", { scopeItemId, fixture: "completion-photo" }));
  await check("upload");
  const verified = await auth1Proof(jobId, builder, auth1Command("finalize", { uploadId: started.upload.id, objectVersionId: started.upload.objectVersionId }));
  await auth1Proof(jobId, builder, auth1Command("complete", { evidenceId: verified.upload.evidenceId, scopeItemId }));
  await check("completion");
  await auth1Lock(jobId);
  await check("final-account lock");
  await auth1Statement(jobId, 1, true);
  await check("statement answered: electrical work");
  await auth1Statement(jobId, 2, false);
  await check("statement answered: no electrical work");
  assert.deepEqual(states, [
    ["no statement", "electrical_certificate", true, null],
    ["upload", "electrical_certificate", false, null],
    ["completion", "electrical_certificate", false, null],
    ["final-account lock", "electrical_certificate", false, null],
    ["statement answered: electrical work", "electrical_certificate", false, true],
    ["statement answered: no electrical work", "completion_photo", false, false],
  ]);
  // A fresh job, with a statement and nothing else: canChange stays true on both.
  const { jobId: fresh } = await pxLiveJob();
  await auth1Statement(fresh, 1, true);
  const [v2, main] = [await auth1V2Read(builder, context, fresh), await auth1MainRead(fresh)];
  assert.deepEqual(v2, main);
  assert.equal(v2.canChange, true);
  // Main's read is unchanged: it still refuses the linked builder (lp6), so V2 never calls it.
  await assert.rejects(withTenant(runtime, context, db => db.$client.query("SELECT app.job_proof_requirement($1,NULL)", [fresh])),
    error => error.code === "42501" && /REQUEST_BINDING_REFUSED/u.test(error.message));
});

test("AUTH-1 the linked builder adds a progress photo and completes the stage; replays return the same receipt", async () => {
  const { jobId, scopeItemId } = await pxLiveJob();
  const builder = await signIn("builder");
  const read = await json(await request(`/api/jobs/${jobId}/proof`, { cookies: builder.cookies }));
  assert.equal(read.version, "practice-proof-view.v1");
  assert.equal(read.scopeItemId, scopeItemId);
  assert.deepEqual([read.upload, read.completion, read.requiredEvidenceType, read.canChange], [null, null, "electrical_certificate", true]);

  const select = auth1Command("select_generated", { scopeItemId, fixture: "completion-photo" });
  const started = await auth1Proof(jobId, builder, select);
  assert.equal(started.upload.state, "pending");
  assert.deepEqual(await auth1Proof(jobId, builder, select), started, "a replay returns the recorded answer");
  const finalize = auth1Command("finalize", { uploadId: started.upload.id, objectVersionId: started.upload.objectVersionId });
  const verified = await auth1Proof(jobId, builder, finalize);
  assert.equal(verified.upload.state, "verified");
  assert.ok(verified.upload.evidenceId);
  const complete = auth1Command("complete", { evidenceId: verified.upload.evidenceId, scopeItemId });
  const done = await auth1Proof(jobId, builder, complete);
  assert.deepEqual([Boolean(done.completion), done.completion.reviewRequired, done.mandatoryDecisionCount], [true, false, 0]);
  assert.deepEqual(await auth1Proof(jobId, builder, complete), done, "a replay of site complete returns the same receipt");
  const conflict = await auth1Post(jobId, builder, { ...complete, evidenceId: randomUUID() });
  assert.notEqual(conflict.status, 200, "the same command id with another request is not replayed");
  const { rows } = await admin.query("SELECT stage FROM app.stage_completion WHERE job_id = $1", [jobId]);
  assert.deepEqual(rows, [{ stage: "electrical-stage" }], "one completion, not two");

  // The audit names the builder's real membership, not the shared practice membership.
  const { rows: [credential] } = await admin.query("SELECT membership_id FROM control_plane.identity_practice_credential WHERE token_digest = $1",
    [auth1Digest(builder.sessionId)]);
  const { rows: events } = await admin.query(`SELECT event_type, actor_ref FROM app.audit_event
    WHERE subject_type = 'job' AND subject_ref = $1 AND event_type LIKE 'v2.proof.%' ORDER BY sequence`, [jobId]);
  assert.deepEqual(events, ["v2.proof.upload_started", "v2.proof.upload_finalized", "v2.proof.stage_recorded"]
    .map(event_type => ({ event_type, actor_ref: `membership:${credential.membership_id}` })));
  assert.notEqual(credential.membership_id, "d1500000-0000-4000-8000-000000000003");

  // "No electrical work" stays refused on V2, with the message the builder sees.
  const refused = await auth1Post(jobId, builder, auth1Command("answer_statement", { includesElectricalWork: false }));
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { code: "V2_PROOF_STATEMENT_UNAVAILABLE",
    message: "On the practice V2 stack, record an electrical certificate photo instead." });
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.job_proof_statement WHERE job_id = $1", [jobId])).rows[0].n, 0);
});

// H1 PR-04/BL-05: an upload that ran out of time, or was refused, never strands the builder: a new image can be attached
// and that one completes the stage. An interrupted check (left quarantined, still in time) can be run again.
test("H1 proof: an expired upload is replaceable and a new image completes the stage; an interrupted check runs again", async () => {
  const { jobId, scopeItemId } = await pxLiveJob();
  const builder = await signIn("builder");
  const first = await auth1Proof(jobId, builder, auth1Command("select_generated", { scopeItemId, fixture: "completion-photo" }));
  assert.equal(first.upload.replaceable, false);
  // #1383 desktop Codex P2: a second attach while the first is still live (a lost answer retried under a new command id)
  // is refused, so the first is never hidden.
  const twice = await auth1Post(jobId, builder, auth1Command("select_generated", { scopeItemId, fixture: "completion-photo" }));
  assert.equal(twice.status, 409);
  assert.equal((await twice.json()).code, "V2_PROOF_UPLOAD_IN_PROGRESS");
  // The upload's hour passes while its check was interrupted after quarantine (test administrator fixture): the case
  // that used to block the final-account lock for good (0735 refuses every quarantined upload).
  await auth1Fixture(`UPDATE app.evidence_upload SET state = 'quarantined', object_version_id = $2,
    expires_at = clock_timestamp() - interval '1 minute' WHERE id = $1`, [first.upload.id, first.upload.objectVersionId]);
  const stale = await json(await request(`/api/jobs/${jobId}/proof`, { cookies: builder.cookies }));
  assert.deepEqual([stale.upload.id, stale.upload.state, stale.upload.replaceable], [first.upload.id, "quarantined", true]);
  const late = await auth1Post(jobId, builder, auth1Command("finalize", { uploadId: first.upload.id, objectVersionId: first.upload.objectVersionId }));
  assert.equal(late.status, 422, "the expired upload still can't be checked");
  assert.equal((await late.json()).code, "PROOF_INVALID");
  // A new image replaces it, and is the one the panel shows. The expired one is retired as refused, with an audit event.
  const second = await auth1Proof(jobId, builder, auth1Command("select_generated", { scopeItemId, fixture: "completion-photo" }));
  assert.notEqual(second.upload.id, first.upload.id);
  assert.deepEqual([second.upload.state, second.upload.replaceable], ["pending", false]);
  assert.deepEqual((await admin.query("SELECT state, rejection_code FROM app.evidence_upload WHERE id = $1", [first.upload.id])).rows[0],
    { state: "rejected", rejection_code: "expired_replaced" });
  const retired = (await admin.query(`SELECT payload FROM app.audit_event WHERE event_type = 'v2.proof.upload_retired' AND subject_ref = $1`, [jobId])).rows;
  assert.deepEqual(retired.map(row => [row.payload.references.uploadId, row.payload.references.replacedBy]), [[first.upload.id, second.upload.id]]);
  // Its check is interrupted after the upload was quarantined: it stays checkable and a second check verifies it.
  await auth1Fixture("UPDATE app.evidence_upload SET state = 'quarantined', object_version_id = $2 WHERE id = $1",
    [second.upload.id, second.upload.objectVersionId]);
  const interrupted = await json(await request(`/api/jobs/${jobId}/proof`, { cookies: builder.cookies }));
  assert.deepEqual([interrupted.upload.state, interrupted.upload.replaceable], ["quarantined", false]);
  const verified = await auth1Proof(jobId, builder, auth1Command("finalize", { uploadId: second.upload.id, objectVersionId: second.upload.objectVersionId }));
  assert.equal(verified.upload.state, "verified");
  const done = await auth1Proof(jobId, builder, auth1Command("complete", { evidenceId: verified.upload.evidenceId, scopeItemId }));
  assert.equal(Boolean(done.completion), true);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.stage_completion WHERE job_id = $1", [jobId])).rows[0].n, 1);
  // Nothing left counts as an upload in progress for the final-account lock (0735's own test).
  assert.equal((await admin.query(`SELECT count(*)::int AS n FROM app.evidence_upload u WHERE u.job_id = $1
    AND (u.state = 'quarantined' OR (u.state = 'pending' AND u.expires_at > clock_timestamp()))`, [jobId])).rows[0].n, 0);
});

// #1383 desktop Codex P3: a refused upload is replaceable too, through the database.
test("H1 proof: a refused upload is replaceable and the new image is the one shown", async () => {
  const { jobId, scopeItemId } = await pxLiveJob();
  const builder = await signIn("builder");
  const first = await auth1Proof(jobId, builder, auth1Command("select_generated", { scopeItemId, fixture: "completion-photo" }));
  await auth1Fixture("UPDATE app.evidence_upload SET state = 'rejected', rejection_code = 'object_invalid' WHERE id = $1", [first.upload.id]);
  const refused = await json(await request(`/api/jobs/${jobId}/proof`, { cookies: builder.cookies }));
  assert.deepEqual([refused.upload.state, refused.upload.replaceable], ["rejected", true]);
  const second = await auth1Proof(jobId, builder, auth1Command("select_generated", { scopeItemId, fixture: "completion-photo" }));
  assert.deepEqual([second.upload.id !== first.upload.id, second.upload.state, second.upload.replaceable], [true, "pending", false]);
  assert.equal((await admin.query("SELECT rejection_code FROM app.evidence_upload WHERE id = $1", [first.upload.id])).rows[0].rejection_code, "object_invalid");
});

// Revocation and expiry are separate cases: linked_practice_authority checks both on the credential.
for (const [name, column, broken, restored] of [
  ["revoked", "revoked_at", () => new Date(), () => null],
  ["expired", "expires_at", () => new Date(Date.now() - 60_000), original => original],
]) test(`AUTH-1 a linked session that is ${name} is refused on read, write and replay, and nothing is written`, async () => {
  const { jobId, scopeItemId } = await pxLiveJob();
  const builder = await signIn("builder");
  const select = auth1Command("select_generated", { scopeItemId, fixture: "completion-photo" });
  await auth1Proof(jobId, builder, select);
  const v2Proof = createWorkspaceApplication({ pool: runtime, sessionId: builder.sessionId }).v2Proof;
  const counts = async () => (await admin.query(`SELECT
    (SELECT count(*)::int FROM app.evidence_upload WHERE job_id = $1) AS uploads,
    (SELECT count(*)::int FROM app.stage_completion WHERE job_id = $1) AS completions,
    (SELECT count(*)::int FROM app.audit_event WHERE subject_ref = $1::text AND event_type LIKE 'v2.proof.%') AS events`, [jobId])).rows[0];
  const before = await counts();
  // Test administrator fixture: break the builder's linked credential, then restore it for the later cases.
  const digest = auth1Digest(builder.sessionId);
  const { rows: [credential] } = await admin.query(`SELECT ${column} AS value FROM control_plane.practice_session WHERE token_digest = $1`, [digest]);
  const set = value => auth1Fixture(`UPDATE control_plane.practice_session SET ${column} = $2 WHERE token_digest = $1`, [digest, value]);
  await set(broken());
  try {
    assert.ok([401, 403].includes((await request(`/api/jobs/${jobId}/proof`, { cookies: builder.cookies })).status), "the read is refused");
    assert.ok([401, 403].includes((await auth1Post(jobId, builder, select)).status), "the replay is refused");
    await assert.rejects(v2Proof.get(jobId), error => ["UNAUTHENTICATED", "FORBIDDEN"].includes(error.code));
    await assert.rejects(v2Proof.command(jobId, select), error => ["UNAUTHENTICATED", "FORBIDDEN"].includes(error.code));
    await assert.rejects(v2Proof.command(jobId, auth1Command("select_generated", { scopeItemId, fixture: "j3-drainage-photo" })),
      error => ["UNAUTHENTICATED", "FORBIDDEN"].includes(error.code), "a new write is refused");
    assert.deepEqual(await counts(), before, "nothing written");
  } finally { await set(restored(credential.value)); }
  assert.equal((await auth1Post(jobId, builder, select)).status, 200, "restored for the later cases");
});

// Desktop Codex P1 at 27870090: a credential revoked after the command's first check can't change the upload in any
// later transaction: not the quarantine step before the object is read, and not the rejection after a bad object.
for (const [name, after, objectVersion, left] of [
  ["before finalize prepares the upload", "v2_job_proof_requirement", started => started.upload.objectVersionId, "pending"],
  ["after the upload is quarantined, so the rejection is refused too", "SET state='quarantined'", () => "missing-version", "quarantined"],
]) test(`AUTH-1 review: a linked session revoked ${name}`, async () => {
  const { jobId, scopeItemId } = await pxLiveJob();
  const builder = await signIn("builder");
  const started = await auth1Proof(jobId, builder, auth1Command("select_generated", { scopeItemId, fixture: "completion-photo" }));
  const digest = auth1Digest(builder.sessionId);
  const events = async () => (await admin.query(`SELECT count(*)::int AS n FROM app.audit_event
    WHERE subject_ref = $1::text AND event_type LIKE 'v2.proof.%'`, [jobId])).rows[0].n;
  const before = await events();
  // Test administrator fixture: revoke the credential, in its own transaction, as soon as the transaction that ran the
  // watched query commits (that transaction holds the session row FOR SHARE, so revoking inside it would wait on itself).
  let armed = false, revoked = false;
  const revoke = () => auth1Fixture("UPDATE control_plane.practice_session SET revoked_at = now() WHERE token_digest = $1", [digest]);
  const watched = { query: (...args) => runtime.query(...args), async connect() {
    const client = await runtime.connect(), query = client.query.bind(client), release = client.release.bind(client);
    client.query = async (sql, ...rest) => {
      const result = await query(sql, ...rest);
      if (!armed && typeof sql === "string" && sql.includes(after)) armed = client;
      else if (armed === client && !revoked && typeof sql === "string" && /^\s*COMMIT\b/iu.test(sql)) { revoked = true; await revoke(); }
      return result;
    };
    client.release = (...args) => { client.query = query; return release(...args); };
    return client;
  } };
  try {
    const v2Proof = createWorkspaceApplication({ pool: watched, sessionId: builder.sessionId }).v2Proof;
    await assert.rejects(v2Proof.command(jobId, auth1Command("finalize", { uploadId: started.upload.id, objectVersionId: objectVersion(started) })),
      error => ["UNAUTHENTICATED", "FORBIDDEN"].includes(error.code)
        || assert.fail(`refused as ${error.code}: ${error.message} (cause ${error.cause?.code ?? "none"})`), "the revoked session is refused");
    assert.ok(revoked, "the credential was revoked mid-command");
    const { rows: [upload] } = await admin.query("SELECT state, rejection_code FROM app.evidence_upload WHERE id = $1", [started.upload.id]);
    assert.deepEqual(upload, { state: left, rejection_code: null }, "no transaction after the revocation changed the upload");
    assert.equal(await events(), before, "no V2 proof event");
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.evidence_object WHERE upload_id = $1", [started.upload.id])).rows[0].n, 0);
  } finally {
    await auth1Fixture("UPDATE control_plane.practice_session SET revoked_at = NULL WHERE token_digest = $1", [digest]);
  }
});

test("AUTH-1 the other firm gets 404 on read and write, and the runtime can't reach the read or the completion rows directly", async () => {
  const { jobId, scopeItemId } = await pxLiveJob();
  const builder = await signIn("builder");
  const started = await auth1Proof(jobId, builder, auth1Command("select_generated", { scopeItemId, fixture: "completion-photo" }));
  const verified = await auth1Proof(jobId, builder, auth1Command("finalize", { uploadId: started.upload.id, objectVersionId: started.upload.objectVersionId }));
  await auth1Proof(jobId, builder, auth1Command("complete", { evidenceId: verified.upload.evidenceId, scopeItemId }));
  const outsider = await signIn("second-builder");
  assert.equal((await request(`/api/jobs/${jobId}/proof`, { cookies: outsider.cookies })).status, 404);
  assert.equal((await auth1Post(jobId, outsider, auth1Command("select_generated", { scopeItemId, fixture: "completion-photo" }))).status, 404);
  await assert.rejects(createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId }).v2Proof.get(jobId), { code: "NOT_FOUND" });

  const { context: own } = await authenticatePracticeSession(runtime, builder.sessionId);
  const { context: other } = await authenticatePracticeSession(runtime, outsider.sessionId);
  // The read: the other firm's own credential, a credential that isn't the bound one, and a made-up one.
  await assert.rejects(auth1V2Read(outsider, other, jobId), error => error.code === "42501" && error.message === "NOT_FOUND");
  await assert.rejects(auth1V2Read(builder, other, jobId), error => error.code === "42501" && error.message === "FORBIDDEN");
  await assert.rejects(auth1V2Read(builder, own, jobId, "0".repeat(64)), error => error.code === "42501" && error.message === "FORBIDDEN");
  const { rows: [grants] } = await admin.query(`SELECT has_function_privilege('jobguard_runtime', 'app.v2_job_proof_requirement(text,uuid,uuid)', 'EXECUTE') AS runtime,
    has_function_privilege('jobguard_worker', 'app.v2_job_proof_requirement(text,uuid,uuid)', 'EXECUTE') AS worker,
    has_function_privilege('jobguard_runtime', 'app.job_proof_authority(uuid,boolean)', 'EXECUTE') AS main_authority`);
  assert.deepEqual(grants, { runtime: true, worker: false, main_authority: false });

  // The completion rows: hidden from the other firm, and a direct runtime write for this job is refused.
  const { rows: [completion] } = await admin.query("SELECT * FROM app.stage_completion WHERE job_id = $1", [jobId]);
  const query = (sql, params) => withTenant(runtime, other, db => db.$client.query(sql, params));
  assert.equal((await query("SELECT 1 FROM app.stage_completion WHERE job_id = $1", [jobId])).rowCount, 0);
  assert.equal((await query("SELECT 1 FROM app.stage_review_event WHERE stage_completion_id = $1", [completion.id])).rowCount, 0);
  await assert.rejects(query(`INSERT INTO app.stage_completion (id, tenant_id, job_id, scope_item_id, stage, evidence_link_id, command_id)
    VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, gen_random_uuid())`,
  [completion.tenant_id, jobId, completion.scope_item_id, completion.stage, completion.evidence_link_id]), { code: "42501" });
  for (const sql of ["UPDATE app.stage_completion SET stage = stage WHERE job_id = $1", "DELETE FROM app.stage_completion WHERE job_id = $1"]) {
    const result = await query(sql, [jobId]).catch(error => error);
    assert.ok(result.code === "42501" || result.rowCount === 0, `${sql} must not reach the builder's rows`);
  }
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.stage_completion WHERE job_id = $1", [jobId])).rows[0].n, 1);
});

test("AUTH-1 2137: another firm can't read or write this job's proof command identities, results or responses", async () => {
  // Desktop Codex review at e5ba6047: these 0096 tables had tenant-only policies, and the practice tenant holds several firms.
  const { jobId, scopeItemId } = await pxLiveJob();
  const builder = await signIn("builder");
  const started = await auth1Proof(jobId, builder, auth1Command("select_generated", { scopeItemId, fixture: "completion-photo" }));
  const verified = await auth1Proof(jobId, builder, auth1Command("finalize", { uploadId: started.upload.id, objectVersionId: started.upload.objectVersionId }));
  await auth1Proof(jobId, builder, auth1Command("complete", { evidenceId: verified.upload.evidenceId, scopeItemId }));
  const outsider = await signIn("second-builder");
  const { context: own } = await authenticatePracticeSession(runtime, builder.sessionId);
  const { context: other } = await authenticatePracticeSession(runtime, outsider.sessionId);
  const counts = async read => ({
    identities: (await read("SELECT count(*)::int AS n FROM app.watchdog_command_identity WHERE job_id = $1", [jobId])).rows[0].n,
    results: (await read(`SELECT count(*)::int AS n FROM app.watchdog_command_result r WHERE r.command_id = ANY($1::uuid[])`,
      [(await admin.query("SELECT array_agg(command_id) AS ids FROM app.watchdog_command_identity WHERE job_id = $1", [jobId])).rows[0].ids])).rows[0].n,
    responses: (await read("SELECT count(*)::int AS n FROM app.proof_application_response WHERE job_id = $1", [jobId])).rows[0].n,
  });
  const stored = await counts((sql, params) => admin.query(sql, params));
  assert.ok(stored.identities >= 3 && stored.responses >= 3, `the proof commands left rows: ${JSON.stringify(stored)}`);
  // Positive control: the owning firm's runtime session sees every row.
  assert.deepEqual(await counts((sql, params) => withTenant(runtime, own, db => db.$client.query(sql, params))), stored);
  const asOther = (sql, params) => withTenant(runtime, other, db => db.$client.query(sql, params));
  assert.deepEqual(await counts(asOther), { identities: 0, results: 0, responses: 0 });
  // A write naming this job from the other firm is refused and adds nothing.
  await assert.rejects(asOther(`INSERT INTO app.watchdog_command_identity (tenant_id, command_id, job_id, command_type, request_hash)
    VALUES ($1, gen_random_uuid(), $2, 'proof.complete', repeat('0', 64))`, [other.tenantId, jobId]));
  assert.deepEqual(await counts((sql, params) => admin.query(sql, params)), stored);
  // 2137 reruns without change.
  const policies = async () => (await admin.query(`SELECT polrelid::regclass::text AS relation, polpermissive,
      pg_get_expr(polqual, polrelid) AS q, pg_get_expr(polwithcheck, polrelid) AS c FROM pg_policy WHERE polname = 'v2_practice_firm'
    AND polrelid = ANY('{app.watchdog_command_identity,app.watchdog_command_result,app.proof_application_response}'::regclass[]) ORDER BY 1`)).rows;
  const before = await policies();
  assert.deepEqual(before.map(row => [row.relation, row.polpermissive]), [["app.proof_application_response", false],
    ["app.watchdog_command_identity", false], ["app.watchdog_command_result", false]]);
  await admin.query(readFileSync(new URL("../../packages/db/migrations/2137_v2_watchdog_command_firm_lock.sql", import.meta.url), "utf8"));
  assert.deepEqual(await policies(), before);
});

test("AUTH-1 the 2136 migration is safe to run twice", async () => {
  const policies = async () => (await admin.query(`SELECT polrelid::regclass::text AS relation FROM pg_policy WHERE polname = 'v2_practice_firm'
    AND polrelid = ANY('{app.stage_completion,app.stage_review_event}'::regclass[]) ORDER BY 1`)).rows;
  const before = await policies();
  assert.deepEqual(before.map(row => row.relation), ["app.stage_completion", "app.stage_review_event"]);
  await admin.query(readFileSync(new URL("../../packages/db/migrations/2136_v2_job_proof_requirement.sql", import.meta.url), "utf8"));
  assert.deepEqual(await policies(), before);
});


// V2-SQ-E: the quote laid out by room. Rooms come from the review; the quote stores each room's display.
const sqeRooms = [["Strip out the bathroom", "Bathroom", "£500.00"], ["Tile the bathroom walls", "Bathroom", "£800.00"],
  ["Fit the kitchen worktop", "Kitchen", "£450.00"], ["Replace the kitchen shelves", "Kitchen", "£90.00"],
  ["Paint the hallway", "Hallway", "£300.00"], ["Fit the hallway skirting", "Hallway", "£120.00"]];
const sqeLayout = (bathroom = "room_total") => ids => [
  { name: "Bathroom", mode: bathroom, scopeItemIds: [ids[0], ids[1]] },
  { name: "Kitchen", mode: "itemised", scopeItemIds: [ids[2]] },
  { name: "Hallway", mode: "itemised", scopeItemIds: [ids[4], ids[5]] }];
async function sqeQuote(localPart = "builder", email = "rooms@jobguard-v2.invalid", rooms = sqeRooms) {
  const { sessionId } = await signIn(localPart);
  const app = createWorkspaceApplication({ pool: runtime, sessionId });
  const saved = await app.capture.create({
    contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: randomUUID(), fixtureId: "v2-sq-e-rooms",
    source: { kind: "text", text: ["JOB: Three fictional rooms",
      ...rooms.map(([description, , rate]) => `ITEM: ${description} | QTY: 1 | UNIT: job | RATE: ${rate}`)].join("\n") },
  });
  const review = await app.capture.save(saved.jobId, {
    contractVersion: "proposal_review_command_v1", expectedRevision: 0,
    review: { version: "proposal_review_v1", jobId: saved.jobId, proposalId: saved.proposalId, reviewId: saved.reviewId, revision: 0,
      questions: saved.proposal.questions.map(({ question }) => ({ id: randomUUID(), question: question.value, blocking: true,
        disposition: "answered", answer: "The fictional builder will clear each room." })),
      lines: saved.proposal.lines.map(line => ({ id: line.id, scopeItemId: line.scopeItemId, origin: "proposal",
        description: line.description.value, room: rooms.find(([d]) => d === line.description.value)[1], category: "Other",
        quantity: line.quantity.value, unit: line.unit.value, unitPricePence: line.unitPricePence.value, disposition: "accepted",
        dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: line.sourceExcerpt })) },
  });
  await app.capture.confirm(saved.jobId, { contractVersion: "proposal_review_confirm_v1", commandId: randomUUID(), expectedRevision: review.review.revision });
  const partyView = await app.parties.view({ sessionId }, saved.jobId);
  await app.parties.command({ sessionId }, saved.jobId, {
    version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(), expectedJobRevision: partyView.jobRevision,
    expectedBindingId: null, customerRef: null,
    customer: { version: "customer.v1", type: "person", name: "Fictional Rooms Customer", email, phone: "+447700900043" },
    site: { version: "site.v1", addressLines: ["7 Pretend Row"], town: "Sampleford", postcode: "ZY1 0AB" },
    savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
    payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
  });
  const { scope } = await app.quote.get(saved.jobId);
  // The kitchen shelves are excluded on the quote: they stay in Exclusions and never sit in a room.
  const lines = rooms.map(([description]) => ({ ...scope.find(line => line.description === description), id: randomUUID(),
    origin: "captured", included: description !== "Replace the kitchen shelves",
    exclusionReason: description === "Replace the kitchen shelves" ? "Customer is keeping the shelves" : null,
    discountPercent: "0", taxTreatment: M1_QUOTE_POLICY.taxTreatment, rateProvenance: "entered", category: "Other", region: null }));
  const ids = lines.map(line => line.scopeItemId), draftId = randomUUID();
  const save = (expectedRevision, sections) => app.quote.save(saved.jobId, { contractVersion: "quote_draft_command_v1", draftId, expectedRevision,
    currency: M1_QUOTE_POLICY.currency, taxPolicyVersion: M1_QUOTE_POLICY.taxPolicyVersion, lines, ...(sections && { sections }) });
  const preview = () => app.quote.preview(saved.jobId, { version: "quote-preview-command.v1", recipient: email });
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  return { app, context, jobId: saved.jobId, ids, lines, save, preview };
}
const sqeSnapshot = async documentId => (await admin.query(
  "SELECT snapshot, content_hash FROM app.quote_document_version WHERE id=$1", [documentId])).rows[0];

test("#1132 review: a bathroom shown as one figure is never previewed while a line's wording says its price", async () => {
  // Second desktop review P1-5: the typed Smith example's bare figure ("fit new ones for 2400") counts as a price too.
  for (const priced of ["Tile the bathroom walls eight hundred pounds", "fit new ones for 2400", "Fit tap 80 cash"]) {
    const said = sqeRooms.map(([description, room, rate]) => [description === "Tile the bathroom walls" ? priced : description, room, rate]);
    const { context, jobId, ids, lines, save, preview } = await sqeQuote("builder", "customer@jobguard-v2.invalid", said);
    await save(0, sqeLayout()(ids));
    await assert.rejects(preview(), { message: "QUOTE_ROOM_PRICE_IN_WORDING" }, priced);
    await save(1, sqeLayout("itemised")(ids));
    const shown = await preview();
    assert.ok(shown.document.lines.some(line => line.description === priced));
    // Reworded for the customer, the room is one figure again, and neither the PDF nor the customer's page carries the line price.
    lines[1].description = "Tile the bathroom walls";
    await save(2, sqeLayout()(ids));
    const { view, document } = await preview();
    assert.ok(!document.lines.some(line => line.description === priced));
    const pdf = new TextDecoder().decode((await new QuoteDeliveryRepository(runtime).pdf(context, jobId, view.documentId)).pdf);
    assert.match(pdf, /\(Room total GBP 1300\.00\) Tj/u);
    // Random ids and hashes can contain "2400" by chance (5b2400fe-…), so they are masked before checking the wording.
    const masked = text => text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, "<id>")
      .replace(/[0-9a-f]{32,}/giu, "<hash>");
    assert.doesNotMatch(masked(pdf), /2400|eight hundred|80 cash/u);
    assert.doesNotMatch(masked(JSON.stringify((await sqeSnapshot(view.documentId)).snapshot)), /2400|eight hundred|80 cash/u);
  }
});
test("#1132 + RT-FIX-21: the typed Smith job with the kitchen shown as one total is never previewed while a kitchen row says its price", async () => {
  const smith = JSON.parse(readFileSync(new URL("../../docs/fixtures/ai/spoken-quote-understanding/capture-typed-rooms.v1.json", import.meta.url), "utf8"))
    .cases.find(c => c.id === "smith-typed").text;
  const { sessionId } = await signIn("builder");
  const app = createWorkspaceApplication({ pool: runtime, sessionId });
  const saved = await app.capture.create({ contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: randomUUID(),
    fixtureId: "v2-smith-typed", source: { kind: "text", text: smith } });
  const roomOf = new Map(saved.proposal.lines.map(line => [line.scopeItemId, line.room]));
  const kitchen = saved.proposal.lines.filter(line => line.room === "Kitchen");
  // The reader leaves the bare figure in the words ("fit new ones for 2400") and the price box empty, as typed.
  assert.ok(kitchen.some(line => statesPrice(line.description.value)), JSON.stringify(kitchen.map(line => line.description.value)));
  const review = await app.capture.save(saved.jobId, {
    contractVersion: "proposal_review_command_v1", expectedRevision: 0,
    review: { version: "proposal_review_v1", jobId: saved.jobId, proposalId: saved.proposalId, reviewId: saved.reviewId, revision: 0,
      questions: saved.proposal.questions.map(({ question }) => ({ id: randomUUID(), question: question.value, blocking: true,
        disposition: "answered", answer: "The fictional builder will clear each room." })),
      lines: saved.proposal.lines.map(line => ({ id: line.id, scopeItemId: line.scopeItemId, origin: "proposal", description: line.description.value,
        room: line.room, category: "Other", quantity: "1", unit: "item", unitPricePence: 10000, disposition: "accepted",
        dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: line.sourceExcerpt })) },
  });
  await app.capture.confirm(saved.jobId, { contractVersion: "proposal_review_confirm_v1", commandId: randomUUID(), expectedRevision: review.review.revision });
  const partyView = await app.parties.view({ sessionId }, saved.jobId);
  await app.parties.command({ sessionId }, saved.jobId, {
    version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(), expectedJobRevision: partyView.jobRevision,
    expectedBindingId: null, customerRef: null,
    customer: { version: "customer.v1", type: "person", name: "Fictional Smith Customer", email: "smith@jobguard-v2.invalid", phone: "+447700900044" },
    site: { version: "site.v1", addressLines: ["9 Pretend Row"], town: "Sampleford", postcode: "ZY1 0AB" },
    savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
    payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
  });
  const { scope } = await app.quote.get(saved.jobId);
  const lines = scope.map(line => ({ ...line, id: randomUUID(), origin: "captured", included: true, exclusionReason: null,
    discountPercent: "0", taxTreatment: M1_QUOTE_POLICY.taxTreatment, rateProvenance: "entered", category: "Other", region: null }));
  const rooms = [...new Set(lines.map(line => roomOf.get(line.scopeItemId)))];
  const layout = kitchenMode => rooms.map(name => ({ name, mode: name === "Kitchen" ? kitchenMode : "itemised",
    scopeItemIds: lines.filter(line => roomOf.get(line.scopeItemId) === name).map(line => line.scopeItemId) }));
  const draftId = randomUUID();
  const save = (expectedRevision, sections) => app.quote.save(saved.jobId, { contractVersion: "quote_draft_command_v1", draftId, expectedRevision,
    currency: M1_QUOTE_POLICY.currency, taxPolicyVersion: M1_QUOTE_POLICY.taxPolicyVersion, lines, sections });
  const preview = () => app.quote.preview(saved.jobId, { version: "quote-preview-command.v1", recipient: "smith@jobguard-v2.invalid" });
  await save(0, layout("room_total"));
  await assert.rejects(preview(), { message: "QUOTE_ROOM_PRICE_IN_WORDING" });
  // Itemised, every row shows its own price, so the same words may be previewed.
  await save(1, layout("itemised"));
  assert.ok((await preview()).document.lines.some(line => line.description === "fit new ones for 2400"));
});
test("second desktop review P2-8: an exclusion with 500-character words and a 200-character reason previews and prints in full", async () => {
  const { context, jobId, ids, lines, save, preview } = await sqeQuote();
  lines[3].description = "Replace the kitchen shelves ".repeat(20).slice(0, 500).trim().padEnd(500, "s");
  lines[3].exclusionReason = "Customer is keeping the shelves ".repeat(8).slice(0, 200).trim().padEnd(200, "k");
  await save(0, sqeLayout()(ids));
  const { view, document } = await preview();
  // Desktop review 7322681004 D-1 (with C6's splitter): the 702 characters come as entries that each fit a PDF row.
  assert.equal(document.exclusions.join(" "), `${lines[3].description}: ${lines[3].exclusionReason}`);
  assert.ok(document.exclusions.length > 1 && document.exclusions.every(entry => entry.length <= 84));
  const { pdf } = await new QuoteDeliveryRepository(runtime).pdf(context, jobId, view.documentId);
  assert.match(new TextDecoder().decode(pdf), /\(EXCLUSIONS\) Tj/u);
});
test("desktop review 7322681004 D-1: an exclusion with a 300-character unbroken word is cut into PDF rows, none past the width", async () => {
  const { lines, ids, save, preview } = await sqeQuote();
  lines[3].description = "SKU".padEnd(300, "X");
  lines[3].exclusionReason = "Customer supplies it";
  await save(0, sqeLayout()(ids));
  const { document } = await preview();
  assert.ok(document.exclusions.every(entry => entry.length <= 84));
  assert.equal(document.exclusions.join("").replace(/\s+/gu, ""), `${lines[3].description}:${lines[3].exclusionReason}`.replace(/\s+/gu, ""));
});
test("third desktop review P2-7: an unissued preview made before V2 exclusions is not reused for the same revision", async () => {
  const { app, jobId, ids, save, preview } = await sqeQuote();
  await save(0, sqeLayout()(ids));
  const first = await preview();
  const { pdfLayout: _layout, ...frozen } = first.document;
  const legacy = { ...frozen, exclusions: ["Replace shelves — not in this practice quote"] };
  const hash = createHash("sha256").update(renderQuotePdf(quoteDocumentV1.parse(legacy))).digest("hex");
  // Set-up only: the preview as an older build froze it, written with triggers off (stored previews are immutable).
  const setup = await admin.connect();
  try {
    await setup.query("BEGIN");
    await setup.query("SET LOCAL session_replication_role = replica");
    await setup.query("UPDATE app.quote_document_version SET snapshot=$2, content_hash=$3 WHERE id=$1", [first.view.documentId, JSON.stringify(legacy), hash]);
    await setup.query("COMMIT");
  } catch (error) { await setup.query("ROLLBACK"); throw error; } finally { setup.release(); }
  // Fourth desktop review P2-6: a tab still holding the old preview cannot send it first.
  await assert.rejects(app.quote.issue(jobId, { version: "quote-send-command.v1", commandId: randomUUID(), documentId: first.view.documentId,
    contentHash: hash, recipient: "rooms@jobguard-v2.invalid" }), { message: "QUOTE_CHANGED" });
  const again = await preview();
  assert.notEqual(again.view.documentId, first.view.documentId);
  assert.equal(again.document.pdfLayout, 2, "a new preview is frozen with the wrapping layout");
  assert.deepEqual(again.document.exclusions, ["Replace the kitchen shelves: Customer is keeping the shelves"]);
});
test("SQ-E done when: the customer's quote is laid out by room, the bathroom as one figure, and reopening keeps it", async () => {
  const { app, context, jobId: roomsJob, ids, save, preview } = await sqeQuote();
  const layout = sqeLayout()(ids);
  const saved = await save(0, layout);
  assert.deepEqual(saved.revisions.at(-1).sections, layout);
  assert.equal(saved.roomLayout, true);
  const { view, document } = await preview();
  assert.deepEqual(document.sections, layout);
  const { pdf, hash } = await new QuoteDeliveryRepository(runtime).pdf(context, roomsJob, view.documentId);
  const text = new TextDecoder().decode(pdf);
  assert.equal(hash, view.contentHash);
  assert.deepEqual([...text.matchAll(/\(ROOM: ([^)]+)\) Tj/gu)].map(m => m[1]), ["Bathroom", "Kitchen", "Hallway"]);
  const bathroom = document.lines.filter(line => layout[0].scopeItemIds.includes(line.scopeItemId));
  assert.equal(bathroom.reduce((sum, line) => sum + line.netPence, 0), 130000);
  assert.match(text, /\(Room total GBP 1300\.00\) Tj/u);
  assert.doesNotMatch(text, /Strip out the bathroom \| 1 job \| GBP/u);
  assert.match(text, /Fit the kitchen worktop \| 1 job \| GBP 450\.00/u);
  assert.match(text, /\(TOTAL GBP 2604\.00\) Tj/u, "the total is unchanged by the layout");
  assert.equal(document.totalPence, 260400);
  assert.ok(!layout.flatMap(room => room.scopeItemIds).includes(ids[3]));
  assert.deepEqual(document.exclusions, ["Replace the kitchen shelves: Customer is keeping the shelves"]); // #1132 review: the saved revision's own exclusion, not a fixed line
  const reopened = await app.quote.get(roomsJob);
  assert.deepEqual(reopened.revisions.at(-1).sections, layout);
  // The customer's page reads this frozen snapshot.
  assert.deepEqual((await sqeSnapshot(view.documentId)).snapshot.sections, layout);
});

test("SQ-E: a new layout is a new document version, and the layout must match the stored rooms", async () => {
  const { context, jobId: roomsJob, ids, save, preview } = await sqeQuote();
  await save(0, sqeLayout()(ids));
  const first = await preview();
  const changed = await save(1, sqeLayout("itemised")(ids));
  const revisionId = changed.draft.currentRevisionId;
  const documents = new QuoteDocumentRepository(runtime);
  const supplied = { ...first.document, quoteRevisionId: revisionId, sections: sqeLayout("itemised")(ids) };
  delete supplied.cancellationKit;
  const create = (document, documentId = randomUUID()) => documents.create(context, { jobId: roomsJob, documentId,
    quoteRevisionId: revisionId, objectVersionId: randomUUID(), document });
  await assert.rejects(create(supplied), { message: "QUOTE_DOCUMENT_VERSION_CONFLICT" });
  const next = { ...supplied, documentVersion: first.document.documentVersion + 1 };
  await assert.rejects(create({ ...next, sections: sqeLayout()(ids) }), { message: "QUOTE_LAYOUT_MISMATCH" });
  const { sections, ...withoutRooms } = next;
  await assert.rejects(create(withoutRooms), { message: "QUOTE_LAYOUT_MISMATCH" });
  // #1132 review: swapped line nets (the header total unchanged) or a changed quantity never freeze into a document.
  const [a, b, ...rest] = next.lines;
  assert.notEqual(a.netPence, b.netPence);
  await assert.rejects(create({ ...next, lines: [{ ...a, netPence: b.netPence }, { ...b, netPence: a.netPence }, ...rest] }), { message: "QUOTE_LINES_OMITTED_OR_CHANGED" });
  await assert.rejects(create({ ...next, lines: [{ ...a, quantity: "2" }, b, ...rest] }), { message: "QUOTE_LINES_OMITTED_OR_CHANGED" });
  const created = await create(next);
  assert.notEqual(created.content_hash, first.view.contentHash);
  assert.deepEqual((await sqeSnapshot(created.id)).snapshot.sections, sections);
});

test("SQ-E: a quote saved without rooms makes a document without sections, as before", async () => {
  const { app, jobId: plainJob, save, preview } = await sqeQuote();
  const saved = await save(0);
  assert.equal(saved.revisions.at(-1).sections, undefined);
  const { view, document } = await preview();
  assert.equal("sections" in document, false);
  const stored = await sqeSnapshot(view.documentId);
  assert.equal("sections" in stored.snapshot, false);
  assert.equal(stored.content_hash, createHash("sha256").update(renderQuotePdf(quoteDocumentV1.parse(stored.snapshot))).digest("hex"));
  assert.equal((await admin.query("SELECT count(*)::int n FROM app.v2_quote_section WHERE job_id=$1", [plainJob])).rows[0].n, 0);
  await assert.rejects(app.quote.save(plainJob, { contractVersion: "quote_draft_command_v1", draftId: saved.draft.id, expectedRevision: 1,
    currency: M1_QUOTE_POLICY.currency, taxPolicyVersion: M1_QUOTE_POLICY.taxPolicyVersion, lines: saved.revisions.at(-1).lines,
    sections: [{ name: "Bathroom", mode: "itemised", scopeItemIds: [saved.revisions.at(-1).lines[0].scopeItemId] }] }),
  { code: "INVALID_QUOTE" }, "a layout that leaves an included line out of every room is refused");
});

test("SQ-E: room rows are locked to their own firm, immutable, and refuse an excluded line", async () => {
  const { context, jobId: roomsJob, ids, save } = await sqeQuote();
  const saved = await save(0, sqeLayout()(ids));
  const revisionId = saved.draft.currentRevisionId;
  const { rows: [{ forced }] } = await admin.query(`SELECT relrowsecurity AND relforcerowsecurity AS forced FROM pg_class WHERE oid='app.v2_quote_section'::regclass`);
  assert.equal(forced, true);
  const { realContext, sessionId } = await signIn("second-builder");
  const { context: secondPractice } = await authenticatePracticeSession(runtime, sessionId);
  for (const scope of [realContext, secondPractice]) await withTenant(runtime, scope, async db => {
    assert.equal((await db.$client.query("SELECT 1 FROM app.v2_quote_section WHERE job_id=$1", [roomsJob])).rowCount, 0);
  });
  await withTenant(runtime, context, async db => {
    assert.equal((await db.$client.query("SELECT 1 FROM app.v2_quote_section WHERE job_id=$1", [roomsJob])).rowCount, 5);
  });
  const attempt = sql => withTenant(runtime, context, db => db.$client.query(sql, [revisionId]));
  await assert.rejects(attempt("UPDATE app.v2_quote_section SET display_mode='itemised' WHERE quote_revision_id=$1"), { code: "42501" });
  await assert.rejects(attempt("DELETE FROM app.v2_quote_section WHERE quote_revision_id=$1"), { code: "42501" });
  await assert.rejects(admin.query("UPDATE app.v2_quote_section SET display_mode='itemised' WHERE quote_revision_id=$1", [revisionId]));
  const insert = (scopeItemId, name, order, mode) => withTenant(runtime, context, db => db.$client.query(
    "INSERT INTO app.v2_quote_section(tenant_id,job_id,quote_revision_id,scope_item_id,room_name,room_order,display_mode) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [context.tenantId, roomsJob, revisionId, scopeItemId, name, order, mode]));
  await assert.rejects(insert(ids[3], "Kitchen", 2, "itemised"), { message: "V2_QUOTE_SECTION_LINE_EXCLUDED" });
});

test("SQ-E: the room trigger refuses one room with two places or two modes in a revision", async () => {
  const { context, jobId: roomsJob, ids, save } = await sqeQuote();
  await save(0);
  const saved = await save(1);
  const revisionId = saved.draft.currentRevisionId;
  const values = [context.tenantId, roomsJob, revisionId];
  const sql = "INSERT INTO app.v2_quote_section(tenant_id,job_id,quote_revision_id,scope_item_id,room_name,room_order,display_mode) VALUES ($1,$2,$3,$4,$5,$6,$7)";
  const insert = (scopeItemId, name, order, mode) => withTenant(runtime, context, db => db.$client.query(sql, [...values, scopeItemId, name, order, mode]));
  // Set-up only: one existing room row, written with triggers off (the seal below would refuse it, as it should).
  const setup = await admin.connect();
  try {
    await setup.query("BEGIN");
    await setup.query("SET LOCAL session_replication_role = replica");
    await setup.query(sql, [...values, ids[0], "Bathroom", 1, "room_total"]);
    await setup.query("COMMIT");
  } catch (error) { await setup.query("ROLLBACK"); throw error; } finally { setup.release(); }
  await assert.rejects(insert(ids[1], "Bathroom", 1, "itemised"), { message: "V2_QUOTE_SECTION_ROOM_INCONSISTENT" });
  await assert.rejects(insert(ids[1], "Bathroom", 2, "room_total"), { message: "V2_QUOTE_SECTION_ROOM_INCONSISTENT" });
  await assert.rejects(insert(ids[2], "Kitchen", 1, "itemised"), { message: "V2_QUOTE_SECTION_ROOM_INCONSISTENT" });
  // Consistent rows are still refused: the revision was committed earlier, so its layout is sealed.
  await assert.rejects(insert(ids[1], "Bathroom", 1, "room_total"), { message: "V2_QUOTE_SECTION_SEALED" });
  await assert.rejects(insert(ids[2], "Kitchen", 2, "itemised"), { message: "V2_QUOTE_SECTION_SEALED" });
});

test("SQ-E: a saved revision never gains rooms later, plain or laid out, before or after a preview (#1132)", async () => {
  const { context, jobId: roomsJob, ids, save, preview } = await sqeQuote();
  const plain = await save(0);
  const plainRevision = plain.draft.currentRevisionId;
  const sql = "INSERT INTO app.v2_quote_section(tenant_id,job_id,quote_revision_id,scope_item_id,room_name,room_order,display_mode) VALUES ($1,$2,$3,$4,$5,$6,$7)";
  const insert = (revisionId, scopeItemId) => withTenant(runtime, context, db => db.$client.query(sql,
    [context.tenantId, roomsJob, revisionId, scopeItemId, "Bathroom", 1, "room_total"]));
  await assert.rejects(insert(plainRevision, ids[0]), { message: "V2_QUOTE_SECTION_SEALED" });
  const { document } = await preview();
  assert.equal("sections" in document, false);
  await assert.rejects(insert(plainRevision, ids[0]), { message: "V2_QUOTE_SECTION_SEALED" });
  const laid = await save(1, sqeLayout()(ids));
  assert.deepEqual(laid.revisions.at(-1).sections, sqeLayout()(ids), "rooms saved with their own revision still work");
  assert.equal((await admin.query("SELECT count(*)::int n FROM app.v2_quote_section WHERE quote_revision_id=$1", [plainRevision])).rows[0].n, 0);
});

test("SQ-E: a preview names the saved revision it shows, and an older or unloaded one is refused (#1132)", async () => {
  const { app, jobId: roomsJob, ids, save } = await sqeQuote();
  await save(0, sqeLayout()(ids));
  await save(1, sqeLayout("itemised")(ids));
  const ask = expectedRevision => app.quote.preview(roomsJob, { version: "quote-preview-command.v1", recipient: "rooms@jobguard-v2.invalid", expectedRevision });
  for (const stale of [0, 1]) await assert.rejects(ask(stale), { message: "QUOTE_CHANGED" });
  const { document } = await ask(2);
  assert.deepEqual(document.sections, sqeLayout("itemised")(ids));
});

const asAdminWithoutTriggers = async (sql, values) => {
  // Set-up only: stands in for rows written under the rules before #1132 (immutable tables, so triggers are off).
  const setup = await admin.connect();
  try {
    await setup.query("BEGIN");
    await setup.query("SET LOCAL session_replication_role = replica");
    await setup.query(sql, values);
    await setup.query("COMMIT");
  } catch (error) { await setup.query("ROLLBACK"); throw error; } finally { setup.release(); }
};

test("#1132 review: a rate past 32 bits saves and reopens", async () => {
  const { app, jobId, lines, save } = await sqeQuote();
  lines[0].unitRatePence = 2_147_483_648;
  await save(0);
  const reopened = await app.quote.get(jobId);
  assert.equal(reopened.revisions.at(-1).lines.find(line => line.scopeItemId === lines[0].scopeItemId).unitRatePence, 2_147_483_648);
});

test("#1132 review: a 0 quantity saved under older rules is never previewed or sent", async () => {
  const { jobId, lines, save, preview, app } = await sqeQuote();
  const saved = await save(0);
  const { view: { documentId, contentHash } } = await preview();
  // An older preview that froze a 0 quantity cannot be sent.
  await asAdminWithoutTriggers("UPDATE app.quote_document_version SET snapshot=jsonb_set(snapshot,'{lines,0,quantity}','\"0\"') WHERE id=$1", [documentId]);
  await assert.rejects(app.quote.issue(jobId, { version: "quote-send-command.v1", commandId: randomUUID(), documentId, contentHash,
    recipient: "rooms@jobguard-v2.invalid" }), { message: "QUOTE_NOT_ISSUABLE" });
  // An older draft marked issuable with a 0 quantity cannot be previewed again.
  await asAdminWithoutTriggers("UPDATE app.quote_line SET quantity_decimal='0' WHERE quote_revision_id=$1 AND scope_item_id=$2", [saved.revisions.at(-1).id, lines[0].scopeItemId]);
  await assert.rejects(preview(), { message: "QUOTE_NOT_ISSUABLE" });
});

test("#1132 review: a tab holding an older preview cannot send it once the draft has moved on, and a committed send still replays", async () => {
  const email = "customer@jobguard-v2.invalid";
  const { jobId, lines, save, preview, app } = await sqeQuote("builder", email);
  const send = (view, commandId = randomUUID()) => app.quote.issue(jobId, { version: "quote-send-command.v1", commandId, documentId: view.documentId,
    contentHash: view.contentHash, recipient: email });
  await save(0);
  const { view: first } = await preview();
  lines[0].unitRatePence += 100;
  await save(1);
  await assert.rejects(send(first), { message: "QUOTE_CHANGED" });
  const { view: second } = await preview();
  const commandId = randomUUID();
  const sent = await send(second, commandId);
  lines[0].unitRatePence += 100;
  await save(2);
  assert.deepEqual(await send(second, commandId), sent);
});

test("#1132 review: a send that committed before the 0-quantity rule still replays", async () => {
  const email = "customer@jobguard-v2.invalid";
  const { jobId, save, preview, app } = await sqeQuote("builder", email);
  await save(0);
  const { view } = await preview();
  const command = { version: "quote-send-command.v1", commandId: randomUUID(), documentId: view.documentId, contentHash: view.contentHash, recipient: email };
  const sent = await app.quote.issue(jobId, command);
  await asAdminWithoutTriggers("UPDATE app.quote_document_version SET snapshot=jsonb_set(snapshot,'{lines,0,quantity}','\"0\"') WHERE id=$1", [view.documentId]);
  assert.deepEqual(await app.quote.issue(jobId, command), sent);
});

test("SQ-E: the room layout migration is safe to run twice", async () => {
  const shape = async () => (await admin.query(`SELECT
    (SELECT count(*)::int FROM pg_policy WHERE polrelid='app.v2_quote_section'::regclass) AS policies,
    (SELECT count(*)::int FROM pg_trigger WHERE tgrelid='app.v2_quote_section'::regclass AND NOT tgisinternal) AS triggers,
    (SELECT count(*)::int FROM app.v2_quote_section) AS rows,
    (SELECT string_agg(privilege_type, ',' ORDER BY privilege_type) FROM information_schema.role_table_grants
      WHERE table_schema='app' AND table_name='v2_quote_section' AND grantee='jobguard_runtime') AS grants`)).rows[0];
  const before = await shape();
  assert.deepEqual({ policies: before.policies, triggers: before.triggers, grants: before.grants }, { policies: 2, triggers: 2, grants: "INSERT,SELECT" });
  await admin.query(readFileSync(new URL("../../packages/db/migrations/2113_v2_quote_section.sql", import.meta.url), "utf8"));
  assert.deepEqual(await shape(), before);
});
test("D4: a trades.v1 brief keeps the plan's stage order and its approved extras' own task keys", async () => {
  const { jobId: liveJob, sessionId, lines } = await pxLiveJob(["Plumbing", "Plumbing", "Tiling"],
    ["Move the basin waste", "Fit the new bath", "Tile the bath panel"]);
  const [, , tiling] = lines.map(line => line.scopeItemId);
  const { workPlan, variation, crewBriefs } = createWorkspaceApplication({ pool: runtime, sessionId });
  const vary = (action, fields) => variation.command(liveJob, { version: "variation-command.v1", action, ...fields });
  const proposalId = randomUUID();
  const extraItem = randomUUID();
  const proposed = await vary("propose", { proposalId, scopeItemId: extraItem, existingScopeItemId: null,
    lineageParentScopeItemId: tiling, description: "Tile the window reveal", captureText: "Customer asks about the reveal",
    price: { quantity: "1", unit: "item", unitRatePence: 9000, direction: "addition" } });
  await vary("approve", { variationId: proposalId, revisionId: proposed.variations.find(item => item.id === proposalId).currentRevisionId,
    approvalId: randomUUID(), attestation: "Builder-recorded practice acceptance — not an authenticated customer signature" });
  const plan = await workPlan.read(liveJob, planQuery);
  assert.equal(plan.templateKey, "trades.v1");
  const planned = trade => plan.tasks.filter(task => task.trade === trade).map(task => [task.key, task.scopeItemId]);
  assert.deepEqual(planned("plumber").map(([key]) => key),
    ["plumbing-first-fix", "plumbing-first-fix", "plumbing-second-fix", "plumbing-second-fix"], "both first fixes come first");
  assert.ok(planned("tiler").some(([key, scopeItemId]) => key === "tiling-tile" && scopeItemId === extraItem));
  for (const trade of ["plumber", "tiler"]) {
    const brief = await crewBriefs.generate(liveJob, { version: "v2-crew-brief-command.v1", commandId: randomUUID(), trade,
      expectedVersion: 0, accessWindow: "Any weekday", photoIds: [] });
    assert.deepEqual(brief.content.tasks.map(task => [task.taskKey, task.scopeItemId]), planned(trade), `${trade} brief follows the plan`);
  }
});

// Q89 desktop Codex P2 on 2de43dd: a legacy v1 import (no job_import_v3 row) is owned only through 2106's other
// branch: the imported job's frozen parties equal one of the firm's own jobs' parties, plus a succeeded adopt receipt
// naming both jobs. Written as admin with triggers off, as flJobFixture does, because main's import definer refuses here.
async function flJobV1Fixture(fault = "none") {
  const { draftJob: sourceJob, sessionId } = await draftForPlan();
  const { draftJob: importedJob } = await draftForPlan();
  const app = createWorkspaceApplication({ pool: runtime, sessionId });
  const partyView = await app.parties.view({ sessionId }, sourceJob);
  await app.parties.command({ sessionId }, sourceJob, {
    version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(),
    expectedJobRevision: partyView.jobRevision, expectedBindingId: null,
    customer: { version: "customer.v1", type: "person", name: "Fictional V1 Import Customer",
      email: "v1-import@jobguard-v2.invalid", phone: "+447700900043" }, customerRef: null,
    site: { version: "site.v1", addressLines: ["7 Imaginary Row"], town: "Sampleford", postcode: "ZY1 0AB" },
    savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
    payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
  });
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const { rows: [origin] } = await client.query(`SELECT b.* FROM app.job_party_current c
      JOIN app.job_party_binding b ON (b.tenant_id, b.job_id, b.id) = (c.tenant_id, c.job_id, c.binding_id) WHERE c.job_id = $1`, [sourceJob]);
    assert.ok(origin, "the source job has saved parties");
    await client.query(`UPDATE app.job SET provenance = 'imported', practice_session_digest = NULL, practice_scenario = NULL
      WHERE id = $1`, [importedJob]);
    const binding = randomUUID();
    await client.query(`INSERT INTO app.job_party_binding (tenant_id, id, job_id, revision, customer_id, customer_revision_id,
      paying_party_id, paying_party_revision_id, site_id, site_revision_id, provenance)
      VALUES ($1, $2, $3, 1000, $4, $5, $6, $7, $8, $9, 'work_order_import')`, [DEMO_TENANT_ID, binding, importedJob,
      origin.customer_id, origin.customer_revision_id, origin.paying_party_id, origin.paying_party_revision_id, origin.site_id,
      fault === "parties" ? randomUUID() : origin.site_revision_id]);
    await client.query(`INSERT INTO app.imported_job_baseline (id, tenant_id, job_id, provenance, lineage_strength, baseline_hash,
      baseline_description, accepted_value_source, accepted_net_value_pence, currency, recovery_cap_pence, fee_policy_version,
      import_terms_version, attested_by_membership_id, attested_at, party_binding_id)
      VALUES ($1, $2, $3, 'imported', 'builder_attested_weaker', $4, 'Fictional v1 import', 'builder_attestation', 0, 'GBP',
        app.reference_recovery_cap(0), 'reference_fee_policy_v1', 'synthetic_import_terms_candidate.v1', $5, now(), $6)`,
    [randomUUID(), DEMO_TENANT_ID, importedJob, "d".repeat(64),
      (await client.query("SELECT id FROM app.membership WHERE tenant_id = $1 LIMIT 1", [DEMO_TENANT_ID])).rows[0].id, binding]);
    if (fault !== "no receipt") {
      const failed = fault === "unfinished receipt";
      await client.query(`INSERT INTO app.command_receipt (command_id, tenant_id, command_type, semantic_key, request_hash, status,
        result, actor_membership_id, completed_at) SELECT $1, $2, 'job.adopt_in_flight', $3, $4, $5, $6, id, $7
        FROM app.membership WHERE tenant_id = $2 LIMIT 1`, [randomUUID(), DEMO_TENANT_ID, `import:${importedJob}`, "c".repeat(64),
        failed ? "processing" : "succeeded", failed ? null : { jobId: importedJob, sourceJobId: sourceJob }, failed ? null : new Date()]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  assert.equal((await admin.query("SELECT 1 FROM app.job_import_v3 WHERE job_id = $1", [importedJob])).rowCount, 0, "a v1 import");
  return { sourceJob, importedJob, sessionId };
}

test("Q89 V2-FL-JOB: a valid v1 import is its owner's only; mismatched parties or a missing or unfinished receipt hide it from everyone", async () => {
  const outsider = await signIn("second-builder");
  const { context: other } = await authenticatePracticeSession(runtime, outsider.sessionId);
  const sees = async (scope, job) => (await withTenant(runtime, scope, db =>
    db.$client.query("SELECT 1 FROM app.job WHERE id = $1", [job]))).rowCount === 1;
  // Desktop P1 on aee9200f: the v1 baseline (description, accepted value) follows the job's visibility too.
  const baselines = async (scope, job) => (await withTenant(runtime, scope, db =>
    db.$client.query("SELECT count(*)::int AS n FROM app.imported_job_baseline WHERE job_id = $1", [job]))).rows[0].n;
  // Desktop P1 on db6a7cf6: so does the v1 import receipt (the job id and accepted value).
  const receipts = async (scope, job) => (await withTenant(runtime, scope, db =>
    db.$client.query("SELECT count(*)::int AS n FROM app.command_receipt WHERE semantic_key = $1", [`import:${job}`]))).rows[0].n;
  const results = {};
  for (const fault of ["none", "parties", "no receipt", "unfinished receipt"]) {
    const { sourceJob, importedJob, sessionId } = await flJobV1Fixture(fault);
    const { context: owner } = await authenticatePracticeSession(runtime, sessionId);
    assert.equal(await sees(owner, sourceJob), true, "the owner still sees its own source job");
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.imported_job_baseline WHERE job_id = $1",
      [importedJob])).rows[0].n, 1, "the v1 fixture has its baseline row");
    results[fault] = { owner: await sees(owner, importedJob), other: await sees(other, importedJob),
      ownerBaseline: await baselines(owner, importedJob), otherBaseline: await baselines(other, importedJob),
      ownerReceipt: await receipts(owner, importedJob), otherReceipt: await receipts(other, importedJob) };
  }
  assert.deepEqual(results, {
    none: { owner: true, other: false, ownerBaseline: 1, otherBaseline: 0, ownerReceipt: 1, otherReceipt: 0 },
    parties: { owner: false, other: false, ownerBaseline: 0, otherBaseline: 0, ownerReceipt: 0, otherReceipt: 0 },
    "no receipt": { owner: false, other: false, ownerBaseline: 0, otherBaseline: 0, ownerReceipt: 0, otherReceipt: 0 },
    "unfinished receipt": { owner: false, other: false, ownerBaseline: 0, otherBaseline: 0, ownerReceipt: 0, otherReceipt: 0 },
  });
});

// Q96 V2-FL-ROOT (on 2106): the root lock proved table by table. Every direct table locked through app.job that
// holds a row on any job gets a real row on firm A's imported job, copied as admin from another job's row with
// fresh key identities. The owner reads every such row; a second practice firm reads none of them.
// A Q96 copy keeps the source row's relations (desktop P2 on aee9200f). Every uuid gets one mapping for the whole
// test (md5 of old value and salt), so ids that were equal stay equal, within a row (a check such as quote_id =
// item_id) and across rows; the job id becomes the imported job's. A uuid that is a foreign key into a table outside
// the job (a membership, a firm setting) keeps its value. Before a row is written, each job-bound parent it names is
// copied too, from the source row it named, so the copy's keys reach real parent rows on the imported job; the
// copy is then checked against every key, since foreign-key triggers are off for it. Keyed text changes only if
// the first insert collides on it.
const q96Uuid = (value, salt) => {
  const hex = createHash("md5").update(`${value}${salt}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

// A source row whose job-bound parent is missing (a test fixture written with foreign-key triggers off, such as
// AUTH-1's final-account lock naming a revision that was never written) can't be copied with its parent. Q96 copies,
// and counts as held, only complete rows (alias r).
const q96Complete = (table, keysOf, jobBound) => (keysOf[table] ?? []).filter(({ parent }) => jobBound.has(parent))
  .map(({ parent, pairs }) => ` AND (${pairs.map(([child]) => `r."${child}" IS NULL`).join(" OR ")} OR EXISTS (SELECT FROM ${parent} p
    WHERE ${pairs.map(([child, key]) => `p."${key}" = r."${child}"`).join(" AND ")}))`).join("");

function q96Copier(client, jobId, salt, keysOf, jobBound, prefer) {
  const shapes = new Map();
  const shape = async table => {
    if (!shapes.has(table)) {
      const { rows: columns } = await client.query(`SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
          EXISTS (SELECT FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisunique AND a.attnum = ANY(i.indkey)) AS keyed
        FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' AND a.attidentity <> 'a'`, [table]);
      const keys = keysOf[table] ?? [];
      const outside = new Set(keys.filter(({ parent }) => !jobBound.has(parent)).flatMap(({ pairs }) => pairs.map(([child]) => child)));
      const mapped = new Set(columns.filter(c => c.type === "uuid" && !["tenant_id", "job_id"].includes(c.name) && !outside.has(c.name))
        .map(c => c.name));
      shapes.set(table, { columns, keys, mapped });
    }
    return shapes.get(table);
  };
  const camel = name => name.replace(/_([a-z])/gu, (_, letter) => letter.toUpperCase());
  // A parent the imported job can hold only once (its quote draft) can't be copied again; the copy then points at
  // the job's own row, and every later reference to the same source id follows it.
  const alias = new Map();
  // A keyed value a collision renamed ("<hash>-q96"), by table, column and source value, so a child row's key names
  // the parent's copy as written.
  const renamed = new Map();
  const valueOf = (mapped, name, value) => name === "job_id" ? jobId : value != null && alias.has(value) ? alias.get(value)
    : value != null && mapped.has(name) ? q96Uuid(value, salt) : value;
  // Each source row is copied once: a later reference gets the first attempt's outcome (a failure stays a failure),
  // and a reference back to a row still being copied (a cycle, or a row naming itself) is left to that copy.
  const copied = new Map();
  const copy = async (table, where, params) => {
    const { rows: [source] } = await client.query(`SELECT to_jsonb(r) AS row FROM ${table} r WHERE ${where}
      ORDER BY r.job_id::text = $${params.length + 1} DESC, r.job_id, r.ctid LIMIT 1`, [...params, prefer ?? ""]);
    if (!source) return `no ${table} row where ${where}`;
    const identity = `${table} ${JSON.stringify(source.row)}`;
    if (copied.has(identity)) return copied.get(identity) ?? 1;
    copied.set(identity, undefined);
    const result = await write(table, source.row);
    copied.set(identity, result);
    return result;
  };
  const write = async (table, old) => {
    const { columns, keys, mapped } = await shape(table);
    // A row's own table can be its parent too (a revision naming the revision before it).
    // A key column takes the value its job-bound parent's copy has: a uuid the parent keeps (it names a table outside
    // the job there, as evidence_object.object_version_id does) is kept in the child too, not renamed.
    const via = new Map();
    for (const { parent, pairs } of keys) {
      if (!jobBound.has(parent) || pairs.some(([child]) => old[child] == null)) continue;
      const parentShape = await shape(parent);
      for (const [child, key] of pairs) if (!via.has(child)) via.set(child, [parentShape.mapped, key, parent]);
      const target = pairs.map(([child, key]) => [key, valueOf(parentShape.mapped, key, old[child])]);
      // Keys are compared in to_jsonb's text form, the form the source row was read in: a timestamptz key's ::text
      // ("2026-12-06 12:00:00+00") never equals its JSON form ("2026-12-06T12:00:00+00:00").
      const { rowCount } = await client.query(`SELECT 1 FROM ${parent} p WHERE ${target.map(([key], i) => `to_jsonb(p."${key}") #>> '{}' = $${i + 1}`).join(" AND ")}`,
        target.map(([, value]) => String(value)));
      if (rowCount) continue;
      const result = await copy(parent, pairs.map(([, key], i) => `to_jsonb(r."${key}") #>> '{}' = $${i + 1}`).join(" AND "),
        pairs.map(([child]) => String(old[child])));
      if (result === 1) continue;
      const own = pairs.filter(([child]) => !["tenant_id", "job_id"].includes(child));
      const { rows: [existing] } = String(result).startsWith("23505") && own.length
        ? await client.query(`SELECT ${own.map(([, key]) => `p."${key}"::text AS "${key}"`).join(", ")} FROM ${parent} p
          WHERE p.job_id = $1 ORDER BY p.ctid LIMIT 1`, [jobId]) : { rows: [] };
      if (!existing) return `${parent} for ${table}: ${result}`;
      for (const [child, key] of own) alias.set(old[child], existing[key]);
    }
    const row = {};
    for (const { name, type } of columns) {
      let value = valueOf(mapped, name, old[name]);
      if (via.has(name)) {
        const [parentMapped, key, parent] = via.get(name);
        const parentValue = valueOf(parentMapped, key, old[name]);
        value = renamed.get(`${parent}.${key}=${parentValue}`) ?? parentValue;
        // Passed on, so this row's own children follow a rename made further up the chain.
        const own = valueOf(mapped, name, old[name]);
        if (value !== own) renamed.set(`${table}.${name}=${own}`, value);
      }
      if (type === "jsonb" && value && typeof value === "object" && !Array.isArray(value)) {
        value = { ...value };
        if ("jobId" in value) value.jobId = jobId;
        for (const id of mapped) if (camel(id) in value && old[id] != null) value[camel(id)] = valueOf(mapped, id, old[id]);
      }
      row[name] = value;
    }
    const list = columns.map(c => `"${c.name}"`).join(", ");
    const insert = async values => {
      await client.query("SAVEPOINT q96_copy");
      try {
        const { rowCount } = await client.query(`INSERT INTO ${table} (${list}) SELECT ${list}
          FROM jsonb_populate_record(NULL::${table}, $1::jsonb)`, [JSON.stringify(values)]);
        await client.query("RELEASE SAVEPOINT q96_copy");
        return rowCount;
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT q96_copy");
        return error;
      }
    };
    let result = await insert(row);
    // A content digest (sha256) is never renamed: checks tie it to the row's bytes (job_source_original), and a child
    // that follows the parent's rename would then fail them. The keys holding it also hold a mapped id.
    const text = columns.filter(c => c.keyed && (c.type === "text" || c.type.startsWith("character")) && row[c.name] != null
      && c.name !== "sha256");
    // On a collision, keyed text is suffixed and a keyed uuid kept for a table outside the job (an authorization)
    // is given a fresh value too; that reference isn't job-bound, so no lock depends on it.
    const outsideKeyed = columns.filter(c => c.keyed && c.type === "uuid" && !mapped.has(c.name)
      && !["tenant_id", "job_id"].includes(c.name) && row[c.name] != null);
    if (result?.code === "23505" && (text.length || outsideKeyed.length)) {
      const suffixed = { ...row };
      for (const { name } of outsideKeyed) suffixed[name] = q96Uuid(row[name], salt);
      for (const { name, type } of text) {
        const max = Number(type.match(/\((\d+)\)/u)?.[1] ?? 0);
        // A keyed hex digest (a reply link's token hash) gets a fresh digest of the same length, so its format
        // check still holds; other keyed text is suffixed.
        const hex = /^[0-9a-f]+$/u.test(String(row[name])) && String(row[name]).length <= 64;
        suffixed[name] = hex ? createHash("sha256").update(`${row[name]}${salt}`).digest("hex").slice(0, String(row[name]).length)
          : `${max ? String(row[name]).slice(0, max - 4) : row[name]}-q96`;
      }
      result = await insert(suffixed);
      if (typeof result === "number") for (const { name } of [...outsideKeyed, ...text])
        renamed.set(`${table}.${name}=${row[name]}`, suffixed[name]);
    }
    return typeof result === "number" ? result : `${result.code} ${result.message}`;
  };
  // A row written while a parent it names was still being copied (a quote draft and its current revision name each
  // other) took that parent's mapped id; when the parent then fell back to the job's own row, the row is repointed.
  const settle = async () => {
    const uuidText = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
    // Only a uuid key is mapped; a keyed text value (a hash) that fell back keeps its own column.
    for (const [old, target] of alias) if (uuidText.test(String(old)) && uuidText.test(String(target)))
      for (const [table, { mapped }] of shapes) for (const name of mapped) {
      // A copied quote revision repointed onto the job's own draft can repeat a revision number that draft already
      // has (quote_revision's (tenant_id, quote_draft_id, revision) key). Those rows move one at a time, each taking
      // the draft's next free number, so the result doesn't depend on which source jobs the random ids picked.
      if (table === "app.quote_revision" && name === "quote_draft_id") {
        const { rows } = await client.query(`SELECT ctid::text AS at FROM app.quote_revision WHERE job_id = $1 AND quote_draft_id = $2
          ORDER BY revision`, [jobId, q96Uuid(old, salt)]);
        for (const { at } of rows) await client.query(`UPDATE app.quote_revision r SET quote_draft_id = $1,
            revision = CASE WHEN EXISTS (SELECT FROM app.quote_revision x WHERE x.tenant_id = r.tenant_id
              AND x.quote_draft_id = $1 AND x.revision = r.revision) THEN (SELECT max(x.revision) + 1 FROM app.quote_revision x
              WHERE x.tenant_id = r.tenant_id AND x.quote_draft_id = $1) ELSE r.revision END
          WHERE r.ctid = $2::tid`, [target, at]);
        continue;
      }
      // A chase log's item id is its quote or invoice id (a check constraint), so the three move together, whichever
      // of them is reached first.
      await client.query(`UPDATE ${table} SET ${table === "app.v2_chase_log" && ["quote_id", "invoice_id", "item_id"].includes(name)
        ? "item_id = $1, quote_id = CASE WHEN kind = 'quote' THEN $1::uuid END, invoice_id = CASE WHEN kind = 'invoice' THEN $1::uuid END"
        : `"${name}" = $1`} WHERE job_id = $2 AND "${name}" = $3`, [target, jobId, q96Uuid(old, salt)]);
    }
  };
  return { onto: table => copy(table, `r.job_id <> $1${q96Complete(table, keysOf, jobBound)}`, [jobId]), settle };
}

async function orphanKeys(client, table, foreignKeys, jobBound, jobId) {
  const orphans = [];
  for (const { parent, pairs } of foreignKeys ?? []) {
    if (!jobBound.has(parent)) continue;
    const { rows: [{ n }] } = await client.query(`SELECT count(*)::int AS n FROM ${table} c WHERE c.job_id = $1
      AND ${pairs.map(([child]) => `c."${child}" IS NOT NULL`).join(" AND ")}
      AND NOT EXISTS (SELECT FROM ${parent} p WHERE ${pairs.map(([child, key]) => `p."${key}" = c."${child}"`).join(" AND ")})`, [jobId]);
    if (n > 0) orphans.push(`${table}(${pairs.map(([child]) => child).join(", ")}) -> ${parent}`);
  }
  return orphans;
}

// Run last: these synthetic cases add jobs after the seed's exact-count and
// isolation assertions. They use the two sessions already exercised over HTTP.
test("V2-K4 real PostgreSQL rehearsal", { timeout: 480_000 }, async t => {
  Object.assign(process.env, settings, { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "synthetic_demo", AUTH_CODE_SECRET: authSecret });
  if (embedded) process.env.JOBGUARD_V2_STORAGE_DIR = storageData;
  const { runChasingProof } = await import("./chasing.integration.test.mjs");
  await runChasingProof(t, { admin, runtime, firstSession, secondSession });
});

// Desktop P2 on aee9200f: after the chasing rehearsal, so its chase rows are on the inventory too.
test("Q96 V2-FL-ROOT: every job-locked table's rows on an imported job are its firm's only", async t => {
  const whole = await firmLockCatalog(admin);
  const catalog = whole.filter(row => row.firm_policy && row.runtime_access);
  const direct = catalog.filter(row => row.kind === "direct").map(row => row.relation);
  const keysOf = Object.fromEntries(whole.map(row => [row.relation, row.foreign_keys ?? []]));
  const jobBound = new Set(whole.filter(row => row.kind === "direct").map(row => row.relation));
  const { importedJob, sessionId } = await flJobFixture();
  const { context: owner } = await authenticatePracticeSession(runtime, sessionId);
  const outsider = await signIn("second-builder");
  const { context: other } = await authenticatePracticeSession(runtime, outsider.sessionId);
  assert.equal(other.tenantId, owner.tenantId, "both firms share the backing practice tenant");
  const adminRows = async (table, where = "job_id = $1") =>
    (await admin.query(`SELECT count(*)::int AS n FROM ${table} r WHERE ${where}`, [importedJob])).rows[0].n;
  const rowsOf = async (scope, table) => (await withTenant(runtime, scope, db =>
    db.$client.query(`SELECT count(*)::int AS n FROM ${table} WHERE job_id = $1`, [importedJob]))).rows[0].n;

  // Tables V2 holds rows on: each must end with a row on the imported job.
  const held = [];
  for (const table of direct) if (await adminRows(table, `r.job_id <> $1${q96Complete(table, keysOf, jobBound)}`) > 0) held.push(table);
  const orphans = [];
  const client = await admin.connect();
  const refused = {};
  const salt = randomUUID();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    // Rows are copied from one source job where it has them: the job holding the most of these tables. Mixing jobs
    // copies two drafts' revisions onto the imported job's one draft, and their numbers collide (job ids are random,
    // so which job sorted first used to decide that).
    const holders = new Map();
    for (const table of held) for (const { job } of (await client.query(`SELECT DISTINCT job_id::text AS job FROM ${table}
      WHERE job_id <> $1`, [importedJob])).rows) holders.set(job, (holders.get(job) ?? 0) + 1);
    const prefer = [...holders].sort(([a, m], [b, n]) => n - m || a.localeCompare(b))[0]?.[0];
    const copier = q96Copier(client, importedJob, salt, keysOf, jobBound, prefer);
    for (const table of held) {
      // The admin pool's one connection is this transaction's, so the check reads through it.
      if ((await client.query(`SELECT count(*)::int AS n FROM ${table} WHERE job_id = $1`, [importedJob])).rows[0].n > 0) continue;
      const result = await copier.onto(table);
      if (result !== 1) refused[table] = result;
    }
    await copier.settle();
    for (const table of held) orphans.push(...await orphanKeys(client, table, keysOf[table], jobBound, importedJob));
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  const populated = [];
  for (const table of held) if (await adminRows(table) > 0) populated.push(table);
  t.diagnostic(`Q96 imported job has rows on ${populated.length} of ${direct.length} job-locked tables (${held.length} hold rows)`);
  assert.deepEqual(held.filter(table => !populated.includes(table)).map(table => `${table}: ${refused[table]}`), [],
    "every table V2 holds rows on has a row on the imported job");
  assert.ok(populated.length >= 25, `rows on ${populated.join(", ")}`);
  assert.deepEqual(orphans, [], "copied rows whose key names no parent row (foreign-key triggers were off for the copy)");

  const ownerMissing = [];
  const otherLeaks = [];
  for (const table of populated) {
    const expected = await adminRows(table);
    if (await rowsOf(owner, table) !== expected) ownerMissing.push(table);
    if (await rowsOf(other, table) !== 0) otherLeaks.push(table);
  }
  assert.deepEqual(otherLeaks, [], "tables where the second firm reads the imported job's rows");
  assert.deepEqual(ownerMissing, [], "tables where the owner doesn't read every row of its imported job");
});

// V2-K2A: builder calendar link. Persistence, audit, replay, failure, bearer reads and firm boundary proofs.
const feedCommand = (action, feedId, expectedVersion) => ({
  version: "calendar-feed-command.v1", commandId: randomUUID(), feedId, expectedVersion, action,
});
const feedEvents = async job => (await admin.query(`SELECT actor_ref,payload,event_type FROM app.audit_event
  WHERE subject_ref=$1 AND event_type LIKE 'v2.calendar_feed.%' ORDER BY sequence`, [job])).rows;
const feedFile = token => `/api/v2/calendar/${token}.ics`;
const unfoldIcs = text => text.replace(/\r\n[ \t]/gu, "").split("\r\n").filter(Boolean);
async function datedFeedJob() {
  const draft = await draftForPlan();
  let plan = await draft.read();
  await draft.edit(planEdit(plan, plan.tasks[0], { scheduledDate: "2026-12-01", assignee: "Fictional Tess Tile" }));
  plan = await draft.read();
  return { ...draft, plan, feeds: createWorkspaceApplication({ pool: runtime, sessionId: draft.sessionId }).calendarFeeds };
}

test("V2-K2A: create, refresh and revoke each persist one audit event, replay nothing and refuse stale or changed requests", async () => {
  const { draftJob, plan, edit, read, feeds } = await datedFeedJob();
  const before = await counts();
  const id = randomUUID();
  const create = feedCommand("create", id, 0);
  const made = await feeds.command(draftJob, create);
  assert.equal(made.feedVersion, 1);
  assert.match(made.token, /^[A-Za-z0-9_-]{43}$/u);
  const replayed = await feeds.command(draftJob, create);
  assert.deepEqual(replayed, { ...made, token: null }, "a replay never hands the token out again");
  await Promise.all([feeds.command(draftJob, create), feeds.command(draftJob, create)]);
  await assert.rejects(feeds.command(draftJob, feedCommand("create", randomUUID(), 0)), { code: "CALENDAR_FEED_EXISTS" });
  // The token is never stored, logged into the audit or returned by the builder's list.
  const stored = (await admin.query("SELECT * FROM app.v2_calendar_feed_revision WHERE feed_id=$1", [id])).rows;
  assert.equal(JSON.stringify(stored).includes(made.token), false);
  const listed = await feeds.list(draftJob);
  assert.equal(JSON.stringify(listed).includes(made.token), false);
  assert.equal(JSON.stringify(listed).includes(stored[0].token_hash), false);
  assert.deepEqual({ count: listed.feeds.length, stale: listed.stale, tasks: listed.feeds[0].taskCount }, { count: 1, stale: false, tasks: 1 });

  let ics = await (await request(feedFile(made.token))).text();
  assert.ok(unfoldIcs(ics).includes("DTSTART;VALUE=DATE:20261201"));
  assert.ok(unfoldIcs(ics).includes("SUMMARY:" + `${plan.tasks[0].title} (${plan.tasks[0].trade})`.replace(/[\\;,]/gu, "\\$&")));
  // A plan change shows as stale, and appears in the feed after the builder's refresh.
  await edit(planEdit(plan, plan.tasks[1], { scheduledDate: "2026-12-02" }));
  assert.equal((await feeds.list(draftJob)).stale, true);
  assert.equal(unfoldIcs(await (await request(feedFile(made.token))).text()).some(line => line === "DTSTART;VALUE=DATE:20261202"), false);
  const refresh = feedCommand("refresh", id, 1);
  const refreshed = await feeds.command(draftJob, refresh);
  assert.deepEqual({ version: refreshed.feedVersion, token: refreshed.token }, { version: 2, token: null });
  assert.deepEqual(await feeds.command(draftJob, refresh), refreshed);
  assert.equal((await feeds.list(draftJob)).stale, false);
  ics = await (await request(feedFile(made.token))).text();
  assert.ok(unfoldIcs(ics).includes("DTSTART;VALUE=DATE:20261202"));
  await assert.rejects(feeds.command(draftJob, feedCommand("refresh", id, 1)), { code: "CALENDAR_FEED_VERSION_CONFLICT" });
  await assert.rejects(feeds.command(draftJob, { ...refresh, expectedVersion: 5 }), { code: "CALENDAR_FEED_COMMAND_CONFLICT" });
  await assert.rejects(feeds.command(draftJob, { ...create, action: "revoke", expectedVersion: 2 }), { code: "CALENDAR_FEED_COMMAND_CONFLICT" });

  const revoke = feedCommand("revoke", id, 2);
  assert.equal((await feeds.command(draftJob, revoke)).feedVersion, 3);
  assert.equal((await feeds.command(draftJob, revoke)).feedVersion, 3);
  await assert.rejects(feeds.command(draftJob, feedCommand("refresh", id, 3)), { code: "CALENDAR_FEED_NOT_FOUND" });
  const events = await feedEvents(draftJob);
  assert.deepEqual(events.map(event => event.event_type), ["v2.calendar_feed.create", "v2.calendar_feed.refresh", "v2.calendar_feed.revoke"]);
  for (const [index, event] of events.entries()) {
    assert.equal(event.actor_ref, `membership:${made.actorMembershipId}`);
    assert.equal(event.payload.references.commandId, [create, refresh, revoke][index].commandId);
    assert.equal(event.payload.references.feedVersion, String(index + 1));
    assert.equal("version" in event.payload.references, false);
    assert.doesNotMatch(JSON.stringify(event.payload), new RegExp(`${made.token}|${stored[0].token_hash}|Tess|Tile`, "u"));
  }
  // A revoked link is gone, and it looks exactly like a link that never existed.
  const gone = await request(feedFile(made.token)), never = await request(feedFile("A".repeat(43)));
  const malformed = await request("/api/v2/calendar/short.ics");
  for (const response of [gone, never, malformed]) {
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { code: "NOT_FOUND" });
  }
  // After revoking, a new link can be made, and the old one stays off.
  const again = await feeds.command(draftJob, feedCommand("create", randomUUID(), 0));
  assert.equal((await request(feedFile(again.token))).status, 200);
  assert.equal((await request(feedFile(made.token))).status, 404);
  assert.equal((await feedEvents(draftJob)).length, 4, "reads append nothing");
  assert.equal((await counts()).sends, before.sends, "no local catcher action is created");
  assert.ok((await read()).tasks.length);
  await verifyTenantChain(DEMO_TENANT_ID);
});

test("V2-K2A: the calendar link never makes the work plan (V2-C9: only Make the plan does)", async () => {
  const { draftJob, sessionId } = await draftForPlan();
  const feeds = createWorkspaceApplication({ pool: runtime, sessionId }).calendarFeeds;
  const plans = async () => (await admin.query("SELECT count(*)::int AS n FROM app.v2_work_plan WHERE job_id = $1", [draftJob])).rows[0].n;
  const planEvents = async () => (await admin.query(`SELECT count(*)::int AS n FROM app.audit_event
    WHERE subject_ref = $1 AND event_type NOT LIKE 'v2.calendar_feed.%'`, [draftJob])).rows[0].n;
  const eventsBefore = await planEvents();
  assert.equal(await plans(), 0);
  const made = await feeds.command(draftJob, feedCommand("create", randomUUID(), 0));
  assert.equal((await feeds.list(draftJob)).stale, false);
  const refreshed = await feeds.command(draftJob, feedCommand("refresh", made.feedId, made.feedVersion));
  assert.equal(await plans(), 0, "create, list and refresh made no plan");
  assert.equal(await planEvents(), eventsBefore, "and wrote no plan audit event");
  const ics = unfoldIcs(await feeds.calendar(made.token));
  assert.equal(ics.filter(line => line === "BEGIN:VEVENT").length, 0, "an unmade plan has no dated tasks to show");
  await feeds.command(draftJob, feedCommand("revoke", made.feedId, refreshed.feedVersion));
  assert.equal(await plans(), 0);
});

test("V2-K2A: the feed is valid iCalendar, carries the job address and no prices, and serves no-store", async () => {
  const { sessionId } = await signIn("builder");
  const feeds = createWorkspaceApplication({ pool: runtime, sessionId }).calendarFeeds;
  const existing = (await feeds.list(jobId)).feeds.find(feed => !feed.revoked);
  if (existing) await feeds.command(jobId, feedCommand("revoke", existing.feedId, existing.feedVersion));
  const made = await feeds.command(jobId, feedCommand("create", randomUUID(), 0));
  try {
    const response = await request(feedFile(made.token));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/calendar; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    const text = await response.text();
    for (const physical of text.slice(0, -2).split("\r\n")) assert.ok(Buffer.byteLength(physical) <= 75);
    const lines = unfoldIcs(text);
    assert.equal(lines[0], "BEGIN:VCALENDAR");
    assert.equal(lines.at(-1), "END:VCALENDAR");
    assert.equal(lines.filter(line => line === "BEGIN:VEVENT").length, lines.filter(line => line === "END:VEVENT").length);
    for (const line of lines) assert.match(line, /^[A-Z][A-Z0-9-]*(;[A-Z-]+=[^:;]*)*:/u);
    const plan = await createWorkspaceApplication({ pool: runtime, sessionId }).workPlan.read(jobId, planQuery);
    assert.equal(lines.filter(line => line === "BEGIN:VEVENT").length, plan.tasks.filter(task => task.scheduledDate).length);
    // The saved copy carries the job's site address (LOCATION on each event; rendering is proved in the unit test).
    const { rows: [saved] } = await admin.query(`SELECT snapshot->>'address' AS address FROM app.v2_calendar_feed_revision
      WHERE feed_id=$1 AND feed_version=1`, [made.feedId]);
    assert.equal(saved.address, "42 Make-Believe Mews, Sampleford, ZY1 0AA");
    assert.equal(lines.filter(line => line.startsWith("LOCATION:")).length, lines.filter(line => line === "BEGIN:VEVENT").length);
    assert.doesNotMatch(text, /£|\b\d+\.\d{2}\b(?!\d)|pence|netPence/u);
  } finally {
    await feeds.command(jobId, feedCommand("revoke", made.feedId, 1));
  }
});

test("V2-K2A: audit failure rolls back create, refresh and revoke", async () => {
  const { CalendarFeedRepository, calendarFeedSnapshot } = await import("../../packages/db/dist/index.js");
  const { draftJob, sessionId, plan, feeds } = await datedFeedJob();
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const snapshot = calendarFeedSnapshot(plan, null);
  const id = randomUUID();
  const commands = [feedCommand("create", id, 0), feedCommand("refresh", id, 1), feedCommand("revoke", id, 2)];
  for (const [index, command] of commands.entries()) {
    await assert.rejects(new CalendarFeedRepository(failingAuditPool(runtime))
      .command(context, draftJob, sessionId, command, command.action === "revoke" ? null : snapshot), { code: "FORCED" });
    assert.equal((await admin.query("SELECT 1 FROM app.v2_calendar_feed_revision WHERE command_id=$1", [command.commandId])).rowCount, 0);
    assert.equal((await feedEvents(draftJob)).length, index);
    await feeds.command(draftJob, command);
  }
});

test("V2-K2A: forced RLS, least privilege, owner-run reader, second firm and V2-only access", async () => {
  const { draftJob, sessionId, feeds } = await datedFeedJob();
  const outsider = await signIn("second-builder");
  const { context } = await authenticatePracticeSession(runtime, outsider.sessionId);
  const made = await feeds.command(draftJob, feedCommand("create", randomUUID(), 0));
  const { rows: [acl] } = await admin.query(`SELECT relforcerowsecurity AS forced,relrowsecurity AS enabled,
    pg_get_userbyid(relowner) AS owner,has_table_privilege('jobguard_runtime',oid,'SELECT') AS read,
    has_table_privilege('jobguard_runtime',oid,'INSERT') AS insert,
    has_table_privilege('jobguard_runtime',oid,'UPDATE,DELETE,TRUNCATE') AS mutate,
    (SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE oid='app.v2_calendar_feed_read(text)'::regprocedure) AS reader,
    (SELECT prosecdef FROM pg_proc WHERE oid='app.v2_calendar_feed_read(text)'::regprocedure) AS definer
    FROM pg_class WHERE oid='app.v2_calendar_feed_revision'::regclass`);
  assert.deepEqual(acl, { forced: true, enabled: true, owner: "jobguard_migration", read: true, insert: true, mutate: false,
    reader: "jobguard_migration", definer: true });
  const { rows: [row] } = await admin.query("SELECT * FROM app.v2_calendar_feed_revision WHERE feed_id=$1", [made.feedId]);
  // Second firm: in the shared practice tenant and in its own real tenant, it can select, insert, update and delete none.
  for (const scope of [context, outsider.realContext]) {
    const query = (sql, values) => withTenant(runtime, scope, db => db.$client.query(sql, values));
    assert.equal((await query("SELECT * FROM app.v2_calendar_feed_revision WHERE job_id=$1", [draftJob])).rowCount, 0);
    await assert.rejects(query(`INSERT INTO app.v2_calendar_feed_revision
      (tenant_id,job_id,feed_id,feed_version,command_id,action,request,token_hash,snapshot,actor_membership_id)
      VALUES ($1,$2,$3,2,$4,'refresh','{}',NULL,$5,$6)`, [DEMO_TENANT_ID, draftJob, made.feedId, randomUUID(),
      JSON.stringify({ version: "calendar-feed-snapshot.v1", address: "Elsewhere", tasks: [] }), randomUUID()]), { code: "42501" });
    for (const sql of ["UPDATE app.v2_calendar_feed_revision SET feed_version=9", "DELETE FROM app.v2_calendar_feed_revision"]) {
      await assert.rejects(query(sql), { code: "42501" });
    }
  }
  assert.equal((await runtime.query("SELECT * FROM app.v2_calendar_feed_revision")).rowCount, 0, "unbound runtime sees nothing");
  // The reader takes the token hash only and returns no tenant, job, firm or member identifiers.
  const { rows: [{ feed }] } = await runtime.query("SELECT app.v2_calendar_feed_read($1) AS feed", [row.token_hash]);
  assert.deepEqual(Object.keys(feed).sort(), ["feedId", "snapshot", "updatedAt"]);
  assert.doesNotMatch(JSON.stringify(feed), new RegExp(`${draftJob}|${DEMO_TENANT_ID}|${row.actor_membership_id}`, "u"));
  for (const bad of [null, "", "x", row.token_hash.toUpperCase(), `${row.token_hash}0`]) {
    assert.equal((await runtime.query("SELECT app.v2_calendar_feed_read($1) AS feed", [bad])).rows[0].feed, null);
  }
  await assert.rejects(createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId }).calendarFeeds.list(draftJob), { code: "NOT_FOUND" });
  await assert.rejects(createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId }).calendarFeeds
    .command(draftJob, feedCommand("revoke", made.feedId, 1)), { code: "NOT_FOUND" });
  // HTTP: no session and a foreign origin are refused before any write.
  const path = `/api/jobs/${draftJob}/calendar-feeds`;
  assert.equal((await request(path)).status, 401);
  const foreign = await fetch(origin + path, { method: "POST", headers: { origin: "https://evil.invalid",
    "content-type": "application/json", cookie: (await signIn("builder")).cookies }, body: JSON.stringify(feedCommand("revoke", made.feedId, 1)) });
  assert.equal(foreign.status, 403);
  assert.equal((await feedEvents(draftJob)).length, 1);
  for (const [local, mode] of [["0", "synthetic_demo"], ["1", "pilot_no_charge"], ["1", "production_billing"]]) {
    process.env.JOBGUARD_LOCAL_V2 = local; process.env.JOBGUARD_ENV = mode;
    try {
      await assert.rejects(feeds.list(draftJob), { code: "SYNTHETIC_MODE_REQUIRED" });
      await assert.rejects(feeds.command(draftJob, feedCommand("revoke", made.feedId, 1)), { code: "SYNTHETIC_MODE_REQUIRED" });
      assert.equal(await feeds.calendar(made.token), null);
    } finally { process.env.JOBGUARD_LOCAL_V2 = "1"; process.env.JOBGUARD_ENV = "synthetic_demo"; }
  }
  assert.equal(typeof await feeds.calendar(made.token), "string");
});

// Rule 29 (V2-SX) cases (e) and (f): the calendar link is a bearer capability. It reads its own saved copy only,
// a revoked link and another job's feed refuse, and the token is never accepted as a builder credential.
import { assertCapabilityConfined } from "./test/refusals.mjs";
async function calendarCapabilityRequest(path, { method, body, cookies, headers } = {}) {
  const response = await fetch(origin + path, { method: method ?? "GET", redirect: "manual",
    headers: { origin, ...(body !== undefined && { "content-type": "application/json" }), ...(cookies && { cookie: cookies }), ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }) });
  if (response.status !== 200 || !response.headers.get("content-type")?.startsWith("text/calendar")) return response;
  // The real iCalendar body, re-shaped as JSON (property name to value) so the helper's field check reads every property.
  const text = await response.text();
  assert.doesNotMatch(text, /£|\d+\.\d{2}\b/u);
  const calendar = {}, events = [];
  for (const line of unfoldIcs(text)) {
    const [, name, value] = /^([A-Z][A-Z0-9-]*)(?:;[^:]*)?:(.*)$/u.exec(line);
    if (name === "BEGIN" && value === "VEVENT") events.push({});
    else if (name !== "BEGIN" && name !== "END") (events.at(-1) ?? calendar)[name] = value;
  }
  return Response.json({ calendar, events });
}
test("V2-K2A rule 29: the calendar link reads only its own copy and is never a builder credential", async () => {
  const { draftJob, feeds } = await datedFeedJob();
  const first = await feeds.command(draftJob, feedCommand("create", randomUUID(), 0));
  await feeds.command(draftJob, feedCommand("revoke", first.feedId, 1));
  const live = await feeds.command(draftJob, feedCommand("create", randomUUID(), 0));
  const feedRows = async () => (await admin.query("SELECT count(*)::int AS n FROM app.v2_calendar_feed_revision")).rows[0];
  await assertCapabilityConfined({ request: calendarCapabilityRequest, value: live.token }, {
    allowedPath: feedFile(live.token),
    allowedDenyList: ["price", "amount", "cost", "margin", "profit", "pence", "email", "phone", "customer", "finding", "photo"],
    // The link names no job, so another job is reachable only through the builder's routes, which refuse it.
    forbiddenPaths: [{ kind: "other_job", path: `/api/jobs/${jobId}/calendar-feeds` },
      { kind: "other_link", path: feedFile(first.token) }],
    builderPaths: [{ path: `/api/jobs/${draftJob}/calendar-feeds` }, { path: `/api/jobs/${jobId}/calendar-feeds` },
      { path: `/api/jobs/${draftJob}` }, { path: `/api/jobs/${draftJob}/parties` },
      { path: `/api/jobs/${draftJob}/calendar-feeds`, method: "POST", body: feedCommand("revoke", live.feedId, 1), checkDatabase: feedRows }],
  });
  assert.equal((await feeds.list(draftJob)).feeds.find(feed => feed.feedId === live.feedId).revoked, false);
  await feeds.command(draftJob, feedCommand("revoke", live.feedId, 1));
});

// ---- V2 b1a walk session record ----
const { createWorkspaceApplication: walkWorkspace } = await import("../../apps/api/dist/workspace/index.js");
const walkId = () => globalThis.crypto.randomUUID();
const walkQuery = { version: "v2-walk-query.v1" };
let walkFixture;

// The existing upload path accepts photos only on live jobs, and no seeded job is live. These
// fixture rows stand in for an upload with the same ID so the walk can read its verification.
async function walkFixtureSql(sql, params) {
  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query(sql, params);
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
}

async function walkUpload(tenantId, uploadJobId, id = walkId()) {
  await walkFixtureSql(`INSERT INTO app.evidence_upload (id, tenant_id, job_id, object_key, expected_sha256,
    expected_content_type, maximum_bytes, retention_class, device_captured_at, expires_at)
    VALUES ($1, $2, $3, $4, repeat('a', 64), 'image/jpeg', 1000000, 'transient_upload', now() - interval '3 days',
      now() + interval '1 day')`, [id, tenantId, uploadJobId, `tenants/${tenantId}/uploads/${id}/original`]);
  return id;
}

async function walkDraftJob(sessionId, title) {
  const { capture } = walkWorkspace({ pool: runtime, sessionId });
  const saved = await capture.create({
    contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: walkId(),
    fixtureId: "v2-b1a-walk-" + walkId(),
    source: { kind: "text", text: `JOB: ${title}\nITEM: Paint a fictional door | QTY: 1 | UNIT: item | RATE: £40.00` },
  });
  return saved.jobId;
}

function walkSetup() {
  walkFixture ??= (async () => {
    process.env.JOBGUARD_LOCAL_V2 = "1";
    const owner = await signIn("builder");
    const outsider = await signIn("second-builder");
    const { context: ownerContext } = await authenticatePracticeSession(runtime, owner.sessionId);
    const { context: outsiderContext } = await authenticatePracticeSession(runtime, outsider.sessionId);
    const otherJob = await walkDraftJob(owner.sessionId, "A second fictional job in the same firm");
    const outsiderJob = await walkDraftJob(outsider.sessionId, "The second firm's fictional job");
    return {
      owner, outsider, ownerContext, outsiderContext, otherJob, outsiderJob,
      walk: walkWorkspace({ pool: runtime, sessionId: owner.sessionId }).walk,
      outsiderWalk: walkWorkspace({ pool: runtime, sessionId: outsider.sessionId }).walk,
    };
  })();
  return walkFixture;
}

const entryCommand = (sessionId, captureOrder, entry, deviceCapturedAt, extra = {}) => ({
  version: "v2-walk-entry-command.v1", sessionId, commandId: walkId(), captureOrder, expectedVersion: 0,
  deviceCapturedAt: deviceCapturedAt.toISOString(), entry, ...extra,
});

async function walkScript(walk, deviceOffset, { order = [1, 2, 3, 4, 5, 6], sameTime = false } = {}) {
  const sessionId = walkId();
  const start = new Date(Date.now() + deviceOffset);
  await walk.start(jobId, { version: "v2-walk-session-command.v1", sessionId, deviceStartedAt: start.toISOString() });
  // Photo IDs come from the phone, in the evidence upload ID space.
  const kitchenPhoto = walkId();
  const hallPhoto = walkId();
  const entries = [
    { kind: "room", room: "Kitchen" },
    { kind: "photo", photoId: kitchenPhoto },
    { kind: "note", text: "Splashback runs the full worktop length." },
    { kind: "room", room: "Hall" },
    { kind: "measurement", quantity: "14.5", unit: "m²", text: "Walls only." },
    { kind: "photo", photoId: hallPhoto, text: "Scuffed skirting by the door." },
  ];
  const commands = entries.map((entry, index) => entryCommand(sessionId, index + 1, entry,
    new Date(start.getTime() + (sameTime ? 0 : index * 60_000))));
  for (const position of order) await walk.record(jobId, commands[position - 1]);
  return { sessionId, commands, kitchenPhoto, hallPhoto };
}

const links = session => session.entries.map(entry => [entry.captureOrder, entry.kind, entry.linkedRoom, entry.link]);
const expectedLinks = [
  [1, "room", "Kitchen", "room"], [2, "photo", "Kitchen", "linked"], [3, "note", "Kitchen", "linked"],
  [4, "room", "Hall", "room"], [5, "measurement", "Hall", "linked"], [6, "photo", "Hall", "linked"],
];

test("walk room links are identical with the device clock 24 hours wrong either way, and the difference is flagged", async () => {
  const { walk } = await walkSetup();
  const sessions = [];
  for (const offset of [0, 24 * HOUR, -24 * HOUR]) {
    const { sessionId } = await walkScript(walk, offset);
    const [session] = await walk.read(jobId, { ...walkQuery, sessionId });
    assert.deepEqual(links(session), expectedLinks);
    sessions.push(session);
  }
  assert.ok(sessions[0].entries.every(entry => !entry.clock.flagged));
  for (const [session, sign] of [[sessions[1], -1], [sessions[2], 1]]) {
    for (const entry of session.entries) {
      assert.equal(entry.clock.flagged, true);
      assert.equal(Math.sign(entry.clock.differenceSeconds), sign);
      assert.ok(Math.abs(Math.abs(entry.clock.differenceSeconds) - 24 * 3600) < 3600);
    }
  }
});

test("walk entries out of order with identical device times keep each photo with its room, and an exact retry adds nothing", async () => {
  const { walk } = await walkSetup();
  const { sessionId, commands, kitchenPhoto, hallPhoto } = await walkScript(walk, 0, { order: [6, 2, 5], sameTime: true });
  const [early] = await walk.read(jobId, { ...walkQuery, sessionId });
  assert.deepEqual(links(early), [[2, "photo", null, "waiting"], [5, "measurement", null, "waiting"], [6, "photo", null, "waiting"]]);
  // Once the Hall marker arrives, entries after it are settled even though earlier numbers are still missing.
  await walk.record(jobId, commands[3]);
  const [hall] = await walk.read(jobId, { ...walkQuery, sessionId });
  assert.deepEqual(links(hall), [[2, "photo", null, "waiting"], [4, "room", "Hall", "room"],
    [5, "measurement", "Hall", "linked"], [6, "photo", "Hall", "linked"]]);
  for (const position of [1, 3]) await walk.record(jobId, commands[position - 1]);
  const count = async () => (await admin.query("SELECT count(*)::int AS n FROM app.v2_walk_entry WHERE session_id = $1",
    [sessionId])).rows[0].n;
  assert.equal(await count(), 6);
  const first = await walk.read(jobId, { ...walkQuery, sessionId });
  assert.deepEqual(links(first[0]), expectedLinks);
  assert.equal(first[0].entries.find(entry => entry.photoId === kitchenPhoto).linkedRoom, "Kitchen");
  assert.equal(first[0].entries.find(entry => entry.photoId === hallPhoto).linkedRoom, "Hall");
  assert.equal(new Set(first[0].entries.map(entry => entry.deviceCapturedAt.getTime())).size, 1);

  const retried = await Promise.all([walk.record(jobId, commands[1]), walk.record(jobId, commands[1])]);
  assert.deepEqual(retried[0], retried[1]);
  assert.equal(retried[0].commandId, commands[1].commandId);
  assert.equal(await count(), 6);
  assert.equal((await walkAudit("v2_walk.entry_recorded", sessionId)).length, 6);
  assert.deepEqual(await walk.read(jobId, { ...walkQuery, sessionId }), first);
});

test("a walk photo from another job in the same firm, or from another firm, is refused", async () => {
  const { walk, outsiderWalk, otherJob, outsiderJob, ownerContext } = await walkSetup();
  const now = new Date();
  const begin = async (app, walkJob) => {
    const sessionId = walkId();
    await app.start(walkJob, { version: "v2-walk-session-command.v1", sessionId, deviceStartedAt: now.toISOString() });
    await app.record(walkJob, entryCommand(sessionId, 1, { kind: "room", room: "Kitchen" }, now));
    return sessionId;
  };
  const sessionId = await begin(walk, jobId);
  // Filed on another job of the same firm, uploaded for another job, and filed by the second firm.
  const sameFirm = walkId();
  await walk.record(otherJob, entryCommand(await begin(walk, otherJob), 2, { kind: "photo", photoId: sameFirm }, now));
  const uploadedElsewhere = await walkUpload(DEMO_TENANT_ID, otherJob);
  const otherFirm = walkId();
  await outsiderWalk.record(outsiderJob,
    entryCommand(await begin(outsiderWalk, outsiderJob), 2, { kind: "photo", photoId: otherFirm }, now));
  // Uploaded first by the second firm, before any walk files it: the firm lock hides it from this firm.
  const otherFirmUpload = await walkUpload(DEMO_TENANT_ID, outsiderJob);
  assert.equal((await withTenant(runtime, ownerContext, db => db.$client.query(
    "SELECT 1 FROM app.evidence_upload WHERE id = $1", [otherFirmUpload]))).rowCount, 0, "this firm cannot see the upload");
  for (const photoId of [sameFirm, uploadedElsewhere, otherFirm, otherFirmUpload]) {
    await assert.rejects(walk.record(jobId, entryCommand(sessionId, 2, { kind: "photo", photoId }, now)),
      { code: "WALK_PHOTO_REFUSED" });
  }
  // The table refuses them too, whatever path writes them.
  const { rows: [{ actor }] } = await admin.query("SELECT actor_membership_id AS actor FROM app.v2_walk_session WHERE id = $1", [sessionId]);
  for (const [photoId, code] of [[sameFirm, "23505"], [uploadedElsewhere, "23514"], [otherFirm, "23505"], [otherFirmUpload, "23514"]]) {
    await assert.rejects(withTenant(runtime, ownerContext, db => db.$client.query(`INSERT INTO app.v2_walk_entry
      (tenant_id, job_id, session_id, capture_order, expected_version, command_id, kind, photo_id, device_captured_at, actor_membership_id)
      VALUES ($1, $2, $3, 2, 0, $4, 'photo', $5, now(), $6)`, [DEMO_TENANT_ID, jobId, sessionId, walkId(), photoId, actor])),
    { code });
  }
  const filed = walkId();
  await walk.record(jobId, entryCommand(sessionId, 2, { kind: "photo", photoId: filed }, now));
  await assert.rejects(walk.record(jobId, entryCommand(sessionId, 3, { kind: "photo", photoId: filed }, now)),
    { code: "WALK_PHOTO_ALREADY_FILED" });
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_walk_entry WHERE session_id = $1", [sessionId])).rows[0].n, 2);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_walk_entry WHERE photo_id = ANY($1)",
    [[sameFirm, uploadedElsewhere, otherFirm, otherFirmUpload]])).rows[0].n, 2);
});

// Lane C P2: a photo entry filed before its upload binds the upload to the walk's job, in either order and concurrently.
test("an upload for a walk photo filed first must begin on the walk's job, including a concurrent upload", async () => {
  const { walk, outsiderWalk, otherJob, outsiderJob, ownerContext } = await walkSetup();
  const now = new Date();
  // Walks run on the draft job; uploads begin only on a live job, so the upload goes to the suite's live job.
  const begin = async walkJob => {
    const sessionId = walkId();
    await walk.start(walkJob, { version: "v2-walk-session-command.v1", sessionId, deviceStartedAt: now.toISOString() });
    await walk.record(walkJob, entryCommand(sessionId, 1, { kind: "room", room: "Kitchen" }, now));
    return sessionId;
  };
  // Uploads begin only on a live job with open work, which these fixture jobs are not. The test administrator
  // inserts in replica mode, which turns the other upload guards off; this guard is enabled ALWAYS, so it still runs.
  const uploads = new Pool({ connectionString: migrationUrl, max: 2 });
  const insertUpload = async (id, uploadJobId) => {
    const client = await uploads.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(`INSERT INTO app.evidence_upload (id, tenant_id, job_id,
        object_key, expected_sha256, expected_content_type, maximum_bytes, retention_class, device_captured_at, expires_at)
        VALUES ($1, $2, $3, $4, repeat('a', 64), 'image/jpeg', 1000000, 'transient_upload', now(), now() + interval '1 day')`,
      [id, DEMO_TENANT_ID, uploadJobId, `tenants/${DEMO_TENANT_ID}/uploads/${id}/original`]);
    } finally { await client.query("ROLLBACK"); client.release(); }
  };
  const elsewhere = await begin(otherJob);
  const filedFirst = walkId();
  await walk.record(otherJob, entryCommand(elsewhere, 2, { kind: "photo", photoId: filedFirst }, now));
  await assert.rejects(insertUpload(filedFirst, jobId),
    { code: "23514", message: "V2_WALK_PHOTO_OTHER_JOB" });
  // Another firm's walk in the same practice tenant: the guard runs as its owner and still sees that entry.
  const outsiderSession = walkId();
  await outsiderWalk.start(outsiderJob, { version: "v2-walk-session-command.v1", sessionId: outsiderSession, deviceStartedAt: now.toISOString() });
  await outsiderWalk.record(outsiderJob, entryCommand(outsiderSession, 1, { kind: "room", room: "Hall" }, now));
  const otherFirmPhoto = walkId();
  await outsiderWalk.record(outsiderJob, entryCommand(outsiderSession, 2, { kind: "photo", photoId: otherFirmPhoto }, now));
  assert.equal((await withTenant(runtime, ownerContext, db => db.$client.query(
    "SELECT 1 FROM app.v2_walk_entry WHERE photo_id = $1", [otherFirmPhoto]))).rowCount, 0, "the uploading firm cannot see it");
  await assert.rejects(insertUpload(otherFirmPhoto, jobId), { code: "23514", message: "V2_WALK_PHOTO_OTHER_JOB" });
  const { rows: [guard] } = await admin.query(`SELECT p.prosecdef AS definer, p.proowner::regrole::text AS owner, t.tgenabled AS enabled,
    (SELECT polcmd FROM pg_policy WHERE polrelid = 'app.v2_walk_entry'::regclass AND polname = 'v2_walk_entry_photo_guard') AS policy
    FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE t.tgrelid = 'app.evidence_upload'::regclass AND t.tgname = 'v2_walk_photo_upload_guard'`);
  assert.deepEqual(guard, { definer: true, owner: "jobguard_migration", enabled: "A", policy: "r" });
  // The owner role reads the other firm's photo entry through the read-only policy, and cannot write.
  const owner = await uploads.connect();
  try {
    await owner.query("BEGIN");
    await owner.query("SET LOCAL ROLE jobguard_migration");
    assert.equal((await owner.query("SELECT 1 FROM app.v2_walk_entry WHERE photo_id = $1", [otherFirmPhoto])).rowCount, 1);
    assert.equal((await owner.query("UPDATE app.v2_walk_entry SET note_text = note_text WHERE photo_id = $1", [otherFirmPhoto])).rowCount, 0);
  } finally { await owner.query("ROLLBACK"); owner.release(); }
  // A pending upload on the walk's own job still begins.
  const own = await begin(jobId);
  const pending = walkId();
  await walk.record(jobId, entryCommand(own, 2, { kind: "photo", photoId: pending }, now));
  await insertUpload(pending, jobId);
  // Concurrent: the entry's transaction is open when the other job's upload starts; the upload waits, then is refused.
  const racing = walkId();
  const { rows: [{ actor }] } = await admin.query("SELECT actor_membership_id AS actor FROM app.v2_walk_session WHERE id = $1", [elsewhere]);
  let release, inserted;
  const held = new Promise(resolve => { release = resolve; });
  const entryWritten = new Promise(resolve => { inserted = resolve; });
  const entry = withTenant(runtime, ownerContext, async db => {
    await db.$client.query(`INSERT INTO app.v2_walk_entry (tenant_id, job_id, session_id, capture_order, expected_version,
      command_id, kind, photo_id, device_captured_at, actor_membership_id)
      VALUES ($1, $2, $3, 3, 0, $4, 'photo', $5, now(), $6)`, [DEMO_TENANT_ID, otherJob, elsewhere, walkId(), racing, actor]);
    inserted();
    await held;
  });
  await entryWritten;
  const upload = insertUpload(racing, jobId);
  const outcome = await Promise.race([upload.then(() => "done", () => "refused"),
    new Promise(resolve => setTimeout(() => resolve("waiting"), 500))]);
  assert.equal(outcome, "waiting", "the upload waits for the open walk entry");
  release();
  await entry;
  await assert.rejects(upload, { code: "23514", message: "V2_WALK_PHOTO_OTHER_JOB" });
  await uploads.end();
});

test("walk device claim, server receipt and photo verification stay distinct in every stored row", async () => {
  const { walk } = await walkSetup();
  const claimed = new Date(Date.now() - 6 * HOUR);
  const before = new Date();
  const { sessionId, commands, hallPhoto } = await walkScript(walk, -6 * HOUR);
  const after = new Date();
  const { rows } = await admin.query(`SELECT capture_order, device_captured_at, server_received_at
    FROM app.v2_walk_entry WHERE session_id = $1 ORDER BY capture_order`, [sessionId]);
  assert.equal(rows.length, 6);
  for (const row of rows) {
    const sent = new Date(commands[row.capture_order - 1].deviceCapturedAt);
    assert.equal(row.device_captured_at.getTime(), sent.getTime());
    assert.ok(row.server_received_at >= before && row.server_received_at <= after);
    assert.notEqual(row.device_captured_at.getTime(), row.server_received_at.getTime());
    assert.ok(Math.abs(sent - claimed) < 10 * 60_000);
  }
  const photo = async () => (await walk.read(jobId, { ...walkQuery, sessionId }))[0].entries.find(entry => entry.photoId === hallPhoto);
  assert.deepEqual((await photo()).photo, { state: "not_uploaded", verifiedAt: null });
  await walkUpload(DEMO_TENANT_ID, jobId, hallPhoto);
  const pending = await photo();
  assert.deepEqual(pending.photo, { state: "pending", verifiedAt: null });

  await walkFixtureSql(`UPDATE app.evidence_upload SET state = 'verified', object_version_id = 'fixture-v1',
    server_verified_at = clock_timestamp() WHERE id = $1`, [hallPhoto]);
  const verified = await photo();
  assert.equal(verified.photo.state, "verified");
  assert.ok(verified.photo.verifiedAt > verified.serverReceivedAt);
  assert.equal(verified.deviceCapturedAt.getTime(), pending.deviceCapturedAt.getTime());
  assert.equal(verified.serverReceivedAt.getTime(), pending.serverReceivedAt.getTime());
  const { rows: [upload] } = await admin.query("SELECT device_captured_at, server_received_at, server_verified_at FROM app.evidence_upload WHERE id = $1", [hallPhoto]);
  assert.equal(new Set([upload.device_captured_at, upload.server_received_at, upload.server_verified_at, verified.deviceCapturedAt]
    .map(value => value.getTime())).size, 4);
});

const walkAudit = async (eventType, sessionId) => (await admin.query(`SELECT actor_ref AS "actorRef", payload
  FROM app.audit_event WHERE subject_type = 'job' AND subject_ref = $1 AND event_type = $2
    AND payload->'references'->>'sessionId' = $3 ORDER BY sequence`, [jobId, eventType, sessionId])).rows;

test("a replayed walk entry is recorded once, and a stale version or changed retry is refused", async () => {
  const { walk, owner } = await walkSetup();
  const now = new Date();
  const sessionId = walkId();
  const start = { version: "v2-walk-session-command.v1", sessionId, deviceStartedAt: now.toISOString() };
  const session = await walk.start(jobId, start);
  assert.deepEqual(await walk.start(jobId, start), session);
  const started = await walkAudit("v2_walk.session_started", sessionId);
  assert.equal(started.length, 1);
  assert.equal(started[0].actorRef, `membership:${owner.membershipId}`);
  await assert.rejects(walk.start(jobId, { ...start, deviceStartedAt: new Date(now.getTime() + 1000).toISOString() }),
    { code: "WALK_SESSION_CONFLICT" });

  const note = entryCommand(sessionId, 1, { kind: "note", text: "Check the boiler cupboard." }, now);
  const saved = await walk.record(jobId, note);
  assert.deepEqual(await walk.record(jobId, note), saved);
  await assert.rejects(walk.record(jobId, { ...note, entry: { kind: "note", text: "Something else." } }),
    { code: "WALK_COMMAND_CONFLICT" });
  await assert.rejects(walk.record(jobId, { ...note, commandId: walkId() }), { code: "WALK_VERSION_CONFLICT" });

  const revisions = [1, 2].map(index => ({ ...note, commandId: walkId(), expectedVersion: 1,
    entry: { kind: "note", text: `Check the boiler cupboard, revision ${index}.` } }));
  const raced = await Promise.allSettled(revisions.map(command => walk.record(jobId, command)));
  assert.equal(raced.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(raced.find(result => result.status === "rejected").reason.code, "WALK_VERSION_CONFLICT");
  await assert.rejects(walk.record(jobId, { ...note, commandId: walkId(), expectedVersion: 1 }), { code: "WALK_VERSION_CONFLICT" });
  await assert.rejects(walk.record(jobId, { ...note, commandId: walkId(), expectedVersion: 2, entry: { kind: "room", room: "Hall" } }),
    { code: "WALK_ENTRY_KIND_FIXED" });

  // One audit event per stored revision, none for replays or refusals, and no note words in the chain.
  const recorded = await walkAudit("v2_walk.entry_recorded", sessionId);
  assert.equal(recorded.length, 2);
  assert.deepEqual(recorded.map(event => [event.payload.references.commandId, event.payload.references.entryVersion,
    event.payload.references.captureOrder, event.payload.references.kind]),
  [[note.commandId, "1", "1", "note"], [raced.find(result => result.status === "fulfilled").value.commandId, "2", "1", "note"]]);
  assert.ok(recorded.every(event => event.actorRef === `membership:${owner.membershipId}`));
  assert.ok(!JSON.stringify(recorded).includes("boiler"));
  assert.equal((await walkAudit("v2_walk.session_started", sessionId)).length, 1);

  const [read] = await walk.read(jobId, { ...walkQuery, sessionId });
  assert.equal(read.entries.length, 1);
  assert.equal(read.entries[0].version, 2);
  const { rows } = await admin.query(`SELECT expected_version, note_text FROM app.v2_walk_entry
    WHERE session_id = $1 ORDER BY expected_version`, [sessionId]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].note_text, "Check the boiler cupboard.");
  assert.equal(read.entries[0].text, rows[1].note_text);
  await assert.rejects(walk.record(jobId, { ...note, version: "v2-walk-entry-command.v0" }), { code: "WALK_INVALID_COMMAND" });
  await assert.rejects(walk.record(jobId, { ...note, commandId: walkId(), entry: { kind: "audio", clip: "x" } }), { code: "WALK_INVALID_COMMAND" });
});

test("forced walk policies hide sessions and entries and reject every change from the second firm", async () => {
  const { walk, outsiderWalk, outsider, outsiderContext, ownerContext } = await walkSetup();
  const outboxRows = async () => (await admin.query("SELECT count(*)::int AS n FROM app.action_outbox")).rows[0].n;
  const outboxBefore = await outboxRows();
  const { sessionId, commands } = await walkScript(walk, 0);
  await assert.rejects(outsiderWalk.read(jobId, walkQuery), { code: "NOT_FOUND" });
  await assert.rejects(outsiderWalk.start(jobId, { version: "v2-walk-session-command.v1", sessionId: walkId(),
    deviceStartedAt: new Date().toISOString() }), { code: "NOT_FOUND" });
  await assert.rejects(outsiderWalk.record(jobId, { ...commands[2], commandId: walkId(), expectedVersion: 1 }), { code: "NOT_FOUND" });

  for (const table of ["app.v2_walk_session", "app.v2_walk_entry"]) {
    const { rows: [acl] } = await admin.query(`SELECT
      relrowsecurity AND relforcerowsecurity AS forced, relowner::regrole::text AS owner,
      has_table_privilege('jobguard_runtime', oid, 'SELECT') AS can_read,
      has_table_privilege('jobguard_runtime', oid, 'INSERT') AS can_insert,
      has_table_privilege('jobguard_runtime', oid, 'UPDATE,DELETE,TRUNCATE') AS can_mutate,
      has_table_privilege('jobguard_identity', oid, 'SELECT,INSERT,UPDATE,DELETE') AS identity_access,
      has_table_privilege('jobguard_worker', oid, 'SELECT,INSERT,UPDATE,DELETE') AS worker_access,
      has_table_privilege('jobguard_infrastructure', oid, 'SELECT,INSERT,UPDATE,DELETE') AS infra_access
      FROM pg_class WHERE oid = $1::regclass`, [table]);
    assert.deepEqual(acl, { forced: true, owner: "jobguard_migration", can_read: true, can_insert: true, can_mutate: false,
      identity_access: false, worker_access: false, infra_access: false }, table);
  }
  const { rows: [{ actor }] } = await admin.query("SELECT actor_membership_id AS actor FROM app.v2_walk_session WHERE id = $1", [sessionId]);
  const query = (scope, sql, params) => withTenant(runtime, scope, db => db.$client.query(sql, params));
  assert.equal((await query(ownerContext, "SELECT * FROM app.v2_walk_entry WHERE session_id = $1", [sessionId])).rowCount, 6);
  for (const scope of [outsider.realContext, outsiderContext]) {
    for (const table of ["app.v2_walk_session", "app.v2_walk_entry"]) {
      const column = table.endsWith("session") ? "id" : "session_id";
      assert.equal((await query(scope, `SELECT * FROM ${table} WHERE ${column} = $1`, [sessionId])).rowCount, 0);
      await assert.rejects(query(scope, `UPDATE ${table} SET job_id = job_id WHERE ${column} = $1`, [sessionId]), { code: "42501" });
      await assert.rejects(query(scope, `DELETE FROM ${table} WHERE ${column} = $1`, [sessionId]), { code: "42501" });
    }
    await assert.rejects(query(scope, `INSERT INTO app.v2_walk_session (tenant_id, job_id, id, actor_membership_id, device_started_at)
      VALUES ($1, $2, $3, $4, now())`, [DEMO_TENANT_ID, jobId, walkId(), actor]), { code: "42501", message: /row-level security policy/u });
    await assert.rejects(query(scope, `INSERT INTO app.v2_walk_entry (tenant_id, job_id, session_id, capture_order, expected_version,
      command_id, kind, note_text, device_captured_at, actor_membership_id)
      VALUES ($1, $2, $3, 7, 0, $4, 'note', 'Not theirs.', now(), $5)`, [DEMO_TENANT_ID, jobId, sessionId, walkId(), actor]),
    { code: "42501", message: /row-level security policy/u });
  }
  assert.equal((await runtime.query("SELECT * FROM app.v2_walk_entry WHERE session_id = $1", [sessionId])).rowCount, 0);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_walk_entry WHERE session_id = $1", [sessionId])).rows[0].n, 6);
  // A walk sends nothing.
  assert.equal(await outboxRows(), outboxBefore);
});

// Q32 / V2-B1B: the web adapter uses B1A's two commands unchanged.
// Force a failure AFTER the audit append as well as the business insert, in the same transaction.
const b1bRollbackPool = pool => ({
  query: (...args) => pool.query(...args),
  async connect() {
    const client = await pool.connect();
    const query = client.query.bind(client);
    client.query = async (sql, ...args) => {
      const result = await query(sql, ...args);
      if (typeof sql === "string" && sql.includes("app.append_audit(")) {
        throw Object.assign(new Error("B1B forced failure after audit append"), { code: "B1B_FORCED" });
      }
      return result;
    };
    const release = client.release.bind(client);
    client.release = (...args) => { client.query = query; return release(...args); };
    return client;
  },
});

test("B1B start and record append once, exact replays append nothing, and rows and events roll back together", async () => {
  const { owner, walk } = await walkSetup();
  const failingWalk = walkWorkspace({ pool: b1bRollbackPool(runtime), sessionId: owner.sessionId }).walk;
  const sessionId = walkId();
  const start = { version: "v2-walk-session-command.v1", sessionId, deviceStartedAt: new Date().toISOString() };
  await assert.rejects(failingWalk.start(jobId, start), { code: "B1B_FORCED" });
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_walk_session WHERE id = $1", [sessionId])).rows[0].n, 0);
  assert.equal((await walkAudit("v2_walk.session_started", sessionId)).length, 0);
  const session = await walk.start(jobId, start);
  assert.deepEqual(await walk.start(jobId, start), session);
  assert.equal((await walkAudit("v2_walk.session_started", sessionId)).length, 1);

  const note = entryCommand(sessionId, 1, { kind: "note", text: "Fictional B1B walk rollback proof" }, new Date());
  await assert.rejects(failingWalk.record(jobId, note), { code: "B1B_FORCED" });
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_walk_entry WHERE session_id = $1", [sessionId])).rows[0].n, 0);
  assert.equal((await walkAudit("v2_walk.entry_recorded", sessionId)).length, 0);
  const saved = await walk.record(jobId, note);
  assert.deepEqual(await walk.record(jobId, note), saved);
  const events = await walkAudit("v2_walk.entry_recorded", sessionId);
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.references.commandId, note.commandId);
  assert.equal(events[0].actorRef, `membership:${owner.membershipId}`);
  assert.ok(!JSON.stringify(events).includes(note.entry.text));
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_walk_entry WHERE session_id = $1", [sessionId])).rows[0].n, 1);
});

// must stay the last test: it signs the cached builder out
// V2-E5A (Q02 part 1): same-firm double-booking check. Read-only: matches on the crew record only.
const clashApp = sessionId => createWorkspaceApplication({ pool: runtime, sessionId }).planClashes;
const jobTitle = async id => (await admin.query("SELECT title FROM app.job WHERE id = $1", [id])).rows[0].title;
const writeCounts = async () => (await admin.query(`SELECT (SELECT count(*)::int FROM app.audit_event) AS events,
  (SELECT count(*)::int FROM app.v2_work_plan) AS plans, (SELECT count(*)::int FROM app.v2_work_plan_edit) AS edits`)).rows[0];
async function bookedPlan(crewId, date, localPart = "builder") {
  const draft = await draftForPlan(undefined, undefined, localPart);
  const plan = await draft.read();
  const [task] = plan.tasks;
  await draft.edit(planEdit(plan, task, { assigneeRef: crewId }));
  await draft.edit(planEdit(await draft.read(), task, { scheduledDate: date }));
  return { ...draft, task };
}

test("E5A: one crew record booked on the same day on two jobs reports the clash on both; moving a day clears it", async () => {
  const { sessionId } = await signIn("builder");
  const tiler = await crewApp(sessionId).record(crewCommand({ displayName: "Tia Fictional" }));
  const first = await bookedPlan(tiler.crewId, "2027-03-01");
  const second = await bookedPlan(tiler.crewId, "2027-03-01");
  const clashes = clashApp(sessionId);
  const before = await writeCounts();
  const forFirst = await clashes.read(first.draftJob);
  const forSecond = await clashes.read(second.draftJob);
  assert.deepEqual(await writeCounts(), before, "the check writes nothing and appends no audit event");
  assert.deepEqual(forFirst, { version: "v2-plan-clashes.v1", jobId: first.draftJob, tasks: [{ scopeItemId: first.task.scopeItemId,
    taskKey: first.task.key, scheduledDate: "2027-03-01", clashes: [{ jobTitle: await jobTitle(second.draftJob), scheduledDate: "2027-03-01" }] }] });
  assert.deepEqual(forSecond.tasks.map(task => [task.scopeItemId, task.taskKey, task.clashes]), [[second.task.scopeItemId,
    second.task.key, [{ jobTitle: await jobTitle(first.draftJob), scheduledDate: "2027-03-01" }]]]);
  assert.doesNotMatch(JSON.stringify(forFirst), new RegExp(`${second.draftJob}|${tiler.crewId}|Tia`, "u"),
    "the other job is named by title and date only");

  // A valid mixed-case id names the same job, and gets the same answer under the id it asked with.
  const shouted = first.draftJob.toUpperCase();
  assert.deepEqual(await clashes.read(shouted), { ...forFirst, jobId: shouted });
  const { cookies } = await signIn("builder");
  const overHttp = await request(`/api/v2-backend/jobs/${shouted}/plan-clashes`, { cookies });
  assert.equal(overHttp.status, 200);
  assert.deepEqual((await overHttp.json()).tasks, forFirst.tasks);

  await second.edit(planEdit(await second.read(), second.task, { scheduledDate: "2027-03-02" }));
  assert.deepEqual((await clashes.read(first.draftJob)).tasks, []);
  assert.deepEqual((await clashes.read(second.draftJob)).tasks, []);
});

test("E5A: free text never matches, and the check never creates a plan", async () => {
  const { sessionId } = await signIn("builder");
  const fresh = await draftForPlan();
  const plans = async () => (await admin.query("SELECT count(*)::int AS count FROM app.v2_work_plan WHERE job_id = $1",
    [fresh.draftJob])).rows[0].count;
  assert.deepEqual((await clashApp(sessionId).read(fresh.draftJob)).tasks, []);
  assert.equal(await plans(), 0, "reading clashes before the Plan screen opens generates nothing");
  // Two jobs with the same typed name on the same day: no crew record, so no clash.
  for (const draft of [fresh, await draftForPlan()]) {
    const plan = await draft.read();
    await draft.edit(planEdit(plan, plan.tasks[0], { assignee: "Tia Fictional" }));
    await draft.edit(planEdit(await draft.read(), plan.tasks[0], { scheduledDate: "2027-03-05" }));
  }
  assert.deepEqual((await clashApp(sessionId).read(fresh.draftJob)).tasks, []);
});

test("E5A: the second firm's same-named crew on the same day gives no clash and no data", async () => {
  const owner = await signIn("builder");
  const outsider = await signIn("second-builder");
  const mine = await crewApp(owner.sessionId).record(crewCommand({ displayName: "Tia Fictional" }));
  const theirs = await crewApp(outsider.sessionId).record(crewCommand({ displayName: "Tia Fictional" }));
  const ours = await bookedPlan(mine.crewId, "2027-03-10");
  const other = await bookedPlan(theirs.crewId, "2027-03-10", "second-builder");
  assert.deepEqual((await clashApp(owner.sessionId).read(ours.draftJob)).tasks, []);
  assert.deepEqual((await clashApp(outsider.sessionId).read(other.draftJob)).tasks, []);
  // The second firm cannot read the first firm's job through the check at all.
  await assert.rejects(clashApp(outsider.sessionId).read(ours.draftJob), { code: "NOT_FOUND" });
  // Even with a raw query in its own firm context, none of the first firm's plan edits are visible.
  const { context } = await authenticatePracticeSession(runtime, outsider.sessionId);
  const { rowCount } = await withTenant(runtime, context, db => db.$client.query(
    "SELECT FROM app.v2_work_plan_edit WHERE job_id = $1", [ours.draftJob]));
  assert.equal(rowCount, 0);
  // A second booking in the first firm still clashes, so the empty result above is the firm boundary, not a miss.
  const again = await bookedPlan(mine.crewId, "2027-03-10");
  assert.deepEqual((await clashApp(owner.sessionId).read(ours.draftJob)).tasks[0].clashes,
    [{ jobTitle: await jobTitle(again.draftJob), scheduledDate: "2027-03-10" }]);
});

// V2-E4: the afternoon check. Fixed at 3pm London on Thursday 10 Dec 2026, so tomorrow is Friday 11 Dec.
const e4Now = new Date("2026-12-10T15:00:00Z");
async function e4Fixture(localPart = "builder") {
  const { sessionId, cookies, csrfToken } = await signIn(localPart);
  const apps = createWorkspaceApplication({ pool: runtime, sessionId });
  const tiler = await apps.crewContacts.record(crewCommand({ displayName: "Tia Fictional E4" }));
  const draft = await draftForPlan(undefined, undefined, localPart);
  const [tile, hall, shelf] = draft.lines;
  const plan0 = await draft.read();
  const prepare = plan0.tasks.find(task => task.key === "tiling-prepare");
  const decorate = plan0.tasks.find(task => task.key === "decorating-prepare");
  const edit = async (task, changes) => draft.edit(planEdit(await draft.read(), task, changes));
  // A later, ready task for the same crew: a custom joinery task with no predecessor.
  await edit({ scopeItemId: shelf.scopeItemId, key: customTaskKey }, { position: 5, trade: "joiner", durationMinutes: 120 });
  const shelfTask = (await draft.read()).tasks.find(task => task.scopeItemId === shelf.scopeItemId);
  for (const task of [prepare, decorate, shelfTask]) await edit(task, { assigneeRef: tiler.crewId });
  await edit(prepare, { scheduledDate: "2026-12-11" });
  await edit(decorate, { scheduledDate: "2026-12-11" });
  await edit(shelfTask, { scheduledDate: "2026-12-14" });
  // Tiling needs 6 packs and has none: a known shortfall.
  const [{ version }] = await apps.measurements.read(draft.draftJob, { ...measurementQuery, scopeItemId: tile.scopeItemId });
  await apps.measurements.save(draft.draftJob, { version: "v2-measurement-command.v1", scopeItemId: tile.scopeItemId,
    commandId: randomUUID(), expectedVersion: version, quantity: "6", unit: "m²", confirmed: true });
  await apps.materialsEnquiry.saveLine(draft.draftJob, { version: "v2-material-line-command.v1", commandId: randomUUID(),
    scopeItemId: tile.scopeItemId, lineKey: "e4-tiles", expectedVersion: 0,
    changes: { ...tilesLine, packSize: { quantity: "1", unit: "m²" }, wastageMultiplier: "1" } });
  // The hall's preparation waits on a delivery date nobody has answered yet.
  const delivery = await apps.openFacts.command(draft.draftJob, logFact({ scopeItemId: hall.scopeItemId,
    planTask: { quoteRevisionId: plan0.quoteRevisionId, taskKey: "decorating-prepare" },
    owner: { kind: "merchant", name: "Fictional Paint Merchant" }, neededBy: "2026-12-10",
    detail: { kind: "merchant_delivery_date", item: "Fictional hall paint" } }));
  return { ...draft, apps, sessionId, cookies, csrfToken, tiler, tile, hall, shelf, prepare, decorate, shelfTask, delivery };
}

test("E4: tomorrow shows blocked, waiting and a same-crew swap; the swap moves both dates once and a stale replay is refused", async () => {
  const fixture = await e4Fixture();
  const { apps, draftJob, prepare, decorate, shelfTask } = fixture;
  const before = await writeCounts();
  const check = await apps.afternoonCheck.read(draftJob, e4Now);
  assert.deepEqual(await writeCounts(), before, "the check writes nothing and appends no audit event");
  const plan = await fixture.read();
  const swap = { withScopeItemId: shelfTask.scopeItemId, withTaskKey: customTaskKey, withTitle: shelfTask.title,
    fromDate: "2026-12-14", toDate: "2026-12-11", planVersion: plan.version };
  assert.deepEqual(check, { version: "v2-afternoon-check.v1", jobId: draftJob, planVersion: plan.version, planMade: true,
    quoteRevisionId: plan.quoteRevisionId,
    workday: "2026-12-11", calendar: "known", calendarName: "England and Wales calendar", tasks: [
      { scopeItemId: prepare.scopeItemId, taskKey: "tiling-prepare", title: prepare.title, state: "blocked",
        reasons: ["6 packs of Fictional white metro tile still needed"], swap },
      { scopeItemId: decorate.scopeItemId, taskKey: "decorating-prepare", title: decorate.title, state: "waiting",
        reasons: ["Materials not listed yet: Dust sheets, Filler", "Waiting for a delivery date: Fictional hall paint"], swap },
    ] });
  assert.doesNotMatch(JSON.stringify(check), new RegExp(`${fixture.tiler.crewId}|Tia Fictional`, "u"), "no crew names or ids");

  const command = { version: "v2-afternoon-check-swap.v1", scopeItemId: prepare.scopeItemId, taskKey: "tiling-prepare",
    withScopeItemId: shelfTask.scopeItemId, withTaskKey: customTaskKey, quoteRevisionId: plan.quoteRevisionId, planVersion: plan.version };
  const receipts = await apps.afternoonCheck.applySwap(draftJob, command, e4Now);
  assert.deepEqual(receipts.map(receipt => receipt.version), [plan.version + 1, plan.version + 2]);
  const moved = await fixture.read();
  const dateOf = (task, view = moved) => view.tasks.find(item => item.scopeItemId === task.scopeItemId && item.key === task.key).scheduledDate;
  assert.equal(dateOf(shelfTask), "2026-12-11");
  assert.equal(dateOf(prepare), "2026-12-14");
  assert.equal(dateOf(decorate), "2026-12-11");
  const { rows: [{ edits }] } = await admin.query(`SELECT count(*)::int AS edits FROM app.v2_work_plan_edit
    WHERE job_id = $1 AND changes ? 'scheduledDate' AND expected_version >= $2`, [draftJob, plan.version]);
  assert.equal(edits, 2, "one edit per moved task");
  // Replaying with the old plan version is the existing conflict, and moves nothing.
  const writes = await writeCounts();
  await assert.rejects(apps.afternoonCheck.applySwap(draftJob, command, e4Now), { code: "WORK_PLAN_VERSION_CONFLICT" });
  assert.deepEqual(await writeCounts(), writes);
  const after = await apps.afternoonCheck.read(draftJob, e4Now);
  assert.deepEqual(after.tasks.map(row => [row.taskKey, row.state]), [["decorating-prepare", "waiting"], [customTaskKey, "ready"]]);

  // Over HTTP: the route reads the same check, and a swap needs a trusted origin and a fresh version.
  const http = await json(await request(`/api/v2-backend/jobs/${draftJob}/afternoon-check`, { cookies: fixture.cookies }));
  assert.equal(http.version, "v2-afternoon-check.v1");
  assert.equal(http.jobId, draftJob);
  await json(await request(`/api/v2-backend/jobs/${draftJob}/afternoon-check`, { cookies: fixture.cookies, csrf: fixture.csrfToken,
    body: command }), 409);
});

test("E4: answering the open delivery fact clears its reason; the task still waits on materials nobody has listed", async () => {
  const { apps, draftJob, delivery } = await e4Fixture();
  const state = async () => (await apps.afternoonCheck.read(draftJob, e4Now)).tasks
    .find(row => row.taskKey === "decorating-prepare");
  assert.equal((await state()).state, "waiting");
  await apps.openFacts.command(draftJob, factCommand({ action: "answer", factId: delivery.factId, expectedVersion: 1,
    answer: { kind: "merchant_delivery_date", deliveryDate: "2026-12-11" } }));
  const answered = await state();
  assert.deepEqual({ state: answered.state, reasons: answered.reasons }, { state: "waiting",
    reasons: ["Materials not listed yet: Dust sheets, Filler"] });
  // A job-wide access question (no scope item) holds every task on the workday, and the shelf stops being a swap partner.
  await apps.openFacts.command(draftJob, logFact({ owner: { kind: "customer" }, neededBy: "2026-12-10",
    detail: { kind: "access", need: "Who lets the crew in on Friday?" } }));
  const held = await apps.afternoonCheck.read(draftJob, e4Now);
  assert.deepEqual(held.tasks.map(row => [row.taskKey, row.state, row.reasons.at(-1), Boolean(row.swap)]), [
    ["tiling-prepare", "blocked", "Waiting to confirm access: Who lets the crew in on Friday?", false],
    ["decorating-prepare", "waiting", "Waiting to confirm access: Who lets the crew in on Friday?", false],
  ]);
});

test("E4: the second firm sees none of the first firm's tasks, facts, stock or crew, and is never offered its crew", async () => {
  const ours = await e4Fixture();
  const outsider = await signIn("second-builder");
  const theirApps = createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId });
  await assert.rejects(theirApps.afternoonCheck.read(ours.draftJob, e4Now), { code: "NOT_FOUND" });
  await assert.rejects(theirApps.afternoonCheck.applySwap(ours.draftJob, { version: "v2-afternoon-check-swap.v1",
    scopeItemId: ours.prepare.scopeItemId, taskKey: "tiling-prepare", withScopeItemId: ours.shelfTask.scopeItemId,
    withTaskKey: customTaskKey, quoteRevisionId: (await ours.read()).quoteRevisionId, planVersion: (await ours.read()).version }, e4Now),
    { code: "NOT_FOUND" });
  // The second firm's own job, planned with its own crew: its check never names or proposes the first firm's crew.
  const theirs = await e4Fixture("second-builder");
  const check = await theirs.apps.afternoonCheck.read(theirs.draftJob, e4Now);
  assert.equal(check.tasks.length, 2);
  assert.deepEqual(check.tasks.map(row => row.swap?.withScopeItemId), [theirs.shelfTask.scopeItemId, theirs.shelfTask.scopeItemId]);
  assert.doesNotMatch(JSON.stringify(check), new RegExp(`${ours.draftJob}|${ours.tiler.crewId}|${ours.shelfTask.scopeItemId}|Fictional hall paint.*${ours.delivery.factId}`, "u"));
  // A crew ref to the first firm's record is not crew at all in the second firm's check.
  const plan = await theirs.read();
  const shelf = plan.tasks.find(task => task.scopeItemId === theirs.shelfTask.scopeItemId);
  await assert.rejects(theirs.edit(planEdit(plan, shelf, { assigneeRef: ours.tiler.crewId })), { code: "WORK_PLAN_INVALID_EDIT" });
  // The first firm's check is unchanged by the second firm's activity.
  assert.equal((await ours.apps.afternoonCheck.read(ours.draftJob, e4Now)).tasks.length, 2);
});

// Issues a booked draft's quote through the app's own commands, as the acceptance test does.
async function issuedBooking(booked) {
  const { sessionId, cookies, csrfToken } = await signIn("builder");
  const { parties, quote } = createWorkspaceApplication({ pool: runtime, sessionId });
  const party = await parties.view({ sessionId }, booked.draftJob);
  const email = "customer@jobguard-v2.invalid";
  await parties.command({ sessionId }, booked.draftJob, {
    version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(),
    expectedJobRevision: party.jobRevision, expectedBindingId: null,
    customer: { version: "customer.v1", type: "person", name: "Fictional Clash Customer", email, phone: "+447700900046" },
    customerRef: null, site: { version: "site.v1", addressLines: ["9 Pretend Row"], town: "Sampleford", postcode: "ZY1 0AA" },
    savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
    payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
  });
  const { view: { documentId, documentVersion, contentHash } } = await quote.preview(booked.draftJob, {
    version: "quote-preview-command.v1", recipient: email });
  await quote.issue(booked.draftJob, { version: "quote-send-command.v1", commandId: randomUUID(), documentId, contentHash,
    recipient: email });
  await json(await request(`/api/jobs/${booked.draftJob}/quotes/delivery/execute`, {
    cookies, body: { version: "quote-execute-command.v1", documentId, mode: "success" } }));
  const target = { documentId, documentVersion, documentHash: contentHash };
  const dispose = kind => quote.disposition(booked.draftJob, { ...target, version: "quote-disposition-command.v1",
    commandId: randomUUID(), kind, occurredAt: new Date().toISOString() });
  const accept = () => quote.accept(booked.draftJob, { ...target, version: "quote-acceptance-command.v1",
    commandId: randomUUID(), statedCustomerName: "Fictional Clash Customer", statedMethod: "verbal",
    acceptedAt: new Date().toISOString() });
  const activate = async () => json(await request(`/api/jobs/${booked.draftJob}/quotes/activation`,
    { cookies, csrf: csrfToken, body: switchLive() }));
  return { dispose, accept, activate };
}

test("E5A: a lost job and a cancelled acceptance book no one; accepting again books the crew again", async () => {
  const { sessionId } = await signIn("builder");
  const tiler = await crewApp(sessionId).record(crewCommand({ displayName: "Tia Fictional" }));
  const own = await bookedPlan(tiler.crewId, "2027-03-20");
  const declined = await bookedPlan(tiler.crewId, "2027-03-20");
  const accepted = await bookedPlan(tiler.crewId, "2027-03-20");
  const titlesFor = async job => ((await clashApp(sessionId).read(job.draftJob)).tasks[0]?.clashes ?? [])
    .map(clash => clash.jobTitle);
  const clashTitles = () => titlesFor(own);
  const [declinedTitle, acceptedTitle] = [await jobTitle(declined.draftJob), await jobTitle(accepted.draftJob)];
  assert.deepEqual(await clashTitles(), [declinedTitle, acceptedTitle].sort((a, b) => a.localeCompare(b)));

  await (await issuedBooking(declined)).dispose("declined");
  assert.deepEqual(await clashTitles(), [acceptedTitle], "a lost job books no one");

  const quote = await issuedBooking(accepted);
  await quote.accept();
  assert.deepEqual(await clashTitles(), [acceptedTitle], "an accepted job still books its crew");
  assert.deepEqual(await titlesFor(accepted), [await jobTitle(own.draftJob)]);
  const plans = async () => (await admin.query("SELECT count(*)::int AS n FROM app.v2_work_plan WHERE job_id = $1",
    [accepted.draftJob])).rows[0].n;
  const kept = await plans();
  await quote.dispose("acceptance_cancelled");
  assert.deepEqual(await clashTitles(), [], "a cancelled acceptance books no one");
  assert.deepEqual(await titlesFor(accepted), [], "and its own card clears too");
  assert.equal(await plans(), kept, "its plan is kept");
  assert.equal((await accepted.read()).tasks[0].assigneeRef, tiler.crewId, "and so is its booking");
  await quote.accept();
  assert.deepEqual(await clashTitles(), [acceptedTitle], "accepting again books the crew again");
  assert.deepEqual(await titlesFor(accepted), [await jobTitle(own.draftJob)]);
});

test("E5A: a closed live job books no one on either card, and its plan is kept", async () => {
  const { sessionId } = await signIn("builder");
  const { workState } = createWorkspaceApplication({ pool: runtime, sessionId });
  const tiler = await crewApp(sessionId).record(crewCommand({ displayName: "Tia Fictional" }));
  const own = await bookedPlan(tiler.crewId, "2027-03-25");
  const live = await bookedPlan(tiler.crewId, "2027-03-25");
  const quote = await issuedBooking(live);
  await quote.accept();
  await quote.activate();
  const titlesFor = async job => ((await clashApp(sessionId).read(job.draftJob)).tasks[0]?.clashes ?? [])
    .map(clash => clash.jobTitle);
  const [ownTitle, liveTitle] = [await jobTitle(own.draftJob), await jobTitle(live.draftJob)];
  assert.deepEqual([await titlesFor(own), await titlesFor(live)], [[liveTitle], [ownTitle]], "a live job books its crew");
  const command = async (action, fields) => {
    const state = await workState.get(live.draftJob);
    return workState.command(live.draftJob, { version: "job-work-state-command.v1", commandId: randomUUID(),
      expectedRevision: (state.events.at(-1)?.sequence ?? 0) + state.links.length, action, ...fields(state) });
  };
  const closed = await command("close", () => ({ reason: "cancelled_by_customer", note: "Fictional customer cancelled the work" }));
  assert.equal(closed.events.at(-1).kind, "closed");
  assert.deepEqual([await titlesFor(own), await titlesFor(live)], [[], []], "a closed job books no one, on either card");
  assert.equal((await live.read()).tasks[0].assigneeRef, tiler.crewId, "its plan and booking are kept");
  // Reopening needs capacity admission, which the practice sandbox does not have yet, so the job stays
  // closed and still books no one. The check reads the latest closed or reopened event, so a reopened
  // job counts again once reopening is admitted.
  await assert.rejects(command("reopen", () => ({ closeEventId: closed.events.at(-1).id })),
    { code: "CAPACITY_ADMISSION_UNAVAILABLE" });
  assert.deepEqual([await titlesFor(own), await titlesFor(live)], [[], []]);
});

// Later packets append GET routes to builderGetRoutes in test/refusals.mjs.
// V2-Q92 (migration 2095): the practice firm's own price book fills in quote prices the builder did not say.
import { PriceBookRepository } from "../../packages/db/dist/index.js";
const rateTable = "app.v2_price_book_rate";
const rateCommand = (changes = {}) => ({ version: "price-book-rate.v1", commandId: randomUUID(), rateId: randomUUID(),
  expectedRevision: 0, kind: "item", name: "Double socket", trade: "Electrics", unit: "each", pencePerUnit: 6500, ...changes });
const bookApp = sessionId => createWorkspaceApplication({ pool: runtime, sessionId }).priceBook;
const rateEvents = async rateId => (await admin.query(`SELECT tenant_id, actor_ref, event_type, payload FROM app.audit_event
  WHERE subject_type = 'price_book_rate' AND subject_ref = $1 ORDER BY sequence`, [rateId])).rows;
const rateInsert = `INSERT INTO ${rateTable} (tenant_id, firm_key, rate_id, revision, previous_revision, command_id, kind, name,
  trade, unit, pence_per_unit, markup_basis_points, retired, actor_membership_id)`;

test("Q92: rates are forced to their own firm in the shared practice tenant and the second firm's real tenant", async () => {
  const owner = await signIn("builder");
  const outsider = await signIn("second-builder");
  const mine = await bookApp(owner.sessionId).record(rateCommand());
  const { rows: [acl] } = await admin.query(`SELECT
    relrowsecurity AND relforcerowsecurity AS forced, relowner::regrole::text AS owner,
    has_table_privilege('jobguard_runtime',oid,'SELECT') AS can_read,
    has_table_privilege('jobguard_runtime',oid,'INSERT') AS can_insert,
    has_table_privilege('jobguard_runtime',oid,'UPDATE,DELETE,TRUNCATE') AS can_mutate,
    has_table_privilege('jobguard_identity',oid,'SELECT,INSERT,UPDATE,DELETE') AS identity_access,
    has_table_privilege('jobguard_worker',oid,'SELECT,INSERT,UPDATE,DELETE') AS worker_access,
    has_table_privilege('jobguard_infrastructure',oid,'SELECT,INSERT,UPDATE,DELETE') AS infra_access
    FROM pg_class WHERE oid=$1::regclass`, [rateTable]);
  assert.deepEqual(acl, { forced: true, owner: "jobguard_migration", can_read: true, can_insert: true, can_mutate: false,
    identity_access: false, worker_access: false, infra_access: false });

  const { context: shared } = await authenticatePracticeSession(runtime, outsider.sessionId);
  assert.equal(shared.tenantId, DEMO_TENANT_ID, "both firms' practice sessions share one backing tenant");
  const { rows: [row] } = await admin.query(`SELECT tenant_id, firm_key FROM ${rateTable} WHERE rate_id = $1`, [mine.rateId]);
  assert.equal(row.tenant_id, DEMO_TENANT_ID);
  assert.ok(!(await bookApp(outsider.sessionId).list({ version: "price-book-query.v1" })).some(rate => rate.rateId === mine.rateId));
  // The outsider's book never prices from the owner's rate.
  const socketLine = { description: "Fit six double sockets", unit: "socket", trade: "Electrics", unitPricePence: null };
  assert.equal((await bookApp(outsider.sessionId).price([socketLine]))[0].source, "needs_price");
  for (const scope of [shared, outsider.realContext]) {
    const query = (sql, params) => withTenant(runtime, scope, db => db.$client.query(sql, params));
    assert.equal((await query(`SELECT * FROM ${rateTable} WHERE rate_id = $1`, [mine.rateId])).rowCount, 0);
    assert.equal((await query(`SELECT * FROM ${rateTable}`)).rows.filter(r => r.firm_key === row.firm_key).length, 0);
    await assert.rejects(query(`${rateInsert} VALUES ($1, $2, $3, 1, NULL, $4, 'item', 'Copy', 'Electrics', 'each', 1, 0, false, $5)`,
      [row.tenant_id, row.firm_key, randomUUID(), randomUUID(), mine.actorMembershipId]),
    { code: "42501", message: /row-level security policy/u });
    await assert.rejects(query(`UPDATE ${rateTable} SET pence_per_unit = 1 WHERE rate_id = $1`, [mine.rateId]), { code: "42501" });
    await assert.rejects(query(`DELETE FROM ${rateTable} WHERE rate_id = $1`, [mine.rateId]), { code: "42501" });
  }
  // Nor can a raw insert give another firm's rateId a later revision: it must name a predecessor in its own firm.
  for (const previous of [null, 1]) {
    await assert.rejects(withTenant(runtime, shared, async db => {
      const { rows: [{ key }] } = await db.$client.query("SELECT app.current_firm_profile_key() AS key");
      return db.$client.query(`${rateInsert} VALUES ($1, $2, $3, 2, $4, $5, 'item', 'Copy', 'Electrics', 'each', 1, 0, false, $6)`,
        [DEMO_TENANT_ID, key, mine.rateId, previous, randomUUID(), mine.actorMembershipId]);
    }), { code: previous === null ? "23514" : "23503" });
  }
  // The second firm cannot take over the rateId either: it is refused as stale, never revealed.
  await assert.rejects(bookApp(outsider.sessionId).record(rateCommand({ rateId: mine.rateId })), { code: "PRICE_BOOK_VERSION_CONFLICT" });
  await assert.rejects(bookApp(outsider.sessionId).record(rateCommand({ rateId: mine.rateId, expectedRevision: 1 })),
    { code: "PRICE_BOOK_VERSION_CONFLICT" });
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  const own = (sql, params) => withTenant(runtime, context, db => db.$client.query(sql, params));
  assert.equal((await own(`SELECT * FROM ${rateTable} WHERE rate_id = $1`, [mine.rateId])).rowCount, 1);
  await assert.rejects(own(`UPDATE ${rateTable} SET pence_per_unit = 1 WHERE rate_id = $1`, [mine.rateId]), { code: "42501" });
  await assert.rejects(own(`DELETE FROM ${rateTable} WHERE rate_id = $1`, [mine.rateId]), { code: "42501" });
});

test("Q92: the book prices unsaid lines, a said price wins, an unmatched line needs a price, and a change is a new revision", async () => {
  const owner = await signIn("builder");
  const book = bookApp(owner.sessionId);
  for (const bad of [{ pencePerUnit: 0 }, { pencePerUnit: -1 }, { pencePerUnit: 12.5 }, { pencePerUnit: 10_000_001 }, { markupBasisPoints: 1000 },
    { kind: "labour", unit: "m2" }, { trade: "Gardening" }, { name: " " }]) {
    await assert.rejects(book.record(rateCommand(bad)), { code: "PRICE_BOOK_INVALID" });
  }
  // The database refuses the same rules when the app check is bypassed.
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  const first = await book.record(rateCommand({ kind: "labour", name: "Tiling day", trade: "Tiling", unit: "day", pencePerUnit: 20000 }));
  const { rows: [{ firm_key: firmKey }] } = await admin.query(`SELECT firm_key FROM ${rateTable} WHERE rate_id = $1`, [first.rateId]);
  for (const [kind, unit, pence, markup] of [["item", "each", 0, 0], ["item", "each", -1, 0], ["item", "each", 1, 100], ["labour", "m2", 1, 0],
    ["material", "each", 10_000_001, 0], ["material", "each", 1, 50_001]]) {
    await assert.rejects(withTenant(runtime, context, db => db.$client.query(`${rateInsert}
      VALUES ($1, $2, $3, 1, NULL, $4, $5, 'Raw', 'Tiling', $6, $7, $8, false, $9)`,
    [DEMO_TENANT_ID, firmKey, randomUUID(), randomUUID(), kind, unit, pence, markup, first.actorMembershipId])), { code: "23514" });
  }
  const adhesive = await book.record(rateCommand({ kind: "material", name: "Tile adhesive bag", trade: "Tiling", unit: "bag",
    pencePerUnit: 1099, markupBasisPoints: 1500 }));
  const lines = [
    { description: "Tiling the bathroom walls", unit: "days", trade: "Tiling", unitPricePence: null },
    { description: "Four tile adhesive bags", unit: "bags", trade: "Tiling", unitPricePence: null },
    { description: "Tiling the bathroom walls", unit: "days", trade: "Tiling", unitPricePence: 25000 },
    { description: "Grout and silicone", unit: null, trade: "Tiling", unitPricePence: null },
  ];
  assert.deepEqual(await book.price(lines), [
    { source: "price_book", unitPricePence: 20000, rate: { rateId: first.rateId, revision: 1, name: "Tiling day" } },
    { source: "price_book", unitPricePence: 1264, rate: { rateId: adhesive.rateId, revision: 1, name: "Tile adhesive bag" } },
    { source: "said", unitPricePence: 25000 },
    { source: "needs_price", unitPricePence: null, reason: "several_items" },
  ]);

  // A new price is the next revision; the first is kept unchanged and pricing reads the current one.
  const raised = await book.record(rateCommand({ rateId: first.rateId, expectedRevision: 1, kind: "labour", name: "Tiling day",
    trade: "Tiling", unit: "day", pencePerUnit: 22000 }));
  assert.equal(raised.revision, 2);
  const { rows } = await admin.query(`SELECT revision, previous_revision, pence_per_unit FROM ${rateTable} WHERE rate_id = $1
    ORDER BY revision`, [first.rateId]);
  assert.deepEqual(rows, [{ revision: 1, previous_revision: null, pence_per_unit: 20000 },
    { revision: 2, previous_revision: 1, pence_per_unit: 22000 }]);
  assert.equal((await book.price([lines[0]]))[0].unitPricePence, 22000);
  await assert.rejects(book.record(rateCommand({ rateId: first.rateId, expectedRevision: 1 })), { code: "PRICE_BOOK_VERSION_CONFLICT" });
  // Taking a rate out of the book leaves its lines needing a price again.
  await book.record(rateCommand({ rateId: first.rateId, expectedRevision: 2, kind: "labour", name: "Tiling day", trade: "Tiling",
    unit: "day", pencePerUnit: 22000, retired: true }));
  assert.ok(!(await book.list({ version: "price-book-query.v1" })).some(rate => rate.rateId === first.rateId));
  assert.deepEqual(await book.price([lines[0]]), [{ source: "needs_price", unitPricePence: null, reason: "no_rate" }]);
  await assert.rejects(book.list({ version: "price-book-query.v2" }), { code: "PRICE_BOOK_INVALID" });
  // Leave the book as this test found it, so a second run on the same database meets no extra adhesive rate.
  await book.record(rateCommand({ rateId: adhesive.rateId, expectedRevision: 1, kind: "material", name: "Tile adhesive bag",
    trade: "Tiling", unit: "bag", pencePerUnit: 1099, markupBasisPoints: 1500, retired: true }));
});

test("audit-chain: packages/db/src/v2-price-book-repository.ts#PriceBookRepository.record", async () => {
  const owner = await signIn("builder");
  const book = bookApp(owner.sessionId);
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  const command = rateCommand({ name: "Fused spur" });
  const rate = await book.record(command);
  const [event, ...extra] = await rateEvents(command.rateId);
  assert.equal(extra.length, 0, "audit-chain: event");
  assert.equal(event.event_type, "v2.price_book.rate_recorded");
  assert.equal(event.tenant_id, DEMO_TENANT_ID);
  assert.equal(event.actor_ref, `membership:${rate.actorMembershipId}`);
  assert.deepEqual(event.payload.references, { ...event.payload.references, commandId: command.commandId, rateId: command.rateId,
    expectedRevision: "0", revision: "1" });
  assert.match(event.payload.hashes.rate, /^[a-f0-9]{64}$/u);
  assert.doesNotMatch(JSON.stringify(event.payload), /Fused|spur|6500|Electrics/u, "no prices or names in the payload");

  assert.deepEqual(await book.record(command), rate);
  await Promise.all([book.record(command), book.record(command)]);
  assert.equal((await rateEvents(command.rateId)).length, 1, "audit-chain: replay");
  await assert.rejects(book.record({ ...command, pencePerUnit: 1 }), { code: "PRICE_BOOK_COMMAND_CONFLICT" });

  const next = rateCommand({ rateId: command.rateId, expectedRevision: 1, name: "Fused spur", pencePerUnit: 7000 });
  await assert.rejects(new PriceBookRepository(failingAuditPool(runtime)).record(context, owner.sessionId, next), { code: "FORCED" });
  const { rows: [{ count }] } = await admin.query(`SELECT count(*)::int AS count FROM ${rateTable} WHERE command_id = $1`,
    [next.commandId]);
  assert.equal(count, 0, "audit-chain: rollback");
  assert.equal((await rateEvents(command.rateId)).length, 1, "audit-chain: rollback");
  assert.equal((await book.record(next)).revision, 2);
  assert.equal((await rateEvents(command.rateId)).length, 2);
  await verifyTenantChain(DEMO_TENANT_ID);
});

// V2-Q140 (DF-9): a customer and site saved on one job are offered again on the firm's next job ("same customer?"),
// reused by id only after a yes, and never offered to another firm, even with the same name and postcode.
test("Q140 DF-9: a saved customer and site are offered on the firm's next job, reused by id after a yes, and never to another firm", async () => {
  const customer = { version: "customer.v1", type: "person", name: "Fictional Repeat Customer", email: "repeat-customer@jobguard-v2.invalid" };
  const site = { version: "site.v1", addressLines: ["7 Pretend Parade"], town: "Sampleford", postcode: "ZY3 0QQ" };
  const saveFresh = async (parties, job, extra = {}) => {
    const view = await parties.view(job);
    return parties.command(job, { version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(),
      expectedJobRevision: view.jobRevision, expectedBindingId: null, customer, customerRef: null, site,
      savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
      payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false, ...extra });
  };
  const { draftJob: firstJob, sessionId } = await draftForPlan();
  const { draftJob: nextJob, sessionId: sameFirm } = await draftForPlan();
  assert.equal(sameFirm, sessionId, "both jobs belong to one firm");
  const firm = sid => { const app = createWorkspaceApplication({ pool: runtime, sessionId: sid }).parties;
    return { view: job => app.view({ sessionId: sid }, job), command: (job, body) => app.command({ sessionId: sid }, job, body) }; };
  const parties = firm(sessionId);
  await saveFresh(parties, firstJob);
  const saved = await parties.view(firstJob);

  // The firm's next job is offered the saved pair; asking changes nothing.
  const before = await parties.view(nextJob);
  assert.equal(before.current, null);
  assert.ok(before.pairs.some(pair => pair.customerId === saved.currentIds.customerId && pair.siteId === saved.currentIds.siteId));
  for (const pair of before.pairs) assert.ok(before.customers.some(c => c.id === pair.customerId) && before.sites.some(s => s.id === pair.siteId), "only listed ids");
  const proposals = sameCustomerProposals(before, { name: "fictional repeat customer", postcode: "zy30qq", addressLine: "", unit: "" });
  assert.equal(proposals.length, 1);
  assert.equal((await parties.view(nextJob)).current, null, "viewing a proposal saves nothing");

  // Yes: the same customer and site ids are bound; no new customer or site row is made.
  const rowCount = async () => (await admin.query(`SELECT (SELECT count(*) FROM app.customer)::int AS c, (SELECT count(*) FROM app.site)::int AS s`)).rows[0];
  const rowsBefore = await rowCount();
  const [{ customer: chosen, site: place }] = proposals;
  await saveFresh(parties, nextJob, { customer: chosen.customer,
    customerRef: { id: chosen.id, revisionId: chosen.revisionId, expectedRevision: chosen.revision },
    site: place.site, reuseSiteId: place.id, expectedReuseRevisionId: place.revisionId, confirmSamePlace: true });
  const after = await parties.view(nextJob);
  assert.deepEqual([after.currentIds.customerId, after.currentIds.siteId], [saved.currentIds.customerId, saved.currentIds.siteId]);
  assert.equal(after.current.customerRevisionId, saved.current.customerRevisionId, "an unchanged customer keeps its revision");
  assert.deepEqual(await rowCount(), rowsBefore, "reuse adds no customer or site rows");

  // Another firm with the same name and postcode is never offered firm A's customer, and can't bind it.
  const { draftJob: otherJob, sessionId: otherFirm } = await draftForPlan(undefined, undefined, "second-builder");
  assert.notEqual(otherFirm, sessionId);
  const other = firm(otherFirm);
  const outsider = await other.view(otherJob);
  assert.deepEqual(outsider.pairs, []);
  assert.equal(outsider.customers.some(c => c.id === saved.currentIds.customerId), false);
  assert.equal(outsider.sites.some(s => s.id === saved.currentIds.siteId), false);
  assert.deepEqual(sameCustomerProposals(outsider, { name: customer.name, postcode: site.postcode, addressLine: "", unit: "" }), []);
  await assert.rejects(saveFresh(other, otherJob, { customer: chosen.customer,
    customerRef: { id: chosen.id, revisionId: chosen.revisionId, expectedRevision: chosen.revision },
    site: place.site, reuseSiteId: place.id, expectedReuseRevisionId: place.revisionId, confirmSamePlace: true }), { code: "NOT_FOUND" });
  assert.equal((await other.view(otherJob)).current, null, "the refused reuse saved nothing");
  // Firm B saving its own customer with the same details makes its own rows, which firm A is never offered.
  await saveFresh(other, otherJob);
  const mine = await other.view(otherJob);
  assert.notEqual(mine.currentIds.customerId, saved.currentIds.customerId);
  const firmAView = await parties.view(firstJob);
  assert.equal(firmAView.customers.some(c => c.id === mine.currentIds.customerId), false);
  assert.equal(firmAView.pairs.some(pair => pair.customerId === mine.currentIds.customerId), false);
});

// V2-Q127: a pasted price list's confirmed rows are added as new rates in one go, all or nothing, replay-safe.
const importCommand = (rates, importId = randomUUID()) => ({ version: "price-book-import.v1", importId, rates });
const importedRate = (changes = {}) => ({ kind: "item", name: "Imported socket", trade: "Electrics", unit: "each", pencePerUnit: 6500,
  markupBasisPoints: 0, ...changes });
/** Letters only, so each run's names are new to the book and a rerun on the same database meets no duplicate. */
const runWord = () => randomUUID().replace(/[^a-f]/gu, "").slice(0, 8).padEnd(8, "a");
const retireAll = (book, rates) => Promise.all(rates.map(rate => book.record(rateCommand({ rateId: rate.rateId, expectedRevision: rate.revision,
  kind: rate.kind, name: rate.name, trade: rate.trade, unit: rate.unit, pencePerUnit: rate.pencePerUnit,
  markupBasisPoints: rate.markupBasisPoints, retired: true }))));

test("Q127: an imported list is added to its own firm only, all at once, and a resend adds nothing", async () => {
  const owner = await signIn("builder");
  const outsider = await signIn("second-builder");
  const book = bookApp(owner.sessionId), theirs = bookApp(outsider.sessionId);
  const word = runWord();
  const command = importCommand([importedRate({ name: `Socket ${word}` }),
    importedRate({ kind: "material", name: `Plaster ${word}`, trade: "Plastering", unit: "Bag", pencePerUnit: 950, markupBasisPoints: 2000 }),
    importedRate({ kind: "labour", name: `Tiling ${word} day`, trade: "Tiling", unit: "day", pencePerUnit: 20000 })]);
  const added = await book.importRates(command);
  assert.deepEqual(added.map(rate => [rate.name, rate.unit, rate.revision, rate.pencePerUnit]),
    [[`Socket ${word}`, "each", 1, 6500], [`Plaster ${word}`, "bag", 1, 950], [`Tiling ${word} day`, "day", 1, 20000]]);
  const listed = await book.list({ version: "price-book-query.v1" });
  assert.ok(added.every(rate => listed.some(entry => entry.rateId === rate.rateId)));
  // Priced from the book like any typed rate, net of VAT, with the material's markup applied once.
  assert.deepEqual((await book.price([{ description: `Supply plaster ${word}`, unit: "bag", trade: "Plastering", unitPricePence: null }]))
    .map(line => line.unitPricePence), [1140]);

  // The same import sent again (an answer lost on the way back) returns the same rates and adds no row or event.
  const count = async () => (await admin.query(`SELECT count(*)::int AS n FROM ${rateTable} WHERE rate_id = ANY($1::uuid[])`,
    [added.map(rate => rate.rateId)])).rows[0].n;
  assert.deepEqual((await book.importRates(command)).map(rate => rate.rateId), added.map(rate => rate.rateId));
  await Promise.all([book.importRates(command), book.importRates(command)]);
  assert.equal(await count(), 3);
  // The same import id with different rows is refused, never half-applied.
  await assert.rejects(book.importRates({ ...command, rates: [{ ...command.rates[0], pencePerUnit: 1 }, ...command.rates.slice(1)] }),
    { code: "PRICE_BOOK_COMMAND_CONFLICT" });
  await assert.rejects(book.importRates({ ...command, rates: command.rates.slice(0, 2) }), { code: "PRICE_BOOK_COMMAND_CONFLICT" });
  assert.equal(await count(), 3);

  // The second firm sees none of it, prices nothing from it, and the same import id in its own book is its own import.
  const outsiderList = await theirs.list({ version: "price-book-query.v1" });
  assert.ok(!outsiderList.some(entry => added.some(rate => rate.rateId === entry.rateId)));
  assert.equal((await theirs.price([{ description: `Fit socket ${word}`, unit: "each", trade: "Electrics", unitPricePence: null }]))[0].source,
    "needs_price");
  const outsiderAdded = await theirs.importRates(command);
  assert.ok(outsiderAdded.every(rate => !added.some(mine => mine.rateId === rate.rateId)), "ids are per firm, so nothing is shared or refused");
  const { context: shared } = await authenticatePracticeSession(runtime, outsider.sessionId);
  for (const scope of [shared, outsider.realContext]) {
    const rows = await withTenant(runtime, scope, db => db.$client.query(`SELECT * FROM ${rateTable} WHERE rate_id = ANY($1::uuid[])`,
      [added.map(rate => rate.rateId)]));
    assert.equal(rows.rowCount, 0);
  }
  await retireAll(book, added);
  await retireAll(theirs, outsiderAdded);
});

test("Q127: a list with a price already in the book, a repeated row or a bad row adds nothing at all", async () => {
  const owner = await signIn("builder");
  const book = bookApp(owner.sessionId);
  const word = runWord();
  const kept = await book.record(rateCommand({ name: `Spur ${word}` }));
  const before = (await admin.query(`SELECT count(*)::int AS n FROM ${rateTable}`)).rows[0].n;
  const fresh = importedRate({ name: `Switch ${word}` });
  for (const [rates, code] of [
    // Already in the book, written differently (plural, case, spacing).
    [[fresh, importedRate({ name: `  spurs ${word.toUpperCase()} ` })], "PRICE_BOOK_IMPORT_DUPLICATE"],
    [[fresh, { ...fresh, pencePerUnit: 7000 }], "PRICE_BOOK_IMPORT_DUPLICATE"],
    [[fresh, importedRate({ kind: "labour", name: `Fitter ${word}`, unit: "m2" })], "PRICE_BOOK_INVALID"],
    [[fresh, importedRate({ name: `Board ${word}`, markupBasisPoints: 1000 })], "PRICE_BOOK_INVALID"],
    [[fresh, importedRate({ name: `Board ${word}`, pencePerUnit: 0 })], "PRICE_BOOK_INVALID"],
    [[fresh, importedRate({ name: `Board ${word}`, trade: "Gardening" })], "PRICE_BOOK_INVALID"],
    [[], "PRICE_BOOK_INVALID"],
    [Array.from({ length: 501 }, (_, i) => importedRate({ name: `Board ${word} ${"a".repeat(i % 50)}` })), "PRICE_BOOK_INVALID"],
  ]) await assert.rejects(book.importRates(importCommand(rates)), { code });
  assert.equal((await admin.query(`SELECT count(*)::int AS n FROM ${rateTable}`)).rows[0].n, before, "nothing was added");
  // Retired rates are not in the book, so the same price can be imported again after it was taken out.
  await retireAll(book, [kept]);
  const back = await book.importRates(importCommand([importedRate({ name: `Spur ${word}` })]));
  assert.equal(back.length, 1);
  await retireAll(book, back);
});

test("audit-chain: packages/db/src/v2-price-book-repository.ts#PriceBookRepository.importRates", async () => {
  const owner = await signIn("builder");
  const book = bookApp(owner.sessionId);
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  const word = runWord();
  const command = importCommand([importedRate({ name: `Fan ${word}` }), importedRate({ name: `Cooker switch ${word}` })]);
  const added = await book.importRates(command);
  for (const rate of added) {
    const [event, ...extra] = await rateEvents(rate.rateId);
    assert.equal(extra.length, 0, "audit-chain: event");
    assert.equal(event.event_type, "v2.price_book.rate_recorded");
    assert.equal(event.tenant_id, DEMO_TENANT_ID);
    assert.equal(event.actor_ref, `membership:${rate.actorMembershipId}`);
    assert.deepEqual(event.payload.references, { ...event.payload.references, rateId: rate.rateId, expectedRevision: "0", revision: "1",
      importId: command.importId });
    assert.doesNotMatch(JSON.stringify(event.payload), new RegExp(`${word}|6500|Electrics`, "u"), "no prices or names in the payload");
  }
  await book.importRates(command);
  for (const rate of added) assert.equal((await rateEvents(rate.rateId)).length, 1, "audit-chain: replay");

  const failing = importCommand([importedRate({ name: `Shaver socket ${word}` })]);
  await assert.rejects(new PriceBookRepository(failingAuditPool(runtime)).importRates(context, owner.sessionId, failing), { code: "FORCED" });
  assert.ok(!(await book.list({ version: "price-book-query.v1" })).some(rate => rate.name === `Shaver socket ${word}`), "audit-chain: rollback");
  const after = await book.importRates(failing);
  assert.equal((await rateEvents(after[0].rateId)).length, 1);
  await verifyTenantChain(DEMO_TENANT_ID);
  await retireAll(book, [...added, ...after]);
});

// V2-Q93 (migration 2117): a quote line priced from the firm's book is saved through the usual quote save and says
// its rate came from the book; a line the book cannot price stays open and blocks sending.
test("Q93: a book price saves as price_book provenance with its observation, and an open line blocks sending", async () => {
  const { draftJob, sessionId, lines, save } = await draftForPlan(["Electrics", "Tiling"], ["Fit twin USB sockets", "Tile the kitchen"]);
  const book = bookApp(sessionId);
  // A name no other test records, so this book has exactly one rate for the line.
  const socket = await book.record(rateCommand({ name: "Twin USB socket", trade: "Electrics", unit: "each", pencePerUnit: 6500 }));
  const asked = lines.map(line => ({ description: line.description, unit: line.unit, trade: line.category, unitPricePence: null }));
  const priced = await book.price(asked);
  assert.deepEqual(priced, [
    { source: "price_book", unitPricePence: 6500, rate: { rateId: socket.rateId, revision: 1, name: "Twin USB socket" } },
    { source: "needs_price", unitPricePence: null, reason: "no_rate" },
  ]);
  // The line's quantity travels with it: a spoken count prices the line only when it is that quantity.
  const counted = [{ ...asked[0], description: "Fit 3 twin USB sockets", quantity: "3" }, { ...asked[0], description: "Fit 3 twin USB sockets", quantity: "1" }];
  assert.deepEqual((await book.price(counted)).map(line => line.source), ["price_book", "needs_price"]);
  // A labour line's numbers must be its quantity too: three days said, one day quantified, needs a price.
  const sparky = await book.record(rateCommand({ kind: "labour", name: "Spark tester day", trade: "Electrics", unit: "day", pencePerUnit: 30000 }));
  const days = (quantity) => ({ description: "3 Spark tester days", unit: "days", trade: "Electrics", unitPricePence: null, quantity });
  assert.deepEqual((await book.price([days("3"), days("1"), days(null)])).map(line => line.source), ["price_book", "needs_price", "needs_price"]);
  await book.record(rateCommand({ rateId: sparky.rateId, expectedRevision: 1, kind: "labour", name: "Spark tester day", trade: "Electrics",
    unit: "day", pencePerUnit: 30000, retired: true }));
  const fromBook = [{ ...lines[0], unitRatePence: 6500, rateProvenance: "price_book" }, { ...lines[1], unitRatePence: null, rateProvenance: null }];
  const saved = await save(1, fromBook);
  const open = saved.revisions.at(-1);
  assert.equal(open.revision, 2);
  assert.deepEqual(open.lines.map(line => [line.rateProvenance, line.unitRatePence]), [["price_book", 6500], [null, null]]);
  assert.equal(open.issuable, false);
  assert.ok(open.blockers.some(blocker => blocker.code === "missing_rate"));
  const { rows: observed } = await admin.query(`SELECT provenance, rate_principal_pence FROM app.rate_book_observation
    WHERE job_id = $1 AND scope_item_id = $2 AND provenance = 'price_book'`, [draftJob, lines[0].scopeItemId]);
  assert.deepEqual(observed, [{ provenance: "price_book", rate_principal_pence: "6500" }]);
  // Pricing the open line by hand makes the revision's total the sum of its priced lines.
  const done = (await save(2, [fromBook[0], { ...lines[1], unitRatePence: 9500, rateProvenance: "entered" }])).revisions.at(-1);
  assert.equal(done.netPence, 6500 + 9500);
  assert.ok(!done.blockers.some(blocker => blocker.code === "missing_rate"));
  // The database still refuses any other source of a rate.
  const { rows: checks } = await admin.query(`SELECT conrelid::regclass::text AS relation, pg_get_constraintdef(oid) AS definition
    FROM pg_constraint WHERE conname IN ('quote_line_rate_provenance_check', 'rate_book_observation_provenance_check') ORDER BY 1`);
  assert.deepEqual(checks.map(row => row.relation), ["app.quote_line", "app.rate_book_observation"]);
  for (const { definition } of checks) assert.match(definition, /'entered'.*'suggestion_accepted'.*'price_book'/u);
  await book.record(rateCommand({ rateId: socket.rateId, expectedRevision: 1, name: "Twin USB socket", trade: "Electrics", unit: "each",
    pencePerUnit: 6500, retired: true }));
});

// Q99 V2-CUST-LINK (2103): the practice customer link, its parity with main, its refusals and its knock-on reach.
const q99Routines = customerLinkRoutines;
// Main's owner, SECURITY DEFINER, config and grants for the six, read from main's live catalog before 2103 (30 Nov).
const q99Authority = {
  "app.demo_issue_customer_link": ["jobguard_migration", true, ["search_path=pg_catalog"],
    "{jobguard_migration=X/jobguard_migration,jobguard_runtime=X/jobguard_migration}"],
  "identity.customer_portal_use": ["jobguard_migration", true, ["search_path=pg_catalog"],
    "{jobguard_migration=X/jobguard_migration,jobguard_identity=X/jobguard_migration,jobguard_binding_owner=X/jobguard_migration}"],
  "identity.customer_portal_quote": ["jobguard_migration", true, ["search_path=pg_catalog"],
    "{jobguard_migration=X/jobguard_migration,jobguard_identity=X/jobguard_migration}"],
  "app.lp11_open_customer_scope": ["jobguard_session_lookup", true, ["search_path=pg_catalog, pg_temp"],
    "{jobguard_session_lookup=X/jobguard_session_lookup,jobguard_migration=X/jobguard_session_lookup,jobguard_binding_owner=X/jobguard_session_lookup}"],
  "identity.extra_customer_use": ["jobguard_migration", true, ["search_path=pg_catalog"],
    "{jobguard_migration=X/jobguard_migration,jobguard_identity=X/jobguard_migration,jobguard_binding_owner=X/jobguard_migration}"],
  "app.lp11_open_extra_customer": ["jobguard_session_lookup", true, ["search_path=pg_catalog, pg_temp"],
    "{jobguard_session_lookup=X/jobguard_session_lookup,jobguard_migration=X/jobguard_session_lookup,jobguard_binding_owner=X/jobguard_session_lookup}"],
};
const q99Sql = readFileSync(new URL("../../packages/db/migrations/2103_v2_customer_link.sql", import.meta.url), "utf8");
const q99Refused = { code: "42501" };
const q99Hash = value => createHash("sha256").update(value).digest("hex");
const q99Customer = { version: "customer.v1", type: "person", name: "Fictional Link Customer",
  email: "customer@jobguard-v2.invalid", phone: "+447700900042" };

async function q99Catalog(name) {
  const { rows: [row] } = await admin.query(`SELECT p.prosrc, p.proowner::regrole::text AS owner, p.prosecdef, p.proconfig,
    p.proacl::text AS acl FROM pg_proc p WHERE p.oid = $1::regproc`, [name]);
  return row;
}

// The identity login runs every customer routine, as CustomerSigninApplication does.
async function q99Identity(sql, values) {
  const db = await admin.connect();
  try {
    await db.query("BEGIN");
    await db.query("SET LOCAL ROLE jobguard_identity");
    const result = await db.query(sql, values);
    await db.query("COMMIT");
    return result.rows[0]?.result;
  } catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
}

// A quoting V2 job with a sent quote and a .invalid customer, ready for "Get practice customer link".
async function q99Quote(localPart = "builder") {
  const { draftJob: job } = await draftForPlan(undefined, undefined, localPart);
  const { sessionId, cookies } = await signIn(localPart);
  const { parties, quote } = createWorkspaceApplication({ pool: runtime, sessionId });
  const before = await parties.view({ sessionId }, job);
  await parties.command({ sessionId }, job, {
    version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(),
    expectedJobRevision: before.jobRevision, expectedBindingId: null, customer: q99Customer, customerRef: null,
    site: { version: "site.v1", addressLines: ["7 Make-Believe Lane"], town: "Sampleford", postcode: "ZY1 0AA" },
    savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
    payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
  });
  const { view: { documentId, contentHash } } = await quote.preview(job, { version: "quote-preview-command.v1", recipient: q99Customer.email });
  await quote.issue(job, { version: "quote-send-command.v1", commandId: randomUUID(), documentId, contentHash, recipient: q99Customer.email });
  const delivered = await json(await request(`/api/jobs/${job}/quotes/delivery/execute`, {
    cookies, body: { version: "quote-execute-command.v1", documentId, mode: "success" },
  }));
  assert.equal(delivered.status, "simulated_delivery");
  const { rows: [{ customer_id: customerId, tenant_id: tenantId }] } = await admin.query(`SELECT b.customer_id, b.tenant_id
    FROM app.job_party_current pc JOIN app.job_party_binding b ON (b.tenant_id, b.job_id, b.id) = (pc.tenant_id, pc.job_id, pc.binding_id)
    WHERE pc.job_id = $1`, [job]);
  return { job, tenantId, customerId, documentId, contentHash, sessionId, cookies, localPart };
}

const q99Issue = (w, { cookies = w.cookies, documentId = w.documentId } = {}) => request(`/api/jobs/${w.job}/shadow-demo/customer-link`, {
  cookies, body: { version: "shadow-guide-customer-link.v1", customerId: w.customerId, documentId },
});
function q99Credential(path) {
  const [tenantId, jobId, customerId, token] = path.split("#")[1].split("/");
  return { tenantId, jobId, customerId, token };
}
async function q99SignIn(k) {
  const response = await request("/api/customer-portal/signin", {
    body: { version: "customer-signin.v1", tenantId: k.tenantId, jobId: k.jobId, customerId: k.customerId, token: k.token },
  });
  if (response.status !== 200) return { status: response.status, body: await response.json() };
  const cookie = response.headers.getSetCookie()[0].split(";", 1)[0];
  const session = cookie.slice("jobguard_customer=".length);
  return { status: 200, cookie, session, digest: identity.provider.digest(`customer-session:${session}`) };
}
const q99Read = (cookie, jobId) => request("/api/customer-portal/quote", { cookies: cookie, body: { version: "customer-quote-read.v1", jobId } });
async function q99Linked(localPart = "builder") {
  const w = await q99Quote(localPart);
  const issued = await json(await q99Issue(w));
  const k = q99Credential(issued.path);
  const signedIn = await q99SignIn(k);
  assert.equal(signedIn.status, 200);
  return { ...w, issued, k, ...signedIn };
}
const q99Issuer = async grant => (await admin.query("SELECT identity_membership_id FROM app.v2_customer_link_issuer WHERE grant_id = $1", [grant])).rows[0]?.identity_membership_id;
const q99Accept = (cookie, view) => request("/api/customer-portal/quote-accept", { cookies: cookie, body: {
  version: "customer-quote-acceptance.v1", commandId: randomUUID(), jobId: view.jobId, expectedJobRevision: view.jobRevision,
  target: { kind: "quote", id: view.quote.id, revision: view.quote.revision, hash: view.quote.hash } } });
// Counted like effectCounts: worker cron ticks and the worker's own re-enqueues (discover_outbox re-enqueues
// execute_outbox for every pending outbox row each minute) are not the app's, so a window crossing a minute
// boundary no longer counts them; any job an app or test role enqueues still counts.
const q99Enqueued = async () => (await admin.query(`SELECT count(*)::int AS n FROM graphile_worker.v2_seed_enqueue_log
  WHERE NOT cron AND enqueued_by <> ALL($1::name[])`, [WORKER_ROLES])).rows[0].n;
const q99Grants = async job => (await admin.query("SELECT count(*)::int AS n FROM app.customer_portal_grant WHERE job_id = $1", [job])).rows[0].n;
const q99Effects = async () => (await admin.query(`SELECT
  (SELECT count(*)::int FROM app.action_outbox) AS outbox,
  (SELECT count(*)::int FROM app.quote_acceptance) AS acceptances,
  (SELECT count(*)::int FROM app.customer_payment) AS payments,
  (SELECT count(*)::int FROM app.customer_invoice) AS invoices,
  (SELECT count(*)::int FROM app.customer_credit_note) AS credits,
  (SELECT count(*)::int FROM app.command_receipt) AS receipts,
  (SELECT count(*)::int FROM app.audit_event) AS audits`)).rows[0];

test("Q99 parity: the live V2 catalog holds main's six bodies with only the predicate changed, and main's owners and grants", async () => {
  for (const name of q99Routines) {
    const live = await q99Catalog(name);
    assert.equal(live.prosrc, expectedV2Body(name), name);
    assert.deepEqual([live.owner, live.prosecdef, live.proconfig, live.acl], q99Authority[name], name);
  }
  // The practice link never calls the issuer, so 2103 leaves it as main has it.
  assert.equal((await q99Catalog("app.customer_portal_issuer")).prosrc, mainDefinition("app.customer_portal_issuer").body);
  // Round 1: the grant check is main's body plus the issuing-builder recheck, with main's owner, config and grants.
  const current = await q99Catalog(issuerRoutine);
  assert.equal(current.prosrc, expectedIssuerBody());
  assert.deepEqual([current.owner, current.prosecdef, current.proconfig], ["jobguard_migration", false, ["search_path=pg_catalog"]]);
  // The issuer table is reachable by no application role; only 2103's routines read or write it.
  for (const role of ["jobguard_runtime", "jobguard_identity", "jobguard_migration", "jobguard_worker"]) {
    assert.equal((await admin.query("SELECT has_table_privilege($1, 'app.v2_customer_link_issuer', 'SELECT,INSERT,UPDATE,DELETE') AS ok", [role])).rows[0].ok, false, role);
  }
});

test("Q99: 2103 does nothing outside the V2 database and is safe to run twice", async () => {
  const before = await Promise.all(q99Routines.map(q99Catalog));
  await admin.query(q99Sql);
  await admin.query(q99Sql);
  assert.deepEqual(await Promise.all(q99Routines.map(q99Catalog)), before);
  const probe = `jobguard_q99_outside_${randomUUID().slice(0, 8)}`;
  await admin.query(`CREATE DATABASE ${probe}`);
  try {
    const outside = new Pool({ connectionString: Object.assign(new URL(migrationUrl), { pathname: `/${probe}` }).href, max: 1 });
    try {
      // On any other database the gate returns before touching anything. Main's databases always hold app.job.
      await outside.query("CREATE SCHEMA app; CREATE TABLE app.job (id uuid)");
      await outside.query(q99Sql);
      assert.equal((await outside.query("SELECT count(*)::int AS n FROM pg_proc WHERE prosrc LIKE '%jobguard_v2_local%'")).rows[0].n, 0);
    } finally { await outside.end(); }
  } finally { await admin.query(`DROP DATABASE ${probe}`); }
});

test("Q99: a V2 practice job issues a customer link; the customer signs in, reads the issued quote and accepts it", async () => {
  const w = await q99Quote();
  const response = await q99Issue(w);
  const issued = await json(response);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual({ ...issued, path: undefined }, { version: "shadow-guide-customer-link-issued.v1", path: undefined,
    delivery: "simulated_delivery", realExternalActions: 0 });
  const k = q99Credential(issued.path);
  assert.deepEqual([k.tenantId, k.jobId, k.customerId], [DEMO_TENANT_ID, w.job, w.customerId]);
  const { rows: [grant] } = await admin.query(`SELECT g.*, o.adapter, o.recipient, o.status, o.immutable_content
    FROM app.customer_portal_grant g JOIN app.action_outbox o ON (o.tenant_id, o.id) = (g.tenant_id, g.outbox_id) WHERE g.job_id = $1`, [w.job]);
  assert.equal(grant.quote_document_id, w.documentId);
  assert.equal(grant.quote_document_hash, w.contentHash);
  assert.equal(grant.token_digest, identity.provider.digest(`customer-link:${k.token}`));
  // Round 1: the grant names the shared practice membership, and 2103 records the builder who actually issued it.
  assert.equal(await q99Issuer(grant.id), (await signIn(w.localPart)).membershipId);
  // Nothing is sent: the fake email row keeps only a reference (never the link) and the V2 worker has no fake_email adapter.
  assert.deepEqual([grant.adapter, grant.recipient], ["fake_email", q99Customer.email]);
  assert.ok(!grant.immutable_content.includes(k.token));
  await settleQueue();
  assert.equal((await admin.query("SELECT status FROM app.action_outbox WHERE id = $1", [grant.outbox_id])).rows[0].status, "pending");

  const signedIn = await q99SignIn(k);
  assert.equal(signedIn.status, 200);
  // A used link refuses.
  assert.deepEqual(await q99SignIn(k), { status: 401, body: { code: "CUSTOMER_REFUSED" } });
  const view = await json(await q99Read(signedIn.cookie, w.job));
  assert.equal(view.version, "customer-quote-view.v1");
  assert.deepEqual([view.quote.id, view.quote.hash], [w.documentId, w.contentHash]);
  assert.equal(view.quote.document.customer.email, q99Customer.email);
  // The builder's quote route stays closed to the customer cookie.
  const closed = await request(`/api/jobs/${w.job}/quotes`, { cookies: signedIn.cookie });
  assert.deepEqual([closed.status, await closed.json()], [401, { code: "UNAUTHENTICATED" }]);
  const command = { version: "customer-quote-acceptance.v1", commandId: randomUUID(), jobId: w.job, expectedJobRevision: view.jobRevision,
    target: { kind: "quote", id: view.quote.id, revision: view.quote.revision, hash: view.quote.hash } };
  const accepted = await json(await request("/api/customer-portal/quote-accept", { cookies: signedIn.cookie, body: command }));
  assert.deepEqual([accepted.version, accepted.method], ["customer-quote-accepted.v1", "customer_authenticated"]);
  const { rows: [job] } = await admin.query("SELECT status, accepted_quote_version_id FROM app.job WHERE id = $1", [w.job]);
  assert.deepEqual(job, { status: "accepted", accepted_quote_version_id: w.documentId });
  const { rows: [acceptance] } = await admin.query("SELECT acceptance_kind, stated_method FROM app.quote_acceptance WHERE job_id = $1", [w.job]);
  assert.deepEqual(acceptance, { acceptance_kind: "customer_authenticated", stated_method: "customer_portal" });
  // The builder sees the authenticated acceptance on its own quote read.
  const builderView = await createWorkspaceApplication({ pool: runtime, sessionId: w.sessionId }).quote.acceptanceView(w.job);
  assert.match(JSON.stringify(builderView), /"customer_portal"/u);
});

test("#1132 + Q99: a customer signed in through the V2 link sees the rooms, the bathroom as one figure, and no bathroom line prices", async () => {
  const localPart = "builder";
  const { app, jobId: job, ids, save, preview } = await sqeQuote(localPart, q99Customer.email);
  await save(0, sqeLayout()(ids));
  const { view: { documentId, contentHash } } = await preview();
  const { cookies } = await signIn(localPart);
  await app.quote.issue(job, { version: "quote-send-command.v1", commandId: randomUUID(), documentId, contentHash, recipient: q99Customer.email });
  const delivered = await json(await request(`/api/jobs/${job}/quotes/delivery/execute`, {
    cookies, body: { version: "quote-execute-command.v1", documentId, mode: "success" } }));
  assert.equal(delivered.status, "simulated_delivery");
  const { rows: [{ customer_id: customerId }] } = await admin.query(`SELECT b.customer_id
    FROM app.job_party_current pc JOIN app.job_party_binding b ON (b.tenant_id, b.job_id, b.id) = (pc.tenant_id, pc.job_id, pc.binding_id)
    WHERE pc.job_id = $1`, [job]);
  const issued = await json(await q99Issue({ job, customerId, documentId, cookies }));
  const signedIn = await q99SignIn(q99Credential(issued.path));
  assert.equal(signedIn.status, 200);
  const view = await json(await q99Read(signedIn.cookie, job));
  assert.deepEqual([view.quote.id, view.quote.hash], [documentId, contentHash]);
  const { sections, lines } = view.quote.document;
  assert.deepEqual(sections.map(room => [room.name, room.mode, room.totalPence]), [["Bathroom", "room_total", 130000], ["Kitchen", "itemised", undefined], ["Hallway", "itemised", undefined]]);
  const bathroom = new Set(sections[0].scopeItemIds);
  assert.ok(lines.filter(line => bathroom.has(line.scopeItemId)).every(line => !("netPence" in line)), "bathroom lines carry no price of their own");
  assert.ok(lines.filter(line => !bathroom.has(line.scopeItemId)).every(line => Number.isInteger(line.netPence)));
});
test("fourth desktop review P1-4: a flat quote issued before the upgrade reopens as the same document and takes the customer's acceptance", async () => {
  const { app, jobId: job, save, preview } = await sqeQuote("builder", q99Customer.email);
  await save(0);
  const first = await preview();
  assert.equal(first.document.sections, undefined);
  // Set-up only: the preview as the build before round 10 froze it (no layout mark), written with triggers off.
  const { pdfLayout: _layout, ...legacy } = first.document;
  const hash = createHash("sha256").update(renderQuotePdf(quoteDocumentV1.parse(legacy))).digest("hex");
  const setup = await admin.connect();
  try {
    await setup.query("BEGIN");
    await setup.query("SET LOCAL session_replication_role = replica");
    await setup.query("UPDATE app.quote_document_version SET snapshot=$2, content_hash=$3, object_version_id=$4 WHERE id=$1", [first.view.documentId, JSON.stringify(legacy), hash, hash]);
    await setup.query("COMMIT");
  } catch (error) { await setup.query("ROLLBACK"); throw error; } finally { setup.release(); }
  const { cookies } = await signIn("builder");
  await app.quote.issue(job, { version: "quote-send-command.v1", commandId: randomUUID(), documentId: first.view.documentId, contentHash: hash, recipient: q99Customer.email });
  assert.equal((await json(await request(`/api/jobs/${job}/quotes/delivery/execute`, {
    cookies, body: { version: "quote-execute-command.v1", documentId: first.view.documentId, mode: "success" } }))).status, "simulated_delivery");
  // Fifth desktop review P1-5: the firm then edits its contact email; the sent copy still reopens as it was sent.
  const { sessionId } = await signIn("builder");
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const profiles = new FirmProfileRepository(runtime);
  const { profile } = await profiles.read(context);
  assert.ok(profile && profile.contactEmail === first.document.issuer.email, "the edit below changes the issuer a new preview would freeze");
  await profiles.save(context, { ...profile, contactEmail: "new-contact@jobguard-v2.invalid" });
  try {
  const reopened = await preview();
  assert.equal(reopened.view.documentId, first.view.documentId, "the issued document is reopened, not remade");
  assert.equal(reopened.view.contentHash, hash);
  assert.equal(reopened.document.issuer.email, legacy.issuer.email);
  // The customer's link still opens the copy they were sent.
  const { rows: [{ customer_id: customerId }] } = await admin.query(`SELECT b.customer_id
    FROM app.job_party_current pc JOIN app.job_party_binding b ON (b.tenant_id, b.job_id, b.id) = (pc.tenant_id, pc.job_id, pc.binding_id)
    WHERE pc.job_id = $1`, [job]);
  const signedIn = await q99SignIn(q99Credential((await json(await q99Issue({ job, customerId, documentId: first.view.documentId, cookies }))).path));
  assert.equal(signedIn.status, 200);
  const seen = await json(await q99Read(signedIn.cookie, job));
  assert.deepEqual([seen.quote.id, seen.quote.hash], [first.view.documentId, hash]);
  await app.quote.accept(job, { version: "quote-acceptance-command.v1", commandId: randomUUID(), documentId: first.view.documentId,
    documentVersion: legacy.documentVersion, documentHash: hash, statedCustomerName: "Fictional Link Customer", statedMethod: "verbal", acceptedAt: new Date().toISOString() });
  assert.equal((await admin.query("SELECT accepted_quote_version_id FROM app.job WHERE id = $1", [job])).rows[0].accepted_quote_version_id, first.view.documentId);
  } finally { await profiles.save(context, profile); }
});
test("sixth desktop review P1-6: a sent copy passed over by a newer version is not reopened; a fresh preview is made for approval", async () => {
  const email = "customer@jobguard-v2.invalid";
  const { app, jobId: job, ids, save, preview } = await sqeQuote("builder", email);
  await save(0, sqeLayout("itemised")(ids));
  const first = await preview();
  const { cookies } = await signIn("builder");
  await app.quote.issue(job, { version: "quote-send-command.v1", commandId: randomUUID(), documentId: first.view.documentId, contentHash: first.view.contentHash, recipient: email });
  assert.equal((await json(await request(`/api/jobs/${job}/quotes/delivery/execute`, {
    cookies, body: { version: "quote-execute-command.v1", documentId: first.view.documentId, mode: "success" } }))).status, "simulated_delivery");
  // Before anyone else's preview, the sent copy is the one reopened.
  assert.equal((await preview()).view.documentId, first.view.documentId);
  const other = await app.quote.preview(job, { version: "quote-preview-command.v1", recipient: "second-builder@jobguard-v2.invalid" });
  assert.notEqual(other.view.documentId, first.view.documentId);
  const again = await preview();
  assert.ok(![first.view.documentId, other.view.documentId].includes(again.view.documentId), "a fresh preview, not the passed-over sent copy");
  assert.ok(again.view.documentVersion > other.view.documentVersion);
  // The fresh preview is then the one reopened, so repeat previews don't mint new versions.
  const repeat = await preview();
  assert.equal(repeat.view.documentId, again.view.documentId);
  assert.equal(repeat.view.documentVersion, again.view.documentVersion);
});
test("Q99 refusals: other firm, other session, bad digest, oversized or non-.invalid content, revoked or expired, other job", async () => {
  const w = await q99Quote();
  const second = await signIn("second-builder");
  // Another firm in the shared practice tenant can't issue a link for this firm's job.
  const foreign = await q99Issue(w, { cookies: second.cookies });
  assert.notEqual(foreign.status, 200);
  assert.equal(await q99Grants(w.job), 0);
  // Round 1 (desktop review P2 #4): the repository gets exactly what the app sends. The job is owned by the firm's
  // canonical owner digest; the builder's own cookie digest is the issuing credential. A control below succeeds
  // with these same inputs, so each refusal is for the named reason and not for job ownership.
  const { context, digest: firm } = await authenticatePracticeSession(runtime, w.sessionId);
  const repository = new ShadowDemoGuideRepository(runtime);
  const reference = (suffix = "a".repeat(43)) => `customer-quote-signin-reference.v1:${DEMO_TENANT_ID}/${w.job}/${w.customerId}/${w.documentId}/${suffix}`;
  const builder = q99Hash(w.sessionId);
  const call = (digest, linkDigest, content, credential = builder) =>
    repository.issueCustomerLink(context, w.job, w.customerId, digest, linkDigest, content, credential);
  assert.notEqual(firm, builder, "a linked job is owned by the firm's digest, not the browser's");
  // Another firm's owner digest.
  const otherFirm = (await authenticatePracticeSession(runtime, second.sessionId)).digest;
  await assert.rejects(call(otherFirm, q99Hash(randomUUID()), reference()), q99Refused);
  await assert.rejects(call(firm, "not-a-digest", reference()), q99Refused);
  await assert.rejects(call(firm, q99Hash(randomUUID()), reference("x".repeat(5000))), q99Refused);
  await assert.rejects(call(firm, q99Hash(randomUUID()), `customer-signin-reference.v1:${DEMO_TENANT_ID}/${w.job}/${w.customerId}/${"a".repeat(43)}`), q99Refused);
  // No issuing builder, a malformed one, or another firm's builder.
  await assert.rejects(call(firm, q99Hash(randomUUID()), reference(), null), q99Refused);
  await assert.rejects(call(firm, q99Hash(randomUUID()), reference(), "not-a-digest"), q99Refused);
  await assert.rejects(call(firm, q99Hash(randomUUID()), reference(), q99Hash(second.sessionId)), q99Refused);
  // A non-.invalid recipient: point the bound customer revision at a real-looking address for this check only.
  const { rows: [bound] } = await admin.query(`SELECT b.customer_revision_id FROM app.job_party_current pc
    JOIN app.job_party_binding b ON (b.tenant_id, b.job_id, b.id) = (pc.tenant_id, pc.job_id, pc.binding_id) WHERE pc.job_id = $1`, [w.job]);
  const swapEmail = async email => {
    const db = await admin.connect();
    try {
      await db.query("BEGIN"); await db.query("SET LOCAL session_replication_role = 'replica'");
      await db.query("UPDATE app.customer_revision SET payload = jsonb_set(payload, '{email}', to_jsonb($2::text)) WHERE id = $1", [bound.customer_revision_id, email]);
      await db.query("COMMIT");
    } catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
  };
  await swapEmail("customer@example.com");
  try { await assert.rejects(call(firm, q99Hash(randomUUID()), reference()), q99Refused); }
  finally { await swapEmail(q99Customer.email); }
  // A revoked practice session can't issue.
  await admin.query("UPDATE control_plane.practice_session SET revoked_at = clock_timestamp() WHERE token_digest = $1", [builder]);
  try { assert.notEqual((await q99Issue(w)).status, 200); }
  finally { await admin.query("UPDATE control_plane.practice_session SET revoked_at = NULL WHERE token_digest = $1", [builder]); }
  assert.equal(await q99Grants(w.job), 0);
  // The control: the same repository inputs, with this firm's digest and this builder, issue a grant.
  const control = await call(firm, q99Hash(randomUUID()), reference());
  assert.equal(await q99Issuer(control), (await signIn(w.localPart)).membershipId);
  // Clear the one-a-minute limit for the next issue; the next issue revokes the control grant anyway.
  await admin.query("UPDATE app.customer_portal_grant SET issued_at = issued_at - interval '2 minutes', expires_at = expires_at - interval '2 minutes' WHERE id = $1", [control]);

  // An expired link refuses; a revoked one refuses.
  const issued = await json(await q99Issue(w));
  const k = q99Credential(issued.path);
  await admin.query("UPDATE app.customer_portal_grant SET issued_at = issued_at - interval '1 hour', expires_at = expires_at - interval '1 hour' WHERE job_id = $1", [w.job]);
  assert.equal((await q99SignIn(k)).status, 401);
  await admin.query("UPDATE app.customer_portal_grant SET issued_at = issued_at + interval '1 hour', expires_at = expires_at + interval '1 hour', revoked_at = clock_timestamp() WHERE job_id = $1", [w.job]);
  assert.equal((await q99SignIn(k)).status, 401);

  // A customer link used against another job, and a signed-in customer reading another job, both refuse.
  const other = await q99Linked();
  assert.equal((await q99SignIn({ ...k, jobId: other.job })).status, 401);
  assert.equal((await q99Read(other.cookie, w.job)).status, 401);
  // A signed-out session refuses.
  await json(await request("/api/customer-portal/signout", { cookies: other.cookie, body: { version: "customer-signout.v1" } }));
  assert.equal((await q99Read(other.cookie, other.job)).status, 401);
  // Outside the shared practice tenant the V2 predicate refuses before any lookup.
  const elsewhere = randomUUID();
  await assert.rejects(q99Identity("SELECT identity.customer_portal_use($1,$2,$3,$4,NULL,'resolve') result",
    [elsewhere, other.job, other.customerId, other.digest]), q99Refused);
  await assert.rejects(q99Identity("SELECT identity.customer_portal_quote($1,$2,$3,$4,$5::jsonb) result",
    [elsewhere, other.job, other.customerId, other.digest, JSON.stringify({ version: "customer-quote-read.v1", jobId: other.job })]), q99Refused);
  await assert.rejects(q99Identity("SELECT identity.extra_customer_use($1,$2,$3,$4,NULL,'resolve') result",
    [elsewhere, other.job, other.customerId, other.digest]), q99Refused);
});

test("Q99: a link stops working when the builder who issued it leaves, before or after the customer signs in", async () => {
  // Desktop review P1 #1. The grant itself names the shared practice membership, which stays an owner; the
  // recheck is on the issuing builder's own membership. The V2 catcher admits only the two builders, so the
  // second builder leaves for each case and is put back afterwards.
  const localPart = "second-builder";
  for (const [leave, back] of [
    ["revoked_at = clock_timestamp()", "revoked_at = NULL"],
    ["expires_at = clock_timestamp() - interval '1 second'", "expires_at = NULL"],
  ]) {
    const signedIn = await q99Linked(localPart);
    const unused = await q99Quote(localPart);
    const pending = q99Credential((await json(await q99Issue(unused))).path);
    const view = await json(await q99Read(signedIn.cookie, signedIn.job));
    const { membershipId } = await signIn(localPart);
    await admin.query(`UPDATE app.membership SET ${leave} WHERE id = $1`, [membershipId]);
    try {
      // Before sign-in: the unused link refuses.
      assert.deepEqual(await q99SignIn(pending), { status: 401, body: { code: "CUSTOMER_REFUSED" } }, leave);
      // After sign-in: the signed-in customer can no longer read or accept, and nothing is accepted.
      assert.equal((await q99Read(signedIn.cookie, signedIn.job)).status, 401, leave);
      assert.equal((await q99Accept(signedIn.cookie, view)).status, 401, leave);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.quote_acceptance WHERE job_id = $1", [signedIn.job])).rows[0].n, 0);
    } finally {
      await admin.query(`UPDATE app.membership SET ${back} WHERE id = $1`, [membershipId]);
    }
    // Control: with the builder back, the same customer session reads again.
    assert.equal((await q99Read(signedIn.cookie, signedIn.job)).status, 200, leave);
  }
});

test("Q99 round 2: the shared migration runner's pass is a no-op, so an upgraded rehearsal gets the same owners", async () => {
  // On an existing rehearsal the runner applies 2103 as jobguard_migration before the bootstrap's own pass.
  const catalog = async () => (await admin.query(`SELECT p.oid::regprocedure::text AS name, p.proowner::regrole::text AS owner,
    p.proacl::text AS acl, md5(p.prosrc) AS body FROM pg_proc p
    WHERE p.proname LIKE 'v2\\_customer\\_link\\_%' OR p.oid = ANY(SELECT unnest($1::text[])::regproc::oid) ORDER BY 1`,
  [[...q99Routines, issuerRoutine]])).rows;
  const before = await catalog();
  const db = await admin.connect();
  try {
    await db.query("SET ROLE jobguard_migration");
    await db.query(q99Sql);
  } finally { await db.query("RESET ROLE").catch(() => {}); db.release(); }
  assert.deepEqual(await catalog(), before);
  // One least-privilege owner for the issuer objects; the revoke routine is main's customer-link owner.
  const owners = Object.fromEntries(before.map(row => [row.name.split("(")[0], row.owner]));
  for (const name of ["app.v2_customer_link_issuer_current", "app.v2_customer_link_issuer_record", "app.v2_customer_link_issuer_immutable"]) {
    assert.equal(owners[name], "jobguard_v2_link_issuer", name);
  }
  assert.equal(owners["app.v2_customer_link_revoke"], "jobguard_migration");
  assert.equal((await admin.query("SELECT relowner::regrole::text AS o FROM pg_class WHERE oid = 'app.v2_customer_link_issuer'::regclass")).rows[0].o,
    "jobguard_v2_link_issuer");
  assert.deepEqual((await admin.query(`SELECT rolsuper, rolcanlogin, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles
    WHERE rolname = 'jobguard_v2_link_issuer'`)).rows[0], { rolsuper: false, rolcanlogin: false, rolbypassrls: true, rolcreaterole: false, rolcreatedb: false });
});

test("Q99 round 2: a customer read doesn't wait on a firm reset holding the firm link", async () => {
  const w = await q99Linked();
  const { rows: [{ identity_tenant_id: firmTenant }] } = await admin.query(`SELECT i.identity_tenant_id FROM app.v2_customer_link_issuer i
    JOIN app.customer_portal_grant g ON (g.tenant_id, g.id) = (i.tenant_id, i.grant_id) WHERE g.job_id = $1`, [w.job]);
  // A reset takes the firm link first (0741). Hold it as a reset would, from a second connection.
  const reset = await admin.connect();
  try {
    await reset.query("BEGIN");
    await reset.query("SELECT 1 FROM control_plane.identity_practice_company WHERE identity_tenant_id = $1 FOR UPDATE", [firmTenant]);
    const started = Date.now();
    const read = await Promise.race([q99Read(w.cookie, w.job).then(response => response.status),
      new Promise(resolve => setTimeout(() => resolve("waited"), 5000))]);
    assert.equal(read, 200);
    assert.ok(Date.now() - started < 5000);
  } finally { await reset.query("ROLLBACK"); reset.release(); }
});

test("Q99 round 2: the builder withdraws a V2 link at once, unused or signed in, and another firm can't", async () => {
  const builder = await signIn("builder"), second = await signIn("second-builder");
  const unused = await q99Quote();
  const pending = q99Credential((await json(await q99Issue(unused))).path);
  const active = await q99Linked();
  const view = await json(await q99Read(active.cookie, active.job));
  const withdraw = (job, cookies) => fetch(`${origin}/api/jobs/${job}/shadow-demo/customer-link`, { method: "DELETE", headers: { origin, cookie: cookies } });
  // Another firm's builder can't withdraw this firm's links.
  const foreign = await withdraw(unused.job, second.cookies);
  assert.equal(foreign.status, 404);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.customer_portal_grant WHERE job_id = $1 AND revoked_at IS NULL", [unused.job])).rows[0].n, 1);
  // The unused link: withdrawn, its sign-in message cancelled, audited, and it no longer signs in.
  assert.deepEqual(await json(await withdraw(unused.job, builder.cookies)), { version: "shadow-guide-customer-links-revoked.v1", revoked: 1 });
  const { rows: [grant] } = await admin.query(`SELECT g.id, g.revoked_at IS NOT NULL AS revoked, o.status FROM app.customer_portal_grant g
    JOIN app.action_outbox o ON (o.tenant_id, o.id) = (g.tenant_id, g.outbox_id) WHERE g.job_id = $1`, [unused.job]);
  assert.deepEqual([grant.revoked, grant.status], [true, "cancelled"]);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.audit_event WHERE event_type = 'customer_portal.revoked' AND subject_ref = $1", [grant.id])).rows[0].n, 1);
  assert.deepEqual(await q99SignIn(pending), { status: 401, body: { code: "CUSTOMER_REFUSED" } });
  // The signed-in customer: withdrawn, and the session can no longer read or accept.
  assert.deepEqual(await json(await withdraw(active.job, builder.cookies)), { version: "shadow-guide-customer-links-revoked.v1", revoked: 1 });
  assert.equal((await q99Read(active.cookie, active.job)).status, 401);
  assert.equal((await q99Accept(active.cookie, view)).status, 401);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.quote_acceptance WHERE job_id = $1", [active.job])).rows[0].n, 0);
  // Withdrawing again finds nothing live.
  assert.deepEqual(await json(await withdraw(active.job, builder.cookies)), { version: "shadow-guide-customer-links-revoked.v1", revoked: 0 });
});

test("Q99 knock-on: a customer of one firm's V2 job can't reach the other firm's job by any customer path", async () => {
  const a = await q99Linked("builder");
  const b = await q99Linked("second-builder");
  assert.equal(a.tenantId, b.tenantId, "both firms share the practice tenant");
  const paths = {
    variation: (t, j, c, d) => ["SELECT identity.customer_variation($1,$2,$3,$4,NULL) result", [t, j, c, d]],
    stages: (t, j, c, d) => ["SELECT identity.customer_stages($1,$2,$3,$4,NULL,NULL,NULL) result", [t, j, c, d]],
    message: (t, j, c, d) => ["SELECT identity.customer_portal_message($1,$2,$3,$4,$5::jsonb) result",
      [t, j, c, d, JSON.stringify({ version: "customer-portal-message.v1", jobId: j, commandId: randomUUID(), text: "Fictional question" })]],
    pay_now: (t, j, c, d) => ["SELECT identity.customer_practice_pay_now($1,$2,$3,$4) result", [t, j, c, d]],
    extra_approval: (t, j, c, d) => ["SELECT identity.extra_customer_approval($1,$2,$3,$4,$5::jsonb) result",
      [t, j, c, d, JSON.stringify({ version: "extra-customer.v1", jobId: j, action: "queue" })]],
    quote: (t, j, c, d) => ["SELECT identity.customer_portal_quote($1,$2,$3,$4,$5::jsonb) result",
      [t, j, c, d, JSON.stringify({ version: "customer-quote-read.v1", jobId: j })]],
  };
  // Positive controls: A's own reads work in V2 now. (Messages need a live job, so a quoting job has no positive message.)
  assert.equal((await q99Identity(...paths.variation(a.tenantId, a.job, a.customerId, a.digest))).version, "customer-variations.v1");
  assert.equal((await q99Identity(...paths.stages(a.tenantId, a.job, a.customerId, a.digest))).version, "customer-stages.v1");
  assert.equal((await q99Identity(...paths.quote(a.tenantId, a.job, a.customerId, a.digest))).version, "customer-quote-view.v1");
  const before = await q99Effects();
  for (const [name, path] of Object.entries(paths)) {
    for (const [label, args] of [
      ["A's session on B's job", [a.tenantId, b.job, a.customerId, a.digest]],
      ["A's session on B's job as B's customer", [a.tenantId, b.job, b.customerId, a.digest]],
      ["B's session on A's job", [b.tenantId, a.job, b.customerId, b.digest]],
    ]) {
      await assert.rejects(q99Identity(...path(...args)), q99Refused, `${name}: ${label}`);
    }
  }
  assert.deepEqual(await q99Effects(), before);
});

// Pre-review P1 on cb445907: a practice customer link writes a decision about its grant, an authorization and a fake
// email row naming the customer's address, a receipt and audit events. All of them are the issuing firm's only.
test("Q99 knock-on: a practice customer link's decision, authorization, email row, receipts and audit are its firm's only", async () => {
  const w = await q99Quote("builder");
  assert.equal((await json(await q99Issue(w))).delivery, "simulated_delivery");
  const { rows: [g] } = await admin.query(`SELECT g.id, g.outbox_id, o.authorization_id, a.decision_id FROM app.customer_portal_grant g
    JOIN app.action_outbox o ON (o.tenant_id, o.id) = (g.tenant_id, g.outbox_id)
    JOIN app.action_authorization a ON (a.tenant_id, a.id) = (o.tenant_id, o.authorization_id) WHERE g.job_id = $1`, [w.job]);
  const named = [g.id, g.outbox_id, g.authorization_id, g.decision_id].join("|");
  const counts = async query => [
    (await query("SELECT count(*)::int AS n FROM app.decision WHERE id = $1", [g.decision_id])).rows[0].n,
    (await query("SELECT count(*)::int AS n FROM app.action_authorization WHERE id = $1", [g.authorization_id])).rows[0].n,
    (await query("SELECT count(*)::int AS n FROM app.action_outbox WHERE id = $1", [g.outbox_id])).rows[0].n,
    (await query("SELECT count(*)::int AS n FROM app.command_receipt WHERE (semantic_key || ' ' || coalesce(result::text, '')) ~ $1", [named])).rows[0].n,
    (await query("SELECT count(*)::int AS n FROM app.audit_event WHERE (subject_ref || ' ' || coalesce(payload::text, '')) ~ $1", [named])).rows[0].n];
  const all = await counts((sql, values) => admin.query(sql, values));
  assert.deepEqual(all.slice(0, 3), [1, 1, 1]);
  assert.ok(all[4] > 0, "the link is audited");
  const scoped = async sessionId => {
    const { context } = await authenticatePracticeSession(runtime, sessionId);
    return withTenant(runtime, context, db => counts((sql, values) => db.$client.query(sql, values)));
  };
  assert.deepEqual(await scoped(w.sessionId), all, "the issuing firm reads every row of its link");
  assert.deepEqual(await scoped((await signIn("second-builder")).sessionId), [0, 0, 0, 0, 0], "the other firm reads none");
});

test("Q99 knock-on: practice pay-now in V2 reads a real practice invoice, and writes, queues and sends nothing", async () => {
  const a = await q99Linked();
  const { prosrc } = await q99Catalog("identity.customer_practice_pay_now");
  assert.doesNotMatch(prosrc, /\b(INSERT|UPDATE|DELETE)\b/u, "the pay-now reader writes no row of its own");
  // Round 1 (desktop review P2 #5): give the job what pay-now reads. The customer accepts the quote by link, then an
  // administrative synthetic invoice fixture (as the chasing suite uses) stands in for the builder's final account.
  const view = await json(await q99Read(a.cookie, a.job));
  await json(await q99Accept(a.cookie, view));
  const invoice = randomUUID(), revision = randomUUID(), draft = randomUUID(), sourceHash = "c".repeat(64);
  const number = `Q99-${invoice.slice(0, 8)}`;
  const { rows: [{ authorization_id: authorization }] } = await admin.query(
    "SELECT authorization_id FROM app.quote_send WHERE tenant_id = $1 AND job_id = $2", [a.tenantId, a.job]);
  const db = await admin.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [a.tenantId]);
    await db.query("INSERT INTO app.final_account_draft(id,tenant_id,job_id) VALUES($1,$2,$3)", [draft, a.tenantId, a.job]);
    await db.query(`INSERT INTO app.final_account_revision(id,tenant_id,job_id,final_account_draft_id,revision,source_hash,
      baseline_quote_version_id,currency,tax_policy_version,net_pence,tax_pence,total_pence,issue_blocked,findings)
      VALUES($1,$2,$3,$4,1,$5,$6,'GBP','candidate_m1_standard_v1',10000,2000,12000,false,'[]')`, [revision, a.tenantId, a.job, draft, sourceHash, a.documentId]);
    await db.query(`INSERT INTO app.customer_invoice(id,tenant_id,job_id,final_account_revision_id,authorization_id,invoice_number,
      issued_on,issuer_details,tax_policy_version,currency,net_pence,tax_pence,total_pence,source_hash,pdf_sha256,pdf_bytes,synthetic,watermark)
      VALUES($1,$2,$3,$4,$5,$6,'2026-11-01','{}','candidate_m1_standard_v1','GBP',10000,2000,12000,$7,$7,$8,true,'SYNTHETIC - NOT A REAL INVOICE')`,
    [invoice, a.tenantId, a.job, revision, authorization, number, sourceHash, Buffer.from("synthetic fixture")]);
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }

  // The durable records anything that sends or charges would leave: payments, outbox rows and their states, and
  // every job the app enqueues. The web app and worker run in their own processes, so these are what to compare.
  const durable = async () => ({ ...await q99Effects(), enqueued: await q99Enqueued(),
    outboxStates: (await admin.query("SELECT id, status FROM app.action_outbox ORDER BY id")).rows });
  await settleQueue();
  const before = await durable();
  // The routine itself, as the identity login runs it, and the page the customer's browser asks for.
  assert.deepEqual(await q99Identity("SELECT identity.customer_practice_pay_now($1,$2,$3,$4) result",
    [a.tenantId, a.job, a.customerId, a.digest]), { invoiceNumber: number, balancePence: 12000 });
  const shown = await json(await fetch(origin + "/api/customer-portal/practice-pay-now", { headers: { origin, cookie: a.cookie } }));
  assert.equal(shown.invoiceNumber, number);
  assert.ok(shown.options.length > 0, "the practice payment choices are shown");
  await settleQueue();
  assert.deepEqual(await durable(), before);
});

// Desktop P1 on 652ab1c0: a firm profile, crew contact, price book rate or audit export event is its owning firm's only.
// (Before the SX signout test, which must stay last to sign builders in.)
test("Q98 V2-FL-CATALOG: no practice firm reads another firm's firm-owned audit events", async () => {
  const subjects = auditSubjects();
  // No firm reads another firm's firm-owned events.
  const firms = await Promise.all(["builder", "second-builder"].map(async localPart => {
    const { context } = await authenticatePracticeSession(runtime, (await signIn(localPart)).sessionId);
    return withTenant(runtime, context, async db => ({ key: (await db.$client.query("SELECT app.current_firm_profile_key() AS k")).rows[0].k,
      seen: (await db.$client.query("SELECT subject_type, subject_ref FROM app.audit_event WHERE subject_type = ANY ($1::text[])",
        [Object.keys(subjects.firm)])).rows }));
  }));
  for (const firm of firms) {
    const { rows: foreign } = await admin.query(`SELECT e.subject_type, e.subject_ref FROM app.audit_event e
      WHERE e.tenant_id = $1 AND e.subject_type = ANY ($2::text[]) AND NOT (e.subject_type = 'audit-export' AND e.subject_ref = e.tenant_id::text)
        AND coalesce(CASE e.subject_type WHEN 'firm_profile' THEN e.subject_ref
          WHEN 'crew_contact' THEN (SELECT min(x.firm_key) FROM app.v2_crew_contact x WHERE x.tenant_id = e.tenant_id AND x.crew_id::text = e.subject_ref)
          WHEN 'price_book_rate' THEN (SELECT min(x.firm_key) FROM app.v2_price_book_rate x WHERE x.tenant_id = e.tenant_id AND x.rate_id::text = e.subject_ref)
          WHEN 'audit-export' THEN (SELECT x.v2_firm_key FROM app.audit_export x WHERE x.tenant_id = e.tenant_id AND x.id::text = e.subject_ref) END, '') <> $3`,
    [DEMO_TENANT_ID, Object.keys(subjects.firm), firm.key]);
    const leaked = firm.seen.filter(row => foreign.some(f => f.subject_type === row.subject_type && f.subject_ref === row.subject_ref));
    assert.deepEqual(leaked, [], `firm ${firm.key} reads no other firm's firm-owned events`);
  }
  assert.ok(firms[0].key !== firms[1].key);
  assert.ok(firms.some(firm => firm.seen.length > 0), "a firm still reads its own firm-owned events");
});

// #1139 desktop review at 3d7ed6e2 (held for 2106): a crew brief's audit event is its firm's only. Firm A's bound
// practice session reads every brief event on its own jobs; firm B's reads none of them.
test("D4: a crew brief's audit event is read by its own firm and by no other", async () => {
  const firms = await Promise.all(["builder", "second-builder"].map(async localPart => {
    const { context } = await authenticatePracticeSession(runtime, (await signIn(localPart)).sessionId);
    return withTenant(runtime, context, async db => ({
      jobs: new Set((await db.$client.query("SELECT id::text FROM app.job")).rows.map(row => row.id)),
      events: (await db.$client.query(`SELECT id::text, subject_ref FROM app.audit_event
        WHERE event_type = 'v2_crew_brief.generated' ORDER BY sequence`)).rows }));
  }));
  const all = (await admin.query(`SELECT id::text, subject_ref FROM app.audit_event
    WHERE tenant_id = $1 AND event_type = 'v2_crew_brief.generated' ORDER BY sequence`, [DEMO_TENANT_ID])).rows;
  const [own, other] = firms;
  const ownEvents = all.filter(event => own.jobs.has(event.subject_ref));
  assert.ok(ownEvents.length > 0, "the suite generated briefs on firm A's jobs");
  assert.deepEqual(own.events.map(event => event.id), ownEvents.map(event => event.id), "firm A reads each of its brief events");
  assert.deepEqual(other.events.filter(event => own.jobs.has(event.subject_ref)), [], "firm B reads none of firm A's");
  for (const firm of firms) assert.ok(firm.events.every(event => firm.jobs.has(event.subject_ref)), "and no firm reads a brief event on a job it can't see");
});

// K5 blocks sit after K4: job-heavy tests placed earlier slow every later job read and push K4 past its limit.
// V2-K5A: payment schedules only. Reuse suite sessions and existing quote helpers.
async function k5AcceptedJob() {
  const fixture = await draftForPlan();
  const { cookies, csrfToken } = await signIn("builder");
  const app = createWorkspaceApplication({ pool: runtime, sessionId: fixture.sessionId });
  const partyView = await app.parties.view({ sessionId: fixture.sessionId }, fixture.draftJob);
  await app.parties.command({ sessionId: fixture.sessionId }, fixture.draftJob, {
    version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(),
    expectedJobRevision: partyView.jobRevision, expectedBindingId: null,
    customer: { version: "customer.v1", type: "person", name: "Fictional Schedule Customer",
      email: "customer@jobguard-v2.invalid", phone: "+447700900042" }, customerRef: null,
    site: { version: "site.v1", addressLines: ["45 Make-Believe Mews"], town: "Sampleford", postcode: "ZY1 0AA" },
    savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
    payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
  });
  const { view } = await app.quote.preview(fixture.draftJob, { version: "quote-preview-command.v1", recipient: "customer@jobguard-v2.invalid" });
  await app.quote.issue(fixture.draftJob, { version: "quote-send-command.v1", commandId: randomUUID(),
    documentId: view.documentId, contentHash: view.contentHash, recipient: "customer@jobguard-v2.invalid" });
  await json(await request(`/api/jobs/${fixture.draftJob}/quotes/delivery/execute`, { cookies,
    body: { version: "quote-execute-command.v1", documentId: view.documentId, mode: "success" } }));
  await app.quote.accept(fixture.draftJob, { version: "quote-acceptance-command.v1", commandId: randomUUID(),
    documentId: view.documentId, documentVersion: view.documentVersion, documentHash: view.contentHash,
    statedCustomerName: "Fictional Schedule Customer", statedMethod: "verbal", acceptedAt: new Date().toISOString() });
  await fixture.read();
  return { ...fixture, app, cookies, csrfToken };
}
const k5Command = (view, triggers) => ({ version: "payment-schedule-set.v1", commandId: randomUUID(),
  jobId: view.jobId, quoteRevisionId: view.quoteRevisionId, expectedVersion: 0,
  stages: ["30", "40", "30"].map((value, index) => ({ label: `Fictional stage ${index + 1}`,
    split: { kind: "percentage", value }, trigger: triggers[index] })) });
const k5Events = async commandId => (await admin.query(`SELECT actor_ref,payload FROM app.audit_event
  WHERE event_type='v2.billing_schedule.set' AND payload->'references'->>'commandId'=$1`, [commandId])).rows;

test("K5A saves 30/40/30, persists across reads, audits once, rejects replay changes and stale commands, sends nothing", async () => {
  const { app, draftJob, cookies, csrfToken } = await k5AcceptedJob();
  const view = await app.paymentSchedule.read(draftJob);
  const command = k5Command(view, [{ kind: "acceptance" }, { kind: "date", date: "2099-01-01" }, { kind: "date", date: "2099-02-01" }]);
  const before = await effectCounts();
  const path = `/api/jobs/${draftJob}/payment-schedule`;
  const receipt = await json(await request(path, { cookies, csrf: csrfToken, body: command }));
  assert.deepEqual(await app.paymentSchedule.set(draftJob, command), receipt);
  assert.deepEqual(await Promise.all([app.paymentSchedule.set(draftJob, command), app.paymentSchedule.set(draftJob, command)]), [receipt, receipt]);
  const [event] = await k5Events(command.commandId);
  assert.equal((await k5Events(command.commandId)).length, 1);
  assert.equal(event.actor_ref, `membership:${receipt.actorMembershipId}`);
  assert.equal(event.payload.references.commandId, command.commandId);
  assert.equal("version" in event.payload.references, false);
  assert.doesNotMatch(JSON.stringify(event.payload), /Fictional stage/u);
  const saved = await json(await request(path, { cookies }));
  assert.deepEqual(saved, await app.paymentSchedule.read(draftJob));
  const pence = amount => BigInt(amount.replace(".", ""));
  assert.equal(saved.schedule.stages.reduce((sum, stage) => sum + pence(stage.amount), 0n), pence(saved.acceptedTotal));
  assert.deepEqual(saved.schedule.stages.map(stage => stage.status), ["due", "planned", "planned"]);
  await assert.rejects(app.paymentSchedule.set(draftJob, { ...command, stages: command.stages.map(stage => ({ ...stage, label: "Changed" })) }), { code: "SCHEDULE_REPLAY_CONFLICT" });
  await assert.rejects(app.paymentSchedule.set(draftJob, { ...command, commandId: randomUUID(), expectedVersion: 1 }), { code: "SCHEDULE_STALE" });
  await assert.rejects(app.paymentSchedule.set(draftJob, { ...command, commandId: randomUUID() }), { code: "SCHEDULE_STALE" });
  assert.deepEqual(await effectCounts(), before, "schedule creates no catcher, invoice, payment, queue or fee effects");
  await verifyTenantChain(DEMO_TENANT_ID);
});

test("K5A audit failure after insert rolls back both schedule and event", async () => {
  const { app, draftJob, sessionId } = await k5AcceptedJob();
  const view = await app.paymentSchedule.read(draftJob);
  const command = k5Command(view, Array.from({length:3}, () => ({kind:"acceptance"})));
  const failing = { async connect() {
    const client = await runtime.connect();
    const query = client.query.bind(client), release = client.release.bind(client);
    client.query = (sql, ...rest) => typeof sql === "string" && sql.includes("app.append_audit(")
      ? Promise.reject(Object.assign(new Error("forced audit failure"), {code:"FORCED"})) : query(sql, ...rest);
    client.release = (...args) => { client.query = query; return release(...args); };
    return client;
  } };
  const { PaymentScheduleRepository } = await import("../../packages/db/dist/index.js");
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  await assert.rejects(new PaymentScheduleRepository(failing).set(context, draftJob, sessionId, command), {code:"FORCED"});
  assert.equal((await admin.query("SELECT 1 FROM app.v2_payment_schedule WHERE command_id=$1", [command.commandId])).rowCount, 0);
  assert.equal((await k5Events(command.commandId)).length, 0);
  await app.paymentSchedule.set(draftJob, command);
  assert.equal((await k5Events(command.commandId)).length, 1);
});

test("K5A forced RLS hides the schedule from both second-firm contexts and denies insert/update/delete", async () => {
  const { app, draftJob } = await k5AcceptedJob();
  const view = await app.paymentSchedule.read(draftJob);
  const command = k5Command(view, Array.from({length:3}, () => ({kind:"acceptance"})));
  const receipt = await app.paymentSchedule.set(draftJob, command);
  const outsider = await signIn("second-builder");
  const otherApp = createWorkspaceApplication({pool:runtime,sessionId:outsider.sessionId});
  await assert.rejects(otherApp.paymentSchedule.read(draftJob), {code:"NOT_FOUND"});
  await assert.rejects(otherApp.paymentSchedule.set(draftJob, command), {code:"NOT_FOUND"});
  const {context: otherPractice} = await authenticatePracticeSession(runtime, outsider.sessionId);
  for (const context of [otherPractice, outsider.realContext]) {
    const query = (sql, values) => withTenant(runtime,context,db => db.$client.query(sql,values));
    assert.equal((await query("SELECT * FROM app.v2_payment_schedule WHERE job_id=$1",[draftJob])).rowCount,0);
    await assert.rejects(query(`INSERT INTO app.v2_payment_schedule
      (tenant_id,job_id,quote_revision_id,command_id,expected_version,stages,actor_membership_id)
      VALUES($1,$2,$3,$4,0,$5,$6)`, [DEMO_TENANT_ID,draftJob,command.quoteRevisionId,randomUUID(),JSON.stringify(command.stages),receipt.actorMembershipId]),{code:"42501"});
    await assert.rejects(query("UPDATE app.v2_payment_schedule SET expected_version=0 WHERE job_id=$1",[draftJob]),{code:"42501"});
    await assert.rejects(query("DELETE FROM app.v2_payment_schedule WHERE job_id=$1",[draftJob]),{code:"42501"});
  }
  const {rows:[catalog]} = await admin.query(`SELECT relrowsecurity AND relforcerowsecurity AS forced,
    relowner::regrole::text AS owner,has_table_privilege('jobguard_runtime',oid,'UPDATE,DELETE,TRUNCATE') AS mutable
    FROM pg_class WHERE oid='app.v2_payment_schedule'::regclass`);
  assert.deepEqual(catalog,{forced:true,owner:"jobguard_migration",mutable:false});
});

test("K5A an approved extra changes only planned stages; after all stages are due extras stay separate", async () => {
  for (const allDue of [false,true]) {
    const {app,draftJob} = await k5AcceptedJob();
    await app.quote.activate(draftJob,switchLive());
    const view = await app.paymentSchedule.read(draftJob);
    const triggers = [{kind:"acceptance"},...Array.from({length:2},()=>allDue ? {kind:"acceptance"} : {kind:"date",date:"2099-01-01"})];
    await app.paymentSchedule.set(draftJob,k5Command(view,triggers));
    const before = await app.paymentSchedule.read(draftJob);
    const proposalId=randomUUID(),scopeItemId=randomUUID();
    const proposed=await app.variation.command(draftJob,{version:"variation-command.v1",action:"propose",proposalId,scopeItemId,
      existingScopeItemId:null,lineageParentScopeItemId:null,description:"Fictional trim",captureText:"Fictional trim requested",
      price:{quantity:"1",unit:"item",unitRatePence:700,direction:"addition"}});
    const revisionId=proposed.variations.find(item=>item.id===proposalId).currentRevisionId;
    assert.deepEqual((await app.paymentSchedule.read(draftJob)).schedule,before.schedule,"unapproved proposal has no effect");
    await app.variation.command(draftJob,{version:"variation-command.v1",action:"approve",variationId:proposalId,revisionId,
      approvalId:randomUUID(),attestation:"Builder-recorded practice acceptance — not an authenticated customer signature"});
    const after=await app.paymentSchedule.read(draftJob);
    assert.equal(after.schedule.stages[0].amount,before.schedule.stages[0].amount);
    assert.equal(after.schedule.extrasSinceSchedule,"7.00");
    assert.equal(after.schedule.unscheduledExtras,allDue ? "7.00" : "0.00");
    if(allDue)assert.deepEqual(after.schedule.stages,before.schedule.stages);
    else assert.notEqual(after.schedule.stages[1].amount,before.schedule.stages[1].amount);
  }
});

test("K5A task confirmation turns the exact stage due, audits once, and rolls back atomically", async () => {
  const { app, draftJob, sessionId } = await k5AcceptedJob();
  const view=await app.paymentSchedule.read(draftJob), task=view.tasks[0];
  assert.ok(task);
  const taskTrigger={kind:"task",scopeItemId:task.scopeItemId,taskKey:task.taskKey};
  const set=k5Command(view,[{kind:"acceptance"},taskTrigger,{kind:"date",date:"2000-01-01"}]);
  const invalid={...set,stages:set.stages.map((stage,index)=>index===1 ? {...stage,trigger:{...taskTrigger,scopeItemId:randomUUID()}} : stage)};
  await assert.rejects(app.paymentSchedule.set(draftJob,invalid),{code:"SCHEDULE_INVALID"});
  assert.equal((await k5Events(set.commandId)).length,0);
  await app.paymentSchedule.set(draftJob,set);
  const before=await app.paymentSchedule.read(draftJob);
  assert.deepEqual(before.schedule.stages.map(stage=>stage.status),["due","planned","due"]);
  const command={version:"payment-schedule-task-done.v1",commandId:randomUUID(),jobId:draftJob,
    quoteRevisionId:view.quoteRevisionId,expectedVersion:1,scopeItemId:task.scopeItemId,taskKey:task.taskKey};
  const failing={async connect(){
    const client=await runtime.connect(),query=client.query.bind(client),release=client.release.bind(client);
    client.query=(sql,...rest)=>typeof sql==="string"&&sql.includes("app.append_audit(")
      ?Promise.reject(Object.assign(new Error("forced audit failure"),{code:"FORCED"})):query(sql,...rest);
    client.release=(...args)=>{client.query=query;return release(...args);};return client;
  }};
  const {PaymentScheduleRepository}=await import("../../packages/db/dist/index.js");
  const {context}=await authenticatePracticeSession(runtime,sessionId);
  await assert.rejects(new PaymentScheduleRepository(failing).recordTaskDone(context,draftJob,sessionId,command),{code:"FORCED"});
  assert.equal((await admin.query("SELECT 1 FROM app.v2_payment_schedule_task_done WHERE command_id=$1",[command.commandId])).rowCount,0);
  assert.equal((await admin.query("SELECT 1 FROM app.audit_event WHERE payload->'references'->>'commandId'=$1",[command.commandId])).rowCount,0);
  const effects=await effectCounts();
  const receipt=await app.paymentSchedule.set(draftJob,command);
  assert.deepEqual(await app.paymentSchedule.set(draftJob,command),receipt);
  const after=await app.paymentSchedule.read(draftJob);
  assert.equal(after.schedule.version,2);
  assert.deepEqual(after.schedule.stages.map(stage=>stage.status),["due","due","due"]);
  assert.deepEqual(after.schedule.stages.map(stage=>stage.amount),before.schedule.stages.map(stage=>stage.amount));
  await assert.rejects(app.paymentSchedule.set(draftJob,{...command,taskKey:"wrong-task"}),{code:"SCHEDULE_REPLAY_CONFLICT"});
  await assert.rejects(app.paymentSchedule.set(draftJob,{...command,commandId:randomUUID()}),{code:"SCHEDULE_STALE"});
  const {rows:[event],rowCount}=await admin.query(`SELECT actor_ref,payload FROM app.audit_event
    WHERE event_type='v2.billing_schedule.task_recorded' AND payload->'references'->>'commandId'=$1`,[command.commandId]);
  assert.equal(rowCount,1);assert.ok(event.actor_ref.startsWith("membership:"));
  assert.equal("version" in event.payload.references,false);
  assert.deepEqual(await effectCounts(),effects);
  await verifyTenantChain(DEMO_TENANT_ID);
  const outsider=await signIn("second-builder");
  const {context:other}=await authenticatePracticeSession(runtime,outsider.sessionId);
  for(const ctx of [other,outsider.realContext]) {
    const query=(sql,values)=>withTenant(runtime,ctx,db=>db.$client.query(sql,values));
    assert.equal((await query("SELECT * FROM app.v2_payment_schedule_task_done WHERE job_id=$1",[draftJob])).rowCount,0);
    await assert.rejects(query(`INSERT INTO app.v2_payment_schedule_task_done
      (tenant_id,job_id,quote_revision_id,command_id,expected_version,scope_item_id,template_task_key,actor_membership_id)
      VALUES($1,$2,$3,$4,2,$5,$6,$7)`,[DEMO_TENANT_ID,draftJob,view.quoteRevisionId,randomUUID(),task.scopeItemId,task.taskKey,
      (await app.paymentSchedule.read(draftJob)).schedule.actorMembershipId]),{code:"42501"});
    await assert.rejects(query("UPDATE app.v2_payment_schedule_task_done SET expected_version=2 WHERE job_id=$1",[draftJob]),{code:"42501"});
    await assert.rejects(query("DELETE FROM app.v2_payment_schedule_task_done WHERE job_id=$1",[draftJob]),{code:"42501"});
  }
});

// V2-K5A: both working tables have the same forced firm boundary and immutable grants.
test("K5A task-confirmation catalogue and rerunnable migration preserve existing schedules",async()=>{
  const before=(await admin.query("SELECT count(*)::int AS n FROM app.v2_payment_schedule")).rows[0].n;
  await admin.query(readFileSync(new URL("../../packages/db/migrations/2138_v2_payment_schedule.sql",import.meta.url),"utf8"));
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_payment_schedule")).rows[0].n,before);
  const {rows:[catalog]}=await admin.query(`SELECT relrowsecurity AND relforcerowsecurity AS forced,
    relowner::regrole::text AS owner,has_table_privilege('jobguard_runtime',oid,'UPDATE,DELETE,TRUNCATE') AS mutable
    FROM pg_class WHERE oid='app.v2_payment_schedule_task_done'::regclass`);
  assert.deepEqual(catalog,{forced:true,owner:"jobguard_migration",mutable:false});
});

// V2-K5A repair2: use real approval facts and SQL timestamp arithmetic for microsecond boundaries.
async function k5ApproveExtra(app, jobId) {
  const proposalId = randomUUID();
  const proposed = await app.variation.command(jobId, {
    version: "variation-command.v1", action: "propose", proposalId, scopeItemId: randomUUID(),
    existingScopeItemId: null, lineageParentScopeItemId: null, description: "Fictional trim",
    captureText: "Fictional trim requested", price: { quantity: "1", unit: "item", unitRatePence: 700, direction: "addition" },
  });
  const revisionId = proposed.variations.find(item => item.id === proposalId).currentRevisionId;
  const approvalId = randomUUID();
  await app.variation.command(jobId, { version: "variation-command.v1", action: "approve", variationId: proposalId,
    revisionId, approvalId, attestation: "Builder-recorded practice acceptance — not an authenticated customer signature" });
  return approvalId;
}

test("K5A preserves database microseconds for both extra/task orders and both schedule-creation boundaries", async () => {
  const { app, draftJob } = await k5AcceptedJob();
  await app.quote.activate(draftJob, switchLive());
  const view = await app.paymentSchedule.read(draftJob), task = view.tasks[0];
  assert.ok(task);
  const set = k5Command(view, [{ kind: "acceptance" },
    { kind: "task", scopeItemId: task.scopeItemId, taskKey: task.taskKey }, { kind: "date", date: "2000-01-01" }]);
  await app.paymentSchedule.set(draftJob, set);
  const before = await app.paymentSchedule.read(draftJob);
  const done = { version: "payment-schedule-task-done.v1", commandId: randomUUID(), jobId: draftJob,
    quoteRevisionId: view.quoteRevisionId, expectedVersion: 1, scopeItemId: task.scopeItemId, taskKey: task.taskKey };
  await app.paymentSchedule.set(draftJob, done);
  const approvalId = await k5ApproveExtra(app, draftJob);
  // K5A-2: a frozen task stage keeps its stored amount whatever the timestamps say. Remove the frozen task row
  // (test administrator only) so this test keeps proving microsecond order for stages with no frozen row.
  await admin.query("DELETE FROM app.v2_payment_stage_due WHERE command_id=$1", [done.commandId]);
  // Only the test administrator adjusts working-plan timestamps. Approval facts, grants and triggers stay intact.
  await admin.query(`UPDATE app.v2_payment_schedule SET recorded_at =
    (SELECT created_at - interval '1 second' FROM app.variation_approval WHERE id=$1) WHERE command_id=$2`, [approvalId, set.commandId]);
  for (const extraFirst of [true, false]) {
    await admin.query(`UPDATE app.v2_payment_schedule_task_done SET recorded_at =
      (SELECT created_at + ($1::int * interval '1 microsecond') FROM app.variation_approval WHERE id=$2)
      WHERE command_id=$3`, [extraFirst ? 1 : -1, approvalId, done.commandId]);
    const after = await app.paymentSchedule.read(draftJob);
    const pence = amount => BigInt(amount.replace(".", ""));
    const expected = before.schedule.stages.map(stage => pence(stage.amount));
    if (extraFirst) expected[1] += 700n;
    assert.deepEqual(after.schedule.stages.map(stage => pence(stage.amount)), expected);
    assert.equal(after.schedule.unscheduledExtras, extraFirst ? "0.00" : "7.00");
  }
  for (const approvalBeforeSchedule of [true, false]) {
    // A schedule set a microsecond after the approval committed records it as seen; one set a microsecond before doesn't.
    await admin.query(`UPDATE app.v2_payment_schedule SET recorded_at =
      (SELECT created_at + ($1::int * interval '1 microsecond') FROM app.variation_approval WHERE id=$2),
      prior_approval_ids = CASE WHEN $1::int > 0 THEN ARRAY[$2::uuid] ELSE '{}' END
      WHERE command_id=$3`, [approvalBeforeSchedule ? 1 : -1, approvalId, set.commandId]);
    const after = await app.paymentSchedule.read(draftJob);
    assert.equal(after.schedule.extrasBeforeSchedule, approvalBeforeSchedule ? "7.00" : "0.00");
    assert.equal(after.schedule.extrasSinceSchedule, approvalBeforeSchedule ? "0.00" : "7.00");
    assert.deepEqual((await app.paymentSchedule.read(draftJob)).schedule, after.schedule);
  }
});

test("K5A leak pair: a held hidden finding changes no stage amount or schedule line", async () => {
  // Rule 20: two jobs that differ only by a held shadow finding must give identical schedules.
  const plain = await k5AcceptedJob(), planted = await k5AcceptedJob();
  // A held finding belongs to a live job's commercial track, so switch both jobs live alike.
  for (const job of [plain, planted]) await job.app.quote.activate(job.draftJob, switchLive());
  const { context } = await authenticatePracticeSession(runtime, planted.sessionId);
  await admin.query(`INSERT INTO app.shadow_commercial_signal
    (tenant_id,job_id,id,work_id,signal_type,detector_kind,detector_version,evidence_cutoff_at,
     description,estimated_value_pence,confidence_band,state)
    VALUES($1,$2,$3,$4,'possible_extra','deterministic','k5a.fixture.v1',clock_timestamp(),
     'K5A hidden money canary',99999999,'low','held_for_final_check')`,
  [context.tenantId, planted.draftJob, randomUUID(), randomUUID()]);
  const triggers = [{ kind: "acceptance" }, { kind: "date", date: "2099-01-01" }, { kind: "date", date: "2099-02-01" }];
  const shown = async ({ app, draftJob, cookies, csrfToken }) => {
    const path = `/api/jobs/${draftJob}/payment-schedule`;
    const before = await json(await request(path, { cookies }));
    await json(await request(path, { cookies, csrf: csrfToken, body: k5Command(await app.paymentSchedule.read(draftJob), triggers) }));
    const after = await json(await request(path, { cookies }));
    // Only ids and times may differ between the two jobs.
    const normal = view => JSON.stringify(view)
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, "<id>")
      .replace(/[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9:]+)?/gu, "<time>");
    return [normal(before), normal(after)];
  };
  const [plainBefore, plainAfter] = await shown(plain), [plantedBefore, plantedAfter] = await shown(planted);
  assert.equal(plantedBefore, plainBefore);
  assert.equal(plantedAfter, plainAfter);
  assert.match(plainAfter, /"stages"/u, "the compared view includes the saved stages");
  assert.doesNotMatch(plantedAfter, /hidden|canary|99999999/iu);
});

test("K5A extras approved before setting the schedule remain visible separately after reload", async () => {
  const { app, draftJob } = await k5AcceptedJob();
  await app.quote.activate(draftJob, switchLive());
  await k5ApproveExtra(app, draftJob);
  const view = await app.paymentSchedule.read(draftJob);
  await app.paymentSchedule.set(draftJob, k5Command(view, Array.from({ length: 3 }, () => ({ kind: "acceptance" }))));
  const saved = await app.paymentSchedule.read(draftJob);
  assert.equal(saved.schedule.extrasBeforeSchedule, "7.00");
  assert.equal(saved.schedule.extrasSinceSchedule, "0.00");
  assert.equal(saved.schedule.unscheduledExtras, "0.00");
  const pence = amount => BigInt(amount.replace(".", ""));
  assert.equal(saved.schedule.stages.reduce((sum, stage) => sum + pence(stage.amount), 0n), pence(saved.acceptedTotal));
  assert.deepEqual((await app.paymentSchedule.read(draftJob)).schedule, saved.schedule);
});

// V2-K5A-2: stages on custom tasks, and a stage frozen when it becomes due is never re-split.
const k5Pence = amount => BigInt(amount.replace(".", ""));
const frozenEvents = async commandId => (await admin.query(`SELECT actor_ref,payload FROM app.audit_event
  WHERE event_type='v2.billing_stage.due_frozen' AND payload->'references'->>'commandId'=$1`, [commandId])).rows;
const frozenRows = async (jobId, commandId) => (await admin.query(`SELECT stage_index,amount_pence::text AS amount,
  counted_approval_ids AS counted FROM app.v2_payment_stage_due WHERE job_id=$1 AND command_id=$2 ORDER BY stage_index`,
[jobId, commandId])).rows;
// Rule 20 job total: accepted net plus each variation's latest approved revision (K10 itself now reads the shared K5A-1 rule).
async function k10JobTotal(jobId, acceptedTotal) {
  const { rows: [row] } = await admin.query(`SELECT coalesce(sum(r.signed_delta_pence),0)::text AS extras
    FROM app.variation_approval a
    JOIN app.variation_revision r ON (r.tenant_id,r.job_id,r.id)=(a.tenant_id,a.job_id,a.revision_id)
    WHERE a.job_id=$1 AND NOT EXISTS (SELECT 1 FROM app.variation_approval newer
      WHERE (newer.tenant_id,newer.job_id,newer.variation_id)=(a.tenant_id,a.job_id,a.variation_id) AND newer.revision>a.revision)`, [jobId]);
  return k5Pence(acceptedTotal) + BigInt(row.extras);
}
// Frozen + not-yet-due + any line outside the stages = rule 20's job total (plan-check condition 3).
async function assertScheduleAddsUp(view) {
  const shown = view.schedule.stages.reduce((sum, stage) => sum + k5Pence(stage.amount), 0n) +
    k5Pence(view.schedule.extrasBeforeSchedule) + k5Pence(view.schedule.unscheduledExtras);
  assert.equal(shown, await k10JobTotal(view.jobId, view.acceptedTotal));
  for (const stage of view.schedule.stages) assert.match(stage.amount, /^-?\d+\.\d{2}$/u);
}
async function k5CustomTaskJob() {
  const job = await k5AcceptedJob();
  await job.app.quote.activate(job.draftJob, switchLive());
  const [,, shelf] = job.lines;
  const plan = await job.read();
  await job.edit(planEdit(plan, { scopeItemId: shelf.scopeItemId, key: customTaskKey },
    { position: 1, trade: "joiner", durationMinutes: 45 }));
  const view = await job.app.paymentSchedule.read(job.draftJob);
  const custom = { kind: "task", scopeItemId: shelf.scopeItemId, taskKey: customTaskKey };
  return { ...job, view, custom };
}
const k5TaskDone = (view, trigger, expectedVersion = 1) => ({ version: "payment-schedule-task-done.v1", commandId: randomUUID(),
  jobId: view.jobId, quoteRevisionId: view.quoteRevisionId, expectedVersion, scopeItemId: trigger.scopeItemId, taskKey: trigger.taskKey });

test("K5A-2 a stage on a custom-scope-item task can be set, triggered and frozen; replay and rollback add nothing", async () => {
  const { app, draftJob, sessionId, view, custom } = await k5CustomTaskJob();
  assert.ok(view.tasks.some(task => task.scopeItemId === custom.scopeItemId && task.taskKey === customTaskKey),
    "the effective plan's custom task is offered as a trigger");
  const set = k5Command(view, [{ kind: "acceptance" }, custom, { kind: "date", date: "2099-01-01" }]);
  await app.paymentSchedule.set(draftJob, set);
  assert.deepEqual((await frozenRows(draftJob, set.commandId)).map(row => row.stage_index), [0]);
  assert.equal((await frozenEvents(set.commandId)).length, 1);
  const done = k5TaskDone(view, custom);
  const failing = { async connect() {
    const client = await runtime.connect(), query = client.query.bind(client), release = client.release.bind(client);
    client.query = (sql, ...rest) => typeof sql === "string" && sql.includes("app.append_audit(")
      ? Promise.reject(Object.assign(new Error("forced audit failure"), { code: "FORCED" })) : query(sql, ...rest);
    client.release = (...args) => { client.query = query; return release(...args); }; return client;
  } };
  const { PaymentScheduleRepository } = await import("../../packages/db/dist/index.js");
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  await assert.rejects(new PaymentScheduleRepository(failing).recordTaskDone(context, draftJob, sessionId, done), { code: "FORCED" });
  assert.deepEqual(await frozenRows(draftJob, done.commandId), [], "rollback leaves no frozen row");
  assert.equal((await frozenEvents(done.commandId)).length, 0, "rollback leaves no event");
  const before = await app.paymentSchedule.read(draftJob);
  const receipt = await app.paymentSchedule.set(draftJob, done);
  assert.deepEqual(await app.paymentSchedule.set(draftJob, done), receipt, "replay returns the same receipt");
  const rows = await frozenRows(draftJob, done.commandId);
  assert.deepEqual(rows.map(row => [row.stage_index, row.amount]), [[1, String(k5Pence(before.schedule.stages[1].amount))]]);
  const events = await frozenEvents(done.commandId);
  assert.equal(events.length, 1, "one event per frozen row, none on replay");
  // References only: the audit layer adds its own actor keys; K5A-2 adds no names, labels or amounts.
  assert.deepEqual(Object.keys(events[0].payload.references).filter(key => !key.startsWith("audit")).sort(),
    ["commandId", "countedApprovalsHash", "quoteRevisionId", "stageIndex"]);
  assert.doesNotMatch(JSON.stringify(events[0].payload), /Fictional|amount|pence/iu);
  assert.equal(events[0].payload.references.stageIndex, "1");
  assert.match(events[0].payload.references.countedApprovalsHash, /^[0-9a-f]{64}$/u);
  const after = await app.paymentSchedule.read(draftJob);
  assert.deepEqual(after.schedule.stages.map(stage => [stage.status, stage.frozen]), [["due", true], ["due", true], ["planned", false]]);
  assert.equal(after.schedule.stages[1].amount, before.schedule.stages[1].amount);
  await assertScheduleAddsUp(after);
  await verifyTenantChain(DEMO_TENANT_ID);
});

test("K5A-2 a trigger task removed from the effective plan is refused and stays visible in the total", async () => {
  const { app, draftJob, view, custom } = await k5CustomTaskJob();
  const set = k5Command(view, [{ kind: "acceptance" }, custom, { kind: "date", date: "2099-01-01" }]);
  await app.paymentSchedule.set(draftJob, set);
  // Only the test administrator removes the custom task's edit, so the task leaves the effective plan.
  await admin.query(`DELETE FROM app.v2_work_plan_edit WHERE job_id=$1 AND scope_item_id=$2 AND template_task_key=$3`,
    [draftJob, custom.scopeItemId, customTaskKey]);
  const shown = await app.paymentSchedule.read(draftJob);
  assert.equal(shown.tasks.some(task => task.taskKey === customTaskKey), false);
  assert.deepEqual(shown.schedule.stages.map(stage => stage.triggerRemoved), [false, true, false]);
  assert.equal(shown.schedule.stages[1].status, "planned");
  await assertScheduleAddsUp(shown);
  const done = k5TaskDone(view, custom);
  await assert.rejects(app.paymentSchedule.set(draftJob, done), { code: "SCHEDULE_INVALID" });
  assert.deepEqual(await frozenRows(draftJob, done.commandId), []);
  assert.equal((await admin.query("SELECT 1 FROM app.v2_payment_schedule_task_done WHERE command_id=$1", [done.commandId])).rowCount, 0);
});

// K5 review: task completion and plan changes take the same plan lock (the job's quote draft row) in one order.
async function k5WaitsOnPlanLock(client = admin) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    // A row-lock wait (on the holder's transaction or the row) is visible in pg_locks to every role.
    const { rows: [row] } = await client.query(`SELECT count(*)::int AS n FROM pg_locks
      WHERE NOT granted AND locktype IN ('transactionid','tuple')`);
    if (row.n) return;
    if (Date.now() > deadline) assert.fail("no command waited on the plan lock");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

test("K5 review: a task removed under the plan lock while its completion waits is refused", async () => {
  const { app, draftJob, view, custom } = await k5CustomTaskJob();
  await app.paymentSchedule.set(draftJob, k5Command(view, [{ kind: "acceptance" }, custom, { kind: "date", date: "2099-01-01" }]));
  const done = k5TaskDone(view, custom);
  // A second connection changes the plan the way a plan command does: plan lock first, then the change.
  const plan = await admin.connect();
  let completing;
  try {
    await plan.query("BEGIN");
    await plan.query("SELECT 1 FROM app.quote_draft WHERE job_id=$1 FOR UPDATE", [draftJob]);
    await plan.query(`DELETE FROM app.v2_work_plan_edit WHERE job_id=$1 AND scope_item_id=$2 AND template_task_key=$3`,
      [draftJob, custom.scopeItemId, customTaskKey]);
    completing = app.paymentSchedule.set(draftJob, done).then(() => "recorded", error => error.code ?? error.message);
    await k5WaitsOnPlanLock(plan);
    await plan.query("COMMIT");
  } catch (error) {
    await plan.query("ROLLBACK");
    throw error;
  } finally { plan.release(); }
  assert.equal(await completing, "SCHEDULE_INVALID", "the completion reads the plan after the removal commits");
  assert.deepEqual(await frozenRows(draftJob, done.commandId), []);
  assert.equal((await admin.query("SELECT 1 FROM app.v2_payment_schedule_task_done WHERE command_id=$1", [done.commandId])).rowCount, 0);
});

test("K5 review: a plan edit waits for a task completion holding the plan lock, and both land", async () => {
  const { app, draftJob, sessionId, view, custom, read, edit } = await k5CustomTaskJob();
  await app.paymentSchedule.set(draftJob, k5Command(view, [{ kind: "acceptance" }, custom, { kind: "date", date: "2099-01-01" }]));
  const done = k5TaskDone(view, custom);
  let reach, release;
  const reached = new Promise(resolve => { reach = resolve; }), open = new Promise(resolve => { release = resolve; });
  // Hold the completion at COMMIT, after it has recorded the task and frozen its stage.
  const held = { query: (...args) => runtime.query(...args), async connect() {
    const client = await runtime.connect(), query = client.query.bind(client), free = client.release.bind(client);
    let recorded = false;
    client.query = async (sql, ...rest) => {
      const text = typeof sql === "string" ? sql : sql?.text ?? "";
      if (/INSERT INTO app\.v2_payment_schedule_task_done/u.test(text)) recorded = true;
      if (text === "COMMIT" && recorded) { recorded = false; reach(); await open; }
      return query(sql, ...rest);
    };
    client.release = (...args) => { client.query = query; return free(...args); };
    return client;
  } };
  const { PaymentScheduleRepository } = await import("../../packages/db/dist/index.js");
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  // Read the plan first: a plan read can itself wait on the plan lock the held completion keeps.
  const plan = await read();
  const completing = new PaymentScheduleRepository(held).recordTaskDone(context, draftJob, sessionId, done);
  await reached;
  const editing = edit(planEdit(plan, { scopeItemId: custom.scopeItemId, key: customTaskKey }, { durationMinutes: 50 }));
  await k5WaitsOnPlanLock();
  release();
  const [receipt] = await Promise.all([completing, editing]);
  assert.equal(receipt.commandId, done.commandId);
  assert.deepEqual((await frozenRows(draftJob, done.commandId)).map(row => row.stage_index), [1]);
  const after = await read();
  assert.equal(after.tasks.find(task => task.scopeItemId === custom.scopeItemId && task.key === customTaskKey).durationMinutes, 50);
});

// Hold one approval transaction open at COMMIT, so it starts before a task-done command but commits after it.
function heldCommitPool() {
  let gate = null;
  const pool = { query: (...args) => runtime.query(...args), async connect() {
    const client = await runtime.connect(), query = client.query.bind(client), release = client.release.bind(client);
    let approves = false;
    client.query = async (sql, ...rest) => {
      const text = typeof sql === "string" ? sql : sql?.text ?? "";
      if (/INSERT\s+INTO\s+app\.variation_approval\b/iu.test(text)) approves = true;
      if (text === "COMMIT" && approves && gate) { const held = gate; gate = null; held.reached(); await held.open; }
      if (text === "COMMIT" || text === "ROLLBACK") approves = false;
      return query(sql, ...rest);
    };
    client.release = (...args) => { client.query = query; return release(...args); };
    return client;
  } };
  return { pool, hold() {
    let reached, release;
    const atCommit = new Promise(resolve => { reached = resolve; });
    const open = new Promise(resolve => { release = resolve; });
    gate = { reached, open };
    return { atCommit, release };
  } };
}

for (const laterStage of [true, false]) {
  test(`K5A-2 race: an approval committed after a task froze its stage ${laterStage ? "goes to the next stage" : "goes on the final account"}`, async () => {
    const { app, draftJob, sessionId, view, custom } = await k5CustomTaskJob();
    const triggers = laterStage ? [{ kind: "acceptance" }, custom, { kind: "date", date: "2099-01-01" }]
      : [{ kind: "acceptance" }, { kind: "acceptance" }, custom];
    await app.paymentSchedule.set(draftJob, k5Command(view, triggers));
    const taskIndex = triggers.indexOf(custom);
    const before = await app.paymentSchedule.read(draftJob);
    const proposalId = randomUUID();
    const proposed = await app.variation.command(draftJob, { version: "variation-command.v1", action: "propose", proposalId,
      scopeItemId: randomUUID(), existingScopeItemId: null, lineageParentScopeItemId: null, description: "Fictional race trim",
      captureText: "Fictional race trim requested", price: { quantity: "1", unit: "item", unitRatePence: 700, direction: "addition" } });
    const held = heldCommitPool();
    const slow = createWorkspaceApplication({ pool: held.pool, sessionId });
    const gate = held.hold();
    const approvalId = randomUUID();
    // A: the approval transaction starts first and waits at COMMIT.
    const approval = slow.variation.command(draftJob, { version: "variation-command.v1", action: "approve", variationId: proposalId,
      revisionId: proposed.variations.find(item => item.id === proposalId).currentRevisionId, approvalId,
      attestation: "Builder-recorded practice acceptance — not an authenticated customer signature" });
    await gate.atCommit;
    // B: the task-done command reads approvals and freezes its stage while A is still open, so B cannot see A.
    // B's audit append then waits on the tenant chain row A holds, so A commits first and B straight after.
    let froze;
    const frozenWritten = new Promise(resolve => { froze = resolve; });
    const watched = { query: (...args) => runtime.query(...args), async connect() {
      const client = await runtime.connect(), query = client.query.bind(client), release = client.release.bind(client);
      client.query = async (sql, ...rest) => {
        const result = await query(sql, ...rest);
        if (typeof sql === "string" && sql.includes("INSERT INTO app.v2_payment_stage_due")) froze();
        return result;
      };
      client.release = (...args) => { client.query = query; return release(...args); };
      return client;
    } };
    const done = k5TaskDone(view, custom);
    const taskDone = createWorkspaceApplication({ pool: watched, sessionId }).paymentSchedule.set(draftJob, done);
    await Promise.race([frozenWritten, taskDone]);
    gate.release();
    await Promise.all([approval, taskDone]);
    const [row] = await frozenRows(draftJob, done.commandId);
    assert.equal(row.counted.includes(approvalId), false, "B's frozen row does not count A");
    const { rows: [order] } = await admin.query(`SELECT a.created_at < t.recorded_at AS started_first
      FROM app.variation_approval a, app.v2_payment_schedule_task_done t WHERE a.id=$1 AND t.command_id=$2`, [approvalId, done.commandId]);
    assert.equal(order.started_first, true, "A's created_at is before B's due fact");
    const after = await app.paymentSchedule.read(draftJob);
    assert.equal(after.schedule.stages[taskIndex].amount, before.schedule.stages[taskIndex].amount, "B's stage keeps its frozen amount");
    assert.equal(k5Pence(after.schedule.stages[taskIndex].amount), BigInt(row.amount));
    if (laterStage) {
      assert.equal(k5Pence(after.schedule.stages[2].amount), k5Pence(before.schedule.stages[2].amount) + 700n);
      assert.equal(after.schedule.unscheduledExtras, "0.00");
    } else {
      assert.deepEqual(after.schedule.stages.map(stage => stage.amount), before.schedule.stages.map(stage => stage.amount));
      assert.equal(after.schedule.unscheduledExtras, "7.00");
    }
    await assertScheduleAddsUp(after);
    assert.deepEqual((await app.paymentSchedule.read(draftJob)).schedule, after.schedule, "a later read does not re-split");
  });
}

// K5 review P1 on d5e4ddb9: an approval that began before the schedule was set but committed after it.
test("K5 review: an approval begun before the schedule but committed after it is an extra on the stages, not a 'before' extra", async () => {
  const { app, draftJob, sessionId } = await k5AcceptedJob();
  await app.quote.activate(draftJob, switchLive());
  const view = await app.paymentSchedule.read(draftJob);
  const extra = await k5a1Propose(app, draftJob, 1000);
  const held = heldCommitPool();
  const gate = held.hold();
  const approvalId = randomUUID();
  // A: the approval transaction starts first and waits at COMMIT.
  const approval = createWorkspaceApplication({ pool: held.pool, sessionId }).variation.command(draftJob, {
    version: "variation-command.v1", action: "approve", variationId: extra.variationId, revisionId: extra.revisionId, approvalId,
    attestation: "Builder-recorded practice acceptance — not an authenticated customer signature" });
  await gate.atCommit;
  // B: setting the schedule records the approvals it can see and freezes the deposit while A is open, then its audit
  // append waits on the tenant chain row A holds, so A commits first and B straight after.
  let saved;
  const savedWritten = new Promise(resolve => { saved = resolve; });
  const watched = { query: (...args) => runtime.query(...args), async connect() {
    const client = await runtime.connect(), query = client.query.bind(client), release = client.release.bind(client);
    client.query = async (sql, ...rest) => {
      const result = await query(sql, ...rest);
      if (typeof sql === "string" && sql.includes("INSERT INTO app.v2_payment_stage_due")) saved();
      return result;
    };
    client.release = (...args) => { client.query = query; return release(...args); };
    return client;
  } };
  const task = view.tasks[0];
  const set = k5Command(view, [{ kind: "acceptance" }, { kind: "task", scopeItemId: task.scopeItemId, taskKey: task.taskKey },
    { kind: "date", date: "2099-02-01" }]);
  const setting = createWorkspaceApplication({ pool: watched, sessionId }).paymentSchedule.set(draftJob, set);
  await Promise.race([savedWritten, setting]);
  gate.release();
  await Promise.all([approval, setting]);
  const { rows: [order] } = await admin.query(`SELECT a.created_at < s.recorded_at AS started_first,
      a.id = ANY (s.prior_approval_ids) AS recorded_before
    FROM app.variation_approval a, app.v2_payment_schedule s WHERE a.id=$1 AND s.command_id=$2`, [approvalId, set.commandId]);
  assert.deepEqual(order, { started_first: true, recorded_before: false }, "A began first but was not visible to B");
  const shown = await app.paymentSchedule.read(draftJob);
  assert.equal(shown.schedule.extrasBeforeSchedule, "0.00", "not a 'before' extra");
  assert.equal(shown.schedule.extrasSinceSchedule, "10.00", "counted once, as an extra since the schedule");
  assert.equal(shown.schedule.unscheduledExtras, "0.00");
  // The deposit froze at 30% of the accepted net without A; the £10 goes on the two planned stages.
  assert.equal(k5Pence(shown.schedule.stages[0].amount), k5Pence(view.acceptedTotal) * 30n / 100n);
  assert.equal(k5Pence(shown.schedule.stages[1].amount) + k5Pence(shown.schedule.stages[2].amount),
    k5Pence(view.acceptedTotal) - k5Pence(view.acceptedTotal) * 30n / 100n + 1000n);
  await assertScheduleAddsUp(shown);
  // Desktop Codex P2: the stage's draft counts A, so it lists A's extra too (the same recorded ids decide both).
  await app.paymentSchedule.set(draftJob, k5TaskDone(view, task));
  const due = await app.paymentSchedule.read(draftJob);
  assert.equal(due.schedule.stages[1].status, "due");
  const draft = await app.paymentSchedule.set(draftJob, await k5bDraft(draftJob, 1));
  assert.equal(draft.amount, due.schedule.stages[1].amount);
  assert.ok(draft.countedApprovalIds.includes(approvalId), "the draft counts the late-committed approval");
  const { rows: [revision] } = await admin.query("SELECT description FROM app.variation_revision WHERE id=$1", [extra.revisionId]);
  assert.deepEqual(draft.extras, [revision.description], "and lists its extra");
});

// Desktop Codex P1 at 0ac933b5: an omission larger than what is planned must not leave a planned stage to draft at full value.
test("K5 review: an omission larger than the planned stages takes them to nothing; the stage freezes and drafts at £0", async () => {
  const { app, draftJob } = await k5AcceptedJob();
  await app.quote.activate(draftJob, switchLive());
  const view = await app.paymentSchedule.read(draftJob), task = view.tasks[0];
  await app.paymentSchedule.set(draftJob, k5Command(view, [{ kind: "acceptance" },
    { kind: "task", scopeItemId: task.scopeItemId, taskKey: task.taskKey }, { kind: "date", date: "2099-02-01" }]));
  const total = k5Pence(view.acceptedTotal), deposit = total * 30n / 100n, planned = total - deposit;
  // The deposit is due; omit £30 more than the two planned stages hold.
  const omission = await k5a1Propose(app, draftJob, Number(planned + 3000n), "omission");
  await k5a1Approve(app, draftJob, omission.variationId, omission.revisionId);
  const shown = await app.paymentSchedule.read(draftJob);
  assert.deepEqual(shown.schedule.stages.map(stage => k5Pence(stage.amount)), [deposit, 0n, 0n], "planned stages go to nothing");
  assert.equal(shown.schedule.unscheduledExtras, "-30.00", "only what the planned stages could not absorb waits");
  await assertScheduleAddsUp(shown);
  await app.paymentSchedule.set(draftJob, k5TaskDone(view, task));
  const [frozen] = await k5bFrozen(draftJob, 1);
  assert.equal(BigInt(frozen.amount), 0n, "the stage freezes at £0, not at its planned amount");
  const draft = await app.paymentSchedule.set(draftJob, await k5bDraft(draftJob, 1));
  assert.equal(draft.amount, "0.00", "no draft for more than is left to bill");
  const after = await app.paymentSchedule.read(draftJob);
  assert.deepEqual(after.schedule.stages.map(stage => stage.amount), shown.schedule.stages.map(stage => stage.amount));
  assert.equal(after.schedule.unscheduledExtras, "-30.00");
  await assertScheduleAddsUp(after);
});

test("K5A-2 frozen rows: second firm can't read or write, runtime can't update or delete, 2139 reruns on saved rows", async () => {
  const { app, draftJob, view } = await k5CustomTaskJob();
  const set = k5Command(view, Array.from({ length: 3 }, () => ({ kind: "acceptance" })));
  await app.paymentSchedule.set(draftJob, set);
  assert.equal((await frozenRows(draftJob, set.commandId)).length, 3);
  assert.equal((await frozenEvents(set.commandId)).length, 3);
  const own = await signIn("builder");
  const { context: ownPractice } = await authenticatePracticeSession(runtime, own.sessionId);
  const ownQuery = (sql, values) => withTenant(runtime, ownPractice, db => db.$client.query(sql, values));
  assert.equal((await ownQuery("SELECT 1 FROM app.v2_payment_stage_due WHERE job_id=$1", [draftJob])).rowCount, 3);
  await assert.rejects(ownQuery("UPDATE app.v2_payment_stage_due SET amount_pence=0 WHERE job_id=$1", [draftJob]), { code: "42501" });
  await assert.rejects(ownQuery("DELETE FROM app.v2_payment_stage_due WHERE job_id=$1", [draftJob]), { code: "42501" });
  const outsider = await signIn("second-builder");
  const { context: otherPractice } = await authenticatePracticeSession(runtime, outsider.sessionId);
  for (const context of [otherPractice, outsider.realContext]) {
    const query = (sql, values) => withTenant(runtime, context, db => db.$client.query(sql, values));
    assert.equal((await query("SELECT * FROM app.v2_payment_stage_due WHERE job_id=$1", [draftJob])).rowCount, 0);
    await assert.rejects(query(`INSERT INTO app.v2_payment_stage_due
      (tenant_id,job_id,quote_revision_id,stage_index,command_id,due_at,amount_pence,counted_approval_ids)
      VALUES($1,$2,$3,5,$4,clock_timestamp(),1,'{}')`, [DEMO_TENANT_ID, draftJob, view.quoteRevisionId, randomUUID()]), { code: "42501" });
    await assert.rejects(query("UPDATE app.v2_payment_stage_due SET amount_pence=0 WHERE job_id=$1", [draftJob]), { code: "42501" });
    await assert.rejects(query("DELETE FROM app.v2_payment_stage_due WHERE job_id=$1", [draftJob]), { code: "42501" });
  }
  const catalog = async () => (await admin.query(`SELECT
    (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid='app.v2_payment_stage_due'::regclass) AS forced,
    (SELECT relowner::regrole::text FROM pg_class WHERE oid='app.v2_payment_stage_due'::regclass) AS owner,
    has_table_privilege('jobguard_runtime','app.v2_payment_stage_due','UPDATE,DELETE,TRUNCATE') AS mutable,
    (SELECT relacl::text FROM pg_class WHERE oid='app.v2_payment_schedule_task_done'::regclass) AS task_acl,
    (SELECT array_agg(polname || ':' || pg_get_expr(polqual, polrelid) ORDER BY polname)::text FROM pg_policy
      WHERE polrelid='app.v2_payment_schedule_task_done'::regclass) AS task_policies,
    (SELECT array_agg(confrelid::regclass::text ORDER BY confrelid::regclass::text)::text FROM pg_constraint
      WHERE conrelid='app.v2_payment_schedule_task_done'::regclass AND contype='f') AS task_fks,
    (SELECT count(*)::int FROM app.v2_payment_stage_due) AS frozen,
    (SELECT count(*)::int FROM app.v2_payment_schedule_task_done) AS done`)).rows[0];
  const first = await catalog();
  assert.deepEqual([first.forced, first.owner, first.mutable], [true, "jobguard_migration", false]);
  assert.equal(first.task_fks, "{app.v2_payment_schedule}", "a confirmation binds its own job's schedule only");
  const sql = readFileSync(new URL("../../packages/db/migrations/2139_v2_payment_stage_due.sql", import.meta.url), "utf8");
  // Put back 2138's template-task key and an earlier 2139 draft's quote-line key over the saved K5A rows
  // (NOT VALID keeps rows on custom tasks), then apply 2139 twice: it drops both and adds nothing.
  await admin.query(`ALTER TABLE app.v2_payment_schedule_task_done ADD FOREIGN KEY
      (tenant_id, quote_revision_id, scope_item_id) REFERENCES app.quote_line (tenant_id, quote_revision_id, scope_item_id) NOT VALID;
    ALTER TABLE app.v2_payment_schedule_task_done ADD FOREIGN KEY
      (tenant_id, job_id, quote_revision_id, scope_item_id, template_task_key) REFERENCES
      app.v2_work_plan_task(tenant_id, job_id, quote_revision_id, scope_item_id, template_task_key) NOT VALID`);
  assert.equal((await catalog()).task_fks, "{app.quote_line,app.v2_payment_schedule,app.v2_work_plan_task}");
  await admin.query(sql);
  await admin.query(sql);
  assert.deepEqual(await catalog(), first, "2139 reruns without changing saved rows, grants, policies or keys");
});

// V2-K5A-1 (Q51): the schedule counts every approved extra, whatever its origin, the same way job profit does.
// Test administrator fixture only: give a builder-logged extra another small-builder origin. Origin is NOT NULL
// and immutable (0053), and the Final Check path that raises jobguard_catch extras is out of scope here.
// 0128: a jobguard_catch origin names the shadow signal it came from, so the fixture writes a real signal row for it.
async function k5a1SetOrigin(variationId, origin) {
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const { rows: [extra] } = await client.query("SELECT tenant_id,job_id FROM app.extra_origin WHERE variation_id=$1", [variationId]);
    let signalId = null;
    if (origin === "jobguard_catch") {
      signalId = randomUUID();
      await client.query(`INSERT INTO app.shadow_commercial_signal
        (tenant_id,job_id,id,work_id,signal_type,detector_kind,detector_version,evidence_cutoff_at,description,confidence_band,state,matched_variation_id)
        VALUES($1,$2,$3,$4,'possible_extra','deterministic','k5a1.fixture.v1',clock_timestamp(),'Fictional K5A-1 caught extra','low','candidate',$5)`,
      [extra.tenant_id, extra.job_id, signalId, randomUUID(), variationId]);
    }
    await client.query("UPDATE app.variation SET origin=$2 WHERE id=$1", [variationId, origin]);
    await client.query("UPDATE app.extra_origin SET kind=$2, source_signal_id=$3 WHERE variation_id=$1", [variationId, origin, signalId]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
}
async function k5a1Propose(app, jobId, unitRatePence, direction = "addition") {
  const proposalId = randomUUID();
  const proposed = await app.variation.command(jobId, { version: "variation-command.v1", action: "propose", proposalId,
    scopeItemId: randomUUID(), existingScopeItemId: null, lineageParentScopeItemId: null, description: "Fictional K5A-1 extra",
    captureText: "Fictional K5A-1 extra requested", price: { quantity: "1", unit: "item", unitRatePence, direction } });
  return { variationId: proposalId, revisionId: proposed.variations.find(item => item.id === proposalId).currentRevisionId };
}
const k5a1Approve = (app, jobId, variationId, revisionId) => app.variation.command(jobId, { version: "variation-command.v1",
  action: "approve", variationId, revisionId, approvalId: randomUUID(),
  attestation: "Builder-recorded practice acceptance — not an authenticated customer signature" });
// Straight from variation_approval and variation_revision, as K10 #931 lines 20 to 26 read it.
async function k5a1LatestApproved(jobId) {
  const { rows: [row] } = await admin.query(`SELECT coalesce(sum(r.signed_delta_pence),0)::bigint AS pence
    FROM app.variation_approval a JOIN app.variation_revision r ON (r.tenant_id,r.job_id,r.id)=(a.tenant_id,a.job_id,a.revision_id)
    WHERE a.job_id=$1 AND NOT EXISTS (SELECT 1 FROM app.variation_approval newer
      WHERE (newer.tenant_id,newer.job_id,newer.variation_id)=(a.tenant_id,a.job_id,a.variation_id) AND newer.revision>a.revision)`, [jobId]);
  return BigInt(row.pence);
}

test("K5A-1 every approved extra moves only stages not yet due, whatever its origin; revisions replace, declines add nothing", async () => {
  const { app, draftJob, sessionId } = await k5AcceptedJob();
  await app.quote.activate(draftJob, switchLive());
  const view = await app.paymentSchedule.read(draftJob);
  await app.paymentSchedule.set(draftJob, k5Command(view, [{ kind: "acceptance" }, { kind: "date", date: "2099-01-01" }, { kind: "date", date: "2099-02-01" }]));
  const start = await app.paymentSchedule.read(draftJob);
  assert.deepEqual(start.schedule.stages.map(stage => stage.status), ["due", "planned", "planned"]);
  const firstStage = start.schedule.stages[0].amount;
  const addsUp = async expectedExtrasPence => {
    const read = await app.paymentSchedule.read(draftJob);
    assert.equal(read.schedule.stages[0].amount, firstStage, "a stage already due never moves");
    const staged = read.schedule.stages.reduce((sum, stage) => sum + k5Pence(stage.amount), 0n) + k5Pence(read.schedule.unscheduledExtras);
    assert.equal(staged, k5Pence(read.acceptedTotal) + expectedExtrasPence, "stages add up to accepted net plus all extras, to the penny");
    assert.equal(k5Pence(read.schedule.extrasTotal), await k5a1LatestApproved(draftJob));
    assert.equal(k5Pence(read.schedule.extrasTotal), k5Pence(read.schedule.extrasBeforeSchedule) + k5Pence(read.schedule.extrasSinceSchedule));
    return read;
  };
  let expected = 0n;
  const extras = [];
  for (const [index, origin] of ["builder_logged", "final_review", "jobguard_catch"].entries()) {
    const pence = 700 + index * 100;
    const extra = await k5a1Propose(app, draftJob, pence);
    if (origin !== "builder_logged") await k5a1SetOrigin(extra.variationId, origin);
    await k5a1Approve(app, draftJob, extra.variationId, extra.revisionId);
    assert.equal((await admin.query("SELECT origin FROM app.variation WHERE id=$1", [extra.variationId])).rows[0].origin, origin);
    expected += BigInt(pence);
    await addsUp(expected);
    extras.push(extra);
  }
  // A second approved revision of the jobguard_catch extra replaces the first; it is never added twice.
  const catchExtra = extras[2], revisionId = randomUUID();
  await app.variation.command(draftJob, { version: "variation-command.v1", action: "revise", variationId: catchExtra.variationId,
    revisionId, expectedRevisionId: catchExtra.revisionId, description: "Fictional K5A-1 extra, revised",
    price: { quantity: "1", unit: "item", unitRatePence: 1500, direction: "addition" } });
  await addsUp(expected, "an unapproved revision adds nothing");
  await k5a1Approve(app, draftJob, catchExtra.variationId, revisionId);
  expected += 1500n - 900n;
  await addsUp(expected);
  // A declined extra adds nothing.
  const declined = await k5a1Propose(app, draftJob, 4200);
  await app.variation.command(draftJob, { version: "variation-command.v1", action: "reject", variationId: declined.variationId,
    revisionId: declined.revisionId, rejectionId: randomUUID() });
  const final = await addsUp(expected);
  assert.equal(final.schedule.extrasSinceSchedule, "30.00");
  // Rule 30: the second firm sees no schedule for this firm's job.
  const outsider = await signIn("second-builder");
  await assert.rejects(createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId }).paymentSchedule.read(draftJob), { code: "NOT_FOUND" });
  assert.ok((await createWorkspaceApplication({ pool: runtime, sessionId }).paymentSchedule.read(draftJob)).schedule, "positive control");
});

test("K5A-1 frozen stages keep their amount, and count a newly counted origin only if approved before they froze", async () => {
  const { app, draftJob } = await k5AcceptedJob();
  await app.quote.activate(draftJob, switchLive());
  const view = await app.paymentSchedule.read(draftJob), task = view.tasks[0];
  const set = k5Command(view, [{ kind: "acceptance" }, { kind: "task", scopeItemId: task.scopeItemId, taskKey: task.taskKey }, { kind: "date", date: "2099-02-01" }]);
  await app.paymentSchedule.set(draftJob, set);
  const before = await k5a1Propose(app, draftJob, 1100);
  await k5a1SetOrigin(before.variationId, "jobguard_catch");
  await k5a1Approve(app, draftJob, before.variationId, before.revisionId);
  const [counted] = (await admin.query("SELECT id FROM app.variation_approval WHERE variation_id=$1", [before.variationId])).rows;
  const done = { version: "payment-schedule-task-done.v1", commandId: randomUUID(), jobId: draftJob,
    quoteRevisionId: view.quoteRevisionId, expectedVersion: 1, scopeItemId: task.scopeItemId, taskKey: task.taskKey };
  await app.paymentSchedule.set(draftJob, done);
  const frozen = (await frozenRows(draftJob, done.commandId)).find(row => row.stage_index === 1);
  assert.ok(frozen, "the task stage froze when it became due");
  assert.ok(frozen.counted.includes(counted.id), "the catch extra approved before the stage froze is in its counted ids");
  const at = await app.paymentSchedule.read(draftJob);
  const after = await k5a1Propose(app, draftJob, 1300);
  await k5a1SetOrigin(after.variationId, "final_review");
  await k5a1Approve(app, draftJob, after.variationId, after.revisionId);
  const [late] = (await admin.query("SELECT id FROM app.variation_approval WHERE variation_id=$1", [after.variationId])).rows;
  const read = await app.paymentSchedule.read(draftJob);
  assert.equal(read.schedule.stages[1].amount, at.schedule.stages[1].amount, "a frozen stage is never re-split");
  assert.equal(k5Pence(read.schedule.stages[2].amount), k5Pence(at.schedule.stages[2].amount) + 1300n);
  assert.ok(!(await frozenRows(draftJob, done.commandId)).find(row => row.stage_index === 1).counted.includes(late.id));
  await assertScheduleAddsUp(read);
});

// V2-K5B-1 (Q58): a due stage gets a draft of its invoice from the frozen row. Nothing is issued, posted or sent.
// Draft commands name the quote revision the builder is looking at: the job's saved schedule's.
const k5bRevision = async jobId => (await admin.query("SELECT quote_revision_id FROM app.v2_payment_schedule WHERE job_id = $1",
  [jobId])).rows[0]?.quote_revision_id ?? randomUUID();
const k5bDraft = async (jobId, stageIndex, commandId = randomUUID()) => ({ version: "v2-stage-draft-command.v1", commandId,
  quoteRevisionId: await k5bRevision(jobId), stageIndex });
const k5bWithdraw = async (jobId, stageIndex, draftNo, commandId = randomUUID()) => ({ version: "v2-stage-draft-withdraw-command.v1",
  commandId, quoteRevisionId: await k5bRevision(jobId), stageIndex, draftNo, reason: "Fictional K5B-1 withdrawal" });
const k5bFrozen = async (jobId, index) => (await admin.query(`SELECT amount_pence::text AS amount, counted_approval_ids::text[] AS ids
  FROM app.v2_payment_stage_due WHERE job_id=$1 AND stage_index=$2`, [jobId, index])).rows;
const k5bMoney = async jobId => (await admin.query(`SELECT
  (SELECT count(*)::int FROM app.customer_invoice WHERE job_id=$1) AS invoices,
  (SELECT count(*)::int FROM app.final_account_lock WHERE job_id=$1) AS locks,
  (SELECT count(*)::int FROM app.journal) AS journals, (SELECT count(*)::int FROM app.journal_line) AS journal_lines,
  (SELECT count(*)::int FROM app.audit_event WHERE subject_ref=$1::text AND event_type LIKE '%invoice%') AS invoice_events`, [jobId])).rows[0];
async function k5bSchedule(triggers) {
  const fixture = await k5AcceptedJob();
  await fixture.app.quote.activate(fixture.draftJob, switchLive());
  const view = await fixture.app.paymentSchedule.read(fixture.draftJob);
  await fixture.app.paymentSchedule.set(fixture.draftJob, k5Command(view, triggers));
  return { ...fixture, view: await fixture.app.paymentSchedule.read(fixture.draftJob) };
}

test("K5B-1 done when: the deposit's draft equals its frozen row; withdraw and draft again with the same amount; nothing else moves", async () => {
  const { app, draftJob, cookies, csrfToken } = await k5bSchedule([{ kind: "acceptance" }, { kind: "date", date: "2099-01-01" }, { kind: "date", date: "2099-02-01" }]);
  const before = { effects: await effectCounts(), money: await k5bMoney(draftJob) };
  const [frozen] = await k5bFrozen(draftJob, 0);
  const path = `/api/jobs/${draftJob}/payment-schedule`;
  const first = await json(await request(path, { cookies, csrf: csrfToken, body: await k5bDraft(draftJob, 0) }));
  assert.equal(first.draftNo, 1);
  assert.equal(k5Pence(first.amount), BigInt(frozen.amount));
  assert.deepEqual([...first.countedApprovalIds].sort(), [...frozen.ids].sort());
  assert.equal(first.label, "Draft · not an invoice · not sent");
  const read = await app.paymentSchedule.read(draftJob);
  assert.deepEqual(read.schedule.stages[0].drafts.map(draft => draft.draftNo), [1]);
  assert.equal(read.schedule.stages[0].drafts[0].amount, read.schedule.stages[0].amount, "the draft shows what the screen showed");
  // A second draft while one is live is refused; withdraw, then draft 2 has the same frozen amount.
  assert.equal((await json(await request(path, { cookies, csrf: csrfToken, body: await k5bDraft(draftJob, 0) }), 409)).code, "STAGE_DRAFT_LIVE");
  const withdrawn = await app.paymentSchedule.set(draftJob, await k5bWithdraw(draftJob, 0, 1));
  assert.ok(withdrawn.withdrawnAt);
  const second = await app.paymentSchedule.set(draftJob, await k5bDraft(draftJob, 0));
  assert.equal(second.draftNo, 2);
  assert.equal(second.amount, first.amount);
  assert.deepEqual(await k5bFrozen(draftJob, 0), [frozen], "the frozen row never changes");
  const events = (await admin.query(`SELECT event_type FROM app.audit_event WHERE subject_ref=$1 AND event_type LIKE 'v2.billing_stage.draft_%'
    ORDER BY sequence`, [draftJob])).rows.map(row => row.event_type);
  assert.deepEqual(events, ["v2.billing_stage.draft_made", "v2.billing_stage.draft_withdrawn", "v2.billing_stage.draft_made"]);
  assert.deepEqual({ effects: await effectCounts(), money: await k5bMoney(draftJob) }, before, "no invoice, lock, fee or send");
  await verifyTenantChain(DEMO_TENANT_ID);
});

test("K5B-1 a date stage due earlier is frozen at the due moment by the first read; an extra approved since stays out", async () => {
  // A past date is due from the schedule start (the cap), so an extra approved after the start came after the due moment.
  const { app, draftJob } = await k5bSchedule([{ kind: "acceptance" }, { kind: "date", date: "2020-01-01" }, { kind: "date", date: "2099-02-01" }]);
  // K5 review P1: the read inside k5bSchedule found the stage due, so it stored the freeze; no screen shows an unstored due amount.
  assert.equal((await k5bFrozen(draftJob, 1)).length, 1, "the first read that finds a date stage due freezes it");
  const extra = await k5a1Propose(app, draftJob, 1200);
  await k5a1Approve(app, draftJob, extra.variationId, extra.revisionId);
  const shown = await app.paymentSchedule.read(draftJob);
  assert.equal(shown.schedule.stages[1].status, "due");
  const draft = await app.paymentSchedule.set(draftJob, await k5bDraft(draftJob, 1));
  assert.equal(draft.amount, shown.schedule.stages[1].amount, "the draft equals the projection shown before the press");
  const [frozen] = await k5bFrozen(draftJob, 1);
  assert.equal(k5Pence(draft.amount), BigInt(frozen.amount));
  const approval = (await admin.query("SELECT id FROM app.variation_approval WHERE variation_id=$1", [extra.variationId])).rows[0].id;
  assert.equal(frozen.ids.includes(approval), false, "the later extra is not counted");
  const after = await app.paymentSchedule.read(draftJob);
  assert.deepEqual(after.schedule.stages.map(stage => stage.amount), shown.schedule.stages.map(stage => stage.amount));
  assert.equal((await admin.query("SELECT due_at < (SELECT created_at FROM app.variation_approval WHERE id=$2) AS before FROM app.v2_payment_stage_due WHERE job_id=$1 AND stage_index=1",
    [draftJob, approval])).rows[0].before, true);
});

// K5 review P1: an approval whose transaction began before a date stage's midnight but commits after it.
for (const commitsFirst of [true, false]) {
  test(`K5 review: an approval stamped before a date stage's midnight ${commitsFirst
    ? "and committed before the first read is counted in the stage" : "but committed after the first read goes after the stage"}`, async () => {
    const { app, draftJob } = await k5AcceptedJob();
    await app.quote.activate(draftJob, switchLive());
    const { rows: [day] } = await admin.query(`SELECT d::text AS date,
      to_char((d::timestamp AT TIME ZONE 'Europe/London') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS due
      FROM (SELECT (clock_timestamp() AT TIME ZONE 'Europe/London')::date AS d) today`);
    const view = await app.paymentSchedule.read(draftJob);
    await app.paymentSchedule.set(draftJob, k5Command(view,
      [{ kind: "date", date: day.date }, { kind: "date", date: "2099-01-01" }, { kind: "date", date: "2099-02-01" }]));
    // Only the test administrator moves the schedule start back a day, so the first stage is due at today's midnight.
    await admin.query(`UPDATE app.v2_payment_schedule SET recorded_at = $2::timestamptz - interval '1 day' WHERE job_id=$1`,
      [draftJob, day.due]);
    assert.equal((await k5bFrozen(draftJob, 0)).length, 0, "nothing has read the schedule since it became due");
    const extra = await k5a1Propose(app, draftJob, 1000);
    const { rows: [revision] } = await admin.query(`SELECT tenant_id, revision, content_hash, signed_delta_pence,
      confirmed_by_membership_id AS actor_membership_id FROM app.variation_revision WHERE id=$1`, [extra.revisionId]);
    // An approval transaction that began one second before midnight: the administrator writes it with that stamp,
    // and commits it either before or after the first read that finds the stage due.
    const approvalId = randomUUID();
    const approval = await admin.connect();
    let first;
    try {
      await approval.query("BEGIN");
      await approval.query(`INSERT INTO app.variation_approval (id,tenant_id,job_id,variation_id,revision_id,revision,
          content_hash,signed_delta_pence,method,actor_membership_id,approved_at,created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'builder_attestation',$9,$10::timestamptz - interval '1 second',
          $10::timestamptz - interval '1 second')`, [approvalId, revision.tenant_id, draftJob, extra.variationId,
        extra.revisionId, revision.revision, revision.content_hash, revision.signed_delta_pence, revision.actor_membership_id, day.due]);
      if (commitsFirst) await approval.query("COMMIT");
      first = await app.paymentSchedule.read(draftJob);
      if (!commitsFirst) await approval.query("COMMIT");
    } catch (error) {
      await approval.query("ROLLBACK").catch(() => {});
      throw error;
    } finally { approval.release(); }
    assert.deepEqual([first.schedule.stages[0].status, first.schedule.stages[0].frozen], ["due", true],
      "the read that first finds the stage due stores it");
    const [frozen] = await k5bFrozen(draftJob, 0);
    assert.equal(BigInt(frozen.amount), k5Pence(first.schedule.stages[0].amount));
    assert.equal(frozen.ids.includes(approvalId), commitsFirst);
    const later = await app.paymentSchedule.read(draftJob);
    assert.equal(later.schedule.stages[0].amount, first.schedule.stages[0].amount, "a due amount never changes");
    // 30% of the accepted net, plus a share of the £10 extra only when the stage counted it.
    const base = k5Pence(first.acceptedTotal) * 30n / 100n;
    const shown = k5Pence(later.schedule.stages[0].amount);
    if (commitsFirst) assert.ok(shown >= base + 200n, `counted: ${shown} vs ${base}`);
    else assert.ok(shown >= base && shown <= base + 1n, `not counted: ${shown} vs ${base}`);
    await assertScheduleAddsUp(later);
  });
}

test("K5B-1 refusals: a stage not due, the database without a frozen row or with a different amount, replay and conflict, append only", async () => {
  const { app, draftJob, view } = await k5bSchedule([{ kind: "acceptance" }, { kind: "date", date: "2099-01-01" }, { kind: "date", date: "2099-02-01" }]);
  await assert.rejects(app.paymentSchedule.set(draftJob, await k5bDraft(draftJob, 1)), { code: "STAGE_NOT_DUE" });
  assert.equal((await k5bFrozen(draftJob, 1)).length, 0, "nothing frozen");
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_stage_invoice_draft WHERE job_id=$1", [draftJob])).rows[0].n, 0);
  await assert.rejects(app.paymentSchedule.set(draftJob, await k5bDraft(draftJob, 7)), { code: "SCHEDULE_INVALID" });
  await assert.rejects(app.paymentSchedule.set(draftJob, await k5bWithdraw(draftJob, 0, 1)), { code: "STAGE_DRAFT_NOT_FOUND" });
  // Desktop Codex P1: a tab still showing another accepted quote's schedule can neither draft nor withdraw here.
  const elsewhere = { quoteRevisionId: randomUUID() };
  // The acceptance stage froze when the schedule was set, so a stale draft must leave that row as it was and add no draft.
  const frozenBefore = await k5bFrozen(draftJob, 0);
  await assert.rejects(app.paymentSchedule.set(draftJob, { ...await k5bDraft(draftJob, 0), ...elsewhere }), { code: "SCHEDULE_STALE" });
  assert.deepEqual(await k5bFrozen(draftJob, 0), frozenBefore, "a stale draft freezes nothing new");
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_stage_invoice_draft WHERE job_id=$1", [draftJob])).rows[0].n, 0,
    "a stale draft makes no draft");
  const command = await k5bDraft(draftJob, 0);
  const made = await app.paymentSchedule.set(draftJob, command);
  await assert.rejects(app.paymentSchedule.set(draftJob, { ...await k5bWithdraw(draftJob, 0, made.draftNo), ...elsewhere }),
    { code: "SCHEDULE_STALE" });
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_stage_invoice_draft_withdrawal WHERE job_id=$1",
    [draftJob])).rows[0].n, 0, "a stale withdrawal withdraws nothing");
  assert.deepEqual(await app.paymentSchedule.set(draftJob, command), made, "a replay returns the stored draft");
  await assert.rejects(app.paymentSchedule.set(draftJob, { ...command, stageIndex: 1 }), { code: "STAGE_DRAFT_COMMAND_CONFLICT" });
  const actor = (await admin.query("SELECT actor_membership_id AS id FROM app.v2_stage_invoice_draft WHERE command_id=$1", [command.commandId])).rows[0].id;
  const insert = (stage, amount, no) => admin.query(`INSERT INTO app.v2_stage_invoice_draft (tenant_id,job_id,quote_revision_id,stage_index,
    draft_no,command_id,amount_pence,counted_approval_ids,request_digest,actor_membership_id)
    SELECT $1,$2,$3,$4,$7,$5,$6,'{}',repeat('0',64),$8`, [DEMO_TENANT_ID, draftJob, view.quoteRevisionId, stage, randomUUID(), amount, no, actor]);
  await assert.rejects(insert(1, 100, 1), { code: "23503" }, "no draft without a frozen stage");
  const [frozen] = await k5bFrozen(draftJob, 0);
  await assert.rejects(insert(0, Number(frozen.amount) + 1, 2), /V2_STAGE_DRAFT_NOT_FROZEN_AMOUNT|V2_STAGE_DRAFT_LIVE/u);
  for (const sql of ["UPDATE app.v2_stage_invoice_draft SET amount_pence=0 WHERE job_id=$1", "DELETE FROM app.v2_stage_invoice_draft WHERE job_id=$1"]) {
    await assert.rejects(admin.query(sql, [draftJob]));
  }
});

test("K5B-1 the second firm sees and writes no draft or withdrawal, and 2140 reruns without change", async () => {
  const { app, draftJob, view } = await k5bSchedule([{ kind: "acceptance" }, { kind: "date", date: "2099-01-01" }, { kind: "date", date: "2099-02-01" }]);
  await app.paymentSchedule.set(draftJob, await k5bDraft(draftJob, 0));
  await app.paymentSchedule.set(draftJob, await k5bWithdraw(draftJob, 0, 1));
  const outsider = await signIn("second-builder");
  const otherApp = createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId });
  await assert.rejects(otherApp.paymentSchedule.set(draftJob, await k5bDraft(draftJob, 0)), { code: "NOT_FOUND" });
  const { context: otherPractice } = await authenticatePracticeSession(runtime, outsider.sessionId);
  for (const context of [otherPractice, outsider.realContext]) {
    const query = (sql, values) => withTenant(runtime, context, db => db.$client.query(sql, values));
    for (const table of ["app.v2_stage_invoice_draft", "app.v2_stage_invoice_draft_withdrawal"]) {
      assert.equal((await query(`SELECT 1 FROM ${table} WHERE job_id=$1`, [draftJob])).rowCount, 0);
    }
  }
  const catalog = async () => (await admin.query(`SELECT c.relname, c.relrowsecurity AND c.relforcerowsecurity AS forced,
      has_table_privilege('jobguard_runtime', c.oid, 'UPDATE,DELETE,TRUNCATE') AS mutable,
      (SELECT array_agg(polname ORDER BY polname) FROM pg_policy WHERE polrelid = c.oid) AS policies,
      (SELECT array_agg(tgname ORDER BY tgname) FROM pg_trigger WHERE tgrelid = c.oid AND NOT tgisinternal) AS triggers
    FROM pg_class c WHERE c.oid IN ('app.v2_stage_invoice_draft'::regclass, 'app.v2_stage_invoice_draft_withdrawal'::regclass)
    ORDER BY c.relname`)).rows;
  const first = await catalog();
  assert.ok(first.every(row => row.forced && !row.mutable));
  const rows = async () => (await admin.query("SELECT count(*)::int AS n FROM app.v2_stage_invoice_draft WHERE job_id=$1", [draftJob])).rows[0].n;
  const count = await rows();
  await admin.query(readFileSync(new URL("../../packages/db/migrations/2140_v2_stage_invoice_draft.sql", import.meta.url), "utf8"));
  assert.deepEqual(await catalog(), first);
  assert.equal(await rows(), count);
  assert.ok(view);
});

test("K5B-1 a draft lists only extras approved since the schedule; a draft's command id refuses on the schedule commands", async () => {
  const fixture = await k5AcceptedJob();
  await fixture.app.quote.activate(fixture.draftJob, switchLive());
  // Approved before the schedule exists: replay keeps it out of every stage, so the draft must not claim it.
  const prior = await k5a1Propose(fixture.app, fixture.draftJob, 900);
  await k5a1Approve(fixture.app, fixture.draftJob, prior.variationId, prior.revisionId);
  const view = await fixture.app.paymentSchedule.read(fixture.draftJob);
  const triggers = [{ kind: "acceptance" }, { kind: "date", date: "2099-01-01" }, { kind: "date", date: "2099-02-01" }];
  await fixture.app.paymentSchedule.set(fixture.draftJob, k5Command(view, triggers));
  const draft = await fixture.app.paymentSchedule.set(fixture.draftJob, await k5bDraft(fixture.draftJob, 0));
  assert.deepEqual(draft.extras, [], "an extra approved before the schedule is not in this draft");
  const used = draft.commandId;
  await assert.rejects(fixture.app.paymentSchedule.set(fixture.draftJob, { ...k5Command(view, triggers), commandId: used }), { code: "SCHEDULE_REPLAY_CONFLICT" });
  await assert.rejects(fixture.app.paymentSchedule.set(fixture.draftJob, { ...k5TaskDone(view, { scopeItemId: randomUUID(), taskKey: "fictional-task" }), commandId: used }),
    { code: "SCHEDULE_REPLAY_CONFLICT" });
});

test("K5 repair: a stage on an approved extra's task can be set, confirmed and drafted; a confirmation on another job is refused", async () => {
  const job = await k5AcceptedJob();
  const { app, draftJob } = job;
  await app.quote.activate(draftJob, switchLive());
  // Approve an extra on a new scope item, then plan it: its task lives only in the effective plan.
  const proposalId = randomUUID(), extraScope = randomUUID();
  const proposed = await app.variation.command(draftJob, { version: "variation-command.v1", action: "propose", proposalId,
    scopeItemId: extraScope, existingScopeItemId: null, lineageParentScopeItemId: null, description: "Fictional K5 extra task",
    captureText: "Fictional K5 extra task requested", price: { quantity: "1", unit: "item", unitRatePence: 900, direction: "addition" } });
  const revisionId = proposed.variations.find(item => item.id === proposalId).currentRevisionId;
  await k5a1Approve(app, draftJob, proposalId, revisionId);
  await job.edit({ ...planEdit(await job.read(), { scopeItemId: extraScope, key: customTaskKey },
    { position: 1, trade: "joiner", durationMinutes: 30 }), variationRevisionId: revisionId });
  const view = await app.paymentSchedule.read(draftJob);
  const extra = { kind: "task", scopeItemId: extraScope, taskKey: customTaskKey };
  assert.ok(view.tasks.some(task => task.scopeItemId === extraScope && task.taskKey === customTaskKey),
    "the approved extra's task is offered as a trigger");
  assert.equal((await admin.query("SELECT 1 FROM app.quote_line WHERE scope_item_id=$1", [extraScope])).rowCount, 0,
    "the extra's scope item is not on the accepted quote");
  await app.paymentSchedule.set(draftJob, k5Command(view, [{ kind: "acceptance" }, extra, { kind: "date", date: "2099-01-01" }]));
  const done = k5TaskDone(view, extra);
  await app.paymentSchedule.set(draftJob, done);
  const after = await app.paymentSchedule.read(draftJob);
  assert.deepEqual(after.schedule.stages.map(stage => stage.status), ["due", "due", "planned"]);
  const [frozen] = await k5bFrozen(draftJob, 1);
  const draft = await app.paymentSchedule.set(draftJob, await k5bDraft(draftJob, 1));
  assert.equal(k5Pence(draft.amount), BigInt(frozen.amount), "the extra's stage drafts from its frozen row");
  // The database still binds a confirmation to this job's schedule: another job's revision is refused.
  const other = await k5AcceptedJob();
  const { rows: [actor] } = await admin.query("SELECT actor_membership_id AS id FROM app.v2_payment_schedule_task_done WHERE command_id=$1",
    [done.commandId]);
  const { context } = await authenticatePracticeSession(runtime, job.sessionId);
  await assert.rejects(withTenant(runtime, context, db => db.$client.query(`INSERT INTO app.v2_payment_schedule_task_done
    (tenant_id,job_id,quote_revision_id,command_id,expected_version,scope_item_id,template_task_key,actor_membership_id)
    VALUES ($1,$2,$3,$4,9,$5,$6,$7)`, [context.tenantId, other.draftJob, view.quoteRevisionId, randomUUID(), extraScope,
    customTaskKey, actor.id])), { code: "23503" });
  await assertScheduleAddsUp(await app.paymentSchedule.read(draftJob));
  await verifyTenantChain(DEMO_TENANT_ID);
});

// A pool whose connections run `before` ahead of the first statement matching `marker`, inside the command's transaction.
function k5RacingPool(marker, before) {
  let hits = 0;
  const pool = { query: (...args) => runtime.query(...args), async connect() {
    const client = await runtime.connect(), query = client.query.bind(client), release = client.release.bind(client);
    client.query = async (sql, ...rest) => {
      if (typeof sql === "string" && sql.includes(marker) && ++hits === 1) {
        let timer;
        await Promise.race([before(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`the racing step before "${marker}" did not finish`)), 15_000);
        })]).finally(() => clearTimeout(timer));
      }
      return query(sql, ...rest);
    };
    client.release = (...args) => { client.query = query; return release(...args); };
    return client;
  } };
  return { pool, hits: () => hits };
}

test("K5 review: an omission approved while its extra's task is being confirmed refuses the confirmation", async () => {
  // Desktop Codex P1 at 11863085: approvals don't take the plan lock. An omission approved after the plan check
  // could be counted in the task stage's frozen amount while the removed task was recorded done.
  const job = await k5AcceptedJob();
  const { app, draftJob } = job;
  await app.quote.activate(draftJob, switchLive());
  const proposalId = randomUUID(), extraScope = randomUUID();
  const price = { quantity: "1", unit: "item", unitRatePence: 900 };
  const proposed = await app.variation.command(draftJob, { version: "variation-command.v1", action: "propose", proposalId,
    scopeItemId: extraScope, existingScopeItemId: null, lineageParentScopeItemId: null, description: "Fictional K5 raced extra",
    captureText: "Fictional K5 raced extra requested", price: { ...price, direction: "addition" } });
  const revisionId = proposed.variations.find(item => item.id === proposalId).currentRevisionId;
  await k5a1Approve(app, draftJob, proposalId, revisionId);
  await job.edit({ ...planEdit(await job.read(), { scopeItemId: extraScope, key: customTaskKey },
    { position: 1, trade: "joiner", durationMinutes: 30 }), variationRevisionId: revisionId });
  const view = await app.paymentSchedule.read(draftJob);
  const extra = { kind: "task", scopeItemId: extraScope, taskKey: customTaskKey };
  await app.paymentSchedule.set(draftJob, k5Command(view, [{ kind: "acceptance" }, extra, { kind: "date", date: "2099-01-01" }]));
  // The extra is revised to an omission now; its approval lands inside the confirmation, after the plan check.
  const flipId = randomUUID();
  await app.variation.command(draftJob, { version: "variation-command.v1", action: "revise", variationId: proposalId,
    revisionId: flipId, expectedRevisionId: revisionId, description: "Fictional K5 raced extra no longer needed",
    price: { ...price, direction: "omission" } });
  const raced = k5RacingPool("INSERT INTO app.v2_payment_schedule_task_done", () => k5a1Approve(app, draftJob, proposalId, flipId));
  const done = k5TaskDone(view, extra);
  await assert.rejects(createWorkspaceApplication({ pool: raced.pool, sessionId: job.sessionId }).paymentSchedule.set(draftJob, done),
    { code: "SCHEDULE_INVALID" });
  assert.equal(raced.hits(), 1, "the omission was approved inside the confirmation");
  assert.equal((await admin.query("SELECT 1 FROM app.v2_payment_schedule_task_done WHERE command_id=$1", [done.commandId])).rowCount, 0,
    "the removed task is not recorded done");
  assert.deepEqual(await frozenRows(draftJob, done.commandId), [], "nothing froze");
  const after = await app.paymentSchedule.read(draftJob);
  assert.equal(after.tasks.some(task => task.scopeItemId === extraScope), false, "the omission took the task out of the plan");
  assert.equal(after.schedule.stages[1].status, "planned");
  await assertScheduleAddsUp(after);
});

test("K5 review: an omission approved while a schedule naming its extra's task is saved refuses the schedule", async () => {
  // Desktop Codex P1 at 297ca189: the omission would sit in the schedule's opening approvals while the task it removed
  // stayed a trigger on the immutable schedule, so the stage could never become due.
  const job = await k5AcceptedJob();
  const { app, draftJob } = job;
  await app.quote.activate(draftJob, switchLive());
  const proposalId = randomUUID(), extraScope = randomUUID();
  const price = { quantity: "1", unit: "item", unitRatePence: 900 };
  const proposed = await app.variation.command(draftJob, { version: "variation-command.v1", action: "propose", proposalId,
    scopeItemId: extraScope, existingScopeItemId: null, lineageParentScopeItemId: null, description: "Fictional K5 raced schedule extra",
    captureText: "Fictional K5 raced schedule extra requested", price: { ...price, direction: "addition" } });
  const revisionId = proposed.variations.find(item => item.id === proposalId).currentRevisionId;
  await k5a1Approve(app, draftJob, proposalId, revisionId);
  await job.edit({ ...planEdit(await job.read(), { scopeItemId: extraScope, key: customTaskKey },
    { position: 1, trade: "joiner", durationMinutes: 30 }), variationRevisionId: revisionId });
  const view = await app.paymentSchedule.read(draftJob);
  const flipId = randomUUID();
  await app.variation.command(draftJob, { version: "variation-command.v1", action: "revise", variationId: proposalId,
    revisionId: flipId, expectedRevisionId: revisionId, description: "Fictional K5 raced schedule extra no longer needed",
    price: { ...price, direction: "omission" } });
  const raced = k5RacingPool("INSERT INTO app.v2_payment_schedule\n", () => k5a1Approve(app, draftJob, proposalId, flipId));
  const set = k5Command(view, [{ kind: "acceptance" }, { kind: "task", scopeItemId: extraScope, taskKey: customTaskKey },
    { kind: "date", date: "2099-01-01" }]);
  await assert.rejects(createWorkspaceApplication({ pool: raced.pool, sessionId: job.sessionId }).paymentSchedule.set(draftJob, set),
    { code: "SCHEDULE_INVALID" });
  assert.equal(raced.hits(), 1, "the omission was approved inside the save");
  assert.equal((await admin.query("SELECT 1 FROM app.v2_payment_schedule WHERE command_id=$1", [set.commandId])).rowCount, 0,
    "no schedule binds the removed task");
  assert.deepEqual(await frozenRows(draftJob, set.commandId), [], "nothing froze");
});

test("K5 repair: drafting a date stage late keeps the shown amount when an earlier approval was not counted by a later task freeze", async () => {
  // Desktop Codex P1 on e658c75. Order on the clock: schedule start < approval < date stage due < task frozen, but the
  // approval committed after the task froze (the late-commit race), so the task's frozen row does not count it.
  const { app, draftJob, view, custom } = await k5CustomTaskJob();
  const { rows: [{ yesterday }] } = await admin.query(
    "SELECT ((clock_timestamp() AT TIME ZONE 'Europe/London')::date - 1)::text AS yesterday");
  const set = k5Command(view, [{ kind: "date", date: yesterday }, custom, { kind: "date", date: "2099-01-01" }]);
  await app.paymentSchedule.set(draftJob, set);
  const done = k5TaskDone(view, custom);
  await app.paymentSchedule.set(draftJob, done);
  const extra = await k5a1Propose(app, draftJob, 1000);
  await k5a1Approve(app, draftJob, extra.variationId, extra.revisionId);
  // Test administrator only: put the schedule start three days back and the approval just after it, the times the
  // late-commit race leaves behind. Replica mode skips the approval's immutability trigger for this one fixture write.
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE app.v2_payment_schedule SET recorded_at = clock_timestamp() - interval '3 days' WHERE command_id=$1", [set.commandId]);
    await client.query(`UPDATE app.variation_approval SET created_at = clock_timestamp() - interval '3 days' + interval '1 minute'
      WHERE job_id=$1 AND variation_id=$2`, [draftJob, extra.variationId]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  const [taskRow] = await k5bFrozen(draftJob, 1);
  assert.deepEqual(taskRow.ids, [], "the task froze without the approval");
  const shown = await app.paymentSchedule.read(draftJob);
  assert.deepEqual(shown.schedule.stages.map(stage => stage.status), ["due", "due", "planned"]);
  const draft = await app.paymentSchedule.set(draftJob, await k5bDraft(draftJob, 0));
  assert.equal(draft.amount, shown.schedule.stages[0].amount, "the draft equals the amount shown before the press");
  assert.deepEqual(draft.countedApprovalIds, [], "the late approval stays after the task freeze");
  const after = await app.paymentSchedule.read(draftJob);
  assert.deepEqual(after.schedule.stages.map(stage => stage.amount), shown.schedule.stages.map(stage => stage.amount));
  assert.equal(after.schedule.unscheduledExtras, shown.schedule.unscheduledExtras);
  await assertScheduleAddsUp(after);
});

test("K5 repair: a read that races an approval commit reads again, so every number comes from one moment", async () => {
  // Desktop Codex P2 on e658c75: each READ COMMITTED query has its own snapshot. An approval commits while a read is
  // between its queries; the read must notice and return what a fresh read returns.
  const { app, draftJob, sessionId } = await k5bSchedule([{ kind: "acceptance" }, { kind: "date", date: "2099-01-01" }, { kind: "date", date: "2099-02-01" }]);
  const extra = await k5a1Propose(app, draftJob, 1000);
  let factsReads = 0;
  const racing = { query: (...args) => runtime.query(...args), async connect() {
    const client = await runtime.connect(), query = client.query.bind(client), release = client.release.bind(client);
    client.query = async (sql, ...rest) => {
      if (typeof sql === "string" && sql.includes("a.id,a.variation_id,a.signed_delta_pence AS pence")) {
        if (++factsReads === 1) await k5a1Approve(app, draftJob, extra.variationId, extra.revisionId);
      }
      return query(sql, ...rest);
    };
    client.release = (...args) => { client.query = query; return release(...args); };
    return client;
  } };
  const raced = await createWorkspaceApplication({ pool: racing, sessionId }).paymentSchedule.read(draftJob);
  assert.equal(factsReads, 2, "the read noticed the commit and read again");
  assert.deepEqual(raced, await app.paymentSchedule.read(draftJob), "the raced read equals a fresh read");
  assert.equal(raced.schedule.extrasTotal, "10.00");
  await assertScheduleAddsUp(raced);
});

test("K5 repair: a draft lists each extra once, at its latest counted revision, and a later approval leaves the draft alone", async () => {
  // Desktop Codex P2 on f31ff4d: two approved revisions of one extra listed both descriptions under the draft's extras.
  const { app, draftJob, view, custom } = await k5CustomTaskJob();
  await app.paymentSchedule.set(draftJob, k5Command(view, [{ kind: "acceptance" }, custom, { kind: "date", date: "2099-01-01" }]));
  const extra = await k5a1Propose(app, draftJob, 10000);
  await k5a1Approve(app, draftJob, extra.variationId, extra.revisionId);
  const revise = async (description, unitRatePence, expectedRevisionId) => {
    const revisionId = randomUUID();
    await app.variation.command(draftJob, { version: "variation-command.v1", action: "revise", variationId: extra.variationId,
      revisionId, expectedRevisionId, description, price: { quantity: "1", unit: "item", unitRatePence, direction: "addition" } });
    await k5a1Approve(app, draftJob, extra.variationId, revisionId);
    return revisionId;
  };
  const second = await revise("Fictional K5 extra, revised", 15000, extra.revisionId);
  // The task stage freezes after both approvals, so it counts both; its draft names the extra once, at the latest revision.
  await app.paymentSchedule.set(draftJob, k5TaskDone(view, custom));
  const { rows: [{ ids }] } = await admin.query(`SELECT array_agg(id::text) AS ids FROM app.variation_approval
    WHERE job_id=$1 AND variation_id=$2`, [draftJob, extra.variationId]);
  assert.equal(ids.length, 2, "two approved revisions of one extra");
  const draft = await app.paymentSchedule.set(draftJob, await k5bDraft(draftJob, 1));
  assert.deepEqual([...draft.countedApprovalIds].sort(), [...ids].sort(), "the draft counts both approvals");
  assert.deepEqual(draft.extras, ["Fictional K5 extra, revised"], "one line, the latest counted revision");
  await revise("Fictional K5 extra, revised again", 20000, second);
  const after = await app.paymentSchedule.read(draftJob);
  assert.deepEqual(after.schedule.stages[1].drafts[0].extras, ["Fictional K5 extra, revised"], "a later approval leaves the draft alone");
  assert.equal(after.schedule.stages[1].drafts[0].amount, draft.amount);
  await assertScheduleAddsUp(after);
});

// V2-EXTRAS-GUARD (2116): main's Extras commands on a live job. Close leaves app.job.status 'live', so these prove the
// guard reads the work-state event, not the status; and a re-price can't revive an extra a customer choice withdrew.
const egAttestation = "Builder-recorded practice acceptance — not an authenticated customer signature";
async function egExtras() {
  const { jobId, sessionId } = await pxLiveJob();
  const { variation, workState, finalAccountLock } = createWorkspaceApplication({ pool: runtime, sessionId });
  const vary = (action, fields) => variation.command(jobId, { version: "variation-command.v1", action, ...fields });
  const price = pence => ({ quantity: "1", unit: "item", unitRatePence: pence, direction: "addition" });
  const current = async extra => (await variation.get(jobId)).variations.find(item => item.id === extra.id);
  return {
    jobId, workState, finalAccountLock, current,
    propose: async (description, pence) => {
      const id = randomUUID();
      const view = await vary("propose", { proposalId: id, scopeItemId: randomUUID(), existingScopeItemId: null,
        lineageParentScopeItemId: null, description, captureText: `Fictional customer asks for ${description}`, price: price(pence) });
      return { id, revisionId: view.variations.find(item => item.id === id).currentRevisionId };
    },
    approve: extra => vary("approve", { variationId: extra.id, revisionId: extra.revisionId, approvalId: randomUUID(), attestation: egAttestation }),
    reject: extra => vary("reject", { variationId: extra.id, revisionId: extra.revisionId, rejectionId: randomUUID() }),
    revise: async (extra, pence) => {
      const revisionId = randomUUID();
      await vary("revise", { variationId: extra.id, revisionId, expectedRevisionId: extra.revisionId, description: "Fictional re-price", price: price(pence) });
      return { id: extra.id, revisionId };
    },
    charges: async () => (await admin.query(`SELECT count(*)::int AS n, coalesce(sum(signed_delta_pence), 0)::int AS pence
      FROM app.variation_approval WHERE job_id = $1`, [jobId])).rows[0],
    rows: async () => (await admin.query(`SELECT (SELECT count(*)::int FROM app.variation_revision WHERE job_id = $1) AS revisions,
      (SELECT count(*)::int FROM app.variation_approval WHERE job_id = $1) AS approvals,
      (SELECT count(*)::int FROM app.variation_rejection WHERE job_id = $1) AS rejections,
      (SELECT count(*)::int FROM app.audit_event WHERE subject_type = 'variation' AND subject_ref IN
        (SELECT id::text FROM app.variation WHERE job_id = $1)) AS events`, [jobId])).rows[0],
  };
}

test("EXTRAS-GUARD: once site work is closed, Extras can't price, approve or withdraw, though the job is still live; final review still can", async () => {
  const x = await egExtras();
  const repriced = await x.propose("fictional skirting", 12500), approved = await x.propose("fictional trim", 4000);
  const withdrawn = await x.propose("fictional beading", 2000);
  const state = await x.workState.get(x.jobId);
  const closed = await x.workState.command(x.jobId, { version: "job-work-state-command.v1", commandId: randomUUID(),
    expectedRevision: (state.events.at(-1)?.sequence ?? 0) + state.links.length, action: "close", reason: "cancelled_by_customer",
    note: "Fictional customer cancelled the work" });
  assert.equal(closed.events.at(-1).kind, "closed");
  assert.equal((await admin.query("SELECT status FROM app.job WHERE id = $1", [x.jobId])).rows[0].status, "live");
  const before = await x.rows();
  await assert.rejects(x.revise(repriced, 15000), { code: "JOB_WORK_CLOSED" });
  await assert.rejects(x.approve(approved), { code: "JOB_WORK_CLOSED" });
  await assert.rejects(x.reject(withdrawn), { code: "JOB_WORK_CLOSED" });
  assert.deepEqual(await x.rows(), before, "no revision, approval, rejection or audit event is written");
  assert.deepEqual(await x.charges(), { n: 0, pence: 0 });
  for (const extra of [repriced, approved, withdrawn]) assert.equal((await x.current(extra)).state, "priced");
  // Final review still adds a forgotten, priced line after Close and before the final-account lock, and it is approved.
  const commandId = randomUUID();
  await x.finalAccountLock.reviewExtra(x.jobId, { version: "final-review-extra.v1", commandId, scopeItemId: randomUUID(),
    description: "Fictional forgotten skirting", captureText: "Found in final review",
    price: { quantity: "1", unit: "item", unitRatePence: 3000, direction: "addition" } });
  const forgotten = await x.current({ id: commandId });
  assert.equal(forgotten.state, "priced");
  await x.approve({ id: commandId, revisionId: forgotten.currentRevisionId });
  assert.deepEqual(await x.charges(), { n: 1, pence: 3000 });
});

test("EXTRAS-GUARD: a re-price can't revive an extra a customer choice withdrew, so it is never charged beside its replacement", async t => {
  if ((await admin.query("SELECT to_regclass('app.v2_choice_allowance') IS NOT NULL AS present")).rows[0].present) {
    t.skip("E9's own seed tests prove this through real choices once app.v2_choice_allowance exists");
    return;
  }
  const x = await egExtras();
  const old = await x.propose("fictional metro tile upgrade", 3600);
  await x.reject(old);
  // Stand-in for E9's row: the £36 extra was withdrawn by a customer choice that drafted a £20 replacement.
  const { rows: [job] } = await admin.query("SELECT tenant_id FROM app.job WHERE id = $1", [x.jobId]);
  // It mirrors E9's 2092: owned by jobguard_migration, FORCE row security, a policy for runtime only.
  await admin.query(`CREATE TABLE app.v2_choice_allowance (tenant_id uuid NOT NULL, job_id uuid NOT NULL, withdraw_variation_id uuid)`);
  try {
    await admin.query(`ALTER TABLE app.v2_choice_allowance OWNER TO jobguard_migration;
      ALTER TABLE app.v2_choice_allowance ENABLE ROW LEVEL SECURITY; ALTER TABLE app.v2_choice_allowance FORCE ROW LEVEL SECURITY;
      CREATE POLICY v2_choice_allowance_runtime ON app.v2_choice_allowance TO jobguard_runtime
        USING (tenant_id = (SELECT app.lp11_policy_tenant()));
      GRANT SELECT, INSERT ON app.v2_choice_allowance TO jobguard_runtime`);
    // Re-running 2116 now that the table exists adds its read policy; without it the guard, as owner, would read no rows.
    await admin.query(readFileSync(new URL("../../packages/db/migrations/2116_v2_extras_guard.sql", import.meta.url), "utf8"));
    assert.deepEqual((await admin.query(`SELECT polname, polcmd, polroles::regrole[]::text AS roles FROM pg_policy
      WHERE polrelid = 'app.v2_choice_allowance'::regclass ORDER BY polname`)).rows, [
      { polname: "v2_choice_allowance_runtime", polcmd: "*", roles: "{jobguard_runtime}" },
      { polname: "v2_extras_guard_read", polcmd: "r", roles: "{jobguard_migration}" }]);
    await admin.query("INSERT INTO app.v2_choice_allowance VALUES ($1, $2, $3)", [job.tenant_id, x.jobId, old.id]);
    const replacement = await x.propose("fictional plain tile upgrade", 2000);
    const before = await x.rows();
    // Main's "Change price" then approve on the withdrawn extra was the double charge: both are refused.
    await assert.rejects(x.revise(old, 3600), { code: "VARIATION_WITHDRAWN_BY_CHOICE" });
    await assert.rejects(x.approve(old), { message: "EXACT_CURRENT_PRICED_REVISION_REQUIRED" });
    assert.deepEqual(await x.rows(), before);
    assert.equal((await x.current(old)).state, "rejected");
    await x.approve(replacement);
    assert.deepEqual(await x.charges(), { n: 1, pence: 2000 }, "one charge for one choice");
    // An extra the customer simply turned down is still re-priced as main allows.
    const declined = await x.propose("fictional coving", 5000);
    await x.reject(declined);
    const revived = await x.revise(declined, 4500);
    assert.equal((await x.current(declined)).state, "priced");
    await x.approve(revived);
    assert.deepEqual(await x.charges(), { n: 2, pence: 6500 });
  } finally {
    await admin.query("DROP TABLE app.v2_choice_allowance");
  }
});

test("EXTRAS-GUARD: a withdrawal is refused after the final-account lock, and a busy job is a retryable conflict", async () => {
  const x = await egExtras();
  const extra = await x.propose("fictional threshold strip", 1500);
  const { rows: [revision] } = await admin.query(`SELECT tenant_id, confirmed_by_membership_id AS actor FROM app.variation_revision
    WHERE id = $1`, [extra.revisionId]);
  // A stand-in lock row, written with its own checks off and committed, so main's real withdrawal runs the guard as runtime.
  const lockId = randomUUID();
  const replica = async sql => {
    await admin.query("BEGIN");
    try {
      await admin.query("SET LOCAL session_replication_role = replica");
      await sql();
      await admin.query("COMMIT");
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
  };
  await replica(() => admin.query(`INSERT INTO app.final_account_lock(tenant_id, job_id, id, final_account_revision_id,
    baseline_quote_version_id, capture_register_hash, line_set_hash, scope_disposition_hash, snapshot_digest, snapshot, declaration,
    declaration_version, onboarding_terms_version, locking_membership_id, locked_at, command_id, audit_event_id)
    VALUES ($1, $2, $3, gen_random_uuid(), gen_random_uuid(), $4, $4, $4, $4, '{}',
    'I''ve reviewed the work and extras on this job and this is my complete final account.', 'final_account_declaration.v1',
    'synthetic_final_check_terms.v1', $5, clock_timestamp(), gen_random_uuid(), gen_random_uuid())`,
  [revision.tenant_id, x.jobId, lockId, "a".repeat(64), revision.actor]));
  try {
    const before = await x.rows();
    await assert.rejects(x.reject(extra), { code: "VARIATION_LOCKED_BY_FINAL_ACCOUNT" });
    assert.deepEqual(await x.rows(), before);
  } finally {
    await replica(() => admin.query("DELETE FROM app.final_account_lock WHERE id = $1", [lockId]));
  }
  // While Close or the final-account lock holds the job, Extras doesn't wait behind it: the command is a conflict to retry.
  await admin.query("BEGIN");
  try {
    await admin.query("SELECT 1 FROM app.job WHERE id = $1 FOR UPDATE", [x.jobId]);
    await assert.rejects(x.approve(extra), { code: "VARIATION_REVISION_CONFLICT" });
    await assert.rejects(x.reject(extra), { code: "VARIATION_REVISION_CONFLICT" });
  } finally {
    await admin.query("ROLLBACK");
  }
  assert.deepEqual(await x.charges(), { n: 0, pence: 0 });
  await x.approve(extra);
  assert.deepEqual(await x.charges(), { n: 1, pence: 1500 });
});

test("EXTRAS-GUARD: 2116 runs twice and changes nothing the second time", async () => {
  const triggers = async () => (await admin.query(`SELECT tgrelid::regclass::text AS relation, tgname FROM pg_trigger
    WHERE tgname = 'v2_extras_guard' ORDER BY 1`)).rows;
  const first = await triggers();
  assert.deepEqual(first.map(row => row.relation), ["app.variation_approval", "app.variation_rejection", "app.variation_revision"]);
  await admin.query(readFileSync(new URL("../../packages/db/migrations/2116_v2_extras_guard.sql", import.meta.url), "utf8"));
  assert.deepEqual(await triggers(), first);
  const { rows: [fn] } = await admin.query(`SELECT prosecdef, proconfig, has_function_privilege('jobguard_runtime', p.oid, 'EXECUTE') AS runtime
    FROM pg_proc p WHERE p.oid = 'app.v2_guard_extras()'::regprocedure`);
  assert.deepEqual(fn, { prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"], runtime: false });
});

// V2-K6A: routing, atomic intake/audit and firm isolation on the real V2 seed.
// Reuse the full suite's first and second-firm sessions; do not request more codes.
// The seeded job keeps the fixture merchant requirements; K6A works on its own open job.
const k6SeededJob = () => jobId;
test("K6A forwards fixtures, holds real files, replays once and isolates both firms", async t => {
  const previousV2=process.env.JOBGUARD_LOCAL_V2;
  process.env.JOBGUARD_LOCAL_V2="1";
  t.after(()=>{if(previousV2===undefined)delete process.env.JOBGUARD_LOCAL_V2;else process.env.JOBGUARD_LOCAL_V2=previousV2;});
  const { randomUUID } = await import("node:crypto");
  const { V2InboundMailRepository } = await import("../../packages/db/dist/index.js");
  const { createWorkspaceApplication } = await import("../../apps/api/dist/workspace/index.js");
  assert.ok(firstSession && secondSession, "reuse the suite's authenticated firstSession and second-firm sessions");
  const jobId = await acceptedPracticeJob();
  const auth = await authenticatePracticeSession(runtime,firstSession.sessionId);
  const second = await authenticatePracticeSession(runtime,secondSession.sessionId);
  const repo = new V2InboundMailRepository(runtime);
  const workspace = createWorkspaceApplication({pool:runtime,sessionId:firstSession.sessionId});
  await workspace.quote.activate(jobId,{version:"practice-activation-command.v1",commandId:randomUUID(),scenario:"no_charge"});
  const command = fields => ({version:"v2-inbound-mail.v1",commandId:randomUUID(),expectedVersion:0,...fields});
  const events = async id => (await admin.query(`SELECT * FROM app.audit_event WHERE event_type LIKE 'v2.inbound.%'
    AND payload->'references'->>'commandId'=$1`,[id])).rows;
  async function failsAtomically(input, action, verify) {
    const beforeAudit=(await admin.query("SELECT count(*)::int n FROM app.audit_event WHERE tenant_id=$1",[auth.context.tenantId])).rows[0].n;
    // UUID is generated locally above; no message text enters this SQL.
    await admin.query(`CREATE FUNCTION app.k6_fail_one() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.command_id='${input.commandId}'::uuid THEN RAISE EXCEPTION 'K6_FORCED_FAILURE'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER k6_fail_one BEFORE UPDATE ON app.v2_inbound_command FOR EACH ROW EXECUTE FUNCTION app.k6_fail_one()`);
    try {
      await assert.rejects(action(),/K6_FORCED_FAILURE/);
      assert.equal((await events(input.commandId)).length,0);
      assert.equal((await admin.query("SELECT * FROM app.v2_inbound_command WHERE command_id=$1",[input.commandId])).rowCount,0);
      assert.equal((await admin.query("SELECT count(*)::int n FROM app.audit_event WHERE tenant_id=$1",[auth.context.tenantId])).rows[0].n,beforeAudit);
      await verify();
    } finally { await admin.query("DROP TRIGGER k6_fail_one ON app.v2_inbound_command; DROP FUNCTION app.k6_fail_one()"); }
  }
  const addressCommand = command({});
  await failsAtomically(addressCommand,()=>repo.address(auth,addressCommand),async()=>{
    assert.equal((await repo.view(auth)).address,null);
  });
  const { address } = await repo.address(auth,addressCommand);
  assert.deepEqual(await repo.address(auth,addressCommand),{address});
  assert.equal((await events(addressCommand.commandId)).length,1);
  const { address: otherAddress } = await repo.address(second,command({}));
  assert.notEqual(otherAddress,address);
  const receive = fields => command({recipient:address,messageId:randomUUID(),sender:"merchant@jobguard-v2.invalid",
    subject:`Invoice ${jobId}`,body:"",fixtureId:"materials-B-invoice",...fields});
  const forward = receive({});
  const filed = await repo.receive(auth,forward);
  assert.equal(filed.state,"filed");
  assert.deepEqual(await repo.receive(auth,forward),filed);
  const again = {...forward,commandId:randomUUID()};
  const duplicate = await repo.receive(auth,again);
  assert.deepEqual(duplicate,{itemId:filed.itemId,duplicate:true});
  // The duplicate's own command id is now bound to its request: an exact replay returns the
  // same result, and reusing it for another message or a dismiss is refused.
  assert.deepEqual(await repo.receive(auth,again),duplicate);
  await assert.rejects(repo.receive(auth,{...again,messageId:randomUUID()}),/IDEMPOTENCY_CONFLICT/);
  await assert.rejects(repo.command(auth,{version:"v2-inbound-mail.v1",commandId:again.commandId,expectedVersion:0,
    action:"dismiss",itemId:filed.itemId}),/IDEMPOTENCY_CONFLICT/);
  assert.equal((await events(again.commandId)).length,0,"a duplicate delivery adds no routing event");
  await assert.rejects(repo.receive(auth,{...forward,subject:"changed"}),/IDEMPOTENCY_CONFLICT/);
  await assert.rejects(repo.receive(auth,{...forward,commandId:randomUUID(),body:"changed"}),/IDEMPOTENCY_CONFLICT/);
  assert.equal((await events(forward.commandId)).length,1);
  const event=(await events(forward.commandId))[0];
  assert.equal(event.actor_ref,`membership:${auth.membershipId}`);
  assert.equal(event.event_type,"v2.inbound.received");
  assert.equal(event.payload.references.commandId,forward.commandId);
  assert.equal(Object.hasOwn(event.payload.references,"version"),false);
  const original = (await admin.query(`SELECT i.channel,i.fixture_id,d.id FROM app.supplier_document_intake i
    JOIN app.supplier_document d ON(d.tenant_id,d.job_id,d.id)=(i.tenant_id,i.job_id,i.document_id)
    WHERE i.document_id=$1`,[filed.documentId])).rows;
  assert.equal(original.length,1);assert.equal(original[0].channel,"fixture_mail");
  assert.equal(original[0].fixture_id,"materials-B-invoice");
  const documents=await workspace.supplierDocuments.view(jobId);
  assert.ok(documents.state.facts.some(fact=>fact.document_id===filed.documentId));
  assert.equal((await workspace.supplierMatches.view(jobId)).environment,"synthetic_demo");
  const waiting=await repo.receive(auth,receive({sender:"unknown@jobguard-v2.invalid"}));
  assert.equal(waiting.state,"needs_job");
  // An explicit unrecognised reference must never fall back to the supplier.
  assert.equal((await repo.receive(auth,receive({subject:`Invoice ${randomUUID()}`}))).state,"needs_job");
  assert.equal((await repo.receive(auth,receive({attachments:[{name:"real.pdf"}]}))).state,"needs_k6b");
  const noFixture=receive({});delete noFixture.fixtureId;
  const held=await repo.receive(auth,noFixture);assert.equal(held.state,"needs_k6b");
  await assert.rejects(repo.command(auth,command({action:"file",itemId:held.itemId,jobId})),/NEEDS_K6B/);
  const manual=command({action:"file",itemId:waiting.itemId,jobId});
  await failsAtomically(manual,()=>repo.command(auth,manual),async()=>{
    assert.equal((await repo.view(auth)).items.find(item=>item.id===waiting.itemId).state,"needs_job");
  });
  await repo.command(auth,manual);await repo.command(auth,manual);
  assert.equal((await events(manual.commandId)).length,1);
  const dismiss=command({action:"dismiss",itemId:held.itemId});
  await failsAtomically(dismiss,()=>repo.command(auth,dismiss),async()=>{
    assert.equal((await repo.view(auth)).items.find(item=>item.id===held.itemId).state,"needs_k6b");
  });
  await repo.command(auth,dismiss);await repo.command(auth,dismiss);
  assert.equal((await events(dismiss.commandId)).length,1);
  await assert.rejects(repo.receive(second,receive({})),/NOT_FOUND/);
  await assert.rejects(repo.receive(auth,receive({recipient:otherAddress})),/NOT_FOUND/);
  assert.deepEqual((await repo.view(second)).items,[]);
  await assert.rejects(repo.command(second,command({action:"file",itemId:waiting.itemId,jobId})),/NOT_FOUND/);
  const firm=(await admin.query("SELECT firm_key FROM app.v2_inbound_address WHERE address=$1",[address])).rows[0].firm_key;
  await withTenant(runtime,second.context,async db=>{
    for(const table of ["v2_inbound_address","v2_inbound_item","v2_inbound_command"]){
      assert.equal((await db.$client.query(`SELECT * FROM app.${table} WHERE firm_key=$1`,[firm])).rowCount,0);
      assert.equal((await db.$client.query(`SELECT relrowsecurity AND relforcerowsecurity forced FROM pg_class WHERE oid=$1::regclass`,[`app.${table}`])).rows[0].forced,true);
      assert.equal((await db.$client.query(`SELECT has_table_privilege(current_user,$1,'DELETE') allowed`,[`app.${table}`])).rows[0].allowed,false);
      for(const verb of ["UPDATE","DELETE"]) {
        if(verb==="UPDATE" && table==="v2_inbound_item")continue;
        await db.$client.query("SAVEPOINT k6_boundary");
        const statement=verb==="DELETE"?`DELETE FROM app.${table} WHERE firm_key=$1`:
          table==="v2_inbound_address"?"UPDATE app.v2_inbound_address SET address=address WHERE firm_key=$1":
          "UPDATE app.v2_inbound_command SET result=result WHERE firm_key=$1";
        if(table==="v2_inbound_address"&&verb==="UPDATE" || verb==="DELETE") await assert.rejects(db.$client.query(statement,[firm]),/permission denied/);
        else assert.equal((await db.$client.query(statement,[firm])).rowCount,0);
        await db.$client.query("ROLLBACK TO SAVEPOINT k6_boundary");
      }
    }
    assert.equal((await db.$client.query("UPDATE app.v2_inbound_item SET state='dismissed' WHERE firm_key=$1",[firm])).rowCount,0);
    for(const statement of [
      "INSERT INTO app.v2_inbound_address(tenant_id,firm_key,address,created_by) VALUES($1,$2,'cross-firm@jobguard-v2.invalid',$3)",
      "INSERT INTO app.v2_inbound_command(tenant_id,firm_key,command_id,request_hash,result) VALUES($1,$2,$3,repeat('a',64),'{}'::jsonb)",
    ]) {
      await db.$client.query("SAVEPOINT k6_foreign_insert");
      await assert.rejects(db.$client.query(statement,[auth.context.tenantId,firm,auth.membershipId]),/row-level security/);
      await db.$client.query("ROLLBACK TO SAVEPOINT k6_foreign_insert");
    }
    await db.$client.query("SAVEPOINT k6_insert");
    await assert.rejects(db.$client.query(`INSERT INTO app.v2_inbound_item(tenant_id,firm_key,id,message_id,message_hash,sender,subject,state)
      VALUES($1,$2,$3,'cross-firm',$4,'unknown@jobguard-v2.invalid','cross firm','needs_job')`,[auth.context.tenantId,firm,randomUUID(),"a".repeat(64)]),/row-level security/);
    await db.$client.query("ROLLBACK TO SAVEPOINT k6_insert");
    await db.$client.query("SAVEPOINT k6_delete");
    await assert.rejects(db.$client.query("DELETE FROM app.v2_inbound_item WHERE firm_key=$1",[firm]),/permission denied/);
    await db.$client.query("ROLLBACK TO SAVEPOINT k6_delete");
  });
  // Force a failure after each domain write, using the command receipt insert
  // finalisation (which precedes appendAuditBatch) as the failure boundary. No row or audit survives.
  await admin.query(`CREATE FUNCTION app.k6_fail_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.result->>'state' IS NOT NULL THEN RAISE EXCEPTION 'K6_FORCED_FAILURE'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER k6_fail_receipt BEFORE UPDATE ON app.v2_inbound_command FOR EACH ROW EXECUTE FUNCTION app.k6_fail_receipt()`);
  try {
    const failing=receive({messageId:"k6-rollback-"+randomUUID()});
    const before=(await admin.query("SELECT count(*)::int n FROM app.supplier_document_intake WHERE job_id=$1",[jobId])).rows[0].n;
    await assert.rejects(repo.receive(auth,failing),/K6_FORCED_FAILURE/);
    assert.equal((await admin.query("SELECT * FROM app.v2_inbound_item WHERE message_id=$1",[failing.messageId])).rowCount,0);
    assert.equal((await events(failing.commandId)).length,0);
    assert.equal((await admin.query("SELECT count(*)::int n FROM app.supplier_document_intake WHERE job_id=$1",[jobId])).rows[0].n,before);
  } finally {
    await admin.query("DROP TRIGGER k6_fail_receipt ON app.v2_inbound_command; DROP FUNCTION app.k6_fail_receipt()");
  }
  await t.test("an ambiguous known supplier waits without documents or stock changes", async () => {
    const secondJob = randomUUID(), bindingId = randomUUID(), scopeId = randomUUID();
    // Owner-connected fictional prerequisites only; the receive below uses the runtime role.
    await withTenant(admin,auth.context,async db=>{
      await db.$client.query(`INSERT INTO app.job(tenant_id,id,title,practice_session_digest,practice_scenario)
        SELECT tenant_id,$2,'ZZ K6A second merchant job',practice_session_digest,'capture'
        FROM app.job WHERE tenant_id=$1 AND id=$3`,[auth.context.tenantId,secondJob,jobId]);
      await db.$client.query(`INSERT INTO app.job_party_binding(tenant_id,id,job_id,revision,customer_id,
        customer_revision_id,paying_party_id,paying_party_revision_id,site_id,site_revision_id,provenance)
        SELECT b.tenant_id,$2,$3,0,b.customer_id,b.customer_revision_id,b.paying_party_id,
          b.paying_party_revision_id,b.site_id,b.site_revision_id,'backfilled_synthetic_fixture'
        FROM app.job_party_current c JOIN app.job_party_binding b ON(b.tenant_id,b.id)=(c.tenant_id,c.binding_id)
        WHERE c.tenant_id=$1 AND c.job_id=$4`,[auth.context.tenantId,bindingId,secondJob,jobId]);
      await db.$client.query("INSERT INTO app.job_party_current(tenant_id,job_id,binding_id) VALUES($1,$2,$3)",
        [auth.context.tenantId,secondJob,bindingId]);
      await db.$client.query("UPDATE app.job SET status='live' WHERE tenant_id=$1 AND id=$2",[auth.context.tenantId,secondJob]);
      await db.$client.query("INSERT INTO app.scope_identity(tenant_id,id,job_id,state) VALUES($1,$2,$3,'confirmed')",
        [auth.context.tenantId,scopeId,secondJob]);
      const ownScopeId = randomUUID();
      await db.$client.query("INSERT INTO app.scope_identity(tenant_id,id,job_id,state) VALUES($1,$2,$3,'confirmed')",
        [auth.context.tenantId,ownScopeId,jobId]);
      // Both open jobs need the same fixture merchant's tiles, copied from the seeded job.
      for (const [target, scope] of [[jobId, ownScopeId], [secondJob, scopeId]]) {
        await db.$client.query("SELECT set_config('app.practice_material_digest',practice_session_digest,true) FROM app.job WHERE tenant_id=$1 AND id=$2",
          [auth.context.tenantId,target]);
        const requirement = await db.$client.query(`INSERT INTO app.material_requirement(tenant_id,id,job_id,scope_item_id,sku_id,quantity_decimal,unit,revision)
          SELECT r.tenant_id,$2,$3,$4,r.sku_id,'1',r.unit,1
          FROM app.material_requirement r JOIN app.merchant_sku s ON(s.tenant_id,s.id)=(r.tenant_id,r.sku_id)
          JOIN app.merchant m ON(m.tenant_id,m.id)=(s.tenant_id,s.merchant_id)
          WHERE r.tenant_id=$1 AND r.job_id=$5 AND m.name='Fictional Teacup Tile Merchant' LIMIT 1`,
          [auth.context.tenantId,randomUUID(),target,scope,k6SeededJob()]);
        assert.equal(requirement.rowCount,1);
      }
    });
    const beforeView = await repo.view(auth);
    assert.ok([jobId,secondJob].every(id=>beforeView.jobs.some(job=>job.id===id)));
    const documentCounts = async () => (await admin.query(`SELECT
      (SELECT count(*)::int FROM app.supplier_document WHERE tenant_id=$1) AS documents,
      (SELECT count(*)::int FROM app.supplier_document_intake WHERE tenant_id=$1) AS intakes,
      (SELECT count(*)::int FROM app.goods_receipt WHERE tenant_id=$1) AS receipts`,[auth.context.tenantId])).rows[0];
    const beforeDocuments = await documentCounts();
    const ambiguous = receive({subject:"Merchant invoice without a job reference",body:"",fixtureId:"materials-B-delivery"});
    const result = await repo.receive(auth,ambiguous);
    assert.equal(result.state,"needs_job");
    assert.equal(result.documentId,null);
    const afterView = await repo.view(auth);
    assert.equal(afterView.items.length,beforeView.items.length+1);
    const stored = (await admin.query("SELECT id,state,job_id,document_id FROM app.v2_inbound_item WHERE firm_key=$1 AND message_id=$2",
      [firm,ambiguous.messageId])).rows;
    assert.deepEqual(stored,[{id:result.itemId,state:"needs_job",job_id:null,document_id:null}]);
    assert.deepEqual(await documentCounts(),beforeDocuments);
  });
  const http = await request("/api/v2/inbound-mail",{cookies:firstSession.cookies});
  assert.equal(http.status,200);
  assert.equal((await http.json()).address,address);
});

// LP11-SCOPE-DEADLOCK (migration 2145): the worker-scope cleanup skips expired rows another transaction holds,
// so opening a scope never waits on one, and two workers can't deadlock through it (the 40P01 seed flake).
const scopeSql = readFileSync(new URL("../../packages/db/migrations/2145_v2_worker_scope_cleanup.sql", import.meta.url), "utf8");
const scopeRoutine = "app.lp11_open_worker_scope";
const scopeCleanup = {
  main: " DELETE FROM control_plane.lp11_worker_scope WHERE expires_at<=clock_timestamp();\n",
  v2: " DELETE FROM control_plane.lp11_worker_scope WHERE ctid IN (SELECT ctid FROM control_plane.lp11_worker_scope\n" +
    "  WHERE expires_at<=clock_timestamp() FOR UPDATE SKIP LOCKED);\n",
};

test("LP11-SCOPE-DEADLOCK parity: the live routine is main's body with only the cleanup changed, and main's owner, security and grants", async () => {
  const main = mainDefinition(scopeRoutine);
  assert.equal(main.body.split(scopeCleanup.main).length, 2, "main's cleanup line appears exactly once");
  const expected = main.body.replace(scopeCleanup.main, scopeCleanup.v2);
  assert.equal(v2Definition(scopeRoutine, "2145_v2_worker_scope_cleanup.sql").body, expected, "2145 carries main's body with one change");
  const live = await q99Catalog(scopeRoutine);
  assert.equal(live.prosrc, expected);
  assert.deepEqual([live.owner, live.prosecdef, live.proconfig, live.acl],
    ["jobguard_migration", false, ["search_path=pg_catalog, pg_temp"], "{jobguard_migration=X/jobguard_migration}"]);
});

test("LP11-SCOPE-DEADLOCK: a worker holding an advisory lock opens a scope past an expired row another worker holds, and the row still goes", async () => {
  const { rows: [signal] } = await admin.query("SELECT action_id, tenant_id FROM infrastructure.outbox_signal ORDER BY action_id LIMIT 1");
  assert.ok(signal, "the seed run has queued at least one action");
  const expiredXid = "1";
  await admin.query("DELETE FROM control_plane.lp11_worker_scope WHERE transaction_id = $1::xid8", [expiredXid]);
  await admin.query(`INSERT INTO control_plane.lp11_worker_scope VALUES ($1::xid8, $2, $3, 'jobguard_v2_actions',
    clock_timestamp() - interval '1 minute')`, [expiredXid, signal.action_id, signal.tenant_id]);
  const lockKey = "lp11-scope-deadlock-test";
  const workers = new Pool({ connectionString: settings.WORKER_DATABASE_URL, max: 2 });
  const [a, b] = [await workers.connect(), await workers.connect()];
  try {
    await a.query("BEGIN");
    await a.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);
    // B opens a scope: its cleanup deletes the expired row and so holds it until B ends.
    await b.query("BEGIN");
    assert.equal((await b.query("SELECT app.lp11_worker_action_matches($1, $2) AS ok", [signal.action_id, signal.tenant_id])).rows[0].ok, true);
    // B now waits on A's advisory lock. Under main's cleanup A would wait on B's row: a deadlock.
    const bWaits = b.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);
    const bOutcome = bWaits.then(() => "locked", error => error);
    assert.equal((await a.query("SELECT app.lp11_worker_action_matches($1, $2) AS ok", [signal.action_id, signal.tenant_id])).rows[0].ok, true,
      "A opens its scope without waiting on B's row");
    await a.query("COMMIT");
    assert.equal(await bOutcome, "locked", "B gets the lock once A ends, with no deadlock");
    await b.query("COMMIT");
  } catch (error) {
    await a.query("ROLLBACK").catch(() => {});
    await b.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    a.release(); b.release();
    await workers.end();
  }
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM control_plane.lp11_worker_scope WHERE transaction_id = $1::xid8",
    [expiredXid])).rows[0].n, 0, "the expired row is gone once its holder commits");
});

test("LP11-SCOPE-DEADLOCK: an expired row nobody holds goes on the next scope open, and 2145 is safe to run twice", async () => {
  const { rows: [signal] } = await admin.query("SELECT action_id, tenant_id FROM infrastructure.outbox_signal ORDER BY action_id LIMIT 1");
  await admin.query(`INSERT INTO control_plane.lp11_worker_scope VALUES ('2'::xid8, $1, $2, 'jobguard_v2_actions',
    clock_timestamp() - interval '1 minute') ON CONFLICT (transaction_id) DO NOTHING`, [signal.action_id, signal.tenant_id]);
  const worker = new Pool({ connectionString: settings.WORKER_DATABASE_URL, max: 1 });
  try {
    const client = await worker.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT app.lp11_worker_action_matches($1, $2)", [signal.action_id, signal.tenant_id]);
      await client.query("COMMIT");
    } finally { client.release(); }
  } finally { await worker.end(); }
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM control_plane.lp11_worker_scope WHERE transaction_id = '2'::xid8")).rows[0].n, 0);
  const before = await q99Catalog(scopeRoutine);
  await admin.query(scopeSql);
  assert.deepEqual(await q99Catalog(scopeRoutine), before);
});

// V2-K3 · Friday customer update. Uses the suite's shared sessions; never requests another OTP.
const fridayWeek = "2026-11-23";
const fridayEvents = async commandId => (await admin.query(`SELECT actor_ref,payload,event_type FROM app.audit_event
  WHERE event_type LIKE 'v2.friday_update.%' AND payload->'references'->>'commandId'=$1`, [commandId])).rows;
const fridayCommand = (action, expectedVersion, extra = {}) => ({ schema: "friday-command.v1", action,
  commandId: randomUUID(), week: fridayWeek, expectedVersion, clientCreatedAt: new Date().toISOString(), ...extra });

test("K3 prepares from scheduled plan work, edits persisted text and sends one exact safe snapshot to the catcher", async () => {
  const { cookies, sessionId, csrfToken } = await signIn("builder");
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const { FridayUpdateRepository } = await import("../../packages/db/dist/index.js");
  const updates = new FridayUpdateRepository(runtime);
  const plans = createWorkspaceApplication({ pool: runtime, sessionId }).workPlan;
  let plan = await plans.read(jobId, planQuery);
  const thisTask = plan.tasks[0], nextTask = plan.tasks[1];
  await plans.edit(jobId, planEdit(plan, thisTask, { scheduledDate: fridayWeek }));
  plan = await plans.read(jobId, planQuery);
  await plans.edit(jobId, planEdit(plan, nextTask, { scheduledDate: "2026-11-30" }));
  const path = `/api/jobs/${jobId}/friday-update`;
  const post = body => request(path, { cookies, csrf: csrfToken, body }).then(response => json(response));
  const before = await planCounts(plan.quoteRevisionId);
  // DV1 (above) may already have sent a Friday update for this week when the suite runs in the week of fridayWeek.
  const prior = await updates.read(context, jobId, fridayWeek);
  const prepare = fridayCommand("prepare", prior?.sequence ?? 0);
  const prepared = (await post(prepare)).snapshot;
  assert.ok(prepared.content.thisWeek.includes(thisTask.title));
  assert.ok(prepared.content.nextWeek.includes(nextTask.title));
  assert.deepEqual(prepared.content.photos, []);
  assert.deepEqual(await planCounts(plan.quoteRevisionId), before, "K3 reads the plan without creating rows");
  assert.equal((await fridayEvents(prepare.commandId)).length, 1);
  assert.deepEqual((await post(prepare)).snapshot, prepared);
  assert.equal((await fridayEvents(prepare.commandId)).length, 1);
  const edit = fridayCommand("edit", prepared.sequence, { content: {
    schema: "friday-content.v1", thisWeek: ["Splashback prepared and tiled."], nextWeek: ["Grout the splashback."], photos: [],
  } });
  const edited = (await post(edit)).snapshot;
  assert.equal(edited.contentVersion, prepared.contentVersion + 1);
  const preview = await json(await request(path + `?week=${fridayWeek}`, { cookies }));
  assert.deepEqual(preview.snapshot, edited);
  assert.deepEqual(await updates.read(context, jobId, fridayWeek), edited);
  const send = fridayCommand("send", edited.sequence, { contentHash: edited.contentHash });
  const [first, duplicate] = await Promise.all([post(send), post(send)]);
  assert.deepEqual(first.snapshot, duplicate.snapshot);
  assert.ok(first.snapshot.sentAt); assert.ok(first.snapshot.sentBy);
  assert.deepEqual(first.snapshot.content, edited.content);
  assert.equal(first.snapshot.contentVersion, edited.contentVersion);
  await json(await request(path, { cookies, csrf: csrfToken, body: { ...send, commandId: randomUUID() } }), 409);
  const { rows: inbox } = await admin.query(`SELECT content,catcher_message,recipient FROM app.v2_friday_update
    WHERE job_id=$1 AND week=$2 AND action='send' AND command_id=$3`, [jobId, fridayWeek, send.commandId]);
  assert.equal(inbox.length, 1);
  assert.equal((await admin.query(`SELECT 1 FROM app.v2_friday_update WHERE job_id=$1 AND week=$2 AND action='send'
    AND sequence > $3`, [jobId, fridayWeek, prior?.sequence ?? 0])).rows.length, 1, "K3 sends once after its own prepare");
  assert.equal(preview.message, inbox[0].catcher_message, "Customer preview equals the stored sent message");
  assert.equal(first.message, inbox[0].catcher_message);
  assert.match(preview.message, /week of Monday 23 November 2026/u);
  assert.deepEqual(inbox[0].content, edit.content);
  assert.equal(inbox[0].recipient, "customer@jobguard-v2.invalid");
  assert.match(inbox[0].catcher_message, /Splashback prepared and tiled\./u);
  assert.match(inbox[0].catcher_message, /Grout the splashback\./u);
  assert.match(inbox[0].catcher_message, /No photos this week\./u);
  assert.doesNotMatch(inbox[0].catcher_message, /£|GBP|pence|private|hidden|assignee|Fictional Tiler/u);
  for (const [command, eventType] of [[prepare, "prepared"], [edit, "edited"], [send, "sent_to_catcher"]]) {
    const events = await fridayEvents(command.commandId);
    assert.equal(events.length, 1); assert.equal(events[0].event_type, `v2.friday_update.${eventType}`);
    assert.match(events[0].actor_ref, /^membership:/u);
    assert.equal("version" in events[0].payload.references, false);
    assert.doesNotMatch(JSON.stringify(events[0].payload), /Splashback|Grout|customer@|Fictional|photos/u);
    await post(command);
    assert.equal((await fridayEvents(command.commandId)).length, 1);
  }
  await json(await request(path, { cookies, csrf: csrfToken, body: { ...edit, content: { ...edit.content, thisWeek: ["Changed replay"] } } }), 409);
  await json(await request(path, { cookies, csrf: csrfToken, body: fridayCommand("edit", 0, { content: edit.content }) }), 409);
  await json(await request(path, { cookies, csrf: csrfToken, body: fridayCommand("send", first.snapshot.sequence, { contentHash: "0".repeat(64) }) }), 409);
  const editAgain = (await post(fridayCommand("edit", first.snapshot.sequence, { content: edit.content }))).snapshot;
  assert.equal(editAgain.sentAt, null); assert.equal(editAgain.contentVersion, edited.contentVersion + 1);
  await verifyTenantChain(context.tenantId);
});

test("K3 all three commands roll back their row when audit append fails after insertion", async () => {
  const { FridayUpdateRepository } = await import("../../packages/db/dist/index.js");
  const { sessionId } = await signIn("builder");
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const updates = new FridayUpdateRepository(runtime);
  const failing = { async connect() {
    const client = await runtime.connect(); const query = client.query.bind(client);
    client.query = (sql, ...rest) => typeof sql === "string" && sql.includes("app.append_audit(")
      ? Promise.reject(Object.assign(new Error("forced audit failure after snapshot insert"), { code: "FORCED" })) : query(sql, ...rest);
    const release = client.release.bind(client);
    client.release = (...args) => { client.query = query; return release(...args); };
    return client;
  } };
  let snapshot = null;
  for (const action of ["prepare", "edit", "send"]) {
    const command = fridayCommand(action, snapshot?.sequence ?? 0, { week: "2026-12-14",
      ...(action === "edit" ? { content: { ...snapshot.content, thisWeek: ["Reviewed customer wording"] } } : {}),
      ...(action === "send" ? { contentHash: snapshot.contentHash } : {}) });
    await assert.rejects(new FridayUpdateRepository(failing).command(context, jobId, sessionId, command), { code: "FORCED" });
    assert.equal((await admin.query("SELECT 1 FROM app.v2_friday_update WHERE command_id=$1", [command.commandId])).rowCount, 0);
    assert.equal((await fridayEvents(command.commandId)).length, 0);
    assert.deepEqual(await updates.read(context, jobId, command.week), snapshot);
    snapshot = await updates.command(context, jobId, sessionId, command);
    assert.equal((await fridayEvents(command.commandId)).length, 1);
    assert.deepEqual(await updates.command(context, jobId, sessionId, command), snapshot);
    assert.equal((await fridayEvents(command.commandId)).length, 1);
  }
});

test("K3 forced RLS and immutable inbox refuse second-firm reads, inserts, updates and deletes", async () => {
  // Positive control first: firm A reads the rows the first K3 test left, so firm B's zero counts prove the firm lock.
  const firmA = (await authenticatePracticeSession(runtime, (await signIn("builder")).sessionId)).context;
  assert.ok((await withTenant(runtime, firmA, db => db.$client.query(
    "SELECT 1 FROM app.v2_friday_update WHERE job_id=$1", [jobId]))).rowCount > 0, "firm A reads its own Friday updates");
  const { cookies, sessionId, csrfToken, realContext } = await signIn("second-builder");
  const path = `/api/jobs/${jobId}/friday-update`;
  await json(await request(path + `?week=${fridayWeek}`, { cookies }), 404);
  await json(await request(path, { cookies, csrf: csrfToken, body: fridayCommand("prepare", 0) }), 404);
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const { rows: [catalog] } = await admin.query(`SELECT c.relrowsecurity,c.relforcerowsecurity,r.rolname
    FROM pg_class c JOIN pg_roles r ON r.oid=c.relowner WHERE c.oid='app.v2_friday_update'::regclass`);
  assert.deepEqual(catalog, { relrowsecurity: true, relforcerowsecurity: true, rolname: "jobguard_migration" });
  for (const scope of [realContext, context]) {
    await withTenant(runtime, scope, async db => {
      assert.equal((await db.$client.query("SELECT 1 FROM app.v2_friday_update WHERE job_id=$1", [jobId])).rowCount, 0);
      const { rows: [grants] } = await db.$client.query(`SELECT
        has_table_privilege(current_user,'app.v2_friday_update','UPDATE') AS update,
        has_table_privilege(current_user,'app.v2_friday_update','DELETE') AS delete,
        has_table_privilege(current_user,'app.v2_friday_update','TRUNCATE') AS truncate`);
      assert.deepEqual(grants, { update: false, delete: false, truncate: false });
    });
    for (const sql of ["UPDATE app.v2_friday_update SET content=content WHERE job_id=$1", "DELETE FROM app.v2_friday_update WHERE job_id=$1"])
      await assert.rejects(withTenant(runtime, scope, db => db.$client.query(sql, [jobId])), { code: "42501" });
    // Valid row shape, forbidden job: INSERT fails the same job-visibility policy as SELECT.
    await assert.rejects(withTenant(runtime, scope, db => db.$client.query(`INSERT INTO app.v2_friday_update
      (tenant_id,job_id,command_id,week,sequence,content_version,action,content,content_hash,recipient,
       actor_membership_id,request_hash,client_created_at)
      VALUES ($1,$2,$3,'2027-01-04',1,1,'prepare',$4,$5,'customer@jobguard-v2.invalid',$3,$5,clock_timestamp())`,
    [DEMO_TENANT_ID, jobId, randomUUID(), JSON.stringify({ schema: "friday-content.v1", thisWeek: [], nextWeek: [], photos: [] }), "a".repeat(64)])), { code: "42501" });
  }
  const owner = await signIn("builder");
  const ownerContext = (await authenticatePracticeSession(runtime, owner.sessionId)).context;
  for (const sql of ["UPDATE app.v2_friday_update SET content=content WHERE job_id=$1", "DELETE FROM app.v2_friday_update WHERE job_id=$1"])
    await assert.rejects(withTenant(runtime, ownerContext, db => db.$client.query(sql, [jobId])), { code: "42501" });
});

test("K3 leak pair: a hidden finding changes neither the saved content nor the sent message", async () => {
  const { FridayUpdateApplication } = await import("../../apps/api/dist/workspace/index.js");
  const pair = [await draftForPlan(), await draftForPlan()];
  const snapshots = [];
  const messages = [];
  for (const [index, fixture] of pair.entries()) {
    const { draftJob, sessionId, read, edit } = fixture;
    const app = createWorkspaceApplication({ pool: runtime, sessionId });
    const principal = { sessionId };
    const partyView = await app.parties.view(principal, draftJob);
    await app.parties.command(principal, draftJob, {
      version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(),
      expectedJobRevision: partyView.jobRevision, expectedBindingId: null,
      customer: { version: "customer.v1", type: "person", name: "Fictional Pippa Patchwork", email: "customer@jobguard-v2.invalid", phone: "+447700900042" },
      customerRef: null, site: { version: "site.v1", addressLines: ["42 Make-Believe Mews"], town: "Sampleford", postcode: "ZY1 0AA" },
      savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
      payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
    });
    const plan = await read();
    await edit(planEdit(plan, plan.tasks[0], { scheduledDate: fridayWeek }));
    if (index === 1) {
      // Privileged synthetic fixture only: never grant builder access to hidden storage.
      await admin.query(`INSERT INTO app.job_commercial_track(tenant_id,job_id,job_track,environment,provenance)
        VALUES ($1,$2,'small_builder','synthetic_demo','backfilled_synthetic_fixture') ON CONFLICT DO NOTHING`, [DEMO_TENANT_ID, draftJob]);
      await admin.query(`INSERT INTO app.shadow_commercial_signal
        (tenant_id,job_id,id,work_id,signal_type,detector_kind,detector_version,evidence_cutoff_at,description,estimated_value_pence,confidence_band)
        VALUES ($1,$2,$3,$4,'missed_work','deterministic','fixture.v1',clock_timestamp(),'hidden marker',9876500,'low')`,
      [DEMO_TENANT_ID, draftJob, randomUUID(), randomUUID()]);
    }
    const updates = new FridayUpdateApplication(runtime, sessionId);
    const snapshot = await updates.command(draftJob, fridayCommand("prepare", 0));
    snapshots.push(snapshot.content);
    await updates.command(draftJob, fridayCommand("send", snapshot.sequence, { contentHash: snapshot.contentHash }));
    messages.push((await admin.query("SELECT catcher_message FROM app.v2_friday_update WHERE job_id=$1 AND action='send'", [draftJob])).rows[0].catcher_message);
  }
  assert.deepEqual(snapshots[1], snapshots[0]);
  assert.equal(messages[1], messages[0]);
  assert.doesNotMatch(messages[1], /hidden marker|98765|£|GBP/u);
});

// V2-G1 (Q112, migrations 2193 and 2194): main's QW-4 snag list with a V2-local job check, then the snag register
// (crew owner, who fixed and who checked, never the same; agreed outstanding). Cases run on one fresh live job.
let g1Live;
const g1Job = async () => (await (g1Live ??= pxLiveJob())).jobId;
const g1ListTables = ["app.snag_command", "app.snag", "app.snag_revision", "app.snag_event", "app.snag_photo", "app.snag_photo_upload"];
const g1Tables = ["app.v2_snag_owner", "app.v2_snag_event_person", "app.v2_snag_agreed"];
const g1Seen = async (scope, table, job) => (await withTenant(runtime, scope, db =>
  db.$client.query(`SELECT count(*)::int AS n FROM ${table} WHERE job_id = $1`, [job]))).rows[0].n;
const g1 = {
  path: job => `/api/jobs/${job}/snag-register`,
  async crew(owner, displayName, trade) {
    return createWorkspaceApplication({ pool: runtime, sessionId: owner.sessionId }).crewContacts.record({ version: "crew-contact.v1",
      commandId: randomUUID(), crewId: randomUUID(), expectedRevision: 0, displayName, trade, phone: `07700 900${String(Math.floor(Math.random() * 900) + 100)}`,
      email: `${displayName.toLowerCase().replace(/\W+/gu, ".")}@crew.jobguard-v2.invalid` });
  },
  async add(owner, job, title, fields = {}) {
    const snagId = randomUUID();
    await json(await request(`/api/jobs/${job}/snags`, { cookies: owner.cookies, csrf: owner.csrfToken,
      body: { version: "snag.v1", action: "add", commandId: randomUUID(), snagId, title, ...fields } }));
    return snagId;
  },
  post: (owner, job, body, status = 200) => request(g1.path(job), { cookies: owner.cookies, csrf: owner.csrfToken, body }).then(response => json(response, status)),
  event: (snagId, action, person, commandId = randomUUID()) => ({ version: "v2-snag-event-command.v1", commandId, snagId, action, person }),
  snag: (register, snagId) => register.snags.find(row => row.id === snagId),
  mainEvents: async snagId => (await admin.query("SELECT sequence, kind FROM app.snag_event WHERE snag_id=$1 ORDER BY sequence", [snagId])).rows,
};

test("G1 snag list on a live Ultimate job: add, revise, fixed, checked and a photo; the second firm reads and writes none of it", async () => {
  const job = await g1Job(), owner = await signIn("builder"), second = await signIn("second-builder");
  const path = `/api/jobs/${job}/snags`, snagId = await g1.add(owner, job, "Fictional loose hall skirting", { dueOn: "2026-12-04" });
  await json(await request(path, { cookies: owner.cookies, csrf: owner.csrfToken,
    body: { version: "snag.v1", action: "revise", commandId: randomUUID(), snagId, expectedRevision: 1,
      title: "Fictional loose hall skirting by the door", location: "Hall", assigneeLabel: "Dave (sparky)", dueOn: null } }));
  const begun = await json(await request(`${path}/${snagId}/photos`, { cookies: owner.cookies, csrf: owner.csrfToken,
    body: { version: "snag-photo.v1", action: "begin", commandId: randomUUID(), fixture: "completion-photo" } }));
  const photo = await json(await request(`${path}/${snagId}/photos`, { cookies: owner.cookies, csrf: owner.csrfToken,
    body: { version: "snag-photo.v1", action: "finalize", commandId: randomUUID(), uploadId: begun.uploadId, objectVersionId: begun.objectVersionId } }));
  for (const action of ["mark_fixed", "mark_checked"]) {
    await json(await request(`${path}/${snagId}/events`, { cookies: owner.cookies, csrf: owner.csrfToken,
      body: { version: "snag-event.v1", commandId: randomUUID(), action } }));
  }
  const listed = (await json(await request(path, { cookies: owner.cookies }))).snags.find(snag => snag.id === snagId);
  assert.deepEqual([listed.title, listed.location, listed.assigneeLabel, listed.revision, listed.state], ["Fictional loose hall skirting by the door", "Hall", "Dave (sparky)", 2, "checked"]);
  assert.deepEqual(listed.photos.map(row => row.evidenceId), [photo.evidenceId]);
  const audit = (await admin.query(`SELECT event_type FROM app.audit_event WHERE subject_ref=$1 AND event_type LIKE 'snag.%'
    AND payload->'references'->>'snagId'=$2 ORDER BY sequence`, [job, snagId])).rows.map(row => row.event_type);
  assert.deepEqual(audit, ["snag.add", "snag.revise", "snag.photo_attached", "snag.fixed", "snag.checked"]);

  // The second firm: refused at the route, and at the snag routines themselves (the V2-local job check), with nothing written.
  assert.equal((await json(await request(path, { cookies: second.cookies }), 404)).code, "NOT_FOUND");
  assert.equal((await json(await request(path, { cookies: second.cookies, csrf: second.csrfToken,
    body: { version: "snag.v1", action: "add", commandId: randomUUID(), snagId: randomUUID(), title: "Fictional intruding snag" } }), 404)).code, "NOT_FOUND");
  const before = await Promise.all(g1ListTables.map(table => admin.query(`SELECT count(*)::int AS n FROM ${table}`).then(r => r.rows[0].n)));
  const secondAuth = await authenticatePracticeSession(runtime, second.sessionId);
  const direct = new SnagRepository(practiceMaterialPool(runtime, secondAuth.digest));
  await assert.rejects(direct.add(secondAuth.context, job, { version: "snag.v1", action: "add", commandId: randomUUID(), snagId: randomUUID(),
    title: "Fictional intruding snag", location: null, assigneeLabel: null, dueOn: null }), { code: "SNAG_NOT_FOUND" });
  await assert.rejects(direct.recordEvent(secondAuth.context, job, snagId, { version: "snag-event.v1", commandId: randomUUID(), action: "reopen" }),
    { code: "SNAG_NOT_FOUND" });
  assert.deepEqual(await Promise.all(g1ListTables.map(table => admin.query(`SELECT count(*)::int AS n FROM ${table}`).then(r => r.rows[0].n))), before);
  const { context: ownerContext } = await authenticatePracticeSession(runtime, owner.sessionId);
  for (const table of g1ListTables) {
    assert.ok(await g1Seen(ownerContext, table, job) > 0, `${table}: the owning firm reads its rows`);
    for (const scope of [secondAuth.context, second.realContext]) assert.equal(await g1Seen(scope, table, job), 0, `${table}: hidden from the second firm`);
  }
});

test("G1 snag list refuses a job that is not live yet", async () => {
  const { draftJob } = await draftForPlan();
  const owner = await signIn("builder");
  const refused = await request(`/api/jobs/${draftJob}/snags`, { cookies: owner.cookies, csrf: owner.csrfToken,
    body: { version: "snag.v1", action: "add", commandId: randomUUID(), snagId: randomUUID(), title: "Fictional early snag" } });
  assert.equal((await json(refused, 409)).code, "JOB_NOT_LIVE");
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.snag WHERE job_id=$1", [draftJob])).rows[0].n, 0);
});

test("G1 done when: crew owner and due date; fixed by Jordan; Jordan refused as checker with no main event; Sam checks", async () => {
  const job = await g1Job(), owner = await signIn("builder");
  const jordan = await g1.crew(owner, "Jordan Fictional", "joiner"), sam = await g1.crew(owner, "Sam Fictional", "decorator");
  const snagId = await g1.add(owner, job, "Refit the hall door stop", { dueOn: "2026-12-04" });
  await g1.post(owner, job, { version: "v2-snag-owner-command.v1", commandId: randomUUID(), snagId, crewId: jordan.crewId });
  await g1.post(owner, job, g1.event(snagId, "mark_fixed", { kind: "crew", crewId: jordan.crewId }));
  const refused = await g1.post(owner, job, g1.event(snagId, "mark_checked", { kind: "crew", crewId: jordan.crewId }), 409);
  assert.equal(refused.code, "V2_SNAG_CHECKER_IS_FIXER");
  assert.deepEqual(await g1.mainEvents(snagId), [{ sequence: 1, kind: "fixed" }], "the refused check left no main event");
  const register = await g1.post(owner, job, g1.event(snagId, "mark_checked", { kind: "crew", crewId: sam.crewId }));
  const snag = g1.snag(register, snagId);
  assert.deepEqual([snag.title, snag.dueOn, snag.state], ["Refit the hall door stop", "2026-12-04", "checked"]);
  assert.deepEqual(snag.owner, { crewId: jordan.crewId, name: "Jordan Fictional", trade: "joiner" });
  assert.deepEqual([snag.people[1].name, snag.people[2].name], ["Jordan Fictional", "Sam Fictional"]);
  const reread = g1.snag(await json(await request(g1.path(job), { cookies: owner.cookies })), snagId);
  assert.deepEqual(reread, snag);
  const events = (await admin.query(`SELECT event_type FROM app.audit_event WHERE subject_ref=$1 AND event_type LIKE 'v2.snag.%'
    AND payload->'references'->>'snagId'=$2 ORDER BY sequence`, [job, snagId])).rows.map(row => row.event_type);
  assert.deepEqual(events, ["v2.snag.owner_set", "v2.snag.event_person", "v2.snag.event_person"]);
});

test("G1 agreed outstanding reads back and clears; a checked snag cannot be agreed; owner refusals and fallback", async () => {
  const job = await g1Job(), owner = await signIn("builder"), second = await signIn("second-builder");
  const snagId = await g1.add(owner, job, "Touch up the hall skirting", { assigneeLabel: "Dave (sparky)" });
  let register = await g1.post(owner, job, { version: "v2-snag-agreed-command.v1", commandId: randomUUID(), snagId, agreed: true, note: "visit agreed with Alex" });
  assert.equal(g1.snag(register, snagId).agreed.note, "visit agreed with Alex");
  register = await g1.post(owner, job, { version: "v2-snag-agreed-command.v1", commandId: randomUUID(), snagId, agreed: false, note: null });
  assert.equal(g1.snag(register, snagId).agreed, null);
  // Owner: another firm's crew record and an unknown id are refused; clearing falls back to main's label.
  const foreign = await g1.crew(second, "Other Firm Crew", "tiler");
  for (const crewId of [foreign.crewId, randomUUID()]) {
    assert.equal((await g1.post(owner, job, { version: "v2-snag-owner-command.v1", commandId: randomUUID(), snagId, crewId }, 409)).code, "V2_SNAG_CREW_UNAVAILABLE");
  }
  const mine = await g1.crew(owner, "Riley Fictional", "painter");
  register = await g1.post(owner, job, { version: "v2-snag-owner-command.v1", commandId: randomUUID(), snagId, crewId: mine.crewId });
  assert.equal(g1.snag(register, snagId).owner.name, "Riley Fictional");
  register = await g1.post(owner, job, { version: "v2-snag-owner-command.v1", commandId: randomUUID(), snagId, crewId: null });
  assert.deepEqual([g1.snag(register, snagId).owner, g1.snag(register, snagId).assigneeLabel], [null, "Dave (sparky)"]);
  // The builder fixes, a crew member checks: then nothing is outstanding.
  await g1.post(owner, job, g1.event(snagId, "mark_fixed", { kind: "builder" }));
  assert.equal((await g1.post(owner, job, g1.event(snagId, "mark_checked", { kind: "builder" }), 409)).code, "V2_SNAG_CHECKER_IS_FIXER");
  await g1.post(owner, job, g1.event(snagId, "mark_checked", { kind: "crew", crewId: mine.crewId }));
  assert.equal((await g1.post(owner, job, { version: "v2-snag-agreed-command.v1", commandId: randomUUID(), snagId, agreed: true, note: "late" }, 409)).code,
    "V2_SNAG_NOTHING_OUTSTANDING");
  // A mark made before a later reopen does not carry over.
  const later = await g1.add(owner, job, "Fictional loose tile in the hall");
  register = await g1.post(owner, job, { version: "v2-snag-agreed-command.v1", commandId: randomUUID(), snagId: later, agreed: true, note: "agreed at walk-round" });
  assert.equal(g1.snag(register, later).agreed.note, "agreed at walk-round");
  await g1.post(owner, job, g1.event(later, "mark_fixed", { kind: "builder" }));
  await g1.post(owner, job, g1.event(later, "reopen", { kind: "builder" }));
  register = await json(await request(g1.path(job), { cookies: owner.cookies }));
  assert.equal(g1.snag(register, later).agreed, null, "the reopen clears the earlier agreement");
});

test("G1 replay and conflict; main's own event route still works and shows person not recorded", async () => {
  const job = await g1Job(), owner = await signIn("builder");
  const sam = await g1.crew(owner, "Sam Replay", "decorator");
  const snagId = await g1.add(owner, job, "Fictional sticking drawer");
  const fixed = g1.event(snagId, "mark_fixed", { kind: "builder" });
  const first = await g1.post(owner, job, fixed);
  assert.deepEqual(await g1.post(owner, job, fixed), first);
  assert.equal((await g1.post(owner, job, { ...fixed, person: { kind: "crew", crewId: sam.crewId } }, 409)).code, "V2_SNAG_COMMAND_CONFLICT");
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_snag_event_person WHERE snag_id=$1", [snagId])).rows[0].n, 1);
  // One command identity across owner, event and agreed records.
  const ownerSet = { version: "v2-snag-owner-command.v1", commandId: randomUUID(), snagId, crewId: sam.crewId };
  await g1.post(owner, job, ownerSet);
  assert.equal((await g1.post(owner, job, { version: "v2-snag-agreed-command.v1", commandId: ownerSet.commandId, snagId, agreed: true, note: "Customer agreed" }, 409)).code,
    "V2_SNAG_COMMAND_CONFLICT");
  assert.equal((await g1.post(owner, job, { ...ownerSet, commandId: fixed.commandId }, 409)).code, "V2_SNAG_COMMAND_CONFLICT");
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_snag_agreed WHERE snag_id=$1", [snagId])).rows[0].n, 0);
  // Main's snag add replays exactly and refuses a changed request under the same command id.
  const add = { version: "snag.v1", action: "add", commandId: randomUUID(), snagId: randomUUID(), title: "Fictional replayed snag" };
  const added = await json(await request(`/api/jobs/${job}/snags`, { cookies: owner.cookies, csrf: owner.csrfToken, body: add }));
  assert.deepEqual(await json(await request(`/api/jobs/${job}/snags`, { cookies: owner.cookies, csrf: owner.csrfToken, body: add })), added);
  assert.equal((await json(await request(`/api/jobs/${job}/snags`, { cookies: owner.cookies, csrf: owner.csrfToken,
    body: { ...add, title: "Fictional changed snag" } }), 409)).code, "SNAG_COMMAND_CONFLICT");
  // Reopen and fix again through main's own route: no person row, and the register says so.
  await g1.post(owner, job, g1.event(snagId, "reopen", { kind: "builder" }));
  await json(await request(`/api/jobs/${job}/snags/${snagId}/events`, { cookies: owner.cookies, csrf: owner.csrfToken,
    body: { version: "snag-event.v1", commandId: randomUUID(), action: "mark_fixed" } }));
  const snag = g1.snag(await json(await request(g1.path(job), { cookies: owner.cookies })), snagId);
  assert.deepEqual(snag.people[3], { kind: "unknown" });
  assert.equal(snag.state, "fixed");
});

test("G1 tables are forced, append only, firm-locked; person rows bind their own snag; 2193 and 2194 rerun without change", async () => {
  const job = await g1Job(), owner = await signIn("builder"), second = await signIn("second-builder");
  const snagId = await g1.add(owner, job, "Fictional loose tile");
  const other = await g1.add(owner, job, "Fictional cracked tile");
  await g1.post(owner, job, { version: "v2-snag-agreed-command.v1", commandId: randomUUID(), snagId, agreed: true, note: "agreed" });
  await g1.post(owner, job, { version: "v2-snag-owner-command.v1", commandId: randomUUID(), snagId, crewId: null });
  await g1.post(owner, job, g1.event(snagId, "mark_fixed", { kind: "builder" }));
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  const { context: shared } = await authenticatePracticeSession(runtime, second.sessionId);
  const query = (scope, sql, args) => withTenant(runtime, scope, db => db.$client.query(sql, args));
  for (const table of g1Tables) {
    const { rows: [acl] } = await admin.query(`SELECT relrowsecurity AND relforcerowsecurity AS forced, relowner::regrole::text AS owner,
      has_table_privilege('jobguard_runtime',oid,'SELECT,INSERT') AS can_write,
      has_table_privilege('jobguard_runtime',oid,'UPDATE,DELETE,TRUNCATE') AS can_mutate FROM pg_class WHERE oid=$1::regclass`, [table]);
    assert.deepEqual(acl, { forced: true, owner: "jobguard_migration", can_write: true, can_mutate: false });
    assert.ok(await g1Seen(context, table, job) > 0, `${table}: the owning firm reads its rows`);
    for (const scope of [shared, second.realContext]) assert.equal(await g1Seen(scope, table, job), 0, `${table}: hidden from the second firm`);
    for (const sql of [`UPDATE ${table} SET job_id=job_id WHERE job_id=$1`, `DELETE FROM ${table} WHERE job_id=$1`]) {
      await assert.rejects(query(context, sql, [job]), { code: "42501" });
      await assert.rejects(admin.query(sql, [job]));
    }
  }
  // The snag list's own tables: forced, runtime reads only, the firm lock on every one.
  for (const table of g1ListTables) {
    const { rows: [acl] } = await admin.query(`SELECT relrowsecurity AND relforcerowsecurity AS forced, relowner::regrole::text AS owner,
      has_table_privilege('jobguard_runtime',oid,'SELECT') AS can_read,
      has_table_privilege('jobguard_runtime',oid,'INSERT,UPDATE,DELETE,TRUNCATE') AS can_write,
      EXISTS (SELECT FROM pg_policy p WHERE p.polrelid=c.oid AND p.polname='v2_practice_firm' AND NOT p.polpermissive) AS firm_lock
      FROM pg_class c WHERE c.oid=$1::regclass`, [table]);
    assert.deepEqual(acl, { forced: true, owner: "jobguard_migration", can_read: true, can_write: false, firm_lock: true }, table);
  }
  // A person row for another snag's event (no such event on that snag) is refused.
  await assert.rejects(admin.query(`INSERT INTO app.v2_snag_event_person (tenant_id, job_id, snag_id, event_sequence, person_kind, firm_key, command_id)
    SELECT tenant_id, job_id, $2, event_sequence, person_kind, firm_key, $3 FROM app.v2_snag_event_person WHERE snag_id = $1`,
  [snagId, other, randomUUID()]));
  // The actor check is V2's own: no pilot final-check binding, only the V2 database.
  const { rows: [actor] } = await admin.query("SELECT pg_get_functiondef('app.snag_practice_actor(uuid,uuid)'::regprocedure) AS def");
  assert.doesNotMatch(actor.def, /final_check_bound_practice|final_check_practice_owns_job|jobguard_synthetic_demo/u);
  assert.match(actor.def, /jobguard_v2_local/u);
  assert.match(actor.def, /v2_firm_owns_imported_job/u);
  // Both migrations rerun without changing a routine, a column, a policy or a trigger.
  const catalog = async () => (await admin.query(`SELECT
    (SELECT jsonb_agg(pg_get_functiondef(p.oid) ORDER BY p.proname) FROM pg_proc p WHERE p.pronamespace='app'::regnamespace AND (p.proname LIKE 'snag\\_%' OR p.proname LIKE 'v2\\_snag\\_%')) functions,
    (SELECT jsonb_agg(c.relname || '.' || a.attname || ':' || format_type(a.atttypid, a.atttypmod) ORDER BY c.relname, a.attnum)
      FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid WHERE c.relnamespace='app'::regnamespace AND (c.relname LIKE 'snag%' OR c.relname LIKE 'v2\\_snag%')
      AND c.relkind='r' AND a.attnum > 0 AND NOT a.attisdropped) columns,
    (SELECT jsonb_agg(c.relname || ':' || p.polname || ':' || pg_get_expr(p.polqual, p.polrelid) ORDER BY c.relname, p.polname) FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid
      WHERE c.relname LIKE 'snag%' OR c.relname LIKE 'v2\\_snag%') policies,
    (SELECT jsonb_agg(c.relname || ':' || t.tgname ORDER BY c.relname, t.tgname) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
      WHERE NOT t.tgisinternal AND (t.tgname LIKE '%snag%')) triggers`)).rows[0];
  const before = await catalog();
  assert.ok(before.functions.length >= 10 && before.policies.length >= 18, JSON.stringify([before.functions.length, before.policies.length]));
  for (const file of ["2193_v2_snag_list.sql", "2194_v2_snag_register.sql"]) {
    await admin.query(readFileSync(new URL(`../../packages/db/migrations/${file}`, import.meta.url), "utf8"));
  }
  assert.deepEqual(await catalog(), before, "2193 and 2194 rerun without change");
  // GET refuses no session, an invalid session and the second firm.
  const typed = async cookies => { const response = await request(g1.path(job), cookies ? { cookies } : {});
    return [response.status, (await response.json()).code]; };
  assert.deepEqual(await typed(), [401, "UNAUTHENTICATED"]);
  const invalid = await typed(`jg_session=${randomUUID()}`);
  assert.ok(["UNAUTHENTICATED", "NOT_FOUND"].includes(invalid[1]) && invalid[0] >= 401 && invalid[0] <= 404, String(invalid));
  assert.equal((await json(await request(g1.path(job), { cookies: second.cookies }), 404)).code, "NOT_FOUND");
});

// V2-K10: read-only profit, leak pair and access boundaries. Reuse suite sign-in.
async function k10PricedJob() {
  const { draftJob, lines, save } = await draftForPlan();
  const { sessionId, cookies } = await signIn("builder");
  const app = createWorkspaceApplication({ pool: runtime, sessionId });
  await save(1, lines.map((line, index) => ({ ...line, unitRatePence: index === 0 ? 1840000 : 0 })));
  const party = await app.parties.view({ sessionId }, draftJob);
  await app.parties.command({ sessionId }, draftJob, {
    version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(),
    expectedJobRevision: party.jobRevision, expectedBindingId: null,
    customer: { version: "customer.v1", type: "person", name: "Fictional K10 Customer",
      email: "customer@jobguard-v2.invalid", phone: "+447700900042" }, customerRef: null,
    site: { version: "site.v1", addressLines: ["10 Fictional Lane"], town: "Sampleford", postcode: "ZY1 0AA" },
    savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
    payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
  });
  const { view: { documentId, documentVersion, contentHash } } = await app.quote.preview(draftJob, {
    version: "quote-preview-command.v1", recipient: "customer@jobguard-v2.invalid",
  });
  await app.quote.issue(draftJob, { version: "quote-send-command.v1", commandId: randomUUID(),
    documentId, contentHash, recipient: "customer@jobguard-v2.invalid" });
  await json(await request(`/api/jobs/${draftJob}/quotes/delivery/execute`, {
    cookies, body: { version: "quote-execute-command.v1", documentId, mode: "success" },
  }));
  await app.quote.accept(draftJob, { version: "quote-acceptance-command.v1", commandId: randomUUID(),
    documentId, documentVersion, documentHash: contentHash,
    statedCustomerName: "Fictional K10 Customer", statedMethod: "verbal", acceptedAt: new Date().toISOString() });
  await app.quote.activate(draftJob, switchLive());
  const variationId = randomUUID();
  const proposed = await app.variation.command(draftJob, { version: "variation-command.v1", action: "propose",
    proposalId: variationId, scopeItemId: randomUUID(), existingScopeItemId: null, lineageParentScopeItemId: null,
    description: "Fictional approved extra", captureText: "Fictional extra agreed by builder",
    price: { quantity: "1", unit: "item", unitRatePence: 125000, direction: "addition" } });
  await app.variation.command(draftJob, { version: "variation-command.v1", action: "approve",
    variationId, revisionId: proposed.variations.find(item => item.id === variationId).currentRevisionId,
    approvalId: randomUUID(), attestation: "Builder-recorded practice acceptance — not an authenticated customer signature" });
  const { documentId: costDocument } = await app.supplierDocuments.intake(draftJob, {
    version: "supplier-document-intake.v1", commandId: randomUUID(), fixtureId: "materials-B-invoice",
    channel: "picker", expectedRevision: 0,
  });
  await app.supplierDocuments.confirm(draftJob, { version: "supplier-fact-correction.v1", commandId: randomUUID(),
    documentId: costDocument, documentType: "invoice", quantity: "1", unitPricePence: 910000,
    netPence: 910000, expectedRevision: 0, disposition: "manual_transcription" });
  return { draftJob, costDocument, app };
}

test("K10 exact stored figures, complete hidden-finding pair, no write on repeated reads, second firm refused", async () => {
  const { cookies, sessionId } = await signIn("builder");
  const plain = await k10PricedJob(), planted = await k10PricedJob();
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  // Test setup alone writes a held finding; the read runs with the unprivileged builder pool.
  await admin.query(`INSERT INTO app.shadow_commercial_signal
    (tenant_id,job_id,id,work_id,signal_type,detector_kind,detector_version,evidence_cutoff_at,
     description,estimated_value_pence,confidence_band,state)
    VALUES($1,$2,$3,$4,'possible_extra','deterministic','k10.fixture.v1',clock_timestamp(),
     'K10 hidden money canary',99999999,'low','held_for_final_check')`,
  [context.tenantId, planted.draftJob, randomUUID(), randomUUID()]);
  const read = async (id, options = { cookies }) => {
    const response = await request(`/api/jobs/${id}/profit-so-far`, options);
    assert.match(response.headers.get("cache-control"), /no-store/u);
    return json(response);
  };
  const auditCount = async () => (await admin.query("SELECT count(*)::int n FROM app.audit_event")).rows[0].n;
  const before = await auditCount();
  const response = await read(plain.draftJob);
  assert.deepEqual(response, await read(planted.draftJob));
  assert.deepEqual(await read(plain.draftJob), response);
  assert.equal(await auditCount(), before, "reads must not append audit events");
  assert.deepEqual(response.quoted, { pence: 1840000, currency: "GBP" }); assert.deepEqual(response.approvedExtras, { pence: 125000, currency: "GBP" });
  assert.deepEqual(response.jobTotal, { pence: 1965000, currency: "GBP" }); assert.deepEqual(response.recordedCosts, { pence: 910000, currency: "GBP" });
  assert.deepEqual(response.leftInBudget, { pence: 1055000, currency: "GBP" }); assert.equal(response.spentPercent, "46.31");
  assert.equal(response.taxBasis, "ex-VAT"); assert.equal(response.notice, "Costs recorded so far only.");
  assert.doesNotMatch(JSON.stringify(response), /hidden|canary|forecast|99999999/iu);
  // Q113 penny match: quoted and extras are the K5 payment schedule's own accepted total and shared extras rule.
  const k5View = await plain.app.paymentSchedule.read(plain.draftJob);
  await plain.app.paymentSchedule.set(plain.draftJob,
    k5Command(k5View, [{ kind: "acceptance" }, { kind: "date", date: "2099-01-01" }, { kind: "date", date: "2099-02-01" }]));
  const k5 = await plain.app.paymentSchedule.read(plain.draftJob);
  assert.equal(BigInt(response.quoted.pence), k5Pence(k5.acceptedTotal), "K10 quoted = K5 accepted total");
  assert.equal(BigInt(response.approvedExtras.pence), k5Pence(k5.schedule.extrasTotal), "K10 extras = K5 extras total");
  assert.equal(BigInt(response.jobTotal.pence), k5Pence(k5.acceptedTotal) + k5Pence(k5.schedule.extrasTotal));
  await assertScheduleAddsUp(k5);
  assert.deepEqual(await read(plain.draftJob), response, "saving a payment schedule does not move job profit");
  const stranger = await signIn("second-builder");
  const path = `/api/jobs/${plain.draftJob}/profit-so-far`;
  assert.equal((await request(path, { cookies: stranger.cookies })).status, 404);
  // Cases (a) to (d) are in the K10-R test below; capability-link refusal waits for F6 (SX rev 4).
  // A fresh draft has no accepted price and no percentage, despite its priced working scope.
  const draft = await draftForPlan();
  const noPrice = await read(draft.draftJob);
  assert.equal(noPrice.spentPercent, null); assert.equal(noPrice.jobTotal, null);
  assert.match(noPrice.summary, /No accepted price yet/u);
  // Only the latest confirmed facts count; unconfirmed documents and repeated intake do not add spend.
  await plain.app.supplierDocuments.intake(plain.draftJob, { version: "supplier-document-intake.v1",
    commandId: randomUUID(), fixtureId: "materials-320-invoice", channel: "picker", expectedRevision: 1 });
  assert.deepEqual(await read(plain.draftJob), response);
  await plain.app.supplierDocuments.confirm(plain.draftJob, { version: "supplier-fact-correction.v1", commandId: randomUUID(),
    documentId: plain.costDocument, documentType: "invoice", quantity: "1", unitPricePence: 900000,
    netPence: 900000, expectedRevision: 1, disposition: "manual_transcription" });
  assert.deepEqual((await read(plain.draftJob)).recordedCosts, { pence: 900000, currency: "GBP" });
  const { documentId: replacement } = await plain.app.supplierDocuments.intake(plain.draftJob, {
    version: "supplier-document-intake.v1", commandId: randomUUID(), fixtureId: "materials-B-revised-invoice",
    channel: "picker", expectedRevision: 2,
  });
  await plain.app.supplierDocuments.confirm(plain.draftJob, { version: "supplier-fact-correction.v1", commandId: randomUUID(),
    documentId: replacement, documentType: "invoice", quantity: "8", unitPricePence: 2000,
    netPence: 16000, expectedRevision: 0, disposition: "source_verified" });
  const facts = (await plain.app.supplierDocuments.view(plain.draftJob)).state.facts;
  await plain.app.thingsToCheck.supersede(plain.draftJob, { version: "supplier-bill-supersession.v1", commandId: randomUUID(),
    originalFactRevisionId: facts.find(fact => fact.document_id === plain.costDocument).confirmed.id,
    replacementFactRevisionId: facts.find(fact => fact.document_id === replacement).confirmed.id, expectedRevision: 0 });
  assert.deepEqual((await read(plain.draftJob)).recordedCosts, { pence: 16000, currency: "GBP" }, "do not count a replaced invoice twice");
  const { documentId: credit } = await plain.app.supplierDocuments.intake(plain.draftJob, {
    version: "supplier-document-intake.v1", commandId: randomUUID(), fixtureId: "practice-credit-300",
    channel: "picker", expectedRevision: 3,
  });
  await plain.app.supplierDocuments.confirm(plain.draftJob, { version: "supplier-fact-correction.v1", commandId: randomUUID(),
    documentId: credit, documentType: "credit", quantity: "1", unitPricePence: 5000,
    netPence: 5000, expectedRevision: 0, disposition: "manual_transcription" });
  assert.deepEqual((await read(plain.draftJob)).recordedCosts, { pence: 11000, currency: "GBP" }, "supplier credits reduce recorded spend");
});

test("K10 invalid customer cookie is refused", async () => {
  const { draftJob } = await draftForPlan();
  const refused = await request(`/api/jobs/${draftJob}/profit-so-far`, { cookies: "jg_customer_session=fictional-customer-token" });
  assert.equal(refused.status, 401);
  assert.doesNotMatch(await refused.text(), /quoted|recordedCosts|spentPercent/u);
});

// K10-R: SX revision 4 cases (a) to (d), kept inline under its own name. The shared
// V2-SX helper (tools/v2/test/refusals.mjs) takes route objects, not this path form.
const k10Deny = /profit|margin|cost|amount|quoted|spent|leftInBudget|jobTotal|approvedExtras|£|pence/iu;
async function k10AssertRouteRefuses({ path, deny, signedOut, secondFirm }) {
  const cases = {
    "(a) no session": undefined,
    "(b) invalid session": `jg_session=${randomUUID()}`,
    "(c) signed out": signedOut,
    "(d) second firm": secondFirm,
  };
  for (const [name, cookies] of Object.entries(cases)) {
    const response = await request(path, { cookies });
    assert.ok([401, 403, 404].includes(response.status), `${name}: ${response.status}`);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/u, name);
    assert.doesNotMatch(await response.text(), deny, `${name} must not return money fields`);
  }
}

test("K10-R the job profit route refuses no session, an invalid session, a signed-out session and the second firm", async () => {
  const { draftJob } = await draftForPlan();
  const path = `/api/jobs/${draftJob}/profit-so-far`;
  const owner = await signIn("builder");
  assert.match(JSON.stringify(await json(await request(path, { cookies: owner.cookies }))), /recordedCosts/u);
  // A separate fictional firm signs up, proves its session reads its own job, then signs out.
  // Only catcher addresses may sign up on V2; the fictional tiler has no other session here.
  const leaver = await openSession("tiler", "signup");
  const { capture } = createWorkspaceApplication({ pool: runtime, sessionId: leaver.sessionId });
  const own = await capture.create({ contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID,
    captureId: randomUUID(), fixtureId: "v2-c2-draft-editing",
    source: { kind: "text", text: "JOB: K10-R fictional sign-out job\nITEM: Fit a shelf | QTY: 1 | UNIT: item | RATE: £95.00" } });
  const ownPath = `/api/jobs/${own.jobId}/profit-so-far`;
  await json(await request(ownPath, { cookies: leaver.cookies }));
  // Crew: a member of the job's own firm who is not the owner sees nothing either.
  const { membershipId: leaverMember } = await authenticatePracticeSession(runtime, leaver.sessionId);
  // The MON-8 operative guard refuses an operative outside the old demo database, so this
  // stand-in role flip (and its undo) runs with the table's triggers off, as other fixtures do.
  const setRole = async role => {
    await admin.query("BEGIN");
    try {
      await admin.query("SET LOCAL session_replication_role = replica");
      await admin.query("UPDATE app.membership SET role=$2 WHERE id=$1", [leaverMember, role]);
      await admin.query("COMMIT");
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
  };
  await setRole("operative");
  try {
    const crew = await request(ownPath, { cookies: leaver.cookies });
    assert.ok([401, 403, 404].includes(crew.status), `crew on own firm's job: ${crew.status}`);
    assert.match(crew.headers.get("cache-control") ?? "", /no-store/u);
    assert.doesNotMatch(await crew.text(), k10Deny, "crew must not see money fields");
  } finally {
    await setRole("owner");
  }
  await json(await request(ownPath, { cookies: leaver.cookies }));
  await json(await request("/api/auth/signout", { cookies: leaver.cookies, csrf: leaver.csrfToken, body: {} }));
  const after = await request(ownPath, { cookies: leaver.cookies });
  assert.ok([401, 403, 404].includes(after.status), `signed out on own job: ${after.status}`);
  assert.doesNotMatch(await after.text(), k10Deny);
  const outsider = await signIn("second-builder");
  const auditBefore = (await admin.query("SELECT count(*)::int n FROM app.audit_event")).rows[0].n;
  await k10AssertRouteRefuses({ path, deny: k10Deny, signedOut: leaver.cookies, secondFirm: outsider.cookies });
  assert.equal((await admin.query("SELECT count(*)::int n FROM app.audit_event")).rows[0].n, auditBefore,
    "refused reads write nothing");
});

// Q74 V2-G6A (2222): a V2 builder closes the account through main's own final account, proof statement, terms,
// dispositions, lock and Final Check request, reached through V2's close-out route with V2's own authority.
const { finalCheckRoutines: q74Routines, proofAuthority: q74Proof, expectedCloseOutBody } = await import("./test/close-out-routines.mjs");
const q74Sql = readFileSync(new URL("../../packages/db/migrations/2222_v2_close_out_authority.sql", import.meta.url), "utf8");
// Main's owner, SECURITY DEFINER, config and grants for the seven, read from the live catalog before 2222 (7 Dec).
const q74Authority = {
  "app.answer_job_proof_statement": ["jobguard_migration", true, ["search_path=pg_catalog, pg_temp", "TimeZone=UTC"],
    "{jobguard_migration=X/jobguard_migration,jobguard_runtime=X/jobguard_migration}"],
  "app.company_final_check_authority": ["jobguard_migration", false, ["search_path=pg_catalog, pg_temp"],
    "{jobguard_migration=X/jobguard_migration}"],
  "app.lp11_bind_shadow_job": ["jobguard_session_lookup", true, ["search_path=pg_catalog, pg_temp"],
    "{jobguard_session_lookup=X/jobguard_session_lookup,jobguard_shadow=X/jobguard_session_lookup,jobguard_migration=X/jobguard_session_lookup}"],
  "app.lp11_lock_practice_approval": ["jobguard_migration", true, ["search_path=pg_catalog, pg_temp"],
    "{jobguard_migration=X/jobguard_migration,jobguard_session_lookup=X/jobguard_migration}"],
  "app.issue_practice_customer_invoice": ["jobguard_migration", true, ["search_path=pg_catalog, app"],
    "{jobguard_migration=X/jobguard_migration,jobguard_runtime=X/jobguard_migration}"],
  "app.issue_lock_bound_customer_invoice": ["jobguard_migration", true, ["search_path=pg_catalog, app"],
    "{jobguard_migration=X/jobguard_migration,jobguard_runtime=X/jobguard_migration}"],
  "app.job_proof_authority": ["jobguard_migration", true, ["search_path=pg_catalog, pg_temp"],
    "{jobguard_migration=X/jobguard_migration}"],
};
const q74Catalog = async name => (await admin.query(`SELECT p.prosrc, p.proowner::regrole::text AS owner, p.prosecdef, p.proconfig,
  p.proacl::text AS acl FROM pg_proc p WHERE p.oid = $1::regproc`, [name])).rows[0];
const q74Triggers = [{ kind: "acceptance" }, { kind: "date", date: "2099-01-01" }, { kind: "date", date: "2099-02-01" }];
const q74Account = async (app, jobId, expectedRevision, commandId = randomUUID()) => (await app.closeOut.command(jobId,
  { version: "final-account.assemble.v1", commandId, expectedRevision })).account;
const q74LockCommand = account => ({ version: "final-account.lock.v1", commandId: randomUUID(), finalAccountRevisionId: account.id,
  expectedRevision: account.revision, declarationVersion: "final_account_declaration.v1" });

// Accepted 4 x £95 quote, one extra approved for £240, the deposit's stage draft drafted then withdrawn, and the
// account built through V2's close-out with the proof statement and the completion photo in place.
async function q74ReadyToLock() {
  const fixture = await k5bSchedule(q74Triggers);
  const { app, draftJob, cookies } = fixture;
  const proposalId = randomUUID();
  const proposed = await app.variation.command(draftJob, { version: "variation-command.v1", action: "propose", proposalId,
    scopeItemId: randomUUID(), existingScopeItemId: null, lineageParentScopeItemId: null, description: "Fictional extra socket",
    captureText: "Fictional extra socket requested", price: { quantity: "1", unit: "item", unitRatePence: 24000, direction: "addition" } });
  await app.variation.command(draftJob, { version: "variation-command.v1", action: "approve", variationId: proposalId,
    revisionId: proposed.variations.find(item => item.id === proposalId).currentRevisionId, approvalId: randomUUID(),
    attestation: "Builder-recorded practice acceptance — not an authenticated customer signature" });
  await app.paymentSchedule.set(draftJob, await k5bDraft(draftJob, 0));
  await app.paymentSchedule.set(draftJob, await k5bWithdraw(draftJob, 0, 1));
  let account = await q74Account(app, draftJob, 0);
  await app.closeOut.command(draftJob, { version: "practice-proof-command.v1", action: "answer_statement", commandId: randomUUID(),
    includesElectricalWork: false });
  account = await q74Account(app, draftJob, account.revision);
  for (const finding of account.findings.filter(item => item.code === "mandatory_proof_missing")) {
    const [scopeItemId, kind] = finding.subjectRef.split(":");
    assert.equal(kind, "completion_photo");
    const started = await auth1Proof(draftJob, { cookies }, auth1Command("select_generated", { scopeItemId, fixture: "completion-photo" }));
    const verified = await auth1Proof(draftJob, { cookies }, auth1Command("finalize", { uploadId: started.upload.id,
      objectVersionId: started.upload.objectVersionId }));
    await auth1Proof(draftJob, { cookies }, auth1Command("complete", { evidenceId: verified.upload.evidenceId, scopeItemId }));
  }
  account = await q74Account(app, draftJob, account.revision);
  await app.closeOut.command(draftJob, { version: "final-check-terms.accept.v1", commandId: randomUUID(),
    termsVersion: "synthetic_final_check_terms.v1" });
  for (const line of account.lines.filter(item => item.kind === "baseline")) {
    await app.closeOut.command(draftJob, { version: "final-account.disposition.v1", commandId: randomUUID(),
      scopeItemId: line.scopeItemId, disposition: "done" });
  }
  return { ...fixture, account };
}

test("Q74 parity: the live V2 catalog holds main's bodies with only the predicate or the proof resolver changed, and main's owners and grants", async () => {
  for (const [name, pair] of Object.entries(q74Routines)) {
    const live = await q74Catalog(name);
    assert.equal(live.prosrc, expectedCloseOutBody(name, pair), name);
    assert.deepEqual([live.owner, live.prosecdef, live.proconfig, live.acl], q74Authority[name], name);
  }
  const proof = await q74Catalog(q74Proof.name);
  assert.equal(proof.prosrc, expectedCloseOutBody(q74Proof.name, q74Proof.pair, q74Proof.count));
  assert.deepEqual([proof.owner, proof.prosecdef, proof.proconfig, proof.acl], q74Authority[q74Proof.name]);
  // Main's own resolver is untouched; V2's runs for its owner only.
  assert.equal((await q74Catalog("app.job_proof_session_digest")).prosrc, mainDefinition("app.job_proof_session_digest").body);
  const resolver = await q74Catalog("app.v2_job_proof_session_digest");
  assert.deepEqual([resolver.owner, resolver.prosecdef, resolver.proconfig, resolver.acl],
    ["jobguard_migration", true, ["search_path=pg_catalog, pg_temp"], "{jobguard_migration=X/jobguard_migration}"]);
  const owner = await q74Catalog("app.v2_close_out_owner");
  assert.deepEqual([owner.owner, owner.prosecdef, owner.proconfig, owner.acl], ["jobguard_migration", true,
    ["search_path=pg_catalog, pg_temp"], "{jobguard_migration=X/jobguard_migration,jobguard_runtime=X/jobguard_migration}"]);
});

test("Q74: 2222 does nothing outside the V2 database and is safe to run twice", async () => {
  const names = [...Object.keys(q74Routines), q74Proof.name, "app.v2_job_proof_session_digest", "app.v2_close_out_owner"];
  const before = await Promise.all(names.map(q74Catalog));
  await admin.query(q74Sql);
  await admin.query(q74Sql);
  assert.deepEqual(await Promise.all(names.map(q74Catalog)), before);
  const probe = `jobguard_q74_outside_${randomUUID().slice(0, 8)}`;
  await admin.query(`CREATE DATABASE ${probe}`);
  try {
    const outside = new Pool({ connectionString: Object.assign(new URL(migrationUrl), { pathname: `/${probe}` }).href, max: 1 });
    try {
      await outside.query("CREATE SCHEMA app; CREATE TABLE app.job (id uuid)");
      await outside.query(q74Sql);
      assert.equal((await outside.query("SELECT count(*)::int AS n FROM pg_proc WHERE prosrc LIKE '%jobguard_v2_local%'")).rows[0].n, 0);
    } finally { await outside.end(); }
  } finally { await admin.query(`DROP DATABASE ${probe}`); }
});

test("Q74 done when: V2 builds, locks and requests Final Check through main's own code; quote + £240, penny-exact", async () => {
  const { app, draftJob, cookies, csrfToken } = await q74ReadyToLock();
  const view = await json(await request(`/api/jobs/${draftJob}/close-out/account`, { cookies }));
  const { account } = view;
  assert.equal(account.issueBlocked, false);
  assert.deepEqual([account.totals.net.pence, account.totals.tax.pence, account.totals.total.pence], [62000, 12400, 74400]);
  // The account's variation lines are exactly the approved extras total (K5A-1's one rule): £240.
  const { approvedExtrasTotalSql } = await import("../../packages/db/dist/index.js");
  const { rows: [{ tenant_id: q74Tenant }] } = await admin.query("SELECT tenant_id FROM app.job WHERE id = $1", [draftJob]);
  const { rows: [extrasTotal] } = await admin.query(approvedExtrasTotalSql, [q74Tenant, draftJob]);
  assert.equal(Number(extrasTotal.pence), 24000, "approvedExtrasTotal");
  assert.equal(account.lines.filter(line => line.kind === "variation").reduce((sum, line) => sum + line.netPence, 0), 24000);
  // Main's computation, not a copy: the revision the V2 route built is main's final_account_revision row.
  const { rows: [revision] } = await admin.query("SELECT source_hash FROM app.final_account_revision WHERE id = $1", [account.id]);
  assert.equal(revision.source_hash, account.sourceHash);
  const lock = q74LockCommand(account);
  const locked = await json(await request(`/api/jobs/${draftJob}/close-out/account`, { cookies, csrf: csrfToken, body: lock }));
  assert.equal(locked.finalAccountRevisionId, account.id);
  // Replay returns the same lock; the same command id with a different body is a conflict; a new command is refused.
  assert.equal((await app.closeOut.command(draftJob, lock)).id, locked.id);
  await assert.rejects(app.closeOut.command(draftJob, { ...lock, expectedRevision: account.revision + 1 }), error => /IDEMPOTENCY|CONFLICT/u.test(error.code ?? error.message));
  assert.equal((await json(await request(`/api/jobs/${draftJob}/close-out/account`, { cookies, csrf: csrfToken,
    body: q74LockCommand(account) }), 409)).code, "FINAL_ACCOUNT_ALREADY_LOCKED");
  const run = await app.closeOut.command(draftJob, { version: "final-check-run.request.v1" });
  assert.equal(run.state, "requested");
  assert.equal(run.lockId, locked.id);
  const after = await app.closeOut.read(draftJob);
  assert.equal(after.lock.id, locked.id);
  // The final invoice is refused, not issued: on V2 it waits for each firm's own number run (Q150), which then
  // brings back main's FINAL_CHECK_NOT_COMPLETE guard here.
  await assert.rejects(app.closeOut.command(draftJob, { version: "lock-bound-invoice.issue.v1", commandId: randomUUID(),
    finalAccountRevisionId: account.id, expectedSourceHash: account.sourceHash, invoiceKind: "final",
    recipient: "fictional@example.invalid", issuedOn: new Date().toISOString().slice(0, 10) }), { code: "V2_INVOICE_NUMBERING_PENDING" });
  assert.equal((await k5bMoney(draftJob)).invoices, 0);
});

test("Q74 replay and conflict: building, the statement, terms and dispositions replay and refuse a changed body", async () => {
  const { app, draftJob } = await k5bSchedule(q74Triggers);
  // Main's build is guarded by the revision, not a command id: a build against a revision that has moved is stale.
  const first = await q74Account(app, draftJob, 0);
  await assert.rejects(q74Account(app, draftJob, 0), /STALE_FINAL_ACCOUNT_REVISION/u);
  await assert.rejects(q74Account(app, draftJob, first.revision + 5), /STALE_FINAL_ACCOUNT_REVISION/u);
  const statement = { version: "practice-proof-command.v1", action: "answer_statement", commandId: randomUUID(), includesElectricalWork: false };
  const answered = await app.closeOut.command(draftJob, statement);
  assert.deepEqual(await app.closeOut.command(draftJob, statement), answered);
  await assert.rejects(app.closeOut.command(draftJob, { ...statement, includesElectricalWork: true }));
  const terms = { version: "final-check-terms.accept.v1", commandId: randomUUID(), termsVersion: "synthetic_final_check_terms.v1" };
  const accepted = await app.closeOut.command(draftJob, terms);
  assert.deepEqual(await app.closeOut.command(draftJob, terms), accepted);
  // Main's generated-proof fixture and any other command stay out of V2's close-out.
  for (const raw of [auth1Command("select_generated", { scopeItemId: randomUUID(), fixture: "completion-photo" }), { version: "nope" }]) {
    await assert.rejects(app.closeOut.command(draftJob, raw), { code: "CLOSE_OUT_COMMAND_INVALID" });
  }
});

test("Q74 authority: main's build, lock, statement and Final Check refuse the V2 session (42501); V2's resolver needs the person's own credential", async () => {
  const { app, draftJob, cookies, csrfToken, sessionId, account } = await q74ReadyToLock();
  await assert.rejects(app.finalAccount.build(draftJob, { version: "final-account.assemble.v1", commandId: randomUUID(),
    expectedRevision: account.revision }), { code: "42501" });
  await assert.rejects(app.finalAccountLock.lock(draftJob, q74LockCommand(account)), { code: "42501" });
  // Main's lock route keeps its own mapping of an authority refusal (400 FORBIDDEN).
  const mainLock = await request(`/api/jobs/${draftJob}/final-account/lock`, { cookies, csrf: csrfToken, body: q74LockCommand(account) });
  assert.deepEqual([mainLock.status, (await mainLock.json()).code], [400, "FORBIDDEN"]);
  await assert.rejects(app.proof.command(draftJob, { version: "practice-proof-command.v1", action: "answer_statement",
    commandId: randomUUID(), includesElectricalWork: false }), error => ["FORBIDDEN", "42501"].includes(error.code));
  assert.equal((await k5bMoney(draftJob)).locks, 0);
  await app.closeOut.command(draftJob, q74LockCommand(account));
  const beforeRun = await effectCounts();
  // Main's Final Check request refuses too: the 42501 refusal, in main's own mapping of it.
  await assert.rejects(app.finalCheck.requestRun(draftJob, { version: "final-check-run.request.v1" }), { code: "FINAL_CHECK_FORBIDDEN" });
  const mainRun = await request(`/api/jobs/${draftJob}/final-check/runs`, { cookies, csrf: csrfToken, body: { version: "final-check-run.request.v1" } });
  assert.equal(mainRun.status, 403);
  assert.deepEqual(await effectCounts(), beforeRun, "main's refused run request wrote nothing");
  // The resolver straight: no credential, the firm's namespace digest, or another firm's credential all refuse.
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const { rows: [{ digest: namespace }] } = await admin.query("SELECT practice_session_digest AS digest FROM app.job WHERE id = $1", [draftJob]);
  const outsider = await signIn("second-builder");
  const credential = id => createHash("sha256").update(id).digest("hex");
  for (const [label, value, refused] of [["none", null, true], ["namespace", namespace, true],
    ["other firm", credential(outsider.sessionId), true], ["own", credential(sessionId), false]]) {
    const read = withTenant(runtime, context, async ({ $client: client }) => {
      if (value) await client.query("SELECT set_config('app.v2_practice_credential', $1, true)", [value]);
      return (await client.query("SELECT app.read_job_proof_statement($1, NULL) AS r", [draftJob])).rows[0].r;
    });
    if (refused) await assert.rejects(read, { code: "42501" }, label); else await read;
  }
});

test("Q74 owner only: a linked member who isn't an owner can't close out, and nothing is written", async () => {
  const { app, draftJob, sessionId, account } = await q74ReadyToLock();
  const { context } = await authenticatePracticeSession(runtime, sessionId);
  const credential = createHash("sha256").update(sessionId).digest("hex");
  const { rows: [held] } = await admin.query(`SELECT identity_tenant_id AS tenant, membership_id AS member
    FROM control_plane.identity_practice_credential WHERE token_digest = $1`, [credential]);
  const owner = () => withTenant(runtime, context, async ({ $client: client }) => {
    await client.query("SELECT set_config('app.v2_practice_credential', $1, true)", [credential]);
    return (await client.query("SELECT app.v2_close_out_owner() AS ok")).rows[0].ok;
  }).then(value => value, error => error);
  assert.equal(await owner(), true);
  const before = { money: await k5bMoney(draftJob), effects: await effectCounts() };
  await admin.query("UPDATE app.membership SET role = 'finance' WHERE tenant_id = $1 AND id = $2", [held.tenant, held.member]);
  try {
    const outcome = await owner();
    assert.ok(outcome === false || outcome instanceof Error, `a non-owner's credential: ${outcome}`);
    await assert.rejects(app.closeOut.command(draftJob, q74LockCommand(account)));
    await assert.rejects(app.closeOut.command(draftJob, { version: "final-account.assemble.v1", commandId: randomUUID(),
      expectedRevision: account.revision }));
    assert.deepEqual({ money: await k5bMoney(draftJob), effects: await effectCounts() }, before);
  } finally {
    await admin.query("UPDATE app.membership SET role = 'owner' WHERE tenant_id = $1 AND id = $2", [held.tenant, held.member]);
  }
  assert.equal(await owner(), true, "restored");
});

test("Q74 firm B gets 404 on the close-out route and nothing is written; a customer or a signed-in person outside practice gets 401", async () => {
  const { draftJob, account } = await q74ReadyToLock();
  const outsider = await signIn("second-builder");
  const path = `/api/jobs/${draftJob}/close-out/account`;
  const before = { effects: await effectCounts(), money: await k5bMoney(draftJob) };
  assert.equal((await request(path, { cookies: outsider.cookies })).status, 404);
  assert.equal((await request(path, { cookies: outsider.cookies, csrf: outsider.csrfToken, body: q74LockCommand(account) })).status, 404);
  await assert.rejects(createWorkspaceApplication({ pool: runtime, sessionId: outsider.sessionId }).closeOut.command(draftJob,
    q74LockCommand(account)), { code: "NOT_FOUND" });
  const builder = await signIn("builder");
  for (const cookie of [builder.signedIn, "jobguard_customer=not-a-builder"]) {
    assert.equal((await request(path, { cookies: cookie })).status, 401);
  }
  assert.deepEqual({ effects: await effectCounts(), money: await k5bMoney(draftJob) }, before);
});

// Q74 V2-G6A B2 (2229): main's Final Check worker reads a V2 job and its completion photo under its observation scope,
// so the check completes and the final invoice is issued through main's own code, penny-exact.
async function q74bChecked() {
  const ready = await q74ReadyToLock();
  const { app, draftJob, account } = ready;
  const locked = await app.closeOut.command(draftJob, q74LockCommand(account));
  await app.closeOut.command(draftJob, { version: "final-check-run.request.v1" });
  let view;
  for (let tries = 0; tries < 90; tries += 1) {
    view = await app.closeOut.read(draftJob);
    if (view.checkStatus === "completed" || view.checkStatus === "failed") break;
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  return { ...ready, locked, view };
}

test("Q74 B2 done when: Final Check completes on a V2 job, and the final invoice is held until each firm has its own number run", async () => {
  const { app, draftJob, account, view } = await q74bChecked();
  assert.equal(view.checkStatus, "completed");
  // Q150 lifts this: main's lock-bound issue numbers from one run per tenant, and every V2 firm shares the practice
  // tenant. Until then a final or supplementary issue is refused on the command and the route, and nothing is written.
  const before = { effects: await effectCounts(), money: await k5bMoney(draftJob),
    sequence: (await admin.query("SELECT coalesce(sum(next_number), 0)::text AS n FROM app.customer_invoice_sequence")).rows[0].n };
  const builder = await signIn("builder");
  for (const invoiceKind of ["final", "supplementary"]) {
    const issue = { version: "lock-bound-invoice.issue.v1", commandId: randomUUID(), finalAccountRevisionId: account.id,
      expectedSourceHash: account.sourceHash, invoiceKind, recipient: "fictional@example.invalid",
      issuedOn: new Date().toISOString().slice(0, 10) };
    await assert.rejects(app.closeOut.command(draftJob, issue), { code: "V2_INVOICE_NUMBERING_PENDING" }, invoiceKind);
    const refused = await request(`/api/jobs/${draftJob}/close-out/account`, { cookies: builder.cookies, csrf: builder.csrfToken,
      body: { ...issue, commandId: randomUUID() } });
    assert.deepEqual(await json(refused, 400), { code: "V2_INVOICE_NUMBERING_PENDING" }, `${invoiceKind}: the route refuses`);
  }
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.customer_invoice WHERE job_id = $1", [draftJob])).rows[0].n, 0);
  assert.deepEqual({ effects: await effectCounts(), money: await k5bMoney(draftJob),
    sequence: (await admin.query("SELECT coalesce(sum(next_number), 0)::text AS n FROM app.customer_invoice_sequence")).rows[0].n }, before,
  "nothing written, and no invoice number taken");
});

// One runtime transaction holding main's observation scope the way app.lp11_bind_observation_read leaves it (this
// transaction's id, this session's user, one job and its practice digest). The scope row is written by the test's
// administrator because main issues it only through the shadow worker's single-use permit.
async function q74bUnderScope(scope, read) {
  const client = await runtime.connect();
  let xid;
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_TENANT_ID]);
    const { rows: [held] } = await client.query("SELECT pg_current_xact_id()::text AS xid, session_user::text AS reader");
    xid = held.xid;
    if (scope) {
      await admin.query(`INSERT INTO control_plane.lp11_observation_scope (transaction_id, tenant_id, job_id, practice_digest, reader, expires_at)
        VALUES ($1::xid8, $2, $3, $4, $5, clock_timestamp() + $6::interval)`,
        [xid, DEMO_TENANT_ID, scope.job, scope.digest, held.reader, scope.expires ?? "1 minute"]);
    }
    return await read(client, xid);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    if (xid) await admin.query("DELETE FROM control_plane.lp11_observation_scope WHERE transaction_id = $1::xid8", [xid]);
  }
}
const q74bVisible = async (client, ids) =>
  (await client.query("SELECT id FROM app.job WHERE id = ANY($1::uuid[]) ORDER BY id", [ids])).rows.map(row => row.id);

test("Q74 B2: an observation scope shows the worker only its own job, in its own transaction, while the namespace is live; it writes nothing", async () => {
  const { draftJob: jobX } = await q74ReadyToLock();
  const { draftJob: jobY } = await k5bSchedule(q74Triggers);
  const { rows: [{ digest: own }] } = await admin.query("SELECT practice_session_digest AS digest FROM app.job WHERE id = $1", [jobX]);
  await signIn("second-builder");
  const { rows: [firmB] } = await admin.query(
    "SELECT owner_digest AS digest FROM control_plane.identity_practice_namespace WHERE owner_digest <> $1 LIMIT 1", [own]);
  assert.ok(firmB, "a second firm's namespace exists");
  // Firm B's job: a bare copy of job X's row under firm B's namespace. The administrator writes it with triggers off
  // (it is a fixture row only, removed below); nothing here reads money.
  const jobB = randomUUID();
  const asFixture = async (sql, params) => {
    await admin.query("BEGIN");
    try {
      await admin.query("SET LOCAL session_replication_role = replica");
      await admin.query(sql, params);
      await admin.query("COMMIT");
    } catch (error) { await admin.query("ROLLBACK"); throw error; }
  };
  await asFixture(`INSERT INTO app.job SELECT * FROM jsonb_populate_record(NULL::app.job,
    (SELECT to_jsonb(j) || jsonb_build_object('id', $2::uuid, 'practice_session_digest', $3::text) FROM app.job j WHERE j.id = $1))`,
    [jobX, jobB, firmB.digest]);
  const all = [jobX, jobY, jobB].sort();
  const evidence = async client => (await client.query("SELECT count(*)::int AS n FROM app.evidence_object WHERE job_id = $1", [jobX])).rows[0].n;

  // No scope: the runtime without a firm binding sees none of the three practice jobs.
  assert.deepEqual(await q74bUnderScope(null, client => q74bVisible(client, all)), [], "no scope");
  // Job X's scope: job X and its evidence, and nothing of firm A's other job or firm B's.
  assert.deepEqual(await q74bUnderScope({ job: jobX, digest: own }, async client => {
    assert.ok(await evidence(client) > 0, "job X's evidence is readable under its scope");
    // A second session of the same login, in its own transaction, can't ride this scope.
    const other = await runtime.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_TENANT_ID]);
      await other.query("SELECT pg_current_xact_id()");
      assert.deepEqual(await q74bVisible(other, all), [], "another session");
      assert.equal(await evidence(other), 0, "another session's evidence");
    } finally { await other.query("ROLLBACK"); other.release(); }
    return q74bVisible(client, all);
  }), [jobX], "job X's scope");
  // A scope for job Y, or for firm B's job, never shows job X; a scope naming job X under firm B's digest shows nothing.
  assert.deepEqual(await q74bUnderScope({ job: jobY, digest: own }, client => q74bVisible(client, [jobX, jobB])), [], "job Y's scope");
  assert.deepEqual(await q74bUnderScope({ job: jobB, digest: firmB.digest }, async client => {
    assert.equal(await evidence(client), 0, "firm B's scope reads no firm A evidence");
    return q74bVisible(client, [jobX, jobY]);
  }), [], "firm B's scope");
  assert.deepEqual(await q74bUnderScope({ job: jobX, digest: firmB.digest }, client => q74bVisible(client, all)), [], "job X under firm B's digest");
  assert.deepEqual(await q74bUnderScope({ job: jobX, digest: own, expires: "-1 second" }, client => q74bVisible(client, all)), [], "an expired scope");

  // Nothing can be written or locked under a scope: UPDATE, DELETE and SELECT FOR UPDATE each touch no row or are
  // refused, inside one savepoint each, and job X is unchanged (DELETE is judged by USING alone, so it is the real test).
  const before = (await admin.query("SELECT to_jsonb(j) AS row FROM app.job j WHERE id = $1", [jobX])).rows[0].row;
  await q74bUnderScope({ job: jobX, digest: own }, async client => {
    assert.deepEqual(await q74bVisible(client, [jobX]), [jobX], "the scope reads job X");
    for (const [label, sql] of [["update", "UPDATE app.job SET status = status WHERE id = $1"], ["delete", "DELETE FROM app.job WHERE id = $1"],
      ["lock", "SELECT id FROM app.job WHERE id = $1 FOR UPDATE"]]) {
      await client.query("SAVEPOINT q74b_write");
      const outcome = await client.query(sql, [jobX]).then(result => result.rowCount, error => error);
      await client.query("ROLLBACK TO SAVEPOINT q74b_write");
      assert.ok(outcome === 0 || outcome?.code === "42501", `${label} under the scope: ${outcome?.code ?? outcome}`);
    }
  });
  assert.deepEqual((await admin.query("SELECT to_jsonb(j) AS row FROM app.job j WHERE id = $1", [jobX])).rows[0].row, before);

  // A scope never combines with a request binding: firm B's bound request holding job X's scope still can't see job X.
  const outsider = await signIn("second-builder");
  const { context: firmBContext } = await authenticatePracticeSession(runtime, outsider.sessionId);
  let boundXid;
  try {
    assert.deepEqual(await withTenant(runtime, firmBContext, async ({ $client: client }) => {
      const { rows: [held] } = await client.query("SELECT pg_current_xact_id()::text AS xid, session_user::text AS reader");
      boundXid = held.xid;
      await admin.query(`INSERT INTO control_plane.lp11_observation_scope (transaction_id, tenant_id, job_id, practice_digest, reader, expires_at)
        VALUES ($1::xid8, $2, $3, $4, $5, clock_timestamp() + interval '1 minute')`, [held.xid, DEMO_TENANT_ID, jobX, own, held.reader]);
      return q74bVisible(client, [jobX, jobY]);
    }), [], "firm B's binding with job X's scope");
  } finally {
    if (boundXid) await admin.query("DELETE FROM control_plane.lp11_observation_scope WHERE transaction_id = $1::xid8", [boundXid]);
  }

  // A revoked or expired namespace (its owner session) shows nothing, even with job X's own scope.
  const { rows: [saved] } = await admin.query("SELECT revoked_at, expires_at FROM control_plane.practice_session WHERE token_digest = $1", [own]);
  try {
    await admin.query("UPDATE control_plane.practice_session SET expires_at = clock_timestamp() - interval '1 second' WHERE token_digest = $1", [own]);
    assert.deepEqual(await q74bUnderScope({ job: jobX, digest: own }, client => q74bVisible(client, all)), [], "an expired namespace");
    await admin.query("UPDATE control_plane.practice_session SET expires_at = $2, revoked_at = clock_timestamp() WHERE token_digest = $1", [own, saved.expires_at]);
    assert.deepEqual(await q74bUnderScope({ job: jobX, digest: own }, client => q74bVisible(client, all)), [], "a revoked namespace");
  } finally {
    await admin.query("UPDATE control_plane.practice_session SET revoked_at = $2, expires_at = $3 WHERE token_digest = $1", [own, saved.revoked_at, saved.expires_at]);
    await asFixture("DELETE FROM app.job WHERE id = $1", [jobB]);
  }
  assert.deepEqual(await q74bUnderScope({ job: jobX, digest: own }, client => q74bVisible(client, all)), [jobX], "restored");
});

test("Q74 B2 catalog: only main's bind issues a scope, the check is a pinned runtime-only definer, and only app.job's USING widens", async () => {
  const table = "control_plane.lp11_observation_scope";
  for (const privilege of ["INSERT", "UPDATE", "DELETE"]) {
    assert.equal((await admin.query("SELECT has_table_privilege('jobguard_runtime', $1, $2) AS ok", [table, privilege])).rows[0].ok, false, privilege);
  }
  const { rows: issuers } = await admin.query(`SELECT p.oid::regprocedure::text AS fn FROM pg_proc p
    WHERE p.prosrc ~* '(insert\\s+into|update)\\s+control_plane\\.lp11_observation_scope' ORDER BY 1`);
  assert.deepEqual(issuers.map(row => row.fn), ["app.lp11_bind_observation_read(uuid,uuid,text)"]);
  const { rows: [fn] } = await admin.query(`SELECT p.provolatile AS volatility, p.prosecdef AS definer, p.proconfig AS config,
    pg_get_userbyid(p.proowner) AS owner, p.proacl::text AS acl, p.prosrc AS src
    FROM pg_proc p WHERE p.oid = 'app.v2_observation_job(uuid, uuid, text)'::regprocedure`);
  assert.deepEqual([fn.volatility, fn.definer, fn.config, fn.owner, fn.acl], ["s", true, ["search_path=pg_catalog, pg_temp"],
    "jobguard_migration", "{jobguard_migration=X/jobguard_migration,jobguard_runtime=X/jobguard_migration}"]);
  assert.match(fn.src, /current_database\(\)='jobguard_v2_local'/, "false off the V2 database");
  const { rows: policies } = await admin.query(`SELECT polrelid::regclass::text AS relation, polname AS policy,
    pg_get_expr(polqual, polrelid) ~ 'v2_observation_job' AS using_clause,
    coalesce(pg_get_expr(polwithcheck, polrelid), '') ~ 'v2_observation_job' AS check_clause
    FROM pg_policy WHERE pg_get_expr(polqual, polrelid) ~ 'v2_observation_job'
      OR coalesce(pg_get_expr(polwithcheck, polrelid), '') ~ 'v2_observation_job'`);
  assert.deepEqual(policies, [{ relation: "app.job", policy: "v2_practice_firm", using_clause: true, check_clause: false }]);
});

// Ported from #1111 (AUTH-2): a revoked or expired builder link refuses close-out on read, route and command, and
// nothing is written; restored, the same lock goes through.
test("Q74 a revoked or expired builder link is refused on the close-out route and command, with nothing written", async () => {
  const { draftJob, account } = await q74ReadyToLock();
  const builder = await signIn("builder");
  const path = `/api/jobs/${draftJob}/close-out/account`;
  const before = { effects: await effectCounts(), money: await k5bMoney(draftJob) };
  const digest = auth1Digest(builder.sessionId);
  for (const [column, broken] of [["revoked_at", () => new Date()], ["expires_at", () => new Date(Date.now() - 60_000)]]) {
    const { rows: [credential] } = await admin.query(`SELECT ${column} AS value FROM control_plane.practice_session WHERE token_digest = $1`, [digest]);
    const set = value => auth1Fixture(`UPDATE control_plane.practice_session SET ${column} = $2 WHERE token_digest = $1`, [digest, value]);
    await set(broken());
    try {
      assert.ok([401, 403].includes((await request(path, { cookies: builder.cookies })).status), `${column}: the read is refused`);
      assert.ok([401, 403].includes((await request(path, { cookies: builder.cookies, csrf: builder.csrfToken,
        body: q74LockCommand(account) })).status), `${column}: the lock is refused`);
      await assert.rejects(createWorkspaceApplication({ pool: runtime, sessionId: builder.sessionId }).closeOut.command(draftJob,
        q74LockCommand(account)), error => ["UNAUTHENTICATED", "FORBIDDEN"].includes(error.code), `${column}: the command is refused`);
      assert.deepEqual({ effects: await effectCounts(), money: await k5bMoney(draftJob) }, before, `${column}: nothing written`);
    } finally { await set(credential.value); }
  }
  assert.equal((await request(path, { cookies: builder.cookies, csrf: builder.csrfToken, body: q74LockCommand(account) })).status, 200,
    "restored, the lock goes through");
});

// 2223: main's terms acceptance event names only the tenant; it is read by the firm whose acceptance wrote it.
test("Q74 terms event: the Final Check terms event is read by the firm that accepted and by no other", async () => {
  await q74ReadyToLock();
  const firms = await Promise.all(["builder", "second-builder"].map(async localPart => {
    const { context } = await authenticatePracticeSession(runtime, (await signIn(localPart)).sessionId);
    return withTenant(runtime, context, async db => ({ key: (await db.$client.query("SELECT app.current_firm_profile_key() AS k")).rows[0].k,
      events: (await db.$client.query("SELECT id::text FROM app.audit_event WHERE event_type = 'final_check.terms_accepted' ORDER BY id")).rows
        .map(row => row.id) }));
  }));
  const owned = async key => (await admin.query(`SELECT e.id::text FROM app.audit_event e JOIN app.final_check_terms_acceptance x
      ON x.tenant_id = e.tenant_id AND x.audit_event_id = e.id
    WHERE e.tenant_id = $1 AND e.event_type = 'final_check.terms_accepted' AND 'practice:' || x.practice_session_digest = $2 ORDER BY e.id`,
  [DEMO_TENANT_ID, key])).rows.map(row => row.id);
  const [own, other] = firms;
  assert.ok(own.key !== other.key);
  assert.ok((await owned(own.key)).length > 0, "firm A accepted the terms");
  assert.deepEqual(own.events, await owned(own.key));
  assert.deepEqual(other.events, await owned(other.key));
  assert.deepEqual(other.events.filter(id => own.events.includes(id)), []);
  // 2223 is a no-op outside the V2 database and safe to run twice.
  const sql = readFileSync(new URL("../../packages/db/migrations/2223_v2_terms_event_firm.sql", import.meta.url), "utf8");
  await admin.query(sql);
  await admin.query(sql);
  const { rows: [fn] } = await admin.query(`SELECT p.prosecdef, p.proowner::regrole::text AS owner,
      has_function_privilege('jobguard_runtime', p.oid, 'EXECUTE') AS runtime FROM pg_proc p
    WHERE p.oid = 'app.v2_audit_event_record_firm(uuid, uuid)'::regprocedure`);
  assert.deepEqual(fn, { prosecdef: true, owner: "jobguard_migration", runtime: false });
});

// V2-DF-11 (Q142, no migration): the accounts CSV export. Each firm's builder downloads only their own firm's issued
// invoices, recorded payments (and reversals) and confirmed supplier bills, for the dates asked, formula-safe.
async function df11Money(job, { invoiceDay, paidDay, billDay, creditDay, hostile }) {
  const client = await admin.connect();
  const ids = { invoice: randomUUID(), payment: randomUUID(), reversal: randomUUID(), bill: randomUUID(), held: randomUUID(),
    unconfirmed: randomUUID(), replaced: randomUUID(), credit: randomUUID() };
  const number = `DF11-${ids.invoice.slice(0, 8)}`, creditNumber = `DF11C-${ids.credit.slice(0, 8)}`;
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_TENANT_ID]);
    const { rows: [{ authorization_id: authorization }] } = await client.query(
      "SELECT authorization_id FROM app.quote_send WHERE tenant_id = $1 AND job_id = $2 LIMIT 1", [DEMO_TENANT_ID, job]);
    const { rows: [{ id: documentId }] } = await client.query(
      "SELECT id FROM app.quote_document_version WHERE tenant_id = $1 AND job_id = $2 LIMIT 1", [DEMO_TENANT_ID, job]);
    const [draft, revision, sourceHash] = [randomUUID(), randomUUID(), createHash("sha256").update(ids.invoice).digest("hex")];
    await client.query("INSERT INTO app.final_account_draft(id,tenant_id,job_id) VALUES($1,$2,$3)", [draft, DEMO_TENANT_ID, job]);
    await client.query(`INSERT INTO app.final_account_revision(id,tenant_id,job_id,final_account_draft_id,revision,source_hash,
      baseline_quote_version_id,currency,tax_policy_version,net_pence,tax_pence,total_pence,issue_blocked,findings)
      VALUES($1,$2,$3,$4,1,$5,$6,'GBP','candidate_m1_standard_v1',100000,20000,120000,false,'[]')`,
    [revision, DEMO_TENANT_ID, job, draft, sourceHash, documentId]);
    await client.query(`INSERT INTO app.customer_invoice(id,tenant_id,job_id,final_account_revision_id,authorization_id,invoice_number,
      issued_on,issuer_details,tax_policy_version,currency,net_pence,tax_pence,total_pence,source_hash,pdf_sha256,pdf_bytes,synthetic,watermark)
      VALUES($1,$2,$3,$4,$5,$6,$7,'{}','candidate_m1_standard_v1','GBP',100000,20000,120000,$8,$8,$9,true,'SYNTHETIC - NOT A REAL INVOICE')`,
    [ids.invoice, DEMO_TENANT_ID, job, revision, authorization, number, invoiceDay, sourceHash, Buffer.from("synthetic fixture")]);
    await client.query(`INSERT INTO app.customer_payment(id,tenant_id,job_id,invoice_id,authorization_id,paid_on,amount_pence,currency,
      method,reference,builder_attested,provenance) VALUES($1,$2,$3,$4,$5,$6,50005,'GBP','bank_transfer',$7,true,'manual_builder_attestation')`,
    [ids.payment, DEMO_TENANT_ID, job, ids.invoice, authorization, paidDay, hostile]);
    await client.query(`INSERT INTO app.customer_payment_reversal(id,tenant_id,job_id,payment_id,authorization_id,reason)
      VALUES($1,$2,$3,$4,$5,'Fictional bounced transfer')`, [ids.reversal, DEMO_TENANT_ID, job, ids.payment, authorization]);
    // A confirmed bill, a held bill and an unconfirmed bill: only the first is in the accounts. Set-up only, as the Q89
    // supplier fixture does: the admin login can't pass the site-work guard's practice-session check, so triggers are off.
    await client.query("SET LOCAL session_replication_role = replica");
    // A part credit against the invoice, as the practice credit-note routine stores it: negative net and VAT.
    await client.query(`INSERT INTO app.customer_credit_note(id,tenant_id,job_id,invoice_id,authorization_id,credit_number,amount_pence,
      currency,reason,net_pence,tax_pence,total_pence,tax_policy_version,created_at) VALUES($1,$2,$3,$4,$5,$6,30000,'GBP',
      'Fictional part credit',-25000,-5000,-30000,'candidate_m1_standard_v1',$7::date + time '12:00')`,
    [ids.credit, DEMO_TENANT_ID, job, ids.invoice, authorization, creditNumber, creditDay]);
    // And a bill the builder replaced with the confirmed one (things to check): only the replacement is a cost.
    const revisions = {};
    for (const [id, status, confirmed] of [[ids.bill, "ready", true], [ids.held, "held", true], [ids.unconfirmed, "ready", false],
      [ids.replaced, "ready", true]]) {
      const hash = createHash("sha256").update(id).digest("hex");
      await client.query(`INSERT INTO app.supplier_document(id,tenant_id,job_id,supplier_context,document_type,document_number,content_hash,
        status,hold_reason,created_at) VALUES($1,$2,$3,$4,'invoice',$5,$6,$7,$8,$9::date + time '12:00')`,
      [id, DEMO_TENANT_ID, job, hostile, `B-${id.slice(0, 6)}`, hash, status, status === "held" ? "Fictional hold" : null, billDay]);
      if (!confirmed) continue;
      const [version, proposal] = [randomUUID(), randomUUID()];
      await client.query(`INSERT INTO app.supplier_document_version(id,tenant_id,job_id,document_id,version,media_type,byte_length,
        content_hash,page_count) VALUES($1,$2,$3,$4,1,'text/plain',10,$5,1)`, [version, DEMO_TENANT_ID, job, id, hash]);
      await client.query(`INSERT INTO app.supplier_fact_proposal(id,tenant_id,job_id,document_id,document_version_id,revision,parser_version,
        source_hash,document_type,quantity_decimal,unit_price_pence,net_pence,source_page,span_start,span_end,source_region,issues)
        VALUES($1,$2,$3,$4,$5,1,'fixture.v1',$6,'invoice',1,4599,4599,1,0,1,'line 1','[]')`, [proposal, DEMO_TENANT_ID, job, id, version, hash]);
      revisions[id] = randomUUID();
      await client.query(`INSERT INTO app.supplier_fact_revision(id,tenant_id,job_id,document_id,proposal_id,command_id,revision,actor_ref,
        document_type,quantity_decimal,unit_price_pence,net_pence,origin,payload_hash) VALUES($1,$2,$3,$4,$5,$6,1,'system:df11-fixture',
        'invoice',1,4599,4599,'source',$7)`, [revisions[id], DEMO_TENANT_ID, job, id, proposal, randomUUID(), hash]);
    }
    await client.query(`INSERT INTO app.supplier_bill_supersession(id,tenant_id,job_id,command_id,revision,original_fact_revision_id,
      replacement_fact_revision_id,confirmed_reduction_pence,actor_ref,subject_ref,payload_hash,audit_event_id)
      VALUES($1,$2,$3,$4,1,$5,$6,0,'system:df11-fixture',$7,$8,$9)`, [randomUUID(), DEMO_TENANT_ID, job, randomUUID(),
      revisions[ids.replaced], revisions[ids.bill], ids.replaced, "b".repeat(64), randomUUID()]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  return { ...ids, number, creditNumber, reversalDay: (await admin.query(
    "SELECT to_char((created_at AT TIME ZONE 'Europe/London')::date, 'YYYY-MM-DD') AS day FROM app.customer_payment_reversal WHERE id = $1",
    [ids.reversal])).rows[0].day };
}

test("V2-DF-11 accounts export: each builder downloads only their own firm's money, for the dates asked, formula-safe", async () => {
  const hostile = "=HYPERLINK(\"http://df11.invalid\")";
  // Live jobs: the money and supplier rows' own guards refuse a job that hasn't started.
  const live = async localPart => ({ draftJob: (await pxLiveJob(undefined, undefined, localPart)).jobId, ...await signIn(localPart) });
  const firmA = await live("builder");
  const firmB = await live("second-builder");
  const a = await df11Money(firmA.draftJob, { invoiceDay: "2026-11-03", paidDay: "2026-11-09", billDay: "2026-11-04",
    creditDay: "2026-11-20", hostile });
  const b = await df11Money(firmB.draftJob, { invoiceDay: "2026-11-05", paidDay: "2026-11-10", billDay: "2026-11-06", creditDay: "2026-11-21",
    hostile: "Fictional B" });
  const download = async (cookies, kind, format, from = "2026-11-01", to = "2026-11-30") => {
    const response = await request(`/api/v2-backend/accounts/export?${new URLSearchParams({ kind, format, from, to })}`, { cookies });
    const leftOut = response.headers.get("x-left-out");
    return { status: response.status, type: response.headers.get("content-type"), disposition: response.headers.get("content-disposition"),
      leftOut: leftOut === null ? null : JSON.parse(decodeURIComponent(leftOut)), text: await response.text() };
  };
  const writes = async () => (await admin.query(`SELECT (SELECT count(*)::int FROM app.audit_event) AS audit,
    (SELECT count(*)::int FROM app.command_receipt) AS receipts, (SELECT count(*)::int FROM app.action_outbox) AS outbox`)).rows[0];
  const before = await writes();

  const invoices = await download(firmA.cookies, "invoices", "xero");
  assert.equal(invoices.status, 200, invoices.text);
  assert.equal(invoices.type, "text/csv; charset=utf-8");
  assert.equal(invoices.disposition, 'attachment; filename="jobguard-invoices-xero-2026-11-01-to-2026-11-30.csv"');
  assert.ok(invoices.text.includes(`"${a.number}"`), "firm A's own invoice is in its file");
  assert.ok(invoices.text.includes('"03/11/2026"') && invoices.text.includes('"1000.00"') && invoices.text.includes('"200.00"'));
  assert.ok(!invoices.text.includes(b.number), "firm B's invoice is never in firm A's file");
  // The part credit is its own negative row in the Xero file, so sales and VAT aren't overstated.
  const creditLine = invoices.text.split("\r\n").find(line => line.includes(`"${a.creditNumber}"`));
  assert.ok(creditLine?.includes('"20/11/2026"') && creditLine.includes('"-250.00"') && creditLine.includes('"-50.00"'), creditLine);
  assert.ok(!invoices.text.includes(b.creditNumber));
  const theirs = await download(firmB.cookies, "invoices", "quickbooks");
  assert.ok(theirs.text.includes(`"${b.number}"`) && !theirs.text.includes(a.number), "and the other way round");
  // QuickBooks can't import credits from a file: its file leaves the credit out and names it, for entering by hand.
  assert.ok(!theirs.text.includes(b.creditNumber));
  assert.deepEqual(theirs.leftOut, [{ kind: "credit_note", number: b.creditNumber, date: "2026-11-21", netPence: "-25000" }]);
  assert.deepEqual(invoices.leftOut, []);

  const payments = await download(firmA.cookies, "payments", "xero", "2026-11-01", a.reversalDay > "2026-11-30" ? a.reversalDay : "2026-11-30");
  assert.equal(payments.status, 200, payments.text);
  const paymentLines = payments.text.split("\r\n").filter(line => line.includes(a.number));
  assert.deepEqual(paymentLines.map(line => line.split(",")[1]), ['"500.05"', '"-500.05"'], "the payment and its reversal");
  // The typed reference sits inside the description (so it doesn't start a cell) and no cell starts as a formula.
  assert.ok(payments.text.includes('(Bank transfer: =HYPERLINK(""http://df11.invalid""))'));
  const formulaCell = /(?:^|,)"(?:[=+@\t\r]|-(?!\d+\.\d\d"))/mu;
  for (const file of [invoices, theirs, payments]) assert.doesNotMatch(file.text, formulaCell);
  assert.ok(!payments.text.includes(b.number));

  const bills = await download(firmA.cookies, "bills", "xero");
  const billLines = bills.text.split("\r\n").filter(line => line.includes("B-"));
  assert.deepEqual(billLines.map(line => line.split('","')[1]), [`B-${a.bill.slice(0, 6)}`],
    "only the confirmed, ready bill: not the held, the unconfirmed or the replaced one");
  assert.ok(billLines[0].startsWith(`"'=HYPERLINK(""http://df11.invalid"")"`), "the supplier name can't run as a formula");
  assert.ok(billLines[0].includes('"45.99"'));
  assert.doesNotMatch(bills.text, formulaCell);
  assert.ok(!bills.text.includes(b.bill.slice(0, 6)), "firm B's bill is never in firm A's file");

  // The dates asked are the dates given: a range that ends before the invoice leaves it out.
  const early = await download(firmA.cookies, "invoices", "xero", "2026-11-01", "2026-11-02");
  assert.ok(!early.text.includes(a.number));
  // Refusals come back as JSON with a code, never as a file.
  for (const [from, to] of [["2026-11-30", "2026-11-01"], ["2025-01-01", "2026-11-30"], ["2026-02-30", "2026-03-01"]]) {
    const refused = await download(firmA.cookies, "invoices", "xero", from, to);
    assert.equal(refused.status, 400);
    assert.equal(refused.disposition, null);
    assert.deepEqual(JSON.parse(refused.text), { code: "ACCOUNTS_EXPORT_INVALID" });
  }
  const signedOut = await download(undefined, "invoices", "xero");
  assert.equal(signedOut.status, 401);
  assert.deepEqual(JSON.parse(signedOut.text), { code: "UNAUTHENTICATED" });
  // A session that is not the bound firm's linked builder reads nothing, even inside the firm's own tenant context.
  const { context } = await authenticatePracticeSession(runtime, firmA.sessionId);
  await assert.rejects(new AccountsExportRepository(runtime).rows(context, randomUUID(),
    { version: "accounts-export-query.v1", kind: "invoices", format: "xero", from: "2026-11-01", to: "2026-11-30" }),
  { code: "ACCOUNTS_EXPORT_BUILDER_REQUIRED" });
  assert.deepEqual(await writes(), before, "an export writes, queues and sends nothing");
});

// Q104A (Ben's step 3, January): one V2 practice job from typed quote towards Paid, through the API and repository
// routes: typed quote, saved revision, the customer accepts the exact version by link (Q99), work plan, live, and the
// K5B-1 deposit draft. Every figure is checked to the penny; the second firm sees and writes nothing; nothing leaves
// the local catcher. Issue and Paid are not reachable on V2 yet (named blockers on the PR): issuing a stage draft is
// K5B-2, which waits on the VAT and numbering choices, and main's final-account assembly is refused on a V2 practice
// session (REQUEST_BINDING_REFUSED), which is the G6 close-out piece. When those land, this test carries on from here.
test("Q104A quote to paid: typed quote, customer accepts by link, plan, live and deposit draft, penny-exact, firm B sees nothing, catcher only", async () => {
  // Every outbox row that exists before the journey, by key (a created_at cut-off through a JS Date loses microseconds).
  const outboxKey = "tenant_id::text || ':' || id::text";
  const outboxBefore = new Set((await admin.query(`SELECT ${outboxKey} AS k FROM app.action_outbox`)).rows.map(row => row.k));
  // 1-2. A typed quote of four lines at £95.00, saved as a revision: £380.00 net, £76.00 VAT, £456.00.
  const plan = await draftForPlan();
  const job = plan.draftJob;
  const { sessionId, cookies, csrfToken } = await signIn("builder");
  const app = createWorkspaceApplication({ pool: runtime, sessionId });
  const parties = await app.parties.view({ sessionId }, job);
  await app.parties.command({ sessionId }, job, {
    version: "job-parties-command.v1", action: "save_form", commandId: randomUUID(),
    expectedJobRevision: parties.jobRevision, expectedBindingId: null, customer: q99Customer, customerRef: null,
    site: { version: "site.v1", addressLines: ["12 Make-Believe Row"], town: "Sampleford", postcode: "ZY1 0AA" },
    savedSiteRevisionId: null, reuseSiteId: null, expectedReuseRevisionId: null, confirmSamePlace: false,
    payingPartyRevisionId: null, expectedPayerRevisionId: null, correct: false,
  });
  const saved = (await app.quote.get(job)).revisions.at(-1);
  assert.deepEqual(saved.lines.map(line => [Number(line.quantity), line.unitRatePence]), Array(4).fill([1, 9500]));
  assert.deepEqual([saved.netPence, saved.taxPence, saved.totalPence], [38000, 7600, 45600], "the saved revision to the penny");
  const { view: preview } = await app.quote.preview(job, { version: "quote-preview-command.v1", recipient: q99Customer.email });
  await app.quote.issue(job, { version: "quote-send-command.v1", commandId: randomUUID(), documentId: preview.documentId,
    contentHash: preview.contentHash, recipient: q99Customer.email });
  const delivered = await json(await request(`/api/jobs/${job}/quotes/delivery/execute`, { cookies,
    body: { version: "quote-execute-command.v1", documentId: preview.documentId, mode: "success" } }));
  assert.equal(delivered.status, "simulated_delivery");

  // 3. The customer signs in by link, reads that exact version and accepts it: authenticated, not the builder's word.
  const { rows: [{ customer_id: customerId, tenant_id: tenantId }] } = await admin.query(`SELECT b.customer_id, b.tenant_id
    FROM app.job_party_current pc JOIN app.job_party_binding b ON (b.tenant_id, b.job_id, b.id) = (pc.tenant_id, pc.job_id, pc.binding_id)
    WHERE pc.job_id = $1`, [job]);
  const issued = await json(await q99Issue({ job, tenantId, customerId, documentId: preview.documentId, cookies }));
  const customer = await q99SignIn(q99Credential(issued.path));
  assert.equal(customer.status, 200);
  const shown = await json(await q99Read(customer.cookie, job));
  assert.deepEqual([shown.quote.hash, shown.quote.revision], [preview.contentHash, 1]);
  const accepted = await json(await q99Accept(customer.cookie, shown));
  assert.deepEqual([accepted.method, accepted.target.hash, accepted.target.revision], ["customer_authenticated", preview.contentHash, 1]);
  const acceptance = await json(await request(`/api/jobs/${job}/quotes/acceptance`, { cookies }));
  assert.equal(acceptance.jobStatus, "accepted");
  assert.equal(acceptance.activeAcceptance.documentHash, preview.contentHash);
  assert.deepEqual([acceptance.currentDocument.netPence, acceptance.currentDocument.totalPence,
    acceptance.activeAcceptance.netPence, acceptance.activeAcceptance.totalPence],
  [38000, 45600, 38000, 45600], "the accepted quote to the penny");

  // 4. The work plan is the accepted revision's: one task per accepted line.
  const workPlan = await plan.read();
  assert.equal(workPlan.quoteRevisionId, saved.id, "the plan is the accepted revision's");
  assert.equal(workPlan.scopeItems.length, 4);
  // Live, through the practice switch (no charge).
  await json(await request(`/api/jobs/${job}/quotes/activation`, { cookies, csrf: csrfToken, body: switchLive() }));
  assert.equal((await admin.query("SELECT status FROM app.job WHERE id = $1", [job])).rows[0].status, "live");

  // 5. A 30/40/30 schedule with the deposit due on acceptance: £114.00 + £152.00 + £114.00 = the quote's £380.00 net.
  const empty = await app.paymentSchedule.read(job);
  await app.paymentSchedule.set(job, k5Command(empty, [{ kind: "acceptance" }, { kind: "date", date: "2099-01-01" }, { kind: "date", date: "2099-02-01" }]));
  const schedule = await app.paymentSchedule.read(job);
  const stages = schedule.schedule.stages.map(stage => k5Pence(stage.amount));
  assert.deepEqual(stages, [11400n, 15200n, 11400n]);
  assert.equal(stages.reduce((sum, pence) => sum + pence, 0n), BigInt(acceptance.currentDocument.netPence));
  await assertScheduleAddsUp(schedule);
  const [frozen] = await k5bFrozen(job, 0);
  const draft = await json(await request(`/api/jobs/${job}/payment-schedule`, { cookies, csrf: csrfToken, body: await k5bDraft(job, 0) }));
  assert.deepEqual([draft.draftNo, k5Pence(draft.amount), BigInt(frozen.amount), draft.basis, draft.label],
    [1, 11400n, 11400n, "net", "Draft · not an invoice · not sent"]);
  assert.equal((await app.paymentSchedule.read(job)).schedule.stages[0].drafts[0].amount, "114.00", "the screen shows the drafted figure");
  // A draft is not an invoice: no invoice, payment, journal or lock exists for the job.
  const money = await k5bMoney(job);
  assert.deepEqual([money.invoices, money.locks, money.invoice_events], [0, 0, 0]);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.customer_payment WHERE job_id = $1", [job])).rows[0].n, 0);

  // The second firm can't read or write any of it.
  const other = await signIn("second-builder");
  for (const path of ["quotes/acceptance", "payment-schedule", "work-state"]) {
    assert.ok([403, 404].includes((await request(`/api/jobs/${job}/${path}`, { cookies: other.cookies })).status), path);
  }
  assert.ok([403, 404].includes((await request(`/api/jobs/${job}/payment-schedule`, { cookies: other.cookies, csrf: other.csrfToken,
    body: await k5bDraft(job, 0) })).status));
  const secondFirm = await authenticatePracticeSession(runtime, other.sessionId);
  await withTenant(runtime, secondFirm.context, async db => {
    for (const table of ["job", "v2_payment_schedule", "v2_payment_stage_due", "v2_stage_invoice_draft"]) {
      const column = table === "job" ? "id" : "job_id";
      assert.equal((await db.$client.query(`SELECT 1 FROM app.${table} WHERE ${column} = $1`, [job])).rowCount, 0, `${table} hidden from firm B`);
    }
  });
  assert.equal((await app.paymentSchedule.read(job)).schedule.stages[0].drafts.length, 1, "firm B's attempt wrote nothing");

  // Catcher only: everything this journey queued went to a fake adapter at a .invalid address, and none of it charged.
  await settleQueue();
  const sent = (await admin.query(`SELECT ${outboxKey} AS k, adapter, action_type, provider_effect_key, recipient, amount_pence
    FROM app.action_outbox`)).rows.filter(row => !outboxBefore.has(row.k));
  // Exactly two outbound actions: this quote's send and the customer's sign-in link, both to the customer.
  const queued = sent.map(row => [row.adapter, row.action_type, row.provider_effect_key, row.recipient])
    .sort((x, y) => x[1].localeCompare(y[1]));
  assert.equal(queued.length, 2, "the quote and the customer's link were queued, and nothing else");
  assert.match(queued[0][2], /^customer-signin:[0-9a-f-]{36}$/u);
  assert.deepEqual(queued, [
    ["fake_email", "customer_portal.signin.send", queued[0][2], q99Customer.email],
    ["fake_quote_delivery", "quote.send", `quote:${preview.documentId}:${preview.contentHash}`, JSON.stringify([q99Customer.email])],
  ], "exactly this quote's send and this customer's link");
  for (const row of sent) {
    assert.match(row.adapter, /^fake_/u, `${row.adapter} is a local fake`);
    assert.match(row.recipient, /@[a-z0-9.-]+\.invalid"?\]?$/u);
    assert.equal(row.amount_pence, null);
  }
});

// Q98 V2-FL-CATALOG, folded into #1110: last, so every flow above has left its rows in the practice tenant.
test("Q98 V2-FL-CATALOG: every relation runtime can read is job-locked, firm-ruled, or holds no practice job data", async () => {
  const jobBound = new Set((await firmLockCatalog(admin)).map(row => row.relation));
  const readable = await runtimeReadable(admin);
  const classes = practiceCatalogClasses();
  const practiceRows = async relation => (await admin.query(`SELECT count(*)::int AS n FROM ${relation} WHERE tenant_id = $1`, [DEMO_TENANT_ID])).rows[0].n;
  assert.deepEqual(await practiceCatalogProblems(readable, jobBound, classes, practiceRows), [], "the practice catalog");
  assert.deepEqual(await firmLockFailures(admin), [], "and the job-bound tables it leaves to the firm-lock guard");
  // 2106 hides a practice audit event unless it resolves to the caller's firm. Every subject type the code writes is
  // classed in the catalog; the firm-owned ones are the ones the policy resolves to a firm; no contractor-only type
  // appears in the practice tenant; and every event this run wrote there resolves (one that doesn't is hidden from its
  // own firm too, so its command needs a resolution).
  const subjects = auditSubjects();
  const classed = Object.values(subjects).flatMap(Object.keys);
  assert.deepEqual(codeAuditSubjects(fileURLToPath(new URL("../..", import.meta.url))).filter(type => !classed.includes(type)), [],
    "audit subject types the code writes that the catalog doesn't class");
  const { rows: [{ src }] } = await admin.query("SELECT prosrc AS src FROM pg_proc WHERE oid = 'app.v2_audit_event_firm(uuid, text, text)'::regprocedure");
  assert.deepEqual([...src.matchAll(/WHEN '([^']+)' THEN/gu)].map(m => m[1]).sort(), Object.keys(subjects.firm).sort(), "firm-owned subjects");
  const { rows: contractor } = await admin.query("SELECT DISTINCT subject_type FROM app.audit_event WHERE tenant_id = $1 AND subject_type = ANY ($2::text[])",
    [DEMO_TENANT_ID, Object.keys(subjects.contractor)]);
  assert.deepEqual(contractor, [], "contractor-only subjects in the practice tenant");
  assert.deepEqual(await unresolvedAuditEvents(admin, DEMO_TENANT_ID, "system:q89-fixture"), [], "practice audit events that resolve to no firm");
  // The check can fail: rates with no firm record, and decisions whose subject resolves to nothing.
  assert.ok((await unresolvedAuditEvents(admin, DEMO_TENANT_ID, "system:q89-fixture", async client => {
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("DELETE FROM app.v2_price_book_rate WHERE tenant_id = $1", [DEMO_TENANT_ID]);
  })).includes("price_book_rate v2.price_book.rate_recorded"), "a rate event with no rate");
  assert.ok((await unresolvedAuditEvents(admin, DEMO_TENANT_ID, "system:q89-fixture", async client => {
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE app.decision SET subject_type = 'probe', subject_ref = 'probe' WHERE tenant_id = $1", [DEMO_TENANT_ID]);
  })).includes("outbox_action outbox.succeeded"), "an outbox event whose decision resolves to nothing");
  // The check can fail: a relation it doesn't know, a firm rule taken away, and practice rows in an "empty" table.
  const revisions = readable.find(row => row.relation === "app.customer_revision");
  const probe = [...readable.filter(row => row.relation !== "app.customer_revision"), { ...revisions, restrictive: [] },
    { relation: "app.v2_unlisted_probe", kind: "r", invoker: false, restrictive: [], permissive: [] }];
  assert.deepEqual(await practiceCatalogProblems(probe, jobBound, classes, async relation => relation === "app.journal" ? 1 : practiceRows(relation)), [
    "app.journal: 1 practice rows", "app.customer_revision: no runtime read rule names the bound firm", "app.v2_unlisted_probe: unclassified"]);
});

// The FL slices run after Q98's end-of-run practice catalog (and before the SX signout, which stays last): their
// fixtures write contractor rows (clients, contracts, org units) into the shared practice tenant that no product flow
// writes, and Q96 copies every table.
for (const file of readdirSync(new URL("./firm-lock/", import.meta.url)).filter(name => /^FL-.*\.checks\.mjs$/u.test(name)).sort()) {
  (await import(`./firm-lock/${file}`)).register(firmLockHelpers);
}

// must stay the last test: it signs the cached builder out
// Later packets append GET routes to builderGetRoutes in test/refusals.mjs.
test("SX signed-out builder cannot reuse the old real or practice cookies", async t => {
  assert.ok(sxRoutes?.length >= 9, "all mandatory positive controls must have passed");
  await assertSignedOutBuilderRefuses({ request: sxRequest, signIn, routes: sxRoutes,
    record: (route, result) => t.diagnostic(`SX ${route.transport ?? "web"} ${route.path} c: ${result.status} ${result.code}`),
  });
});
