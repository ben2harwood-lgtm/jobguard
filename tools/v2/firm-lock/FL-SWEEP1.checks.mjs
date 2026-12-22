// V2-FL-SWEEP-1 (migration 2355): the close-out and receipt routines with two practice firms. Both firms share one
// backing tenant, so a SECURITY DEFINER that checks only the tenant would act or answer for the other firm's job.
// Each check calls the routine directly as firm B on firm A's job and on a job that doesn't exist, and expects the same
// answer, with firm A's own call as the positive control. Probe calls run in a transaction that is always rolled back.
import { readFileSync } from "node:fs";

const MISSING = "00000000-0000-4000-8000-00000000f1f1";
const patched = [
  "app.issue_practice_customer_credit_note(uuid,uuid,uuid,uuid,uuid,bigint,text,text)",
  "app.read_final_account_lock_verification(uuid,uuid)",
  "app.record_final_account_disposition(uuid,uuid,uuid,uuid,uuid,text)",
  "app.record_practice_customer_receipt(uuid,uuid,uuid,uuid,uuid,date,bigint,text,text)",
  "app.reverse_practice_customer_receipt(uuid,uuid,uuid,uuid,uuid,uuid,text)",
];

export function register(helpers) {
  const { test, assert, admin, runtime, withTenant, contexts, closeOut } = helpers;
  const ROLLBACK = Symbol("rollback");
  // Runs sql as the context's bound actor, always rolled back. args gets (tenant, actor) and returns the parameters.
  // observe, when given, runs in the same transaction before and after the call, so a write is seen before rollback
  // (outside review P2: counting after the rollback could not tell a real write from none).
  const attempt = async (context, sql, args, observe) => {
    let answer;
    try {
      await withTenant(runtime, context, async db => {
        const { rows: [{ actor }] } = await db.$client.query("SELECT app.current_actor() AS actor");
        try {
          const before = observe && await observe(db.$client);
          const rows = (await db.$client.query(sql, args(context.tenantId, actor))).rows;
          answer = observe ? { ok: rows, before, after: await observe(db.$client) } : { ok: rows };
        }
        catch (error) { answer = { error: `${error.code} ${error.message}` }; }
        throw ROLLBACK;
      });
    } catch (error) { if (error !== ROLLBACK) throw error; }
    return answer;
  };
  // Firm B on firm A's job answers exactly as on a missing job, and that answer is the expected refusal.
  const alike = async (firmB, label, sql, args, refusal) => {
    const cross = await attempt(firmB, sql, (t, a) => args(t, a, "real"));
    const missing = await attempt(firmB, sql, (t, a) => args(t, a, "missing"));
    assert.deepEqual(cross, missing, `${label}: firm A's job answers as a missing one`);
    assert.equal(cross.error, refusal, label);
  };

  let issued, ready;
  const prepareIssued = () => issued ??= (async () => {
    const { firmA, firmB } = await contexts();
    const fixture = await closeOut.issued();
    // Firm A's own committed receipt, so there is a payment to try to reverse.
    const { paymentId } = await withTenant(runtime, firmA, async db => {
      const { rows: [{ actor }] } = await db.$client.query("SELECT app.current_actor() AS actor");
      const { rows: [row] } = await db.$client.query(`SELECT payment_id AS "paymentId" FROM app.record_practice_customer_receipt($1,$2,$3,$4,$5,
        current_date,100,'bank_transfer','Fictional FL-SWEEP-1 receipt')`, [firmA.tenantId, fixture.draftJob, fixture.invoiceId, actor, crypto.randomUUID()]);
      return row;
    });
    return { firmA, firmB, ...fixture, paymentId };
  })();
  const prepareReady = () => ready ??= (async () => ({ ...(await contexts()), ...(await closeOut.readyToLock()) }))();
  const job = (fixture, which) => which === "real" ? fixture.draftJob : MISSING;
  const payments = async jobId => (await admin.query(
    "SELECT count(*)::int AS n, count(r.id)::int AS reversed FROM app.customer_payment p LEFT JOIN app.customer_payment_reversal r ON r.payment_id = p.id WHERE p.job_id = $1", [jobId])).rows[0];

  test("FL-SWEEP-1: firm B cannot record or reverse a receipt on firm A's invoice; firm A still can", async () => {
    const fixture = await prepareIssued();
    const { firmA, firmB, invoiceId, paymentId } = fixture;
    const record = "SELECT * FROM app.record_practice_customer_receipt($1,$2,$3,$4,$5,current_date,100,'bank_transfer','Fictional probe')";
    const recordArgs = (t, a, which) => [t, job(fixture, which), invoiceId, a, crypto.randomUUID()];
    const reverse = "SELECT * FROM app.reverse_practice_customer_receipt($1,$2,$3,$4,$5,$6,'Fictional probe')";
    const reverseArgs = (t, a, which) => [t, job(fixture, which), invoiceId, paymentId, a, crypto.randomUUID()];
    const before = await payments(fixture.draftJob);
    // Firm A's own calls really write, seen inside their transaction: one payment more, then one reversal of its receipt.
    const seen = client => client.query(`SELECT (SELECT count(*)::int FROM app.customer_payment WHERE job_id = $1) AS payments,
      (SELECT count(*)::int FROM app.customer_payment_reversal WHERE payment_id = $2) AS reversals`, [fixture.draftJob, paymentId]).then(r => r.rows[0]);
    const recorded = await attempt(firmA, record, (t, a) => recordArgs(t, a, "real"), seen);
    assert.equal(recorded.ok?.length, 1, "firm A records a receipt");
    assert.equal(recorded.after.payments, recorded.before.payments + 1, "firm A's receipt is written");
    const reversed = await attempt(firmA, reverse, (t, a) => reverseArgs(t, a, "real"), seen);
    assert.equal(reversed.ok?.length, 1, "firm A reverses its receipt");
    assert.deepEqual([reversed.before.reversals, reversed.after.reversals], [0, 1], "firm A's reversal is written");
    await alike(firmB, "record receipt", record, recordArgs, "P0001 INVOICE_NOT_FOUND");
    await alike(firmB, "reverse receipt", reverse, reverseArgs, "P0001 PAYMENT_NOT_FOUND");
    assert.deepEqual(await payments(fixture.draftJob), before, "nothing was written");
  });

  test("FL-SWEEP-1: firm B cannot record a disposition on firm A's open final account; firm A still can", async () => {
    const fixture = await prepareReady();
    const scope = fixture.account.lines.find(line => line.kind === "baseline").scopeItemId;
    const sql = "SELECT app.record_final_account_disposition($1,$2,$3,$4,$5,'removed') AS r";
    const args = (t, a, which) => [t, job(fixture, which), a, crypto.randomUUID(), scope];
    const seen = client => client.query("SELECT count(*)::int AS n FROM app.final_account_scope_disposition WHERE job_id = $1 AND scope_item_id = $2",
      [fixture.draftJob, scope]).then(r => r.rows[0].n);
    const own = await attempt(fixture.firmA, sql, (t, a) => args(t, a, "real"), seen);
    assert.equal(own.ok?.[0].r.disposition, "removed", "firm A records one");
    assert.equal(own.after, own.before + 1, "firm A's disposition is written");
    await alike(fixture.firmB, "disposition", sql, args, "P0001 JOB_NOT_FOUND");
  });

  test("FL-SWEEP-1: firm B cannot read firm A's final account lock or tell its invoice from a missing one", async () => {
    const fixture = await prepareIssued();
    const { firmA, firmB, invoiceId } = fixture;
    const read = "SELECT app.read_final_account_lock_verification($1,$2) AS r";
    const readArgs = (t, a, which) => [t, job(fixture, which)];
    assert.ok((await attempt(firmA, read, (t, a) => readArgs(t, a, "real"))).ok?.[0].r.hashes.digest, "firm A reads its lock");
    await alike(firmB, "lock verification", read, readArgs, "P0001 FINAL_ACCOUNT_LOCK_REQUIRED");
    const credit = "SELECT * FROM app.issue_practice_customer_credit_note($1,$2,$3,$4,$5,1000,'Fictional probe','stale')";
    const creditArgs = (t, a, which) => [t, job(fixture, which), invoiceId, a, crypto.randomUUID()];
    assert.equal((await attempt(firmA, credit, (t, a) => creditArgs(t, a, "real"))).error, "P0001 STALE_CREDIT_PREVIEW",
      "firm A's call gets past the invoice lookup");
    await alike(firmB, "credit note", credit, creditArgs, "P0001 INVOICE_NOT_FOUND");
  });

  test("FL-SWEEP-1: the lock and invoice routines already refuse firm B the same as a missing job", async () => {
    const fixture = await prepareIssued();
    const open = await prepareReady();
    const lock = "SELECT 1 FROM app.lock_final_account($1,$2,$3,$4,$5,$6,'final_account_declaration.v1')";
    await alike(open.firmB, "lock final account", lock,
      (t, a, which) => [t, job(open, which), a, crypto.randomUUID(), open.account.id, open.account.revision], "42501 FORBIDDEN");
    await alike(fixture.firmB, "lock-bound invoice",
      "SELECT * FROM app.issue_lock_bound_customer_invoice($1,$2,$3,$4,$5,'final','fictional@example.invalid',current_date,$6)",
      (t, a, which) => [t, job(fixture, which), fixture.account.id, a, crypto.randomUUID(), fixture.account.sourceHash], "42501 FORBIDDEN");
    await alike(fixture.firmB, "practice invoice",
      "SELECT * FROM app.issue_practice_customer_invoice($1,$2,$3,$4,$5,'fictional@example.invalid',current_date)",
      (t, a, which) => [t, job(fixture, which), fixture.account.id, a, crypto.randomUUID()], "42501 V2_INVOICE_GATE_REQUIRED");
  });

  test("FL-SWEEP-1: 2355 keeps owner, definer, settings and grants, adds one line each, and applies twice unchanged", async () => {
    const catalog = async () => (await admin.query(`SELECT p.oid::regprocedure::text AS signature, p.proowner::regrole::text AS owner,
      p.prosecdef, p.proconfig, p.proacl::text AS acl, p.prosrc FROM pg_proc p WHERE p.oid = ANY($1::regprocedure[]) ORDER BY 1`, [patched])).rows;
    const before = await catalog();
    assert.equal(before.length, patched.length);
    for (const row of before) {
      assert.deepEqual([row.owner, row.prosecdef, row.proconfig, row.acl], ["jobguard_migration", true,
        ["search_path=pg_catalog, app"], "{jobguard_migration=X/jobguard_migration,jobguard_runtime=X/jobguard_migration}"], row.signature);
      assert.equal(row.prosrc.split("-- V2-FL-SWEEP-1:").length, 2, `${row.signature} carries the firm check once`);
    }
    // The six-argument reverse is not runtime-callable, so it is left as it is.
    assert.equal((await admin.query(`SELECT has_function_privilege('jobguard_runtime',
      'app.reverse_practice_customer_receipt(uuid,uuid,uuid,uuid,uuid,text)'::regprocedure,'EXECUTE') AS x`)).rows[0].x, false);
    const migration = readFileSync(new URL("../../../packages/db/migrations/2355_v2_close_out_firm_check.sql", import.meta.url), "utf8");
    for (let i = 0; i < 2; i++) {
      await admin.query(migration);
      assert.deepEqual(await catalog(), before);
    }
    // Outside review P2: the marker alone no longer skips. A body that keeps the marker but lost the guard line makes
    // 2355 fail instead of passing over it. The routine is put back exactly as it was afterwards.
    const target = patched[2];
    const { rows: [{ definition }] } = await admin.query("SELECT pg_get_functiondef($1::regprocedure) AS definition", [target]);
    const guardLine = definition.split("\n").find(line => line.includes("app.v2_job_hidden(p_tenant,p_job::text)"));
    assert.ok(guardLine, "the patched body carries the guard line");
    try {
      await admin.query(definition.replace(`${guardLine}\n`, ""));
      await assert.rejects(admin.query(migration), /V2_FL_SWEEP_1_GUARD_CHANGED/u);
    } finally {
      await admin.query("ROLLBACK").catch(() => undefined);
      await admin.query(definition);
    }
    assert.deepEqual(await catalog(), before, "put back as it was");
  });
}
