import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { authenticatePracticeSession, issuePracticeSession, migrate, withTenant,
  DEMO_TENANT_ID as T, DEMO_IDENTITY_USER_ID as U, DEMO_ACCOUNT_ID as A, DEMO_MEMBERSHIP_ID as M,
  QuoteRepository, QuoteDeliveryRepository, QuoteAcceptanceRepository, PracticeActivationRepository } from "../src/index.js";
import { seedSyntheticPartyFixture } from "../src/synthetic-party-fixture.js";
import { closeTestPools, freePort, syntheticOwnerPool } from "./pool-test-utils.js";

// UIWIRE-5: two first starts of one saved practice job (the legacy path) must both succeed with the one activation.
const priorEnvironment = process.env.JOBGUARD_ENV;
let pg: EmbeddedPostgres, admin: Pool, runtime: Pool, dir: string, port: number;
const runtimeConfig = () => ({ host: "127.0.0.1", port, database: "jobguard_synthetic_demo", user: "start_race_login", password: "synthetic", max: 4 });

/** A runtime pool that stops before the first query matching `match`, until the test lets it go. */
function gatedPool(match: (sql: string, seen: string[]) => boolean) {
  let reached!: () => void, release!: () => void, armed = true;
  const atGate = new Promise<void>(resolve => { reached = resolve; }), open = new Promise<void>(resolve => { release = resolve; });
  const pool = new Pool(runtimeConfig()), wrapped = new WeakSet<PoolClient>();
  pool.on("acquire", client => {
    if (wrapped.has(client)) return; wrapped.add(client);
    const query = client.query.bind(client); let seen: string[] = [];
    (client as any).query = async (...args: any[]) => {
      const sql = typeof args[0] === "string" ? args[0] : args[0]?.text ?? "";
      if (sql.trim().toUpperCase() === "BEGIN") seen = [];
      if (armed && match(sql, seen)) { armed = false; reached(); await open; }
      seen.push(sql); return (query as any)(...args);
    };
  });
  return { pool, atGate, release: () => release() };
}

beforeAll(async () => {
  process.env.JOBGUARD_ENV = "synthetic_demo";
  dir = await mkdtemp(join(tmpdir(), "start-legacy-race-")); port = await freePort(58400, 100);
  pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), port, user: "postgres", password: "synthetic",
    persistent: false, createPostgresUser: process.getuid?.() === 0,
    initdbFlags: ["--lc-messages=C", "--encoding=UTF8"], onLog: () => undefined });
  await pg.initialise(); await pg.start(); admin = await syntheticOwnerPool({ host: "127.0.0.1", port, user: "postgres", password: "synthetic" });
  await migrate(admin);
  await admin.query("INSERT INTO control_plane.tenant(id) VALUES($1)", [T]);
  await admin.query("INSERT INTO identity.identity_user(id) VALUES($1)", [U]);
  await admin.query("INSERT INTO app.account(id,tenant_id,name) VALUES($1,$2,'Synthetic start race builder')", [A,T]);
  await admin.query("INSERT INTO app.membership(id,tenant_id,account_id,identity_user_id,role) VALUES($1,$2,$3,$4,'owner')", [M,T,A,U]);
  await admin.query("CREATE ROLE start_race_login LOGIN PASSWORD 'synthetic' NOSUPERUSER NOBYPASSRLS; GRANT jobguard_runtime TO start_race_login");
  runtime = new Pool(runtimeConfig());
}, 60000);
afterAll(async () => {
  await closeTestPools(runtime, admin); await pg?.stop(); if (dir) await rm(dir, { recursive: true, force: true });
  if (priorEnvironment === undefined) delete process.env.JOBGUARD_ENV; else process.env.JOBGUARD_ENV = priorEnvironment;
});

