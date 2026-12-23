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

/** CL-04 (2262): the one block 2262 adds to 2103's identity.customer_portal_use, just before the link check. */
export const signoutRoutine = "identity.customer_portal_use";
export const signoutAnchor = " IF g.id IS NULL OR NOT app.customer_portal_current(g) THEN";
export const signoutBlock = ` -- CL-04 (V2 only): signing out needs only the customer's own live session, never a current link, so a kept cookie
 -- can't work again when the link's issuer, quote or practice session comes back.
 IF operation='signout' AND s.id IS NOT NULL AND s.revoked_at IS NULL AND s.expires_at>ts THEN
  UPDATE app.customer_portal_session SET revoked_at=ts WHERE tenant_id=t AND id=s.id;
  PERFORM app.customer_portal_audit(t,s.id,'signed_out');
  IF opened THEN PERFORM app.lp11_close_customer_scope(); END IF;
  RETURN jsonb_build_object('version','customer-session.v1','jobId',j,'customerId',c,'companyId',g.company_id);
 END IF;
`;

/** What the live V2 body must be after 2262: 2103's body, plus the CL-04 sign-out block for customer_portal_use. */
/** CW-47 (2348): the one condition 2348 changes in customer_portal_use, so a pilot emailed link opens again while it lasts. */
export const pilotReopenOld = "  IF g.consumed_at IS NOT NULL OR g.expires_at<=ts";
export const pilotReopenNew = `  -- CW-47: a pilot quote link from the builder's email opens again until it ends (30 days, withdrawn or superseded);
  -- every other link stays one use.
  IF (g.consumed_at IS NOT NULL AND NOT app.v2_pilot_emailed_grant(g)) OR g.expires_at<=ts`;

/** CW-47 (2348): the same one condition in app.lp11_open_customer_scope's redeem branch, so the scope opens for that link. */
export const scopeRoutine = "app.lp11_open_customer_scope";
export const scopeReopenOld = "    AND rowdata.revoked_at IS NULL AND rowdata.consumed_at IS NULL AND rowdata.expires_at>clock_timestamp();\n";
export const scopeReopenNew = "    -- CW-47: an emailed pilot link may be opened again while it lasts; every other link stays one use.\n" +
  "    AND rowdata.revoked_at IS NULL AND (rowdata.consumed_at IS NULL OR app.v2_pilot_emailed_grant(rowdata)) AND rowdata.expires_at>clock_timestamp();\n";

/** What the live V2 body must be: 2103's body, plus 2262's CL-04 sign-out block and 2348's CW-47 condition for customer_portal_use and lp11_open_customer_scope. */
export function expectedLiveBody(name) {
  const body = expectedV2Body(name);
  if (name === scopeRoutine) {
    if (body.split(scopeReopenOld).length !== 2) throw new Error(`${name}: the redeem check must appear exactly once`);
    return body.replace(scopeReopenOld, scopeReopenNew);
  }
  if (name !== signoutRoutine) return body;
  if (body.split(signoutAnchor).length !== 2) throw new Error(`${name}: the link check must appear exactly once`);
  const signout = body.replace(signoutAnchor, signoutBlock + signoutAnchor);
  if (signout.split(pilotReopenOld).length !== 2) throw new Error(`${name}: the redeem check must appear exactly once`);
  return signout.replace(pilotReopenOld, pilotReopenNew);
}
