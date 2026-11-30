// Q99 V2-CUST-LINK: 2103 is main's customer-link code with one changed predicate, and nothing else.
// Runs with no database. The live-catalog half of the parity test is "Q99 parity" in tools/v2/seed.integration.test.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { customerLinkRoutines, expectedIssuerBody, expectedV2Body, issuerConjunct, issuerRoutine, mainDefinition, mainPredicate,
  v2Definition, v2Predicate } from "./v2/test/main-routines.mjs";

const migration = readFileSync(new URL("../packages/db/migrations/2103_v2_customer_link.sql", import.meta.url), "utf8");

test("Q99 parity: each 2103 body is main's latest body with only the database-name predicate changed", () => {
  for (const name of customerLinkRoutines) {
    const main = mainDefinition(name), v2 = v2Definition(name);
    assert.equal(v2.body, expectedV2Body(name), name);
    // Line by line: exactly one line differs, and it differs only by the predicate.
    const mainLines = main.body.split("\n"), v2Lines = v2.body.split("\n");
    assert.equal(v2Lines.length, mainLines.length, name);
    const changed = v2Lines.flatMap((line, index) => line === mainLines[index] ? [] : [index]);
    assert.equal(changed.length, 1, name);
    assert.equal(v2Lines[changed[0]], mainLines[changed[0]].replace(mainPredicate, v2Predicate), name);
  }
});

test("Q99 parity: each 2103 header is main's header, as CREATE OR REPLACE", () => {
  for (const name of customerLinkRoutines) {
    assert.equal(v2Definition(name).header,
      mainDefinition(name).header.replace(/^CREATE FUNCTION /u, "CREATE OR REPLACE FUNCTION "), name);
  }
});

test("Q99 parity: 2103's customer_portal_current is main's latest, with only the issuer recheck appended", () => {
  const main = mainDefinition(issuerRoutine), v2 = v2Definition(issuerRoutine);
  assert.equal(v2.header, main.header.replace(/^CREATE FUNCTION /u, "CREATE OR REPLACE FUNCTION "));
  assert.equal(v2.body, expectedIssuerBody());
  assert.equal(v2.body.slice(0, main.body.length), main.body);
  assert.equal(v2.body.slice(main.body.length), issuerConjunct);
});

test("Q99: 2103 is V2-gated, changes no owner, grants only on its own V2 objects, and leaves app.customer_portal_issuer alone", () => {
  assert.match(migration, /IF current_database\(\) <> 'jobguard_v2_local' OR NOT EXISTS \(\n\s+SELECT FROM pg_policy WHERE polrelid = 'app\.job'::regclass AND polname = 'v2_practice_firm'\n\s+\) THEN\n\s+RETURN;/u);
  assert.doesNotMatch(migration, /\b(ALTER FUNCTION|OWNER TO|SET (LOCAL )?ROLE|DROP)\b/u);
  // Every GRANT and REVOKE names only the issuer table or routines 2103 itself creates.
  const privileges = migration.match(/^\s*(GRANT|REVOKE)\b[^;]*;/gmu);
  assert.equal(privileges.length, 5);
  for (const statement of privileges) assert.match(statement, /\bON (FUNCTION )?app\.v2_customer_link_issuer(_immutable|_record|_current)?\b/u, statement);
  assert.doesNotMatch(migration, /customer_portal_issuer\(t uuid/u);
  for (const name of [...customerLinkRoutines, issuerRoutine]) {
    assert.equal(migration.split(`CREATE OR REPLACE FUNCTION ${name}(`).length, 2, name);
  }
});

test("Q99: every V2 grant needs its issuing builder, and the issuer table is firm-locked and append-only", () => {
  assert.match(migration, /CREATE OR REPLACE TRIGGER v2_customer_link_issuer_record AFTER INSERT ON app\.customer_portal_grant/u);
  assert.match(migration, /CREATE OR REPLACE TRIGGER v2_customer_link_issuer_immutable BEFORE UPDATE OR DELETE ON app\.v2_customer_link_issuer/u);
  assert.match(migration, /CREATE POLICY v2_practice_firm ON app\.v2_customer_link_issuer AS RESTRICTIVE/u);
  // The recorder verifies the builder's own linked credential and clears the setting before anything else.
  const record = migration.slice(migration.indexOf("FUNCTION app.v2_customer_link_issuer_record()"));
  assert.ok(record.indexOf("set_config('app.v2_link_issuer_credential', '', true)") < record.indexOf("linked_practice_authority(presented)"));
  // A grant with no recorded builder is not current.
  assert.match(migration, /IF NOT FOUND THEN RETURN false; END IF;/u);
});

test("Q99: the V2 predicate never turns NULL, so a NULL tenant can't skip the refusal", () => {
  // IS DISTINCT FROM keeps the expression true or false; '=' would make it NULL for a NULL tenant and the IF would pass.
  assert.match(v2Predicate, /t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid/u);
  assert.doesNotMatch(v2Predicate, /\bt\s*=/u);
});

test("Q99: the bootstrap applies 2103 after the firm lock and price book", () => {
  const bootstrap = readFileSync(new URL("./v2/bootstrap.mjs", import.meta.url), "utf8");
  const at = name => bootstrap.indexOf(name);
  assert.ok(at("2103_v2_customer_link.sql") > at("2047_v2_firm_lock_core.sql"));
  assert.ok(at("2103_v2_customer_link.sql") > at("2095_v2_price_book.sql"));
  assert.ok(at("2103_v2_customer_link.sql") < at("2019_automatic_chasing.sql"));
});
