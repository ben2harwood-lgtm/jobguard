// V2-FL-SWEEP-2 (migration 2357): the quote, parties and live-switch routines with two practice firms. Both firms share
// one backing tenant, so a SECURITY DEFINER that looks the job up by tenant only would act or answer for the other firm's
// job. Each check calls the routine directly as firm B on firm A's job and on a job that doesn't exist, and expects the
// same answer, with firm A's own call as the positive control. Every probe runs in a transaction that is rolled back.
import { readFileSync } from "node:fs";

const MISSING = "00000000-0000-4000-8000-00000000f1f2";
const patched = [
  "app.bind_job_parties(uuid,uuid,uuid,integer,uuid,uuid,uuid,boolean,text,uuid,uuid)",
  "app.discard_draft_job(uuid,uuid,integer,uuid,uuid,uuid)",
  "app.mon3_lock_activation(uuid,text,uuid)",
  "app.prepare_final_review_extra(uuid,uuid,uuid)",
  "app.record_builder_attested_acceptance(uuid,uuid,uuid,uuid,uuid,integer,character,bigint,integer,uuid,character varying,character varying,timestamp with time zone,uuid,uuid,uuid)",
  "app.record_quote_disposition(uuid,uuid,uuid,uuid,integer,character,integer,uuid,character varying,timestamp with time zone,uuid,uuid)",
  "app.start_quote_from_review(uuid,uuid,integer,uuid,uuid,uuid,uuid,text)",
  "app.switch_job_live_v3(uuid,uuid,uuid,uuid,uuid,integer,character,integer,uuid,uuid,uuid)",
];

