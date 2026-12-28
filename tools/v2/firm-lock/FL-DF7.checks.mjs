// V2-DF-7 (migration 2212): firm A/B proof for spoken-quote questions set aside, and that the
// migration is safe to run twice. Spoken-quote facts live in app.v2_open_fact, proved by FL-E1.
import { readFileSync } from "node:fs";
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = { "spoken-quote questions set aside": [["app.v2_spoken_question_dismissal", "job_id"]] };

export function register(helpers) {
  const { test, assert, admin, contexts } = helpers;
  const unproven = registerFirmChecks(helpers, "FL-DF7", families);
  // The DF-7 tests before this one leave a set-aside question on a firm A job.
  test("FL-DF7 firm check: the set-aside table had a firm A row to prove", async () => {
    await contexts();
    assert.deepEqual(unproven, []);
  });

  test("FL-DF7: the spoken-quote question migration is safe to run twice", async () => {
    const shape = async () => (await admin.query(`
      SELECT (SELECT array_agg(conname::text ORDER BY conname) FROM pg_constraint WHERE conrelid = 'app.v2_open_fact'::regclass) AS fact,
        (SELECT array_agg(polname::text || ':' || pg_get_expr(polqual, polrelid) ORDER BY polname) FROM pg_policy
          WHERE polrelid = 'app.v2_spoken_question_dismissal'::regclass) AS policies`)).rows[0];
    const before = await shape();
    await admin.query(readFileSync(new URL("../../../packages/db/migrations/2212_v2_open_fact_spoken_quote.sql", import.meta.url), "utf8"));
    assert.deepEqual(await shape(), before);
  });
}
