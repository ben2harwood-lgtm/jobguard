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

/** Written once by the pilot bootstrap, after the whole schema step: what this database was built from. */
export async function recordPilotLedger(client, plan) {
  await client.query(`CREATE TABLE IF NOT EXISTS ${LEDGER} (
    kind text NOT NULL CHECK (kind IN ('common','v2')), name text NOT NULL, sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY (kind, name))`);
  await client.query(`REVOKE ALL ON ${LEDGER} FROM PUBLIC`);
  for (const entry of plan) {
    await client.query(`INSERT INTO ${LEDGER}(kind,name,sha256) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [entry.kind, entry.name, entry.sha256]);
  }
}

