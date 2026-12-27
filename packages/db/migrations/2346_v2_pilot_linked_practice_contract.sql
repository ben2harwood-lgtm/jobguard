-- v2-after: 2343_v2_pilot_linked_practice_redeemed, 2275_v2_pilot_first_owner
-- P1b's body for P4's contract (migration 2346). 2343 creates app.v2_pilot_linked_practice_allowed answering
-- false, and only if it does not exist yet. 2346 replaces it with the real answer: true in pilot for a membership
-- that a redeemed pilot-operator owner invitation made (2275's control_plane.v2_pilot_first_owner), while the
-- firm's membership locator still points at it. Activeness is re-checked by linked_practice_authority, which runs
-- right after this guard and refuses a revoked or expired owner membership.
-- This body was in 2275; it moved here so the function has one last definer, after 2343 (tools/v2/migration-order.mjs).
-- Rehearsal: unchanged (app.v2_is_pilot() is false there).
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;

  CREATE OR REPLACE FUNCTION app.v2_pilot_linked_practice_allowed(identity_tenant uuid, membership uuid)
    RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
    AS $fn$
      SELECT app.v2_is_pilot() AND EXISTS (
        SELECT FROM control_plane.v2_pilot_first_owner o
          JOIN identity.membership_locator l
            ON (l.user_id, l.tenant_id, l.membership_id) = (o.identity_user_id, o.tenant_id, o.membership_id)
         WHERE (o.tenant_id, o.membership_id) = (identity_tenant, membership))
    $fn$;
  ALTER FUNCTION app.v2_pilot_linked_practice_allowed(uuid, uuid) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_pilot_linked_practice_allowed(uuid, uuid) FROM PUBLIC;
END $v2$;

COMMIT;
