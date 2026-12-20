// C4 (H2 follow-ups, #1407 desktop Codex P2s): the backup-restore rehearsal's own checks, without a live stack.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PG_TOOLS, SEED_BOOTSTRAP_CAPTURE_ID, SEED_FIXTURE_ORPHAN_KEYS, pg16Tool, postgresMajor, unexpectedOrphanKeys }
  from "./v2/backup-restore-checks.mjs";

const key = (child, conname, rows = 1) => ({ child, conname, rows });

test("C4: only the named seed fixture orphans may be held; a fake extra orphan is refused by name", () => {
  const expected = SEED_FIXTURE_ORPHAN_KEYS.map(name => key(...name.split(" ")));
  assert.deepEqual(unexpectedOrphanKeys(expected), []);
  // A missing Q89 command receipt, or any other new broken key, is not exempt.
  const fake = key("app.v2_inbound_command_receipt", "v2_inbound_command_receipt_tenant_id_command_id_fkey", 2);
  assert.deepEqual(unexpectedOrphanKeys([...expected, fake]),
    ["app.v2_inbound_command_receipt v2_inbound_command_receipt_tenant_id_command_id_fkey (2 rows)"]);
  // The same constraint name on another table is a different key.
  assert.equal(unexpectedOrphanKeys([key("app.quote_version", "quote_send_tenant_id_outbox_action_id_fkey")]).length, 1);
});

test("C4: the rehearsal uses the named list and refuses any other broken key, even on the synthetic seed", () => {
  const source = readFileSync(new URL("./v2/backup-restore.test.mjs", import.meta.url), "utf8");
  assert.match(source, /unexpectedOrphanKeys\(original\.keys\.broken\)/u);
  assert.match(source, /seededBootstrap && marker\.fictional_people/u, "the seed marker is the bootstrap capture checked first");
});

test("C4: the client tools are pinned to PostgreSQL 16", () => {
  assert.equal(postgresMajor("pg_dump (PostgreSQL) 16.4 (Ubuntu 16.4-0ubuntu0.24.04.2)"), 16);
  assert.equal(postgresMajor("pg_restore (PostgreSQL) 17.2"), 17);
  assert.equal(postgresMajor("pg_dumpall (PostgreSQL) 16beta1"), 16);
  assert.equal(postgresMajor("not postgres"), null);
  assert.deepEqual(PG_TOOLS, ["pg_dump", "pg_dumpall", "pg_restore"]);
  assert.equal(pg16Tool("pg_restore", { exists: () => true }), "/usr/lib/postgresql/16/bin/pg_restore");
  assert.equal(pg16Tool("pg_restore", { exists: () => false }), "pg_restore");
});

test("C4: the seed marker names the bootstrap capture from seed.mjs", () => {
  const seed = readFileSync(new URL("./v2/seed.mjs", import.meta.url), "utf8");
  assert.match(seed, new RegExp(`const captureId = "${SEED_BOOTSTRAP_CAPTURE_ID}";`, "u"));
});
