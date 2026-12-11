// V2-DF-12 (migration 2238): firm A/B proof for the deed answer and the saved-words erasure record, and that the
// migration is safe to run twice.
import { readFileSync } from "node:fs";
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = { "keeping and erasing job data": [["app.v2_job_keeping", "job_id"], ["app.v2_saved_words_erasure", "job_id"]] };

export function register(helpers) {
  const { test, assert, admin, contexts } = helpers;
  const unproven = registerFirmChecks(helpers, "FL-DF12", families);
  // The DF-12 tests before this one leave a deed answer and an erased source on a firm A job.
  test("FL-DF12 firm check: both keeping tables had a firm A row to prove", async () => {
    await contexts();
    assert.deepEqual(unproven, []);
  });

  // Sorted by name: re-running 2238 drops and re-creates policies, which changes their catalog order
  // (ORDER BY 1 inside array_agg sorted by a constant, so this check failed whenever the order moved).
  test("FL-DF12: the keeping migration is safe to run twice", async () => {
    const shape = async () => (await admin.query(`
      SELECT (SELECT array_agg(polrelid::regclass::text || ':' || polname::text || ':' || pg_get_expr(polqual, polrelid)
          ORDER BY polrelid::regclass::text, polname)
          FROM pg_policy WHERE polrelid IN ('app.v2_job_keeping'::regclass, 'app.v2_saved_words_erasure'::regclass)) AS policies,
        (SELECT array_agg(tgrelid::regclass::text || ':' || tgname::text || ':' || tgfoid::regproc::text
          ORDER BY tgrelid::regclass::text, tgname) FROM pg_trigger
          WHERE NOT tgisinternal AND tgrelid IN ('app.v2_saved_words_erasure'::regclass, 'app.capture_source'::regclass)) AS triggers`)).rows[0];
    const before = await shape();
    await admin.query(readFileSync(new URL("../../../packages/db/migrations/2238_v2_data_keeping.sql", import.meta.url), "utf8"));
    assert.deepEqual(await shape(), before);
  });
}
