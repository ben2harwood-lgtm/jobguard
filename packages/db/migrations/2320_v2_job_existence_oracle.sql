BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;
  -- H1 FI-01 (#1110 desktop Codex P2, 7311764452): practice firms share one backing tenant, and runtime could call
  -- the job rule app.v2_job_hidden, app.v2_audit_hidden and app.v2_receipt_hidden with any id. Each answered true for
  -- another firm's job and false for an id that names nothing, so a firm holding a candidate job id could learn that
  -- another firm has that job. No policy calls the first two (only definers owned by jobguard_migration do), so runtime
  -- loses EXECUTE on them. The command receipt policy now passes the receipt's own key, and the check reads the
  -- receipt itself: an id that names no receipt is hidden, the same as another firm's receipt.
  CREATE OR REPLACE FUNCTION app.v2_receipt_row_hidden(t uuid, c uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    k text;
    r jsonb;
  BEGIN
    -- Read as the owner: tenant_isolation binds it to the request's tenant, and the runtime-only V2 policies on
    -- command_receipt don't apply, so this never calls itself.
    SELECT x.semantic_key, x.result INTO k, r FROM app.command_receipt x WHERE x.tenant_id = t AND x.command_id = c;
    IF NOT FOUND THEN RETURN true; END IF;
    RETURN app.v2_audit_hidden(t, k, r);
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_receipt_row_hidden(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_receipt_row_hidden(uuid, uuid) TO jobguard_runtime;

  DROP POLICY IF EXISTS v2_practice_job_receipt ON app.command_receipt;
  CREATE POLICY v2_practice_job_receipt ON app.command_receipt AS RESTRICTIVE FOR SELECT TO jobguard_runtime
    USING (tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_receipt_row_hidden(tenant_id, command_id));

  REVOKE EXECUTE ON FUNCTION app.v2_job_hidden(uuid, text) FROM jobguard_runtime;
  REVOKE EXECUTE ON FUNCTION app.v2_audit_hidden(uuid, text, jsonb) FROM jobguard_runtime;
  REVOKE EXECUTE ON FUNCTION app.v2_receipt_hidden(uuid, text, jsonb) FROM jobguard_runtime;
END
$v2$;

COMMIT;
