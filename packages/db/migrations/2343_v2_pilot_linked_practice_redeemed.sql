-- v2-after: 2273_v2_deployment, 2276_v2_pilot_linked_practice_off
-- P4 pilot feature mode (migration 2343), decision B. Every screen and V2 command runs on linked practice:
-- a real identity sign-in linked to a practice credential. 2276 turned linked practice off in pilot entirely.
-- 2343 narrows that: in pilot, a linked credential is admitted only when
-- app.v2_pilot_linked_practice_allowed(identity tenant, membership) says the credential's real membership
-- may use the pilot. 2343 creates that function answering false (pilot stays closed), and only if it does
-- not exist yet. P1b's first-owner redemption (2275) owns its real body (a membership made by a redeemed
-- pilot-operator owner invitation, still active) and replaces it with CREATE OR REPLACE.
-- Rehearsal: unchanged (the guard is reached only when app.v2_is_pilot() is true).
BEGIN;

DO $v2$
DECLARE
  definition text;
  closed constant text := E'IF practice_kind=''credential'' THEN\n  IF app.v2_is_pilot() THEN RETURN; END IF;';
  narrowed constant text := E'IF practice_kind=''credential'' THEN\n  IF app.v2_is_pilot() AND NOT app.v2_pilot_linked_credential_allowed(p_credential) THEN RETURN; END IF;';
  branch constant text := 'IF practice_kind=''credential'' THEN';
  narrowed_line constant text := 'IF app.v2_is_pilot() AND NOT app.v2_pilot_linked_credential_allowed(p_credential) THEN RETURN; END IF;';
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;

  -- The contract P1b fills in. Created closed, never overwritten here.
  IF to_regprocedure('app.v2_pilot_linked_practice_allowed(uuid,uuid)') IS NULL THEN
    CREATE FUNCTION app.v2_pilot_linked_practice_allowed(identity_tenant uuid, membership uuid)
    RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
    AS $fn$ SELECT false $fn$;
    REVOKE ALL ON FUNCTION app.v2_pilot_linked_practice_allowed(uuid,uuid) FROM PUBLIC;
  END IF;

  -- The credential's own real membership, read from 0741's link row (never from the request).
  CREATE OR REPLACE FUNCTION app.v2_pilot_linked_credential_allowed(credential text)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
    SELECT coalesce((SELECT app.v2_pilot_linked_practice_allowed(c.identity_tenant_id, c.membership_id)
      FROM control_plane.identity_practice_credential c WHERE c.token_digest = credential), false)
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_pilot_linked_credential_allowed(text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_linked_credential_allowed(text) TO jobguard_session_lookup;

  RESET ROLE;
  -- Keep lp6_session_authority's current definition, owner and grants; swap only 2276's guard line.
  definition := pg_get_functiondef('app.lp6_session_authority(text,text,uuid)'::regprocedure);
  -- Already narrowed. Every V2 bootstrap pass re-runs 2276 then 2343 (P1c's schema step runs the late V2 migrations after
  -- the package pass), and 2276 looks only for its own guard, so it puts the closed guard back above the narrowed one.
  -- Take that re-added line out again, so the narrowed guard stays exactly once.
  IF strpos(definition, narrowed_line) > 0 THEN
    IF strpos(definition, closed) > 0 THEN EXECUTE replace(definition, closed, branch); END IF;
    RETURN;
  END IF;
  IF array_length(string_to_array(definition, closed), 1) <> 2 THEN
    RAISE EXCEPTION 'V2_LINKED_PRACTICE_GUARD_CHANGED';
  END IF;
  EXECUTE replace(definition, closed, narrowed);
END $v2$;

COMMIT;
