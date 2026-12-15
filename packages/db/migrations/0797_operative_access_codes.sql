BEGIN;
-- Deployed migrations run as jobguard_migration; giving routines to jobguard_session_lookup needs
-- CREATE on the schema for the new owner (0765 revoked it). Granted here, revoked before COMMIT.
GRANT CREATE ON SCHEMA identity TO jobguard_session_lookup;
-- C4 (Enterprise R1): controlled sign-in for operatives with no company email.
-- Plan: docs/planning/enterprise-r1-c4-operative-signin-plan.md (rev 3, PR #1202).
-- An owner adds an email-less operative and reads them a one-time, 30-minute code.
-- Redeeming it mints a 12-hour server-side identity.session bound to that one membership.
-- Codes are refused, and code sessions killed, while the tenant requires SSO or runs SCIM.

-- R3-1/R3-3: the code is bound to tenant, account, membership and user by one composite key.
ALTER TABLE app.membership ADD CONSTRAINT membership_account_identity_uq UNIQUE(tenant_id,id,account_id,identity_user_id);

-- A marker row is created only in the same transaction as a brand-new identity_user, so no
-- email, locator or membership for that user can exist or commit concurrently (any FK to the
-- uncommitted user fails). The triggers below refuse every later email, extra tenant or role.
CREATE TABLE identity.code_only_user (
 user_id uuid PRIMARY KEY REFERENCES identity.identity_user(id),
 tenant_id uuid NOT NULL, account_id uuid NOT NULL, membership_id uuid NOT NULL,
 display_name varchar(80) NOT NULL CHECK(display_name=btrim(display_name) AND length(display_name) BETWEEN 1 AND 80),
 created_by uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(tenant_id,membership_id,user_id),
 UNIQUE(tenant_id,account_id,membership_id,user_id),
 FOREIGN KEY(tenant_id,membership_id,account_id,user_id) REFERENCES app.membership(tenant_id,id,account_id,identity_user_id)
);
CREATE TABLE identity.operative_access_code (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL, account_id uuid NOT NULL, membership_id uuid NOT NULL, user_id uuid NOT NULL,
 selector char(8) NOT NULL UNIQUE CHECK(selector ~ '^[0-9A-HJKMNP-TV-Z]{8}$'),
 digest char(64) NOT NULL CHECK(digest ~ '^[0-9a-f]{64}$'),
 key_version smallint NOT NULL CHECK(key_version BETWEEN 1 AND 9),
 issued_by uuid NOT NULL, issued_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL,
 attempts smallint NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 consumed_at timestamptz, revoked_at timestamptz,
 revoke_reason varchar(20) CHECK(revoke_reason IN ('cancelled','superseded','sso_enabled','member_removed','signed_out','emergency')),
 CHECK(expires_at>issued_at AND expires_at<=issued_at+interval '30 minutes'),
 CHECK((revoked_at IS NULL)=(revoke_reason IS NULL)),
 CHECK(consumed_at IS NULL OR revoked_at IS NULL),
 FOREIGN KEY(tenant_id,account_id,membership_id,user_id) REFERENCES identity.code_only_user(tenant_id,account_id,membership_id,user_id)
);
-- "Open" is a state, not a time: neither consumed nor revoked. Expiry and lockout are checked at redeem.
CREATE UNIQUE INDEX operative_access_code_one_open ON identity.operative_access_code(membership_id)
 WHERE consumed_at IS NULL AND revoked_at IS NULL;
CREATE INDEX operative_access_code_issued ON identity.operative_access_code(membership_id,issued_at DESC);
-- Separate from identity.request_window: redeem throttling must never starve email sign-in.
-- A row is one redeem attempt. Step 1 writes it (definer-only: no role can insert or forge it) with
-- its transaction and code; step 2 requires that row, and deletes it on success so only refusals count.
CREATE TABLE identity.operative_redeem_window (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 ip_digest char(64) NOT NULL CHECK(ip_digest ~ '^[0-9a-f]{64}$'), requested_at timestamptz NOT NULL,
 transaction_id xid8 NOT NULL, code_id uuid
);
CREATE INDEX operative_redeem_window_lookup ON identity.operative_redeem_window(ip_digest,requested_at);
CREATE INDEX operative_redeem_window_attempt ON identity.operative_redeem_window(transaction_id,code_id);

-- How a session was made, for code sessions only (a side table: identity.session is unchanged).
-- One session per code; the session authorises only its bound membership.
CREATE TABLE identity.operative_session (
 session_id uuid PRIMARY KEY REFERENCES identity.session(id),
 source_code_id uuid NOT NULL UNIQUE REFERENCES identity.operative_access_code(id),
 tenant_id uuid NOT NULL, account_id uuid NOT NULL, membership_id uuid NOT NULL, user_id uuid NOT NULL,
 FOREIGN KEY(tenant_id,account_id,membership_id,user_id) REFERENCES identity.code_only_user(tenant_id,account_id,membership_id,user_id)
);

ALTER TABLE identity.security_event DROP CONSTRAINT security_event_event_type_check;
ALTER TABLE identity.security_event ADD CONSTRAINT security_event_event_type_check
 CHECK(event_type IN ('challenge.requested','session.issued','identity.verified','invitation.created','session.revoked',
  'operative.added','operative_code.issued','operative_code.revoked','operative_code.redeemed','operative_code.exhausted',
  'operative.sessions_revoked'));

DO $$ DECLARE n text; BEGIN
 FOREACH n IN ARRAY ARRAY['code_only_user','operative_access_code','operative_redeem_window','operative_session'] LOOP
  EXECUTE format('ALTER TABLE identity.%I OWNER TO jobguard_migration',n);
  EXECUTE format('REVOKE ALL ON identity.%I FROM PUBLIC,jobguard_runtime,jobguard_infrastructure,jobguard_identity',n);
 END LOOP;
END $$;
-- The roster read (identity.operative_roster) is the only way the identity role sees these rows.

-- Every session of a code-only user must have redeem provenance. identity.session is directly
-- insertable by the identity login, so the check runs at commit (finish inserts both rows).
CREATE FUNCTION identity.code_only_session_guard() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM identity.code_only_user c WHERE c.user_id=NEW.user_id)
  AND NOT EXISTS(SELECT 1 FROM identity.operative_session o WHERE o.session_id=NEW.id AND o.user_id=NEW.user_id) THEN
  RAISE EXCEPTION 'OPERATIVE_CODE_ONLY' USING ERRCODE='42501';
 END IF;
 RETURN NULL;
