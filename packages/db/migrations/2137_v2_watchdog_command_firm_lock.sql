-- V2-AUTH-1 desktop review at e5ba6047: the shared practice tenant holds several firms, and the watchdog command
-- tables (0096) had only tenant policies. Linked V2 proof commands now write them, so one firm's runtime session
-- could read another firm's command identities (job id, command type), results and proof responses with raw SQL.
-- Add the same restrictive firm lock every V2 table carries: a row is visible, and writable, only when its job is
-- visible through app.job's practice-firm policy. A result has no job id, so it follows its command identity.
-- Outside the practice tenant app.job's own tenant policy already holds, so these checks change nothing there.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;

  DROP POLICY IF EXISTS v2_practice_firm ON app.watchdog_command_identity;
  CREATE POLICY v2_practice_firm ON app.watchdog_command_identity AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (watchdog_command_identity.tenant_id, watchdog_command_identity.job_id)))
    WITH CHECK (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (watchdog_command_identity.tenant_id, watchdog_command_identity.job_id)));

  DROP POLICY IF EXISTS v2_practice_firm ON app.watchdog_command_result;
  CREATE POLICY v2_practice_firm ON app.watchdog_command_result AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.watchdog_command_identity i
      WHERE (i.tenant_id, i.command_id) = (watchdog_command_result.tenant_id, watchdog_command_result.command_id)))
    WITH CHECK (EXISTS (SELECT FROM app.watchdog_command_identity i
      WHERE (i.tenant_id, i.command_id) = (watchdog_command_result.tenant_id, watchdog_command_result.command_id)));

  DROP POLICY IF EXISTS v2_practice_firm ON app.proof_application_response;
  CREATE POLICY v2_practice_firm ON app.proof_application_response AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (proof_application_response.tenant_id, proof_application_response.job_id)))
    WITH CHECK (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (proof_application_response.tenant_id, proof_application_response.job_id)));
END
$v2$;

COMMIT;
