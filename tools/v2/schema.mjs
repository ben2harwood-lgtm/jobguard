import { readFileSync } from "node:fs";
import { runMigrations } from "../../apps/api/node_modules/graphile-worker/dist/index.js";
import { provisionSyntheticSchema } from "../../packages/db/dist/demo-bootstrap.js";
import { lateV2Migrations } from "./migration-order.mjs";
import { database } from "./settings.mjs";

// P1c: the V2 schema step, shared by the rehearsal bootstrap (bootstrap.mjs, which then seeds) and the pilot
// bootstrap (pilot-bootstrap.mjs, which never seeds). Roles, logins, graphile's own tables and every V2 migration:
// no deployment marker, no fictional firm. The caller has verified the physical server and holds the bootstrap lock.

/** The rehearsal stack's fixed local logins (unchanged since the first V2 bootstrap). Pilot never uses these. */
export const rehearsalLogins = Object.freeze({
  identity: "v2-local-identity-only", actions: "v2-local-actions-only",
  queue: "v2-local-queue-only", shadow: "v2-local-shadow-only",
});

const PRINCIPAL_START = "  -- Existing linked practice commands require their fixed internal principal.\n";
const PRINCIPAL_END = "END\n$v2$;";
const PRINCIPAL_ROWS = [
  "INSERT INTO control_plane.tenant(id) VALUES ('11111111-1111-4111-8111-111111111111') ON CONFLICT DO NOTHING;",
  "INSERT INTO identity.identity_user(id) VALUES ('d1500000-0000-4000-8000-000000000001') ON CONFLICT DO NOTHING;",
  "INSERT INTO app.account(id, tenant_id, name)",
  "INSERT INTO app.membership(id, tenant_id, account_id, identity_user_id, role)",
];

/**
 * 2001 is schema (routine fences retargeted to the V2 database, practice-firm policies) plus, at its end, the
 * rehearsal's fixed linked-practice principal (a tenant, user, account and owner membership). Pilot keeps the schema
 * and drops exactly that principal block: pilot has no linked practice (2276), and its database must start empty.
 * Refuses unless the block is the one reviewed here, so an edited 2001 can't slip other statements through.
 */
export function withoutPracticePrincipal(sql) {
  const start = sql.indexOf(PRINCIPAL_START);
  const end = sql.lastIndexOf(PRINCIPAL_END);
  if (start < 0 || end < start || sql.indexOf(PRINCIPAL_START, start + 1) >= 0) throw new Error("2001's practice principal block has changed; pilot refused");
  const block = sql.slice(start, end);
  const statements = block.split("\n").filter(line => /^\s*INSERT\b/u.test(line)).map(line => line.trim());
  if (JSON.stringify(statements) !== JSON.stringify(PRINCIPAL_ROWS) || (block.match(/;/gu) ?? []).length !== PRINCIPAL_ROWS.length) {
    throw new Error("2001's practice principal block has changed; pilot refused");
  }
  return sql.slice(0, start) + sql.slice(end);
}

const literal = value => `'${String(value).replaceAll("'", "''")}'`;

/**
 * @param {import("pg").PoolClient} client  the migration owner's connection
 * @param {{ runtimePassword: string, logins: { identity: string, actions: string, queue: string, shadow: string },
 *   graphileUrl: string, practicePrincipal: boolean }} options
 * @returns {Promise<number>} the common schema's migration count
 */
