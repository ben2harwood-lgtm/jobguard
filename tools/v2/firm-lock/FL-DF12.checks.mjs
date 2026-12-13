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

  test("FL-DF12: the keeping migration is safe to run twice", async () => {
    // Sorted by the text itself: "ORDER BY 1" inside array_agg sorts by a constant, so a re-created policy could move.
    const shape = async () => (await admin.query(`
      SELECT (SELECT array_agg(p.shape ORDER BY p.shape) FROM (SELECT polrelid::regclass::text || ':' || polname::text || ':' || pg_get_expr(polqual, polrelid) AS shape
          FROM pg_policy WHERE polrelid IN ('app.v2_job_keeping'::regclass, 'app.v2_saved_words_erasure'::regclass)) p) AS policies,
        (SELECT array_agg(t.shape ORDER BY t.shape) FROM (SELECT tgrelid::regclass::text || ':' || tgname::text || ':' || tgfoid::regproc::text AS shape FROM pg_trigger
          WHERE NOT tgisinternal AND tgrelid IN ('app.v2_saved_words_erasure'::regclass, 'app.capture_source'::regclass)) t) AS triggers`)).rows[0];
    const before = await shape();
    const erase = async () => (await admin.query(`SELECT array_agg(proname || ':' || md5(prosrc) ORDER BY proname) AS f FROM pg_proc
      WHERE pronamespace = 'app'::regnamespace AND proname IN ('v2_saved_words_source_shared', 'v2_saved_words_erasure_check')`)).rows[0].f;
    const erasing = await erase();
    await admin.query(readFileSync(new URL("../../../packages/db/migrations/2238_v2_data_keeping.sql", import.meta.url), "utf8"));
    // Q144's 2247 adds the spoken-extra link to 2238's two erase checks; the bootstrap runs it after 2238.
    await admin.query(readFileSync(new URL("../../../packages/db/migrations/2247_v2_variation_spoken_capture.sql", import.meta.url), "utf8"));
    assert.deepEqual(await shape(), before);
    assert.deepEqual(await erase(), erasing, "2247 after 2238 keeps the spoken-extra erase checks");
  });
}