END $$;
ALTER FUNCTION identity.code_only_session_guard() OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION identity.code_only_session_guard() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER code_only_session_provenance AFTER INSERT ON identity.session
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION identity.code_only_session_guard();

-- Fail safe and sticky: once a tenant turns on SSO-required (or an SSO emergency window) or
-- enables SCIM, operative codes stay blocked. Lifting the block is an ops decision (LATER).
-- Kept in its own table because the SSO/SCIM tables are tenant-RLS'd and anonymous redeem has
-- no bound tenant to read them with.
CREATE TABLE identity.operative_code_block (
 tenant_id uuid PRIMARY KEY REFERENCES control_plane.tenant(id),
 reason varchar(10) NOT NULL CHECK(reason IN ('sso','scim')), blocked_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE identity.operative_code_block OWNER TO jobguard_migration;
REVOKE ALL ON identity.operative_code_block FROM PUBLIC,jobguard_runtime,jobguard_infrastructure,jobguard_identity;
-- C4_BACKFILL_BEGIN. Both sources have forced RLS and the deployed migration role has no tenant
-- scope, so a backfill-only read policy is created and dropped inside this transaction.
CREATE POLICY c4_operative_block_backfill ON identity.sso_required_event FOR SELECT TO jobguard_migration USING (true);
CREATE POLICY c4_operative_block_backfill ON identity.scim2_binding FOR SELECT TO jobguard_migration USING (true);
INSERT INTO identity.operative_code_block(tenant_id,reason)
 SELECT DISTINCT e.tenant_id,'sso' FROM identity.sso_required_event e WHERE e.required OR e.actor_kind='emergency'
 ON CONFLICT DO NOTHING;
INSERT INTO identity.operative_code_block(tenant_id,reason)
 SELECT DISTINCT b.tenant_id,'scim' FROM identity.scim2_binding b WHERE b.enabled
 ON CONFLICT DO NOTHING;
DROP POLICY c4_operative_block_backfill ON identity.sso_required_event;
DROP POLICY c4_operative_block_backfill ON identity.scim2_binding;
-- C4_BACKFILL_END

CREATE FUNCTION identity.operative_codes_blocked(t uuid) RETURNS boolean
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM identity.operative_code_block b WHERE b.tenant_id=t);
$$;
ALTER FUNCTION identity.operative_codes_blocked(uuid) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION identity.operative_codes_blocked(uuid) FROM PUBLIC;

-- Anonymous redeem has no bound tenant, so membership liveness is read like the other identity
-- session readers: as jobguard_session_lookup under a transaction-scoped identity tenant.
CREATE FUNCTION identity.operative_membership_live(p_tenant uuid,p_membership uuid,p_account uuid,p_user uuid)
 RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE live boolean;
BEGIN
 PERFORM app.lp11_set_identity_scope(p_tenant,NULL);
 live:=EXISTS(SELECT 1 FROM app.membership m WHERE (m.tenant_id,m.id,m.account_id,m.identity_user_id)
   =(p_tenant,p_membership,p_account,p_user) AND m.role='operative'
   AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
   AND NOT EXISTS(SELECT 1 FROM app.contractor_membership_revocation r WHERE (r.tenant_id,r.membership_id)=(m.tenant_id,m.id)));
 DELETE FROM control_plane.lp11_identity_scope WHERE transaction_id=pg_current_xact_id_if_assigned();
 RETURN live;
