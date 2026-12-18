-- v2-after: 2274_v2_pilot_identity
-- P1b pilot first owner (migration 2275): the operator invites a firm's first owner, and that owner redeems it
-- through the ordinary email-code sign-in. General signup stays closed in pilot.
-- 1. app.v2_pilot_invite_first_owner(firm name, email): the operator's only authority (EXECUTE: jobguard_migration).
--    It creates the pilot firm (an identity tenant and account) or reuses one that has never had a member, and writes
--    one single-use, 72-hour 'owner' invitation with issuer_kind 'pilot_operator' and no issuer.
-- 2. Its delivery is recorded in control_plane.v2_pilot_owner_invite_delivery (kind 'pilot_first_owner', bound to the
--    invitation, never to a membership). P3's 'pilot_owner_invite' email sends it; nothing is sent here.
-- 3. identity.provision_verified_challenge gains a pilot branch: a pilot_operator owner invitation is redeemed only in
--    pilot, unused, unexpired, for the exact verified address, while the firm has never had a member (checked under
--    the firm row lock). The owner membership takes its tenant and account from the INVITATION. Every other path is
--    unchanged, except that pilot refuses general signup.
-- 4. app.v2_pilot_linked_practice_allowed (P4's contract, 2343): true for a membership a redeemed operator invitation
--    made, while the firm's locator still points at it. linked_practice_parent accepts a pilot session in pilot.
BEGIN;

DO $v2$
DECLARE
  definition text;
  -- provision_verified_challenge (0765): two exact anchors.
  signup_anchor constant text := E'IF c.purpose=''signin'' AND u IS NULL THEN RETURN NULL; END IF;';
  signup_guard constant text := E'IF c.purpose=''signin'' AND u IS NULL THEN RETURN NULL; END IF;\n -- V2 2275: no general signup in pilot.\n IF c.purpose=''signup'' AND app.v2_is_pilot() THEN RETURN NULL; END IF;';
  invite_anchor constant text := E'IF NOT (SELECT allowed FROM identity.sso_invitation_accept_allowed(i.id)) THEN RETURN NULL; END IF;';
  invite_branch constant text := E'IF NOT (SELECT allowed FROM identity.sso_invitation_accept_allowed(i.id)) THEN RETURN NULL; END IF;\n  -- V2 2275: a pilot operator invitation is redeemed only by the pilot first-owner path.\n  IF i.issuer_kind=''pilot_operator'' THEN\n   u:=identity.v2_pilot_redeem_first_owner(c,i,u);\n   IF u IS NULL THEN RETURN NULL; END IF;\n   INSERT INTO identity.security_event VALUES(gen_random_uuid(),''identity.verified'',c.id,clock_timestamp());\n   RETURN u;\n  END IF;';
  -- linked_practice_parent (0765): the session environment check.
  session_anchor constant text := E'IF s.environment<>''synthetic_demo'' OR';
  session_guard constant text := E'IF s.environment<>(CASE WHEN app.v2_is_pilot() THEN ''pilot_no_charge'' ELSE ''synthetic_demo'' END) OR';
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;

  -- Pilot firms. The registry is the firm row the operator and the redemption lock; name_key finds a re-invite.
  CREATE TABLE IF NOT EXISTS control_plane.v2_pilot_firm (
    tenant_id uuid PRIMARY KEY REFERENCES control_plane.tenant(id),
    account_id uuid NOT NULL,
    name_key text NOT NULL UNIQUE CHECK (name_key = lower(name_key) AND length(name_key) BETWEEN 1 AND 120),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (tenant_id, account_id)
  );
  -- Transaction-local proof that the operator function is the writer of a pilot_operator invitation.
  CREATE UNLOGGED TABLE IF NOT EXISTS control_plane.v2_pilot_invite_scope (
    transaction_id xid8 NOT NULL,
    invitation_id uuid NOT NULL,
    PRIMARY KEY (transaction_id, invitation_id)
  );
  -- The owner invitation's delivery: bound to the invitation; there is no membership yet.
  CREATE TABLE IF NOT EXISTS control_plane.v2_pilot_owner_invite_delivery (
    invitation_id uuid PRIMARY KEY REFERENCES identity.invitation(id),
    kind text NOT NULL DEFAULT 'pilot_first_owner' CHECK (kind = 'pilot_first_owner'),
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'provider_accepted', 'outcome_unknown')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  -- One redeemed first owner per firm. P4 reads this (through the contract below) to admit linked practice.
  CREATE TABLE IF NOT EXISTS control_plane.v2_pilot_first_owner (
    invitation_id uuid PRIMARY KEY REFERENCES identity.invitation(id),
    tenant_id uuid NOT NULL UNIQUE,
    account_id uuid NOT NULL,
    membership_id uuid NOT NULL,
    identity_user_id uuid NOT NULL REFERENCES identity.identity_user(id),
    redeemed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (tenant_id, account_id) REFERENCES control_plane.v2_pilot_firm(tenant_id, account_id),
    FOREIGN KEY (tenant_id, membership_id, identity_user_id) REFERENCES app.membership(tenant_id, id, identity_user_id)
  );
  -- Operator audit: no address, only its hash. Append-only.
  CREATE TABLE IF NOT EXISTS control_plane.v2_pilot_audit (
    id uuid PRIMARY KEY,
    event_type text NOT NULL CHECK (event_type IN ('v2.pilot.first_owner_invited', 'v2.pilot.first_owner_redeemed')),
    tenant_id uuid NOT NULL REFERENCES control_plane.tenant(id),
    invitation_id uuid NOT NULL REFERENCES identity.invitation(id),
    email_sha256 char(64) NOT NULL CHECK (email_sha256 ~ '^[0-9a-f]{64}$'),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  ALTER TABLE control_plane.v2_pilot_firm OWNER TO jobguard_migration;
  ALTER TABLE control_plane.v2_pilot_invite_scope OWNER TO jobguard_migration;
  ALTER TABLE control_plane.v2_pilot_owner_invite_delivery OWNER TO jobguard_migration;
  ALTER TABLE control_plane.v2_pilot_first_owner OWNER TO jobguard_migration;
  ALTER TABLE control_plane.v2_pilot_audit OWNER TO jobguard_migration;
  ALTER TABLE control_plane.v2_pilot_firm ENABLE ROW LEVEL SECURITY;
  ALTER TABLE control_plane.v2_pilot_invite_scope ENABLE ROW LEVEL SECURITY;
  ALTER TABLE control_plane.v2_pilot_owner_invite_delivery ENABLE ROW LEVEL SECURITY;
  ALTER TABLE control_plane.v2_pilot_first_owner ENABLE ROW LEVEL SECURITY;
  ALTER TABLE control_plane.v2_pilot_audit ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON control_plane.v2_pilot_firm, control_plane.v2_pilot_invite_scope, control_plane.v2_pilot_owner_invite_delivery,
    control_plane.v2_pilot_first_owner, control_plane.v2_pilot_audit
    FROM PUBLIC, jobguard_runtime, jobguard_identity, jobguard_infrastructure, jobguard_worker;

  CREATE OR REPLACE FUNCTION control_plane.v2_pilot_append_only() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    RAISE EXCEPTION 'V2_PILOT_RECORD_IMMUTABLE' USING ERRCODE = '42501';
  END $fn$;
  ALTER FUNCTION control_plane.v2_pilot_append_only() OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION control_plane.v2_pilot_append_only() FROM PUBLIC;
  IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = 'control_plane.v2_pilot_audit'::regclass AND tgname = 'v2_pilot_append_only') THEN
    CREATE TRIGGER v2_pilot_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON control_plane.v2_pilot_audit
      FOR EACH STATEMENT EXECUTE FUNCTION control_plane.v2_pilot_append_only();
  END IF;
  IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = 'control_plane.v2_pilot_first_owner'::regclass AND tgname = 'v2_pilot_append_only') THEN
    CREATE TRIGGER v2_pilot_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON control_plane.v2_pilot_first_owner
      FOR EACH STATEMENT EXECUTE FUNCTION control_plane.v2_pilot_append_only();
  END IF;

  -- Plan check 2: only app.v2_pilot_invite_first_owner writes issuer_kind 'pilot_operator' (it leaves a
  -- transaction-local scope row first), and no UPDATE changes an invitation's issuer_kind.
  CREATE OR REPLACE FUNCTION identity.v2_pilot_invitation_issuer() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF TG_OP = 'UPDATE' THEN
      IF NEW.issuer_kind IS DISTINCT FROM OLD.issuer_kind THEN
        RAISE EXCEPTION 'V2_PILOT_ISSUER_IMMUTABLE' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.issuer_kind = 'pilot_operator' THEN
      DELETE FROM control_plane.v2_pilot_invite_scope
       WHERE transaction_id = pg_current_xact_id() AND invitation_id = NEW.id;
      IF NOT FOUND THEN RAISE EXCEPTION 'V2_PILOT_OPERATOR_ONLY' USING ERRCODE = '42501'; END IF;
    END IF;
    RETURN NEW;
  END $fn$;
  ALTER FUNCTION identity.v2_pilot_invitation_issuer() OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION identity.v2_pilot_invitation_issuer() FROM PUBLIC;
  IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = 'identity.invitation'::regclass AND tgname = 'v2_pilot_invitation_issuer') THEN
    CREATE TRIGGER v2_pilot_invitation_issuer BEFORE INSERT OR UPDATE ON identity.invitation
      FOR EACH ROW EXECUTE FUNCTION identity.v2_pilot_invitation_issuer();
  END IF;

  -- The operator authority.
  CREATE OR REPLACE FUNCTION app.v2_pilot_invite_first_owner(p_firm_name text, p_owner_email text)
    RETURNS TABLE (firm_key uuid, invitation_id uuid)
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    firm_name text := btrim(normalize(coalesce(p_firm_name, ''), NFC));
    firm_key_text text := normalize(lower(btrim(coalesce(p_firm_name, ''))), NFC);
    address text := normalize(lower(btrim(coalesce(p_owner_email, ''))), NFC);
    firm control_plane.v2_pilot_firm;
    t uuid; a uuid; invite uuid := gen_random_uuid();
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR NOT app.v2_is_pilot() THEN
      RAISE EXCEPTION 'V2_PILOT_ONLY' USING ERRCODE = '42501';
    END IF;
    IF length(firm_name) NOT BETWEEN 1 AND 120 OR firm_name ~ '[[:cntrl:]]' THEN
      RAISE EXCEPTION 'V2_PILOT_FIRM_NAME_INVALID' USING ERRCODE = '22023';
    END IF;
    IF address !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:].]+$' OR length(address) > 320 OR address LIKE '%.invalid' THEN
      RAISE EXCEPTION 'V2_PILOT_EMAIL_INVALID' USING ERRCODE = '22023';
    END IF;
    -- One operator call per firm name at a time; then the firm's tenant key (redemption takes the same key first).
    PERFORM pg_advisory_xact_lock(hashtextextended('v2-pilot-firm:' || firm_key_text, 0));
    SELECT f.tenant_id INTO t FROM control_plane.v2_pilot_firm f WHERE f.name_key = firm_key_text;
    IF t IS NOT NULL THEN
      PERFORM pg_advisory_xact_lock(hashtextextended(t::text, 54));
      SELECT * INTO firm FROM control_plane.v2_pilot_firm f WHERE f.tenant_id = t FOR UPDATE;
      a := firm.account_id;
      -- 2001's fictional practice firms are never pilot firms.
      IF t IN ('11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333') THEN
        RAISE EXCEPTION 'V2_PILOT_FICTIONAL_FIRM' USING ERRCODE = '42501';
      END IF;
      IF EXISTS (SELECT FROM identity.membership_locator l WHERE l.tenant_id = t)
        OR EXISTS (SELECT FROM control_plane.v2_pilot_first_owner o WHERE o.tenant_id = t) THEN
        RAISE EXCEPTION 'V2_PILOT_FIRM_HAS_MEMBERS' USING ERRCODE = '42501';
      END IF;
    ELSE
      t := gen_random_uuid(); a := gen_random_uuid();
      INSERT INTO control_plane.tenant(id) VALUES (t);
      PERFORM set_config('app.tenant_id', t::text, true);
      INSERT INTO app.account(id, tenant_id, name) VALUES (a, t, firm_name);
      INSERT INTO control_plane.v2_pilot_firm(tenant_id, account_id, name_key) VALUES (t, a, firm_key_text);
    END IF;
    INSERT INTO control_plane.v2_pilot_invite_scope VALUES (pg_current_xact_id(), invite);
    INSERT INTO identity.invitation(environment, id, email, tenant_id, account_id, role, expires_at, issuer_user_id, issuer_kind)
      VALUES ('pilot_no_charge', invite, address, t, a, 'owner', clock_timestamp() + interval '72 hours', NULL, 'pilot_operator');
    INSERT INTO control_plane.v2_pilot_owner_invite_delivery(invitation_id) VALUES (invite);
    INSERT INTO identity.security_event VALUES (gen_random_uuid(), 'invitation.created', invite, clock_timestamp());
    INSERT INTO control_plane.v2_pilot_audit(id, event_type, tenant_id, invitation_id, email_sha256)
      VALUES (gen_random_uuid(), 'v2.pilot.first_owner_invited', t, invite, encode(sha256(convert_to(address, 'UTF8')), 'hex'));
    PERFORM set_config('app.tenant_id', '', true);
    RETURN QUERY SELECT t, invite;
  END $fn$;
  ALTER FUNCTION app.v2_pilot_invite_first_owner(text, text) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_pilot_invite_first_owner(text, text) FROM PUBLIC, jobguard_runtime, jobguard_identity;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_invite_first_owner(text, text) TO jobguard_migration;

  -- The redemption. Called only by provision_verified_challenge, after it has locked the challenge, taken the
  -- invitation tenant's key (54), locked the unused, unexpired invitation for the verified address, checked the
  -- request binding and the SSO gate. Returns the identity user, or NULL with nothing written.
  CREATE OR REPLACE FUNCTION identity.v2_pilot_redeem_first_owner(c identity.challenge, i identity.invitation, existing uuid)
    RETURNS uuid
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE firm control_plane.v2_pilot_firm; u uuid := existing; m uuid := gen_random_uuid();
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR NOT app.v2_is_pilot()
      OR c.purpose <> 'invitation' OR c.invitation_id IS DISTINCT FROM i.id OR c.email IS DISTINCT FROM i.email
      OR i.issuer_kind <> 'pilot_operator' OR i.role <> 'owner' OR i.issuer_user_id IS NOT NULL
      OR i.accepted_at IS NOT NULL OR i.expires_at <= clock_timestamp() THEN
      RETURN NULL;
    END IF;
    SELECT * INTO firm FROM control_plane.v2_pilot_firm f
     WHERE (f.tenant_id, f.account_id) = (i.tenant_id, i.account_id) FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    -- The firm has never had a member: no locator (active or not) and no redeemed owner.
    IF EXISTS (SELECT FROM identity.membership_locator l WHERE l.tenant_id = i.tenant_id)
      OR EXISTS (SELECT FROM control_plane.v2_pilot_first_owner o WHERE o.tenant_id = i.tenant_id) THEN
      RETURN NULL;
    END IF;
    IF u IS NULL THEN
      u := gen_random_uuid();
      INSERT INTO identity.identity_user(id) VALUES (u);
      INSERT INTO identity.user_email(email, user_id) VALUES (c.email, u);
    END IF;
    -- Tenant and account come from the invitation row, never from the challenge or the request.
    INSERT INTO control_plane.lp11_invitation_scope VALUES (pg_current_xact_id(), i.tenant_id, i.account_id, u, u, m, 'owner');
    PERFORM set_config('app.tenant_id', i.tenant_id::text, true);
    INSERT INTO app.membership(id, tenant_id, account_id, identity_user_id, role) VALUES (m, i.tenant_id, i.account_id, u, 'owner');
    INSERT INTO identity.membership_locator VALUES (u, i.tenant_id, m);
    UPDATE identity.invitation SET accepted_at = clock_timestamp() WHERE id = i.id;
    DELETE FROM control_plane.lp11_invitation_scope WHERE transaction_id = pg_current_xact_id_if_assigned();
    INSERT INTO control_plane.v2_pilot_first_owner(invitation_id, tenant_id, account_id, membership_id, identity_user_id)
      VALUES (i.id, i.tenant_id, i.account_id, m, u);
    INSERT INTO control_plane.v2_pilot_audit(id, event_type, tenant_id, invitation_id, email_sha256)
      VALUES (gen_random_uuid(), 'v2.pilot.first_owner_redeemed', i.tenant_id, i.id, encode(sha256(convert_to(c.email, 'UTF8')), 'hex'));
    RETURN u;
  END $fn$;
  ALTER FUNCTION identity.v2_pilot_redeem_first_owner(identity.challenge, identity.invitation, uuid) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION identity.v2_pilot_redeem_first_owner(identity.challenge, identity.invitation, uuid) FROM PUBLIC;

  -- P4's contract (2343 creates it closed if absent). Activeness is re-checked by linked_practice_authority,
  -- which runs right after this guard and refuses a revoked or expired owner membership.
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

  -- provision_verified_challenge: keep 0765's body, owner and grants; add the two pilot lines.
  definition := pg_get_functiondef('identity.provision_verified_challenge(uuid)'::regprocedure);
  IF strpos(definition, invite_branch) = 0 THEN
    IF array_length(string_to_array(definition, signup_anchor), 1) <> 2
      OR array_length(string_to_array(definition, invite_anchor), 1) <> 2 THEN
      RAISE EXCEPTION 'V2_PROVISION_BODY_CHANGED';
    END IF;
    EXECUTE replace(replace(definition, signup_anchor, signup_guard), invite_anchor, invite_branch);
  END IF;

  -- linked_practice_parent: a pilot session (environment pilot_no_charge) is a parent only in pilot.
  definition := pg_get_functiondef('app.linked_practice_parent(text)'::regprocedure);
  IF strpos(definition, session_guard) = 0 THEN
    IF array_length(string_to_array(definition, session_anchor), 1) <> 2 THEN
      RAISE EXCEPTION 'V2_LINKED_PARENT_BODY_CHANGED';
    END IF;
    EXECUTE replace(definition, session_anchor, session_guard);
  END IF;
END $v2$;

COMMIT;
