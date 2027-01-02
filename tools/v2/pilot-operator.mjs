import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// P1b operator tool, run on the pilot host from the hosting runbook (never a step for the founder):
//   node tools/v2/pilot-operator.mjs invite-first-owner --firm-name "Smith Builders" --email owner@example.co.uk [--origin https://pilot.example]
//   node tools/v2/pilot-operator.mjs invite-store-review-owner --firm-name "Store review: ..." --email reviewer@example.co.uk [--origin …]
//     (2400: a new made-up firm for app store reviewers; only a firm made this way can have a set sign-in code)
//   node tools/v2/pilot-operator.mjs reinvite-first-owner --firm-key <uuid> --email owner@example.co.uk [--origin …]
//   node tools/v2/pilot-operator.mjs revoke-first-owner-invite --invitation-id <uuid>
// It connects with MIGRATION_DATABASE_URL, acts as jobguard_migration and calls the 2275 operator functions, the
// only authorities that write or void an owner invitation. A firm name is used once (a new firm each time); a firm
// that has never had a member is re-invited by its key, which voids its earlier open invitations. The database refuses unless it is marked pilot. Nothing is
// sent here: the delivery row waits for P3's pilot_owner_invite email. The output never repeats the address.

async function asOperator(client, sql, values) {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL ROLE jobguard_migration");
    const { rows } = await client.query(sql, values);
    await client.query("COMMIT");
    return rows[0];
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

export async function inviteFirstOwner(client, firmName, email) {
  const row = await asOperator(client, "SELECT firm_key, invitation_id FROM app.v2_pilot_invite_first_owner($1, $2)", [firmName, email]);
  return { firmKey: row.firm_key, invitationId: row.invitation_id };
}

export async function inviteStoreReviewOwner(client, firmName, email) {
  const row = await asOperator(client, "SELECT firm_key, invitation_id FROM app.v2_pilot_invite_store_review_owner($1, $2)", [firmName, email]);
  return { firmKey: row.firm_key, invitationId: row.invitation_id };
}

export async function reinviteFirstOwner(client, firmKey, email) {
  const row = await asOperator(client, "SELECT firm_key, invitation_id FROM app.v2_pilot_reinvite_first_owner($1, $2)", [firmKey, email]);
  return { firmKey: row.firm_key, invitationId: row.invitation_id };
}

export async function revokeFirstOwnerInvite(client, invitationId) {
  await asOperator(client, "SELECT app.v2_pilot_revoke_first_owner_invite($1)", [invitationId]);
}

export function invitationLink(origin, invitationId) {
  const url = new URL("/sign-in", origin);
  if (url.protocol !== "https:") throw new Error("--origin must be an https address");
  url.searchParams.set("invitationId", invitationId);
  return url.toString();
}

async function main(argv, env) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, strict: true,
    options: { "firm-name": { type: "string" }, "firm-key": { type: "string" }, "invitation-id": { type: "string" },
      email: { type: "string" }, origin: { type: "string" } } });
  const [command] = positionals;
  const ok = positionals.length === 1 && (
    (["invite-first-owner", "invite-store-review-owner"].includes(command) && values["firm-name"] && values.email)
    || (command === "reinvite-first-owner" && values["firm-key"] && values.email)
    || (command === "revoke-first-owner-invite" && values["invitation-id"]));
  if (!ok) {
    throw new Error("Usage: pilot-operator.mjs invite-first-owner --firm-name <name> --email <owner address> [--origin https://…]\n"
      + "       pilot-operator.mjs invite-store-review-owner --firm-name <name> --email <reviewer address> [--origin https://…]\n"
      + "       pilot-operator.mjs reinvite-first-owner --firm-key <uuid> --email <owner address> [--origin https://…]\n"
      + "       pilot-operator.mjs revoke-first-owner-invite --invitation-id <uuid>");
  }
  if (!env.MIGRATION_DATABASE_URL) throw new Error("MIGRATION_DATABASE_URL is required");
  const { Pool } = await import("../../packages/db/node_modules/pg/esm/index.mjs");
  const pool = new Pool({ connectionString: env.MIGRATION_DATABASE_URL, max: 1, application_name: "jobguard-pilot-operator" });
  const client = await pool.connect();
  try {
    if (command === "revoke-first-owner-invite") {
      await revokeFirstOwnerInvite(client, values["invitation-id"]);
      console.log(`Owner invitation ${values["invitation-id"]} revoked.`);
      return;
    }
    const { firmKey, invitationId } = command === "invite-first-owner"
      ? await inviteFirstOwner(client, values["firm-name"], values.email)
      : command === "invite-store-review-owner" ? await inviteStoreReviewOwner(client, values["firm-name"], values.email)
      : await reinviteFirstOwner(client, values["firm-key"], values.email);
    console.log(`Firm ${firmKey}: owner invitation ${invitationId} recorded (single use, 72 hours; earlier open ones voided).`);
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
