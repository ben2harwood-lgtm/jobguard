// Merge-speed fix 1 (Ben, 13 Dec 2026): V2 migration numbers that never need renumbering.
//
// V2 migrations never ran in number order: the checked bootstrap's schema step (tools/v2/schema.mjs, shared by the
// rehearsal and pilot bootstraps since P1c; it was in tools/v2/bootstrap.mjs) runs its own explicit list
// on every start, and in the shared runner (packages/db/src/migrate.ts) each V2 file is a no-op outside the V2
// rehearsal database. So a V2 number only has to be unique; it never had to be above the base's highest. Requiring
// that made every landing push every other migration PR to renumber, catch up, and rerun the 2-3 hour seed.
//
// From now on:
// - The bootstrap's explicit list is CLOSED at LISTED_V2_MIGRATIONS below. Never add to it, reorder it or edit it.
// - Every other V2 migration ("late") is discovered from packages/db/migrations (2xxx files carrying the V2 gate) and
//   tools/v2/migrations, and runs after the closed list, in number order. A builder takes the next free number from
//   the register, and keeps it: another PR landing first never forces a renumber.
// - A late migration that must run after another late one names it in a header line:  -- v2-after: 2310_v2_example
//   The named migration must have a LOWER number (so number order is the run order everywhere: fresh, upgraded,
//   shared runner and bootstrap). Two late migrations that define the same function, view, trigger or policy must be
//   ordered this way, or v2MigrationOrderProblems refuses them (the PR's CI fails, it never silently picks a winner).
import { readFileSync, readdirSync } from "node:fs";
import { isWhollyGatedV2, mentionsV2Database } from "./migration-gate.mjs";

export const V2_GATE = "current_database() <> 'jobguard_v2_local'";
const V2_FILE = /^(2\d{3})_[a-z0-9_]+\.sql$/u;
const AFTER = /^--\s*v2-after:\s*(.+)$/gmu;

/** The bootstrap's explicit list as it stood when it was closed (13 Dec 2026, after Q151 2303; Q133 2307, Q150 2308, H1 AU-01 2314, H1 FI-01 2320 and H1 IP-01 2321 landed with lines before it closed). Never edit. */
export const LISTED_V2_MIGRATIONS = Object.freeze([
  "2001_practice_quote.sql",
  "2002_v2_work_plan.sql",
  "2003_v2_work_plan_edits.sql",
  "2004_v2_plan_disposition.sql",
  "2138_v2_payment_schedule.sql",
  "2020_v2_plan_variation_scope.sql",
  "2091_v2_calendar_feed.sql",
  "2076_v2_measurement.sql",
  "2025_v2_evidence_firm_lock.sql",
  "2027_v2_crew_contact.sql",
  "2061_v2_site_attendance.sql",
  "2068_v2_rams_draft.sql",
  "2136_v2_job_proof_requirement.sql",
  "2137_v2_watchdog_command_firm_lock.sql",
  "2139_v2_payment_stage_due.sql",
  "2140_v2_stage_invoice_draft.sql",
  "2107_v2_crew_brief.sql",
  "2047_v2_firm_lock_core.sql",
  "2059_v2_measurement_firm_lock.sql",
  "2079_v2_materials_enquiry.sql",
  "2126_v2_stock.sql",
  "2278_v2_task_progress.sql",
  "2060_v2_crew_brief_firm_lock.sql",
  "2095_v2_price_book.sql",
  "2117_v2_price_book_provenance.sql",
  "2103_v2_customer_link.sql",
  "2019_automatic_chasing.sql",
  "2106_v2_job_firm_owned_import.sql",
  "2135_v2_firm_policy_speed.sql",
  "2113_v2_quote_section.sql",
  "2116_v2_extras_guard.sql",
  "2124_v2_open_fact.sql",
  "2125_v2_open_fact_firm_lock.sql",
  "2142_v2_friday_update.sql",
  "2145_v2_worker_scope_cleanup.sql",
  "2158_v2_fact_reply.sql",
  "2159_v2_fact_reply_firm_lock.sql",
  "2176_v2_hire.sql",
  "2184_v2_inbound_mail.sql",
  "2185_v2_diary_share.sql",
  "2189_v2_firm_lock_money.sql",
  "2191_v2_fact_reminder.sql",
  "2192_v2_fact_reminder_firm_lock.sql",
  "2193_v2_snag_list.sql",
  "2194_v2_snag_register.sql",
  "2212_v2_open_fact_spoken_quote.sql",
  "2217_v2_walk_record.sql",
  "2220_v2_swap_tell.sql",
  "2221_v2_ai_spend_day.sql",
  "2222_v2_close_out_authority.sql",
  "2223_v2_terms_event_firm.sql",
  "2229_v2_final_check_photo_namespace.sql",
  "2230_v2_crew_day_list.sql",
  "2238_v2_data_keeping.sql",
  "2247_v2_variation_spoken_capture.sql",
  "2263_v2_receipt_line_allocation_firm_lock.sql",
  "2270_v2_final_check_disposition_key.sql",
  "2277_v2_crew_availability.sql",
  "2291_v2_final_check_closed_job.sql",
  "2295_v2_handover_version.sql",
  "2296_v2_handover_release.sql",
  "2303_v2_imported_party.sql",
  "2307_v2_vat_gate.sql",
  "2308_v2_invoice_number_run.sql",
  "2314_v2_audit_firm_resolver_read.sql",
  "2320_v2_job_existence_oracle.sql",
  "2321_v2_imported_party_record.sql",
]);

