import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { createIdentityApplication } from "../../apps/api/dist/auth/index.js";
import { createWorkspaceApplication } from "../../apps/api/dist/workspace/index.js";
import { M1_QUOTE_POLICY } from "../../packages/core/dist/index.js";
import { CrewBriefRepository, DEMO_TENANT_ID, MaterialsEnquiryRepository, MeasurementRepository, WorkPlanRepository, authenticatePracticeSession, verifyAuditChain, withTenant, workPlanTemplates } from "../../packages/db/dist/index.js";
// V2-C3C
import { CrewContactRepository } from "../../packages/db/dist/index.js";
// V2-F8
import { SiteAttendanceRepository } from "../../packages/db/dist/index.js";
import { embeddedSystemId, storageData, verifyDatabaseTarget } from "./local-targets.mjs";
import { migrationUrl, validateSettings } from "./settings.mjs";

import { joineryTemplate } from "./fixtures/joinery-template.mjs";
// V2-PX
import { uploadPracticePhoto } from "./test/practice-photo.mjs";
// V2-FL
import { readdirSync } from "node:fs";
import { firmLockCatalog, firmLockFailures, lockProblems, pendingTables } from "./firm-lock/guard.mjs";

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

async function openSession(localPart) {
  const input = { email: localPart + "@jobguard-v2.invalid", purpose: "signin" };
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
  descriptions = ["Tile the kitchen", "Decorate the hall", "Fit a shelf", "Repair a rail"], localPart = "builder") {
  const { sessionId, realContext } = await signIn(localPart);
  const { capture, quote, workPlan } = createWorkspaceApplication({ pool: runtime, sessionId });
  const saved = await capture.create({
    contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: randomUUID(),
    fixtureId: "v2-c2-draft-editing",
    source: { kind: "text", text: ["JOB: Plan a fictional renovation",
      ...descriptions.map(description => `ITEM: ${description} | QTY: 1 | UNIT: item | RATE: £95.00`)].join("\n") },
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
  // Omitted and no-charge extras are not crew work either.
  await assert.rejects(previewBrief(sessionId, "joiner"), { code: "CREW_BRIEF_TRADE_NOT_FOUND" });
  assert.deepEqual((await previewBrief(sessionId, "tiler")).content.tasks.map(task => task.scopeItemId),
    flipped.tasks.filter(task => task.trade === "tiler").map(task => task.scopeItemId));
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.v2_crew_brief WHERE job_id = $1", [jobId])).rows[0].n, 0,
    "previews leave no brief behind");
  assert.deepEqual(await effectCounts(), beforeApproval, "omissions schedule, send, book, order and charge nothing");

  const state = await workState.get(jobId);
  const expectedRevision = (state.events.at(-1)?.sequence ?? 0) + state.links.length;
  const closed = await workState.command(jobId, { version: "job-work-state-command.v1", commandId: randomUUID(),
    expectedRevision, action: "close", reason: "cancelled_by_customer", note: "Fictional customer cancelled the work" });
  assert.equal(closed.events.at(-1).kind, "closed");
  assert.deepEqual(await workPlan.read(jobId, planQuery), flipped);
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

// V2-D4B · appended packet proofs. Uses the suite's cached builder and second-firm sessions.
import { CREW_BRIEF_CONTENT_VERSION, CrewBriefTranslationRepository, briefTextsForTranslation } from "../../packages/db/dist/index.js";

// D4 (#1139) takes the access window only as days and times; a counter keeps each rehearsal a new brief version.
let rehearsals = 0;
const rehearsalWindow = () => { const n = rehearsals++; return `Sundays 05:${String(n).padStart(2, "0")} to 06:00`; };
async function translationSetup() {
  const setup = await briefSetup();
  const [previous] = await setup.crewBriefs.read(jobId, { ...briefQuery, trade: "tiler" });
  const brief = await setup.crewBriefs.generate(jobId, setup.command("tiler", {
    expectedVersion: previous?.version ?? 0, accessWindow: rehearsalWindow(),
  }));
  const { crewBriefTranslations } = createWorkspaceApplication({ pool: runtime, sessionId: setup.owner.sessionId });
  const command = { version: "v2-crew-brief-translation-command.v1", commandId: randomUUID(),
    trade: brief.trade, expectedVersion: brief.version, lang: "pl" };
  const query = { version: "v2-crew-brief-translation-query.v1", trade: brief.trade,
    expectedVersion: brief.version, lang: "pl" };
  return { ...setup, brief, translations: crewBriefTranslations, translationCommand: command, translationQuery: query };
}
const translationEvents = async commandId => (await admin.query(`SELECT actor_ref, payload FROM app.audit_event
  WHERE event_type = 'v2.crew_brief.translated' AND subject_ref = $1 AND payload->'references'->>'commandId' = $2`,
[jobId, commandId])).rows;
const translationCount = async commandId => (await admin.query(`SELECT count(*)::int AS count
  FROM app.v2_crew_brief_translation WHERE job_id = $1 AND command_id = $2`, [jobId, commandId])).rows[0].count;

test("D4B translates and reloads offline, audits once, replays without writes and refuses changed commands and versions", async () => {
  const { owner, brief, crewBriefs, translations, translationCommand: command, translationQuery: query } = await translationSetup();
  await assert.rejects(translations.read(jobId, query), { code: "NOT_FOUND" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("Translation must never use the network"); };
  try {
    const [saved, replay] = await Promise.all([translations.translate(jobId, command), translations.translate(jobId, command)]);
    assert.deepEqual(saved, replay);
    assert.equal(saved.provider, "fake"); assert.equal(saved.briefVersion, brief.version);
    assert.equal(saved.actorMembershipId, owner.membershipId);
    assert.deepEqual(briefTextsForTranslation(saved.content), briefTextsForTranslation(brief.content).map(text => `[pl] ${text}`));
    assert.equal(saved.sourceTextHash, createHash("sha256").update(JSON.stringify(briefTextsForTranslation(brief.content))).digest("hex"));
    assert.deepEqual(saved.content.photos, brief.content.photos);
    assert.deepEqual(saved.content.tasks.map(task => [task.owner, task.scope.quantity, task.scope.unit, task.scopeItemId, task.taskKey]),
      brief.content.tasks.map(task => [task.owner, task.scope.quantity, task.scope.unit, task.scopeItemId, task.taskKey]));
    assert.equal(await translationCount(command.commandId), 1);
    const events = await translationEvents(command.commandId);
    assert.equal(events.length, 1); assert.equal(events[0].actor_ref, `membership:${owner.membershipId}`);
    assert.equal(events[0].payload.references.commandId, command.commandId);
    assert.equal(events[0].payload.references.briefVersion, String(brief.version));
    assert.equal("version" in events[0].payload.references, false);
    // The hex hashes can contain letter runs such as "fee", so check them by shape and the text regex on the rest.
    assert.match(events[0].payload.hashes.trade, /^[0-9a-f]{64}$/u);
    assert.equal(events[0].payload.hashes.sourceText, saved.sourceTextHash);
    assert.doesNotMatch(JSON.stringify({ ...events[0].payload, hashes: undefined }), /tiler|Translation rehearsal|owner|splashback|price|fee/iu);
    const reopened = createWorkspaceApplication({ pool: runtime, sessionId: owner.sessionId }).crewBriefTranslations;
    assert.deepEqual(await reopened.read(jobId, query), saved);
    assert.deepEqual(await reopened.translate(jobId, command), saved);
    assert.deepEqual(await translationEvents(command.commandId), events);
    assert.equal(await translationCount(command.commandId), 1);
    for (const patch of [{ lang: "ro" }, { expectedVersion: brief.version + 1 }, { trade: "decorator" }]) {
      await assert.rejects(translations.translate(jobId, { ...command, ...patch }), { code: "CREW_BRIEF_TRANSLATION_COMMAND_CONFLICT" });
    }
    await assert.rejects(translations.translate(jobId, { ...command, commandId: randomUUID() }), { code: "CREW_BRIEF_TRANSLATION_EXISTS_CONFLICT" });
    await assert.rejects(translations.translate(jobId, { ...command, lang: "xx" }), { code: "CREW_BRIEF_TRANSLATION_INVALID_COMMAND" });
    const [english] = await crewBriefs.read(jobId, { ...briefQuery, trade: brief.trade });
    assert.deepEqual(english.content, brief.content, "English remains the unchanged source of record");
    const next = await crewBriefs.generate(jobId, { version: "v2-crew-brief-command.v1", commandId: randomUUID(),
      trade: brief.trade, expectedVersion: brief.version, accessWindow: "Saturdays 09:00 to 12:00", photoIds: [] });
    await assert.rejects(translations.translate(jobId, { ...command, commandId: randomUUID(), lang: "ro" }),
      { code: "CREW_BRIEF_TRANSLATION_VERSION_CONFLICT" });
    assert.deepEqual(await translations.translate(jobId, command), saved, "old exact replay stays a no-op after a new brief");
    await assert.rejects(translations.read(jobId, { ...query, expectedVersion: next.version }), { code: "NOT_FOUND" });
    const updated = await translations.translate(jobId, { ...command, commandId: randomUUID(), expectedVersion: next.version });
    assert.notEqual(updated.sourceTextHash, saved.sourceTextHash);
    assert.equal(updated.content.accessWindow, "[pl] Saturdays 09:00 to 12:00");
  } finally { globalThis.fetch = originalFetch; }
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  await verifyTenantChain(context.tenantId);
});

// D4 (#1139): a brief made under older rules comes back with no content; its words must not be translated or shown.
test("D4B neither translates nor shows a brief made under older brief rules", async () => {
  const { brief, translations, translationCommand: command, translationQuery: query } = await translationSetup();
  const saved = await translations.translate(jobId, command);
  // A test administrator skips triggers to stand in for a brief and translation stored under the v2 contract.
  const older = async (table, column) => {
    await admin.query("BEGIN");
    try {
      await admin.query("SET LOCAL session_replication_role = replica");
      const { rowCount } = await admin.query(`UPDATE app.${table} SET ${column} = jsonb_set(${column}, '{version}', '"v2-crew-brief.v2"')
        WHERE (tenant_id, job_id, trade, expected_version) = ($1, $2, $3, $4)`, [DEMO_TENANT_ID, jobId, brief.trade, brief.version - 1]);
      assert.ok(rowCount >= 1);
      await admin.query("COMMIT");
    } catch (error) { await admin.query("ROLLBACK"); throw error; }
  };
  await older("v2_crew_brief_translation", "content");
  await assert.rejects(translations.read(jobId, query), { code: "NOT_FOUND" }, "a translation of older brief content is not shown");
  await assert.rejects(translations.translate(jobId, command), { code: "CREW_BRIEF_TRANSLATION_VERSION_CONFLICT" },
    "an exact replay does not hand back older brief content");
  await older("v2_crew_brief", "content");
  await assert.rejects(translations.translate(jobId, { ...command, commandId: randomUUID(), lang: "ro" }),
    { code: "CREW_BRIEF_TRANSLATION_VERSION_CONFLICT" }, "older brief content does not cross the translation port");
  assert.equal(saved.content.version, CREW_BRIEF_CONTENT_VERSION);
});

test("D4B rolls back the translation AND the appended event on a forced failure after audit", async () => {
  const { owner, translationCommand: command } = await translationSetup();
  const { context } = await authenticatePracticeSession(runtime, owner.sessionId);
  const failing = { async connect() {
    const client = await runtime.connect();
    const query = client.query.bind(client);
    client.query = async (sql, ...rest) => {
      const result = await query(sql, ...rest);
      if (typeof sql === "string" && sql.includes("app.append_audit(")) throw Object.assign(new Error("forced after audit"), { code: "FORCED" });
      return result;
    };
    const release = client.release.bind(client);
    client.release = (...args) => { client.query = query; return release(...args); };
    return client;
  } };
  await assert.rejects(new CrewBriefTranslationRepository(failing).translate(context, jobId, owner.sessionId, command), { code: "FORCED" });
  assert.equal(await translationCount(command.commandId), 0);
  assert.deepEqual(await translationEvents(command.commandId), []);
  await verifyTenantChain(context.tenantId);
});

test("D4B is immutable, fake-only, forced-RLS and invisible to the second firm for SELECT/INSERT/UPDATE/DELETE", async () => {
  const { owner, translations, translationCommand: command, translationQuery: readQuery } = await translationSetup();
  await translations.translate(jobId, command);
  const other = await signIn("second-builder");
  const outsider = createWorkspaceApplication({ pool: runtime, sessionId: other.sessionId }).crewBriefTranslations;
  await assert.rejects(outsider.read(jobId, readQuery), { code: "NOT_FOUND" });
  await assert.rejects(outsider.translate(jobId, command), { code: "NOT_FOUND" });
  const { context: ownerContext } = await authenticatePracticeSession(runtime, owner.sessionId);
  const { context: otherContext } = await authenticatePracticeSession(runtime, other.sessionId);
  const sql = (context, statement, params) => withTenant(runtime, context, db => db.$client.query(statement, params));
  const table = "app.v2_crew_brief_translation";
  const { rows: [acl] } = await admin.query(`SELECT relrowsecurity AND relforcerowsecurity AS forced,
    relowner::regrole::text AS owner, has_table_privilege('jobguard_runtime', oid, 'SELECT') AS can_read,
    has_table_privilege('jobguard_runtime', oid, 'INSERT') AS can_insert,
    has_table_privilege('jobguard_runtime', oid, 'UPDATE,DELETE,TRUNCATE') AS can_mutate,
    has_table_privilege('jobguard_identity', oid, 'SELECT,INSERT,UPDATE,DELETE') AS identity_access,
    has_table_privilege('jobguard_worker', oid, 'SELECT,INSERT,UPDATE,DELETE') AS worker_access,
    has_table_privilege('jobguard_infrastructure', oid, 'SELECT,INSERT,UPDATE,DELETE') AS infra_access
    FROM pg_class WHERE oid = $1::regclass`, [table]);
  assert.deepEqual(acl, { forced: true, owner: "jobguard_migration", can_read: true, can_insert: true, can_mutate: false,
    identity_access: false, worker_access: false, infra_access: false });
  const firmLock = await admin.query(`SELECT permissive, cmd, roles::text[] AS roles FROM pg_policies
    WHERE schemaname = 'app' AND tablename = 'v2_crew_brief_translation' AND policyname = 'v2_practice_firm'`);
  assert.deepEqual(firmLock.rows, [{ permissive: "RESTRICTIVE", cmd: "ALL", roles: ["jobguard_runtime"] }]);
  const select = `SELECT * FROM ${table} WHERE job_id = $1`;
  assert.ok((await sql(ownerContext, select, [jobId])).rowCount > 0);
  assert.equal((await runtime.query(select, [jobId])).rowCount, 0);
  for (const context of [otherContext, other.realContext]) {
    assert.equal((await sql(context, select, [jobId])).rowCount, 0);
    await assert.rejects(sql(context, `INSERT INTO ${table}
      (tenant_id,job_id,trade,expected_version,lang,provider,command_id,content,source_text_hash,actor_membership_id)
      VALUES ($1,$2,$3,$4,'ro','fake',$5,'{}',$6,$7)`,
    [DEMO_TENANT_ID, jobId, command.trade, command.expectedVersion - 1, randomUUID(), "a".repeat(64), owner.membershipId]),
    { code: "42501", message: /row-level security policy/u });
  }
  for (const context of [ownerContext, otherContext, other.realContext]) {
    await assert.rejects(sql(context, `UPDATE ${table} SET provider = 'fake' WHERE job_id = $1`, [jobId]), { code: "42501" });
    await assert.rejects(sql(context, `DELETE FROM ${table} WHERE job_id = $1`, [jobId]), { code: "42501" });
  }
  await assert.rejects(sql(ownerContext, `INSERT INTO ${table}
    (tenant_id,job_id,trade,expected_version,lang,provider,command_id,content,source_text_hash,actor_membership_id)
    SELECT tenant_id,job_id,trade,expected_version,'ro','live',$2,content,source_text_hash,actor_membership_id
    FROM ${table} WHERE command_id = $1`, [command.commandId, randomUUID()]), { code: "23514" });
});

test("D4B route has a builder positive control and refuses absent, invalid, unissued and second-firm sessions", async () => {
  const { owner, translationCommand: command, translationQuery: query } = await translationSetup();
  const path = `/api/v2-backend/jobs/${jobId}/crew-briefs/translation`;
  const search = `?${new URLSearchParams({ trade: query.trade, version: String(query.expectedVersion), lang: query.lang })}`;
  const saved = await json(await request(path, { cookies: owner.cookies, body: command }));
  assert.equal(saved.provider, "fake");
  assert.deepEqual(await json(await request(path + search, { cookies: owner.cookies })), saved);
  assert.deepEqual(await json(await request(path, { cookies: owner.cookies, body: command })), saved);
  const other = await signIn("second-builder");
  for (const cookies of [undefined, "jg_session=made-up", `jg_session=${randomUUID()}`, other.cookies]) {
    for (const options of [{}, { body: { ...command, commandId: randomUUID() } }]) {
      const response = await request(path + (options.body ? "" : search), { ...options, cookies });
      assert.ok([401, 403, 404].includes(response.status));
      assert.ok(["UNAUTHENTICATED", "TENANT_FORBIDDEN", "FORBIDDEN", "NOT_FOUND"].includes((await response.json()).code));
    }
  }
  // Rule 29: pending V2-SX. Append this GET to builderGetRoutes and use
  // assertBuilderRouteRefuses after SX merges. Never sign out the shared session here.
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
async function pxLiveJob(...plan) {
  const { draftJob, lines, save } = await draftForPlan(...plan);
  const { sessionId, cookies, csrfToken } = await signIn("builder");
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
  await json(await request(`/api/jobs/${draftJob}/quotes/activation`, { cookies, csrf: csrfToken, body: switchLive() }));
  const { rows: [scope] } = await admin.query("SELECT id FROM app.scope_identity WHERE job_id = $1 ORDER BY id LIMIT 1", [draftJob]);
  return { jobId: draftJob, scopeItemId: scope.id, sessionId, lines };
}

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

let firmContexts;
const firmLockHelpers = {
  test, assert, admin, runtime, withTenant,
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
for (const file of readdirSync(new URL("./firm-lock/", import.meta.url)).filter(name => /^FL-.*\.checks\.mjs$/u.test(name)).sort()) {
  (await import(`./firm-lock/${file}`)).register(firmLockHelpers);
}

test("FL-1: the core firm lock migration is safe to run twice", async () => {
  const policies = async () => (await admin.query(
    "SELECT polrelid::regclass::text AS t, pg_get_expr(polqual, polrelid) AS q FROM pg_policy WHERE polname = 'v2_practice_firm' ORDER BY 1")).rows;
  const before = await policies();
  await admin.query(readFileSync(new URL("./migrations/2047_v2_firm_lock_core.sql", import.meta.url), "utf8"));
  assert.deepEqual(await policies(), before);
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

// Run last: these synthetic cases add jobs after the seed's exact-count and
// isolation assertions. They use the two sessions already exercised over HTTP.
test("V2-K4 real PostgreSQL rehearsal", { timeout: 240_000 }, async t => {
  Object.assign(process.env, settings, { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "synthetic_demo", AUTH_CODE_SECRET: authSecret });
  if (embedded) process.env.JOBGUARD_V2_STORAGE_DIR = storageData;
  const { runChasingProof } = await import("./chasing.integration.test.mjs");
  await runChasingProof(t, { admin, runtime, firstSession, secondSession });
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

test("SX signed-out builder cannot reuse the old real or practice cookies", async t => {
  assert.ok(sxRoutes?.length >= 9, "all mandatory positive controls must have passed");
  await assertSignedOutBuilderRefuses({ request: sxRequest, signIn, routes: sxRoutes,
    record: (route, result) => t.diagnostic(`SX ${route.transport ?? "web"} ${route.path} c: ${result.status} ${result.code}`),
  });
});

