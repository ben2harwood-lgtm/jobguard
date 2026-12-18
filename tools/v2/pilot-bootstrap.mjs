import { fileURLToPath } from "node:url";
import { database, migrationUrl, validateSettings } from "./settings.mjs";
import { verifyDatabaseTarget } from "./local-targets.mjs";

// No tenant exists yet, so the immutable deployment marker is a control-plane
// fact, not a tenant command. Firm creation/audit/invitation belong to P1b.
export async function deploymentMode(client) {
  const { rows: [present] } = await client.query("SELECT to_regclass('app.v2_deployment') IS NOT NULL AS present");
  if (!present.present) return null;
  return (await client.query("SELECT mode FROM app.v2_deployment")).rows[0]?.mode ?? null;
}

export async function refusePilotSeed(client, env = process.env) {
  if (env.JOBGUARD_ENV === "pilot" || await deploymentMode(client) === "pilot") {
    throw new Error("V2 demo seed is forbidden in pilot");
  }
}

async function requireEmptyDeployment(client) {
  const { rows: [target] } = await client.query("SELECT current_database() AS name");
  if (target.name !== database) throw new Error("Pilot bootstrap requires jobguard_v2_local");
  if (await deploymentMode(client)) throw new Error("V2 deployment is already marked; bootstrap refused");
  // Cover both the ordinary identity path and the shared practice tenant. Any
  // existing firm/user/job is refused, rather than guessing whether it is real.
  for (const relation of ["control_plane.tenant", "identity.identity_user", "app.account", "app.job",
    "control_plane.identity_practice_company", "control_plane.practice_session"]) {
    const { rows: [present] } = await client.query("SELECT to_regclass($1) IS NOT NULL AS present", [relation]);
    if (present.present && (await client.query(`SELECT 1 FROM ${relation} LIMIT 1`)).rowCount) {
      throw new Error(`Pilot bootstrap refuses existing seed or identity data in ${relation}`);
    }
  }
}

// Caller verifies the physical server before reaching this schema-only step.
// Exported so the same implementation is exercised against isolated PostgreSQL.
export async function provisionPilot(client, runtimePassword, env = process.env) {
  if (env.JOBGUARD_ENV !== "pilot") throw new Error("Pilot bootstrap requires JOBGUARD_ENV=pilot");
  await client.query("SELECT pg_advisory_lock(hashtext('jobguard_v2_local_bootstrap'))");
  try {
    await requireEmptyDeployment(client);
    const { provisionSyntheticSchema } = await import("../../packages/db/dist/demo-bootstrap.js");
    const migrations = await provisionSyntheticSchema(client, database, runtimePassword);
    await requireEmptyDeployment(client);
    await client.query("INSERT INTO app.v2_deployment(mode) VALUES ('pilot')");
    return migrations;
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('jobguard_v2_local_bootstrap'))");
  }
}

export function pilotSettings(env) {
  if (env.JOBGUARD_ENV !== "pilot" || env.JOBGUARD_LOCAL_V2 !== "1" ||
      !["embedded", "docker"].includes(env.JOBGUARD_V2_BACKEND)) {
    throw new Error("Pilot bootstrap requires the dedicated V2 target and JOBGUARD_ENV=pilot");
  }
  // settings.mjs remains the rehearsal allowlist; validate every target against
  // that same allowlist without adding pilot as a rehearsal-launcher mode.
  const { NODE_OPTIONS, JOBGUARD_ENV, ...targets } = env;
  return validateSettings(targets).settings;
}

async function main() {
  const settings = pilotSettings(process.env);
  const { Pool } = await import("../../packages/db/node_modules/pg/esm/index.mjs");
  const pool = new Pool({ connectionString: migrationUrl, max: 1 });
  const client = await pool.connect();
  try {
    await verifyDatabaseTarget(client, process.argv[2], process.env.JOBGUARD_V2_BACKEND === "embedded");
    const migrations = await provisionPilot(client, new URL(settings.DATABASE_URL).password);
    console.log(`V2 pilot schema ready (${migrations} migrations; no firms seeded)`);
  } finally {
    client.release();
    await pool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