END $$;
ALTER FUNCTION identity.operative_membership_live(uuid,uuid,uuid,uuid) OWNER TO jobguard_session_lookup;
REVOKE ALL ON FUNCTION identity.operative_membership_live(uuid,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.operative_membership_live(uuid,uuid,uuid,uuid) TO jobguard_migration;

-- Revoke a code-only operative's open codes and live sessions. Caller holds the tenant key (54)
-- and the membership row lock, the shared C4 lock order.
CREATE FUNCTION identity.operative_revoke_access(p_tenant uuid,p_membership uuid,p_reason text,p_kill_sessions boolean)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE marker identity.code_only_user; code_id uuid; killed integer;
BEGIN
 SELECT * INTO marker FROM identity.code_only_user c WHERE c.tenant_id=p_tenant AND c.membership_id=p_membership;
 IF NOT FOUND THEN RETURN; END IF;
 FOR code_id IN UPDATE identity.operative_access_code SET revoked_at=clock_timestamp(),revoke_reason=p_reason
  WHERE membership_id=p_membership AND consumed_at IS NULL AND revoked_at IS NULL RETURNING id LOOP
  INSERT INTO identity.security_event VALUES(gen_random_uuid(),'operative_code.revoked',code_id,clock_timestamp());
 END LOOP;
 IF p_kill_sessions THEN
  UPDATE identity.session SET revoked_at=clock_timestamp() WHERE user_id=marker.user_id AND revoked_at IS NULL;
  GET DIAGNOSTICS killed = ROW_COUNT;
  IF killed>0 THEN
   INSERT INTO identity.security_event VALUES(gen_random_uuid(),'operative.sessions_revoked',p_membership,clock_timestamp());
  END IF;
 END IF;
END $$;
ALTER FUNCTION identity.operative_revoke_access(uuid,uuid,text,boolean) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION identity.operative_revoke_access(uuid,uuid,text,boolean) FROM PUBLIC;

-- Invariant triggers (R3-3). Raised as MEMBER_ADMIN_REFUSED so member_change_role keeps its one refusal.
CREATE FUNCTION identity.code_only_user_guard() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF TG_TABLE_NAME='user_email' THEN
  IF EXISTS(SELECT 1 FROM identity.code_only_user c WHERE c.user_id=NEW.user_id) THEN
   RAISE EXCEPTION 'OPERATIVE_CODE_ONLY' USING ERRCODE='42501';
  END IF;
 ELSIF TG_TABLE_NAME='membership_locator' THEN
  IF EXISTS(SELECT 1 FROM identity.code_only_user c WHERE c.user_id=NEW.user_id
   AND (c.tenant_id,c.membership_id) IS DISTINCT FROM (NEW.tenant_id,NEW.membership_id)) THEN
   RAISE EXCEPTION 'OPERATIVE_CODE_ONLY' USING ERRCODE='42501';
  END IF;
 ELSIF TG_TABLE_NAME='membership' THEN
  IF TG_OP='INSERT' THEN
   IF EXISTS(SELECT 1 FROM identity.code_only_user c WHERE c.user_id=NEW.identity_user_id) THEN
    RAISE EXCEPTION 'OPERATIVE_CODE_ONLY' USING ERRCODE='42501';
   END IF;
  ELSIF NEW.role IS DISTINCT FROM 'operative' AND EXISTS(SELECT 1 FROM identity.code_only_user c
   WHERE c.tenant_id=OLD.tenant_id AND c.membership_id=OLD.id) THEN
   RAISE EXCEPTION 'MEMBER_ADMIN_REFUSED' USING ERRCODE='42501';
  END IF;
 ELSIF TG_TABLE_NAME='code_only_user' THEN
  IF EXISTS(SELECT 1 FROM identity.user_email e WHERE e.user_id=NEW.user_id)
   OR (SELECT count(*) FROM identity.membership_locator l WHERE l.user_id=NEW.user_id)<>1
   OR NOT EXISTS(SELECT 1 FROM identity.membership_locator l
    WHERE (l.user_id,l.tenant_id,l.membership_id)=(NEW.user_id,NEW.tenant_id,NEW.membership_id))
   OR NOT EXISTS(SELECT 1 FROM app.membership m WHERE (m.tenant_id,m.id)=(NEW.tenant_id,NEW.membership_id)
    AND m.role='operative') THEN
   RAISE EXCEPTION 'OPERATIVE_CODE_ONLY' USING ERRCODE='42501';
  END IF;
 END IF;
 RETURN NEW;
END $$;
ALTER FUNCTION identity.code_only_user_guard() OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION identity.code_only_user_guard() FROM PUBLIC;
CREATE TRIGGER code_only_user_email_guard BEFORE INSERT OR UPDATE ON identity.user_email
 FOR EACH ROW EXECUTE FUNCTION identity.code_only_user_guard();
CREATE TRIGGER code_only_user_locator_guard BEFORE INSERT OR UPDATE ON identity.membership_locator
 FOR EACH ROW EXECUTE FUNCTION identity.code_only_user_guard();
CREATE TRIGGER code_only_user_membership_insert_guard BEFORE INSERT ON app.membership
 FOR EACH ROW EXECUTE FUNCTION identity.code_only_user_guard();
CREATE TRIGGER code_only_user_membership_role_guard BEFORE UPDATE OF role ON app.membership
 FOR EACH ROW WHEN (NEW.role IS DISTINCT FROM OLD.role) EXECUTE FUNCTION identity.code_only_user_guard();
CREATE TRIGGER code_only_user_marker_guard BEFORE INSERT ON identity.code_only_user
 FOR EACH ROW EXECUTE FUNCTION identity.code_only_user_guard();

-- A code-only operative can never hold a contractor grant other than operative (grant.create writes
-- app.role_grant directly, and contractor authorisation reads those grants).
CREATE FUNCTION identity.code_only_role_grant_guard() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NEW.role<>'operative' AND EXISTS(SELECT 1 FROM identity.code_only_user c
  WHERE (c.tenant_id,c.membership_id)=(NEW.tenant_id,NEW.membership_id)) THEN
  RAISE EXCEPTION 'MEMBER_ADMIN_REFUSED' USING ERRCODE='42501';
 END IF;
 RETURN NEW;
END $$;
ALTER FUNCTION identity.code_only_role_grant_guard() OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION identity.code_only_role_grant_guard() FROM PUBLIC;
CREATE TRIGGER code_only_role_grant_guard BEFORE INSERT OR UPDATE ON app.role_grant
 FOR EACH ROW EXECUTE FUNCTION identity.code_only_role_grant_guard();

-- Removal by any path (member_remove, SCIM, expiry set, contractor revocation) kills codes and sessions.
CREATE FUNCTION identity.code_only_user_on_revocation() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF TG_TABLE_NAME='membership' THEN
  PERFORM identity.operative_revoke_access(NEW.tenant_id,NEW.id,'member_removed',true);
 ELSE
  PERFORM identity.operative_revoke_access(NEW.tenant_id,NEW.membership_id,'member_removed',true);
 END IF;
 RETURN NULL;
END $$;
ALTER FUNCTION identity.code_only_user_on_revocation() OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION identity.code_only_user_on_revocation() FROM PUBLIC;
CREATE TRIGGER code_only_user_membership_revoked AFTER UPDATE OF revoked_at,expires_at ON app.membership
 FOR EACH ROW WHEN (NEW.revoked_at IS NOT NULL OR NEW.expires_at IS NOT NULL)
 EXECUTE FUNCTION identity.code_only_user_on_revocation();
CREATE TRIGGER code_only_user_contractor_revoked AFTER INSERT ON app.contractor_membership_revocation
 FOR EACH ROW EXECUTE FUNCTION identity.code_only_user_on_revocation();

-- R3-5: turning on SSO-required or SCIM kills open codes and code-made sessions in the same transaction.
CREATE FUNCTION identity.operative_codes_on_sso() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE m uuid;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text,54));
 INSERT INTO identity.operative_code_block(tenant_id,reason)
  VALUES(NEW.tenant_id,CASE WHEN TG_TABLE_NAME='scim2_binding' THEN 'scim' ELSE 'sso' END) ON CONFLICT DO NOTHING;
 FOR m IN SELECT c.membership_id FROM identity.code_only_user c WHERE c.tenant_id=NEW.tenant_id ORDER BY c.membership_id LOOP
  PERFORM identity.operative_revoke_access(NEW.tenant_id,m,'sso_enabled',false);
 END LOOP;
 UPDATE identity.session s SET revoked_at=clock_timestamp()
  FROM identity.operative_session os
  WHERE os.tenant_id=NEW.tenant_id AND s.id=os.session_id AND s.revoked_at IS NULL;
 RETURN NULL;
