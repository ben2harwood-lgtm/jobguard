-- V2-FL-FX (migration 2352; rebuilt from #981's 2057, which never landed). FL-F (#978) found two runtime-callable
-- SECURITY DEFINER routines that check the tenant but not the firm. V2's practice firms share one backing tenant, so
-- firm B could read firm A's party snapshot (customer and site details) through app.require_current_job_parties, and
-- learn that firm A's job is live, taking a share lock on it, through app.require_watchdog_live.
-- Same signatures, owner, settings, grants and bodies as main's latest definitions (0749); the only change is that the
-- job lookup also applies app.job's own firm rule, through 2106's app.v2_job_hidden (2001's rule plus imported jobs).
-- Another firm's job reads as missing, with the error each routine already raises for a job that doesn't exist.
-- require_watchdog_live keeps its delegated customer-message path unchanged: that path is already scoped to this job.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = to_regclass('app.job') AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;

  CREATE OR REPLACE FUNCTION app.require_current_job_parties(p_tenant uuid,p_job uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $fn$
BEGIN
 -- LP6D_BOUND: run before original DECLARE initializers and business locks.
 PERFORM app.current_actor();
 IF app.current_actor() IS NULL OR lower(nullif(current_setting('app.tenant_id',true),'')) IS DISTINCT FROM app.current_tenant()::text
  OR p_tenant IS DISTINCT FROM app.current_tenant() THEN
  RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
 END IF;
DECLARE snapshot jsonb; BEGIN
 IF p_tenant IS DISTINCT FROM nullif(current_setting('app.tenant_id',true),'')::uuid THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE='42501'; END IF;
 -- V2-FL-FX: app.job's firm rule; another firm's job reads as missing.
 PERFORM 1 FROM app.job WHERE tenant_id=p_tenant AND id=p_job AND NOT app.v2_job_hidden(p_tenant,p_job::text) FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE='P0002'; END IF;
 SELECT s.snapshot INTO snapshot FROM app.job_party_snapshot s JOIN app.job_party_current x ON(x.tenant_id,x.binding_id)=(s.tenant_id,s.binding_id) WHERE s.tenant_id=p_tenant AND s.job_id=p_job;
 IF snapshot IS NULL THEN RAISE EXCEPTION 'JOB_PARTIES_REQUIRED' USING ERRCODE='22023'; END IF;
 RETURN snapshot;
END;
END
$fn$;

  CREATE OR REPLACE FUNCTION app.require_watchdog_live(p_job uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, app AS $fn$
DECLARE delegated boolean;
BEGIN
 -- LP6D_BOUND: run before original DECLARE initializers and business locks.
 PERFORM app.current_actor();
 -- Customer evidence triggers retain the customer's existing LP-6c request, scoped
 -- to this tenant, job and command. A NULL actor alone never grants access.
 delegated := app.current_actor() IS NULL AND app.lp6d_has_delegated_scope('JobSource.customer_message',p_job);
 IF NOT delegated THEN
 IF app.current_actor() IS NULL OR lower(nullif(current_setting('app.tenant_id',true),'')) IS DISTINCT FROM app.current_tenant()::text THEN
  RAISE EXCEPTION 'REQUEST_BINDING_REFUSED' USING ERRCODE='42501';
 END IF;
 END IF;
DECLARE tenant uuid; lifecycle text;
BEGIN
  tenant := nullif(current_setting('app.tenant_id', true), '')::uuid;
  IF tenant IS NULL THEN RAISE EXCEPTION 'JOB_NOT_FOUND' USING ERRCODE='42501'; END IF;
  -- V2-FL-FX: app.job's firm rule on the member path; another firm's job reads as missing.
  -- The delegated customer-message path is already scoped to this job and command.
  SELECT status INTO lifecycle FROM app.job WHERE tenant_id=tenant AND id=p_job
   AND (delegated OR NOT app.v2_job_hidden(tenant,p_job::text)) FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'JOB_NOT_FOUND' USING ERRCODE='42501'; END IF;
  IF lifecycle <> 'live' THEN RAISE EXCEPTION 'JOB_NOT_LIVE' USING ERRCODE='P0001'; END IF;
END;
END
$fn$;
END
$v2$;

COMMIT;
