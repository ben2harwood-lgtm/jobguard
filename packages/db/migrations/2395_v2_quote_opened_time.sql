-- v2-after: 2348_v2_pilot_customer_quote_link
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;
  -- The shared schema pass precedes the V2 job policy (2106).
  IF to_regprocedure('app.v2_job_hidden(uuid,text)') IS NULL THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;

  -- A pilot link can be redeemed repeatedly. consumed_at moves on every visit.
  -- Return only the first successful redemption of this job's exact quote document.
  CREATE OR REPLACE FUNCTION app.v2_quote_opened_at(j uuid, doc uuid) RETURNS timestamptz
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $read$
    SELECT min(s.issued_at)
      FROM app.job b
      JOIN app.customer_portal_grant g ON (g.tenant_id,g.job_id) = (b.tenant_id,b.id)
      JOIN app.customer_portal_session s ON (s.tenant_id,s.job_id,s.customer_id,s.grant_id)
        = (g.tenant_id,g.job_id,g.customer_id,g.id)
     WHERE b.tenant_id = app.lp11_policy_tenant()
       AND app.current_actor() IS NOT NULL
       AND NOT app.v2_job_hidden(b.tenant_id, b.id::text)
       AND b.id = j AND g.quote_document_id = doc
  $read$;
  REVOKE ALL ON FUNCTION app.v2_quote_opened_at(uuid,uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_quote_opened_at(uuid,uuid) TO jobguard_runtime;
END
$v2$;
COMMIT;
