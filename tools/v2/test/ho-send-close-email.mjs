// HO-SEND (migration 2374): the claim for a pilot builder's one handover email, on the launcher's full V2 database.
// Registered by tools/v2/seed.integration.test.mjs. Every probe runs in a transaction that rolls back; the pilot probes
// mark this rehearsal database "pilot" only inside that transaction.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const sha256 = value => createHash("sha256").update(value).digest("hex");
async function refused(client, sql, values = []) {
  await client.query("SAVEPOINT probe");
  try { await client.query(sql, values); await client.query("RELEASE SAVEPOINT probe"); return "admitted"; }
  catch (error) { await client.query("ROLLBACK TO SAVEPOINT probe"); return error.message; }
}

/** @param {(name: string, fn: () => Promise<void>) => unknown} test  the seed file's part-aware test */
export function registerHoSendCloseEmailTests(test, admin) {
  let client;
  const rolledBack = async ({ pilot = true } = {}, body) => {
    client = await admin.connect();
    await client.query("BEGIN");
    try {
      await client.query("ALTER TABLE app.v2_deployment DISABLE TRIGGER v2_deployment_immutable");
      await client.query("UPDATE app.v2_deployment SET mode=$1", [pilot ? "pilot" : "rehearsal"]);
      return await body();
    } finally { await client.query("ROLLBACK"); client.release(); }
  };
  // Rows are written with foreign keys and triggers off (replica); the claim then runs with them on.
  const t1 = "11111111-1111-4111-8111-111111111111";
  let next = 1;
  const id = () => `0000ad00-0000-4000-8000-${String(next++).padStart(12, "0")}`;
  const firmA = { digest: "a".repeat(64), job: id() }, firmB = { digest: "b".repeat(64), job: id() };
  const fixtures = async () => {
    await client.query("SET LOCAL session_replication_role = replica");
    for (const firm of [firmA, firmB]) {
      await client.query("INSERT INTO app.job(id,tenant_id,title,practice_session_digest,practice_scenario) VALUES ($1,$2,'Probe job',$3,'home')", [firm.job, t1, firm.digest]);
    }
    await client.query("SET LOCAL session_replication_role = origin");
  };
  const release = async (job, recipient, version = 1) => {
    const releaseId = id();
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(`INSERT INTO app.v2_handover_release (tenant_id, job_id, id, version, content_hash, recipient_email, party_binding_id,
      customer_revision_id, firm_name, token_hash, request_hash, command_id, actor_membership_id, released_at, expires_at)
      VALUES ($1,$2,$3,$10,repeat('c',64),$4,$5,$6,'Lee & Sons',$7,repeat('d',64),$8,$9,clock_timestamp(),clock_timestamp() + interval '30 days')`,
    [t1, job, releaseId, recipient, id(), id(), sha256(releaseId), id(), id(), version]);
    await client.query("SET LOCAL session_replication_role = origin");
    return releaseId;
  };
  const claim = (job, releaseId, recipient, kind = "handover_link") => refused(client, `INSERT INTO app.v2_pilot_close_email
    (tenant_id, job_id, id, kind, subject_id, recipient_sha256) VALUES ($1,$2,$3,$4,$5,$6)`, [t1, job, id(), kind, releaseId, sha256(recipient)]);
  const emailId = async releaseId => (await client.query("SELECT id FROM app.v2_pilot_close_email WHERE subject_id=$1", [releaseId])).rows[0].id;

  test("HO-SEND 2374 catalog: runtime may only read and insert; the guards are the migration role's own and runtime can't call them", async () => {
    await rolledBack({}, async () => {
      const privileges = async table => (await client.query(`SELECT string_agg(p, ',' ORDER BY p) AS p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p
        WHERE has_table_privilege('jobguard_runtime', $1, p)`, [table])).rows[0].p;
      assert.equal(await privileges("app.v2_pilot_close_email"), "INSERT,SELECT");
      assert.equal(await privileges("app.v2_pilot_close_email_outcome"), "INSERT,SELECT");
      for (const role of ["jobguard_identity", "jobguard_worker"]) {
        assert.equal((await client.query("SELECT has_table_privilege($1,'app.v2_pilot_close_email','SELECT') AS ok", [role])).rows[0].ok, false, role);
      }
      for (const fn of ["app.v2_pilot_close_email_guard()", "app.v2_pilot_close_email_outcome_guard()"]) {
        const row = (await client.query("SELECT pg_get_userbyid(proowner) AS o, prosecdef FROM pg_proc WHERE oid=$1::regprocedure", [fn])).rows[0];
        // The claim guard runs as the writer, so it reads releases only through their firm policies; the outcome guard
        // only reads the deployment marker.
        assert.deepEqual([row.o, row.prosecdef], ["jobguard_migration", fn === "app.v2_pilot_close_email_outcome_guard()"], fn);
        assert.equal((await client.query("SELECT has_function_privilege('jobguard_runtime',$1,'EXECUTE') AS ok", [fn])).rows[0].ok, false, fn);
      }
      const policies = (await client.query(`SELECT c.relname, p.polname, p.polpermissive FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid
        WHERE c.relname IN ('v2_pilot_close_email','v2_pilot_close_email_outcome') ORDER BY 1, 2`)).rows.map(r => `${r.relname}:${r.polname}:${r.polpermissive}`);
      assert.deepEqual(policies, ["v2_pilot_close_email:v2_pilot_close_email_runtime:true", "v2_pilot_close_email:v2_practice_firm:false",
        "v2_pilot_close_email_outcome:v2_pilot_close_email_outcome_runtime:true", "v2_pilot_close_email_outcome:v2_practice_firm:false"]);
      const forced = (await client.query(`SELECT bool_and(relrowsecurity AND relforcerowsecurity) AS ok FROM pg_class
        WHERE oid IN ('app.v2_pilot_close_email'::regclass, 'app.v2_pilot_close_email_outcome'::regclass)`)).rows[0].ok;
      assert.equal(forced, true);
    });
  });

  test("HO-SEND 2374 a claim names a real release on the same job and its recipient, once; nothing else is admitted", async () => {
    await rolledBack({}, async () => {
      await fixtures();
      const own = await release(firmA.job, "sam@example.com");
      assert.equal(await claim(firmA.job, own, "sam@example.com"), "admitted");
      assert.match(await claim(firmA.job, own, "sam@example.com"), /duplicate key/u);
      const other = await release(firmA.job, "sam@example.com", 2);
      assert.match(await claim(firmA.job, other, "someone@else.example.com"), /V2_PILOT_CLOSE_EMAIL_REFUSED/u);
      assert.match(await claim(firmB.job, other, "sam@example.com"), /V2_PILOT_CLOSE_EMAIL_REFUSED/u);
      assert.match(await claim(firmA.job, id(), "sam@example.com"), /V2_PILOT_CLOSE_EMAIL_REFUSED/u);
      const practice = await release(firmA.job, "customer@jobguard-v2.invalid");
      assert.match(await claim(firmA.job, practice, "customer@jobguard-v2.invalid"), /V2_PILOT_CLOSE_EMAIL_REFUSED/u);
      // Aftercare joins in 2375 (AFTERCARE-SEND), never before.
      assert.match(await claim(firmA.job, other, "sam@example.com", "aftercare_offer"), /V2_PILOT_CLOSE_EMAIL_REFUSED/u);
      assert.equal(await claim(firmA.job, other, "sam@example.com"), "admitted");
    });
  });

  test("HO-SEND 2374 one outcome per claim; neither table can be changed or emptied", async () => {
    await rolledBack({}, async () => {
      await fixtures();
      const own = await release(firmA.job, "sam@example.com");
      assert.equal(await claim(firmA.job, own, "sam@example.com"), "admitted");
      const email = await emailId(own);
      const outcome = (value, detail, emailRef = email) => refused(client, `INSERT INTO app.v2_pilot_close_email_outcome (tenant_id, job_id, email_id, outcome, detail)
        VALUES ($1,$2,$3,$4,$5)`, [t1, firmA.job, emailRef, value, detail]);
      assert.match(await outcome("sent", "brevo: has spaces"), /check constraint/u);
      assert.match(await outcome("delivered", "brevo:1"), /check constraint/u);
      assert.match(await outcome("sent", "brevo:1", id()), /foreign key/u);
      assert.equal(await outcome("sent", "brevo:21_January_2027"), "admitted");
      assert.match(await outcome("not_confirmed", "BREVO_503"), /duplicate key/u);
      for (const sql of ["UPDATE app.v2_pilot_close_email SET recipient_sha256=repeat('e',64)", "DELETE FROM app.v2_pilot_close_email",
        "UPDATE app.v2_pilot_close_email_outcome SET outcome='not_confirmed'", "DELETE FROM app.v2_pilot_close_email_outcome"]) {
        assert.notEqual(await refused(client, sql), "admitted", sql);
      }
    });
  });

  test("HO-SEND 2374 one email per version: a new link for the same version waits until the first is not confirmed, stuck 10 minutes, expired or superseded", async () => {
    await rolledBack({}, async () => {
      await fixtures();
      const first = await release(firmA.job, "sam@example.com");
      assert.equal(await claim(firmA.job, first, "sam@example.com"), "admitted");
      const again = await release(firmA.job, "sam@example.com");
      // The new release is the newer one, but the first email is still live and not answered "not confirmed".
      assert.match(await claim(firmA.job, again, "sam@example.com"), /V2_PILOT_CLOSE_EMAIL_ALREADY_SENT/u);
      await client.query(`INSERT INTO app.v2_pilot_close_email_outcome (tenant_id, job_id, email_id, outcome, detail)
        VALUES ($1,$2,$3,'not_confirmed','BREVO_503')`, [t1, firmA.job, await emailId(first)]);
      assert.equal(await claim(firmA.job, again, "sam@example.com"), "admitted", "after not confirmed, a new link may go");
      // A claim left with no answer for 10 minutes (the sender stopped mid-send) no longer holds the version.
      const stuck = await release(firmA.job, "sam@example.com", 3);
      assert.equal(await claim(firmA.job, stuck, "sam@example.com"), "admitted");
      const retry = await release(firmA.job, "sam@example.com", 3);
      assert.match(await claim(firmA.job, retry, "sam@example.com"), /V2_PILOT_CLOSE_EMAIL_ALREADY_SENT/u, "a fresh claim with no answer still holds");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("UPDATE app.v2_pilot_close_email SET claimed_at = claimed_at - interval '11 minutes' WHERE subject_id = $1", [stuck]);
      await client.query("SET LOCAL session_replication_role = origin");
      assert.equal(await claim(firmA.job, retry, "sam@example.com"), "admitted", "after 10 minutes with no answer, a new link may go");
      // Another version of the pack is its own email.
      const v2 = await release(firmA.job, "sam@example.com", 2);
      assert.equal(await claim(firmA.job, v2, "sam@example.com"), "admitted");
    });
  });

  test("HO-SEND 2374 U7: a corrected customer email gets its own link for the same version; the same address still waits", async () => {
    await rolledBack({}, async () => {
      await fixtures();
      // The first email went to a mistyped address, and the provider took it.
      const typo = await release(firmA.job, "sam@exmaple.com");
      assert.equal(await claim(firmA.job, typo, "sam@exmaple.com"), "admitted");
      await client.query(`INSERT INTO app.v2_pilot_close_email_outcome (tenant_id, job_id, email_id, outcome, detail)
        VALUES ($1,$2,$3,'sent','brevo:1')`, [t1, firmA.job, await emailId(typo)]);
      const corrected = await release(firmA.job, "sam@example.com");
      assert.equal(await claim(firmA.job, corrected, "sam@example.com"), "admitted", "the corrected address is a different email");
      // The corrected address's own email is now live, so a third tap to it waits as before.
      await client.query(`INSERT INTO app.v2_pilot_close_email_outcome (tenant_id, job_id, email_id, outcome, detail)
        VALUES ($1,$2,$3,'sent','brevo:2')`, [t1, firmA.job, await emailId(corrected)]);
      const again = await release(firmA.job, " Sam@Example.com");
      assert.match(await claim(firmA.job, again, " Sam@Example.com"), /V2_PILOT_CLOSE_EMAIL_ALREADY_SENT/u, "case and spaces don't make a new address");
    });
  });

  test("HO-SEND 2374 refused outside the pilot database: rehearsal never writes a claim or an outcome", async () => {
    await rolledBack({ pilot: false }, async () => {
      await fixtures();
      const own = await release(firmA.job, "sam@example.com");
      assert.match(await claim(firmA.job, own, "sam@example.com"), /V2_PILOT_CLOSE_EMAIL_PILOT_ONLY/u);
    });
  });

  test("HO-SEND 2374 firm separation: the runtime role sees only its own firm's claims and outcomes", async () => {
    await rolledBack({}, async () => {
      await fixtures();
      for (const [firm, recipient] of [[firmA, "sam@example.com"], [firmB, "jo@example.com"]]) {
        const own = await release(firm.job, recipient);
        assert.equal(await claim(firm.job, own, recipient), "admitted");
        await client.query("INSERT INTO app.v2_pilot_close_email_outcome (tenant_id, job_id, email_id, outcome, detail) VALUES ($1,$2,$3,'sent','brevo:x')",
          [t1, firm.job, await emailId(own)]);
      }
      // The session's firm, as the practice pool sets it, stubbed for this rolled-back probe.
      await client.query("CREATE OR REPLACE FUNCTION app.lp11_policy_tenant() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '11111111-1111-4111-8111-111111111111'::uuid $$");
      await client.query("CREATE OR REPLACE FUNCTION app.current_firm_profile_key() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'practice:' || current_setting('probe.firm', true) $$");
      const seen = async firm => {
        await client.query("SELECT set_config('probe.firm', $1, true)", [firm.digest]);
        await client.query("SET LOCAL ROLE jobguard_runtime");
        try {
          const jobs = [firmA.job, firmB.job];
          return [(await client.query("SELECT job_id FROM app.v2_pilot_close_email WHERE job_id = ANY($1) ORDER BY 1", [jobs])).rows.map(r => r.job_id),
            (await client.query("SELECT job_id FROM app.v2_pilot_close_email_outcome WHERE job_id = ANY($1) ORDER BY 1", [jobs])).rows.map(r => r.job_id)];
        } finally { await client.query("RESET ROLE"); }
      };
      assert.deepEqual(await seen(firmA), [[firmA.job], [firmA.job]]);
      assert.deepEqual(await seen(firmB), [[firmB.job], [firmB.job]]);
      // As the runtime role, firm A can't claim firm B's release, and can claim its own (the guard reads as the writer).
      const asFirm = async (firm, body) => {
        await client.query("SELECT set_config('probe.firm', $1, true)", [firm.digest]);
        await client.query("SET LOCAL ROLE jobguard_runtime");
        try { return await body(); } finally { await client.query("RESET ROLE"); }
      };
      const bRelease = await release(firmB.job, "jo2@example.com"), aRelease = await release(firmA.job, "sam2@example.com", 2);
      assert.notEqual(await asFirm(firmA, () => claim(firmB.job, bRelease, "jo2@example.com")), "admitted");
      assert.equal(await asFirm(firmA, () => claim(firmA.job, aRelease, "sam2@example.com")), "admitted");
    });
  });
}
