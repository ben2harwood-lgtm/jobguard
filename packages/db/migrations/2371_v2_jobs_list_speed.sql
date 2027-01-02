-- Jobs list speed (migration 2371): every practice firm shares one tenant, so finding a firm's own jobs read the whole
-- of app.job and ran the firm lock on each row. Two partial indexes match the two steps of practiceOwnedJobsSql
-- (packages/db/src/practice-session.ts): a firm's own jobs, and the imported jobs a firm may have adopted.
-- Indexes only: no row, policy, grant or routine changes, and the firm lock still runs on every row that is returned.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;

  CREATE INDEX IF NOT EXISTS v2_job_practice_owner ON app.job (tenant_id, practice_session_digest)
    WHERE practice_session_digest IS NOT NULL;
  CREATE INDEX IF NOT EXISTS v2_job_imported ON app.job (tenant_id, id)
    WHERE provenance = 'imported' AND practice_session_digest IS NULL;
END
$v2$;

COMMIT;
