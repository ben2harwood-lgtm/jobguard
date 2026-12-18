import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// P1b operator tool, run on the pilot host from the hosting runbook (never a step for the founder):
//   node tools/v2/pilot-operator.mjs invite-first-owner --firm-name "Smith Builders" --email owner@example.co.uk [--origin https://pilot.example]
// It connects with MIGRATION_DATABASE_URL, acts as jobguard_migration and calls app.v2_pilot_invite_first_owner,
// the only authority that writes an owner invitation. The database refuses unless it is marked pilot. Nothing is
// sent here: the delivery row waits for P3's pilot_owner_invite email. The output never repeats the address.

export async function inviteFirstOwner(client, firmName, email) {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL ROLE jobguard_migration");
    const { rows: [row] } = await client.query(
      "SELECT firm_key, invitation_id FROM app.v2_pilot_invite_first_owner($1, $2)", [firmName, email]);
    await client.query("COMMIT");
    return { firmKey: row.firm_key, invitationId: row.invitation_id };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

export function invitationLink(origin, invitationId) {
  const url = new URL("/sign-in", origin);
  if (url.protocol !== "https:") throw new Error("--origin must be an https address");
  url.searchParams.set("invitationId", invitationId);
  return url.toString();
}

async function main(argv, env) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, strict: true,
    options: { "firm-name": { type: "string" }, email: { type: "string" }, origin: { type: "string" } } });
  if (positionals.length !== 1 || positionals[0] !== "invite-first-owner" || !values["firm-name"] || !values.email) {
    throw new Error("Usage: pilot-operator.mjs invite-first-owner --firm-name <name> --email <owner address> [--origin https://…]");
  }
  if (!env.MIGRATION_DATABASE_URL) throw new Error("MIGRATION_DATABASE_URL is required");
  const { Pool } = await import("../../packages/db/node_modules/pg/esm/index.mjs");
  const pool = new Pool({ connectionString: env.MIGRATION_DATABASE_URL, max: 1, application_name: "jobguard-pilot-operator" });
  const client = await pool.connect();
  try {
    const { firmKey, invitationId } = await inviteFirstOwner(client, values["firm-name"], values.email);
    console.log(`Firm ${firmKey}: owner invitation ${invitationId} recorded (single use, 72 hours).`);
    if (values.origin) console.log(`Invitation link: ${invitationLink(values.origin, invitationId)}`);
  } finally {
    client.release();
    await pool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2), process.env).catch(error => {
    // Database refusals carry their code (for example V2_PILOT_ONLY); never echo the arguments.
    console.error(`Refused: ${error.message}`);
    process.exitCode = 1;
  });
}