export async function provisionV2Schema(client, { runtimePassword, logins, graphileUrl, practicePrincipal }) {
  // The common schema bootstrap requires the shadow group to have no ordinary
  // holder during setup. Only the V2-created login is detached on restart.
  await client.query(`DO $$ BEGIN IF EXISTS (SELECT FROM pg_roles WHERE rolname='jobguard_v2_shadow') THEN
    REVOKE jobguard_shadow FROM jobguard_v2_shadow;
  END IF; END $$`);
  const migrations = await provisionSyntheticSchema(client, database, runtimePassword);
  // Each V2 login is created once, and its password is (re)set to the caller's on every run: the rehearsal's fixed
  // local passwords (unchanged behaviour), or the pilot deployment's own secrets.
  await client.query(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='jobguard_v2_actions') THEN CREATE ROLE jobguard_v2_actions LOGIN; END IF;
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='jobguard_v2_queue') THEN CREATE ROLE jobguard_v2_queue LOGIN; END IF;
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='jobguard_v2_shadow') THEN CREATE ROLE jobguard_v2_shadow LOGIN; END IF;
    END $$;
    ALTER ROLE jobguard_identity LOGIN PASSWORD ${literal(logins.identity)};
    ALTER ROLE jobguard_v2_actions LOGIN PASSWORD ${literal(logins.actions)};
    ALTER ROLE jobguard_v2_queue LOGIN PASSWORD ${literal(logins.queue)};
    ALTER ROLE jobguard_v2_shadow LOGIN PASSWORD ${literal(logins.shadow)};
    GRANT jobguard_worker TO jobguard_v2_actions;
    GRANT jobguard_infrastructure TO jobguard_v2_queue;
    GRANT jobguard_shadow TO jobguard_v2_shadow;
    GRANT CREATE ON DATABASE "${database}" TO jobguard_v2_queue;
  `);
  try {
    await runMigrations({ connectionString: graphileUrl });
  } finally {
    await client.query(`REVOKE CREATE ON DATABASE "${database}" FROM jobguard_v2_queue`);
  }
  const practiceQuote = readFileSync(new URL("./migrations/2001_practice_quote.sql", import.meta.url), "utf8");
  await client.query(practicePrincipal ? practiceQuote : withoutPracticePrincipal(practiceQuote));
  await client.query(readFileSync(new URL("../../packages/db/migrations/2002_v2_work_plan.sql", import.meta.url), "utf8"));
  await client.query(readFileSync(new URL("../../packages/db/migrations/2003_v2_work_plan_edits.sql", import.meta.url), "utf8"));
  await client.query(readFileSync(new URL("../../packages/db/migrations/2004_v2_plan_disposition.sql", import.meta.url), "utf8"));
  // V2-K5A: payment schedule working records only.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2138_v2_payment_schedule.sql", import.meta.url), "utf8"));
  await client.query(readFileSync(new URL("../../packages/db/migrations/2020_v2_plan_variation_scope.sql", import.meta.url), "utf8"));
  // V2-K2A: reserved calendar link migration.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2091_v2_calendar_feed.sql", import.meta.url), "utf8"));
  await client.query(readFileSync(new URL("../../packages/db/migrations/2076_v2_measurement.sql", import.meta.url), "utf8"));
  // V2-PX photo lock (2025): evidence and photo rows follow the firm's job visibility.
  await client.query(readFileSync(new URL("./migrations/2025_v2_evidence_firm_lock.sql", import.meta.url), "utf8"));
  // V2-C3C crew records (2027).
  await client.query(readFileSync(new URL("../../packages/db/migrations/2027_v2_crew_contact.sql", import.meta.url), "utf8"));
  // V2-F8 who was on site today (2061), after the crew records it checks. Rule 30: stays above FL-6's 2054 line.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2061_v2_site_attendance.sql", import.meta.url), "utf8"));
  // Q06 V2-K9: after the work-plan, photo lock, crew and site attendance migrations.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2068_v2_rams_draft.sql", import.meta.url), "utf8"));
  // Q81 V2-AUTH-1: the linked builder's proof requirement read, and the firm lock on stage completions (2136).
  await client.query(readFileSync(new URL("../../packages/db/migrations/2136_v2_job_proof_requirement.sql", import.meta.url), "utf8"));
  // V2-AUTH-1 review: the firm lock on the watchdog command tables the linked proof commands write (2137).
  await client.query(readFileSync(new URL("../../packages/db/migrations/2137_v2_watchdog_command_firm_lock.sql", import.meta.url), "utf8"));
  // V2-K5A-2: custom-task triggers and frozen due amounts.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2139_v2_payment_stage_due.sql", import.meta.url), "utf8"));
  // V2-K5B-1: stage invoice drafts (2140), after their frozen stages.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2140_v2_stage_invoice_draft.sql", import.meta.url), "utf8"));
  await client.query(readFileSync(new URL("../../packages/db/migrations/2107_v2_crew_brief.sql", import.meta.url), "utf8"));
  // V2-FL-1 firm lock on the V2 core tables (2047).
  await client.query(readFileSync(new URL("./migrations/2047_v2_firm_lock_core.sql", import.meta.url), "utf8"));
  // V2-D1 measurement firm lock (2059).
  await client.query(readFileSync(new URL("./migrations/2059_v2_measurement_firm_lock.sql", import.meta.url), "utf8"));
  await client.query(readFileSync(new URL("../../packages/db/migrations/2079_v2_materials_enquiry.sql", import.meta.url), "utf8"));
  // V2-E3: separate stock deliveries (2126), after D3 material lines.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2126_v2_stock.sql", import.meta.url), "utf8"));
  // V2-F1: builder-recorded trade progress (2278), after the work plan and scope identity.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2278_v2_task_progress.sql", import.meta.url), "utf8"));
  // V2-D4 crew brief firm lock (2060).
  await client.query(readFileSync(new URL("./migrations/2060_v2_crew_brief_firm_lock.sql", import.meta.url), "utf8"));
  // V2-Q92 the firm's price book (2095), after the firm lock.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2095_v2_price_book.sql", import.meta.url), "utf8"));
  // V2-Q93 a quote line can say its rate came from the price book (2117), after the book.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2117_v2_price_book_provenance.sql", import.meta.url), "utf8"));
  // Q99 V2-CUST-LINK (2103): main's six customer-link routines, with only their database-name predicate widened.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2103_v2_customer_link.sql", import.meta.url), "utf8"));
  // V2-K4: local-only chasing tables, after the checked V2 boundary.
  await client.query(readFileSync(new URL("./migrations/2019_automatic_chasing.sql", import.meta.url), "utf8"));
  // Q89 V2-FL-JOB: app.job's firm lock closes imported jobs to other firms (2106), after every lock that reaches it.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2106_v2_job_firm_owned_import.sql", import.meta.url), "utf8"));
  // V2 seed speed (2135): 2106's walk and firm key, same answers with fewer calls. Straight after 2106.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2135_v2_firm_policy_speed.sql", import.meta.url), "utf8"));
  // V2-SQ-E quote laid out by room (2113).
  await client.query(readFileSync(new URL("../../packages/db/migrations/2113_v2_quote_section.sql", import.meta.url), "utf8"));
  // V2-EXTRAS-GUARD (2116): Extras' price, approve and withdraw refuse a closed job, and a re-price of an extra a choice withdrew.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2116_v2_extras_guard.sql", import.meta.url), "utf8"));
  // V2-E1 open facts (2124) and their firm lock (2125).
  await client.query(readFileSync(new URL("../../packages/db/migrations/2124_v2_open_fact.sql", import.meta.url), "utf8"));
  await client.query(readFileSync(new URL("./migrations/2125_v2_open_fact_firm_lock.sql", import.meta.url), "utf8"));
  // V2-K3: append-only weekly snapshots and local inbox.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2142_v2_friday_update.sql", import.meta.url), "utf8"));
  // LP11-SCOPE-DEADLOCK (2145): main's worker-scope open, with a cleanup that skips rows another worker holds.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2145_v2_worker_scope_cleanup.sql", import.meta.url), "utf8"));
  // V2-E2 fact replies (2158) and their firm lock (2159).
  await client.query(readFileSync(new URL("../../packages/db/migrations/2158_v2_fact_reply.sql", import.meta.url), "utf8"));
  await client.query(readFileSync(new URL("./migrations/2159_v2_fact_reply_firm_lock.sql", import.meta.url), "utf8"));
  // V2-K8 hire records (2176), firm-locked in the same migration.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2176_v2_hire.sql", import.meta.url), "utf8"));
  // V2-K6A inbound fixture routing (2184), after K8 2176; app.v2_inbound_item locks its firm_key (FL-K6).
  await client.query(readFileSync(new URL("./migrations/2184_v2_inbound_mail.sql", import.meta.url), "utf8"));
  // V2-DV1 diary notes the customer can see (2185), after K6A (2184).
  await client.query(readFileSync(new URL("../../packages/db/migrations/2185_v2_diary_share.sql", import.meta.url), "utf8"));
  // V2-FL-2 money, extras and final-account firm lock (2189), after 2106's job rule it reuses for mixed invoices.
  await client.query(readFileSync(new URL("./migrations/2189_v2_firm_lock_money.sql", import.meta.url), "utf8"));
  // V2-E7 fact reminders (2191) and their firm lock (2192).
  await client.query(readFileSync(new URL("../../packages/db/migrations/2191_v2_fact_reminder.sql", import.meta.url), "utf8"));
  await client.query(readFileSync(new URL("./migrations/2192_v2_fact_reminder_firm_lock.sql", import.meta.url), "utf8"));
  // V2-G1: main's QW-4 snag list with a V2-local job check and the firm lock (2193), then the snag register (2194).
  await client.query(readFileSync(new URL("../../packages/db/migrations/2193_v2_snag_list.sql", import.meta.url), "utf8"));
  await client.query(readFileSync(new URL("../../packages/db/migrations/2194_v2_snag_register.sql", import.meta.url), "utf8"));
  // V2-DF-7 spoken-quote questions as open facts (2212), after E1 (2124/2125); firm-locked in the same migration.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2212_v2_open_fact_spoken_quote.sql", import.meta.url), "utf8"));
  // V2-B1A walk session record (2217), after DF-7 2212; its firm lock follows FL-1's rule.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2217_v2_walk_record.sql", import.meta.url), "utf8"));
  // V2-E6: the applied-swap record (2220), after E2 whose reply request it makes.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2220_v2_swap_tell.sql", import.meta.url), "utf8"));
  // Q131 SQ-XCHK shared daily AI spend counter (2221): runtime reaches it only through reserve/settle.
  await client.query(readFileSync(new URL("./migrations/2221_v2_ai_spend_day.sql", import.meta.url), "utf8"));
  // Q74 V2-G6A (2222): main's close-out routines, with only their database-name predicate widened, and V2's proof resolver.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2222_v2_close_out_authority.sql", import.meta.url), "utf8"));
  // Q74 V2-G6A (2223): main's Final Check terms event is read by the firm whose acceptance wrote it, and no other.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2223_v2_terms_event_firm.sql", import.meta.url), "utf8"));
  // Q74 V2-G6A B2 (2229): the live-namespace check V2's Final Check photo source read uses, after 2222.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2229_v2_final_check_photo_namespace.sql", import.meta.url), "utf8"));
  // V2-E8: tomorrow's crew lists, sent to the local catcher only (2230).
  await client.query(readFileSync(new URL("../../packages/db/migrations/2230_v2_crew_day_list.sql", import.meta.url), "utf8"));
  // V2-DF-12 keeping and deleting job data (2238): deed answer, saved-words erasure, firm-locked in the same migration.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2238_v2_data_keeping.sql", import.meta.url), "utf8"));
  // Q144 DF-13: words said for an extra, kept as a firm-locked spoken capture source (2247).
  await client.query(readFileSync(new URL("../../packages/db/migrations/2247_v2_variation_spoken_capture.sql", import.meta.url), "utf8"));
  // V2 FL-03 receipt line allocation firm lock (2263): its run's invoice and its own line job, after 2189.
  await client.query(readFileSync(new URL("./migrations/2263_v2_receipt_line_allocation_firm_lock.sql", import.meta.url), "utf8"));
  // Q154 FINAL-CHECK-KEY (2270): main's Final Check answer, with its receipt keyed per job and item, so a second item can be answered.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2270_v2_final_check_disposition_key.sql", import.meta.url), "utf8"));
  // V2-DF-3: crew working days and days off (2277), after the crew records (2027) it references.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2277_v2_crew_availability.sql", import.meta.url), "utf8"));
  // Q154B CLOSED-JOB-ANSWER (2291): a closed job takes no new Final Check answer or catch; a true replay still returns. After 2270.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2291_v2_final_check_closed_job.sql", import.meta.url), "utf8"));
  // V2-G2 handover pack versions (2295), after the snag register it reads.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2295_v2_handover_version.sql", import.meta.url), "utf8"));
  // V2-G3 handover release by link and acknowledgement (2296), after 2295.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2296_v2_handover_release.sql", import.meta.url), "utf8"));
  // Q151 V2-DF-6a imported customers (2303): the firm that imported a customer sees it with no job yet. It redefines
  // 2106's party rule and 2184's audit firm resolver, so it runs after both.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2303_v2_imported_party.sql", import.meta.url), "utf8"));
  // Q133 V2 VAT safety gate (2307): the firm's VAT registration and each issue's standard-rated answers, firm-locked.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2307_v2_vat_gate.sql", import.meta.url), "utf8"));
  // Q150 per-firm invoice number run (2308), after 2222's V2 final invoice routine, which it switches to the firm's run.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2308_v2_invoice_number_run.sql", import.meta.url), "utf8"));
  // H1 AU-01 (2314): the audit firm resolver reads its own firm's tenant's crew, rate and inbound rows, after K6A (2184).
  await client.query(readFileSync(new URL("../../packages/db/migrations/2314_v2_audit_firm_resolver_read.sql", import.meta.url), "utf8"));
  // H1 FI-01 (2320): runtime can't ask the job rule about any id; the receipt check reads the receipt itself.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2320_v2_job_existence_oracle.sql", import.meta.url), "utf8"));
  // H1 IP-01 (2321), after 2303: import ownership only through a definer that refuses a party another firm reaches.
  await client.query(readFileSync(new URL("../../packages/db/migrations/2321_v2_imported_party_record.sql", import.meta.url), "utf8"));
  // THE LIST ABOVE IS CLOSED (merge-speed fix 1, 13 Dec 2026). Do not add a line for a new V2 migration: every V2
  // migration not listed above runs here, after the list, in number order (tools/v2/migration-order.mjs). A migration
  // that must follow another new one says so in a header line "-- v2-after: <stem>" and carries the higher number.
  for (const migration of lateV2Migrations()) await client.query(migration.sql);
  return migrations;
}