export function register(helpers) {
  const { test, assert, admin, runtime, withTenant, contexts, quoteStages } = helpers;
  const uuid = () => crypto.randomUUID();
  const ROLLBACK = Symbol("rollback");
  // Runs sql as the context's bound actor, always rolled back. pre may set up the caller's own rows first.
  const attempt = async (context, sql, args, pre) => {
    let answer;
    try {
      await withTenant(runtime, context, async db => {
        const { rows: [{ actor }] } = await db.$client.query("SELECT app.current_actor() AS actor");
        const extra = pre ? await pre(db, context, actor) : {};
        try { answer = { ok: (await db.$client.query(sql, args(context.tenantId, actor, extra))).rows }; }
        catch (error) { answer = { error: `${error.code} ${error.message}` }; }
        throw ROLLBACK;
      });
    } catch (error) { if (error !== ROLLBACK) throw error; }
    return answer;
  };
  const alike = async (firmB, label, sql, args, refusal, pre) => {
    const cross = await attempt(firmB, sql, (t, a, e) => args(t, a, "real", e), pre);
    const missing = await attempt(firmB, sql, (t, a, e) => args(t, a, "missing", e), pre);
    assert.deepEqual(cross, missing, `${label}: firm A's job answers as a missing one`);
    assert.equal(cross.error, refusal, label);
  };
  // The caller's own repository command, as JobPartiesRepository claims one before binding.
  const claimParties = async (db, context, actor) => {
    const command = uuid();
    const input = { version: "repository-command.v1", actorMembershipId: actor, input: {}, legacyJson: "{}" };
    await db.$client.query("SELECT app.begin_command($1,$2,'job.parties',$3,$4::jsonb,'{}'::jsonb,$5::jsonb)", [input.version, command, command,
      JSON.stringify({ tenantId: context.tenantId, actorMembershipId: actor, subjectType: "job", subjectRef: MISSING }), JSON.stringify(input)]);
    return { command };
  };
  const one = async (sql, params) => (await admin.query(sql, params)).rows[0];

  let draft, accepted, live;
  const prepareDraft = () => draft ??= (async () => {
    const jobId = await quoteStages.draft();
    return { ...(await contexts()), jobId, job: await one("SELECT revision FROM app.job WHERE id = $1", [jobId]),
      review: await one("SELECT id FROM app.proposal_review WHERE job_id = $1 ORDER BY created_at DESC LIMIT 1", [jobId]),
      party: await one(`SELECT c.id AS customer, s.id AS site FROM app.customer_revision c JOIN app.site_revision s USING (tenant_id)
        WHERE c.tenant_id = (SELECT tenant_id FROM app.job WHERE id = $1) LIMIT 1`, [jobId]) };
  })();
  const prepareAccepted = () => accepted ??= (async () => {
    const jobId = await helpers.acceptedJob();
    return { ...(await contexts()), jobId, job: await one("SELECT revision FROM app.job WHERE id = $1", [jobId]),
      doc: await one(`SELECT id, document_version AS version, content_hash AS hash FROM app.quote_document_version WHERE job_id = $1
        ORDER BY document_version DESC LIMIT 1`, [jobId]) };
  })();
  const prepareLive = () => live ??= (async () => ({ ...(await contexts()), jobId: await quoteStages.live() }))();
  const job = (fixture, which) => which === "real" ? fixture.jobId : MISSING;

  test("FL-SWEEP-2: firm B cannot bind parties onto firm A's job; firm A still can", async () => {
    const fixture = await prepareDraft();
    const sql = "SELECT 1 FROM app.bind_job_parties($1,$2,$3,$4,$5,$5,$6,false,NULL,$7,$8)";
    const args = (t, a, which, e) => [t, job(fixture, which), uuid(), fixture.job.revision, fixture.party.customer, fixture.party.site, a, e.command];
    assert.ok((await attempt(fixture.firmA, sql, (t, a, e) => args(t, a, "real", e), claimParties)).ok, "firm A binds parties");
    await alike(fixture.firmB, "bind parties", sql, args, "P0002 NOT_FOUND", claimParties);
  });

  test("FL-SWEEP-2: firm B cannot tell firm A's review, accepted job or live job from a missing one", async () => {
    const draftJob = await prepareDraft();
    const start = "SELECT 1 FROM app.start_quote_from_review($1,$2,$3,$4,$5,$6,$7,'{}')";
    const startArgs = (t, a, which) => [t, job(draftJob, which), draftJob.job.revision, a, uuid(), uuid(), draftJob.review.id];
    assert.equal((await attempt(draftJob.firmA, start, (t, a) => startArgs(t, a, "real"))).error, "42501 FORBIDDEN",
      "firm A's call gets past the review lookup");
    await alike(draftJob.firmB, "start quote", start, startArgs, "40001 REVIEW_REVISION_CONFLICT");

    const acceptedJob = await prepareAccepted();
    const { doc } = acceptedJob;
    const live3 = "SELECT 1 FROM app.switch_job_live_v3($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)";
    const live3Args = (t, a, which) => [t, uuid(), uuid(), job(acceptedJob, which), doc.id, doc.version, doc.hash, acceptedJob.job.revision, a, uuid(), uuid()];
    assert.equal((await attempt(acceptedJob.firmA, live3, (t, a) => live3Args(t, a, "real"))).error,
      "42501 EXACT_ACTIVATION_AUTHORIZATION_MISMATCH", "firm A's call gets past the job lookup");
    await alike(acceptedJob.firmB, "switch live v3", live3, live3Args, "42501 NOT_FOUND");

    const liveJob = await prepareLive();
    const extra = "SELECT 1 FROM app.prepare_final_review_extra($1,$2,$3)";
    const extraArgs = (t, a, which) => [t, job(liveJob, which), a];
    assert.ok((await attempt(liveJob.firmA, extra, (t, a) => extraArgs(t, a, "real"))).ok, "firm A prepares a final review extra");
    await alike(liveJob.firmB, "final review extra", extra, extraArgs, "42501 FORBIDDEN");
  });

  test("FL-SWEEP-2: the quote wrappers, discard and the meter lock answer firm B as for a missing job", async () => {
    const acceptedJob = await prepareAccepted();
    const { doc } = acceptedJob;
    const quoteArgs = (t, a, which) => [t, uuid(), job(acceptedJob, which), doc.id, doc.version, doc.hash, acceptedJob.job.revision, a, uuid(), uuid()];
    const disposition = "SELECT 1 FROM app.record_quote_disposition($1,$2,$3,$4,$5,$6,$7,$8,'declined',date_trunc('milliseconds',now()),$9,$10)";
    assert.equal((await attempt(acceptedJob.firmA, disposition, (t, a) => quoteArgs(t, a, "real"))).error,
      "42501 LP3_EXACT_AUTHORIZATION_MISMATCH", "firm A's call gets past the job lock");
    await alike(acceptedJob.firmB, "quote disposition", disposition, quoteArgs, "42501 NOT_FOUND");
    const acceptance = `SELECT 1 FROM app.record_builder_attested_acceptance($1,$2,$3,$4,$5,$6,$7,100,$8,$9,'Fictional','verbal',
      date_trunc('milliseconds',now()),NULL,$10,$11)`;
    const acceptanceArgs = (t, a, which) => [t, uuid(), uuid(), job(acceptedJob, which), doc.id, doc.version, doc.hash, acceptedJob.job.revision, a, uuid(), uuid()];
    assert.equal((await attempt(acceptedJob.firmA, acceptance, (t, a) => acceptanceArgs(t, a, "real"))).error,
      "42501 LP3_EXACT_AUTHORIZATION_MISMATCH", "firm A's call gets past the job lock");
    await alike(acceptedJob.firmB, "attested acceptance", acceptance, acceptanceArgs, "42501 NOT_FOUND");
    const draftJob = await prepareDraft();
    await alike(draftJob.firmB, "discard draft", "SELECT 1 FROM app.discard_draft_job($1,$2,$3,$4,$5,$6)",
      (t, a, which) => [t, job(draftJob, which), draftJob.job.revision, a, uuid(), uuid()], "42501 FORBIDDEN");
    await alike(acceptedJob.firmB, "meter lock", "SELECT 1 FROM app.mon3_lock_activation($1,$2,$3)",
      (t, a, which) => [t, "0".repeat(64), job(acceptedJob, which)], "42501 METER_FORBIDDEN");
  });

  test("FL-SWEEP-2: the contractor extras routines refuse in the V2 database before any lookup", async () => {
    const liveJob = await prepareLive();
    for (const [label, sql, args] of [
      ["extra_duplicate_candidates", "SELECT 1 FROM app.extra_duplicate_candidates($1,$2)", (t, a, j) => [a, j]],
      ["extra_duplicate_resolve", "SELECT 1 FROM app.extra_duplicate_resolve($1,$2,'{}')", (t, a, j) => [uuid(), j]],
      ["xa_submit", "SELECT app.xa_submit($1,$2,$3,$4)", (t, a, j) => [j, uuid(), uuid(), a]],
      ["xa_price", "SELECT app.xa_price($1,$2,$3,$4,100,false)", (t, a, j) => [j, uuid(), uuid(), a]],
      ["xa_approve", "SELECT app.xa_approve($1,$2,$3,$4,1,'h',0,false,NULL)", (t, a, j) => [j, uuid(), uuid(), a]],
      ["xa_proceed", "SELECT app.xa_proceed($1,$2,$3,'{}')", (t, a, j) => [j, uuid(), a]],
    ]) {
      await alike(liveJob.firmB, label, sql, (t, a, which) => args(t, a, job(liveJob, which)), "42501 MODE_FORBIDDEN");
    }
  });

  test("FL-SWEEP-3: the synthetic-demo money and receipt routines refuse in the V2 database, the own firm included", async () => {
    const liveJob = await prepareLive();
    const d = "f".repeat(64);
    const answers = [];
    for (const [label, sql, args] of [
      ["allocate_stored_receipt_line", "SELECT app.allocate_stored_receipt_line($1,$2,$3,'{}'::jsonb)", j => [j, uuid(), d]],
      ["merchant_delivery_record_read", "SELECT app.merchant_delivery_record_read($1,$2,$3)", j => [j, d, uuid()]],
      ["read_platform_fee_collection", "SELECT app.read_platform_fee_collection($1,$2)", j => [j, d]],
      ["read_platform_fee_statements", "SELECT app.read_platform_fee_statements($1,$2)", j => [j, d]],
      ["read_receipt_allocation_facts", "SELECT app.read_receipt_allocation_facts($1,$2,$3,'{}'::jsonb,'{}'::jsonb)", j => [j, uuid(), d]],
      ["read_success_fee_v3", "SELECT app.read_success_fee_v3($1,$2)", j => [j, d]],
      ["retention_records", "SELECT app.retention_records($1,$2,$3,$4,'{}'::jsonb,'x')", j => [j, d, uuid(), uuid()]],
      ["simulation_fee_demo_settle", "SELECT app.simulation_fee_demo_settle($1,$2,'{}'::jsonb)", j => [j, d]],
      ["simulation_money_run", "SELECT app.simulation_money_run($1,$2,'{}'::jsonb)", j => [j, d]],
      ["switch_job_live", "SELECT app.switch_job_live($1,$2,$3,$4,$5,$6,1,'x'::character,1,0::bigint,0::bigint,'a','b','c',$7,clock_timestamp(),$8,$9)",
        j => [j, uuid(), uuid(), uuid(), uuid(), uuid(), uuid(), uuid(), uuid()]],
      ["work_order_begin", "SELECT app.work_order_begin($1,$2,$3)", j => [j, uuid(), d]],
      ["write_platform_fee_collection", "SELECT app.write_platform_fee_collection($1,$2,'{}'::jsonb)", j => [j, d]],
      ["write_platform_fee_statement", "SELECT app.write_platform_fee_statement($1,$2,'{}'::jsonb)", j => [j, d]],
      ["write_receipt_allocation_facts", "SELECT app.write_receipt_allocation_facts($1,$2,$3,'{}'::jsonb,'{}'::jsonb)", j => [j, uuid(), d]],
      ["write_success_fee_v3", "SELECT app.write_success_fee_v3($1,$2,'{}'::jsonb,'{}'::jsonb)", j => [j, d]],
    ]) {
      // Each refuses before any lookup in the V2 database: 42501, or its own *_DARK refusal.
      const own = await attempt(liveJob.firmA, sql, () => args(liveJob.jobId));
      answers.push(`${label}: ${own.error ?? "answered"}`);
      if (!/^(42501 |P0001 [A-Z_]+_DARK$)/u.test(own.error ?? "")) continue;
      await alike(liveJob.firmB, label, sql, (t, a, which) => args(job(liveJob, which)), own.error);
    }
    assert.ok(answers.every(line => /: (42501 |P0001 [A-Z_]+_DARK$)/u.test(line)), `the own firm is refused by each:\n${answers.join("\n")}`);
  });

  test("FL-SWEEP-2: 2357 keeps owner, definer, settings and grants, adds the rule once each, and applies twice unchanged", async () => {
    const catalog = async () => (await admin.query(`SELECT p.oid::regprocedure::text AS signature, p.proowner::regrole::text AS owner,
      p.prosecdef, p.proconfig, p.proacl::text AS acl, p.prosrc FROM pg_proc p WHERE p.oid = ANY($1::regprocedure[]) ORDER BY 1`, [patched])).rows;
    const before = await catalog();
    assert.equal(before.length, patched.length);
    for (const row of before) {
      // Outside review P2: search_path is attested too, not only owner, definer and grants.
      assert.ok((row.proconfig ?? []).some(setting => /^search_path=pg_catalog\b/u.test(setting)), `${row.signature} pins search_path: ${row.proconfig}`);
      assert.deepEqual([row.owner, row.prosecdef, row.acl], ["jobguard_migration", true,
        "{jobguard_migration=X/jobguard_migration,jobguard_runtime=X/jobguard_migration}"], row.signature);
      assert.equal(row.prosrc.split("-- V2-FL-SWEEP-2:").length, 2, `${row.signature} carries the firm rule once`);
      assert.match(row.prosrc, /app\.v2_job_hidden\((?:p_tenant,p_job|t,j)::text\)/u, row.signature);
    }
    const migration = readFileSync(new URL("../../../packages/db/migrations/2357_v2_quote_parties_firm_check.sql", import.meta.url), "utf8");
    for (let i = 0; i < 2; i++) {
      await admin.query(migration);
      assert.deepEqual(await catalog(), before);
    }
  });
}