END $$;
ALTER FUNCTION identity.operative_codes_on_sso() OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION identity.operative_codes_on_sso() FROM PUBLIC;
CREATE TRIGGER operative_codes_sso_required AFTER INSERT ON identity.sso_required_event
 FOR EACH ROW WHEN (NEW.required OR NEW.actor_kind='emergency') EXECUTE FUNCTION identity.operative_codes_on_sso();
CREATE TRIGGER operative_codes_scim_enabled AFTER INSERT OR UPDATE OF enabled ON identity.scim2_binding
 FOR EACH ROW WHEN (NEW.enabled) EXECUTE FUNCTION identity.operative_codes_on_sso();

-- Owner authority shared by every C4 owner action: read committed, tenant key 54, live session in
-- this database's mode, LP-6 binding, owner in the same tenant AND account as the target (R3-2).
CREATE FUNCTION identity.operative_owner(p_session_digest char(64),p_tenant uuid,p_allow_blocked boolean)
 RETURNS app.membership LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s identity.session; actor uuid; owner_row app.membership;
 -- C4 is synthetic-only (the contractor model it rides is); every entry point refuses elsewhere.
 identity_mode constant text := 'synthetic_demo';
BEGIN
 IF current_database()<>'jobguard_synthetic_demo' THEN RAISE EXCEPTION 'OPERATIVE_SYNTHETIC_ONLY' USING ERRCODE='42501'; END IF;
 IF current_setting('transaction_isolation')<>'read committed' OR p_tenant IS NULL OR p_session_digest IS NULL THEN
  RAISE EXCEPTION 'OPERATIVE_ADMIN_REFUSED' USING ERRCODE='42501';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_tenant::text,54));
 SELECT * INTO s FROM identity.session x WHERE x.token_digest=p_session_digest AND x.environment=identity_mode
  AND x.revoked_at IS NULL AND x.expires_at>clock_timestamp() FOR SHARE;
 IF NOT FOUND OR EXISTS(SELECT 1 FROM identity.operative_session os WHERE os.session_id=s.id) THEN
  RAISE EXCEPTION 'OPERATIVE_ADMIN_REFUSED' USING ERRCODE='42501';
 END IF;
 PERFORM app.bind_request('real',p_session_digest,p_tenant);
 actor:=app.current_actor();
 PERFORM set_config('app.tenant_id',p_tenant::text,true);
 SELECT * INTO owner_row FROM app.membership m WHERE m.tenant_id=p_tenant AND m.id=actor AND m.identity_user_id=s.user_id
  AND m.role='owner' AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
  AND NOT EXISTS(SELECT 1 FROM app.contractor_membership_revocation r WHERE (r.tenant_id,r.membership_id)=(m.tenant_id,m.id))
  FOR SHARE OF m;
 IF NOT FOUND THEN RAISE EXCEPTION 'OPERATIVE_ADMIN_REFUSED' USING ERRCODE='42501'; END IF;
 IF NOT p_allow_blocked AND identity.operative_codes_blocked(p_tenant) THEN RAISE EXCEPTION 'OPERATIVE_SSO_REQUIRED' USING ERRCODE='42501'; END IF;
 RETURN owner_row;
END $$;
ALTER FUNCTION identity.operative_owner(char,uuid,boolean) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION identity.operative_owner(char,uuid,boolean) FROM PUBLIC;

-- Target: an active code-only operative in the owner's own tenant and account, row-locked.
CREATE FUNCTION identity.operative_target(p_owner app.membership,p_membership uuid)
 RETURNS identity.code_only_user LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE marker identity.code_only_user;
BEGIN
 PERFORM 1 FROM app.membership m WHERE m.tenant_id=p_owner.tenant_id AND m.id=p_membership
  AND m.account_id=p_owner.account_id AND m.role='operative'
  AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
  AND NOT EXISTS(SELECT 1 FROM app.contractor_membership_revocation r WHERE (r.tenant_id,r.membership_id)=(m.tenant_id,m.id))
  FOR UPDATE OF m;
 IF NOT FOUND THEN RAISE EXCEPTION 'OPERATIVE_ADMIN_REFUSED' USING ERRCODE='42501'; END IF;
 SELECT * INTO marker FROM identity.code_only_user c WHERE c.tenant_id=p_owner.tenant_id AND c.membership_id=p_membership
  AND c.account_id=p_owner.account_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'OPERATIVE_ADMIN_REFUSED' USING ERRCODE='42501'; END IF;
 RETURN marker;
END $$;
ALTER FUNCTION identity.operative_target(app.membership,uuid) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION identity.operative_target(app.membership,uuid) FROM PUBLIC;

