import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { database, postgresData } from "./settings.mjs";
import { assertPostgresTarget } from "./local-targets.mjs";
import { provisionV2Schema, rehearsalLogins } from "./schema.mjs";
import { pilotMigrationPlan, recordPilotLedger } from "./pilot-ledger.mjs";

/** The deployment mode a pilot process runs with: the same value packages/config's identity enum and D04's gates use. */
export const PILOT_ENV = "pilot_no_charge";

// No tenant exists yet, so the immutable deployment marker is a control-plane
// fact, not a tenant command. Firm creation/audit/invitation belong to P1b.
export async function deploymentMode(client) {
  const { rows: [present] } = await client.query("SELECT to_regclass('app.v2_deployment') IS NOT NULL AS present");
  if (!present.present) return null;
  return (await client.query("SELECT mode FROM app.v2_deployment")).rows[0]?.mode ?? null;
}

export async function refusePilotSeed(client, env = process.env) {
  if (env.JOBGUARD_ENV === PILOT_ENV || await deploymentMode(client) === "pilot") {
    throw new Error("V2 demo seed is forbidden in pilot");
  }
}

// 2001's linked-practice principal: the empty shell linked practice firms live in (decision B). Nothing else may exist.
export const practiceShell = Object.freeze({
  "control_plane.tenant": "11111111-1111-4111-8111-111111111111",
  "identity.identity_user": "d1500000-0000-4000-8000-000000000001",
  "app.account": "d1500000-0000-4000-8000-000000000002",
  "app.membership": "d1500000-0000-4000-8000-000000000003",
});

/**
 * The first relation holding a firm, user, session or job other than the empty practice shell, or null when the
 * deployment is empty. The one definition of "empty" for the pilot bootstrap and the restore drill's scratch target.
 * Covers both the ordinary identity path and the shared practice tenant; anything other than the shell itself counts,
 * rather than guessing whether it is real.
 */
export async function existingDeploymentData(client) {
  for (const relation of ["control_plane.tenant", "identity.identity_user", "app.account", "app.membership", "app.job",
    "app.firm_profile", "control_plane.identity_practice_company", "control_plane.identity_practice_credential",
    "control_plane.practice_session"]) {
    const { rows: [present] } = await client.query("SELECT to_regclass($1) IS NOT NULL AS present", [relation]);
    if (!present.present) continue;
    const shell = practiceShell[relation];
    const other = shell
      ? await client.query(`SELECT 1 FROM ${relation} WHERE id <> $1 LIMIT 1`, [shell])
      : await client.query(`SELECT 1 FROM ${relation} LIMIT 1`);
    if (other.rowCount) return relation;
  }
  return null;
}

async function requireEmptyDeployment(client) {
  const { rows: [target] } = await client.query("SELECT current_database() AS name");
  if (target.name !== database) throw new Error("Pilot bootstrap requires jobguard_v2_local");
  if (await deploymentMode(client)) throw new Error("V2 deployment is already marked; bootstrap refused");
  const relation = await existingDeploymentData(client);
  if (relation) throw new Error(`Pilot bootstrap refuses existing seed or identity data in ${relation}`);
}

/**
 * P1c: the whole V2 schema (the same shared step the rehearsal runs: roles, every V2 migration, graphile, and 2001's
 * empty linked-practice shell), with the deployment's own login passwords, then the pilot marker. Never seeds.
 * Caller verifies the physical server before reaching this step. Exported so the same implementation is exercised
 * against isolated PostgreSQL.
 * @param {{ runtimePassword: string, logins: { identity: string, actions: string, queue: string, shadow: string }, graphileUrl: string }} targets
 */
export async function provisionPilot(client, targets, env = process.env) {
  if (env.JOBGUARD_ENV !== PILOT_ENV) throw new Error(`Pilot bootstrap requires JOBGUARD_ENV=${PILOT_ENV}`);
  await client.query("SELECT pg_advisory_lock(hashtext('jobguard_v2_local_bootstrap'))");
  try {
    await requireEmptyDeployment(client);
    const migrations = await provisionV2Schema(client, targets);
    await requireEmptyDeployment(client);
    // PH-3: record exactly which migration files built this database, so the update (pilot-update.mjs) can apply only
    // newer ones and refuse a changed or unknown one.
    await recordPilotLedger(client, await pilotMigrationPlan());
    await client.query("INSERT INTO app.v2_deployment(mode) VALUES ('pilot')");
    return migrations;
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('jobguard_v2_local_bootstrap'))");
  }
}

