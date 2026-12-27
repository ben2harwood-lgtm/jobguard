// PH-3 (review A13.1): the pilot apps' start gate. compose.yml runs it, as the runtime login, before api (and so web,
// worker and front) may start. It exits non-zero while an update is unfinished or failed (pilot-ledger.mjs
// createUpdateState): `docker compose up` then leaves the apps stopped until the pre-update backup is restored.
import { fileURLToPath } from "node:url";
import { UPDATE_BLOCKED } from "./pilot-ledger.mjs";

export async function updateHold(client) {
  try {
    return (await client.query(`SELECT ${UPDATE_BLOCKED} AS blocked`)).rows[0].blocked;
  } catch (error) {
    if (error.code === "42883") return "this database has no update state yet (deploy/pilot/update.sh adds it; run that before starting the apps)";
    throw error;
  }
}

async function main() {
  if (!process.env.RUNTIME_DATABASE_URL) throw new Error("Pilot start gate requires RUNTIME_DATABASE_URL");
  const { Client } = await import("../../packages/db/node_modules/pg/esm/index.mjs");
  const client = new Client({ connectionString: process.env.RUNTIME_DATABASE_URL, connectionTimeoutMillis: 30_000, statement_timeout: 30_000 });
  await client.connect();
  try {
    const hold = await updateHold(client);
    if (hold) {
      console.error(`Pilot apps held: ${hold}. Restore that update's pre-update backup (runbook section 7), then start again.`);
      process.exitCode = 1;
    }
  } finally { await client.end(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