CREATE FUNCTION identity.operative_seal(p_owner app.membership,p_event text,p_subject uuid,p_refs jsonb)
 RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE audit_id uuid:=gen_random_uuid();
BEGIN
 -- Never the code, selector or digest: references carry ids only (R3-7).
 PERFORM app.lp4_seal_audit(jsonb_build_array(jsonb_build_object(
  'id',audit_id,'version','audit.v1','actorRef','membership:'||p_owner.id::text,
  'eventType',p_event,'subjectType','membership','subjectRef',p_subject::text,
  'payload',jsonb_build_object('references',p_refs,'classifications',jsonb_build_object('action','security')))),'checked_operation');
 IF app.current_actor() IS DISTINCT FROM p_owner.id OR app.current_tenant() IS DISTINCT FROM p_owner.tenant_id THEN
  RAISE EXCEPTION 'OPERATIVE_ADMIN_REFUSED' USING ERRCODE='42501';
 END IF;
 RETURN audit_id;
END $$;
ALTER FUNCTION identity.operative_seal(app.membership,text,uuid,jsonb) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION identity.operative_seal(app.membership,text,uuid,jsonb) FROM PUBLIC;

CREATE FUNCTION identity.operative_insert_code(p_marker identity.code_only_user,p_owner uuid,p_code uuid,
 p_selector text,p_digest text,p_key_version integer) RETURNS timestamptz
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE expires timestamptz:=clock_timestamp()+interval '30 minutes';
BEGIN
 PERFORM identity.operative_revoke_access(p_marker.tenant_id,p_marker.membership_id,'superseded',false);
 INSERT INTO identity.operative_access_code(id,tenant_id,account_id,membership_id,user_id,selector,digest,key_version,
  issued_by,issued_at,expires_at)
 VALUES(p_code,p_marker.tenant_id,p_marker.account_id,p_marker.membership_id,p_marker.user_id,p_selector,p_digest,
  p_key_version,p_owner,clock_timestamp(),expires);
 INSERT INTO identity.security_event VALUES(gen_random_uuid(),'operative_code.issued',p_code,clock_timestamp());
 RETURN expires;
END $$;
ALTER FUNCTION identity.operative_insert_code(identity.code_only_user,uuid,uuid,text,text,integer) OWNER TO jobguard_migration;
REVOKE ALL ON FUNCTION identity.operative_insert_code(identity.code_only_user,uuid,uuid,text,text,integer) FROM PUBLIC;

CREATE FUNCTION identity.operative_add(p_session_digest char(64),p_tenant uuid,p_display_name text,
 p_code uuid,p_selector text,p_digest text,p_key_version integer)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE owner_row app.membership; person uuid:=gen_random_uuid(); member uuid:=gen_random_uuid();
 marker identity.code_only_user; expires timestamptz; audit_id uuid;
BEGIN
 owner_row:=identity.operative_owner(p_session_digest,p_tenant,false);
 PERFORM app.mon8_require_feature(owner_row.id,'operative_roles');
 INSERT INTO identity.identity_user(id) VALUES(person);
 INSERT INTO app.membership(tenant_id,id,account_id,identity_user_id,role) VALUES(p_tenant,member,owner_row.account_id,person,'operative');
 INSERT INTO identity.membership_locator VALUES(person,p_tenant,member);
 -- The contractor organisation row every operative needs (team assignment, grants, revocation).
 -- Its address column is a non-deliverable .invalid label, not an identity email.
 INSERT INTO app.contractor_member(tenant_id,membership_id,client_id,email)
  VALUES(p_tenant,member,NULL,'operative-'||member::text||'@code-only.invalid');
 INSERT INTO identity.code_only_user(user_id,tenant_id,account_id,membership_id,display_name,created_by)
  VALUES(person,p_tenant,owner_row.account_id,member,p_display_name,owner_row.id) RETURNING * INTO marker;
 INSERT INTO identity.security_event VALUES(gen_random_uuid(),'operative.added',member,clock_timestamp());
 expires:=identity.operative_insert_code(marker,owner_row.id,p_code,p_selector,p_digest,p_key_version);
 audit_id:=identity.operative_seal(owner_row,'operative.added',member,jsonb_build_object('codeId',p_code,'role','operative'));
 RETURN jsonb_build_object('version','operative-access-result.v1','membershipId',member,'codeId',p_code,
  'expiresAt',expires,'auditId',audit_id);
END $$;

CREATE FUNCTION identity.operative_issue_code(p_session_digest char(64),p_tenant uuid,p_membership uuid,
 p_code uuid,p_selector text,p_digest text,p_key_version integer)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE owner_row app.membership; marker identity.code_only_user; expires timestamptz; audit_id uuid;
BEGIN
 owner_row:=identity.operative_owner(p_session_digest,p_tenant,false);
 marker:=identity.operative_target(owner_row,p_membership);
 IF (SELECT count(*) FROM identity.operative_access_code c WHERE c.membership_id=p_membership
  AND c.issued_at>clock_timestamp()-interval '1 hour')>=5 THEN
  RAISE EXCEPTION 'OPERATIVE_REISSUE_LIMIT' USING ERRCODE='42501';
 END IF;
 expires:=identity.operative_insert_code(marker,owner_row.id,p_code,p_selector,p_digest,p_key_version);
 audit_id:=identity.operative_seal(owner_row,'operative_code.issued',p_membership,jsonb_build_object('codeId',p_code));
 RETURN jsonb_build_object('version','operative-access-result.v1','membershipId',p_membership,'codeId',p_code,
  'expiresAt',expires,'auditId',audit_id);
END $$;