/** A saved practice job (the old sample path) with an accepted, priced quote and no activation yet. */
async function acceptedSavedSample() {
  const auth = await authenticatePracticeSession(runtime, await issuePracticeSession(runtime));
  const jobId = randomUUID(), scope = randomUUID(), revision = randomUUID();
  await withTenant(admin, auth.context, async db => {
    await db.$client.query("SET LOCAL ROLE jobguard_migration");
    await db.$client.query(`INSERT INTO app.job(id,tenant_id,title,status,practice_session_digest,practice_scenario,saved_v1_sample)
      VALUES($1,$2,'Generated start race fixture','quoting',$3,'v1_sample',true)`, [jobId,T,auth.digest]);
    await seedSyntheticPartyFixture(db.$client,T,jobId);
    await db.$client.query("INSERT INTO app.scope_identity(id,tenant_id,job_id,state) VALUES($1,$2,$3,'confirmed')", [scope,T,jobId]);
    await db.$client.query(`INSERT INTO app.scope_revision(id,tenant_id,job_id,scope_item_id,revision,description,quantity_decimal,unit,unit_price_pence,total_pence)
      VALUES($1,$2,$3,$4,1,'Generated fictional work','1','item',200000,200000)`, [revision,T,jobId,scope]);
  });
  await new QuoteRepository(runtime).saveDraft(auth.context, { jobId,draftId:randomUUID(),expectedRevision:0,currency:"GBP",
    taxPolicyVersion:"candidate_m1_standard_v1",blockingQuestions:[],effectiveAt:new Date(),lines:[{
      id:randomUUID(),scopeItemId:scope,scopeRevisionId:revision,description:"Generated fictional work",origin:"captured",
      included:true,exclusionReason:null,quantity:"1",unit:"item",unitRatePence:200000,discountPercent:"0",
      taxTreatment:"standard_rate_20",rateProvenance:"entered",category:"Work",region:null,
    }] });
  const delivery = new QuoteDeliveryRepository(runtime), preview = await delivery.preview(auth.context,jobId,"race-customer@example.invalid");
  await delivery.issue(auth.context,jobId,{commandId:randomUUID(),documentId:preview.documentId,contentHash:preview.hash,recipient:"race-customer@example.invalid"});
  await delivery.execute(auth.context,jobId,preview.documentId,"success");
  await new QuoteAcceptanceRepository(runtime).accept(auth.context,jobId,{commandId:randomUUID(),documentId:preview.documentId,
    documentHash:preview.hash,documentVersion:preview.document.documentVersion,statedCustomerName:"Fictional customer",
    statedMethod:"email",acceptedAt:new Date().toISOString()});
  return { context: auth.context, jobId };
}
const activations = async (jobId: string) =>
  Number((await admin.query("SELECT count(*) n FROM app.job_activation WHERE tenant_id=$1 AND job_id=$2", [T,jobId])).rows[0].n);
const storedActivation = async (jobId: string) =>
  (await admin.query<{ id: string }>("SELECT id FROM app.job_activation WHERE tenant_id=$1 AND job_id=$2", [T,jobId])).rows.map(row => row.id);
/** Both starts name the one stored activation: a real id, not two missing ones. */
async function sameStoredActivation(jobId: string, ...ids: unknown[]) {
  const stored = await storedActivation(jobId);
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
  for (const id of ids) expect(id).toBe(stored[0]);
}
const start = (pool: Pool, context: any, jobId: string) =>
  new PracticeActivationRepository(pool).start(context, jobId, { commandId: randomUUID(), scenario: "no_charge" });

it("a second start that reads the job after the first start committed returns the same activation", async () => {
  const { context, jobId } = await acceptedSavedSample();
  expect((await new PracticeActivationRepository(runtime).view(context, jobId)).savedV1Sample).toBe(true);
  // The second caller has already seen "not started" and stops just before its accepted-quote read.
  const gate = gatedPool(sql => sql.includes("::bigint net_pence"));
  try {
    const second = start(gate.pool, context, jobId).then(value => ({ value }), error => ({ error }));
    await gate.atGate;
    const first = await start(runtime, context, jobId);
    expect(first.jobStatus).toBe("live");
    gate.release();
    const late = await second;
    expect(late).not.toHaveProperty("error");
    await sameStoredActivation(jobId, first.activation?.id, (late as any).value.activation?.id);
    expect(await activations(jobId)).toBe(1);
  } finally { gate.release(); await gate.pool.end(); }
}, 60000);

it("a second start made while the first start is still committing waits for it and returns the same activation", async () => {
  const { context, jobId } = await acceptedSavedSample();
  // The first caller stops just before committing its start, holding it open well past any fixed retry window.
  const gate = gatedPool((sql, seen) => sql.trim().toUpperCase() === "COMMIT" && seen.some(text => text.includes("begin_command")));
  try {
    const first = start(gate.pool, context, jobId).then(value => ({ value }), error => ({ error }));
    await gate.atGate;
    let settled = false;
    const second = start(runtime, context, jobId).then(value => ({ value }), error => ({ error })).finally(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 1500));
    // Three times the old 20 x 25 ms retry window: the second start is still waiting on the job row, not refused.
    expect(settled).toBe(false);
    gate.release();
    const [a, b] = await Promise.all([first, second]);
    expect(a).not.toHaveProperty("error"); expect(b).not.toHaveProperty("error");
    await sameStoredActivation(jobId, (a as any).value.activation?.id, (b as any).value.activation?.id);
    expect(await activations(jobId)).toBe(1);
  } finally { gate.release(); await gate.pool.end(); }
}, 60000);
