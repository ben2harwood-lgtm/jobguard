// PILOT-FC-TERMS (migration 2376): a Final Check terms acceptance records which wording the firm read. On a pilot
// database it is 'pilot_final_check_terms.v1', set by the database whatever the caller sends; on rehearsal it stays NULL
// (the practice wording). Main's terms_version is untouched. Isolated real PostgreSQL, the same harness as CW-46 reset.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { freePort } from "../../packages/db/test/pool-test-utils.ts";

const migration = name => readFile(new URL(`../../packages/db/migrations/${name}.sql`, import.meta.url), "utf8");
const TERMS = "synthetic_final_check_terms.v1";

test("PILOT-FC-TERMS 2376 real PostgreSQL: the accepted wording is recorded by the database, pilot only", { timeout: 300_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "jobguard-pilot-fc-terms-"));
  const port = await freePort(60900, 100);
  const password = "pilot-fc-terms-isolated-test-only";
  const postgres = new EmbeddedPostgres({ databaseDir: directory, port, user: "postgres", password,
    persistent: false, createPostgresUser: process.getuid?.() === 0,
    initdbFlags: ["--lc-messages=C", "--encoding=UTF8"], onLog: () => undefined });
  let control, admin, client;
  try {
    await postgres.initialise();
    await postgres.start();
    const connection = { host: "127.0.0.1", port, user: "postgres", password, database: "jobguard_v2_local" };
    control = new Pool({ ...connection, database: "postgres", max: 1 });
    await control.query("CREATE DATABASE jobguard_v2_local");
    admin = new Pool({ ...connection, max: 2 });
    client = await admin.connect();
    const { provisionSyntheticSchema } = await import("../../packages/db/dist/demo-bootstrap.js");
    await provisionSyntheticSchema(client, "jobguard_v2_local", password);
    await client.query(await migration("2376_v2_pilot_final_check_terms_wording"));

    // One acceptance row, inside a rolled-back transaction, with whatever wording the
    // caller tries to set. Answers the wording the database kept.
    const accept = async (mode, callerWording) => {
      await client.query("BEGIN");
      try {
        await client.query("ALTER TABLE app.v2_deployment DISABLE TRIGGER v2_deployment_immutable");
        await client.query("DELETE FROM app.v2_deployment");
        await client.query("INSERT INTO app.v2_deployment(mode) VALUES ($1)", [mode]);
        await client.query("ALTER TABLE app.v2_deployment ENABLE TRIGGER v2_deployment_immutable");
        // The row's foreign keys are dropped inside this transaction only: the test is about the wording trigger.
        for (const { name } of (await client.query(`SELECT conname AS name FROM pg_constraint
          WHERE conrelid='app.final_check_terms_acceptance'::regclass AND contype='f'`)).rows)
          await client.query(`ALTER TABLE app.final_check_terms_acceptance DROP CONSTRAINT "${name}"`);
        const member = { tenant_id: "11111111-1111-4111-8111-111111111111", id: randomUUID() };
        const row = (await client.query(`INSERT INTO app.final_check_terms_acceptance
          (tenant_id,id,terms_version,accepting_membership_id,accepted_at,command_id,audit_event_id${callerWording === undefined ? "" : ",wording_version"})
          VALUES ($1,$2,$3,$4,clock_timestamp(),$5,$6${callerWording === undefined ? "" : ",$7"}) RETURNING terms_version, wording_version`,
          [member.tenant_id, randomUUID(), TERMS, member.id, randomUUID(), randomUUID(), ...(callerWording === undefined ? [] : [callerWording])])).rows[0];
        return row;
      } finally { await client.query("ROLLBACK"); }
    };

    await t.test("pilot: the acceptance records the pilot wording; the terms id stays main's", async () => {
      assert.deepEqual(await accept("pilot"), { terms_version: TERMS, wording_version: "pilot_final_check_terms.v1" });
    });
    await t.test("pilot: a caller can't say the practice wording was shown", async () => {
      assert.deepEqual(await accept("pilot", null), { terms_version: TERMS, wording_version: "pilot_final_check_terms.v1" });
    });
    await t.test("rehearsal: the practice wording (NULL), even if a caller claims the pilot one", async () => {
      assert.deepEqual(await accept("rehearsal"), { terms_version: TERMS, wording_version: null });
      assert.deepEqual(await accept("rehearsal", "pilot_final_check_terms.v1"), { terms_version: TERMS, wording_version: null });
    });
    await t.test("only the two known wordings can be stored, and running 2376 again changes nothing", async () => {
      const definition = async () => (await client.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint
        WHERE conname='final_check_terms_wording_version'`)).rows.map(r => r.d);
      const before = await definition();
      assert.equal(before.length, 1);
      assert.match(before[0], /pilot_final_check_terms\.v1/u);
      await client.query(await migration("2376_v2_pilot_final_check_terms_wording"));
      assert.deepEqual(await definition(), before);
      const triggers = (await client.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname='v2_final_check_terms_wording'`)).rows[0].n;
      assert.equal(triggers, 1);
    });
  } finally {
    if (client) { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    for (const pool of [admin, control]) pool?.on("error", () => undefined);
    await admin?.end().catch(() => undefined);
    await control?.end().catch(() => undefined);
    await postgres.stop().catch(() => undefined);
  }
});
