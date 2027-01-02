// PH-3: the pilot database's migration ledger: which migration files, byte for byte, it was built from and updated with.
// Written by the pilot bootstrap (pilot-bootstrap.mjs) and the pilot update (pilot-update.mjs); the rehearsal has none.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { LISTED_V2_MIGRATIONS, lateV2Migrations } from "./migration-order.mjs";

export const LEDGER = "public.jobguard_v2_pilot_migration";
export const sha256 = text => createHash("sha256").update(text).digest("hex");
export const keyOf = entry => `${entry.kind}:${entry.name}`;

/**
 * Every migration of this release in register order, as { kind, name, sql, sha256 }:
 * "common" = the shared runner's list (packages/db MIGRATION_URLS, what provisionSyntheticSchema applies),
 * "v2" = the closed V2 list, then the late V2 list (tools/v2/schema.mjs).
 */
export async function pilotMigrationPlan() {
  const { MIGRATION_URLS } = await import("../../packages/db/dist/migrate.js");
  const entry = (kind, name, url) => { const sql = readFileSync(url, "utf8"); return { kind, name, sql, sha256: sha256(sql) }; };
  const common = MIGRATION_URLS.map(url => entry("common", fileURLToPath(url).split("/").at(-1), url));
  const closed = LISTED_V2_MIGRATIONS.map(name => {
    const tools = new URL(`./migrations/${name}`, import.meta.url);
    return entry("v2", name, existsSync(tools) ? tools : new URL(`../../packages/db/migrations/${name}`, import.meta.url));
  });
  const late = lateV2Migrations().map(m => entry("v2", m.name, m.url));
  return [...common, ...closed, ...late];
}

export const UPDATE_STATE = "public.jobguard_v2_pilot_update";
export const UPDATE_BLOCKED = "public.jobguard_v2_pilot_update_blocked()";

/**
 * Written once by the pilot bootstrap, after the whole schema step: what this database was built from. Then checks the
 * ledger holds exactly this release, row for row (a retried bootstrap can't keep a stale checksum), and creates the
 * update state the update route and the apps' start gate read.
 */
export async function recordPilotLedger(client, plan) {
  await client.query(`CREATE TABLE IF NOT EXISTS ${LEDGER} (
    kind text NOT NULL CHECK (kind IN ('common','v2')), name text NOT NULL, sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY (kind, name))`);
  await client.query(`REVOKE ALL ON ${LEDGER} FROM PUBLIC`);
  for (const entry of plan) {
    await client.query(`INSERT INTO ${LEDGER}(kind,name,sha256) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [entry.kind, entry.name, entry.sha256]);
  }
  await verifyPilotLedger(client, plan);
  await createUpdateState(client);
}

/** Refuses unless the ledger holds exactly these entries with these checksums: nothing missing, extra or different. */
export async function verifyPilotLedger(client, plan) {
  const rows = new Map((await client.query(`SELECT kind,name,sha256 FROM ${LEDGER}`)).rows.map(row => [keyOf(row), row.sha256]));
  const wrong = plan.filter(entry => rows.get(keyOf(entry)) !== entry.sha256).map(keyOf);
  const extra = [...rows.keys()].filter(key => !plan.some(entry => keyOf(entry) === key));
  if (wrong.length || extra.length) {
    throw new Error(`Pilot ledger does not match this release: ${[...wrong.map(key => `${key} missing or changed`), ...extra.map(key => `${key} not in the release`)].slice(0, 10).join(", ")}`);
  }
}

/**
 * PH-3 (review A13.1): one row per update that got as far as changing anything. "running" is written and committed
 * before the first change; only a run that passes every check marks it "done". A row left "running" (the updater
 * died) or "failed" holds every later update and the apps' start gate (tools/v2/pilot-update-gate.mjs, which only
 * the runtime login runs, through the definer function below) until the recovery (tools/v2/pilot-recover.mjs) has
 * put back the database as it was before that update and added a "recovered" row.
 *
 * Review Q8 A13.5/A13.6: the row also names the pre-update dump the updater itself took and restored (backup_file,
 * backup_sha256) and what that restore produced (recovery: the restored copy's row digest, its security objects, the
 * server's roles and the database's own grants and settings), so the recovery takes only that file and can prove it
 * rebuilt exactly that database.
 *
 * Review Q9: "recovering" is written by the recovery into the restored database before it takes the live name, and
 * holds like "running" until every check under that name has passed and "recovered" is added; a recovery stopped in
 * between finds it there and finishes the checks (resumes) rather than giving up.
 */
export async function createUpdateState(client) {
  await client.query(`CREATE TABLE IF NOT EXISTS ${UPDATE_STATE} (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    release_sha256 text NOT NULL, backup_sha256 text NOT NULL,
    state text NOT NULL CHECK (state IN ('running','failed','done','recovering','recovered')), detail text, finished_at timestamptz,
    backup_file text CHECK (backup_file ~ '^pre-update-[0-9]{8}T[0-9]{6}Z\\.dump$'), recovery jsonb)`);
  await client.query(`REVOKE ALL ON ${UPDATE_STATE} FROM PUBLIC`);
  await client.query(`CREATE OR REPLACE FUNCTION ${UPDATE_BLOCKED} RETURNS text LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = pg_catalog AS $f$
      SELECT CASE WHEN u.state IN ('done', 'recovered') THEN NULL
        ELSE 'update ' || u.id || ' is ' || u.state || ' since ' || u.started_at || coalesce(': ' || u.detail, '') END
      FROM ${UPDATE_STATE} u ORDER BY u.id DESC LIMIT 1 $f$`);
  await client.query(`REVOKE ALL ON FUNCTION ${UPDATE_BLOCKED} FROM PUBLIC`);
  await client.query(`GRANT EXECUTE ON FUNCTION ${UPDATE_BLOCKED} TO jobguard_runtime`);
}