// The pilot's database is the compose service `postgres` on the private compose network. Each URL names exactly the
// login its process must use (the same role split as the rehearsal), and nothing else.
export const pilotHost = "postgres";
export const pilotLogins = Object.freeze({
  MIGRATION_DATABASE_URL: "jobguard_v2_admin",
  DATABASE_URL: "jobguard_runtime",
  RUNTIME_DATABASE_URL: "jobguard_runtime",
  IDENTITY_DATABASE_URL: "jobguard_identity",
  WORKER_DATABASE_URL: "jobguard_v2_actions",
  GRAPHILE_DATABASE_URL: "jobguard_v2_queue",
  SHADOW_DATABASE_URL: "jobguard_v2_shadow",
});
const demoIdentifiers = JSON.parse(readFileSync(new URL("./demo-identifiers.json", import.meta.url), "utf8"));
const knownLocalPasswords = new Set(["v2-local-admin-only", "v2-local-runtime-only", ...Object.values(rehearsalLogins)]);

/**
 * Validates the pilot deployment's database settings (deploy/pilot/.env): every URL on postgres:5432, database
 * jobguard_v2_local, its exact login, a strong password of its own (never a rehearsal default), no options.
 * Returns what provisionPilot needs; error messages name a setting, never a value.
 */
export function pilotSettings(env) {
  if (env.JOBGUARD_ENV !== PILOT_ENV) throw new Error(`Pilot bootstrap requires JOBGUARD_ENV=${PILOT_ENV}`);
  const passwords = new Map();
  for (const [name, login] of Object.entries(pilotLogins)) {
    let url;
    try { url = new URL(env[name] ?? ""); } catch { throw new Error(`${name} must be a PostgreSQL URL`); }
    let password;
    try { password = decodeURIComponent(url.password); } catch { throw new Error(`${name} has a malformed password`); }
    if (!["postgres:", "postgresql:"].includes(url.protocol) || url.hostname !== pilotHost || url.port !== "5432" ||
        url.pathname !== `/${database}` || url.search || url.hash || decodeURIComponent(url.username) !== login) {
      throw new Error(`${name} must be ${login} on ${pilotHost}:5432/${database}, with no options`);
    }
    const decoded = decodeURIComponent(env[name]).toLowerCase();
    if (demoIdentifiers.some(identifier => decoded.includes(identifier))) throw new Error(`${name} contains a blocked demo identifier`);
    if (password.length < 24 || knownLocalPasswords.has(password)) throw new Error(`${name} needs its own strong password`);
    passwords.set(name, password);
  }
  if (env.DATABASE_URL !== env.RUNTIME_DATABASE_URL) throw new Error("DATABASE_URL must equal RUNTIME_DATABASE_URL");
  const distinct = new Set([...passwords].filter(([name]) => name !== "DATABASE_URL").map(([, password]) => password));
  if (distinct.size !== Object.keys(pilotLogins).length - 1) throw new Error("Each pilot database login needs a different password");
  return {
    migrationUrl: env.MIGRATION_DATABASE_URL,
    runtimePassword: passwords.get("RUNTIME_DATABASE_URL"),
    logins: {
      identity: passwords.get("IDENTITY_DATABASE_URL"), actions: passwords.get("WORKER_DATABASE_URL"),
      queue: passwords.get("GRAPHILE_DATABASE_URL"), shadow: passwords.get("SHADOW_DATABASE_URL"),
    },
    graphileUrl: env.GRAPHILE_DATABASE_URL,
  };
}

async function main() {
  const settings = pilotSettings(process.env);
  const expectedSystemId = process.argv[2];
  if (!/^\d+$/u.test(expectedSystemId ?? "")) throw new Error("Pilot bootstrap requires the PostgreSQL server identity");
  const { Pool } = await import("../../packages/db/node_modules/pg/esm/index.mjs");
  const pool = new Pool({ connectionString: settings.migrationUrl, max: 1 });
  const client = await pool.connect();
  try {
    // The pilot's postgres service: jobguard_v2_local, port 5432, PGDATA pgdata-v2 and the system id the operator read.
    await assertPostgresTarget(client, expectedSystemId, false);
    const migrations = await provisionPilot(client, settings);
    console.log(`V2 pilot schema ready (${migrations} migrations; no firms seeded; data in ${postgresData})`);
  } finally {
    client.release();
    await pool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
