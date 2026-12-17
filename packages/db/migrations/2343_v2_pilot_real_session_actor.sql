-- v2-after: 2003_v2_work_plan_edits, 2217_v2_walk_record, 2273_v2_deployment, 2276_v2_pilot_linked_practice_off
-- P4 pilot feature mode (migration 2343). V2 commands find their acting member through app.v2_work_plan_editor
-- (2003) and app.v2_walk_editor (2217). Both know only linked practice credentials, which 2276 turns off in pilot,
-- so on the pilot server no V2 command could name an actor. In pilot only, both now answer the member of the
-- request's own LP-6 binding when, and only when, that binding is a REAL identity session for the bound tenant
-- (lp6_session_authority 'real' checked the live session and its membership when the request was bound). The
-- digest the caller presents is ignored in pilot: authority comes from protected transaction state, never input.
-- Rehearsal: both bodies return exactly what 2003/2217 return today. Owners and grants are unchanged.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN
    RETURN;
  END IF;

  -- The binding reader belongs to jobguard_binding_owner, like 0765's other binding accessors.
  GRANT CREATE ON SCHEMA app TO jobguard_binding_owner;
  CREATE OR REPLACE FUNCTION app.v2_pilot_bound_real_actor()
  RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    bound control_plane.request_binding;
  BEGIN
    IF NOT app.lp11_request_binding_present() THEN RETURN NULL; END IF;
    bound := app.lp6_bound_request();
    -- The tenant the transaction works in must be the bound one (as current_firm_profile_key requires).
    IF bound.credential_kind IS DISTINCT FROM 'real' OR bound.tenant_id IS DISTINCT FROM app.lp11_policy_tenant()
      OR bound.tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
      RETURN NULL;
    END IF;
    RETURN bound.actor_id;
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM = 'REQUEST_BINDING_REFUSED' THEN RETURN NULL; END IF;
    RAISE;
  END $fn$;
  ALTER FUNCTION app.v2_pilot_bound_real_actor() OWNER TO jobguard_binding_owner;
  REVOKE ALL ON FUNCTION app.v2_pilot_bound_real_actor() FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_bound_real_actor() TO jobguard_migration;
  REVOKE CREATE ON SCHEMA app FROM jobguard_binding_owner;

  SET LOCAL ROLE jobguard_migration;

  CREATE OR REPLACE FUNCTION app.v2_work_plan_editor(credential_digest text)
  RETURNS uuid
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $actor$
    SELECT CASE WHEN app.v2_is_pilot() THEN app.v2_pilot_bound_real_actor() ELSE (
      SELECT c.membership_id
      FROM control_plane.identity_practice_credential c
      CROSS JOIN LATERAL app.linked_practice_authority(c.token_digest::text) authority
      WHERE c.token_digest = credential_digest
        AND (SELECT app.lp11_policy_tenant()) IS NOT NULL
        AND (SELECT app.current_firm_profile_key()) = 'practice:' || authority.owner_digest
    ) END
  $actor$;

  CREATE OR REPLACE FUNCTION app.v2_walk_editor(credential_digest text)
  RETURNS uuid
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $actor$
    SELECT CASE WHEN app.v2_is_pilot() THEN app.v2_pilot_bound_real_actor() ELSE (
      SELECT c.membership_id
      FROM control_plane.identity_practice_credential c
      CROSS JOIN LATERAL app.linked_practice_authority(c.token_digest::text) authority
      WHERE c.token_digest = credential_digest
        AND (SELECT app.lp11_policy_tenant()) IS NOT NULL
        AND (SELECT app.current_firm_profile_key()) = 'practice:' || authority.owner_digest
    ) END
  $actor$;
END
$v2$;

COMMIT;