/** File names the bootstrap source loads explicitly with readFileSync(new URL(...)). */
export function listedInBootstrap(source) {
  return [...source.matchAll(/new URL\("(?:\.\/migrations\/|\.\.\/\.\.\/packages\/db\/migrations\/)(\d{4}_[a-z0-9_]+\.sql)"/gu)].map((m) => m[1]);
}

/** Every function, view, trigger and policy a migration creates or replaces, as "kind:name" (policies: "policy:table.name"). */
export function definedObjects(sql) {
  const found = new Set();
  const text = sql.replace(/--[^\n]*/gu, "");
  for (const m of text.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([\w."]+)\s*\(/giu)) found.add(`function:${m[1].replaceAll('"', "").toLowerCase()}`);
  for (const m of text.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+([\w."]+)/giu)) found.add(`view:${m[1].replaceAll('"', "").toLowerCase()}`);
  for (const m of text.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\s+([\w"]+)[\s\S]*?\bON\s+([\w."]+)/giu)) found.add(`trigger:${m[2].replaceAll('"', "").toLowerCase()}.${m[1].replaceAll('"', "").toLowerCase()}`);
  for (const m of text.matchAll(/CREATE\s+POLICY\s+([\w"]+)\s+ON\s+([\w."]+)/giu)) found.add(`policy:${m[2].replaceAll('"', "").toLowerCase()}.${m[1].replaceAll('"', "").toLowerCase()}`);
  return found;
}

/** Stems a migration declares it runs after (header lines "-- v2-after: 2310_v2_example, 2311_v2_other"). */
export function declaredAfter(sql) {
  return [...sql.matchAll(AFTER)].flatMap((m) => m[1].split(/[\s,]+/u)).filter(Boolean).map((stem) => stem.replace(/\.sql$/u, ""));
}

const stemOf = (name) => name.replace(/\.sql$/u, "");
const numberOf = (name) => Number(name.slice(0, 4));
const dirOf = (name, late) => late.find((m) => m.name === name)?.dir ?? "packages";

/**
 * migrations: [{ name, sql, dir }] for every late migration (not in the closed list); dir is "packages" or "tools".
 * Returns problems; empty means the number order is a safe run order.
 *
 * A late file in packages/db/migrations ALSO runs in the shared runner (migrate.ts), which the bootstrap calls before
 * this list on every start: on an upgraded V2 database its gate lets it run there first, in number order, before any
 * tools/v2/migrations file exists. So it may depend (v2-after) only on listed migrations or lower-numbered packages
 * files, never on a late tools/v2/migrations file. A migration that needs one belongs in tools/v2/migrations itself.
 */
export function v2MigrationOrderProblems(migrations, listed = LISTED_V2_MIGRATIONS) {
  const problems = [];
  const numbers = new Map(listed.map((name) => [name.slice(0, 4), name]));
  const late = [...migrations].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const known = new Set([...listed, ...late.map((m) => m.name)].map(stemOf));
  for (const { name } of late) {
    if (!V2_FILE.test(name)) { problems.push(`${name}: a V2 migration is named 2NNN_lowercase_name.sql`); continue; }
    const clash = numbers.get(name.slice(0, 4));
    if (clash && clash !== name) problems.push(`${name} shares number ${name.slice(0, 4)} with ${clash}; take the next free number from the register`);
    numbers.set(name.slice(0, 4), name);
  }
  const defined = new Map();
  for (const { name, sql } of late) {
    const after = declaredAfter(sql);
    for (const stem of after) {
      if (!known.has(stem)) problems.push(`${name} says v2-after ${stem}, which is not a V2 migration`);
      else if (numberOf(stem) >= numberOf(name) && late.some((m) => stemOf(m.name) === stem)) {
        problems.push(`${name} must run after ${stem} but has a lower number; take a number above ${stem.slice(0, 4)}`);
      }
      const target = late.find((m) => stemOf(m.name) === stem);
      if (target && dirOf(name, late) === "packages" && target.dir === "tools") {
        problems.push(`${name} (packages/db/migrations) says v2-after ${stem}, a tools/v2/migrations file; the shared runner runs ${name} before the bootstrap runs ${stem} on an upgraded V2 database, so move ${name} to tools/v2/migrations`);
      }
    }
    for (const object of definedObjects(sql)) {
      for (const earlier of defined.get(object) ?? []) {
        if (!after.includes(stemOf(earlier))) {
          problems.push(`${name} and ${earlier} both define ${object}; ${name} runs last and wins, so it must contain both changes and say "-- v2-after: ${stemOf(earlier)}"`);
        }
      }
      defined.set(object, [...(defined.get(object) ?? []), name]);
    }
  }
  return problems;
}

/** The late V2 migrations under the two directories, as { name, url, sql }, in run order. Throws on any problem. */
export function lateV2Migrations({
  packagesDir = new URL("../../packages/db/migrations/", import.meta.url),
  toolsDir = new URL("./migrations/", import.meta.url),
  bootstrapSource = readFileSync(new URL("./schema.mjs", import.meta.url), "utf8"),
} = {}) {
  const listed = listedInBootstrap(bootstrapSource);
  if (JSON.stringify(listed) !== JSON.stringify(LISTED_V2_MIGRATIONS)) {
    throw new Error("The bootstrap's explicit V2 migration list is closed (merge-speed fix 1). Do not add, remove or reorder its entries; a new V2 migration is discovered by number. See tools/v2/migration-order.mjs.");
  }
  const listedSet = new Set(listed);
  const read = (dir, name, where) => ({ name, dir: where, url: new URL(name, dir), sql: readFileSync(new URL(name, dir), "utf8") });
  const unlisted = readdirSync(packagesDir).filter((name) => V2_FILE.test(name) && !listedSet.has(name)).map((name) => read(packagesDir, name, "packages"));
  const malformed = unlisted.filter((m) => !isWhollyGatedV2(m.sql) && mentionsV2Database(m.sql)).map((m) => m.name);
  if (malformed.length) throw new Error(`V2 migration order refused:\n${malformed.join(", ")} name the V2 database but are not wholly gated (tools/v2/migration-gate.mjs)`);
  const fromPackages = unlisted.filter((m) => isWhollyGatedV2(m.sql));
  const fromTools = readdirSync(toolsDir).filter((name) => name.endsWith(".sql") && !listedSet.has(name)).map((name) => read(toolsDir, name, "tools"));
  const late = [...fromPackages, ...fromTools];
  const problems = v2MigrationOrderProblems(late);
  if (problems.length) throw new Error(`V2 migration order refused:\n${problems.join("\n")}`);
  return late.sort((a, b) => (a.name < b.name ? -1 : 1));
}