CREATE FUNCTION identity.operative_cancel_code(p_session_digest char(64),p_tenant uuid,p_membership uuid)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE owner_row app.membership; marker identity.code_only_user; audit_id uuid;
BEGIN
 owner_row:=identity.operative_owner(p_session_digest,p_tenant,true);
 marker:=identity.operative_target(owner_row,p_membership);
 PERFORM identity.operative_revoke_access(p_tenant,p_membership,'cancelled',false);
 audit_id:=identity.operative_seal(owner_row,'operative_code.cancelled',p_membership,'{}'::jsonb);
 RETURN jsonb_build_object('version','operative-access-result.v1','membershipId',p_membership,'auditId',audit_id);
END $$;

-- Lost device: kill every session and open code, keep the membership. Allowed under SSO/SCIM
-- too (as are cancel and the roster), because it only removes access.
CREATE FUNCTION identity.operative_sign_out_everywhere(p_session_digest char(64),p_tenant uuid,p_membership uuid)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE owner_row app.membership; marker identity.code_only_user; audit_id uuid;
BEGIN
 owner_row:=identity.operative_owner(p_session_digest,p_tenant,true);
 marker:=identity.operative_target(owner_row,p_membership);
 PERFORM identity.operative_revoke_access(p_tenant,p_membership,'signed_out',true);
 audit_id:=identity.operative_seal(owner_row,'operative.signed_out_everywhere',p_membership,'{}'::jsonb);
 RETURN jsonb_build_object('version','operative-access-result.v1','membershipId',p_membership,'auditId',audit_id);
END $$;

-- Roster: code-only operatives in the owner's account, never code material.
CREATE FUNCTION identity.operative_roster(p_session_digest char(64),p_tenant uuid)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE owner_row app.membership; rows jsonb; blocked boolean;
BEGIN
 owner_row:=identity.operative_owner(p_session_digest,p_tenant,true);
 blocked:=identity.operative_codes_blocked(p_tenant);
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'membershipId',c.membership_id,'displayName',c.display_name,'addedAt',c.created_at,
   'openCodeExpiresAt',(SELECT a.expires_at FROM identity.operative_access_code a WHERE a.membership_id=c.membership_id
     AND a.consumed_at IS NULL AND a.revoked_at IS NULL AND a.attempts<5 AND a.expires_at>clock_timestamp()),
   'lastSignInAt',(SELECT max(a.consumed_at) FROM identity.operative_access_code a WHERE a.membership_id=c.membership_id))
  ORDER BY c.display_name,c.membership_id),'[]'::jsonb) INTO rows
 FROM identity.code_only_user c JOIN app.membership m ON (m.tenant_id,m.id)=(c.tenant_id,c.membership_id)
 WHERE c.tenant_id=p_tenant AND c.account_id=owner_row.account_id AND m.revoked_at IS NULL
  AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
  AND NOT EXISTS(SELECT 1 FROM app.contractor_membership_revocation r WHERE (r.tenant_id,r.membership_id)=(m.tenant_id,m.id));
 RETURN jsonb_build_object('version','operative-roster.v1','codesBlocked',blocked,'operatives',rows);
END $$;

-- Redeem, step 1 (anonymous). Charges the per-IP window first (unknown selectors are charged
-- too), then takes tenant key 54 and the code row. Returns only the code id and key version: the
-- application derives a candidate digest from the typed secret and finish compares it in the database.
CREATE FUNCTION identity.operative_redeem_begin(p_selector text,p_ip_digest char(64),p_ip_limit integer)
 RETURNS TABLE(code_id uuid,key_version smallint,rate_limited boolean)
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE probe identity.operative_access_code; c identity.operative_access_code;
BEGIN
 IF current_database()<>'jobguard_synthetic_demo' THEN RAISE EXCEPTION 'OPERATIVE_SYNTHETIC_ONLY' USING ERRCODE='42501'; END IF;
 IF current_setting('transaction_isolation')<>'read committed' OR p_ip_digest IS NULL OR p_ip_limit NOT BETWEEN 1 AND 1000 THEN
  RAISE EXCEPTION 'OPERATIVE_REDEEM_REFUSED' USING ERRCODE='42501';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('operative-redeem-ip:'||p_ip_digest,0));
 -- Only the last 10 minutes are ever counted. Spent rows older than a day are pruned for this
 -- address and, in a bounded batch, for every other address too.
 DELETE FROM identity.operative_redeem_window w WHERE w.ip_digest=p_ip_digest AND w.requested_at<clock_timestamp()-interval '1 day';
 DELETE FROM identity.operative_redeem_window w WHERE w.id IN (SELECT o.id FROM identity.operative_redeem_window o
  WHERE o.requested_at<clock_timestamp()-interval '1 day' ORDER BY o.requested_at LIMIT 50 FOR UPDATE SKIP LOCKED);
 IF (SELECT count(*) FROM identity.operative_redeem_window w WHERE w.ip_digest=p_ip_digest
  AND w.requested_at>clock_timestamp()-interval '10 minutes')>=p_ip_limit THEN
  RETURN QUERY SELECT NULL::uuid,1::smallint,true; RETURN;
 END IF;
 SELECT * INTO probe FROM identity.operative_access_code a WHERE a.selector=p_selector;
 IF NOT FOUND THEN
  INSERT INTO identity.operative_redeem_window(ip_digest,requested_at,transaction_id) VALUES(p_ip_digest,clock_timestamp(),pg_current_xact_id());
  RETURN QUERY SELECT NULL::uuid,1::smallint,false; RETURN;
 END IF;
 -- Tenant key 54 is taken by every membership revocation path (member_remove, contractor
 -- revocation, the owner actions here) before they touch the membership, so holding it
 -- serialises redeem against removal without a membership row lock (unbound, RLS-hidden).
 PERFORM pg_advisory_xact_lock(hashtextextended(probe.tenant_id::text,54));
 SELECT * INTO c FROM identity.operative_access_code a WHERE a.id=probe.id FOR UPDATE;
 -- Eligibility is decided once, in finish. The stored digest never leaves the database.
 INSERT INTO identity.operative_redeem_window(ip_digest,requested_at,transaction_id,code_id)
  VALUES(p_ip_digest,clock_timestamp(),pg_current_xact_id(),c.id);
 RETURN QUERY SELECT c.id,c.key_version,false;
