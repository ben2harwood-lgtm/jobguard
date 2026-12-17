import { existsSync } from "node:fs";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { migrationUrl, validateSettings } from "./settings.mjs";
import { authSecret, checkLocalTargets, storageData, verifyDatabaseTarget } from "./local-targets.mjs";
import { printSeedLinks, seedV2 } from "./seed.mjs";
import { refusePilotSeed } from "./pilot-bootstrap.mjs";
import { provisionV2Schema, rehearsalLogins } from "./schema.mjs";

const { NODE_OPTIONS, ...env } = process.env;
const { settings } = validateSettings(env);
const [, , expectedSystemId, backend] = process.argv;
const embedded = backend === "embedded";
if (!/^\d+$/u.test(expectedSystemId ?? "") || process.env.JOBGUARD_ENV !== settings.JOBGUARD_ENV ||
    env.JOBGUARD_LOCAL_V2 !== "1" || backend !== env.JOBGUARD_V2_BACKEND || !["docker", "embedded"].includes(backend)) {
  throw new Error("V2 bootstrap requires the dedicated PostgreSQL server identity");
}

if (embedded) {
  if (process.env.JOBGUARD_V2_STORAGE_DIR !== storageData || !existsSync(storageData)) throw new Error("V2 storage target does not match");
  checkLocalTargets();
}

const admin = new Pool({ connectionString: migrationUrl, max: 1 });
await using pools = {
  [Symbol.asyncDispose]: () => admin.end(),
};
const client = await admin.connect();
try {
  // The expected ID comes from Compose or the embedded cluster's control file.
  await verifyDatabaseTarget(client, expectedSystemId, embedded);

  await client.query("SELECT pg_advisory_lock(hashtext('jobguard_v2_local_bootstrap'))");
  await refusePilotSeed(client);
  // P1c: the schema step (roles, logins, graphile, every V2 migration) is shared with the pilot bootstrap.
  const migrations = await provisionV2Schema(client, {
    runtimePassword: new URL(settings.DATABASE_URL).password, logins: rehearsalLogins,
    graphileUrl: settings.GRAPHILE_DATABASE_URL, practicePrincipal: true,
  });
  // P1a: 2273 (v2_deployment) runs in the schema step's late list; the rehearsal stack marks itself after it.
  await client.query("INSERT INTO app.v2_deployment(mode) VALUES ('rehearsal') ON CONFLICT DO NOTHING");
  process.env.AUTH_CODE_SECRET = authSecret();
  const jobId = await seedV2(client, expectedSystemId);
  printSeedLinks(settings.AUTH_ALLOWED_ORIGIN, jobId);
  // V2-K4: discover the local reminders view from the rehearsal launcher.
  console.log(`Practice reminders: ${settings.AUTH_ALLOWED_ORIGIN}/jobs/${jobId}/chasing`);
  console.log(`V2 PostgreSQL ready (${migrations} schema migrations)`);
} finally {
  client.release();
}
