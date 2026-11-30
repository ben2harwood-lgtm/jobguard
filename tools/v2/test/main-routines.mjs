// Q99 V2-CUST-LINK: main's latest definition of each customer-link routine, read from main's own migration files.
// The parity test and 2103 both lean on this, so 2103 can differ from main only where the predicate says.
import { readdirSync, readFileSync } from "node:fs";

const migrations = new URL("../../../packages/db/migrations/", import.meta.url);

/** The six routines 2103 redefines in the V2 database only (Q99 dry-check, 30 Nov). */
export const customerLinkRoutines = [
  "app.demo_issue_customer_link",
  "identity.customer_portal_use",
  "identity.customer_portal_quote",
  "app.lp11_open_customer_scope",
  "identity.extra_customer_use",
  "app.lp11_open_extra_customer",
];

/** Main's database-name predicate, exactly as main writes it, once per routine. */
export const mainPredicate = "current_database()<>'jobguard_synthetic_demo'";
/** 2103's predicate. It still refuses every other database, and in V2 it also needs the shared practice tenant. */
export const v2Predicate = "(current_database()<>'jobguard_synthetic_demo' AND (current_database()<>'jobguard_v2_local'" +
  " OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid))";

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

function statements(file, name) {
  const text = readFileSync(new URL(file, migrations), "utf8");
  const found = [];
  const head = new RegExp(`CREATE (?:OR REPLACE )?FUNCTION ${escape(name)}\\(`, "gu");
  for (let match = head.exec(text); match; match = head.exec(text)) {
    const as = /\bAS (\$[A-Za-z0-9_]*\$)/gu;
    as.lastIndex = match.index;
    const quote = as.exec(text);
    const close = text.indexOf(quote[1], quote.index + quote[0].length);
    const end = text.indexOf(";", close + quote[1].length);
    found.push({
      file,
      statement: text.slice(match.index, end + 1),
      header: text.slice(match.index, quote.index + quote[0].length),
      body: text.slice(quote.index + quote[0].length, close),
    });
  }
  return found;
}

/** Main's latest CREATE statement for the routine: the last one in migration order, below the V2 range. */
export function mainDefinition(name) {
  const files = readdirSync(migrations).filter(file => /^0\d{3}_.*\.sql$/u.test(file)).sort();
  const all = files.flatMap(file => statements(file, name));
  if (all.length === 0) throw new Error(`no main definition for ${name}`);
  return all.at(-1);
}

/** The definitions 2103 carries, read from 2103 itself. */
export function v2Definition(name, file = "2103_v2_customer_link.sql") {
  const all = statements(file, name);
  if (all.length !== 1) throw new Error(`2103 must define ${name} exactly once`);
  return all[0];
}

/** What 2103's body must be: main's latest body with only the predicate swapped. */
export function expectedV2Body(name) {
  const { body } = mainDefinition(name);
  if (body.split(mainPredicate).length !== 2) throw new Error(`${name}: main's predicate must appear exactly once`);
  return body.replace(mainPredicate, v2Predicate);
}

/** Q99 round 1 (desktop review P1 #1): main's grant check, which 2103 extends in V2 with the issuing builder's recheck. */
export const issuerRoutine = "app.customer_portal_current";
/** The one conjunct 2103 appends to main's customer_portal_current. Nothing else in its body changes. */
export const issuerConjunct = " AND app.v2_customer_link_issuer_current(g)\n";

/** What 2103's customer_portal_current body must be: main's latest body with the issuer conjunct appended. */
export function expectedIssuerBody() {
  const { body } = mainDefinition(issuerRoutine);
  if (!body.endsWith("\n")) throw new Error(`${issuerRoutine}: main's body must end with a newline`);
  return body + issuerConjunct;
}
