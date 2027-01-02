-- v2-after: 2274_v2_pilot_identity, 2275_v2_pilot_first_owner
-- ACCOUNT-DELETE (RED, sign-in and personal data). A builder deletes their own account from the app or the web page.
-- identity.v2_delete_own_account(session digest, address on the page), called only by the identity login for the signed-in person:
--  1. ends their membership of each firm; if they were a firm's last owner, every membership of that firm ends;
--  2. ends every sign-in they have open;
--  3. erases their email address: the sign-in record and its codes are deleted, and each invitation keeps its row
--     with the address replaced by its own 'deleted-<invitation id>@deleted.invalid';
--  4. writes one append-only row with ids only, so a restored backup can have the deletion applied again.
-- The sign-in must be at most 10 minutes old, so a phone left signed in can't be used to delete the account, and the
-- address the person was shown must be the signed-in person's own.
-- A closed firm stays closed: control_plane.v2_closed_firm_guard refuses any new, revived or moved membership of it.
-- Job, quote and accounting records are NOT deleted here (docs/operations/account-deletion.md says when they go).
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;

  CREATE TABLE IF NOT EXISTS control_plane.v2_account_deletion (
    id uuid PRIMARY KEY,
    identity_user_id uuid NOT NULL UNIQUE REFERENCES identity.identity_user(id),
    -- The firms this left with no owner. Their records run out under the keep rule.
    closed_tenant_ids uuid[] NOT NULL,
    deleted_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  ALTER TABLE control_plane.v2_account_deletion ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON control_plane.v2_account_deletion FROM PUBLIC, jobguard_runtime, jobguard_identity, jobguard_infrastructure, jobguard_worker;
  IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = 'control_plane.v2_account_deletion'::regclass AND tgname = 'v2_account_deletion_append_only') THEN
    CREATE TRIGGER v2_account_deletion_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON control_plane.v2_account_deletion
      FOR EACH STATEMENT EXECUTE FUNCTION control_plane.v2_pilot_append_only();
  END IF;

  -- A closed firm never gets another member, whoever writes it (an invitation sent before it closed, single sign-on,
  -- a later routine). Every row takes the firm's key 54, which deletion holds, so a membership written at the same
  -- moment waits and then sees the firm closed.
  CREATE OR REPLACE FUNCTION control_plane.v2_closed_firm_guard() RETURNS trigger
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF NEW.revoked_at IS NOT NULL THEN RETURN NEW; END IF;
    -- Under any other isolation the check after the wait would still read the time before it.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'MEMBERSHIP_NEEDS_READ_COMMITTED' USING ERRCODE = '25000';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text, 54));
    IF EXISTS (SELECT FROM control_plane.v2_account_deletion d WHERE NEW.tenant_id = ANY (d.closed_tenant_ids)) THEN
      RAISE EXCEPTION 'FIRM_CLOSED' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $fn$;
  REVOKE ALL ON FUNCTION control_plane.v2_closed_firm_guard() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_closed_firm_guard ON app.membership;
  CREATE TRIGGER v2_closed_firm_guard BEFORE INSERT ON app.membership
    FOR EACH ROW EXECUTE FUNCTION control_plane.v2_closed_firm_guard();
  DROP TRIGGER IF EXISTS v2_closed_firm_revive_guard ON app.membership;
  CREATE TRIGGER v2_closed_firm_revive_guard BEFORE UPDATE OF revoked_at, tenant_id ON app.membership
    FOR EACH ROW WHEN (NEW.revoked_at IS NULL AND (OLD.revoked_at IS NOT NULL OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id)) EXECUTE FUNCTION control_plane.v2_closed_firm_guard();

  -- 0111's rule stays: an invitation is immutable except for its one acceptance. The one addition: its address may
  -- be replaced by that invitation's own tombstone, with every other column unchanged. A tombstone is never accepted.
  CREATE OR REPLACE FUNCTION identity.guard_invitation() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, identity AS $fn$
  BEGIN
    IF TG_OP = 'UPDATE' AND NEW.email = 'deleted-' || OLD.id::text || '@deleted.invalid'
      AND to_jsonb(NEW) - 'email' = to_jsonb(OLD) - 'email' THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND OLD.email LIKE '%@deleted.invalid' THEN
      RAISE EXCEPTION 'invitation grant is immutable' USING ERRCODE='55000'; END IF;
    IF TG_OP='DELETE' OR OLD.accepted_at IS NOT NULL OR NEW.accepted_at IS NULL OR
     ROW(NEW.environment,NEW.id,NEW.email,NEW.tenant_id,NEW.account_id,NEW.role,NEW.expires_at,NEW.issuer_user_id)
     IS DISTINCT FROM ROW(OLD.environment,OLD.id,OLD.email,OLD.tenant_id,OLD.account_id,OLD.role,OLD.expires_at,OLD.issuer_user_id)
    THEN RAISE EXCEPTION 'invitation grant is immutable' USING ERRCODE='55000'; END IF;
    RETURN NEW;
  END $fn$;

  CREATE OR REPLACE FUNCTION identity.v2_delete_own_account(p_session_digest char(64), p_address text) RETURNS jsonb
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    s identity.session;
    address text;
    held uuid;
    t uuid;
    firms integer;
    actor uuid;
    last_owner boolean;
    closed uuid[] := '{}';
    gone uuid;
    receipt uuid := gen_random_uuid();
    checked_at timestamptz;
  BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'ACCOUNT_DELETE_REFUSED' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO s FROM identity.session x WHERE x.token_digest = p_session_digest;
    IF NOT FOUND THEN RAISE EXCEPTION 'UNAUTHENTICATED' USING ERRCODE = '28000'; END IF;
    SELECT e.email INTO address FROM identity.user_email e WHERE e.user_id = s.user_id;
    IF address IS NULL THEN RAISE EXCEPTION 'UNAUTHENTICATED' USING ERRCODE = '28000'; END IF;
    -- Same order as signing in: the address's key, then the firm's, then the rows. So no code or invitation for this
    -- address can be redeemed while it is being deleted.
    PERFORM pg_advisory_xact_lock(hashtextextended('identity-email:' || address, 0));
    -- The app works with exactly one firm per sign-in. More than one live membership needs a person to look at it.
    SELECT count(*), min(m.tenant_id::text)::uuid, min(m.id::text)::uuid INTO firms, t, held FROM identity.current_memberships(s.user_id) m;
    IF firms > 1 THEN RAISE EXCEPTION 'ACCOUNT_DELETE_NEEDS_HELP' USING ERRCODE = '42501'; END IF;
    IF t IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended(t::text, 54)); END IF;
    -- Read again after every wait: a session ended meanwhile can't delete anything.
    SELECT * INTO s FROM identity.session x WHERE x.token_digest = p_session_digest FOR UPDATE;
    IF NOT FOUND OR s.revoked_at IS NOT NULL OR s.expires_at <= clock_timestamp()
      OR s.environment <> (CASE WHEN app.v2_is_pilot() THEN 'pilot_no_charge' ELSE 'synthetic_demo' END) THEN
      RAISE EXCEPTION 'UNAUTHENTICATED' USING ERRCODE = '28000';
    END IF;
    IF NOT EXISTS (SELECT FROM identity.user_email e WHERE e.user_id = s.user_id AND e.email = address) THEN
      RAISE EXCEPTION 'UNAUTHENTICATED' USING ERRCODE = '28000';
    END IF;
    -- The page showed one address. If another account has signed in on this browser since, nobody confirmed deleting it.
    IF p_address IS DISTINCT FROM address THEN
      RAISE EXCEPTION 'ACCOUNT_DELETE_SIGN_IN_AGAIN' USING ERRCODE = '42501';
    END IF;
    -- The time the code was accepted, from the sign-in's own log row.
    checked_at := clock_timestamp();
    IF NOT EXISTS (SELECT FROM identity.security_event e WHERE e.subject_id = s.id AND e.event_type = 'session.issued'
      AND e.created_at BETWEEN checked_at - interval '10 minutes' AND checked_at) THEN
      RAISE EXCEPTION 'ACCOUNT_DELETE_SIGN_IN_AGAIN' USING ERRCODE = '42501';
    END IF;
    -- Removed from the firm meanwhile: there is no membership left to end. Anything else new needs a person.
    IF EXISTS (SELECT FROM identity.current_memberships(s.user_id) m WHERE (m.tenant_id, m.id) IS DISTINCT FROM (t, held)) THEN
      RAISE EXCEPTION 'ACCOUNT_DELETE_NEEDS_HELP' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT FROM identity.current_memberships(s.user_id)) THEN held := NULL; END IF;
    -- A session narrowed by a company's single sign-on belongs to that company's administrator.
    IF identity.sso_session_scope(s.id) IS NOT NULL THEN
      RAISE EXCEPTION 'ACCOUNT_DELETE_NEEDS_HELP' USING ERRCODE = '42501';
    END IF;

    -- A live membership this sign-in may not use (the company requires single sign-on) is never left behind quietly.
    IF held IS NOT NULL AND NOT EXISTS (SELECT FROM identity.sso_session_memberships(s.user_id, s.id) m WHERE m.tenant_id = t AND m.id = held) THEN
      RAISE EXCEPTION 'ACCOUNT_DELETE_NEEDS_HELP' USING ERRCODE = '42501';
    END IF;

    IF held IS NOT NULL THEN
      PERFORM app.bind_request('real', p_session_digest, t);
      actor := app.current_actor();
      IF actor IS DISTINCT FROM held THEN RAISE EXCEPTION 'ACCOUNT_DELETE_REFUSED' USING ERRCODE = '42501'; END IF;
      PERFORM set_config('app.tenant_id', t::text, true);
      -- Lock every live membership first, then decide who is the last owner. Key 54 keeps new ones out.
      PERFORM 1 FROM app.membership m WHERE m.tenant_id = t AND m.revoked_at IS NULL ORDER BY m.id FOR UPDATE;
      -- Removed or run out while waiting: nothing is decided on a membership that is no longer live.
      checked_at := clock_timestamp();
      IF NOT EXISTS (SELECT FROM app.membership m WHERE m.tenant_id = t AND m.id = actor AND m.identity_user_id = s.user_id
        AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > checked_at)
        AND NOT EXISTS (SELECT FROM app.contractor_membership_revocation r WHERE (r.tenant_id, r.membership_id) = (m.tenant_id, m.id))) THEN
        RAISE EXCEPTION 'ACCOUNT_DELETE_SIGN_IN_AGAIN' USING ERRCODE = '42501';
      END IF;
      last_owner := EXISTS (SELECT FROM app.membership m WHERE m.tenant_id = t AND m.id = actor AND m.role = 'owner')
        AND NOT EXISTS (SELECT FROM app.membership m WHERE m.tenant_id = t AND m.id <> actor AND m.role = 'owner'
          AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > checked_at)
          AND NOT EXISTS (SELECT FROM app.contractor_membership_revocation r WHERE (r.tenant_id, r.membership_id) = (m.tenant_id, m.id)));
      IF last_owner THEN closed := ARRAY[t]; END IF;
      -- Every change to the firm's own rows is made before its one audit entry, whose lock is the firm's audit head.
      -- The person's own membership ends last, so the entry is still written in their name.
      INSERT INTO app.role_grant_revocation(tenant_id, id, grant_id)
        SELECT t, gen_random_uuid(), g.id FROM app.role_grant g JOIN app.membership m ON (m.tenant_id, m.id) = (g.tenant_id, g.membership_id)
          WHERE g.tenant_id = t AND m.revoked_at IS NULL AND (m.id = actor OR last_owner)
          AND NOT EXISTS (SELECT FROM app.role_grant_revocation r WHERE r.tenant_id = t AND r.grant_id = g.id);
      UPDATE app.membership m SET revoked_at = clock_timestamp()
        WHERE m.tenant_id = t AND m.id <> actor AND last_owner AND m.revoked_at IS NULL;
      PERFORM app.lp4_seal_audit(jsonb_build_array(jsonb_build_object(
        'id', gen_random_uuid(), 'version', 'audit.v1', 'actorRef', 'membership:' || actor::text,
        'eventType', 'membership.removed', 'subjectType', 'membership', 'subjectRef', actor::text,
        'payload', jsonb_build_object('references', jsonb_build_object(
            'disposition', CASE WHEN last_owner THEN 'account_deleted_firm_closed' ELSE 'account_deleted' END),
          'classifications', jsonb_build_object('action', 'security')))), 'checked_operation');
      IF app.current_actor() IS DISTINCT FROM actor OR app.current_tenant() IS DISTINCT FROM t THEN
        RAISE EXCEPTION 'ACCOUNT_DELETE_REFUSED' USING ERRCODE = '42501';
      END IF;
      UPDATE app.membership SET revoked_at = clock_timestamp() WHERE tenant_id = t AND id = actor AND revoked_at IS NULL;
      PERFORM set_config('app.tenant_id', '', true);
    END IF;

    -- Every sign-in this person has open, on every device.
    PERFORM 1 FROM identity.session x WHERE x.user_id = s.user_id AND x.revoked_at IS NULL ORDER BY x.id FOR UPDATE;
    FOR gone IN UPDATE identity.session SET revoked_at = clock_timestamp() WHERE user_id = s.user_id AND revoked_at IS NULL RETURNING id LOOP
      INSERT INTO identity.security_event(id, event_type, subject_id) VALUES (gen_random_uuid(), 'session.revoked', gone);
    END LOOP;
    DELETE FROM identity.challenge WHERE email = address;
    UPDATE identity.invitation SET email = 'deleted-' || id::text || '@deleted.invalid' WHERE email = address;
    DELETE FROM identity.user_email WHERE user_id = s.user_id;
    INSERT INTO control_plane.v2_account_deletion(id, identity_user_id, closed_tenant_ids) VALUES (receipt, s.user_id, closed);
    RETURN jsonb_build_object('version', 'identity-account-deleted.v1', 'receipt', receipt);
  END $fn$;
  REVOKE ALL ON FUNCTION identity.v2_delete_own_account(char, text) FROM PUBLIC, jobguard_runtime, jobguard_infrastructure, jobguard_worker;
  GRANT EXECUTE ON FUNCTION identity.v2_delete_own_account(char, text) TO jobguard_identity;
END $v2$;

COMMIT;