END $$;

-- Redeem, step 2, same transaction. A wrong guess is RETURNED (not raised) so the count commits.
CREATE FUNCTION identity.operative_redeem_finish(p_code uuid,p_selector text,p_candidate char(64),p_session uuid,p_token_digest char(64),
 p_csrf text,p_prior_session_digest char(64))
 RETURNS TABLE(outcome text,membership_id uuid,tenant_id uuid)
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE c identity.operative_access_code; marker identity.code_only_user; live boolean; attempt uuid; revoked uuid;
 -- C4 is synthetic-only (the contractor model it rides is); every entry point refuses elsewhere.
 identity_mode constant text := 'synthetic_demo';
BEGIN
 IF current_database()<>'jobguard_synthetic_demo' THEN RAISE EXCEPTION 'OPERATIVE_SYNTHETIC_ONLY' USING ERRCODE='42501'; END IF;
 IF p_code IS NULL THEN RETURN QUERY SELECT 'refused'::text,NULL::uuid,NULL::uuid; RETURN; END IF;
 -- Step 1 must have run in this transaction for this code (its window row is definer-written),
 -- and the caller must hold the selector: a code id alone (owner results, audit refs) is not enough.
 SELECT w.id INTO attempt FROM identity.operative_redeem_window w
  WHERE w.transaction_id=pg_current_xact_id() AND w.code_id=p_code ORDER BY w.requested_at DESC LIMIT 1;
 SELECT * INTO c FROM identity.operative_access_code a WHERE a.id=p_code;
 IF attempt IS NULL OR NOT FOUND OR p_selector IS NULL OR c.selector<>p_selector OR p_candidate IS NULL THEN
  RAISE EXCEPTION 'OPERATIVE_REDEEM_REFUSED' USING ERRCODE='42501';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(c.tenant_id::text,54));
 SELECT * INTO c FROM identity.operative_access_code a WHERE a.id=p_code FOR UPDATE;
 IF c.consumed_at IS NOT NULL OR c.revoked_at IS NOT NULL OR c.attempts>=5 OR c.expires_at<=clock_timestamp() THEN
  RETURN QUERY SELECT 'refused'::text,NULL::uuid,NULL::uuid; RETURN;
 END IF;
 -- The caller proves the secret only by a candidate digest derived from it (HMAC under the code's key
 -- version); the database compares it to the stored digest, which it never returns.
 IF c.digest<>p_candidate THEN
  UPDATE identity.operative_access_code SET attempts=attempts+1 WHERE id=c.id;
  IF c.attempts+1>=5 THEN
   INSERT INTO identity.security_event VALUES(gen_random_uuid(),'operative_code.exhausted',c.id,clock_timestamp());
  END IF;
  RETURN QUERY SELECT 'refused'::text,NULL::uuid,NULL::uuid; RETURN;
 END IF;
 -- Recheck membership, contractor status and SSO under the locks taken in step 1 (R3-4).
 SELECT * INTO marker FROM identity.code_only_user x WHERE x.user_id=c.user_id;
 live:=marker.membership_id=c.membership_id AND marker.account_id=c.account_id
  AND identity.operative_membership_live(c.tenant_id,c.membership_id,c.account_id,c.user_id)
  AND NOT identity.operative_codes_blocked(c.tenant_id);
 IF NOT coalesce(live,false) THEN RETURN QUERY SELECT 'refused'::text,NULL::uuid,NULL::uuid; RETURN; END IF;
 UPDATE identity.operative_access_code SET consumed_at=clock_timestamp() WHERE id=c.id;
 -- A successful redeem is not charged to the address window.
 DELETE FROM identity.operative_redeem_window WHERE id=attempt;
 IF p_prior_session_digest IS NOT NULL THEN
  UPDATE identity.session SET revoked_at=clock_timestamp() WHERE token_digest=p_prior_session_digest AND revoked_at IS NULL
   RETURNING id INTO revoked;
  IF revoked IS NOT NULL THEN INSERT INTO identity.security_event VALUES(gen_random_uuid(),'session.revoked',revoked,clock_timestamp()); END IF;
 END IF;
 INSERT INTO identity.session(id,user_id,token_digest,csrf_token,expires_at,environment)
  VALUES(p_session,c.user_id,p_token_digest,p_csrf,clock_timestamp()+interval '12 hours',identity_mode);
 INSERT INTO identity.operative_session(session_id,source_code_id,tenant_id,account_id,membership_id,user_id)
  VALUES(p_session,c.id,c.tenant_id,c.account_id,c.membership_id,c.user_id);
 INSERT INTO identity.security_event VALUES(gen_random_uuid(),'operative_code.redeemed',c.id,clock_timestamp());
 INSERT INTO identity.security_event VALUES(gen_random_uuid(),'session.issued',p_session,clock_timestamp());
 RETURN QUERY SELECT 'session'::text,c.membership_id,c.tenant_id;
END $$;

-- Emergency: ops (migration role) revokes every open code and code session (R3-10).
CREATE FUNCTION identity.operative_codes_invalidate_all() RETURNS integer
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE t uuid; m uuid; n integer:=0;
BEGIN
 FOR t IN SELECT DISTINCT c.tenant_id FROM identity.code_only_user c ORDER BY 1 LOOP
  PERFORM pg_advisory_xact_lock(hashtextextended(t::text,54));
  FOR m IN SELECT c.membership_id FROM identity.code_only_user c WHERE c.tenant_id=t ORDER BY 1 LOOP
   PERFORM identity.operative_revoke_access(t,m,'emergency',false);
  END LOOP;
 END LOOP;
 UPDATE identity.session s SET revoked_at=clock_timestamp() FROM identity.operative_session os
  WHERE s.id=os.session_id AND s.revoked_at IS NULL;
 GET DIAGNOSTICS n = ROW_COUNT;
 RETURN n;
