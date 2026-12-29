import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// FM-M1 operator tool for the pilot counters (migration 2350). It runs on the pilot host from the hosting runbook and
// is never a step for the founder:
//   node tools/v2/pilot-report.mjs report                      per-firm counts (the pilot gates read these)
//   node tools/v2/pilot-report.mjs nightly                     count quote drafts left 7 days (run once a night)
//   node tools/v2/pilot-report.mjs assist --firm <pilot firm>  note that the operator helped this firm's latest session
// It connects with MIGRATION_DATABASE_URL and acts as jobguard_migration. Off the pilot every command reads or writes
// nothing. Nothing leaves the host: no analytics service, cookie or API call is involved.

async function asOperator(client, sql, values = []) {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL ROLE jobguard_migration");
    const { rows } = await client.query(sql, values);
    await client.query("COMMIT");
    return rows;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

/**
 * One row per firm that has any pilot event:
 * - started: jobs started;
 * - reopenedUnaided: job reopens in a later session that had no help noted;
 * - secondJob: whether the firm came back for a second job, and the days since its first job's quote was accepted
 *   (null when that quote was never accepted);
 * - neededHelp: sessions with help asked for or given;
 * - quotesAbandoned: quote drafts left 7 days.
 * The firm is its pilot firm id when a linked sign-in names it; otherwise the first 8 characters of its practice key.
 */
export async function pilotReport(client) {
  const rows = await asOperator(client, `
    WITH firms AS (
      SELECT DISTINCT e.firm_key,
        (SELECT c.identity_tenant_id::text FROM control_plane.identity_practice_credential c
          WHERE 'practice:' || c.owner_digest = e.firm_key ORDER BY c.identity_tenant_id LIMIT 1) AS pilot_firm
      FROM app.v2_pilot_event e
    )
    SELECT coalesce(f.pilot_firm, substr(f.firm_key, 10, 8)) AS firm,
      (SELECT count(*) FROM app.v2_pilot_event e WHERE e.firm_key = f.firm_key AND e.event = 'job_started')::int AS started,
      (SELECT count(*) FROM app.v2_pilot_event e WHERE e.firm_key = f.firm_key AND e.event = 'job_reopened'
        AND NOT EXISTS (SELECT FROM app.v2_pilot_event h WHERE h.firm_key = e.firm_key AND h.event = 'help_needed'
          AND h.session_ref = e.session_ref))::int AS reopened_unaided,
      EXISTS (SELECT FROM app.v2_pilot_event e WHERE e.firm_key = f.firm_key AND e.event = 'second_job_started') AS second_job,
      (SELECT e.days_since_first_acceptance FROM app.v2_pilot_event e
        WHERE e.firm_key = f.firm_key AND e.event = 'second_job_started') AS days_to_second_job,
      (SELECT count(*) FROM app.v2_pilot_event e WHERE e.firm_key = f.firm_key AND e.event = 'help_needed')::int AS needed_help,
      (SELECT count(*) FROM app.v2_pilot_event e WHERE e.firm_key = f.firm_key AND e.event = 'quote_abandoned')::int AS quotes_abandoned
    FROM firms f ORDER BY 1`);
  return rows.map(row => ({ firm: row.firm, started: row.started, reopenedUnaided: row.reopened_unaided,
    secondJob: row.second_job, daysToSecondJob: row.days_to_second_job, neededHelp: row.needed_help,
    quotesAbandoned: row.quotes_abandoned }));
}

/** The nightly count of quote drafts with no save for 7 days. Returns how many were added; a re-run adds none. */
export async function markAbandonedQuotes(client) {
  return (await asOperator(client, "SELECT app.v2_pilot_mark_abandoned_quotes() AS added"))[0].added;
}

/** Notes an operator assist against the firm's latest session. False when the firm has no session yet, or it is already noted. */
export async function recordAssist(client, pilotFirm) {
  return (await asOperator(client, "SELECT app.v2_pilot_record_assist($1) AS added", [pilotFirm]))[0].added;
}

export function formatReport(rows) {
  if (!rows.length) return "No pilot events yet.";
  const lines = rows.map(row => [
    `Firm ${row.firm}:`,
    `${row.started} started`,
    `${row.reopenedUnaided} reopened unaided`,
    row.secondJob ? `came back for job two${row.daysToSecondJob === null ? "" : ` (${row.daysToSecondJob} days after the first acceptance)`}` : "no second job yet",
    `${row.neededHelp} needed help`,
    `${row.quotesAbandoned} quotes abandoned`,
  ].join(" "));
  const firms = rows.length;
  const count = test => rows.filter(test).length;
  lines.push(`All ${firms} firms: ${count(r => r.started > 0)} started, ${count(r => r.reopenedUnaided > 0)} reopened unaided, `
    + `${count(r => r.secondJob)} came back for job two, ${count(r => r.neededHelp > 0)} needed help.`);
  return lines.join("\n");
}

async function main(argv, env) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, strict: true,
    options: { firm: { type: "string" } } });
  const [command] = positionals;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
  const ok = positionals.length === 1 && (command === "report" || command === "nightly"
    || (command === "assist" && uuid.test(values.firm ?? "")));
  if (!ok) {
    throw new Error("Usage: pilot-report.mjs report\n       pilot-report.mjs nightly\n       pilot-report.mjs assist --firm <pilot firm id>");
  }
  if (!env.MIGRATION_DATABASE_URL) throw new Error("MIGRATION_DATABASE_URL is required");
  const { Pool } = await import("../../packages/db/node_modules/pg/esm/index.mjs");
  const pool = new Pool({ connectionString: env.MIGRATION_DATABASE_URL, max: 1, application_name: "jobguard-pilot-report" });
  const client = await pool.connect();
  try {
    if (command === "report") console.log(formatReport(await pilotReport(client)));
    else if (command === "nightly") console.log(`${await markAbandonedQuotes(client)} abandoned quote drafts counted.`);
    else console.log(await recordAssist(client, values.firm) ? "Assist noted." : "Nothing noted: no session yet for that firm, or this session is already noted.");
  } finally {
    client.release();
    await pool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).catch(error => { console.error(error.message); process.exitCode = 1; });
}
