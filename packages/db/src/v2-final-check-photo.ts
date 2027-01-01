/**
 * Q74 V2-G6A B2 (jobguard_v2_local only). Main's Final Check worker admits a completion photo or certificate source
 * only on the demo database, and only when the job's practice digest authenticates as a session. A V2 practice job's
 * digest is its firm's linked namespace, which never authenticates as a session (lp6 refuses it by design, 0741), so
 * on V2 every photo source came back unsupported and Final Check never completed.
 *
 * On the V2 database this swaps exactly that clause for V2's: the practice tenant, a linked namespace, and
 * app.v2_observation_job (migration 2229): this transaction holds main's observation scope for exactly this job and
 * its practice digest, and that digest is a live linked namespace (its owner session not revoked, not expired). The
 * same test admits the job row through app.job's V2 firm policy, and the evidence policies reach it from there. On
 * every other database the text is returned unchanged.
 */
export const MAIN_PHOTO_SOURCE_GATE = `            AND current_database()='jobguard_synthetic_demo' AND tr.job_track='small_builder' AND tr.environment='synthetic_demo'
            AND j.provenance<>'imported'
            AND (j.practice_session_digest IS NULL OR EXISTS(
              SELECT 1 FROM app.authenticate_practice_session(j.practice_session_digest::text,j.tenant_id)))`;
export const V2_PHOTO_SOURCE_GATE = `            AND current_database()='jobguard_v2_local' AND tr.job_track='small_builder' AND tr.environment='synthetic_demo'
            AND j.provenance<>'imported' AND j.tenant_id='11111111-1111-4111-8111-111111111111'::uuid
            AND j.practice_session_digest IS NOT NULL
            AND app.v2_observation_job(j.tenant_id, j.id, j.practice_session_digest::text)`;

type Client = { query: (text: string) => Promise<{ rows: Array<{ v2?: boolean }> }> };

/** The photo source read for this database: `sql` unchanged off V2; on V2, with main's gate swapped for V2's. */
export async function v2PhotoSourceSql(client: Client, sql: string): Promise<string> {
  const v2 = (await client.query("SELECT current_database()='jobguard_v2_local' AS v2")).rows[0]?.v2 === true;
  if (!v2) return sql;
  if (sql.split(MAIN_PHOTO_SOURCE_GATE).length !== 2) throw new Error("FINAL_CHECK_PHOTO_SOURCE_DRIFT");
  return sql.replace(MAIN_PHOTO_SOURCE_GATE, V2_PHOTO_SOURCE_GATE);
}

type ProofClient = { query: (text: string, values?: readonly unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> };

/**
 * PILOT-PROOF (2363, jobguard_v2_local only): is this source a proof file the builder added themselves? The table is
 * probed on its own first. Postgres checks every table a statement names before it runs, so one statement that both
 * probes and reads the table fails on a database without 2363, and every photo source there would fail the check.
 */
export async function proofAddedByBuilder(client: ProofClient, tenantId: string, jobId: string, sourceRef: string): Promise<boolean> {
  const present = (await client.query("SELECT to_regclass('app.v2_proof_upload_declaration') IS NOT NULL AS present")).rows[0]?.present === true;
  if (!present) return false;
  return (await client.query(`SELECT EXISTS(SELECT 1 FROM app.v2_proof_upload_declaration d
      JOIN app.evidence_object e ON (e.tenant_id,e.job_id,e.upload_id)=(d.tenant_id,d.job_id,d.upload_id)
      WHERE d.tenant_id=$1 AND d.job_id=$2 AND e.id=$3) AS added`, [tenantId, jobId, sourceRef])).rows[0]?.added === true;
}