END $$;

DO $$ DECLARE f text; BEGIN
 FOREACH f IN ARRAY ARRAY[
  'identity.operative_add(char,uuid,text,uuid,text,text,integer)',
  'identity.operative_issue_code(char,uuid,uuid,uuid,text,text,integer)',
  'identity.operative_cancel_code(char,uuid,uuid)',
  'identity.operative_sign_out_everywhere(char,uuid,uuid)',
  'identity.operative_roster(char,uuid)',
  'identity.operative_redeem_begin(text,char,integer)',
  'identity.operative_redeem_finish(uuid,text,char,uuid,char,text,char)',
  'identity.operative_codes_invalidate_all()'] LOOP
  EXECUTE format('ALTER FUNCTION %s OWNER TO jobguard_migration',f);
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,jobguard_runtime,jobguard_identity,jobguard_infrastructure',f);
  IF f<>'identity.operative_codes_invalidate_all()' THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO jobguard_identity',f); END IF;
 END LOOP;
END $$;

-- R3-6 / §1: memberships by id; email is NULL for a code-only operative.
CREATE OR REPLACE FUNCTION identity.current_memberships(u uuid)
 RETURNS TABLE(id uuid, identity_user_id uuid, tenant_id uuid, role varchar, email varchar, name varchar)
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,identity AS $$
DECLARE link identity.membership_locator;
BEGIN
 FOR link IN SELECT * FROM identity.membership_locator WHERE user_id=u LOOP
  PERFORM app.lp11_set_identity_scope(link.tenant_id,NULL);
  RETURN QUERY SELECT m.id,m.identity_user_id,m.tenant_id,m.role,e.email,a.name
   FROM app.membership m JOIN app.account a ON(a.tenant_id,a.id)=(m.tenant_id,m.account_id)
   LEFT JOIN identity.user_email e ON e.user_id=m.identity_user_id
   WHERE m.tenant_id=link.tenant_id AND m.id=link.membership_id AND m.identity_user_id=u
   AND m.revoked_at IS NULL AND(m.expires_at IS NULL OR m.expires_at>clock_timestamp())
   AND NOT EXISTS(SELECT 1 FROM app.contractor_membership_revocation r
    WHERE r.tenant_id=m.tenant_id AND r.membership_id=m.id)
   -- An email-less row is authority only for a registered code-only operative.
   AND (e.email IS NOT NULL OR EXISTS(SELECT 1 FROM identity.code_only_user c
    WHERE (c.user_id,c.tenant_id,c.membership_id)=(u,m.tenant_id,m.id)));
 END LOOP;
 DELETE FROM control_plane.lp11_identity_scope WHERE transaction_id=pg_current_xact_id_if_assigned();
END $$;
ALTER FUNCTION identity.current_memberships(uuid) OWNER TO jobguard_session_lookup;
GRANT SELECT ON identity.code_only_user,identity.operative_session TO jobguard_session_lookup;

-- R3-3/R3-5: a code session authorises only its own bound membership, and nothing while blocked.
CREATE OR REPLACE FUNCTION identity.lp11_sso_session_memberships(u uuid,s uuid)
 RETURNS TABLE(id uuid,identity_user_id uuid,tenant_id uuid,role varchar,email varchar,name varchar)
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE member record; needed boolean; binding identity.sso_session_binding; code_session identity.operative_session; BEGIN
 -- Positive binding lookup uses the merged session-specific bootstrap policy before any tenant loop.
 -- If that lookup is hidden, a later tenant policy cannot reinterpret the session as ordinarily authorized.
 PERFORM app.lp11_set_identity_scope(NULL,(SELECT se.id FROM identity.session se WHERE se.id=s AND se.user_id=u));
 SELECT * INTO binding FROM identity.sso_session_binding b WHERE b.session_id=s;
 SELECT * INTO code_session FROM identity.operative_session os WHERE os.session_id=s AND os.user_id=u;
 DELETE FROM control_plane.lp11_identity_scope WHERE transaction_id=pg_current_xact_id_if_assigned();
 FOR member IN SELECT * FROM identity.current_memberships(u) LOOP
  IF code_session.session_id IS NOT NULL AND (member.id IS DISTINCT FROM code_session.membership_id
   OR identity.operative_codes_blocked(member.tenant_id)) THEN CONTINUE; END IF;
  PERFORM app.lp11_set_identity_scope(member.tenant_id,binding.session_id);
  SELECT coalesce(bool_or(e.required),true) INTO needed FROM identity.sso_required_state(member.tenant_id) e;
  IF coalesce(needed,false)=false OR (binding.session_id=s AND binding.tenant_id=member.tenant_id AND EXISTS(
   SELECT 1 FROM identity.sso_subject sub
    WHERE (sub.tenant_id,sub.connection_id,sub.subject_hash)=(binding.tenant_id,binding.connection_id,binding.subject_hash)
     AND sub.user_id=u AND sub.membership_id=member.id))
  THEN RETURN QUERY SELECT member.id,member.identity_user_id,member.tenant_id,member.role,member.email,member.name; END IF;
 END LOOP;
 DELETE FROM control_plane.lp11_identity_scope WHERE transaction_id=pg_current_xact_id_if_assigned();
END $$;
ALTER FUNCTION identity.lp11_sso_session_memberships(uuid,uuid) OWNER TO jobguard_session_lookup;
GRANT EXECUTE ON FUNCTION identity.operative_codes_blocked(uuid) TO jobguard_session_lookup;

REVOKE CREATE ON SCHEMA identity FROM jobguard_session_lookup;
COMMIT;
